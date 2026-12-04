import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pinnedOps } from '../server/fsLink.ts';
import { addrPairs, COMPILE_CACHE_KEY_PREFIX, LOCAL_ONLY_CONF, REMOTE_TRIPPED_FILE, SLOT_CONF_FILE, stopSccacheServerAsync, type SlotServerAddr } from './compileCache.ts';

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
  url: () => string | undefined;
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
    const url = this.d.url();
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

/**
 * The deps of the real thing: the slots of a root (`slot1`.. with the ports `ports` has), what runs on a port from the
 * program's own `--show-stats --stats-format=json` (ReadOnly, and the slot's checkout among its base dirs: a foreign server
 * on the port is left alone; sccache 0.20.1 prints empty stats and starts nothing when no server is there), and the drop of the
 * remote level from a conf file and a `--stop-server`. The only arguments the daemon gives the program are those two stats and stop ones: it never starts a server (test: w7864CompileCache).
 */
export function realBreakerDeps(i: {
  /** The worker root: each slot's temp folder must be a real folder under it (pinnedOps). */
  root: string;
  sccache: () => string | undefined;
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
  return {
    url: () => (i.sccache() && i.dir() ? i.url() : undefined),
    slots: i.slots,
    inspect: async (s) => {
      const exe = i.sccache();
      if (!exe || !(await listening(s.at))) return undefined;
      const out = await new Promise<string | undefined>((resolve) => {
        execFile(exe, ['--show-stats', '--stats-format=json'], { env: { ...process.env, SCCACHE_SERVER_PORT: undefined, SCCACHE_SERVER_UDS: undefined, ...Object.fromEntries(addrPairs(s.at)) }, timeout: 2000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? undefined : stdout));
      });
      if (!out) return undefined;
      try {
        const j = JSON.parse(out.slice(out.indexOf('{'))) as { effective_cache_mode?: unknown; cache_location?: unknown; basedirs?: unknown };
        if (j.effective_cache_mode !== 'ReadOnly' || typeof j.cache_location !== 'string' || !Array.isArray(j.basedirs) || !j.basedirs.every((x) => typeof x === 'string')) return undefined;
        if (!(j.basedirs as string[]).map(trim).some((b) => same(b, trim(s.checkout)))) return undefined;
        return { remote: /^Multi-level/.test(j.cache_location) };
      } catch {
        return undefined;
      }
    },
    health: healthAnswers,
    dropRemote: async (s) => {
      const exe = i.sccache();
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
        await stopSccacheServerAsync(exe, s.at);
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
