// Daily CI metrics check (w10240): once a day, snapshots active metrics into ci_metric_history (retired metrics
// stop being collected while their history stays readable) and compares the last 24h against the previous 7 days
// for Final-Factory/ffu and Final-Factory/FinalFactory. When a number clearly worsens or one cause exceeds its
// threshold, files one de-duplicated fix request with measured evidence (capped per day, silent on normal days).
// Never changes gates, runners, or tests by itself.
import type { Config } from './config.ts';
import type { Identity } from './identity.ts';
import type { Orchestrators } from './orchestrators.ts';
import type { SpendStore } from './spend.ts';
import type { Store } from './store.ts';
import { dryRun } from './dryRun.ts';
import { autoApproveProblem, capProblem, intakeSettings } from './intakeRules.ts';
import { testHistorySettings } from './testHistoryCi.ts';
import { buildScoreboard, deriveWindowSnapshot } from './ciMetrics.ts';
import type { TestHistory } from './testHistory.ts';
import {
  activeCiMetrics,
  MAIN_BREAK_CAUSE_LABEL,
  MAIN_BREAK_CAUSES,
  mainRunText,
  type CiWindowSnapshot,
  type MainRunState,
} from '../shared/ciMetrics.ts';
import type { CiHold, WorkSource, WorkTriage } from '../shared/types.ts';

const EVERY_MS = 30 * 60_000;
const INITIAL_DELAY_MS = 120_000;
const KINDS = ['master-batch'] as const;
const MAX_DAILY_FILINGS = 2;
const DEFAULT_HOUR_UTC = 9;
const DAY_MS = 86_400_000;
/** w11824: one-time recount of stored ci_metric_history days under the cancelled-red main-batch rule. */
const RECOUNT_META_KEY = 'ci_metrics_recount_w11824';
const RECOUNT_METRICS: readonly string[] = [
  'breaks_per_merged_pr_pct',
  'merge_breaks_per_merged_pr_pct',
  'main_red_hours_per_day',
  'break_to_fix_min_p50',
  'wasted_runner_h_per_day',
];

export interface DailyThresholds {
  /** Minimum merged PRs in 24h before rate/speed alerts can fire (prevents quiet-day false alarms). */
  minMergedPrs: number;
  /** Minimum CI runs in 24h before cost/waste alerts can fire. */
  minRuns: number;
  /** Main breaks/merged PR (%): fire when breaks >= minBreaks AND rate >= max(prev7d * factor, floorPct). */
  minBreaks: number;
  breakRateFactor: number;
  breakRateFloorPct: number;
  /** Main red hours in 24h: fire when >= max(prev7dPerDay * factor, floorHours). */
  redHoursFactor: number;
  redHoursFloor: number;
  /** Single break cause runner-hours in 24h: fire when >= floorRunnerH. */
  causeCostFloorRunnerH: number;
  /** Wasted runner-hours in 24h: fire when >= max(prev7dPerDay * factor, floorRunnerH). */
  wasteFactor: number;
  wasteFloorRunnerH: number;
  /** PR opened->merged median (min): fire when mergedPrs >= minSpeedPrs AND p50 >= max(prev7d * factor, floorMin). */
  minSpeedPrs: number;
  mergeP50Factor: number;
  mergeP50FloorMin: number;
  /** Runner-hours per merged PR: fire when mergedPrs >= minSpeedPrs AND val >= max(prev7d * factor, floorRh). */
  runnerHPerPrFactor: number;
  runnerHPerPrFloor: number;
}

/**
 * Calibrated by replay on the backfilled FFU + FF1 history (w10240).
 * Silent on normal days; fires only when a metric clearly worsens or a single cause exceeds its daily cost floor.
 */
export const DAILY_THRESHOLDS: DailyThresholds = {
  minMergedPrs: 5,
  minRuns: 20,
  minBreaks: 3,
  breakRateFactor: 1.5,
  breakRateFloorPct: 5.0,
  redHoursFactor: 1.6,
  redHoursFloor: 4.0,
  causeCostFloorRunnerH: 8.0,
  wasteFactor: 1.5,
  wasteFloorRunnerH: 10.0,
  minSpeedPrs: 8,
  mergeP50Factor: 1.5,
  mergeP50FloorMin: 35.0,
  runnerHPerPrFactor: 1.5,
  runnerHPerPrFloor: 2.0,
};

