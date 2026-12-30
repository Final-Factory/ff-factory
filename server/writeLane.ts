// The portal's file writes, off its event loop and in order (w11167). On 2026-12-24 F: on BEAST (a ReFS virtual disk) held one
// close() for 90.3 s under CellAccountBroker.apply > writeJsonDurable, on the main thread of four project portals: none of them
// answered a page, a chat message or /api/health meanwhile. fs.promises would not do: its rename still ran on the main thread,
// and each hung call keeps one of libuv's four threads, which serve the pages' files too. So the writes of normal operation go to
// one thread of their own (checkLane.ts, as the daemon's file checks do), one at a time, in the order they were asked for.
//
// What holds:
//   order      per file, writes land in the order asked; between files there is no promise (a waiting write that takes newer
//              content keeps its place, before files asked for since). A whole-file write still waiting takes a newer one's content (the older
//              would be replaced at once); appends still waiting go as one.
//   crash      each whole-file write is atomic as before (durable.ts: temp file, fsync, rename). A killed process loses only what was
//              not yet on disk: the newest writes, never one before them of the same file.
//   shutdown   a process that exits (process.exit included) first waits here for everything asked (settleSync), and says which
//              files it waits for. What the disk still refuses, or holds longer than whoever stops the process allows, is lost.
//   reading    a file with writes still waiting is read with them: pendingWrites, withPending.
//   failure    a whole-file write that fails rejects, as the synchronous one threw. Appended lines and a rewritten transcript have
//              no newer version to follow them, so they are tried again until they land, before anything asked later of their file.
//              A lost thread's writes go to the next one, in order.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { checkLane, LaneLost } from './checkLane.ts';
import type { DurableOptions } from './durable.ts';
import { FILE_WRITES, type FileWrites } from './fileWriteOps.ts';

/** How long a stopping process waits for its last writes; the longest stall seen was 90 s. */
export const SETTLE_MS = 5 * 60_000;
/** But this long for what the disk refuses, rather than holds: a file that stays refused must not make every stop long. */
const REFUSED_MS = 10_000;
/** It says what it waits for after this long, well before a service manager or script stops waiting for the process (60 s or more). */
const TELL_MS = 10_000;
/** Lost this often in a row, the thread is given up for the write at hand, which then runs on the main thread. */
const LOST_MAX = 3;

type Op = keyof FileWrites;
/** A snapshot's steps (durable.ts SnapshotFile) were in the background everywhere before the thread, and stay so. */
const SNAPSHOT_STEPS: ReadonlySet<Op> = new Set(['piece', 'commitPieces', 'dropPieces', 'exists']);
/** Nothing newer follows these, so a refused one is tried again. */
const KEPT: ReadonlySet<Op> = new Set(['appendLines', 'rewrite', 'amendLine', 'image']);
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
  /** The file was removed meanwhile: not tried again. */
  dropped?: boolean;
  /** Told once it landed, failed or was refused a first time (landed). */
  lookers: (() => void)[];
  waiters: { resolve: (v: unknown) => void; reject: (e: Error) => void }[];
  /** Runs in the work that asked for it: whoever's write lets it go, it goes through its own project's fence (w11567). */
  asker: <T>(run: () => T) => T;
}

export interface PendingWrites {
  /** The whole new content still on its way: the file on disk is older. */
  whole?: string;
  /** The file is being removed; `whole` is then empty. */
  gone?: boolean;
  /** Lines being appended now: some of them may be on disk already. */
  landing: string;
  /** Lines waiting behind those: none is on disk. */
  waiting: string;
  /** w11850: single-line transcript amends still on their way to disk, in order. */
  amends?: { seq: number; sent: boolean; line: string }[];
}

type Step = Pick<Entry, 'op' | 'args' | 'lines' | 'tries'>;
/** What the thread is asked: appended lines go with whether they were tried before. */
const argsOf = (e: Step) => (e.op === 'appendLines' ? [e.args[0], e.lines, e.tries > 0] : e.args);
const runHere = (e: Step) => (FILE_WRITES[e.op] as (...a: unknown[]) => unknown)(...argsOf(e));

