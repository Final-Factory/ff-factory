/**
 * w11194: a closed worker's folder waits from the later of its last write and the moment this daemon first saw the worker closed;
 * a queued message or a cut-off turn keeps a worker from counting as closed; and each delete asks once more right before it.
 */
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import { ClosedSince, CLOSED_GAP_MS } from '../machine/closedSince.ts';
import { CleanupRunner, cleanupRules, DEFAULT_CLEANUP, planCleanup, runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { sweepGitBashStray } from './gitBashPath.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { removeTree } from './renameAway.ts';
import { SessionSweeper } from './sessionSweep.ts';

const MIN = 60_000;
const A = '04aee803';
const B = '9f5a37ab';

test('w11194: the wait counts from the first look that saw the worker closed, and starts again after it came back, a gap, a clock set back or a restart', () => {
  let now = 1_000_000_000;
  const c = new ClosedSince(() => now);
  const run = (min: number, ids: string[]) => {
    for (let i = 0; i < min; i++) {
      now += MIN;
      c.note(ids);
    }
  };
  assert.equal(c.closedMs(A), 0, 'never seen');
  c.note([A]);
  run(30, [A.toUpperCase()]);
  assert.equal(c.closedMs(A), 30 * MIN);
  c.note([]);
  c.note([A]);
  assert.equal(c.closedMs(A), 0, 'it was not closed for a moment');
  run(30, [A]);
  c.drop(A);
  c.note([A]);
  assert.equal(c.closedMs(A), 0, 'it ran');
  run(30, [A]);
  now += CLOSED_GAP_MS + 1;
  assert.equal(c.closedMs(A), 0, 'nobody looked for too long');
  c.note([A]);
  assert.equal(c.closedMs(A), 0);
  run(30, [A]);
  now -= 5 * MIN;
  assert.equal(c.closedMs(A), 0, 'the clock was set back');
  c.note([A]);
  assert.equal(c.closedMs(A), 0);
  run(30, [A]);
  assert.equal(c.closedMs(A), 30 * MIN);
  assert.equal(new ClosedSince(() => now).closedMs(A), 0, 'a restarted daemon');
});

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
  const folder = (id: string, min = 600) => {
    const dir = path.join(temp, `ffa-${id}`);
    fs.mkdirSync(dir);
    i.tempIds.add(id); // lookTempIds's, read each half minute
    const cache = path.join(dir, 'node-compile-cache'); // not a loose file, which keeps a folder (w11679)
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(cache, 'a'), 'x');
    const when = new Date(Date.now() - min * MIN);
    for (const p of [path.join(cache, 'a'), cache, dir]) fs.utimesSync(p, when, when);
    return dir;
  };
  const plan = () => planInstallLeftovers({ root, sandboxes: [], tempRoots: [temp], guard: i.cleanupGuard(), procs: [], self: [process.pid], closed: i.closedSessionDirs(), closedLately: i.closedLatelyDirs(), finished: i.finishedSessionDirs(), scope: 'cargo-cap' });
  return { i, folder, pass, plan, temp };
}
const item = (dir: string, more: Partial<CleanupItem> = {}): CleanupItem => ({ path: dir, rule: 'closed-session-temp', why: 'test', ...more });

test('w11194: a folder quiet for hours still waits 30 minutes from when its worker was first seen closed, then goes', async (t) => {
  const { i, folder, pass, plan } = place(t);
  const dir = folder(A);
  i.noteClosed();
  assert.equal(i.sessionClosed(A), true);
  let p = await plan();
  assert.deepEqual(p.items.map((x) => x.path), []);
  assert.match(JSON.stringify(p), /counts as closed for less than 30 min/);
  const early = await runCleanup([item(dir)], i.cleanupGuard(), i.cleanupBusyNow());
  assert.match(early.failed[0]?.why ?? '', /counts as closed for less than 30 min/);
  pass(29);
  assert.deepEqual((await plan()).items, []);
  pass(1);
  p = await plan();
  assert.deepEqual(p.items.map((x) => [x.path, x.rule]), [[dir, 'closed-session-temp']]);
  assert.equal((await runCleanup(p.items, i.cleanupGuard(), i.cleanupBusyNow())).removed.length, 1);
  assert.equal(fs.existsSync(dir), false);
});

