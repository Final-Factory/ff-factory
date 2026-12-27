/** w11639: a take of a clean slot, and of one with commits or marked files that are on no remote (split from w11639FfuTakeSavesWork.test.ts, w11727). */
import { git } from './ffuSlotsTestKit.ts';
import { commit, put, read, released, rescue, take } from './w11639TestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSlotState } from '../machine/ffuSlots.ts';

test('w11639: a clean slot: nothing saved, said in one line; taken again it is not reset', (t) => {
  const w = released(t);
  assert.match(take(w, 'feat').line, /slot1, last aaaa1111's on feat: clean, nothing to save\n$/);
  assert.equal(readSlotState(w.root).rescues, undefined);
  put(w, 'mine.rs', '1');
  assert.match(take(w, 'feat').line, /slot1 is yours already: left as it is, not reset\n$/);
  assert.equal(read(w, 'mine.rs'), '1');
});

test('w11639: a commit on a detached HEAD, on no branch at all, is on a rescue branch', (t) => {
  const w = released(t);
  git(['checkout', '-q', '--detach'], w.wt);
  put(w, 'lost.rs', '// only in the reflog\n');
  const sha = commit(w, 'detached work');
  const { error, line } = take(w);
  assert.equal(error, undefined);
  assert.equal(rescue(w).sha, sha);
  assert.match(line, /commits on no branch of origin .*detached work.*; saved on rescue\//);
});

test("w11639: unpushed commits on a branch: rescued for a take of another branch, kept where they are for a take of that one", (t) => {
  const w = released(t);
  put(w, 'more.rs', '1');
  const sha = commit(w, 'not pushed');
  const { line } = take(w, 'feat');
  assert.match(line, /not pushed.*; kept on feat, which this take is for/);
  assert.equal(git(['rev-parse', 'HEAD'], w.wt), sha);
  const o = released(t);
  put(o, 'more.rs', '1');
  const other = commit(o, 'not pushed');
  assert.match(take(o, 'topic').line, /; saved on rescue\//);
  assert.equal(rescue(o).sha, other);
});

test('w11639: edits git status passes over (assume-unchanged, skip-worktree) are saved too: reset --hard writes over the first kind', (t) => {
  const w = released(t);
  put(w, 'feat.rs', '// hidden 1\n');
  put(w, 'Cargo.toml', '# hidden 2\n');
  git(['update-index', '--assume-unchanged', 'feat.rs'], w.wt);
  git(['update-index', '--skip-worktree', 'Cargo.toml'], w.wt);
  assert.equal(git(['status', '--porcelain'], w.wt), '');
  assert.equal(take(w).error, undefined);
  const r = rescue(w);
  assert.deepEqual([r.show('feat.rs'), r.show('Cargo.toml')], ['// hidden 1', '# hidden 2']);
});
