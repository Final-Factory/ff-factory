// The event loop's side of the file-check thread (server/fsChecksThread.ts, w10397): one lane (checkLane.ts) per process.
import { checkLane } from './checkLane.ts';
import type { Checks } from './fsChecksThread.ts';

const lane = checkLane<Checks>(new URL('./fsChecksThread.ts', import.meta.url), 'the file-check thread', 'w10397');

/** Runs one of the thread's checks: its answer, or a rejection with the check's own error (message and code). */
export const offLoop = lane.ask;

/** Tests: stop the thread as a crash would. */
export const stopFsChecksForTests = lane.stopForTests;
