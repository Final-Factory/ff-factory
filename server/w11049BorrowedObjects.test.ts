/** w11049: no clean-up rule removes a repository that a clone staying behind borrows its git objects from. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { borrowedBySaid, Borrowers, gitWalk, lenders } from './borrowers.ts';
import { judgeWithGit, type CleanupFacts } from './cleanupFolders.ts';
import { runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers } from './installLeftovers.ts';
import { runOwnLeftovers } from './ownLeftovers.ts';
import { sweepGitBashStray } from './gitBashPath.ts';
import { dependents } from '../machine/closedCloneRescue.ts';
import { dropRetiredSlots, readSlotState, releaseSlot, slotCheckout, slotDir, slotsReport, sweepSlots, takeSlot } from '../machine/ffuSlots.ts';
import { retiringSlotsOf } from '../machine/ffuSlotAutoSweep.ts';
import { deps as slotDeps, world } from './ffuSlotsTestKit.ts';
import { LightFolders, type GitRun } from '../machine/lightFolders.ts';
import { run as runProgram } from './proc.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** An install folder with a closed worker's `lender`, all of it pushed, and room beside it for what stays. */
function place(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11049-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const install = path.join(root, 'install');
  const session = path.join(install, 'tmp', 'ffa-0a1b2c3d');
  const other = path.join(install, 'tmp', 'ffa-9f8e7d6c');
  for (const d of [session, other, path.join(root, 'origin.git')]) fs.mkdirSync(d, { recursive: true });
  const origin = path.join(root, 'origin.git');
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const lender = path.join(session, 'lender');
  git(root, 'clone', '-q', origin, lender);
  fs.writeFileSync(path.join(lender, 'a.txt'), 'one\n');
  git(lender, 'add', '.');
  git(lender, 'commit', '-qm', 'one');
  git(lender, 'push', '-q', 'origin', 'HEAD:main');
  const borrowers = new Borrowers({ roots: () => [install] });
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(root, 'home'), borrowers };
  return { root, install, session, other, origin, lender, borrowers, guard };
}
/** A clone at `at` that borrows from `from`, with a commit nothing else has. */
function borrow(from: string, at: string, ...how: string[]): string {
  git(path.dirname(at), 'clone', '-q', ...(how.length ? how : ['--shared']), from, at);
  git(at, 'commit', '-q', '--allow-empty', '-m', 'unpushed work');
  return at;
}
const readable = (dir: string) => {
  try {
    git(dir, 'cat-file', '-p', 'HEAD~1^{tree}');
    return /unpushed work/.test(git(dir, 'log', '--format=%s'));
  } catch {
    return false;
  }
};
const item = (p: string): CleanupItem => ({ path: p, rule: 'closed-session', why: 'test' });

test('w11049: a closed worker\'s pushed clone stays while a clone elsewhere borrows from it, and goes once that one is gone', async (t) => {
  const w = place(t);
  const b = borrow(w.lender, path.join(w.other, 'borrower'));
  const plan = async () =>
    (
      await planInstallLeftovers({
        root: w.install, sandboxes: [], tempRoots: [path.join(w.install, 'tmp')], guard: w.guard, procs: [], skipFfuSlots: true, closed: [w.session],
        settings: INSTALL_LEFTOVER_DEFAULTS, now: Date.now() + 48 * 3_600_000,
      })
    ).items.filter((i) => i.path === w.session || i.path === w.lender);
  const planned = await plan();
  assert.ok(planned.length, 'judged alone, the lender counts as pushed');
  const run = await runCleanup(planned, w.guard);
  assert.ok(readable(b), 'the clone that stayed still reads its commits');
  assert.equal(run.removed.length, 0);
  assert.match(run.failed[0]!.why, /another clone borrows its git objects .*borrower/);

  fs.rmSync(b, { recursive: true, force: true, maxRetries: 5 });
  assert.equal((await runCleanup(await plan(), w.guard)).failed.length, 0);
  assert.ok(!fs.existsSync(w.lender));
});

