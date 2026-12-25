import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { inside } from '../server/borrowers.ts';
import { startCheck } from '../server/startChecks.ts';
import { csHelperAsync } from './csHelper.ts';
import { reason } from './pausedClones.ts';

/**
 * w11194: a folder that cannot be listed may hold a clone that borrows another's git objects, so while there is one every folder
 * with a repository stays (server/borrowers.ts). On LothDesktop and BEAST (2026-12-24) these were temp folders left by Python tests,
 * open to SYSTEM and the administrators only, not to their owner. Nothing can be read of what is in one, but the file system
 * itself removes only an empty folder: once it says it did, no clone was in it. That the folder is no longer there proves nothing:
 * somebody may have moved it with what it holds. Where the delete is refused every clone waits. No permission is changed. The same
 * on every OS; Windows needs a call of its own to ask, and only that one is used there: its rmdir removes a junction too.
 */

/** Written this lately, a folder may be in use. A running or resumable worker's folders are not asked at all (`guard`). */
export const SHUT_MS = 3600_000;

/** What the Windows helper answers for a folder: removed, or not empty. Anything else may pass, and is asked again. */
const REMOVED = '0x00000000';
const NOT_EMPTY = '0xC0000101';

export interface ShutFoldersDeps {
  root: string;
  tempRoots: string[];
  /** Why the folder must never be touched (server/cleanup.ts neverDelete). */
  guard: (dir: string) => string | undefined;
  /** Windows: removes those of the folders that are empty, by a call that asks for no more than the right to delete. The file system's own answer for each, in order. */
  helper?: (dirs: string[]) => Promise<string[]>;
  log: (line: string) => void;
  /** What was found of each folder before: one that was not empty is asked again only once it changed, and each reason is logged once. */
  asked?: Map<string, string>;
  now?: () => number;
}

/** Removes the empty ones of `dirs`, folders that could not be listed, and answers those. Never throws. */
export async function clearShut(dirs: readonly string[], d: ShutFoldersDeps): Promise<string[]> {
  const now = d.now ?? Date.now;
  const asked = d.asked ?? new Map<string, string>();
  const gone: string[] = [];
  const ask: { dir: string; real: string; mtime: number }[] = [];
  const full = (mtime: number) => `not empty ${mtime}`;
  const stays = (dir: string, why: string, kept = why) => {
    if (asked.get(dir) !== kept) d.log(`the folder ${dir}, which cannot be listed, stays: ${why}`);
    asked.set(dir, kept);
  };
  const notEmpty = (dir: string, mtime: number) => stays(dir, 'it is not empty', full(mtime));
  for (const dir of dirs) {
    try {
      const st = await fs.promises.lstat(dir);
      if (asked.get(dir) === full(st.mtimeMs) || !st.isDirectory() || now() - st.mtimeMs < SHUT_MS) continue;
      if (!inside(dir, d.root) || !d.tempRoots.some((t) => inside(dir, t) && !inside(t, dir))) {
        stays(dir, 'it is not in a temp folder of the workers');
        continue;
      }
      // Its own real path may be refused; its parent's is not, and it is no link itself.
      if (d.guard(dir) || !(await startCheck('sweep', 'trulyWithin', path.dirname(dir), d.root))) continue;
      if (process.platform === 'win32') {
        // The helper refuses a path with a link in it, and the install folder may be reached by one.
        if (d.helper) ask.push({ dir, real: path.join(await fs.promises.realpath(path.dirname(dir)), path.basename(dir)), mtime: st.mtimeMs });
        continue;
      }
      try {
        await fs.promises.rmdir(dir); // never what is in it, and never a link
        gone.push(dir);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') notEmpty(dir, st.mtimeMs);
        else stays(dir, `it could not be removed (${code})`);
      }
    } catch (e) {
      // Gone by another's hand, maybe to another place with what it held: the next look tells.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') d.log(`the folder ${dir}, which cannot be listed, could not be judged: ${reason(e)}`);
    }
  }
  if (ask.length) {
    try {
      const said = await d.helper!(ask.map((x) => x.real));
      if (said.length !== ask.length) throw new Error(`its helper answered for ${said.length} of ${ask.length}`);
      for (const [i, { dir, mtime }] of ask.entries())
        if (said[i] === REMOVED) gone.push(dir);
        else if (said[i] === NOT_EMPTY) notEmpty(dir, mtime);
        else stays(dir, `it could not be removed (${said[i]})`);
    } catch (e) {
      d.log(`${ask.length} folders that cannot be listed could not be asked whether they are empty: ${reason(e)}`);
    }
  }
  for (const dir of gone) asked.delete(dir);
  if (gone.length) d.log(`removed ${gone.length} empty folder${gone.length === 1 ? '' : 's'} that could not be listed: ${gone.slice(0, 5).join(', ')}${gone.length > 5 ? `, ${gone.length - 5} more` : ''}`);
  return gone;
}

/** The Windows helper (winShutFolder.cs), built at its first use; undefined on other systems, where rmdir needs no right on the folder itself. */
export function shutHelper(appDir: string, log: (line: string) => void): ShutFoldersDeps['helper'] {
  if (process.platform !== 'win32') return undefined;
  return async (dirs) => {
    const exe = await csHelperAsync(appDir, path.join(import.meta.dirname, 'winShutFolder.cs'), 'ffshutfolder', 'clean-up: the helper for folders that cannot be listed', log);
    if (!exe) throw new Error('its helper could not be built');
    return await new Promise<string[]>((resolve, reject) => {
      const c = execFile(exe, [], { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out.split(/\r?\n/).filter(Boolean))));
      c.stdin!.on('error', () => {}); // it ended early: execFile says so
      c.stdin!.end(dirs.map((p) => `${path.resolve(p)}\n`).join(''), 'utf8');
    });
  };
}
