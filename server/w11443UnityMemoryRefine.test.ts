import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildGateClaimsDir } from '../machine/buildGate.ts';
import { BUILD_GROWTH_MS, BUILD_START_MS, isBuildTool, readClaims, SLOT_BUILD_GB, slotBuilds, UnityMemory, writeClaim } from '../machine/memClaims.ts';
import type { Proc } from '../machine/unity.ts';
import { EXIT_NO_TIMED_RUNS, main } from '../machine/unitySlots.ts';
import { UNITY_PEAK_GB, unityMemNeed } from '../shared/unityMemory.ts';
import { tmpDir } from './testTmp.ts';
import { testChildEnv } from './testChildEnv.ts';

/**
 * w11443: refinements to w10901's Unity memory rule:
 * 1. Small FFU test runs (no compiler/linker) and old cargo trees (>= BUILD_GROWTH_MS) no longer claim phantom growth,
 *    and builds under build_gate.py are never double-counted even when the gate's command line is unreadable.
 * 2. `unity-slot run --count 0 --bench exclusive` takes no Unity slot (not held on Unity memory) while still taking
 *    the exclusive bench ticket (for FFU / non-Unity timing runs).
 * 3. UNITY_PEAK_GB.interactive covers BEAST's measured 17.6 GB real working set (editor + import workers + compiler)
 *    without changing biscuit's 15.9 GB UNITY_MEM_SHARE cap.
 */

const NOW = Date.parse('2026-12-25T15:25:00Z');
const p = (pid: number, ppid: number, name: string, cmd = name): Proc => ({ pid, ppid, name, cmd });

test('w11443: small cargo test runs with no compiler/linker claim no growth, while compiling and brand-new trees do until BUILD_GROWTH_MS', async (t) => {
  const root = tmpDir('ff-w11443-cargo-', t);
  let now = NOW;
  const held = new Map<number, number>([
    [10, 0.05], // cargo
    [11, 0.3], // test binary ffu-4c59f6d1.exe (already compiled)
    [20, 0.05], // cargo
    [21, 1.0], // rustc.exe (actively compiling)
    [30, 0.05], // brand-new cargo waiting on .cargo-lock
  ]);
  const memory = new UnityMemory({
    root,
    pid: 99,
    stateFile: path.join(root, 'seen.json'),
    now: () => now,
    alive: () => true,
    memOf: async (pids) => new Map(pids.map((id) => [id, held.get(id) ?? 0])),
  });

  // Tree 10: running tests (no compiler/linker) -> 0 growth claimed.
  // Tree 20: compiling (rustc) -> SLOT_BUILD_GB - 1.05 = 2.95 GB.
  // Tree 30: brand-new cargo with no child yet -> SLOT_BUILD_GB - 0.05 = 3.95 GB.
  const procs: Proc[] = [
    p(1, 0, 'bash'),
    p(10, 1, 'cargo.exe', 'cargo.exe test -p ffu-client --bin ffu -- place::'),
    p(11, 10, 'ffu-4c59f6d1.exe'),
    p(20, 1, 'cargo.exe', 'cargo.exe test -p ffu-client --bin ffu ui_drive'),
    p(21, 20, 'rustc.exe'),
    p(30, 1, 'cargo.exe', 'cargo.exe build -p ffu-sim'),
  ];
  const first = await memory.look(procs, []);
  assert.ok(Math.abs(first.buildsGB - (SLOT_BUILD_GB - 1.05 + (SLOT_BUILD_GB - 0.05))) < 0.01, `expected ~6.90 GB, got ${first.buildsGB}`);

  // Past BUILD_START_MS (2 min): tree 30 still has no compiler/linker -> drops to 0; tree 20 still compiling -> 2.95 GB.
  now += BUILD_START_MS + 1000;
  const mid = await memory.look(procs, []);
  assert.ok(Math.abs(mid.buildsGB - (SLOT_BUILD_GB - 1.05)) < 0.01, `expected ~2.95 GB, got ${mid.buildsGB}`);

  // Past BUILD_GROWTH_MS (10 min): even a slow linker/compiler tree sitting flat claims 0 further growth.
  now += BUILD_GROWTH_MS;
  const old = await memory.look(procs, []);
  assert.equal(old.buildsGB, 0, 'cargo trees past BUILD_GROWTH_MS claim no further growth');
  assert.equal(isBuildTool(p(21, 20, 'rustc.exe')), true);
  assert.equal(isBuildTool(p(11, 10, 'ffu-4c59f6d1.exe')), false);
});

