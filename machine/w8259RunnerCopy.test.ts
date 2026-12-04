// w8259 (w8255 follow-up): the runner move copies the runner's folder with its own walk (runnerCopy.ts), not fs.promises.cp. A job
// can write the runner's folder while it is copied: a file swapped for a link after the copy's look must not be read through, a
// FIFO swapped in must not be waited on, a folder swapped for a link or a junction must not be walked through, and a junction
// anywhere in the folder (ReFS: lstat calls it a folder) must not be followed. Moves that could block run in a child with a time
// limit, so a copy that waits fails the test instead of hanging it. Link tests run wherever a symlink can be made, not by OS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { copyRunnerFolder } from './runnerCopy.ts';
import { stageDirOf } from './runnerMove.ts';

const win = process.platform === 'win32';
const posix = { skip: win ? 'Windows has no FIFOs' : false };
const plat = win ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8259-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), '');
    fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const symlinks = canSymlink();
const links = { skip: symlinks ? false : 'no file symlinks here (Windows without Developer Mode or admin)' };
/** A folder link: a junction on Windows (no privilege needed), a symlink elsewhere. */
const dirLink = (target: string, at: string) => fs.symlinkSync(target, at, win ? 'junction' : 'dir');

const SECRET = 'SECRET-outside-the-runner-folder\n';

/** A runner folder `from` (bin/Runner.Listener, bin/lib/a.txt, a nested _work kept, a top _work left out), a secret file and folder outside it. */
function planted() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8259-'));
  const from = path.join(base, 'old');
  const wr = path.join(base, 'ffw');
  const to = path.join(wr, 'ffu-runners', 'ffu-x');
  for (const d of ['bin/lib', 'bin/_work', '_work/r']) fs.mkdirSync(path.join(from, d), { recursive: true });
  fs.writeFileSync(path.join(from, 'bin', 'Runner.Listener'), 'listener');
  fs.writeFileSync(path.join(from, 'bin', 'lib', 'a.txt'), 'a');
  fs.writeFileSync(path.join(from, 'bin', '_work', 'kept'), 'k');
  fs.writeFileSync(path.join(from, '_work', 'r', 'big'), 'x');
  fs.writeFileSync(path.join(from, '.runner'), '{}');
  const secretFile = path.join(base, 'secret.txt');
  fs.writeFileSync(secretFile, SECRET);
  const secretDir = path.join(base, 'secret-dir');
  fs.mkdirSync(secretDir);
  fs.writeFileSync(path.join(secretDir, 'secret.txt'), SECRET);
  return { base, from, wr, to, secretFile, secretDir, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

/** Every file under `dir` whose bytes are the secret (links not followed). */
function secretsIn(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && fs.readFileSync(p, 'utf8') === SECRET) found.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return found;
}

test('the walk copies files, folders, modes and times, leaves out only the top-level folders named, and keeps links as links', async () => {
  const t = planted();
  try {
    if (!win) fs.chmodSync(path.join(t.from, 'bin', 'Runner.Listener'), 0o755);
    if (!win) fs.chmodSync(path.join(t.from, 'bin', 'lib'), 0o750);
    // past the umask: the copy keeps the source's mode exactly
    if (!win) fs.chmodSync(path.join(t.from, '.runner'), 0o666);
    const old = new Date('2026-01-02T03:04:05Z');
    fs.utimesSync(path.join(t.from, 'bin', 'lib', 'a.txt'), old, old);
    if (symlinks) {
      fs.symlinkSync('lib/a.txt', path.join(t.from, 'bin', 'rel-link'), 'file');
      fs.symlinkSync(t.secretFile, path.join(t.from, 'bin', 'abs-link'), 'file');
      fs.symlinkSync(path.join(t.base, 'gone'), path.join(t.from, 'bin', 'dangling'), 'file');
    }
    const dest = path.join(t.base, 'copy');
    await copyRunnerFolder(t.from, dest, { skipTop: ['_work'], timeoutMs: 30_000 });
    assert.deepEqual(fs.readdirSync(dest).sort(), ['.runner', 'bin']);
    assert.equal(fs.readFileSync(path.join(dest, 'bin', 'Runner.Listener'), 'utf8'), 'listener');
    assert.equal(fs.readFileSync(path.join(dest, 'bin', '_work', 'kept'), 'utf8'), 'k', 'a nested _work is copied');
    assert.equal(fs.statSync(path.join(dest, 'bin', 'lib', 'a.txt')).mtimeMs, old.getTime());
    if (!win) {
      assert.equal(fs.statSync(path.join(dest, 'bin', 'Runner.Listener')).mode & 0o777, 0o755);
      assert.equal(fs.statSync(path.join(dest, 'bin', 'lib')).mode & 0o777, 0o750, 'a folder keeps its mode');
      assert.equal(fs.statSync(path.join(dest, '.runner')).mode & 0o777, 0o666, 'a file keeps its mode past the umask');
    }
    if (symlinks) {
      for (const n of ['rel-link', 'abs-link', 'dangling']) assert.ok(fs.lstatSync(path.join(dest, 'bin', n)).isSymbolicLink(), n);
      // Windows stores a relative link's text with backslashes: the copy's text is the source's, whatever it is
      for (const n of ['rel-link', 'abs-link', 'dangling']) assert.equal(fs.readlinkSync(path.join(dest, 'bin', n)), fs.readlinkSync(path.join(t.from, 'bin', n)), n);
      assert.deepEqual(secretsIn(dest), [], 'a link is copied as its text, never as what it leads to');
    }
  } finally {
    t.done();
  }
});

