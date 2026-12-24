import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ChildProcess } from 'node:child_process';

/**
 * w9235: how many programs this process started, by name, for the daemon's own line in the usage history
 * (machine/daemonMeter.ts). Node's `child_process` channel tells of every spawn, execFile and fork on the main thread;
 * the two helper threads (server/hostProbe.ts, server/spawnThread.ts) count theirs as they are asked. spawnSync is not
 * seen by either.
 */
const counts = new Map<string, number>();

const nameOf = (cmd: string) => (cmd.split(/[\\/]/).pop() || cmd).toLowerCase().slice(0, 48);

export function countSpawn(cmd: string): void {
  const n = nameOf(cmd);
  counts.set(n, (counts.get(n) ?? 0) + 1);
}

/** The starts since the last call. */
export function takeSpawnCounts(): Map<string, number> {
  const out = new Map(counts);
  counts.clear();
  return out;
}

/** Count the main thread's starts too; answers how to stop. */
export function watchSpawns(): () => void {
  const on = (m: unknown) => {
    const child = (m as { process?: ChildProcess }).process;
    // The channel speaks before the child has its file name.
    if (child) queueMicrotask(() => { if (child.spawnfile) countSpawn(child.spawnfile); });
  };
  subscribe('child_process', on);
  return () => void unsubscribe('child_process', on);
}
