/**
 * w11194: since when each worker counts as closed, seen by this daemon without a break. The clean-up's wait for a closed worker's
 * folder counts from here or from the last write in it, whichever is later: a folder quiet for hours had no wait left the moment
 * its worker counted as closed, also when that was wrong for a minute.
 *
 * In memory only: a restarted daemon starts every wait again. So does a gap between two looks (the computer slept, the daemon was
 * paused or its loop held), since nobody saw what happened in it, and a clock set back. Too long is fine, too short is not.
 */
export const CLOSED_GAP_MS = 10 * 60_000;

export class ClosedSince {
  private readonly since = new Map<string, number>();
  private looked = 0;
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** `ids`: every worker that counts as closed now. One left out starts again when it next counts. */
  note(ids: Iterable<string>): void {
    const at = this.now();
    if (at < this.looked || at - this.looked > CLOSED_GAP_MS) this.since.clear();
    this.looked = at;
    const is = new Set([...ids].map((x) => x.toLowerCase()));
    for (const id of this.since.keys()) if (!is.has(id)) this.since.delete(id);
    for (const id of is) if (!this.since.has(id)) this.since.set(id, at);
  }

  /** It runs again. */
  drop(id: string): void {
    this.since.delete(id.toLowerCase());
  }

  /** How long worker `id` has counted as closed; 0 for one not seen closed, or when nobody looked for too long. */
  closedMs(id: string): number {
    const since = this.since.get(id.toLowerCase());
    const at = this.now();
    if (since === undefined || at < this.looked || at - this.looked > CLOSED_GAP_MS) return 0;
    return at - since;
  }
}
