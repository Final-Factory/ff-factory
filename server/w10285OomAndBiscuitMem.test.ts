import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyMachineFailure, oomKill } from './rerunGuard.ts';
import { FfuPostMergeWatch, type PostMergeVerdict } from './ffuPostMerge.ts';
import { classifyBreakCause } from './ciMetrics.ts';
import { busyReasons, hasRoom, type Computer } from './placement.ts';
import { assess, unityMemBlockReason, type SlotRequest } from '../machine/unitySlots.ts';
import { LoadGate, type LoadGateDeps, type LoadGateState } from '../machine/loadRunners.ts';
import { BISCUIT_MEM_GATE, type MemSnapshot } from '../machine/memGate.ts';
import type { BatchRun, MasterBatchGh, RunJob } from './masterBatch.ts';
import type { Requester } from '../shared/types.ts';
import type { Proc } from '../machine/unity.ts';

const GB = 1024 ** 3;
const TIP = '0b447ac7c5'.padEnd(40, '0');
const NOW = Date.parse('2026-12-23T03:47:00.000Z');

// Measured log shape from Final-Factory/ffu main run 51237712274, job 158266743251 (check-oracle on ffu-biscuit, 2026-12-23):
// swap hit 0.0 of 8.0 GB free at 03:44:21Z, kernel OOM-killed the test runner (exit code 137) at 03:46:24Z with zero failed
// tests, freeing ~2.2 GB of swap before runner_health.sh ran at 03:46:37Z.
const RUN_51237712274_OOM_LOG = [
  '2026-12-23T03:37:24.942Z run_tests_parallel: memory gate on (Linux): 502 peaks kept, 16.4 of 26.5 GB available, swap 1.7 of 8.0 GB free',
  '2026-12-23T03:42:17.252Z run_tests_parallel: waits for memory: -2621 MB free, 5392 MB needed by ff1_load_divide (6.4 of 26.5 GB available, swap 3.0 of 8.0 GB free; reserve 3 GB, other steps\' claims 5048 MB, 3 of its binaries running)',
  '2026-12-23T03:44:21.109Z run_tests_parallel: waits for memory: -1008 MB free, 5392 MB needed by ff1_load_divide (9.4 of 26.5 GB available, swap 0.0 of 8.0 GB free; reserve 3 GB, other steps\' claims 6062 MB, 3 of its binaries running)',
  '2026-12-23T03:45:22.271Z run_tests_parallel: waits for memory: -786 MB free, 5392 MB needed by ff1_load_divide (9.2 of 26.5 GB available, swap 0.2 of 8.0 GB free; reserve 3 GB, other steps\' claims 6052 MB, 1 of its binaries running)',
  '2026-12-23T03:46:24.708Z ##[error]Process completed with exit code 137.',
  '2026-12-23T03:46:37.960Z runner health (ffu-biscuit): available 6926 MB of 27186 MB, swap free 2459 MB of 8191 MB, /tmp (tmpfs) 55 MB used',
].join('\n');

const CHECK_ORACLE_JOB: RunJob = {
  id: 158266743251,
  name: 'check-oracle',
  status: 'completed',
  conclusion: 'failure',
  runnerName: 'ffu-biscuit',
  completedAt: '2026-12-23T03:46:38.000Z',
  runAttempt: 1,
  steps: [
    { name: 'Set up job', status: 'completed', conclusion: 'success' },
    { name: 'Run rm -rf crosscheck-out', status: 'completed', conclusion: 'failure' },
  ],
};

