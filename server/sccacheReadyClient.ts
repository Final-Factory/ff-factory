// The event loop's side of the sccache check's thread (server/sccacheReadyThread.ts, w9764). One thread per process,
// started on the first ask and kept (its memo saves hashing the copy again each minute); it holds the process open only
// while an ask is pending. A thread that fails or exits answers what was pending with ok false (the cache is then off until
// the next ask, which starts a new thread); the check never runs on the event loop.
import { Worker } from 'node:worker_threads';
import type { SccacheReadyAsk } from './sccacheReadyThread.ts';

export interface SccacheReady {
  ok: boolean;
  why: string;
}

let worker: Worker | undefined;
let nextId = 1;
const pending = new Map<number, (r: SccacheReady) => void>();

function start(): Worker {
  const w = new Worker(new URL('./sccacheReadyThread.ts', import.meta.url));
  w.unref();
  w.on('message', (m: { id: number; ok: SccacheReady }) => {
    const done = pending.get(m.id);
    if (!done) return;
    pending.delete(m.id);
    if (!pending.size) w.unref();
    done(m.ok);
  });
  let gone = false;
  const lost = (why: string) => {
    if (gone) return;
    gone = true;
    if (worker === w) worker = undefined;
    for (const done of pending.values()) done({ ok: false, why: `the sccache check's thread ${why} (w9764)` });
    pending.clear();
  };
  w.on('error', (e: Error) => lost(`failed: ${e?.message ?? e}`));
  w.on('exit', (code) => lost(`stopped (exit ${code})`));
  worker = w;
  return w;
}

/**
 * pinnedSccacheReady(root, platform, arch), answered from its own thread so the caller's event loop is never held by the
 * drive (w9764). Never rejects: a thread that cannot start or dies answers ok false with why.
 */
export function pinnedSccacheReadyOffLoop(root: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): Promise<SccacheReady> {
  return new Promise<SccacheReady>((resolve) => {
    let w: Worker;
    try {
      w = worker ?? start();
    } catch (e) {
      resolve({ ok: false, why: `the sccache check's thread could not start: ${(e as Error).message} (w9764)` });
      return;
    }
    const id = nextId++;
    pending.set(id, resolve);
    try {
      w.postMessage({ id, root, platform, arch } satisfies SccacheReadyAsk);
    } catch (e) {
      pending.delete(id);
      resolve({ ok: false, why: `the sccache check's thread took no ask: ${(e as Error).message} (w9764)` });
      return;
    }
    w.ref();
  });
}

/** Tests: stop the thread as a crash would. */
export async function stopSccacheThreadForTests(): Promise<void> {
  const w = worker;
  if (w) await w.terminate();
  await new Promise((r) => setImmediate(r));
}
