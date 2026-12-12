import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupRules, DEFAULT_CLEANUP, describeCleanupItems, planCleanup, runCleanup, type CleanupGuard } from './cleanup.ts';
import { judgeWithGit, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import type { ProcPlace } from './procPlaces.ts';

const DAY = 86_400_000;

/**
 * w9081: the daemon's hourly and low passes took the stale Burst player builds and BuildCache folders (sandbox-lib-cache-stale)
 * but never BurstCache/JIT: biscuit's slot1 kept 20.7 GB of 14-28-day-idle Linux `.so` JIT libraries through every pass. The
 * pass now runs idleJitEntries under the same unityIdle rule (no Temp/UnityLockfile, nothing in the caches written for an hour).
 */
function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w9081-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const sandboxes = path.join(root, 'sandboxes');
  fs.mkdirSync(home, { recursive: true });
  const now = Date.now();
  /** A file written `writtenDaysAgo` and last read `readDaysAgo` days back. */
  const file = (p: string, writtenDaysAgo: number, readDaysAgo = writtenDaysAgo, bytes = 1000) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'x'.repeat(bytes));
    fs.utimesSync(p, new Date(now - readDaysAgo * DAY), new Date(now - writtenDaysAgo * DAY));
    return p;
  };
  const ageDirs = (d: string, days: number) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) ageDirs(path.join(d, e.name), days);
    fs.utimesSync(d, new Date(now - days * DAY), new Date(now - days * DAY));
  };
  /** A sandbox whose JIT folder holds Linux `.so` libraries as Burst writes them on biscuit: two idle, one loaded yesterday. */
  const sandbox = (name: string) => {
    const lib = path.join(sandboxes, name, 'Library');
    const jit = path.join(lib, 'BurstCache', 'JIT');
    const s = {
      lib,
      jit,
      idle1: file(path.join(jit, `${'1'.repeat(32)}.so`), 28, 20, 4000),
      idle2: file(path.join(jit, `${'2'.repeat(32)}.so`), 30, 15, 6000),
      used: file(path.join(jit, `${'3'.repeat(32)}.so`), 40, 1), // old, loaded yesterday: in use
      manifest: file(path.join(jit, 'BurstCacheManifest.cm'), 40),
      artifacts: file(path.join(lib, 'Artifacts', 'ab', 'x'), 40),
    };
    ageDirs(lib, 2);
    return s;
  };
  const rules = cleanupRules({ platform: 'linux', home, tmp: path.join(root, 'tmp'), cacheRoots: [sandboxes] }, DEFAULT_CLEANUP);
  const guard: CleanupGuard = { home, keep: [sandboxes], inUse: [] };
  return { root, sandboxes, sandbox, rules, guard, now, file };
}

test('w9081: a low pass removes an idle sandbox\'s Burst JIT .so files nobody loaded for 14 days, as one logged item; the one loaded lately and the manifest stay', async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1');
  assert.ok(w.rules.some((r) => r.id === 'sandbox-lib-jit-idle' && (r.when ?? 'always') === 'always'), 'the rule runs in every pass, hourly and low');

  const items = await planCleanup({ rules: w.rules, guard: w.guard, low: true, now: w.now });
  const jitItems = items.filter((i) => i.rule === 'sandbox-lib-jit-idle');
  assert.equal(jitItems.length, 1, JSON.stringify(items));
  assert.equal(jitItems[0].path, s.jit);
  assert.deepEqual([...(jitItems[0].members ?? [])].sort(), [s.idle1, s.idle2].sort());
  assert.match(jitItems[0].why, /2 Burst JIT libraries .*nobody loaded for 14 days/);

  const run = await runCleanup(items, w.guard);
  const removed = run.removed.find((r) => r.rule === 'sandbox-lib-jit-idle');
  assert.ok(removed, JSON.stringify(run));
  assert.equal(removed.path, s.jit);
  assert.equal(removed.bytes, 10_000, 'the bytes freed are the idle libraries\' own');
  assert.ok(!fs.existsSync(s.idle1) && !fs.existsSync(s.idle2), 'the idle .so files are gone');
  assert.ok(fs.existsSync(s.used) && fs.existsSync(s.manifest) && fs.existsSync(s.artifacts), 'the loaded library, the manifest and the rest of Library stay');

  // What the pass logs (its summary's removedAll, as describeCleanupItems writes it): the JIT folder, the bytes and why.
  const text = describeCleanupItems({ at: new Date(w.now).toISOString(), trigger: 'low', removed: run.removed.length, freedBytes: run.bytes, failed: 0, softFreeGB: 50, belowSoft: false } as never, run.removed);
  assert.match(text, new RegExp(`${s.jit.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\s+.*Burst JIT librar`));

  // The next pass finds nothing more.
  assert.deepEqual((await planCleanup({ rules: w.rules, guard: w.guard, low: true, now: w.now })).filter((i) => i.rule === 'sandbox-lib-jit-idle'), []);
});

