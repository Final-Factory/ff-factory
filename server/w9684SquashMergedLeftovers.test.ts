// w9684: closed-request clones whose unpushed local branches are squash-merged PRs, have tip SHAs on GitHub,
// or are recognised throwaway proof branches are DELETE (not KEEP), while unverifiable/dirty/stashed/open stay KEEP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './testTmp.ts';
import {
  isThrowawayProofBranch,
  localWorkWhy,
  setGithubCommitExists,
  setGithubContains,
  setGithubMergedPr,
  unpushedWorkWhy,
} from './cleanup.ts';
import { judgeWithGit, type CleanupFacts } from './cleanupFolders.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'dev@finalfactory.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'dev@finalfactory.com',
    },
  }).trim();

/** Create a bare origin repo + a seed clone with an initial commit on main. */
function makeOrigin(base: string): { bare: string; seed: string; main: string } {
  const bare = path.join(base, 'origin.git');
  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '--bare', '-q');
  const seed = path.join(base, 'seed');
  git(base, 'clone', '-q', bare, seed);
  fs.writeFileSync(path.join(seed, 'README.md'), 'init\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'init');
  const main = git(seed, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(seed, 'push', '-q', '-u', 'origin', main);
  git(bare, 'symbolic-ref', 'HEAD', `refs/heads/${main}`);
  return { bare, seed, main };
}

/** Point a clone's origin URL at a GitHub slug while redirecting git fetches/ls-remote to `bare` via insteadOf. */
function wireGithubRemote(repo: string, bare: string, slug: string): void {
  const url = `https://github.com/${slug}.git`;
  git(repo, 'config', `url.${bare}.insteadOf`, url);
  git(repo, 'remote', 'set-url', 'origin', url);
}

test('w9684: isThrowawayProofBranch matches only recognised throwaway proof branches', () => {
  assert.equal(isThrowawayProofBranch('w7343-proof-m3-165740'), true);
  assert.equal(isThrowawayProofBranch('proof-m3-165736'), true);
  assert.equal(isThrowawayProofBranch('proof/w7343-m3'), true);
  assert.equal(isThrowawayProofBranch('throwaway/smoke-test'), true);
  assert.equal(isThrowawayProofBranch('w7343-throwaway-proof'), true);
  assert.equal(isThrowawayProofBranch('w7343-throwaway-proof-m3'), true);

  assert.equal(isThrowawayProofBranch('w1234-proof-of-concept'), false);
  assert.equal(isThrowawayProofBranch('fix-proof-ui'), false);
  assert.equal(isThrowawayProofBranch('w8158-empty-test-results'), false);
  assert.equal(isThrowawayProofBranch('main'), false);
  assert.equal(isThrowawayProofBranch('master'), false);
});

test('w9684: squash-merged PR with [gone] remote branch is DELETE for closed request, KEEP for dirty/stashed/open/unverifiable', async (t) => {
  const base = tmpDir('ffw-w9684-squash-', t);
  t.after(() => {
    setGithubContains(undefined);
    setGithubMergedPr(undefined);
    setGithubCommitExists(undefined);
  });

  const { bare, seed, main } = makeOrigin(base);
  const root = path.join(base, 'ffw');
  const sessionDir = path.join(root, 'tmp', 'ffa-cd35b9c6');
  const clone = path.join(sessionDir, 'ffu');
  fs.mkdirSync(sessionDir, { recursive: true });
  git(sessionDir, 'clone', '-q', bare, clone);

  // Create feature branch, push it, then squash-merge on origin and delete remote branch -> [gone].
  git(clone, 'checkout', '-q', '-b', 'w8158-empty-test-results');
  fs.writeFileSync(path.join(clone, 'feature.txt'), 'change\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'w8158 feature');
  git(clone, 'push', '-q', '-u', 'origin', 'w8158-empty-test-results');

  // Squash-merge on seed (different commit SHA) and delete remote branch.
  git(seed, 'fetch', '-q', 'origin');
  git(seed, 'merge', '-q', '--squash', 'origin/w8158-empty-test-results');
  git(seed, 'commit', '-q', '-m', 'w8158 feature (#1711)');
  git(seed, 'push', '-q', 'origin', main);
  git(seed, 'push', '-q', 'origin', '--delete', 'w8158-empty-test-results');
  git(clone, 'fetch', '-q', '--prune', 'origin');

  // Verify [gone] state and that local commit is not reachable from origin.
  assert.match(git(clone, 'branch', '-vv'), /\[origin\/w8158-empty-test-results: gone\]/);
  assert.equal(git(clone, 'rev-list', '--count', 'HEAD', '--not', '--remotes'), '1');

  wireGithubRemote(clone, bare, 'Final-Factory/ffu');
  setGithubContains(async () => false); // squash-merged SHA is not an ancestor of main
  setGithubCommitExists(async () => false);

  // Conservative fallback: when gh cannot verify (undefined / API error), stays KEEP.
  setGithubMergedPr(async () => undefined);
  assert.equal(await unpushedWorkWhy(clone), '1 commit on no remote', 'API error/no gh stays KEEP');

  // Conservative fallback: unknown / unmerged branch (false), stays KEEP.
  setGithubMergedPr(async () => false);
  assert.equal(await unpushedWorkWhy(clone), '1 commit on no remote', 'unmerged branch stays KEEP');

  // Rule (a): merged PR for that branch name -> DELETE (undefined).
  const askedPr: string[] = [];
  setGithubMergedPr(async (slug, branch) => {
    askedPr.push(`${slug} ${branch}`);
    return slug === 'Final-Factory/ffu' && branch === 'w8158-empty-test-results';
  });
  assert.equal(await unpushedWorkWhy(clone), undefined, 'squash-merged + [gone] remote is DELETE');
  assert.deepEqual(askedPr, ['Final-Factory/ffu w8158-empty-test-results']);

  // Non-closed request: localWorkWhy still keeps it, and judgeWithGit for an open request keeps it.
  assert.equal(await localWorkWhy(clone), '1 commit on no remote', 'localWorkWhy (non-closed) still keeps it');
  const now = Date.now() + 5000;
  const closedFacts: CleanupFacts = {
    at: new Date(now).toISOString(),
    connected: true,
    root,
    tempRoot: path.join(root, 'tmp'),
    live: [],
    resumable: [],
    sandboxes: [],
    open: [],
    closed: ['w8158'],
    owners: {},
    known: ['cd35b9c6'],
  };
  const openFacts: CleanupFacts = {
    ...closedFacts,
    open: ['w8158'],
    closed: [],
    owners: { cd35b9c6: { requests: [{ id: 'w8158', status: 'active', with: true }] } },
  };
  assert.equal((await judgeWithGit(sessionDir, closedFacts, now)).verdict, 'delete', 'closed request -> DELETE');
  assert.equal((await judgeWithGit(sessionDir, openFacts, now)).verdict, 'keep', 'open request -> KEEP');

  // Dirty working tree: even with merged PR, dirty tree stays KEEP.
  fs.writeFileSync(path.join(clone, 'dirty.txt'), 'uncommitted\n');
  assert.equal(await unpushedWorkWhy(clone), '1 commit on no remote', 'dirty working tree stays KEEP');
  assert.equal((await judgeWithGit(sessionDir, closedFacts, now)).verdict, 'keep', 'dirty tree -> KEEP in judgeWithGit');
  fs.rmSync(path.join(clone, 'dirty.txt'));

  // Stash present: even with merged PR and clean tree, stash stays KEEP.
  fs.writeFileSync(path.join(clone, 'feature.txt'), 'stashed\n');
  git(clone, 'stash', 'push', '-q', '-m', 'wip');
  assert.match((await unpushedWorkWhy(clone)) ?? '', /1 stash/, 'stash stays KEEP');
  git(clone, 'stash', 'drop', '-q');
  assert.equal(await unpushedWorkWhy(clone), undefined, 'clean again -> DELETE');
});

test('w9684: tip SHA reachable on GitHub (rule b) is DELETE for branch and detached HEAD', async (t) => {
  const base = tmpDir('ffw-w9684-sha-', t);
  t.after(() => {
    setGithubContains(undefined);
    setGithubMergedPr(undefined);
    setGithubCommitExists(undefined);
  });

  const { bare } = makeOrigin(base);
  const clone = path.join(base, 'clone');
  git(base, 'clone', '-q', bare, clone);
  git(clone, 'checkout', '-q', '-b', 'local-renamed-branch');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'a\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'commit on renamed branch');
  const tipSha = git(clone, 'rev-parse', 'HEAD');

  wireGithubRemote(clone, bare, 'Final-Factory/ffu');
  setGithubContains(async () => false);
  setGithubMergedPr(async () => false);

  setGithubCommitExists(async () => false);
  assert.equal(await unpushedWorkWhy(clone), '1 commit on no remote', 'SHA missing on GitHub stays KEEP');

  const askedSha: string[] = [];
  setGithubCommitExists(async (slug, sha) => {
    askedSha.push(`${slug} ${sha}`);
    return slug === 'Final-Factory/ffu' && sha === tipSha;
  });
  assert.equal(await unpushedWorkWhy(clone), undefined, 'tip SHA exists on GitHub -> DELETE');
  assert.deepEqual(askedSha, [`Final-Factory/ffu ${tipSha}`]);

  // Detached HEAD: stays KEEP if SHA not on GitHub, DELETE if SHA exists on GitHub.
  git(clone, 'checkout', '-q', '--detach', tipSha);
  git(clone, 'branch', '-D', 'local-renamed-branch');
  setGithubCommitExists(async () => false);
  assert.equal(await unpushedWorkWhy(clone), '1 commit on no remote', 'detached HEAD missing on GitHub stays KEEP');
  setGithubCommitExists(async (slug, sha) => slug === 'Final-Factory/ffu' && sha === tipSha);
  assert.equal(await unpushedWorkWhy(clone), undefined, 'detached HEAD SHA on GitHub -> DELETE');
});

test('w9684: recognised throwaway proof branch (rule c) is DELETE without gh access', async (t) => {
  const base = tmpDir('ffw-w9684-proof-', t);
  t.after(() => {
    setGithubContains(undefined);
    setGithubMergedPr(undefined);
    setGithubCommitExists(undefined);
  });

  const { bare } = makeOrigin(base);
  const clone = path.join(base, 'proof-m3-165736', 'repo');
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  git(base, 'clone', '-q', '--depth', '1', `file://${bare}`, clone);
  git(clone, 'checkout', '-q', '-b', 'w7343-proof-m3-165740');
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'w7343 proof m3 (deleted at once)');

  // Even with gh unavailable (returns undefined), a clean throwaway proof branch is DELETE.
  setGithubContains(async () => undefined);
  setGithubMergedPr(async () => undefined);
  setGithubCommitExists(async () => undefined);
  assert.equal(await unpushedWorkWhy(clone), undefined, 'throwaway proof branch is DELETE');

  // If the clone also has an unverified non-proof branch with unpushed commits, it stays KEEP!
  git(clone, 'branch', 'w9999-real-work');
  assert.equal(await unpushedWorkWhy(clone), '1 commit on no remote', 'extra unverified branch keeps clone KEEP');
});

test('w9684: grafted shallow clone with multiple unpushed branches requires EVERY unpushed branch to be verified', async (t) => {
  const base = tmpDir('ffw-w9684-shallow-', t);
  t.after(() => {
    setGithubContains(undefined);
    setGithubMergedPr(undefined);
    setGithubCommitExists(undefined);
  });

  const { bare, seed } = makeOrigin(base);
  // Make two feature commits on origin, then create a grafted shallow clone holding both branches after they are deleted from origin.
  git(seed, 'checkout', '-q', '-b', 'w8378-panel-toggles');
  fs.writeFileSync(path.join(seed, 'panel.txt'), 'panel\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'w8378 panel toggles');
  git(seed, 'push', '-q', 'origin', 'w8378-panel-toggles');

  git(seed, 'checkout', '-q', '-b', 'w8397-stop-bots-inserters');
  fs.writeFileSync(path.join(seed, 'bots.txt'), 'bots\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'w8397 stop bots');
  git(seed, 'push', '-q', 'origin', 'w8397-stop-bots-inserters');

  // Shallow clone of w8397-stop-bots-inserters, plus shallow fetch of w8378-panel-toggles.
  const shallow = path.join(base, 'ffu-read');
  git(base, 'clone', '-q', '--depth', '1', '--branch', 'w8397-stop-bots-inserters', `file://${bare}`, shallow);
  git(shallow, 'fetch', '-q', '--depth', '1', 'origin', 'w8378-panel-toggles:refs/heads/w8378-panel-toggles');
  assert.equal(git(shallow, 'rev-parse', '--is-shallow-repository'), 'true');

  // Delete both branches from origin and remove remote-tracking refs in the shallow clone so both are unpushed & grafted.
  git(seed, 'push', '-q', 'origin', '--delete', 'w8378-panel-toggles');
  git(seed, 'push', '-q', 'origin', '--delete', 'w8397-stop-bots-inserters');
  git(shallow, 'update-ref', '-d', 'refs/remotes/origin/w8397-stop-bots-inserters');

  wireGithubRemote(shallow, bare, 'Final-Factory/ffu');
  const sha8378 = git(shallow, 'rev-parse', 'refs/heads/w8378-panel-toggles');
  const sha8397 = git(shallow, 'rev-parse', 'refs/heads/w8397-stop-bots-inserters');

  setGithubContains(async () => false);
  setGithubCommitExists(async () => false);

  // Only one of the two unpushed branches has a merged PR -> must stay KEEP.
  setGithubMergedPr(async (_slug, branch) => branch === 'w8397-stop-bots-inserters');
  assert.equal(await unpushedWorkWhy(shallow), '1 commit on no remote, 1 commit of branch w8378-panel-toggles on no remote', 'unverified second branch keeps grafted shallow clone KEEP');

  // Both branches verified (one by merged PR, one by tip SHA on GitHub) -> DELETE.
  setGithubCommitExists(async (_slug, sha) => sha === sha8378);
  assert.equal(await unpushedWorkWhy(shallow), undefined, 'all unpushed branches verified -> grafted shallow clone is DELETE');

  // Both verified by tip SHA alone -> DELETE.
  setGithubMergedPr(async () => false);
  setGithubCommitExists(async (_slug, sha) => sha === sha8378 || sha === sha8397);
  assert.equal(await unpushedWorkWhy(shallow), undefined, 'both tip SHAs on GitHub -> DELETE');
});

test('w9684: unpushed local commit on main is never excused by merged PR branch name', async (t) => {
  const base = tmpDir('ffw-w9684-main-', t);
  t.after(() => {
    setGithubContains(undefined);
    setGithubMergedPr(undefined);
    setGithubCommitExists(undefined);
  });

  const { bare, main } = makeOrigin(base);
  const clone = path.join(base, 'clone');
  git(base, 'clone', '-q', bare, clone);
  fs.writeFileSync(path.join(clone, 'unpushed.txt'), 'local\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'unpushed on main');

  wireGithubRemote(clone, bare, 'Final-Factory/ff-factory');
  setGithubContains(async () => false);
  setGithubCommitExists(async () => false);
  // Even if githubMergedPr were to return true for any branch, main/master is protected and must stay KEEP.
  let askedMain = false;
  setGithubMergedPr(async (_slug, branch) => {
    if (branch === main) askedMain = true;
    return true;
  });
  assert.equal(await unpushedWorkWhy(clone), '1 commit on no remote', 'unpushed commit on main stays KEEP');
  assert.equal(askedMain, false, 'protected default branch name is not queried as a merged PR');
});
