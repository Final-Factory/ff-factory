// w10337: a closed worker's clone whose HEAD is pushed stays while another branch or a tag holds commits no remote has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './testTmp.ts';
import { localWorkWhy, setGithubCommitExists, setGithubContains, setGithubMergedPr, unpushedWorkWhy } from './cleanup.ts';

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=1+dev@users.noreply.github.com', '-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (dir: string, name: string) => {
  fs.writeFileSync(path.join(dir, name), name);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', name);
};
const both = async (dir: string) => [await unpushedWorkWhy(dir), await localWorkWhy(dir)];

function fixture(t: Parameters<typeof tmpDir>[1]) {
  const base = tmpDir('ff-w10337-other-', t);
  const bare = path.join(base, 'origin.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', bare);
  const dir = path.join(base, 'clone');
  git(base, 'clone', '-q', bare, dir);
  git(dir, 'checkout', '-q', '-B', 'main');
  commit(dir, 'first');
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return { base, bare, dir };
}

test('w10337: a branch the worker switched away from keeps the clone until it is pushed', async (t) => {
  const { dir } = fixture(t);
  assert.deepEqual(await both(dir), [undefined, undefined]);
  git(dir, 'checkout', '-q', '-b', 'side');
  commit(dir, 'a');
  commit(dir, 'b');
  git(dir, 'checkout', '-q', 'main');
  const why = '2 commits of branch side on no remote';
  assert.deepEqual(await both(dir), [why, why]);
  git(dir, 'push', '-q', 'origin', 'side');
  assert.deepEqual(await both(dir), [undefined, undefined]);
  // Pushed, while this clone's own copy of the remote's refs does not say so.
  git(dir, 'update-ref', '-d', 'refs/remotes/origin/side');
  assert.deepEqual(await both(dir), [undefined, undefined]);
});

test('w10337: a commit only a tag holds keeps the clone, on a branch or with HEAD detached', async (t) => {
  const { dir } = fixture(t);
  git(dir, 'checkout', '-q', '--detach');
  commit(dir, 'a');
  git(dir, 'tag', '-a', 'keep', '-m', 'keep');
  git(dir, 'checkout', '-q', 'main');
  const why = '1 commit of tag keep on no remote';
  assert.deepEqual(await both(dir), [why, why]);
  git(dir, 'push', '-q', 'origin', 'keep');
  assert.deepEqual(await both(dir), [undefined, undefined]);
});

test('w10337: HEAD without a commit does not hide the other branches', async (t) => {
  const { dir } = fixture(t);
  git(dir, 'checkout', '-q', '-b', 'side');
  commit(dir, 'a');
  git(dir, 'checkout', '-q', '--orphan', 'empty');
  assert.equal(await unpushedWorkWhy(dir), '1 commit of branch side on no remote');
});

test('w10337: HEAD\'s own unpushed commits are counted once, and a worktree leaves the shared branches to its main clone', async (t) => {
  const { base, dir } = fixture(t);
  git(dir, 'checkout', '-q', '-b', 'side');
  commit(dir, 'a');
  assert.deepEqual(await both(dir), ['1 commit on no remote', '1 commit on no remote']);
  const tree = path.join(base, 'tree');
  git(dir, 'worktree', 'add', '-q', '--detach', tree, 'origin/main');
  assert.deepEqual(await both(tree), [undefined, undefined]);
});

test('w10337: another branch whose pull request merged does not keep the clone, even with uncommitted edits; an unknown answer does', async (t) => {
  t.after(() => {
    setGithubContains(undefined);
    setGithubMergedPr(undefined);
    setGithubCommitExists(undefined);
  });
  const { bare, dir } = fixture(t);
  git(dir, 'checkout', '-q', '-b', 'w1-side');
  commit(dir, 'a');
  git(dir, 'checkout', '-q', 'main');
  const url = 'https://github.com/Final-Factory/ffu.git';
  git(dir, 'config', `url.${bare}.insteadOf`, url);
  git(dir, 'remote', 'set-url', 'origin', url);
  fs.writeFileSync(path.join(dir, 'first'), 'edited');
  setGithubContains(async () => false);
  setGithubCommitExists(async () => undefined);
  setGithubMergedPr(async () => undefined);
  assert.equal(await unpushedWorkWhy(dir), '1 commit of branch w1-side on no remote');
  setGithubMergedPr(async (_slug, branch) => branch === 'w1-side');
  assert.equal(await unpushedWorkWhy(dir), undefined);
});
