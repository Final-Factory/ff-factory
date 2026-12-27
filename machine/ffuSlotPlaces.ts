/**
 * w10397: an ffu slot waiter's place in line, kept without the slots' lock, and the look that needs no lock at all.
 *
 * On LothDesktop (2026-12-23, CPU at 100%, some 20 agents and 4 ffu slots) takes gave up after 10 min on the slots' lock, and
 * a waiter's place went back from 06:33Z to 10:00Z: its `seen` was written only by a look that got the lock, so 30 min without
 * one dropped it from the line. Two things here:
 * - a place file per waiting session (`ffu-sandboxes/.line-seen/<session>`), stamped before and during the wait for the lock;
 *   a reader takes the newer of it and slots.json's `seen` (mergePlaces), and a new entry in line starts at its `since`.
 * - a remembered refusal (slots.json `refused`): while nothing it was judged on changed (refusalKey), another look within
 *   REFUSAL_FRESH_MS answers the same refusal instead of judging every slot again, some git runs per slot, under the lock.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { CleanupFacts } from '../server/cleanupFolders.ts';
import { knowsWorker } from '../server/knownWorker.ts';
import type { FfuSlotState, FfuWaiter } from './ffuSlots.ts';
import { SLOT_GRANT_MS } from '../shared/ffuSlots.ts';

export const PLACES_DIR = '.line-seen';
/** How long a refusal "all slots are held" stands for later looks while nothing it was judged on changed. */
export const REFUSAL_FRESH_MS = 60_000;
/** How often a take waiting for the lock stamps its place. */
export const PLACE_STAMP_MS = 15_000;

/**
 * w11593: the slots set aside on this computer, one file per resumed worker, whichever portal resumed it. Two daemons on one
 * worker root each hear only their own portal, and a daemon's clean-up facts drop what both said while the other is silent; on
 * LothDesktop (2026-12-26) four workers held every slot while a fifth was told one was set aside for it. A take reads this
 * folder with the facts, so a set-aside binds every worker here at once, and each ends SLOT_GRANT_MS after its time by itself.
 */
export const SET_ASIDE_DIR = '.set-aside';

export type SetAsides = NonNullable<CleanupFacts['setAside']>;

function parseSetAside(text: string): { since: number; at: number; by: string } | undefined {
  const m = /^since=(\d+) at=(\d+) by=(\S*)\n/.exec(text);
  return m ? { since: Number(m[1]), at: Number(m[2]), by: m[3] } : undefined;
}

/** The set-asides on file that stand at `now`. One dated a whole SLOT_GRANT_MS ahead is a clock gone wrong and counts for nothing. */
export function readSetAsides(base: string, now: number): SetAsides {
  const out: SetAsides = {};
  let names: string[];
  try {
    names = fs.readdirSync(path.join(base, SET_ASIDE_DIR));
  } catch {
    return out;
  }
  for (const session of names) {
    if (session.endsWith('.tmp')) continue;
    try {
      const x = parseSetAside(fs.readFileSync(path.join(base, SET_ASIDE_DIR, session), 'utf8'));
      if (x && now < x.at + SLOT_GRANT_MS && x.at < now + SLOT_GRANT_MS) out[session] = { since: new Date(x.since).toISOString(), at: new Date(x.at).toISOString() };
    } catch {
      // removed since the folder was read
    }
  }
  return out;
}

/**
 * w11648: since when the portals could have resumed another worker asleep in line, for the time a sleeper may hold a released slot
 * (ffuSlots.ts SLEEPER_HOLD_MS). `note` is called with each write of the facts, about every 30 seconds: time under memory pressure (nobody is
 * resumed then) and time a slot was set aside for one resumed worker do not count against the next. A daemon's restart starts it anew.
 */
export class SleeperClock {
  private from: number | undefined;
  /** `aside`: whether a slot is set aside for a resumed worker now (readSetAsides, read off the daemon's loop: w10397). */
  note(steady: boolean, aside: boolean, now: number): string | undefined {
    if (!steady) return void (this.from = undefined);
    if (this.from === undefined || aside) this.from = now;
    return new Date(this.from).toISOString();
  }
}

/**
 * Make the folder say what `by`'s portal says (`owners`: its own word, never the merged one): its set-asides written, those it
 * ended or that ran out removed; another daemon's are left alone until they run out. True when anything changed.
 */
