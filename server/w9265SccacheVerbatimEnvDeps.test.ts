import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  SLOT_SCCACHE_NAMES,
  SLOT_VERBATIM_ENV_DEPS,
  compileCacheLines,
  slotLocalPairs,
  type CompileCacheLinesInput,
} from '../machine/compileCache.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w9265: when SCCACHE_BASEDIRS is active, sccache 0.20.1 strips base dirs (including CARGO_HOME) from CARGO_MANIFEST_DIR
 * and CARGO_MANIFEST_PATH when hashing Rust compile keys. Crates that bake `env!("CARGO_MANIFEST_DIR")` into their compiled
 * output (such as sdl3-src, sdl3-image-src, sdl3-mixer-src, sdl3-ttf-src, and intel_tex_2) then collide in the cache across
 * different CARGO_HOMEs, serving one agent's/slot's compiled output (embedding its own absolute path) to another.
 * Exporting SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS=CARGO_MANIFEST_DIR,CARGO_MANIFEST_PATH hashes those env-deps verbatim for
 * crates that actually read them via env!()/option_env!(), while keeping cross-slot and CI cache hits intact for all other
 * crates.
 */

const ENV = { sccache: '/w/tools/sccache-0.20.1/sccache', dir: '/w/cache/sccache', gb: 10, ports: { '3': 4703 } };

function take(o: Partial<CompileCacheLinesInput> = {}) {
  const started: Record<string, string>[] = [];
  const out = compileCacheLines({
    sock: '/tmp/w9265-sock',
    slot: 'slot3',
    checkout: '/w/ffu-sandboxes/slot3/ffu',
    cargoHome: '/w/cache/slots/agent6/cargo',
    platform: 'win32',
    env: ENV,
    probe: () => true,
    dirOk: () => true,
    dirWritable: () => true,
    sccacheOk: () => true,
    start: (_exe, env) => (started.push(env), true),
    mkdir: () => {},
    say: () => {},
    ...o,
  });
  return { out, started };
}

test('slotLocalPairs: sets SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS whenever basedirs is non-empty, and omits it when empty', () => {
  for (const at of [{ port: 4703 }, { uds: '/tmp/s/slot3.sock' }]) {
    const withBase = Object.fromEntries(slotLocalPairs('/w/cache/sccache', '/w/ffu:/w/cargo', at));
    assert.equal(withBase.SCCACHE_BASEDIRS, '/w/ffu:/w/cargo');
    assert.equal(withBase.SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS, SLOT_VERBATIM_ENV_DEPS);

    const noBase = Object.fromEntries(slotLocalPairs('/w/cache/sccache', '', at));
    assert.equal(noBase.SCCACHE_BASEDIRS, undefined);
    assert.equal(noBase.SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS, undefined);
  }
});

test('take: exports SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS on Windows, macOS and Linux, and passes it to the server', (t) => {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const tmp = tmpDir(`w9265-${platform}-`, t);
    const { out, started } = take({ platform, tmp, holder: 'aaaa1111' });
    assert.ok(out.includes(`export SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS=${SLOT_VERBATIM_ENV_DEPS}`), `${platform}:\n${out.join('\n')}`);
    assert.equal(started.length, 1);
    assert.equal(started[0]!.SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS, SLOT_VERBATIM_ENV_DEPS);
  }
});

test('take (ffuCacheShare on): omits SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS and unsets any earlier take\'s value', () => {
  const { out, started } = take({ env: { ...ENV, share: true } });
  assert.ok(!out.some((l) => /^export SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS=/.test(l)), out.join('\n'));
  assert.match(out[0]!, /^unset .*\bSCCACHE_BASEDIRS_VERBATIM_ENV_DEPS\b/);
  assert.equal(started.length, 1);
  assert.equal(started[0]!.SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS, undefined);
});

test('take (no cache): SLOT_SCCACHE_NAMES and unset line include SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS', () => {
  assert.ok((SLOT_SCCACHE_NAMES as readonly string[]).includes('SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS'));
  const { out, started } = take({ sccacheOk: () => false });
  assert.equal(out.length, 1, out.join('\n'));
  assert.match(out[0]!, /^unset RUSTC_WRAPPER .*\bSCCACHE_BASEDIRS_VERBATIM_ENV_DEPS\b/);
  assert.deepEqual(started, []);
});

const REAL_SCCACHE = process.env.FF_TEST_SCCACHE || process.env.FF_SCCACHE;
const HAS_REAL = Boolean(REAL_SCCACHE && fs.existsSync(REAL_SCCACHE) && process.platform !== 'win32' && spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0);

