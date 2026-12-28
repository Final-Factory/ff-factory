// w11651: the running portal's side of mediaLock.ts: one deleter at a time for a portal's large files. The lock's file is
// written on a thread, so a slow disk never holds the event loop.
import type { CleanTurn } from './mediaLock.ts';
import { startCheck } from './startChecks.ts';

export const turnOf = (turn: CleanTurn, o: { onlyLocked?: boolean } = {}): CleanTurn =>
  o.onlyLocked && 'lock' in turn && !turn.lock ? { held: 'perhaps another clean-up (the full disk has no room for a lock)' } : turn;

/**
 * Runs `clean` with the deletion lock of `dataDir`; without running it, who holds that when another does. On a full disk it runs
 * without a lock (mediaLock.ts, takeToClean), except with `onlyLocked`.
 */
export async function whileCleaning<T>(dataDir: string, who: string, clean: () => Promise<T>, o: { onlyLocked?: boolean } = {}): Promise<{ done: T } | { held: string }> {
  const turn = turnOf(await startCheck('notes', 'takeToClean', dataDir, who), o);
  if ('held' in turn) return turn;
  try {
    return { done: await clean() };
  } finally {
    await startCheck('notes', 'giveBack', dataDir, turn.lock).catch((e) => console.warn(`${who}: its lock stays until this process ends: ${(e as Error).message}`));
  }
}
