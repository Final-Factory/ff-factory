// Derived CI metrics engine & scoreboard (w10240): computes main health (breaks/merged PR, break->detect->fix,
// hours red, 4-class break causes), cost (runner-hours/merged PR by job/step/reason, wasted hours, cache hit rate),
// speed (PR opened->merged median/p90 split into runner wait, held back, build, tests, reruns, red-main wait), agent time
// (turns & tokens from SpendStore), daily trends, markers, and before/after comparisons for any date or PR.
// All database reads run off the loop: a scoreboard's in one thread of its own (TestHistory.reader), others by allApart.
import type { SpendStore } from './spend.ts';
import {
  activeCiMetrics,
  CI_METRICS,
  formatMetricValue,
  MAIN_BREAK_CAUSE_LABEL,
  MAIN_BREAK_CAUSES,
  MERGE_BREAK_CAUSES,
  metricChangeState,
  retiredCiMetrics,
  type BacklogThroughputRow,
  type CiDailyPoint,
  type CiMarker,
  type CiScoreboardReply,
  type CiWindowSnapshot,
  type CostCauseRow,
  type MainBreakCause,
  coverageText,
  type MainBreakSummary,
  type SpeedBreakdown,
  mainRunText,
} from '../shared/ciMetrics.ts';
import { allTokens } from '../shared/spend.ts';
import { readMainRun } from './linuxGpuRun.ts';
import { deriveMainBreaks } from './mainBreaks.ts';
import { mergeCoverageReader } from './mergeCoverage.ts';
import type { ReadRows, Row, TestHistory } from './testHistory.ts';

export { classifyBreakCause, deriveMainBreaks } from './mainBreaks.ts';

const DAY_MS = 86_400_000;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Nearest-rank percentile (p in 0..100) over a list of finite numbers. */
export function percentile(values: readonly number[], p: number): number | null {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  if (sorted.length === 1) return round1(sorted[0]!);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return round1(sorted[lo]!);
  const frac = idx - lo;
  return round1(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac);
}

export function meanOf(values: readonly number[]): number | null {
  const valid = values.filter(Number.isFinite);
  if (!valid.length) return null;
  return round1(valid.reduce((s, v) => s + v, 0) / valid.length);
}

/** Overlap in ms between [aStart, aEnd] and a list of [startMs, endMs] intervals. */
function overlapMs(aStart: number, aEnd: number, intervals: readonly { startMs: number; endMs: number }[]): number {
  if (aEnd <= aStart) return 0;
  let total = 0;
  for (const iv of intervals) {
    const s = Math.max(aStart, iv.startMs);
    const e = Math.min(aEnd, iv.endMs);
    if (e > s) total += e - s;
  }
  return total;
}

