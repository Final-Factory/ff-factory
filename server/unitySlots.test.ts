import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  SlotRefused,
  UnitySlots,
  acquire,
  arbiterFile,
  assess,
  callerGone,
  CALLER_WATCH_MS,
  JOB_ID,
  jobExitFile,
  jobFile,
  countsLine,
  denyFile,
  detachedSpawnOpts,
  gamePlayers,
  grantFile,
  isUnityBinary,
  isUnityHubHelper,
  main as unitySlotMain,
  parseCli,
  reqFile,
  runsIn,
  shimScripts,
  slotsDir,
  slotsPointer,
  splitArgs,
  unityProcesses,
  OVER_NOTICE_MS,
  type ArbiterDeps,
  type Place,
  type SlotRequest,
} from '../machine/unitySlots.ts';
import type { Proc } from '../machine/unity.ts';
import { fleetOf, unitySlotsLine } from '../shared/fleet.ts';
import { machineLoadLine } from './system.ts';
import { capacityLines, type Computer } from './placement.ts';
import type { Machine, MachineStats, UnitySlotsReport } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

/**
 * Unity slots (w469, docs/unity-lifecycle.md "Unity slots"): every top-level Unity process counts toward a machine's
 * max_unity, and launches outside `unity start` wait in a queue for theirs: all-or-nothing, holders first, deadlock-free,
 * freed when their process is gone.
 */

const HUB = 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.19f1\\Editor';

// BEAST's own listing, 2026-10-05 (Get-CimInstance Win32_Process): two sandbox editors, two AssetImportWorkers of
// one of them (quoted arguments, -parentPid), its ILPP runners; plus what LothDesktop had: batch builds with Burst's
// bcl.exe, game players, Unity Hub, and a script whose arguments name Unity.exe.
const WIN: Proc[] = [
  { pid: 45848, ppid: 33488, name: 'Unity.exe', cmd: `"${HUB}\\Unity.exe" -projectPath F:\\ffsb\\agent-mcp -logFile F:\\ffsb\\agent-mcp\\Logs\\sandbox-editor.log ` },
  { pid: 39248, ppid: 45848, name: 'Unity.ILPP.Runner.exe', cmd: `"${HUB}\\Data\\Tools\\BuildPipeline\\Compilation\\Unity.ILPP.Runner\\Unity.ILPP.Runner.exe" "unity-ilpp-6b68" "-name" "ILPP"` },
  { pid: 44044, ppid: 45848, name: 'Unity.exe', cmd: `"${HUB}\\Unity.exe" "-adb2" "-batchMode" "-noUpm" "-name" "AssetImportWorker4" "-projectPath" "F:/ffsb/agent-mcp" "-logFile" "Logs/AssetImportWorker4.log" "-srvPort" "57077" "-parentPid" "45848"` },
  { pid: 39704, ppid: 45848, name: 'Unity.exe', cmd: `"${HUB}\\Unity.exe" "-adb2" "-batchMode" "-noUpm" "-name" "AssetImportWorker6" "-projectPath" "F:/ffsb/agent-mcp" "-parentPid" "45848"` },
  { pid: 44300, ppid: 42068, name: 'Unity.exe', cmd: `"${HUB}\\Unity.exe" -projectPath F:\\ffsb\\mp-r2 -logFile F:\\ffsb\\mp-r2\\Logs\\sandbox-editor.log ` },
  { pid: 7000, ppid: 6000, name: 'python.exe', cmd: `python scripts\\unity_slot.py run -- "${HUB}\\Unity.exe" -batchmode -projectPath D:\\work\\ffsb\\pr-fix` },
  { pid: 7001, ppid: 7000, name: 'Unity.exe', cmd: `"${HUB}\\Unity.exe" -batchmode -quit -nographics -projectPath D:\\work\\ffsb\\pr-fix -executeMethod BuildScript.Build -logFile -` },
  { pid: 7002, ppid: 7001, name: 'bcl.exe', cmd: `"D:\\work\\ffsb\\pr-fix\\Library\\PackageCache\\com.unity.burst\\.Runtime\\bcl.exe" --platform=Windows` },
  { pid: 7003, ppid: 7001, name: 'Unity.exe', cmd: `"${HUB}\\Unity.exe" -batchMode -name AssetImportWorker0 -projectPath D:/work/ffsb/pr-fix -parentPid 7001` },
  { pid: 8000, ppid: 1, name: 'FinalFactory.exe', cmd: 'C:\\ffslots\\slot1\\player\\FinalFactory.exe -screen-fullscreen 0' },
  { pid: 8001, ppid: 1, name: 'Unity Hub.exe', cmd: '"C:\\Program Files\\Unity Hub\\Unity Hub.exe"' },
  { pid: 8002, ppid: 1, name: 'bash.exe', cmd: `bash -c '"/c/Program Files/Unity/Hub/Editor/6000.3.19f1/Editor/Unity.exe" -batchmode'` },
  // An elevated editor whose command line Windows does not show: its image name still says what it is.
  { pid: 8003, ppid: 1, name: 'Unity.exe', cmd: 'Unity.exe' },
];

const MAC_APP = '/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/MacOS/Unity';
const MAC: Proc[] = [
  { pid: 100, ppid: 1, cmd: `${MAC_APP} -projectPath /Users/ben/ffsb/sb1 -logFile /Users/ben/ffsb/sb1/Logs/sandbox-editor.log` },
  { pid: 101, ppid: 100, cmd: `${MAC_APP} -adb2 -batchMode -noUpm -name AssetImportWorker0 -projectPath /Users/ben/ffsb/sb1 -logFile Logs/AssetImportWorker0.log -srvPort 6000` },
  { pid: 102, ppid: 1, cmd: `/Volumes/Data Drive/Unity/6000.3.19f1/Unity.app/Contents/MacOS/Unity -batchmode -quit -projectPath /Users/ben/My Projects/FinalFactory -executeMethod BuildScript.Build` },
  { pid: 103, ppid: 1, cmd: `/usr/bin/python3 /Users/ben/FinalFactory/scripts/unity_slot.py run -- ${MAC_APP} -batchmode -projectPath /x` },
  { pid: 104, ppid: 1, cmd: `/bin/bash -c ${MAC_APP} -batchmode` },
  { pid: 105, ppid: 1, cmd: '/Users/ben/builds/FinalFactory.app/Contents/MacOS/FinalFactory -batchmode' },
  { pid: 106, ppid: 1, cmd: '/Applications/Unity Hub.app/Contents/MacOS/Unity Hub' },
  { pid: 107, ppid: 100, cmd: '/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/Tools/UnityShaderCompiler /x' },
  { pid: 108, ppid: 1, cmd: `${MAC_APP}Helper -x` },
];

test('unity slots: counting on Windows: editors and batch runs count; AssetImportWorkers, bcl, ILPP, players and scripts naming Unity do not', () => {
  const u = unityProcesses(WIN, 'win32');
  assert.deepEqual(
    u.map((x) => [x.pid, x.kind, x.project]),
    [
      [45848, 'interactive', 'F:\\ffsb\\agent-mcp'],
      [44300, 'interactive', 'F:\\ffsb\\mp-r2'],
      [7001, 'batch', 'D:\\work\\ffsb\\pr-fix'],
      [8003, 'interactive', undefined],
    ],
  );
  assert.deepEqual(gamePlayers(WIN, 'win32').map((p) => p.pid), [8000]);
  assert.equal(isUnityBinary({ cmd: `"${HUB}\\Unity.exe" -batchmode` }, 'win32'), true, 'no image name: the program of the command line');
  assert.equal(isUnityBinary({ cmd: `python run.py "${HUB}\\Unity.exe"` }, 'win32'), false);
  assert.deepEqual(splitArgs('"C:\\a b\\Unity.exe" "-projectPath" "D:/x y" -quit "say \\"hi\\""'), ['C:\\a b\\Unity.exe', '-projectPath', 'D:/x y', '-quit', 'say "hi"']);
});

