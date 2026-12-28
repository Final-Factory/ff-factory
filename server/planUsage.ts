import { Worker } from 'node:worker_threads';
import type { fetchPlanUsage } from './usage.ts';

type Answer = Awaited<ReturnType<typeof fetchPlanUsage>>;

/**
 * fetchPlanUsage on a thread of its own, for the daemon (w11127): the SDK starts the CLI in place, and on BEAST that one process
 * start held the daemon's event loop for 48.6 s and 12.7 s. A thread that ends without an answer is a failed request.
 */
export function planUsageOffLoop(env: Record<string, string | undefined>, opts: Parameters<typeof fetchPlanUsage>[1], file = new URL('./planUsageThread.ts', import.meta.url)): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const w = new Worker(file, { env: { ...process.env }, workerData: { env: { ...env }, opts } });
    w.once('message', (m: { value: Answer } | { error: string }) => {
      w.unref();
      if ('error' in m) reject(new Error(m.error));
      else resolve(m.value);
    });
    w.on('error', reject);
    w.once('exit', () => reject(new Error('the plan usage thread ended without an answer')));
  });
}
