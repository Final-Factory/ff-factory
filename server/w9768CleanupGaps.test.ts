// w9768: the clean-up gaps m5's low-disk clean-up (w9767) hit. (b) The daemon's removal makes read-only folders writable
// before it deletes, so `tmp/*.ffclean-*` leftovers holding a test's read-only folder go instead of failing EACCES each pass.
// (c) The daemon's ParrelSync clone rule measures the clone's Library as `ff-leftovers folders` does (not the clone's top,
// whose links point into the live sandbox) and lists why it keeps a clone. (a) is in cleanupFolders.test.ts (remove).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './testTmp.ts';
import { runCleanup, type CleanupGuard } from './cleanup.ts';
import { makeTreeWritable, removeTree } from './renameAway.ts';
import { installLeftoverSettings, planInstallLeftovers } from './installLeftovers.ts';

const DAY = 86_400_000;
const posixUser = process.platform !== 'win32' && !(typeof process.getuid === 'function' && process.getuid() === 0);
const skip = posixUser ? false : 'POSIX permissions as a non-root user';

const setMtime = (p: string, ms: number) => fs.lutimesSync(p, new Date(ms), new Date(ms));

/** The shape m5's 47 leftovers had: `<name>.ffclean-<n>/.ff-move-rescue/stuck/inner`, read-only, with a file inside. */
function stuckLeftover(root: string): { leftover: string; inner: string } {
  const leftover = path.join(root, 'tmp', 'ffa-0c2150d0.ffclean-1796280623127');
  const inner = path.join(leftover, '.ff-move-rescue', 'stuck', 'inner');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, 'held.txt'), 'x');
  fs.chmodSync(inner, 0o555);
  fs.chmodSync(path.dirname(inner), 0o555);
  return { leftover, inner };
}

test('w9768 (b): a plain rm of a tree with a read-only folder fails EACCES; removeTree makes it writable and removes it', { skip }, async (t) => {
  const root = tmpDir('w9768-b-', t);
  const { leftover, inner } = stuckLeftover(root);
  t.after(() => void makeTreeWritable(root));
  await assert.rejects(fs.promises.rm(leftover, { recursive: true, force: true }), (e: NodeJS.ErrnoException) => e.code === 'EACCES');
  assert.ok(fs.existsSync(inner));
  await removeTree(leftover);
  assert.equal(fs.existsSync(leftover), false);
});

test('w9768 (b): the daemon pass removes a stuck .ffclean leftover instead of "partly removed (EACCES)"', { skip }, async (t) => {
  const root = tmpDir('w9768-b2-', t);
  const { leftover } = stuckLeftover(root);
  t.after(() => void makeTreeWritable(root));
  const guard: CleanupGuard = { home: path.join(root, 'home'), keep: [], inUse: [] };
  const r = await runCleanup([{ path: leftover, rule: 'leftover', why: 'left over from an interrupted removal' }], guard);
  assert.deepEqual(r.failed, []);
  assert.equal(r.removed.length, 1);
  assert.equal(fs.existsSync(leftover), false);
});

test('w9768 (b): makeTreeWritable never follows a link out of the tree', { skip }, async (t) => {
  const root = tmpDir('w9768-b3-', t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.chmodSync(outside, 0o555);
  t.after(() => fs.existsSync(outside) && fs.chmodSync(outside, 0o755));
  const tree = path.join(root, 'tree');
  fs.mkdirSync(path.join(tree, 'ro'), { recursive: true });
  fs.chmodSync(path.join(tree, 'ro'), 0o500);
  fs.symlinkSync(outside, path.join(tree, 'link'));
  assert.equal(await makeTreeWritable(tree), 1);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o555, 'the link target kept its mode');
  await removeTree(tree);
  assert.equal(fs.existsSync(tree), false);
  assert.ok(fs.existsSync(outside));
});

