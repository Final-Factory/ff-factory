import type { MachineStats } from './types.ts';

/**
 * What a computer's agent limit counts (w10894): every agent mid-turn there takes one slot, in a game sandbox, in a light
 * agent folder or standing. One that waits its turn in a local queue (ffu-slot, bench, a Unity slot) keeps its slot: w9530
 * lent it out, and once the wait ended the computer ran more than its limit (lothlaptop, 3 of 2, 2026-12-24). Unity editors, game sandboxes, FFU build slots, CI runners and the CPU, RAM and disk rules have limits of
 * their own, so an editor-heavy load is held by those, not by a second agent limit.
 *
 * Shared between the portal (server/machines.ts, server/agents.ts, server/placement.ts) and the daemon (machine/daemon.ts).
 */

/** Active ffu-slot waiter freshness window (matches machine/ffuSlots.ts WAITER_ACTIVE_MS). */
export const FFU_WAITER_ACTIVE_MS = 3 * 60_000;

/** RAM %, above which no new agent-only work starts at all (hard safety ceiling against OOM). */
export const AGENT_RAM_CRITICAL_PCT = 95;

/**
 * How many agents may be mid-turn before a computer at 85% RAM takes no more agent-only work: half its agent limit, at
 * least 2. It is where light work already paused before w10894 (above the limit without the doubling).
 */
export const ramPauseAt = (agentLimit: number): number => Math.max(2, Math.ceil(agentLimit / 2));

/**
 * The agent total a portal from before w10894 runs a computer by, from the base limit it sends: doubled from 2 up (w9530's
 * room for light agents). Only for an older portal's welcome (machine/daemon.ts).
 */
export const legacyAgentTotal = (base: number): number => (base < 2 ? base : base * 2);

/** The agent limit a daemon holds: the one its portal's welcome names (w10894), or the total an older portal meant. */
export const limitOfWelcome = (w: { agentLimit?: number; maxSessions: number }, hasPool: boolean): number => w.agentLimit ?? (hasPool ? legacyAgentTotal(w.maxSessions) : w.maxSessions);

/**
 * Sessions currently waiting in a local resource queue on a machine (doing no CPU/build work):
 * - active `ffu-slot` waiters (`seen` within FFU_WAITER_ACTIVE_MS and not holding any ffu slot),
 * - `bench` queue waiters (not holding a running bench ticket),
 * - `unity` slot waiters.
 *
 * Shown beside the count ("6 mid-turn, 3 waiting in queue"); they count against the agent limit like any other (w10894).
 */
export function queueWaitingSessions(
  stats: Pick<MachineStats, 'ffuSlots' | 'bench' | 'unity'> | undefined,
  now = Date.now(),
): Set<string> {
  const out = new Set<string>();
  if (!stats) return out;

  const ffu = stats.ffuSlots;
  if (ffu?.waiters?.length) {
    const holders = new Set<string>();
    for (const sl of ffu.slots ?? []) {
      if (sl.holder) holders.add(sl.holder);
    }
    for (const w of ffu.waiters) {
      if (!w.session || holders.has(w.session)) continue;
      const seen = Date.parse(w.seen);
      if (Number.isFinite(seen) && now - seen >= 0 && now - seen < FFU_WAITER_ACTIVE_MS) {
        out.add(w.session);
      }
    }
  }

  const bench = stats.bench;
  if (bench?.waiters?.length) {
    const running = new Set<string>();
    for (const t of bench.running ?? []) {
      if (t.session) running.add(t.session);
    }
    for (const t of bench.waiters) {
      if (t.session && !running.has(t.session)) out.add(t.session);
    }
  }

  const unity = stats.unity;
  if (unity?.waiting?.length) {
    for (const w of unity.waiting) {
      if (w.session) out.add(w.session);
    }
  }

  return out;
}
