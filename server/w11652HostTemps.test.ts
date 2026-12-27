/**
 * w11652: the portal host's own clean-up asks whether a worker is closed, and for 30 minutes, before its folder in the system temp
 * folder goes: in its pass, and when the portal removes the session.
 */
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionInfo, WorkItem } from '../shared/types.ts';
import { cleanupRules, DEFAULT_CLEANUP, planCleanup, runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { Auth } from './auth.ts';
import type { Config } from './config.ts';
import { HostWorkerTemps } from './hostWorkerTemps.ts';
import { MachineManager } from './machines.ts';
import type { ProcPlace } from './procPlaces.ts';
import { removeTree } from './renameAway.ts';
import { SessionManager, type SessionHandle } from './sessions.ts';
import { cleanupPass } from './staleOutput.ts';
import { bus, Store } from './store.ts';

const MIN = 60_000;
const A = '04aee803';
const B = '9f5a37ab';
const CACHE = path.join('node-compile-cache', 'a');
const iso = (min: number) => new Date(Date.now() + min * MIN).toISOString();

const made: string[] = [];
after(() => made.forEach((r) => removeTree(r)));
const tmp = (name: string) => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), name));
  made.push(d);
  return d;
};

/** An ffa-<id> folder last written in `min` minutes ago, with only what a program makes again, so that nothing but what a test adds keeps it. */
function folderIn(temp: string, id: string, min = 600): string {
  const dir = path.join(temp, `ffa-${id}`);
  fs.mkdirSync(path.dirname(path.join(dir, CACHE)), { recursive: true });
  fs.writeFileSync(path.join(dir, CACHE), 'x');
  age(dir, min);
  return dir;
}
function age(dir: string, min = 600) {
  const when = new Date(Date.now() - min * MIN);
  for (const f of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) fs.utimesSync(path.join(dir, f), when, when);
  fs.utimesSync(dir, when, when);
}

const worker = (id: string, more: Partial<SessionInfo> = {}) => ({ id, kind: 'worker', title: 'w', status: 'stopped', permissionMode: 'default', createdAt: iso(-900), lastActivityAt: iso(-600), turns: 1, costUsd: 0, pendingPermissions: [], ...more }) as unknown as SessionInfo;
const request = (status: string, more: Partial<WorkItem> = {}) => ({ id: 'w9001', title: 'x', status, sessionIds: [A], requesters: [], requestedBy: { userId: 'l', displayName: 'L' }, createdAt: '', updatedAt: '', log: [], ...more }) as unknown as WorkItem;

