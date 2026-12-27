import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LOOP_BEAT_MS,
  LOOP_DIAG_MS,
  LOOP_SUMMARY_MS,
  LoopWatch,
  PageBeat,
  beatWasLate,
  formatBlockResources,
  formatTopDiskIo,
  linkBeat,
  loopLabel,
  loopRun,
  parseProcIo,
  parsePsi,
  readLinuxPsi,
  type BlockResourceSnapshot,
  type ProcIoSnapshot,
} from './loopWatch.ts';

test('w1377: beatWasLate tells a timer the event loop held up from one on time', () => {
  assert.equal(beatWasLate(20_000, 0, 20_000), false, 'on time');
  assert.equal(beatWasLate(29_000, 0, 20_000), false, 'within the slack');
  assert.equal(beatWasLate(70_000, 0, 20_000), true, 'the 2026-10-15 case: a 50 s block');
});

test('w1377: the loop watch logs a stall once, with its length, and /api/health reads the last minute\'s worst lag', () => {
  let t = 0;
  const lines: string[] = [];
  const w = new LoopWatch({ now: () => t, log: (l) => lines.push(l), sampleResources: null });
  const beat = (ms: number) => {
    t += ms;
    w.beat();
  };
  for (let i = 0; i < 5; i++) beat(LOOP_BEAT_MS);
  assert.equal(w.lagMs(), 0);
  assert.deepEqual(lines, []);
  beat(LOOP_BEAT_MS + 48_000);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^event loop: blocked for 48\.0 s/);
  assert.equal(w.lagMs(), 48_000);
  // Another stall within 10 s of the line waits for the next line, which carries the longest one.
  beat(LOOP_BEAT_MS + 3000);
  assert.equal(lines.length, 1);
  for (let i = 0; i < 10; i++) beat(LOOP_BEAT_MS);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^event loop: blocked for 3\.0 s/);
  // A minute later the lag is gone from the health answer.
  for (let i = 0; i < 61; i++) beat(LOOP_BEAT_MS);
  assert.equal(w.lagMs(), 0);
  assert.equal(lines.length, 2, 'nothing more to say');
});

test('w2044: a block of 1 s is logged, and every 10 minutes a line says the worst block, stall or not', () => {
  let t = 0;
  const lines: string[] = [];
  const w = new LoopWatch({ now: () => t, log: (l) => lines.push(l), sampleResources: null });
  const beat = (ms: number) => {
    t += ms;
    w.beat();
  };
  beat(LOOP_BEAT_MS + 400);
  for (let i = 0; i < 20; i++) beat(LOOP_BEAT_MS);
  assert.deepEqual(lines, [], 'a 0.4 s block is under the target');
  beat(LOOP_BEAT_MS + 1200);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^event loop: blocked for 1\.2 s/);
  while (t < LOOP_SUMMARY_MS) beat(LOOP_BEAT_MS);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^event loop: worst block 1\.2 s in the last 10 min; 1 of 1 s or more$/);
  // The next ten minutes start over: a quiet stretch says so.
  const next = t + LOOP_SUMMARY_MS;
  while (t < next) beat(LOOP_BEAT_MS);
  assert.equal(lines.length, 3);
  assert.match(lines[2], /^event loop: worst block 0\.0 s in the last 10 min; 0 of 1 s or more$/);
});

test('w3855: the start before the portal listens gets its own line, not "blocked"; a block after it still does', () => {
  let t = 100_000;
  const lines: string[] = [];
  const w = new LoopWatch({ now: () => t, log: (l) => lines.push(l), sampleResources: null });
  // the module's one synchronous run: 1.6 s from the watch to listening (37afae31's start, 2026-11-09 15:10:59)
  t += 1600;
  w.started();
  assert.deepEqual(lines, ['startup: 1.6 s from the loop watch to listening (w3855)']);
  t += LOOP_BEAT_MS;
  w.beat();
  assert.equal(w.lagMs(), 0, 'the start is not a lag of the running portal');
  t += LOOP_BEAT_MS + 1200;
  w.beat();
  assert.match(lines[1], /^event loop: blocked for 1\.2 s/);
});

test('w4926: the daemon judges the portal only on a beat that came on time, so its own stall is not the portal\'s silence', () => {
  // BEAST 2026-11-20 05:25Z: a daemon blocked 50 s runs its 20 s beat late, before the pong it holds unread.
  assert.equal(linkBeat(70_000, 20_000, 15_000, 20_000, 45_000), 'late', 'a 50 s gap since the last beat: no drop');
  assert.equal(linkBeat(90_000, 70_000, 89_000, 20_000, 45_000), 'ping', 'the pong read after the block keeps the link');
  assert.equal(linkBeat(90_000, 70_000, 40_000, 20_000, 45_000), 'dead', 'an on-time beat with 50 s of silence drops it');
  assert.equal(linkBeat(90_000, 0, 40_000, 20_000, 45_000), 'dead', 'the first beat has no last beat to be late after');
  assert.equal(linkBeat(40_000, 20_000, 39_000, 20_000, 45_000), 'ping');
});

