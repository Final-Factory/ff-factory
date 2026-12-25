/** w11194: a closed worker's linked worktree is saved and goes before the clone it belongs to, which then goes too (biscuit's ffa-c1d2cc02). */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLOSED_CLONE_MS, putBackClones, sweepClosedClones, type ClosedClonesDeps } from '../machine/closedCloneRescue.ts';
import { rescueCheckout } from '../machine/moveRescue.ts';
import { Borrowers } from './borrowers.ts';
import { RESCUE_BEGUN, RESCUE_UNFINISHED, unpushedWorkWhy } from './cleanup.ts';
import { SAVED_MARK, gitDirOf, goesAway } from './renameAway.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 'w', GIT_AUTHOR_EMAIL: 'w@users.noreply.github.com', GIT_COMMITTER_NAME: 'w', GIT_COMMITTER_EMAIL: 'w@users.noreply.github.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (p: string, s = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

/** biscuit's shape: a clone with one unpushed commit, and its worktree on the same commit, detached, with an edit and an untracked file. */
function world(t: TestContext, dirty = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11194w-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const session = path.join(root, 'tmp', 'ffa-c1d2cc02');
  const [main, tree] = [path.join(session, 'ffu'), path.join(session, 'dt-ffu')];
  fs.mkdirSync(session, { recursive: true });
  git(root, 'clone', '-q', remote, main);
  git(main, 'checkout', '-q', '-b', 'main');
  put(path.join(main, 'a.txt'), 'one\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'one');
  git(main, 'push', '-q', '-u', 'origin', 'main');
  put(path.join(main, 'b.txt'), 'two\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'two');
  git(main, 'worktree', 'add', '-q', '--detach', tree);
  if (dirty) {
    put(path.join(tree, 'a.txt'), 'debug\n');
    put(path.join(tree, 'note.txt'), 'note\n');
  }
  const log: string[] = [];
  const s = { closed: true, later: 2 * CLOSED_CLONE_MS, rescues: 0, during: () => {}, fails: (_a: string[]) => false };
  const d: ClosedClonesDeps = {
    root,
    tempRoots: [path.join(root, 'tmp')],
    closed: [session],
    low: false,
    still: () => s.closed,
    user: async () => undefined,
    guard: () => undefined,
    size: async () => 1e9,
    isPrivate: async () => true,
    rescue: async (dir, _session, commonDir) => {
      const scratch = path.join(root, 'daemon', `scratch${++s.rescues}`);
      fs.mkdirSync(scratch, { recursive: true });
      const r = await rescueCheckout(
        {
          session: 'c1d2cc02',
          request: 'closed',
          save: true,
          targets: [],
          scratch,
          localOrigin: true,
          rescueBranches: true,
          publish: async () => Promise.reject(new Error('none')),
          git: (args, cwd, e) => (s.fails(args) ? Promise.resolve({ code: 1, out: '', err: 'refused' }) : new Promise((res) => execFile('git', args, { cwd, env: { ...env, ...e }, maxBuffer: 1e8 }, (err, out, er) => res({ code: err ? 1 : 0, out, err: er })))),
        },
        { dir, label: 'clone', ...(commonDir ? { commonDir } : {}) },
      );
      s.during();
      fs.rmSync(scratch, { recursive: true, force: true }); // as the daemon does: it lives off the clone
      return r;
    },
    log: (l) => log.push(l),
    act: true,
    now: () => Date.now() + s.later,
  };
  const saved = (file: string) =>
    git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue').split('\n').filter(Boolean).flatMap((b) => {
      try {
        return [git(remote, 'show', `${b}:${file}`)];
      } catch {
        return [];
      }
    });
  return { root, remote, session, main, tree, log, s, d, saved };
}

test("w11194: a worktree's edits are saved and it goes, then its clone, each with edits of its own", async (t) => {
  const w = world(t);
  put(path.join(w.main, 'a.txt'), 'edited in the clone\n');
  // And, as there, the record of a second worktree that was deleted without git.
  const strike = path.join(w.session, 'dt-strike');
  git(w.main, 'worktree', 'add', '-q', '--detach', strike, 'origin/main');
  fs.rmSync(strike, { recursive: true });
  // One pass has both here, for its clock is ahead of the files. On a computer the clone counts as used when its worktree goes.
  const seen: unknown[] = [];
  w.s.during = () => void (w.s.rescues === 2 && seen.push(fs.existsSync(w.tree), git(w.main, 'worktree', 'list').split('\n').length, w.saved('a.txt').includes('debug')));
  assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), [w.tree, w.main], w.log.join('\n'));
  assert.deepEqual(seen, [false, 2, true], 'its record went with it');
  assert.deepEqual([w.saved('a.txt').sort(), w.saved('note.txt')], [['debug', 'edited in the clone'], ['note']]);
  assert.ok(w.saved('b.txt').every((x) => x === 'two') && w.saved('b.txt').length);
  // Its commit was on the remote by then, and an edit alone is no work to the closed workers' own rule: the mark kept the clone for this one.
  assert.ok(w.log[1].includes(RESCUE_UNFINISHED), w.log[1]);
  assert.deepEqual(fs.readdirSync(w.session), []);
});

