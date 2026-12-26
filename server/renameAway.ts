import fs from 'node:fs';
import path from 'node:path';
import { safeRename } from './fencedFiles.ts';
import { isLink, presentAt, removeLink } from './fsLink.ts';
import { removeTree as removeTreeByProgram } from './proc.ts';
import { workersReach } from './safeGit.ts';

/**
 * Remove-by-rename (w5268). Clean-up renames a folder to `<name>.ffclean-<ms>` before it deletes it, so an entry with a file
 * open inside (Windows) is skipped whole instead of half deleted. When the delete then failed, the next pass renamed the
 * renamed folder again, one suffix more each time, until the name passed the file system's limit (biscuit, 2026-11-23:
 * `ffa-bd1baf7b.ffclean-1791750838504.ffclean-1791777592746.ffclean-…`, ENAMETOOLONG) and nothing could move or remove it.
 * A name now carries one suffix at most, and a name that already carries one, or a rename refused as too long, is removed
 * where it is. The caller's guard decides WHAT may go; this only decides how.
 */

/** Every trailing `.ffclean-<digits>` suffix, however many were stacked. */
const SUFFIXES = /(?:\.ffclean-\d+)+$/;

/** `p` with every trailing `.ffclean-<n>` stripped from its last segment. */
export function withoutCleanSuffix(p: string): string {
  return path.join(path.dirname(p), path.basename(p).replace(SUFFIXES, ''));
}

/** Whether the last segment of `p` already carries a `.ffclean-<n>` suffix (an earlier removal that failed). */
export function hasCleanSuffix(p: string): boolean {
  return SUFFIXES.test(path.basename(p));
}

/** In a clone's git folder from right before that rename until its delete (machine/closedCloneRescue.ts): one that keeps it gets its own name back. */
export const SAVED_MARK = 'ff-renamed-for-delete';

/** At the top of a closed worker's temp folder while machine/closedTempPack.ts has it renamed and not yet looked at for the last time: its archive may lack something. */
export const PACK_MARK = 'ff-pack-not-checked-yet';

/** Whether `p` carries a clean-up suffix and that mark: no rule takes it, or a part of it, until it is back under its own name. */
export const packUnchecked = (p: string) => hasCleanSuffix(p) && presentAt(path.join(p, PACK_MARK));

/**
 * The git folder that holds the marks, the index and the HEAD of the checkout at `dir`: `<dir>/.git`, or for a linked worktree its
 * own `<repository>/.git/worktrees/<id>`, which its `.git` file names (w11194). Any other `.git` file is not followed.
 */
export function gitDirOf(dir: string): string {
  const g = namedGitDir(dir);
  return path.basename(path.dirname(g)) === 'worktrees' && path.basename(path.dirname(path.dirname(g))) === '.git' ? g : path.join(dir, '.git');
}

/** The git folder of the checkout at `dir` as git finds it: `<dir>/.git`, or whatever folder its `.git` file names (a worktree's record, a submodule's or a separate git folder). */
export function namedGitDir(dir: string): string {
  const dot = path.join(dir, '.git');
  try {
    if (!fs.lstatSync(dot).isFile()) return dot;
    const to = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1];
    return to ? path.resolve(dir, to) : dot;
  } catch {
    return dot;
  }
}

/** Whether `p` was renamed for its delete and will not come back. */
export function goesAway(p: string): boolean {
  return hasCleanSuffix(p) && !fs.existsSync(path.join(gitDirOf(p), SAVED_MARK)) && !packUnchecked(p);
}

/** The name `p` is renamed to before its delete: one `.ffclean-<now>` suffix, never more. */
export function doomedName(p: string, now = Date.now()): string {
  return `${withoutCleanSuffix(p)}.ffclean-${now}`;
}

/**
 * Rename `p` out of the way for its delete and answer the path to delete. A name that already carries a suffix is not
 * renamed again (answers `p`), and neither is one whose rename the file system refuses as too long (ENAMETOOLONG). Any
 * other rename error is thrown: the entry is in use and stays whole.
 */
export async function renameAway(p: string, now = Date.now(), unlock?: Unlock): Promise<string> {
  if (hasCleanSuffix(p)) return p;
  const doomed = doomedName(p, now);
  try {
    await safeRename(p, doomed);
    return doomed;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENAMETOOLONG') return p;
    if (!unlock || (code !== 'EPERM' && code !== 'EACCES') || !(await unlock(p, true).catch(() => 0))) throw e;
    await safeRename(p, doomed);
    return doomed;
  }
}

/** w11194: gives this account full rights on the locked folders of a tree that is being deleted, or with `top` on that folder alone; answers how many. */
export type Unlock = (dir: string, top?: boolean) => Promise<number>;

