import { test } from 'node:test';
import { STALE_OUTPUT_DEFAULTS } from './staleOutput.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  fillRateDue,
  fillRateMode,
  fillRateModeLine,
  CleanupRunner,
  softFreeBytes,
  DEFAULT_CLEANUP,
  cleanupRules,
  describeCleanup,
  expandDir,
  neverDelete,
  planCleanup,
  runCleanup,
  staleUnityLibraries,
  superseded,
  type CleanupGuard,
  type CleanupRun,
  type VolumeStat,
  volumeStat,
} from './cleanup.ts';
import { machineCleanupSettings, hostSoftFreeGB } from './config.ts';
import { normalizeSetting, setAppConfig } from './appConfig.ts';
import type { Config } from './config.ts';

const GB = 1024 ** 3;

test('never delete (Windows paths): repos, sandboxes, secrets, backups, installs, the VHDX, agents at work', () => {
  const g: CleanupGuard = {
    home: 'C:\\Users\\rydin',
    keep: ['F:\\ffsb', 'C:\\Users\\rydin\\ffsb-factory', 'C:\\Users\\rydin\\FinalFactory'],
    inUse: ['C:\\Users\\rydin\\AppData\\Local\\Temp\\ffa-live1'],
  };
  const no = (p: string) => neverDelete(p, g);
  assert.equal(no('C:\\'), 'a drive root');
  assert.equal(no('F:/'), 'a drive root');
  assert.match(no('C:\\Users\\rydin')!, /home folder/);
  assert.match(no('C:\\Users')!, /home folder/);
  assert.match(no('C:\\Users\\rydin\\Downloads')!, /top-level folder/);
  assert.match(no('F:\\ffsb\\blackhole\\Library')!, /kept \(F:\\ffsb\)/, 'a live sandbox Library');
  assert.match(no('F:\\ffsb')!, /kept/);
  assert.match(no('C:/Users/rydin/ffsb-factory/data')!, /kept/, 'forward slashes, other case');
  assert.match(no('c:\\users\\RYDIN\\finalfactory\\Library')!, /kept/, 'case-insensitive');
  assert.match(no('C:\\Users\\rydin\\AppData\\Local\\Temp\\ffa-live1')!, /in use by a running agent/);
  assert.match(no('C:\\Users\\rydin\\AppData\\Local\\Temp\\ffa-live1\\build')!, /in use/);
  assert.match(no('C:\\Users\\rydin\\.claude\\projects\\x.jsonl')!, /Claude Code/);
  assert.match(no('C:\\Users\\rydin\\.ssh\\id_ed25519')!, /credentials/);
  assert.match(no('C:\\Users\\rydin\\tmp\\ff-local-backups\\20260928-1200')!, /backup/);
  assert.match(no('C:\\Users\\rydin\\AppData\\LocalLow\\Never Games\\finalfactory\\DeterminismAudit\\r1')!, /audit/);
  assert.match(no('C:\\Users\\rydin\\work\\lab\\run-7')!, /lab/);
  assert.match(no('C:\\Program Files (x86)\\Steam\\steamapps\\common\\x')!, /system folder/);
  assert.match(no('D:\\SteamLibrary\\steamapps\\common\\Final Factory')!, /Steam/);
  assert.match(no('D:\\Unity\\Hub\\Editor\\6000.3.2f1')!, /Unity install/);
  assert.match(no('C:\\ffsb-devdrive.vhdx')!, /virtual disk/);
  assert.match(no('D:\\old\\disk.VHD')!, /virtual disk/);
  assert.match(no('C:\\Users\\rydin\\AppData\\Local\\Temp\\gh-credentials.json')!, /secret/);
  assert.match(no('C:\\Windows\\Temp\\x')!, /system folder/);
  // What the rules may take.
  for (const ok of [
    'C:\\Users\\rydin\\AppData\\Local\\Temp\\fff-abc',
    'C:\\Users\\rydin\\AppData\\Local\\Temp\\ffa-done2',
    'C:\\Users\\rydin\\AppData\\Local\\Temp\\claude\\C--Users-rydin\\5b0c',
    'C:\\Users\\rydin\\AppData\\Local\\CrashDumps\\Unity.exe.1234.dmp',
    'C:\\Users\\rydin\\nevergames\\FFAlt\\Library',
    'C:\\actions-runner\\_work\\ff-factory',
  ]) {
    assert.equal(no(ok), undefined, ok);
  }
});

test('never delete (POSIX paths): torque on the M5, the clone, Claude Code, keychains', () => {
  const g: CleanupGuard = { home: '/Users/ben', keep: ['/Users/ben/tmp/sonnet55/game', '/Users/ben/.ff-factory'], inUse: [] };
  const no = (p: string) => neverDelete(p, g);
  assert.equal(no('/'), 'a drive root');
  assert.match(no('/Users/ben/torque/runs/1')!, /torque/);
  assert.match(no('/Users/ben/torque')!, /top-level|torque/);
  assert.match(no('/Users/ben/tmp/sonnet55/game/Library')!, /kept/);
  assert.match(no('/Users/ben/tmp/sonnet55')!, /kept/, 'a folder holding a kept path');
  assert.match(no('/Users/ben/Library/Keychains/login.keychain-db')!, /credentials/);
  assert.match(no('/Applications/Unity/Hub/Editor/6000.3.2f1')!, /system folder/);
  assert.match(no('/Users/ben/Applications/Unity Hub.app')!, /Unity install/);
  assert.equal(no('/Users/ben/Library/Developer/Xcode/DerivedData/Game-abc'), undefined);
  assert.equal(no('/private/tmp/claude-501/-Users-ben-game/0d1e'), undefined);
  assert.equal(no('/var/folders/xy/T/ffa-s1'), undefined);
});

