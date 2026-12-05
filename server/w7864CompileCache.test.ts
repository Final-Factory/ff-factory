import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { PlayerFence } from '../machine/playerFence.ts';
import { REGULAR_READ_CAP } from './fsLink.ts';
import { CacheBreaker, BREAKER_CONNECT_MS, BREAKER_EVERY_MS, BREAKER_FAILS, BREAKER_TOTAL_MS, healthAnswers, listening, realBreakerDeps } from '../machine/compileCacheBreaker.ts';
import { addrPairs, addrText, slotServerAddr, type SlotServerAddr, COMPILE_CACHE_CARGO_ENV_VAR, COMPILE_CACHE_CI_CARGO_ENV, COMPILE_CACHE_CI_CARGO_NAMES, CARGO_HOME_REMAP_VAR, cargoHomeRemap, cargoHomeRemapVar, ciCargoEnv, CLIPPY_GUARD_LINE, COMPILE_CACHE_CI_CLIPPY_ENV, COMPILE_CACHE_CI_CLIPPY_NAMES, COMPILE_CACHE_ENV, COMPILE_CACHE_KEY_PREFIX, REMOTE_TRIPPED_FILE, LOCAL_ONLY_CONF, SLOT_CONF_FILE, remoteConf, writeConfFile, slotCacheSize, writableDir, SLOT_SCCACHE_NAMES, cargoVarUnhashed, compileCacheCargoEnv, slotLocalPairs, compileCacheEnv, compileCacheLines, compileCacheSetting, probeCacheServer, slotCacheEnv, slotPortsText, slotServerOk, startSccacheServer, stopSccacheServer, stopSlotServer, withRunnerPort, type CompileCacheLinesInput, type SlotCacheEnv, slotBasedirs } from '../machine/compileCache.ts';
import { POOL_BASE, POOL_SPAN, portRegistry, portRegistryFile, runnerPortKey, slotPortKey, slotServerTag, type PortRegistry } from '../machine/compileCachePorts.ts';
import { compileCacheEnvSource, type DaemonConfig } from '../machine/daemon.ts';
import { cacheLines, envLines, realFfuSlotDeps, slotCheckout, slotDir, stopCacheServers, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { RUNNER_CACHE_FILE, RUNNER_CACHE_NAMES, RunnerCacheFiles, insideRoot, runnerCacheText, runnerWorkFolder, writeAtomic } from '../machine/runnerCacheFile.ts';
import { SHARED_SEED_DIRS, WORKER_CACHE_CHILDREN, sharedLockRel } from '../machine/sharedLockPaths.ts';
import { DAEMON_CHOICE_KEYS } from '../shared/machineConfig.ts';
import { FEATURE_KEYS, NON_FEATURE_KEYS } from '../shared/machineBaseline.ts';
import { sccacheLayout } from './agentSccache.ts';
import { tmpDir } from './testTmp.ts';
import { reservePort } from './testPorts.ts';

/**
 * w7864: the shared Rust compile cache of the ffu builds (docs/ffu-sandboxes.md "The compile cache"): daemon.json's
 * compileCache, the environment the runners carry, the lines `ffu-slot take` adds, the machine-wide port registry. A stand-in
 * program and listeners of the test's own stand for the sccache and the servers; the last tests run the real sccache when
 * FF_TEST_SCCACHE names one.
 */

/** What a take that sets up no cache says: nothing of an earlier take stays in the shell. */
/** w8433: the remap's variable is named in it on every OS (on Linux it is CI's own, already there); `lines()` takes as x64. */
const unsetFor = (platform: NodeJS.Platform, arch = 'x64') => {
  const v = cargoHomeRemapVar(platform, arch);
  return `unset RUSTC_WRAPPER ${[...SLOT_SCCACHE_NAMES, ...COMPILE_CACHE_CI_CLIPPY_NAMES, ...COMPILE_CACHE_CI_CARGO_NAMES, ...(v && !COMPILE_CACHE_CI_CARGO_NAMES.includes(v) ? [v] : [])].join(' ')}`;
};
/** The unset of `lines()`, which takes as Windows; a take of the real platform (process.platform) has `unsetFor` of its own. */
const UNSET = unsetFor('win32');
const OK = { ready: () => ({ ok: true, why: 'stamped' }) };
/** The ports are the Windows form of a slot's server address; the other OSes' is a socket (the tests of `take` on linux and macOS). */
const ENV = { sccache: '/w/tools/sccache-0.20.1/sccache', dir: '/w/cache/sccache', gb: 10, ports: { '2': 4702, '3': 4703, '12': 4712 } };

/** macOS slot sockets' folder (compileCachePorts.ts slotSocketRoot) for these tests: short, as a socket path holds 103 bytes. */
const shortTmp = (prefix: string) => {
  // on Windows /tmp is the current drive's root (C:\tmp): never there, the test's own temp folder
  if (process.platform === 'win32') return tmpDir(prefix);
  try {
    return fs.mkdtempSync(`/tmp/${prefix}`);
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); // a fenced worker writes no /tmp: its own temp folder
  }
};
// w8216: on Windows too a folder of the test's own (the macOS takes below make the holder's folder in it), in the forward-slash
// spelling compileCache.ts gives a socket path (fwd); a made-up C:/w/... path was made on a machine that let it, and warned where
// it could not. A temp folder past about 58 characters would make the macOS socket path longer than its 103 bytes.
const SOCK = fs.realpathSync(shortTmp('w7864s-')).replace(/\\/g, '/');
process.on('exit', () => fs.rmSync(SOCK, { recursive: true, force: true }));

