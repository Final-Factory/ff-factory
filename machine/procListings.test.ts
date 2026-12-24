import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { memOfPids } from './procMemory.ts';
import { runQuiet, runQuietEnv } from './sharedCaches.ts';
import { procPlaces } from '../server/procPlaces.ts';
import { useSpawnThread } from '../server/spawnThread.ts';
import { TYPEPERF_COMMIT_ARGS, TypeperfGate, WIN_COMMIT_SCRIPT, parseTypeperfCommit, parseWinCommit } from '../server/system.ts';
import type { StatusFile } from '../server/unityMcp.ts';
import { formatUsageSampleLine, sanitizeUsageSample } from '../shared/usageHistory.ts';
import { DaemonMeter } from './daemonMeter.ts';
import { MCP_LIST_MAX_AGE_MS, McpEditorList } from './mcpEditorList.ts';
import { listingCaller, noteListing, takeListings } from './procListings.ts';
import { WIN_PROCS, parseHelperProcs, parseWinProcs, realDeps } from './unity.ts';
import type { UnityProcess } from './unitySlots.ts';
import { WinProcsHelper, realWinProcsDeps, useWinProcs } from './winProcs.ts';

const PROJECT = 'F:\\ffw\\sandboxes\\slot1';

function editorList() {
  const s = { now: 1_000_000, lists: 0, live: new Set<number>(), editors: [] as UnityProcess[], fail: false };
  const l = new McpEditorList({
    now: () => s.now,
    alive: (pid) => s.live.has(pid),
    list: async () => {
      s.lists++;
      if (s.fail) throw new Error('listing processes failed');
      return s.editors;
    },
  });
  const status = (name: string): StatusFile => ({ name, project: PROJECT, port: 6401, mtimeMs: s.now, text: String(s.now) });
  const look = (pid?: number, files = [status('a')]) => l.read(files, [{ project: PROJECT, pids: [undefined, pid] }]);
  const start = (pid: number) => {
    s.live.add(pid);
    s.editors = [...s.editors, { pid, ppid: 1, kind: 'interactive', project: PROJECT }];
  };
  /** 5 s looks for `ms`. */
  const run = async (ms: number, pid?: number) => {
    for (const end = s.now + ms; s.now < end; s.now += 5_000) await look(pid);
  };
  return { s, look, start, run, status };
}

test('w10912: five quiet minutes of 5 s looks list about once a minute, not every time', async () => {
  const { s, start, run } = editorList();
  start(10);
  await run(300_000, 10);
  assert.ok(s.lists <= 8, `${s.lists} listings in 60 looks`);
  assert.ok(s.lists >= 300_000 / MCP_LIST_MAX_AGE_MS - 1);
});

test('w10912: an editor that starts, ends or writes a status file is listed for at the next look', async () => {
  const { s, look, start, run, status } = editorList();
  start(10);
  await run(30_000, 10);
  const settled = s.lists;
  await look(10);
  assert.equal(s.lists, settled);
  start(11);
  assert.deepEqual((await look(11)).map((e) => e.pid), [10, 11]);
  await run(30_000, 11);
  s.live.delete(10);
  s.editors = s.editors.filter((e) => e.pid !== 10);
  assert.deepEqual((await look(11)).map((e) => e.pid), [11], 'an editor no sandbox names ended');
  await run(30_000, 11);
  const before = s.lists;
  await look(11, [status('a'), status('b')]);
  assert.equal(s.lists, before + 1);
});

test('w10912: a listing from just before an editor started is not kept', async () => {
  const { s, look, start, run } = editorList();
  start(10);
  await run(30_000, 10);
  s.live.add(11); // EditorInstance.json names it, the shared 5 s listing does not yet
  assert.deepEqual((await look(11)).map((e) => e.pid), [10]);
  start(11);
  s.now += 5_000;
  assert.deepEqual((await look(11)).map((e) => e.pid), [10, 11]);
});

test('w10912: a failed listing is an error, never the last list or an empty one', async () => {
  const { s, look, start, run } = editorList();
  start(10);
  await run(30_000, 10);
  s.now += MCP_LIST_MAX_AGE_MS;
  s.fail = true;
  await assert.rejects(look(10), /listing processes failed/);
  s.now += 5_000;
  await assert.rejects(look(10), /listing processes failed/);
  s.fail = false;
  assert.deepEqual((await look(10)).map((e) => e.pid), [10]);
});

