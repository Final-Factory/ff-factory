// w9544 (building on w9542): dead-leftover rules (ParrelSync clones, stray sibling cargo targets inside ffu slots,
// old git-ignored cicd/builds), Builds/cache staleOutput fix, synthetic test-fixture repo classification, fill-rate
// early cleanup trigger, and warm-cache shortfall guidance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './testTmp.ts';
import {
  CleanupRunner,
  describeShortfall,
  isTestFixtureRepo,
  unpushedWorkWhy,
  type CleanupGuard,
} from './cleanup.ts';
import type { CleanupSummary } from '../shared/types.ts';
import {
  INSTALL_LEFTOVER_DEFAULTS,
  deadLeftoversModeLine,
  installLeftoverSettings,
  isParrelSyncClone,
  isStraySlotCargoTarget,
  planInstallLeftovers,
  runnerFirstSettings,
  type ProcLite,
} from './installLeftovers.ts';
import { judgeWithGit, planFolders, type CleanupFacts } from './cleanupFolders.ts';
import { planStaleOutput, STALE_OUTPUT_DEFAULTS } from './staleOutput.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const GB = 1024 ** 3;
const CARGO_TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';

const mk = (p: string) => fs.mkdirSync(p, { recursive: true });
const touch = (p: string, ms: number, text = 'x') => {
  mk(path.dirname(p));
  fs.writeFileSync(p, text);
  const d = new Date(ms);
  fs.utimesSync(p, d, d);
};
const setMtime = (p: string, ms: number) => {
  const d = new Date(ms);
  fs.utimesSync(p, d, d);
};

const baseGuard = (root: string, sandboxes: string[] = []): CleanupGuard => ({
  home: path.join(root, 'home'),
  keep: [...sandboxes],
  inUse: [],
});

const baseFacts = (root: string, now: number, sandboxes: { id: string; path: string }[] = []): CleanupFacts => ({
  at: new Date(now).toISOString(),
  connected: true,
  root,
  tempRoot: path.join(root, 'tmp'),
  live: [],
  resumable: [],
  open: [],
  closed: [],
  owners: {},
  sandboxes,
});

const slotCtx = (procs: string[] = []) => ({ host: 'test', alive: () => false, procs });
const mode = (deadLeftoversMode: 'off' | 'warn' | 'on') => installLeftoverSettings({ deadLeftoversMode });

