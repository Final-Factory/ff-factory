import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isLink } from './fsLink.ts';
import { newestTopWrite, OLD_TOOL_COPY, runsFromDir, type ProcLite } from './installLeftovers.ts';
import type { ProcPlace } from './procPlaces.ts';
import { withoutCleanSuffix } from './renameAway.ts';
import { requestIdsIn } from './staleOutput.ts';
import { homeHeld, madeWork } from '../machine/slotLeavings.ts';
import { notesWhy } from './savedInBuild.ts';
import { PLAYER_CACHE_ENTRY } from '../machine/playerCache.ts';

/**
 * w11175: the small leavings under the worker root that no other rule judged: folders named after a sandbox that no longer
 * exists, temp folders of such a sandbox or of a closed request, replaced plugins of a gone slot, tool copies whose delete
 * never finished, a cached player's lock without the player, empty sccache socket folders and old timed runs. One list for
 * every computer: a place a computer does not have is skipped, and a difference is daemon.json `smallLeavingsMode`.
 *
 * What cannot be read is kept: no list of sandboxes, processes or requests means nothing that needs it is named.
 * Player slots `players/agentN-P` stay with the slots' own rule (ownLeftovers.ts planPlayerSlots), the old Low copies of
 * tools/low with theirs (machine/lowIntegrity.ts retryOld); both follow the same mode.
 */
export const SMALL_LEAVING_RULE = 'small-leaving';

export const SMALL_LEAVINGS = {
  /** What a gone sandbox left, a lock, an empty folder: untouched this long. */
  goneHours: 24,
  /** A temp folder of a closed request or a gone sandbox: as long as the worker temp's own rule gives a loose file (temp-old). */
  tempDays: 7,
  /** An interrupted removal is taken up again this long after its rename. */
  leftoverMinutes: 60,
  /** A timed run's folder and archive, once the portal says it holds that run's results (a send can fail for good). */
  timedRunDays: 7,
} as const;

const HOUR = 3_600_000;
/** A sandbox's name. A light folder (agentN) keeps its homes for the next worker of its number: slotLeavings.ts judges those. */
const SANDBOX = /^(?:slot|sb)\d{1,3}$/i;
const PLACE = /^(?:slot|sb|agent)\d{1,3}$/i;
/** What the daemon rewrites in every Claude home it finds, a gone sandbox's too: no sign that anyone uses it. */
const REFRESHED = new Set(['settings.json', 'plugins', 'projects']);

export interface SmallLeavingsAsk {
  root: string;
  now: number;
  /** Every sandbox and light folder that exists here, or that a session not finished names; undefined: not known. */
  slots?: readonly string[];
  /** The ids of the requests the ledger says are closed; undefined: not known. One it does not name counts as open. */
  closed?: ReadonlySet<string>;
  /** The sessions that run or have a request not closed (full ids); undefined: not known. */
  sessions?: readonly string[];
  procs?: ProcLite[];
  places: () => Promise<readonly ProcPlace[] | undefined>;
  /** Why the timed runs' results stay for now (a run in flight, of any daemon here); answers undefined: nothing holds them. Unset: not known. */
  timedBusy?: () => string | undefined;
  /** The timed runs whose results the portal holds; undefined: it has not said. */
  timedSent?: ReadonlySet<string>;
}

export interface SmallLeaving {
  path: string;
  /** The folder it is an entry of. */
  base: string;
  why: string;
  /** Everything inside must be untouched this long; unset: its age was judged here. */
  untouchedMs?: number;
  /** A link: taken away as a link, never followed. */
  link?: true;
  /** Why it is kept, and told: it holds what may exist nowhere else, or its whole folder is not judged now. */
  held?: string;
}

const lstat = (p: string): fs.Stats | undefined => {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
};

/** Whether `dir` was read and holds nothing. */
function readEmpty(dir: string): boolean {
  try {
    return !isLink(dir) && !fs.readdirSync(dir).length;
  } catch {
    return false;
  }
}

