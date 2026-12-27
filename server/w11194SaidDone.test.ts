/** w11194: the temp folder of a worker that was told it is erased after its DONE, and said DONE itself, goes with no check for unsaved work. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Borrowers } from './borrowers.ts';
import { planCleanup, runCleanup, type CleanupGuard } from './cleanup.ts';
import { installLeftoverSettings, planInstallLeftovers, type ProcLite } from './installLeftovers.ts';
import { removeTree } from './renameAway.ts';
import { ERASE_AFTER_MS, mayErase, SAID_DONE_MS } from './saidDone.ts';
import { NO_CONFIG } from './testGitConfig.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
/** The daemon's question, answered: nobody uses it and its worker is not back. */
const free = async () => undefined;
const who = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
// No background maintenance: its .git/objects/maintenance.lock went away under age()'s walk in CI (ENOENT, w11541).
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...a], { cwd, env: { ...process.env, ...who, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function world(t: TestContext) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ff-saiddone-'));
  t.after(() => removeTree(root));
  const temp = path.join(root, 'tmp');
  fs.mkdirSync(temp);
  const age = (p: string, min: number) => {
    const at = new Date(Date.now() - min * MIN);
    for (const n of [...fs.readdirSync(p, { recursive: true }).map(String), '']) fs.lutimesSync(path.join(p, n), at, at);
  };
  /** A worker's folder with a clone holding a commit on no remote and an uncommitted file. */
  const session = (id: string, min = 45) => {
    const dir = path.join(temp, `ffa-${id}`);
    const clone = path.join(dir, 'clone');
    fs.mkdirSync(clone, { recursive: true });
    git(clone, 'init', '-q', '-b', 'main');
    git(clone, 'commit', '-q', '--allow-empty', '-m', 'unpushed work');
    fs.writeFileSync(path.join(clone, 'edit.txt'), 'x');
    age(dir, min);
    return { dir, clone };
  };
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(root, 'home'), resumable: [], borrowers: new Borrowers({ roots: () => [root] }) };
  const plan = (closed: string[], saidDone?: string[], procs: ProcLite[] = []) =>
    planInstallLeftovers({ root, sandboxes: [], tempRoots: [temp], guard, procs, settings: installLeftoverSettings({}), self: [1], closed, saidDone, scope: 'cargo-cap' });
  return { root, temp, age, session, guard, plan };
}

test('w11194: a worker that said DONE itself loses its whole folder, unpushed work in it too; one that did not keeps it', async (t) => {
  const w = world(t);
  const said = w.session('0000aa01');
  const not = w.session('0000aa02');
  const p = await w.plan([said.dir, not.dir], [said.dir]);
  const whole = p.items.filter((i) => i.saidDone);
  assert.deepEqual(whole.map((i) => i.path), [said.dir]);
  assert.match(whole[0]!.why, /said DONE itself/);
  await runCleanup(p.items, w.guard, free);
  assert.ok(!fs.existsSync(said.dir), 'erased');
  assert.ok(fs.existsSync(path.join(not.clone, '.git', 'HEAD')), 'the clone of the worker that said nothing keeps the check');
});

test('w11194: a portal that names none, or one said DONE that is not closed, changes nothing', async (t) => {
  const w = world(t);
  const s = w.session('0000ab01');
  const before = await w.plan([s.dir]);
  assert.ok(!before.items.some((i) => i.path === s.dir || i.path.startsWith(s.clone) || i.saidDone), 'an older portal: the clone is kept');
  assert.deepEqual((await w.plan([], [s.dir])).items, [], 'not closed: not even looked at');
});

test('w11194: written in the last 30 minutes, or used by a process: the folder waits', async (t) => {
  const w = world(t);
  const s = w.session('0000ac01');
  const proc = { pid: 42, ppid: 1, cmd: `cargo build --target-dir ${path.join(s.dir, 'target')}` } as ProcLite;
  assert.deepEqual((await w.plan([s.dir], [s.dir], [proc])).items, [], 'a process names it');
  const now = new Date();
  fs.utimesSync(path.join(s.clone, 'edit.txt'), now, now);
  assert.ok(!(await w.plan([s.dir], [s.dir])).items.some((i) => i.path === s.dir || s.clone.startsWith(i.path)), 'its clone was just written');
});

