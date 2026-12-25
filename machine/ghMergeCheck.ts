// w10758: a worker's gh merge asks the portal first, through its machine's daemon (`gh/merge`), and is refused while the pull
// request is held for a pair test (server/groupedRecheck.ts): FF Factory merges it itself when that ends. On 2026-12-24
// 23:34Z a worker resumed by an update's restart merged ffu#3453 by hand 14 min into its pair's run, so main got a commit no
// check had run on. The gh shim (machine/ghApp.ts) runs this before every gh, so it covers `gh pr merge`, the API's merge,
// `ff-pr merge` and any script that calls gh.
import { spawnSync } from 'node:child_process';
import { repoCi } from '../server/repoCi.ts';
import { ghMergeOf, type GhMerge } from '../shared/ghMerge.ts';
import { ghRepoOf, gitRemoteRepo } from '../shared/githubAppRoute.ts';
import { rpcAvailable, rpcCall, RpcRefused } from './daemonRpc.ts';

/** How long a merge waits for a portal that does not answer (a restart takes under a minute); the Bash tool stops at 120 s. */
export const MERGE_CHECK_WAIT_MS = 90_000;
const RETRY_MS = 5_000;

export interface MergeCheckDeps {
  ask: (body: Record<string, unknown>) => Promise<{ refuse?: string }>;
  /** `git config` remotes of the folder gh runs in, for a command that names no repository. */
  remotes: () => string;
  /** The number and head of the pull request `gh pr merge` would pick for a branch, or for the checkout's own. */
  resolve: (selector: string | undefined, repo: string | undefined) => { pr: number; head?: string } | undefined;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export function realMergeCheckDeps(gh: string, env: NodeJS.ProcessEnv, remotes: () => string): MergeCheckDeps {
  return {
    ask: (b) => rpcCall('gh/merge', b, env, 15_000),
    remotes,
    resolve: (selector, repo) => {
      const r = spawnSync(gh, ['pr', 'view', ...(selector ? [selector] : []), ...(repo ? ['-R', repo] : []), '--json', 'number,headRefOid'], { env, encoding: 'utf8', windowsHide: true, timeout: 20_000 });
      try {
        const j = JSON.parse(r.stdout) as { number?: number; headRefOid?: string };
        return j.number ? { pr: j.number, head: j.headRefOid } : undefined;
      } catch {
        return undefined;
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

/** The daemon passes the portal's refusal and a lost link on alike; only a lost link is worth asking again. */
const portalAway = (e: unknown) => !(e instanceof RpcRefused) || /unreachable|did not answer|link to the portal dropped/i.test(e.message);

/**
 * Why this gh command must not run, or undefined. A merge in a repository FF Factory runs no CI for, a run with no daemon to
 * ask and a portal that answers without knowing the question all pass. A portal that stays away does not: its restarts are
 * when a worker is resumed beside a running pair.
 */
export async function mergeRefusal(args: readonly string[], env: NodeJS.ProcessEnv, d: MergeCheckDeps): Promise<string | undefined> {
  const m: GhMerge | undefined = ghMergeOf(args);
  if (!m || env.FF_GH_THROTTLED || !rpcAvailable(env)) return undefined;
  // `gh api repos/{owner}/{repo}/…`: gh fills the braces from the folder's remotes.
  const named = ghRepoOf(args, env);
  const repo = named && !named.includes('{') ? named : gitRemoteRepo(d.remotes());
  if (!m.graphql && !repoCi(repo)) return undefined;
  const found = m.graphql || m.pr ? m : d.resolve(m.selector, repo);
  // gh finds no such pull request either, so its own error is the answer.
  if (!found) return undefined;
  const head = m.head ?? found.head;
  const body = { ...(repo ? { repo } : {}), ...(found.pr ? { pr: found.pr } : {}), ...(head ? { head } : {}), ...(m.graphql ? { graphql: true } : {}) };
  const start = d.now();
  for (;;) {
    try {
      return (await d.ask(body)).refuse;
    } catch (e) {
      if (!portalAway(e)) return undefined;
      if (d.now() - start + RETRY_MS > MERGE_CHECK_WAIT_MS)
        return `FF Factory's portal did not answer for ${Math.round((d.now() - start) / 1000)} s, so it is not known whether a pair test holds this pull request (w10758). Nothing was merged. Run the same command again in a few minutes.`;
      await d.sleep(RETRY_MS);
    }
  }
}
