import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkWinDetachedConsole } from './winDetachedConsoleGuard.ts';
import {
  formatOpenConsoleProbe,
  isDcomLaunchParent,
  isOpenConsoleEmbedding,
  isProvenOrphanedOpenConsole,
  openConsoleCandidates,
  openConsoleInspectScript,
  openConsoleProbeEnv,
  OpenConsoleTracker,
  parseOpenConsoleInspect,
} from '../machine/openConsoleOrphans.ts';
import { LeftoverReaper } from '../machine/leftovers.ts';
import { parseHelperProcs, parseWinProcs, type Proc } from '../machine/unity.ts';
import type { ProcFacts } from '../machine/unityReaper.ts';
import { formatUsageSampleLine, sanitizeUsageSample } from '../shared/usageHistory.ts';
import { winUsageScript } from '../machine/usageHistory.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('w11317: checkWinDetachedConsole blocks DETACHED_PROCESS (0x8) without CREATE_NO_WINDOW on Windows', () => {
  const bad = [
    'python -c "import subprocess; subprocess.Popen([\'ffu-server.exe\'], creationflags=0x8|0x200)"',
    'python -c "import subprocess; subprocess.Popen([\'a.exe\'], creationflags=0x00000008)"',
    'python -c "import subprocess; subprocess.Popen([\'a.exe\'], creationflags=8)"',
    'python -c "import subprocess; subprocess.Popen([\'a.exe\'], creationflags=520)"',
    'python -c "import subprocess; subprocess.Popen([\'a.exe\'], creationflags=subprocess.DETACHED_PROCESS)"',
    'python -c "import subprocess; f = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP; subprocess.Popen([\'a.exe\'], creationflags=f)"',
  ];
  for (const cmd of bad) {
    const why = checkWinDetachedConsole(cmd, 'win32');
    assert.ok(why, `expected refusal for: ${cmd}`);
    assert.match(why, /w11317/);
    assert.match(why, /CREATE_NO_WINDOW/);
    assert.equal(checkWinDetachedConsole(cmd, 'linux'), undefined, 'non-Windows should not be blocked');
  }

  const ok = [
    'python -c "import subprocess; subprocess.Popen([\'a.exe\'], creationflags=0x08000000|0x200)"',
    'python -c "import subprocess; subprocess.Popen([\'a.exe\'], creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP)"',
    'python -c "import subprocess; subprocess.Popen([\'a.exe\'], creationflags=0x4000)"',
    'python -c "import subprocess; subprocess.Popen([\'a.exe\'], creationflags=0x80)"',
    'git status',
  ];
  for (const cmd of ok) {
    assert.equal(checkWinDetachedConsole(cmd, 'win32'), undefined, `expected pass for: ${cmd}`);
  }
});

test('w11317: startProgram in server/pipedChild.ts defaults windowsHide to true', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'pipedChild.ts'), 'utf8');
  assert.match(src, /windowsHide:\s*true,\s*\.\.\.o/);
});

test('w11317: usage history formats and sanitizes OpenConsole.exe and conhost.exe process counts', () => {
  const ps = winUsageScript();
  assert.match(ps, /OpenConsole\.exe/);
  assert.match(ps, /conhost\.exe/);
  assert.match(ps, /conprocs\|/);

  const s = sanitizeUsageSample({
    at: '2026-12-25T03:00:00Z',
    cpuPct: 50,
    memTotalBytes: 64 * 2 ** 30,
    memUsedBytes: 32 * 2 ** 30,
    memFreeBytes: 32 * 2 ** 30,
    visibleTerminals: 1,
    visibleConsoles: 42,
    openConsoleProcs: 1328,
    conhostProcs: 146,
  });
  assert.ok(s);
  assert.equal(s.openConsoleProcs, 1328);
  assert.equal(s.conhostProcs, 146);
  const line = formatUsageSampleLine('lothdesktop', s);
  assert.match(line, /terms wt=1 con=42 oc=1328 ch=146/);
});

