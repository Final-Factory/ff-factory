// w8254 (w8241 follow-up): the CI hook refresh writes a hook file through a temp beside it, in a runner's bench-hook folder
// that a job can write. The temp was `<file>.ff-refresh-<pid>`; since w8299 its name is random, so nothing can be planted there
// before it is made (on Windows an exclusive create follows a link to a missing target). Whatever is planted at the old
// guessable name (a link, a FIFO) is left as it is, never written through or waited on; a link at the hook file itself is replaced, never written through; and a bench-hook folder that is a
// link or a junction is neither read nor written through. The FIFO case runs in a child with a time limit, so a write that
// blocks fails the test instead of hanging it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RunnerCensus } from './benchRunners.ts';
import { readHookCopy } from './benchRunners.ts';
import { readHookEnv } from './hookRestart.ts';
import { HOOK_DIR, HOOK_VAR, HookRefresh, gitBlobId, readText, writeTextAtomic, type HookRefreshDeps, type HookSource } from './hookRefresh.ts';
import { benchHookRoot } from './runnerOwner.ts';

const posix = { skip: process.platform === 'win32' ? 'Windows has no FIFOs' : false };

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8254-probe-'));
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

function scratch(): { base: string; dir: string; victim: string; done: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8254-'));
  const dir = path.join(base, 'runner', HOOK_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const victim = path.join(base, 'victim.txt');
  fs.writeFileSync(victim, 'the daemon must never write here\n');
  return { base, dir, victim, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('writeTextAtomic: a FIFO planted at the old guessable temp name is not waited on or touched; the hook is written', posix, () => {
  const s = scratch();
  try {
    const file = path.join(s.dir, 'ci_runner_hook.sh');
    fs.writeFileSync(file, 'old\n');
    // the child's temp name has the child's pid: it plants the FIFO at its own name, then writes, under a 10 s limit
    const url = pathToFileURL(path.join(import.meta.dirname, 'hookRefresh.ts')).href;
    const code = `import { spawnSync } from 'node:child_process'; import(${JSON.stringify(url)}).then((m) => { const f = process.argv[1]; const r = spawnSync('mkfifo', [f + '.ff-refresh-' + process.pid]); if (r.status !== 0) { process.stdout.write('no fifo'); process.exit(1); } m.writeTextAtomic(f, 'new\\n', true); process.stdout.write('wrote'); process.exit(0); });`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, file], { timeout: 10_000, encoding: 'utf8' });
    assert.equal(r.error, undefined, `the write did not finish within 10 s (it waited on the FIFO): ${String(r.error)}`);
    assert.equal(r.status, 0, `${r.stdout} ${r.stderr}`);
    assert.equal(r.stdout, 'wrote');
    assert.equal(fs.readFileSync(file, 'utf8'), 'new\n');
    const left = fs.readdirSync(s.dir).filter((n) => n !== 'ci_runner_hook.sh');
    assert.equal(left.length, 1, `only the planted FIFO is beside the hook, no temp: ${left.join(', ')}`);
    assert.match(left[0], /^ci_runner_hook\.sh\.ff-refresh-\d+$/);
    assert.equal(fs.lstatSync(path.join(s.dir, left[0])).isFIFO(), true, 'the FIFO is left as it is');
  } finally {
    s.done();
  }
});

test('writeTextAtomic: a link planted at the old guessable temp name is not written through or touched; the hook becomes a regular file', links, () => {
  const s = scratch();
  try {
    const file = path.join(s.dir, 'ci_runner_hook.sh');
    fs.writeFileSync(file, 'old\n');
    fs.symlinkSync(s.victim, `${file}.ff-refresh-${process.pid}`, 'file');
    writeTextAtomic(file, 'new\n', true);
    assert.equal(fs.readFileSync(s.victim, 'utf8'), 'the daemon must never write here\n', 'the link target is untouched');
    assert.equal(fs.lstatSync(file).isFile(), true, 'the hook is a regular file, not the planted link');
    assert.equal(fs.readFileSync(file, 'utf8'), 'new\n');
    assert.deepEqual(fs.readdirSync(s.dir).sort(), ['ci_runner_hook.sh', `ci_runner_hook.sh.ff-refresh-${process.pid}`], 'the planted link is left, no temp');
  } finally {
    s.done();
  }
});

test('writeTextAtomic: a link at the temp name it drew (by chance) fails the write (EEXIST), not written through', links, () => {
  const s = scratch();
  try {
    const file = path.join(s.dir, 'ci_runner_hook.sh');
    fs.writeFileSync(file, 'old\n');
    // the temp's name is random (w8299); here the draw is fixed so a link can be at it already
    const tmp = `${file}.ff-refresh-${'00'.repeat(12)}`;
    fs.symlinkSync(s.victim, tmp, 'file');
    const draw = crypto.randomBytes;
    (crypto as { randomBytes: unknown }).randomBytes = (n: number) => Buffer.alloc(n);
    try {
      assert.throws(() => writeTextAtomic(file, 'new\n', true), { code: 'EEXIST' });
    } finally {
      (crypto as { randomBytes: unknown }).randomBytes = draw;
    }
    assert.equal(fs.readFileSync(s.victim, 'utf8'), 'the daemon must never write here\n', 'the link target is untouched');
    assert.equal(fs.readFileSync(file, 'utf8'), 'old\n', 'the hook is left as it was');
    assert.equal(fs.lstatSync(tmp).isSymbolicLink(), true, 'the planted link is not this call\'s to remove');
  } finally {
    s.done();
  }
});

test('writeTextAtomic: a link at the hook file itself is replaced, never written through, and its target lends no mode', links, () => {
  const s = scratch();
  try {
    const file = path.join(s.dir, 'ci_runner_hook.sh');
    if (process.platform !== 'win32') fs.chmodSync(s.victim, 0o600);
    fs.symlinkSync(s.victim, file, 'file');
    writeTextAtomic(file, 'new\n', true);
    assert.equal(fs.readFileSync(s.victim, 'utf8'), 'the daemon must never write here\n');
    assert.equal(fs.lstatSync(file).isFile(), true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new\n');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o775, 'the default exec mode, not the target\'s 0600');
  } finally {
    s.done();
  }
});

test('the refresh: a bench-hook folder that is a link or a junction is neither read nor written through, and says so once', async () => {
  const s = scratch();
  try {
    const root = path.join(s.base, 'runner');
    // the real hook folder somewhere else, holding a stale copy the refresh would rewrite if it went through the link
    const elsewhere = path.join(s.base, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const OLD = 'lock = os.path.join(root, "tmp", "bench.lock")\n';
    fs.writeFileSync(path.join(elsewhere, 'bench_queue.py'), OLD);
    fs.writeFileSync(path.join(elsewhere, 'ci_runner_hook.sh'), '#!/usr/bin/env bash\nold\n');
    fs.rmSync(path.join(root, HOOK_DIR), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(root, HOOK_DIR), 'junction');
    fs.writeFileSync(path.join(root, '.env'), `${HOOK_VAR}=${path.join(root, HOOK_DIR, 'ci_runner_hook.sh')}\n`);
    fs.writeFileSync(path.join(root, '.runner'), '{}');
    const reads: string[] = [];
    const lines: string[] = [];
    const src: Record<string, HookSource> = {
      'bench_queue.py': { text: 'new\n', earlier: new Set([gitBlobId(OLD)]) },
      'ci_runner_hook.sh': { text: '#!/usr/bin/env bash\nnew\n', earlier: new Set([gitBlobId('#!/usr/bin/env bash\nold\n')]) },
    };
    const d: HookRefreshDeps = {
      mode: 'enforce',
      root: s.base,
      source: async () => src,
      census: async (): Promise<RunnerCensus> => ({ listeners: [{ pid: 100, root, busy: false }], workers: [], leftovers: [] }),
      opsRunner: () => false,
      owns: () => true,
      ownershipEnforced: () => true,
      installMode: () => 'enforce',
      read: (f) => {
        reads.push(f);
        return readText(f);
      },
      write: writeTextAtomic,
      log: (l) => lines.push(l),
      now: () => 1_000_000,
    };
    const refresh = new HookRefresh(d);
    const done = await refresh.tick();
    assert.deepEqual(done, []);
    assert.deepEqual(reads.filter((f) => f.startsWith(path.join(root, HOOK_DIR))), [], 'nothing read through the linked bench-hook');
    assert.equal(fs.readFileSync(path.join(elsewhere, 'bench_queue.py'), 'utf8'), OLD, 'nothing written through it');
    assert.deepEqual(fs.readdirSync(elsewhere).sort(), ['bench_queue.py', 'ci_runner_hook.sh']);
    assert.equal(lines.filter((l) => /is a link or a junction/.test(l)).length, 1, lines.join('\n'));
    // the same refresh again (force: past its interval): still nothing through the link, and the line is not said again
    assert.deepEqual(await refresh.tick(true), []);
    assert.equal(fs.readFileSync(path.join(elsewhere, 'bench_queue.py'), 'utf8'), OLD);
    assert.equal(lines.filter((l) => /is a link or a junction/.test(l)).length, 1, lines.join('\n'));
  } finally {
    s.done();
  }
});

/** A runner whose bench-hook holds a worker-root and a bench_queue.py copy, as an install leaves it. */
function installedRunner(s: { base: string }, name: string): string {
  const root = path.join(s.base, name);
  fs.mkdirSync(path.join(root, HOOK_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, HOOK_DIR, 'worker-root'), '/the/worker/root\n');
  fs.writeFileSync(path.join(root, HOOK_DIR, 'bench_queue.py'), 'copy\n');
  return root;
}

test('benchHookRoot, readHookCopy and readHookEnv: a bench-hook that is a link or a junction is not read through', () => {
  const s = scratch();
  try {
    const real = installedRunner(s, 'real');
    const env = `ACTIONS_RUNNER_HOOK_JOB_STARTED=${path.join(real, HOOK_DIR, 'ci_runner_hook.sh')}\n`;
    fs.writeFileSync(path.join(real, '.env'), env);
    assert.equal(benchHookRoot(real), '/the/worker/root', 'a real folder is read as before');
    assert.equal(readHookCopy(real), 'copy\n');
    assert.notEqual(readHookEnv(real), undefined);
    // another runner whose bench-hook is a junction to the first one's: it records no worker root and has no copy
    const linked = path.join(s.base, 'linked');
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(real, HOOK_DIR), path.join(linked, HOOK_DIR), 'junction');
    fs.writeFileSync(path.join(linked, '.env'), env);
    assert.equal(benchHookRoot(linked), undefined);
    assert.equal(readHookCopy(linked), undefined);
    assert.equal(readHookEnv(linked), undefined, 'no installed hook for the listener restart either');
  } finally {
    s.done();
  }
});

test('benchHookRoot and readHookCopy: a link at worker-root or at the copy is not followed', links, () => {
  const s = scratch();
  try {
    const root = installedRunner(s, 'r');
    for (const name of ['worker-root', 'bench_queue.py']) {
      fs.rmSync(path.join(root, HOOK_DIR, name));
      fs.symlinkSync(s.victim, path.join(root, HOOK_DIR, name), 'file');
    }
    assert.equal(benchHookRoot(root), undefined);
    assert.equal(readHookCopy(root), undefined);
  } finally {
    s.done();
  }
});

test('benchHookRoot and readHookCopy: a FIFO at worker-root or at the copy is not waited on (in a child, 10 s limit)', posix, () => {
  const s = scratch();
  try {
    const root = installedRunner(s, 'r');
    for (const name of ['worker-root', 'bench_queue.py']) {
      fs.rmSync(path.join(root, HOOK_DIR, name));
      mkfifo(path.join(root, HOOK_DIR, name));
    }
    const owner = pathToFileURL(path.join(import.meta.dirname, 'runnerOwner.ts')).href;
    const runners = pathToFileURL(path.join(import.meta.dirname, 'benchRunners.ts')).href;
    const code = `Promise.all([import(${JSON.stringify(owner)}), import(${JSON.stringify(runners)})]).then(([o, b]) => { const r = process.argv[1]; process.stdout.write(JSON.stringify([o.benchHookRoot(r) ?? null, b.readHookCopy(r) ?? null])); process.exit(0); });`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, root], { timeout: 10_000, encoding: 'utf8' });
    assert.equal(r.error, undefined, `the reads did not finish within 10 s (they waited on a FIFO): ${String(r.error)}`);
    assert.equal(r.status, 0, `${r.stdout} ${r.stderr}`);
    assert.equal(r.stdout, '[null,null]');
  } finally {
    s.done();
  }
});
