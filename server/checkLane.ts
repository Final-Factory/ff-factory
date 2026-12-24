// A thread of its own for synchronous file checks (w10397, w11127): the event loop's side (checkLane) and the thread's
// (serveChecks). A lane starts its thread on the first ask and keeps it; the thread holds the process open only while an ask is
// pending. Asks of one lane run one at a time, in the order they were made. A thread that fails or exits rejects what was
// pending, so a check never answers "fine" without having run; the next ask starts a new thread. Nothing here falls back to
// running the check on the event loop.
//
// The counter (w11127): on BEAST single realpaths took 43 to 109 s in the minutes after a restart while lstat and open on the
// same drive stayed quick, and off the event loop no stall profile names them any more. So the thread times its own realpath,
// lstat and open calls, and an ask that takes SLOW_ASK_MS or more is told with its call count and its longest call.
import fs from 'node:fs';
import { parentPort, SHARE_ENV, Worker, workerData } from 'node:worker_threads';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Table = Record<string, (...args: any[]) => unknown>;
interface Ask {
  id: number;
  op: string;
  args: unknown[];
}
interface Took {
  ms: number;
  calls: number;
  longest?: { call: string; path: string; ms: number };
}
/** A thrown error keeps its message and its system code (callers tell ENOENT from the rest). */
type Answer = { id: number; took?: Took } & ({ value: unknown } | { error: string; code?: string });
type Waiting = { op: string; resolve: (v: unknown) => void; reject: (e: Error) => void };

export const SLOW_ASK_MS = 2000;

let tellSlow: (line: string) => void = () => {};
/** Where slow asks are told: the daemon's log. */
export function onSlowCheck(tell: (line: string) => void): void {
  tellSlow = tell;
}

const secs = (ms: number) => (ms / 1000).toFixed(1);
export function slowCheckLine(name: string, op: string, t: Took): string {
  const l = t.longest;
  return `file checks: ${op} took ${secs(t.ms)} s on ${name}, off the main loop: ${t.calls} file calls${l ? `, the longest ${l.call} ${secs(l.ms)} s on ${l.path}` : ''} (w11127)`;
}

export interface CheckLane<T extends Table> {
  /** Runs one of the thread's checks: its answer, or a rejection with the check's own error (message and code). */
  ask<K extends keyof T & string>(op: K, ...args: Parameters<T[K]>): Promise<ReturnType<T[K]>>;
  /**
   * w11167: hold this thread until every ask made so far has run, at most `maxMs`; whether they all have. For a process about to
   * exit, whose event loop will not turn again: their answers arrive only if it does.
   */
  settleSync(maxMs: number): boolean;
  /** Tests: stop the thread as a crash would. */
  stopForTests(): Promise<void>;
}

/** w11167: a rejection because the thread was lost, not because the check failed: the check may have run, in part or whole. */
export class LaneLost extends Error {}

/** A lane running `file` (a module that calls serveChecks). `name` and `tag` word its errors. */
export function checkLane<T extends Table>(file: URL, name: string, tag: string): CheckLane<T> {
  let worker: Worker | undefined;
  let nextId = 1;
  /** How many asks the running thread took, and (written by the thread, read by settleSync) how many it finished. */
  let taken = 0;
  let finished = new Int32Array(new SharedArrayBuffer(4));
  const pending = new Map<number, Waiting>();

  const start = (): Worker => {
    // SHARE_ENV: a copied process.env is case-sensitive on Windows, where PATH is spelled Path.
    taken = 0;
    finished = new Int32Array(new SharedArrayBuffer(4));
    const w = new Worker(file, { env: SHARE_ENV, workerData: { laneFinished: finished } });
    w.unref();
    w.on('message', (m: Answer) => {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (!pending.size) w.unref();
      if (m.took) tellSlow(slowCheckLine(name, p.op, m.took));
      if ('error' in m) p.reject(Object.assign(new Error(m.error), m.code ? { code: m.code } : {}));
      else p.resolve(m.value);
    });
    let gone = false;
    const lost = (why: string) => {
      if (gone) return;
      gone = true;
      if (worker === w) worker = undefined;
      const left = [...pending.values()];
      pending.clear();
      for (const p of left) p.reject(new LaneLost(`${name} ${why} (${tag})`));
    };
    w.on('error', (e: Error) => lost(`failed: ${e?.message ?? e}`));
    w.on('exit', (code) => lost(`stopped (exit ${code})`));
    worker = w;
    return w;
  };

  return {
    ask: (op, ...args) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        try {
          const w = worker ?? start();
          pending.set(id, { op, resolve: resolve as (v: unknown) => void, reject });
          w.postMessage({ id, op, args } satisfies Ask);
          taken++;
          w.ref();
        } catch (e) {
          pending.delete(id);
          reject(new Error(`${name} took no ask: ${(e as Error).message} (${tag})`));
        }
      }),
    settleSync(maxMs) {
      const until = performance.now() + maxMs;
      for (;;) {
        const n = Atomics.load(finished, 0);
        if (n >= taken) return true;
        const left = until - performance.now();
        if (left <= 0) return false;
        Atomics.wait(finished, 0, n, left);
      }
    },
    async stopForTests() {
      if (worker) await worker.terminate();
      await new Promise((r) => setImmediate(r));
    },
  };
}

/** Times every call `take` wraps, for the ask that is running. */
function timedCalls() {
  let calls = 0;
  let longest: Took['longest'];
  const timed = <F extends (...a: never[]) => unknown>(call: string, f: F): F =>
    ((...a: never[]) => {
      const t0 = performance.now();
      try {
        return f(...a);
      } finally {
        const ms = performance.now() - t0;
        calls++;
        if (!longest || ms > longest.ms) longest = { call, path: String(a[0]), ms };
      }
    }) as unknown as F;
  fs.realpathSync.native = timed('realpath', fs.realpathSync.native);
  fs.lstatSync = timed('lstat', fs.lstatSync as never) as typeof fs.lstatSync;
  fs.openSync = timed('open', fs.openSync);
  // w11167: the calls a stalled write sat in on BEAST (a close of 90 s, an existsSync of 24 s).
  fs.closeSync = timed('close', fs.closeSync);
  fs.fsyncSync = timed('fsync', fs.fsyncSync);
  fs.existsSync = timed('exists', fs.existsSync);
  fs.renameSync = timed('rename', fs.renameSync);
  fs.appendFileSync = timed('append', fs.appendFileSync);
  return {
    reset: () => ((calls = 0), (longest = undefined)),
    took: (ms: number): Took => ({ ms, calls, ...(longest ? { longest } : {}) }),
  };
}

/** The thread's side: answers each ask from `checks`. */
export function serveChecks(checks: Table): void {
  const port = parentPort;
  if (!port) return;
  const timing = timedCalls();
  const finished = (workerData as { laneFinished?: Int32Array } | null)?.laneFinished;
  port.on('message', (m: Ask) => {
    timing.reset();
    const t0 = performance.now();
    let answer: Answer;
    try {
      answer = { id: m.id, value: checks[m.op](...m.args) };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      answer = { id: m.id, error: (e as Error).message, ...(typeof code === 'string' ? { code } : {}) };
    }
    const ms = performance.now() - t0;
    if (finished) {
      Atomics.add(finished, 0, 1);
      Atomics.notify(finished, 0);
    }
    port.postMessage(ms >= SLOW_ASK_MS ? { ...answer, took: timing.took(ms) } : answer);
  });
}
