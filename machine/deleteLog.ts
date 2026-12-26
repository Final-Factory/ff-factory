/**
 * w11600: one line in the daemon's log for every worker's folder that is deleted (a sandbox, a light agent folder, a worker's
 * temp folder), and one for every folder a delete left, once for each reason. Before it a folder could go with nothing said
 * about who asked, what was checked, or where its last commit was.
 */
import path from 'node:path';
import { realGit, scanRepos, type GitRun } from './lightFolders.ts';

/** Repositories of one folder whose last commit is said; the rest are counted. */
const REPOS_SAID = 5;
/** Characters of a reason in a line. */
const WHY_SAID = 900;
/** Reasons remembered, so that a folder kept at every pass is said once. */
const REMEMBERED = 2000;

const short = (s: string, n = WHY_SAID) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** One line whatever a file or a branch is called. */
const flat = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();

/** Where the commit `dir` is on is held: a remote's branch, or nothing but this computer. */
async function commitAt(dir: string, git: GitRun): Promise<string> {
  const head = await git(dir, ['rev-parse', '--short=12', '--verify', 'HEAD']);
  if (head.code !== 0) return 'no commit could be read';
  const branch = await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const on = branch.code === 0 ? branch.stdout.trim() : 'no branch';
  const held = await git(dir, ['for-each-ref', '--contains', 'HEAD', '--format=%(refname:short)', 'refs/remotes']);
  const refs = held.code === 0 ? held.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : [];
  // Its own branch says most; origin/HEAD is only another name.
  const best = refs.find((r) => r.endsWith(`/${on}`)) ?? refs.find((r) => r.includes('/') && !r.endsWith('/HEAD'));
  return `${head.stdout.trim()} on ${on}, ${held.code !== 0 ? 'its remotes could not be read' : best ? `held by ${best}` : 'on no remote branch known here'}`;
}

/** The last commit of `dir`, or of each repository in it, in words. Asked before the folder goes; it never fails. */
export async function lastCommits(dir: string, git: GitRun = realGit): Promise<string> {
  try {
    const { repos } = scanRepos(dir);
    if (!repos.length) return 'no git repository in it';
    const said: string[] = [];
    for (const r of repos.slice(0, REPOS_SAID)) said.push(`${path.relative(dir, r) ? `${path.relative(dir, r)}: ` : ''}${await commitAt(r, git)}`);
    return `${said.join('; ')}${repos.length > REPOS_SAID ? `; and ${repos.length - REPOS_SAID} more repositories` : ''}`;
  } catch (e) {
    return `could not be read (${(e as Error).message})`;
  }
}

export interface FolderFacts {
  path: string;
  /** Whose it was: the workers noted there, or the session a temp folder is named after. */
  whose?: string;
  /** Who asked for the delete, in words. */
  by?: string;
}

export class DeleteLog {
  private readonly said = new Set<string>();
  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void) {
    this.log = log;
  }

  /** `last`: lastCommits, read before the folder went. */
  deleted(f: FolderFacts & { checked: string; last: string }): void {
    for (const k of this.said) if (k.startsWith(`${f.path}\0`)) this.said.delete(k);
    this.log(flat(`folder deleted: ${f.path}; whose: ${f.whose || 'nobody noted'}; asked by: ${f.by || 'not said'}; checked: ${short(f.checked)}; last commit: ${short(f.last)} (w11600)`));
  }

  /** Said once for each reason: what only counts or names a moment (a number, a commit, a pid) does not make a new one. */
  kept(f: FolderFacts & { why: string }): void {
    const why = flat(f.why);
    const key = `${f.path}\0${why.replace(/\b[0-9a-f]{7,64}\b/gi, '#').replace(/\d+/g, '#')}`;
    if (this.said.has(key)) return;
    if (this.said.size >= REMEMBERED) this.said.clear();
    this.said.add(key);
    this.log(`folder kept: ${flat(f.path)}; whose: ${flat(f.whose || 'nobody noted')}; asked by: ${flat(f.by || 'not said')}; why: ${short(why)} (w11600)`);
  }
}