const admin = (w: ReturnType<typeof world>) => path.join(w.main, '.git', 'worktrees', 'dt-strike');
for (const [name, change, stays] of [
  ['on a commit its remote has (biscuit)', () => {}, undefined],
  ['on a commit no remote has', (_w, old) => (put(path.join(old, 'c.txt'), 'three\n'), git(old, 'add', '.'), git(old, 'commit', '-qm', 'three')), /1 commit only a note or a ref of its own holds/],
  ['with staged changes', (_w, old) => (put(path.join(old, 'c.txt'), 'three\n'), git(old, 'add', '.')), /holds staged changes/],
  ['that is locked', (w, old) => git(w.main, 'worktree', 'lock', old), /it is a locked worktree/],
  ['with a merge under way', (w) => put(path.join(admin(w), 'MERGE_HEAD')), /a git operation is under way/],
  ['that was outside its worker\'s folder', (w) => put(path.join(admin(w), 'gitdir'), path.join(w.root, 'elsewhere', '.git')), /not in this worker's folder/],
  ['behind a link that leads nowhere', (w) => (fs.mkdirSync(path.join(w.root, 'unplugged')), fs.symlinkSync(path.join(w.root, 'unplugged'), path.join(w.session, 'link'), 'junction'), fs.rmdirSync(path.join(w.root, 'unplugged')), put(path.join(admin(w), 'gitdir'), path.join(w.session, 'link', 'x', '.git'))), /cannot be told/],
] as [string, (w: ReturnType<typeof world>, old: string) => void, RegExp | undefined][])
  test(`w11194: a clone with the record of a worktree whose folder is gone, ${name}, ${stays ? 'stays' : 'goes too'}`, async (t) => {
    const w = world(t, false);
    git(w.main, 'worktree', 'remove', '--force', w.tree);
    const old = path.join(w.session, 'dt-strike');
    git(w.main, 'worktree', 'add', '-q', '--detach', old, 'origin/main');
    change(w, old);
    fs.rmSync(old, { recursive: true });
    assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), stays ? [] : [w.main], w.log.join('\n'));
    if (stays) assert.match(w.log.join('\n'), stays);
    else assert.ok(w.saved('b.txt').includes('two'));
  });

test('w11194: a worktree with nothing to save goes when its clone has work, and stays to the other rule when it has none', async (t) => {
  const w = world(t, false);
  git(w.tree, 'checkout', '-q', '--detach', 'origin/main');
  assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), [w.tree, w.main], w.log.join('\n'));
  assert.match(w.log[0], /dt-ffu .*its remote, which has all of it/);
  assert.deepEqual([w.saved('a.txt'), w.saved('b.txt')], [['one'], ['two']], "only the clone's commit was pushed");
  const w2 = world(t, false);
  git(w2.main, 'push', '-q', 'origin', 'main');
  assert.deepEqual(await sweepClosedClones(w2.d), []);
  assert.equal(w2.s.rescues, 0);
});