test('w11194: a write after the worker closed counts as the later of the two', async (t) => {
  const { folder, pass, plan } = place(t);
  folder(A, 5);
  pass(60);
  assert.deepEqual((await plan()).items, []);
});

test('w11194: a queued message, a cut-off turn, a check-in or a portal that does not say keeps a worker from counting as closed', (t) => {
  const { i, folder, pass } = place(t);
  folder(A);
  pass(60);
  assert.deepEqual(i.closedLatelyDirs(), []);
  assert.equal(i.sessionClosed(A), true);
  i.onMessage({ type: 'resumable', sessionIds: [], owners: {}, mayReturn: [A] }); // both arrive in mayReturn (machines.ts mayReturnOf)
  assert.equal(i.sessionClosed(A), false);
  assert.deepEqual([i.closedSessionDirs(), i.finishedSessionDirs()], [[], []]);
  i.onMessage({ type: 'resumable', sessionIds: [], owners: {}, mayReturn: [] });
  assert.equal(i.closedLatelyDirs().length, 1, 'closed again, and its wait starts again');
  i.wakes = new Map([[A, Date.now() + 1e6]]);
  assert.equal(i.sessionClosed(A), false);
  i.wakes = new Map();
  i.mayReturn = undefined;
  assert.equal(i.sessionClosed(A), false);
});

for (const rule of ['closed-session-temp', 'stopped-session-temp', 'session-end-temp', 'agent-temp', 'temp-old', 'temp-clones'])
  for (const when of [1, 2, 3])
    test(`w11194: a worker that returns during a pass keeps its folder (${rule}, at question ${when})`, async (t) => {
      const { i, folder, pass } = place(t);
      const dir = folder(A);
      const other = folder(B);
      pass(31);
      const real = i.cleanupBusyNow();
      const guard = i.cleanupGuard(); // a pass takes its guard once
      let asked = 0;
      const ask = async (it: CleanupItem) => {
        // 1: before the size walk, 2: after it, 3: once it is renamed.
        if (it.path === dir && ++asked === when) i.onMessage({ type: 'resumable', sessionIds: [], owners: {}, mayReturn: [A] });
        return real(it);
      };
      const r = await runCleanup([item(dir, { rule }), item(other, { rule })], guard, ask);
      assert.equal(asked, when);
      assert.equal(fs.readFileSync(path.join(dir, 'node-compile-cache', 'a'), 'utf8'), 'x', 'under its own name');
      assert.deepEqual(r.removed.map((x) => x.path), [other]);
    });

test('w11194: other rules ask for the worker too, but not where they take caches of a running one by design', async (t) => {
  const { i, folder, pass } = place(t);
  const dir = folder(A);
  pass(31);
  const ask = i.cleanupBusyNow();
  const sub = path.join(dir, 'Library');
  i.owners = { [A]: { requests: [] } };
  assert.match((await ask(item(sub, { rule: 'finished-session-bulk', inSession: dir }))) ?? '', /something waits for it/);
  assert.match((await ask(item(sub, { rule: 'any-other' }))) ?? '', /on a request that is not closed/);
  i.noteClosed();
  assert.equal(await ask(item(sub, { rule: 'any-other', inSession: dir })), undefined);
  i.owners = {};
  i.resumable = new Set([A]); // held only by the reopen window
  assert.match((await ask(item(sub, { rule: 'finished-session-bulk', inSession: dir }))) ?? '', /less than 30 min/);
  pass(31);
  assert.equal(await ask(item(sub, { rule: 'finished-session-bulk', inSession: dir })), undefined);
  i.resumable = new Set();
  i.noteClosed();
  assert.equal(await ask(item(sub, { rule: 'finished-session-bulk', inSession: dir })), undefined);
  i.ws = { ...(i.ws as object), readyState: 3 };
  assert.match((await ask(item(dir))) ?? '', /portal is not connected/);
});