export interface DailyFinding {
  kind: 'break-rate' | 'red-hours' | 'cause-cost' | 'waste' | 'merge-speed' | 'runner-cost';
  summary: string;
  severity: number;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Pure regression evaluator: compares today (24h) vs previous 7 days and returns concrete findings (empty on normal days). */
export function evaluateDailyFindings(
  today: CiWindowSnapshot,
  prev7d: CiWindowSnapshot,
  t: DailyThresholds = DAILY_THRESHOLDS,
): DailyFinding[] {
  const out: DailyFinding[] = [];
  if (today.totalRuns < t.minRuns && today.mergedPrs < t.minMergedPrs) return out;

  // 1. Main breaks per merged PR
  if (
    today.mergedPrs >= t.minMergedPrs &&
    today.mainHealth.breaks >= t.minBreaks &&
    today.mainHealth.breaksPerMergedPrPct !== null
  ) {
    const prevRate = prev7d.mainHealth.breaksPerMergedPrPct ?? 0;
    const limit = Math.max(prevRate * t.breakRateFactor, t.breakRateFloorPct);
    if (today.mainHealth.breaksPerMergedPrPct >= limit) {
      out.push({
        kind: 'break-rate',
        summary: `Main break rate rose to ${r1(today.mainHealth.breaksPerMergedPrPct)}% (${today.mainHealth.breaks}/${today.mergedPrs} PRs, ${today.mainHealth.mergeBreaks} caused by a merge) vs ${r1(prevRate)}% prev 7d (threshold ${r1(limit)}%)`,
        severity: today.mainHealth.breaksPerMergedPrPct / Math.max(limit, 1),
      });
    }
  }

  // 2. Main hours red in 24h
  const prevRedPerDay = prev7d.days > 0 ? prev7d.mainHealth.mainRedHours / prev7d.days : 0;
  const redLimit = Math.max(prevRedPerDay * t.redHoursFactor, t.redHoursFloor);
  if (today.mainHealth.mainRedHours >= redLimit) {
    out.push({
      kind: 'red-hours',
      summary: `Main was red ${r2(today.mainHealth.mainRedHours)}h in 24h vs ${r2(prevRedPerDay)}h/d prev 7d (threshold ${r2(redLimit)}h)`,
      severity: today.mainHealth.mainRedHours / Math.max(redLimit, 1),
    });
  }

  // 3. Single break cause exceeding runner-hour threshold
  for (const cause of MAIN_BREAK_CAUSES) {
    const rh = today.mainHealth.byCause[cause].runnerHours;
    if (rh >= t.causeCostFloorRunnerH) {
      out.push({
        kind: 'cause-cost',
        summary: `Main break cause "${MAIN_BREAK_CAUSE_LABEL[cause]}" cost ${r2(rh)} runner-h (${today.mainHealth.byCause[cause].breaks} breaks) in 24h (threshold ${t.causeCostFloorRunnerH} rh)`,
        severity: rh / t.causeCostFloorRunnerH,
      });
    }
  }

  // 4. Wasted runner-hours in 24h
  if (today.totalRuns >= t.minRuns) {
    const prevWastePerDay = prev7d.days > 0 ? prev7d.cost.waste.totalRunnerHours / prev7d.days : 0;
    const wasteLimit = Math.max(prevWastePerDay * t.wasteFactor, t.wasteFloorRunnerH);
    if (today.cost.waste.totalRunnerHours >= wasteLimit) {
      out.push({
        kind: 'waste',
        summary: `Wasted CI runner time rose to ${r2(today.cost.waste.totalRunnerHours)} rh in 24h (red-main ${r2(today.cost.waste.redMain)}, cancelled ${r2(today.cost.waste.cancelled)}, repeats ${r2(today.cost.waste.repeats)}, flaky ${r2(today.cost.waste.flakyReruns)}) vs ${r2(prevWastePerDay)} rh/d prev 7d`,
        severity: today.cost.waste.totalRunnerHours / Math.max(wasteLimit, 1),
      });
    }
  }

  // 5. PR opened -> merged median speed
  if (today.mergedPrs >= t.minSpeedPrs && today.speed.openedToMergedMin.p50 !== null) {
    const prevP50 = prev7d.speed.openedToMergedMin.p50 ?? 0;
    const p50Limit = Math.max(prevP50 * t.mergeP50Factor, t.mergeP50FloorMin);
    if (today.speed.openedToMergedMin.p50 >= p50Limit) {
      out.push({
        kind: 'merge-speed',
        summary: `PR merge median slowed to ${r1(today.speed.openedToMergedMin.p50)}m (p90 ${today.speed.openedToMergedMin.p90 ?? '—'}m, n=${today.mergedPrs}) vs ${r1(prevP50)}m prev 7d (threshold ${r1(p50Limit)}m)`,
        severity: today.speed.openedToMergedMin.p50 / Math.max(p50Limit, 1),
      });
    }
  }

  // 6. Runner-hours per merged PR
  if (today.mergedPrs >= t.minSpeedPrs && today.cost.runnerHoursPerMergedPr !== null) {
    const prevRh = prev7d.cost.runnerHoursPerMergedPr ?? 0;
    const rhLimit = Math.max(prevRh * t.runnerHPerPrFactor, t.runnerHPerPrFloor);
    if (today.cost.runnerHoursPerMergedPr >= rhLimit) {
      out.push({
        kind: 'runner-cost',
        summary: `Runner cost rose to ${r2(today.cost.runnerHoursPerMergedPr)} rh/merged PR vs ${r2(prevRh)} rh/PR prev 7d (threshold ${r2(rhLimit)} rh/PR)`,
        severity: today.cost.runnerHoursPerMergedPr / Math.max(rhLimit, 1),
      });
    }
  }

  out.sort((a, b) => b.severity - a.severity);
  return out;
}

export interface CiMetricsDailyDeps {
  cfg: Pick<Config, 'dataDir' | 'testHistory' | 'gateTuning' | 'intake' | 'ciDeathSpiralAlert'>;
  history: TestHistory;
  store?: Pick<Store, 'work'>;
  identity?: Pick<Identity, 'systemPayer'>;
  orchestrators?: Pick<Orchestrators, 'fileIntake'> & Partial<Pick<Orchestrators, 'allCiHolds'>>;
  spend?: Pick<SpendStore, 'request'>;
  /** w10758: post a death-spiral alert line to lothsahn's FF Factory chat. */
  alertChat?: (text: string) => void;
  now?: () => number;
  log?: (line: string) => void;
  thresholds?: DailyThresholds;
}

export type MassMergeHoldSpan = Pick<CiHold, 'id' | 'repo' | 'kind' | 'at' | 'cleared'>;

/** w11430: first mass-merge hold on `repo` whose active span overlaps [windowStartMs, windowEndMs). Trunk-red holds are NOT skipped. */
export function overlappingMassMergeHold(
  holds: readonly MassMergeHoldSpan[],
  repo: string,
  windowStartMs: number,
  windowEndMs: number,
): MassMergeHoldSpan | undefined {
  const target = repo.toLowerCase();
  for (const h of holds) {
    if (h.kind !== 'mass-merge') continue;
    if (h.repo.toLowerCase() !== target) continue;
    const startMs = Date.parse(h.at);
    if (!Number.isFinite(startMs)) continue;
    const endMs = h.cleared ? Date.parse(h.cleared.at) : Infinity;
    if (h.cleared && !Number.isFinite(endMs)) continue;
    if (startMs < windowEndMs && endMs > windowStartMs) return h;
  }
  return undefined;
}

export interface DeathSpiralInput {
  repo: string;
  recentMergedPrs: number;
  recentGatesPerMerge: number | null;
  baselineGatesPerMerge: number | null;
  backlogNow: number;
  backlogPrev: number;
  /** w11430: mass-merge hold overlapping the 6h window; suppresses the alert when present. */
  massMergeHold?: MassMergeHoldSpan;
}

export const DEATH_SPIRAL_THRESHOLDS = {
  minMergedPrs: 8,
  minBacklog: 25,
  minBacklogGrowth: 5,
  gatesPerMergeFloor: 2.6,
  gatesPerMergeFactor: 1.25,
  cooldownMs: 6 * 3_600_000,
};

/** w10758: pure death-spiral detector — fires only when gates/merge rises while the open PR backlog grows. */
export function evaluateDeathSpiral(input: DeathSpiralInput): string | undefined {
  if (input.massMergeHold) return undefined;
  const t = DEATH_SPIRAL_THRESHOLDS;
  if (input.recentMergedPrs < t.minMergedPrs || input.recentGatesPerMerge === null) return undefined;
  if (input.backlogNow < t.minBacklog || input.backlogNow - input.backlogPrev < t.minBacklogGrowth) return undefined;
  const base = input.baselineGatesPerMerge ?? 0;
  const limit = Math.max(base * t.gatesPerMergeFactor, t.gatesPerMergeFloor);
  if (input.recentGatesPerMerge < limit) return undefined;
  return (
    `CI death-spiral alert (${input.repo}): gates/merged PR rose to ${r2(input.recentGatesPerMerge)} ` +
    `(vs ${base > 0 ? r2(base) : 'n/a'} prior 24h, limit ${r2(limit)}) while open PR backlog grew from ` +
    `${input.backlogPrev} to ${input.backlogNow} (+${input.backlogNow - input.backlogPrev}). ` +
    `Run test_history {query: "ci_scoreboard", repo: "${input.repo.split('/').pop() ?? input.repo}"} to inspect.`
  );
}

export interface DailyRunResult {
  day: string;
  repos: { repo: string; findings: DailyFinding[]; filed?: string; skipped?: string }[];
}

export class CiMetricsDailyJob {
  private timer?: NodeJS.Timeout;
  private startTimer?: NodeJS.Timeout;
  private busy = false;
  private readonly d: CiMetricsDailyDeps;

