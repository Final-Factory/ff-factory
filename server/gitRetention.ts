/**
 * How long an unfinished git download is kept (w11739, docs/retention.md). lothsahn: "Keep them for 7d at a minimum from when they were
 * made. Bake the retention policy into the harness". The files are git's `tmp_pack_*`, `tmp_idx_*` and `tmp_rev_*`. Two things delete them
 * by themselves, and both read the days here:
 * - the daemon's look through the light folders' clones (machine/gitLeftFiles.ts);
 * - git's own prune, which a gc started by one of our git commands runs (run(), server/proc.ts). It takes files by their last change, after
 *   two weeks unless a git config says fewer; one below the minimum is raised for that command (pruneFloor).
 * A computer may keep them longer (FF_ABANDONED_GIT_DAYS in daemon.json "env"), never shorter: change MIN_GIT_DAYS here for that.
 */
import type fs from 'node:fs';

export const MIN_GIT_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

/** The days in force: the setting when it is a number above the minimum, else the minimum. */
export function gitDays(v: string | undefined = process.env.FF_ABANDONED_GIT_DAYS): number {
  const n = v?.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.max(MIN_GIT_DAYS, n) : MIN_GIT_DAYS;
}

/** Before git existed: no file of its own was made then. A file system that keeps no creation time reads as 1970. */
const NO_GIT_YET = Date.UTC(2005, 3, 7);
/** git changes an unfinished file's mode right after its last write; more than this between the two is something else's doing. */
const SAME_WRITE_MS = 60_000;

/**
 * When a file was made, or undefined when that cannot be told: the creation time of NTFS, ReFS, APFS and, through statx, ext4, xfs and btrfs.
 * - None kept: Node gives 1970 (not known), or the last change of its record (ctime). The file is at least as old as that, so it counts.
 * - The dates were set after the last write (a copy or a restore that keeps them, `touch`): robocopy sets the creation time as well, and macOS
 *   moves it back with an earlier mtime. ctime, which no such tool sets, is later than the last write then, and counts instead.
 */
export function madeAt(s: Pick<fs.Stats, 'birthtimeMs' | 'mtimeMs' | 'ctimeMs'>): number | undefined {
  const { birthtimeMs: made, mtimeMs, ctimeMs } = s;
  if (![made, mtimeMs, ctimeMs].every(Number.isFinite) || made < NO_GIT_YET) return undefined;
  return ctimeMs - mtimeMs > SAME_WRITE_MS ? Math.max(made, ctimeMs) : made;
}

/** Why a file made then stays, whatever else holds of it; undefined: it is old enough. */
export function tooNew(made: number | undefined, now: number, days = gitDays()): string | undefined {
  if (made === undefined) return 'kept: when it was made is not known';
  const min = Math.max(MIN_GIT_DAYS, days);
  return now - made >= min * DAY_MS ? undefined : `kept: made less than ${min} days ago`;
}

/** The git commands that may start a gc, which prunes. */
const STARTS_GC = new Set(['fetch', 'pull', 'merge', 'commit', 'rebase', 'am', 'gc', 'maintenance']);
export const mayPrune = (sub: string | undefined, args: string[]): boolean => STARTS_GC.has(sub ?? '') && (sub === 'gc' || sub === 'maintenance' || !args.includes('gc.auto=0'));

export const PRUNE_ASK = ['config', '--type=expiry-date', '--get', 'gc.pruneExpire'];

/**
 * What to give git before its command, from its answer to PRUNE_ASK: seconds since 1970, before which it prunes (`never` is 0, `now` the
 * largest number). Nothing when no value is set (two weeks) or it keeps files long enough. An answer that cannot be read: no gc by itself.
 */
export function pruneFloor(r: { code: number; stdout: string }, now: number): string[] {
  if (r.code === 1 && !r.stdout.trim()) return [];
  const before = r.code === 0 && /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : undefined;
  if (before === undefined) return ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
  return before * 1000 <= now - MIN_GIT_DAYS * DAY_MS + 60_000 ? [] : ['-c', `gc.pruneExpire=${MIN_GIT_DAYS}.days.ago`];
}
