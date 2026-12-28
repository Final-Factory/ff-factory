// Single source of truth for CI metrics (w10240): every metric tracked on the scoreboard and portal page is
// defined here with the optimization goal it serves, the decision it informs, and its lifecycle status.
// Adding a metric is one entry here; retiring a metric sets status: 'retired' (stops new collection/display
// while historical rows in ci_metric_history stay readable until normal retention clean-up).

export type CiMetricGroup = 'main-health' | 'cost' | 'speed' | 'agent';
export type CiMetricUnit = 'pct' | 'hours' | 'min' | 'runner-h' | 'turns' | 'tokens' | 'count' | 'ratio';
export type CiMetricDirection = 'lower-is-better' | 'higher-is-better';
export type CiMetricStatus = 'active' | 'retired';

export type MainBreakCause = 'gate-missed' | 'merge-clash' | 'other-os' | 'infrastructure' | 'flaky' | 'timed-out';
export const MAIN_BREAK_CAUSES = ['gate-missed', 'merge-clash', 'other-os', 'infrastructure', 'flaky', 'timed-out'] as const satisfies readonly MainBreakCause[];
export const MAIN_BREAK_CAUSE_LABEL: Record<MainBreakCause, string> = {
  'gate-missed': 'gate did not run the test',
  'merge-clash': 'clash with a newer merge',
  'other-os': 'compiles on one OS only',
  infrastructure: 'infrastructure',
  flaky: 'flaky',
  'timed-out': 'ran out of time',
};
/** The causes a merge is at fault for; main also goes red for a flaky test, a machine fault, or a step time-limit hit (w10822, w11419). */
export const MERGE_BREAK_CAUSES = ['gate-missed', 'merge-clash', 'other-os'] as const satisfies readonly MainBreakCause[];
/** What a break shows as its pull request when no verdict or fix names one. */
export const NO_CULPRIT_LABEL = 'not established';

export interface CiMetricDef {
  id: string;
  group: CiMetricGroup;
  label: string;
  unit: CiMetricUnit;
  direction: CiMetricDirection;
  /** The optimization goal this metric serves. */
  goal: string;
  /** The concrete decision this metric informs; leave out any metric that informs no decision. */
  decision: string;
  status: CiMetricStatus;
  retiredAt?: string;
  retiredReason?: string;
}

/**
 * The canonical CI metric registry (w10240).
 * Every active metric informs a specific engineering or scheduling decision.
 */
