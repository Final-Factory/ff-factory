import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { COMPILE_CACHE_ENV, SLOT_CACHE_SIZE, compileCacheEnv, compileCacheLines, compileCacheSetting, probeCacheServer, slotCacheEnv, slotPortsText, slotServerOk, startSccacheServer, stopSccacheServer, stopSlotServer, withRunnerPort, type CompileCacheLinesInput, type SlotCacheEnv } from '../machine/compileCache.ts';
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
  ]);
  assert.deepEqual(said, []);
  assert.deepEqual(probed, [], 'no url: no probe');
  assert.equal(started.length, 1, 'one start');
  assert.equal(started[0]!.exe, '/w/tools/sccache-0.20.1/sccache');
  assert.deepEqual(started[0]!.env, Object.fromEntries(out.slice(1).map((l) => /^export (\w+)=(.*)$/.exec(l)!.slice(1, 3) as [string, string]).map(([k, v]) => [k, v.replace(/^'|'$/g, '')])), 'the server gets the lines\' environment, so it is the one the build will talk to');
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
  assert.deepEqual(out.slice(9), [
    'export SCCACHE_MULTILEVEL_CHAIN=disk,webdav',
    "export SCCACHE_WEBDAV_ENDPOINT='http://192.168.1.5:8791/cache'",
    'export SCCACHE_WEBDAV_RW_MODE=READ_ONLY',
    'export SCCACHE_WEBDAV_KEY_PREFIX=Final-Factory_ffu',
    'export SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true',
    'export SCCACHE_MULTILEVEL_WRITE_ERROR_POLICY=ignore',
    'export SCCACHE_SKIP_CACHE_CHECK=true',
    'export SCCACHE_CACHE_READ_TIMEOUT_SECS=5',
  ]);
  assert.ok(!out.some((l) => /WEBDAV_ENDPOINT=.*\/\/'?$|cache\/'$/.test(l)), 'no trailing slash: sccache adds its own');
  assert.equal(lines({ env: { ...ENV, url: 'http://h:1/' } }).out.find((l) => l.includes('WEBDAV_ENDPOINT')), "export SCCACHE_WEBDAV_ENDPOINT='http://h:1/cache'");
  assert.equal(started[0]!.env.SCCACHE_MULTILEVEL_CHAIN, 'disk,webdav', 'the server starts with the remote level too');
  assert.equal(started[0]!.env.SCCACHE_SKIP_CACHE_CHECK, 'true', 'and without its own check of the level, which runs again after every miss with no timeout');
  assert.equal(started[0]!.env.SCCACHE_CACHE_READ_TIMEOUT_SECS, '5');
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
  assert.equal(out.length, 9);
  assert.ok(!out.some((l) => l.includes('WEBDAV') || l.includes('MULTILEVEL')));
  assert.ok(!Object.keys(started[0]!.env).some((k) => /WEBDAV|MULTILEVEL/.test(k)), 'nor does the server it starts');
  assert.equal(said.length, 1);
  assert.match(said[0]!, /compile cache server http:\/\/10\.0\.0\.9:8791 did not answer: this build uses the local compile cache only/);
});

test('take: no usable server, no sccache lines: one warning, and the build is a plain build (no RUSTC_WRAPPER)', () => {
  const { out, said, started } = lines({ start: () => false });
  assert.deepEqual(out, []);
  assert.equal(started.length, 0, 'the stub that fails records nothing; the failure is the answer');
  assert.equal(said.length, 1);
  assert.match(said[0]!, /^ffu-slot: WARNING: no sccache server could be had on port 4703 within 4 s: this build runs without the compile cache\n$/);
  const down = lines({ env: { ...ENV, url: 'http://h:1' }, start: () => false });
  assert.deepEqual(down.out, [], 'with the remote level too');
});

test('take: a slot with no port (an agent the daemon did not start) runs without the cache, warned, and starts nothing', () => {
  const a = lines({ env: { ...ENV, ports: {} } });
  assert.deepEqual(a.out, []);
  assert.deepEqual(a.started, []);
  assert.match(a.said[0]!, /WARNING: slot3 has no compile cache server port/);
  assert.deepEqual(lines({ env: { sccache: ENV.sccache, dir: ENV.dir } }).out, [], 'no ports at all');
  assert.equal(lines({ slot: 'slot03', env: { ...ENV, ports: { '3': 4703 } } }).out.length, 9, 'slot03 is slot 3');
});

