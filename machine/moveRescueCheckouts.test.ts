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


// w7156: the move rescue tests are in three files, so none sets its Windows CI shard's time alone (the one file took 180 s
// there): machine/moveRescue.test.ts, machine/moveRescueRemotes.test.ts (the third to fifth reviews' remotes and links) and machine/moveRescueCheckouts.test.ts (the sixth review on: checkouts, LFS, other tips).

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
