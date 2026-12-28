import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LOOSE_OBJECT } from './gitOwn.ts';
import { TOOL_HOMES, type GitRun, type Unsaved } from './lightFolders.ts';

/** Files the system writes by itself when a person looks at a folder. */
const SYSTEM = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
/** What each repository is asked, and the exit codes that are an answer (no commit yet, a detached HEAD). */
const ASKED: [string[], number[]][] = [
  [['rev-parse', 'HEAD'], [0, 128]],
  [['symbolic-ref', '-q', 'HEAD'], [0, 1]],
  [['for-each-ref', '--format=%(objectname) %(refname)'], [0]],
  [['stash', 'list', '--format=%H'], [0]],
  [['ls-files', '-s', '-v'], [0]],
  [['worktree', 'list', '--porcelain'], [0]],
];

/** Whether git sets the time of this file of a bare repository (its path in it) though nothing in it is new. */
function gitTouches([top, dir, name, ...deeper]: string[]): boolean {
  if (!dir || !name || deeper.length) return false;
  if (top === 'worktrees') return name === 'index';
  return top === 'objects' && (dir === 'pack' ? /^pack-[0-9a-f]{40,64}\.(pack|idx|rev|mtimes|bitmap)$/.test(name) : /^[0-9a-f]{2}$/.test(dir) && LOOSE_OBJECT.test(name));
}

const size = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

/**
 * A mark of everything in `dir`: every file's path, size and time, and each repository's HEAD, own refs, stashes, index and
 * worktrees; undefined when any of it could not be read. In a tool's own home (.cargo, .rustup) git's state is not asked for.
 * What a remote is known to have is left out, and so is the inside of a `.git` folder, which reading a repository changes. Equal
 * marks mean nothing in the folder was added, changed, committed or taken away in between (an edit that keeps a file's size and
 * time is not seen).
 *
 * A bare repository's files are listed like any other, but for the time of what git itself touches as it only reads (w11526): an object
 * or a pack it has already, when it is asked to write the same one, and the index of a linked worktree, whose content that worktree is asked for.
 * Their names and sizes stay in, and an object's name is its content.
 */
export async function folderMark(dir: string, git: GitRun): Promise<string | undefined> {
  const h = createHash('sha256');
  let whole = true;
  const say = (...parts: (string | number)[]) => void h.update(`${parts.join('\0')}\n`);
  const walk = async (d: string, tools: boolean, bare?: string): Promise<void> => {
    const rel = path.relative(dir, d).split(path.sep).join('/');
    let names: fs.Dirent[];
    try {
      names = await fs.promises.readdir(d, { withFileTypes: true });
    } catch (e) {
      say('unreadable', rel);
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') whole = false;
      return;
    }
    if (!bare && ['HEAD', 'objects', 'refs'].every((n) => names.some((x) => x.name === n)) && !names.some((x) => x.name === '.git')) bare = d;
    names.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const n of names) {
      if (SYSTEM.has(n.name)) continue;
      const p = path.join(d, n.name);
      const at = rel ? `${rel}/${n.name}` : n.name;
      if (n.name === '.git') {
        if (tools) continue;
        for (const [args, answers] of ASKED) {
          const r = await git(d, args);
          if (!answers.includes(r.code)) whole = false;
          const own = args[0] === 'for-each-ref' ? r.stdout.split('\n').filter((l) => !/ refs\/(remotes|prefetch)\//.test(l)).join('\n') : r.stdout;
          say('git', rel, args[0]!, r.code, own);
        }
      } else if (n.isDirectory()) {
        say('dir', at);
        await walk(p, tools || TOOL_HOMES.has(n.name), bare);
      } else {
        const st = await fs.promises.lstat(p).catch(() => undefined);
        const touched = bare !== undefined && n.isFile() && gitTouches(path.relative(bare, p).split(path.sep));
        say('file', at, st?.size ?? -1, !st ? -1 : touched ? 'git' : Math.floor(st.mtimeMs));
      }
    }
  };
  await walk(dir, false);
  return whole ? h.digest('hex').slice(0, 32) : undefined;
}

/** What was found, in lines: every finding, then files (paths in `dir`) with their sizes and commits, at most `max` of each and how many more. */
export function unsavedItems(dir: string, found: Pick<Unsaved, 'files' | 'commits' | 'commitCount'>, notes: string[], max = 20): string[] {
  const files = [...new Set(found.files)];
  const more = (n: number, what: string) => (n > 0 ? [`${n} more ${what}, not listed here`] : []);
  const sized = files.slice(0, max).map((f) => {
    try {
      const st = fs.lstatSync(path.join(dir, f));
      return st.isDirectory() ? `folder ${f}` : `file ${f} (${size(st.size)})`;
    } catch {
      return `file ${f} (deleted)`;
    }
  });
  const commits = found.commits.slice(0, max);
  return [...notes, ...sized, ...more(files.length - sized.length, 'files'), ...commits.map((c) => `commit ${c}`), ...more(found.commitCount - commits.length, 'commits')];
}
