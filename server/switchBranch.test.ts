import './testLocalRemotes.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { explainCheckoutError, switchBranch } from './switchBranch.ts';
import { savedBranch } from './saveWork.ts';

function repos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-switch-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'pipe' }).toString().trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  git(work, 'switch', '-q', '-c', 'master');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(work, 'push', '-q', '-u', 'origin', 'master');
  git(work, 'switch', '-q', '-c', 'sandbox/a');
  return { root, origin, work, git, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('switch: refuses uncommitted changes and names them', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  fs.writeFileSync(path.join(r.work, 'x.txt'), 'x');
  r.git(r.work, 'add', 'x.txt');
  await assert.rejects(switchBranch({ dir: r.work, branch: 'other' }), /1 uncommitted change\(s\) \(x\.txt\)/);
  assert.equal(r.git(r.work, 'branch', '--show-current'), 'sandbox/a', 'nothing switched');
});

test('switch: pushes stranded commits, then creates the new branch from origin/master', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  r.git(r.work, 'commit', '-q', '--allow-empty', '-m', 'work in progress');
  fs.writeFileSync(path.join(r.work, 'scratch.txt'), 'untracked');
  const res = await switchBranch({ dir: r.work, branch: '098-belts' });
  assert.equal(res.from, 'sandbox/a');
  assert.equal(res.to, '098-belts');
  assert.match(res.notes.join('; '), /pushed 1 unpushed commit\(s\) of sandbox\/a first; created 098-belts from origin\/master; 1 untracked file\(s\) came along/);
  assert.equal(r.git(r.origin, 'log', '-1', '--format=%s', 'sandbox/a'), 'work in progress', 'the commit is safe on origin');
  assert.equal(r.git(r.work, 'log', '-1', '--format=%s'), 'base');
});

test('w2079: commits whose push another worker\'s push refuses go to a backup branch, and the switch goes on', async (t) => {
  // m5/slot3 on 2026-10-24: a duplicate of w1903's worker left 41 commits on w1903-station-stop-circuits, the owner pushed
  // the branch meanwhile, and every switch there failed on "pushing w1903-station-stop-circuits failed ... fetch first".
  const r = repos();
  t.after(r.cleanup);
  r.git(r.work, 'push', '-q', '-u', 'origin', 'sandbox/a');
  const other = path.join(r.root, 'other');
  execFileSync('git', ['clone', '-q', '-b', 'sandbox/a', r.origin, other], { stdio: 'pipe' });
  r.git(other, 'commit', '-q', '--allow-empty', '-m', 'the owner\'s work');
  r.git(other, 'push', '-q');
  r.git(r.work, 'commit', '-q', '--allow-empty', '-m', 'the duplicate\'s work');
  const sha = r.git(r.work, 'rev-parse', '--short=10', 'HEAD');
  const res = await switchBranch({ dir: r.work, branch: 'w2073-belts' });
  assert.equal(res.to, 'w2073-belts');
  assert.match(res.notes.join('; '), new RegExp(`its 1 unpushed commit\\(s\\) were pushed to the backup branch ff-backup/sandbox/a-${sha}, not to sandbox/a; created w2073-belts`));
  assert.equal(r.git(r.origin, 'log', '-1', '--format=%s', `ff-backup/sandbox/a-${sha}`), 'the duplicate\'s work', 'kept on origin');
  assert.equal(r.git(r.origin, 'log', '-1', '--format=%s', 'sandbox/a'), 'the owner\'s work', 'the owner\'s branch is untouched');
  assert.equal(r.git(r.work, 'branch', '--show-current'), 'w2073-belts');
});

test('switch: tracks a branch that only exists on origin; fast-forwards a local one that lags', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const other = path.join(r.root, 'other');
  execFileSync('git', ['clone', '-q', r.origin, other], { stdio: 'pipe' });
  r.git(other, 'switch', '-q', '-c', 'feature/x', 'origin/master');
  r.git(other, 'commit', '-q', '--allow-empty', '-m', 'remote work');
  r.git(other, 'push', '-q', '-u', 'origin', 'feature/x');
  let res = await switchBranch({ dir: r.work, branch: 'feature/x' });
  assert.match(res.notes[0], /checked out feature\/x from origin/);
  assert.equal(r.git(r.work, 'log', '-1', '--format=%s'), 'remote work');

  r.git(r.work, 'switch', '-q', 'sandbox/a');
  r.git(other, 'commit', '-q', '--allow-empty', '-m', 'more remote work');
  r.git(other, 'push', '-q');
  res = await switchBranch({ dir: r.work, branch: 'feature/x' });
  assert.match(res.notes.join('; '), /fast-forwarded feature\/x/);
  assert.equal(r.git(r.work, 'log', '-1', '--format=%s'), 'more remote work');
});

