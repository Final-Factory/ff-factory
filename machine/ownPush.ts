import fs from 'node:fs';
import path from 'node:path';
import { NO_GIT_REWRITES, gitOffThread, gitPipe } from '../server/safeGit.ts';
import type { GitRan } from './moveRescue.ts';

/**
 * w11561: the push of a rescue on a computer whose runs are fenced. The checkout and the scratch repository beside it are read by
 * git inside the worker fence, which has no GitHub token, and nothing a run can write may be read by the git that has one: a link
 * swapped in there would be followed with this account's rights. So the commits origin lacks cross as a pack, through a pipe, into a
 * repository of the daemon's own that no run can write, and the push starts there.
 *
 * Of what origin has already that repository gets the commits (10,194 of this repository's are 5 MB), the folders of those the work
 * hangs on, and no file. `push.negotiate` has git ask origin which of the commits it has; where origin has them no more (the branch was
 * deleted), the push fails for the files that are missing, and the clone stays. The whole line of commits is needed, not only the last:
 * origin acknowledges no commit that it already knows from another (the parent of one it has), so only the line says that it has it.
 * Git itself does not follow that line for a push of several branches: one that hangs on a commit acknowledged only through another's
 * ends the negotiation with "expected 'acknowledgments', received 'packfile'" (measured, git 2.56). A branch pushed by itself always
 * hangs on what was acknowledged for it.
 */
export interface OwnPush {
  /** An empty folder of the daemon's that no run can write. */
  dir: string;
  /** git outside the fence, for the repository in `dir` only. */
  git: (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<GitRan>;
  /** Whether the work may go to this repository. The clone's config names it, so a run chose it, and the push has the computer's login. */
  mayPush: (url: string) => boolean;
}

/** `mayPush` of daemon.json `closedCloneRepos` ("owner/name"). */
export function pushesTo(repos: unknown): OwnPush['mayPush'] {
  const ok = new Set((Array.isArray(repos) ? repos : []).filter((r): r is string => typeof r === 'string').map((r) => r.toLowerCase()));
  return (url) => {
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url);
    return !!m && ok.has(m[1]!.toLowerCase());
  };
}

/**
 * The most memory git outside the fence takes for one object: a pack of 16 KB can name one of any size (measured: 2 GB), and GitHub
 * takes no file over 100 MB.
 */
const ALLOC_LIMIT = { GIT_ALLOC_LIMIT: '512m' };

/** OwnPush `git`, each call ended after `timeoutMs()`. */
export const ownGit = (timeoutMs: () => number): OwnPush['git'] => async (args, cwd, env) => {
  const r = await gitOffThread(args, { cwd, env: { ...process.env, ...ALLOC_LIMIT, ...env }, timeoutMs: timeoutMs(), daemonOnly: true });
  return { code: r.code, out: r.stdout, err: r.stderr };
};

/** GitHub takes no push over 2 GB. */
const PACK_MAX = 2 * 1024 * 1024 * 1024;
/** Each is a ref; a clone with more is one for a person. */
const EDGES_MAX = 5000;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The daemon's own repository with the commits `tips` that origin lacks, copied from `scratch`, a bare repository in the fence that has
 * the checkout's refs/remotes/origin/*. `git`: a call inside the fence. `commonDir`: the checkout's git folder, whose `shallow` file says
 * where a clone made with --depth ends. Throws when the copy cannot be made whole.
 */
