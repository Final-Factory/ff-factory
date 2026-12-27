/**
 * w11545: when Final Factory moved to its own portal, the old portal no longer knew its workers, and on 2026-12-25 the clean-up judged
 * them finished: it removed all or part of 104 temp folders on m5. A worker this portal does not know is never judged finished, by any
 * rule; stale output on dry-run keeps every worker's folder; and a finished worker's clone with unsaved files stays.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Daemon } from '../machine/daemon.ts';
import { slotFree, takeSlot, readSlotState, slotCheckout } from '../machine/ffuSlots.ts';
import { closedWorkWhy, failGitForTests, neverDelete, runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { judgeSession, judgeWithGit, type CleanupFacts } from './cleanupFolders.ts';
import { at, own, world as slotWorld, NOW } from './ffuSlotsTestKit.ts';
import { HostWatch, type HostWatchDeps } from '../machine/hostWatch.ts';
import { MachineManager } from './machines.ts';
import type { Machine } from '../shared/types.ts';
import { planWorktrees } from './ownLeftovers.ts';
import { installLeftoverSettings, planInstallLeftovers } from './installLeftovers.ts';
import { removeTree } from './renameAway.ts';
import { PeerSplit, splitTime, splitWord, splitWorkers } from './splitWorkers.ts';
import { H4_REPORT } from './h4FinalFactoryCell.ts';

/** m5 on 2026-12-26, by its rescue worker's table: the main portal's workers, and those that went to Final Factory's portal. */
const MAIN = ['04aee803', '9f5a37ab', 'f62342a4', 'deb42644', '33c551c4', 'fc73520c', 'b27e1b00'];
const MOVED = ['e3fcc507', 'a04b9811', '19c49f41', '1f785ef4'];
const MIN = 60_000;

const NO_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'user.name=Dev', '-c', 'user.email=1+dev@users.noreply.github.com', ...a], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });

function place(t: TestContext) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ff-unknown-'));
  t.after(() => removeTree(root));
  const temp = path.join(root, 'tmp');
  fs.mkdirSync(temp);
  const age = (p: string, min = 45) => {
    const when = new Date(Date.now() - min * MIN);
    for (const n of [...fs.readdirSync(p, { recursive: true }).map(String), '']) fs.lutimesSync(path.join(p, n), when, when);
  };
  const folder = (id: string) => {
    const dir = path.join(temp, `ffa-${id}`);
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dir, 'node-compile-cache'));
    fs.writeFileSync(path.join(dir, 'node-compile-cache', 'a'), 'x');
    age(dir);
    return dir;
  };
  return { root, temp, age, folder };
}

interface Inner {
  cleanupGuard(): CleanupGuard;
  cleanupSettings: { staleOutput?: { mode?: string } };
  closedSessionDirs(): string[];
  erasedSessionDirs(): string[];
  sessionClosed(id: string): boolean;
  sessionNotClosed(id: string): string | undefined;
  cleanupFacts(): CleanupFacts;
  workerTempsKept(): boolean;
  portalSessions: Set<string>;
  saidDone: Set<string>;
  partKnown: Set<string>;
  sayUnknownRule(): void;
  resumable: Set<string>;
  owners?: Record<string, unknown>;
  mayReturn?: Set<string>;
  welcomed: boolean;
}

/** A real daemon on `root`, told by its portal of `known`, all stopped with their requests closed. */
function daemon(t: TestContext, root: string, known: string[], mode: string): Inner {
  const app = path.join(root, 'daemon');
  fs.mkdirSync(app, { recursive: true });
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11545-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => d.shutdown());
  const i = d as unknown as Inner;
  i.portalSessions = new Set(known);
  i.owners = {};
  i.mayReturn = new Set();
  i.welcomed = true;
  i.cleanupSettings = { ...i.cleanupSettings, staleOutput: { ...i.cleanupSettings.staleOutput, mode } };
  return i;
}
const ids = (dirs: string[]) => dirs.map((d) => path.basename(d).replace('ffa-', '')).sort();

