/** w11194: a closed worker's linked worktree is saved and goes before the clone it belongs to, which then goes too (biscuit's ffa-c1d2cc02). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { putBackClones, sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { Borrowers } from './borrowers.ts';
import { RESCUE_BEGUN, RESCUE_UNFINISHED } from './cleanup.ts';
import { SAVED_MARK, gitDirOf, goesAway } from './renameAway.ts';
import { git, put, world } from '../scripts/worktreeWorldTestKit.ts';

test("w11194: a worktree's edits are saved and it goes, then its clone, each with edits of its own", async (t) => {
  const w = world(t);
  put(path.join(w.main, 'a.txt'), 'edited in the clone\n');
  // And, as there, the record of a second worktree that was deleted without git.
  const strike = path.join(w.session, 'dt-strike');
  git(w.main, 'worktree', 'add', '-q', '--detach', strike, 'origin/main');
  fs.rmSync(strike, { recursive: true });
  // One pass has both here, for its clock is ahead of the files. On a computer the clone counts as used when its worktree goes.
  const seen: unknown[] = [];
  w.s.during = () => void (w.s.rescues === 2 && seen.push(fs.existsSync(w.tree), git(w.main, 'worktree', 'list').split('\n').length, w.saved('a.txt').includes('debug')));
  assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), [w.tree, w.main], w.log.join('\n'));
  assert.deepEqual(seen, [false, 2, true], 'its record went with it');
  assert.deepEqual([w.saved('a.txt').sort(), w.saved('note.txt')], [['debug', 'edited in the clone'], ['note']]);
  assert.ok(w.saved('b.txt').every((x) => x === 'two') && w.saved('b.txt').length);
  // Its commit was on the remote by then, and an edit alone is no work to the closed workers' own rule: the mark kept the clone for this one.
  assert.ok(w.log[1].includes(RESCUE_UNFINISHED), w.log[1]);
  assert.deepEqual(fs.readdirSync(w.session), []);
});

test('w11194: a worktree with nothing to save goes when its clone has work, and stays to the other rule when it has none', async (t) => {
  const w = world(t, false);
  git(w.tree, 'checkout', '-q', '--detach', 'origin/main');
  assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), [w.tree, w.main], w.log.join('\n'));
  assert.match(w.log[0], /dt-ffu .*its remote, which has all of it/);
  assert.deepEqual([w.saved('a.txt'), w.saved('b.txt')], [['one'], ['two']], "only the clone's commit was pushed");
  const w2 = world(t, false);
  git(w2.main, 'push', '-q', 'origin', 'main');
  assert.deepEqual(await sweepClosedClones(w2.d), []);
  assert.equal(w2.s.rescues, 0);
});

test("w11194: a worktree of a clone outside its worker's folder stays and holds up no other, and that clone is not marked", async (t) => {
  const w = world(t);
  const other = path.join(w.root, 'tmp', 'ffa-9', 'ffu');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  git(w.root, 'clone', '-q', w.main, other);
  const tree = path.join(w.session, 'theirs');
  git(other, 'worktree', 'add', '-q', '--detach', tree);
  put(path.join(tree, 'c.txt'));
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'theirs');
  const gone = (await sweepClosedClones(w.d)).map((x) => x.dir);
  assert.ok(gone.includes(w.tree), w.log.join('\n'));
  assert.ok(fs.existsSync(path.join(tree, 'c.txt')));
  assert.ok(fs.existsSync(path.join(gitDirOf(tree), RESCUE_BEGUN)), "the worktree's own record has the mark");
  assert.match(w.log.join('\n'), /theirs .*not in its worker's folder/);
  assert.equal(fs.existsSync(path.join(other, '.git', RESCUE_BEGUN)), false);
});

test('w11194: a worktree whose delete the daemon stopped before it began gets its name and its record back', async (t) => {
  const w = world(t);
  const doomed = `${w.tree}.ffclean-1`;
  put(path.join(gitDirOf(w.tree), SAVED_MARK));
  fs.renameSync(w.tree, doomed);
  put(path.join(gitDirOf(doomed), 'gitdir'), `${doomed.replace(/\\/g, '/')}/.git\n`); // as a git run there writes it
  assert.equal(goesAway(doomed), false, 'no rule deletes it on its name');
  await putBackClones(w.session, new Borrowers({ roots: () => [w.root], install: () => w.root }), (l) => w.log.push(l));
  assert.equal(fs.readFileSync(path.join(w.tree, 'a.txt'), 'utf8'), 'debug\n', w.log.join('\n'));
  assert.equal(git(w.main, 'worktree', 'list').includes('ffclean'), false);
  assert.equal(git(w.tree, 'status', '--porcelain').split('\n').length, 2);
});