test('unity slots: counting on macOS: the Unity binary at the start of the command line, a path with spaces too', () => {
  const u = unityProcesses(MAC, 'darwin');
  assert.deepEqual(
    u.map((x) => [x.pid, x.kind, x.project]),
    [
      [100, 'interactive', '/Users/ben/ffsb/sb1'],
      [102, 'batch', '/Users/ben/My Projects/FinalFactory'],
    ],
  );
  assert.deepEqual(gamePlayers(MAC, 'darwin').map((p) => p.pid), [105]);
});

test("unity slots: Unity Hub's own unity.exe serve is no editor (w3848)", () => {
  // LothLaptop's listing, 2026-11-09: the only Unity process, with no editor open, filled its one slot.
  const hub: Proc = { pid: 41484, ppid: 41000, name: 'unity.exe', cmd: '"C:\\Program Files\\Unity Hub\\resources\\unity.exe" serve' };
  const editor: Proc = { pid: 45848, ppid: 33488, name: 'Unity.exe', cmd: `"${HUB}\\Unity.exe" -projectPath F:\\ffsb\\agent-mcp -logFile F:\\ffsb\\agent-mcp\\Logs\\sandbox-editor.log ` };
  assert.equal(isUnityHubHelper(hub.cmd, 'win32'), true);
  assert.equal(isUnityBinary(hub, 'win32'), false);
  assert.deepEqual(unityProcesses([hub], 'win32'), []);
  assert.deepEqual(unityProcesses([hub, editor], 'win32').map((x) => [x.pid, x.kind]), [[45848, 'interactive']]);
  // Either slash, any case, and serve alone (a Hub installed elsewhere).
  assert.equal(isUnityHubHelper('"D:/apps/unity hub/Resources/Unity.exe" --hub', 'win32'), true);
  assert.equal(isUnityHubHelper('"E:\\Tools\\Hub\\unity.exe" serve', 'win32'), true);
  assert.equal(isUnityHubHelper(editor.cmd, 'win32'), false);
  assert.equal(isUnityHubHelper(`"${HUB}\\Unity.exe" -batchmode -projectPath D:\\serve`, 'win32'), false);
  // macOS: the Hub's own binary was never matched (Unity Hub.app holds no /Unity.app/), and anything under its
  // Resources folder is skipped too, should it bundle one.
  const macHub: Proc = { pid: 200, ppid: 1, cmd: '/Applications/Unity Hub.app/Contents/Resources/Unity.app/Contents/MacOS/Unity serve' };
  assert.equal(isUnityBinary({ cmd: '/Applications/Unity Hub.app/Contents/MacOS/Unity Hub' }, 'darwin'), false);
  assert.equal(isUnityBinary(macHub, 'darwin'), false);
  assert.deepEqual(unityProcesses([macHub, MAC[0]], 'darwin').map((x) => x.pid), [100]);
});

const T0 = Date.parse('2026-10-05T12:00:00Z');
let nextPid = 9000;
/** A request; its waiting process gets a pid of its own unless given (no Unity process below runs under it). */
const req = (id: string, over: Partial<SlotRequest> = {}): SlotRequest => ({ id, holder: `pid:${id}`, count: 1, pid: nextPid++, label: id, createdAt: T0, ...over });
const editorProc = (pid: number, project: string, batch = false): Proc => ({ pid, ppid: 77777, name: 'Unity.exe', cmd: `"${HUB}\\Unity.exe"${batch ? ' -batchmode' : ''} -projectPath ${project}` });

test('unity slots: each place, holder and outside process counts once, as its reservation or its processes, the larger', () => {
  const places: Place[] = [
    { holder: 'sandbox:a', path: 'D:\\work\\ffsb\\a', editorUp: true },
    { holder: 'sandbox:b', path: 'D:\\work\\ffsb\\b', editorUp: true }, // starting: no process yet, still a slot
    { holder: 'main', path: 'D:\\FinalFactory' },
  ];
  const procs: Proc[] = [
    editorProc(10, 'D:\\work\\ffsb\\a'),
    editorProc(11, 'd:/work/ffsb/a/', true), // a batch run on a's project, outside the gate: a's slot plus one
    editorProc(12, 'D:\\FinalFactory'), // the owner's own editor
    { pid: 20, ppid: 1, name: 'python.exe', cmd: 'python build.py' },
    editorProc(21, 'D:\\elsewhere', true),
    { ...editorProc(21, 'D:\\elsewhere', true), pid: 22, ppid: 20 }, // under a holder's process
    editorProc(30, 'C:\\live\\FinalFactory'), // started outside the gate, nobody's
  ];
  procs[4] = { ...procs[4], ppid: 20 };
  const a = assess({ platform: 'win32', procs, requests: [req('r20', { pid: 20, count: 1, grantedAt: T0 })], places, limit: 8, now: T0 });
  // a: 2 processes; b: 1 reserved; main: 1; the holder: 2 processes for 1 granted; outside: 1.
  assert.equal(a.used, 7);
  assert.deepEqual([...a.holders.entries()].sort(), [['main', 1], ['pid:r20', 2], ['sandbox:a', 2], ['sandbox:b', 1]]);
  assert.deepEqual(a.outside.map((x) => x.pid), [30]);
  assert.equal(countsLine(a), 'editors 7 of 8: 3 interactive, 3 batch, 1 editor start queued or booting');
  assert.equal(countsLine({ ...a, used: 8 }), 'editors 8 of 8: 3 interactive, 3 batch, 1 editor start queued or booting, 1 granted not started yet', 'a grant whose launch has no Unity yet is said apart (w1962)');
});

test('unity slots: two batch builds on a machine with one free slot run one after the other (LothDesktop, 2026-10-05)', () => {
  // Limit 3, one interactive editor and one build running: 1 free.
  const places: Place[] = [{ holder: 'sandbox:lag-lead', path: 'D:\\work\\ffsb\\lag-lead', editorUp: true }];
  const procs = [editorProc(10, 'D:\\work\\ffsb\\lag-lead'), editorProc(11, 'D:\\work\\ffsb\\ui-fix', true)];
  const first = req('b1', { pid: 501, label: 'build pr-fix', createdAt: T0 });
  const second = req('b2', { pid: 502, label: 'build bug-1553894544', createdAt: T0 + 1000 });
  let a = assess({ platform: 'win32', procs, requests: [first, second], places, limit: 3, now: T0 + 2000 });
  assert.deepEqual(a.grant, ['b1']);
  assert.deepEqual(a.waiting, [{ id: 'b2', position: 1, why: 'needs 1, 0 free (3 of 3 in use); held by sandbox:lag-lead (no request, low), batch pid 11 outside the gate' }]);
  // b1's build runs under its wrapper.
  const running = [...procs, { pid: 501, ppid: 1, name: 'python.exe', cmd: 'python' }, { ...editorProc(601, 'D:\\work\\ffsb\\pr-fix', true), ppid: 501 }];
  a = assess({ platform: 'win32', procs: running, requests: [{ ...first, grantedAt: T0 + 2000 }, second], places, limit: 3, now: T0 + 60_000 });
  assert.deepEqual(a.grant, [], 'still full');
  assert.equal(a.used, 3);
  // b1 done and released: b2's turn.
  a = assess({ platform: 'win32', procs, requests: [second], places, limit: 3, now: T0 + 30 * 60_000 });
  assert.deepEqual(a.grant, ['b2']);
});

