import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { borrowsFrom, isSlotRepo, isWorktree, keptStashPrefix } from '../machine/slotRepo.ts';
import { repos, SETTINGS, pool, ready } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: slot repos (machine/slotRepo.ts), a new sandbox that borrows the clone's objects instead of being its worktree, and the way back (w5614). Split out of machineSandboxesTrim.test.ts first (w7156).
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * w7770 split SlotConvert, SlotPlacement out of this one, to keep each file well under the Windows shard's 180 s cap.
 */

// ---------------------------------------------------------------- w5614: slot repos (machine/slotRepo.ts)

test('w5614: while the store lock holds, a new sandbox is a slot repo even with slot_repos unset; an explicit setting still wins', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let locked = true;
  const { p } = pool(r, { storeLocked: () => locked });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  assert.ok(isSlotRepo(path.join(r.sbRoot, 'sb1')), 'locked: a worktree would need the store writable');
  locked = false;
  await p.create({ id: 'sb2', branch: 'sandbox/sb2', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb2');
  assert.ok(!isSlotRepo(path.join(r.sbRoot, 'sb2')), 'unlocked and unset: a worktree, as before');
});

test('w5614: slot repos: a new sandbox is its own repo that borrows the clone\'s objects; its commits write nothing into the clone; a switch to a branch another sandbox holds is refused; a delete keeps its branches in the clone', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r, { settings: { slotRepos: 'new' } });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  assert.ok(isSlotRepo(dir), 'its .git is a folder with objects/info/alternates');
  assert.ok(borrowsFrom(dir, path.join(r.main, '.git')), 'it borrows the main clone\'s objects');
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'game\n', 'checked out');
  assert.equal(r.git(dir, 'status', '--porcelain'), '');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/sb1');
  assert.equal(r.git(dir, 'rev-parse', 'HEAD'), r.git(r.main, 'rev-parse', 'origin/master'), 'at its base');
  assert.ok(r.git(dir, 'rev-parse', '--verify', 'origin/master'), "origin's refs came along");
  assert.doesNotMatch(r.git(r.main, 'worktree', 'list'), /sb1/, 'no worktree of the clone');
  assert.equal(r.git(r.main, 'config', '--get', 'gc.pruneExpire'), 'never', 'the clone keeps what slots borrow');
  assert.equal(r.git(dir, 'count-objects'), '0 objects, 0 kilobytes', 'nothing copied');

  // A commit: the clone gets no branch, no ref and no object.
  const before = r.git(r.main, 'count-objects', '-v');
  fs.writeFileSync(path.join(dir, 'work.txt'), 'w');
  r.git(dir, 'add', 'work.txt');
  r.git(dir, 'commit', '-q', '-m', 'slot work');
  const mine = r.git(dir, 'rev-parse', 'HEAD');
  assert.equal(r.git(r.main, 'count-objects', '-v'), before, 'no object written into the clone');
  assert.equal(r.git(r.main, 'branch', '--list', 'sandbox/sb1'), '', 'no branch in the clone');

  // Git no longer refuses a branch another sandbox holds: the pool does.
  await p.create({ id: 'sb2', branch: 'feature/x', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb2');
  await assert.rejects(p.switch('sb2', 'sandbox/sb1'), /branch sandbox\/sb1 is checked out in sandbox sb1/);
  await assert.rejects(p.create({ id: 'sb3', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false }), /checked out in sandbox sb1|max_sandboxes/);

  // Its stash (w5692's review): two entries, the older with an untracked file, the newer a tracked edit.
  fs.writeFileSync(path.join(dir, 'loose.txt'), 'untracked');
  r.git(dir, 'stash', 'push', '-u', '-q', '-m', 'older');
  fs.writeFileSync(path.join(dir, 'work.txt'), 'edited');
  r.git(dir, 'stash', 'push', '-q', '-m', 'newer');
  const stashes = r.git(dir, 'stash', 'list', '--format=%H').split('\n').map((l) => l.trim());
  assert.equal(stashes.length, 2);

  // A delete keeps its unpushed commit: in the clone, under refs/sandbox-kept/sb1/ and as the branch (new there).
  await p.remove('sb1');
  // and its stash, newest first, with what each entry held (a worktree's refs/stash lived in the clone and outlived it).
  assert.equal(r.git(r.main, 'rev-parse', `${keptStashPrefix('sb1')}0`), stashes[0]);
  assert.equal(r.git(r.main, 'rev-parse', `${keptStashPrefix('sb1')}1`), stashes[1]);
  assert.equal(r.git(r.main, 'show', `${keptStashPrefix('sb1')}0:work.txt`), 'edited');
  assert.equal(r.git(r.main, 'show', `${keptStashPrefix('sb1')}1^3:loose.txt`), 'untracked', 'the untracked file came with it');
  assert.equal(fs.existsSync(dir), false, 'the folder is gone');
  assert.equal(r.git(r.main, 'rev-parse', 'refs/sandbox-kept/sb1/sandbox/sb1'), mine);
  assert.equal(r.git(r.main, 'rev-parse', 'refs/heads/sandbox/sb1'), mine);
  // A worker placed again in another sandbox finds its branch there, from the clone, as with worktrees.
  const sw = await p.switch('sb2', 'sandbox/sb1');
  assert.match(sw.notes.join('; '), /took sandbox\/sb1 from the main clone/);
  assert.equal(r.git(path.join(r.sbRoot, 'sb2'), 'rev-parse', 'HEAD'), mine);
  await p.remove('sb2');
});