test('rules per platform: Windows (checked with Windows paths anywhere) and macOS', () => {
  const win = cleanupRules({ platform: 'win32', home: 'C:\\Users\\rydin', tmp: 'C:\\Users\\rydin\\AppData\\Local\\Temp', localAppData: 'C:\\Users\\rydin\\AppData\\Local' }, DEFAULT_CLEANUP);
  const at = (rules: typeof win, id: string) => rules.filter((r) => r.id === id).map((r) => r.dir.replace(/\\/g, '/'));
  assert.deepEqual(at(win, 'temp-old'), ['C:/Users/rydin/AppData/Local/Temp']);
  assert.deepEqual(at(win, 'crash-dumps'), ['C:/Users/rydin/AppData/Local/CrashDumps']);
  assert.deepEqual(at(win, 'unity-crashes'), ['C:/Users/rydin/AppData/Local/Temp/Unity/Editor/Crashes']);
  assert.deepEqual(at(win, 'claude-temp'), ['C:/Users/rydin/AppData/Local/Temp/claude*/*']);
  assert.deepEqual(at(win, 'claude-edit-diff'), ['C:/Users/rydin/AppData/Local/Temp/claude*/bash-edit-diff']);
  assert.deepEqual(at(win, 'worker-archives'), ['C:/Users/rydin/ff-worker']);
  assert.deepEqual(at(win, 'playtest-sessions'), ['C:/Users/rydin/AppData/LocalLow/Never Games/finalfactory*/PlaytestSessions']);
  // w5306: a worker install's game data root (FF_GAME_DATA_DIR) ages out its playtest sessions too, on every OS.
  assert.deepEqual(at(cleanupRules({ platform: 'win32', home: 'C:\\U', tmp: 'C:\\T', gameDataRoots: ['V:\\ffw\\gamedata'] }, DEFAULT_CLEANUP), 'playtest-sessions'), ['C:/U/AppData/LocalLow/Never Games/finalfactory*/PlaytestSessions', 'V:/ffw/gamedata/PlaytestSessions']);
  assert.deepEqual(at(cleanupRules({ platform: 'linux', home: '/home/b', tmp: '/tmp', gameDataRoots: ['/home/b/ffw/gamedata'] }, DEFAULT_CLEANUP), 'playtest-sessions'), ['/home/b/ffw/gamedata/PlaytestSessions']);
  assert.deepEqual(at(win, 'sandbox-builds'), [], 'only where there are sandboxes');
  assert.deepEqual(at(cleanupRules({ platform: 'win32', home: 'C:\\U', tmp: 'C:\\T', sandboxRoots: ['F:\\ffsb'] }, DEFAULT_CLEANUP), 'sandbox-builds'), ['F:/ffsb/*/Builds']);
  assert.deepEqual(at(win, 'actions-work'), ['C:/Users/rydin/actions-runner*/_work', 'C:/actions-runner*/_work']);
  assert.deepEqual(at(win, 'unity-gi-cache'), ['C:/Users/rydin/AppData/LocalLow/Unity/Caches/GiCache']);
  assert.ok(win.filter((r) => r.id === 'npm-cache').every((r) => r.when === 'low'), 'whole caches only when space is low');
  assert.ok(!win.some((r) => r.id === 'xcode-derived'));
  const tempOld = win.find((r) => r.id === 'temp-old')!;
  assert.deepEqual(tempOld.except, ['claude', 'claude-*'], "Claude Code's temp has its own rule");
  // w7241: the runner move's state file and its marker in the daemon's own temp are never aged out; other temps are as before
  const dt = cleanupRules({ platform: 'linux', home: '/home/u', tmp: '/tmp', daemonTemp: '/home/u/ffw/tmp-daemon' }, DEFAULT_CLEANUP).filter((r) => r.id === 'temp-old');
  assert.deepEqual(dt.find((r) => r.dir === '/home/u/ffw/tmp-daemon')?.except, ['claude', 'claude-*', 'runner-place.json', 'runner-units.json', 'ci-load-gate.json', 'ci-first-lowered.json', 'runner-env.json', 'runner-env', '*.migrated']);
  assert.deepEqual(dt.find((r) => r.dir === '/tmp')?.except, ['claude', 'claude-*']);
  const withAgentTemp = cleanupRules({ platform: 'darwin', home: '/Users/ben', tmp: '/var/folders/xy/T', agentTemp: '/Volumes/scratch/agents' }, DEFAULT_CLEANUP);
  assert.deepEqual(at(withAgentTemp, 'agent-temp'), ['/var/folders/xy/T', '/Volumes/scratch/agents']);
  assert.deepEqual(at(withAgentTemp, 'claude-temp'), ['/var/folders/xy/T/claude*/*', '/Volumes/scratch/agents/claude*/*', '/tmp/claude*/*']);
  assert.deepEqual(at(withAgentTemp, 'xcode-derived'), ['/Users/ben/Library/Developer/Xcode/DerivedData']);
  assert.deepEqual(at(withAgentTemp, 'diagnostic-reports'), ['/Users/ben/Library/Logs/DiagnosticReports']);
  assert.ok(!withAgentTemp.some((r) => r.id === 'crash-dumps'));
  const aged = cleanupRules({ platform: 'win32', home: 'C:\\U', tmp: 'C:\\T' }, { ...DEFAULT_CLEANUP, ageRules: [{ path: 'D:\\builds', olderThanDays: 14 }] });
  assert.deepEqual(aged.filter((r) => r.id === 'age-rule').map((r) => [r.dir, r.olderThanHours]), [['D:\\builds', 14 * 24]]);
});

test('superseded Playwright browsers: every older build of a family, never the newest', () => {
  assert.deepEqual(superseded(['chromium-1181', 'chromium-1200', 'chromium_headless_shell-1181', 'chromium_headless_shell-1200', 'ffmpeg-1011', '.links']).sort(), ['chromium-1181', 'chromium_headless_shell-1181']);
  assert.deepEqual(superseded(['webkit-2000']), []);
});

