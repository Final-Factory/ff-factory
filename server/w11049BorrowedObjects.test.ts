/** w11049: no clean-up rule removes a repository that a clone staying behind borrows its git objects from. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Borrowers, gitWalk, lenders } from './borrowers.ts';
import { runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers } from './installLeftovers.ts';
import { runOwnLeftovers } from './ownLeftovers.ts';
import { LightFolders } from '../machine/lightFolders.ts';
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
  let at = 0;
  assert.match((await gitWalk([w.install], { ms: 60_000, now: () => (at += 40_000) })).cut!, /took over 1 min/);
});

test('w11049: an unreadable folder makes it unknown', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const w = place(t);
  const shut = path.join(w.other, 'shut');
  fs.mkdirSync(shut);
  fs.chmodSync(shut, 0);
  const b = await w.borrowers.of(w.lender).finally(() => fs.chmodSync(shut, 0o755));
  assert.match(b!.why, /shut could not be read/);
});

test('w11049: the install folder is looked through once for all items, and again after ten minutes', async (t) => {
  const w = place(t);
  let looks = 0;
  let now = 0;
  const b = new Borrowers({ roots: () => [w.install, w.session], now: () => now, walk: (tops, o) => (looks++, assert.equal(tops.length, 1), gitWalk(tops, o)) });
  await Promise.all([b.of(w.lender), b.of(w.session)]);
  await b.of(w.lender);
  assert.equal(looks, 1);
  now = 11 * 60_000;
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
  assert.equal(await w.borrowers.of(w.lender), undefined);
});

test('w11049: FF Factory\'s own leftovers and a light folder keep a lender too', async (t) => {
  const w = place(t);
  const b = borrow(w.lender, path.join(w.other, 'b'));
  const run = await runOwnLeftovers({ items: [{ path: w.lender, rule: 'old-worktree', why: 'test' }], listed: [] } as Parameters<typeof runOwnLeftovers>[0], async () => undefined, undefined, w.borrowers);
  assert.match(run.failed[0]!.why, /borrows its git objects/);

  const boxes = path.join(w.install, 'sandboxes');
  const light = new LightFolders({ root: () => boxes, places: async () => [], borrowers: w.borrowers });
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
  assert.match(src, /await sweepClosedClones\(\{[\s\S]{0,3000}borrowers: this\.borrowers/);
});
