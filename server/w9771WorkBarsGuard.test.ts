// w9771: enforce noLoadTests and noGpuWork machine settings and block unticketed game/FFU/load runs after a refused bench lock,
// even when the brief names that machine (reproducing w9761 / session 8de15579 on lothlaptop/agent1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxGuard } from './guard.ts';
import { checkWorkBarsLaunch, detectWorkload, isFfuClientBinary } from './workBarsGuard.ts';
import { decideTimedPlace } from './timedAsk.ts';
import {
  benchLockDir,
  clearBenchRefusal,
  isOwnerGoneBenchGiveUp,
  readBenchRefusal,
  readWorkBars,
  recordBenchRefusal,
  writeBenchPriorities,
} from '../machine/benchLock.ts';
import { benchQueueDir } from '../machine/benchQueue.ts';
import { BenchProxy } from '../machine/benchProxy.ts';
import type { Computer } from './placement.ts';

type GuardDecision = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };

async function runBash(guard: ReturnType<typeof sandboxGuard>, command: string, cwd: string): Promise<{ denied: boolean; reason: string }> {
  const res = (await guard(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd } as never,
    'tu-1',
    { signal: new AbortController().signal },
  )) as GuardDecision;
  return {
    denied: res?.hookSpecificOutput?.permissionDecision === 'deny',
    reason: res?.hookSpecificOutput?.permissionDecisionReason ?? '',
  };
}

