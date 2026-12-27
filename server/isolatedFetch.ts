/**
 * A fetch that reads none of the target repository's own config (w7790, from w7778's review of #1876).
 *
 * The daemon fetches origin into the machine's main clone (the store) and the portal fetches into its base clone. Before
 * this, `git -C <repo> fetch origin` read that repository's config, which a worker could write while nothing locked it
 * (the store lock off or "warn", machine/storeLock.ts). Checking origin first (guardRemote, w6099) left gaps, all measured
 * on git 2.50.1:
 * - the URL could be rewritten between the check and the fetch;
 * - fetching the approved URL instead of `origin` is no cure on its own: a planted `[remote "<that URL>"] url = <a path>`
 *   section is the remote git uses for that URL (remote.c remote_get_1), so `git fetch https://github.com/...` still
 *   started a local git-upload-pack in the planted repository;
 * - keys that run a program during a fetch (core.sshCommand, credential.<url>.helper, core.askPass, core.gitProxy,
 *   remote.<name>.uploadpack and .vcs, protocol.<name>.allow, url.<base>.insteadOf) are refused or overridden by the git
 *   fence (server/safeGit.ts) only after a scan, which a write between the scan and the call wins.
 *
 * So the network step runs in a git folder of its own (`scratch`), which only this process writes: the daemon's app
 * folder (outside every worker's write set: Seatbelt, Landlock and the Low label, server/workerFence.ts) or the portal's.
 * GIT_OBJECT_DIRECTORY points it at the target's object store, so what it downloads lands where the target reads it and
 * the target's history counts as already here. Its refs are set to the target's tracking refs first (so the fetch
 * negotiates from them and does not download everything), then the fetch names the approved URL and the refspec in full,
 * then each tracking ref that moved is set in the target with `update-ref <ref> <new> <old>`, which fails if anything moved
 * it meanwhile. git reads the scratch folder's config and the user's and system's, never the target's: no key a worker
 * plants there takes part. GIT_ALLOW_PROTOCOL (remoteGuard.ts allowedProtocols) limits the transport on top.
 *
 * Never gc in the scratch folder: its refs are a few of the target's, so a gc or prune there with the target's objects
 * would delete objects only the target's other refs keep. The fetch runs with --no-auto-maintenance, gc.auto=0 and
 * maintenance.auto=false for that reason.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { RunResult } from './proc.ts';
import { guardedNetEnv } from './remoteGuard.ts';

/** git with no repository bound: every call here names its folder with --git-dir. */
export type RawGit = (args: string[], opts?: { env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }) => Promise<RunResult>;

export interface IsolatedFetchOptions {
  raw: RawGit;
  /** The target repository's git folder: `<repo>/.git`, or the repository itself when it is bare. */
  gitDir: string;
  /** A git folder only this process writes; made on first use. One per target. */
  scratch: string;
  /** The URL the remote guard approved (remoteGuard.ts approvedRemote). */
  url: string;
  /** The tracking refs' remote name: refs/heads/* lands in refs/remotes/<remote>/*. Default origin. */
  remote?: string;
  /** Delete tracking refs whose branch is gone from the remote (only with every branch fetched). */
  prune?: boolean;
  /** Fetch only these branches (each into refs/remotes/<remote>/<branch>); default every branch. */
  branches?: string[];
  /** Extra git options before `fetch` (low-speed limits). */
  pre?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** The update-ref message in the target's reflog. */
  message?: string;
}

export interface IsolatedFetchResult {
  ok: boolean;
  /** What failed, when !ok. */
  line?: string;
  /** Tracking refs made, moved and deleted in the target. */
  changed: number;
}

const short = (r: RunResult) => (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400) || `exit ${r.code}`;

/** `<sha> <ref>` lines of `for-each-ref` under `prefix`, symbolic refs (origin/HEAD) left out. */
async function refsUnder(raw: RawGit, gitDir: string, prefix: string, signal?: AbortSignal): Promise<Map<string, string> | string> {
  const r = await raw(['--git-dir', gitDir, 'for-each-ref', '--format=%(objectname) %(refname) %(symref)', prefix], { timeoutMs: 120_000, signal });
  if (r.code !== 0) return `could not list ${prefix} in ${gitDir}: ${short(r)}`;
  const out = new Map<string, string>();
  for (const line of r.stdout.split('\n')) {
    const [sha, ref, symref] = line.trim().split(' ');
    if (sha && ref && !symref) out.set(ref, sha);
  }
  return out;
}

/** The object folder git uses for `gitDir`: a linked worktree's git folder names its common folder in `commondir`. */
export function objectsOf(gitDir: string): string {
  const common = path.join(gitDir, 'commondir');
  if (fs.existsSync(common)) return path.join(path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim()), 'objects');
  return path.join(gitDir, 'objects');
}

const there = (p: string): Promise<boolean> => fs.promises.access(p).then(() => true, () => false);

/** objectsOf off the event loop (w11127): one existsSync of a fetch took 18.2 s on BEAST. */
async function objectsOfLater(gitDir: string): Promise<string> {
  const common = path.join(gitDir, 'commondir');
  if (await there(common)) return path.join(path.resolve(gitDir, (await fs.promises.readFile(common, 'utf8')).trim()), 'objects');
  return path.join(gitDir, 'objects');
}

