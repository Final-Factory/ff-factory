import fs from 'node:fs';
import path from 'node:path';
import { EMPTY_SLOT_WHY, judgePlayerSlot } from './cleanupFolders.ts';
import { newestTopWrite } from './installLeftovers.ts';
import { expandShortNamesAsync, mentionsKnown, realAsync } from './ownLeftovers.ts';
import { PLAYER_CACHE_ENTRY } from '../machine/playerCache.ts';

/**
 * w11176: the one rule for the cached players (<root>/player-cache/<40 hex>-<os>[-burstN], the game repo's
 * scripts/nightly/player_cache.py), asked by `ff-leftovers` (cleanupFolders.ts judgePlayerCachePath) and by the daemon's
 * hourly pass (installLeftovers.ts, rule player-cache-old). Before it, the tool kept the 2 newest builds and called the rest
 * DELETE after an hour, while the pass kept 8 and had no age limit on them, so a row the tool called DELETE stayed for ever.
 *
 * The numbers come from LothDesktop's cache.log (2026-11-17 to 12-24: 307 builds, 98 hits, on 4 commits). Every hit came
 * within 0.9 h of that player's last use. By last use, 90 hits were on the first player, 7 on the second, 1 on the third;
 * by build order one was as low as the eighth, so the order is by last use. Two of 270 evicted players were built again.
 */
export const PLAYER_CACHE_RULE = {
  /** The players used last that stay whatever else says, until `maxIdleHours`: every measured hit was on one of three. */
  keepLastUsed: 3,
  /** Another player goes once unused for this long; `lowIdleMinutes` when the disk is low. */
  idleHours: 24,
  /** As player_cache.py's FF_PLAYER_CACHE_RECENT_MIN: a player used within it stays, however low the disk is. */
  lowIdleMinutes: 60,
  /** Even one of `keepLastUsed` goes once unused this long: a long weekend, over 70 times the longest measured gap. */
  maxIdleHours: 72,
  /** An entry with no ready manifest (a build running or failed) stays this long after its last write. */
  buildHours: 6,
} as const;

/** The rule name of the daemon's items (its clean-up log and w9594's). */
export const PLAYER_CACHE_RULE_NAME = 'player-cache-old';

const HOUR = 3_600_000;

export interface PlayerCacheAsk {
  /** The install folder. */
  root: string;
  now: number;
  /** Free space is below the soft line. */
  low: boolean;
  /** The command line of a running process that names `p`, or (with `text`) that holds this text; undefined: none. */
  naming: (p: string, text?: string) => Promise<string | undefined>;
  alive: (pid: number) => boolean;
  /** The sessions that run or have a request not closed. */
  sessions: readonly string[];
  /** Why the player slot in this folder is in use, or undefined when nothing holds it. */
  slotUse: (slot: string) => string | undefined | Promise<string | undefined>;
}

export interface PlayerCacheVerdict {
  key: string;
  path: string;
  verdict: 'keep' | 'delete';
  why: string;
}

const readJson = (p: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
};

const mtime = (p: string): number => {
  try {
    return fs.lstatSync(p).mtimeMs;
  } catch {
    return 0;
  }
};

const ago = (ms: number): string => (ms < 2 * HOUR ? `${Math.max(0, Math.round(ms / 60_000))} min` : `${Math.round(ms / HOUR)} h`);

/** A ready entry's build time: its manifest's "finished", else the manifest's mtime; undefined when not ready. */
export function readyAt(entry: string): number | undefined {
  const file = path.join(entry, 'build-manifest.json');
  const m = readJson(file) as { status?: unknown; finished?: unknown } | undefined;
  if (m?.status !== 'ok' || !fs.existsSync(path.join(entry, 'player'))) return undefined;
  const at = typeof m.finished === 'string' ? Date.parse(m.finished) : NaN;
  return Number.isFinite(at) ? at : mtime(file);
}

