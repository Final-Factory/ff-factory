import type { RunResult } from '../server/proc.ts';
import { approvedRemote, guardRemote } from '../server/remoteGuard.ts';
import { gitFolderOf, isolatedFetch, type RawGit } from '../server/isolatedFetch.ts';
import { scratchFor } from '../server/baseFetch.ts';

/**
 * w7744: the machine's shared store (the main clone, `repoPath`) fetches origin by itself on a timer.
 *
 * Until w5614 (2026-11-25) every sandbox was a worktree of the store, so each worker's `git fetch` in its sandbox moved the
 * store's refs/remotes/origin too. A slot repo has its own .git (machine/slotRepo.ts): its fetches land there, and the
 * store was fetched only when a sandbox was made (SandboxPool.provision). BEAST's five slots were made once and converted
 * in place, so its store stayed at origin/master c36171a9cc (2026-11-26) while every slot fetched GitHub's new objects into
 * its own .git, once per slot. Nothing said so: there was no fetch to fail.
 *
 * Every STORE_FETCH_MS the pool fetches origin into the store under the main clone's lock, with the daemon's own git and
 * credential, and warns (log and a portal event) when a fetch fails, again while it keeps failing, and says when it works again.
 */

export const STORE_FETCH_MS = 15 * 60_000;
/** While fetches keep failing, the warning is repeated this often (the log line is written every time). */
export const STORE_FETCH_WARN_AGAIN_MS = 6 * 60 * 60_000;
/** The first fetch waits this long after the daemon starts, so a start does not queue behind it. */
export const STORE_FETCH_FIRST_MS = 2 * 60_000;