/** A scratch world: files and folders with ages, git clones in three states. */
function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const age = (p: string, hours: number) => {
    const at = new Date(now - hours * 3_600_000);
    fs.utimesSync(p, at, at);
  };
  /** A folder with one file, everything `hours` old (or a file when `file`). */
  const make = (rel: string, hours: number, file = false) => {
    const p = path.join(root, rel);
    fs.mkdirSync(file ? path.dirname(p) : p, { recursive: true });
    if (file) fs.writeFileSync(p, 'x'.repeat(100));
    else fs.writeFileSync(path.join(p, 'x'), 'x'.repeat(100));
    if (!file) age(path.join(p, 'x'), hours);
    age(p, hours);
    return p;
  };
  // No background maintenance or gc: a detached `git maintenance` after fetch would touch .git after the ages are set.
  const git = (dir: string, ...a: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...a], { stdio: 'ignore' });
  const clone = (rel: string, hours: number, state: 'clean' | 'dirty' | 'unpushed') => {
    const bare = path.join(root, `${path.basename(rel)}.git`);
    execFileSync('git', ['init', '-q', '--bare', bare]);
    const app = path.join(root, rel, 'app');
    fs.mkdirSync(app, { recursive: true });
    git(app, 'init', '-q');
    git(app, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(app, 'remote', 'add', 'origin', bare);
    git(app, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(app, 'fetch', '-q', 'origin');
    if (state === 'dirty') fs.writeFileSync(path.join(app, 'new.txt'), 'work');
    if (state === 'unpushed') git(app, 'commit', '-q', '--allow-empty', '-m', 'local');
    // Everything in it as old as asked, so only the git state decides.
    const walk = (p: string) => {
      for (const n of fs.readdirSync(p)) {
        const c = path.join(p, n);
        if (fs.lstatSync(c).isDirectory()) walk(c);
        age(c, hours);
      }
    };
    walk(path.join(root, rel));
    age(path.join(root, rel), hours);
    return path.join(root, rel);
  };
  return { root, now, make, clone, age };
}

test('plan and run on a real tree: what each rule takes, and everything the guards keep', async (t) => {
  const w = world(t);
  const tmp = path.join(w.root, 'Temp');
  const home = path.join(w.root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const D = 24;
  // temp: scratch, agent temp folders, clones, anything old, Claude Code's task files.
  const oldShot = w.make('Temp/edge-shot-abc123', 5);
  const newShot = w.make('Temp/edge-shot-def456', 0.2);
  const doneAgent = w.make('Temp/ffa-done', 3);
  const liveAgent = w.make('Temp/ffa-live', 30 * D);
  const oldClean = w.clone('Temp/fff-old', 5 * D, 'clean');
  const oldDirty = w.clone('Temp/fff-dirty', 30 * D, 'dirty');
  const oldUnpushed = w.clone('Temp/ffsb-unpushed', 30 * D, 'unpushed');
  const anyOld = w.make('Temp/somethingelse', 8 * D);
  const anyNew = w.make('Temp/somethingfresh', 2 * D);
  const deepFresh = w.make('Temp/oldtop-freshinside', 30 * D);
  fs.writeFileSync(path.join(deepFresh, 'fresh.log'), 'still written'); // touched now, deep inside
  w.age(deepFresh, 30 * D);
  const backups = w.make('Temp/ff-local-backups', 30 * D);
  const sshy = w.make('Temp/.ssh', 30 * D);
  const claudeOld = w.make('Temp/claude/C--proj/sess-old', 4 * D);
  const claudeNew = w.make('Temp/claude/C--proj/sess-new', 1 * D);
  const leftover = w.make('Temp/fff-x.ffclean-1727000000000', 0.1);
  const diffOld = w.make('Temp/claude/bash-edit-diff/539-939-53f1', 13);
  const diffNew = w.make('Temp/claude/bash-edit-diff/539-939-4d00', 2);
  // Build outputs: a sandbox's Builds (the sandbox itself is kept), archives in ff-worker, playtest sessions.
  const buildOld = w.make('ffsb/mp-r2/Builds/win-3f28', 8 * D);
  const buildNew = w.make('ffsb/mp-r2/Builds/win-4aab', 2 * D);
  const sandboxOld = w.make('ffsb/mp-r2/Library/old', 60 * D);
  const tarOld = w.make('home/ff-worker/t87-player.tar', 9 * D, true);
  const notes = w.make('home/ff-worker/notes.md', 90 * D, true);
  const playOld = w.make('home/AppData/LocalLow/Never Games/finalfactory/PlaytestSessions/s-0901', 20 * D);
  const playNew = w.make('home/AppData/LocalLow/Never Games/finalfactory/PlaytestSessions/s-0927', 1 * D);
  const auditOld = w.make('home/AppData/LocalLow/Never Games/finalfactory/DeterminismAudit/r1', 90 * D);
  // Caches and the Actions runner.
  const pwOld = w.make('home/AppData/Local/ms-playwright/chromium-1181', 30 * D);
  const pwNew = w.make('home/AppData/Local/ms-playwright/chromium-1200', 30 * D);
  const dump = w.make('home/AppData/Local/CrashDumps/Unity.exe.42.dmp', 3 * D, true);
  const freshDump = w.make('home/AppData/Local/CrashDumps/Unity.exe.43.dmp', 1, true);
  const npm = w.make('home/AppData/Local/npm-cache/_cacache', 2 * D);
  const job = w.clone('home/actions-runner/_work/ff-factory', 20 * D, 'dirty');
  const tool = w.make('home/actions-runner/_work/_tool', 60 * D);
  // A stale Unity project (Library goes), one open in an editor, one just used, and a linked Library.
  const project = (rel: string, days: number, opts: { lock?: boolean; link?: string } = {}) => {
    const p = path.join(w.root, rel);
    w.make(`${rel}/ProjectSettings`, days * D);
    fs.writeFileSync(path.join(p, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.2f1');
    w.age(path.join(p, 'ProjectSettings', 'ProjectVersion.txt'), days * D);
    if (opts.link) fs.symlinkSync(opts.link, path.join(p, 'Library'), 'junction');
    else w.make(`${rel}/Library/ArtifactDB`, days * D);
    if (opts.link === undefined) w.age(path.join(p, 'Library'), days * D);
    if (opts.lock) {
      w.make(`${rel}/Temp`, days * D);
      fs.writeFileSync(path.join(p, 'Temp', 'UnityLockfile'), '');
    }
    return path.join(p, 'Library');
  };
  const staleLib = project('home/nevergames/FFAlt', 400);
  const openLib = project('home/nevergames/Open', 400, { lock: true });
  const recentLib = project('home/nevergames/Recent', 10);
  const linkedLib = project('home/nevergames/FFAlt_clone_0', 400, { link: staleLib });
  const keptLib = project('home/FinalFactory', 400);

  const env = { platform: 'win32' as const, home, tmp, localAppData: path.join(home, 'AppData', 'Local'), sandboxRoots: [path.join(w.root, 'ffsb')] };
  // The same rules as on Windows, with this OS's paths (the folders are real here).
  const rules = cleanupRules({ ...env, platform: 'win32' }, DEFAULT_CLEANUP).map((r) => ({ ...r, dir: r.dir.replace(/[\\/]/g, path.sep) }));
  const guard: CleanupGuard = { home, keep: [path.join(home, 'FinalFactory'), path.join(w.root, 'ffsb')], inUse: [liveAgent] };
  const plan = async (low: boolean) =>
    (await planCleanup({ rules, guard, low, now: w.now, libraries: { roots: [home], deleteDays: 180 } })).map((i) => i.path).sort();

  const regular = await plan(false);
  const expected = [oldShot, doneAgent, oldClean, anyOld, claudeOld, leftover, diffOld, buildOld, tarOld, playOld, pwOld, dump, job, staleLib].sort();
  assert.deepEqual(regular, expected);
  for (const p of [newShot, liveAgent, oldDirty, oldUnpushed, anyNew, deepFresh, backups, sshy, claudeNew, diffNew, buildNew, sandboxOld, notes, playNew, auditOld, pwNew, freshDump, npm, tool, openLib, recentLib, linkedLib, keptLib]) {
    assert.ok(!regular.includes(p), `kept: ${p}`);
  }
  assert.deepEqual(await plan(true), [...expected, npm].sort(), 'low space adds the whole caches');
  assert.deepEqual((await staleUnityLibraries([home], 30, w.now)).map((l) => l.path).sort(), [keptLib, staleLib].sort(), 'reported: past 30 days, not open, not a link');

  const items = await planCleanup({ rules, guard, low: false, now: w.now, libraries: { roots: [home], deleteDays: 180 } });
  // A new agent started in ffa-done between the plan and the run: the run checks again.
  const r = await runCleanup(items, { ...guard, inUse: [...guard.inUse, doneAgent] });
  assert.deepEqual(r.failed.map((f) => f.path), [doneAgent]);
  assert.match(r.failed[0].why, /refused: in use by a running agent/);
  assert.equal(r.removed.length, expected.length - 1);
  assert.ok(r.bytes > 0 && r.removed.every((x) => x.bytes >= 0));
  for (const p of expected.filter((p) => p !== doneAgent)) assert.ok(!fs.existsSync(p), `removed: ${p}`);
  assert.ok(fs.existsSync(path.join(path.dirname(staleLib), 'ProjectSettings')), 'only the Library of the stale project');
  assert.ok(fs.readdirSync(tmp).every((n) => !/\.ffclean-\d+$/.test(n)), 'nothing left renamed');
  for (const p of [liveAgent, oldDirty, oldUnpushed, backups, sshy, keptLib, tool, buildNew, sandboxOld, notes, auditOld]) assert.ok(fs.existsSync(p), p);
});

test('expandDir: star segments match folders only', async (t) => {
  const w = world(t);
  w.make('actions-runner/_work', 1);
  w.make('actions-runner-2/_work', 1);
  w.make('actions-runner-3', 1); // no _work
  fs.writeFileSync(path.join(w.root, 'actions-runner-file'), 'x');
  assert.deepEqual((await expandDir(path.join(w.root, 'actions-runner*', '_work'))).sort(), [path.join(w.root, 'actions-runner', '_work'), path.join(w.root, 'actions-runner-2', '_work'), path.join(w.root, 'actions-runner-3', '_work')].sort());
  assert.deepEqual(await expandDir(path.join(w.root, 'x')), [path.join(w.root, 'x')]);
});

test('runner: hourly, every 15 minutes below the soft threshold, one notice a day while it cannot get above', async () => {
  let now = Date.parse('2026-09-28T10:00:00Z');
  let free = 200 * GB;
  const passes: boolean[] = [];
  const notices: string[] = [];
  const run: CleanupRun = { removed: [{ path: 'C:/T/a', bytes: 2 * GB, rule: 'temp-old' }], failed: [{ path: 'C:/T/b', why: 'in use (EBUSY)' }], bytes: 2 * GB };
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 120 }),
    diskPaths: () => ['C:/', 'C:/'],
    statfs: async () => ({ free, total: 2000 * GB }),
    pass: async (low) => (passes.push(low), run),
    consumers: async () => [{ path: 'C:/Users/rydin/FFAlt', bytes: 110 * GB }],
    stale: async () => [{ path: 'C:/Users/rydin/FFAlt/Library', days: 400 }],
    log: () => undefined,
    done: (_s, n) => void (n && notices.push(n)),
    now: () => now,
  });
  assert.equal((await r.tick())?.trigger, 'hourly');
  assert.equal(await r.tick(), undefined);
  now += 59 * 60_000;
  assert.equal(await r.tick(), undefined);
  now += 60_000;
  assert.equal((await r.tick())?.trigger, 'hourly');
  free = 100 * GB;
  now += 14 * 60_000;
  assert.equal(await r.tick(), undefined, 'below the soft threshold: every 15 minutes');
  now += 60_000;
  const low = await r.tick();
  assert.equal(low?.trigger, 'low-space');
  assert.deepEqual(passes, [false, false, true]);
  assert.equal(low?.belowSoft, true);
  assert.equal(low?.failed, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /freed 2\.0 GB \(1 item\(s\)\) but only 100\.0 GB is free on disk(?: \([^)]*\))?, below the soft threshold of 120 GB/);
  assert.match(notices[0], /Biggest remaining: C:\/Users\/rydin\/FFAlt 110\.0 GB/);
  assert.match(notices[0], /FFAlt\/Library \(400 days\)/);
  for (let i = 0; i < 4; i++) {
    now += 15 * 60_000;
    await r.tick();
  }
  assert.equal(notices.length, 1, 'not every pass');
  now += 24 * 3_600_000;
  await r.tick();
  assert.equal(notices.length, 2, 'again after a day');
  free = 300 * GB;
  now += 60 * 60_000;
  await r.tick();
  free = 100 * GB;
  now += 15 * 60_000;
  await r.tick();
  assert.equal(notices.length, 3, 'a new episode notices at once');
  assert.match(describeCleanup(r.last!), /^2026-09-\d\d \d\d:\d\d \(low-space\): 1 item\(s\), 2\.0 GB, 1 skipped, 100\.0 GB free on disk \(below the soft 120 GB\)\./);
});