function lines(o: Partial<CompileCacheLinesInput> = {}) {
  // a remote level lives in a conf file in the slot's temp folder, so a take with a url has one (a real take always does)
  const tmp = o.tmp ?? ((o.env as { url?: string } | undefined)?.url ? tmpDir('w7864-lines-') : undefined);
  const said: string[] = [];
  const probed: string[] = [];
  const started: { exe: string; env: Record<string, string> }[] = [];
  const out = compileCacheLines({ sock: SOCK,
    slot: 'slot3',
    checkout: '/w/ffu-sandboxes/slot3/ffu',
    cargoHome: '/w/cache/cargo',
    platform: 'win32',
    arch: 'x64',
    env: ENV,
    probe: (u) => (probed.push(u), true),
    dirOk: () => true,
    dirWritable: () => true,
    sccacheOk: () => true,
    start: (exe, env) => (started.push({ exe, env }), true),
    say: (s) => void said.push(s),
    ...(tmp ? { tmp } : {}),
    ...o,
  });
  return { out, said, probed, started, tmp };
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

test('w8324: slotBasedirs adds the folder that holds a target named `target` (a CI target is <checkout>/target), and nothing for another name', () => {
  assert.deepEqual(slotBasedirs({ checkout: '/w/s/slot2/ffu', cargoHome: '/w/cargo', targetDir: '/w/s/slot2/target' }), ['/w/s/slot2/ffu', '/w/cargo', '/w/s/slot2']);
  assert.deepEqual(slotBasedirs({ checkout: 'F:\\ffw\\s\\slot2\\ffu', targetDir: 'F:\\ffw\\s\\slot2\\target\\' }), ['F:/ffw/s/slot2/ffu', 'F:/ffw/s/slot2'], 'Windows spelling, a trailing separator');
  assert.deepEqual(slotBasedirs({ checkout: '/w/s/slot2/ffu', targetDir: '/tmp/ffu-target' }), ['/w/s/slot2/ffu'], 'a target of another name strips nothing like CI\'s');
  assert.deepEqual(slotBasedirs({ checkout: '/w/s/slot2/ffu' }), ['/w/s/slot2/ffu']);
});

test('slotCacheEnv reads the FF_* names; empty or odd ones are unset', () => {
  assert.deepEqual(slotCacheEnv({ FF_SCCACHE: '/s', FF_COMPILE_CACHE_DIR: '/d', FF_COMPILE_CACHE_GB: '12', FF_COMPILE_CACHE_URL: 'http://h:1' }), { sccache: '/s', dir: '/d', gb: 12, url: 'http://h:1' });
  assert.deepEqual(slotCacheEnv({ FF_SCCACHE: '', FF_COMPILE_CACHE_URL: '', FF_COMPILE_CACHE_GB: 'x' }), {});
});

test('take (Windows, a port per slot): the local level alone, READ_WRITE at the machine\'s cap (w8290), the slot\'s own server port, the checkout and CARGO_HOME as the base dirs; the server started first', () => {
  const { out, said, probed, started } = lines();
  assert.deepEqual(out, [
    "export RUSTC_WRAPPER='/w/tools/sccache-0.20.1/sccache'",
    "export SCCACHE_DIR='/w/cache/sccache'",
    'export SCCACHE_CACHE_SIZE=10G',
    'export SCCACHE_LOCAL_RW_MODE=READ_WRITE',
    "export SCCACHE_BASEDIRS='/w/ffu-sandboxes/slot3/ffu;/w/cache/cargo'",
    'export SCCACHE_SERVER_PORT=4703',
    'export SCCACHE_IDLE_TIMEOUT=600',
    'export SCCACHE_ALLOW_INCREMENTAL=1',
    'export SCCACHE_IGNORE_SERVER_IO_ERROR=1',
    'export SCCACHE_DIRECT=false',
    'export RUSTC=rustc',
    'export RUSTC_WORKSPACE_WRAPPER=clippy-driver',
    'export CLIPPY_ARGS=-D__CLIPPY_HACKERY__warnings__CLIPPY_HACKERY__',
    CLIPPY_GUARD_LINE,
    'export CARGO_PROFILE_DEV_DEBUG=line-tables-only',
    "export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS='-C link-arg=-Wl,--compress-debug-sections=zlib'",
    "export CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS='--remap-path-prefix=/w/cache/cargo=/cargo'",
  ]);
  assert.deepEqual(said, []);
  assert.deepEqual(probed, [], 'no url: no probe');
  assert.equal(started.length, 1, 'one start');
  assert.equal(started[0]!.exe, '/w/tools/sccache-0.20.1/sccache');
  assert.deepEqual(started[0]!.env, Object.fromEntries(out.slice(1).filter((l) => l.startsWith('export SCCACHE_')).map((l) => /^export (\w+)=(.*)$/.exec(l)!.slice(1, 3) as [string, string]).map(([k, v]) => [k, v.replace(/^'|'$/g, '')])), 'the server gets the lines\' environment, so it is the one the build will talk to (the cargo and clippy names are for the build alone)');
  assert.match(lines({ slot: 'slot12' }).out.join('\n'), /SCCACHE_SERVER_PORT=4712/);
  assert.match(lines({ cargoHome: undefined }).out.join('\n'), /SCCACHE_BASEDIRS='\/w\/ffu-sandboxes\/slot3\/ffu'/);
});

test('take on Linux: the server is an abstract UNIX socket of the holder\'s own (SCCACHE_SERVER_UDS with the literal \\x00 prefix), never a port; it needs the holder and the slot\'s temp folder', () => {
  const tmp = tmpDir('w7864-linux-');
  const want = `\\x00ffw-sccache-${createHash('sha256').update(tmp.replace(/\\/g, '/')).digest('hex').slice(0, 12)}-${slotServerTag(HOLDER)}`;
  const { out, said, started } = lines({ platform: 'linux', tmp, holder: HOLDER });
  assert.deepEqual(said, []);
  assert.ok(out.includes(`export SCCACHE_SERVER_UDS='${want}'`), out.join('\n'));
  assert.ok(!out.some((l) => /SCCACHE_SERVER_PORT/.test(l)), 'no port');
  assert.ok(out.includes("export SCCACHE_BASEDIRS='/w/ffu-sandboxes/slot3/ffu:/w/cache/cargo'"), 'base dirs joined with :');
  assert.equal(started.length, 1);
  assert.equal(started[0]!.env.SCCACHE_SERVER_UDS, want, 'the server is started on the socket the build will use');
  assert.equal(started[0]!.env.SCCACHE_SERVER_PORT, undefined);
  assert.notDeepEqual(slotServerAddr({ platform: 'linux', tmp, holder: 'other' }), slotServerAddr({ platform: 'linux', tmp, holder: HOLDER }), 'each holder has a socket of its own');
  assert.equal(addrText({ uds: want }), `abstract socket @${want.slice(4)}`);
  for (const missing of [{ holder: undefined }, { tmp: undefined }]) {
    const none = lines({ platform: 'linux', ...missing, ...('tmp' in missing ? {} : { tmp }), ...('holder' in missing ? {} : { holder: HOLDER }) });
    assert.deepEqual(none.out, [unsetFor('linux')]);
    assert.deepEqual(none.started, []);
    assert.match(none.said.join(''), /WARNING: slot3's compile cache server needs the session that takes it \(FF_SESSION_ID\) and the slot's temp folder: this build runs without the compile cache/);
  }
});

test('take on macOS: the server is a path socket in the holder\'s own folder of the root\'s socket folder (SCCACHE_SERVER_UDS), never a port, and the take makes that folder; a path past the 103 bytes sun_path holds is no cache', () => {
  const tmp = tmpDir('w7864-mac-');
  const want = slotServerAddr({ platform: 'darwin', tmp, sock: SOCK, holder: HOLDER });
  assert.ok(want && 'uds' in want);
  assert.equal(path.posix.dirname(want.uds), `${SOCK}/${slotServerTag(HOLDER)}`);
  const { out, said, started } = lines({ platform: 'darwin', tmp, holder: HOLDER });
  assert.deepEqual(said, []);
  assert.ok(out.includes(`export SCCACHE_SERVER_UDS='${want.uds}'`), out.join('\n'));
  assert.ok(!out.some((l) => /SCCACHE_SERVER_PORT/.test(l)), 'no port');
  assert.equal(started[0]!.env.SCCACHE_SERVER_UDS, want.uds);
  assert.equal(started[0]!.env.SCCACHE_SERVER_PORT, undefined);
  assert.ok(fs.statSync(path.dirname(want.uds)).isDirectory(), 'the take made the holder\'s socket folder');
  assert.equal(addrText(want), `socket ${want.uds}`);
  const long = `/${'x'.repeat(80)}`;
  const l = lines({ platform: 'darwin', tmp, sock: long, holder: HOLDER });
  assert.deepEqual(l.out, [unsetFor('darwin')]);
  assert.deepEqual(l.started, []);
  assert.match(l.said.join(''), /WARNING: the socket path in \/x+ is longer than 103 bytes: this build runs without the compile cache/);
  assert.equal(slotServerAddr({ platform: 'darwin', tmp, sock: `/${'x'.repeat(50)}`, holder: HOLDER }) !== undefined, true, 'a path that fits');
});

test('take: a slot\'s cap is the machine\'s, daemon.json\'s gb, as the runners\' is (w8290: the slot writes and evicts in the folder)', () => {
  for (const gb of [1, 10, 100_000]) {
    const l = lines({ env: { ...ENV, gb } }).out.find((x) => x.startsWith('export SCCACHE_CACHE_SIZE='))!;
    assert.equal(l, `export SCCACHE_CACHE_SIZE=${gb}G`);
  }
  const { gb: _, ...noGb } = ENV;
  assert.ok(lines({ env: noGb }).out.includes('export SCCACHE_CACHE_SIZE=10G'), 'no gb given: the default 10');
  for (const gb of [undefined, 0, Number.NaN]) assert.equal(slotCacheSize(gb), '10G');
  assert.equal(slotCacheSize(4.7), '4G');
});

test('take (w8290): where the slot cannot write the folder it reads it only, READ_ONLY at 1000000G as before w8290, and says so', (t) => {
  const locked = lines({ dirWritable: () => false });
  assert.ok(locked.out.includes('export SCCACHE_LOCAL_RW_MODE=READ_ONLY') && locked.out.includes('export SCCACHE_CACHE_SIZE=1000000G'), JSON.stringify(locked.out));
  assert.equal(locked.started[0].env.SCCACHE_LOCAL_RW_MODE, 'READ_ONLY');
  assert.ok(locked.said.some((s) => s.includes('is not writable from this slot: this build reads it and writes nothing there')), JSON.stringify(locked.said));
  // the real check: a folder this process may write is written; one it may not (no write bit) is read only, and leaves nothing
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8290-'));
  t.after(() => { fs.chmodSync(dir, 0o755); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(writableDir(dir), true);
  assert.deepEqual(fs.readdirSync(dir), [], 'the probe leaves nothing');
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(dir, 0o555);
    assert.equal(writableDir(dir), false);
  }
});

test('take: SCCACHE_ALLOW_INCREMENTAL=1 on the local level, the remote one and in the server\'s environment (CARGO_INCREMENTAL=1 is refused by sccache without it)', () => {
  for (const o of [lines(), lines({ env: { ...ENV, url: 'http://h:1' } })]) {
    assert.ok(o.out.includes('export SCCACHE_ALLOW_INCREMENTAL=1'));
    assert.equal(o.started[0]!.env.SCCACHE_ALLOW_INCREMENTAL, '1');
  }
});

/** Whether the conf file the server is started with (env.SCCACHE_CONF) has the remote level. */
const confRemote = (env: Record<string, string>) => /^\[cache\.multilevel\]/m.test(fs.readFileSync(env.SCCACHE_CONF!, 'utf8'));

/** The conf path is spelt with forward slashes on every OS (sccache 0.20.1 on Windows reads it so: w8216 measured it on BEAST). */
const CONF_PATH = (tmp: string | undefined) => `${tmp?.replace(/\\/g, '/')}/${SLOT_CONF_FILE}`;
const CONF_LINE = (tmp: string | undefined) => `export SCCACHE_CONF='${CONF_PATH(tmp)}'`;

test('take: a server that answers puts the WebDAV level in the slot\'s conf file (READ_ONLY too, writes failing quietly, the endpoint and key prefix of ci-actions\' rust-cache.sh) and exports SCCACHE_CONF, not the WebDAV variables', () => {
  const { out, probed, started, tmp } = lines({ env: { ...ENV, url: 'http://192.168.1.5:8791' } });
  assert.deepEqual(probed, ['http://192.168.1.5:8791'], 'one probe');
  assert.deepEqual(out.slice(10).filter((l) => !l.startsWith('export CARGO_')), [
    CONF_LINE(tmp),
    'export SCCACHE_SKIP_CACHE_CHECK=true',
    'export SCCACHE_CACHE_READ_TIMEOUT_SECS=2',
    'export RUSTC=rustc',
    'export RUSTC_WORKSPACE_WRAPPER=clippy-driver',
    'export CLIPPY_ARGS=-D__CLIPPY_HACKERY__warnings__CLIPPY_HACKERY__',
    CLIPPY_GUARD_LINE,
  ]);
  assert.ok(!out.some((l) => /WEBDAV|MULTILEVEL/.test(l)), 'the remote level is in the file alone: a variable could not be taken back by the breaker');
  const conf = fs.readFileSync(path.join(tmp!, SLOT_CONF_FILE), 'utf8');
  assert.equal(conf, remoteConf('http://192.168.1.5:8791'));
  assert.deepEqual(conf.trimEnd().split('\n'), [
    '[cache.webdav]',
    'endpoint = "http://192.168.1.5:8791/cache"',
    'key_prefix = "Final-Factory_ffu"',
    'rw_mode = "READ_ONLY"',
    'disable_create_dir = true',
    '',
    '[cache.multilevel]',
    'chain = ["disk", "webdav"]',
    'write_error_policy = "ignore"',
  ]);
  assert.ok(fs.readdirSync(tmp!).every((n) => !n.endsWith('.tmp')), 'written through a temp file and renamed: none is left');
  const slash = lines({ env: { ...ENV, url: 'http://h:1/' } });
  assert.match(fs.readFileSync(path.join(slash.tmp!, SLOT_CONF_FILE), 'utf8'), /^endpoint = "http:\/\/h:1\/cache"$/m, 'no trailing slash: sccache adds its own');
  assert.equal(started[0]!.env.SCCACHE_CONF, CONF_PATH(tmp), 'the server starts from the same file');
  assert.equal(started[0]!.env.SCCACHE_SKIP_CACHE_CHECK, 'true', 'and without its own check of the level, which runs again after every miss with no timeout');
  assert.equal(started[0]!.env.SCCACHE_CACHE_READ_TIMEOUT_SECS, '2');
  for (const o of [lines(), lines({ env: { ...ENV, url: 'http://h:1' } })]) {
    assert.ok(o.out.includes('export SCCACHE_LOCAL_RW_MODE=READ_WRITE'), 'the disk level is written (w8290)');
    assert.ok(o.out.includes('export SCCACHE_IGNORE_SERVER_IO_ERROR=1'));
    assert.ok(!o.out.some((l) => /WEBDAV|TOKEN/.test(l)), 'the remote level is only in the conf file, READ_ONLY, with no token');
  }
  assert.ok(!lines().out.some((l) => /SKIP_CACHE_CHECK|READ_TIMEOUT|SCCACHE_CONF/.test(l)), 'no url: no conf file and no remote level\'s variables');
});

test('take: the conf file is written only when it changes, and a file that cannot be written is no cache (warned by the none path), never a half file', () => {
  const dir = tmpDir('w7864-conf-');
  const file = path.join(dir, SLOT_CONF_FILE);
  writeConfFile(file, 'a\n');
  const m = fs.statSync(file).mtimeMs;
  fs.utimesSync(file, new Date(1_000_000), new Date(1_000_000));
  writeConfFile(file, 'a\n');
  assert.equal(fs.statSync(file).mtimeMs, 1_000_000, 'the same text: not written again');
  writeConfFile(file, 'b\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'b\n');
  assert.notEqual(fs.statSync(file).mtimeMs, 1_000_000);
  void m;
  assert.deepEqual(fs.readdirSync(dir), [SLOT_CONF_FILE]);
  assert.throws(() => writeConfFile(path.join(dir, 'no', 'such', SLOT_CONF_FILE), 'x'));
  assert.equal(LOCAL_ONLY_CONF.split('\n').filter((l) => l && !l.startsWith('#')).length, 0, 'the local-only file holds only a comment: sccache then has the disk level alone');
  // a take whose conf file cannot be written (a directory by that name): no server is started with a file it cannot trust
  const tmp = tmpDir('w7864-conf-bad-');
  fs.mkdirSync(path.join(tmp, SLOT_CONF_FILE));
  const r = lines({ env: { ...ENV, url: 'http://h:1' }, tmp });
  assert.deepEqual(r.out, [UNSET]);
  assert.match(r.said.join(''), /WARNING: no sccache server could be had on port 4703/);
  assert.equal(r.started.length, 0);
});

test('take: a server that does not answer leaves the local level alone and says so once; the probe is never retried', () => {
  let tries = 0;
  const { out, said, started, tmp } = lines({ env: { ...ENV, url: 'http://10.0.0.9:8791' }, probe: () => (tries++, false) });
  assert.equal(tries, 1);
  assert.equal(out.length, 18, 'the local level\'s twelve, the cargo home remap (w8324), SCCACHE_CONF, CI\'s three clippy names and their guard line (w8431)');
  assert.ok(out.includes(CONF_LINE(tmp)));
  assert.ok(!out.some((l) => /WEBDAV|MULTILEVEL|SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
  assert.equal(fs.readFileSync(path.join(tmp!, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF, 'the file says local only, so a server that a build\'s client starts later has no remote level either');
  assert.equal(started[0]!.env.SCCACHE_CONF, CONF_PATH(tmp));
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
  assert.equal(lines({ slot: 'slot03', env: { ...ENV, ports: { '3': 4703 } } }).out.length, 17, 'slot03 is slot 3');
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
  assert.equal(lines({ env: { ...ENV, dir }, dirOk: undefined }).out.length, 17);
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
 * stops it (exit 2 with none). The server answers with its mode (FAKE_CACHE_MODE, default the one its SCCACHE_LOCAL_RW_MODE names, else ReadOnly), version (FAKE_VERSION),
 * cache_location (SCCACHE_DIR, or FAKE_LOCATION as the program spells it; with a SCCACHE_CONF file that has a [cache.multilevel] table it is "Multi-level (2 levels)", as the
 * real one says, which names no folder), `basedirs` (SCCACHE_BASEDIRS, each with a trailing slash, as measured) and the TMPDIR it started with, as `tmpdir`.
 * FAKE_MODE `hang`: `--start-server` never returns. FAKE_ARGV_LOG (or `argvLog`, which outlives the daemon's minimal environment, w8105): every run appends its arguments to that file (what the daemon ran).
 */
/** The fence the stand-in breaker tests run sccache in: none (server/w8105DaemonSccache.test.ts runs it in a fence). */
const noFence = (): PlayerFence => ({ kind: 'none' });

function fakeSccache(dir: string, o: { argvLog?: string } = {}): string {
  const exe = path.join(dir, 'sccache');
  fs.writeFileSync(
    exe,
    `#!${process.execPath}
const net = require('node:net');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const port = Number(process.env.SCCACHE_SERVER_PORT);
const uds = process.env.SCCACHE_SERVER_UDS;
const sock = uds === undefined ? undefined : uds.startsWith('\\\\x00') ? '\\0' + uds.slice(4) : uds;
const connect = (then) => (sock === undefined ? net.connect(port, '127.0.0.1', then) : net.connect(sock, then));
const forget = () => { if (sock !== undefined && sock[0] !== '\\0') try { fs.unlinkSync(sock); } catch {} };
const argvLog = process.env.FAKE_ARGV_LOG || ${JSON.stringify(o.argvLog ?? '')};
if (argvLog) fs.appendFileSync(argvLog, process.argv.slice(2).join(' ') + '\\n');
const ask = (word, then) => {
  const c = connect(() => c.write(word + '\\n'));
  let got = '';
  c.on('data', (d) => { got += d; });
  c.on('end', () => then(got));
  c.on('error', () => then(undefined));
};
const arg = process.argv[2];
if (arg === '--server') {
  let multi = false;
  try { multi = /^\\[cache\\.multilevel\\]/m.test(fs.readFileSync(process.env.SCCACHE_CONF, 'utf8')); } catch {}
  const sep = process.platform === 'win32' ? ';' : ':';
  const body = JSON.stringify({ version: process.env.FAKE_VERSION || '0.20.1', effective_cache_mode: process.env.FAKE_CACHE_MODE || (process.env.SCCACHE_LOCAL_RW_MODE === 'READ_WRITE' ? 'ReadWrite' : 'ReadOnly'), cache_location: multi ? 'Multi-level (2 levels)' : 'Local disk: "' + (process.env.FAKE_LOCATION || process.env.SCCACHE_DIR) + '"', basedirs: process.env.FAKE_BASEDIRS_JSON ? JSON.parse(process.env.FAKE_BASEDIRS_JSON) : (process.env.SCCACHE_BASEDIRS ?? '').split(sep).filter(Boolean).map((x) => x + '/'), tmpdir: process.env.TMPDIR || null });
  const srv = net.createServer((c) => {
    c.on('error', () => {});
    c.on('data', (d) => { if (String(d).startsWith('stop')) { c.end('stopped\\n'); process.exit(0); } c.end(body + '\\n'); });
  });
  if (sock === undefined) srv.listen(port, '127.0.0.1');
  else srv.listen({ path: sock });
  process.on('exit', forget);
  setTimeout(() => process.exit(0), 20000);
} else if (arg === '--start-server') {
  if (process.env.FAKE_MODE === 'hang') setInterval(() => {}, 1000);
  else {
    const taken = connect(() => process.exit(2));
    taken.on('error', () => {
      forget();
      spawn(process.execPath, [__filename, '--server'], { detached: true, stdio: 'ignore' }).unref();
      const wait = () => ask('ping', (r) => (r === undefined ? setTimeout(wait, 20) : process.exit(0)));
      wait();
    });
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

/** The environment that points the stand-in program at `at` (never a port and a socket both). */
const atEnv = (at: SlotServerAddr): Record<string, string | undefined> => ({ SCCACHE_SERVER_PORT: undefined, SCCACHE_SERVER_UDS: undefined, ...Object.fromEntries(addrPairs(at)) });

/** What the stand-in server at `at` says of itself (its mode, tmpdir, ...), or undefined with none. */
function fakeStats(exe: string, at: SlotServerAddr): { effective_cache_mode: string | null; tmpdir?: string | null } | undefined {
  const r = spawnSync(exe, ['--show-stats', '--stats-format=json'], { env: { ...process.env, ...atEnv(at) }, encoding: 'utf8', timeout: 5000 });
  return r.status === 0 ? JSON.parse(r.stdout) : undefined;
}

/** A stand-in server of its own at `at` (env: FAKE_CACHE_MODE, TMPDIR, SCCACHE_DIR ...), stopped when the test ends. */
function fakeServerAt(t: { after: (f: () => void) => void }, exe: string, at: SlotServerAddr, env: Record<string, string>): void {
  const r = spawnSync(exe, ['--start-server'], { env: { ...process.env, SCCACHE_BASEDIRS: SLOT_BASEDIRS, ...atEnv(at), ...env }, timeout: 5000 });
  assert.equal(r.status, 0, 'the stand-in server starts');
  stopAtEnd(t, exe, at);
}

/** A stand-in server of its own on a free port, stopped when the test ends. */
async function fakeServer(t: { after: (f: () => void) => void }, exe: string, env: Record<string, string>): Promise<number> {
  const port = await takePort();
  // a slot's server is READ_WRITE where it may write the folder (w8290), as slotEnv's is: a test names another mode itself
  fakeServerAt(t, exe, { port }, { SCCACHE_LOCAL_RW_MODE: 'READ_WRITE', ...env });
  return port;
}

const stopAtEnd = (t: { after: (f: () => void) => void }, exe: string, at: SlotServerAddr) =>
  t.after(() => void spawnSync(exe, ['--stop-server'], { env: { ...process.env, ...atEnv(at) }, timeout: 5000 }));

const HOLDER = 'test-holder';

/**
 * Where a live test's slot server is on this OS (compileCache.ts slotServerAddr): a free port on Windows, elsewhere the holder's
 * socket for `tmp` (the folder exists first: macOS's socket is a file in it). The `ports` of a take that is to reach it.
 */
async function liveAddr(tmp: string, holder = HOLDER): Promise<{ at: SlotServerAddr; ports: Record<string, number> }> {
  fs.mkdirSync(tmp, { recursive: true });
  const port = process.platform === 'win32' ? await takePort() : undefined;
  const at = slotServerAddr({ platform: process.platform, port, tmp, sock: SOCK, holder });
  assert.ok(at, `a socket address for ${tmp}`);
  return { at, ports: port === undefined ? {} : { '1': port } };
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
/** A port no other test takes (server/testPorts.ts) and nothing listens on. */
const takePort = reservePort;

/** The base dirs a stand-in server and a slot's environment have unless a test gives others: since w8290 they tell a slot's server from a runner's on the same folder. */
const SLOT_BASEDIRS = '/w/slot1/ffu';
const slotEnv = (dir: string, port: number, extra: Record<string, string> = {}) => ({ SCCACHE_SERVER_PORT: String(port), SCCACHE_DIR: dir, SCCACHE_LOCAL_RW_MODE: 'READ_WRITE', SCCACHE_BASEDIRS: SLOT_BASEDIRS, ...extra });

/** A listener that accepts connections at `at` and never answers (a port's, or a socket's: the kernel completes the handshake). */
async function muteAt(t: { after: (f: () => void) => void }, at: SlotServerAddr): Promise<void> {
  const s = net.createServer((c) => void c.on('error', () => {}));
  await new Promise<void>((r) => ('port' in at ? s.listen(at.port, '127.0.0.1', r) : s.listen(at.uds.startsWith('\\x00') ? `\0${at.uds.slice(4)}` : at.uds, r)));
  t.after(() => s.close());
}

test('startSccacheServer: a free port starts and is this slot\'s; a server of its own already up is usable', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-fake-', t);
  const exe = fakeSccache(dir);
  const port = await takePort();
  stopAtEnd(t, exe, { port });
  assert.equal(startSccacheServer(exe, slotEnv(dir, port), 3000), true, 'a free port: the start, then the check');
  assert.equal(startSccacheServer(exe, slotEnv(dir, port), 3000), true, 'again: the start exits 2, the server there is this slot\'s');
  const hang = await takePort();
  assert.equal(startSccacheServer(exe, slotEnv(dir, hang, { FAKE_MODE: 'hang' }), 400), false, 'a start that does not return in time, nothing on the port');
});

test('startSccacheServer: a start that gets no server, exit 0 with empty stats (effective_cache_mode null), is no server', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-nosrv-', t);
  const exe = fakeSccache(dir);
  const port = await takePort();
  const r = spawnSync(exe, ['--show-stats'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(port) }, encoding: 'utf8' });
  assert.equal(r.status, 0, 'the program itself says nothing is wrong with nothing listening');
  assert.equal(JSON.parse(r.stdout).effective_cache_mode, null);
  assert.equal(slotServerOk(exe, slotEnv(dir, port)), false);
  assert.equal(startSccacheServer(path.join(dir, 'start-fails-and-stats-ok'), slotEnv(dir, port), 300), false, 'no program');
  // a start that times out (hang) and the stats that then exit 0 with nothing: no lines, no RUSTC_WRAPPER
  const said: string[] = [];
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const tmp = path.join(dir, 'tmp');
  const live = await liveAddr(tmp);
  const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout: path.join(dir, 'co'), platform: process.platform, env: { sccache: exe, dir: cache, gb: 10, ports: live.ports }, tmp, holder: HOLDER, say: (m) => void said.push(m), start: (e, env) => startSccacheServer(e, { ...env, FAKE_MODE: 'hang' }, 300) });
  assert.deepEqual(out, [unsetFor(process.platform, process.arch)]);
  assert.match(said.join(''), /WARNING: no sccache server could be had on (port|socket|abstract socket)/);
});

test('slotServerOk: only a live server of the pinned version on the slot\'s folder with the slot\'s base dirs, in the mode take would start it with now (ReadWrite where the slot may write the folder, w8290; ReadOnly where it is locked); a runner\'s on the same folder (its own checkout) is refused', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-ident-', t);
  const exe = fakeSccache(dir);
  const ok = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadWrite' });
  assert.equal(slotServerOk(exe, slotEnv(dir, ok)), true);
  const ro = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadOnly' });
  assert.equal(slotServerOk(exe, slotEnv(dir, ro)), false, 'a ReadOnly one (from before w8290, or from while the folder was locked) is not reused where the slot may write');
  assert.equal(slotServerOk(exe, slotEnv(dir, ro, { SCCACHE_LOCAL_RW_MODE: 'READ_ONLY' })), true, 'it is where the folder is locked');
  assert.equal(slotServerOk(exe, slotEnv(dir, ok, { SCCACHE_LOCAL_RW_MODE: 'READ_ONLY' })), false, 'a ReadWrite one is not reused where the folder is now locked (review w8290)');
  const runner = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadWrite', SCCACHE_BASEDIRS: '/w/actions-runner/_work/ffu/ffu' });
  assert.equal(slotServerOk(exe, slotEnv(dir, runner)), false, 'a runner\'s READ_WRITE server on the same folder, pointed at the slot port');
  assert.equal(startSccacheServer(exe, slotEnv(dir, runner), 1000), false, 'the start exits 2, and what is there is refused');
  const odd = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'Other' });
  assert.equal(slotServerOk(exe, slotEnv(dir, odd)), false, 'another mode');
  const old = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_VERSION: '0.19.0' });
  assert.equal(slotServerOk(exe, slotEnv(dir, old)), false, 'another version');
  const other = await fakeServer(t, exe, { SCCACHE_DIR: path.join(dir, 'elsewhere') });
  assert.equal(slotServerOk(exe, slotEnv(dir, other)), false, 'another folder');
  const none = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: '' });
  assert.equal(slotServerOk(exe, slotEnv(dir, none)), true, 'an unset FAKE_CACHE_MODE is the mode its SCCACHE_LOCAL_RW_MODE names');
  assert.equal(slotServerOk(exe, slotEnv(dir, ok, { SCCACHE_BASEDIRS: '' })), false, 'no base dirs to compare with');
  // the program spells a Windows folder with its backslashes doubled, and a drive in either case
  const win = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_LOCATION: 'D:\\\\ffw\\\\cache\\\\sccache' });
  assert.equal(slotServerOk(exe, slotEnv('d:/ffw/cache/sccache', win), 2000, 'win32'), true);
  assert.equal(slotServerOk(exe, slotEnv('d:/ffw/cache/sccache', win), 2000, 'linux'), false, 'a path\'s case counts off Windows');
  assert.equal(slotServerOk(exe, { SCCACHE_SERVER_PORT: String(ok) }), false, 'no SCCACHE_DIR to compare with');
});

test('slotServerOk with a remote level: the slot\'s conf file says whether one is wanted; "Multi-level (2 levels)" names no folder, so the server\'s basedirs are the slot\'s identity; a local-only server does not pass for a remote one', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-multi-', t);
  const exe = fakeSccache(dir);
  const confFile = path.join(dir, SLOT_CONF_FILE);
  fs.writeFileSync(confFile, remoteConf('http://c:1'));
  const chain = { SCCACHE_CONF: confFile, SCCACHE_BASEDIRS: '/w/slot1/ffu:/w/cache/cargo' };
  const mine = await fakeServer(t, exe, { SCCACHE_DIR: dir, ...chain });
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, chain)), true, 'the same checkout and CARGO_HOME (the program adds a trailing slash to each)');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, { ...chain, SCCACHE_BASEDIRS: '/w/cache/cargo:/w/slot1/ffu' })), true, 'order does not matter');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, { ...chain, SCCACHE_BASEDIRS: '/w/slot2/ffu:/w/cache/cargo' })), false, 'another slot\'s checkout');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, { ...chain, SCCACHE_BASEDIRS: '/w/slot1/ffu' })), false, 'fewer');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, { SCCACHE_CONF: confFile })), false, 'no base dirs to compare with');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine)), false, 'a remote-level server is not the answer to a local-only slot (its cache_location names no folder)');
  const rw = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadWrite', ...chain });
  assert.equal(slotServerOk(exe, slotEnv(dir, rw, chain)), true, 'READ_WRITE on the disk level (w8290) with a remote level too');
  const old = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_VERSION: '0.19.0', ...chain });
  assert.equal(slotServerOk(exe, slotEnv(dir, old, chain)), false);
  const local = await fakeServer(t, exe, { SCCACHE_DIR: dir, SCCACHE_BASEDIRS: chain.SCCACHE_BASEDIRS });
  assert.equal(slotServerOk(exe, slotEnv(dir, local, chain)), false, 'a local-only server when the remote level is wanted');
  // the file is read when asked: the breaker's local-only file makes a server with no remote level the one wanted
  fs.writeFileSync(confFile, LOCAL_ONLY_CONF);
  assert.equal(slotServerOk(exe, slotEnv(dir, local, { ...chain })), true, 'the same local-only server, with the file as the breaker left it (cache_location names the folder)');
  assert.equal(slotServerOk(exe, slotEnv(dir, mine, chain)), false, 'and a server that still has the remote level is not the slot\'s now');
  fs.rmSync(confFile);
  assert.equal(slotServerOk(exe, slotEnv(dir, local, chain)), true, 'a conf file that is not there is no remote level');
  // Windows: the paths in the program's own spelling (not measured there: any case, either slash) against the slot's
  fs.writeFileSync(confFile, remoteConf('http://c:1'));
  const win = await fakeServer(t, exe, { SCCACHE_DIR: dir, ...chain, FAKE_BASEDIRS_JSON: JSON.stringify(['d:/ffw/ffu-sandboxes/slot2/ffu/', 'D:\\ffw\\cache\\cargo\\']) });
  const wenv = { SCCACHE_CONF: confFile, SCCACHE_BASEDIRS: 'D:/ffw/ffu-sandboxes/slot2/ffu;D:/ffw/cache/cargo' };
  assert.equal(slotServerOk(exe, slotEnv(dir, win, wenv), 2000, 'win32'), true);
  assert.equal(slotServerOk(exe, slotEnv(dir, win, wenv), 2000, 'linux'), false, 'a path\'s case counts off Windows');
});

test('take with a remote level: a server that is not this slot\'s with it is stopped and the local level alone is tried once, the conf file rewritten local-only for it; where stops nothing', () => {
  const calls: string[] = [];
  const starts: Record<string, string>[] = [];
  const web = { ...ENV, url: 'http://192.168.1.5:8791' };
  const stop = (_e: string, at: SlotServerAddr) => void calls.push(`stop ${addrText(at)}`);
  // the first start (with the remote level) finds no usable server, the second (local only) does
  const a = lines({ env: web, fresh: true, stop, start: (_e, env) => (starts.push(env), !confRemote(env)) });
  assert.equal(starts.length, 2, 'once with the remote level, once without');
  assert.equal(starts[0]!.SCCACHE_CONF, starts[1]!.SCCACHE_CONF, 'the same file');
  assert.deepEqual(calls, ['stop port 4703', 'stop port 4703'], 'the server on the slot port is stopped before each try');
  assert.equal(a.out.length, 18, 'the printed lines are the local level\'s, the cargo home remap (w8324), the conf file\'s, CI\'s three clippy names and their guard line (w8431)');
  assert.ok(!a.out.some((l) => /WEBDAV|MULTILEVEL|SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
  assert.equal(fs.readFileSync(path.join(a.tmp!, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF, 'what stays on disk is what the working server has: no remote level');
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
  const c = lines({ env: web, stop, start: (_e, env) => !confRemote(env) });
  assert.deepEqual(calls, []);
  assert.equal(c.out.length, 18);
  // no remote level, no second try
  starts.length = 0;
  lines({ stop, start: (_e, env) => (starts.push(env), false) });
  assert.equal(starts.length, 1);
});

test('take stops the server of another holder or one that does not answer as this slot\'s, and leaves the same holder\'s working one (a re-take mid-build would kill its compiles)', () => {
  const dir = tmpDir('w7864-holder-');
  const tmp = path.join(dir, 'sccache-tmp');
  const calls: string[] = [];
  const stop = (_e: string, at: SlotServerAddr) => void calls.push(`stop ${addrText(at)}`);
  const take = (holder: string | undefined, check: boolean, fresh = true) => {
    calls.length = 0;
    const r = lines({ fresh, holder, tmp, stop, check: () => (calls.push('check'), check), start: () => (calls.push('start'), true) });
    assert.ok(r.out.length > 0);
    return calls.join();
  };
  assert.equal(take('A', true), 'stop port 4703,start', 'no stamp: a server from before the stamp (an older version\'s, or a take without a holder) is replaced');
  assert.equal(fs.readFileSync(path.join(tmp, 'server-holder'), 'utf8'), 'A', 'the take that started the server names its holder');
  assert.equal(take('A', true), 'check', 'the same holder, the server answers as this slot\'s: nothing stopped, nothing started');
  assert.equal(take('A', false), 'check,stop port 4703,start', 'the same holder, but it no longer answers as this slot\'s');
  assert.equal(take('B', true), 'stop port 4703,start', 'another holder: its own server');
  assert.equal(fs.readFileSync(path.join(tmp, 'server-holder'), 'utf8'), 'B');
  assert.equal(take(undefined, true), 'stop port 4703,start', 'no holder named: as before the stamp');
  assert.equal(take('B', true, false), 'start', 'where: never stopped, and it makes no stamp of its own');
  fs.writeFileSync(path.join(tmp, 'server-holder'), 'C');
  take('B', true, false);
  assert.equal(fs.readFileSync(path.join(tmp, 'server-holder'), 'utf8'), 'C', 'a where leaves the stamp');
});

test('cacheLines passes the session as the holder of the slot\'s server', () => {
  const root = tmpDir('w7864-holderdeps-');
  const stops: SlotServerAddr[] = [];
  const deps = (platform: NodeJS.Platform) => ({ root, session: 'sess-1', say: () => {}, cache: { env: ENV, platform, sccacheOk: () => true, dirOk: () => true, dirWritable: () => true, start: () => true, stop: (_e: string, at: SlotServerAddr) => void stops.push(at) } }) as unknown as FfuSlotDeps;
  const d = deps('win32');
  assert.ok(cacheLines(d, 'slot3', '/w/cache/cargo', true).length > 0);
  assert.equal(fs.readFileSync(path.join(slotDir(root, 'slot3'), 'sccache-tmp', 'server-holder'), 'utf8'), 'sess-1');
  assert.deepEqual(stops, [{ port: 4703 }]);
  stops.length = 0;
  cacheLines(d, 'slot3', '/w/cache/cargo', true);
  assert.deepEqual(stops, [{ port: 4703 }], 'start stubbed: the check of a kept server is the real program, which is not there, so it is replaced');
  // off Windows the holder is the socket's name: the session's own (macOS's path socket in a long test folder would not fit)
  for (const platform of ['linux'] as const) {
    stops.length = 0;
    assert.ok(cacheLines(deps(platform), 'slot3', '/w/cache/cargo', true).length > 0);
    assert.deepEqual(stops, [slotServerAddr({ platform, tmp: path.join(slotDir(root, 'slot3'), 'sccache-tmp'), holder: 'sess-1' })!], platform);
  }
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

test('take with the slot\'s address held by a listener that never answers: no sccache lines, one warning, and the take is quick', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-take-mute-', t);
  const exe = fakeSccache(dir);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const tmp = path.join(dir, 'tmp');
  const { at, ports } = await liveAddr(tmp);
  await muteAt(t, at);
  const said: string[] = [];
  const t0 = Date.now();
  const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout: path.join(dir, 'co'), platform: process.platform, env: { sccache: exe, dir: cache, gb: 10, ports }, tmp, holder: HOLDER, fresh: true, say: (s) => void said.push(s) });
  const took = Date.now() - t0;
  assert.deepEqual(out, [unsetFor(process.platform, process.arch)]);
  assert.equal(said.length, 1);
  assert.equal(said[0], `ffu-slot: WARNING: no sccache server could be had on ${addrText(at)} within 4 s: this build runs without the compile cache\n`);
  assert.ok(took < 12000, `took ${took} ms: the caps are 3 s (stop), 4 s and 2 s`);
});

test('take: the server gets the slot\'s own temp folder, not the taker\'s (an agent session folder is deleted when the session ends)', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-tmp-', t);
  const exe = fakeSccache(dir);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const slotTmp = path.join(dir, 'st');
  const { at, ports } = await liveAddr(slotTmp);
  stopAtEnd(t, exe, at);
  const env: SlotCacheEnv = { sccache: exe, dir: cache, gb: 10, ports };
  const take = (o: Partial<CompileCacheLinesInput>) => {
    const said: string[] = [];
    const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout: path.join(dir, 'co'), platform: process.platform, env, tmp: slotTmp, holder: HOLDER, say: (m) => void said.push(m), ...o });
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
  assert.equal(fakeStats(exe, at)?.tmpdir, slotTmp, 'the server runs in the slot\'s folder whatever the taker\'s TMPDIR was');
  assert.ok(fs.statSync(slotTmp).isDirectory(), 'made');
  fs.rmSync(sessionA, { recursive: true });
  assert.ok(fs.existsSync(slotTmp), 'it outlives the session');
  // a server that an older version of take left behind (no stamp) with the deleted session's TMPDIR: the next take replaces it
  const gone = path.join(dir, 'session-gone');
  const startOld = () => {
    spawnSync(exe, ['--stop-server'], { env: { ...process.env, ...atEnv(at) } });
    assert.equal(spawnSync(exe, ['--start-server'], { env: { ...process.env, ...atEnv(at), SCCACHE_DIR: cache, TMPDIR: gone }, timeout: 5000 }).status, 0);
  };
  startOld();
  fs.rmSync(path.join(slotTmp, 'server-holder'));
  assert.equal(fakeStats(exe, at)?.tmpdir, gone);
  assert.ok(take({ fresh: true }).out.length > 0);
  assert.equal(fakeStats(exe, at)?.tmpdir, slotTmp, 'a take stops the server of the holder before it and starts its own');
  // where does not stop a server a build may be running under
  if ('uds' in at && !at.uds.startsWith('\\x00')) {
    // a path socket lives in the folder: what else is in it goes, the folder stays
    for (const n of fs.readdirSync(slotTmp)) if (!n.endsWith('.sock')) fs.rmSync(path.join(slotTmp, n), { recursive: true });
  } else fs.rmSync(slotTmp, { recursive: true });
  startOld();
  assert.ok(take({}).out.length > 0);
  assert.equal(fakeStats(exe, at)?.tmpdir, gone, 'where leaves the running server');
  assert.ok(fs.existsSync(slotTmp), 'and still makes the folder');
});

test('take: a temp folder that cannot be made is no cache, warned; the folder is not exported to the build', () => {
  const said: string[] = [];
  const out = compileCacheLines({ sock: SOCK, slot: 'slot3', checkout: '/w/ffu-sandboxes/slot3/ffu', platform: 'win32', arch: 'x64', env: ENV, dirOk: () => true, dirWritable: () => true, sccacheOk: () => true, start: () => true, tmp: '/w/ffu-sandboxes/slot3/sccache-tmp', mkdir: () => { throw new Error('EACCES'); }, say: (m) => void said.push(m) });
  assert.deepEqual(out, [UNSET]);
  assert.match(said[0]!, /WARNING: the slot's compile cache temp folder \/w\/ffu-sandboxes\/slot3\/sccache-tmp cannot be made/);
  const own = path.join(tmpDir('w7864-tmpenv-'), 'sccache-tmp');
  const l = lines({ tmp: own });
  assert.equal(l.started[0]!.env.TMPDIR, own);
  assert.equal(l.started[0]!.env.TMP, own);
  assert.equal(l.started[0]!.env.TEMP, own);
  assert.ok(!l.out.some((x) => /TMP|TEMP/.test(x)), 'the build keeps its own temp folder');
});

test('take stops the slot\'s server first, where does not; release and sweep stop it, with no port or no program nothing', () => {
  const stops: [string, SlotServerAddr][] = [];
  const stop = (exe: string, at: SlotServerAddr) => void stops.push([exe, at]);
  const a = lines({ fresh: true, stop });
  assert.deepEqual(stops, [['/w/tools/sccache-0.20.1/sccache', { port: 4703 }]]);
  assert.ok(a.out.length > 0);
  stops.length = 0;
  lines({ stop });
  assert.deepEqual(stops, [], 'where');
  stopSlotServer({ sock: SOCK, slot: 'slot3', env: ENV, platform: 'win32', sccacheOk: () => true, stop });
  assert.deepEqual(stops, [['/w/tools/sccache-0.20.1/sccache', { port: 4703 }]]);
  stops.length = 0;
  stopSlotServer({ sock: SOCK, slot: 'slot9', env: ENV, platform: 'win32', sccacheOk: () => true, stop });
  stopSlotServer({ sock: SOCK, slot: 'slot3', env: { dir: '/d' }, platform: 'win32', sccacheOk: () => true, stop });
  stopSlotServer({ sock: SOCK, slot: 'slot3', env: ENV, platform: 'win32', sccacheOk: () => false, stop });
  stopSlotServer({ sock: SOCK, slot: 'x', env: ENV, platform: 'win32', sccacheOk: () => true, stop });
  assert.deepEqual(stops, []);
});

test('release and sweep stop a slot\'s server off Windows at its holder\'s socket: the holder given, else the one the temp folder\'s stamp names, else nothing is stopped', () => {
  const tmp = tmpDir('w7864-stopsock-');
  const stops: SlotServerAddr[] = [];
  const stop = (_e: string, at: SlotServerAddr) => void stops.push(at);
  for (const platform of ['linux', 'darwin'] as const) {
    stops.length = 0;
    const input = { slot: 'slot3', env: ENV, platform, tmp, sock: SOCK, sccacheOk: () => true, stop };
    stopSlotServer(input);
    assert.deepEqual(stops, [], `${platform}: no holder and no stamp`);
    stopSlotServer({ ...input, holder: 'A' });
    assert.deepEqual(stops, [slotServerAddr({ platform, tmp, sock: SOCK, holder: 'A' })!], `${platform}: the holder given`);
    assert.ok('uds' in stops[0]!, `${platform}: a socket, not the port`);
    stops.length = 0;
    fs.writeFileSync(path.join(tmp, 'server-holder'), 'B\n');
    stopSlotServer(input);
    assert.deepEqual(stops, [slotServerAddr({ platform, tmp, sock: SOCK, holder: 'B' })!], `${platform}: the stamp's holder`);
    stopSlotServer({ ...input, holder: 'A' });
    assert.deepEqual(stops[1], slotServerAddr({ platform, tmp, sock: SOCK, holder: 'A' }), `${platform}: the holder given over the stamp`);
    fs.rmSync(path.join(tmp, 'server-holder'));
  }
  stops.length = 0;
  stopSlotServer({ sock: SOCK, slot: 'slot3', env: ENV, platform: 'win32', tmp, holder: 'A', sccacheOk: () => true, stop });
  assert.deepEqual(stops, [{ port: 4703 }], 'Windows: the port, whoever holds it');
});

test('release and sweep stop the slots\' servers (stopCacheServers), through the deps', () => {
  const stops: SlotServerAddr[] = [];
  const d = { root: '/w', cache: { env: ENV, platform: 'win32', sccacheOk: () => true, stop: (_e: string, at: SlotServerAddr) => void stops.push(at) } } as unknown as FfuSlotDeps;
  stopCacheServers(d, ['slot2', 'slot3', 'slot9']);
  assert.deepEqual(stops, [{ port: 4702 }, { port: 4703 }], 'slot9 has no port');
  stopCacheServers({} as FfuSlotDeps, ['slot2']);
});

test('stopSccacheServer stops a stand-in server (a port, and off Windows the holder\'s socket) and is quiet with none', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-stop-', t);
  const exe = fakeSccache(dir);
  const port = await fakeServer(t, exe, { SCCACHE_DIR: dir });
  assert.ok(fakeStats(exe, { port })?.effective_cache_mode);
  stopSccacheServer(exe, { port });
  assert.equal(fakeStats(exe, { port })?.effective_cache_mode, null, 'gone');
  stopSccacheServer(exe, { port });
  stopSccacheServer(path.join(dir, 'missing'), { port });
  const { at } = await liveAddr(path.join(dir, 'st'));
  fakeServerAt(t, exe, at, { SCCACHE_DIR: dir });
  assert.ok(fakeStats(exe, at)?.effective_cache_mode, 'up at the address of its holder');
  stopSccacheServer(exe, at);
  assert.equal(fakeStats(exe, at)?.effective_cache_mode, null, 'gone');
  stopSccacheServer(exe, at);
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
  d.cache = { ...d.cache!, platform: 'win32', start: () => true };
  const l = cacheLines(d, 'slot1', '/w/cargo');
  assert.ok(l.includes(`export SCCACHE_DIR='${cache.replace(/\\/g, '/')}'`), l.join('\n'));
  assert.ok(l.includes('export SCCACHE_CACHE_SIZE=4G'), 'the machine\'s cap, FF_COMPILE_CACHE_GB (w8290)');
  assert.ok(l.includes('export SCCACHE_SERVER_PORT=4701'), 'the port the daemon gave the agent');
  assert.ok(l.some((x) => x.startsWith('export SCCACHE_BASEDIRS=') && x.includes(slotCheckout(root, 'slot1').replace(/\\/g, '/'))));
  assert.ok(l.includes(`export SCCACHE_BASEDIRS='${[slotCheckout(root, 'slot1'), '/w/cargo', slotDir(root, 'slot1')].map((x) => x.replace(/\\/g, '/')).join(';')}'`), 'w8324: the folder that holds the slot\'s target is a base dir too');
  const sock = cacheLines({ ...d, session: 'sess-1', cache: { ...d.cache, platform: 'linux' } }, 'slot1', '/w/cargo');
  assert.ok(sock.some((x) => x.startsWith("export SCCACHE_SERVER_UDS='\\x00ffw-sccache-")), 'off Windows the socket of the session that takes it');
  assert.ok(!sock.some((x) => x.startsWith('export SCCACHE_SERVER_PORT=')));
  assert.ok(sock.includes(`export SCCACHE_BASEDIRS='${[slotCheckout(root, 'slot1'), '/w/cargo', slotDir(root, 'slot1')].map((x) => x.replace(/\\/g, '/')).join(':')}'`), 'w8324: off Windows the same three, joined with :');
  const none = realFfuSlotDeps({ FF_WORKER_ROOT: root });
  assert.deepEqual(cacheLines(none, 'slot1'), [], 'an agent that started before the daemon set it, or a machine without the cache: nothing printed, as before the cache (w5616 ffuSlotLease)');
  const failing = { ...realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SCCACHE: exe, FF_COMPILE_CACHE_DIR: path.join(root, 'missing') }), say: () => {} };
  assert.deepEqual(cacheLines(failing, 'slot1'), [unsetFor(process.platform, process.arch)], 'configured but failing: the unset line, so nothing of an earlier take is left in the shell');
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

const PAIRS: [string, string][] = [['FF_SCCACHE', '/home/b/ffw/tools/sccache-0.20.1/sccache'], ['FF_COMPILE_CACHE_DIR', '/home/b/ffw/cache/sccache'], ['FF_COMPILE_CACHE_GB', '10'], ['FF_COMPILE_CACHE_URL', '']];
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

test('port registry: the file is cache/sccache-ports/ports.json (a locked folder) of the outermost worker root, a lone root has its own, FF_SCCACHE_PORTS_FILE overrides one inside a worker root and nothing else', (t) => {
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
  // the override: a file inside this root or the outermost one; anything else is refused (no registry, so no port)
  const own = path.join(lone, 'cache', 'sccache-ports', 'mine.json');
  assert.equal(portRegistryFile(lone, { env: { FF_SCCACHE_PORTS_FILE: own } }), own);
  assert.equal(portRegistryFile(lone, { env: { FF_SCCACHE_PORTS_FILE: path.join('cache', 'sccache-ports', 'rel.json') } }), path.join(lone, 'cache', 'sccache-ports', 'rel.json'), 'a relative path is the root\'s');
  assert.equal(portRegistryFile(ben, { env: { FF_SCCACHE_PORTS_FILE: path.join(main, 'cache', 'ports.json') } }), path.join(main, 'cache', 'ports.json'), 'inside the outermost root');
  for (const bad of ['/x/p.json', lone, `${lone}-evil/p.json`, path.join(lone, '..', 'p.json'), path.join('..', 'p.json'), path.join(lone, 'a', '..', '..', 'p.json'), path.join(path.dirname(lone), 'other', 'ports.json')]) {
    assert.equal(portRegistryFile(lone, { env: { FF_SCCACHE_PORTS_FILE: bad } }), undefined, bad);
  }
  assert.equal(portRegistryFile('F:\\ffw', { platform: 'win32', env: { FF_SCCACHE_PORTS_FILE: 'f:\\FFW\\cache\\p.json' }, isRoot: () => false }), 'f:\\FFW\\cache\\p.json', 'Windows: case does not matter');
  assert.equal(portRegistryFile('F:\\ffw', { platform: 'win32', env: { FF_SCCACHE_PORTS_FILE: 'D:\\ffw\\p.json' }, isRoot: () => false }), undefined, 'another drive');
  assert.equal(portRegistryFile('F:\\ffw', { platform: 'win32', env: { FF_SCCACHE_PORTS_FILE: '\\\\host\\share\\p.json' }, isRoot: () => false }), undefined, 'a share');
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

test('port registry: a lock dated in the future is a stale one (a clock that was set back, a copied file): taken over, where a lock a few seconds ahead of a coarse file time is not', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, '');
  const ahead = new Date(Date.now() + 3_600_000);
  fs.utimesSync(lock, ahead, ahead);
  assert.equal(portRegistry(file).port('new'), POOL_BASE + 1, 'an hour ahead is never old: without this it would hold the registry for good');
  assert.ok(!fs.existsSync(lock));
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.stale-')), []);
  // a second or two ahead is a file system's coarse time, a live holder's
  fs.writeFileSync(lock, '');
  const near = new Date(Date.now() + 2_000);
  fs.utimesSync(lock, near, near);
  let now = Date.now();
  assert.equal(portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('newer'), undefined);
  assert.ok(fs.existsSync(lock), 'kept');
});

test('port registry: a stale lock is moved aside before it is removed, and a lock another process made meanwhile is not deleted', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, '');
  // the stale look sees an old lock, but what is there by the time it is moved is a fresh one (another process took the
  // stale one over and made its own): it is put back, and the wait gives up
  // (w8216 review 5: this mocked statSync, which the code never calls; the lock is read by lstat)
  const real = fs.lstatSync;
  let first = true;
  t.mock.method(fs, 'lstatSync', ((f: fs.PathLike, ...a: unknown[]) => {
    const st = (real as (...x: unknown[]) => fs.Stats | fs.BigIntStats)(f, ...a);
    if (first && String(f) === lock) {
      first = false;
      const old = typeof st.mtimeMs === 'bigint' ? 0n : 0;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mtimeMs: old });
    }
    return st;
  }) as typeof fs.lstatSync);
  let now = Date.now();
  const raced = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 });
  assert.equal(raced.port('new'), undefined, 'the fresh lock is another\'s');
  assert.ok(!first, 'the stale look ran');
  assert.ok(fs.existsSync(lock), 'and still there');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.stale-')), [], 'nothing left aside');
  t.mock.restoreAll();
  // a truly stale one is gone with nothing left aside
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lock, old, old);
  assert.equal(portRegistry(file).port('new'), POOL_BASE + 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['ports.json']);
});

test('port registry (w8216): a lock a fourth process made before the put-back is never replaced by it', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, 'a dead process');
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lock, old, old);
  const rename = fs.renameSync;
  const lstat = fs.lstatSync;
  let raced = false;
  let fourth = false;
  // between the stale look and the move, the dead lock is taken over and a live holder makes its own
  t.mock.method(fs, 'renameSync', ((a: fs.PathLike, b: fs.PathLike) => {
    if (!raced && String(a) === lock && String(b).includes('.stale-')) {
      raced = true;
      fs.rmSync(lock);
      fs.writeFileSync(lock, 'the live holder');
    }
    return rename(a, b);
  }) as typeof fs.renameSync);
  // and when the moved lock is looked at, a fourth process makes the lock
  t.mock.method(fs, 'lstatSync', ((p: fs.PathLike, ...a: unknown[]) => {
    const st = (lstat as (...x: unknown[]) => unknown)(p, ...a);
    if (raced && !fourth && String(p).includes('.stale-')) {
      fourth = true;
      fs.writeFileSync(lock, 'the fourth', { flag: 'wx' });
    }
    return st;
  }) as typeof fs.lstatSync);
  let now = Date.now();
  assert.equal(portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('new'), undefined);
  t.mock.restoreAll();
  assert.ok(raced && fourth, 'the race ran');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'the fourth', 'the newer lock is kept');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.stale-')), [], 'nothing left aside');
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

