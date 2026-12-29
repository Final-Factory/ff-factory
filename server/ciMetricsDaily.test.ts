import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CiMetricsDailyJob,
  DAILY_THRESHOLDS,
  evaluateDailyFindings,
  evaluateDeathSpiral,
  overlappingMassMergeHold,
  type MassMergeHoldSpan,
} from './ciMetricsDaily.ts';
import type { CiWindowSnapshot } from '../shared/ciMetrics.ts';
import { FFU_REPO, TestHistory, type CiPrRecord, type CiRunRecord } from './testHistory.ts';

function snap(overrides: Partial<CiWindowSnapshot> = {}): CiWindowSnapshot {
  return {
    repo: 'Final-Factory/ffu',
    since: '2026-12-21T00:00:00Z',
    until: '2026-12-22T00:00:00Z',
    days: 1,
    mergedPrs: 40,
    totalRuns: 200,
    metrics: {},
    mainHealth: {
      breaks: 1,
      breaksPerMergedPrPct: 2.5,
      mergeBreaks: 1,
      mergeBreaksPerMergedPrPct: 2.5,
      mainRedHours: 1.0,
      breakToDetectMinP50: 25,
      breakToFixMinP50: 45,
      breakToFixMinP90: 90,
      byCause: {
        'gate-missed': { breaks: 1, runnerHours: 2.0 },
        'merge-clash': { breaks: 0, runnerHours: 0 },
        infrastructure: { breaks: 0, runnerHours: 0 },
        flaky: { breaks: 0, runnerHours: 0 },
        'other-os': { breaks: 0, runnerHours: 0 },
        'timed-out': { breaks: 0, runnerHours: 0 },
      },
    },
    cost: {
      totalRunnerHours: 32,
      runnerHoursPerMergedPr: 0.8,
      byReason: {},
      byJob: [],
      byStepCategory: {},
      waste: { totalRunnerHours: 4.0, cancelled: 1.0, repeats: 1.0, brokenMainFails: 0, flakyReruns: 0, redMain: 2.0, rerunAfterFailOrCancel: 0, rerunAfterNeverStarted: 0 },
      greenCache: { hits: 10, misses: 2, hitPct: 83.3 },
    },
    speed: {
      mergedPrs: 40,
      openedToMergedMin: { p50: 16.0, p90: 55.0, mean: 24.0 },
      runnerWaitMin: { p50: 2.0, p90: 10.0 },
      heldBackMin: { p50: 0, p90: 0 },
      buildMin: { p50: 8.0, p90: 16.0 },
      testsMin: { p50: 3.0, p90: 6.0 },
      rerunsMin: { p50: 0, p90: 12.0 },
      redMainWaitMin: { p50: 0, p90: 0 },
    },
    agent: { samplePrs: 0, basis: 'unavailable', turnsPerPr: null, tokensPerPr: null, ciTurnsPerPr: null, ciTokensPerPr: null },
    topCausesByCost: [],
    ...overrides,
  };
}

test('evaluateDailyFindings is silent on a normal day', () => {
  const prev7d = snap({ days: 7, mergedPrs: 280, totalRuns: 1400, mainHealth: { ...snap().mainHealth, breaks: 7, mainRedHours: 7.0 }, cost: { ...snap().cost, totalRunnerHours: 224, waste: { ...snap().cost.waste, totalRunnerHours: 28 } } });
  const today = snap();
  assert.deepEqual(evaluateDailyFindings(today, prev7d, DAILY_THRESHOLDS), []);
});

test('evaluateDailyFindings is silent on quiet days with few PRs and runs', () => {
  const prev7d = snap({ days: 7, mergedPrs: 280 });
  const quiet = snap({ mergedPrs: 2, totalRuns: 8, mainHealth: { ...snap().mainHealth, breaks: 1, breaksPerMergedPrPct: 50, mainRedHours: 0.5 } });
  assert.deepEqual(evaluateDailyFindings(quiet, prev7d, DAILY_THRESHOLDS), []);
});

