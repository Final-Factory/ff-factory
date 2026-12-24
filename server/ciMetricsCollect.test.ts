import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  backfillBudgetFor,
  buildCiRunRecord,
  CiMetricsCollector,
  classifyRunReason,
  computerOfRunner,
  extractGreenReuseInfo,
  extractRequestFromText,
  stepCategoryOf,
  type CiMetricsGh,
  type RawGhJob,
  type RawGhRun,
} from './ciMetricsCollect.ts';
import { FFU_REPO, GAME_REPO, TestHistory, type CiPrRecord } from './testHistory.ts';

function tmpHistory(now = () => Date.parse('2026-12-22T20:00:00Z')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ci-metrics-'));
  const history = new TestHistory({ dataDir: dir, now });
  return {
    dir,
    history,
    cleanup: () => {
      history.close();
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Windows can keep the WAL handle open briefly while the writer thread exits.
      }
    },
  };
}

test('computerOfRunner maps FFBox, self-hosted, and GitHub-hosted runners', () => {
  assert.equal(computerOfRunner('ffghr-loth2400-ffu2-eecf989f'), 'loth2400');
  assert.equal(computerOfRunner('ffghr-loth2400-2-bd3a897a'), 'loth2400');
  assert.equal(computerOfRunner('ffu-biscuit'), 'biscuit');
  assert.equal(computerOfRunner('ffu-lothdesktop-2'), 'lothdesktop');
  assert.equal(computerOfRunner('ffu-m3-1'), 'm3');
  assert.equal(computerOfRunner('ff-beast-1'), 'beast');
  assert.equal(computerOfRunner('GitHub Actions 42'), 'github-hosted');
  assert.equal(computerOfRunner(null), null);
});

test('stepCategoryOf categorizes both FFU and FinalFactory steps', () => {
  assert.equal(stepCategoryOf('Set up job'), 'setup');
  assert.equal(stepCategoryOf('on FFBox, the warm workspace from the host\'s cache (w4084)'), 'checkout');
  assert.equal(stepCategoryOf('Run actions/checkout@3d3c42e5'), 'checkout');
  assert.equal(stepCategoryOf('Run actions/cache/restore@55cc8345'), 'cache');
  assert.equal(stepCategoryOf('Run Final-Factory/ci-actions/rust-cache@f6814bb'), 'cache');
  assert.equal(stepCategoryOf('the test build, clippy inside it; beside it the pull request\'s row numbers'), 'compile');
  assert.equal(stepCategoryOf('the fast suite of the selected crates\' test binaries'), 'test');
  assert.equal(stepCategoryOf('Activate Unity and run tests'), 'test');
  assert.equal(stepCategoryOf('Run rm -rf crosscheck-out && cargo test'), 'test');
  assert.equal(stepCategoryOf('renderer golden images'), 'test');
  assert.equal(stepCategoryOf('Run tools/fuzz/fuzz.sh'), 'test');
  assert.equal(stepCategoryOf("offer the workspace to the host's cache"), 'cache');
  assert.equal(stepCategoryOf("the pull request's builds"), 'compile');
  assert.equal(stepCategoryOf('Run python3 tools/ci-runners/inherited.py'), 'inherited');
  assert.equal(stepCategoryOf('Run actions/upload-artifact@043fb46d'), 'upload');
  assert.equal(stepCategoryOf('Hand the test results to the host'), 'upload');
  assert.equal(stepCategoryOf('keep target/ under 20 GB'), 'cleanup');
  assert.equal(stepCategoryOf('Complete job'), 'cleanup');
});