test('w10285: run 51237712274 check-oracle OOM log is classified as a machine failure; a real test failure stays red', () => {
  assert.match(oomKill(RUN_51237712274_OOM_LOG)!, /exit code 137.*swap 0\.0 of 8\.0 GB free/);
  const mf = classifyMachineFailure(CHECK_ORACLE_JOB, RUN_51237712274_OOM_LOG);
  assert.equal(mf?.kind, 'oom');

  // Bare exit code 137 with no failed test (even without a gate swap line) is still a machine failure.
  const bare137 = '2026-12-23T03:46:24Z ##[error]Process completed with exit code 137.';
  assert.equal(classifyMachineFailure(CHECK_ORACLE_JOB, bare137)?.kind, 'exit-137');

  // Runner lost (zero steps / missing 404 log with no failed step) is a machine failure.
  assert.equal(classifyMachineFailure({ conclusion: 'failure', steps: [] })?.kind, 'runner-lost');
  assert.equal(
    classifyMachineFailure({ conclusion: 'failure', steps: [{ name: 'Set up job', status: 'completed', conclusion: 'success' }] }, { missing: true })?.kind,
    'runner-lost',
  );

  // Real test failure beside exit 137 stays red (undefined).
  const realFail = `${RUN_51237712274_OOM_LOG}\n2026-12-23T03:46:20Z test result: FAILED. 43 passed; 1 failed`;
  assert.equal(oomKill(realFail), undefined);
  assert.equal(classifyMachineFailure(CHECK_ORACLE_JOB, realFail), undefined);
});

