import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { CacheBreaker, BREAKER_CONNECT_MS, BREAKER_EVERY_MS, BREAKER_FAILS, BREAKER_TOTAL_MS, healthAnswers, listening, realBreakerDeps } from '../machine/compileCacheBreaker.ts';
import { COMPILE_CACHE_CARGO_ENV_VAR, COMPILE_CACHE_CI_CARGO_ENV, COMPILE_CACHE_CI_CARGO_NAMES, ciCargoEnv, COMPILE_CACHE_ENV, COMPILE_CACHE_KEY_PREFIX, REMOTE_TRIPPED_FILE, slotServerOkAsync, startSccacheServerAsync, stopSccacheServerAsync, SLOT_CACHE_SIZE, SLOT_SCCACHE_NAMES, cargoVarUnhashed, compileCacheCargoEnv, slotLocalPairs, compileCacheEnv, compileCacheLines, compileCacheSetting, probeCacheServer, slotCacheEnv, slotPortsText, slotServerOk, startSccacheServer, stopSccacheServer, stopSlotServer, withRunnerPort, type CompileCacheLinesInput, type SlotCacheEnv } from '../machine/compileCache.ts';
import { POOL_BASE, POOL_SPAN, portRegistry, portRegistryFile, runnerPortKey, slotPortKey, type PortRegistry } from '../machine/compileCachePorts.ts';
import { compileCacheEnvSource, type DaemonConfig } from '../machine/daemon.ts';
import { cacheLines, envLines, realFfuSlotDeps, slotCheckout, slotDir, stopCacheServers, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { COMPILE_CACHE_DROPIN_NAME, DROPIN, DROPIN_NAME, RunnerUnits, TMPDIR_DROPIN_NAME, compileCacheDropin, type RunnerUnitsDeps } from '../machine/runnerUnits.ts';
import { RunnerEnv, hasEnv, seenText, wantedEnv, withEnv, type EnvRunner, type RunnerEnvDeps, type RunnerEnvState } from '../machine/runnerEnv.ts';
import { SHARED_SEED_DIRS, WORKER_CACHE_CHILDREN, sharedLockRel } from '../machine/sharedLockPaths.ts';
import { DAEMON_CHOICE_KEYS } from '../shared/machineConfig.ts';
import { FEATURE_KEYS, NON_FEATURE_KEYS } from '../shared/machineBaseline.ts';
import { sccacheLayout } from './agentSccache.ts';
import { tmpDir } from './testTmp.ts';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import type { HealMark } from '../machine/runnerHeal.ts';

/**
 * w7864: the shared Rust compile cache of the ffu builds (docs/ffu-sandboxes.md "The compile cache"): daemon.json's
 * compileCache, the environment the runners carry, the lines `ffu-slot take` adds, the machine-wide port registry. A stand-in
 * program and listeners of the test's own stand for the sccache and the servers; the last tests run the real sccache when
 * FF_TEST_SCCACHE names one.
 */

/** What a take that sets up no cache says: nothing of an earlier take stays in the shell. */
const UNSET = `unset RUSTC_WRAPPER ${[...SLOT_SCCACHE_NAMES, ...COMPILE_CACHE_CI_CARGO_NAMES].join(' ')}`;
const OK = { ready: () => ({ ok: true, why: 'stamped' }) };
const ENV = { sccache: '/w/tools/sccache-0.20.1/sccache', dir: '/w/cache/sccache', gb: 10, ports: { '2': 4702, '3': 4703, '12': 4712 } };

function lines(o: Partial<CompileCacheLinesInput> = {}) {
  const said: string[] = [];
  const probed: string[] = [];
  const started: { exe: string; env: Record<string, string> }[] = [];
  const out = compileCacheLines({
    slot: 'slot3',
    checkout: '/w/ffu-sandboxes/slot3/ffu',
    cargoHome: '/w/cache/cargo',
    platform: 'linux',
    env: ENV,
    probe: (u) => (probed.push(u), true),
    dirOk: () => true,
    sccacheOk: () => true,
    start: (exe, env) => (started.push({ exe, env }), true),
    say: (s) => void said.push(s),
    ...o,
  });
  return { out, said, probed, started };
}

test('compileCacheSetting: url, gb (default 10) and off; what makes no sense is left out and named, never guessed', () => {
  assert.deepEqual(compileCacheSetting(undefined), { gb: 10, off: false });
  assert.deepEqual(compileCacheSetting({ url: 'http://192.168.1.5:8791/', gb: 25.9, off: false }), { url: 'http://192.168.1.5:8791', gb: 25, off: false });
  assert.deepEqual(compileCacheSetting({ off: true }), { gb: 10, off: true });
  assert.equal(compileCacheSetting({ off: 'yes' }).off, false, 'only true is off');
  for (const url of ['ftp://x', 'host:8791', 'http://a b', 'http://h/p?x', "http://h'x", 'http://h$x', 5]) {
    const s = compileCacheSetting({ url });
    assert.equal(s.url, undefined, String(url));
    assert.match(s.problem!, /url/);
  }
  for (const gb of [0, -3, NaN, '10', 1e9]) assert.match(compileCacheSetting({ gb }).problem!, /gb/);
  assert.equal(compileCacheSetting({ gb: 0 }).gb, 10);
  assert.match(compileCacheSetting([1]).problem!, /not an object/);
  assert.equal(compileCacheSetting('x').problem, 'compileCache is not an object');
});

test('compileCacheEnv: the four FF_* names once the sccache is placed; none before; empty ones when off; the paths are the root\'s', () => {
  const root = '/w';
  const l = sccacheLayout(root, 'linux');
  assert.deepEqual(compileCacheEnv(root, { url: 'http://h:1', gb: 7 }, 'linux', OK), [['FF_SCCACHE', l.exe], ['FF_COMPILE_CACHE_DIR', '/w/cache/sccache'], ['FF_COMPILE_CACHE_GB', '7'], ['FF_COMPILE_CACHE_URL', 'http://h:1']]);
  assert.deepEqual(compileCacheEnv(root, undefined, 'linux', OK).map(([k, v]) => `${k}=${v}`), [`FF_SCCACHE=${l.exe}`, 'FF_COMPILE_CACHE_DIR=/w/cache/sccache', 'FF_COMPILE_CACHE_GB=10', 'FF_COMPILE_CACHE_URL=']);
  const why: string[] = [];
  assert.deepEqual(compileCacheEnv(root, {}, 'linux', { ready: () => ({ ok: false, why: 'none there' }), why: (w) => why.push(w) }), [], 'no sccache: no runner is changed');
  assert.match(why.join(), /no sccache: none there/);
  assert.deepEqual(compileCacheEnv(root, { off: true }, 'linux', { ready: () => ({ ok: false, why: 'x' }) }), COMPILE_CACHE_ENV.map((k) => [k, '']), 'off needs no sccache: it clears');
  assert.deepEqual(compileCacheEnv(undefined, {}, 'linux', OK), []);
  assert.deepEqual(compileCacheEnv('D:\\ffw', {}, 'win32', OK)[1], ['FF_COMPILE_CACHE_DIR', 'D:\\ffw\\cache\\sccache'], 'the same on every OS, spelled as it spells paths');
  const bad: string[] = [];
  compileCacheEnv(root, { url: 'nope' }, 'linux', { ...OK, why: (w) => bad.push(w) });
  assert.match(bad[0]!, /^compileCache: url "nope"/);
});

test('slotCacheEnv reads the FF_* names; empty or odd ones are unset', () => {
  assert.deepEqual(slotCacheEnv({ FF_SCCACHE: '/s', FF_COMPILE_CACHE_DIR: '/d', FF_COMPILE_CACHE_GB: '12', FF_COMPILE_CACHE_URL: 'http://h:1' }), { sccache: '/s', dir: '/d', gb: 12, url: 'http://h:1' });
  assert.deepEqual(slotCacheEnv({ FF_SCCACHE: '', FF_COMPILE_CACHE_URL: '', FF_COMPILE_CACHE_GB: 'x' }), {});
});

test('take: the local level alone, READ_ONLY, the slot\'s own server port, the checkout and CARGO_HOME as the base dirs; the server started first', () => {
  const { out, said, probed, started } = lines();
  assert.deepEqual(out, [
    "export RUSTC_WRAPPER='/w/tools/sccache-0.20.1/sccache'",
    "export SCCACHE_DIR='/w/cache/sccache'",
    'export SCCACHE_CACHE_SIZE=1000000G',
    'export SCCACHE_LOCAL_RW_MODE=READ_ONLY',
    "export SCCACHE_BASEDIRS='/w/ffu-sandboxes/slot3/ffu:/w/cache/cargo'",
    'export SCCACHE_SERVER_PORT=4703',
    'export SCCACHE_IDLE_TIMEOUT=600',
    'export SCCACHE_ALLOW_INCREMENTAL=1',
    'export SCCACHE_IGNORE_SERVER_IO_ERROR=1',
    'export CARGO_PROFILE_DEV_DEBUG=line-tables-only',
    "export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS='-C link-arg=-Wl,--compress-debug-sections=zlib'",
  ]);
  assert.deepEqual(said, []);
  assert.deepEqual(probed, [], 'no url: no probe');
  assert.equal(started.length, 1, 'one start');
  assert.equal(started[0]!.exe, '/w/tools/sccache-0.20.1/sccache');
  assert.deepEqual(started[0]!.env, Object.fromEntries(out.slice(1, -2).map((l) => /^export (\w+)=(.*)$/.exec(l)!.slice(1, 3) as [string, string]).map(([k, v]) => [k, v.replace(/^'|'$/g, '')])), 'the server gets the lines\' environment, so it is the one the build will talk to');
  assert.match(lines({ slot: 'slot12' }).out.join('\n'), /SCCACHE_SERVER_PORT=4712/);
  assert.match(lines({ cargoHome: undefined }).out.join('\n'), /SCCACHE_BASEDIRS='\/w\/ffu-sandboxes\/slot3\/ffu'/);
});

test('take: a slot\'s cap is far above the folder\'s (a READ_ONLY server whose cap is below it panics at start), whatever gb says', () => {
  for (const gb of [1, 10, 100_000]) {
    const l = lines({ env: { ...ENV, gb } }).out.find((x) => x.startsWith('export SCCACHE_CACHE_SIZE='))!;
    assert.equal(l, `export SCCACHE_CACHE_SIZE=${SLOT_CACHE_SIZE}`);
  }
  assert.ok(Number(SLOT_CACHE_SIZE.replace(/G$/, '')) >= 1000 * 100_000 / 100, 'at least 1000G, and far above the largest gb the setting takes (100000)');
  assert.match(SLOT_CACHE_SIZE, /^\d+G$/);
});

test('take: SCCACHE_ALLOW_INCREMENTAL=1 on the local level, the remote one and in the server\'s environment (CARGO_INCREMENTAL=1 is refused by sccache without it)', () => {
  for (const o of [lines(), lines({ env: { ...ENV, url: 'http://h:1' } })]) {
    assert.ok(o.out.includes('export SCCACHE_ALLOW_INCREMENTAL=1'));
    assert.equal(o.started[0]!.env.SCCACHE_ALLOW_INCREMENTAL, '1');
  }
});

test('take: a server that answers adds the WebDAV level, READ_ONLY too, writes failing quietly, and the same endpoint and key prefix as ci-actions\' rust-cache.sh', () => {
  const { out, probed, started } = lines({ env: { ...ENV, url: 'http://192.168.1.5:8791' } });
  assert.deepEqual(probed, ['http://192.168.1.5:8791'], 'one probe');
  assert.deepEqual(out.slice(9, -2), [
    'export SCCACHE_MULTILEVEL_CHAIN=disk,webdav',
    "export SCCACHE_WEBDAV_ENDPOINT='http://192.168.1.5:8791/cache'",
    'export SCCACHE_WEBDAV_RW_MODE=READ_ONLY',
    'export SCCACHE_WEBDAV_KEY_PREFIX=Final-Factory_ffu',
    'export SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true',
    'export SCCACHE_MULTILEVEL_WRITE_ERROR_POLICY=ignore',
    'export SCCACHE_SKIP_CACHE_CHECK=true',
    'export SCCACHE_CACHE_READ_TIMEOUT_SECS=2',
  ]);
  assert.ok(!out.some((l) => /WEBDAV_ENDPOINT=.*\/\/'?$|cache\/'$/.test(l)), 'no trailing slash: sccache adds its own');
  assert.equal(lines({ env: { ...ENV, url: 'http://h:1/' } }).out.find((l) => l.includes('WEBDAV_ENDPOINT')), "export SCCACHE_WEBDAV_ENDPOINT='http://h:1/cache'");
  assert.equal(started[0]!.env.SCCACHE_MULTILEVEL_CHAIN, 'disk,webdav', 'the server starts with the remote level too');
  assert.equal(started[0]!.env.SCCACHE_SKIP_CACHE_CHECK, 'true', 'and without its own check of the level, which runs again after every miss with no timeout');
  assert.equal(started[0]!.env.SCCACHE_CACHE_READ_TIMEOUT_SECS, '2');
  for (const o of [lines(), lines({ env: { ...ENV, url: 'http://h:1' } })]) {
    assert.ok(o.out.includes('export SCCACHE_LOCAL_RW_MODE=READ_ONLY'));
    assert.ok(o.out.includes('export SCCACHE_IGNORE_SERVER_IO_ERROR=1'));
    assert.ok(!o.out.some((l) => /RW_MODE=READ_WRITE|TOKEN/.test(l)), 'a slot never writes');
  }
  assert.ok(!lines().out.some((l) => /SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)), 'only with a WebDAV level in the chain');
});

test('take: a server that does not answer leaves the local level alone and says so once; the probe is never retried', () => {
  let tries = 0;
  const { out, said, started } = lines({ env: { ...ENV, url: 'http://10.0.0.9:8791' }, probe: () => (tries++, false) });
  assert.equal(tries, 1);
  assert.equal(out.length, 11);
  assert.ok(!out.some((l) => l.includes('WEBDAV') || l.includes('MULTILEVEL')));
  assert.ok(!Object.keys(started[0]!.env).some((k) => /WEBDAV|MULTILEVEL/.test(k)), 'nor does the server it starts');
  assert.equal(said.length, 1);
  assert.match(said[0]!, /compile cache server http:\/\/10\.0\.0\.9:8791 did not answer: this build uses the local compile cache only/);
});

test('take: no usable server, no sccache lines: one warning, and the build is a plain build (no RUSTC_WRAPPER)', () => {
  const { out, said, started } = lines({ start: () => false });
  assert.deepEqual(out, [UNSET]);
  assert.equal(started.length, 0, 'the stub that fails records nothing; the failure is the answer');
  assert.equal(said.length, 1);
  assert.match(said[0]!, /^ffu-slot: WARNING: no sccache server could be had on port 4703 within 4 s: this build runs without the compile cache\n$/);
  const down = lines({ env: { ...ENV, url: 'http://h:1' }, start: () => false });
  assert.deepEqual(down.out, [UNSET], 'with the remote level too');
});

test('take: a slot with no port (an agent the daemon did not start) runs without the cache, warned, and starts nothing', () => {
  const a = lines({ env: { ...ENV, ports: {} } });
  assert.deepEqual(a.out, [UNSET]);
  assert.deepEqual(a.started, []);
  assert.match(a.said[0]!, /WARNING: slot3 has no compile cache server port/);
  assert.deepEqual(lines({ env: { sccache: ENV.sccache, dir: ENV.dir } }).out, [UNSET], 'no ports at all');
  assert.equal(lines({ slot: 'slot03', env: { ...ENV, ports: { '3': 4703 } } }).out.length, 11, 'slot03 is slot 3');
});

test('slotCacheEnv reads FF_SCCACHE_SLOT_PORTS: whole `n:port` pairs, anything else left out', () => {
  assert.deepEqual(slotCacheEnv({ FF_SCCACHE_SLOT_PORTS: '1:4701,2:4702, 3:4703' }).ports, { 1: 4701, 2: 4702, 3: 4703 });
  assert.deepEqual(slotCacheEnv({ FF_SCCACHE_SLOT_PORTS: '1:4701,x:2,3:99999,4' }).ports, { 1: 4701 });
  assert.equal(slotCacheEnv({ FF_SCCACHE_SLOT_PORTS: '' }).ports, undefined);
  assert.equal(slotCacheEnv({}).ports, undefined);
});

test('take: a missing or unreadable cache folder, or a missing program, adds nothing and says so once', () => {
  const a = lines({ dirOk: () => false, env: { ...ENV, url: 'http://h:1' } });
  assert.deepEqual(a.out, [UNSET]);
  assert.deepEqual(a.probed, [], 'no probe for a build that has no cache');
  assert.deepEqual(a.started, [], 'no server for a build that has no cache');
  assert.equal(a.said.length, 1);
  assert.match(a.said[0]!, /WARNING: the compile cache folder \/w\/cache\/sccache is missing or not readable: this build runs without the compile cache/);
  const b = lines({ sccacheOk: () => false });
  assert.deepEqual(b.out, [UNSET]);
  assert.match(b.said[0]!, /no sccache at \/w\/tools\/sccache-0\.20\.1\/sccache/);
  assert.deepEqual(lines({ env: {} }).out, [], 'nothing configured (no FF_SCCACHE, folder or server): nothing printed, as before the cache');
  assert.deepEqual(lines({ env: { dir: ENV.dir } }).out, [UNSET], 'a folder but no program: configured, not set up, nothing of an earlier take is left');
  assert.deepEqual(lines({ env: { url: 'http://h:1' } }).out, [UNSET], 'a server but no program');
  assert.deepEqual(lines({ env: {} }).said, []);
  assert.deepEqual(lines({ env: { sccache: '/s' } }).out, [UNSET]);
  assert.deepEqual(lines({ slot: 'other' }).out, [UNSET]);
  const dir = tmpDir('w7864-');
  assert.deepEqual(lines({ env: { ...ENV, dir: path.join(dir, 'missing') }, dirOk: undefined, sccacheOk: () => true }).out, [UNSET], 'the real folder check');
  assert.equal(lines({ env: { ...ENV, dir }, dirOk: undefined }).out.length, 11);
});

test('take on Windows: the base dirs are joined with ; and every path is written with forward slashes', () => {
  const { out } = lines({ platform: 'win32', checkout: 'D:\\ffw\\ffu-sandboxes\\slot2\\ffu', cargoHome: 'D:\\ffw\\cache\\cargo', env: { sccache: 'D:\\ffw\\tools\\sccache-0.20.1\\sccache.exe', dir: 'D:\\ffw\\cache\\sccache', gb: 10, ports: { '2': 4702 } }, slot: 'slot2' });
  assert.equal(out[0], "export RUSTC_WRAPPER='D:/ffw/tools/sccache-0.20.1/sccache.exe'");
  assert.equal(out[1], "export SCCACHE_DIR='D:/ffw/cache/sccache'");
  assert.equal(out[4], "export SCCACHE_BASEDIRS='D:/ffw/ffu-sandboxes/slot2/ffu;D:/ffw/cache/cargo'");
  assert.equal(out[5], 'export SCCACHE_SERVER_PORT=4702');
});

/**
 * A stand-in for the sccache program that behaves as 0.20.1 does where it matters here (measured): `--start-server` on a port
 * something already listens on exits 2 ("Address in use"), on a free one exits 0 and leaves a server (here a child process that
 * answers and ends itself after 20 s); `--show-stats` asks the server on the port, waits for its answer however long that takes,
 * and with nothing listening prints empty stats, effective_cache_mode null, and exits 0 (commands.rs:810-820); `--stop-server`
 * stops it (exit 2 with none). The server answers with its mode (FAKE_CACHE_MODE, default ReadOnly), version (FAKE_VERSION),
 * cache_location (SCCACHE_DIR, or FAKE_LOCATION as the program spells it; with SCCACHE_MULTILEVEL_CHAIN set it is "Multi-level (2 levels)", as the
 * real one says, which names no folder), `basedirs` (SCCACHE_BASEDIRS, each with a trailing slash, as measured) and the TMPDIR it started with, as `tmpdir`.
 * FAKE_MODE `hang`: `--start-server` never returns.
 */
