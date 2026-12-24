// The event loop's side of server/scrubInPlaceThread.ts (w10825): one thread for one back-scan, ended with it.
import { Worker } from 'node:worker_threads';
import { scrubInPlace } from './scrubInPlace.ts';
import type { ScrubAnswer, ScrubAsk } from './scrubInPlaceThread.ts';

type Result = Awaited<ReturnType<typeof scrubInPlace>>;

/**
 * scrubInPlace on a thread. A thread that cannot start, fails or stops costs no file its scan: the file it had, and every one
 * after it, is scanned on the calling thread (a file masked in part is masked again harmlessly), and `gone` is told once.
 */
export class ScrubThread {
  private worker: Worker | undefined;
  private nextId = 1;
  private pending = new Map<number, (a: ScrubAnswer | undefined) => void>();
  private gone: (why: string) => void;
  constructor(gone: (why: string) => void, url: URL = new URL('./scrubInPlaceThread.ts', import.meta.url)) {
    this.gone = gone;
    try {
      const w = new Worker(url);
      this.worker = w;
      w.unref();
      w.on('message', (a: ScrubAnswer) => {
        const done = this.pending.get(a.id);
        this.pending.delete(a.id);
        if (!this.pending.size) w.unref();
        done?.(a);
      });
      // The error's name only: its message could quote what the thread was sent.
      w.on('error', (e: Error) => this.lost(`failed (${(e as NodeJS.ErrnoException)?.code ?? e?.name ?? 'error'})`));
      w.on('exit', (code) => this.lost(`stopped (exit ${code})`));
    } catch (e) {
      this.lost(`could not start (${(e as NodeJS.ErrnoException).code ?? (e as Error).name})`, true);
    }
  }

  private lost(why: string, unstarted = false) {
    if (!this.worker && !unstarted) return;
    this.worker = undefined;
    this.gone(why);
    for (const done of this.pending.values()) done(undefined);
    this.pending.clear();
  }

  async scrub(file: string, m: { re: RegExp; maxLen: number }, from: number): Promise<Result> {
    const w = this.worker;
    if (w) {
      const id = this.nextId++;
      const a = await new Promise<ScrubAnswer | undefined>((resolve) => {
        this.pending.set(id, resolve);
        w.ref();
        w.postMessage({ id, file, source: m.re.source, maxLen: m.maxLen, from } satisfies ScrubAsk);
      });
      if (a?.ok) return a.ok;
      if (a) throw Object.assign(new Error(`scrub: ${a.code}`), { code: a.code });
    }
    return scrubInPlace(file, m, from);
  }

  /** The scan is over: the thread, and the matcher it was sent, go. */
  end() {
    const w = this.worker;
    this.worker = undefined;
    void w?.terminate();
  }
}