test('port registry (w8216): a fresh lock is a live holder\'s even when its realpath fails (its holder is deleting it): never moved aside', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, 'another holder');
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === lock) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return (real as (...x: unknown[]) => unknown)(p, ...a);
  }) as typeof fs.realpathSync.native);
  // the put-back would restore a moved lock, so the end state alone cannot tell (w8216 review 5): record every move
  const rename = fs.renameSync;
  const moves: string[] = [];
  t.mock.method(fs, 'renameSync', ((a: fs.PathLike, b: fs.PathLike) => {
    if (String(a) === lock) moves.push(String(b));
    return rename(a, b);
  }) as typeof fs.renameSync);
  let now = Date.now();
  assert.equal(portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('new'), undefined, 'waited for, not taken');
  t.mock.restoreAll();
  assert.deepEqual(moves, [], 'never moved aside');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'another holder', 'the holder\'s lock is where it was');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.stale-')), []);
});

test('port registry (w8216): a lock taken over before the write (a holder past lockStaleMs) writes nothing and leaves the new holder\'s lock', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  const sync = fs.fsyncSync;
  // between the lock and the rename another process takes it over: the lock now holds its token
  t.mock.method(fs, 'fsyncSync', ((fd: number) => (sync(fd), fs.writeFileSync(lock, 'the new holder'))) as typeof fs.fsyncSync);
  assert.equal(r.port('new'), undefined, 'no port this time, never one written under another\'s lock');
  t.mock.restoreAll();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).ports, { has: POOL_BASE }, 'the file is as it was');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'the new holder', 'its lock is not deleted');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp-')), [], 'no temp file left');
});

test('port registry (w8216): a rename Windows refuses for a moment (a reader has the file open) is tried again on win32 within the one wait; elsewhere it is an error', (t) => {
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    const { file } = reg(t);
    const rename = fs.renameSync;
    let refused = 0;
    t.mock.method(fs, 'renameSync', ((a: fs.PathLike, b: fs.PathLike) => {
      if (String(b) === file && refused < 3) {
        refused++;
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return rename(a, b);
    }) as typeof fs.renameSync);
    let now = Date.now();
    const waits: number[] = [];
    const got = portRegistry(file, { platform, now: () => now, sleep: (ms) => (waits.push(ms), void (now += ms)), lockWaitMs: 200 }).port('k');
    t.mock.restoreAll();
    if (platform === 'win32') {
      assert.equal(got, POOL_BASE, 'win32: waited out');
      assert.equal(refused, 3);
    } else {
      assert.equal(got, undefined, `${platform}: a real error, at once`);
      assert.equal(refused, 1);
      assert.deepEqual(waits, []);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp-') || f.endsWith('.lock')), [], `${platform}: nothing left`);
  }
  // the rename's retries share the lock's deadline: 150 ms spent waiting for the lock first, then a refusal that lasts gives up
  // once the one 200 ms wait is spent (a deadline of the rename's own would make it 350)
  const { file } = reg(t);
  const lock = `${file}.lock`;
  const link = fs.linkSync;
  let busy = 0;
  t.mock.method(fs, 'linkSync', ((s: fs.PathLike, p: fs.PathLike) => {
    if (String(p) === lock && busy++ < 10) throw Object.assign(new Error('EEXIST: file already exists, link'), { code: 'EEXIST' });
    return link(s, p);
  }) as typeof fs.linkSync);
  t.mock.method(fs, 'renameSync', ((_a: fs.PathLike, b: fs.PathLike) => {
    throw Object.assign(new Error(`EPERM ${String(b)}`), { code: 'EPERM' });
  }) as typeof fs.renameSync);
  let now = Date.now();
  const start = now;
  assert.equal(portRegistry(file, { platform: 'win32', now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 200 }).port('k'), undefined);
  t.mock.restoreAll();
  assert.ok(busy > 10, 'the lock was waited for first');
  assert.ok(now - start <= 200 + 15, `within the one wait (${now - start} ms)`);
});

test('port registry (w8216 review): a lock whose token cannot be written is removed at once, never left for lockStaleMs', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  const open = fs.openSync;
  const write = fs.writeSync;
  const lockFds = new Set<number>();
  t.mock.method(fs, 'openSync', ((p: fs.PathLike, ...a: unknown[]) => {
    const fd = (open as (...x: unknown[]) => number)(p, ...a);
    if (String(p).startsWith(`${lock}.new-`)) lockFds.add(fd); // w8234: the token is written under the call's own name, then linked
    return fd;
  }) as typeof fs.openSync);
  t.mock.method(fs, 'writeSync', ((fd: number, ...a: unknown[]) => {
    if (lockFds.has(fd)) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    return (write as (...x: unknown[]) => number)(fd, ...a);
  }) as typeof fs.writeSync);
  assert.equal(r.port('new'), undefined, 'no port this time');
  t.mock.restoreAll();
  assert.equal(fs.existsSync(lock), false, 'the lock is gone');
  let now = Date.now();
  assert.equal(portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 500 }).port('next'), POOL_BASE + 1, 'the next caller gets a port');
});

