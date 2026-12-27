/** w11050: a remote that is a folder is asked what it holds now, and refs of any name count as a repository's own. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failGitForTests, localWorkWhy, setGithubCommitExists, setGithubContains, setGithubMergedPr, unpushedWorkWhy } from './cleanup.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (dir: string, m: string) => (git(dir, 'commit', '-q', '--allow-empty', '-m', m), git(dir, 'rev-parse', 'HEAD'));

/** A repository `b` outside a worker's temp folder `s`, and its clone `a` in it with a commit of its own on branch `side`, not pushed. */
function place(t: { after: (fn: () => void) => void }, bare = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11050-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const s = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  const seed = path.join(root, 'seed');
  for (const d of [s, seed]) fs.mkdirSync(d, { recursive: true });
  git(seed, 'init', '-q', '-b', 'main');
  commit(seed, 'one');
  const b = path.join(root, bare ? 'b.git' : 'b');
  git(root, 'clone', '-q', ...(bare ? ['--bare'] : []), seed, b);
  git(b, 'remote', 'remove', 'origin');
  const a = path.join(s, 'a');
  git(s, 'clone', '-q', b, a);
  git(a, 'checkout', '-q', '-b', 'side');
  const sha = commit(a, 'mine');
  const stays = async (dir: string, re: RegExp, why?: string) => {
    for (const f of [unpushedWorkWhy, localWorkWhy]) assert.match((await f(dir, undefined, 0, s)) ?? 'goes', re, why!);
  };
  const goes = async (dir: string, why?: string) => {
    for (const f of [unpushedWorkWhy, localWorkWhy]) assert.equal(await f(dir, undefined, 0, s), undefined, why!);
  };
  return { root, s, a, b, sha, stays, goes };
}
/** GitHub has nothing. */
function noGithub(t: { after: (fn: () => void) => void }) {
  setGithubContains(async () => false);
  setGithubCommitExists(async () => false);
  setGithubMergedPr(async () => false);
  t.after(() => (setGithubContains(undefined), setGithubCommitExists(undefined), setGithubMergedPr(undefined)));
}

test('w11050: a local remote that dropped the branch proves nothing, and one that has it does', async (t) => {
  const { a, b, stays, goes } = place(t);
  git(a, 'push', '-q', '-u', 'origin', 'side');
  await goes(a, 'pushed: an ordinary finished clone');
  git(b, 'branch', '-m', 'side', 'renamed');
  await goes(a, 'the remote has it under another name');
  // The remote moves on, and drops the old name: the clone has none of its tips, yet only its new commit counts.
  for (const r of ['main', 'renamed']) git(b, 'update-ref', `refs/heads/${r}`, git(b, 'commit-tree', '-p', r, '-m', 'later', `${r}^{tree}`));
  await goes(a, 'in the history of a later commit there');
  commit(a, 'more');
  await stays(a, /^1 commit on no remote$/);
  git(a, 'reset', '-q', '--hard', 'HEAD~1');
  git(b, 'branch', '-D', 'renamed');
  await stays(a, /1 commit on no remote/);
  git(a, 'checkout', '-q', 'main');
  await stays(a, /1 commit of branch side on no remote/);
  git(a, 'branch', '-D', 'side');
  await stays(a, /1 commit of refs\/remotes\/origin\/side on no remote/, 'the tracking ref is the last that has it');
});

test('w11050: a remote pointed at another folder proves nothing for what the first one held', async (t) => {
  const { root, a, b, stays, goes } = place(t);
  git(a, 'push', '-q', '-u', 'origin', 'side');
  const c = path.join(root, 'c.git');
  git(root, 'clone', '-q', '--bare', b, c);
  git(c, 'update-ref', '-d', 'refs/heads/side');
  git(a, 'remote', 'set-url', 'origin', c);
  await stays(a, /1 commit on no remote/);
  git(a, 'push', '-q', 'origin', 'side');
  await goes(a);
});