test('w10912: a listing is counted for the code that asked, through the wrappers', () => {
  const at = (...frames: string[]) => ['Error', ...frames.map((f) => `    at ${f}`)].join('\n');
  assert.equal(
    listingCaller(at('noteListing (file:///F:/ffw/daemon/app/machine/procListings.ts:30:40)', 'Object.procs (file:///F:/ffw/daemon/app/machine/unity.ts:1082:7)', 'procs (file:///F:/ffw/daemon/app/machine/sandboxes.ts:439:22)', 'UnitySlots.tick (file:///F:/ffw/daemon/app/machine/unitySlots.ts:1041:33)')),
    'UnitySlots.tick',
  );
  assert.equal(
    listingCaller(at('Object.procs (F:\\ffw\\app\\machine\\unity.ts:1082:7)', 'F:\\ffw\\app\\machine\\daemon.ts:2197:44', 'process.processTicksAndRejections (node:internal/process/task_queues:105:5)')),
    'daemon.ts:2197',
  );
  assert.equal(listingCaller('Error'), 'unknown');
  takeListings();
  (function asker() {
    const procs = () => noteListing();
    procs();
  })();
  assert.deepEqual([...takeListings()], [['asker', 1]]);
  assert.equal(takeListings().size, 0);
});

test('w10912: the usage line names who asked for the listings', () => {
  const s = { at: 0 };
  const m = new DaemonMeter({ now: () => s.at, cpuUs: () => 0, io: () => ({ reads: 0, writes: 0 }), spawns: () => new Map(), pause: () => ({ paused: false }), listings: () => new Map([['Daemon.x', 2], ['UnitySlots.tick', 40]]) });
  s.at = 600_000;
  const kept = sanitizeUsageSample(JSON.parse(JSON.stringify({ at: '2026-12-24T09:00:00Z', cpuPct: 1, memTotalBytes: 2, memUsedBytes: 1, memFreeBytes: 1, daemon: m.take() })));
  assert.match(formatUsageSampleLine('beast', kept!), /started 0, 42 process listings \(UnitySlots\.tick 40, Daemon\.x 2\) in 600s/);
});

test('w10912: typeperf\'s line gives the commit charge, and its errors give none', () => {
  const head = '\r\n"(PDH-CSV 4.0)","\\\\BEAST\\Memory\\Committed Bytes","\\\\BEAST\\Memory\\Commit Limit"\r\n';
  const tail = '\r\nExiting, please wait...                         \r\nThe command completed successfully.\r\n';
  assert.deepEqual(parseTypeperfCommit(`${head}"12/24/2026 08:14:02.123","76814340096.000000","137209610240.000000"${tail}`, 5), { committedBytes: 76814340096, limitBytes: 137209610240, at: 5 });
  assert.equal(parseTypeperfCommit(`${head}"12/24/2026 08:14:02.123","-1","-1"${tail}`), undefined);
  assert.equal(parseTypeperfCommit('Error: No valid counters.\r\n'), undefined);
  assert.equal(parseTypeperfCommit(''), undefined);
});

const settled = () => new Promise((r) => setImmediate(r));

test("w10912: the helper's list counts only when it is whole and names this process", () => {
  const row = (pid: number) => `{"pid":${pid},"ppid":1,"name":"a.exe","cmd":""}`;
  assert.deepEqual(parseHelperProcs(`{"procs":[${row(7)}]}\n`, 7), [{ pid: 7, ppid: 1, cmd: 'a.exe', name: 'a.exe' }]);
  assert.equal(parseHelperProcs(`{"procs":[${row(8)}]}`, 7), undefined);
  assert.equal(parseHelperProcs('{"procs":[]}', 7), undefined);
  assert.throws(() => parseHelperProcs(`{"procs":[${row(7)},`, 7));
});

test('w10912: the helper is not waited for while it builds, and three failures in a row leave it to WMI for ten minutes', async () => {
  const s = { now: 1_000_000, code: 0, out: '5', runs: 0, builds: 0 };
  const log: string[] = [];
  let built: (exe: string | undefined) => void = () => undefined;
  const h = new WinProcsHelper({
    now: () => s.now,
    log: (l) => log.push(l),
    build: () => (s.builds++, new Promise((r) => (built = r))),
    run: async () => (s.runs++, { code: s.code, stdout: s.out, stderr: 'denied' }),
  });
  const ask = () => h.ask('commit', (o) => Number(o) || undefined);
  assert.equal(await ask(), undefined);
  built('ffprocs.exe');
  await settled();
  assert.equal(await ask(), 5);
  assert.deepEqual([s.runs, s.builds], [1, 1]);
  s.code = 1;
  assert.equal(await ask(), undefined);
  s.code = 0;
  s.out = 'junk';
  assert.equal(await ask(), undefined);
  assert.equal(log.length, 2);
  s.out = '5';
  assert.equal(await ask(), 5, 'two failures leave it on');
  s.out = 'junk';
  for (let i = 0; i < 3; i++) await ask();
  assert.match(log.at(-1)!, /asking WMI instead for 10 minutes/);
  s.out = '5';
  const runs = s.runs;
  assert.equal(await ask(), undefined);
  assert.equal(s.runs, runs);
  s.now += 10 * 60_000;
  assert.equal(await ask(), 5);
});