type Git = (args: string[], opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<RunResult>;

/** A fetch that moves under 1 KB/s for a minute gives up, so a stalled server does not hold the main clone's lock. */
const SLOW = ['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=60'];

/**
 * w7773 (w7748's review of #1861): the w6099 check before the daemon fetches the store. While the store lock is off or warn
 * a worker can write the store's config; a remote.origin.url, or a url.<x>.insteadOf that rewrites it, pointing at a bare
 * repository on the disk would make the daemon's fetch run that repository's git-upload-pack in the daemon's own, unfenced
 * process. `git remote get-url` applies insteadOf, so both are seen. Returns the refusal, or undefined to go on.
 */
export async function guardStoreOrigin(git: Git, what: string, signal?: AbortSignal): Promise<string | undefined> {
  // A read git refused says why (the git fence, w5573, refuses every call in a repository whose own config sets
  // url.<x>.insteadOf): that reason goes with the refusal, so the warning names what to remove.
  let why: string | undefined;
  const refused = await guardRemote(async (args) => {
    const r = await git(args, { signal, timeoutMs: 60_000 });
    if (r.code !== 0) why ??= short(r);
    return r.code === 0 ? r.stdout : undefined;
  }, what);
  return refused && why ? `${refused} (git said: ${why})` : refused;
}

const short = (r: RunResult) => (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400) || `exit ${r.code}`;

export interface StoreFetchResult {
  ok: boolean;
  /** What happened, in a line. */
  line: string;
}

/**
 * How the daemon fetches into the store (w7790): `raw` is the daemon's git with no repository bound, `gitDir` the store's
 * git folder and `scratch` the fetch's own git folder in the daemon's app folder, which no worker writes.
 */
export interface StoreNet {
  raw: RawGit;
  gitDir: string;
  scratch: string;
}

/** The store's net: its git folder, and the fetch's own git folder under `appDir` (the daemon's app folder). */
export function storeNet(raw: RawGit, repoPath: string, appDir: string): StoreNet | undefined {
  const gitDir = gitFolderOf(repoPath);
  return gitDir ? { raw, gitDir, scratch: scratchFor(appDir, gitDir) } : undefined;
}

/**
 * w7790 (w7778's review of #1876): check the store's origin, then fetch the very URL that was checked, every branch into
 * refs/remotes/origin, pruned, in a git folder of the daemon's own (server/isolatedFetch.ts). Before, `git fetch origin`
 * read the store's config again after the check: a URL changed in between, a `[remote "<the URL>"] url = <a path>`
 * section, or a key that runs a program (core.sshCommand, credential.helper "!...", core.gitProxy, uploadpack) took part.
 * Returns the refusal or failure, or undefined when the store's tracking refs are up to date.
 */
export async function fetchStoreOrigin(git: Git, net: StoreNet, what: string, signal?: AbortSignal): Promise<string | undefined> {
  let why: string | undefined;
  const ok = await approvedRemote(async (args) => {
    const r = await git(args, { signal, timeoutMs: 60_000 });
    if (r.code !== 0) why ??= short(r);
    return r.code === 0 ? r.stdout : undefined;
  }, what);
  if (ok.refused !== undefined) return why ? `${ok.refused} (git said: ${why})` : ok.refused;
  const res = await isolatedFetch({ raw: net.raw, gitDir: net.gitDir, scratch: net.scratch, url: ok.url, prune: true, pre: SLOW, timeoutMs: 15 * 60_000, signal, message: `ff-factory: ${what} (w7790)` });
  return res.ok ? undefined : (res.line ?? 'the fetch failed');
}

/**
 * One fetch of the store. In a bare store whose HEAD names a branch it lacks (git prints "no commits yet" there), that
 * branch is made at origin's copy; a bare store's branch that only lags origin's is moved up to it. A branch that has
 * commits origin lacks (one keepSlotBranches kept) is never moved.
 */
export async function fetchStore(git: Git, net: StoreNet, signal?: AbortSignal): Promise<StoreFetchResult> {
  const before = (await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD'], { signal })).stdout.trim();
  const failed = await fetchStoreOrigin(git, net, "the main clone's own fetch of origin", signal);
  if (failed) return { ok: false, line: /^refused by FF Factory/.test(failed) ? `no fetch: ${failed}` : failed };
  const notes: string[] = [];
  const head = await git(['symbolic-ref', '--quiet', 'HEAD'], { signal });
  const bare = (await git(['rev-parse', '--is-bare-repository'], { signal })).stdout.trim() === 'true';
  const branchRef = head.code === 0 ? head.stdout.trim() : '';
  if (bare && branchRef.startsWith('refs/heads/')) {
    const name = branchRef.slice('refs/heads/'.length);
    const theirs = (await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}^{commit}`], { signal })).stdout.trim();
    const ours = (await git(['rev-parse', '--verify', '--quiet', `${branchRef}^{commit}`], { signal })).stdout.trim();
    if (theirs && !ours) {
      // The empty old value: made only if it still does not exist.
      const r = await git(['update-ref', '-m', 'ff-factory: the store follows origin (w7744)', branchRef, theirs, ''], { signal });
      notes.push(r.code === 0 ? `made ${name} at origin/${name} (${theirs.slice(0, 10)})` : `could not make ${name}: ${short(r)}`);
    } else if (theirs && ours && theirs !== ours && (await git(['merge-base', '--is-ancestor', ours, theirs], { signal })).code === 0) {
      const r = await git(['update-ref', '-m', 'ff-factory: the store follows origin (w7744)', branchRef, theirs, ours], { signal });
      if (r.code !== 0) notes.push(`could not move ${name} up to origin/${name}: ${short(r)}`);
    }
  }
  const master = (await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master'], { signal })).stdout.trim();
  const now = (await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD'], { signal })).stdout.trim();
  const at = master ? `origin/master ${master.slice(0, 10)}` : now ? `origin/HEAD ${now.slice(0, 10)}` : 'fetched';
  return { ok: true, line: `${at}${before && now && before !== now ? ' (moved)' : ''}${notes.length ? `; ${notes.join('; ')}` : ''}` };
}

export interface StoreFetcherOptions {
  git: Git;
  /** The daemon's own fetch (w7790): undefined when the store has no git folder (no fetch then). */
  net: () => StoreNet | undefined;
  /** The main clone's lock (server/sandboxes.ts withBaseRepoLock): one git at a time writes its refs. */
  lock: <T>(fn: () => Promise<T>) => Promise<T>;
  now: () => number;
  log: (line: string) => void;
  /** A warning the portal shows (the pool's onEvent). */
  warn: (text: string) => void;
  everyMs?: number;
  firstMs?: number;
  warnAgainMs?: number;
}

/** The timer's state: when the next fetch is due and the current streak of failures. */
export class StoreFetcher {
  private readonly o: StoreFetcherOptions;
  private next: number;
  private running?: Promise<StoreFetchResult>;
  private failingSince?: number;
  private failures = 0;
  private warnedAt = 0;
  /** A fetch that moved nothing is logged once, the first (so the log shows the timer runs), not every 15 minutes. */
  private loggedOk = false;
  /** The last result, for tests and status. */
  last?: StoreFetchResult & { at: number };

  constructor(o: StoreFetcherOptions) {
    this.o = o;
    this.next = o.now() + (o.firstMs ?? STORE_FETCH_FIRST_MS);
  }

  /** From the pool's tick: starts a fetch when one is due and none runs; never waits for it and never throws. */
  maybeRun(): Promise<StoreFetchResult> | undefined {
    const now = this.o.now();
    if (this.running || now < this.next) return undefined;
    this.next = now + (this.o.everyMs ?? STORE_FETCH_MS);
    const p = this.o
      .lock(async () => {
        const net = this.o.net();
        return net ? fetchStore(this.o.git, net) : { ok: false, line: 'no git folder in the main clone' };
      })
      .catch((e: Error): StoreFetchResult => ({ ok: false, line: `the fetch threw: ${e.message}` }))
      .then((res) => {
        // A log or portal warning that throws must not reject this promise (nothing awaits it: an unhandled rejection can
        // end the daemon, w7748's review) nor stop the next fetch.
        try {
          this.done(res);
        } catch {
          /* the result stands; only its report was lost */
        }
        return res;
      })
      .finally(() => {
        this.running = undefined;
      });
    this.running = p;
    return p;
  }

  private done(res: StoreFetchResult) {
    const now = this.o.now();
    this.last = { ...res, at: now };
    if (res.ok) {
      if (this.failures) {
        const text = `main clone: fetching origin works again after ${this.failures} failed fetch${this.failures > 1 ? 'es' : ''}: ${res.line} (w7744)`;
        this.o.log(text);
        this.o.warn(text);
      } else if (!this.loggedOk || /\(moved\)|;/.test(res.line)) this.o.log(`main clone: fetched origin: ${res.line}`);
      this.loggedOk = true;
      this.failures = 0;
      this.failingSince = undefined;
      return;
    }
    this.failures += 1;
    this.failingSince ??= now;
    const text = `warning: the main clone could not fetch origin (${this.failures} in a row since ${new Date(this.failingSince).toISOString()}): ${res.line}. Sandboxes still fetch for themselves, but each slot stores new objects again (w7744)`;
    this.o.log(text);
    if (this.failures === 1 || now - this.warnedAt >= (this.o.warnAgainMs ?? STORE_FETCH_WARN_AGAIN_MS)) {
      this.warnedAt = now;
      this.o.warn(text);
    }
  }
}