test('w11050: tracking refs of a remote no longer in the config prove nothing', async (t) => {
  const { a, b, sha, stays, goes } = place(t);
  noGithub(t);
  git(a, 'push', '-q', '-u', 'origin', 'side');
  git(a, 'config', '--remove-section', 'remote.origin');
  assert.equal(git(a, 'rev-parse', 'refs/remotes/origin/side'), sha);
  await stays(a, /2 commits on no remote/);
  // A network remote beside it: its own refs count as before, the lost one's do not.
  git(a, 'config', 'remote.hub.url', 'https://127.0.0.1:1/x/y');
  git(a, 'config', 'remote.hub.fetch', '+refs/heads/*:refs/remotes/hub/*');
  await stays(a, /2 commits on no remote/);
  git(a, 'update-ref', 'refs/remotes/hub/side', sha);
  await goes(a, 'a network remote\'s own tracking ref');
  git(a, 'update-ref', '-d', 'refs/remotes/hub/side');
  git(a, 'config', '--replace-all', 'remote.hub.fetch', '+refs/heads/side:refs/remotes/old/side');
  git(a, 'update-ref', 'refs/remotes/old/side2', sha);
  git(a, 'update-ref', '-d', 'refs/remotes/origin/side');
  await stays(a, /2 commits on no remote/, 'a fetch line for one ref names that ref alone');
  git(a, 'update-ref', 'refs/remotes/old/side', sha);
  await goes(a, 'its fetch line writes there');
  assert.ok(fs.existsSync(b));
});

test('w11050: a commit pushed only to an unusual ref of a clone keeps that clone', async (t) => {
  const { a, b, sha, stays, goes } = place(t, false);
  noGithub(t);
  git(a, 'push', '-q', 'origin', 'side:refs/wip/x');
  await goes(a, 'the other has it');
  // Judged by itself, with GitHub holding all but that commit.
  git(b, 'remote', 'add', 'origin', 'https://127.0.0.1:1/x/y');
  git(b, 'update-ref', 'refs/remotes/origin/main', 'main');
  await stays(b, /1 commit of refs\/wip\/x on no remote/);
  git(b, 'update-ref', 'refs/prefetch/remotes/origin/side', sha);
  await goes(b, 'what git fetched ahead from a network remote counts like its tracking refs');
  git(b, 'update-ref', '-d', 'refs/prefetch/remotes/origin/side');
  setGithubCommitExists(async (_s, x) => x === sha);
  git(b, 'remote', 'set-url', 'origin', 'https://github.com/x/y');
  await goes(b, 'GitHub has it');
});