export const CI_METRICS: readonly CiMetricDef[] = [
  // Main health
  {
    id: 'breaks_per_merged_pr_pct',
    group: 'main-health',
    label: 'Main breaks / merged PR (all red causes)',
    unit: 'pct',
    direction: 'lower-is-better',
    goal: 'Reduce main failures for FFU and FF1',
    decision: 'Tighten PR gate selection or pre-merge freshness check when break rate rises',
    status: 'active',
  },
  {
    id: 'merge_breaks_per_merged_pr_pct',
    group: 'main-health',
    label: 'Main breaks / merged PR (caused by a merge)',
    unit: 'pct',
    direction: 'lower-is-better',
    goal: 'Reduce main failures for FFU and FF1',
    decision: 'Judge gate changes on this one; when only the all-causes rate rises, fix the flaky test or the machine instead',
    status: 'active',
  },
  {
    id: 'main_red_hours_per_day',
    group: 'main-health',
    label: 'Main hours red / day',
    unit: 'hours',
    direction: 'lower-is-better',
    goal: 'Keep trunk green so merges and workers are not blocked by trunk-red holds',
    decision: 'Prioritize faster revert/fix-PR merge ordering when red time climbs',
    status: 'active',
  },
  {
    id: 'break_to_fix_min_p50',
    group: 'main-health',
    label: 'Break -> fixed (median)',
    unit: 'min',
    direction: 'lower-is-better',
    goal: 'Minimize time main stays broken after a bad merge',
    decision: 'Tune culprit bisect speed, early alerts, or fix-PR priority when recovery slows',
    status: 'active',
  },
  // Cost
  {
    id: 'runner_h_per_merged_pr',
    group: 'cost',
    label: 'Runner-hours / merged PR',
    unit: 'runner-h',
    direction: 'lower-is-better',
    goal: 'Reduce CI CPU and runner time per delivered change',
    decision: 'Optimize compile/test/cache steps or recheck scope when runner cost per PR grows',
    status: 'active',
  },
  {
    id: 'gates_per_merged_pr',
    group: 'cost',
    label: 'Gates / merged PR',
    unit: 'ratio',
    direction: 'lower-is-better',
    goal: 'Prevent CI death spirals where a growing PR backlog multiplies repeat gates per merge (w10758)',
    decision: 'Investigate stale-branch recheck loops, queue wait, or API throttling when gates/merge climbs with backlog',
    status: 'active',
  },
  {
    id: 'wasted_runner_h_per_day',
    group: 'cost',
    label: 'Wasted runner-hours / day',
    unit: 'runner-h',
    direction: 'lower-is-better',
    goal: 'Eliminate runner time spent on cancellations, repeats, flakes, and red-main runs',
    decision: 'Fix top waste driver (flaky tests, concurrency cancellations, or broken-main reruns)',
    status: 'active',
  },
  {
    id: 'green_cache_hit_pct',
    group: 'cost',
    label: '.ffu-green cache hit rate',
    unit: 'pct',
    direction: 'higher-is-better',
    goal: 'Find the earlier green of a change that already passed, on whichever runner its next run lands',
    decision: 'Fix the restore of the mark (cache key, compression, file owners) when the rate drops',
    status: 'active',
  },
  // Speed
  {
    id: 'pr_merge_min_p50',
    group: 'speed',
    label: 'PR opened -> merged (p50)',
    unit: 'min',
    direction: 'lower-is-better',
    goal: 'Maximize dev velocity and PR turnaround',
    decision: 'Target the dominant bottleneck (queue wait, build, tests, or red-main wait)',
    status: 'active',
  },
  {
    id: 'pr_merge_min_p90',
    group: 'speed',
    label: 'PR opened -> merged (p90)',
    unit: 'min',
    direction: 'lower-is-better',
    goal: 'Eliminate tail latency that stalls workers and causes merge clashes',
    decision: 'Investigate queue starvation, long reruns, or red-main pileups when p90 spikes',
    status: 'active',
  },
  {
    id: 'pr_queue_min_p50',
    group: 'speed',
    label: 'PR runner queue wait (p50)',
    unit: 'min',
    direction: 'lower-is-better',
    goal: 'Keep PR gates moving without adding runners',
    decision: 'Cut runner-hours per PR or adjust CI priority throttle when queue wait climbs',
    status: 'active',
  },
  // Agent time
  {
    id: 'agent_ci_turns_per_pr',
    group: 'agent',
    label: 'Agent CI/after-push turns / PR',
    unit: 'turns',
    direction: 'lower-is-better',
    goal: 'Minimize worker turns spent on CI waits, failures, and reruns',
    decision: 'Fix flaky CI gates, stale-branch races, or trunk-red holds driving extra worker turns',
    status: 'active',
  },
  {
    id: 'agent_ci_tokens_per_pr',
    group: 'agent',
    label: 'Agent CI/after-push tokens / PR',
    unit: 'tokens',
    direction: 'lower-is-better',
    goal: 'Minimize token spend on CI retries and post-push churn',
    decision: 'Reduce post-push rework and CI failure loops when token cost per PR rises',
    status: 'active',
  },
  {
    id: 'agent_other_turns_per_pr',
    group: 'agent',
    label: 'Agent turns after a merge or building the next PR / PR',
    unit: 'turns',
    direction: 'lower-is-better',
    goal: 'Show work outside a PR\'s own CI phase apart, so the after-push turns measure that PR only',
    decision: 'Read a fall in after-push turns beside this one: turns that only moved here are no saving',
    status: 'active',
  },
];

export const activeCiMetrics = (): CiMetricDef[] => CI_METRICS.filter((m) => m.status === 'active');
export const retiredCiMetrics = (): CiMetricDef[] => CI_METRICS.filter((m) => m.status === 'retired');
export const ciMetricById = (id: string): CiMetricDef | undefined => CI_METRICS.find((m) => m.id === id);

export function formatMetricValue(def: Pick<CiMetricDef, 'unit'>, val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  switch (def.unit) {
    case 'pct':
      return `${val.toFixed(1)}%`;
    case 'hours':
      return `${val.toFixed(2)}h`;
    case 'runner-h':
      return `${val.toFixed(2)} rh`;
    case 'min':
      return `${val.toFixed(1)}m`;
    case 'turns':
      return `${val.toFixed(1)}`;
    case 'tokens':
      return val >= 1_000_000 ? `${(val / 1_000_000).toFixed(2)}M` : val >= 1_000 ? `${(val / 1_000).toFixed(0)}k` : `${Math.round(val)}`;
    case 'count':
      return `${Math.round(val)}`;
    case 'ratio':
      return `${val.toFixed(2)}`;
  }
}

export function metricChangeState(def: Pick<CiMetricDef, 'direction'>, before: number | null, after: number | null): 'better' | 'worse' | 'flat' {
  if (before === null || after === null || !Number.isFinite(before) || !Number.isFinite(after)) return 'flat';
  const diff = after - before;
  if (Math.abs(diff) < 1e-6) return 'flat';
  const rel = Math.abs(before) > 1e-6 ? Math.abs(diff / before) : 1;
  if (rel < 0.05) return 'flat';
  if (def.direction === 'lower-is-better') return diff < 0 ? 'better' : 'worse';
  return diff > 0 ? 'better' : 'worse';
}

