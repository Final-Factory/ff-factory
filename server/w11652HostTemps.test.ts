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
import { removeTree } from './renameAway.ts';
import { SessionManager, type SessionHandle } from './sessions.ts';
import { cleanupPass } from './staleOutput.ts';
import { bus, Store } from './store.ts';

const MIN = 60_000;
const A = '04aee803';
const B = '9f5a37ab';
const iso = (min: number) => new Date(Date.now() + min * MIN).toISOString();

const made: string[] = [];
after(() => made.forEach((r) => removeTree(r)));
const tmp = (name: string) => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), name));
  made.push(d);
  return d;
};

/** An ffa-<id> folder last written in `min` minutes ago. */
function folderIn(temp: string, id: string, min = 600): string {
  const dir = path.join(temp, `ffa-${id}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  const when = new Date(Date.now() - min * MIN);
  for (const p of [path.join(dir, 'notes.txt'), dir]) fs.utimesSync(p, when, when);
  return dir;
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
  let now = Date.now();
  const start = () => new HostWorkerTemps({ roots: [temp, temp2], file: path.join(data, 'removed-worker-temps.json'), notClosed: (ids, removed) => machines.notClosed(ids, removed), log: (l) => void logs.push(l), now: () => now });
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
      assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'x');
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
  const old = new Date(Date.now() - 600 * MIN);
  for (const f of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) fs.utimesSync(path.join(dir, f), old, old);
  fs.utimesSync(dir, old, old);
  remove(p, A);
  await p.pass(31);
  assert.equal(await p.temps().busyNow(item(dir)), undefined, 'only its repository keeps it');
  assert.deepEqual((await p.clean()).removed, []);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'HEAD')), true);
});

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
  assert.equal(fs.existsSync(path.join(dir, 'notes.txt')), true, 'not removed at once');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dirs.data!, 'removed-worker-temps.json'), 'utf8')), { [A]: { createdAt: made0.createdAt } });
});