test('thresholds: host soft default, per-machine settings, and what set_app_config accepts', (t) => {
  assert.equal(hostSoftFreeGB({ warnFreeGB: 80, cleanup: { ...DEFAULT_CLEANUP } }), 80, 'unset: the warn level (w1101), no longer warn + 40');
  assert.equal(hostSoftFreeGB({ warnFreeGB: 80, cleanup: { ...DEFAULT_CLEANUP, softFreeGB: 150 } }), 150);
  // A new machine with nothing in config: a 20 GB soft threshold (w1951; it was 80).
  assert.deepEqual(machineCleanupSettings({}, 'm3'), { everyMinutes: 60, softFreeGB: 20, staleOutput: STALE_OUTPUT_DEFAULTS });
  const machines = { cleanup: { softFreeGB: { '*': 70, m3: 40 }, everyMinutes: 30 } };
  assert.deepEqual(machineCleanupSettings({ machines }, 'm3'), { everyMinutes: 30, softFreeGB: 40, staleOutput: STALE_OUTPUT_DEFAULTS });
  assert.deepEqual(machineCleanupSettings({ machines }, 'lothdesktop'), { everyMinutes: 30, softFreeGB: 70, staleOutput: STALE_OUTPUT_DEFAULTS });
  assert.equal(machineCleanupSettings({ machines: { cleanup: { staleOutput: { mode: 'dry-run', shaBuildDays: 5 } } } }, 'm5').staleOutput.mode, 'dry-run', 'machines.cleanup.staleOutput reaches every daemon');

  const cfg = { hostGuard: { warnFreeGB: 80, criticalFreeGB: 40, cleanup: { ...DEFAULT_CLEANUP } } } as unknown as Config;
  assert.throws(() => normalizeSetting('hostGuard.cleanup.softFreeGB', 30, cfg), /from 41 to 2000 \(above hostGuard\.criticalFreeGB\)/);
  assert.equal(normalizeSetting('hostGuard.cleanup.softFreeGB', 60, cfg), 60, 'at or below the warn level is fine (w1101)');
  assert.equal(normalizeSetting('hostGuard.cleanup.softFreeGB', '130', cfg), 130);
  assert.throws(() => normalizeSetting('machines.cleanup.everyMinutes', 5, cfg), /0 \(only when disk space is low\) or/);
  assert.equal(normalizeSetting('machines.cleanup.everyMinutes', 0, cfg), 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appcfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{}');
  const live = { hostGuard: { warnFreeGB: 80, cleanup: { ...DEFAULT_CLEANUP } } } as unknown as Config;
  setAppConfig(file, live, 'machines.cleanup.softFreeGB', 70);
  setAppConfig(file, live, 'machines.cleanup.softFreeGB', 40, { machine: 'm3' });
  setAppConfig(file, live, 'hostGuard.cleanup.everyMinutes', 30);
  assert.deepEqual(live.machines?.cleanup, { softFreeGB: { '*': 70, m3: 40 } });
  assert.equal(live.hostGuard.cleanup.everyMinutes, 30);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { machines: { cleanup: { softFreeGB: { '*': 70, m3: 40 } } }, hostGuard: { cleanup: { everyMinutes: 30 } } });
  assert.throws(() => setAppConfig(file, live, 'hostGuard.cleanup.softFreeGB', 150, { machine: 'm3' }), /machine is only for/);
});