// ---------------------------------------------------------------- shared API & scoreboard shapes

export interface MainBreakSummary {
  id: string;
  repo: string;
  cause: MainBreakCause;
  /** The pull request a merged fix, a test's failure or the culprit job names; null: not established (w10822). */
  pr: number | null;
  test: string | null;
  startedAt: string;
  detectedAt: string;
  fixedAt: string | null;
  breakToDetectMin: number | null;
  breakToFixMin: number | null;
  redHours: number;
  /** Its share of the red batches' and culprit runs' time: a batch red for two breaks is split between them. */
  runnerHours: number;
  redRuns: number;
  /** It began before the window asked for (w10304): shown, but counted in the window it began in. */
  carriedIn?: boolean;
  /** A failed job's log of one of its red runs could not be read (w11629), so the cause may miss what only the log says. */
  logUnreadable?: boolean;
  /** The runner said the failure was flaky and blocked nothing (w11782): in the flaky figures, not one of main's breaks. */
  nonBlocking?: boolean;
}

export interface CostCauseRow {
  kind: 'break-cause' | 'waste' | 'step' | 'reason';
  name: string;
  runnerHours: number;
  sharePct: number;
  count: number;
}

export interface SpeedBreakdown {
  mergedPrs: number;
  openedToMergedMin: { p50: number | null; p90: number | null; mean: number | null };
  runnerWaitMin: { p50: number | null; p90: number | null };
  /** No gate going since one was cancelled: held back by the CI queue, or waiting for its worker (w10941). */
  heldBackMin: { p50: number | null; p90: number | null };
  buildMin: { p50: number | null; p90: number | null };
  testsMin: { p50: number | null; p90: number | null };
  rerunsMin: { p50: number | null; p90: number | null };
  redMainWaitMin: { p50: number | null; p90: number | null };
}

/** A window's break rates over the merges main was tested with, and the merges it was not yet (w10994). */
export interface MergeCoverage {
  /** Pull requests merged to main in the window: the covered and the uncovered. */
  merges: number;
  /** Held by a full run of main that finished green or red. */
  coveredMerges: number;
  uncoveredMerges: number;
  breaksPerCoveredMergePct: number | null;
  mergeBreaksPerCoveredMergePct: number | null;
  oldestUncoveredAt: string | null;
  oldestUncoveredAgeMin: number | null;
  /** From the merge to the end of the first run that held it, of the covered merges. */
  mergeToCoveredMin: { p50: number | null; p90: number | null };
  /** Finished full runs whose commits are not read from GitHub yet: while there are any, the covered merges are a lower bound. */
  unreadRuns: number;
}

export interface CiWindowSnapshot {
  repo: string;
  since: string;
  until: string;
  days: number;
  mergedPrs: number;
  totalRuns: number;
  metrics: Record<string, number | null>;
  mainHealth: {
    breaks: number;
    breaksPerMergedPrPct: number | null;
    /** Of `breaks`, those a merge caused: not a flaky test or a machine fault (w10822). */
    mergeBreaks: number;
    mergeBreaksPerMergedPrPct: number | null;
    mainRedHours: number;
    breakToDetectMinP50: number | null;
    breakToFixMinP50: number | null;
    breakToFixMinP90: number | null;
    byCause: Record<MainBreakCause, { breaks: number; runnerHours: number }>;
    /** Of `byCause.flaky`, those that blocked nothing, and so are not in `breaks` (w11782). Absent in a snapshot from before. */
    nonBlockingFlakes?: number;
    /** Of the scoreboard's today and prev7d only. */
    coverage?: MergeCoverage;
  };
  cost: {
    totalRunnerHours: number;
    runnerHoursPerMergedPr: number | null;
    byReason: Record<string, { runs: number; runnerHours: number }>;
    byJob: { job: string; runs: number; runnerHours: number }[];
    byStepCategory: Record<string, { runnerHours: number; sharePct: number }>;
    waste: {
      totalRunnerHours: number;
      cancelled: number;
      /** Same workflow run again after a green run of the same (PR, SHA) — counted in totalRunnerHours. */
      repeats: number;
      brokenMainFails: number;
      flakyReruns: number;
      redMain: number;
      /** Re-runs of the same (PR, SHA, workflow) after a failed or cancelled attempt (shown apart, excluded from waste). */
      rerunAfterFailOrCancel: number;
      /** Re-runs of an attempt that never started on a runner (shown apart, excluded from waste). */
      rerunAfterNeverStarted: number;
    };
    greenCache: { hits: number; misses: number; hitPct: number | null };
  };
  speed: SpeedBreakdown;
  agent: {
    samplePrs: number;
    basis: 'measured-spend' | 'unavailable';
    turnsPerPr: number | null;
    tokensPerPr: number | null;
    ciTurnsPerPr: number | null;
    ciTokensPerPr: number | null;
  };
  topCausesByCost: CostCauseRow[];
}

