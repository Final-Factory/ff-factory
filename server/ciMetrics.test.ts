import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildScoreboard,
  classifyBreakCause,
  deriveMainBreaks,
  deriveWindowSnapshot,
  formatScoreboardText,
  heldBackMs,
  percentile,
} from './ciMetrics.ts';
import { activeCiMetrics, CI_METRICS, formatMetricValue, metricChangeState } from '../shared/ciMetrics.ts';
import { FFU_REPO, queryTestHistory, TestHistory, type CiPrRecord, type CiRunRecord } from './testHistory.ts';

function tmpHistory(now = () => Date.parse('2026-12-22T20:00:00Z')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ci-sb-'));
  const history = new TestHistory({ dataDir: dir, now });
  return {
    history,
    cleanup: () => {
      history.close();
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* Windows WAL handle may still be releasing from worker thread */
      }
    },
  };
}

test('CI_METRICS registry defines goal, decision, and status for every metric', () => {
  assert.ok(CI_METRICS.length >= 10);
  for (const m of CI_METRICS) {
    assert.ok(m.goal.length > 10, `${m.id} must document its goal`);
    assert.ok(m.decision.length > 10, `${m.id} must document the decision it informs`);
    assert.ok(m.status === 'active' || m.status === 'retired');
  }
  assert.equal(activeCiMetrics().length, CI_METRICS.filter((m) => m.status === 'active').length);
  assert.equal(formatMetricValue({ unit: 'pct' }, 4.04), '4.0%');
  assert.equal(formatMetricValue({ unit: 'runner-h' }, 1.25), '1.25 rh');
  assert.equal(metricChangeState({ direction: 'lower-is-better' }, 10, 8), 'better');
  assert.equal(metricChangeState({ direction: 'lower-is-better' }, 10, 12), 'worse');
  assert.equal(metricChangeState({ direction: 'higher-is-better' }, 50, 80), 'better');
});

test('green marks: a restored one is a hit whatever cache-hit said, a missed one a miss, a first gate neither (w10400)', async () => {
  const { history, cleanup } = tmpHistory();
  try {
    const run = (runId: number, hour: number, greenKey: string, cacheHit: 0 | 1 | null, conclusion = 'success'): CiRunRecord => {
      const at = `2026-12-21T${String(hour).padStart(2, '0')}:00:00Z`;
      const times = { createdAt: at, startedAt: at, completedAt: at.replace(':00:00Z', ':10:00Z'), queueS: 0, runS: 600 };
      return {
        repo: FFU_REPO, runId, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'pull_request', reason: 'pr-gate', branch: 'b',
        sha: String(runId), pr: 5, request: null, status: 'completed', conclusion, ...times, runnerS: 600, greenKey, url: null,
        jobs: [{ jobId: runId * 10, name: 'gate', status: 'completed', conclusion, runner: 'r', computer: 'c', ...times, cacheHit, steps: [] }],
      };
    };
    history.addCiRuns([
      run(1, 1, 'aaaa', null, 'failure'), // a first gate, red
      run(2, 2, 'aaaa', null), // the same change, no green yet
      run(3, 3, 'aaaa', 0), // restored, as stored before w10400
      run(4, 4, 'aaaa', 1), // restored
      run(5, 5, 'aaaa', null), // passed before, mark not found
      run(6, 6, 'aaaa', null, 'cancelled'),
      run(7, 7, 'bbbb', null), // a new change
    ]);
    const { snapshot } = await deriveWindowSnapshot(history, {
      repo: FFU_REPO,
      sinceIso: '2026-12-21T00:00:00Z',
      untilIso: '2026-12-22T00:00:00Z',
      read: async (sql, ...args) => history.all(sql, ...args),
    });
    assert.deepEqual(snapshot.cost.greenCache, { hits: 2, misses: 1, hitPct: 66.7 });
  } finally {
    cleanup();
  }
});

