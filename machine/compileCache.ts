import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pinnedSccacheReady, sccacheLayout } from '../server/agentSccache.ts';
import { runnerPortKey, slotPortKey, type PortRegistry } from './compileCachePorts.ts';

/**
 * The shared Rust compile cache of the ffu builds (w7864, docs/ffu-sandboxes.md "The compile cache"): sccache with a local
 * disk level at `<root>/cache/sccache` and, when a LAN cache server is configured and answers, a WebDAV level behind it.
 * Only CI builds of merged main write; every other build only reads (lothsahn's rule), so the slots here are READ_ONLY on both
 * levels, always.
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
 * What a slot's sccache says its disk cache may hold. A READ_ONLY server never evicts, but one whose cap is below the folder's
 * size tries to make room at its start and panics when it cannot delete (sccache's lru_mod.rs make_space), and the folder is
 * the runners', written by others up to their own cap and not deletable here. So the slot's cap is far above anything that
 * folder can reach (daemon.json's gb is at most 100000): 1000000G, measured to start and hit on a folder it cannot write.
 */
export const SLOT_CACHE_SIZE = '1000000G';
/** `take` gives the server this long to start (and, when a server answers already, this long to answer): the whole take stays quick whatever is on the port. */
export const COMPILE_CACHE_START_MS = 4000;
/** `take` waits this long for the server's /v1/health, once: a slot never waits on a cache that is not there. */
export const COMPILE_CACHE_PROBE_MS = 1000;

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
 * compileCacheEnv's pairs plus this runner's FF_SCCACHE_PORT (empty when the pairs are the cleared ones of `off`, or no port
 * could be given); no pairs, no port. The port is the runner folder's entry of the machine's registry, allocated on first use.
 */
export function withRunnerPort(pairs: [string, string][], root: string, ports: PortRegistry, platform: NodeJS.Platform = process.platform): [string, string][] {
  if (!pairs.length) return pairs;
  const on = pairs.some(([k, v]) => k === 'FF_SCCACHE' && v);
  const port = on ? ports.port(runnerPortKey(root, platform)) : undefined;
  return [...pairs, ['FF_SCCACHE_PORT', port === undefined ? '' : String(port)]];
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
  /** The slots' server ports by slot number (FF_SCCACHE_SLOT_PORTS). */
  ports?: Record<string, number>;
}

export function slotCacheEnv(env: NodeJS.ProcessEnv): SlotCacheEnv {
  const gb = Number(env.FF_COMPILE_CACHE_GB);
  const slotPorts: Record<string, number> = {};
  for (const m of (env.FF_SCCACHE_SLOT_PORTS ?? '').matchAll(/(?:^|,)\s*(\d+):(\d+)\s*(?=,|$)/g)) {
    const port = Number(m[2]);
    if (port >= 1 && port <= 65535) slotPorts[m[1]!] = port;
  }
  return {
    ...(env.FF_SCCACHE ? { sccache: env.FF_SCCACHE } : {}),
    ...(env.FF_COMPILE_CACHE_DIR ? { dir: env.FF_COMPILE_CACHE_DIR } : {}),
    ...(Number.isFinite(gb) && gb >= 1 ? { gb: Math.floor(gb) } : {}),
    ...(env.FF_COMPILE_CACHE_URL ? { url: env.FF_COMPILE_CACHE_URL } : {}),
    ...(Object.keys(slotPorts).length ? { ports: slotPorts } : {}),
  };
}

