import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FFU_CACHE_SHARE_VAR, FFU_SHARED_MIN_GB, compileCacheLines, ffuSharedCargoHome, ffuSharedSccacheDir, slotCacheEnv, type CompileCacheLinesInput } from '../machine/compileCache.ts';
import { GONE_TARGET_PREFIX, cargoHomeFor, dropTargets, dropTargetsSync, ffuSlotRpcHandler, goneTargets, setTargetAside, sharedCacheEnv, slotDir } from '../machine/ffuSlots.ts';
import { WORKER_CACHE_CHILDREN } from '../machine/sharedLockPaths.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w8814: ffu slots that share their compile caches (daemon.json's ffuCacheShare, docs/ffu-sandboxes.md "Shared caches"): one
 * cargo home and one sccache store for every slot of the machine, no SCCACHE_BASEDIRS and no remapped cargo home, so a
 * crate's key holds every path it was compiled with, and a released slot's target set aside and deleted.
 */
const ENV = { sccache: '/w/tools/sccache-0.20.1/sccache', dir: '/w/cache/ffu-shared/sccache', gb: 10, ports: { '3': 4703 }, url: 'http://10.0.0.1:8791' };

function lines(env: CompileCacheLinesInput['env']) {
  const said: string[] = [];
  const probed: string[] = [];
  const started: Record<string, string>[] = [];
  const out = compileCacheLines({
    sock: '/w/s',
    slot: 'slot3',
    checkout: '/w/ffu-sandboxes/slot3/ffu',
    cargoHome: '/w/cache/ffu-shared/cargo',
    platform: 'win32',
    arch: 'x64',
    env,
    probe: (u) => (probed.push(u), true),
    dirOk: () => true,
    dirWritable: () => true,
    sccacheOk: () => true,
    start: (_exe, e) => (started.push(e), true),
    say: (s) => void said.push(s),
    tmp: tmpDir('w8814-lines-'),
  });
  return { out, said, probed, started };
}

test('the mode comes from the environment the daemon gives an agent, and only "on" turns it on', () => {
  assert.equal(slotCacheEnv({ [FFU_CACHE_SHARE_VAR]: 'on' }).share, true);
  for (const v of ['off', 'cargo', '1', 'true', '']) assert.equal(slotCacheEnv({ [FFU_CACHE_SHARE_VAR]: v }).share, undefined, v);
  assert.equal(slotCacheEnv({}).share, undefined);
});

test('shared: take exports no SCCACHE_BASEDIRS and no remapped cargo home, and unsets what an earlier take of the shell left', () => {
  const { out, started, probed } = lines({ ...ENV, share: true });
  assert.ok(!out.some((l) => /export SCCACHE_BASEDIRS/.test(l)), out.join('\n'));
  assert.ok(!out.some((l) => /remap-path-prefix/.test(l)), out.join('\n'));
  assert.match(out[0]!, /^unset .*\bSCCACHE_BASEDIRS\b/);
  assert.match(out[0]!, /\bCARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS\b/);
  assert.ok(out.includes("export SCCACHE_DIR='/w/cache/ffu-shared/sccache'"));
  // the server is started with the same: a key then holds the slot's own paths for its own crates, and the one shared
  // cargo home's for the registry crates, which is the same path in every slot
  assert.equal(started.length, 1);
  assert.equal(started[0]!.SCCACHE_BASEDIRS, undefined);
  assert.equal(started[0]!.SCCACHE_DIR, '/w/cache/ffu-shared/sccache');
  // the cross-machine server is not used: nothing is probed and no read timeout for it is set
  assert.deepEqual(probed, []);
  assert.ok(!out.some((l) => /SCCACHE_CACHE_READ_TIMEOUT_SECS|SCCACHE_SKIP_CACHE_CHECK/.test(l)), out.join('\n'));
});

test('shared: the one store is capped at 40 GiB at least, or at more where the machine sets more', () => {
  assert.ok(lines({ ...ENV, share: true }).out.includes(`export SCCACHE_CACHE_SIZE=${FFU_SHARED_MIN_GB}G`));
  assert.ok(lines({ ...ENV, gb: 64, share: true }).out.includes('export SCCACHE_CACHE_SIZE=64G'));
  assert.ok(lines(ENV).out.includes('export SCCACHE_CACHE_SIZE=10G'), 'a machine without the mode keeps its own');
});

test('not shared: take is as before (the base dirs and the remap stay)', () => {
  const { out, started } = lines(ENV);
  assert.ok(out.some((l) => /^export SCCACHE_BASEDIRS='\/w\/ffu-sandboxes\/slot3\/ffu;\/w\/cache\/ffu-shared\/cargo'$/.test(l)), out.join('\n'));
  assert.ok(out.some((l) => /remap-path-prefix/.test(l)));
  assert.ok(!out.some((l) => /^unset /.test(l)));
  assert.ok(started[0]!.SCCACHE_BASEDIRS);
});

