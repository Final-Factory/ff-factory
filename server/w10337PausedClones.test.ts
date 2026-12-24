/** w10337: a stopped worker's clone goes when its remote has all of it, and the script left in its place brings it back. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLONE_NOTE, CLONE_SCRIPT, PAUSED_CLONE_LOW_MS, PAUSED_CLONE_MS, cloneRests, dependents, githubUrl, judgeClone, pausedClonesMode, restoreScript, sweepPausedClones, type PausedClonesDeps } from '../machine/pausedClones.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (p: string, s = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w10337-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const src = path.join(root, 'src');
  git(root, 'clone', '-q', remote, src);
  git(src, 'checkout', '-q', '-b', 'main');
  put(path.join(src, 'a.txt'), 'one\n');
  put(path.join(src, '.gitignore'), 'target\n*.key\n');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'one');
  git(src, 'push', '-q', 'origin', 'main');
  const temp = path.join(root, 'tmp');
  const session = path.join(temp, 'ffa-0a1b2c3d');
  const clone = path.join(session, "ffu-read it's");
  fs.mkdirSync(session, { recursive: true });
  git(root, 'clone', '-q', remote, clone);
  git(clone, 'config', 'user.email', 'w@example.com');
  git(clone, 'checkout', '-q', '-b', 'w1-x');
  put(path.join(clone, 'b.txt'), 'two\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'two');
  git(clone, 'push', '-q', '-u', 'origin', 'w1-x');
  put(path.join(session, 'notes.md'));
  const log: string[] = [];
  const s = { stopped: true, user: undefined as string | undefined, later: 2 * PAUSED_CLONE_MS };
  const d: PausedClonesDeps = {
    root,
    tempRoots: [temp],
    paused: [session],
    low: false,
    still: () => s.stopped,
    user: async () => s.user,
    size: async () => 1e9,
    log: (l) => log.push(l),
    remove: true,
    now: () => Date.now() + s.later,
    isRemote: () => true,
  };
  return { root, remote, src, temp, session, clone, log, s, d };
}
const why = async (w: ReturnType<typeof world>, all: string[] = []) => {
  const v = await judgeClone(w.clone, all, () => true);
  return 'keep' in v ? v.keep : undefined;
};

test('w10337: a pushed clone goes, the rest stays, and its script brings it back as it was', async (t) => {
  const w = world(t);
  const head = git(w.clone, 'rev-parse', 'HEAD');
  assert.equal((await sweepPausedClones(w.d)).length, 1, w.log.join('\n'));
  assert.deepEqual(fs.readdirSync(w.clone).sort(), [CLONE_NOTE, CLONE_SCRIPT].sort());
  assert.deepEqual(fs.readdirSync(w.session).sort(), ["ffu-read it's", 'notes.md']);
  assert.match(fs.readFileSync(path.join(w.clone, CLONE_NOTE), 'utf8'), new RegExp(head));
  assert.equal((await sweepPausedClones(w.d)).length, 0, 'what is left is not judged again');
  // Its branch was merged and deleted meanwhile: the commit is still served by name.
  git(w.remote, 'update-ref', 'refs/pull/1/head', head);
  git(w.remote, 'update-ref', '-d', 'refs/heads/w1-x');
  execFileSync('bash', [path.join(w.clone, CLONE_SCRIPT).replace(/\\/g, '/')], { env, cwd: w.root, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.deepEqual([git(w.clone, 'rev-parse', 'HEAD'), git(w.clone, 'branch', '--show-current'), git(w.clone, 'status', '--porcelain')], [head, 'w1-x', '']);
  assert.equal(git(w.clone, 'config', '--local', 'user.email'), 'w@example.com');
  assert.equal(git(w.clone, 'rev-parse', 'main'), git(w.src, 'rev-parse', 'main'));
  assert.deepEqual(fs.readdirSync(w.clone).sort(), ['.git', '.gitignore', 'a.txt', 'b.txt']);
});

test('w10337: a clone only read, on a main that moved on, goes too', async (t) => {
  const w = world(t);
  git(w.clone, 'checkout', '-q', 'main');
  put(path.join(w.src, 'a.txt'), 'later\n');
  git(w.src, 'commit', '-qam', 'later');
  git(w.src, 'push', '-q', 'origin', 'main');
  assert.equal(await why(w), undefined);
});

test('w10337: anything the remote does not have keeps the clone', async (t) => {
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ['a change', (w) => put(path.join(w.clone, 'a.txt'), 'mine\n'), /1 uncommitted change/],
    ['an untracked file', (w) => put(path.join(w.clone, 'new.txt')), /1 uncommitted change/],
    ['an ignored file that is no build output', (w) => put(path.join(w.clone, 'my.key')), /ignored file/],
    ['a change git looks away from', (w) => (git(w.clone, 'update-index', '--assume-unchanged', 'a.txt'), put(path.join(w.clone, 'a.txt'), 'mine\n')), /look away/],
    ['a stash', (w) => (put(path.join(w.clone, 'a.txt'), 'mine\n'), git(w.clone, 'stash')), /1 stash/],
    ['a commit', (w) => git(w.clone, 'commit', '-q', '--allow-empty', '-m', 'mine'), /1 commit on no remote/],
    ['a commit on a branch not checked out', (w) => (git(w.clone, 'commit', '-q', '--allow-empty', '-m', 'mine'), git(w.clone, 'branch', 'side'), git(w.clone, 'reset', '-q', '--hard', 'HEAD~1')), /1 commit\(s\) of its branches/],
    ['a tag', (w) => git(w.clone, 'tag', 'mine'), /tag refs\/tags\/mine/],
    ['a ref of its own', (w) => git(w.clone, 'update-ref', 'refs/keep/x', 'HEAD'), /ref of its own/],
    ['a branch the remote dropped', (w) => git(w.remote, 'update-ref', '-d', 'refs/heads/w1-x'), /on no branch of its remote now/],
    ['a remote that is gone', (w) => fs.renameSync(w.remote, `${w.remote}-gone`), /could not be read/],
    ['a second remote', (w) => git(w.clone, 'remote', 'add', 'other', w.src), /not just origin/],
    ['a merge under way', (w) => put(path.join(w.clone, '.git', 'MERGE_HEAD')), /under way/],
    ['a worktree of it', (w) => git(w.clone, 'worktree', 'add', '-q', path.join(w.session, 'wt'), '-b', 'wt'), /worktrees of its own/],
  ];
  for (const [name, make, said] of cases)
    await t.test(name, async (t2) => {
      const w = world(t2);
      assert.equal(await why(w), undefined, 'it would go before');
      make(w);
      assert.match((await why(w)) ?? 'nothing kept it', said);
      assert.equal((await sweepPausedClones(w.d)).length, 0);
      assert.ok(fs.existsSync(path.join(w.clone, '.git')));
    });
});

test('w10337: a clone another one lives off stays; build output does not keep it', async (t) => {
  const w = world(t);
  put(path.join(w.clone, 'target', 'debug', 'x'));
  assert.equal(await why(w), undefined);
  const shared = path.join(w.session, 'shared');
  git(w.root, 'clone', '-q', '--shared', w.clone, shared);
  assert.deepEqual(dependents(w.clone, [w.clone, shared]), [shared]);
  fs.writeFileSync(path.join(shared, '.git', 'config'), '[core]\n');
  assert.deepEqual(dependents(w.clone, [shared]), [shared], 'by its borrowed objects alone');
  fs.writeFileSync(path.join(shared, '.git', 'objects', 'info', 'alternates'), "../../../ffu-read it's/.git/objects\n");
  assert.deepEqual(dependents(w.clone, [shared]), [shared], 'by a relative path');
  assert.match((await why(w, [shared]))!, /lives off it/);
  assert.deepEqual(dependents(path.join(w.session, 'ffu'), [w.clone]), [], 'a name that only begins alike');
});

test('w10337: the worker back, a process, a fresh use, warn mode and a folder of nobody waiting: nothing is removed', async (t) => {
  const w = world(t);
  const left = async (o: Partial<PausedClonesDeps> = {}) => {
    const r = await sweepPausedClones({ ...w.d, ...o });
    assert.ok(fs.existsSync(path.join(w.clone, '.git')));
    return r.length;
  };
  w.s.stopped = false;
  assert.equal(await left(), 0);
  w.s.stopped = true;
  let asked = 0;
  assert.equal(await left({ still: () => ++asked < 2 }), 0, 'resumed while it was judged');
  assert.ok(asked >= 2);
  w.s.user = 'cargo';
  assert.equal(await left(), 0);
  w.s.user = undefined;
  assert.equal(await left({ user: async () => Promise.reject(new Error('ps')) }), 0);
  w.s.later = PAUSED_CLONE_LOW_MS + 60_000;
  assert.equal(await left(), 0, 'used an hour ago');
  assert.equal(await left({ low: true, remove: false }), 1, 'would go while the disk is low');
  w.s.later = 2 * PAUSED_CLONE_MS;
  assert.equal(await left({ paused: [w.src] }), 0);
  assert.equal(await left({ root: path.join(w.root, 'elsewhere') }), 0);
  assert.equal(await left({ size: async () => 1000 }), 0);
  const seen = new Map();
  w.log.length = 0;
  assert.equal(await left({ remove: false, seen }), 1);
  assert.equal(await left({ remove: false, seen }), 0, 'judged once an hour');
  w.s.later += 2 * 3600_000;
  assert.equal(await left({ remove: false, seen }), 1);
  assert.equal(w.log.length, 1, 'and said once');
});

test('w10337: rests of a removal cut short go only beside its note', async (t) => {
  const w = world(t);
  const rest = path.join(w.session, 'gone.ffclean-5');
  fs.mkdirSync(rest);
  assert.deepEqual(await cloneRests(w.session), []);
  put(path.join(w.session, 'gone', CLONE_NOTE));
  assert.deepEqual(await cloneRests(w.session), [rest]);
});

test('w10337: addresses, quoting and the mode', () => {
  for (const u of ['https://github.com/Final-Factory/ffu.git', 'git@github.com:Final-Factory/ffu.git']) assert.ok(githubUrl(u));
  for (const u of ['https://x:tok@github.com/a/b', '/home/x/ffu', 'https://example.com/a/b', 'https://github.com/a/b?x', 'ext::sh']) assert.ok(!githubUrl(u), u);
  assert.match(restoreScript({ url: 'u', head: 'a'.repeat(40), branch: "x';id;'", branches: [], user: {} }), /git checkout -q 'x'\\'';id;'\\'''/);
  assert.deepEqual([undefined, 'on', ' OFF ', 'warn', 'yes', true].map(pausedClonesMode), ['warn', 'on', 'off', 'warn', 'warn', 'warn']);
});
