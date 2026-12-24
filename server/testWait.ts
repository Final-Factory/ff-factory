// w10436: a test's wait for something its own process does. A deadline on the clock alone also counts the time the process
// could not run: a CI runner stalled server/autoCompact.test.ts for about 4 s (most likely in a file write), and the first look after it threw
// "timed out" before the event loop had run the timers that were due, the awaited compaction's among them.

/** The most one look adds to the time waited, ms: a longer gap since the last look is a stall, not time the code had. */
const MAX_STEP_MS = 50;
const POLL_MS = 5;

export interface WaitClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const realClock: WaitClock = { now: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * Resolves once `pred` holds; throws after `ms` of time this process was running. A stall (a blocked disk write, a starved
 * runner) counts as one step, so what was due when it ended gets its turns first. What never happens still fails after `ms`.
 */
export async function until(pred: () => boolean, what: string, ms = 4000, clock: WaitClock = realClock): Promise<void> {
  const start = clock.now();
  let last = start;
  let waited = 0;
  while (!pred()) {
    if (waited > ms) {
      const stalled = last - start - waited;
      throw new Error(`timed out waiting for ${what} (${Math.round(waited)} ms running${stalled >= 1 ? `, ${Math.round(stalled)} ms stalled` : ''})`);
    }
    await clock.sleep(POLL_MS);
    const now = clock.now();
    waited += Math.min(now - last, MAX_STEP_MS);
    last = now;
  }
}