/** A gate run of a pull request, as heldBackMs reads it. */
export interface GateSpan {
  attempt: number;
  conclusion: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/**
 * How long a pull request had no gate going after one was cancelled, up to its merge (w10941). The CI queue holds a
 * pull request back by cancelling its fresh run and starting another hours later, so neither run's own queue time shows
 * the wait. A run replaced by a newer push adds nothing: the newer run is already there when the old one ends.
 */
export function heldBackMs(runs: GateSpan[], mergedMs: number): number {
  const spans = runs.map((r) => ({
    cancelled: r.conclusion === 'cancelled',
    // A re-run keeps its first attempt's created_at.
    fromMs: Date.parse(r.attempt > 1 && r.startedAt ? r.startedAt : r.createdAt),
    toMs: r.completedAt ? Date.parse(r.completedAt) : Infinity,
  }));
  let total = 0;
  spans.forEach((s, i) => {
    if (!s.cancelled || !(s.toMs < mergedMs)) return;
    const covered = spans.some((o, k) => k !== i && o.fromMs <= s.toMs && (o.toMs > s.toMs || (o.toMs === s.toMs && k > i)));
    if (covered) return;
    const next = Math.min(mergedMs, ...spans.filter((o) => o.fromMs > s.toMs).map((o) => o.fromMs));
    total += next - s.toMs;
  });
  return total;
}

/** Compute the full derived CiWindowSnapshot for one repo and time window [sinceIso, untilIso). */
export async function deriveWindowSnapshot(
  h: TestHistory,
  opts: {
    repo: string;
    sinceIso: string;
    untilIso: string;
    spend?: Pick<SpendStore, 'request'>;
    read?: ReadRows;
  },
): Promise<{ snapshot: CiWindowSnapshot; breaks: MainBreakSummary[] }> {
  const read: ReadRows = opts.read ?? ((sql, ...args) => h.allApart(sql, ...args));
  const { repo, sinceIso, untilIso } = opts;
  const days = Math.max(0.01, (Date.parse(untilIso) - Date.parse(sinceIso)) / DAY_MS);

  // 1. Main breaks & red intervals
  const { breaks, redIntervals, redMainRunnerHours, cancelledRedMainRunnerS } = await deriveMainBreaks(h, repo, sinceIso, untilIso, read);

  // 2. Merged PRs in window
  const prRows = await read(
    `SELECT pr, request, created_at, merged_at FROM ci_prs
      WHERE repo = ? AND merged_at IS NOT NULL AND merged_at >= ? AND merged_at < ?
      ORDER BY merged_at ASC`,
    repo,
    sinceIso,
    untilIso,
  );
  const mergedPrs = prRows.length;

  // 3. All CI runs in window (chronological so repeat/rerun classification sees prior attempts in order)
  const runRows = await read(
    `SELECT run_id, attempt, workflow, reason, pr, sha, conclusion, created_at, started_at, completed_at,
            coalesce(queue_s, 0) AS queue_s, coalesce(run_s, 0) AS run_s, coalesce(runner_s, 0) AS runner_s
       FROM ci_runs
      WHERE repo = ? AND created_at >= ? AND created_at < ?
      ORDER BY created_at ASC, run_id ASC, attempt ASC`,
    repo,
    sinceIso,
    untilIso,
  );

  let totalRunnerS = 0;
  const byReason: Record<string, { runs: number; runnerHours: number }> = {};
  let cancelledS = 0;
  let repeatsS = 0;
  let rerunAfterFailOrCancelS = 0;
  let rerunAfterNeverStartedS = 0;
  const seenPrShaWf = new Map<string, { hadGreen: boolean; lastStartedAt: string | null; lastRunnerS: number }>();

  for (const r of runRows) {
    const rs = Number(r.runner_s ?? 0);
    const reason = String(r.reason ?? 'other');
    const conc = String(r.conclusion ?? '');
    const wf = String(r.workflow ?? '');
    const startedAt = (r.started_at as string | null) ?? null;
    totalRunnerS += rs;
    const entry = byReason[reason] ?? { runs: 0, runnerHours: 0 };
    entry.runs++;
    entry.runnerHours = round2(entry.runnerHours + rs / 3600);
    byReason[reason] = entry;

    if (conc === 'cancelled') cancelledS += rs;
    const pr = r.pr === null ? null : Number(r.pr);
    const sha = r.sha as string | null;
    if (pr && sha && (reason === 'pr-gate' || reason === 'recheck')) {
      const k = `${pr}:${sha}:${wf}`;
      const prev = seenPrShaWf.get(k);
      const attempt = Number(r.attempt ?? 1);
      if (prev) {
        if (prev.hadGreen) {
          // (a) Same workflow run again after a green run of the same commit = waste
          repeatsS += rs;
        } else if (!prev.lastStartedAt || prev.lastRunnerS <= 0) {
          // (c) Re-run of an attempt that never started on a runner (shown apart, outside waste)
          rerunAfterNeverStartedS += rs;
        } else {
          // (b) Re-run after a failed or cancelled attempt that ran (shown apart, outside waste)
          rerunAfterFailOrCancelS += rs;
        }
      } else if (attempt > 1) {
        // Prior attempt not in window/DB (e.g. backfill of a re-run): keep outside waste
        rerunAfterFailOrCancelS += rs;
      }
      seenPrShaWf.set(k, {
        hadGreen: (prev?.hadGreen ?? false) || conc === 'success',
        lastStartedAt: startedAt,
        lastRunnerS: rs,
      });
    }
  }

  // The joins below name their index and start from the window's runs (w10318): the database keeps no planner statistics, and
  // without them SQLite read every job of the repository again for each run in the window (2 s a window on 65,000 jobs).
  // 4. Jobs by name
  const jobAgg = await read(
    `SELECT j.name, count(*) AS runs, sum(coalesce(j.run_s, 0)) AS run_s
       FROM ci_runs r CROSS JOIN ci_jobs j INDEXED BY ci_jobs_run ON j.repo = r.repo AND j.run_id = r.run_id AND j.attempt = r.attempt
      WHERE r.repo = ? AND r.created_at >= ? AND r.created_at < ? AND coalesce(j.run_s, 0) > 0
      GROUP BY j.name ORDER BY run_s DESC, j.name DESC LIMIT 15`,
    repo,
    sinceIso,
    untilIso,
  );
  const byJob = jobAgg.map((j) => ({
    job: String(j.name),
    runs: Number(j.runs),
    runnerHours: round2(Number(j.run_s ?? 0) / 3600),
  }));

  // Green marks (w10400): of the finished runs whose change had already passed, how many found its mark. Any value in
  // cache_hit means found: rows from before w10400 hold 0 for a mark restored by key prefix, which is how all of them are.
  const markAgg = await read(
    `SELECT sum(restored) AS hits, sum(CASE WHEN restored = 0 AND prior = 1 THEN 1 ELSE 0 END) AS misses FROM (
       SELECT EXISTS (SELECT 1 FROM ci_jobs j INDEXED BY ci_jobs_run
                       WHERE j.repo = r.repo AND j.run_id = r.run_id AND j.attempt = r.attempt AND j.cache_hit IS NOT NULL) AS restored,
              EXISTS (SELECT 1 FROM ci_runs p INDEXED BY ci_runs_pr
                       WHERE p.repo = r.repo AND p.pr = r.pr AND p.green_key = r.green_key AND p.conclusion = 'success'
                         AND p.created_at < r.created_at) AS prior
         FROM ci_runs r INDEXED BY ci_runs_created
        WHERE r.repo = ? AND r.created_at >= ? AND r.created_at < ? AND r.green_key IS NOT NULL
          AND r.conclusion IN ('success', 'failure'))`,
    repo,
    sinceIso,
    untilIso,
  );
  const greenHits = Number(markAgg[0]?.hits ?? 0);
  const greenMisses = Number(markAgg[0]?.misses ?? 0);
  const greenTotal = greenHits + greenMisses;
  const greenCacheHitPct = greenTotal > 0 ? round1((100 * greenHits) / greenTotal) : null;

  // 5. Steps by category
  const stepAgg = await read(
    `SELECT s.category, sum(coalesce(s.run_s, 0)) AS run_s
       FROM ci_runs r CROSS JOIN ci_steps s INDEXED BY ci_steps_run ON s.repo = r.repo AND s.run_id = r.run_id AND s.attempt = r.attempt
      WHERE r.repo = ? AND r.created_at >= ? AND r.created_at < ?
      GROUP BY s.category ORDER BY run_s DESC, s.category`,
    repo,
    sinceIso,
    untilIso,
  );
  const totalStepS = stepAgg.reduce((s, x) => s + Number(x.run_s ?? 0), 0);
  const byStepCategory: Record<string, { runnerHours: number; sharePct: number }> = {};
  for (const s of stepAgg) {
    const sec = Number(s.run_s ?? 0);
    byStepCategory[String(s.category)] = {
      runnerHours: round2(sec / 3600),
      sharePct: totalStepS > 0 ? round1((100 * sec) / totalStepS) : 0,
    };
  }

  // 6. Flaky reruns & broken-main PR failures (joining ci_runs with test-history failures)
  const failedPrRuns = await read(
    `SELECT cr.run_id, cr.runner_s,
            sum(CASE WHEN f.label = 'fp' THEN 1 ELSE 0 END) AS fp_n,
            count(f.id) AS fail_n
       FROM ci_runs cr
       JOIN runs tr ON tr.ci_run = cr.run_id AND coalesce(tr.repo, ?) = cr.repo
       JOIN failures f ON f.run_id = tr.id
      WHERE cr.repo = ? AND cr.created_at >= ? AND cr.created_at < ?
        AND cr.reason IN ('pr-gate', 'recheck') AND cr.conclusion = 'failure'
      GROUP BY cr.run_id`,
    repo,
    repo,
    sinceIso,
    untilIso,
  );
  let flakyRerunsS = 0;
  for (const fr of failedPrRuns) {
    if (Number(fr.fail_n) > 0 && Number(fr.fp_n) === Number(fr.fail_n)) flakyRerunsS += Number(fr.runner_s ?? 0);
  }
  const brokenTests = new Set(breaks.map((b) => b.test).filter((t): t is string => !!t));
  let brokenMainFailsS = 0;
  if (brokenTests.size > 0) {
    const prFailTests = await read(
      `SELECT cr.run_id, cr.runner_s, t.name
         FROM ci_runs cr
         JOIN runs tr ON tr.ci_run = cr.run_id AND coalesce(tr.repo, ?) = cr.repo
         JOIN failures f ON f.run_id = tr.id
         JOIN tests t ON t.id = f.test_id
        WHERE cr.repo = ? AND cr.created_at >= ? AND cr.created_at < ?
          AND cr.reason IN ('pr-gate', 'recheck') AND cr.conclusion = 'failure'
        ORDER BY cr.run_id, cr.attempt`,
      repo,
      repo,
      sinceIso,
      untilIso,
    );
    const byRun = new Map<number, { runnerS: number; tests: string[] }>();
    for (const r of prFailTests) {
      const id = Number(r.run_id);
      const e = byRun.get(id) ?? { runnerS: Number(r.runner_s ?? 0), tests: [] };
      e.tests.push(String(r.name));
      byRun.set(id, e);
    }
    for (const e of byRun.values()) {
      if (e.tests.length > 0 && e.tests.every((t) => brokenTests.has(t))) brokenMainFailsS += e.runnerS;
    }
  }

  // 7. Speed: PR opened -> merged and its breakdown per merged PR
  const openedToMerged: number[] = [];
  const runnerWaits: number[] = [];
  const heldBacks: number[] = [];
  const builds: number[] = [];
  const testsArr: number[] = [];
  const rerunsArr: number[] = [];
  const redWaits: number[] = [];

  if (mergedPrs > 0) {
    const mergedHere = prRows.map((p) => Number(p.pr)).join(',');
    // Fetch all PR runs and step category sums for these PRs (look back 14 days before window start for PRs opened earlier)
    const prRunSince = new Date(Date.parse(sinceIso) - 14 * DAY_MS).toISOString();
    const prRuns = await read(
      `SELECT pr, run_id, attempt, reason, conclusion, created_at, started_at, completed_at,
              coalesce(queue_s, 0) AS queue_s, coalesce(run_s, 0) AS run_s
         FROM ci_runs INDEXED BY ci_runs_created
        WHERE repo = ? AND pr IN (${mergedHere}) AND reason IN ('pr-gate', 'recheck') AND created_at >= ? AND created_at < ?
        ORDER BY created_at ASC, run_id ASC, attempt ASC`,
      repo,
      prRunSince,
      untilIso,
    );
    const runsByPr = new Map<number, Row[]>();
    for (const r of prRuns) {
      const pr = Number(r.pr);
      const list = runsByPr.get(pr) ?? [];
      list.push(r);
      runsByPr.set(pr, list);
    }
    const prStepRows = await read(
      `SELECT r.pr, s.category, sum(coalesce(s.run_s, 0)) AS run_s
         FROM ci_runs r INDEXED BY ci_runs_created
         CROSS JOIN ci_steps s INDEXED BY ci_steps_run ON s.repo = r.repo AND s.run_id = r.run_id AND s.attempt = r.attempt
        WHERE r.repo = ? AND r.pr IN (${mergedHere}) AND r.reason IN ('pr-gate', 'recheck') AND r.created_at >= ? AND r.created_at < ?
        GROUP BY r.pr, s.category`,
      repo,
      prRunSince,
      untilIso,
    );
    const stepsByPr = new Map<number, { buildS: number; testS: number }>();
    for (const s of prStepRows) {
      const pr = Number(s.pr);
      const e = stepsByPr.get(pr) ?? { buildS: 0, testS: 0 };
      const cat = String(s.category);
      if (cat === 'setup' || cat === 'checkout' || cat === 'cache' || cat === 'compile') e.buildS += Number(s.run_s ?? 0);
      else if (cat === 'test' || cat === 'inherited' || cat === 'upload' || cat === 'cleanup') e.testS += Number(s.run_s ?? 0);
      stepsByPr.set(pr, e);
    }

    for (const p of prRows) {
      const pr = Number(p.pr);
      const createdMs = Date.parse(String(p.created_at));
      const mergedMs = Date.parse(String(p.merged_at));
      if (Number.isFinite(createdMs) && Number.isFinite(mergedMs) && mergedMs >= createdMs) {
        openedToMerged.push((mergedMs - createdMs) / 60_000);
      }
      const pRuns = runsByPr.get(pr) ?? [];
      if (pRuns.length > 0) {
        const qMin = pRuns.reduce((s, r) => s + Number(r.queue_s ?? 0), 0) / 60;
        runnerWaits.push(qMin);
        if (Number.isFinite(mergedMs)) {
          const spans = pRuns.map((r) => ({
            attempt: Number(r.attempt ?? 1),
            conclusion: r.conclusion as string | null,
            createdAt: String(r.created_at),
            startedAt: (r.started_at as string | null) ?? null,
            completedAt: (r.completed_at as string | null) ?? null,
          }));
          heldBacks.push(heldBackMs(spans, mergedMs) / 60_000);
        }
        const st = stepsByPr.get(pr);
        if (st) {
          builds.push(st.buildS / 60);
          testsArr.push(st.testS / 60);
        }
        // Reruns: wall time of runs after the first run on the PR (rechecks + retries)
        const rerunS = pRuns.slice(1).reduce((s, r) => s + Number(r.queue_s ?? 0) + Number(r.run_s ?? 0), 0);
        rerunsArr.push(rerunS / 60);
        // Red main wait: overlap between [last green run completed, merged_at] and red main intervals
        const lastGreen = [...pRuns].reverse().find((r) => r.conclusion === 'success' && r.completed_at);
        if (lastGreen && Number.isFinite(mergedMs)) {
          const greenMs = Date.parse(String(lastGreen.completed_at));
          const redWaitMs = overlapMs(greenMs, mergedMs, redIntervals);
          redWaits.push(redWaitMs / 60_000);
        }
      }
    }
  }

  const speed: SpeedBreakdown = {
    mergedPrs,
    openedToMergedMin: { p50: percentile(openedToMerged, 50), p90: percentile(openedToMerged, 90), mean: meanOf(openedToMerged) },
    runnerWaitMin: { p50: percentile(runnerWaits, 50), p90: percentile(runnerWaits, 90) },
    heldBackMin: { p50: percentile(heldBacks, 50), p90: percentile(heldBacks, 90) },
    buildMin: { p50: percentile(builds, 50), p90: percentile(builds, 90) },
    testsMin: { p50: percentile(testsArr, 50), p90: percentile(testsArr, 90) },
    rerunsMin: { p50: percentile(rerunsArr, 50), p90: percentile(rerunsArr, 90) },
    redMainWaitMin: { p50: percentile(redWaits, 50), p90: percentile(redWaits, 90) },
  };

  // 8. Agent time from SpendStore (worker turns and tokens in after-push/CI phase per merged PR)
  let agentSamplePrs = 0;
  let totalTurns = 0;
  let totalTokens = 0;
  let ciTurns = 0;
  let ciTokens = 0;
  let otherTurns = 0;
  if (opts.spend) {
    // w11699: a request's spend is shared by all its merged pull requests; whole for each, one with 26 counted 26 times.
    const requests = [...new Set(prRows.map((p) => p.request as string | null).filter((id): id is string => !!id))];
    const prsOf = new Map(
      (requests.length
        ? await read(`SELECT request, COUNT(*) AS n FROM ci_prs WHERE request IN (${requests.map(() => '?').join(',')}) AND merged_at IS NOT NULL GROUP BY request`, ...requests)
        : []
      ).map((r) => [String(r.request), Number(r.n)]),
    );
    for (const p of prRows) {
      const reqId = p.request as string | null;
      if (!reqId) continue;
      const reqSpend = opts.spend.request(reqId);
      if (!reqSpend || reqSpend.turns <= 0) continue;
      agentSamplePrs++;
      const share = 1 / Math.max(1, prsOf.get(reqId) ?? 1);
      const reqTurns = reqSpend.turns * share;
      const reqTok = allTokens(reqSpend.total) * share;
      totalTurns += reqTurns;
      totalTokens += reqTok;
      // After-push phase share from SpendStore's measured phaseDays meter (fallback 0.35 if phase meter empty)
      // w11699: a later pull request's work after its own push is after-push work too; the rest of `other-pr` (after a merge, building
      // the next one) is shown apart.
      let afterPushUsd = 0;
      let otherUsd = 0;
      let allPhaseUsd = 0;
      for (const d of Object.values(reqSpend.phaseDays ?? {})) {
        const pushed = d.otherPushed ?? 0;
        const tot = (d.research ?? 0) + (d.implement ?? 0) + (d['after-push'] ?? 0) + (d['other-pr'] ?? 0);
        afterPushUsd += (d['after-push'] ?? 0) + pushed;
        otherUsd += (d['other-pr'] ?? 0) - pushed;
        allPhaseUsd += tot;
      }
      const afterPushShare = allPhaseUsd > 0 ? Math.min(1, afterPushUsd / allPhaseUsd) : 0.35;
      ciTurns += reqTurns * afterPushShare;
      if (allPhaseUsd > 0) otherTurns += reqTurns * Math.min(1, Math.max(0, otherUsd / allPhaseUsd));
      ciTokens += reqTok * afterPushShare;
    }
  }

  // 9. Aggregate main health & waste
  const byCause: Record<MainBreakCause, { breaks: number; runnerHours: number }> = {
    'gate-missed': { breaks: 0, runnerHours: 0 },
    'merge-clash': { breaks: 0, runnerHours: 0 },
    'other-os': { breaks: 0, runnerHours: 0 },
    infrastructure: { breaks: 0, runnerHours: 0 },
    flaky: { breaks: 0, runnerHours: 0 },
    'timed-out': { breaks: 0, runnerHours: 0 },
  };
  // w10304: a break that began before the window costs hours here, but it was counted in the window it began in.
  // w11782: a flake that blocked nothing did not make main red; only the flaky figure has it.
  const begun = breaks.filter((b) => !b.carriedIn && !b.nonBlocking);
  const nonBlockingFlakes = breaks.filter((b) => !b.carriedIn && b.nonBlocking).length;
  for (const b of breaks) {
    if (!b.carriedIn) byCause[b.cause].breaks++;
    byCause[b.cause].runnerHours = round2(byCause[b.cause].runnerHours + b.runnerHours);
  }
  const mainRedHours = round2(redIntervals.reduce((s, i) => s + (i.endMs - i.startMs), 0) / 3_600_000);
  const breaksPerMergedPrPct = mergedPrs > 0 ? round2((100 * begun.length) / mergedPrs) : null;
  const mergeBreaks = MERGE_BREAK_CAUSES.reduce((n, c) => n + byCause[c].breaks, 0);
  const mergeBreaksPerMergedPrPct = mergedPrs > 0 ? round2((100 * mergeBreaks) / mergedPrs) : null;
  const breakToDetectMinP50 = percentile(begun.map((b) => b.breakToDetectMin).filter((x): x is number => x !== null), 50);
  const breakToFixMinP50 = percentile(begun.map((b) => b.breakToFixMin).filter((x): x is number => x !== null), 50);
  const breakToFixMinP90 = percentile(begun.map((b) => b.breakToFixMin).filter((x): x is number => x !== null), 90);

  const totalRunnerHours = round2(totalRunnerS / 3600);
  const runnerHoursPerMergedPr = mergedPrs > 0 ? round2(totalRunnerHours / mergedPrs) : null;
  // w10758: gates per merged PR (pr-gate or recheck runs > 60 runner-s divided by merged PRs).
  const gateRunCount = runRows.filter((r) => (r.reason === 'pr-gate' || r.reason === 'recheck') && Number(r.runner_s ?? 0) > 60).length;
  const gatesPerMergedPr = mergedPrs > 0 ? round2(gateRunCount / mergedPrs) : null;
  const wasteCancelled = round2(Math.max(0, cancelledS - cancelledRedMainRunnerS) / 3600);
  const wasteRepeats = round2(repeatsS / 3600);
  const rerunAfterFailOrCancel = round2(rerunAfterFailOrCancelS / 3600);
  const rerunAfterNeverStarted = round2(rerunAfterNeverStartedS / 3600);
  const wasteBrokenMain = round2(brokenMainFailsS / 3600);
  const wasteFlaky = round2(flakyRerunsS / 3600);
  const wasteTotal = round2(wasteCancelled + wasteRepeats + wasteBrokenMain + wasteFlaky + redMainRunnerHours);

  // 10. Top causes by cost (ranked for daily orchestrator review)
  const topCauses: CostCauseRow[] = [];
  const pctOfTotal = (rh: number) => (totalRunnerHours > 0 ? round1((100 * rh) / totalRunnerHours) : 0);
  for (const c of MAIN_BREAK_CAUSES) {
    if (byCause[c].runnerHours > 0) {
      topCauses.push({ kind: 'break-cause', name: `main break: ${MAIN_BREAK_CAUSE_LABEL[c]}`, runnerHours: byCause[c].runnerHours, sharePct: pctOfTotal(byCause[c].runnerHours), count: byCause[c].breaks });
    }
  }
  if (wasteCancelled > 0) topCauses.push({ kind: 'waste', name: 'cancelled runs (runner time lost)', runnerHours: wasteCancelled, sharePct: pctOfTotal(wasteCancelled), count: 0 });
  if (wasteRepeats > 0) topCauses.push({ kind: 'waste', name: 'repeat runs after green (same PR+SHA+workflow)', runnerHours: wasteRepeats, sharePct: pctOfTotal(wasteRepeats), count: 0 });
  if (wasteFlaky > 0) topCauses.push({ kind: 'waste', name: 'flaky PR reruns (all-fp)', runnerHours: wasteFlaky, sharePct: pctOfTotal(wasteFlaky), count: 0 });
  if (wasteBrokenMain > 0) topCauses.push({ kind: 'waste', name: 'PR failures on already-broken main', runnerHours: wasteBrokenMain, sharePct: pctOfTotal(wasteBrokenMain), count: 0 });
  for (const [cat, v] of Object.entries(byStepCategory)) {
    if (v.runnerHours > 0) topCauses.push({ kind: 'step', name: `step: ${cat}`, runnerHours: v.runnerHours, sharePct: pctOfTotal(v.runnerHours), count: 0 });
  }
  topCauses.sort((a, b) => b.runnerHours - a.runnerHours);

  // 11. Populate active metric values from CI_METRICS registry
  const allMetricVals: Record<string, number | null> = {
    breaks_per_merged_pr_pct: breaksPerMergedPrPct,
    merge_breaks_per_merged_pr_pct: mergeBreaksPerMergedPrPct,
    main_red_hours_per_day: round2(mainRedHours / days),
    break_to_fix_min_p50: breakToFixMinP50,
    runner_h_per_merged_pr: runnerHoursPerMergedPr,
    gates_per_merged_pr: gatesPerMergedPr,
    wasted_runner_h_per_day: round2(wasteTotal / days),
    green_cache_hit_pct: greenCacheHitPct,
    pr_merge_min_p50: speed.openedToMergedMin.p50,
    pr_merge_min_p90: speed.openedToMergedMin.p90,
    pr_queue_min_p50: speed.runnerWaitMin.p50,
    agent_ci_turns_per_pr: agentSamplePrs > 0 ? round1(ciTurns / agentSamplePrs) : null,
    agent_ci_tokens_per_pr: agentSamplePrs > 0 ? Math.round(ciTokens / agentSamplePrs) : null,
    agent_other_turns_per_pr: agentSamplePrs > 0 ? round1(otherTurns / agentSamplePrs) : null,
  };
  // Only expose active metrics in snapshot.metrics (retired metrics stop being collected/shown)
  const metrics: Record<string, number | null> = {};
  for (const m of activeCiMetrics()) metrics[m.id] = allMetricVals[m.id] ?? null;

  return {
    snapshot: {
      repo,
      since: sinceIso,
      until: untilIso,
      days: round2(days),
      mergedPrs,
      totalRuns: runRows.length,
      metrics,
      mainHealth: {
        breaks: begun.length,
        breaksPerMergedPrPct,
        mergeBreaks,
        mergeBreaksPerMergedPrPct,
        mainRedHours,
        breakToDetectMinP50,
        breakToFixMinP50,
        breakToFixMinP90,
        byCause,
        nonBlockingFlakes,
      },
      cost: {
        totalRunnerHours,
        runnerHoursPerMergedPr,
        byReason,
        byJob,
        byStepCategory,
        waste: {
          totalRunnerHours: wasteTotal,
          cancelled: wasteCancelled,
          repeats: wasteRepeats,
          brokenMainFails: wasteBrokenMain,
          flakyReruns: wasteFlaky,
          redMain: redMainRunnerHours,
          rerunAfterFailOrCancel,
          rerunAfterNeverStarted,
        },
        greenCache: { hits: greenHits, misses: greenMisses, hitPct: greenCacheHitPct },
      },
      speed,
      agent: {
        samplePrs: agentSamplePrs,
        basis: agentSamplePrs > 0 ? 'measured-spend' : 'unavailable',
        turnsPerPr: agentSamplePrs > 0 ? round1(totalTurns / agentSamplePrs) : null,
        tokensPerPr: agentSamplePrs > 0 ? Math.round(totalTokens / agentSamplePrs) : null,
        ciTurnsPerPr: agentSamplePrs > 0 ? round1(ciTurns / agentSamplePrs) : null,
        ciTokensPerPr: agentSamplePrs > 0 ? Math.round(ciTokens / agentSamplePrs) : null,
      },
      topCausesByCost: topCauses.slice(0, 12),
    },
    breaks,
  };
}

/** Build the daily trend series (one point per UTC day for the last `trendDays` days). */
export async function deriveDailyTrend(
  h: TestHistory,
  repo: string,
  nowMs: number,
  trendDays = 14,
  read: ReadRows = (sql, ...args) => h.allApart(sql, ...args),
): Promise<CiDailyPoint[]> {
  const days: { sinceIso: string; untilIso: string }[] = [];
  const endDayMs = Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), new Date(nowMs).getUTCDate()) + DAY_MS;
  for (let i = trendDays - 1; i >= 0; i--) {
    const startMs = endDayMs - (i + 1) * DAY_MS;
    const stopMs = Math.min(endDayMs - i * DAY_MS, nowMs);
    if (stopMs <= startMs) continue;
    days.push({ sinceIso: new Date(startMs).toISOString(), untilIso: new Date(stopMs).toISOString() });
  }
  return Promise.all(
    days.map(async ({ sinceIso, untilIso }) => {
      const { snapshot } = await deriveWindowSnapshot(h, { repo, sinceIso, untilIso, read });
      return {
        day: sinceIso.slice(0, 10),
        mergedPrs: snapshot.mergedPrs,
        breaks: snapshot.mainHealth.breaks,
        breaksPerMergedPrPct: snapshot.mainHealth.breaksPerMergedPrPct,
        mergeBreaks: snapshot.mainHealth.mergeBreaks,
        mainRedHours: snapshot.mainHealth.mainRedHours,
        runnerHours: snapshot.cost.totalRunnerHours,
        runnerHoursPerMergedPr: snapshot.cost.runnerHoursPerMergedPr,
        wastedRunnerHours: snapshot.cost.waste.totalRunnerHours,
        prMergeMinP50: snapshot.speed.openedToMergedMin.p50,
        prMergeMinP90: snapshot.speed.openedToMergedMin.p90,
      };
    }),
  );
}

