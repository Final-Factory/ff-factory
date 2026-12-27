/** w11194: more cases in which a closed worker's linked worktree stays whole. The first are in w11194WorktreesKept.test.ts. */
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { gitDirOf } from './renameAway.ts';
import { git, put, staysWhole, world } from '../scripts/worktreeWorldTestKit.ts';

test('w11194: a worktree stays whole when it changes late, holds staged work or a merge, or its record is wrong', async (t) => {
  const admin = (w: ReturnType<typeof world>) => gitDirOf(w.tree);
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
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
  await staysWhole(t, cases);
});