test('unity slots: a free slot goes first to a waiter that already holds one, then to new requesters, oldest first', () => {
  const places: Place[] = [{ holder: 'sandbox:a', path: 'D:\\ffsb\\a', editorUp: true }];
  const procs = [editorProc(10, 'D:\\ffsb\\a'), editorProc(11, 'D:\\other', true)];
  const newcomer = req('n1', { createdAt: T0 });
  const holder = req('h1', { holder: 'sandbox:a', createdAt: T0 + 5000 }); // a's worker wants a batch build too
  const a = assess({ platform: 'win32', procs, requests: [newcomer, holder], places, limit: 3, now: T0 + 6000 });
  assert.deepEqual(a.grant, ['h1']);
  assert.deepEqual(a.waiting.map((w) => w.id), ['n1']);
  // A worker that stopped its editor a moment ago to build its own project in batch mode keeps its turn.
  const stopped = assess({ platform: 'win32', procs: [editorProc(11, 'D:\\other', true)], requests: [newcomer, holder], places: [{ holder: 'sandbox:a', path: 'D:\\ffsb\\a', priority: true }], limit: 2, now: T0 + 6000 });
  assert.deepEqual([stopped.grant, stopped.waiting.map((w) => w.id)], [['h1'], ['n1']]);
  // Among new requesters, the oldest; the queue stops at the first that does not fit (a peer run is not passed by singles).
  const peer = req('p1', { count: 2, createdAt: T0 });
  const single = req('s1', { createdAt: T0 + 1 });
  const b = assess({ platform: 'win32', procs: [editorProc(11, 'D:\\other', true)], requests: [peer, single], places: [], limit: 2, now: T0 + 2 });
  assert.deepEqual(b.grant, []);
  assert.deepEqual(b.waiting.map((w) => [w.id, w.why]), [['p1', 'needs 2, 1 free (1 of 2 in use); held by batch pid 11 outside the gate'], ['s1', 'behind 1 earlier request']]);
});

test('unity slots: two 2-editor peer runs on a machine with a limit of 3 never deadlock', () => {
  // All at once: the first gets both, the second waits holding nothing.
  const p1 = req('p1', { pid: 1, count: 2, createdAt: T0 });
  const p2 = req('p2', { pid: 2, count: 2, createdAt: T0 + 1 });
  let a = assess({ platform: 'win32', procs: [], requests: [p1, p2], places: [], limit: 3, now: T0 + 2 });
  assert.deepEqual([a.grant, a.waiting.map((w) => w.id), a.deny], [['p1'], ['p2'], []]);
  a = assess({ platform: 'win32', procs: [], requests: [p2], places: [], limit: 3, now: T0 + 60_000 });
  assert.deepEqual(a.grant, ['p2'], 'once p1 ends');

  // One editor at a time (a peer run that holds its host editor asks for the client's): both hold 1 and want 1 more.
  const host1 = req('h1', { pid: 1, holder: 'run1', grantedAt: T0 });
  const host2 = req('h2', { pid: 2, holder: 'run2', grantedAt: T0 });
  const more1 = req('m1', { pid: 1, holder: 'run1', createdAt: T0 + 10 });
  const more2 = req('m2', { pid: 2, holder: 'run2', createdAt: T0 + 20 });
  a = assess({ platform: 'win32', procs: [], requests: [host1, host2, more1, more2], places: [], limit: 3, now: T0 + 30 });
  assert.deepEqual([a.grant, a.waiting.map((w) => w.id), a.deny], [['m1'], ['m2'], []], 'run1 completes, run2 waits for it');

  // Each holds 1 and wants 2 more: neither can ever fit while the other holds. The newest is refused, so one finishes.
  const big1 = req('b1', { pid: 1, holder: 'run1', count: 2, createdAt: T0 + 10 });
  const big2 = req('b2', { pid: 2, holder: 'run2', count: 2, createdAt: T0 + 20 });
  a = assess({ platform: 'win32', procs: [], requests: [host1, host2, big1, big2], places: [], limit: 3, now: T0 + 30 });
  assert.deepEqual(a.grant, []);
  assert.deepEqual(a.deny.map((x) => x.id), ['b2']);
  assert.match(a.deny[0].why, /^would wait forever: every Unity slot here is held by runs that are themselves waiting for more \("b1" \(holds 1, wants 2\); this one holds 1 and wants 2\)/);
  // run2 gives up its host editor: run1 gets its two.
  a = assess({ platform: 'win32', procs: [], requests: [host1, big1], places: [], limit: 3, now: T0 + 40 });
  assert.deepEqual(a.grant, ['b1']);

  // A later waiting holder that fits goes first when everything else is held by waiters: it can finish.
  const want2 = req('w2', { pid: 1, holder: 'run1', count: 2, createdAt: T0 + 10 });
  const want1 = req('w1', { pid: 2, holder: 'run2', count: 1, createdAt: T0 + 20 });
  a = assess({ platform: 'win32', procs: [], requests: [host1, host2, want2, want1], places: [], limit: 3, now: T0 + 30 });
  assert.deepEqual([a.grant, a.deny], [['w1'], []]);
});

test('unity slots: refused at once: more than the limit, a holder asking past it, a holder waiting too long while holding', () => {
  const places: Place[] = [{ holder: 'sandbox:a', path: 'D:\\ffsb\\a', editorUp: true }];
  const a = assess({
    platform: 'win32',
    procs: [editorProc(10, 'D:\\ffsb\\a')],
    requests: [req('x4', { count: 4 }), req('xa', { holder: 'sandbox:a', count: 3 }), req('old', { holder: 'sandbox:a', count: 1, createdAt: T0 - 31 * 60_000 }), req('zero', { count: 0 })],
    places,
    limit: 3,
    now: T0,
  });
  const why = Object.fromEntries(a.deny.map((x) => [x.id, x.why]));
  assert.match(why.x4, /needs 4 Unity editors at once; this machine allows 3/);
  assert.match(why.xa, /it holds 1 \(its own process or the editor of sandbox:a\) and asks for 3 more, more than the 3 this machine allows at once/);
  assert.match(why.old, /waited 31 min while holding 1 slot\(s\)/);
  assert.match(why.zero, /asks for 0 slots/);
});

test('unity slots: over the limit by processes started outside the gate, or RAM high: nothing more starts, nothing is stopped', () => {
  const procs = [editorProc(1, 'D:\\a'), editorProc(2, 'D:\\b', true), editorProc(3, 'D:\\c', true), editorProc(4, 'D:\\d', true)];
  const a = assess({ platform: 'win32', procs, requests: [req('r1')], places: [], limit: 3, now: T0 });
  assert.equal(a.overLimit, true);
  assert.equal(countsLine(a), 'editors 4 of 3: 1 interactive, 3 batch');
  assert.deepEqual(a.grant, []);
  assert.equal(a.waiting[0].why, 'needs 1, 0 free (4 of 3 in use); held by interactive pid 1 outside the gate, batch pid 2 outside the gate, batch pid 3 outside the gate, batch pid 4 outside the gate');
  const r = assess({ platform: 'win32', procs: [], requests: [req('r1')], places: [], limit: 3, now: T0, ramPct: 90 });
  assert.deepEqual(r.grant, []);
  assert.equal(r.waiting[0].why, 'RAM 90% used; new Unity launches wait below 85%');
  // No limit configured (a main-clone Mac): counted, never held up, not even by RAM.
  assert.deepEqual(assess({ platform: 'darwin', procs: [], requests: [req('r1', { count: 5 })], places: [], now: T0, ramPct: 95 }).grant, ['r1']);
});

// ---------------------------------------------------------------- the mailbox, the arbiter and the client, on disk