test('real sccache 0.20.1: SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS isolates env!("CARGO_MANIFEST_DIR") crates across base dirs without breaking hits on plain crates', { skip: !HAS_REAL && 'needs real sccache + cargo (non-Windows UDS)' }, (t) => {
  const root = tmpDir('w9265-real-', t);
  const cacheDir = path.join(root, 'cache');
  const sock = path.join(root, 's.sock');
  fs.mkdirSync(cacheDir, { recursive: true });

  const makeCrate = (dir: string, name: string, libRs: string) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`);
    fs.writeFileSync(path.join(dir, 'src', 'lib.rs'), libRs);
  };

  const plainA = path.join(root, 'plain_a');
  const plainB = path.join(root, 'plain_b');
  makeCrate(plainA, 'plain_crate', 'pub fn f() -> u32 { 42 }\n');
  makeCrate(plainB, 'plain_crate', 'pub fn f() -> u32 { 42 }\n');

  const manifestA = path.join(root, 'manifest_a');
  const manifestB = path.join(root, 'manifest_b');
  makeCrate(manifestA, 'manifest_crate', 'pub const SOURCE_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/SDL");\n');
  makeCrate(manifestB, 'manifest_crate', 'pub const SOURCE_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/SDL");\n');

  const baseEnv = (basedir: string, verbatim: boolean): NodeJS.ProcessEnv => ({
    ...process.env,
    SCCACHE_DIR: cacheDir,
    SCCACHE_SERVER_UDS: sock,
    SCCACHE_CACHE_SIZE: '1G',
    SCCACHE_LOCAL_RW_MODE: 'READ_WRITE',
    SCCACHE_BASEDIRS: basedir,
    SCCACHE_IDLE_TIMEOUT: '60',
    SCCACHE_DIRECT: 'false',
    ...(verbatim ? { SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS: SLOT_VERBATIM_ENV_DEPS } : {}),
  });

  const stop = () => {
    spawnSync(REAL_SCCACHE!, ['--stop-server'], { env: { ...process.env, SCCACHE_SERVER_UDS: sock }, stdio: 'ignore', timeout: 5000 });
  };
  t.after(stop);

  const stats = () => {
    const r = spawnSync(REAL_SCCACHE!, ['--show-stats', '--stats-format=json'], { env: { ...process.env, SCCACHE_SERVER_UDS: sock }, encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout) as { stats: { cache_hits: { counts: Record<string, number> }; cache_misses: { counts: Record<string, number> } } };
    return { hits: j.stats.cache_hits.counts.Rust ?? 0, misses: j.stats.cache_misses.counts.Rust ?? 0 };
  };

  const build = (dir: string, target: string, verbatim: boolean) => {
    stop();
    const env = baseEnv(dir, verbatim);
    const start = spawnSync(REAL_SCCACHE!, ['--start-server'], { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(start.status, 0, start.stderr);
    const res = spawnSync('cargo', ['build', '-q'], {
      cwd: dir,
      env: { ...env, CARGO_INCREMENTAL: '0', CARGO_TARGET_DIR: target, RUSTC_WRAPPER: REAL_SCCACHE! },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return stats();
  };

  // 1. Plain crate: built in A without verbatim (simulating CI/old slot), then built in B with verbatim -> HIT!
  const p1 = build(plainA, path.join(root, 'tp_a'), false);
  assert.equal(p1.misses, 1);
  const p2 = build(plainB, path.join(root, 'tp_b'), true);
  assert.equal(p2.hits, 1, 'plain crate without env!(CARGO_MANIFEST_DIR) still hits across base dirs');
  assert.equal(p2.misses, 0);

  // 2. Manifest crate: built in A without verbatim (poisoned entry), then built in B with verbatim -> MISS, embeds B's path!
  const m1 = build(manifestA, path.join(root, 'tm_a'), false);
  assert.equal(m1.misses, 1);
  const targetB = path.join(root, 'tm_b');
  const m2 = build(manifestB, targetB, true);
  assert.equal(m2.hits, 0, 'env!(CARGO_MANIFEST_DIR) crate must not hit another base dir\'s entry');
  assert.equal(m2.misses, 1);

  const rlibB = fs.readFileSync(path.join(targetB, 'debug', 'libmanifest_crate.rlib'));
  assert.ok(rlibB.includes(Buffer.from(`${manifestB}/SDL`)), 'compiled rlib embeds manifest_b/SDL');
  assert.ok(!rlibB.includes(Buffer.from(`${manifestA}/SDL`)), 'compiled rlib must not embed manifest_a/SDL');

  // 3. Rebuilding manifest_b in a fresh target with verbatim -> HIT on its own entry, still embedding B's path!
  const targetB2 = path.join(root, 'tm_b2');
  const m3 = build(manifestB, targetB2, true);
  assert.equal(m3.hits, 1, 'manifest_b hits its own verbatim-keyed cache entry');
  assert.equal(m3.misses, 0);
  const rlibB2 = fs.readFileSync(path.join(targetB2, 'debug', 'libmanifest_crate.rlib'));
  assert.ok(rlibB2.includes(Buffer.from(`${manifestB}/SDL`)));
});
