/** w11008: rare repositories at any depth: found, kept from the age rules, and from the clean-up of closed and finished workers (split from w11008RareClones.test.ts, w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { planCleanup, reposUnder, unpushedWorkWhy, type CleanupGuard } from '../server/cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, finishedBulkIn, planInstallLeftovers } from '../server/installLeftovers.ts';
import { gitKeeps } from '../server/cleanupFolders.ts';
import { REAL, both, git, pushed, repo, session } from './test/rareClones.fixtures.ts';

test('w11008: reposUnder finds a repository at any depth, in any folder, and one without a working tree', async (t) => {
  const s = session(t);
  const deep = repo(path.join(s, 'x', 'a', 'b', 'c', 'd', 'e', 'node_modules', 'Library', 'proto'));
  const bare = path.join(s, 'x', 'only.git');
  git(s, REAL, 'clone', '-q', '--bare', deep, bare);
  const found = (await reposUnder(path.join(s, 'x'))).repos.sort((a, b) => a.repo.length - b.repo.length);
  assert.deepEqual(found, [{ repo: bare, bare: true }, { repo: deep, bare: false }]);
  assert.deepEqual(await reposUnder(bare), { repos: [{ repo: bare, bare: true }] });
  assert.deepEqual(await reposUnder(deep), { repos: [{ repo: deep, bare: false }] });
  assert.deepEqual(await reposUnder(path.join(deep, '.gitignore')), { repos: [] }, 'a file');
  assert.deepEqual(await reposUnder(path.join(s, 'gone')), { repos: [] });
  assert.match((await gitKeeps(path.join(s, 'x'), path.dirname(s))) ?? '', /proto: 1 commit on no remote/, 'ff-leftovers');
});

test('w11008: Claude Code\'s own snapshot of a work tree is no work, a worker\'s commit in one is', async (t) => {
  const s = session(t);
  const own = 'bash-edit-diff <bash-edit-diff@localhost>';
  const src = repo(path.join(s, 'src'), own);
  const at = path.join(s, 'claude-1000', 'bash-edit-diff', '539-939-53f1');
  git(s, own, 'clone', '-q', '--bare', src, at);
  git(at, own, 'remote', 'remove', 'origin');
  for (const why of both) assert.equal(await why(at), undefined);
  assert.match((await unpushedWorkWhy(src)) ?? '', /1 commit on no remote/, 'only there');
  git(src, REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  git(src, REAL, 'push', '-q', at, 'main');
  assert.match((await unpushedWorkWhy(at)) ?? '', /on no remote/);
});

test('w11008: the age rules keep a folder with work deep in it, at any depth and in a bare repository', async (t) => {
  const s = session(t);
  const dir = path.join(s, 'temp');
  const old = (name: string) => path.join(dir, name);
  repo(path.join(old('deep'), 'a', 'b', 'c', 'd', 'e', 'node_modules', 'proto'));
  git(dir, REAL, 'clone', '-q', '--bare', path.join(old('deep'), 'a', 'b', 'c', 'd', 'e', 'node_modules', 'proto'), path.join(old('bare'), 'only.git'));
  git(path.join(old('bare'), 'only.git'), REAL, 'remote', 'remove', 'origin');
  fs.mkdirSync(old('plain'), { recursive: true });
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(s, 'home') };
  const plan = async (repos?: 'pushed') => {
    const rule = { id: 'temp-old', dir, olderThanHours: 1, what: 'old', ...(repos ? { repos } : {}) };
    return (await planCleanup({ rules: [rule], guard, now: Date.now() + 48 * 3_600_000 })).map((i) => path.basename(i.path)).sort();
  };
  for (const repos of ['pushed', undefined] as const) assert.deepEqual(await plan(repos), ['plain'], String(repos));
});

test('w11008: a closed worker\'s temp folder keeps what holds such a repository, says why, and loses the rest', async (t) => {
  const s = session(t);
  const tmp = path.dirname(s);
  const deep = repo(path.join(s, 'legs', 'a', 'b', 'c', 'd', 'node_modules', 'proto'));
  git(s, REAL, 'clone', '-q', '--bare', deep, 'only.git');
  git(path.join(s, 'only.git'), REAL, 'remote', 'remove', 'origin');
  pushed(s, path.join(s, 'done'), 'done');
  // The remote is a folder in the same session: with a real commit it is the only place that has it.
  fs.mkdirSync(path.join(s, 'node-compile-cache'));
  fs.writeFileSync(path.join(s, 'node-compile-cache', 'a'), 'x');
  const p = await planInstallLeftovers({
    root: path.dirname(tmp), sandboxes: [], tempRoots: [tmp], guard: { keep: [], inUse: [], resumable: [], home: path.join(path.dirname(tmp), 'home') },
    procs: [], skipFfuSlots: true, closed: [s], settings: INSTALL_LEFTOVER_DEFAULTS, now: Date.now() + 48 * 3_600_000,
  });
  const gone = (f: string) => p.items.some((i) => path.join(s, f) === i.path || path.join(s, f).startsWith(i.path + path.sep));
  assert.deepEqual(['node-compile-cache', 'done', 'only.git', 'done.git', path.relative(s, deep)].map(gone), [true, true, false, false, false]);
  const why = (f: string) => p.listed.find((l) => l.path === path.join(s, f))?.why ?? '';
  assert.match(why('only.git'), /holds a git repo with work that may be nowhere else \(.+: /);
  assert.ok(p.listed.some((l) => l.why.includes(deep)), 'the deep one is named');
});

test('w11008: a finished worker\'s caches and test output go only without such a repository in them', async (t) => {
  const s = session(t);
  const lib = (name: string) => {
    for (const d of ['BurstCache', 'ScriptAssemblies', 'Bee', 'PackageCache']) fs.mkdirSync(path.join(s, name, d), { recursive: true });
    return path.join(s, name);
  };
  const held = lib('lib-held');
  const free = lib('lib-free');
  const proto = repo(path.join(held, 'PackageCache', 'x', 'proto'));
  fs.mkdirSync(path.join(s, 'out'));
  git(s, REAL, 'clone', '-q', '--bare', proto, path.join('out', 'only.git'));
  git(path.join(s, 'out', 'only.git'), REAL, 'remote', 'remove', 'origin');
  const { take, keep } = await finishedBulkIn(s, {});
  assert.deepEqual(take.map((x) => x.path), [free]);
  assert.match(keep.find((k) => k.path === held)?.why ?? '', /holds a git repo/);
  assert.match(keep.find((k) => k.path === path.join(s, 'out', 'only.git'))?.why ?? '', /1 commit on no remote/);
});
