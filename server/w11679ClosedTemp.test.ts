/** w11679: what keeps a closed worker's temp folder, and the last look at it before and after its rename. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { runCleanup } from './cleanup.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { MIN, A, B, C, place, item, there, type P, go, peer, g, repo, age, lately, posix, afterRename, removal, commit } from './test/closedTemp.fixtures.ts';

const LATE: [string, RegExp, (p: P, moved: string, dir: string) => void][] = [
  ['a program that names it', /a program works in it/, (p, _, dir) => { p.i.freshProcs = async () => [{ pid: 7, ppid: 1, cmd: `node ${path.join(dir, 'run.js')}` }]; }],
  ['a file just written', /written lately/, (_, moved) => fs.writeFileSync(path.join(moved, 'node-compile-cache', 'b'), 'x')],
  ['an unpushed commit', /written lately/, (_, moved) => { commit(path.join(moved, 'clone')); age(moved); }],
  ['a file in no repository', /written lately/, (_, moved) => { fs.writeFileSync(path.join(moved, 'late.md'), 'x'); age(moved); }],
  ['a file git ignores', /written lately/, (_, moved) => { fs.mkdirSync(path.join(moved, 'clone', 'secret')); fs.writeFileSync(path.join(moved, 'clone', 'secret', 'r.csv'), 'x'); age(moved); }],
];
for (const [name, why, make] of LATE) test(`w11679: seen only once the folder is renamed, it gets its name back: ${name}`, async (t) => {
  const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
  const r = await go(p, dir, afterRename(p, (moved) => make(p, moved, dir)));
  assert.match(r.failed[0]?.why ?? '', why);
  assert.ok(there(path.join(dir, 'clone', 'f')));
  assert.deepEqual(fs.readdirSync(p.temp), [path.basename(dir)]);
});
test('w11679: the same folder with nothing new goes', async (t) => {
  const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
  assert.equal((await go(p, dir)).removed.length, 1);
  assert.deepEqual(fs.readdirSync(p.temp), []);
});
/** Clones that git finds by a path: under another name of the folder such a one reads as damaged. */
const LINKED: [string, (dir: string, origin: string) => void][] = [
  ['a worktree', (dir) => g(path.join(dir, 'clone'), 'worktree', 'add', '-q', '--detach', path.join(dir, 'tree'))],
  ['a clone with --reference', (dir, origin) => g(dir, 'clone', '-q', '--reference', path.join(dir, 'clone'), origin, 'second')],
  ['a clone with --shared', (dir, origin) => { g(dir, 'clone', '-q', '--shared', 'clone', 'second'); g(path.join(dir, 'second'), 'remote', 'set-url', 'origin', origin); }],
  ['a local clone', (dir) => g(dir, 'clone', '-q', 'clone', 'second')],
];
for (const [name, make] of LINKED) test(`w11679: a folder with ${name} of a clone in it goes in one pass`, async (t) => {
  const p = place(t); const dir = p.folder(A); repo(p, dir); make(dir, path.join(path.dirname(p.temp), 'origin.git')); age(dir); p.pass(60);
  const r = await go(p, dir);
  assert.deepEqual([r.failed, there(dir) ? lately(dir) : []], [[], []]);
  assert.deepEqual(fs.readdirSync(p.temp), []);
});
test('w11720: a folder\'s times are set back again when something in it is still written', (t) => {
  const p = place(t); const dir = p.folder(A); const lock = path.join(dir, 'x.lock'); fs.writeFileSync(lock, '');
  const late = new Worker(`const { workerData: f } = require('node:worker_threads'); setTimeout(() => require('node:fs').rmSync(f), 150);`, { eval: true, workerData: lock });
  t.after(() => late.terminate());
  while (there(lock)) age(dir, 400);
  assert.deepEqual(lately(dir), []);
});
const HIDDEN: [string, (w: string) => string][] = [
  ...['target/bench.csv', 'build/.env', 'dist/notes.md'].map((f): [string, (w: string) => string] => [`${f} in an ignored build folder`, (w) => {
    fs.appendFileSync(path.join(w, '.git', 'info', 'exclude'), 'target/\nbuild/\ndist/\n');
    fs.mkdirSync(path.dirname(path.join(w, f))); fs.writeFileSync(path.join(w, f), 'x');
    return f;
  }]),
  ...['--assume-unchanged', '--skip-worktree'].map((flag): [string, (w: string) => string] => [`an edit git was told not to see (${flag})`, (w) => {
    g(w, 'update-index', flag, 'f'); fs.writeFileSync(path.join(w, 'f'), 'mine');
    return 'f';
  }]),
];
for (const [name, make] of HIDDEN) test(`w11679: a closed worker's clone stays for ${name}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const file = make(repo(p, dir)); age(dir); p.pass(60);
  assert.deepEqual((await p.plan()).items, []);
  const r = await go(p, dir);
  assert.ok((r.failed[0]?.why ?? '').includes(file), JSON.stringify(r.failed));
  assert.ok(there(path.join(dir, 'clone', file)));
});
test('w11679: a clone with a build folder that holds only what a build makes goes', async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  fs.appendFileSync(path.join(w, '.git', 'info', 'exclude'), 'target/\n');
  fs.mkdirSync(path.join(w, 'target', 'debug'), { recursive: true }); fs.writeFileSync(path.join(w, 'target', 'debug', 'x.o'), 'x'); age(dir); p.pass(60);
  assert.equal((await go(p, dir)).removed.length, 1);
});
test("w11679: the other daemon resumes the worker while the last look goes through its files", async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C); p.pass(60);
  const r = await go(p, dir, afterRename(p, () => { p.i.freshProcs = async () => { q.write({ live: [C] }); return []; }; }));
  assert.ok(there(dir), JSON.stringify(r));
});
test("w11679: a removed worker's folder stays for a program in it, though it holds nothing", async (t) => {
  const p = place(t); const dir = p.folder(A);
  removal(p).folderUser = async () => 'process 7 runs in it';
  removal(p).removalUserMs = 10;
  await removal(p).removeSessionTemp(A, dir, false, 'test');
  assert.ok(there(dir));
});
test("w11679: a removed worker's folder gets its name back for a file seen once it is renamed, and goes without one", async (t) => {
  const p = place(t); const dir = p.folder(A);
  removal(p).folderUser = async (at) => { if (at !== dir) fs.writeFileSync(path.join(at, 'late.md'), 'x'); return undefined; };
  await removal(p).removeSessionTemp(A, dir, false, 'test');
  assert.deepEqual([fs.readdirSync(p.temp), there(path.join(dir, 'late.md'))], [[path.basename(dir)], true]);
  fs.rmSync(path.join(dir, 'late.md'));
  removal(p).folderUser = async () => undefined;
  // Why it was kept, for a run where it does not go: Windows CI, 2026-12-27, once (w11712).
  const kept: string[] = []; const log = (p.i as unknown as { deleteLog: { kept(f: { why: string }): void } }).deleteLog;
  log.kept = (f) => { kept.push(f.why); };
  await new Promise((r) => setTimeout(r, 200)); // the test's own delete of late.md is not to read as a change during the look
  await removal(p).removeSessionTemp(A, dir, false, 'test');
  assert.deepEqual([fs.readdirSync(p.temp), kept], [[], []]);
});
for (const how of [[], ['--depth=1']]) test(`w11679: a removed worker's clean ${how[0] ?? 'whole'} clone goes, though the look fetches a main that moved on`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir, ...how);
  const seed = path.join(path.dirname(p.temp), 'seed');
  fs.writeFileSync(path.join(seed, 'g'), '4'); g(seed, 'add', '.'); g(seed, 'commit', '-qm', '4'); g(seed, 'push', '-q', 'origin', 'HEAD:main');
  age(dir);
  let fetched = 0;
  (p.i as unknown as { tempGit: unknown }).tempGit = async (cwd: string, args: string[], env?: Record<string, string>) => {
    if (args.join(' ') === 'remote get-url origin') return { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' };
    if (args.includes('fetch')) fetched++;
    const allow = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always' };
    return new Promise((ok) => execFile('git', ['-C', cwd, ...args], { env: { ...process.env, ...allow, ...env }, encoding: 'utf8' }, (e, stdout, stderr) => ok({ code: e ? Number(e.code) || 1 : 0, stdout, stderr })));
  };
  const says: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => says.push(a.join(' ')));
  await removal(p).removeSessionTemp(A, dir, false, 'test');
  assert.deepEqual([fetched > 0, there(dir)], [true, false], says.join('\n'));
});
test('w11679: a worker that came up is no longer starting, and its folder goes once it is closed', async (t) => {
  const p = place(t); const dir = p.folder(A);
  const i = p.i as unknown as { noteComingUp(id: string): void; out(m: object): void; entries: Map<string, unknown> };
  i.noteComingUp(A); p.pass(60);
  assert.ok(!(await go(p, dir)).removed.length, 'starting');
  i.entries.set(A, { s: { live: false, info: { id: A } } });
  i.out({ type: 'session', info: { id: A }, live: false });
  assert.ok(!(await go(p, dir)).removed.length, 'not up yet');
  i.entries.set(A, { s: { live: true, info: { id: A } } });
  i.out({ type: 'session', info: { id: A }, live: true });
  i.entries.delete(A);
  assert.equal((await go(p, dir)).removed.length, 1);
});
test('w11679: a file git was told to see no change in keeps the clone only once it is edited', async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  g(w, 'update-index', '--assume-unchanged', 'f'); age(dir); p.pass(60);
  assert.equal((await go(p, dir)).removed.length, 1);
});
test("w11679: a removed worker's folder waits for the word of another daemon that restarts", async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(A);
  removal(p).removalRetryMs = 50;
  fs.rmSync(q.file);
  await removal(p).removeSessionTemp(A, dir, false, 'test');
  assert.ok(there(dir), 'no word at all');
  setTimeout(() => q.write(), 60);
  await removal(p).removeSessionTemp(A, dir, false, 'test');
  assert.ok(!there(dir));
});
test('w11679: one that could not be put back is put back by a later pass, never taken for a leftover', posix, async (t) => {
  const p = place(t); const dir = p.folder(A); p.pass(60);
  const busy = afterRename(p, (moved) => { fs.writeFileSync(path.join(moved, 'late.md'), 'x'); fs.chmodSync(p.temp, 0o555); });
  await go(p, dir, busy).finally(() => fs.chmodSync(p.temp, 0o755));
  const [left] = fs.readdirSync(p.temp);
  assert.match(left!, /\.ffclean-\d+$/);
  await runCleanup([item(path.join(p.temp, left!), { rule: 'leftover' })], p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.deepEqual(fs.readdirSync(dir).sort(), ['late.md', 'node-compile-cache']);
});
test('w11679: the other daemon resumes the worker while its folder is looked through', async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C); p.pass(60);
  p.i.freshProcs = async () => { q.write({ live: [C] }); return []; };
  await go(p, dir);
  assert.ok(there(dir));
});
test('w11679: a closed worker that said no DONE keeps loose and ignored files whole, with why', async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  fs.mkdirSync(path.join(w, 'secret')); fs.writeFileSync(path.join(w, 'secret', 'r.csv'), 'x'); age(dir); p.pass(60);
  const pl = await p.plan();
  assert.deepEqual(pl.items, []);
  assert.match(JSON.stringify(pl.closedKept), /secret/);
});
test("w11679: the sweep of stopped workers takes a cache and leaves loose and ignored files", async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  fs.mkdirSync(path.join(w, 'secret')); fs.writeFileSync(path.join(w, 'secret', 'r.csv'), 'x'); fs.writeFileSync(path.join(dir, 'notes.txt'), 'x'); age(dir); p.pass(60);
  const d = (p.i.sweeper as unknown as { d: { now?: () => number; sessions: () => object[]; procs: () => Promise<never[]>; ready: () => boolean } }).d;
  let now = Date.now();
  Object.assign(d, { now: () => now, sessions: () => [{ id: A, live: false }], procs: async () => [], ready: () => true });
  await p.i.sweeper.tick();
  now += 60 * MIN;
  await p.i.sweeper.tick();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['clone', 'notes.txt'], 'step 1');
  now += 7 * 60 * MIN;
  await p.i.sweeper.tick();
  assert.ok(there(path.join(w, 'secret', 'r.csv')) && there(path.join(dir, 'notes.txt')), 'step 2');
});
test('w11679: the bulk of a finished worker that said no DONE leaves loose and ignored files; one that did loses them', async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
  fs.mkdirSync(path.join(w, 'secret')); fs.writeFileSync(path.join(w, 'secret', 'r.dat'), 'x'); fs.writeFileSync(path.join(dir, 'notes.txt'), 'x'); age(dir);
  const bulk = async (told: string[]) => (await planInstallLeftovers({ root: path.dirname(p.temp), sandboxes: [], tempRoots: [p.temp], guard: { ...p.i.cleanupGuard(), resumable: [dir] }, procs: [], self: [process.pid], now: Date.now() + 30 * 60 * MIN, finished: [dir], finishedTold: told })).items.map((x) => path.relative(dir, x.path)).filter((x) => !x.startsWith('..')).sort();
  assert.deepEqual((await bulk([])).filter((x) => x === 'clone' || x === 'notes.txt'), []);
  assert.ok((await bulk([dir])).includes('clone'));
});
test('w11679: a worker a message or a start is coming for is live in the facts at once', (t) => {
  const p = place(t);
  const i = p.i as unknown as { cfg: { parentAdmission?: string; sharedRoot?: boolean; appDir: string }; noteComingUp(id: string): void; writeSharedRootFacts(): void };
  Object.assign(i.cfg, { parentAdmission: 'x', sharedRoot: true });
  const live = () => (JSON.parse(fs.readFileSync(path.join(path.dirname(p.temp), 'daemon', 'shared-root-facts.json'), 'utf8')) as { live: string[] }).live;
  i.noteComingUp(A);
  assert.deepEqual(live(), [A]);
  p.i.sending.set(B, Promise.resolve());
  i.writeSharedRootFacts();
  assert.deepEqual(live().sort(), [A, B].sort());
  p.i.sending.clear();
  i.writeSharedRootFacts();
  assert.deepEqual(live(), [A]);
  p.i.onMessage({ type: 'send', sessionId: B, text: 'x', from: 'test', info: { id: B }, spec: { cwd: path.join(p.temp, `ffa-${B}`), env: {} }, attachments: [{ id: 'att_zzzzzzzzzzzz', name: 'a', size: 1, sha256: '0'.repeat(64) }] });
  assert.ok(live().includes(B), 'a message that waits for its files');
});
