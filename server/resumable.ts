import { gateSetter, gatesOf, isWith } from '../shared/blockers.ts';
import { effectivePriority } from '../shared/effectivePriority.ts';
import { isFfuCargoWork } from '../shared/capacity.ts';
import { resumeOnItsWay, slotWaitsOf } from './ffuSlotWait.ts';
import { priorityRank, WORK_OPEN, type HeldCheckIn, type SessionStatus, type WorkItem, type WorkPriority } from '../shared/types.ts';

/** A request that still waits for its workers: open, or stalled (the ledger's follow-ups resume it). Never a closed one (w3656). */
const stillWaits = (w: WorkItem) => w.status !== 'merged' && (WORK_OPEN.includes(w.status) || w.status === 'stalled');
/** ownGates of a request without one: nearly every request, so no array is made for each. Never written to. */
const NO_GATES: readonly string[] = [];

/**
 * The sessions whose temp folder must survive while they are stopped (w1097): a worker that a request it is on still
 * waits for (its newest worker, or one with a gate of its own on it, ownGates), or one with a check-in pending (`wakes`), so it will be resumed and expects its files (lothsahn, 2026-10-12: "For w1097 why are workers deleting stuff
 * in temp? Can't we have the cleanup process when a worker is done do this for them so the worker doesn't have to worry
 * about it?"). A worker is "done" when every request it is on is closed or with another worker (AgentManager.workOver's
 * rule, server/agents.ts), not when its process ends: a wait for CI, a person or a pause (LothDesktop's V: grow,
 * 2026-10-12) ends the process too, and the sweep of w913 emptied those folders (dcf976fc on w1086 lost its "before"
 * clips and a player build in progress). A stalled request counts as open here: the ledger's follow-ups resume it.
 *
 * A closed request no longer counts (w3656, lothsahn, 2026-11-08: "once a request closes, why doesn't its temp directory
 * get cleaned up?"). From w1575 to w3656 a done, rejected or cancelled request kept its worker resumable for 7 days in case
 * it was reopened, and the folder with it: LothDesktop's tmp reached 166 GB, a closed request's 27 GB clone among it. Its
 * folder now goes once nothing wrote in it for closedSessionMinutes (installLeftovers.ts closedSessions); a reopen within
 * that time still finds it, a later one clones again.
 *
 * A request handed to another worker no longer ends the hold either (w4671, lothsahn, 2026-11-18: "the cleanup never deletes
 * the temp folder of a worker whose request is open, stalled or blocked, including a worker that's stopped and waiting to
 * resume"): every worker an open or stalled request is or was on counts (workersOf), its newest or not, until it closes.
 */
export function resumableSessions(sessionIds: Iterable<string>, work: Iterable<WorkItem>, _now = Date.now(), wakes: Iterable<string> = []): string[] {
  return resumableIn(resumableIndex(work), sessionIds, wakes);
}

/** resumableSessions from a read of the ledger made once for many machines (resumableIndex). */
export function resumableIn(index: ResumableIndex, sessionIds: Iterable<string>, wakes: Iterable<string> = []): string[] {
  const woken = new Set<string>(wakes);
  return [...sessionIds].filter((sid) => woken.has(sid) || index.waited.has(sid)).sort();
}

/**
 * What the ledger says of the sessions requests still wait for, read ONCE for every computer (w8938): who is waited for,
 * the requests each of them is on, who set a gate of their own, and the check-ins that blocks hold. The machines heartbeat
 * asks all of it every 20 s for each connected computer (MachineManager.pushResumable); asked per computer, it was four
 * passes over the whole ledger for each, the last of them making two Sets and several arrays for every request, closed
 * ones included (64 MB a beat on a ledger of 9000 requests and 6 computers, scripts/bench-resumable.ts). The portal's stall
 * profile of 2026-12-10T05:13Z: a block of 1.8 s, 1.3 s of it under pushResumable, 1.2 s in the function that made those
 * Sets.
 *
 * Read again at every use and never kept between two: the answers also depend on the sessions and on each machine's
 * record, a request is changed in place before it is saved (Store.workRev counts the saves, not the changes), and a stale
 * answer lets a machine sweep the temp folder of a worker that will be resumed (w1097, w4671).
 */
export interface ResumableIndex {
  /** Every worker of a request that still waits (eachWorker of each open or stalled one). */
  waited: Set<string>;
  /**
   * The requests of each waited-for session, closed ones included, in ledger order. A session nothing waits for has no
   * entry: it owns nothing (ownersIn), and nearly every closed request's worker is one, so nothing is made for them.
   */
  bySession: Map<string, WorkItem[]>;
  /** The requests with a gate that a worker of theirs set for its own part (ownGates), and who set it; no entry without one. */
  gated: Map<WorkItem, Set<string>>;
  /** The check-ins that blocks hold on requests that still wait (WorkItem.heldCheckIns, w3120), a gate's resume left out, in ledger order. */
  held: HeldCheckIn[];
  /** w10073: open Queued FFU requests (priority rank + optional machine filter), collected in the same single ledger pass. */
  ffuQueued: { rank: number; needs?: string[] }[];
}

