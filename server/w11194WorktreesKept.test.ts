/** w11194: when a closed worker's linked worktree stays whole. The deletes are in w11194Worktrees.test.ts (one file may take at most 180 s in CI). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { SAVED_MARK, gitDirOf } from './renameAway.ts';
import { git, put, world } from '../scripts/worktreeWorldTestKit.ts';

test('w11194: a worktree stays whole when it is not certain that all of it is saved, or whose it is', async (t) => {
  const admin = (w: ReturnType<typeof world>) => gitDirOf(w.tree);
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ['a push refused', (w) => (w.s.fails = (a) => a.includes('push')), /dt-ffu .*could not be saved/],
    ['edited meanwhile', (w) => (w.s.during = () => put(path.join(w.tree, 'a.txt'), 'later\n')), /dt-ffu .*used while its work was saved/],
    ['resumed meanwhile', (w) => (w.s.during = () => (w.s.closed = false)), /dt-ffu .*resumed/],
    ['locked', (w) => git(w.main, 'worktree', 'lock', w.tree), /dt-ffu .*locked worktree/],
    ['an ignored file', (w) => (put(path.join(w.main, '.git', 'info', 'exclude'), 'secrets.env\n'), put(path.join(w.tree, 'secrets.env'))), /dt-ffu .*not pushed \(secrets\.env\)/],
    ['a ref of its own', (w) => git(w.tree, 'update-ref', 'refs/worktree/mine', 'HEAD'), /dt-ffu .*refs of its own/],
    ['locked meanwhile', (w) => (w.s.during = () => git(w.main, 'worktree', 'lock', w.tree)), /dt-ffu .*locked worktree/],
    ['a file only staged', (w) => (git(w.tree, 'checkout', '-qf', '--detach', 'origin/main'), fs.rmSync(path.join(w.tree, 'note.txt')), put(path.join(w.tree, 'plan.txt')), git(w.tree, 'add', 'plan.txt'), fs.rmSync(path.join(w.tree, 'plan.txt'))), /dt-ffu .*staged version of a file/],
    ['a file only staged, on a commit to push', (w) => (put(path.join(w.tree, 'plan.txt')), git(w.tree, 'add', 'plan.txt'), fs.rmSync(path.join(w.tree, 'plan.txt'))), /dt-ffu .*staged version of a file/],
    ['a merge under way', (w) => put(path.join(admin(w), 'MERGE_HEAD')), /dt-ffu .*under way in it \(MERGE_HEAD\)/],
    ['a record of another folder', (w) => put(path.join(admin(w), 'gitdir'), `${w.root}/elsewhere/.git\n`), /dt-ffu .*names another folder/],
    ['a record that cannot be taken out', (w) => {
      const rename = fs.promises.rename;
      const a = admin(w);
      t.mock.method(fs.promises, 'rename', async (x: string, y: string) => (x === a ? Promise.reject(new Error('EPERM')) : rename(x, y)));
    }, /dt-ffu .*record in its clone could not be removed/],
  ];
  for (const [name, make, said] of cases)
    await t.test(name, async (t2) => {
      const w = world(t2);
      make(w);
      const files = fs.readdirSync(w.tree);
      assert.deepEqual(await sweepClosedClones(w.d), []);
      t.mock.restoreAll();
      assert.match(w.log.join('\n'), said);
      assert.deepEqual(fs.readdirSync(w.tree), files);
      assert.ok(fs.existsSync(admin(w)) && fs.existsSync(w.main));
      assert.equal(fs.existsSync(path.join(admin(w), SAVED_MARK)), false);
    });
});
