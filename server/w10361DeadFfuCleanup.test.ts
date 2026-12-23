import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  INSTALL_LEFTOVER_DEFAULTS,
  ffuSlotBusyNow,
  installLeftoverSettings,
  isGoneSlotTarget,
  isStraySlotCargoTarget,
  oldToolsModeLine,
  planInstallLeftovers,
  runnerBusyNow,
  runnerFirstSettings,
  runnerTargetLinksNow,
  runnerTempCutoff,
  runnerTempModeLine,
  type ProcLite,
} from './installLeftovers.ts';
import { judgeFfuSlotPath, judgeOldToolPath, judgeRunnerWorkPath, planFolders, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import { removeLinksInTree, removeTree } from './renameAway.ts';
import { runCleanup, type CleanupGuard } from './cleanup.ts';

const NOW = Date.UTC(2026, 11, 23, 15, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CARGO_TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';

const mk = (t: { after: (fn: () => void) => void }, prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const touch = (p: string, at: number) => {
  const d = new Date(at);
  fs.utimesSync(p, d, d);
};

const touchTree = (p: string, at: number) => {
  const st = fs.lstatSync(p);
  if (st.isDirectory()) {
    for (const e of fs.readdirSync(p)) touchTree(path.join(p, e), at);
  }
  touch(p, at);
};

const guardOf = (root: string): CleanupGuard => ({
  home: path.join(root, 'home'),
  keep: [],
  inUse: [],
});

const factsOf = (root: string): CleanupFacts => ({
  at: new Date(NOW).toISOString(),
  connected: true,
  root,
  tempRoot: path.join(root, 'tmp'),
  sandboxes: [],
  live: [],
  resumable: [],
  owners: {},
  open: [],
  closed: [],
  contextAt: new Date(NOW).toISOString(),
  criticalFreeGB: 10,
});

const jobLog = (at: number) => `[${new Date(at).toISOString().replace('T', ' ').slice(0, 19)}Z INFO Runner] WRITE LINE: ${new Date(at).toISOString().slice(0, 19)}Z: Running job: check\n`;
const idleLog = (at: number) => `[${new Date(at).toISOString().replace('T', ' ').slice(0, 19)}Z INFO Runner] WRITE LINE: ${new Date(at).toISOString().slice(0, 19)}Z: Listening for Jobs\n`;

// ---------------------------------------------------------------- Item 1: runner _work/_temp/*

test('w10361: busy runner _work/_temp prunes old unused entries predating the current job and spares live/recent/internal ones', async (t) => {
  const root = mk(t, 'w10361-rtemp-');
  const runner = path.join(root, 'ffu-runners', 'ffu-lothdesktop-2');
  const tempDir = path.join(runner, '_work', '_temp');
  const jobStart = NOW - 30 * MIN;

  const oldTarget = path.join(tempDir, 'target');
  const oldFence = path.join(tempDir, 'ff-fence.abc');
  const inUseOld = path.join(tempDir, 'play-46523902854');
  const recentEntry = path.join(tempDir, 'current-job-scratch');
  const internalDir = path.join(tempDir, '_github_home');

  for (const d of [oldTarget, oldFence, inUseOld, recentEntry, internalDir]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'data.bin'), 'x');
  }
  touchTree(oldTarget, NOW - 10 * DAY);
  touchTree(oldFence, NOW - 2 * DAY);
  touchTree(inUseOld, NOW - 20 * DAY);
  touchTree(internalDir, NOW - 5 * DAY);
  touchTree(recentEntry, jobStart + 5 * MIN);
  touch(tempDir, NOW - 1 * MIN);

  const procs: ProcLite[] = [
    { pid: 100, ppid: 1, cmd: `${path.join(runner, 'bin', 'Runner.Listener')} run` },
    { pid: 101, ppid: 100, cmd: `${path.join(runner, 'bin', 'Runner.Worker')} spawnclient` },
    { pid: 200, ppid: 101, cmd: `${path.join(inUseOld, 'ffu-client.exe')} --play` },
  ];
  const runPlan = (runnerTempMode: 'off' | 'warn' | 'on', readLog: () => string | undefined = () => jobLog(jobStart)) =>
    planInstallLeftovers({
      root,
      sandboxes: [],
      tempRoots: [],
      guard: guardOf(root),
      procs,
      places: [],
      now: NOW,
      runnerLog: readLog,
      settings: installLeftoverSettings({ runnerTempMode }),
    });

  // off: nothing planned, nothing listed
  const pOff = await runPlan('off');
  assert.equal(pOff.items.filter((i) => i.rule === 'ffu-runner-temp').length, 0);
  assert.equal(pOff.listed.filter((l) => l.why.includes('runnerTempMode')).length, 0);

  // warn: lists oldTarget and oldFence only
  const pWarn = await runPlan('warn');
  assert.equal(pWarn.items.filter((i) => i.rule === 'ffu-runner-temp').length, 0);
  const warned = pWarn.listed.filter((l) => l.why.startsWith('warn-only (runnerTempMode warn, w10361)')).map((l) => l.path).sort();
  assert.deepEqual(warned, [oldFence, oldTarget].sort());

  // on: plans oldTarget and oldFence, spares inUseOld, recentEntry, internalDir
  const pOn = await runPlan('on');
  const planned = pOn.items.filter((i) => i.rule === 'ffu-runner-temp').map((i) => i.path).sort();
  assert.deepEqual(planned, [oldFence, oldTarget].sort());

  // unreadable listener log while busy: skips all _temp entries
  const pUnknown = await runPlan('on', () => undefined);
  assert.equal(pUnknown.items.filter((i) => i.rule === 'ffu-runner-temp').length, 0);

  // runnerBusyNow recheck: passes when still old & unused, refuses if process starts using it
  const it = pOn.items.find((i) => i.path === oldTarget)!;
  assert.equal(await runnerBusyNow(async () => procs, () => NOW, () => jobLog(jobStart), async () => [])(it), undefined);
  const withUser: ProcLite[] = [...procs, { pid: 300, ppid: 101, cmd: `rustc --out-dir ${oldTarget}` }];
  assert.match((await runnerBusyNow(async () => withUser, () => NOW, () => jobLog(jobStart), async () => [])(it)) ?? '', /since the plan/);

  // runnerTargetLinksNow checks ffu-runner-temp
  assert.equal(await runnerTargetLinksNow(root)(it), undefined);

  // judgeRunnerWorkPath judges individual _work/_temp entries while busy (kept as daemon-owned during warn-first rollout)
  const ctx: SlotContext = { host: 'h', alive: () => true, procs: procs.map((p) => p.cmd), procList: procs, runnerLog: () => jobLog(jobStart), platform: 'win32' };
  const rOld = await judgeRunnerWorkPath(oldTarget, factsOf(root), NOW, ctx);
  assert.equal(rOld?.verdict, 'keep');
  assert.match(rOld?.why ?? '', /ffu-runner-temp/);
  const rRecent = await judgeRunnerWorkPath(recentEntry, factsOf(root), NOW, ctx);
  assert.equal(rRecent?.verdict, 'keep');
  const rInternal = await judgeRunnerWorkPath(internalDir, factsOf(root), NOW, ctx);
  assert.equal(rInternal?.verdict, 'keep');
  const rInUse = await judgeRunnerWorkPath(inUseOld, factsOf(root), NOW, ctx);
  assert.equal(rInUse?.verdict, 'keep');

  // runnerBusyNow also refuses runner internal folders even if passed directly
  assert.match((await runnerBusyNow(async () => procs, () => NOW, () => jobLog(jobStart), async () => [])({ rule: 'ffu-runner-temp', path: internalDir, runner })) ?? '', /runner internal/);
});

test('w10361: runnerBusyNow ignores rename-bumped ctimeMs on movedTo during putBackIfUsed while still catching fresh pre-rename ctimeMs', async (t) => {
  const root = mk(t, 'w10361-putback-');
  const runner = path.join(root, 'ffu-runners', 'ffu-test-1');
  const tempDir = path.join(runner, '_work', '_temp');
  const oldEntry = path.join(tempDir, 'target');
  fs.mkdirSync(oldEntry, { recursive: true });
  fs.writeFileSync(path.join(oldEntry, 'data.bin'), 'x');
  const realNow = Date.now();
  touchTree(oldEntry, realNow - 10 * DAY);

  // Before rename: fresh ctimeMs (e.g. archive extracted right now with old preserved mtime) is kept.
  const preCheck = await runnerBusyNow(async () => [], () => Date.now(), () => undefined, async () => [])({
    rule: 'ffu-runner-temp',
    path: oldEntry,
    runner,
  });
  assert.match(preCheck ?? '', /since the plan: written/);

  // Simulate an entry that was created 2 h ago (old ctimeMs before rename) and then renamed by runCleanup -> putBackIfUsed
  // at real Date.now() (which bumps doomed's ctimeMs to Date.now() on Windows and POSIX).
  let postRenameCalls = 0;
  const busy = (it: Parameters<ReturnType<typeof runnerBusyNow>>[0]) => {
    if (it.movedTo) postRenameCalls++;
    return runnerBusyNow(async () => [], () => (it.movedTo ? Date.now() : realNow + 2 * HOUR), () => undefined, async () => [])(it);
  };
  const run = await runCleanup(
    [{ path: oldEntry, rule: 'ffu-runner-temp', why: 'old entry', base: runner, runner }],
    guardOf(root),
    busy,
  );
  assert.equal(postRenameCalls, 1);
  assert.equal(run.failed.length, 0, `unexpected failures: ${JSON.stringify(run.failed)}`);
  assert.equal(run.removed.length, 1);
  assert.equal(fs.existsSync(oldEntry), false);
});

test('w10361: freshly extracted archive in _work/_temp with old preserved mtime is spared by ctimeMs', async (t) => {
  const root = mk(t, 'w10361-ctime-');
  const now = Date.now();
  const runner = path.join(root, 'ffu-runners', 'r1');
  const extracted = path.join(runner, '_work', '_temp', 'extracted-archive');
  fs.mkdirSync(extracted, { recursive: true });
  fs.writeFileSync(path.join(extracted, 'old.txt'), 'x');
  // Preserve an old mtime (10 days ago), while ctimeMs stays at `now`
  touchTree(extracted, now - 10 * DAY);

  const procs: ProcLite[] = [
    { pid: 100, ppid: 1, cmd: `${path.join(runner, 'bin', 'Runner.Listener')} run` },
    { pid: 101, ppid: 100, cmd: `${path.join(runner, 'bin', 'Runner.Worker')} spawnclient` },
  ];
  const p = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard: guardOf(root),
    procs,
    places: [],
    now,
    runnerLog: () => jobLog(now - 30 * MIN),
    settings: installLeftoverSettings({ runnerTempMode: 'on' }),
  });
  assert.equal(p.items.filter((i) => i.path === extracted).length, 0, 'freshly created entry with backdated mtime is spared');
});