const keyOf = (file: string) => path.resolve(file);

export class WriteLane {
  private readonly lane: ReturnType<typeof checkLane<FileWrites>>;
  private queue: Entry[] = [];
  private seq = 0;
  private timer?: NodeJS.Timeout;
  private lostInARow = 0;
  private hooked = false;
  /** Inside drive: this thread waits, and its event loop does not turn. */
  private holding = false;
  /** Whether writes go to the thread. Off (a CLI, most tests): each write is done, by the same code, before its call returns. */
  private threaded = process.env.FF_WRITE_THREAD === 'on';

  private readonly refusedMs: number;

  /** `limits`: a test's shorter ones, so it need not wait out the real ones. */
  constructor(thread: URL = new URL('./fileWriteThread.ts', import.meta.url), limits: { refusedMs?: number; startMs?: number } = {}) {
    this.refusedMs = limits.refusedMs ?? REFUSED_MS;
    this.lane = checkLane<FileWrites>(thread, 'the file-write thread', 'w11167', limits.startMs);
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

  /** Append whole lines (each with its newline): tried until they are on disk. Rejects when the file's folder, or the file, is gone. */
  appendLines(file: string, lines: string): Promise<void> {
    const key = keyOf(file);
    const last = this.queue.findLast((e) => e.key === key);
    if (last && last.op === 'appendLines' && !last.posted && !last.tries) {
      last.lines += lines;
      return new Promise((resolve, reject) => last.waiters.push({ resolve: resolve as () => void, reject }));
    }
    return this.add(key, 'appendLines', [file], lines) as Promise<void>;
  }

  /**
   * An appended file whole, one of its lines changed: `text` holds every line asked before, on disk or not, so what still waits for
   * this file is left out. Tried until it is on disk.
   */
  rewrite(file: string, text: string): Promise<void> {
    const key = keyOf(file);
    const waiting = this.queue.filter((e) => e.key === key && !e.posted);
    const first = waiting.shift();
    if (!first) return this.add(key, 'rewrite', [file, text]) as Promise<void>;
    for (const e of waiting) {
      first.waiters.push(...e.waiters);
      first.lookers.push(...e.lookers);
    }
    this.queue = this.queue.filter((e) => !waiting.includes(e));
    first.op = 'rewrite';
    first.args = [file, text];
    first.lines = undefined;
    return new Promise((resolve, reject) => first.waiters.push({ resolve: resolve as () => void, reject }));
  }

  /** w11850: replace one JSONL line in `file` off the main thread in streaming chunks (O(1) memory). */
  amendLine(file: string, seq: number, sent: boolean, line: string): Promise<void> {
    return this.add(keyOf(file), 'amendLine', [file, seq, sent, line]) as Promise<void>;
  }

  /** Remove a file and those that belong to it, after a write under way; what waits for it is dropped, or it would come back. */
  remove(file: string, ...beside: string[]): Promise<void> {
    const key = keyOf(file);
    this.drop((e) => e.key === key);
    return this.add(key, 'remove', [[file, ...beside]]) as Promise<void>;
  }

  /** The same for a folder. */
  removeTree(dir: string): Promise<void> {
    const under = keyOf(dir) + path.sep;
    this.drop((e) => e.key.startsWith(under));
    return this.add(keyOf(dir), 'removeTree', [dir]) as Promise<void>;
  }

  private drop(which: (e: Entry) => boolean) {
    const out = this.queue.filter((e) => which(e) && !e.posted);
    for (const e of this.queue) if (e.posted && which(e)) e.dropped = true;
    this.queue = this.queue.filter((e) => !out.includes(e));
    for (const e of out) this.tell(e, (w) => w.resolve(undefined));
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

  /** Whether the thread is writing this file now. Until the event loop turns, no other write of it starts. */
  writing(file: string): boolean {
    const key = keyOf(file);
    return this.queue.some((e) => e.posted && e.key === key);
  }

  /** What of a file is still on its way to the disk; undefined: nothing. */
  pending(file: string): PendingWrites | undefined {
    if (!this.queue.length) return undefined;
    const key = keyOf(file);
    let out: PendingWrites | undefined;
    for (const e of this.queue) {
      if (e.key !== key) continue;
      if (e.op === 'write' && typeof e.args[1] === 'string') out = { whole: e.args[1], landing: '', waiting: '' };
      else if (e.op === 'rewrite') out = { whole: e.args[1] as string, landing: '', waiting: '' };
      else if (e.op === 'remove') out = { whole: '', gone: true, landing: '', waiting: '' };
      else if (e.op === 'put' && typeof e.args[2] === 'string') out = { whole: e.args[2], landing: '', waiting: '' };
      else if (e.op === 'appendLines') {
        out ??= { landing: '', waiting: '' };
        // tried before: cut off, perhaps, part of the way
        if ((e.posted || e.tries) && out.whole === undefined) out.landing += e.lines;
        else out.waiting += e.lines;
      } else if (e.op === 'amendLine') {
        out ??= { landing: '', waiting: '' };
        (out.amends ??= []).push({ seq: e.args[1] as number, sent: e.args[2] as boolean, line: e.args[3] as string });
      }
    }
    return out;
  }

  /**
   * Resolves once everything asked for this file so far landed or failed, or was refused and waits to be tried again (its reader
   * must not wait for a file that stays refused). More may have been asked meanwhile.
   */
  async landed(file: string): Promise<void> {
    const key = keyOf(file);
    const last = this.queue.findLast((e) => e.key === key);
    if (last) await new Promise<void>((r) => last.lookers.push(r));
  }

  /** landed, and whether it did: false while the disk refuses it and it waits to be tried again (w11647). */
  async saved(file: string): Promise<boolean> {
    const key = keyOf(file);
    // A rewrite may take what waited into its own entry, so an entry that is gone is not yet a line on disk: look until none is left.
    for (let i = 0; i < 5; i++) {
      const last = this.queue.findLast((e) => e.key === key);
      if (!last) return true;
      await new Promise<void>((r) => last.lookers.push(r));
      if (this.queue.includes(last)) return false;
    }
    return !this.queue.some((e) => e.key === key);
  }

  /** landed, waiting at most `maxMs`: an answer that should mean "saved" where the disk is quick, and still be given where it is not. */
  async landedWithin(file: string, maxMs: number): Promise<void> {
    if (this.busy(file)) await this.within(this.landed(file), maxMs);
  }

  /** The same for everything asked so far, of any file. */
  async allWithin(maxMs: number): Promise<void> {
    if (this.queue.length) await this.within(Promise.all(this.queue.map((e) => new Promise<void>((r) => e.lookers.push(r)))), maxMs);
  }

  private async within(done: Promise<unknown>, maxMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([done, new Promise((r) => (timer = setTimeout(r, maxMs)))]);
    clearTimeout(timer);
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
   * Everything asked so far on disk before this returns, holding the thread that asks: a stop. False: `maxMs` passed first, or the
   * disk went on refusing something; the log then names the files.
   */
  settleSync(maxMs = SETTLE_MS): boolean {
    for (const e of this.queue) e.notBefore = 0;
    return this.drive(() => !this.queue.length, maxMs);
  }

  /**
   * One file's writes on disk before this returns: a synchronous write or load of a file that has some waiting. It waits for no other
   * file's: what the thread has not begun is done here.
   */
  settleFileSync(file: string, maxMs = SETTLE_MS): boolean {
    const key = keyOf(file);
    const until = performance.now() + maxMs;
    for (let e = this.queue.find((x) => x.key === key); e; e = this.queue.find((x) => x.key === key)) {
      const at = e;
      const inThread = SNAPSHOT_STEPS.has(at.op); // its temp file is open there
      if (at.posted || inThread) {
        if (!this.drive(() => !this.queue.includes(at) || (!at.posted && !inThread), until - performance.now())) return false;
        continue;
      }
      try {
        const v = at.asker(() => runHere(at));
        this.finish(at, (w) => w.resolve(v));
      } catch (x) {
        this.failed(at, x as Error);
        if (this.queue.includes(at)) return false; // refused, and tried again later
      }
    }
    return true;
  }

  /** Runs the queue without the event loop until `done`. */
  private drive(done: () => boolean, maxMs: number): boolean {
    if (done()) return true;
    const names = () => `${this.queue.length} (${[...new Set(this.queue.map((e) => path.basename(e.key)))].slice(0, 10).join(', ')})`;
    const from = performance.now();
    let told = false;
    let refused: number | undefined; // since when every file's first write is a refused one
    const outer = this.holding;
    this.holding = true;
    try {
      for (;;) {
        if (done()) return true;
        const now = performance.now();
        const left = from + maxMs - now;
        if (!this.queue.some((e) => e.posted)) refused = this.queue.every((e) => this.queue.find((x) => x.key === e.key)!.tries > 0) ? (refused ?? now) : undefined;
        if (left <= 0 || (refused !== undefined && now - refused > this.refusedMs && !this.queue.some((e) => e.posted))) {
          console.error(`file writes: ${names()} did not reach the disk in ${Math.round((now - from) / 1000)} s (w11167)`);
          return false;
        }
        if (!told && now - from > TELL_MS) {
          told = true;
          console.error(`file writes: waiting for ${names()} to reach the disk (w11167)`);
        }
        const wait = Math.min(left, told ? left : TELL_MS + 1);
        const began = this.pump();
        if (this.queue.some((e) => e.posted)) this.lane.take(wait);
        else if (!began) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(wait, 50)); // refused ones, until their next try
        // Time a try spends held by the disk is not time it was refused.
        if (refused !== undefined) refused += Math.max(0, performance.now() - now - 1000);
      }
    } finally {
      this.holding = outer;
      if (!outer) this.pump();
    }
  }

  async stopForTests() {
    await this.lane.stopForTests();
  }

  private add(key: string, op: Op, args: unknown[], lines?: string): Promise<unknown> {
    if (!this.threaded && !SNAPSHOT_STEPS.has(op)) {
      this.settleFileSync(key);
      try {
        return Promise.resolve(runHere({ op, args, lines, tries: 0 }));
      } catch (e) {
        return Promise.reject(e as Error);
      }
    }
    if (!this.hooked) {
      this.hooked = true;
      process.on('exit', () => this.settleSync());
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ seq: this.seq++, key, op, args, lines, tries: 0, notBefore: performance.now(), lookers: [], waiters: [{ resolve, reject }], asker: AsyncLocalStorage.snapshot() });
      this.pump();
    });
  }

  /**
   * Starts the write due longest, of those first of their file: one at a time, so what waits can still take newer content. By when
   * they are due, so refused ones tried again never keep the others waiting. While drive holds the thread only drive calls it.
   */
  private pump(): boolean {
    if (this.queue.some((e) => e.posted)) return false;
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = performance.now();
    const held = new Set<string>();
    let first: Entry | undefined;
    for (const e of this.queue) {
      if (held.has(e.key)) continue;
      held.add(e.key);
      if (!first || e.notBefore < first.notBefore) first = e;
    }
    if (first && first.notBefore <= now) {
      first.asker(() => this.post(first));
      return true;
    }
    if (first) {
      this.timer = setTimeout(() => this.pump(), first.notBefore - now);
      this.timer.unref();
    }
    return false;
  }

  private post(e: Entry) {
    e.posted = true;
    if (this.holding && this.lostInARow >= LOST_MAX) {
      try {
        const v = e.asker(() => runHere(e));
        return this.finish(e, (w) => w.resolve(v));
      } catch (x) {
        return this.failed(e, x as Error);
      }
    }
    this.lane.post(
      e.op,
      argsOf(e) as never,
      (v) => {
        this.lostInARow = 0;
        this.finish(e, (w) => w.resolve(v));
      },
      (err) => this.failed(e, err),
    );
  }

  private tell(e: Entry, how: (w: Entry['waiters'][number]) => void) {
    e.waiters.forEach(how);
    e.lookers.forEach((l) => l());
  }

  private finish(e: Entry, how: (w: Entry['waiters'][number]) => void) {
    const i = this.queue.indexOf(e);
    if (i >= 0) this.queue.splice(i, 1);
    this.tell(e, how);
    if (!this.holding) this.pump();
  }

  private failed(e: Entry, err: Error): void {
    // Its file is removed next: nothing is lost, as for a write that still waited (drop).
    if (e.dropped) return this.finish(e, (w) => w.resolve(undefined));
    const lost = err instanceof LaneLost;
    // A folder that is gone (a test's temp folder, or the data drive) leaves nothing to append to.
    const over = !lost && (!KEPT.has(e.op) || (err as NodeJS.ErrnoException).code === 'ENOENT');
    if (over) return this.finish(e, (w) => w.reject(err));
    // Again: the same step, before everything asked after it.
    e.posted = false;
    e.tries++;
    if (lost) {
      // No event loop turns to start another thread's file from a disk that hangs, or that lacks it: this write is done here.
      this.lostInARow = err.unstarted && this.holding ? LOST_MAX : this.lostInARow + 1;
      if (this.lostInARow === 1 || this.lostInARow === LOST_MAX) console.error(`file writes: ${err.message}; ${this.lostInARow < LOST_MAX ? 'its writes go to a new one' : `writing ${path.basename(e.key)} on the main thread`} (w11167)`);
      if (this.lostInARow >= LOST_MAX) {
        // A stop finds no thread that starts: the rest is written here too, without the wait for one per file.
        this.lostInARow = err.unstarted && this.holding ? LOST_MAX : 0;
        e.posted = true;
        try {
          const v = e.asker(() => runHere(e));
          return this.finish(e, (w) => w.resolve(v));
        } catch (x) {
          return this.failed(e, x as Error);
        }
      }
    } else {
      e.notBefore = performance.now() + Math.min(this.holding ? 500 : 30_000, 250 * 2 ** e.tries);
      // Those who look at what waits behind it too.
      for (const x of this.queue) if (x.key === e.key) x.lookers.splice(0).forEach((l) => l());
      if (e.tries <= 3 || e.tries % 20 === 0) console.warn(`file writes: could not write ${path.basename(e.key)}, trying again (${e.tries}): ${err.message} (w11167)`);
    }
    if (!this.holding) this.pump();
  }
}

