import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatUsageSampleLine, sanitizeUsageSample, type UsageSample } from '../shared/usageHistory.ts';
import { appendUsageSample, readUsageHistory } from './usageHistoryStore.ts';
import { readPortalLogs, type PortalLogsDeps } from './portalLogs.ts';

const tmp = (n: string) => fs.mkdtempSync(path.join(os.tmpdir(), `w9691-srv-${n}-`));

const sampleAt = (iso: string, overrides: Partial<UsageSample> = {}): UsageSample => ({
  at: iso,
  cpuPct: 42,
  memTotalBytes: 128 * 2 ** 30,
  memUsedBytes: 64 * 2 ** 30,
  memFreeBytes: 64 * 2 ** 30,
  gpu: { name: 'RTX 4090', utilPct: 15, memUsedMiB: 2048, memTotalMiB: 24576 },
  disks: [{ drive: 'F:', totalBytes: 2000 * 2 ** 30, freeBytes: 500 * 2 ** 30, busyPct: 25, readBps: 10 * 2 ** 20, writeBps: 5 * 2 ** 20 }],
  runners: [{ name: 'ffu-beast-2', pid: 4200, jobId: '123456789', jobName: 'gate (windows)' }],
  agents: { active: 3, midTurn: 2 },
  unity: { used: 1, limit: 4, interactive: 1, batch: 0, starting: 0, outside: 0, players: 0 },
  visibleTerminals: 1,
  topCpu: [{ pid: 8001, name: 'rustc.exe', cpuPct: 180.5, rssMiB: 1500, cmd: 'rustc.exe --crate-name ffu' }],
  topRam: [{ pid: 8002, name: 'Unity.exe', cpuPct: 12, rssMiB: 6000, cmd: 'Unity.exe -batchmode' }],
  ...overrides,
});

test('w9691: sanitizeUsageSample rejects malformed input and clamps bounds', () => {
  assert.equal(sanitizeUsageSample(null), undefined);
  assert.equal(sanitizeUsageSample({ at: 'not-a-date', cpuPct: 10, memTotalBytes: 1, memUsedBytes: 1, memFreeBytes: 0 }), undefined);
  const s = sanitizeUsageSample({
    at: '2026-12-18T01:00:00Z',
    cpuPct: 55.4,
    memTotalBytes: 1000,
    memUsedBytes: 400,
    memFreeBytes: 600,
    topCpu: Array.from({ length: 10 }, (_, i) => ({ pid: i + 1, name: 'p', cpuPct: 10, rssMiB: 10, cmd: 'a'.repeat(300) })),
  });
  assert.ok(s);
  assert.equal(s.cpuPct, 55);
  assert.equal(s.topCpu?.length, 5);
  assert.equal(s.topCpu?.[0].cmd.length, 120);
});