test('w11194: the sweep of stopped workers asks before each entry, and again once it is renamed', async (t) => {
  const { temp, folder } = place(t);
  const dir = folder(A);
  fs.writeFileSync(path.join(dir, 'more.txt'), 'y');
  let now = Date.now();
  let back: string | undefined;
  let left = Infinity;
  const s = new SessionSweeper({
    root: path.dirname(temp), tempRoot: () => temp, sessions: () => [{ id: A, live: false }], dirOf: () => dir, now: () => now, procs: async () => [], self: () => [process.pid],
    guard: () => ({ keep: [], inUse: [], home: path.join(path.dirname(temp), 'home') }),
    settings: () => ({ graceMin: 10, cloneKeepHours: 6, quietMin: 0 }),
    busyNow: () => (--left < 0 ? (back = 'it is back') : back),
  });
  await s.tick();
  now += 11 * MIN;
  left = 3; // the tick's own question, then two for the first entry: it returns at the third, after the rename
  await s.tick();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['more.txt', 'node-compile-cache']);
  assert.equal(s.pending()[0].done, 0, 'the step is not done');
  back = undefined;
  left = Infinity;
  await s.tick();
  assert.equal(fs.existsSync(dir), false);
});

test("w11194: the daemon's own sweep waits the 30 minutes too, and not for a worker with a queued message", async (t) => {
  const { i, pass, folder } = place(t);
  folder(A);
  const deps = (i.sweeper as unknown as { d: { busyNow(id: string): string | undefined; settings(): { quietMin: number }; sessions(): { id: string; resumable?: boolean }[] } }).d;
  assert.match(deps.busyNow(A) ?? '', /less than 30 min/);
  pass(31);
  assert.equal(deps.busyNow(A), undefined);
  assert.equal(deps.settings().quietMin, 30);
  i.entries.set(A, { s: { live: false, info: { id: A }, stop: () => undefined } });
  assert.equal(deps.sessions()[0].resumable, false);
  i.mayReturn = new Set([A]);
  assert.equal(deps.sessions()[0].resumable, true);
  assert.match(deps.busyNow(A) ?? '', /started again/);
  i.entries.delete(A);
});

