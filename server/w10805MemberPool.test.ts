import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager, setAgyQueryForTesting, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { Vault, eligible, newKeyText, setVaultContext } from './vault.ts';
import { ClaudeLending, lentFor, type LendingPeople } from './claudeLending.ts';
import { checkUserPrefsBody, mergeHubPrefs } from './accountBroker.ts';
import { TokenSwitch, orchestratorOut } from './tokenSwitch.ts';
import { tokenKey, type TokenRefusal } from './usage.ts';
import type { Config } from './config.ts';
import type { PlanUsage, Requester, SessionInfo, UserInfo } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';

// w10805: a member invited to a project, with no Claude account and no pool setting, works from the shared accounts by default.
/** Accounts (their values) Claude refuses: every turn on one ends on REFUSED_LINE, as Claude Code words it. */
const refusedByClaude = new Set<string>();
const REFUSED_LINE = 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}';
const answers = fakeQuery({ stepMs: 1 });
setQueryForTesting(((a: Parameters<typeof answers>[0]) => {
  const q = answers(a);
  if (!refusedByClaude.has(a.options?.env?.CLAUDE_CODE_OAUTH_TOKEN ?? '')) return q;
  const next = q.next.bind(q);
  q.next = async (...x) => {
    const r = await next(...x);
    return !r.done && r.value.type === 'result' ? { ...r, value: { ...r.value, is_error: true, result: REFUSED_LINE } as never } : r;
  };
  return q;
}) as never);
setAgyQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const tok = (c: string) => `sk-ant-oat01-${c.repeat(44)}`;
const [SHARED, PRIVATE, LOTH] = ['s', 'p', 'l'].map(tok);
const INVITEE: Requester = { userId: 'invitee', displayName: 'Invitee' };
const PEOPLE: UserInfo[] = [
  { userId: 'ben', displayName: 'Ben', role: 'owner' },
  { ...INVITEE, role: 'member' },
];
const usedUp = (): PlanUsage => ({
  available: true,
  asOf: new Date().toISOString(),
  models: [],
  session: { label: '5-hour', percent: 10, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
  weekly: { label: 'Weekly', percent: 100, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
});

async function until(what: string, cond: () => boolean) {
  const end = Date.now() + 20_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function world(t: { after: (fn: () => Promise<void>) => void }, more: { agentProvider?: Config['agentProvider'] } = {}) {
  const dir = tmpDir('ffsb-w10805-member-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vaultAt = (name: string) => new Vault({ file: path.join(dir, name), key: () => ({ file: keyFile }) });
  const hub = vaultAt('hub.json');
  const cell = vaultAt('cell.json');
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, ...(more.agentProvider ? {} : { gemini: 'off' }) },
    ...more,
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
  const used = new Set<string>();
  const refusals = new Map<string, TokenRefusal>();
  const usageOf = (fp: string): PlanUsage | undefined => {
    const no = refusals.get(`token:${fp}`);
    if (no) return { available: true, asOf: new Date().toISOString(), models: [], refused: { at: new Date(no.at).toISOString(), why: no.why } };
    return used.has(`token:${fp}`) ? usedUp() : undefined;
  };
  /** Google sign-ins the weekly cap holds, by name. */
  const capHeld = new Set<string>();
  const agyHeld = (name: string) => (capHeld.has(name) ? { why: `${name} is held at the weekly cap (80%)`, until: new Date(Date.now() + 4 * 86_400_000).toISOString() } : undefined);
  setVaultContext({ vault: cell, payer: () => 'ben', poolOf: (u) => agents.poolOf(u), usageOf, agyPath: () => '/opt/agy', agyHeld });
  agents.agyQuota = (name) => {
    const held = agyHeld(name);
    return held ? { out: held.why, resetsAt: held.until } : {};
  };

  // As server/index.ts wires them.
  const view = (x: { entry: { name: string; last4: string; fingerprint: string }; view: { state: string; why: string } }) => ({ key: `token:${x.entry.fingerprint}`, label: `${x.entry.name} …${x.entry.last4}`, state: x.view.state, why: x.view.why });
  agents.tokenOwner = (account) => cell.list().find((e) => `token:${e.fingerprint}` === account)?.owner;
  agents.tokenServes = (account, person) => cell.claudeServes(account, person, agents.poolOf(person));
  agents.tokenGone = (account) => cell.gone(account);
  agents.orchestratorTokenOut = (account, pool, person) => orchestratorOut([[pool, cell.claudePoolFor(person, { poolPref: pool, usageOf }).map(view)]], account, pool);

  const label = (account: string) => cell.list().find((e) => `token:${e.fingerprint}` === account)?.name;
  const tokenSwitch = new TokenSwitch({
    label,
    meters: (account) => usageOf(account.slice('token:'.length)),
    markOut: () => {},
    out: () => false,
    serves: (s) => !!s.account && !!agents.orchestratorTokenOut?.(s.account, agents.poolOf(INVITEE.userId), INVITEE.userId),
    resume: (s, text) => void sessions.send(s.id, text, 'system'),
    hold: () => [],
    note: () => [],
    log: () => {},
    markRefused: (account, no) => !refusals.has(account) && !!refusals.set(account, no),
  });
  sessions.events.on('turnEnd', (s: { info: SessionInfo }) => {
    const id = s.info.id;
    setTimeout(() => {
      const info = store.sessions.get(id);
      if (info) tokenSwitch.turnEnded(info);
    }, 20).unref();
  });

  // Ben is an owner of this project; Lothsahn is not in it.
  const people: LendingPeople = {
    accounts: () => [{ userId: 'ben' }, { userId: 'lothsahn' }, { userId: 'invitee' }],
    roleIn: (u, p) => (p !== 'lens' ? undefined : u === 'ben' ? 'owner' : u === 'invitee' ? 'member' : undefined),
  };
  const lending = new ClaudeLending(dir);
  /** One hub push: the lent accounts, then the people's preferences, which name nobody (the hub does not know Invitee). */
  const hubPush = () => {
    cell.syncFromHub(lentFor({ id: 'lens', remote: false }, people, lending, (o) => hub.lendable(o)) ?? [], (p) => p === 'ben' || p === 'invitee');
    const prefs = checkUserPrefsBody({ version: 1, pool: {}, modelLists: {}, dispatcherModels: null });
    assert.ok(typeof prefs !== 'string');
    const { patch } = mergeHubPrefs(store.settings, prefs);
    if (Object.keys(patch).length) store.putSettings(patch);
  };
  t.after(async () => {
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    setVaultContext(undefined);
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });
  const results = (id: string) => store.readTranscript(id).filter((e) => e.kind === 'result').length;
  const say = async (id: string, text: string) => {
    const before = results(id);
    sessions.send(id, text, 'human');
    await until(`an answer to "${text}"`, () => results(id) > before && sessions.get(id)?.info.status === 'idle');
  };
  return { hub, cell, store, sessions, agents, used, refusals, capHeld, lending, hubPush, say };
}

test('w10805: a freshly invited member with no token and no pool setting sends a first message, stays on the shared account, and no hub push undoes it', async (t) => {
  const w = world(t);
  w.hub.add({ name: 'ben-shared', kind: 'claude', owner: 'ben', value: SHARED, share: 'anyone' });
  w.hub.add({ name: 'loth-private', kind: 'claude', owner: 'lothsahn', value: LOTH, share: 'owner' });
  w.hubPush();
  assert.deepEqual(w.cell.list().map((e) => e.name).sort(), ['ben-shared'], "Lothsahn's own account stays out of a project they are not in");
  assert.equal(w.store.settings.pool, undefined, 'nobody set a pool');

  const o = w.agents.orchestrators.personalFor(INVITEE);
  await w.say(o.info.id, 'first');
  assert.equal(o.info.account, tokenKey(SHARED));

  const texts = () => w.store.readTranscript(o.info.id).map((e) => ('text' in e ? String(e.text) : '')).join('\n');
  for (const round of ['second', 'third']) {
    assert.deepEqual(w.agents.applyAccountConfig('test'), [], 'the 30 s check leaves it running');
    w.hubPush();
    await w.say(o.info.id, round);
    assert.equal(o.info.account, tokenKey(SHARED));
  }
  assert.doesNotMatch(texts(), /w1717|w5921|restarts/, 'its process was never moved');
});

test("w10805: a member's orchestrator on a used-up account moves to another lent one, and stays put when there is none", async (t) => {
  const w = world(t);
  w.hub.add({ name: 'ben-shared', kind: 'claude', owner: 'ben', value: SHARED, share: 'anyone' });
  w.hub.add({ name: 'loth-private', kind: 'claude', owner: 'lothsahn', value: LOTH, share: 'owner' });
  w.hubPush();
  const o = w.agents.orchestrators.personalFor(INVITEE);
  await w.say(o.info.id, 'first');
  const move = () => (w.agents as unknown as { orchestratorPoolMove(s: unknown): string | undefined }).orchestratorPoolMove(o);
  w.used.add(tokenKey(SHARED));
  assert.equal(move(), undefined, 'the only account with room is not in this project: nowhere to move');
  w.hub.add({ name: 'ben-private', kind: 'claude', owner: 'ben', value: PRIVATE, share: 'owner' });
  w.hubPush();
  assert.match(move() ?? '', /ben-shared .*w1745/);
  await w.say(o.info.id, 'second');
  assert.equal(o.info.account, tokenKey(PRIVATE));
});

test("w10805: an owner's own account lent to the project serves a member with no token and no pool setting, until the lending is switched off", async (t) => {
  const w = world(t);
  w.hub.add({ name: 'ben-1', kind: 'claude', owner: 'ben', value: PRIVATE, share: 'owner' });
  w.hubPush();
  assert.equal(w.cell.list()[0].share, 'owner', 'the push does not change its sharing');
  const o = w.agents.orchestrators.personalFor(INVITEE);
  await w.say(o.info.id, 'first');
  for (const round of ['second', 'third']) {
    assert.deepEqual(w.agents.applyAccountConfig('test'), [], 'the 30 s check leaves it running');
    w.hubPush();
    await w.say(o.info.id, round);
    assert.equal(o.info.account, tokenKey(PRIVATE));
  }
  const text = w.store.readTranscript(o.info.id).map((e) => ('text' in e ? String(e.text) : '')).join('\n');
  assert.doesNotMatch(text, /w1717|w5921|restarts/, 'its process was never moved');
  assert.equal(w.store.settings.pool, undefined, 'nobody set a pool');

  w.lending.set('ben', 'lens', false);
  w.hubPush();
  assert.deepEqual(w.cell.list(), []);
  assert.equal(w.cell.claudeServes(tokenKey(PRIVATE), 'invitee'), false);
  assert.throws(() => w.agents.orchestratorEnv(INVITEE), /invitee has no Claude token in the vault.*sign-ins in the projects/);
  assert.deepEqual(w.agents.applyAccountConfig('test'), [o.info.id], 'the 30 s check stops its running process');
  const before = w.store.readTranscript(o.info.id).filter((e) => e.kind === 'result').length;
  try {
    w.sessions.send(o.info.id, 'fourth', 'human');
  } catch {
    // a refusal may also be thrown at the sender
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(w.store.readTranscript(o.info.id).filter((e) => e.kind === 'result').length, before, 'its running orchestrator answers no further message either');
});

test("w10805: on the hub an owner's own account still serves nobody else, and in a cell a pasted one does not either", (t) => {
  const w = world(t);
  w.hub.add({ name: 'ben-1', kind: 'claude', owner: 'ben', value: PRIVATE, share: 'owner' });
  const lent = { ...w.hub.list()[0], fromHub: { id: 'abcd1234' } };
  const run = (userId?: string, more = {}) => ({ role: 'workers' as const, machineId: 'm', userId, ...more });
  assert.equal(w.hub.claudeServes(tokenKey(PRIVATE), 'lothsahn'), false);
  assert.equal(w.hub.claudeServes(tokenKey(PRIVATE), 'lothsahn', 'vault:ben-1'), false, 'nor by pinning it');
  assert.equal(w.hub.claudeServes(tokenKey(PRIVATE), 'ben'), true);
  w.cell.add({ name: 'ben-pasted', kind: 'claude', owner: 'ben', value: SHARED, share: 'owner' });
  assert.equal(w.cell.claudeServes(tokenKey(SHARED), 'invitee'), false);
  assert.equal(eligible(lent, run('invitee')), true);
  assert.equal(eligible(lent, run('invitee', { ownPoolOnly: true })), false, 'an own-pool-only run keeps to its own accounts');
  assert.equal(eligible(lent, run(undefined)), false, 'work of nobody is no member');
});

const GOOGLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });
const transcript = (w: ReturnType<typeof world>, id: string) => w.store.readTranscript(id).map((e) => ('text' in e ? String(e.text) : '')).join('\n');

test("w10805: a member whose stopped orchestrator names a Google account that is gone, in a project on agy whose Google account the cap holds, is answered on the lent Claude account with no error", async (t) => {
  const w = world(t, { agentProvider: { orchestrator: 'agy', dispatcher: 'agy', workers: 'agy' } });
  w.hub.add({ name: 'ben-1', kind: 'claude', owner: 'ben', value: PRIVATE, share: 'owner' });
  w.hub.add({ name: 'ben-google', kind: 'antigravity', owner: 'ben', value: GOOGLE, share: 'anyone' });
  w.hubPush();
  const o = w.agents.orchestrators.personalFor(INVITEE);
  Object.assign(o.info, { account: 'agy:f2208e3a28c7', runtime: 'agy', sdkSessionId: 'old-agy-conversation', status: 'stopped' });

  await w.say(o.info.id, 'with room on Google');
  assert.match(o.info.account ?? '', /^agy:/, 'this project prefers Google');
  assert.notEqual(o.info.account, 'agy:f2208e3a28c7', 'never the account that is gone');

  w.sessions.get(o.info.id).stop(false);
  await until('the stop', () => !w.sessions.get(o.info.id).live);
  Object.assign(o.info, { account: 'agy:f2208e3a28c7' });
  w.capHeld.add('ben-google');
  for (const text of ['first', 'second']) {
    await w.say(o.info.id, text);
    assert.equal(o.info.account, tokenKey(PRIVATE));
    assert.deepEqual(w.agents.applyAccountConfig('test'), [], 'the 30 s check leaves it running');
    w.hubPush();
  }
  assert.ok(!w.store.readTranscript(o.info.id).some((e) => e.kind === 'error'));
  assert.doesNotMatch(transcript(w, o.info.id), /has no Claude token|failed for this chat|unavailable/);
});

test("w10805: an owner's old account pasted into the project never serves a member with no pool setting", async (t) => {
  const w = world(t);
  w.cell.add({ name: 'ben-old', kind: 'claude', owner: 'ben', value: SHARED, share: 'owner' });
  assert.throws(() => w.agents.orchestratorEnv(INVITEE), /has no Claude token/);
  w.hub.add({ name: 'ben-1', kind: 'claude', owner: 'ben', value: PRIVATE, share: 'owner' });
  w.hubPush();
  const o = w.agents.orchestrators.personalFor(INVITEE);
  await w.say(o.info.id, 'first');
  assert.equal(o.info.account, tokenKey(PRIVATE));
});

test("w10805: a member on Ben's pool whose chat lands on an old account Claude refuses is moved to the lent one by itself", async (t) => {
  const w = world(t);
  t.after(async () => refusedByClaude.clear());
  w.cell.add({ name: 'ben-old', kind: 'claude', owner: 'ben', value: SHARED, share: 'owner' });
  w.store.putSettings({ pool: { invitee: 'ben' } });
  refusedByClaude.add(SHARED);
  const o = w.agents.orchestrators.personalFor(INVITEE);
  w.hub.add({ name: 'ben-1', kind: 'claude', owner: 'ben', value: PRIVATE, share: 'owner' });
  w.used.add(tokenKey(PRIVATE));
  w.hubPush();
  w.sessions.send(o.info.id, 'first', 'human');
  await until('a start on the old account', () => o.info.account === tokenKey(SHARED));
  w.used.clear();
  await until('an answer on the lent account', () => o.info.account === tokenKey(PRIVATE) && o.info.status === 'idle' && /^Echo/.test(o.info.lastResult ?? ''));
  assert.deepEqual([...w.refusals.keys()], [tokenKey(SHARED)]);
  await w.say(o.info.id, 'second');
  assert.equal(o.info.account, tokenKey(PRIVATE), 'and never goes back');
});
