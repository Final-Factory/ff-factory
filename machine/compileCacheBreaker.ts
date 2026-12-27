import http from 'node:http';
import net from 'node:net';
import { pinnedOps } from '../server/fsLink.ts';
import { addrPairs, COMPILE_CACHE_KEY_PREFIX, LOCAL_ONLY_CONF, REMOTE_TRIPPED_FILE, SLOT_CONF_FILE, type SlotServerAddr } from './compileCache.ts';
import { fencedPlayer, type PlayerFence } from './playerFence.ts';
import { daemonSccacheLayout } from '../server/agentSccache.ts';
import { startCheck } from '../server/startChecks.ts';
import { execFileOffThread } from '../server/spawnThread.ts';

/**
 * The compile cache's breaker (w7864; ci-actions' rust-cache.sh has one for the runners). A slot's sccache server with the remote
 * level (the slot's conf file, SCCACHE_CONF, ffu-slot take) reads the LAN cache server on every miss, and a cache server that accepts and
 * never answers holds each of those reads for its timeout (measured: a 5-crate chain 25.6 s against 0.76 s healthy and 0.22 s with
 * no cache), whatever the take found when it started. The daemon knows where the slots' servers listen (their ports on Windows, their holders' sockets elsewhere, w8066), so it watches: every 5 s, while
 * any slot's server has the remote level, it asks `<url>/v1/health` and then the store, `<url>/cache/<prefix>/.sccache_check` (each: connect 1 s, total 2 s; any HTTP code from the store answers); after two failures in a row it
 * takes the remote level from each such slot: it rewrites the slot's conf file with the local level alone, stops the slot's server and
 * leaves the marker file REMOTE_TRIPPED_FILE in the slot's temp folder. It never starts a server: the daemon is not inside the
 * fence the agents and their builds run in, and a server it started would run the slot's rustc and proc-macros outside it. The
 * slot's next server is started by its own client (the build's sccache, or `ffu-slot take`/`where`, inside the fence) and reads the
 * conf file, so it comes up on the local level alone, whatever webdav the shell once knew. It keeps doing so while the cache server
 * stays down (a server that came up with the remote level again is seen at the next look and taken from again). The remote level
 * comes back only at the next `take` after the cache server answers again (compileCacheLines finds the marker and writes the
 * remote conf). One log line per trip.
 *
 * The program it runs (w8105) is only the daemon's private copy, `<appDir>/tools/sccache-0.20.1` (server/agentSccache.ts
 * daemonSccacheReady: unpacked from the SHA-256-checked archive in the daemon's own folder, which no fenced worker writes),
 * never `<root>/tools/sccache-0.20.1`, which a fenced worker may replace and restamp on macOS and Linux. It runs it with two
 * argument lists only (`--show-stats --stats-format=json`, `--stop-server`), inside the player fence (machine/playerFence.ts:
 * Seatbelt, Landlock) with no folder opened to writes, where that fence runs (Windows: as it is), and with an environment of
 * PATH, the home and temp variables and SCCACHE_SERVER_PORT only (sccacheRunEnv). Until an update places that copy, or where
 * the fence cannot run, the breaker is off, with one log line.
 *
 * Everything on this path that waits is asynchronous (execFile/spawn with timeouts): the daemon's event loop is never held. The
 * slot's files are written with a few synchronous calls on a folder checked to be its own (pinnedOps: w8106).
 *
 * Nothing here decides a build's result: a server stopped loses its in-memory state and the compiles in flight on it fail
 * their request, which the client (SCCACHE_IGNORE_SERVER_IO_ERROR) runs plainly.
 */

export const BREAKER_EVERY_MS = 5000;
export const BREAKER_FAILS = 2;
export const BREAKER_CONNECT_MS = 1000;
export const BREAKER_TOTAL_MS = 2000;

export interface BreakerSlot {
  id: string;
  /** Where its server listens (compileCache.ts slotServerAddr): the port on Windows, its holder's socket elsewhere (w8066). */
  at: SlotServerAddr;
  /** The slot's checkout: the server is the slot's when its base dirs hold it. */
  checkout: string;
  /** The slot's own temp folder for its server (`<slot>/sccache-tmp`). */
  tmp: string;
}

