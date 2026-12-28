import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector';
import { blockPath, LoopTally, PROFILE_LONG_STALL_MS, SAMPLE_GAP_MS, stallProfileAllowed, StallProfiler, summarizeProfile, type CpuProfile } from './stallProfile.ts';

function busyLoopForStallTest(ms: number) {
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(x + 1);
  return x;
}

test('w2026: a stall profile names the function that held the loop, by own time and among the portal functions', async () => {
  const s = new Session();
  s.connect();
  const post = <T>(m: string, p?: object) => new Promise<T>((ok, no) => s.post(m, p ?? {}, (e, r) => (e ? no(e) : ok(r as T))));
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: 1000 });
  await post('Profiler.start');
  busyLoopForStallTest(400);
  const { profile } = await post<{ profile: CpuProfile }>('Profiler.stop');
  s.disconnect();
  const sum = summarizeProfile(profile);
  assert.ok(sum.totalMs >= 200, `CPU time ${sum.totalMs} ms`);
  const mine = sum.under.find((x) => x.fn.startsWith('busyLoopForStallTest (server/stallProfile.test.ts:'));
  assert.ok(mine && mine.ms >= 200, JSON.stringify(sum));
});

test('w2044: a block\'s own line counts only the samples taken in it, not the rest of the minute', () => {
  const frame = (functionName: string, lineNumber: number) => ({ functionName, url: 'file:///srv/fff/server/agents.ts', lineNumber, columnNumber: 0 });
  // A state save at 1-3 ms, then placement at 4-9 ms: one sample a millisecond (timeDeltas are microseconds).
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: 0, columnNumber: 0 }, children: [2, 3] },
      { id: 2, callFrame: frame('save', 10) },
      { id: 3, callFrame: frame('places', 20) },
    ],
    startTime: 0,
    endTime: 10_000,
    samples: [2, 2, 2, 3, 3, 3, 3, 3, 3],
    timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
  };
  const block = summarizeProfile(profile, 6, [[3.5, 10]]);
  assert.deepEqual(block.under.map((x) => x.fn), ['places (server/agents.ts:21)']);
  const minute = summarizeProfile(profile);
  assert.equal(block.totalMs, minute.totalMs - 3, 'the save\'s three samples are left out');
  assert.deepEqual(minute.under.map((x) => x.fn).sort(), ['places (server/agents.ts:21)', 'save (server/agents.ts:11)']);
});

test('w11141: a block\'s calls name who called what, split where two callers share the time, small ones left out', () => {
  const node = (id: number, functionName: string, lineNumber: number, children: number[] = [], url = 'file:///srv/fff/server/agents.ts') => ({ id, callFrame: { functionName, url, lineNumber, columnNumber: 0 }, children });
  const profile: CpuProfile = {
    nodes: [
      node(1, '(root)', 0, [2, 9], ''),
      node(2, 'step', 9, [3, 5, 7]),
      node(3, 'fullFor', 19, [4]),
      node(4, 'places', 29, [8]),
      node(5, 'deliver', 39, [6]),
      node(6, 'places', 29),
      node(7, 'rare', 49),
      node(8, 'places', 29), // places called itself
      node(9, 'before', 59),
    ],
    startTime: 0,
    endTime: 40_000,
    // 5 ms of another call before the block, then 20 ms of it: 12 under fullFor, 7 under deliver, 1 of a rare call.
    samples: [...Array(5).fill(9), ...Array(6).fill(4), ...Array(6).fill(8), ...Array(7).fill(6), 7],
    timeDeltas: Array(26).fill(1000),
  };
  assert.equal(blockPath(profile, [5.5, 40]).replace(/ \d\.\d/g, ''), 'step agents.ts:10 > [fullFor agents.ts:20 > places agents.ts:30 | deliver agents.ts:40 > places agents.ts:30]');
  assert.equal(blockPath(profile, [100, 200]), '', 'no sample of ours in the span');
});

test('w6382: a slow state build gets a line of its own from its samples, with no stall in the window', () => {
  const frame = (functionName: string, lineNumber: number) => ({ functionName, url: 'file:///srv/fff/server/agents.ts', lineNumber, columnNumber: 0 });
  // Placement at 0-4 ms of the window, then the build's accounts at 5-9 ms (one sample a millisecond).
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: 0, columnNumber: 0 }, children: [2, 3] },
      { id: 2, callFrame: frame('places', 20) },
      { id: 3, callFrame: frame('accountsNow', 30) },
    ],
    startTime: 0,
    endTime: 10_000,
    samples: [2, 2, 2, 2, 3, 3, 3, 3, 3],
    timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
  };
  const lines: string[] = [];
  const p = new StallProfiler({ dataDir: '.', worstLagSince: () => 0, log: (l) => lines.push(l) });
  const from = Date.parse('2026-11-27T12:00:00Z');
  p.logSpans(profile, from, [{ what: 'state build', end: from + 10, ms: 5.5 }]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^stall profile: state build of 6 ms ending 2026-11-27T12:00:00\.010Z\. Own time: accountsNow \(server\/agents\.ts:31\) \d+ ms\. In the portal's functions: accountsNow/);
  assert.doesNotMatch(lines[0], /places/);
  // A span under PROFILE_SLOW_SPAN_MS, or one noted while the profiler is off, is not kept.
  p.noteSpan('state build', 10_000);
  assert.equal((p as unknown as { spans: unknown[] }).spans.length, 0);
});

