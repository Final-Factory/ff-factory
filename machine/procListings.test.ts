import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { TYPEPERF_COMMIT_ARGS, WIN_COMMIT_SCRIPT, parseTypeperfCommit, parseWinCommit } from '../server/system.ts';
import type { StatusFile } from '../server/unityMcp.ts';
import { formatUsageSampleLine, sanitizeUsageSample } from '../shared/usageHistory.ts';
import { DaemonMeter } from './daemonMeter.ts';
import { MCP_LIST_MAX_AGE_MS, McpEditorList } from './mcpEditorList.ts';
import { listingCaller, noteListing, takeListings } from './procListings.ts';
import { WIN_PROCS, parseWinProcs, realDeps } from './unity.ts';
import type { UnityProcess } from './unitySlots.ts';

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