test('a file swapped for a link after the look is not read through', links, async () => {
  const t = planted();
  try {
    const dest = path.join(t.base, 'copy');
    const swap = { rel: 'bin/lib/a.txt', kind: 'link', target: t.secretFile } as const;
    await assert.rejects(copyRunnerFolder(t.from, dest, { timeoutMs: 10_000, test: swap }), /bin\/lib\/a\.txt (became a link|was replaced) while it was copied/);
    assert.deepEqual(secretsIn(dest), []);
  } finally {
    t.done();
  }
});

test('a FIFO swapped in after the look is refused without waiting on it', posix, async () => {
  const t = planted();
  try {
    const dest = path.join(t.base, 'copy');
    const started = Date.now();
    await assert.rejects(copyRunnerFolder(t.from, dest, { timeoutMs: 10_000, test: { rel: 'bin/Runner.Listener', kind: 'fifo' } }), /became a FIFO while it was copied/);
    assert.ok(Date.now() - started < 9_000, 'refused at once, not ended by the time limit');
  } finally {
    t.done();
  }
});

test('a folder swapped for a link or a junction after the look is not walked through', async (c) => {
  if (!win && !symlinks) return c.skip('no symlinks here');
  const t = planted();
  try {
    const dest = path.join(t.base, 'copy');
    await assert.rejects(copyRunnerFolder(t.from, dest, { timeoutMs: 10_000, test: { rel: 'bin/lib', kind: 'dirlink', target: t.secretDir } }), /bin\/lib was swapped while it was copied/);
    assert.deepEqual(secretsIn(dest), []);
  } finally {
    t.done();
  }
});

test('a FIFO, and a junction lstat calls a folder, refuse the copy', async (c) => {
  const t = planted();
  try {
    const dest = path.join(t.base, 'copy');
    if (win) {
      dirLink(t.secretDir, path.join(t.from, 'bin', 'j'));
      // NTFS: lstat calls it a link, copied as one (never entered); ReFS: a folder, refused as a junction
      try {
        await copyRunnerFolder(t.from, dest, { timeoutMs: 10_000 });
        assert.ok(fs.lstatSync(path.join(dest, 'bin', 'j')).isSymbolicLink());
      } catch (e) {
        assert.match((e as Error).message, /bin\/j is a junction/);
      }
      assert.deepEqual(secretsIn(dest), []);
      return c.skip('Windows has no FIFOs');
    }
    spawnSync('mkfifo', [path.join(t.from, 'bin', 'pipe')]);
    await assert.rejects(copyRunnerFolder(t.from, dest, { timeoutMs: 10_000 }), /bin\/pipe is a FIFO/);
  } finally {
    t.done();
  }
});