test('w9544: ParrelSync clone rule respects warn, off (way back), on, lockfile, proc, and age guards', async (t) => {
  const root = tmpDir('w9544-ps-', t);
  const now = Date.parse('2026-12-17T08:00:00Z');
  const sb = path.join(root, 'sandboxes', 'slot2');
  const clone = path.join(root, 'sandboxes', 'slot2_clone_0');
  const cloneLib = path.join(clone, 'Library');
  mk(sb);
  mk(cloneLib);
  touch(path.join(clone, '.clone'), now - 10 * DAY, '');
  touch(path.join(cloneLib, 'artifact'), now - 10 * DAY, 'data');
  setMtime(cloneLib, now - 10 * DAY);
  setMtime(clone, now - 10 * DAY);

  assert.equal(isParrelSyncClone(clone), true);
  assert.equal(isParrelSyncClone(sb), false);

  const procs: ProcLite[] = [];
  // warn mode: listed only, nothing deleted (targets Library/ specifically)
  const pWarn = await planInstallLeftovers({
    root,
    sandboxes: [sb],
    tempRoots: [],
    guard: baseGuard(root, [sb]),
    procs,
    places: [],
    now,
    settings: mode('warn'),
  });
  assert.equal(pWarn.items.filter((i) => i.rule === 'parrelsync-clone').length, 0);
  assert.ok(pWarn.listed?.some((l) => l.path === cloneLib && l.why.includes('deadLeftoversMode warn')));

  // off mode (tested way back): neither planned nor listed
  const pOff = await planInstallLeftovers({
    root,
    sandboxes: [sb],
    tempRoots: [],
    guard: baseGuard(root, [sb]),
    procs,
    places: [],
    now,
    settings: mode('off'),
  });
  assert.equal(pOff.items.filter((i) => i.rule === 'parrelsync-clone').length, 0);
  assert.ok(!(pOff.listed ?? []).some((l) => l.path === cloneLib));

  // on mode: planned for deletion (Library/ only, never parent sandbox junctions)
  const pOn = await planInstallLeftovers({
    root,
    sandboxes: [sb],
    tempRoots: [],
    guard: baseGuard(root, [sb]),
    procs,
    places: [],
    now,
    settings: mode('on'),
  });
  assert.equal(pOn.items.filter((i) => i.rule === 'parrelsync-clone' && i.path === cloneLib).length, 1);

  // ff-leftovers folders & check (w9542): idle sandbox's clone is DELETE (kind parrel-clone); Library is DELETE too
  const facts = baseFacts(root, now, [{ id: 'slot2', path: sb }]);
  const rows = await planFolders(facts, { now, sizes: 'none', slots: slotCtx() });
  const row = rows.find((r) => r.path === clone);
  assert.ok(row);
  assert.equal(row.verdict, 'delete');
  assert.equal(row.kind, 'parrel-clone');
  const libRow = await judgeWithGit(cloneLib, facts, now, slotCtx());
  assert.equal(libRow.verdict, 'delete');

  // Recent lockfile guard -> KEEP
  touch(path.join(clone, 'Temp', 'UnityLockfile'), now - 1 * DAY, '');
  const locked = await judgeWithGit(cloneLib, facts, now, slotCtx());
  assert.equal(locked.verdict, 'keep');
  assert.match(locked.why, /UnityLockfile/);

  // Stale lockfile (> 7 days old, crashed editor) with no running proc -> DELETE
  touch(path.join(clone, 'Temp', 'UnityLockfile'), now - 10 * DAY, '');
  setMtime(path.join(clone, 'Temp'), now - 10 * DAY);
  setMtime(clone, now - 10 * DAY);
  const staleLocked = await judgeWithGit(cloneLib, facts, now, slotCtx());
  assert.equal(staleLocked.verdict, 'delete');
  fs.rmSync(path.join(clone, 'Temp'), { recursive: true, force: true });

  // Running process guard -> KEEP
  const busy = await judgeWithGit(cloneLib, facts, now, slotCtx([`Unity -projectPath ${clone}`]));
  assert.equal(busy.verdict, 'keep');
  assert.match(busy.why, /held open|running process/);

  // Recent write (< 7 days) -> KEEP
  touch(path.join(cloneLib, 'recent'), now - 2 * DAY, 'new');
  setMtime(cloneLib, now - 2 * DAY);
  const recent = await judgeWithGit(cloneLib, facts, now, slotCtx());
  assert.equal(recent.verdict, 'keep');
  assert.match(recent.why, /within 7 days/);
});

