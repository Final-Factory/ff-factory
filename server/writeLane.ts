// The portal's file writes, off its event loop and in order (w11167). On 2026-12-24 F: on BEAST (a ReFS virtual disk) held one
// close() for 90.3 s under CellAccountBroker.apply > writeJsonDurable, on the main thread of four project portals: none of them
// answered a page, a chat message or /api/health meanwhile. fs.promises would not do: its rename still ran on the main thread,
// and each hung call keeps one of libuv's four threads, which serve the pages' files too. So the writes of normal operation go to
// one thread of their own (checkLane.ts, as the daemon's file checks do), one at a time, in the order they were asked for.
//
// What holds:
//   order      per file, writes land in the order asked. A whole-file write still waiting takes a newer one's content (the older
//              would be replaced at once); appends still waiting go as one.
//   crash      each whole-file write is atomic as before (durable.ts: temp file, fsync, rename). A killed process loses only what was
//              not yet on disk: the newest writes, never one before them of the same file.
//   shutdown   a process that exits (process.exit included) first waits here for everything asked (settleWritesSync).
//   reading    a file with writes still waiting is read with them: pendingWrites, withPending.
//   failure    a whole-file write that fails rejects, as the synchronous one threw. Appended lines have no newer version to
//              follow them, so they are tried again until they land. A lost thread's writes go to the next one, in order.
import fs from 'node:fs';
import path from 'node:path';
import { checkLane, LaneLost } from './checkLane.ts';
import type { DurableOptions } from './durable.ts';
import { FILE_WRITES, type FileWrites } from './fileWriteOps.ts';

/** How long a stopping process waits for its last writes; the longest stall seen was 90 s. */
export const SETTLE_MS = 5 * 60_000;
/** Lost this often in a row, the thread is given up for the write at hand, which then runs on the main thread. */
const LOST_MAX = 3;

type Op = keyof FileWrites;
/** A snapshot's steps (durable.ts SnapshotFile) were in the background everywhere before the thread, and stay so. */
const SNAPSHOT_STEPS: ReadonlySet<Op> = new Set(['piece', 'commitPieces', 'dropPieces', 'exists']);
interface Entry {
  /** Its place in the order asked. */
  seq: number;
  key: string;
  op: Op;
  args: unknown[];
  /** Appended lines, for `op: 'appendLines'`. */
  lines?: string;
  posted?: boolean;
  tries: number;
  notBefore: number;
  waiters: { resolve: (v: unknown) => void; reject: (e: Error) => void }[];
}

export interface PendingWrites {
  /** The whole new content still on its way: the file on disk is older. */
  whole?: string;
  /** Lines being appended now: some of them may be on disk already. */
  landing: string;
  /** Lines waiting behind those: none is on disk. */
  waiting: string;
}

type Step = Pick<Entry, 'op' | 'args' | 'lines' | 'tries' | 'seq'>;
/** What the thread is asked: appended lines go with whether they were tried before, and their place in the order. */
const argsOf = (e: Step) => (e.op === 'appendLines' ? [e.args[0], e.lines, e.tries > 0, e.seq] : e.args);
const runHere = (e: Step) => (FILE_WRITES[e.op] as (...a: unknown[]) => unknown)(...argsOf(e));

const keyOf = (file: string) => path.resolve(file);

export class WriteLane {
  private readonly lane: ReturnType<typeof checkLane<FileWrites>>;
  private queue: Entry[] = [];
  private seq = 0;
  private timer?: NodeJS.Timeout;
  private lostInARow = 0;
  private hooked = false;
  /** Whether writes go to the thread. Off (a CLI, most tests): each write is done, by the same code, before its call returns. */
  private threaded = process.env.FF_WRITE_THREAD === 'on';

  constructor(thread: URL = new URL('./fileWriteThread.ts', import.meta.url)) {
    this.lane = checkLane<FileWrites>(thread, 'the file-write thread', 'w11167');
  }

