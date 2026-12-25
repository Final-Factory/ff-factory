import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { endPid } from './pauseSccache.ts';
import { FLAG_DEFAULTS } from '../shared/machineStandard.ts';
import { GAP_WATCH_MS, LOOK_EVERY_MS, SlotGrowthStop, compilingCargos, programOf, slotGrowthStopLine, slotGrowthStopMode, type Proc, type SlotGrowthStopDeps } from './slotGrowthStop.ts';

const GB = 1024 ** 3;
const SLOTS = path.resolve('/ffw/ffu-sandboxes');
const target = (id: string) => path.join(SLOTS, id, 'target');

/** A worker's shell, its cargo (pid n) and sccache's client compiling into a slot; and the rustc sccache's server started for it. */
const build = (id: string, n: number): Proc[] => [
  { pid: n - 1, ppid: 1, cmd: `/bin/bash -c cargo build` },
  { pid: n, ppid: n - 1, cmd: '/rust/bin/cargo build --workspace' },
  { pid: n + 1, ppid: n, cmd: `/tools/sccache rustc --crate-name ffu_sim --out-dir ${path.join(target(id), 'debug', 'deps')} -C x=1` },
  { pid: n + 2, ppid: 7, cmd: `/rust/bin/rustc --crate-name ffu_sim --out-dir ${path.join(target(id), 'debug', 'deps')} -C x=1` },
];
const server: Proc = { pid: 7, ppid: 1, cmd: '/tools/sccache' };

test('w10337: the cargo compiling into a slot is found through sccache, and the shell and the sccache server are not', () => {
  assert.deepEqual([...compilingCargos([server, ...build('slot1', 100), ...build('slot2', 200)], SLOTS)], [['slot1', [{ pid: 100, compilers: [101] }]], ['slot2', [{ pid: 200, compilers: [201] }]]]);
});

test('w10337: a cargo that only runs tests, a build elsewhere and another install are left alone', () => {
  const at = (dir: string): Proc[] => [{ pid: 10, ppid: 1, cmd: 'cargo test' }, { pid: 11, ppid: 10, cmd: `rustc --out-dir ${dir}` }];
  assert.equal(compilingCargos([{ pid: 10, ppid: 1, cmd: 'cargo test' }, { pid: 11, ppid: 10, cmd: path.join(target('slot1'), 'debug', 'deps', 'ffu_sim-0c') }], SLOTS).size, 0);
  for (const dir of [path.resolve('/ffw/runner/work/target/debug/deps'), path.resolve('/ffw/ffu-sandboxes-old/slot1/target/debug'), path.join(SLOTS, 'repo', 'target'), path.join(SLOTS, 'slot1', 'ffu', 'other')]) assert.equal(compilingCargos(at(dir), SLOTS).size, 0, dir);
});

test('w10337: programs by name on every system, quoted paths and spaces included; a parent loop ends', () => {
  assert.equal(programOf('"C:\\Program Files\\rust\\bin\\cargo.exe" build'), 'cargo');
  assert.equal(programOf('C:\\Program Files\\rust\\bin\\RUSTC.EXE --crate-name x'), 'rustc');
  assert.equal(programOf('/Users/x/.cargo/bin/cargo build'), 'cargo');
  assert.equal(programOf('/usr/bin/python3 run.py cargo'), 'python3');
  assert.equal(compilingCargos([{ pid: 1, ppid: 2, cmd: 'bash' }, { pid: 2, ppid: 1, cmd: `rustc --out-dir ${target('slot1')}/debug` }], SLOTS).size, 0);
  const quoted: Proc[] = [{ pid: 3, ppid: 1, cmd: 'cargo build' }, { pid: 4, ppid: 3, cmd: `rustc --out-dir "${target('slot1')}/debug/deps"` }];
  assert.deepEqual([...compilingCargos(quoted, SLOTS)], [['slot1', [{ pid: 3, compilers: [4] }]]]);
  // A test binary that runs rustc itself: the cargo above it runs tests.
  const test: Proc[] = [{ pid: 3, ppid: 1, cmd: 'cargo test' }, { pid: 4, ppid: 3, cmd: `${target('slot1')}/debug/deps/ui-1` }, { pid: 5, ppid: 4, cmd: `rustc --out-dir ${target('slot1')}/debug/deps` }];
  assert.equal(compilingCargos(test, SLOTS).size, 0);
  // clippy: cargo, its wrapper with the same command line, the driver.
  const clippy: Proc[] = [{ pid: 3, ppid: 1, cmd: 'cargo clippy' }, { pid: 4, ppid: 3, cmd: `sccache clippy-driver --out-dir ${target('slot1')}/debug/deps` }, { pid: 5, ppid: 4, cmd: `clippy-driver --out-dir ${target('slot1')}/debug/deps` }];
  assert.deepEqual([...compilingCargos(clippy, SLOTS).get('slot1')!.map((c) => c.pid)], [3]);
});

