/**
 * w11679: the cases an independent review (w11677) tried on the clean-up of closed workers' temp folders (w11194), and those its
 * gaps were closed with. Every delete here is in a folder the test made.
 */
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { Daemon } from '../machine/daemon.ts';
import { ClosedSince } from '../machine/closedSince.ts';
import { SharedRootPeers } from '../machine/sharedRoot.ts';
import { runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { sweepGitBashStray } from './gitBashPath.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { removeTree } from './renameAway.ts';
import type { SessionSweeper } from './sessionSweep.ts';
const MIN = 60_000;
const A = '04aee803';
const B = '9f5a37ab';
const C = 'c0ffee11';
const PROCS: { list: never[] } = { list: [] };
interface Inner {
  ws?: unknown;
  welcomedLink?: unknown;
  welcomed: boolean;
  portalSessions: Set<string>;
  owners?: Record<string, unknown>;
  mayReturn?: Set<string>;
  resumable: Set<string>;
  wakes: Map<string, number>;
  entries: Map<string, unknown>;
  sending: Map<string, Promise<void>>;
  closedSince: ClosedSince;
  doneSince: ClosedSince;
  sweeper: SessionSweeper;
  cleanupSettings: { staleOutput?: object };
  noteClosed(): void;
  tempIds: Set<string>;
  lookTempIds(): Promise<void>;
  sessionClosed(id: string): boolean;
  closedLatelyDirs(): string[];
  closedSessionDirs(): string[];
  finishedSessionDirs(): string[];
  cleanupGuard(): CleanupGuard;
  cleanupBusyNow(): (it: CleanupItem) => Promise<string | undefined>;
  onMessage(m: unknown): void;
  ensureBashTmp(): Promise<void>;
  freshProcs?: () => Promise<{ pid: number; ppid: number; cmd: string }[]>;
}

// What a daemon still wrote as its own test ended.
const roots: string[] = [];
after(() => roots.forEach((r) => removeTree(r)));

/** A real daemon over an open link, told of A and B, both stopped with their requests closed; `pass` moves its closed clock. */
function place(t: TestContext) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ff-wait-'));
  roots.push(root);
  const temp = path.join(root, 'tmp');
  const app = path.join(root, 'daemon');
  for (const d of [temp, app]) fs.mkdirSync(d);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11194-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: temp, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(async () => {
    await d.shutdown();
    removeTree(root);
  });
  const i = d as unknown as Inner;
  i.ws = { readyState: 1, bufferedAmount: 0, send: () => undefined, close: () => undefined, terminate: () => undefined, on: () => undefined, once: () => undefined, removeAllListeners: () => undefined };
  i.welcomedLink = i.ws;
  i.portalSessions = new Set([A, B]);
  i.owners = {};
  i.mayReturn = new Set();
  i.welcomed = true;
  i.ensureBashTmp = async () => undefined;
  i.freshProcs = async () => []; // `ps` is refused in some workers' sandboxes; where programs run from is really read
  i.cleanupSettings = { ...i.cleanupSettings, staleOutput: { ...i.cleanupSettings.staleOutput, mode: 'on' } };
  let now = Date.now();
  i.closedSince = new ClosedSince(() => now);
  i.doneSince = new ClosedSince(() => now);
  const pass = (min: number) => {
    for (let n = 0; n < min; n++) {
      now += MIN;
      i.noteClosed();
    }
  };
  /** With a file that a program makes again, so that nothing but what a test adds keeps it. */
  const folder = (id: string) => {
    const dir = path.join(temp, `ffa-${id}`);
    const cache = path.join(dir, 'node-compile-cache');
    fs.mkdirSync(cache, { recursive: true });
    i.tempIds.add(id); // lookTempIds's, read each half minute
    fs.writeFileSync(path.join(cache, 'a'), 'x');
    age(dir);
    return dir;
  };
  const plan = () => planInstallLeftovers({ root, sandboxes: [], tempRoots: [temp], guard: i.cleanupGuard(), procs: PROCS.list, self: [process.pid], closed: i.closedSessionDirs(), closedLately: i.closedLatelyDirs(), finished: i.finishedSessionDirs(), scope: 'cargo-cap' });
  return { i, folder, pass, plan, temp };
}
const item = (dir: string, more: Partial<CleanupItem> = {}): CleanupItem => ({ path: dir, rule: 'closed-session-temp', why: 'test', ...more });
const there = (p: string) => fs.existsSync(p);
type P = ReturnType<typeof place>;
const go = async (p: P, dir: string, busy = p.i.cleanupBusyNow()) => runCleanup([item(dir)], p.i.cleanupGuard(), busy);
/** The other project's daemon, by its facts file only. */
function peer(p: P) {
  const file = path.join(path.dirname(p.temp), 'peer-facts.json');
  const facts = (o: object = {}) => ({ at: new Date().toISOString(), project: 'legal', pid: process.pid, connected: true, live: [], sessions: [C], folders: [], made: [], resumable: [], owners: {}, ownersAt: new Date().toISOString(), wakes: [], mayReturn: [], known: [C], partKnown: [], context: { at: Date.now(), open: [], closed: [] }, pool: [], ...o });
  const write = (o: object = {}) => fs.writeFileSync(file, JSON.stringify(facts(o)));
  write();
  const peers = new SharedRootPeers(() => [{ file }]);
  (p.i as unknown as { rootPeers: SharedRootPeers }).rootPeers = peers;
  return { file, write, peers };
}