/**
 * The ONE cheap scoreboard query (w10240): today (last 24h), previous 7 days, change, top causes by cost,
 * daily trend, markers, and optional before/after comparison for a given date or PR.
 */
export async function buildScoreboard(h: TestHistory, opts: ScoreboardOptions): Promise<CiScoreboardReply> {
  if (opts.read) return scoreboardFrom(h, opts, opts.read);
  // A scoreboard is a few hundred small reads: a thread for each took longer than the reads (w10318).
  const reader = h.reader();
  try {
    return await scoreboardFrom(h, opts, reader.read);
  } finally {
    reader.close();
  }
}

export interface ScoreboardOptions {
  repo: string;
  nowMs?: number;
  trendDays?: number;
  compareDate?: string;
  comparePr?: number;
  compareDays?: number;
  includeRetired?: boolean;
  spend?: Pick<SpendStore, 'request'>;
  read?: ReadRows;
  /** On-demand live PR refresh when `comparePr` is missing or not yet marked merged in `ci_prs`. */
  refreshPr?: (repo: string, pr: number) => Promise<{ title: string | null; state: string; mergedAt: string | null; createdAt: string } | undefined>;
}

async function scoreboardFrom(h: TestHistory, opts: ScoreboardOptions, read: ReadRows): Promise<CiScoreboardReply> {
  const nowMs = opts.nowMs ?? Date.now();
  const untilIso = new Date(nowMs).toISOString();
  const todaySince = new Date(nowMs - DAY_MS).toISOString();
  const prev7Since = new Date(nowMs - 8 * DAY_MS).toISOString();

  const [todayRes, prev7Res, trend, markerRows, backlogThroughput, coverageOf, mainRun] = await Promise.all([
    deriveWindowSnapshot(h, { repo: opts.repo, sinceIso: todaySince, untilIso, spend: opts.spend, read }),
    deriveWindowSnapshot(h, { repo: opts.repo, sinceIso: prev7Since, untilIso: todaySince, spend: opts.spend, read }),
    deriveDailyTrend(h, opts.repo, nowMs, Math.min(30, Math.max(1, opts.trendDays ?? 14)), read),
    read('SELECT id, repo, at, pr, request, label, by, created_at FROM ci_markers WHERE repo = ? ORDER BY at DESC LIMIT 50', opts.repo),
    deriveBacklogThroughput(read, opts.repo, prev7Since, untilIso),
    mergeCoverageReader(read, opts.repo, prev7Since, untilIso, percentile),
    readMainRun(read, opts.repo, nowMs),
  ]);
  for (const w of [todayRes.snapshot, prev7Res.snapshot]) w.mainHealth.coverage = coverageOf(w);

  const markers: CiMarker[] = markerRows.map((m) => ({
    id: Number(m.id),
    repo: String(m.repo),
    at: String(m.at),
    pr: m.pr === null ? null : Number(m.pr),
    request: (m.request as string | null) ?? null,
    label: String(m.label),
    by: String(m.by),
    createdAt: String(m.created_at),
  }));

  // Optional before/after comparison for a date or PR (PR comparisons always cut at merge time, never open time).
  let comparison: CiScoreboardReply['comparison'];
  let comparisonNote: string | undefined;
  let pivotAt: string | undefined;
  let pivotLabel = '';
  if (opts.comparePr) {
    const prRow = (await read('SELECT pr, title, state, merged_at, created_at FROM ci_prs WHERE repo = ? AND pr = ?', opts.repo, opts.comparePr))[0];
    let mergedAt = (prRow?.merged_at as string | null) ?? null;
    let title = (prRow?.title as string | null) ?? null;
    let state = (prRow?.state as string | null) ?? null;
    let createdAt = (prRow?.created_at as string | null) ?? null;
    if (!mergedAt && opts.refreshPr) {
      const live = await opts.refreshPr(opts.repo, opts.comparePr);
      if (live) {
        mergedAt = live.mergedAt;
        title = live.title ?? title;
        state = live.state ?? state;
        createdAt = live.createdAt ?? createdAt;
      }
    }
    if (mergedAt) {
      pivotAt = mergedAt;
      pivotLabel = `PR #${opts.comparePr}${title ? ` (${String(title).slice(0, 60)})` : ''}`;
    } else if (prRow || state || createdAt) {
      comparisonNote = `PR #${opts.comparePr} is not merged yet (state: ${state ?? 'unknown'}${createdAt ? `, opened ${createdAt.slice(0, 16)}Z` : ''}); before/after comparison cuts at merge time.`;
    } else {
      comparisonNote = `PR #${opts.comparePr} was not found in ${opts.repo}.`;
    }
  } else if (opts.compareDate) {
    const parsed = Date.parse(opts.compareDate.length === 10 ? `${opts.compareDate}T00:00:00Z` : opts.compareDate);
    if (Number.isFinite(parsed)) {
      pivotAt = new Date(parsed).toISOString();
      pivotLabel = opts.compareDate;
    }
  }
  if (pivotAt) {
    const winDays = Math.min(30, Math.max(1, opts.compareDays ?? 3));
    const pivotMs = Date.parse(pivotAt);
    const beforeSince = new Date(pivotMs - winDays * DAY_MS).toISOString();
    const afterUntil = new Date(Math.min(nowMs, pivotMs + winDays * DAY_MS)).toISOString();
    const [before, after] = await Promise.all([
      deriveWindowSnapshot(h, { repo: opts.repo, sinceIso: beforeSince, untilIso: pivotAt, spend: opts.spend, read }),
      deriveWindowSnapshot(h, { repo: opts.repo, sinceIso: pivotAt, untilIso: afterUntil, spend: opts.spend, read }),
    ]);
    comparison = { pivotAt, pivotLabel, windowDays: winDays, before: before.snapshot, after: after.snapshot };
  }

  let retiredHistory: CiScoreboardReply['retiredHistory'];
  if (opts.includeRetired) {
    const retired = retiredCiMetrics();
    retiredHistory = [];
    for (const m of retired) {
      const stats = (await read(
        'SELECT count(*) AS n, max(day) AS last_day FROM ci_metric_history WHERE repo = ? AND metric_id = ?',
        opts.repo,
        m.id,
      ))[0];
      const lastDay = (stats?.last_day as string | null) ?? undefined;
      let lastValue: number | undefined;
      if (lastDay) {
        const lv = (await read('SELECT value FROM ci_metric_history WHERE repo = ? AND metric_id = ? AND day = ?', opts.repo, m.id, lastDay))[0];
        if (lv && typeof lv.value === 'number') lastValue = lv.value;
      }
      retiredHistory.push({
        metricId: m.id,
        label: m.label,
        retiredAt: m.retiredAt,
        retiredReason: m.retiredReason,
        daysRecorded: Number(stats?.n ?? 0),
        lastDay,
        lastValue,
      });
    }
  }

  return {
    repo: opts.repo,
    generatedAt: untilIso,
    ...(mainRun ? { mainRun } : {}),
    registryPath: 'shared/ciMetrics.ts',
    today: todayRes.snapshot,
    prev7d: prev7Res.snapshot,
    trend,
    markers,
    ...(backlogThroughput.length ? { backlogThroughput } : {}),
    ...(comparison ? { comparison } : {}),
    ...(comparisonNote ? { comparisonNote } : {}),
    ...(retiredHistory ? { retiredHistory } : {}),
  };
}