test('w11194: a worker the portal removes keeps its temp folder while a request, a check-in or its return holds it', async (t) => {
  const { i, folder } = place(t);
  const held = folder(A);
  const free = folder(B);
  i.owners = { [A]: { requests: [] } };
  for (const sessionId of [A, B]) i.onMessage({ type: 'remove', sessionId });
  i.owners = {}; // the portal's next word no longer names it
  for (let n = 0; n < 200 && fs.existsSync(free); n++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([fs.existsSync(held), fs.existsSync(free)], [true, false]);
});

test('w11194: it is asked again after the checks of its folder', async (t) => {
  const { i, folder } = place(t);
  const dir = folder(A);
  // After the first question, and before the last one.
  const x = i as unknown as { workerTempsKept(): boolean };
  x.workerTempsKept = () => ((i.wakes = new Map([[A, Date.now() + 1e6]])), false);
  i.onMessage({ type: 'remove', sessionId: A });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(fs.existsSync(dir), true);
});

test("w11194: Git Bash's stray temp folder: a worker that returns while its folder is measured keeps it", async (t) => {
  const { temp, folder } = place(t);
  const dir = folder(A);
  let asked = 0;
  const free = async () => undefined;
  const r = await sweepGitBashStray(temp, temp, () => ++asked === 1, false, undefined, free);
  assert.equal(fs.existsSync(dir), true);
  assert.match(r.kept[0]?.why ?? '', /came back/);
  await sweepGitBashStray(temp, temp, () => true, false, undefined, free);
  assert.equal(fs.existsSync(dir), false);
});

/** What the general rules (agent-temp, temp-old) take here, removed as a pass does. */
async function general(i: Inner, temp: string) {
  const guard = i.cleanupGuard();
  const env = { platform: process.platform as 'linux', home: path.join(path.dirname(temp), 'home'), tmp: temp };
  // Some rules name /tmp itself, whatever `env` says: they would delete a real session's files on this computer.
  const rules = cleanupRules(env, DEFAULT_CLEANUP).filter((r) => r.dir === temp || r.dir.startsWith(temp + path.sep));
  const items = await planCleanup({ rules, guard, low: false });
  return { rules: items.map((x) => x.rule), run: await runCleanup(items, guard, i.cleanupBusyNow()) };
}
for (const [rule, min] of [['agent-temp', 600], ['temp-old', 9 * 24 * 60]] as const)
  test(`w11194: the general rules wait and ask too (${rule}): just closed, portal away, a standing agent, then gone`, async (t) => {
    const { i, folder, pass, temp } = place(t);
    const dir = folder(A, min);
    i.noteClosed();
    const first = await general(i, temp);
    assert.ok(first.rules.length, 'planned');
    assert.match(first.run.failed[0]?.why ?? '', /less than 30 min/);
    pass(31);
    i.ws = { ...(i.ws as object), readyState: 3 };
    assert.match((await general(i, temp)).run.failed[0]?.why ?? '', /portal is not connected/);
    i.ws = { ...(i.ws as object), readyState: 1 };
    i.welcomedLink = i.ws;
    i.mayReturn = new Set([A]); // a standing agent is always in it
    assert.deepEqual((await general(i, temp)).rules, [], 'not even planned, so a list-only pass promises nothing');
    assert.ok(fs.existsSync(dir));
    i.mayReturn = new Set();
    assert.equal((await general(i, temp)).run.removed.length, 1);
    assert.equal(fs.existsSync(dir), false);
  });

test("w11194: what is left of a cut-off delete gets its name back when its worker may return", async (t) => {
  const { i, folder, pass } = place(t);
  const dir = folder(A);
  fs.renameSync(dir, `${dir}.ffclean-1766700000000`);
  pass(31);
  i.mayReturn = new Set([A]);
  const left = item(`${dir}.ffclean-1766700000000`, { rule: 'leftover' });
  const r = await runCleanup([left], i.cleanupGuard(), i.cleanupBusyNow());
  assert.deepEqual([r.removed.length, fs.readFileSync(path.join(dir, 'node-compile-cache', 'a'), 'utf8')], [0, 'x']);
});

test('w11194: one file written lately keeps the older ones beside it, by the pass and by the sweep', async (t) => {
  const { folder, pass, plan, temp } = place(t);
  const dir = folder(A);
  fs.writeFileSync(path.join(dir, 'new.txt'), 'y');
  pass(60);
  assert.deepEqual((await plan()).items, []);
  let now = Date.now();
  const s = new SessionSweeper({
    root: path.dirname(temp), tempRoot: () => temp, sessions: () => [{ id: A, live: false }], dirOf: () => dir, now: () => now, procs: async () => [], self: () => [process.pid],
    guard: () => ({ keep: [], inUse: [], home: path.join(path.dirname(temp), 'home') }),
    settings: () => ({ graceMin: 10, cloneKeepHours: 6, quietMin: 30 }),
  });
  await s.tick();
  now += 11 * MIN;
  await s.tick();
  assert.equal(fs.readdirSync(dir).length, 2);
  now += 31 * MIN;
  await s.tick();
  assert.equal(fs.existsSync(dir), false);
});

test('w11194: a worker that ran and ended between two looks starts its wait again', (t) => {
  const { i, folder, pass } = place(t);
  folder(A);
  pass(31);
  assert.deepEqual(i.closedLatelyDirs(), []);
  const info = { id: A, title: 'x', kind: 'worker', createdAt: '', updatedAt: '' };
  i.entries.set(A, { s: { live: false, info: { ...info } }, seq: 0 });
  (i as unknown as { entry(info: object, seq: number, spec?: object): unknown }).entry(info, 0);
  i.noteClosed();
  assert.equal(i.closedLatelyDirs().length, 1);
  i.entries.delete(A);
});

test('w11194: the second pass after a start comes once the wait can be over, the later ones at the usual hour', async () => {
  let now = 1e12;
  const settings = { softFreeGB: 0, everyMinutes: 60 };
  const r = new CleanupRunner({
    settings: () => settings,
    diskPaths: () => ['C:/', 'C:/'],
    statfs: async () => ({ free: 1e12, total: 2e12 }),
    pass: async () => ({ removed: [], failed: [], bytes: 0 }),
    consumers: async () => [],
    stale: async () => [],
    log: () => undefined,
    done: () => undefined,
    now: () => now,
    secondPassMinutes: () => 35,
  });
  assert.equal((await r.tick())?.trigger, 'hourly');
  now += 34 * MIN;
  assert.equal(await r.tick(), undefined);
  now += MIN;
  settings.everyMinutes = 0;
  assert.equal(await r.tick(), undefined, 'off stays off');
  settings.everyMinutes = 60;
  assert.equal((await r.tick())?.trigger, 'hourly');
  now += 59 * MIN;
  assert.equal(await r.tick(), undefined);
  now += MIN;
  assert.equal((await r.tick())?.trigger, 'hourly');
});

test('w11194: a worker whose message is on its way (its files are fetched, its start waits) is not closed', async (t) => {
  const { i, folder, pass, temp } = place(t);
  const dir = folder(A);
  pass(31);
  let go = () => undefined as void;
  const gate = new Promise<void>((r) => (go = r));
  (i as unknown as { fence: { startGate(): unknown } }).fence.startGate = () => ({ wait: gate });
  i.onMessage({ type: 'send', info: { id: A, title: 'x', kind: 'worker', createdAt: '', updatedAt: '' }, spec: { cwd: dir }, text: 'hello', lastSeq: 0 });
  assert.equal(i.entries.has(A), false, 'not started yet');
  assert.equal(i.sessionClosed(A), false);
  assert.match((await general(i, temp)).run.failed[0]?.why ?? '', /message to it is on its way/);
  assert.ok(fs.existsSync(dir));
  (i as unknown as { startRefusal(): string }).startRefusal = () => 'refused: nothing runs in this test';
  go();
  await i.sending.get(A)?.catch(() => undefined);
});

test('w11194: a runaway output file of a standing agent still goes between its turns, not while it runs', async (t) => {
  const { i, folder } = place(t);
  const out = path.join(folder(A), 'x.output');
  i.mayReturn = new Set([A]);
  const ask = i.cleanupBusyNow();
  assert.equal(await ask(item(out, { rule: 'oversize-output' })), undefined);
  assert.match((await ask(item(out, { rule: 'agent-temp' }))) ?? '', /may be started again/);
  i.entries.set(A, { s: { live: true, info: { id: A }, stop: () => undefined } });
  assert.match((await ask(item(out, { rule: 'oversize-output' }))) ?? '', /runs/);
  i.entries.delete(A);
});

test('w11194: test repositories, packing and the rescue of clones wait for the link as well', (t) => {
  const { i, folder, pass } = place(t);
  folder(A);
  pass(31);
  const x = i as unknown as { closedLongEnough(id: string): boolean };
  assert.equal(x.closedLongEnough(A), true);
  i.ws = { ...(i.ws as object), readyState: 3 };
  assert.equal(x.closedLongEnough(A), false);
});

test('w11194: the half-minute look finds the workers with a folder here, also under a name of a cut-off delete', async (t) => {
  const { i, folder, temp } = place(t);
  folder(A);
  fs.renameSync(folder(B), path.join(temp, `ffa-${B}.ffclean-1.ffclean-2`));
  fs.mkdirSync(path.join(temp, 'other'));
  i.tempIds = new Set();
  await i.lookTempIds();
  assert.deepEqual([...i.tempIds].sort(), [A, B].sort());
});
