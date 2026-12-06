/**
 * Folder reads for the clean-up's walks of a person's home folder (w8616): staleUnityLibraries (cleanup.ts) and
 * unityVersionsInUse (ownLeftovers.ts), each up to three folders deep.
 *
 * On m3 on 2026-12-06 the first clean-up pass of every daemon process stalled for 30 minutes to hours, in its `regular`
 * or `own` step, until a deploy restart cut it off. A stack sample of the daemon (its 06:29Z pass, sampled at 08:27Z) showed one libuv
 * worker thread in opendir() -> open() in all 669 of 669 samples. The first home entry m3's readdir answers is Music,
 * and ~/Music/Music (the Apple Music library) is one of the macOS privacy-guarded media libraries (TCC; with ~/Movies/TV
 * and ~/Pictures/*.photoslibrary). An unsandboxed process's open() there waits on the privacy check instead of failing,
 * and the walk awaits each folder in turn. Later passes of the same process ran in 1 to 2 minutes.
 *
 * So: those libraries are never opened (no Unity project lives in one), and every other folder read has a deadline.
 * A read past it counts as unreadable, as a refused one always did, and its folder is passed over until that read
 * answers, so a stuck folder holds at most one of libuv's four threads, never one per pass.
 */
import fs from 'node:fs';
import path from 'node:path';

/** A healthy folder read answers in milliseconds; one still waiting after this is stuck (a privacy check, a dead mount). */
export const HOME_WALK_READ_MS = 30_000;

/** The macOS media libraries the privacy checks (TCC) guard, as folders under a home folder. */
const MAC_GUARDED = [path.join('Music', 'Music'), path.join('Music', 'iTunes'), path.join('Movies', 'TV')];
const MAC_GUARDED_PACKAGE = /\.(photoslibrary|musiclibrary|tvlibrary)$/i;

/** Whether a walk under `roots` passes over `dir` unopened: a privacy-guarded macOS media library. */
export function guardedMediaFolder(dir: string, roots: string[], platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'darwin') return false;
  if (MAC_GUARDED_PACKAGE.test(dir)) return true;
  return roots.some((r) => MAC_GUARDED.some((g) => path.resolve(r, g) === path.resolve(dir)));
}

/** Folders whose read is still out past its deadline, each with that read; passed over until it answers. */
const stuck = new Map<string, Promise<unknown>>();
let say: (line: string) => void = (l) => console.warn(l);

/** Where the walk's line about a stuck folder goes (the daemon's log). */
export function useHomeWalkLog(log: (line: string) => void) {
  say = log;
}

/** For tests: the folders passed over now. */
export function stuckHomeFolders(): string[] {
  return [...stuck.keys()];
}

/**
 * A folder's entries for a home walk: [] when it is a guarded media library, cannot be read, or does not answer within
 * `ms` (then it is said once and passed over until its read answers). `read` is for tests.
 */
export async function homeWalkEntries(
  dir: string,
  o: { roots: string[]; platform?: NodeJS.Platform; ms?: number; read?: (dir: string) => Promise<fs.Dirent[]> },
): Promise<fs.Dirent[]> {
  if (guardedMediaFolder(dir, o.roots, o.platform)) return [];
  if (stuck.has(dir)) return [];
  const read = (o.read ?? ((d: string) => fs.promises.readdir(d, { withFileTypes: true })))(dir).catch(() => [] as fs.Dirent[]);
  let timer: NodeJS.Timeout | undefined;
  const late = Symbol('late');
  const ms = o.ms ?? HOME_WALK_READ_MS;
  const got = await Promise.race([read, new Promise<typeof late>((res) => (timer = setTimeout(() => res(late), ms)))]);
  clearTimeout(timer);
  if (got !== late) return got;
  say(`clean-up: the home walk passed over ${dir}: reading it did not answer in ${Math.round(ms / 1000)} s (a privacy check or a dead mount); passed over until it does (w8616)`);
  stuck.set(dir, read);
  void read.finally(() => {
    if (stuck.get(dir) === read) stuck.delete(dir);
  });
  return [];
}
