import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pinnedSccacheReady, sccacheLayout } from '../server/agentSccache.ts';
import { createHash, randomBytes } from 'node:crypto';
import { runnerPortKey, slotPortKey, slotServerTag, type PortRegistry } from './compileCachePorts.ts';

/**
 * The shared Rust compile cache of the ffu builds (w7864, docs/ffu-sandboxes.md "The compile cache"): sccache with a local
 * disk level at `<root>/cache/sccache` and, when a LAN cache server is configured and answers, a WebDAV level behind it.
 * Every build writes the disk level, the slots here included (w8290, lothsahn 2026-12-04: "Accept the risk, let every build write
 * to it."): a build that was tampered with can leave an entry that a later build on the same machine reuses, an accepted risk.
 * Under the shared lock "on" too (w8290, lothsahn 2026-12-05: "Fix the caches and just make them work"); a slot that still
 * cannot write it (writableDir) reads it only. w8297 fences the CI runners' sccache on macOS and Linux against links a worker
 * could plant there; Windows runners are unfenced, an accepted risk (follow-up w8365).
 * Only CI builds of merged main write the remote level; the slots' remote level is READ_ONLY, always.
 *
 * daemon.json `compileCache` (machine.json's daemon section) is the one setting: `url` the LAN cache server (absent: no remote
 * level), `gb` the local disk cap (default 10), `off` no cache at all. The same code runs on every OS; the address is never
 * built in, so a second server on another network is a config change.
 *
 * Two halves meet in this file: the environment the CI runners and the daemon's agents are given (compileCacheEnv: the four
 * FF_* names the ci-actions `rust-cache` action reads), and the lines `ffu-slot take` adds for a sandbox slot (compileCacheLines).
 */

export const COMPILE_CACHE_DEFAULT_GB = 10;
/** The names the runners' environment carries; the ci-actions rust-cache action reads them. */
export const COMPILE_CACHE_ENV = ['FF_SCCACHE', 'FF_COMPILE_CACHE_DIR', 'FF_COMPILE_CACHE_GB', 'FF_COMPILE_CACHE_URL'] as const;
/** What `take` says to sccache's key prefix: one per repository, so two repositories never share or overwrite a key. */
export const COMPILE_CACHE_KEY_PREFIX = 'Final-Factory_ffu';
// Ports (machine/compileCachePorts.ts): a CI runner's sccache server port is FF_SCCACHE_PORT and a slot's is its entry of
// FF_SCCACHE_SLOT_PORTS, both allocated once from a machine-wide registry, so no two runners or slots of the computer, whichever
// FF Factory instance they belong to, share one, and none moves when a runner comes or goes.
/**
 * What a slot's sccache says its disk cache may hold (w8290): the machine's cap, daemon.json's `gb`, the one the runners keep too.
 * The slot's server writes the folder and evicts down to it as it writes, inside its holder's fence (a runner's server, unfenced, never evicts there:
 * ci-actions rust-cache.sh trims with find instead). Where the slot may not write the folder (the shared lock "on") it is READ_ONLY
 * with SLOT_READ_ONLY_CACHE_SIZE, as every slot was before w8290.
 */
/**
 * A slot's cap where it may not write the folder (the shared lock "on", w8290): the pre-w8290 READ_ONLY slot. A READ_ONLY server never
 * evicts, but one whose cap is below the folder's size tries to make room when it first reads it and panics when it cannot delete
 * (sccache's lru_mod.rs make_space), so the cap is far above anything the folder reaches (daemon.json's gb is at most 100000).
 */
export const SLOT_READ_ONLY_CACHE_SIZE = '1000000G';
export const slotCacheSize = (gb: number | undefined): string => `${gb !== undefined && Number.isFinite(gb) && gb >= 1 ? Math.floor(gb) : COMPILE_CACHE_DEFAULT_GB}G`;
/** `take` gives the server this long to start (and, when a server answers already, this long to answer): the whole take stays quick whatever is on the port. */
export const COMPILE_CACHE_START_MS = 4000;
/** `take` waits this long for the server's /v1/health, once, and COMPILE_CACHE_CHECK_MS for the store's .sccache_check: a slot never waits on a cache that is not there. */
export const COMPILE_CACHE_PROBE_MS = 1000;
export const COMPILE_CACHE_CHECK_MS = 2000;
/**
 * What sccache's WebDAV client waits for a cache read (it has no timeout of its own, and a stalled server would hold a compile).
 * Every miss pays it once on a server that accepts and never answers (measured: a 5-crate chain 25.6 s with 5 s, against 0.76 s
 * healthy), so it is short, and the daemon's breaker (machine/compileCacheBreaker.ts) takes the remote level away from slot servers
 * after two failed health checks.
 */
export const COMPILE_CACHE_READ_TIMEOUT_SECS = '2';

/**
 * The CARGO_* variables of ffu's ci.yml main jobs that write the compile caches, which sccache 0.20.1 hashes into every rust key
 * (src/compiler/rust.rs: all of `CARGO_*` except CARGO_MAKEFLAGS, CARGO_REGISTRIES_*, CARGO_TARGET_DIR, CARGO_BUILD_* and
 * CARGO_ENCODED_RUSTFLAGS), as the slots' builds must also have them to hit CI's entries: a slot's builds that differ in one never
 * hit. CARGO_PROFILE_DEV_DEBUG is workflow-level env, so every job has it. The RUSTFLAGS variable is set per job, not for the whole
 * workflow: `check` (the ffu-gpu runners), culprit.yml's job, and since ffu #1735 (w8285) `test` (Windows: BEAST and LothLaptop,
 * which also take check's Windows leg) and the pull-request gate on Windows. Before #1735 `test` lacked it, so a slot on BEAST got
 * 0 hits of 502 from the entries test had just written, and 2 of 13 with the variable unset (w8219, measured). `check-oracle`,
 * `check-release` and the gate on Linux still lack it, as FFBox's warm workspaces are built without it, so a Linux slot does not
 * hit their entries.
 * The linker flag only acts on a Linux x86_64 target and is harmless elsewhere, but it is in the key everywhere (measured: a
 * reader without it got 0 hits from entries written with it). The shared set is exactly these, CARGO_HOME (the same folder or a
 * base dir: its value is stripped of the base dirs) and CARGO_INCREMENTAL (the workflow env has 0; since w11872 `take` unsets
 * CARGO_INCREMENTAL so [profile.dev] incremental = true applies to non-sim dev/test crates while release stays untouched; local
 * READ_WRITE sccache still shares non-incremental crates and registry deps across slots on the machine, and a worker can pass
 * CARGO_INCREMENTAL=0 for a single command to match CI's keys). daemon.json `compileCache.cargoEnv` replaces them: it must equal the
 * CARGO_* env of those ffu jobs. ci.yml has no CARGO_TERM_COLOR since ffu #1639; ffu's other workflows (mainhash, fuzz,
 * rebuild-caches and more) still set it, so a slot misses the entries those write (it is not exported here: a worker's terminal
 * is its own).
 */
export const COMPILE_CACHE_CI_CARGO_ENV: Readonly<Record<string, string>> = {
  CARGO_PROFILE_DEV_DEBUG: 'line-tables-only',
  CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: '-C link-arg=-Wl,--compress-debug-sections=zlib',
};

/** Every name the default has (what an `unset` clears). */
export const COMPILE_CACHE_CI_CARGO_NAMES: readonly string[] = Object.keys(COMPILE_CACHE_CI_CARGO_ENV);

/** The default cargoEnv: a copy of CI's env (the same on every platform). */
export const ciCargoEnv = (): Record<string, string> => ({ ...COMPILE_CACHE_CI_CARGO_ENV });