test('w9544: stray sibling cargo target inside ffu slot (target-mine) is reclaimed while warm target/ stays untouched', async (t) => {
  const root = tmpDir('w9544-stray-', t);
  const now = Date.parse('2026-12-17T08:00:00Z');
  const slot4 = path.join(root, 'ffu-sandboxes', 'slot4');
  const warmTarget = path.join(slot4, 'target');
  const strayTarget = path.join(slot4, 'target-mine');
  const randomDir = path.join(slot4, 'notes');
  mk(path.join(slot4, 'ffu'));
  touch(path.join(warmTarget, 'CACHEDIR.TAG'), now - 5 * DAY, CARGO_TAG);
  touch(path.join(strayTarget, 'CACHEDIR.TAG'), now - 5 * DAY, CARGO_TAG);
  touch(path.join(strayTarget, 'debug', 'bin'), now - 5 * DAY, 'elf');
  setMtime(path.join(strayTarget, 'debug'), now - 5 * DAY);
  setMtime(strayTarget, now - 5 * DAY);
  touch(path.join(randomDir, 'readme.txt'), now - 5 * DAY, 'keep me');

  // Mark slot4 as held by a live worker
  touch(
    path.join(root, 'ffu-sandboxes', 'slots.json'),
    now,
    JSON.stringify({ slots: [{ id: 'slot4', holder: 'live1111', branch: 'main' }] }),
  );

  assert.equal(isStraySlotCargoTarget(strayTarget), true);
  assert.equal(isStraySlotCargoTarget(warmTarget), false);
  assert.equal(isStraySlotCargoTarget(randomDir), false);

  const guard: CleanupGuard = { ...baseGuard(root), inUse: ['live1111'] };

  // warn mode lists strayTarget, never touches warmTarget
  const pWarn = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard,
    procs: [],
    places: [],
    now,
    settings: mode('warn'),
  });
  assert.equal(pWarn.items.filter((i) => i.rule === 'ffu-slot-stray-target').length, 0);
  assert.ok(pWarn.listed?.some((l) => l.path === strayTarget && l.why.includes('deadLeftoversMode warn')));

  // off mode does nothing
  const pOff = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard,
    procs: [],
    places: [],
    now,
    settings: mode('off'),
  });
  assert.equal(pOff.items.filter((i) => i.rule === 'ffu-slot-stray-target').length, 0);
  assert.ok(!(pOff.listed ?? []).some((l) => l.path === strayTarget));

  // on mode deletes strayTarget, leaves warmTarget alone
  const pOn = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard,
    procs: [],
    places: [],
    now,
    settings: mode('on'),
  });
  assert.equal(pOn.items.filter((i) => i.rule === 'ffu-slot-stray-target' && i.path === strayTarget).length, 1);
  assert.equal(pOn.items.filter((i) => i.path === warmTarget).length, 0);

  // w11563: nor is it taken from a holder this portal does not know
  const temps = { roots: [], known: (id: string) => id !== 'live1111' } as unknown as CleanupGuard['workerTemps'];
  const strangers = await planInstallLeftovers({ root, sandboxes: [], tempRoots: [], guard: { ...guard, workerTemps: temps }, procs: [], places: [], now, settings: mode('on') });
  assert.equal(strangers.items.filter((i) => i.path === strayTarget).length, 0);

  // ff-leftovers folders & check: strayTarget DELETE, warmTarget KEEP, notes KEEP
  const facts: CleanupFacts = { ...baseFacts(root, now), live: ['live1111'] };
  const rows = await planFolders(facts, { now, sizes: 'none', slots: slotCtx() });
  const rStray = rows.find((r) => r.path === strayTarget);
  const rWarm = rows.find((r) => r.path === warmTarget);
  assert.equal(rStray?.verdict, 'delete');
  assert.equal(rWarm?.verdict, 'keep');

  const rNotes = await judgeWithGit(randomDir, facts, now, slotCtx());
  assert.equal(rNotes.verdict, 'keep');
});