/** One try at `<url>/v1/health`, answered within COMPILE_CACHE_PROBE_MS: whether it said 2xx. A real process of node's own, so `take` stays synchronous. */
export function probeCacheServer(url: string, ms = COMPILE_CACHE_PROBE_MS): boolean {
  try {
    const script = `fetch(process.argv[1] + '/v1/health', { signal: AbortSignal.timeout(${ms}) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));`;
    const r = spawnSync(process.execPath, ['-e', script, url], { timeout: ms + 3000, windowsHide: true, stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** Whether `dir` is a folder this process can read. */
export const readableDir = (dir: string): boolean => {
  try {
    fs.accessSync(dir, fs.constants.R_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

export interface CompileCacheLinesInput {
  /** The slot's id (`slot3`): its number picks its port among env.ports. */
  slot: string;
  /** The slot's checkout, and the CARGO_HOME it builds with, as written in the other exports ('/'-separated). */
  checkout: string;
  cargoHome?: string;
  platform: NodeJS.Platform;
  env: SlotCacheEnv;
  /** Tests: another probe, folder check, program check and server start. */
  probe?: (url: string) => boolean;
  dirOk?: (dir: string) => boolean;
  sccacheOk?: (exe: string) => boolean;
  start?: (exe: string, env: Record<string, string>) => boolean;
  say: (s: string) => void;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const fwd = (p: string) => p.replace(/\\/g, '/');

/**
 * A hard cap on one run of the sccache program: killed (not asked) at `ms`, no pipe held open for the server it leaves
 * running (`ignore`), so a server that never answers costs the cap and no more.
 */
function runCapped(exe: string, args: string[], env: Record<string, string>, ms: number): boolean {
  try {
    const r = spawnSync(exe, args, { env: { ...process.env, ...env }, timeout: ms, killSignal: 'SIGKILL', windowsHide: true, stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Whether an sccache server this slot can use is up on its port, starting it with the slot's environment when none is: the
 * start (exit 0), else, when the port is taken ("Address in use": the slot's own server from an earlier take, or something
 * else), a stats request that the server there answers. The start within COMPILE_CACHE_START_MS, the request within 2 s; a
 * listener that never answers is waited on for that long, then killed and said no to. Never throws.
 */
export function startSccacheServer(exe: string, env: Record<string, string>, ms = COMPILE_CACHE_START_MS): boolean {
  return runCapped(exe, ['--start-server'], env, ms) || runCapped(exe, ['--show-stats'], env, Math.min(ms, 2000));
}

/**
 * The `export` lines `ffu-slot take` adds so a slot's cargo builds go through the compile cache, READ_ONLY on both levels
 * ("Only CI builds of merged main may write; everything else only reads"): nothing when the sccache is not installed or the cache
 * is off (the environment says neither), and nothing, with one warning line, when the local folder is missing or unreadable, the
 * slot has no port, or no server can be had on it (a wrapper that cannot reach its server or open its cache would fail or hang
 * the build: a build with no RUSTC_WRAPPER is just a plain build). The server is started here, with the lines' environment, so
 * RUSTC_WRAPPER is printed only when one is up. The remote level is added only when its server answers its health check, one
 * try within a second; a server that is not there leaves the slot on the local level alone, as before.
 *
 * SCCACHE_ALLOW_INCREMENTAL=1: the slot's lines set CARGO_INCREMENTAL=0, but the docs tell a worker to export 1 for a quick
 * edit loop, and sccache then refuses every compile (exit 1) unless it is told it may carry on with the non-incremental parts.
 */
export function compileCacheLines(i: CompileCacheLinesInput): string[] {
  const { sccache, dir, url } = i.env;
  if (!sccache || !dir) return [];
  const n = /^slot(\d+)$/.exec(i.slot)?.[1];
  if (n === undefined) return [];
  if (!(i.sccacheOk ?? ((p: string) => fs.existsSync(p)))(sccache)) {
    i.say(`ffu-slot: the compile cache is off for this build: no sccache at ${fwd(sccache)}\n`);
    return [];
  }
  if (!(i.dirOk ?? readableDir)(dir)) {
    i.say(`ffu-slot: WARNING: the compile cache folder ${fwd(dir)} is missing or not readable: this build runs without the compile cache\n`);
    return [];
  }
  const port = i.env.ports?.[String(Number(n))];
  if (port === undefined) {
    i.say(`ffu-slot: WARNING: ${i.slot} has no compile cache server port (the daemon gives them to the agents it starts): this build runs without the compile cache\n`);
    return [];
  }
  const sep = i.platform === 'win32' ? ';' : ':';
  const pairs: [string, string][] = [
    ['SCCACHE_DIR', fwd(dir)],
    ['SCCACHE_CACHE_SIZE', SLOT_CACHE_SIZE],
    ['SCCACHE_LOCAL_RW_MODE', 'READ_ONLY'],
    ['SCCACHE_BASEDIRS', [i.checkout, ...(i.cargoHome ? [i.cargoHome] : [])].map(fwd).join(sep)],
    ['SCCACHE_SERVER_PORT', String(port)],
    ['SCCACHE_IDLE_TIMEOUT', '600'],
    ['SCCACHE_ALLOW_INCREMENTAL', '1'],
  ];
  if (url) {
    if ((i.probe ?? probeCacheServer)(url)) {
      pairs.push(
        ['SCCACHE_MULTILEVEL_CHAIN', 'disk,webdav'],
        ['SCCACHE_WEBDAV_ENDPOINT', `${url.replace(/\/+$/, '')}/cache/`],
        ['SCCACHE_WEBDAV_RW_MODE', 'READ_ONLY'],
        ['SCCACHE_WEBDAV_KEY_PREFIX', COMPILE_CACHE_KEY_PREFIX],
        ['SCCACHE_WEBDAV_DISABLE_CREATE_DIR', 'true'],
        ['SCCACHE_MULTILEVEL_WRITE_ERROR_POLICY', 'ignore'],
      );
    } else i.say(`ffu-slot: the compile cache server ${url} did not answer: this build uses the local compile cache only\n`);
  }
  if (!(i.start ?? startSccacheServer)(sccache, Object.fromEntries(pairs))) {
    i.say(`ffu-slot: WARNING: no sccache server could be had on port ${port} within ${COMPILE_CACHE_START_MS / 1000} s: this build runs without the compile cache\n`);
    return [];
  }
  return [`export RUSTC_WRAPPER=${shq(fwd(sccache))}`, ...pairs.map(([k, v]) => `export ${k}=${/^[\w.,=-]+$/.test(v) ? v : shq(v)}`)];
}
