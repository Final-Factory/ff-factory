/** w10337: a closed worker's clone goes only once its unpushed work is on rescue branches of its own remote. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLOSED_CLONE_LOW_MS, CLOSED_CLONE_MS, REFUSED_MARK, closedCloneMode, dependents, notSaved, sweepClosedClones, type ClosedClonesDeps } from '../machine/closedCloneRescue.ts';
import { SAVED_MARK } from './renameAway.ts';
import { CloneLedger } from '../machine/cloneLedger.ts';
import { removeFiles } from '../machine/pausedClones.ts';
import { rescueCheckout } from '../machine/moveRescue.ts';
import { unpushedWorkWhy } from '../server/cleanup.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (p: string, s = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w10337-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const session = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  const clone = path.join(session, 'ffu-read');
  fs.mkdirSync(session, { recursive: true });
  git(root, 'clone', '-q', remote, clone);
  git(clone, 'checkout', '-q', '-b', 'main');
  put(path.join(clone, 'a.txt'), 'one\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'one');
  git(clone, 'push', '-q', '-u', 'origin', 'main');
  // Work of every kind: a commit, a side branch, a stash, an edit and an untracked file.
  git(clone, 'checkout', '-q', '-b', 'side');
  put(path.join(clone, 'side.txt'), 'side\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'side');
  git(clone, 'checkout', '-q', '-b', 'rescue/mine', 'main');
  put(path.join(clone, 'mine.txt'), 'mine\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'mine');
  git(clone, 'checkout', '-q', 'main');
  put(path.join(clone, 'a.txt'), 'stashed\n');
  git(clone, 'stash');
  put(path.join(clone, 'b.txt'), 'two\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'two');
  put(path.join(clone, 'a.txt'), 'edited\n');
  put(path.join(clone, 'new.txt'), 'new\n');
  const log: string[] = [];
  const s = { closed: true, user: undefined as string | undefined, later: 2 * CLOSED_CLONE_MS, priv: true as boolean | undefined, rescues: 0, during: () => {}, fails: (_args: string[]) => false, err: '' };
  const d: ClosedClonesDeps = {
    root,
    tempRoots: [path.join(root, 'tmp')],
    closed: [session],
    low: false,
    still: () => s.closed,
    user: async () => s.user,
    guard: () => undefined,
    size: async () => 4e9,
    isPrivate: async () => s.priv,
    rescue: async (dir) => {
      s.rescues++;
      const scratch = path.join(root, 'daemon', `scratch${s.rescues}`);
      fs.mkdirSync(scratch, { recursive: true });
      const r = await rescueCheckout(
        {
          session: '0a1b2c3d',
          request: 'closed',
          save: true,
          targets: [],
          scratch,
          localOrigin: true,
          rescueBranches: true,
          publish: async () => Promise.reject(new Error('none')),
          git: (args, cwd, e) => s.fails(args) ? Promise.resolve({ code: 1, out: '', err: s.err }) : new Promise((res) => execFile('git', args, { cwd, env: { ...env, ...e }, maxBuffer: 1e8 }, (err, out, er) => res({ code: err ? 1 : 0, out, err: er }))),
        },
        { dir, label: 'clone' },
      );
      s.during();
      fs.rmSync(scratch, { recursive: true, force: true });
      return r;
    },
    log: (l) => log.push(l),
    act: true,
    now: () => Date.now() + s.later,
  };
  const branches = () => git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue').split('\n').filter(Boolean);
  return { root, remote, session, clone, log, s, d, branches };
}

const keepRef = (clone: string, ref: string) => {
  const tree = git(clone, 'rev-parse', 'HEAD^{tree}');
  git(clone, 'update-ref', ref, git(clone, 'commit-tree', '-m', 'kept', tree));
};
const trackedBuild = (clone: string) => {
  put(path.join(clone, 'build', 'make.sh'));
  git(clone, 'add', 'build');
  git(clone, 'commit', '-qm', 'build', '--', 'build');
  ignored(clone, 'build/secrets.env');
};
const ignored = (clone: string, ...files: string[]) => {
  fs.appendFileSync(path.join(clone, '.git', 'info', 'exclude'), '\nsecrets.env\nout/\ntarget/\n*.log\n');
  for (const f of files) put(path.join(clone, f));
};

test('w10337: every kind of unpushed work is on the remote before the clone goes', async (t) => {
  const w = world(t);
  assert.equal((await sweepClosedClones(w.d)).length, 1, w.log.join('\n'));
  assert.equal(fs.existsSync(w.clone), false);
  assert.deepEqual(fs.readdirSync(w.session), []);
  const all = w.branches();
  const main = all.find((b) => /^rescue\/move\/closed-0a1b2c3d-[0-9a-f]{8}$/.test(b))!;
  assert.equal(git(w.remote, 'show', `${main}:a.txt`), 'edited');
  assert.equal(git(w.remote, 'show', `${main}:b.txt`), 'two');
  assert.equal(git(w.remote, 'show', `${main}:new.txt`), 'new');
  assert.equal(git(w.remote, 'show', `${all.find((b) => b.includes('-branch-side-'))}:side.txt`), 'side');
  assert.equal(git(w.remote, 'show', `${all.find((b) => b.includes('-stash0-'))}:a.txt`), 'stashed');
  assert.equal(git(w.remote, 'show', `${all.find((b) => b.includes('-branch-rescue-mine-'))}:mine.txt`), 'mine', "the worker's own rescue/ branch too");
  for (const b of all) assert.ok(w.log.join('\n').includes(b), 'the log names where the work is');
});

test('w10337: warn mode, and what is not closed, unused or private, push and remove nothing', async (t) => {
  const w = world(t);
  const left = async (o: Partial<ClosedClonesDeps> = {}) => {
    const r = await sweepClosedClones({ ...w.d, ...o });
    assert.ok(fs.existsSync(path.join(w.clone, 'new.txt')));
    assert.deepEqual([w.s.rescues, w.branches()], [0, []]);
    return r.length;
  };
  const ledger = new CloneLedger();
  assert.equal(await left({ act: false, ledger }), 1);
  assert.equal(await left({ act: false, ledger }), 0, 'judged once in a while');
  assert.equal(w.log.length, 1);
  assert.match(w.log[0]!, /would save to a rescue branch and remove/);
  w.s.closed = false;
  assert.equal(await left(), 0);
  w.s.closed = true;
  for (const p of [false, undefined]) {
    w.s.priv = p;
    assert.equal(await left(), 0);
    assert.match(w.log.at(-1)!, /not known to be a private/);
  }
  w.s.priv = true;
  w.s.user = 'cargo';
  assert.equal(await left(), 0);
  w.s.user = undefined;
  assert.equal(await left({ user: async () => Promise.reject(new Error('ps')) }), 0);
  assert.equal(await left({ guard: () => 'kept' }), 0);
  assert.equal(await left({ root: path.join(w.root, 'elsewhere') }), 0);
  w.s.later = CLOSED_CLONE_LOW_MS + 60_000;
  assert.equal(await left(), 0);
  assert.equal(await left({ low: true, act: false }), 1);
});

test('w10337: a clone stays when the push fails, or when it or its worker came back meanwhile', async (t) => {
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ['a push refused', (w) => (w.s.fails = (x) => x.includes('push')), /could not be saved/],
    ['a remote that is gone', (w) => fs.renameSync(w.remote, `${w.remote}-gone`), /its tracking refs say origin has/],
    ['a pushed branch its remote dropped since', (w) => (git(w.clone, 'push', '-q', 'origin', 'side'), git(w.remote, 'branch', '-D', 'side')), /1 commit its tracking refs say origin has/],
    ['a rescue that found nothing to push', (w) => (w.d.rescue = async (dir) => ({ dir, head: 'x', dirty: 0, unpushed: 0 }) as never), /found nothing to push/],
    ['a commit only a prefetched ref holds', (w) => keepRef(w.clone, 'refs/prefetch/remotes/b/side'), /only a note or a ref of its own/],
    ['used meanwhile', (w) => (w.s.during = () => put(path.join(w.clone, 'late.txt'))), /used while its work was saved/],
    ['a deep file edited meanwhile', (w) => (put(path.join(w.clone, 'd', 'e', 'f.txt'), '1'), (w.s.during = () => put(path.join(w.clone, 'd', 'e', 'f.txt'), '2'))), /used while its work was saved/],
    ['a branch made meanwhile', (w) => (w.s.during = () => git(w.clone, 'branch', 'late', 'HEAD~1')), /used while its work was saved/],
    ['a sandbox that borrows from it', (w) => git(w.root, 'clone', '-q', '--shared', w.clone, path.join(w.root, 'sandboxes', 'agent-work', 'agent1', 'x')), /lives off it/],
    ['a bare clone that borrows from it', (w) => git(w.root, 'clone', '-q', '--bare', '--shared', w.clone, path.join(w.root, 'tmp', 'ffa-9', 'b.git')), /lives off it/],
    ['a commit only a tag holds', (w) => (git(w.clone, 'stash', '-u'), git(w.clone, 'checkout', '-q', '--detach'), git(w.clone, 'commit', '-qm', 't', '--allow-empty'), git(w.clone, 'tag', 'only'), git(w.clone, 'checkout', '-q', 'main'), git(w.clone, 'stash', 'pop')), /only a tag holds/],
    ['LFS files with no git-lfs', (w) => (put(path.join(w.clone, '.git', 'lfs', 'objects', 'ab', 'x')), (w.d.lfs = async () => false)), /git-lfs does not run/],
    ['a process', (w) => (w.s.during = () => (w.s.user = 'vim')), /running process/],
    ['resumed', (w) => (w.s.during = () => (w.s.closed = false)), /resumed/],
    ['submodules', (w) => fs.mkdirSync(path.join(w.clone, '.git', 'modules')), /submodules/],
    ['a staged version the file no longer has', (w) => (put(path.join(w.clone, 'plan.txt'), 'staged'), git(w.clone, 'add', 'plan.txt'), fs.rmSync(path.join(w.clone, 'plan.txt'))), /staged version of a file differs from the file \(plan\.txt\)/],
    ['a clone in its build folder', (w) => git(w.root, 'clone', '-q', w.remote, path.join(w.clone, 'target', 'x', 'inner')), /another clone is inside/],
    ['a deep clone that borrows from it', (w) => git(w.root, 'clone', '-q', '--shared', w.clone, path.join(w.root, 'tmp', 'ffa-9', 'a', 'b', 'c', 'd', 'e')), /lives off it/],
    ['a commit only a ref of its own holds', (w) => keepRef(w.clone, 'refs/keep/mine'), /only a note or a ref of its own/],
    ['a note', (w) => git(w.clone, 'notes', 'add', '-m', 'n', 'HEAD'), /only a note or a ref of its own/],
    ['an ignored file no build makes', (w) => ignored(w.clone, 'secrets.env', 'out/result.json', 'target/x.o'), /ignored files, which are not pushed \((?:secrets\.env, out\/|out\/, secrets\.env)\)/],
    ['an ignored file in a tracked build folder', (w) => trackedBuild(w.clone), /not pushed \(build\/secrets\.env\)/],
    ['an ignored file beside build output in an untracked folder', (w) => ignored(w.clone, 'crates/a/target/y.o', 'crates/a/bench.log'), /not pushed \(crates\/a\/bench\.log\)/],
    ['an ignored log', (w) => ignored(w.clone, 'bench.log'), /not pushed \(bench\.log\)/],
    ['an ignored file written during the push', (w) => (w.s.during = () => ignored(w.clone, 'src/deep/secrets.env')), /used while its work was saved/],
    ['the stash could not be read', (w) => (w.s.fails = (x) => x.includes('for-each-ref') && x.includes('refs/stash')), /could not be read/],
    ['the older stashes could not be read', (w) => (w.s.fails = (x) => x.includes('log') && x.includes('refs/stash')), /older stashes were not read/],
    ['a file git looks away from', (w) => git(w.clone, 'update-index', '--assume-unchanged', 'b.txt'), /look away/],
  ];
  for (const [name, make, said] of cases)
    await t.test(name, async (t2) => {
      const w = world(t2);
      make(w);
      const gone = await sweepClosedClones(w.d);
      assert.ok(!gone.some((g) => g.dir === w.clone));
      assert.ok(fs.existsSync(path.join(w.clone, 'new.txt')));
      assert.match(w.log.join('\n'), said);
    });
});

test('w11177: a clone GitHub refuses for good is said once and not pushed again, over a restart too, until its content changes', async (t) => {
  const w = world(t);
  const pushes = (x: string[]) => x.includes('push');
  w.s.fails = pushes;
  w.s.err = 'fatal: unable to access: Could not resolve host: github.com';
  await sweepClosedClones(w.d);
  await sweepClosedClones(w.d);
  assert.equal(w.s.rescues, 2, 'the network down: tried again');
  assert.ok(!fs.existsSync(path.join(w.clone, '.git', REFUSED_MARK)));
  w.s.err = "remote: error: GH001: Large files detected.\nremote: error: File big.bin is 323.84 MB; this exceeds GitHub's file size limit of 100.00 MB";
  await sweepClosedClones(w.d);
  assert.equal(w.s.rescues, 3);
  const said = () => w.log.filter((l) => /refuses it for good/.test(l)).length;
  assert.equal(said(), 1);
  await sweepClosedClones(w.d);
  await sweepClosedClones(w.d);
  assert.equal(w.s.rescues, 3, 'not pushed again');
  assert.equal(said(), 1);
  await sweepClosedClones({ ...w.d, settle: false });
  assert.equal(w.s.rescues, 4, 'the setting off: pushed again as before');
  assert.ok(fs.existsSync(path.join(w.clone, 'new.txt')));
  put(path.join(w.clone, 'later.txt'), 'later\n');
  w.s.fails = () => false;
  const gone = await sweepClosedClones(w.d);
  assert.ok(gone.some((g) => g.dir === w.clone), 'its content changed: pushed, and it goes');
  assert.ok(w.branches().length > 0);
});

test('w10337: a clone whose files the stopped-worker rule took out goes whole, its work saved', async (t) => {
  const w = world(t);
  git(w.clone, 'stash', '-u');
  await removeFiles(w.clone);
  assert.equal((await sweepClosedClones(w.d)).length, 1, w.log.join('\n'));
  assert.ok(!fs.existsSync(w.clone));
  const main = w.branches().find((b) => /-[0-9a-f]{8}$/.test(b) && !/-(branch|stash)/.test(b))!;
  assert.deepEqual(git(w.remote, 'ls-tree', '--name-only', main).split('\n'), ['a.txt', 'b.txt']);
});

test('w10337: a clone that cannot be renamed stays without its mark, and the next clone is still done', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const w = world(t);
  const held = path.join(w.session, 'a', 'first');
  fs.mkdirSync(path.dirname(held));
  fs.cpSync(w.clone, held, { recursive: true, preserveTimestamps: true });
  fs.chmodSync(path.dirname(held), 0o555);
  const gone = await sweepClosedClones(w.d).finally(() => fs.chmodSync(path.dirname(held), 0o755));
  assert.deepEqual(gone.map((g) => g.dir), [w.clone]);
  assert.ok(fs.existsSync(path.join(held, 'new.txt')) && !fs.existsSync(path.join(held, '.git', SAVED_MARK)));
  assert.match(w.log.join('\n'), /stays: it could not be renamed/);
});

test('w10337: a delete cut short starts from the beginning in a later pass', async (t) => {
  const w = world(t);
  const half = `${w.clone}.ffclean-1`;
  fs.renameSync(w.clone, half);
  await sweepClosedClones(w.d);
  assert.ok(fs.existsSync(half), 'no mark, no delete');
  put(path.join(half, '.git', SAVED_MARK), '');
  await sweepClosedClones({ ...w.d, act: false });
  assert.ok(fs.existsSync(half));
  await sweepClosedClones(w.d);
  assert.ok(!fs.existsSync(half) && fs.existsSync(path.join(w.clone, 'new.txt')), 'nothing goes on the mark alone');
  assert.equal(w.s.rescues, 0);
  assert.equal((await sweepClosedClones(w.d)).length, 1, w.log.join('\n'));
  assert.equal(w.s.rescues, 1);
});

test('w11194: a clone whose config names its own path as core.worktree is not pushed, for it could not be renamed', async (t) => {
  const w = world(t);
  git(w.clone, 'config', 'core.worktree', w.clone);
  assert.equal((await sweepClosedClones(w.d)).length, 0);
  assert.equal(w.s.rescues, 0);
  assert.match(w.log.join('\n'), /core\.worktree/);
});

test('w11194: a linked worktree, whose .git is a file, stays as the worktree it is and is judged like any other', async (t) => {
  const w = world(t);
  const main = path.join(w.root, 'elsewhere');
  fs.renameSync(w.clone, main);
  git(main, 'worktree', 'add', '-q', '-b', 'linked', w.clone);
  put(path.join(w.clone, 'linked.txt'), 'only here\n');
  assert.ok(fs.statSync(path.join(w.clone, '.git')).isFile());
  assert.equal((await sweepClosedClones(w.d)).length, 0);
  assert.equal(w.s.rescues, 0);
  assert.doesNotMatch(w.log.join('\n'), /could not be judged|ENOTDIR/);
  assert.match(w.log.join('\n'), /it is a worktree of a repository that is not in its worker's folder/);
  assert.equal(fs.readFileSync(path.join(w.clone, 'linked.txt'), 'utf8'), 'only here\n');
});

test('w10337: the clones that need another one', async (t) => {
  const w = world(t);
  const all = ['shared', 'plain'].map((n) => path.join(w.root, n));
  git(w.root, 'clone', '-q', '--shared', w.clone, all[0]!);
  git(w.root, 'clone', '-q', w.remote, all[1]!);
  assert.deepEqual(await dependents(w.clone, [w.clone, ...all]), [all[0]]);
});

test('w10337: only a rescue that names no gap counts as saved', () => {
  const ok = { label: 'x', head: 'a', dirty: 1, unpushed: 0, rescue: { ref: 'r', sha: 'a', pushed: true } };
  assert.equal(notSaved(ok), undefined);
  assert.equal(notSaved({ label: 'x', head: 'a', dirty: 0, unpushed: 0 }), undefined);
  for (const bad of [{ error: 'e' }, { othersError: 'e' }, { othersLeftOut: 2 }, { othersEarlier: 1 }, { head: undefined }, { rescue: undefined }, { rescue: { ...ok.rescue, pushed: false } }, { rescue: { ...ok.rescue, pushed: false, bundle: 'att_x' } }])
    assert.ok(notSaved({ ...ok, ...bad } as never), JSON.stringify(bad));
  assert.deepEqual([undefined, 'on', ' OFF ', 'yes'].map(closedCloneMode), ['on', 'on', 'off', 'warn']);
});

test('w10337: a clone with a git filter of its own stays: the push would hold less than its files', async (t) => {
  const w = world(t);
  git(w.clone, 'config', 'filter.strip.clean', 'cat >/dev/null; printf stored');
  put(path.join(w.clone, '.git', 'info', 'attributes'), '*.nb filter=strip\n');
  put(path.join(w.clone, 'big.nb'), 'output git never stores');
  assert.equal((await sweepClosedClones(w.d)).length, 0);
  assert.match(w.log.at(-1)!, /stays: a git filter \(strip\)/);
  assert.equal(fs.readFileSync(path.join(w.clone, 'big.nb'), 'utf8'), 'output git never stores');
  assert.deepEqual(w.branches(), []);
});

test('w10337: build output that git ignores does not keep a clone', async (t) => {
  const w = world(t);
  ignored(w.clone, 'target/debug/x.o', 'crates/a/target/y.o');
  assert.equal((await sweepClosedClones(w.d)).length, 1, w.log.join('\n'));
});

test('w10337: a clone kept after its push still counts as work, and a later pass saves what was written meanwhile', async (t) => {
  const w = world(t);
  w.s.during = () => put(path.join(w.clone, 'late.txt'), 'late\n');
  assert.equal((await sweepClosedClones(w.d)).length, 0);
  assert.match(w.log.at(-1)!, /used while its work was saved/);
  // Its commits may all be on the remote now: the older rule for closed workers' folders asks only this.
  git(w.clone, 'stash', 'drop');
  git(w.clone, 'push', '-q', 'origin', 'main', 'side', 'rescue/mine');
  assert.match((await unpushedWorkWhy(w.clone))!, /did not finish/);
  w.s.during = () => {};
  assert.equal((await sweepClosedClones(w.d)).length, 1, w.log.join('\n'));
  assert.ok(w.branches().some((b) => git(w.remote, 'ls-tree', '--name-only', b).includes('late.txt')));
});

test('w10337: a mark is never written through a link', { skip: process.platform === 'win32' }, async (t) => {
  const w = world(t);
  const outside = path.join(w.root, 'outside');
  put(outside, 'keep me');
  for (const name of ['ff-rescue-begun', SAVED_MARK]) {
    fs.symlinkSync(outside, path.join(w.clone, '.git', name));
    await sweepClosedClones(w.d);
    assert.match(w.log.join('\n'), /is a link/);
    fs.rmSync(path.join(w.clone, '.git', name));
  }
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep me');
});

test('w11050: a clone whose rescue was cut off goes once its worker has pushed all of it', async (t) => {
  const w = world(t);
  git(w.clone, 'stash', 'drop');
  git(w.clone, 'add', '.');
  git(w.clone, 'commit', '-qm', 'all');
  git(w.clone, 'push', '-q', 'origin', 'main', 'side', 'rescue/mine');
  put(path.join(w.clone, '.git', 'ff-rescue-begun'));
  assert.equal((await sweepClosedClones(w.d)).length, 1, w.log.join('\n'));
  assert.equal(fs.existsSync(w.clone), false);
  assert.match(w.log.join('\n'), /its work is on its remote, which has all of it/);
});
