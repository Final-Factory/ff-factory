import fs from 'node:fs';
import path from 'node:path';
import { closedWorkWhy, isRepoAt, reposUnder } from '../server/cleanup.ts';
import { ignoredWhy } from './closedCloneRescue.ts';
import { looseFiles, rebuiltName, scanRepos } from './lightFolders.ts';

/** Whether nothing is at `p`; a path that cannot be looked at throws, so that it counts as a doubt. */
export const absent = (p: string) =>
  fs.promises.lstat(p).then(
    () => false,
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return true;
      throw e;
    },
  );

/**
 * w11679: what a closed worker's temp folder holds that no question about commits finds: files in no repository, and files that git
 * ignores. A worker that never said DONE was never told in time that its folder goes, so such files keep the folder until
 * machine/closedTempPack.ts saves it whole. Asked by the plan (server/installLeftovers.ts), by the daemon's last question before a
 * delete, and for a worker that the portal removes.
 */

const MAX = 1000;

/**
 * The moment before a look at a folder: what is dated later changed since. It waits out what a file system's clock may lag behind
 * ours, so that nothing written after the look has an earlier date, and what was written meanwhile the look itself sees.
 */
export async function lookBegins(): Promise<number> {
  const at = Date.now() + 1;
  await new Promise((r) => setTimeout(r, 40));
  return at;
}

/** What Claude Code and node keep in every worker's temp folder: a folder with nothing else in it is empty. `rel`: from the worker's folder. */
export function harnessOwn(rel: string): boolean {
  const [top = '', ...rest] = rel.split(/[\\/]/);
  if (top === 'node-compile-cache' || top === 'cc-socks') return true;
  if (!/^claude(?:-[\w-]+)?$/i.test(top)) return false;
  if (!rest.length) return /^claude-[\w-]+-cwd$/i.test(top);
  // A worker's own scratchpad lies under the same folder, and is its work.
  return rest[0] === 'bash-edit-diff' || (rest.length === 3 && rest[2] === 'started') || (rest.length === 4 && rest[2] === 'tasks' && rest[3]!.endsWith('.output'));
}

export interface UnsavedFiles {
  /** Files that would be lost. */
  why?: string;
  /** What could not be looked at: nothing is known of it. */
  unread?: string;
}

const some = (names: string[]) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length >= MAX ? 'many' : names.length - 3} more` : ''}`;

/**
 * Of `p`: a worker's temp folder, or something in it. `rel`: where `p` is, or was before its rename, in that folder ('' for all of it).
 * `gone`: its path before the rename. `saved`: whether a file in no repository, by its path in `p`, is kept elsewhere (w11705). Whatever
 * cannot be answered is `unread`.
 */
export async function unsavedFiles(p: string, rel = '', gone?: string, saved?: (at: string) => boolean): Promise<UnsavedFiles> {
  try {
    const own = (x: string) => harnessOwn(path.join(rel, path.relative(p, x)));
    const st = await fs.promises.lstat(p);
    if (!st.isDirectory()) return own(p) || rebuiltIn(rel) ? {} : { why: `it is a file in no git repository (${rel || path.basename(p)})` };
    const scan = scanRepos(p);
    const under = await reposUnder(p);
    const bare = new Set(under.repos.filter((r) => r.bare).map((r) => r.repo));
    const repos = [...new Set([...(isRepoAt(p) ? [p] : []), ...scan.repos, ...under.repos.map((r) => r.repo)])];
    const found = await looseFiles(p, repos, MAX, (_, at) => own(at) || rebuiltIn(rel) || !!saved?.(path.relative(p, at).split(path.sep).join('/')));
    const loose = found.loose.filter((f) => !f.endsWith(' (unreadable)'));
    if (loose.length) return { why: `it holds files in no git repository (${some(loose)})` };
    if (found.hidden.length >= MAX) return { unread: 'more repositories inside others than one look reads' };
    const hidden = found.hidden.map((h) => path.join(p, h));
    for (const r of hidden) {
      const work = await closedWorkWhy(r, 60_000, 0, gone && path.join(gone, path.relative(p, r)));
      if (work) return { why: `it holds a repository inside another, with ${work} (${path.relative(p, r)})` };
    }
    for (const r of [...repos, ...hidden]) {
      if (bare.has(r) || (await absent(path.join(r, '.git')))) continue;
      const ignored = await ignoredWhy(r);
      if (ignored) return { why: `${ignored}, in ${path.relative(p, r) || path.basename(gone ?? p)}` };
    }
    const unread = found.unread ? 'part of it could not be read' : (under.unread ?? (scan.unsure.length ? `it could not be told whether these are repositories: ${some(scan.unsure)}` : undefined));
    return unread ? { unread } : {};
  } catch (e) {
    return { unread: `its files could not be looked at: ${(e as Error).message.split('\n')[0]}` };
  }
}

const rebuiltIn = (rel: string): boolean => rel.split(/[\\/]/).some(rebuiltName);
