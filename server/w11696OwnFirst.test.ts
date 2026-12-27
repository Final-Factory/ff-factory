import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import { agySessionEnv, machineRunEnv } from './secrets.ts';
import { workerModelChoice } from './workerModel.ts';
import type { Config } from './config.ts';
import type { ModelListKind } from '../shared/modelPriority.ts';
import type { PlanUsage, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

/**
 * w11696 (lothsahn, 2026-12-27: "it's about fully using all my own subs first before falling back. The pool setting should
 * have priority over the model selection"): the pool setting says which accounts may be used, then the model list picks a
 * model among those. Each case checks the model and the account a run on it is really given.
 */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { userId: 'ben', displayName: 'Ben', role: 'owner', portal: true },
  { ...LOTH, role: 'owner', portal: true },
];
const DAY = 86_400_000;
const NEON = 'gemini-4-neon';
const claudeToken = (n: string) => `sk-ant-oat01-${n}-`.padEnd(70, 'x');
const bundle = (n: string) => JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from(JSON.stringify({ n })).toString('base64') } });

type Acct = [name: string, kind: 'claude' | 'antigravity', owner: string, share: 'owner' | 'anyone'];
const OWN_1: Acct = ['own-claude-1', 'claude', 'lothsahn', 'owner'];
const OWN_2: Acct = ['own-claude-2', 'claude', 'lothsahn', 'owner'];
const OWN_G: Acct = ['own-google-1', 'antigravity', 'lothsahn', 'owner'];
const OWN_G2: Acct = ['own-google-2', 'antigravity', 'lothsahn', 'owner'];
const SHARED_C: Acct = ['shared-claude', 'claude', 'ben', 'anyone'];
const SHARED_G: Acct = ['shared-google', 'antigravity', 'ben', 'anyone'];