test('evaluateDailyFindings fires on real break-rate, cause-cost, waste, and speed regressions', () => {
  const prev7d = snap({ days: 7, mergedPrs: 280, totalRuns: 1400, mainHealth: { ...snap().mainHealth, breaks: 7, breaksPerMergedPrPct: 2.5, mainRedHours: 7.0 }, cost: { ...snap().cost, totalRunnerHours: 224, runnerHoursPerMergedPr: 0.8, waste: { ...snap().cost.waste, totalRunnerHours: 28 } } });
  const bad = snap({
    mergedPrs: 50,
    totalRuns: 300,
    mainHealth: {
      ...snap().mainHealth,
      breaks: 5,
      breaksPerMergedPrPct: 10.0,
      mainRedHours: 6.5,
      byCause: {
        'gate-missed': { breaks: 3, runnerHours: 11.2 },
        'merge-clash': { breaks: 2, runnerHours: 4.0 },
        infrastructure: { breaks: 0, runnerHours: 0 },
        flaky: { breaks: 0, runnerHours: 0 },
        'other-os': { breaks: 0, runnerHours: 0 },
        'timed-out': { breaks: 0, runnerHours: 0 },
      },
    },
    cost: {
      ...snap().cost,
      totalRunnerHours: 110,
      runnerHoursPerMergedPr: 2.2,
      waste: { totalRunnerHours: 18.0, cancelled: 3.0, repeats: 2.0, brokenMainFails: 1.0, flakyReruns: 0, redMain: 12.0, rerunAfterFailOrCancel: 0, rerunAfterNeverStarted: 0 },
    },
    speed: { ...snap().speed, openedToMergedMin: { p50: 42.0, p90: 120.0, mean: 55.0 } },
  });
  const findings = evaluateDailyFindings(bad, prev7d, DAILY_THRESHOLDS);
  const kinds = new Set(findings.map((f) => f.kind));
  assert.ok(kinds.has('break-rate'));
  assert.ok(kinds.has('red-hours'));
  assert.ok(kinds.has('cause-cost'));
  assert.ok(kinds.has('waste'));
  assert.ok(kinds.has('merge-speed'));
  assert.ok(kinds.has('runner-cost'));
});

test('w10758 evaluateDeathSpiral fires only when gates/merge rises while backlog grows', () => {
  // Normal: backlog flat or gates/merge flat -> silent
  assert.equal(
    evaluateDeathSpiral({ repo: 'Final-Factory/ffu', recentMergedPrs: 20, recentGatesPerMerge: 2.1, baselineGatesPerMerge: 2.0, backlogNow: 35, backlogPrev: 25 }),
    undefined,
  );
  assert.equal(
    evaluateDeathSpiral({ repo: 'Final-Factory/ffu', recentMergedPrs: 20, recentGatesPerMerge: 3.0, baselineGatesPerMerge: 2.0, backlogNow: 20, backlogPrev: 18 }),
    undefined,
  );
  // Death spiral: gates/merge rises >= 1.25x & >= 2.6 while backlog >= 25 and grew >= 5 -> fires
  const alert = evaluateDeathSpiral({
    repo: 'Final-Factory/ffu',
    recentMergedPrs: 20,
    recentGatesPerMerge: 2.85,
    baselineGatesPerMerge: 2.1,
    backlogNow: 45,
    backlogPrev: 30,
  });
  assert.ok(alert && /CI death-spiral alert/.test(alert));
  assert.match(alert!, /2\.85/);
  assert.match(alert!, /30 to 45/);
  // w11430: overlapping mass-merge hold suppresses evaluateDeathSpiral
  assert.equal(
    evaluateDeathSpiral({
      repo: 'Final-Factory/ffu',
      recentMergedPrs: 20,
      recentGatesPerMerge: 2.85,
      baselineGatesPerMerge: 2.1,
      backlogNow: 45,
      backlogPrev: 30,
      massMergeHold: { id: 'w11338.h1', repo: 'Final-Factory/ffu', kind: 'mass-merge', at: '2026-12-25T07:00:00Z' },
    }),
    undefined,
  );
});