test('a grouped repeat check of two pull requests counts as one gate, and as no green-mark hit (w10798)', async () => {
  const { history, cleanup } = tmpHistory();
  try {
    const run = (runId: number, hour: number, over: Partial<CiRunRecord>, cacheHit: 0 | 1 | null): CiRunRecord => {
      const at = `2026-12-21T${String(hour).padStart(2, '0')}:00:00Z`;
      const times = { createdAt: at, startedAt: at, completedAt: at.replace(':00:00Z', ':10:00Z'), queueS: 0, runS: 600 };
      return {
        repo: FFU_REPO, runId, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'pull_request', reason: 'pr-gate', branch: 'b',
        sha: String(runId), pr: null, request: null, status: 'completed', conclusion: 'success', ...times, runnerS: 600, greenKey: `k${runId}`, url: null,
        jobs: [{ jobId: runId * 10, name: 'gate', status: 'completed', conclusion: 'success', runner: 'r', computer: 'c', ...times, cacheHit, steps: [] }],
        ...over,
      };
    };
    history.addCiPrs(
      [31, 32].map((pr): CiPrRecord => ({
        repo: FFU_REPO, pr, title: `pr ${pr}`, branch: `b${pr}`, base: 'main', headSha: `h${pr}`, mergeSha: `m${pr}`, request: null, author: 'a',
        state: 'merged', createdAt: '2026-12-21T00:30:00Z', mergedAt: '2026-12-21T05:00:00Z', closedAt: '2026-12-21T05:00:00Z', updatedAt: '2026-12-21T05:00:00Z',
      })),
    );
    history.addCiRuns([
      run(1, 1, { pr: 31 }, null),
      run(2, 2, { pr: 32 }, null),
      run(3, 3, { event: 'workflow_dispatch', reason: 'recheck', branch: 'ff-recheck/31-32-1' }, 1),
    ]);
    const { snapshot } = await deriveWindowSnapshot(history, {
      repo: FFU_REPO,
      sinceIso: '2026-12-21T00:00:00Z',
      untilIso: '2026-12-22T00:00:00Z',
      read: async (sql, ...args) => history.all(sql, ...args),
    });
    assert.equal(snapshot.mergedPrs, 2);
    assert.equal(snapshot.cost.byReason.recheck?.runs, 1);
    assert.equal(snapshot.metrics.gates_per_merged_pr, 1.5, 'two first gates and one grouped run, over two merged pull requests');
    assert.deepEqual(snapshot.cost.greenCache, { hits: 0, misses: 0, hitPct: null });
  } finally {
    cleanup();
  }
});

test('percentile interpolates median and p90 accurately', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10], 50), 10);
  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 90), 46);
});

test('classifyBreakCause separates all 4 w10154 break classes', () => {
  assert.equal(
    classifyBreakCause({
      verdict: 'not reproduced',
      failedTests: [{ name: 'ffu-sim::belt::flaky', label: 'fp' }],
      failedSteps: [{ category: 'test', name: 'fast suite' }],
      jobConclusions: ['failure'],
      culpritPrGateRanTest: null,
      culpritPrHadGreenGate: true,
      culpritPrGateStale: false,
    }),
    'flaky',
  );
  assert.equal(
    classifyBreakCause({
      verdict: null,
      failedTests: [],
      failedSteps: [{ category: 'checkout', name: 'actions/checkout' }],
      jobConclusions: ['timed_out'],
      culpritPrGateRanTest: null,
      culpritPrHadGreenGate: false,
      culpritPrGateStale: false,
    }),
    'infrastructure',
  );
  assert.equal(
    classifyBreakCause({
      verdict: 'named',
      failedTests: [],
      failedSteps: [{ category: 'compile', name: 'the test build' }],
      jobConclusions: ['failure'],
      culpritPrGateRanTest: null,
      culpritPrHadGreenGate: true,
      culpritPrGateStale: true,
    }),
    'merge-clash',
  );
  assert.equal(
    classifyBreakCause({
      verdict: 'named',
      failedTests: [{ name: 'ffu-client::ui_drive::route_copy.ffs', label: 'detect' }],
      failedSteps: [{ category: 'test', name: 'ui_drive' }],
      jobConclusions: ['failure'],
      culpritPrGateRanTest: false,
      culpritPrHadGreenGate: true,
      culpritPrGateStale: false,
    }),
    'gate-missed',
  );
});

