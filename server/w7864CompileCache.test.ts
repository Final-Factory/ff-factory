import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { COMPILE_CACHE_ENV, SLOT_CACHE_SIZE, compileCacheEnv, compileCacheLines, compileCacheSetting, probeCacheServer, slotCacheEnv, slotPortsText, startSccacheServer, withRunnerPort, type CompileCacheLinesInput } from '../machine/compileCache.ts';
import { POOL_BASE, POOL_SPAN, portRegistry, portRegistryFile, runnerPortKey, slotPortKey, type PortRegistry } from '../machine/compileCachePorts.ts';
import { compileCacheEnvSource, type DaemonConfig } from '../machine/daemon.ts';
import { cacheLines, envLines, realFfuSlotDeps, slotCheckout, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { COMPILE_CACHE_DROPIN_NAME, DROPIN, DROPIN_NAME, RunnerUnits, TMPDIR_DROPIN_NAME, compileCacheDropin, type RunnerUnitsDeps } from '../machine/runnerUnits.ts';
import { RunnerEnv, hasEnv, seenText, wantedEnv, withEnv, type EnvRunner, type RunnerEnvDeps } from '../machine/runnerEnv.ts';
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

test('take: a server that answers adds the WebDAV level, READ_ONLY too, writes failing quietly', () => {
  const { out, probed, started } = lines({ env: { ...ENV, url: 'http://192.168.1.5:8791' } });
  assert.deepEqual(probed, ['http://192.168.1.5:8791'], 'one probe');
  assert.deepEqual(out.slice(8), [
    'export SCCACHE_MULTILEVEL_CHAIN=disk,webdav',
    "export SCCACHE_WEBDAV_ENDPOINT='http://192.168.1.5:8791/cache/'",
    'export SCCACHE_WEBDAV_RW_MODE=READ_ONLY',
    'export SCCACHE_WEBDAV_KEY_PREFIX=Final-Factory_ffu',
    'export SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true',
    'export SCCACHE_MULTILEVEL_WRITE_ERROR_POLICY=ignore',
  ]);
  assert.equal(started[0]!.env.SCCACHE_MULTILEVEL_CHAIN, 'disk,webdav', 'the server starts with the remote level too');
  for (const o of [lines(), lines({ env: { ...ENV, url: 'http://h:1' } })]) {
    assert.ok(o.out.includes('export SCCACHE_LOCAL_RW_MODE=READ_ONLY'));
    assert.ok(!o.out.some((l) => /RW_MODE=READ_WRITE|TOKEN/.test(l)), 'a slot never writes');
  }
});

test('take: a server that does not answer leaves the local level alone and says so once; the probe is never retried', () => {
  let tries = 0;
  const { out, said, started } = lines({ env: { ...ENV, url: 'http://10.0.0.9:8791' }, probe: () => (tries++, false) });
  assert.equal(tries, 1);
  assert.equal(out.length, 8);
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
  assert.equal(lines({ slot: 'slot03', env: { ...ENV, ports: { '3': 4703 } } }).out.length, 8, 'slot03 is slot 3');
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
  assert.equal(lines({ env: { ...ENV, dir }, dirOk: undefined }).out.length, 8);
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
 * something already listens on exits 2 ("Address in use"), on a free one exits 0 and leaves a server; `--show-stats` asks the
 * server on the port and waits for its answer, however long that takes. FAKE_MODE `hang`: `--start-server` never returns.
 */
function fakeSccache(dir: string): string {
  const exe = path.join(dir, 'sccache');
  fs.writeFileSync(
    exe,
    `#!${process.execPath}
const net = require('node:net');
const port = Number(process.env.SCCACHE_SERVER_PORT);
if (process.argv[2] === '--start-server') {
  if (process.env.FAKE_MODE === 'hang') setInterval(() => {}, 1000);
  else {
    const s = net.createServer();
    s.on('error', () => process.exit(2));
    s.listen(port, '127.0.0.1', () => { s.close(); process.exit(0); });
  }
} else if (process.argv[2] === '--show-stats') {
  const c = net.connect(port, '127.0.0.1', () => c.write('stats\\n'));
  c.on('data', () => process.exit(0));
  c.on('error', () => process.exit(1));
} else process.exit(3);
`,
    { mode: 0o755 },
  );
  return exe;
}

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

test('startSccacheServer: a free port starts (exit 0); a port that answers is a server already up', { ...posixOnly }, async (t) => {
  const exe = fakeSccache(tmpDir('w7864-fake-', t));
  assert.equal(startSccacheServer(exe, { SCCACHE_SERVER_PORT: String(await freePort()) }, 3000), true, 'a free port: the start');
  assert.equal(startSccacheServer(exe, { SCCACHE_SERVER_PORT: String(await answeringListener(t)) }, 3000), true, 'taken by a server that answers: usable');
  assert.equal(startSccacheServer(exe, { SCCACHE_SERVER_PORT: String(await freePort()), FAKE_MODE: 'hang' }, 400), false, 'a start that does not return in time, nothing on the port');
});

test('startSccacheServer: a listener that never answers does not hang the take: false within the cap, with the program killed', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-mute-', t);
  const exe = fakeSccache(dir);
  const port = await muteListener(t);
  const t0 = Date.now();
  assert.equal(startSccacheServer(exe, { SCCACHE_SERVER_PORT: String(port) }, 500), false);
  const took = Date.now() - t0;
  assert.ok(took < 5000, `took ${took} ms: the start 500 ms and the stats request at most 500 ms more`);
  const t1 = Date.now();
  assert.equal(startSccacheServer(exe, { SCCACHE_SERVER_PORT: String(port), FAKE_MODE: 'hang' }, 500), false, 'a start that never returns');
  assert.ok(Date.now() - t1 < 5000);
  assert.equal(startSccacheServer(path.join(dir, 'missing'), { SCCACHE_SERVER_PORT: '1' }, 500), false, 'no program: false, never a throw');
});

test('take with a port held by a listener that never answers: no sccache lines, one warning, and the take is quick', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-take-mute-', t);
  const exe = fakeSccache(dir);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const port = await muteListener(t);
  const said: string[] = [];
  const t0 = Date.now();
  const out = compileCacheLines({ slot: 'slot1', checkout: path.join(dir, 'co'), platform: process.platform, env: { sccache: exe, dir: cache, gb: 10, ports: { '1': port } }, say: (s) => void said.push(s) });
  const took = Date.now() - t0;
  assert.deepEqual(out, []);
  assert.equal(said.length, 1);
  assert.match(said[0]!, new RegExp(`WARNING: no sccache server could be had on port ${port} within 4 s`));
  assert.ok(took < 8000, `took ${took} ms: the caps are 4 s and 2 s`);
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

const reg = (t: { after: (f: () => void) => void }, name = 'sccache-ports.json') => {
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
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['sccache-ports.json'], 'no temp file left');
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

test('port registry: the file is cache/sccache-ports.json of the outermost worker root, a lone root has its own, FF_SCCACHE_PORTS_FILE overrides', (t) => {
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
  const want = path.join(main, 'cache', 'sccache-ports.json');
  for (const root of [main, ben, math]) assert.equal(portRegistryFile(root, { env: {} }), want, root);
  // a lone root, with other folders around it that are no root
  const lone = path.join(base, 'solo', 'ffw');
  fs.mkdirSync(lone, { recursive: true });
  fs.writeFileSync(path.join(lone, 'root.json'), '{}');
  assert.equal(portRegistryFile(lone, { env: {} }), path.join(lone, 'cache', 'sccache-ports.json'));
  // never the account's home, whatever the OS
  assert.equal(portRegistryFile('F:\\ffw\\ben-factory\\worker', { platform: 'win32', env: {}, isRoot: (d) => d === 'F:\\ffw' }), 'F:\\ffw\\cache\\sccache-ports.json');
  assert.equal(portRegistryFile('F:\\ffw', { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\b\\AppData\\Local' }, isRoot: () => false }), 'F:\\ffw\\cache\\sccache-ports.json');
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
  assert.ok(fs.readdirSync(path.dirname(bad.file)).some((f) => f.startsWith('sccache-ports.json.bad-')), 'the old one kept for a look');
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
  try {
    const said: string[] = [];
    const out = compileCacheLines({ slot: 'slot1', checkout: dir, platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports: { '1': await freePort() } }, say: (s) => void said.push(s) });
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
    if (env.SCCACHE_SERVER_PORT) run(REAL!, ['--stop-server'], env); // never the default port's server, which is not ours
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
