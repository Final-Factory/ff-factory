import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pinnedSccacheReady, sccacheLayout } from '../server/agentSccache.ts';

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
/**
 * A slot's sccache server listens on this + the slot's number: one server per slot, never one shared by two builds. The CI
 * runners' servers are below it (RUNNER_PORT_BASE .. +RUNNER_PORT_SPAN), so no runner and no slot on a machine share a port.
 */
export const COMPILE_CACHE_PORT_BASE = 4600;
/** A CI runner's sccache server port is this + the runner's place among the machine's runners (FF_SCCACHE_PORT). */
export const RUNNER_PORT_BASE = 4300;
/** How many runners get a port of their own (4300..4399); the 101st and later get none and share nothing. */
export const RUNNER_PORT_SPAN = 100;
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

const rootKey = (r: string, platform: NodeJS.Platform) => {
  const k = r.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? k.toLowerCase() : k;
};

/**
 * The sccache server port of the runner at `root` among the machine's runners `roots`: RUNNER_PORT_BASE + its place in their
 * sorted list, so two runners on one machine never share one, and it follows no name's spelling. A runner added or removed
 * moves the ports after it, which reaches a running listener as any other changed value does (an idle heal). undefined: not
 * among them, or past RUNNER_PORT_SPAN.
 */
export function runnerSccachePort(root: string, roots: readonly string[], platform: NodeJS.Platform = process.platform): number | undefined {
  const all = [...new Set(roots.map((r) => rootKey(r, platform)))].sort();
  const i = all.indexOf(rootKey(root, platform));
  return i < 0 || i >= RUNNER_PORT_SPAN ? undefined : RUNNER_PORT_BASE + i;
}

/**
 * compileCacheEnv's pairs plus this runner's FF_SCCACHE_PORT (empty when the pairs are the cleared ones of `off`, or the runner
 * has no port); no pairs, no port.
 */
export function withRunnerPort(pairs: [string, string][], root: string, roots: readonly string[], platform: NodeJS.Platform = process.platform): [string, string][] {
  if (!pairs.length) return pairs;
  const on = pairs.some(([k, v]) => k === 'FF_SCCACHE' && v);
  const port = on ? runnerSccachePort(root, roots, platform) : undefined;
  return [...pairs, ['FF_SCCACHE_PORT', port === undefined ? '' : String(port)]];
}

/** What a process was given of it (FF_SCCACHE, FF_COMPILE_CACHE_*): empty or absent names are unset. */
export interface SlotCacheEnv {
  sccache?: string;
  dir?: string;
  gb?: number;
  url?: string;
}

export function slotCacheEnv(env: NodeJS.ProcessEnv): SlotCacheEnv {
  const gb = Number(env.FF_COMPILE_CACHE_GB);
  return {
    ...(env.FF_SCCACHE ? { sccache: env.FF_SCCACHE } : {}),
    ...(env.FF_COMPILE_CACHE_DIR ? { dir: env.FF_COMPILE_CACHE_DIR } : {}),
    ...(Number.isFinite(gb) && gb >= 1 ? { gb: Math.floor(gb) } : {}),
    ...(env.FF_COMPILE_CACHE_URL ? { url: env.FF_COMPILE_CACHE_URL } : {}),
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
  /** The slot's id (`slot3`): its number is the port's. */
  slot: string;
  /** The slot's checkout, and the CARGO_HOME it builds with, as written in the other exports ('/'-separated). */
  checkout: string;
  cargoHome?: string;
  platform: NodeJS.Platform;
  env: SlotCacheEnv;
  /** Tests: another probe, folder check and the program check. */
  probe?: (url: string) => boolean;
  dirOk?: (dir: string) => boolean;
  sccacheOk?: (exe: string) => boolean;
  say: (s: string) => void;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const fwd = (p: string) => p.replace(/\\/g, '/');

/**
 * The `export` lines `ffu-slot take` adds so a slot's cargo builds go through the compile cache, READ_ONLY on both levels
 * ("Only CI builds of merged main may write; everything else only reads"): nothing when the sccache is not installed or the cache
 * is off (the environment says neither), and nothing, with one warning line, when the local folder is missing or unreadable (a
 * wrapper that cannot open its cache would fail the build). The remote level is added only when the server answers its health
 * check, one try within a second; a server that is not there leaves the slot on the local level alone, as before.
 */
export function compileCacheLines(i: CompileCacheLinesInput): string[] {
  const { sccache, dir, gb, url } = i.env;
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
  const sep = i.platform === 'win32' ? ';' : ':';
  const lines = [
    `export RUSTC_WRAPPER=${shq(fwd(sccache))}`,
    `export SCCACHE_DIR=${shq(fwd(dir))}`,
    `export SCCACHE_CACHE_SIZE=${shq(`${gb ?? COMPILE_CACHE_DEFAULT_GB}G`)}`,
    'export SCCACHE_LOCAL_RW_MODE=READ_ONLY',
    `export SCCACHE_BASEDIRS=${shq([i.checkout, ...(i.cargoHome ? [i.cargoHome] : [])].map(fwd).join(sep))}`,
    `export SCCACHE_SERVER_PORT=${COMPILE_CACHE_PORT_BASE + Number(n)}`,
    'export SCCACHE_IDLE_TIMEOUT=600',
  ];
  if (url) {
    if ((i.probe ?? probeCacheServer)(url)) {
      lines.push(
        'export SCCACHE_MULTILEVEL_CHAIN=disk,webdav',
        `export SCCACHE_WEBDAV_ENDPOINT=${shq(`${url.replace(/\/+$/, '')}/cache/`)}`,
        'export SCCACHE_WEBDAV_RW_MODE=READ_ONLY',
        `export SCCACHE_WEBDAV_KEY_PREFIX=${COMPILE_CACHE_KEY_PREFIX}`,
        'export SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true',
        'export SCCACHE_MULTILEVEL_WRITE_ERROR_POLICY=ignore',
      );
    } else i.say(`ffu-slot: the compile cache server ${url} did not answer: this build uses the local compile cache only\n`);
  }
  return lines;
}