test('held back: the gap after a cancelled gate counts, a gate replaced by a newer push does not (w10941)', () => {
  const at = (hm: string) => `2026-12-23T${hm}:00Z`;
  const run = (from: string, to: string | null, conclusion: string | null, attempt = 1, startedAt = from) => ({
    attempt, conclusion, createdAt: at(from), startedAt: at(startedAt), completedAt: to && at(to),
  });
  const merged = Date.parse(at('20:00'));
  const min = (runs: Parameters<typeof heldBackMs>[0]) => heldBackMs(runs, merged) / 60_000;
  // Held back by the queue at 10:03, admitted at 15:03: 300 minutes.
  assert.equal(min([run('10:00', '10:03', 'cancelled'), run('15:03', '15:30', 'success')]), 300);
  // A newer push started its run before the old one ended.
  assert.equal(min([run('10:00', '10:03', 'cancelled'), run('10:02', '10:30', 'success')]), 0);
  // A failed gate is its worker's to fix, not held back.
  assert.equal(min([run('10:00', '10:30', 'failure'), run('15:00', '15:30', 'success')]), 0);
  // Two workflows cancelled together count the wait once.
  assert.equal(min([run('10:00', '10:03', 'cancelled'), run('10:00', '10:03', 'cancelled'), run('11:03', '11:30', 'success')]), 60);
  // A re-run keeps created_at, so its own start ends the wait.
  assert.equal(min([run('10:00', '10:03', 'cancelled'), run('10:00', '12:30', 'success', 2, '12:03')]), 120);
  // Merged with no later gate: up to the merge.
  assert.equal(min([run('18:00', '19:00', 'cancelled')]), 60);
});