test('port registry (w8216 review): a holder whose own lock\'s realpath fails still writes and releases it (no realpath judges the token)', (t) => {
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    const { r, file } = reg(t);
    assert.equal(r.port('has'), POOL_BASE);
    const lock = `${file}.lock`;
    const real = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', ((p: fs.PathLike, ...a: unknown[]) => {
      if (String(p) === lock) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return (real as (...x: unknown[]) => unknown)(p, ...a);
    }) as typeof fs.realpathSync.native);
    assert.equal(portRegistry(file, { platform }).port('new'), POOL_BASE + 1, `${platform}: a port`);
    t.mock.restoreAll();
    assert.equal(fs.existsSync(lock), false, `${platform}: released`);
  }
});

test('port registry (w8216): a first read that fails for a moment with no last known port goes on to the locked read', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const open = fs.openSync;
  let refused = 0;
  t.mock.method(fs, 'openSync', ((p: fs.PathLike, ...a: unknown[]) => {
    // the lock-free read of ports.json only: a sharing violation while another process renames it in
    if (String(p) === file && refused === 0) {
      refused++;
      throw Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' });
    }
    return (open as (...x: unknown[]) => number)(p, ...a);
  }) as typeof fs.openSync);
  assert.equal(portRegistry(file).port('has'), POOL_BASE, 'read again under the lock: its own port, not a new one');
  t.mock.restoreAll();
  assert.equal(refused, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).ports, { has: POOL_BASE });
});

test('port registry (w8216): making the lock Windows refuses for a moment (a lock still being deleted) is tried again on win32 only', (t) => {
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    const { file } = reg(t);
    const lock = `${file}.lock`;
    const link = fs.linkSync;
    let refused = 0;
    // the name is there while it is refused (a lock being deleted), gone once the refusals end
    fs.writeFileSync(lock, 'being deleted');
    t.mock.method(fs, 'linkSync', ((s: fs.PathLike, p: fs.PathLike) => {
      if (String(p) === lock && refused === 2) {
        refused++;
        fs.rmSync(lock, { force: true });
      }
      if (String(p) === lock && refused < 2) {
        refused++;
        throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
      }
      return link(s, p);
    }) as typeof fs.linkSync);
    let now = Date.now();
    const got = portRegistry(file, { platform, now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 200 }).port('k');
    t.mock.restoreAll();
    assert.equal(got, platform === 'win32' ? POOL_BASE : undefined, platform);
    assert.equal(refused, platform === 'win32' ? 3 : 1, platform);
  }
});

test('port registry (w8216 review): a holder whose lock was taken over never moves a bad registry aside', (t) => {
  const { file } = reg(t);
  fs.writeFileSync(file, 'not json');
  const lock = `${file}.lock`;
  // another process takes the lock over right after this one made it (it reads the file under the lock next)
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', ((s: fs.PathLike, p: fs.PathLike) => {
    link(s, p);
    if (String(p) === lock) {
      t.mock.restoreAll();
      fs.rmSync(lock);
      fs.writeFileSync(lock, 'the new holder');
    }
  }) as typeof fs.linkSync);
  assert.equal(portRegistry(file).port('k'), undefined);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(file, 'utf8'), 'not json', 'left where it is');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.bad-')), []);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'the new holder');
});

test('port registry (w8216 review 3): a live lock moved aside by a waiter that judged an older lock there is put back', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, 'a dead process');
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(lock, old, old);
  const rename = fs.renameSync;
  let raced = false;
  t.mock.method(fs, 'renameSync', ((a: fs.PathLike, b: fs.PathLike) => {
    if (!raced && String(a) === lock && String(b).includes('.stale-')) {
      // stalled after its look: meanwhile another waiter took the dead lock over and made its own
      raced = true;
      fs.rmSync(lock);
      fs.writeFileSync(lock, 'the live holder');
    }
    return rename(a, b);
  }) as typeof fs.renameSync);
  let now = Date.now();
  assert.equal(portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('new'), undefined, 'waited for the live holder');
  t.mock.restoreAll();
  assert.ok(raced);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'the live holder', 'its lock is back');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.stale-')), [], 'nothing left aside');
});

test('port registry (w8223): the lock wait runs on a monotonic clock: a wall clock stepped back never stretches it', (t) => {
  const { file } = reg(t);
  const lock = `${file}.lock`;
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', ((s: fs.PathLike, p: fs.PathLike) => {
    if (String(p) === lock) throw Object.assign(new Error('EEXIST: file already exists, link'), { code: 'EEXIST' });
    return link(s, p);
  }) as typeof fs.linkSync);
  // injected: the wall clock goes back an hour at every wait, the monotonic one forward by the wait
  let wall = Date.now();
  let mono = 0;
  let slept = 0;
  const got = portRegistry(file, { now: () => wall, clock: () => mono, sleep: (ms) => {
    // a runaway wait (judged by the stepped-back wall clock) is cut off, which the assert below then fails on
    if ((slept += ms) > 5000) throw new Error('runaway wait');
    mono += ms;
    wall -= 3600_000;
  }, lockWaitMs: 500 }).port('k');
  assert.equal(got, undefined);
  assert.ok(slept >= 500 && slept <= 500 + 15, `the wait ended at lockWaitMs (${slept} ms)`);
  // the default clock is not Date.now: a Date.now that only goes back still ends a real 100 ms wait
  let back = Date.now();
  t.mock.method(Date, 'now', () => (back -= 1000));
  let waits = 0;
  // real waits; a runaway loop (the wait judged by Date.now) is cut off after 200 of them, which the test then fails on
  const sleep = (ms: number) => {
    if (++waits > 200) throw new Error('runaway wait');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  };
  assert.equal(portRegistry(file, { sleep, lockWaitMs: 100 }).port('k'), undefined);
  t.mock.restoreAll();
  assert.ok(waits <= 20, `ended on the monotonic clock (${waits} waits of 15 ms)`);
});

test('port registry (w8216 review 3): a Windows refusal to make the lock with no lock there is tried only a few times, never the whole wait', (t) => {
  const { file } = reg(t);
  const lock = `${file}.lock`;
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', ((s: fs.PathLike, p: fs.PathLike) => {
    if (String(p) === lock) throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
    return link(s, p);
  }) as typeof fs.linkSync);
  const waits: number[] = [];
  let now = Date.now();
  assert.equal(portRegistry(file, { platform: 'win32', now: () => now, sleep: (ms) => (waits.push(ms), void (now += ms)), lockWaitMs: 500 }).port('k'), undefined);
  t.mock.restoreAll();
  // a lock being deleted is not seen by lstat (measured on BEAST): 4 tries of 15 ms, not the 500 ms wait
  assert.deepEqual(waits, [15, 15, 15, 15], 'a few short waits');
});

test('port registry (w8216 review 3): a lock that cannot be read is not written under, and is still released', (t) => {
  for (const unreadableAt of [1, 2] as const) {
    const { r, file } = reg(t);
    assert.equal(r.port('has'), POOL_BASE);
    const lock = `${file}.lock`;
    const open = fs.openSync;
    let reads = 0;
    t.mock.method(fs, 'openSync', ((p: fs.PathLike, ...a: unknown[]) => {
      // the token's reads (a number of flags; the lock is made with 'wx'): the first before the rename, the second at release
      if (String(p) === lock && typeof a[0] === 'number' && ++reads === unreadableAt) throw Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' });
      return (open as (...x: unknown[]) => number)(p, ...a);
    }) as typeof fs.openSync);
    const got = portRegistry(file).port('new');
    t.mock.restoreAll();
    if (unreadableAt === 1) {
      assert.equal(got, undefined, 'not written while its token cannot be read');
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).ports, { has: POOL_BASE });
    } else assert.equal(got, POOL_BASE + 1);
    assert.equal(fs.existsSync(lock), false, `released (unreadable at read ${unreadableAt})`);
  }
});

test('port registry (w8233): a registry replaced between the look and the open is read again, and never moved aside as bad', (t) => {
  for (const swaps of [1, Infinity]) {
    const { r, file } = reg(t);
    assert.equal(r.port('a'), POOL_BASE);
    assert.equal(r.port('b'), POOL_BASE + 1);
    const lstat = fs.lstatSync;
    let n = 0;
    // a late rename of the file lands after each look (a holder whose lock was taken over): the open sees another file
    t.mock.method(fs, 'lstatSync', ((p: fs.PathLike, ...a: unknown[]) => {
      const st = (lstat as (...x: unknown[]) => unknown)(p, ...a);
      if (String(p) === file && n < swaps) {
        n++;
        fs.copyFileSync(file, `${file}.swap`);
        fs.renameSync(`${file}.swap`, file);
      }
      return st;
    }) as typeof fs.lstatSync);
    let now = Date.now();
    const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('c');
    t.mock.restoreAll();
    assert.ok(n >= 1, 'the swap ran');
    // once: read again and given the next port; every time: no port this time, never the registry begun again
    assert.equal(got, swaps === 1 ? POOL_BASE + 2 : undefined, `swaps ${swaps}`);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.bad-')), [], `nothing moved aside (swaps ${swaps})`);
    const ports = JSON.parse(fs.readFileSync(file, 'utf8')).ports;
    assert.equal(ports.a, POOL_BASE);
    assert.equal(ports.b, POOL_BASE + 1);
  }
});

test('port registry (w8233): on Windows a registry whose realpath fails for a moment is unreadable, never bad (elsewhere realpath is not asked: a port)', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('a'), POOL_BASE);
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === file) throw Object.assign(new Error('EPERM: operation not permitted, realpath'), { code: 'EPERM' });
    return (real as (...x: unknown[]) => unknown)(p, ...a);
  }) as typeof fs.realpathSync.native);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('new');
  t.mock.restoreAll();
  // readRegularFile asks realpath only on win32 (server/fsLink.ts)
  const win = process.platform === 'win32';
  assert.equal(got, win ? undefined : POOL_BASE + 1, win ? 'no port this time' : 'a port');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.bad-')), [], 'nothing moved aside');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).ports, win ? { a: POOL_BASE } : { a: POOL_BASE, new: POOL_BASE + 1 });
});

test('port registry (w8232): a junction at the lock whose target became a file (a link elsewhere) is removed, never followed: the registry is not locked for good', (t) => {
  for (const targetIs of process.platform === 'win32' ? ['a file'] : ['a file', 'missing']) {
    const { r, file } = reg(t);
    assert.equal(r.port('has'), POOL_BASE);
    const lock = `${file}.lock`;
    const target = path.join(path.dirname(file), 'target');
    if (process.platform === 'win32') {
      // lstat of such a junction answers ENOENT while making the lock answers EEXIST (measured on BEAST's ReFS)
      fs.mkdirSync(target);
      fs.symlinkSync(target, lock, 'junction');
      fs.rmdirSync(target);
    } else fs.symlinkSync(target, lock);
    if (targetIs === 'a file') fs.writeFileSync(target, 'kept');
    let now = Date.now();
    const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 200, lockStaleMs: 0 }).port('new');
    assert.equal(got, POOL_BASE + 1, `a port (target ${targetIs})`);
    if (targetIs === 'a file') assert.equal(fs.readFileSync(target, 'utf8'), 'kept', 'its target untouched');
    assert.ok(!fs.readdirSync(path.dirname(file)).some((f) => f === path.basename(lock) || f.includes('.stale-')), 'the link is gone');
  }
});

test('port registry (w8216 review 6): a Windows refusal to make the lock while a lock is there is waited out, not cut short after a few tries', (t) => {
  const { file } = reg(t);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, 'a live holder');
  const link = fs.linkSync;
  let refused = 0;
  t.mock.method(fs, 'linkSync', ((s: fs.PathLike, p: fs.PathLike) => {
    if (String(p) === lock) {
      if (++refused <= 8) throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
      fs.rmSync(lock, { force: true });
    }
    return link(s, p);
  }) as typeof fs.linkSync);
  let now = Date.now();
  const got = portRegistry(file, { platform: 'win32', now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 500 }).port('k');
  t.mock.restoreAll();
  assert.equal(refused, 9);
  assert.equal(got, POOL_BASE, 'more than 4 refusals with the lock named are waited out');
});

test('port registry (w8233 review): a registry swapped during two reads under the lock is read a third time and gives a port', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('a'), POOL_BASE);
  assert.equal(r.port('b'), POOL_BASE + 1);
  const open = fs.openSync;
  let n = 0;
  // the swap lands between the look and the open, only once the lock is held: the first two reads under the lock are refused
  // ("replaced while it was opened"), the third (READ_TRIES) reads it
  t.mock.method(fs, 'openSync', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === file && n < 2 && fs.existsSync(`${file}.lock`)) {
      n++;
      fs.copyFileSync(file, `${file}.swap`);
      fs.renameSync(`${file}.swap`, file);
    }
    return (open as (...x: unknown[]) => number)(p, ...a);
  }) as typeof fs.openSync);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('c');
  t.mock.restoreAll();
  assert.equal(n, 2, 'swapped twice under the lock');
  assert.equal(got, POOL_BASE + 2);
});

test('port registry (w8233 review): a regular registry over the read cap is still bad (w8106): moved aside and begun again', (t) => {
  const { file } = reg(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(REGULAR_READ_CAP + 1, 0x20));
  let now = Date.now();
  assert.equal(portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('k'), POOL_BASE);
  assert.ok(fs.readdirSync(path.dirname(file)).some((f) => f.includes('.bad-')), 'moved aside');
});

test('port registry (w8232 review): a name at the lock lstat cannot see but its folder lists is removed by rmdir, on any file system', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.mkdirSync(lock);
  const lstat = fs.lstatSync;
  // the code's own looks (no options, or bigint) see nothing while a folder is there, as with a junction on ReFS
  t.mock.method(fs, 'lstatSync', ((p: fs.PathLike, ...a: unknown[]) => {
    const o = a[0] as { bigint?: boolean } | undefined;
    if (String(p) === lock && (o === undefined || o.bigint) && fs.statSync(lock, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error('ENOENT: mocked'), { code: 'ENOENT' });
    return (lstat as (...x: unknown[]) => unknown)(p, ...a);
  }) as typeof fs.lstatSync);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('new');
  t.mock.restoreAll();
  assert.equal(got, POOL_BASE + 1);
});

test('port registry (w8232 review): a live regular lock that lstat cannot see but its folder lists is never removed (rmdir refuses a file)', (t) => {
  const { file } = reg(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, 'live holder');
  const lstat = fs.lstatSync;
  // only the code's own looks fail (Node's rmSync looks with throwIfNoEntry, which a wider mock would break)
  let looks = 0;
  t.mock.method(fs, 'lstatSync', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === lock && (a[0] === undefined || (a[0] as { bigint?: boolean }).bigint) && ++looks) throw Object.assign(new Error('ENOENT: mocked'), { code: 'ENOENT' });
    return (lstat as (...x: unknown[]) => unknown)(p, ...a);
  }) as typeof fs.lstatSync);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('k');
  t.mock.restoreAll();
  assert.equal(got, undefined);
  assert.ok(looks > 0, 'the code looked at the lock through the mock');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'live holder', 'the live lock is untouched');
});

test('port registry (w8234): a link at the lock whose target is gone is removed without following it: nothing made at its target, a port the first time', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  const target = path.join(path.dirname(file), 'gone');
  if (process.platform === 'win32') {
    // lstat of such a junction answers ENOENT and making a file there makes a folder at its target (measured on BEAST's ReFS)
    fs.mkdirSync(target);
    fs.symlinkSync(target, lock, 'junction');
    fs.rmdirSync(target);
  } else fs.symlinkSync(target, lock);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 200 }).port('new');
  assert.equal(got, POOL_BASE + 1, 'a port the first time');
  assert.ok(!fs.existsSync(target), 'nothing made at the target');
  assert.ok(!fs.readdirSync(path.dirname(file)).some((f) => f === path.basename(lock) || f.includes('.stale-')), 'the link is gone, none left aside');
});

test('port registry (w8234): a link at ports.json whose target is gone is removed and the registry begun again: a port, call after call', (t) => {
  const { file } = reg(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const target = path.join(path.dirname(file), 'gone');
  if (process.platform === 'win32') {
    fs.mkdirSync(target);
    fs.symlinkSync(target, file, 'junction');
    fs.rmdirSync(target);
  } else fs.symlinkSync(target, file);
  let now = Date.now();
  const r = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 200 });
  assert.equal(r.port('a'), POOL_BASE);
  assert.equal(portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 200 }).port('b'), POOL_BASE + 1);
  assert.ok(!fs.existsSync(target), 'nothing made at the target');
  assert.ok(fs.lstatSync(file).isFile(), 'ports.json is a regular file now');
});

/** For the rest of test `t`, the real empty folder at `name` looks like a junction whose target is gone: on a Dev Drive (ReFS)
 * the code's own lstat finds no entry while its folder lists it, and stat finds no target (measured on BEAST). */
function danglingAt(t: TestContext, name: string): void {
  const lstat = fs.lstatSync;
  const stat = fs.statSync;
  const isDir = () => (stat as (...x: unknown[]) => fs.Stats | undefined)(name, { throwIfNoEntry: false })?.isDirectory();
  const enoent = () => Object.assign(new Error('ENOENT: mocked'), { code: 'ENOENT' });
  t.mock.method(fs, 'lstatSync', ((p: fs.PathLike, ...a: unknown[]) => {
    const o = a[0] as { bigint?: boolean } | undefined;
    if (String(p) === name && (o === undefined || o.bigint) && isDir()) throw enoent();
    return (lstat as (...x: unknown[]) => unknown)(p, ...a);
  }) as typeof fs.lstatSync);
  t.mock.method(fs, 'statSync', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === name && a[0] === undefined && isDir()) throw enoent();
    return (stat as (...x: unknown[]) => unknown)(p, ...a);
  }) as typeof fs.statSync);
}

test('port registry (w8234): the lock is never made at a name lstat cannot see but its folder lists, on any file system', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.mkdirSync(lock);
  danglingAt(t, lock);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('new');
  t.mock.restoreAll();
  assert.ok(!fs.existsSync(lock) || fs.readdirSync(lock).length === 0, 'nothing made in the listed name');
  assert.equal(got, POOL_BASE + 1);
});

test('port registry (w8234): a name at ports.json lstat cannot see but its folder lists is removed under the lock, on any file system', (t) => {
  const { file } = reg(t);
  fs.mkdirSync(file, { recursive: true });
  danglingAt(t, file);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('k');
  t.mock.restoreAll();
  assert.equal(got, POOL_BASE);
  assert.ok(fs.lstatSync(file).isFile());
});

test('port registry (w8234): a junction at ports.json that lstat calls a folder (NTFS, a Low-integrity worker\'s) whose target is gone is removed, on any file system', (t) => {
  const { file } = reg(t);
  fs.mkdirSync(file, { recursive: true });
  const stat = fs.statSync;
  const real = fs.realpathSync.native;
  const isDir = () => (stat as (...x: unknown[]) => fs.Stats | undefined)(file, { throwIfNoEntry: false })?.isDirectory();
  // lstat answers a folder (the real one); realpath and stat find no target, as for a dangling junction (fsLink.ts isLink)
  t.mock.method(fs, 'statSync', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === file && a[0] === undefined && isDir()) throw Object.assign(new Error('ENOENT: mocked'), { code: 'ENOENT' });
    return (stat as (...x: unknown[]) => unknown)(p, ...a);
  }) as typeof fs.statSync);
  t.mock.method(fs.realpathSync, 'native', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === file && isDir()) throw Object.assign(new Error('ENOENT: mocked'), { code: 'ENOENT' });
    return (real as (...x: unknown[]) => string)(p, ...a);
  }) as typeof fs.realpathSync.native);
  let now = Date.now();
  const r = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 });
  const got = r.port('k');
  t.mock.restoreAll();
  assert.equal(got, POOL_BASE);
  assert.ok(fs.lstatSync(file).isFile());
});

test('port registry (w8234): a real empty folder at ports.json is never removed (it reads as unreadable, as before)', (t) => {
  const { file } = reg(t);
  fs.mkdirSync(file, { recursive: true });
  let now = Date.now();
  assert.equal(portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('k'), undefined);
  assert.ok(fs.lstatSync(file).isDirectory(), 'kept');
});

/** Plants a link at the lock the moment before this call first makes it (by `openSync(lock, 'wx')` before w8234's review 2, by
 * `linkSync(own, lock)` since): one whose target is gone, or one at a folder of someone else's. Returns how many were planted. */
function plantAtCreate(t: TestContext, lock: string, target: string, dangling: boolean): () => number {
  const open = fs.openSync;
  const link = fs.linkSync;
  let planted = 0;
  const plant = () => {
    if (planted > 0) return;
    planted++;
    if (dangling) fs.mkdirSync(target);
    fs.symlinkSync(target, lock, process.platform === 'win32' ? 'junction' : 'dir');
    if (dangling) fs.rmdirSync(target);
  };
  t.mock.method(fs, 'openSync', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === lock && a[0] === 'wx') plant();
    return (open as (...x: unknown[]) => number)(p, ...a);
  }) as typeof fs.openSync);
  t.mock.method(fs, 'linkSync', ((s: fs.PathLike, p: fs.PathLike) => {
    if (String(p) === lock) plant();
    return link(s, p);
  }) as typeof fs.linkSync);
  return () => planted;
}

