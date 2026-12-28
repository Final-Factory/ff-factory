import './testLocalRemotes.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { BUILD_MAX_MS, BUILD_TEMP_FILE, buildRuns, parseBuildTemp } from './buildTemp.ts';
import { saveWork } from './saveWork.ts';
import { fencedPs } from './testProcs.ts';

const BURST = 'ProjectSettings/BurstAotSettings_StandaloneWindows.json';
const SETTINGS = 'ProjectSettings/ProjectSettings.asset';
const BRANCH = 'sandbox/slot2-w11465';
const MSG = 'FF Factory: saved the uncommitted work left in lothdesktop/slot2 (w2358)';
/** The file PR #4940 got (f9a559e157): CpuTargetsX64 24 is the project's, 16 the build's. */
const burst = (x64: number, optimizeFor = 1, safety = false) =>
  `{\n  "MonoBehaviour": {\n    "Version": 4,\n    "EnableSafetyChecks": ${safety},\n    "DebugDataKind": 0,\n    "CpuMinTargetX64": 0,\n    "CpuMaxTargetX64": 0,\n    "CpuTargetsX32": 6,\n    "CpuTargetsX64": ${x64},\n    "OptimizeFor": ${optimizeFor}\n  }\n}\n`;

/**
 * A pid no process has: past every system's highest. Not one that has just ended (w11645): Windows gave that number to
 * the next git or bash within 2 s, and 9 of 180 runs then found "the build" running.
 */
const GONE_PID = 2 ** 31 - 4;

function sandbox(t: TestContext, crlf = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-buildtemp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const main = path.join(root, 'main');
  const work = path.join(root, 'work');
  const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' }).toString().trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  execFileSync('git', ['clone', '-q', origin, main], { stdio: 'pipe' });
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.autocrlf', String(crlf)], ['core.safecrlf', 'false']]) git(main, 'config', k, v);
  git(main, 'switch', '-q', '-c', 'master');
  const write = (rel: string, text: string, dir = work) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write(BURST, burst(24), main);
  write(SETTINGS, 'defines: A\n', main);
  write('a.cs', 'a\n', main);
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'base');
  git(main, 'push', '-q', '-u', 'origin', 'master');
  // A linked worktree, as a sandbox is: its git dir is its own.
  git(main, 'worktree', 'add', '-q', '-b', BRANCH, work);
  git(work, 'push', '-q', '-u', 'origin', BRANCH);
  const marker = path.join(git(work, 'rev-parse', '--absolute-git-dir'), BUILD_TEMP_FILE);
  return {
    work,
    marker,
    write,
    read: (rel: string) => fs.readFileSync(path.join(work, rel), 'utf8').replaceAll('\r\n', '\n'),
    git: (...a: string[]) => git(work, ...a),
    head: git(work, 'rev-parse', 'HEAD'),
    onOrigin: (ref: string) => git(origin, 'rev-parse', ref),
    showOrigin: (ref: string, rel: string) => `${git(origin, 'show', `${ref}:${rel}`)}\n`,
    sides: () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ff-saved').split('\n').filter(Boolean),
    /** What build_player.sh does before its build pass: write the setting, then say so. */
    build(pid: number, started = Date.now()) {
      const before = git(work, 'rev-parse', `HEAD:${BURST}`);
      write(BURST, burst(16));
      const after = git(work, 'hash-object', '-w', '--', BURST);
      fs.writeFileSync(marker, `v1\npid ${pid}\nstarted ${Math.floor(started / 1000)}\nscope ProjectSettings/\nfile ${before} ${after} ${BURST}\n`);
    },
    save: () => saveWork({ dir: work, branch: BRANCH, message: MSG }),
  };
}

for (const crlf of [false, true])
  test(`w11620 a killed build's Burst setting is put back, not committed (autocrlf ${crlf})`, async (t) => {
    const s = sandbox(t, crlf);
    s.build(GONE_PID);
    const res = await s.save();
    assert.equal(res.sha, undefined);
    assert.equal(s.git('rev-parse', 'HEAD'), s.head);
    assert.equal(s.onOrigin(BRANCH), s.head);
    assert.equal(s.read(BURST), burst(24));
    assert.equal(s.git('status', '--porcelain'), '');
    assert.equal(fs.existsSync(s.marker), false);
    assert.match(res.notes.join('; '), /left out 1 file\(s\) a build changed for its own use .*BurstAotSettings_StandaloneWindows\.json; nothing else to save/);
  });

test('w11620 other work beside a killed build is saved, without the setting', async (t) => {
  const s = sandbox(t);
  s.build(GONE_PID);
  s.git('add', '-A'); // staged, too
  s.write('a.cs', 'edited\n');
  const res = await s.save();
  assert.equal(res.pushed, true);
  assert.equal(s.git('show', '--name-only', '--format=', 'HEAD'), 'a.cs');
  assert.equal(s.git('status', '--porcelain'), '');
});

test("w11645 a killed build whose pid another process got counts as gone, and its setting is put back", async (t) => {
  fencedPs(t);
  const s = sandbox(t);
  const spawned = Date.now();
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120_000)'], { stdio: 'ignore' });
  t.after(() => other.kill());
  // The build declared itself just before this process started: 1.3 s, as measured on Windows. ps gives whole seconds.
  s.build(other.pid!, spawned - (process.platform === 'win32' ? 1_300 : 3_000));
  s.write('a.cs', 'edited\n');
  await s.save();
  assert.equal(other.exitCode, null, 'the pid still answers');
  assert.equal(s.read(BURST), burst(24));
  assert.equal(s.git('status', '--porcelain'), '');
  assert.equal(fs.existsSync(s.marker), false);
});