  /** The portal's start: from here on nothing it saves holds its event loop. */
  offLoop() {
    this.threaded = true;
  }

  /** Replace a file, durably (writeFileDurable): resolves once this content, or a newer one asked meanwhile, is on disk. */
  write(file: string, data: string | Buffer, o: DurableOptions = {}): Promise<void> {
    const key = keyOf(file);
    // a view of a bigger buffer would be sent with all of it
    const body = typeof data === 'string' ? data : new Uint8Array(data);
    const last = this.queue.findLast((e) => e.key === key);
    if (last && last.op === 'write' && !last.posted) {
      last.args = [file, body, o];
      return new Promise((resolve, reject) => last.waiters.push({ resolve: resolve as () => void, reject }));
    }
    return this.add(key, 'write', [file, body, o]) as Promise<void>;
  }

  writeJson(file: string, value: unknown, o: DurableOptions & { indent?: number } = {}): Promise<void> {
    const { indent, ...rest } = o;
    return this.write(file, JSON.stringify(value, null, indent) + (indent ? '\n' : ''), rest);
  }

  /** Replace a small file whose loss in a power cut costs little (no fsync), making its folder below `root`. */
  put(root: string, file: string, data: string | Buffer): Promise<void> {
    const key = keyOf(file);
    const body = typeof data === 'string' ? data : new Uint8Array(data);
    const last = this.queue.findLast((e) => e.key === key);
    if (last && last.op === 'put' && !last.posted) {
      last.args = [root, file, body];
      return new Promise((resolve, reject) => last.waiters.push({ resolve: resolve as () => void, reject }));
    }
    return this.add(key, 'put', [root, file, body]) as Promise<void>;
  }

  /** Append whole lines (each with its newline): tried until they are on disk. Resolves then, or when the file's folder is gone. */
  appendLines(file: string, lines: string): Promise<void> {
    const key = keyOf(file);
    const last = this.queue.findLast((e) => e.key === key);
    if (last && last.op === 'appendLines' && !last.posted && !last.tries) {
      last.lines += lines;
      return new Promise((resolve, reject) => last.waiters.push({ resolve: resolve as () => void, reject }));
    }
    return this.add(key, 'appendLines', [file], lines) as Promise<void>;
  }

  /** Another step of the thread's, in its turn. `file`: whose order it is in. */
  run<K extends Op>(file: string, op: K, ...args: Parameters<FileWrites[K]>): Promise<ReturnType<FileWrites[K]>> {
    return this.add(keyOf(file), op, args) as Promise<ReturnType<FileWrites[K]>>;
  }

  busy(file: string): boolean {
    if (!this.queue.length) return false;
    const key = keyOf(file);
    return this.queue.some((e) => e.key === key);
  }

  /** What of a file is still on its way to the disk; undefined: nothing. */
  pending(file: string): PendingWrites | undefined {
    if (!this.queue.length) return undefined;
    const key = keyOf(file);
    let out: PendingWrites | undefined;
    for (const e of this.queue) {
      if (e.key !== key) continue;
      if (e.op === 'write' && typeof e.args[1] === 'string') out = { whole: e.args[1], landing: '', waiting: '' };
      else if (e.op === 'put' && typeof e.args[2] === 'string') out = { whole: e.args[2], landing: '', waiting: '' };
      else if (e.op === 'appendLines') {
        out ??= { landing: '', waiting: '' };
        // tried before: cut off, perhaps, part of the way
        if ((e.posted || e.tries) && out.whole === undefined) out.landing += e.lines;
        else out.waiting += e.lines;
      }
    }
    return out;
  }

  /** Resolves once everything asked for this file so far landed or failed. More may have been asked meanwhile. */
  async landed(file: string): Promise<void> {
    const key = keyOf(file);
    const last = this.queue.findLast((e) => e.key === key);
    if (last) await new Promise<unknown>((r) => last.waiters.push({ resolve: r, reject: r }));
  }