function arbiter(t: { after: (fn: () => void) => void }, over: Partial<ArbiterDeps> & { procs?: () => Promise<Proc[]> } = {}) {
  const dir = tmpDir('ff-slots-', t);
  const events: string[] = [];
  const dead = new Set<number>();
  const slots = new UnitySlots({
    dir,
    platform: 'win32',
    procs: async () => [],
    alive: (pid) => !dead.has(pid),
    now: () => Date.now(),
    limit: () => 1,
    places: () => [],
    ramPct: () => undefined,
    onEvent: (e) => events.push(e),
    ...over,
  });
  // The daemon looks every few seconds; here every 10 ms, so a waiting client is answered.
  const timer = setInterval(() => void slots.tick().catch(() => undefined), 10);
  t.after(() => clearInterval(timer));
  return { dir, slots, events, dead };
}

const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

const client = (dir: string, pid: number, said: string[] = []) => ({ dir, pid, now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), say: (l: string) => said.push(l) });

test('unity slots: a client waits in the queue for its slot and gets it when the holder releases; the arbiter file says who waits', async (t) => {
  const { dir, slots } = arbiter(t);
  await slots.tick();
  const said: string[] = [];
  const one = await acquire(client(dir, 111), { count: 1, label: 'build pr-fix', holder: 'sandbox:a', pollMs: 10 });
  assert.ok(one.id && !one.ungated);
  const box: { second?: Awaited<ReturnType<typeof acquire>> } = {};
  // Another run of the same sandbox: it waits for the first, it is not refused as one run holding while it waits.
  const waiting = acquire(client(dir, 222, said), { count: 1, label: 'build ui-fix', holder: 'sandbox:a', pollMs: 10 }).then((h) => (box.second = h));
  // The first had no grant until the arbiter looked; the second is now in the queue behind it.
  for (let i = 0; i < 20 && !said.length; i++) {
    await slots.tick();
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(box.second === undefined, true, "still waiting");
  assert.match(said.join('\n'), /waiting for 1 Unity slot\(s\): position 1 of 1, needs 1, 0 free \(1 of 1 in use\); held by "build pr-fix" \(sandbox:a, low\); editors 1 of 1/);
  const file = JSON.parse(fs.readFileSync(arbiterFile(dir), 'utf8'));
  assert.deepEqual(file.granted.map((g: { label: string }) => g.label), ['build pr-fix']);
  one.stop();
  for (let i = 0; i < 50 && !box.second; i++) {
    await slots.tick();
    await new Promise((r) => setTimeout(r, 15));
  }
  await waiting;
  assert.ok(box.second?.id);
  assert.deepEqual(slots.report()!.granted.map((g) => g.label), ['build ui-fix']);
  box.second!.stop();
});

test('unity slots: a crashed holder (process gone) or a silent one (no heartbeat) has its slots freed and the orchestrator told', async (t) => {
  // A stale limit no stall of a loaded runner reaches: with 200 ms the background tick freed the crash holder as silent
  // before it was looked at (Windows CI, w636). The silent one is made stale by its file's time, not by waiting.
  const { dir, slots, events, dead } = arbiter(t, { staleMs: 60_000 });
  await slots.tick();
  const crash = await (async () => {
    const p = acquire(client(dir, 4242), { count: 1, label: 'peer run', pollMs: 5, heartbeatMs: 60_000 });
    await new Promise((r) => setTimeout(r, 20));
    await slots.tick();
    return p;
  })();
  assert.ok(fs.existsSync(grantFile(dir, crash.id!)));
  dead.add(4242);
  // Twice, as below: the first may join a look under way that found the holder alive (w11596).
  await slots.tick();
  await slots.tick();
  assert.equal(fs.existsSync(reqFile(dir, crash.id!)), false);
  assert.equal(fs.existsSync(grantFile(dir, crash.id!)), false);
  assert.match(events.join('\n'), /freed 1 Unity slot\(s\) of "peer run" \(pid:4242\): its process 4242 is gone/);
  // Alive but silent (suspended, or a pid reused): its file goes stale.
  const silent = await (async () => {
    const p = acquire(client(dir, process.pid), { count: 1, label: 'stuck build', pollMs: 5, heartbeatMs: 60_000 });
    await new Promise((r) => setTimeout(r, 20));
    await slots.tick();
    return p;
  })();
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(reqFile(dir, silent.id!), old, old);
  // The first may join a look under way that read the mailbox before the aging (w6695: its writes are awaited); the
  // second is a look begun after it.
  await slots.tick();
  await slots.tick();
  assert.equal(fs.existsSync(reqFile(dir, silent.id!)), false);
  assert.match(events.at(-1)!, /freed 1 Unity slot\(s\) of "stuck build" .*no heartbeat for \d+ s/);
  assert.equal(slots.report()!.used, 0);
});

test('unity slots: a waiter whose request the arbiter dropped (silent while suspended) files it again and still gets its slot', { timeout: 10_000 }, async (t) => {
  // The stale limit far above any stall (with 200 ms a loaded runner's stall freed the holder too), and the waiter's
  // heartbeat off for the test (it is the one suspended): with a 20 ms heartbeat its touch could undo the aging below
  // before the arbiter looked, and it never asked again (w636, 2 of 40 under load).
  const { dir, slots } = arbiter(t, { staleMs: 60_000 });
  await slots.tick();
  const one = await acquire(client(dir, 111), { count: 1, label: 'build pr-fix', pollMs: 5, heartbeatMs: 20 });
  const said: string[] = [];
  const box: { second?: Awaited<ReturnType<typeof acquire>> } = {};
  const waiting = acquire(client(dir, process.pid, said), { count: 1, label: 'warm slot1', pollMs: 5, heartbeatMs: 600_000 }).then((h) => (box.second = h));
  let id = '';
  for (let i = 0; i < 100 && !id; i++) {
    id = fs.readdirSync(dir).map((f) => /^req-(.+)\.json$/.exec(f)?.[1] ?? '').find((x) => x && x !== one.id) ?? '';
    await settle(5);
  }
  assert.ok(id, 'the waiter filed its request');
  const first = JSON.parse(fs.readFileSync(reqFile(dir, id), 'utf8'));
  // Suspended past the stale limit: the arbiter drops the request, the waiter (resumed) files it again.
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(reqFile(dir, id), old, old);
  for (let i = 0; i < 100 && !said.some((l) => /asked again/.test(l)); i++) await settle(5);
  assert.match(said.join('\n'), new RegExp(`the request for 1 Unity slot\\(s\\) was gone from the mailbox; asked again \\(${id}\\)`));
  assert.equal(JSON.parse(fs.readFileSync(reqFile(dir, id), 'utf8')).createdAt, first.createdAt, 'it keeps its place in the queue');
  assert.equal(box.second === undefined, true, 'still waiting behind the holder');
  one.stop();
  await waiting;
  assert.equal(box.second?.id, id);
  // The look that granted it may still be finishing (w6695: its writes are awaited, so the client can see its grant file
  // before the look records it): tick() joins a look under way.
  await slots.tick();
  assert.deepEqual(slots.report()!.granted.map((g) => g.label), ['warm slot1']);
  box.second!.stop();
});

test('unity slots: a refused request ends the client with the reason; no arbiter on the machine means no gate', async (t) => {
  const { dir, slots } = arbiter(t, { limit: () => 2 });
  await slots.tick();
  const p = acquire(client(dir, process.pid), { count: 3, label: 'three editors', pollMs: 5 });
  p.catch(() => undefined); // refused before assert.rejects looks
  await assert.rejects(p, (e: Error) => e instanceof SlotRefused && /refused: needs 3 Unity editors at once; this machine allows 2/.test(e.message));
  assert.equal(fs.readdirSync(dir).filter((f) => /^(req|grant|deny)-/.test(f)).length, 0, 'the client removed its files');
  const empty = tmpDir('ff-noarb-', t);
  const said: string[] = [];
  const h = await acquire(client(empty, process.pid, said), { count: 1, label: 'x' });
  assert.match(h.ungated!, /no slot arbiter on this machine/);
  assert.match(said[0], /running without a slot/);
});

test('unity slots: `unity start` takes a slot by the same rule: refused behind waiting launches or over the limit, with the counts', async (t) => {
  let procs: Proc[] = [];
  const { dir, slots } = arbiter(t, { limit: () => 2, procs: async () => procs });
  procs = [editorProc(1, 'D:\\ffsb\\a')];
  assert.equal(await slots.startRefusal('sandbox:b'), undefined, 'one free, nobody waiting');
  // A peer run waits for 2: an editor start may not take the slot it waits for.
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(reqFile(dir, 'peer1'), JSON.stringify({ v: 1, id: 'peer1', pid: process.pid, holder: 'pid:1', count: 2, label: 'paired audit', createdAt: new Date().toISOString() }));
  assert.match((await slots.startRefusal('sandbox:b'))!, /^not started: behind 1 earlier request; editors 1 of 2: 1 interactive, 0 batch; 1 launch\(es\) wait ahead of it\. Try again once one ends/);
  fs.rmSync(reqFile(dir, 'peer1'));
  procs = [editorProc(1, 'D:\\a'), editorProc(2, 'D:\\b', true), editorProc(3, 'D:\\c', true)];
  assert.match((await slots.startRefusal('sandbox:b'))!, /^not started: needs 1, 0 free \(3 of 2 in use\); held by interactive pid 1 outside the gate, batch pid 2 outside the gate, batch pid 3 outside the gate; editors 3 of 2: 1 interactive, 2 batch/);
  assert.equal(slots.line(), 'editors 3 of 2: 1 interactive, 2 batch; OVER LIMIT: nothing more starts until it drops');
  assert.equal(denyFile(dir, 'x').endsWith('deny-x.json'), true);
});

test('unity slots: tells the orchestrator once when the machine stays over its limit for 15 s, and when it is back', async (t) => {
  let procs: Proc[] = [editorProc(1, 'D:\\ffsb\\a'), editorProc(2, 'D:\\nightly\\FinalFactory', true)];
  let clock = Date.now();
  const { slots, events } = arbiter(t, { limit: () => 1, procs: async () => procs, now: () => clock });
  await slots.tick();
  await slots.tick();
  // w5324: an editor that quits is counted outside for a few seconds (LothDesktop 17:52Z): not told before OVER_NOTICE_MS.
  assert.equal(events.length, 0);
  clock += OVER_NOTICE_MS;
  await slots.tick();
  await slots.tick();
  assert.equal(events.length, 1);
  assert.match(events[0], /^Unity editors 2 of 1: 1 interactive, 1 batch on this machine: over its limit\. Nothing more is granted .*nothing is stopped\. Started outside the slot gate: interactive a, batch FinalFactory\.$/);
  procs = [editorProc(1, 'D:\\ffsb\\a')];
  await slots.tick();
  assert.equal(events[1], 'Unity back within its limit on this machine: editors 1 of 1: 1 interactive, 0 batch.');
});

test('unity slots: the CLI: run waits, runs and releases; a second run waits for the first (real processes)', { timeout: 60_000 }, async (t) => {
  const { dir, slots } = arbiter(t, { limit: () => 1 });
  await slots.tick();
  const timer = setInterval(() => void slots.tick(), 40);
  t.after(() => clearInterval(timer));
  const script = path.join(import.meta.dirname, '..', 'machine', 'unitySlots.ts');
  const log = path.join(dir, 'order.log');
  const go = path.join(dir, 'go');
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split(' ')) : []);
  const waitFor = async (what: string, cond: () => boolean) => {
    const end = Date.now() + 30_000;
    while (!cond()) {
      if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
      await settle(20);
    }
  };
  // Each job runs until the test says go (at most 60 s, should the test fail first). The second is started once the
  // first runs (a fixed head start lost to a slow process start on Windows CI: the second asked first, w636), and the
  // first ends only once the second waits for it.
  const job = (name: string) =>
    new Promise<number>((resolve) => {
      const body = `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)},'${name} start '+Date.now()+'\\n');const cap=Date.now()+60000;const i=setInterval(()=>{if(fs.existsSync(${JSON.stringify(go)})||Date.now()>cap){clearInterval(i);fs.appendFileSync(${JSON.stringify(log)},'${name} end '+Date.now()+'\\n')}},10)`;
      const c = spawn(process.execPath, [script, 'run', '--label', name, '--', process.execPath, '-e', body], { env: { ...process.env, FF_UNITY_SLOTS: dir, FF_BENCH_TICKETS: 'off', FF_WORKER_ROOT: '', FF_SESSION_ID: `sess-${name}` }, stdio: 'ignore' });
      c.on('exit', (code) => resolve(code ?? -1));
    });
  const a = job('first');
  await waitFor('the first run to start', () => lines().length > 0);
  const b = job('second');
  await waitFor('the second run to wait', () => slots.report()?.waiting.some((w) => w.label === 'second') ?? false);
  assert.deepEqual(slots.report()!.granted.map((g) => g.label), ['first']);
  // w1949: the waiting run names its worker's session and its place, so the ledger shows that worker's request Blocked.
  const waiting = slots.report()!.waiting.find((w) => w.label === 'second')!;
  assert.deepEqual([waiting.session, waiting.position], ['sess-second', 1]);
  fs.writeFileSync(go, '');
  assert.deepEqual(await Promise.all([a, b]), [0, 0]);
  const done = lines();
  assert.deepEqual(done.map((l) => `${l[0]} ${l[1]}`), ['first start', 'first end', 'second start', 'second end'], 'one after the other');
  assert.ok(Number(done[2][2]) >= Number(done[1][2]));
});