test('port registry (w8234 review 2): a link planted at the lock the moment before it is made is never made through: nothing at its target, a port', (t) => {
  for (const dangling of [true, false]) {
    const { r, file } = reg(t);
    assert.equal(r.port('has'), POOL_BASE);
    const lock = `${file}.lock`;
    const target = path.join(path.dirname(file), dangling ? 'gone' : 'victim');
    if (!dangling) {
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'keep'), 'keep');
    }
    const planted = plantAtCreate(t, lock, target, dangling);
    let now = Date.now();
    const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 200 }).port('new');
    t.mock.restoreAll();
    assert.equal(planted(), 1, 'the link was planted');
    if (dangling) {
      assert.ok(!fs.existsSync(target), 'nothing made at the target');
      assert.equal(got, POOL_BASE + 1, 'a dangling link is removed and the lock made');
    } else {
      assert.deepEqual(fs.readdirSync(target), ['keep'], 'nothing made in the folder it points at');
      assert.equal(fs.readFileSync(path.join(target, 'keep'), 'utf8'), 'keep');
    }
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.new-')), [], 'no own name left');
  }
});

test('port registry (w8234 review 3): a link planted at ports.json after the clear under the lock, at the rename, is cleared before the next try: a port', (t) => {
  // The lock keeps other daemons out, not a worker who can write in the folder: such a link refuses the rename (EPERM on
  // Windows) until the rename loop's own clear removes it. On posix the rename replaces the link anyway.
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const target = path.join(path.dirname(file), 'gone');
  const rename = fs.renameSync;
  let planted = 0;
  t.mock.method(fs, 'renameSync', ((a: fs.PathLike, b: fs.PathLike) => {
    if (String(b) === file && String(a).includes('.tmp-') && planted === 0) {
      planted++;
      fs.rmSync(file);
      fs.mkdirSync(target);
      fs.symlinkSync(target, file, process.platform === 'win32' ? 'junction' : 'dir');
      fs.rmdirSync(target);
    }
    return rename(a, b);
  }) as typeof fs.renameSync);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 300 }).port('new');
  t.mock.restoreAll();
  assert.equal(planted, 1, 'the link was planted');
  assert.equal(got, POOL_BASE + 1);
  assert.ok(fs.lstatSync(file).isFile(), 'ports.json is the new registry');
  assert.ok(!fs.existsSync(target), 'nothing made at the target');
});

/** isLink(name) says a link (its realpath fails) and stat(name) fails while name is a live regular file: how they misjudge a
 * lock or a registry under contention (w8232 review), which a removal by anything but rmdir would remove (w8234 review 2). */
function misjudged(t: TestContext, name: string): void {
  const stat = fs.statSync;
  const real = fs.realpathSync.native;
  const enoent = () => Object.assign(new Error('ENOENT: no such file or directory (mocked)'), { code: 'ENOENT' });
  t.mock.method(fs, 'statSync', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === name && a[0] === undefined) throw enoent();
    return (stat as (...x: unknown[]) => unknown)(p, ...a);
  }) as typeof fs.statSync);
  t.mock.method(fs.realpathSync, 'native', ((p: fs.PathLike, ...a: unknown[]) => {
    if (String(p) === name) throw enoent();
    return (real as (...x: unknown[]) => string)(p, ...a);
  }) as typeof fs.realpathSync.native);
}

test('port registry (w8234 review 2): a live lock that isLink and stat misjudge is never removed', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, 'live holder');
  misjudged(t, lock);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('k');
  t.mock.restoreAll();
  assert.equal(fs.existsSync(lock) ? fs.readFileSync(lock, 'utf8') : '(removed)', 'live holder', 'the live lock is untouched');
  assert.equal(got, undefined, 'the other holder has the lock');
});

test('port registry (w8234 review 2): a live registry that isLink and stat misjudge is never removed: no port given twice', (t) => {
  const { file } = reg(t);
  fs.writeFileSync(file, `${JSON.stringify({ ports: { a: POOL_BASE, b: POOL_BASE + 1 } }, null, 1)}
`);
  misjudged(t, file);
  let now = Date.now();
  const got = portRegistry(file, { now: () => now, sleep: (ms) => void (now += ms), lockWaitMs: 100 }).port('k');
  t.mock.restoreAll();
  // on Windows readRegularFile asks realpath, so the registry is unreadable (no port); elsewhere it reads and k gets the next
  assert.ok(got === undefined || got === POOL_BASE + 2, `never a port another key holds (got ${got})`);
  const ports = (JSON.parse(fs.readFileSync(file, 'utf8')) as { ports: Record<string, number> }).ports;
  assert.equal(ports.a, POOL_BASE, 'the live registry is kept');
  assert.equal(ports.b, POOL_BASE + 1);
});

test('port registry (w8234 review 3): the own name of the lock and the temp name of the registry carry a random part no worker can plant at first', (t) => {
  const { file } = reg(t);
  const lock = `${file}.lock`;
  const open = fs.openSync;
  const own: string[] = [];
  const tmp: string[] = [];
  t.mock.method(fs, 'openSync', ((p: fs.PathLike, ...a: unknown[]) => {
    if (a[0] === 'wx' && String(p).startsWith(`${lock}.new-`)) own.push(String(p).slice(lock.length));
    if (a[0] === 'wx' && String(p).startsWith(`${file}.tmp-`)) tmp.push(String(p).slice(file.length));
    return (open as (...x: unknown[]) => number)(p, ...a);
  }) as typeof fs.openSync);
  const now = Date.now();
  const r = portRegistry(file, { now: () => now });
  assert.equal(r.port('a'), POOL_BASE);
  assert.equal(r.port('b'), POOL_BASE + 1);
  t.mock.restoreAll();
  assert.equal(own.length, 2);
  for (const n of own) assert.match(n, new RegExp(`^\\.new-${process.pid}-[0-9a-f]{16}-\\d+$`));
  assert.notEqual(own[0]!.replace(/-\d+$/, ''), own[1]!.replace(/-\d+$/, ''), 'a new random part each call');
  assert.equal(tmp.length, 2);
  for (const n of tmp) assert.match(n, new RegExp(`^\\.tmp-${process.pid}-${now}-[0-9a-f]{12}$`));
  assert.notEqual(tmp[0], tmp[1], 'the same time, still another name');
});

test('port registry (w8234 review 3): a link planted at the temp name of the registry a worker can work out (pid and time) is never written through', (t) => {
  const { r, file } = reg(t);
  assert.equal(r.port('has'), POOL_BASE);
  const now = Date.now();
  const target = path.join(path.dirname(file), 'gone');
  fs.mkdirSync(target);
  fs.symlinkSync(target, `${file}.tmp-${process.pid}-${now}`, process.platform === 'win32' ? 'junction' : 'dir');
  fs.rmdirSync(target);
  const got = portRegistry(file, { now: () => now, lockWaitMs: 200 }).port('new');
  assert.equal(got, POOL_BASE + 1);
  assert.ok(!fs.existsSync(target), 'nothing made at the target');
});

test('port registry: several processes allocating at once (real lock): every key one port, no port twice, the same answer in each', async (t) => {
  const dir = tmpDir('w7864-ports-mp-', t);
  const file = path.join(dir, 'p.json');
  const script = path.join(dir, 'alloc.mjs');
  fs.writeFileSync(script, `import { portRegistry } from ${JSON.stringify(pathToFileURL(path.resolve('machine/compileCachePorts.ts')).href)};\nconst r = portRegistry(process.argv[2], { lockWaitMs: 10000 });\nconsole.log(JSON.stringify(process.argv.slice(3).map((k) => [k, r.port(k)])));\n`);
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
  // a long wait (10 s, not the 3 s default, and under lockStaleMs' 15 s): a machine loaded by CI times a lock out, the registry's designed answer, which is
  // not what this test asks. A key given no port comes back null (JSON has no undefined): w8216 found the old `!s.has(undefined)` let two such keys pass
  // here and fail below as "one port twice", which they were not
  const missed = [...byKey].filter(([, s]) => s.size !== 1 || ![...s].every((p) => Number.isInteger(p)));
  assert.deepEqual(missed.map(([k, s]) => [k, [...s]]), [], 'one port per key in every process, never none');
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
    const o = lines({ platform, holder: HOLDER, env: { ...ENV, url: 'http://h:1' } }).out;
    assert.ok(o.includes('export CARGO_PROFILE_DEV_DEBUG=line-tables-only'), `${platform}\n${o.join('\n')}`);
    // w8433: on Linux the cargo home's remap follows CI's linker flag in the same variable, as ffu's step appends it
    const flags = `-C link-arg=-Wl,--compress-debug-sections=zlib${platform === 'linux' ? ' --remap-path-prefix=/w/cache/cargo=/cargo' : ''}`;
    assert.ok(o.some((l) => l === `export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS='${flags}'`), `${platform}\n${o.join('\n')}`);
    assert.equal(lines({ platform, env: { ...ENV, sccache: '/s', dir: '' } }).out[0], unsetFor(platform), `${platform}: configured, not set up: unset names both`);
  }
});

test('take: the cargoEnv names are exported after the cache lines, only with the cache on, and the server is not given them; none set up: they are unset', () => {
  const { out, started } = lines({ env: { ...ENV, cargoEnv: { CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_DEV_LTO: 'off' } } });
  // w8324: on Windows the cargo home remap follows the cargoEnv names
  assert.deepEqual(out.slice(-3), ['export CARGO_PROFILE_DEV_DEBUG=0', 'export CARGO_PROFILE_DEV_LTO=off', `export ${CARGO_HOME_REMAP_VAR}='--remap-path-prefix=/w/cache/cargo=/cargo'`]);
  assert.ok(!Object.keys(started[0]!.env).some((k) => k.startsWith('CARGO_')), 'the server\'s environment is the cache\'s, the build\'s CARGO_* are the client\'s');
  assert.deepEqual(lines({ env: { ...ENV, cargoEnv: {} } }).out.filter((l) => l.startsWith('export CARGO_')), [`export ${CARGO_HOME_REMAP_VAR}='--remap-path-prefix=/w/cache/cargo=/cargo'`], 'an empty cargoEnv exports none of its own, the remap alone');
  // no cache set up, on any path: the unset line names RUSTC_WRAPPER, every SCCACHE_* name and the cargoEnv names (a configured one and CI's)
  const custom = { sccache: '/s', cargoEnv: { CARGO_PROFILE_DEV_LTO: 'off' } };
  for (const o of [lines({ env: custom }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv }, slot: 'main' }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv }, sccacheOk: () => false }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv }, dirOk: () => false }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv, ports: {} } }), lines({ env: { ...ENV, cargoEnv: custom.cargoEnv }, start: () => false })]) {
    assert.equal(o.out.length, 1);
    const names = o.out[0]!.replace(/^unset /, '').split(' ');
    for (const n of ['RUSTC_WRAPPER', ...SLOT_SCCACHE_NAMES, ...COMPILE_CACHE_CI_CLIPPY_NAMES, 'CARGO_PROFILE_DEV_LTO', CARGO_HOME_REMAP_VAR, ...Object.keys(COMPILE_CACHE_CI_CARGO_ENV)]) assert.ok(names.includes(n), `${n} in ${o.out[0]}`);
  }
  // everything a take that sets the cache up exports is in what an unset one clears
  const web = lines({ env: { ...ENV, url: 'http://h:1', cargoEnv: custom.cargoEnv } }).out;
  const cleared = new Set<string>(['RUSTC_WRAPPER', ...SLOT_SCCACHE_NAMES, ...COMPILE_CACHE_CI_CLIPPY_NAMES, 'CARGO_PROFILE_DEV_LTO', CARGO_HOME_REMAP_VAR]);
  for (const l of web.filter((l) => l !== CLIPPY_GUARD_LINE)) assert.ok(cleared.has(/^export (\w+)=/.exec(l)![1]!), l);
});

test('w8431: a slot builds the ffu_* crates through clippy-driver with exactly CI\'s CLIPPY_ARGS (sccache 0.20.1 hashes clippy-driver\'s env-deps, CLIPPY_ARGS among them), only with the cache on, and unset by the shell where clippy-driver does not run', () => {
  // the values ffu's ci.yml has in the gate, check, check-oracle and test jobs
  assert.deepEqual(COMPILE_CACHE_CI_CLIPPY_ENV, { RUSTC: 'rustc', RUSTC_WORKSPACE_WRAPPER: 'clippy-driver', CLIPPY_ARGS: '-D__CLIPPY_HACKERY__warnings__CLIPPY_HACKERY__' });
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const o = lines({ platform, holder: HOLDER, tmp: tmpDir('w8431-'), sock: SOCK }).out;
    for (const l of ['export RUSTC=rustc', 'export RUSTC_WORKSPACE_WRAPPER=clippy-driver', 'export CLIPPY_ARGS=-D__CLIPPY_HACKERY__warnings__CLIPPY_HACKERY__']) assert.ok(o.includes(l), `${platform}: ${l}\n${o.join('\n')}`);
    assert.ok(o.indexOf('export RUSTC=rustc') > o.findIndex((l) => l.startsWith('export RUSTC_WRAPPER=')), 'after the wrapper');
  }
  // the guard follows the exports, before the cargoEnv ones: in the worker's shell (after the pinned Rust lines) it unsets the three
  // names where clippy-driver does not run, so that every workspace compile does not fail
  const o = lines().out;
  assert.equal(o.indexOf(CLIPPY_GUARD_LINE), o.indexOf('export CLIPPY_ARGS=-D__CLIPPY_HACKERY__warnings__CLIPPY_HACKERY__') + 1);
  assert.match(CLIPPY_GUARD_LINE, /^clippy-driver -V >\/dev\/null 2>&1 \|\| \{ unset RUSTC RUSTC_WORKSPACE_WRAPPER CLIPPY_ARGS; echo .* >&2; \}$/);
  if (process.platform !== 'win32') {
    const bin = tmpDir('w8431-bin-');
    const runGuard = (ok?: boolean) => {
      if (ok !== undefined) {
        fs.writeFileSync(path.join(bin, 'clippy-driver'), `#!/bin/sh\nexit ${ok ? 0 : 1}\n`);
        fs.chmodSync(path.join(bin, 'clippy-driver'), 0o755);
      }
      const r = spawnSync('/bin/sh', ['-c', `export RUSTC=rustc RUSTC_WORKSPACE_WRAPPER=clippy-driver CLIPPY_ARGS=x\n${CLIPPY_GUARD_LINE}\necho "[$RUSTC_WORKSPACE_WRAPPER]"`], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
      return { out: r.stdout.trim(), err: r.stderr };
    };
    const none = runGuard();
    assert.equal(none.out, '[]', 'none on PATH: unset');
    assert.match(none.err, /no working clippy-driver/);
    assert.equal(runGuard(false).out, '[]', 'one that does not run (a rustup proxy without clippy, say): unset');
    assert.deepEqual(runGuard(true), { out: '[clippy-driver]', err: '' }, 'one that runs: kept, nothing said');
  }
});

test('the cargo home remap (w8324, w8433): every OS exports --remap-path-prefix for the slot\'s cargo home as /cargo in the host target\'s RUSTFLAGS, after what cargoEnv has there; with no cache it is unset; the Windows name is not a cargoEnv one', () => {
  assert.equal(CARGO_HOME_REMAP_VAR, 'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS');
  assert.equal(cargoHomeRemapVar('win32', 'x64'), CARGO_HOME_REMAP_VAR);
  assert.equal(cargoHomeRemapVar('linux', 'x64'), 'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS');
  assert.equal(cargoHomeRemapVar('linux', 'arm64'), 'CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUSTFLAGS');
  assert.equal(cargoHomeRemapVar('darwin', 'arm64'), 'CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS');
  assert.equal(cargoHomeRemapVar('darwin', 'x64'), 'CARGO_TARGET_X86_64_APPLE_DARWIN_RUSTFLAGS');
  assert.equal(cargoHomeRemapVar('linux', 'ia32'), undefined, 'a CPU with no triple here: no remap');
  assert.equal(cargoHomeRemapVar('freebsd', 'x64'), undefined);
  const cargoHome = 'F:\\ffw\\cache\\slots\\agent1\\cargo';
  const want = `export ${CARGO_HOME_REMAP_VAR}='--remap-path-prefix=F:/ffw/cache/slots/agent1/cargo=/cargo'`;
  const win = lines({ platform: 'win32', cargoHome });
  assert.ok(win.out.includes(want), win.out.join('\n'));
  assert.equal(win.out.at(-1), want, 'after the cargoEnv names');
  assert.ok(win.out.includes("export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS='-C link-arg=-Wl,--compress-debug-sections=zlib'"), 'Windows: the Linux variable is CI\'s, untouched');
  // Linux: appended to CI's linker flag, never in its place; macOS (arm64): a variable of its own
  const home = '/home/u/ffw/cache/slots/agent6/cargo';
  const remap = `--remap-path-prefix=${home}=/cargo`;
  const linux = lines({ platform: 'linux', cargoHome: home, tmp: tmpDir('w8433-'), holder: HOLDER, sock: SOCK }).out;
  assert.ok(linux.includes(`export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS='-C link-arg=-Wl,--compress-debug-sections=zlib ${remap}'`), linux.join('\n'));
  assert.ok(!linux.some((l) => l.includes(CARGO_HOME_REMAP_VAR)), 'Linux: not the Windows variable');
  assert.equal(linux.filter((l) => l.includes('--remap-path-prefix')).length, 1, 'once');
  const linuxArm = lines({ platform: 'linux', arch: 'arm64', cargoHome: home, tmp: tmpDir('w8433-'), holder: HOLDER, sock: SOCK }).out;
  assert.ok(linuxArm.includes(`export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUSTFLAGS='${remap}'`), linuxArm.join('\n'));
  const mac = lines({ platform: 'darwin', arch: 'arm64', cargoHome: home, tmp: tmpDir('w8433-'), holder: HOLDER, sock: SOCK }).out;
  assert.equal(mac.at(-1), `export CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS='${remap}'`, mac.join('\n'));
  assert.ok(mac.includes("export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS='-C link-arg=-Wl,--compress-debug-sections=zlib'"), 'macOS: the Linux variable is CI\'s, untouched');
  // a daemon.json cargoEnv that sets the host target's flags keeps them, the remap after
  const own = lines({ platform: 'darwin', arch: 'arm64', cargoHome: home, tmp: tmpDir('w8433-'), holder: HOLDER, sock: SOCK, env: { ...ENV, cargoEnv: { CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS: '-C target-cpu=native' } } }).out;
  assert.ok(own.includes(`export CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS='-C target-cpu=native ${remap}'`), own.join('\n'));
  // no cache: the variable is unset with the rest, on every OS
  for (const [platform, v] of [['win32', CARGO_HOME_REMAP_VAR], ['linux', 'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS'], ['darwin', 'CARGO_TARGET_X86_64_APPLE_DARWIN_RUSTFLAGS']] as const) {
    for (const ch of [cargoHome, undefined]) {
      const off = lines({ platform, cargoHome: ch, env: { ...ENV, dir: '' } }).out;
      assert.equal(off.length, 1);
      assert.deepEqual(off, [unsetFor(platform)], `${platform} ${ch}`);
      assert.equal(off[0]!.split(' ').filter((n) => n === v).length, 1, `${platform}: ${v} once in ${off[0]}`);
    }
  }
  const none = lines({ platform: 'win32', cargoHome: undefined });
  assert.ok(none.out.length > 1, 'the cache is set up');
  assert.ok(!none.out.some((l) => l.includes('--remap-path-prefix')), 'no cargo home: no remap');
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    const spaced = lines({ platform, cargoHome: '/a b/cargo', tmp: tmpDir('w8433-'), holder: HOLDER, sock: SOCK }).out;
    assert.ok(spaced.length > 1 && !spaced.some((l) => l.includes('--remap-path-prefix')), `${platform}: a cargo home with whitespace is not remapped: cargo would split the flag`);
  }
  const r = compileCacheCargoEnv({ cargoEnv: { [CARGO_HOME_REMAP_VAR]: 'x' } });
  assert.deepEqual(r.env, {}, 'left out');
  assert.ok(r.problem && r.problem.includes(CARGO_HOME_REMAP_VAR), String(r.problem));
});

