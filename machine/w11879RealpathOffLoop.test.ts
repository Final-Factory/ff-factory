/**
 * w11879: Keep workerCopy.ts plainDirAt/real (called from slotCaches.ts make) and fsLink.ts isLink
 * (called from installLeftovers.ts ffuSlotTargets / isStraySlotCargoTarget / isGoneSlotTarget) off the
 * daemon main event loop while preserving fail-closed symlink/junction rejection under fenceGuard.
 */
import { syncLooks } from './syncLooksTestKit.ts'; // first: captures fs lookups before fenceGuard wraps them
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import { guardFiles } from '../server/fenceGuard.ts';
import { isLinkAsync } from '../server/fsLink.ts';
import {
  INSTALL_LEFTOVER_DEFAULTS,
  isGoneSlotTargetAsync,
  isParrelSyncCloneAsync,
  isStraySlotCargoTargetAsync,
  planInstallLeftovers,
} from '../server/installLeftovers.ts';
import { tmpDir } from '../server/testTmp.ts';
import { SlotCaches } from './slotCaches.ts';
import { isLinkAtAsync, linkInAsync, plainDirAtAsync, realAsync, workerCopier } from './workerCopy.ts';

const CARGO_TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';

const linkDir = (target: string, at: string) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

function put(file: string, text = 'x'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function makeRoot(t: TestContext): string {
  const root = path.join(fs.realpathSync.native(tmpDir('w11879-', t)), 'root');
  for (const d of ['daemon', 'secrets', 'tools', 'sandboxes/slot1', 'tmp/run', 'cache', 'ffu-sandboxes']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  return root;
}

function enableGuard(t: TestContext): void {
  const undo = guardFiles();
  t.after(async () => {
    undo();
    await stopLanesForTests();
  });
}

const syncRealpaths = (seen: string[]) => seen.filter((s) => s.startsWith('realpathSync'));

test('w11879: workerCopy async helpers keep lstat, readdir and realpath off the main event loop and reject links/junctions', async (t) => {
  const root = makeRoot(t);
  const plain = path.join(root, 'cache', 'uv');
  const outside = path.join(root, 'outside');
  const linked = path.join(root, 'cache', 'linked-uv');
  const nested = path.join(outside, 'sub');
  put(path.join(plain, 'f'), 'ok');
  put(path.join(nested, 'f'), 'secret');
  linkDir(outside, linked);
  put(path.join(root, 'cache', 'plainfile'), 'file');
  const withInnerLink = path.join(root, 'cache', 'with-link');
  put(path.join(withInnerLink, 'f'), 'ok');
  linkDir(outside, path.join(withInnerLink, 'out'));

  enableGuard(t);
  const seen = syncLooks(t);

  assert.equal(await plainDirAtAsync(plain, path.join(root, 'cache'), 'uv'), true);
  assert.equal(await plainDirAtAsync(linked, path.join(root, 'cache'), 'linked-uv'), false);
  assert.equal(await plainDirAtAsync(path.join(linked, 'sub'), path.join(root, 'cache'), path.join('linked-uv', 'sub')), false);
  assert.equal(await plainDirAtAsync(path.join(root, 'cache', 'plainfile'), path.join(root, 'cache'), 'plainfile'), false);
  assert.equal(await plainDirAtAsync(path.join(root, 'cache', 'missing'), path.join(root, 'cache'), 'missing'), false);
  assert.equal(await isLinkAtAsync(linked), true);
  assert.equal(await isLinkAtAsync(plain), false);
  assert.equal(await linkInAsync(plain), undefined);
  assert.equal(await linkInAsync(linked), '.');
  assert.equal((await realAsync(linked)).toLowerCase(), outside.toLowerCase());

  // workerCopier itself uses realAsync/linkInAsync without synchronous realpath/lstat/readdir
  const copy = workerCopier({
    platform: 'linux',
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    removeTree: async () => {},
  });
  await copy(plain, path.join(root, 'cache', 'dst'), { links: 'refuse' });
  await assert.rejects(copy(withInnerLink, path.join(root, 'cache', 'dst2'), { links: 'refuse' }), /holds a link or junction/);

  assert.deepEqual(seen, [], `expected zero sync fs lookups on main event loop, saw: ${seen.join(', ')}`);
});

test('w11879: SlotCaches.make runs plainDirAt/real off the main event loop and refuses symlink/junction seeds', async (t) => {
  const root = makeRoot(t);
  const seedUv = path.join(root, 'cache', 'uv');
  const outside = path.join(root, 'outside-seed');
  const linkedNpm = path.join(root, 'cache', 'npm');
  put(path.join(seedUv, 'archive-v0', 'pkg1', 'done'), 'ok');
  put(path.join(outside, 'pkg'), 'evil');
  linkDir(outside, linkedNpm);

  const logs: string[] = [];
  const sc = new SlotCaches({
    root,
    setting: 'warn',
    sandboxes: () => [{ id: 'slot1', idle: true }],
    copy: async (src, dst) => {
      await fs.promises.cp(src, dst, { recursive: true });
    },
    removeTree: async (p) => {
      await fs.promises.rm(p, { recursive: true, force: true });
    },
    log: (line) => void logs.push(line),
  });

  enableGuard(t);
  const seen = syncLooks(t);
  const line = await sc.make('slot1', false);

  assert.equal(syncRealpaths(seen).length, 0, `expected zero sync realpath calls in SlotCaches.make, saw: ${syncRealpaths(seen).join(', ')}`);
  assert.match(line, /made from the shared seed/, line);
  assert.match(line, /npm \(.*is a link or junction, or lies below one; not cloned from \(w6374\)\)/, line);
  assert.equal(fs.existsSync(path.join(root, 'cache', 'slots', 'slot1', 'uv', 'archive-v0', 'pkg1', 'done')), true);
  assert.equal(fs.existsSync(path.join(root, 'cache', 'slots', 'slot1', 'npm')), false);
});

test('w11879: installLeftovers ffuSlotTargets / isStraySlotCargoTargetAsync / isGoneSlotTargetAsync stay off the main event loop and reject links/junctions', async (t) => {
  const root = makeRoot(t);
  const slot = path.join(root, 'ffu-sandboxes', 'slot1');
  const strayReal = path.join(slot, 'target-mine');
  const goneReal = path.join(slot, 'target.gone-1000');
  const outsideTarget = path.join(root, 'outside-cargo');
  const strayLink = path.join(slot, 'target-evil');
  const goneLink = path.join(slot, 'target.gone-2000');
  const parrelOutside = path.join(root, 'outside-clone');
  const parrelLink = path.join(root, 'sandboxes', 'slot1_clone_0');

  put(path.join(strayReal, 'CACHEDIR.TAG'), CARGO_TAG);
  put(path.join(strayReal, 'debug', 'a.rlib'), 'bin');
  put(path.join(goneReal, 'debug', 'b.rlib'), 'bin');
  put(path.join(outsideTarget, 'CACHEDIR.TAG'), CARGO_TAG);
  put(path.join(outsideTarget, 'debug', 'precious.rlib'), 'keep');
  put(path.join(parrelOutside, '.clone'), 'x');
  linkDir(outsideTarget, strayLink);
  linkDir(outsideTarget, goneLink);
  linkDir(parrelOutside, parrelLink);

  // Make timestamps old enough to be eligible for cleanup (files first, then dirs)
  const oldMs = Date.now() - 48 * 3600_000;
  const oldDate = new Date(oldMs);
  for (const p of [
    path.join(strayReal, 'debug', 'a.rlib'),
    path.join(strayReal, 'CACHEDIR.TAG'),
    path.join(strayReal, 'debug'),
    strayReal,
    path.join(goneReal, 'debug', 'b.rlib'),
    path.join(goneReal, 'debug'),
    goneReal,
  ]) {
    fs.utimesSync(p, oldDate, oldDate);
  }

  enableGuard(t);
  const seen = syncLooks(t);

  // Direct async helper checks: zero sync fs lookups, fail-closed on links/junctions
  assert.equal(await isLinkAsync(strayLink), true);
  assert.equal(await isLinkAsync(strayReal), false);
  assert.equal(await isStraySlotCargoTargetAsync(strayReal), true);
  assert.equal(await isStraySlotCargoTargetAsync(strayLink), false);
  assert.equal(await isGoneSlotTargetAsync(goneReal), true);
  assert.equal(await isGoneSlotTargetAsync(goneLink), false);
  assert.equal(await isParrelSyncCloneAsync(parrelLink), false);
  assert.deepEqual(seen, [], `expected zero sync fs lookups in async helpers, saw: ${seen.join(', ')}`);

  // End-to-end planInstallLeftovers through ffuSlotTargets
  const plan = await planInstallLeftovers({
    root,
    sandboxes: [path.join(root, 'sandboxes', 'slot1')],
    tempRoots: [],
    guard: { keep: [], inUse: [], home: root },
    procs: [],
    places: async () => [],
    now: Date.now(),
    settings: { ...INSTALL_LEFTOVER_DEFAULTS, deadLeftoversMode: 'on' },
  });

  const ffuSyncRealpaths = syncRealpaths(seen).filter((s) => s.includes('ffu-sandboxes') || s.includes('slot1_clone_0'));
  assert.equal(ffuSyncRealpaths.length, 0, `expected zero sync realpath calls on ffu-sandboxes/ParrelSync in planInstallLeftovers, saw: ${ffuSyncRealpaths.join(', ')}`);
  const planned = new Set(plan.items.map((i) => i.path));
  assert.equal(planned.has(strayReal), true, 'real stray cargo target is planned for cleanup');
  assert.equal(planned.has(goneReal), true, 'real target.gone-* is planned for cleanup');
  assert.equal(planned.has(strayLink), false, 'symlink/junction stray target is never planned');
  assert.equal(planned.has(goneLink), false, 'symlink/junction target.gone-* is never planned');
});
