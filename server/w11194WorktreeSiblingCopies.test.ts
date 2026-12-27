/** w11194: saving one linked worktree leaves no renamed or copied one without protection. The first cases are in w11194WorktreeSiblings.test.ts (w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { RESCUE_BEGUN, unpushedWorkWhy } from './cleanup.ts';
import { git, put, second, world } from '../scripts/worktreeWorldTestKit.ts';

test('w11194: what one worktree pushed leaves no other folder without protection', async (t) => {
  await t.test('one renamed by hand, whose record goes with the clone', async (t2) => {
    const w = world(t2);
    const f = path.join(w.session, 'dt-b.ffclean-1791750838504');
    fs.renameSync(second(w), f);
    assert.ok(await unpushedWorkWhy(f), 'it is kept before');
    const gone = (await sweepClosedClones(w.d)).map((x) => x.dir);
    assert.ok(!gone.includes(w.main), w.log.join('\n'));
    assert.ok(fs.existsSync(path.join(f, 'only-b.txt')) && (await unpushedWorkWhy(f)), 'and after');
    await sweepClosedClones(w.d);
    assert.ok(fs.existsSync(w.main) && (await unpushedWorkWhy(f)));
  });
  await t.test("a plain copy of a live worker's worktree, whose record is that one's", async (t2) => {
    const w = world(t2);
    const live = path.join(w.root, 'tmp', 'ffa-live');
    fs.mkdirSync(live, { recursive: true });
    git(w.root, 'clone', '-q', w.main, path.join(live, 'ffu'));
    git(path.join(live, 'ffu'), 'commit', '-q', '--allow-empty', '-m', 'live');
    git(path.join(live, 'ffu'), 'worktree', 'add', '-q', '--detach', path.join(live, 'tree'));
    const b = path.join(w.session, 'copy-of-live');
    fs.cpSync(path.join(live, 'tree'), b, { recursive: true });
    put(path.join(b, 'only-b.txt'));
    assert.deepEqual(await sweepClosedClones(w.d), []);
    assert.match(w.log.join('\n'), /copy-of-live has work too, and could not be marked to stay/);
    assert.ok(!fs.existsSync(path.join(live, 'ffu', '.git', 'worktrees', 'tree', RESCUE_BEGUN)), 'the live one is not marked');
  });
  await t.test('a plain copy of it, which shares its record', async (t2) => {
    const w = world(t2);
    const b = path.join(w.session, 'copy');
    fs.cpSync(w.tree, b, { recursive: true });
    put(path.join(b, 'only-b.txt'));
    assert.deepEqual(await sweepClosedClones(w.d), []);
    assert.match(w.log.join('\n'), /dt-ffu .*copy is a copy of it/);
    assert.ok(await unpushedWorkWhy(b));
  });
});