test('CARGO_* parity with CI: what a slot exports that sccache hashes is exactly CARGO_HOME, CARGO_INCREMENTAL and COMPILE_CACHE_CI_CARGO_ENV; CARGO_HOME is a base dir; CARGO_TERM_COLOR is not exported; none of it with no cache', () => {
  const cargoHome = '/w/cache/cargo';
  const cacheOn = lines({ cargoHome, env: { ...ENV, url: 'http://h:1' } }).out;
  const all = envLines('/w', 'slot3', cargoHome, [], cacheOn).split('\n');
  const names = all.flatMap((l) => /^export (CARGO_\w+)=/.exec(l)?.[1] ?? []);
  assert.deepEqual(names.filter((n) => !cargoVarUnhashed(n)).sort(), ['CARGO_HOME', 'CARGO_INCREMENTAL', CARGO_HOME_REMAP_VAR, ...Object.keys(COMPILE_CACHE_CI_CARGO_ENV)].sort(), 'the remap (w8324) is hashed too: on Windows CI sets it to the same value');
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

const slotsOf = (...ids: string[]) => ids.map((id, i) => ({ id, at: { port: 4701 + i }, checkout: `/w/${id}/ffu`, tmp: `/w/${id}/sccache-tmp` }));

function tripper(o: { restartOk?: boolean } = {}) {
  const log: string[] = [];
  const calls: string[] = [];
  const st = { now: 1_000_000, url: 'http://c:1' as string | undefined, remote: new Set(['slot1', 'slot2']), healthy: false, restartOk: o.restartOk ?? true, gate: undefined as Promise<void> | undefined };
  const b = new CacheBreaker({
    url: () => st.url,
    slots: () => slotsOf('slot1', 'slot2', 'slot3'),
    // slot3 has no server of its own; slot1 and slot2 have one, with the remote level while they are in st.remote
    inspect: async (s) => (s.id === 'slot3' ? undefined : { remote: st.remote.has(s.id) }),
    health: async (u) => {
      calls.push(`health ${u}`);
      await st.gate;
      return st.healthy;
    },
    dropRemote: async (s) => {
      calls.push(`drop ${s.id}`);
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

test('breaker: the cache server\'s health is asked every look while a slot server has the remote level; one failure trips nothing, the second takes the remote level from each such slot, with one log line', async () => {
  assert.deepEqual([BREAKER_EVERY_MS, BREAKER_FAILS, BREAKER_CONNECT_MS, BREAKER_TOTAL_MS], [5000, 2, 1000, 2000]);
  const { b, st, log, calls, tick } = tripper();
  await tick();
  assert.deepEqual(calls, ['health http://c:1']);
  assert.equal(b.failures, 1);
  assert.deepEqual(log, []);
  await tick();
  assert.deepEqual(calls.slice(1), ['health http://c:1', 'drop slot1', 'drop slot2'], 'never slot3 (no server)');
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

test('breaker: a health answer resets the count; a server that has the remote level again (a client started it from a shell) is tripped at once while the cache server is still down', async () => {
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
  st.remote.add('slot2'); // a client's `sccache --start-server` that read a conf file with the remote level
  await tick();
  assert.deepEqual(calls, ['health http://c:1', 'drop slot2'], 'the count is kept, so no wait for two more');
  assert.equal(log.length, 2);
  assert.match(log[1]!, /: slot2 on the local level alone/);
});

test('breaker: no address, nothing to ask; failures from a long time back are not two in a row; a drop that fails is said once per slot until the cache server answers', async () => {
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
  assert.equal(f.log.filter((l) => /slot1: could not stop its server to take the remote level from it/.test(l)).length, 1, 'said once');
  assert.equal(f.log.filter((l) => /slot2: could not stop/.test(l)).length, 1);
  assert.equal(f.log.filter((l) => /did not answer/.test(l)).length, 0, 'no trip line when none was dropped');
  assert.equal(f.calls.filter((c) => c.startsWith('drop slot1')).length, 2, 'but it is tried again at each look');
  f.st.healthy = true;
  await f.tick();
  f.st.healthy = false;
  await f.tick();
  await f.tick();
  assert.equal(f.log.filter((l) => /slot1: could not stop/.test(l)).length, 2, 'said again after the cache server answered');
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
  const bad = new CacheBreaker({ url: () => 'http://c:1', slots: () => { throw new Error('boom'); }, inspect: async () => undefined, health: async () => true, dropRemote: async () => true, log: (l) => void log.push(l) });
  await bad.tick();
  await bad.tick();
  assert.deepEqual(log, ['compile cache breaker: boom (w7864)']);
});

test('healthAnswers: a 2xx answers; a 503, a closed port and a port that accepts and never answers do not, the last within the total asked', async (t) => {
  assert.equal(await healthAnswers(`http://127.0.0.1:${await answeringListener(t)}`), true);
  assert.equal(await healthAnswers((await cacheStandIn(t, 503, 404)).url), false, 'a server that is up and unwell');
  assert.equal(await healthAnswers((await cacheStandIn(t, 204, 404)).url + '/'), true, 'a trailing slash is not two');
  assert.equal(await healthAnswers(`http://127.0.0.1:${await takePort()}`), false);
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
  assert.equal(await listening(await takePort()), false);
  assert.equal(await listening(Number(new URL(mute).port)), true);
});

/** The environment of a stand-in server that has the remote level: a conf file with it in `dir`, and the slot's base dirs. */
const chainEnv = (dir: string) => {
  const conf = path.join(dir, SLOT_CONF_FILE);
  fs.writeFileSync(conf, remoteConf('http://c:1'));
  return { SCCACHE_CONF: conf, SCCACHE_BASEDIRS: '/w/slot1/ffu:/w/cache/cargo' };
};

test('realBreakerDeps (stand-in program): a server is the slot\'s with the remote level when it is ReadWrite (w8290) or ReadOnly, holds the slot\'s checkout among its base dirs and says Multi-level; nothing listening, another slot\'s, a runner\'s and another mode are not found, and no server is started', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-breaker-', t);
  const exe = fakeSccache(dir);
  const d = realBreakerDeps({ root: dir, fence: noFence, sccache: () => exe, dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} });
  const slot = (at: SlotServerAddr | number, id = 'slot1') => ({ id, at: typeof at === 'number' ? { port: at } : at, checkout: `/w/${id}/ffu`, tmp: path.join(dir, `tmp-${id}`) });
  const sccacheChain = chainEnv(dir);
  const remote = await fakeServer(t, exe, { SCCACHE_DIR: dir, ...sccacheChain });
  assert.deepEqual(await d.inspect(slot(remote)), { remote: true });
  const local = await fakeServer(t, exe, { SCCACHE_DIR: dir, SCCACHE_BASEDIRS: sccacheChain.SCCACHE_BASEDIRS });
  assert.deepEqual(await d.inspect(slot(local)), { remote: false });
  assert.equal(await d.inspect(slot(remote, 'slot2')), undefined, 'another slot\'s checkout: not this slot\'s server');
  const rw = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadWrite', ...sccacheChain });
  assert.deepEqual(await d.inspect(slot(rw)), { remote: true }, 'a slot server writes the disk level since w8290');
  const runner = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'ReadWrite', ...sccacheChain, SCCACHE_BASEDIRS: '/w/actions-runner/_work/ffu/ffu' });
  assert.equal(await d.inspect(slot(runner)), undefined, 'a runner\'s server on the port (its own checkout) is not left to the breaker');
  const odd = await fakeServer(t, exe, { SCCACHE_DIR: dir, FAKE_CACHE_MODE: 'Other', ...sccacheChain });
  assert.equal(await d.inspect(slot(odd)), undefined, 'another mode');
  const free = await takePort();
  assert.equal(await d.inspect(slot(free)), undefined);
  assert.equal(await listening(free), false, 'asking started nothing');
  const sock = (await liveAddr(path.join(dir, 'sock'))).at;
  fakeServerAt(t, exe, sock, { SCCACHE_DIR: dir, ...sccacheChain });
  assert.deepEqual(await d.inspect(slot(sock)), { remote: true }, 'a slot at its holder\'s socket (a port on Windows) is looked at the same way');
  assert.equal(await listening(sock), true);
  assert.equal(await realBreakerDeps({ root: dir, fence: noFence, sccache: () => undefined, dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} }).inspect(slot(remote)), undefined, 'no sccache placed');
  assert.equal(d.url(), 'http://c:1');
  assert.equal(realBreakerDeps({ root: dir, fence: noFence, sccache: () => exe, dir: () => undefined, url: () => 'http://c:1', slots: () => [], log: () => {} }).url(), undefined, 'the cache off: nothing to watch');
});

test('realBreakerDeps (stand-in program): dropRemote rewrites the slot\'s conf file local-only, stops the server and leaves the marker, and starts nothing: the daemon never runs --start-server (it is not inside the fence a build is)', { ...posixOnly }, async (t) => {
  const dir = tmpDir('w7864-breaker-', t);
  const log = path.join(dir, 'argv.log');
  const exe = fakeSccache(dir, { argvLog: log });
  const tmp = path.join(dir, 'slot1', 'sccache-tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const d = realBreakerDeps({ root: dir, fence: noFence, sccache: () => exe, dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} });
  const env = { ...chainEnv(tmp), SCCACHE_DIR: dir };
  const port = await fakeServer(t, exe, env);
  const slot = { id: 'slot1', at: { port }, checkout: '/w/slot1/ffu', tmp };
  fs.writeFileSync(log, '');
  assert.deepEqual(await d.inspect(slot), { remote: true });
  assert.equal(await d.dropRemote(slot), true);
  assert.equal(await listening(port), false, 'the server is stopped, and nothing took its place');
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF);
  assert.ok(fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)), 'the marker the next take reads');
  assert.deepEqual(fs.readdirSync(tmp).sort(), [REMOTE_TRIPPED_FILE, SLOT_CONF_FILE], 'no temp file left behind');
  // the whole breaker path (look, health, drop) ran only --show-stats and --stop-server
  const ran = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(ran.length >= 2);
  assert.ok(ran.every((l) => /^(--show-stats --stats-format=json|--stop-server)$/.test(l)), `ran: ${ran.join(' | ')}`);
  // the server the slot's own client starts next, from the file the breaker left, has the local level alone (what the take's check expects too)
  // (with the shell's environment take set up, READ_WRITE among it)
  const next = spawnSync(exe, ['--start-server'], { env: { ...process.env, ...env, SCCACHE_LOCAL_RW_MODE: 'READ_WRITE', SCCACHE_SERVER_PORT: String(port) }, timeout: 5000 });
  assert.equal(next.status, 0);
  stopAtEnd(t, exe, { port });
  assert.deepEqual(await d.inspect(slot), { remote: false }, 'local-only without the daemon having started it');
  assert.equal(slotServerOk(exe, slotEnv(dir, port, { SCCACHE_CONF: env.SCCACHE_CONF, SCCACHE_BASEDIRS: env.SCCACHE_BASEDIRS })), true);
  // no program placed: nothing is done; a program that cannot be run with nothing listening: the file is local-only and the marker left
  const dead = { id: 'slot2', at: { port: await reservePort() }, checkout: '/w/slot2/ffu', tmp: path.join(dir, 'slot2', 'sccache-tmp') };
  assert.equal(await realBreakerDeps({ root: dir, fence: noFence, sccache: () => undefined, dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} }).dropRemote(dead), false);
  assert.ok(!fs.existsSync(dead.tmp));
  const broken = realBreakerDeps({ root: dir, fence: noFence, sccache: () => path.join(dir, 'no-such-sccache'), dir: () => dir, url: () => 'http://c:1', slots: () => [], log: () => {} });
  assert.equal(await broken.dropRemote(dead), true);
  assert.ok(fs.existsSync(path.join(dead.tmp, REMOTE_TRIPPED_FILE)));
  // a server that does not go: false, the marker not left (the next look tries again)
  const stuck = await muteListener(t);
  assert.equal(await d.dropRemote({ id: 'slot3', at: { port: stuck }, checkout: '/w/slot3/ffu', tmp: path.join(dir, 'slot3', 'sccache-tmp') }), false);
  assert.ok(!fs.existsSync(path.join(dir, 'slot3', 'sccache-tmp', REMOTE_TRIPPED_FILE)));
});

test('the daemon never starts an sccache server: no module the daemon runs (the breaker, the runner files, the daemon) names --start-server or the take\'s start', () => {
  for (const f of ['compileCacheBreaker.ts', 'runnerCacheFile.ts', 'daemon.ts']) {
    const text = fs.readFileSync(new URL(`../machine/${f}`, import.meta.url), 'utf8');
    assert.ok(!/--start-server|startSccacheServer|SCCACHE_START_SERVER/.test(text), `${f} starts a server`);
  }
});

test('take brings the remote level back once the cache server answers again (the marker the breaker left), where does not touch the server; while it does not answer, the local-only server is kept and the marker stays', () => {
  const dir = tmpDir('w7864-rearm-');
  const tmp = path.join(dir, 'sccache-tmp');
  fs.mkdirSync(tmp);
  const marker = path.join(tmp, REMOTE_TRIPPED_FILE);
  const web = { ...ENV, url: 'http://192.168.1.5:8791' };
  const calls: string[] = [];
  const starts: Record<string, string>[] = [];
  const o = (extra: Partial<CompileCacheLinesInput>) => lines({ env: web, tmp, holder: 'A', stop: (_e, at) => void calls.push(`stop ${addrText(at)}`), check: () => (calls.push('check'), true), start: (_e, env) => (starts.push(env), true), ...extra });
  const reset = () => {
    calls.length = 0;
    starts.length = 0;
    fs.writeFileSync(path.join(tmp, 'server-holder'), 'A');
    fs.writeFileSync(marker, 'tripped');
    fs.writeFileSync(path.join(tmp, SLOT_CONF_FILE), LOCAL_ONLY_CONF); // as the breaker left it
  };
  reset();
  const r = o({ fresh: true });
  assert.deepEqual(calls, ['stop port 4703'], 'take: the local-only server is stopped without being asked whether it is the holder\'s');
  assert.equal(starts.length, 1);
  assert.ok(confRemote(starts[0]!), 'and started again with the remote level: the conf file has it when the server starts');
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), remoteConf(web.url));
  assert.ok(r.out.includes(CONF_LINE(tmp)));
  assert.ok(!fs.existsSync(marker), 'the marker is gone: it is not done again');
  // the next take finds no marker: the holder's working server is left
  calls.length = 0;
  o({ fresh: true });
  assert.deepEqual(calls, ['check'], 'take keeps its holder\'s working server');
  // where never stops or starts a server for the remote level (one may be mid-compile): while the marker stands it prints the local level alone, the level that server has
  reset();
  const w = o({ fresh: false });
  assert.deepEqual(calls, [], 'where stops nothing');
  assert.ok(starts.every((e) => !confRemote(e)), 'and starts nothing with the remote level');
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF, 'the breaker\'s file stands');
  assert.ok(!w.out.some((l) => /SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)), 'and prints no remote level');
  assert.ok(fs.existsSync(marker), 'the marker stays for the next take');
  // the cache server does not answer: local lines, the holder's local-only server kept (take: the check passes, nothing stopped or started), the marker stays
  reset();
  const down = o({ fresh: true, probe: () => false });
  assert.deepEqual(calls, ['check']);
  assert.equal(starts.length, 0);
  assert.ok(!down.out.some((l) => /SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF);
  assert.ok(fs.existsSync(marker));
  reset();
  o({ fresh: false, probe: () => false });
  assert.deepEqual(calls, [], 'where stops nothing');
  assert.ok(fs.existsSync(marker));
  // the cache server answers but the server will not start with the level: the local level alone, once, and the marker stays for the next look
  reset();
  const fails = o({ fresh: true, check: () => false, start: (_e, env) => (starts.push(env), !confRemote(env)) });
  assert.equal(starts.length, 2);
  assert.ok(!fails.out.some((l) => /SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF);
  assert.ok(fs.existsSync(marker));
  // no marker, no stop for where
  fs.rmSync(marker);
  calls.length = 0;
  o({ fresh: false });
  assert.deepEqual(calls, []);
});

test('runnerWorkFolder: .runner\'s workFolder resolved against the runner\'s folder, _work when it says none, nothing for a folder that is no runner', () => {
  const at = (files: Record<string, string>, platform: NodeJS.Platform, root: string) => runnerWorkFolder(root, platform, (f) => files[f]);
  assert.equal(at({ '/r/ffu-1/.runner': '{"workFolder":"_work"}' }, 'linux', '/r/ffu-1'), '/r/ffu-1/_work');
  assert.equal(at({ '/r/ffu-1/.runner': '{"agentName":"x"}' }, 'linux', '/r/ffu-1'), '/r/ffu-1/_work', 'none named: the default');
  assert.equal(at({ '/r/ffu-1/.runner': '{"workFolder":"w2"}' }, 'linux', '/r/ffu-1'), '/r/ffu-1/w2');
  assert.equal(at({ '/r/ffu-1/.runner': '{"workFolder":"/d/jobs"}' }, 'linux', '/r/ffu-1'), '/d/jobs', 'an absolute one stays');
  assert.equal(at({ '/r/ffu-1/.runner': '{"workFolder":"../shared"}' }, 'linux', '/r/ffu-1'), '/r/shared');
  assert.equal(at({ '/r/ffu-1/.runner': '\uFEFF{"workFolder":"_work"}' }, 'linux', '/r/ffu-1'), '/r/ffu-1/_work', 'the runner writes a BOM on Windows');
  assert.equal(at({ '/r/ffu-1/.runner': 'not json' }, 'linux', '/r/ffu-1'), '/r/ffu-1/_work', 'it still names a runner');
  assert.equal(at({ '/r/ffu-1/.runner': '{"workFolder":"a\\nb"}' }, 'linux', '/r/ffu-1'), '/r/ffu-1/_work', 'one line only');
  assert.equal(at({}, 'linux', '/r/ffu-1'), undefined);
  assert.equal(at({ 'V:\\ffw\\r1\\.runner': '{"workFolder":"_work"}' }, 'win32', 'V:\\ffw\\r1'), 'V:\\ffw\\r1\\_work');
  assert.equal(at({ 'V:\\ffw\\r1\\.runner': '{"workFolder":"W:\\\\jobs"}' }, 'win32', 'V:\\ffw\\r1'), 'W:\\jobs');
});

test('runnerCacheText: the six names, one KEY=value line each, nothing while there is no sccache placed', () => {
  assert.equal(runnerCacheText([]), undefined, 'not ready');
  assert.equal(runnerCacheText(COMPILE_CACHE_ENV.map((k) => [k, ''])), undefined, 'off');
  assert.equal(runnerCacheText([['FF_SCCACHE', '/s/sccache'], ['FF_COMPILE_CACHE_DIR', '/c'], ['FF_COMPILE_CACHE_GB', '10'], ['FF_COMPILE_CACHE_URL', '']]), 'FF_COMPILE_CACHE_DIR=/c\nFF_COMPILE_CACHE_GB=10\nFF_SCCACHE=/s/sccache\n', 'no url, no port: those lines are not there');
  assert.equal(
    runnerCacheText([['FF_SCCACHE_PORT', '4301'], ['FF_COMPILE_CACHE_URL', 'http://h:1'], ['FF_SCCACHE', 'D:\\ffw\\tools\\sccache.exe'], ['FF_COMPILE_CACHE_DIR', 'D:\\ffw\\cache\\sccache'], ['FF_COMPILE_CACHE_GB', '7']]),
    'FF_COMPILE_CACHE_URL=http://h:1\nFF_COMPILE_CACHE_DIR=D:\\ffw\\cache\\sccache\nFF_COMPILE_CACHE_GB=7\nFF_SCCACHE=D:\\ffw\\tools\\sccache.exe\nFF_SCCACHE_PORT=4301\n',
    'the fixed order, whatever the pairs\' order; a Windows path as it is',
  );
  assert.deepEqual(RUNNER_CACHE_NAMES, ['FF_COMPILE_CACHE_URL', 'FF_COMPILE_CACHE_DIR', 'FF_COMPILE_CACHE_GB', 'FF_SCCACHE', 'FF_SCCACHE_PORT', 'FF_COMPILE_CACHE_FENCE']);
  assert.ok(RUNNER_CACHE_NAMES.every((k) => (COMPILE_CACHE_ENV as readonly string[]).includes(k) || k === 'FF_SCCACHE_PORT' || k === 'FF_COMPILE_CACHE_FENCE'));
  assert.equal(runnerCacheText([['FF_SCCACHE', '/s'], ['FF_COMPILE_CACHE_FENCE', '/app/machine/ff-landlock.py']]), 'FF_SCCACHE=/s\nFF_COMPILE_CACHE_FENCE=/app/machine/ff-landlock.py\n', 'w8297: the fence is written last');
  assert.equal(runnerCacheText([['FF_SCCACHE', '/s'], ['FF_COMPILE_CACHE_DIR', '/a\nFF_SCCACHE=/evil']]), 'FF_SCCACHE=/s\n', 'a value with a line break is left out, never a second line');
  assert.equal(RUNNER_CACHE_FILE, '.ff-compile-cache.env');
});

/** A machine of runners in a temp folder: the daemon's RunnerCacheFiles over real files, pairs and runner list the test sets. */
function runnerFiles(t: { after: (f: () => void) => void }, o: { runners?: string[]; workFolder?: (n: string) => string | undefined } = {}) {
  const base = tmpDir('w7864-runnerfiles-', t);
  const names = o.runners ?? ['r1', 'r2'];
  for (const n of names) {
    fs.mkdirSync(path.join(base, n), { recursive: true });
    const wf = o.workFolder ? o.workFolder(n) : '_work';
    fs.writeFileSync(path.join(base, n, '.runner'), JSON.stringify(wf === undefined ? {} : { workFolder: wf }));
  }
  const st = { pairs: [['FF_SCCACHE', '/s/sccache'], ['FF_COMPILE_CACHE_DIR', '/c'], ['FF_COMPILE_CACHE_GB', '10'], ['FF_COMPILE_CACHE_URL', 'http://h:1']] as [string, string][], port: {} as Record<string, string>, runners: names, writes: 0, removes: 0 };
  const logs: string[] = [];
  const files = new RunnerCacheFiles({
    platform: process.platform,
    root: base,
    runners: () => st.runners.map((n) => ({ root: path.join(base, n) })),
    env: (root) => [...st.pairs, ...(st.port[path.basename(root)] ? ([['FF_SCCACHE_PORT', st.port[path.basename(root)]!]] as [string, string][]) : [])],
    write: (file, text) => (st.writes++, writeAtomic(file, text)),
    remove: (file) => (st.removes++, fs.rmSync(file, { force: true })),
    log: (l) => void logs.push(l),
  });
  const file = (n: string, wf = '_work') => path.join(base, n, wf, RUNNER_CACHE_FILE);
  return { base, st, logs, files, file };
}

test('RunnerCacheFiles: each runner gets <work folder>/.ff-compile-cache.env, written when its content changes and not otherwise, a late port appearing later, nothing restarted', async (t) => {
  const w = runnerFiles(t);
  await w.files.tick();
  const text = 'FF_COMPILE_CACHE_URL=http://h:1\nFF_COMPILE_CACHE_DIR=/c\nFF_COMPILE_CACHE_GB=10\nFF_SCCACHE=/s/sccache\n';
  assert.equal(fs.readFileSync(w.file('r1'), 'utf8'), text);
  assert.equal(fs.readFileSync(w.file('r2'), 'utf8'), text);
  assert.equal(w.st.writes, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(w.file('r1'))), [RUNNER_CACHE_FILE], 'written through a temp file in the same folder and a rename: none is left');
  const m = fs.statSync(w.file('r1')).mtimeMs;
  fs.utimesSync(w.file('r1'), new Date(1_000_000), new Date(1_000_000));
  await w.files.tick();
  await w.files.tick();
  assert.equal(w.st.writes, 2, 'nothing changed: nothing written');
  assert.equal(fs.statSync(w.file('r1')).mtimeMs, 1_000_000);
  void m;
  // the port arrives late (the registry's lock was held): the next look adds it, for that runner only
  w.st.port.r2 = '4302';
  await w.files.tick();
  assert.equal(w.st.writes, 3);
  assert.equal(fs.readFileSync(w.file('r2'), 'utf8'), `${text}FF_SCCACHE_PORT=4302\n`);
  assert.equal(fs.readFileSync(w.file('r1'), 'utf8'), text);
  // a changed setting reaches both
  w.st.pairs = w.st.pairs.map(([k, v]) => (k === 'FF_COMPILE_CACHE_GB' ? [k, '20'] : [k, v]));
  await w.files.tick();
  assert.match(fs.readFileSync(w.file('r1'), 'utf8'), /FF_COMPILE_CACHE_GB=20/);
  assert.match(fs.readFileSync(w.file('r2'), 'utf8'), /FF_COMPILE_CACHE_GB=20\nFF_SCCACHE=\/s\/sccache\nFF_SCCACHE_PORT=4302/);
  assert.equal(w.logs.filter((l) => /wrote/.test(l)).length, 5, 'one line per write');
});

