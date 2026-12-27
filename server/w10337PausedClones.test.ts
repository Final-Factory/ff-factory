/** w10337: a stopped worker's clone loses its unchanged checked-out files and nothing else, and one git command brings them back. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLONE_NOTE, PAUSED_CLONE_LOW_MS, PAUSED_CLONE_MS, type PausedClonesDeps, filterWhy, judgeClone, otherBackWhy, pausedClonesMode, removeFiles, restoreClones, sweepPausedClones } from '../machine/pausedClones.ts';
import { rescueCheckout } from '../machine/moveRescue.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (p: string, s = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));
const has = (...p: string[]) => fs.existsSync(path.join(...p));

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w10337-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const temp = path.join(root, 'tmp');
  const session = path.join(temp, 'ffa-0a1b2c3d');
  const clone = path.join(session, "ffu-read it's");
  fs.mkdirSync(clone, { recursive: true });
  git(clone, 'init', '-q', '-b', 'main');
  // Git for Windows sets autocrlf in its system config, which the code under test reads and `env` above does not.
  git(clone, 'config', 'core.autocrlf', 'false');
  put(path.join(clone, 'a.txt'), 'one\n');
  put(path.join(clone, 'src', 'deep', 'b.txt'), 'two\n');
  put(path.join(clone, '.gitignore'), 'target\n*.key\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'one');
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
    size: async (p) => (p.endsWith('.git') ? 1e9 : has(clone, 'a.txt') ? 3e9 : 1e9),
    log: (l) => log.push(l),
    remove: true,
    now: () => Date.now() + s.later,
  };
  return { root, temp, session, clone, log, s, d };
}

test('w10337: the files go, everything git holds stays, and the command in the note brings them back', async (t) => {
  const w = world(t);
  // Work only this clone has: a stash, a commit no branch holds, a staged-free side branch, an ignored file.
  put(path.join(w.clone, 'a.txt'), 'stashed\n');
  git(w.clone, 'stash');
  git(w.clone, 'commit', '-qm', 'lost', '--allow-empty');
  const lost = git(w.clone, 'rev-parse', 'HEAD');
  git(w.clone, 'reset', '-q', '--hard', 'HEAD~1');
  put(path.join(w.clone, 'my.key'), 'k');
  put(path.join(w.clone, 'target', 'inner', 'notes.md'), 'n');
  const state = () => [git(w.clone, 'show-ref'), git(w.clone, 'stash', 'list'), git(w.clone, 'reflog'), git(w.clone, 'status', '--porcelain')].join('\n');
  const before = state();

  const gone = await sweepPausedClones(w.d);
  assert.deepEqual(gone, [{ dir: w.clone, bytes: 2e9 }], w.log.join('\n'));
  assert.ok(!has(w.clone, 'a.txt') && !has(w.clone, 'src'));
  assert.ok(has(w.clone, 'my.key') && has(w.clone, 'target', 'inner', 'notes.md') && has(w.session, 'notes.md'));
  assert.equal(git(w.clone, 'status', '--porcelain'), '', 'the note is not work');
  git(w.clone, 'cat-file', '-e', lost);
  assert.deepEqual(await sweepPausedClones(w.d), [], 'once');

  const cmd = /^ {4}(git .*)$/m.exec(fs.readFileSync(path.join(w.clone, CLONE_NOTE), 'utf8'))![1]!;
  execFileSync('bash', ['-c', cmd], { cwd: w.clone, env });
  assert.equal(fs.readFileSync(path.join(w.clone, 'src', 'deep', 'b.txt'), 'utf8'), 'two\n');
  assert.equal(state(), before);
  assert.ok(!has(w.clone, CLONE_NOTE));
});

test('w10337: git takes no file that changed after the judging, and the way back overwrites none', async (t) => {
  const w = world(t);
  put(path.join(w.clone, 'a.txt'), 'late edit\n');
  put(path.join(w.clone, 'src', 'new.txt'), 'new\n');
  await removeFiles(w.clone);
  assert.ok(!has(w.clone, 'src', 'deep'));
  put(path.join(w.clone, 'src', 'deep', 'b.txt'), 'written meanwhile\n');
  git(w.clone, 'sparse-checkout', 'disable');
  const of = (...p: string[]) => fs.readFileSync(path.join(w.clone, ...p), 'utf8');
  assert.deepEqual([of('a.txt'), of('src', 'new.txt'), of('src', 'deep', 'b.txt')], ['late edit\n', 'new\n', 'written meanwhile\n']);
});

test('w10337: the files are back before the worker starts, also after a removal cut short', async (t) => {
  const w = world(t);
  const said: string[] = [];
  const back = (user?: string) => restoreClones(w.session, async () => user, (l) => said.push(l));
  const whole = () => {
    assert.equal(fs.readFileSync(path.join(w.clone, 'src', 'deep', 'b.txt'), 'utf8'), 'two\n');
    assert.deepEqual([git(w.clone, 'status', '--porcelain'), has(w.clone, CLONE_NOTE), git(w.clone, 'ls-files', '-d')], ['', false, '']);
    assert.ok(!fs.readFileSync(path.join(w.clone, '.git', 'info', 'exclude'), 'utf8').includes(CLONE_NOTE));
  };
  assert.equal(await back(), 0);
  await removeFiles(w.clone);
  assert.equal(await back(), 1);
  whole();
  // A worker started while git still takes the files out.
  const out = removeFiles(w.clone);
  assert.equal(await back(), 1);
  await out;
  whole();
  // Cut short: git's lock is left and files its index counts as there are gone.
  await removeFiles(w.clone);
  git(w.clone, 'sparse-checkout', 'disable');
  fs.rmSync(path.join(w.clone, 'src'), { recursive: true });
  put(path.join(w.clone, 'a.txt'), 'edited since\n');
  put(path.join(w.clone, '.git', 'index.lock'), '');
  assert.equal(await back('git'), 0);
  assert.match(said.at(-1)!, /could not be put back \(git may still run/);
  assert.equal(await back(), 1, said.join('\n'));
  assert.equal(fs.readFileSync(path.join(w.clone, 'a.txt'), 'utf8'), 'edited since\n');
  git(w.clone, 'checkout', '-q', '--', 'a.txt');
  whole();
});

test('w10337: a moved worker\'s new files in an emptied clone are still rescued, and nothing counts as deleted', async (t) => {
  const w = world(t);
  const remote = path.join(w.root, 'remote.git');
  git(w.root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(w.clone, 'remote', 'add', 'origin', remote);
  git(w.clone, 'push', '-q', 'origin', 'main');
  await removeFiles(w.clone);
  put(path.join(w.clone, 'src', 'new.txt'), 'new\n');
  const scratch = path.join(w.root, 'scratch');
  fs.mkdirSync(scratch);
  const r = await rescueCheckout(
    {
      session: '0a1b2c3d', request: 'w1', save: true, targets: [], scratch, localOrigin: true,
      publish: async () => Promise.reject(new Error('none')),
      git: (args, cwd, e) => new Promise((res) => execFile('git', args, { cwd, env: { ...env, ...e }, maxBuffer: 1e8 }, (err, out, er) => res({ code: err ? 1 : 0, out, err: er }))),
    },
    { dir: w.clone, label: 'clone' },
  );
  assert.ok(r.rescue?.pushed, JSON.stringify(r));
  assert.deepEqual(git(remote, 'ls-tree', '-r', '--name-only', r.rescue!.ref).split('\n'), ['.gitignore', 'a.txt', 'src/deep/b.txt', 'src/new.txt']);
});

test('w10337: a clone in the middle of something is left alone', async (t) => {
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ['an edit', (w) => put(path.join(w.clone, 'a.txt'), 'x'), /1 uncommitted change/],
    ['untracked files hidden by its config', (w) => (put(path.join(w.clone, 'n.md')), git(w.clone, 'config', 'status.showUntrackedFiles', 'no')), /1 uncommitted/],
    ['a staged edit put back on disk', (w) => (put(path.join(w.clone, 'a.txt'), 'x'), git(w.clone, 'add', '.'), put(path.join(w.clone, 'a.txt'), 'one\n')), /1 uncommitted/],
    ['an edit git looks away from', (w) => (git(w.clone, 'update-index', '--assume-unchanged', 'a.txt'), put(path.join(w.clone, 'a.txt'), 'x')), /look away/],
    ['its own sparse checkout', (w) => git(w.clone, 'sparse-checkout', 'set', 'src'), /sparse checkout/],
    ['core.worktree elsewhere', (w) => (fs.mkdirSync(path.join(w.root, 'other')), git(w.clone, 'config', 'core.worktree', path.join(w.root, 'other'))), /belongs to another folder/],
    ['a worktree of its own', (w) => git(w.clone, 'worktree', 'add', '-q', path.join(w.root, 'wt'), '-b', 'x'), /worktrees/],
    ['submodules', (w) => fs.mkdirSync(path.join(w.clone, '.git', 'modules')), /submodules/],
    ['a merge under way', (w) => put(path.join(w.clone, '.git', 'MERGE_HEAD')), /under way/],
    ['a broken git folder', (w) => fs.rmSync(path.join(w.clone, '.git', 'HEAD')), /could not be read/],
  ];
  for (const [name, make, said] of cases)
    await t.test(name, async (t2) => {
      const w = world(t2);
      make(w);
      assert.match((await judgeClone(w.clone)) ?? 'judged fine', said);
      assert.deepEqual(await sweepPausedClones(w.d), []);
      assert.ok(has(w.clone, 'a.txt') && !has(w.clone, CLONE_NOTE));
    });
  assert.equal(await judgeClone(world(t).clone), undefined);
});

test('w10337: only an unused clone of a stopped worker inside the install folder', async (t) => {
  const w = world(t);
  const left = async (o: Partial<PausedClonesDeps> = {}) => {
    const r = await sweepPausedClones({ ...w.d, ...o });
    assert.ok(has(w.clone, 'a.txt') && !has(w.clone, CLONE_NOTE), w.log.join('\n'));
    return r.length;
  };
  const seen = new Map();
  assert.equal(await left({ remove: false, seen }), 1);
  assert.equal(await left({ remove: false, seen }), 0);
  assert.equal(w.log.length, 1, 'said once');
  assert.match(w.log[0]!, /would remove the checked-out files of .* \(2\.00 GB\)/);
  w.s.stopped = false;
  assert.equal(await left(), 0);
  w.s.stopped = true;
  w.s.user = 'cargo';
  assert.equal(await left(), 0);
  w.s.user = undefined;
  assert.equal(await left({ user: async () => Promise.reject(new Error('ps')) }), 0);
  assert.equal(await left({ size: async () => 1000 }), 0);
  assert.equal(await left({ root: path.join(w.root, 'elsewhere') }), 0);
  assert.equal(await left({ tempRoots: [w.root] }), 0);
  assert.equal(await left({ until: 1 }), 0);
  let asked = 0;
  assert.equal(await left({ user: async () => (asked++ ? 'came meanwhile' : undefined) }), 0);
  let still = 0;
  assert.equal(await left({ still: () => !still++ }), 0);
  w.s.later = PAUSED_CLONE_LOW_MS + 60_000;
  assert.equal(await left(), 0);
  assert.equal((await sweepPausedClones({ ...w.d, low: true })).length, 1);
});

test('w10337: a worker folder that is a link, or under one, is not touched', async (t) => {
  const w = world(t);
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w10337-out-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.renameSync(w.temp, path.join(outside, 'tmp'));
  fs.symlinkSync(path.join(outside, 'tmp'), w.temp, 'junction');
  assert.deepEqual(await sweepPausedClones(w.d), []);
  assert.ok(has(w.clone, 'a.txt'));
});

test('w10337: the mode', () => assert.deepEqual([undefined, 'on', ' OFF ', 'yes'].map(pausedClonesMode), ['on', 'on', 'off', 'warn']));

const hasLfs = spawnSync('git', ['lfs', 'version']).status === 0;
const lfsPointer = (oid: string, size: number) => `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;

test('w10337: a clone whose files would not come back as they are keeps them', async (t) => {
  const eol = world(t);
  fs.writeFileSync(path.join(eol.clone, 'a.txt'), Buffer.from([0x61, 0xff, 0xfe, 0x0a]));
  git(eol.clone, 'commit', '-qam', 'not UTF-8');
  assert.equal(await otherBackWhy(eol.clone), undefined);
  // The worker's git wrote LF; the one that would put the files back writes CRLF.
  git(eol.clone, 'config', 'core.autocrlf', 'true');
  assert.match((await otherBackWhy(eol.clone))!, /another way/);
  git(eol.clone, 'config', 'core.autocrlf', 'false');
  assert.equal(await otherBackWhy(eol.clone), undefined);

  // A filter that strips on commit: git status is clean, and only some files, or untracked ones, hold more than git does.
  const f = world(t);
  git(f.clone, 'config', 'filter.mine.clean', 'cat >/dev/null; printf stored');
  put(path.join(f.clone, '.gitattributes'), '*.dat filter=mine -text\n');
  put(path.join(f.clone, 'a.dat'), 'stored');
  put(path.join(f.clone, 'x.dat'), 'more than is stored');
  git(f.clone, 'add', '.');
  git(f.clone, 'commit', '-qm', 'filter');
  assert.equal(git(f.clone, 'status', '--porcelain'), '');
  assert.match((await otherBackWhy(f.clone))!, /a git filter \(mine\).*a\.dat/);
  git(f.clone, 'rm', '-q', '--cached', 'a.dat', 'x.dat');
  assert.match((await filterWhy(f.clone))!, /a git filter \(mine\)/);

  const w = world(t);
  git(w.clone, 'config', 'filter.lfs.process', '');
  git(w.clone, 'config', 'filter.lfs.clean', 'cat');
  git(w.clone, 'config', 'filter.lfs.smudge', 'cat');
  const oid = createHash('sha256').update('content').digest('hex');
  put(path.join(w.clone, '.gitattributes'), '*.bin filter=lfs -text\n');
  put(path.join(w.clone, 'big.bin'), lfsPointer(oid, 7));
  git(w.clone, 'add', '.');
  git(w.clone, 'commit', '-qm', 'lfs');
  assert.match((await otherBackWhy(w.clone))!, /not all of its LFS files/);
  put(path.join(w.clone, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid), 'content');
  assert.match((await otherBackWhy(w.clone))!, /not checked out \(big\.bin\)/);
  put(path.join(w.clone, 'big.bin'), 'content');
  // The daemon's git runs git-lfs itself, whatever the clone's own config says.
  if (hasLfs) assert.equal(await otherBackWhy(w.clone), undefined);
  // Files these settings leave out would come back as pointers.
  put(path.join(w.clone, '.lfsconfig'), '[lfs]\n\tfetchexclude = *.bin\n');
  assert.match((await otherBackWhy(w.clone))!, /fetchexclude/);
  fs.rmSync(path.join(w.clone, '.lfsconfig'));
  git(w.clone, 'config', 'lfs.fetchinclude', 'other');
  assert.match((await otherBackWhy(w.clone))!, /fetchinclude/);
});

test('w10337: a worker whose files could not be put back is told, and two restores at once are one', async (t) => {
  const w = world(t);
  await sweepPausedClones(w.d);
  put(path.join(w.clone, '.git', 'index.lock'), '');
  const told: string[] = [];
  assert.equal(await restoreClones(w.session, async () => 'git', () => {}, (l) => told.push(l)), 0);
  await restoreClones(w.session, async () => 'git', () => {}, (l) => told.push(l));
  assert.equal(told.length, 1, 'once');
  assert.match(told[0]!, /git sparse-checkout disable/);
  const both = await Promise.all([1, 2].map(() => restoreClones(w.session, async () => undefined, () => {}, (l) => told.push(l))));
  assert.ok(both.includes(1) && told.length === 1, told.join('\n'));
  assert.ok(has(w.clone, 'a.txt') && !has(w.clone, CLONE_NOTE));
});

test('w10337: what a worker did by hand after a failed restore is not undone', async (t) => {
  const w = world(t);
  await sweepPausedClones(w.d);
  git(w.clone, 'sparse-checkout', 'disable');
  fs.rmSync(path.join(w.clone, 'a.txt'));
  await restoreClones(w.session, async () => undefined, () => {});
  assert.ok(!has(w.clone, 'a.txt') && !has(w.clone, CLONE_NOTE));
  assert.match(git(w.clone, 'status', '--porcelain'), /D a\.txt/);
});

test('w10337: nothing is written through a link in the git folder', { skip: process.platform === 'win32' }, async (t) => {
  const w = world(t);
  const outside = path.join(w.root, 'outside');
  put(outside, 'keep me');
  for (const f of ['exclude', 'sparse-checkout']) {
    const p = path.join(w.clone, '.git', 'info', f);
    fs.rmSync(p, { force: true });
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.symlinkSync(outside, p);
    assert.deepEqual(await sweepPausedClones(w.d), []);
    assert.match(w.log.at(-1)!, /is a link/);
    fs.rmSync(p);
  }
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep me');
});

test('w10337: a restore git could not judge keeps the note, and the next one brings the files back', async (t) => {
  const w = world(t);
  await sweepPausedClones(w.d);
  const head = path.join(w.clone, '.git', 'HEAD');
  const was = fs.readFileSync(head, 'utf8');
  fs.writeFileSync(head, '');
  const told: string[] = [];
  assert.equal(await restoreClones(w.session, async () => undefined, () => {}, (l) => told.push(l)), 0);
  assert.ok(has(w.clone, CLONE_NOTE) && !has(w.clone, 'a.txt') && told.length === 1);
  fs.writeFileSync(head, was);
  assert.equal(await restoreClones(w.session, async () => undefined, () => {}), 1);
  assert.ok(has(w.clone, 'a.txt') && !has(w.clone, CLONE_NOTE));
});

test('w10337: a removal ended before git wrote its list is undone whole', async (t) => {
  const w = world(t);
  // What a SIGTERM leaves: the setting on, no list, no lock, some files gone that the index still counts as there.
  put(path.join(w.clone, CLONE_NOTE));
  git(w.clone, 'config', 'core.sparseCheckout', 'true');
  fs.rmSync(path.join(w.clone, 'src'), { recursive: true });
  assert.equal(await restoreClones(w.session, async () => undefined, () => {}), 1);
  assert.ok(has(w.clone, 'src', 'deep', 'b.txt') && has(w.clone, 'a.txt'));
  assert.equal(git(w.clone, 'status', '--porcelain'), '');
});

test('w10337: a restore that could not write a file is not done, whatever the git setting says', async (t) => {
  for (const cut of [true, false]) {
    const w = world(t);
    if (cut) {
      put(path.join(w.clone, CLONE_NOTE));
      git(w.clone, 'config', 'core.sparseCheckout', 'true');
      fs.rmSync(path.join(w.clone, 'src'), { recursive: true });
    } else await sweepPausedClones(w.d);
    // A file where the folder has to go.
    put(path.join(w.clone, 'src'), 'in the way');
    for (const _ of [1, 2]) {
      assert.equal(await restoreClones(w.session, async () => undefined, () => {}), 0, `cut ${cut}`);
      assert.ok(has(w.clone, CLONE_NOTE));
    }
    assert.equal(fs.readFileSync(path.join(w.clone, 'src'), 'utf8'), 'in the way');
    fs.rmSync(path.join(w.clone, 'src'));
    assert.equal(await restoreClones(w.session, async () => undefined, () => {}), 1);
    assert.ok(has(w.clone, 'src', 'deep', 'b.txt') && has(w.clone, 'a.txt') && !has(w.clone, CLONE_NOTE));
    assert.ok(!has(w.clone, '.git', 'ff-files-back-begun'));
  }
});

test('w10337: a list left from an earlier sparse checkout keeps the clone; the rule\'s own does not', async (t) => {
  const w = world(t);
  git(w.clone, 'sparse-checkout', 'set', 'src');
  git(w.clone, 'sparse-checkout', 'disable');
  assert.match((await judgeClone(w.clone))!, /sparse checkout list of its own/);
  const again = world(t);
  assert.equal((await sweepPausedClones(again.d)).length, 1);
  await restoreClones(again.session, async () => undefined, () => {});
  assert.equal(await judgeClone(again.clone), undefined);
});

test('w10337: every lock a killed git left goes before the restore', async (t) => {
  const w = world(t);
  await sweepPausedClones(w.d);
  for (const f of ['index.lock', 'config.lock', 'config.worktree.lock']) put(path.join(w.clone, '.git', f), '');
  assert.equal(await restoreClones(w.session, async () => undefined, () => {}), 1);
  assert.ok(has(w.clone, 'a.txt') && !has(w.clone, CLONE_NOTE) && !has(w.clone, '.git', 'config.worktree.lock'));
});

test('w10337: a binary file whose line endings git turns keeps the clone; one without any does not', async (t) => {
  const w = world(t);
  put(path.join(w.clone, '.gitattributes'), '*.asset text eol=lf\n*.auto text=auto\n');
  put(path.join(w.clone, 'plain.asset'), 'a\0b\n');
  put(path.join(w.clone, 'kept.auto'), 'a\0b\r\n');
  git(w.clone, 'add', '.');
  git(w.clone, 'commit', '-qm', 'assets');
  assert.equal(await filterWhy(w.clone), undefined);
  put(path.join(w.clone, 'Lighting Data é.asset'), 'a\0b\r\nc');
  assert.match((await filterWhy(w.clone))!, /binary file.*Lighting Data é\.asset/, 'not committed yet');
  git(w.clone, 'add', '.');
  git(w.clone, 'commit', '-qm', 'baked');
  assert.equal(git(w.clone, 'status', '--porcelain'), '');
  assert.match((await judgeClone(w.clone))!, /binary file/);
});

test('w10337: a worktree in a stopped worker\'s folder is named as one, not as an error', async (t) => {
  const w = world(t);
  git(w.clone, 'worktree', 'add', '-q', path.join(w.session, 'wt'), '-b', 'x');
  w.d.size = async (p) => (p.endsWith('.git') ? 1 : 3e9);
  assert.deepEqual(await sweepPausedClones(w.d), []);
  assert.ok(has(w.session, 'wt', 'a.txt') && w.log.some((l) => /[\\/]wt \(.*it is a worktree of another clone/.test(l)), w.log.join('\n'));
  assert.ok(!w.log.some((l) => /ENOTDIR|could not be judged/.test(l)), w.log.join('\n'));
});