/** Whether sccache 0.20.1 leaves this variable out of a rust key (see COMPILE_CACHE_CI_CARGO_ENV); every other CARGO_* is hashed. */
export const cargoVarUnhashed = (name: string): boolean =>
  name === 'CARGO_MAKEFLAGS' || name === 'CARGO_TARGET_DIR' || name === 'CARGO_ENCODED_RUSTFLAGS' || name.startsWith('CARGO_REGISTRIES_') || name.startsWith('CARGO_BUILD_');

/**
 * w8324: the slot's cargo home's path out of what rustc records, as ffu's ci.yml does with the runner's. A proc-macro's metadata
 * carries the absolute paths of its registry sources, and sccache hashes a proc-macro by that metadata, so a slot with its own
 * cargo home missed every crate that uses a derive macro, and the crates after them: 138 of 429 Rust compiles on BEAST against
 * CI's entries. Both sides remapped to /cargo: 423 of 427 hit (measured). The flag's path is a base dir of the cache (the slot's
 * cargo home), so the variable's value hashes the same as CI's.
 * w8433: on every OS, in the host target's RUSTFLAGS variable (cargoHomeRemapVar). On Linux that variable already carries CI's
 * linker flag (COMPILE_CACHE_CI_CARGO_ENV), so the remap is appended after it, in the order ffu's step writes it
 * (`<flags> --remap-path-prefix=<cargo home>=/cargo`). ffu's ci.yml sets it in the gate, check and test on Windows and in check
 * on Linux (biscuit's ffu-gpu runners, which write biscuit's compile cache), and culprit.yml on both; repeat.yml on Windows.
 * Not the Linux gate, check-oracle or check-release: FFBox's warm workspaces are built without it. ARM macOS has no CI runner
 * (w6836), so a Mac slot's remap only makes slots with different cargo homes on one Mac share entries.
 */
/** The Windows name, which daemon.json's cargoEnv may not set (take sets it alone there). */
export const CARGO_HOME_REMAP_VAR = 'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS';
/** The host target's `CARGO_TARGET_<TRIPLE>_RUSTFLAGS`, which cargo gives rustc for that target's units (build scripts and proc-macros too, with no --target). */
export const cargoHomeRemapVar = (platform: NodeJS.Platform, arch: string = process.arch): string | undefined => {
  const cpu = arch === 'x64' ? 'X86_64' : arch === 'arm64' ? 'AARCH64' : undefined;
  if (!cpu) return undefined;
  if (platform === 'win32') return `CARGO_TARGET_${cpu}_PC_WINDOWS_MSVC_RUSTFLAGS`;
  if (platform === 'linux') return `CARGO_TARGET_${cpu}_UNKNOWN_LINUX_GNU_RUSTFLAGS`;
  if (platform === 'darwin') return `CARGO_TARGET_${cpu}_APPLE_DARWIN_RUSTFLAGS`;
  return undefined;
};
export const cargoHomeRemap = (cargoHome: string): string => `--remap-path-prefix=${fwd(cargoHome)}=/cargo`;

/** The CARGO_* names `take` sets itself (the slot's own checkout, target and home), which cargoEnv may not name. */
const CARGO_TAKEN = new Set(['CARGO_HOME', 'CARGO_INCREMENTAL', 'CARGO_TARGET_DIR', CARGO_HOME_REMAP_VAR]);

/** What sccache's server of a slot is told, in every set of lines (the names `unset` after a take that sets none of them). */
export const SLOT_SCCACHE_NAMES = [
  'SCCACHE_DIR', 'SCCACHE_CACHE_SIZE', 'SCCACHE_LOCAL_RW_MODE', 'SCCACHE_BASEDIRS', 'SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS', 'SCCACHE_SERVER_PORT', 'SCCACHE_SERVER_UDS', 'SCCACHE_IDLE_TIMEOUT',
  'SCCACHE_ALLOW_INCREMENTAL', 'SCCACHE_IGNORE_SERVER_IO_ERROR', 'SCCACHE_CONF', 'SCCACHE_SKIP_CACHE_CHECK',
  'SCCACHE_CACHE_READ_TIMEOUT_SECS', 'SCCACHE_DIRECT',
] as const;

/**
 * w9265: env vars that sccache 0.20.1 must hash verbatim (without stripping SCCACHE_BASEDIRS) when a Rust crate reads them
 * via `env!()` / `option_env!()`. Registry crates like `sdl3-src` (`pub const SOURCE_DIR = concat!(env!("CARGO_MANIFEST_DIR"), "/SDL")`),
 * `sdl3-image-src`, `sdl3-mixer-src`, `sdl3-ttf-src`, and `intel_tex_2` bake `CARGO_MANIFEST_DIR` into their compiled output;
 * stripping `CARGO_HOME` from that env-dep made sccache serve one agent's/slot's compiled `libsdl3_src.rlib` (embedding its own
 * `CARGO_HOME` path) to another agent/slot whose `CARGO_HOME` differed, failing `sdl3-sys`'s CMake with a missing source dir.
 * Because sccache only hashes env-deps that a crate's `rustc` dep-info actually records, crates that do not read
 * `CARGO_MANIFEST_DIR`/`CARGO_MANIFEST_PATH` keep the exact same cache keys and still hit cross-slot and CI entries.
 */
export const SLOT_VERBATIM_ENV_DEPS = 'CARGO_MANIFEST_DIR,CARGO_MANIFEST_PATH';

/**
 * daemon.json `compileCache.cargoEnv`: the CARGO_* variables the slots export besides their own, an object of name to value.
 * Absent: ciCargoEnv(). A name that is not CARGO_*, one `take` sets itself or one sccache does not hash is left
 * out and said (`problem`), as is a value that is not one line of text. Never throws.
 */
export function compileCacheCargoEnv(raw: unknown): { env: Record<string, string>; problem?: string } {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const c = o.cargoEnv;
  if (c === undefined || c === null) return { env: ciCargoEnv() };
  if (typeof c !== 'object' || Array.isArray(c)) return { env: ciCargoEnv(), problem: 'cargoEnv is not an object (the default is used)' };
  const env: Record<string, string> = {};
  const problems: string[] = [];
  for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
    if (!/^CARGO_[A-Z0-9_]+$/.test(k)) problems.push(`cargoEnv name ${JSON.stringify(k)} is not a CARGO_* variable`);
    else if (CARGO_TAKEN.has(k) || cargoVarUnhashed(k)) problems.push(`cargoEnv ${k} is set by take or not part of sccache's key`);
    else if (typeof v !== 'string' || /[\0\r\n]/.test(v)) problems.push(`cargoEnv ${k} is not one line of text`);
    else env[k] = v;
  }
  return { env, ...(problems.length ? { problem: problems.join('; ') } : {}) };
}

export interface CompileCacheSetting {
  /** The LAN cache server, `http://host:port`, with no trailing slash; undefined: no remote level. */
  url?: string;
  /** The local disk cap in GB (at least 1). */
  gb: number;
  off: boolean;
}

/**
 * daemon.json's `compileCache`, read as it is: anything it does not make sense of is left out, never guessed at (an address
 * that is not an http(s) URL is no address), and `problem` says what was left out for the daemon's log. Never throws.
 */
