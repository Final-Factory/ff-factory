/** w11491: the paths of worktrees and their repositories, as git writes them and as the disk names them: in the folder, and outside it. The one file of these that Windows CI runs on a pull request. */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { bareAndTrees, MODES, sh, SIDE_BY_SIDE, WOULD } from './w11491PlacedTestKit.ts';

describe('w11491', SIDE_BY_SIDE, () => {
  test('w11491: a bare repository and its linked worktrees, all saved: "would delete" with what was checked, and nothing goes', async (t) => {
    const c = bareAndTrees(t);
    for (const o of MODES) {
      const why = await c.refused(o);
      assert.match(why, WOULD, JSON.stringify(o));
      assert.match(why, /: w1, w2, r\.git \(bare\)\. Not looked at: /);
      assert.match(why, /holds what a new clone would lack \(/, 'the portal reads the refusal as before');
    }
  });

  test('w11491: a worktree of a repository outside the folder keeps it', async (t) => {
    const c = bareAndTrees(t);
    sh(c.seed, 'worktree', 'add', '-q', '--detach', path.join(c.dir, 'w3'), 'main');
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: w3: the repository it belongs to is outside this folder/);
  });

  test('w11491: a worktree outside the folder keeps it and is named', async (t) => {
    const c = bareAndTrees(t);
    sh(c.bare, 'worktree', 'add', '-q', '--detach', path.join(c.root, 'out'), 'main');
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: \S+: its worktree at \S*out is outside this folder/);
  });
});
