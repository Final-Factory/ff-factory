// A machine's ffu build slots in a word, for the page and list_sandboxes alike (w5912; server/ffuSlotsView.ts).
import type { FfuSlotView, FfuSlotsReport } from './types.ts';

/** A slot's state: free (released), held, stale (held, but another worker may take it now: w5885) or retiring (released above the computer's count, so its daemon removes it: w10899). */
export function slotState(s: FfuSlotView): 'free' | 'held' | 'stale' | 'retiring' {
  return !s.holder ? (s.over ? 'retiring' : 'free') : s.stale ? 'stale' : 'held';
}

/** How many slots are held, and how many of those are stale. */
export function ffuSummary(r: FfuSlotsReport): string {
  const held = r.slots.filter((s) => s.holder).length;
  const stale = r.slots.filter((s) => s.stale).length;
  const over = r.slots.filter((s) => s.over).length;
  return `${held} of ${r.slots.length} held${stale ? `, ${stale} stale` : ''} (up to ${r.max}${over ? `, ${over} above that` : ''})`;
}

/** How long the slot a resumed worker was told of stays set aside for it (w10898): its start and its first take, minutes on a busy computer. */
export const SLOT_GRANT_MS = 10 * 60_000;

/**
 * w7581: how long a worker waits in line for an ffu build slot before the portal offers it a computer with a free one. #1832
 * placed only NEW FFU work by free slot: on 2026-12-02 w7539's worker waited on lothdesktop's 4 held slots from 21:58 to past
 * 03:35 while m5's 4 were free. 20 min is the figure in lothsahn's request (w7581), a guess.
 */
export const FFU_MOVE_AFTER_MS = 20 * 60_000;
/** w7581: a waiter last seen asking longer ago than this has left the line (machine/ffuSlots.ts WAITER_KEEP_MS). */
export const FFU_WAITER_GONE_MS = 30 * 60_000;
