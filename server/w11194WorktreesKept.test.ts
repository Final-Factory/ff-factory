/** w11194: when a closed worker's linked worktree stays whole. The deletes are in w11194Worktrees.test.ts (one file may take at most 180 s in CI). */
import { test } from 'node:test';
import path from 'node:path';
import { git, put, staysWhole, world } from '../scripts/worktreeWorldTestKit.ts';

test('w11194: a worktree stays whole when it is not certain that all of it is saved, or whose it is', async (t) => {
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ['a push refused', (w) => (w.s.fails = (a) => a.includes('push')), /dt-ffu .*could not be saved/],
    ['edited meanwhile', (w) => (w.s.during = () => put(path.join(w.tree, 'a.txt'), 'later\n')), /dt-ffu .*used while its work was saved/],
    ['resumed meanwhile', (w) => (w.s.during = () => (w.s.closed = false)), /dt-ffu .*resumed/],
    ['locked', (w) => git(w.main, 'worktree', 'lock', w.tree), /dt-ffu .*locked worktree/],
    ['an ignored file', (w) => (put(path.join(w.main, '.git', 'info', 'exclude'), 'secrets.env\n'), put(path.join(w.tree, 'secrets.env'))), /dt-ffu .*not pushed \(secrets\.env\)/],
    ['a ref of its own', (w) => git(w.tree, 'update-ref', 'refs/worktree/mine', 'HEAD'), /dt-ffu .*refs of its own/],
  ];
  await staysWhole(t, cases);
});