function fakeSccache(dir: string): string {
  const exe = path.join(dir, 'sccache');
  fs.writeFileSync(
    exe,
    `#!${process.execPath}
const net = require('node:net');
const { spawn } = require('node:child_process');
const port = Number(process.env.SCCACHE_SERVER_PORT);
const ask = (word, then) => {
  const c = net.connect(port, '127.0.0.1', () => c.write(word + '\\n'));
  let got = '';
  c.on('data', (d) => { got += d; });
  c.on('end', () => then(got));
  c.on('error', () => then(undefined));
};
const arg = process.argv[2];
if (arg === '--server') {
  const multi = !!process.env.SCCACHE_MULTILEVEL_CHAIN;
  const sep = process.platform === 'win32' ? ';' : ':';
  const body = JSON.stringify({ version: process.env.FAKE_VERSION || '0.20.1', effective_cache_mode: process.env.FAKE_CACHE_MODE || 'ReadOnly', cache_location: multi ? 'Multi-level (2 levels)' : 'Local disk: "' + (process.env.FAKE_LOCATION || process.env.SCCACHE_DIR) + '"', basedirs: process.env.FAKE_BASEDIRS_JSON ? JSON.parse(process.env.FAKE_BASEDIRS_JSON) : (process.env.SCCACHE_BASEDIRS ?? '').split(sep).filter(Boolean).map((x) => x + '/'), tmpdir: process.env.TMPDIR || null });
  net.createServer((c) => {
    c.on('error', () => {});
    c.on('data', (d) => { if (String(d).startsWith('stop')) { c.end('stopped\\n'); process.exit(0); } c.end(body + '\\n'); });
  }).listen(port, '127.0.0.1');
  setTimeout(() => process.exit(0), 20000);
} else if (arg === '--start-server') {
  if (process.env.FAKE_MODE === 'hang') setInterval(() => {}, 1000);
  else {
    const probe = net.createServer();
    probe.on('error', () => process.exit(2));
    probe.listen(port, '127.0.0.1', () => probe.close(() => {
      spawn(process.execPath, [__filename, '--server'], { detached: true, stdio: 'ignore' }).unref();
      const wait = () => ask('ping', (r) => (r === undefined ? setTimeout(wait, 20) : process.exit(0)));
      wait();
    }));
  }
} else if (arg === '--show-stats') {
  ask('stats', (r) => {
    console.log(r === undefined ? JSON.stringify({ stats: {}, cache_location: '', version: '0.20.1', effective_cache_mode: null }) : r.trim());
    process.exit(0);
  });
} else if (arg === '--stop-server') ask('stop', (r) => process.exit(r === undefined ? 2 : 0));
else process.exit(3);
`,
    { mode: 0o755 },
  );
  return exe;
}

/** What the stand-in server on `port` says of itself (its mode, tmpdir, ...), or undefined with none. */
function fakeStats(exe: string, port: number): { effective_cache_mode: string | null; tmpdir?: string | null } | undefined {
  const r = spawnSync(exe, ['--show-stats', '--stats-format=json'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port) }, encoding: 'utf8', timeout: 5000 });
  return r.status === 0 ? JSON.parse(r.stdout) : undefined;
}

/** A stand-in server of its own on a free port (env: FAKE_CACHE_MODE, TMPDIR, SCCACHE_DIR ...), stopped when the test ends. */
async function fakeServer(t: { after: (f: () => void) => void }, exe: string, env: Record<string, string>): Promise<number> {
  const port = await freePort();
  const r = spawnSync(exe, ['--start-server'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port), ...env }, timeout: 5000 });
  assert.equal(r.status, 0, 'the stand-in server starts');
  stopAtEnd(t, exe, port);
  return port;
}

const stopAtEnd = (t: { after: (f: () => void) => void }, exe: string, port: number) =>
  t.after(() => void spawnSync(exe, ['--stop-server'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port) }, timeout: 5000 }));

/** A listener that accepts connections and never answers (the kernel completes the handshake whatever this process is doing). */
async function muteListener(t: { after: (f: () => void) => void }): Promise<number> {
  const s = net.createServer((c) => void c.on('error', () => {}));
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  return (s.address() as net.AddressInfo).port;
}

const posixOnly = { skip: process.platform === 'win32' ? 'the stand-in program is a script with a shebang' : false };

/** A listener in a process of its own (this process's event loop is blocked while a spawnSync child runs) that answers every connection; exits by itself after 20 s. */
async function answeringListener(t: { after: (f: () => void) => void }): Promise<number> {
  const child = spawn(process.execPath, ['-e', `require('node:http').createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1', function () { console.log(this.address().port); }); setTimeout(() => process.exit(0), 20000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => void child.kill());
  return await new Promise<number>((r) => child.stdout!.once('data', (b) => r(Number(String(b).trim()))));
}

/** A port nothing listens on (just now). */
async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const p = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

const slotEnv = (dir: string, port: number, extra: Record<string, string> = {}) => ({ SCCACHE_SERVER_PORT: String(port), SCCACHE_DIR: dir, SCCACHE_LOCAL_RW_MODE: 'READ_ONLY', ...extra });

test('startSccacheServer: a free port starts and is this slot\'s; a server of its own already up is usable', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-fake-', t);
  const exe = fakeSccache(dir);
  const port = await freePort();
  stopAtEnd(t, exe, port);
  assert.equal(startSccacheServer(exe, slotEnv(dir, port), 3000), true, 'a free port: the start, then the check');
  assert.equal(startSccacheServer(exe, slotEnv(dir, port), 3000), true, 'again: the start exits 2, the server there is this slot\'s');
  const hang = await freePort();
  assert.equal(startSccacheServer(exe, slotEnv(dir, hang, { FAKE_MODE: 'hang' }), 400), false, 'a start that does not return in time, nothing on the port');
});

test('startSccacheServer: a start that gets no server, exit 0 with empty stats (effective_cache_mode null), is no server', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-nosrv-', t);
  const exe = fakeSccache(dir);
  const port = await freePort();
  const r = spawnSync(exe, ['--show-stats'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port) }, encoding: 'utf8' });
  assert.equal(r.status, 0, 'the program itself says nothing is wrong with nothing listening');
  assert.equal(JSON.parse(r.stdout).effective_cache_mode, null);
  assert.equal(slotServerOk(exe, slotEnv(dir, port)), false);
  assert.equal(startSccacheServer(path.join(dir, 'start-fails-and-stats-ok'), slotEnv(dir, port), 300), false, 'no program');
  // a start that times out (hang) and the stats that then exit 0 with nothing: no lines, no RUSTC_WRAPPER
  const said: string[] = [];
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const out = compileCacheLines({ slot: 'slot1', checkout: path.join(dir, 'co'), platform: process.platform, env: { sccache: exe, dir: cache, gb: 10, ports: { '1': port } }, tmp: path.join(dir, 'tmp'), say: (m) => void said.push(m), start: (e, env) => startSccacheServer(e, { ...env, FAKE_MODE: 'hang' }, 300) });
  assert.deepEqual(out, [UNSET]);
  assert.match(said.join(''), /WARNING: no sccache server could be had on port/);
});

test('slotServerOk: only a live ReadOnly server of the pinned version on the slot\'s folder; a ReadWrite one (a runner\'s, pointed at) is refused', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-ident-', t);
  const exe = fakeSccache(dir);
  const ok = await fakeServer(t, exe, { SCCACHE_DIR: dir });
  assert.equal(slotServerOk(exe, slotEnv(dir, ok)), true);
  const rw = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadWrite' });
  assert.equal(slotServerOk(exe, slotEnv(dir, rw)), false, 'READ_WRITE on the slot port');
  assert.equal(startSccacheServer(exe, slotEnv(dir, rw), 1000), false, 'the start exits 2, and what is there is refused');
  const old = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_VERSION: '0.19.0' });
  assert.equal(slotServerOk(exe, slotEnv(dir, old)), false, 'another version');
  const other = await fakeServer(t, exe, { SCCACHE_DIR: path.join(dir, 'elsewhere') });
  assert.equal(slotServerOk(exe, slotEnv(dir, other)), false, 'another folder');
  const none = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: '' });
  assert.equal(slotServerOk(exe, slotEnv(dir, none)), true, 'an unset FAKE_CACHE_MODE is the default, ReadOnly');
  // the program spells a Windows folder with its backslashes doubled, and a drive in either case
  const win = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_LOCATION: 'D:\\\\ffw\\\\cache\\\\sccache' });
  assert.equal(slotServerOk(exe, slotEnv('d:/ffw/cache/sccache', win), 2000, 'win32'), true);
  assert.equal(slotServerOk(exe, slotEnv('d:/ffw/cache/sccache', win), 2000, 'linux'), false, 'a path\'s case counts off Windows');
  assert.equal(slotServerOk(exe, { SCCACHE_SERVER_PORT: String(ok) }), false, 'no SCCACHE_DIR to compare with');
});

test('slotServerOk with a remote level: "Multi-level (2 levels)" names no folder, so the server\'s basedirs are the slot\'s identity; a local-only server does not pass for a remote one', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-multi-', t);
  const exe = fakeSccache(dir);
  const chain = { SCCACHE_MULTILEVEL_CHAIN: 'disk,webdav', SCCACHE_BASEDIRS: '/w/slot1/ffu:/w/cache/cargo' };
  const mine = await fakeServer(t, exe, { SCCACHE_DIR: dir, ...chain });
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, chain)), true, 'the same checkout and CARGO_HOME (the program adds a trailing slash to each)');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, { ...chain, SCCACHE_BASEDIRS: '/w/cache/cargo:/w/slot1/ffu' })), true, 'order does not matter');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, { ...chain, SCCACHE_BASEDIRS: '/w/slot2/ffu:/w/cache/cargo' })), false, 'another slot\'s checkout');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, { ...chain, SCCACHE_BASEDIRS: '/w/slot1/ffu' })), false, 'fewer');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, { SCCACHE_MULTILEVEL_CHAIN: 'disk,webdav' })), false, 'no base dirs to compare with');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine)), false, 'a remote-level server is not the answer to a local-only slot (its cache_location names no folder)');
  const rw = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadWrite', ...chain });
  assert.equal(slotServerOk(exe, slotEnv(dir, rw, chain)), false, 'READ_WRITE is refused with a remote level too');
  const old = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_VERSION: '0.19.0', ...chain });
  assert.equal(slotServerOk(exe, slotEnv(dir, old, chain)), false);
  const local = await fakeServer(t, exe, { SCCACHE_DIR: dir, SCCACHE_BASEDIRS: chain.SCCACHE_BASEDIRS });
  assert.equal(slotServerOk(exe, slotEnv(dir, local, chain)), false, 'a local-only server when the remote level is wanted');
  // Windows: the paths in the program's own spelling (not measured there: any case, either slash) against the slot's
  const win = await fakeServer(t, exe, { SCCACHE_DIR: dir, ...chain, FAKE_BASEDIRS_JSON: JSON.stringify(['d:/ffw/ffu-sandboxes/slot2/ffu/', 'D:\\ffw\\cache\\cargo\\']) });
  const wenv = { SCCACHE_MULTILEVEL_CHAIN: 'disk,webdav', SCCACHE_BASEDIRS: 'D:/ffw/ffu-sandboxes/slot2/ffu;D:/ffw/cache/cargo' };
  assert.equal(slotServerOk(exe, slotEnv(dir, win, wenv), 2000, 'win32'), true);
  assert.equal(slotServerOk(exe, slotEnv(dir, win, wenv), 2000, 'linux'), false, 'a path\'s case counts off Windows');
});

test('take with a remote level: a server that is not this slot\'s with it is stopped and the local level alone is tried once; where stops nothing', () => {
  const calls: string[] = [];
  const starts: Record<string, string>[] = [];
  const web = { ...ENV, url: 'http://192.168.1.5:8791' };
  const stop = (_e: string, port: number) => void calls.push(`stop ${port}`);
  // the first start (with the remote level) finds no usable server, the second (local only) does
  const a = lines({ env: web, fresh: true, stop, start: (_e, env) => (starts.push(env), !env.SCCACHE_MULTILEVEL_CHAIN) });
  assert.equal(starts.length, 2, 'once with the remote level, once without');
  assert.ok(starts[0]!.SCCACHE_WEBDAV_ENDPOINT && !starts[1]!.SCCACHE_WEBDAV_ENDPOINT);
  assert.deepEqual(calls, ['stop 4703', 'stop 4703'], 'the server on the slot port is stopped before each try');
  assert.equal(a.out.length, 11, 'the printed lines are the local level\'s');
  assert.ok(!a.out.some((l) => /WEBDAV|MULTILEVEL|SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
  assert.match(a.said.join(''), /compile cache server http:\/\/192\.168\.1\.5:8791 could not be used by this slot's sccache: this build uses the local compile cache only/);
  assert.ok(!a.said.join('').includes('WARNING'), 'the local level worked: no warning');
  // neither works: the one warning, and no lines
  calls.length = 0;
  starts.length = 0;
  const b = lines({ env: web, fresh: true, stop, start: (_e, env) => (starts.push(env), false) });
  assert.equal(starts.length, 2);
  assert.deepEqual(b.out, [UNSET]);
  assert.match(b.said.join(''), /WARNING: no sccache server could be had on port 4703/);
  // where never stops a server
  calls.length = 0;
  const c = lines({ env: web, stop, start: (_e, env) => !env.SCCACHE_MULTILEVEL_CHAIN });
  assert.deepEqual(calls, []);
  assert.equal(c.out.length, 11);
  // no remote level, no second try
  starts.length = 0;
  lines({ stop, start: (_e, env) => (starts.push(env), false) });
  assert.equal(starts.length, 1);
});

test('take stops the server of another holder or one that does not answer as this slot\'s, and leaves the same holder\'s working one (a re-take mid-build would kill its compiles)', () => {
  const dir = tmpDir('w7864-holder-');
  const tmp = path.join(dir, 'sccache-tmp');
  const calls: string[] = [];
  const stop = (_e: string, port: number) => void calls.push(`stop ${port}`);
  const take = (holder: string | undefined, check: boolean, fresh = true) => {
    calls.length = 0;
    const r = lines({ fresh, holder, tmp, stop, check: () => (calls.push('check'), check), start: () => (calls.push('start'), true) });
    assert.ok(r.out.length > 0);
    return calls.join();
  };
  assert.equal(take('A', true), 'stop 4703,start', 'no stamp: a server from before the stamp (an older version\'s, or a take without a holder) is replaced');
  assert.equal(fs.readFileSync(path.join(tmp, 'server-holder'), 'utf8'), 'A', 'the take that started the server names its holder');
  assert.equal(take('A', true), 'check', 'the same holder, the server answers as this slot\'s: nothing stopped, nothing started');
  assert.equal(take('A', false), 'check,stop 4703,start', 'the same holder, but it no longer answers as this slot\'s');
  assert.equal(take('B', true), 'stop 4703,start', 'another holder: its own server');
  assert.equal(fs.readFileSync(path.join(tmp, 'server-holder'), 'utf8'), 'B');
  assert.equal(take(undefined, true), 'stop 4703,start', 'no holder named: as before the stamp');
  assert.equal(take('B', true, false), 'start', 'where: never stopped, and it makes no stamp of its own');
  fs.writeFileSync(path.join(tmp, 'server-holder'), 'C');
  take('B', true, false);
  assert.equal(fs.readFileSync(path.join(tmp, 'server-holder'), 'utf8'), 'C', 'a where leaves the stamp');
});

test('cacheLines passes the session as the holder of the slot\'s server', () => {
  const root = tmpDir('w7864-holderdeps-');
  const stops: number[] = [];
  const d = { root, session: 'sess-1', say: () => {}, cache: { env: ENV, platform: 'linux', sccacheOk: () => true, dirOk: () => true, start: () => true, stop: (_e: string, port: number) => void stops.push(port) } } as unknown as FfuSlotDeps;
  assert.ok(cacheLines(d, 'slot3', '/w/cache/cargo', true).length > 0);
  assert.equal(fs.readFileSync(path.join(slotDir(root, 'slot3'), 'sccache-tmp', 'server-holder'), 'utf8'), 'sess-1');
  assert.deepEqual(stops, [4703]);
  stops.length = 0;
  cacheLines(d, 'slot3', '/w/cache/cargo', true);
  assert.deepEqual(stops, [4703], 'start stubbed: the check of a kept server is the real program, which is not there, so it is replaced');
});

test('startSccacheServer: a listener that never answers does not hang the take: false within the cap, with the program killed', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-mute-', t);
  const exe = fakeSccache(dir);
  const port = await muteListener(t);
  const t0 = Date.now();
  assert.equal(startSccacheServer(exe, slotEnv(dir, port), 500), false);
  const took = Date.now() - t0;
  assert.ok(took < 5000, `took ${took} ms: the start 500 ms and the stats request at most 500 ms more`);
  const t1 = Date.now();
  assert.equal(startSccacheServer(exe, slotEnv(dir, port, { FAKE_MODE: 'hang' }), 500), false, 'a start that never returns');
  assert.ok(Date.now() - t1 < 5000);
  assert.equal(startSccacheServer(path.join(dir, 'missing'), slotEnv(dir, 1), 500), false, 'no program: false, never a throw');
});

test('take with a port held by a listener that never answers: no sccache lines, one warning, and the take is quick', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-take-mute-', t);
  const exe = fakeSccache(dir);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const port = await muteListener(t);
  const said: string[] = [];
  const t0 = Date.now();
  const out = compileCacheLines({ slot: 'slot1', checkout: path.join(dir, 'co'), platform: process.platform, env: { sccache: exe, dir: cache, gb: 10, ports: { '1': port } }, tmp: path.join(dir, 'tmp'), fresh: true, say: (s) => void said.push(s) });
  const took = Date.now() - t0;
  assert.deepEqual(out, [UNSET]);
  assert.equal(said.length, 1);
  assert.match(said[0]!, new RegExp(`WARNING: no sccache server could be had on port ${port} within 4 s`));
  assert.ok(took < 12000, `took ${took} ms: the caps are 3 s (stop), 4 s and 2 s`);
});

test('take: the server gets the slot\'s own temp folder, not the taker\'s (an agent session folder is deleted when the session ends)', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-tmp-', t);
  const exe = fakeSccache(dir);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const port = await freePort();
  stopAtEnd(t, exe, port);
  const slotTmp = path.join(dir, 'slots', 'slot1', 'sccache-tmp');
  const env: SlotCacheEnv = { sccache: exe, dir: cache, gb: 10, ports: { '1': port } };
  const take = (o: Partial<CompileCacheLinesInput>) => {
    const said: string[] = [];
    const out = compileCacheLines({ slot: 'slot1', checkout: path.join(dir, 'co'), platform: process.platform, env, tmp: slotTmp, say: (m) => void said.push(m), ...o });
    return { out, said };
  };
  // holder A's session folder is the TMPDIR its take ran with, and it is gone when its session ends
  const sessionA = path.join(dir, 'session-A');
  fs.mkdirSync(sessionA);
  const prev = process.env.TMPDIR;
  process.env.TMPDIR = sessionA;
  try {
    assert.ok(take({ fresh: true }).out.length > 0);
  } finally {
    if (prev === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prev;
  }
  assert.equal(fakeStats(exe, port)?.tmpdir, slotTmp, 'the server runs in the slot\'s folder whatever the taker\'s TMPDIR was');
  assert.ok(fs.statSync(slotTmp).isDirectory(), 'made');
  fs.rmSync(sessionA, { recursive: true });
  assert.ok(fs.existsSync(slotTmp), 'it outlives the session');
  // a server that an older version of take left behind with the deleted session's TMPDIR: the next take replaces it
  spawnSync(exe, ['--stop-server'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port) } });
  const gone = path.join(dir, 'session-gone');
  assert.equal(spawnSync(exe, ['--start-server'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port), SCCACHE_DIR: cache, TMPDIR: gone }, timeout: 5000 }).status, 0);
  assert.equal(fakeStats(exe, port)?.tmpdir, gone);
  assert.ok(take({ fresh: true }).out.length > 0);
  assert.equal(fakeStats(exe, port)?.tmpdir, slotTmp, 'a take stops the server of the holder before it and starts its own');
  // where does not stop a server a build may be running under
  fs.rmSync(slotTmp, { recursive: true });
  spawnSync(exe, ['--stop-server'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port) } });
  assert.equal(spawnSync(exe, ['--start-server'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port), SCCACHE_DIR: cache, TMPDIR: gone }, timeout: 5000 }).status, 0);
  assert.ok(take({}).out.length > 0);
  assert.equal(fakeStats(exe, port)?.tmpdir, gone, 'where leaves the running server');
  assert.ok(fs.existsSync(slotTmp), 'and still makes the folder');
});

test('take: a temp folder that cannot be made is no cache, warned; the folder is not exported to the build', () => {
  const said: string[] = [];
  const out = compileCacheLines({ slot: 'slot3', checkout: '/w/ffu-sandboxes/slot3/ffu', platform: 'linux', env: ENV, dirOk: () => true, sccacheOk: () => true, start: () => true, tmp: '/w/ffu-sandboxes/slot3/sccache-tmp', mkdir: () => { throw new Error('EACCES'); }, say: (m) => void said.push(m) });
  assert.deepEqual(out, [UNSET]);
  assert.match(said[0]!, /WARNING: the slot's compile cache temp folder \/w\/ffu-sandboxes\/slot3\/sccache-tmp cannot be made/);
  const l = lines({ tmp: '/w/ffu-sandboxes/slot3/sccache-tmp', mkdir: () => {} });
  assert.equal(l.started[0]!.env.TMPDIR, '/w/ffu-sandboxes/slot3/sccache-tmp');
  assert.equal(l.started[0]!.env.TMP, '/w/ffu-sandboxes/slot3/sccache-tmp');
  assert.equal(l.started[0]!.env.TEMP, '/w/ffu-sandboxes/slot3/sccache-tmp');
  assert.ok(!l.out.some((x) => /TMP|TEMP/.test(x)), 'the build keeps its own temp folder');
});

test('take stops the slot\'s server first, where does not; release and sweep stop it, with no port or no program nothing', () => {
  const stops: [string, number][] = [];
  const stop = (exe: string, port: number) => void stops.push([exe, port]);
  const a = lines({ fresh: true, stop });
  assert.deepEqual(stops, [['/w/tools/sccache-0.20.1/sccache', 4703]]);
  assert.ok(a.out.length > 0);
  stops.length = 0;
  lines({ stop });
  assert.deepEqual(stops, [], 'where');
  stopSlotServer({ slot: 'slot3', env: ENV, sccacheOk: () => true, stop });
  assert.deepEqual(stops, [['/w/tools/sccache-0.20.1/sccache', 4703]]);
  stops.length = 0;
  stopSlotServer({ slot: 'slot9', env: ENV, sccacheOk: () => true, stop });
  stopSlotServer({ slot: 'slot3', env: { dir: '/d' }, sccacheOk: () => true, stop });
  stopSlotServer({ slot: 'slot3', env: ENV, sccacheOk: () => false, stop });
  stopSlotServer({ slot: 'x', env: ENV, sccacheOk: () => true, stop });
  assert.deepEqual(stops, []);
});

test('release and sweep stop the slots\' servers (stopCacheServers), through the deps', () => {
  const stops: number[] = [];
  const d = { cache: { env: ENV, sccacheOk: () => true, stop: (_e: string, port: number) => void stops.push(port) } } as unknown as FfuSlotDeps;
  stopCacheServers(d, ['slot2', 'slot3', 'slot9']);
  assert.deepEqual(stops, [4702, 4703], 'slot9 has no port');
  stopCacheServers({} as FfuSlotDeps, ['slot2']);
});

test('stopSccacheServer stops a stand-in server and is quiet with none', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-stop-', t);
  const exe = fakeSccache(dir);
  const port = await fakeServer(t, exe, { SCCACHE_DIR: dir });
  assert.ok(fakeStats(exe, port)?.effective_cache_mode);
  stopSccacheServer(exe, port);
  assert.equal(fakeStats(exe, port)?.effective_cache_mode, null, 'gone');
  stopSccacheServer(exe, port);
  stopSccacheServer(path.join(dir, 'missing'), port);
});

test('probeCacheServer fails fast: a closed port, and a port that accepts and never answers, within the one second asked', async (t) => {
  const t0 = Date.now();
  assert.equal(probeCacheServer('http://127.0.0.1:9', 1000), false);
  assert.ok(Date.now() - t0 < 6000);
  const port = await muteListener(t);
  const t1 = Date.now();
  assert.equal(probeCacheServer(`http://127.0.0.1:${port}`, 400), false, 'a mute listener: the request is given up at the time asked');
  const took = Date.now() - t1;
  assert.ok(took < 5000, `took ${took} ms`);
  assert.equal(probeCacheServer(`http://127.0.0.1:${await answeringListener(t)}`, 2000), true, 'a listener that answers 200');
});


/**
 * A cache server stand-in in a process of its own (the probe blocks this process's event loop): /v1/health answers `health`, the
 * store's `<prefix>/.sccache_check` answers `check` (a status, or 'hang' for no answer); every request path is printed. Ends by itself after 30 s.
 */
async function cacheStandIn(t: { after: (f: () => void) => void }, health: number, check: number | 'hang'): Promise<{ url: string; paths: () => Promise<string[]> }> {
  const script = `const seen = [];
require('node:http').createServer((q, r) => {
  console.log(q.url);
  if (q.url === '/v1/health') { r.statusCode = ${health}; r.end('ok'); }
  else if (q.url.endsWith('/.sccache_check')) { if (${check === 'hang'}) return; r.statusCode = ${check === 'hang' ? 0 : check}; r.end('x'); }
  else { r.statusCode = 404; r.end('x'); }
}).listen(0, '127.0.0.1', function () { console.log('PORT ' + this.address().port); });
setTimeout(() => process.exit(0), 30000);`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => void child.kill());
  const got: string[] = [];
  let buf = '';
  const port = await new Promise<number>((resolve) => {
    child.stdout!.on('data', (b) => {
      buf += String(b);
      const lines = buf.split('\n');
      buf = lines.pop()!;
      for (const l of lines) {
        const m = /^PORT (\d+)$/.exec(l);
        if (m) resolve(Number(m[1]));
        else got.push(l);
      }
    });
  });
  // the child's lines arrive when this process's loop runs again (a spawnSync probe held it)
  return { url: `http://127.0.0.1:${port}`, paths: async () => (await new Promise((r) => setTimeout(r, 150)), got.slice()) };
}