test('extractGreenReuseInfo reads key and hit from step name without log downloads', () => {
  const info = extractGreenReuseInfo([
    { name: 'Set up job' },
    { name: 'Run python3 tools/ci-runners/green_reuse.py --said .ffu-green/run.txt --hit "true" --key "11111111111111112222222222222222" --pr "3018"' },
  ]);
  assert.equal(info.greenKey, '11111111111111112222222222222222');
  assert.equal(info.cacheHit, 1);

  const miss = extractGreenReuseInfo([
    { name: 'Run python3 tools/ci-runners/green_reuse.py --hit "false" --key "aaaa1111aaaa1111"' },
  ]);
  assert.equal(miss.greenKey, 'aaaa1111aaaa1111');
  assert.equal(miss.cacheHit, 1, 'restored by key prefix: actions/cache says cache-hit false (w10400)');

  const step = 'Run python3 tools/ci-runners/green_reuse.py --hit "" --key "aaaa1111aaaa1111"';
  const mark = (said: string) => extractGreenReuseInfo([{ name: step }, { name: `green_reuse.py said ${said}` }]);
  assert.deepEqual(mark('mode=quick mark=api'), { greenKey: 'aaaa1111aaaa1111', cacheHit: 1 });
  assert.equal(mark('mode=reuse mark=cache').cacheHit, 1);
  assert.equal(mark('mode=quick mark=grouped').cacheHit, 1, 'a grouped repeat check (w10798)');
  assert.equal(mark('mode=full mark=none').cacheHit, null);
  assert.equal(mark('mode=${{ steps.reuse.outputs.mode }} mark=${{ steps.reuse.outputs.mark }}').cacheHit, null, 'a skipped step');
});

test('extractRequestFromText prefers Request:/Part of: tags over branch tokens', () => {
  assert.equal(extractRequestFromText('Summary\nRequest: w10240\nRelated: w9540'), 'w10240');
  assert.equal(extractRequestFromText('Part of: w10154'), 'w10154');
  assert.equal(extractRequestFromText('feat/w10168-achievements'), 'w10168');
  assert.equal(extractRequestFromText('main'), null);
});

test('classifyRunReason distinguishes pr-gate, recheck, main-batch, culprit, release, and schedule', () => {
  assert.equal(classifyRunReason({ workflow: 'culprit.yml', event: 'workflow_run', branch: 'main', commitMessage: null }, [], false), 'culprit');
  assert.equal(classifyRunReason({ workflow: 'master-batch.yml', event: 'schedule', branch: 'master', commitMessage: null }, [], false), 'main-batch');
  assert.equal(classifyRunReason({ workflow: 'ci.yml', event: 'push', branch: 'main', commitMessage: null }, [], false), 'main-batch');
  assert.equal(classifyRunReason({ workflow: 'main.yml', event: 'push', branch: 'master', commitMessage: null }, [], false), 'release');
  assert.equal(classifyRunReason({ workflow: 'batch.yml', event: 'schedule', branch: 'main', commitMessage: null }, [], false), 'schedule');
  assert.equal(classifyRunReason({ workflow: 'ci.yml', event: 'pull_request', branch: 'w10240-x', commitMessage: 'feat' }, [], false), 'pr-gate');
  assert.equal(classifyRunReason({ workflow: 'ci.yml', event: 'pull_request', branch: 'w10240-x', commitMessage: 'feat' }, [], true), 'recheck');
  assert.equal(
    classifyRunReason({ workflow: 'ci.yml', event: 'pull_request', branch: 'w10240-x', commitMessage: "Merge branch 'main' into w10240-x" }, [], false),
    'pr-gate',
  );
});

test('classifyRunReason counts a grouped ff-recheck/* dispatch as recheck, and only that (w10798)', () => {
  const reason = (event: string, branch: string, hasPriorGreen = false) =>
    classifyRunReason({ workflow: 'ci.yml', event, branch, commitMessage: null }, [], hasPriorGreen);
  assert.equal(reason('workflow_dispatch', 'ff-recheck/3201-3202-1'), 'recheck');
  assert.equal(reason('workflow_dispatch', 'w10240-x'), 'other');
  assert.equal(reason('workflow_dispatch', 'x/ff-recheck/1-2-3'), 'other');
  assert.equal(reason('workflow_dispatch', 'main'), 'main-batch');
  assert.equal(reason('pull_request', 'ff-recheck/3201-3202-1'), 'pr-gate');
  assert.equal(reason('pull_request', 'ff-recheck/3201-3202-1', true), 'recheck');
});