test('w11194: a clone another live clone borrows from, or whose worktree is elsewhere, is never erased', async (t) => {
  const w = world(t);
  const lender = w.session('0000ad01');
  const live = path.join(w.temp, 'ffa-0000ad02');
  fs.mkdirSync(live);
  git(live, 'clone', '-q', '--shared', lender.clone, 'borrower');
  const main = w.session('0000ad03');
  git(main.clone, 'worktree', 'add', '-q', path.join(live, 'tree'), '-b', 'side');
  w.age(lender.dir, 45);
  w.age(main.dir, 45);
  const p = await w.plan([lender.dir, main.dir], [lender.dir, main.dir]);
  const run = await runCleanup(p.items, w.guard, free);
  assert.ok(fs.existsSync(path.join(lender.clone, '.git', 'HEAD')), 'the lender stays');
  assert.ok(fs.existsSync(path.join(main.clone, '.git', 'HEAD')), 'the owner of the worktree stays');
  assert.equal(git(path.join(live, 'borrower'), 'log', '--format=%s'), 'unpushed work');
  assert.equal(git(path.join(live, 'tree'), 'log', '--format=%s'), 'unpushed work');
  assert.ok(run.failed.length >= 2 && run.failed.every((f) => f.why), JSON.stringify(run.failed));
});

test('w11194: a worker resumed between the plan and the delete gets its folder back whole', async (t) => {
  const w = world(t);
  const s = w.session('0000ae01');
  const p = await w.plan([s.dir], [s.dir]);
  const asked: (string | undefined)[] = [];
  const run = await runCleanup(p.items, w.guard, async (it) => {
    asked.push(it.movedTo);
    return it.movedTo ? 'its session was resumed' : undefined;
  });
  assert.ok(asked.length >= 2 && asked.at(-1), 'asked before the rename and again after it');
  assert.equal(git(s.clone, 'log', '--format=%s'), 'unpushed work');
  assert.equal(fs.readFileSync(path.join(s.clone, 'edit.txt'), 'utf8'), 'x');
  assert.match(run.failed[0]!.why, /resumed/);
});

test('w11194: several erased folders share the first walk for new clones, and each has one of its own after its rename', async (t) => {
  const w = world(t);
  const dirs = ['0000af01', '0000af02', '0000af03'].map((id) => w.session(id).dir);
  const other = w.session('0000af09').clone;
  let listed = 0;
  const borrowers = new Borrowers({
    roots: () => [w.root],
    readdir: async (d) => {
      if (path.resolve(d) === w.root) listed++;
      return fs.promises.readdir(d, { withFileTypes: true });
    },
  });
  const p = await w.plan(dirs, dirs);
  await runCleanup(p.items, { ...w.guard, borrowers }, free);
  assert.deepEqual(dirs.filter((d) => fs.existsSync(d)), []);
  assert.ok(fs.existsSync(other));
  assert.ok(listed <= 5, `the look, one walk for the three and one each, not two each: ${listed}`);
});

test('w11194: who may be erased: told so, its own DONE on every request, all closed as done, lately', () => {
  const at = '2026-12-25T20:00:00.000Z';
  const now = Date.parse(at) + ERASE_AFTER_MS;
  const s = { id: 's1', kind: 'worker', eraseTold: true, saidDone: { at, on: ['w1', 'w2'] } } as Pick<SessionInfo, 'id' | 'kind' | 'eraseTold' | 'saidDone'>;
  const item = (id: string, over: object = {}) => ({ id, status: 'done', sessionIds: ['s1'], done: { s1: { at } }, ...over }) as unknown as WorkItem;
  const ask = (over: object = {}, who: object = {}, when = now) => mayErase({ ...s, ...who }, new Map([['w1', item('w1')], ['w2', item('w2', over)]]), when);
  assert.equal(ask(), true);
  for (const status of ['cancelled', 'rejected', 'active', 'blocked', 'question', 'stalled', 'merged']) assert.equal(ask({ status }), false, status);
  assert.equal(ask({ done: {} }), false, 'closed without its own DONE');
  assert.equal(ask({ movedOff: { s1: { at } } }), false, 'moved off it');
  assert.equal(ask({ done: { s1: { at, refused: true } } }), false, 'its DONE was refused');
  assert.equal(ask({}, {}, now - 1), false, 'under 30 minutes after it');
  assert.equal(ask({}, { turnOpenSince: at }), false, 'in a turn again');
  assert.equal(ask({}, { eraseTold: undefined }), false, 'never told');
  assert.equal(ask({}, { saidDone: undefined }), false, 'its last turn said no DONE');
  assert.equal(ask({}, { kind: 'standing' }), false, 'no worker');
  assert.equal(ask({}, {}, now + SAID_DONE_MS), false, 'a week later');
  assert.equal(mayErase(s, new Map([['w1', item('w1')]]), now), false, 'a request the ledger no longer holds');
  assert.equal(mayErase(undefined, new Map(), now), false);
});

test('w11194: while one folder in it is written to, all of it stays, the unpushed clone beside it too', async (t) => {
  const w = world(t);
  const s = w.session('0000b001');
  fs.mkdirSync(path.join(s.dir, 'run'));
  fs.writeFileSync(path.join(s.dir, 'run', 'log'), 'x');
  const p = await w.plan([s.dir], [s.dir]);
  assert.deepEqual(p.items.map((i) => i.path), []);
  assert.equal(git(s.clone, 'log', '--format=%s'), 'unpushed work');
});