test('shared: the store and the cargo home are one folder each under cache/ffu-shared, which workers may write', () => {
  const root = path.join('/w');
  assert.equal(ffuSharedCargoHome(root).replace(/\\/g, '/'), '/w/cache/ffu-shared/cargo');
  assert.equal(ffuSharedSccacheDir(root).replace(/\\/g, '/'), '/w/cache/ffu-shared/sccache');
  assert.ok(WORKER_CACHE_CHILDREN.includes('ffu-shared'));
  const made: string[] = [];
  const env = sharedCacheEnv(root, { ...ENV, dir: '/w/cache/sccache', share: true }, (d) => void made.push(d));
  assert.equal(env.dir, ffuSharedSccacheDir(root), "not cache/sccache: the CI runners' servers write that one with base dirs");
  assert.deepEqual(made, [ffuSharedSccacheDir(root)]);
  const plain = { ...ENV, dir: '/w/cache/sccache' };
  assert.equal(sharedCacheEnv(root, plain, () => assert.fail('no folder is made')), plain);
  assert.equal(sharedCacheEnv(root, { ...ENV, share: true }, () => { throw new Error('EACCES'); }).dir, ffuSharedSccacheDir(root), 'a folder that cannot be made is named by take, not here');
});

test('a released slot: its target is set aside in one rename, then deleted, and the next holder starts with none', async () => {
  const root = tmpDir('w8814-root-');
  const target = path.join(slotDir(root, 'slot2'), 'target');
  fs.mkdirSync(path.join(target, 'debug', 'deps'), { recursive: true });
  fs.writeFileSync(path.join(target, 'debug', 'deps', 'a.rlib'), 'x');
  assert.equal(setTargetAside(root, 'slot2', 1234), true);
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(goneTargets(root, ['slot2', 'slot9']), [path.join(slotDir(root, 'slot2'), `${GONE_TARGET_PREFIX}1234`)]);
  assert.equal(setTargetAside(root, 'slot2', 1235), false, 'no target: nothing to move');
  assert.deepEqual(await dropTargets(root, ['slot2']), []);
  assert.deepEqual(fs.readdirSync(slotDir(root, 'slot2')), []);
});

test('a target that will not move or will not go stays, and the next release deletes what is left', async () => {
  const root = tmpDir('w8814-root-');
  fs.mkdirSync(path.join(slotDir(root, 'slot1'), 'target'), { recursive: true });
  assert.equal(setTargetAside(root, 'slot1', 1, () => { throw new Error('EBUSY'); }), false);
  assert.ok(fs.existsSync(path.join(slotDir(root, 'slot1'), 'target')));
  assert.equal(setTargetAside(root, 'slot1', 1), true);
  const gone = path.join(slotDir(root, 'slot1'), `${GONE_TARGET_PREFIX}1`);
  assert.deepEqual(await dropTargets(root, ['slot1'], () => Promise.reject(new Error('EBUSY'))), [gone]);
  assert.deepEqual(dropTargetsSync(root, ['slot1'], () => { throw new Error('EBUSY'); }), [gone]);
  fs.mkdirSync(path.join(slotDir(root, 'slot1'), 'target'));
  assert.equal(setTargetAside(root, 'slot1', 2), true);
  assert.deepEqual(dropTargetsSync(root, ['slot1']), [], 'both the old and the new one');
  assert.deepEqual(fs.readdirSync(slotDir(root, 'slot1')), []);
});

test('w10337: a released target with a git repository in it is left to the clean-up, which asks git', async () => {
  const root = tmpDir('w8814-root-');
  const repo = path.join(slotDir(root, 'slot1'), 'target', 'compat-base', 'wt');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, '.git'), 'gitdir: /elsewhere');
  assert.equal(setTargetAside(root, 'slot1', 1), true);
  const gone = path.join(slotDir(root, 'slot1'), `${GONE_TARGET_PREFIX}1`);
  assert.deepEqual(await dropTargets(root, ['slot1']), [gone]);
  assert.deepEqual(dropTargetsSync(root, ['slot1']), [gone]);
  assert.ok(fs.existsSync(path.join(gone, 'compat-base', 'wt', '.git')));
  fs.rmSync(path.join(gone, 'compat-base'), { recursive: true });
  assert.deepEqual(await dropTargets(root, ['slot1']), []);
});