/** Runs the move's copy of `from` to `to` in a child node and answers what it printed; fails when the child takes over `limit` ms. */
function moveInChild(wr: string, from: string, to: string, limit = 20_000): string {
  const url = pathToFileURL(path.join(import.meta.dirname, 'runnerMove.ts')).href;
  const code = `import(${JSON.stringify(url)}).then(async (m) => {
    const [wr, from, to, plat] = process.argv.slice(1);
    const ops = m.moveOps({ platform: plat, workerRoot: wr, uid: 0, exec: async () => '' });
    let out = 'copied';
    try { await ops.copy({ name: 'ffu-x', root: from }, to); } catch (e) { out = 'threw: ' + e.message; }
    process.stdout.write(out);
    process.exit(0);
  });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, wr, from, to, plat], { timeout: limit, encoding: 'utf8' });
  assert.equal(r.error, undefined, `the move's copy did not finish within ${limit / 1000} s (it waited): ${String(r.error)}`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

// the move's own copy goes through the walk: the old cp failed on a FIFO with its own words (ERR_FS_CP_FIFO_PIPE), the walk
// with these
test('the move: a FIFO in the runner folder is refused by the walk, not cp', posix, () => {
  const t = planted();
  try {
    spawnSync('mkfifo', [path.join(t.from, 'bin', 'pipe')]);
    assert.match(moveInChild(t.wr, t.from, t.to), /^threw: .*bin\/pipe is a FIFO: not moved/);
    assert.equal(fs.existsSync(t.to), false);
  } finally {
    t.done();
  }
});

test('a junction that leads nowhere is never dropped from the copy in silence', { skip: win ? false : 'junctions are Windows only' }, async () => {
  const t = planted();
  try {
    const dest = path.join(t.base, 'copy');
    const gone = path.join(t.base, 'gone-dir');
    fs.mkdirSync(gone);
    dirLink(gone, path.join(t.from, 'bin', 'j'));
    fs.rmdirSync(gone);
    // NTFS: lstat calls it a link, copied as one; ReFS: lstat finds nothing there, and the copy is refused
    try {
      await copyRunnerFolder(t.from, dest, { timeoutMs: 10_000 });
      assert.ok(fs.lstatSync(path.join(dest, 'bin', 'j')).isSymbolicLink(), 'copied as a link');
    } catch (e) {
      assert.match((e as Error).message, /bin\/j (is a junction|went away)/);
    }
  } finally {
    t.done();
  }
});

test('the move: a junction in the runner folder is never followed into the copy', { skip: win ? false : 'junctions are Windows only' }, () => {
  const t = planted();
  try {
    dirLink(t.secretDir, path.join(t.from, 'bin', 'j'));
    moveInChild(t.wr, t.from, t.to);
    assert.deepEqual(secretsIn(t.to), [], 'nothing the junction leads to is in the moved copy');
    assert.deepEqual(secretsIn(stageDirOf(t.wr)), []);
  } finally {
    t.done();
  }
});

test('the move: files a job swaps for links in a loop while the folder is copied are never read through', links, async () => {
  const t = planted();
  const N = 300;
  const dir = path.join(t.from, 'bin', 'many');
  fs.mkdirSync(dir);
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(dir, `f${i}`), 'plain');
  // the job: each file in turn made a link to the secret, then a plain file again, both by rename over the name
  const swapper = `const fs = require('fs'), path = require('path');
    const [dir, secret, n] = process.argv.slice(1);
    const end = Date.now() + 15000;
    for (let k = 0; Date.now() < end; k++) {
      const f = path.join(dir, 'f' + (k % n));
      try { fs.symlinkSync(secret, f + '.l', 'file'); fs.renameSync(f + '.l', f); } catch {}
      try { fs.writeFileSync(f + '.p', 'plain'); fs.renameSync(f + '.p', f); } catch {}
    }`;
  const job = spawn(process.execPath, ['-e', swapper, dir, t.secretFile, String(N)], { stdio: 'ignore' });
  try {
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) {
      const to = path.join(t.wr, 'ffu-runners', `ffu-${i}`);
      outcomes.push(moveInChild(t.wr, t.from, to));
      assert.deepEqual(secretsIn(path.join(t.wr, 'ffu-runners')), [], `copy ${i} (${outcomes[i]}) holds the secret's bytes`);
    }
  } finally {
    job.kill();
    await new Promise((r) => job.once('exit', r));
    t.done();
  }
});

test('the move: a FIFO swapped in for a file while the folder is copied does not hold the copy', posix, async () => {
  const t = planted();
  const N = 300;
  const dir = path.join(t.from, 'bin', 'many');
  fs.mkdirSync(dir);
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(dir, `f${i}`), 'plain');
  const swapper = `const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
    const [dir, n] = process.argv.slice(1);
    const end = Date.now() + 15000;
    for (let k = 0; Date.now() < end; k++) {
      const f = path.join(dir, 'f' + (k % n));
      try { execFileSync('mkfifo', [f + '.q']); fs.renameSync(f + '.q', f); } catch {}
      try { fs.writeFileSync(f + '.p', 'plain'); fs.renameSync(f + '.p', f); } catch {}
    }`;
  const job = spawn(process.execPath, ['-e', swapper, dir, String(N)], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 4; i++) moveInChild(t.wr, t.from, path.join(t.wr, 'ffu-runners', `ffu-${i}`));
  } finally {
    job.kill();
    await new Promise((r) => job.once('exit', r));
    t.done();
  }
});