test('probeCacheServer: /v1/health, then the store\'s <prefix>/.sccache_check as ci-actions does (2xx or 404 is a working store); a store that stalls or errors is no remote level, within the caps', async (t) => {
  const ok404 = await cacheStandIn(t, 200, 404);
  assert.equal(probeCacheServer(ok404.url), true);
  assert.deepEqual(await ok404.paths(), ['/v1/health', '/cache/Final-Factory_ffu/.sccache_check'], 'one try each, the store\'s path as sccache reads it');
  assert.equal(probeCacheServer((await cacheStandIn(t, 200, 200)).url), true, '2xx');
  assert.equal(probeCacheServer((await cacheStandIn(t, 200, 503)).url), false, 'the store errors');
  assert.equal(probeCacheServer((await cacheStandIn(t, 200, 403)).url), false, 'the store refuses');
  const down = await cacheStandIn(t, 500, 404);
  assert.equal(probeCacheServer(down.url), false, 'health not 2xx');
  assert.deepEqual(await down.paths(), ['/v1/health'], 'the store is not asked');
  const stalled = await cacheStandIn(t, 200, 'hang');
  const t0 = Date.now();
  assert.equal(probeCacheServer(stalled.url, 1000, 500), false, 'health answers, the store never does: given up at the time asked');
  const took = Date.now() - t0;
  assert.ok(took < 6000, `took ${took} ms`);
});

test('envLines puts the cache lines before the slot\'s own, and without them is what it was', () => {
  const plain = envLines('/w', 'slot3', '/w/cache/cargo', ['export R=1']);
  assert.equal(envLines('/w', 'slot3', '/w/cache/cargo', ['export R=1'], []), plain);
  const withCache = envLines('/w', 'slot3', '/w/cache/cargo', ['export R=1'], ['export RUSTC_WRAPPER=x']).split('\n');
  assert.deepEqual(withCache.slice(0, 2), ['export R=1', 'export RUSTC_WRAPPER=x']);
  assert.ok(withCache.includes("export FFU_SLOT='slot3'"));
});

test('realFfuSlotDeps carries the FF_* the daemon gave the agent into the take, which cacheLines reads', () => {
  const root = tmpDir('w7864-slots-');
  const cache = path.join(root, 'cache', 'sccache');
  fs.mkdirSync(cache, { recursive: true });
  const exe = path.join(root, 'sccache');
  fs.writeFileSync(exe, 'x');
  const d: FfuSlotDeps = { ...realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SCCACHE: exe, FF_COMPILE_CACHE_DIR: cache, FF_COMPILE_CACHE_GB: '4', FF_SCCACHE_SLOT_PORTS: '1:4701' }), say: () => {} };
  d.cache = { ...d.cache!, start: () => true };
  const l = cacheLines(d, 'slot1', '/w/cargo');
  assert.ok(l.includes(`export SCCACHE_DIR='${cache.replace(/\\/g, '/')}'`), l.join('\n'));
  assert.ok(l.includes(`export SCCACHE_CACHE_SIZE=${SLOT_CACHE_SIZE}`));
  assert.ok(l.includes('export SCCACHE_SERVER_PORT=4701'), 'the port the daemon gave the agent');
  assert.ok(l.some((x) => x.startsWith('export SCCACHE_BASEDIRS=') && x.includes(slotCheckout(root, 'slot1').replace(/\\/g, '/'))));
  const none = realFfuSlotDeps({ FF_WORKER_ROOT: root });
  assert.deepEqual(cacheLines(none, 'slot1'), [], 'an agent that started before the daemon set it, or a machine without the cache: nothing printed, as before the cache (w5616 ffuSlotLease)');
  const failing = { ...realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SCCACHE: exe, FF_COMPILE_CACHE_DIR: path.join(root, 'missing') }), say: () => {} };
  assert.deepEqual(cacheLines(failing, 'slot1'), [UNSET], 'configured but failing: the unset line, so nothing of an earlier take is left in the shell');
});

test('a Medium daemon-less deps (no cache field) adds nothing', () => {
  assert.deepEqual(cacheLines({ root: '/w' } as FfuSlotDeps, 'slot1'), []);
});

test('the config key is a per-machine choice, in the machine config and out of the baseline, and in exactly one list', () => {
  assert.ok((DAEMON_CHOICE_KEYS as readonly string[]).includes('compileCache'));
  assert.ok((NON_FEATURE_KEYS as readonly string[]).includes('compileCache'));
  assert.ok(!(FEATURE_KEYS as readonly string[]).includes('compileCache'));
  const cfg: Pick<DaemonConfig, 'compileCache'> = { compileCache: { url: 'http://h:1', gb: 5, off: false } };
  assert.equal(cfg.compileCache?.gb, 5);
});

test('the daemon reads daemon.json live, once a minute, and says a bad value once', () => {
  const root = tmpDir('w7864-daemon-');
  const file = path.join(root, 'daemon.json');
  fs.writeFileSync(file, JSON.stringify({ compileCache: { gb: 3 } }));
  const logs: string[] = [];
  let now = 1_000_000;
  const cfg = { root, configFile: file } as DaemonConfig;
  // no sccache placed under this root: nothing to change
  const src = compileCacheEnvSource(cfg, true, (l) => logs.push(l), () => now);
  assert.deepEqual(src(), []);
  assert.match(logs.join('\n'), /compile cache: no sccache: none there/);
  assert.deepEqual(compileCacheEnvSource(cfg, false, () => {}, () => now)(), [], 'a test daemon changes nothing');
  assert.deepEqual(compileCacheEnvSource({ ...cfg, root: undefined } as DaemonConfig, true, () => {}, () => now)(), [], 'no root');
  // off clears whatever is placed, and a bad url is named
  fs.writeFileSync(file, JSON.stringify({ compileCache: { off: true } }));
  assert.deepEqual(src(), [], 'kept for a minute');
  now += 61_000;
  assert.deepEqual(src(), COMPILE_CACHE_ENV.map((k) => [k, '']));
  fs.writeFileSync(file, JSON.stringify({ compileCache: { off: true, url: 'x y' } }));
  now += 61_000;
  src();
  now += 61_000;
  src();
  assert.equal(logs.filter((l) => /url "x y"/.test(l)).length, 1, 'said once');
});

test('wantedEnv carries the extra pairs; an empty wanted value is had by a runner that has no such name', () => {
  const extra: [string, string][] = [['FF_SCCACHE', '/s'], ['FF_COMPILE_CACHE_URL', '']];
  const want = wantedEnv('/t', 'darwin', extra);
  assert.deepEqual(want, [['TMPDIR', '/t'], ['DOTNET_EnableDiagnostics', '0'], ['FF_SCCACHE', '/s'], ['FF_COMPILE_CACHE_URL', '']]);
  assert.deepEqual(wantedEnv('/t', 'darwin'), [['TMPDIR', '/t'], ['DOTNET_EnableDiagnostics', '0']], 'none: as before');
  assert.equal(hasEnv(new Map([['TMPDIR', '/t'], ['DOTNET_EnableDiagnostics', '0'], ['FF_SCCACHE', '/s']]), want, 'darwin'), true);
  assert.equal(hasEnv(new Map([['TMPDIR', '/t'], ['DOTNET_EnableDiagnostics', '0'], ['FF_SCCACHE', '/s'], ['FF_COMPILE_CACHE_URL', 'http://old']]), want, 'darwin'), false, 'an address that was dropped is cleared');
  assert.equal(seenText(new Map([['TMPDIR', '/t'], ['DOTNET_EnableDiagnostics', '0']]), want, 'darwin'), 'FF_SCCACHE=(unset)');
  const win = withEnv('PATH=a\r\n', wantedEnv('V:\\t', 'win32', extra), 'win32');
  assert.match(win, /FF_SCCACHE=\/s\r\n/);
  assert.match(win, /FF_COMPILE_CACHE_URL=\r\n/);
  assert.ok(hasEnv(new Map([['ff_sccache', '/s'], ['TEMP', 'V:\\t'], ['TMP', 'V:\\t'], ['TMPDIR', 'V:\\t'], ['DOTNET_EnableDiagnostics', '0']]), wantedEnv('V:\\t', 'win32', extra), 'win32'), 'Windows names in any case');
});

test('compileCacheDropin: one Environment= line per pair, quoted, empty ones empty', () => {
  const t = compileCacheDropin([['FF_SCCACHE', '/home/b w/ffw/tools/sccache-0.20.1/sccache'], ['FF_COMPILE_CACHE_URL', '']]);
  assert.match(t, /^\[Service\]\nEnvironment="FF_SCCACHE=\/home\/b w\/ffw\/tools\/sccache-0\.20\.1\/sccache"\nEnvironment="FF_COMPILE_CACHE_URL="\n$/m);
  assert.equal(COMPILE_CACHE_DROPIN_NAME, 'ff-runner-compilecache.conf');
});

const R = '/home/b/ffw/ffu-runners/ffu-1';
const PAIRS: [string, string][] = [['FF_SCCACHE', '/home/b/ffw/tools/sccache-0.20.1/sccache'], ['FF_COMPILE_CACHE_DIR', '/home/b/ffw/cache/sccache'], ['FF_COMPILE_CACHE_GB', '10'], ['FF_COMPILE_CACHE_URL', '']];
const ENDED = '[2026-12-03 08:00:00Z INFO Terminal] WRITE LINE: 2026-12-03 08:00:00Z: Listening for Jobs\n';

function linux(o: { started?: Record<string, string | null> | undefined; pairs?: [string, string][]; mode?: 'off' | 'warn' | 'enforce'; ops?: boolean; held?: boolean; busy?: boolean } = {}) {
  const dropins = new Map<string, string>([[`ffu-1.service/${DROPIN_NAME}`, DROPIN]]);
  const calls: string[] = [];
  const logs: string[] = [];
  const heals: Record<string, HealMark[]> = {};
  const census: RunnerCensus = { listeners: [{ pid: 77, root: R, busy: !!o.busy }], workers: [], leftovers: [] };
  let now = Date.parse('2026-12-03T08:10:00Z');
  const d: RunnerUnitsDeps = {
    units: () => [{ unit: 'ffu-1.service', root: R }],
    readDropin: (u, n = DROPIN_NAME) => dropins.get(`${u}/${n}`),
    writeDropin: (u, t, n = DROPIN_NAME) => void dropins.set(`${u}/${n}`, t),
    systemctl: async (a) => (calls.push(a.join(' ')), a[0] === 'show' ? 'ActiveState=active\nResult=success\n' : ''),
    freeBytes: async () => 1e12,
    floorGB: () => 10,
    census: async () => census,
    diag: () => ENDED,
    paused: () => new Set(),
    log: (t) => void logs.push(t),
    now: () => now,
    compileEnv: () => o.pairs ?? PAIRS,
    startedEnv: (_pid, k) => (o.started === undefined ? undefined : (o.started[k] ?? null)),
    healMode: () => o.mode ?? 'enforce',
    ...(o.ops ? { opsRunner: () => true } : {}),
    ...(o.held ? { held: () => true } : {}),
    readHeals: () => heals,
    writeHeals: (h) => void Object.assign(heals, h),
  };
  const units = new RunnerUnits(d);
  return { units, dropins, calls, logs, tick: async (ms = 16 * 60_000) => (now += ms, units.tick()) };
}
const acts = (c: string[]) => c.filter((x) => !x.startsWith('show'));

test('Linux: each runner unit gets the compile cache drop-in with one daemon-reload, and nothing else of the unit changes', async () => {
  const w = linux({ started: { FF_SCCACHE: PAIRS[0]![1], FF_COMPILE_CACHE_DIR: PAIRS[1]![1], FF_COMPILE_CACHE_GB: '10' } });
  await w.units.tick();
  assert.equal(w.dropins.get(`ffu-1.service/${COMPILE_CACHE_DROPIN_NAME}`), compileCacheDropin(PAIRS));
  assert.equal(w.dropins.get(`ffu-1.service/${DROPIN_NAME}`), DROPIN);
  assert.ok(!w.dropins.has(`ffu-1.service/${TMPDIR_DROPIN_NAME}`), 'no temp folder drop-in without a tempDir dep');
  assert.deepEqual(acts(w.calls), ['daemon-reload']);
  assert.match(w.logs.join('\n'), /wrote ff-runner-compilecache\.conf \(the compile cache, w7864\)/);
  await w.tick();
  assert.deepEqual(acts(w.calls), ['daemon-reload'], 'written once; a listener that has it is left alone');
});

test('Linux: no pairs (sccache not placed) writes no drop-in and restarts nothing', async () => {
  const w = linux({ pairs: [], started: {} });
  await w.units.tick();
  await w.tick();
  assert.ok(![...w.dropins.keys()].some((k) => k.endsWith(COMPILE_CACHE_DROPIN_NAME)));
  assert.deepEqual(acts(w.calls), []);
});