/** Compact plain-text scoreboard for orchestrators and workers (test_history {query: "ci_scoreboard"}). */
export function formatScoreboardText(s: CiScoreboardReply): string {
  const lines: string[] = [];
  lines.push(`CI Scoreboard (${s.repo}) — generated ${s.generatedAt.slice(0, 16)}Z | registry: ${s.registryPath}`);
  lines.push(`Today (24h): ${s.today.mergedPrs} merged PRs, ${s.today.totalRuns} CI runs | Prev 7d: ${s.prev7d.mergedPrs} merged PRs (${round1(s.prev7d.mergedPrs / 7)}/d), ${s.prev7d.totalRuns} CI runs`);
  if (s.mainRun) lines.push(`Now: ${mainRunText(s.mainRun)}`);
  lines.push('');
  lines.push('metric | today | prev_7d | change | status | decision');
  for (const def of activeCiMetrics()) {
    const cur = s.today.metrics[def.id] ?? null;
    const prev = s.prev7d.metrics[def.id] ?? null;
    const delta = cur !== null && prev !== null ? round2(cur - prev) : null;
    const pct = cur !== null && prev !== null && Math.abs(prev) > 1e-6 ? `${delta! >= 0 ? '+' : ''}${Math.round(((cur - prev) / prev) * 100)}%` : '—';
    const state = metricChangeState(def, prev, cur);
    lines.push(`${def.label} | ${formatMetricValue(def, cur)} | ${formatMetricValue(def, prev)} | ${delta === null ? '—' : `${delta >= 0 ? '+' : ''}${delta} (${pct})`} | ${state} | ${def.decision}`);
  }
  const breakCounts = (w: CiWindowSnapshot) =>
    `${w.mainHealth.breaks} red for any cause, ${w.mainHealth.mergeBreaks} caused by a merge (${MAIN_BREAK_CAUSES.map((c) => `${MAIN_BREAK_CAUSE_LABEL[c]} ${w.mainHealth.byCause[c].breaks}`).join(', ')}) of ${w.mergedPrs} merged PRs${w.mainHealth.nonBlockingFlakes ? `; ${w.mainHealth.nonBlockingFlakes} of the flaky blocked nothing and are not in the first figure` : ''}`;
  lines.push(`Main breaks, today: ${breakCounts(s.today)} | prev 7d: ${breakCounts(s.prev7d)}`);
  if (s.today.mainHealth.coverage && s.prev7d.mainHealth.coverage) {
    lines.push('Over covered merges only (held by a full main run that finished green or red):');
    lines.push(`  today: ${coverageText(s.today.mainHealth.coverage)}`);
    lines.push(`  prev 7d: ${coverageText(s.prev7d.mainHealth.coverage)}`);
  }
  lines.push('');
  lines.push('Top causes by runner-hours (prev 7d):');
  lines.push('cause | runner_h | share_pct | count');
  for (const c of s.prev7d.topCausesByCost.slice(0, 8)) {
    lines.push(`${c.name} | ${c.runnerHours.toFixed(2)} | ${c.sharePct.toFixed(1)}% | ${c.count || ''}`);
  }
  const nwFail = s.prev7d.cost.waste.rerunAfterFailOrCancel;
  const nwNever = s.prev7d.cost.waste.rerunAfterNeverStarted;
  if (nwFail > 0 || nwNever > 0) {
    lines.push(`Non-waste reruns (prev 7d, excluded from waste): after fail/cancel ${nwFail.toFixed(2)} rh | after never-started ${nwNever.toFixed(2)} rh`);
  }
  lines.push('');
  lines.push(
    `Speed split (prev 7d, n=${s.prev7d.speed.mergedPrs}): open->merge p50 ${s.prev7d.speed.openedToMergedMin.p50 ?? '—'}m / p90 ${s.prev7d.speed.openedToMergedMin.p90 ?? '—'}m | ` +
      `queue p50 ${s.prev7d.speed.runnerWaitMin.p50 ?? '—'}m | held back p50 ${s.prev7d.speed.heldBackMin.p50 ?? '—'}m / p90 ${s.prev7d.speed.heldBackMin.p90 ?? '—'}m | build p50 ${s.prev7d.speed.buildMin.p50 ?? '—'}m | tests p50 ${s.prev7d.speed.testsMin.p50 ?? '—'}m | ` +
      `reruns p50 ${s.prev7d.speed.rerunsMin.p50 ?? '—'}m | red-main wait p50 ${s.prev7d.speed.redMainWaitMin.p50 ?? '—'}m`,
  );
  if (s.backlogThroughput?.length) {
    lines.push('');
    lines.push('Merges/h by backlog size (last 7d):');
    lines.push('open_prs | hours | avg_open | merges/h | gates/merge');
    for (const b of s.backlogThroughput) {
      lines.push(`${b.bucket} | ${b.hours} | ${b.avgOpen.toFixed(1)} | ${b.mergesPerHour.toFixed(2)} | ${b.gatesPerMerge === null ? '—' : b.gatesPerMerge.toFixed(2)}`);
    }
  }
  if (s.comparison) {
    lines.push('');
    lines.push(`Before vs After ${s.comparison.pivotLabel} (${s.comparison.pivotAt.slice(0, 16)}Z, ±${s.comparison.windowDays}d):`);
    lines.push('metric | before | after | status');
    for (const def of activeCiMetrics()) {
      const b = s.comparison.before.metrics[def.id] ?? null;
      const a = s.comparison.after.metrics[def.id] ?? null;
      lines.push(`${def.label} | ${formatMetricValue(def, b)} | ${formatMetricValue(def, a)} | ${metricChangeState(def, b, a)}`);
    }
  } else if (s.comparisonNote) {
    lines.push('');
    lines.push(`Before vs After: ${s.comparisonNote}`);
  }
  if (s.markers.length) {
    lines.push('');
    lines.push(`Recent trend markers (${s.markers.length}): ${s.markers.slice(0, 5).map((m) => `${m.at.slice(0, 10)} ${m.pr ? `#${m.pr} ` : ''}${m.label}`).join(' | ')}`);
  }
  if (s.retiredHistory?.length) {
    lines.push('');
    lines.push(`Retired metrics (history retained until prune): ${s.retiredHistory.map((r) => `${r.metricId} (retired ${r.retiredAt ?? '?'}, ${r.daysRecorded}d recorded)`).join('; ')}`);
  }
  return lines.join('\n');
}

