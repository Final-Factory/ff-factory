// w6998's move rescue tests (machine/moveRescue.ts), part: a checkout's other branches and stashes, pushed or bundled.
// Split out of moveRescueTips.test.ts by w9941 (that file ran 186 s on a Windows shard against the job's 180 s per-file
// cap), as w7160 split moveRescue.test.ts in three; their shared helpers and fixtures are in moveRescueTestKit.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { runMoveRescue } from './moveRescue.ts';
import { git, setup, deps } from './moveRescueTestKit.ts';

test('w6998, the eighth review of PR #1673, M-2: another branch\'s unpushed commit and the stashes are rescued and named', async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  git(clone, 'checkout', '-q', '-b', 'side.v1.x');
  fs.writeFileSync(path.join(clone, 'side.txt'), 'side\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'side, never pushed');
  const side = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', 'work');
  // A branch whose tip origin has is not counted.
  git(clone, 'branch', 'pushed-copy', 'work');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'stashed one\n');
  git(clone, 'stash', 'push', '-q');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'stashed two\n');
  git(clone, 'stash', 'push', '-q');
  const stashes = git(clone, 'log', '-g', '--format=%H', 'refs/stash').split('\n');
  assert.equal(git(clone, 'status', '--porcelain'), '');
  // At "warn" they are reported, where before the survey said nothing was unpushed.
  const warn = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], save: false }))).checkouts[0]!;
  assert.deepEqual(warn.others?.map((o) => o.name), ['branch side.v1.x', 'stash@{0}', 'stash@{1}']);
  const { rescueText } = await import('../server/moveRescue.ts');
  assert.match(rescueText({ session: 's', request: 'w1', saved: false, at: '', checkouts: [warn] }, 'pc'), /3 other branch\(es\) or stash\(es\) origin lacks \(branch side\.v1\.x, stash@\{0\}, stash@\{1\}\)/);
  // At "on" each is pushed on a ref of its own beside HEAD's.
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] }))).checkouts[0]!;
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  const extra = c.rescue!.extra!;
  assert.deepEqual(extra.map((e) => e.of), ['branch side.v1.x', 'stash@{0}', 'stash@{1}']);
  assert.deepEqual(extra.map((e) => e.sha), [side, ...stashes]);
  for (const e of extra) assert.equal(git(origin, 'rev-parse', `refs/heads/${e.ref}`), e.sha, e.ref);
  assert.match(extra[0]!.ref, /^rescue\/move\/w9999-abcdef12-branch-side-v1-x-[0-9a-f]{8}$/);
  assert.equal(git(origin, 'show', `${extra[1]!.sha}:a.txt`), 'stashed two');
  // Untouched: the checkout's branches, stashes and work tree.
  assert.equal(git(clone, 'log', '-g', '--format=%H', 'refs/stash'), stashes.join('\n'));
  assert.equal(git(clone, 'rev-parse', 'side.v1.x'), side);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the eighth review of PR #1673, M-2: with no push, the other tips go in the same bundle', async () => {
  const { root, clone } = setup();
  git(clone, 'checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(clone, 'side.txt'), 'side\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'side');
  const side = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', 'work');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], originPrivate: async () => false });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.pushed, false);
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', path.join(root, 'origin.git'), fresh);
  git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.extra![0]!.ref}:got`);
  assert.equal(git(fresh, 'rev-parse', 'got'), side);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the eighth review of PR #1673, L-2: a commit pushed only to another remote is unpushed for origin', async () => {
  const { root, clone } = setup();
  const up = path.join(root, 'upstream.git');
  fs.mkdirSync(up);
  git(up, 'init', '--bare', '-q');
  git(clone, 'remote', 'add', 'upstream', up);
  fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'upstream only');
  git(clone, 'push', '-q', 'upstream', 'work');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], save: false }))).checkouts[0]!;
  assert.equal(c.unpushed, 1, JSON.stringify(c));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, H-1: an ffu slot rescues only its own HEAD and files, never the shared clone\'s other branches or stash', async () => {
  const { root, origin } = setup();
  const shared = path.join(root, 'repo');
  git(root, 'clone', '--bare', '-q', origin, shared);
  const slot1 = path.join(root, 'slot1', 'ffu');
  const slot2 = path.join(root, 'slot2', 'ffu');
  git(shared, 'worktree', 'add', '-q', '-b', 'wa', slot1, 'work');
  git(shared, 'worktree', 'add', '-q', '-b', 'other-workers-branch', slot2, 'work');
  fs.writeFileSync(path.join(slot2, 'b.txt'), 'worker B\n');
  git(slot2, 'add', '-A');
  git(slot2, 'commit', '-q', '-m', 'worker B, never pushed');
  fs.writeFileSync(path.join(slot2, 'a.txt'), 'B stashed\n');
  git(slot2, 'stash', 'push', '-q');
  fs.writeFileSync(path.join(slot1, 'a.txt'), 'worker A\n');
  const d = deps(root, { targets: [{ dir: slot1, label: 'ffu slot1', slot: 'slot1', commonDir: shared }] });
  const r = await runMoveRescue(d);
  const c = r.checkouts[0]!;
  assert.equal(c.others, undefined, JSON.stringify(c));
  assert.equal(c.rescue?.extra, undefined, JSON.stringify(c));
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  assert.equal(git(origin, 'show', `${c.rescue!.ref}:a.txt`), 'worker A');
  assert.deepEqual(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/rescue').split('\n'), [`refs/heads/${c.rescue!.ref}`]);
  const { rescueText } = await import('../server/moveRescue.ts');
  assert.doesNotMatch(rescueText(r, 'pc'), /other-workers-branch|stash/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, H-1: a rescue/* branch of a checkout of its own is a rescue already, not other work', async () => {
  const { root, clone } = setup();
  git(clone, 'checkout', '-q', '-b', 'rescue/ffu-slot/slot1-1234abcd-0123abcd');
  fs.writeFileSync(path.join(clone, 'r.txt'), 'an earlier rescue\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'w5885 rescue');
  git(clone, 'checkout', '-q', 'work');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], save: false }))).checkouts[0]!;
  assert.equal(c.others, undefined, JSON.stringify(c));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, M-2: a stash alone, HEAD at origin\'s tip, gives a bundle of the stash, not of origin\'s history', async () => {
  const { root, clone } = setup();
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(clone, 'a.txt'), `history ${i}\n`);
    git(clone, 'commit', '-q', '-am', `history ${i}`);
  }
  git(clone, 'push', '-q', 'origin', 'work');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'stashed\n');
  git(clone, 'stash', 'push', '-q');
  const stash = git(clone, 'rev-parse', 'refs/stash');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], originPrivate: async () => false });
  const r = await runMoveRescue(d);
  const c = r.checkouts[0]!;
  assert.equal(c.rescue?.headOnOrigin, true, JSON.stringify(c));
  const bundle = d.published.find((f) => f.endsWith('.bundle'))!;
  // A bundle's header: each "-<sha>" line is a commit it needs and does not hold; one with none holds the whole history.
  const header = fs.readFileSync(bundle).subarray(0, 4096).toString('latin1').split('\n\n')[0]!.split('\n');
  assert.ok(header.some((l) => l.startsWith('-')), header.join('\n'));
  assert.deepEqual(header.filter((l) => /^[0-9a-f]{40}/.test(l)).map((l) => l.split(' ')[1]), [`refs/heads/${c.rescue!.extra![0]!.ref}`]);
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', path.join(root, 'origin.git'), fresh);
  git(fresh, 'fetch', '-q', bundle, `${c.rescue!.extra![0]!.ref}:got`);
  assert.equal(git(fresh, 'rev-parse', 'got'), stash);
  const { rescueText } = await import('../server/moveRescue.ts');
  const text = rescueText(r, 'pc');
  assert.ok(text.includes(`git fetch <file> ${c.rescue!.extra![0]!.ref}`), text);
  assert.ok(!text.includes(` as ${c.rescue!.ref}`), text);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, L-1: two branch names that come out the same at one tip share one ref, and the push lands', async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  git(clone, 'checkout', '-q', '-b', 'side.x');
  fs.writeFileSync(path.join(clone, 'side.txt'), 'side\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'side');
  git(clone, 'branch', 'side-x');
  git(clone, 'checkout', '-q', 'work');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] }))).checkouts[0]!;
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  assert.equal(c.rescue!.extra!.length, 1, JSON.stringify(c));
  assert.equal(c.rescue!.extra![0]!.of, 'branch side-x, branch side.x');
  fs.rmSync(root, { recursive: true, force: true });
});
