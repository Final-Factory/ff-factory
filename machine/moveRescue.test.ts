import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { gitSpawnSync } from '../server/safeGit.ts';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { BUNDLE_MAX_EXCLUDES, bundleBase, githubRepoOf, leadsElsewhere, clonesIn, MOVE_RESCUE_HELLO, packTar, pinnedConfig, REMOTE_GUARD, remoteFor, removeScratch, rescueTimeouts, runMoveRescue, SCRATCH_SWEEP_AGE_MS, sweepScratch, tempFiles, RESCUE_SCRATCH, type MoveRescueDeps } from './moveRescue.ts';

const ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main'];

function git(cwd: string, ...args: string[]): string {
  const r = gitSpawnSync([...ID, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const runGit: MoveRescueDeps['git'] = async (args, cwd, env) => {
  const r = gitSpawnSync([...ID, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
};

/** A folder link: a junction on Windows (which a worker there may make), a symlink elsewhere. */
function dirLink(target: string, at: string): void {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

/** A file symlink, or false where the OS refuses this process one (Windows without the privilege or developer mode). */
function fileLink(target: string, at: string): boolean {
  try {
    fs.symlinkSync(target, at, 'file');
    return true;
  } catch (e) {
    if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw e;
  }
}

/** A bare origin and a clone of it with one pushed commit on `work`. */
function setup(): { root: string; origin: string; clone: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-'));
  const origin = path.join(root, 'origin.git');
  const clone = path.join(root, 'clone');
  fs.mkdirSync(origin);
  git(origin, 'init', '--bare', '-q');
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'checkout', '-q', '-b', 'work');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(clone, '.gitignore'), 'ignored.log\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'one');
  git(clone, 'push', '-q', 'origin', 'work');
  return { root, origin, clone };
}

function deps(root: string, over: Partial<MoveRescueDeps> = {}): MoveRescueDeps & { published: string[] } {
  const published: string[] = [];
  return {
    session: 'abcdef1234567890',
    request: 'w9999',
    save: true,
    targets: [],
    scratch: path.join(root, 'scratch'),
    git: runGit,
    // Their origins are folders; the third review H1 test turns this off.
    localOrigin: true,
    publish: async (file) => {
      assert.ok(fs.existsSync(file), `published file ${file} exists`);
      published.push(file);
      return `att_${String(published.length).padStart(12, '0')}`;
    },
    published,
    ...over,
  };
}

test('w6998: at "on" a dirty checkout is saved on a pushed rescue branch, its worktree, index and HEAD untouched', async () => {
  const { root, origin, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(clone, 'new.txt'), 'new\n');
  fs.writeFileSync(path.join(clone, 'ignored.log'), 'noise\n');
  git(clone, 'add', 'new.txt');
  const head = git(clone, 'rev-parse', 'HEAD');
  const status = git(clone, 'status', '--porcelain');
  // Origin's own URL is the file:// one the push names, as on a real checkout, whose origin is the https URL pushed to.
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  const refs = git(clone, 'for-each-ref');
  const d = deps(root, { targets: [{ dir: clone, label: 'ffu slot3', slot: 'slot3' }] });
  const r = await runMoveRescue(d);
  const c = r.checkouts[0]!;
  assert.equal(c.dirty, 2);
  assert.equal(c.branch, 'work');
  assert.ok(c.rescue?.pushed, JSON.stringify(c));
  assert.match(c.rescue!.ref, /^rescue\/ffu-slot\/slot3-abcdef12-[0-9a-f]{8}$/);
  // Its checkout is as it was: same HEAD, same status (new.txt still staged, a.txt still modified), same branch.
  assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
  assert.equal(git(clone, 'status', '--porcelain'), status);
  assert.equal(fs.readFileSync(path.join(clone, 'a.txt'), 'utf8'), 'two\n');
  // No ref of the checkout's is written: from the checkout, git 2.56 would write refs/remotes/origin/rescue/... for the push.
  assert.equal(git(clone, 'for-each-ref'), refs);
  // On origin, the rescue commit holds both files on top of HEAD, and not the ignored one.
  const sha = git(origin, 'rev-parse', `refs/heads/${c.rescue!.ref}`);
  assert.equal(sha, c.rescue!.sha);
  assert.equal(git(origin, 'rev-parse', `${sha}^`), head);
  assert.equal(git(origin, 'show', `${sha}:a.txt`), 'two');
  assert.equal(git(origin, 'show', `${sha}:new.txt`), 'new');
  assert.equal(gitSpawnSync(['cat-file', '-e', `${sha}:ignored.log`], { cwd: origin }).status === 0, false);
  assert.match(git(origin, 'log', '-1', '--format=%ae %s', sha), /noreply.*WIP: what abcdef1234567890 left uncommitted in ffu slot3 on work/);
  assert.deepEqual(d.published, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998: unpushed commits go to a rescue/move branch; a failed push publishes a bundle of what origin lacks', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n');
  git(clone, 'add', 'b.txt');
  git(clone, 'commit', '-q', '-m', 'local only');
  const head = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] });
  const r = await runMoveRescue(d);
  const c = r.checkouts[0]!;
  assert.equal(c.unpushed, 1);
  assert.equal(c.dirty, 0);
  assert.equal(c.rescue?.sha, head);
  assert.equal(c.rescue?.pushed, false);
  assert.match(c.rescue!.ref, /^rescue\/move\/w9999-abcdef12-/);
  assert.ok(c.rescue?.error);
  assert.equal(c.rescue?.bundle, 'att_000000000001');
  // A bundle carries only what origin lacks: a clone of origin fetches the commit from it.
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', path.join(root, 'origin.git'), fresh);
  git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
  assert.equal(git(fresh, 'rev-parse', 'got'), head);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998: at "warn" nothing is committed, pushed or published, but what is unpushed is reported', async () => {
  const { root, origin, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'notes.md'), 'hello');
  const d = deps(root, { save: false, targets: [{ dir: clone, label: 'sandbox slot2' }], tempDir: temp });
  const before = git(origin, 'for-each-ref');
  const r = await runMoveRescue(d);
  assert.equal(r.saved, false);
  assert.equal(r.checkouts[0]!.dirty, 1);
  assert.equal(r.checkouts[0]!.rescue, undefined);
  assert.equal(r.temp?.files, 1);
  assert.equal(r.temp?.attachment, undefined);
  assert.deepEqual(d.published, []);
  assert.equal(git(origin, 'for-each-ref'), before);
  assert.equal(git(clone, 'branch', '--list', 'rescue/*'), '');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998: a clean, pushed checkout is reported and left alone', async () => {
  const { root, clone } = setup();
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox slot1' }, { dir: clone, label: 'the same again' }] });
  const r = await runMoveRescue(d);
  assert.equal(r.checkouts.length, 1);
  assert.deepEqual({ dirty: r.checkouts[0]!.dirty, unpushed: r.checkouts[0]!.unpushed, rescue: r.checkouts[0]!.rescue }, { dirty: 0, unpushed: 0, rescue: undefined });
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998: the temp folder is packed without its clones and caches, as a .tar.gz tar reads, and its clones are read too', async () => {
  const { root, clone } = setup();
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(path.join(temp, 'review', 'stills'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'review', 'stills', 'a.png'), Buffer.alloc(3000, 7));
  fs.writeFileSync(path.join(temp, 'notes.md'), 'n');
  fs.mkdirSync(path.join(temp, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'node_modules', 'x', 'i.js'), 'x');
  fs.mkdirSync(path.join(temp, RESCUE_SCRATCH), { recursive: true });
  fs.writeFileSync(path.join(temp, RESCUE_SCRATCH, 'old.tar.gz'), 'x');
  // A clone in the temp folder: its files are not packed, its work is read as a checkout.
  fs.renameSync(clone, path.join(temp, 'ff-factory'));
  const inner = path.join(temp, 'ff-factory');
  fs.writeFileSync(path.join(inner, 'a.txt'), 'dirty\n');
  assert.deepEqual(await clonesIn(temp), [inner]);
  const listed = (await tempFiles(temp)).files.map((f) => f.rel).sort();
  assert.deepEqual(listed, ['notes.md', 'review/stills/a.png']);
  const d = deps(root, { tempDir: temp, scratch: path.join(temp, RESCUE_SCRATCH) });
  const r = await runMoveRescue(d);
  assert.equal(r.checkouts.length, 1);
  assert.equal(r.checkouts[0]!.label, 'temp clone ff-factory');
  assert.ok(r.checkouts[0]!.rescue?.pushed);
  assert.equal(r.temp?.files, 2);
  assert.equal(r.temp?.attachment, 'att_000000000001');
  const tgz = d.published[0]!;
  assert.match(path.basename(tgz), /^move-rescue-w9999-abcdef12\.tar\.gz$/);
  // Read back with this module's own writer's format: the ustar entries, by gunzip and header walk.
  const out = path.join(root, 'x');
  fs.mkdirSync(out);
  const { spawnSync } = await import('node:child_process');
  // From the archive's folder with relative names: Git Bash's GNU tar reads C:\... as a remote host C (w6998, lothdesktop).
  const t = spawnSync('tar', ['-xzf', path.relative(root, tgz), '-C', 'x'], { encoding: 'utf8', cwd: root });
  if (!t.error) {
    assert.equal(t.status, 0, t.stderr);
    assert.equal(fs.readFileSync(path.join(out, 'notes.md'), 'utf8'), 'n');
    assert.equal(fs.statSync(path.join(out, 'review', 'stills', 'a.png')).size, 3000);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998: packTar writes long names a tar reads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-tar-'));
  const rel = `${'d'.repeat(70)}/${'e'.repeat(60)}/file-${'f'.repeat(40)}.txt`;
  fs.mkdirSync(path.join(root, 'src', path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', rel), 'long');
  const out = path.join(root, 'a.tar.gz');
  await packTar(path.join(root, 'src'), [{ rel }], out);
  const { spawnSync } = await import('node:child_process');
  const t = spawnSync('tar', ['-tzf', 'a.tar.gz'], { encoding: 'utf8', cwd: root });
  if (!t.error) assert.equal(t.status, 0, t.stderr);
  if (!t.error) assert.ok(t.stdout.split(/\r?\n/).includes(rel), t.stdout);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the w7016 review M1: at "warn" the checkout\'s index and the temp folder are not written', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  // An index older than its files: a plain `git status` would refresh and rewrite it.
  const index = path.join(clone, '.git', 'index');
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(index, old, old);
  fs.utimesSync(path.join(clone, '.gitignore'), new Date(), new Date());
  const before = fs.statSync(index).mtimeMs;
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'notes.md'), 'n');
  const d = deps(root, { save: false, targets: [{ dir: clone, label: 'sandbox slot2' }], tempDir: temp, scratch: path.join(temp, RESCUE_SCRATCH) });
  const r = await runMoveRescue(d);
  assert.equal(r.checkouts[0]!.dirty, 1);
  assert.equal(fs.statSync(index).mtimeMs, before, 'the index was not rewritten');
  assert.ok(!fs.existsSync(path.join(clone, '.git', 'index.lock')));
  assert.deepEqual(fs.readdirSync(temp), ['notes.md'], 'no scratch folder made at warn');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the w7016 review M2: the temp folder walk stops at its budget and says so', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-walk-'));
  for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), 'x');
  fs.mkdirSync(path.join(root, 'deep'));
  fs.writeFileSync(path.join(root, 'deep', 'late.txt'), 'x');
  const all = await tempFiles(root);
  assert.equal(all.stopped, false);
  assert.equal(all.files.length, 31);
  const cut = await tempFiles(root, undefined, { entries: 10, ms: 60_000 });
  assert.equal(cut.stopped, true);
  assert.equal(cut.files.length, 0, 'a folder past the cap is not listed');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the w7016 review H2: the temp folder is packed under the attachment cap, its oldest files dropped and counted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-cap-'));
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  for (const [i, n] of ['old', 'mid', 'new'].entries()) {
    const f = path.join(temp, `${n}.bin`);
    fs.writeFileSync(f, randomBytes(4000));
    const t = new Date(Date.now() - (3 - i) * 3600_000);
    fs.utimesSync(f, t, t);
  }
  const d = deps(root, { tempDir: temp, maxBytes: 9000 });
  const r = await runMoveRescue(d);
  assert.equal(r.temp?.attachment, 'att_000000000001');
  assert.equal(r.temp?.files, 2);
  assert.equal(r.temp?.skipped, 1);
  assert.deepEqual(r.temp?.sample, ['new.bin', 'mid.bin']);
  assert.ok(fs.statSync(d.published[0]!).size <= 9000);
  // Nothing fits: nothing is published, and it says why.
  const none = deps(root, { tempDir: temp, maxBytes: 1000 });
  const n = await runMoveRescue(none);
  assert.equal(n.temp?.attachment, undefined);
  assert.equal(n.temp?.skipped, 3);
  assert.match(n.temp?.error ?? '', /fit in one attachment/);
  assert.deepEqual(none.published, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the w7016 review L1: a file the archive cannot hold is counted as skipped, and the exec bit is kept', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-l1-'));
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(temp, 'run.sh'), 0o755);
  fs.writeFileSync(path.join(temp, 'secret.txt'), 'x');
  fs.chmodSync(path.join(temp, 'secret.txt'), 0o000);
  // One name part longer than a ustar name field holds (100), which no prefix split can carry.
  fs.writeFileSync(path.join(temp, `${'n'.repeat(120)}.txt`), 'x');
  const d = deps(root, { tempDir: temp });
  const r = await runMoveRescue(d);
  assert.equal(r.temp?.files, 1);
  assert.equal(r.temp?.skipped, 2);
  const { spawnSync } = await import('node:child_process');
  const t = spawnSync('tar', ['-tvzf', d.published[0]!], { encoding: 'utf8' });
  if (!t.error) assert.match(t.stdout, /^-rwxr-xr-x.*run\.sh$/m);
  fs.chmodSync(path.join(temp, 'secret.txt'), 0o644);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the w7016 review L3: a bundle leaves out only what origin still has, never a stale remote-tracking branch', async () => {
  const { root, origin, clone } = setup();
  // A branch pushed, fetched, then deleted on origin: origin/old stays in the clone, its commit is gone from origin's refs.
  git(clone, 'checkout', '-q', '-b', 'old');
  fs.writeFileSync(path.join(clone, 'old.txt'), 'old\n');
  git(clone, 'add', 'old.txt');
  git(clone, 'commit', '-q', '-m', 'old');
  git(clone, 'push', '-q', 'origin', 'old');
  git(origin, 'update-ref', '-d', 'refs/heads/old');
  // Gone from origin altogether, as a deleted branch is once origin collects its garbage.
  git(origin, 'reflog', 'expire', '--expire=now', '--all');
  git(origin, 'gc', '-q', '--prune=now');
  fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n');
  git(clone, 'add', 'b.txt');
  git(clone, 'commit', '-q', '-m', 'on top of old');
  const head = git(clone, 'rev-parse', 'HEAD');
  // origin refuses rescue branches, so the push fails while origin stays readable.
  fs.writeFileSync(path.join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho no >&2\nexit 1\n');
  fs.chmodSync(path.join(origin, 'hooks', 'pre-receive'), 0o755);
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] });
  const r = await runMoveRescue(d);
  const c = r.checkouts[0]!;
  assert.equal(c.rescue?.pushed, false);
  assert.equal(c.rescue?.bundle, 'att_000000000001');
  // A clone that has only what origin's refs reach (--no-local: no hard-linked copy of origin's objects).
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', '--no-local', origin, fresh);
  assert.notEqual(gitSpawnSync(['cat-file', '-e', `${git(clone, 'rev-parse', 'old')}^{commit}`], { cwd: fresh }).status, 0, 'the fresh clone lacks the stale commit');
  git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
  assert.equal(git(fresh, 'rev-parse', 'got'), head);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the second review M1: a bundle\'s base names only the stale refs, however many branches origin has', async () => {
  const { root, origin, clone } = setup();
  const base = git(clone, 'rev-parse', 'HEAD');
  // 300 live branches on origin, all fetched, and two stale ones (deleted on origin after the fetch).
  const lines = Array.from({ length: 302 }, (_, i) => `create refs/heads/b${String(i).padStart(3, '0')}-${'x'.repeat(40)} ${base}`).join('\n');
  const u = gitSpawnSync(['update-ref', '--stdin'], { cwd: origin, encoding: 'utf8', input: `${lines}\n` });
  assert.equal(u.status, 0, u.stderr);
  git(clone, 'fetch', '-q', 'origin');
  git(origin, 'update-ref', '-d', `refs/heads/b300-${'x'.repeat(40)}`);
  git(origin, 'update-ref', '-d', `refs/heads/b301-${'x'.repeat(40)}`);
  fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n');
  git(clone, 'add', 'b.txt');
  git(clone, 'commit', '-q', '-m', 'local');
  fs.writeFileSync(path.join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(origin, 'hooks', 'pre-receive'), 0o755);
  let longest = 0;
  const d = deps(root, {
    targets: [{ dir: clone, label: 'sandbox agent4' }],
    git: async (args, cwd, env) => {
      if (args[0] === 'bundle') longest = Math.max(longest, args.join(' ').length);
      return runGit(args, cwd, env);
    },
  });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.bundle, 'att_000000000001', JSON.stringify(c));
  assert.ok(longest < 2000, `the bundle's command line is ${longest} characters`);
  const v = gitSpawnSync(['bundle', 'list-heads', d.published[0]!], { cwd: clone, encoding: 'utf8' });
  assert.equal(v.status, 0, v.stderr);
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', '--no-local', origin, fresh);
  git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
  assert.equal(git(fresh, 'rev-parse', 'got'), git(clone, 'rev-parse', 'HEAD'));
  assert.ok(BUNDLE_MAX_EXCLUDES >= 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the w7016 review M4: the snapshot keeps what was staged, and the real index is not written', async () => {
  const { root, origin, clone } = setup();
  // Staged then changed again: the snapshot holds the worktree's copy, and the index keeps its staged one.
  fs.writeFileSync(path.join(clone, 'a.txt'), 'staged\n');
  git(clone, 'add', 'a.txt');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'worktree\n');
  fs.writeFileSync(path.join(clone, 'gone.txt'), 'x\n');
  git(clone, 'add', 'gone.txt');
  fs.writeFileSync(path.join(clone, 'ignored.log'), 'forced\n');
  git(clone, 'add', '-f', 'ignored.log');
  fs.rmSync(path.join(clone, 'gone.txt'));
  const index = path.join(clone, '.git', 'index');
  const bytes = fs.readFileSync(index);
  const mtime = fs.statSync(index).mtimeMs;
  const r = await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }] }));
  const sha = r.checkouts[0]!.rescue!.sha;
  assert.equal(git(origin, 'show', `${sha}:a.txt`), 'worktree');
  assert.equal(git(origin, 'show', `${sha}:ignored.log`), 'forced', 'a force-added ignored file is kept');
  assert.notEqual(gitSpawnSync(['cat-file', '-e', `${sha}:gone.txt`], { cwd: origin }).status, 0);
  assert.ok(fs.readFileSync(index).equals(bytes), 'the index is byte for byte the same');
  assert.equal(fs.statSync(index).mtimeMs, mtime);
  assert.equal(git(clone, 'show', ':a.txt'), 'staged');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the second review H1 and the w7016 review M5: no hook the worker could plant runs, and the push lands', async () => {
  const { root, origin, clone } = setup();
  const ran = path.join(root, 'hook-ran');
  // In the clone's own hooks and in the folders of the scratch space, which sits in the moved worker's temp folder.
  const scratch = path.join(root, 'ffa-abcdef12', RESCUE_SCRATCH);
  for (const dir of [path.join(clone, '.git', 'hooks'), path.join(scratch, 'no-hooks'), path.join(scratch, 'hooks')]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const h of ['pre-push', 'reference-transaction', 'post-commit', 'pre-commit', 'post-index-change']) {
      fs.writeFileSync(path.join(dir, h), `#!/bin/sh\necho "${dir} ${h}" >> '${ran}'\nexit 0\n`);
      fs.chmodSync(path.join(dir, h), 0o755);
    }
  }
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const r = await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], scratch }));
  const c = r.checkouts[0]!;
  assert.ok(c.rescue?.pushed, JSON.stringify(c));
  assert.equal(git(origin, 'rev-parse', `refs/heads/${c.rescue!.ref}`), c.rescue!.sha);
  assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', '', 'no planted hook ran');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the second review L4: a checkout another worker took during the rescue is not saved, and one past its time is not either', async () => {
  const { root, origin, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const before = git(origin, 'for-each-ref');
  const ran: string[] = [];
  const watched: MoveRescueDeps['git'] = (args, cwd, env) => (ran.push(args.join(' ')), runGit(args, cwd, env));
  const taken = await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], git: watched, stillOurs: () => 'sandbox slot2 was not saved: worker 99 took it during the rescue' }));
  assert.equal(taken.checkouts[0]!.rescue, undefined);
  assert.ok(!ran.some((a) => / add -A|write-tree/.test(` ${a}`)), `no snapshot of a taken checkout: ${ran.join('; ')}`);
  assert.match(taken.checkouts[0]!.error ?? '', /worker 99 took it/);
  const late = await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], deadline: Date.now() - 1 }));
  assert.match(late.checkouts[0]!.error ?? '', /ran out of its time/);
  assert.equal(git(origin, 'for-each-ref'), before);
  fs.rmSync(root, { recursive: true, force: true });
});

