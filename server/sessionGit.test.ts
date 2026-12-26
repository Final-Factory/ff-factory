import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './testTmp.ts';
import { START_RENAME, heldPartLine, makeSessionGit, probeSessionTmp, realSessionGitFs, removeSessionGit, sessionGitBash, sessionGitDir, sweepSessionGits } from './sessionGit.ts';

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

test('w8269 review: the sweep never follows a link planted for a session Git or for its parent, and leaves an unmarked folder', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8269-'));
  try {
    const root = path.join(base, 'root');
    const git = fakeGit(base);
    const victim = path.join(base, 'victim');
    fs.mkdirSync(path.join(victim, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(victim, 'sub', 'keep.txt'), 'keep');
    fs.writeFileSync(path.join(victim, '.ff-session-git.json'), '{}');
    assert.ok(makeSessionGit(root, git, 'real1').dir);
    const parent = path.dirname(sessionGitDir(root, 'real1'));
    // a junction (a directory link off Windows) named like a session, and a plain folder with no marker
    fs.symlinkSync(victim, path.join(parent, 'planted'), 'junction');
    fs.mkdirSync(path.join(parent, 'nomark', 'x'), { recursive: true });
    const said: string[] = [];
    sweepSessionGits(root, () => true, (l) => said.push(l));
    assert.ok(fs.existsSync(path.join(victim, 'sub', 'keep.txt')), "the planted link's target is untouched");
    assert.ok(fs.existsSync(path.join(parent, 'nomark', 'x')), 'a folder without the marker is left alone');
    assert.ok(!fs.existsSync(sessionGitDir(root, 'real1')), 'the real one is removed');
    assert.match(said.join(" "), /planted is not a session Git/);
    assert.deepEqual(removeSessionGit(path.join(parent, 'planted')), [path.join(parent, 'planted')], 'removeSessionGit refuses a link itself');
    assert.ok(fs.existsSync(path.join(victim, 'sub', 'keep.txt')));

    // the parent itself swapped for a link: nothing below it is swept, and nothing is made through it
    const lk = path.join(parent, 'planted');
    try {
      fs.rmdirSync(lk); // a junction on Windows
    } catch {
      fs.unlinkSync(lk);
    }
    fs.rmSync(parent, { recursive: true, force: true });
    fs.mkdirSync(path.join(victim, 's1'));
    fs.writeFileSync(path.join(victim, 's1', '.ff-session-git.json'), '{}');
    fs.symlinkSync(victim, parent, 'junction');
    sweepSessionGits(root, () => true, () => {});
    assert.ok(fs.existsSync(path.join(victim, 's1', '.ff-session-git.json')));
    assert.match(makeSessionGit(root, git, 'real2').error ?? '', /link or junction/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/** Third review: on a case-insensitive file system `Tools` or `Git-Session` is the same folder, and a link there is caught too. */
test('w8269 review: a link at Tools or Git-Session in another case is never followed by the sweep or the make', { skip: process.platform === 'linux' ? 'Linux names are case-sensitive' : false }, () => {
  for (const at of ['Tools', 'Git-Session']) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8269-'));
    try {
      const root = path.join(base, 'root');
      const git = fakeGit(base);
      const victim = path.join(base, 'victim');
      // the victim looks like a git-session folder (or tools holding one) with a made session and a half-made one
      const sessions = at === 'Tools' ? path.join(victim, 'git-session') : victim;
      for (const s of ['s1', 'x.part']) fs.mkdirSync(path.join(sessions, s), { recursive: true });
      fs.writeFileSync(path.join(sessions, 's1', '.ff-session-git.json'), '{}');
      fs.writeFileSync(path.join(sessions, 's1', 'keep.txt'), 'keep');
      fs.writeFileSync(path.join(sessions, 'x.part', 'keep.txt'), 'keep');
      const linkAt = at === 'Tools' ? path.join(root, 'Tools') : path.join(root, 'tools', 'Git-Session');
      fs.mkdirSync(path.dirname(linkAt), { recursive: true });
      fs.symlinkSync(victim, linkAt, 'junction');
      sweepSessionGits(root, () => true, () => {});
      for (const s of ['s1', 'x.part']) assert.ok(fs.existsSync(path.join(sessions, s, 'keep.txt')), `${at}: ${s} kept`);
      assert.match(makeSessionGit(root, git, 's2').error ?? '', /link or junction/, at);
      assert.ok(!fs.existsSync(path.join(sessions, 's2.part')) && !fs.existsSync(path.join(sessions, 's2')), `${at}: nothing made through it`);
      try {
        fs.rmdirSync(linkAt);
      } catch {
        fs.unlinkSync(linkAt);
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
});

test('w8269 review: a session Git made from an older shared Git is not rebuilt under its session; a new session gets the new Git', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8269-'));
  try {
    const root = path.join(base, 'root');
    const git = fakeGit(base);
    const d = makeSessionGit(root, git, 'up1').dir!;
    assert.equal(fs.readFileSync(path.join(d, 'usr/bin/msys-2.0.dll'), 'utf8'), 'usr/bin/msys-2.0.dll');
    // an update replaces the files with new ones (same size: only the file id tells), so the old hard link keeps the old program
    const dll = path.join(git, 'usr/bin/msys-2.0.dll');
    fs.rmSync(dll);
    fs.writeFileSync(dll, 'usr/bin/msys-2.0.dlL');
    const again = makeSessionGit(root, git, 'up1');
    assert.equal(again.dir, undefined);
    assert.match(again.error ?? '', /older/);
    assert.equal(fs.readFileSync(path.join(d, 'usr/bin/msys-2.0.dll'), 'utf8'), 'usr/bin/msys-2.0.dll', 'left as it was for its running session');
    const fresh = makeSessionGit(root, git, 'up2').dir!;
    assert.equal(fs.readFileSync(path.join(fresh, 'usr/bin/msys-2.0.dll'), 'utf8'), 'usr/bin/msys-2.0.dlL');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('w8269 review: a build that failed half way is never taken as made; the next one is whole', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8269-'));
  try {
    const root = path.join(base, 'root');
    const git = fakeGit(base);
    let links = 0;
    const failing = { ...realSessionGitFs, link: (t: string, at: string) => {
      if (++links === 4) throw new Error('planted failure');
      fs.linkSync(t, at);
    } };
    assert.match(makeSessionGit(root, git, 'half1', failing).error ?? '', /planted failure/);
    assert.ok(!fs.existsSync(sessionGitDir(root, 'half1')), 'nothing at the session path');
    assert.ok(fs.existsSync(`${sessionGitDir(root, 'half1')}.part`), 'the half-made build stays in .part');
    const d = makeSessionGit(root, git, 'half1').dir!;
    for (const f of ['bin/bash.exe', 'bin/git.exe', 'cmd/git.exe', 'usr/bin/msys-2.0.dll', 'usr/bin/bash.exe', 'usr/bin/cygpath.exe', 'top.txt', 'usr/lib/x', 'etc/fstab'])
      assert.ok(fs.existsSync(path.join(d, f)), `${f} after the retry`);
    assert.ok(!fs.existsSync(`${d}.part`));
    // the sweep removes a closed session's half-made .part too
    assert.match(makeSessionGit(root, git, 'half2', { ...realSessionGitFs, link: () => { throw new Error('no'); } }).error ?? '', /no/);
    sweepSessionGits(root, () => true, () => {});
    assert.ok(!fs.existsSync(`${sessionGitDir(root, 'half2')}.part`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('w8269 review: a marker or a link planted in the shared Git is not carried into a session Git', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8269-'));
  try {
    const root = path.join(base, 'root');
    const git = fakeGit(base);
    const victim = path.join(base, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(git, '.ff-session-git.json'), 'planted');
    fs.symlinkSync(victim, path.join(git, 'dev'), 'junction');
    const d = makeSessionGit(root, git, 'pl1').dir!;
    assert.ok(d);
    assert.equal(fs.readFileSync(path.join(git, '.ff-session-git.json'), 'utf8'), 'planted', 'the marker was written in the session folder, not through a link');
    assert.ok(!fs.existsSync(path.join(d, 'dev')), 'a planted link is skipped');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/**
 * The bug itself, live (Windows with the worker root's agent Git, as on LothDesktop): two sessions' Gits, each started with
 * its own TEMP, map /tmp to their own folders, while the shared Git maps both to one.
 */
test("w11616: warn mode's cygpath is started by the Low node, with nothing of the daemon's environment", { skip: win && 'its stand-in node is a shell script; the live test below starts a real one' }, (t) => {
  const dir = tmpDir('w11616-', t);
  const seen = path.join(dir, 'seen.json');
  const node = path.join(dir, 'low');
  fs.writeFileSync(node, `#!/bin/sh\n${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ env: process.env, argv: process.argv.slice(2) }))' -- '${seen}' "$@"\necho /its/temp/\n`, { mode: 0o755 });
  const kept = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'secret';
  try {
    assert.ok(probeSessionTmp(path.join(dir, 'git'), '/its/temp', node));
  } finally {
    if (kept === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = kept;
  }
  const { env, argv } = JSON.parse(fs.readFileSync(seen, 'utf8')) as { env: NodeJS.ProcessEnv; argv: string[] };
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.TEMP, '/its/temp');
  assert.deepEqual(argv.slice(-3), [path.join(dir, 'git', 'usr', 'bin', 'cygpath.exe'), '-w', '/tmp']);
});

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
      return probeSessionTmp(r.dir!, temps[i], process.execPath);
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

/** The real file system with a rename refused `times` times with `code`. */
function refusing(times: number, code = 'EPERM') {
  const seen = { calls: 0 };
  const rename = (a: string, b: string) => {
    if (++seen.calls <= times) throw Object.assign(new Error(`${code}: operation not permitted, rename '${a}' -> '${b}'`), { code });
    realSessionGitFs.rename(a, b);
  };
  return { seen, f: { ...realSessionGitFs, rename } };
}

test('w11594: a rename refused for a moment is tried again, and the session gets its own Git', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w11594-'));
  try {
    const root = path.join(base, 'root');
    const git = fakeGit(base);
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const { seen, f } = refusing(2, code);
      const dir = sessionGitDir(root, code);
      assert.deepEqual(makeSessionGit(root, git, code, f, { tries: 5, ms: 1 }), { dir, refused: 2 });
      assert.equal(seen.calls, 3);
      assert.ok(fs.existsSync(sessionGitBash(dir)));
      assert.ok(!fs.existsSync(`${dir}.part`));
    }
    const other = refusing(9, 'ENOSPC');
    assert.match(makeSessionGit(root, git, 'full', other.f, { tries: 5, ms: 1 }).error ?? '', /ENOSPC/);
    assert.equal(other.seen.calls, 1, 'another error is not tried again');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('w11594: the waits of a start stay within a few seconds', () => {
  let waits = 0;
  for (let i = 1; i < START_RENAME.tries; i++) waits += START_RENAME.ms * i;
  assert.ok(waits <= 3000, `${waits} ms`);
});

test('w11594: a rename refused to the last try gives the error (the shared Git is kept); the .part goes only once its session is closed', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w11594-'));
  try {
    const root = path.join(base, 'root');
    const git = fakeGit(base);
    const { seen, f } = refusing(Infinity);
    const made = makeSessionGit(root, git, 'held1', f, { tries: 3, ms: 1 });
    const part = `${sessionGitDir(root, 'held1')}.part`;
    assert.equal(made.dir, undefined);
    assert.match(made.error ?? '', /EPERM/);
    assert.equal(made.refused, 3);
    assert.equal(made.held, part);
    assert.equal(seen.calls, 3);

    const said: string[] = [];
    sweepSessionGits(root, () => false, (l) => said.push(l));
    assert.ok(fs.existsSync(part), "a live session's .part is left alone");
    sweepSessionGits(root, (s) => s === 'held1', (l) => said.push(l));
    assert.ok(!fs.existsSync(part));
    assert.match(said.join('\n'), /removed held1\.part's Git/);
    assert.ok(fs.existsSync(path.join(git, 'usr/lib/x')), 'the shared Git behind its junctions is whole');
    assert.ok(fs.existsSync(path.join(git, 'usr/bin/bash.exe')));

    // the same session's next start makes it anew over a leftover .part
    makeSessionGit(root, git, 'held2', refusing(Infinity).f, { tries: 1, ms: 1 });
    assert.equal(makeSessionGit(root, git, 'held2').dir, sessionGitDir(root, 'held2'));
    assert.ok(!fs.existsSync(`${sessionGitDir(root, 'held2')}.part`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('w11594: the line about what held the .part names the holders, or says why it cannot', async () => {
  assert.match(await heldPartLine('p', async () => ({ holders: ['pid 7 bash'], unread: 0 })), /held p .*: pid 7 bash$/);
  assert.match(await heldPartLine('p', async () => ({ holders: [], unread: 2 })), /no worker's process holds it now; 2 process\(es\) could not be read.*virus scanner/);
  assert.match(await heldPartLine('p', async () => ({ error: 'no answer' })), /could not be read \(no answer\)/);
  assert.match(await heldPartLine('p', async () => Promise.reject(new Error('spawn failed'))), /could not be read \(spawn failed\)/);
});
