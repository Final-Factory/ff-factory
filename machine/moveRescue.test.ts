import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitSpawnSync } from '../server/safeGit.ts';
import { clonesIn, packTar, runMoveRescue, tempFiles, RESCUE_SCRATCH, type MoveRescueDeps } from './moveRescue.ts';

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
  const t = spawnSync('tar', ['-xzf', tgz, '-C', out], { encoding: 'utf8' });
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
  const t = spawnSync('tar', ['-tzf', out], { encoding: 'utf8' });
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
