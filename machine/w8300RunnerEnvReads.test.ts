// w8300 (w8254 follow-up): the daemon's readers of a runner's `.env` read it as a regular file only. A job can write the
// runner's folder; a FIFO planted at `.env` must be refused without the daemon waiting on it, and a link to another file must
// not be followed. Each FIFO read runs in a child with a 10 s limit, so a reader that blocks fails the test instead of hanging it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readActiveHook } from './benchRunners.ts';
import { readHookEnv, readRunnerEnv } from './hookRestart.ts';
import { envTempFile, runnerEnvOps } from './runnerEnv.ts';

const posix = { skip: process.platform === 'win32' ? 'Windows has no FIFOs' : false };

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8300-probe-'));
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

const HOOK = '/ffw/runner/bench-hook/job_started.sh';
const ENV = `LANG=C\nACTIONS_RUNNER_HOOK_JOB_STARTED=${HOOK}\n`;
const COPY = 'QUEUE = ("daemon", "bench.queue")\n';

function mkfifo(p: string): void {
  const r = spawnSync('mkfifo', [p]);
  assert.equal(r.status, 0, `mkfifo ${p}: ${String(r.stderr)}`);
}

/** Runs `expr` (with `m` the module at `rel`) in a child node and answers what it printed; fails when the child takes over 10 s. */
function inChild(rel: string, expr: string, arg: string): string {
  const url = pathToFileURL(path.join(import.meta.dirname, rel)).href;
  const code = `import(${JSON.stringify(url)}).then((m) => { let out; try { out = JSON.stringify(${expr}); } catch (e) { out = 'threw: ' + e.message; } process.stdout.write(String(out)); process.exit(0); });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, arg], { timeout: 10_000, encoding: 'utf8' });
  assert.equal(r.error, undefined, `the read did not finish within 10 s (it waited on the FIFO): ${String(r.error)}`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/** A runner folder with an installed bench-hook copy, and a file elsewhere whose text names the hook. */
function planted(): { root: string; target: string; done: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8300-'));
  const root = path.join(base, 'runner');
  fs.mkdirSync(path.join(root, 'bench-hook'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bench-hook', 'bench_queue.py'), COPY);
  const target = path.join(base, 'elsewhere.env');
  fs.writeFileSync(target, ENV);
  return { root, target, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('benchRunners readActiveHook: a FIFO at .env is refused without waiting on it', posix, () => {
  const t = planted();
  try {
    mkfifo(path.join(t.root, '.env'));
    assert.equal(inChild('benchRunners.ts', 'm.readActiveHook(process.argv[1])', t.root), 'undefined');
    assert.equal(readActiveHook(t.root), undefined);
  } finally {
    t.done();
  }
});

test('benchRunners readActiveHook: a link at .env is not followed; a regular .env naming the hook is read', links, () => {
  const t = planted();
  try {
    const env = path.join(t.root, '.env');
    assert.equal(readActiveHook(t.root), undefined, 'no .env: no active hook');
    fs.symlinkSync(t.target, env, 'file');
    assert.equal(readActiveHook(t.root), undefined, 'a link to a .env naming the hook is not followed');
    fs.rmSync(env);
    fs.writeFileSync(env, ENV);
    assert.equal(readActiveHook(t.root), COPY);
  } finally {
    t.done();
  }
});

test('hookRestart readHookEnv: a FIFO at .env is refused without waiting on it', posix, () => {
  const t = planted();
  try {
    mkfifo(path.join(t.root, '.env'));
    assert.equal(inChild('hookRestart.ts', 'm.readHookEnv(process.argv[1])', t.root), 'undefined');
    assert.equal(readHookEnv(t.root), undefined);
  } finally {
    t.done();
  }
});

test('hookRestart readHookEnv: a link at .env is not followed; a regular one gives the hook and its own mtime', links, () => {
  const t = planted();
  try {
    const env = path.join(t.root, '.env');
    fs.symlinkSync(t.target, env, 'file');
    assert.equal(readHookEnv(t.root), undefined, 'a link to a .env naming the hook is not followed');
    fs.rmSync(env);
    fs.writeFileSync(env, ENV);
    const when = new Date('2026-12-01T12:00:00Z');
    fs.utimesSync(env, when, when);
    assert.deepEqual(readHookEnv(t.root), { value: HOOK, mtime: fs.lstatSync(env).mtimeMs });
    assert.equal(readHookEnv(t.root)?.mtime, when.getTime());
  } finally {
    t.done();
  }
});

test('hookRestart readRunnerEnv: a FIFO is thrown as refused in a child within 10 s; missing is undefined', posix, () => {
  const t = planted();
  try {
    const env = path.join(t.root, '.env');
    assert.equal(readRunnerEnv(env), undefined);
    mkfifo(env);
    assert.match(inChild('hookRestart.ts', 'm.readRunnerEnv(process.argv[1])', env), /^threw: .*FIFO/);
  } finally {
    t.done();
  }
});

test('hookRestart readRunnerEnv: a link is thrown, past 1 MiB is refused, and the mtime is the opened file\'s', links, () => {
  const t = planted();
  const readSync = fs.readSync;
  try {
    const env = path.join(t.root, '.env');
    fs.symlinkSync(t.target, env, 'file');
    assert.throws(() => readRunnerEnv(env), /link/);
    fs.rmSync(env);
    fs.writeFileSync(env, 'x'.repeat(1024 * 1024 + 1));
    assert.throws(() => readRunnerEnv(env), /more than/);
    fs.writeFileSync(env, ENV);
    const when = new Date('2026-12-01T12:00:00Z');
    fs.utimesSync(env, when, when);
    fs.utimesSync(t.target, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    // .env becomes a link to an older file while it is read: the mtime is still the opened file's, not taken by path
    (fs as { readSync: unknown }).readSync = (...a: Parameters<typeof fs.readSync>) => {
      const n = readSync(...a);
      (fs as { readSync: unknown }).readSync = readSync;
      // the swap of a name still open is POSIX-only (Windows may refuse to make a name whose delete is pending)
      if (process.platform !== 'win32') {
        fs.rmSync(env);
        fs.symlinkSync(t.target, env, 'file');
      }
      return n;
    };
    assert.deepEqual(readRunnerEnv(env), { text: ENV, mtime: when.getTime() });
  } finally {
    (fs as { readSync: unknown }).readSync = readSync;
    t.done();
  }
});

test('runnerEnv (Windows ops): configured, configure, current and seen refuse a link at .env; configure keeps the original from the text read', links, async () => {
  const t = planted();
  const workerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w8300-root-'));
  try {
    const ops = runnerEnvOps({ platform: 'win32', workerRoot, home: workerRoot, uid: 0, exec: async () => '2026-12-04T00:00:00Z' });
    const r = { name: 'runner', root: t.root };
    const env = path.join(t.root, '.env');
    assert.deepEqual(await ops.configured(r), new Map(), 'no .env: nothing configured');
    fs.symlinkSync(t.target, env, 'file');
    await assert.rejects(ops.configured(r), /link/);
    await assert.rejects(ops.configure(r, [['A', '1']]), /link/);
    await assert.rejects(ops.current(r, 4242, []), /link/);
    await assert.rejects(ops.seen!(r, 4242, []), /link/);
    assert.equal(fs.readFileSync(t.target, 'utf8'), ENV, 'the link target is untouched');
    assert.equal(fs.existsSync(path.join(workerRoot, 'tmp', 'runner-env', 'runner.env.orig')), false, 'nothing copied through the link');
    fs.rmSync(env);
    fs.writeFileSync(env, ENV);
    assert.equal((await ops.configured(r))?.get('ACTIONS_RUNNER_HOOK_JOB_STARTED'), HOOK);
    // the original is kept from the text read, not copied by path: a link swapped in after the read is not followed
    const readSync = fs.readSync;
    const secret = path.join(path.dirname(t.target), 'secret.env');
    fs.writeFileSync(secret, 'SECRET=not-for-the-job\n');
    (fs as { readSync: unknown }).readSync = (...a: Parameters<typeof fs.readSync>) => {
      const n = readSync(...a);
      (fs as { readSync: unknown }).readSync = readSync;
      // the swap of a name still open is POSIX-only (Windows may refuse to make a name whose delete is pending)
      if (process.platform !== 'win32') {
        fs.rmSync(env);
        fs.symlinkSync(secret, env, 'file');
      }
      return n;
    };
    try {
      await ops.configure(r, [['A', '1']]);
    } finally {
      (fs as { readSync: unknown }).readSync = readSync;
    }
    assert.equal(fs.readFileSync(path.join(workerRoot, 'tmp', 'runner-env', 'runner.env.orig'), 'utf8'), ENV, 'the kept original is the text read, not the swapped-in link target');
    assert.equal(fs.readFileSync(secret, 'utf8'), 'SECRET=not-for-the-job\n');
  } finally {
    t.done();
    fs.rmSync(workerRoot, { recursive: true, force: true });
  }
});

/** Swaps `env` for a link to `target` right after the next open: an mtime taken by path at any point after the open is the target's. */
function swapAfterOpen(env: string, target: string): () => void {
  const openSync = fs.openSync;
  (fs as { openSync: unknown }).openSync = (...a: Parameters<typeof fs.openSync>) => {
    const fd = openSync(...a);
    (fs as { openSync: unknown }).openSync = openSync;
    fs.rmSync(env);
    fs.symlinkSync(target, env, 'file');
    return fd;
  };
  return () => void ((fs as { openSync: unknown }).openSync = openSync);
}

// the swap of a name still open is POSIX-only (Windows may refuse to make a name whose delete is pending)
const swaps = { skip: process.platform === 'win32' ? 'Windows may not swap a name still open' : links.skip };
for (const which of ['readRunnerEnv', 'readHookEnv'] as const) {
  test(`hookRestart ${which}: the mtime is the opened file's when .env becomes a link to an older file right after the open`, swaps, () => {
    const t = planted();
    try {
      fs.utimesSync(t.target, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
      const env = path.join(t.root, '.env');
      fs.writeFileSync(env, ENV);
      const when = new Date('2026-12-01T12:00:00Z');
      fs.utimesSync(env, when, when);
      const undo = swapAfterOpen(env, t.target);
      try {
        assert.equal(which === 'readRunnerEnv' ? readRunnerEnv(env)?.mtime : readHookEnv(t.root)?.mtime, when.getTime());
      } finally {
        undo();
      }
    } finally {
      t.done();
    }
  });
}