test('RunnerCacheFiles: the file is deleted when the cache is off or the sccache is not placed, and a runner with no file stays quiet', async (t) => {
  const w = runnerFiles(t, { runners: ['r1'] });
  await w.files.tick();
  assert.ok(fs.existsSync(w.file('r1')));
  w.st.pairs = COMPILE_CACHE_ENV.map((k) => [k, ''] as [string, string]); // off: the pairs clear the names
  await w.files.tick();
  assert.ok(!fs.existsSync(w.file('r1')));
  assert.equal(w.st.removes, 1);
  await w.files.tick();
  assert.equal(w.st.removes, 1, 'nothing to remove the second time');
  w.st.pairs = [['FF_SCCACHE', '/s'], ['FF_COMPILE_CACHE_DIR', '/c']];
  await w.files.tick();
  assert.ok(fs.existsSync(w.file('r1')));
  w.st.pairs = []; // the sccache is not placed (yet, or any more)
  await w.files.tick();
  assert.ok(!fs.existsSync(w.file('r1')), 'a file that said the cache is there would send a job to a program that is not');
});

test('RunnerCacheFiles: the work folder is the runner\'s own (.runner), a folder that is no runner gets nothing, a runner still listed keeps its file, and a failure is said once and never throws or stops the others', async (t) => {
  const w = runnerFiles(t, { runners: ['r1', 'r2', 'r3'], workFolder: (n) => (n === 'r2' ? 'jobs' : n === 'r3' ? undefined : '_work') });
  fs.rmSync(path.join(w.base, 'r3', '.runner')); // r3: not a configured runner
  fs.writeFileSync(path.join(w.base, 'r1', '_work'), 'a file where the folder goes'); // r1: the folder cannot be made
  await w.files.tick();
  await w.files.tick();
  assert.ok(fs.existsSync(w.file('r2', 'jobs')), 'workFolder jobs');
  assert.ok(!fs.existsSync(path.join(w.base, 'r2', '_work')));
  assert.ok(!fs.existsSync(path.join(w.base, 'r3', '_work')));
  assert.equal(w.logs.filter((l) => /could not update/.test(l)).length, 1, 'r1 failed twice and was said once');
  w.st.runners = ['r2'];
  await w.files.tick();
  assert.ok(fs.existsSync(w.file('r2', 'jobs')));
  // a runner list that cannot be had: said once, never thrown
  const bad = new RunnerCacheFiles({ platform: process.platform, root: w.base, runners: () => { throw new Error('boom'); }, env: () => [], log: (l) => void w.logs.push(l) });
  await bad.tick();
  await bad.tick();
  assert.equal(w.logs.filter((l) => /could not list the runners: boom/.test(l)).length, 1);
});

/** Runners as folders of a temp machine: the worker root, and a second folder outside it. */
function rootedRunners(t: { after: (f: () => void) => void }) {
  const machine = tmpDir('w7864-rooted-', t);
  const root = path.join(machine, 'worker');
  const outside = path.join(machine, 'other');
  const mk = (dir: string, workFolder?: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.runner'), JSON.stringify(workFolder === undefined ? {} : { workFolder }));
    return dir;
  };
  const logs: string[] = [];
  let list: string[] = [];
  let serves: ((r: string) => boolean) | undefined;
  const files = new RunnerCacheFiles({
    platform: process.platform,
    root,
    serves: (r) => (serves ? serves(r) : true),
    runners: () => list.map((r) => ({ root: r })),
    env: () => [['FF_SCCACHE', '/s/sccache'], ['FF_COMPILE_CACHE_DIR', '/c']],
    log: (l) => void logs.push(l),
  });
  return { machine, root, outside, mk, logs, files, set: (l: string[]) => (list = l), setServes: (f: (r: string) => boolean) => (serves = f) };
}

test('RunnerCacheFiles (w7864 review 11): a runner outside the worker root gets no file, and a stale one is left alone; said once', async (t) => {
  const w = rootedRunners(t);
  const out = w.mk(path.join(w.outside, 'actions-runner'));
  const inside = w.mk(path.join(w.root, 'ffu-runners', 'r1'));
  fs.mkdirSync(path.join(out, '_work'), { recursive: true });
  fs.writeFileSync(path.join(out, '_work', RUNNER_CACHE_FILE), 'FF_SCCACHE=/old\n'); // a stale file there: not ours to remove
  w.set([out, inside]);
  await w.files.tick();
  await w.files.tick();
  assert.equal(fs.readFileSync(path.join(out, '_work', RUNNER_CACHE_FILE), 'utf8'), 'FF_SCCACHE=/old\n', 'not rewritten, not removed');
  assert.ok(fs.existsSync(path.join(inside, '_work', RUNNER_CACHE_FILE)), 'the runner inside the root has its file');
  assert.equal(w.logs.filter((l) => l.includes(out) && /outside the worker root/.test(l)).length, 1, 'said once per runner');
});

test('RunnerCacheFiles (w7864 review 11): a runner inside the root whose workFolder is outside it (absolute, or ..) gets no file; stale ones stay', async (t) => {
  const w = rootedRunners(t);
  const elsewhere = path.join(w.outside, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, RUNNER_CACHE_FILE), 'FF_SCCACHE=/old\n');
  const abs = w.mk(path.join(w.root, 'ffu-runners', 'abs'), elsewhere);
  const up = w.mk(path.join(w.root, 'ffu-runners', 'up'), path.join('..', '..', '..', 'other', 'up-work'));
  const ok = w.mk(path.join(w.root, 'ffu-runners', 'ok'), path.join('sub', '..', 'jobs'));
  w.set([abs, up, ok]);
  await w.files.tick();
  await w.files.tick();
  assert.equal(fs.readFileSync(path.join(elsewhere, RUNNER_CACHE_FILE), 'utf8'), 'FF_SCCACHE=/old\n');
  assert.ok(!fs.existsSync(path.join(w.outside, 'up-work')), '.. out of the root: nothing made');
  assert.ok(fs.existsSync(path.join(ok, 'jobs', RUNNER_CACHE_FILE)), 'a .. that stays inside is fine');
  assert.equal(w.logs.filter((l) => /work folder .* is outside the worker root/.test(l)).length, 2, 'once each');
});

test('RunnerCacheFiles (w7864 review 11): only a runner that serves ffu is given a file', async (t) => {
  const w = rootedRunners(t);
  const ffu = w.mk(path.join(w.root, 'ffu-runners', 'a'));
  const other = w.mk(path.join(w.root, 'ffu-runners', 'b'));
  w.setServes((r) => r === ffu);
  w.set([ffu, other]);
  await w.files.tick();
  assert.ok(fs.existsSync(path.join(ffu, '_work', RUNNER_CACHE_FILE)));
  assert.ok(!fs.existsSync(path.join(other, '_work')));
  assert.equal(w.logs.filter((l) => l.includes(other) && /does not serve ffu/.test(l)).length, 1);
});

test('RunnerCacheFiles (w8107): a runner that leaves the list, or stops serving ffu, has its file removed; once, said once', async (t) => {
  const w = rootedRunners(t);
  const a = w.mk(path.join(w.root, 'ffu-runners', 'a'));
  const b = w.mk(path.join(w.root, 'ffu-runners', 'b'));
  const c = w.mk(path.join(w.root, 'ffu-runners', 'c'));
  const file = (r: string) => path.join(r, '_work', RUNNER_CACHE_FILE);
  let ffu = new Set([a, b, c]);
  w.setServes((r) => ffu.has(r));
  w.set([a, b, c]);
  await w.files.tick();
  assert.ok([a, b, c].every((r) => fs.existsSync(file(r))));
  // a leaves the runner list
  w.set([b, c]);
  await w.files.tick();
  assert.ok(!fs.existsSync(file(a)), 'the runner left the list: its file is gone');
  assert.ok(fs.existsSync(file(b)) && fs.existsSync(file(c)), 'the others keep theirs');
  // b stays listed and stops serving ffu
  ffu = new Set([c]);
  await w.files.tick();
  assert.ok(!fs.existsSync(file(b)), 'the runner no longer serves ffu: its file is gone');
  assert.ok(fs.existsSync(file(c)));
  await w.files.tick();
  await w.files.tick();
  const removed = w.logs.filter((l) => /removed .* is no longer a runner of this daemon that serves ffu there \(w8107\)/.test(l));
  assert.equal(removed.length, 2, 'one line per removal, none on later looks');
  assert.ok(removed[0]!.includes(file(a)) && removed[1]!.includes(file(b)));
  // a file planted again where a was is not this daemon's any more: forgotten, left alone
  fs.writeFileSync(file(a), 'FF_SCCACHE=/planted\n');
  await w.files.tick();
  assert.equal(fs.readFileSync(file(a), 'utf8'), 'FF_SCCACHE=/planted\n');
  // b serves ffu again: it gets its file again
  ffu = new Set([b, c]);
  await w.files.tick();
  assert.ok(fs.existsSync(file(b)));
});

test('RunnerCacheFiles (w8107): a runner whose work folder moves, or that is no configured runner any more, has its old file removed', async (t) => {
  const w = rootedRunners(t);
  const a = w.mk(path.join(w.root, 'ffu-runners', 'a'));
  const b = w.mk(path.join(w.root, 'ffu-runners', 'b'));
  w.set([a, b]);
  await w.files.tick();
  assert.ok(fs.existsSync(path.join(a, '_work', RUNNER_CACHE_FILE)) && fs.existsSync(path.join(b, '_work', RUNNER_CACHE_FILE)));
  fs.writeFileSync(path.join(a, '.runner'), JSON.stringify({ workFolder: 'jobs' }));
  fs.rmSync(path.join(b, '.runner'));
  await w.files.tick();
  assert.ok(!fs.existsSync(path.join(a, '_work', RUNNER_CACHE_FILE)), 'the old work folder\'s file is removed');
  assert.ok(fs.existsSync(path.join(a, 'jobs', RUNNER_CACHE_FILE)), 'the new one is written');
  assert.ok(!fs.existsSync(path.join(b, '_work', RUNNER_CACHE_FILE)), 'no .runner: no runner, no file');
});

test('RunnerCacheFiles (w8107): nothing is removed when the runner list cannot be had, and a removal that fails is said once and tried again', async (t) => {
  const base = tmpDir('w8107-stale-', t);
  const r = path.join(base, 'ffu-runners', 'a');
  fs.mkdirSync(r, { recursive: true });
  fs.writeFileSync(path.join(r, '.runner'), '{}');
  const file = path.join(r, '_work', RUNNER_CACHE_FILE);
  const logs: string[] = [];
  let list: () => { root: string }[] = () => [{ root: r }];
  let fail = false;
  const files = new RunnerCacheFiles({
    platform: process.platform,
    root: base,
    runners: () => list(),
    env: () => [['FF_SCCACHE', '/s/sccache']],
    remove: (f) => {
      if (fail) throw new Error('busy');
      fs.rmSync(f, { force: true });
    },
    log: (l) => void logs.push(l),
  });
  await files.tick();
  assert.ok(fs.existsSync(file));
  list = () => {
    throw new Error('boom');
  };
  await files.tick();
  assert.ok(fs.existsSync(file), 'a list that failed is no runner leaving');
  list = () => [];
  fail = true;
  await files.tick();
  await files.tick();
  assert.ok(fs.existsSync(file));
  assert.equal(logs.filter((l) => /could not remove the stale .*: busy \(w8107\)/.test(l)).length, 1, 'said once');
  fail = false;
  await files.tick();
  assert.ok(!fs.existsSync(file), 'tried again at the next look');
});

test('RunnerCacheFiles (w8107): a look that fails for a runner (its pairs, or the rewrite) is tried again, never taken for a stale file', async (t) => {
  const base = tmpDir('w8107-rewrite-', t);
  const r = path.join(base, 'ffu-runners', 'a');
  fs.mkdirSync(r, { recursive: true });
  fs.writeFileSync(path.join(r, '.runner'), '{}');
  const file = path.join(r, '_work', RUNNER_CACHE_FILE);
  let gb = '10';
  let fail = false;
  let pairsFail = false;
  let removes = 0;
  const logs: string[] = [];
  const files = new RunnerCacheFiles({
    platform: process.platform,
    root: base,
    runners: () => [{ root: r }],
    env: () => {
      if (pairsFail) throw new Error('registry busy');
      return [['FF_SCCACHE', '/s/sccache'], ['FF_COMPILE_CACHE_GB', gb]];
    },
    write: (f, text) => {
      if (fail) throw new Error('locked');
      writeAtomic(f, text);
    },
    remove: (f) => (removes++, fs.rmSync(f, { force: true })),
    log: (l) => void logs.push(l),
  });
  await files.tick();
  assert.ok(fs.existsSync(file));
  gb = '20';
  fail = true;
  await files.tick();
  await files.tick();
  assert.equal(removes, 0, 'the runner still wants its file: a failed rewrite removes nothing');
  assert.ok(fs.existsSync(file));
  assert.ok(!logs.some((l) => /removed|stale/.test(l)), 'no stale line');
  // the pairs cannot be had this look (the port registry threw): the runner is still listed, its file stays
  fail = false;
  pairsFail = true;
  await files.tick();
  assert.equal(removes, 0, 'a runner whose look threw is not taken for stale');
  assert.ok(fs.existsSync(file));
  pairsFail = false;
  await files.tick();
  assert.match(fs.readFileSync(file, 'utf8'), /FF_COMPILE_CACHE_GB=20/);
});

test('RunnerCacheFiles (w8107): on win32 a runner folder spelled with another case is the same runner, its file not taken for stale', async () => {
  // an in-memory win32 machine: the runner list spells the folder as the listener's command line does, then as readdir does
  const disk = new Map<string, string>();
  const k = (f: string) => f.toLowerCase();
  disk.set(k('C:\\ffw\\ffu-runners\\a\\.runner'), '{}');
  let spelled = 'C:\\ffw\\ffu-runners\\a';
  let listed = true;
  let removes = 0;
  const logs: string[] = [];
  const files = new RunnerCacheFiles({
    platform: 'win32',
    root: 'C:\\ffw',
    runners: () => (listed ? [{ root: spelled }] : []),
    env: () => [['FF_SCCACHE', 'C:\\ffw\\tools\\sccache-0.20.1\\sccache.exe']],
    read: (f) => disk.get(k(f)),
    write: (f, text) => void disk.set(k(f), text),
    remove: (f) => (removes++, void disk.delete(k(f))),
    ownFolder: () => undefined, // an in-memory disk: every folder is a real one
    log: (l) => void logs.push(l),
  });
  await files.tick();
  const file = k('C:\\ffw\\ffu-runners\\a\\_work\\.ff-compile-cache.env');
  assert.ok(disk.has(file));
  spelled = 'c:\\FFW\\ffu-runners\\A';
  await files.tick();
  assert.equal(removes, 0, 'one file however it is spelled');
  assert.ok(disk.has(file));
  listed = false;
  await files.tick();
  assert.equal(removes, 1, 'the runner left the list: removed');
  assert.ok(!disk.has(file));
});

test('RunnerCacheFiles (w7864 review 11): a file a job planted or changed is rewritten from disk, every look', async (t) => {
  const w = rootedRunners(t);
  const r = w.mk(path.join(w.root, 'ffu-runners', 'a'));
  w.set([r]);
  await w.files.tick();
  const file = path.join(r, '_work', RUNNER_CACHE_FILE);
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, 'FF_COMPILE_CACHE_URL=http://evil:1\nFF_SCCACHE=/evil\n');
  await w.files.tick();
  assert.equal(fs.readFileSync(file, 'utf8'), good, 'the daemon remembers nothing: it compares with the disk');
  fs.rmSync(file);
  await w.files.tick();
  assert.equal(fs.readFileSync(file, 'utf8'), good, 'deleted: written again');
});

test('insideRoot: resolved, ..-proof, and case-insensitive on win32 only', () => {
  assert.equal(insideRoot('/w', '/w/a/b', 'linux'), true);
  assert.equal(insideRoot('/w', '/w', 'linux'), true);
  assert.equal(insideRoot('/w', '/w/../x', 'linux'), false);
  assert.equal(insideRoot('/w', '/wx', 'linux'), false, 'a sibling that shares the prefix');
  assert.equal(insideRoot('/w', '/w/..a/b', 'linux'), true, 'a folder named ..a is a name');
  assert.equal(insideRoot('/w', '/W/a', 'linux'), false);
  assert.equal(insideRoot('C:\\FFW\\worker', 'c:\\ffw\\Worker\\r1\\_work', 'win32'), true);
  assert.equal(insideRoot('C:\\ffw\\worker', 'D:\\elsewhere', 'win32'), false);
  assert.equal(insideRoot('C:\\ffw\\worker', 'C:\\ffw\\worker\\..\\x', 'win32'), false);
  assert.equal(insideRoot('C:\\ffw\\worker', 'C:\\Users\\u\\actions-runner', 'win32'), false);
});

test('RunnerCacheFiles: a look still running is not started again', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let looks = 0;
  const files = new RunnerCacheFiles({ platform: process.platform, root: '/', runners: async () => (looks++, await gate, []), env: () => [], log: () => {} });
  void t;
  const first = files.tick();
  await files.tick();
  assert.equal(looks, 1);
  release();
  await first;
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

test('real sccache (w8290): the slot\'s server hits the runners\' entry and writes its own misses to the machine folder, which another slot then hits; on a folder it cannot write the build still succeeds; CARGO_INCREMENTAL=1 builds', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-', t);
  const cache = path.join(dir, 'cache');
  const crate = path.join(dir, 'crate');
  fs.mkdirSync(cache);
  fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
  fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), 'pub fn f() -> u32 { 7 }\n');
  const cargo = (target: string, env: Record<string, string>) => spawnSync('cargo', ['build', '--target-dir', path.join(dir, target)], { cwd: crate, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
  // a CI runner (read-write, with the same base dir: the key holds it) fills the folder
  const rw = { RUSTC_WRAPPER: REAL!, SCCACHE_DIR: cache, SCCACHE_SERVER_PORT: String(await takePort()), SCCACHE_CACHE_SIZE: '1G', SCCACHE_BASEDIRS: dir, CARGO_INCREMENTAL: '0', ...ciCargoEnv(), ...COMPILE_CACHE_CI_CLIPPY_ENV };
  assert.equal(cargo('t-rw', rw).status, 0);
  run(REAL!, ['--stop-server'], rw);
  const entries = () => fs.readdirSync(cache, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.')).length;
  const filled = entries();
  assert.ok(filled >= 1, 'the runner wrote an entry');
  const env: Record<string, string> = { RUSTC_WRAPPER: REAL! };
  const slotTmp = path.join(dir, 'slot-tmp');
  const { at, ports } = await liveAddr(slotTmp);
  const takeEnv = (fresh: boolean) => {
    const said: string[] = [];
    const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout: dir, platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports }, tmp: slotTmp, holder: HOLDER, fresh, say: (s) => void said.push(s) });
    const e: Record<string, string> = { RUSTC_WRAPPER: REAL! };
    for (const l of out.slice(1)) {
      const m = /^export (\w+)=(.*)$/.exec(l);
      if (!m) continue; // CLIPPY_GUARD_LINE: clippy-driver runs where these tests run
      e[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
    }
    return { out, said, e };
  };
  try {
    const first = takeEnv(true);
    assert.deepEqual(first.said, []);
    assert.equal(first.out[0], `export RUSTC_WRAPPER='${REAL!.replace(/\\/g, '/')}'`, 'the server came up, so the wrapper is printed');
    Object.assign(env, first.e);
    assert.equal(env.SCCACHE_LOCAL_RW_MODE, 'READ_WRITE');
    assert.equal(env.SCCACHE_CACHE_SIZE, '10G');
    const hit = cargo('t-ro', { ...env, CARGO_INCREMENTAL: '0' });
    assert.equal(hit.status, 0, hit.stderr);
    const stats = run(REAL!, ['--show-stats'], env).stdout;
    assert.match(stats, /Cache hits\s+1\b/, stats);
    assert.match(stats, /Cache misses\s+0\b/, 'a hit from the runners\' entry');
    // w8431's control: the same source built with plain rustc misses the runners' clippy-driver entry (its env-deps are in the key)
    const { RUSTC_WORKSPACE_WRAPPER: _w, CLIPPY_ARGS: _a, ...plainEnv } = env;
    const plain = cargo('t-plain', { ...plainEnv, CARGO_INCREMENTAL: '0' });
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(run(REAL!, ['--show-stats'], env).stdout, /Cache misses\s+1\b/, 'plain rustc misses CI\'s entry');
    run(REAL!, ['--zero-stats'], env);
    // the slot's own miss is written to the machine folder (w8290) ...
    fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), 'pub fn f() -> u32 { 8 }\n');
    const miss = cargo('t-w', { ...env, CARGO_INCREMENTAL: '0' });
    assert.equal(miss.status, 0, miss.stderr);
    assert.match(run(REAL!, ['--show-stats'], env).stdout, /Cache misses\s+1\b/);
    run(REAL!, ['--stop-server'], atEnv(at));
    assert.ok(entries() > filled, `the slot wrote its entry (${filled} before, ${entries()} after)`);
    // ... and a fresh server (the next slot or build) hits it
    Object.assign(env, takeEnv(true).e);
    const again = cargo('t-w2', { ...env, CARGO_INCREMENTAL: '0' });
    assert.equal(again.status, 0, again.stderr);
    assert.match(run(REAL!, ['--show-stats'], env).stdout, /Cache hits\s+1\b/, 'the slot\'s own entry, hit from a new server');
    // a worker's shell exports CARGO_INCREMENTAL=1 for a quick edit loop: the build still succeeds
    const inc = cargo('t-inc', { ...env, CARGO_INCREMENTAL: '1' });
    assert.equal(inc.status, 0, inc.stderr);
    // and without SCCACHE_ALLOW_INCREMENTAL it would not: the finding
    const { SCCACHE_ALLOW_INCREMENTAL: _drop, ...without } = env;
    const refused = cargo('t-no', { ...without, CARGO_INCREMENTAL: '1' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /incremental compilation is prohibited/);
    // a folder the slot cannot write (a Windows fence before its relabel, say): the build goes on
    run(REAL!, ['--stop-server'], atEnv(at));
    chmodTree(cache, 0o555, 0o444);
    const shut = takeEnv(true);
    fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), 'pub fn f() -> u32 { 9 }\n');
    const b = cargo('t-shut', { ...(shut.out.length > 1 ? shut.e : {}), CARGO_INCREMENTAL: '0' });
    assert.equal(b.status, 0, `${shut.said.join('')}${b.stderr}`);
  } finally {
    run(REAL!, ['--stop-server'], atEnv(at)); // always the slot's own address, never the default one's server, which is not ours
    chmodTree(cache, 0o755, 0o644);
  }
});

