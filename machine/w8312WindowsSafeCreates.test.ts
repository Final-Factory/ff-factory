// w8312, w8313: every writer the host uses in a folder a worker or a job can write makes its file without following a link,
// on Windows too, where an exclusive create ('wx', O_CREAT|O_EXCL) at a junction or a dangling file symlink to a missing X
// makes X (measured in CI for w8299). Each test plants such a link to a missing X after every remove the writer does and at
// every old temp name a worker could guess (the writers' temps are random now), then checks that X was never made. A
// planted link may make a writer fail (that is a refusal, not a write); it may never make X.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureBuildGateFiles, buildGateDir } from './buildGate.ts';
import { writeTextAtomic } from './hookRefresh.ts';
import { envTempFile, runnerEnvOps } from './runnerEnv.ts';
import { writeFileSafe, writeNew } from './workerCopy.ts';
import { writeFresh } from '../server/fsLink.ts';
import { writeOwn } from '../server/workerIsolation.ts';

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8312-probe-'));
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

/**
 * Plants a link of `kind` to the missing `x` at every name the writer removes, right after it is removed (the race won every
 * time), for the run of `fn`. `x` must stay missing: a write through any planted link makes it.
 */
function plantingAfterRemoves<T>(kind: Kind, x: string, fn: (plant: (p: string) => void) => T): { out: T; planted: number } {
  let planted = 0;
  const plant = (p: string) => {
    try {
      fs.symlinkSync(x, p, kind);
      planted++;
    } catch {
      // a name there already, or its folder gone
    }
  };
  const unlink = fs.unlinkSync;
  const rm = fs.rmSync;
  const rmdir = fs.rmdirSync;
  fs.unlinkSync = (p: fs.PathLike) => {
    try {
      unlink(p);
    } finally {
      plant(String(p));
    }
  };
  fs.rmSync = (p: fs.PathLike, o?: fs.RmOptions) => {
    try {
      rm(p, o);
    } finally {
      plant(String(p));
    }
  };
  fs.rmdirSync = (p: fs.PathLike) => {
    try {
      rmdir(p);
    } finally {
      plant(String(p));
    }
  };
  try {
    return { out: fn(plant), planted };
  } finally {
    fs.unlinkSync = unlink;
    fs.rmSync = rm;
    fs.rmdirSync = rmdir;
  }
}

function tryCode(fn: () => void): string {
  try {
    fn();
    return 'nothing';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? String(e);
  }
}

const win = process.platform === 'win32';
const fileWriters: [string, (f: string) => void, (f: string) => string[], boolean][] = [
  // [what, write, the names a worker could guess beside f (the writers' old temp names), whether it removes something on its
  // way here, so a plant must land]. writeFileSafe, and writeNew on Windows (which is writeFileSafe there), remove nothing
  // on success (a rename replaces the old file): the link at their name is the tests below.
  ['writeNew (workerCopy)', (f) => writeNew(f, 'new'), () => [], !win],
  ['writeFileSafe (workerCopy)', (f) => writeFileSafe(f, 'new'), () => [], false],
  ['writeOwn (workerIsolation)', (f) => void writeOwn(f, 'new'), () => [], true],
  ['writeFresh (fsLink)', (f) => writeFresh(f, 'new'), (f) => [`${f}.${process.pid}.tmp`], true],
  ['writeFresh rename (fsLink)', (f) => writeFresh(f, 'new', true), (f) => [`${f}.${process.pid}.tmp`], true],
  ['writeTextAtomic (hookRefresh)', (f) => writeTextAtomic(f, 'new\n', false), (f) => [`${f}.ff-refresh-${process.pid}`], true],
];