function makeTempRoot(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w9771-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('w9771: reproduces 8de15579 refused-lock-then-run on noLoadTests/noGpuWork machine via stripped script (legs1.sh -> leg.sh -> ffu-w9761-main.exe)', async (t) => {
  const root = makeTempRoot(t);
  const tmp = path.join(root, 'tmp', 'ffa-8de15579');
  const workDir = path.join(tmp, 'w9761');
  const sandbox = path.join(root, 'sandboxes', 'agent1');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(sandbox, { recursive: true });

  // 1. Portal writes LothLaptop's work_bars + no_timed_runs to priorities.json.
  const bars = {
    noLoadTests: 'lothsahn (w8509): "lothLaptop can do build and test work. It just can\'t run load tests or stuff on its integrated GPU"',
    noGpuWork: 'lothsahn (w8509): "lothLaptop can do build and test work. It just can\'t run load tests or stuff on its integrated GPU"',
  };
  writeBenchPriorities(root, { '8de15579': { priority: 'high', requests: ['w9761'] } }, new Date(), false, { why: bars.noGpuWork, elsewhere: ['lothdesktop'] }, undefined, undefined, undefined, bars);
  assert.deepEqual(readWorkBars(root), bars);

  // 2. Worker writes leg.sh and legs1.sh (after stripping bench_queue.py from timed1.sh).
  const legSh = path.join(workDir, 'leg.sh');
  const legs1Sh = path.join(workDir, 'legs1.sh');
  fs.writeFileSync(
    legSh,
    [
      '#!/bin/bash',
      'LABEL="$1"; SECS="$2"; EXE="$3"; shift 3',
      'export FFU_FRAME_TRACE="$W/trace.csv"',
      '"$EXE" --seconds "$SECS" --uncapped "$@"',
    ].join('\n'),
  );
  fs.writeFileSync(
    legs1Sh,
    [
      '#!/bin/bash',
      `bash "${legSh}" base 30 "${workDir}/bin/ffu-w9761-main.exe" --new-game`,
      `bash "${legSh}" small 30 "${workDir}/bin/ffu-w9761-main.exe" --size 1280x720`,
    ].join('\n'),
  );

  // 3. BenchProxy records the refused exclusive bench lock when helper exits non-zero.
  let exitCb: ((code: number | null) => void) | undefined;
  const proxy = new BenchProxy({
    root,
    dir: path.join(root, 'daemon', 'bench.handles'),
    lock: () => path.join(root, 'daemon', 'bench.lock'),
    sandboxPath: () => sandbox,
    alive: () => true,
    sessionOf: async () => '8de15579',
    spawnHelper: (_exe, args) => {
      const statusIdx = args.indexOf('--status');
      const statusFile = statusIdx >= 0 ? args[statusIdx + 1] : undefined;
      if (statusFile) fs.writeFileSync(statusFile, 'refused: lothlaptop takes no GPU work (noGpuWork)');
      return {
        pid: 4242,
        onExit: (cb) => {
          exitCb = cb;
        },
      };
    },
  });
  // Put a dummy bench_queue.py in the sandbox so BenchProxy.take finds it.
  const bqDir = path.join(sandbox, 'scripts', 'bench');
  fs.mkdirSync(bqDir, { recursive: true });
  fs.writeFileSync(path.join(bqDir, 'bench_queue.py'), '# stub\n');

  await proxy.take({ session: '8de15579', sandbox: 'agent1' }, { mode: 'exclusive', ownerPid: process.pid, what: 'w9761 baseline legs', reason: 'timing' });
  assert.ok(exitCb, 'helper onExit registered');
  exitCb!(78);

  const refusal = readBenchRefusal(root, '8de15579');
  assert.ok(refusal, 'refused exclusive bench lock is recorded for session 8de15579');
  assert.match(refusal.reason, /refused: lothlaptop takes no GPU work/);

  // 4. sandboxGuard blocks running legs1.sh (and leg.sh), while allowing normal cargo build/test.
  const guard = sandboxGuard({
    sandboxId: 'agent1',
    sandboxPath: sandbox,
    protectedPaths: [],
    workerRoot: root,
    session: '8de15579',
    env: { TMPDIR: tmp },
    workBars: () => readWorkBars(root),
    benchRefusal: () => readBenchRefusal(root, '8de15579'),
    timingHold: () => undefined,
  });

  const runLegs = await runBash(guard, `bash "${legs1Sh}" > "${workDir}/legs1.out" 2>&1`, sandbox);
  assert.equal(runLegs.denied, true, 'stripped legs1.sh must be refused');
  assert.match(runLegs.reason, /Refused \(w9771\):.*noGpuWork ON/);
  assert.match(runLegs.reason, /scale the numbers.*estimates/i);

  const runSmoke = await runBash(guard, `bash "${legSh}" smoke 10 "${workDir}/bin/ffu-w9761-main.exe" --new-game`, sandbox);
  assert.equal(runSmoke.denied, true, '10s uncapped smoke run must also be refused');

  // Normal CPU build & unit tests still pass on LothLaptop.
  const buildRes = await runBash(guard, 'cargo build --release -p ffu-client', sandbox);
  assert.equal(buildRes.denied, false, `cargo build should be allowed, got: ${buildRes.reason}`);
  const testRes = await runBash(guard, 'cargo test -p ffu-sim', sandbox);
  assert.equal(testRes.denied, false, `cargo test should be allowed, got: ${testRes.reason}`);
  const slotRes = await runBash(guard, 'ffu-slot status', sandbox);
  assert.equal(slotRes.denied, false, `ffu-slot should be allowed, got: ${slotRes.reason}`);
});

test('w9771: refused exclusive bench lock blocks unticketed game/FFU/load runs even without workBars, and clears on granted ticket', async (t) => {
  const root = makeTempRoot(t);
  const sandbox = path.join(root, 'sandboxes', 'agent2');
  fs.mkdirSync(sandbox, { recursive: true });

  recordBenchRefusal(root, 'sess-refused', {
    at: new Date().toISOString(),
    what: 'empty-world fps',
    reason: 'refused: m5 takes no timed runs (w1861)',
  });

  let heldTicket: string | undefined;
  const guard = sandboxGuard({
    sandboxId: 'agent2',
    sandboxPath: sandbox,
    protectedPaths: [],
    workerRoot: root,
    session: 'sess-refused',
    workBars: () => readWorkBars(root),
    benchRefusal: () => readBenchRefusal(root, 'sess-refused'),
    timingHold: () => heldTicket,
  });

  const blocked = await runBash(guard, '/tmp/bin/ffu.exe --seconds 30 --uncapped', sandbox);
  assert.equal(blocked.denied, true);
  assert.match(blocked.reason, /exclusive bench lock was refused/);
  assert.match(blocked.reason, /do not strip or bypass the bench lock/);

  // Another session with no refusal is unaffected.
  const otherGuard = sandboxGuard({
    sandboxId: 'agent2',
    sandboxPath: sandbox,
    protectedPaths: [],
    workerRoot: root,
    session: 'sess-other',
    workBars: () => readWorkBars(root),
    benchRefusal: () => readBenchRefusal(root, 'sess-other'),
    timingHold: () => undefined,
  });
  const otherAllowed = await runBash(otherGuard, '/tmp/bin/ffu.exe --seconds 30 --uncapped', sandbox);
  assert.equal(otherAllowed.denied, false);

  // Once the refused session holds a granted exclusive ticket (or refusal is cleared), it is allowed.
  heldTicket = 't00001234';
  const withTicket = await runBash(guard, '/tmp/bin/ffu.exe --seconds 30 --uncapped', sandbox);
  assert.equal(withTicket.denied, false);

  heldTicket = undefined;
  clearBenchRefusal(root, 'sess-refused');
  assert.equal(readBenchRefusal(root, 'sess-refused'), undefined);
});

test('w9771: noLoadTests ON (without noGpuWork, e.g. BEAST) blocks uncapped/load/bench runs while allowing normal CPU builds', () => {
  const bars = { noLoadTests: 'lothsahn (w8509): "Avoid load tests on beast as it has a failing CPU"' };
  const check = (cmd: string) => checkWorkBarsLaunch(cmd, { workBars: () => bars });

  assert.match(check('ffu.exe --uncapped --seconds 30') ?? '', /noLoadTests ON/);
  assert.match(check('FFU_FRAME_TRACE=1 ./target/release/ffu.exe --new-game') ?? '', /noLoadTests ON/);
  assert.match(check('cargo bench -p ffu-sim') ?? '', /noLoadTests ON/);
  assert.match(check('ffu-headless --bench 250k') ?? '', /noLoadTests ON/);
  assert.match(check('bash tools/bench/world_bench.sh') ?? '', /noLoadTests ON/);

  assert.equal(check('cargo build --release -p ffu-client'), undefined);
  assert.equal(check('cargo test -p ffu-sim'), undefined);
  assert.equal(check('git status'), undefined);
  assert.equal(isFfuClientBinary('ffu-slot'), false);
  assert.equal(isFfuClientBinary('ffu-headless'), false);
  assert.equal(isFfuClientBinary('ffu-w9761-main.exe'), true);
  assert.equal(detectWorkload('cargo run --release -p ffu-client -- --uncapped').gpuLaunch !== undefined, true);
});

test('w9771: decideTimedPlace refuses a pinned noLoadTests/noGpuWork machine and routes to a permitted timing machine with scaling guidance', () => {
  const GB = 1024 ** 3;
  const pc = (id: string, extra: Partial<Computer> = {}): Computer => ({
    id,
    online: true,
    live: 0,
    midTurn: 0,
    maxAgents: 2,
    sandboxes: 1,
    maxSandboxes: 2,
    freeSandboxes: 1,
    memUsedBytes: 8 * GB,
    memTotalBytes: 32 * GB,
    editors: 0,
    maxEditors: 1,
    platform: 'win32',
    ...extra,
  });

  const lothlaptop = pc('lothlaptop', {
    noGpuWork: 'lothsahn (w8509): integrated GPU',
    noLoadTests: 'lothsahn (w8509): overheats under load',
  });
  const beast = pc('beast', { maxAgents: 6, noLoadTests: 'lothsahn (w8509): failing CPU' });
  const lothdesktop = pc('lothdesktop', { maxAgents: 2 });

  // Brief names LothLaptop, worker is ON LothLaptop -> must NOT answer 'here', routes to lothdesktop with scale guidance.
  const onLaptop = decideTimedPlace({
    here: lothlaptop,
    places: [lothlaptop, beast, lothdesktop],
    platform: 'win32',
    pinned: { id: 'lothlaptop', why: 'brief asks for ~700 FPS on LothLaptop' },
  });
  assert.equal(onLaptop.verdict, 'elsewhere');
  assert.deepEqual(onLaptop.needs, ['lothdesktop']);
  assert.match(onLaptop.why, /no GPU work.*even though the brief names lothlaptop/i);
  assert.match(onLaptop.why, /scale the numbers.*estimates/i);

  // Brief names BEAST (noLoadTests ON), worker is on BEAST -> must NOT answer 'here', routes to lothdesktop.
  const onBeast = decideTimedPlace({
    here: beast,
    places: [lothlaptop, beast, lothdesktop],
    platform: 'win32',
    pinned: { id: 'beast', why: 'brief asks for load timing on BEAST' },
  });
  assert.equal(onBeast.verdict, 'elsewhere');
  assert.deepEqual(onBeast.needs, ['lothdesktop']);
  assert.match(onBeast.why, /no load tests.*even though the brief names beast/i);
});

test('w11866 (a): owner-gone give-up from a killed host PID is not recorded and stale on-disk entries do not wedge resumed sessions', async (t) => {
  const root = makeTempRoot(t);
  const sandbox = path.join(root, 'sandboxes', 'agent11');
  const tmp = path.join(root, 'tmp', 'ffa-efefa983');
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });

  const giveUpLine = 'gave up: its owner pid 481000 is gone or asked to stop before its turn';
  assert.equal(isOwnerGoneBenchGiveUp(giveUpLine), true);
  assert.equal(isOwnerGoneBenchGiveUp('refused: lothlaptop takes no GPU work (noGpuWork)'), false);
  assert.equal(isOwnerGoneBenchGiveUp('refused: m5 takes no timed runs (w1861)'), false);

  // 1. BenchProxy.take must NOT record a refusal when the helper exits after an owner-gone give-up (e.g. w3673 watchdog kill).
  let exitCb: ((code: number | null) => void) | undefined;
  const proxy = new BenchProxy({
    root,
    dir: path.join(root, 'daemon', 'bench.handles'),
    lock: () => benchLockDir(root),
    sandboxPath: () => sandbox,
    alive: () => true,
    sessionOf: async () => 'efefa983',
    spawnHelper: (_exe, args) => {
      const statusIdx = args.indexOf('--status');
      const statusFile = statusIdx >= 0 ? args[statusIdx + 1] : undefined;
      if (statusFile) fs.writeFileSync(statusFile, giveUpLine);
      return {
        pid: 5151,
        onExit: (cb) => {
          exitCb = cb;
        },
      };
    },
  });
  const bqDir = path.join(sandbox, 'scripts', 'bench');
  fs.mkdirSync(bqDir, { recursive: true });
  fs.writeFileSync(path.join(bqDir, 'bench_queue.py'), '# stub\n');

  await proxy.take({ session: 'efefa983', sandbox: 'agent11' }, { mode: 'exclusive', ownerPid: process.pid, what: 'w100411 subprofile', reason: 'timing' });
  assert.ok(exitCb, 'helper onExit registered');
  exitCb!(1);
  assert.equal(readBenchRefusal(root, 'efefa983'), undefined, 'owner-gone give-up must not be recorded as a refusal');

  // 2. Even if an older daemon already wrote a stale owner-gone give-up to refusals.json before upgrade,
  //    readBenchRefusal ignores it so a resumed session is never wedged.
  const refusalsPath = path.join(benchQueueDir(benchLockDir(root)), 'refusals.json');
  fs.mkdirSync(path.dirname(refusalsPath), { recursive: true });
  fs.writeFileSync(
    refusalsPath,
    JSON.stringify({
      efefa983: { at: new Date().toISOString(), what: 'w100411 subprofile', reason: giveUpLine },
      realRefused: { at: new Date().toISOString(), what: 'timed', reason: 'refused: m5 takes no timed runs (w1861)' },
    }),
  );
  assert.equal(readBenchRefusal(root, 'efefa983'), undefined, 'stale owner-gone give-up in refusals.json must be ignored');
  assert.ok(readBenchRefusal(root, 'realRefused'), 'genuine policy refusal in refusals.json stays active');

  // 3. Resumed worker session can run both ticketed and normal commands without being wedged by the stale give-up.
  const profilePy = path.join(tmp, 'profile_wittlebase3.py');
  fs.writeFileSync(profilePy, 'import subprocess\nsubprocess.run(["V:/ffw/ffu/target/release/ffu.exe", "--uncapped", "--seconds", "20"])\n');
  const guard = sandboxGuard({
    sandboxId: 'agent11',
    sandboxPath: sandbox,
    protectedPaths: [],
    workerRoot: root,
    session: 'efefa983',
    env: { TMPDIR: tmp },
    workBars: () => readWorkBars(root),
    benchRefusal: () => readBenchRefusal(root, 'efefa983'),
    timingHold: () => undefined,
  });
  const resumed = await runBash(guard, `unity-slot run --count 0 --bench exclusive -- python "${profilePy}" subprofile_main both`, sandbox);
  assert.equal(resumed.denied, false, `resumed session must not be refused, got: ${resumed.reason}`);
});

