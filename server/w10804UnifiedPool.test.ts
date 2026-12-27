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
import { Vault, newKeyText, normalizeShare, poolPreferenceOf, setVaultContext, withPool, type VaultContext } from './vault.ts';
import { agyCapState } from './agyCap.ts';
import { pickAgyPool, type AgyPoolAccount } from './tokenPool.ts';
import { agySessionEnv, machineRunEnv } from './secrets.ts';
import type { Config } from './config.ts';
import type { AgyQuotaGroup, PlanUsage, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { startTestMachine } from './testMachine.ts';

/**
 * w10804 (Track B, step 5 of w10796):
 * 1. Unified portal pool (`share: 'anyone'` / `'pool'`): brand-new invited `member` with zero personal vault entries
 *    and zero `set_pool` calls starts both Claude and Gemini workers on the shared pool; `share: 'owner'` stays private.
 * 2. Multi-account Google ranking (`pickAgyPool()`): rotates across multiple Google accounts using `rankQuotaCandidates`,
 *    automatically skipping capped (`agyCap`), exhausted, or unhealthy sign-ins, and falls back to Claude when all are capped.
 * 3. Broader cross-provider fallback: persistent non-quota runtime errors (e.g. broken `agy` / missing tool) fall back
 *    after 1 retry; live idle Claude workers on 5-hour holds shift to Gemini when Gemini has headroom.
 */

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);
setAgyQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const CASSIDY: Requester = { userId: 'cassidy', displayName: 'Cassidy' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner' },
  // Brand-new invited member assigned to the project with zero personal vault entries and zero settings.pool setup.
  { ...CASSIDY, role: 'member' },
];

const CLAUDE_SHARED = 'sk-ant-oat01-ben-shared-' + 'a'.repeat(46);
const CLAUDE_PERSONAL = 'sk-ant-oat01-ben-personal-' + 'p'.repeat(44);
const CLAUDE_CASSIDY = 'sk-ant-oat01-cassidy-own-' + 'c'.repeat(45);
const AGY_BUNDLE_1 = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{"acct":"1"}').toString('base64') } });
const AGY_BUNDLE_2 = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{"acct":"2"}').toString('base64') } });
const AGY_BUNDLE_3 = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{"acct":"3"}').toString('base64') } });

const NOW = Date.now();
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

