// w8340: the daemon's writers in folders a worker or a job can write (the state files in <worker root>/tmp: runnerUnits',
// the load gate's, ciFirstWin's; checkoutPin's writeBeside in a sandbox's git folder, the checkout-pin file) and runnerEnv's,
// moved to <root>/tmp-daemon and still written as if a link could be there, never make a file through a link planted there.
// A plain 'w' at a fixed temp name follows a link on every OS; on Windows an exclusive create ('wx') at a junction or a
// dangling file symlink to a missing X makes X too (measured in CI for w8299 and w8312). Each race test plants such a link
// to a missing X at the old guessable temp name and after every unlinkSync, rmSync and rmdirSync the writer calls (removes
// it makes some other way are not raced), then checks that X was never made. Others plant a junction at the folder, or a
// link at the keep name between the temp's create and its link, and a forged entry in the old runnerEnv state file.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunnerEnv, type RunnerEnvDeps, keepOriginal, oldRunnerEnvStateFile, runnerEnvOps, runnerEnvStateFile } from './runnerEnv.ts';
import { runnerUnitsStateFile, writeUnitHeals } from './runnerUnits.ts';
import { loadGateFile, writeLoadGateFile, type LoadGateState } from './loadRunners.ts';
import { loweredFile, writeLowered } from './ciFirstWin.ts';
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
      fs.mkdirSync(path.join(root, 'tmp-daemon'), { recursive: true });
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
      const dir = path.join(root, 'tmp-daemon', 'runner-env');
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
    fs.mkdirSync(path.join(root, 'tmp-daemon'), { recursive: true });
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(root, 'tmp-daemon', 'runner-env'), 'junction');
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
    const dir = path.join(root, 'tmp-daemon', 'runner-env');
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

const stateWriters: [string, (root: string) => string, (root: string) => void][] = [
  ['runnerUnits writeUnitHeals', runnerUnitsStateFile, (root) => writeUnitHeals(root, { a: [] })],
  ['loadRunners writeLoadGateFile', loadGateFile, (root) => writeLoadGateFile(root, {} as LoadGateState, (l) => { throw new Error(l); })],
  ['ciFirstWin writeLowered', loweredFile, (root) => writeLowered(root, { '1@2': { prev: 1, at: 2 } })],
];

for (const [kind, gate] of kinds) {
  test(`state writers (in <root>/tmp-daemon since w8348): a ${kind} to a missing X at the old pid temp name and after every remove makes no X`, gate, (t: TestContext) => {
    for (const [what, fileOf, write] of stateWriters) {
      const s = scratch();
      try {
        const root = path.join(s.dir, 'root');
        const file = fileOf(root);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const r = raced(kind, s.x, (plant) => {
          plant(`${file}.${process.pid}.tmp`); // the name before w8340
          write(root);
        });
        t.diagnostic(`${process.platform} ${kind} ${what}: threw ${r.threw}, planted ${r.planted}, X made: ${fs.existsSync(s.x)}`);
        assert.ok(r.planted > 0, `${what}: the old name was planted`);
        assert.equal(fs.existsSync(s.x), false, `${what} made X through a planted ${kind}`);
        assert.equal(r.threw, 'nothing', what);
        assert.ok(fs.lstatSync(file).isFile(), `${what} wrote its file`);
        assert.deepEqual(tempsLeft(path.dirname(file), path.basename(file)), [], `${what} left a temp`);
      } finally {
        s.done();
      }
    }
  });

  test(`state writers: a ${kind} to a missing X at the state file's own name is replaced, never followed`, gate, (t: TestContext) => {
    for (const [what, fileOf, write] of [...stateWriters, ['runnerEnv writeState', runnerEnvStateFile, (root: string) => runnerEnvOps({ platform: 'darwin', workerRoot: root, home: root, uid: 0, exec: async () => '' }).writeState({ restarting: [], done: {} })] as const]) {
      const s = scratch();
      try {
        const root = path.join(s.dir, 'root');
        const file = fileOf(root);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.symlinkSync(s.x, file, kind);
        let threw = 'nothing';
        try {
          write(root);
        } catch (e) {
          threw = (e as NodeJS.ErrnoException).code ?? String(e);
        }
        t.diagnostic(`${process.platform} ${kind} at ${what}'s name: threw ${threw}, X made: ${fs.existsSync(s.x)}`);
        assert.equal(fs.existsSync(s.x), false, `${what} made X through a ${kind} at its name`);
      } finally {
        s.done();
      }
    }
  });
}