test('Linux: an idle listener started without the compile cache is healed once under "enforce", never twice for one value', async () => {
  const w = linux({ started: {} });
  await w.units.tick();
  assert.deepEqual(acts(w.calls), ['daemon-reload', 'restart ffu-1.service']);
  assert.match(w.logs.at(-1)!, /idle listener pid 77 started with FF_SCCACHE=\(unset\), FF_COMPILE_CACHE_DIR=\(unset\), FF_COMPILE_CACHE_GB=\(unset\): restarted once for its compile cache environment \(w7864\)/);
  for (let i = 0; i < 4; i++) await w.tick();
  assert.deepEqual(acts(w.calls), ['daemon-reload', 'restart ffu-1.service'], 'still the same: left running');
  assert.equal(w.logs.filter((l) => /still started with .* after its restart for it/.test(l)).length, 1, 'said once');
});

test('Linux: "warn" only says it would restart, once; "off" says nothing; an unreadable environment, an ops runner, a hold and a busy listener are left alone', async () => {
  const warn = linux({ started: {}, mode: 'warn' });
  await warn.units.tick();
  await warn.tick();
  assert.deepEqual(acts(warn.calls), ['daemon-reload']);
  assert.equal(warn.logs.filter((l) => /would restart it once \(w7013, warn/.test(l)).length, 1);
  const off = linux({ started: {}, mode: 'off' });
  await off.units.tick();
  assert.deepEqual(acts(off.calls), ['daemon-reload']);
  assert.ok(!off.logs.some((l) => /would restart/.test(l)));
  for (const o of [{ started: undefined }, { started: {}, ops: true }, { started: {}, held: true }, { started: {}, busy: true }]) {
    const w = linux(o);
    await w.units.tick();
    await w.tick();
    assert.deepEqual(acts(w.calls), ['daemon-reload'], JSON.stringify(o));
  }
});

test('Linux: a changed value is a new heal, and an address taken away (off) clears the old one', async () => {
  const have: Record<string, string | null> = { FF_SCCACHE: PAIRS[0]![1], FF_COMPILE_CACHE_DIR: PAIRS[1]![1], FF_COMPILE_CACHE_GB: '10', FF_COMPILE_CACHE_URL: 'http://old:1' };
  const w = linux({ started: have });
  await w.units.tick();
  assert.deepEqual(acts(w.calls), ['daemon-reload', 'restart ffu-1.service'], 'the dropped address');
  assert.match(w.logs.at(-1)!, /started with FF_COMPILE_CACHE_URL=http:\/\/old:1/);
});

const reg = (t: { after: (f: () => void) => void }, name = 'ports.json') => {
  const file = path.join(tmpDir('w7864-ports-', t), name);
  return { file, r: portRegistry(file) };
};
const rk = (n: string) => runnerPortKey(`/w/ffu-runners/${n}`, 'linux');

test('port registry: a key gets the lowest free port of the pool, the same each time, and no two keys share one', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port(rk('ffu-1')), POOL_BASE);
  assert.equal(r.port(rk('ffu-2')), POOL_BASE + 1);
  assert.equal(r.port(rk('ffu-1')), POOL_BASE);
  assert.equal(portRegistry(file).port(rk('ffu-2')), POOL_BASE + 1, 'a registry made later over the same file');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).ports, { [rk('ffu-1')]: POOL_BASE, [rk('ffu-2')]: POOL_BASE + 1 });
  assert.ok(!fs.existsSync(`${file}.lock`), 'the lock is let go');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['ports.json'], 'no temp file left');
});

test('port registry: a runner that is stopped keeps its port, and a runner added later does not take it', (t) => {
  const { r } = reg(t);
  const first = ['ffu-1', 'ffu-2', 'ffu-3'].map((n) => r.port(rk(n))!);
  // ffu-2 is stopped (nobody asks for it) while ffu-4 is added and ffu-1 and ffu-3 are asked again
  assert.equal(r.port(rk('ffu-4')), POOL_BASE + 3, 'a new runner never takes a stopped one\'s port');
  assert.deepEqual([r.port(rk('ffu-1')), r.port(rk('ffu-3'))], [first[0], first[2]]);
  assert.equal(r.port(rk('ffu-2')), first[1], 'and when ffu-2 starts again it has its own');
  assert.equal(new Set([...first, r.port(rk('ffu-4'))]).size, 4);
});

test('port registry: ports do not shift when runners go, come or are listed in another order', (t) => {
  const { r } = reg(t);
  const names = ['ffu-3', 'ffu-1', 'ffu-2', 'ffu-5'];
  const before = Object.fromEntries(names.map((n) => [n, r.port(rk(n))!]));
  // ffu-1 goes (a runner removed) and the rest are asked in the reverse order: none moves
  for (const n of ['ffu-5', 'ffu-2', 'ffu-3']) assert.equal(r.port(rk(n)), before[n], n);
  // a runner that is added is given a port of its own at the lowest free one: none of the above
  const added = r.port(rk('ffu-0'))!;
  assert.ok(!Object.values(before).includes(added));
  assert.equal(added, POOL_BASE + 4);
});

test('port registry: two instances of FF Factory on one computer share the file, take turns and never get the same port', (t) => {
  const { file } = reg(t);
  const a = portRegistry(file);
  const b = portRegistry(file);
  const got: number[] = [];
  for (let i = 0; i < 6; i++) {
    got.push(a.port(`runner:/a/r${i}`)!, b.port(`runner:/b/r${i}`)!);
  }
  assert.equal(new Set(got).size, got.length);
  assert.ok(got.every((p) => p >= POOL_BASE && p < POOL_BASE + POOL_SPAN));
  assert.equal(b.port('runner:/a/r3'), a.port('runner:/a/r3'), 'a runner folder is one runner\'s whichever instance asks');
  assert.equal(a.port('runner:/b/r5'), b.port('runner:/b/r5'));
});

test('port registry: slot N of two instances (two worker roots) are two ports, and the same slot of one instance is the same port', (t) => {
  const { r } = reg(t);
  const one = slotPortsText('/home/b/ffw', [1, 2, 3, 4], r, 'linux');
  const two = slotPortsText('/home/b/ffw-two', [1, 2, 3, 4], r, 'linux');
  const ports = (x: string) => x.split(',').map((p) => Number(p.split(':')[1]));
  assert.deepEqual(one.split(',').map((p) => p.split(':')[0]), ['1', '2', '3', '4']);
  assert.equal(new Set([...ports(one), ...ports(two)]).size, 8);
  assert.equal(slotPortsText('/home/b/ffw', [1, 2, 3, 4], r, 'linux'), one, 'stable');
  assert.equal(slotPortsText('/home/b/ffw/', [2], r, 'linux'), one.split(',')[1], 'a trailing separator is the same root');
  // and none is a runner's
  const run = r.port(rk('ffu-1'))!;
  assert.ok(![...ports(one), ...ports(two)].includes(run));
  const none: PortRegistry = { port: () => undefined };
  assert.equal(slotPortsText('/w', [1, 2], none, 'linux'), '', 'no port, none said');
});

test('port registry: a key is spelled as the machine spells paths (Windows: case and separators do not make two)', () => {
  assert.equal(runnerPortKey('V:\\ffw\\ffu-runners\\ffu-A', 'win32'), runnerPortKey('v:/ffw/ffu-runners/ffu-a/', 'win32'));
  assert.notEqual(runnerPortKey('/w/ffu-A', 'linux'), runnerPortKey('/w/ffu-a', 'linux'));
  assert.equal(slotPortKey('V:\\ffw', 'slot1', 'win32'), slotPortKey('v:/ffw/', 'slot1', 'win32'));
  assert.notEqual(slotPortKey('/w', 'slot1', 'linux'), runnerPortKey('/w', 'linux'));
});

test('port registry: the file is cache/sccache-ports/ports.json (a locked folder) of the outermost worker root, a lone root has its own, FF_SCCACHE_PORTS_FILE overrides', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ports-roots-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // BEAST: <ffw> (a root.json), <ffw>/ben-factory/worker (a root.json) and <ffw>/math-factory/worker (a daemon folder only)
  const main = path.join(base, 'ffw');
  const ben = path.join(main, 'ben-factory', 'worker');
  const math = path.join(main, 'math-factory', 'worker');
  fs.mkdirSync(ben, { recursive: true });
  fs.mkdirSync(path.join(math, 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(main, 'root.json'), '{}');
  fs.writeFileSync(path.join(ben, 'root.json'), '{}');
  const want = path.join(main, 'cache', 'sccache-ports', 'ports.json');
  for (const root of [main, ben, math]) assert.equal(portRegistryFile(root, { env: {} }), want, root);
  // in a locked folder, so no fenced worker writes a port or takes the lock (a file directly in `cache` is writable under Seatbelt),
  // and not in the disk level's own folder, where sccache would count it a cache entry and evict it
  const dir = path.basename(path.dirname(want));
  assert.ok(path.dirname(path.dirname(want)).endsWith('cache') && sharedLockRel(false).includes(`cache/${dir}`) && dir !== 'sccache', dir);
  assert.ok(!(WORKER_CACHE_CHILDREN as readonly string[]).includes(dir) && !(SHARED_SEED_DIRS as readonly string[]).includes(dir));
  // a lone root, with other folders around it that are no root
  const lone = path.join(base, 'solo', 'ffw');
  fs.mkdirSync(lone, { recursive: true });
  fs.writeFileSync(path.join(lone, 'root.json'), '{}');
  assert.equal(portRegistryFile(lone, { env: {} }), path.join(lone, 'cache', 'sccache-ports', 'ports.json'));
  // never the account's home, whatever the OS
  assert.equal(portRegistryFile('F:\\ffw\\ben-factory\\worker', { platform: 'win32', env: {}, isRoot: (d) => d === 'F:\\ffw' }), 'F:\\ffw\\cache\\sccache-ports\\ports.json');
  assert.equal(portRegistryFile('F:\\ffw', { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\b\\AppData\\Local' }, isRoot: () => false }), 'F:\\ffw\\cache\\sccache-ports\\ports.json');
  assert.equal(portRegistryFile(undefined, { env: {} }), undefined);
  assert.equal(portRegistryFile(lone, { env: { FF_SCCACHE_PORTS_FILE: '/x/p.json' } }), '/x/p.json');
  // two instances through their own registry objects share the ports
  const a = portRegistry(portRegistryFile(ben, { env: {} })!);
  const b = portRegistry(portRegistryFile(math, { env: {} })!);
  assert.equal(a.port(slotPortKey(ben, 'slot1')), POOL_BASE);
  assert.equal(b.port(slotPortKey(math, 'slot1')), POOL_BASE + 1);
  assert.equal(a.port(slotPortKey(ben, 'slot1')), POOL_BASE);
});

test('port registry: a file that is not a registry is put aside and begun again; ports outside the pool and a port held twice are not trusted', (t) => {
  const bad = reg(t);
  fs.mkdirSync(path.dirname(bad.file), { recursive: true });
  fs.writeFileSync(bad.file, '{ not json');
  assert.equal(bad.r.port('k'), POOL_BASE);
  assert.ok(fs.readdirSync(path.dirname(bad.file)).some((f) => f.startsWith('ports.json.bad-')), 'the old one kept for a look');
  const odd = reg(t, 'odd.json');
  fs.writeFileSync(odd.file, JSON.stringify({ ports: { a: POOL_BASE, b: POOL_BASE, c: 80, d: POOL_BASE + POOL_SPAN, e: 'x', f: POOL_BASE + 1.5, g: POOL_BASE + 2 } }));
  assert.equal(odd.r.port('a'), POOL_BASE);
  assert.notEqual(odd.r.port('b'), POOL_BASE, 'the first holder of a port keeps it');
  assert.equal(odd.r.port('g'), POOL_BASE + 2);
  assert.equal(new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((k) => odd.r.port(k))).size, 7);
  const arr = reg(t, 'arr.json');
  fs.writeFileSync(arr.file, '[1,2]');
  assert.equal(arr.r.port('k'), POOL_BASE);
});

test('port registry: a full pool answers no port (the 701st), never one that is another\'s', (t) => {
  const { r } = reg(t);
  const all = Array.from({ length: POOL_SPAN - 1 }, (_, i) => r.port(`k${i}`));
  assert.equal(new Set(all).size, POOL_SPAN - 1, 'the pool less 4369');
  assert.ok(all.every((p) => p !== undefined));
  assert.equal(r.port('one-more'), undefined);
  assert.equal(r.port('k0'), POOL_BASE, 'a key it has is still answered');
});

test('port registry: a lock that is held answers no port in the wait it is given, and never throws; one that is stale is taken over', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, '');
  let now = Date.now();
  const waits: number[] = [];
  const held = portRegistry(file, { now: () => now, sleep: (ms) => (waits.push(ms), (now += ms)), lockWaitMs: 200 });
  assert.equal(held.port('new'), undefined, 'held by someone else for the whole wait');
  assert.ok(waits.length > 3 && waits.length < 40, 'it waited in small steps, then gave up');
  assert.equal(held.port('has'), POOL_BASE, 'a key it has needs no lock');
  assert.ok(fs.existsSync(lock), 'a lock that is not ours stays');
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lock, old, old);
  assert.equal(portRegistry(file).port('new'), POOL_BASE + 1, 'a dead process\'s lock is taken over');
  assert.ok(!fs.existsSync(lock));
});

test('port registry: a stale lock is moved aside before it is removed, and a lock another process made meanwhile is not deleted', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, '');
  // the stale look sees an old lock, but what is there by the time it is moved is a fresh one (another process took the
  // stale one over and made its own): it is put back, and the wait gives up
  const real = fs.statSync;
  let first = true;
  t.mock.method(fs, 'statSync', ((f: fs.PathLike, ...a: unknown[]) => {
    if (first && String(f) === lock) {
      first = false;
      return { mtimeMs: 0 } as fs.Stats;
    }
    return (real as (...x: unknown[]) => unknown)(f, ...a);
  }) as typeof fs.statSync);
  let now = Date.now();
  const raced = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 });
  assert.equal(raced.port('new'), undefined, 'the fresh lock is another\'s');
  assert.ok(fs.existsSync(lock), 'and still there');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.stale-')), [], 'nothing left aside');
  t.mock.restoreAll();
  // a truly stale one is gone with nothing left aside
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lock, old, old);
  assert.equal(portRegistry(file).port('new'), POOL_BASE + 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['ports.json']);
});

test('port registry: a file that cannot be read at all gives no port and is not renamed or replaced; the new file is on disk before its rename', (t) => {
  const { r, file } = reg(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(file); // reading a directory fails with EISDIR, not ENOENT, and not a parse failure
  assert.equal(r.port('k'), undefined);
  assert.ok(fs.statSync(file).isDirectory(), 'left as it was');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.bad-')), [], 'nothing put aside');
  fs.rmdirSync(file);
  const order: string[] = [];
  const sync = fs.fsyncSync;
  const rename = fs.renameSync;
  t.mock.method(fs, 'fsyncSync', ((fd: number) => (order.push('fsync'), sync(fd))) as typeof fs.fsyncSync);
  t.mock.method(fs, 'renameSync', ((a: fs.PathLike, b: fs.PathLike) => (order.push('rename'), rename(a, b))) as typeof fs.renameSync);
  assert.equal(r.port('k'), POOL_BASE);
  assert.deepEqual(order, ['fsync', 'rename']);
});

test('port registry: an unwritable place answers no port and does not throw', (t) => {
  const dir = tmpDir('w7864-ports-', t);
  fs.writeFileSync(path.join(dir, 'file'), 'x');
  assert.equal(portRegistry(path.join(dir, 'file', 'sub', 'p.json')).port('k'), undefined, 'a folder that cannot be made');
});

test('port registry: several processes allocating at once (real lock): every key one port, no port twice, the same answer in each', async (t) => {
  const dir = tmpDir('w7864-ports-mp-', t);
  const file = path.join(dir, 'p.json');
  const script = path.join(dir, 'alloc.mjs');
  fs.writeFileSync(script, `import { portRegistry } from ${JSON.stringify(pathToFileURL(path.resolve('machine/compileCachePorts.ts')).href)};\nconst r = portRegistry(process.argv[2]);\nconsole.log(JSON.stringify(process.argv.slice(3).map((k) => [k, r.port(k)])));\n`);
  const shared = ['runner:/s/a', 'runner:/s/b', 'slot:/s:slot1'];
  const runs = Array.from({ length: 8 }, (_, i) => new Promise<[string, number][]>((res, rej) => {
    const c = spawn(process.execPath, [script, file, ...shared, `runner:/own/${i}`, `slot:/own${i}:slot1`], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    c.stdout.on('data', (b) => (out += b));
    c.on('error', rej);
    c.on('close', (code) => (code === 0 ? res(JSON.parse(out)) : rej(new Error(`exit ${code}`))));
  }));
  const all = (await Promise.all(runs)).flat();
  const byKey = new Map<string, Set<number>>();
  for (const [k, p] of all) byKey.set(k, (byKey.get(k) ?? new Set()).add(p));
  assert.ok([...byKey.values()].every((s) => s.size === 1 && !s.has(undefined as unknown as number)), 'one port per key in every process');
  const ports = [...byKey.values()].map((s) => [...s][0]!);
  assert.equal(new Set(ports).size, ports.length, 'no two keys one port');
  assert.equal(ports.length, 3 + 16);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).ports).length, 19);
});

test('withRunnerPort adds the runner\'s port to the pairs; the cleared ones of off clear it; no pairs, no port', (t) => {
  const { r } = reg(t);
  const roots = ['/w/ffu-runners/ffu-1', '/w/ffu-runners/ffu-2'];
  assert.deepEqual(withRunnerPort(PAIRS, roots[1]!, r, 'linux').at(-1), ['FF_SCCACHE_PORT', String(POOL_BASE)]);
  assert.deepEqual(withRunnerPort(PAIRS, roots[0]!, r, 'linux').at(-1), ['FF_SCCACHE_PORT', String(POOL_BASE + 1)], 'the order they are asked in, not their place in a list');
  assert.deepEqual(withRunnerPort(PAIRS, roots[0]!, r, 'linux').slice(0, 4), PAIRS);
  assert.deepEqual(withRunnerPort(COMPILE_CACHE_ENV.map((k) => [k, '']), roots[0]!, r, 'linux').at(-1), ['FF_SCCACHE_PORT', ''], 'off clears it');
  assert.deepEqual(withRunnerPort([], roots[0]!, r, 'linux'), []);
  assert.deepEqual(withRunnerPort(PAIRS, '/x', { port: () => undefined }, 'linux'), PAIRS, 'no port to give: the runner keeps the one it has');
});

test('Linux: the units of a machine get different FF_SCCACHE_PORT in their drop-ins, and a unit added or gone moves none', async (t) => {
  const { r } = reg(t);
  const dropins = new Map<string, string>();
  let roots = ['/home/b/ffw/ffu-runners/ffu-2', '/home/b/ffw/ffu-runners/ffu-1'];
  const unitOf = (root: string) => `${path.basename(root)}.service`;
  const d: RunnerUnitsDeps = {
    units: () => roots.map((root) => ({ unit: unitOf(root), root })),
    readDropin: (u, n = DROPIN_NAME) => dropins.get(`${u}/${n}`),
    writeDropin: (u, t, n = DROPIN_NAME) => void dropins.set(`${u}/${n}`, t),
    systemctl: async (a) => (a[0] === 'show' ? 'ActiveState=active\nResult=success\n' : ''),
    freeBytes: async () => 1e12,
    floorGB: () => 10,
    census: async () => ({ listeners: [], workers: [], leftovers: [] }),
    diag: () => ENDED,
    paused: () => new Set(),
    log: () => {},
    now: () => Date.parse('2026-12-03T08:10:00Z'),
    compileEnv: (root) => withRunnerPort(PAIRS, root, r, 'linux'),
  };
  const units = new RunnerUnits(d);
  await units.tick();
  const portOf = (u: string) => /FF_SCCACHE_PORT=(\d+)/.exec(dropins.get(`${u}/${COMPILE_CACHE_DROPIN_NAME}`) ?? '')?.[1];
  const p2 = portOf('ffu-2.service');
  const p1 = portOf('ffu-1.service');
  assert.ok(p1 && p2 && p1 !== p2);
  roots = ['/home/b/ffw/ffu-runners/ffu-0', '/home/b/ffw/ffu-runners/ffu-1'];
  await new RunnerUnits(d).tick();
  assert.equal(portOf('ffu-1.service'), p1, 'a runner before it went, one after it came: its port the same');
  assert.notEqual(portOf('ffu-0.service'), p1);
  assert.notEqual(portOf('ffu-0.service'), p2, 'and not the one the gone runner had');
  assert.equal(portOf('ffu-2.service'), p2, 'its drop-in is not touched');
});

