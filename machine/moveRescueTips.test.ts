// w6998's move rescue tests (machine/moveRescue.ts), part: the seventh review on: LFS, other branches and stashes, bundles, the scratch sweep. Split in three by w7160 so each file stays well under
// the Windows job's per-file cap; their shared helpers are in moveRescueTestKit.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gitSpawnSync } from '../server/safeGit.ts';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { lfsArchive, notePlacement, placedAt, PLACEMENT_KEEP_MS, PLACEMENTS_FILE, sandboxTarget, removeScratch, runMoveRescue, SCRATCH_SWEEP_AGE_MS, sweepScratch, RESCUE_SCRATCH } from './moveRescue.ts';
import { git, runGit, setup, deps, hasLfs, lfsOid, filesIn, ID } from './moveRescueTestKit.ts';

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

/** git with both dates set (seconds since the epoch), so a reflog entry or a stash is as old as the test says. */
function gitAt(cwd: string, at: number, ...args: string[]): string {
  const date = `@${at} +0000`;
  const r = gitSpawnSync([...ID, ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

test('w7160 (the tenth review of PR #1673, Low 1): a game sandbox saves only the branches and stashes made since this worker was placed', async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  const earlier = Math.floor(Date.now() / 1000) - 7200;
  const now = earlier + 3600;
  // An earlier worker's: a branch with a commit origin lacks, and a stash, an hour before the switch.
  gitAt(clone, earlier, 'switch', '-q', '-c', 'theirs');
  fs.writeFileSync(path.join(clone, 'theirs.txt'), 'theirs\n');
  gitAt(clone, earlier, 'add', '-A');
  gitAt(clone, earlier, 'commit', '-q', '-m', 'an earlier worker, never pushed');
  gitAt(clone, earlier, 'switch', '-q', 'work');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'their stash\n');
  gitAt(clone, earlier, 'stash', 'push', '-q');
  // This worker's: switched onto its branch (as switch_branch does), then a side branch and a stash of its own.
  gitAt(clone, now, 'switch', '-q', '-c', 'feat');
  gitAt(clone, now, 'switch', '-q', '-c', 'mine');
  fs.writeFileSync(path.join(clone, 'mine.txt'), 'mine\n');
  gitAt(clone, now, 'add', '-A');
  gitAt(clone, now, 'commit', '-q', '-m', 'this worker, never pushed');
  gitAt(clone, now + 5, 'switch', '-q', 'feat');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'my stash\n');
  gitAt(clone, now + 5, 'stash', 'push', '-q');
  const target = { dir: clone, label: 'sandbox slot1', placedAt: now };
  const c = (await runMoveRescue(deps(root, { targets: [target] }))).checkouts[0]!;
  assert.deepEqual(c.others?.map((o) => o.name), ['branch mine', 'stash@{0}'], JSON.stringify(c));
  assert.equal(c.othersEarlier, 2, JSON.stringify(c));
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  const onOrigin = git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/rescue');
  assert.match(onOrigin, /-branch-mine-/);
  assert.doesNotMatch(onOrigin, /theirs|stash1/);
  const { rescueText } = await import('../server/moveRescue.ts');
  assert.match(rescueText({ session: 's', request: 'w1', saved: true, at: '', checkouts: [c] }, 'pc'), /2 branch\(es\) or stash\(es\) origin lacks there are from before this worker was placed there/);
  // A light folder or a temp clone (no placedAt) is its worker's alone: all four count.
  const all = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'light folder agent4' }], save: false }))).checkouts[0]!;
  assert.deepEqual(all.others?.map((o) => o.name), ['branch mine', 'branch theirs', 'stash@{0}', 'stash@{1}']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w7160 (the w7163 review, P2): a worker\'s own stash from before its second switch_branch is saved, a placement seen late still keeps its work, and a branch with no reflog counts', async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  const earlier = Math.floor(Date.now() / 1000) - 7200;
  const now = earlier + 3600;
  // An earlier worker's stash, an hour before this worker was placed.
  fs.writeFileSync(path.join(clone, 'a.txt'), 'their stash\n');
  gitAt(clone, earlier, 'stash', 'push', '-q');
  // An earlier worker's branch whose reflog is gone: nothing says when it moved, so it counts.
  gitAt(clone, earlier, 'branch', 'noreflog');
  gitAt(clone, earlier, 'switch', '-q', 'noreflog');
  fs.writeFileSync(path.join(clone, 'n.txt'), 'n\n');
  gitAt(clone, earlier, 'add', '-A');
  gitAt(clone, earlier, 'commit', '-q', '-m', 'no reflog');
  gitAt(clone, earlier, 'switch', '-q', 'work');
  fs.rmSync(path.join(clone, '.git', 'logs', 'refs', 'heads', 'noreflog'));
  // This worker: placed on feat at `now`; it stashes its edits at now+20, then switch_branch onto feat2 at now+30.
  gitAt(clone, now, 'switch', '-q', '-c', 'feat');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'my stash\n');
  gitAt(clone, now + 20, 'stash', 'push', '-q');
  gitAt(clone, now + 30, 'switch', '-q', '-c', 'feat2');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'my second stash\n');
  gitAt(clone, now + 35, 'stash', 'push', '-q');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot1', placedAt: now }], save: false }))).checkouts[0]!;
  assert.equal(c.branch, 'feat2');
  assert.deepEqual(c.others?.map((o) => o.name), ['branch noreflog', 'stash@{0}', 'stash@{1}'], JSON.stringify(c));
  assert.equal(c.othersEarlier, 1, JSON.stringify(c));
  // A record the daemon first made late (at now+40: a session live across the deploy that brings the record): only what
  // moved after it counts; the worker's stashes before it are named as earlier, never deleted (docs/machines.md).
  const late = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot1', placedAt: now + 40 }], save: false }))).checkouts[0]!;
  assert.deepEqual(late.others?.map((o) => o.name), ['branch noreflog'], JSON.stringify(late));
  assert.equal(late.othersEarlier, 3, JSON.stringify(late));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w7160 (the w7163 review, P2): the daemon keeps when a session was first placed in its sandbox, and a new sandbox starts again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placements-'));
  const t0 = Date.UTC(2026, 10, 29, 12);
  assert.equal(placedAt(dir, 's1', 'slot1'), undefined);
  assert.equal(notePlacement(dir, 's1', 'slot1', t0), true);
  assert.equal(notePlacement(dir, 's1', 'slot1', t0 + 60_000), false);
  assert.equal(placedAt(dir, 's1', 'slot1'), t0 / 1000);
  assert.equal(placedAt(dir, 's1', 'slot2'), undefined);
  assert.equal(notePlacement(dir, 's1', 'slot2', t0 + 120_000), true);
  assert.equal(placedAt(dir, 's1', 'slot2'), t0 / 1000 + 120);
  assert.equal(notePlacement(dir, 's2', undefined, t0), false);
  // A record past PLACEMENT_KEEP_MS goes at the next write; a broken file reads as no record.
  notePlacement(dir, 's3', 'slot3', t0 + PLACEMENT_KEEP_MS + 200_000);
  assert.equal(placedAt(dir, 's1', 'slot2'), undefined);
  assert.equal(placedAt(dir, 's3', 'slot3'), Math.floor((t0 + PLACEMENT_KEEP_MS + 200_000) / 1000));
  fs.writeFileSync(path.join(dir, PLACEMENTS_FILE), '{not json');
  assert.equal(placedAt(dir, 's3', 'slot3'), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w7160 (the w7165 review, P2 and P3): a resume in another sandbox and back keeps the first placement, the first form of the file still reads, and a write that fails leaves no temp file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placements-'));
  const t0 = Date.UTC(2026, 10, 29, 12);
  assert.equal(notePlacement(dir, 's1', 'A', t0), true);
  assert.equal(notePlacement(dir, 's1', 'B', t0 + 600_000), true);
  assert.equal(notePlacement(dir, 's1', 'A', t0 + 1_200_000), false);
  assert.equal(placedAt(dir, 's1', 'A'), t0 / 1000);
  assert.equal(placedAt(dir, 's1', 'B'), t0 / 1000 + 600);
  // The first form of the file (one { sandbox, at } per session) reads as that one sandbox.
  fs.writeFileSync(path.join(dir, PLACEMENTS_FILE), JSON.stringify({ old: { sandbox: 'C', at: t0 / 1000 } }));
  assert.equal(placedAt(dir, 'old', 'C'), t0 / 1000);
  assert.equal(notePlacement(dir, 'old', 'C', t0 + 60_000), false);
  // A rename that cannot land (the file's place is a folder here; on Windows, a file another process holds open).
  const held = fs.mkdtempSync(path.join(os.tmpdir(), 'placements-held-'));
  fs.mkdirSync(path.join(held, PLACEMENTS_FILE, 'x'), { recursive: true });
  assert.equal(notePlacement(held, 's1', 'A', t0), false);
  assert.deepEqual(fs.readdirSync(held), [PLACEMENTS_FILE]);
  // The next turn's write keeps the first time, not its own (the w7172 review, P3).
  fs.rmSync(path.join(held, PLACEMENTS_FILE), { recursive: true });
  assert.equal(notePlacement(held, 's1', 'A', t0 + 3_600_000), true);
  assert.equal(placedAt(held, 's1', 'A'), t0 / 1000);
  fs.rmSync(held, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w7160 (the w7165 review, P3): an earlier worker\'s switch onto the same branch, which HEAD left before this worker was placed, nor does one HEAD never left (w7172)', async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  const now = Math.floor(Date.now() / 1000) - 600;
  const then = now - 30 * 86400;
  // An earlier worker, 30 days ago: onto shared, a stash, then back to work.
  gitAt(clone, then, 'switch', '-q', '-c', 'shared');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'their stash\n');
  gitAt(clone, then + 3600, 'stash', 'push', '-q');
  gitAt(clone, then + 7200, 'switch', '-q', 'work');
  // This worker: placed at now, switch_branch onto shared at now+10, a stash at now+20.
  gitAt(clone, now + 10, 'switch', '-q', 'shared');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'my stash\n');
  gitAt(clone, now + 20, 'stash', 'push', '-q');
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot1', placedAt: now }], save: false }))).checkouts[0]!;
  assert.equal(c.branch, 'shared');
  assert.deepEqual(c.others?.map((o) => o.name), ['stash@{0}'], JSON.stringify(c));
  assert.equal(c.othersEarlier, 1, JSON.stringify(c));
  fs.rmSync(root, { recursive: true, force: true });
  // The w7172 review, P2: an earlier worker switched onto feat 20 days ago, stashed, and left HEAD on feat; this worker is
  // placed on feat without a switch. Its stash is that worker's, not this one's.
  const two = setup();
  git(two.clone, 'remote', 'set-url', 'origin', pathToFileURL(two.origin).href);
  gitAt(two.clone, now - 20 * 86400, 'switch', '-q', '-c', 'feat');
  fs.writeFileSync(path.join(two.clone, 'a.txt'), 'their stash on feat\n');
  gitAt(two.clone, now - 20 * 86400 + 3600, 'stash', 'push', '-q');
  const l = (await runMoveRescue(deps(two.root, { targets: [{ dir: two.clone, label: 'sandbox slot1', placedAt: now }], save: false }))).checkouts[0]!;
  assert.equal(l.branch, 'feat');
  assert.equal(l.others, undefined, JSON.stringify(l));
  assert.equal(l.othersEarlier, 1, JSON.stringify(l));
  fs.rmSync(two.root, { recursive: true, force: true });
});

