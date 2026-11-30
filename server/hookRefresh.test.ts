import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import { HOOK_DIR, HookRefresh, REFRESH_EVERY_MS, earlierCopy, gitBlobId, hookRefreshMode, insideRoot, rawLogBlobs, readText, wantText, writeTextAtomic, type HookRefreshDeps, type HookSource } from '../machine/hookRefresh.ts';
import { RunnerOwnership } from '../machine/runnerOwner.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w6847: biscuit's ffu-biscuit-2 ran a hook copy of bench_queue.py from 2026-11-06 that reads <root>/tmp/bench.lock, so it
 * parked no job under exclusive ticket t00000241 (w6839); BEAST's two copies from 11-08 likewise (w6841, w6849). These
 * tests give the refresh real runner folders in a temp dir; no real runner or game repo is touched.
 */

const OLD = 'lock = os.path.join(root, "tmp", "bench.lock")\n';
const NEW = 'queue = os.path.join(root, "daemon", "bench.queue")\n';
const HOOK = '#!/usr/bin/env bash\r\n"$py" -I "$here/bench_queue.py" ci-park\r\n';
const OLD_SH = '#!/usr/bin/env bash\nold\n';
/** origin/master as the source reads it: the current text and the blobs each file had before. */
function src(earlierPy: string[] = [OLD], earlierSh: string[] = [OLD_SH]): Record<string, HookSource> {
  return {
    'bench_queue.py': { text: NEW, earlier: new Set(earlierPy.map(gitBlobId)) },
    'ci_runner_hook.sh': { text: HOOK, earlier: new Set(earlierSh.map(gitBlobId)) },
  };
}

function runner(base: string, name: string, files: Record<string, string> | null): string {
  const root = path.join(base, name);
  fs.mkdirSync(root, { recursive: true });
  if (files) {
    fs.mkdirSync(path.join(root, HOOK_DIR));
    for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(root, HOOK_DIR, f), t);
  }
  return root;
}

type TestDeps = HookRefreshDeps & { lines: string[]; t: number };
function deps(roots: string[], over: Partial<HookRefreshDeps> = {}): TestDeps {
  const d: TestDeps = {
    lines: [] as string[],
    t: 1_000_000,
    mode: 'enforce',
    root: roots[0] ? path.dirname(roots[0]) : undefined,
    source: async () => src(),
    census: async (): Promise<RunnerCensus> => ({ listeners: roots.map((root, i) => ({ pid: 100 + i, root, busy: false })), workers: [], leftovers: [] }),
    opsRunner: (root: string) => fs.existsSync(path.join(root, 'ff-ops-runner')),
    owns: () => true,
    ownershipEnforced: () => true,
    read: readText,
    write: writeTextAtomic,
    log(line: string) {
      d.lines.push(line);
    },
    now: (): number => d.t,
    ...over,
  };
  return d;
}

test('a stale hook copy is rewritten from origin/master, the shell hook without CRs; a runner with no hook is left alone', async () => {
  const base = tmpDir('hookrefresh');
  const stale = runner(base, 'ffu-biscuit-2', { 'bench_queue.py': OLD, 'ci_runner_hook.sh': OLD_SH, 'worker-root': '/home/x/ffw\n' });
  const none = runner(base, 'ffu-biscuit', null);
  const d = deps([stale, none]);
  const done = await new HookRefresh(d).tick();
  assert.equal(done.length, 2);
  assert.equal(fs.readFileSync(path.join(stale, HOOK_DIR, 'bench_queue.py'), 'utf8'), NEW);
  assert.equal(fs.readFileSync(path.join(stale, HOOK_DIR, 'ci_runner_hook.sh'), 'utf8'), wantText('ci_runner_hook.sh', HOOK));
  assert.ok(!fs.readFileSync(path.join(stale, HOOK_DIR, 'ci_runner_hook.sh'), 'utf8').includes('\r'));
  assert.equal(fs.readFileSync(path.join(stale, HOOK_DIR, 'worker-root'), 'utf8'), '/home/x/ffw\n', 'worker-root stays as the installer wrote it');
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(stale, HOOK_DIR, 'ci_runner_hook.sh')).mode & 0o100, 'the hook stays executable');
  assert.ok(!fs.existsSync(path.join(none, HOOK_DIR)), 'no hook installed: the refresh installs nothing (.env is the installer step)');
  assert.deepEqual(fs.readdirSync(path.join(stale, HOOK_DIR)).sort(), ['bench_queue.py', 'ci_runner_hook.sh', 'worker-root'], 'no temp file left beside them');
  assert.equal(d.lines.filter((l) => l.includes('refreshed')).length, 2);
});