test('w9691: formatUsageSampleLine includes CPU, RAM, GPU, disk, thermal, terminals, agents, unity, CI runner job, and top procs', () => {
  const line = formatUsageSampleLine('beast', sampleAt('2026-12-18T01:00:00Z', { thermal: [{ zone: 'THRM', tempC: 74.5, passivePct: 90, throttle: 1 }] }));
  assert.match(line, /^2026-12-18T01:00:00Z beast: CPU 42%; RAM 64\.0G\/128\.0G/);
  assert.match(line, /GPU 15% 2048\/24576MiB/);
  assert.match(line, /disk F:\[500G free, 25% r=10\.0M\/s w=5\.0M\/s\]/);
  assert.match(line, /therm THRM:74\.5C,passive=90%,thr=1/);
  assert.match(line, /terms wt=1/);
  assert.match(line, /agents 2\/3/);
  assert.match(line, /unity 1\/4/);
  assert.match(line, /ci ffu-beast-2#123456789\(gate \(windows\)\)/);
  assert.match(line, /topCpu\[rustc\.exe\(8001\) 180\.5%\]/);
  assert.match(line, /topRam\[Unity\.exe\(8002\) 6000M\]/);
});

test('w9691: portal_logs usage_history filters by machine, since/until window, and grep', async () => {
  const dataDir = tmp('portal');
  try {
    const now = Date.parse('2026-12-18T03:00:00Z');
    const beastDir = path.join(dataDir, 'usage-history', 'beast');
    const lapDir = path.join(dataDir, 'usage-history', 'lothlaptop');

    appendUsageSample(beastDir, sampleAt('2026-12-18T01:00:00Z', { cpuPct: 30 }), { nowMs: now });
    appendUsageSample(beastDir, sampleAt('2026-12-18T01:10:00Z', { cpuPct: 95 }), { nowMs: now });
    appendUsageSample(beastDir, sampleAt('2026-12-18T02:00:00Z', { cpuPct: 20 }), { nowMs: now });
    appendUsageSample(lapDir, sampleAt('2026-12-18T01:10:00Z', { cpuPct: 80, visibleTerminals: 0 }), { nowMs: now });

    const deps: PortalLogsDeps = {
      dataDir,
      journal: async () => ({ lines: [] }),
      machine: (id) => (['beast', 'lothlaptop'].includes(id.toLowerCase()) ? { id: id.toLowerCase(), local: false } : undefined),
      machineIds: () => ['beast', 'lothlaptop'],
      now: () => now,
    };

    // Single machine + time window
    const out = await readPortalLogs(deps, {
      source: 'usage_history',
      machine: 'beast',
      since: '2026-12-18T01:05:00Z',
      until: '2026-12-18T01:30:00Z',
    });
    assert.match(out, /2026-12-18T01:10:00Z beast: CPU 95%/);
    assert.doesNotMatch(out, /01:00:00Z/);
    assert.doesNotMatch(out, /02:00:00Z/);
    assert.doesNotMatch(out, /lothlaptop/);

    // All machines + grep
    const allOut = await readPortalLogs(deps, {
      source: 'usage_history',
      since: '2026-12-18T01:05:00Z',
      until: '2026-12-18T01:30:00Z',
      grep: 'lothlaptop',
    });
    assert.match(allOut, /lothlaptop: CPU 80%/);
    assert.doesNotMatch(allOut, /beast: CPU 95%/);

    // Direct store time-window read
    const storeRows = readUsageHistory(beastDir, {
      sinceMs: Date.parse('2026-12-18T01:00:00Z'),
      untilMs: Date.parse('2026-12-18T01:15:00Z'),
      order: 'oldest',
    });
    assert.equal(storeRows.length, 2);
    assert.equal(storeRows[0].cpuPct, 30);
    assert.equal(storeRows[1].cpuPct, 95);

    // Unknown machine throws cleanly
    await assert.rejects(() => readPortalLogs(deps, { source: 'usage_history', machine: 'nope' }), /no machine "nope"/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('w11756: a daemon resending its last samples on every reconnect adds no repeats and pushes out no history', () => {
  const dir = tmp('resend');
  try {
    const start = Date.parse('2026-12-18T00:00:00Z');
    const nowMs = start + 24 * 60 * 60_000;
    // Lines longer than 4 KB, the size a sample has reached.
    const topCpu = Array.from({ length: 5 }, (_, i) => ({ pid: i + 1, name: 'n'.repeat(48), cpuPct: 1, rssMiB: 1, cmd: '\u00e9'.repeat(120) }));
    const mk = (i: number) => sampleAt(new Date(start + i * 600_000).toISOString(), { topCpu, topRam: topCpu, runners: Array.from({ length: 8 }, (_, r) => ({ name: `runner-${r}-${'x'.repeat(40)}`, pid: r + 1, jobId: 'j'.repeat(36), jobName: 'g'.repeat(80) })) });
    const opts = { nowMs, maxBytes: 200_000 };
    for (let i = 0; i < 60; i++) assert.equal(appendUsageSample(dir, mk(i), opts), true);
    const file = path.join(dir, 'usage-history.jsonl');
    const size = () => [file, `${file}.1`].reduce((n, f) => n + (fs.existsSync(f) ? fs.statSync(f).size : 0), 0);
    assert.ok(fs.existsSync(`${file}.1`), 'the file rotated, so a resend spans both files');
    assert.ok(fs.readFileSync(file, 'utf8').split('\n')[0].length > 4096);
    const before = size();
    for (let reconnect = 0; reconnect < 5; reconnect++) for (let i = 24; i < 60; i++) assert.equal(appendUsageSample(dir, mk(i), opts), false);
    assert.equal(size(), before);
    assert.equal(readUsageHistory(dir).length, 60);
    // A sample the portal missed is still taken, even after a newer one.
    appendUsageSample(dir, mk(62), opts);
    assert.equal(appendUsageSample(dir, mk(61), opts), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