export function resumableIndex(work: Iterable<WorkItem>): ResumableIndex {
  // Looped over twice below, and an iterator (Store.work.values()) can be read only once.
  const all: readonly WorkItem[] = Array.isArray(work) ? work : [...work];
  const waited = new Set<string>();
  const gated = new Map<WorkItem, Set<string>>();
  const held: HeldCheckIn[] = [];
  const ffuQueued: { rank: number; needs?: string[] }[] = [];
  const wait = (sid: string) => waited.add(sid);
  for (const w of all) {
    if (!stillWaits(w)) continue;
    const own = ownGates(w);
    if (own.length) gated.set(w, new Set(own));
    eachWorker(w, own, wait);
    if (w.heldCheckIns) for (const h of w.heldCheckIns) if (!h.resume) held.push(h);
    if (w.status === 'queued' && !w.pair && isFfuCargoWork(w)) {
      ffuQueued.push({ rank: priorityRank(effectivePriority(w)), ...(w.queuedFor?.needs?.length ? { needs: w.queuedFor.needs.map((n) => n.toLowerCase()) } : {}) });
    }
  }
  const bySession = new Map<string, WorkItem[]>();
  // A request names a worker twice when it is on it and set its gate: every mention of one request comes before the next
  // request's, so a list that ends with this request has it already.
  const on = (sid: string, w: WorkItem) => {
    if (!waited.has(sid)) return;
    const list = bySession.get(sid);
    if (!list) bySession.set(sid, [w]);
    else if (list[list.length - 1] !== w) list.push(w);
  };
  for (const w of all) eachWorker(w, w.blocked ? gated.get(w) : undefined, on);
  return { waited, bySession, gated, held, ffuQueued };
}

/**
 * Every worker request `w` is or was on (w4671), `own` being its ownGates: its sessionIds, the workers moved off it (WorkItem.movedOff) and those with
 * a gate of their own on it (ownGates). While `w` is open or stalled each of them keeps its temp folder, not only the one it
 * is with now (isWith): the rule keys on the request being open, not on which worker holds it. A move (stop_agent move_to,
 * a hand-back) takes the request off its worker (Orchestrators.moveOff: out of sessionIds, into movedOff) before any other is
 * placed, and that worker can be the one resumed: on lothdesktop, 2026-11-18, w4643 was moved off b063d65c at 03:18:45Z to go
 * to m5 ("moved off it, not placed yet"), the session sweep emptied ffa-b063d65c at 03:28:52Z (step 1, three finished timed
 * legs: player logs, tour output, runs.txt, the leg scripts), and b063d65c was resumed on w4643 at 06:53Z. The folder goes
 * once the request closes (installLeftovers.ts closedSessions, w3656).
 *
 * `fn` hears each of them, one more than once when the request names it twice (its worker that also set its gate), and
 * nothing is built to tell them apart: this runs for every request of the ledger at each heartbeat (w8938).
 */
function eachWorker(w: WorkItem, own: Iterable<string> | undefined, fn: (sid: string, w: WorkItem) => void): void {
  for (const sid of w.sessionIds) fn(sid, w);
  if (w.movedOff) for (const sid of Object.keys(w.movedOff)) fn(sid, w);
  if (own) for (const sid of own) fn(sid, w);
}

/**
 * The workers that set a gate on open request `w` for their own part (blocked_on: CI, a PR, a request; w2987). FF Factory
 * resumes each when its gate clears, whatever else the request does meanwhile: another leg linked later, the request Active
 * again, or the worker taken off `sessionIds` (w2566's pass at 12:40Z on 2026-11-03 took 50e2b52d off w2895 while its CI
 * gate on ffu #135 stayed; its folder then counted as nobody's, and its ffu clone and rust.sh were gone when CI resumed it).
 */
function ownGates(w: WorkItem): readonly string[] {
  if (!stillWaits(w) || !w.blocked) return NO_GATES;
  return gatesOf(w).flatMap((g) => gateSetter(g) ?? []);
}

/** A request a session is on, as a machine's clean-up needs it (w1379). */
export interface OwnedRequest {
  /** "w1332". */
  id: string;
  status: string;
  /** The session is the one the request is with now (shared/blockers.ts isWith), not an earlier worker it moved on from. */
  with: boolean;
  /** w8597: the request's priority, so a machine's ffu slot line puts an urgent waiter first (machine/ffuSlots.ts lineOf). Absent from an older portal: normal. */
  priority?: WorkPriority;
}