// Its own functions: one an earlier test ran under another session's profiler is named by its caller here (measured).
function firstWindowBusyLoop(ms: number) {
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(x + 1);
  return x;
}

function secondWindowBusyLoop(ms: number) {
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(x + 2);
  return x;
}

test('w6416: windows overlap, so a roll starts the next profile warm, and each window still names its own block', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-w6416-'));
  const lines: string[] = [];
  let block: [number, number] = [0, 0];
  const p = new StallProfiler({ dataDir: dir, worstLagSince: () => block[1], blocksSince: () => [block], log: (l) => lines.push(l), platform: 'linux' }).start();
  try {
    assert.equal(p.overlap, true, 'this Node gives console profiles back to the session');
    const t0 = Date.now();
    firstWindowBusyLoop(400);
    block = [Date.now(), Date.now() - t0 + 1000];
    p.roll();
    assert.ok(p.lastRoll && p.lastRoll.nodes > 1 && p.lastRoll.samples > 0, JSON.stringify(p.lastRoll));
    const first = lines.find((l) => l.startsWith('stall profile: block of'));
    assert.match(first ?? '', /firstWindowBusyLoop \(server\/stallProfile\.test\.ts:\d+\)/, lines.join('\n'));
    // The next window is its own: its block names the second function, not the first window's.
    lines.length = 0;
    const t1 = Date.now();
    secondWindowBusyLoop(400);
    block = [Date.now(), Date.now() - t1 + 1000];
    p.roll();
    const second = lines.find((l) => l.startsWith('stall profile: block of'));
    assert.match(second ?? '', /secondWindowBusyLoop/, lines.join('\n'));
    assert.doesNotMatch(second ?? '', /firstWindowBusyLoop/);
  } finally {
    p.stop();
    await new Promise((ok) => setTimeout(ok, 100));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w9235: the loop tally gives each busy sample to our nearest function and starts afresh after a take', () => {
  const frame = (functionName: string, url = '') => ({ functionName, url, lineNumber: 9, columnNumber: 0 });
  const p: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2, 3, 6] },
      { id: 2, callFrame: frame('(idle)') },
      { id: 3, callFrame: frame('loopRun', 'file:///app/server/loopWatch.ts'), children: [4] },
      { id: 4, callFrame: frame('walk', 'file:///app/machine/slotCaches.ts'), children: [5] },
      { id: 5, callFrame: frame('statSync', 'node:fs') },
      { id: 6, callFrame: frame('(garbage collector)') },
    ],
    startTime: 0,
    endTime: 10_000,
    samples: [2, 2, 2, 2, 5, 5, 5, 4, 6, 3],
    timeDeltas: Array(10).fill(1000),
  };
  p.timeDeltas!.push(1000);
  const t = new LoopTally();
  assert.equal(t.take(), undefined);
  t.add(p);
  t.add(p);
  assert.deepEqual(t.take(), {
    busyPct: 60,
    by: [{ name: 'walk (machine/slotCaches.ts:10)', pct: 40 }, { name: '(garbage collector)', pct: 10 }, { name: 'loopRun (server/loopWatch.ts:10)', pct: 10 }],
  });
  assert.equal(t.take(), undefined);
});

test('w9235: the profiler hands over a window without a stall', async () => {
  const t = new LoopTally();
  const lines: string[] = [];
  const s = new StallProfiler({ dataDir: '/nonexistent', worstLagSince: () => 0, log: (l) => lines.push(l), onWindow: (p) => t.add(p), platform: 'linux' }).start();
  try {
    busyLoopForStallTest(300);
    s.roll();
    await new Promise((ok) => setTimeout(ok, 50));
  } finally {
    s.stop();
  }
  const got = t.take();
  assert.ok(got && got.by.some((b) => b.name.includes('(server/stallProfile.test.ts:') && b.pct > 30), JSON.stringify({ got, lines }));
});