test('w9544: old git-ignored cicd/builds inside an active sandbox is reclaimed while unignored or recent stays', async (t) => {
  const root = tmpDir('w9544-cicd-', t);
  const now = Date.parse('2026-12-17T08:00:00Z');
  const sb = path.join(root, 'sandboxes', 'slot1');
  mk(sb);
  const git = (...a: string[]) => execFileSync('git', ['-C', sb, ...a], { encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(sb, '.gitignore'), 'cicd/builds/\n');
  const oldBuild = path.join(sb, 'cicd', 'builds', '16d8f1dc-mac');
  const oldLog = path.join(sb, 'cicd', 'builds', 'build-20261007.log');
  const freshBuild = path.join(sb, 'cicd', 'builds', 'fresh-mac');
  touch(path.join(oldBuild, 'app.bin'), now - 30 * DAY, 'bin');
  setMtime(oldBuild, now - 30 * DAY);
  touch(oldLog, now - 30 * DAY, 'log');
  touch(path.join(freshBuild, 'app.bin'), now - 2 * DAY, 'bin');
  setMtime(freshBuild, now - 2 * DAY);

  // warn mode lists oldBuild and oldLog, not freshBuild
  const pWarn = await planInstallLeftovers({
    root,
    sandboxes: [sb],
    tempRoots: [],
    guard: baseGuard(root, [sb]),
    procs: [],
    now,
    settings: mode('warn'),
  });
  assert.equal(pWarn.items.filter((i) => i.rule === 'sandbox-cicd-builds').length, 0);
  assert.ok(pWarn.listed?.some((l) => l.path === oldBuild));
  assert.ok(pWarn.listed?.some((l) => l.path === oldLog));
  assert.ok(!(pWarn.listed ?? []).some((l) => l.path === freshBuild));

  // on mode deletes oldBuild and oldLog, keeps freshBuild
  const pOn = await planInstallLeftovers({
    root,
    sandboxes: [sb],
    tempRoots: [],
    guard: baseGuard(root, [sb]),
    procs: [],
    now,
    settings: mode('on'),
  });
  const cicdItems = pOn.items.filter((i) => i.rule === 'sandbox-cicd-builds').map((i) => i.path).sort();
  assert.deepEqual(cicdItems, [oldBuild, oldLog].sort());

  // ff-leftovers folders: even when slot1 has a live worker, old git-ignored cicd/builds are DELETE
  const facts: CleanupFacts = {
    ...baseFacts(root, now, [{ id: 'slot1', path: sb }]),
    live: ['worker1'],
    owners: { worker1: { sandbox: 'slot1', requests: [{ id: 'w9999', status: 'active', with: true }] } },
  };
  const rows = await planFolders(facts, { now, sizes: 'none', slots: slotCtx() });
  assert.equal(rows.find((r) => r.path === oldBuild)?.verdict, 'delete');
  assert.equal(rows.find((r) => r.path === oldLog)?.verdict, 'delete');
  assert.equal(rows.find((r) => r.path === freshBuild)?.verdict, 'keep');
});

test('w9544: staleOutput skips Builds/cache, Builds/bench*, and .nightly-builds/{cache,clips,shots}', async (t) => {
  const root = tmpDir('w9544-stale-', t);
  const now = Date.parse('2026-12-17T08:00:00Z');
  const sb = path.join(root, 'sandboxes', 'slot2');
  touch(path.join(sb, 'Builds', 'cache', 'abc', 'x'), now - 5 * DAY);
  touch(path.join(sb, 'Builds', 'bench1', 'x'), now - 5 * DAY);
  touch(path.join(sb, 'Builds', 'mystery', 'x'), now - 5 * DAY);
  setMtime(path.join(sb, 'Builds', 'mystery'), now - 5 * DAY);
  touch(path.join(sb, '.nightly-builds', 'cache', 'abc', 'x'), now - 5 * DAY);
  touch(path.join(sb, '.nightly-builds', 'clips', 'x'), now - 5 * DAY);
  touch(path.join(sb, '.nightly-builds', 'shots', 'x'), now - 5 * DAY);

  const plan = await planStaleOutput({
    places: [{ id: 'slot2', path: sb, kind: 'sandbox', editorRunning: false }],
    nightlyRoots: [],
    settings: STALE_OUTPUT_DEFAULTS,
    guard: baseGuard(root, [sb]),
    now,
  });
  const listedPaths = (plan.listed ?? []).map((l) => path.relative(sb, l.path).replace(/\\/g, '/'));
  assert.deepEqual(listedPaths, ['Builds/mystery']);
});

test('w9544: isTestFixtureRepo ignores synthetic test repos in closed ffa-* but preserves real clones', async (t) => {
  const root = tmpDir('w9544-git-', t);
  const ffa = path.join(root, 'tmp', 'ffa-deadbeef');
  const mkRepo = (dir: string, email: string, remote?: string) => {
    mk(dir);
    // A worker's own git identity comes in its environment and would win over the repo's config.
    const env = { ...process.env, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email };
    const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env });
    git('init', '-q');
    git('config', 'user.email', email);
    git('config', 'user.name', 'test');
    if (remote) git('remote', 'add', 'origin', remote);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hi\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
  };

  const w2255 = path.join(ffa, 'w2255-AbC123');
  mkRepo(w2255, 'test@example.com');
  assert.equal(await isTestFixtureRepo(w2255), true);
  assert.equal(await unpushedWorkWhy(w2255), undefined);

  const w6998 = path.join(ffa, 'w6998-XyZ789', 'clone');
  mkRepo(w6998, 'real@example.org', path.join(ffa, 'w6998-XyZ789', 'origin.git'));
  assert.equal(await isTestFixtureRepo(w6998), true);
  assert.equal(await unpushedWorkWhy(w6998), undefined);

  // Real clone with GitHub remote -> NEVER a fixture, even if cwd is inside ffa-*!
  const realClone = path.join(ffa, 'ffu');
  mkRepo(realClone, 'dev@finalfactory.com', 'https://github.com/Final-Factory/ffu.git');
  const prevCwd = process.cwd();
  try {
    process.chdir(ffa);
    assert.equal(await isTestFixtureRepo(realClone), false);
  } finally {
    process.chdir(prevCwd);
  }
  assert.match((await unpushedWorkWhy(realClone)) ?? '', /1 commit on no remote/);

  // Non-fixture local repo without test@example.com -> MUST keep
  const scratchRepo = path.join(ffa, 'my-notes');
  mkRepo(scratchRepo, 'dev@finalfactory.com');
  assert.equal(await isTestFixtureRepo(scratchRepo), false);
  assert.match((await unpushedWorkWhy(scratchRepo)) ?? '', /1 commit on no remote/);
});

