/** w11706: files saved in build folders stay under every rule that takes such a folder, and folders with only tool output go (from w11704's review of w11679). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { savedInBuildFolder } from './savedInBuild.ts';
import { looseFiles } from '../machine/lightFolders.ts';
import { localWorkWhy } from './cleanup.ts';
import { runCleanup } from './cleanup.ts';
import { installLeftoverSettings, planInstallLeftovers } from './installLeftovers.ts';
import { A, MIN, place, there, g, repo, age, type P } from './test/closedTemp.fixtures.ts';
const put = (f: string, s = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';
// Files that git ignores in a clone's build folder, closed worker, no DONE
for (const f of ['target/notes.txt', 'target/results/bench.csv', 'target/out.json', 'target/run.log', 'target/plot.png', 'target/fix.py', 'target/bench.csv', 'build/report.html', 'build/result.json', 'build/clip.mp4', 'dist/a/notes.md', 'builds/run1/result.txt', 'Library/notes.txt', 'obj/x.json', '.vs/notes.md', '.venv/notes.md', 'node_modules/notes.md']) test(`ignored ${f}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  fs.appendFileSync(path.join(w, '.git/info/exclude'), `${f.split('/')[0]}/\n`); put(path.join(w, f)); age(dir); p.pass(60);
  await runCleanup((await p.plan()).items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(w, f)), 'LOST');
});
// L: loose build-named folders, closed worker, no DONE, ordinary closed-session rule
for (const f of ['build/notes.md', 'build/plot.png', 'build/r/bench.csv', 'dist/report.html', 'target/r/bench.csv', 'obj/x.json', 'Library/notes.txt', 'builds/a.txt', 'out/a.txt', 'Temp/a.txt', 'bin/a.txt', 'cache/a.txt', 'logs/a.log', 'coverage/a.json', '.cache/notes.md']) test(`L loose ${f}`, async (t) => {
  const p = place(t); const dir = p.folder(A); put(path.join(dir, f)); age(dir); p.pass(60);
  const pl = await p.plan(); await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(dir, f)), 'LOST');
});
// I: closed worker without DONE whose folder the closed rule keeps for the file; 30 h later the full pass runs
for (const f of ['bench.csv', 'notes.md', 'results/bench.csv']) for (const where of ['clone', 'loose']) test(`I ${where} cargo target/${f}, 30 h idle, closed`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir); const base = where === 'clone' ? w : path.join(dir, 'x');
  if (where === 'clone') fs.appendFileSync(path.join(w, '.git/info/exclude'), 'target/\n');
  put(path.join(dir, 'why-kept.txt')); // the closed rule keeps the folder either way
  put(path.join(base, 'target/CACHEDIR.TAG'), TAG); put(path.join(base, 'target/debug/a.o')); put(path.join(base, 'target', f)); age(dir); p.pass(60);
  const pl = await planInstallLeftovers({ root: path.dirname(p.temp), sandboxes: [], tempRoots: [p.temp], guard: p.i.cleanupGuard(), procs: [], self: [process.pid], closed: p.i.closedSessionDirs(), closedLately: p.i.closedLatelyDirs(), finished: p.i.finishedSessionDirs(), now: Date.now() + 30 * 60 * MIN });
  const r = await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(base, 'target', f)), 'LOST by ' + JSON.stringify(r.removed.map((x) => [path.relative(dir, x.path), x.rule])));
});

// What cargo, ffu's test runner, a web build, Unity and .NET write themselves: folders that hold only this go.
const TOOLS: Record<string, string[]> = {
  target: ['.rustc_info.json', 'CACHEDIR.TAG', 'ffu-test-mem.json', 'ffu-test-times.json', 'debug/a.o', 'debug/out.json', 'release/x.log', 'tmp/t.csv', 'criterion/a/report/index.html', 'doc/x/index.html', 'native/release/ffu-bench', 'native/CACHEDIR.TAG', 'fast/.cargo-lock', 'fast/build/x/output.log', '.ffu-sweep-trash/1/a.txt', 'deploy-base/release/deps/a.json'],
  dist: ['index.html', 'assets/index-abc.js', 'assets/logo.png', 'manifest.json', 'data/items.json', 'robots.txt', 'package.json'],
  build: ['CMakeCache.txt', 'compile_commands.json', 'CMakeFiles/3.28/a.txt', 'lib/pkg/mod.py', 'lib/pkg/README.md', 'game.exe', 'game_Data/app.txt'],
  Library: ['LastSceneManagerSetup.txt', 'EditorInstance.json', 'ShaderCache.db', 'Bee/a.txt', 'PackageCache/x/notes.md'],
  obj: ['project.assets.json', 'a.csproj.nuget.g.props', 'a.csproj.FileListAbsolute.txt', 'Debug/a.AssemblyInfo.cs', 'Debug/a.json'],
  node_modules: ['.package-lock.json', 'a/notes.md', 'a/package.json'],
  '.venv': ['pyvenv.cfg', 'lib/python3/site-packages/a.py'],
  '.pytest_cache': ['README.md', 'CACHEDIR.TAG', 'v/cache/lastfailed'],
};
const fill = (at: string) => { for (const [d, fs_] of Object.entries(TOOLS)) for (const f of fs_) put(path.join(at, d, f), d === 'target' && f.endsWith('CACHEDIR.TAG') ? TAG : 'x'); };
const full = (p: P, dir: string, closed: boolean) => planInstallLeftovers({ root: path.dirname(p.temp), sandboxes: [], tempRoots: [p.temp], guard: closed ? p.i.cleanupGuard() : ({ keep: [], inUse: [], resumable: [dir], home: path.join(p.temp, '..', 'home') } as never), procs: [], self: [process.pid], now: Date.now() + 30 * 60 * MIN, ...(closed ? { closed: p.i.closedSessionDirs(), closedLately: p.i.closedLatelyDirs(), finished: p.i.finishedSessionDirs() } : {}) });

test('control: a clone whose build folders hold only what tools write goes', async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  fs.appendFileSync(path.join(w, '.git/info/exclude'), Object.keys(TOOLS).map((d) => `/${d}/\n`).join('')); fill(w); age(dir); p.pass(60);
  await runCleanup((await p.plan()).items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.equal(there(dir), false);
});
test('control: a loose cargo target, node_modules and venv with only tool output go', async (t) => {
  const p = place(t); const dir = p.folder(A);
  for (const d of ['target', 'node_modules', '.venv', '.pytest_cache']) for (const f of TOOLS[d]!) put(path.join(dir, d, f), f === 'CACHEDIR.TAG' ? TAG : 'x');
  age(dir); p.pass(60);
  await runCleanup((await p.plan()).items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.equal(there(dir), false);
});
for (const where of ['clone', 'loose']) test(`an idle worker's ${where} cargo target goes whole with only tool output, and but for debug/ and release/ stays with a saved file`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir); const base = where === 'clone' ? w : path.join(dir, 'x'); const target = path.join(base, 'target');
  if (where === 'clone') fs.appendFileSync(path.join(w, '.git/info/exclude'), 'target/\n');
  for (const f of TOOLS.target!) put(path.join(target, f), f.endsWith('CACHEDIR.TAG') ? TAG : 'x');
  age(dir);
  assert.deepEqual((await full(p, dir, false)).items.map((i) => [i.path, i.rule]), [[target, 'session-idle-cache']]);
  put(path.join(target, 'results/bench.csv')); age(dir);
  assert.deepEqual((await full(p, dir, false)).items.map((i) => i.path).sort(), ['debug', 'release'].map((n) => path.join(target, n)));
});
test('an idle worker\'s Unity Library and node_modules with a saved file stay', async (t) => {
  const p = place(t); const dir = p.folder(A); const u = path.join(dir, 'proj');
  put(path.join(u, 'ProjectSettings/ProjectVersion.txt')); put(path.join(u, 'package.json')); fill(u); age(dir);
  const at = async () => (await full(p, dir, false)).items.map((i) => path.relative(u, i.path)).sort();
  assert.deepEqual(await at(), ['Library', 'node_modules', 'obj', 'target']);
  put(path.join(u, 'Library/notes.txt')); put(path.join(u, 'node_modules/plan.md')); age(dir);
  assert.deepEqual(await at(), ['obj', 'target']);
});
test('a file saved in an idle target after the plan keeps it', async (t) => {
  const p = place(t); const dir = p.folder(A); const target = path.join(dir, 'x/target');
  put(path.join(target, 'CACHEDIR.TAG'), TAG); put(path.join(target, 'debug/a.o')); age(dir);
  const { items } = await full(p, dir, false);
  assert.deepEqual(items.map((i) => i.path), [target]);
  put(path.join(target, 'results/bench.csv')); age(dir);
  await runCleanup(items, { keep: [], inUse: [], resumable: [dir], home: path.join(p.temp, '..', 'home') } as never, p.i.cleanupBusyNow());
  assert.ok(there(path.join(target, 'results/bench.csv')));
});
test('the check: a web bundle keeps for a note only, a renamed folder is told by its name, a repository inside is not entered', async (t) => {
  const p = place(t); const dir = p.folder(A); const d = path.join(dir, 'dist');
  for (const f of TOOLS.dist!) put(path.join(d, f));
  assert.deepEqual(await savedInBuildFolder(d), []);
  put(path.join(d, 'a/notes.md'));
  assert.deepEqual(await savedInBuildFolder(d), ['a/notes.md']);
  fs.renameSync(d, `${d}.gone`);
  assert.deepEqual([await savedInBuildFolder(`${d}.gone`), await savedInBuildFolder(`${d}.gone`, { name: 'dist' })], [[], ['a/notes.md']]);
  put(path.join(dir, 'build/c/.git/HEAD')); put(path.join(dir, 'build/c/notes.md'));
  assert.deepEqual(await savedInBuildFolder(path.join(dir, 'build')), []);
  assert.deepEqual(await savedInBuildFolder(path.join(dir, 'none')), []);
});
test('a folder that cannot be read is told apart from a file with such a name', async (t) => {
  const p = place(t); const dir = p.folder(A); put(path.join(dir, 'note (unreadable)')); put(path.join(dir, 'shut/a'));
  const real = fs.promises.readdir as (...a: unknown[]) => Promise<never>;
  t.mock.method(fs.promises, 'readdir', (async (...a: unknown[]) => { if (path.basename(String(a[0])) === 'shut') throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return real(...a); }) as never);
  const { loose, ...rest } = await looseFiles(dir, []);
  assert.deepEqual([loose.filter((f) => !f.startsWith('node-')), rest], [['note (unreadable)'], { hidden: [], unread: true, unreadable: ['shut'] }]);
});
for (const where of ['a linked worktree', 'a deinit\'ed submodule']) test(`an operation that stopped half-way in the git folder of ${where} keeps the clone`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  let gd = path.join(w, '.git/worktrees/wt');
  if (where === 'a linked worktree') g(w, 'worktree', 'add', '-q', '--detach', path.join(dir, 'wt'));
  else {
    g(w, 'submodule', '--quiet', 'add', g(w, 'remote', 'get-url', 'origin').trim(), 'sm'); g(w, 'commit', '-qm', 'sm'); g(w, 'push', '-q', 'origin', 'HEAD:main'); g(w, 'submodule', 'deinit', '-q', '-f', 'sm');
    gd = path.join(w, '.git/modules/sm');
  }
  assert.equal(await localWorkWhy(w), undefined);
  put(path.join(gd, 'rebase-merge/autostash'));
  assert.match((await localWorkWhy(w)) ?? '', /an unfinished git operation \(rebase-merge\)/);
});
for (const [rule, low, cap] of [['live-session-cargo-target', true, 8], ['cargo-target-cap', false, 1 / 1024 ** 3]] as const) test(`${rule} takes a running worker's target whole, and only debug/ and release/ beside a saved file`, async (t) => {
  const p = place(t); const dir = p.folder(A); const target = path.join(dir, 'ffu-target');
  for (const f of ['CACHEDIR.TAG', '.rustc_info.json', 'debug/a.o', 'release/a.o', 'ffu-test-mem.json', 'ffu-test-times.json']) put(path.join(target, f), f === 'CACHEDIR.TAG' ? TAG : 'x');
  const plan = () => planInstallLeftovers({ root: path.dirname(p.temp), sandboxes: [], tempRoots: [p.temp], guard: { keep: [], inUse: [dir], home: path.join(p.temp, '..', 'home') } as never, procs: [], self: [process.pid], now: Date.now() + 30 * 60 * MIN, low, heldMinBytes: 0, settings: installLeftoverSettings({ cargoTargetCapGB: cap }) });
  const at = async () => (await plan()).items.filter((i) => i.rule === rule).map((i) => path.relative(target, i.path)).sort();
  age(dir);
  assert.deepEqual(await at(), ['']);
  put(path.join(target, 'results/plot.png')); age(dir);
  assert.deepEqual(await at(), ['debug', 'release']);
  assert.match((await plan()).held?.map((h) => h.why).join('\n') ?? '', /files somebody saved in it \(results\/plot\.png\)/);
});