test('P1/P2: other portal worker: kept for every doubtful word of its daemon', async (t) => {
  const p = place(t);
  const q = peer(p);
  const dir = p.folder(C);
  p.pass(60);
  const old = (ms: number) => new Date(Date.now() - ms).toISOString();
  const cases: [string, () => void][] = [
    ['asleep: word 91 s old', () => q.write({ at: old(91_000) })],
    ['dated ahead', () => q.write({ at: old(-60_000) })],
    ['no file', () => fs.rmSync(q.file, { force: true })],
    ['half a file', () => fs.writeFileSync(q.file, '{"at":"20')],
    ['not linked', () => q.write({ connected: false })],
    ['older version: no known', () => q.write({ known: undefined })],
    ['no owners', () => q.write({ owners: undefined })],
    ['no mayReturn', () => q.write({ mayReturn: undefined })],
    ['live', () => q.write({ live: [C] })],
    ['resumable', () => q.write({ resumable: [C] })],
    ['check-in', () => q.write({ wakes: [[C, Date.now() + 1e7]] })],
    ['owned', () => q.write({ owners: { [C]: { sandbox: 'agent1' } } })],
    ['known in part', () => q.write({ known: [], partKnown: [C] })],
  ];
  for (const [name, set] of cases) {
    q.write(); q.peers.reread(); p.pass(60);
    set(); q.peers.reread();
    await go(p, dir);
    assert.ok(there(dir), name);
  }
  q.write(); q.peers.reread(); p.pass(31);
  await go(p, dir);
  assert.equal(there(dir), false, 'control: closed for the other portal too, it goes');
});
test('P1: after a doubtful word the 30 minutes start again', async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C);
  p.pass(60); q.write({ live: [C] }); q.peers.reread(); p.pass(1); q.write(); q.peers.reread(); p.pass(1);
  await go(p, dir);
  assert.ok(there(dir));
});
test('P1: other portal resumed the worker, facts on disk say so, our kept read does not', async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C);
  p.pass(60);
  await q.peers.refresh();
  q.write({ live: [C] });
  await new Promise((r) => setTimeout(r, 1500)); // past the 1 s memo
  await go(p, dir);
  assert.ok(there(dir), 'deleted while the other daemon had written that its worker runs');
});
test('P1: other daemon resumed it but its last word is 80 s old and still counts as fresh', async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C);
  p.pass(60);
  q.write({ at: new Date(Date.now() - 80_000).toISOString() }); q.peers.reread();
  await go(p, dir);
  assert.ok(there(dir), 'deleted on a word 80 s old');
});
test('P2: own portal: link lost, not welcomed, other link, partial answer', async (t) => {
  const p = place(t); const dir = p.folder(A);
  const back = { ...{ ws: p.i.ws, welcomedLink: p.i.welcomedLink } };
  const cases: [string, () => void][] = [
    ['link closing', () => { p.i.ws = { ...(back.ws as object), readyState: 2 }; }],
    ['no link', () => { p.i.ws = undefined; }],
    ['new link, no welcome yet', () => { p.i.ws = { ...(back.ws as object) }; }],
    ['not welcomed', () => { p.i.welcomed = false; }],
    ['no owners', () => { p.i.owners = undefined; }],
    ['no mayReturn (older portal)', () => { p.i.mayReturn = undefined; }],
    ['worker not in its list', () => { p.i.portalSessions = new Set([B]); }],
  ];
  for (const [name, set] of cases) {
    p.i.ws = back.ws; p.i.welcomedLink = back.welcomedLink; p.i.welcomed = true; p.i.owners = {}; p.i.mayReturn = new Set(); p.i.portalSessions = new Set([A, B]);
    p.pass(60); set();
    await go(p, dir);
    assert.ok(there(dir), name);
  }
});
for (const when of ['before', 'after']) test(`P3: own worker: message on its way or resumed, seen ${when} the rename`, async (t) => {
  const p = place(t); const dir = p.folder(A); p.pass(60);
  const real = p.i.cleanupBusyNow();
  for (const set of [() => p.i.sending.set(A, Promise.resolve()), () => { p.i.mayReturn = new Set([A]); }, () => { p.i.owners = { [A]: {} }; }]) {
    p.i.sending.clear(); p.i.mayReturn = new Set(); p.i.owners = {}; p.pass(60);
    await go(p, dir, async (it) => { if (!!it.movedTo === (when === 'after')) set(); return real(it); });
    assert.ok(there(path.join(dir, 'node-compile-cache', 'a')));
  }
  p.i.sending.clear();
});
test('P3: a program with its working folder and an open file in the folder, started after the plan', async (t) => {
  const p = place(t); const dir = p.folder(A); p.pass(60);
  const items = (await p.plan()).items;
  assert.equal(items.length, 1);
  const c = spawn('sh', ['-c', 'exec 3>>out.log; echo begun >&3; exec sleep 30'], { cwd: dir, stdio: 'ignore' });
  t.after(() => c.kill());
  await new Promise((r) => setTimeout(r, 500));
  await runCleanup(items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(dir), 'deleted under a running program');
});
test('P3: a file written after the plan', async (t) => {
  const p = place(t); const dir = p.folder(A); p.pass(60);
  const items = (await p.plan()).items;
  fs.writeFileSync(path.join(dir, 'new-work.md'), 'written now');
  await runCleanup(items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(dir, 'new-work.md')), 'deleted though written seconds ago');
});
test('P3: an unpushed commit made after the plan', async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir); age(dir); p.pass(60);
  const items = (await p.plan()).items;
  assert.ok(items.length, 'planned');
  fs.writeFileSync(path.join(w, 'late.txt'), 'x'); g(w, 'add', '.'); g(w, 'commit', '-qm', 'late');
  await runCleanup(items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(w, 'late.txt')), 'the commit went');
});
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'w', GIT_AUTHOR_EMAIL: 'w@w.invalid', GIT_COMMITTER_NAME: 'w', GIT_COMMITTER_EMAIL: 'w@w.invalid' };
const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...a], { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function repo(p: P, dir: string, ...clone: string[]) {
  const root = path.dirname(p.temp);
  const origin = path.join(root, 'origin.git');
  if (!there(origin)) {
    g(root, 'init', '-q', '--bare', origin); g(origin, 'config', 'uploadpack.allowFilter', 'true');
    const s = path.join(root, 'seed'); g(root, 'clone', '-q', origin, s);
    for (const n of ['1', '2', '3']) { fs.writeFileSync(path.join(s, 'f'), n); fs.writeFileSync(path.join(s, '.gitignore'), 'secret/\n'); g(s, 'add', '.'); g(s, 'commit', '-qm', n); }
    g(s, 'push', '-q', 'origin', 'HEAD:main');
  }
  const w = path.join(dir, 'clone');
  g(dir, 'clone', '-q', ...clone, `file://${origin}`, w);
  return w;
}
function age(d: string) {
  const when = new Date(Date.now() - 600 * MIN);
  for (const e of fs.readdirSync(d, { withFileTypes: true })) { const x = path.join(d, e.name); if (e.isDirectory()) age(x); else if (!e.isSymbolicLink()) fs.utimesSync(x, when, when); }
  fs.utimesSync(d, when, when);
}
const commit = (w: string) => { fs.writeFileSync(path.join(w, 'n'), 'n'); g(w, 'add', 'n'); g(w, 'commit', '-qm', 'mine'); };
const WORK: [string, string[], (w: string) => string][] = [
  ['unpushed commit', [], (w) => { commit(w); return 'clone/n'; }],
  ['unpushed, shallow clone', ['--depth', '1'], (w) => { commit(w); return 'clone/n'; }],
  ['unpushed, partial clone', ['--filter=blob:none'], (w) => { commit(w); return 'clone/n'; }],
  ['uncommitted, partial clone', ['--filter=blob:none'], (w) => { fs.writeFileSync(path.join(w, 'f'), 'edit'); return 'clone/f'; }],
  ['stash', [], (w) => { fs.writeFileSync(path.join(w, 'f'), 'edit'); g(w, 'stash', '-q'); return 'clone/.git/refs/stash'; }],
  ['stash, shallow clone', ['--depth', '1'], (w) => { fs.writeFileSync(path.join(w, 'f'), 'edit'); g(w, 'stash', '-q'); return 'clone/.git/refs/stash'; }],
  ['uncommitted edit', [], (w) => { fs.writeFileSync(path.join(w, 'f'), 'edit'); return 'clone/f'; }],
  ['untracked file', [], (w) => { fs.writeFileSync(path.join(w, 'new.cs'), 'x'); return 'clone/new.cs'; }],
  ['commit on a detached HEAD', [], (w) => { g(w, 'checkout', '-q', '--detach'); commit(w); return 'clone/n'; }],
  ['ignored file', [], (w) => { fs.mkdirSync(path.join(w, 'secret')); fs.writeFileSync(path.join(w, 'secret', 'result.csv'), 'x'); return 'clone/secret/result.csv'; }],
  ['loose file outside a repo', [], (w) => { fs.writeFileSync(path.join(w, '..', 'notes.txt'), 'x'); return 'notes.txt'; }],
];
for (const [name, args, make] of WORK) test(`P4: ${name}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir, ...args);
  const file = make(w); age(dir); p.pass(60);
  const pl = await p.plan();
  await runCleanup(pl.items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(path.join(dir, file)), `gone unsaved: ${name}`);
});
test('P5: a restarted daemon waits again, and does not run before its portal answers', async (t) => {
  const p = place(t); const dir = p.folder(A); p.pass(60);
  assert.equal((await p.plan()).items.length, 1);
  const items = (await p.plan()).items;
  p.i.closedSince = new ClosedSince(() => Date.now()); p.i.doneSince = new ClosedSince(() => Date.now()); // as a new process has them
  await runCleanup(items, p.i.cleanupGuard(), p.i.cleanupBusyNow());
  assert.ok(there(dir));
});
test('the stray Git Bash folder with an unpushed commit', async (t) => {
  const p = place(t); const stray = path.join(path.dirname(p.temp), 'v', 'tmp'); const dir = path.join(stray, `ffa-${A}`); fs.mkdirSync(dir, { recursive: true });
  const w = repo(p, dir); commit(w); age(dir);
  await sweepGitBashStray(stray, path.join(path.dirname(p.temp), 'v'), () => true, false, undefined, async () => undefined);
  assert.ok(there(path.join(w, 'n')), 'an unpushed commit went');
});
for (const file of ['notes.txt', 'clone/secret/result.csv', 'clone/n']) test(`P6: a removed worker's folder (removeSessionTemp), closed 0 min: ${file}`, async (t) => {
  const p = place(t); const dir = p.folder(A); const w = file === 'notes.txt' ? '' : repo(p, dir);
  if (!w) fs.writeFileSync(path.join(dir, file), 'x');
  if (file.includes('secret')) { fs.mkdirSync(path.join(w, 'secret')); fs.writeFileSync(path.join(w, 'secret', 'result.csv'), 'x'); }
  if (file === 'clone/n') commit(w);
  if (file.includes('secret')) (p.i as unknown as { tempGit: unknown }).tempGit = undefined;
  await (p.i as unknown as { removeSessionTemp(id: string, t: string, e: boolean, by: string): Promise<void> }).removeSessionTemp(A, dir, false, 'test');
  assert.ok(there(path.join(dir, file)), `gone: ${file}`);
});

const posix = { skip: process.platform === 'win32' ? 'folder modes do not stop a rename there' : false };
/** Asks as the daemon does, after `then` once the folder has its renamed copy's name. */
const afterRename = (p: P, then: (moved: string) => void) => {
  const real = p.i.cleanupBusyNow();
  return async (it: CleanupItem) => { if (it.movedTo) then(it.movedTo); return real(it); };
};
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
  assert.deepEqual(r.failed, []);
  assert.deepEqual(fs.readdirSync(p.temp), []);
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
const removal = (p: P) => p.i as unknown as { removeSessionTemp(id: string, temp: string, erase: boolean, by: string): Promise<void>; folderUser(at: string): Promise<string | undefined>; removalRetryMs: number };
test("w11679: a removed worker's folder stays for a program in it, though it holds nothing", async (t) => {
  const p = place(t); const dir = p.folder(A);
  removal(p).folderUser = async () => 'process 7 runs in it';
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
  await removal(p).removeSessionTemp(A, dir, false, 'test');
  assert.deepEqual(fs.readdirSync(p.temp), []);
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
