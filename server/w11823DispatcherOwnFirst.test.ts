import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager, type SessionHandle } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import { accountSetupLines } from './secrets.ts';
import type { Config } from './config.ts';
import type { PlanUsage, SessionInfo, UserInfo } from '../shared/types.ts';

/**
 * w11823: a project whose system payer is lothsahn, on "Use my own accounts first", with Claude tokens of their own and a
 * Google account ben lends. The dispatcher's list has Gemini first, so it moved to ben's Google account while lothsahn's
 * Claude had room. Its whole list is tried on lothsahn's own accounts first now (lothsahn, 2026-12-27: "The pool setting
 * should have priority over the model selection").
 */

const PEOPLE: UserInfo[] = [
  { userId: 'ben', displayName: 'Ben', role: 'owner', portal: true },
  { userId: 'lothsahn', displayName: 'Lothsahn', role: 'owner', portal: true },
];
const DAY = 86_400_000;
const NEON = 'gemini-4-neon';
const LENT = 'vault-ben-gemini-1';
const OWN = 'vault-lothsahn-1';
const OWN_GOOGLE = 'vault-lothsahn-gemini-1';
const bundle = (n: string) => JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from(JSON.stringify({ n })).toString('base64') } });
type State = 'room' | 'used up' | 'refused';

function project(t: { after: (fn: () => void) => void }, o: { pool?: string; dispatcher?: string; signIn?: string; list?: { primary: string[]; fallback: string[] } | null; accounts?: string[] } = {}) {
  const dir = tmpDir('ffsb-w11823-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  const secret = new Map<string, string>();
  const nameOf = new Map<string, string>();
  for (const name of o.accounts ?? [OWN, 'vault-ben-1', LENT]) {
    const google = name.includes('gemini');
    const value = google ? bundle(name) : `sk-ant-oat01-${name}-`.padEnd(70, 'x');
    const e = vault.add({ name, kind: google ? 'antigravity' : 'claude', owner: name.includes('ben') ? 'ben' : 'lothsahn', value, share: 'anyone' });
    secret.set(value, name);
    nameOf.set(e.fingerprint, name);
  }
  const state = new Map<string, State>();
  const meter = (percent: number, days: number) => ({ label: 'x', percent, resetsAt: new Date(Date.now() + days * DAY).toISOString() });
  const usage = (name: string) =>
    ({
      available: true,
      asOf: new Date().toISOString(),
      models: [],
      session: meter(5, 0.1),
      weekly: meter(state.get(name) === 'used up' ? 100 : 20, 3),
      ...(state.get(name) === 'refused' ? { refused: { at: new Date().toISOString(), why: 'oauth_org_not_allowed' } } : {}),
    }) as unknown as PlanUsage;
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    systemPayer: 'lothsahn',
    protectedPaths: [],
    ...(o.dispatcher ? { claudeAccounts: { dispatcher: o.dispatcher } } : {}),
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, gemini: 'neon', ...(o.signIn ? { agySignIn: o.signIn } : {}) },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  store.putSettings({ pool: { lothsahn: o.pool ?? 'own-first' } });
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
  const agyInfo = (name: string) => ({
    quota: [{ group: 'Gemini Models', weekly: meter(state.get(name) === 'used up' ? 100 : 20, 3), fiveHour: meter(5, 0.1) }],
    ...(state.get(name) === 'refused' ? { unhealthy: { why: 'signed out' } } : {}),
  });
  setVaultContext({ vault, payer: () => 'lothsahn', poolOf: (u: string) => agents.poolOf(u), usageOf: (fp: string) => usage(nameOf.get(fp)!), agyInfo, agyPath: () => '/opt/agy' } as unknown as VaultContext);
  agents.agyQuota = (name) => (state.has(name) && state.get(name) !== 'room' ? { out: state.get(name) } : { resetsAt: new Date(Date.now() + 3 * DAY).toISOString(), score: 1, hasSessionLimit: true });
  agents.tokenOwner = (account) => (account.startsWith('token:') ? vault.accountEntry(account)?.owner : undefined);
  agents.tokenServes = (account, person) => vault.claudeServes(account, person, agents.poolOf(person));
  if (o.list !== null) agents.setModelList('lothsahn', 'dispatcher', o.list ?? { primary: [NEON], fallback: ['opus'] }, page('Lothsahn'));
  let stops = 0;
  const live = (name: string, status: 'idle' | 'running' = 'idle') => {
    const google = name.includes('gemini');
    const account = `${google ? 'agy' : 'token'}:${[...nameOf].find(([, n]) => n === name)![0]}`;
    const info = { id: 'disp', kind: 'orchestrator', orchestratorRole: 'dispatcher', status, title: 'Dispatcher', model: google ? NEON : 'opus', ...(google ? { runtime: 'agy' } : {}), account, createdAt: '2026-12-27T00:00:00Z', updatedAt: '2026-12-27T00:00:00Z' } as unknown as SessionInfo;
    store.putSession(info);
    const h = { info, live: true, stop: () => void stops++ } as unknown as SessionHandle;
    sessions.sessions.set('disp', h);
    return h;
  };
  t.after(() => {
    sessions.sessions.delete('disp');
    agents.close();
    setVaultContext(undefined);
    store.flush();
    removeTmp(dir);
  });
  /** The account the dispatcher's next start runs on, or the refusal. */
  const start = () => {
    try {
      const env = agents.orchestratorEnv(undefined, 'disp-new');
      return secret.get((env.CLAUDE_CODE_OAUTH_TOKEN ?? env.FF_AGY_BUNDLE)!)!;
    } catch (e) {
      return `waits: ${(e as Error).message}`;
    }
  };
  const nextMessage = (h: SessionHandle) => (agents as unknown as { orchestratorPoolMove(s: SessionHandle): string | undefined }).orchestratorPoolMove(h);
  const pass = () => agents.applyAccountConfig('test');
  return { cfg, agents, state, start, live, nextMessage, pass, stops: () => stops };
}