/** The daemon's ffu/slot handler with a run that answers what `ffu-slot release` says. */
function handler(shareOn: boolean | undefined, say: string, code = 0) {
  const seen = { dropped: [] as string[][], share: [] as (boolean | undefined)[], logs: [] as string[], folders: [] as string[][] };
  const h = ffuSlotRpcHandler({
    root: path.resolve('/w'),
    leaseOn: () => true,
    ...(shareOn === undefined ? {} : { shareOn: () => shareOn }),
    factsFile: () => '/w/facts.json',
    checkoutPin: () => 'warn',
    sharedWrite: (f, folders) => (seen.folders.push(folders), f()),
    seed: async (id) => `seeded ${id}`,
    log: (l) => void seen.logs.push(l),
    waiterSince: () => undefined,
    dropTargets: async (_root, ids) => (seen.dropped.push([...ids]), []),
    run: async (r) => (seen.share.push(r.share), { code, say }),
  });
  return { h, seen };
}
const settled = () => new Promise((r) => setTimeout(r, 20));

test('the daemon deletes a released slot\'s target after it answered, and only in the mode and only after a release that worked', async () => {
  const on = handler(true, 'ffu-slot: released slot2, slot4 (every slot you held; --slot <id> gives back one); their targets are deleted\n');
  assert.equal(((await on.h({ session: 'aaaa1111', sandbox: 'agent20' }, { cmd: 'release' })) as { code: number }).code, 0);
  await settled();
  assert.deepEqual(on.seen.dropped, [['slot2', 'slot4']]);
  assert.deepEqual(on.seen.share, [true], 'the run is told the mode: it sets the target aside');
  assert.match(on.seen.logs.join('\n'), /slot2, slot4 released: the old target is deleted/);

  const none = handler(true, 'ffu-slot: you hold no slot\n');
  await none.h({ session: 'aaaa1111', sandbox: 'agent20' }, { cmd: 'release' });
  const failed = handler(true, 'ffu-slot: slot2 is not yours\n', 1);
  await failed.h({ session: 'aaaa1111', sandbox: 'agent20' }, { cmd: 'release' });
  const sweep = handler(true, 'ffu-slot: swept slot2\n');
  await sweep.h({ session: 'aaaa1111', sandbox: 'agent20' }, { cmd: 'sweep' });
  for (const off of [handler(false, 'ffu-slot: released slot2; its target stays warm for the next worker\n'), handler(undefined, 'ffu-slot: released slot2\n')]) {
    await off.h({ session: 'aaaa1111', sandbox: 'agent20' }, { cmd: 'release' });
    await settled();
    assert.deepEqual(off.seen.dropped, []);
    assert.deepEqual(off.seen.share, [undefined]);
  }
  await settled();
  for (const p of [none, failed, sweep]) assert.deepEqual(p.seen.dropped, []);
});

test('w9593: ffuCacheShare "cargo" shares CARGO_HOME without switching sccache or deleting released slot targets', async () => {
  const root = path.resolve('/w');
  assert.equal(cargoHomeFor({ root, cargoHome: '/w/cache/cargo', lease: true, shareCargo: true }, 'slot2'), ffuSharedCargoHome(root));
  assert.equal(cargoHomeFor({ root, cargoHome: '/w/cache/cargo', medium: '1', lease: true, shareCargo: true }, 'slot2'), undefined);
  assert.equal(slotCacheEnv({ [FFU_CACHE_SHARE_VAR]: 'cargo' }).share, undefined, 'cargo mode keeps existing sccache store and base dirs');

  const seen = { dropped: [] as string[][], share: [] as (boolean | undefined)[], shareCargo: [] as (boolean | undefined)[] };
  const h = ffuSlotRpcHandler({
    root,
    leaseOn: () => true,
    shareOn: () => false,
    shareCargoOn: () => true,
    factsFile: () => '/w/facts.json',
    checkoutPin: () => 'warn',
    sharedWrite: (f) => f(),
    seed: async (id) => `seeded ${id}`,
    log: () => {},
    waiterSince: () => undefined,
    dropTargets: async (_root, ids) => (seen.dropped.push([...ids]), []),
    run: async (r) => (seen.share.push(r.share), seen.shareCargo.push(r.shareCargo), { code: 0, say: 'ffu-slot: released slot2; its target stays warm for the next worker\n' }),
  });
  assert.equal(((await h({ session: 'aaaa1111', sandbox: 'agent20' }, { cmd: 'release' })) as { code: number }).code, 0);
  await settled();
  assert.deepEqual(seen.share, [undefined]);
  assert.deepEqual(seen.shareCargo, [true]);
  assert.deepEqual(seen.dropped, [], 'cargo mode keeps released slot targets warm');
});