test('w4926: the daemon\'s loop watch names the daemon and logs only blocks of its own threshold', () => {
  let t = 0;
  const lines: string[] = [];
  const w = new LoopWatch({ now: () => t, log: (l) => lines.push(l), who: 'the daemon', stallLogMs: 5000, sampleResources: null });
  t += LOOP_BEAT_MS + 3000;
  w.beat();
  assert.deepEqual(lines, [], 'a 3 s block is under the 5 s line');
  t += LOOP_BEAT_MS + 50_000;
  w.beat();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^event loop: blocked for 50\.0 s .*: the daemon answered nothing meanwhile$/);
});

test('w5973: the stall line names the labelled run that held the loop longest, else the last one that ran', () => {
  let t = 0;
  let clock = 0;
  const lines: string[] = [];
  const w = new LoopWatch({ now: () => t, log: (l) => lines.push(l), who: 'the daemon', stallLogMs: 5000, sampleResources: null });
  // A quick timer, then the 30 s gh fetch, then another quick one: the line names the long one, with its own time.
  loopRun('timer pool.tick', () => (clock += 20), () => clock);
  loopRun('link bench_ticket', () => (clock += 30_000), () => clock);
  loopRun('timer slotTick', () => (clock += 5), () => clock);
  t += LOOP_BEAT_MS + 30_100;
  w.beat();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^event loop: blocked for 30\.1 s .*: the daemon answered nothing meanwhile; longest labelled run: link bench_ticket 30\.0 s$/);
  // A block no labelled run accounts for (time after an await): the line names what ran last.
  loopLabel('timer reaper.tick', () => undefined)();
  for (let i = 0; i < 11; i++) {
    t += LOOP_BEAT_MS;
    w.beat();
  }
  t += LOOP_BEAT_MS + 8000;
  w.beat();
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^event loop: blocked for 8\.0 s .*; last ran: timer reaper\.tick$/);
  // The record is per beat: a long run before an on-time beat is not blamed for a later block.
  loopRun('timer long', () => (clock += 9000), () => clock);
  t += LOOP_BEAT_MS;
  w.beat();
  for (let i = 0; i < 11; i++) {
    t += LOOP_BEAT_MS;
    w.beat();
  }
  t += LOOP_BEAT_MS + 6000;
  w.beat();
  assert.match(lines[2], /; last ran: timer long$/);
});

test('w10772: a ping round after a freeze drops no page; a page still silent on the next one is dropped', () => {
  const b = new PageBeat<{ id: string }>(15_000, 0);
  const [ok, dead, fresh] = [{ id: 'ok' }, { id: 'dead' }, { id: 'fresh' }];
  const sockets = new Set([ok, dead, fresh]);
  const round = (now: number) => {
    const said: string[] = [];
    const late = b.beat(sockets, { ping: (c, sent) => (said.push(`ping ${c.id}`), sent()), drop: (c) => (sockets.delete(c), said.push(`drop ${c.id}`)), spared: (c) => c === fresh }, now);
    return [late, ...said];
  };
  b.heard(ok);
  b.heard(dead);
  assert.deepEqual(round(15_000), [false, 'ping ok', 'ping dead', 'ping fresh']);
  // A 25.9 s freeze, as on 2026-12-23: the round runs before the answers that came meanwhile are read.
  assert.deepEqual(round(41_000), [true, 'ping ok', 'ping dead', 'ping fresh']);
  b.heard(ok);
  assert.deepEqual(round(56_000), [false, 'ping ok', 'ping dead', 'ping fresh'], 'silent once: one busy interval can lose an answer');
  b.heard(ok);
  assert.deepEqual(round(71_100), [false, 'ping ok', 'drop dead', 'ping fresh'], 'silent twice in a row: dropped');
  assert.deepEqual(round(86_100), [false, 'ping ok', 'ping fresh']);
  b.heard(ok);
  assert.deepEqual(round(101_100), [false, 'ping ok', 'ping fresh']);
  assert.deepEqual(round(116_100), [false, 'ping ok', 'ping fresh'], 'an answer in between starts the count again');
});

