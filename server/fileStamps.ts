// What small files the portal asks about again and again look like now, without a file call per ask (w11167). Every /api request
// stats users.json and people.json several times, a cell's every signed request its hub secret, /api/health the built index.html,
// and timers look each second for request files: on a stalled disk any one of those calls holds the event loop until it ends (an
// existsSync of the restart.request timer took 1.4 s on BEAST on 2026-12-24). So in the portal a thread of its own (checkLane.ts)
// asks once a second for all of them, and fileKey answers from the last look.
//
// A change by another process (fffctl, the hub's push) shows within about a second, later while the disk hangs, but no answer is older than
// MAX_AGE_MS (users, people, tokens and secrets hang on them): after that whoever asks looks itself. A change by this
// process shows at once (forgetKey, which durable.ts calls after each write). Not watching (a CLI, tests): fileKey is statKey.
import fs from 'node:fs';
import path from 'node:path';
import { checkLane } from './checkLane.ts';

/** A file's identity now (its time, size and inode), or 'missing'; a write by rename changes it. */
export function statKey(file: string): string {
  try {
    const s = fs.statSync(file, { bigint: true });
    return `${s.mtimeNs}:${s.ctimeNs}:${s.size}:${s.ino}`;
  } catch {
    return 'missing';
  }
}

/** A folder's names; none when it is missing. */
function dirNamesSync(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export const FILE_LOOKS = {
  keys: (files: string[]) => files.map(statKey),
  names: dirNamesSync,
};
export type FileLooks = typeof FILE_LOOKS;

/** The oldest look an answer is taken from. Longer than any stall seen (90 s): past it, a held event loop is the lesser harm. */
export const MAX_AGE_MS = 5 * 60_000;

export class FileStamps {
  private readonly lane: ReturnType<typeof checkLane<FileLooks>>;
  private readonly known = new Map<string, { key: string; at: number }>();
  private timer?: NodeJS.Timeout;
  private looking?: Promise<void>;

  constructor(thread: URL = new URL('./fileStampThread.ts', import.meta.url)) {
    this.lane = checkLane<FileLooks>(thread, 'the file-look thread', 'w11167');
  }

  /** The portal's start. */
  watch(everyMs = 1000) {
    this.timer ??= setInterval(() => void this.look(), everyMs);
    this.timer.unref();
  }

  /** statKey, from the last look; the first ask for a file looks itself. */
  key(file: string): string {
    if (!this.timer) return statKey(file);
    const f = path.resolve(file);
    let e = this.known.get(f);
    if (!e || performance.now() - e.at > MAX_AGE_MS) this.known.set(f, (e = { key: statKey(f), at: performance.now() }));
    return e.key;
  }

  /** This process just changed the file: it is looked at here, beside its write, and not by whoever asks next while the disk hangs. */
  forget(file: string) {
    const f = path.resolve(file);
    // A new entry, so a look under way, maybe older than the write, does not replace it.
    if (this.known.has(f)) this.known.set(f, { key: statKey(f), at: performance.now() });
  }

  /** A folder's names, read off the event loop. */
  names(dir: string): Promise<string[]> {
    return this.timer ? this.lane.ask('names', dir) : Promise.resolve(dirNamesSync(dir));
  }

  /** One look at every known file; one at a time, so a stalled disk gathers none. */
  look(): Promise<void> {
    if (this.looking || !this.known.size) return Promise.resolve();
    return (this.looking = this.lookNow());
  }

  /**
   * Resolves once every known file was looked at by a look begun after this call, off the event loop: for an ask that must
   * see what another process wrote just before it (a sign-in right after fffctl made the login).
   */
  async fresh(): Promise<void> {
    if (!this.timer) return;
    await this.looking;
    await (this.looking ?? this.look());
  }

  private async lookNow(): Promise<void> {
    const asked = [...this.known];
    const at = performance.now();
    try {
      const keys = await this.lane.ask('keys', asked.map(([f]) => f));
      // A file this process wrote meanwhile has a newer entry: this look may be older than the write.
      asked.forEach(([f, e], i) => {
        if (this.known.get(f) === e) Object.assign(e, { key: keys[i], at });
      });
    } catch (e) {
      // No answer, no trust in the old ones: the next ask of each looks itself.
      for (const [f, was] of asked) if (this.known.get(f) === was) this.known.delete(f);
      console.warn(`file looks: ${(e as Error).message}`);
    } finally {
      this.looking = undefined;
    }
  }

  async stopForTests() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.known.clear();
    await this.lane.stopForTests();
  }
}

export const fileStamps = new FileStamps();
export const fileKey = (file: string) => fileStamps.key(file);
export const forgetKey = (file: string) => fileStamps.forget(file);