  constructor(d: CiMetricsDailyDeps) {
    this.d = d;
  }

  start() {
    if (dryRun()) return this;
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    this.timer.unref?.();
    this.startTimer = setTimeout(() => void this.tick(), INITIAL_DELAY_MS);
    this.startTimer.unref?.();
    return this;
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    if (this.startTimer) clearTimeout(this.startTimer);
  }

  /** Run once per UTC day after hourUtc (default 9 UTC), plus 30-min death-spiral check (w10758). */
  async tick(): Promise<DailyRunResult | undefined> {
    const s = testHistorySettings(this.d.cfg);
    if (!s.enabled || this.busy) return undefined;
    const now = (this.d.now ?? Date.now)();
    await this.checkDeathSpiral(now).catch((e: Error) => this.d.log?.(`ci death-spiral check: ${e.message}`));
    await this.recountStoredDays(now).catch((e: Error) => this.d.log?.(`ci metrics recount: ${e.message}`));
    const day = new Date(now).toISOString().slice(0, 10);
    const lastDay = this.d.history.meta('ci_metrics_daily_day');
    const hourUtc = this.d.cfg.gateTuning?.hourUtc ?? DEFAULT_HOUR_UTC;
    if (lastDay === day) return undefined;
    if (lastDay && new Date(now).getUTCHours() < hourUtc) return undefined;
    return this.run();
  }

