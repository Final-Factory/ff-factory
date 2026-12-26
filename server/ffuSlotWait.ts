/**
 * w10898: a worker with ffu code to compile and no slot free ends its turn (blocked_on with ffu_slot: true) and is resumed when
 * a slot on its computer is its to take, in its turn. On 2026-12-24 two m3 workers that found both slots held opened ffu PRs
 * #3412 and #3413 that nothing had compiled, so CI was the first compile.
 *
 * The portal keeps the wait (WorkBlocker kind `ffuslot`) and tells the computer's daemon who sleeps in its line
 * (SessionOwner.slotWait), so the place is kept and a worker behind it does not take the slot first (machine/ffuSlots.ts
 * lineOf, waitersAhead). An older daemon ignores the mark: the worker is resumed when a slot shows free, and may find it taken.
 */
import { ffuSlotFreeOf, ffuWaiterAsking, heavyBarredFor, heavyBarredOn, heavyPausedFor } from '../shared/capacity.ts';
import { SLOT_GRANT_MS } from '../shared/ffuSlots.ts';
import { gateSetter, gatesOf, isWith } from '../shared/blockers.ts';
import { priorityRank, WORK_OPEN, type FfuSlotsReport, type WorkItem } from '../shared/types.ts';

export { SLOT_GRANT_MS };

/** A worker asleep in a computer's slot line, or (`granted`) just resumed for a slot it has not taken yet. */
export interface SlotWait {
  session: string;
  machine: string;
  /** When its wait began (ISO). */
  since: string;
  rank: number;
  granted?: true;
  /** With `granted`: when it was resumed (ISO). */
  grantedAt?: string;
  /** w11596: no slot goes to it for now (noNewHeavyWork with an end): it keeps its place, and holds back nobody who may have one. */
  paused?: true;
}

const isOpenOrStalled = (w: WorkItem): boolean => WORK_OPEN.includes(w.status) || w.status === 'stalled';

const isOnSession = (w: WorkItem, session: string): boolean =>
  w.sessionIds.includes(session) || !!w.movedOff?.[session] || (!!w.blocked && gatesOf(w).some((g) => gateSetter(g) === session));

/**
 * w11435: index open/stalled work items by session (sessionIds, movedOff, gate setters) in one pass so slotLineRank,
 * slotWaitsOf, and ffuSlotTurn never scan the full ledger or rebuild filtered arrays per session.
 */
export function openWorkBySession(items: Iterable<WorkItem>): Map<string, WorkItem[]> {
  const bySession = new Map<string, WorkItem[]>();
  for (const w of items) {
    if (!isOpenOrStalled(w)) continue;
    let seen: Set<string> | undefined;
    const add = (sid: string) => {
      if (seen?.has(sid)) return;
      (seen ??= new Set()).add(sid);
      const list = bySession.get(sid);
      if (list) list.push(w);
      else bySession.set(sid, [w]);
    };
    for (const sid of w.sessionIds) add(sid);
    if (w.movedOff) for (const sid of Object.keys(w.movedOff)) add(sid);
    if (w.blocked) for (const g of gatesOf(w)) {
      const sid = gateSetter(g);
      if (sid) add(sid);
    }
  }
  return bySession;
}

/**
 * w10337: a session's priority in the slot line, by the daemon's own rule (machine/ffuSlots.ts sessionPriority): the highest of the
 * open requests it is on. By the blocked request alone, a worker with another, urgent request was first in the daemon's line and not
 * in the portal's, so a free slot went to nobody while a worker between the two kept asking.
 */
export function slotLineRank(items: Iterable<WorkItem>, session: string): number {
  let withMax = -Infinity;
  let onMax = -Infinity;
  for (const w of items) {
    if (!isOpenOrStalled(w) || !isOnSession(w, session)) continue;
    const r = priorityRank(w.priority ?? 'normal');
    if (r > onMax) onMax = r;
    if ((withMax === -Infinity || r > withMax) && isWith(w, session)) withMax = r;
  }
  if (withMax !== -Infinity) return withMax;
  return onMax !== -Infinity ? onMax : priorityRank('normal');
}

/**
 * The sleepers and resumed workers of these requests. w11473: a worker that waits under several requests is one waiter that takes
 * one slot (dd82c030 waited under five): one wait, the oldest at its highest priority, and one grant, the newest.
 */