test('runner: a RAM-backed temp folder (the VM\'s tmpfs /tmp) is never the disk; the disk is home and data, temp shown apart (w566)', async () => {
  // fff-portal on 2026-10-06: / (ext4) 101 GB free of 118 GB holding home and data; /tmp a tmpfs of half the 4 GiB RAM.
  const TMPFS = 0x01021994;
  const EXT4 = 0xef53;
  let now = Date.parse('2026-10-06T20:00:00Z');
  const vols: Record<string, VolumeStat> = {
    '/srv/fff/home': { free: 101 * GB, total: 118 * GB, type: EXT4, dev: 2049 },
    '/srv/fff/data': { free: 101 * GB, total: 118 * GB, type: EXT4, dev: 2049 },
    '/tmp': { free: 1.9 * GB, total: 2 * GB, type: TMPFS, dev: 41 },
  };
  const passes: boolean[] = [];
  const notices: string[] = [];
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 60 }),
    diskPaths: () => ['/srv/fff/home', '/srv/fff/data'],
    tempPaths: () => ['/tmp'],
    statfs: async (p) => vols[p],
    pass: async (low) => (passes.push(low), { removed: [], failed: [], bytes: 0 }),
    consumers: async () => [],
    log: () => undefined,
    done: (_s, n) => void (n && notices.push(n)),
    now: () => now,
  });
  const s = await r.tick();
  assert.equal(s?.trigger, 'hourly', 'not low-space: the disk has 101 GB, above the soft 60 GB');
  assert.deepEqual(passes, [false], 'the regular rules, not the low-space ones');
  assert.equal(s?.freeBytes, 101 * GB);
  assert.equal(s?.belowSoft, false);
  assert.deepEqual(s?.temp, [{ path: '/tmp', freeBytes: 1.9 * GB, totalBytes: 2 * GB, ram: true }]);
  assert.equal(notices.length, 0, 'no "cannot free enough disk space" notice');
  assert.match(describeCleanup(s!), /: 0 item\(s\), 0\.0 GB, 101\.0 GB free on disk\. Temp, apart from the disk: \/tmp 1\.9 GB free of 2\.0 GB \(RAM, tmpfs\)\./);

  // The disk itself low: the low-space mode and the notice key off its figure, not the tmpfs's.
  vols['/srv/fff/data'] = { ...vols['/srv/fff/data'], free: 50 * GB };
  now += 15 * 60_000;
  const low = await r.tick();
  assert.equal(low?.trigger, 'low-space');
  assert.equal(low?.freeBytes, 50 * GB);
  assert.equal(low?.belowSoft, true);
  assert.match(notices[0], /only 50\.0 GB is free on disk(?: \([^)]*\))?, below the soft threshold of 60 GB/);

  // A temp folder on the disk's own volume (Ubuntu 24.04, or tmp.mount masked) is not listed again.
  vols['/srv/fff/data'] = { ...vols['/srv/fff/data'], free: 101 * GB };
  vols['/tmp'] = { ...vols['/srv/fff/home'] };
  const same = await r.run('asked');
  assert.equal(same?.freeBytes, 101 * GB);
  assert.equal(same?.temp, undefined);

  // A small temp volume of its own, on disk: shown as one, still never the disk's measure.
  vols['/tmp'] = { free: 1 * GB, total: 2 * GB, type: EXT4, dev: 77 };
  const own = await r.run('asked');
  assert.equal(own?.freeBytes, 101 * GB);
  assert.equal(own?.belowSoft, false);
  assert.deepEqual(own?.temp, [{ path: '/tmp', freeBytes: 1 * GB, totalBytes: 2 * GB, ram: false }]);
  assert.match(describeCleanup(own!), /\/tmp 1\.0 GB free of 2\.0 GB \(a disk volume of its own\)/);
});