test('w10912: a helper that cannot be built is tried again after ten minutes, not on every listing', async () => {
  const s = { now: 1_000_000, builds: 0 };
  const h = new WinProcsHelper({ now: () => s.now, log: () => undefined, build: async () => (s.builds++, undefined), run: async () => assert.fail('nothing to run') });
  await settled();
  for (let i = 0; i < 5; i++) assert.equal(await h.ask('procs', (o) => o), undefined);
  assert.equal(s.builds, 1);
  s.now += 10 * 60_000;
  await h.ask('procs', (o) => o);
  assert.equal(s.builds, 2);
});

test('w10912: the helper is for Windows only, and FF_WIN_PROCS=wmi turns it off', () => {
  assert.equal(useWinProcs('/x', () => undefined, 'linux', {}), undefined);
  assert.equal(useWinProcs('/x', () => undefined, 'win32', { FF_WIN_PROCS: 'wmi' }), undefined);
});

test('w10912: one failed typeperf keeps it on; three in a row turn it off for an hour', () => {
  const g = new TypeperfGate();
  assert.match(g.failed('no answer in 15 s', 0), /no answer in 15 s\); asking WMI instead$/);
  assert.ok(g.open(0));
  g.worked();
  g.failed('x', 0);
  g.failed('x', 0);
  assert.ok(g.open(0));
  assert.match(g.failed('x', 0), /for 60 minutes$/);
  assert.ok(!g.open(59 * 60_000));
  assert.ok(g.open(60 * 60_000));
});

const powershell = (script: string) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 90_000 });

test('w10912 (Windows): the four-property listing is whole, and costs WMI no more than all properties', { skip: process.platform !== 'win32' }, async (t) => {
  const procs = await realDeps('win32').procs();
  const self = procs.find((p) => p.pid === process.pid);
  assert.equal(self?.ppid, process.ppid);
  assert.match(self?.cmd ?? '', /procListings/);
  assert.ok(parseWinProcs(powershell(WIN_PROCS).stdout).every((p) => p.name && Number.isInteger(p.ppid)));
  const wmi = '(Get-Process WmiPrvSE -ErrorAction SilentlyContinue | ForEach-Object { $_.TotalProcessorTime.TotalMilliseconds } | Measure-Object -Sum).Sum';
  const all = WIN_PROCS.replace(' -Property ProcessId,ParentProcessId,Name,CommandLine', '');
  assert.notEqual(all, WIN_PROCS);
  const time = (q: string) => `$a = ${wmi}; foreach ($i in 1..10) { $null = $( ${q} ) }; "$(${wmi} - $a)"`;
  const r = powershell(`$null = $( ${WIN_PROCS} ); ${time(all)}; ${time(WIN_PROCS)}`);
  t.diagnostic(`WmiPrvSE CPU ms for 10 listings of ${procs.length} processes, all properties then four: ${r.stdout.trim().split(/\s+/).join(', ')}`);
});

test('w10912 (Windows): typeperf and WMI agree on the commit charge', { skip: process.platform !== 'win32' }, () => {
  const t = spawnSync('typeperf.exe', TYPEPERF_COMMIT_ARGS, { encoding: 'utf8', timeout: 30_000 });
  const got = parseTypeperfCommit(t.stdout);
  const want = parseWinCommit(powershell(WIN_COMMIT_SCRIPT).stdout);
  assert.ok(got && want, t.stdout + t.stderr);
  assert.ok(Math.abs(got.limitBytes / want.limitBytes - 1) < 0.1, `${got.limitBytes} ${want.limitBytes}`);
  assert.ok(Math.abs(got.committedBytes / want.committedBytes - 1) < 0.25, `${got.committedBytes} ${want.committedBytes}`);
});

