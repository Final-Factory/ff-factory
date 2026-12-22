/**
 * w8416: a machine daemon's side beat. On 2026-12-05 BEAST's daemon dropped off the portal nine times while CPU-hog legs ran:
 * its main thread sat for 45 to 186 s inside one synchronous file call (the freeze watch could not even read its stack, so it
 * never returned to JavaScript), the WebSocket's pongs waited behind it, and the portal dropped the link after DEAD_MS (45 s),
 * marking its agents stopped. Running the daemon above Normal (PR #2008) did not help: the call did not wait for CPU.
 *
 * So the daemon has a second, tiny path to the portal (machine/linkBeat.ts): a thread of its own that, while the main loop is
 * late, POSTs /machine/beat with how long the main loop has been held. The portal keeps a link whose pongs stopped while that
 * beat is fresh and the hold is shorter than SIDE_KEEP_MS; past it the daemon's freeze watch (180 s by default) ends the
 * process anyway, and a link with no side beat drops at DEAD_MS as before.
 */

/** How long a side beat counts (the daemon sends one every 10 s while its loop is held). */
export const SIDE_FRESH_MS = 30_000;
/** The longest hold the portal waits out: just under the daemon's freeze watch kill (machine/freezeWatch.ts, 3 min). */
export const SIDE_KEEP_MS = 170_000;

export interface SideBeat {
  /** When the portal got the last side beat. */
  at: number;
  /** How long the daemon's main loop had been held when it sent it. */
  mainAgeMs: number;
}

/** Whether a link whose pongs stopped is kept because its side beat says the daemon is alive, its main loop held. */
export function keptBySideBeat(side: SideBeat | undefined, now: number): boolean {
  if (!side) return false;
  if (now - side.at > SIDE_FRESH_MS) return false;
  // The hold now: what the daemon said, plus the time since it said it.
  return side.mainAgeMs + (now - side.at) < SIDE_KEEP_MS;
}

/** The beat's body as the daemon sends it: { mainAgeMs }; undefined when it is not one. */
export function parseSideBeat(body: unknown, now: number): SideBeat | undefined {
  const m = body && typeof body === 'object' ? (body as Record<string, unknown>).mainAgeMs : undefined;
  if (typeof m !== 'number' || !Number.isFinite(m) || m < 0 || m > 24 * 3600_000) return undefined;
  return { at: now, mainAgeMs: m };
}