test('slotCacheEnv reads FF_SCCACHE_SLOT_PORTS: whole `n:port` pairs, anything else left out', () => {
  assert.deepEqual(slotCacheEnv({ FF_SCCACHE_SLOT_PORTS: '1:4701,2:4702, 3:4703' }).ports, { 1: 4701, 2: 4702, 3: 4703 });
  assert.deepEqual(slotCacheEnv({ FF_SCCACHE_SLOT_PORTS: '1:4701,x:2,3:99999,4' }).ports, { 1: 4701 });
  assert.equal(slotCacheEnv({ FF_SCCACHE_SLOT_PORTS: '' }).ports, undefined);
  assert.equal(slotCacheEnv({}).ports, undefined);
});

test('take: a missing or unreadable cache folder, or a missing program, adds nothing and says so once', () => {
  const a = lines({ dirOk: () => false, env: { ...ENV, url: 'http://h:1' } });
  assert.deepEqual(a.out, []);
  assert.deepEqual(a.probed, [], 'no probe for a build that has no cache');
  assert.deepEqual(a.started, [], 'no server for a build that has no cache');
  assert.equal(a.said.length, 1);
  assert.match(a.said[0]!, /WARNING: the compile cache folder \/w\/cache\/sccache is missing or not readable: this build runs without the compile cache/);
  const b = lines({ sccacheOk: () => false });
  assert.deepEqual(b.out, []);
  assert.match(b.said[0]!, /no sccache at \/w\/tools\/sccache-0\.20\.1\/sccache/);
  assert.deepEqual(lines({ env: {} }).out, [], 'no FF_SCCACHE: not installed, nothing said');
  assert.deepEqual(lines({ env: { sccache: '/s' } }).out, []);
  assert.deepEqual(lines({ slot: 'other' }).out, []);
  const dir = tmpDir('w7864-');
  assert.deepEqual(lines({ env: { ...ENV, dir: path.join(dir, 'missing') }, dirOk: undefined, sccacheOk: () => true }).out, [], 'the real folder check');
  assert.equal(lines({ env: { ...ENV, dir }, dirOk: undefined }).out.length, 9);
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
  assert.deepEqual(out, []);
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
  assert.equal(a.out.length, 9, 'the printed lines are the local level\'s');
  assert.ok(!a.out.some((l) => /WEBDAV|MULTILEVEL|SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
  assert.match(a.said.join(''), /compile cache server http:\/\/192\.168\.1\.5:8791 could not be used by this slot's sccache: this build uses the local compile cache only/);
  assert.ok(!a.said.join('').includes('WARNING'), 'the local level worked: no warning');
  // neither works: the one warning, and no lines
  calls.length = 0;
  starts.length = 0;
  const b = lines({ env: web, fresh: true, stop, start: (_e, env) => (starts.push(env), false) });
  assert.equal(starts.length, 2);
  assert.deepEqual(b.out, []);
  assert.match(b.said.join(''), /WARNING: no sccache server could be had on port 4703/);
  // where never stops a server
  calls.length = 0;
  const c = lines({ env: web, stop, start: (_e, env) => !env.SCCACHE_MULTILEVEL_CHAIN });
  assert.deepEqual(calls, []);
  assert.equal(c.out.length, 9);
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
  assert.deepEqual(out, []);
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
  assert.deepEqual(out, []);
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
  assert.deepEqual(cacheLines(none, 'slot1'), [], 'an agent that started before the daemon set it, or a machine without the cache: as before');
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
  const all = Array.from({ length: POOL_SPAN }, (_, i) => r.port(`k${i}`));
  assert.equal(new Set(all).size, POOL_SPAN);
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
  assert.deepEqual(withRunnerPort(PAIRS, '/x', { port: () => undefined }, 'linux').at(-1), ['FF_SCCACHE_PORT', ''], 'no port to give');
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
    if (hadBase) assert.equal(state?.done['ffu-x'], tmp, 'the first restart counts as done: what is left is a heal');
  }
});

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
  const rw = { RUSTC_WRAPPER: REAL!, SCCACHE_DIR: cache, SCCACHE_SERVER_PORT: String(await freePort()), SCCACHE_CACHE_SIZE: '1G', SCCACHE_BASEDIRS: dir, CARGO_INCREMENTAL: '0' };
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
  assert.deepEqual(out, []);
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
  assert.deepEqual(rw.out, [], 'not printed: the build would write');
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
  assert.ok(a.out.includes('export SCCACHE_SKIP_CACHE_CHECK=true') && a.out.includes('export SCCACHE_CACHE_READ_TIMEOUT_SECS=5'));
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