test('RunnerEnv: each runner is written its own FF_SCCACHE_PORT from the machine\'s registry, and one that comes or goes moves none', async (t) => {
  const { r } = reg(t);
  const names = new Set(['ffu-b', 'ffu-a', 'ffu-c']);
  const written = new Map<string, [string, string][]>();
  const d: RunnerEnvDeps = {
    platform: 'win32',
    runners: async () => [...names].map((n) => ({ name: n, root: `V:\\ffw\\ffu-runners\\${n}` })),
    owns: (root) => !root.endsWith('ffu-a'), // another instance's: not this daemon's to write
    tempDir: (x) => `${x.root}\\_tmp`,
    configured: async () => new Map(),
    configure: async (x, want) => void written.set(x.name, want),
    current: async () => true,
    restart: async () => {},
    alive: async () => true,
    start: async () => 'x',
    census: async () => ({ listeners: [], workers: [], leftovers: [] }),
    diag: () => undefined,
    paused: () => new Set(),
    held: () => false,
    opsRunner: () => false,
    readState: () => undefined,
    writeState: () => {},
    log: () => {},
    now: () => 1_000_000,
    extraEnv: (x) => withRunnerPort(PAIRS, x.root, r, 'win32'),
  };
  await new RunnerEnv(d).tick();
  const port = (n: string) => written.get(n)?.find(([k]) => k === 'FF_SCCACHE_PORT')?.[1];
  assert.deepEqual([...written.keys()].sort(), ['ffu-b', 'ffu-c']);
  const [b, c] = [port('ffu-b'), port('ffu-c')];
  assert.ok(b && c && b !== c);
  names.delete('ffu-b');
  names.add('ffu-d');
  written.clear();
  await new RunnerEnv(d).tick();
  assert.equal(port('ffu-c'), c, 'ffu-c did not move when ffu-b went and ffu-d came');
  assert.ok(port('ffu-d') && port('ffu-d') !== b && port('ffu-d') !== c, 'ffu-d has its own, not the gone runner\'s');
});

for (const platform of ['darwin', 'win32'] as const) {
  test(`RunnerEnv (${platform}): an idle listener that has its temp folder and lacks only the compile cache's names is not restarted under runnerEnvHeal "warn"; "enforce" restarts it once`, async (t) => {
    const { r } = reg(t);
    const root = platform === 'win32' ? 'V:\\ffw\\ffu-runners\\ffu-x' : '/Users/b/ffu-x';
    const tmp = platform === 'win32' ? `${root}\\_tmp` : `${root}/_tmp`;
    for (const [mode, baseHas, restarts] of [['warn', true, 0], ['enforce', true, 1], ['warn', false, 1]] as const) {
      const did: string[] = [];
      let census: RunnerCensus = { listeners: [{ pid: 7, root: platform === 'win32' ? root.replace(/\\/g, '/') : root, busy: false }], workers: [], leftovers: [] };
      let state: RunnerEnvState | undefined;
      let now = 1_000_000;
      const extra = withRunnerPort(PAIRS, root, r, platform);
      const d: RunnerEnvDeps = {
        platform,
        runners: async () => [{ name: 'ffu-x', root, ...(platform === 'darwin' ? { plist: '/p.plist' } : {}) }],
        tempDir: () => tmp,
        // the configuration already holds everything wanted: the configure pass was before
        configured: async () => new Map(wantedEnv(tmp, platform, extra)),
        configure: async () => void did.push('configure'),
        // the listener has the temp folder's names (or not, the control) and never the FF_* names
        current: async (_r, _pid, want) => (want.some(([k]) => k.startsWith('FF_')) ? false : baseHas),
        seen: async () => 'no FF_SCCACHE',
        healMode: () => mode,
        restart: async (_r, pid) => {
          did.push(`restart ${pid}`);
          census = { listeners: [], workers: [], leftovers: [] };
        },
        alive: async () => true,
        start: async () => 'x',
        census: async () => census,
        diag: () => undefined,
        paused: () => new Set(),
        held: () => false,
        opsRunner: () => false,
        readState: () => (state ? JSON.parse(JSON.stringify(state)) : undefined),
        writeState: (x) => void (state = JSON.parse(JSON.stringify(x))),
        log: () => {},
        now: () => now,
        extraEnv: () => extra,
      };
      const env = new RunnerEnv(d);
      for (let i = 0; i < 4; i++) {
        await env.tick();
        now += 60_000;
      }
      assert.deepEqual(did.filter((x) => x.startsWith('restart')).length, restarts, `${mode}, temp folder ${baseHas ? 'present' : 'missing'}: ${did.join()}`);
    }
  });
}

test('RunnerEnv (win32, current() by mtime): a runner whose .env held the temp folder and gets only the compile cache\'s names written is not restarted under "warn" (the rollout, and a moved runner on the first pass after the daemon restarts); a .env without the temp folder still has its one restart', async (t) => {
  const { r } = reg(t);
  const root = 'V:\\ffw\\ffu-runners\\ffu-x';
  const tmp = `${root}\\_tmp`;
  for (const [mode, hadBase, restarts] of [['warn', true, 0], ['enforce', true, 1], ['warn', false, 1]] as const) {
    const did: string[] = [];
    let census: RunnerCensus = { listeners: [{ pid: 7, root: root.replace(/\\/g, '/'), busy: false }], workers: [], leftovers: [] };
    let state: RunnerEnvState | undefined;
    let now = 1_000_000;
    let have = new Map(hadBase ? wantedEnv(tmp, 'win32') : []);
    let written = false;
    const extra = withRunnerPort(PAIRS, root, r, 'win32');
    const d: RunnerEnvDeps = {
      platform: 'win32',
      runners: async () => [{ name: 'ffu-x', root }],
      tempDir: () => tmp,
      configured: async () => have,
      configure: async (_r, want) => {
        did.push('configure');
        have = new Map(want);
        written = true;
      },
      // Windows: whether .env changed after the listener started, whatever names are asked about: true until the write, false after it
      current: async () => !written && hadBase,
      seen: async () => 'no FF_SCCACHE',
      healMode: () => mode,
      restart: async (_r, pid) => {
        did.push(`restart ${pid}`);
        census = { listeners: [], workers: [], leftovers: [] };
      },
      alive: async () => true,
      start: async () => 'x',
      census: async () => census,
      diag: () => undefined,
      paused: () => new Set(),
      held: () => false,
      opsRunner: () => false,
      readState: () => (state ? JSON.parse(JSON.stringify(state)) : undefined),
      writeState: (x) => void (state = JSON.parse(JSON.stringify(x))),
      log: () => {},
      now: () => now,
      extraEnv: () => extra,
    };
    const env = new RunnerEnv(d);
    for (let i = 0; i < 4; i++) {
      await env.tick();
      now += 60_000;
    }
    assert.equal(did.filter((x) => x.startsWith('restart')).length, restarts, `${mode}, .env ${hadBase ? 'held' : 'lacked'} the temp folder: ${did.join()}`);
    if (hadBase) assert.equal(state?.done['ffu-x'], undefined, '`done` is only for a restart RunnerEnv made for the temp folder: a listener known to have it is not marked');
  }
});

test('compileCacheCargoEnv: CI\'s CARGO_PROFILE_DEV_DEBUG when absent, a setting replaces it, and a name take sets itself, sccache does not hash or that is no CARGO_* name is left out and named', () => {
  assert.deepEqual(compileCacheCargoEnv(undefined), { env: { ...COMPILE_CACHE_CI_CARGO_ENV } });
  assert.deepEqual(compileCacheCargoEnv({}).env, COMPILE_CACHE_CI_CARGO_ENV);
  assert.deepEqual(compileCacheCargoEnv({ cargoEnv: null }).env, COMPILE_CACHE_CI_CARGO_ENV);
  assert.deepEqual(compileCacheCargoEnv({ cargoEnv: { CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_DEV_OPT_LEVEL: '1' } }), { env: { CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_DEV_OPT_LEVEL: '1' } });
  assert.deepEqual(compileCacheCargoEnv({ cargoEnv: {} }), { env: {} }, 'an empty object: none, not the default');
  for (const [k, v] of [['CARGO_HOME', '/x'], ['CARGO_INCREMENTAL', '1'], ['CARGO_TARGET_DIR', 'x'], ['CARGO_MAKEFLAGS', 'x'], ['CARGO_BUILD_JOBS', '2'], ['CARGO_REGISTRIES_X_TOKEN', 'x'], ['CARGO_TERM_COLOR', 'always'], ['cargo_x', '1'], ['RUSTFLAGS', 'x'], ['CARGO_X', 5], ['CARGO_X', 'a\nb']] as const) {
    const r = compileCacheCargoEnv({ cargoEnv: { [k]: v, CARGO_PROFILE_DEV_LTO: 'off' } });
    // CARGO_TERM_COLOR is hashed by sccache, so a machine may name it (CI does not): it is only not in the default
    if (k === 'CARGO_TERM_COLOR') {
      assert.equal(r.problem, undefined);
      continue;
    }
    assert.deepEqual(r.env, { CARGO_PROFILE_DEV_LTO: 'off' }, `${k} is left out, the rest kept`);
    assert.ok(r.problem && r.problem.includes(k), String(r.problem));
  }
  for (const bad of [[1], 'x', 5]) assert.match(compileCacheCargoEnv({ cargoEnv: bad }).problem!, /not an object/);
  assert.deepEqual(compileCacheCargoEnv({ cargoEnv: [1] }).env, COMPILE_CACHE_CI_CARGO_ENV, 'not an object: the default');
  assert.equal(cargoVarUnhashed('CARGO_PKG_NAME'), false, 'every other CARGO_* is hashed');
  // compileCacheEnv says it, once per look, with the other settings' problems
  const why: string[] = [];
  compileCacheEnv('/w', { cargoEnv: { CARGO_HOME: '/x' } }, 'linux', { ...OK, why: (w) => why.push(w) });
  assert.match(why.join('\n'), /compileCache: cargoEnv CARGO_HOME is set by take/);
  // and the agents' environment carries it as JSON, which take reads (daemon.ts)
  assert.deepEqual(slotCacheEnv({ FF_COMPILE_CACHE_CARGO_ENV: '{"CARGO_PROFILE_DEV_DEBUG":"0"}' }).cargoEnv, { CARGO_PROFILE_DEV_DEBUG: '0' });
  assert.deepEqual(slotCacheEnv({ FF_COMPILE_CACHE_CARGO_ENV: '{}' }).cargoEnv, {});
  assert.deepEqual(slotCacheEnv({ FF_COMPILE_CACHE_CARGO_ENV: '{"CARGO_HOME":"/x"}' }).cargoEnv, {}, 'the same validation');
  for (const x of ['not json', '', 'null', '[1]']) assert.deepEqual(slotCacheEnv({ FF_COMPILE_CACHE_CARGO_ENV: x }).cargoEnv, x === 'null' || x === '[1]' ? COMPILE_CACHE_CI_CARGO_ENV : undefined, JSON.stringify(x));
});

test('ciCargoEnv: CI\'s check job env is the same on every platform, the linker flag too (a job-level variable the Windows leg has as well; it only acts on a Linux x86_64 target)', () => {
  const ci = { CARGO_PROFILE_DEV_DEBUG: 'line-tables-only', CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: '-C link-arg=-Wl,--compress-debug-sections=zlib' };
  assert.deepEqual(COMPILE_CACHE_CI_CARGO_ENV, ci, 'exactly the values ffu ci.yml has');
  assert.deepEqual(ciCargoEnv(), ci);
  assert.notEqual(ciCargoEnv(), COMPILE_CACHE_CI_CARGO_ENV, 'a copy');
  assert.deepEqual([...COMPILE_CACHE_CI_CARGO_NAMES], Object.keys(ci));
  assert.deepEqual(compileCacheCargoEnv(undefined).env, ci);
  assert.deepEqual(compileCacheCargoEnv({ cargoEnv: null }).env, ci);
  assert.deepEqual(compileCacheCargoEnv({ cargoEnv: { CARGO_PROFILE_DEV_LTO: 'off' } }).env, { CARGO_PROFILE_DEV_LTO: 'off' }, 'a setting replaces the default whole');
  // the variable is hashed by sccache (CARGO_*), so the slot must have it for the key to be CI's
  assert.equal(cargoVarUnhashed('CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS'), false);
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const o = lines({ platform, env: { ...ENV, url: 'http://h:1' } }).out;
    assert.ok(o.includes('export CARGO_PROFILE_DEV_DEBUG=line-tables-only'), `${platform}\n${o.join('\n')}`);
    assert.ok(o.some((l) => l === "export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS='-C link-arg=-Wl,--compress-debug-sections=zlib'"), `${platform}\n${o.join('\n')}`);
    assert.equal(lines({ platform, env: { ...ENV, sccache: '/s', dir: '' } }).out[0], UNSET, `${platform}: configured, not set up: unset names both`);
  }
});

test('take: the cargoEnv names are exported after the cache lines, only with the cache on, and the server is not given them; none set up: they are unset', () => {
  const { out, started } = lines({ env: { ...ENV, cargoEnv: { CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_DEV_LTO: 'off' } } });
  assert.deepEqual(out.slice(-2), ['export CARGO_PROFILE_DEV_DEBUG=0', 'export CARGO_PROFILE_DEV_LTO=off']);
  assert.ok(!Object.keys(started[0]!.env).some((k) => k.startsWith('CARGO_')), 'the server\'s environment is the cache\'s, the build\'s CARGO_* are the client\'s');
  assert.equal(lines({ env: { ...ENV, cargoEnv: {} } }).out.length, 9, 'an empty cargoEnv exports none');
  // no cache set up, on any path: the unset line names RUSTC_WRAPPER, every SCCACHE_* name and the cargoEnv names (a configured one and CI's)
  const custom = { sccache: '/s', cargoEnv: { CARGO_PROFILE_DEV_LTO: 'off' } };
  for (const o of [lines({ env: custom }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv }, slot: 'main' }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv }, sccacheOk: () => false }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv }, dirOk: () => false }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv, ports: {} } }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv }, start: () => false })]) {
    assert.equal(o.out.length, 1);
    const names = o.out[0]!.replace(/^unset /, '').split(' ');
    for (const n of ['RUSTC_WRAPPER', ...SLOT_SCCACHE_NAMES, 'CARGO_PROFILE_DEV_LTO', ...Object.keys(COMPILE_CACHE_CI_CARGO_ENV)]) assert.ok(names.includes(n), `${n} in ${o.out[0]}`);
  }
  // everything a take that sets the cache up exports is in what an unset one clears
  const web = lines({ env: { ...ENV, url: 'http://h:1', cargoEnv: custom.cargoEnv } }).out;
  const cleared = new Set<string>(['RUSTC_WRAPPER', ...SLOT_SCCACHE_NAMES, 'CARGO_PROFILE_DEV_LTO']);
  for (const l of web) assert.ok(cleared.has(/^export (\w+)=/.exec(l)![1]!), l);
});

test('CARGO_* parity with CI: what a slot exports that sccache hashes is exactly CARGO_HOME, CARGO_INCREMENTAL and COMPILE_CACHE_CI_CARGO_ENV; CARGO_HOME is a base dir; CARGO_TERM_COLOR is not exported; none of it with no cache', () => {
  const cargoHome = '/w/cache/cargo';
  const cacheOn = lines({ cargoHome, env: { ...ENV, url: 'http://h:1' } }).out;
  const all = envLines('/w', 'slot3', cargoHome, [], cacheOn).split('\n');
  const names = all.flatMap((l) => /^export (CARGO_\w+)=/.exec(l)?.[1] ?? []);
  assert.deepEqual(names.filter((n) => !cargoVarUnhashed(n)).sort(), ['CARGO_HOME', 'CARGO_INCREMENTAL', ...Object.keys(COMPILE_CACHE_CI_CARGO_ENV)].sort());
  for (const [k, v] of Object.entries(COMPILE_CACHE_CI_CARGO_ENV)) assert.ok(all.some((l) => l.startsWith(`export ${k}=`) && l.slice(`export ${k}=`.length).replace(/^'|'$/g, '') === v), `${k}=${v}`);
  assert.ok(!all.some((l) => l.includes('CARGO_TERM_COLOR')), 'CI\'s CARGO_TERM_COLOR is hashed too, but ffu #1639 drops it from the workflow; a worker\'s terminal is its own');
  assert.ok(all.includes(`export CARGO_HOME='${cargoHome}'`) || all.includes(`export CARGO_HOME=${cargoHome}`), all.join('\n'));
  assert.ok(cacheOn.some((l) => l.startsWith('export SCCACHE_BASEDIRS=') && l.includes(cargoHome)), 'CARGO_HOME is a base dir: its value in the key is stripped of it');
  assert.equal(COMPILE_CACHE_CI_CARGO_ENV.CARGO_PROFILE_DEV_DEBUG, 'line-tables-only');
  // no cache: nothing of it exported (CARGO_HOME and CARGO_INCREMENTAL are the slot's own, as before the cache)
  const off = envLines('/w', 'slot3', cargoHome, [], lines({ env: { sccache: '/s' } }).out).split('\n');
  assert.ok(!off.some((l) => l.startsWith('export CARGO_PROFILE_DEV_DEBUG')));
  assert.ok(off.some((l) => l.startsWith('unset RUSTC_WRAPPER ') && l.includes('CARGO_PROFILE_DEV_DEBUG')));
});

test('port registry: 4369 (epmd) is never given, and a runner or slot\'s key that was read before keeps its port when a read fails now; a key never seen has none', (t) => {
  const { r, file } = reg(t);
  const all = Array.from({ length: POOL_SPAN - 1 }, (_, i) => r.port(`k${i}`));
  assert.ok(!all.includes(4369), 'skipped');
  assert.equal(all[69], 4370, 'the one after 4368 is 4370');
  assert.equal(new Set(all).size, POOL_SPAN - 1);
  assert.equal(r.port('one-more'), undefined, 'the pool less the reserved port is full');
  const kept = portRegistry(file).port('k3');
  assert.equal(kept, POOL_BASE + 3);
  // a registry that read its key once answers it while the file cannot be read (a sharing violation while it is renamed in) ...
  const mine = portRegistry(file);
  assert.equal(mine.port('k5'), POOL_BASE + 5);
  const text = fs.readFileSync(file, 'utf8');
  fs.rmSync(file);
  fs.mkdirSync(file); // reading a directory fails with EISDIR
  assert.equal(mine.port('k5'), POOL_BASE + 5, 'the last known port, not none');
  assert.equal(mine.port('never-seen'), undefined);
  fs.rmdirSync(file);
  // ... and while the lock is held by someone else with the file lacking the key (a file replaced by an empty one)
  fs.writeFileSync(file, JSON.stringify({ ports: {} }));
  fs.writeFileSync(`${file}.lock`, '');
  let now = Date.now();
  const held = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 });
  assert.equal(held.port('k5'), undefined, 'a registry that never knew it');
  fs.writeFileSync(file, text);
  assert.equal(held.port('k5'), POOL_BASE + 5);
  fs.writeFileSync(file, JSON.stringify({ ports: {} }));
  assert.equal(held.port('k5'), POOL_BASE + 5, 'the lock cannot be had and the file says none: the last known one');
});