/** The sessions cache.log names for `key` (its built-ok and hit lines carry ff_session_id), newest last. */
export function cacheLogSessions(log: string, key: string): string[] {
  const out: string[] = [];
  for (const line of log.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts[2] !== key || parts[1] === 'evicted') continue;
    const sid = /(?:^|\s)ff_session_id=([\w-]+)/.exec(line)?.[1];
    if (sid && !out.includes(sid)) out.push(sid);
  }
  return out;
}

const dirs = (p: string): string[] => {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name);
  } catch {
    return [];
  }
};

/** The live pids of `<entry>.pins/`; 'unread' when the folder is there and cannot be read. */
function pinsOf(entry: string, alive: (pid: number) => boolean): number[] | 'unread' {
  try {
    return fs.readdirSync(`${entry}.pins`).map(Number).filter((n) => Number.isInteger(n) && n > 0 && alive(n));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : 'unread';
  }
}

/** The verdict on every cached player (or on `only`), most recently used first. */
export async function judgePlayerCache(o: PlayerCacheAsk, only?: string): Promise<PlayerCacheVerdict[]> {
  const R = PLAYER_CACHE_RULE;
  const base = path.join(o.root, 'player-cache');
  const all: { key: string; at: string; ready: boolean; used: number }[] = [];
  for (const key of dirs(base)) {
    if (!PLAYER_CACHE_ENTRY.test(key)) continue;
    const at = path.join(base, key);
    const built = readyAt(at);
    all.push({ key, at, ready: built !== undefined, used: Math.max(mtime(path.join(at, 'last-used')), built ?? (await newestTopWrite(at))) });
  }
  all.sort((a, b) => b.used - a.used || a.key.localeCompare(b.key));
  const newest = new Set(all.filter((e) => e.ready).slice(0, R.keepLastUsed).map((e) => e.key));

  let log = '';
  let logUnread: string | undefined;
  try {
    log = fs.readFileSync(path.join(base, 'cache.log'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') logUnread = (e as Error).message;
  }
  const up = new Set(o.sessions.map((s) => s.toLowerCase()));
  const players = path.join(o.root, 'players');
  const filled = dirs(players).map((name) => {
    const marker = readJson(path.join(players, name, 'slot.json')) as { source?: unknown } | undefined;
    return { name, dir: path.join(players, name), source: typeof marker?.source === 'string' ? marker.source : undefined };
  });
  const inside = (p: string, dir: string) => {
    const rel = path.relative(dir, p);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };

  const keepWhy = async (e: (typeof all)[number]): Promise<string | undefined> => {
    const idle = o.now - e.used;
    const user = (await o.naming(e.at)) ?? (await o.naming(e.at, e.key.slice(0, 40)));
    if (user) return `a running process names it or its commit (${user.slice(0, 160)})`;
    const pins = pinsOf(e.at, o.alive);
    if (pins === 'unread') return 'its pins could not be read';
    if (pins.length) return `pinned by live pid ${pins.join(', ')} (player_cache.py pin)`;
    if (idle < R.lowIdleMinutes * 60_000) return `used ${ago(idle)} ago, within ${R.lowIdleMinutes} min (player_cache.py's FF_PLAYER_CACHE_RECENT_MIN)`;
    if (!e.ready && idle < R.buildHours * HOUR) return `not ready (no build-manifest.json with "status": "ok") and written ${ago(idle)} ago: a build may still run`;
    for (const s of filled) {
      if (!s.source || !inside(s.source, e.at)) continue;
      const use = await o.slotUse(s.dir);
      if (use) return `player slot ${s.name} was filled from it and is in use (${use})`;
    }
    if (logUnread) return `cache.log, which names who built and used it, could not be read (${logUnread})`;
    const owner = cacheLogSessions(log, e.key).find((s) => up.has(s.toLowerCase()));
    if (owner) return `worker ${owner} built or used it (cache.log) and runs or has a request not closed`;
    if (newest.has(e.key) && idle < R.maxIdleHours * HOUR) return `one of the ${R.keepLastUsed} players used last (${ago(idle)} ago): it stays until unused for ${R.maxIdleHours} h`;
    if (!o.low && idle < R.idleHours * HOUR) return `last used ${ago(idle)} ago: it goes once unused for ${R.idleHours} h (${R.lowIdleMinutes} min when the disk is low)`;
    return undefined;
  };

  const out: PlayerCacheVerdict[] = [];
  for (const e of all) {
    if (only !== undefined && e.key !== only) continue;
    const keep = await keepWhy(e);
    const limit = newest.has(e.key) ? `${R.maxIdleHours} h, the limit for one of the ${R.keepLastUsed} used last` : o.low ? `${R.lowIdleMinutes} min (the disk is low)` : `${R.idleHours} h`;
    out.push({
      key: e.key,
      path: e.at,
      verdict: keep ? 'keep' : 'delete',
      why: keep ?? `no running process, pin, slot in use or worker with a request not closed uses it, last used ${ago(o.now - e.used)} ago, over ${limit}; the next run that needs this commit builds it again`,
    });
  }
  return out;
}

/**
 * The daemon's side of PlayerCacheAsk, or undefined when the processes, the sessions or the machine's root are not known (then
 * no player goes). Off the event loop: each command line and path is resolved once (w9564).
 */
export async function daemonPlayerCacheAsk(o: {
  root?: string;
  now: number;
  low: boolean;
  /** The running command lines; undefined or empty (a Mac where `ps` may not run gives none): not read. */
  cmds?: readonly string[];
  sessions?: readonly string[];
  host: string;
  alive: (pid: number) => boolean;
}): Promise<PlayerCacheAsk | undefined> {
  const { root, cmds, sessions } = o;
  if (!root || !cmds?.length || !sessions) return undefined;
  const expanded = await Promise.all(cmds.map((c) => expandShortNamesAsync(c)));
  const naming: PlayerCacheAsk['naming'] = async (p, text) => {
    if (text) return cmds.find((c) => c.toLowerCase().includes(text));
    const real = await realAsync(p);
    const i = expanded.findIndex((x) => mentionsKnown(x, p, real));
    return i < 0 ? undefined : cmds[i];
  };
  return {
    root,
    now: o.now,
    low: o.low,
    naming,
    alive: o.alive,
    sessions,
    slotUse: async (slot) => {
      const s = judgePlayerSlot(slot, { host: o.host, alive: o.alive, procs: [] }, o.now);
      if (s.verdict === 'keep') return s.why === EMPTY_SLOT_WHY ? undefined : s.why;
      return (await naming(slot)) ? 'a running process plays from it' : undefined;
    },
  };
}

/**
 * The look right before a cached player goes, and once more after its rename (cleanup.ts RECHECK_RULES): a pass can take an hour
 * from its plan to this removal, and a run may have taken the player meanwhile.
 */
export function playerCacheBusyNow(ask: () => Promise<PlayerCacheAsk | undefined>): (it: { path: string; rule: string; movedTo?: string }) => Promise<string | undefined> {
  return async (it) => {
    if (it.rule !== PLAYER_CACHE_RULE_NAME) return undefined;
    const o = await ask();
    if (!o) return 'the running processes or the open sessions could not be read';
    const key = path.basename(it.path);
    if (it.movedTo) {
      const user = (await o.naming(it.path)) ?? (await o.naming(it.path, key.slice(0, 40)));
      if (user) return 'a running process names it or its commit';
      const pins = pinsOf(it.path, o.alive);
      return pins === 'unread' ? 'its pins could not be read' : pins.length ? 'a live process pinned it' : undefined;
    }
    const [v] = await judgePlayerCache(o, key);
    return v?.verdict === 'delete' ? undefined : (v?.why ?? 'it is no cached player any more');
  };
}