export function slotWaitsOf(items: Iterable<WorkItem>, now: number, bySession?: ReadonlyMap<string, readonly WorkItem[]>): SlotWait[] {
  const out: SlotWait[] = [];
  const seen = new Map<string, SlotWait>();
  const put = (x: SlotWait) => {
    const key = `${x.session} ${x.machine} ${x.granted ? 'granted' : 'asleep'}`;
    const had = seen.get(key);
    if (!had) {
      seen.set(key, x);
      out.push(x);
      return;
    }
    if (Date.parse(x.since) < Date.parse(had.since)) had.since = x.since;
    if (x.rank > had.rank) had.rank = x.rank;
    if (!x.paused) delete had.paused;
    if (x.grantedAt && Date.parse(x.grantedAt) > (Date.parse(had.grantedAt ?? '') || 0)) had.grantedAt = x.grantedAt;
  };
  const open: WorkItem[] = [];
  for (const w of items) if (WORK_OPEN.includes(w.status)) open.push(w);
  let index = bySession;
  // the open requests of the session: a yes for any of them lets it take a slot (heavyBarredFor)
  const barOf = (session: string, w: WorkItem, machine: string): 'off' | 'paused' | undefined => {
    if (!heavyBarredOn(w, machine)) return undefined;
    if (!index) index = openWorkBySession(open);
    const mine = (index.get(session) ?? []).filter((x) => WORK_OPEN.includes(x.status) && isWith(x, session));
    return !heavyBarredFor(mine, machine) ? undefined : heavyPausedFor(mine, machine, now) ? 'paused' : 'off';
  };
  for (const w of open) {
    const rank = priorityRank(w.priority ?? 'normal');
    if (w.status === 'blocked' && w.blocked) {
      for (const g of gatesOf(w)) {
        const session = g.kind === 'ffuslot' ? gateSetter(g) : undefined;
        // w11267: no slot there is coming to work the computer takes no more of: it holds no place before work that may have one
        // w11596: unless the setting has an end (heavyPausedFor): its place is kept
        const bar = session && g.ref ? barOf(session, w, g.ref) : undefined;
        if (session && g.ref && bar !== 'off') put({ session, machine: g.ref.toLowerCase(), since: g.at, rank, ...(bar ? { paused: true as const } : {}) });
      }
    }
    // w11362: a slot grant only holds while the request is still active and the worker has not moved off it (blocked on
    // CI/request, waiting on a person, done, or moved off releases the 10-min reservation immediately).
    if (w.status === 'active') {
      for (const g of w.slotGrants ?? []) {
        if (!w.movedOff?.[g.session] && now - (Date.parse(g.at) || 0) < SLOT_GRANT_MS) put({ session: g.session, machine: g.machine.toLowerCase(), since: g.since, rank, granted: true, grantedAt: g.at, ...(barOf(g.session, w, g.machine) === 'paused' ? { paused: true as const } : {}) });
      }
    }
  }
  return out;
}

/** Those of `waits` on `machine` that hold no slot in its report: each will take one before a new FFU worker there does. Not one that gets none for now (w11596). */
export const slotSleepers = (waits: readonly SlotWait[], machine: string, r: FfuSlotsReport | undefined): string[] =>
  [...new Set(waits.filter((w) => w.machine === machine.toLowerCase() && !w.paused && !r?.slots.some((s) => s.holder === w.session)).map((w) => w.session))];

/** What a look at a worker's place in a slot line says. `paused` (w11596): no slot goes to it for now, and when that ends; its place is kept. */
export interface SlotTurn {
  ready: boolean;
  why: string;
  paused?: string;
}

/**
 * Whether a slot on `machine` is `session`'s to take now. The free slots go to those resumed for one that have not taken it
 * yet, then in the line's own order (priority, then who asked first), over the workers asleep in it and those still asking.
 * `rankOf`: the priority rank of a session that asks. A report from before the wait says nothing of it: the worker had just
 * been refused.
 */
export function slotTurn(o: { machine: string; session: string; waits: readonly SlotWait[]; report?: FfuSlotsReport; freeBytes?: number; warnGB?: number; rankOf: (session: string) => number }): SlotTurn {
  const { report: r, session } = o;
  const m = o.machine.toLowerCase();
  if (!r) return { ready: false, why: `${m} has not reported its ffu build slots yet` };
  const here = o.waits.filter((w) => w.machine === m);
  const me = here.find((w) => w.session === session && !w.granted);
  if (!me) return { ready: false, why: `${session} is not in line on ${m}` };
  if ((Date.parse(r.at) || 0) <= (Date.parse(me.since) || 0)) return { ready: false, why: `${m} has not reported its ffu build slots since the wait began` };
  const mine = r.slots.find((s) => s.holder === session);
  if (mine) return { ready: true, why: `it holds ${mine.id} on ${m}` };
  const holds = new Set(r.slots.map((s) => s.holder));
  // The daemon's line knows when it first asked, which is before it went to sleep.
  const first = (s: string, d: string) => Date.parse(r.waiters?.find((w) => w.session === s)?.since ?? d) || 0;
  // w11473: one place per worker, its grant's when it has one: resumed under one request, it may still wait under another.
  const granted = new Set(here.filter((w) => w.granted).map((w) => w.session));
  const line = [
    ...here.filter((w) => !holds.has(w.session) && (!w.paused || w.session === session) && (w.granted || !granted.has(w.session))).map((w) => ({ session: w.session, rank: w.granted ? Infinity : w.rank, t: first(w.session, w.since) })),
    ...(r.waiters ?? []).filter((w) => !w.disk && ffuWaiterAsking(r, w) && !holds.has(w.session) && !here.some((h) => h.session === w.session)).map((w) => ({ session: w.session, rank: o.rankOf(w.session), t: Date.parse(w.since) || 0 })),
  ].sort((a, b) => (a.rank === b.rank ? 0 : b.rank - a.rank) || a.t - b.t || (a.session < b.session ? -1 : 1));
  const ahead = line.findIndex((x) => x.session === session);
  if (ffuSlotFreeOf(r, ahead, o.freeBytes, o.warnGB)) return { ready: true, why: `a build slot on ${m} is set aside for you for ${SLOT_GRANT_MS / 60_000} minutes: run \`eval "$(ffu-slot take --wait 9 --branch <your branch>)"\` first, then build, lint (clippy, tests included) and test before you push` };
  return { ready: false, why: `no build slot on ${m} is free for it yet (${ahead ? `${ahead} ahead of it in line` : 'it is next in line'})` };
}
