// w3740: one crash of a person's machine ends a request's player runs there until a person says yes. Ben, after w3704's
// crash tests took his m3 down twice in one request (19:50Z and 21:37Z, 2026-11-08): "m3 crashed again. you really need
// to stop crashin git. just got it back up again". The game repo's player guard (player_slots.py, FF_PLAYER_GUARD) kills a
// player only after the GPU already restarted, and its 15-minute cool-down spaces runs but never stops them; so the portal
// holds the request instead. A machine that drops mid-turn under a worker (Machines.detach, an unexpected drop: w2433)
// within CRASH_HOLD_WINDOW_MS of that worker's game player or exclusive timing ticket there puts an unproven CrashHold on
// each request the worker holds, and the machine's boot time at its next hello proves or ends it (w11611, below); then the machine's priorities.json carries it to the guard (checkCrashHoldLaunch), which refuses
// that worker's player launches there, and only the person's own orchestrator clears it, with their words
// (clear_crash_hold).
// w11611: a dropped link is no crash. A project's daemons reach its portal through the main portal (cellProxy.ts), so the
// main portal's restart cuts them while the project's portal runs on; and a daemon update restarts every daemon of the
// computer, while only the main portal knows it planned that. Until the boot time is known nobody is told and nothing is held.
import { harnessTicket } from './benchHolders.ts';
import type { BenchState, BenchTicketGlance, CrashHold, CrashHoldMark, WorkItem } from '../shared/types.ts';

/** How recent a worker's player or timing ticket on a machine must be for that machine's drop to hold its request. */
export const CRASH_HOLD_WINDOW_MS = 30 * 60_000;

/** The game repo's player_slots.py PLAYER_TICKET_WHAT: the shared ticket each player it launches holds while it runs. */
const PLAYER_TICKET = /^running player\b/;

/** A ticket whose work can take a machine down: a game player's, or an exclusive timing ticket's (a timed leg runs players). */
export const riskyTicket = (t: Pick<BenchTicketGlance, 'mode' | 'what' | 'session'>) => !harnessTicket(t) && (t.mode === 'exclusive' || PLAYER_TICKET.test(t.what));

/** The last risky ticket the portal saw of each worker session on one machine: its "what" and when. */
export type PlayerSeen = Map<string, { what: string; at: number }>;

/** Note a machine's bench state (each stats report) into what it last saw of each worker. */
export function noteBench(seen: PlayerSeen, bench: BenchState | undefined, now: number): void {
  for (const t of bench?.running ?? []) if (t.session && riskyTicket(t)) seen.set(t.session, { what: t.what, at: now });
  for (const [sid, v] of seen) if (now - v.at > CRASH_HOLD_WINDOW_MS) seen.delete(sid);
}

/** The workers among `sessionIds` with a risky ticket seen within the window, each with why (by full id; a ticket may carry a prefix). */
export function recentPlayers(seen: PlayerSeen | undefined, sessionIds: readonly string[], now: number): Record<string, string> {
  const out: Record<string, string> = {};
  if (!seen) return out;
  for (const sid of sessionIds) {
    for (const [ticketSession, v] of seen) {
      if (now - v.at > CRASH_HOLD_WINDOW_MS || !(ticketSession === sid || sid.startsWith(ticketSession))) continue;
      out[sid] = `its "${v.what.slice(0, 80)}" ticket there, last seen ${new Date(v.at).toISOString().slice(11, 16)}Z`;
      break;
    }
  }
  return out;
}

/** A request's crash holds that still hold, on one machine or all: never one that is not proven yet (w11611). */
export const liveCrashHolds = (w: Pick<WorkItem, 'crashHolds'>, machine?: string) => openCrashHolds(w, machine).filter((h) => !h.unproven);

/** The same with the unproven ones (w11611). */
export const openCrashHolds = (w: Pick<WorkItem, 'crashHolds'>, machine?: string) => (w.crashHolds ?? []).filter((h) => !h.cleared && (!machine || h.machine === machine));

