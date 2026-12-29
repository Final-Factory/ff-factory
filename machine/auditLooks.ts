// What the two Windows audits read of the disk each minute (sandboxRootLock.ts, ffuSlotsLock.ts), as whole steps for a check
// thread (server/startChecks.ts; w11816): on BEAST one `stat` of the sandboxes root held a daemon's event loop for 5.2 s. The
// audits keep every count and decision; here is only the reading.
import fs from 'node:fs';
import { writeFresh } from '../server/fsLink.ts';

/** A folder's names and modified time; 'gone' when it is not there, 'failed' when it could not be read. */
export type FolderRead = { names: string[]; mtimeMs: number } | 'gone' | 'failed';

export function auditFolders(dirs: string[]): FolderRead[] {
  return dirs.map((dir) => {
    try {
      // The time first: a change between the two reads shows at the next look instead of being lost.
      const { mtimeMs } = fs.statSync(dir);
      return { names: fs.readdirSync(dir), mtimeMs };
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'failed';
    }
  });
}

/** The names alone (the ffu slots' folder, whose time the daemon's own lock changes all day). */
export function auditNames(dir: string): string[] | 'gone' | 'failed' {
  try {
    return fs.readdirSync(dir);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'failed';
  }
}

/** At most this many bytes of the own-runs log are read at a look: a worker can write it. */
const OWN_RUNS_READ = 256 * 1024;

export interface OwnRunsRead {
  /** Where the next look reads from. */
  logAt?: number;
  own: number;
  away: number;
  failed: boolean;
}

/**
 * Counts the lines added to the own-runs log since `logAt` (undefined at the first look, which counts those from `since` on);
 * makes the file, new, when it is not there. Never writes one that is.
 */
export function readOwnRuns(file: string, logAt: number | undefined, since: number): OwnRunsRead {
  const out: OwnRunsRead = { logAt, own: 0, away: 0, failed: false };
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) {
      writeFresh(file, '');
      out.logAt = 0;
      return out;
    }
    if (!st.isFile()) throw new Error('not a file');
    const back = logAt === undefined ? since : -Infinity;
    const from = Math.max(logAt === undefined || logAt > st.size ? 0 : logAt, st.size - OWN_RUNS_READ);
    out.logAt = st.size;
    if (st.size === from) return out;
    const buf = Buffer.alloc(st.size - from);
    const fd = fs.openSync(file, 'r');
    try {
      const n = fs.readSync(fd, buf, 0, buf.length, from);
      for (const l of buf.toString('latin1', 0, n).split('\n')) {
        const m = /^(\S+) \w+ \S+ (away|direct)$/.exec(l);
        if (!m || !(Date.parse(m[1]!) >= back)) continue;
        if (m[2] === 'away') out.away++;
        else out.own++;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    out.failed = true;
  }
  return out;
}