export function compileCacheSetting(raw: unknown): CompileCacheSetting & { problem?: string } {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const problems: string[] = [];
  if (raw !== undefined && raw !== null && o !== raw) problems.push('compileCache is not an object');
  let url: string | undefined;
  if (o.url !== undefined && o.url !== null && o.url !== '') {
    const u = typeof o.url === 'string' ? o.url.trim().replace(/\/+$/, '') : '';
    if (/^https?:\/\/[^\s/?#'"`$\\]+$/i.test(u)) url = u;
    else problems.push(`url ${JSON.stringify(o.url)} is not an http(s) address of the form http://host:port`);
  }
  let gb = COMPILE_CACHE_DEFAULT_GB;
  if (o.gb !== undefined && o.gb !== null) {
    if (typeof o.gb === 'number' && Number.isFinite(o.gb) && o.gb >= 1 && o.gb <= 100_000) gb = Math.floor(o.gb);
    else problems.push(`gb ${JSON.stringify(o.gb)} is not a number of at least 1 (the default ${COMPILE_CACHE_DEFAULT_GB} is used)`);
  }
  return { ...(url ? { url } : {}), gb, off: o.off === true, ...(problems.length ? { problem: problems.join('; ') } : {}) };
}

/**
 * The environment the CI runners and the daemon's agents carry (the four COMPILE_CACHE_ENV names), as pairs: the installed
 * sccache's path, the local folder, its cap and the server's address (empty when none). `off` gives the four names empty, so a
 * machine switched off loses what it had. Nothing at all while the sccache is not placed (its stamp does not check), so a
 * machine that has no cache changes no runner. Never throws.
 */
export function compileCacheEnv(
  root: string | undefined,
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
  d: { ready?: (root: string) => { ok: boolean; why: string }; why?: (why: string) => void } = {},
): [string, string][] {
  if (!root) return [];
  const s = compileCacheSetting(raw);
  if (s.problem) d.why?.(`compileCache: ${s.problem}`);
  const cargo = compileCacheCargoEnv(raw);
  if (cargo.problem) d.why?.(`compileCache: ${cargo.problem}`);
  if (s.off) return COMPILE_CACHE_ENV.map((k) => [k, '']);
  const r = (d.ready ?? ((x: string) => pinnedSccacheReady(x, platform)))(root);
  if (!r.ok) {
    d.why?.(`no sccache: ${r.why}`);
    return [];
  }
  const l = sccacheLayout(root, platform);
  return [['FF_SCCACHE', l.exe], ['FF_COMPILE_CACHE_DIR', l.cache], ['FF_COMPILE_CACHE_GB', String(s.gb)], ['FF_COMPILE_CACHE_URL', s.url ?? '']];
}

/**
 * The pairs a CI runner's file is written from (w8117): compileCacheEnv's, with FF_SCCACHE the daemon's own checked copy
 * (`own`: daemonOwnSccache, `<appDir>/tools/sccache-0.20.1`), never `<root>/tools/sccache-0.20.1`. A fenced worker on macOS and
 * Linux can write that folder, and a runner job runs the program it is given outside every fence, read-write on the shared
 * cache the slots read. The runners run as the daemon's own user (docs/ffu-sandboxes.md), so they can read `<appDir>`. While
 * the own copy is not placed: no pairs, so no file, and the runners build without the cache. The cleared pairs of `off` and
 * an empty list pass as they are; the slots keep compileCacheEnv's, checked whole by pinnedSccacheReady.
 */
export async function runnerPairs(pairs: [string, string][], own: () => string | undefined | Promise<string | undefined>): Promise<[string, string][]> {
  if (!pairs.some(([k, v]) => k === 'FF_SCCACHE' && v)) return pairs;
  const exe = await own();
  if (!exe) return [];
  return pairs.map(([k, v]) => (k === 'FF_SCCACHE' ? [k, exe] : [k, v]));
}

/**
 * w8297: on Linux, runnerPairs' pairs plus FF_COMPILE_CACHE_FENCE, the daemon's own ff-landlock.py (FF_LANDLOCK, in the app
 * folder, which no worker can write). ci-actions' rust-cache.sh runs the job's sccache server on the machine's folder, and its
 * stop step's copy and trim, in that fence, writing only that folder and the job's own (the copy and trim: a folder of the fence's
 * own): a link a worker planted in the folder under sharedLock off or warn (at CACHEDIR.TAG, at an entry folder, or swapped in
 * during the job) leads them outside the job nowhere. A
 * Linux runner given no fence does not use the machine's folder (rust-cache.sh fails closed). macOS: rust-cache.sh uses
 * /usr/bin/sandbox-exec, so no name is given. Windows: none (a worker at Low integrity cannot make such a link,
 * but can move in one a Medium process made in its folder, measured in CI, server/w8297LinkFence.test.ts; a route inside the
 * runner port's, which lothsahn accepted in w8219, which covers this (their words of 2026-12-04 and on w8290, recorded on w8297 on 2026-12-05): docs/ffu-sandboxes.md "The compile cache"). The cleared pairs of `off` get the name empty.
 */
export function withRunnerFence(pairs: [string, string][], platform: NodeJS.Platform, fence: string): [string, string][] {
  if (platform !== 'linux' || !pairs.length) return pairs;
  const on = pairs.some(([k, v]) => k === 'FF_SCCACHE' && v);
  return [...pairs, ['FF_COMPILE_CACHE_FENCE', on ? fence : '']];
}

/**
 * compileCacheEnv's pairs plus this runner's FF_SCCACHE_PORT (empty when the pairs are the cleared ones of `off`; left out when
 * no port could be given, so the runner's own stays); no pairs, no port. The port is the runner folder's entry of the machine's registry, allocated on first use.
 */
export function withRunnerPort(pairs: [string, string][], root: string, ports: PortRegistry, platform: NodeJS.Platform = process.platform): [string, string][] {
  if (!pairs.length) return pairs;
  const on = pairs.some(([k, v]) => k === 'FF_SCCACHE' && v);
  const port = on ? ports.port(runnerPortKey(root, platform)) : undefined;
  // no port to give (the registry cannot be read or is full): the runner keeps the one it has, rather than being told none
  return port === undefined && on ? pairs : [...pairs, ['FF_SCCACHE_PORT', port === undefined ? '' : String(port)]];
}

/** The slots' ports as the agents' environment carries them (FF_SCCACHE_SLOT_PORTS): `1:4701,2:4702`, a slot without one left out. */
export function slotPortsText(workerRoot: string, ids: readonly number[], ports: PortRegistry, platform: NodeJS.Platform = process.platform): string {
  return ids.flatMap((n) => {
    const p = ports.port(slotPortKey(workerRoot, `slot${n}`, platform));
    return p === undefined ? [] : [`${n}:${p}`];
  }).join(',');
}

/** What a process was given of it (FF_SCCACHE, FF_COMPILE_CACHE_*): empty or absent names are unset. */
export interface SlotCacheEnv {
  sccache?: string;
  dir?: string;
  gb?: number;
  url?: string;
  /** The slots' server ports by slot number (FF_SCCACHE_SLOT_PORTS; Windows only since w8066: elsewhere a slot server is on a UNIX socket). */
  ports?: Record<string, number>;
  /** The CARGO_* the slots export for CI's keys (FF_COMPILE_CACHE_CARGO_ENV, JSON; compileCacheCargoEnv); absent: ciCargoEnv. */
  cargoEnv?: Record<string, string>;
  /**
   * w8814: the machine shares its slots' compile caches (FFU_CACHE_SHARE_VAR "on", daemon.json `ffuCacheShare` "on"): `dir` is the
   * machine's one store for slots, every slot builds with one cargo home, and compileCacheLines exports no SCCACHE_BASEDIRS, no
   * cargo home remap and no remote level.
   */
  share?: boolean;
}

/**
 * w8814: what the daemon sets to "on" in its agents' environment and in its own runs of ffu-slot under daemon.json
 * `ffuCacheShare` "on". Not an FF_COMPILE_CACHE_* name: the daemon's run of a take drops those (runFfuSlotBrokered), and it must
 * know the mode to record the slot's cargo home.
 */
export const FFU_CACHE_SHARE_VAR = 'FF_FFU_CACHE_SHARE';
/**
 * w8814: the shared mode's folders under `<root>/cache` (a worker child, sharedLockPaths.ts WORKER_CACHE_CHILDREN): the one cargo
 * home every slot builds with, and the slots' one sccache store. Not `cache/sccache`: the CI runners' servers write that one with
 * base dirs, and each sccache server evicts what it finds in its folder to its own cap.
 */
export const FFU_SHARED_DIR = 'ffu-shared';
export const ffuSharedCargoHome = (root: string) => path.join(root, 'cache', FFU_SHARED_DIR, 'cargo');
export const ffuSharedSccacheDir = (root: string) => path.join(root, 'cache', FFU_SHARED_DIR, 'sccache');
/**
 * w8814: the shared store's cap in GiB when daemon.json's `compileCache.gb` is smaller. Measured on LothDesktop: the 10 GiB
 * store was full with four slots at 54 to 58 % hits; the shared store holds the dependencies once and each slot path's own
 * workspace crates.
 */
export const FFU_SHARED_MIN_GB = 40;

/** The name the daemon gives its agents the setting `cargoEnv` in (a JSON object): not a runner's, which the rust-cache action reads no such thing from. */
export const COMPILE_CACHE_CARGO_ENV_VAR = 'FF_COMPILE_CACHE_CARGO_ENV';

export function slotCacheEnv(env: NodeJS.ProcessEnv): SlotCacheEnv {
  const gb = Number(env.FF_COMPILE_CACHE_GB);
  const slotPorts: Record<string, number> = {};
  for (const m of (env.FF_SCCACHE_SLOT_PORTS ?? '').matchAll(/(?:^|,)\s*(\d+):(\d+)\s*(?=,|$)/g)) {
    const port = Number(m[2]);
    if (port >= 1 && port <= 65535) slotPorts[m[1]!] = port;
  }
  let cargoEnv: Record<string, string> | undefined;
  if (env[COMPILE_CACHE_CARGO_ENV_VAR]) {
    try {
      cargoEnv = compileCacheCargoEnv({ cargoEnv: JSON.parse(env[COMPILE_CACHE_CARGO_ENV_VAR]!) }).env;
    } catch {
      // not JSON: the default
    }
  }
  return {
    ...(env.FF_SCCACHE ? { sccache: env.FF_SCCACHE } : {}),
    ...(env.FF_COMPILE_CACHE_DIR ? { dir: env.FF_COMPILE_CACHE_DIR } : {}),
    ...(Number.isFinite(gb) && gb >= 1 ? { gb: Math.floor(gb) } : {}),
    ...(env.FF_COMPILE_CACHE_URL ? { url: env.FF_COMPILE_CACHE_URL } : {}),
    ...(Object.keys(slotPorts).length ? { ports: slotPorts } : {}),
    ...(cargoEnv ? { cargoEnv } : {}),
    ...(env[FFU_CACHE_SHARE_VAR] === 'on' ? { share: true } : {}),
  };
}

/**
 * The remote level's start-time probe, one try each, no retry (what ci-actions' rust-cache.sh does): `<url>/v1/health` within
 * `ms` (2xx), then a GET of `<url>/cache/<prefix>/.sccache_check` within `checkMs`, the file sccache itself reads to check a
 * WebDAV level (2xx or 404 is a working store). The slot's sccache runs with its own check of the level switched off (it runs
 * again after every miss, with no timeout), so this stands in for it, once. A real process of node's own, so `take` stays synchronous.
 */
export function probeCacheServer(url: string, ms = COMPILE_CACHE_PROBE_MS, checkMs = COMPILE_CACHE_CHECK_MS, prefix = COMPILE_CACHE_KEY_PREFIX): boolean {
  try {
    const script = `const get = (p, ms) => fetch(process.argv[1] + p, { signal: AbortSignal.timeout(ms) }).then((r) => r.status);
get('/v1/health', ${ms}).then((s) => (s >= 200 && s < 300 ? get('/cache/' + process.argv[2] + '/.sccache_check', ${checkMs}) : 0)).then((s) => process.exit((s >= 200 && s < 300) || s === 404 ? 0 : 1), () => process.exit(1));`;
    const r = spawnSync(process.execPath, ['-e', script, url, prefix], { timeout: ms + checkMs + 3000, windowsHide: true, stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Whether this process may write the machine's cache folder (w8290): not while the shared lock is in effect "on" (the folder is
 * locked then: Medium on Windows, denied by Seatbelt and Landlock). Asked by making and removing an empty folder of a fresh name
 * there, inside the taker's fence, which is what that fence allows its slot's server.
 */
export const writableDir = (dir: string): boolean => {
  try {
    // a plain mkdir of a random name, not mkdtemp: the folder is the machine's cache, not the system temp (w6000's census)
    const probe = path.join(dir, `.ff-write-probe-${process.pid}-${randomBytes(6).toString('hex')}`);
    fs.mkdirSync(probe);
    fs.rmdirSync(probe);
    return true;
  } catch {
    return false;
  }
};

/** Whether `dir` is a folder this process can read. */
export const readableDir = (dir: string): boolean => {
  try {
    fs.accessSync(dir, fs.constants.R_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The slot's SCCACHE_BASEDIRS: its checkout, its CARGO_HOME, and (w8324) the folder that holds its target when that folder is
 * named `target`, so its paths strip the way a CI checkout's `<checkout>/target` does (sccache strips the longest base dir, so
 * the checkout, inside that folder, still strips to its own relative paths). Measured on BEAST, a clean slot build against the
 * CI-seeded cache: 361 Rust hits / 68 misses without it, 400 / 29 with it.
 */
export function slotBasedirs(i: Pick<CompileCacheLinesInput, 'checkout' | 'cargoHome' | 'targetDir'>): string[] {
  const t = i.targetDir ? fwd(i.targetDir).replace(/\/+$/, '') : undefined;
  const holder = t && path.posix.basename(t) === 'target' ? path.posix.dirname(t) : undefined;
  return [i.checkout, ...(i.cargoHome ? [i.cargoHome] : []), ...(holder ? [holder] : [])].map(fwd);
}

export interface CompileCacheLinesInput {
  /** The slot's id (`slot3`): on Windows its number picks its port among env.ports. */
  slot: string;
  /** The slot's checkout, and the CARGO_HOME it builds with, as written in the other exports ('/'-separated). */
  checkout: string;
  cargoHome?: string;
  /**
   * w8324: the slot's CARGO_TARGET_DIR ('/'-separated). When its folder is named `target`, the folder that holds it is a base dir
   * too: CI builds with no CARGO_TARGET_DIR, so its target is `<checkout>/target`, inside its base dir, and the OUT_DIR paths of
   * build scripts (`<target>/<profile>/build/<crate>-<hash>/out`) strip to `target/...`. A slot's target sits beside its checkout
   * (`slotN/target`, outside it), so without this they kept the slot's own path and missed every CI entry that named one.
   */
  targetDir?: string;
  platform: NodeJS.Platform;
  /** w8433: the CPU (process.arch by default), which names the host target's RUSTFLAGS variable the remap goes in. */
  arch?: string;
  env: SlotCacheEnv;
  /** Tests: another probe, folder check, program check and server start. */
  probe?: (url: string) => boolean;
  dirOk?: (dir: string) => boolean;
  dirWritable?: (dir: string) => boolean;
  sccacheOk?: (exe: string) => boolean;
  start?: (exe: string, env: Record<string, string>) => boolean;
  stop?: (exe: string, at: SlotServerAddr) => void;
  mkdir?: (dir: string) => void;
  /**
   * The slot's own temp folder for its server (the server's TMPDIR, TMP and TEMP): inside the worker root, so it outlives the
   * session. The server outlives the session that started it, and the temp folder it inherited from that session (the agent's
   * own, deleted when it ends) is gone for the next holder's builds ("Failed to create temp dir").
   */
  tmp?: string;
  /** macOS: the worker root's socket folder (compileCachePorts.ts slotSocketRoot), where the slot server's socket goes (w8066). */
  sock?: string;
  /**
   * A `take`: a server on the slot's port is stopped first and a fresh one started, unless it is the same holder's own working
   * one (not `where`, which a build may be running under and which never stops one).
   */
  fresh?: boolean;
  /** The session taking the slot: a server it started itself, in the slot's temp folder, stays up across its re-takes. */
  holder?: string;
  /** Tests: another identity check of a server already up (default slotServerOk). */
  check?: (env: Record<string, string>) => boolean;
  say: (s: string) => void;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const fwd = (p: string) => p.replace(/\\/g, '/');

/**
 * w8066: where a slot's sccache server listens. On Windows its port (the registry's, FF_SCCACHE_SLOT_PORTS): the Low fence has no
 * network rule, so only Low agents run slot servers there (machine/daemon.ts slotEnv). On macOS and Linux a UNIX socket of its
 * holder's own, which the fence leaves its holder alone to reach: on macOS a path socket in the holder's own folder of the root's
 * socket folder, `<sock>/<tag>/<slot hash>.sock` (Seatbelt closes every other holder's folder, server/workerFence.ts
 * sccacheRules; compileCachePorts.ts slotSocketRoot); on Linux an abstract socket, the
 * literal `\x00` prefix sccache reads as one, which Landlock's abstract-socket scope refuses to every other domain
 * (machine/writeLock.ts). The TCP ports themselves are refused to fenced processes on both (compileCachePorts.ts fencedDenyTcpPorts).
 */
export type SlotServerAddr = { port: number } | { uds: string };

/** The longest path a macOS UNIX socket address holds (sun_path is 104 bytes with its NUL). */
const MAC_SOCKET_PATH_MAX = 103;

export function slotServerAddr(o: { platform: NodeJS.Platform; port?: number | undefined; tmp?: string | undefined; holder?: string | undefined; sock?: string | undefined }): SlotServerAddr | undefined {
  if (o.platform === 'win32') return o.port === undefined ? undefined : { port: o.port };
  if (!o.tmp || !o.holder) return undefined;
  const tag = slotServerTag(o.holder);
  const slot = createHash('sha256').update(fwd(o.tmp)).digest('hex').slice(0, 12);
  if (o.platform === 'linux') return { uds: `\\x00ffw-sccache-${slot}-${tag}` };
  if (!o.sock) return undefined;
  const p = `${fwd(o.sock)}/${tag}/${slot}.sock`;
  return Buffer.byteLength(p) <= MAC_SOCKET_PATH_MAX ? { uds: p } : undefined;
}

/** The variable that points sccache at `at`. */
export const addrPairs = (at: SlotServerAddr): [string, string][] => ('port' in at ? [['SCCACHE_SERVER_PORT', String(at.port)]] : [['SCCACHE_SERVER_UDS', at.uds]]);

/** `at` in a line a person reads. */
export const addrText = (at: SlotServerAddr) => ('port' in at ? `port ${at.port}` : at.uds.startsWith('\\x00') ? `abstract socket @${at.uds.slice(4)}` : `socket ${at.uds}`);

/** The sccache program's environment: the caller's over this process's, never both a port and a socket (sccache would take the socket). */
function serverEnv(env: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...env };
  if ('SCCACHE_SERVER_PORT' in env && !('SCCACHE_SERVER_UDS' in env)) delete out.SCCACHE_SERVER_UDS;
  if ('SCCACHE_SERVER_UDS' in env && !('SCCACHE_SERVER_PORT' in env)) delete out.SCCACHE_SERVER_PORT;
  return out;
}

/**
 * A hard cap on one run of the sccache program: killed (not asked) at `ms`, no pipe held open for the server it leaves
 * running (`ignore`), so a server that never answers costs the cap and no more.
 */
function runCapped(exe: string, args: string[], env: Record<string, string>, ms: number): boolean {
  try {
    const r = spawnSync(exe, args, { env: serverEnv(env), timeout: ms, killSignal: 'SIGKILL', windowsHide: true, stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** One run of the sccache program, capped as runCapped, with what it printed on stdout (undefined: it failed, timed out or could not run). */
function runCaptured(exe: string, args: string[], env: Record<string, string>, ms: number): string | undefined {
  try {
    const r = spawnSync(exe, args, { env: serverEnv(env), timeout: ms, killSignal: 'SIGKILL', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 1 << 20 });
    return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : undefined;
  } catch {
    return undefined;
  }
}

/** The pinned program's version, which a server must be to be this slot's (server/sccachePin.ts). */
const SERVER_VERSION = '0.20.1';

/** A path as sccache spells it (a Windows path in `cache_location` with its backslashes doubled, `basedirs` with a trailing slash) and as SCCACHE_DIR and SCCACHE_BASEDIRS do, to compare. */
const spell = (x: string, platform: NodeJS.Platform) => {
  const k = x.replace(/\\+/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
  return platform === 'win32' ? k.toLowerCase() : k;
};
const sameDir = (a: string, b: string, platform: NodeJS.Platform) => spell(a, platform) === spell(b, platform);

/** Whether the server's `basedirs` are the slot's SCCACHE_BASEDIRS (its checkout, CARGO_HOME and target's folder, so one slot's and no other's). */
function sameBasedirs(got: unknown, want: string | undefined, platform: NodeJS.Platform): boolean {
  // w8814: a shared-mode server has no base dirs, and one that has any is another mode's
  if (!want) return (got === undefined || got === null || (Array.isArray(got) && got.length === 0));
  if (!Array.isArray(got) || !got.every((x) => typeof x === 'string')) return false;
  const w = want.split(platform === 'win32' ? ';' : ':').filter(Boolean).map((x) => spell(x, platform)).sort();
  const g = (got as string[]).map((x) => spell(x, platform)).sort();
  return w.length > 0 && w.length === g.length && w.every((x, k) => x === g[k]);
}

/**
 * Whether the server on the port in `env` is this slot's: `--show-stats --stats-format=json` answered with a live server
 * (effective_cache_mode the one the slot's SCCACHE_LOCAL_RW_MODE asks for, "ReadWrite" or "ReadOnly": it is null when the program found no server and printed empty stats with exit 0), the
 * pinned version, and its place the slot's. On the local level alone that is cache_location, `Local disk: "<SCCACHE_DIR>"`. With
 * a remote level (the slot's conf file, SCCACHE_CONF, holds one) cache_location is only "Multi-level (2 levels)", which names no folder, so the
 * identity is the server's `basedirs` (sccache adds a trailing slash to each) against the slot's SCCACHE_BASEDIRS (its own
 * checkout, CARGO_HOME and, since w8324, its target's folder: a server of the slot's older list is refused, so `take` starts it again), on both paths: since w8290 a runner's server writes the same folder in the same mode, so only its basedirs (the
 * runner's checkout) tell it from the slot's. A server of the other mode (one from before w8290, or from before sharedLock
 * changed) is refused, so `take` starts the slot's again. A server of another place or another checkout is refused. `ms` caps it. Never throws.
 */
export function slotServerOk(exe: string, env: Record<string, string>, ms = 2000, platform: NodeJS.Platform = process.platform): boolean {
  return slotServerVerdict(runCaptured(exe, ['--show-stats', '--stats-format=json'], env, ms), env, platform);
}

function slotServerVerdict(out: string | undefined, env: Record<string, string>, platform: NodeJS.Platform): boolean {
  if (!out) return false;
  try {
    const j = JSON.parse(out.slice(out.indexOf('{'))) as { effective_cache_mode?: unknown; version?: unknown; cache_location?: unknown; basedirs?: unknown };
    // the mode `take` would start it with now (review w8290): after sharedLock goes on or off, a server of the other mode is
    // started again rather than reused (a READ_WRITE one whose fence no longer lets it write, or a READ_ONLY one that could)
    const mode = env.SCCACHE_LOCAL_RW_MODE === 'READ_ONLY' ? 'ReadOnly' : env.SCCACHE_LOCAL_RW_MODE === 'READ_WRITE' ? 'ReadWrite' : undefined;
    if ((j.effective_cache_mode !== 'ReadWrite' && j.effective_cache_mode !== 'ReadOnly') || (mode !== undefined && j.effective_cache_mode !== mode) || j.version !== SERVER_VERSION || typeof j.cache_location !== 'string') return false;
    if (!sameBasedirs(j.basedirs, env.SCCACHE_BASEDIRS, platform)) return false;
    if (confHasRemote(env.SCCACHE_CONF)) return /^Multi-level \(\d+ levels\)$/.test(j.cache_location);
    const at = /"(.*)"/s.exec(j.cache_location)?.[1];
    return !!env.SCCACHE_DIR && at !== undefined && sameDir(at, env.SCCACHE_DIR, platform);
  } catch {
    return false;
  }
}

/**
 * Whether an sccache server this slot can use is up on its port, starting it with the slot's environment when none is: the
 * start (its exit is not the answer: 2 when the port is taken, by the slot's own server of an earlier take or by something
 * else), then slotServerOk's check of whatever answers there. The start within COMPILE_CACHE_START_MS, the check within 2 s; a
 * listener that never answers costs the two caps and is said no to. Never throws.
 */
export function startSccacheServer(exe: string, env: Record<string, string>, ms = COMPILE_CACHE_START_MS): boolean {
  runCapped(exe, ['--start-server'], env, ms);
  return slotServerOk(exe, env, Math.min(ms, 2000));
}

/** Stops the server at `at` (capped; best effort: nothing runs there, or it does not stop, is no error). */
export function stopSccacheServer(exe: string, at: SlotServerAddr, ms = 3000): void {
  runCapped(exe, ['--stop-server'], Object.fromEntries(addrPairs(at)), ms);
}

/** The holder whose server the slot's temp folder's stamp names (`take` writes it), if any. */
export const SERVER_HOLDER_FILE = 'server-holder';
export const stampedHolder = (tmp: string | undefined) => (tmp ? readText(`${fwd(tmp)}/${SERVER_HOLDER_FILE}`)?.trim() || undefined : undefined);

/**
 * Stops slot `slot`'s server, when it can be found: `release`, a sweep and a fresh `take` (the next holder starts its own). On
 * Windows the slot's port; elsewhere the socket of the holder the stamp names (`holder` overrides it), which a fenced process
 * reaches only when it is its own: another holder's server ends by its idle timeout (SCCACHE_IDLE_TIMEOUT, 10 minutes).
 */
export function stopSlotServer(i: { slot: string; env: SlotCacheEnv; platform?: NodeJS.Platform; tmp?: string; sock?: string; holder?: string; sccacheOk?: (exe: string) => boolean; stop?: (exe: string, at: SlotServerAddr) => void }): void {
  const n = /^slot(\d+)$/.exec(i.slot)?.[1];
  const at = n === undefined ? undefined : slotServerAddr({ platform: i.platform ?? process.platform, port: i.env.ports?.[String(Number(n))], tmp: i.tmp, sock: i.sock, holder: i.holder ?? stampedHolder(i.tmp) });
  const { sccache } = i.env;
  if (at === undefined || !sccache || !(i.sccacheOk ?? ((p: string) => fs.existsSync(p)))(sccache)) return;
  (i.stop ?? stopSccacheServer)(sccache, at);
}

/**
 * The slot server's local level, as `take` starts it (`basedirs` is SCCACHE_BASEDIRS joined, `gb` daemon.json's cap). READ_WRITE
 * since w8290 where the slot may write the folder (READ_ONLY, cap 1000000G, where `sharedLock` on locks it): the slot writes
 * the machine's folder, as the runners do, and evicts to the cap. Several servers then write one
 * folder, which sccache 0.20.1 does not expect (each keeps its own index): an entry another server wrote after this one started
 * is a miss here, a read of one another server evicted is a miss, and the folder can pass the cap while several run, until
 * a slot server's eviction or a CI job's stop step trims it (measured on m5, 3 servers on one folder: 0 failed compiles, 0 panics).
 */
export function slotLocalPairs(dir: string, basedirs: string, at: SlotServerAddr, gb?: number, writable = true): [string, string][] {
  return [
    ['SCCACHE_DIR', fwd(dir)],
    ['SCCACHE_CACHE_SIZE', writable ? slotCacheSize(gb) : SLOT_READ_ONLY_CACHE_SIZE],
    ['SCCACHE_LOCAL_RW_MODE', writable ? 'READ_WRITE' : 'READ_ONLY'],
    // w8814: none in the shared mode, so every key holds the build's own absolute paths
    // w9265: when base dirs are active, hash CARGO_MANIFEST_DIR and CARGO_MANIFEST_PATH verbatim so crates that bake them
    // via env!() (e.g. sdl3-src, intel_tex_2) are never shared across different CARGO_HOME or checkout paths
    ...(basedirs ? [['SCCACHE_BASEDIRS', basedirs] as [string, string], ['SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS', SLOT_VERBATIM_ENV_DEPS] as [string, string]] : []),
    ...addrPairs(at),
    ['SCCACHE_IDLE_TIMEOUT', '600'],
    ['SCCACHE_ALLOW_INCREMENTAL', '1'],
    // a build goes on when the server's own I/O fails, as a plain build would; and when the server dies (sccache 0.20.1 panics in
    // eviction when a delete fails other than "not found", as on Windows when another process holds the file), its client compiles alone
    ['SCCACHE_IGNORE_SERVER_IO_ERROR', '1'],
    // w8218: no preprocessor (direct) mode. sccache 0.20.1 creates `<SCCACHE_DIR>/preprocessor` for it even when READ_ONLY, and
    // a Low-fenced worker (BEAST) may not create a folder in the Medium-labelled machine cache: every C/C++ compile (meshopt's
    // cc-rs step) failed with a cache error. Direct mode changes the C/C++ object key (by sccache's source, gcc/clang with -P, MSVC with
    // -EP, only when it is off), so the runners turn it off too (ffu's ci.yml and repeat.yml env, w8432): with it on there and
    // off here a clean BEAST slot hit 0 of ffu's 74 C/C++ objects (w8324). A test crate of ffu's three cc-rs crates, measured on
    // LothDesktop: writer on and reader off, 0 of 74; both off, 74 of 74 from another checkout, cargo home and target (a slot
    // against CI's own entries is w8432's check). Change both together. Rust keys do not read it (sccache's rust.rs hashes
    // CARGO_* and rustc's env-deps; the test crate's Rust hits were 19 of 23 either way). Every OS alike. Still off since
    // the slots write (w8290): turning it on would also need the preprocessor folder writable on every fence.
    ['SCCACHE_DIRECT', 'false'],
  ];
}

/** The file in a slot's temp folder the daemon's breaker writes when it took the remote level from the slot's server (compileCacheBreaker.ts). */
export const REMOTE_TRIPPED_FILE = 'remote-tripped';

/**
 * The slot's sccache conf file in its temp folder (SCCACHE_CONF): the one place the remote level is configured, so that whoever
 * starts the slot's server next, `take` or a build's own sccache client from the shell's environment, both inside the slot's fence,
 * reads what the file says then. The daemon's breaker never starts a server (it is not fenced): it rewrites this file local-only
 * and stops the server. sccache 0.20.1 rejects a conf file with a name it does not know, and takes the rest (SCCACHE_DIR and the
 * other variables) from the environment.
 */
export const SLOT_CONF_FILE = 'sccache.toml';

/** The conf file with no remote level. */
export const LOCAL_ONLY_CONF = '# w7864: the slot\'s sccache server uses the local disk level alone (no compile cache server, or the breaker took it away)\n';

/** The conf file with the remote level: READ_ONLY WebDAV at `<url>/cache`, the same key prefix as ci-actions' rust-cache.sh (the runners fill what this reads), after the disk level. */
export function remoteConf(url: string): string {
  // the endpoint has no trailing slash (sccache joins its own, and two make every request path /cache//<prefix>/...)
  return [
    '[cache.webdav]',
    `endpoint = ${JSON.stringify(`${url.replace(/\/+$/, '')}/cache`)}`,
    `key_prefix = ${JSON.stringify(COMPILE_CACHE_KEY_PREFIX)}`,
    'rw_mode = "READ_ONLY"',
    'disable_create_dir = true',
    '',
    '[cache.multilevel]',
    'chain = ["disk", "webdav"]',
    'write_error_policy = "ignore"',
    '',
  ].join('\n');
}

/** Whether the conf file at `file` configures a remote level. */
function confHasRemote(file: string | undefined): boolean {
  const t = file ? readText(file) : undefined;
  return t !== undefined && /^\[cache\.multilevel\]/m.test(t);
}

/** Writes `text` to `file` through a temp file in its folder and a rename (a server starting meanwhile reads the old file or the new, never half), only when it differs. */
export function writeConfFile(file: string, text: string): void {
  if (readText(file) === text) return;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * The `export` lines `ffu-slot take` adds so a slot's cargo builds go through the compile cache, the disk level READ_WRITE (w8290:
 * every build writes it; READ_ONLY where sharedLock on locks the folder) and the remote level READ_ONLY (only CI builds of merged main write that one): nothing when the sccache is not installed or the cache
 * is off (the environment says neither), and nothing, with one warning line, when the local folder is missing or unreadable, the
 * slot has no port, or no server can be had on it (a wrapper that cannot reach its server or open its cache would fail or hang
 * the build: a build with no RUSTC_WRAPPER is just a plain build). Where the cache is configured (a program, folder or server in
 * the environment) and it sets nothing up it says `unset` of everything it can set (RUSTC_WRAPPER, SCCACHE_*, the cargoEnv names);
 * where nothing is configured it prints nothing, as a machine without the cache always did. So a shell that took before and now fails keeps
 * no wrapper or port of an earlier take. The server is started here, with the lines' environment, so RUSTC_WRAPPER is printed
 * only when one is up and it is this slot's (startSccacheServer: the pinned version, the slot's folder and checkout). A `take`
 * leaves the server of its own holder's earlier take as it is (a stamp in the slot's temp folder) when it still answers as the
 * slot's, and stops any other first; `where` never stops one, except the one the breaker took the remote level from when the
 * remote server answers again (the marker file), which both start again with the level. The remote level is added only when its
 * server answers its health check and its store its check file, one try each; a server that is not there leaves the slot on
 * the local level alone, as before.
 *
 * SCCACHE_ALLOW_INCREMENTAL=1: since w11872 slots build non-sim dev/test crates incrementally via [profile.dev], and sccache
 * refuses every incremental compile (exit 1) unless it is told it may pass incremental units through while still caching the
 * non-incremental parts (registry dependencies and the sim crates).
 *
 * The CARGO_* variables of `cargoEnv` (default ciCargoEnv) are exported with the rest, only when the cache is
 * on: sccache hashes them, so a slot that does not have CI's never hits CI's entries.
 */
export function compileCacheLines(i: CompileCacheLinesInput): string[] {
  const { sccache, dir } = i.env;
  // w8814: the shared mode has no remote level (the cross-machine server's entries are keyed with base dirs) and no base dirs:
  // a key then holds the checkout's, the cargo home's and the target's absolute paths, so a build is served only what was
  // compiled from the same paths. The dependencies' paths are the same in every slot (one cargo home), so those are shared;
  // a workspace crate's and a build script's output are served only to the slot path that made them.
  const share = i.env.share === true;
  const url = share ? undefined : i.env.url;
  const cargo: Record<string, string> = { ...(i.env.cargoEnv ?? ciCargoEnv()) };
  // cargo splits the variable on whitespace, so a cargo home with a space would break every rustc call: not remapped (CI's step
  // skips it the same way)
  // w8433: every OS, after whatever the variable already has (CI's linker flag on Linux)
  const remapVar = cargoHomeRemapVar(i.platform, i.arch);
  if (!share && remapVar && i.cargoHome && !/\s/.test(i.cargoHome)) cargo[remapVar] = [cargo[remapVar], cargoHomeRemap(i.cargoHome)].filter(Boolean).join(' ');
  // A machine with no compile cache set (no program, folder or server in the environment: nothing was ever configured here) gets no
  // line at all, as before w7864; one that has it set and could not use it clears what an earlier take left in the shell.
  const configured = Boolean(sccache || dir || url);
  const none = (): string[] => !configured ? [] : [`unset RUSTC_WRAPPER ${[...SLOT_SCCACHE_NAMES, ...Object.keys(cargo), ...COMPILE_CACHE_CI_CARGO_NAMES.filter((k) => !(k in cargo)), ...(remapVar && !(remapVar in cargo) && !COMPILE_CACHE_CI_CARGO_NAMES.includes(remapVar) ? [remapVar] : [])].join(' ')}`];
  if (!sccache || !dir) return none();
  const n = /^slot(\d+)$/.exec(i.slot)?.[1];
  if (n === undefined) return none();
  if (!(i.sccacheOk ?? ((p: string) => fs.existsSync(p)))(sccache)) {
    i.say(`ffu-slot: the compile cache is off for this build: no sccache at ${fwd(sccache)}\n`);
    return none();
  }
  if (!(i.dirOk ?? readableDir)(dir)) {
    i.say(`ffu-slot: WARNING: the compile cache folder ${fwd(dir)} is missing or not readable: this build runs without the compile cache\n`);
    return none();
  }
  const at = slotServerAddr({ platform: i.platform, port: i.env.ports?.[String(Number(n))], tmp: i.tmp, sock: i.sock, holder: i.holder });
  if (at === undefined) {
    const why = i.platform === 'win32'
      ? `${i.slot} has no compile cache server port (the daemon gives them to the agents it starts)`
      : !i.holder || !i.tmp ? `${i.slot}'s compile cache server needs the session that takes it (FF_SESSION_ID) and the slot's temp folder`
      : !i.sock ? `${i.slot}'s compile cache server needs the worker root's socket folder` : `the socket path in ${fwd(i.sock)} is longer than ${MAC_SOCKET_PATH_MAX} bytes`;
    i.say(`ffu-slot: WARNING: ${why}: this build runs without the compile cache\n`);
    return none();
  }
  const sep = i.platform === 'win32' ? ';' : ':';
  const writable = (i.dirWritable ?? writableDir)(dir);
  if (!writable) i.say(`ffu-slot: the compile cache folder ${fwd(dir)} is not writable from this slot: this build reads it and writes nothing there\n`);
  const local = slotLocalPairs(dir, share ? '' : slotBasedirs(i).join(sep), at, share ? Math.max(i.env.gb ?? 0, FFU_SHARED_MIN_GB) : i.env.gb, writable);
  // The remote level lives in the slot's conf file (SLOT_CONF_FILE: remoteConf, the endpoint and the level order). What a conf file
  // cannot hold goes in the environment, with the remote level only: sccache's check of the level, a GET of <prefix>/.sccache_check
  // with no timeout, runs again after every miss, READ_ONLY too: a stalled server would hang the build, so it is off (the probe
  // stands in for it, once) and a read is given 2 s.
  let remote: [string, string][] = [];
  let remoteUp = false;
  if (url) {
    if ((i.probe ?? probeCacheServer)(url)) {
      remoteUp = true;
      remote = [
        ['SCCACHE_SKIP_CACHE_CHECK', 'true'],
        ['SCCACHE_CACHE_READ_TIMEOUT_SECS', COMPILE_CACHE_READ_TIMEOUT_SECS],
      ];
    } else i.say(`ffu-slot: the compile cache server ${url} did not answer: this build uses the local compile cache only\n`);
  }
  if (i.tmp) {
    try {
      (i.mkdir ?? ((d: string) => void fs.mkdirSync(d, { recursive: true })))(i.tmp);
    } catch {
      i.say(`ffu-slot: WARNING: the slot's compile cache temp folder ${fwd(i.tmp)} cannot be made: this build runs without the compile cache\n`);
      return none();
    }
  }
  // macOS: the holder's own folder in the root's socket folder (the daemon makes that one; the fence lets a holder make only its own).
  if ('uds' in at && !at.uds.startsWith('\\x00')) {
    try {
      (i.mkdir ?? ((d: string) => void fs.mkdirSync(d, { recursive: true })))(path.posix.dirname(at.uds));
    } catch {
      i.say(`ffu-slot: WARNING: the compile cache socket folder ${path.posix.dirname(at.uds)} cannot be made: this build runs without the compile cache\n`);
      return none();
    }
  }
  const stamp = i.tmp ? `${fwd(i.tmp)}/${SERVER_HOLDER_FILE}` : undefined;
  const marker = i.tmp ? `${fwd(i.tmp)}/${REMOTE_TRIPPED_FILE}` : undefined;
  const conf = i.tmp ? `${fwd(i.tmp)}/${SLOT_CONF_FILE}` : undefined;
  // a conf file needs the folder: with no temp folder (never in a real take) there is no remote level
  if (!conf) remoteUp = false;
  // the breaker took the remote level from this slot's server, and the remote server answers again: the server it left is local-only
  const tripped = marker !== undefined && readText(marker) !== undefined;
  // `where` leaves a server alone: one mid-compile would lose its compiles to a restart, and a `take` brings the level back. So
  // while the marker stands it prints the local level alone, which the server it finds there has.
  if (tripped && !i.fresh) remoteUp = false;
  if (!remoteUp) remote = [];
  const rearm = remoteUp && tripped;
  // On Windows whatever answers on the slot's port; elsewhere this holder's own socket (another holder's is not reachable from its fence)
  const stopHere = () => (i.stop ?? stopSccacheServer)(sccache, at);
  // One try with a set of pairs: a take that finds its own holder's server working (its stamp names this holder, in the
  // slot's permanent temp folder, and it answers as this slot's) leaves it be, since a re-take mid-build would kill the compiles
  // in flight; any other server on the port is stopped first, and a fresh one started with the slot's environment.
  const attempt = (pairs: [string, string][], force: boolean, withRemote: boolean): boolean => {
    const env: Record<string, string> = Object.fromEntries(pairs);
    if (i.tmp) env.TMPDIR = env.TMP = env.TEMP = i.tmp;
    if (conf) {
      try {
        writeConfFile(conf, withRemote && url ? remoteConf(url) : LOCAL_ONLY_CONF);
      } catch {
        return false;
      }
    }
    if (i.fresh || force) {
      const mine = !force && stamp !== undefined && i.holder !== undefined && readText(stamp) === i.holder;
      if (mine && (i.check ?? ((e: Record<string, string>) => slotServerOk(sccache, e, 2000, i.platform)))(env)) return true;
      stopHere();
    }
    if (!(i.start ?? startSccacheServer)(sccache, env)) return false;
    if (i.fresh && stamp !== undefined && i.holder !== undefined) {
      try {
        fs.writeFileSync(stamp, i.holder);
      } catch {
        // the next take then starts a fresh server: harmless
      }
    }
    return true;
  };
  const confPair: [string, string][] = conf ? [['SCCACHE_CONF', conf]] : [];
  let pairs = [...local, ...confPair, ...remote];
  let ok = attempt(pairs, rearm, remoteUp);
  if (ok && rearm && marker) {
    try {
      fs.rmSync(marker, { force: true });
    } catch {
      // the next take brings the level back again: harmless
    }
  }
  if (!ok && remoteUp) {
    // a server that is not this slot's with the remote level (or one that would not start with it): the local level alone, once
    pairs = [...local, ...confPair];
    i.say(`ffu-slot: the compile cache server ${url} could not be used by this slot's sccache: this build uses the local compile cache only\n`);
    ok = attempt(pairs, false, false);
  }
  if (!ok) {
    i.say(`ffu-slot: WARNING: no sccache server could be had on ${addrText(at)} within ${COMPILE_CACHE_START_MS / 1000} s: this build runs without the compile cache\n`);
    return none();
  }
  // w8814: what the other mode exports and this one does not, cleared from a shell that took a slot before the mode changed
  const exported = new Set([...pairs.map(([k]) => k), ...Object.keys(cargo)]);
  const gone = ['SCCACHE_BASEDIRS', 'SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS', ...(remapVar ? [remapVar] : [])].filter((k) => share && !exported.has(k));
  return [...(gone.length ? [`unset ${gone.join(' ')}`] : []), `export RUSTC_WRAPPER=${shq(fwd(sccache))}`, ...[...pairs, ...Object.entries(cargo)].map(([k, v]) => `export ${k}=${/^[\w.,=-]+$/.test(v) ? v : shq(v)}`)];
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** w8066: the daemon.json fields that say whether a machine fences its sandbox workers. */
export type FenceCfg = { workerFence?: 'seatbelt'; writeLock?: boolean; workerIntegrity?: 'low' };

/** w8066: whether daemon.json fences this machine's sandbox workers (Seatbelt on macOS, Landlock on Linux, Low integrity on Windows). */
export function fencesWorkers(platform: NodeJS.Platform, cfg: FenceCfg): boolean {
  if (platform === 'darwin') return cfg.workerFence === 'seatbelt';
  if (platform === 'linux') return !!cfg.writeLock;
  if (platform === 'win32') return cfg.workerIntegrity === 'low';
  return false;
}

/**
 * w8066: whether an agent gets the compile cache's env. On a machine that fences its workers only fenced ones do: a slot
 * server an unfenced agent started runs, with that agent's rights, whatever compiler path a client names, and the fences
 * leave loopback open to it.
 */
export function compileCacheReach(o: { fences: boolean; sandbox: boolean }): boolean {
  return !o.fences || o.sandbox;
}

/**
 * w8066: whether the CI runners may have their compile cache file (runnerCacheFile.ts). A runner's server listens on TCP and
 * runs unfenced; a fenced worker must be unable to reach it. macOS: Seatbelt denies the server ports (workerFence.ts
 * sccacheRules). Linux: Landlock denies them from ABI 4 (ff-landlock.py --deny-tcp), so an older kernel gets no file.
 * Windows: Low integrity has no port rule, so a Low worker can reach a runner's server; lothsahn accepted that risk (w8219,
 * 2026-12-04: "Do neither. Close this as an accepted risk and enable the cache on windows"), so Windows keeps its file.
 */
export function runnerCacheSafe(o: { platform: NodeJS.Platform; cfg: FenceCfg; landlockAbi: () => number }): boolean {
  if (!fencesWorkers(o.platform, o.cfg)) return true;
  if (o.platform === 'win32') return true; // w8219: an accepted risk, see above
  if (o.platform === 'linux') return o.landlockAbi() >= 4;
  return true;
}