/** The portal's own records and clean-up over a temp folder of the test; A and B are stopped workers no request waits for. */
function place(t: TestContext) {
  const root = tmp('ff-hosttemps-');
  const temp = path.join(root, 'temp');
  const temp2 = path.join(root, 'temp2');
  const data = path.join(root, 'data');
  const logs: string[] = [];
  for (const d of [temp, temp2, data]) fs.mkdirSync(d);
  const cfg = { dataDir: data, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(data);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  t.after(async () => {
    sessions.stopAll();
    store.flush();
    await store.saved();
  });
  for (const id of [A, B]) store.putSession(worker(id));
  const programs = { procs: [] as { cmd: string }[], places: [] as ProcPlace[] | undefined };
  let now = Date.now();
  const start = () => new HostWorkerTemps({ roots: [temp, temp2], file: path.join(data, 'removed-worker-temps.json'), notClosed: (ids, removed) => machines.notClosed(ids, removed), saidDone: (id, removed) => machines.saidDone(id, removed), procs: async () => programs.procs, places: async () => programs.places, log: (l) => void logs.push(l), now: () => now });
  let temps: HostWorkerTemps;
  const guard = (): CleanupGuard => ({ keep: [], inUse: temps.waitingDirs(), home: root });
  temps = start();
  return {
    store,
    sessions,
    machines,
    temp,
    temp2,
    data,
    logs,
    programs,
    guard,
    temps: () => temps,
    restart: () => void (temps = start()),
    folder: (id: string, min?: number) => folderIn(temp, id, min),
    /** `min` minutes of looks. */
    pass: async (min: number) => {
      for (let i = 0; i < min; i++) {
        now += MIN;
        await temps.look();
      }
    },
    /** The host's pass as server/index.ts runs it, over this temp folder only. */
    clean: async () => {
      await temps.look();
      const g = guard();
      const rules = cleanupRules({ platform: 'linux', home: path.join(root, 'none'), tmp: temp }, DEFAULT_CLEANUP).filter((r) => r.dir === temp);
      return cleanupPass({ opts: { stale: false, dryRun: false }, guard: g, mode: 'off', regular: () => planCleanup({ rules, guard: g, low: false }), stale: async () => ({ items: [], listed: [] }), busyNow: temps.busyNow });
    },
  };
}
type Place = ReturnType<typeof place>;
const item = (dir: string, rule = 'agent-temp'): CleanupItem => ({ path: dir, rule, why: 'test' });

test('w11652: a folder quiet for hours waits 30 minutes from when its worker was first seen closed, then a pass takes it', async (t) => {
  const p = place(t);
  const dir = p.folder(A);
  assert.deepEqual((await p.clean()).removed, []);
  await p.pass(29);
  assert.deepEqual((await p.clean()).removed, []);
  await p.pass(2);
  assert.deepEqual((await p.clean()).removed.map((x) => x.path), [dir]);
  assert.equal(fs.existsSync(dir), false);
});

const waits: [string, (p: Place) => void, RegExp][] = [
  ['an open request', (p) => p.store.putWork(request('blocked')), /request that is not closed/],
  ['a stalled request it was moved off', (p) => p.store.putWork(request('stalled', { sessionIds: [], movedOff: { [A]: iso(-60) } })), /request that is not closed/],
  ['a check-in', (p) => p.store.putSession(worker(A, { wakeAt: iso(60) })), /check-in/],
  ['a check-in a block holds', (p) => p.store.putWork(request('blocked', { sessionIds: ['0a0a0a0a'], heldCheckIns: [{ session: A, at: iso(60), note: 'x' }] } as unknown as Partial<WorkItem>)), /check-in/],
  ['a queued message', (p) => void (p.sessions.queuedSessionIds = () => new Set([A])), /message waits/],
  ['a message parked on its pool', (p) => void (p.sessions.parked = () => [{ id: A }] as unknown as ReturnType<SessionManager['parked']>), /message waits/],
  ['running', (p) => void p.sessions.sessions.set(A, { info: worker(A), live: true, stop: () => undefined } as unknown as SessionHandle), /it runs/],
  ['a turn its dropped daemon cut off', (p) => void (p.machines as unknown as { cutOff: Map<string, unknown> }).cutOff.set('mx', { sessions: [A] }), /started again/],
  ['a cut-off turn', (p) => p.store.putSession(worker(A, { turnOpenSince: iso(-90), status: 'interrupted' as SessionInfo['status'] })), /started again/],
  ['a build that paused it', (p) => void (p.machines.buildPaused = (ids) => ids.filter((x) => x === A)), /started again/],
  ['being a standing agent', (p) => p.store.putSession(worker(A, { kind: 'standing' })), /started again/],
  ['requests in another portal', (p) => void (p.store.split = (s) => s.id === A), /another portal/],
  ['this portal not knowing it', (p) => void p.store.sessions.delete(A), /not known/],
];
for (const [what, on, why] of waits) {
  test(`w11652: ${what} keeps a worker's folder from a pass`, async (t) => {
    const p = place(t);
    const dir = p.folder(A);
    const other = p.folder(B);
    on(p);
    await p.pass(31);
    assert.match((await p.temps().busyNow(item(dir))) ?? '', why);
    assert.deepEqual((await p.clean()).removed.map((x) => x.path), [other]);
    assert.equal(fs.existsSync(dir), true);
  });

  for (const when of [1, 2, 3]) {
    test(`w11652: ${what}, come up during a pass (at question ${when}), keeps the folder under its name`, async (t) => {
      const p = place(t);
      const dir = p.folder(A);
      const other = p.folder(B);
      await p.pass(31);
      let asked = 0;
      // 1: before the size walk, 2: after it, 3: once it is renamed.
      const r = await runCleanup([item(dir), item(other, 'temp-old')], p.guard(), async (it) => {
        if (it.path === dir && ++asked === when) on(p);
        return p.temps().busyNow(it);
      });
      assert.equal(asked, when);
      assert.equal(fs.readFileSync(path.join(dir, CACHE), 'utf8'), 'x');
      assert.deepEqual(r.removed.map((x) => x.path), [other]);
    });
  }
}

test('w11652: a request that opens and closes starts the 30 minutes again', async (t) => {
  const p = place(t);
  const dir = p.folder(A);
  await p.pass(31);
  const w = request('active');
  p.store.putWork(w);
  await p.pass(1);
  w.status = 'done';
  p.store.putWork(w);
  await p.pass(29);
  assert.match((await p.temps().busyNow(item(dir))) ?? '', /less than 30 min/);
  await p.pass(2);
  assert.equal(await p.temps().busyNow(item(dir)), undefined);
});

/** As sessions.remove: gone from the store, whose event the clean-up hears. */
function remove(p: Place, id: string) {
  const on = p.temps().heard;
  bus.on('event', on);
  p.store.removeSession(id);
  bus.off('event', on);
}
const kept = (p: Place) => JSON.parse(fs.readFileSync(path.join(p.data, 'removed-worker-temps.json'), 'utf8')) as Record<string, unknown>;

test('w11652: a removed session\'s folder waits 30 minutes, over a restart too, then a pass takes it', async (t) => {
  const p = place(t);
  const dir = p.folder(A);
  remove(p, A);
  remove(p, B); // no folder here: a worker of another computer
  assert.deepEqual(Object.keys(kept(p)), [A]);
  await p.pass(29);
  assert.deepEqual((await p.clean()).removed, []);
  p.restart();
  await p.pass(30);
  assert.deepEqual((await p.clean()).removed, [], 'a restarted portal starts the wait again');
  await p.pass(1);
  assert.deepEqual((await p.clean()).removed.map((x) => x.path), [dir]);
  await p.pass(1);
  assert.deepEqual(kept(p), {});
});

const removedWaits: [string, (p: Place) => void, ((p: Place) => void) | undefined][] = [
  ['an open request', (p) => p.store.putWork(request('blocked')), (p) => p.store.putWork(request('done'))],
  ['a queued message', (p) => void (p.sessions.queuedSessionIds = () => new Set([A])), (p) => void (p.sessions.queuedSessionIds = () => new Set())],
  ['a check-in', (p) => p.store.putSession(worker(A, { wakeAt: iso(60) })), undefined],
  // Told by when it was made, as splitWorkers does when the split's backup cannot be read.
  ['requests in another portal', (p) => void (p.store.split = (s) => s.id === A && !!s.createdAt), (p) => void (p.store.split = undefined)],
];
for (const [what, on, off] of removedWaits) {
  test(`w11652: ${what} keeps a removed session's folder`, async (t) => {
    const p = place(t);
    const dir = p.folder(A);
    on(p);
    remove(p, A);
    p.restart();
    await p.pass(60);
    assert.deepEqual((await p.clean()).removed, []);
    assert.equal(fs.existsSync(dir), true);
    if (!off) return;
    off(p);
    await p.pass(29);
    assert.deepEqual((await p.clean()).removed, []);
    await p.pass(3);
    assert.deepEqual((await p.clean()).removed.map((x) => x.path), [dir]);
  });
}

test('w11652: a removed session\'s folder with a commit on no remote stays', async (t) => {
  const p = place(t);
  const dir = p.folder(A);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir });
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/x/y.git');
  git('-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', 'commit', '-q', '--allow-empty', '-m', 'only here');
  age(dir);
  remove(p, A);
  await p.pass(31);
  assert.match((await p.temps().busyNow(item(dir))) ?? '', /git repo with work that may be nowhere else/);
  assert.deepEqual((await p.clean()).removed, []);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'HEAD')), true);
});