export interface BreakerDeps {
  /** The cache server's address now (daemon.json compileCache.url); none: nothing to watch. */
  url: () => string | undefined | Promise<string | undefined>;
  slots: () => BreakerSlot[];
  /** What runs on the slot's port: undefined when nothing, or nothing of this slot's; `remote` when it has the remote level. */
  inspect: (s: BreakerSlot) => Promise<{ remote: boolean } | undefined>;
  health: (url: string) => Promise<boolean>;
  /** Takes the remote level from the slot: its conf file local-only, its server stopped (never started again here), the marker left; false when the server is still up. */
  dropRemote: (s: BreakerSlot) => Promise<boolean>;
  log: (line: string) => void;
  now?: () => number;
}

export class CacheBreaker {
  private fails = 0;
  private lastLook = -Infinity;
  private busy = false;
  private said = new Set<string>();
  private readonly d: BreakerDeps;
  constructor(d: BreakerDeps) {
    this.d = d;
  }

  /** Consecutive failed health checks (tests). */
  get failures(): number {
    return this.fails;
  }

  /** One look; never throws, and a look still running is not started again. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.look();
    } catch (e) {
      this.said.has('look') || (this.said.add('look'), this.d.log(`compile cache breaker: ${(e as Error).message} (w7864)`));
    } finally {
      this.busy = false;
    }
  }

  private async look(): Promise<void> {
    const now = (this.d.now ?? Date.now)();
    const url = await this.d.url();
    if (!url) {
      this.fails = 0;
      return;
    }
    const remote: BreakerSlot[] = [];
    for (const slot of this.d.slots()) {
      if ((await this.d.inspect(slot))?.remote) remote.push(slot);
    }
    if (!remote.length) return; // nothing is reading the cache server: its health is nobody's business here
    // a failure from a long time back is not one of two in a row
    if (now - this.lastLook > BREAKER_EVERY_MS * 4) this.fails = 0;
    this.lastLook = now;
    if (await this.d.health(url)) {
      this.fails = 0;
      this.said.clear();
      return;
    }
    this.fails++;
    if (this.fails < BREAKER_FAILS) return;
    const done: string[] = [];
    for (const slot of remote) {
      if (await this.d.dropRemote(slot)) done.push(slot.id);
      else if (!this.said.has(slot.id)) {
        this.said.add(slot.id);
        this.d.log(`compile cache breaker: ${slot.id}: could not stop its server to take the remote level from it (w7864)`);
      }
    }
    if (done.length) this.d.log(`compile cache breaker: ${url} did not answer ${this.fails} health checks in a row: ${done.join(', ')} on the local level alone until the next ffu-slot take after it answers (w7864)`);
  }
}

/** The HTTP status of a GET (connect within `connectMs`, the whole answer within `totalMs`); undefined on a timeout, a refusal or any error. Never throws, never hangs. */
function httpStatus(target: string, connectMs: number, totalMs: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    let done = false;
    let req: http.ClientRequest | undefined;
    const timers: NodeJS.Timeout[] = [];
    const end = (code: number | undefined) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      req?.destroy();
      resolve(code);
    };
    try {
      req = http.get(target, { agent: false }, (res) => {
        res.resume();
        end(res.statusCode ?? undefined);
      });
      req.on('error', () => end(undefined));
      timers.push(setTimeout(() => end(undefined), totalMs));
      req.on('socket', (sock) => {
        if (!sock.connecting) return;
        const t = setTimeout(() => end(undefined), connectMs);
        timers.push(t);
        sock.once('connect', () => clearTimeout(t));
      });
    } catch {
      end(undefined);
    }
  });
}

/**
 * The cache server answers: `<url>/v1/health` is 2xx, and then the store the slots' servers read, a GET of
 * `<url>/cache/<prefix>/.sccache_check` (the very request sccache's own check makes), gets an HTTP answer of any code (a 404
 * is a store that works and has no such file; only a timeout or a refusal fails). A health endpoint can be up while the store
 * behind it is stalled, and the store is what a compile waits on. Each request: connect within `connectMs`, the answer within
 * `totalMs`. Never throws, never hangs.
 */
export async function healthAnswers(url: string, connectMs = BREAKER_CONNECT_MS, totalMs = BREAKER_TOTAL_MS): Promise<boolean> {
  const base = url.replace(/\/+$/, '');
  const h = await httpStatus(`${base}/v1/health`, connectMs, totalMs);
  if (h === undefined || h < 200 || h >= 300) return false;
  return (await httpStatus(`${base}/cache/${COMPILE_CACHE_KEY_PREFIX}/.sccache_check`, connectMs, totalMs)) !== undefined;
}

