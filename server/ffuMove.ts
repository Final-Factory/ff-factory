import type { FfuSlotsReport, SessionInfo, WorkItem } from '../shared/types.ts';
import { ffuMoveOffers, ffuSlotsToTake } from '../shared/capacity.ts';
import { FFU_MOVE_AFTER_MS } from '../shared/ffuSlots.ts';
import { avoidOf, forFirstFfu, hasAgentRoom, holdOf, loadOf, placeId, type Computer, type PlacementPrefs } from './placement.ts';
import { isMidTurn } from './sessions.ts';

/** What one pass of ffuMovePass reads and does (AgentManager wires it; tests fake it). */
export interface FfuMoveDeps {
  places: readonly Computer[];
  statsOf(id: string): { ffuSlots?: FfuSlotsReport } | undefined;
  session(id: string): SessionInfo | undefined;
  openWork(info: SessionInfo): readonly Pick<WorkItem, 'id' | 'title'>[];
  /** When each waiting worker was last offered a move (session to ms); kept by the caller across passes. */
  told: Map<string, number>;
  report(text: string): void;
  /** w11596: the workers asleep in computer `id`'s slot line while it is kept and hands out nothing (SlotWait.paused), the first in line first. */
  pausedOn?(id: string): readonly { session: string; since: string }[];
  /**
   * w8539: why computer `id`'s work settings (noBuildWork, noGpuWork, noLoadTests; shared/workSettings.ts) bar this waiting
   * worker's open work, or undefined. Such a computer is never offered: moveWorker would refuse the move (w8509), and the
   * offer misled the dispatcher (2026-12-05: lothlaptop offered for w8527, a Dyson Bot frame-time A/B, GPU work).
   */
  barOf?(info: SessionInfo, id: string): string | undefined;
  /** w10073: placement preferences (prefer/hold/avoid) so move targets skip held computers and rank preferred before overflow/avoided. */
  prefs?: PlacementPrefs;
}

/**
 * w7581: offer the dispatcher the move of a worker that has waited FFU_MOVE_AFTER_MS or more in an ffu slot line while another
 * computer with an agent slot free (FFU work needs only that, hasAgentRoom) has an ffu slot to take (shared/capacity.ts
 * ffuMoveOffers, from each daemon's slot report). The move itself is stop_agent move_to (moveWorker): it saves and pushes the
 * worker's work, hands its requests back Queued for the computer named, and a new session goes on there; it never touches a
 * slot holder (an offer holds none). Only a worker between turns, with no pending permission and with open work, still on the
 * computer it waits on, is offered (moveWorker refuses one mid-turn). Each worker is offered at most once per FFU_MOVE_AFTER_MS:
 * a mark is pruned only by age, so room flipping for a tick does not repeat the offer (review w7587). One pass offers each free
 * slot to one waiter only, and a slot an FFU worker placed there since the report will take is not offered. Returns the sessions offered.
 */
export function ffuMovePass(d: FfuMoveDeps, now: number): string[] {
  const reports = new Map(d.places.map((p) => [p.id, d.statsOf(p.id)?.ffuSlots] as const));
  const offers = ffuMoveOffers(
    d.places.map((p) => {
      const r = reports.get(p.id);
      // w8420/w10073: a computer that takes no build/test work or is under FFU disk admission (cargoShort) is never offered as a move target;
      // its report stays so a worker waiting there for a slot is still offered a move off it.
      const eligible = !p.noBuildWork && !p.noNewHeavyWork && !p.cargoShort; // w11267: an ffu move is new heavy work
      return { id: p.id, online: p.online, room: hasAgentRoom(forFirstFfu(p)) && eligible, ...(p.ffuSlotFree && eligible ? { ffuSlotFree: true } : {}), ...(r ? { report: r } : {}), ...(d.pausedOn ? { paused: d.pausedOn(p.id) } : {}) };
    }),
    now,
  );
  for (const [sid, at] of [...d.told]) if (now - at >= FFU_MOVE_AFTER_MS) d.told.delete(sid);
  // Free slots left to offer this pass, per computer: those its report shows, less the FFU workers placed there since that
  // report that hold none yet (Computer.ffuPlaced, ffuPlacedSince; w7622).
  const left = new Map<string, number>();
  for (const p of d.places) {
    const r = reports.get(p.id);
    if (r) left.set(p.id, p.cargoShort ? 0 : (p.ffuSlotsFree ?? Math.max(0, ffuSlotsToTake(r) - (p.ffuPlaced ?? 0))));
  }
  const prefs = d.prefs ?? {};
  const hold = holdOf(prefs);
  const avoid = avoidOf(prefs);
  const prefer = (prefs.prefer ?? []).map(placeId);
  const byId = new Map(d.places.map((p) => [p.id, p]));
  const tierOf = (id: string) => (avoid.has(id) ? 2 : prefer.includes(id) ? 0 : 1);
  const rankTarget = (a: string, b: string) => {
    const t = tierOf(a) - tierOf(b);
    if (t !== 0) return t;
    const pa = byId.get(a);
    const pb = byId.get(b);
    const l = (pa ? loadOf(pa) : 100) - (pb ? loadOf(pb) : 100);
    if (l !== 0) return l;
    const freeDiff = (left.get(b) ?? 0) - (left.get(a) ?? 0);
    if (freeDiff !== 0) return freeDiff;
    const ia = prefer.includes(a) ? prefer.indexOf(a) : prefer.length;
    const ib = prefer.includes(b) ? prefer.indexOf(b) : prefer.length;
    return ia - ib || a.localeCompare(b);
  };
  const told: string[] = [];
  for (const o of offers) {
    if (d.told.has(o.session)) continue;
    if (!o.to.some((id) => (left.get(id) ?? 0) > 0 && !hold.has(id))) continue;
    const info = d.session(o.session);
    if (!info || info.kind !== 'worker' || !info.machineId || !info.machineSandbox || placeId(info.machineId) !== placeId(o.from)) continue;
    if (isMidTurn(info) || info.pendingPermissions.length) continue;
    const reqs = d.openWork(info);
    if (!reqs.length) continue;
    // w8539: never a computer whose work settings bar this worker's work (a GPU or timed FFU waiter is not offered lothlaptop)
    // w10073: exclude held computers and rank preferred non-avoided > overflow > avoided, then lowest loadOf, then most free slots
    const to = o.to.filter((id) => (left.get(id) ?? 0) > 0 && !hold.has(id) && !d.barOf?.(info, id)).sort(rankTarget);
    if (!to.length) continue;
    d.told.set(o.session, now);
    left.set(to[0]!, (left.get(to[0]!) ?? 1) - 1);
    const mins = Math.round((now - Date.parse(o.since)) / 60_000);
    d.report(
      `[machines] ffu move offer (w7581): worker ${o.session} on ${info.machineId}/${info.machineSandbox} (${reqs.map((w) => `${w.id} "${w.title.slice(0, 60)}"`).join(', ')}) has waited ${mins} min in line for an ffu build slot there and holds none${o.paused ? ' (no new slot is handed out there for now: noNewHeavyWork)' : ''}, while ${to.join(', ')} ${to.length === 1 ? 'has' : 'have'} one to take. stop_agent ${o.session} with move_to "${to[0]}" moves it: its work is saved and pushed on its branch${o.branch ? ` (${o.branch})` : ''}, its requests are Queued for ${to[0]}, and a new worker there can take a slot. Leave it if its work must stay on ${info.machineId}.`,
    );
    told.push(o.session);
  }
  return told;
}
