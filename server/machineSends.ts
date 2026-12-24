import type { Machine } from '../shared/types.ts';

/** How long a machine's changes are gathered before its view goes to the pages. */
export const MACHINE_SEND_MS = 100;

/**
 * w10983: the machines whose change the pages have not got yet. One message from a computer saves its machine several times,
 * and each save worked out the machine's view (free sandboxes, agents at work) and sent it to every page inside that message:
 * up to 0.7 s of one block of the event loop. A page keeps only the newest view of a machine, so the changes are gathered,
 * and each machine is sent once, as it is then, one machine per turn of the event loop, in the order they first changed.
 */
export class MachineSends {
  private due = new Map<string, Machine>();
  private running = false;
  /** Changes and sends so far, and the count at each machine's last one (`movedSince`). */
  seq = 0;
  private moved = new Map<string, number>();
  private send: (m: Machine) => void;
  private waitMs: number;

  constructor(send: (m: Machine) => void, waitMs = MACHINE_SEND_MS) {
    this.send = send;
    this.waitMs = waitMs;
  }

  add(m: Machine) {
    this.due.set(m.id, m);
    this.moved.set(m.id, ++this.seq);
    if (this.running) return;
    this.running = true;
    setTimeout(() => this.next(), this.waitMs).unref();
  }

  /** A removed machine: a view of it sent after its removal would put it back on the pages. */
  drop(id: string) {
    this.due.delete(id);
    this.moved.delete(id);
  }

  /** Whether the machine changed, or was sent to the pages, after `seq` was read: a view of it built then may be old. */
  movedSince(id: string, seq: number): boolean {
    return (this.moved.get(id) ?? 0) > seq;
  }

  private next() {
    const first = this.due.entries().next();
    if (first.done) {
      this.running = false;
      return;
    }
    const [id, m] = first.value;
    this.due.delete(id);
    this.moved.set(id, ++this.seq);
    try {
      this.send(m);
    } catch (e) {
      console.error(`pages: could not send machine ${id}: ${(e as Error).message}`);
    }
    setImmediate(() => this.next());
  }
}