test('w11050: a tracking ref of a local remote that is gone or dropped the branch keeps the last copy', async (t) => {
  const { a, b, sha, stays, goes } = place(t, false);
  noGithub(t);
  // b fetched a's branch, so a goes; b then holds the only copy, under refs/remotes.
  git(b, 'remote', 'add', 'origin', 'https://127.0.0.1:1/x/y');
  git(b, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(b, 'fetch', '-q', a, '+refs/heads/side:refs/remotes/a/side');
  await goes(a);
  await stays(b, /1 commit of refs\/remotes\/a\/side on no remote/);
  assert.equal(git(b, 'rev-parse', 'refs/remotes/a/side'), sha);
});

test('w11050: a bundle counts for what it holds', async (t) => {
  const { root, s, a, goes, stays } = place(t);
  const whole = path.join(root, 'whole.bundle');
  git(a, 'bundle', 'create', '-q', whole, '--all');
  const c = path.join(s, 'c');
  git(s, 'clone', '-q', '-b', 'side', whole, c);
  await goes(c);
  const part = path.join(root, 'part.bundle');
  git(a, 'bundle', 'create', '-q', part, 'main..side');
  git(c, 'remote', 'set-url', 'origin', part);
  await stays(c, /2 commits on no remote/, 'one that builds on commits it lacks');
  commit(c, 'more');
  git(c, 'remote', 'set-url', 'origin', whole);
  await stays(c, /1 commit on no remote/);
});

test('w11050: a submodule whose remote is a folder is asked now too, populated or not', async (t) => {
  const { root, s, a, b, stays, goes } = place(t);
  git(a, 'push', '-q', 'origin', 'side');
  const sup = path.join(root, 'sup');
  git(root, 'init', '-q', '-b', 'main', sup);
  git(sup, 'submodule', 'add', '-q', b, 'sub');
  git(sup, 'commit', '-q', '-m', 'sub');
  const c = path.join(s, 'c');
  git(s, 'clone', '-q', '--recurse-submodules', sup, c);
  const sub = path.join(c, 'sub');
  git(sub, 'checkout', '-q', 'side');
  git(c, 'commit', '-q', '-a', '-m', 'sub at side');
  git(c, 'push', '-q', 'origin', 'HEAD:refs/heads/up');
  await goes(c, 'pushed');
  git(c, 'submodule', 'deinit', '-q', '-f', 'sub');
  await goes(c, 'pushed, not populated');
  git(b, 'branch', '-D', 'side');
  await stays(c, /submodule git folder .*1 commit on no remote/);
  git(path.join(c, '.git', 'modules', 'sub'), '--git-dir=.', 'update-ref', 'refs/heads/side', 'main');
  git(path.join(c, '.git', 'modules', 'sub'), '--git-dir=.', 'update-ref', '--no-deref', 'HEAD', 'main');
  await stays(c, /submodule git folder .*1 commit on no remote/, 'only its old tracking ref has it');
});

test('w11050: a remote with an address on the network and one in a folder is asked at both', async (t) => {
  const { a, b, stays, goes } = place(t);
  noGithub(t);
  git(a, 'remote', 'set-url', 'origin', 'https://127.0.0.1:1/x/y');
  git(a, 'remote', 'set-url', '--push', 'origin', b);
  git(a, 'push', '-q', 'origin', 'side');
  await goes(a);
  git(b, 'branch', '-D', 'side');
  await stays(a, /1 commit on no remote/);
});

test('w11050: a repository whose remotes are many clones of it reads each one\'s remotes once', async (t) => {
  const { root, s, b } = place(t);
  const hub = path.join(s, 'hub');
  git(s, 'clone', '-q', b, hub);
  const clones = Array.from({ length: 12 }, (_, i) => path.join(s, `c${i}`));
  for (const [i, c] of clones.entries()) {
    git(s, 'clone', '-q', hub, c);
    git(hub, 'remote', 'add', `c${i}`, c);
  }
  let reads = 0;
  failGitForTests((args) => (args.includes('config') && args.includes('--list') && reads++, undefined));
  t.after(() => failGitForTests(undefined));
  for (const r of [hub, ...clones]) assert.equal(await unpushedWorkWhy(r, undefined, 0, s), undefined, path.relative(root, r));
  assert.ok(reads <= clones.length + 2, `${reads} reads of ${clones.length + 2} repositories`);
  // A changed config is read at once.
  git(hub, 'remote', 'remove', 'origin');
  git(b, 'update-ref', 'refs/heads/main', git(b, 'commit-tree', '-m', 'other', 'main^{tree}'));
  assert.match((await unpushedWorkWhy(clones[0]!, undefined, 0, s)) ?? 'goes', /on no remote/);
});

test('w11050: origin named a folder and names GitHub now: the folder\'s tracking refs are not GitHub\'s', async (t) => {
  const { a, b, sha, stays, goes } = place(t);
  noGithub(t);
  git(a, 'push', '-q', '-u', 'origin', 'side');
  git(a, 'remote', 'set-url', 'origin', 'https://127.0.0.1:1/x/y');
  await goes(a, 'the folder has it still');
  git(b, 'branch', '-D', 'side');
  await stays(a, /1 commit on no remote/);
  git(a, 'remote', 'set-url', 'origin', 'https://github.com/x/y');
  setGithubContains(async (_s, x) => x === sha);
  await goes(a, 'GitHub has it');
});

test('w11050: a remote with a fetch line and no address proves nothing', async (t) => {
  const { a, sha, stays } = place(t);
  noGithub(t);
  git(a, 'config', '--unset', 'remote.origin.url');
  git(a, 'update-ref', 'refs/remotes/origin/side', sha);
  await stays(a, /on no remote/);
});

test('w11050: a folder remote that lacks the history before its tips vouches for what it has', async (t) => {
  const { root, a, b, stays, goes } = place(t);
  git(a, 'push', '-q', 'origin', 'side');
  const thin = path.join(root, 'thin.git');
  git(root, 'clone', '-q', '--bare', '--depth', '1', '-b', 'side', `file://${b.replace(/\\/g, '/').replace(/^(?=[a-z]:)/i, '/')}`, thin);
  git(a, 'remote', 'set-url', 'origin', thin);
  await stays(a, /2 commits on no remote/, 'it has the last commit alone');
  // One that borrows its objects from a folder that is gone has none.
  const lent = path.join(root, 'lent.git');
  git(root, 'clone', '-q', '--bare', '--shared', b, lent);
  git(lent, 'remote', 'remove', 'origin');
  git(a, 'remote', 'set-url', 'origin', lent);
  await goes(a);
  fs.renameSync(b, `${b}-gone`);
  await stays(a, /2 commits on no remote/);
});

test('w11050: a clone of a shallow folder goes: the folder has all the clone has', async (t) => {
  const { root, s, b, goes } = place(t);
  const url = (p: string) => `file://${p.replace(/\\/g, '/').replace(/^(?=[a-z]:)/i, '/')}`;
  git(b, 'update-ref', 'refs/heads/main', git(b, 'commit-tree', '-p', 'main', '-m', 'two', 'main^{tree}'));
  const thin = path.join(root, 'thin.git');
  git(root, 'clone', '-q', '--bare', '--depth', '1', url(b), thin);
  git(thin, 'remote', 'remove', 'origin');
  const c = path.join(s, 'c');
  git(s, 'clone', '-q', url(thin), c);
  await goes(c);
});

test('w11050: a damaged bundle counts for nothing', async (t) => {
  const { root, s, a, goes, stays } = place(t);
  const whole = path.join(root, 'whole.bundle');
  git(a, 'bundle', 'create', '-q', whole, '--all');
  const c = path.join(s, 'c');
  git(s, 'clone', '-q', '-b', 'side', whole, c);
  await goes(c);
  const bytes = fs.readFileSync(whole);
  fs.writeFileSync(whole, bytes.subarray(0, bytes.length - 60));
  await stays(c, /2 commits on no remote/, 'cut short');
  bytes[bytes.length - 40]! ^= 1;
  fs.writeFileSync(whole, bytes);
  await stays(c, /2 commits on no remote/, 'one bit changed');
});

test('w11050: what a network remote is known to hold still counts: a push turned off, pull requests, cargo\'s copies', async (t) => {
  const { s, a, b, sha, goes, stays } = place(t);
  noGithub(t);
  git(a, 'remote', 'remove', 'origin');
  git(a, 'remote', 'add', 'origin', 'https://127.0.0.1:1/x/y');
  git(a, 'update-ref', 'refs/remotes/origin/side', sha);
  git(a, 'remote', 'set-url', '--push', 'origin', 'no_push');
  await goes(a);
  // A pushurl that is a path was somewhere to push to.
  git(a, 'remote', 'set-url', '--push', 'origin', path.join(s, 'gone.git'));
  await stays(a, /on no remote/);
  const db = path.join(s, 'home', 'git', 'db', 'dep-0a1b2c3d4e5f6071');
  git(s, 'init', '-q', '--bare', db);
  git(db, 'fetch', '-q', b, '+HEAD:refs/remotes/origin/HEAD');
  await goes(db);
  git(db, 'update-ref', 'refs/heads/mine', git(db, 'commit-tree', '-m', 'mine', 'refs/remotes/origin/HEAD^{tree}'));
  await stays(db, /1 commit of branch mine on no remote/);
});

test('w11050: a folder that dropped a merged branch: its own GitHub is asked', async (t) => {
  const { a, b, sha, stays, goes } = place(t, false);
  noGithub(t);
  git(a, 'push', '-q', 'origin', 'side');
  git(b, 'remote', 'add', 'origin', 'https://github.com/x/y');
  git(b, 'branch', '-D', 'side');
  await stays(a, /on no remote/);
  setGithubContains(async (_s, x) => x === sha);
  await goes(a);
});

test('w11050: a submodule git folder whose host does not answer goes when GitHub has its commits', async (t) => {
  const { root, s, b, stays, goes } = place(t);
  noGithub(t);
  const sup = path.join(root, 'sup');
  git(root, 'init', '-q', '-b', 'main', sup);
  git(sup, 'submodule', 'add', '-q', b, 'sub');
  git(sup, 'commit', '-q', '-m', 'sub');
  const c = path.join(s, 'c');
  git(s, 'clone', '-q', '--recurse-submodules', sup, c);
  git(c, 'submodule', 'deinit', '-q', '-f', 'sub');
  const gd = path.join(c, '.git', 'modules', 'sub');
  const g = (...x: string[]) => git(gd, '--git-dir=.', ...x);
  const x = g('commit-tree', '-m', 'off every branch', 'refs/remotes/origin/main^{tree}');
  g('update-ref', 'refs/tags/v1', x);
  g('config', 'remote.origin.url', 'https://github.invalid/x/y');
  g('config', '--add', 'remote.origin.url', 'https://github.com/x/y');
  await stays(c, /submodule git folder .*on no remote/);
  setGithubCommitExists(async () => true);
  await goes(c);
});

test('w11050: a merged pull request of a branch with the same name does not vouch for a folder\'s clone', async (t) => {
  const { a, b, sha, stays, goes } = place(t);
  noGithub(t);
  git(b, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  setGithubMergedPr(async (_slug, branch) => branch === 'side');
  await stays(a, /1 commit on no remote/, 'made after that merge');
  setGithubContains(async (_slug, x) => x === sha);
  setGithubCommitExists(async (_slug, x) => x === sha);
  await goes(a, 'GitHub has the commit itself');
});

test('w11050: a bundle made in a shallow repository lacks the history before its tip', async (t) => {
  const { root, a, stays, goes } = place(t);
  const [sh, thin, whole] = ['sh', 'thin.bundle', 'whole.bundle'].map((n) => path.join(root, n)) as [string, string, string];
  git(root, 'clone', '-q', '--depth', '1', '--branch', 'side', `file://${a}`, sh);
  git(sh, 'bundle', 'create', '-q', thin, 'side');
  git(a, 'bundle', 'create', '-q', whole, 'side', 'main');
  git(a, 'remote', 'set-url', 'origin', thin);
  await stays(a, /on no remote/);
  git(a, 'remote', 'set-url', 'origin', whole);
  await goes(a);
});

test('w11050: a folder that borrows objects from a lender without its own, or from what goes, vouches for nothing', async (t) => {
  const { root, a, stays, goes } = place(t);
  const [one, two, last, back] = ['l1', 'l2', 'm', 'back'].map((n) => path.join(root, n)) as [string, string, string, string];
  git(root, 'clone', '-q', '--bare', a, one);
  git(root, 'clone', '-q', '--bare', '--shared', one, two);
  git(root, 'clone', '-q', '--bare', '--shared', two, last);
  for (const r of [one, two, last]) git(r, 'remote', 'remove', 'origin');
  git(a, 'remote', 'set-url', 'origin', last);
  await goes(a, 'the lenders are all there');
  fs.rmSync(one, { recursive: true });
  await stays(a, /on no remote/, 'the lender\'s lender is gone');
  git(root, 'clone', '-q', '--bare', '--shared', a, back);
  git(back, 'remote', 'remove', 'origin');
  git(a, 'remote', 'set-url', 'origin', back);
  await stays(a, /on no remote/, 'its objects are in the clone that would go');
});

test('w11050: a submodule folder with many branches is judged with few git calls', async (t) => {
  const { root, s, goes } = place(t);
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  git(sub, 'init', '-q', '-b', 'main');
  const base = commit(sub, 'sub base');
  for (let i = 0; i < 40; i++) git(sub, 'update-ref', `refs/heads/b${i}`, git(sub, 'commit-tree', '-p', base, '-m', `b${i}`, `${base}^{tree}`));
  const tagged = git(sub, 'commit-tree', '-p', base, '-m', 'v1', `${base}^{tree}`);
  git(sub, 'update-ref', 'refs/tags/v1', tagged);
  const sup = path.join(root, 'sup');
  fs.mkdirSync(sup);
  git(sup, 'init', '-q', '-b', 'main');
  git(sup, 'submodule', 'add', '-q', sub, 'lib');
  commit(sup, 'sup');
  const d = path.join(s, 'd');
  git(root, 'clone', '-q', '--recurse-submodules', sup, d);
  git(d, 'submodule', 'deinit', '-q', '-f', '--all');
  let calls = 0;
  failGitForTests(() => (calls++, undefined));
  t.after(() => failGitForTests(undefined));
  await goes(d);
  assert.ok(calls < 100, `${calls} git calls for two judgements`);
});