test('unity slots: CLI arguments, the shims and the mailbox folder', () => {
  assert.deepEqual(parseCli(['run', '--count', '2', '--label', 'paired audit', '--', 'bash', 'audit.sh', '--fast']).o.rest, ['bash', 'audit.sh', '--fast']);
  assert.equal(parseCli(['acquire', '-n', '2']).o.count, 2);
  assert.throws(() => parseCli(['run', '--count', 'two']), /--count takes a number, not "two"/);
  const s = shimScripts('C:\\Program Files\\nodejs\\node.exe', [], 'C:\\Users\\x\\.ff-factory\\app\\machine\\unitySlots.ts');
  assert.equal(s.sh.split('\n')[2], 'exec "C:/Program Files/nodejs/node.exe" "C:/Users/x/.ff-factory/app/machine/unitySlots.ts" "$@"');
  assert.match(s.cmd, /^@echo off\r\n.*\r\n"C:\\Program Files\\nodejs\\node\.exe" "C:\\Users\\x\\\.ff-factory\\app\\machine\\unitySlots\.ts" %\*\r\n$/s);
  assert.equal(slotsDir({}, '/home/u'), path.join('/home/u', '.ff-factory', 'unity-slots'));
  assert.equal(slotsDir({ FF_UNITY_SLOTS: '/tmp/s' }, '/home/u'), '/tmp/s');
});

test('unity slots: a worker-root install\'s mailbox is found through its pointer by scripts outside the daemon', (t) => {
  const home = tmpDir('ff-slothome-', t);
  const rootSlots = path.join(home, 'ff-worker', 'daemon', 'unity-slots');
  fs.mkdirSync(path.dirname(slotsPointer(home)), { recursive: true });
  fs.writeFileSync(slotsPointer(home), JSON.stringify({ dir: rootSlots }));
  assert.equal(slotsDir({}, home), path.join(home, '.ff-factory', 'unity-slots'), 'a pointer to a folder that is gone (an uninstalled root) is ignored');
  fs.mkdirSync(rootSlots, { recursive: true });
  assert.equal(slotsDir({}, home), rootSlots, 'the nightly harness and a build by hand find the root\'s mailbox');
  assert.equal(slotsDir({ FF_UNITY_SLOTS: '/tmp/s' }, home), '/tmp/s', "an agent's own FF_UNITY_SLOTS wins");
  // w5377: the mailbox inside the worker root, found from FF_WORKER_ROOT before the pointer, once it exists.
  const root = path.join(home, 'ffw');
  assert.equal(slotsDir({ FF_WORKER_ROOT: root }, home), rootSlots, 'no <root>/unity-slots yet: the pointer');
  fs.mkdirSync(path.join(root, 'unity-slots'), { recursive: true });
  assert.equal(slotsDir({ FF_WORKER_ROOT: root }, home), path.join(root, 'unity-slots'));
  assert.equal(slotsDir({ FF_WORKER_ROOT: root, FF_UNITY_SLOTS: '/tmp/s' }, home), '/tmp/s');
});

