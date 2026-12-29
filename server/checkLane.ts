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
import type { GitLaunch, GitRefusal } from './safeGit.ts';
import { MessageChannel, parentPort, receiveMessageOnPort, SHARE_ENV, Worker, workerData, type MessagePort } from 'node:worker_threads';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Table = Record<string, (...args: any[]) => unknown>;
interface Ask {
  id: number;
  op: string;
  args: unknown[];
  /** w11555: the worker fence this process's own file calls go through (laneFence); the thread's then do too. */
  fence?: GitLaunch | GitRefusal;
}
interface Took {
  ms: number;
  calls: number;
  longest?: { call: string; path: string; ms: number };
}
/** A thrown error keeps its message and its system code (callers tell ENOENT from the rest). */
type Answer = { id: number; took?: Took } & ({ value: unknown } | { error: string; code?: string });
type Waiting = { op: string; at: number; resolve: (v: unknown) => void; reject: (e: Error) => void };
/** An ask with no answer for this long is told once: every ask behind it waits, and nothing else says so (w11820). */
const STUCK_MS = 5 * 60_000;
/** What the thread writes for a lane that waits without its event loop (take): how many asks it finished, and whether it runs. */
const FINISHED = 0;
const RUNS = 1; // 0: starting
const SERVING = 1;
/** Never served in time, and must not begin. */
const GIVEN_UP = 3;
const ENDED = 2;
/** A thread that has not begun to serve after this long, while take() waits for it, is given up: its file may be gone. */
const START_MS = 10_000;

export const SLOW_ASK_MS = 2000;

let tellSlow: (line: string) => void = () => {};
/** Where slow asks are told: the daemon's log. */
export function onSlowCheck(tell: (line: string) => void): void {
  tellSlow = tell;
}

let fenceNow: (() => GitLaunch | GitRefusal | undefined) | undefined;
/**
 * w11555: a thread has a `node:fs` of its own, which this process's guard (fenceGuard.ts guardFiles) does not wrap. While that guard
 * is on, each ask carries the fence as it is then, and the thread wraps its own calls before it runs the check.
 */
export function laneFence(now: typeof fenceNow): void {
  fenceNow = now;
}

const secs = (ms: number) => (ms / 1000).toFixed(1);
export function slowCheckLine(name: string, op: string, t: Took): string {
  const l = t.longest;
  return `file checks: ${op} took ${secs(t.ms)} s on ${name}, off the main loop: ${t.calls} file calls${l ? `, the longest ${l.call} ${secs(l.ms)} s on ${l.path}` : ''} (w11127)`;
}

export interface CheckLane<T extends Table> {
  /** Runs one of the thread's checks: its answer, or a rejection with the check's own error (message and code). */
  ask<K extends keyof T & string>(op: K, ...args: Parameters<T[K]>): Promise<ReturnType<T[K]>>;
  /** ask, whose answer goes to a callback in the turn it arrives in, or inside take(). */
  post<K extends keyof T & string>(op: K, args: Parameters<T[K]>, resolve: (v: ReturnType<T[K]>) => void, reject: (e: Error) => void): void;
  /**
   * w11167: hold this thread, at most `maxMs`, until the next answer arrived or the thread was found lost, and hand it to its asker
   * before returning. For a process about to exit, whose event loop will not turn again. False: neither happened.
   */
  take(maxMs: number): boolean;
  /** Tests: stop the thread as a crash would. */
  stopForTests(): Promise<void>;
}

/** w11167: a rejection because the thread was lost, not because the check failed: the check may have run, in part or whole. */
export class LaneLost extends Error {
  /** It never began to serve: none of its asks ran. */
  unstarted = false;
}

/** Tests: stop every lane's thread; one that works in the fence ends its helper there, which runs from the test's own folder on Windows. */
export const stopLanesForTests = async (): Promise<void> => void (await Promise.all([...stops].map((s) => s())));
const stops = new Set<() => Promise<void>>();

