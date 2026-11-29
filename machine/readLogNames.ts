/**
 * The read log's names (w6599), in a module of no imports so the elevated step's admin-owned copy of the code (w7036,
 * scripts/worker/elevatedRun.ts's ELEVATED_CODE) can take scripts/worker/readLogTask.ts with it alone. machine/readLog.ts
 * re-exports them.
 */

/** The ETW session's name: one a machine (one daemon a machine). */
export const READ_LOG_SESSION = 'ffw-readlog';

/** The line protocol the elevated helper speaks after its hello, as winReadLog.cs's PROTOCOL; a helper of another one is not used. */
export const READ_LOG_PROTOCOL = 1;
/** The elevated helper's task (scripts/worker/readLogTask.ts registers it). */
export const READ_LOG_TASK = 'FFFactoryReadLog';