test('unity slots: system_status, the Capacity block and the dashboard say "editors 4 of 3: 1 interactive, 3 batch"', () => {
  const report: UnitySlotsReport = {
    limit: 3,
    used: 4,
    interactive: 1,
    batch: 3,
    outside: 3,
    players: 2,
    overLimit: true,
    ramPct: 98,
    ramLimitPct: 85,
    waiting: [{ label: 'build bug-1553894544', count: 1, holder: 'sandbox:bug-1553894544', since: '2026-10-05T12:00:00.000Z', why: 'needs 1, 0 free (4 of 3 in use)' }],
    granted: [],
    at: '2026-10-05T12:00:00.000Z',
  };
  const line = 'editors 4 of 3: 1 interactive, 3 batch; OVER LIMIT: nothing more starts until it drops; 1 waiting ("build bug-1553894544" for 1); RAM 98%: new launches wait below 85%; 2 game players (not counted)';
  assert.equal(unitySlotsLine(report), line);
  const GB = 1024 ** 3;
  const stats: MachineStats = { hostname: 'LothDesktop', platform: 'win32', cpuModel: 'Ryzen', cpuCount: 32, loadPct: 100, memTotalBytes: 64 * GB, memFreeBytes: 1 * GB, at: report.at, unity: report };
  assert.match(machineLoadLine({ id: 'lothdesktop' }, stats, true), new RegExp(`; Unity ${line.replace(/[()]/g, '\\$&')}$`));
  const loth: Computer = { id: 'lothdesktop', online: true, live: 3, midTurn: 3, maxAgents: 6, sandboxes: 3, maxSandboxes: 3, freeSandboxes: 0, memUsedBytes: 63 * GB, memTotalBytes: 64 * GB, editors: 4, maxEditors: 3, editorsDetail: line.replace(/^editors \d+ of \S+: /, '') };
  assert.match(capacityLines([loth]).join('\n'), /editors 4 of 3: 1 interactive, 3 batch; OVER LIMIT/);
  const m = { id: 'lothdesktop', online: true, sandboxRoot: 'D:\\work\\ffsb', maxUnity: 3, sandboxes: [], sessionIds: [] } as unknown as Machine;
  const [, pc] = fleetOf({ sessions: [], machines: [m], machineStats: { lothdesktop: stats } });
  assert.deepEqual([pc.editors, pc.editorLimit], [4, 3], 'the dashboard counts every Unity process, not only sandbox editors');
});

test('unity slots: a second arbiter answering the same mailbox is reported once (a hung test daemon granted BEAST\'s slots, w469)', async (t) => {
  // Both looked by hand, one at a time, as two daemons' looks on a real machine (the helper's 10 ms timer would run looks
  // of the first in this process between them; w6695: its arbiter.json write is awaited).
  const dir = tmpDir('ff-slots-', t);
  const events: string[] = [];
  const slots = new UnitySlots({ dir, platform: 'win32', procs: async () => [], alive: () => true, now: () => Date.now(), limit: () => 1, places: () => [], ramPct: () => undefined, onEvent: (e) => void events.push(e) });
  await slots.tick();
  const rogue = new UnitySlots({ dir, platform: 'win32', procs: async () => [], alive: () => true, now: () => Date.now(), limit: () => undefined, places: () => [], ramPct: () => undefined, machine: 'mx' });
  await rogue.tick();
  await slots.tick();
  await rogue.tick();
  await slots.tick();
  const told = events.filter((e) => e.startsWith('another process'));
  assert.equal(told.length, 1, 'once per arbiter');
  assert.match(told[0], /another process \(pid \d+, machine "mx", started [^)]+\) is answering this machine's Unity slots mailbox .* too, so launches may be granted past the limit/);
});

test("w1918: of two daemons of one machine on one mailbox, the older ends for the newer (LothLaptop had three); another machine's or one that does not say when it started is only reported", async (t) => {
  const dir = tmpDir('ff-slots-', t);
  const yielded: string[] = [];
  const events: string[] = [];
  const mk = (name: string, machine: string, startedAt?: number) =>
    new UnitySlots({ dir, platform: 'win32', procs: async () => [], alive: () => true, now: () => Date.now(), limit: () => 1, places: () => [], ramPct: () => undefined, machine, ...(startedAt !== undefined ? { startedAt } : {}), onNewerTwin: (pid) => void yielded.push(`${name}:${pid}`), onEvent: (e) => void events.push(`${name}: ${e}`) });
  const old = mk('old', 'lothlaptop', 1_000);
  const fresh = mk('new', 'lothlaptop', 2_000);
  for (let i = 0; i < 3; i++) {
    await old.tick();
    await fresh.tick();
  }
  assert.deepEqual(yielded, [`old:${process.pid}`], 'the older one ends, once; the newer one never');
  assert.ok(events.some((e) => e.startsWith('new: another process') && /started 1970-01-01T00:00:01/.test(e)), events.join('\n'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'arbiter.json'), 'utf8')).startedAt, new Date(2_000).toISOString(), 'the newer one keeps writing the mailbox');

  // Another machine's daemon on this home folder: reported, nobody ends.
  yielded.length = 0;
  const other = mk('other', 'm3', 3_000);
  await other.tick();
  await fresh.tick();
  assert.deepEqual(yielded, []);
  assert.ok(events.some((e) => e.startsWith('new: another process') && /machine "m3"/.test(e)));
});

test('w1874: callerGone: Linux reads the parent live (reparented: gone); a Mac or Windows asks whether the caller is alive', () => {
  assert.equal(callerGone(500, 'linux', () => 500, () => false), false, 'the same parent: there');
  assert.equal(callerGone(500, 'linux', () => 1, () => true), true, 'reparented to init');
  assert.equal(callerGone(500, 'linux', () => 9212, () => true), true, 'reparented to a user systemd (biscuit pid 2460427)');
  assert.equal(callerGone(500, 'linux', () => undefined, () => false), true, 'no /proc: falls back to the pid');
  assert.equal(callerGone(500, 'darwin', () => 1, () => true), false, 'a Mac never reads /proc');
  assert.equal(callerGone(500, 'win32', () => undefined, () => false), true);
  assert.equal(callerGone(1, 'linux', () => 1, () => true), false, 'started by init itself: nothing to watch');
});

test('w1874: a run records its session in the mailbox, read back by runsIn', async (t) => {
  const { dir, slots } = arbiter(t, { limit: () => 2 });
  await slots.tick();
  const timer = setInterval(() => void slots.tick(), 40);
  t.after(() => clearInterval(timer));
  const d = { dir, pid: process.pid, now: () => Date.now(), sleep: async (ms: number) => void (await settle(ms)), say: () => undefined };
  const h = await acquire(d, { count: 1, label: 'w1789 bench build A-dev', session: 'cc1272a4', pollMs: 20 });
  t.after(() => h.stop());
  assert.deepEqual(runsIn(dir), [{ pid: process.pid, session: 'cc1272a4', priority: 'low' }]);
  const h2 = await acquire({ ...d, pid: process.pid + 1 }, { count: 1, label: 'no session', pollMs: 20 }).catch(() => undefined);
  t.after(() => h2?.stop());
  assert.deepEqual(runsIn(dir).sort((a, b) => a.pid - b.pid), [{ pid: process.pid, session: 'cc1272a4', priority: 'low' }, { pid: process.pid + 1 }]);
  assert.deepEqual(runsIn(path.join(dir, 'missing')), []);
});

