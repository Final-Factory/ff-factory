/** w11194: saving one linked worktree leaves no other clone on its commit without protection. The first cases are in w11194WorktreeSiblings.test.ts (w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { RESCUE_UNFINISHED, unpushedWorkWhy } from './cleanup.ts';
import { git, put, world } from '../scripts/worktreeWorldTestKit.ts';

test('w11194: what one worktree pushed leaves no other folder without protection', async (t) => {
  await t.test('another clone on the same commit', async (t2) => {
    const w = world(t2);
    const b = path.join(w.session, 'other');
    git(w.root, 'clone', '-q', w.remote, b);
    git(b, 'pull', '-q', w.main, 'main');
    put(path.join(b, '.git', 'info', 'exclude'), 'secrets.env\n');
    put(path.join(b, 'secrets.env'));
    put(path.join(b, 'only-b.txt'));
    const gone = (await sweepClosedClones(w.d)).map((x) => x.dir);
    assert.ok(gone.includes(w.tree) && !gone.includes(b), w.log.join('\n'));
    assert.equal(await unpushedWorkWhy(b), RESCUE_UNFINISHED);
  });
  await t.test('a clone with a separate git folder, and a worktree of a bare clone, on the same commit', async (t2) => {
    const w = world(t2);
    const [b, c, bare] = ['dt-b', 'dt-c', 'c-bare.git'].map((n) => path.join(w.session, n)) as [string, string, string];
    git(w.root, 'clone', '-q', '--separate-git-dir', path.join(w.session, 'b.gitdir'), w.remote, b);
    git(b, 'fetch', '-q', w.main, 'main');
    git(b, 'checkout', '-q', '--detach', 'FETCH_HEAD');
    git(w.root, 'clone', '-q', '--bare', w.remote, bare);
    git(bare, 'fetch', '-q', w.main, 'main:wip');
    git(bare, 'worktree', 'add', '-q', '--detach', c, 'wip');
    for (const d of [b, c]) put(path.join(d, 'only-here.txt'));
    const gone = (await sweepClosedClones(w.d)).map((x) => x.dir);
    assert.ok(gone.includes(w.tree), w.log.join('\n'));
    for (const d of [b, c]) {
      assert.ok(fs.existsSync(path.join(d, 'only-here.txt')));
      assert.equal(await unpushedWorkWhy(d), RESCUE_UNFINISHED, d);
    }
  });
});