test('w10361: runnerTempCutoff returns idle cutoff when no job runs and skips when procs are unreadable', () => {
  const runner = '/ffw/ffu-runners/r1';
  assert.ok('skip' in runnerTempCutoff(runner, undefined, NOW, HOUR, () => idleLog(NOW - HOUR)));
  const idle = runnerTempCutoff(runner, [{ pid: 10, ppid: 1, cmd: `${runner}/bin/Runner.Listener run` }], NOW, HOUR, () => idleLog(NOW - HOUR));
  assert.ok(!('skip' in idle) && !idle.busy && idle.cutoff === NOW - HOUR);
});

// ---------------------------------------------------------------- Item 2: target.gone-*

test('w10361: target.gone-* is judged by processes using target.gone-* itself, not the live slot/target', async (t) => {
  const root = mk(t, 'w10361-gone-');
  const slot = path.join(root, 'ffu-sandboxes', 'slot2');
  const liveTarget = path.join(slot, 'target');
  const goneTagged = path.join(slot, 'target.gone-1797985481437');
  const goneUntagged = path.join(slot, 'target.gone-1797985481999');
  const goneInUse = path.join(slot, 'target.gone-1797985482000');
  const goneRecent = path.join(slot, 'target.gone-1797985482001');

  fs.mkdirSync(path.join(slot, 'ffu'), { recursive: true });
  for (const d of [liveTarget, goneTagged, goneUntagged, goneInUse, goneRecent]) {
    fs.mkdirSync(path.join(d, 'debug'), { recursive: true });
    fs.writeFileSync(path.join(d, 'debug', 'a.o'), 'x');
  }
  fs.writeFileSync(path.join(liveTarget, 'CACHEDIR.TAG'), CARGO_TAG);
  fs.writeFileSync(path.join(goneTagged, 'CACHEDIR.TAG'), CARGO_TAG);
  // goneUntagged intentionally has no CACHEDIR.TAG (e.g. partial delete)

  touchTree(liveTarget, NOW - 2 * HOUR);
  touchTree(goneTagged, NOW - 2 * HOUR);
  touchTree(goneUntagged, NOW - 2 * HOUR);
  touchTree(goneInUse, NOW - 2 * HOUR);
  touchTree(goneRecent, NOW - 5 * MIN);

  assert.equal(isGoneSlotTarget(goneTagged), true);
  assert.equal(isGoneSlotTarget(goneUntagged), true);
  assert.equal(isGoneSlotTarget(liveTarget), false);
  assert.equal(isStraySlotCargoTarget(goneTagged), false, 'target.gone-* is handled by ffu-slot-gone-target, not stray');

  // A live cargo/rustc build runs in slot2/target and slot2/ffu, plus one process specifically uses goneInUse
  const procs: ProcLite[] = [
    { pid: 10, ppid: 1, cmd: `cargo build --manifest-path ${path.join(slot, 'ffu', 'Cargo.toml')}` },
    { pid: 11, ppid: 10, cmd: `rustc --out-dir ${path.join(liveTarget, 'debug', 'deps')}` },
    { pid: 12, ppid: 1, cmd: `${path.join(goneInUse, 'debug', 'ffu-server.exe')} --port 9000` },
  ];

  const p = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard: guardOf(root),
    procs,
    places: [],
    now: NOW,
    settings: installLeftoverSettings({}),
  });
  const goneItems = p.items.filter((i) => i.rule === 'ffu-slot-gone-target').map((i) => i.path).sort();
  assert.deepEqual(goneItems, [goneTagged, goneUntagged].sort());
  assert.ok(!p.items.some((i) => i.path === liveTarget), 'live target stays');

  // ffuSlotBusyNow passes goneTagged even though slot2/target is busy, and refuses goneInUse
  const check = ffuSlotBusyNow(root, async () => procs, () => guardOf(root), () => NOW, async () => [], async () => procs);
  assert.equal(await check(p.items.find((i) => i.path === goneTagged)!), undefined);
  assert.match((await check({ path: goneInUse, rule: 'ffu-slot-gone-target', why: 'x', base: slot })) ?? '', /since the plan/);

  // runCleanup deletes goneTagged while liveTarget remains untouched
  const run = await runCleanup([p.items.find((i) => i.path === goneTagged)!], guardOf(root), check);
  assert.equal(run.removed.length, 1);
  assert.equal(fs.existsSync(goneTagged), false);
  assert.equal(fs.existsSync(liveTarget), true);

  // cleanupFolders (ff-leftovers check / planFolders) also judges target.gone-* by itself, not slot
  const ctx: SlotContext = { host: 'h', alive: () => true, procs: procs.map((x) => x.cmd), procList: procs, places: async () => [] };
  const rUntagged = await judgeFfuSlotPath(goneUntagged, factsOf(root), NOW, ctx);
  assert.equal(rUntagged?.verdict, 'delete');
  const rInUse = await judgeFfuSlotPath(goneInUse, factsOf(root), NOW, ctx);
  assert.equal(rInUse?.verdict, 'keep');
  const rRecent = await judgeFfuSlotPath(goneRecent, factsOf(root), NOW, ctx);
  assert.equal(rRecent?.verdict, 'keep');
  const planned = await planFolders(factsOf(root), { now: NOW, sizes: 'none', slots: ctx });
  assert.ok(planned.some((r) => r.path === goneUntagged && r.verdict === 'delete'));
});