test('w10772: a page whose ping never left the portal is not dropped for its silence, and a dead one still goes', () => {
  const b = new PageBeat<{ id: string }>(15_000, 0);
  const page = { id: 'page' };
  const sockets = new Set([page]);
  let now = 0;
  let queued: (() => void)[] = [];
  let dropped = 0;
  const round = () => b.beat(sockets, { ping: (_c, sent) => queued.push(sent), drop: (c) => (sockets.delete(c), dropped++), spared: () => false }, (now += 15_000));
  b.heard(page);
  round(); // judged: it answered; its ping now waits behind a message being compressed
  round();
  round();
  assert.equal(dropped, 0, 'silent for two rounds, but it was never asked');
  assert.equal(b.waiting(sockets), 1);
  for (const sent of queued) sent();
  queued = [];
  assert.equal(b.waiting(sockets), 0);
  b.heard(page);
  // From here nothing is ever written out: the connection is dead and its buffer full.
  let rounds = 0;
  while (!dropped && rounds < 20) round(), rounds++;
  assert.equal(dropped, 1);
  assert.ok(rounds >= 5 && rounds <= 8, `dropped after ${rounds} rounds`);
});

test('w11383: parsePsi and readLinuxPsi read cumulative microsecond pressure totals', () => {
  assert.deepEqual(
    parsePsi('some avg10=0.10 avg60=0.05 avg300=0.01 total=123456\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=7890\n'),
    { someUs: 123456, fullUs: 7890 },
  );
  assert.deepEqual(parsePsi('some avg10=1.00 avg60=0.50 avg300=0.20 total=50000\n'), { someUs: 50000 });
  assert.equal(parsePsi('not psi text'), undefined);

  const files: Record<string, string> = {
    '/proc/pressure/cpu': 'some avg10=0.00 avg60=0.00 avg300=0.00 total=100000\n',
    '/proc/pressure/memory': 'some avg10=0.00 avg60=0.00 avg300=0.00 total=200000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=50000\n',
  };
  const psi = readLinuxPsi((p) => {
    if (!(p in files)) throw new Error('ENOENT');
    return files[p];
  });
  assert.deepEqual(psi, {
    cpu: { someUs: 100000 },
    memory: { someUs: 200000, fullUs: 50000 },
  });
});

test('w11383: a block of 5 s or more logs process CPU, major faults, context switches and host PSI deltas over the block', () => {
  let t = 0;
  const lines: string[] = [];
  const snaps: BlockResourceSnapshot[] = [
    // Initial snapshot at construction
    { userCpuUs: 1_000_000, sysCpuUs: 500_000, majorFaults: 2, voluntaryCtx: 100, involuntaryCtx: 20, psi: { cpu: { someUs: 10_000 }, memory: { someUs: 20_000, fullUs: 5_000 }, io: { someUs: 30_000, fullUs: 10_000 } } },
    // Normal beat (no block)
    { userCpuUs: 1_200_000, sysCpuUs: 600_000, majorFaults: 2, voluntaryCtx: 110, involuntaryCtx: 25, psi: { cpu: { someUs: 15_000 }, memory: { someUs: 20_000, fullUs: 5_000 }, io: { someUs: 30_000, fullUs: 10_000 } } },
    // Short 3 s block (< LOOP_DIAG_MS): no resource line
    { userCpuUs: 2_000_000, sysCpuUs: 700_000, majorFaults: 3, voluntaryCtx: 120, involuntaryCtx: 30, psi: { cpu: { someUs: 20_000 }, memory: { someUs: 25_000, fullUs: 5_000 }, io: { someUs: 35_000, fullUs: 10_000 } } },
    // Long 34.9 s block (>= LOOP_DIAG_MS): diffed against the preceding beat only
    { userCpuUs: 3_250_000, sysCpuUs: 34_100_000, majorFaults: 15, voluntaryCtx: 165, involuntaryCtx: 210, psi: { cpu: { someUs: 140_000 }, memory: { someUs: 525_000, fullUs: 205_000 }, io: { someUs: 65_000, fullUs: 20_000 } } },
  ];
  let idx = 0;
  const w = new LoopWatch({ now: () => t, log: (l) => lines.push(l), sampleResources: () => snaps[Math.min(idx++, snaps.length - 1)], sampleProcIo: null });
  t += LOOP_BEAT_MS;
  w.beat();
  t += LOOP_BEAT_MS + (LOOP_DIAG_MS - 2000);
  w.beat();
  assert.equal(lines.filter((l) => l.startsWith('event loop: resources')).length, 0, 'blocks under 5 s do not log OS resources');

  t += LOOP_BEAT_MS + 34_900;
  w.beat();
  const diag = lines.find((l) => l.startsWith('event loop: resources'));
  assert.equal(
    diag,
    'event loop: resources over 34.9 s block: user 1.25 s, sys 33.40 s, majflt 12, ctx 45 vol/180 invol; PSI cpu some 120 ms, memory some 500 ms/full 200 ms, io some 30 ms/full 10 ms',
  );
  // Also works cleanly without PSI (e.g. macOS/Windows).
  const noPsi = formatBlockResources(
    6000,
    { userCpuUs: 100_000, sysCpuUs: 200_000, majorFaults: 0, voluntaryCtx: 10, involuntaryCtx: 5 },
    { userCpuUs: 600_000, sysCpuUs: 500_000, majorFaults: 4, voluntaryCtx: 20, involuntaryCtx: 8 },
  );
  assert.equal(noPsi, 'event loop: resources over 6.0 s block: user 0.50 s, sys 0.30 s, majflt 4, ctx 10 vol/3 invol');
});

