import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import test from 'node:test';
import { runOffThread } from '../server/hostProbe.ts';
import { takeSpawnCounts, watchSpawns } from '../server/spawnCount.ts';
import { formatUsageSampleLine, sanitizeUsageSample } from '../shared/usageHistory.ts';
import { DaemonMeter } from './daemonMeter.ts';
import { collectUsageSample, parseWinUsageOut, winUsageScript } from './usageHistory.ts';

const T0 = Date.parse('2026-12-24T05:00:00Z');

function meter() {
  const s = { at: T0, cpuUs: 5e6, reads: 100, writes: 50, spawns: new Map<string, number>(), pause: { paused: false } as { paused: boolean; since?: string } };
  const m = new DaemonMeter({ now: () => s.at, cpuUs: () => s.cpuUs, io: () => ({ reads: s.reads, writes: s.writes }), spawns: () => s.spawns, pause: () => s.pause });
  return { s, m };
}

test('w9235: the meter gives the cost since the last sample, not since the start', () => {
  const { s, m } = meter();
  m.take(1000);
  Object.assign(s, { at: T0 + 600_000, cpuUs: 5e6 + 594e6, reads: 6100, writes: 650, spawns: new Map([['git', 3], ['powershell.exe', 60]]) });
  assert.deepEqual(m.take(1000 + 2500 * 600), {
    secs: 600, cpuPct: 99, readsPerSec: 10, writesPerSec: 1, otherPerSec: 2500, started: 63,
    top: [{ name: 'powershell.exe', count: 60 }, { name: 'git', count: 3 }],
  });
  Object.assign(s, { at: T0 + 1_200_000, cpuUs: 5e6 + 600e6, spawns: new Map() });
  assert.deepEqual(m.take(1000 + 2500 * 600 + 1200), { secs: 600, cpuPct: 1, readsPerSec: 0, writesPerSec: 0, otherPerSec: 2, started: 0 });
});

test('w9235: a window counts as paused throughout only when the pause began before it', () => {
  const { s, m } = meter();
  s.pause = { paused: true, since: new Date(T0 + 60_000).toISOString() };
  s.at = T0 + 600_000;
  assert.equal(m.take()?.paused, 'part');
  s.at = T0 + 1_200_000;
  assert.equal(m.take()?.paused, 'whole');
  s.pause = { paused: true };
  s.at = T0 + 1_800_000;
  assert.equal(m.take()?.paused, 'part');
  s.pause = { paused: false };
  s.at = T0 + 2_400_000;
  assert.equal(m.take()?.paused, undefined);
});

test('w9235: the daemon part survives the portal and shows in the usage line', async () => {
  const { s, m } = meter();
  Object.assign(s, { at: T0 + 600_000, cpuUs: 11e6, spawns: new Map([['powershell.exe', 2]]), pause: { paused: true, since: '2026-12-24T04:53:40Z' } });
  m.take(10);
  Object.assign(s, { at: T0 + 1_200_000, cpuUs: 17e6 });
  const sample = await collectUsageSample({
    platform: 'win32',
    getHostStats: async () => ({ hostname: 'h', platform: 'win32 10', cpuModel: 'x', cpuCount: 8, loadPct: 10, memTotalBytes: 1000, memFreeBytes: 500 }),
    probe: async () => parseWinUsageOut('self|1810\n'),
    getDaemon: (other) => m.take(other),
  });
  const kept = sanitizeUsageSample(JSON.parse(JSON.stringify(sample)));
  assert.deepEqual(kept?.daemon, sample?.daemon);
  assert.match(formatUsageSampleLine('lothlaptop', kept!), /daemon 1% of a core r=0\/s w=0\/s other=3\/s started 2 \(powershell\.exe 2\) in 600s, paused throughout/);
  assert.equal(sanitizeUsageSample({ ...sample, daemon: { secs: 'x' } })?.daemon, undefined);
});

test('w9235: programs started on the main thread and through the probe thread are counted by name', async () => {
  const stop = watchSpawns();
  try {
    takeSpawnCounts();
    await new Promise<void>((done) => execFile(process.execPath, ['-e', ''], () => done()));
    await runOffThread(process.execPath, ['-e', ''], 20_000);
    const name = process.execPath.split(/[\\/]/).pop()!.toLowerCase();
    assert.equal(takeSpawnCounts().get(name), 2);
    assert.equal(takeSpawnCounts().size, 0);
  } finally {
    stop();
  }
});

test('w9235: the Windows probe still fits a command line and gives this process\'s other I/O operations', () => {
  const script = winUsageScript('C:\\x\\logs\\usage-cpu-state.txt', process.pid);
  assert.ok(Buffer.from(script, 'utf16le').toString('base64').length < 32_000);
  assert.doesNotMatch(winUsageScript('x'), /self\|/);
  if (process.platform !== 'win32') return;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(winUsageScript(undefined, process.pid), 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60_000 });
  assert.ok((parseWinUsageOut(r.stdout).selfOtherOps ?? 0) > 0, r.stdout.slice(0, 500));
});

test('w9235: the main loop and what kept it busy survive the portal and show in the usage line', () => {
  const s = { at: T0 };
  const loop = { busyPct: 62.5, by: [{ name: 'walk (machine/slotCaches.ts:10)', pct: 40 }] };
  const m = new DaemonMeter({ now: () => s.at, cpuUs: () => 0, io: () => ({ reads: 0, writes: 0 }), spawns: () => new Map(), pause: () => ({ paused: false }), loop: () => loop });
  s.at = T0 + 600_000;
  const sample = sanitizeUsageSample({ at: new Date(s.at).toISOString(), cpuPct: 1, memTotalBytes: 2, memUsedBytes: 1, memFreeBytes: 1, daemon: m.take() });
  assert.deepEqual(sample?.daemon?.loop, loop);
  assert.match(formatUsageSampleLine('beast', sample!), /started 0, main loop 62\.5% busy \(walk \(machine\/slotCaches\.ts:10\) 40%\) in 600s/);
});