test('CiMetricsCollector collects live runs, detects recheck via prior green_key, backfills by day, and prunes old rows', async () => {
  let nowMs = Date.parse('2026-12-22T20:00:00Z');
  const { history, cleanup } = tmpHistory(() => nowMs);
  try {
    const ffuRun1: RawGhRun = {
      id: 1001,
      runAttempt: 1,
      workflow: 'ci.yml',
      name: 'ci',
      event: 'pull_request',
      branch: 'w10142-station-parent',
      sha: 'aaa111',
      pr: 3018,
      status: 'completed',
      conclusion: 'success',
      createdAt: '2026-12-22T17:00:00Z',
      startedAt: '2026-12-22T17:02:00Z',
      updatedAt: '2026-12-22T17:15:00Z',
      commitMessage: 'feat: station parent',
      url: 'https://github.com/Final-Factory/ffu/actions/runs/1001',
    };
    const ffuRun2: RawGhRun = {
      id: 1002,
      runAttempt: 1,
      workflow: 'ci.yml',
      name: 'ci',
      event: 'pull_request',
      branch: 'w10142-station-parent',
      sha: 'bbb222',
      pr: null, // omitted by GitHub; matched via ci_prs
      status: 'completed',
      conclusion: 'success',
      createdAt: '2026-12-22T17:36:59Z',
      startedAt: '2026-12-22T17:41:15Z',
      updatedAt: '2026-12-22T18:00:17Z',
      commitMessage: 'update branch',
      url: 'https://github.com/Final-Factory/ffu/actions/runs/1002',
    };
    const jobsByRun = new Map<number, RawGhJob[]>([
      [
        1001,
        [
          {
            id: 5001,
            name: 'gate',
            status: 'completed',
            conclusion: 'success',
            runnerName: 'ffu-biscuit',
            createdAt: '2026-12-22T17:00:00Z',
            startedAt: '2026-12-22T17:02:00Z',
            completedAt: '2026-12-22T17:15:00Z',
            steps: [
              { number: 1, name: 'Set up job', conclusion: 'success', startedAt: '2026-12-22T17:02:00Z', completedAt: '2026-12-22T17:02:05Z' },
              { number: 11, name: 'Run python3 tools/ci-runners/green_reuse.py --hit "" --key "0000111100001111"', conclusion: 'success', startedAt: '2026-12-22T17:02:05Z', completedAt: '2026-12-22T17:02:06Z' },
              { number: 19, name: 'the test build, clippy inside it', conclusion: 'success', startedAt: '2026-12-22T17:02:06Z', completedAt: '2026-12-22T17:10:06Z' },
              { number: 20, name: 'the fast suite of the selected crates', conclusion: 'success', startedAt: '2026-12-22T17:10:06Z', completedAt: '2026-12-22T17:14:06Z' },
            ],
          },
          {
            id: 5002,
            name: 'check',
            status: 'completed',
            conclusion: 'skipped',
            runnerName: null,
            createdAt: '2026-12-22T17:00:00Z',
            startedAt: '2026-12-22T17:00:00Z',
            completedAt: '2026-12-22T17:00:00Z',
            steps: [],
          },
        ],
      ],
      [
        1002,
        [
          {
            id: 5003,
            name: 'gate',
            status: 'completed',
            conclusion: 'success',
            runnerName: 'ffghr-loth2400-ffu2-eecf989f',
            createdAt: '2026-12-22T17:36:59Z',
            startedAt: '2026-12-22T17:41:15Z',
            completedAt: '2026-12-22T18:00:17Z',
            steps: [
              { number: 11, name: 'Run python3 tools/ci-runners/green_reuse.py --hit "false" --key "0000111100001111"', conclusion: 'success', startedAt: '2026-12-22T17:41:15Z', completedAt: '2026-12-22T17:41:16Z' },
            ],
          },
        ],
      ],
    ]);
    const pr3018: CiPrRecord = {
      repo: FFU_REPO,
      pr: 3018,
      title: 'Station parent',
      branch: 'w10142-station-parent',
      base: 'main',
      headSha: 'bbb222',
      mergeSha: 'ccc333',
      request: 'w10142',
      author: 'Lothsahn',
      state: 'merged',
      createdAt: '2026-12-22T16:50:00Z',
      mergedAt: '2026-12-22T18:05:00Z',
      closedAt: '2026-12-22T18:05:00Z',
      updatedAt: '2026-12-22T18:05:00Z',
    };

    const gh: CiMetricsGh = {
      runs: async (repo, { page, created }) => {
        if (repo !== FFU_REPO || page > 1) return [];
        if (created && created !== '2026-12-22') return [];
        return [ffuRun2, ffuRun1];
      },
      jobs: async (_repo, runId) => jobsByRun.get(runId) ?? [],
      prs: async (repo, page) => (repo === FFU_REPO && page === 1 ? [pr3018] : []),
    };

    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history,
      gh,
      now: () => nowMs,
      backfillDays: 2,
    });

    const first = await collector.look();
    assert.deepEqual(first, { runs: 2, jobs: 3, steps: 5, prs: 1 });

    // Second look should be idempotent (no duplicate runs)
    const second = await collector.look();
    assert.equal(second?.runs, 0);

    const rows = history.all('SELECT run_id, reason, pr, request, queue_s, runner_s, green_key FROM ci_runs ORDER BY run_id');
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.reason, 'pr-gate');
    assert.equal(rows[0]!.pr, 3018);
    assert.equal(rows[0]!.request, 'w10142');
    assert.equal(rows[0]!.queue_s, 120);
    assert.equal(rows[0]!.runner_s, 780); // skipped job contributes 0
    assert.equal(rows[1]!.reason, 'recheck'); // detected via prior green_key!
    assert.equal(rows[1]!.pr, 3018); // matched via ci_prs!
    assert.equal(rows[1]!.request, 'w10142');

    const jobs = history.all('SELECT job_id, computer, run_s, cache_hit FROM ci_jobs ORDER BY job_id');
    assert.equal(jobs[0]!.computer, 'biscuit');
    assert.equal(jobs[0]!.run_s, 780);
    assert.equal(jobs[1]!.run_s, 0);
    assert.equal(jobs[2]!.computer, 'loth2400');

    // Retention pruning: advance 70 days -> steps pruned, jobs & runs retained
    nowMs = Date.parse('2027-03-05T20:00:00Z');
    await history.pruneApart();
    assert.equal(history.all('SELECT count(*) AS n FROM ci_steps')[0]!.n, 0);
    assert.equal(history.all('SELECT count(*) AS n FROM ci_jobs')[0]!.n, 3);
    assert.equal(history.all('SELECT count(*) AS n FROM ci_runs')[0]!.n, 2);

    // Advance 400 days -> everything pruned
    nowMs = Date.parse('2028-02-01T20:00:00Z');
    await history.pruneApart();
    assert.equal(history.all('SELECT count(*) AS n FROM ci_jobs')[0]!.n, 0);
    assert.equal(history.all('SELECT count(*) AS n FROM ci_runs')[0]!.n, 0);
    assert.equal(history.all('SELECT count(*) AS n FROM ci_prs')[0]!.n, 0);
  } finally {
    cleanup();
  }
});