  /** landed, waiting at most `maxMs`: an answer that should mean "saved" where the disk is quick, and still be given where it is not. */
  async landedWithin(file: string, maxMs: number): Promise<void> {
    if (!this.busy(file)) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.landed(file), new Promise((r) => (timer = setTimeout(r, maxMs)))]);
    clearTimeout(timer);
  }

  /** The same for everything asked so far, of any file (they land in the order asked). */
  async allWithin(maxMs: number): Promise<void> {
    const last = this.queue.at(-1);
    if (last) await this.landedWithin(last.key, maxMs);
  }

  /** Whether anything below this folder is still on its way. */
  busyBelow(dir: string): boolean {
    const under = keyOf(dir) + path.sep;
    return this.queue.some((e) => e.key.startsWith(under));
  }

  /** Resolves once nothing at all is waiting (tests). */
  async idle(): Promise<void> {
    while (this.queue.length) await this.landed(this.queue.at(-1)!.key);
  }

  /**
   * Everything asked so far on disk before this returns, holding the thread that asks: a stop, or a synchronous write or load of a
   * file that has writes waiting. False: `maxMs` passed first.
   */
  settleSync(maxMs = SETTLE_MS): boolean {
    if (!this.queue.length) return true;
    clearTimeout(this.timer);
    this.timer = undefined;
    const all = this.queue;
    for (const e of all) if (!e.posted) this.post(e);
    if (!this.lane.settleSync(maxMs)) {
      console.error(`file writes: ${all.length} did not reach the disk in ${Math.round(maxMs / 1000)} s: ${[...new Set(all.map((e) => path.basename(e.key)))].slice(0, 10).join(', ')} (w11167)`);
      return false;
    }
    // Done; their answers come when the event loop turns again, and one that failed is taken up again then.
    this.queue = [];
    return true;
  }

  async stopForTests() {
    await this.lane.stopForTests();
  }

  private add(key: string, op: Op, args: unknown[], lines?: string): Promise<unknown> {
    if (!this.threaded && !SNAPSHOT_STEPS.has(op)) {
      if (this.queue.some((e) => e.key === key)) this.settleSync();
      try {
        return Promise.resolve(runHere({ op, args, lines, tries: 0, seq: this.seq++ }));
      } catch (e) {
        return Promise.reject(e as Error);
      }
    }
    if (!this.hooked) {
      this.hooked = true;
      process.on('exit', () => this.settleSync());
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ seq: this.seq++, key, op, args, lines, tries: 0, notBefore: 0, waiters: [{ resolve, reject }] });
      this.pump();
    });
  }

  /** Starts the first write that may go: one at a time, so what waits can still take newer content. */
  private pump() {
    if (this.queue.some((e) => e.posted)) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = Date.now();
    const held = new Set<string>();
    let soonest = Infinity;
    for (const e of this.queue) {
      if (held.has(e.key)) continue;
      if (e.notBefore <= now) return this.post(e);
      held.add(e.key);
      soonest = Math.min(soonest, e.notBefore);
    }
    if (soonest < Infinity) {
      this.timer = setTimeout(() => this.pump(), soonest - now);
      this.timer.unref();
    }
  }

  private post(e: Entry) {
    e.posted = true;
    (this.lane.ask as (op: string, ...a: unknown[]) => Promise<unknown>)(e.op, ...argsOf(e)).then(
      (v) => {
        this.lostInARow = 0;
        this.finish(e, () => e.waiters.forEach((w) => w.resolve(v)));
      },
      (err: Error) => this.failed(e, err),
    );
  }

  private finish(e: Entry, tell: () => void) {
    const i = this.queue.indexOf(e);
    if (i >= 0) this.queue.splice(i, 1);
    tell();
    this.pump();
  }

  private failed(e: Entry, err: Error): void {
    const lost = err instanceof LaneLost;
    const gone = (err as NodeJS.ErrnoException).code === 'ENOENT';
    if (!lost && (e.op !== 'appendLines' || gone)) {
      if (e.op !== 'appendLines') return this.finish(e, () => e.waiters.forEach((w) => w.reject(err)));
      // The folder is gone (a test's temp folder, or the data drive): nothing to append to.
      console.warn(`file writes: ${path.basename(e.key)}: its folder is gone; ${e.lines!.length} characters dropped (w11167)`);
      return this.finish(e, () => e.waiters.forEach((w) => w.resolve(undefined)));
    }
    // Again: the same step, before everything asked after it.
    e.posted = false;
    e.tries++;
    if (!this.queue.includes(e)) {
      const at = this.queue.findIndex((x) => x.seq > e.seq);
      this.queue.splice(at < 0 ? this.queue.length : at, 0, e);
    }
    if (lost) {
      if (e === this.queue[0]) this.lostInARow++;
      if (this.lostInARow === 1 || this.lostInARow === LOST_MAX) console.error(`file writes: ${err.message}; ${this.lostInARow < LOST_MAX ? 'its writes go to a new one' : `writing ${path.basename(e.key)} on the main thread`} (w11167)`);
      if (this.lostInARow >= LOST_MAX) {
        this.lostInARow = 0;
        e.posted = true;
        try {
          const v = runHere(e);
          return this.finish(e, () => e.waiters.forEach((w) => w.resolve(v)));
        } catch (x) {
          return this.failed(e, x as Error);
        }
      }
    } else {
      e.notBefore = Date.now() + Math.min(30_000, 250 * 2 ** e.tries);
      if (e.tries <= 3 || e.tries % 20 === 0) console.warn(`file writes: could not append to ${path.basename(e.key)}, trying again (${e.tries}): ${err.message} (w11167)`);
    }
    this.pump();
  }
}

