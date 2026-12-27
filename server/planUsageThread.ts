// The thread of planUsageOffLoop (server/planUsage.ts): one plan usage request, asked and answered whole here. The thread ends by
// itself once the CLI it started has exited, so nothing it started is left behind.
import { parentPort, workerData } from 'node:worker_threads';
import { fetchPlanUsage } from './usage.ts';

const { env, opts } = workerData as { env: Record<string, string | undefined>; opts: Parameters<typeof fetchPlanUsage>[1] };
try {
  parentPort!.postMessage({ value: JSON.parse(JSON.stringify(await fetchPlanUsage(env, opts))) });
} catch (e) {
  parentPort!.postMessage({ error: (e as Error).message });
}