test('w11383: parseProcIo, formatTopDiskIo, and >=5s block line name top disk I/O processes', () => {
  assert.deepEqual(
    parseProcIo('rchar: 999999\nwchar: 888888\nread_bytes: 524288000\nwrite_bytes: 12582912\ncancelled_write_bytes: 0\n'),
    { readBytes: 524288000, writeBytes: 12582912 },
  );
  assert.equal(parseProcIo('not io text'), undefined);

  const before: ProcIoSnapshot = {
    at: 1000,
    unreadable: 40,
    procs: new Map([
      [100, { pid: 100, comm: 'node-portal', readBytes: 10 * 1048576, writeBytes: 1 * 1048576 }],
      [200, { pid: 200, comm: 'idle-proc', readBytes: 500, writeBytes: 500 }],
      [300, { pid: 300, comm: 'old-cmd', readBytes: 50 * 1048576, writeBytes: 0 }],
    ]),
  };
  const after: ProcIoSnapshot = {
    at: 13_400,
    unreadable: 42,
    procs: new Map([
      [100, { pid: 100, comm: 'node-portal', readBytes: 533 * 1048576, writeBytes: 2.5 * 1048576 }],
      [200, { pid: 200, comm: 'idle-proc', readBytes: 500, writeBytes: 500 }],
      // PID 300 reused by a different command: count its full bytes, not a negative delta against old-cmd
      [300, { pid: 300, comm: 'git', readBytes: 40 * 1048576, writeBytes: 0 }],
      // Newly spawned process
      [400, { pid: 400, comm: 'tar', readBytes: 0, writeBytes: 512 * 1024 }],
      [500, { pid: 500, comm: 'tiny', readBytes: 64, writeBytes: 0 }],
    ]),
  };
  assert.equal(
    formatTopDiskIo(before, after, 3),
    '; disk I/O (12.4 s): node-portal(100) R 523.0 MB/W 1.5 MB, git(300) R 40.0 MB/W 0 B, tar(400) R 0 B/W 512 KB (+42 unreadable)',
  );
  assert.equal(
    formatTopDiskIo(before, { at: 6000, unreadable: 15, procs: new Map([[200, { pid: 200, comm: 'idle-proc', readBytes: 500, writeBytes: 500 }]]) }),
    '; disk I/O (5.0 s): none (+15 unreadable)',
  );

  // Wired through LoopWatch on a >= 5 s block
  let t = 1000;
  const lines: string[] = [];
  const resSnaps: BlockResourceSnapshot[] = [
    { userCpuUs: 0, sysCpuUs: 0, majorFaults: 0, voluntaryCtx: 0, involuntaryCtx: 0 },
    { userCpuUs: 100_000, sysCpuUs: 500_000, majorFaults: 0, voluntaryCtx: 5, involuntaryCtx: 2 },
  ];
  const ioSnaps: ProcIoSnapshot[] = [before, after];
  let rIdx = 0;
  let ioIdx = 0;
  const w = new LoopWatch({
    now: () => t,
    log: (l) => lines.push(l),
    sampleResources: () => resSnaps[Math.min(rIdx++, resSnaps.length - 1)],
    sampleProcIo: () => ioSnaps[Math.min(ioIdx++, ioSnaps.length - 1)],
  });
  t += LOOP_BEAT_MS + 10_000;
  w.beat();
  const diag = lines.find((l) => l.startsWith('event loop: resources'));
  assert.ok(diag?.includes('; disk I/O (12.4 s): node-portal(100) R 523.0 MB/W 1.5 MB, git(300) R 40.0 MB/W 0 B, tar(400) R 0 B/W 512 KB (+42 unreadable)'), diag ?? 'missing resource line');
});