/** What the ledger says about one session, for the clean-up of its folders on a machine (w1379). */
export interface SessionOwner {
  /** The machine sandbox it works in, when it has one: a sandbox's build and capture output belongs to its worker. */
  sandbox?: string;
  requests: OwnedRequest[];
  /**
   * w10898: its turn is over and every request it is on waits on CI (ciWaitGates): its computer frees its ffu slot by itself once
   * all in it is pushed and no build runs there (machine/ffuSlots.ts slotFree). Absent from an older portal: the older rules hold.
   */
  ciWait?: true;
  /**
   * w10898: since when (ISO) it sleeps in this machine's ffu slot line, or was just resumed for a slot there (server/ffuSlotWait.ts):
   * its place is kept and no worker behind it takes the slot. Absent from an older portal.
   */
  slotWait?: string;
  /**
   * w10337: when (ISO) it was resumed for a free slot there, for SLOT_GRANT_MS: the workers still asleep in line, before it or not,
   * wait behind it, as they cannot take the slot. Absent from an older portal: they went first, and the slot stayed empty.
   * w10397: one older than that: its start is still refused; no slot is kept for it, and its place is.
   */
  slotGranted?: string;
}

/**
 * The CI gates a session waits on (w846), `w12: CI on owner/repo#3` each, or undefined: every open request it is on is Blocked, and
 * on a CI gate of its own or the dispatcher's, never another worker's on the same request (w1094). `items`: the requests it is on.
 */
export function ciWaitGates(items: Iterable<WorkItem>, session: string): string[] | undefined {
  const mine = [...items].filter((w) => isWith(w, session) && WORK_OPEN.includes(w.status));
  if (!mine.length || !mine.every((w) => w.status === 'blocked' && w.blocked)) return undefined;
  const ci = mine.flatMap((w) => gatesOf(w).filter((g) => g.kind === 'ci' && (!gateSetter(g) || gateSetter(g) === session)).map((g) => `${w.id}: CI on ${g.ref}`));
  return ci.length ? ci : undefined;
}

/**
 * The sessions of a machine with at least one request that is not closed (open or stalled), each with every request
 * it is on, closed ones included. A session missing from the result has no live request: its requests are closed or it
 * has none, and nothing waits for its folders (w1379: the machine's `ff-leftovers folders` says so to a clean-up worker;
 * before it, w1374's worker kept a hand-written list of the stopped workers that would resume, and left out a735f37c,
 * on w1332, stalled that day, whose builds and preview clips it deleted).
 */
export function ownersOf(sessions: Iterable<{ id: string; machineSandbox?: string; status?: SessionStatus }>, work: Iterable<WorkItem>): Record<string, SessionOwner> {
  return ownersIn(resumableIndex(work), sessions);
}

const slotWaitOf = (mine: readonly WorkItem[], session: string): { slotWait?: string; slotGranted?: string } => {
  const now = Date.now();
  const waits = slotWaitsOf(mine, now).filter((x) => x.session === session);
  const w = waits.find((x) => x.granted) ?? waits[0];
  return w ? { slotWait: w.since, ...(w.granted ? { slotGranted: w.grantedAt } : {}) } : (resumeOnItsWay(mine, session, now) ?? {});
};

/** ownersOf from a read of the ledger made once for many machines (resumableIndex; w2026: the requests by session, not a scan of every request per session). */
export function ownersIn(index: ResumableIndex, sessions: Iterable<{ id: string; machineSandbox?: string; status?: SessionStatus }>): Record<string, SessionOwner> {
  const out: Record<string, SessionOwner> = {};
  for (const s of sessions) {
    const mine = index.bySession.get(s.id);
    if (!mine?.some((w) => stillWaits(w))) continue;
    out[s.id] = {
      ...(s.machineSandbox ? { sandbox: s.machineSandbox } : {}),
      requests: mine.map((w) => ({ id: w.id.toLowerCase(), status: w.status, with: isWith(w, s.id) || !!index.gated.get(w)?.has(s.id), ...(w.priority ? { priority: effectivePriority(w) } : {}) })).sort((a, b) => a.id.localeCompare(b.id)),
      // blocked_on is called mid-turn: only once the turn is over (w10898)
      ...((s.status === 'idle' || s.status === 'stopped') && ciWaitGates(mine, s.id) ? { ciWait: true as const } : {}),
      ...slotWaitOf(mine, s.id),
    };
  }
  return out;
}

/**
 * w4588: the open (or stalled) requests a session was on that are now with another worker, from its ownersOf entry: a
 * w2046 room move or a resume elsewhere took them on. They still wait for what the old worker left that serves them, so
 * the machine's leftover sweep gives those processes a waited-for worker's grace (machine/leftovers.ts sessionVerdict),
 * not the 2 min of a worker whose work is over: on lothdesktop, 2026-11-17, w4554 moved from worker 974429a3 to biscuit at
 * 15:41:31Z, and the sweep said "no request waits for it" of 974429a3's processes 55 s later.
 */
export function movedRequestsOf(owner: SessionOwner | undefined): string[] {
  if (!owner) return [];
  return owner.requests.filter((r) => !r.with && r.status !== 'merged' && (WORK_OPEN.includes(r.status as WorkItem['status']) || r.status === 'stalled')).map((r) => r.id);
}