test('deriveWindowSnapshot, buildScoreboard, markers, and test_history queries work end-to-end', async () => {
  const nowMs = Date.parse('2026-12-22T20:00:00Z');
  const { history, cleanup } = tmpHistory(() => nowMs);
  try {
    const prs: CiPrRecord[] = [
      {
        repo: FFU_REPO,
        pr: 3001,
        title: 'PR 1',
        branch: 'w10001-a',
        base: 'main',
        headSha: '1111111111111111111111111111111111111111',
        mergeSha: '2222222222222222222222222222222222222222',
        request: 'w10001',
        author: 'Lothsahn',
        state: 'merged',
        createdAt: '2026-12-20T10:00:00Z',
        mergedAt: '2026-12-20T10:20:00Z',
        closedAt: '2026-12-20T10:20:00Z',
        updatedAt: '2026-12-20T10:20:00Z',
      },
      {
        repo: FFU_REPO,
        pr: 3002,
        title: 'PR 2',
        branch: 'w10002-b',
        base: 'main',
        headSha: '3333333333333333333333333333333333333333',
        mergeSha: '4444444444444444444444444444444444444444',
        request: 'w10002',
        author: 'Lothsahn',
        state: 'merged',
        createdAt: '2026-12-22T10:00:00Z',
        mergedAt: '2026-12-22T10:15:00Z',
        closedAt: '2026-12-22T10:15:00Z',
        updatedAt: '2026-12-22T10:15:00Z',
      },
    ];
    history.addCiPrs(prs);

    const runs: CiRunRecord[] = [
      // PR 3001 gate run (green)
      {
        repo: FFU_REPO,
        runId: 101,
        attempt: 1,
        workflow: 'ci.yml',
        name: 'ci',
        event: 'pull_request',
        reason: 'pr-gate',
        branch: 'w10001-a',
        sha: '1111111111111111111111111111111111111111',
        pr: 3001,
        request: 'w10001',
        status: 'completed',
        conclusion: 'success',
        createdAt: '2026-12-20T10:01:00Z',
        startedAt: '2026-12-20T10:03:00Z',
        completedAt: '2026-12-20T10:18:00Z',
        queueS: 120,
        runS: 900,
        runnerS: 900,
        greenKey: '0000111100001111',
        url: null,
        jobs: [
          {
            jobId: 1011,
            name: 'gate',
            status: 'completed',
            conclusion: 'success',
            runner: 'ffu-biscuit',
            computer: 'biscuit',
            createdAt: '2026-12-20T10:01:00Z',
            startedAt: '2026-12-20T10:03:00Z',
            completedAt: '2026-12-20T10:18:00Z',
            queueS: 120,
            runS: 900,
            cacheHit: null,
            steps: [
              { stepNum: 1, name: 'test build', category: 'compile', conclusion: 'success', startedAt: '2026-12-20T10:03:00Z', completedAt: '2026-12-20T10:13:00Z', runS: 600 },
              { stepNum: 2, name: 'fast suite', category: 'test', conclusion: 'success', startedAt: '2026-12-20T10:13:00Z', completedAt: '2026-12-20T10:18:00Z', runS: 300 },
            ],
          },
        ],
      },
      // Main batch red run after PR 3001 merged (infra timeout)
      {
        repo: FFU_REPO,
        runId: 102,
        attempt: 1,
        workflow: 'ci.yml',
        name: 'ci',
        event: 'push',
        reason: 'main-batch',
        branch: 'main',
        sha: '2222222222222222222222222222222222222222',
        pr: null,
        request: null,
        status: 'completed',
        conclusion: 'failure',
        createdAt: '2026-12-20T10:21:00Z',
        startedAt: '2026-12-20T10:22:00Z',
        completedAt: '2026-12-20T10:52:00Z',
        queueS: 60,
        runS: 1800,
        runnerS: 1800,
        greenKey: null,
        url: null,
        jobs: [
          {
            jobId: 1021,
            name: 'check',
            status: 'completed',
            conclusion: 'timed_out',
            runner: 'ffghr-loth2400-ffu1-aaaa',
            computer: 'loth2400',
            createdAt: '2026-12-20T10:21:00Z',
            startedAt: '2026-12-20T10:22:00Z',
            completedAt: '2026-12-20T10:52:00Z',
            queueS: 60,
            runS: 1800,
            cacheHit: null,
            steps: [
              { stepNum: 1, name: 'actions/checkout', category: 'checkout', conclusion: 'timed_out', startedAt: '2026-12-20T10:22:00Z', completedAt: '2026-12-20T10:52:00Z', runS: 1800 },
            ],
          },
        ],
      },
      // Main batch recovers green
      {
        repo: FFU_REPO,
        runId: 103,
        attempt: 1,
        workflow: 'ci.yml',
        name: 'ci',
        event: 'push',
        reason: 'main-batch',
        branch: 'main',
        sha: '2222222222222222222222222222222222222222',
        pr: null,
        request: null,
        status: 'completed',
        conclusion: 'success',
        createdAt: '2026-12-20T10:55:00Z',
        startedAt: '2026-12-20T10:56:00Z',
        completedAt: '2026-12-20T11:20:00Z',
        queueS: 60,
        runS: 1440,
        runnerS: 1440,
        greenKey: null,
        url: null,
        jobs: [],
      },
      // PR 3002 gate run (today, green, cache hit!)
      {
        repo: FFU_REPO,
        runId: 201,
        attempt: 1,
        workflow: 'ci.yml',
        name: 'ci',
        event: 'pull_request',
        reason: 'pr-gate',
        branch: 'w10002-b',
        sha: '3333333333333333333333333333333333333333',
        pr: 3002,
        request: 'w10002',
        status: 'completed',
        conclusion: 'success',
        createdAt: '2026-12-22T10:01:00Z',
        startedAt: '2026-12-22T10:02:00Z',
        completedAt: '2026-12-22T10:12:00Z',
        queueS: 60,
        runS: 600,
        runnerS: 600,
        greenKey: '0000222200002222',
        url: null,
        jobs: [
          {
            jobId: 2011,
            name: 'gate',
            status: 'completed',
            conclusion: 'success',
            runner: 'ffu-biscuit',
            computer: 'biscuit',
            createdAt: '2026-12-22T10:01:00Z',
            startedAt: '2026-12-22T10:02:00Z',
            completedAt: '2026-12-22T10:12:00Z',
            queueS: 60,
            runS: 600,
            cacheHit: 1,
            steps: [
              { stepNum: 1, name: 'test build', category: 'compile', conclusion: 'success', startedAt: '2026-12-22T10:02:00Z', completedAt: '2026-12-22T10:08:00Z', runS: 360 },
              { stepNum: 2, name: 'fast suite', category: 'test', conclusion: 'success', startedAt: '2026-12-22T10:08:00Z', completedAt: '2026-12-22T10:12:00Z', runS: 240 },
            ],
          },
        ],
      },
    ];
    history.addCiRuns(runs);

    // Mark a merged change on the trend via test_history ci_mark
    const markRes = await queryTestHistory(
      history,
      { query: 'ci_mark', repo: 'ffu', comparePr: 3001, reason: 'fast recheck rollout' },
      nowMs,
      'worker:test',
    );
    assert.match(markRes, /Marked change #1 on Final-Factory\/ffu/);

    const readInline = async (sql: string, ...args: (string | number | null)[]) => history.all(sql, ...args);
    const { breaks } = await deriveMainBreaks(history, FFU_REPO, '2026-12-19T00:00:00Z', '2026-12-22T20:00:00Z', readInline);
    assert.equal(breaks.length, 1);
    assert.equal(breaks[0]!.cause, 'infrastructure');
    assert.equal(breaks[0]!.pr, null); // only the merge at the head of the batch: not established (w10822)
    assert.equal(breaks[0]!.runnerHours, 0.5);

    const { snapshot } = await deriveWindowSnapshot(history, {
      repo: FFU_REPO,
      sinceIso: '2026-12-19T00:00:00Z',
      untilIso: '2026-12-22T20:00:00Z',
      read: readInline,
    });
    assert.equal(snapshot.mergedPrs, 2);
    assert.equal(snapshot.mainHealth.breaks, 1);
    assert.equal(snapshot.cost.greenCache.hits, 1);
    assert.equal(snapshot.cost.greenCache.misses, 0);
    assert.equal(snapshot.cost.greenCache.hitPct, 100);
    assert.equal(snapshot.speed.openedToMergedMin.p50, 17.5); // median of 20m and 15m

    const sb = await buildScoreboard(history, {
      repo: FFU_REPO,
      nowMs,
      trendDays: 4,
      comparePr: 3001,
      compareDays: 2,
      read: readInline,
    });
    assert.equal(sb.today.mergedPrs, 1);
    assert.equal(sb.prev7d.mergedPrs, 1);
    assert.equal(sb.markers.length, 1);
    assert.ok(sb.comparison);
    const txt = formatScoreboardText(sb);
    assert.match(txt, /CI Scoreboard \(Final-Factory\/ffu\)/);
    assert.match(txt, /shared\/ciMetrics\.ts/);
    assert.match(txt, /held back p50 0m \/ p90 0m/);
    assert.match(txt, /Before vs After PR #3001/);

    // Verify MCP query routes (uses allApart worker thread)
    const sbOut = await queryTestHistory(history, { query: 'ci_scoreboard', repo: 'ffu', days: 4 }, nowMs);
    assert.match(sbOut, /Main breaks \/ merged PR/);
    const brOut = await queryTestHistory(history, { query: 'ci_breaks', repo: 'ffu', days: 7 }, nowMs);
    assert.match(brOut, /infrastructure/);
    const mkOut = await queryTestHistory(history, { query: 'ci_markers', repo: 'ffu' }, nowMs);
    assert.match(mkOut, /fast recheck rollout/);
  } finally {
    cleanup();
  }
});

test('deriveWindowSnapshot keys repeats by (PR, SHA, workflow) and counts only post-green repeats in waste', async () => {
  const nowMs = Date.parse('2026-12-22T20:00:00Z');
  const { history, cleanup } = tmpHistory(() => nowMs);
  const mkRun = (over: Partial<CiRunRecord> & Pick<CiRunRecord, 'runId' | 'workflow' | 'pr' | 'sha' | 'conclusion' | 'createdAt'>): CiRunRecord => ({
    repo: FFU_REPO,
    attempt: 1,
    name: over.workflow,
    event: 'pull_request',
    reason: 'pr-gate',
    branch: `pr-${over.pr}`,
    request: null,
    status: 'completed',
    startedAt: over.createdAt,
    completedAt: over.createdAt,
    queueS: 0,
    runS: 1800,
    runnerS: 1800,
    greenKey: null,
    url: null,
    jobs: [],
    ...over,
  });

  try {
    const readInline = async (sql: string, ...args: (string | number | null)[]) => history.all(sql, ...args);

    // 1. Two different workflows on one PR+commit -> 0 repeats, 0 waste
    history.addCiRuns([
      mkRun({ runId: 1001, workflow: 'ci.yml', pr: 4001, sha: 'aaaa1111', conclusion: 'success', createdAt: '2026-12-21T10:00:00Z', runnerS: 1800 }),
      mkRun({ runId: 1002, workflow: 'mmo.yml', pr: 4001, sha: 'aaaa1111', conclusion: 'success', createdAt: '2026-12-21T10:01:00Z', runnerS: 900 }),
    ]);
    const snapDiffWf = (await deriveWindowSnapshot(history, { repo: FFU_REPO, sinceIso: '2026-12-21T00:00:00Z', untilIso: '2026-12-22T00:00:00Z', read: readInline })).snapshot;
    assert.equal(snapDiffWf.cost.waste.repeats, 0);
    assert.equal(snapDiffWf.cost.waste.rerunAfterFailOrCancel, 0);
    assert.equal(snapDiffWf.cost.waste.rerunAfterNeverStarted, 0);
    assert.equal(snapDiffWf.cost.waste.totalRunnerHours, 0);

    // 2. Re-run of an attempt that never started (cancelled in queue, startedAt null / runnerS 0) -> outside waste
    history.addCiRuns([
      mkRun({ runId: 1003, attempt: 1, workflow: 'ci.yml', pr: 4002, sha: 'bbbb2222', conclusion: 'cancelled', createdAt: '2026-12-21T11:00:00Z', startedAt: null, runS: 0, runnerS: 0 }),
      mkRun({ runId: 1003, attempt: 2, workflow: 'ci.yml', pr: 4002, sha: 'bbbb2222', conclusion: 'success', createdAt: '2026-12-21T11:05:00Z', runnerS: 1800 }),
    ]);
    const snapNeverStarted = (await deriveWindowSnapshot(history, { repo: FFU_REPO, sinceIso: '2026-12-21T00:00:00Z', untilIso: '2026-12-22T00:00:00Z', read: readInline })).snapshot;
    assert.equal(snapNeverStarted.cost.waste.repeats, 0);
    assert.equal(snapNeverStarted.cost.waste.rerunAfterNeverStarted, 0.5);
    assert.equal(snapNeverStarted.cost.waste.totalRunnerHours, 0);

    // 3. Re-run after a failed attempt that ran -> rerunAfterFailOrCancel, outside waste;
    //    followed by a repeat of the same workflow AFTER a green run -> counted in waste.repeats + totalRunnerHours
    history.addCiRuns([
      mkRun({ runId: 1004, attempt: 1, workflow: 'ci.yml', pr: 4003, sha: 'cccc3333', conclusion: 'failure', createdAt: '2026-12-21T12:00:00Z', runnerS: 900 }),
      mkRun({ runId: 1004, attempt: 2, workflow: 'ci.yml', pr: 4003, sha: 'cccc3333', conclusion: 'success', createdAt: '2026-12-21T12:20:00Z', runnerS: 1800 }),
      mkRun({ runId: 1005, attempt: 1, workflow: 'ci.yml', pr: 4003, sha: 'cccc3333', conclusion: 'success', createdAt: '2026-12-21T13:00:00Z', runnerS: 3600 }),
    ]);
    const snapAll = (await deriveWindowSnapshot(history, { repo: FFU_REPO, sinceIso: '2026-12-21T00:00:00Z', untilIso: '2026-12-22T00:00:00Z', read: readInline })).snapshot;
    assert.equal(snapAll.cost.waste.repeats, 1.0);
    assert.equal(snapAll.cost.waste.rerunAfterFailOrCancel, 0.5);
    assert.equal(snapAll.cost.waste.rerunAfterNeverStarted, 0.5);
    assert.equal(snapAll.cost.waste.totalRunnerHours, 1.0);
  } finally {
    cleanup();
  }
});

test('comparePr cuts only at merge time, refreshes stale PRs, and never falls back to open time', async () => {
  const { history, cleanup } = tmpHistory(() => Date.parse('2026-12-23T02:00:00Z'));
  try {
    const readInline = async (sql: string, ...args: (string | number | null)[]) => history.all(sql, ...args);
    // Insert a PR that was cached while still open (mergedAt: null)
    history.addCiPrs([
      {
        repo: FFU_REPO,
        pr: 3067,
        title: 'CI: cancel runs on closed PR',
        branch: 'w10243-cancel',
        base: 'main',
        headSha: 'abc3067',
        mergeSha: null,
        request: 'w10243',
        author: 'lothsahn',
        state: 'open',
        createdAt: '2026-12-22T21:49:01Z',
        mergedAt: null,
        closedAt: null,
        updatedAt: '2026-12-22T22:00:00Z',
      },
    ]);

    // 1. Without refresh (still unmerged): MUST NOT fall back to created_at; emits comparisonNote
    const unmerged = await buildScoreboard(history, {
      repo: FFU_REPO,
      nowMs: Date.parse('2026-12-23T02:00:00Z'),
      comparePr: 3067,
      compareDays: 3,
      read: readInline,
    });
    assert.equal(unmerged.comparison, undefined);
    assert.match(unmerged.comparisonNote ?? '', /not merged yet.*merge time/);
    assert.match(formatScoreboardText(unmerged), /Before vs After: PR #3067 is not merged yet/);

    // 2. With live refresh returning mergedAt: cuts at mergedAt (2026-12-23T01:35:50Z), NOT createdAt (21:49Z)
    const refreshed = await buildScoreboard(history, {
      repo: FFU_REPO,
      nowMs: Date.parse('2026-12-23T02:00:00Z'),
      comparePr: 3067,
      compareDays: 3,
      read: readInline,
      refreshPr: async () => ({
        title: 'CI: cancel runs on closed PR',
        state: 'merged',
        mergedAt: '2026-12-23T01:35:50Z',
        createdAt: '2026-12-22T21:49:01Z',
      }),
    });
    assert.ok(refreshed.comparison);
    assert.equal(refreshed.comparison.pivotAt, '2026-12-23T01:35:50Z');
    assert.equal(refreshed.comparison.before.until, '2026-12-23T01:35:50Z');
    assert.equal(refreshed.comparison.after.since, '2026-12-23T01:35:50Z');
  } finally {
    cleanup();
  }
});