test('w11317: openConsoleCandidates selects only DcomLaunch OpenConsole.exe -Embedding with no children', () => {
  const procs: Proc[] = [
    { pid: 1744, ppid: 700, name: 'svchost.exe', cmd: 'C:\\WINDOWS\\system32\\svchost.exe -k DcomLaunch -p' },
    // Non-elevated ffprocs/WMI returns raw cmd: "", which procsOf() falls back to cmd: "svchost.exe"
    { pid: 1745, ppid: 700, name: 'svchost.exe', cmd: '' },
    { pid: 1747, ppid: 700, name: 'svchost.exe', cmd: 'svchost.exe' },
    // Readable non-DcomLaunch svchost.exe is rejected
    { pid: 1746, ppid: 700, name: 'svchost.exe', cmd: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs -p' },
    { pid: 2000, ppid: 1000, name: 'WindowsTerminal.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\WindowsTerminal.exe"' },
    // Candidate: DcomLaunch + -Embedding + no children
    { pid: 3001, ppid: 1744, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" -Embedding' },
    // Candidate: non-elevated svchost.exe (cmd === "" or cmd === "svchost.exe") + -Embedding + no children
    { pid: 3006, ppid: 1745, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" -Embedding' },
    { pid: 3008, ppid: 1747, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" -Embedding' },
    // Spared: normal Windows Terminal tab (--headless --server, parent WindowsTerminal)
    { pid: 3002, ppid: 2000, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" --headless --width 120 --height 30 --server 0x100' },
    // Spared: has a live child
    { pid: 3003, ppid: 1744, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" -Embedding' },
    { pid: 3004, ppid: 3003, name: 'cmd.exe', cmd: 'cmd.exe' },
    // Spared: parent is not DcomLaunch (WindowsTerminal or readable non-DcomLaunch svchost)
    { pid: 3005, ppid: 2000, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" -Embedding' },
    { pid: 3007, ppid: 1746, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" -Embedding' },
  ];
  assert.equal(isOpenConsoleEmbedding(procs[5]), true);
  assert.equal(isOpenConsoleEmbedding(procs[8]), false);
  assert.equal(isDcomLaunchParent(procs[0]), true);
  assert.equal(isDcomLaunchParent(procs[1]), true);
  assert.equal(isDcomLaunchParent(procs[2]), true);
  assert.equal(isDcomLaunchParent(procs[3]), false);
  assert.equal(isDcomLaunchParent(procs[4]), false);
  const cands = openConsoleCandidates(procs);
  assert.deepEqual(
    cands.map((p) => p.pid),
    [3001, 3006, 3008],
  );
});

test('w11317: openConsoleCandidates matches non-elevated svchost.exe parsed by parseHelperProcs and parseWinProcs', () => {
  const rows = [
    { pid: 100, ppid: 4, name: 'node.exe', cmd: 'node.exe daemon.ts' },
    { pid: 1744, ppid: 700, name: 'svchost.exe', cmd: '' },
    { pid: 1746, ppid: 700, name: 'svchost.exe', cmd: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs -p' },
    { pid: 3001, ppid: 1744, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" -Embedding' },
    { pid: 3007, ppid: 1746, name: 'OpenConsole.exe', cmd: '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" -Embedding' },
  ];
  const fromHelper = parseHelperProcs(JSON.stringify({ procs: rows }), 100);
  assert.ok(fromHelper);
  assert.equal(fromHelper.find((p) => p.pid === 1744)?.cmd, 'svchost.exe');
  assert.deepEqual(
    openConsoleCandidates(fromHelper).map((p) => p.pid),
    [3001],
  );
  const fromWmi = parseWinProcs(JSON.stringify(rows));
  assert.equal(fromWmi.find((p) => p.pid === 1744)?.cmd, 'svchost.exe');
  assert.deepEqual(
    openConsoleCandidates(fromWmi).map((p) => p.pid),
    [3001],
  );
});

test('w11317: parseOpenConsoleInspect and isProvenOrphanedOpenConsole are strictly fail-closed', () => {
  const parsed = parseOpenConsoleInspect(
    [
      '3001|ok|0|0|3',
      '3002|ok|0|1|3',
      '3003|ok|1|0|3',
      '3004|unreadable',
      '3005|unreadable|0|0|3|dup=1,type=0,name=0',
      '3006|unreadable|0|0|0|open_failed=5',
      'bad|line',
    ].join('\n'),
  );
  assert.equal(isProvenOrphanedOpenConsole(parsed.get(3001)), true, '0 visible windows + 0 ConDrv handles => orphaned');
  assert.equal(parsed.get(3001)?.fileHandles, 3);
  assert.equal(isProvenOrphanedOpenConsole(parsed.get(3002)), false, 'has ConDrv handle (live delegated console) => spared');
  assert.equal(isProvenOrphanedOpenConsole(parsed.get(3003)), false, 'has visible window => spared');
  assert.equal(isProvenOrphanedOpenConsole(parsed.get(3004)), false, 'unreadable (legacy) => spared');
  assert.equal(isProvenOrphanedOpenConsole(parsed.get(3005)), false, 'unreadable (failed DuplicateHandle on a File handle) => spared');
  assert.equal(parsed.get(3005)?.reason, 'dup=1,type=0,name=0');
  assert.equal(isProvenOrphanedOpenConsole(parsed.get(3006)), false, 'unreadable (OpenProcess failed) => spared');
  assert.equal(isProvenOrphanedOpenConsole(parsed.get(9999)), false, 'missing from probe output => spared');
  assert.match(formatOpenConsoleProbe(3005, parsed.get(3005)), /pid=3005 unreadable vw=0 cd=0 files=3 \(dup=1,type=0,name=0\)/);
});

test('w11317: openConsoleInspectScript is fail-closed on handle read errors and openConsoleProbeEnv pins TEMP/TMP off C:', () => {
  const ps = openConsoleInspectScript([1234]);
  assert.match(ps, /FindFileTypeIndex/);
  assert.match(ps, /if \(dupFail > 0 \|\| typeFail > 0 \|\| nameFail > 0\)/);
  assert.match(ps, /file_type_index_failed/);

  const env = openConsoleProbeEnv(
    { TEMP: 'C:\\Users\\Lothsahn\\AppData\\Local\\Temp', TMP: 'C:\\Users\\Lothsahn\\AppData\\Local\\Temp', PATH: 'C:\\Windows' },
    'V:\\ffw\\tmp-daemon',
  );
  assert.equal(env.TEMP, 'V:\\ffw\\tmp-daemon');
  assert.equal(env.TMP, 'V:\\ffw\\tmp-daemon');
  assert.equal(env.TMPDIR, 'V:\\ffw\\tmp-daemon');
  assert.equal(env.PATH, 'C:\\Windows');
});

test('w11317: OpenConsoleTracker requires age >= 5m and 2 idle looks >= 60s apart with 0 CPU growth', () => {
  const tracker = new OpenConsoleTracker();
  const p: Proc = { pid: 3001, ppid: 1744, name: 'OpenConsole.exe', cmd: '"OpenConsole.exe" -Embedding' };
  const t0 = 1_700_000_000_000;
  // Too young (2 min old)
  const youngFacts = new Map<number, ProcFacts>([[3001, { pid: 3001, startedAt: t0 - 2 * 60_000, cpuMs: 120 }]]);
  assert.deepEqual(tracker.eligible([p], youngFacts, t0), []);

  // Old enough (10 min old), first look
  const oldFacts = new Map<number, ProcFacts>([[3001, { pid: 3001, startedAt: t0 - 10 * 60_000, cpuMs: 120 }]]);
  assert.deepEqual(tracker.eligible([p], oldFacts, t0), []);

  // Second look only 30s later: not enough idle span yet
  assert.deepEqual(tracker.eligible([p], oldFacts, t0 + 30_000), []);

  // CPU grew: resets idle clock
  const busyFacts = new Map<number, ProcFacts>([[3001, { pid: 3001, startedAt: t0 - 10 * 60_000, cpuMs: 130 }]]);
  assert.deepEqual(tracker.eligible([p], busyFacts, t0 + 70_000), []);

  // 70s after CPU stabilized at 130ms: eligible!
  assert.deepEqual(
    tracker.eligible([p], busyFacts, t0 + 140_000).map((x) => x.pid),
    [3001],
  );
});

test('w11317: LeftoverReaper openConsolePass in log mode runs dry-run probe, passes daemon tempDir, and logs every probed PID', async () => {
  let now = 1_700_000_000_000;
  const killed: number[] = [];
  const logs: string[] = [];
  let seenTempDir: string | undefined;
  const procs: Proc[] = [
    { pid: 100, ppid: 1, name: 'node.exe', cmd: 'node machine/daemon.ts' },
    { pid: 1744, ppid: 700, name: 'svchost.exe', cmd: 'C:\\WINDOWS\\system32\\svchost.exe -k DcomLaunch -p' },
    { pid: 4001, ppid: 1744, name: 'OpenConsole.exe', cmd: '"OpenConsole.exe" -Embedding' },
    { pid: 4002, ppid: 1744, name: 'OpenConsole.exe', cmd: '"OpenConsole.exe" -Embedding' },
    { pid: 4003, ppid: 1744, name: 'OpenConsole.exe', cmd: '"OpenConsole.exe" -Embedding' },
  ];

  const reaper = new LeftoverReaper({
    platform: 'win32',
    machineId: 'lothdesktop',
    root: 'V:\\ffw',
    openConsoleMode: () => 'log',
    procs: async () => procs,
    freshProcs: async () => procs,
    envOf: async () => new Map(),
    inspect: async (pids) => pids.map((pid) => ({ pid, startedAt: now - 10 * 60_000, cpuMs: 100 })),
    inspectOpenConsole: async (_pids, opts) => {
      seenTempDir = opts?.tempDir;
      return new Map([
        [4001, { pid: 4001, ok: true, visibleWindows: 0, conDrvHandles: 0, fileHandles: 2 }],
        [4002, { pid: 4002, ok: true, visibleWindows: 0, conDrvHandles: 1, fileHandles: 3 }],
        [4003, { pid: 4003, ok: false, visibleWindows: 0, conDrvHandles: 0, fileHandles: 3, reason: 'dup=1,type=0,name=0' }],
      ]);
    },
    sessionLive: () => false,
    sessionKnown: () => false,
    resumable: () => false,
    wakeAt: () => undefined,
    liveSandboxes: () => new Set(),
    ready: () => true,
    slotRoots: () => [],
    tempRoot: () => 'V:/ffw/tmp',
    leases: () => [],
    protectedPaths: () => [],
    places: () => [],
    self: () => [100, 1],
    host: 'lothdesktop',
    kill: (pid) => {
      killed.push(pid);
    },
    exists: () => false,
    remove: () => {},
    sleep: async () => {},
    now: () => now,
    log: (l) => logs.push(l),
    onEvent: () => {},
  });

  await reaper.look();
  assert.deepEqual(killed, []);

  now += 70_000;
  const ended = await reaper.look();
  assert.deepEqual(killed, [], 'log-only mode must not kill anything');
  assert.deepEqual(ended, []);
  assert.ok(seenTempDir && /tmp-daemon$/i.test(seenTempDir), `expected daemon tempDir, got ${seenTempDir}`);
  assert.ok(logs.some((l) => l.includes('OpenConsole.exe -Embedding (log, w11317): probed 3, would end 1, spared 2 (condrv=1, vis=0, unreadable=1, missing=0)')));
  assert.ok(logs.some((l) => l.includes('pid=4001 ok vw=0 cd=0 files=2') && l.includes('pid=4002 ok vw=0 cd=1 files=3') && l.includes('pid=4003 unreadable vw=0 cd=0 files=3 (dup=1,type=0,name=0)')));
});

test('w11317: LeftoverReaper openConsolePass defaults to end mode, logs probes, and ends only proven orphans', async () => {
  let now = 1_700_000_000_000;
  const killed: number[] = [];
  const logs: string[] = [];
  const procs: Proc[] = [
    { pid: 100, ppid: 1, name: 'node.exe', cmd: 'node machine/daemon.ts' },
    { pid: 1744, ppid: 700, name: 'svchost.exe', cmd: 'C:\\WINDOWS\\system32\\svchost.exe -k DcomLaunch -p' },
    // Orphaned (0 ConDrv, 0 visible windows)
    { pid: 4001, ppid: 1744, name: 'OpenConsole.exe', cmd: '"OpenConsole.exe" -Embedding' },
    // Person's live idle cmd.exe delegated to Windows Terminal (1 ConDrv handle)
    { pid: 4002, ppid: 1744, name: 'OpenConsole.exe', cmd: '"OpenConsole.exe" -Embedding' },
    // Unreadable (another user / elevated / failed handle read)
    { pid: 4003, ppid: 1744, name: 'OpenConsole.exe', cmd: '"OpenConsole.exe" -Embedding' },
  ];

  const reaper = new LeftoverReaper({
    platform: 'win32',
    machineId: 'lothdesktop',
    root: 'V:\\ffw',
    procs: async () => procs,
    freshProcs: async () => procs,
    envOf: async () => new Map(),
    inspect: async (pids) => pids.map((pid) => ({ pid, startedAt: now - 10 * 60_000, cpuMs: 100 })),
    inspectOpenConsole: async () =>
      new Map([
        [4001, { pid: 4001, ok: true, visibleWindows: 0, conDrvHandles: 0, fileHandles: 2 }],
        [4002, { pid: 4002, ok: true, visibleWindows: 0, conDrvHandles: 1, fileHandles: 3 }],
        [4003, { pid: 4003, ok: false, visibleWindows: 0, conDrvHandles: 0, fileHandles: 3, reason: 'dup=1,type=0,name=0' }],
      ]),
    sessionLive: () => false,
    sessionKnown: () => false,
    resumable: () => false,
    wakeAt: () => undefined,
    liveSandboxes: () => new Set(),
    ready: () => true,
    slotRoots: () => [],
    tempRoot: () => 'V:/ffw/tmp',
    leases: () => [],
    protectedPaths: () => [],
    places: () => [],
    self: () => [100, 1],
    host: 'lothdesktop',
    kill: (pid) => {
      killed.push(pid);
    },
    exists: () => false,
    remove: () => {},
    sleep: async () => {},
    now: () => now,
    log: (l) => logs.push(l),
    onEvent: () => {},
  });

  // Look 1: records idle baseline, kills nothing yet
  await reaper.look();
  assert.deepEqual(killed, []);

  // Look 2 (70s later, 0 CPU delta): kills ONLY 4001, spares 4002 (ConDrv) and 4003 (unreadable)
  now += 70_000;
  const ended = await reaper.look();
  assert.deepEqual(killed, [4001]);
  assert.ok(ended.some((e) => e.pids.includes(4001)));
  assert.ok(logs.some((l) => l.includes('OpenConsole.exe -Embedding (end, w11317): probed 3, ending 1, spared 2')));
  assert.ok(logs.some((l) => l.includes('ended 1 orphaned OpenConsole.exe -Embedding')));
});