test('runner: a RAM volume among the disk paths (a hostDiskPaths entry on a tmpfs) is shown as RAM, not taken for the disk (w566)', async () => {
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 60 }),
    diskPaths: () => ['/srv/fff', '/run/scratch'],
    statfs: async (p) => (p === '/srv/fff' ? { free: 101 * GB, total: 118 * GB, type: 0xef53, dev: 1 } : { free: 0.5 * GB, total: 1 * GB, type: 0x858458f6, dev: 2 }),
    pass: async () => ({ removed: [], failed: [], bytes: 0 }),
    consumers: async () => [],
    log: () => undefined,
    done: () => undefined,
  });
  const s = await r.run('asked');
  assert.equal(s?.freeBytes, 101 * GB);
  assert.deepEqual(s?.temp, [{ path: '/run/scratch', freeBytes: 0.5 * GB, totalBytes: 1 * GB, ram: true }]);
});

test('volumeStat: the free space, size, filesystem type and device of a real folder', async () => {
  const v = await volumeStat(os.tmpdir());
  assert.ok(v && v.total > 0 && v.free >= 0 && v.free <= v.total, JSON.stringify(v));
  assert.equal(typeof v.type, 'number');
  assert.equal(typeof v.dev, 'number');
  assert.equal(await volumeStat(path.join(os.tmpdir(), 'no-such-folder-w566', 'x')), undefined);
});

