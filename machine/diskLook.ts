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

/** The answer each question gets from the disk; one it cannot give now (any error but "not there") throws. */
type Asked<Later> = { [K in keyof DiskLook]: (p: string) => Later extends true ? Promise<ReturnType<DiskLook[K]>> : ReturnType<DiskLook[K]> };
export type DiskAsk = Asked<true>;
/** Any other error (a sharing violation, a drive that is away for a moment) says nothing about what is there. */
const goneElse = <T>(e: unknown, gone: T): T => {
  if (GONE.includes(codeOf(e))) return gone;
  throw e;
};

const NOW: Asked<false> = {
  real: (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch (e) {
      return goneElse(e, undefined);
    }
  },
  link: (p) => {
    try {
      fs.lstatSync(p);
    } catch (e) {
      goneElse(e, undefined);
    }
    return isLink(p);
  },
  exists: (p) => {
    try {
      fs.statSync(p);
      return true;
    } catch (e) {
      return goneElse(e, false);
    }
  },
};

const LATER: DiskAsk = {
  real: (p) => fs.promises.realpath(p).catch((e) => goneElse(e, undefined)), // libuv's, as realpathSync.native is
  link: async (p) => {
    try {
      if ((await fs.promises.lstat(p)).isSymbolicLink()) return true;
      const [at, dir] = [await fs.promises.realpath(p), await fs.promises.realpath(path.dirname(p))];
      return at.toLowerCase() !== path.join(dir, path.basename(p)).toLowerCase();
    } catch (e) {
      if (codeOf(e) !== 'ENOENT') return goneElse(e, false);
      const name = path.basename(p).toLowerCase(); // one whose target is gone is still listed
      return fs.promises.readdir(path.dirname(p)).then((all) => all.some((x) => (process.platform === 'win32' ? x.toLowerCase() === name : x === path.basename(p))), () => false);
    }
  },
  exists: (p) => fs.promises.stat(p).then(() => true, (e) => goneElse(e, false)), // not access: Windows allows that on a link whose target is gone
};

/** What stands for a question the disk could not answer: the answer before it, else this. A link always counts as one: that shuts nothing to the runs' fence. */
const UNSURE: { [K in keyof DiskLook]: ReturnType<DiskLook[K]> } = { real: undefined, link: true, exists: false };
type Known = Map<string, unknown>;
function standIn<K extends keyof DiskLook>(k: K, key: string, before?: Known): ReturnType<DiskLook[K]> {
  return k !== 'link' && before?.has(key) ? (before.get(key) as ReturnType<DiskLook[K]>) : UNSURE[k];
}

/** What a look found: the answer, each question's own answer, and the errors of those that had none. */
export interface Looked<T> {
  value: T;
  known: Known;
  unsure: string[];
}
const lookBy = (ask: <K extends keyof DiskLook>(k: K, p: string) => ReturnType<DiskLook[K]>): DiskLook => ({ real: (p) => ask('real', p), link: (p) => ask('link', p), exists: (p) => ask('exists', p) });
const asKey = (k: string, p: string) => `${k} ${p}`;

/** Asked on the calling thread. */
function lookInPlace<T>(work: (look: DiskLook) => T): Looked<T> {
  const known: Known = new Map();
  const unsure: string[] = [];
  const value = work(
    lookBy((k, p) => {
      const key = asKey(k, p);
      if (!known.has(key))
        try {
          known.set(key, NOW[k](p));
        } catch (e) {
          unsure.push(`${key}: ${codeOf(e)}`);
          return standIn(k, key);
        }
      return known.get(key) as ReturnType<DiskLook[typeof k]>;
    }),
  );
  return { value, known, unsure };
}
/** Asked on the calling thread, each time anew. */
export const LOOK_NOW: DiskLook = lookBy((k, p) => {
  try {
    return NOW[k](p);
  } catch {
    return UNSURE[k];
  }
});

/** How long one question may take: on BEAST a whole round of some eighty took up to 66 s. */
export const ANSWER_WITHIN_MS = 60_000;
/** Threads of the pool (it has four) that questions given up on may hold; with as many, nothing more is asked until one comes back. */
const MAX_HELD = 2;
let held = 0;
/** The disk gave no answer in time. */
export class NoAnswer extends Error {}
let turn: Promise<unknown> = Promise.resolve();
/** One question at a time in the whole process, each for at most `withinMs`. A file call cannot be taken back, so one given up on keeps its thread. */
function answer<T>(what: string, ask: () => Promise<T>, withinMs: number): Promise<T> {
  const mine = turn.then(async () => {
    if (held >= MAX_HELD) throw new NoAnswer(`${what}: not asked, ${held} questions before it have no answer yet`);
    const asked = ask();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => {
      timer = setTimeout(() => {
        held++;
        const back = () => void held--;
        asked.then(back, back);
        no(new NoAnswer(`${what}: no answer in ${withinMs / 1000} s`));
      }, withinMs).unref();
    });
    return Promise.race([asked, late]).finally(() => clearTimeout(timer));
  });
  turn = mine.catch(() => undefined);
  return mine;
}

/**
 * What `work` answers with LOOK_NOW, asked on the thread pool: run again until all it asks is known. A question that meets an
 * error keeps its answer from `before`; one with no answer in time ends the look (NoAnswer). `work` must answer from its look alone.
 */
