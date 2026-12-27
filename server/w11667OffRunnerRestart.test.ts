// w11667: a runner whose ci_runners plan is off took a CI job 5 s after its computer's daemon restarted for an update
// (ffu-lothlaptop-4, 2026-12-27 08:14Z): the new daemon's load gate resumed it before the plan was matched to the folders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchRunners, runnerCensus, type RunnersState } from '../machine/benchRunners.ts';
import { CiRunnerScale } from '../machine/ciRunnerScale.ts';
import { LoadGate, type LoadGateState } from '../machine/loadRunners.ts';
import type { Proc } from '../machine/unity.ts';
import { ciRunnerStateText, type CiRunnerLocal } from '../shared/ciRunnerCounts.ts';

const R = 'V:/ffw/ffu-runners';
const ON = `${R}/ffu-lothlaptop-3`;
const OFF = `${R}/ffu-lothlaptop-4`;
const IDLE = '[2026-12-27 07:00:00Z INFO Terminal] WRITE LINE: 2026-12-27 07:00:00Z: Job check completed with result: Succeeded\n';
const listener = (pid: number, root: string): Proc => ({ pid, ppid: 1, cmd: `"${root}\\bin\\Runner.Listener.exe" run` });
const job = (ppid: number, root: string): Proc => ({ pid: ppid + 1000, ppid, cmd: `"${root}\\bin\\Runner.Worker.exe" spawnclient 1 2` });
const PLAN = { on: ['ffu-lothlaptop-3'], off: ['ffu-lothlaptop-4'], why: 'test' };

/** A computer: its files and processes outlive the daemons started on it. */
function computer() {
  const s = {
    procs: [listener(3, ON), listener(4, OFF)] as Proc[],
    gateFile: undefined as string | undefined,
    planFile: undefined as string | undefined,
    benchFile: undefined as string | undefined,
    pause: undefined as { why: string; since: string } | undefined,
    ticket: undefined as string | undefined,
    names: true,
    censusFails: false,
    stopped: new Set<number>(),
    calls: [] as string[],
    log: [] as string[],
    now: Date.parse('2026-12-27T08:00:00Z'),
  };
  const set = (pid: number, resume: boolean) => {
    s.calls.push(`${resume ? 'resume' : 'suspend'} ${pid}`);
    if (resume) s.stopped.delete(pid);
    else s.stopped.add(pid);
  };
  const boot = () => {
    const scale = new CiRunnerScale({
      census: async () => {
        if (s.censusFails) throw new Error('no process list yet');
        return runnerCensus(s.procs);
      },
      gate: () => gate.state(),
      timedPaused: () => new Set(),
      folders: () => [ON, OFF],
      agentName: (root) => (s.names ? root.split(/[\\/]/).pop() : undefined),
      exists: () => true,
      noStart: () => undefined,
      read: () => s.planFile,
      write: (t) => void (s.planFile = t),
      log: (l) => void s.log.push(l),
      now: () => s.now,
    });
    const gate: LoadGate = new LoadGate({
      settings: undefined,
      procs: async () => s.procs,
      cpu: () => 0,
      suspend: async (pid, resume) => set(pid, resume),
      diag: () => IDLE,
      opsRunner: () => false,
      othersPaused: () => new Set(bench.paused().map((p) => p.pid)),
      pause: () => s.pause,
      scaledOff: (root) => scale.scaledOff(root),
      scaledAny: () => scale.scaledAny(),
      scaleReady: () => scale.ready(),
      scalePlanned: () => !!scale.plan(),
      read: () => (s.gateFile ? (JSON.parse(s.gateFile) as LoadGateState) : undefined),
      write: (st) => void (s.gateFile = JSON.stringify(st)),
      log: (l) => void s.log.push(l),
      now: () => s.now,
    });
    const bench: BenchRunners = new BenchRunners({
      holder: () => (s.ticket ? { ticket: s.ticket } : undefined),
      procs: async () => s.procs,
      signal: (pid, sig) => set(pid, sig === 'SIGCONT'),
      diag: () => IDLE,
      read: () => (s.benchFile ? (JSON.parse(s.benchFile) as RunnersState) : undefined),
      write: (st) => void (s.benchFile = JSON.stringify(st)),
      log: (l) => void s.log.push(l),
      now: () => s.now,
      platform: 'win32',
      takeOver: (pid, root) => gate.takeOver(pid, root),
    });
    return { scale, gate, bench };
  };
  return { s, boot };
}

/** A computer whose runner 4 is off and suspended, its daemon then stopped. */
async function offAndStopped() {
  const c = computer();
  const d = c.boot();
  d.scale.setPlan(PLAN);
  await d.scale.tick();
  await d.gate.tick();
  assert.deepEqual(c.s.calls, ['suspend 4']);
  d.gate.stop();
  assert.ok(c.s.stopped.has(4), 'a stopping daemon leaves it suspended');
  c.s.calls.length = 0;
  return c;
}