/** A lane running `file` (a module that calls serveChecks). `name` and `tag` word its errors. */
export function checkLane<T extends Table>(file: URL, name: string, tag: string, startMs = START_MS, stuckMs = STUCK_MS): CheckLane<T> {
  let worker: { w: Worker; port: MessagePort; state: Int32Array; since: number; lost: (why: string) => void } | undefined;
  let nextId = 1;
  const pending = new Map<number, Waiting>();
  let stuckTold: Waiting | undefined;
  const stopForTests = async (): Promise<void> => {
    if (worker) await worker.w.terminate();
    await new Promise((r) => setImmediate(r));
  };
  stops.add(stopForTests);

  const answered = (m: Answer) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (!pending.size) worker?.w.unref();
    if (m.took) tellSlow(slowCheckLine(name, p.op, m.took));
    if ('error' in m) p.reject(Object.assign(new Error(m.error), m.code ? { code: m.code } : {}));
    else p.resolve(m.value);
  };

  const start = () => {
    // Its own channel, not the worker's: receiveMessageOnPort reads that one without the event loop (take).
    const { port1: port, port2 } = new MessageChannel();
    const state = new Int32Array(new SharedArrayBuffer(8));
    // SHARE_ENV: a copied process.env is case-sensitive on Windows, where PATH is spelled Path.
    const w = new Worker(file, { env: SHARE_ENV, workerData: { lane: { port: port2, state } }, transferList: [port2] });
    w.unref();
    let gone = false;
    const lost = (why: string) => {
      if (gone) return;
      // Answers it gave before it went.
      for (let m = receiveMessageOnPort(port); m; m = receiveMessageOnPort(port)) answered(m.message as Answer);
      gone = true;
      port.close();
      if (worker?.w === w) worker = undefined;
      const left = [...pending.values()];
      pending.clear();
      const e = new LaneLost(`${name} ${why} (${tag})`);
      e.unstarted = [0, GIVEN_UP].includes(Atomics.load(state, RUNS));
      for (const p of left) p.reject(e);
    };
    port.on('message', answered);
    port.unref();
    w.on('error', (e: Error) => lost(`failed: ${e?.message ?? e}`));
    w.on('exit', (code) => lost(`stopped (exit ${code})`));
    return (worker = { w, port, state, since: performance.now(), lost });
  };

  const post: CheckLane<T>['post'] = (op, args, resolve, reject) => {
    const id = nextId++;
    try {
      const fence = fenceNow?.(); // before the thread is asked for: it may throw
      const t = worker ?? start();
      const [oldest] = pending.values();
      if (oldest && oldest !== stuckTold && performance.now() - oldest.at >= stuckMs) {
        stuckTold = oldest;
        tellSlow(`file checks: ${oldest.op} has given no answer for ${Math.round((performance.now() - oldest.at) / 1000)} s on ${name}; ${pending.size - 1} more wait behind it`);
      }
      pending.set(id, { op, at: performance.now(), resolve: resolve as (v: unknown) => void, reject });
      t.port.postMessage({ id, op, args, ...(fence ? { fence } : {}) } satisfies Ask);
      t.w.ref();
    } catch (e) {
      pending.delete(id);
      reject(Object.assign(new LaneLost(`${name} took no ask: ${(e as Error).message} (${tag})`), { unstarted: !worker }));
    }
  };

  return {
    ask: (op, ...args) => new Promise((resolve, reject) => post(op, args, resolve, reject)),
    post,
    take(maxMs) {
      const until = performance.now() + maxMs;
      while (worker && pending.size) {
        const { w, port, state, since, lost } = worker;
        const n = Atomics.load(state, FINISHED);
        const runs = Atomics.load(state, RUNS);
        const m = receiveMessageOnPort(port);
        if (m) {
          answered(m.message as Answer);
          return true;
        }
        const now = performance.now();
        // A thread that died untold (out of memory, terminated): its port is closed, and postMessage then does not answer true
        // (Node's own answer, undocumented: writeLane.test.ts holds it).
        const ended = runs === ENDED || (runs === SERVING && (port.postMessage(null) as unknown) !== true);
        // One that begins to serve in this moment is not given up: it may have a step under way.
        if (ended || (runs === 0 && now - since >= startMs && Atomics.compareExchange(state, RUNS, 0, GIVEN_UP) === 0)) {
          void w.terminate(); // one still starting must not run later what its asker now does itself
          lost(ended ? 'stopped' : `did not start in ${startMs / 1000} s`);
          return true;
        }
        if (now >= until) return false;
        // Short: the thread's own end may go untold (terminated, out of memory).
        Atomics.wait(state, FINISHED, n, Math.min(until - now, 250));
      }
      return false;
    },
    stopForTests,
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

/** The thread's side: answers each ask from `checks`. `into` (fenceGuard.ts fenceThread) puts the thread in the worker fence an ask came with, or out of the last one's when it came with none (another project's, w11567); without it an ask with a fence is refused. */
export function serveChecks(checks: Table, into?: (fence: GitLaunch | GitRefusal | undefined) => void): void {
  const lane = (workerData as { lane?: { port: MessagePort; state: Int32Array } } | null)?.lane;
  if (!parentPort || !lane) return;
  const { port, state } = lane;
  const timing = timedCalls();
  const told = (at: number, v: number) => {
    Atomics.store(state, at, v);
    Atomics.notify(state, FINISHED);
  };
  if (Atomics.compareExchange(state, RUNS, 0, SERVING) !== 0) return; // given up: its asker does the work itself
  Atomics.notify(state, FINISHED);
  process.on('exit', () => told(RUNS, ENDED));
  port.on('message', (m: Ask | null) => {
    if (!m) return; // take() asks whether this thread is there
    timing.reset();
    const t0 = performance.now();
    let answer: Answer;
    try {
      if (m.fence && !into) throw Object.assign(new Error('this thread cannot work inside the worker fence (w11555)'), { code: 'EPERM' });
      into?.(m.fence);
      answer = { id: m.id, value: checks[m.op](...m.args) };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      answer = { id: m.id, error: (e as Error).message, ...(typeof code === 'string' ? { code } : {}) };
    }
    const ms = performance.now() - t0;
    port.postMessage(ms >= SLOW_ASK_MS ? { ...answer, took: timing.took(ms) } : answer);
    told(FINISHED, Atomics.load(state, FINISHED) + 1); // after the answer, which take() then finds
  });
}