/** A branch or remote name a refspec may carry: no option, no `:`, `*`, `..` or other ref syntax (w7790). */
export const plainRefName = (name: string) => /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(name) && !/\.\.|\/\/|\/$|\.lock$|\.$/.test(name);

/** The git folder of a checkout or bare repository at `repo`, or undefined: `<repo>/.git`, a `.git` file's gitdir, or `repo`. */
export function gitFolderOf(repo: string): string | undefined {
  const dot = path.join(repo, '.git');
  try {
    const st = fs.statSync(dot);
    if (st.isDirectory()) return dot;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'));
    if (m) return path.resolve(repo, m[1].trim());
  } catch {
    /* no .git: a bare repository, or none */
  }
  return fs.existsSync(path.join(repo, 'HEAD')) && fs.existsSync(path.join(repo, 'objects')) ? repo : undefined;
}

/** One fetch at a time per scratch folder in this process: two would overwrite each other's refs there. */
const queues = new Map<string, Promise<unknown>>();

export function isolatedFetch(o: IsolatedFetchOptions): Promise<IsolatedFetchResult> {
  const key = path.resolve(o.scratch);
  const prev = queues.get(key) ?? Promise.resolve();
  const p = prev.then(() => fetchOnce(o), () => fetchOnce(o));
  const tail = p.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return p;
}

async function fetchOnce(o: IsolatedFetchOptions): Promise<IsolatedFetchResult> {
  const remote = o.remote ?? 'origin';
  const prefix = `refs/remotes/${remote}/`;
  const bad = [remote, ...(o.branches ?? [])].find((n) => !plainRefName(n));
  if (bad !== undefined) return { ok: false, changed: 0, line: `refused by FF Factory: "${bad.slice(0, 80)}" is not a plain branch or remote name (w7790)` };
  const specs = o.branches ? o.branches.map((b) => `+refs/heads/${b}:${prefix}${b}`) : [`+refs/heads/*:${prefix}*`];
  const objects = await objectsOfLater(o.gitDir);
  const env = { ...guardedNetEnv(), GIT_OBJECT_DIRECTORY: objects };
  if (!(await there(path.join(o.scratch, 'HEAD')))) {
    await fs.promises.mkdir(path.dirname(o.scratch), { recursive: true });
    const made = await o.raw(['init', '--bare', '--quiet', o.scratch], { timeoutMs: 60_000, signal: o.signal });
    if (made.code !== 0) return { ok: false, changed: 0, line: `could not make the fetch's own git folder ${o.scratch}: ${short(made)}` };
  }
  const before = await refsUnder(o.raw, o.gitDir, prefix, o.signal);
  if (typeof before === 'string') return { ok: false, changed: 0, line: before };
  // The scratch folder's refs become the target's tracking refs: a packed-refs file written whole (it is ours alone), and
  // no loose ref left to shadow it.
  await fs.promises.rm(path.join(o.scratch, 'refs', 'remotes'), { recursive: true, force: true });
  const lines = [...before].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([ref, sha]) => `${sha} ${ref}\n`);
  await fs.promises.writeFile(path.join(o.scratch, 'packed-refs'), `# pack-refs with: peeled fully-peeled sorted \n${lines.join('')}`);
  const fetched = await o.raw(
    [
      '--git-dir', o.scratch,
      '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'fetch.writeCommitGraph=false', '-c', 'fetch.recurseSubmodules=false',
      ...(o.pre ?? []),
      'fetch', '--quiet', '--no-tags', '--no-auto-maintenance', '--no-write-fetch-head', '--recurse-submodules=no',
      ...(o.prune && !o.branches ? ['--prune'] : []),
      o.url, ...specs,
    ],
    { env, timeoutMs: o.timeoutMs ?? 10 * 60_000, signal: o.signal },
  );
  if (fetched.code !== 0) return { ok: false, changed: 0, line: `git fetch failed (${fetched.code}): ${short(fetched)}` };
  const after = await refsUnder(o.raw, o.scratch, prefix, o.signal);
  if (typeof after === 'string') return { ok: false, changed: 0, line: after };
  const msg = o.message ?? 'ff-factory: fetch (w7790)';
  const failed: string[] = [];
  let changed = 0;
  const set = async (args: string[], what: string) => {
    const r = await o.raw(['--git-dir', o.gitDir, 'update-ref', '-m', msg, ...args], { timeoutMs: 60_000, signal: o.signal });
    if (r.code === 0) changed++;
    else failed.push(`${what}: ${short(r)}`);
  };
  for (const [ref, sha] of after) {
    const old = before.get(ref);
    // The old value: the update fails if anything else moved the ref since it was read (empty: it must still not exist).
    if (old !== sha) await set([ref, sha, old ?? ''], ref);
  }
  if (o.prune && !o.branches) for (const [ref, old] of before) if (!after.has(ref)) await set(['-d', ref, old], `deleting ${ref}`);
  if (failed.length) return { ok: false, changed, line: `fetched, but ${failed.length} tracking ref(s) were not set: ${failed.slice(0, 3).join('; ')}` };
  return { ok: true, changed };
}