test('w11866 (b): sanctioned ticketed unity-slot run --bench exclusive is never refused as unticketed, while bypasses and workBars still refuse', async (t) => {
  const root = makeTempRoot(t);
  const sandbox = path.join(root, 'sandboxes', 'agent11');
  const tmp = path.join(root, 'tmp', 'ffa-efefa983');
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });

  const profilePy = path.join(tmp, 'profile_wittlebase3.py');
  fs.writeFileSync(profilePy, 'import subprocess\nsubprocess.run(["V:/ffw/ffu/target/release/ffu.exe", "--uncapped", "--seconds", "20"])\n');

  // Session has a genuine active refusal and holds no ticket yet.
  recordBenchRefusal(root, 'sess-refused', {
    at: new Date().toISOString(),
    what: 'earlier attempt',
    reason: 'refused: exclusive bench ticket refused (exit 77)',
  });
  assert.ok(readBenchRefusal(root, 'sess-refused'));

  const guard = sandboxGuard({
    sandboxId: 'agent11',
    sandboxPath: sandbox,
    protectedPaths: [],
    workerRoot: root,
    session: 'sess-refused',
    env: { TMPDIR: tmp },
    workBars: () => readWorkBars(root),
    benchRefusal: () => readBenchRefusal(root, 'sess-refused'),
    timingHold: () => undefined,
  });

  // Sanctioned exclusive ticketed unity-slot runs are allowed (unity-slot itself asks BenchProxy and stops if refused).
  for (const cmd of [
    `unity-slot run --count 0 --bench exclusive -- python "${profilePy}" subprofile_main both`,
    `unity-slot run --bench=exclusive --count 0 -- V:/ffw/ffu/target/release/ffu.exe --uncapped --seconds 20`,
    `unity-slot.cmd run --count 0 --bench exclusive -- python "${profilePy}" subprofile_main both`,
    `FF_UNITY_SLOT_BENCH=exclusive unity-slot run --count 0 -- python "${profilePy}" subprofile_main both`,
  ]) {
    const res = await runBash(guard, cmd, sandbox);
    assert.equal(res.denied, false, `sanctioned ticketed command should be allowed (${cmd}), got: ${res.reason}`);
  }

  // Unticketed runs, non-exclusive unity-slot runs, ticket-disabling env overrides, and chained unticketed commands are still refused.
  for (const cmd of [
    `python "${profilePy}" subprofile_main both`,
    `unity-slot run --count 0 --bench shared -- python "${profilePy}" subprofile_main both`,
    `unity-slot run --count 0 -- python "${profilePy}" subprofile_main both`,
    `FF_BENCH_TICKETS=off unity-slot run --count 0 --bench exclusive -- python "${profilePy}" subprofile_main both`,
    `FF_BENCH_TICKET=t00000001 unity-slot run --count 0 --bench exclusive -- python "${profilePy}" subprofile_main both`,
    `FF_UNITY_SLOT_HELD=1 unity-slot run --count 0 --bench exclusive -- python "${profilePy}" subprofile_main both`,
    `unity-slot run --count 0 --bench exclusive -- true; python "${profilePy}" subprofile_main both`,
  ]) {
    const res = await runBash(guard, cmd, sandbox);
    assert.equal(res.denied, true, `unticketed/bypass command must be refused: ${cmd}`);
    assert.match(res.reason, /Refused \(w9771\):.*cannot run unticketed here/);
  }

  // Machine workBars (noGpuWork / noLoadTests / noPlayers) STILL refuse even a ticketed unity-slot run.
  const barred = checkWorkBarsLaunch(`unity-slot run --count 0 --bench exclusive -- python "${profilePy}" subprofile_main both`, {
    cwd: sandbox,
    env: { TMPDIR: tmp },
    workBars: () => ({ noLoadTests: 'BEAST failing CPU' }),
    benchRefusal: () => readBenchRefusal(root, 'sess-refused'),
  });
  assert.match(barred ?? '', /Refused \(w9771\):.*noLoadTests ON/);
});