/** A clone in worker folder `dir`, with everything pushed; it ignores secret/. */
function clone(p: Place, dir: string): string {
  const root = path.dirname(p.temp);
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, stdio: 'ignore' });
  const origin = path.join(root, 'origin.git');
  if (!fs.existsSync(origin)) {
    git(root, 'init', '-q', '--bare', origin);
    const seed = path.join(root, 'seed');
    git(root, 'clone', '-q', origin, seed);
    fs.writeFileSync(path.join(seed, '.gitignore'), 'secret/\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-qm', 'x');
    git(seed, 'push', '-q', 'origin', 'HEAD:main');
  }
  git(dir, 'clone', '-q', `file://${origin}`, 'clone');
  return path.join(dir, 'clone');
}
const put = (file: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
};

const WEEKS = 30 * 24 * 60;

// What only this folder holds, or not, for a stopped worker and for one the portal removed.
const holds: [string, (p: Place, dir: string) => void, RegExp | undefined][] = [
  ['a loose file', (_, dir) => put(path.join(dir, 'notes.txt')), /files in no git repository \(notes\.txt\)/],
  ['a loose file beside a clean clone', (p, dir) => (clone(p, dir), put(path.join(dir, 'out', 'notes.txt'))), /files in no git repository/],
  ['a file git ignores', (p, dir) => put(path.join(clone(p, dir), 'secret', 'key')), /ignore.*in clone/],
  ['a file not committed', (p, dir) => put(path.join(clone(p, dir), 'new.txt')), /git repo with work/],
  ['a clean clone', (p, dir) => void clone(p, dir), undefined],
  ['only caches', () => undefined, undefined],
];
for (const gone of [false, true]) {
  for (const [what, make, why] of holds) {
    test(`w11686: ${gone ? "a removed session's" : "a closed worker's"} folder with ${what} ${why ? 'stays' : 'goes'}`, async (t) => {
      const p = place(t);
      const dir = p.folder(A);
      make(p, dir);
      age(dir, WEEKS); // the pass plans a folder with a clone in it by its rule for old entries only (temp-old)
      if (gone) remove(p, A);
      await p.pass(31);
      const r = await p.clean();
      assert.deepEqual(r.removed.map((x) => x.path), why ? [] : [dir]);
      assert.equal(fs.existsSync(path.join(dir, CACHE)), !!why);
      if (why) assert.match((await p.temps().busyNow(item(dir))) ?? '', why);
    });
  }

  for (const when of [2, 3]) {
    test(`w11686: a file written into ${gone ? "a removed session's" : "a closed worker's"} folder before question ${when} keeps it, with an old date too`, async (t) => {
      const p = place(t);
      const dir = p.folder(A);
      clone(p, dir);
      age(dir);
      if (gone) remove(p, A);
      await p.pass(31);
      let asked = 0;
      const r = await runCleanup([item(dir)], p.guard(), async (it) => {
        if (++asked === when) {
          const at = it.movedTo ?? it.path;
          assert.equal(!!it.movedTo, when === 3);
          put(path.join(at, 'late.txt'));
          age(at);
        }
        return p.temps().busyNow(it);
      });
      assert.equal(asked, when);
      assert.deepEqual(r.removed, []);
      assert.match(r.failed[0]?.why ?? '', /written lately/);
      assert.equal(fs.readFileSync(path.join(dir, 'late.txt'), 'utf8'), 'x', 'under its own name');
    });
  }
}