// ---------------------------------------------------------------- Item 3: replaced tool copies

test('w10361: replaced tool copies (tools/*.old-*, cache/uv-old-*) are listed in warn, removed in on, and kept when fresh/in-use/missing-live', async (t) => {
  const root = mk(t, 'w10361-tools-');
  const tools = path.join(root, 'tools');
  const cache = path.join(root, 'cache');
  const oldTs = NOW - 3 * HOUR;
  const freshTs = NOW - 10 * MIN;

  const liveRust = path.join(tools, 'rust');
  const oldRust = path.join(tools, `rust.old-${oldTs}`);
  const freshNode = path.join(tools, `node.old-${freshTs}`);
  const liveNode = path.join(tools, 'node');
  const orphanPython = path.join(tools, `python.old-${oldTs}`); // no live tools/python
  const inUseUv = path.join(tools, `uv.old-${oldTs}`);
  const liveUv = path.join(tools, 'uv');
  const unknownOld = path.join(tools, `custom.old-${oldTs}`);
  const oldUvCache = path.join(cache, `uv-old-${oldTs}`);
  const freshUvCache = path.join(cache, `uv-old-${freshTs}`);

  for (const d of [liveRust, oldRust, liveNode, freshNode, orphanPython, liveUv, inUseUv, unknownOld, oldUvCache, freshUvCache]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'bin.dat'), 'x');
    touchTree(d, NOW - 2 * HOUR);
  }

  const procs: ProcLite[] = [{ pid: 50, ppid: 1, cmd: `${path.join(inUseUv, 'uv.exe')} pip install foo` }];

  const runPlan = (oldToolsMode: 'off' | 'warn' | 'on') =>
    planInstallLeftovers({
      root,
      sandboxes: [],
      tempRoots: [],
      guard: guardOf(root),
      procs,
      places: [],
      now: NOW,
      settings: installLeftoverSettings({ oldToolsMode }),
    });

  const pOff = await runPlan('off');
  assert.equal(pOff.items.filter((i) => i.rule === 'old-tool-copy').length, 0);
  assert.equal(pOff.listed.filter((l) => l.why.includes('oldToolsMode')).length, 0);

  const pWarn = await runPlan('warn');
  assert.equal(pWarn.items.filter((i) => i.rule === 'old-tool-copy').length, 0);
  const warned = pWarn.listed.filter((l) => l.why.startsWith('warn-only (oldToolsMode warn, w10361)')).map((l) => l.path).sort();
  assert.deepEqual(warned, [oldUvCache, oldRust].sort());

  const pOn = await runPlan('on');
  const planned = pOn.items.filter((i) => i.rule === 'old-tool-copy').map((i) => i.path).sort();
  assert.deepEqual(planned, [oldUvCache, oldRust].sort());

  // ffuSlotBusyNow recheck for old-tool-copy
  const it = pOn.items.find((i) => i.path === oldRust)!;
  assert.equal(await ffuSlotBusyNow(root, async () => procs, undefined, () => NOW, async () => [], async () => procs)(it), undefined);
  const busyProcs: ProcLite[] = [...procs, { pid: 51, ppid: 1, cmd: `${path.join(oldRust, 'bin', 'rustc.exe')} --version` }];
  assert.match((await ffuSlotBusyNow(root, async () => busyProcs, undefined, () => NOW, async () => [], async () => busyProcs)(it)) ?? '', /since the plan/);

  // judgeOldToolPath and planFolders (kept as daemon-owned during warn-first rollout so ff-leftovers never bypasses warn/off)
  const ctx: SlotContext = { host: 'h', alive: () => true, procs: procs.map((x) => x.cmd), procList: procs, places: async () => [] };
  const rRust = await judgeOldToolPath(oldRust, factsOf(root), NOW, ctx);
  assert.equal(rRust?.verdict, 'keep');
  assert.match(rRust?.why ?? '', /old-tool-copy/);
  const rUv = await judgeOldToolPath(oldUvCache, factsOf(root), NOW, ctx);
  assert.equal(rUv?.verdict, 'keep');
  assert.match(rUv?.why ?? '', /old-tool-copy/);
  assert.equal((await judgeOldToolPath(freshNode, factsOf(root), NOW, ctx))?.verdict, 'keep');
  assert.equal((await judgeOldToolPath(orphanPython, factsOf(root), NOW, ctx))?.verdict, 'keep');
  assert.equal((await judgeOldToolPath(inUseUv, factsOf(root), NOW, ctx))?.verdict, 'keep');
  assert.equal(await judgeOldToolPath(unknownOld, factsOf(root), NOW, ctx), undefined);
  const rows = await planFolders(factsOf(root), { now: NOW, sizes: 'none', slots: ctx });
  assert.ok(rows.some((r) => r.path === oldRust && /old-tool-copy/.test(r.why)));
  assert.ok(rows.some((r) => r.path === oldUvCache && /old-tool-copy/.test(r.why)));
});