export { CI_METRICS };

/** w10758: Merges per hour and gates per merge binned by open-PR backlog size (0-14, 15-24, 25-39, 40+ open PRs). */
export async function deriveBacklogThroughput(
  read: ReadRows,
  repo: string,
  sinceIso: string,
  untilIso: string,
): Promise<BacklogThroughputRow[]> {
  const [prs, gates] = await Promise.all([
    read(
      'SELECT created_at, merged_at, closed_at FROM ci_prs WHERE repo = ? AND created_at < ? AND (closed_at IS NULL OR closed_at >= ?) AND (merged_at IS NULL OR merged_at >= ?)',
      repo,
      untilIso,
      sinceIso,
      sinceIso,
    ),
    read(
      "SELECT substr(created_at, 1, 13) AS hr, count(*) AS n FROM ci_runs INDEXED BY ci_runs_created WHERE repo = ? AND reason IN ('pr-gate', 'recheck') AND coalesce(runner_s, 0) > 60 AND created_at >= ? AND created_at < ? GROUP BY hr",
      repo,
      sinceIso,
      untilIso,
    ),
  ]);
  const startMs = Date.parse(sinceIso);
  const endMs = Date.parse(untilIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];

  const gatesByHr = new Map<string, number>();
  for (const g of gates) gatesByHr.set(String(g.hr), Number(g.n ?? 0));

  const parsedPrs = prs.map((p) => ({
    openMs: Date.parse(String(p.created_at)),
    mergedMs: p.merged_at ? Date.parse(String(p.merged_at)) : null,
    endMs: p.merged_at ? Date.parse(String(p.merged_at)) : p.closed_at ? Date.parse(String(p.closed_at)) : Infinity,
  }));

  const bins = [
    { label: '00-14 open', min: 0, max: 14, hours: 0, openSum: 0, merged: 0, gates: 0 },
    { label: '15-24 open', min: 15, max: 24, hours: 0, openSum: 0, merged: 0, gates: 0 },
    { label: '25-39 open', min: 25, max: 39, hours: 0, openSum: 0, merged: 0, gates: 0 },
    { label: '40+ open', min: 40, max: Infinity, hours: 0, openSum: 0, merged: 0, gates: 0 },
  ];

  const firstHour = Math.floor(startMs / 3_600_000) * 3_600_000;
  for (let hMs = firstHour; hMs < endMs; hMs += 3_600_000) {
    const hEnd = hMs + 3_600_000;
    const mid = hMs + 1_800_000;
    const hrKey = new Date(hMs).toISOString().slice(0, 13);
    const gateN = gatesByHr.get(hrKey) ?? 0;
    let mergedN = 0;
    let openN = 0;
    for (const p of parsedPrs) {
      if (p.openMs <= mid && p.endMs > mid) openN++;
      if (p.mergedMs !== null && p.mergedMs >= hMs && p.mergedMs < hEnd) mergedN++;
    }
    if (gateN === 0 && mergedN === 0) continue;
    const bin = bins.find((b) => openN >= b.min && openN <= b.max) ?? bins[bins.length - 1]!;
    bin.hours++;
    bin.openSum += openN;
    bin.merged += mergedN;
    bin.gates += gateN;
  }

  return bins
    .filter((b) => b.hours > 0)
    .map((b) => ({
      bucket: b.label,
      hours: b.hours,
      avgOpen: round1(b.openSum / b.hours),
      mergedPrs: b.merged,
      mergesPerHour: round2(b.merged / b.hours),
      gates: b.gates,
      gatesPerMerge: b.merged > 0 ? round2(b.gates / b.merged) : null,
    }));
}