  /** w10758: alert lothsahn's FF Factory chat when gates/merged PR rises while the FFU PR backlog grows (6h cooldown). */
  async checkDeathSpiral(now = (this.d.now ?? Date.now)()): Promise<string | undefined> {
    if (this.d.cfg.ciDeathSpiralAlert === 'off' || !this.d.alertChat) return undefined;
    const s = testHistorySettings(this.d.cfg);
    const repo = s.ffuRepo;
    if (!repo) return undefined;
    const metaKey = `ci_death_spiral_alert_at:${repo}`;
    const lastAt = Number(this.d.history.meta(metaKey) ?? 0);
    if (lastAt > 0 && now - lastAt < DEATH_SPIRAL_THRESHOLDS.cooldownMs) return undefined;

    const windowStartMs = now - 6 * 3_600_000;
    const hold = overlappingMassMergeHold(
      this.d.orchestrators?.allCiHolds?.().map(({ h }) => h) ?? [],
      repo,
      windowStartMs,
      now,
    );
    if (hold) {
      this.d.log?.(
        `ci death-spiral alert skipped (${repo}): mass-merge hold ${hold.id} (${hold.at}..${hold.cleared?.at ?? 'active'}) overlaps 6h window`,
      );
      return undefined;
    }

    const nowIso = new Date(now).toISOString();
    const h6Ago = new Date(windowStartMs).toISOString();
    const h30Ago = new Date(now - 30 * 3_600_000).toISOString();
    const reader = this.d.history.reader();
    try {
      const [recentMergedRow, recentGatesRow, baseMergedRow, baseGatesRow, openNowRow, openPrevRow] = await Promise.all([
        reader.read('SELECT count(*) AS n FROM ci_prs WHERE repo = ? AND merged_at >= ? AND merged_at < ?', repo, h6Ago, nowIso),
        reader.read("SELECT count(*) AS n FROM ci_runs INDEXED BY ci_runs_created WHERE repo = ? AND reason IN ('pr-gate','recheck') AND conclusion IN ('success','failure') AND coalesce(runner_s,0) > 60 AND created_at >= ? AND created_at < ?", repo, h6Ago, nowIso),
        reader.read('SELECT count(*) AS n FROM ci_prs WHERE repo = ? AND merged_at >= ? AND merged_at < ?', repo, h30Ago, h6Ago),
        reader.read("SELECT count(*) AS n FROM ci_runs INDEXED BY ci_runs_created WHERE repo = ? AND reason IN ('pr-gate','recheck') AND conclusion IN ('success','failure') AND coalesce(runner_s,0) > 60 AND created_at >= ? AND created_at < ?", repo, h30Ago, h6Ago),
        reader.read('SELECT count(*) AS n FROM ci_prs WHERE repo = ? AND created_at <= ? AND (closed_at IS NULL OR closed_at > ?) AND (merged_at IS NULL OR merged_at > ?)', repo, nowIso, nowIso, nowIso),
        reader.read('SELECT count(*) AS n FROM ci_prs WHERE repo = ? AND created_at <= ? AND (closed_at IS NULL OR closed_at > ?) AND (merged_at IS NULL OR merged_at > ?)', repo, h6Ago, h6Ago, h6Ago),
      ]);
      const recentMerged = Number(recentMergedRow[0]?.n ?? 0);
      const recentGates = Number(recentGatesRow[0]?.n ?? 0);
      const baseMerged = Number(baseMergedRow[0]?.n ?? 0);
      const baseGates = Number(baseGatesRow[0]?.n ?? 0);
      const msg = evaluateDeathSpiral({
        repo,
        recentMergedPrs: recentMerged,
        recentGatesPerMerge: recentMerged > 0 ? recentGates / recentMerged : null,
        baselineGatesPerMerge: baseMerged > 0 ? baseGates / baseMerged : null,
        backlogNow: Number(openNowRow[0]?.n ?? 0),
        backlogPrev: Number(openPrevRow[0]?.n ?? 0),
      });
      if (!msg) return undefined;
      await this.d.history.idle();
      this.d.history.setMeta(metaKey, String(now));
      this.d.alertChat(msg);
      this.d.log?.(msg);
      return msg;
    } finally {
      reader.close();
    }
  }

