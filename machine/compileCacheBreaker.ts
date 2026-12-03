import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  COMPILE_CACHE_KEY_PREFIX, COMPILE_CACHE_START_MS, REMOTE_TRIPPED_FILE, slotLocalPairs, startSccacheServerAsync, stopSccacheServerAsync,
} from './compileCache.ts';

/**
 * The compile cache's breaker (w7864; ci-actions' rust-cache.sh has one for the runners). A slot's sccache server with the remote
 * level (SCCACHE_MULTILEVEL_CHAIN, ffu-slot take) reads the LAN cache server on every miss, and a cache server that accepts and
 * never answers holds each of those reads for its timeout (measured: a 5-crate chain 25.6 s against 0.76 s healthy and 0.22 s with
 * no cache), whatever the take found when it started. The daemon owns the slots' servers' ports, so it watches: every 5 s, while
 * any slot's server has the remote level, it asks `<url>/v1/health` and then the store, `<url>/cache/<prefix>/.sccache_check` (each: connect 1 s, total 2 s; any HTTP code from the store answers); after two failures in a row it
 * starts each such server again on the same port with the local level alone (the same folder, base dirs, temp folder and holder
 * stamp, no WebDAV variables), so a client whose shell still exports the WebDAV variables goes on using that server, which does
 * not read them. It keeps doing so while the server stays down: a server that idled out and is started again by a client from its
 * shell's environment has the remote level back, and is taken from again at the next look. The remote level comes back only at the
 * next `take` after the cache server answers again (compileCacheLines finds the marker file REMOTE_TRIPPED_FILE this leaves in
 * the slot's temp folder). One log line per trip.
 *
 * Everything on this path is asynchronous (execFile/spawn with timeouts, fs.promises): the daemon's event loop is never held.
 *
 * Nothing here decides a build's result: a server restarted loses its in-memory state and the compiles in flight on it fail
 * their request, which the client (SCCACHE_IGNORE_SERVER_IO_ERROR) runs plainly.
 */

export const BREAKER_EVERY_MS = 5000;
export const BREAKER_FAILS = 2;
export const BREAKER_CONNECT_MS = 1000;
export const BREAKER_TOTAL_MS = 2000;

export interface BreakerSlot {
  id: string;
  port: number;
  /** The slot's checkout: the server is the slot's when its base dirs hold it. */
  checkout: string;
  /** The slot's own temp folder for its server (`<slot>/sccache-tmp`). */
  tmp: string;
}

export interface BreakerDeps {
  /** The cache server's address now (daemon.json compileCache.url); none: nothing to watch. */
  url: () => string | undefined;
  slots: () => BreakerSlot[];
  /** What runs on the slot's port: undefined when nothing, or nothing of this slot's; `remote` when it has the remote level, `basedirs` as it reports them. */
  inspect: (s: BreakerSlot) => Promise<{ remote: boolean; basedirs: string[] } | undefined>;
  health: (url: string) => Promise<boolean>;
  /** Stops the slot's server and starts it again on its port with the local level alone (same base dirs), leaving the marker; false when it could not. */
  restartLocal: (s: BreakerSlot, basedirs: string[]) => Promise<boolean>;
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
    const remote: { slot: BreakerSlot; basedirs: string[] }[] = [];
    for (const slot of this.d.slots()) {
      const i = await this.d.inspect(slot);
      if (i?.remote) remote.push({ slot, basedirs: i.basedirs });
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
    for (const r of remote) {
      if (await this.d.restartLocal(r.slot, r.basedirs)) done.push(r.slot.id);
      else if (!this.said.has(r.slot.id)) {
        this.said.add(r.slot.id);
        this.d.log(`compile cache breaker: ${r.slot.id}: could not start its server again on the local level alone (w7864)`);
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

/** Whether something listens on 127.0.0.1:`port` (the sccache program asked for stats starts a server of its own when none is there, which is never wanted here). */
export function listening(port: number, ms = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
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
 * on the port is left alone), and the restart from compileCache.ts's own start and stop.
 */
export function realBreakerDeps(i: {
  sccache: () => string | undefined;
  dir: () => string | undefined;
  url: () => string | undefined;
  slots: () => BreakerSlot[];
  platform?: NodeJS.Platform;
  log: (line: string) => void;
}): BreakerDeps {
  const platform = i.platform ?? process.platform;
  const same = (a: string, b: string) => (platform === 'win32' ? a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase() : a === b);
  return {
    url: () => (i.sccache() && i.dir() ? i.url() : undefined),
    slots: i.slots,
    inspect: async (s) => {
      const exe = i.sccache();
      if (!exe || !(await listening(s.port))) return undefined;
      const out = await new Promise<string | undefined>((resolve) => {
        execFile(exe, ['--show-stats', '--stats-format=json'], { env: { ...process.env, SCCACHE_SERVER_PORT: String(s.port) }, timeout: 2000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? undefined : stdout));
      });
      if (!out) return undefined;
      try {
        const j = JSON.parse(out.slice(out.indexOf('{'))) as { effective_cache_mode?: unknown; cache_location?: unknown; basedirs?: unknown };
        if (j.effective_cache_mode !== 'ReadOnly' || typeof j.cache_location !== 'string' || !Array.isArray(j.basedirs) || !j.basedirs.every((x) => typeof x === 'string')) return undefined;
        const basedirs = (j.basedirs as string[]).map(trim);
        if (!basedirs.some((b) => same(b, trim(s.checkout)))) return undefined;
        return { remote: /^Multi-level/.test(j.cache_location), basedirs };
      } catch {
        return undefined;
      }
    },
    health: healthAnswers,
    restartLocal: async (s, basedirs) => {
      const exe = i.sccache();
      const dir = i.dir();
      if (!exe || !dir) return false;
      const env: Record<string, string> = Object.fromEntries(slotLocalPairs(dir, basedirs.join(platform === 'win32' ? ';' : ':'), s.port));
      env.TMPDIR = env.TMP = env.TEMP = s.tmp;
      try {
        await fs.promises.mkdir(s.tmp, { recursive: true });
        await stopSccacheServerAsync(exe, s.port);
        if (!(await startSccacheServerAsync(exe, env, COMPILE_CACHE_START_MS))) return false;
        await fs.promises.writeFile(path.join(s.tmp, REMOTE_TRIPPED_FILE), new Date().toISOString());
        return true;
      } catch {
        return false;
      }
    },
    log: i.log,
  };
}
