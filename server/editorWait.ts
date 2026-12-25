import type { WorkItem } from '../shared/types.ts';
import { MEMORY_WAIT_LIMIT_MS, waitedWords, type LongMemoryWait } from '../shared/queueWaits.ts';
import { avoidOf, editorMemShort, hasRoomFor, holdOf, loadOf, placeId, type Computer, type PlacementPrefs } from './placement.ts';

/** A wait that goes on is told again after this long. */
export const EDITOR_WAIT_AGAIN_MS = 2 * 60 * 60_000;

export interface EditorWaitDeps {
  waits: readonly LongMemoryWait[];
  places(): readonly Computer[];
  prefs?: PlacementPrefs;
  /** The open requests of the worker whose Unity start this is. */
  workOf(w: LongMemoryWait): readonly Pick<WorkItem, 'id' | 'title'>[];
  /** When each wait was last told (ms); kept by the caller across passes. */
  told: Map<string, number>;
  report(text: string): void;
}

/**
 * w11487: tell the dispatcher of each Unity start over its limit of waiting for memory (shared/queueWaits.ts
 * MEMORY_WAIT_LIMIT_MS): whose it is, what holds it, and the computers with room and memory for its work now. It moves
 * nothing: that is the dispatcher's stop_agent move_to. Returns the waits told.
 */
export function editorWaitPass(d: EditorWaitDeps, now: number): string[] {
  const keyOf = (w: LongMemoryWait) => `${w.machine}|${w.sandbox ?? w.session ?? w.label}|${w.since}`;
  const live = new Set(d.waits.map(keyOf));
  for (const [k, at] of [...d.told]) if (!live.has(k) && now - at >= EDITOR_WAIT_AGAIN_MS) d.told.delete(k);
  const due = d.waits.filter((w) => now - (d.told.get(keyOf(w)) ?? -Infinity) >= EDITOR_WAIT_AGAIN_MS);
  if (!due.length) return [];
  const hold = holdOf(d.prefs ?? {});
  const avoid = avoidOf(d.prefs ?? {});
  const room = d
    .places()
    .filter((p) => !hold.has(p.id) && hasRoomFor(p, 'game') && !editorMemShort(p))
    .sort((a, b) => Number(avoid.has(a.id)) - Number(avoid.has(b.id)) || loadOf(a) - loadOf(b));
  return due.map((w) => {
    d.told.set(keyOf(w), now);
    const work = d.workOf(w).map((r) => `${r.id} "${r.title.slice(0, 60)}"`);
    const to = room.filter((p) => placeId(p.id) !== placeId(w.machine)).map((p) => p.id);
    d.report(
      `[machines] Unity start over its wait limit (w11487): ${w.label} on ${w.machine}${work.length ? ` (${work.join(', ')})` : ''} has waited ${waitedWords(w.waitedMs)} for memory, over the ${MEMORY_WAIT_LIMIT_MS / 60_000} min limit. What holds it: ${w.why.slice(0, 300)}. ` +
        (to.length ? `Room and memory for it now: ${to.join(', ')}; stop_agent move_to moves its worker there.` : 'No other computer has room and memory for it now; it starts by itself once it fits.'),
    );
    return keyOf(w);
  });
}