test('w7160 (the tenth review of PR #1673, Low 3): a failed read of the other branches still saves HEAD\'s own work, and says what was not read', async () => {
  const { root, origin, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'dirty\n');
  const broken: typeof runGit = async (args, cwd, env) => (args.includes('for-each-ref') ? { code: 1, out: '', err: 'fatal: planted failure' } : runGit(args, cwd, env));
  const c = (await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'light folder agent4' }], git: broken }))).checkouts[0]!;
  assert.equal(c.error, undefined, JSON.stringify(c));
  assert.match(c.othersError ?? '', /for-each-ref: fatal: planted failure/);
  assert.equal(c.rescue?.pushed, true, JSON.stringify(c));
  assert.equal(git(origin, 'show', `${c.rescue!.sha}:a.txt`), 'dirty');
  const { rescueText, rescueFoundWork } = await import('../server/moveRescue.ts');
  const r = { session: 's', request: 'w1', saved: true, at: '', checkouts: [c] };
  assert.match(rescueText(r, 'pc'), /saved and pushed as branch .*; its other branches and stashes could not be read \(not read: git for-each-ref/);
  // Nothing else to say: the unread branches alone still make a line, and count as found work.
  const alone = { ...r, checkouts: [{ label: 'light folder agent4', dirty: 0, unpushed: 0, othersError: 'not read: git rev-list --branches: exit 1' }] };
  assert.ok(rescueFoundWork(alone));
  assert.match(rescueText(alone, 'pc'), /pc light folder agent4 had nothing of its own to save; its other branches and stashes could not be read/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w7160 (the tenth review of PR #1673, Low 2): the bundle is published before its LFS archive, and a failed bundle publish keeps the archive with it', { skip: !hasLfs && 'no git-lfs here' }, async () => {
  const { root, clone } = setup();
  git(clone, 'lfs', 'install', '--local');
  git(clone, 'lfs', 'track', '*.bin');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'track');
  git(clone, 'push', '-q', 'origin', 'work');
  fs.writeFileSync(path.join(clone, 'new.bin'), 'small lfs file\n');
  // Published: the bundle first, then its archive.
  const ok = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], originPrivate: async () => false });
  const c = (await runMoveRescue(ok)).checkouts[0]!;
  assert.ok(c.rescue?.bundle && c.rescue.lfs?.attachment, JSON.stringify(c));
  assert.deepEqual(ok.published.map((f) => path.basename(f).replace(/^.*?(\.bundle|\.lfs\.tar\.gz)$/, '$1')), ['.bundle', '.lfs.tar.gz']);
  // The bundle's publish fails: the archive is not published either, and both are kept here.
  const keep = path.join(root, 'kept');
  const tried: string[] = [];
  const failing = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], originPrivate: async () => false, keep, scratch: path.join(root, 'scratch2') });
  failing.publish = async (file) => {
    tried.push(path.basename(file));
    throw new Error('the portal said no');
  };
  const f = (await runMoveRescue(failing)).checkouts[0]!;
  assert.match(f.rescue?.error ?? '', /publishing its bundle failed: the portal said no/, JSON.stringify(f));
  assert.ok(!tried.some((t) => t.endsWith('.lfs.tar.gz')), tried.join(', '));
  assert.equal(f.rescue?.lfs?.attachment, undefined);
  assert.match(f.rescue?.lfs?.error ?? '', /stay with the bundle/);
  assert.deepEqual(fs.readdirSync(keep).map((x) => path.extname(x)).sort(), ['.bundle', '.gz']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w7160 (the tenth review\'s Info): a partial pack\'s note is kept beside the keep note, not overwritten', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w7160-'));
  const objects = path.join(root, 'objects');
  const a = lfsOid('one');
  const b = lfsOid('two');
  fs.mkdirSync(path.join(objects, a.slice(0, 2), a.slice(2, 4)), { recursive: true });
  fs.mkdirSync(path.join(objects, b.slice(0, 2), b.slice(2, 4)), { recursive: true });
  fs.writeFileSync(path.join(objects, a.slice(0, 2), a.slice(2, 4), a), 'one');
  fs.writeFileSync(path.join(objects, b.slice(0, 2), b.slice(2, 4), b), 'two');
  // A second hard link: the walk will not pack it (the fourth review, L-A), so the archive is partial.
  fs.linkSync(path.join(objects, b.slice(0, 2), b.slice(2, 4), b), path.join(root, 'second-link'));
  fs.mkdirSync(path.join(root, 'scratch'));
  const d = deps(root, { keep: path.join(root, 'kept') });
  const r = await lfsArchive(d, objects, path.join(root, 'scratch', 'x.lfs.tar.gz'), true);
  assert.match(r?.error ?? '', /only 1 of its LFS objects could be packed; its LFS objects stay with the bundle/, JSON.stringify(r));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w7160 (the tenth review of PR #1673, Low 1): only a game sandbox\'s own checkout counts branches since its switch; a light folder and a clone inside are their worker\'s', () => {
  const sb = { id: 'slot1', path: path.join('w', 'slot1'), kind: 'slot' };
  assert.deepEqual(sandboxTarget(sb, sb.path, 1000), { dir: sb.path, label: 'sandbox slot1', placedAt: 1000 });
  assert.equal(sandboxTarget(sb, sb.path).placedAt, undefined);
  assert.equal(sandboxTarget(sb, path.join(sb.path, 'tools', 'x'), 1000).placedAt, undefined);
  assert.equal(sandboxTarget(sb, path.join(sb.path, 'tools', 'x')).label, 'slot1/tools/x');
  assert.equal(sandboxTarget({ ...sb, kind: 'light' }, sb.path, 1000).placedAt, undefined);
});
