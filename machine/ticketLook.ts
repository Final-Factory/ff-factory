/**
 * The bench queue's tickets for the daemon's own looks (w10397), read on a thread. Seven timers asked queueTickets every few
 * seconds, each on the event loop: on LothDesktop (2026-12-24 19:11Z) one readdir of the queue's folder held the daemon 8.3 s.
 * One read every LOOK_MS now serves them all, so an answer is that old at most, or as old as the disk is slow; the looks that
 * act on it run every 5 s themselves. Before the first answer, after a read that failed, and once nothing refreshes it any more
 * (a paused daemon skips the timer), a look reads the folder itself.
 */
import type { QueueTicket } from './benchQueue.ts';

export const LOOK_MS = 2_000;
/** An answer older than this with no read out is not used: nothing refreshes it. */
export const LOOK_KEEP_MS = 15_000;

export interface TicketLookDeps {
  /** The read on the thread. */
  read(): Promise<QueueTicket[]>;
  /** The same read, here. */
  readNow(): QueueTicket[];
  log(line: string): void;
  now?(): number;
}

export class TicketLook {
  private readonly d: TicketLookDeps;
  private got?: { tickets: QueueTicket[]; at: number };
  private asking = false;
  private failed = false;

  constructor(d: TicketLookDeps) {
    this.d = d;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** Read again; a read still out is not joined by a second one. */
  async refresh(): Promise<void> {
    if (this.asking) return;
    this.asking = true;
    try {
      const tickets = await this.d.read();
      this.got = { tickets, at: this.now() };
      this.failed = false;
    } catch (e) {
      this.got = undefined;
      if (!this.failed) this.d.log(`bench queue: its tickets could not be read off the main loop: ${(e as Error).message}; read on it until they can (w10397)`);
      this.failed = true;
    } finally {
      this.asking = false;
    }
  }

  tickets(): QueueTicket[] {
    if (this.got && (this.asking || this.now() - this.got.at <= LOOK_KEEP_MS)) return this.got.tickets;
    return this.d.readNow();
  }
}