async function fileWritersMakeNoX(t: TestContext, kind: Kind) {
  // one subtest per writer, so a writer that makes X never hides how the next one does
  for (const [what, write, guessable, removes] of fileWriters) {
    await t.test(what, (st) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8312-'));
      try {
        const x = path.join(dir, 'X');
        const f = path.join(dir, 'file');
        fs.writeFileSync(f, 'old');
        const { out: threw, planted } = plantingAfterRemoves(kind, x, (plant) => {
          for (const g of guessable(f)) plant(g);
          return tryCode(() => write(f));
        });
        st.diagnostic(`${process.platform} ${kind} ${what}: threw ${threw}, planted ${planted}, X made: ${fs.existsSync(x)}`);
        if (removes) assert.ok(planted > 0, `no ${kind} was planted for ${what}: the race was never run`);
        assert.equal(fs.existsSync(x), false, `${what} made X through a planted ${kind}`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

test('w8312 writers and writeFresh/writeTextAtomic: a junction to a missing X planted after every remove and at guessable names makes no X', async (t) => {
  await fileWritersMakeNoX(t, 'junction');
});

test('w8313: a dangling file symlink to a missing X planted after every remove and at guessable names makes no X', links, async (t) => {
  await fileWritersMakeNoX(t, 'file');
});

test('w8312 writers: a dangling link already at the name is replaced, never followed', links, (t) => {
  for (const [what, write] of fileWriters) {
    for (const kind of ['junction', 'file'] as Kind[]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8312-'));
      try {
        const x = path.join(dir, 'X');
        const f = path.join(dir, 'file');
        fs.symlinkSync(x, f, kind);
        const threw = tryCode(() => write(f));
        t.diagnostic(`${process.platform} ${kind} at the name, ${what}: threw ${threw}, X made: ${fs.existsSync(x)}`);
        assert.equal(fs.existsSync(x), false, `${what} made X through a ${kind} at its name`);
        if (threw === 'nothing') assert.equal(fs.readFileSync(f, 'utf8').replace(/\n$/, ''), 'new', `${what}: the link replaced by the file`);
        // again with a link planted after every remove: the remove of the link at the name (writeFileSafe's rmdir of a
        // junction on Windows) is raced too
        fs.rmSync(f, { recursive: true, force: true });
        fs.symlinkSync(x, f, kind);
        const again = plantingAfterRemoves(kind, x, () => tryCode(() => write(f)));
        t.diagnostic(`${process.platform} ${kind} at the name, raced, ${what}: threw ${again.out}, planted ${again.planted}, X made: ${fs.existsSync(x)}`);
        assert.equal(fs.existsSync(x), false, `${what} made X through a ${kind} at its name, raced`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

test('w8312 writers: with nothing planted, each writes its text and leaves no temp beside it', () => {
  for (const [what, write] of fileWriters) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8312-'));
    try {
      const f = path.join(dir, 'file');
      fs.writeFileSync(f, 'old');
      write(f);
      assert.match(fs.readFileSync(f, 'utf8'), /^new\n?$/, what);
      assert.deepEqual(fs.readdirSync(dir), ['file'], `${what} left a temp`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

for (const kind of ['junction', 'file'] as Kind[]) {
  test(`buildGate ensureBuildGateFiles: a ${kind} to a missing X at a lock's name makes no X and is reported`, kind === 'file' ? links : {}, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8312-gate-'));
    try {
      const x = path.join(root, 'X');
      const gate = buildGateDir(root);
      fs.mkdirSync(path.join(gate, 'claims'), { recursive: true });
      fs.symlinkSync(x, path.join(gate, 'admit.lock'), kind);
      fs.symlinkSync(`${x}1`, path.join(gate, 'slot-1.lock'), kind);
      const out = ensureBuildGateFiles(root, [], 2);
      t.diagnostic(`${process.platform} ${kind}: made ${out.made.map((m) => path.basename(m)).join(',')}; skipped ${out.skipped.length}`);
      assert.equal(fs.existsSync(x), false, 'X made through admit.lock');
      assert.equal(fs.existsSync(`${x}1`), false, 'X1 made through slot-1.lock');
      assert.equal(out.skipped.filter((s) => /a link or no file/.test(s)).length, 2, out.skipped.join('; '));
      assert.ok(fs.lstatSync(path.join(gate, 'slot-2.lock')).isFile(), 'the free lock is made');
      assert.deepEqual(fs.readdirSync(gate).filter((n) => n.endsWith('.new')), [], 'no temp left behind');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('runnerEnv configure (Windows ops): junctions to a missing X after every remove and at the guessable temp name make no X', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8312-env-'));
  try {
    const runner = path.join(base, 'runner');
    const workerRoot = path.join(base, 'root');
    fs.mkdirSync(runner);
    fs.mkdirSync(workerRoot);
    const env = path.join(runner, '.env');
    fs.writeFileSync(env, 'PATH=a\n');
    const x = path.join(base, 'X');
    fs.mkdirSync(path.join(workerRoot, 'tmp-daemon', 'runner-env'), { recursive: true });
    const ops = runnerEnvOps({ platform: 'win32', workerRoot, home: workerRoot, uid: 0, exec: async () => '' });
    // configure is async: the fs functions are patched by hand around the await (plantingAfterRemoves is for sync writers)
    const unlink = fs.unlinkSync;
    const rm = fs.rmSync;
    const rmdir = fs.rmdirSync;
    let planted = 0;
    const plant = (p: string) => {
      try {
        fs.symlinkSync(x, p, 'junction');
        planted++;
      } catch {
        // a name there already
      }
    };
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
      plant(envTempFile(env, workerRoot)); // the name before w8300: no random part
      await ops.configure({ name: 'runner', root: runner }, [['A', '1']]);
    } catch (e) {
      threw = (e as NodeJS.ErrnoException).code ?? String(e);
    } finally {
      fs.unlinkSync = unlink;
      fs.rmSync = rm;
      fs.rmdirSync = rmdir;
    }
    assert.ok(planted > 1, `the guessable name and the temps after their removal were planted (${planted})`);
    t.diagnostic(`${process.platform}: configure threw ${threw}, X made: ${fs.existsSync(x)}`);
    assert.equal(fs.existsSync(x), false, 'configure made X through a planted junction');
    assert.match(fs.readFileSync(env, 'utf8'), /A=1/);
    assert.ok(fs.readdirSync(runner).every((n) => !/\.ff-tmp-[0-9a-f]{8}-\d+-[0-9a-f]{24}$/.test(n)), 'no temp of configure left behind');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