export interface CiMarker {
  id: number;
  repo: string;
  at: string;
  pr: number | null;
  request: string | null;
  label: string;
  by: string;
  createdAt: string;
}

export interface CiDailyPoint {
  day: string;
  mergedPrs: number;
  breaks: number;
  breaksPerMergedPrPct: number | null;
  mergeBreaks: number;
  mainRedHours: number;
  runnerHours: number;
  runnerHoursPerMergedPr: number | null;
  wastedRunnerHours: number;
  prMergeMinP50: number | null;
  prMergeMinP90: number | null;
}

export interface BacklogThroughputRow {
  bucket: string;
  hours: number;
  avgOpen: number;
  mergedPrs: number;
  mergesPerHour: number;
  gates: number;
  gatesPerMerge: number | null;
}

/** Why a run of ffu's main says nothing of the Linux graphics card tests, its job `check (Linux)` (w11800). */
export interface LinuxGpuGap {
  /** `not-run`: the run had no such job. `unfinished`: it had one that ended with no result (cancelled, skipped). */
  state: 'not-run' | 'unfinished';
  /** The run left the job out because biscuit, the only computer with a Linux graphics card, was offline. */
  offline: boolean;
  /** When the last one that finished, green or red, completed; null: not known. */
  since: string | null;
}

/** Main's newest full run that finished green or red. */
export interface MainRunState {
  runId: number;
  green: boolean;
  completedAt: string;
  /** Set when its Linux graphics card tests did not run: its green is no pass of them. */
  linuxGpu?: LinuxGpuGap;
}

export interface CiScoreboardReply {
  repo: string;
  generatedAt: string;
  /** ffu only (w11800). */
  mainRun?: MainRunState;
  registryPath: string;
  today: CiWindowSnapshot;
  prev7d: CiWindowSnapshot;
  trend: CiDailyPoint[];
  markers: CiMarker[];
  backlogThroughput?: BacklogThroughputRow[];
  comparison?: {
    pivotAt: string;
    pivotLabel: string;
    windowDays: number;
    before: CiWindowSnapshot;
    after: CiWindowSnapshot;
  };
  comparisonNote?: string;
  retiredHistory?: { metricId: string; label: string; retiredAt?: string; retiredReason?: string; daysRecorded: number; lastDay?: string; lastValue?: number }[];
}

const utcMinute = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')}Z`;

/** The line shown beside main's green or red when its Linux graphics card tests did not run (w11800). */
export function linuxGpuText(g: LinuxGpuGap): string {
  const what = g.state === 'unfinished' ? 'did not finish' : `not run (${g.offline ? 'biscuit offline' : 'reason not known'})`;
  return `Linux graphics card tests ${what}${g.since ? `${g.state === 'unfinished' ? '; last finished' : ' since'} ${utcMinute(g.since)}` : ''}`;
}

/** Main's newest full run in a line, for the text scoreboard, ci_breaks and the daily check. */
export function mainRunText(r: MainRunState): string {
  return `main's newest full run: ${r.green ? 'green' : 'red'} (run ${r.runId}, finished ${utcMinute(r.completedAt)})${r.linuxGpu ? `. ${linuxGpuText(r.linuxGpu)}` : ''}`;
}

const minutesText = (m: number | null) => (m === null ? '—' : m < 120 ? `${m} min` : `${(m / 60).toFixed(1)} h`);

/** One window's covered-merge figures in a line (w10994): the text scoreboard's and the portal page's. */
export function coverageText(c: MergeCoverage): string {
  const pct = (n: number | null) => (n === null ? '—' : `${n.toFixed(1)}%`);
  return [
    `breaks ${pct(c.breaksPerCoveredMergePct)} red for any cause, ${pct(c.mergeBreaksPerCoveredMergePct)} caused by a merge, of ${c.coveredMerges} covered merges`,
    `${c.uncoveredMerges} of ${c.merges} not covered yet${c.oldestUncoveredAgeMin === null ? '' : ` (oldest merged ${minutesText(c.oldestUncoveredAgeMin)} ago)`}`,
    `merge to end of covering run p50 ${c.mergeToCoveredMin.p50 ?? '—'} min / p90 ${c.mergeToCoveredMin.p90 ?? '—'} min`,
    ...(c.unreadRuns ? [`the commits of ${c.unreadRuns} finished runs are not read yet, so more merges may be covered`] : []),
  ].join('; ');
}
