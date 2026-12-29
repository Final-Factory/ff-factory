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
import { Vault, newKeyText, setVaultContext, vaultContext, type VaultContext } from './vault.ts';
import { dispatcherMove, dispatcherWait } from './tokenSwitch.ts';
import type { Config } from './config.ts';
import type { PlanUsage, SessionInfo, UserInfo } from '../shared/types.ts';

/**
 * w11700: a project portal whose system payer is ben, every Claude token of ben's refused, lothsahn's token lent to the
 * portal, ben's Google sign-in with room, and the dispatcher's list "primary opus; fallback gemini-4-neon". The dispatcher
 * started on the lent token, was stopped as on another pool, and never tried Gemini. Which Claude accounts it may use is one
 * rule now (Agents.dispatcherAccount), read by its model list, its start and its move check.
 */

const PEOPLE: UserInfo[] = [
  { userId: 'ben', displayName: 'Ben', role: 'owner', portal: true },
  { userId: 'lothsahn', displayName: 'Lothsahn', role: 'owner', portal: true },
];
const DAY = 86_400_000;
const NEON = 'gemini-4-neon';
const claudeToken = (n: string) => `sk-ant-oat01-${n}-`.padEnd(70, 'x');
const bundle = (n: string) => JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from(JSON.stringify({ n })).toString('base64') } });