/** A ParrelSync clone as m5's slot2_clone_0 is: links into the live sandbox at its top, a stale lock, an old Library. */
function cloneWorld(root: string, now: number, libraryAgeDays: number) {
  const sb = path.join(root, 'sandboxes', 'slot2');
  const clone = path.join(root, 'sandboxes', 'slot2_clone_0');
  const lib = path.join(clone, 'Library');
  for (const d of ['Assets', 'Packages', 'ProjectSettings', 'FMODProject']) fs.mkdirSync(path.join(sb, d), { recursive: true });
  fs.mkdirSync(path.join(lib, 'Artifacts', '00'), { recursive: true });
  fs.mkdirSync(path.join(clone, 'Temp'), { recursive: true });
  for (const d of ['Assets', 'Packages', 'ProjectSettings', 'FMODProject']) fs.symlinkSync(path.join(sb, d), path.join(clone, d));
  // A link inside the Library into the sandbox: rm unlinks it on POSIX without following it.
  fs.symlinkSync(path.join(sb, 'Packages'), path.join(lib, 'PackagesLink'));
  fs.writeFileSync(path.join(clone, '.clone'), '');
  fs.writeFileSync(path.join(clone, 'Temp', 'UnityLockfile'), '');
  fs.writeFileSync(path.join(lib, 'Artifacts', '00', 'blob'), 'data');
  const old = now - 22 * DAY;
  const libTime = now - libraryAgeDays * DAY;
  for (const p of [path.join(lib, 'Artifacts', '00', 'blob'), path.join(lib, 'Artifacts', '00'), path.join(lib, 'Artifacts'), path.join(lib, 'PackagesLink'), lib]) setMtime(p, libTime);
  for (const p of [path.join(clone, 'Temp', 'UnityLockfile'), path.join(clone, 'Temp')]) setMtime(p, old);
  // The clone's top and the sandbox it links into were written today (a worker in slot2; Finder's .DS_Store).
  fs.writeFileSync(path.join(clone, '.DS_Store'), '');
  return { sb, clone, lib };
}

const plan = (root: string, sb: string, now: number, procs: { pid: number; cmd: string }[] = []) =>
  planInstallLeftovers({ root, sandboxes: [sb], tempRoots: [], guard: { home: path.join(root, 'home'), keep: [sb], inUse: [] }, procs: procs as never, places: [], now, settings: installLeftoverSettings({ deadLeftoversMode: 'on' }) });

test("w9768 (c): the daemon takes a stale clone's Library though the clone's top and its links were written today", { skip: process.platform === 'win32' ? 'symlinks' : false }, async (t) => {
  const root = tmpDir('w9768-c-', t);
  const now = Date.now();
  const { sb, lib } = cloneWorld(root, now, 22);
  const p = await plan(root, sb, now);
  const it = p.items.find((i) => i.path === lib);
  assert.ok(it, `planned: ${JSON.stringify(p.listed)}`);
  assert.equal(it.rule, 'parrelsync-clone');
});

test('w9768 (c): a clone the daemon keeps is listed with the reason, never skipped silently', { skip: process.platform === 'win32' ? 'symlinks' : false }, async (t) => {
  const root = tmpDir('w9768-c2-', t);
  const now = Date.now();
  const { sb, clone, lib } = cloneWorld(root, now, 2);
  let p = await plan(root, sb, now);
  assert.equal(p.items.some((i) => i.path === lib), false);
  assert.match(p.listed?.find((l) => l.path === lib)?.why ?? '', /kept: its Library was written .* ago, within 7 days \(w9768\)/);

  const stale = cloneWorld(tmpDir('w9768-c3-', t), now, 22);
  p = await plan(path.dirname(path.dirname(stale.sb)), stale.sb, now, [{ pid: 4242, cmd: `/Applications/Unity/Unity.app/Contents/MacOS/Unity -projectPath ${stale.clone}` }]);
  assert.equal(p.items.some((i) => i.path === stale.lib), false);
  assert.match(p.listed?.find((l) => l.path === stale.lib)?.why ?? '', /kept: .*pid 4242/);
  assert.ok(fs.existsSync(clone));
});