test('runnerEnv (Windows ops): configure never writes through a link planted at its temp name or at the keep name', links, async () => {
  const t = planted();
  const workerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w8300-root-'));
  try {
    const env = path.join(t.root, '.env');
    fs.writeFileSync(env, 'PATH=a\n');
    const secret = path.join(path.dirname(t.target), 'secret');
    fs.writeFileSync(secret, 'SECRET=1\n');
    // a link at the name a job could guess (the writer's name without the random part), and a dangling one beside it
    fs.symlinkSync(secret, envTempFile(env, workerRoot), 'file');
    fs.symlinkSync(path.join(path.dirname(t.target), 'nowhere-tmp'), `${envTempFile(env, workerRoot)}-000000000000`, 'file');
    // a dangling link at the keep name: counted as kept, configure goes on
    const keepDir = path.join(workerRoot, 'tmp', 'runner-env');
    fs.mkdirSync(keepDir, { recursive: true });
    fs.symlinkSync(path.join(path.dirname(t.target), 'nowhere'), path.join(keepDir, 'runner.env.orig'), 'file');
    const ops = runnerEnvOps({ platform: 'win32', workerRoot, home: workerRoot, uid: 0, exec: async () => '' });
    await ops.configure({ name: 'runner', root: t.root }, [['A', '1']]);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'SECRET=1\n', 'the temp link target is untouched');
    assert.equal(fs.existsSync(path.join(path.dirname(t.target), 'nowhere')), false, 'nothing written through the keep link');
    assert.equal(fs.existsSync(path.join(path.dirname(t.target), 'nowhere-tmp')), false, 'nothing written through the dangling link');
    assert.ok(fs.readdirSync(t.root).every((f) => !/\.ff-tmp-[0-9a-f]{8}-\d+-[0-9a-f]{24}$/.test(f) || f.endsWith('-000000000000')), 'no temp of configure left behind');
    assert.ok(!fs.lstatSync(env).isSymbolicLink());
    assert.match(fs.readFileSync(env, 'utf8'), /A=1/);
  } finally {
    t.done();
    fs.rmSync(workerRoot, { recursive: true, force: true });
  }
});
