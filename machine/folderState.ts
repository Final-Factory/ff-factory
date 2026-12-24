import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FolderState } from '../shared/folderState.ts';
import type { GitRun } from './lightFolders.ts';

/** Files the system writes by itself when a person looks at a folder. */
const SYSTEM = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
/** Tools' own clones and packages: their files are in the mark, their git state is not asked for. */
const TOOLS = new Set(['.cargo', '.rustup', 'node_modules']);

const size = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

/**
 * A mark of everything in `dir`: every file's path, size and time, and each repository's HEAD, own refs, stashes and index.
 * What a remote is known to have is left out, and so is the inside of a `.git` folder, which reading a repository changes. Equal
 * marks mean nothing in the folder was added, changed, committed or taken away in between.
 */
export async function folderMark(dir: string, git: GitRun): Promise<string> {
  const h = createHash('sha256');
  const say = (...parts: (string | number)[]) => void h.update(`${parts.join('\0')}\n`);
  const walk = async (d: string, tools: boolean): Promise<void> => {
    const rel = path.relative(dir, d).split(path.sep).join('/');
    let names: fs.Dirent[];
    try {
      names = await fs.promises.readdir(d, { withFileTypes: true });
    } catch (e) {
      say('unreadable', rel, (e as NodeJS.ErrnoException).code ?? '');
      return;
    }
    names.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const n of names) {
      if (SYSTEM.has(n.name)) continue;
      const p = path.join(d, n.name);
      const at = rel ? `${rel}/${n.name}` : n.name;
      if (n.name === '.git') {
        if (tools) continue;
        for (const args of [['rev-parse', 'HEAD'], ['symbolic-ref', '-q', 'HEAD'], ['for-each-ref', '--format=%(objectname) %(refname)'], ['stash', 'list', '--format=%H'], ['ls-files', '-s', '-v']]) {
          const r = await git(d, args);
          const own = args[0] === 'for-each-ref' ? r.stdout.split('\n').filter((l) => !/ refs\/(remotes|prefetch)\//.test(l)).join('\n') : r.stdout;
          say('git', rel, args[0]!, r.code, own);
        }
      } else if (n.isDirectory()) {
        say('dir', at);
        await walk(p, tools || TOOLS.has(n.name));
      } else {
        const st = await fs.promises.lstat(p).catch(() => undefined);
        say('file', at, st?.size ?? -1, st ? Math.floor(st.mtimeMs) : -1);
      }
    }
  };
  await walk(dir, false);
  return h.digest('hex').slice(0, 32);
}

/** `files` (paths in `dir`) with their sizes, and `commits` as given, at most `max` of each. */
export function unsavedItems(dir: string, files: string[], commits: string[], max = 20): string[] {
  const some = (list: string[], what: string) => (list.length > max ? [...list.slice(0, max), `${list.length - max} more ${what}`] : list);
  const sized = files.map((f) => {
    try {
      const st = fs.lstatSync(path.join(dir, f));
      return st.isDirectory() ? `folder ${f}` : `file ${f} (${size(st.size)})`;
    } catch {
      return `file ${f} (deleted)`;
    }
  });
  return [...some(sized, 'files'), ...some(commits.map((c) => `commit ${c}`), 'commits')];
}

export async function folderState(dir: string, git: GitRun, files: string[], commits: string[]): Promise<FolderState> {
  return { mark: await folderMark(dir, git), items: unsavedItems(dir, files, commits) };
}