test('withRunnerPort: with the cache on and no port to give the FF_SCCACHE_PORT pair is left out, so the runner keeps its own; off still clears it', () => {
  assert.deepEqual(withRunnerPort(PAIRS, '/x', { port: () => undefined }, 'linux').some(([k]) => k === 'FF_SCCACHE_PORT'), false);
  assert.deepEqual(withRunnerPort(COMPILE_CACHE_ENV.map((k) => [k, '']), '/x', { port: () => undefined }, 'linux').at(-1), ['FF_SCCACHE_PORT', '']);
});

const slotsOf = (...ids: string[]) => ids.map((id, i) => ({ id, port: 4701 + i, checkout: `/w/${id}/ffu`, tmp: `/w/${id}/sccache-tmp` }));

function tripper(o: { restartOk?: boolean } = {}) {
  const log: string[] = [];
  const calls: string[] = [];
  const st = { now: 1_000_000, url: 'http://c:1' as string | undefined, remote: new Set(['slot1', 'slot2']), healthy: false, restartOk: o.restartOk ?? true, gate: undefined as Promise<void> | undefined };
  const b = new CacheBreaker({
    url: () => st.url,
    slots: () => slotsOf('slot1', 'slot2', 'slot3'),
    // slot3 has no server of its own; slot1 and slot2 have one, with the remote level while they are in st.remote
    inspect: async (s) => (s.id === 'slot3' ? undefined : { remote: st.remote.has(s.id), basedirs: [s.checkout] }),
    health: async (u) => {
      calls.push(`health ${u}`);
      await st.gate;
      return st.healthy;
    },
    restartLocal: async (s, basedirs) => {
      calls.push(`restart ${s.id} ${basedirs.join()}`);
      if (st.restartOk) st.remote.delete(s.id);
      return st.restartOk;
    },
    log: (l) => void log.push(l),
    now: () => st.now,
  });
  const tick = async (ms = BREAKER_EVERY_MS) => {
    st.now += ms;
    await b.tick();
  };
  return { b, st, log, calls, tick };
}

test('breaker: the cache server\'s health is asked every look while a slot server has the remote level; one failure trips nothing, the second restarts each such server local-only with one log line', async () => {
  assert.deepEqual([BREAKER_EVERY_MS, BREAKER_FAILS, BREAKER_CONNECT_MS, BREAKER_TOTAL_MS], [5000, 2, 1000, 2000]);
  const { b, st, log, calls, tick } = tripper();
  await tick();
  assert.deepEqual(calls, ['health http://c:1']);
  assert.equal(b.failures, 1);
  assert.deepEqual(log, []);
  await tick();
  assert.deepEqual(calls.slice(1), ['health http://c:1', 'restart slot1 /w/slot1/ffu', 'restart slot2 /w/slot2/ffu'], 'the same base dirs each server has, never slot3 (no server) ');
  assert.equal(log.length, 1, 'one line per trip');
  assert.match(log[0]!, /http:\/\/c:1 did not answer 2 health checks in a row: slot1, slot2 on the local level alone until the next ffu-slot take after it answers \(w7864\)/);
  assert.deepEqual([...st.remote], []);
  // nothing has the remote level now: no probe, no line, and the cache server being down is nobody's business
  calls.length = 0;
  await tick();
  await tick();
  assert.deepEqual(calls, []);
  assert.equal(log.length, 1);
});

test('breaker: a health answer resets the count; a server that has the remote level again (a client restarted it from its shell) is tripped at once while the cache server is still down', async () => {
  const { b, st, log, calls, tick } = tripper();
  await tick();
  st.healthy = true;
  await tick();
  assert.equal(b.failures, 0);
  st.healthy = false;
  await tick();
  assert.equal(b.failures, 1, 'one failure after an answer is one');
  assert.deepEqual(log, []);
  await tick();
  assert.equal(log.length, 1);
  calls.length = 0;
  st.remote.add('slot2'); // a client's `sccache --start-server` from a shell that still exports the WebDAV variables
  await tick();
  assert.deepEqual(calls, ['health http://c:1', 'restart slot2 /w/slot2/ffu'], 'the count is kept, so no wait for two more');
  assert.equal(log.length, 2);
  assert.match(log[1]!, /: slot2 on the local level alone/);
});

test('breaker: no address, nothing to ask; failures from a long time back are not two in a row; a restart that fails is said once per slot until the cache server answers', async () => {
  const a = tripper();
  a.st.url = undefined;
  await a.tick();
  await a.tick();
  assert.deepEqual(a.calls, [], 'no compileCache.url: no remote level, nothing to look at');
  const { b, st, log, calls, tick } = tripper();
  await tick();
  assert.equal(b.failures, 1);
  await tick(BREAKER_EVERY_MS * 5);
  assert.equal(b.failures, 1, 'the earlier failure was too long ago to count');
  assert.deepEqual(log, []);
  const f = tripper({ restartOk: false });
  await f.tick();
  await f.tick();
  await f.tick();
  assert.equal(f.log.filter((l) => /slot1: could not start its server again on the local level alone/.test(l)).length, 1, 'said once');
  assert.equal(f.log.filter((l) => /slot2: could not start/.test(l)).length, 1);
  assert.equal(f.log.filter((l) => /did not answer/.test(l)).length, 0, 'no trip line when none was restarted');
  assert.equal(f.calls.filter((c) => c.startsWith('restart slot1')).length, 2, 'but it is tried again at each look');
  f.st.healthy = true;
  await f.tick();
  f.st.healthy = false;
  await f.tick();
  await f.tick();
  assert.equal(f.log.filter((l) => /slot1: could not start/.test(l)).length, 2, 'said again after the cache server answered');
  void st;
  void calls;
});

test('breaker: a look still running is not started again, and one that throws is said once and never throws', async () => {
  const { b, st, calls } = tripper();
  let release!: () => void;
  st.gate = new Promise<void>((r) => (release = r));
  const first = b.tick();
  await b.tick(); // returns at once: busy
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, ['health http://c:1']);
  release();
  await first;
  assert.equal(b.failures, 1);
  const log: string[] = [];
  const bad = new CacheBreaker({ url: () => 'http://c:1', slots: () => { throw new Error('boom'); }, inspect: async () => undefined, health: async () => true, restartLocal: async () => true, log: (l) => void log.push(l) });
  await bad.tick();
  await bad.tick();
  assert.deepEqual(log, ['compile cache breaker: boom (w7864)']);
});

test('healthAnswers: a 2xx answers; a 503, a closed port and a port that accepts and never answers do not, the last within the total asked', async (t) => {
  assert.equal(await healthAnswers(`http://127.0.0.1:${await answeringListener(t)}`), true);
  assert.equal(await healthAnswers((await cacheStandIn(t, 503, 404)).url), false, 'a server that is up and unwell');
  assert.equal(await healthAnswers((await cacheStandIn(t, 204, 404)).url + '/'), true, 'a trailing slash is not two');
  assert.equal(await healthAnswers(`http://127.0.0.1:${await freePort()}`), false);
  assert.equal(await healthAnswers('http://127.0.0.1:1x'), false, 'an address that does not parse');
  // the store behind the health endpoint: GET <url>/cache/<prefix>/.sccache_check, any HTTP code answers, a stall or refusal fails
  const ok = await cacheStandIn(t, 200, 404);
  assert.equal(await healthAnswers(ok.url), true, 'a store with no such file (404) works');
  assert.deepEqual(await ok.paths(), ['/v1/health', `/cache/${COMPILE_CACHE_KEY_PREFIX}/.sccache_check`], 'health first, then the store');
  assert.equal(await healthAnswers((await cacheStandIn(t, 200, 500)).url), true, 'any HTTP code from the store counts as answering');
  const stalled = await cacheStandIn(t, 200, 'hang');
  const t2 = Date.now();
  assert.equal(await healthAnswers(stalled.url, 300, 700), false, 'health up, store stalled');
  assert.ok(Date.now() - t2 < 3000, 'within the total of the store request');
  const down = await cacheStandIn(t, 503, 404);
  await healthAnswers(down.url);
  assert.deepEqual(await down.paths(), ['/v1/health'], 'a health that fails ends it: the store is not asked');
  const mute = `http://127.0.0.1:${await muteListener(t)}`;
  const t0 = Date.now();
  assert.equal(await healthAnswers(mute, 300, 700), false);
  const took = Date.now() - t0;
  assert.ok(took >= 600 && took < 3000, `${took} ms for a total of 700`);
  const t1 = Date.now();
  assert.equal(await healthAnswers(mute), false);
  assert.ok(Date.now() - t1 < 4000, 'the default total is 2 s');
  assert.equal(await listening(await freePort()), false);
  assert.equal(await listening(Number(new URL(mute).port)), true);
});

const sccacheChain = { SCCACHE_MULTILEVEL_CHAIN: 'disk,webdav', SCCACHE_BASEDIRS: '/w/slot1/ffu:/w/cache/cargo' };

test('realBreakerDeps (stand-in program): a server is the slot\'s with the remote level when it is ReadOnly, holds the slot\'s checkout among its base dirs and says Multi-level; nothing listening, another\'s and a ReadWrite one are not found, and no server is started', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-breaker-', t);
  const exe = fakeSccache(dir);
  const d = realBreakerDeps({ sccache: () => exe, dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} });
  const slot = (port: number, id = 'slot1') => ({ id, port, checkout: `/w/${id}/ffu`, tmp: path.join(dir, `tmp-${id}`) });
  const remote = await fakeServer(t, exe, { SCCACHE_DIR: dir, ...sccacheChain });
  assert.deepEqual(await d.inspect(slot(remote)), { remote: true, basedirs: ['/w/slot1/ffu', '/w/cache/cargo'] });
  const local = await fakeServer(t, exe, { SCCACHE_DIR: dir, SCCACHE_BASEDIRS: sccacheChain.SCCACHE_BASEDIRS });
  assert.deepEqual(await d.inspect(slot(local)), { remote: false, basedirs: ['/w/slot1/ffu', '/w/cache/cargo'] });
  assert.equal(await d.inspect(slot(remote, 'slot2')), undefined, 'another slot\'s checkout: not this slot\'s server');
  const rw = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadWrite', ...sccacheChain });
  assert.equal(await d.inspect(slot(rw)), undefined, 'a runner\'s READ_WRITE server on the port is not left to the breaker');
  const free = await freePort();
  assert.equal(await d.inspect(slot(free)), undefined);
  assert.equal(await listening(free), false, 'asking started nothing');
  assert.equal(await realBreakerDeps({ sccache: () => undefined, dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} }).inspect(slot(remote)), undefined, 'no sccache placed');
  assert.equal(d.url(), 'http://c:1');
  assert.equal(realBreakerDeps({ sccache: () => exe, dir: () => undefined, url: () => 'http://c:1', slots: () => [], log: () => {} }).url(), undefined, 'the cache off: nothing to watch');
});

test('realBreakerDeps (stand-in program): restartLocal starts the server again on the same port, local level only, with the same base dirs and the slot\'s temp folder, and leaves the marker; one that does not start leaves none', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-breaker-', t);
  const exe = fakeSccache(dir);
  const tmp = path.join(dir, 'slot1', 'sccache-tmp');
  const d = realBreakerDeps({ sccache: () => exe, dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} });
  const port = await fakeServer(t, exe, { SCCACHE_DIR: dir, ...sccacheChain });
  const slot = { id: 'slot1', port, checkout: '/w/slot1/ffu', tmp };
  const before = await d.inspect(slot);
  assert.equal(before?.remote, true);
  assert.equal(await d.restartLocal(slot, before!.basedirs), true);
  const after = await d.inspect(slot);
  assert.deepEqual(after, { remote: false, basedirs: ['/w/slot1/ffu', '/w/cache/cargo'] }, 'the same port, the same base dirs, no remote level');
  assert.equal(fakeStats(exe, port)?.effective_cache_mode, 'ReadOnly');
  assert.equal(fakeStats(exe, port)?.tmpdir, tmp, 'the slot\'s own temp folder, not the daemon\'s');
  assert.ok(fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)), 'the marker the next take reads');
  // the next take's own check (the local level, this slot's folder and base dirs) accepts what the breaker left
  assert.equal(slotServerOk(exe, slotEnv(dir, port, { SCCACHE_BASEDIRS: sccacheChain.SCCACHE_BASEDIRS })), true);
  assert.deepEqual(fs.readdirSync(tmp), [REMOTE_TRIPPED_FILE]);
  // a program that starts nothing: false, and no marker
  const dead = { id: 'slot2', port: await freePort(), checkout: '/w/slot2/ffu', tmp: path.join(dir, 'slot2', 'sccache-tmp') };
  const broken = realBreakerDeps({ sccache: () => path.join(dir, 'no-such-sccache'), dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} });
  assert.equal(await broken.restartLocal(dead, ['/w/slot2/ffu']), false);
  assert.ok(!fs.existsSync(path.join(dead.tmp, REMOTE_TRIPPED_FILE)));
});

test('the async start, check and stop (the breaker\'s path) do what the sync ones do and leave the event loop running while a program takes its time', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-async-', t);
  const exe = fakeSccache(dir);
  const port = await freePort();
  stopAtEnd(t, exe, port);
  const env = slotEnv(dir, port);
  assert.equal(await slotServerOkAsync(exe, env), false, 'nothing there');
  assert.equal(await startSccacheServerAsync(exe, env), true);
  assert.equal(slotServerOk(exe, env), true, 'a server the sync check accepts');
  assert.equal(await slotServerOkAsync(exe, env), true);
  assert.equal(await slotServerOkAsync(exe, slotEnv(path.join(dir, 'elsewhere'), port)), false, 'not this slot\'s folder');
  await stopSccacheServerAsync(exe, port);
  assert.equal(await listening(port), false, 'stopped');
  // a program that never returns: killed at the cap, and this process went on meanwhile (a spawnSync would have held every timer)
  let ticks = 0;
  const iv = setInterval(() => ticks++, 50);
  const t0 = Date.now();
  assert.equal(await startSccacheServerAsync(exe, { ...slotEnv(dir, await freePort()), FAKE_MODE: 'hang' }, 600), false);
  clearInterval(iv);
  const took = Date.now() - t0;
  assert.ok(took >= 500 && took < 3000, `${took} ms for a cap of 600`);
  assert.ok(ticks >= 6, `${ticks} timer ticks while it ran`);
  assert.equal(await startSccacheServerAsync(path.join(dir, 'no-such-sccache'), env), false, 'no program');
});

test('take brings the remote level back once the cache server answers again (the marker the breaker left), where does not touch the server; while it does not answer, the local-only server is kept and the marker stays', () => {
  const dir = tmpDir('w7864-rearm-');
  const tmp = path.join(dir, 'sccache-tmp');
  fs.mkdirSync(tmp);
  const marker = path.join(tmp, REMOTE_TRIPPED_FILE);
  const web = { ...ENV, url: 'http://192.168.1.5:8791' };
  const calls: string[] = [];
  const starts: Record<string, string>[] = [];
  const o = (extra: Partial<CompileCacheLinesInput>) => lines({ env: web, tmp, holder: 'A', stop: (_e, port) => void calls.push(`stop ${port}`), check: () => (calls.push('check'), true), start: (_e, env) => (starts.push(env), true), ...extra });
  const reset = () => {
    calls.length = 0;
    starts.length = 0;
    fs.writeFileSync(path.join(tmp, 'server-holder'), 'A');
    fs.writeFileSync(marker, 'tripped');
  };
  reset();
  const r = o({ fresh: true });
  assert.deepEqual(calls, ['stop 4703'], 'take: the local-only server is stopped without being asked whether it is the holder\'s');
  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.SCCACHE_MULTILEVEL_CHAIN, 'disk,webdav', 'and started again with the remote level');
  assert.ok(r.out.includes('export SCCACHE_MULTILEVEL_CHAIN=disk,webdav'));
  assert.ok(!fs.existsSync(marker), 'the marker is gone: it is not done again');
  // the next take finds no marker: the holder's working server is left
  calls.length = 0;
  o({ fresh: true });
  assert.deepEqual(calls, ['check'], 'take keeps its holder\'s working server');
  // where never stops or starts a server for the remote level (one may be mid-compile): while the marker stands it prints the local level alone, the level that server has
  reset();
  const w = o({ fresh: false });
  assert.deepEqual(calls, [], 'where stops nothing');
  assert.ok(starts.every((e) => !e.SCCACHE_MULTILEVEL_CHAIN), 'and starts nothing with the remote level');
  assert.ok(!w.out.some((l) => l.includes('WEBDAV') || l.includes('MULTILEVEL')), 'and prints no remote level');
  assert.ok(fs.existsSync(marker), 'the marker stays for the next take');
  // the cache server does not answer: local lines, the holder's local-only server kept (take: the check passes, nothing stopped or started), the marker stays
  reset();
  const down = o({ fresh: true, probe: () => false });
  assert.deepEqual(calls, ['check']);
  assert.equal(starts.length, 0);
  assert.ok(!down.out.some((l) => l.includes('WEBDAV')));
  assert.ok(fs.existsSync(marker));
  reset();
  o({ fresh: false, probe: () => false });
  assert.deepEqual(calls, [], 'where stops nothing');
  assert.ok(fs.existsSync(marker));
  // the cache server answers but the server will not start with the level: the local level alone, once, and the marker stays for the next look
  reset();
  const fails = o({ fresh: true, check: () => false, start: (_e, env) => (starts.push(env), !env.SCCACHE_MULTILEVEL_CHAIN) });
  assert.equal(starts.length, 2);
  assert.ok(!fails.out.some((l) => l.includes('WEBDAV')));
  assert.ok(fs.existsSync(marker));
  // no marker, no stop for where
  fs.rmSync(marker);
  calls.length = 0;
  o({ fresh: false });
  assert.deepEqual(calls, []);
});

/**
 * A Windows runner as the daemon sees it: .env has an mtime that every write of it moves (the compile cache's FF_* lines too),
 * the listener a start time, and current() compares the two as the real one does; startedAfter() answers for the stamp of when the
 * temp lines last changed. `busyAtFirst`: the listener is busy for the first pass (the FF_* write), idle after.
 */
async function winRunner(t: import('node:test').TestContext, o: { mode: 'warn' | 'enforce'; haveTemp: boolean; haveFF: boolean; listenerStart: number; envMtime: number; tempAt?: number; done?: boolean; busyAtFirst?: boolean; stamps?: boolean; noCache?: boolean; startReadThrowsOnce?: boolean; startReadNothingOnce?: boolean; listenerMissingAtFirst?: boolean; startReadNeverWorks?: boolean }) {
  const { r } = reg(t);
  const root = 'V:\\ffw\\ffu-runners\\ffu-x';
  const tmp = `${root}\\_tmp`;
  const extra = o.noCache ? [] : withRunnerPort(PAIRS, root, r, 'win32');
  const did: string[] = [];
  let busy = o.busyAtFirst ?? false;
  const listener = { pid: 7, root: root.replace(/\\/g, '/'), busy };
  let census: RunnerCensus = { listeners: o.listenerMissingAtFirst ? [] : [listener], workers: [], leftovers: [] };
  let state: RunnerEnvState | undefined = o.tempAt !== undefined || o.done ? { restarting: [], done: o.done ? { 'ffu-x': tmp } : {}, ...(o.tempAt !== undefined ? { tempAt: { 'ffu-x': o.tempAt } } : {}) } : undefined;
  let now = 1_000_000;
  let envMtime = o.envMtime;
  let reads = 0;
  const logs: string[] = [];
  let have = new Map([...(o.haveTemp ? wantedEnv(tmp, 'win32') : []), ...(o.haveFF ? extra : [])]);
  const d: RunnerEnvDeps = {
    platform: 'win32',
    runners: async () => [{ name: 'ffu-x', root }],
    tempDir: () => tmp,
    configured: async () => have,
    configure: async (_r, want) => {
      did.push('configure');
      have = new Map(want);
      envMtime = now;
    },
    current: async () => o.listenerStart > envMtime,
    ...(o.stamps === false
      ? {}
      : {
          startedAfter: async (_r: EnvRunner, _pid: number, at: number) => {
            reads++;
            if (o.startReadThrowsOnce && reads === 1) throw new Error('powershell timed out');
            if (o.startReadNothingOnce && reads === 1) return undefined;
            if (o.startReadNeverWorks) return undefined;
            return o.listenerStart > at;
          },
          envChangedAt: async () => envMtime,
        }),
    seen: async () => 'no FF_SCCACHE',
    healMode: () => o.mode,
    restart: async (_r, pid) => {
      did.push(`restart ${pid}`);
      census = { listeners: [], workers: [], leftovers: [] };
    },
    alive: async () => true,
    start: async () => 'x',
    census: async () => census,
    diag: () => undefined,
    paused: () => new Set(),
    held: () => false,
    opsRunner: () => false,
    readState: () => (state ? JSON.parse(JSON.stringify(state)) : undefined),
    writeState: (x) => void (state = JSON.parse(JSON.stringify(x))),
    log: (l) => void logs.push(l),
    now: () => now,
    extraEnv: () => extra,
  };
  const env = new RunnerEnv(d);
  for (let i = 0; i < 5; i++) {
    await env.tick();
    now += 60_000;
    busy = false;
    census = { ...census, listeners: [{ ...(census.listeners[0] ?? listener), busy }] };
  }
  return { did, logs, state: () => state, restarts: did.filter((x) => x.startsWith('restart')).length, tmp, mtime: () => envMtime };
}