test('w11194: a worktree stays whole when it is not certain that all of it is saved, or whose it is', async (t) => {
  const admin = (w: ReturnType<typeof world>) => gitDirOf(w.tree);
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ['a push refused', (w) => (w.s.fails = (a) => a.includes('push')), /dt-ffu .*could not be saved/],
    ['edited meanwhile', (w) => (w.s.during = () => put(path.join(w.tree, 'a.txt'), 'later\n')), /dt-ffu .*used while its work was saved/],
    ['resumed meanwhile', (w) => (w.s.during = () => (w.s.closed = false)), /dt-ffu .*resumed/],
    ['locked', (w) => git(w.main, 'worktree', 'lock', w.tree), /dt-ffu .*locked worktree/],
    ['an ignored file', (w) => (put(path.join(w.main, '.git', 'info', 'exclude'), 'secrets.env\n'), put(path.join(w.tree, 'secrets.env'))), /dt-ffu .*not pushed \(secrets\.env\)/],
    ['a ref of its own', (w) => git(w.tree, 'update-ref', 'refs/worktree/mine', 'HEAD'), /dt-ffu .*refs of its own/],
    ['locked meanwhile', (w) => (w.s.during = () => git(w.main, 'worktree', 'lock', w.tree)), /dt-ffu .*locked worktree/],
    ['a file only staged', (w) => (git(w.tree, 'checkout', '-qf', '--detach', 'origin/main'), fs.rmSync(path.join(w.tree, 'note.txt')), put(path.join(w.tree, 'plan.txt')), git(w.tree, 'add', 'plan.txt'), fs.rmSync(path.join(w.tree, 'plan.txt'))), /dt-ffu .*staged version of a file/],
    ['a file only staged, on a commit to push', (w) => (put(path.join(w.tree, 'plan.txt')), git(w.tree, 'add', 'plan.txt'), fs.rmSync(path.join(w.tree, 'plan.txt'))), /dt-ffu .*staged version of a file/],
    ['a merge under way', (w) => put(path.join(admin(w), 'MERGE_HEAD')), /dt-ffu .*under way in it \(MERGE_HEAD\)/],
    ['a record of another folder', (w) => put(path.join(admin(w), 'gitdir'), `${w.root}/elsewhere/.git\n`), /dt-ffu .*names another folder/],
    ['a record that cannot be taken out', (w) => {
      const rename = fs.promises.rename;
      const a = admin(w);
      t.mock.method(fs.promises, 'rename', async (x: string, y: string) => (x === a ? Promise.reject(new Error('EPERM')) : rename(x, y)));
    }, /dt-ffu .*record in its clone could not be removed/],
  ];
  for (const [name, make, said] of cases)
    await t.test(name, async (t2) => {
      const w = world(t2);
      make(w);
      const files = fs.readdirSync(w.tree);
      assert.deepEqual(await sweepClosedClones(w.d), []);
      t.mock.restoreAll();
      assert.match(w.log.join('\n'), said);
      assert.deepEqual(fs.readdirSync(w.tree), files);
      assert.ok(fs.existsSync(admin(w)) && fs.existsSync(w.main));
      assert.equal(fs.existsSync(path.join(admin(w), SAVED_MARK)), false);
    });
});