test('w10912 (Windows): the helper, built with the in-box csc, lists what WMI lists, and faster', { skip: process.platform !== 'win32' }, async (t) => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffprocs-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'zażółć "q" \\ 日本'], { stdio: 'ignore' });
  t.after(() => {
    child.kill();
    fs.rmSync(appDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const lines: string[] = [];
  const d = realWinProcsDeps(appDir, (l) => lines.push(l));
  const exe = await d.build();
  assert.ok(exe, lines.join('\n'));
  const wmiBefore = parseWinProcs(powershell(WIN_PROCS).stdout);
  const at = performance.now();
  const r = await d.run(exe, ['procs'], 15_000);
  const ms = performance.now() - at;
  assert.equal(r.code, 0, r.stderr);
  const own = parseHelperProcs(r.stdout);
  assert.ok(own);
  const wmiAfter = parseWinProcs(powershell(WIN_PROCS).stdout);
  assert.match(own.find((p) => p.pid === child.pid)?.cmd ?? '', /zażółć .*日本/);
  assert.equal(own.find((p) => p.pid === process.pid)?.ppid, process.ppid);

  const byPid = new Map(own.map((p) => [p.pid, p]));
  const after = new Map(wmiAfter.map((p) => [p.pid, p]));
  const lasting = wmiBefore.filter((p) => after.get(p.pid)?.name === p.name);
  assert.ok(lasting.length > 20);
  const ascii = (s: string) => /^[\x20-\x7e]*$/.test(s);
  const differ = lasting.filter((p) => {
    const o = byPid.get(p.pid);
    return !o || o.ppid !== p.ppid || o.name !== p.name || (p.cmd !== p.name && ascii(o.cmd) && o.cmd.trim() !== p.cmd.trim());
  });
  assert.deepEqual(differ.map((p) => [p, byPid.get(p.pid)]), []);
  const readable = (l: typeof own) => l.filter((p) => p.cmd !== p.name).length;
  t.diagnostic(`${own.length} processes in ${ms.toFixed(0)} ms; command lines read: helper ${readable(own)}, WMI ${readable(wmiAfter)} of ${wmiAfter.length}`);

  const c = await d.run(exe, ['commit'], 15_000);
  const got = parseWinCommit(c.stdout);
  const want = parseWinCommit(powershell(WIN_COMMIT_SCRIPT).stdout);
  assert.ok(got && want, c.stdout + c.stderr);
  assert.ok(Math.abs(got.limitBytes / want.limitBytes - 1) < 0.1);
  assert.ok(Math.abs(got.committedBytes / want.committedBytes - 1) < 0.25);
  assert.notEqual((await d.run(exe, ['nonsense'], 15_000)).code, 0);
});

async function offLoop(work: () => Promise<void>): Promise<void> {
  const real = childProcess.execFile;
  const started: string[] = [];
  childProcess.execFile = ((cmd: string) => {
    started.push(cmd);
    throw new Error(`${cmd} started on the loop`);
  }) as unknown as typeof real;
  syncBuiltinESMExports();
  useSpawnThread('thread', () => {});
  try {
    await work();
    assert.deepEqual(started, []);
  } finally {
    useSpawnThread(false);
    childProcess.execFile = real;
    syncBuiltinESMExports();
  }
}

test("w9235: reading where processes run from starts no program on the daemon's own loop", () =>
  offLoop(async () => {
    const mine = (await procPlaces())?.find((p) => p.pid === process.pid)?.exe;
    assert.equal(mine && fs.realpathSync(mine), fs.realpathSync(process.execPath));
  }));

test("w9235: the daemon's cache and memory programs start off its own loop, and answer as before", () =>
  offLoop(async () => {
    const env = { ...process.env, FF_W9235: 'seen' };
    const good = await runQuietEnv(process.execPath, ['-e', 'console.log(process.env.FF_W9235)'], env);
    assert.equal(good.out.trim(), 'seen');
    assert.equal(good.error, undefined);
    const bad = await runQuiet(process.execPath, ['-e', 'console.error("why"); process.exit(3)'], 60_000);
    assert.equal(bad.error, 'why');
    assert.match((await runQuiet(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], 300)).error ?? '', /^still waiting/);
    if (process.platform === 'win32') assert.ok(((await memOfPids(process.platform, [process.pid])).get(process.pid) ?? 0) > 0);
  }));

test('w9235: the files whose one-shot programs run in the daemon call no execFile of their own', () => {
  const files = ['machine/sharedCaches.ts', 'machine/procMemory.ts', 'machine/csHelper.ts', 'machine/noFollowDelete.ts', 'machine/uvDirWin.ts', 'machine/runnerCopy.ts', 'machine/compileCacheBreaker.ts', 'server/agentPython.ts', 'server/procPlaces.ts'];
  for (const f of files) assert.doesNotMatch(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /import \{[^}]*\bexecFile\b[^}]*\} from 'node:child_process'/, f);
});
