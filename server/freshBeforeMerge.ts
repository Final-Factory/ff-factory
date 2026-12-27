// w10154: pre-merge freshness check for merge-on-green PRs. Before FF Factory merges a green PR on a repo with
// `freshBeforeMerge: true` (Final-Factory/ffu), check whether the trunk moved in src/ (or Cargo.toml / FULL files)
// of a crate this PR also touches in src/ since the PR's green gate run started.
//
// Why (measured over 2026-12-18..22, 371 merges on Final-Factory/ffu):
// - 4 of 14 non-flaky main breaks (#2627+#2675, #2953+#2943, #2998+#2989, #2970+#2990) were clashes where a PR merged
//   on a green gate run made against an older main that later changed src/ in the same crate. 3 of 4 broke main
//   compilation and halted PR CI (~14.1 runner-h total).
// - When stale with overlapping src/ crates, FF Factory updates the PR branch with the trunk (`updateBranch`) and
//   keeps merge-on-green armed on the new head (`moveCiHead`). ffu's base-aware `green_reuse.py` then runs a fast
//   recheck: a test build with clippy of the crates both sides reach, then the overlapping crates' fast tests, no
//   crosscheck or lint. Measured (w10223, 148 rechecks, 12-23..24): median 10.0 min, mean 12.3, of which the build step
//   is 8.5 on average, since main's move nearly always recompiles ffu-sim (w11143, docs/ci-metrics.md).
// - Never blocks people's mass merges: merge-on-green only runs on automated worker PRs, and this check is skipped
//   while a mass-merge hold is active or after MAX_FRESH_RECHECKS automatic updates. Fails open on GitHub API errors.
import type { Runner } from './githubTokens.ts';
import { changedFiles, listRuns, prFacts, prHead, updateBranch, type RepoCi } from './repoCi.ts';

/** Default cap on automatic pre-merge branch updates per (request, PR) so busy traffic can never livelock a merge. */
export const MAX_FRESH_RECHECKS = 2;

/** Upper bound for live config `ciFreshRecheckMax` (0 disables automatic freshness rechecks; default 2). */
export const FRESH_RECHECK_MAX_LIMIT = 5;

/** w10758: parse live config `ciFreshRecheckMax` (integer 0..5; unset/invalid -> default 2). */
export function ciFreshRecheckMaxOf(v: unknown): number {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= FRESH_RECHECK_MAX_LIMIT) return v;
  return MAX_FRESH_RECHECKS;
}

const FULL_FILES = new Set([
  'Cargo.toml',
  'Cargo.lock',
  'rust-toolchain.toml',
  'tools/run_tests_parallel.py',
  'tools/check_temp_leaks.sh',
  'tools/sim_crates.py',
  '.github/workflows/ci.yml',
]);

const FULL_PREFIXES = ['.cargo/', 'tools/ci-runners/', '.github/actions/'];

/**
 * w10234: plain data lists under tools/ci-runners/ that do not change workspace compilation or crate APIs.
 * On 2026-12-22, PRs adding tests to test_suites.txt triggered "main moved in workspace/CI files" on 14 of 15
 * pre-merge freshness rechecks across unrelated PRs (including restarting ffu#3045 twice).
 */
const NON_FULL_FILES = new Set([
  'tools/ci-runners/test_suites.txt',
  'tools/ci-runners/test_timeouts.txt',
]);

/** Whether `f` is a workspace-wide / CI-definition file that reaches every crate (mirrors ffu gate_select.py). */
export function isFullFfuFile(f: string): boolean {
  const norm = f.replace(/\\/g, '/');
  if (NON_FULL_FILES.has(norm)) return false;
  if (FULL_FILES.has(norm) || norm === 'build.rs' || norm.endsWith('/build.rs')) return true;
  return FULL_PREFIXES.some((p) => norm.startsWith(p));
}

/**
 * Workspace crates whose `src/` or `Cargo.toml` changed. Every `ffu-sim` / `ffu-sim-*` crate maps to `'ffu-sim'`
 * because the sim crates act as one unit (ffu w8800, tools/sim_crates.py).
 */
export function ffuSrcCratesOf(files: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of files) {
    const f = raw.replace(/\\/g, '/');
    const m = /^crates\/([^/]+)\/(.+)$/.exec(f);
    if (!m) continue;
    const [, crate, rest] = m;
    if (rest.startsWith('src/') || rest === 'Cargo.toml') {
      out.add(crate === 'ffu-sim' || crate.startsWith('ffu-sim-') ? 'ffu-sim' : crate);
    }
  }
  return out;
}