function legal(t: { after: (fn: () => void) => void }, o: { dispatcher?: string; benPool?: string; list?: { primary: string[]; fallback: string[] } | null; own?: boolean; extra?: readonly (readonly ['vault-lothsahn-gemini-1' | 'vault-ben-gemini-2', 'antigravity', 'lothsahn' | 'ben', 'anyone'])[] } = {}) {
  const dir = tmpDir('ffsb-w11700-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  const secret = new Map<string, string>();
  const nameOf = new Map<string, string>();
  for (const [name, kind, owner, share] of [
    ...(o.own === false ? [] : ([['vault-ben-1', 'claude', 'ben', 'anyone'], ['vault-ben-2', 'claude', 'ben', 'anyone']] as const)),
    ...(o.extra ?? []),
    ['vault-lothsahn-1', 'claude', 'lothsahn', 'anyone'],
    ['vault-ben-gemini-1', 'antigravity', 'ben', 'anyone'],
  ] as const) {
    const value = kind === 'claude' ? claudeToken(name) : bundle(name);
    const e = vault.add({ name, kind, owner, value, share });
    secret.set(value, name);
    nameOf.set(e.fingerprint, name);
  }
  const refused = new Set(['vault-ben-1', 'vault-ben-2']);
  let googleOut: string | undefined;
  const usage = (name: string) =>
    ({
      available: true,
      asOf: new Date().toISOString(),
      models: [],
      session: { label: '5-hour', percent: 5, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString() },
      weekly: { label: 'Weekly', percent: 20, resetsAt: new Date(Date.now() + 3 * DAY).toISOString() },
      ...(refused.has(name) ? { refused: { at: new Date().toISOString(), why: 'oauth_org_not_allowed' } } : {}),
    }) as unknown as PlanUsage;
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    systemPayer: 'ben',
    protectedPaths: [],
    ...(o.dispatcher ? { claudeAccounts: { dispatcher: o.dispatcher } } : {}),
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, gemini: 'neon' },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  if (o.benPool) store.putSettings({ pool: { ben: o.benPool } });
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
  setVaultContext({ vault, payer: () => 'ben', poolOf: (u) => agents.poolOf(u), usageOf: (fp) => usage(nameOf.get(fp)!), agyPath: () => '/opt/agy' } as VaultContext);
  agents.agyQuota = () => (googleOut ? { out: googleOut } : { resetsAt: new Date(Date.now() + 3 * DAY).toISOString(), score: 1, hasSessionLimit: true });
  agents.tokenOwner = (account) => (account.startsWith('token:') ? vault.accountEntry(account)?.owner : undefined);
  agents.tokenServes = (account, person) => vault.claudeServes(account, person, agents.poolOf(person));
  if (o.list !== null) agents.setModelList('ben', 'dispatcher', o.list ?? { primary: ['opus'], fallback: [NEON] }, page('Ben'));
  // as index.ts dispatcherMoveWhy: the move check reads the same account rule
  const move = (name: string) => {
    const account = keyOf(name);
    const c = agents.dispatcherAccount();
    return dispatcherMove(c, [], account, { serves: c.shared ? agents.tokenServes?.(account, c.pool) : undefined, label: name, owner: vault.accountEntry(account)?.owner, room: false });
  };
  const keyOf = (name: string) => `${name.includes('gemini') ? 'agy' : 'token'}:${[...nameOf].find(([, n]) => n === name)![0]}`;
  agents.tokenUnusable = (a) => (refused.has(nameOf.get(a.split(':')[1])!) ? 'refused' : undefined);
  agents.dispatcherAccountMove = (a) => move(nameOf.get(a.split(':')[1])!);
  let stops = 0;
  const live = (name: string) => {
    const info = { id: 'disp', kind: 'orchestrator', orchestratorRole: 'dispatcher', status: 'idle', title: 'Dispatcher', model: name.includes('gemini') ? NEON : 'opus', ...(name.includes('gemini') ? { runtime: 'agy' } : {}), account: keyOf(name), createdAt: '2026-12-27T00:00:00Z', updatedAt: '2026-12-27T00:00:00Z' } as unknown as SessionInfo;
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
  /** Where the dispatcher's next start runs: "model on account", or the refusal. */
  const start = () => {
    const r = agents.resolveModels('dispatcher', undefined);
    try {
      const env = agents.orchestratorEnv(undefined, 'disp-new');
      const on = secret.get((env.CLAUDE_CODE_OAUTH_TOKEN ?? env.FF_AGY_BUNDLE)!)!;
      return `${r.model} on ${on}`;
    } catch (e) {
      return `waits: ${(e as Error).message}`;
    }
  };
  const nextMessage = (h: SessionHandle) => (agents as unknown as { orchestratorPoolMove(s: SessionHandle): string | undefined }).orchestratorPoolMove(h);
  return { agents, store, vault, refused, start, move, live, nextMessage, stops: () => stops, googleOut: (why?: string) => (googleOut = why) };
}

test('w11700: the Legal set-up: ben\'s Claude tokens are refused and a lent one has room: the dispatcher starts on Gemini, and returns to Claude', (t) => {
  const w = legal(t);
  assert.equal(w.start(), `${NEON} on vault-ben-gemini-1`);
  assert.deepEqual(w.agents.dispatcherFallback(), { model: NEON });
  // the one that was on the lent token goes to Gemini at its next message, and the 30-second pass moves an idle one
  const h = w.live('vault-lothsahn-1');
  assert.match(w.nextMessage(h) ?? '', /its model list picks gemini-4-neon now/);
  assert.deepEqual(w.agents.applyAccountConfig('test'), ['disp']);
  // on Gemini it stays there: no stop and start loop
  const g = w.live('vault-ben-gemini-1');
  assert.equal(w.nextMessage(g), undefined);
  assert.deepEqual(w.agents.applyAccountConfig('test'), []);
  // one token of ben's works again: back to Claude there, and that start is on the pool the move check wants
  w.refused.delete('vault-ben-2');
  assert.deepEqual(w.agents.applyAccountConfig('test'), ['disp']);
  assert.equal(w.start(), 'opus on vault-ben-2');
  assert.equal(w.move('vault-ben-2'), undefined);
  assert.equal(w.move('vault-lothsahn-1')?.out, false, 'never another pool');
});

test('w11700: an Auto dispatcher list and a list with no Gemini model use the same accounts', (t) => {
  const auto = legal(t, { list: null });
  assert.match(auto.start(), /on vault-ben-gemini-1$/);
  const claudeOnly = legal(t, { list: { primary: ['opus'], fallback: [] } });
  assert.match(claudeOnly.start(), /on vault-ben-gemini-1$/, 'w9590: Claude is out, so it answers on Gemini');
  assert.deepEqual(claudeOnly.agents.dispatcherFallback(), { model: NEON });
});

test('w11700: Gemini is out too: it waits, never on the lent token, and the reason names the fallback and why it was not used', (t) => {
  const w = legal(t);
  w.googleOut('weekly 100%');
  assert.match(w.start(), /^waits: /);
  const fb = w.agents.dispatcherFallback();
  assert.match('why' in fb ? fb.why : '', /^gemini-4-neon: .*weekly 100%/);
  const line = dispatcherWait(w.agents.dispatcherAccount(), [], Date.now(), fb);
  assert.match(line, /every token of ben's pool \(the system payer's\) is out, so it waits and never runs on another Claude pool; no fallback was used: gemini-4-neon: .*weekly 100%/);
  assert.match(dispatcherWait(w.agents.dispatcherAccount(), [], Date.now(), { model: NEON }), /its next message runs on gemini-4-neon until Claude has room there/);
});

