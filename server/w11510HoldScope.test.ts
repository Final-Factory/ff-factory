import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MachineDrain, SessionInfo } from '../shared/types.ts';
import { ciRunnerStateText, type CiRunnersReport } from '../shared/ciRunnerCounts.ts';
import { CiRunnerScale } from '../machine/ciRunnerScale.ts';
import { LoadGate, type LoadGateDeps, type LoadGateState } from '../machine/loadRunners.ts';
import type { Proc } from '../machine/unity.ts';
import { ciRunnersText } from './ciRunners.ts';
import { drainHold, drainOf, heldOver, holdReadback, newDrain, runnerStopHold } from './machineDrain.ts';
import { MachineManager } from './machines.ts';
import { LOTH, putRequests, twoComputers } from './orchestratorsTestKit.ts';

// w11510: LothLaptop was held for "Please have the dispatcher continue to not send work but raise CI processes to 3."
// (lothsahn, 2026-12-25), and the hold stopped the very runners he asked for. A hold now has a scope.

const WORDS = 'Please have the dispatcher continue to not send work but raise CI processes to 3.';
const NOW = new Date('2026-12-25T21:00:00Z');
const drain = (a: Partial<Parameters<typeof newDrain>[0]> = {}) => {
  const d = newDrain({ words: WORDS, who: 'lothsahn', ...a }, 'the dispatcher', NOW);
  assert.ok(typeof d !== 'string', String(d));
  return d as MachineDrain;
};
const asTurn = (h: object, from: 'human' | 'system') => Object.defineProperty(h, 'turnFrom', { get: () => from, configurable: true });

test('w11510: only a hold of everything stops the runners; a config hold beside an agents-only drain still does', () => {
  assert.equal(drain().scope, 'everything');
  const { scope: _, ...old } = drain();
  assert.match(runnerStopHold(old, undefined)!, /^drained: lothsahn: .*scope: everything/, 'a drain from before the scope');
  assert.equal(runnerStopHold(drain({ scope: 'agents' }), undefined), undefined);
  assert.equal(runnerStopHold(drain({ scope: 'agents' }), 'lothsahn: hold it'), 'lothsahn: hold it');
  assert.equal(runnerStopHold(undefined, undefined), undefined);
});

test('w11510: a hold set again keeps its scope with none named, and changes the scope alone with one named', () => {
  const was = drain({ scope: 'agents', except: ['w5'], hours: 4, resumes: 'all' });
  assert.equal(drain(heldOver({ except: ['w9'] }, was)).scope, 'agents');
  const now = drain(heldOver({ scope: 'everything' }, was));
  assert.deepEqual([now.scope, now.except, now.resumes, now.until], ['everything', ['w5'], 'all', was.until]);
  assert.equal(drain(heldOver({ scope: 'agents' }, undefined)).resumes, 'running');
});