  /**
   * w11824: recount stored ci_metric_history days once so old and new windows compare alike after counting
   * cancelled main-batch runs with failed/timed-out jobs as red main breaks.
   */
  async recountStoredDays(now = (this.d.now ?? Date.now)()): Promise<number> {
    if (this.busy || this.d.history.meta(RECOUNT_META_KEY)) return 0;
    this.busy = true;
    const reader = this.d.history.reader();
    try {
      const days = await reader.read('SELECT day, repo, max(recorded) AS recorded FROM ci_metric_history GROUP BY day, repo ORDER BY day ASC, repo ASC');
      const hourUtc = this.d.cfg.gateTuning?.hourUtc ?? DEFAULT_HOUR_UTC;
      for (const row of days) {
        const day = String(row.day);
        const repo = String(row.repo);
        const recorded = typeof row.recorded === 'string' && row.recorded ? row.recorded : undefined;
        const parsed = recorded ? Date.parse(recorded) : NaN;
        const untilMs = Number.isFinite(parsed) ? parsed : Date.parse(`${day}T${String(hourUtc).padStart(2, '0')}:00:00.000Z`);
        if (!Number.isFinite(untilMs)) continue;
        const { snapshot } = await deriveWindowSnapshot(this.d.history, {
          repo,
          sinceIso: new Date(untilMs - DAY_MS).toISOString(),
          untilIso: new Date(untilMs).toISOString(),
          read: reader.read,
        });
        const entries = RECOUNT_METRICS
          .map((metricId) => ({ metricId, value: snapshot.metrics[metricId], sampleN: snapshot.mergedPrs || snapshot.totalRuns }))
          .filter((e): e is { metricId: string; value: number; sampleN: number } => e.value !== null && e.value !== undefined && Number.isFinite(e.value));
        if (entries.length) {
          await this.d.history.idle();
          this.d.history.recordCiMetricHistory(day, repo, entries, recorded);
        }
      }
      await this.d.history.idle();
      this.d.history.setMeta(RECOUNT_META_KEY, new Date(now).toISOString());
      if (days.length) this.d.log?.(`ci metrics recount (w11824): recounted ${days.length} stored day(s)`);
      return days.length;
    } finally {
      reader.close();
      this.busy = false;
    }
  }