test('w11194: what one worktree pushed leaves no other folder without protection', async (t) => {
  // dt-b stands on the commit dt-ffu's rescue pushes, and its own edits are on no remote: the closed workers' rule must keep it.
  const second = (w: ReturnType<typeof world>) => {
    const b = path.join(w.session, 'dt-b');
    git(w.main, 'worktree', 'add', '-q', '--detach', b);
    put(path.join(b, 'only-b.txt'));
    return b;
  };
  await t.test('a locked one', async (t2) => {
    const w = world(t2);
    const b = second(w);
    git(w.main, 'worktree', 'lock', b);
    assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), [w.tree], w.log.join('\n'));
    assert.equal(await unpushedWorkWhy(b), RESCUE_UNFINISHED);
    assert.ok(fs.existsSync(w.main));
  });
  await t.test('one with an ignored file', async (t2) => {
    const w = world(t2);
    const b = second(w);
    put(path.join(w.main, '.git', 'info', 'exclude'), 'secrets.env\n');
    put(path.join(b, 'secrets.env'));
    assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), [w.tree], w.log.join('\n'));
    assert.equal(await unpushedWorkWhy(b), RESCUE_UNFINISHED);
  });
  await t.test('another clone on the same commit', async (t2) => {
    const w = world(t2);
    const b = path.join(w.session, 'other');
    git(w.root, 'clone', '-q', w.remote, b);
    git(b, 'pull', '-q', w.main, 'main');
    put(path.join(b, '.git', 'info', 'exclude'), 'secrets.env\n');
    put(path.join(b, 'secrets.env'));
    put(path.join(b, 'only-b.txt'));
    const gone = (await sweepClosedClones(w.d)).map((x) => x.dir);
    assert.ok(gone.includes(w.tree) && !gone.includes(b), w.log.join('\n'));
    assert.equal(await unpushedWorkWhy(b), RESCUE_UNFINISHED);
  });
  await t.test('a clone with a separate git folder, and a worktree of a bare clone, on the same commit', async (t2) => {
    const w = world(t2);
    const [b, c, bare] = ['dt-b', 'dt-c', 'c-bare.git'].map((n) => path.join(w.session, n)) as [string, string, string];
    git(w.root, 'clone', '-q', '--separate-git-dir', path.join(w.session, 'b.gitdir'), w.remote, b);
    git(b, 'fetch', '-q', w.main, 'main');
    git(b, 'checkout', '-q', '--detach', 'FETCH_HEAD');
    git(w.root, 'clone', '-q', '--bare', w.remote, bare);
    git(bare, 'fetch', '-q', w.main, 'main:wip');
    git(bare, 'worktree', 'add', '-q', '--detach', c, 'wip');
    for (const d of [b, c]) put(path.join(d, 'only-here.txt'));
    const gone = (await sweepClosedClones(w.d)).map((x) => x.dir);
    assert.ok(gone.includes(w.tree), w.log.join('\n'));
    for (const d of [b, c]) {
      assert.ok(fs.existsSync(path.join(d, 'only-here.txt')));
      assert.equal(await unpushedWorkWhy(d), RESCUE_UNFINISHED, d);
    }
  });
  await t.test('one renamed by hand, whose record goes with the clone', async (t2) => {
    const w = world(t2);
    const f = path.join(w.session, 'dt-b.ffclean-1791750838504');
    fs.renameSync(second(w), f);
    assert.ok(await unpushedWorkWhy(f), 'it is kept before');
    const gone = (await sweepClosedClones(w.d)).map((x) => x.dir);
    assert.ok(!gone.includes(w.main), w.log.join('\n'));
    assert.ok(fs.existsSync(path.join(f, 'only-b.txt')) && (await unpushedWorkWhy(f)), 'and after');
    await sweepClosedClones(w.d);
    assert.ok(fs.existsSync(w.main) && (await unpushedWorkWhy(f)));
  });
  await t.test('a clone whose git folder is behind a link', async (t2) => {
    const w = world(t2);
    const b = path.join(w.session, 'linked');
    git(w.root, 'clone', '-q', w.remote, b);
    git(b, 'pull', '-q', w.main, 'main');
    put(path.join(b, 'only-b.txt'));
    fs.renameSync(path.join(b, '.git'), path.join(w.session, 'b.store'));
    fs.symlinkSync(path.join(w.session, 'b.store'), path.join(b, '.git'), 'junction');
    assert.ok(await unpushedWorkWhy(b));
    assert.deepEqual(await sweepClosedClones(w.d), []);
    assert.match(w.log.join('\n'), /linked has work too, and could not be marked to stay/);
    assert.ok(await unpushedWorkWhy(b));
  });
  await t.test("a plain copy of a live worker's worktree, whose record is that one's", async (t2) => {
    const w = world(t2);
    const live = path.join(w.root, 'tmp', 'ffa-live');
    fs.mkdirSync(live, { recursive: true });
    git(w.root, 'clone', '-q', w.main, path.join(live, 'ffu'));
    git(path.join(live, 'ffu'), 'commit', '-q', '--allow-empty', '-m', 'live');
    git(path.join(live, 'ffu'), 'worktree', 'add', '-q', '--detach', path.join(live, 'tree'));
    const b = path.join(w.session, 'copy-of-live');
    fs.cpSync(path.join(live, 'tree'), b, { recursive: true });
    put(path.join(b, 'only-b.txt'));
    assert.deepEqual(await sweepClosedClones(w.d), []);
    assert.match(w.log.join('\n'), /copy-of-live has work too, and could not be marked to stay/);
    assert.ok(!fs.existsSync(path.join(live, 'ffu', '.git', 'worktrees', 'tree', RESCUE_BEGUN)), 'the live one is not marked');
  });
  await t.test('a plain copy of it, which shares its record', async (t2) => {
    const w = world(t2);
    const b = path.join(w.session, 'copy');
    fs.cpSync(w.tree, b, { recursive: true });
    put(path.join(b, 'only-b.txt'));
    assert.deepEqual(await sweepClosedClones(w.d), []);
    assert.match(w.log.join('\n'), /dt-ffu .*copy is a copy of it/);
    assert.ok(await unpushedWorkWhy(b));
  });
});

