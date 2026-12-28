import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBusyRunners,
  collectUsageSample,
  isUsageSamplingSuppressed,
  suppressedUsageSample,
  parseDfOutput,
  parseLinuxDiskstats,
  parseLinuxThermal,
  parseMacIostatOutput,
  parseMacThermal,
  parseRunnerJobFromLogs,
  parseUnixPsOutput,
  parseWinUsageOut,
  winUsageScript,
} from './usageHistory.ts';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendUsageSample, readUsageHistory } from '../server/usageHistoryStore.ts';
import { formatUsageSampleLine, sanitizeUsageSample, USAGE_HISTORY_FILE, type UsageSample } from '../shared/usageHistory.ts';
import { benchLockDir } from './benchLock.ts';

const tmp = (n: string) => fs.mkdtempSync(path.join(os.tmpdir(), `w9691-${n}-`));

test('w9691: parseWinUsageOut parses drives, disk I/O, thermal zones, terminal counts, and top CPU/RAM procs with redaction', () => {
  const fakeTok = 'ghp_' + '1a2b3c'.repeat(6);
  const out = [
    'drive|C:|1000000000000|250000000000',
    'drive|F:|2000000000000|800000000000',
    'diskio|C:|12.5|5242880|1048576',
    'diskio|F:|88.2|104857600|52428800',
    'therm|\\_TZ.THRM|345.15|100|0',
    'therm|\\_TZ.TZ01|358.65|80|2',
    'terms|4|1',
    'conprocs|1328|146',
    `proc|1001|rustc.exe|320.5|2147483648|rustc.exe --crate-name ffu --token ${fakeTok}`,
    'proc|1002|Unity.exe|45.0|8589934592|Unity.exe -batchmode -projectPath ' + 'x'.repeat(200),
    'proc|1003|node.exe|12.0|536870912|node.exe machine/daemon.ts',
  ].join('\n');

  const parsed = parseWinUsageOut(out);
  assert.equal(parsed.visibleTerminals, 4);
  assert.equal(parsed.visibleConsoles, 1);
  assert.equal(parsed.openConsoleProcs, 1328);
  assert.equal(parsed.conhostProcs, 146);
  assert.equal(parsed.disks?.length, 2);
  const f = parsed.disks?.find((d) => d.drive === 'F:');
  assert.ok(f);
  assert.equal(f.totalBytes, 2000000000000);
  assert.equal(f.freeBytes, 800000000000);
  assert.equal(f.busyPct, 88.2);
  assert.equal(f.readBps, 104857600);
  assert.equal(f.writeBps, 52428800);

  assert.equal(parsed.thermal?.length, 2);
  assert.equal(parsed.thermal?.[0].zone, 'THRM');
  assert.equal(parsed.thermal?.[0].tempC, 72);
  assert.equal(parsed.thermal?.[1].tempC, 85.5);
  assert.equal(parsed.thermal?.[1].passivePct, 80);
  assert.equal(parsed.thermal?.[1].throttle, 2);

  assert.equal(parsed.topCpu?.[0].name, 'rustc.exe');
  assert.equal(parsed.topCpu?.[0].cpuPct, 320.5);
  assert.ok(!parsed.topCpu?.[0].cmd.includes(fakeTok), 'secret token must be redacted');
  assert.equal(parsed.topRam?.[0].name, 'Unity.exe');
  assert.equal(parsed.topRam?.[0].rssMiB, 8192);
  assert.ok(parsed.topRam![0].cmd.length <= 120, 'command line truncated safely');
});