test("w11545: m5 after the move: the daemon judges only its own portal's workers finished; a worker that moved to a project cell is kept by the guard too", (t) => {
  const w = place(t);
  for (const id of [...MAIN, ...MOVED]) w.folder(id);
  const d = daemon(t, w.root, MAIN, 'on');
  assert.deepEqual(ids(d.closedSessionDirs()), [...MAIN].sort());
  const guard = d.cleanupGuard();
  for (const id of MOVED) {
    assert.equal(d.sessionClosed(id), false, id);
    assert.match(d.sessionNotClosed(id) ?? '', /./);
    const dir = path.join(w.temp, `ffa-${id}`);
    for (const p of [dir, path.join(dir, 'node-compile-cache', 'a'), `${dir}.ffclean-1766700000000`]) assert.match(neverDelete(p, guard) ?? '', /is not known to this computer's portal/, p);
    assert.match(neverDelete(w.temp, guard) ?? '', /./, 'nor the folder that holds them');
  }
  assert.equal(neverDelete(path.join(w.temp, `ffa-${MAIN[0]}`), guard), undefined, 'the control: a known, finished worker');
});

test('w11545: a DONE never erases the folder of a worker this portal does not know (w11194), also when a list names it', (t) => {
  const w = place(t);
  for (const id of ['b27e1b00', 'a04b9811']) w.folder(id);
  const d = daemon(t, w.root, ['b27e1b00'], 'on');
  (d as unknown as { notErasable: (id: string) => string | undefined }).notErasable = ((real) => (id: string) => {
    // No portal is connected in this test: what is left to ask is whether the worker is known.
    const why = real.call(d, id);
    return why === 'the portal is not connected' ? undefined : why;
  })((d as unknown as { notErasable: (id: string) => string | undefined }).notErasable);
  d.saidDone = new Set(['a04b9811']);
  assert.deepEqual(d.erasedSessionDirs(), [], 'the moved worker, whose DONE the other portal keeps');
  d.saidDone = new Set();
  assert.deepEqual(d.erasedSessionDirs(), [], 'no DONE this portal can read');
  d.saidDone = new Set(['b27e1b00', 'a04b9811']);
  assert.deepEqual(ids(d.erasedSessionDirs()), ['b27e1b00'], 'the control: its own worker, that said DONE');
});

test('w11545: before the welcome no worker is known, and the facts say so', (t) => {
  const w = place(t);
  w.folder('b27e1b00');
  const d = daemon(t, w.root, ['b27e1b00'], 'on');
  assert.ok(d.cleanupFacts().known?.includes('b27e1b00'));
  d.welcomed = false;
  assert.deepEqual(d.cleanupFacts().known, []);
  assert.deepEqual(d.closedSessionDirs(), []);
  d.portalSessions = new Set();
  assert.match(neverDelete(path.join(w.temp, 'ffa-b27e1b00'), d.cleanupGuard()) ?? '', /./);
});

test("w11545: stale output on dry-run: no pass of any rule deletes a worker's temp folder, with or without a clone", async (t) => {
  const w = place(t);
  const plain = w.folder('b27e1b00');
  const d = daemon(t, w.root, ['b27e1b00'], 'dry-run');
  assert.equal(d.workerTempsKept(), true);
  const guard = d.cleanupGuard();
  assert.match(neverDelete(plain, guard) ?? '', /stale output is on dry-run/);
  const plan = (g: CleanupGuard, over: object) =>
    planInstallLeftovers({ root: w.root, sandboxes: [], tempRoots: [w.temp], guard: g, procs: [], settings: installLeftoverSettings({}), self: [1], closed: [plain], saidDone: [plain], ...over });
  // The ordinary, the low-space, the critical and the FFU-room pass.
  for (const over of [{}, { low: true }, { low: true, critical: true }, { scope: 'cargo-cap' }]) {
    const p = await plan(guard, over);
    assert.deepEqual(p.items.filter((i) => i.path.startsWith(w.temp)), [], JSON.stringify(over));
  }
  // The last look before a delete refuses one planned before the switch.
  for (const rule of ['closed-session-temp', 'stopped-session-temp', 'session-end-temp', 'ffclean-leftover']) {
    const ran = await runCleanup([{ path: plain, why: 'x', rule, base: w.temp } as unknown as CleanupItem], guard);
    assert.deepEqual(ran.removed, [], rule);
  }
  assert.ok(fs.existsSync(path.join(plain, 'node-compile-cache', 'a')));
  // The control: the switch on "on" lets the same known, finished folder go.
  d.cleanupSettings = { ...d.cleanupSettings, staleOutput: { mode: 'on' } };
  const on = d.cleanupGuard();
  const p = await plan(on, { saidDone: undefined });
  assert.deepEqual(p.items.map((i) => i.path), [plain]);
  assert.equal((await runCleanup(p.items, on)).removed.length, 1);
});

test('w11545: ff-leftovers keeps the folder of a worker its facts do not name as known', () => {
  const facts = { owners: {}, live: [], resumable: [], known: MAIN } as unknown as CleanupFacts;
  assert.equal(judgeSession('b27e1b00', facts).verdict, 'delete');
  for (const id of MOVED) assert.match(`${judgeSession(id, facts).verdict} ${judgeSession(id, facts).why}`, /^keep .*not known to this computer's portal/);
  assert.equal(judgeSession('b27e1b00', { ...facts, known: undefined }).verdict, 'keep', 'the facts of an older daemon');
});

test("w11545: ffu-slot take never hands out the slot of a worker that moved to a project's portal", (t) => {
  const { root, remote } = slotWorld(t);
  assert.equal(takeSlot(at(root, 'a04b9811', NOW), { branch: 'feat', remote }), 'slot1');
  const file = path.join(slotCheckout(root, 'slot1'), 'wip.rs');
  fs.writeFileSync(file, '// not committed\n');
  // Days later, by a portal that does not know it: neither idle nor finished.
  const later = at(root, 'bbbb2222', NOW + 5 * 24 * 3600_000, { max: 1, live: ['bbbb2222'], owners: { bbbb2222: own('active') } });
  const f = slotFree(later, readSlotState(root).slots[0]!);
  assert.equal(f.free, false);
  assert.match(f.why, /held by a04b9811: .*not known to this computer's portal/);
  assert.throws(() => takeSlot(later, { branch: 'main', remote }));
  assert.equal(readSlotState(root).slots[0]!.holder, 'a04b9811');
  assert.ok(fs.existsSync(file));
  // The control: the same slot of a worker this portal knows is finished.
  Object.assign(later.facts!, { known: ['a04b9811'] });
  assert.match(slotFree(later, readSlotState(root).slots[0]!).why, /no open request|no longer runs/);
});

/** A clone whose commits are all on its remote (outside the worker's folder), left in `state`. */
function clone(w: ReturnType<typeof place>, id: string, state: 'clean' | 'edited' | 'untracked' | 'staged' | 'ignored' | 'broken') {
  const dir = w.folder(id);
  const remote = path.join(w.root, `remote-${id}.git`);
  git(w.root, 'init', '-q', '--bare', '-b', 'main', remote);
  const c = path.join(dir, 'clone');
  git(w.root, 'clone', '-q', remote, c);
  git(c, 'checkout', '-q', '-B', 'main');
  fs.writeFileSync(path.join(c, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(c, '.gitignore'), 'out/\n');
  git(c, 'add', '.');
  git(c, 'commit', '-q', '-m', 'one');
  git(c, 'push', '-q', '-u', 'origin', 'main');
  if (state === 'edited') fs.writeFileSync(path.join(c, 'a.txt'), 'b\n');
  if (state === 'untracked') fs.writeFileSync(path.join(c, 'new.txt'), 'x');
  if (state === 'staged') (fs.writeFileSync(path.join(c, 'new.txt'), 'x'), git(c, 'add', 'new.txt'));
  if (state === 'ignored') (fs.mkdirSync(path.join(c, 'out')), fs.writeFileSync(path.join(c, 'out', 'x.o'), 'x'));
  if (state === 'broken') fs.writeFileSync(path.join(c, '.git', 'HEAD'), '');
  w.age(dir);
  return { dir, clone: c };
}

test("w11545: a finished worker's clone with edited, staged or untracked files, or one git cannot read, stays and is reported; a clean one goes", async (t) => {
  const w = place(t);
  const kept = (['edited', 'untracked', 'staged', 'broken'] as const).map((s, i) => ({ s, ...clone(w, `0000bb0${i}`, s) }));
  const gone = (['clean'] as const).map((s, i) => ({ s, ...clone(w, `0000cc0${i}`, s) }));
  const ignored = clone(w, '0000dd00', 'ignored');
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(w.root, 'home'), resumable: [], workerTemps: { roots: [w.temp], known: () => true } };
  const facts = { at: new Date(Date.now() + 1000).toISOString(), connected: true, root: w.root, tempRoot: w.temp, sandboxes: [], live: [], resumable: [], owners: {}, open: [], closed: [], contextAt: new Date().toISOString(), known: [...kept, ...gone, ignored].map((x) => ids([x.dir])[0]!) } as CleanupFacts;
  const ctx = { host: 'x', alive: () => false, procs: [] as string[] };
  // ff-leftovers' rule.
  for (const k of kept) assert.equal((await judgeWithGit(k.dir, facts, Date.now(), ctx)).verdict, 'keep', k.s);
  for (const g of gone) assert.equal((await judgeWithGit(g.dir, facts, Date.now(), ctx)).verdict, 'delete', g.s);
  // The 30-minute rule of the daemon's pass (w3656). The reads above may have touched the clones.
  for (const x of [...kept, ...gone, ignored]) w.age(x.dir);
  const p = await planInstallLeftovers({ root: w.root, sandboxes: [], tempRoots: [w.temp], guard, procs: [], settings: installLeftoverSettings({}), self: [1], closed: [...kept, ...gone, ignored].map((x) => x.dir), scope: 'cargo-cap' });
  for (const k of kept) assert.match(p.listed.find((l) => l.path === k.clone)?.why ?? '', k.s === 'broken' ? /could not be read/ : /1 uncommitted change/, k.s);
  await runCleanup(p.items, guard);
  for (const k of kept) assert.ok(fs.existsSync(path.join(k.clone, 'a.txt')), k.s);
  assert.ok(fs.existsSync(path.join(ignored.clone, 'out', 'x.o')), 'a file git ignores is nowhere else (w11679)');
  for (const g of gone) assert.ok(!fs.existsSync(g.dir), g.s);
});

test('w11545: a git that runs out of time keeps the clone', async (t) => {
  const w = place(t);
  const c = clone(w, '0000dd01', 'clean');
  assert.equal(await closedWorkWhy(c.clone, 60_000), undefined, 'the control');
  // The error of a call ended at its time limit, not a limit of 1 ms: a git that is done by then has answered (w11596).
  failGitForTests(() => Object.assign(new Error('late'), { killed: true, signal: 'SIGTERM', code: null }));
  t.after(() => failGitForTests());
  assert.match((await closedWorkWhy(c.clone, 60_000)) ?? '', /git did not answer in time/, 'no answer in time is work');
});

test('w11545: a worker with requests in both portals is not judged finished by either rule, also after its DONE here', (t) => {
  const w = place(t);
  for (const id of ['238732e7', 'b27e1b00']) w.folder(id);
  const d = daemon(t, w.root, ['238732e7', 'b27e1b00'], 'on');
  d.partKnown = new Set(['238732e7']);
  d.saidDone = new Set(['238732e7']);
  assert.deepEqual(ids(d.closedSessionDirs()), ['b27e1b00']);
  assert.deepEqual(d.erasedSessionDirs(), []);
  assert.match(neverDelete(path.join(w.temp, 'ffa-238732e7'), d.cleanupGuard()) ?? '', /./);
  assert.deepEqual(d.cleanupFacts().known, ['b27e1b00']);
});

test("w11545: a computer's log says the rule is in force and which folders it keeps, once until that changes", (t) => {
  const w = place(t);
  for (const id of ['a0a0a0a0', 'c1c1c1c1']) w.folder(id);
  const d = daemon(t, w.root, ['a0a0a0a0'], 'on');
  const said: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void said.push(a.join(' ')));
  d.sayUnknownRule();
  d.sayUnknownRule();
  const lines = said.filter((l) => l.includes('what a worker this portal does not know left here is kept'));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /lists 1 worker\(s\).* 1 temp folder\(s\) here are kept by it: c1c1c1c1; the stale output rule is "on"/);
});

test("w11545: who had requests on both sides is read from the split's backup, once; without it every worker from before the split counts", (t) => {
  const w = place(t);
  const data = path.join(w.root, 'data');
  const backup = path.join(data, 'backups', 'h4-20251225T224506Z');
  fs.mkdirSync(path.join(backup, 'data'), { recursive: true });
  const said: string[] = [];
  const read = () => splitWorkers(data, (id) => id === 'w1', (l) => said.push(l));
  assert.equal(read(), undefined, 'never split');
  fs.writeFileSync(path.join(data, H4_REPORT), `# H4\n\n- Backup: \`${backup}\`\n`);
  const blind = read()!;
  assert.equal(blind({ id: 'any', createdAt: new Date(Date.now() - MIN).toISOString() }), true);
  assert.equal(blind({ id: 'any' }), true);
  assert.equal(blind({ id: 'new', createdAt: new Date(Date.now() + MIN).toISOString() }), false);
  assert.match(said.join(), /could not be read/);
  // w1 stayed here; w2 went. 238732e7 was on both.
  fs.writeFileSync(path.join(backup, 'data', 'work.json'), JSON.stringify({ items: [{ id: 'w1', sessionIds: ['238732e7', 'mine'] }, { id: 'w2', sessionIds: ['238732e7'], movedOff: { early: 'x' } }] }));
  const split = read()!;
  const of = (f: typeof split) => ['238732e7', 'mine', 'early'].filter((id) => f({ id }));
  assert.deepEqual(of(split), ['238732e7', 'early']);
  fs.rmSync(backup, { recursive: true });
  assert.deepEqual(of(read()!), ['238732e7', 'early'], 'kept after the backup went');
});

test("w11545: Final Factory's portal hears from the hub who is in both; until then, and when the hub cannot say, nobody is judged", (t) => {
  const w = place(t);
  const data = path.join(w.root, 'data');
  fs.mkdirSync(data, { recursive: true });
  const at = Date.now();
  const old = { createdAt: new Date(at - MIN).toISOString() };
  const later = { createdAt: new Date(at + MIN).toISOString() };
  const read = () => new PeerSplit(data, () => undefined);
  const first = read();
  assert.deepEqual([first.part({ id: 'any', ...later }), first.at()], [true, Infinity], 'not told yet');
  for (const bad of [undefined, 'x', [], { ids: 3 }, { ids: [1] }]) first.take(bad);
  assert.equal(first.part({ id: 'any' }), true, 'an older hub says nothing');
  // the hub could not read who they were
  first.take(splitWord(at, (s) => !(Date.parse(s.createdAt ?? '') > at), Array.from({ length: 301 }, (_, i) => ({ id: `s${i}`, ...old }))));
  assert.deepEqual([first.part({ id: 'any', ...old }), first.part({ id: 'any', ...later }), first.at()], [true, false, at]);
  first.take(splitWord(at, (s) => s.id === 'both', [{ id: 'both' }, { id: 'mine' }]));
  const again = read();
  assert.deepEqual([again.part({ id: 'both' }), again.part({ id: 'mine', ...old }), again.at()], [true, false, at], 'kept over a restart');
  for (const less of [null, { at, ids: [] }, { at }]) again.take(less);
  assert.equal(again.part({ id: 'both' }), true, 'never taken back');
  const never = new PeerSplit(path.join(w.root, 'none'), () => undefined);
  never.take(splitWord(undefined, undefined, []));
  assert.deepEqual([never.part({ id: 'any' }), never.at()], [false, undefined]);
});

/** An agent as the daemon holds one: `live` while its process runs; `stopped` counts the times it was told to end. */
function agent(d: Inner, id: string, live: boolean, sandbox?: string) {
  const a = { stopped: 0 };
  const s = { info: { id, status: 'running' }, live, stop: () => void a.stopped++, dispose: () => undefined };
  (d as unknown as { entries: Map<string, unknown> }).entries.set(id, { s, seq: 0, ...(sandbox ? { spec: { sandbox } } : {}) });
  return a;
}
const welcome = (d: Inner, known: string[]) =>
  (d as unknown as { onMessage(m: unknown): void }).onMessage({ type: 'welcome', machineId: 'w11545-box', maxSessions: 4, sessions: known.map((id) => ({ id })), resumable: [], saidDone: [], owners: {} });
const agents = (d: Inner) => (d as unknown as { entries: Map<string, unknown> }).entries;

test('w11545: a welcome that does not name a running agent leaves it running, unknown, and its folder kept', (t) => {
  const w = place(t);
  const dir = w.folder('e3fcc507');
  const d = daemon(t, w.root, [], 'on');
  const moved = agent(d, 'e3fcc507', true);
  const ended = agent(d, 'a04b9811', false);
  const mine = agent(d, '04aee803', true);
  welcome(d, ['04aee803']);
  assert.deepEqual([moved.stopped, mine.stopped, ended.stopped], [0, 0, 1]);
  assert.deepEqual([...agents(d).keys()].sort(), ['04aee803', 'e3fcc507'], 'the one that runs is still held, the ended one is let go');
  assert.deepEqual(d.cleanupFacts().known, ['04aee803'], 'running here does not make it this portal\'s');
  assert.ok(d.cleanupFacts().live.includes('e3fcc507'));
  assert.equal(d.sessionClosed('e3fcc507'), false);
  assert.match(neverDelete(dir, { ...d.cleanupGuard(), inUse: [] }) ?? '', /not known to this computer's portal/);
  // The portal names it again: its own worker once more.
  welcome(d, ['04aee803', 'e3fcc507']);
  assert.equal(moved.stopped, 0);
  assert.ok(d.cleanupFacts().known?.includes('e3fcc507'));
});

test('w11545: the host watch ends only the hosts of workers its portal has or had removed; before the welcome, none', async (t) => {
  const w = place(t);
  const d = daemon(t, w.root, ['04aee803'], 'on');
  const why = (id: string) => (d as unknown as { hostStranger(id: string): string | undefined }).hostStranger(id);
  assert.equal(why('04aee803'), undefined);
  assert.match(why('e3fcc507') ?? '', /not known/);
  (d as unknown as { onMessage(m: unknown): void }).onMessage({ type: 'remove', sessionId: 'e3fcc507' });
  assert.equal(why('e3fcc507'), undefined, 'the portal had it removed here, so a host that hangs is ended');
  d.welcomed = false;
  assert.match(why('04aee803') ?? '', /has not said/);

  const did: string[] = [];
  const said: string[] = [];
  const folders = ['04aee803', 'a04b9811'].map((sessionId) => ({ sessionId, dir: path.join(w.root, 'hosts', sessionId) }));
  const deps: HostWatchDeps = {
    procs: { alive: () => { throw new Error('a stranger is not even looked up'); } } as unknown as HostWatchDeps['procs'],
    folders: () => [...folders, { sessionId: '19c49f41', dir: 'x', record: { hostProtocol: 1, pid: process.pid, startedAt: new Date().toISOString() } }],
    protocol: 1,
    followed: () => false,
    stranger: (id) => (id === '04aee803' ? undefined : 'not known'),
    sandboxOf: () => undefined,
    lastWrite: () => 0,
    removeDir: async (dir) => void did.push(path.basename(dir)),
    lingering: () => undefined,
    log: (l) => void said.push(l),
    event: () => undefined,
    now: () => Date.now(),
  };
  const watch = new HostWatch(deps);
  for (let i = 0; i < 3; i++) await watch.tick();
  assert.deepEqual([...new Set(did)], ['04aee803'], 'only the folder of the known worker goes');
  assert.equal(said.filter((l) => l.includes('left alone')).length, 2, 'each stranger is named once');
});

test('w11545: scratch named after a request goes only once this portal said the request closed', async (t) => {
  const w = place(t);
  const scratch = path.join(w.root, 'scratch');
  for (const n of ['w100-closed', 'w200-open', 'w300-unknown', 'w100-w300-both']) {
    fs.mkdirSync(path.join(scratch, n), { recursive: true });
    fs.writeFileSync(path.join(scratch, n, 'a.txt'), 'x');
  }
  w.age(scratch, 60 * 24 * 60);
  const base = { root: w.root, settings: installLeftoverSettings({}), guard: { keep: [], inUse: [], home: path.join(w.root, 'home') }, sandboxes: [], tempRoots: [] };
  const names = (l: { path: string }[]) => l.filter((x) => x.path.startsWith(scratch)).map((x) => path.basename(x.path)).sort();
  const p = await planInstallLeftovers({ ...base, ctx: { at: new Date().toISOString(), open: ['w200'], closed: ['w100'] } } as unknown as Parameters<typeof planInstallLeftovers>[0]);
  assert.deepEqual(names(p.items), ['w100-closed']);
  assert.deepEqual(names(p.listed), ['w100-w300-both', 'w300-unknown']);
  const none = await planInstallLeftovers(base as unknown as Parameters<typeof planInstallLeftovers>[0]);
  assert.deepEqual(names(none.items), [], 'with no word from the portal, none goes');
});

test('w11545: an agent that runs or waits here for another portal keeps its FFU slot, however long it idles', (t) => {
  const { root, remote } = slotWorld(t);
  assert.equal(takeSlot(at(root, 'a04b9811', NOW), { branch: 'feat', remote }), 'slot1');
  const later = at(root, 'bbbb2222', NOW + 5 * 24 * 3600_000, { max: 1, live: ['bbbb2222', 'a04b9811'], owners: { bbbb2222: own('active') } });
  Object.assign(later.facts!, { known: ['bbbb2222'] });
  assert.match(slotFree(later, readSlotState(root).slots[0]!).why, /not known to this computer's portal/, 'it runs here, unlisted');
  Object.assign(later.facts!, { live: ['bbbb2222'], resumable: ['a04b9811'] });
  assert.match(slotFree(later, readSlotState(root).slots[0]!).why, /not known to this computer's portal/, 'it has requests in both portals');
  Object.assign(later.facts!, { known: ['bbbb2222', 'a04b9811'], live: ['bbbb2222', 'a04b9811'] });
  assert.doesNotMatch(slotFree(later, readSlotState(root).slots[0]!).why, /not known/, 'the control: this portal\'s own is judged by the idle limits');
});

test("w11545: a worktree in the temp folder of a worker this portal does not know stays; a known one's goes", async (t) => {
  const w = place(t);
  const main = clone(w, '04aee803', 'clean').clone;
  const trees = ['9f5a37ab', 'e3fcc507'].map((id) => {
    const p = path.join(w.folder(id), 'wt');
    git(main, 'worktree', 'add', '-q', '--detach', p);
    return p;
  });
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(w.root, 'home'), workerTemps: { roots: [w.temp], known: (id) => id !== 'e3fcc507' } };
  const p = await planWorktrees({ clones: [main], sandboxes: [], busy: [], relax: [], guard, procs: [], now: Date.now() + 90 * 24 * 60 * MIN });
  assert.deepEqual(p.items.map((i) => fs.realpathSync(i.path)), [fs.realpathSync(trees[0]!)]);
  assert.ok(p.listed.some((l) => /e3fcc507 is not known/.test(l.why)));
});

test('w11545: the time of the split is its report\'s; a portal never split has none', (t) => {
  const w = place(t);
  assert.equal(splitTime(w.root), undefined);
  fs.writeFileSync(path.join(w.root, H4_REPORT), 'x');
  assert.equal(splitTime(w.root), fs.statSync(path.join(w.root, H4_REPORT)).mtimeMs);
});

test('w11545: an agent its portal removed while this computer was offline is stopped at the next welcome, also after a restart here', (t) => {
  const w = place(t);
  w.folder('e3fcc507');
  const d = daemon(t, w.root, [], 'on');
  const gone = agent(d, 'e3fcc507', true);
  const moved = agent(d, 'a04b9811', true);
  (d as unknown as { onMessage(m: unknown): void }).onMessage({ type: 'welcome', machineId: 'w11545-box', maxSessions: 4, sessions: [], resumable: [], owners: {}, removed: ['e3fcc507'] });
  assert.deepEqual([gone.stopped, moved.stopped], [1, 0], 'only the one the portal says it removed');
  assert.equal((d as unknown as { hostStranger(id: string): string | undefined }).hostStranger('e3fcc507'), undefined, 'a host that hangs is ended too');
  assert.deepEqual(d.cleanupFacts().known, [], 'and what it left is still not judged finished');
});

test("w11545: removing a worker whose requests are partly in another portal keeps its temp folder; a known one's goes", async (t) => {
  const w = place(t);
  const part = w.folder('e3fcc507');
  const mine = w.folder('04aee803');
  const d = daemon(t, w.root, ['e3fcc507', '04aee803'], 'on');
  d.partKnown = new Set(['e3fcc507']);
  Object.assign(d, { freshProcs: async () => [] }); // `ps` is refused in some workers' sandboxes
  (d as unknown as { ensureBashTmp(): Promise<void> }).ensureBashTmp = async () => undefined;
  for (const sessionId of ['e3fcc507', '04aee803']) (d as unknown as { onMessage(m: unknown): void }).onMessage({ type: 'remove', sessionId });
  for (let i = 0; i < 500 && fs.existsSync(mine); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([fs.existsSync(part), fs.existsSync(mine)], [true, false]);
});

test('w11545: a host of an unknown worker that this daemon could not take over holds its sandbox', (t) => {
  const w = place(t);
  const d = daemon(t, w.root, ['04aee803'], 'on') as unknown as { hostsRoot: string; lingeringHosts(): { sessionId: string; sandbox?: string }[] };
  for (const [id, pid] of [['e3fcc507', process.pid], ['04aee803', process.pid], ['a04b9811', 2 ** 30]] as const) {
    const dir = path.join(d.hostsRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'host.json'), JSON.stringify({ hostProtocol: 0, pid, startedAt: new Date().toISOString() }));
    fs.writeFileSync(path.join(dir, 'place.json'), JSON.stringify({ sandbox: 'agent3' }));
  }
  assert.deepEqual(d.lingeringHosts().map((h) => [h.sessionId, h.sandbox]), [['e3fcc507', 'agent3']], 'not a known one (the watch ends it), nor one that is gone');
});

test('w11545: the portal remembers whom it removed on a computer and says so at each welcome', () => {
  const m = { id: 'box', sessionIds: ['04aee803', 'e3fcc507'], sandboxes: [], removedSessions: ['a04b9811'] } as unknown as Machine;
  const store = { machines: new Map([['box', m]]), sessions: new Map([['04aee803', { id: '04aee803' }]]), putMachine: () => undefined, lastSeq: () => 0, work: new Map() };
  const mgr = Object.assign(Object.create(MachineManager.prototype) as object, {
    store, liveRemoteIds: new Set(), sentResumable: new Map(), resumableNow: () => ({ ids: [], wakes: {}, owners: {}, mayReturn: [], saidDone: [], ffuQueued: [], key: '' }),
  }) as unknown as { forget(s: unknown): void; welcomeOf(m: Machine): { removed?: string[]; sessions: { id: string }[] } };
  mgr.forget({ info: { id: 'e3fcc507', machineId: 'box' } });
  assert.deepEqual(m.sessionIds, ['04aee803']);
  const said = mgr.welcomeOf(m);
  assert.deepEqual(said.removed, ['a04b9811', 'e3fcc507']);
  assert.deepEqual(said.sessions.map((s) => s.id), ['04aee803']);
});

test("w11194: the packer never packs the folder of a worker this portal does not know, or knows in part, and none on stale-output dry-run, whatever the pass", async (t) => {
  const w = place(t);
  const all = ['b27e1b00', 'a04b9811', '238732e7'];
  const dirs = new Map(all.map((id) => [id, w.folder(id)]));
  // Past the 48 hours without a write, so also past the 24 of a low disk. A file's own change time cannot be set back.
  const real = Date.now;
  t.mock.method(Date, 'now', () => real.call(Date) + 72 * 3600_000);
  const d = daemon(t, w.root, ['b27e1b00', '238732e7'], 'dry-run') as Inner & { packClosedTemp(low: boolean, dryRun?: boolean): Promise<{ path: string }[]>; folderUser: () => Promise<undefined> };
  // Its worker has counted as closed for the 30 minutes (w11194).
  (d as unknown as { closedSince: object }).closedSince = { note: () => undefined, drop: () => undefined, closedMs: () => 72 * 3600_000 };
  d.partKnown = new Set(['238732e7']);
  // Its link is up (w11194: a cut one packs nothing).
  const link = { readyState: 1, bufferedAmount: 0, send: () => undefined, close: () => undefined, terminate: () => undefined, on: () => undefined, once: () => undefined, removeAllListeners: () => undefined };
  Object.assign(d, { ws: link, welcomedLink: link });
  d.folderUser = async () => undefined;
  const store = path.join(w.root, 'backups', 'closed-temp');
  const packed = () => (fs.existsSync(store) ? fs.readdirSync(store) : []);
  // The hourly pass, then a low-space one (a critical, asked-for or make-room pass is one of the two).
  for (const low of [false, true]) {
    assert.deepEqual(await d.packClosedTemp(low), [], `dry-run, low ${low}`);
    assert.deepEqual(packed(), []);
  }
  for (const dir of dirs.values()) assert.ok(fs.existsSync(path.join(dir, 'node-compile-cache', 'a')), dir);
  // The switch on: the control, a known and finished worker's folder, goes; the other two stay.
  d.cleanupSettings = { ...d.cleanupSettings, staleOutput: { mode: 'on' } };
  (d as unknown as { packSeen: Map<string, unknown> }).packSeen.clear();
  assert.deepEqual((await d.packClosedTemp(false)).map((x) => path.basename(x.path)), ['ffa-b27e1b00']);
  assert.deepEqual(await d.packClosedTemp(true), []);
  assert.equal(packed().length, 1);
  assert.match(packed()[0]!, /^ffa-b27e1b00-/);
  for (const id of ['a04b9811', '238732e7']) assert.ok(fs.existsSync(path.join(dirs.get(id)!, 'node-compile-cache', 'a')), id);
});

test('w11563: a worker both portals have on record, closed in this one, loses its folder to no clean-up pass with every switch on', async (t) => {
  const w = place(t);
  const shared = w.folder('6bb027be');
  const own = w.folder('b27e1b00');
  const d = daemon(t, w.root, ['6bb027be', 'b27e1b00'], 'on');
  const plan = (guard: CleanupGuard, over: object) =>
    planInstallLeftovers({ root: w.root, sandboxes: [], tempRoots: [w.temp], guard, procs: [], settings: installLeftoverSettings({}), self: [1], ...over });
  const passes = [{}, { low: true }, { low: true, critical: true }, { scope: 'cargo-cap' }];
  assert.deepEqual(ids(d.closedSessionDirs()), ['6bb027be', 'b27e1b00'], 'the control: without the mark it counts as closed');

  d.partKnown = new Set(['6bb027be']);
  d.saidDone = new Set(['6bb027be']);
  assert.deepEqual(ids(d.closedSessionDirs()), ['b27e1b00']);
  const guard = d.cleanupGuard();
  for (const over of passes) {
    // Also when a list made before the mark still names it.
    const p = await plan(guard, { closed: [shared, own], saidDone: [shared], ...over });
    assert.deepEqual(p.items.filter((i) => i.path.startsWith(shared)), [], JSON.stringify(over));
  }
  for (const rule of ['closed-session-temp', 'stopped-session-temp', 'session-end-temp', 'ffclean-leftover']) {
    const ran = await runCleanup([{ path: shared, why: 'x', rule, base: w.temp } as unknown as CleanupItem], guard);
    assert.deepEqual(ran.removed, [], rule);
  }
  assert.ok(fs.existsSync(path.join(shared, 'node-compile-cache', 'a')));
  const p = await plan(guard, { closed: d.closedSessionDirs() });
  assert.deepEqual((await runCleanup(p.items, guard)).removed.map((r) => r.path), [own], 'the control: its own finished worker');
});
