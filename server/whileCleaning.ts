// w11651: the running portal's side of mediaLock.ts: one deleter at a time for a portal's large files. The lock's file is
// written on a thread, so a slow disk never holds the event loop.
import { startCheck } from './startChecks.ts';

/** Runs `clean` with the deletion lock of `dataDir`; without running it, who holds that when another does. */
export async function whileCleaning<T>(dataDir: string, who: string, clean: () => Promise<T>): Promise<{ done: T } | { held: string }> {
  const turn = await startCheck('notes', 'takeToClean', dataDir, who);
  if ('held' in turn) return turn;
  try {
    return { done: await clean() };
  } finally {
    await startCheck('notes', 'giveBack', dataDir, turn.lock).catch((e) => console.warn(`${who}: its lock stays until this process ends: ${(e as Error).message}`));
  }
}