/** `pct`: each account's weekly and 5-hour use; absent, 10 %. A shared account starts emptier, so ranking alone would prefer it. */
function setup(t: { after: (fn: () => void) => void }, accounts: Acct[], pool: string | undefined, o: { agySignIn?: string } = {}) {
  const dir = tmpDir('ffsb-w11696-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  const secret = new Map<string, string>();
  const nameOf = new Map<string, string>();
  for (const [name, kind, owner, share] of accounts) {
    const value = kind === 'claude' ? claudeToken(name) : bundle(name);
    const e = vault.add({ name, kind, owner, value, share });
    secret.set(value, name);
    nameOf.set(e.fingerprint, name);
  }
  const live = new Map<string, string[]>(); // the workers live on each account
  const pct = new Map<string, { session?: number; weekly?: number }>();
  const at = (name: string) => ({ session: name.startsWith('shared') ? 0 : 10, weekly: name.startsWith('shared') ? 0 : 10, ...pct.get(name) });
  const usage = (name: string): PlanUsage => ({
    available: true,
    asOf: new Date().toISOString(),
    models: [],
    session: { label: '5-hour', percent: at(name).session, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString() },
    weekly: { label: 'Weekly', percent: at(name).weekly, resetsAt: new Date(Date.now() + 3 * DAY).toISOString() },
  });
  const held = (name: string) => (at(name).weekly >= 80 ? { why: `${name}: weekly cap`, until: new Date(Date.now() + 3 * DAY).toISOString() } : undefined);
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet', 'fable'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, gemini: 'neon', ...o },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  if (pool) store.putSettings({ pool: { lothsahn: pool } });
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
  const ctx: VaultContext = {
    vault,
    payer: () => 'ben',
    poolOf: (u) => agents.poolOf(u),
    usageOf: (fp) => usage(nameOf.get(fp)!),
    agyPath: () => '/opt/agy',
    agyHeld: held,
    liveOn: (fp, except) => (live.get(nameOf.get(fp)!) ?? []).filter((id) => id !== except).length,
  };
  setVaultContext(ctx);
  // Gemini scores far above Claude: whatever keeps work on an own Claude account below is the pool setting, not the ranking.
  agents.agyQuota = (name) => (held(name) ? { out: held(name)!.why } : { resetsAt: new Date(Date.now() + 3 * DAY).toISOString(), score: 1000, hasSessionLimit: true });
  agents.agyCapHeldFor = (person) => vault.pickAgy(person, { poolPref: person ? agents.poolOf(person) : undefined, agyHeld: held })?.held?.why;
  t.after(() => {
    agents.close();
    setVaultContext(undefined);
    store.flush();
    removeTmp(dir);
  });
  const account = (env: Record<string, string | undefined>) => secret.get(env.CLAUDE_CODE_OAUTH_TOKEN ?? env.FF_AGY_BUNDLE ?? '');
  /** The model `kind` picks now and the account a run on it starts on, as "model on account". */
  const pick = (kind: ModelListKind): string => {
    const r = agents.resolveModels(kind, 'lothsahn');
    if (r.none) return 'none';
    if (kind === 'chat') return `${r.model} on ${account(agents.orchestratorEnv(LOTH, 'loth-chat'))}`;
    const env = r.engine === 'agy' ? agySessionEnv('lothsahn', 'worker', ctx, false, r.model, agents.poolOf('lothsahn')).env : machineRunEnv({ machines: {} }, { id: 'pc' }, { role: 'workers', requestedBy: LOTH }, ctx).env;
    return `${r.model} on ${account(env)}`;
  };
  const fill = (...names: string[]) => names.forEach((n) => pct.set(n, { weekly: 100, session: 100 }));
  const free = (...names: string[]) => names.forEach((n) => pct.delete(n));
  const lists = (primary: string[], fallback: string[] = []) => (['chat', 'worker', 'small'] as const).forEach((k) => agents.setModelList('lothsahn', k, { primary, fallback }, page('Lothsahn')));
  const keyOf = (name: string) => {
    const [fp] = [...nameOf].find(([, n]) => n === name)!;
    return `${name.includes('google') ? 'agy' : 'token'}:${fp}`;
  };
  return { agents, store, vault, live, pct, pick, fill, free, lists, keyOf };
}

const KINDS = ['chat', 'worker', 'small'] as const;

test('w11696: own-first with Auto lists: an own account with room beats a shared account of a model listed first', (t) => {
  const env = setup(t, [OWN_1, SHARED_C, SHARED_G], 'own-first');
  assert.equal(env.pick('small'), 'sonnet on own-claude-1');
  assert.equal(env.pick('worker'), 'opus on own-claude-1');
  assert.equal(env.pick('chat'), 'opus on own-claude-1');
  // the portal pool ranks all accounts together, as before
  env.store.putSettings({ pool: {} });
  assert.equal(env.pick('small'), `${NEON} on shared-google`);
  assert.equal(env.pick('worker'), `${NEON} on shared-google`);
});

test('w11696: several own accounts: each is used before any shared one, for every list', (t) => {
  const env = setup(t, [OWN_1, OWN_2, SHARED_C, SHARED_G], 'own-first');
  env.lists([NEON], ['opus']);
  for (const k of KINDS) {
    env.free('own-claude-1', 'own-claude-2');
    env.fill('own-claude-1');
    assert.equal(env.pick(k), 'opus on own-claude-2', `${k}: one own account full, the next own one`);
    env.fill('own-claude-2');
    env.free('own-claude-1');
    assert.equal(env.pick(k), 'opus on own-claude-1', `${k}: the other way round`);
    env.fill('own-claude-1');
    assert.equal(env.pick(k), `${NEON} on shared-google`, `${k}: no own account has room: the list as it stands on the shared ones`);
  }
});

test('w11696: mixed providers: the list orders the own accounts, and a later model on an own account beats the first on a shared one', (t) => {
  const env = setup(t, [OWN_1, OWN_2, OWN_G, OWN_G2, SHARED_C, SHARED_G], 'own-first');
  env.lists([NEON], ['opus']);
  for (const k of KINDS) {
    env.free('own-google-1', 'own-google-2', 'own-claude-1', 'own-claude-2');
    env.fill('own-google-1');
    assert.equal(env.pick(k), `${NEON} on own-google-2`, k);
    env.fill('own-google-2');
    env.fill('own-claude-1');
    assert.equal(env.pick(k), 'opus on own-claude-2', `${k}: own Google full: own Claude before shared Google`);
    env.fill('own-claude-2');
    assert.equal(env.pick(k), `${NEON} on shared-google`, k);
  }
  env.free('own-google-1', 'own-google-2');
  env.lists(['opus'], [NEON]);
  for (const k of KINDS) assert.match(env.pick(k), new RegExp(`^${NEON} on own-google-`), `${k}: own Claude full: own Google before shared Claude`);
});

test('w11696: "room" is what a run of that kind needs: a held own Claude account is out for workers, not for the orchestrator', (t) => {
  const env = setup(t, [OWN_1, SHARED_C, SHARED_G], 'own-first');
  env.lists([NEON], ['opus']);
  env.pct.set('own-claude-1', { session: 85 });
  assert.equal(env.pick('worker'), `${NEON} on shared-google`);
  assert.equal(env.pick('small'), `${NEON} on shared-google`);
  assert.equal(env.pick('chat'), 'opus on own-claude-1');
});

test('w11696: no listed model can run on an own account: the list goes to the shared accounts, never a model outside it', (t) => {
  const env = setup(t, [OWN_G, SHARED_C, SHARED_G], 'own-first');
  env.lists(['opus']);
  for (const k of KINDS) assert.equal(env.pick(k), 'opus on shared-claude', k);
});

test('w11696: a pin and another person\'s pool come before the list too, the orchestrator included', (t) => {
  for (const agySignIn of [undefined, 'shared-google']) {
    const env = setup(t, [OWN_1, OWN_2, OWN_G, SHARED_C, SHARED_G], 'vault:own-claude-2', { agySignIn });
    env.lists([NEON], ['opus']);
    for (const k of KINDS) assert.equal(env.pick(k), 'opus on own-claude-2', `${k}, agySignIn ${agySignIn}`);
    env.store.putSettings({ pool: { lothsahn: 'vault:own-google-1' } });
    for (const k of KINDS) assert.equal(env.pick(k), `${NEON} on own-google-1`, `${k}, agySignIn ${agySignIn}`);
    env.store.putSettings({ pool: { lothsahn: 'ben' } });
    for (const k of KINDS) assert.equal(env.pick(k), `${NEON} on shared-google`, `${k}, agySignIn ${agySignIn}`);
    env.store.putSettings({ pool: { lothsahn: 'own-first' } });
    for (const k of KINDS) assert.equal(env.pick(k), `${NEON} on own-google-1`, `${k}, agySignIn ${agySignIn}`);
  }
});

test('w11696: config orchestrator.agySignIn stays the sign-in of a person on the portal pool and of the dispatcher', (t) => {
  const env = setup(t, [OWN_1, OWN_G, SHARED_C, SHARED_G], undefined, { agySignIn: 'shared-google' });
  env.lists([NEON], ['opus']);
  assert.equal(env.pick('chat'), `${NEON} on shared-google`);
});

test('w11696: a running worker goes to another provider\'s own account before a shared one of its own provider', (t) => {
  const env = setup(t, [OWN_1, OWN_2, OWN_G, SHARED_C, SHARED_G], 'own-first');
  env.lists(['opus'], [NEON]);
  const now = new Date().toISOString();
  const w = { id: 'w1', title: 'w1', brief: 'x', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [], humanAsked: true, status: 'running', createdAt: now, updatedAt: now, sessionIds: ['s1'], overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
  env.store.putWork(w);
  const on = (name: string, more: Partial<SessionInfo> = {}) => ({ id: 's1', kind: 'worker', machineId: 'pc', status: 'idle', model: name.includes('google') ? NEON : 'opus', account: env.keyOf(name), requestedBy: LOTH, sdkSessionId: 'c1', ...more }) as SessionInfo;
  const plan = (i: SessionInfo) => (env.agents as unknown as { modelPlan(i: SessionInfo, h: WorkItem[]): { model: string; fresh?: true } | undefined }).modelPlan(i, [w]);

  env.fill('own-claude-1');
  assert.equal(plan(on('own-claude-1')), undefined, 'another own Claude account has room: same provider, conversation kept');
  env.fill('own-claude-2');
  assert.equal(plan(on('own-claude-1'))?.model, NEON);
  assert.equal(plan(on('own-claude-1'))?.fresh, true, 'a new conversation with a hand-off');
  assert.equal(plan(on('own-claude-1', { modelPinned: 'asked' })), undefined, 'a model a person named stays');
  assert.equal(plan(on('shared-claude')), undefined, 'already on a shared account: no bounce');
  env.fill('own-google-1');
  assert.equal(plan(on('own-claude-1')), undefined, 'no own account has room: a shared Claude account, conversation kept');
  env.free('own-claude-2');
  assert.equal(plan(on('own-google-1'))?.model, 'opus', 'own Google full, own Claude has room');
});

test('w11696: a worker on Gemini whose person pins a Claude account moves to it instead of waiting for a Google account', (t) => {
  const env = setup(t, [OWN_1, SHARED_C, SHARED_G], 'vault:own-claude-1');
  const i = { id: 's1', kind: 'worker', machineId: 'pc', status: 'idle', model: NEON, account: env.keyOf('shared-google'), requestedBy: LOTH, ranFor: 'lothsahn', sdkSessionId: 'c1' } as SessionInfo;
  const plan = (env.agents as unknown as { modelPlan(i: SessionInfo, h: WorkItem[]): { model: string } | undefined }).modelPlan(i, []);
  assert.equal(plan?.model, 'opus');
  assert.equal(env.vault.agyServes(i.account!, 'lothsahn', 'vault:own-claude-1'), false);
  assert.equal(env.vault.agyServes(i.account!, 'lothsahn', 'own-first'), true);
  assert.equal(env.vault.agyServes(i.account!, 'lothsahn', 'ben'), true);
});

test('w11696: a worker does not count itself in the one-at-a-time slot of its own account near the weekly line', (t) => {
  const env = setup(t, [OWN_1, OWN_G, SHARED_C], 'own-first');
  env.lists(['opus'], [NEON]);
  env.pct.set('own-claude-1', { weekly: 96 });
  const i = { id: 's1', kind: 'worker', machineId: 'pc', status: 'idle', model: 'opus', account: env.keyOf('own-claude-1'), requestedBy: LOTH, sdkSessionId: 'c1' } as SessionInfo;
  const plan = () => (env.agents as unknown as { modelPlan(i: SessionInfo, h: WorkItem[]): { model: string } | undefined }).modelPlan(i, []);
  env.live.set('own-claude-1', ['s1']);
  assert.equal(plan(), undefined, 'the slot is its own');
  env.live.set('own-claude-1', ['s2']);
  assert.equal(plan()?.model, NEON, 'another worker has it');
  // The same with a second token that serves another computer only, on own-first and on the portal pool.
  for (const pool of ['own-first', undefined]) {
    const two = setup(t, [OWN_1, OWN_2, OWN_G], pool);
    two.lists(['opus'], [NEON]);
    two.pct.set('own-claude-1', { weekly: 96 });
    two.vault.update('own-claude-2', { machines: ['other'] });
    two.live.set('own-claude-1', ['s1']);
    const at = { ...i, account: two.keyOf('own-claude-1') } as SessionInfo;
    assert.equal((two.agents as unknown as { modelPlan(i: SessionInfo, h: WorkItem[]): unknown }).modelPlan(at, []), undefined, String(pool));
  }
});

test('w11696: an own Claude token for some computers or other roles is room only for a worker it serves', (t) => {
  const env = setup(t, [OWN_1, OWN_G, SHARED_C], 'own-first');
  env.lists(['opus'], [NEON]);
  const at = (machine?: string) => env.agents.resolveModels('worker', 'lothsahn', undefined, machine).model;
  const plan = () => (env.agents as unknown as { modelPlan(i: SessionInfo, h: WorkItem[]): { model: string } | undefined }).modelPlan({ id: 's1', kind: 'worker', machineId: 'pc', status: 'idle', model: 'opus', account: env.keyOf('own-claude-1'), requestedBy: LOTH, sdkSessionId: 'c1' } as SessionInfo, []);
  env.vault.update('own-claude-1', { machines: ['pc'] });
  assert.deepEqual([at('pc'), at('other'), at()], ['opus', NEON, 'opus']);
  assert.equal(plan(), undefined, 'live on the computer the token is for: it stays');
  env.vault.update('own-claude-1', { machines: ['*'], roles: ['standing'] });
  assert.deepEqual([at('pc'), at()], [NEON, NEON]);
});

test('w11692: a small start on a pin that is used up waits for Sonnet, not for a Gemini model the pin has no sign-in for', (t) => {
  const env = setup(t, [OWN_1, SHARED_C, SHARED_G], 'vault:own-claude-1');
  env.fill('own-claude-1');
  assert.equal(env.agents.workerForcedModel('lothsahn', true, undefined, 'pc'), undefined, 'Auto: the small start\'s own default, Sonnet');
  env.lists([NEON], ['sonnet']);
  assert.equal(env.agents.workerForcedModel('lothsahn', true, undefined, 'pc'), 'sonnet');
});

/** The model and pin a start on `machine` gives its session, by the two steps start_agent and a pair leg take. */
const started = (env: ReturnType<typeof setup>, machine: string, a: { model?: string; model_reason?: string }) => {
  const agents = env.agents as unknown as {
    target: unknown;
    machines: Record<string, unknown>;
    startModel(p: { model?: string; asked?: true }, forced: string | undefined, person: string, small: boolean, machine: string): string | undefined;
    startWorker(r: Record<string, unknown>): unknown;
  };
  let got: { model?: string; modelPinned?: string } = {};
  agents.target = () => ({ machine, machineSandbox: 'sb' });
  agents.machines.require = () => ({ id: machine, status: 'online' });
  agents.machines.requireSandbox = () => ({ id: 'sb', status: 'ready' });
  agents.machines.createSession = (_m: string, o: typeof got) => {
    got = o;
    throw new Error('captured');
  };
  const small = Agents.smallStart(a.model_reason);
  const forced = env.agents.workerForcedModel('lothsahn', small);
  const picked = workerModelChoice({ models: ['opus', 'sonnet', 'fable', 'haiku'], defaultModel: 'opus' }, a, 'orchestrator', forced);
  const model = agents.startModel(picked, forced, 'lothsahn', small, machine);
  assert.throws(() => agents.startWorker({ prompt: 'x', from: 'orchestrator', requestedBy: LOTH, model, small, ...(picked.asked ? { modelPinned: 'asked' } : {}) }), /captured/);
  return [got.model, got.modelPinned];
};

test('w11696: a start picks again for its computer, where an own Claude token may not serve; a model a person asked for stays', (t) => {
  const env = setup(t, [OWN_1, OWN_G, SHARED_C], 'own-first');
  env.vault.update('own-claude-1', { machines: ['pc'] });
  // Auto, and Gemini scores low: Claude is its pick where the own token serves.
  env.agents.agyQuota = () => ({ resetsAt: new Date(Date.now() + 3 * DAY).toISOString(), score: 0.001, hasSessionLimit: true });
  const small = { model_reason: 'small: one line' };
  assert.deepEqual(started(env, 'pc', small), ['sonnet', undefined]);
  for (const a of [small, { ...small, model: 'sonnet' }, { ...small, model: 'haiku' }, {}, { model: 'opus' }]) {
    assert.deepEqual(started(env, 'other', a), [NEON, undefined], JSON.stringify(a));
  }
  env.lists(['opus'], [NEON]);
  assert.deepEqual(started(env, 'other', { model: 'opus', model_reason: 'asked: use opus' }), ['opus', 'asked']);
  assert.deepEqual(started(env, 'other', {}), [NEON, undefined]);
});

test('w11696: a Claude token for other computers or roles is no fallback for a worker either, in every pass and pool', (t) => {
  for (const pool of ['own-first', undefined]) {
    const env = setup(t, [OWN_1, SHARED_G], pool);
    env.lists(['opus'], [NEON]);
    env.vault.update('own-claude-1', { machines: ['pc'] });
    const plan = (machineId: string) => (env.agents as unknown as { modelPlan(i: SessionInfo, h: WorkItem[]): { model: string } | undefined }).modelPlan({ id: 's1', kind: 'worker', machineId, status: 'idle', model: NEON, account: env.keyOf('shared-google'), requestedBy: LOTH, sdkSessionId: 'c1' } as SessionInfo, []);
    assert.equal(env.agents.resolveModels('worker', 'lothsahn', undefined, 'other').model, NEON, String(pool));
    // Used up, not held by the portal's weekly cap: a worker leaves a capped account whatever else has room (w9590).
    env.agents.agyCapHeldFor = undefined;
    env.fill('shared-google');
    assert.equal(plan('other'), undefined, 'no token of theirs runs there: it waits for Google');
    assert.equal(plan('pc')?.model, 'opus', 'the token serves this computer: it moves');
  }
});