// ---------------------------------------------------------------- Item 4: Windows junctions / EPERM in removeTree

test('w10361: removeLinksInTree removes junctions/symlinks without touching their target', async (t) => {
  const base = mk(t, 'w10361-links-');
  const keep = path.join(base, 'keep');
  const victim = path.join(base, 'victim');
  fs.mkdirSync(keep, { recursive: true });
  fs.writeFileSync(path.join(keep, 'precious.txt'), 'safe');
  fs.mkdirSync(path.join(victim, 'sub'), { recursive: true });
  fs.symlinkSync(keep, path.join(victim, 'sub', 'link'), process.platform === 'win32' ? 'junction' : 'dir');

  const n = await removeLinksInTree(victim);
  assert.equal(n, 1);
  assert.equal(fs.existsSync(path.join(victim, 'sub', 'link')), false);
  assert.equal(fs.readFileSync(path.join(keep, 'precious.txt'), 'utf8'), 'safe');

  await removeTree(victim);
  assert.equal(fs.existsSync(victim), false);
  assert.equal(fs.readFileSync(path.join(keep, 'precious.txt'), 'utf8'), 'safe');

  // If root itself is a junction/symlink, removeLinksInTree removes only the link and never descends into its target
  const rootLink = path.join(base, 'root-link');
  fs.symlinkSync(keep, rootLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await removeLinksInTree(rootLink), 1);
  assert.equal(fs.existsSync(rootLink), false);
  assert.equal(fs.readFileSync(path.join(keep, 'precious.txt'), 'utf8'), 'safe');
});