test('w11430 overlappingMassMergeHold matches only mass-merge holds on the same repo overlapping the 6h window', () => {
  const winStart = Date.parse('2026-12-25T06:55:00Z');
  const winEnd = Date.parse('2026-12-25T12:55:00Z');
  const massClearedInWindow: MassMergeHoldSpan = {
    id: 'w11338.h1',
    repo: 'Final-Factory/ffu',
    kind: 'mass-merge',
    at: '2026-12-25T07:00:00Z',
    cleared: { at: '2026-12-25T10:00:00Z', why: 'trunk green' },
  };
  assert.equal(overlappingMassMergeHold([massClearedInWindow], FFU_REPO, winStart, winEnd)?.id, 'w11338.h1');
  // Once the 6h window starts at or after cleared.at, no hold time overlaps
  assert.equal(
    overlappingMassMergeHold([massClearedInWindow], FFU_REPO, Date.parse('2026-12-25T10:00:00Z'), Date.parse('2026-12-25T16:00:00Z')),
    undefined,
  );
  // trunk-red hold, prs hold, and other-repo mass-merge hold do NOT suppress
  const activeRed: MassMergeHoldSpan = { id: 'trunk.h1', repo: 'final-factory/ffu', kind: 'trunk-red', at: '2026-12-25T11:00:00Z' };
  const prsHold: MassMergeHoldSpan = { id: 'w1.h1', repo: FFU_REPO, kind: 'prs', at: '2026-12-25T08:00:00Z' };
  const otherRepo: MassMergeHoldSpan = { id: 'w2.h1', repo: 'Final-Factory/FinalFactory', kind: 'mass-merge', at: '2026-12-25T08:00:00Z' };
  assert.equal(overlappingMassMergeHold([activeRed, prsHold, otherRepo], FFU_REPO, winStart, winEnd), undefined);
});

function seedDeathSpiralDb(
  history: TestHistory,
  nowMs: number,
  opts: {
    recentMerged: number;
    recentSuccessRuns: number;
    recentFailureRuns?: number;
    recentCancelledRuns?: number;
    baseMerged: number;
    baseSuccessRuns: number;
    baseCancelledRuns?: number;
    openPrev?: number;
    openAdded?: number;
  },
) {
  const iso = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();
  const prs: CiPrRecord[] = [];
  let prNum = 1;
  const mkPr = (createdOffsetMs: number, mergedOffsetMs: number | null): CiPrRecord => ({
    repo: FFU_REPO,
    pr: prNum++,
    title: 'pr',
    branch: 'b',
    base: 'main',
    headSha: 'abc',
    mergeSha: mergedOffsetMs !== null ? 'def' : null,
    request: null,
    author: 'a',
    state: mergedOffsetMs !== null ? 'merged' : 'open',
    createdAt: iso(createdOffsetMs),
    mergedAt: mergedOffsetMs !== null ? iso(mergedOffsetMs) : null,
    closedAt: mergedOffsetMs !== null ? iso(mergedOffsetMs) : null,
    updatedAt: iso(mergedOffsetMs ?? createdOffsetMs),
  });
  // Merged in baseline window [now-30h, now-6h)
  for (let i = 0; i < opts.baseMerged; i++) prs.push(mkPr(-28 * 3_600_000, -12 * 3_600_000));
  // Merged in recent window [now-6h, now)
  for (let i = 0; i < opts.recentMerged; i++) prs.push(mkPr(-10 * 3_600_000, -2 * 3_600_000));
  // Open PRs existing before recent window (still open at now)
  for (let i = 0; i < (opts.openPrev ?? 30); i++) prs.push(mkPr(-20 * 3_600_000, null));
  // Open PRs opened during recent window (backlog growth)
  for (let i = 0; i < (opts.openAdded ?? 15); i++) prs.push(mkPr(-1 * 3_600_000, null));
  history.addCiPrs(prs);

  const runs: CiRunRecord[] = [];
  let runId = 1000;
  const addRuns = (count: number, offsetMs: number, conclusion: string) => {
    const at = iso(offsetMs);
    for (let i = 0; i < count; i++) {
      runs.push({
        repo: FFU_REPO,
        runId: runId++,
        attempt: 1,
        workflow: 'ci.yml',
        name: 'ci',
        event: 'pull_request',
        reason: 'pr-gate',
        branch: 'b',
        sha: `sha${runId}`,
        pr: 1,
        request: null,
        status: 'completed',
        conclusion,
        createdAt: at,
        startedAt: at,
        completedAt: at,
        queueS: 0,
        runS: 300,
        runnerS: 300,
        greenKey: null,
        url: null,
        jobs: [],
      });
    }
  };
  addRuns(opts.recentSuccessRuns, -2 * 3_600_000, 'success');
  addRuns(opts.recentFailureRuns ?? 0, -2 * 3_600_000, 'failure');
  addRuns(opts.recentCancelledRuns ?? 0, -2 * 3_600_000, 'cancelled');
  addRuns(opts.baseSuccessRuns, -12 * 3_600_000, 'success');
  addRuns(opts.baseCancelledRuns ?? 0, -12 * 3_600_000, 'cancelled');
  history.addCiRuns(runs);
}