test('a current copy is not rewritten, and the comparison runs only every REFRESH_EVERY_MS', async () => {
  const base = tmpDir('hookrefresh');
  const fresh = runner(base, 'r1', { 'bench_queue.py': NEW, 'ci_runner_hook.sh': wantText('ci_runner_hook.sh', HOOK) });
  let writes = 0;
  let sources = 0;
  const d = deps([fresh], {
    write: () => void writes++,
    source: async () => (sources++, src()),
  });
  const r = new HookRefresh(d);
  assert.deepEqual(await r.tick(), []);
  d.t += REFRESH_EVERY_MS - 1;
  await r.tick();
  assert.equal(sources, 1, 'not compared again before the interval');
  d.t += 1;
  await r.tick();
  assert.equal(sources, 2);
  assert.equal(writes, 0);
  assert.deepEqual(d.lines, []);
});

test('operations runners and runners another instance owns are skipped', async () => {
  const base = tmpDir('hookrefresh');
  const ops = runner(base, 'ffu-biscuit-world', { 'bench_queue.py': OLD });
  fs.writeFileSync(path.join(ops, 'ff-ops-runner'), '');
  const other = runner(base, 'ffu-beast-other', { 'bench_queue.py': OLD });
  const d = deps([ops, other], { owns: (root) => root !== other });
  assert.deepEqual(await new HookRefresh(d).tick(), []);
  assert.equal(fs.readFileSync(path.join(ops, HOOK_DIR, 'bench_queue.py'), 'utf8'), OLD);
  assert.equal(fs.readFileSync(path.join(other, HOOK_DIR, 'bench_queue.py'), 'utf8'), OLD);
});

test('warn only logs, once; off does nothing; a failed write or source is said once and changes nothing', async () => {
  const base = tmpDir('hookrefresh');
  const stale = runner(base, 'r1', { 'bench_queue.py': OLD, 'ci_runner_hook.sh': wantText('x.sh', HOOK) });
  const w = deps([stale], { mode: 'warn' });
  const rw = new HookRefresh(w);
  assert.equal((await rw.tick()).length, 1);
  await rw.tick(true);
  assert.equal(fs.readFileSync(path.join(stale, HOOK_DIR, 'bench_queue.py'), 'utf8'), OLD);
  assert.equal(w.lines.length, 1);
  assert.match(w.lines[0], /would refresh .*bench_queue\.py.*warn-only/);

  const o = deps([stale], { mode: 'off', source: async () => assert.fail('off reads nothing') });
  assert.deepEqual(await new HookRefresh(o).tick(), []);

  const f = deps([stale], {
    write: () => {
      throw new Error('EACCES: permission denied');
    },
  });
  const rf = new HookRefresh(f);
  await rf.tick();
  await rf.tick(true);
  assert.equal(f.lines.length, 1);
  assert.match(f.lines[0], /could not be refreshed: EACCES.*left as it was/);
  assert.equal(fs.readFileSync(path.join(stale, HOOK_DIR, 'bench_queue.py'), 'utf8'), OLD);

  const s = deps([stale], {
    source: async () => {
      throw new Error("fatal: invalid object name 'origin/master'");
    },
  });
  const rs = new HookRefresh(s);
  await rs.tick();
  await rs.tick(true);
  assert.equal(s.lines.length, 1);
  assert.match(s.lines[0], /could not be read: fatal.*no copy changed/);
});

test('hookRefreshMode: enforce by default on a real daemon (w6898), off in tests, warn and off as configured, warn for nonsense', () => {
  assert.equal(hookRefreshMode(false, 'enforce'), 'off');
  assert.equal(hookRefreshMode(false), 'off');
  assert.equal(hookRefreshMode(true), 'enforce');
  assert.equal(hookRefreshMode(true, 'warn'), 'warn');
  assert.equal(hookRefreshMode(true, 'enforce'), 'enforce');
  assert.equal(hookRefreshMode(true, 'off'), 'off');
  assert.equal(hookRefreshMode(true, 'nonsense'), 'warn');
});