test('w9691: macOS & Linux parsers (df, iostat, diskstats delta, thermal, ps)', () => {
  const df = [
    'Filesystem   1024-blocks      Used Available Capacity  Mounted on',
    '/dev/disk3s1s1 971350180  11000000 400000000    3%    /',
    '/dev/disk3s5   971350180 560000000 400000000   59%    /System/Volumes/Data',
    '/dev/disk3s2   971350180   1000000 400000000    1%    /System/Volumes/Preboot',
    'tmpfs            8192000      1000   8191000    1%    /run',
  ].join('\n');
  const disks = parseDfOutput(df);
  assert.deepEqual(
    disks.map((d) => d.drive),
    ['/', '/System/Volumes/Data'],
  );
  assert.equal(disks[0].freeBytes, 400000000 * 1024);

  const iostat = [
    '              disk0               disk4',
    '    KB/t  tps  MB/s     KB/t  tps  MB/s',
    '   16.00  100  1.56    32.00   50  1.56',
    '   64.00  200 12.50    16.00   10  0.50',
  ].join('\n');
  const macIo = parseMacIostatOutput(iostat);
  assert.equal(macIo.length, 2);
  assert.equal(macIo[0].drive, 'disk0');
  assert.equal(macIo[0].readBps, Math.round(12.5 * 2 ** 20));

  const ds1 = ' 259       0 nvme0n1 100 0 1000 50 200 0 2000 100 0 500 150\n';
  const ds2 = ' 259       0 nvme0n1 200 0 3000 80 400 0 6000 200 0 1000 300\n';
  const r1 = parseLinuxDiskstats(ds1, undefined, 1000);
  assert.equal(r1.io.length, 0);
  const r2 = parseLinuxDiskstats(ds2, r1.snap, 2000);
  assert.equal(r2.io.length, 1);
  assert.equal(r2.io[0].drive, '/dev/nvme0n1');
  assert.equal(r2.io[0].readBps, 2000 * 512);
  assert.equal(r2.io[0].writeBps, 4000 * 512);
  assert.equal(r2.io[0].busyPct, 50);

  assert.deepEqual(parseMacThermal('Note: No thermal warning level has been recorded\nCPU_Speed_Limit = 85\n'), [
    { zone: 'cpu', speedLimitPct: 85 },
  ]);
  assert.deepEqual(parseLinuxThermal([{ zone: 'x86_pkg_temp', tempMilliC: 68500 }], 3), [
    { zone: 'x86_pkg_temp', tempC: 68.5, throttle: 3 },
  ]);

  const psOut = [
    '  123 185.2 2097152 cargo /usr/bin/cargo test --workspace',
    '  456   2.1 4194304 Unity /Applications/Unity/Unity -batchmode',
  ].join('\n');
  const { topCpu, topRam } = parseUnixPsOutput(psOut);
  assert.equal(topCpu[0].pid, 123);
  assert.equal(topRam[0].pid, 456);
  assert.equal(topRam[0].rssMiB, 4096);

  const macPsOut = [
    ' 5563  23.1  465920 /Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
    ' 6332  21.1  204800 /Users/benryding/ffw/tools/node/bin/node /Users/benryding/ffw/daemon/app/machine/daemon.ts',
    ' 5880   5.0  337920 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer',
    '  872   1.2  650240 /System/Library/CoreServices/WindowServer -daemon',
    ' 9001   0.1   10240 -zsh',
  ].join('\n');
  const macPs = parseUnixPsOutput(macPsOut, undefined, false);
  assert.equal(macPs.topCpu[0].name, 'Terminal');
  assert.equal(macPs.topCpu[1].name, 'node');
  assert.equal(macPs.topCpu[2].name, 'Google Chrome');
  assert.equal(macPs.topRam[0].name, 'WindowServer');
  assert.equal(macPs.topCpu[4].name, 'zsh');
});