test('w11706: a file saved in a cache since the plan keeps the cache, before its rename and after it', async (t) => {
  const p = await place(t);
  const target = path.join(p.temp, `ffa-${A}`, 'target');
  fs.mkdirSync(path.join(target, 'debug'), { recursive: true });
  fs.writeFileSync(path.join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n');
  const cache = { ...item(target), rule: 'session-idle-cache', inSession: path.dirname(target) } as CleanupItem;
  assert.equal(await p.temps().busyNow(cache), undefined, 'only cargo wrote in it');
  fs.writeFileSync(path.join(target, 'notes.md'), 'mine');
  assert.match((await p.temps().busyNow(cache)) ?? '', /notes\.md/);
  const doomed = `${target}.doomed`;
  fs.renameSync(target, doomed);
  assert.match((await p.temps().busyNow({ ...cache, movedTo: doomed })) ?? '', /notes\.md/);
});

test('w11686: a program in the folder keeps it, and so does a list of programs that cannot be read', async (t) => {
  const p = place(t);
  const dir = p.folder(A);
  await p.pass(31);
  p.programs.procs = [{ cmd: `node ${path.join(dir, 'x.mjs')}` }];
  assert.match((await p.temps().busyNow(item(dir))) ?? '', /a program works in it: node/);
  p.programs.procs = [];
  p.programs.places = [{ pid: 7, cwd: dir }];
  assert.match((await p.temps().busyNow(item(dir))) ?? '', /process 7, working in/);
  p.programs.places = undefined;
  assert.deepEqual((await p.clean()).removed, []);
  p.programs.places = [];
  assert.deepEqual((await p.clean()).removed.map((x) => x.path), [dir]);
});

for (const gone of [false, true]) {
  test(`w11686: a worker that said DONE itself loses loose files as before (w11194)${gone ? ', removed and over a restart too' : ''}`, async (t) => {
    const p = place(t);
    const dir = p.folder(A);
    put(path.join(dir, 'notes.txt'));
    age(dir);
    const at = iso(-60);
    p.store.putWork(request('done', { done: { [A]: { at } } } as unknown as Partial<WorkItem>));
    p.store.putSession(worker(A, { eraseTold: true, saidDone: { at, on: ['w9001'] } }));
    assert.equal(p.machines.saidDone(A), true);
    if (gone) {
      remove(p, A);
      p.restart();
    }
    await p.pass(31);
    // Its request reopened and closed by a person: no DONE of its own stands for it any more.
    p.store.putWork(request('done'));
    assert.match((await p.temps().busyNow(item(dir))) ?? '', /files in no git repository/);
    p.store.putWork(request('done', { done: { [A]: { at } } } as unknown as Partial<WorkItem>));
    assert.deepEqual((await p.clean()).removed.map((x) => x.path), [dir]);
  });
}

test('w11652: a delete cut off before its session was removed is finished by a pass', async (t) => {
  const p = place(t);
  const dir = p.folder(A);
  fs.renameSync(dir, `${dir}.ffclean-1`);
  await p.pass(1);
  remove(p, A);
  await p.pass(31);
  assert.deepEqual((await p.clean()).removed.map((x) => x.path), [`${dir}.ffclean-1`]);
});

test('w11652: a temp folder that could not be listed once forgets no removed session', async (t) => {
  const p = place(t);
  p.folder(A);
  remove(p, A);
  await p.pass(1);
  const m = t.mock.method(fs.promises, 'readdir', async () => Promise.reject(Object.assign(new Error('EMFILE'), { code: 'EMFILE' })));
  await p.pass(1);
  m.mock.restore();
  assert.deepEqual(Object.keys(kept(p)), [A]);
  await p.pass(29);
  assert.equal(await p.temps().busyNow(item(path.join(p.temp, `ffa-${A}`))), undefined);
});

test('w11652: a worker that ran between two looks waits again', async (t) => {
  const p = place(t);
  const dir = p.folder(A);
  await p.pass(31);
  p.temps().heard({ type: 'session', session: worker(A, { status: 'running' }) });
  assert.match((await p.temps().busyNow(item(dir))) ?? '', /less than 30 min/);
});

test('w11652: a worker\'s folder in the second temp folder is asked about too', async (t) => {
  const p = place(t);
  const dir = folderIn(p.temp2, A);
  p.store.putWork(request('blocked'));
  await p.pass(31);
  assert.match((await p.temps().busyNow(item(dir))) ?? '', /not closed/);
  assert.equal(p.temps().waitingDirs().includes(dir), true);
});

test('w11652: the store says when a removed session was made, and its check-in', (t) => {
  const p = place(t);
  const heard: unknown[] = [];
  const on = (e: { type: string }) => void (e.type === 'session_removed' && heard.push(e));
  bus.on('event', on);
  t.after(() => void bus.off('event', on));
  const wakeAt = iso(60);
  const createdAt = iso(-900);
  p.store.putSession(worker(A, { createdAt, wakeAt }));
  p.store.putSession(worker(B, { createdAt }));
  p.store.removeSession(A);
  p.store.removeSession(B);
  assert.deepEqual(heard, [{ type: 'session_removed', id: A, createdAt, wakeAt }, { type: 'session_removed', id: B, createdAt }]);
});

test('w11652: the portal\'s own pass asks it, and it looks every half minute', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'index.ts'), 'utf8');
  assert.match(src, /await hostTemps\.look\(\);\s+const guard = hostCleanupGuard\(\);/);
  assert.match(src, /setInterval\(\(\) => void hostTemps\.look\(\).*, 30_000\)\.unref\(\);/);
  assert.match(src, /busyNow: hostTemps\.busyNow,/);
  assert.match(src, /saidDone: \(id, removed\) => machines\.saidDone\(id, removed\),\s+procs: .*\.procs\(\),\s+places: \(\) => procPlaces\(\),/);
  assert.match(src, /\.\.\.hostTemps\.waitingDirs\(\)\]/);
});