/** What the portal knew of a machine as its link dropped (w11611): when it last heard it, and the boot time its hello had said. */
export interface DropFacts {
  heardAt: number;
  bootedAt?: string;
}

/**
 * How far a boot may lie before the last word from the machine and still be a restart after it: the clocks of the two
 * computers may differ. One that had only just booted when its link dropped is told apart by the boot time it had said.
 */
export const BOOT_CLOCK_SLACK_MS = 5 * 60_000;
/** Two readings of one boot (wall clock less uptime) differ by rounding and small clock corrections. */
export const SAME_BOOT_MS = 60_000;

/** Whether the computer restarted since the drop, by the boot time its daemon says now (w11611); undefined: it says none. */
export function restarted(h: Pick<CrashHold, 'at' | 'heardAt' | 'bootBefore'>, bootedAt: string | undefined): boolean | undefined {
  const boot = Date.parse(bootedAt ?? '');
  if (!Number.isFinite(boot)) return undefined;
  const before = Date.parse(h.bootBefore ?? '');
  if (Number.isFinite(before) && boot - before <= SAME_BOOT_MS) return false;
  return boot > Date.parse(h.heardAt ?? h.at) - BOOT_CLOCK_SLACK_MS;
}

/** The mark priorities.json carries for a worker on `machine` serving `open`, or undefined when none of them is held there. */
export function crashHoldMark(open: readonly Pick<WorkItem, 'id' | 'crashHolds'>[], machine: string): CrashHoldMark | undefined {
  const held = open.map((w) => ({ w, h: liveCrashHolds(w, machine)[0] })).filter((x): x is { w: (typeof open)[number]; h: CrashHold } => !!x.h);
  if (!held.length) return undefined;
  return { at: held[0].h.at, why: held[0].h.why, requests: held.map((x) => x.w.id) };
}

/** "m3 dropped at 21:37Z with w3704's worker 7d906e95 mid-turn (its "running player pid 1 slot 0" ticket there, ...)". */
export const crashHoldLine = (w: Pick<WorkItem, 'id'>, h: CrashHold) => `${h.machine} dropped at ${h.at.slice(11, 16)}Z with ${w.id}'s worker ${h.worker} mid-turn (${h.why})${h.booted ? ` and booted again at ${h.booted.slice(11, 16)}Z` : ''}${h.cleared ? `; cleared ${h.cleared.slice(0, 16)}Z by ${h.clearedBy}${h.words ? `: "${h.words}"` : ''}` : ''}`;

/** What a held worker's resume says (w3740): why its player launches there are refused, what to do, and how it clears. */
export function crashHoldNote(machine: string, requests: readonly string[]): string {
  return (
    ` Crash hold (w3740): ${machine} went offline while you ran a game player or a timed leg there and it restarted, so FF Factory treats it as a crash of a person's machine: ${requests.join(', ')} launches no game player on ${machine} (player_slots.py launch or the binary: the guard refuses it) until a person says yes. ` +
    `Do not start another crash, repro or bench run there. Collect what the crash left (panic, gpuEvent and WindowServer reports, hang reports, Player.log, each leg's times), publish it, and ask that machine's person with waiting_on_person whether to run there again; their orchestrator clears the hold with their own words (clear_crash_hold). ` +
    'Work that needs no player on it goes on meanwhile (evidence-gate checklists/crash-repro.md).'
  );
}

/** What a worker told of a crash hold hears when FF Factory drops it (w11611). */
export const crashHoldOverNote = (machine: string, request: string, why: string) =>
  `[ledger] The crash hold on ${machine} for ${request} is over: ${why}, so ${machine} did not crash (w11611). ${request} may launch game players there again as before; nobody's yes is needed for it, so ask no one, and end a wait on a person you declared only for this hold.`;