function mkTmpHistory(nowMs: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ci-ds-'));
  const history = new TestHistory({ dataDir: dir, now: () => nowMs });
  return {
    dir,
    history,
    cleanup: () => {
      history.close();
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore WAL handle lag */
      }
    },
  };
}

test('w11430 checkDeathSpiral: overlapping hold skips with log; same figures without hold alert', async () => {
  const nowMs = Date.parse('2026-12-25T12:55:00Z');
  const { dir, history, cleanup } = mkTmpHistory(nowMs);
  try {
    // Figures that exceed thresholds: 32/10 = 3.2 vs 20/10 = 2.0, backlog 40 -> 55 (+15)
    seedDeathSpiralDb(history, nowMs, {
      recentMerged: 10,
      recentSuccessRuns: 24,
      recentFailureRuns: 8,
      baseMerged: 10,
      baseSuccessRuns: 20,
      openPrev: 30,
      openAdded: 15,
    });

    const hold: MassMergeHoldSpan = {
      id: 'w11338.h1',
      repo: FFU_REPO,
      kind: 'mass-merge',
      at: '2026-12-25T07:00:00Z',
      cleared: { at: '2026-12-25T10:00:00Z', why: 'trunk green' },
    };
    const trunkRedHold: MassMergeHoldSpan = {
      id: 'trunk-red.h1',
      repo: FFU_REPO,
      kind: 'trunk-red',
      at: '2026-12-25T08:00:00Z',
      cleared: { at: '2026-12-25T11:00:00Z', why: 'trunk green' },
    };
    const sent: string[] = [];
    const logs: string[] = [];
    let holds: MassMergeHoldSpan[] = [hold];

    const job = new CiMetricsDailyJob({
      cfg: { dataDir: dir, testHistory: { enabled: true, ffuRepo: FFU_REPO } },
      history,
      orchestrators: {
        fileIntake: () => ({ skipped: 'unused' }),
        allCiHolds: () => holds.map((h) => ({ h: { prs: [], by: 'lothsahn', why: 'mass merge', ...h }, holderOpen: !h.cleared })),
      },
      alertChat: (t) => sent.push(t),
      log: (l) => logs.push(l),
      now: () => nowMs,
    });

    // (1) Window overlapping a mass-merge hold sends nothing and logs one skip line
    const skipped = await job.checkDeathSpiral(nowMs);
    assert.equal(skipped, undefined);
    assert.equal(sent.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /skipped/i);
    assert.match(logs[0]!, /w11338\.h1/);

    // (2) Same figures across a trunk-red hold (no mass-merge hold) still alert
    holds = [trunkRedHold];
    const alertedAcrossRed = await job.checkDeathSpiral(nowMs);
    assert.ok(alertedAcrossRed && /CI death-spiral alert/.test(alertedAcrossRed));
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /3\.2/);
    assert.match(sent[0]!, /vs 2 prior 24h/);

    // (3) Same figures without any hold still alert (after cooldown)
    holds = [];
    const alertedClean = await job.checkDeathSpiral(nowMs + 7 * 3_600_000);
    // Re-seed for shifted window? No, just reset meta to test cleanly on the same window:
    assert.equal(alertedClean, undefined); // shifted window has no PRs
    history.setMeta(`ci_death_spiral_alert_at:${FFU_REPO}`, '0');
    const alertedNoHold = await job.checkDeathSpiral(nowMs);
    assert.ok(alertedNoHold && /CI death-spiral alert/.test(alertedNoHold));
    assert.equal(sent.length, 2);

    // Off switch still disables alerting
    history.setMeta(`ci_death_spiral_alert_at:${FFU_REPO}`, '0');
    const offJob = new CiMetricsDailyJob({
      cfg: { dataDir: dir, testHistory: { enabled: true, ffuRepo: FFU_REPO }, ciDeathSpiralAlert: 'off' },
      history,
      alertChat: (t) => sent.push(t),
      now: () => nowMs,
    });
    assert.equal(await offJob.checkDeathSpiral(nowMs), undefined);
    assert.equal(sent.length, 2);
  } finally {
    cleanup();
  }
});