test('w11700: a dispatcher pinned by claudeAccounts.dispatcher goes to Gemini when its token is out, and back to that token', (t) => {
  const w = legal(t, { dispatcher: 'vault:vault-ben-1' });
  w.refused.delete('vault-ben-2');
  assert.equal(w.start(), `${NEON} on vault-ben-gemini-1`, 'never the other token of the same pool');
  w.live('vault-ben-gemini-1');
  assert.deepEqual(w.agents.applyAccountConfig('test'), []);
  w.refused.delete('vault-ben-1');
  assert.deepEqual(w.agents.applyAccountConfig('test'), ['disp']);
  assert.equal(w.start(), 'opus on vault-ben-1');
  assert.equal(w.move('vault-ben-1'), undefined);
});

test('w11700: a named pool: Gemini while that pool is out, though the payer\'s own has room, and back to it', (t) => {
  const w = legal(t, { dispatcher: 'pool:lothsahn' });
  w.refused.clear();
  w.refused.add('vault-lothsahn-1');
  assert.equal(w.start(), `${NEON} on vault-ben-gemini-1`);
  w.live('vault-ben-gemini-1');
  w.refused.delete('vault-lothsahn-1');
  assert.deepEqual(w.agents.applyAccountConfig('test'), ['disp']);
  assert.equal(w.start(), 'opus on vault-lothsahn-1');
  assert.equal(w.move('vault-lothsahn-1'), undefined);
});

test('w11700: the system payer\'s pool setting decides when no config does: start and move check agree for each choice', (t) => {
  for (const [benPool, on] of [[undefined, 'vault-ben-2'], ['own-first', 'vault-ben-2'], ['vault:vault-ben-2', 'vault-ben-2'], ['vault:vault-lothsahn-1', 'vault-lothsahn-1'], ['lothsahn', 'vault-lothsahn-1']] as const) {
    const w = legal(t, { benPool });
    w.refused.delete('vault-ben-2');
    assert.equal(w.start(), `opus on ${on}`, String(benPool));
    assert.equal(w.move(on), undefined, `${benPool}: no restart off the account it started on`);
    assert.ok(w.move(on === 'vault-ben-2' ? 'vault-lothsahn-1' : 'vault-ben-2'), `${benPool}: off the other`);
  }
});