test('w11194: a clone that starts to borrow from it while another folder goes is seen', async (t) => {
  const w = world(t);
  const [one, two] = [w.session('0000b101'), w.session('0000b102')];
  const live = path.join(w.temp, 'ffa-0000b103');
  fs.mkdirSync(live);
  const p = await w.plan([one.dir, two.dir], [one.dir, two.dir]);
  await runCleanup(p.items, w.guard, async (it) => {
    // After the first walk, right before the second folder's rename.
    if (it.path === two.dir && !it.movedTo && !fs.existsSync(one.dir) && !fs.existsSync(path.join(live, 'b'))) git(live, 'clone', '-q', '--shared', two.clone, 'b');
    return undefined;
  });
  assert.ok(fs.existsSync(path.join(live, 'b')), 'the clone was made in the middle of the pass');
  assert.equal(git(path.join(live, 'b'), 'log', '--format=%s'), 'unpushed work');
  assert.ok(fs.existsSync(two.clone));
});

test('w11194: a worker whose start made its folder again finds the old content where it was', async (t) => {
  const w = world(t);
  for (const [id, own] of [['0000b201', undefined], ['0000b202', 'new'], ['0000b203', 'clone']] as const) {
    const s = w.session(id);
    const p = await w.plan([s.dir], [s.dir]);
    const run = await runCleanup(p.items, w.guard, async (it) => {
      if (!it.movedTo) return undefined;
      fs.mkdirSync(s.dir);
      if (own) fs.writeFileSync(path.join(s.dir, own), 'x');
      return 'its session was resumed';
    });
    const [n] = fs.readdirSync(s.dir).filter((x) => x.startsWith('before-clean-up-'));
    assert.equal(!!n, own === 'clone', run.failed[0]?.why);
    assert.equal(git(path.join(s.dir, n ?? '', 'clone'), 'log', '--format=%s'), 'unpushed work');
    assert.deepEqual(fs.readdirSync(w.temp).filter((x) => x.includes('ffclean')), []);
  }
});

test('w11194: with nobody to ask whether its worker is back, it stays', async (t) => {
  const w = world(t);
  const s = w.session('0000b301');
  const run = await runCleanup((await w.plan([s.dir], [s.dir])).items, w.guard);
  assert.ok(fs.existsSync(s.clone));
  assert.match(run.failed[0]!.why, /cannot be asked/);
});

test('w11194: a renamed copy that could not be put back waits as its worker\'s folder does, and for a clone that borrows from it', async (t) => {
  const w = world(t);
  const s = w.session('0000b401');
  const live = path.join(w.temp, 'ffa-0000b402');
  fs.mkdirSync(live);
  git(live, 'clone', '-q', '--shared', s.clone, 'b');
  // As a daemon stopped between the rename and the put-back leaves it.
  const copy = `${s.dir}.ffclean-1798000000000`;
  fs.renameSync(s.dir, copy);
  const rules = [{ id: 'x', what: 'x', dir: w.temp, names: ['ffa-*'], olderThanHours: 0 }];
  const inUse = { ...w.guard, inUse: [...w.guard.inUse, s.dir] };
  const planned = async (guard: CleanupGuard) => (await planCleanup({ rules, guard })).some((i) => i.path === copy);
  assert.ok(await planned(w.guard));
  const items = [{ path: copy, why: 'x', rule: 'leftover' }];
  await runCleanup(items, inUse, free);
  assert.ok(fs.existsSync(s.clone) && !fs.existsSync(copy), 'its worker is back: put back under its name');
  fs.renameSync(s.dir, copy);
  const run = await runCleanup(items, w.guard, free);
  assert.match(run.failed[0]?.why ?? '', /borrows.*put back/);
  assert.equal(git(path.join(live, 'b'), 'log', '--format=%s'), 'unpushed work', 'the clone that borrows works again');
  // Half removed: what the clone borrowed is gone already, so the rest goes too.
  const half = `${s.dir}.ffclean-1798000000001`;
  fs.cpSync(s.dir, half, { recursive: true });
  fs.rmSync(path.join(half, 'clone', '.git', 'objects'), { recursive: true, force: true });
  fs.renameSync(s.dir, copy);
  await runCleanup([{ path: half, why: 'x', rule: 'leftover' }], w.guard, free);
  assert.ok(!fs.existsSync(half));
  fs.rmSync(path.join(live, 'b'), { recursive: true, force: true });
  await runCleanup(items, { ...w.guard, borrowers: new Borrowers({ roots: () => [w.root] }) }, free);
  assert.ok(!fs.existsSync(copy), 'nobody needs it: it goes');
});
