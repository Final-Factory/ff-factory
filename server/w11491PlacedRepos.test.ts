/** w11491: a light folder kept only for where its repositories are is named "would delete" when all in them is saved, and stays. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bareAndTrees, commit, edit, MODES, put, sh, WOULD, type C } from './w11491PlacedTestKit.ts';

test('w11491: a bare repository and its linked worktrees, all saved: "would delete" with what was checked, and nothing goes', async (t) => {
  const c = bareAndTrees(t);
  for (const o of MODES) {
    const why = await c.refused(o);
    assert.match(why, WOULD, JSON.stringify(o));
    assert.match(why, /: w1, w2, r\.git \(bare\)\.$/);
    assert.match(why, /holds what a new clone would lack \(/, 'the portal reads the refusal as before');
  }
});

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
for (const [what, make] of UNSAVED)
  test(`w11491: ${what} keeps the folder, with no "would delete"`, async (t) => {
    const c = bareAndTrees(t);
    make(c);
    for (const o of MODES) assert.doesNotMatch(await c.refused(o), /would delete/, JSON.stringify(o));
  });
