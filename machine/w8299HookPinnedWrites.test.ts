// w8299 (w8254 follow-up): the CI hook refresh and install write a runner's bench-hook files and .env through a pinned folder
// (pinnedHookWrite / pinnedHookDir, server/fsLink.ts pinnedOps), so a job that swaps the bench-hook folder (or the runner's) for
// a link or a junction after the daemon's look gets nothing written where the link leads. Each window is simulated by an
// injected hook between the check and the write: the deps' write (or mkdir) swaps the folder, then calls the daemon's own.
// Also the Windows probe the w8254 review asked for: an O_CREAT|O_EXCL open of a name that is a junction or a dangling file
// symlink to a missing X must fail, never make X.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunnerCensus } from './benchRunners.ts';
import { HOOK_DIR, HOOK_VAR, HookRefresh, gitBlobId, pinnedHookDir, pinnedHookWrite, readText, writeTextAtomic, type HookRefreshDeps, type HookSource } from './hookRefresh.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pinnedOps, writeFresh } from '../server/fsLink.ts';

const win = process.platform === 'win32';
const posix = { skip: win ? 'Windows has no file modes' : false };

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8299-probe-'));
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

const OLD_Q = 'lock = os.path.join(root, "tmp", "bench.lock")\n';
const OLD_SH = '#!/usr/bin/env bash\nold\n';
const SRC: Record<string, HookSource> = {
  'bench_queue.py': { text: 'new\n', earlier: new Set([gitBlobId(OLD_Q)]) },
  'ci_runner_hook.sh': { text: '#!/usr/bin/env bash\nnew\n', earlier: new Set([gitBlobId(OLD_SH)]) },
};

