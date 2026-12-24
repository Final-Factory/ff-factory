// Which merges main has been tested with yet (w10994): a merge no finished full run holds can still turn main red, so a break
// rate over all merges reads too low while a batch is running. The collector keeps main's commits with their parents
// (ci_main_commits), so the scoreboard decides by ancestry from its own database and asks GitHub nothing.
import type { CiWindowSnapshot, MergeCoverage } from '../shared/ciMetrics.ts';
import { FFU_REPO, mainBranchOf, type ReadRows, type Row } from './testHistory.ts';

/** The workflow that runs a repository's whole suite on main. ffu's mainhash.yml is a main batch by reason, but only compares hashes. */
export function fullRunWorkflowOf(repo: string): string {
  return repo === FFU_REPO ? 'ci.yml' : 'master-batch.yml';
}

/**
 * The least runner time of a run that tested anything. The same workflow also ends green when it decides there is nothing to
 * run: those took 19 to 121 runner-seconds and real batches 1,224 and more (both repositories, 2026-12-10 to 12-24).
 */
export const FULL_RUN_MIN_RUNNER_S = 600;

/** The finished full runs of main as `r`: args repo, created since, branch, workflow. A cancelled run finished nothing. */
export const FULL_RUNS_WHERE = `r.repo = ? AND r.reason = 'main-batch' AND r.created_at >= ? AND r.branch = ? AND r.workflow = ?
  AND r.conclusion IN ('success', 'failure', 'timed_out') AND r.completed_at IS NOT NULL AND r.runner_s >= ${FULL_RUN_MIN_RUNNER_S}`;
export const fullRunArgs = (repo: string, sinceIso: string) => [repo, sinceIso, mainBranchOf(repo), fullRunWorkflowOf(repo)] as const;

export interface MainCommit {
  sha: string;
  parents: string[];
  /** Its committer date. */
  at: string;
}

const MIN_MS = 60_000;

/** For each commit that a finished full run holds, when the first such run finished. `runs` in the order they finished. */
export function coveredAt(runs: readonly { sha: string; completedAt: string }[], parentsOf: ReadonlyMap<string, readonly string[]>): Map<string, string> {
  const at = new Map<string, string>();
  for (const run of runs) {
    const next = parentsOf.has(run.sha) ? [run.sha] : [];
    for (let sha = next.pop(); sha !== undefined; sha = next.pop()) {
      if (at.has(sha)) continue; // an earlier run holds it, and so all its ancestors
      at.set(sha, run.completedAt);
      next.push(...(parentsOf.get(sha) ?? []));
    }
  }
  return at;
}

export type CoverageOf = (w: CiWindowSnapshot) => MergeCoverage;

/** Reads what covers the merges since `sinceIso`, as known at `untilIso`; the answer gives any window in between its figures. */
export async function mergeCoverageReader(
  read: ReadRows,
  repo: string,
  sinceIso: string,
  untilIso: string,
  percentile: (values: readonly number[], p: number) => number | null,
): Promise<CoverageOf> {
  const [runRows, commitRows, prRows] = await Promise.all([
    read(
      `SELECT r.sha, r.completed_at, EXISTS(SELECT 1 FROM ci_main_commits c WHERE c.repo = r.repo AND c.sha = r.sha) AS known
         FROM ci_runs r WHERE ${FULL_RUNS_WHERE} AND r.completed_at <= ? ORDER BY r.completed_at`,
      ...fullRunArgs(repo, sinceIso),
      untilIso,
    ),
    // Every commit between a merge and a later head of main is newer than the merge, but for a clock's skew.
    read('SELECT sha, parents FROM ci_main_commits WHERE repo = ? AND at >= ?', repo, new Date(Date.parse(sinceIso) - 60 * MIN_MS).toISOString()),
    read('SELECT merge_sha, merged_at FROM ci_prs WHERE repo = ? AND merged_at >= ? AND merged_at < ? AND coalesce(base, ?) = ?', repo, sinceIso, untilIso, mainBranchOf(repo), mainBranchOf(repo)),
  ]);
  const parentsOf = new Map(commitRows.map((c: Row) => [String(c.sha), String(c.parents).split(' ').filter(Boolean)] as const));
  const covered = coveredAt(runRows.map((r) => ({ sha: String(r.sha), completedAt: String(r.completed_at) })), parentsOf);
  const unreadRuns = runRows.filter((r) => !r.known).length;
  const untilMs = Date.parse(untilIso);
  return (w) => {
    const from = Date.parse(w.since);
    const to = Date.parse(w.until);
    const waits: number[] = [];
    let merges = 0;
    let oldest: { at: string; ms: number } | undefined;
    for (const p of prRows) {
      const ms = Date.parse(String(p.merged_at));
      if (!(ms >= from && ms < to)) continue;
      merges++;
      const at = covered.get(String(p.merge_sha));
      if (at !== undefined) waits.push((Date.parse(at) - ms) / MIN_MS);
      else if (!oldest || ms < oldest.ms) oldest = { at: String(p.merged_at), ms };
    }
    const pct = (n: number) => (waits.length ? Math.round((n / waits.length) * 10_000) / 100 : null);
    const min = (n: number | null) => (n === null ? null : Math.round(n));
    return {
      merges,
      coveredMerges: waits.length,
      uncoveredMerges: merges - waits.length,
      breaksPerCoveredMergePct: pct(w.mainHealth.breaks),
      mergeBreaksPerCoveredMergePct: pct(w.mainHealth.mergeBreaks),
      oldestUncoveredAt: oldest?.at ?? null,
      oldestUncoveredAgeMin: oldest ? min((untilMs - oldest.ms) / MIN_MS) : null,
      mergeToCoveredMin: { p50: min(percentile(waits, 50)), p90: min(percentile(waits, 90)) },
      unreadRuns,
    };
  };
}

/** Commits of one read of GitHub's list (100 a page): 7 pages held a day of ffu's main, so this is the first fill of 10 days and more. */
export const MAIN_COMMIT_PAGES_MAX = 80;

/**
 * Main's commits from `head` back to one already kept, or to `cutoffIso`, along the first parents: main's own line. The
 * caller stores them all at once, so a kept commit always has its line behind it.
 */
export async function readMainCommits(
  head: string,
  cutoffIso: string,
  page: (n: number) => Promise<MainCommit[]>,
  kept: (sha: string) => boolean,
): Promise<{ commits: MainCommit[]; complete: boolean }> {
  const got = new Map<string, MainCommit>();
  let at = head;
  for (let n = 1; n <= MAIN_COMMIT_PAGES_MAX; n++) {
    const list = await page(n);
    for (const c of list) got.set(c.sha, c);
    for (let c = got.get(at); c; c = got.get(at)) {
      if (Date.parse(c.at) < Date.parse(cutoffIso) || !c.parents.length) return { commits: [...got.values()], complete: true };
      at = c.parents[0]!;
      if (kept(at)) return { commits: [...got.values()], complete: true };
    }
    if (list.length < 100) return { commits: [...got.values()], complete: true };
  }
  return { commits: [...got.values()], complete: false };
}