// w5692's review: lothsahn's lockout rule asks for a recovery route tested with nobody at the machine. The route
// (docs/machines.md, Slot repos, "Going back"): slot_repos off, delete the slot repo, create it again.
test('w5614: the way back: with slot_repos off a new sandbox is a worktree and nothing converts; a slot repo deleted keeps its branch and stash, and created again is a worktree on that commit', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r, { settings: { slotRepos: 'new' } });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  assert.ok(isSlotRepo(dir));
  fs.writeFileSync(path.join(dir, 'work.txt'), 'w');
  r.git(dir, 'add', 'work.txt');
  r.git(dir, 'commit', '-q', '-m', 'slot work');
  const mine = r.git(dir, 'rev-parse', 'HEAD');

  // A switch away keeps the stash; a stash dropped since is cleared from the clone on the next keep.
  fs.writeFileSync(path.join(dir, 'work.txt'), 'stashed');
  r.git(dir, 'stash', 'push', '-q', '-m', 'one');
  await p.switch('sb1', 'side/y');
  assert.equal(r.git(r.main, 'show', `${keptStashPrefix('sb1')}0:work.txt`), 'stashed');
  r.git(dir, 'stash', 'drop', '-q');
  await p.switch('sb1', 'sandbox/sb1');
  assert.equal(r.git(r.main, 'for-each-ref', keptStashPrefix('sb1')), '', 'the dropped entry is gone from the clone too');

  p.configure(SETTINGS(r.sbRoot, {}));
  await p.create({ id: 'sb2', branch: 'sandbox/sb2', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb2');
  assert.ok(isWorktree(path.join(r.sbRoot, 'sb2')), 'off: a new sandbox is a worktree');
  (p as unknown as { lastConvertLookAt: number }).lastConvertLookAt = 0;
  await p.tick();
  assert.ok(isWorktree(path.join(r.sbRoot, 'sb2')), 'off: nothing converted');

  await p.remove('sb1');
  assert.equal(r.git(r.main, 'rev-parse', 'refs/heads/sandbox/sb1'), mine, 'the delete kept the commit in the clone');
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  assert.ok(isWorktree(dir), 'created again: a worktree');
  assert.equal(r.git(dir, 'rev-parse', 'HEAD'), mine, 'on the kept commit');
  await p.remove('sb1');
  await p.remove('sb2');
});