test("w11194: a worktree of a clone outside its worker's folder stays and holds up no other, and that clone is not marked", async (t) => {
  const w = world(t);
  const other = path.join(w.root, 'tmp', 'ffa-9', 'ffu');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  git(w.root, 'clone', '-q', w.main, other);
  const tree = path.join(w.session, 'theirs');
  git(other, 'worktree', 'add', '-q', '--detach', tree);
  put(path.join(tree, 'c.txt'));
  git(tree, 'add', '.');
  git(tree, 'commit', '-qm', 'theirs');
  const gone = (await sweepClosedClones(w.d)).map((x) => x.dir);
  assert.ok(gone.includes(w.tree), w.log.join('\n'));
  assert.ok(fs.existsSync(path.join(tree, 'c.txt')));
  assert.ok(fs.existsSync(path.join(gitDirOf(tree), RESCUE_BEGUN)), "the worktree's own record has the mark");
  assert.match(w.log.join('\n'), /theirs .*not in its worker's folder/);
  assert.equal(fs.existsSync(path.join(other, '.git', RESCUE_BEGUN)), false);
});

test('w11194: a worktree whose delete the daemon stopped before it began gets its name and its record back', async (t) => {
  const w = world(t);
  const doomed = `${w.tree}.ffclean-1`;
  put(path.join(gitDirOf(w.tree), SAVED_MARK));
  fs.renameSync(w.tree, doomed);
  put(path.join(gitDirOf(doomed), 'gitdir'), `${doomed.replace(/\\/g, '/')}/.git\n`); // as a git run there writes it
  assert.equal(goesAway(doomed), false, 'no rule deletes it on its name');
  await putBackClones(w.session, new Borrowers({ roots: () => [w.root], install: () => w.root }), (l) => w.log.push(l));
  assert.equal(fs.readFileSync(path.join(w.tree, 'a.txt'), 'utf8'), 'debug\n', w.log.join('\n'));
  assert.equal(git(w.main, 'worktree', 'list').includes('ffclean'), false);
  assert.equal(git(w.tree, 'status', '--porcelain').split('\n').length, 2);
});
