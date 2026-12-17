import type { MachineStats } from './types.ts';

/**
 * w9530: separate light-agent concurrency headroom and queue-wait exclusion so lightweight agent-only
 * work (light agent folders, ~0.7 GB RAM peak measured on m5) and workers sitting idle in local resource
 * queues (ffu-slot, bench, Unity slot) do not block game sandboxes or new agent-only work while machines
 * have real CPU, RAM and editor headroom.
 *
 * Shared between the portal (server/machines.ts, server/agents.ts, server/placement.ts) and the daemon
 * (machine/daemon.ts, machine/sandboxes.ts) so both sides always agree on the effective cap and counts.
 */

/** Active ffu-slot waiter freshness window (matches machine/ffuSlots.ts WAITER_ACTIVE_MS). */
export const FFU_WAITER_ACTIVE_MS = 3 * 60_000;

/**
 * Total mid-turn agent multiplier for multi-slot machines whose daemon supports light agent folders
 * (w5924) and the w9530 light-agent cap (`hello.lightCap`).
 *
 * Sized from measured m5/beast headroom: light-folder workers peak at ~0.7 GB RAM (vs. 8-12 GB for a
 * Unity editor) and spend most of their turn waiting on model responses or external tools. Heavy
 * game-sandbox workers remain capped at `baseCap` (and gated by free sandboxes, editors and 85% RAM);
 * light-agent headroom above `baseCap` is additionally gated by RAM (85% burst pause, 95% hard stop).
 * One-slot machines (`baseCap <= 1`, e.g. lothlaptop) stay at `baseCap` to preserve w1832/w2055 rules.
 */
export const LIGHT_CAP_MULTIPLIER = 2;

/** RAM %, above which no new agent-only work starts at all (hard safety ceiling against OOM). */
export const AGENT_RAM_CRITICAL_PCT = 95;

/**
 * Total mid-turn agent cap across game sandboxes, light agent folders, and standing agents.
 * Returns `baseCap * LIGHT_CAP_MULTIPLIER` when the machine has `lightCap` and `baseCap >= 2`,
 * otherwise `baseCap` unchanged.
 */
export function totalAgentCap(baseCap: number, lightCap: boolean): number {
  if (!lightCap || baseCap < 2) return baseCap;
  return baseCap * LIGHT_CAP_MULTIPLIER;
}

/**
 * Sessions currently waiting in a local resource queue on a machine (doing no CPU/build work):
 * - active `ffu-slot` waiters (`seen` within FFU_WAITER_ACTIVE_MS and not holding any ffu slot),
 * - `bench` queue waiters (not holding a running bench ticket),
 * - `unity` slot waiters.
 *
 * Excluded from the active mid-turn agent cap so waiting workers do not starve other work.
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