test('RunnerEnv (win32): the FF_* write moves .env\'s mtime but not the stamp of the temp lines: a listener busy at the write and idle after is not restarted for the temp folder under "warn"; truly new temp lines and an older listener still have their one restart; the idle case is as before', async (t) => {
  // the listener started (500k) after the temp lines were written (400k, the stamp) and .env was last written at 400k
  const had = { mode: 'warn' as const, haveTemp: true, haveFF: false, listenerStart: 500_000, envMtime: 400_000 };
  const busy = await winRunner(t, { ...had, busyAtFirst: true });
  assert.equal(busy.restarts, 0, `busy at the FF_* write, then idle: ${busy.did.join()}`);
  assert.ok(busy.did.includes('configure'), 'the compile cache\'s names are written');
  assert.ok(busy.mtime() > 400_000, 'and .env is newer than the listener now');
  assert.deepEqual(busy.state()?.tempAt, { 'ffu-x': 400_000 }, 'the stamp is .env\'s mtime of before the FF_* write (the temp lines did not change: the write does not stamp)');
  const idle = await winRunner(t, { ...had });
  assert.equal(idle.restarts, 0, `idle at the write (unchanged): ${idle.did.join()}`);
  // the stamp alone: the FF_* lines were written long ago by a daemon that never marked done, the listener is newer than the temp lines
  const stamped = await winRunner(t, { ...had, haveFF: true, envMtime: 600_000, tempAt: 400_000 });
  assert.equal(stamped.restarts, 0, `a stamp older than the listener: ${stamped.did.join()}`);
  assert.deepEqual(stamped.did, [], 'and nothing is written');
  // no stamp and .env already newer than the listener (nothing says the listener has the temp lines, as on main): the first restart, once
  const unstamped = await winRunner(t, { ...had, haveFF: true, envMtime: 600_000 });
  assert.equal(unstamped.restarts, 1, `no stamp, .env newer than the listener: ${unstamped.did.join()}`);
  assert.equal(unstamped.state()?.tempAt?.['ffu-x'], 600_000, 'stamped with .env\'s mtime, which is what main decided by');
  // the temp lines truly new, the listener older: written (and stamped), the one restart is pending, as without the compile cache
  const fresh = await winRunner(t, { mode: 'warn', haveTemp: false, haveFF: false, listenerStart: 100_000, envMtime: 50_000 });
  assert.equal(fresh.restarts, 1, `temp lines new, listener older: ${fresh.did.join()}`);
  assert.equal(fresh.state()?.tempAt?.['ffu-x'], 1_000_000, 'stamped when the temp lines changed');
  const freshBusy = await winRunner(t, { mode: 'warn', haveTemp: false, haveFF: false, listenerStart: 100_000, envMtime: 50_000, busyAtFirst: true });
  assert.equal(freshBusy.restarts, 1, `busy at the write, idle after: ${freshBusy.did.join()}`);
  // a listener that started after the new temp lines were written (by hand, or the daemon\'s earlier restart) is not asked again: the stamp is when they changed
  const after = await winRunner(t, { mode: 'warn', haveTemp: false, haveFF: false, listenerStart: 5_000_000, envMtime: 50_000 });
  assert.equal(after.restarts, 0, `${after.did.join()}`);
  // no startedAfter (a program that cannot read start times): the mtime rule alone, as before
  const plain = await winRunner(t, { ...had, busyAtFirst: true, stamps: false });
  assert.equal(plain.restarts, 0, `${plain.did.join()}`);
  // enforce: the listener lacks FF_*, which is a heal: restarted once, never for the temp folder's first restart too
  const enforce = await winRunner(t, { ...had, mode: 'enforce', busyAtFirst: true });
  assert.equal(enforce.restarts, 1, enforce.did.join());
});

test('RunnerEnv (win32), warn, five passes, .env with the temp lines written at 400k and the listener started at 500k, nothing done: no restart however the pre-write check goes, and one for temp lines that are truly new (as on main)', async (t) => {
  const base = { mode: 'warn' as const, haveTemp: true, haveFF: false, listenerStart: 500_000, envMtime: 400_000 };
  const none = await winRunner(t, { ...base, noCache: true });
  assert.equal(none.restarts, 0, `no cache: ${none.did.join()}`);
  const fine = await winRunner(t, base);
  assert.equal(fine.restarts, 0, `cache, every read fine: ${fine.did.join()}`);
  assert.ok(fine.did.includes('configure'));
  assert.equal(fine.state()?.tempAt?.['ffu-x'], 400_000, 'stamped with .env\'s mtime before the FF_* write moved it');
  for (const [what, o] of [['the start-time read throws once at the write pass', { startReadThrowsOnce: true }], ['the start-time read answers nothing once', { startReadNothingOnce: true }]] as const) {
    const w = await winRunner(t, { ...base, ...o });
    assert.equal(w.restarts, 0, `${what}: ${w.did.join()}`);
    assert.ok(w.did.includes('configure'), `${what}: the names are written once it can be told`);
    assert.equal(w.did.indexOf('configure'), 0, w.did.join());
  }
  const missing = await winRunner(t, { ...base, listenerMissingAtFirst: true });
  assert.equal(missing.restarts, 0, `the listener missing from the census at the write pass: ${missing.did.join()}`);
  // undecided on the pass: .env is left as it is (no FF_* write, so no new mtime) and the wait is logged once an hour, not each pass
  const never = await winRunner(t, { ...base, startReadNeverWorks: true });
  assert.equal(never.restarts, 0, never.did.join());
  assert.deepEqual(never.did, [], 'nothing written');
  assert.equal(never.mtime(), 400_000, '.env untouched');
  assert.equal(never.logs.filter((l) => l.includes('could not tell')).length, 1, never.logs.join('\n'));
  // truly new temp lines and an older listener: the one restart, as on main
  const fresh = await winRunner(t, { mode: 'warn', haveTemp: false, haveFF: false, listenerStart: 100_000, envMtime: 50_000 });
  assert.equal(fresh.restarts, 1, `${fresh.did.join()}`);
});

/**
 * One runner for nine passes under "warn" with the daemon restarted after the fourth (a new RunnerEnv over the state as it was
 * saved): its .env/plist holds the temp folder's lines, the listener has them and lacks the compile cache's FF_* names (the idle
 * Mac runner the daemon never restarted, or the Windows runner whose listener started after the temp lines were written at 400k).
 * `fail`: the listener's environment/start-time reads (current(), startedAfter()) that fail, by call index (a throw on even
 * indices, nothing on odd), `lose`: the saves that do not happen (writeState throws), by call index, `hookAt`: the pass before which
 * the ci-park hook install (w7315) writes the runner's .env and calls recheck() (win32: the mtime moves past the listener's start).
 */
async function nineWarnPasses(t: import('node:test').TestContext, o: { platform: 'win32' | 'darwin'; older?: boolean; fail?: (n: number) => boolean; lose?: (n: number) => boolean; hookAt?: number }): Promise<{ restarts: number; wrote: number }> {
  const { r } = reg(t);
  const root = o.platform === 'win32' ? 'V:\\ffw\\ffu-runners\\ffu-x' : '/Users/b/ffu-x';
  const tmp = o.platform === 'win32' ? `${root}\\_tmp` : `${root}/_tmp`;
  const extra = withRunnerPort(PAIRS, root, r, o.platform);
  const keys = new Set(wantedEnv(tmp, o.platform).map(([k]) => k));
  const listenerStart = o.older ? 100_000 : 500_000;
  let envMtime = 400_000;
  let now = 1_000_000;
  let have = new Map(wantedEnv(tmp, o.platform));
  let census: RunnerCensus = { listeners: [{ pid: 7, root: o.platform === 'win32' ? root.replace(/\\/g, '/') : root, busy: false }], workers: [], leftovers: [] };
  let saved: RunnerEnvState | undefined;
  let reads = 0;
  let writes = 0;
  let wrote = 0;
  let restarts = 0;
  const ask = (answer: () => boolean): boolean | undefined => {
    const n = reads++;
    if (o.fail?.(n)) {
      if (n % 2 === 0) throw new Error('launchctl/powershell failed');
      return undefined;
    }
    return answer();
  };
  const d: RunnerEnvDeps = {
    platform: o.platform,
    runners: async () => [{ name: 'ffu-x', root, ...(o.platform === 'darwin' ? { plist: '/p.plist' } : {}) }],
    tempDir: () => tmp,
    configured: async () => have,
    configure: async (_r, want) => {
      wrote++;
      have = new Map(want);
      envMtime = now;
    },
    current: async (_r, _pid, want) => ask(() => (o.platform === 'win32' ? listenerStart > envMtime : want.every(([k]) => keys.has(k)) && !o.older)),
    ...(o.platform === 'win32'
      ? { startedAfter: async (_r: EnvRunner, _pid: number, at: number) => ask(() => listenerStart > at), envChangedAt: async () => envMtime }
      : {}),
    seen: async () => 'no FF_SCCACHE',
    healMode: () => 'warn',
    restart: async () => {
      restarts++;
      census = { listeners: [], workers: [], leftovers: [] };
    },
    alive: async () => true,
    start: async () => 'x',
    census: async () => census,
    diag: () => undefined,
    paused: () => new Set(),
    held: () => false,
    opsRunner: () => false,
    readState: () => (saved ? JSON.parse(JSON.stringify(saved)) : undefined),
    writeState: (x) => {
      if (o.lose?.(writes++)) throw new Error('disk full');
      saved = JSON.parse(JSON.stringify(x));
    },
    log: () => {},
    now: () => now,
    extraEnv: () => extra,
  };
  let env = new RunnerEnv(d);
  for (let i = 0; i < 9; i++) {
    if (i === 4) env = new RunnerEnv(d); // the daemon restarts: only what was saved is left
    if (i === o.hookAt) {
      envMtime = now;
      env.recheck(root);
    }
    await env.tick();
    now += 60_000;
  }
  return { restarts, wrote };
}

test('RunnerEnv (win32), warn: the ci-park hook install writes .env after the compile cache did, and recheck() makes it the first restart, once, as on main', async (t) => {
  // temp lines at 400k, listener started at 500k, no FF_*, nothing done, no stamp: quiet until the hook writes .env at the third pass
  const hook = await nineWarnPasses(t, { platform: 'win32', hookAt: 2 });
  assert.equal(hook.restarts, 1, 'the .env change after recheck() is the first restart, which warn does too');
  // the hook install coming after the daemon restarted, or with the saves lost, is the same
  assert.equal((await nineWarnPasses(t, { platform: 'win32', hookAt: 5 })).restarts, 1, 'after the daemon restart');
  assert.equal((await nineWarnPasses(t, { platform: 'win32', hookAt: 2, lose: (n) => n === 0 })).restarts, 1, 'the first save lost');
  assert.equal((await nineWarnPasses(t, { platform: 'win32', hookAt: 2, older: true })).restarts, 1, 'a listener older than the temp lines');
});

/**
 * Two Windows runners under "warn" (temp lines in .env at 400k, listeners started at 500k, no FF_* names yet), nine passes, the
 * daemon restarted before the fifth. `hook`: the pass before which the ci-park hook install writes runner B's .env and calls
 * recheck(B) (what daemon.ts passes), `empty`: the passes on which the compile cache offers no names (the sccache is not placed
 * for a moment). Returns the restarts of each runner.
 */
async function twoRunnerPasses(t: import('node:test').TestContext, o: { hook?: number; empty?: (n: number) => boolean; restartAt?: number }): Promise<{ a: number; b: number }> {
  const { r: ports } = reg(t);
  const names = ['ffu-a', 'ffu-b'];
  const root = (n: string) => `V:\\ffw\\ffu-runners\\${n}`;
  const tmp = (n: string) => `${root(n)}\\_tmp`;
  const mtime = new Map(names.map((n) => [n, 400_000]));
  const have = new Map(names.map((n) => [n, new Map(wantedEnv(tmp(n), 'win32'))]));
  let census: RunnerCensus = { listeners: names.map((n, i) => ({ pid: 7 + i, root: root(n).replace(/\\/g, '/'), busy: false })), workers: [], leftovers: [] };
  const restarts = new Map(names.map((n) => [n, 0]));
  let saved: RunnerEnvState | undefined;
  let now = 1_000_000;
  let pass = 0;
  const at = (r: EnvRunner) => r.name;
  const d: RunnerEnvDeps = {
    platform: 'win32',
    runners: async () => names.map((n) => ({ name: n, root: root(n) })),
    tempDir: (r) => tmp(r.name),
    configured: async (r) => have.get(at(r)),
    configure: async (r, want) => {
      have.set(at(r), new Map(want));
      mtime.set(at(r), now);
    },
    current: async (r) => 500_000 > mtime.get(at(r))!,
    startedAfter: async (_r, _pid, stamp) => 500_000 > stamp,
    envChangedAt: async (r) => mtime.get(at(r)),
    seen: async () => 'no FF_SCCACHE',
    healMode: () => 'warn',
    restart: async (r, pid) => {
      restarts.set(at(r), restarts.get(at(r))! + 1);
      census = { ...census, listeners: census.listeners.filter((l) => l.pid !== pid) };
    },
    alive: async () => true,
    start: async () => 'x',
    census: async () => census,
    diag: () => undefined,
    paused: () => new Set(),
    held: () => false,
    opsRunner: () => false,
    readState: () => (saved ? JSON.parse(JSON.stringify(saved)) : undefined),
    writeState: (x) => void (saved = JSON.parse(JSON.stringify(x))),
    log: () => {},
    now: () => now,
    extraEnv: (r) => (o.empty?.(pass) ? [] : withRunnerPort(PAIRS, r.root, ports, 'win32')),
  };
  let env = new RunnerEnv(d);
  for (pass = 0; pass < 9; pass++) {
    if (pass === (o.restartAt ?? 4)) env = new RunnerEnv(d);
    if (pass === o.hook) {
      mtime.set('ffu-b', now);
      env.recheck(root('ffu-b'));
    }
    await env.tick();
    now += 60_000;
  }
  return { a: restarts.get('ffu-a')!, b: restarts.get('ffu-b')! };
}

test('RunnerEnv (win32), warn, two runners: the hook install writes only B\'s .env and recheck(B) is B\'s first restart, never A\'s (A\'s mtime moved only by the FF_* write)', async (t) => {
  assert.deepEqual(await twoRunnerPasses(t, {}), { a: 0, b: 0 }, 'nothing happens without the hook');
  assert.deepEqual(await twoRunnerPasses(t, { hook: 2 }), { a: 0, b: 1 });
  assert.deepEqual(await twoRunnerPasses(t, { hook: 6 }), { a: 0, b: 1 }, 'after the daemon restart');
});

test('RunnerEnv (win32), warn: one pass without the compile cache\'s names (the sccache not placed for a moment) never moves the decision onto the mtime of the daemon\'s own FF_* write', async (t) => {
  assert.deepEqual(await twoRunnerPasses(t, { empty: (n) => n === 1 }), { a: 0, b: 0 }, 'right after the write');
  assert.deepEqual(await twoRunnerPasses(t, { empty: (n) => n === 4 }), { a: 0, b: 0 }, 'the daemon restarted and the first pass is empty');
  assert.deepEqual(await twoRunnerPasses(t, { empty: (n) => n >= 1 && n <= 6 }), { a: 0, b: 0 }, 'several passes');
  assert.deepEqual(await twoRunnerPasses(t, { empty: (n) => n === 1, hook: 1 }), { a: 0, b: 1 }, 'with the hook install, still B\'s one first restart');
});

for (const platform of ['win32', 'darwin'] as const) {
  test(`RunnerEnv (${platform}), warn, nine passes with a daemon restart in the middle: a listener that has the temp folder's lines and lacks only the compile cache's names is never restarted, whichever read fails or save is lost; one older than the temp lines is restarted once, as on main`, async (t) => {
    const clean = await nineWarnPasses(t, { platform });
    assert.deepEqual(clean, { restarts: 0, wrote: 1 }, 'every read fine: the names are written once, no restart');
    // a read that fails at each call index, once, and from then on
    for (let k = 0; k < 14; k++) {
      const once = await nineWarnPasses(t, { platform, fail: (n) => n === k });
      assert.equal(once.restarts, 0, `${platform}: read ${k} fails once`);
      const from = await nineWarnPasses(t, { platform, fail: (n) => n >= k });
      assert.equal(from.restarts, 0, `${platform}: reads fail from ${k} on`);
      const two = await nineWarnPasses(t, { platform, fail: (n) => n === k || n === k + 1 });
      assert.equal(two.restarts, 0, `${platform}: reads ${k} and ${k + 1} fail`);
    }
    // a save that is lost (the daemon dies mid-pass, or the write fails), at each index, once, and from then on
    for (let k = 0; k < 6; k++) {
      const once = await nineWarnPasses(t, { platform, lose: (n) => n === k });
      assert.equal(once.restarts, 0, `${platform}: save ${k} lost`);
      const from = await nineWarnPasses(t, { platform, lose: (n) => n >= k });
      assert.equal(from.restarts, 0, `${platform}: saves from ${k} on lost`);
      const both = await nineWarnPasses(t, { platform, lose: (n) => n === k, fail: (n) => n === k });
      assert.equal(both.restarts, 0, `${platform}: save ${k} lost and read ${k} fails`);
    }
    const older = await nineWarnPasses(t, { platform, older: true });
    assert.equal(older.restarts, 1, 'a listener that started before the temp lines: the one restart, as on main');
  });
}

test('RunnerEnv (win32): the stamp is saved before the FF_* write, and when it cannot be saved the lines are not written that pass', async (t) => {
  const lost = await nineWarnPasses(t, { platform: 'win32', lose: () => true });
  assert.equal(lost.wrote, 0, 'no save ever works: .env is never touched, so no mtime moves');
  assert.equal(lost.restarts, 0);
  const first = await nineWarnPasses(t, { platform: 'win32', lose: (n) => n === 0 });
  assert.equal(first.wrote, 1, 'the first save lost: written on the next pass, with the stamp saved before it');
});

