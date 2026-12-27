/** w11022: branches, tags, clones of clones, a remote named by this computer and one a test planted, when the remote is a folder (split from w11022LocalRemotes.test.ts, w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { planCleanup, setGithubCommitExists, setGithubContains, setGithubMergedPr, unpushedWorkWhy, type CleanupGuard } from './cleanup.ts';
import { NO_CONFIG } from './testGitConfig.ts';
import { both, git, pair, place, repo, work } from './test/localRemotes.fixtures.ts';

test('w11022: branches, tags, a worktree\'s commit and a submodule are judged the same way', async (t) => {
  const { s, out } = place(t);
  const [a, b] = pair(s);
  git(out, 'init', '-q', '--bare', 'c.git');
  git(a, 'remote', 'add', 'away', path.join(out, 'c.git'));
  git(a, 'push', '-q', 'away', 'main');
  const why = () => unpushedWorkWhy(a, undefined, 0, s);
  assert.equal(await why(), undefined);
  git(a, 'checkout', '-q', '-b', 'side');
  work(a);
  git(a, 'push', '-q', 'origin', 'side');
  git(a, 'checkout', '-q', 'main');
  assert.match((await why()) ?? '', /1 commit of branch side on no remote/);
  git(a, 'tag', 'kept', 'side');
  git(a, 'push', '-q', 'origin', 'kept');
  git(a, 'branch', '-qD', 'side');
  git(a, 'update-ref', '-d', 'refs/remotes/origin/side');
  assert.match((await why()) ?? '', /1 commit of tag kept on no remote/);
  git(a, 'worktree', 'add', '-q', '--detach', path.join(s, 'wt'), 'kept');
  git(a, 'tag', '-d', 'kept');
  assert.match((await why()) ?? '', /1 commit of worktree wt on no remote/);

  const outer = repo(path.join(s, 'outer'));
  git(outer, 'submodule', 'add', '-q', b, 'sub');
  git(outer, 'commit', '-qm', 'sub');
  git(out, 'init', '-q', '--bare', 'o.git');
  git(outer, 'remote', 'add', 'away', path.join(out, 'o.git'));
  git(outer, 'push', '-q', 'away', 'main');
  work(path.join(outer, 'sub'));
  git(path.join(outer, 'sub'), 'push', '-q', 'origin', 'HEAD:refs/heads/from-sub');
  assert.match((await unpushedWorkWhy(outer, undefined, 0, s)) ?? '', /submodule sub: 1 commit on no remote/);
  git(outer, 'submodule', '--quiet', 'deinit', '-f', 'sub');
  assert.match((await unpushedWorkWhy(outer, undefined, 0, s)) ?? '', /submodule git folder .*sub: \d commits? on no remote/, 'its git folder alone');
});

test('w11022: a clone of a clone of GitHub goes when GitHub has its commits, and stays when it does not say so', async (t) => {
  const { s } = place(t);
  const big = repo(path.join(s, 'big'));
  git(big, 'remote', 'add', 'origin', 'https://github.com/Final-Factory/no-such-repo.git');
  git(big, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(s, 'clone', '-q', big, 'small');
  const small = path.join(s, 'small');
  for (const why of both) assert.equal(await why(small, undefined, 0, s), undefined, 'the first clone fetched it from GitHub');
  work(small);
  git(small, 'push', '-q', 'origin', 'HEAD:refs/heads/more');
  const sha = git(small, 'rev-parse', 'HEAD');
  let onGithub: boolean | undefined;
  setGithubCommitExists(async (_slug, x) => (x === sha ? onGithub : undefined));
  setGithubContains(async () => undefined);
  setGithubMergedPr(async () => undefined);
  t.after(() => {
    setGithubCommitExists(undefined);
    setGithubContains(undefined);
    setGithubMergedPr(undefined);
  });
  assert.match((await unpushedWorkWhy(small, undefined, 0, s)) ?? '', /1 commit on no remote/);
  onGithub = true;
  assert.equal(await unpushedWorkWhy(small, undefined, 0, s), undefined);
});

test('w11022: the portal\'s own clean-up keeps an old folder with such a pair', async (t) => {
  const { root } = place(t);
  const old = path.join(root, 'old');
  pair(path.join(old, 'one'));
  fs.mkdirSync(path.join(old, 'plain'));
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(root, 'home') };
  const items = await planCleanup({ rules: [{ id: 'temp-old', dir: old, olderThanHours: 1, what: 'old', repos: 'pushed' }], guard, now: Date.now() + 48 * 3_600_000 });
  assert.deepEqual(items.map((i) => path.basename(i.path)), ['plain']);
});

test('w11022: a remote that is this computer by its own name, in the folder or gone, is no proof either', async (t) => {
  const { s, out } = place(t);
  const [a, b] = pair(s);
  const why = () => unpushedWorkWhy(a, undefined, 0, s);
  const slashed = b.replace(/\\/g, '/').replace(/^(?!\/)/, '/');
  for (const url of [`file://localhost${slashed}`, `me@localhost:${slashed}`, `ssh://me@localhost:22${slashed}`, slashed.replace(/^\/(?=[a-z]:)/i, '').replace(/\.git$/, '')]) {
    git(a, 'remote', 'set-url', 'origin', url);
    assert.match((await why()) ?? '', /2 commits on no remote/, url);
  }
  // A bare % in a file URL is taken as written: it threw, and the finished clone was never judged.
  const odd = path.join(out, '100%', 'o.git');
  git(out, 'init', '-q', '--bare', odd);
  git(a, 'push', '-q', odd, 'main');
  git(a, 'remote', 'set-url', 'origin', `file://${odd.replace(/\\/g, '/').replace(/^(?!\/)/, '/')}`);
  assert.equal(await why(), undefined);
  // A path that a rule turns into GitHub is judged as GitHub.
  git(a, 'remote', 'add', 'gh', '/nowhere/r.git');
  git(a, 'config', 'url.https://github.com/Final-Factory/.insteadOf', '/nowhere/');
  assert.equal(await why(), undefined);
  git(a, 'remote', 'remove', 'gh');
  fs.writeFileSync(path.join(odd, 'objects', '.DS_Store'), 'x');
  assert.equal(await why(), undefined, 'a stray file among its objects');
  // Gone from under its parent folder: no server is meant.
  git(a, 'remote', 'set-url', 'origin', `ssh://localhost${out.replace(/\\/g, '/').replace(/^(?!\/)/, '/')}/was.git`);
  assert.match((await why()) ?? '', /2 commits on no remote/);
  git(a, 'remote', 'set-url', 'origin', `file://${odd.replace(/\\/g, '/').replace(/^(?!\/)/, '/')}`);
  // The folder it was pushed to is emptied, then removed: what it is known to have had is nowhere now.
  for (const left of ['objects', '.']) {
    fs.rmSync(path.join(odd, left), { recursive: true, force: true });
    if (left !== '.') fs.mkdirSync(path.join(odd, left));
    assert.match((await why()) ?? '', /2 commits on no remote/, `without ${left}`);
  }
  // A server on this computer may mean another place by the same path.
  git(a, 'remote', 'set-url', 'origin', 'ssh://git@localhost:2222/no-such/r.git');
  assert.equal(await why(), undefined);
});

test('w11022: a clone whose origin a test planted outside an inner worker folder goes with the outer one, and one real commit keeps it', async (t) => {
  const { s } = place(t);
  // finishedBulk.test.ts run by a worker and killed: ffa-A/ff-finished-x/{origin, tmp/ffa-B/w2093-head}
  const base = path.join(s, 'ff-finished-7tR0P4');
  const inner = path.join(base, 'tmp', 'ffa-ce01c2ff');
  const origin = path.join(base, 'origin');
  fs.mkdirSync(inner, { recursive: true });
  const by = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' } });
  by(base, 'init', '-q', origin);
  by(origin, 'commit', '-q', '--allow-empty', '-m', 'first');
  const clone = path.join(inner, 'w2093-head');
  by(inner, 'clone', '-q', origin, clone);
  for (const r of [origin, clone]) assert.equal(await unpushedWorkWhy(r, undefined, 0, s), undefined, r);
  assert.ok(await unpushedWorkWhy(clone, undefined, 0, inner) === undefined, 'its origin stays when only the inner folder goes');
  work(clone);
  assert.match((await unpushedWorkWhy(clone, undefined, 0, s)) ?? '', /on no remote/, 'a commit by someone who is no test');
});
