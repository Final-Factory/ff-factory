import { run } from './proc.ts';
import { clearStaleIndexLock, gitFailure, STATUS_TIMEOUT_MS } from './staleGitLock.ts';
import { parseStatus } from './gitStatus.ts';
import { restoreCommittedBytes } from './committedBytes.ts';
import { savedBranch } from './saveWork.ts';
import { guardedNetEnv, guardRemote } from './remoteGuard.ts';

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const SHARED = /^(master|main|develop)$/;
/** git's refusal of a push that is not a fast-forward of the remote branch ("fetch first", "non-fast-forward"). */
const REJECTED = /\[rejected\][^\n]*\((fetch first|non-fast-forward)\)|Updates were rejected because/;

/** The backup branch a switch pushes a branch's commits to when its own push is refused (w2079). Exported for tests. */
export const backupBranch = (from: string, sha: string) => `ff-backup/${from}-${sha}`;

export interface SwitchResult {
  from: string;
  to: string;
  /** What happened, for the caller to show: "pushed 2 commits of x", "created y from origin/master". */
  notes: string[];
}

/** `net`: the environment of a push or fetch (w868: a person's GitHub token from the vault), over ENV. */
async function git(dir: string, args: string[], timeoutMs = 120_000, net?: NodeJS.ProcessEnv) {
  return run('git', ['-C', dir, ...args], { timeoutMs, env: net ? { ...ENV, ...net } : ENV });
}

async function must(dir: string, args: string[], what: string, timeoutMs?: number, net?: NodeJS.ProcessEnv) {
  const r = await git(dir, args, timeoutMs, net);
  if (r.code !== 0) throw new Error(`${what} failed: ${gitFailure(r, timeoutMs ?? 120_000)}`);
  return r.stdout;
}

/** git's "checked out elsewhere" error, as a plain sentence naming the other worktree. Exported for tests. */
export function explainCheckoutError(stderr: string, branch: string, nameOf: (path: string) => string | undefined = () => undefined): string | undefined {
  const m = /(?:already checked out at|already used by worktree at|is already checked out at)\s+'([^']+)'/.exec(stderr);
  if (!m) return undefined;
  const who = nameOf(m[1]);
  return `Branch ${branch} is checked out in another worktree${who ? ` (${who})` : ''} at ${m[1]}. Switch that one to another branch first; git does not allow one branch in two worktrees.`;
}

/**
 * Switch a working tree to `branch` safely (docs: the switch_branch tool):
 *   - refuse on uncommitted changes to tracked files (untracked files ride along, as git does);
 *   - push the current branch first if it has commits no remote has (never master/main/develop:
 *     those are refused, somebody decides that by hand);
 *   - fetch, then switch to the local branch (fast-forwarding it if it only lags its upstream), or
 *     track origin/<branch>, or create it from `createFrom` (default origin/master).
 * `lock` wraps the fetch (sandbox worktrees share the base clone's refs).
 */