test('w9544: CleanupRunner fill-rate trigger starts low-space pass with low=true and does not spam after burst ends', async () => {
  let now = Date.parse('2026-12-17T08:00:00Z');
  let freeGB = 95;
  const runs: { trigger: string; low: boolean }[] = [];
  let lastLow = false;
  const runner = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 20 }),
    diskPaths: () => ['/'],
    statfs: async () => ({ free: freeGB * GB, total: 500 * GB }),
    pass: async (low) => {
      lastLow = low;
      return { removed: [], failed: [], bytes: 0 };
    },
    consumers: async () => [],
    log: () => {},
    done: (s) => runs.push({ trigger: s.trigger, low: lastLow }),
    now: () => now,
  });

  // First tick at t=0: 95 GB free -> hourly pass runs with low=false
  await runner.tick();
  assert.deepEqual(runs, [{ trigger: 'hourly', low: false }]);

  // Rapid burst: 15 min later, dropped 30 GB (95 -> 65 GB, i.e. 120 GB/h -> projects < 20 GB within 60 min!)
  now += 15 * 60_000;
  freeGB = 65;
  await runner.tick();
  assert.deepEqual(runs, [
    { trigger: 'hourly', low: false },
    { trigger: 'low-space', low: true },
  ]);

  // Burst ends: 20 min later, disk is flat at 65 GB -> must NOT spam another low-space pass
  now += 20 * 60_000;
  freeGB = 65;
  await runner.tick();
  assert.equal(runs.length, 2);

  // 45 min later (65 min since last pass), hourly runs with low=false
  now += 45 * 60_000;
  await runner.tick();
  assert.deepEqual(runs[2], { trigger: 'hourly', low: false });
});

test('w9544: describeShortfall warns against futile hand clean-ups when warm in-use caches dominate', () => {
  const warmSummary: CleanupSummary = {
    at: '2026-12-17T08:00:00Z',
    trigger: 'low-space',
    removed: 1,
    freedBytes: 0.2 * GB,
    failed: 0,
    freeBytes: 12.1 * GB,
    softFreeGB: 20,
    belowSoft: true,
    root: '/home/ben-ryding/ffw',
    held: [
      { path: '/home/ben-ryding/ffw/ffu-sandboxes/slot1/target', bytes: 25 * GB, why: 'active build' },
      { path: '/home/ben-ryding/ffw/ffu-runners/ffu-biscuit/_work', bytes: 30 * GB, why: 'running job' },
    ],
  };
  const msg = describeShortfall(warmSummary);
  assert.match(msg, /warm in-use caches/);
  assert.match(msg, /do NOT file a routine hand clean-up worker/);

  const normalSummary: CleanupSummary = { ...warmSummary, held: [] };
  assert.match(describeShortfall(normalSummary), /file clean-up work for a worker/);
});

test('w9544: deadLeftoversMode settings validation and daemon start line', () => {
  assert.equal(installLeftoverSettings({ deadLeftoversMode: 'off' }).deadLeftoversMode, 'off');
  assert.equal(installLeftoverSettings({ deadLeftoversMode: 'warn' }).deadLeftoversMode, 'warn');
  assert.equal(installLeftoverSettings({ deadLeftoversMode: 'on' }).deadLeftoversMode, 'on');
  assert.equal(installLeftoverSettings({ deadLeftoversMode: 'bogus' }).deadLeftoversMode, INSTALL_LEFTOVER_DEFAULTS.deadLeftoversMode);
  assert.equal(runnerFirstSettings({ deadLeftoversMode: 'off' }).deadLeftoversMode, 'off');
  assert.match(deadLeftoversModeLine({ deadLeftoversMode: 'off' }), /dead leftovers .*: off \(daemon\.json deadLeftoversMode\)/);
});