/** The entries of `dir`; none when it is a link, missing or unreadable. */
function names(dir: string): string[] {
  try {
    return isLink(dir) ? [] : fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Why the entries of `dir` cannot be judged, or undefined: they can, or it is not there. */
async function unread(dir: string): Promise<string | undefined> {
  if (isLink(dir)) return 'the folder is a link, which is never followed';
  try {
    await fs.promises.readdir(dir);
    return undefined;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? undefined : `the folder cannot be read (${code ?? 'error'})`;
  }
}

/** Whether `dir` is inside `root` by its real place: a parent that is a link elsewhere is left alone (as machine/slotLeavings.ts). */
async function reallyInside(root: string, dir: string): Promise<boolean> {
  try {
    const rel = path.relative(await fs.promises.realpath(root), await fs.promises.realpath(dir));
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Why no old timed run goes now, or undefined. */
const timedHold = (o: SmallLeavingsAsk) => (o.timedBusy ? o.timedBusy() : 'whether a timed run is in flight here is not known');

const goneCheck = (o: SmallLeavingsAsk) => {
  // An empty list is an unread one: a sandboxes.json that cannot be read starts the pool empty.
  const slots = o.slots?.length ? new Set(o.slots.map((s) => s.toLowerCase())) : undefined;
  const there = (...a: string[]) => fs.existsSync(path.join(o.root, 'sandboxes', ...a));
  return (id: string) => !!slots && !slots.has(id.toLowerCase()) && !there(id) && !there('agent-work', id);
};
const tagsOf = (sessions: readonly string[] | undefined) => sessions && new Set(sessions.map((s) => createHash('sha256').update(s).digest('hex').slice(0, 12)));

/** Whether the player `key` is in the cache, being built or fetched (a hidden folder that holds the key) or being removed (its new name does). */
const cachedBeside = (cached: string[], lock: string, key: string) =>
  cached.some((x) => x !== lock && withoutCleanSuffix(x) !== lock && x !== `${key}.pins` && x.includes(key));

/** Whether what `p` was named after is back, or no longer known: asked after its rename, when its folder no longer stands. */
function ownerBack(o: SmallLeavingsAsk, p: string): string | undefined {
  const name = path.basename(p);
  if (withoutCleanSuffix(name) !== name) return undefined; // the rest of an earlier removal belongs to nobody
  const id = name.replace(/^editor-/i, '').replace(/\.replaced$/i, '');
  if (PLACE.test(id)) return goneCheck(o)(id) ? undefined : `${id} exists again, or the sandboxes here are not known`;
  if (path.basename(path.dirname(p)) === 'sccache-sock') return tagsOf(o.sessions)?.has(name) === false ? undefined : 'its session is open again, or the sessions here are not known';
  if (path.basename(path.dirname(p)) === 'tmp') return requestIdsIn(name).every((x) => o.closed?.has(x)) ? undefined : 'its request is open again, or the requests are not known';
  if (path.basename(path.dirname(p)) === 'player-cache') return cachedBeside(names(path.dirname(p)), name, name.replace(/\.lock$/, '')) ? 'its cached player is there again' : undefined;
  if (path.basename(path.dirname(p)) === 'runs') return timedHold(o);
  return undefined;
}

/** The newest write in a Claude home, without what the daemon refreshes in every one. */
async function claudeHomeUsed(dir: string): Promise<number> {
  let newest = 0;
  for (const n of fs.readdirSync(dir)) if (!REFRESHED.has(n)) newest = Math.max(newest, await newestTopWrite(path.join(dir, n)));
  return newest;
}

/** The leavings here now, by their own rules; `only`: that path alone (the look right before its removal). */
export async function smallLeavings(o: SmallLeavingsAsk, only?: string): Promise<SmallLeaving[]> {
  const R = SMALL_LEAVINGS;
  const out: SmallLeaving[] = [];
  const gone = R.goneHours * HOUR;
  const at = (...a: string[]) => path.join(o.root, ...a);
  const add = (l: SmallLeaving) => {
    if (only === undefined || path.resolve(l.path) === path.resolve(only)) out.push(l);
  };
  const oldEntry = (p: string, ms: number) => {
    const st = lstat(p);
    return !!st && st.mtimeMs < o.now - ms;
  };
  const isGone = goneCheck(o);
  /** What an earlier removal renamed aside and could not finish (renameAway.ts), an hour ago. */
  const cutShort = (n: string) => withoutCleanSuffix(n) !== n && o.now - Number(/(\d+)$/.exec(n)?.[1]) >= R.leftoverMinutes * 60_000;

  // ---- the homes of a sandbox that no longer exists
  for (const [parent, what] of [[at('claude', 'ff-slots'), 'Claude home'], [at('home', 'workers'), 'worker home'], [at('home', 'editors'), "editor's home"]] as const) {
    for (const n of names(parent)) {
      const id = withoutCleanSuffix(n);
      if (!SANDBOX.test(id) || !(n === id ? isGone(id) : cutShort(n))) continue;
      const p = path.join(parent, n);
      const why = n === id ? `the ${what} of sandbox ${id}, which no longer exists` : `the ${what} of sandbox ${id}, left over from an interrupted removal`;
      if (isLink(p)) {
        if (oldEntry(p, gone)) add({ path: p, base: parent, why: `${why} (a link: only the link goes)`, link: true });
        continue;
      }
      if (!lstat(p)?.isDirectory()) continue;
      try {
        const claude = what === 'Claude home';
        const held = homeHeld(claude ? { claude: p } : { home: p });
        if (n === id && claude && (await claudeHomeUsed(p)) > o.now - gone) continue;
        add({ path: p, base: parent, why, ...(held ? { held } : {}), ...(claude || n !== id ? {} : { untouchedMs: gone }) });
      } catch {
        // not all of it could be read: kept
      }
    }
  }

  // ---- temp folders named after a sandbox or a request (a session's, ffa-*, has its own rules)
  const temp = async (p: string, why: string, untouchedMs?: number) => {
    try {
      const held = madeWork(p) ?? (await notesWhy(p));
      add({ path: p, base: at('tmp'), why, ...(untouchedMs ? { untouchedMs } : {}), ...(held ? { held } : {}) });
    } catch {
      // not all of it could be read: kept
    }
  };
  for (const n of names(at('tmp'))) {
    const p = at('tmp', n);
    if (/^ffa-/i.test(n) || isLink(p) || !lstat(p)?.isDirectory()) continue;
    const id = withoutCleanSuffix(n).replace(/^editor-/i, '');
    if (PLACE.test(id)) {
      if (withoutCleanSuffix(n) !== n) {
        if (cutShort(n)) await temp(p, `the temp folder of ${id}, left over from an interrupted removal`);
      } else if (isGone(id)) await temp(p, `the temp folder of ${id}, which no longer exists`, R.tempDays * 24 * HOUR);
      continue;
    }
    const ids = /^w\d{2,6}(?:-|$)/i.test(n) ? requestIdsIn(n) : [];
    if (ids.length && o.closed && ids.every((x) => o.closed!.has(x))) await temp(p, `a temp folder of ${ids.join(', ')}, closed`, R.tempDays * 24 * HOUR);
  }

  // ---- the kept backup of a gone slot's former plugins (claudeHome.ts sweeps these only when the daemon starts)
  const staged = at('tools-medium', 'slot-plugins');
  for (const n of names(staged)) {
    const id = /^(.+)\.replaced$/i.exec(withoutCleanSuffix(n))?.[1];
    if (!id || !PLACE.test(id)) continue;
    if (withoutCleanSuffix(n) !== n) {
      if (cutShort(n) && !isLink(path.join(staged, n))) add({ path: path.join(staged, n), base: staged, why: `the former plugins of ${id}, left over from an interrupted removal` });
      continue;
    }
    if (!isGone(id) || fs.existsSync(path.join(staged, `${id}.lock`))) continue;
    const p = path.join(staged, n);
    if (!isLink(p) && oldEntry(p, gone)) add({ path: p, base: staged, why: `the former plugins of ${id}, which no longer exists` });
  }

  // ---- a replaced tool copy whose removal was cut short (its rename is done; w10361's rule reads whole names only)
  for (const n of names(at('tools'))) {
    const was = withoutCleanSuffix(n);
    if (was === n || !OLD_TOOL_COPY.test(was)) continue;
    const p = at('tools', n);
    if (isLink(p) || !cutShort(n)) continue;
    add({ path: p, base: at('tools'), why: `the replaced tool copy ${was}, left over from an interrupted removal` });
  }

  // ---- the lock of a cached player that is not there
  const cache = at('player-cache');
  const cached = names(cache);
  for (const n of cached) {
    const key = n.endsWith('.lock') ? n.slice(0, -'.lock'.length) : '';
    if (!PLAYER_CACHE_ENTRY.test(key) || !o.procs) continue;
    if (cachedBeside(cached, n, key)) continue;
    const pins = path.join(cache, `${key}.pins`);
    if ((lstat(pins) && !readEmpty(pins)) || o.procs.some((p) => p.cmd.includes(key.slice(0, 40)))) continue;
    const p = path.join(cache, n);
    if (lstat(p)?.isFile() && oldEntry(p, gone)) add({ path: p, base: cache, why: `the lock of cached player ${key}, which is not there` });
  }

  // ---- empty sccache socket folders of sessions that ended (machine/compileCachePorts.ts slotServerTag; macOS)
  const socks = at('sccache-sock');
  const tags = tagsOf(o.sessions);
  for (const n of tags ? names(socks) : []) {
    const p = path.join(socks, n);
    if (!/^[0-9a-f]{12}$/.test(withoutCleanSuffix(n)) || tags!.has(n) || (withoutCleanSuffix(n) !== n && !cutShort(n)) || isLink(p) || !lstat(p)?.isDirectory() || !oldEntry(p, gone)) continue;
    try {
      if (!fs.readdirSync(p).length) add({ path: p, base: socks, why: 'an empty sccache socket folder of a session that ended' });
    } catch {
      // unread: kept
    }
  }

  // ---- old timed runs: the runner trims to its newest 10 only when it runs the next one
  const runs = at('timing', 'runs');
  const runNames = names(runs).filter((n) => /^tr_[0-9a-z]+(?:\.tar\.gz)?$/i.test(withoutCleanSuffix(n)));
  const timed = runNames.length ? ((await reallyInside(o.root, runs)) ? timedHold(o) : 'the folder leads out of the install folder, or where it leads cannot be read') : undefined;
  const runsUnread = !runNames.length && only === undefined && (await unread(runs));
  if (runsUnread) add({ path: runs, base: at('timing'), why: "the old timed runs' results, not judged in this pass", held: runsUnread });
  if (timed) {
    // Said in one line, or nobody can tell a folder that is never judged from one with nothing old in it.
    const old = runNames.filter((n) => oldEntry(path.join(runs, n), R.timedRunDays * 24 * HOUR)).length;
    if (old && only === undefined) add({ path: runs, base: at('timing'), why: `the old timed runs' results (${old} older than ${R.timedRunDays} days), not judged in this pass`, held: timed });
    else if (only !== undefined && runNames.some((n) => path.resolve(runs, n) === path.resolve(only))) add({ path: only, base: runs, why: "a timed run's results", held: timed });
  } else {
    for (const n of runNames) {
      const id = /^(tr_[0-9a-z]+)(?:\.tar\.gz)?$/i.exec(withoutCleanSuffix(n))?.[1];
      const p = path.join(runs, n);
      if (!id || isLink(p)) continue;
      const what = `a timed run's ${n.includes('.tar.gz') ? 'archive' : 'folder'}`;
      if (withoutCleanSuffix(n) !== n) {
        if (cutShort(n)) add({ path: p, base: runs, why: `${what}, left over from an interrupted removal` });
        continue;
      }
      if (!oldEntry(p, R.timedRunDays * 24 * HOUR)) continue;
      const held = o.timedSent?.has(id) ? undefined : "the portal does not say it holds this run's results, so they may exist only here";
      add({ path: p, base: runs, why: `${what}, older than ${R.timedRunDays} days`, untouchedMs: R.timedRunDays * 24 * HOUR, ...(held ? { held } : {}) });
    }
  }

  if (!out.length) return out;
  // Last, as the only look that resolves every process's paths.
  const places = await o.places();
  const free: SmallLeaving[] = [];
  const within = new Map<string, boolean>();
  for (const b of new Set(out.map((l) => l.base))) within.set(b, await reallyInside(o.root, b));
  for (const l of out) if (l.path === runs || (within.get(l.base) && (l.link || !(await runsFromDir(l.path, l.path, o.procs, places))))) free.push(l);
  return free;
}

/**
 * The look right before a leaving goes, and once more after its rename (cleanup.ts RECHECK_RULES): a sandbox made again under the
 * name, or a program started in it, since the plan. After the rename the folder no longer stands under its name, so its owner is
 * asked for by name (ownerBack). Its whole age was read by the plan; here the newest write near its top.
 */
export function smallLeavingBusyNow(ask: (it: { path: string }) => Promise<SmallLeavingsAsk>): (it: { path: string; rule: string; movedTo?: string }) => Promise<string | undefined> {
  return async (it) => {
    if (it.rule === 'leftover') {
      // A copy the look after a rename kept, taken up by cleanup.ts's own rule for cut-short removals: not while a program is in it.
      const id = path.basename(withoutCleanSuffix(it.path)).replace(/^editor-/i, '');
      if (it.movedTo || !(PLACE.test(id) || /^w\d{2,6}(?:-|$)/i.test(id))) return undefined;
      const o = await ask(it);
      return runsFromDir(it.path, it.path, o.procs, await o.places());
    }
    if (it.rule !== SMALL_LEAVING_RULE) return undefined;
    const o = await ask(it);
    if (it.movedTo) {
      const places = await o.places();
      return ownerBack(o, it.path) ?? (await runsFromDir(it.path, it.path, o.procs, places)) ?? (await runsFromDir(it.movedTo, it.movedTo, o.procs, places));
    }
    const [l] = await smallLeavings(o, it.path);
    if (!l) return 'it is in use again, or no leaving any more';
    if (l.held) return l.held;
    if (l.untouchedMs !== undefined && (await newestTopWrite(it.path)) > o.now - l.untouchedMs) return 'it was written since the plan';
    return undefined;
  };
}