test('switch: master with unpushed commits is left for a person; a branch in another worktree is explained', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  r.git(r.work, 'switch', '-q', 'master');
  r.git(r.work, 'commit', '-q', '--allow-empty', '-m', 'local only');
  await assert.rejects(switchBranch({ dir: r.work, branch: 'sandbox/a' }), /master has 1 commit\(s\) that are on no remote/);
  r.git(r.work, 'reset', '-q', '--hard', 'origin/master');
  const wt = path.join(r.root, 'wt');
  r.git(r.work, 'worktree', 'add', '-q', wt, 'sandbox/a');
  await assert.rejects(switchBranch({ dir: r.work, branch: 'sandbox/a', nameOf: () => 'sandbox sb2' }), /Branch sandbox\/a is checked out in another worktree \(sandbox sb2\)/);
  assert.equal(explainCheckoutError("fatal: 'x' is already used by worktree at 'C:/ffsb/sb2'", 'x'), "Branch x is checked out in another worktree at C:/ffsb/sb2. Switch that one to another branch first; git does not allow one branch in two worktrees.");
  await assert.rejects(switchBranch({ dir: r.work, branch: '-f' }), /not a valid branch name/);
});

test("w5068: while the branch's pull request CI runs, its unpushed commits go to a side branch and origin's branch tip is unchanged", async (t) => {
  const r = repos();
  t.after(r.cleanup);
  r.git(r.work, 'commit', '-q', '--allow-empty', '-m', 'the head CI runs on');
  r.git(r.work, 'push', '-q', '-u', 'origin', 'sandbox/a');
  const head = r.git(r.origin, 'rev-parse', 'sandbox/a');
  r.git(r.work, 'commit', '-q', '--allow-empty', '-m', 'made after the CI wait began');
  const tip = r.git(r.work, 'rev-parse', '--short=10', 'HEAD');
  const res = await switchBranch({ dir: r.work, branch: '098-belts', holdPush: 'CI runs on Final-Factory/FinalFactory#4137' });
  assert.equal(r.git(r.origin, 'rev-parse', 'sandbox/a'), head, 'no push to the PR branch: its CI run is not cancelled');
  assert.equal(r.git(r.origin, 'log', '-1', '--format=%s', savedBranch('sandbox/a', tip)), 'made after the CI wait began', 'the commit is safe on origin');
  assert.match(res.notes.join('; '), /1 unpushed commit\(s\) of sandbox\/a were pushed to the side branch ff-saved\/sandbox\/a-\w+, not to sandbox\/a \(CI runs on Final-Factory\/FinalFactory#4137/);
  assert.equal(res.to, '098-belts', 'the switch goes on');
  assert.equal(r.git(r.work, 'log', '-1', '--format=%s', 'sandbox/a'), 'made after the CI wait began', 'the local branch keeps it');
});

test('w7790: the switch\'s push and fetch run under the daemon\'s protocol list, which a local origin swapped in after the check cannot pass', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  // The test kit lets the guard pass this local origin; the list a daemon uses (https and ssh only) stands for a URL
  // a worker changed after the check: git refuses the transport, and nothing reaches the repository.
  (globalThis as { ffTestAllowProtocol?: string }).ffTestAllowProtocol = 'https:ssh';
  t.after(() => delete (globalThis as { ffTestAllowProtocol?: string }).ffTestAllowProtocol);
  r.git(r.work, 'commit', '-q', '--allow-empty', '-m', 'work in progress');
  await assert.rejects(switchBranch({ dir: r.work, branch: 'other' }), /transport 'file' not allowed/);
  assert.throws(() => r.git(r.origin, 'rev-parse', '--verify', '--quiet', 'refs/heads/sandbox/a'), 'nothing was pushed');
  // With nothing to push, the fetch is refused the same way.
  r.git(r.work, 'switch', '-q', 'master');
  r.git(r.work, 'switch', '-q', '-c', 'sandbox/b');
  await assert.rejects(switchBranch({ dir: r.work, branch: 'other' }), /git fetch failed: .*transport 'file' not allowed/s);
  assert.equal(r.git(r.work, 'branch', '--show-current'), 'sandbox/b', 'nothing switched');
});