for (const platform of ['darwin', 'win32'] as const) {
  test(`RunnerEnv (${platform}): a listener older than the temp folder's write, a configuration that holds only the temp folder's names and nothing done is restarted once in "warn" over four passes, as before the compile cache (no early done-marking)`, async (t) => {
    const { r } = reg(t);
    const root = platform === 'win32' ? 'V:\\ffw\\ffu-runners\\ffu-x' : '/Users/b/ffu-x';
    const tmp = platform === 'win32' ? `${root}\\_tmp` : `${root}/_tmp`;
    for (const mode of ['warn', 'enforce'] as const) {
      const did: string[] = [];
      let census: RunnerCensus = { listeners: [{ pid: 7, root: platform === 'win32' ? root.replace(/\\/g, '/') : root, busy: false }], workers: [], leftovers: [] };
      let state: RunnerEnvState | undefined;
      let now = 1_000_000;
      let have = new Map(wantedEnv(tmp, platform));
      const extra = withRunnerPort(PAIRS, root, r, platform);
      const asked: string[] = [];
      const d: RunnerEnvDeps = {
        platform,
        runners: async () => [{ name: 'ffu-x', root, ...(platform === 'darwin' ? { plist: '/p.plist' } : {}) }],
        tempDir: () => tmp,
        configured: async () => have,
        configure: async (_r, want) => {
          did.push('configure');
          have = new Map(want);
        },
        // the listener started before the temp folder was ever written (the reviewer's probe): it has none of it, and no FF_* name
        current: async (_r, _pid, want) => {
          asked.push(want.map(([k]) => k).join(','));
          return false;
        },
        seen: async () => 'no FF_SCCACHE',
        healMode: () => mode,
        restart: async (_r, pid) => {
          did.push(`restart ${pid}`);
          census = { listeners: [], workers: [], leftovers: [] };
        },
        alive: async () => true,
        start: async () => 'x',
        census: async () => census,
        diag: () => undefined,
        paused: () => new Set(),
        held: () => false,
        opsRunner: () => false,
        readState: () => (state ? JSON.parse(JSON.stringify(state)) : undefined),
        writeState: (x) => void (state = JSON.parse(JSON.stringify(x))),
        log: () => {},
        now: () => now,
        extraEnv: () => extra,
      };
      const env = new RunnerEnv(d);
      for (let i = 0; i < 4; i++) {
        await env.tick();
        now += 60_000;
      }
      assert.equal(did.filter((x) => x.startsWith('restart')).length, 1, `${platform} ${mode}: ${did.join()} / asked ${asked.join(' | ')}`);
      assert.ok(did.indexOf('configure') >= 0, 'the compile cache\'s names are written');
    }
  });
}

const REAL = process.env.FF_TEST_SCCACHE;
const realOnly = { skip: !REAL || spawnSync('rustc', ['--version']).status !== 0 ? 'set FF_TEST_SCCACHE to a real sccache 0.20.1 (and have rustc) to run this' : false };

function chmodTree(p: string, dir: number, file: number) {
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    if (e.isDirectory()) chmodTree(path.join(p, e.name), dir, file);
    else fs.chmodSync(path.join(p, e.name), file);
  }
  fs.chmodSync(p, dir);
}

const run = (exe: string, args: string[], env: Record<string, string | undefined>) => spawnSync(exe, args, { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000 });

test('real sccache: the slot\'s server starts READ_ONLY on a folder it cannot write, with the huge cap, and hits; CARGO_INCREMENTAL=1 builds', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-', t);
  const cache = path.join(dir, 'cache');
  const crate = path.join(dir, 'crate');
  fs.mkdirSync(cache);
  fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
  fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), 'pub fn f() -> u32 { 7 }\n');
  const cargo = (target: string, env: Record<string, string>) => spawnSync('cargo', ['build', '--target-dir', path.join(dir, target)], { cwd: crate, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
  // a CI runner (read-write, with the same base dir: the key holds it) fills the folder
  const rw = { RUSTC_WRAPPER: REAL!, SCCACHE_DIR: cache, SCCACHE_SERVER_PORT: String(await freePort()), SCCACHE_CACHE_SIZE: '1G', SCCACHE_BASEDIRS: dir, CARGO_INCREMENTAL: '0', ...ciCargoEnv() };
  assert.equal(cargo('t-rw', rw).status, 0);
  run(REAL!, ['--stop-server'], rw);
  // and nothing can write or delete there
  chmodTree(cache, 0o555, 0o444);
  const env: Record<string, string> = { RUSTC_WRAPPER: REAL! };
  const slotPort = await freePort();
  try {
    const said: string[] = [];
    const out = compileCacheLines({ slot: 'slot1', checkout: dir, platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports: { '1': slotPort } }, tmp: path.join(dir, 'slot-tmp'), fresh: true, say: (s) => void said.push(s) });
    assert.deepEqual(said, []);
    assert.equal(out[0], `export RUSTC_WRAPPER='${REAL!.replace(/\\/g, '/')}'`, 'the server came up, so the wrapper is printed');
    for (const l of out.slice(1)) {
      const m = /^export (\w+)=(.*)$/.exec(l)!;
      env[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
    }
    const hit = cargo('t-ro', { ...env, CARGO_INCREMENTAL: '0' });
    assert.equal(hit.status, 0, hit.stderr);
    const stats = run(REAL!, ['--show-stats'], env).stdout;
    assert.match(stats, /Cache hits\s+1\b/, stats);
    assert.match(stats, /Cache misses\s+0\b/, 'a hit from the runners\' entry, nothing written');
    // a worker's shell exports CARGO_INCREMENTAL=1 for a quick edit loop: the build still succeeds
    const inc = cargo('t-inc', { ...env, CARGO_INCREMENTAL: '1' });
    assert.equal(inc.status, 0, inc.stderr);
    // and without SCCACHE_ALLOW_INCREMENTAL it would not: the finding
    const { SCCACHE_ALLOW_INCREMENTAL: _drop, ...without } = env;
    const refused = cargo('t-no', { ...without, CARGO_INCREMENTAL: '1' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /incremental compilation is prohibited/);
  } finally {
    run(REAL!, ['--stop-server'], { SCCACHE_SERVER_PORT: String(slotPort) }); // always the slot's own port, never the default one's server, which is not ours
    chmodTree(cache, 0o755, 0o644);
  }
});

test('real sccache: a port held by a listener that never answers: take prints nothing and returns within the caps', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-mute-', t);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const port = await muteListener(t);
  const said: string[] = [];
  const t0 = Date.now();
  const out = compileCacheLines({ slot: 'slot1', checkout: dir, platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports: { '1': port } }, say: (s) => void said.push(s) });
  const took = Date.now() - t0;
  assert.deepEqual(out, [UNSET]);
  assert.equal(said.length, 1);
  assert.ok(took < 8000, `took ${took} ms`);
});

test('real sccache: a server left with a deleted TMPDIR is replaced by the next take and builds; a READ_WRITE server on the slot port is refused', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-ident-', t);
  const cache = path.join(dir, 'cache');
  const crate = path.join(dir, 'crate');
  fs.mkdirSync(cache);
  fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
  fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), 'pub fn f() -> u32 { 7 }\n');
  const port = await freePort();
  const stop = () => run(REAL!, ['--stop-server'], { SCCACHE_SERVER_PORT: String(port) });
  t.after(stop);
  const base = { SCCACHE_DIR: cache, SCCACHE_SERVER_PORT: String(port), SCCACHE_CACHE_SIZE: '1000000G', SCCACHE_BASEDIRS: dir, CARGO_INCREMENTAL: '0' };
  const take = (fresh: boolean) => {
    const said: string[] = [];
    const out = compileCacheLines({ slot: 'slot1', checkout: dir, platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports: { '1': port } }, tmp: path.join(dir, 'slot-tmp'), fresh, say: (m) => void said.push(m) });
    return { out, said };
  };
  // a READ_WRITE server (a runner's, or one a process started) is on the slot's port
  assert.equal(run(REAL!, ['--start-server'], { ...base, SCCACHE_LOCAL_RW_MODE: 'READ_WRITE' }).status, 0);
  const rw = take(false);
  assert.deepEqual(rw.out, [UNSET], 'not printed: the build would write');
  assert.equal(rw.said.length, 1);
  // a take stops it and starts the slot's own
  const fresh = take(true);
  assert.equal(fresh.said.length, 0, fresh.said.join());
  assert.ok(fresh.out.length > 0);
  // a server whose TMPDIR is gone (the session folder of an earlier holder), which the next take replaces
  stop();
  const gone = path.join(dir, 'session');
  fs.mkdirSync(gone);
  assert.equal(run(REAL!, ['--start-server'], { ...base, SCCACHE_LOCAL_RW_MODE: 'READ_ONLY', TMPDIR: gone }).status, 0);
  fs.rmSync(gone, { recursive: true });
  const env: Record<string, string> = { RUSTC_WRAPPER: REAL! };
  for (const l of take(true).out.slice(1)) {
    const m = /^export (\w+)=(.*)$/.exec(l)!;
    env[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
  }
  const b = spawnSync('cargo', ['build', '--target-dir', path.join(dir, 'tgt')], { cwd: crate, env: { ...process.env, ...env, CARGO_INCREMENTAL: '0' }, encoding: 'utf8', timeout: 120_000 });
  assert.equal(b.status, 0, b.stderr);
});

test('real sccache: with a reachable cache server the slot\'s server runs disk,webdav (cache_location "Multi-level (2 levels)") and is accepted; another holder\'s server is replaced; a server that cannot be used with it falls back to the local level alone', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-multi-', t);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const port = await freePort();
  const stop = () => run(REAL!, ['--stop-server'], { SCCACHE_SERVER_PORT: String(port) });
  t.after(stop); // always the slot's own port
  const store = await cacheStandIn(t, 200, 404); // a child process: the probe blocks this one
  const slotEnvOf = (url?: string): SlotCacheEnv => ({ sccache: REAL!, dir: cache, gb: 10, ports: { '1': port }, ...(url ? { url } : {}) });
  const take = (holder: string, url?: string, checkout = path.join(dir, 'co')) => {
    const said: string[] = [];
    const out = compileCacheLines({ slot: 'slot1', checkout, cargoHome: path.join(dir, 'cargo'), platform: process.platform, env: slotEnvOf(url), tmp: path.join(dir, 'slot-tmp'), fresh: true, holder, say: (m) => void said.push(m) });
    return { out, said };
  };
  const stats = () => {
    const r = run(REAL!, ['--show-stats', '--stats-format=json'], { SCCACHE_SERVER_PORT: String(port) });
    return JSON.parse(r.stdout) as { cache_location: string; effective_cache_mode: string; basedirs: string[] };
  };
  const a = take('A', store.url);
  assert.deepEqual(a.said, [], a.said.join());
  assert.ok(a.out.includes('export SCCACHE_MULTILEVEL_CHAIN=disk,webdav'), a.out.join('\n'));
  assert.ok(a.out.includes('export SCCACHE_SKIP_CACHE_CHECK=true') && a.out.includes('export SCCACHE_CACHE_READ_TIMEOUT_SECS=2'));
  assert.ok(a.out.includes(`export SCCACHE_WEBDAV_ENDPOINT='${store.url}/cache'`));
  assert.deepEqual((await store.paths()).slice(0, 2), ['/v1/health', '/cache/Final-Factory_ffu/.sccache_check']);
  const s1 = stats();
  assert.equal(s1.cache_location, 'Multi-level (2 levels)');
  assert.equal(s1.effective_cache_mode, 'ReadOnly');
  assert.ok(s1.basedirs.every((b) => b.endsWith('/')), 'the trailing slash the program adds');
  // the same holder again: its working server is answered as this slot's and kept (the stand-in test above counts the stops)
  const again = take('A', store.url);
  assert.ok(again.out.length > 0);
  assert.equal(JSON.stringify(stats()), JSON.stringify(s1));
  // another holder, another checkout: the server is replaced by its own
  const b = take('B', store.url, path.join(dir, 'co2'));
  assert.ok(b.out.length > 0 && b.said.length === 0, b.said.join());
  assert.ok(stats().basedirs.some((x) => x.includes('co2')), 'the new holder\'s server, not the old one');
  // the remote level gone (the store is down): the local level alone, as the take before it would have said
  const none = take('B', 'http://127.0.0.1:1');
  assert.match(none.said.join(''), /did not answer: this build uses the local compile cache only/);
  assert.equal(stats().cache_location.startsWith('Local disk'), true);
  assert.ok(!none.out.some((l) => l.includes('WEBDAV')));
});

test('real sccache: a fill with CI\'s environment (CARGO_HOME set and a base dir, CARGO_PROFILE_DEV_DEBUG) from one folder is hit from a slot\'s environment in another folder; without CI\'s CARGO_PROFILE_DEV_DEBUG it misses', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-parity-', t);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const sep = process.platform === 'win32' ? ';' : ':';
  const home = (root: string) => {
    const co = path.join(root, 'ffu');
    fs.mkdirSync(path.join(co, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'cargo'), { recursive: true });
    fs.writeFileSync(path.join(co, 'Cargo.toml'), '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n');
    fs.writeFileSync(path.join(co, 'src', 'lib.rs'), 'pub fn f() -> u32 { 7 }\n');
    return { co, cargo: path.join(root, 'cargo') };
  };
  const ci = home(path.join(dir, 'ci'));
  const slot = home(path.join(dir, 'slot1'));
  const build = (at: { co: string; cargo: string }, target: string, env: Record<string, string | undefined>) => spawnSync('cargo', ['build', '--target-dir', target], { cwd: at.co, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
  // CI: read-write, CARGO_HOME in the base dirs, ci.yml's CARGO_* (ciCargoEnv of this platform), CARGO_INCREMENTAL=0
  const fill = { RUSTC_WRAPPER: REAL!, SCCACHE_DIR: cache, SCCACHE_SERVER_PORT: String(await freePort()), SCCACHE_CACHE_SIZE: '1G', SCCACHE_BASEDIRS: `${ci.co}${sep}${ci.cargo}`, CARGO_HOME: ci.cargo, CARGO_INCREMENTAL: '0', ...COMPILE_CACHE_CI_CARGO_ENV };
  const filled = build(ci, path.join(dir, 'ci', 'target'), fill);
  assert.equal(filled.status, 0, filled.stderr);
  run(REAL!, ['--stop-server'], fill);
  chmodTree(cache, 0o555, 0o444);
  const port = await freePort();
  try {
    const said: string[] = [];
    const out = compileCacheLines({ slot: 'slot1', checkout: slot.co, cargoHome: slot.cargo, platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports: { '1': port } }, tmp: path.join(dir, 'slot-tmp'), fresh: true, say: (s) => void said.push(s) });
    assert.deepEqual(said, []);
    const env: Record<string, string> = {};
    for (const l of out.slice(1)) {
      const m = /^export (\w+)=(.*)$/.exec(l)!;
      env[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
    }
    assert.equal(env.CARGO_PROFILE_DEV_DEBUG, 'line-tables-only');
    // what envLines adds: the slot's own CARGO_HOME and CARGO_INCREMENTAL=0
    const slotBuild = (target: string, drop: string[] = []) => {
      const e: Record<string, string | undefined> = { RUSTC_WRAPPER: REAL!, ...env, CARGO_HOME: slot.cargo, CARGO_INCREMENTAL: '0' };
      for (const k of drop) delete e[k];
      return build(slot, path.join(dir, 'slot1', target), e);
    };
    const hit = slotBuild('target-hit');
    assert.equal(hit.status, 0, hit.stderr);
    const stats = run(REAL!, ['--show-stats'], env).stdout;
    assert.match(stats, /Cache hits\s+1\b/, stats);
    assert.match(stats, /Cache misses\s+0\b/, 'a hit from CI\'s entry, in another folder, from this environment');
    // the control: the same build without CI's CARGO_PROFILE_DEV_DEBUG does not hit (so the variable is what makes it)
    run(REAL!, ['--zero-stats'], env);
    const miss = slotBuild('target-miss', ['CARGO_PROFILE_DEV_DEBUG']);
    assert.equal(miss.status, 0, miss.stderr);
    const stats2 = run(REAL!, ['--show-stats'], env).stdout;
    assert.match(stats2, /Cache hits\s+0\b/, stats2);
    assert.match(stats2, /Cache misses\s+[1-9]/, stats2);
  } finally {
    run(REAL!, ['--stop-server'], { SCCACHE_SERVER_PORT: String(port) });
    chmodTree(cache, 0o755, 0o644);
  }
});

test('real sccache: a cache server that accepts and never answers: the breaker restarts the slot\'s server on its port with the local level alone after two failed health checks, with one log line; the next take, once the server answers, has the remote level again', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-trip-', t);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const port = await freePort();
  t.after(() => void run(REAL!, ['--stop-server'], { SCCACHE_SERVER_PORT: String(port) }));
  const stalled = `http://127.0.0.1:${await muteListener(t)}`;
  const checkout = path.join(dir, 'co');
  const tmp = path.join(dir, 'slot-tmp');
  const lineOf = (url: string, fresh: boolean, holder = 'A', probe: ((u: string) => boolean) | undefined = undefined) => {
    const said: string[] = [];
    const out = compileCacheLines({ slot: 'slot1', checkout, cargoHome: path.join(dir, 'cargo'), platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports: { '1': port }, url }, tmp, fresh, holder, say: (m) => void said.push(m), ...(probe ? { probe } : {}) });
    return { out, said };
  };
  const stats = () => {
    const r = run(REAL!, ['--show-stats', '--stats-format=json'], { SCCACHE_SERVER_PORT: String(port) });
    return JSON.parse(r.stdout) as { cache_location: string; effective_cache_mode: string; basedirs: string[] };
  };
  // a take that finds the cache server healthy (its probe is stood in for) starts the server with the remote level; the store then stalls
  const a = lineOf(stalled, true, 'A', () => true);
  assert.deepEqual(a.said, [], a.said.join());
  assert.ok(a.out.includes('export SCCACHE_CACHE_READ_TIMEOUT_SECS=2'), a.out.join('\n'));
  assert.equal(stats().cache_location, 'Multi-level (2 levels)');
  const log: string[] = [];
  const b = new CacheBreaker(realBreakerDeps({ sccache: () => REAL!, dir: () => cache, url: () => stalled, slots: () => [{ id: 'slot1', port, checkout, tmp }], log: (l) => void log.push(l) }));
  const t0 = Date.now();
  await b.tick();
  assert.equal(b.failures, 1);
  assert.equal(stats().cache_location, 'Multi-level (2 levels)', 'one failure trips nothing');
  await b.tick();
  assert.ok(Date.now() - t0 < 20_000, 'two looks of at most 2 s each, and one restart');
  const s = stats();
  assert.match(s.cache_location, /^Local disk/, 'the same port, now the local level alone');
  assert.equal(s.effective_cache_mode, 'ReadOnly');
  assert.ok(s.basedirs.some((x) => x.includes('co')), 'the same base dirs');
  assert.ok(fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)));
  assert.equal(log.length, 1, log.join('\n'));
  assert.match(log[0]!, /did not answer 2 health checks in a row: slot1 on the local level alone/);
  await b.tick();
  assert.equal(log.length, 1, 'a server with no remote level is not looked at again');
  // the take of the same holder while the server still does not answer: the local-only server is its own and is kept (no WebDAV lines)
  const down = lineOf(stalled, true, 'A', () => false);
  assert.ok(!down.out.some((l) => l.includes('WEBDAV')));
  assert.ok(fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)), 'the marker stays');
  assert.match(stats().cache_location, /^Local disk/);
  // the cache server answers again: where leaves the server and the marker alone, the next take brings the remote level back and removes the marker
  const store = await cacheStandIn(t, 200, 404);
  const wh = lineOf(store.url, false);
  assert.ok(!wh.out.some((l) => l.includes('WEBDAV')));
  assert.match(stats().cache_location, /^Local disk/);
  assert.ok(fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)));
  const back = lineOf(store.url, true);
  assert.deepEqual(back.said, [], back.said.join());
  assert.ok(back.out.includes('export SCCACHE_MULTILEVEL_CHAIN=disk,webdav'));
  assert.equal(stats().cache_location, 'Multi-level (2 levels)');
  assert.ok(!fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)));
});
