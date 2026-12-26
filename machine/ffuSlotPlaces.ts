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

/** The facts with the set-asides on file. */
export const withSetAsides = (facts: CleanupFacts | undefined, base: string, now: number): CleanupFacts | undefined => (facts ? { ...facts, setAside: readSetAsides(base, now) } : facts);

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
  try {
    fs.rmSync(placeFile(base, session), { force: true });
  } catch {
    // read by another take just now: it only ages out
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

/**
 * w10898: whether the portal says this session sleeps in the slot line (SessionOwner.slotWait: its blocked_on for a slot, or its
 * resume for one a few minutes ago). It counts as asking: its place is kept, and the slot it is resumed for goes to nobody
 * behind it. Not on a lost link or old facts, so a slot is never held back for a worker nobody will resume. Nor once its resume
 * is SLOT_GRANT_MS old (w11473), by this computer's own clock, should the portal's word of the end come late.
 */
export function sleepsInLine(facts: CleanupFacts | undefined, session: string, now: number): boolean {
  if (facts?.setAside?.[session] && now < grantEnds(facts, session)) return true;
  const o = sleepKnown(facts, now) ? facts?.owners?.[session] : undefined;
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
  if (facts.known && !knowsWorker(facts, session)) return false; // another portal's worker: its place in line is that portal's (w11563)
  if (sleepsInLine(facts, session, now)) return false;
  if (!facts?.owners) return false;
  const o = facts.owners[session];
  const live = !!facts.live?.includes(session);
  if (!o) return !live;
  const mine = o.requests.filter((r) => r.with);
  if (mine.length > 0 && !mine.some((r) => r.status === 'active')) return true;
  if (!live) return true;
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
 */
export const unsureWaiters = (facts: CleanupFacts | undefined, all: readonly FfuWaiter[], line: readonly FfuWaiter[], now: number): FfuWaiter[] =>
  sleepKnown(facts, now) ? [] : all.filter((w) => now - (Date.parse(w.seen) || 0) < UNSURE_KEEP_MS && (!facts?.owners || !!facts.owners[w.session]?.slotWait) && !line.some((x) => x.session === w.session));

/** What a refusal was judged on, but for what only time or a checkout changes: the slots, their holders' state, who is queued. */
export function refusalKey(st: FfuSlotState, max: number, facts: CleanupFacts | undefined): string {
  const holders = st.slots.map((s) => {
    const o = s.holder ? facts?.owners?.[s.holder] : undefined;
    return [s.id, s.holder ?? '', s.branch ?? '', s.freedFrom ?? '', s.holder ? !!facts?.live?.includes(s.holder) : '', o?.requests.map((r) => `${r.id}:${r.status}:${r.with ? 1 : 0}:${r.priority ?? ''}`) ?? ''];
  });
  const asleep = (st.waiters ?? []).filter((w) => facts?.owners?.[w.session]?.slotWait).map((w) => w.session);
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