for (const [name, make] of [
  ['--reference', (w: ReturnType<typeof place>, at: string) => borrow(w.origin, at, '--reference', w.lender)],
  ['a worktree', (w: ReturnType<typeof place>, at: string) => (git(w.lender, 'worktree', 'add', '-q', '-b', 'side', at), git(at, 'commit', '-q', '--allow-empty', '-m', 'unpushed work'), at)],
  ['a borrower of a borrower', (w: ReturnType<typeof place>, at: string) => borrow(borrow(w.lender, path.join(w.other, 'mid')), at)],
  ['inside a build folder', (w: ReturnType<typeof place>, at: string) => (fs.mkdirSync(path.join(at, 'target', 'x'), { recursive: true }), borrow(w.lender, path.join(at, 'target', 'x', 'c')))],
  ['a relative path', (w: ReturnType<typeof place>, at: string) => {
    borrow(w.lender, at);
    const objects = path.join(at, '.git', 'objects');
    fs.writeFileSync(path.join(objects, 'info', 'alternates'), `${path.relative(objects, path.join(w.lender, '.git', 'objects')).replaceAll('\\', '/')}\n`);
    return at;
  }],
  ['a quoted path', (w: ReturnType<typeof place>, at: string) => {
    borrow(w.lender, at);
    fs.writeFileSync(path.join(at, '.git', 'objects', 'info', 'alternates'), `"${path.join(w.lender, '.git', 'objects').replaceAll('\\', '/').replace('lender', '\\154ender')}"\n`);
    return at;
  }],
] as const)
  test(`w11049: the lender stays for ${name}`, async (t) => {
    const w = place(t);
    const b = make(w, path.join(w.other, 'b'));
    assert.ok(readable(b));
    const run = await runCleanup([item(w.session)], w.guard);
    assert.deepEqual(run.removed, []);
    assert.ok(readable(b));
  });

test('w11049: lender and borrower that both go still go, in either order; a borrower that stays keeps its lender', async (t) => {
  for (const turn of [false, true]) {
    const w = place(t);
    const b = borrow(w.lender, path.join(w.other, 'b'));
    const items = [item(w.lender), item(b)];
    const run = await runCleanup(turn ? items.reverse() : items, w.guard);
    assert.deepEqual(run.failed, []);
    assert.deepEqual([w.lender, b].map((p) => fs.existsSync(p)), [false, false]);
  }
  const w = place(t);
  const b = borrow(w.lender, path.join(w.other, 'b'));
  const run = await runCleanup([item(w.lender), item(b)], w.guard, async (it) => (it.path === b ? 'in use' : undefined));
  assert.deepEqual(run.removed, []);
  assert.deepEqual(run.failed.map((f) => f.path).sort(), [w.lender, b].sort());
  assert.ok(readable(b));
  // One folder with both in it.
  const both = place(t);
  borrow(both.lender, path.join(both.session, 'b'));
  assert.equal((await runCleanup([item(both.session)], both.guard)).removed.length, 1);
});

test('w11049: two clones that borrow from each other both stay', async (t) => {
  const w = place(t);
  const b = borrow(w.lender, path.join(w.other, 'b'));
  fs.writeFileSync(path.join(w.lender, '.git', 'objects', 'info', 'alternates'), `${path.join(b, '.git', 'objects')}\n`);
  const run = await runCleanup([item(w.lender), item(b)], w.guard);
  assert.deepEqual([run.removed.length, run.failed.length], [0, 2]);
});

