import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { COMPILE_CACHE_ENV, compileCacheEnv, compileCacheLines, compileCacheSetting, probeCacheServer, RUNNER_PORT_BASE, RUNNER_PORT_SPAN, COMPILE_CACHE_PORT_BASE, runnerSccachePort, slotCacheEnv, withRunnerPort, type CompileCacheLinesInput } from '../machine/compileCache.ts';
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
 * compileCache, the environment the runners carry, the lines `ffu-slot take` adds. No real sccache, server or runner is touched.
 */

const OK = { ready: () => ({ ok: true, why: 'stamped' }) };
const ENV = { sccache: '/w/tools/sccache-0.20.1/sccache', dir: '/w/cache/sccache', gb: 10 };

function lines(o: Partial<CompileCacheLinesInput> = {}) {
  const said: string[] = [];
  const probed: string[] = [];
  const out = compileCacheLines({
    slot: 'slot3',
    checkout: '/w/ffu-sandboxes/slot3/ffu',
    cargoHome: '/w/cache/cargo',
    platform: 'linux',
    env: ENV,
    probe: (u) => (probed.push(u), true),
    dirOk: () => true,
    sccacheOk: () => true,
    say: (s) => void said.push(s),
    ...o,
  });
  return { out, said, probed };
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

test('take: the local level alone, READ_ONLY, one server per slot (4600+N), the checkout and CARGO_HOME as the base dirs', () => {
  const { out, said, probed } = lines({ env: { ...ENV, gb: 15 } });
  assert.deepEqual(out, [
    "export RUSTC_WRAPPER='/w/tools/sccache-0.20.1/sccache'",
    "export SCCACHE_DIR='/w/cache/sccache'",
    "export SCCACHE_CACHE_SIZE='15G'",
    'export SCCACHE_LOCAL_RW_MODE=READ_ONLY',
    "export SCCACHE_BASEDIRS='/w/ffu-sandboxes/slot3/ffu:/w/cache/cargo'",
    'export SCCACHE_SERVER_PORT=4603',
    'export SCCACHE_IDLE_TIMEOUT=600',
  ]);
  assert.deepEqual(said, []);
  assert.deepEqual(probed, [], 'no url: no probe');
  assert.match(lines({ slot: 'slot12' }).out.join('\n'), /SCCACHE_SERVER_PORT=4612/);
  assert.match(lines({ cargoHome: undefined }).out.join('\n'), /SCCACHE_BASEDIRS='\/w\/ffu-sandboxes\/slot3\/ffu'/);
});

test('take: a server that answers adds the WebDAV level, READ_ONLY too, writes failing quietly', () => {
  const { out, probed } = lines({ env: { ...ENV, url: 'http://192.168.1.5:8791' } });
  assert.deepEqual(probed, ['http://192.168.1.5:8791'], 'one probe');
  assert.deepEqual(out.slice(7), [
    'export SCCACHE_MULTILEVEL_CHAIN=disk,webdav',
    "export SCCACHE_WEBDAV_ENDPOINT='http://192.168.1.5:8791/cache/'",
    'export SCCACHE_WEBDAV_RW_MODE=READ_ONLY',
    'export SCCACHE_WEBDAV_KEY_PREFIX=Final-Factory_ffu',
    'export SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true',
    'export SCCACHE_MULTILEVEL_WRITE_ERROR_POLICY=ignore',
  ]);
  for (const o of [lines(), lines({ env: { ...ENV, url: 'http://h:1' } })]) {
    assert.ok(o.out.includes('export SCCACHE_LOCAL_RW_MODE=READ_ONLY'));
    assert.ok(!o.out.some((l) => /RW_MODE=READ_WRITE|TOKEN/.test(l)), 'a slot never writes');
  }
});

test('take: a server that does not answer leaves the local level alone and says so once; the probe is never retried', () => {
  let tries = 0;
  const { out, said } = lines({ env: { ...ENV, url: 'http://10.0.0.9:8791' }, probe: () => (tries++, false) });
  assert.equal(tries, 1);
  assert.equal(out.length, 7);
  assert.ok(!out.some((l) => l.includes('WEBDAV') || l.includes('MULTILEVEL')));
  assert.equal(said.length, 1);
  assert.match(said[0]!, /compile cache server http:\/\/10\.0\.0\.9:8791 did not answer: this build uses the local compile cache only/);
});

test('probeCacheServer fails fast: a closed port, and a port that never answers, within the one second asked', () => {
  const t0 = Date.now();
  assert.equal(probeCacheServer('http://127.0.0.1:9', 1000), false);
  assert.ok(Date.now() - t0 < 6000);
});

test('take: a missing or unreadable cache folder, or a missing program, adds nothing and says so once', () => {
  const a = lines({ dirOk: () => false, env: { ...ENV, url: 'http://h:1' } });
  assert.deepEqual(a.out, []);
  assert.deepEqual(a.probed, [], 'no probe for a build that has no cache');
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
  assert.equal(lines({ env: { ...ENV, dir }, dirOk: undefined }).out.length, 7);
});

test('take on Windows: the base dirs are joined with ; and every path is written with forward slashes', () => {
  const { out } = lines({ platform: 'win32', checkout: 'D:\\ffw\\ffu-sandboxes\\slot2\\ffu', cargoHome: 'D:\\ffw\\cache\\cargo', env: { sccache: 'D:\\ffw\\tools\\sccache-0.20.1\\sccache.exe', dir: 'D:\\ffw\\cache\\sccache', gb: 10 }, slot: 'slot2' });
  assert.equal(out[0], "export RUSTC_WRAPPER='D:/ffw/tools/sccache-0.20.1/sccache.exe'");
  assert.equal(out[1], "export SCCACHE_DIR='D:/ffw/cache/sccache'");
  assert.equal(out[4], "export SCCACHE_BASEDIRS='D:/ffw/ffu-sandboxes/slot2/ffu;D:/ffw/cache/cargo'");
  assert.equal(out[5], 'export SCCACHE_SERVER_PORT=4602');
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
  const d: FfuSlotDeps = { ...realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SCCACHE: exe, FF_COMPILE_CACHE_DIR: cache, FF_COMPILE_CACHE_GB: '4' }), say: () => {} };
  const l = cacheLines(d, 'slot1', '/w/cargo');
  assert.ok(l.includes(`export SCCACHE_DIR='${cache.replace(/\\/g, '/')}'`), l.join('\n'));
  assert.ok(l.includes("export SCCACHE_CACHE_SIZE='4G'"));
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

test('FF_SCCACHE_PORT: each runner of a machine has a port of its own, and none is a slot\'s', () => {
  const roots = ['/w/ffu-runners/ffu-3', '/w/ffu-runners/ffu-1', '/w/ffu-runners/ffu-2', '/home/b/ffu-runner', '/home/b/actions-runner'];
  const ports = roots.map((r) => runnerSccachePort(r, roots, 'linux'));
  assert.deepEqual(ports.map((p) => p! - RUNNER_PORT_BASE).sort(), [0, 1, 2, 3, 4], 'sorted places, whatever the order they are listed in');
  assert.equal(new Set(ports).size, roots.length);
  assert.deepEqual(roots.map((r) => runnerSccachePort(r, [...roots].reverse(), 'linux')), ports, 'the listing order changes nothing');
  assert.equal(runnerSccachePort('/w/ffu-runners/ffu-1/', roots, 'linux'), runnerSccachePort('/w/ffu-runners/ffu-1', roots, 'linux'), 'a trailing separator');
  assert.equal(runnerSccachePort('V:\\ffw\\ffu-runners\\ffu-A', ['v:/ffw/ffu-runners/ffu-a', 'V:\\ffw\\ffu-runners\\ffu-b'], 'win32'), RUNNER_PORT_BASE, 'Windows: case and separators do not make two runners');
  assert.equal(runnerSccachePort('/w/other', roots, 'linux'), undefined, 'not one of the machine\'s runners');
  const many = Array.from({ length: RUNNER_PORT_SPAN + 1 }, (_, i) => `/w/r${String(i).padStart(3, '0')}`);
  assert.equal(runnerSccachePort(many[RUNNER_PORT_SPAN]!, many, 'linux'), undefined, 'past the range: none, never another\'s');
  assert.equal(runnerSccachePort(many[RUNNER_PORT_SPAN - 1]!, many, 'linux'), RUNNER_PORT_BASE + RUNNER_PORT_SPAN - 1);
  // the ranges: every runner's port is below every slot's, so no runner and slot of a machine can share one
  assert.ok(RUNNER_PORT_BASE + RUNNER_PORT_SPAN - 1 < COMPILE_CACHE_PORT_BASE);
  const slotPorts = Array.from({ length: 32 }, (_, i) => Number(/SERVER_PORT=(\d+)/.exec(lines({ slot: `slot${i + 1}` }).out.join('\n'))![1]));
  const all = [...many.slice(0, RUNNER_PORT_SPAN).map((r) => runnerSccachePort(r, many, 'linux')!), ...slotPorts];
  assert.equal(new Set(all).size, all.length, 'a full machine of runners and slots: all different');
  assert.ok(slotPorts.every((p) => p >= COMPILE_CACHE_PORT_BASE + 1));
});

test('withRunnerPort adds the runner\'s port to the pairs; the cleared ones of off clear it; no pairs, no port', () => {
  const roots = ['/w/ffu-runners/ffu-1', '/w/ffu-runners/ffu-2'];
  assert.deepEqual(withRunnerPort(PAIRS, roots[1]!, roots, 'linux').at(-1), ['FF_SCCACHE_PORT', String(RUNNER_PORT_BASE + 1)]);
  assert.deepEqual(withRunnerPort(PAIRS, roots[0]!, roots, 'linux').slice(0, 4), PAIRS);
  assert.deepEqual(withRunnerPort(COMPILE_CACHE_ENV.map((k) => [k, '']), roots[0]!, roots, 'linux').at(-1), ['FF_SCCACHE_PORT', '']);
  assert.deepEqual(withRunnerPort([], roots[0]!, roots, 'linux'), []);
  assert.deepEqual(withRunnerPort(PAIRS, '/elsewhere', roots, 'linux').at(-1), ['FF_SCCACHE_PORT', '']);
});

test('Linux: the units of a machine get different FF_SCCACHE_PORT in their drop-ins', async () => {
  const dropins = new Map<string, string>();
  const roots = ['/home/b/ffw/ffu-runners/ffu-2', '/home/b/ffw/ffu-runners/ffu-1'];
  const d: RunnerUnitsDeps = {
    units: () => roots.map((root, i) => ({ unit: `ffu-${2 - i}.service`, root })),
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
    compileEnv: (root, all) => withRunnerPort(PAIRS, root, all, 'linux'),
  };
  await new RunnerUnits(d).tick();
  const portOf = (u: string) => /FF_SCCACHE_PORT=(\d+)/.exec(dropins.get(`${u}/${COMPILE_CACHE_DROPIN_NAME}`) ?? '')?.[1];
  assert.equal(portOf('ffu-1.service'), String(RUNNER_PORT_BASE));
  assert.equal(portOf('ffu-2.service'), String(RUNNER_PORT_BASE + 1));
});

test('RunnerEnv: two runners of a machine are each written their own FF_SCCACHE_PORT, the numbering made over all of them, owned or not', async () => {
  const rs: EnvRunner[] = ['V:\\ffw\\ffu-runners\\ffu-b', 'V:\\ffw\\ffu-runners\\ffu-a', 'V:\\ffw\\ffu-runners\\ffu-c'].map((root) => ({ name: path.win32.basename(root), root }));
  const written = new Map<string, [string, string][]>();
  const d: RunnerEnvDeps = {
    platform: 'win32',
    runners: async () => rs,
    owns: (root) => !root.endsWith('ffu-a'), // another instance's: still counted in the numbering
    tempDir: (r) => `${r.root}\\_tmp`,
    configured: async () => new Map(),
    configure: async (r, want) => void written.set(r.name, want),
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
    extraEnv: (r, all) => withRunnerPort(PAIRS, r.root, all.map((x) => x.root), 'win32'),
  };
  await new RunnerEnv(d).tick();
  const port = (n: string) => written.get(n)?.find(([k]) => k === 'FF_SCCACHE_PORT')?.[1];
  assert.deepEqual([...written.keys()].sort(), ['ffu-b', 'ffu-c']);
  assert.equal(port('ffu-b'), String(RUNNER_PORT_BASE + 1));
  assert.equal(port('ffu-c'), String(RUNNER_PORT_BASE + 2));
});
