/** w11194: saving one linked worktree leaves no other folder of its clone without protection. See w11194Worktrees.test.ts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { RESCUE_BEGUN, RESCUE_UNFINISHED, unpushedWorkWhy } from './cleanup.ts';
import { git, put, world } from '../scripts/worktreeWorldTestKit.ts';

test('w11194: what one worktree pushed leaves no other folder without protection', async (t) => {
  // dt-b stands on the commit dt-ffu's rescue pushes, and its own edits are on no remote: the closed workers' rule must keep it.
  const second = (w: ReturnType<typeof world>) => {
    const b = path.join(w.session, 'dt-b');
    git(w.main, 'worktree', 'add', '-q', '--detach', b);
    put(path.join(b, 'only-b.txt'));
    return b;
  };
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