test('w11443: a worker build under build_gate.py is never double-counted even when build_gate.py has an empty command line', async (t) => {
  const root = tmpDir('ff-w11443-gate-', t);
  const now = NOW;
  // Worker build_gate.py (pid 500) wrote its claim in build-gate/claims/slot2/claim-500.
  const workerDir = buildGateClaimsDir(root, 'slot2')!;
  fs.mkdirSync(workerDir, { recursive: true });
  fs.writeFileSync(path.join(workerDir, 'claim-500'), `3.50 ${Math.round(now / 1000)}`);

  const pids = new Set<number>();
  const c = readClaims(root, { now, alive: () => true, own: 99, pids });
  assert.deepEqual(c, { ciGB: 0, workersGB: 3.5 });
  assert.equal(pids.has(500), true);

  // Ancestor 500 has an empty cmd (cannot match /build_gate\.py/), yet claimPids excludes its cargo child 502.
  const procs: Proc[] = [
    p(500, 1, 'python3.exe', ''),
    p(501, 500, 'bash.exe', 'bash -c cargo build'),
    p(502, 501, 'cargo.exe', 'cargo build --release -p ffu-headless'),
    p(503, 502, 'rustc.exe'),
  ];
  assert.deepEqual(slotBuilds(procs, pids), []);
  // UnityMemory.look counts ONLY the 3.5 GB claim file, not 3.5 + 4.0 = 7.5 GB.
  const memory = new UnityMemory({
    root,
    pid: 99,
    stateFile: path.join(root, 'seen.json'),
    now: () => now,
    alive: () => true,
    memOf: async () => new Map(),
  });
  const looked = await memory.look(procs, []);
  assert.equal(looked.buildsGB, 3.5, 'must not double-count claim file + cargo tree');
  // CI claim in build-gate root also excluded via claimPids.
  writeClaim(root, 600, 6, now);
  const ciProcs: Proc[] = [p(600, 1, 'python3', ''), p(601, 600, 'cargo', 'cargo test')];
  const ciPids = new Set<number>();
  readClaims(root, { now, alive: () => true, own: 99, pids: ciPids });
  assert.deepEqual(slotBuilds(ciProcs, ciPids), []);
});

function fakeQueue(t: TestContext, body: string) {
  const root = tmpDir('ff-w11443-bench-', t);
  const checkout = path.join(root, 'game');
  const script = path.join(checkout, 'scripts', 'bench', 'bench_queue.py');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, body);
  const ran = path.join(root, 'ran');
  const env = {
    ...testChildEnv(),
    FF_PYTHON: process.execPath,
    FF_SANDBOX_PATH: checkout,
    FF_WORKER_ROOT: root,
    FF_UNITY_SLOTS: path.join(root, 'slots'),
    BENCH_LOCK: path.join(root, 'daemon', 'bench.lock'),
    FF_BENCH_TICKET: '',
    FF_UNITY_SLOT_HELD: '',
    FF_BENCH_TICKETS: '',
    FF_UNITY_SLOT_BENCH: '',
  };
  const cmd = [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(ran)}, process.env.FF_BENCH_TICKET || 'NONE')`];
  return { root, env, cmd, ran };
}

test('w11443: unity-slot run --count 0 --bench exclusive takes no Unity slot (ignores Unity memory) yet still takes the exclusive bench ticket', { timeout: 30_000 }, async (t) => {
  // 1. When exclusive tickets are refused, --count 0 MUST still be refused (exit 77) and not run ticketless.
  const denied = fakeQueue(
    t,
    `const fs = require('fs'); const a = process.argv; const st = a[a.indexOf('--status') + 1];
     fs.writeFileSync(st, 'gave up: this machine takes no timed runs (w1861).\\n');
     process.exitCode = 77;`,
  );
  const codeDenied = await main(['run', '--count', '0', '--bench', 'exclusive', '--label', 'ffu timing', '--', ...denied.cmd], denied.env);
  assert.equal(codeDenied, EXIT_NO_TIMED_RUNS);
  assert.equal(fs.existsSync(denied.ran), false, '--count 0 must not run when its exclusive bench ticket is refused');

  // 2. When exclusive ticket is granted, --count 0 runs with FF_BENCH_TICKET set even when a fresh Unity slot arbiter would deny/hold slots.
  const granted = fakeQueue(
    t,
    `const fs = require('fs'); const a = process.argv; const st = a[a.indexOf('--status') + 1];
     fs.writeFileSync(st, 'granted t00000099 exclusive\\n');
     const rel = st + '.release';
     const t = setInterval(() => { if (fs.existsSync(rel)) { clearInterval(t); process.exit(0); } }, 20);`,
  );
  // Put a fresh arbiter.json in slots dir with no daemon answering requests: a --count 1 call would block waiting on Unity slots!
  fs.mkdirSync(granted.env.FF_UNITY_SLOTS, { recursive: true });
  fs.writeFileSync(path.join(granted.env.FF_UNITY_SLOTS, 'arbiter.json'), JSON.stringify({ pid: process.pid, at: Date.now(), limit: 1 }));
  const codeOk = await main(['run', '--count', '0', '--bench', 'exclusive', '--label', 'ffu timing', '--', ...granted.cmd], granted.env);
  assert.equal(codeOk, 0);
  assert.equal(fs.readFileSync(granted.ran, 'utf8'), 't00000099', '--count 0 must hold and pass FF_BENCH_TICKET');
});

test('w11443: UNITY_PEAK_GB.interactive covers BEAST 17.6 GB real working set while biscuit stays capped at UNITY_MEM_SHARE (15.9 GB)', () => {
  assert.ok(UNITY_PEAK_GB.interactive >= 18, `expected interactive peak >= 18 GB, got ${UNITY_PEAK_GB.interactive}`);
  // On a 64 GB computer (BEAST / LothDesktop), an editor asks for 18 + 4 = 22 GB (covers 17.6 GB WS + 4 GB reserve).
  assert.equal(unityMemNeed({ totalGB: 64 }, 'interactive').needGB, 22);
  // On biscuit (26.5 GB), UNITY_MEM_SHARE (0.6) still caps the Unity share at 15.9 GB (25.9 GB beside 1 CI job).
  assert.ok(Math.abs(unityMemNeed({ totalGB: 26.5, ciJobs: 1 }, 'interactive').needGB - 25.9) < 0.01);
});
