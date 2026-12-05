// w8340: the daemon's writers in folders a worker or a job can write (runnerEnv's state file and kept originals in
// <worker root>/tmp, checkoutPin's writeBeside in a sandbox's git folder, the checkout-pin file) never make a file through a
// link planted there. A plain 'w' at a fixed temp name follows a link on every OS; on Windows an exclusive create ('wx') at a
// junction or a dangling file symlink to a missing X makes X too (measured in CI for w8299 and w8312). Each test plants such a
// link to a missing X at the old guessable temp name and after every remove, then checks that X was never made.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keepOriginal, runnerEnvOps, runnerEnvStateFile } from './runnerEnv.ts';
import { checkoutPinFile, writeBeside, writeCheckoutPinFile } from '../server/checkoutPin.ts';

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8340-probe-'));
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
type Kind = 'junction' | 'file';
const kinds: [Kind, { skip: string | boolean }][] = [['junction', { skip: false }], ['file', links]];

/** Runs `fn` with a link of `kind` to `x` planted right after every unlink, rm and rmdir; answers what it threw and the plants. */
function raced(kind: Kind, x: string, fn: (plant: (p: string) => void) => void): { threw: string; planted: number } {
  let planted = 0;
  const plant = (p: string) => {
    try {
      fs.symlinkSync(x, p, kind);
      planted++;
    } catch {
      // a name there already
    }
  };
  const unlink = fs.unlinkSync;
  const rm = fs.rmSync;
  const rmdir = fs.rmdirSync;
  const after = <A extends unknown[]>(f: (p: fs.PathLike, ...a: A) => void) => (p: fs.PathLike, ...a: A) => {
    try {
      f(p, ...a);
    } finally {
      plant(String(p));
    }
  };
  fs.unlinkSync = after(unlink);
  fs.rmSync = after(rm);
  fs.rmdirSync = after(rmdir);
  let threw = 'nothing';
  try {
    fn(plant);
  } catch (e) {
    threw = (e as NodeJS.ErrnoException).code ?? String(e);
  } finally {
    fs.unlinkSync = unlink;
    fs.rmSync = rm;
    fs.rmdirSync = rmdir;
  }
  return { threw, planted };
}

/** Runs `fn` with Date.now fixed, so a name made of the time (the old temps) can be planted before the write. */
function atTime<T>(ms: number, fn: () => T): T {
  const now = Date.now;
  Date.now = () => ms;
  try {
    return fn();
  } finally {
    Date.now = now;
  }
}