test('w9691: parseRunnerJobFromLogs and buildBusyRunners extract GitHub job ID and name', () => {
  const runnerTail = [
    '[2026-12-18 01:00:01Z INFO JobDispatcher] Job request 987654321 for plan 5e2b job 7a1c received.',
    '[2026-12-18 01:00:02Z INFO Terminal] WRITE LINE: 2026-12-18 01:00:02Z: Running job: test (ffu-windows)',
  ].join('\n');
  const workerHead = '{"check_run_id": 5544332211, "jobDisplayName": "test (ffu-windows)"}';

  assert.deepEqual(parseRunnerJobFromLogs(runnerTail, workerHead), {
    jobId: '5544332211',
    jobName: 'test (ffu-windows)',
  });
  assert.deepEqual(parseRunnerJobFromLogs(runnerTail, undefined), {
    jobId: '987654321',
    jobName: 'test (ffu-windows)',
  });

  const busy = buildBusyRunners(
    { listeners: [], workers: [{ pid: 9001, root: 'F:/ffw/ffu-runners/ffu-beast-2' }], leftovers: [] },
    () => ({ runnerTail, workerHead }),
  );
  assert.deepEqual(busy, [{ name: 'ffu-beast-2', pid: 9001, jobId: '5544332211', jobName: 'test (ffu-windows)' }]);
});