  async run(): Promise<DailyRunResult> {
    this.busy = true;
    const now = (this.d.now ?? Date.now)();
    const day = new Date(now).toISOString().slice(0, 10);
    const s = testHistorySettings(this.d.cfg);
    const repos = [...new Set([...(s.ffuRepo ? [s.ffuRepo] : []), s.repo].filter(Boolean))];
    const result: DailyRunResult = { day, repos: [] };
    let filedToday = 0;

    try {
      for (const repo of repos) {
        const sb = await buildScoreboard(this.d.history, { repo, nowMs: now, trendDays: 1, spend: this.d.spend });
        // Record only active metrics into ci_metric_history (retired metrics stop being collected)
        const active = activeCiMetrics();
        const entries = active
          .map((m) => ({ metricId: m.id, value: sb.today.metrics[m.id], sampleN: sb.today.mergedPrs || sb.today.totalRuns }))
          .filter((e): e is { metricId: string; value: number; sampleN: number } => e.value !== null && e.value !== undefined && Number.isFinite(e.value));
        await this.d.history.idle();
        this.d.history.recordCiMetricHistory(day, repo, entries);

        const findings = evaluateDailyFindings(sb.today, sb.prev7d, this.d.thresholds ?? DAILY_THRESHOLDS);
        if (!findings.length) {
          result.repos.push({ repo, findings });
          continue;
        }
        if (filedToday >= MAX_DAILY_FILINGS) {
          result.repos.push({ repo, findings, skipped: `daily cap (${MAX_DAILY_FILINGS}) reached` });
          continue;
        }
        const filed = this.fileRegression(day, repo, findings, sb.today, sb.prev7d, now, sb.mainRun);
        if (filed.id) filedToday++;
        result.repos.push({ repo, findings, ...(filed.id ? { filed: filed.id } : { skipped: filed.skipped }) });
      }
      await this.d.history.idle();
      this.d.history.setMeta('ci_metrics_daily_day', day);
      const summary = result.repos.map((r) => `${r.repo}: ${r.findings.length} finding(s)${r.filed ? ` -> ${r.filed}` : ''}`).join('; ');
      this.d.log?.(`ci metrics daily ${day}: ${summary}`);
      return result;
    } finally {
      this.busy = false;
    }
  }

