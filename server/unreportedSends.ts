// w10691: the messages that start a worker's turn, from when the portal hands one to a machine until the worker's transcript
// shows it. On 2026-12-23 a check-in left wakes.json and the send queue once it was posted to beast; its daemon ended the
// new agent host before it had taken the message, and nothing held the message any more, so the worker never came back.
import { checkObject, readJsonDurable, writeJsonDurable } from './durable.ts';
import type { QueuedSend } from './sessions.ts';

export interface UnreportedSend extends Pick<QueuedSend, 'uuid' | 'text' | 'from' | 'images' | 'requestedBy' | 'attachments' | 'resumeOf'> {
  id: string;
  /** When it was last handed to its machine (ms). */
  at: number;
  /** How often it was sent again. */
  again: number;
  /** Put back in the send queue: not counted as with its machine until it is handed over again. */
  queued?: boolean;
}

/** Sent again this often at most: a message whose host dies each time is said on its requests instead. */
export const SEND_AGAIN_MAX = 3;
/** Nothing runs for it this long after it was handed over: it is lost (a start waits up to minutes for an ffu lease or files). */
export const UNREPORTED_MS = 10 * 60_000;

export class UnreportedSends {
  private readonly open = new Map<string, UnreportedSend>();
  private readonly file?: string;
  private saving = false;

  constructor(file?: string) {
    this.file = file;
    if (!file) return;
    const kept = readJsonDurable<{ sends?: UnreportedSend[] }>(file, { check: checkObject });
    for (const e of kept?.sends ?? []) if (e?.uuid && e.id && typeof e.text === 'string') this.open.set(e.uuid, e);
  }

  /** Handed to its machine. A message sent again keeps its count. */
  sent(e: Omit<UnreportedSend, 'again' | 'queued'>) {
    this.open.set(e.uuid, { ...e, again: this.open.get(e.uuid)?.again ?? 0 });
    this.save();
  }

  /** Those of a session that are with its machine, oldest first; of every session without `id`. */
  of(id?: string): UnreportedSend[] {
    return [...this.open.values()].filter((e) => !e.queued && (id === undefined || e.id === id)).sort((a, b) => a.at - b.at);
  }

  /** Counts one more delivery; false once SEND_AGAIN_MAX is used up (it is dropped). */
  again(uuid: string): boolean {
    const e = this.open.get(uuid);
    if (!e) return false;
    if (e.again >= SEND_AGAIN_MAX) {
      this.drop(uuid);
      return false;
    }
    e.again++;
    e.queued = true;
    this.save();
    return true;
  }

  drop(uuid: string) {
    if (this.open.delete(uuid)) this.save();
  }

  /** Forgets what the send queue took back long ago and then let go of itself (it holds a message 24 h at most). */
  prune(now = Date.now()) {
    for (const e of [...this.open.values()]) if (e.queued && now - e.at > 48 * 3600_000) this.drop(e.uuid);
  }

  dropAll(id: string) {
    for (const e of [...this.open.values()]) if (e.id === id && !e.queued) this.drop(e.uuid);
  }

  /** Written once per pass, after a drain's own write of the queue it took them from (each write is an fsync, w3843). */
  private save() {
    if (!this.file || this.saving) return;
    this.saving = true;
    queueMicrotask(() => {
      this.saving = false;
      try {
        writeJsonDurable(this.file!, { sends: [...this.open.values()] });
      } catch (e) {
        console.warn('unreported sends: could not save them:', (e as Error).message);
      }
    });
  }
}