test('w11510: the read-back says the scope', () => {
  assert.match(holdReadback('L', drainHold(drain({ scope: 'agents' })), [], drain({ scope: 'agents' }), []), /HELD .*scope: agents only.*\n {2}scope: agents only: no agent starts there; its CI runners go on/);
  assert.match(holdReadback('L', drainHold(drain()), [], drain(), []), /\n {2}scope: everything: its CI runners stop too/);
  assert.match(holdReadback('L', 'lothsahn: hold it', [], drain({ scope: 'agents' }), [], true), /also HELD by a person's own hold.*\n {2}scope: everything/, 'the config hold is the one in force');
});

const R = '/ffw/ffu-runners';
const L = (pid: number, n: number): Proc => ({ pid, ppid: 1, cmd: `"${R}/ffu-lothlaptop-${n}/bin/Runner.Listener" run` });
const JOB: Proc = { pid: 900, ppid: 102, cmd: `"${R}/ffu-lothlaptop-2/bin/Runner.Worker" spawnclient 1 2` };

/** A daemon's gate and its ci_runners look on fake processes: runner 1 scaled off, 2 to 4 on. */
function daemon(state?: LoadGateState, pause?: () => { why: string; since: string } | undefined) {
  const s = { procs: [L(101, 1), L(102, 2), L(103, 3), L(104, 4)], calls: [] as string[], kept: state };
  const scaledOff = (root: string) => root.endsWith('-1');
  const d: LoadGateDeps = {
    settings: undefined,
    procs: async () => s.procs,
    cpu: () => 0,
    suspend: async (pid, resume) => void s.calls.push(`${resume ? 'resume' : 'suspend'} ${pid}`),
    diag: () => '[2026-12-25 00:00:00Z INFO Terminal] WRITE LINE: 2026-12-25 00:00:00Z: Job check completed with result: Succeeded\n',
    scaledOff,
    scaledAny: () => true,
    ...(pause ? { pause } : {}),
    read: () => s.kept,
    write: (st) => void (s.kept = JSON.parse(JSON.stringify(st))),
    log: () => {},
    now: () => NOW.getTime(),
  };
  const g = new LoadGate(d);
  const scale = new CiRunnerScale({
    root: '/ffw',
    census: async () => ({
      listeners: s.procs.filter((p) => p.cmd.includes('Listener')).map((p) => ({ pid: p.pid, root: p.cmd.slice(1, p.cmd.indexOf('/bin/')), busy: s.procs.some((w) => w.ppid === p.pid) })),
      workers: [],
    }),
    gate: () => ({ suspended: g.state().suspended, hold: g.hold() }),
    timedPaused: () => new Set<number>(),
    folders: () => [],
    agentName: () => undefined,
    exists: () => true,
    noStart: () => undefined,
    read: () => undefined,
    write: () => {},
    log: () => {},
    now: () => NOW.getTime(),
  } as unknown as ConstructorParameters<typeof CiRunnerScale>[0]);
  scale.setPlan({ on: ['ffu-lothlaptop-2', 'ffu-lothlaptop-3', 'ffu-lothlaptop-4'], off: ['ffu-lothlaptop-1'], start: [], why: 'ffu 3' });
  return { s, g, scale };
}

test('w11510: a hold changed to agents only while a runner is busy resumes the idle ones, never stops the busy one, and leaves the scaled-down one off; and back', async () => {
  const { s, g, scale } = daemon();
  s.procs.push(JOB);
  const everything = runnerStopHold(drain(), undefined);
  await g.setHold(everything);
  assert.deepEqual(s.calls, ['suspend 101', 'suspend 103', 'suspend 104']);
  s.calls.length = 0;
  await g.setHold(runnerStopHold(drain({ scope: 'agents' }), undefined));
  assert.deepEqual(s.calls, ['resume 103', 'resume 104']);
  s.procs = s.procs.filter((p) => p !== JOB); // its job ends: it takes the next one
  await g.tick();
  assert.deepEqual(s.calls, ['resume 103', 'resume 104']);
  const r = await scale.tick();
  assert.deepEqual(r!.runners.map((x) => [x.state, x.by]), [['suspended', 'scaled'], ['running', undefined], ['running', undefined], ['running', undefined]]);
  // back to everything while runner 2 is busy again: it finishes first
  s.calls.length = 0;
  s.procs.push(JOB);
  await g.setHold(everything);
  assert.deepEqual(s.calls, ['suspend 103', 'suspend 104']);
  s.procs = s.procs.filter((p) => p !== JOB);
  await g.tick();
  assert.deepEqual(s.calls, ['suspend 103', 'suspend 104', 'suspend 102']);
  assert.deepEqual((await scale.tick())!.runners.map((x) => x.by), ['scaled', 'hold', 'hold', 'hold']);
});

test('w11510: a daemon restarted under either scope holds its runners as before; a runner the hold stopped and the setting keeps off reads scaled down', async () => {
  const a = daemon();
  await a.g.setHold(runnerStopHold(drain(), undefined));
  const kept = JSON.parse(JSON.stringify(a.s.kept)) as LoadGateState;
  for (const p of kept.suspended) delete p.scaled; // stopped by the hold before the setting turned it off
  const b = daemon(kept);
  await b.g.tick();
  assert.deepEqual(b.s.calls, [], 'everything: still stopped after the restart');
  await b.g.setHold(undefined); // what the portal says of an agents-only hold at the connect
  assert.deepEqual(b.s.calls, ['resume 102', 'resume 103', 'resume 104']);
  assert.equal((await b.scale.tick())!.runners[0].by, 'scaled');
  const c = daemon(b.s.kept);
  await c.g.tick();
  assert.deepEqual(c.s.calls, [], 'agents only: they go on after another restart');
});

test('w11510: a pause still stops the runners of a machine held for agents only, and says it is the pause', async () => {
  const { s, g, scale } = daemon(undefined, () => ({ why: 'paused from the tray', since: NOW.toISOString() }));
  await g.setHold(runnerStopHold(drain({ scope: 'agents' }), undefined));
  await g.tick();
  assert.deepEqual(s.calls, ['suspend 101', 'suspend 102', 'suspend 103', 'suspend 104']);
  assert.deepEqual((await scale.tick())!.runners.map((x) => x.by), ['scaled', 'pause', 'pause', 'pause']);
});

test('w11510: ci_runners names the hold that stopped a runner', () => {
  const report: CiRunnersReport = { at: NOW.toISOString(), runners: [{ name: 'ffu-l-3', root: '/r', state: 'suspended', by: 'hold', plan: 'on' }] };
  const gh = { get: () => ({ status: 'offline', busy: false, labels: ['ffu'] }) as never, readAt: () => NOW.getTime() };
  const held = ciRunnersText('l', report, undefined, gh, NOW.getTime(), { stops: drainHold(drain()) });
  assert.match(held, /HELD, everything: .*continue to not send work/);
  assert.match(held, /ffu-l-3.*suspended \(stopped by the hold: drained: lothsahn: "Please have/);
  assert.match(ciRunnersText('l', report, undefined, gh, NOW.getTime(), { agentsOnly: drainHold(drain({ scope: 'agents' })) }), /HELD for agents only: these runners go on/);
  assert.match(ciRunnerStateText({ ...report.runners[0], by: 'pause' }, undefined), /suspended \(stopped by the computer's pause\)/);
});

/** pc, held for everything by a dispatcher, with a worker mid-turn and one stopped. */
async function scene(t: Parameters<typeof twoComputers>[0]) {
  const env = await twoComputers(t);
  const worker = (id: string, status: SessionInfo['status']) => env.store.putSession({ id, kind: 'worker', machineId: 'pc', status, title: id, createdAt: NOW.toISOString() } as SessionInfo);
  worker('run1', 'running');
  worker('stop1', 'stopped');
  putRequests(env.store, [
    { id: 'w1', status: 'active', by: LOTH, humanAsked: true, sessionIds: ['run1'] },
    { id: 'w2', status: 'active', by: LOTH, sessionIds: ['stop1'] },
  ]);
  const machines = (env.agents as unknown as { machines: MachineManager }).machines;
  machines.runnerHoldFor = (id) => runnerStopHold(drainOf(env.store.machines.get(id)), undefined);
  const hold = (extra: Record<string, unknown>) => env.call(env.dispatcher().info, 'hold_machine', { machine: 'pc', action: 'hold', words: WORDS, who: 'Lothsahn', work_id: 'w1', ...extra });
  const first = await hold({ except: ['w7'], hours: 5 });
  assert.ok(!first.isError, first.text);
  return { env, machines, hold };
}

test('w11510: hold_machine changes the scope of a hold in force: the machine is held at every write, and nothing else of the hold changes', async (t) => {
  const { env, machines, hold } = await scene(t);
  const was = env.store.machines.get('pc')!.drain!;
  assert.equal(was.scope, 'everything');
  // run1's turn ended and stop1 is mid-turn: neither joins or leaves the workers the hold lets finish
  env.store.putSession({ ...env.store.sessions.get('run1')!, status: 'idle' });
  env.store.putSession({ ...env.store.sessions.get('stop1')!, status: 'running' });
  const writes: (MachineDrain | undefined)[] = [];
  const update = machines.update.bind(machines);
  machines.update = ((id: string, patch: object) => {
    const r = update(id, patch as never);
    if ('drain' in patch) writes.push(env.store.machines.get(id)!.drain);
    return r;
  }) as typeof machines.update;
  const r = await hold({ scope: 'agents' });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /Read back live: .*HELD .*scope: agents only/);
  assert.equal(writes.length, 1, 'one write');
  const now = writes[0]!;
  assert.deepEqual([now.scope, now.except, now.until, now.resumes, now.running], ['agents', was.except, was.until, was.resumes, was.running]);
  assert.ok(env.agents.placement().hold?.pc, 'no new work goes there');
  assert.equal(machines.runnerHoldFor!('pc'), undefined, 'the runners are let go');
  const lm = await env.call(env.dispatcher().info, 'list_machines', {});
  assert.match(lm.text, /CI runners \(w5916\): runners: go on at the ci_runners counts \(the hold is for agents only/);
  assert.match(lm.text, /HELD for agents only/);
  // and again with an except and no scope: still agents only
  assert.ok(!(await hold({ except: ['w8'] })).isError);
  assert.equal(env.store.machines.get('pc')!.drain!.scope, 'agents');
  assert.ok(!(await hold({ scope: 'everything' })).isError);
  assert.match(machines.runnerHoldFor!('pc')!, /scope: everything/);
});

test('w11510: a scope asked with update_work on a machine already held is not taken as in force: set in the person\'s turn, else asked of the dispatcher with its scope', async (t) => {
  const { env } = await scene(t);
  const loth = env.chat(LOTH);
  asTurn(loth, 'system');
  const asked = await env.call(loth.info, 'update_work', { id: 'w2', hold: { machine: 'pc', action: 'hold', scope: 'agents' }, words: WORDS });
  assert.match(asked.text, /HOLD ASKED, NOT SET: .*hold_machine machine=pc action=hold scope=agents work_id=w2/);
  assert.equal(env.store.machines.get('pc')!.drain!.scope, 'everything');
  const st = await env.call(env.dispatcher().info, 'system_status', {});
  assert.match(st.text, /HOLD ASKED, NOT SET: w2: .*scope=agents work_id=w2/);
  asTurn(env.dispatcher(), 'system');
  const call = (extra: Record<string, unknown>) => env.call(env.dispatcher().info, 'hold_machine', { machine: 'pc', action: 'hold', words: WORDS, who: 'Lothsahn', work_id: 'w2', ...extra });
  assert.match((await call({})).text, /pass scope=agents/);
  assert.match((await call({ scope: 'everything' })).text, /pass scope=agents/);
  const set = await call({ scope: 'agents' });
  assert.ok(!set.isError, set.text);
  assert.equal(env.store.work.get('w2')!.holdAsk?.set?.by, 'the dispatcher');
  assert.equal(env.store.machines.get('pc')!.drain!.scope, 'agents');
  asTurn(loth, 'human');
  const own = await env.call(loth.info, 'update_work', { id: 'w2', hold: { machine: 'pc', action: 'hold', scope: 'everything' }, words: WORDS });
  assert.match(own.text, /HOLD SET on pc/);
  assert.equal(env.store.machines.get('pc')!.drain!.scope, 'everything');
});

test('w11510: a hold under a tray pause: it stays, reads HELD with its scope beside the pause, takes a new scope then, and holds agents alone after the unpause', async (t) => {
  const { env, machines, hold } = await scene(t);
  machines.update('pc', { pause: { paused: true, reason: 'manual', detail: 'paused by hand', since: NOW.toISOString() } } as never);
  assert.match(env.agents.holdReadbackOf('pc'), /HELD \(paused from its tray app.*\n {2}also HELD by a person's own hold, which stays when that one ends: drained: .*\n {2}scope: everything/);
  const r = await hold({ scope: 'agents' });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /HELD \(paused from its tray app.*\n {2}also HELD .*scope: agents only.*\n {2}scope: agents only: no agent starts there/);
  machines.update('pc', { pause: { paused: false } } as never); // the tray's Unpause
  assert.match(env.agents.placement().hold!.pc, /^drained: .*scope: agents only/, 'no agent goes there');
  assert.equal(machines.runnerHoldFor!('pc'), undefined, 'its runners start');
});

test('w11510: a paused machine nobody holds says no scope', () => {
  assert.doesNotMatch(holdReadback('L', 'paused from its tray app: x', [], undefined, []), /scope|also HELD/);
});