/**
 * Whether something listens at `at`, 127.0.0.1:<port> or the socket (an abstract one's `\x00` prefix is node's leading NUL), as
 * sccache would reach it (the program asked for stats with no server there prints empty stats; this saves the spawn).
 */
export function listening(at: SlotServerAddr | number, ms = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const a = typeof at === 'number' ? { port: at } : at;
    const s = 'port' in a ? net.connect({ port: a.port, host: '127.0.0.1' }) : net.connect({ path: a.uds.startsWith('\\x00') ? `\0${a.uds.slice(4)}` : a.uds });
    const end = (ok: boolean) => {
      clearTimeout(t);
      s.destroy();
      resolve(ok);
    };
    const t = setTimeout(() => end(false), ms);
    s.once('connect', () => end(true));
    s.once('error', () => end(false));
  });
}

const trim = (p: string) => p.replace(/(?<=.)[\\/]+$/, '');

/** The only variables the daemon's sccache runs get from the daemon's environment (w8105); the server's address is added (a port, or its socket: w8066). */
export const SCCACHE_RUN_ENV_NAMES: Readonly<Record<'posix' | 'win32', readonly string[]>> = {
  posix: ['PATH', 'HOME', 'TMPDIR'],
  // SystemRoot: a Windows program without it cannot start Winsock, and the client talks to its server over TCP
  win32: ['PATH', 'SystemRoot', 'USERPROFILE', 'TEMP', 'TMP'],
};

/** The environment of one sccache run of the daemon's: the names above from `from` (process.env), and the server's address. */
export function sccacheRunEnv(at: SlotServerAddr | number, platform: NodeJS.Platform = process.platform, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const n of SCCACHE_RUN_ENV_NAMES[platform === 'win32' ? 'win32' : 'posix']) {
    const v = from[n];
    if (v !== undefined) env[n] = v;
  }
  for (const [k, v] of addrPairs(typeof at === 'number' ? { port: at } : at)) env[k] = v;
  return env;
}

/**
 * One run of the daemon's sccache with `args` for the server on `port`: inside `fence` with nothing writable (fencedPlayer
 * with no folders), the minimal environment, killed at `ms`. Its stdout, or undefined when it failed, timed out, or the fence
 * refused it. Never throws.
 */