test('w11049: when it cannot be told who borrows, a folder with a repository stays and says why; one without goes', async (t) => {
  const w = place(t);
  const plain = path.join(w.other, 'build');
  fs.mkdirSync(plain);
  const cut = new Borrowers({ roots: () => [w.install], walk: async () => ({ dirs: [], cut: 'X could not be read (EACCES)' }) });
  const run = await runCleanup([item(w.lender), item(plain)], { ...w.guard, borrowers: cut });
  assert.deepEqual(run.removed.map((r) => r.path), [plain]);
  assert.match(run.failed[0]!.why, /cannot be told whether another clone borrows .*X could not be read/);
  assert.match((await new Borrowers({ roots: () => [undefined] }).of(w.lender))!.why, /install folder is not known/);
  // A read that never answers holds neither the look nor what shares it.
  const real = (d: string) => fs.promises.readdir(d, { withFileTypes: true });
  const stuck = await gitWalk([w.install], { ms: 300, readdir: (d) => (d === w.other ? new Promise(() => {}) : real(d)) });
  assert.match(stuck.cut!, /took over 0.3 s/);
  assert.ok(stuck.dirs.includes(w.lender));
  let again = 0;
  assert.match((await gitWalk([w.install], { readdir: (d) => (d === w.other && again++, real(d)) })).cut!, /gives no answer/);
  assert.equal(again, 0, 'a read that has not answered is not asked again');
  // A mount whose program ended holds nothing, and must not stop the rest.
  const dead = path.join(w.session, 'mnt');
  fs.mkdirSync(dead);
  assert.equal((await gitWalk([w.session], { readdir: (d) => (d === dead ? Promise.reject(Object.assign(new Error('x'), { code: 'ENOTCONN' })) : real(d)) })).cut, undefined);
});

test('w11049: an unreadable folder makes it unknown', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const w = place(t);
  const shut = path.join(w.other, 'shut');
  fs.mkdirSync(shut);
  fs.chmodSync(shut, 0);
  const b = await w.borrowers.of(w.lender).finally(() => fs.chmodSync(shut, 0o755));
  assert.match(b!.why, /shut could not be read/);
});

test('w11049: the install folder is looked through once for all items, and again after two minutes', async (t) => {
  const w = place(t);
  let looks = 0;
  let now = 0;
  const b = new Borrowers({ roots: () => [w.install, w.session], now: () => now, walk: (tops, o) => (looks++, assert.equal(tops.length, 1), gitWalk(tops, o)) });
  await Promise.all([b.of(w.lender), b.of(w.session)]);
  await b.of(w.lender);
  assert.equal(looks, 1);
  now = 3 * 60_000;
  await b.of(w.lender);
  assert.equal(looks, 2);
});

test('w11049: an ordinary clone needs nothing of its remote; a partial clone does', async (t) => {
  const w = place(t);
  const plain = path.join(w.other, 'plain');
  git(w.other, 'clone', '-q', '--no-local', w.lender, plain);
  assert.deepEqual(await lenders(plain), []);
  assert.equal(await w.borrowers.of(w.lender), undefined);
  git(plain, 'config', 'remote.origin.promisor', 'true');
  assert.ok((await lenders(plain)).length);
});

test('w11049: Claude Code\'s copies for its diff view and folders on their way out hold no lender', async (t) => {
  const w = place(t);
  const diff = path.join(w.other, 'claude-1000', 'bash-edit-diff');
  fs.mkdirSync(diff, { recursive: true });
  borrow(w.lender, path.join(diff, '123-456'));
  fs.mkdirSync(path.join(w.other, 'x.ffclean-1'));
  borrow(w.lender, path.join(w.other, 'x.ffclean-1', 'c'));
  // Where a worker has its own temp folder there is no user id in the name (w10897: this kept beast/agent14).
  const own = path.join(w.other, 'claude', 'bash-edit-diff');
  fs.mkdirSync(own, { recursive: true });
  borrow(w.lender, path.join(own, '123-456'));
  assert.equal(await w.borrowers.of(w.lender), undefined);
  // Any other clone in that folder still borrows.
  borrow(w.lender, path.join(w.other, 'claude', 'mine'));
  assert.match((await new Borrowers({ roots: () => [w.install] }).of(w.lender))!.why, /borrows its git objects/);
});

