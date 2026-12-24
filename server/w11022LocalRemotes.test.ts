/** w11022: a remote that is a folder in the one being removed is no proof that a commit is saved elsewhere. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { localWorkWhy, planCleanup, setGithubCommitExists, setGithubContains, setGithubMergedPr, unpushedWorkWhy, type CleanupGuard } from './cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers } from './installLeftovers.ts';
import { planSessionSweep } from './sessionSweep.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const REAL = 'Dev <1+dev@users.noreply.github.com>';
const git = (cwd: string, ...a: string[]) => {
  const [, name, email] = /^(.*) <(.*)>$/.exec(REAL)!;
  const id = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
};
const both = [unpushedWorkWhy, localWorkWhy];

/** A worker's temp folder `s` and a folder beside it for what stays. */
function place(t: { after: (fn: () => void) => void }): { root: string; s: string; out: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11022-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const s = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  const out = path.join(root, 'out');
  fs.mkdirSync(s, { recursive: true });
  fs.mkdirSync(out);
  return { root, s, out };
}
function repo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'one');
  return dir;
}
const work = (dir: string) => git(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
/** `<at>/a` and `<at2>/b.git`, made from it, each the other's remote, with a commit nothing else has. */
function pair(at: string, at2 = at): [string, string] {
  const a = repo(path.join(at, 'a'));
  const b = path.join(at2, 'b.git');
  git(at, 'clone', '-q', '--bare', a, b);
  git(a, 'remote', 'add', 'origin', b);
  work(a);
  git(a, 'push', '-q', '-u', 'origin', 'main');
  git(b, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*');
  return [a, b];
}

test('w11022: two repositories in one folder that are each other\'s remote both hold their commit', async (t) => {
  const { s, out } = place(t);
  const [a, b] = pair(s);
  for (const why of both) for (const r of [a, b]) assert.match((await why(r, undefined, 0, s)) ?? '', /2 commits.* on no remote/);
  for (const r of [a, b]) assert.ok(await unpushedWorkWhy(r), 'judged alone, each still leads back to itself');

  git(out, 'init', '-q', '--bare', 'c.git');
  git(a, 'remote', 'add', 'away', path.join(out, 'c.git'));
  git(a, 'push', '-q', 'away', 'main');
  for (const why of both) for (const r of [a, b]) assert.equal(await why(r, undefined, 0, s), undefined, 'saved outside the folder, b through a');
});

test('w11022: the whole temp folder of a closed worker stays for such a pair and goes once it is saved', async (t) => {
  const { root, s, out } = place(t);
  const [a] = pair(path.join(s, 'work'));
  const done = path.join(root, 'tmp', 'ffa-1a1b2c3d');
  git(out, 'init', '-q', '--bare', 'd.git');
  const d = repo(path.join(done, 'd'));
  git(d, 'remote', 'add', 'origin', path.join(out, 'd.git'));
  git(d, 'push', '-q', '-u', 'origin', 'main');
  // A clone of that finished clone goes with it.
  git(done, 'clone', '-q', d, 'second');
  const tmp = path.join(root, 'tmp');
  const plan = async () => {
    const p = await planInstallLeftovers({
      root, sandboxes: [], tempRoots: [tmp], guard: { keep: [], inUse: [], resumable: [], home: path.join(root, 'home') },
      procs: [], skipFfuSlots: true, closed: [s, done], settings: INSTALL_LEFTOVER_DEFAULTS, now: Date.now() + 48 * 3_600_000,
    });
    return p.items.map((i) => i.path);
  };
  const first = await plan();
  assert.ok(first.includes(done), `an ordinary finished folder goes: ${first.join(', ')}`);
  assert.ok(!first.some((p) => p === s || p.startsWith(path.join(s, 'work'))), first.join(', '));
  git(out, 'init', '-q', '--bare', 'c.git');
  git(a, 'remote', 'add', 'away', path.join(out, 'c.git'));
  git(a, 'push', '-q', 'away', 'main');
  assert.ok((await plan()).includes(s), 'saved since');
});

test('w11022: a pair in two folders keeps both, whichever is removed first', async (t) => {
  const { s, out } = place(t);
  const [a, b] = pair(s, out);
  for (const why of both) {
    assert.match((await why(a, undefined, 0, s)) ?? '', /on no remote/);
    assert.match((await why(b, undefined, 0, out)) ?? '', /on no remote/);
  }
  git(b, 'remote', 'remove', 'origin');
  git(b, 'update-ref', '-d', 'refs/remotes/origin/main');
  for (const why of both) assert.equal(await why(a, undefined, 0, s), undefined, 'b leads nowhere, so it holds the commit itself');
  assert.match((await unpushedWorkWhy(b, undefined, 0, out)) ?? '', /on no remote/);
});

test('w11022: every way of naming a folder in the one removed is seen', async (t) => {
  const { s, out } = place(t);
  const [a, b] = pair(s);
  git(b, 'remote', 'remove', 'origin');
  const why = () => unpushedWorkWhy(a, undefined, 0, s);
  const ways: [string, () => void][] = [
    ['a relative path', () => git(a, 'remote', 'set-url', 'origin', '../b.git')],
    ['a file URL', () => git(a, 'remote', 'set-url', 'origin', pathToFileURL(b).href)],
    ['a push address of its own', () => {
      git(a, 'remote', 'set-url', 'origin', 'https://nowhere.invalid/x.git');
      git(a, 'remote', 'set-url', '--push', 'origin', b);
    }],
    ['an address git rewrites', () => {
      git(a, 'config', '--unset', 'remote.origin.pushurl');
      git(a, 'config', `url.${b}.insteadOf`, 'https://nowhere.invalid/x.git');
    }],
  ];
  if (process.platform !== 'win32') {
    ways.push(['a link outside it', () => {
      git(a, 'config', '--unset', `url.${b}.insteadOf`);
      fs.symlinkSync(b, path.join(out, 'link.git'));
      git(a, 'remote', 'set-url', 'origin', path.join(out, 'link.git'));
    }]);
  }
  for (const [name, set] of ways) {
    set();
    assert.match((await why()) ?? '', /2 commits on no remote/, name);
  }
});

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

test('w11022: the sweep of a session\'s own folder sees clones at any depth, bare ones, and such pairs', async (t) => {
  const { root, s, out } = place(t);
  pair(path.join(s, 'x', 'y'));
  git(s, 'clone', '-q', '--bare', path.join(s, 'x', 'y', 'a'), 'only.git');
  pair(s);
  fs.mkdirSync(path.join(s, 'build'));
  git(out, 'init', '-q', '--bare', 'd.git');
  const d = repo(path.join(s, 'deep', 'done'));
  git(d, 'remote', 'add', 'origin', path.join(out, 'd.git'));
  git(d, 'push', '-q', '-u', 'origin', 'main');
  const plan = await planSessionSweep({ dir: s, step: 2, root, guard: { home: path.join(root, 'home'), inUse: [], keep: [] }, settings: { graceMin: 10, cloneKeepHours: 6, quietMin: 0 } });
  const of = (l: { path: string }[]) => l.map((i) => path.basename(i.path)).sort();
  assert.deepEqual(of(plan.items), ['build', 'deep']);
  assert.deepEqual(of(plan.listed), ['a', 'b.git', 'only.git', 'x']);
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