test('w11823: own Claude with room comes before a lent Google account, for a list and for Auto', (t) => {
  const w = project(t);
  assert.equal(w.start(), OWN);
  assert.equal(w.agents.resolveModels('dispatcher', undefined).model, 'opus');
  w.live(OWN);
  assert.deepEqual(w.pass(), [], 'it stays there');
  assert.equal(project(t, { list: null }).start(), OWN);
});

test('w11823: a dispatcher on the lent account returns once an own one has room, between turns only', (t) => {
  const w = project(t);
  const busy = w.live(LENT, 'running');
  w.pass();
  assert.equal(w.stops(), 0, 'never in the middle of a turn');
  busy.info.status = 'idle';
  assert.match(w.nextMessage(busy) ?? '', /its model list picks opus now/);
  assert.deepEqual(w.pass(), ['disp']);
  assert.equal(w.start(), OWN);
});

for (const state of ['used up', 'refused'] as const)
  test(`w11823: own Claude ${state}: the lent Google account, and no flapping there`, (t) => {
    const w = project(t);
    w.state.set(OWN, state);
    assert.equal(w.start(), LENT, "never ben's Claude token");
    const h = w.live(LENT);
    for (let i = 0; i < 3; i++) assert.deepEqual(w.pass(), []);
    assert.equal(w.nextMessage(h), undefined);
    w.state.set(OWN, 'room');
    assert.deepEqual(w.pass(), ['disp']);
    assert.equal(w.start(), OWN);
  });

test('w11823: no Claude account of their own: the lent Google account by the list, and it stays', (t) => {
  const w = project(t, { accounts: ['vault-ben-1', LENT] });
  assert.equal(w.start(), LENT);
  w.live(LENT);
  assert.deepEqual(w.pass(), []);
});

test("w11823: a Google account of the payer's own is an own account: the list's order holds, and it goes back to it from a lent one", (t) => {
  const accounts = [LENT, OWN, OWN_GOOGLE];
  const w = project(t, { accounts });
  assert.equal(w.start(), OWN_GOOGLE);
  const h = w.live(LENT);
  assert.match(w.nextMessage(h) ?? '', /own accounts first, where vault-lothsahn-gemini-1 has room/);
  assert.deepEqual(w.pass(), ['disp']);
  w.live(OWN_GOOGLE);
  assert.deepEqual(w.pass(), []);
  w.state.set(OWN_GOOGLE, 'used up');
  assert.equal(w.start(), OWN, 'the next model of the list on an own account before the first on a lent one');
  assert.equal(project(t, { accounts, list: { primary: ['opus'], fallback: [NEON] } }).start(), OWN);
});

test("w11823: the dispatcher's own account in config still wins over the payer's setting", (t) => {
  for (const dispatcher of ['vault:vault-ben-1', 'pool:ben']) {
    const w = project(t, { dispatcher });
    assert.equal(w.agents.resolveModels('dispatcher', undefined).model, NEON, `${dispatcher}: the list as before`);
    assert.equal(project(t, { dispatcher, list: { primary: ['opus'], fallback: [] } }).start(), 'vault-ben-1');
  }
});

test("w11823: orchestrator.agySignIn on somebody else's account is used once the payer's own have no room", (t) => {
  const w = project(t, { signIn: `vault:${LENT}` });
  assert.equal(w.start(), OWN);
  w.state.set(OWN, 'used up');
  assert.equal(w.start(), LENT);
  w.live(LENT);
  assert.deepEqual(w.pass(), []);
});

test('w11823: other pool settings keep the list first', (t) => {
  const w = project(t, { pool: 'pool' });
  assert.equal(w.start(), LENT);
  w.live(LENT);
  assert.deepEqual(w.pass(), []);
});

test('w11823: the status line says what the dispatcher does', (t) => {
  const line = (w: ReturnType<typeof project>) => accountSetupLines(w.cfg, 'lothsahn', undefined, w.agents.dispatcherAccountWords()).join('\n');
  const own = line(project(t));
  assert.match(own, /lothsahn's own Claude accounts, never a shared or lent one/);
  assert.match(own, /for a Gemini model, a Google account of lothsahn's own, or one shared with or lent to them/);
  assert.match(own, /Own accounts first: its whole model list is tried on lothsahn's own accounts before any shared or lent one/);
  assert.doesNotMatch(line(project(t, { pool: 'pool' })), /Own accounts first/);
  assert.match(line(project(t, { signIn: `vault:${LENT}` })), /the Google account config orchestrator\.agySignIn names \(vault:vault-ben-gemini-1\)/);
  assert.match(line(project(t, { accounts: ['vault-ben-1', LENT] })), /the Claude accounts shared with lothsahn, who has none of their own/);
  assert.doesNotMatch(line(project(t, { dispatcher: 'vault:vault-ben-1' })), /Own accounts first/);
});
