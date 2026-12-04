// w8255 (w8241 follow-up): a runner move copies the runner's folder with links kept as links, then reads and rewrites the
// copy's `.env`. A job can write the runner's folder, so a link planted at `.env` must not be read or written through to its
// target, and a FIFO (planted at `.env`, or reached through a link there) must not stop the daemon: the move is refused, the
// staged copy removed, and the target left as it was. Each FIFO move runs in a child with a time limit, so a copy that blocks
// fails the test instead of hanging it. The link tests run wherever a symlink can be made (Windows CI too), not by OS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { moveOps, stageDirOf } from './runnerMove.ts';

const posix = { skip: process.platform === 'win32' ? 'Windows has no FIFOs' : false };
const plat = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8255-probe-'));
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
const links = { skip: canSymlink() ? false : 'no file symlinks here (Windows without Developer Mode or admin)' };

function mkfifo(p: string): void {
  const r = spawnSync('mkfifo', [p]);
  assert.equal(r.status, 0, `mkfifo ${p}: ${String(r.stderr)}`);
}

/** A runner folder `from` to move to `to` under worker root `wr`, and a file `target` outside both that a link may lead to. */
function planted() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8255-'));
  const from = path.join(base, 'old');
  const wr = path.join(base, 'ffw');
  const to = path.join(wr, 'ffu-runners', 'ffu-x');
  fs.mkdirSync(path.join(from, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(from, 'bin', 'Runner.Listener'), 'x');
  fs.writeFileSync(path.join(from, '.runner'), '{}');
  const target = path.join(base, 'elsewhere.env');
  // names the runner's folder, so the root swap would change it, and envFor adds a line: a write-through would show
  const secret = `HOOK=${from}${path.sep}bench-hook\nSECRET=keep\n`;
  return { base, from, wr, to, target, secret, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

/** The daemon's envFor in spirit: always adds a line, so the copy's .env is always written when it is read. */
const envFor = (_to: string, text: string | undefined) => `${text ?? ''}TMPDIR=/new-tmp\n`;

function assertRefused(t: ReturnType<typeof planted>) {
  assert.equal(fs.existsSync(t.to), false, 'no copy renamed in');
  assert.equal(fs.existsSync(path.join(stageDirOf(t.wr), 'ffu-x.copy')), false, 'the staged copy removed');
}

test('a link at .env to another file is not read or written through: the move is refused, the file left as it was', links, async () => {
  const t = planted();
  try {
    fs.writeFileSync(t.target, t.secret);
    fs.symlinkSync(t.target, path.join(t.from, '.env'), 'file');
    const ops = moveOps({ platform: plat, workerRoot: t.wr, uid: 0, exec: async () => '', envFor });
    await assert.rejects(ops.copy({ name: 'ffu-x', root: t.from }, t.to), /\.env is not a regular file/);
    assert.equal(fs.readFileSync(t.target, 'utf8'), t.secret, 'the link target is unchanged');
    assertRefused(t);
  } finally {
    t.done();
  }
});

test('a dangling link at .env is not written through: no file is made where it points', links, async () => {
  const t = planted();
  try {
    fs.symlinkSync(t.target, path.join(t.from, '.env'), 'file');
    const ops = moveOps({ platform: plat, workerRoot: t.wr, uid: 0, exec: async () => '', envFor });
    await assert.rejects(ops.copy({ name: 'ffu-x', root: t.from }, t.to), /\.env is not a regular file/);
    assert.equal(fs.existsSync(t.target), false, 'nothing made at the dangling link target');
    assertRefused(t);
  } finally {
    t.done();
  }
});

test('a regular .env is still read, pointed at the new folder and written as a regular file; none is made when envFor adds one', async () => {
  const t = planted();
  try {
    fs.writeFileSync(path.join(t.from, '.env'), t.secret);
    const ops = moveOps({ platform: plat, workerRoot: t.wr, uid: 0, exec: async () => '', envFor });
    await ops.copy({ name: 'ffu-x', root: t.from }, t.to);
    const env = path.join(t.to, '.env');
    assert.ok(fs.lstatSync(env).isFile());
    assert.equal(fs.readFileSync(env, 'utf8'), `HOOK=${t.to}${path.sep}bench-hook\nSECRET=keep\nTMPDIR=/new-tmp\n`);
    assert.equal(fs.readFileSync(path.join(t.from, '.env'), 'utf8'), t.secret, 'the old folder is untouched');
    const to2 = path.join(t.wr, 'ffu-runners', 'ffu-y');
    fs.rmSync(path.join(t.from, '.env'));
    await ops.copy({ name: 'ffu-y', root: t.from }, to2);
    assert.equal(fs.readFileSync(path.join(to2, '.env'), 'utf8'), 'TMPDIR=/new-tmp\n');
  } finally {
    t.done();
  }
});

/** Runs the move's copy of `from` to `to` in a child node and answers what it printed; fails when the child takes over 10 s. */
function copyInChild(wr: string, from: string, to: string): string {
  const url = pathToFileURL(path.join(import.meta.dirname, 'runnerMove.ts')).href;
  const code = `import(${JSON.stringify(url)}).then(async (m) => {
    const [wr, from, to, plat] = process.argv.slice(1);
    const ops = m.moveOps({ platform: plat, workerRoot: wr, uid: 0, exec: async () => '', envFor: (_t, x) => (x ?? '') + 'TMPDIR=/new-tmp\\n' });
    let out = 'copied';
    try { await ops.copy({ name: 'ffu-x', root: from }, to); } catch (e) { out = 'threw: ' + e.message; }
    process.stdout.write(out);
    process.exit(0);
  });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, wr, from, to, plat], { timeout: 10_000, encoding: 'utf8' });
  assert.equal(r.error, undefined, `the copy did not finish within 10 s (it waited on the FIFO): ${String(r.error)}`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('a FIFO reached through a link at .env refuses the move without waiting on it', { skip: posix.skip || links.skip }, () => {
  const t = planted();
  try {
    mkfifo(t.target);
    fs.symlinkSync(t.target, path.join(t.from, '.env'), 'file');
    assert.match(copyInChild(t.wr, t.from, t.to), /^threw: .*\.env is not a regular file/);
    assert.ok(fs.lstatSync(t.target).isFIFO(), 'the FIFO is still there');
    assertRefused(t);
  } finally {
    t.done();
  }
});

// Node's cp refuses a FIFO in the source itself (ERR_FS_CP_FIFO_PIPE), before the .env read: this passes with or without
// w8255's fix and only guards against Node's cp ever copying one; the FIFO the fix covers is the one behind a link, above.
test('a FIFO at .env refuses the move without waiting on it (Node cp refuses it; a guard should that change)', posix, () => {
  const t = planted();
  try {
    mkfifo(path.join(t.from, '.env'));
    assert.match(copyInChild(t.wr, t.from, t.to), /^threw: /);
    assertRefused(t);
  } finally {
    t.done();
  }
});

// Windows: a junction needs no privilege. On ReFS lstat calls it a folder and cp copies what it leads to; on NTFS it may be a
// link. Either way the move is refused and nothing is written where it leads.
test('a junction at .env refuses the move and writes nothing where it leads', { skip: process.platform === 'win32' ? false : 'junctions are Windows only' }, async () => {
  const t = planted();
  try {
    const dir = path.join(t.base, 'elsewhere');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'secret.txt'), t.secret);
    fs.symlinkSync(dir, path.join(t.from, '.env'), 'junction');
    const ops = moveOps({ platform: plat, workerRoot: t.wr, uid: 0, exec: async () => '', envFor });
    await assert.rejects(ops.copy({ name: 'ffu-x', root: t.from }, t.to));
    assert.deepEqual(fs.readdirSync(dir), ['secret.txt'], 'nothing made where the junction leads');
    assert.equal(fs.readFileSync(path.join(dir, 'secret.txt'), 'utf8'), t.secret);
    assertRefused(t);
  } finally {
    t.done();
  }
});
