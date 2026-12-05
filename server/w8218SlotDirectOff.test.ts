import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileCacheLines, slotLocalPairs, SLOT_SCCACHE_NAMES, type CompileCacheLinesInput } from '../machine/compileCache.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w8218: a slot's sccache server runs with no preprocessor (direct) mode. sccache 0.20.1 creates `<SCCACHE_DIR>/preprocessor`
 * for it even when READ_ONLY; on BEAST the Low-fenced worker may not create a folder in the Medium-labelled machine cache, so
 * every C/C++ compile of an ffu build (meshopt's cc-rs step) failed with a cache error (73 of them, measured by w8090).
 * SCCACHE_DIRECT=false gave 0 errors there. It holds for every slot server, on every OS, with and without the remote level. The
 * mode changes the C/C++ object key, so ffu's CI runs with it off too (w8432), for the slots to share the runners' C/C++ keys.
 */

const ENV = { sccache: '/w/tools/sccache-0.20.1/sccache', dir: '/w/cache/sccache', gb: 10, ports: { '3': 4703 } };

function take(o: Partial<CompileCacheLinesInput> = {}) {
  const started: Record<string, string>[] = [];
  const out = compileCacheLines({
    sock: '/tmp/w8218-sock',
    slot: 'slot3',
    checkout: '/w/ffu-sandboxes/slot3/ffu',
    cargoHome: '/w/cache/cargo',
    platform: 'win32',
    env: ENV,
    probe: () => true,
    dirOk: () => true,
    sccacheOk: () => true,
    start: (_exe, env) => (started.push(env), true),
    say: () => {},
    ...o,
  });
  return { out, started };
}

test('slotLocalPairs: SCCACHE_DIRECT=false whatever the server\'s address (a Windows port or a UNIX socket)', () => {
  for (const at of [{ port: 4703 }, { uds: '/tmp/s/slot3.sock' }]) {
    const pairs = Object.fromEntries(slotLocalPairs('/w/cache/sccache', '/w/ffu', at));
    assert.equal(pairs.SCCACHE_DIRECT, 'false', JSON.stringify(at));
    assert.equal(pairs.SCCACHE_LOCAL_RW_MODE, 'READ_WRITE');
  }
});

test('take: the slot server starts with SCCACHE_DIRECT=false and the shell exports it, local level alone or with the remote one', (t) => {
  for (const o of [{}, { env: { ...ENV, url: 'http://h:1' }, tmp: tmpDir('w8218-', t) }]) {
    const { out, started } = take(o);
    assert.ok(out.includes('export SCCACHE_DIRECT=false'), out.join('\n'));
    assert.equal(started.length, 1);
    assert.equal(started[0]!.SCCACHE_DIRECT, 'false', 'the server is the one that would make the preprocessor folder');
  }
});

test('a take that sets up no cache unsets SCCACHE_DIRECT with the rest', () => {
  assert.ok((SLOT_SCCACHE_NAMES as readonly string[]).includes('SCCACHE_DIRECT'));
  // configured but not set up (the sccache program is missing): one unset line, naming SCCACHE_DIRECT, and no export of it
  const { out, started } = take({ sccacheOk: () => false });
  assert.equal(out.length, 1, out.join('\n'));
  assert.match(out[0]!, /^unset RUSTC_WRAPPER .*\bSCCACHE_DIRECT\b/);
  assert.ok(out.every((l) => !/^export SCCACHE_DIRECT/.test(l)));
  assert.deepEqual(started, []);
});