test('w10546: warp_tests SIGKILL (runs 51258057318 and 51271866357) is classified as a machine kill; a timed-out test is not', () => {
  // Run 51258057318 (PR #3098 leg 1): warp_tests reports (exit -9, SIGKILL: ...) with low swap.
  const leg1 = [
    '2026-12-23T06:46:05.769Z warp_tests: FAILED: ffu-render ffu_render 2/2 (exit -9, SIGKILL: the kernel\'s OOM killer, likely; peak 3121 MB); ffu-render ffu_render 1/2 (exit -9, SIGKILL: the kernel\'s OOM killer, likely; peak 3638 MB)',
    '2026-12-23T06:46:05.925Z 06:46:05Z build gate: done after 530 s, exit 1; 6.1 of 26.5 GB available, swap 0.1 of 8.0 GB free',
    '2026-12-23T06:46:06.059Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  assert.match(oomKill(leg1)!, /warp_tests: FAILED.*swap 0\.1 of 8\.0 GB free/);
  assert.equal(classifyMachineFailure({ conclusion: 'failure' }, leg1)?.kind, 'oom');

  // Run 51271866357 (PR #3098 leg 2): OOM kill freed 3.5 GB before build_gate logged swap 2.2 of 8.0 GB free.
  const leg2 = [
    '2026-12-23T08:30:27.982Z warp_tests: FAILED: ffu-render ffu_render 2/2 (exit -9, SIGKILL: the kernel\'s OOM killer, likely; peak 3579 MB)',
    '2026-12-23T08:30:28.149Z 08:30:28Z build gate: done after 391 s, exit 1; 10.3 of 26.5 GB available, swap 2.2 of 8.0 GB free',
    '2026-12-23T08:30:28.277Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  assert.equal(classifyMachineFailure({ conclusion: 'failure' }, leg2)?.kind, 'exit-137');

  // A run_tests_parallel test timeout ("exit -9: timed out:") must NOT be classified as a machine kill.
  const timeout = [
    '2026-12-23T09:16:26.000Z exit -9: timed out: world_ff1::the_ff1_worlds_station_sits_in_its_cells after 600s (limit 600s)',
    '2026-12-23T09:16:26.100Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  assert.equal(oomKill(timeout), undefined);
  assert.equal(classifyMachineFailure({ conclusion: 'failure' }, timeout), undefined);
});

test('w10285: FfuPostMergeWatch suppresses red-main alarm, triggers one automatic job rerun, and records infrastructure verdict for OOM kill', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10285-'));
  const alarms: string[] = [];
  const verdicts: PostMergeVerdict[] = [];
  const reruns: number[] = [];
  const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };

  const ciRun: BatchRun = {
    id: 51237712274,
    attempt: 1,
    sha: TIP,
    // w10322: settled once the run has ended: GitHub refuses a job's rerun while its run still goes.
    status: 'completed',
    conclusion: 'failure',
    createdAt: '2026-12-23T03:27:06.000Z',
    updatedAt: '2026-12-23T03:46:38.000Z',
    url: 'https://github.com/Final-Factory/ffu/actions/runs/51237712274',
  };

  let logToReturn = RUN_51237712274_OOM_LOG;
  const gh: MasterBatchGh = {
    runs: async (_repo, wf) => (wf === 'ci.yml' ? [ciRun] : []),
    jobLog: async () => undefined,
    pr: async () => undefined,
    jobs: async () => [CHECK_ORACLE_JOB],
    jobLogById: async () => logToReturn,
    rerunJob: async (_repo, jobId) => { reruns.push(jobId); },
  };

  const watch = new FfuPostMergeWatch({
    cfg: { dataDir: dir, ffuPostMerge: { enabled: true } },
    store: { work: new Map() } as never,
    identity: { systemPayer: () => LOTH, requester: () => LOTH } as never,
    orchestrators: { tellPostMergeRevert: () => undefined, toPeople: (_to: Requester[], text: string) => { alarms.push(text); } } as never,
    gh,
    now: () => NOW,
    onVerdict: (_repo, v) => verdicts.push(v),
  });

  const did = await watch.tick();
  assert.equal(alarms.length, 0, 'OOM kill must not send [ffu main RED] alarm');
  assert.deepEqual(reruns, [158266743251], 'must automatically rerun the OOM-killed job once');
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0]!.verdict, 'infrastructure');
  assert.equal(classifyBreakCause({ verdict: verdicts[0]!.verdict, failedTests: [], failedSteps: [{ category: 'test', name: 'Run rm -rf crosscheck-out' }], jobConclusions: ['failure'], culpritPrGateRanTest: null, culpritPrHadGreenGate: false, culpritPrGateStale: false }), 'infrastructure');
  assert.ok(did.some((l) => /infrastructure failure/.test(l) && /reran job 158266743251/.test(l)));

  // Second tick on the same run attempt does not rerun again.
  await watch.tick();
  assert.deepEqual(reruns, [158266743251]);

  // Now a real failure in a new run STILL sends [ffu main RED] and does NOT rerun.
  ciRun.id = 51237712275;
  ciRun.updatedAt = '2026-12-23T03:50:00.000Z';
  logToReturn = '2026-12-23T03:49:00Z test result: FAILED. 43 passed; 1 failed\n2026-12-23T03:49:01Z ##[error]Process completed with exit code 1.';
  await watch.tick();
  assert.equal(alarms.length, 1, 'real test failure must still send [ffu main RED]');
  assert.match(alarms[0]!, /\[ffu main RED\].*check-oracle/);
  assert.deepEqual(reruns, [158266743251], 'real test failure must not be auto-rerun');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w10322: a machine kill in a run still going is settled when the run ends: a later real red alarms, a refused rerun is tried again', async () => {
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10322-'));
    const alarms: string[] = [];
    const verdicts: PostMergeVerdict[] = [];
    const reruns: number[] = [];
    const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
    const run: BatchRun = {
      id: 51258057318,
      attempt: 1,
      sha: TIP,
      status: 'in_progress',
      conclusion: null,
      createdAt: '2026-12-23T03:27:06.000Z',
      updatedAt: '2026-12-23T03:46:38.000Z',
      url: 'https://github.com/Final-Factory/ffu/actions/runs/51258057318',
    };
    const st = { run, jobs: [CHECK_ORACLE_JOB], refuse: 0, now: NOW, tried: 0 };
    const gh: MasterBatchGh = {
      runs: async (_repo, wf) => (wf === 'ci.yml' ? [st.run] : []),
      jobLog: async () => undefined,
      pr: async () => undefined,
      jobs: async () => st.jobs,
      jobLogById: async (_repo, id) => (id === CHECK_ORACLE_JOB.id ? RUN_51237712274_OOM_LOG : '2026-12-23T03:50:00Z ##[error]The operation was canceled.'),
      rerunJob: async (_repo, id) => {
        st.tried++;
        // GitHub's own answer on run 51258057318 at 06:50:51Z.
        if (st.run.status !== 'completed' || st.refuse-- > 0) throw new Error('The workflow run containing this job is already running (HTTP 403)');
        reruns.push(id);
      },
    };
    const watch = new FfuPostMergeWatch({
      cfg: { dataDir: dir, ffuPostMerge: { enabled: true } },
      store: { work: new Map() } as never,
      identity: { systemPayer: () => LOTH, requester: () => LOTH } as never,
      orchestrators: { tellPostMergeRevert: () => undefined, toPeople: (_to: Requester[], text: string) => { alarms.push(text); } } as never,
      gh,
      now: () => st.now,
      onVerdict: (_repo, v) => verdicts.push(v),
    });
    return { dir, st, watch, alarms, verdicts, reruns };
  };
  const end = (st: { run: BatchRun }) => { st.run = { ...st.run, status: 'completed', conclusion: 'failure', updatedAt: '2026-12-23T03:46:50.000Z' }; };

  // The run still goes: no rerun GitHub would refuse, nothing settled. Then a second leg times out and the run ends: main is red, and it is said (w11392: cancelled legs wait for run completion so a manual cancel wind-down does not false-alarm).
  const a = setup();
  await a.watch.tick();
  assert.equal(a.st.tried, 0);
  assert.equal(a.verdicts.length + a.alarms.length, 0);
  a.st.jobs = [CHECK_ORACLE_JOB, { ...CHECK_ORACLE_JOB, id: 158335703969, name: 'check-release', conclusion: 'cancelled' }];
  end(a.st);
  await a.watch.tick();
  assert.equal(a.alarms.length, 1);
  assert.match(a.alarms[0]!, /\[ffu main RED\].*failed check-release/);

  // Only the machine kill: rerun once the run has ended, and a refusal then is tried again at the next look.
  const b = setup();
  await b.watch.tick();
  end(b.st);
  b.st.refuse = 1;
  await b.watch.tick();
  assert.deepEqual(b.reruns, []);
  assert.equal(b.verdicts.length, 0);
  await b.watch.tick();
  assert.deepEqual(b.reruns, [CHECK_ORACLE_JOB.id]);
  assert.equal(b.verdicts.length, 1);
  await b.watch.tick();
  assert.equal(b.st.tried, 2);

  // Refused past the retry window: settled without a rerun, once.
  const c = setup();
  end(c.st);
  c.st.refuse = 99;
  c.st.now = Date.parse(c.st.run.updatedAt) + 11 * 60_000;
  await c.watch.tick();
  await c.watch.tick();
  assert.equal(c.st.tried, 1);
  assert.equal(c.verdicts.length, 1);
  assert.equal(c.alarms.length + a.verdicts.length + b.alarms.length, 0);
  for (const x of [a, b, c]) fs.rmSync(x.dir, { recursive: true, force: true });
});