test('w11049: FF Factory\'s own leftovers and a light folder keep a lender too', async (t) => {
  const w = place(t);
  const b = borrow(w.lender, path.join(w.other, 'b'));
  const run = await runOwnLeftovers({ items: [{ path: w.lender, rule: 'old-worktree', why: 'test' }], listed: [] } as Parameters<typeof runOwnLeftovers>[0], async () => undefined, undefined, w.borrowers);
  assert.match(run.failed[0]!.why, /borrows its git objects/);

  const boxes = path.join(w.install, 'sandboxes');
  // Its remote answers under a network address: one on this computer saves nothing (w11285).
  const asNetwork: GitRun = async (cwd, a, env) => (a[0] === 'remote' && a[1] === 'get-url' ? { code: 0, stdout: 'https://example.com/o/r.git\n', stderr: '' } : runProgram('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } }));
  const light = new LightFolders({ root: () => boxes, git: asNetwork, places: async () => [], borrowers: w.borrowers });
  fs.mkdirSync(boxes);
  light.create('agent1');
  const mine = path.join(boxes, 'agent-work', 'agent1', 'mine');
  fs.renameSync(w.lender, mine);
  fs.writeFileSync(path.join(b, '.git', 'objects', 'info', 'alternates'), `${path.join(mine, '.git', 'objects')}\n`);
  await assert.rejects(light.remove('agent1'), /delete refused: light folder agent1: another clone borrows/);
  assert.ok(readable(b));
  fs.rmSync(b, { recursive: true, force: true, maxRetries: 5 });
  assert.match(await light.remove('agent1'), /^Deleted light folder agent1/);
});

test('w11049: the daemon gives every delete rule the same look', () => {
  const src = fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8');
  assert.match(src, /new LightFolders\(\{[^\n]*borrowers: this\.borrowers/);
  assert.match(src, /cleanupGuard\(\): CleanupGuard \{[\s\S]{0,1200}borrowers: this\.borrowers/);
  assert.match(src, /runOwnLeftovers\([^\n]*this\.borrowers\)/);
  assert.match(src, /sweepGitBashStray\([^\n]*this\.borrowers\)/);
  assert.match(src, /dropRetiredSlots\([^\n]*this\.borrowers\)/);
  assert.match(src, /new Borrowers\(\{ roots: \(\) => \[this\.cfg\.root, this\.sandboxRoot\(\), \.\.\.this\.agentTempRoots\(\), [^\n]*gitBashStrayRoot\(/);
  assert.match(src, /sweepClosedClones\(\{[\s\S]{0,4000}borrowers: readsPlain\(this\.borrowers\)/);
  assert.match(src, /packClosedTemp\(\{[\s\S]{0,4000}borrowers: readsPlain\(this\.borrowers\)/);
});

const stays = async (w: ReturnType<typeof place>, p: string, b: string) => {
  assert.ok(readable(b), 'the fixture works');
  const run = await runCleanup([item(p)], w.guard);
  assert.deepEqual(run.removed, []);
  assert.ok(readable(b));
  return run.failed[0]!.why;
};
const linkDir = (to: string, at: string) => fs.symlinkSync(to, at, 'junction');

test('w11049: a clone made after the look is seen', async (t) => {
  const w = place(t);
  assert.equal(await w.borrowers.of(w.lender), undefined);
  const at = path.join(w.other, 'late');
  assert.match(await stays(w, w.lender, borrow(w.lender, at)), /late/);

  // Made again where another clone was at the look, and deep in Claude Code's scratchpad.
  for (const p of [at, path.join(w.other, 'claude-1000', 'slug', 'sess', 'scratchpad', 'c')]) {
    fs.rmSync(at, { recursive: true, force: true, maxRetries: 5 });
    fs.mkdirSync(path.dirname(p), { recursive: true });
    git(w.other, 'clone', '-q', '--no-local', w.lender, at);
    w.guard.borrowers = new Borrowers({ roots: () => [w.install] });
    assert.equal(await w.guard.borrowers.of(w.lender), undefined);
    fs.rmSync(at, { recursive: true, force: true, maxRetries: 5 });
    await stays(w, w.lender, borrow(w.lender, p));
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('w11049: a borrower behind a link is seen: a root that is a link in another root, and a linked folder outside', async (t) => {
  const w = place(t);
  const away = path.join(w.root, 'away');
  fs.mkdirSync(away);
  const boxes = path.join(w.install, 'sandboxes');
  linkDir(away, boxes);
  const deep = path.join(away, 'agent-work', 'agent1');
  fs.mkdirSync(deep, { recursive: true });
  const b = borrow(w.lender, path.join(deep, 'b'));
  w.guard.borrowers = new Borrowers({ roots: () => [w.install, boxes] });
  await stays(w, w.lender, b);

  const v = place(t);
  const out = path.join(v.root, 'out');
  fs.mkdirSync(out);
  const c = borrow(v.lender, path.join(out, 'c'));
  linkDir(out, path.join(v.other, 'link'));
  await stays(v, v.lender, c);
  // One that leads above the install folder is not walked.
  linkDir(v.root, path.join(v.other, 'up'));
  assert.ok(!(await gitWalk([v.install], { links: true })).dirs.includes(v.origin));
});

test('w11049: a lender in a build folder of its own borrower stays', async (t) => {
  const w = place(t);
  const target = path.join(w.other, 'proj', 'target');
  const proj = borrow(w.lender, path.join(w.other, 'proj'));
  fs.mkdirSync(target);
  git(target, 'clone', '-q', '--bare', '--no-local', w.lender, 'ref');
  fs.writeFileSync(path.join(proj, '.git', 'objects', 'info', 'alternates'), `${path.join(target, 'ref', 'objects')}\n`);
  await stays(w, target, proj);
});

test('w11049: on Linux, Repo and repo are two clones', { skip: process.platform !== 'linux' }, async (t) => {
  const w = place(t);
  await stays(w, w.lender, borrow(w.lender, path.join(w.session, 'LENDER')));
});

test('w11049: a worktree outside the install folder keeps its repository, its record alone does not', async (t) => {
  const w = place(t);
  const wt = path.join(w.root, 'elsewhere');
  git(w.lender, 'worktree', 'add', '-q', '-b', 'side', wt);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'unpushed work');
  assert.match(await stays(w, w.lender, wt), /elsewhere/);
  fs.rmSync(wt, { recursive: true, force: true, maxRetries: 5 });
  assert.equal(await w.borrowers.of(w.lender), undefined);
});

test('w11049: a worktree beside its repository goes with it, however its path is spelled', { skip: process.platform === 'win32' }, async (t) => {
  const w = place(t);
  git(w.lender, 'worktree', 'add', '-q', '-b', 'side', path.join(w.session, 'wt'));
  const other = path.join(w.root, 'spelled');
  fs.symlinkSync(w.session, other);
  fs.writeFileSync(path.join(w.lender, '.git', 'worktrees', 'wt', 'gitdir'), `${path.join(other, 'wt', '.git')}\n`);
  assert.equal(await w.borrowers.of(w.session), undefined);
});

test('w11049: a folder of objects alone, and a git folder inside a clone, are lenders too', async (t) => {
  const w = place(t);
  const pool = path.join(w.session, 'pool');
  fs.mkdirSync(pool);
  fs.cpSync(path.join(w.lender, '.git', 'objects'), path.join(pool, 'objects'), { recursive: true });
  const b = borrow(w.lender, path.join(w.other, 'b'));
  assert.ok(await w.borrowers.of(path.join(w.lender, '.git')));
  fs.writeFileSync(path.join(b, '.git', 'objects', 'info', 'alternates'), `${path.join(pool, 'objects')}\n`);
  await stays(w, pool, b);
});

test('w11049: one broken clone does not keep every folder', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const w = place(t);
  const zeroed = borrow(w.origin, path.join(w.other, 'zeroed'), '--no-local');
  fs.writeFileSync(path.join(zeroed, '.git', 'commondir'), Buffer.alloc(20));
  const shut = path.join(w.root, 'shut');
  fs.mkdirSync(path.join(shut, 'x'), { recursive: true });
  const b = borrow(w.origin, path.join(w.other, 'b'), '--no-local');
  fs.writeFileSync(path.join(b, '.git', 'objects', 'info', 'alternates'), `${path.join(shut, 'x')}\n`);
  const left = path.join(w.other, 'old.ffclean-1', 'in');
  fs.mkdirSync(left, { recursive: true });
  for (const d of [shut, left]) fs.chmodSync(d, 0);
  const said = await w.borrowers.of(w.lender).finally(() => [shut, left].forEach((d) => fs.chmodSync(d, 0o755)));
  assert.equal(said, undefined);
  // One whose own list cannot be read could borrow from anything.
  const own = path.join(b, '.git', 'objects', 'info', 'alternates');
  fs.chmodSync(own, 0);
  const why = (await new Borrowers({ roots: () => [w.install] }).of(w.lender))!.why;
  assert.match(why, /cannot be told .*[\\/]b could not be read/);
});

test('w11049: the stray temp folders and a retired slot ask too; a slot that lends goes back to its place', async (t) => {
  const w = place(t);
  const b = borrow(w.lender, path.join(w.other, 'b'));
  const stray = await sweepGitBashStray(path.dirname(w.session), w.root, (sid) => sid === '0a1b2c3d', false, w.borrowers);
  assert.deepEqual(stray.removed, []);
  assert.ok(readable(b));

  const slots = path.join(w.install, 'ffu-sandboxes');
  const was = path.join(slots, 'slot3');
  fs.mkdirSync(path.join(slots, 'retired'), { recursive: true });
  fs.renameSync(w.session, was);
  fs.mkdirSync(path.join(was, 'target'));
  fs.writeFileSync(path.join(b, '.git', 'objects', 'info', 'alternates'), `${path.join(was, 'lender', '.git', 'objects')}\n`);
  fs.renameSync(was, path.join(slots, 'retired', 'slot3-123'));
  const r = await dropRetiredSlots(w.install, undefined, w.borrowers);
  assert.deepEqual(r.gone, []);
  assert.match(r.failed[0]!, /slot3-123: another clone borrows/);
  assert.ok(readable(b));
  assert.ok(!fs.existsSync(path.join(was, 'target')));
  fs.rmSync(b, { recursive: true, force: true, maxRetries: 5 });
  await dropRetiredSlots(w.install, undefined, w.borrowers);
  assert.ok(fs.existsSync(was), 'only the locked sweep retires it again');
  fs.renameSync(was, path.join(slots, 'retired', 'slot3-9'));
  await dropRetiredSlots(w.install, undefined, { of: async () => ({ by: [], why: 'it cannot be told' }) });
  assert.ok(fs.existsSync(was), 'it goes back when it cannot be told, too');
  if (process.platform !== 'win32') {
    // The install folder may be reached through a link, while git records real paths.
    const link = path.join(w.root, 'linked');
    fs.symlinkSync(w.install, link);
    const e = borrow(path.join(was, 'lender'), path.join(w.other, 'e'));
    fs.renameSync(was, path.join(slots, 'retired', 'slot3-10'));
    const by = await new Borrowers({ roots: () => [link] }).of(path.join(link, 'ffu-sandboxes', 'retired', 'slot3-10'), path.join(link, 'ffu-sandboxes', 'slot3'));
    assert.equal(by?.by.length, 1);
    fs.renameSync(path.join(slots, 'retired', 'slot3-10'), was);
    fs.rmSync(e, { recursive: true, force: true, maxRetries: 5 });
  }

  // What is borrowed may be in the build output, and a worktree outside the install folder names the slot's old place.
  const store = path.join(was, 'target', 'lender');
  fs.mkdirSync(path.dirname(store));
  fs.renameSync(path.join(was, 'lender'), store);
  const c = borrow(store, path.join(w.other, 'c'));
  fs.renameSync(was, path.join(slots, 'retired', 'slot3-124'));
  w.guard.borrowers = new Borrowers({ roots: () => [w.install] });
  await dropRetiredSlots(w.install, undefined, w.guard.borrowers);
  assert.ok(readable(c));
  fs.rmSync(c, { recursive: true, force: true, maxRetries: 5 });
  const wt = path.join(w.root, 'outside-wt');
  git(store, 'worktree', 'add', '-q', '-b', 'side', wt);
  fs.renameSync(was, path.join(slots, 'retired', 'slot3-125'));
  w.guard.borrowers = new Borrowers({ roots: () => [w.install] });
  const r3 = await dropRetiredSlots(w.install, undefined, w.guard.borrowers);
  assert.deepEqual(r3.gone, []);
  assert.ok(git(wt, 'log', '-1', '--format=%H'), 'its repository is back where it looks for it');
});

test('w11049: a slot put back for a clone is retired again by the locked sweep alone, a day later, its work saved and never while held', async (t) => {
  const { root, remote } = world(t);
  const as = (s: string, max: number, days = 0) => Object.assign(slotDeps(root, s, { live: ['a', 'b', 'c'], max }), { procs: () => [] }, days ? { now: () => Date.now() + days * 86_400_000 } : {});
  for (const s of ['a', 'b', 'c']) takeSlot(as(s, 3), { remote });
  releaseSlot(as('c', 3), {});
  const listed = () => readSlotState(root).slots.map((s) => s.id);
  const was = slotDir(root, 'slot3');
  let lent = true;
  const borrowers = { of: async (p: string) => (lent && !p.endsWith('target') ? { by: ['x'], why: 'lent' } : undefined) };
  sweepSlots(as('', 2));
  await dropRetiredSlots(root, undefined, borrowers);
  assert.ok(fs.existsSync(was) && !listed().includes('slot3'));

  sweepSlots(as('', 2));
  assert.ok(fs.existsSync(was), 'not at every report');
  assert.deepEqual(retiringSlotsOf(slotsReport(as('', 2))).map((s) => s.id), []);
  assert.deepEqual(retiringSlotsOf(slotsReport(as('', 2, 2))).map((s) => s.id), ['slot3'], 'the report names it, so a sweep starts');
  const state = path.join(root, 'ffu-sandboxes', 'slots.json');
  const text = fs.readFileSync(state, 'utf8');
  fs.writeFileSync(state, text.slice(0, 20));
  try {
    sweepSlots(as('', 2, 2));
  } catch {} // it may refuse
  assert.ok(fs.existsSync(was), 'nor while the list cannot be read');
  fs.writeFileSync(state, text);
  sweepSlots(Object.assign(as('', 2, 2), { procs: () => undefined }));
  assert.ok(fs.existsSync(was), 'nor while the processes cannot be read');

  // Commits made there since are saved first.
  const wt = slotCheckout(root, 'slot3');
  git(wt, 'checkout', '-q', '-b', 'wip');
  fs.writeFileSync(path.join(wt, 'late'), 'late');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'late');
  const sha = git(wt, 'rev-parse', 'HEAD').trim();
  lent = false;
  const d = as('', 2, 2);
  sweepSlots(d);
  assert.ok(!fs.existsSync(was), d.said.join(''));
  assert.ok(readSlotState(root).rescues?.some((r) => r.sha === sha), 'its commit is on a rescue branch');

  // Taken again: the mark goes with the take, so a lost list cannot make it look like one that only lends.
  takeSlot(as('c', 3), { remote });
  releaseSlot(as('c', 3), {});
  lent = true;
  sweepSlots(as('', 2));
  await dropRetiredSlots(root, undefined, borrowers);
  assert.equal(takeSlot(as('c', 3), { remote }), 'slot3');
  assert.deepEqual(fs.readdirSync(was).filter((n) => n.startsWith('ff-retired')), []);
});

test('w11049: the rescue of a closed worker\'s clone counts borrowers and remotes, and passes over what is on its way out', async (t) => {
  const w = place(t);
  const b = borrow(w.lender, path.join(w.other, 'b'));
  const remote = path.join(w.other, 'remote');
  git(w.other, 'clone', '-q', '--no-local', w.lender, remote);
  const doomed = path.join(w.other, 'c.ffclean-1');
  borrow(w.lender, doomed);
  assert.deepEqual(await dependents(w.lender, [w.lender, b, remote, doomed]), [b, remote]);
});

for (const [name, make] of [
  ['a submodule', (w: ReturnType<typeof place>, at: string) => {
    git(w.other, 'clone', '-q', w.origin, at);
    const sub = path.join(at, '.git', 'modules', 'dep');
    git(w.other, 'clone', '-q', '--bare', '--shared', w.lender, sub);
    return sub;
  }],
  ['a bare repository', (w: ReturnType<typeof place>, at: string) => (git(w.other, 'clone', '-q', '--bare', '--shared', w.lender, at), at)],
  ['a linked objects folder', (w: ReturnType<typeof place>, at: string) => {
    git(w.other, 'clone', '-q', w.origin, at);
    fs.rmSync(path.join(at, '.git', 'objects'), { recursive: true });
    linkDir(path.join(w.lender, '.git', 'objects'), path.join(at, '.git', 'objects'));
    return at;
  }],
] as const)
  test(`w11049: ${name} that borrows keeps its lender`, async (t) => {
    const w = place(t);
    const b = make(w, path.join(w.other, 'b'));
    assert.match(git(b, 'cat-file', '-t', 'HEAD^{tree}'), /tree/);
    const run = await runCleanup([{ ...item(w.session), rule: 'session-end-temp' as CleanupItem['rule'] }], w.guard);
    assert.deepEqual(run.removed, []);
    assert.match(git(b, 'cat-file', '-t', 'HEAD^{tree}'), /tree/);
  });

test("w11176: ff-leftovers says KEEP, with the pass's reason, for what the pass keeps for a borrowing clone", async (t) => {
  const w = place(t);
  const plain = path.join(w.install, 'tmp', 'ffa-1b2c3d4e');
  fs.mkdirSync(plain);
  const facts = (over: Partial<CleanupFacts>): CleanupFacts => ({ at: new Date(Date.now() + 1000).toISOString(), connected: true, root: w.install, tempRoot: path.join(w.install, 'tmp'), sandboxes: [], live: [], resumable: [], known: ['1b2c3d4e', path.basename(w.session).slice(4)], owners: {}, open: [], closed: [], ...over });
  const ctx = { host: 'x', alive: () => false, procs: [] as string[] };
  const ask = (p: string, borrowed?: CleanupFacts['borrowed']) => judgeWithGit(p, facts({ borrowed }), Date.now(), ctx);
  assert.equal((await ask(w.session)).verdict, 'delete', 'before the first look since the daemon started: as before');

  const b = borrow(w.lender, path.join(w.other, 'borrower'));
  assert.equal(w.borrowers.said, undefined);
  const pass = (await w.borrowers.of(w.session))!.why;
  // As the facts file carries it.
  const said = JSON.parse(JSON.stringify(w.borrowers.said));
  const row = await ask(w.session, said);
  assert.equal(row.verdict, 'keep');
  assert.ok(row.why.startsWith(pass), `${row.why} / ${pass}`);
  assert.equal(await borrowedBySaid(w.other, said), undefined, 'the clone that borrows lends to none');

  // The look could not read everything: whatever holds a repository stays, as in the pass, and nothing else does.
  const cut = { pairs: [], cut: 'X could not be read (EPERM)' };
  assert.match((await ask(w.session, cut)).why, /^it cannot be told whether another clone borrows its git objects: X could not be read/);
  assert.equal((await ask(plain, cut)).verdict, 'delete');

  // The clone that borrowed is gone since the look.
  fs.rmSync(b, { recursive: true, force: true, maxRetries: 5 });
  assert.equal((await ask(w.session, said)).verdict, 'delete');
});
