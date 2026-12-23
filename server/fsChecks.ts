// The event loop's side of the file-check thread (server/fsChecksThread.ts, w10397). One thread per process, started on the
// first ask and kept; it holds the process open only while an ask is pending. Asks run one at a time, in the order they were
// made. A thread that fails or exits rejects what was pending, so a check never answers "fine" without having run; the next
// ask starts a new thread. Nothing here falls back to running the check on the event loop.
import { Worker } from 'node:worker_threads';
import type { CheckAnswer, CheckAsk, Checks } from './fsChecksThread.ts';

type Waiting = { resolve: (v: unknown) => void; reject: (e: Error) => void };

let worker: Worker | undefined;
let nextId = 1;
const pending = new Map<number, Waiting>();

function start(): Worker {
  const w = new Worker(new URL('./fsChecksThread.ts', import.meta.url));
  w.unref();
  w.on('message', (m: CheckAnswer) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (!pending.size) w.unref();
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
    for (const p of left) p.reject(new Error(`the file-check thread ${why} (w10397)`));
  };
  w.on('error', (e: Error) => lost(`failed: ${e?.message ?? e}`));
  w.on('exit', (code) => lost(`stopped (exit ${code})`));
  worker = w;
  return w;
}

/** Runs one of the thread's checks: its answer, or a rejection with the check's own error (message and code). */
export function offLoop<K extends keyof Checks>(op: K, ...args: Parameters<Checks[K]>): Promise<ReturnType<Checks[K]>> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    try {
      const w = worker ?? start();
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      w.postMessage({ id, op, args } satisfies CheckAsk);
      w.ref();
    } catch (e) {
      pending.delete(id);
      reject(new Error(`the file-check thread took no ask: ${(e as Error).message} (w10397)`));
    }
  });
}

/** Tests: stop the thread as a crash would. */
export async function stopFsChecksForTests(): Promise<void> {
  const w = worker;
  if (w) await w.terminate();
  await new Promise((r) => setImmediate(r));
}