test('w10285: biscuit memory admission holds Unity player builds during check-oracle (03:31Z-03:46Z numbers) and admits once clear', () => {
  const req: SlotRequest = { id: 'r1', pid: 100, holder: 'sandbox:slot1', label: 'build_player linux b36996f2', count: 1, createdAt: NOW };
  const base = { platform: 'linux' as const, procs: [] as Proc[], requests: [req], places: [], limit: 1, now: NOW };

  // 03:31:37Z: check-oracle running on ffu-biscuit (ciJobs: 1), 22.7 of 26.5 GB free, swap 3.8 of 8.0 GB free.
  // Needs 60% of 26.5 GB (Unity and the reserve, w10901) + 10 (CI) = 25.9 GB > 22.7 GB -> HELD in queue.
  const at0331 = assess({ ...base, ramPct: 14, memFreeGB: 22.7, memTotalGB: 26.5, swapFreeGB: 3.8, swapTotalGB: 8.0, ciJobs: 1 });
  assert.deepEqual(at0331.grant, []);
  assert.match(at0331.waiting[0]!.why, /22\.7 GB memory free, 25\.9 GB needed \(.*10 GB for 1 CI job\)/);

  // 03:38:28Z: 10.6 of 26.5 GB free (60% RAM used), check-oracle running -> HELD.
  const at0338 = assess({ ...base, ramPct: 60, memFreeGB: 10.6, memTotalGB: 26.5, swapFreeGB: 1.7, swapTotalGB: 8.0, ciJobs: 1 });
  assert.deepEqual(at0338.grant, []);

  // 03:44:21Z: swap 0.0 of 8.0 GB free -> HELD even with 0 CI jobs.
  assert.match(unityMemBlockReason({ ramPct: 65, memFreeGB: 9.4, swapFreeGB: 0.0, swapTotalGB: 8.0, ciJobs: 0 })!, /swap 0\.0 of 8\.0 GB free/);

  // Once check-oracle finishes (ciJobs: 0, 22.7 GB free, 3.8 GB swap free) -> GRANTED.
  const afterCi = assess({ ...base, ramPct: 14, memFreeGB: 22.7, memTotalGB: 26.5, swapFreeGB: 3.8, swapTotalGB: 8.0, ciJobs: 0 });
  assert.deepEqual(afterCi.grant, ['r1']);

  // On a 64 GB host (e.g. BEAST/LothDesktop) with 35 GB free and 1 CI job -> GRANTED (35 >= 28 GB).
  const bigHost = assess({ ...base, ramPct: 45, memFreeGB: 35.0, memTotalGB: 64.0, ciJobs: 1 });
  assert.deepEqual(bigHost.grant, ['r1']);
});