/** Whether the PR's changed files and the trunk's changed files overlap in `src/` crates or touch a FULL file. */
export function hasCrateOverlap(
  prFiles: readonly string[],
  mainFiles: readonly string[],
): { overlap: boolean; crates: string[]; full: boolean } {
  const prFull = prFiles.some(isFullFfuFile);
  const mainFull = mainFiles.some(isFullFfuFile);
  const prSrc = ffuSrcCratesOf(prFiles);
  const mainSrc = ffuSrcCratesOf(mainFiles);
  if (prFull || mainFull) {
    return { overlap: true, crates: [...new Set([...prSrc, ...mainSrc])].sort(), full: true };
  }
  const common = [...prSrc].filter((c) => mainSrc.has(c)).sort();
  return { overlap: common.length > 0, crates: common, full: false };
}

export type FreshCheckResult =
  | { action: 'merge'; why?: string }
  | { action: 'recheck'; newHead: string; crates: string[]; why: string }
  | { action: 'conflict'; why: string };

/** Read-only freshness assessment (does not call updateBranch). */
export type FreshAssessResult =
  | { action: 'merge'; why?: string }
  | { action: 'stale'; baseMain: string; tipMain: string; crates: string[]; files: string[]; full: boolean; why: string };

interface GhCommitLite {
  sha?: string;
  parents?: { sha?: string }[];
}

/**
 * w10234: walk the first-parent chain of `commits` (newest first, as returned by GitHub's `/commits?sha=trunk&since=...`)
 * so a merged feature branch's older parent never pulls hours of unrelated trunk history into `changedFiles(base, tip)`.
 * `merges` counts the merge commits among its `count` commits (w11697).
 */
export function firstParentRange(commits: readonly GhCommitLite[]): { base?: string; tip?: string; count: number; merges: number } {
  const tip = commits[0]?.sha;
  if (!tip) return { count: 0, merges: 0 };
  const bySha = new Map<string, GhCommitLite>();
  for (const c of commits) if (c.sha) bySha.set(c.sha, c);
  let cur: GhCommitLite | undefined = commits[0];
  let count = 0;
  let merges = 0;
  const seen = new Set<string>();
  while (cur?.sha && !seen.has(cur.sha)) {
    seen.add(cur.sha);
    count++;
    if ((cur.parents?.length ?? 0) > 1) merges++;
    const p0 = cur.parents?.[0]?.sha;
    if (!p0) return { tip, count, merges };
    const next = bySha.get(p0);
    if (!next) return { base: p0, tip, count, merges };
    cur = next;
  }
  return { base: cur?.parents?.[0]?.sha, tip, count, merges };
}

/** The trunk's first-parent range since `head`'s green gate run was created (count 0: it has not moved); `unread`: why it could not be read. */
export async function trunkSinceGreen(
  gh: Runner,
  c: RepoCi,
  head: string,
): Promise<{ base?: string; tip?: string; count: number; merges: number; since: string } | { unread: string; detail: string }> {
  // 1. Find the green gate run for this exact head commit to know when GitHub built its merge with trunk.
  // w10758: filter by head_sha when a full 40-char SHA is known so busy PR bursts (>20 green runs) cannot push this
  // PR's green run off page 1 and cause a silent fail-open.
  const runs = await listRuns(gh, c, c.gateWorkflow, {
    event: 'pull_request',
    status: 'success',
    ...(head.length === 40 ? { head_sha: head } : {}),
    per_page: 20,
  });
  const green = runs.find(
    (r) => r.head_sha && (r.head_sha.toLowerCase().startsWith(head.toLowerCase()) || head.toLowerCase().startsWith(r.head_sha.toLowerCase())),
  );
  if (!green?.created_at) return { unread: 'no green gate run timestamp read', detail: `${runs.length} run(s) checked` };

  // 2. Check if trunk moved since the green gate run started.
  // w10758: per_page=100 so non-first-parent commits from merged PR branches do not push the first-parent base off page 1.
  const commitsRes = await gh('gh', [
    'api',
    `repos/${c.repo}/commits?sha=${encodeURIComponent(c.trunk)}&since=${encodeURIComponent(green.created_at)}&per_page=100`,
  ]);
  if (commitsRes.code !== 0) return { unread: 'trunk commits unreadable', detail: `exit ${commitsRes.code}` };
  return { ...firstParentRange(JSON.parse(commitsRes.stdout) as GhCommitLite[]), since: green.created_at };
}

/**
 * w10758: read-only check whether `pr` at `head` is stale against `c.trunk` in overlapping `src/` crates since its
 * green gate run. Does not call `updateBranch`. Fails open (`{ action: 'merge' }`) on API errors.
 */
