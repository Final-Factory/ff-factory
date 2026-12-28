/**
 * What a small, fixed list of paths is on disk, asked off the event loop and remembered (w11743).
 *
 * The fence's launcher is asked for by every git, every fs call by path and every ask of a check thread, and it named the runs'
 * folders by their real names each time: some fifty `realpath`s in a row on the main thread. On BEAST, its disk busy, one such
 * round held a daemon for up to 66 s (0.2 s of it CPU).
 */
import fs from 'node:fs';
import path from 'node:path';
import { isLink } from '../server/fsLink.ts';

/** The questions a computation may ask of the disk. */
export interface DiskLook {
  /** The system's own real name of `p`; undefined when it has none. */
  real(p: string): string | undefined;
  /** Whether `p` is itself a link, as fsLink.ts isLink says it (lstat alone misses a junction a Low run made); one that cannot be asked counts as one. */
  link(p: string): boolean;
  exists(p: string): boolean;
}

const codeOf = (e: unknown): string => (e as { code?: string }).code ?? '';
const GONE = ['ENOENT', 'ENOTDIR'];

/** Asked on the calling thread. */
export const LOOK_NOW: DiskLook = {
  real: (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return undefined;
    }
  },
  link: (p) => {
    try {
      fs.lstatSync(p);
    } catch (e) {
      if (!GONE.includes(codeOf(e))) return true;
    }
    return isLink(p);
  },
  exists: (p) => fs.existsSync(p),
};

const LATER: { [K in keyof DiskLook]: (p: string) => Promise<ReturnType<DiskLook[K]>> } = {
  real: (p) => fs.promises.realpath(p).catch(() => undefined), // libuv's, as realpathSync.native is
  link: async (p) => {
    try {
      if ((await fs.promises.lstat(p)).isSymbolicLink()) return true;
      const [at, dir] = [await fs.promises.realpath(p), await fs.promises.realpath(path.dirname(p))];
      return at.toLowerCase() !== path.join(dir, path.basename(p)).toLowerCase();
    } catch (e) {
      if (codeOf(e) !== 'ENOENT') return codeOf(e) !== 'ENOTDIR';
      const name = path.basename(p).toLowerCase(); // one whose target is gone is still listed
      return fs.promises.readdir(path.dirname(p)).then((all) => all.some((x) => (process.platform === 'win32' ? x.toLowerCase() === name : x === path.basename(p))), () => false);
    }
  },
  exists: (p) => fs.promises.access(p).then(() => true, () => false),
};

/**
 * What `work` answers with LOOK_NOW, asked on the thread pool: run again until all it asks is known. One path at a time, so a
 * disk that hangs holds one thread of the pool. `work` must answer from its look alone.
 */
export async function lookLater<T>(work: (look: DiskLook) => T): Promise<T> {
  const known = new Map<string, unknown>();
  for (;;) {
    const missing = new Map<string, () => Promise<unknown>>();
    const ask = <K extends keyof DiskLook>(k: K, p: string, meanwhile: ReturnType<DiskLook[K]>) => {
      const key = `${k} ${p}`;
      if (known.has(key)) return known.get(key) as ReturnType<DiskLook[K]>;
      missing.set(key, () => LATER[k](p));
      return meanwhile;
    };
    const v = work({ real: (p) => ask('real', p, undefined), link: (p) => ask('link', p, false), exists: (p) => ask('exists', p, false) });
    if (!missing.size) return v;
    for (const [key, look] of missing) known.set(key, await look());
  }
}

/** How long after one look the next begins: what a person changes (a folder moved to another disk by a link) counts from then on. */
export const LOOK_EVERY_MS = 10_000;
/** Kept for as many inputs: a daemon has one or two. */
const KEPT = 8;

/**
 * `work(input)` remembered for each input and looked at again off the event loop, whether it is asked for or not, so an answer is
 * never older than LOOK_EVERY_MS and one look. An input not seen before is looked at in place, once: the daemon's own at its start.
 */
export class Remembered<I, T> {
  private readonly kept = new Map<string, { input: I; value: T }>();
  private timer?: NodeJS.Timeout;
  private readonly work: (input: I, look: DiskLook) => T;
  private readonly everyMs: number;
  constructor(work: (input: I, look: DiskLook) => T, everyMs = LOOK_EVERY_MS) {
    this.work = work;
    this.everyMs = everyMs;
  }

  of(input: I): T {
    const key = JSON.stringify(input);
    const had = this.kept.get(key);
    if (had) return had.value;
    const value = this.work(input, LOOK_NOW);
    this.keep(key, input, value);
    return value;
  }

  /** Every answer looked at again; until its look is done the one before it stands. */
  async again(): Promise<void> {
    for (const k of [...this.kept.values()]) k.value = await lookLater((look) => this.work(k.input, look));
  }

  private keep(key: string, input: I, value: T): void {
    this.kept.set(key, { input, value });
    if (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value!);
    this.next();
  }
  private next(): void {
    this.timer ??= setTimeout(() => void this.again().finally(() => ((this.timer = undefined), this.next())), this.everyMs).unref();
  }
}
