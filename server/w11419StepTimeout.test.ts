// Tests for w11419: step time-limit hits get their own cause ("ran out of time"), count in all-causes but not
// caused-by-a-merge, collapse consecutive identical runs (even when another job had a passed-alone flake),
// and never hide a true hang (same test/program cut off twice in a row, or a named test failing before the limit).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stepTimeoutIn } from './breakEvidence.ts';
import { buildScoreboard, deriveWindowSnapshot, formatScoreboardText } from './ciMetrics.ts';
import { CiMetricsCollector } from './ciMetricsCollect.ts';
import { deriveMainBreaks } from './mainBreaks.ts';
import { FFU_REPO, GAME_REPO, queryTestHistory, TestHistory } from './testHistory.ts';
import { removeTmp } from './testTmp.ts';

const SINCE = '2026-12-25T00:00:00Z';
const UNTIL = '2026-12-25T13:00:00Z';
const GPU_STEP =
  'Run tools/ci-runners/build_gate.sh --need 6 ./tools/check_temp_leaks.sh python3 tools/run_tests_parallel.py --only ffu-render,ffu-client,ffu-ui,ffu-platform --suites gpu-fast,gpu-slow --no-doc';

/** Exact log shape of ffu ci.yml run 51762310249 (2026-12-25 09:22Z, job check (Windows)). */
const LOG_RUN_1 = [
  '2026-12-25T10:13:12.6782932Z test bounds::the_mass_driver_panel_holds_its_bounds_at_three_resolutions_in_every_locale ... FAILED <14.413s>',
  '2026-12-25T10:13:12.6795291Z test bounds::the_rendered_build_menu_stays_in_its_bounds ... FAILED <14.413s>',
  '2026-12-25T10:13:12.6799924Z failures:',
  '2026-12-25T10:13:12.6800455Z ---- bounds::the_mass_driver_panel_holds_its_bounds_at_three_resolutions_in_every_locale stdout ----',
  '2026-12-25T10:13:12.6801411Z IN FLIGHT after 14.4s when binary was killed by run_tests_parallel timeout',
  '2026-12-25T10:13:12.6803624Z ---- bounds::the_rendered_build_menu_stays_in_its_bounds stdout ----',
  '2026-12-25T10:13:12.6804245Z IN FLIGHT after 14.4s when binary was killed by run_tests_parallel timeout',
  '2026-12-25T10:13:12.6816921Z test result: FAILED. 0 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out',
  '2026-12-25T10:13:12.6856927Z ##[error]run_tests_parallel: whole suite timed out after 2700s (limit 2700s); 9/25 binaries ran, 16 not started; 50.3 of 123.3 GB committed',
  '2026-12-25T10:13:12.6859031Z run_tests_parallel: still running when suite timed out (cut off, neither passed nor failed):',
  '2026-12-25T10:13:12.6863138Z   - ffu-ui/test/bounds: bounds::the_mass_driver_panel_holds_its_bounds_at_three_resolutions_in_every_locale (14s), bounds::the_rendered_build_menu_stays_in_its_bounds (14s)',
  '2026-12-25T10:13:12.6873722Z run_tests_parallel: FAILED: suite timed out after 2700s (limit 2700s)',
  '2026-12-25T10:13:13.5729454Z ##[error]Process completed with exit code 4.',
].join('\n');