  private fileRegression(
    day: string,
    repo: string,
    findings: readonly DailyFinding[],
    today: CiWindowSnapshot,
    prev7d: CiWindowSnapshot,
    now: number,
    mainRun?: MainRunState,
  ): { id?: string; skipped?: string } {
    const o = this.d.orchestrators;
    const store = this.d.store;
    const identity = this.d.identity;
    if (!o || !store || !identity) return { skipped: 'no orchestrator/store' };

    const shortRepo = repo.split('/').pop() ?? repo;
    const top = findings[0]!;
    const dedupeTag = `ci-metrics:${shortRepo}:${top.kind}`;

    // De-duplicate against open requests carrying the same repo + top finding kind
    for (const w of store.work.values()) {
      if (w.status === 'done' || w.status === 'cancelled') continue;
      if (w.brief?.includes(dedupeTag) || w.title.toLowerCase().includes(`ci regression (${shortRepo}): ${top.kind}`)) {
        return { skipped: `open duplicate ${w.id}` };
      }
    }

    const topCauses = today.topCausesByCost
      .slice(0, 5)
      .map((c) => `- ${c.name}: ${c.runnerHours.toFixed(2)} rh (${c.sharePct.toFixed(1)}%)`)
      .join('\n');

    const title = `CI regression (${shortRepo}): ${top.kind} worsened on ${day}`;
    const brief = [
      `Automated daily CI metrics check (${dedupeTag}) detected a clear regression on ${repo} for ${day} vs the previous 7 days:`,
      '',
      'Findings (measured from test-history.db ci_runs/ci_jobs/ci_steps/ci_prs):',
      ...findings.map((f) => `- ${f.summary}`),
      '',
      `24h snapshot: ${today.mergedPrs} merged PRs, ${today.totalRuns} CI runs, ${today.mainHealth.breaks} main breaks (${today.mainHealth.mergeBreaks} caused by a merge), ${today.cost.totalRunnerHours} runner-h (${today.cost.waste.totalRunnerHours} wasted).`,
      ...(mainRun ? [`Now: ${mainRunText(mainRun)}.`] : []),
      `Prev 7d baseline: ${prev7d.mergedPrs} merged PRs (${r1(prev7d.mergedPrs / 7)}/d), ${prev7d.mainHealth.breaks} breaks (${prev7d.mainHealth.mergeBreaks} caused by a merge), ${r2(prev7d.cost.totalRunnerHours / 7)} rh/d.`,
      '',
      'Top cost causes (last 24h):',
      topCauses || '- (none)',
      '',
      `Run \`test_history {query: "ci_scoreboard", repo: "${shortRepo}"}\` and \`test_history {query: "ci_breaks", repo: "${shortRepo}", days: 2}\` to inspect the exact breaks and PRs, then fix the root cause.`,
    ].join('\n');

    const source: WorkSource = { kind: 'master-batch', untrusted: false, channel: 'CI metrics', masterBatch: { run: `ci-metrics-${shortRepo}`, tip: day, kind: 'gate-miss' } };
    const triage: WorkTriage = { class: 'regression', reason: `Daily CI metrics check flagged ${findings.length} regression(s) on ${repo}` };
    const rule = { enabled: false, maxPerDay: MAX_DAILY_FILINGS };

    const res = o.fileIntake({
      title,
      brief,
      source,
      requestedBy: identity.systemPayer(),
      priority: 'high',
      autoApprove: rule,
      approved: !autoApproveProblem(store.work.values(), rule, KINDS, now),
      kinds: KINDS,
      lookbackDays: intakeSettings(this.d.cfg).lookbackDays,
      triage,
      limit: () => capProblem(store.work.values(), KINDS, MAX_DAILY_FILINGS, now),
      constraints: 'Do not add CI runners, weaken or drop tests, or slow down release/player builds.',
    });
    return res.item ? { id: res.item.id } : { skipped: res.skipped ?? 'not filed' };
  }
}