test('w11700: the payer pinned to a Claude account: a dispatcher whose pin is out waits, as the pin excludes Google accounts too', (t) => {
  const w = legal(t, { benPool: 'vault:vault-ben-1' });
  assert.match(w.start(), /^waits: /);
  const fb = w.agents.dispatcherFallback();
  assert.match(dispatcherWait(w.agents.dispatcherAccount(), [], Date.now(), fb), /pinned to vault token vault-ben-1 .*\(ben's pool setting\).*no fallback was used: gemini-4-neon: no Antigravity sign-in/);
});

test('w11700: a person\'s own orchestrator: its list, its start and its move check already count the same accounts, shared ones included', (t) => {
  const w = legal(t);
  w.agents.setModelList('ben', 'chat', { primary: ['opus'], fallback: [NEON] }, page('Ben'));
  const r = w.agents.resolveModels('chat', 'ben');
  const env = w.agents.orchestratorEnv({ userId: 'ben', displayName: 'Ben' }, 'ben-chat');
  assert.equal(r.model, 'opus');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, claudeToken('vault-lothsahn-1'), 'a person may use a shared token');
  const h = w.live('vault-lothsahn-1');
  Object.assign(h.info, { orchestratorRole: 'personal', requestedBy: { userId: 'ben', displayName: 'Ben' } });
  assert.equal(w.agents.orchestrators.ownerOf(h.info)?.userId, 'ben');
  assert.equal(w.nextMessage(h), undefined, 'so it is not stopped for it');
  w.refused.add('vault-lothsahn-1');
  assert.match(w.nextMessage(h) ?? '', /its model list picks gemini-4-neon now/);
  assert.equal(w.agents.orchestratorEnv({ userId: 'ben', displayName: 'Ben' }, 'ben-chat').FF_AGY_BUNDLE, bundle('vault-ben-gemini-1'));
});

test('w11700: a list with no Gemini model: it stays on Gemini while Claude is out, and one on the refused token goes there at its next message', (t) => {
  const w = legal(t, { list: { primary: ['opus'], fallback: [] } });
  const g = w.live('vault-ben-gemini-1');
  assert.deepEqual(w.agents.applyAccountConfig('test'), [], 'no stop between every two turns');
  assert.equal(w.nextMessage(g), undefined);
  assert.match(w.nextMessage(w.live('vault-ben-1')) ?? '', /picks gemini-4-neon now/);
  w.live('vault-ben-gemini-1');
  w.refused.delete('vault-ben-1');
  assert.deepEqual(w.agents.applyAccountConfig('test'), ['disp'], 'Claude has room again');
});

test('w11700: the payer pins a Google account, or one no longer shared with them: a dispatcher on an excluded Claude token stops', (t) => {
  const g = legal(t, { benPool: 'vault:vault-ben-gemini-1' });
  g.refused.clear();
  assert.equal(g.start(), `${NEON} on vault-ben-gemini-1`);
  g.googleOut('weekly 100%');
  assert.match(g.start(), /^waits: /);
  assert.match(g.move('vault-ben-2')?.why ?? '', /ben's pool setting pins vault-ben-gemini-1, which is no Claude token it may use/);
  g.live('vault-ben-2');
  assert.deepEqual(g.agents.applyAccountConfig('test'), ['disp']);
  const u = legal(t, { benPool: 'vault:vault-lothsahn-1' });
  assert.equal(u.move('vault-lothsahn-1'), undefined);
  u.vault.update('vault-lothsahn-1', { share: 'owner' });
  assert.match(u.start(), /^waits: /);
  assert.ok(u.move('vault-lothsahn-1'), 'withdrawn: it is not left running there');
});

test("w11700: a dispatcher on a Google account follows the payer's pool setting", (t) => {
  const w = legal(t, { extra: [['vault-lothsahn-gemini-1', 'antigravity', 'lothsahn', 'anyone']] });
  w.refused.add('vault-lothsahn-1');
  const g = w.live('vault-ben-gemini-1');
  assert.equal(w.nextMessage(g), undefined);
  w.store.putSettings({ pool: { ben: 'lothsahn' } });
  assert.match(w.nextMessage(g) ?? '', /may not use any more/);
  assert.equal(w.start(), `${NEON} on vault-lothsahn-gemini-1`);
  assert.equal(w.nextMessage(w.live('vault-lothsahn-gemini-1')), undefined, 'and stays where it started');
});

test('w11700: a payer who owns no Claude token (a portal on lent ones): the dispatcher runs on what is shared with them, and is not restarted for it', (t) => {
  const w = legal(t, { own: false });
  assert.equal(w.start(), 'opus on vault-lothsahn-1');
  assert.equal(w.move('vault-lothsahn-1'), undefined);
  w.refused.add('vault-lothsahn-1');
  assert.equal(w.start(), `${NEON} on vault-ben-gemini-1`);
});

test("w11700: a dispatcher whose config names a pool rotates off a held Google account inside that pool, whatever the payer's own setting", (t) => {
  const w = legal(t, { dispatcher: 'pool:ben', benPool: 'lothsahn', extra: [['vault-ben-gemini-2', 'antigravity', 'ben', 'anyone']] });
  vaultContext()!.agyHeld = (n) => (n === 'vault-ben-gemini-1' ? { why: 'weekly cap' } : undefined);
  assert.equal(w.start(), `${NEON} on vault-ben-gemini-2`);
  assert.match(w.nextMessage(w.live('vault-ben-gemini-1')) ?? '', /weekly cap.* rotates to vault-ben-gemini-2/);
});