export function runDaemonSccache(fence: PlayerFence, exe: string, args: string[], at: SlotServerAddr | number, o: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; ms?: number } = {}): Promise<string | undefined> {
  const l = fencedPlayer(fence, { cmd: exe, args }, []);
  if ('refused' in l) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    try {
      execFileOffThread(l.cmd, l.args, { env: sccacheRunEnv(at, o.platform, o.env), timeout: o.ms ?? 2000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? undefined : stdout));
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * The daemon's own sccache, as the breaker asks for it: the program at `<appDir>/tools/sccache-0.20.1` while
 * daemonSccacheReady says so, else undefined with one log line for each stretch it is not (an install whose next update has
 * not placed it yet, or a new pin). No appDir: never.
 */
export function daemonOwnSccache(
  appDir: string | undefined,
  log: (line: string) => void,
  ready: (dir: string) => boolean | Promise<boolean> = (dir) => startCheck('tools', 'daemonSccacheReady', dir).catch(() => false),
  line: (exe: string) => string = (exe) => `compile cache breaker: off until an update places the daemon's own sccache at ${exe} (worker.ts tools); it never runs the one under the worker root's tools (w8105)`,
): () => Promise<string | undefined> {
  let said = false;
  return async () => {
    if (appDir && (await ready(appDir))) {
      said = false;
      return daemonSccacheLayout(appDir).exe;
    }
    if (!said) {
      said = true;
      log(line(appDir ? daemonSccacheLayout(appDir).exe : '<appDir>/tools'));
    }
    return undefined;
  };
}

/**
 * The deps of the real thing: the slots of a root (`slot1`.. with the ports `ports` has), what runs on a port from the
 * program's own `--show-stats --stats-format=json` (ReadWrite since w8290 or ReadOnly before it, and the slot's checkout among its base dirs: a foreign server
 * on the port is left alone; sccache 0.20.1 prints empty stats and starts nothing when no server is there), and the drop of the
 * remote level from a conf file and a `--stop-server`. The only arguments the daemon gives the program are those two stats and stop ones: it never starts a server (test: w7864CompileCache).
 * `sccache` is the daemon's own copy (daemonOwnSccache), never `<root>/tools`'s; each run is runDaemonSccache's, inside `fence`
 * (an `unavailable` one turns the breaker off, said once).
 */
export function realBreakerDeps(i: {
  /** The worker root: each slot's temp folder must be a real folder under it (pinnedOps). */
  root: string;
  /** The daemon's private sccache (daemonOwnSccache), undefined while it is not placed or the cache is off here: nothing is watched. */
  sccache: () => string | undefined | Promise<string | undefined>;
  /** The player fence the program runs in (playerFenceFor, probed once by the caller); `none` on Windows. */
  fence: () => PlayerFence;
  /** Where PATH, home and temp are read from (process.env). */
  env?: NodeJS.ProcessEnv;
  dir: () => string | undefined;
  url: () => string | undefined;
  slots: () => BreakerSlot[];
  platform?: NodeJS.Platform;
  log: (line: string) => void;
}): BreakerDeps {
  const platform = i.platform ?? process.platform;
  const said = new Set<string>();
  const sayOnce = (id: string, line: string) => {
    if (said.has(id)) return;
    said.add(id);
    i.log(line);
  };
  const same = (a: string, b: string) => (platform === 'win32' ? a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase() : a === b);
  let fenceSaid = false;
  const run = (exe: string, args: string[], at: SlotServerAddr, ms?: number) => runDaemonSccache(i.fence(), exe, args, at, { platform, ...(i.env ? { env: i.env } : {}), ...(ms ? { ms } : {}) });
  return {
    url: async () => {
      if (!i.dir() || !(await i.sccache())) return undefined;
      const f = i.fence();
      if (f.kind === 'unavailable') {
        if (!fenceSaid) {
          fenceSaid = true;
          i.log(`compile cache breaker: off: the player fence cannot run here (${f.why}), and the daemon runs no sccache outside it (w8105)`);
        }
        return undefined;
      }
      return i.url();
    },
    slots: i.slots,
    inspect: async (s) => {
      const exe = await i.sccache();
      if (!exe || !(await listening(s.at))) return undefined;
      const out = await run(exe, ['--show-stats', '--stats-format=json'], s.at);
      if (!out) return undefined;
      try {
        const j = JSON.parse(out.slice(out.indexOf('{'))) as { effective_cache_mode?: unknown; cache_location?: unknown; basedirs?: unknown };
        if ((j.effective_cache_mode !== 'ReadWrite' && j.effective_cache_mode !== 'ReadOnly') || typeof j.cache_location !== 'string' || !Array.isArray(j.basedirs) || !j.basedirs.every((x) => typeof x === 'string')) return undefined;
        if (!(j.basedirs as string[]).map(trim).some((b) => same(b, trim(s.checkout)))) return undefined;
        return { remote: /^Multi-level/.test(j.cache_location) };
      } catch {
        return undefined;
      }
    },
    health: healthAnswers,
    dropRemote: async (s) => {
      const exe = await i.sccache();
      if (!exe) return false;
      try {
        // w8106 (review 13): the daemon runs outside every fence and a worker can write <slot>/sccache-tmp (its take writes the
        // conf there): nothing is written through a link or a junction a worker planted there, and nothing outside the root.
        // the file first: a client that starts a server after this reads the local level alone. Written by its name in the
        // folder checked, with no gap for a swap between the check and the write (pinnedOps).
        try {
          await pinnedOps(i.root, s.tmp, { make: true }, [{ op: 'write', name: SLOT_CONF_FILE, text: LOCAL_ONLY_CONF, rename: true }]);
        } catch (e) {
          sayOnce(s.id, `compile cache: the breaker leaves ${s.id} alone: ${(e as Error).message} (w8106)`);
          return false;
        }
        await run(exe, ['--stop-server'], s.at, 3000);
        // the stop answers before the server's socket is gone
        for (let n = 0; n < 10 && (await listening(s.at)); n++) await new Promise((r) => setTimeout(r, 100));
        if (await listening(s.at)) return false;
        // checked again: the folder may have been swapped for a link while the server stopped
        await pinnedOps(i.root, s.tmp, {}, [{ op: 'write', name: REMOTE_TRIPPED_FILE, text: new Date().toISOString() }]);
        return true;
      } catch {
        return false;
      }
    },
    log: i.log,
  };
}
