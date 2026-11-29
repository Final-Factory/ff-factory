import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import { HOOK_DIR, HookRefresh, REFRESH_EVERY_MS, hookRefreshMode, readText, wantText, writeTextAtomic, type HookRefreshDeps } from '../machine/hookRefresh.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w6847: biscuit's ffu-biscuit-2 ran a hook copy of bench_queue.py from 2026-11-06 that reads <root>/tmp/bench.lock, so it
 * parked no job under exclusive ticket t00000241 (w6839); BEAST's two copies from 11-08 likewise (w6841, w6849). These
 * tests give the refresh real runner folders in a temp dir; no real runner or game repo is touched.
 */

const OLD = 'lock = os.path.join(root, "tmp", "bench.lock")\n';
const NEW = 'queue = os.path.join(root, "daemon", "bench.queue")\n';
const HOOK = '#!/usr/bin/env bash\r\n"$py" -I "$here/bench_queue.py" ci-park\r\n';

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
    source: async () => ({ 'bench_queue.py': NEW, 'ci_runner_hook.sh': HOOK }),
    census: async (): Promise<RunnerCensus> => ({ listeners: roots.map((root, i) => ({ pid: 100 + i, root, busy: false })), workers: [], leftovers: [] }),
    opsRunner: (root: string) => fs.existsSync(path.join(root, 'ff-ops-runner')),
    owns: () => true,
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
  const stale = runner(base, 'ffu-biscuit-2', { 'bench_queue.py': OLD, 'ci_runner_hook.sh': '#!/usr/bin/env bash\nold\n', 'worker-root': '/home/x/ffw\n' });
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
    source: async () => (sources++, { 'bench_queue.py': NEW, 'ci_runner_hook.sh': HOOK }),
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

test('hookRefreshMode: enforce by default on a real daemon, off in tests, warn and off as configured', () => {
  assert.equal(hookRefreshMode(false, 'enforce'), 'off');
  assert.equal(hookRefreshMode(true), 'enforce');
  assert.equal(hookRefreshMode(true, 'warn'), 'warn');
  assert.equal(hookRefreshMode(true, 'off'), 'off');
  assert.equal(hookRefreshMode(true, 'nonsense'), 'enforce');
});