test('w11667: a restarted daemon never resumes an off runner, though its gate looks before the plan is matched', async () => {
  const { s, boot } = await offAndStopped();
  const d = boot();
  await d.gate.tick(); // 5 s: the gate's look comes first
  await d.scale.tick(); // 15 s
  await d.gate.tick();
  assert.deepEqual(s.calls, [], s.log.join('\n'));
  d.scale.setPlan({ on: ['ffu-lothlaptop-3', 'ffu-lothlaptop-4'], off: [], why: 'scaled up' });
  await d.gate.tick();
  assert.deepEqual(s.calls, ['resume 4'], 'scaling up still resumes it');
});

test('w11667: an update (two restarts, the first look failing) keeps it off, says so once, and no name read turns it on', async () => {
  const { s, boot } = await offAndStopped();
  boot().gate.stop();
  s.censusFails = true;
  const d = boot();
  await d.gate.tick();
  await d.gate.tick();
  assert.deepEqual(s.calls, []);
  assert.equal(s.log.filter((l) => /not known yet \(no process list yet\)/.test(l)).length, 1, s.log.join('\n'));
  s.censusFails = false;
  await d.gate.tick();
  await d.scale.tick();
  s.names = false;
  await d.scale.tick();
  await d.gate.tick();
  assert.deepEqual(s.calls, []);
});

test('w11667: a job in progress when the off state is applied runs to its end, across a restart too', async () => {
  const { s, boot } = computer();
  s.procs.push(job(4, OFF));
  let d = boot();
  d.scale.setPlan(PLAN);
  await d.scale.tick();
  await d.gate.tick();
  d.gate.stop();
  d = boot();
  await d.gate.tick();
  await d.scale.tick();
  await d.gate.tick();
  assert.deepEqual(s.calls, [], 'never suspended mid-job');
  s.procs = s.procs.filter((p) => p.pid !== 1004);
  await d.gate.tick();
  assert.deepEqual(s.calls, ['suspend 4']);
});

test('w11667: a lost plan file keeps it off until the portal sends a plan; a plan that leaves it out keeps it off', async () => {
  const { s, boot } = await offAndStopped();
  s.planFile = undefined;
  const d = boot();
  await d.gate.tick();
  await d.scale.tick();
  await d.gate.tick();
  assert.deepEqual(s.calls, []);
  d.scale.setPlan(PLAN);
  await d.gate.tick();
  d.scale.setPlan({ on: ['ffu-lothlaptop-3'], off: [], why: 'one list refused' });
  await d.gate.tick();
  assert.deepEqual(s.calls, []);
  assert.deepEqual(d.scale.plan()?.off, ['ffu-lothlaptop-4']);
});

test("w11667: a person's pause holds through a restart; when it ends only the runner that is on is resumed", async () => {
  const { s, boot } = computer();
  s.pause = { why: 'gaming', since: '2026-12-27T08:00:00Z' };
  let d = boot();
  d.scale.setPlan(PLAN);
  await d.gate.tick();
  assert.deepEqual([...s.stopped].sort(), [3, 4]);
  d.gate.stop();
  s.calls.length = 0;
  d = boot();
  await d.gate.tick();
  assert.deepEqual(s.calls, [], 'still paused after the restart');
  d.gate.stop();
  s.pause = undefined; // it ends while no daemon runs
  d = boot();
  await d.gate.tick();
  assert.deepEqual(s.calls, ['resume 3']);
});

test('w11667: a bench turn holds through a restart; at its end only the runner that is on is continued', async () => {
  const { s, boot } = computer();
  s.ticket = 'T1';
  let d = boot();
  await d.bench.tick();
  assert.deepEqual([...s.stopped].sort(), [3, 4]);
  d.scale.setPlan(PLAN); // scaled down inside the turn
  await d.scale.tick();
  await d.gate.tick();
  d.gate.stop();
  s.calls.length = 0;
  d = boot();
  await d.bench.tick();
  await d.gate.tick();
  assert.deepEqual(s.calls, [], 'still held after the restart');
  s.ticket = undefined;
  for (let i = 0; i < 4; i++) await d.bench.tick();
  await d.gate.tick();
  assert.deepEqual(s.calls, ['resume 3'], s.log.join('\n'));
  d.scale.setPlan({ on: ['ffu-lothlaptop-3', 'ffu-lothlaptop-4'], off: [], why: 'scaled up' });
  await d.gate.tick();
  assert.deepEqual(s.calls, ['resume 3', 'resume 4'], 'the gate owns it now and resumes it');
});

test('w11667: ci_runners says how old the GitHub reading is and where the computer disagrees', () => {
  const r: CiRunnerLocal = { name: 'ffu-lothlaptop-4', root: OFF, state: 'suspended', by: 'scaled', plan: 'off' };
  const labels = ['ffu'];
  assert.match(ciRunnerStateText(r, { status: 'offline', busy: true, labels }, undefined, 'read 95 s ago'), /GitHub offline busy \(read 95 s ago; STALE or late: the computer sees no job on it\)/);
  assert.match(ciRunnerStateText(r, { status: 'online', busy: false, labels }, undefined, 'read 95 s ago'), /GitHub online \(read 95 s ago; STALE or late: it is suspended on the computer\)/);
  assert.match(ciRunnerStateText({ ...r, state: 'busy', by: undefined }, { status: 'online', busy: true, labels }, undefined, 'read 5 s ago'), /GitHub online busy \(read 5 s ago\)$/);
});