/** Apply pending single-line JSONL amends to a transcript text (w11850). */
function applyPendingAmends(text: string, amends: readonly { seq: number; sent: boolean; line: string }[]): string {
  const rows = text.split('\n');
  for (const a of amends) {
    const needle = String(a.seq);
    let idx = -1;
    let fallback = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (!r || !r.includes(needle)) continue;
      try {
        const obj = JSON.parse(r.replace(/^\0+/, '')) as { seq?: number; sentAs?: number };
        if (a.sent && obj.sentAs === a.seq) {
          idx = i;
          break;
        }
        if (obj.seq === a.seq) {
          if (!a.sent) {
            idx = i;
            break;
          }
          if (fallback < 0) fallback = i;
        }
      } catch {
        // torn line; skip
      }
    }
    const at = idx >= 0 ? idx : fallback;
    if (at >= 0) rows[at] = a.line;
  }
  return rows.join('\n');
}

/** A file's text with what is still on its way to it. `text`: what was read, undefined when there is no file yet. */
export function withPending(text: string | undefined, p: PendingWrites | undefined): string | undefined {
  if (!p) return text;
  let out: string | undefined;
  if (p.whole !== undefined) out = p.gone && !p.waiting ? undefined : p.whole + p.waiting;
  else {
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
    out = base + landing.slice(k) + p.waiting;
  }
  return out !== undefined && p.amends?.length ? applyPendingAmends(out, p.amends) : out;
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

/** readTextNow, a file read off the main thread (w11167). */
export async function readTextLater(file: string): Promise<string> {
  return fileWrites.pending(file)?.whole ?? (await fs.promises.readFile(file, 'utf8'));
}