test('w9081: the JIT trim keeps a sandbox whose project is open (Temp/UnityLockfile) or whose caches were written within the hour', async (t) => {
  const w = world(t);
  const open = w.sandbox('slot2');
  w.file(path.join(w.sandboxes, 'slot2', 'Temp', 'UnityLockfile'), 0, 0, 0);
  const fresh = w.sandbox('slot3');
  w.file(path.join(fresh.lib, 'BurstCache', 'Linux-x64', 'new.dll'), 0, 0); // a build wrote its caches just now
  fs.utimesSync(path.join(fresh.lib, 'BurstCache', 'Linux-x64'), new Date(), new Date());
  const items = (await planCleanup({ rules: w.rules, guard: w.guard, low: true, now: w.now })).filter((i) => i.rule === 'sandbox-lib-jit-idle');
  assert.deepEqual(items, []);
  assert.ok(fs.existsSync(open.idle1) && fs.existsSync(fresh.idle1));
});

test('w9081: where the volume keeps no access times (nothing read after it was written), the pass takes no JIT library', async (t) => {
  const w = world(t);
  const lib = path.join(w.sandboxes, 'slot4', 'Library');
  const jit = path.join(lib, 'BurstCache', 'JIT');
  w.file(path.join(jit, `${'4'.repeat(32)}.so`), 40, 40);
  w.file(path.join(jit, `${'5'.repeat(32)}.so`), 30, 30);
  for (const d of [jit, path.dirname(jit), lib]) fs.utimesSync(d, new Date(w.now - 2 * DAY), new Date(w.now - 2 * DAY));
  assert.deepEqual((await planCleanup({ rules: w.rules, guard: w.guard, low: true, now: w.now })).filter((i) => i.rule === 'sandbox-lib-jit-idle'), []);
});

test('w9081: a sandbox Library entry is kept only for a process holding the project open, not any command line naming its path', async (t) => {
  const w = world(t);
  const s = w.sandbox('slot1');
  const sb = path.join(w.sandboxes, 'slot1');
  const facts: CleanupFacts = {
    at: new Date(Date.now() + 1000).toISOString(),
    connected: true,
    root: w.root,
    tempRoot: path.join(w.root, 'tmp'),
    sandboxes: [{ id: 'slot1', path: sb }],
    live: [],
    resumable: [],
    owners: {},
    open: [],
    closed: [],
    contextAt: new Date().toISOString(),
  };
  const ctx = (procs: string[], places?: ProcPlace[] | 'unreadable'): SlotContext => ({
    host: 'test',
    alive: () => false,
    procs,
    procList: procs.map((cmd, i) => ({ pid: 100 + i, ppid: 1, cmd })),
    ...(places ? { places: async () => (places === 'unreadable' ? undefined : places) } : {}),
  });
  const at = async (c: SlotContext) => judgeWithGit(s.idle1, facts, Date.now(), c);

  // Benign: biscuit's bench_queue.py run from slot1's checkout by a worker in another sandbox, a git status, a du of the path.
  const benign = [
    `python3 ${sb}/scripts/bench/bench_queue.py timed --what "unity build -batchmode" --minutes 20`,
    `git -C ${sb} status --porcelain`,
    `du -sh ${sb}/Library/BurstCache`,
  ];
  const free = await at(ctx(benign, [{ pid: 100, cwd: path.join(w.root, 'sandboxes', 'agent12') }]));
  assert.equal(free.verdict, 'delete', free.why);
  assert.match(free.why, /a Burst JIT bundle nobody loaded for 20 days/);

  // Holders: the editor, a batchmode build, Burst's compiler for the project, a process working inside the sandbox.
  const holders: [string, SlotContext][] = [
    ['editor', ctx([`/opt/unity/6000.0.40f1/Editor/Unity -projectPath ${sb} -logFile -`])],
    ['batch build', ctx([`"C:\Program Files\Unity\Editor\Unity.exe" -batchmode -quit -projectPath "${sb}" -executeMethod Build.Player`])],
    ['bee', ctx([`${sb}/Library/Bee/artifacts/bee_backend --ipc --defaultArtifactsPath ${sb}/Library/Bee/artifacts`])],
    ['cwd', ctx(['python3 tools/build_player.py --target linux'], [{ pid: 100, cwd: path.join(sb, 'tools') }])],
  ];
  for (const [what, c] of holders) {
    const row = await at(c);
    assert.equal(row.verdict, 'keep', `${what}: ${row.why}`);
    assert.match(row.why, /slot1's project is held open/, what);
  }
  assert.match((await at(holders[3][1])).why, /a process works inside it \(pid 100, working folder .*build_player\.py/);
  // Working folders that could not be read keep it; processes that could not be read keep it (as before).
  assert.equal((await at(ctx(benign, 'unreadable'))).verdict, 'keep');
  assert.equal((await judgeWithGit(s.idle1, facts, Date.now(), { host: 'test', alive: () => false })).verdict, 'keep');
});