export async function ownRepo(own: OwnPush, git: OwnPush['git'], scratch: string, commonDir: string, tips: string[], config: string[], until: number): Promise<string> {
  const ran = (what: string, r: { code: number; err: string }) => {
    if (r.code !== 0) throw new Error(`${what}: ${r.err.trim().split('\n').slice(-3).join(' ').slice(0, 300) || `exit ${r.code}`}`);
  };
  const left = () => {
    const ms = until - Date.now();
    if (ms < 1000) throw new Error('the rescue ran out of its time');
    return ms;
  };
  const inScratch = { ...NO_GIT_REWRITES, GIT_DIR: scratch };
  const shas = (out: string) => {
    const all = out.split('\n').filter(Boolean);
    if (!all.every((s) => SHA.test(s))) throw new Error('git rev-list answered something that is no commit');
    return all;
  };

  let ends: string[] = [];
  try {
    ends = shas(await fs.promises.readFile(path.join(commonDir, 'shallow'), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (ends.length) fs.writeFileSync(path.join(scratch, 'shallow'), ends.map((s) => `${s}\n`).join(''), { flag: 'wx' });

  const listed = await git([...config, 'rev-list', '--boundary', ...tips, '--not', '--remotes=origin'], scratch, inScratch);
  ran('git rev-list', listed);
  const lines = listed.out.split('\n').filter(Boolean);
  const lacks = new Set(shas(lines.filter((l) => !l.startsWith('-')).join('\n')));
  // A tip that is not listed is on origin already: it only gets a ref there.
  const edges = [...new Set([...shas(lines.filter((l) => l.startsWith('-')).map((l) => l.slice(1)).join('\n')), ...tips.filter((t) => !lacks.has(t))])];
  if (edges.length > EDGES_MAX) throw new Error(`the commits origin lacks hang on ${edges.length} others`);

  const repo = path.join(own.dir, 'push.git');
  // Its HEAD names no commit, and must not: git-lfs would take the server it sends to from that commit's .lfsconfig, which a run wrote.
  ran('git init', await own.git(['init', '--bare', '-q', ...(tips[0]!.length === 64 ? ['--object-format=sha256'] : []), repo], own.dir));
  if (fs.existsSync(path.join(repo, 'reftable'))) throw new Error('git init made a repository without loose refs, which the rescue writes');
  const env = { ...NO_GIT_REWRITES, GIT_DIR: repo };
  const take = async (args: string[], input: string) => {
    const r = await gitPipe({ args: [...config, 'pack-objects', '--stdout', '-q', ...args], cwd: scratch, env: { ...process.env, ...inScratch }, input }, { args: ['index-pack', '--stdin', '--threads=1', `--max-input-size=${PACK_MAX}`], cwd: repo, env: { ...process.env, ...ALLOC_LIMIT, ...env } }, left());
    ran('the copy of its commits', { code: r.code, err: r.stderr });
  };
  const kept = new Set(lacks);
  if (edges.length) {
    const past = await git([...config, 'rev-list', '--remotes=origin'], scratch, inScratch);
    ran('git rev-list', past);
    const commits = shas(past.out);
    for (const c of commits) kept.add(c);
    await take([], commits.join('\n') + '\n');
  }
  if (lacks.size) await take(['--revs'], [...tips, ...edges.map((e) => `^${e}`)].join('\n') + '\n');
  for (let i = 0; i < edges.length; i += 200) {
    const some = edges.slice(i, i + 200);
    const trees = await git([...config, 'rev-list', '--objects', '--no-object-names', '--no-walk', '--filter=blob:none', ...some], scratch, inScratch);
    ran('git rev-list', trees);
    await take([], shas(trees.out).join('\n') + '\n');
  }
  const cut = ends.filter((s) => kept.has(s));
  if (cut.length) fs.writeFileSync(path.join(repo, 'shallow'), cut.map((s) => `${s}\n`).join(''), { flag: 'wx' });
  if (edges.length) {
    fs.writeFileSync(path.join(repo, 'packed-refs'), edges.map((e, i) => `${e} refs/remotes/origin/b${String(i).padStart(5, '0')}\n`).join(''), { flag: 'wx' });
  }
  left();
  ran('its commits are not whole in the copy', await own.git(['rev-list', '--objects', '--quiet', ...tips, '--not', '--remotes=origin'], repo, env));
  return repo;
}