/** A file's text with what is still on its way to it. `text`: what was read, undefined when there is no file yet. */
export function withPending(text: string | undefined, p: PendingWrites | undefined): string | undefined {
  if (!p) return text;
  if (p.whole !== undefined) return p.whole + p.waiting;
  // A last line without its end is one half appended (it follows whole, below) or one a crash tore.
  const base = (text ?? '').slice(0, (text ?? '').lastIndexOf('\n') + 1);
  const { landing } = p;
  // How many of the landing lines the file has: `text` may be only its end, shorter than they are.
  let k = base ? landing.length : 0;
  while (k > 0) {
    const there = landing.slice(0, k);
    if (base.endsWith(there) || there.endsWith(`\n${base}`)) break;
    k = landing.lastIndexOf('\n', k - 2) + 1;
  }
  return base + landing.slice(k) + p.waiting;
}

/** This process's lane: every write of the portal's normal operation goes through it. */
export const fileWrites = new WriteLane();

/**
 * Save what this process holds in memory and reads back only at its next start. The caller goes on at once; a failure is told to
 * `failed` and the next save writes it all again. Whoever's answer means "saved" awaits fileWrites.write instead.
 */
export function saveJsonSoon(file: string, value: unknown, o: DurableOptions & { indent?: number } = {}, failed: (e: Error) => void = () => {}): void {
  fileWrites.writeJson(file, value, o).catch(failed);
}

/** A file of appended lines (a turn log) with those still on their way; undefined when there is none. */
export function linesNow(file: string): string | undefined {
  let text: string | undefined;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // none yet
  }
  return withPending(text, fileWrites.pending(file));
}

/** A small file's text as this process last asked it to be, on disk already or not. Throws when there is none, as readFileSync does. */
export function readTextNow(file: string): string {
  return fileWrites.pending(file)?.whole ?? fs.readFileSync(file, 'utf8');
}

export const settleWritesSync = (maxMs?: number) => fileWrites.settleSync(maxMs);
