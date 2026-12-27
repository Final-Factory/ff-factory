import { NOW, at, git, own, target, world, type Owners } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CHECKOUT_LOOK_TAG, readSlotState, releaseSlot, slotCheckout, slotTarget, sweepSlots, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';

/**
 * w11639: what a worker left in a slot it released is safe before the next take resets it: on a rescue branch in the shared
 * clone and on origin, or the take is refused with the files as they were.
 */
const LIVE = ['aaaa1111', 'bbbb2222'];
const mail = ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com'];
type World = { root: string; remote: string; wt: string };

/** slot1, released clean by aaaa1111 on `feat`; what a test then does there is a leftover nobody told the take of. */
function released(t: Parameters<typeof world>[0]): World {
  const { root, remote } = world(t);
  const a = at(root, 'aaaa1111', NOW, { live: LIVE });
  takeSlot(a, { branch: 'feat', remote });
  releaseSlot(a);
  return { root, remote, wt: slotCheckout(root, 'slot1') };
}
const put = (w: World, f: string, text: string) => fs.writeFileSync(path.join(w.wt, f), text);
const read = (w: World, f: string) => fs.readFileSync(path.join(w.wt, f), 'utf8');
const commit = (w: World, m: string) => {
  git(['add', '-A'], w.wt);
  git([...mail, 'commit', '-qm', m], w.wt);
  return git(['rev-parse', 'HEAD'], w.wt);
};
/** bbbb2222's take; `change` may break its git. What it said about the checkout. */
function take(w: World, branch?: string, change?: (d: FfuSlotDeps) => void) {
  const d = at(w.root, 'bbbb2222', NOW + 60_000, { live: LIVE });
  change?.(d);
  let error: Error | undefined;
  try {
    takeSlot(d, { branch, remote: w.remote });
  } catch (e) {
    error = e as Error;
  }
  const lines = d.said.filter((l) => l.includes(CHECKOUT_LOOK_TAG));
  assert.equal(lines.length, 1, `one line per take: ${d.said.join('')}`);
  assert.ok(fs.readFileSync(path.join(w.root, 'ffu-sandboxes', 'take-sweep.log'), 'utf8').includes(lines[0]!.slice(lines[0]!.indexOf(CHECKOUT_LOOK_TAG)).trim()), 'the same line is in the log');
  return { error, line: lines[0]!, said: d.said.join('') };
}
/** The one rescue the take listed: its branch, there in the shared clone and on origin at the same commit. */
function rescue(w: World) {
  const all = readSlotState(w.root).rescues ?? [];
  assert.equal(all.length, 1, JSON.stringify(all));
  const { branch, sha } = all[0]!;
  assert.equal(git(['rev-parse', branch], path.join(w.root, 'ffu-sandboxes', 'repo')), sha);
  assert.equal(git(['rev-parse', branch], w.remote), sha);
  return { branch, sha, show: (f: string) => git(['show', `${branch}:${f}`], w.remote) };
}
/** The slot is still released, and holds what it held. */
const untaken = (w: World) => assert.equal(readSlotState(w.root).slots[0]!.holder, undefined);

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

// Each look and each step of the save, failing as a timeout or a git that did not start does (127).
const breaks: [string, (args: string[]) => boolean][] = [
  ['the look at the files', (a) => a.includes('status')],
  ['the look at marked files', (a) => a[0] === 'ls-files' && a.includes('-v')],
  ['the look at the stashes', (a) => a.includes('refs/stash')],
  ['the rescue commit', (a) => a.includes('commit')],
  ['the copy to the shared clone', (a) => a[0] === 'fetch' && a.at(-1)!.includes('rescue/')],
  ['the read-back', (a) => a.at(-1)!.endsWith('^{commit}') && a.at(-1)!.includes('rescue/')],
];
for (const [what, hit] of breaks)
  test(`w11639: when ${what} fails, the take is refused, says so, and every file is still there`, (t) => {
    const w = released(t);
    const looks = what === 'the look at the stashes';
    if (!looks) put(w, 'feat.rs', '// edited\n');
    git(['checkout', '-q', '--detach'], w.wt);
    const sha = looks ? commit0(w) : git(['rev-parse', 'HEAD'], w.wt);
    const { error, line } = take(w, undefined, (d) => {
      const real = d.git;
      d.git = (args, ...rest) => (hit(args) ? { code: 127, out: '', err: 'spawnSync git ETIMEDOUT' } : real(args, ...rest));
    });
    assert.ok(error, 'refused');
    assert.match(line, /slot1: not taken, its files left as they were: /);
    untaken(w);
    // a commit made before the failing step holds the edit instead of the files alone: nothing moved off it
    assert.equal(read(w, looks ? 'c.rs' : 'feat.rs'), looks ? 'c' : '// edited\n');
    if (!looks && !/shared clone|read-back/.test(what)) assert.equal(git(['rev-parse', 'HEAD'], w.wt), sha);
  });
function commit0(w: World) {
  put(w, 'c.rs', 'c');
  return commit(w, 'detached');
}

test('w11639: when the look for unpushed commits fails, the commit is saved all the same', (t) => {
  const w = released(t);
  git(['checkout', '-q', '--detach'], w.wt);
  const sha = commit0(w);
  const { error, line } = take(w, undefined, (d) => {
    const real = d.git;
    d.git = (args, ...rest) => (args[0] === 'log' && args.includes('--remotes') ? { code: 127, out: '', err: 'spawnSync git ETIMEDOUT' } : real(args, ...rest));
  });
  assert.equal(error, undefined);
  assert.equal(rescue(w).sha, sha);
  assert.match(line, /its commits cannot be read .*; saved on rescue\//);
});

test('w11639: a rescue that reads back as another commit refuses the take', (t) => {
  const w = released(t);
  put(w, 'feat.rs', '// edited\n');
  const { error } = take(w, undefined, (d) => {
    const real = d.git;
    d.git = (args, ...rest) => (args.at(-1)!.includes('rescue/') && args.at(-1)!.endsWith('^{commit}') ? { code: 0, out: `${'0'.repeat(40)}\n`, err: '' } : real(args, ...rest));
  });
  assert.match(error!.message, /reads back as 00000000.*was not saved/);
  assert.equal(read(w, 'feat.rs'), '// edited\n');
});

test('w11639: a look for the branch that fails is not "no such branch": the local branch keeps its unpushed commits', (t) => {
  const w = released(t);
  put(w, 'more.rs', '1');
  const sha = commit(w, 'not pushed');
  git(['checkout', '-q', '--detach', 'origin/main'], w.wt);
  const { error } = take(w, 'feat', (d) => {
    const real = d.git;
    d.git = (args, ...rest) => (args.at(-1) === 'refs/heads/feat' && args[0] === 'rev-parse' ? { code: 127, out: '', err: 'ETIMEDOUT' } : real(args, ...rest));
  });
  assert.match(error!.message, /whether refs\/heads\/feat exists cannot be read/);
  assert.equal(git(['rev-parse', 'feat'], w.wt), sha);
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