test('w11652: the real server keeps the temp folder of a session it removes, for now', { timeout: 120_000 }, async (t) => {
  const base = tmp('ff-hosttemps-boot-');
  const dirs = Object.fromEntries(['data', 'sandboxes', 'repo', 'home', 'temp'].map((n) => [n, path.join(base, n)])) as Record<string, string>;
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dirs.repo });
  git('init', '-q', '-b', 'develop');
  git('-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  fs.writeFileSync(
    path.join(base, 'config.json'),
    JSON.stringify({ port: 0, host: '127.0.0.1', trustProxy: false, dataDir: dirs.data, sandboxRoot: dirs.sandboxes, repo: { url: dirs.repo, basePath: dirs.repo }, defaultBase: 'develop', unity: { editorPath: path.join(base, 'none', 'Unity.exe'), watchdog: { stallMinutes: 0, runningPollSeconds: 0, autoDismiss: false } }, voice: { enabled: false, autoInstall: false, tts: false }, hostGuard: { pollSeconds: 0 }, orchestrator: { notifyOnWorkerEvents: false } }),
  );
  const made0 = worker(A, { machineId: 'mx' });
  fs.writeFileSync(path.join(dirs.data!, 'state.json'), JSON.stringify({ sandboxes: [], machines: [{ id: 'mx', host: 'mx', purpose: 'unused', status: 'ready', online: false, local: true, repoPath: dirs.repo, sandboxes: [], sessionIds: [A] }], sessions: [made0], settings: { heartbeatMinutes: null } }));
  const dir = folderIn(dirs.temp!, A);
  const password = 'a long test password 1';
  await new Auth(dirs.data!, { trustProxy: false }).setUser('owner1', password, { role: 'owner' });
  const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: path.join(base, 'config.json'), HOME: dirs.home, USERPROFILE: dirs.home, CLAUDE_CONFIG_DIR: path.join(dirs.home!, '.claude'), TMPDIR: dirs.temp, TEMP: dirs.temp, TMP: dirs.temp };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete env[k];
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  t.after(async () => {
    child.kill();
    await exited;
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const listening = /on http:\/\/127\.0\.0\.1:(\d+) /;
  for (const end = Date.now() + 60_000; !listening.test(log); await new Promise((r) => setTimeout(r, 100))) assert.ok(child.exitCode === null && Date.now() < end, log);
  const url = `http://127.0.0.1:${listening.exec(log)![1]}`;
  const login = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner1', password }) });
  const cookie = /ffsb_session=[a-f0-9]{64}/.exec(login.headers.get('set-cookie') ?? '')![0];
  const res = await fetch(`${url}/api/sessions/${A}`, { method: 'DELETE', headers: { origin: url, cookie } });
  assert.equal(res.status, 200, await res.text());
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(fs.existsSync(path.join(dir, CACHE)), true, 'not removed at once');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dirs.data!, 'removed-worker-temps.json'), 'utf8')), { [A]: { createdAt: made0.createdAt } });
});
