import { NOW, git, own, target, world, type Owners } from './ffuSlotsTestKit.ts';
import { LIVE, at, commit, mail, put, read, released, rescue, take } from './w11639TestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { releaseSlot, readSlotState, slotCheckout, slotTarget, sweepSlots, takeSlot } from '../machine/ffuSlots.ts';

/** w11639: what a take finds in a released slot is saved before the reset, and a slot another request comes back to goes last. */

test('w11639: modified, staged and untracked files are on a rescue branch, and the take says where', (t) => {
  const w = released(t);
  put(w, 'feat.rs', '// edited\n');
  put(w, 'staged.rs', '// staged\n');
  git(['add', 'staged.rs'], w.wt);
  put(w, 'new.rs', '// untracked\n');
  const { error, line } = take(w);
  assert.equal(error, undefined);
  const r = rescue(w);
  assert.deepEqual(['feat.rs', 'staged.rs', 'new.rs'].map(r.show), ['// edited', '// staged', '// untracked']);
  assert.ok(line.includes("slot1, last aaaa1111's on feat: its checkout has 3 uncommitted change(s)") && line.includes(r.branch), line);
});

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

test('w11639: stashes are on rescue branches at a change of hands, once, and stay in the slot', (t) => {
  const w = released(t);
  put(w, 'feat.rs', '// stashed\n');
  git([...mail, 'stash', '-q'], w.wt);
  assert.match(take(w).line, /1 stash\(es\); left in the slot, and saved on rescue\/ffu-slot\/slot1-stash-/);
  assert.equal(rescue(w).show('feat.rs'), '// stashed');
  assert.equal(git(['stash', 'list'], w.wt).split('\n').length, 1);
  releaseSlot(at(w.root, 'bbbb2222', NOW + 90_000, { live: LIVE }));
  takeSlot(at(w.root, 'aaaa1111', NOW + 120_000, { live: LIVE }), { remote: w.remote });
  rescue(w);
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

test('w11639: files in a checkout with no .git are moved aside, never deleted, and the slot is never retired with them', (t) => {
  const w = released(t);
  fs.rmSync(path.join(w.wt, '.git'), { recursive: true, force: true });
  put(w, 'mine.rs', '// whose?\n');
  const { error, line } = take(w);
  assert.equal(error, undefined);
  const dir = path.dirname(w.wt);
  const kept = fs.readdirSync(dir).find((n) => n.startsWith('ffu.kept-'))!;
  assert.equal(fs.readFileSync(path.join(dir, kept, 'mine.rs'), 'utf8'), '// whose?\n');
  assert.ok(line.includes(kept), line);
  releaseSlot(at(w.root, 'bbbb2222', NOW + 90_000, { live: LIVE }));
  const d = at(w.root, '', NOW + 120_000, { live: LIVE, max: 0 });
  sweepSlots(d);
  assert.ok(fs.existsSync(path.join(dir, kept, 'mine.rs')), d.said.join(''));
});

test("w11639: a slot whose build output an open request comes back to goes last, and the taker is told when it gets it", (t) => {
  const { root, remote } = world(t);
  const live = [...LIVE, 'cccc3333', 'dddd4444'];
  const owners: Owners = { aaaa1111: own('blocked'), cccc3333: own('active'), dddd4444: own('active') };
  const d = (s: string, ms: number) => at(root, s, NOW + ms, { live, owners, max: 2 });
  // slot1: aaaa1111's, its request blocked on CI, used last; slot2: bbbb2222's, on no open request
  takeSlot(d('aaaa1111', 0), { branch: 'feat', remote });
  takeSlot(d('bbbb2222', 0), { remote });
  for (const s of ['slot1', 'slot2']) target(root, s, 1);
  git(['checkout', '-q', '--', '.'], slotCheckout(root, 'slot1'));
  git(['checkout', '-q', '--', '.'], slotCheckout(root, 'slot2'));
  releaseSlot(d('bbbb2222', 1000));
  releaseSlot(d('aaaa1111', 2000));
  assert.ok(fs.existsSync(slotTarget(root, 'slot1')));
  const c = d('cccc3333', 3000);
  assert.equal(takeSlot(c, { branch: 'c', remote }), 'slot2');
  assert.doesNotMatch(c.said.join(''), /build output/);
  const e = d('dddd4444', 4000);
  assert.equal(takeSlot(e, { branch: 'd', remote }), 'slot1');
  assert.match(e.said.join(''), /slot1's build output is from aaaa1111's work on w1 \(feat\), still open/);
});