/** A worker root holding a runner, and a folder outside the runner that a swapped-in link leads to. */
function scratch() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8299-'));
  const root = path.join(base, 'runners', 'r1');
  const outside = path.join(base, 'elsewhere');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'not the daemon\'s\n');
  fs.writeFileSync(path.join(root, '.runner'), '{}');
  return { base, root, outside, dir: path.join(root, HOOK_DIR), done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

/** Swaps the runner's bench-hook for a junction (a folder symlink on macOS and Linux) to `to`, keeping the real one aside. */
function swap(dir: string, to: string) {
  if (fs.existsSync(dir)) fs.renameSync(dir, `${dir}.aside`);
  fs.symlinkSync(to, dir, 'junction');
}

function deps(s: ReturnType<typeof scratch>, lines: string[], over: Partial<HookRefreshDeps>): HookRefreshDeps {
  return {
    mode: 'enforce',
    root: s.base,
    source: async () => SRC,
    census: async (): Promise<RunnerCensus> => ({ listeners: [{ pid: 100, root: s.root, busy: false }], workers: [], leftovers: [] }),
    opsRunner: () => false,
    owns: () => true,
    ownershipEnforced: () => true,
    installMode: () => 'enforce',
    read: readText,
    write: (f, t, e) => pinnedHookWrite(s.base, f, t, e),
    mkdir: (d) => pinnedHookDir(s.base, d),
    log: (l) => lines.push(l),
    now: () => 1_000_000,
    ...over,
  };
}

const outsideNow = (s: { outside: string }) => fs.readdirSync(s.outside).sort();

test('the refresh: without a swap, the pinned write refreshes a stale copy and keeps the hook executable', async () => {
  const s = scratch();
  try {
    fs.mkdirSync(s.dir);
    fs.writeFileSync(path.join(s.dir, 'bench_queue.py'), OLD_Q);
    fs.writeFileSync(path.join(s.dir, 'ci_runner_hook.sh'), OLD_SH);
    if (!win) fs.chmodSync(path.join(s.dir, 'ci_runner_hook.sh'), 0o750);
    fs.writeFileSync(path.join(s.root, '.env'), `${HOOK_VAR}=${path.join(s.dir, 'ci_runner_hook.sh')}\n`);
    const lines: string[] = [];
    const done = await new HookRefresh(deps(s, lines, {})).tick();
    assert.equal(done.length, 2, lines.join('\n'));
    assert.equal(fs.readFileSync(path.join(s.dir, 'bench_queue.py'), 'utf8'), 'new\n');
    assert.equal(fs.readFileSync(path.join(s.dir, 'ci_runner_hook.sh'), 'utf8'), '#!/usr/bin/env bash\nnew\n');
    if (!win) assert.equal(fs.statSync(path.join(s.dir, 'ci_runner_hook.sh')).mode & 0o7777, 0o750, 'its mode is kept');
    assert.deepEqual(fs.readdirSync(s.dir).sort(), ['bench_queue.py', 'ci_runner_hook.sh'], 'no temp left');
  } finally {
    s.done();
  }
});

test('the refresh window: a bench-hook swapped for a junction after the look gets nothing written where it leads', async () => {
  const s = scratch();
  try {
    fs.mkdirSync(s.dir);
    fs.writeFileSync(path.join(s.dir, 'bench_queue.py'), OLD_Q);
    fs.writeFileSync(path.join(s.dir, 'ci_runner_hook.sh'), OLD_SH);
    fs.writeFileSync(path.join(s.root, '.env'), `${HOOK_VAR}=${path.join(s.dir, 'ci_runner_hook.sh')}\n`);
    // the outside folder holds stale copies too, so a write that went through the link would be visible there
    fs.writeFileSync(path.join(s.outside, 'bench_queue.py'), OLD_Q);
    const lines: string[] = [];
    let swapped = 0;
    const d = deps(s, lines, {
      // the injected hook: after the refresh read the copy and checked the folder, before the write, the job swaps it
      write: async (f, t, e) => {
        if (!swapped++) swap(s.dir, s.outside);
        await pinnedHookWrite(s.base, f, t, e);
      },
    });
    await new HookRefresh(d).tick();
    assert.equal(swapped, 2, 'both stale files reached the write');
    assert.equal(fs.readFileSync(path.join(s.outside, 'bench_queue.py'), 'utf8'), OLD_Q, 'nothing written through the junction');
    assert.deepEqual(outsideNow(s), ['bench_queue.py', 'keep.txt'], 'no file made where it leads');
    assert.equal(fs.readFileSync(path.join(`${s.dir}.aside`, 'bench_queue.py'), 'utf8'), OLD_Q, 'the real folder is left as it was');
    assert.equal(lines.filter((l) => /could not be refreshed: .*link or a junction/.test(l)).length, 2, lines.join('\n'));
  } finally {
    s.done();
  }
});

test('the refresh window: the runner folder itself swapped for a junction after the look gets nothing written either', async () => {
  const s = scratch();
  try {
    fs.mkdirSync(s.dir);
    fs.writeFileSync(path.join(s.dir, 'bench_queue.py'), OLD_Q);
    fs.writeFileSync(path.join(s.dir, 'ci_runner_hook.sh'), OLD_SH);
    fs.writeFileSync(path.join(s.root, '.env'), `${HOOK_VAR}=${path.join(s.dir, 'ci_runner_hook.sh')}\n`);
    // a copy of the runner outside the worker root, with stale copies, that the swapped runner folder leads to
    const far = fs.mkdtempSync(path.join(os.tmpdir(), 'w8299-far-'));
    try {
      fs.mkdirSync(path.join(far, HOOK_DIR));
      fs.writeFileSync(path.join(far, HOOK_DIR, 'bench_queue.py'), OLD_Q);
      const lines: string[] = [];
      let swapped = 0;
      const d = deps(s, lines, {
        write: async (f, t, e) => {
          if (!swapped++) swap(s.root, far);
          await pinnedHookWrite(s.base, f, t, e);
        },
      });
      await new HookRefresh(d).tick();
      assert.equal(fs.readFileSync(path.join(far, HOOK_DIR, 'bench_queue.py'), 'utf8'), OLD_Q, 'nothing written through the junction');
      assert.deepEqual(fs.readdirSync(path.join(far, HOOK_DIR)), ['bench_queue.py']);
      assert.ok(lines.some((l) => /could not be refreshed: .*link or a junction/.test(l)), lines.join('\n'));
    } finally {
      fs.rmSync(far, { recursive: true, force: true });
    }
  } finally {
    s.done();
  }
});

test('the install window: a bench-hook swapped for a junction between the folder\'s making and the writes gets nothing written', async () => {
  const s = scratch();
  try {
    fs.writeFileSync(path.join(s.root, '.env'), 'LANG=C\n');
    const lines: string[] = [];
    let swapped = 0;
    const d = deps(s, lines, {
      platform: 'darwin', // the install's own branch on every OS: its Windows branch wants Git Bash on the .env PATH first
      write: async (f, t, e) => {
        if (!swapped++) swap(s.dir, s.outside);
        await pinnedHookWrite(s.base, f, t, e);
      },
    });
    const done = await new HookRefresh(d).tick();
    assert.deepEqual(done, []);
    assert.equal(swapped, 1, 'the install stopped at its first refused write');
    assert.deepEqual(outsideNow(s), ['keep.txt'], 'nothing written where the junction leads, worker-root included');
    assert.deepEqual(fs.readdirSync(`${s.dir}.aside`), [], 'the folder the install made is left empty');
    assert.equal(fs.readFileSync(path.join(s.root, '.env'), 'utf8'), 'LANG=C\n', '.env is not pointed at a hook');
    assert.ok(lines.some((l) => /the install failed: .*link or a junction/.test(l)), lines.join('\n'));
  } finally {
    s.done();
  }
});

test('the install window: a bench-hook swapped for a junction after the isLink look, before the folder is made, is refused', async () => {
  const s = scratch();
  try {
    fs.writeFileSync(path.join(s.root, '.env'), 'LANG=C\n');
    const lines: string[] = [];
    let writes = 0;
    const d = deps(s, lines, {
      platform: 'darwin',
      mkdir: async (dir) => {
        swap(dir, s.outside);
        await pinnedHookDir(s.base, dir);
      },
      write: async (f, t, e) => {
        writes++;
        await pinnedHookWrite(s.base, f, t, e);
      },
    });
    assert.deepEqual(await new HookRefresh(d).tick(), []);
    assert.equal(writes, 0, 'no write once the folder was refused');
    assert.deepEqual(outsideNow(s), ['keep.txt']);
    assert.equal(fs.readFileSync(path.join(s.root, '.env'), 'utf8'), 'LANG=C\n');
    assert.ok(lines.some((l) => /the install failed: .*link or a junction/.test(l)), lines.join('\n'));
  } finally {
    s.done();
  }
});

test('the install: without a swap, the pinned folder and writes install the hook as before', async () => {
  const s = scratch();
  try {
    fs.writeFileSync(path.join(s.root, '.env'), 'LANG=C\n');
    const lines: string[] = [];
    const d = deps(s, lines, { platform: 'darwin' });
    const done = await new HookRefresh(d).tick();
    assert.deepEqual(done, [path.posix.join(s.root, '.env')], lines.join('\n')); // the darwin branch spells it with /
    assert.deepEqual(fs.readdirSync(s.dir).sort(), ['bench_queue.py', 'ci_runner_hook.sh', 'worker-root']);
    assert.equal(fs.readFileSync(path.join(s.dir, 'worker-root'), 'utf8'), `${s.base}\n`);
    if (!win) assert.equal(fs.statSync(path.join(s.dir, 'ci_runner_hook.sh')).mode & 0o777, 0o775);
    assert.match(fs.readFileSync(path.join(s.root, '.env'), 'utf8'), new RegExp(`^${HOOK_VAR}=`, 'm'));
  } finally {
    s.done();
  }
});

test('pinnedHookWrite: a folder outside the worker root is refused before any child runs', async () => {
  const s = scratch();
  try {
    await assert.rejects(pinnedHookWrite(s.root, path.join(s.outside, 'x'), 'x', false), /not inside/);
    await assert.rejects(pinnedHookWrite(undefined, path.join(s.dir, 'x'), 'x', false), /not inside/);
    assert.deepEqual(outsideNow(s), ['keep.txt']);
  } finally {
    s.done();
  }
});

test('pinnedOps modes: keepMode takes a regular file\'s mode, a link at the name lends none, exec adds x where readable', posix, async () => {
  const s = scratch();
  try {
    fs.mkdirSync(s.dir);
    const f = path.join(s.dir, 'a.sh');
    fs.writeFileSync(f, 'old');
    fs.chmodSync(f, 0o640);
    await pinnedOps(s.base, s.dir, {}, [{ op: 'write', name: 'a.sh', text: 'new', rename: true, mode: 0o664, keepMode: true, exec: true }]);
    assert.equal(fs.statSync(f).mode & 0o7777, 0o750);
    const victim = path.join(s.outside, 'keep.txt');
    fs.chmodSync(victim, 0o600);
    fs.symlinkSync(victim, path.join(s.dir, 'b'));
    const old = process.umask(0o077);
    try {
      await pinnedOps(s.base, s.dir, {}, [{ op: 'write', name: 'b', text: 'new', rename: true, mode: 0o664, keepMode: true }]);
    } finally {
      process.umask(old);
    }
    assert.equal(fs.lstatSync(path.join(s.dir, 'b')).isFile(), true);
    assert.equal(fs.statSync(path.join(s.dir, 'b')).mode & 0o7777, 0o664, 'the default, not the link target\'s 0600, and no umask narrowing');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'not the daemon\'s\n');
  } finally {
    s.done();
  }
});