test('w1874: a run whose caller is killed ends its command (the biscuit wrapper that outlived its worker\'s shell; real processes)', { timeout: 60_000, skip: process.platform === 'win32' ? 'Windows ends the tree with the task' : false }, async () => {
  const dir = tmpDir('ff-orphan-');
  const script = path.join(import.meta.dirname, '..', 'machine', 'unitySlots.ts');
  const jobPid = path.join(dir, 'job.pid');
  const callerPid = path.join(dir, 'caller.pid');
  // The command stands in for a batch Unity: it runs until killed (60 s at most, should the test fail first).
  const body = `require('fs').writeFileSync(${JSON.stringify(jobPid)},String(process.pid));setTimeout(()=>{},60000)`;
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FF_')));
  env.FF_BENCH_TICKETS = 'off';
  // No arbiter in the mailbox: the run goes ungated at once.
  const callerBody = `const c=require('child_process').spawn(process.execPath,${JSON.stringify([script, 'run', '--dir', dir, '--', process.execPath, '-e', body])},{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(callerPid)},String(process.pid));setTimeout(()=>{},60000)`;
  const caller = spawn(process.execPath, ['-e', callerBody], { stdio: 'ignore', env });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitFor = async (what: string, cond: () => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
      await settle(50);
    }
  };
  try {
    await waitFor('the command to start', () => fs.existsSync(jobPid) && fs.readFileSync(jobPid, 'utf8').length > 0, 30_000);
    const job = Number(fs.readFileSync(jobPid, 'utf8'));
    assert.ok(alive(job));
    caller.kill('SIGKILL'); // no signal reaches the wrapper: it is left under init, as on biscuit
    await waitFor('the command to end once its caller is gone', () => !alive(job), 15_000);
  } finally {
    caller.kill('SIGKILL');
    if (fs.existsSync(jobPid)) {
      const job = Number(fs.readFileSync(jobPid, 'utf8'));
      if (job && alive(job)) process.kill(job, 'SIGKILL');
    }
  }
});

