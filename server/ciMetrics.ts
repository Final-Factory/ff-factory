// Derived CI metrics engine & scoreboard (w10240): computes main health (breaks/merged PR, break->detect->fix,
// hours red, 4-class break causes), cost (runner-hours/merged PR by job/step/reason, wasted hours, cache hit rate),
// speed (PR opened->merged median/p90 split into runner wait, build, tests, reruns, red-main wait), agent time
// (turns & tokens from SpendStore), daily trends, markers, and before/after comparisons for any date or PR.
// All database reads go through TestHistory.allApart (off-loop worker thread).
import type { SpendStore } from './spend.ts';
import {
  activeCiMetrics,
  CI_METRICS,
  formatMetricValue,
  MAIN_BREAK_CAUSE_LABEL,
  MAIN_BREAK_CAUSES,
  metricChangeState,
  retiredCiMetrics,
  type CiDailyPoint,
  type CiMarker,
  type CiScoreboardReply,
  type CiWindowSnapshot,
  type CostCauseRow,
  type MainBreakCause,
  type MainBreakSummary,
  type SpeedBreakdown,
} from '../shared/ciMetrics.ts';
import { allTokens } from '../shared/spend.ts';
import type { ReadRows, Row, TestHistory } from './testHistory.ts';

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

const CULPRIT_PR_RE = /PR #(\d+)/;

/** Classify a main-line break incident into w10154's 4 classes. */
export function classifyBreakCause(opts: {
  verdict?: string | null;
  failedTests: readonly { name: string; label: string | null }[];
  failedSteps: readonly { category: string; name: string }[];
  jobConclusions: readonly string[];
  culpritPrGateRanTest: boolean | null;
  culpritPrHadGreenGate: boolean;
  culpritPrGateStale: boolean;
}): MainBreakCause {
  const v = (opts.verdict ?? '').toLowerCase();
  // 0. Explicit infrastructure / machine-kill verdict (w10285: OOM kill, exit 137 with no failed test, runner lost)
  if (v === 'infrastructure' || v === 'machine failure') return 'infrastructure';
  // 1. Flaky: culprit job couldn't reproduce it, or every failing test was labelled fp
  if (v === 'not reproduced') {
    const infraOnly = opts.failedTests.length === 0 && (opts.jobConclusions.includes('timed_out') || opts.failedSteps.some((s) => s.category === 'setup' || s.category === 'checkout' || s.category === 'cache'));
    return infraOnly ? 'infrastructure' : 'flaky';
  }
  if (opts.failedTests.length > 0 && opts.failedTests.every((t) => t.label === 'fp')) return 'flaky';

  // 2. Infrastructure: no test failures and failed in setup/checkout/cache/upload/cleanup or timed_out/cancelled
  const hasCompileFail = opts.failedSteps.some((s) => s.category === 'compile');
  const hasTestFail = opts.failedTests.length > 0 || opts.failedSteps.some((s) => s.category === 'test');
  if (!hasTestFail && !hasCompileFail) return 'infrastructure';
  if (opts.failedTests.length === 0 && !hasCompileFail && opts.jobConclusions.some((c) => c === 'timed_out' || c === 'cancelled')) return 'infrastructure';

  // 3. Merge clash: culprit PR had a green gate against an older base and broke compile or a test that WAS in its gate
  if (opts.culpritPrHadGreenGate && (hasCompileFail || opts.culpritPrGateRanTest === true || opts.culpritPrGateStale)) {
    if (hasCompileFail || opts.culpritPrGateRanTest === true) return 'merge-clash';
  }

  // 4. Gate did not run the test: main-only checks (.ffs, ui_drive, check-oracle, crosscompare, PlayMode) or gate skipped the test
  if (opts.culpritPrGateRanTest === false) return 'gate-missed';
  if (opts.failedTests.some((t) => /\.ffs|ui_drive|crosscompare|oracle|playmode/i.test(t.name))) return 'gate-missed';
  if (opts.culpritPrGateStale && opts.culpritPrHadGreenGate) return 'merge-clash';
  return 'gate-missed';
}

interface MainRunRow {
  runId: number;
  attempt: number;
  workflow: string;
  reason: string;
  sha: string | null;
  conclusion: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  runnerS: number;
}

