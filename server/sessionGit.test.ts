import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeSessionGit, probeSessionTmp, removeSessionGit, sessionGitBash, sessionGitDir, sweepSessionGits } from './sessionGit.ts';

const win = process.platform === 'win32';
/** The Git this session's Bash comes from (testEnv keeps CLAUDE_CODE_GIT_BASH_PATH): <git>\bin\bash.exe. */
const liveGit = (): string | undefined => {
  const b = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  const g = b ? path.dirname(path.dirname(b)) : undefined;
  return g && fs.existsSync(path.join(g, 'usr', 'bin', 'msys-2.0.dll')) ? g : undefined;
};

/** A fake Git folder shaped like PortableGit's top levels. */
function fakeGit(base: string): string {
  const g = path.join(base, 'git');
  for (const d of ['bin', 'cmd', 'etc', 'mingw64/bin', 'usr/bin/core', 'usr/lib', 'usr/share', 'tmp']) fs.mkdirSync(path.join(g, d), { recursive: true });
  for (const f of ['bin/bash.exe', 'bin/git.exe', 'cmd/git.exe', 'etc/fstab', 'mingw64/bin/git.exe', 'usr/bin/msys-2.0.dll', 'usr/bin/bash.exe', 'usr/bin/cygpath.exe', 'usr/lib/x', 'usr/bin/core/y', 'tmp/z', 'top.txt'])
    fs.writeFileSync(path.join(g, f), f);
  return g;
}

test('a session Git links bin, cmd and usr\\bin, junctions every other folder, and leaves out tmp', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8269-'));
  try {
    const root = path.join(base, 'root');
    const git = fakeGit(base);
    const r = makeSessionGit(root, git, 'abc123');
    assert.equal(r.dir, sessionGitDir(root, 'abc123'), r.error ?? '');
    const d = r.dir!;
    // the directory entry: Node 24 on Windows reads a junction as a folder from lstat and readlink fails on it (measured, w8269)
    const isLink = (p: string) => !!fs.readdirSync(path.dirname(path.join(d, p)), { withFileTypes: true }).find((e) => e.name === path.basename(p))?.isSymbolicLink();
    for (const f of ['bin/bash.exe', 'cmd/git.exe', 'usr/bin/msys-2.0.dll', 'usr/bin/cygpath.exe', 'top.txt']) {
      const p = path.join(d, f);
      assert.ok(!isLink(f) && fs.statSync(p).isFile(), f);
      // a hard link: the same file as the Git's
      assert.equal(fs.statSync(p).ino, fs.statSync(path.join(git, f)).ino, f);
    }
    for (const dir of ['bin', 'cmd', 'usr', 'usr/bin']) assert.ok(!isLink(dir) && fs.lstatSync(path.join(d, dir)).isDirectory(), dir);
    for (const j of ['etc', 'mingw64', 'usr/lib', 'usr/share', 'usr/bin/core']) assert.ok(isLink(j), `${j} is a junction`);
    assert.equal(fs.readFileSync(path.join(d, 'usr/lib/x'), 'utf8'), 'usr/lib/x');
    assert.ok(!fs.existsSync(path.join(d, 'tmp')), "the Git's own tmp is not carried over");
    assert.equal(sessionGitBash(d), path.join(d, 'bin', 'bash.exe'));
    // made once: a second call finds it
    assert.equal(makeSessionGit(root, git, 'abc123').dir, d);
    // a session id that is not a folder name is refused
    assert.ok(makeSessionGit(root, git, '../x').error);

    // removed without entering a junction: the shared Git keeps every file
    assert.deepEqual(removeSessionGit(d), []);
    assert.ok(!fs.existsSync(d));
    for (const f of ['etc/fstab', 'usr/lib/x', 'usr/bin/core/y', 'usr/bin/msys-2.0.dll', 'mingw64/bin/git.exe']) assert.ok(fs.existsSync(path.join(git, f)), `${f} kept`);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the sweep removes only closed sessions\' Gits', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8269-'));
  try {
    const root = path.join(base, 'root');
    const git = fakeGit(base);
    for (const s of ['live1', 'gone2']) assert.ok(makeSessionGit(root, git, s).dir);
    const said: string[] = [];
    sweepSessionGits(root, (s) => s === 'gone2', (l) => said.push(l));
    assert.ok(fs.existsSync(sessionGitDir(root, 'live1')));
    assert.ok(!fs.existsSync(sessionGitDir(root, 'gone2')));
    assert.match(said.join('\n'), /removed gone2's Git/);
    assert.ok(fs.existsSync(path.join(git, 'usr/lib/x')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/**
 * The bug itself, live (Windows with the worker root's agent Git, as on LothDesktop): two sessions' Gits, each started with
 * its own TEMP, map /tmp to their own folders, while the shared Git maps both to one.
 */
test('two session Gits give two sessions two /tmp folders (Windows, live)', { skip: !win || !liveGit() ? 'needs Windows and Git Bash (CLAUDE_CODE_GIT_BASH_PATH)' : false }, (t) => {
  const git = liveGit()!;
  // the session Gits must be on the Git's volume (hard links): a scratch root beside it, under the test's own temp
  const base = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'w8269-live-'));
  if (path.parse(base).root.toLowerCase() !== path.parse(git).root.toLowerCase()) {
    t.skip("the temp folder is not on the Git's volume");
    fs.rmSync(base, { recursive: true, force: true });
    return;
  }
  const dirs: string[] = [];
  try {
    const root = path.join(base, 'root');
    const temps = ['t1', 't2'].map((t) => path.join(base, t));
    for (const t of temps) fs.mkdirSync(t);
    const got = ['s1', 's2'].map((s, i) => {
      const r = makeSessionGit(root, git, `w8269test${s}${process.pid}`);
      assert.ok(r.dir, r.error ?? '');
      dirs.push(r.dir!);
      return probeSessionTmp(r.dir!, temps[i]);
    });
    assert.deepEqual(got.map((g) => g?.toLowerCase()), temps.map((t) => t.toLowerCase()));
    // and bash itself agrees
    const b = spawnSync(sessionGitBash(dirs[0]), ['-c', 'cygpath -w /tmp'], { env: { ...process.env, TEMP: temps[0], TMP: temps[0] }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(b.stdout.trim().replace(/\\+$/, '').toLowerCase(), temps[0].toLowerCase(), b.stderr);
  } finally {
    for (const d of dirs) removeSessionGit(d);
    fs.rmSync(base, { recursive: true, force: true });
  }
});