export function keepSetAsides(base: string, by: string, owners: NonNullable<CleanupFacts['owners']>, now: number): boolean {
  const dir = path.join(base, SET_ASIDE_DIR);
  const want = new Map<string, string>();
  for (const [session, o] of Object.entries(owners)) {
    const at = Date.parse(o.slotGranted ?? '');
    if (at && now < at + SLOT_GRANT_MS && /^[\w-]+$/.test(session)) want.set(session, `since=${Date.parse(o.slotWait ?? '') || at} at=${at} by=${by}\n`);
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    if (!want.size) return false;
  }
  let changed = false;
  for (const name of names) {
    const file = path.join(dir, name);
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (text === want.get(name)) {
      want.delete(name);
      continue;
    }
    const x = parseSetAside(text);
    if (want.has(name) || (x && x.by !== by && now < x.at + SLOT_GRANT_MS) || (!x && name.endsWith('.tmp'))) continue;
    fs.rmSync(file, { force: true });
    changed = true;
  }
  if (want.size) fs.mkdirSync(dir, { recursive: true });
  for (const [session, text] of want) {
    const tmp = path.join(dir, `${session}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, path.join(dir, session));
    changed = true;
  }
  return changed;
}

/**
 * w10397: the workers asleep in the slot line, one file per worker, written by the daemon of the portal it is on. A sleeping
 * worker stamps no place of its own, and what kept it was the portal's word in the clean-up facts: missing while the other
 * daemon on this root is silent, between two portals during a move, and once a set-aside ran out before the worker could
 * start. Its place then began again behind workers that asked later (LothDesktop, 2026-12-26). The file holds the place over those gaps.
 */
export const SLEEPERS_DIR = '.asleep';
/** A sleeper's file is stamped again this often while its portal is linked. */
const SLEEPER_STAMP_MS = 5 * 60_000;
/** How long after its last sleep a worker's place waits for it: to be started, or to be known to its new portal. */
export const SLEEPER_KEEP_MS = 30 * 60_000;

export type Sleepers = NonNullable<CleanupFacts['asleep']>;
interface SleeperFile {
  since: number;
  at: number;
  asleep: boolean;
  rank: number;
  by: string;
}

function parseSleeper(text: string): SleeperFile | undefined {
  const m = /^since=(\d+) at=(\d+) asleep=([01]) rank=(\d+) by=(\S*)\n/.exec(text);
  return m ? { since: Number(m[1]), at: Number(m[2]), asleep: m[3] === '1', rank: Number(m[4]), by: m[5] } : undefined;
}

const sleeperText = (x: SleeperFile) => `since=${x.since} at=${x.at} asleep=${x.asleep ? 1 : 0} rank=${x.rank} by=${x.by}\n`;

/** Whether a sleeper's file still says anything: asleep, for UNSURE_KEEP_MS after its daemon's last word; awake, for SLEEPER_KEEP_MS. */
const sleeperStands = (x: SleeperFile, now: number) => now - x.at < (x.asleep ? UNSURE_KEEP_MS : SLEEPER_KEEP_MS) && x.at < now + SLEEPER_KEEP_MS;

function sleeperFiles(base: string): Map<string, SleeperFile | undefined> {
  const out = new Map<string, SleeperFile | undefined>();
  let names: string[];
  try {
    names = fs.readdirSync(path.join(base, SLEEPERS_DIR));
  } catch {
    return out;
  }
  for (const name of names) {
    if (name.endsWith('.tmp')) continue;
    try {
      out.set(name, parseSleeper(fs.readFileSync(path.join(base, SLEEPERS_DIR, name), 'utf8')));
    } catch {
      // removed since the folder was read
    }
  }
  return out;
}

export function readSleepers(base: string, now: number): Sleepers {
  const out: Sleepers = {};
  for (const [session, x] of sleeperFiles(base)) {
    if (x && sleeperStands(x, now)) out[session] = { since: new Date(x.since).toISOString(), at: new Date(x.at).toISOString(), asleep: x.asleep, rank: x.rank };
  }
  return out;
}

/**
 * Put `by`'s portal's sleepers on file (`owners`: its own word, while it is linked). The oldest `since` on file stands, whichever
 * daemon wrote it: a move to the other portal keeps the place. One that no longer sleeps is marked so and keeps its last stamp.
 * `served`: it has a slot, or had one since it went to sleep, so it keeps no place.
 */
export function keepSleepers(base: string, by: string, owners: NonNullable<CleanupFacts['owners']>, now: number, o: { rank: (session: string) => number; served: (session: string, since: number) => boolean }): void {
  const dir = path.join(base, SLEEPERS_DIR);
  const files = sleeperFiles(base);
  const put = (session: string, x: SleeperFile) => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${session}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, sleeperText(x));
    fs.renameSync(tmp, path.join(dir, session));
  };
  const drop = (session: string) => fs.rmSync(path.join(dir, session), { force: true });
  for (const [session, own] of Object.entries(owners)) {
    const slept = Date.parse(own.slotWait ?? '');
    if (!slept || !/^[\w-]+$/.test(session)) continue;
    const granted = Date.parse(own.slotGranted ?? '');
    // Its set-aside ran out and its portal still brings its resume (server/ffuSlotWait.ts resumeOnItsWay): awake, so it holds back
    // nobody, and stamped again, so its place outlasts SLEEPER_KEEP_MS.
    const asleep = !(granted && now >= granted + SLOT_GRANT_MS);
    const was = files.get(session);
    files.delete(session);
    if (o.served(session, slept)) {
      if (was) drop(session);
      continue;
    }
    const next: SleeperFile = { since: Math.min(slept, was && sleeperStands(was, now) ? was.since : Infinity), at: now, asleep, rank: o.rank(session), by };
    if (was && was.asleep === asleep && was.by === by && was.since === next.since && was.rank === next.rank && now - was.at < SLEEPER_STAMP_MS && was.at <= now) continue;
    put(session, next);
  }
  for (const [session, x] of files) {
    if (!x || !sleeperStands(x, now)) drop(session);
    else if (x.asleep && x.by === by) put(session, { ...x, asleep: false });
  }
}

/** The facts with the set-asides and the sleepers on file. */
export const withSetAsides = (facts: CleanupFacts | undefined, base: string, now: number): CleanupFacts | undefined =>
  facts ? { ...facts, setAside: readSetAsides(base, now), asleep: readSleepers(base, now) } : facts;

export interface RefusedLook {
  at: string;
  key: string;
  /** The priority it was judged for: a waiter above it is judged itself (the shorter limits go by priority). */
  rank: number;
  why: string;
}

const placeFile = (base: string, session: string) => path.join(base, PLACES_DIR, session.replace(/[^\w.-]/g, '_'));

function parsePlace(text: string): { since: number; seen: number } | undefined {
  const m = /^since=(\d+) seen=(\d+)\n/.exec(text);
  return m ? { since: Number(m[1]), seen: Number(m[2]) } : undefined;
}

export function readPlace(base: string, session: string): { since: number; seen: number } | undefined {
  try {
    return parsePlace(fs.readFileSync(placeFile(base, session), 'utf8'));
  } catch {
    return undefined;
  }
}

const placeText = (was: { since: number; seen: number } | undefined, now: number, keepMs: number) =>
  `since=${was && now - was.seen < keepMs ? was.since : now} seen=${now}\n`;

/** Stamp the session's place. Best effort: a folder this process may not write leaves the line as slots.json has it. */
export function keepPlace(base: string, session: string, now: number, keepMs: number): void {
  if (!session) return;
  try {
    fs.mkdirSync(path.join(base, PLACES_DIR), { recursive: true });
    fs.writeFileSync(placeFile(base, session), placeText(readPlace(base, session), now, keepMs));
  } catch {
    // the look itself still writes `seen` once it has the lock
  }
}

export function dropPlace(base: string, session: string): void {
  if (!session) return;
  for (const file of [placeFile(base, session), path.join(base, SLEEPERS_DIR, path.basename(placeFile(base, session)))]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // read by another take just now: it only ages out
    }
  }
}

/** The waiters with the newer of slots.json's `seen` and their place file's. */
export function mergePlaces(base: string, waiters: readonly FfuWaiter[]): FfuWaiter[] {
  return waiters.map((w) => {
    const p = readPlace(base, w.session);
    return p && p.seen > (Date.parse(w.seen) || 0) ? { ...w, seen: new Date(p.seen).toISOString() } : w;
  });
}

/** How old the portal's word may be and still keep a sleeping worker's place (the clean-up facts' own freshness). */
const SLEEP_FACTS_MS = 15 * 60_000;

const sleepKnown = (facts: CleanupFacts | undefined, now: number): boolean => !!facts?.connected && now - (Date.parse(facts.at) || 0) <= SLEEP_FACTS_MS;

const stranger = (facts: CleanupFacts | undefined, session: string): boolean => !!facts?.known && !knowsWorker(facts, session);

/** Whether the facts cannot say if this session sleeps in line. */
const noWord = (facts: CleanupFacts | undefined, session: string, now: number): boolean => !sleepKnown(facts, now) || !facts?.owners || (!facts.owners[session] && stranger(facts, session));

/** w10397: whether it slept in line, or had a slot set aside, within SLEEPER_KEEP_MS: its place waits for it, though it asks for nothing. */
export const sleptLately = (facts: CleanupFacts | undefined, session: string, now: number): boolean =>
  now - Math.max(Date.parse(facts?.asleep?.[session]?.at ?? '') || 0, grantedAt(facts, session)) < SLEEPER_KEEP_MS;

/**
 * w10898: whether the portal says this session sleeps in the slot line (SessionOwner.slotWait: its blocked_on for a slot, or its
 * resume for one a few minutes ago). It counts as asking: its place is kept, and the slot it is resumed for goes to nobody
 * behind it. Not on a lost link or old facts, so a slot is never held back for a worker nobody will resume. Nor once its resume
 * is SLOT_GRANT_MS old (w11473), by this computer's own clock, should the portal's word of the end come late.
 * w10397: where the facts say nothing of it (the other daemon is silent, or it is between two portals), its own portal's daemon's
 * last word on file stands for SLEEP_FACTS_MS.
 */
export function sleepsInLine(facts: CleanupFacts | undefined, session: string, now: number): boolean {
  if (facts?.setAside?.[session] && now < grantEnds(facts, session)) return true;
  if (noWord(facts, session, now)) {
    const f = facts?.asleep?.[session];
    return !!f?.asleep && now - Date.parse(f.at) <= SLEEP_FACTS_MS;
  }
  const o = facts?.owners?.[session];
  return !!o?.slotWait && !(o.slotGranted && now >= grantEnds(facts, session));
}

/** When (ms) the slot set aside for a resumed worker is anybody's again. */
export const grantEnds = (facts: CleanupFacts | undefined, session: string): number => grantedAt(facts, session) + SLOT_GRANT_MS;

/** When (ms) a slot was last set aside for the session, by its portal's word or the file here, the newer; 0: never. */
export const grantedAt = (facts: CleanupFacts | undefined, session: string): number =>
  Math.max(Date.parse(facts?.owners?.[session]?.slotGranted ?? '') || 0, Date.parse(facts?.setAside?.[session]?.at ?? '') || 0);

/**
 * w11362: whether fresh portal facts prove this session is no longer waiting for a build slot — its wait changed to
 * anything other than a slot (blocked on CI/request, waiting on a person, DONE/closed) or it stopped for good without a
 * slot wait. False when facts are missing, disconnected or stale (never drops a waiter when unsure).
 */
export function leftSlotLine(facts: CleanupFacts | undefined, session: string, now: number): boolean {
  if (!facts || !sleepKnown(facts, now)) return false;
  if (stranger(facts, session)) return false; // another portal's worker: its place in line is that portal's (w11563)
  if (sleepsInLine(facts, session, now)) return false;
  if (!facts?.owners) return false;
  const o = facts.owners[session];
  const live = !!facts.live?.includes(session);
  // w10397: not yet started for the slot it slept for, or on its way to another portal: gone only once that is SLEEPER_KEEP_MS ago
  const lately = sleptLately(facts, session, now);
  if (!o) return !live && !lately;
  const mine = o.requests.filter((r) => r.with);
  if (mine.length > 0 && !mine.some((r) => r.status === 'active' || (lately && r.status === 'queued'))) return true;
  if (!live) return !lately;
  return false;
}

/**
 * w10337: whether the portal resumed this session for a free slot minutes ago and it has taken none since (held, or given back):
 * that slot is its and nobody else's (w11473), once. One that holds a slot has what it was resumed for.
 */
export function grantedSlot(facts: CleanupFacts | undefined, st: FfuSlotState, session: string, now: number): boolean {
  const at = sleepsInLine(facts, session, now) ? grantedAt(facts, session) : 0;
  if (!at) return false;
  const since = (iso: string | undefined) => (Date.parse(iso ?? '') || 0) >= at;
  return !st.slots.some((s) => (s.freedFrom === session && since(s.freedAt)) || s.holder === session) && !st.released?.some((r) => r.session === session && since(r.at));
}

/** How long a waiter the portal's word is missing for is kept on file: it counts for nothing until that word is back. */
const UNSURE_KEEP_MS = 24 * 3_600_000;

/**
 * w10337: the waiters to keep on file beside `line` while the link is lost or the facts are old: each may be asleep in line. Every
 * daemon restart wrote the line without them, so they came back behind workers that asked later (m3, 2026-12-25, 7b5541d5).
 * Only one the portal last said sleeps there, or while it has not said yet: a worker that left keeps no place.
 * w10397: and one no portal here knows, however fresh the facts: it is moving from one to the other.
 */
export const unsureWaiters = (facts: CleanupFacts | undefined, all: readonly FfuWaiter[], line: readonly FfuWaiter[], now: number): FfuWaiter[] =>
  all.filter((w) => now - (Date.parse(w.seen) || 0) < UNSURE_KEEP_MS && (stranger(facts, w.session) || (!sleepKnown(facts, now) && (!facts?.owners || !!facts.owners[w.session]?.slotWait))) && !line.some((x) => x.session === w.session));

/** What a refusal was judged on, but for what only time or a checkout changes: the slots, their holders' state, who is queued. */
export function refusalKey(st: FfuSlotState, max: number, facts: CleanupFacts | undefined): string {
  const holders = st.slots.map((s) => {
    const o = s.holder ? facts?.owners?.[s.holder] : undefined;
    return [s.id, s.holder ?? '', s.branch ?? '', s.freedFrom ?? '', s.holder ? !!facts?.live?.includes(s.holder) : '', o?.requests.map((r) => `${r.id}:${r.status}:${r.with ? 1 : 0}:${r.priority ?? ''}`) ?? ''];
  });
  const asleep = (st.waiters ?? []).filter((w) => facts?.owners?.[w.session]?.slotWait || facts?.asleep?.[w.session]?.asleep).map((w) => w.session);
  return JSON.stringify([max, !!facts?.connected, facts?.ffuQueued ?? [], holders, asleep, Object.keys(facts?.setAside ?? {}).sort()]);
}

/**
 * The remembered refusal, when it answers this session's look too: it holds no slot, none was swept from it, no rescue waits to
 * be told to it, and it is no more urgent than the look that was judged. `inLine`: only for a session already in line (a look
 * outside the lock, which cannot add it).
 */
export function standingRefusal(st: FfuSlotState, o: { session: string; branch?: string; max: number; facts?: CleanupFacts; rank: number; now: number; freshMs: number; inLine: boolean }): string | undefined {
  const r = st.refused;
  const age = r ? o.now - (Date.parse(r.at) || 0) : Infinity;
  if (!r || !o.session || age < 0 || age >= o.freshMs || o.rank > r.rank) return undefined;
  if (st.slots.some((s) => s.holder === o.session || s.freedFrom === o.session)) return undefined;
  if (st.rescues?.some((x) => x.holder === o.session && !x.told)) return undefined;
  if (o.inLine) {
    const me = st.waiters?.find((w) => w.session === o.session);
    if (!me || me.disk || (o.branch && me.branch !== o.branch)) return undefined;
  }
  return refusalKey(st, o.max, o.facts) === r.key ? r.why : undefined;
}

/**
 * The daemon's look for a waiter without a process: slots.json and the facts read off the event loop, the remembered refusal,
 * the place stamped. Undefined: a real look is due. Under load a waiter's look cost a node start every 30 s.
 */
export async function lookWithoutRun(o: { base: string; factsFile: string; session: string; branch?: string; max: number; rank: (f: CleanupFacts | undefined, session: string) => number; state: (text: string) => FfuSlotState; now: () => number; keepMs: number; write?: (f: () => Promise<void>) => Promise<void> }): Promise<string | undefined> {
  try {
    const st = o.state(await fs.promises.readFile(path.join(o.base, 'slots.json'), 'utf8'));
    if (!st.refused) return undefined;
    const now = o.now();
    const facts = withSetAsides(JSON.parse(await fs.promises.readFile(o.factsFile, 'utf8')) as CleanupFacts, o.base, now);
    const why = standingRefusal(st, { session: o.session, branch: o.branch, max: o.max, facts, rank: o.rank(facts, o.session), now, freshMs: REFUSAL_FRESH_MS, inLine: true });
    if (why === undefined) return undefined;
    const f = placeFile(o.base, o.session);
    const was = parsePlace(await fs.promises.readFile(f, 'utf8').catch(() => ''));
    // The place must be stamped, or the line would read this waiter as gone: a real look then.
    const stamp = async () => {
      await fs.promises.mkdir(path.dirname(f), { recursive: true });
      await fs.promises.writeFile(f, placeText(was, now, o.keepMs));
    };
    await (o.write ? o.write(stamp) : stamp());
    return why;
  } catch {
    return undefined;
  }
}