test('w9691: collectUsageSample skips completely when a timing or bench lock is held', async () => {
  const root = tmp('benchlock');
  try {
    let probed = false;
    const hostStats = async () => {
      probed = true;
      return { hostname: 'h', platform: 'win32 10', cpuModel: 'x', cpuCount: 8, loadPct: 10, memTotalBytes: 1000, memFreeBytes: 500 };
    };

    // 1. extraLocked = true (active timed run)
    const skipped1 = await collectUsageSample({
      root,
      extraLocked: true,
      getHostStats: hostStats,
      probe: async () => {
        probed = true;
        return {};
      },
    });
    assert.equal(skipped1, undefined);
    assert.equal(probed, false, 'must not run any probe while extraLocked');

    // 2. bench.lock directory present with live owner
    const lockDir = benchLockDir(root);
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner'), JSON.stringify({ pid: process.pid, what: 'bench', at: new Date().toISOString() }));
    assert.equal(isUsageSamplingSuppressed(root), true);
    const skipped2 = await collectUsageSample({
      root,
      getHostStats: hostStats,
      probe: async () => {
        probed = true;
        return {};
      },
    });
    assert.equal(skipped2, undefined);
    assert.equal(probed, false, 'must not run any probe while bench.lock is held');

    // 3. Remove lock -> sampling succeeds
    fs.rmSync(lockDir, { recursive: true, force: true });
    assert.equal(isUsageSamplingSuppressed(root), false);
    const sample = await collectUsageSample({
      root,
      platform: 'win32',
      now: () => Date.parse('2026-12-18T02:00:00Z'),
      getHostStats: hostStats,
      probe: async () => ({ visibleTerminals: 2 }),
    });
    assert.ok(sample);
    assert.equal(sample.at, '2026-12-18T02:00:00.000Z');
    assert.equal(sample.visibleTerminals, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w11514: a sampling time inside a timed turn leaves a line that names the turn, and probes nothing', () => {
  const root = tmp('skipped');
  try {
    assert.equal(suppressedUsageSample(root), undefined);
    const dir = path.join(root, 'daemon', 'bench.queue', 't00000787');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ pid: process.pid, owner_pid: process.pid, mode: 'exclusive', what: '61 min soak', at: new Date().toISOString() }));
    fs.writeFileSync(path.join(dir, 'granted'), JSON.stringify({ at: new Date().toISOString(), ts: Date.now() / 1000 }));
    const s = suppressedUsageSample(root, false, Date.parse('2026-12-24T19:32:07Z'))!;
    assert.equal(s.skipped, 'timed turn t00000787 holds this computer ("61 min soak"), and a sample would disturb it');
    const wire = sanitizeUsageSample(JSON.parse(JSON.stringify(s)))!;
    assert.equal(formatUsageSampleLine('biscuit', wire), `2026-12-24T19:32:07Z biscuit: not sampled: ${s.skipped}`);
    assert.match(suppressedUsageSample(path.join(root, 'none'), true)!.skipped!, /^a timed run holds this computer/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w9691: local JSONL rotates in place (preserving inode), deduplicates, and prunes >14d backup', () => {
  const dir = tmp('store');
  try {
    const now = Date.parse('2026-12-18T02:00:00Z');
    const mk = (iso: string, cpuPct = 20): UsageSample => ({
      at: iso,
      cpuPct,
      memTotalBytes: 64 * 2 ** 30,
      memUsedBytes: 32 * 2 ** 30,
      memFreeBytes: 32 * 2 ** 30,
    });
    const file = path.join(dir, USAGE_HISTORY_FILE);
    assert.equal(appendUsageSample(dir, mk('2026-12-18T01:00:00Z'), { maxBytes: 300, nowMs: now }), true);
    // Duplicate timestamp is ignored
    assert.equal(appendUsageSample(dir, mk('2026-12-18T01:00:00Z'), { maxBytes: 300, nowMs: now }), false);
    const inodeBefore = fs.statSync(file, { bigint: true }).ino;

    // Trigger in-place rotation
    assert.equal(appendUsageSample(dir, mk('2026-12-18T01:10:00Z'), { maxBytes: 300, nowMs: now }), true);
    assert.equal(appendUsageSample(dir, mk('2026-12-18T01:20:00Z'), { maxBytes: 300, nowMs: now }), true);
    assert.equal(appendUsageSample(dir, mk('2026-12-18T01:30:00Z'), { maxBytes: 300, nowMs: now }), true);
    const inodeAfter = fs.statSync(file, { bigint: true }).ino;
    assert.equal(inodeAfter, inodeBefore, 'in-place rotation must preserve inode for fences/ACLs');
    assert.ok(fs.existsSync(`${file}.1`), '.1 backup created on roll');

    const rows = readUsageHistory(dir, { order: 'oldest' });
    assert.ok(rows.length >= 2);

    // Sample older than 14 days is rejected
    assert.equal(appendUsageSample(dir, mk('2026-11-01T00:00:00Z'), { nowMs: now }), false);

    // Advance time > 14 days: stale `.1` backup is removed on next append
    const future = now + 15 * 24 * 60 * 60_000;
    assert.equal(appendUsageSample(dir, mk(new Date(future).toISOString()), { nowMs: future }), true);
    assert.equal(fs.existsSync(`${file}.1`), false, 'stale .1 backup pruned after keepDays');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w9700: the Windows probe reads process CPU from the kernel table, keeps a state file, and quotes its path', () => {
  const script = winUsageScript("C:\\x\\it's\\state.txt");
  assert.match(script, /^\$statePath = 'C:\\x\\it''s\\state\.txt'$/m);
  assert.match(script, /NtQuerySystemInformation\(5,/);
  // the formatted per-process class (WmiPrvSE measuring itself) is only the fallback when the table cannot be read
  const main = script.slice(0, script.indexOf('if (-not $procs.Count)'));
  assert.doesNotMatch(main, /PerfProc_Process/);
  assert.doesNotMatch(main.replace(/-Filter \(\$need/, ''), /Get-CimInstance Win32_Process /);
  assert.match(script, /Get-CimInstance Win32_Process -Filter \(\$need -join ' OR '\)/);
});

test('w9700: on Windows the probe runs, writes its CPU state, and a second run answers from it', { skip: process.platform !== 'win32' }, () => {
  const dir = tmp('w9700');
  const state = path.join(dir, 'cpu.txt');
  const file = path.join(dir, 'probe.ps1');
  fs.writeFileSync(file, winUsageScript(state), 'utf8');
  const run = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60_000 });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const lines = fs.readFileSync(state, 'utf8').trim().split(/\r?\n/);
  assert.match(lines[0], /^at\|\d+$/);
  assert.ok(lines.slice(1).every((l) => /^\d+\|\d+\|\d+$/.test(l)), lines.slice(1, 4).join(' / '));
  assert.ok(lines.length > 2);
  const first2 = parseWinUsageOut(first.stdout);
  assert.ok(first2.topCpu?.length && first2.topRam?.length);
  // a state under 5 s old is not a window: the second run waits its own 2 s and still answers
  const second = parseWinUsageOut(run().stdout);
  assert.ok(second.topRam?.every((p) => p.cpuPct >= 0 && p.rssMiB >= 0 && p.cmd.length > 0));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w11756: a busy drive is named with its idle time, its queue and the processes using it, before the 1,000-character cut', async () => {
  const probe = parseWinUsageOut([
    'diskio|V:|100|0|5662310|3|14',
    'diskio|D:|7|0|0||',
    'io|10|0|5242880|0|40|link.exe',
    'io|11|4194304|0|50|0|rustc.exe',
    'io|12|1048576|1048576|20|20|git.exe',
    'io|13|2097152|1048576|30|10|node.exe',
    'io|14|0|409600|0|9000|ffu|server.exe',
    'io|x|1|1|1|1|bad.exe',
    'io|15|-1|1|1|1|bad.exe',
  ].join('\n'));
  assert.deepEqual(probe.disks?.map((d) => [d.drive, d.idlePct, d.queue]), [['V:', 3, 14], ['D:', undefined, undefined]]);
  // three by bytes, then the most operations: 9,000 small writes a second count though they are few bytes
  assert.deepEqual(probe.topIo?.map((p) => p.pid), [10, 11, 13, 14, 12]);

  const sample = await collectUsageSample({
    platform: 'win32',
    getHostStats: async () => ({ hostname: 'h', platform: 'win32 10', cpuModel: 'x', cpuCount: 8, loadPct: 10, memTotalBytes: 1000, memFreeBytes: 500 }),
    probe: async () => probe,
  });
  const kept = sanitizeUsageSample(JSON.parse(JSON.stringify(sample)))!;
  assert.deepEqual(kept.topIo, probe.topIo);
  const line = formatUsageSampleLine('m', { ...kept, runners: [{ name: 'r'.repeat(900), pid: 1 }] });
  assert.match(line, /V:\[100% r=0\.0M\/s w=5\.4M\/s idle=3% q=14\]/);
  assert.ok(line.indexOf('ffu|server.exe(14) r=0.0M/s w=0.4M/s 9000ops/s') > 0);
  assert.ok(line.indexOf('9000ops/s') < 1000);
});

test('w11756: on Windows the probe names a process that is writing', { skip: process.platform !== 'win32' }, async () => {
  const dir = tmp('w11756');
  const file = path.join(dir, 'probe.ps1');
  fs.writeFileSync(file, winUsageScript(path.join(dir, 'cpu.txt')), 'utf8');
  // the same megabyte about 20 times a second: light, and near the top unless the computer is busy, hence three tries
  const code = "const fs=require('fs'),f=fs.openSync(process.argv[1],'w'),b=Buffer.alloc(1<<20);setInterval(()=>fs.writeSync(f,b,0,b.length,0),50)";
  const writer = spawn(process.execPath, ['-e', code, path.join(dir, 'w.bin')], { stdio: 'ignore' });
  try {
    const seen: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60_000 });
      const parsed = parseWinUsageOut(r.stdout);
      const p = parsed.topIo?.find((x) => x.pid === writer.pid);
      seen.push(parsed.topIo);
      if (!p) continue;
      assert.equal(p.name.toLowerCase(), path.basename(process.execPath).toLowerCase());
      assert.ok(p.writeBps > 2 ** 20 && p.writesPerSec > 0 && p.writesPerSec < 100, JSON.stringify(p));
      assert.ok(parsed.disks?.some((d) => d.idlePct !== undefined && d.queue !== undefined));
      return;
    }
    assert.fail(`the writer ${writer.pid} is in none of ${JSON.stringify(seen)}`);
  } finally {
    writer.kill();
    await once(writer, 'exit');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