export async function assessPreMergeFreshness(
  gh: Runner,
  c: RepoCi,
  pr: number,
  head: string,
): Promise<FreshAssessResult> {
  try {
    const since = await trunkSinceGreen(gh, c, head);
    if ('unread' in since) {
      console.warn(`fresh before merge (assess): ${c.repo}#${pr} @ ${head.slice(0, 10)}: ${since.unread} (fail open; ${since.detail})`);
      return { action: 'merge', why: `${since.unread} (fail open)` };
    }
    const { base, tip, count } = since;
    if (!count) return { action: 'merge', why: `${c.trunk} has not moved since gate started` };
    if (!tip || !base || tip === base) return { action: 'merge', why: `${c.trunk} base/tip unchanged` };

    // 3. Compare files changed on trunk vs files changed by this PR.
    const [mainFiles, facts] = await Promise.all([changedFiles(gh, c, base, tip), prFacts(gh, c, pr)]);
    const { overlap, crates, full } = hasCrateOverlap(facts.files, mainFiles);
    if (!overlap) {
      return { action: 'merge', why: `${c.trunk} moved (${count} commit(s)) only in unrelated crates` };
    }
    return {
      action: 'stale',
      baseMain: base,
      tipMain: tip,
      crates,
      files: facts.files,
      full,
      why: `${c.trunk} moved in ${full ? 'workspace/CI files' : crates.join(', ')} (${count} commit(s) since ${since.since.slice(11, 16)}Z)`,
    };
  } catch (e) {
    console.warn(`fresh before merge (assess): ${c.repo}#${pr}: ${(e as Error).message} (fail open)`);
    return { action: 'merge', why: 'freshness check errored (fail open)' };
  }
}

/** Merges the trunk into `pr` (GitHub's "Update branch") for one more gate run on its new head. `moved`: what moved on the trunk, for a conflict's words. */
export async function mergeTrunkIn(
  gh: Runner,
  c: RepoCi,
  pr: number,
  head: string,
  stale: { crates: string[]; why: string; moved: string },
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<FreshCheckResult> {
  const upd = await updateBranch(gh, c, pr, head);
  if (upd === 'conflict') {
    return {
      action: 'conflict',
      why: `${c.trunk} moved in ${stale.moved} since the green gate and merging ${c.trunk} into #${pr} conflicts`,
    };
  }
  // PUT /pulls/{pr}/update-branch is asynchronous (202 Accepted): GitHub typically creates the merge commit 1-5 s
  // after returning. Poll prHead briefly so we see the new head instead of falling through to merge on the old head
  // (which fails with "Head branch was modified", seen live on Final-Factory/ffu#3007).
  let after = await prHead(gh, c, pr);
  for (let i = 0; i < 6 && (!after.head || after.head.toLowerCase() === head.toLowerCase()); i++) {
    await sleep(1500);
    after = await prHead(gh, c, pr);
  }
  if (!after.head || after.head.toLowerCase() === head.toLowerCase()) {
    console.warn(`fresh before merge: ${c.repo}#${pr}: update-branch returned ok but head stayed ${head.slice(0, 10)} after retries`);
    return { action: 'merge', why: 'update-branch did not advance PR head (already up to date)' };
  }
  return {
    action: 'recheck',
    newHead: after.head,
    crates: stale.crates,
    why: stale.why,
  };
}

/**
 * Checks whether `pr` at `head` is stale against `c.trunk` in overlapping `src/` crates since its green gate run.
 * If stale, merges the trunk into the PR branch (`updateBranch`) and returns the new head so the caller can wait
 * for the fast incremental recheck instead of merging blindly. Fails open (`{ action: 'merge' }`) on API errors.
 */
export async function checkPreMergeFreshness(
  gh: Runner,
  c: RepoCi,
  pr: number,
  head: string,
  sleep?: (ms: number) => Promise<void>,
): Promise<FreshCheckResult> {
  try {
    const assessed = await assessPreMergeFreshness(gh, c, pr, head);
    if (assessed.action === 'merge') return assessed;
    const { crates, full, why } = assessed;

    // 4. Stale in overlapping src/ crates: merge trunk into PR branch so CI runs the fast recheck.
    return await mergeTrunkIn(gh, c, pr, head, { crates, why, moved: full ? 'workspace/CI files' : crates.join(', ') }, sleep);
  } catch (e) {
    console.warn(`fresh before merge: ${c.repo}#${pr}: ${(e as Error).message} (fail open)`);
    return { action: 'merge', why: 'freshness check errored (fail open)' };
  }
}