export async function lookLater<T>(work: (look: DiskLook) => T, { before, ask = LATER, withinMs = ANSWER_WITHIN_MS }: { before?: Known; ask?: DiskAsk; withinMs?: number } = {}): Promise<Looked<T>> {
  const known: Known = new Map();
  const stood: Known = new Map();
  const unsure: string[] = [];
  for (;;) {
    const missing = new Map<string, () => Promise<void>>();
    const value = work(
      lookBy((k, p) => {
        const key = asKey(k, p);
        for (const m of [known, stood]) if (m.has(key)) return m.get(key) as ReturnType<DiskLook[typeof k]>;
        missing.set(key, async () => {
          try {
            known.set(key, await answer(key, () => ask[k](p) as Promise<unknown>, withinMs));
          } catch (e) {
            if (e instanceof NoAnswer) throw e;
            stood.set(key, standIn(k, key, before));
            unsure.push(`${key}: ${codeOf(e)}`);
          }
        });
        return UNSURE[k];
      }),
    );
    if (!missing.size) {
      // What stood in is remembered too: the next error keeps it as well.
      for (const [key, v] of stood) if (before?.has(key)) known.set(key, v);
      return { value, known, unsure };
    }
    for (const find of missing.values()) await find();
  }
}

/** How long after one look the next begins: what a person changes (a folder moved to another disk by a link) counts from then on. */
export const LOOK_EVERY_MS = 10_000;
/** After a look that met an error: sooner, twice as long each time it does so again. */
const LOOK_SOON_MS = 1_000;
/** So many looks in a row with no answer, and what is remembered is too old to start anything by. Looks are counted, not hours: a computer that slept is not late. */
export const TOO_OLD_LOOKS = 5;
/** Kept for as many inputs: a daemon has one or two. */
const KEPT = 8;

interface Kept<I, T> {
  input: I;
  value: T;
  known: Known;
  /** Looks in a row that met an error, and that had no answer. */
  erred: number;
  silent: number;
}
export interface RememberedOptions {
  everyMs?: number;
  withinMs?: number;
  soonMs?: number;
  /** Tests: the disk. */
  ask?: DiskAsk;
  say?: (line: string) => void;
}

/**
 * `work(input)` remembered for each input and looked at again off the event loop, whether it is asked for or not, so an answer is
 * no older than LOOK_EVERY_MS and one look; tooOld() says when the disk stopped answering. An input not seen before is looked at
 * in place, once: the daemon's own at its start.
 */
export class Remembered<I, T> {
  private readonly kept = new Map<string, Kept<I, T>>();
  private timer?: NodeJS.Timeout;
  private readonly work: (input: I, look: DiskLook) => T;
  private readonly o: RememberedOptions;
  constructor(work: (input: I, look: DiskLook) => T, o: RememberedOptions = {}) {
    this.work = work;
    this.o = o;
  }

  of(input: I): T {
    const key = JSON.stringify(input);
    const had = this.kept.get(key);
    if (had) return had.value;
    const { value, known, unsure } = lookInPlace((look) => this.work(input, look));
    this.kept.set(key, { input, value, known, erred: unsure.length ? 1 : 0, silent: 0 });
    if (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value!);
    this.next();
    return value;
  }

  /** Why the answer for `input` is too old to start anything by, or undefined. */
  tooOld(input: I): string | undefined {
    const n = this.kept.get(JSON.stringify(input))?.silent ?? 0;
    return n >= TOO_OLD_LOOKS ? `the disk has not said where its workers write for the last ${n} looks` : undefined;
  }

  /** Every answer looked at again; until its look is done, and when it has no end, the one before it stands. */
  async again(): Promise<void> {
    for (const k of [...this.kept.values()]) await this.look(k);
  }

  private async look(k: Kept<I, T>): Promise<void> {
    try {
      const { value, known, unsure } = await lookLater((look) => this.work(k.input, look), { before: k.known, ask: this.o.ask, withinMs: this.o.withinMs });
      if (k.silent) this.o.say?.(`disk look: answered again after ${k.silent} without (w11743)`);
      if (unsure.length && !k.erred) this.o.say?.(`disk look: ${unsure.length} not answered, the answer before stands and it is asked again soon: ${unsure.slice(0, 3).join(', ')} (w11743)`);
      Object.assign(k, { value, known, erred: unsure.length ? k.erred + 1 : 0, silent: 0 });
    } catch (e) {
      k.silent++;
      if (k.silent === 1 || k.silent === TOO_OLD_LOOKS) this.o.say?.(`disk look: ${(e as Error).message}; the answer before stands${k.silent === 1 ? '' : ', too old now to start anything in the worker fence'} (w11743)`);
    }
  }

  private next(): void {
    const every = this.o.everyMs ?? LOOK_EVERY_MS;
    const erred = [...this.kept.values()].map((k) => k.erred).filter((n) => n > 0);
    const wait = erred.length ? Math.min(every, (this.o.soonMs ?? LOOK_SOON_MS) * 2 ** (Math.min(...erred) - 1)) : every;
    this.timer ??= setTimeout(() => void this.again().finally(() => ((this.timer = undefined), this.next())), wait).unref();
  }
}