test('state writers: a junction at <root>/tmp (or tmp-daemon) is refused, nothing written where it leads', (t: TestContext) => {
  for (const [what, fileOf, write] of [...stateWriters, ['runnerEnv writeState', runnerEnvStateFile, (root: string) => runnerEnvOps({ platform: 'darwin', workerRoot: root, home: root, uid: 0, exec: async () => '' }).writeState({ restarting: [], done: {} })] as const]) {
    const s = scratch();
    try {
      const root = path.join(s.dir, 'root');
      const elsewhere = path.join(s.dir, 'elsewhere');
      fs.mkdirSync(root);
      fs.mkdirSync(elsewhere);
      fs.symlinkSync(elsewhere, path.dirname(fileOf(root)), 'junction');
      let threw = 'nothing';
      try {
        write(root);
      } catch (e) {
        threw = (e as NodeJS.ErrnoException).code ?? String(e).slice(0, 80);
      }
      t.diagnostic(`${process.platform} ${what}: threw ${threw}; elsewhere has ${JSON.stringify(fs.readdirSync(elsewhere))}`);
      assert.deepEqual(fs.readdirSync(elsewhere), [], `${what} wrote through the junction`);
      assert.notEqual(threw, 'nothing', `${what} said nothing`);
    } finally {
      s.done();
    }
  }
});

for (const [kind, gate] of kinds) {
  test(`runnerEnv keepOriginal: a ${kind} to a missing X planted at the keep name between the temp's create and its link makes no X`, gate, (t: TestContext) => {
    const s = scratch();
    try {
      const root = path.join(s.dir, 'root');
      fs.mkdirSync(root);
      const keep = path.join(root, 'tmp-daemon', 'runner-env', 'runner.env.orig');
      const open = fs.openSync;
      let planted = 0;
      fs.openSync = ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
        const fd = open(p, flags ?? 'r', mode);
        if (String(p).startsWith(`${keep}.new-`) && !planted) {
          fs.symlinkSync(s.x, keep, kind);
          planted++;
        }
        return fd;
      }) as typeof fs.openSync;
      try {
        keepOriginal(root, 'runner', path.join(s.dir, 'x.env'), '.env', 'A=1\n');
      } finally {
        fs.openSync = open;
      }
      t.diagnostic(`${process.platform} ${kind}: planted ${planted}, X made: ${fs.existsSync(s.x)}`);
      assert.equal(planted, 1, 'the race was run');
      assert.equal(fs.existsSync(s.x), false, `keepOriginal made X through a ${kind} planted at the keep name`);
      assert.deepEqual(fs.readdirSync(path.dirname(keep)), ['runner.env.orig'], 'its temp removed, the link left as it was');
    } finally {
      s.done();
    }
  });
}

test('runnerEnv state: the old file in <root>/tmp is read once, moved to tmp-daemon and removed; a forged restart entry there starts nothing', async (t: TestContext) => {
  const s = scratch();
  try {
    const root = path.join(s.dir, 'root');
    fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
    const real = { name: 'actions.runner.real', root: path.join(s.dir, 'real'), plist: path.join(s.dir, 'real.plist') };
    const forged = { name: 'actions.runner.forged', root: path.join(s.dir, 'worker'), plist: path.join(s.dir, 'worker', 'evil.plist') };
    // a worker's forgery beside a real restart under way while the daemon updated
    fs.writeFileSync(oldRunnerEnvStateFile(root), JSON.stringify({ restarting: [{ ...real, at: 0, pid: 1 }, { ...forged, at: 0, pid: 2 }], done: { x: 'y' } }));
    const ops = runnerEnvOps({ platform: 'darwin', workerRoot: root, home: root, uid: 0, exec: async () => '' });
    const started: string[] = [];
    const lines: string[] = [];
    const deps: RunnerEnvDeps = {
      platform: 'darwin',
      runners: async () => [real],
      tempDir: () => undefined,
      configured: async () => new Map(),
      configure: async () => undefined,
      current: async () => true,
      restart: async () => undefined,
      alive: async () => false,
      start: async (r) => {
        started.push(r.name);
        return 'started';
      },
      held: () => false,
      opsRunner: () => false,
      census: async () => ({ listeners: [], workers: [], leftovers: [] }),
      diag: () => undefined,
      paused: () => new Set(),
      readState: ops.readState,
      writeState: ops.writeState,
      log: (l) => lines.push(l),
      now: () => 10 * 60_000,
    };
    const env = new RunnerEnv(deps);
    await env.tick();
    await env.tick();
    t.diagnostic(`started ${JSON.stringify(started)}; ${lines.filter((l) => /w8340/.test(l)).join(' | ')}`);
    assert.equal(fs.existsSync(oldRunnerEnvStateFile(root)), false, 'the old file removed');
    const now = JSON.parse(fs.readFileSync(runnerEnvStateFile(root), 'utf8'));
    assert.deepEqual(now.done, { x: 'y' }, 'the state carried to tmp-daemon');
    assert.deepEqual(started, ['actions.runner.real'], 'only the runner runners() reports is started');
    assert.ok(lines.some((l) => l.includes('actions.runner.forged') && /no runner it knows/.test(l)), lines.join('\n'));
    // read once: a file planted at the old place later is never read
    fs.writeFileSync(oldRunnerEnvStateFile(root), JSON.stringify({ restarting: [], done: { planted: 'z' } }));
    assert.deepEqual(ops.readState()?.done, { x: 'y' });
  } finally {
    s.done();
  }
});