test('w11645 a pid that answers is the build only when its process started before the declaration', async () => {
  const b = { pid: 42, startedMs: 1_000_000, scopes: [], files: [] };
  const runs = (born: number | undefined, ...answers: boolean[]) => buildRuns(b, 1_010_000, async () => born, () => answers.shift()!);
  assert.equal(await runs(990_000, true), true);
  assert.equal(await runs(1_000_999, true, true), true, 'started is cut to the whole second');
  assert.equal(await runs(1_001_001, true, true), false, 'another process, a second later');
  assert.equal(await runs(1_001_307, true, true), false, 'the bash.exe of run 52058335573');
  assert.equal(await runs(undefined, true, true), true, 'unreadable: left alone');
  assert.equal(await runs(undefined, true, false), false, 'ended during the look');
  assert.equal(await runs(990_000, false), false);
});

test("w11620 a worker's own edit of the same file is saved without the build's change", async (t) => {
  const s = sandbox(t);
  s.build(GONE_PID);
  s.write(BURST, burst(16, 1, true));
  const res = await s.save();
  assert.equal(res.files, 1);
  assert.equal(s.showOrigin(BRANCH, BURST), burst(24, 1, true));
  assert.equal(s.read(BURST), burst(24, 1, true));
  assert.equal(s.git('status', '--porcelain'), '');
  assert.deepEqual(s.sides(), []);
});

test('w11620 an edit that overlaps the build goes to a side branch the commit names', async (t) => {
  const s = sandbox(t);
  s.build(GONE_PID);
  s.write(BURST, burst(16, 2)); // the line below the build's
  s.write('a.cs', 'edited\n');
  await s.save();
  const [side, ...more] = s.sides();
  assert.deepEqual(more, []);
  assert.equal(s.showOrigin(side, BURST), burst(16, 2));
  assert.equal(s.showOrigin(BRANCH, BURST), burst(24));
  assert.equal(s.git('show', '--name-only', '--format=', 'HEAD'), 'a.cs');
  assert.ok(s.git('log', '-1', '--format=%B').includes(side));
  assert.equal(s.git('status', '--porcelain'), '');
});

test('w11620 a settings change no one declared, after a build was killed, goes to a side branch', async (t) => {
  const s = sandbox(t);
  s.build(GONE_PID);
  s.write(SETTINGS, 'defines: A;BUILD\n');
  const res = await s.save();
  assert.equal(res.sha, undefined);
  assert.equal(s.onOrigin(BRANCH), s.head);
  const [side] = s.sides();
  assert.equal(s.showOrigin(side, SETTINGS), 'defines: A;BUILD\n');
  assert.ok(res.notes.join('; ').includes(side));
  assert.equal(s.read(SETTINGS), 'defines: A\n');
});

test('w11620 a side branch that cannot be pushed refuses the save and changes nothing', async (t) => {
  const s = sandbox(t);
  s.build(GONE_PID);
  s.write(SETTINGS, 'defines: A;BUILD\n');
  s.git('remote', 'set-url', 'origin', path.join(s.work, 'gone.git'));
  await assert.rejects(s.save(), /pushing the side branch ff-saved\/.* failed/);
  assert.equal(s.read(SETTINGS), 'defines: A;BUILD\n');
  assert.equal(s.read(BURST), burst(16));
  assert.equal(fs.existsSync(s.marker), true);
});

test('w11620 while the build runs its files are left alone, and other work is still saved', async (t) => {
  const s = sandbox(t);
  s.build(process.pid);
  await assert.rejects(s.save(), /a build runs there and only its own temporary settings are uncommitted/);
  assert.equal(s.onOrigin(BRANCH), s.head);

  s.write('a.cs', 'edited\n');
  const res = await s.save();
  assert.equal(res.pushed, true);
  assert.equal(s.git('show', '--name-only', '--format=', 'HEAD'), 'a.cs');
  assert.equal(s.read(BURST), burst(16), 'the build still reads its setting');
  assert.equal(fs.existsSync(s.marker), true);

  s.write(BURST, burst(16, 1, true));
  await s.save();
  assert.equal(s.showOrigin(BRANCH, BURST), burst(24, 1, true));
  assert.equal(s.read(BURST), burst(16, 1, true));
});

test('w11620 saves of a running build push one overlapping edit once', async (t) => {
  const s = sandbox(t);
  s.build(process.pid);
  s.write(BURST, burst(16, 2));
  for (const text of ['one\n', 'two\n']) {
    s.write('a.cs', text);
    await s.save();
  }
  assert.equal(s.sides().length, 1);
  assert.equal(s.read(BURST), burst(16, 2));
});

test('w11620 with no declaration, or one cut short, the change is saved as before', async (t) => {
  const s = sandbox(t);
  s.build(GONE_PID);
  fs.writeFileSync(s.marker, 'v1\npid 12\n');
  assert.equal((await s.save()).files, 1);
  assert.equal(s.showOrigin(BRANCH, BURST), burst(16));
});

test('w11620 a declaration is read with CRLF and spaces in a path; an old one counts as gone', async () => {
  const id = 'a'.repeat(40);
  const b = parseBuildTemp(`v1\r\npid ${process.pid}\r\nstarted 1000\r\nscope ProjectSettings/\r\nfile ${id} ${id} Assets/My File.asset\r\n`);
  assert.deepEqual(b, { pid: process.pid, startedMs: 1_000_000, scopes: ['ProjectSettings/'], files: [{ before: id, after: id, path: 'Assets/My File.asset' }] });
  const born = async () => 999_000;
  assert.equal(await buildRuns(b!, 1_000_000 + BUILD_MAX_MS, born), true);
  assert.equal(await buildRuns(b!, 1_000_001 + BUILD_MAX_MS, born), false);
  assert.equal(parseBuildTemp('v2\npid 1\nstarted 1\n'), undefined);
});
