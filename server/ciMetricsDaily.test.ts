import assert from 'node:assert/strict';
import test from 'node:test';
import { DAILY_THRESHOLDS, evaluateDailyFindings, evaluateDeathSpiral } from './ciMetricsDaily.ts';
import type { CiWindowSnapshot } from '../shared/ciMetrics.ts';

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
});