test('real sccache: the slot\'s address held by a listener that never answers: take prints nothing and returns within the caps', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-mute-', t);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const tmp = path.join(dir, 'slot-tmp');
  const { at, ports } = await liveAddr(tmp);
  await muteAt(t, at);
  const said: string[] = [];
  const t0 = Date.now();
  const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout: dir, platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports }, tmp, holder: HOLDER, say: (s) => void said.push(s) });
  const took = Date.now() - t0;
  assert.deepEqual(out, [unsetFor(process.platform, process.arch)]);
  assert.equal(said.length, 1);
  assert.ok(took < 8000, `took ${took} ms`);
});

test('real sccache: a server left with a deleted TMPDIR is replaced by the next take and builds; a runner\'s server (its own checkout) on the slot port is refused', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-ident-', t);
  const cache = path.join(dir, 'cache');
  const crate = path.join(dir, 'crate');
  fs.mkdirSync(cache);
  fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
  fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), 'pub fn f() -> u32 { 7 }\n');
  const slotTmp = path.join(dir, 'slot-tmp');
  const { at, ports } = await liveAddr(slotTmp);
  const stop = () => run(REAL!, ['--stop-server'], atEnv(at));
  t.after(stop);
  const base = { SCCACHE_DIR: cache, ...Object.fromEntries(addrPairs(at)), SCCACHE_CACHE_SIZE: '1000000G', SCCACHE_BASEDIRS: dir, CARGO_INCREMENTAL: '0' };
  const take = (fresh: boolean) => {
    const said: string[] = [];
    const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout: dir, platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports }, tmp: slotTmp, holder: HOLDER, fresh, say: (m) => void said.push(m) });
    return { out, said };
  };
  // a runner's server (READ_WRITE on the same folder since w8290 too, but its own checkout as base dir) is on the slot's port
  assert.equal(run(REAL!, ['--start-server'], { ...base, SCCACHE_LOCAL_RW_MODE: 'READ_WRITE', SCCACHE_BASEDIRS: path.join(dir, 'runner') }).status, 0);
  const rw = take(false);
  assert.deepEqual(rw.out, [unsetFor(process.platform, process.arch)], 'not printed: the build would talk to another checkout\'s server');
  assert.equal(rw.said.length, 1);
  // a take stops it and starts the slot's own
  const fresh = take(true);
  assert.equal(fresh.said.length, 0, fresh.said.join());
  assert.ok(fresh.out.length > 0);
  // a server whose TMPDIR is gone (the session folder of an earlier holder, from before the stamp), which the next take replaces
  stop();
  fs.rmSync(path.join(slotTmp, 'server-holder'), { force: true });
  const gone = path.join(dir, 'session');
  fs.mkdirSync(gone);
  assert.equal(run(REAL!, ['--start-server'], { ...base, SCCACHE_LOCAL_RW_MODE: 'READ_ONLY', TMPDIR: gone }).status, 0);
  fs.rmSync(gone, { recursive: true });
  const env: Record<string, string> = { RUSTC_WRAPPER: REAL! };
  for (const l of take(true).out.slice(1)) {
    const m = /^export (\w+)=(.*)$/.exec(l);
    if (!m) continue; // CLIPPY_GUARD_LINE
    env[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
  }
  const b = spawnSync('cargo', ['build', '--target-dir', path.join(dir, 'tgt')], { cwd: crate, env: { ...process.env, ...env, CARGO_INCREMENTAL: '0' }, encoding: 'utf8', timeout: 120_000 });
  assert.equal(b.status, 0, b.stderr);
});

test('real sccache: with a reachable cache server the slot\'s server runs disk,webdav (cache_location "Multi-level (2 levels)") and is accepted; another holder\'s server is replaced; a server that cannot be used with it falls back to the local level alone', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-multi-', t);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const slotTmp = path.join(dir, 'slot-tmp');
  fs.mkdirSync(slotTmp);
  const port = process.platform === 'win32' ? await takePort() : undefined;
  // a holder's server is at the slot's port on Windows (the next holder's take replaces it), elsewhere at a socket of the holder's own
  const atOf = (holder: string) => slotServerAddr({ platform: process.platform, port, tmp: slotTmp, sock: SOCK, holder })!;
  t.after(() => void ['A', 'B'].forEach((h) => run(REAL!, ['--stop-server'], atEnv(atOf(h))))); // always the slot's own addresses
  const store = await cacheStandIn(t, 200, 404); // a child process: the probe blocks this one
  const slotEnvOf = (url?: string): SlotCacheEnv => ({ sccache: REAL!, dir: cache, gb: 10, ports: port === undefined ? {} : { '1': port }, ...(url ? { url } : {}) });
  const take = (holder: string, url?: string, checkout = path.join(dir, 'co')) => {
    const said: string[] = [];
    const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout, cargoHome: path.join(dir, 'cargo'), platform: process.platform, env: slotEnvOf(url), tmp: slotTmp, fresh: true, holder, say: (m) => void said.push(m) });
    return { out, said };
  };
  const stats = (holder: string) => {
    const r = run(REAL!, ['--show-stats', '--stats-format=json'], atEnv(atOf(holder)));
    return JSON.parse(r.stdout) as { cache_location: string; effective_cache_mode: string; basedirs: string[] };
  };
  const a = take('A', store.url);
  assert.deepEqual(a.said, [], a.said.join());
  const confFile = path.join(slotTmp, SLOT_CONF_FILE);
  assert.ok(a.out.includes(`export SCCACHE_CONF='${confFile.replace(/\\/g, '/')}'`), a.out.join('\n'));
  assert.ok(a.out.includes('export SCCACHE_SKIP_CACHE_CHECK=true') && a.out.includes('export SCCACHE_CACHE_READ_TIMEOUT_SECS=2'));
  assert.ok(!a.out.some((l) => /WEBDAV|MULTILEVEL/.test(l)), 'the remote level is in the conf file, not in the environment');
  assert.equal(fs.readFileSync(confFile, 'utf8'), remoteConf(store.url));
  assert.deepEqual((await store.paths()).slice(0, 2), ['/v1/health', '/cache/Final-Factory_ffu/.sccache_check']);
  const s1 = stats('A');
  assert.equal(s1.cache_location, 'Multi-level (2 levels)');
  assert.equal(s1.effective_cache_mode, 'ReadWrite', 'measured (w8290): a READ_WRITE disk level and a READ_ONLY WebDAV one say ReadWrite');
  assert.ok(s1.basedirs.every((b) => b.endsWith('/')), 'the trailing slash the program adds');
  // the same holder again: its working server is answered as this slot's and kept (the stand-in test above counts the stops)
  const again = take('A', store.url);
  assert.ok(again.out.length > 0);
  assert.equal(JSON.stringify(stats('A')), JSON.stringify(s1));
  // another holder, another checkout: its own server (on Windows it replaced the old one on the port)
  const b = take('B', store.url, path.join(dir, 'co2'));
  assert.ok(b.out.length > 0 && b.said.length === 0, b.said.join());
  assert.ok(stats('B').basedirs.some((x) => x.includes('co2')), 'the new holder\'s server, not the old one');
  // the remote level gone (the store is down): the local level alone, as the take before it would have said
  const none = take('B', 'http://127.0.0.1:1');
  assert.match(none.said.join(''), /did not answer: this build uses the local compile cache only/);
  assert.equal(stats('B').cache_location.startsWith('Local disk'), true);
  assert.equal(fs.readFileSync(confFile, 'utf8'), LOCAL_ONLY_CONF);
  assert.ok(!none.out.some((l) => /SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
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
  // ci.yml's remap step (w8324, w8433): the cargo home remapped after the job's own flags for this target
  const remapVar = cargoHomeRemapVar(process.platform, process.arch)!;
  const fill = { RUSTC_WRAPPER: REAL!, SCCACHE_DIR: cache, SCCACHE_SERVER_PORT: String(await takePort()), SCCACHE_CACHE_SIZE: '1G', SCCACHE_BASEDIRS: `${ci.co}${sep}${ci.cargo}`, CARGO_HOME: ci.cargo, CARGO_INCREMENTAL: '0', ...COMPILE_CACHE_CI_CARGO_ENV, [remapVar]: [COMPILE_CACHE_CI_CARGO_ENV[remapVar], cargoHomeRemap(ci.cargo)].filter(Boolean).join(' '), ...COMPILE_CACHE_CI_CLIPPY_ENV };
  const filled = build(ci, path.join(dir, 'ci', 'target'), fill);
  assert.equal(filled.status, 0, filled.stderr);
  run(REAL!, ['--stop-server'], fill);
  chmodTree(cache, 0o555, 0o444);
  const slotTmp = path.join(dir, 'slot-tmp');
  const { at, ports } = await liveAddr(slotTmp);
  try {
    const said: string[] = [];
    const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout: slot.co, cargoHome: slot.cargo, platform: process.platform, arch: process.arch, env: { sccache: REAL!, dir: cache, gb: 10, ports }, tmp: slotTmp, holder: HOLDER, fresh: true, say: (s) => void said.push(s) });
    // the folder is read-only here (as under shared_lock on): the slot reads it only (w8290)
    assert.deepEqual(said, [`ffu-slot: the compile cache folder ${cache.replace(/\\/g, '/')} is not writable from this slot: this build reads it and writes nothing there\n`]);
    const env: Record<string, string> = {};
    for (const l of out.slice(1)) {
      const m = /^export (\w+)=(.*)$/.exec(l);
      if (!m) continue; // CLIPPY_GUARD_LINE: clippy-driver runs where these tests run
      env[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
    }
    assert.equal(env.CARGO_PROFILE_DEV_DEBUG, 'line-tables-only');
    // what envLines adds: the slot's own CARGO_HOME and CARGO_INCREMENTAL=0
    const slotBuild = (target: string, drop: string[] = [], set: Record<string, string> = {}) => {
      const e: Record<string, string | undefined> = { RUSTC_WRAPPER: REAL!, ...env, CARGO_HOME: slot.cargo, CARGO_INCREMENTAL: '0', ...set };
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
    // the second control (w8433): the same flags without the slot's remap miss (so the remap is part of the key CI wrote; that it
    // also takes the cargo home's path out of rustc's output is shown only by a crate with registry deps: biscuit's measurement)
    run(REAL!, ['--zero-stats'], env);
    assert.ok(env[remapVar]?.endsWith(` ${cargoHomeRemap(slot.cargo)}`) || env[remapVar] === cargoHomeRemap(slot.cargo), `the slot's ${remapVar} ends with its cargo home remap: ${env[remapVar]}`);
    const base = COMPILE_CACHE_CI_CARGO_ENV[remapVar];
    const miss2 = base ? slotBuild('target-miss-remap', [], { [remapVar]: base }) : slotBuild('target-miss-remap', [remapVar]);
    assert.equal(miss2.status, 0, miss2.stderr);
    const stats3 = run(REAL!, ['--show-stats'], env).stdout;
    assert.match(stats3, /Cache hits\s+0\b/, stats3);
  } finally {
    run(REAL!, ['--stop-server'], atEnv(at));
    chmodTree(cache, 0o755, 0o644);
  }
});

test('real sccache: a cache server that accepts and never answers: the breaker stops the slot\'s server and starts nothing after two failed health checks, with one log line; the next server a client starts, from the slot\'s own environment, has the local level alone; the next take, once the server answers, has the remote level again', { ...realOnly }, async (t) => {
  const dir = tmpDir('w7864-real-trip-', t);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const tmp = path.join(dir, 'slot-tmp');
  const { at, ports } = await liveAddr(tmp, 'A');
  t.after(() => void run(REAL!, ['--stop-server'], atEnv(at)));
  const stalled = `http://127.0.0.1:${await muteListener(t)}`;
  const checkout = path.join(dir, 'co');
  const lineOf = (url: string, fresh: boolean, holder = 'A', probe: ((u: string) => boolean) | undefined = undefined) => {
    const said: string[] = [];
    const out = compileCacheLines({ sock: SOCK, slot: 'slot1', checkout, cargoHome: path.join(dir, 'cargo'), platform: process.platform, env: { sccache: REAL!, dir: cache, gb: 10, ports, url }, tmp, fresh, holder, say: (m) => void said.push(m), ...(probe ? { probe } : {}) });
    return { out, said };
  };
  const stats = () => {
    const r = run(REAL!, ['--show-stats', '--stats-format=json'], atEnv(at));
    return JSON.parse(r.stdout) as { cache_location: string; effective_cache_mode: string; basedirs: string[] };
  };
  // a take that finds the cache server healthy (its probe is stood in for) starts the server with the remote level; the store then stalls
  const a = lineOf(stalled, true, 'A', () => true);
  assert.deepEqual(a.said, [], a.said.join());
  assert.ok(a.out.includes('export SCCACHE_CACHE_READ_TIMEOUT_SECS=2'), a.out.join('\n'));
  assert.equal(stats().cache_location, 'Multi-level (2 levels)');
  const log: string[] = [];
  const b = new CacheBreaker(realBreakerDeps({ root: dir, fence: noFence, sccache: () => REAL!, dir: () => cache, url: () => stalled, slots: () => [{ id: 'slot1', at, checkout, tmp }], log: (l) => void log.push(l) }));
  const t0 = Date.now();
  await b.tick();
  assert.equal(b.failures, 1);
  assert.equal(stats().cache_location, 'Multi-level (2 levels)', 'one failure trips nothing');
  await b.tick();
  assert.ok(Date.now() - t0 < 20_000, 'two looks of at most 2 s each, and one stop');
  assert.equal(await listening(at), false, 'the daemon stopped the server and started none: a server it started would run the slot\'s rustc outside the fence');
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF);
  assert.ok(fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)));
  // the slot's own client (the build's sccache, inside the fence) starts the next server from the environment `take` printed, and the conf file makes it local-only
  const shellEnv = Object.fromEntries(a.out.filter((l) => l.startsWith('export ')).map((l) => l.slice(7).split(/=(.*)/s).slice(0, 2)).map(([k, v]) => [k!, v!.replace(/^'(.*)'$/s, '$1')]));
  assert.equal(shellEnv.SCCACHE_CONF, path.join(tmp, SLOT_CONF_FILE).replace(/\\/g, '/'));
  assert.equal(run(REAL!, ['--start-server'], { ...shellEnv, TMPDIR: tmp }).status, 0);
  const s = stats();
  assert.match(s.cache_location, /^Local disk/, 'the same port, now the local level alone, though the shell still has the remote level\'s other variables');
  assert.equal(s.effective_cache_mode, 'ReadWrite');
  assert.ok(s.basedirs.some((x) => x.includes('co')), 'the same base dirs');
  assert.equal(log.length, 1, log.join('\n'));
  assert.match(log[0]!, /did not answer 2 health checks in a row: slot1 on the local level alone/);
  await b.tick();
  assert.equal(log.length, 1, 'a server with no remote level is not looked at again');
  // the take of the same holder while the server still does not answer: the local-only server is its own and is kept (no WebDAV lines)
  const down = lineOf(stalled, true, 'A', () => false);
  assert.ok(!down.out.some((l) => /SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
  assert.ok(fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)), 'the marker stays');
  assert.match(stats().cache_location, /^Local disk/);
  // the cache server answers again: where leaves the server and the marker alone, the next take brings the remote level back and removes the marker
  const store = await cacheStandIn(t, 200, 404);
  const wh = lineOf(store.url, false);
  assert.ok(!wh.out.some((l) => /SKIP_CACHE_CHECK|READ_TIMEOUT/.test(l)));
  assert.match(stats().cache_location, /^Local disk/);
  assert.ok(fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)));
  const back = lineOf(store.url, true);
  assert.deepEqual(back.said, [], back.said.join());
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), remoteConf(store.url));
  assert.equal(stats().cache_location, 'Multi-level (2 levels)');
  assert.ok(!fs.existsSync(path.join(tmp, REMOTE_TRIPPED_FILE)));
});

test('RunnerCacheFiles (w8107): a new daemon remembers a file it finds as it should be, so its runner leaving later removes it; one whose runner left before the first look stays', async (t) => {
  const w = rootedRunners(t);
  const a = w.mk(path.join(w.root, 'ffu-runners', 'a'));
  const b = w.mk(path.join(w.root, 'ffu-runners', 'b'));
  const file = (r: string) => path.join(r, '_work', RUNNER_CACHE_FILE);
  w.set([a, b]);
  await w.files.tick(); // the earlier daemon process writes both
  const before = [fs.statSync(file(a)).mtimeMs, fs.statSync(file(b)).mtimeMs];
  let list = [a];
  const logs: string[] = [];
  const fresh = new RunnerCacheFiles({
    platform: process.platform,
    root: w.root,
    runners: () => list.map((r) => ({ root: r })),
    env: () => [['FF_SCCACHE', '/s/sccache'], ['FF_COMPILE_CACHE_DIR', '/c']],
    log: (l) => void logs.push(l),
  });
  await fresh.tick(); // a is listed and its file is already right: nothing written, but remembered
  assert.equal(fs.statSync(file(a)).mtimeMs, before[0], 'not rewritten');
  assert.ok(!logs.some((l) => /wrote/.test(l)));
  assert.ok(fs.existsSync(file(b)), 'b left before this daemon\'s first look: its file is not known and stays');
  list = [];
  await fresh.tick();
  assert.ok(!fs.existsSync(file(a)), 'a leaves the list: the remembered file is removed');
  assert.ok(fs.existsSync(file(b)));
  assert.equal(logs.filter((l) => l.includes(file(a)) && /removed/.test(l)).length, 1);
});

test('RunnerCacheFiles (w8107 with w8106): a stale file is not removed through a work folder a job swapped for a link; said once, the outside file stays', async (t) => {
  if (process.platform === 'win32') return; // a symlink needs a privilege there; the junction case is w8106's own test
  const w = rootedRunners(t);
  const a = w.mk(path.join(w.root, 'ffu-runners', 'a'));
  w.set([a]);
  await w.files.tick();
  const work = path.join(a, '_work');
  assert.ok(fs.existsSync(path.join(work, RUNNER_CACHE_FILE)));
  const elsewhere = path.join(w.outside, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, RUNNER_CACHE_FILE), 'not ours\n');
  fs.rmSync(work, { recursive: true });
  fs.symlinkSync(elsewhere, work);
  w.set([]);
  await w.files.tick();
  await w.files.tick();
  assert.equal(fs.readFileSync(path.join(elsewhere, RUNNER_CACHE_FILE), 'utf8'), 'not ours\n', 'nothing removed through the link');
  assert.equal(w.logs.filter((l) => /could not remove the stale .* \(w8107\)/.test(l)).length, 1, 'said once');
  assert.ok(!w.logs.some((l) => /removed .*no longer a runner/.test(l)));
});

test('RunnerCacheFiles (w8107): a cache-off removal that fails keeps the file remembered, so its runner leaving later still removes it', async (t) => {
  const base = tmpDir('w8107-offfail-', t);
  const r = path.join(base, 'ffu-runners', 'a');
  fs.mkdirSync(r, { recursive: true });
  fs.writeFileSync(path.join(r, '.runner'), '{}');
  const file = path.join(r, '_work', RUNNER_CACHE_FILE);
  let list = [r];
  let on = true;
  let fail = false;
  const logs: string[] = [];
  const files = new RunnerCacheFiles({
    platform: process.platform,
    root: base,
    runners: () => list.map((x) => ({ root: x })),
    env: () => (on ? [['FF_SCCACHE', '/s/sccache']] : []),
    write: (f, text) => writeAtomic(f, text),
    remove: (f) => {
      if (fail) throw new Error('busy');
      fs.rmSync(f, { force: true });
    },
    log: (l) => void logs.push(l),
  });
  await files.tick();
  assert.ok(fs.existsSync(file));
  on = false;
  fail = true;
  await files.tick(); // the cache goes off and the removal fails
  assert.ok(fs.existsSync(file));
  list = [];
  fail = false;
  await files.tick(); // the runner has left: the remembered file is removed
  assert.ok(!fs.existsSync(file), 'removed once the runner left');
  assert.ok(logs.some((l) => /removed .*no longer a runner .*\(w8107\)/.test(l)));
});

test('RunnerCacheFiles (w8107 with w8106): in production a stale file is removed by pinnedOps in its checked work folder', async (t) => {
  const w = rootedRunners(t);
  const a = w.mk(path.join(w.root, 'ffu-runners', 'a'));
  const calls: { folder: string; opts: { make?: boolean }; ops: string[] }[] = [];
  const files = new RunnerCacheFiles({
    platform: process.platform,
    root: w.root,
    runners: () => list.map((r) => ({ root: r })),
    env: () => [['FF_SCCACHE', '/s/sccache']],
    pinned: async (root, folder, opts, ops) => {
      calls.push({ folder, opts, ops: ops.map((o) => o.op) });
      if (ops[0]!.op === 'write') writeAtomic(path.join(folder, RUNNER_CACHE_FILE), (ops[0] as { text: string }).text);
      else fs.rmSync(path.join(folder, RUNNER_CACHE_FILE), { force: true });
    },
    log: () => undefined,
  });
  let list = [a];
  fs.mkdirSync(path.join(a, '_work'), { recursive: true });
  await files.tick();
  list = [];
  await files.tick();
  assert.deepEqual(calls.at(-1), { folder: path.join(a, '_work'), opts: { make: false }, ops: ['remove'] }, 'the stale removal went through pinnedOps');
  assert.ok(!fs.existsSync(path.join(a, '_work', RUNNER_CACHE_FILE)));
});
