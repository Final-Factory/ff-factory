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
import { closedWorkWhy, neverDelete, runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { judgeSession, judgeWithGit, type CleanupFacts } from './cleanupFolders.ts';
import { at, own, world as slotWorld, NOW } from './ffuSlotsTestKit.ts';
import { installLeftoverSettings, planInstallLeftovers } from './installLeftovers.ts';
import { removeTree } from './renameAway.ts';
import { splitWorkers } from './splitWorkers.ts';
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
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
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
    for (const p of [dir, path.join(dir, 'notes.txt'), `${dir}.ffclean-1766700000000`]) assert.match(neverDelete(p, guard) ?? '', /is not known to this computer's portal/, p);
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
  assert.equal(d.cleanupFacts().known, undefined);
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
  assert.ok(fs.existsSync(path.join(plain, 'notes.txt')));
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
  const gone = (['clean', 'ignored'] as const).map((s, i) => ({ s, ...clone(w, `0000cc0${i}`, s) }));
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(w.root, 'home'), resumable: [], workerTemps: { roots: [w.temp], known: () => true } };
  const facts = { at: new Date(Date.now() + 1000).toISOString(), connected: true, root: w.root, tempRoot: w.temp, sandboxes: [], live: [], resumable: [], owners: {}, open: [], closed: [], contextAt: new Date().toISOString(), known: [...kept, ...gone].map((x) => ids([x.dir])[0]!) } as CleanupFacts;
  const ctx = { host: 'x', alive: () => false, procs: [] as string[] };
  // ff-leftovers' rule.
  for (const k of kept) assert.equal((await judgeWithGit(k.dir, facts, Date.now(), ctx)).verdict, 'keep', k.s);
  for (const g of gone) assert.equal((await judgeWithGit(g.dir, facts, Date.now(), ctx)).verdict, 'delete', g.s);
  // The 30-minute rule of the daemon's pass (w3656). The reads above may have touched the clones.
  for (const x of [...kept, ...gone]) w.age(x.dir);
  const p = await planInstallLeftovers({ root: w.root, sandboxes: [], tempRoots: [w.temp], guard, procs: [], settings: installLeftoverSettings({}), self: [1], closed: [...kept, ...gone].map((x) => x.dir), scope: 'cargo-cap' });
  for (const k of kept) assert.match(p.listed.find((l) => l.path === k.clone)?.why ?? '', k.s === 'broken' ? /could not be read/ : /1 uncommitted change/, k.s);
  await runCleanup(p.items, guard);
  for (const k of kept) assert.ok(fs.existsSync(path.join(k.clone, 'a.txt')), k.s);
  for (const g of gone) assert.ok(!fs.existsSync(g.dir), g.s);
});

test('w11545: a git that runs out of time keeps the clone', async (t) => {
  const w = place(t);
  const c = clone(w, '0000dd01', 'clean');
  assert.equal(await closedWorkWhy(c.clone, 60_000), undefined, 'the control');
  assert.ok(await closedWorkWhy(c.clone, 1), 'no answer in time is work');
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
