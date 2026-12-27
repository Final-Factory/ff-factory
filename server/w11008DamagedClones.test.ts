/** w11008: clones a crash or a damaged disk left, caches and output around a repository, and those that may still go (split from w11008RareClones.test.ts, whose one file set its Windows shard's time). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hasRealCommits, unpushedWorkWhy } from '../server/cleanup.ts';
import { finishedBulkIn } from '../server/installLeftovers.ts';
import { REAL, TEST, both, git, pushed, repo, session } from './test/rareClones.fixtures.ts';

/** Remove the one object `sha` of the repository with git folder `g`, as a damaged disk does. */
const lose = (g: string, sha: string) => fs.rmSync(path.join(g, 'objects', sha.slice(0, 2), sha.slice(2)), { force: true });

test('w11008: a worktree\'s commit git cannot follow keeps the clone and hides no branch\'s work', async (t) => {
  const s = session(t);
  const main = pushed(s, path.join(s, 'main'), 'main');
  const wt = path.join(s, 'wt');
  git(main, REAL, 'worktree', 'add', '-q', '--detach', wt);
  git(wt, REAL, 'commit', '-q', '--allow-empty', '-m', 'a');
  const parent = git(wt, REAL, 'rev-parse', 'HEAD');
  git(wt, REAL, 'commit', '-q', '--allow-empty', '-m', 'b');
  lose(path.join(main, '.git'), parent);
  assert.match((await unpushedWorkWhy(main)) ?? '', /^the commits of worktree wt could not be read$/);
  git(main, REAL, 'checkout', '-q', '-b', 'side');
  git(main, REAL, 'commit', '-q', '--allow-empty', '-m', 'side');
  git(main, REAL, 'checkout', '-q', 'main');
  assert.match((await unpushedWorkWhy(main)) ?? '', /1 commit of branch side on no remote/);
});

test('w11008: a worktree HEAD a crash left empty, one in a reftable repository and a real one beside a test\'s commits all keep', async (t) => {
  const s = session(t);
  const main = pushed(s, path.join(s, 'main'), 'main');
  git(main, REAL, 'worktree', 'add', '-q', '--detach', path.join(s, 'wt'));
  assert.equal(await unpushedWorkWhy(main), undefined);
  for (const broken of ['', '\0'.repeat(41)]) {
    fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'HEAD'), broken);
    for (const why of both) assert.match((await why(main)) ?? '', /the commit of its worktree wt could not be read/);
  }

  const table = path.join(s, 'table');
  let reftable = true;
  try {
    git(s, REAL, 'clone', '-q', '--ref-format=reftable', path.join(s, 'main.git'), table);
  } catch {
    reftable = false; // git before 2.45
  }
  if (reftable) {
    git(table, REAL, 'worktree', 'add', '-q', '--detach', path.join(s, 'twt'));
    assert.equal(await unpushedWorkWhy(table), undefined);
    git(path.join(s, 'twt'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
    fs.rmSync(path.join(s, 'twt'), { recursive: true });
    for (const why of both) assert.match((await why(table)) ?? '', /1 commit of worktree twt on no remote/);
  }

  const fixture = repo(path.join(s, 'w2255-AbC123'), TEST);
  git(fixture, TEST, 'worktree', 'add', '-q', '--detach', path.join(s, 'fwt'));
  git(path.join(s, 'fwt'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  fs.rmSync(path.join(fixture, '.git', 'worktrees', 'fwt', 'gitdir'));
  fs.rmSync(path.join(s, 'fwt'), { recursive: true });
  assert.match((await unpushedWorkWhy(fixture)) ?? '', /on no remote/);
  assert.equal(await hasRealCommits(fixture), true);
});

test('w11008: a submodule\'s git folder is judged with its worktrees, its HEAD without a commit or not', async (t) => {
  const s = session(t);
  const outer = pushed(s, path.join(s, 'outer'), 'outer');
  const sub = path.join(outer, '.git', 'modules', 'sub');
  const src = repo(path.join(s, 'src'));
  git(s, REAL, 'clone', '-q', '--bare', src, sub);
  git(sub, REAL, 'fetch', '-q', src, '+refs/heads/*:refs/remotes/origin/*');
  assert.equal(await unpushedWorkWhy(outer), undefined);
  git(sub, REAL, 'worktree', 'add', '-q', '--detach', path.join(s, 'swt'));
  git(path.join(s, 'swt'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  fs.writeFileSync(path.join(sub, 'HEAD'), 'ref: refs/heads/unborn\n');
  assert.match((await unpushedWorkWhy(outer)) ?? '', /submodule git folder \.git\/modules\/sub: 1 commit of worktree swt on no remote/);
});

test('w11008: a cache with a repository in it keeps the folder around the cache too', async (t) => {
  const s = session(t);
  const web = path.join(s, 'web');
  repo(path.join(web, 'node_modules', 'proto'));
  fs.writeFileSync(path.join(web, 'package.json'), '{}');
  fs.mkdirSync(path.join(web, 'out'));
  fs.writeFileSync(path.join(web, 'out', 'run.txt.tmp'), 'x');
  const { take, keep } = await finishedBulkIn(s);
  assert.deepEqual(take.map((x) => x.path), [path.join(web, 'out')]);
  assert.deepEqual(keep.map((x) => x.path), [path.join(web, 'node_modules')]);
});