test('w11383: a large gap between samples is reported as a gap instead of being charged to the last sampled function', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const frame = (functionName: string, url: string, lineNumber: number) => ({ functionName, url, lineNumber, columnNumber: 0 });
  // Reproduce the 08:20Z pattern: reclaimPass sampled at 5.90 s, followed by a 34.5 s gap (34_500_000 us),
  // then 60 normal 10 ms samples of fsync/releaseSteps (0.6 s) before the block ends at 40.96 s.
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame('(root)', '', 0), children: [2, 3] },
      { id: 2, callFrame: frame('reclaimPass', 'file:///srv/fff/server/placeAgain.ts', 1236) },
      { id: 3, callFrame: frame('releaseSteps', 'file:///srv/fff/server/placeAgain.ts', 1058), children: [4] },
      { id: 4, callFrame: frame('fsync', 'node:fs', 10) },
    ],
    startTime: 0,
    endTime: 35_150_000,
    samples: [2, ...Array(50).fill(4), ...Array(10).fill(3)],
    timeDeltas: [50_000, 34_500_000, ...Array(59).fill(10_000)],
  };
  // Sample 0 (reclaimPass) is at 50 ms, followed by a 34,500 ms gap to 34,550 ms, then 600 ms of fsync/releaseSteps.
  // Block is [100, 35_000] (34.9 s): sample 0 was slightly BEFORE block start (50 < 100), yet the gap overlaps by 34.45 s.
  const minute = summarizeProfile(profile);
  assert.ok(minute.gapMs >= 34_500 && minute.maxGapMs >= 34_500, JSON.stringify(minute));
  assert.equal(minute.maxGapAfter, 'reclaimPass (server/placeAgain.ts:1237)');
  const reclaimMinute = minute.self.find((x) => x.fn.includes('reclaimPass'));
  assert.ok(!reclaimMinute || reclaimMinute.ms <= SAMPLE_GAP_MS, `reclaimPass must not be charged the gap: ${JSON.stringify(minute)}`);
  assert.ok(minute.totalMs < 1000, `CPU total must exclude the unsampled gap: ${minute.totalMs}`);

  const block = summarizeProfile(profile, 4, [[100, 35_000]]);
  assert.equal(block.maxGapMs, 34_450);
  assert.equal(block.maxGapAfter, 'reclaimPass (server/placeAgain.ts:1237)');
  assert.ok(block.totalMs >= 400 && block.totalMs <= 700, `only genuine post-gap samples counted: ${block.totalMs}`);

  // Even when the pre-gap sample is inside the span, blockPath does not charge 34.5 s to reclaimPass.
  const pathStr = blockPath(profile, [0, 35_000]);
  assert.doesNotMatch(pathStr, /reclaimPass.*34\./);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-w11383-gap-'));
  try {
    const lines: string[] = [];
    const from = Date.parse('2026-12-25T08:20:07.411Z');
    const p = new StallProfiler({ dataDir: dir, worstLagSince: () => 34_900, log: (l) => lines.push(l) });
    await p.keep(profile, 34_900, from, [[from + 35_000, 34_900]]);
    const minuteLine = lines.find((l) => l.startsWith('stall profile: the loop stalled'));
    const blockLine = lines.find((l) => l.startsWith('stall profile: block of'));
    assert.match(minuteLine ?? '', /unsampled gap 34\.5 s \(max 34\.5 s after reclaimPass \(server\/placeAgain\.ts:1237\)\)/, lines.join('\n'));
    assert.match(blockLine ?? '', /was mostly one 34\.5 s gap between profiler samples \(last sampled: reclaimPass \(server\/placeAgain\.ts:1237\)\); not charged to a function/, lines.join('\n'));
    assert.doesNotMatch(blockLine ?? '', /reclaimPass \(server\/placeAgain\.ts:1237\) 34\./, lines.join('\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11383: a stall profile of 10 s or more is kept apart from the last-6 rotation', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-w11383-keep-'));
  const profile: CpuProfile = {
    nodes: [{ id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: 0, columnNumber: 0 } }],
    startTime: 0,
    endTime: 1000,
    samples: [1],
    timeDeltas: [1000],
  };
  try {
    const p = new StallProfiler({ dataDir: dir, worstLagSince: () => 0, log: () => undefined });
    const base = Date.parse('2026-12-25T08:20:00Z');
    await p.keep(profile, PROFILE_LONG_STALL_MS, base, []);
    for (let i = 1; i <= 8; i++) {
      await p.keep(profile, 1500, base + i * 60_000, []);
    }
    const files = fs.readdirSync(path.join(dir, 'profiles')).sort();
    const longFiles = files.filter((f) => f.startsWith('long-stall-'));
    const normalFiles = files.filter((f) => f.startsWith('stall-'));
    assert.equal(longFiles.length, 1, `long stall must survive normal rotation: ${JSON.stringify(files)}`);
    assert.equal(normalFiles.length, 6, `normal stalls still cap at 6: ${JSON.stringify(files)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11799: on a Mac the profiler never samples: its signals make macOS lose the lock every starting thread takes', () => {
  assert.equal(stallProfileAllowed('darwin', undefined), false);
  assert.equal(stallProfileAllowed('darwin', 'on'), true, 'only when asked for by name');
  assert.equal(stallProfileAllowed('linux', undefined), true);
  assert.equal(stallProfileAllowed('win32', undefined), true);
  const lines: string[] = [];
  const p = new StallProfiler({ dataDir: '.', worstLagSince: () => 0, log: (l) => lines.push(l), platform: 'darwin' }).start();
  try {
    assert.equal((p as unknown as { session?: unknown }).session, undefined, 'no profiler session was opened');
    assert.deepEqual(lines.map((l) => l.split(',')[0]), ['stall profile: off on macOS']);
    p.roll(); // nothing to end
  } finally {
    p.stop();
  }
});