function rig(over: Partial<SlotGrowthStopDeps> = {}) {
  const w = { now: 1_000_000, free: 5, sizes: { slot1: 34.6, slot2: 20, slot3: 8 } as Record<string, number>, procs: [...build('slot1', 100), ...build('slot2', 200), ...build('slot3', 300)], ended: [] as number[], swept: [] as string[][], log: [] as string[], entries: [] as Record<string, unknown>[] };
  const s = new SlotGrowthStop({
    mode: () => 'on',
    free: async () => w.free * GB,
    criticalBytes: () => 10 * GB,
    floorBytes: () => 30 * GB,
    slotsDir: () => SLOTS,
    capBytes: () => 16 * GB,
    procs: async () => w.procs,
    targetBytes: async (t) => w.sizes[path.basename(path.dirname(t))]! * GB,
    workers: async (pids) => new Set(pids),
    born: async (pids) => new Map(pids.map((p) => [p, p * 10_000])), // a child is younger than its parent
    holdFloorBytes: () => undefined,
    sweepWaits: () => false,
    end: async (pid) => (w.ended.push(pid), (w.procs = w.procs.filter((p) => p.pid !== pid && p.ppid !== pid)), true),
    sweep: async (ids) => void w.swept.push(ids),
    log: (l) => void w.log.push(l),
    record: (e) => void w.entries.push(e),
    now: () => w.now,
    ...over,
  });
  return { w, s };
}

test('w10337: under the critical line the largest build over the cap ends, one a minute, never one within the cap', async () => {
  const { w, s } = rig();
  assert.equal(await s.tick(), 'slot1');
  assert.deepEqual(w.ended, [100]);
  w.now += 15_000;
  assert.equal(await s.tick(), undefined, 'the free space must show what the first one did');
  w.now += 30_000;
  assert.equal(await s.tick(), undefined, 'the next minute');
  w.now += 30_000;
  assert.equal(await s.tick(), 'slot2');
  w.now += 60_000;
  assert.equal(await s.tick(), undefined, 'slot3 is within the cap');
  assert.deepEqual(w.ended, [100, 200]);
  assert.match(w.log[0]!, /ended 1 of 1 cargo build\(s\) \(pid 100\).*5\.0 GB free.*slot1.*34\.6 GB, over the 16\.0 GB cap/);
  assert.deepEqual([w.entries[0]!.trigger, w.entries[0]!.slot, w.entries[0]!.ended], ['slot-growth-stop', 'slot1', [100]]);
});

test('w10337: warn says what it would end and ends nothing; off looks at nothing', async () => {
  const { w, s } = rig({ mode: () => 'warn' });
  assert.equal(await s.tick(), 'slot1');
  assert.deepEqual(w.ended, []);
  assert.match(w.log[0]!, /^slot growth \(w10337, warn-only\): would end 1 cargo/);
  assert.deepEqual(w.swept, [], 'warn starts no sweep either');
  // Said once per build, however long the drive stays short; again after it had room, and for another build.
  for (let i = 0; i < 6; i++) (w.now += 30_000), await s.tick();
  assert.deepEqual([w.log.length, w.entries.length], [1, 1]);
  w.procs = [...build('slot1', 500)];
  w.now += 60_000;
  await s.tick();
  assert.equal(w.log.length, 2);
  w.free = 40;
  w.now += 30_000;
  await s.tick();
  w.free = 5;
  w.now += 60_000;
  await s.tick();
  assert.equal(w.log.length, 3);
  const off = rig({ mode: () => 'off', free: () => assert.fail('read in off') as never });
  assert.equal(await off.s.tick(), undefined);
});

test('w10337: above the critical line, with the free space unread, without a cap or a process list, nothing ends', async () => {
  for (const [free, over] of [[10, {}], [5, { capBytes: () => 0 }], [5, { free: async () => undefined }], [5, { procs: async () => undefined }]] as [number, Partial<SlotGrowthStopDeps>][]) {
    const { w, s } = rig(over);
    w.free = free;
    await s.tick();
    assert.deepEqual([w.ended, w.log], [[], []]);
  }
});

test('w10337: a build that ended by itself while its target was measured is not ended by its old pid', async () => {
  let reads = 0;
  const { w, s } = rig({ procs: async () => (reads++ ? [{ pid: 100, ppid: 1, cmd: 'vim notes' }] : build('slot1', 100)) });
  assert.equal(await s.tick(), undefined);
  assert.deepEqual(w.ended, []);
});

test('w10337: under the floor a slot over the cap is tried every 30 s, also once its build is over, until it fits or 15 min passed', async () => {
  const { w, s } = rig();
  w.free = 20;
  await s.tick();
  w.procs = [];
  for (let i = 0; i < 4; i++) (w.now += 15_000), await s.tick();
  assert.deepEqual([w.ended, w.swept], [[], [['slot1', 'slot2'], ['slot1', 'slot2'], ['slot1', 'slot2']]]);
  w.sizes.slot1 = 12;
  w.now += 30_000;
  await s.tick();
  assert.deepEqual(w.swept.at(-1), ['slot2']);
  w.now += GAP_WATCH_MS;
  await s.tick();
  assert.equal(w.swept.length, 4);
});

