// w8254 (w8241 follow-up): the CI hook refresh writes a hook file through a temp `<file>.ff-refresh-<pid>` beside it, in a
// runner's bench-hook folder that a job can write. Whatever is planted at that temp name (a link, a FIFO) is never written
// through or waited on; a link at the hook file itself is replaced, never written through; and a bench-hook folder that is a
// link or a junction is neither read nor written through. The FIFO case runs in a child with a time limit, so a write that
// blocks fails the test instead of hanging it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RunnerCensus } from './benchRunners.ts';
import { HOOK_DIR, HOOK_VAR, HookRefresh, gitBlobId, readText, wantText, writeTextAtomic, type HookRefreshDeps, type HookSource } from './hookRefresh.ts';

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

test('writeTextAtomic: a FIFO planted at the temp name is not waited on; the hook is written and nothing is left beside it', posix, () => {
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
    assert.deepEqual(fs.readdirSync(s.dir), ['ci_runner_hook.sh'], 'the FIFO is gone, no temp is left');
    // and in this process: a FIFO at this pid's temp name
    mkfifo(`${file}.ff-refresh-${process.pid}`);
    writeTextAtomic(file, 'newer\n', false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'newer\n');
    assert.deepEqual(fs.readdirSync(s.dir), ['ci_runner_hook.sh']);
  } finally {
    s.done();
  }
});

test('writeTextAtomic: a link planted at the temp name is not written through; the hook becomes a regular file', links, () => {
  const s = scratch();
  try {
    const file = path.join(s.dir, 'ci_runner_hook.sh');
    fs.writeFileSync(file, 'old\n');
    fs.symlinkSync(s.victim, `${file}.ff-refresh-${process.pid}`, 'file');
    writeTextAtomic(file, 'new\n', true);
    assert.equal(fs.readFileSync(s.victim, 'utf8'), 'the daemon must never write here\n', 'the link target is untouched');
    assert.equal(fs.lstatSync(file).isFile(), true, 'the hook is a regular file, not the planted link');
    assert.equal(fs.readFileSync(file, 'utf8'), 'new\n');
    assert.deepEqual(fs.readdirSync(s.dir), ['ci_runner_hook.sh']);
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
    const done = await new HookRefresh(d).tick();
    assert.deepEqual(done, []);
    assert.deepEqual(reads.filter((f) => f.startsWith(path.join(root, HOOK_DIR))), [], 'nothing read through the linked bench-hook');
    assert.equal(fs.readFileSync(path.join(elsewhere, 'bench_queue.py'), 'utf8'), OLD, 'nothing written through it');
    assert.deepEqual(fs.readdirSync(elsewhere).sort(), ['bench_queue.py', 'ci_runner_hook.sh']);
    assert.equal(lines.filter((l) => /is a link or a junction/.test(l)).length, 1, lines.join('\n'));
    await new HookRefresh(d).tick();
    assert.equal(fs.readFileSync(path.join(elsewhere, 'bench_queue.py'), 'utf8'), OLD);
    assert.equal(wantText('x.sh', 'a\r\n'), 'a\n');
  } finally {
    s.done();
  }
});