test("a sandbox's Library caches (w898, w2752): only stale entries routinely, never a live cache whole; below the critical line the caches of the sandbox opened longest ago", async (t) => {
  const w = world(t);
  const home = path.join(w.root, 'home');
  const sandboxes = path.join(w.root, 'sandboxes');
  fs.mkdirSync(home, { recursive: true });
  const H = 3_600_000;
  const file = (rel: string, hours: number, bytes = 10) => {
    const f = path.join(sandboxes, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x'.repeat(bytes));
    const at = new Date(w.now - hours * H);
    fs.utimesSync(f, at, at);
    return f;
  };
  const hex = (c: string) => c.repeat(32);
  /** A sandbox with three Burst player builds, an old BuildCache entry, JIT and the rest of Library, the newest written `hours` ago. */
  const sandbox = (name: string, hours: number, o: { open?: boolean } = {}) => {
    const s = {
      lib: path.join(sandboxes, name, 'Library'),
      burstNew: file(`${name}/Library/BurstCache/Windows-Intel/${hex('a')}.dll`, hours),
      burstMid: file(`${name}/Library/BurstCache/Windows-Intel/${hex('b')}.dll`, hours + 1),
      burstOld: file(`${name}/Library/BurstCache/Windows-Intel/${hex('c')}.dll`, hours + 2),
      manifest: file(`${name}/Library/BurstCache/Windows-Intel/BurstCacheManifest.cm`, hours + 50),
      jit: file(`${name}/Library/BurstCache/JIT/${hex('d')}.dll`, hours + 100),
      buildNew: file(`${name}/Library/BuildCache/ab/h1/v1/a.info`, hours),
      buildOld: file(`${name}/Library/BuildCache/cd/h2/v1/b.bundle`, hours + 30),
      artifacts: file(`${name}/Library/Artifacts/ab/x`, hours + 100),
      BuildCache: path.join(sandboxes, name, 'Library', 'BuildCache'),
      BurstCache: path.join(sandboxes, name, 'Library', 'BurstCache'),
    };
    const ageDirs = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) ageDirs(path.join(d, e.name));
      const at = new Date(w.now - hours * H);
      fs.utimesSync(d, at, at);
    };
    ageDirs(s.lib);
    if (o.open) file(`${name}/Temp/UnityLockfile`, 0, 0);
    return s;
  };
  const idle = sandbox('slot1', 3 * 24); // opened 3 days ago
  const recent = sandbox('slot2', 5); // a build 5 hours ago
  const busy = sandbox('slot3', 0.2); // a build wrote its caches 12 minutes ago
  const open = sandbox('slot4', 30 * 24, { open: true }); // an editor has it, however old
  const all = [idle, recent, busy, open];

  const rules = cleanupRules({ platform: 'win32', home, tmp: path.join(w.root, 'Temp'), cacheRoots: [sandboxes] }, DEFAULT_CLEANUP).map((r) => ({ ...r, dir: r.dir.replace(/[\/]/g, path.sep) }));
  assert.deepEqual(rules.filter((r) => r.id.startsWith('sandbox-lib-cache')).map((r) => [r.id, r.when ?? 'always']), [['sandbox-lib-cache-stale', 'always'], ['sandbox-lib-cache-last-resort', 'critical']]);
  assert.ok(!cleanupRules({ platform: 'win32', home, tmp: 'C:\T' }, DEFAULT_CLEANUP).some((r) => r.id.startsWith('sandbox-lib-cache')), 'only where there are sandboxes');
  const guard: CleanupGuard = { home, keep: [sandboxes], inUse: [] };
  const plan = async (o: { low?: boolean; critical?: boolean; guard?: CleanupGuard } = {}) => (await planCleanup({ rules, guard: o.guard ?? guard, low: o.low, critical: o.critical, now: w.now })).map((i) => i.path).sort();

  const routine = [idle.burstOld, recent.burstOld].sort();
  assert.deepEqual(await plan(), routine, 'the third Burst player build of each idle sandbox, nothing else: not one written minutes ago, not an open project');
  assert.deepEqual(await plan({ low: true }), routine, 'low space wipes no live cache either (it did before w2752)');
  assert.deepEqual(await plan({ guard: { ...guard, inUse: [path.join(sandboxes, 'slot1')] } }), [recent.burstOld], 'never in a sandbox an agent uses');
  assert.deepEqual(await plan({ critical: true }), [...routine, idle.BuildCache, idle.BurstCache].sort(), 'critical: the two caches of the one sandbox opened longest ago, the open one older still is not it');
  for (const s of all) for (const p of [s.burstNew, s.burstMid, s.manifest, s.jit, s.buildNew, s.buildOld, s.artifacts]) assert.ok(!(await plan()).includes(p), `kept: ${p}`);

  const r = await runCleanup(await planCleanup({ rules, guard, now: w.now }), guard);
  assert.deepEqual(r.failed, []);
  assert.ok(!fs.existsSync(idle.burstOld) && !fs.existsSync(recent.burstOld));
  for (const s of all) for (const p of [s.burstNew, s.burstMid, s.manifest, s.jit, s.buildNew, s.buildOld, s.artifacts]) assert.ok(fs.existsSync(p), `kept: ${p}`);
  for (const s of [busy, open]) assert.ok(fs.existsSync(s.burstOld), `kept: ${s.burstOld}`);
});

test('w2752: a pass is critical below CleanupSettings.criticalFreeGB or on a critical trigger, never only because it was asked', async () => {
  let free = 15 * GB;
  const seen: (boolean | undefined)[] = [];
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 80, criticalFreeGB: 10 }),
    diskPaths: () => ['V:/ffw'],
    statfs: async () => ({ free, total: 300 * GB }),
    pass: async (_low, o) => (seen.push(o.critical), { removed: [], failed: [], bytes: 0 }),
    consumers: async () => [],
    log: () => undefined,
    done: () => undefined,
    now: () => 0,
  });
  await r.run('asked');
  free = 9 * GB;
  await r.run('hourly');
  free = 50 * GB;
  await r.run('critical');
  assert.deepEqual(seen, [undefined, true, true]);
});

test("w1918: the soft threshold is at most a quarter of the volume's size, never below the 20 GB clean-up line: an empty 80 GB Dev Drive is not low", async () => {
  assert.equal(softFreeBytes(80, 80 * GB), 20 * GB, "LothLaptop's 80 GB V:: the clean-up line");
  assert.equal(softFreeBytes(80, 122 * GB), Math.floor((122 * GB) / 4), 'a drive sized for one sandbox (w1910): a quarter of it');
  assert.equal(softFreeBytes(80, 900 * GB), 80 * GB, "BEAST's 900 GB: the setting");
  assert.equal(softFreeBytes(80, undefined), 80 * GB, 'size unknown: the setting');
  assert.equal(softFreeBytes(10, 80 * GB), 10 * GB, 'a lower setting stays');
  let free = 76.9 * GB;
  const notices: string[] = [];
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 80 }),
    fitSoftToVolume: true,
    diskPaths: () => ['V:/ffw'],
    statfs: async () => ({ free, total: 80 * GB }),
    pass: async () => ({ removed: [], failed: [], bytes: 0 }),
    consumers: async () => [],
    log: () => undefined,
    done: (_s, n) => void (n && notices.push(n)),
    now: () => 0,
  });
  const s = await r.run('hourly');
  assert.equal(s?.belowSoft, false);
  assert.equal(s?.softFreeGB, 20);
  assert.equal(notices.length, 0, 'no "cannot free enough" notice on an empty drive');
  free = 15 * GB;
  const low = await r.run('hourly');
  assert.equal(low?.belowSoft, true);
  assert.match(notices[0], /only 15\.0 GB is free on disk(?: \([^)]*\))?, below the soft threshold of 20 GB/);
});

