/** w11008: work the clean-up did not see: a lost worktree's commit, a submodule five levels down, a repository deep in a folder or without a working tree. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { unpushedWorkWhy } from '../server/cleanup.ts';
import { REAL, TEST, both, git, pushed, repo, session } from './test/rareClones.fixtures.ts';

test('w11008: a commit only a worktree\'s detached HEAD names keeps its repository, the worktree lost or not', async (t) => {
  const s = session(t);
  const outer = pushed(s, path.join(s, 'outer'), 'outer');
  const main = pushed(s, path.join(outer, 'target', 'main'), 'main');
  const wt = path.join(outer, 'target', 'wt');
  git(main, REAL, 'worktree', 'add', '-q', '--detach', wt);
  for (const why of both) assert.equal(await why(outer), undefined, 'a detached HEAD the remote has');
  git(wt, REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  fs.rmSync(path.join(wt, '.git')); // hidden on Windows, where a hidden file cannot be overwritten
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(s, 'moved', '.git', 'worktrees', 'wt')}\n`);
  for (const why of both) assert.match((await why(outer)) ?? '', /clone target\/main: 1 commit of worktree wt on no remote/);
  fs.rmSync(wt, { recursive: true });
  assert.match((await unpushedWorkWhy(main)) ?? '', /1 commit of worktree wt on no remote/, 'the worktree is gone');

  git(main, REAL, 'push', '-q', 'origin', `${fs.readFileSync(path.join(main, '.git', 'worktrees', 'wt', 'HEAD'), 'utf8').trim()}:refs/heads/saved`);
  for (const why of both) assert.equal(await why(outer), undefined, 'pushed since');
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'HEAD'), `${'1'.repeat(40)}\n`);
  assert.equal(await unpushedWorkWhy(main), undefined, 'a commit the repository no longer has');
});

test('w11008: a test\'s own repo with a worktree of a test\'s commit still goes', async (t) => {
  const s = session(t);
  const main = repo(path.join(s, 'w2255-AbC123'), TEST);
  git(main, TEST, 'worktree', 'add', '-q', '--detach', path.join(s, 'wt'));
  git(path.join(s, 'wt'), TEST, 'commit', '-q', '--allow-empty', '-m', 'x');
  assert.equal(await unpushedWorkWhy(main), undefined);
});

test('w11008: a bare repository is judged by what it holds', async (t) => {
  const s = session(t);
  const src = repo(path.join(s, 'src'));
  const bare = path.join(s, 'only.git');
  git(s, REAL, 'clone', '-q', '--bare', src, bare);
  for (const why of both) assert.equal(await why(bare), undefined, 'its remote has it all');
  fs.rmSync(src, { recursive: true });
  for (const why of both) assert.match((await why(bare)) ?? '', /1 commit on no remote/);
  fs.writeFileSync(path.join(bare, 'HEAD'), '');
  for (const why of both) assert.equal(await why(bare), 'its git state could not be read');

  const mirror = repo(path.join(s, 'stashed'));
  fs.writeFileSync(path.join(mirror, '.gitignore'), 'x\n');
  git(mirror, REAL, 'stash', '-q');
  git(s, REAL, 'clone', '-q', '--mirror', mirror, 'mirror.git');
  assert.match((await unpushedWorkWhy(path.join(s, 'mirror.git'))) ?? '', /1 stash/);

  const fixture = repo(path.join(s, 'work'), TEST);
  git(s, TEST, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(fixture, TEST, 'push', '-q', path.join(s, 'origin.git'), 'main');
  for (const why of both) assert.equal(await why(path.join(s, 'origin.git')), undefined, 'the remote a test made for its clone');
  const half = path.join(s, 'half.git');
  for (const d of ['objects', 'refs']) fs.mkdirSync(path.join(half, d), { recursive: true });
  fs.writeFileSync(path.join(half, 'HEAD'), '');
  assert.equal(await unpushedWorkWhy(half), undefined, 'a half-deleted one without objects');
});
