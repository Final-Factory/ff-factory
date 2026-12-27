/** w11194: saving one linked worktree leaves no other folder of its clone without protection. See w11194Worktrees.test.ts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { RESCUE_UNFINISHED, unpushedWorkWhy } from './cleanup.ts';
import { git, put, second, world } from '../scripts/worktreeWorldTestKit.ts';

test('w11194: what one worktree pushed leaves no other folder without protection', async (t) => {
  await t.test('a locked one', async (t2) => {
    const w = world(t2);
    const b = second(w);
    git(w.main, 'worktree', 'lock', b);
    assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), [w.tree], w.log.join('\n'));
    assert.equal(await unpushedWorkWhy(b), RESCUE_UNFINISHED);
    assert.ok(fs.existsSync(w.main));
  });
  await t.test('one with an ignored file', async (t2) => {
    const w = world(t2);
    const b = second(w);
    put(path.join(w.main, '.git', 'info', 'exclude'), 'secrets.env\n');
    put(path.join(b, 'secrets.env'));
    assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), [w.tree], w.log.join('\n'));
    assert.equal(await unpushedWorkWhy(b), RESCUE_UNFINISHED);
  });
  await t.test('a clone whose git folder is behind a link', async (t2) => {
    const w = world(t2);
    const b = path.join(w.session, 'linked');
    git(w.root, 'clone', '-q', w.remote, b);
    git(b, 'pull', '-q', w.main, 'main');
    put(path.join(b, 'only-b.txt'));
    fs.renameSync(path.join(b, '.git'), path.join(w.session, 'b.store'));
    fs.symlinkSync(path.join(w.session, 'b.store'), path.join(b, '.git'), 'junction');
    assert.ok(await unpushedWorkWhy(b));
    assert.deepEqual(await sweepClosedClones(w.d), []);
    assert.match(w.log.join('\n'), /linked has work too, and could not be marked to stay/);
    assert.ok(await unpushedWorkWhy(b));
  });
});