test("w10337: a person's cargo, one younger than its compiler and one whose start time cannot be read are not ended; the next slot over the cap is", async () => {
  const old = async (pids: number[]) => new Map(pids.map((p) => [p, p === 100 ? 9_000_000 : 10_000]));
  for (const over of [{ workers: async (p: number[]) => new Set(p.filter((x) => x !== 100)) }, { born: old }, { born: async (p: number[]) => new Map(p.filter((x) => x !== 100).map((x) => [x, 1])) }]) {
    const { w, s } = rig(over);
    assert.equal(await s.tick(), 'slot2');
    assert.deepEqual(w.ended, [200]);
  }
});

test('w10337: the start time is asked again right before each signal', async () => {
  let start = 1_000_000;
  const asked: boolean[] = [];
  const { s } = rig({ born: async (pids) => new Map(pids.map((p) => [p, start])), end: async (_pid, same) => (asked.push(await same()), (start += 60_000), asked.push(await same()), false) });
  await s.tick();
  assert.deepEqual(asked, [true, false]);
});

test('w10337: a timed run is left alone above its hold line; a pass or a floor step that is due keeps its turn', async () => {
  const held = rig({ holdFloorBytes: () => 4 * GB });
  assert.equal(await held.s.tick(), undefined);
  assert.deepEqual([held.w.ended, held.w.swept], [[], []]);
  let waits = true;
  const { w, s } = rig({ sweepWaits: () => waits });
  w.free = 20;
  await s.tick();
  assert.deepEqual(w.swept, []);
  waits = false;
  w.now += LOOK_EVERY_MS;
  await s.tick();
  assert.equal(w.swept.length, 1);
});

test('w10337: looks are 30 s apart with nothing found too, a target is measured once a look, and a slow sweep rests longer', async () => {
  let looks = 0;
  const { w, s } = rig({ procs: async () => (looks++, []) });
  for (let i = 0; i < 4; i++) await s.tick(), (w.now += 15_000);
  assert.equal(looks, 2);
  let walks = 0;
  const slow = rig({ targetBytes: async () => (walks++, 20 * GB), sweep: async (ids) => (slow.w.swept.push(ids), void (slow.w.now += 20_000)) });
  slow.w.free = 20;
  slow.w.procs = build('slot1', 100);
  await slow.s.tick();
  assert.equal(walks, 1);
  slow.w.now += 60_000;
  await slow.s.tick();
  assert.equal(slow.w.swept.length, 1, 'took 20 s: rests 100 s');
  slow.w.now += 30_000;
  await slow.s.tick();
  assert.equal(slow.w.swept.length, 2);
});

test('w10337: room made while it looked calls the end off, and so does a build that went on to its tests', async () => {
  let reads = 0;
  const room = rig({ free: async () => (reads++ ? 60 : 9) * GB });
  assert.equal(await room.s.tick(), undefined);
  assert.deepEqual([room.w.ended, room.w.log], [[], []]);
  const asked: boolean[] = [];
  const { w, s } = rig({ end: async (_pid, same) => ((w.procs = [{ pid: 100, ppid: 1, cmd: 'cargo test' }]), asked.push(await same()), false) });
  await s.tick();
  assert.deepEqual(asked, [false]);
});

test('w10337: an end is always said, also after the same build was named and could not be ended', async () => {
  let ok = false;
  let mode: 'warn' | 'on' = 'warn';
  const { w, s } = rig({ mode: () => mode, end: async () => ok });
  for (const [m, o] of [['warn', false], ['on', false], ['on', false], ['on', true]] as const) {
    (mode = m), (ok = o);
    await s.tick();
    w.now += 60_000;
  }
  assert.deepEqual(w.entries.map((e) => e.ended), [[], [], [100]]);
});

test('w10337: two ticks never overlap', async () => {
  let go!: () => void;
  const wait = new Promise<void>((r) => (go = r));
  const { w, s } = rig({ targetBytes: async () => (await wait, 30 * GB) });
  const first = s.tick();
  assert.equal(await s.tick(), undefined);
  go();
  await first;
  assert.equal(w.ended.length, 1);
});

test('w10337: on unless daemon.json says warn or off, and the start line says which', () => {
  assert.deepEqual([undefined, 'on', 'off', 'warn', true].map(slotGrowthStopMode), ['on', 'on', 'off', 'warn', 'warn']);
  assert.equal(FLAG_DEFAULTS.slotGrowthStopMode, JSON.stringify(slotGrowthStopMode(undefined)), 'the machine standard names the same default');
  assert.match(slotGrowthStopLine(undefined), /: on \(the default\)/);
  assert.match(slotGrowthStopLine('warn'), /: warn \(daemon\.json/);
  assert.match(slotGrowthStopLine('yes'), /: warn \(daemon\.json slotGrowthStopMode "yes" is not/);
});

test('w10337: endPid sends no signal to a pid that is another program by now', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const gone = new Promise((r) => child.once('exit', r));
  try {
    assert.equal(await endPid(child.pid!, undefined, async () => false), false);
    assert.equal(child.exitCode ?? child.signalCode, null);
    assert.equal(await endPid(child.pid!, undefined, async () => true), true);
  } finally {
    child.kill('SIGKILL');
    await gone;
  }
});