/**
 * w9768: give the owner read, write and search on every folder in `root` (links not followed), so a tree holding a read-only
 * folder can be deleted. m5's clean-up failed EACCES on 47 `tmp/*.ffclean-*` folders every pass for days: each held a
 * test's read-only folder (`.ff-move-rescue/stuck/inner`), whose entries no unlink may remove until it is writable again.
 * Answers how many folders it changed. POSIX only: a Windows read-only attribute is cleared by fs.rm itself.
 */
export async function makeTreeWritable(root: string): Promise<number> {
  let changed = 0;
  const stack = [root];
  while (stack.length) {
    const d = stack.pop()!;
    const st = await fs.promises.lstat(d).catch(() => undefined);
    if (!st?.isDirectory()) continue;
    if ((st.mode & 0o700) !== 0o700) {
      if (await fs.promises.chmod(d, (st.mode & 0o7777) | 0o700).then(() => true, () => false)) changed++;
    }
    for (const e of await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [] as fs.Dirent[])) {
      if (e.isDirectory()) stack.push(path.join(d, e.name));
    }
  }
  return changed;
}

/**
 * w10361: remove any symbolic links or Windows junctions inside `root` without following them. On Windows ReFS Dev Drives
 * (Node 24), a dangling `\??\Global\...` junction returns ENOENT to lstat while readdir still lists it (fsLink.ts, w7023),
 * so fs.rm skips it and fails on the parent with EPERM/ENOTEMPTY. Walking with Dirents and removing links via removeLink
 * (rmdir for junctions) clears them without ever touching a live target.
 */
export async function removeLinksInTree(root: string): Promise<number> {
  if (isLink(root)) {
    try {
      removeLink(root);
      return 1;
    } catch {
      return 0;
    }
  }
  let removed = 0;
  const stack = [root];
  while (stack.length) {
    const d = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const child = path.join(d, e.name);
      if (e.isSymbolicLink() || (!e.isFile() && isLink(child))) {
        try {
          removeLink(child);
          removed++;
        } catch {
          // leave for the caller's retry or error
        }
        continue;
      }
      if (e.isDirectory()) stack.push(child);
    }
  }
  return removed;
}

/**
 * How often, and after what wait, a removal is tried again: a scanner or a process just ended may hold a file for a moment.
 * EBUSY (somebody has it open or stands in it) passes by itself and gets 3 s; a refusal for rights rarely does.
 */
const RM_WAITS_MS = [100, 200];
const RM_BUSY_WAITS_MS = [100, 200, 400, 800, 1500];

/**
 * fs.rm of a whole tree, tried again as a whole. Its own `maxRetries` tries again at every folder on the way up, so one refused
 * file took 4.5 s three folders down and over 2 minutes six down (w11194, measured).
 */
async function rmTree(p: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await fs.promises.rm(p, { recursive: true, force: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      const waits = code === 'EBUSY' ? RM_BUSY_WAITS_MS : RM_WAITS_MS;
      if (i >= waits.length || !/^(?:EBUSY|EMFILE|ENFILE|ENOTEMPTY|EPERM)$/.test(code)) throw e;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/**
 * fs.rm of a whole tree; one refused for permissions (EACCES, EPERM) off Windows gets its folders made writable
 * (makeTreeWritable) and is tried once more (w9768). On Windows, EPERM/EACCES/ENOTEMPTY clears any dangling/Global
 * junctions inside via removeLinksInTree (never following them) and retries once (w10361), and `unlock` gives this account
 * the rights it is refused in it (w11194, machine/shutFolders.ts unlockDoomed), what makeTreeWritable is elsewhere. Any other
 * error, or the second refusal, is thrown. A tree a fenced run can write goes inside the fence (w11555): fs.rm walks it over many
 * turns, and a folder changed for a link in between led it out of the tree (measured on Linux).
 */
export async function removeTree(p: string, platform: NodeJS.Platform = process.platform, unlock?: Unlock): Promise<void> {
  if (workersReach(p)) {
    const r = await removeTreeByProgram(p);
    if (r.code) throw Object.assign(new Error((r.stderr || r.stdout).trim().split('\n').pop() || `exit ${r.code}`), { code: 'EPERM' });
    return;
  }
  try {
    await rmTree(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (platform === 'win32') {
      if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw e;
      const links = await removeLinksInTree(p);
      const given = code === 'ENOTEMPTY' ? 0 : ((await unlock?.(p).catch(() => 0)) ?? 0);
      if (!links && !given) throw e;
      // A link in a folder that could not be opened before.
      if (given) await removeLinksInTree(p);
      await rmTree(p);
      return;
    }
    if (code !== 'EACCES' && code !== 'EPERM') throw e;
    if (!(await makeTreeWritable(p))) throw e;
    await rmTree(p);
  }
}
