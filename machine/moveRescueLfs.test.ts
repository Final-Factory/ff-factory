// w6998's move rescue tests (machine/moveRescue.ts), part: the LFS archive and the push of LFS objects. Split out of
// moveRescueTips.test.ts by w9941 (that file ran 186 s on a Windows shard against the job's 180 s per-file cap), as w7160
// split moveRescue.test.ts in three; their shared helpers and fixtures are in moveRescueTestKit.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { lfsArchive, runMoveRescue } from './moveRescue.ts';
import { git, runGit, setup, setupLfs, deps, hasLfs, lfsOid, filesIn } from './moveRescueTestKit.ts';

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

test('w6998, the eighth review of PR #1673, M-1: with no push, the bundle\'s LFS files go in an archive beside it, and a clone of origin checks them out', { skip: !hasLfs && 'no git-lfs here' }, async () => {
  // setupLfs() pushed its tracking commit over origin's path; it carries no LFS object, so it lands as over a file URL.
  const { root, origin, clone } = setupLfs();
  git(clone, 'remote', 'set-url', 'origin', pathToFileURL(origin).href);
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

test('w6998, the ninth review of PR #1673, L-2: a bundle kept for being over the limit keeps its LFS archive with it, unpublished', { skip: !hasLfs && 'no git-lfs here' }, async () => {
  const { root, clone } = setupLfs();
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

test('w7160 (the tenth review of PR #1673, Low 2): the bundle is published before its LFS archive, and a failed bundle publish keeps the archive with it', { skip: !hasLfs && 'no git-lfs here' }, async () => {
  const { root, clone } = setupLfs();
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
