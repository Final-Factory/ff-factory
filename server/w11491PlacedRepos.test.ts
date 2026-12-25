/** w11491: anything unsaved in a light folder kept only for where its repositories are keeps it, with no "would delete". */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bareAndTrees, commit, edit, MODES, put, sh, SIDE_BY_SIDE, type C } from './w11491PlacedTestKit.ts';

const UNSAVED: [string, (c: C) => void][] = [
  ['a commit in a worktree', (c) => commit(c.w1, 'mine')],
  ['a commit on a worktree\'s detached HEAD', (c) => commit(c.w2, 'mine')],
  ['an edit in a worktree', (c) => edit(c.w1)],
  ['a staged edit in a worktree', (c) => (edit(c.w1), void sh(c.w1, 'add', '.'))],
  ['an untracked file in a worktree', (c) => put(c.w2, 'new.txt')],
  ['an untracked folder in a worktree', (c) => (fs.mkdirSync(path.join(c.w2, 'd')), put(c.w2, 'd', 'new.txt'))],
  ['an ignored file in a worktree', (c) => put(c.w1, '.env')],
  ['a stash made in a worktree', (c) => (edit(c.w1), void sh(c.w1, 'stash'))],
  ['an unfinished merge in a worktree', (c) => {
    fs.writeFileSync(path.join(sh(c.w1, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'), sh(c.w1, 'rev-parse', 'HEAD'));
  }],
  ['a branch of the bare repository no worktree has', (c) => {
    commit(c.w2, 'mine');
    sh(c.w2, 'branch', 'left');
    sh(c.w2, 'checkout', '-q', '--detach', 'main');
  }],
  ['a file beside the repositories', (c) => put(c.dir, 'notes.md')],
];
describe('w11491', SIDE_BY_SIDE, () => {
  for (const [what, make] of UNSAVED)
    test(`w11491: ${what} keeps the folder, with no "would delete"`, async (t) => {
      const c = bareAndTrees(t);
      make(c);
      for (const o of MODES) assert.doesNotMatch(await c.refused(o), /would delete/, JSON.stringify(o));
    });
});
