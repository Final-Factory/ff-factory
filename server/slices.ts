/**
 * w10866: a pass over many requests or sessions written once, as a generator that yields wherever the event loop may be let
 * go, and run either whole (runWhole: a caller that needs its result at once) or in stretches (runSliced: the portal's
 * regular passes). The generator reads again, after each yield, whatever it acts on: the loop served others in between.
 */

/** The budget of a stretch of a pass that reads the computers' places: over it, the pass lets the event loop go. */
export const PLACES_SLICE = { ms: 100 };

/** Yielded by a step that ends its stretch whatever the budget has left: the next step reads the facts again at a cost of its own. */
export const LET_GO = 'let go';
/** A pass's steps: a plain `yield` may let the event loop go, `yield LET_GO` does when the pass runs in stretches. */
export type Steps<T> = Generator<void | typeof LET_GO, T>;

/** Runs `steps` to its end before this returns. */
export function runWhole<T>(steps: Steps<T>): T {
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/**
 * Runs `steps` in stretches with the event loop free between them; the first runs before this returns its promise. Each
 * stretch runs inside its own `within` (a memo of placement facts), so nothing worked out in one is used in the next. A
 * stretch ends `ms` after its first step, not after its start: that step pays for reading the facts again, and a budget it
 * used up alone would have every step read them.
 */
export async function runSliced<T>(steps: Steps<T>, ms: number, within: <R>(fn: () => R) => R = (fn) => fn()): Promise<T> {
  for (;;) {
    const r = within(() => {
      let next = steps.next();
      const t0 = performance.now();
      while (!next.done && next.value !== LET_GO && performance.now() - t0 < ms) next = steps.next();
      return next;
    });
    if (r.done) return r.value;
    await new Promise<void>((done) => setImmediate(done));
  }
}