test('a main batch that completes after the newest 100 runs moved past it is still recorded, once (w10822)', async () => {
  const { history, cleanup } = tmpHistory(() => Date.parse('2026-12-24T02:00:00Z'));
  try {
    const run = (id: number, branch: string): RawGhRun => ({
      id,
      runAttempt: 1,
      workflow: 'ci.yml',
      name: 'ci',
      event: 'workflow_dispatch',
      branch,
      sha: `sha${id}`,
      pr: null,
      status: 'completed',
      conclusion: 'failure',
      createdAt: '2026-12-23T21:31:46Z',
      startedAt: '2026-12-23T21:31:46Z',
      updatedAt: '2026-12-23T23:38:56Z',
      commitMessage: null,
      url: null,
    });
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history,
      gh: {
        runs: async (repo, { page, created, branch }) => {
          if (repo !== FFU_REPO || page > 1 || created) return [];
          return branch === 'main' ? [run(2, 'main'), run(1, 'main')] : [run(3, 'w1-x'), run(2, 'main')];
        },
        jobs: async () => [],
        prs: async () => [],
      },
      now: () => Date.parse('2026-12-24T02:00:00Z'),
      backfillDays: 2,
    });
    assert.equal((await collector.look())?.runs, 3);
    assert.deepEqual(
      history.all("SELECT run_id FROM ci_runs WHERE reason = 'main-batch' ORDER BY run_id").map((r) => r.run_id),
      [1, 2],
    );
    assert.equal((await collector.look())?.runs, 0);
  } finally {
    cleanup();
  }
});