test('w6891 B1: a stale hook outside the worker root (C:\\Users\\rydin\\ffu-runner) is never written, ownership or not; nor through a link out of the root', async () => {
  const base = tmpDir('hookrefresh');
  const root = path.join(base, 'ffw');
  const inside = runner(path.join(root, 'ffu-runners'), 'ffu-beast-2', { 'bench_queue.py': OLD, 'ci_runner_hook.sh': OLD_SH });
  const home = runner(base, 'ffu-runner', { 'bench_queue.py': OLD, 'ci_runner_hook.sh': OLD_SH });
  const roots = [inside, home];
  let link: string | undefined;
  try {
    link = path.join(root, 'ffu-runners', 'linked');
    fs.symlinkSync(home, link, 'junction');
    roots.push(link);
  } catch {
    link = undefined; // no symlink right on this Windows: the realpath case is covered by insideRoot below
  }
  const d = deps(roots, { root, owns: () => true });
  const done = await new HookRefresh(d).tick();
  assert.deepEqual(done.map((f) => path.basename(path.dirname(path.dirname(f)))), ['ffu-beast-2', 'ffu-beast-2']);
  assert.equal(fs.readFileSync(path.join(home, HOOK_DIR, 'bench_queue.py'), 'utf8'), OLD, 'outside the root: left to the installer or an ops job');
  assert.equal(fs.readFileSync(path.join(inside, HOOK_DIR, 'bench_queue.py'), 'utf8'), NEW);
  assert.ok(d.lines.some((l) => l.includes(home) && /outside this install's worker root/.test(l)));
  if (link) assert.ok(!insideRoot(path.join(link, HOOK_DIR), root), 'a link under the root that points out of it is outside');

  const none = deps([home], { root: undefined });
  assert.deepEqual(await new HookRefresh(none).tick(), [], 'no worker root: nothing is written');
  assert.equal(insideRoot(root, root), false, 'the root itself is no runner folder inside it');
  assert.equal(insideRoot(path.join(base, 'gone'), root), false);
});

test('w6891 B2: a copy that is no earlier version of origin/master (newer, or edited) is left alone; a CRLF checkout copy of an earlier one is refreshed', async () => {
  const base = tmpDir('hookrefresh');
  const newer = runner(base, 'r1', { 'bench_queue.py': 'queue = "from a newer master"\n', 'ci_runner_hook.sh': wantText('x.sh', HOOK) });
  const crlf = runner(base, 'r2', { 'bench_queue.py': OLD.replace(/\n/g, '\r\n'), 'ci_runner_hook.sh': wantText('x.sh', HOOK) });
  const d = deps([newer, crlf]);
  const r = new HookRefresh(d);
  const done = await r.tick();
  assert.deepEqual(done, [path.join(crlf, HOOK_DIR, 'bench_queue.py')]);
  assert.equal(fs.readFileSync(path.join(newer, HOOK_DIR, 'bench_queue.py'), 'utf8'), 'queue = "from a newer master"\n');
  await r.tick(true);
  assert.equal(d.lines.filter((l) => /no earlier version/.test(l)).length, 1, 'said once');
  assert.ok(earlierCopy(OLD, src()['bench_queue.py']));
  assert.ok(!earlierCopy(NEW, src()['bench_queue.py']));
});

test('rawLogBlobs reads both sides of git log --raw, without the all-zero id; gitBlobId is git hash-object', () => {
  const out = [':000000 100644 0000000000000000000000000000000000000000 c0846b4c2dc7688aa0e69544d75ff90c3e98333a A\tscripts/bench/ci_runner_hook.sh', '', ':100755 100755 c0846b4c2dc7688aa0e69544d75ff90c3e98333a d6cbf1eafc09de1dd0bbfb49726151e7b9ea326f M\tscripts/bench/ci_runner_hook.sh'].join('\n');
  assert.deepEqual([...rawLogBlobs(out)].sort(), ['c0846b4c2dc7688aa0e69544d75ff90c3e98333a', 'd6cbf1eafc09de1dd0bbfb49726151e7b9ea326f']);
  assert.equal(gitBlobId('hello\n'), 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('writeTextAtomic: renames over the old file keeping its mode, and leaves no temp file when the rename fails', () => {
  const base = tmpDir('hookrefresh');
  const f = path.join(base, 'ci_runner_hook.sh');
  fs.writeFileSync(f, 'old\n', { mode: 0o750 });
  if (process.platform !== 'win32') fs.chmodSync(f, 0o750);
  writeTextAtomic(f, 'new\n', true);
  assert.equal(fs.readFileSync(f, 'utf8'), 'new\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o750);
  const dir = path.join(base, 'bench_queue.py');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'x'), '');
  assert.throws(() => writeTextAtomic(dir, 'new\n', false));
  assert.deepEqual(fs.readdirSync(base).sort(), ['bench_queue.py', 'ci_runner_hook.sh']);
});

test('w6898: enforce writes nothing while runner ownership is warn-only, says so once, and writes once it is enforced', async () => {
  const base = tmpDir('hookrefresh');
  const stale = runner(base, 'r1', { 'bench_queue.py': OLD, 'ci_runner_hook.sh': wantText('x.sh', HOOK) });
  let enforced = false;
  const d = deps([stale], { ownershipEnforced: () => enforced });
  const r = new HookRefresh(d);
  assert.equal((await r.tick()).length, 1);
  await r.tick(true);
  assert.equal(fs.readFileSync(path.join(stale, HOOK_DIR, 'bench_queue.py'), 'utf8'), OLD);
  assert.equal(d.lines.length, 1);
  assert.match(d.lines[0], /would refresh .*bench_queue\.py.*runner ownership is warn-only here/);
  enforced = true;
  assert.equal((await r.tick(true)).length, 1);
  assert.equal(fs.readFileSync(path.join(stale, HOOK_DIR, 'bench_queue.py'), 'utf8'), src()['bench_queue.py'].text);
  assert.match(d.lines[1], /refreshed from the game repo's origin\/master/);
});

test('w6898: RunnerOwnership.enforcing says whether another instance\'s runner is answered as not owned', () => {
  const rule = { workerRoot: tmpDir('owner'), platform: process.platform, listed: [], mainInstall: true };
  assert.equal(new RunnerOwnership(rule, () => {}).enforcing, false);
  assert.equal(new RunnerOwnership(rule, () => {}, { enforce: true }).enforcing, true);
});