/** Exact log shape of ffu ci.yml run 51769116428 (2026-12-25 10:16Z, job check (Windows)). */
const LOG_RUN_2 = [
  '2026-12-25T11:15:28.0776752Z test respawn_lost::one_click_respawns_the_ship_though_the_connection_drops ... FAILED <26.735s>',
  '2026-12-25T11:15:28.0777952Z failures:',
  '2026-12-25T11:15:28.0778747Z ---- respawn_lost::one_click_respawns_the_ship_though_the_connection_drops stdout ----',
  '2026-12-25T11:15:28.0782393Z IN FLIGHT after 26.7s when binary was killed by run_tests_parallel timeout',
  '2026-12-25T11:15:28.0788713Z test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
  '2026-12-25T11:15:28.0816351Z ##[error]run_tests_parallel: whole suite timed out after 2700s (limit 2700s); 11/25 binaries ran, 14 not started; 52.7 of 123.3 GB committed',
  '2026-12-25T11:15:28.0819348Z run_tests_parallel: still running when suite timed out (cut off, neither passed nor failed):',
  '2026-12-25T11:15:28.0820521Z   - ffu-client/test/respawn_lost: respawn_lost::one_click_respawns_the_ship_though_the_connection_drops (27s)',
  '2026-12-25T11:15:28.1029925Z run_tests_parallel: FAILED: suite timed out after 2700s (limit 2700s)',
  '2026-12-25T11:15:28.5174283Z ##[error]Process completed with exit code 4.',
].join('\n');

const shaOf = (n: number) => `${n.toString(16).padStart(8, '0')}${'0'.repeat(32)}`;

async function withHistory(run: (h: TestHistory) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11419-'));
  const h = new TestHistory({ dataDir: dir, now: () => Date.parse(UNTIL) });
  try {
    await run(h);
  } finally {
    h.close();
    removeTmp(dir);
  }
}

function addMainBatch(
  h: TestHistory,
  opts: {
    runId: number;
    pr: number;
    at: string;
    done: string;
    conclusion: 'success' | 'failure';
    stepName?: string;
    failedTests?: string[];
    reruns?: { passed: Record<string, number>; failed: string[] };
    timeoutLog?: string;
  },
) {
  const sha = shaOf(opts.pr);
  h.addCiRuns([
    {
      repo: FFU_REPO,
      runId: opts.runId,
      attempt: 1,
      workflow: 'ci.yml',
      name: 'CI',
      event: 'push',
      reason: 'main-batch',
      branch: 'main',
      sha,
      pr: null,
      request: null,
      status: 'completed',
      conclusion: opts.conclusion,
      createdAt: opts.at,
      startedAt: opts.at,
      completedAt: opts.done,
      queueS: 0,
      runS: 2711,
      runnerS: 10_800,
      greenKey: null,
      url: null,
      jobs: [
        {
          jobId: opts.runId * 10 + 1,
          name: 'check (Windows)',
          runner: 'ffu-lothdesktop-2',
          computer: 'lothdesktop',
          status: 'completed',
          conclusion: opts.conclusion,
          createdAt: opts.at,
          startedAt: opts.at,
          completedAt: opts.done,
          queueS: 0,
          runS: 2711,
          cacheHit: null,
          steps:
            opts.conclusion === 'failure'
              ? [{ stepNum: 14, name: opts.stepName ?? GPU_STEP, category: 'test', conclusion: 'failure', startedAt: opts.at, completedAt: opts.done, runS: 2711 }]
              : [],
        },
        {
          jobId: opts.runId * 10 + 2,
          name: 'test (Windows)',
          runner: 'ffu-lothdesktop-1',
          computer: 'lothdesktop',
          status: 'completed',
          conclusion: 'success',
          createdAt: opts.at,
          startedAt: opts.at,
          completedAt: opts.done,
          queueS: 0,
          runS: 1200,
          cacheHit: null,
          steps: [],
        },
      ],
    },
  ]);
  if (opts.failedTests?.length) {
    h.addRun(
      { source: 'master-batch', key: `run-${opts.runId}`, repo: FFU_REPO, ciRun: opts.runId, attempt: 1, sha, mode: 'test-Windows', started: opts.at, finished: opts.done },
      [
        ...opts.failedTests.map((name) => ({ name, outcome: 'fail' as const, ms: 100 })),
        { name: 'ffu-sim/ok::passes', outcome: 'pass' as const, ms: 10 },
      ],
    );
  }
  if (opts.reruns) h.noteReruns(FFU_REPO, opts.runId, 1, JSON.stringify(opts.reruns));
  if (opts.timeoutLog) {
    const ev = stepTimeoutIn(opts.timeoutLog);
    assert.ok(ev, 'expected timeout evidence from log');
    h.noteStepTimeout(FFU_REPO, opts.runId, 1, JSON.stringify(ev));
  }
}

