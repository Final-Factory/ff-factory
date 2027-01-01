import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager, setAgyQueryForTesting, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { gatePool, gateServes, type GateFacts, type GatePoolToken } from './usageGate.ts';
import { Identity } from './identity.ts';
import { Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import { agyCapState } from './agyCap.ts';
import type { Config } from './config.ts';
import type { PlanUsage, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { startTestMachine } from './testMachine.ts';

/**
 * w9590 (lothsahn, 2026-12-17: "We should be able to switch between providers when pools run out"):
 * - Claude pool held (5-hour >= 80%, weekly >= 99% retired) or refused (w8924): new worker starts and stopped worker
 *   resumes move to Antigravity/Gemini with room instead of parking on PoolHeldError; stopped workers open a fresh
 *   conversation with a structured hand-off and log the switch in the ledger.
 * - Person's model list is preferred first; Claude-only lists still fall back to default Gemini when the pool has a
 *   usable Antigravity sign-in.
 * - Once on the fallback provider, a worker stays there when the original pool frees up (no context-losing bounce).
 * - Reverse direction: agyCap (80%) or agy 100% quota moves Gemini workers back to Claude with a hand-off.
 * - Live idle Claude workers under a 5-hour hold are NOT restarted unnecessarily (prompt cache preserved).
 * - Orchestrators and dispatcher (including pinned dispatcher tokens) get the same cross-provider fallback.
 */

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);
setAgyQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner' },
  { ...LOTH, role: 'member' },
];

const B1 = 'sk-ant-oat01-ben-1-' + 'a'.repeat(50);
const B3 = 'sk-ant-oat01-ben-3-' + 'c'.repeat(50);
const AGY_BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });

