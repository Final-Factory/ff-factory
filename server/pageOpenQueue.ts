// w7668: a page socket's first state is built one page per turn of the event loop, never several in one turn.
//
// On 2026-12-02 three dashboard pages reconnected 343 times in 35 minutes (335 of them why=timeout), and each open built
// and serialised the whole state (4.5 MB, 0.2-1 s) in the upgrade's own callback. Opens that arrived together were built
// back to back in one turn, while the daemons' handshakes (8 s, machine/daemon.ts) waited behind them. Here each open waits
// for a turn of its own (setImmediate: after the poll phase, so the sockets, timers and machine-link upgrades that came in
// meanwhile are served first), and an open whose socket closed while it waited (the page gave up on it and tried again) is
// never built at all.
// w10983: a build may have first parts of its own (`prepare`), done one per turn before the rest, so the loop is free between them.

/** One queued open: `alive` says whether its socket still wants a state; `run` builds and sends it. */
interface Pending {
  alive: () => boolean;
  run: (waitedMs: number) => void;
  skip?: (waitedMs: number) => void;
  prepare: (() => void)[];
  at: number;
}

export class PageOpenQueue {
  private readonly pending: Pending[] = [];
  private scheduled = false;
  /** Opens built, and opens dropped because their socket had closed before their turn. */
  built = 0;
  skipped = 0;

  private readonly defer: (fn: () => void) => void;
  private readonly now: () => number;

  constructor(defer: (fn: () => void) => void = (fn) => void setImmediate(fn), now: () => number = () => performance.now()) {
    this.defer = defer;
    this.now = now;
  }

  /** Queue an open; its state is built on a later turn of the loop, in arrival order, one per turn. `skip`: told when its socket closed first. `prepare`: first parts, each on a turn of its own before `run`'s. */
  add(alive: () => boolean, run: (waitedMs: number) => void, skip?: (waitedMs: number) => void, prepare: readonly (() => void)[] = []): void {
    this.pending.push({ alive, run, skip, prepare: [...prepare], at: this.now() });
    this.schedule();
  }

  /** Opens waiting for their turn. */
  get size(): number {
    return this.pending.length;
  }

  private schedule(): void {
    if (this.scheduled || !this.pending.length) return;
    this.scheduled = true;
    this.defer(this.turn);
  }

  private readonly turn = (): void => {
    this.scheduled = false;
    while (this.pending.length) {
      const next = this.pending[0];
      if (next.prepare.length && next.alive()) {
        const prepare = next.prepare.shift();
        try {
          prepare?.();
        } catch (e) {
          // `run` then builds that part itself, and closes the page when it cannot.
          console.warn('page socket first state, first part:', e instanceof Error ? e.message : e);
        } finally {
          this.schedule();
        }
        return;
      }
      this.pending.shift();
      if (!next.alive()) {
        this.skipped++;
        next.skip?.(this.now() - next.at);
        continue;
      }
      this.built++;
      try {
        next.run(this.now() - next.at);
      } catch (e) {
        // One page's failed build (its login went meanwhile) never stops the others' or the process.
        console.warn('page socket first state:', e instanceof Error ? e.message : e);
      } finally {
        this.schedule();
      }
      return;
    }
  };
}