test('w11419: stepTimeoutIn parses both actual ffu 2700s suite timeout logs and rejects non-limit failures', () => {
  const ev1 = stepTimeoutIn(LOG_RUN_1);
  assert.deepEqual(ev1, {
    reason: 'run_tests_parallel: whole suite timed out after 2700s (limit 2700s)',
    cutOffPrograms: ['ffu-ui/test/bounds'],
    cutOffTests: [
      'bounds::the_mass_driver_panel_holds_its_bounds_at_three_resolutions_in_every_locale',
      'bounds::the_rendered_build_menu_stays_in_its_bounds',
    ],
    failedBeforeLimit: false,
  });

  const ev2 = stepTimeoutIn(LOG_RUN_2);
  assert.deepEqual(ev2, {
    reason: 'run_tests_parallel: whole suite timed out after 2700s (limit 2700s)',
    cutOffPrograms: ['ffu-client/test/respawn_lost'],
    cutOffTests: ['respawn_lost::one_click_respawns_the_ship_though_the_connection_drops'],
    failedBeforeLimit: false,
  });

  // GitHub Actions' own step timeout message is also recognized.
  const ghEv = stepTimeoutIn("2026-12-25T10:00:00Z ##[error]The action 'Run GPU suite' has timed out after 45 minutes.");
  assert.deepEqual(ghEv, {
    reason: "The action 'Run GPU suite' has timed out after 45 minutes.",
    cutOffPrograms: [],
    cutOffTests: [],
    failedBeforeLimit: false,
  });

  // A single test hitting its per-test warning or long duration without a suite/step limit message is NOT a step timeout.
  const perTestOnly = [
    '2026-12-19T10:18:51Z ##[warning]run_tests_parallel: ffu-client test it::ui_drive: ui_drive::slow_test is still running after 750s (limit 1500s, pid 52216)',
    '2026-12-19T10:28:16Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  assert.equal(stepTimeoutIn(perTestOnly), null);

  // Echoed workflow script lines containing the phrase do not trigger detection.
  assert.equal(stepTimeoutIn('2026-12-25T10:00:00Z \x1b[36;1mecho "run_tests_parallel: whole suite timed out after 2700s (limit 2700s)"\x1b[0m'), null);
});

test('w11419: stepTimeoutIn flags failedBeforeLimit when a named test failed before the suite timed out', () => {
  const logWithRealFail = [
    '2026-12-25T09:40:00.000Z test ui_drive::real_regression_broke_before_timeout ... FAILED <5.120s>',
    '2026-12-25T09:40:00.001Z failures:',
    '2026-12-25T09:40:00.002Z ---- ui_drive::real_regression_broke_before_timeout stdout ----',
    '2026-12-25T09:40:00.003Z thread panicked at assertion failed: expected 1, got 2',
    '2026-12-25T09:40:00.004Z test result: FAILED. 10 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
    LOG_RUN_2,
  ].join('\n');
  const ev = stepTimeoutIn(logWithRealFail);
  assert.ok(ev);
  assert.equal(ev.failedBeforeLimit, true);
});

test('w11419: consecutive 2700s suite timeouts (with a passed-alone flake on run 2) collapse into one ran-out-of-time break excluded from merge breaks', () =>
  withHistory(async (h) => {
    for (let pr = 1; pr <= 10; pr++) {
      const at = `2026-12-25T0${Math.min(9, pr)}:00:00Z`;
      h.addCiPrs([{ repo: FFU_REPO, pr, title: `pr ${pr}`, branch: `b${pr}`, base: 'main', headSha: null, mergeSha: shaOf(pr), request: null, author: 'x', state: 'merged', createdAt: at, mergedAt: at, closedAt: at, updatedAt: at }]);
    }
    addMainBatch(h, { runId: 100, pr: 1, at: '2026-12-25T08:00:00Z', done: '2026-12-25T08:45:00Z', conclusion: 'success' });
    addMainBatch(h, { runId: 51762310249, pr: 5, at: '2026-12-25T09:22:40Z', done: '2026-12-25T10:13:59Z', conclusion: 'failure', timeoutLog: LOG_RUN_1 });
    addMainBatch(h, {
      runId: 51769116428,
      pr: 8,
      at: '2026-12-25T10:16:52Z',
      done: '2026-12-25T11:40:55Z',
      conclusion: 'failure',
      failedTests: ['ffu-lint/tools::limited_checks'],
      reruns: { passed: { 'ffu-lint/tools::limited_checks': 1 }, failed: [] },
      timeoutLog: LOG_RUN_2,
    });

    const { breaks: rows } = await deriveMainBreaks(h, FFU_REPO, SINCE, UNTIL);
    // The flake that blocked nothing has a row of its own and is no break (w11782).
    assert.deepEqual(rows.filter((b) => b.nonBlocking).map((b) => [b.test, b.cause]), [['ffu-lint/tools::limited_checks', 'flaky']]);
    const breaks = rows.filter((b) => !b.nonBlocking);
    assert.equal(breaks.length, 1, 'consecutive identical step timeouts collapse into one break');
    assert.equal(breaks[0]!.cause, 'timed-out');
    assert.equal(breaks[0]!.pr, null);
    assert.equal(breaks[0]!.redRuns, 2);

    const { snapshot } = await deriveWindowSnapshot(h, { repo: FFU_REPO, sinceIso: SINCE, untilIso: UNTIL });
    assert.equal(snapshot.mainHealth.breaks, 1, 'counted in all-causes breaks');
    assert.equal(snapshot.mainHealth.mergeBreaks, 0, 'excluded from caused-by-a-merge breaks');
    assert.equal(snapshot.mainHealth.byCause['timed-out'].breaks, 1);
    assert.equal(snapshot.metrics.breaks_per_merged_pr_pct, 10);
    assert.equal(snapshot.metrics.merge_breaks_per_merged_pr_pct, 0);

    const sbText = formatScoreboardText(await buildScoreboard(h, { repo: FFU_REPO, nowMs: Date.parse(UNTIL) }));
    assert.match(sbText, /1 red for any cause, 0 caused by a merge.*ran out of time 1/);
    const breaksText = await queryTestHistory(h, { query: 'ci_breaks', repo: 'ffu', days: 7 }, Date.parse(UNTIL));
    assert.match(breaksText, /1 distinct breaks, 0 of them caused by a merge/);
    assert.match(breaksText, /ran out of time/);
  }));

test('w11419: a green full run between two step timeouts keeps them as two separate breaks', () =>
  withHistory(async (h) => {
    addMainBatch(h, { runId: 101, pr: 1, at: '2026-12-25T07:00:00Z', done: '2026-12-25T07:50:00Z', conclusion: 'failure', timeoutLog: LOG_RUN_1 });
    addMainBatch(h, { runId: 102, pr: 2, at: '2026-12-25T08:00:00Z', done: '2026-12-25T08:50:00Z', conclusion: 'success' });
    addMainBatch(h, { runId: 103, pr: 3, at: '2026-12-25T09:00:00Z', done: '2026-12-25T09:50:00Z', conclusion: 'failure', timeoutLog: LOG_RUN_2 });

    const { breaks } = await deriveMainBreaks(h, FFU_REPO, SINCE, UNTIL);
    assert.equal(breaks.length, 2);
    assert.deepEqual(breaks.map((b) => [b.cause, b.redRuns]), [['timed-out', 1], ['timed-out', 1]]);
  }));

test('w11419: a true hang (same test or program cut off in two consecutive runs) stays a real merge break', () =>
  withHistory(async (h) => {
    addMainBatch(h, { runId: 201, pr: 1, at: '2026-12-25T08:00:00Z', done: '2026-12-25T08:45:00Z', conclusion: 'success' });
    addMainBatch(h, { runId: 202, pr: 2, at: '2026-12-25T09:00:00Z', done: '2026-12-25T09:50:00Z', conclusion: 'failure', timeoutLog: LOG_RUN_2 });
    addMainBatch(h, { runId: 203, pr: 3, at: '2026-12-25T10:00:00Z', done: '2026-12-25T10:50:00Z', conclusion: 'failure', timeoutLog: LOG_RUN_2 });

    const { breaks } = await deriveMainBreaks(h, FFU_REPO, SINCE, UNTIL);
    assert.equal(breaks.length, 1);
    assert.equal(breaks[0]!.cause, 'gate-missed', 'repeated cut-off of the same test/program must not be hidden as timed-out');
    assert.equal(breaks[0]!.redRuns, 2);
  }));

test('w11419: a named test failing before the time limit stays a real merge break', () =>
  withHistory(async (h) => {
    const logWithNamedFail = [
      '2026-12-25T09:40:00.000Z test ui_drive::real_regression_broke_before_timeout ... FAILED <5.120s>',
      '2026-12-25T09:40:00.001Z test result: FAILED. 10 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
      LOG_RUN_1,
    ].join('\n');
    addMainBatch(h, { runId: 301, pr: 1, at: '2026-12-25T08:00:00Z', done: '2026-12-25T08:45:00Z', conclusion: 'success' });
    addMainBatch(h, { runId: 302, pr: 2, at: '2026-12-25T09:00:00Z', done: '2026-12-25T09:50:00Z', conclusion: 'failure', timeoutLog: logWithNamedFail });

    const { breaks } = await deriveMainBreaks(h, FFU_REPO, SINCE, UNTIL);
    assert.equal(breaks.length, 1);
    assert.equal(breaks[0]!.cause, 'gate-missed', 'named failure before time limit must not be hidden as timed-out');
  }));

test('w11419: collector reads and stores step_timeout from failed main job logs', () =>
  withHistory(async (h) => {
    const job = (id: number, name: string, conclusion: string) => ({
      id, name, status: 'completed', conclusion, runnerName: null, createdAt: SINCE, startedAt: SINCE, completedAt: SINCE, steps: [],
    });
    h.setMeta(`ci_metrics_pr_backfill_done:${FFU_REPO}`, SINCE);
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history: h,
      now: () => Date.parse(UNTIL),
      backfillDays: 2,
      gh: {
        runs: async (repo, { page, created }) =>
          repo === FFU_REPO && page === 1 && !created
            ? [{ id: 51762310249, runAttempt: 1, workflow: 'ci.yml', name: null, event: 'push', branch: 'main', sha: shaOf(5), pr: null, status: 'completed', conclusion: 'failure', createdAt: '2026-12-25T09:22:40Z', startedAt: null, updatedAt: null, commitMessage: null, url: null }]
            : [],
        jobs: async () => [job(160020148635, 'check (Windows)', 'failure'), job(160020148551, 'test (Windows)', 'success')],
        prs: async () => [],
        jobLog: async (_repo, id) => (id === 160020148635 ? LOG_RUN_1 : ''),
      },
    });
    await collector.look();
    const row = h.all('SELECT step_timeout, machine_kill, compile_error FROM ci_runs WHERE run_id = 51762310249')[0]!;
    assert.equal(row.compile_error, '');
    assert.equal(row.machine_kill, '');
    const parsed = JSON.parse(String(row.step_timeout));
    assert.equal(parsed.reason, 'run_tests_parallel: whole suite timed out after 2700s (limit 2700s)');
    assert.deepEqual(parsed.cutOffPrograms, ['ffu-ui/test/bounds']);
    assert.equal(parsed.failedBeforeLimit, false);
  }));