/** Derive distinct main-line break incidents in [sinceIso, untilIso) for `repo`. */
export async function deriveMainBreaks(
  h: TestHistory,
  repo: string,
  sinceIso: string,
  untilIso: string,
  read: ReadRows = (sql, ...args) => h.allApart(sql, ...args),
): Promise<{ breaks: MainBreakSummary[]; redIntervals: { startMs: number; endMs: number }[]; redMainRunnerHours: number }> {
  // Fetch main-batch and culprit runs in the window (plus 12h lookahead to find recovery green run)
  const lookaheadIso = new Date(Date.parse(untilIso) + 12 * 3_600_000).toISOString();
  const runRows = await read(
    `SELECT run_id, attempt, workflow, reason, sha, conclusion, created_at, started_at, completed_at, coalesce(runner_s, 0) AS runner_s
       FROM ci_runs
      WHERE repo = ? AND reason IN ('main-batch', 'culprit') AND created_at >= ? AND created_at < ?
      ORDER BY created_at ASC`,
    repo,
    sinceIso,
    lookaheadIso,
  );
  const runs: MainRunRow[] = runRows.map((r) => ({
    runId: Number(r.run_id),
    attempt: Number(r.attempt),
    workflow: String(r.workflow ?? ''),
    reason: String(r.reason ?? ''),
    sha: (r.sha as string | null) ?? null,
    conclusion: (r.conclusion as string | null) ?? null,
    createdAt: String(r.created_at),
    startedAt: (r.started_at as string | null) ?? null,
    completedAt: (r.completed_at as string | null) ?? null,
    runnerS: Number(r.runner_s ?? 0),
  }));

  const mainRuns = runs.filter((r) => r.reason === 'main-batch' && (r.conclusion === 'success' || r.conclusion === 'failure' || r.conclusion === 'timed_out'));
  const culpritRuns = runs.filter((r) => r.reason === 'culprit' && r.createdAt < untilIso);

  // Load main_verdicts for this repo
  const verdictRows = await read('SELECT sha, verdict, pr, why FROM main_verdicts WHERE repo = ?', repo);
  const verdictBySha = new Map<string, { verdict: string; pr: number | null; why: string }>();
  for (const v of verdictRows) {
    verdictBySha.set(String(v.sha), {
      verdict: String(v.verdict),
      pr: v.pr === null ? null : Number(v.pr),
      why: String(v.why ?? ''),
    });
  }

  // Group consecutive red main-batch runs into distinct break streaks (started inside [sinceIso, untilIso))
  interface Streak {
    redRuns: MainRunRow[];
    fixedRun: MainRunRow | null;
  }
  const streaks: Streak[] = [];
  let cur: MainRunRow[] = [];
  for (const r of mainRuns) {
    const isRed = r.conclusion === 'failure' || r.conclusion === 'timed_out';
    if (isRed) {
      if (r.createdAt < untilIso || cur.length > 0) cur.push(r);
    } else if (r.conclusion === 'success') {
      if (cur.length > 0) {
        if (cur[0]!.createdAt < untilIso) streaks.push({ redRuns: cur, fixedRun: r });
        cur = [];
      }
    }
  }
  if (cur.length > 0 && cur[0]!.createdAt < untilIso) streaks.push({ redRuns: cur, fixedRun: null });

  const breaks: MainBreakSummary[] = [];
  const redIntervals: { startMs: number; endMs: number }[] = [];
  let redMainRunnerS = 0;

  for (const r of runs) {
    if (r.createdAt >= untilIso) continue;
    if (r.reason === 'culprit' || r.conclusion === 'failure' || r.conclusion === 'timed_out') {
      redMainRunnerS += r.runnerS;
    }
  }

  for (let i = 0; i < streaks.length; i++) {
    const st = streaks[i]!;
    const first = st.redRuns[0]!;
    const inWindowRed = st.redRuns.filter((r) => r.createdAt < untilIso);
    const shas = [...new Set(st.redRuns.map((r) => r.sha).filter((s): s is string => !!s))];
    const runIds = st.redRuns.map((r) => r.runId);

    // Match verdict by any sha in the streak
    const verdict = shas.map((s) => verdictBySha.get(s)).find((v) => !!v);

    // Query test failures linked to these ci_runs
    const inRunIds = runIds.join(',');
    const failRows = runIds.length
      ? await read(
          `SELECT t.name, f.label, f.reason
             FROM failures f JOIN runs r ON r.id = f.run_id JOIN tests t ON t.id = f.test_id
            WHERE coalesce(r.repo, ?) = ? AND r.ci_run IN (${inRunIds})
            LIMIT 50`,
          repo,
          repo,
        )
      : [];
    const failedTests = failRows.map((f) => ({ name: String(f.name), label: (f.label as string | null) ?? null, reason: String(f.reason ?? '') }));

    // Query failed jobs & steps for these runs
    const jobRows = runIds.length
      ? await read(`SELECT conclusion, name FROM ci_jobs WHERE repo = ? AND run_id IN (${inRunIds})`, repo)
      : [];
    const stepRows = runIds.length
      ? await read(`SELECT category, name FROM ci_steps WHERE repo = ? AND run_id IN (${inRunIds}) AND conclusion IN ('failure', 'timed_out')`, repo)
      : [];

    // Culprit PR from verdict or bisect reason or merge_sha match in ci_prs
    let pr: number | null = verdict?.pr ?? null;
    if (pr === null) {
      for (const ft of failedTests) {
        const m = CULPRIT_PR_RE.exec(ft.reason);
        if (m) {
          pr = Number(m[1]);
          break;
        }
      }
    }
    if (pr === null && first.sha) {
      const mPr = (await read('SELECT pr FROM ci_prs WHERE repo = ? AND merge_sha = ? LIMIT 1', repo, first.sha))[0];
      if (mPr) pr = Number(mPr.pr);
    }

    // Check culprit PR's gate run if PR is known
    let culpritPrHadGreenGate = false;
    let culpritPrGateStale = false;
    let culpritPrGateRanTest: boolean | null = null;
    let prMergedAt: string | null = null;
    if (pr !== null) {
      const prRow = (await read('SELECT merged_at FROM ci_prs WHERE repo = ? AND pr = ?', repo, pr))[0];
      prMergedAt = (prRow?.merged_at as string | null) ?? null;
      const gateRow = (await read(
        `SELECT run_id, completed_at FROM ci_runs
          WHERE repo = ? AND pr = ? AND reason IN ('pr-gate', 'recheck') AND conclusion = 'success' AND created_at <= ?
          ORDER BY created_at DESC LIMIT 1`,
        repo,
        pr,
        first.createdAt,
      ))[0];
      if (gateRow) {
        culpritPrHadGreenGate = true;
        if (prMergedAt && typeof gateRow.completed_at === 'string') {
          // If another PR merged between the gate's completion and this PR's merge, gate was stale
          const between = (await read(
            'SELECT count(*) AS n FROM ci_prs WHERE repo = ? AND merged_at > ? AND merged_at < ? AND pr <> ?',
            repo,
            gateRow.completed_at,
            prMergedAt,
            pr,
          ))[0];
          culpritPrGateStale = Number(between?.n ?? 0) > 0;
        }
        if (failedTests.length > 0) {
          const gateCiRun = Number(gateRow.run_id);
          const testName = failedTests[0]!.name;
          const ran = (await read(
            `SELECT count(*) AS n FROM results x JOIN runs r ON r.id = x.run_id JOIN tests t ON t.id = x.test_id
              WHERE r.ci_run = ? AND t.name = ?`,
            gateCiRun,
            testName,
          ))[0];
          const hasAnyGateTests = (await read('SELECT count(*) AS n FROM runs WHERE ci_run = ? AND tests > 0', gateCiRun))[0];
          if (Number(hasAnyGateTests?.n ?? 0) > 0) {
            culpritPrGateRanTest = Number(ran?.n ?? 0) > 0;
          }
        }
      }
    }

    const cause = classifyBreakCause({
      verdict: verdict?.verdict ?? null,
      failedTests,
      failedSteps: stepRows.map((s) => ({ category: String(s.category), name: String(s.name) })),
      jobConclusions: jobRows.map((j) => String(j.conclusion ?? '')),
      culpritPrGateRanTest,
      culpritPrHadGreenGate,
      culpritPrGateStale,
    });

    const startedAt = prMergedAt && prMergedAt <= first.createdAt ? prMergedAt : first.createdAt;
    const detectedAt = first.completedAt ?? first.createdAt;
    const fixedAt = st.fixedRun ? (st.fixedRun.completedAt ?? st.fixedRun.createdAt) : null;
    const startMs = Date.parse(startedAt);
    const detectMs = Date.parse(detectedAt);
    const endMs = fixedAt ? Date.parse(fixedAt) : Date.parse(untilIso);
    const clampedEnd = Math.min(endMs, Date.parse(untilIso));
    const clampedStart = Math.max(startMs, Date.parse(sinceIso));
    const redHours = clampedEnd > clampedStart ? round2((clampedEnd - clampedStart) / 3_600_000) : 0;
    if (clampedEnd > clampedStart) redIntervals.push({ startMs: clampedStart, endMs: clampedEnd });

    // Associated culprit runs overlapping this streak
    const streakCulpritS = culpritRuns
      .filter((c) => c.createdAt >= first.createdAt && c.createdAt <= (fixedAt ?? untilIso))
      .reduce((s, c) => s + c.runnerS, 0);
    const streakRedS = inWindowRed.reduce((s, r) => s + r.runnerS, 0);

    const primaryTest =
      failedTests[0]?.name ??
      (stepRows[0] ? `${String(stepRows[0].name).slice(0, 80)}` : null) ??
      (jobRows.find((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out')?.name as string | null) ??
      null;

    breaks.push({
      id: `${repo}#${first.runId}`,
      repo,
      cause,
      pr,
      test: primaryTest,
      startedAt,
      detectedAt,
      fixedAt,
      breakToDetectMin: Number.isFinite(detectMs - startMs) ? round1(Math.max(0, (detectMs - startMs) / 60_000)) : null,
      breakToFixMin: fixedAt && Number.isFinite(endMs - startMs) ? round1(Math.max(0, (endMs - startMs) / 60_000)) : null,
      redHours,
      runnerHours: round2((streakRedS + streakCulpritS) / 3600),
      redRuns: inWindowRed.length,
    });
  }

  return { breaks, redIntervals, redMainRunnerHours: round2(redMainRunnerS / 3600) };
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
  const { breaks, redIntervals, redMainRunnerHours } = await deriveMainBreaks(h, repo, sinceIso, untilIso, read);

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

  // 4. Jobs by name & green cache hit rate
  const jobAgg = await read(
    `SELECT j.name, count(*) AS runs, sum(coalesce(j.run_s, 0)) AS run_s,
            sum(CASE WHEN j.cache_hit = 1 THEN 1 ELSE 0 END) AS hits,
            sum(CASE WHEN j.cache_hit = 0 THEN 1 ELSE 0 END) AS misses
       FROM ci_jobs j JOIN ci_runs r ON r.repo = j.repo AND r.run_id = j.run_id AND r.attempt = j.attempt
      WHERE r.repo = ? AND r.created_at >= ? AND r.created_at < ? AND coalesce(j.run_s, 0) > 0
      GROUP BY j.name ORDER BY run_s DESC LIMIT 15`,
    repo,
    sinceIso,
    untilIso,
  );
  const byJob = jobAgg.map((j) => ({
    job: String(j.name),
    runs: Number(j.runs),
    runnerHours: round2(Number(j.run_s ?? 0) / 3600),
  }));
  const greenHits = jobAgg.reduce((s, j) => s + Number(j.hits ?? 0), 0);
  const greenMisses = jobAgg.reduce((s, j) => s + Number(j.misses ?? 0), 0);
  const greenTotal = greenHits + greenMisses;
  const greenCacheHitPct = greenTotal > 0 ? round1((100 * greenHits) / greenTotal) : null;

  // 5. Steps by category
  const stepAgg = await read(
    `SELECT s.category, sum(coalesce(s.run_s, 0)) AS run_s
       FROM ci_steps s JOIN ci_runs r ON r.repo = s.repo AND r.run_id = s.run_id AND r.attempt = s.attempt
      WHERE r.repo = ? AND r.created_at >= ? AND r.created_at < ?
      GROUP BY s.category ORDER BY run_s DESC`,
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
          AND cr.reason IN ('pr-gate', 'recheck') AND cr.conclusion = 'failure'`,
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

  // 7. Speed: PR opened -> merged and 5-way breakdown per merged PR
  const openedToMerged: number[] = [];
  const runnerWaits: number[] = [];
  const builds: number[] = [];
  const testsArr: number[] = [];
  const rerunsArr: number[] = [];
  const redWaits: number[] = [];

  if (mergedPrs > 0) {
    const prNums = prRows.map((p) => Number(p.pr));
    const prSet = new Set(prNums);
    // Fetch all PR runs and step category sums for these PRs (look back 14 days before window start for PRs opened earlier)
    const prRunSince = new Date(Date.parse(sinceIso) - 14 * DAY_MS).toISOString();
    const prRuns = await read(
      `SELECT pr, run_id, attempt, reason, conclusion, created_at, completed_at,
              coalesce(queue_s, 0) AS queue_s, coalesce(run_s, 0) AS run_s
         FROM ci_runs
        WHERE repo = ? AND pr IS NOT NULL AND reason IN ('pr-gate', 'recheck') AND created_at >= ? AND created_at < ?
        ORDER BY created_at ASC`,
      repo,
      prRunSince,
      untilIso,
    );
    const runsByPr = new Map<number, Row[]>();
    for (const r of prRuns) {
      const pr = Number(r.pr);
      if (!prSet.has(pr)) continue;
      const list = runsByPr.get(pr) ?? [];
      list.push(r);
      runsByPr.set(pr, list);
    }
    const prStepRows = await read(
      `SELECT r.pr, s.category, sum(coalesce(s.run_s, 0)) AS run_s
         FROM ci_steps s JOIN ci_runs r ON r.repo = s.repo AND r.run_id = s.run_id AND r.attempt = s.attempt
        WHERE r.repo = ? AND r.pr IS NOT NULL AND r.reason IN ('pr-gate', 'recheck') AND r.created_at >= ? AND r.created_at < ?
        GROUP BY r.pr, s.category`,
      repo,
      prRunSince,
      untilIso,
    );
    const stepsByPr = new Map<number, { buildS: number; testS: number }>();
    for (const s of prStepRows) {
      const pr = Number(s.pr);
      if (!prSet.has(pr)) continue;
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
  if (opts.spend) {
    for (const p of prRows) {
      const reqId = p.request as string | null;
      if (!reqId) continue;
      const reqSpend = opts.spend.request(reqId);
      if (!reqSpend || reqSpend.turns <= 0) continue;
      agentSamplePrs++;
      const reqTok = allTokens(reqSpend.total);
      totalTurns += reqSpend.turns;
      totalTokens += reqTok;
      // After-push phase share from SpendStore's measured phaseDays meter (fallback 0.35 if phase meter empty)
      let afterPushUsd = 0;
      let allPhaseUsd = 0;
      for (const d of Object.values(reqSpend.phaseDays ?? {})) {
        const ap = d['after-push'] ?? 0;
        const tot = (d.research ?? 0) + (d.implement ?? 0) + ap;
        afterPushUsd += ap;
        allPhaseUsd += tot;
      }
      const afterPushShare = allPhaseUsd > 0 ? Math.min(1, afterPushUsd / allPhaseUsd) : 0.35;
      ciTurns += reqSpend.turns * afterPushShare;
      ciTokens += reqTok * afterPushShare;
    }
  }

  // 9. Aggregate main health & waste
  const byCause: Record<MainBreakCause, { breaks: number; runnerHours: number }> = {
    'gate-missed': { breaks: 0, runnerHours: 0 },
    'merge-clash': { breaks: 0, runnerHours: 0 },
    infrastructure: { breaks: 0, runnerHours: 0 },
    flaky: { breaks: 0, runnerHours: 0 },
  };
  for (const b of breaks) {
    byCause[b.cause].breaks++;
    byCause[b.cause].runnerHours = round2(byCause[b.cause].runnerHours + b.runnerHours);
  }
  const mainRedHours = round2(breaks.reduce((s, b) => s + b.redHours, 0));
  const breaksPerMergedPrPct = mergedPrs > 0 ? round2((100 * breaks.length) / mergedPrs) : null;
  const breakToDetectMinP50 = percentile(breaks.map((b) => b.breakToDetectMin).filter((x): x is number => x !== null), 50);
  const breakToFixMinP50 = percentile(breaks.map((b) => b.breakToFixMin).filter((x): x is number => x !== null), 50);
  const breakToFixMinP90 = percentile(breaks.map((b) => b.breakToFixMin).filter((x): x is number => x !== null), 90);

  const totalRunnerHours = round2(totalRunnerS / 3600);
  const runnerHoursPerMergedPr = mergedPrs > 0 ? round2(totalRunnerHours / mergedPrs) : null;
  const wasteCancelled = round2(cancelledS / 3600);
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
    main_red_hours_per_day: round2(mainRedHours / days),
    break_to_fix_min_p50: breakToFixMinP50,
    runner_h_per_merged_pr: runnerHoursPerMergedPr,
    wasted_runner_h_per_day: round2(wasteTotal / days),
    green_cache_hit_pct: greenCacheHitPct,
    pr_merge_min_p50: speed.openedToMergedMin.p50,
    pr_merge_min_p90: speed.openedToMergedMin.p90,
    pr_queue_min_p50: speed.runnerWaitMin.p50,
    agent_ci_turns_per_pr: agentSamplePrs > 0 ? round1(ciTurns / agentSamplePrs) : null,
    agent_ci_tokens_per_pr: agentSamplePrs > 0 ? Math.round(ciTokens / agentSamplePrs) : null,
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
        breaks: breaks.length,
        breaksPerMergedPrPct,
        mainRedHours,
        breakToDetectMinP50,
        breakToFixMinP50,
        breakToFixMinP90,
        byCause,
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
  const points: CiDailyPoint[] = [];
  const endDayMs = Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), new Date(nowMs).getUTCDate()) + DAY_MS;
  for (let i = trendDays - 1; i >= 0; i--) {
    const startMs = endDayMs - (i + 1) * DAY_MS;
    const stopMs = Math.min(endDayMs - i * DAY_MS, nowMs);
    if (stopMs <= startMs) continue;
    const sinceIso = new Date(startMs).toISOString();
    const untilIso = new Date(stopMs).toISOString();
    const { snapshot } = await deriveWindowSnapshot(h, { repo, sinceIso, untilIso, read });
    points.push({
      day: sinceIso.slice(0, 10),
      mergedPrs: snapshot.mergedPrs,
      breaks: snapshot.mainHealth.breaks,
      breaksPerMergedPrPct: snapshot.mainHealth.breaksPerMergedPrPct,
      mainRedHours: snapshot.mainHealth.mainRedHours,
      runnerHours: snapshot.cost.totalRunnerHours,
      runnerHoursPerMergedPr: snapshot.cost.runnerHoursPerMergedPr,
      wastedRunnerHours: snapshot.cost.waste.totalRunnerHours,
      prMergeMinP50: snapshot.speed.openedToMergedMin.p50,
      prMergeMinP90: snapshot.speed.openedToMergedMin.p90,
    });
  }
  return points;
}

/**
 * The ONE cheap scoreboard query (w10240): today (last 24h), previous 7 days, change, top causes by cost,
 * daily trend, markers, and optional before/after comparison for a given date or PR.
 */
export async function buildScoreboard(
  h: TestHistory,
  opts: {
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
  },
): Promise<CiScoreboardReply> {
  const nowMs = opts.nowMs ?? Date.now();
  const read: ReadRows = opts.read ?? ((sql, ...args) => h.allApart(sql, ...args));
  const untilIso = new Date(nowMs).toISOString();
  const todaySince = new Date(nowMs - DAY_MS).toISOString();
  const prev7Since = new Date(nowMs - 8 * DAY_MS).toISOString();

  const [todayRes, prev7Res, trend, markerRows] = await Promise.all([
    deriveWindowSnapshot(h, { repo: opts.repo, sinceIso: todaySince, untilIso, spend: opts.spend, read }),
    deriveWindowSnapshot(h, { repo: opts.repo, sinceIso: prev7Since, untilIso: todaySince, spend: opts.spend, read }),
    deriveDailyTrend(h, opts.repo, nowMs, Math.min(30, Math.max(1, opts.trendDays ?? 14)), read),
    read('SELECT id, repo, at, pr, request, label, by, created_at FROM ci_markers WHERE repo = ? ORDER BY at DESC LIMIT 50', opts.repo),
  ]);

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
    registryPath: 'shared/ciMetrics.ts',
    today: todayRes.snapshot,
    prev7d: prev7Res.snapshot,
    trend,
    markers,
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
      `queue p50 ${s.prev7d.speed.runnerWaitMin.p50 ?? '—'}m | build p50 ${s.prev7d.speed.buildMin.p50 ?? '—'}m | tests p50 ${s.prev7d.speed.testsMin.p50 ?? '—'}m | ` +
      `reruns p50 ${s.prev7d.speed.rerunsMin.p50 ?? '—'}m | red-main wait p50 ${s.prev7d.speed.redMainWaitMin.p50 ?? '—'}m`,
  );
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