export async function switchBranch(opts: {
  dir: string;
  branch: string;
  createFrom?: string;
  lock?: <T>(fn: () => Promise<T>) => Promise<T>;
  nameOf?: (path: string) => string | undefined;
  /** The push's and fetch's environment: the caller's person's GitHub token (w868); absent, the machine's own login. */
  env?: NodeJS.ProcessEnv;
  /**
   * Why the current branch must not be pushed now ("CI runs on owner/repo#n", server/savePushHold.ts ciPushHold, w5068):
   * its unpushed commits then go to the side branch ff-saved/<branch>-<sha> (savedBranch), so the run is not cancelled.
   */
  holdPush?: string;
  /**
   * w8403: added to the checkout's environment (the switch, its fast-forward, the CRLF restore): a slot repo's main-clone
   * LFS store (machine/slotRepo.ts storeLfsEnv), which its alternate hides from a worker's own git-lfs.
   */
  lfsEnv?: Record<string, string>;
}): Promise<SwitchResult> {
  const { dir, branch } = opts;
  const lock = opts.lock ?? (<T>(fn: () => Promise<T>) => fn());
  const notes: string[] = [];
  const co = (args: string[]) => git(dir, args, undefined, opts.lfsEnv);
  if ((await git(dir, ['check-ref-format', '--branch', branch])).code !== 0 || branch.startsWith('-')) throw new Error(`"${branch}" is not a valid branch name`);

  // Before the dirty check: a stale CRLF copy of a -text file whose stat changed reads as an uncommitted change (w1275).
  const restored = await restoreCommittedBytes(dir, co).catch(() => [] as string[]);
  // w6432: a lock a crashed git left fails the switch, and a status that must re-hash the LFS files (stale stat data, as a
  // dedup's new times left) takes minutes at 100% CPU: w6431's start in lothdesktop/slot1 timed out at 120 s.
  const unlocked = await clearStaleIndexLock(dir);
  if (unlocked) notes.push(unlocked);
  const st = parseStatus(await must(dir, ['status', '--porcelain=v2', '--branch'], 'git status', STATUS_TIMEOUT_MS));
  if (st.dirty) {
    const files = (await must(dir, ['status', '--porcelain'], 'git status')).split('\n').filter((l) => l && !l.startsWith('??'));
    throw new Error(`the working tree has ${st.dirty} uncommitted change(s) (${files.slice(0, 5).map((l) => l.slice(3)).join(', ')}${files.length > 5 ? ', …' : ''}). Commit or put them aside first; nothing was switched.`);
  }
  const from = st.branch;
  if (from === branch) return { from, to: branch, notes: [`already on ${branch}`] };
  // w6099: the switch pushes and fetches origin.
  const no = await guardRemote(async (a) => {
    const g = await git(dir, a);
    return g.code === 0 ? g.stdout : undefined;
  }, `the switch's push and fetch in ${dir}`);
  if (no) throw new Error(`${no}; nothing was switched`);

  // Commits on the current branch that no remote has would be stranded: push them first.
  if (from !== 'detached HEAD') {
    const unpushed = Number((await must(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes'], 'counting unpushed commits')).trim()) || 0;
    if (unpushed > 0) {
      if (SHARED.test(from)) throw new Error(`${from} has ${unpushed} commit(s) that are on no remote. Pushing ${from} is a decision for a person; push or move them yourself, then switch.`);
      if (opts.holdPush) {
        // w5068: a push to the branch cancels its pull request's CI run in progress (w5067: 6d6488f046 cancelled PR #4137's).
        // The commits go to a side branch: kept on origin, and the branch itself is pushed by its worker when CI is done.
        const side = savedBranch(from, (await must(dir, ['rev-parse', '--short=10', 'HEAD'], 'reading HEAD')).trim());
        await must(dir, ['push', 'origin', `HEAD:refs/heads/${side}`], `pushing ${from}'s commits to ${side} (${from} is not pushed while ${opts.holdPush})`, 5 * 60_000, { ...opts.env, ...guardedNetEnv() });
        notes.push(`${unpushed} unpushed commit(s) of ${from} were pushed to the side branch ${side}, not to ${from} (${opts.holdPush}: a push there would cancel the run, w5068); ${from} here is still ahead of origin`);
      } else {
        const pushed = await git(dir, ['push', '-u', 'origin', `${from}:${from}`], 5 * 60_000, { ...opts.env, ...guardedNetEnv() });
        if (pushed.code === 0) notes.push(`pushed ${unpushed} unpushed commit(s) of ${from} first`);
        else if (REJECTED.test(pushed.stderr)) {
          // w2079: another worker pushed the branch meanwhile (m5/slot3 kept 41 commits of a duplicate of w1903's worker on
          // w1903-station-stop-circuits, and every switch there was refused). The commits go to a backup branch of their own:
          // kept on origin, never merged into the owner's branch, and the switch goes on.
          const sha = (await must(dir, ['rev-parse', '--short=10', 'HEAD'], 'reading HEAD')).trim();
          const backup = backupBranch(from, sha);
          await must(dir, ['push', 'origin', `HEAD:refs/heads/${backup}`], `pushing ${from}'s commits to ${backup}`, 5 * 60_000, { ...opts.env, ...guardedNetEnv() });
          notes.push(`${from} on origin has commits this one lacks (another worker pushed it), so its ${unpushed} unpushed commit(s) were pushed to the backup branch ${backup}, not to ${from}`);
        } else throw new Error(`pushing ${from} failed: ${(pushed.stderr || pushed.stdout).trim().split('\n').slice(-3).join(' ')}`);
      }
    }
  }

  await lock(() => must(dir, ['fetch', '--prune', 'origin'], 'git fetch', 5 * 60_000, { ...opts.env, ...guardedNetEnv() }));
  const has = async (ref: string) => (await git(dir, ['show-ref', '--verify', '--quiet', ref])).code === 0;
  let r;
  if (await has(`refs/heads/${branch}`)) {
    r = await co(['switch', branch]);
    if (r.code === 0) {
      notes.push(`switched to ${branch}`);
      const ff = await co(['merge', '--ff-only', '@{u}']);
      if (ff.code === 0 && !/Already up to date/i.test(ff.stdout)) notes.push(`fast-forwarded ${branch} to its upstream`);
    }
  } else if (await has(`refs/remotes/origin/${branch}`)) {
    r = await co(['switch', '-c', branch, '--track', `origin/${branch}`]);
    if (r.code === 0) notes.push(`checked out ${branch} from origin`);
  } else {
    const base = opts.createFrom?.trim() || 'origin/master';
    if ((await git(dir, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])).code !== 0) throw new Error(`${branch} does not exist here or on origin, and ${base} (to create it from) is not a known commit`);
    r = await co(['switch', '-c', branch, '--no-track', base]);
    if (r.code === 0) notes.push(`created ${branch} from ${base}`);
  }
  if (r.code !== 0) {
    throw new Error(explainCheckoutError(r.stderr, branch, opts.nameOf) ?? `git switch failed: ${r.stderr.trim().split('\n').slice(-3).join(' ')}`);
  }
  // The new branch may bring the .gitattributes rule that makes them -text: a switch rewrites only files whose blob changed.
  restored.push(...(await restoreCommittedBytes(dir, co).catch(() => [] as string[])));
  if (restored.length) notes.push(`put back the committed bytes of ${restored.length} file(s) checked out with CRLF (${restored.slice(0, 3).join(', ')}${restored.length > 3 ? ', …' : ''})`);
  if (st.untracked) notes.push(`${st.untracked} untracked file(s) came along unchanged`);
  return { from, to: branch, notes };
}