test('w10285: placement avoids biscuit for new game/build work while a CI job is running there, without blocking 64 GB hosts', () => {
  const biscuit: Computer = {
    id: 'biscuit',
    online: true,
    live: 3,
    midTurn: 3,
    maxAgents: 4,
    sandboxes: 2,
    maxSandboxes: 4,
    freeSandboxes: 1,
    memTotalBytes: 26.5 * GB,
    memUsedBytes: 15.9 * GB, // 03:38:28Z: 10.6 GB free (60% used)
    ciBusy: 1,
  };
  assert.equal(hasRoom(biscuit), false);
  assert.ok(busyReasons(biscuit).some((r) => /10\.6 GB memory free, 24\.0 GB needed \(.*1 CI job/.test(r)));

  // Without CI running, biscuit has room.
  assert.equal(hasRoom({ ...biscuit, ciBusy: 0 }), true);

  // 64 GB host with 39 GB free and 1 CI job still has room.
  assert.equal(hasRoom({ ...biscuit, id: 'lothdesktop', memTotalBytes: 64 * GB, memUsedBytes: 25 * GB, ciBusy: 1 }), true);
});

test('w10285: biscuit runner memory gate pauses idle ffu-biscuit listener under heavy worker load and resumes once memory recovers', async () => {
  const R = '/home/ben-ryding/ffw/ffu-runners/ffu-biscuit';
  const idleListener: Proc = { pid: 500, ppid: 1, name: 'Runner.Listener', cmd: `${R}/bin/Runner.Listener run` };
  const busyWorker: Proc = { pid: 501, ppid: 500, name: 'Runner.Worker', cmd: `${R}/bin/Runner.Worker spawnclient` };
  let procs: Proc[] = [idleListener];
  let now = NOW;
  let mem: MemSnapshot = { availGB: 10.6, totalGB: 26.5, swapFreeGB: 0.6, swapTotalGB: 8.0 };
  const calls: string[] = [];
  let saved: LoadGateState | undefined;

  const deps: LoadGateDeps = {
    settings: undefined,
    memGate: BISCUIT_MEM_GATE,
    mem: () => mem,
    procs: async () => procs,
    freshProcs: async () => procs,
    cpu: () => 10,
    suspend: async (pid, resume) => { calls.push(`${resume ? 'resume' : 'suspend'}:${pid}`); },
    diag: () => '[2026-12-23 03:30:00Z INFO Terminal] WRITE LINE: 2026-12-23 03:30:00Z: Job check completed with result: Succeeded\n',
    read: () => saved,
    write: (s) => { saved = s; },
    log: () => {},
    now: () => now,
  };

  const g = new LoadGate(deps);
  // Heavy worker build running (10.6 GB avail, 0.6 GB swap free): idle runner suspended.
  await g.tick();
  assert.deepEqual(calls, ['suspend:500']);
  assert.equal(g.state().memClosed, true);

  // Worker build finishes (16.4 GB avail, 1.7 GB swap free): idle runner resumed once that has lasted a minute (w11788).
  mem = { availGB: 16.4, totalGB: 26.5, swapFreeGB: 1.7, swapTotalGB: 8.0 };
  for (const s of [5, 65]) {
    assert.deepEqual(calls, ['suspend:500']);
    now = NOW + s * 1000;
    await g.tick();
  }
  assert.deepEqual(calls, ['suspend:500', 'resume:500']);
  assert.equal(g.state().memClosed, false);

  // If runner is already busy with a job when memory drops, it is NEVER suspended.
  procs = [idleListener, busyWorker];
  mem = { availGB: 9.4, totalGB: 26.5, swapFreeGB: 0.0, swapTotalGB: 8.0 };
  await g.tick();
  assert.deepEqual(calls, ['suspend:500', 'resume:500']);
});

test('w11439: BEAST test (Windows) compiler OOM (run 51794822593, memory allocation failed / 0xc0000409) is classified as resource fault and auto-reruns after run completes', async () => {
  const winOomLog = [
    '2026-12-25T14:43:47.2429534Z 14:43:47Z build gate: slot 1 of 2 after 0 s; CARGO_BUILD_JOBS=10; 114.5 of 127.8 GB committed',
    '2026-12-25T14:44:13.1791823Z 14:44:13Z build gate: holds 4 of 10 jobs back: 2.9 GB free for steps (124.9 of 127.8 GB committed)',
    '2026-12-25T14:44:13.9486347Z memory allocation of 2097152 bytes failed',
    '2026-12-25T14:44:13.9486779Z memory allocation of 34603024 bytes failed',
    "2026-12-25T14:44:15.7886332Z   process didn't exit successfully: `sccache.exe clippy-driver rustc --crate-name ffu_sim` (exit code: 0xc0000409, STATUS_STACK_BUFFER_OVERRUN)",
    '2026-12-25T14:44:52.0576306Z ##[error]Process completed with exit code 101.',
  ].join('\n');
  const job: RunJob = {
    id: 160145326543,
    name: 'test (Windows)',
    status: 'completed',
    conclusion: 'failure',
    completedAt: '2026-12-25T14:54:52Z',
    runnerName: 'ffu-beast-3',
    runAttempt: 1,
    steps: [{ name: 'build and test', status: 'completed', conclusion: 'failure' }],
  };
  const fault = classifyMachineFailure(job, winOomLog);
  assert.ok(fault);
  assert.equal(fault.kind, 'resource');
  assert.match(fault.reason, /memory allocation of 2097152 bytes failed/);
  assert.equal(classifyMachineFailure(job, `${winOomLog}\n2026-12-25T14:44:15.9Z error[E0308]: mismatched types\n`), undefined);

  // While run 51794822593 is still in_progress, no red-main alarm and no rerun yet; once completed, auto-reruns job once.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11439-'));
  try {
    const notices: string[] = [];
    const reran: number[] = [];
    const verdicts: PostMergeVerdict[] = [];
    let runState: BatchRun = {
      id: 51794822593,
      attempt: 1,
      sha: 'cc7e7a7e053400bac1c0cd8d42019fccd72de531',
      status: 'in_progress',
      conclusion: null,
      createdAt: '2026-12-25T13:48:17Z',
      updatedAt: '2026-12-25T14:54:52Z',
      url: 'https://github.com/Final-Factory/ffu/actions/runs/51794822593',
    };
    const w = new FfuPostMergeWatch({
      cfg: { dataDir: dir },
      store: { work: new Map() },
      identity: { systemPayer: () => ({ userId: 'lothsahn', name: 'Lothsahn' } as any), requester: () => ({ userId: 'lothsahn', name: 'Lothsahn' } as any) },
      orchestrators: { tellPostMergeRevert: () => false, toPeople: (_to, text) => notices.push(text) },
      now: () => Date.parse('2026-12-25T15:00:00Z'),
      onVerdict: (_repo, v) => verdicts.push(v),
      gh: {
        runs: async (_repo, wf) => (wf === 'ci.yml' ? [runState] : []),
        jobs: async () => [job],
        jobLog: async () => undefined,
        jobLogById: async () => winOomLog,
        rerunJob: async (_repo, id) => { reran.push(id); },
        pr: async () => undefined,
      },
    });
    await w.tick();
    assert.deepEqual(notices, []);
    assert.deepEqual(reran, []);

    runState = { ...runState, status: 'completed', conclusion: 'failure', updatedAt: '2026-12-25T14:59:00Z' };
    await w.tick();
    assert.deepEqual(notices, []);
    assert.deepEqual(reran, [160145326543]);
    assert.equal(verdicts.length, 1);
    assert.equal(verdicts[0]!.verdict, 'infrastructure');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