test('w4740: run --detach survives its task being killed while it queues; wait gives the output and exit code (real processes)', { timeout: 60_000, skip: process.platform === 'win32' ? 'process groups: the Linux and Mac case' : false }, async (t) => {
  const { dir, slots } = arbiter(t);
  await slots.tick();
  const script = path.join(import.meta.dirname, '..', 'machine', 'unitySlots.ts');
  const log = path.join(dir, 'run.log');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FF_')));
  env.FF_BENCH_TICKETS = 'off';
  // w5616: a session's TMPDIR (ffa-<id>) holds its job files, whatever TMPDIR the test runner has.
  env.TMPDIR = path.join(dir, 'ffa-w4740');
  fs.mkdirSync(env.TMPDIR, { recursive: true });
  const cli = (args: string[]) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn(process.execPath, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      c.stdout.on('data', (b) => (out += b));
      c.stderr.on('data', (b) => (out += b));
      c.on('exit', (code) => resolve({ code, out }));
    });
  // The machine's one slot is held (the queue the build waited in on LothDesktop), and freed later in the test.
  const holder = await acquire(client(dir, process.pid), { count: 1, label: 'an editor', holder: 'sandbox:other', pollMs: 10 });
  assert.ok(holder.id);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // The background task: a shell in a process group of its own (Claude Code's task), which starts the detached run.
  const body = `console.log('built');process.exit(3)`;
  const taskCmd = `"${process.execPath}" "${script}" run --detach --log "${log}" --dir "${dir}" --label w4740 -- "${process.execPath}" -e "${body}" > "${dir}/id.txt"; sleep 60`;
  const task = spawn('sh', ['-c', taskCmd], { env, stdio: 'ignore', detached: true });
  try {
    const end = Date.now() + 20_000;
    while (!(fs.existsSync(path.join(dir, 'id.txt')) && fs.readFileSync(path.join(dir, 'id.txt'), 'utf8').trim())) {
      if (Date.now() > end) assert.fail('run --detach printed no job id');
      await settle(50);
    }
    const id = fs.readFileSync(path.join(dir, 'id.txt'), 'utf8').trim();
    assert.match(id, JOB_ID);
    const job = JSON.parse(fs.readFileSync(jobFile(dir, id, env), 'utf8'));
    assert.equal(path.dirname(jobFile(dir, id, env)), path.join(env.TMPDIR, 'unity-slot-jobs'));
    await settle(500);
    assert.ok(alive(job.pid), 'the job waits in the queue');
    process.kill(-task.pid!, 'SIGKILL'); // the 2 h limit: the task's whole group, hard
    await settle(2 * CALLER_WATCH_MS + 500);
    assert.ok(alive(job.pid), 'the queued run outlives its task');
    assert.ok(!fs.existsSync(jobExitFile(dir, id, env)), 'and has not run yet');
    holder.stop(); // the slot frees: the run goes
    const first = await cli(['wait', id, '--dir', dir]);
    assert.equal(first.code, 3, first.out);
    assert.match(first.out, /built/);
    // A wait run again (its own task cut off) gives the same answer.
    assert.equal((await cli(['wait', id, '--dir', dir])).code, 3);
    assert.equal((await cli(['wait', 'zzzzzzzz-j-000000', '--dir', dir])).code !== 0, true, 'an unknown job is an error');
  } finally {
    holder.stop();
    try {
      process.kill(-task.pid!, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
});

// w5616: job files of `run --detach` are in the session's own temp (a folder the slot owns), else in <slots>/jobs.
const jobsEnv = (tmp: string | undefined): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FF_') && !/^(TMPDIR|TEMP|TMP)$/.test(k)));
  env.FF_BENCH_TICKETS = 'off';
  if (tmp) Object.assign(env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  return env;
};

async function detachedJob(t: { after: (fn: () => void) => void }, dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const log = path.join(dir, 'detached.log');
  const out = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write; // the job id it prints
  try {
    assert.equal(await unitySlotMain(['run', '--detach', '--log', log, '--dir', dir, '--', process.execPath, '-e', 'setTimeout(()=>{},1000)'], env), 0);
  } finally {
    process.stdout.write = out;
  }
  t.after(() => {
    for (const d of [path.join(env.TMPDIR ?? '', 'unity-slot-jobs'), path.join(dir, 'jobs')])
      for (const f of fs.existsSync(d) ? fs.readdirSync(d).filter((n) => /^job-.*\.json$/.test(n) && !n.includes('.exit.')) : []) {
        try {
          process.kill(JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')).pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
  });
}

test('w5616: run --detach writes its job file in the session temp (ffa-<id>), and in <slots>/jobs with no session temp', async (t) => {
  const dir = tmpDir('ff-slots-jobs-', t);
  const own = path.join(dir, 'temp', 'ffa-abc12345');
  fs.mkdirSync(own, { recursive: true });
  await detachedJob(t, dir, jobsEnv(own));
  const mine = fs.readdirSync(path.join(own, 'unity-slot-jobs'));
  assert.equal(mine.filter((n) => /^job-.*-j-[0-9a-f]{6}\.json$/.test(n)).length, 1, mine.join());
  assert.ok(!fs.existsSync(path.join(dir, 'jobs')), 'nothing in the folder every slot wrote');

  const shared = path.join(dir, 'temp', 'shared');
  fs.mkdirSync(shared, { recursive: true });
  await detachedJob(t, dir, jobsEnv(shared));
  assert.equal(fs.readdirSync(path.join(dir, 'jobs')).filter((n) => /\.json$/.test(n)).length, 1);
  assert.ok(!fs.existsSync(path.join(shared, 'unity-slot-jobs')), 'a shared temp folder is no session folder');
});

test('w5616: wait finds a job the session folder lacks in <slots>/jobs (started before the update), prefers the session folder, and names both folders when it finds none', async (t) => {
  const dir = tmpDir('ff-slots-wait-', t);
  const own = path.join(dir, 'temp', 'ffa-abc12345');
  fs.mkdirSync(own, { recursive: true });
  const env = jobsEnv(own);
  const log = path.join(dir, 'job.log');
  fs.writeFileSync(log, 'built\n');
  const put = (where: string, id: string, code: number) => {
    fs.mkdirSync(where, { recursive: true });
    fs.writeFileSync(path.join(where, `job-${id}.json`), JSON.stringify({ id, pid: 999999, label: 'x', log, started: new Date().toISOString() }));
    fs.writeFileSync(path.join(where, `job-${id}.exit.json`), JSON.stringify({ code, ended: new Date().toISOString() }));
  };
  const legacy = 'abcdef-j-aaaaaa';
  const both = 'abcdef-j-bbbbbb';
  put(path.join(dir, 'jobs'), legacy, 7);
  put(path.join(dir, 'jobs'), both, 7);
  put(path.join(own, 'unity-slot-jobs'), both, 5);
  const quiet = async (id: string) => {
    const err = process.stderr.write.bind(process.stderr);
    const out = process.stdout.write.bind(process.stdout);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      return await unitySlotMain(['wait', id, '--dir', dir], env);
    } finally {
      process.stderr.write = err;
      process.stdout.write = out;
    }
  };
  assert.equal(await quiet(legacy), 7, 'a legacy job');
  assert.equal(await quiet(both), 5, 'the session folder first');
  await assert.rejects(quiet('abcdef-j-cccccc'), (e: Error) => e.message.includes(path.join(own, 'unity-slot-jobs')) && e.message.includes(path.join(dir, 'jobs')));
});

test('w4775: a sandbox run whose Unity lost its parent chain is counted once, not as its grant and its place both (lothdesktop, 2026-11-19 11:29:55Z: "editors 4 of 3: 1 interactive, 2 batch, 1 granted not started yet")', () => {
  const places: Place[] = [
    { holder: 'sandbox:slot1', path: 'V:\\ffw\\sandboxes\\slot1' },
    { holder: 'sandbox:slot2', path: 'V:\\ffw\\sandboxes\\slot2' },
    { holder: 'sandbox:slot3', path: 'V:\\ffw\\sandboxes\\slot3', editorUp: true },
  ];
  const player = req('p1', { holder: 'sandbox:slot1', pid: 900, label: 'w4764 HEAD player', grantedAt: T0 });
  const build = req('p2', { holder: 'sandbox:slot2', pid: 901, label: 'build_player win 2aaac183', grantedAt: T0 });
  const procs: Proc[] = [
    editorProc(10, 'V:\\ffw\\sandboxes\\slot3'),
    { ...editorProc(11, 'V:\\ffw\\sandboxes\\slot2', true), ppid: 901 },
    // slot1's build Unity under `env`: its parent is not the run's process, so only its project ties it to slot1.
    { ...editorProc(12, 'V:\\ffw\\sandboxes\\slot1', true), ppid: 4321 },
  ];
  const a = assess({ platform: 'win32', procs, requests: [player, build], places, limit: 3, now: T0 + 60_000 });
  assert.equal(a.used, 3);
  assert.equal(countsLine(a), 'editors 3 of 3: 1 interactive, 2 batch');
  assert.deepEqual([...a.holders.entries()].sort(), [['sandbox:slot1', 1], ['sandbox:slot2', 1], ['sandbox:slot3', 1]]);
  // An interactive editor on the place is the place's, as before: a grant with no Unity yet still holds its slot.
  const own = assess({ platform: 'win32', procs: [editorProc(10, 'V:\\ffw\\sandboxes\\slot3'), editorProc(13, 'V:\\ffw\\sandboxes\\slot1')], requests: [player], places, limit: 3, now: T0 + 60_000 });
  assert.equal(own.used, 3, 'slot1 interactive editor, its grant not started yet, slot3');
});

test('w6414: a grant hook that throws or would refuse changes nothing: the grant is written, and a deny in the same tick too', async (t) => {
  for (const hook of ['throws', 'would refuse'] as const) {
    const dir = tmpDir('ff-slots-hook-', t);
    const logs: string[] = [];
    const hooked: string[] = [];
    const slots = new UnitySlots({
      dir,
      platform: 'win32',
      procs: async () => [],
      alive: () => true,
      now: () => Date.now(),
      limit: () => 2,
      places: () => [],
      ramPct: () => undefined,
      ramWords: () => (hook === 'throws' ? assert.fail('words broke') : 'commit 127.8 of 127.8 GB'),
      log: (l) => logs.push(l),
      onGrant: (r) => {
        hooked.push(r.label);
        // the daemon's hook logs a would-refuse (machine/commitCharge.ts) and returns nothing; a bug in it throws
        if (hook === 'throws') throw new Error('commit check broke');
      },
    });
    await slots.tick();
    const now = Date.now();
    const one = { id: 'r-one', holder: 'sandbox:slot1', count: 1, pid: process.pid, label: 'build', createdAt: now };
    const three = { id: 'r-three', holder: 'sandbox:slot2', count: 3, pid: process.pid, label: 'three editors', createdAt: now + 1 };
    for (const r of [one, three]) fs.writeFileSync(reqFile(dir, r.id), JSON.stringify(r));
    await slots.tick();
    assert.deepEqual(hooked, ['build'], hook);
    assert.ok(fs.existsSync(grantFile(dir, 'r-one')), `${hook}: the grant is written`);
    assert.match(JSON.parse(fs.readFileSync(denyFile(dir, 'r-three'), 'utf8')).why, /needs 3 Unity editors at once; this machine allows 2/, `${hook}: the deny after it is written`);
    assert.deepEqual(slots.report()!.granted.map((g) => g.label), ['build'], `${hook}: the arbiter's report is updated`);
    if (hook === 'throws') assert.ok(logs.some((l) => /the grant hook failed, ignored: commit check broke/.test(l)));
    slots.close();
  }
});

test('w11317: detachedSpawnOpts omits detached on win32 (CREATE_NO_WINDOW instead of DETACHED_PROCESS) and keeps it on POSIX', () => {
  assert.deepEqual(detachedSpawnOpts('win32'), { windowsHide: true });
  assert.deepEqual(detachedSpawnOpts('linux'), { detached: true, windowsHide: true });
  assert.deepEqual(detachedSpawnOpts('darwin'), { detached: true, windowsHide: true });
});

test('w11317: run --detach + wait completes cleanly with detachedSpawnOpts (real processes)', { timeout: 30_000 }, async (t) => {
  const dir = tmpDir('ff-slots-w11317-', t);
  const own = path.join(dir, 'temp', 'ffa-11317000');
  fs.mkdirSync(own, { recursive: true });
  const env = jobsEnv(own);
  const log = path.join(dir, 'run.log');
  let id = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    id += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    assert.equal(
      await unitySlotMain(['run', '--detach', '--log', log, '--dir', dir, '--', process.execPath, '-e', 'console.log("w11317-ok"); process.exit(7)'], env),
      0,
    );
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  id = id.trim();
  assert.match(id, JOB_ID);
  const waitCode = await unitySlotMain(['wait', id, '--dir', dir], env);
  assert.equal(waitCode, 7);
  assert.match(fs.readFileSync(log, 'utf8'), /w11317-ok/);
});