test('w6551: the notice reports free space read when a long pass ends, says when, and notes the overrun', async () => {
  let free = 10 * GB;
  let now = 0;
  const notices: string[] = [];
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 30, softFreeGB: 30 }),
    diskPaths: () => ['/d'],
    statfs: async () => ({ total: 200 * GB, free }),
    pass: async () => {
      now += 52 * 60_000; // the pass takes 52 min, and space recovers meanwhile
      free = 11 * GB;
      return { removed: [], failed: [], bytes: 0 };
    },
    consumers: async () => {
      free = 10.9 * GB;
      return [];
    },
    log: () => undefined,
    done: (_s, n) => void (n && notices.push(n)),
    now: () => now,
  });
  const s = await r.run('hourly');
  assert.equal(s?.freeBytes, 10.9 * GB, 'the figure from the end, not the start (10 GB)');
  assert.equal(s?.overranMinutes, 30);
  assert.match(notices[0], /only 10\.9 GB is free on disk \(read at 00:52:00Z, when the pass ended\)/);
  assert.match(notices[0], /ran 52\.0 min, longer than its 30 min interval/);
});

test('w8623: fillRateDue: a fall that crosses the soft threshold before the next pass, and nothing else', () => {
  const now = Date.parse('2026-12-06T08:00:00Z');
  const min = 60_000;
  // m3 on 2026-12-06: 34 GB free at 07:51Z, about 12 GB 20 min later (about 60 GB/h).
  const fast = [{ at: now - 20 * min, free: 54 * GB }];
  const due = fillRateDue(fast, now, 40 * GB, 30 * GB, 45);
  assert.ok(due);
  assert.equal(Math.round(due.gbPerHour), 42);
  assert.ok(due.projectedGB < 30);
  assert.match(due.text, /fell 14\.0 GB in 20 min \(42\.0 GB\/h\): 40\.0 GB free now, about 8\.5 GB by the next pass in 45 min, under the soft threshold of 30\.0 GB/);
  assert.equal(fillRateDue(fast, now, 40 * GB, 30 * GB, 5), undefined, 'the next pass comes before it crosses');
  assert.equal(fillRateDue([{ at: now - 20 * min, free: 41 * GB }], now, 40 * GB, 30 * GB, 45), undefined, 'a slow fall');
  assert.equal(fillRateDue([{ at: now - 20 * min, free: 30 * GB }], now, 40 * GB, 30 * GB, 45), undefined, 'a rise (a pass freed space)');
  assert.equal(fillRateDue([{ at: now - 5 * min, free: 60 * GB }], now, 40 * GB, 30 * GB, 45), undefined, 'under FILL_MIN_SPAN_MS of readings');
  assert.equal(fillRateDue([{ at: now - 40 * min, free: 90 * GB }], now, 40 * GB, 30 * GB, 45), undefined, 'outside FILL_WINDOW_MS');
  assert.equal(fillRateDue(fast, now, 25 * GB, 30 * GB, 45), undefined, 'already below: the low-space start has it');
  assert.equal(fillRateMode(undefined), 'warn');
  assert.equal(fillRateMode('on'), 'on');
  assert.equal(fillRateMode('yes'), 'warn');
  assert.match(fillRateModeLine(undefined), /fill-rate start warn \(the default\)/);
  assert.match(fillRateModeLine('off'), /fill-rate start off \(daemon\.json fillRatePassMode\)/);
});

test('w8623: runner: warn says the early start once per LOW_PASS_MINUTES and starts none; on starts the hourly pass early; off is silent', async () => {
  for (const mode of ['warn', 'on', 'off'] as const) {
    let now = Date.parse('2026-12-06T08:00:00Z');
    let free = 200 * GB;
    const passes: boolean[] = [];
    const said: string[] = [];
    const r = new CleanupRunner({
      settings: () => ({ everyMinutes: 60, softFreeGB: 30, fillRateMode: mode }),
      diskPaths: () => ['/'],
      statfs: async () => ({ free, total: 460 * GB }),
      pass: async (low) => (passes.push(low), { removed: [], failed: [], bytes: 0 }),
      consumers: async () => [],
      stale: async () => [],
      log: () => undefined,
      said: (l) => void said.push(l),
      done: () => undefined,
      now: () => now,
    });
    assert.equal((await r.tick())?.trigger, 'hourly', `${mode}: the first pass`);
    // 60 GB/h from 70 GB free: one reading a minute.
    free = 70 * GB;
    for (let i = 0; i < 20; i++) {
      now += 60_000;
      free -= GB;
      await r.tick();
    }
    if (mode === 'on') {
      assert.equal(passes.length, 2, 'on: an early pass, before the hour');
      assert.match(said[0], /^fill-rate start \(w8623\): the hourly pass starts now: free space fell/);
    } else if (mode === 'warn') {
      assert.equal(passes.length, 1, 'warn: no early pass');
      assert.equal(said.length, 1, 'warn: said once');
      assert.match(said[0], /warn-only \(fillRatePassMode warn\): would start the hourly pass now/);
    } else {
      assert.equal(passes.length, 1);
      assert.deepEqual(said, []);
    }
  }
});