test('w10361: runCleanup puts ffu-slot-gone-target back if a process starts using it between rename and delete', async (t) => {
  const root = mk(t, 'w10361-putback-');
  const slot = path.join(root, 'ffu-sandboxes', 'slot2');
  const gone = path.join(slot, 'target.gone-1797985481437');
  fs.mkdirSync(path.join(gone, 'debug'), { recursive: true });
  fs.writeFileSync(path.join(gone, 'debug', 'a.o'), 'x');
  touchTree(gone, NOW - 2 * HOUR);

  const check = ffuSlotBusyNow(
    root,
    async () => [],
    () => guardOf(root),
    () => NOW,
    async () => [],
    async () => (fs.existsSync(gone) ? [] : [{ pid: 99, ppid: 1, cmd: `${gone}/debug/ffu-server` }]),
  );
  const run = await runCleanup([{ path: gone, rule: 'ffu-slot-gone-target', why: 'test', base: slot }], guardOf(root), check);
  assert.equal(run.removed.length, 0);
  assert.equal(run.failed.length, 1);
  assert.match(run.failed[0]!.why, /put back after its rename/);
  assert.equal(fs.existsSync(gone), true);
});

// ---------------------------------------------------------------- Settings & start lines

test('w10361: runnerTempMode and oldToolsMode default to on in daemon settings, honor daemon.json, and mistyped values fall back to warn', () => {
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.runnerTempMode, 'warn');
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.oldToolsMode, 'warn');
  assert.equal(runnerFirstSettings({}).runnerTempMode, 'on');
  assert.equal(runnerFirstSettings({}).oldToolsMode, 'on');
  assert.equal(runnerFirstSettings({ runnerTempMode: 'off' }).runnerTempMode, 'off');
  assert.equal(runnerFirstSettings({ runnerTempMode: 'warn' }).runnerTempMode, 'warn');
  assert.equal(runnerFirstSettings({ runnerTempMode: 'on' }).runnerTempMode, 'on');
  assert.equal(runnerFirstSettings({ runnerTempMode: 'bogus' }).runnerTempMode, 'warn');
  assert.equal(runnerFirstSettings({ oldToolsMode: 'off' }).oldToolsMode, 'off');
  assert.equal(runnerFirstSettings({ oldToolsMode: 'warn' }).oldToolsMode, 'warn');
  assert.equal(runnerFirstSettings({ oldToolsMode: 'on' }).oldToolsMode, 'on');
  assert.equal(runnerFirstSettings({ oldToolsMode: 'bogus' }).oldToolsMode, 'warn');
  assert.match(runnerTempModeLine({}), /on \(the default\) \(w10361\)/);
  assert.match(runnerTempModeLine({ runnerTempMode: 'off' }), /off \(daemon\.json runnerTempMode\) \(w10361\)/);
  assert.match(oldToolsModeLine({}), /on \(the default\) \(w10361\)/);
  assert.match(oldToolsModeLine({ oldToolsMode: 'off' }), /off \(daemon\.json oldToolsMode\) \(w10361\)/);
});