test('buildCiRunRecord computes runner_s from started jobs only', () => {
  const rec = buildCiRunRecord(
    GAME_REPO,
    {
      id: 42,
      runAttempt: 1,
      workflow: 'main.yml',
      name: 'Test Runner',
      event: 'pull_request',
      branch: 'w9999-fix',
      sha: 'abc',
      pr: 4898,
      status: 'completed',
      conclusion: 'success',
      createdAt: '2026-12-22T15:50:32Z',
      startedAt: '2026-12-22T15:50:32Z',
      updatedAt: '2026-12-22T16:21:51Z',
      commitMessage: null,
      url: null,
    },
    [
      {
        id: 1,
        name: 'Test in editmode',
        status: 'completed',
        conclusion: 'success',
        runnerName: 'ffghr-loth2400-2-bd3a897a',
        createdAt: '2026-12-22T15:50:33Z',
        startedAt: '2026-12-22T15:52:14Z',
        completedAt: '2026-12-22T16:21:50Z',
        steps: [],
      },
      {
        id: 2,
        name: 'Release',
        status: 'completed',
        conclusion: 'skipped',
        runnerName: null,
        createdAt: '2026-12-22T15:50:33Z',
        startedAt: '2026-12-22T15:50:34Z',
        completedAt: '2026-12-22T15:50:34Z',
        steps: [],
      },
    ],
    { pr: 4898, request: 'w9999', hasPriorGreen: false },
  );
  assert.equal(rec.reason, 'pr-gate');
  assert.equal(rec.queueS, 101);
  assert.equal(rec.runnerS, 1776);
  assert.equal(rec.jobs[0]!.computer, 'loth2400');
  assert.equal(rec.jobs[1]!.runS, 0);
});

test('backfillBudgetFor scales with GitHub REST remaining and fetchPr upserts merged PR', async () => {
  assert.equal(backfillBudgetFor(undefined), 120);
  assert.equal(backfillBudgetFor(3500), 120);
  assert.equal(backfillBudgetFor(1500), 40);
  assert.equal(backfillBudgetFor(700), 20);
  assert.equal(backfillBudgetFor(499), 0);

  const { dir, history, cleanup } = tmpHistory();
  try {
    const gh: CiMetricsGh = {
      runs: async () => [],
      jobs: async () => [],
      prs: async () => [],
      pr: async (repo, pr) => ({
        repo,
        pr,
        title: 'Freshly merged PR',
        branch: 'w10243-fix',
        base: 'main',
        headSha: 'abc123',
        mergeSha: 'def456',
        request: 'w10243',
        author: 'lothsahn',
        state: 'merged',
        createdAt: '2026-12-22T21:49:01Z',
        mergedAt: '2026-12-23T01:35:50Z',
        closedAt: '2026-12-23T01:35:50Z',
        updatedAt: '2026-12-23T01:35:50Z',
      }),
    };
    const collector = new CiMetricsCollector({ cfg: { dataDir: dir }, history, gh });
    const got = await collector.fetchPr(FFU_REPO, 3067);
    assert.equal(got?.mergedAt, '2026-12-23T01:35:50Z');
    await history.idle();
    const row = history.all('SELECT state, merged_at FROM ci_prs WHERE repo = ? AND pr = ?', FFU_REPO, 3067)[0];
    assert.equal(row?.state, 'merged');
    assert.equal(row?.merged_at, '2026-12-23T01:35:50Z');
  } finally {
    cleanup();
  }
});