test('w11430 checkDeathSpiral: cancelled runs are excluded from both 6h and 24h windows', async () => {
  const nowMs = Date.parse('2026-12-25T12:55:00Z');
  // Case A: cancelled runs in recent window would push rate from 2.0 to 4.0, but must not trigger an alert
  {
    const { dir, history, cleanup } = mkTmpHistory(nowMs);
    try {
      seedDeathSpiralDb(history, nowMs, {
        recentMerged: 10,
        recentSuccessRuns: 15,
        recentFailureRuns: 5,
        recentCancelledRuns: 20, // excluded -> 20/10 = 2.0 (< 2.6 floor)
        baseMerged: 10,
        baseSuccessRuns: 20,
        openPrev: 30,
        openAdded: 15,
      });
      const sent: string[] = [];
      const job = new CiMetricsDailyJob({
        cfg: { dataDir: dir, testHistory: { enabled: true, ffuRepo: FFU_REPO } },
        history,
        alertChat: (t) => sent.push(t),
        now: () => nowMs,
      });
      assert.equal(await job.checkDeathSpiral(nowMs), undefined);
      assert.equal(sent.length, 0);
    } finally {
      cleanup();
    }
  }

  // Case B: cancelled runs in baseline window must not inflate baseline and hide a real spiral
  {
    const { dir, history, cleanup } = mkTmpHistory(nowMs);
    try {
      seedDeathSpiralDb(history, nowMs, {
        recentMerged: 10,
        recentSuccessRuns: 20,
        recentFailureRuns: 10, // 30/10 = 3.0
        recentCancelledRuns: 15,
        baseMerged: 10,
        baseSuccessRuns: 20, // 20/10 = 2.0 (limit 2.6)
        baseCancelledRuns: 20, // if counted, baseline would be 4.0 (limit 5.0) and hide the alert
        openPrev: 30,
        openAdded: 15,
      });
      const sent: string[] = [];
      const job = new CiMetricsDailyJob({
        cfg: { dataDir: dir, testHistory: { enabled: true, ffuRepo: FFU_REPO } },
        history,
        alertChat: (t) => sent.push(t),
        now: () => nowMs,
      });
      const msg = await job.checkDeathSpiral(nowMs);
      assert.ok(msg && /CI death-spiral alert/.test(msg));
      assert.match(msg!, /rose to 3 \(vs 2 prior 24h/);
      assert.equal(sent.length, 1);
    } finally {
      cleanup();
    }
  }
});

test('w11824 recountStoredDays recounts stored ci_metric_history days once so old and new windows compare alike', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-recount-'));
  const history = new TestHistory({ dataDir: dir, now: () => Date.parse('2026-12-29T06:00:00Z') });
  try {
    const sha = 'a'.repeat(40);
    history.addCiPrs([
      {
        repo: FFU_REPO, pr: 3899, title: 'PR 3899', branch: 'b3899', base: 'main', headSha: null, mergeSha: sha, request: null, author: 'x', state: 'merged',
        createdAt: '2026-12-28T09:00:00Z', mergedAt: '2026-12-28T09:52:00Z', closedAt: '2026-12-28T09:52:00Z', updatedAt: '2026-12-28T09:52:00Z',
      },
    ]);
    history.addCiRuns([
      {
        repo: FFU_REPO, runId: 52287049204, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'workflow_dispatch', reason: 'main-batch', branch: 'main',
        sha, pr: null, request: null, status: 'completed', conclusion: 'cancelled',
        createdAt: '2026-12-28T11:38:00Z', startedAt: '2026-12-28T11:39:00Z', completedAt: '2026-12-28T14:57:00Z',
        queueS: 60, runS: 11880, runnerS: 7200, greenKey: null, url: null,
        jobs: [
          { jobId: 1, name: 'test (Windows)', status: 'completed', conclusion: 'failure', runner: null, computer: null, createdAt: '2026-12-28T11:39:00Z', startedAt: '2026-12-28T11:39:00Z', completedAt: '2026-12-28T12:22:00Z', queueS: 0, runS: 2580, cacheHit: null, steps: [] },
          { jobId: 2, name: 'check (Linux)', status: 'completed', conclusion: 'cancelled', runner: null, computer: null, createdAt: '2026-12-28T11:39:00Z', startedAt: '2026-12-28T11:39:00Z', completedAt: '2026-12-28T14:57:00Z', queueS: 0, runS: 0, cacheHit: null, steps: [] },
        ],
      },
    ]);
    // Seed a stored day snapshot as recorded before w11824 (0 breaks, 0 red hours).
    const recordedAt = '2026-12-28T20:00:00.000Z';
    history.recordCiMetricHistory('2026-12-28', FFU_REPO, [
      { metricId: 'breaks_per_merged_pr_pct', value: 0, sampleN: 1 },
      { metricId: 'main_red_hours_per_day', value: 0, sampleN: 1 },
      { metricId: 'agent_ci_turns_per_pr', value: 5.5, sampleN: 1 },
    ], recordedAt);

    const job = new CiMetricsDailyJob({
      cfg: { dataDir: dir, testHistory: { enabled: true, ffuRepo: FFU_REPO } },
      history,
      now: () => Date.parse('2026-12-29T06:00:00Z'),
    });
    assert.equal(await job.recountStoredDays(), 1);
    const rows = Object.fromEntries(
      history.all("SELECT metric_id, value, recorded FROM ci_metric_history WHERE day = '2026-12-28' AND repo = ?", FFU_REPO)
        .map((r) => [String(r.metric_id), { value: Number(r.value), recorded: String(r.recorded) }]),
    );
    assert.equal(rows.breaks_per_merged_pr_pct?.value, 100);
    assert.equal(rows.breaks_per_merged_pr_pct?.recorded, recordedAt);
    assert.ok((rows.main_red_hours_per_day?.value ?? 0) > 0);
    assert.equal(rows.agent_ci_turns_per_pr?.value, 5.5, 'unrelated stored metrics are untouched');
    assert.equal(await job.recountStoredDays(), 0, 'recount runs only once');
  } finally {
    history.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows WAL handle */
    }
  }
});