/** The Windows probe (w8254 review): what an exclusive create does at a name that is a link to a missing X. */
function probe(kind: 'junction' | 'file', open: (t: string) => void): { threw: string | undefined; made: boolean } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8299-x-'));
  try {
    const x = path.join(dir, 'X');
    const t = path.join(dir, 't');
    fs.symlinkSync(x, t, kind);
    let threw: string | undefined;
    try {
      open(t);
    } catch (e) {
      threw = (e as NodeJS.ErrnoException).code ?? String(e);
    }
    return { threw, made: fs.existsSync(x) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const EXCL = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
const opens: [string, (t: string) => void][] = [
  ['openSync(O_WRONLY|O_CREAT|O_EXCL)', (t) => fs.closeSync(fs.openSync(t, EXCL))],
  ["writeFileSync flag 'wx' (pinnedOps, writeFresh)", (t) => fs.writeFileSync(t, 'x', { flag: 'wx' })],
];

test('the Windows probe: an exclusive create at a junction to a missing X (POSIX: fails, no X; Windows: recorded)', (t) => {
  const rs = opens.map(([what, open]) => ({ what, ...probe('junction', open) }));
  for (const r of rs) t.diagnostic(`${process.platform} junction, ${r.what}: threw ${r.threw ?? 'nothing'}, X made: ${r.made}`);
  if (win) return; // Windows follows it and makes X (w8299, CI): the writers never create at a name a job can know there
  for (const r of rs) {
    assert.notEqual(r.threw, undefined, `${r.what} did not fail`);
    assert.equal(r.made, false, `${r.what} made X`);
  }
});

test('the Windows probe: an exclusive create at a dangling file symlink to a missing X (POSIX: fails, no X; Windows: recorded)', links, (t) => {
  const rs = opens.map(([what, open]) => ({ what, ...probe('file', open) }));
  for (const r of rs) t.diagnostic(`${process.platform} file symlink, ${r.what}: threw ${r.threw ?? 'nothing'}, X made: ${r.made}`);
  if (win) return; // Windows follows it and makes X (w8299, CI): the writers never create at a name a job can know there
  for (const r of rs) {
    assert.notEqual(r.threw, undefined, `${r.what} did not fail`);
    assert.equal(r.made, false, `${r.what} made X`);
  }
});

// Windows makes X through a junction or a file link at a name created exclusively (the probe above), so no writer may create a
// file at a name a job can know before it is made. These two plant a junction to a missing X wherever a job could.

test('writeFresh and writeTextAtomic: a junction to a missing X planted after every unlink and at the old guessable temp names makes no X', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8299-plant-'));
  const x = path.join(dir, 'X');
  const plant = (p: string) => {
    try {
      fs.symlinkSync(x, p, 'junction');
    } catch {
      // a name there already
    }
  };
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (p: fs.PathLike) => {
    try {
      unlink(p);
    } finally {
      plant(String(p)); // the race won every time: a job plants a junction right after the writer clears a name
    }
  };
  try {
    const writers: [string, (f: string) => void][] = [
      ['writeFresh', (f) => writeFresh(f, 'new')],
      ['writeFresh-rename', (f) => writeFresh(f, 'new', true)],
      ['writeTextAtomic', (f) => writeTextAtomic(f, 'new\n', false)],
    ];
    for (const [what, write] of writers) {
      const f = path.join(dir, what);
      fs.writeFileSync(f, 'old');
      plant(`${f}.${process.pid}.tmp`);
      plant(`${f}.ff-refresh-${process.pid}`);
      let threw: string | undefined;
      try {
        write(f);
      } catch (e) {
        threw = (e as NodeJS.ErrnoException).code ?? String(e);
      }
      t.diagnostic(`${process.platform} ${what}: threw ${threw ?? 'nothing'}, X made: ${fs.existsSync(x)}`);
      assert.equal(fs.existsSync(x), false, `${what} made X through a planted junction`);
    }
  } finally {
    fs.unlinkSync = unlink;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pinnedOps: a junction to a missing X planted again and again at the name of a plain write makes no X', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8299-loop-'));
  const dir = path.join(base, 'd');
  fs.mkdirSync(dir);
  const x = path.join(base, 'X');
  // a job in a loop: plant a junction at the write's name whenever the name is free (8 s at most)
  const planter = spawn(process.execPath, ['-e', "const fs = require('fs'); const [x, p] = process.argv.slice(1); const end = Date.now() + 8000; while (Date.now() < end) { try { fs.symlinkSync(x, p, 'junction'); } catch {} }", x, path.join(dir, 'f')], { stdio: 'ignore' });
  let wrote = 0;
  let refused = 0;
  try {
    for (let i = 0; i < 20 && !fs.existsSync(x); i++) {
      try {
        await pinnedOps(base, dir, {}, [{ op: 'write', name: 'f', text: 't' }]);
        wrote++;
      } catch {
        refused++;
      }
    }
  } finally {
    planter.kill();
    if (planter.exitCode === null && planter.signalCode === null) await once(planter, 'exit');
  }
  t.diagnostic(`${process.platform}: ${wrote} written, ${refused} refused, X made: ${fs.existsSync(x)}`);
  try {
    assert.equal(fs.existsSync(x), false, 'a plain write made X through a planted junction');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('pinnedHookWrite: a 1.3 MB hook file is written whole (the ops go on stdin, past the argument limit of every OS)', async () => {
  const s = scratch();
  try {
    fs.mkdirSync(s.dir);
    const big = `${'# bench_queue.py is about 244 KB\n'.repeat(40_000)}`;
    assert.ok(big.length > 1_200_000); // past macOS' 1 MB argument list too, so all three OSes would refuse it as an argument
    const f = path.join(s.dir, 'bench_queue.py');
    await pinnedHookWrite(s.base, f, big, false);
    assert.equal(fs.readFileSync(f, 'utf8'), big);
    assert.deepEqual(fs.readdirSync(s.dir), ['bench_queue.py'], 'no temp left');
  } finally {
    s.done();
  }
});