async function until(what: string, cond: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const meter = (sessionPct: number, weeklyPct: number, refused?: string): PlanUsage => ({
  available: true,
  asOf: new Date().toISOString(),
  models: [],
  ...(refused ? { refused: { at: new Date().toISOString(), why: refused } } : {}),
  session: { label: '5-hour', percent: sessionPct, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString() },
  weekly: { label: 'Weekly', percent: weeklyPct, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() },
});

async function setup(
  t: { after: (fn: () => void | Promise<void>) => void },
  opts: { withMachine?: boolean; withAgy?: boolean; dispatcherPin?: string; geminiOff?: boolean } = {},
) {
  const dir = tmpDir('ffsb-w9590-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  const e1 = vault.add({ name: 'vault-ben-1', kind: 'claude', owner: 'ben', value: B1, share: 'owner' });
  const e3 = vault.add({ name: 'vault-ben-3', kind: 'claude', owner: 'ben', value: B3, share: 'owner' });
  if (opts.withAgy !== false) {
    vault.add({ name: 'agy-ben', kind: 'antigravity', owner: 'ben', value: AGY_BUNDLE, share: 'owner' });
  }

  const otherUsage = new Map<string, PlanUsage>();
  let ben1Usage: PlanUsage = meter(10, 20);
  let ben3Usage: PlanUsage = meter(10, 20);
  let agyWeeklyPct = 48;
  let agyCapPct = 80;
  let agyHardOut: string | undefined;

  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet', 'fable'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: {
      maxSessions: 30,
      maxUnity: 2,
      maxSandboxes: 4,
      minFreeGB: 0,
      minFreeRamGB: 0,
    },
    ...(opts.dispatcherPin ? { claudeAccounts: { dispatcher: opts.dispatcherPin } } : {}),
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, ...(opts.geminiOff ? { gemini: 'off' } : { gemini: 'neon', agySignIn: 'agy-ben' }) },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;

  const store = new Store(dir);
  // lothsahn bills to ben's pool (exact w9590 scenario)
  store.putSettings({ pool: { lothsahn: 'ben' } });
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));

  const capCheck = (name: string) => {
    const st = agyCapState(name, { weeklyPct: agyWeeklyPct, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), atMs: Date.now() - 60_000 }, { weeklyPercent: agyCapPct }, Date.now());
    return st.held ? { why: st.line, until: st.until } : undefined;
  };

  const ctx: VaultContext = {
    vault,
    payer: () => 'ben',
    poolOf: (u) => agents.poolOf(u),
    usageOf: (fp) => (fp === e1.fingerprint ? ben1Usage : fp === e3.fingerprint ? ben3Usage : otherUsage.get(fp)),
    agyPath: () => '/opt/agy',
    agyHeld: (name) => capCheck(name),
  };
  setVaultContext(ctx);

  agents.agyQuota = (name) => {
    const held = capCheck(name);
    if (held) return { out: held.why, ...(held.until ? { resetsAt: held.until } : {}) };
    if (agyHardOut) return { out: agyHardOut };
    return { resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), score: 15, hasSessionLimit: true };
  };
  agents.agyCapHeldFor = (person) => {
    const got = vault.agyFor(person ? agents.poolOf(person) : undefined);
    return got ? capCheck(got.entry.name)?.why : undefined;
  };

  agents.boot();
  (agents.orchestrators as unknown as { d: { gatherMs: number } }).d.gatherMs = 50;
  agents.orchestrators.statusAskDelayMs = 3_600_000;

  const pc = opts.withMachine ? await startTestMachine(machines, { sandboxes: ['alpha', 'beta', 'gamma'] }) : undefined;

  t.after(async () => {
    if (pc) await pc.stop();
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

  return {
    store,
    agents,
    sessions,
    machines,
    vault,
    ctx,
    otherUsage,
    call,
    pc,
    dispatcher: () => sessions.get(agents.dispatcherId).info,
    setClaude: (u1: PlanUsage, u3: PlanUsage) => {
      ben1Usage = u1;
      ben3Usage = u3;
    },
    setAgy: (o: { weeklyPct?: number; capPct?: number; hardOut?: string }) => {
      if (o.weeklyPct !== undefined) agyWeeklyPct = o.weeklyPct;
      if (o.capPct !== undefined) agyCapPct = o.capPct;
      if ('hardOut' in o) agyHardOut = o.hardOut;
    },
  };
}

const item = (id: string, by: Requester = LOTH): WorkItem => {
  const now = new Date().toISOString();
  return { id, title: `${id} work`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'queued', createdAt: now, updatedAt: now, sessionIds: [], overlaps: [], asks: 0, log: [] };
};
const idOf = (text: string) => text.match(/agent (\S+)/)?.[1] ?? '';
const replies = (store: Store, id: string) => store.readTranscript(id).filter((e) => e.kind === 'result').length;

test('w9590: claudePool reports held/retired/refused for workers, so new workers pick the person model list Gemini entry or default Gemini', async (t) => {
  const env = await setup(t, { withMachine: true });
  const { store, agents, sessions, call, dispatcher } = env;

  // Exact w9590 production state: vault-ben-1 at 99% weekly (retired), vault-ben-3 refused by Claude, agy-ben at 48% weekly.
  env.setClaude(meter(10, 99), meter(0, 0, 'organization_disabled'));

  // Worker pool check reports out (held); orchestrator pool check still sees vault-ben-1 as usable (use-it-up).
  const wState = agents.claudePool('lothsahn', false, { worker: true });
  assert.match(wState.out ?? '', /ben's Claude pool: held/);
  assert.equal(agents.claudePool('lothsahn', false, { worker: false }).out, undefined, 'orchestrator can still use-it-up on retired token');

  // 1. Custom list with Primary opus, Fallback gemini-4-neon-xhigh: picks the person model-list entry first.
  agents.setModelList('lothsahn', 'worker', { primary: ['opus'], fallback: ['gemini-4-neon-xhigh'] }, page('Lothsahn'));
  store.putWork(item('w1'));
  store.workSeq = 1;
  const r1 = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do w1.', title: 'w1 task', work_id: 'w1' });
  assert.equal(r1.isError, false, r1.text);
  const s1 = sessions.get(idOf(r1.text));
  await until('w1 first turn done', () => s1.info.status === 'idle' && replies(store, s1.info.id) === 1);
  assert.equal(s1.info.model, 'gemini-4-neon-xhigh', 'uses person model-list fallback entry first');

  // 2. Claude-only list (Primary fable, no Fallback): still falls back to default gemini-4-neon instead of parking on PoolHeldError.
  agents.setModelList('lothsahn', 'worker', { primary: ['fable'], fallback: [] }, page('Lothsahn'));
  store.putWork(item('w2'));
  store.workSeq = 2;
  const r2 = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Do w2.', title: 'w2 task', work_id: 'w2' });
  assert.equal(r2.isError, false, r2.text);
  const s2 = sessions.get(idOf(r2.text));
  await until('w2 first turn done', () => s2.info.status === 'idle' && replies(store, s2.info.id) === 1);
  assert.equal(s2.info.model, 'gemini-4-neon', 'Claude-only list falls back to default Gemini when pool has agy sign-in');
  assert.ok(store.work.get('w2')!.log.some((l) => /provider fallback \(w9590\).*moved from fable to gemini-4-neon/.test(l)), store.work.get('w2')!.log.join('\n'));
});

test('w9590: stopped Claude worker resumes on Antigravity/Gemini with hand-off when Claude pool is held/refused, logs the switch, and stays on Gemini when Claude frees up', async (t) => {
  const env = await setup(t, { withMachine: true });
  const { store, agents, sessions, call, dispatcher } = env;

  // Start on Claude (opus) while Ben's Claude pool is healthy.
  agents.setModelList('lothsahn', 'worker', { primary: ['opus'], fallback: ['gemini-4-neon'] }, page('Lothsahn'));
  store.putWork(item('w9398'));
  store.workSeq = 9398;
  const r = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Start work on w9398.', title: 'w9398 work', work_id: 'w9398' });
  assert.equal(r.isError, false, r.text);
  const id = idOf(r.text);
  const s = sessions.get(id);
  await until('first turn done on opus', () => s.info.status === 'idle' && s.live && replies(store, id) === 1);
  assert.equal(s.info.model, 'opus');
  const oldSdk = s.info.sdkSessionId;
  assert.ok(oldSdk);

  // w10804: live idle Claude worker under a 5-hour hold (85%) shifts to Gemini when Gemini has headroom,
  // and stays put when Gemini is also held/capped.
  env.setClaude(meter(85, 40), meter(85, 40));
  const modelMove = (agents as unknown as { modelMove(s: unknown): string | undefined }).modelMove({ info: s.info, live: true });
  assert.match(modelMove ?? '', /restarts on gemini-4-neon/, 'live idle Claude worker shifts to Gemini under 5-hour hold when Gemini has headroom (w10804)');
  env.setAgy({ weeklyPct: 85, capPct: 80 });
  const modelMoveBothHeld = (agents as unknown as { modelMove(s: unknown): string | undefined }).modelMove({ info: s.info, live: true });
  assert.equal(modelMoveBothHeld, undefined, 'live idle Claude worker stays put when Gemini is also held/capped');
  env.setAgy({ weeklyPct: 48, capPct: 80 });

  // Now the worker stops (e.g. idle timeout or pause), and Ben's Claude pool is retired + refused.
  s.stop();
  await until('stopped', () => !s.live && s.info.status === 'stopped');
  env.setClaude(meter(10, 99), meter(0, 0, 'organization_disabled'));

  // modelMovesDue reports the pending cross-provider fallback with its real reason (not "Auto again").
  const due = agents.modelMovesDue();
  assert.equal(due.length, 1);
  assert.equal(due[0].from, 'opus');
  assert.equal(due[0].to, 'gemini-4-neon');
  assert.match(due[0].reason ?? '', /ben's Claude pool: held/);

  // Resume message arrives: worker moves to gemini-4-neon with a hand-off instead of parking on PoolHeldError!
  sessions.send(id, '[unblocked] Carry on with w9398.', 'system');
  await until('resumed on gemini-4-neon', () => s.info.model === 'gemini-4-neon' && s.info.status === 'idle' && replies(store, id) === 2);
  assert.notEqual(s.info.sdkSessionId, oldSdk, 'new conversation on agy runtime (cannot resume Claude id)');

  const results = store.readTranscript(id).filter((e) => e.kind === 'result').map((e) => e.text).join('\n');
  assert.match(results, /Handover \(w9590\): ben's Claude pool: held.*runs on gemini-4-neon/);
  assert.match(results, /\[unblocked\] Carry on with w9398\./);

  const wLog = store.work.get('w9398')!.log.join('\n');
  assert.match(wLog, /model switch \(w8703\): worker \S+ moved from opus to gemini-4-neon: ben's Claude pool: held.*\(w9590\); a new conversation, opened with a hand-off/);

  // When Ben's Claude pool frees up again, the worker STAYS on gemini-4-neon (no context-losing bounce back).
  env.setClaude(meter(5, 10), meter(5, 10));
  assert.deepEqual(agents.modelMovesDue(), [], 'stays on fallback provider when Claude frees up');
  const gemSdk = s.info.sdkSessionId;
  sessions.send(id, 'Finish up.', 'orchestrator');
  await until('third turn done on gemini-4-neon', () => s.info.status === 'idle' && replies(store, id) === 3);
  assert.equal(s.info.model, 'gemini-4-neon');
  assert.equal(s.info.sdkSessionId, gemSdk, 'keeps its Gemini conversation');
});

test('w9590: reverse direction: agyCap (80%) and agy 100% quota fall back to Claude with hand-off', async (t) => {
  const env = await setup(t, { withMachine: true });
  const { store, agents, sessions, call, dispatcher } = env;

  agents.setModelList('lothsahn', 'worker', { primary: ['gemini-4-neon'], fallback: ['fable'] }, page('Lothsahn'));
  store.putWork(item('w10'));
  store.workSeq = 10;
  const r = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Start on Neon.', title: 'w10 task', work_id: 'w10' });
  assert.equal(r.isError, false, r.text);
  const id = idOf(r.text);
  const s = sessions.get(id);
  await until('first turn done on gemini-4-neon', () => s.info.status === 'idle' && replies(store, id) === 1);
  assert.equal(s.info.model, 'gemini-4-neon');
  const gemSdk = s.info.sdkSessionId;

  // agyCap reaches 80% (82% used): moves to person's Claude fallback (fable) with hand-off.
  env.setAgy({ weeklyPct: 82, capPct: 80 });
  sessions.send(id, 'Next step after cap.', 'orchestrator');
  await until('moved to fable on agyCap', () => s.info.model === 'fable' && s.info.status === 'idle' && replies(store, id) === 2);
  assert.notEqual(s.info.sdkSessionId, gemSdk);
  const results = store.readTranscript(id).filter((e) => e.kind === 'result').map((e) => e.text).join('\n');
  assert.match(results, /Handover \(w9491\): the Google account your Gemini runs on reached the portal's weekly Gemini cap/);

  // Also verify stopped worker on agy when agyCap is off (100%) but agy 5h/weekly quota is 100% exhausted falls back to Claude.
  store.putWork(item('w11'));
  store.workSeq = 11;
  env.setAgy({ weeklyPct: 40, capPct: 100, hardOut: undefined });
  const r2 = await call(dispatcher(), 'start_agent', { sandbox: 'pc/beta', prompt: 'Start w11.', title: 'w11 task', work_id: 'w11' });
  const id2 = idOf(r2.text);
  const s2 = sessions.get(id2);
  await until('w11 first turn done', () => s2.info.status === 'idle' && replies(store, id2) === 1);
  assert.equal(s2.info.model, 'gemini-4-neon');
  // Live idle Gemini worker also moves to Claude when Neon 5-hour/weekly quota hits 100% (next turn would fail on agy).
  env.setAgy({ hardOut: 'Gemini quota (Five Hour) used up until 2026-12-20 00:00 UTC' });
  sessions.send(id2, 'Next step after Neon 5h limit.', 'orchestrator');
  await until('w11 live idle moved to fable on Neon 5h limit', () => s2.info.model === 'fable' && s2.info.status === 'idle' && replies(store, id2) === 2);
  const res2 = store.readTranscript(id2).filter((e) => e.kind === 'result').map((e) => e.text).join('\n');
  assert.match(res2, /Handover \(w9590\): Gemini is unavailable.*Five Hour/);

  // New worker on a Gemini-only list starts on Claude when Neon is out (5h/weekly or agyCap).
  agents.setModelList('lothsahn', 'worker', { primary: ['gemini-4-neon'], fallback: [] }, page('Lothsahn'));
  store.putWork(item('w12'));
  store.workSeq = 12;
  const r3 = await call(dispatcher(), 'start_agent', { sandbox: 'pc/gamma', prompt: 'Start w12.', title: 'w12 task', work_id: 'w12' });
  assert.equal(r3.isError, false, r3.text);
  const s3 = sessions.get(idOf(r3.text));
  await until('w12 started on opus fallback', () => s3.info.status === 'idle' && replies(store, s3.info.id) === 1);
  assert.equal(s3.info.model, 'opus', 'Gemini-only list falls back to Claude when Neon is out');
  assert.ok(store.work.get('w12')!.log.some((l) => /provider fallback \(w9590\).*moved from gemini-4-neon to opus/.test(l)), store.work.get('w12')!.log.join('\n'));

  // Stopped/errored agy worker that hit RESOURCE_EXHAUSTED before the next agy usage poll also falls back to Claude on resume.
  env.setAgy({ weeklyPct: 40, capPct: 100, hardOut: undefined });
  const planOf = (info: SessionInfo) => (agents as unknown as { modelPlan(i: SessionInfo): { model: string; why: string; fresh?: true } | undefined }).modelPlan(info);
  const errAgy = { id: 'w-err-agy', kind: 'worker', machineId: 'pc', model: 'gemini-4-neon', sdkSessionId: 'agy-1', ranFor: 'lothsahn', status: 'error', statusDetail: 'RESOURCE_EXHAUSTED: Gemini 5h quota exhausted' } as SessionInfo;
  const errPlan = planOf(errAgy);
  assert.ok(errPlan, 'errored agy worker on RESOURCE_EXHAUSTED falls back to Claude even before poll refresh');
  assert.equal(errPlan.model, 'opus');
  assert.equal(errPlan.fresh, true);
  assert.match(errPlan.why, /RESOURCE_EXHAUSTED/);
});

test('w9590: when both Claude and agyCap are held, no fallback is picked until agyCap lifts', async (t) => {
  const env = await setup(t, { withMachine: false });
  const { agents } = env;

  env.setClaude(meter(10, 99), meter(0, 0, 'organization_disabled'));
  env.setAgy({ weeklyPct: 85, capPct: 80 });

  const planOf = (info: SessionInfo) => (agents as unknown as { modelPlan(i: SessionInfo): { model: string; why: string; fresh?: true } | undefined }).modelPlan(info);
  const workerInfo = { id: 'w-stopped', kind: 'worker', machineId: 'pc', model: 'opus', sdkSessionId: 'sdk-1', ranFor: 'lothsahn' } as SessionInfo;

  assert.equal(planOf(workerInfo), undefined, 'both providers held: no fallback');
  assert.equal(agents.otherProviderHasRoom('claude', 'lothsahn'), false);
  assert.equal(agents.otherProviderHasRoom('agy', 'lothsahn'), false);

  // agyCap lifts (40% < 80%): now fallback picks gemini-4-neon!
  env.setAgy({ weeklyPct: 40, capPct: 80 });
  assert.equal(agents.otherProviderHasRoom('claude', 'lothsahn'), true);
  assert.equal(agents.otherProviderHasRoom('agy', 'lothsahn'), false);
  const plan = planOf(workerInfo);
  assert.ok(plan);
  assert.equal(plan.model, 'gemini-4-neon');
  assert.equal(plan.fresh, true);
  assert.match(plan.why, /ben's Claude pool: held/);

  // Flip: Claude has room, agyCap holds: otherProviderHasRoom('agy') is true!
  env.setClaude(meter(10, 20), meter(10, 20));
  env.setAgy({ weeklyPct: 85, capPct: 80 });
  assert.equal(agents.otherProviderHasRoom('agy', 'lothsahn'), true);
  assert.equal(agents.otherProviderHasRoom('claude', 'lothsahn'), false);
});

test('w9590: orchestrators and pinned dispatcher fall back to agy when Claude pool is exhausted/refused, and back to Claude on agyCap', async (t) => {
  const env = await setup(t, { withMachine: false, dispatcherPin: 'vault:vault-ben-3' });
  const { agents, store } = env;

  // Even with a Claude-only Chat list, when Ben's Claude pool is completely exhausted/refused, orchestrator falls back to agy.
  agents.setModelList('lothsahn', 'chat', { primary: ['opus'], fallback: [] }, page('Lothsahn'));
  env.setClaude(meter(100, 100), meter(0, 0, 'organization_disabled'));
  const chatEnv = agents.orchestratorEnv(LOTH, 'loth-chat');
  assert.equal(chatEnv.FF_AGY_MODEL, 'gemini-4-neon', 'orchestrator falls back to agy when Claude is exhausted');
  assert.equal(chatEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.ok(store.readTranscript('loth-chat').some((e) => e.kind === 'system' && /Claude pool unavailable.*answering on gemini-4-neon.*w9590/.test(e.text)));

  // Pinned dispatcher token (vault-ben-3) is refused: resolveModels('dispatcher') marks Claude out and picks gemini-4-neon.
  agents.setModelList('ben', 'dispatcher', { primary: ['opus'], fallback: ['gemini-4-neon'] }, page('Ben'));
  const dispRes = agents.resolveModels('dispatcher', undefined, 'dispatcher');
  assert.equal(dispRes.model, 'gemini-4-neon');
  assert.equal(dispRes.tier, 'fallback');
  assert.match(dispRes.skipped[0]?.why ?? '', /pinned dispatcher token vault-ben-3 is refused/);
  const dispEnv = agents.orchestratorEnv(undefined, 'dispatcher');
  assert.equal(dispEnv.FF_AGY_MODEL, 'gemini-4-neon');

  // When Claude recovers and agyCap engages, dispatcher returns to Claude.
  env.setClaude(meter(10, 20), meter(10, 20));
  env.setAgy({ weeklyPct: 85, capPct: 80 });
  const dispBack = agents.orchestratorEnv(undefined, 'dispatcher');
  assert.equal(dispBack.CLAUDE_CODE_OAUTH_TOKEN, B3);
  assert.equal(dispBack.FF_AGY_BUNDLE, undefined);
});

test('w9590: modelMovesDue snapshots vault.pools and vault.pickAgy once per pass across many workers', async (t) => {
  const env = await setup(t, { withMachine: false });
  const { agents, store, vault } = env;

  env.setClaude(meter(50, 99), meter(0, 0, 'organization_disabled'));
  env.setAgy({ weeklyPct: 48, capPct: 80 });

  for (let n = 0; n < 20; n++) {
    const id = `w9590-batch-${n}`;
    const wid = `w99${String(n).padStart(2, '0')}`;
    const info: SessionInfo = {
      id, kind: 'worker', status: 'stopped', machineId: 'm1', sandboxId: `slot${n}`,
      title: `${wid}: held worker ${n}`, createdAt: '2026-12-17T10:00:00Z',
      lastActivityAt: '2026-12-17T10:00:00Z', permissionMode: 'bypassPermissions',
      turns: 1, costUsd: 0, pendingPermissions: [],
      model: 'opus', sdkSessionId: `sdk-${n}`, ranFor: 'lothsahn',
    };
    store.sessions.set(id, info);
    store.work.set(wid, { ...item(wid), status: 'active', sessionIds: [id] });
  }

  let poolsCalls = 0;
  let pickAgyCalls = 0;
  const origPools = vault.pools.bind(vault);
  const origPickAgy = vault.pickAgy.bind(vault);
  vault.pools = ((...args: Parameters<typeof vault.pools>) => {
    poolsCalls++;
    return origPools(...args);
  }) as typeof vault.pools;
  vault.pickAgy = ((...args: Parameters<typeof vault.pickAgy>) => {
    pickAgyCalls++;
    return origPickAgy(...args);
  }) as typeof vault.pickAgy;

  const due = agents.modelMovesDue();
  assert.equal(due.length, 20, 'all 20 held workers plan fallback to gemini-4-neon');
  assert.equal(poolsCalls, 1, 'vault.pools must be evaluated once per modelMovesDue pass, not once per worker');
  assert.equal(pickAgyCalls, 1, 'vault.pickAgy must be evaluated once per pool per modelMovesDue pass');
});

/**
 * w11711: lothsahn on his own pool setting, his one Claude account with room, beside ben's two shared ones and ben's shared Google
 * sign-in; the usage gate and its watch wired as server/index.ts wires them.
 */
async function sharedWorld(t: Parameters<typeof setup>[0]) {
  const env = await setup(t, { withMachine: true });
  const { agents, store, vault, ctx, otherUsage } = env;
  store.putSettings({ pool: {} });
  const own = vault.add({ name: 'vault-lothsahn-1', kind: 'claude', owner: 'lothsahn', value: 'sk-ant-oat01-loth-1-' + 'd'.repeat(50), share: 'owner' });
  otherUsage.set(own.fingerprint, meter(10, 20));
  for (const name of ['vault-ben-1', 'vault-ben-3', 'agy-ben']) vault.update(name, { share: 'anyone' });
  agents.setModelList('lothsahn', 'worker', { primary: ['opus'], fallback: [] }, page('Lothsahn'));
  const token = (x: { entry: { name: string; last4: string }; priority: boolean; view: GatePoolToken['view'] }): GatePoolToken => ({ name: x.entry.name, last4: x.entry.last4, priority: x.priority, view: x.view });
  const deps = { usageOf: ctx.usageOf };
  const facts: GateFacts = {
    pools: () => [...vault.pools(deps)].map(([p, list]): [string, GatePoolToken[]] => [p, list.map(token)]),
    personPool: (person, machineId) => vault.claudePoolFor(person, { ...deps, on: { role: 'workers', machineId }, poolPref: agents.poolOf(person) }).map(token),
    offered: (person) => vault.claudePoolFor(person, { ...deps, poolPref: agents.poolOf(person) }).map(token),
    otherProvider: (person, o) => agents.otherProviderHasRoom('claude', person, o),
  };
  agents.usageRef = (ref, who) => gatePool(ref, who, facts);
  const clock = { now: Date.now() + 60_000 };
  const o = agents.orchestrators;
  const watch = new BlockerWatch({ store, orchestrators: o, usageClear: (ref, gate, waiter) => gateServes(ref, o.gateWho(waiter, gate), facts), now: () => clock.now });
  return { ...env, own, watch, clock, o };
}

/** lothsahn's worker on w1, stopped and Blocked on his own account, now full; ben's vault-ben-1 has room, vault-ben-3 has none. */
async function stoppedOnFullAccount(w: Awaited<ReturnType<typeof sharedWorld>>) {
  const { store, sessions, call, dispatcher } = w;
  store.putWork(item('w1'));
  store.workSeq = 1;
  const r = await call(dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do w1.', title: 'w1 work', work_id: 'w1' });
  assert.equal(r.isError, false, r.text);
  const id = idOf(r.text);
  const s = sessions.get(id);
  await until('the first turn on opus', () => s.info.status === 'idle' && replies(store, id) === 1);
  assert.equal(s.info.model, 'opus');
  s.stop();
  await until('stopped', () => !s.live && s.info.status === 'stopped');
  w.otherUsage.set(w.own.fingerprint, meter(10, 100));
  w.setClaude(meter(10, 20), meter(10, 100));
  assert.deepEqual(w.o.tokenStopBlocked(id, { ref: 'vault-lothsahn-1', what: 'used up' }), ['w1']);
  assert.equal(store.work.get('w1')!.status, 'blocked');
  return { id, s };
}

/** Two looks of the watch, a minute apart, each followed until the worker answered or its request was blocked again. */
async function twoTicks(w: Awaited<ReturnType<typeof sharedWorld>>, id: string) {
  const w1 = () => w.store.work.get('w1')!;
  /** Its resume is due within a minute of the gate's clearing: it goes at once here. */
  const tick = async () => {
    await w.watch.tick();
    return w.agents.waker.fireEarly(id, 'test');
  };
  assert.equal(await tick(), true, 'the gate clears: another account or provider has room');
  await until('the worker answers or is held again', () => w1().status === 'blocked' || replies(w.store, id) === 2);
  assert.equal(w1().status, 'active', JSON.stringify(w1().blocked));
  w.clock.now += 60_000;
  assert.equal(await tick(), false, 'nothing left to resume');
  assert.equal(w1().status, 'active', 'not blocked again');
  assert.equal(w.sessions.parked(id).length, 0);
}

test("w11711: with the only Claude account with room granted to another computer, a held worker moves to the other provider and is not blocked again", async (t) => {
  const w = await sharedWorld(t);
  const { id, s } = await stoppedOnFullAccount(w);
  w.vault.update('vault-ben-1', { machines: ['other'] });
  await twoTicks(w, id);
  assert.equal(s.info.model, 'gemini-4-neon');
});

test('w11711: with that account granted to every computer the worker stays on Claude', async (t) => {
  const w = await sharedWorld(t);
  const { id, s } = await stoppedOnFullAccount(w);
  await twoTicks(w, id);
  assert.equal(s.info.model, 'opus');
});

test('w11711: a new worker reads the grants of the computer it starts on', async (t) => {
  const w = await sharedWorld(t);
  w.otherUsage.set(w.own.fingerprint, meter(10, 100));
  w.setClaude(meter(10, 20), meter(10, 100));
  const start = async (id: string, sandbox: string) => {
    w.store.putWork(item(id));
    const r = await w.call(w.dispatcher(), 'start_agent', { sandbox, prompt: `Do ${id}.`, title: `${id} work`, work_id: id });
    assert.equal(r.isError, false, r.text);
    const s = w.sessions.get(idOf(r.text));
    await until(`${id}'s first turn`, () => s.info.status === 'idle' && replies(w.store, s.info.id) === 1);
    return s.info.model;
  };
  assert.equal(await start('w1', 'pc/alpha'), 'opus');
  w.vault.update('vault-ben-1', { machines: ['other'] });
  assert.equal(await start('w2', 'pc/beta'), 'gemini-4-neon');
  w.vault.update('vault-ben-1', { machines: ['*'], roles: ['standing'] });
  assert.equal(await start('w3', 'pc/gamma'), 'gemini-4-neon', 'an account for standing agents only');
});

test('w11711: one pass over the workers keeps the answer for one computer apart from another, and a coordinator from a worker', async (t) => {
  const w = await sharedWorld(t);
  w.otherUsage.set(w.own.fingerprint, meter(10, 100));
  w.setClaude(meter(10, 20), meter(10, 100));
  w.vault.update('vault-ben-1', { machines: ['other'] });
  const a = w.agents as unknown as { claudePoolForPassMemo?: Map<string, unknown> };
  a.claudePoolForPassMemo = new Map();
  const out = (opts: { worker?: boolean; machine?: string }) => w.agents.claudePool('lothsahn', false, opts).out;
  for (const pass of ['asked', 'remembered']) {
    assert.match(out({ worker: true, machine: 'pc' }) ?? '', /used up/, pass);
    assert.equal(out({ worker: true, machine: 'other' }), undefined, pass);
    assert.equal(out({ worker: true }), undefined, `${pass}: no computer chosen yet`);
    assert.equal(out({}), undefined, `${pass}: a coordinator reads no grants`);
  }
  assert.equal(a.claudePoolForPassMemo.size, 4, 'each asked once');
  a.claudePoolForPassMemo = undefined;
});

test('w11711: a new worker moved to the other provider at its start is not planned back before its first turn', async (t) => {
  const w = await sharedWorld(t);
  w.otherUsage.set(w.own.fingerprint, meter(10, 100));
  w.setClaude(meter(10, 20), meter(10, 100));
  w.vault.update('vault-ben-1', { machines: ['other'] });
  w.store.putWork(item('w1'));
  const r = await w.call(w.dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do w1.', title: 'w1 work', work_id: 'w1' });
  assert.equal(r.isError, false, r.text);
  const s = w.sessions.get(idOf(r.text));
  assert.match(r.text, / on opus \(default list: opus; Lothsahn's default model\), moved at its start to gemini-4-neon, requested by/);
  assert.equal(s.info.model, 'gemini-4-neon');
  const plan = () => (w.agents as unknown as { modelPlan(i: SessionInfo): { model: string } | undefined }).modelPlan({ ...s.info, sdkSessionId: undefined });
  assert.equal(plan(), undefined, 'Claude has no room for it on this computer');
  w.vault.update('vault-ben-1', { machines: ['*'] });
  assert.equal(plan()?.model, 'opus', 'nothing said yet, and its list has room again');
});

/** A new worker for w1, moved to Gemini at its start, whose first message waits for its sandbox; `ready` ends that wait. */
async function waitingStart(t: Parameters<typeof setup>[0]) {
  const w = await sharedWorld(t);
  w.otherUsage.set(w.own.fingerprint, meter(10, 100));
  w.setClaude(meter(10, 20), meter(10, 100));
  w.vault.update('vault-ben-1', { machines: ['other'] });
  const sandbox = w.store.machines.get('pc')!.sandboxes!.find((x) => x.id === 'alpha')!;
  sandbox.status = 'creating';
  w.store.putWork(item('w1'));
  const r = await w.call(w.dispatcher(), 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do w1.', title: 'w1 work', work_id: 'w1' });
  assert.equal(r.isError, false, r.text);
  const s = w.sessions.get(idOf(r.text));
  assert.equal(s.info.model, 'gemini-4-neon');
  assert.equal(replies(w.store, s.info.id), 0);
  return { ...w, s, w1: () => w.store.work.get('w1')!, ready: () => void (sandbox.status = 'ready') };
}

test('w11711: a new worker on the other provider whose first message waited for its sandbox runs there, never blocked', async (t) => {
  const w = await waitingStart(t);
  w.ready();
  await until('its first turn, or a block', () => w.w1().status === 'blocked' || replies(w.store, w.s.info.id) === 1);
  assert.equal(w.w1().status, 'active', JSON.stringify(w.w1().blocked));
  assert.equal(w.s.info.model, 'gemini-4-neon');
});

test('w11711: with both providers out before its first turn, a new worker is Blocked and its first message kept', async (t) => {
  const w = await waitingStart(t);
  (w.ctx as { agyInfo?: unknown }).agyInfo = () => ({ unhealthy: { why: 'Antigravity CLI check failed' }, capPercent: 80 });
  w.ready();
  await until('blocked', () => w.w1().status === 'blocked');
  assert.equal(w.w1().blocked!.kind, 'usage');
  assert.equal(w.sessions.parked(w.s.info.id).length, 1);
});
