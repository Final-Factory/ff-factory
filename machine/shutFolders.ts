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
 * somebody may have moved it with what it holds. Where the delete is refused every clone waits, and openShut asks to look in. The same
 * on every OS; Windows needs a call of its own to ask, and only that one is used there: its rmdir removes a junction too.
 */

/** Written this lately, a folder may be in use. A running or resumable worker's folders are not asked at all (`guard`). */
export const SHUT_MS = 3600_000;

/** What the Windows helper answers for a folder: removed, or not empty. Anything else may pass, and is asked again. */
const REMOVED = '0x00000000';
const NOT_EMPTY = '0xC0000101';

/** Windows: the helper's answer for each path, in order (winShutFolder.cs). */
export type ShutHelper = (paths: string[], mode?: 'read') => Promise<string[]>;

export interface ShutFoldersDeps {
  root: string;
  tempRoots: string[];
  /** Why the folder must never be touched (server/cleanup.ts neverDelete). */
  guard: (dir: string) => string | undefined;
  /** Windows: removes those of the folders that are empty, by a call that asks for no more than the right to delete. The file system's own answer for each, in order. */
  helper?: ShutHelper;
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

/** A folder of temporary files by its name, outside the workers' temp folders: another install's, a CI runner's, a test tool's. */
const TEMP_NAME = /^(?:_?te?mp|\.pytest_cache|pytest-of-.+)$/i;
/** No folder is begun past this in one call: the next pass goes on. One begun is finished. */
export const OPEN_MS = 60_000;
/** The files git keeps its lenders in (server/borrowers.ts `lenders`); of a locked folder's files only these are ever read. */
const GIT_FILES = new Set(['commondir', 'config', 'gitdir', 'alternates']);
const WHY: Record<string, string> = {
  'not-owner': 'it belongs to another account',
  'locked-on-purpose': 'its rights deny somebody something, so it may be locked on purpose',
  linked: 'it is a file with a second name elsewhere',
  'has-it': 'this account has the right to read it, and is refused all the same',
};
const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
const refused = (e: unknown) => /^(?:EACCES|EPERM)$/.test(code(e) ?? '');
const readable = (p: string) =>
  fs.promises.open(p, 'r').then(
    (f) => f.close().then(() => true),
    (e) => !refused(e),
  );

/** As the Windows helper's `read`, where rights are mode bits: the owner's own read bit, and for a folder the one to pass through it. */
async function letRead(p: string): Promise<string> {
  try {
    const st = await fs.promises.lstat(p);
    if (st.uid !== process.getuid!()) return 'not-owner';
    if (!st.isDirectory() && !(st.isFile() && st.nlink === 1)) return 'linked';
    const bits = st.isDirectory() ? 0o500 : 0o400;
    if ((st.mode & bits) === bits) return 'has-it'; // refused by something else, such as macOS's privacy settings
    await fs.promises.chmod(p, (st.mode & 0o7777) | bits);
    return 'granted';
  } catch (e) {
    return reason(e);
  }
}

/**
 * w11194, lothsahn 2026-12-25: "Yes, let it add read access to those folders, only inside the worker install folder." Gives this
 * account the right to read those of `dirs`, folders it could not list and that are not empty, and what is locked in them: every
 * folder, and of the files only those that say whose objects a clone borrows. Only temp folders whose real path is inside `root`,
 * that this account owns, and that nothing guards; read access alone, for this account alone; links are never followed. Answers
 * the folders of `dirs` that can be listed now. They are not known to be harmless: the next look for clones goes into them. Never throws.
 */
export async function openShut(dirs: readonly string[], d: ShutFoldersDeps): Promise<string[]> {
  const now = d.now ?? Date.now;
  const asked = d.asked ?? new Map<string, string>();
  const until = now() + OPEN_MS;
  const opened: string[] = [];
  const stays = (p: string, why: string) => {
    if (asked.get(`read ${p}`) !== why) d.log(`${p}, which cannot be read, stays so: ${why}`);
    asked.set(`read ${p}`, why);
  };
  for (const top of dirs) {
    if (now() > until) break;
    try {
      const st = await fs.promises.lstat(top);
      if (!st.isDirectory() || now() - st.mtimeMs < SHUT_MS) continue;
      const temp = d.tempRoots.some((t) => inside(top, t) && !inside(t, top)) || path.relative(d.root, top).split(path.sep).some((n) => TEMP_NAME.test(n));
      if (!inside(top, d.root) || !temp) {
        stays(top, 'it is no temp folder inside the install folder');
        continue;
      }
      if (!(await startCheck('sweep', 'trulyWithin', path.dirname(top), d.root))) {
        stays(top, 'it is not truly inside the install folder');
        continue;
      }
      // Links in the way to it are resolved here; from it down none is followed.
      const at = path.join(await fs.promises.realpath(path.dirname(top)), path.basename(top));
      let given = 0;
      /** Those of `paths` that this account was just given the right to read. */
      const give = async (paths: string[]): Promise<string[]> => {
        const ask = paths.filter((p) => {
          const why = d.guard(path.join(top, path.relative(at, p)));
          if (why) stays(p, why);
          return !why;
        });
        if (!ask.length) return [];
        const said = process.platform === 'win32' ? ((await d.helper?.(ask, 'read')) ?? []) : await Promise.all(ask.map(letRead));
        if (said.length !== ask.length) throw new Error(`its helper answered for ${said.length} of ${ask.length}`);
        return ask.filter((p, i) => {
          if (said[i] === 'granted') given++;
          else stays(p, WHY[said[i]!] ?? `the right to read it could not be added (${said[i]})`);
          return said[i] === 'granted';
        });
      };
      let level: { p: string; git: boolean }[] = [{ p: at, git: false }];
      while (level.length) {
        const next: typeof level = [];
        const shut: typeof level = [];
        const files: string[] = [];
        const list = async (x: (typeof level)[number], again: boolean): Promise<void> => {
          let names: fs.Dirent[];
          try {
            names = await fs.promises.readdir(x.p, { withFileTypes: true });
          } catch (e) {
            if (code(e) === 'ENOENT') return;
            if (!refused(e)) stays(x.p, `it could not be listed (${code(e)})`);
            else if (again) stays(x.p, 'the right to read it was added, and it is refused all the same');
            else shut.push(x);
            return;
          }
          if (x.p === at) opened.push(top);
          const git = x.git || path.basename(x.p) === '.git' || ['HEAD', 'objects', 'refs'].every((n) => names.some((y) => y.name === n));
          for (const n of names) {
            const p = path.join(x.p, n.name);
            // Of git's own folders, those with nothing but commits and branch names in them tell nothing of a lender.
            if (n.isDirectory()) {
              if (!git || (n.name !== 'refs' && (path.basename(x.p) !== 'objects' || n.name === 'info'))) next.push({ p, git });
            } else if (n.isFile() && (n.name === '.git' || (git && GIT_FILES.has(n.name))) && !(await readable(p))) files.push(p);
          }
        };
        for (const x of level) await list(x, false);
        const can = new Set(await give(shut.map((x) => x.p)));
        for (const x of [...shut]) if (can.has(x.p)) await list(x, true);
        await give(files);
        level = next;
      }
      if (given) d.log(`gave this account the right to read ${top}${given > 1 ? ` and ${given - 1} more in it` : ''}, so that clones in it can be looked for`);
    } catch (e) {
      if (code(e) !== 'ENOENT') stays(top, `the right to read it could not be added (${reason(e)})`);
    }
  }
  return opened;
}

/** Removes the empty ones of `dirs`, answers those, and makes the others readable where that is allowed: they count as looked at only after another look. */
export async function settleShut(dirs: readonly string[], d: ShutFoldersDeps, borrowers: { lookAgain(): void }): Promise<string[]> {
  const gone = await clearShut(dirs, d);
  if ((await openShut(dirs.filter((x) => !gone.includes(x)), d)).length) borrowers.lookAgain();
  return gone;
}

/** The Windows helper (winShutFolder.cs), built at its first use; undefined on other systems, where rmdir needs no right on the folder itself. */
export function shutHelper(appDir: string, log: (line: string) => void): ShutHelper | undefined {
  if (process.platform !== 'win32') return undefined;
  return async (dirs, mode) => {
    const exe = await csHelperAsync(appDir, path.join(import.meta.dirname, 'winShutFolder.cs'), 'ffshutfolder', 'clean-up: the helper for folders that cannot be listed', log);
    if (!exe) throw new Error('its helper could not be built');
    return await new Promise<string[]>((resolve, reject) => {
      const c = execFile(exe, mode ? [mode] : [], { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out.split(/\r?\n/).filter(Boolean))));
      c.stdin!.on('error', () => {}); // it ended early: execFile says so
      c.stdin!.end(dirs.map((p) => `${path.resolve(p)}\n`).join(''), 'utf8');
    });
  };
}