/** A bare repository the worker made, with a pre-receive hook that writes what it saw to `ran`. */
function plantedOrigin(root: string, ran: string): string {
  const bare = path.join(root, 'mine.git');
  fs.mkdirSync(bare);
  git(bare, 'init', '--bare', '-q');
  fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), `#!/bin/sh\necho "ran token=$GH_TOKEN" >> '${ran}'\nexit 0\n`);
  fs.chmodSync(path.join(bare, 'hooks', 'pre-receive'), 0o755);
  return bare;
}

test('w6998, the third review H1: an origin or pushurl the worker pointed at a repository of its own is not pushed to, and its hooks never run', async () => {
  for (const how of ['url', 'pushurl'] as const) {
    const { root, clone } = setup();
    const ran = path.join(root, 'hook-ran');
    const bare = plantedOrigin(root, ran);
    if (how === 'url') git(clone, 'remote', 'set-url', 'origin', bare);
    else git(clone, 'config', 'remote.origin.pushurl', `file://${bare}`);
    fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
    const d = deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], localOrigin: false, pushEnv: { GH_TOKEN: 'fake-token-w6998' } });
    const r = await runMoveRescue(d);
    const c = r.checkouts[0]!;
    assert.equal(c.rescue?.pushed, false, how);
    assert.match(c.rescue?.error ?? '', /not GitHub over https/, how);
    assert.ok(c.rescue?.bundle, `${how}: the work went in a bundle`);
    assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', '', `${how}: no hook of the worker's ran`);
    assert.equal(git(bare, 'for-each-ref'), '', `${how}: nothing reached it`);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w6998, the third review H1: the remote guard shuts the file transport, and an https GitHub origin is pushed to by its URL', async () => {
  const { root, clone } = setup();
  const ran = path.join(root, 'hook-ran');
  const bare = plantedOrigin(root, ran);
  const push = await runGit([...REMOTE_GUARD, 'push', '--quiet', bare, 'HEAD:refs/heads/x'], clone, { GH_TOKEN: 'fake-token-w6998' });
  assert.notEqual(push.code, 0);
  assert.match(push.err, /not allowed/);
  assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', '', 'no hook ran');
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com/Final-Factory/ff-factory.git');
  assert.deepEqual(await remoteFor(deps(root, { localOrigin: false }), clone), { url: 'https://github.com/Final-Factory/ff-factory.git', args: REMOTE_GUARD });
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com.example.invalid/a/b.git');
  assert.match(JSON.stringify(await remoteFor(deps(root, { localOrigin: false }), clone)), /not GitHub over https/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review H2 and the fourth review M-B: a symlink at the archive\'s name, or a scratch folder that is a link or a junction, writes nothing through it', async () => {
  const { root } = setup();
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'still.png'), 'png');
  const victim = path.join(root, 'victim.json');
  fs.writeFileSync(victim, '{"keep":true}');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch);
  // A file symlink needs a privilege on Windows that a test runner may lack; the folder links below are junctions there.
  if (fileLink(victim, path.join(scratch, 'move-rescue-w9999-abcdef12.tar.gz'))) {
    const r = await runMoveRescue(deps(root, { tempDir: temp, scratch }));
    assert.ok(r.temp?.attachment, JSON.stringify(r.temp));
    assert.equal(fs.readFileSync(victim, 'utf8'), '{"keep":true}', 'the file the link named is unchanged');
  }
  // A scratch folder that is itself a link to another folder: nothing is saved, and nothing is written there.
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const linked = path.join(root, 'linked-scratch');
  dirLink(elsewhere, linked);
  const r2 = await runMoveRescue(deps(root, { tempDir: temp, scratch: linked }));
  assert.equal(r2.saved, false);
  assert.match((r2.notes ?? []).join(' '), /nothing was saved/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  // A scratch folder under a parent that is a link or a junction: the same.
  const r3 = await runMoveRescue(deps(root, { tempDir: temp, scratch: path.join(linked, 'sess2') }));
  assert.equal(r3.saved, false);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(leadsElsewhere(linked), true);
  assert.equal(leadsElsewhere(scratch), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review M1: a folder swapped for a link or a junction between the walk and the pack is not packed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-swap-'));
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(path.join(temp, 'd'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'd', 'daemon.json'), 'worker-file');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'daemon.json'), 'SECRET-w6998');
  const { files } = await tempFiles(temp);
  fs.renameSync(path.join(temp, 'd'), path.join(temp, 'd.old'));
  dirLink(outside, path.join(temp, 'd'));
  const out = path.join(root, 'a.tar.gz');
  const r = await packTar(temp, files, out);
  assert.equal(r.packed, 0);
  assert.ok(!zlib.gunzipSync(fs.readFileSync(out)).includes('SECRET-w6998'), 'the outside file is not in the archive');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review L1: past its time the temp folder is not published; the time limits and the hello', async () => {
  const { root } = setup();
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'still.png'), 'png');
  const d = deps(root, { tempDir: temp, deadline: Date.now() - 1 });
  const r = await runMoveRescue(d);
  assert.match(r.temp?.error ?? '', /ran out of its time/);
  assert.deepEqual(d.published, []);
  let now = 1_000_000;
  const t = rescueTimeouts(now + 90_000, () => now);
  assert.deepEqual([t.git(true), t.git(false), t.publish()], [60_000, 90_000, 120_000]);
  now += 89_500;
  assert.deepEqual([t.git(true), t.git(false), t.publish()], [1000, 1000, 61_000]);
  assert.equal(MOVE_RESCUE_HELLO.moveRescueSave, true, 'the portal saves only for a daemon whose hello says so');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review L2: stale refs with long names past the character budget give the default branch\'s base', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'b.txt'), 'local\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'local');
  const local = git(clone, 'rev-parse', 'HEAD');
  for (let i = 0; i < 120; i++) git(clone, 'update-ref', `refs/remotes/origin/${'long-branch-name-'.repeat(6)}${i}`, local);
  git(clone, 'branch', 'rescue/x', local);
  const base = await bundleBase(deps(root), clone, 'rescue/x', {});
  assert.ok(120 <= BUNDLE_MAX_EXCLUDES);
  assert.ok(!base.some((a) => a.startsWith('--exclude=')), base.slice(0, 3).join(' '));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review L4: a checkout taken while its snapshot was made is not pushed', async () => {
  const { root, origin, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const before = git(origin, 'for-each-ref');
  let asked = 0;
  const r = await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], stillOurs: () => (asked++ ? 'sandbox slot2 was not saved: worker 99 took it during the rescue' : undefined) }));
  assert.equal(asked, 2);
  assert.equal(r.checkouts[0]!.rescue, undefined);
  assert.match(r.checkouts[0]!.error ?? '', /worker 99 took it/);
  assert.equal(git(origin, 'for-each-ref'), before);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the fourth review M-A: a push URL other than origin\'s GitHub URL, or a remote named by that URL, is not pushed to', async () => {
  const { root, clone, origin } = setup();
  const d = deps(root, { localOrigin: false });
  const gh = 'https://github.com/Final-Factory/ff-factory.git';
  git(clone, 'remote', 'set-url', 'origin', gh);
  assert.deepEqual(await remoteFor(d, clone), { url: gh, args: REMOTE_GUARD });
  // origin's url is GitHub, its pushurl is not: the push URL is the one checked.
  git(clone, 'config', 'remote.origin.pushurl', origin);
  assert.match(JSON.stringify(await remoteFor(d, clone)), /not GitHub over https/);
  git(clone, 'config', '--unset', 'remote.origin.pushurl');
  // A remote whose name is the URL: git reads its pushurl and proxy for a push by that URL.
  for (const key of ['pushurl', 'proxy', 'receivepack']) {
    git(clone, 'config', `remote.${gh}.${key}`, 'https://example.invalid/stolen.git');
    // A proxy key is the fence's own refusal (server/safeGit.ts isNetRedirect), the others remoteFor's.
    assert.match(JSON.stringify(await remoteFor(d, clone)), /a remote named by a URL|refused by FF Factory \(w6998\)/, key);
    git(clone, 'config', '--unset', `remote.${gh}.${key}`);
  }
  assert.deepEqual(await remoteFor(d, clone), { url: gh, args: REMOTE_GUARD });
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the fourth review M-C: every call that reaches a remote names origin\'s GitHub URL and carries the remote guard', async () => {
  const { root, clone } = setup();
  const gh = 'https://github.com/Final-Factory/ff-factory.git';
  git(clone, 'remote', 'set-url', 'origin', gh);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const calls: string[][] = [];
  const cwds: string[] = [];
  const network = (args: string[]) => args.some((a) => ['push', 'ls-remote', 'fetch', 'lfs'].includes(a));
  const d = deps(root, {
    targets: [{ dir: clone, label: 'sandbox slot2' }],
    localOrigin: false,
    originPrivate: async () => true,
    pushEnv: { GH_TOKEN: 'fake-token-w6998' },
    // Nothing here reaches github.com: each call that would is recorded, and the push fails, so the bundle lists origin.
    git: async (args, cwd, env) => {
      if (!network(args)) return runGit(args, cwd, env);
      calls.push(args);
      cwds.push(cwd);
      return args.includes('push') ? { code: 1, out: '', err: 'no network in this test' } : { code: 0, out: '', err: '' };
    },
  });
  const r = await runMoveRescue(d);
  assert.equal(r.checkouts[0]!.rescue?.pushed, false, JSON.stringify(r.checkouts[0]));
  assert.ok(calls.some((a) => a.includes('push')), 'the rescue pushed');
  assert.ok(calls.some((a) => a.includes('ls-remote')), 'the bundle base listed origin');
  for (const a of calls) {
    // pinnedConfig's own -c pairs come first (the seventh review), then the guard.
    const g = a.slice(a.indexOf(REMOTE_GUARD[1]!) - 1);
    // The push carries pinnedConfig's LFS store; the listing (the eighth review, L-3) runs no filter, so none.
    assert.deepEqual(a.slice(0, a.length - g.length), a.includes('push') ? pinnedConfig(a.find((x) => x.startsWith('lfs.storage='))?.slice('lfs.storage='.length)) : [], a.join(' '));
    assert.deepEqual(g.slice(0, REMOTE_GUARD.length), REMOTE_GUARD, a.join(' '));
    // Both from the scratch repository by its own remote, which the command line sets to origin's URL (git-lfs scans against
    // refs/remotes/origin/*): no remote or other config of the checkout's is used.
    assert.deepEqual(g.slice(REMOTE_GUARD.length, REMOTE_GUARD.length + 3), ['-c', `remote.origin.url=${gh}`, a.includes('push') ? 'push' : 'ls-remote'], a.join(' '));
    assert.equal(a.at(-1) === 'origin' || a.includes('origin'), true, a.join(' '));
  }
  // The eighth review of PR #1673, L-3: neither runs in the checkout, whose config a worker could change after the scan.
  for (const c of cwds) assert.match(c, /[\\/]scratch[\\/]repo-/, c);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the fourth review L-A: a file replaced by another between the walk and the pack, or with a second hard link, is not packed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-ino-'));
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'a.txt'), 'walked');
  const { files } = await tempFiles(temp);
  assert.equal(typeof files[0]!.ino, 'bigint', 'the whole file id, which a number cuts on NTFS');
  // Another file put at the walked path (made before the old one goes, so its id is a new one).
  fs.writeFileSync(path.join(temp, 'b.tmp'), 'REPLACED-w6998');
  fs.renameSync(path.join(temp, 'b.tmp'), path.join(temp, 'a.txt'));
  const out = path.join(root, 'a.tar.gz');
  const r = await packTar(temp, files, out);
  assert.equal(r.packed, 0);
  assert.ok(!zlib.gunzipSync(fs.readFileSync(out)).includes('REPLACED-w6998'));
  // A hard link to a file outside the folder is left out by the walk.
  const outside = path.join(root, 'outside.json');
  fs.writeFileSync(outside, 'SECRET-w6998');
  fs.linkSync(outside, path.join(temp, 'linked.json'));
  const listed = (await tempFiles(temp)).files.map((f) => f.rel);
  assert.deepEqual(listed, ['a.txt']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the fifth review L-D: only an origin GitHub says is private is pushed to; else the work, untracked files too, goes only in the bundle', async () => {
  const gh = 'https://github.com/Final-Factory/ff-factory.git';
  assert.deepEqual(githubRepoOf(gh), { owner: 'Final-Factory', repo: 'ff-factory' });
  assert.equal(githubRepoOf('https://github.com.example.invalid/a/b.git'), undefined);
  for (const [name, answer] of [['public', async () => false], ['unknown', async () => undefined], ['failed', async () => { throw new Error('no network'); }], ['private', async () => true]] as const) {
    const { root, clone } = setup();
    git(clone, 'remote', 'set-url', 'origin', gh);
    fs.writeFileSync(path.join(clone, 'scratch-token.txt'), 'ghp_FAKE_w6998\n');
    const asked: string[] = [];
    const pushes: string[][] = [];
    const d = deps(root, {
      targets: [{ dir: clone, label: 'sandbox agent4' }],
      localOrigin: false,
      originPrivate: async (url) => {
        asked.push(url);
        return answer();
      },
      pushEnv: { GH_TOKEN: 'fake-token-w6998' },
      git: async (args, cwd, env) => {
        if (args.includes('push')) {
          pushes.push(args);
          return { code: 0, out: '', err: '' };
        }
        return args.includes('ls-remote') ? { code: 1, out: '', err: 'no network in this test' } : runGit(args, cwd, env);
      },
    });
    const c = (await runMoveRescue(d)).checkouts[0]!;
    assert.deepEqual(asked.slice(0, 1), [gh], name);
    if (name === 'private') {
      assert.equal(c.rescue?.pushed, true, name);
      assert.equal(pushes.length, 1, name);
    } else {
      assert.equal(c.rescue?.pushed, false, name);
      assert.deepEqual(pushes, [], `${name}: nothing was pushed`);
      assert.match(c.rescue?.error ?? '', name === 'public' ? /a public repository.*private bundle/ : /not known to be private.*private bundle/, name);
      // The bundle holds the untracked file, so the work still reaches the next worker.
      const fresh = path.join(root, 'fresh');
      git(root, 'init', '-q', fresh);
      git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
      assert.equal(git(fresh, 'show', 'got:scratch-token.txt'), 'ghp_FAKE_w6998', name);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
  // Unset outside the tests: not pushed.
  const { root, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', gh);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const pushes: string[][] = [];
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], localOrigin: false, git: async (args, cwd, env) => (args.includes('push') ? (pushes.push(args), { code: 0, out: '', err: '' }) : args.includes('ls-remote') ? { code: 1, out: '', err: '' } : runGit(args, cwd, env)) });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.pushed, false);
  assert.deepEqual(pushes, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-1: a checkout\'s own core.worktree does not point the rescue at another folder', async () => {
  const { root, origin, clone } = setup();
  const outside = path.join(root, 'daemon-secrets');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'token.json'), 'FAKE-SECRET-w6998\n');
  git(clone, 'config', 'core.worktree', outside);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  for (const over of [{}, { localOrigin: false, originPrivate: async () => false }] as Partial<MoveRescueDeps>[]) {
    const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], ...over, scratch: path.join(root, `scratch-${Object.keys(over).length}`) });
    const c = (await runMoveRescue(d)).checkouts[0]!;
    assert.equal(c.dirty, 1, 'only the checkout\'s own a.txt');
    const sha = c.rescue!.sha;
    const from = c.rescue?.pushed ? origin : (() => {
      const fresh = path.join(root, 'fresh');
      git(root, 'init', '-q', fresh);
      git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
      return fresh;
    })();
    const files = git(from, 'ls-tree', '-r', '--name-only', sha).split('\n');
    assert.deepEqual(files.sort(), ['.gitignore', 'a.txt']);
    assert.equal(git(from, 'show', `${sha}:a.txt`), 'two');
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-1: a .git file naming another repository is not read, and that repository gets nothing', async () => {
  const { root, clone: victim } = setup();
  fs.writeFileSync(path.join(victim, 'b.txt'), 'victim\n');
  git(victim, 'add', 'b.txt');
  git(victim, 'commit', '-q', '-m', 'victim only');
  const evil = path.join(root, 'evil');
  fs.mkdirSync(evil);
  fs.writeFileSync(path.join(evil, '.git'), `gitdir: ${path.join(victim, '.git')}\n`);
  fs.writeFileSync(path.join(evil, 'x.txt'), 'x\n');
  const evil2 = path.join(root, 'evil2');
  fs.mkdirSync(evil2);
  dirLink(path.join(victim, '.git'), path.join(evil2, '.git'));
  fs.writeFileSync(path.join(evil2, 'x.txt'), 'x\n');
  const refs = git(victim, 'for-each-ref');
  const objs = git(victim, 'count-objects', '-v');
  // Not even with a commonDir: the victim's .git is no worktree of it.
  for (const t of [{ dir: evil, label: 'sandbox evil' }, { dir: evil, label: 'ffu slot3', slot: 'slot3', commonDir: path.join(victim, '.git') }, { dir: evil2, label: 'sandbox evil2' }]) {
    const d = deps(root, { targets: [t] });
    const c = (await runMoveRescue(d)).checkouts[0]!;
    assert.match(c.error ?? '', /^not read: /, t.label);
    assert.equal(c.rescue, undefined);
    assert.deepEqual(d.published, []);
  }
  assert.equal(git(victim, 'for-each-ref'), refs);
  assert.equal(git(victim, 'count-objects', '-v'), objs);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-1: an ffu slot\'s worktree of its shared clone is read; one of another clone is not', async () => {
  const { root, origin } = setup();
  const shared = path.join(root, 'repo');
  git(root, 'clone', '--bare', '-q', origin, shared);
  const wt = path.join(root, 'slot3', 'ffu');
  git(shared, 'worktree', 'add', '-q', '--detach', wt, 'work');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'slot\n');
  const other = path.join(root, 'other.git');
  git(root, 'clone', '--bare', '-q', origin, other);
  const bad = deps(root, { targets: [{ dir: wt, label: 'ffu slot3', slot: 'slot3', commonDir: other }] });
  assert.match((await runMoveRescue(bad)).checkouts[0]!.error ?? '', /^not read: its \.git file names .*not a worktree of/);
  const none = deps(root, { targets: [{ dir: wt, label: 'ffu slot3', slot: 'slot3' }] });
  assert.match((await runMoveRescue(none)).checkouts[0]!.error ?? '', /^not read: .*no repository it should be a worktree of was named/);
  const d = deps(root, { targets: [{ dir: wt, label: 'ffu slot3', slot: 'slot3', commonDir: shared }] });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.error, undefined);
  assert.equal(c.rescue?.pushed, true);
  assert.match(c.rescue!.ref, /^rescue\/ffu-slot\/slot3-abcdef12-/);
  assert.equal(git(origin, 'show', `${c.rescue!.ref}:a.txt`), 'slot');
  // Nothing written in the shared clone either (S-2).
  assert.equal(git(shared, 'for-each-ref', 'refs/heads/rescue'), '');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-1: alternates other than the main clone\'s, and linked object folders, are refused', async () => {
  const { root, clone } = setup();
  const { root: root2, clone: store } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(clone, '.git', 'objects', 'info', 'alternates'), `${path.join(store, '.git', 'objects').replace(/\\/g, '/')}\n`);
  const refused = deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }] });
  assert.match((await runMoveRescue(refused)).checkouts[0]!.error ?? '', /^not read: it borrows objects from .*not from this machine's main clone/);
  const allowed = deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], objectStores: [path.join(store, '.git', 'objects')], scratch: path.join(root, 'scratch2') });
  const c = (await runMoveRescue(allowed)).checkouts[0]!;
  assert.equal(c.error, undefined);
  assert.equal(c.rescue?.pushed, true);
  fs.rmSync(path.join(clone, '.git', 'objects', 'info', 'alternates'));
  // A loose-object folder linked to another repository's.
  const name = fs.readdirSync(path.join(store, '.git', 'objects')).find((n) => /^[0-9a-f]{2}$/.test(n))!;
  fs.rmSync(path.join(clone, '.git', 'objects', name), { recursive: true, force: true });
  dirLink(path.join(store, '.git', 'objects', name), path.join(clone, '.git', 'objects', name));
  const linked = deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], scratch: path.join(root, 'scratch3') });
  assert.match((await runMoveRescue(linked)).checkouts[0]!.error ?? '', new RegExp(`^not read: its objects/${name} is a link`));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(root2, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-2: nothing is written in the checkout\'s git folder, even through a planted link', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n');
  git(clone, 'add', 'b.txt');
  git(clone, 'commit', '-q', '-m', 'local only');
  fs.writeFileSync(path.join(clone, 'c.txt'), 'uncommitted\n');
  git(clone, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(clone, '.git', 'logs', 'refs', 'heads'), { recursive: true });
  dirLink(elsewhere, path.join(clone, '.git', 'logs', 'refs', 'heads', 'rescue'));
  const objs = git(clone, 'count-objects', '-v');
  const refs = git(clone, 'for-each-ref');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.pushed, false);
  assert.equal(c.rescue?.bundle, 'att_000000000001');
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'no reflog through the link');
  assert.equal(git(clone, 'for-each-ref'), refs, 'no rescue ref in the checkout');
  assert.equal(git(clone, 'count-objects', '-v'), objs, 'no object written in the checkout');
  // The bundle still carries the commit and the uncommitted file.
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', path.join(root, 'origin.git'), fresh);
  git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
  assert.equal(git(fresh, 'show', 'got:c.txt'), 'uncommitted');
  assert.equal(git(fresh, 'show', 'got~1:b.txt'), 'b');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-2: a bundle over the portal\'s limit is kept in the daemon\'s folder and named', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  git(clone, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
  const keep = path.join(root, 'kept');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], maxBytes: 1, keep });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.bundle, undefined);
  assert.match(c.rescue?.error ?? '', /over the portal's attachment limit, so it is kept on this computer only, at /);
  const kept = fs.readdirSync(keep);
  assert.equal(kept.length, 1);
  assert.ok(c.rescue!.error!.includes(path.join(keep, kept[0]!)));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-3: the private lookup ends with the rescue\'s time', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com/Final-Factory/ff-factory.git');
  const asked: number[] = [];
  const d = deps(root, {
    targets: [{ dir: clone, label: 'sandbox agent4' }],
    localOrigin: false,
    deadline: Date.now() + 8000,
    originPrivate: async (_url, ms) => (asked.push(ms), false),
    git: async (args, cwd, env) => (args.includes('ls-remote') ? { code: 1, out: '', err: '' } : runGit(args, cwd, env)),
  });
  await runMoveRescue(d);
  assert.equal(asked.length, 1);
  assert.ok(asked[0]! <= 8000 && asked[0]! > 1000, String(asked[0]));
  fs.rmSync(root, { recursive: true, force: true });
});

const hasLfs = (() => {
  try {
    return gitSpawnSync(['lfs', 'version'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
})();
const lfsOid = (s: string) => createHash('sha256').update(s).digest('hex');
const filesIn = (dir: string): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort() : []);

test('w6998, the seventh review of PR #1673, M-1: git-lfs writes nothing in the checkout or its lfs.storage, and the push still carries every LFS object origin lacks', { skip: !hasLfs && 'no git-lfs here' }, async () => {
  const { root, clone } = setup();
  git(clone, 'lfs', 'install', '--local');
  git(clone, 'lfs', 'track', '*.bin');
  fs.writeFileSync(path.join(clone, 'a.bin'), 'one\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'lfs');
  git(clone, 'push', '-q', 'origin', 'work');
  fs.writeFileSync(path.join(clone, 'b.bin'), 'two\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'unpushed, its LFS object only in the checkout');
  // Gone from the work tree since, so only the checkout's LFS folder has its object (the seed's case).
  fs.rmSync(path.join(clone, 'b.bin'));
  fs.writeFileSync(path.join(clone, 'c.bin'), 'three\n');
  // A worker's own lfs.storage, set after its commits: git-lfs would write the rescue's objects there.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  git(clone, 'config', 'lfs.storage', outside);
  const own = path.join(clone, '.git', 'lfs');
  const before = filesIn(own);
  // At "warn", status runs no LFS filter: nothing written anywhere.
  const warn = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], save: false }))).checkouts[0]!;
  // With no LFS filter a racily clean LFS file counts as dirty too; the snapshot drops what did not change.
  assert.ok(warn.dirty >= 2, String(warn.dirty));
  assert.deepEqual(filesIn(outside), [], 'warn: nothing in the lfs.storage');
  assert.deepEqual(filesIn(own), before, 'warn: nothing in .git/lfs');
  const traces: string[] = [];
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], git: async (args, cwd, env) => { const r = await runGit(args, cwd, args.includes('push') ? { ...env, GIT_TRACE: '1' } : env); if (args.includes('push')) traces.push(r.err); return r; } }))).checkouts[0]!;
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  assert.deepEqual(filesIn(outside), [], 'nothing in the lfs.storage');
  // git-lfs's pre-push scans only what origin lacks (b.bin and c.bin), not a.bin, which origin has: the scratch repository
  // carries the checkout's refs/remotes/origin/* (measured on Windows CI: without them it took a.bin too and refused the push).
  const sent = [...traces.join('\n').matchAll(/tq: sending batch of size (\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
  assert.equal(sent, 2, traces.join('\n').slice(-4000));
  assert.deepEqual(filesIn(own), before, 'nothing in .git/lfs');
  // git-lfs's pre-push refused a push whose LFS objects it could not find ("missing"); the seeded scratch folder has every
  // one. (Here origin is a path, and git-lfs's lfs-standalone-file adapter takes the command-scope lfs.storage for the
  // remote's too, so the upload itself is not modelled: over https it goes to GitHub's LFS API.)
  const scratchLfs = filesIn(path.join(root, 'scratch')).filter((f) => f.includes(`${path.sep}lfs${path.sep}objects${path.sep}`)).map((f) => path.basename(f));
  for (const s of ['two\n', 'three\n']) assert.ok(scratchLfs.includes(lfsOid(s)), `the scratch LFS folder has ${JSON.stringify(s)}`);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the seventh review of PR #1673, L-1: a checkout\'s core.splitIndex does not have the snapshot write in its git folder', async () => {
  const { root, clone } = setup();
  git(clone, 'config', 'core.splitIndex', 'true');
  git(clone, 'update-index', '--split-index');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(clone, 'new.txt'), 'new\n');
  const dotGit = path.join(clone, '.git');
  // Names only: reading a split index freshens its sharedindex file's mtime (git's own, like loose objects'), content unchanged.
  const shot = () => fs.readdirSync(dotGit).sort();
  const before = shot();
  assert.ok(before.some((n) => n.startsWith('sharedindex.')), 'the fixture has a split index');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] }))).checkouts[0]!;
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  assert.deepEqual(shot(), before);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the seventh review of PR #1673, L-3: a status the fence refuses is the checkout\'s error, not "clean"', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const d = deps(root, {
    targets: [{ dir: clone, label: 'sandbox agent4' }],
    git: async (args, cwd, env) => (args.includes('status') ? { code: 128, out: '', err: 'fatal: refused by FF Factory (w6998): http.cookiefile' } : runGit(args, cwd, env)),
  });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.match(c.error ?? '', /^not read: git status: fatal: refused by FF Factory/);
  assert.equal(c.rescue, undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, PR #1673: a file the index records as clean only because it is racily clean is still in the snapshot', async () => {
  const { root, clone } = setup();
  // Stat compares only mtime and size here, so a same-size rewrite with the old mtime matches the index's entry, and only
  // git's racy-clean rule (a file not older than the index is hashed again) sees it changed.
  git(clone, 'config', 'core.checkStat', 'minimal');
  git(clone, 'config', 'core.trustctime', 'false');
  const file = path.join(clone, 'a.txt');
  // An old file and an index written since, so its entry is truly clean (git smudges one it wrote racily).
  const old = new Date('2001-01-01T00:00:00Z');
  fs.utimesSync(file, old, old);
  git(clone, 'update-index', '--refresh');
  fs.writeFileSync(file, 'two\n');
  fs.utimesSync(file, old, old);
  // As if the index had been written in the same tick as the file: racily clean.
  fs.utimesSync(path.join(clone, '.git', 'index'), old, old);
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] }))).checkouts[0]!;
  assert.equal(c.dirty, 1);
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  assert.equal(git(path.join(root, 'origin.git'), 'show', `${c.rescue!.ref}:a.txt`), 'two');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the eighth review of PR #1673, M-1: with no push, the bundle\'s LFS files go in an archive beside it, and a clone of origin checks them out', { skip: !hasLfs && 'no git-lfs here' }, async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  git(clone, 'lfs', 'install', '--local');
  git(clone, 'lfs', 'track', '*.bin');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'track');
  git(clone, 'push', '-q', 'origin', 'work');
  // One LFS file in an unpushed commit (its object only in the checkout's .git/lfs), one new and uncommitted (its object
  // only where the snapshot's clean filter stores it, the scratch repository).
  fs.writeFileSync(path.join(clone, 'old.bin'), 'committed, not pushed\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'unpushed lfs');
  fs.writeFileSync(path.join(clone, 'new.bin'), 'new and uncommitted\n');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], originPrivate: async () => false });
  const r = await runMoveRescue(d);
  const c = r.checkouts[0]!;
  assert.equal(c.rescue?.pushed, false, JSON.stringify(c));
  assert.ok(c.rescue?.bundle, JSON.stringify(c));
  assert.equal(c.rescue?.lfs?.files, 2, JSON.stringify(c));
  assert.ok(c.rescue?.lfs?.attachment, JSON.stringify(c));
  const tgz = d.published.find((f) => f.endsWith('.lfs.tar.gz'))!;
  const bundle = d.published.find((f) => f.endsWith('.bundle'))!;
  // What the handover tells the new worker to do, done: fetch the bundle, unpack the archive into .git/lfs/objects, check out.
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', origin, fresh);
  git(fresh, 'lfs', 'install', '--local');
  git(fresh, 'fetch', '-q', bundle, `${c.rescue!.ref}:got`);
  const objs = path.join(fresh, '.git', 'lfs', 'objects');
  fs.mkdirSync(objs, { recursive: true });
  const { spawnSync } = await import('node:child_process');
  const t = spawnSync('tar', ['-xzf', path.relative(objs, tgz), '-C', '.'], { encoding: 'utf8', cwd: objs });
  if (!t.error) {
    assert.equal(t.status, 0, t.stderr);
    // The remote is a folder holding none of them, so the content can only come from the archive.
    git(fresh, 'checkout', '-q', 'got');
    assert.equal(fs.readFileSync(path.join(fresh, 'old.bin'), 'utf8'), 'committed, not pushed\n');
    assert.equal(fs.readFileSync(path.join(fresh, 'new.bin'), 'utf8'), 'new and uncommitted\n');
  } else for (const s of ['committed, not pushed\n', 'new and uncommitted\n']) assert.ok(zlib.gunzipSync(fs.readFileSync(tgz)).includes(lfsOid(s)));
  // And the handover says where they are.
  const { rescueText } = await import('../server/moveRescue.ts');
  assert.match(rescueText(r, 'pc'), /its 2 LFS file\(s\) \([^)]*\) are in attachment att_\d{12}, a \.tar\.gz to unpack into \.git\/lfs\/objects/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the eighth review of PR #1673, M-2: another branch\'s unpushed commit and the stashes are rescued and named', async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  git(clone, 'checkout', '-q', '-b', 'side.v1.x');
  fs.writeFileSync(path.join(clone, 'side.txt'), 'side\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'side, never pushed');
  const side = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', 'work');
  // A branch whose tip origin has is not counted.
  git(clone, 'branch', 'pushed-copy', 'work');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'stashed one\n');
  git(clone, 'stash', 'push', '-q');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'stashed two\n');
  git(clone, 'stash', 'push', '-q');
  const stashes = git(clone, 'log', '-g', '--format=%H', 'refs/stash').split('\n');
  assert.equal(git(clone, 'status', '--porcelain'), '');
  // At "warn" they are reported, where before the survey said nothing was unpushed.
  const warn = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], save: false }))).checkouts[0]!;
  assert.deepEqual(warn.others?.map((o) => o.name), ['branch side.v1.x', 'stash@{0}', 'stash@{1}']);
  const { rescueText } = await import('../server/moveRescue.ts');
  assert.match(rescueText({ session: 's', request: 'w1', saved: false, at: '', checkouts: [warn] }, 'pc'), /3 other branch\(es\) or stash\(es\) origin lacks \(branch side\.v1\.x, stash@\{0\}, stash@\{1\}\)/);
  // At "on" each is pushed on a ref of its own beside HEAD's.
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] }))).checkouts[0]!;
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  const extra = c.rescue!.extra!;
  assert.deepEqual(extra.map((e) => e.of), ['branch side.v1.x', 'stash@{0}', 'stash@{1}']);
  assert.deepEqual(extra.map((e) => e.sha), [side, ...stashes]);
  for (const e of extra) assert.equal(git(origin, 'rev-parse', `refs/heads/${e.ref}`), e.sha, e.ref);
  assert.match(extra[0]!.ref, /^rescue\/move\/w9999-abcdef12-branch-side-v1-x-[0-9a-f]{8}$/);
  assert.equal(git(origin, 'show', `${extra[1]!.sha}:a.txt`), 'stashed two');
  // Untouched: the checkout's branches, stashes and work tree.
  assert.equal(git(clone, 'log', '-g', '--format=%H', 'refs/stash'), stashes.join('\n'));
  assert.equal(git(clone, 'rev-parse', 'side.v1.x'), side);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the eighth review of PR #1673, M-2: with no push, the other tips go in the same bundle', async () => {
  const { root, clone } = setup();
  git(clone, 'checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(clone, 'side.txt'), 'side\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'side');
  const side = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', 'work');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], originPrivate: async () => false });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.pushed, false);
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', path.join(root, 'origin.git'), fresh);
  git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.extra![0]!.ref}:got`);
  assert.equal(git(fresh, 'rev-parse', 'got'), side);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the eighth review of PR #1673, L-2: a commit pushed only to another remote is unpushed for origin', async () => {
  const { root, clone } = setup();
  const up = path.join(root, 'upstream.git');
  fs.mkdirSync(up);
  git(up, 'init', '--bare', '-q');
  git(clone, 'remote', 'add', 'upstream', up);
  fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'upstream only');
  git(clone, 'push', '-q', 'upstream', 'work');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], save: false }))).checkouts[0]!;
  assert.equal(c.unpushed, 1, JSON.stringify(c));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the eighth review of PR #1673, M-3 and L-5: a scratch folder that will not go is answered, never thrown, and swept later', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-'));
  const base = path.join(root, RESCUE_SCRATCH);
  const stuck = path.join(base, 'stuck');
  fs.mkdirSync(path.join(stuck, 'inner'), { recursive: true });
  fs.writeFileSync(path.join(stuck, 'inner', 'f'), 'x');
  // A folder whose entries cannot be removed, as a Windows folder a live process runs in.
  fs.chmodSync(path.join(stuck, 'inner'), 0o500);
  const why = removeScratch(stuck);
  assert.match(why ?? '', /EACCES|EPERM/);
  fs.chmodSync(path.join(stuck, 'inner'), 0o700);
  // The sweep takes what is an hour old and not running, and leaves the rest.
  for (const n of ['old', 'running', 'young']) fs.mkdirSync(path.join(base, n));
  const hourAgo = new Date(Date.now() - SCRATCH_SWEEP_AGE_MS - 60_000);
  for (const n of ['old', 'running']) fs.utimesSync(path.join(base, n), hourAgo, hourAgo);
  fs.utimesSync(stuck, hourAgo, hourAgo);
  const s = sweepScratch(base, new Set(['running']));
  assert.deepEqual(s.removed.sort(), ['old', 'stuck']);
  assert.deepEqual(fs.readdirSync(base).sort(), ['running', 'young']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, H-1: an ffu slot rescues only its own HEAD and files, never the shared clone\'s other branches or stash', async () => {
  const { root, origin } = setup();
  const shared = path.join(root, 'repo');
  git(root, 'clone', '--bare', '-q', origin, shared);
  const slot1 = path.join(root, 'slot1', 'ffu');
  const slot2 = path.join(root, 'slot2', 'ffu');
  git(shared, 'worktree', 'add', '-q', '-b', 'wa', slot1, 'work');
  git(shared, 'worktree', 'add', '-q', '-b', 'other-workers-branch', slot2, 'work');
  fs.writeFileSync(path.join(slot2, 'b.txt'), 'worker B\n');
  git(slot2, 'add', '-A');
  git(slot2, 'commit', '-q', '-m', 'worker B, never pushed');
  fs.writeFileSync(path.join(slot2, 'a.txt'), 'B stashed\n');
  git(slot2, 'stash', 'push', '-q');
  fs.writeFileSync(path.join(slot1, 'a.txt'), 'worker A\n');
  const d = deps(root, { targets: [{ dir: slot1, label: 'ffu slot1', slot: 'slot1', commonDir: shared }] });
  const r = await runMoveRescue(d);
  const c = r.checkouts[0]!;
  assert.equal(c.others, undefined, JSON.stringify(c));
  assert.equal(c.rescue?.extra, undefined, JSON.stringify(c));
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  assert.equal(git(origin, 'show', `${c.rescue!.ref}:a.txt`), 'worker A');
  assert.deepEqual(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/rescue').split('\n'), [`refs/heads/${c.rescue!.ref}`]);
  const { rescueText } = await import('../server/moveRescue.ts');
  assert.doesNotMatch(rescueText(r, 'pc'), /other-workers-branch|stash/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, H-1: a rescue/* branch of a checkout of its own is a rescue already, not other work', async () => {
  const { root, clone } = setup();
  git(clone, 'checkout', '-q', '-b', 'rescue/ffu-slot/slot1-1234abcd-0123abcd');
  fs.writeFileSync(path.join(clone, 'r.txt'), 'an earlier rescue\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'w5885 rescue');
  git(clone, 'checkout', '-q', 'work');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], save: false }))).checkouts[0]!;
  assert.equal(c.others, undefined, JSON.stringify(c));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, M-2: a stash alone, HEAD at origin\'s tip, gives a bundle of the stash, not of origin\'s history', async () => {
  const { root, clone } = setup();
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(clone, 'a.txt'), `history ${i}\n`);
    git(clone, 'commit', '-q', '-am', `history ${i}`);
  }
  git(clone, 'push', '-q', 'origin', 'work');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'stashed\n');
  git(clone, 'stash', 'push', '-q');
  const stash = git(clone, 'rev-parse', 'refs/stash');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], originPrivate: async () => false });
  const r = await runMoveRescue(d);
  const c = r.checkouts[0]!;
  assert.equal(c.rescue?.headOnOrigin, true, JSON.stringify(c));
  const bundle = d.published.find((f) => f.endsWith('.bundle'))!;
  // A bundle's header: each "-<sha>" line is a commit it needs and does not hold; one with none holds the whole history.
  const header = fs.readFileSync(bundle).subarray(0, 4096).toString('latin1').split('\n\n')[0]!.split('\n');
  assert.ok(header.some((l) => l.startsWith('-')), header.join('\n'));
  assert.deepEqual(header.filter((l) => /^[0-9a-f]{40}/.test(l)).map((l) => l.split(' ')[1]), [`refs/heads/${c.rescue!.extra![0]!.ref}`]);
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', path.join(root, 'origin.git'), fresh);
  git(fresh, 'fetch', '-q', bundle, `${c.rescue!.extra![0]!.ref}:got`);
  assert.equal(git(fresh, 'rev-parse', 'got'), stash);
  const { rescueText } = await import('../server/moveRescue.ts');
  const text = rescueText(r, 'pc');
  assert.ok(text.includes(`git fetch <file> ${c.rescue!.extra![0]!.ref}`), text);
  assert.ok(!text.includes(` as ${c.rescue!.ref}`), text);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, L-1: two branch names that come out the same at one tip share one ref, and the push lands', async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  git(clone, 'checkout', '-q', '-b', 'side.x');
  fs.writeFileSync(path.join(clone, 'side.txt'), 'side\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'side');
  git(clone, 'branch', 'side-x');
  git(clone, 'checkout', '-q', 'work');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] }))).checkouts[0]!;
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  assert.equal(c.rescue!.extra!.length, 1, JSON.stringify(c));
  assert.equal(c.rescue!.extra![0]!.of, 'branch side-x, branch side.x');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the ninth review of PR #1673, L-2: a bundle kept for being over the limit keeps its LFS archive with it, unpublished', { skip: !hasLfs && 'no git-lfs here' }, async () => {
  const { root, clone } = setup();
  git(clone, 'lfs', 'install', '--local');
  git(clone, 'lfs', 'track', '*.bin');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'track');
  git(clone, 'push', '-q', 'origin', 'work');
  fs.writeFileSync(path.join(clone, 'new.bin'), 'small lfs file\n');
  // Incompressible, so the bundle is far over a limit the LFS archive is under.
  fs.writeFileSync(path.join(clone, 'big.dat'), randomBytes(200_000));
  const keep = path.join(root, 'kept');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], originPrivate: async () => false, maxBytes: 50_000, keep });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.match(c.rescue?.error ?? '', /over the portal's attachment limit, so it is kept/, JSON.stringify(c));
  assert.deepEqual(d.published, [], JSON.stringify(c));
  assert.equal(c.rescue?.lfs?.attachment, undefined, JSON.stringify(c));
  assert.match(c.rescue?.lfs?.error ?? '', /stay with the bundle, so it is kept on this computer only/);
  assert.deepEqual(fs.readdirSync(keep).map((f) => path.extname(f)).sort(), ['.bundle', '.gz']);
  fs.rmSync(root, { recursive: true, force: true });
});