function scratch(): { dir: string; x: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8340-'));
  return { dir, x: path.join(dir, 'X'), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Regular files (not links the race planted) left beside `file` by its writer. */
function tempsLeft(dir: string, base: string): string[] {
  return fs.readdirSync(dir).filter((n) => n !== base && n.startsWith(base) && !fs.lstatSync(path.join(dir, n)).isSymbolicLink());
}

const T = 1_700_000_000_000;

for (const [kind, gate] of kinds) {
  test(`runnerEnv writeState: a ${kind} to a missing X at the old fixed temp name and after every remove makes no X`, gate, (t: TestContext) => {
    const s = scratch();
    try {
      const root = path.join(s.dir, 'root');
      fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
      const file = runnerEnvStateFile(root);
      const ops = runnerEnvOps({ platform: process.platform === 'win32' ? 'win32' : 'darwin', workerRoot: root, home: root, uid: 0, exec: async () => '' });
      const r = raced(kind, s.x, (plant) => {
        plant(`${file}.tmp`); // the name before w8340
        ops.writeState({ restarting: [], done: { a: 'b' } });
      });
      t.diagnostic(`${process.platform} ${kind}: threw ${r.threw}, planted ${r.planted}, X made: ${fs.existsSync(s.x)}`);
      assert.ok(r.planted > 0, 'the old name was planted');
      assert.equal(fs.existsSync(s.x), false, `writeState made X through a planted ${kind}`);
      assert.equal(r.threw, 'nothing');
      assert.deepEqual(ops.readState(), { restarting: [], done: { a: 'b' } });
      assert.deepEqual(tempsLeft(path.dirname(file), path.basename(file)), [], 'no temp left behind');
    } finally {
      s.done();
    }
  });

  test(`runnerEnv keepOriginal (a plist, by path): a ${kind} to a missing X at the keep name makes no X`, gate, (t: TestContext) => {
    const s = scratch();
    try {
      const root = path.join(s.dir, 'root');
      const dir = path.join(root, 'tmp', 'runner-env');
      fs.mkdirSync(dir, { recursive: true });
      const plist = path.join(s.dir, 'runner.plist');
      fs.writeFileSync(plist, 'plist');
      fs.symlinkSync(s.x, path.join(dir, 'runner.plist.orig'), kind);
      const r = raced(kind, s.x, () => keepOriginal(root, 'runner', plist, '.plist'));
      t.diagnostic(`${process.platform} ${kind}: threw ${r.threw}, planted ${r.planted}, X made: ${fs.existsSync(s.x)}`);
      assert.equal(fs.existsSync(s.x), false, `keepOriginal made X through a ${kind} at the keep name`);
      assert.equal(r.threw, 'nothing');
    } finally {
      s.done();
    }
  });

  test(`checkoutPin writeBeside and writeCheckoutPinFile: a ${kind} to a missing X at the old pid-and-time temp name and after every remove makes no X`, gate, (t: TestContext) => {
    for (const [what, file, write, want] of [
      ['writeBeside', (d: string) => path.join(d, 'ff-foreign.json'), (f: string) => writeBeside(f, '{"b":1}'), '{"b":1}'],
      ['writeCheckoutPinFile', (d: string) => checkoutPinFile(d), (_f: string, d: string) => writeCheckoutPinFile(d, 'warn'), '{"mode":"warn"}\n'],
    ] as const) {
      const s = scratch();
      try {
        const f = file(s.dir);
        fs.writeFileSync(f, 'old');
        const r = atTime(T, () =>
          raced(kind, s.x, (plant) => {
            plant(`${f}.${process.pid}.${T}.tmp`); // the name before w8340
            write(f, s.dir);
          }),
        );
        t.diagnostic(`${process.platform} ${kind} ${what}: threw ${r.threw}, planted ${r.planted}, X made: ${fs.existsSync(s.x)}`);
        assert.ok(r.planted > 0, 'the old name was planted');
        assert.equal(fs.existsSync(s.x), false, `${what} made X through a planted ${kind}`);
        assert.equal(r.threw, 'nothing', what);
        assert.equal(fs.readFileSync(f, 'utf8'), want, what);
        assert.deepEqual(tempsLeft(s.dir, path.basename(f)), [], `${what} left a temp`);
      } finally {
        s.done();
      }
    }
  });
}

test('runnerEnv keepOriginal: a junction planted at the runner-env folder takes no copy elsewhere', (t: TestContext) => {
  const s = scratch();
  try {
    const root = path.join(s.dir, 'root');
    const elsewhere = path.join(s.dir, 'elsewhere');
    fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(root, 'tmp', 'runner-env'), 'junction');
    const plist = path.join(s.dir, 'runner.plist');
    fs.writeFileSync(plist, 'plist');
    keepOriginal(root, 'runner', plist, '.plist');
    keepOriginal(root, 'runner', path.join(s.dir, 'x.env'), '.env', 'A=1\n');
    t.diagnostic(`${process.platform}: elsewhere has ${JSON.stringify(fs.readdirSync(elsewhere))}`);
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'a copy went through the junction');
  } finally {
    s.done();
  }
});

test('runnerEnv keepOriginal: with nothing planted, a plist and a read text are kept once, bytes as they were', () => {
  const s = scratch();
  try {
    const root = path.join(s.dir, 'root');
    fs.mkdirSync(root); // the worker root is always there; tmp and runner-env are made under it
    const plist = path.join(s.dir, 'runner.plist');
    const bytes = Buffer.from([0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x00, 0xff, 0xfe]); // a binary plist's kind of bytes
    fs.writeFileSync(plist, bytes);
    keepOriginal(root, 'runner', plist, '.plist');
    const dir = path.join(root, 'tmp', 'runner-env');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'runner.plist.orig')), bytes);
    fs.writeFileSync(plist, 'changed');
    keepOriginal(root, 'runner', plist, '.plist');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'runner.plist.orig')), bytes, 'kept once');
    keepOriginal(root, 'r/1', path.join(s.dir, 'none'), '.env', 'A=1\n');
    assert.equal(fs.readFileSync(path.join(dir, 'r_1.env.orig'), 'utf8'), 'A=1\n');
    keepOriginal(root, 'gone', path.join(s.dir, 'missing.plist'), '.plist');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['r_1.env.orig', 'runner.plist.orig'], 'no temp left, nothing kept of a missing file');
  } finally {
    s.done();
  }
});