async function until(what: string, cond: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const meter = (sessionPct: number, weeklyPct: number): PlanUsage => ({
  available: true,
  asOf: new Date().toISOString(),
  models: [],
  session: { label: '5-hour', percent: sessionPct, resetsAt: iso(Date.now() + 2 * 3_600_000) },
  weekly: { label: 'Weekly', percent: weeklyPct, resetsAt: iso(Date.now() + 3 * DAY) },
});

const item = (id: string, by: Requester = CASSIDY): WorkItem => {
  const now = new Date().toISOString();
  return { id, title: `${id} work`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'queued', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [] };
};
const idOf = (text: string) => text.match(/agent (\S+)/)?.[1] ?? '';
const replies = (store: Store, id: string) => store.readTranscript(id).filter((e) => e.kind === 'result').length;

test('w10804: pickAgyPool ranks multiple Google accounts by quota/reset and skips capped, exhausted, and unhealthy sign-ins', () => {
  const quotaOf = (weeklyPct: number, weeklyDays: number, fivePct = 10): AgyQuotaGroup[] => [
    {
      group: 'Gemini Pro',
      weekly: { label: 'Weekly', percent: weeklyPct, resetsAt: iso(NOW + weeklyDays * DAY) },
      fiveHour: { label: '5-hour', percent: fivePct, resetsAt: iso(NOW + 3 * 3_600_000) },
    },
  ];

  const a1: AgyPoolAccount = { id: '1', name: 'agy-ben-1', fingerprint: 'fp1', owner: 'ben', share: 'anyone', quota: quotaOf(20, 2, 10), capPercent: 80 };
  const a2: AgyPoolAccount = { id: '2', name: 'agy-ben-2', fingerprint: 'fp2', owner: 'ben', share: 'anyone', quota: quotaOf(30, 5, 10), capPercent: 80 };
  const a3: AgyPoolAccount = { id: '3', name: 'agy-ben-3', fingerprint: 'fp3', owner: 'ben', share: 'anyone', quota: quotaOf(10, 4, 10), capPercent: 80, unhealthy: { why: 'agy -p failed: invalid_grant' } };

  // Account 1 resets sooner (higher %/day score up to 80% cap) and account 3 is skipped because unhealthy.
  const p1 = pickAgyPool([a1, a2, a3], { now: NOW });
  assert.equal(p1.account?.name, 'agy-ben-1');
  assert.equal(p1.views.get('3')?.state, 'unhealthy');

  // Account 1 hits its 80% weekly cap -> rotates automatically to account 2.
  const a1Capped: AgyPoolAccount = { ...a1, capHeld: { why: 'Gemini weekly 82% used, at or over 80% cap', until: iso(NOW + 2 * DAY) } };
  const p2 = pickAgyPool([a1Capped, a2, a3], { now: NOW });
  assert.equal(p2.account?.name, 'agy-ben-2');
  assert.equal(p2.views.get('1')?.state, 'capped');

  // Account 2 hits 100% 5-hour quota (exhausted) while account 1 is capped and account 3 is unhealthy -> held with earliest reset.
  const a2Exhausted: AgyPoolAccount = { ...a2, quota: quotaOf(30, 5, 100) };
  const p3 = pickAgyPool([a1Capped, a2Exhausted, a3], { now: NOW });
  assert.equal(p3.account, undefined);
  assert.equal(p3.views.get('2')?.state, 'exhausted');
  assert.ok(p3.held);
  assert.match(p3.held.why, /agy-ben-1.*agy-ben-2.*agy-ben-3/);
  assert.ok(p3.held.next);
});

test('w10804: normalizeShare, poolPreferenceOf, withPool, and own-first / vault:<name> preferences', (t) => {
  assert.equal(normalizeShare('pool'), 'anyone');
  assert.equal(normalizeShare('anyone'), 'anyone');
  assert.equal(normalizeShare('personal'), 'owner');
  assert.equal(normalizeShare('owner'), 'owner');

  const dir = tmpDir('ffsb-w10804-pref-');
  t.after(() => removeTmp(dir));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  const shared = vault.add({ name: 'shared-claude', kind: 'claude', owner: 'ben', value: CLAUDE_SHARED, share: 'pool' as never });
  assert.equal(shared.share, 'anyone');
  vault.add({ name: 'personal-claude', kind: 'claude', owner: 'ben', value: CLAUDE_PERSONAL, share: 'personal' as never });
  const own = vault.add({ name: 'cassidy-claude', kind: 'claude', owner: 'cassidy', value: CLAUDE_CASSIDY, share: 'owner' });

  // withPool supports 'pool' (default), 'own-first', 'vault:<name>', and '<otherLogin>'.
  const people = ['ben', 'cassidy'];
  const hasPool = (u: string) => vault.hasClaudeFor(u) || vault.hasAgyFor(u);
  const hasEntry = (name: string) => vault.list().some((e) => e.name === name);
  assert.deepEqual(withPool({ cassidy: 'ben' }, 'cassidy', 'pool', people, hasPool, hasEntry), {});
  assert.deepEqual(withPool({}, 'cassidy', 'own-first', people, hasPool, hasEntry), { cassidy: 'own-first' });
  assert.deepEqual(withPool({}, 'cassidy', 'vault:shared-claude', people, hasPool, hasEntry), { cassidy: 'vault:shared-claude' });
  assert.deepEqual(poolPreferenceOf({ cassidy: 'own-first' }, 'cassidy'), { mode: 'own-first' });
  assert.deepEqual(poolPreferenceOf({ cassidy: 'vault:shared-claude' }, 'cassidy'), { mode: 'pin', pin: 'shared-claude' });
  assert.deepEqual(poolPreferenceOf({}, 'cassidy'), { mode: 'pool' });

  // own-first prefers Cassidy's own token when usable, and falls back to shared portal pool when Cassidy's own is held.
  const ownUsage = meter(10, 20);
  const heldUsage = meter(85, 20);
  const sharedUsage = meter(10, 20);
  const ctxOwnOk: VaultContext = {
    vault,
    poolOf: () => 'own-first',
    usageOf: (fp) => (fp === own.fingerprint ? ownUsage : sharedUsage),
  };
  const r1 = machineRunEnv({ machines: {} }, { id: 'm3' }, { role: 'workers', requestedBy: CASSIDY }, ctxOwnOk);
  assert.equal(r1.env.CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CASSIDY, 'own-first uses own account while usable');

  const ctxOwnHeld: VaultContext = {
    vault,
    poolOf: () => 'own-first',
    usageOf: (fp) => (fp === own.fingerprint ? heldUsage : sharedUsage),
  };
  const r2 = machineRunEnv({ machines: {} }, { id: 'm3' }, { role: 'workers', requestedBy: CASSIDY }, ctxOwnHeld);
  assert.equal(r2.env.CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_SHARED, 'own-first falls back to shared portal pool when own account is held');

  // Pinning a specific shared account via vault:<name>
  const ctxPinned: VaultContext = {
    vault,
    poolOf: () => 'vault:shared-claude',
    usageOf: () => sharedUsage,
  };
  const r3 = machineRunEnv({ machines: {} }, { id: 'm3' }, { role: 'workers', requestedBy: CASSIDY }, ctxPinned);
  assert.equal(r3.env.CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_SHARED);
});

test('w10804 E2E: invited member with zero personal vault entries & zero set_pool calls runs Claude + Gemini workers, rotates across 2 Google accounts at 80% cap, and falls back to Claude when both are capped', async (t) => {
  const dir = tmpDir('ffsb-w10804-e2e-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });

  // Portal owner Ben adds shared pool accounts (1 shared Claude + 2 shared Google) and 1 personal owner-only Claude.
  const eClaudeShared = vault.add({ name: 'vault-ben-shared', kind: 'claude', owner: 'ben', value: CLAUDE_SHARED, share: 'anyone' });
  vault.add({ name: 'vault-ben-personal', kind: 'claude', owner: 'ben', value: CLAUDE_PERSONAL, share: 'owner' });
  vault.add({ name: 'agy-ben-1', kind: 'antigravity', owner: 'ben', value: AGY_BUNDLE_1, share: 'anyone' });
  vault.add({ name: 'agy-ben-2', kind: 'antigravity', owner: 'ben', value: AGY_BUNDLE_2, share: 'anyone' });
  vault.add({ name: 'agy-ben-unhealthy', kind: 'antigravity', owner: 'ben', value: AGY_BUNDLE_3, share: 'anyone' });

  // Cassidy has ZERO personal vault entries and ZERO settings.pool entries!
  assert.equal(vault.hasClaudeFor('cassidy'), false);
  assert.equal(vault.hasAgyFor('cassidy'), false);

  let claudeUsage: PlanUsage = meter(10, 20);
  const agyPct: Record<string, number> = { 'agy-ben-1': 20, 'agy-ben-2': 35, 'agy-ben-unhealthy': 5 };
  const agyResetDays: Record<string, number> = { 'agy-ben-1': 2, 'agy-ben-2': 5, 'agy-ben-unhealthy': 1 };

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
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, gemini: 'neon' },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;

  const store = new Store(dir);
  // Explicitly NO store.putSettings({ pool: ... }) for Cassidy!
  assert.equal(store.settings.pool, undefined);

  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));

  const capCheck = (name: string) => {
    const st = agyCapState(name, { weeklyPct: agyPct[name] ?? 0, resetsAt: iso(Date.now() + (agyResetDays[name] ?? 3) * DAY), atMs: Date.now() - 60_000 }, { weeklyPercent: 80 }, Date.now());
    return st.held ? { why: st.line, until: st.until } : undefined;
  };
  const infoCheck = (name: string) => ({
    quota: [
      {
        group: 'Gemini Pro',
        weekly: { label: 'Weekly', percent: agyPct[name] ?? 0, resetsAt: iso(Date.now() + (agyResetDays[name] ?? 3) * DAY) },
        fiveHour: { label: '5-hour', percent: 10, resetsAt: iso(Date.now() + 3 * 3_600_000) },
      },
    ],
    ...(name === 'agy-ben-unhealthy' ? { unhealthy: { why: 'health check failed: token revoked' } } : {}),
    capPercent: 80,
  });

  const ctx: VaultContext = {
    vault,
    payer: () => 'ben',
    poolOf: (u) => agents.poolOf(u),
    usageOf: (fp) => (fp === eClaudeShared.fingerprint ? claudeUsage : undefined),
    agyPath: () => '/opt/agy',
    agyHeld: (name) => capCheck(name),
    agyInfo: (name) => infoCheck(name),
  };
  setVaultContext(ctx);

  agents.agyQuota = (name) => {
    const held = capCheck(name);
    if (held) return { out: held.why, ...(held.until ? { resetsAt: held.until } : {}) };
    if (name === 'agy-ben-unhealthy') return { out: 'health check failed' };
    return { resetsAt: iso(Date.now() + (agyResetDays[name] ?? 3) * DAY), score: (80 - (agyPct[name] ?? 0)) / (agyResetDays[name] ?? 3), hasSessionLimit: true };
  };
  agents.agyCapHeldFor = (person) => {
    const picked = vault.pickAgy(person, { poolPref: person ? agents.poolOf(person) : undefined, agyHeld: capCheck, agyInfo: infoCheck });
    if (!picked || picked.entry) return undefined;
    const allCapped = [...picked.views.values()].every((v) => v.state === 'capped' || v.state === 'unhealthy');
    return allCapped ? picked.held?.why : undefined;
  };

  agents.boot();
  (agents.orchestrators as unknown as { d: { gatherMs: number } }).d.gatherMs = 50;
  agents.orchestrators.statusAskDelayMs = 3_600_000;
  const pc = await startTestMachine(machines, { sandboxes: ['alpha', 'beta', 'gamma'] });

  t.after(async () => {
    await pc.stop();
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    setVaultContext(undefined);
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });

  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };
  const dispatcher = () => sessions.get(agents.dispatcherId).info;

  // 1. Start a Claude worker for Cassidy with ZERO set_pool calls -> runs on vault-ben-shared (never vault-ben-personal).
  store.putWork(item('w101', CASSIDY));
  store.workSeq = 101;
  const rClaude = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', model: 'opus', prompt: 'Claude task for Cassidy.', title: 'w101 claude', work_id: 'w101' });
  assert.equal(rClaude.isError, false, rClaude.text);
  const sClaude = sessions.get(idOf(rClaude.text));
  await until('Cassidy Claude worker completes turn', () => sClaude.info.status === 'idle' && replies(store, sClaude.info.id) === 1);
  assert.equal(sClaude.info.model, 'opus');
  const claudeEnvCheck = machineRunEnv({ machines: {} }, { id: 'pc' }, { role: 'workers', requestedBy: CASSIDY }, ctx);
  assert.equal(claudeEnvCheck.env.CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_SHARED, 'uses shared Claude pool token');

  // 2. Start a Gemini worker for Cassidy with ZERO set_pool calls -> picks agy-ben-1 (skips agy-ben-unhealthy).
  const agyBefore = agySessionEnv('cassidy', 'worker', ctx, false, 'gemini-4-neon', agents.poolOf('cassidy'));
  assert.match(agyBefore.account, /agy-ben-1/, 'picks highest-ranked healthy Google account (agy-ben-1)');
  store.putWork(item('w102', CASSIDY));
  store.workSeq = 102;
  const rGem = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', model: 'gemini-4-neon', model_reason: 'asked: run on gemini-4-neon', prompt: 'Gemini task for Cassidy.', title: 'w102 gemini', work_id: 'w102' });
  assert.equal(rGem.isError, false, rGem.text);
  const sGem = sessions.get(idOf(rGem.text));
  await until('Cassidy Gemini worker completes turn', () => sGem.info.status === 'idle' && replies(store, sGem.info.id) === 1);
  assert.equal(sGem.info.model, 'gemini-4-neon');

  // 3. Account 1 (agy-ben-1) hits 80% weekly cap -> automatically rotates to account 2 (agy-ben-2), stays on Gemini!
  agyPct['agy-ben-1'] = 82;
  const agyRotated = agySessionEnv('cassidy', 'worker', ctx, false, 'gemini-4-neon', agents.poolOf('cassidy'));
  assert.match(agyRotated.account, /agy-ben-2/, 'automatically rotates to agy-ben-2 when agy-ben-1 hits 80% cap');
  assert.equal(agents.agyCapHeldFor('cassidy'), undefined, 'not cap-held while agy-ben-2 still has headroom');
  assert.equal(agents.gemini({ person: 'cassidy' }).out, undefined, 'Gemini stays available via agy-ben-2');

  // 4. Account 2 (agy-ben-2) ALSO hits 80% weekly cap -> automatic fallback to Claude with hand-off!
  agyPct['agy-ben-2'] = 85;
  assert.ok(agents.agyCapHeldFor('cassidy'), 'cap-held once both healthy Google accounts are capped');
  const gemSdk = sGem.info.sdkSessionId;
  sessions.send(sGem.info.id, 'Continue w102 after both Google accounts capped.', 'orchestrator');
  await until('Cassidy Gemini worker falls back to Claude', () => sGem.info.model === 'opus' && sGem.info.status === 'idle' && replies(store, sGem.info.id) === 2);
  assert.notEqual(sGem.info.sdkSessionId, gemSdk, 'opens fresh Claude conversation with hand-off');
  const gemResults = store.readTranscript(sGem.info.id).filter((e) => e.kind === 'result').map((e) => e.text).join('\n');
  assert.match(gemResults, /Handover \(w9491\):/);

  // 5. Persistent non-quota runtime error on agy falls back to Claude after 1 retry (2 consecutive errors).
  agyPct['agy-ben-1'] = 20;
  agyPct['agy-ben-2'] = 35;
  const planOf = (info: SessionInfo) => (agents as unknown as { modelPlan(i: SessionInfo): { model: string; why: string; fresh?: true } | undefined }).modelPlan(info);
  const brokenAgy: SessionInfo = {
    id: 'w-broken-agy',
    kind: 'worker',
    machineId: 'pc',
    sandboxId: 'gamma',
    title: 'broken agy',
    createdAt: iso(Date.now()),
    lastActivityAt: iso(Date.now()),
    permissionMode: 'bypassPermissions',
    turns: 0,
    costUsd: 0,
    pendingPermissions: [],
    model: 'gemini-4-neon',
    sdkSessionId: 'agy-broken-1',
    ranFor: 'cassidy',
    status: 'error',
    statusDetail: 'spawn agy ENOENT: Antigravity CLI binary not found',
  };
  // 1st failure: allows 1 retry on agy (no fallback yet).
  agents.noteWorkerRuntimeError(brokenAgy);
  assert.equal(planOf(brokenAgy), undefined, 'first non-quota runtime error retries on same provider');
  // Retry starts and fails again -> 2nd consecutive error triggers fallback to Claude!
  agents.noteWorkerRuntimeError({ ...brokenAgy, status: 'running' });
  agents.noteWorkerRuntimeError(brokenAgy);
  const fallbackPlan = planOf(brokenAgy);
  assert.ok(fallbackPlan, 'second consecutive non-quota runtime error falls back to Claude');
  assert.equal(fallbackPlan.model, 'opus');
  assert.equal(fallbackPlan.fresh, true);
  assert.match(fallbackPlan.why, /failed persistently after retry/);
  // Recovery (idle) clears the error count.
  agents.noteWorkerRuntimeError({ ...brokenAgy, status: 'idle' });
  assert.equal(planOf(brokenAgy), undefined, 'recovery clears persistent runtime error counter');

  // 6. Live idle Claude worker on 5-hour hold shifts to Gemini when Gemini has headroom!
  claudeUsage = meter(85, 20);
  const liveMove = (agents as unknown as { modelMove(s: unknown): string | undefined }).modelMove({ info: sClaude.info, live: true });
  assert.match(liveMove ?? '', /restarts on gemini-4-neon/, 'live idle Claude worker on 5h hold shifts to Gemini when Gemini has headroom');
});
