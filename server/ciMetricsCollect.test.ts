import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { FFU_REPO, GAME_REPO, TestHistory, type CiPrRecord, type CiRunRecord } from './testHistory.ts';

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

/** A GitHub that lists as the real one does: newest created first, 100 a page, a run at its latest attempt only. */
function fakeGitHub(attempts: () => RawGhRun[]): CiMetricsGh {
  const latest = () => {
    const all = attempts();
    return all.filter((r) => !all.some((o) => o.id === r.id && o.runAttempt > r.runAttempt));
  };
  return {
    runs: async (repo, { page, created, branch }) => {
      if (repo !== FFU_REPO) return [];
      const [from, to] = created?.includes('..') ? created.split('..') : [`${created}T00:00:00Z`, `${created}T23:59:59Z`];
      return latest()
        .filter((r) => r.status === 'completed' && (!branch || r.branch === branch) && (!created || (r.createdAt >= from! && r.createdAt <= to!)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)
        .slice((page - 1) * 100, page * 100);
    },
    attempt: async (_repo, id, n) => attempts().find((r) => r.id === id && r.runAttempt === n),
    jobs: async () => [],
    prs: async () => [],
  };
}

const ciRun = (id: number, createdAt: string, over: Partial<RawGhRun> = {}): RawGhRun => ({
  id,
  runAttempt: 1,
  workflow: 'repeat.yml',
  name: 'repeat',
  event: 'workflow_dispatch',
  branch: 'w1-x',
  sha: `sha${id}`,
  pr: null,
  status: 'completed',
  conclusion: 'success',
  createdAt,
  startedAt: createdAt,
  updatedAt: createdAt,
  commitMessage: null,
  url: null,
  ...over,
});

test('a run that completes, or is run again, after 100 newer ones is recorded with every attempt (w10272)', async () => {
  let nowMs = Date.parse('2026-12-23T12:05:00Z');
  const { history, cleanup } = tmpHistory(() => nowMs);
  try {
    history.setMeta(`ci_metrics_backfill_done:${FFU_REPO}`, '2026-12-23T00:00:00Z');
    let runs = [ciRun(1, '2026-12-23T11:51:00Z', { status: 'in_progress', conclusion: null }), ciRun(2, '2026-12-23T11:52:00Z')];
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history,
      gh: fakeGitHub(() => runs),
      now: () => nowMs,
      backfillDays: 2,
    });
    const recorded = () => history.all('SELECT run_id, attempt FROM ci_runs WHERE run_id < 1000 ORDER BY 1, 2').map((r) => `${r.run_id}#${r.attempt}`);
    await collector.look();
    assert.deepEqual(recorded(), ['2#1']);

    const newer = Array.from({ length: 100 }, (_, i) => ciRun(1000 + i, '2026-12-23T14:00:00Z'));
    // Run 1 completed late, run 2 was run again, and run 3 was run again before any look saw its first attempt.
    const late = [1, 2, 3].flatMap((id) => [ciRun(id, '2026-12-23T11:52:00Z', { conclusion: 'cancelled' }), ...(id > 1 ? [ciRun(id, '2026-12-23T11:52:00Z', { runAttempt: 2 })] : [])]);
    runs = [...newer, ...late];
    for (let i = 0; i < 12; i++) {
      nowMs = Date.parse('2026-12-23T14:40:00Z') + i * 5 * 60_000;
      await collector.look();
    }
    assert.deepEqual(recorded(), ['1#1', '2#1', '2#2', '3#1', '3#2']);
    assert.equal(history.all('SELECT count(*) AS n FROM ci_runs')[0]!.n, 105);
  } finally {
    cleanup();
  }
});

test('a look that ends before its runs are written does not move the backfill past them (w10272)', async () => {
  const nowMs = Date.parse('2026-12-22T20:00:00Z');
  const { history, cleanup } = tmpHistory(() => nowMs);
  try {
    let down = true;
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history,
      gh: {
        ...fakeGitHub(() => [ciRun(7, '2026-12-20T01:00:00Z')]),
        jobs: async () => {
          if (down) throw new Error('the portal stopped here');
          return [];
        },
      },
      now: () => nowMs,
      backfillDays: 2,
    });
    await collector.look();
    assert.equal(history.meta(`ci_metrics_backfill_done:${FFU_REPO}`), undefined);
    down = false;
    await collector.look();
    assert.deepEqual(history.all('SELECT run_id FROM ci_runs').map((r) => r.run_id), [7]);
    assert.ok(history.meta(`ci_metrics_backfill_done:${FFU_REPO}`));
  } finally {
    cleanup();
  }
});

test('a run the finished backfill lost is found again by the sweep of older slices, across restarts (w10272)', async () => {
  let nowMs = Date.parse('2026-12-24T04:00:00Z');
  const { history, cleanup } = tmpHistory(() => nowMs);
  try {
    history.setMeta(`ci_metrics_backfill_done:${FFU_REPO}`, '2026-12-23T05:28:24Z');
    const days = ['2026-11-28T00:20:00Z', '2026-12-05T13:00:00Z', '2026-12-21T17:00:00Z', '2026-12-22T11:00:00Z'];
    const github = fakeGitHub(() => days.map((d, k) => ciRun(k + 1, d)));
    for (let i = 0; i < 125; i++) {
      nowMs += 5 * 60_000;
      const collector = new CiMetricsCollector({
        cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
        history,
        gh: { ...github, runs: async (repo, o) => (o.created ? github.runs(repo, o) : []) },
        now: () => nowMs,
        backfillDays: 30,
      });
      await collector.look();
    }
    assert.deepEqual(history.all('SELECT run_id FROM ci_runs ORDER BY 1').map((r) => r.run_id), [1, 2, 3, 4]);
  } finally {
    cleanup();
  }
});

test('rechecks stored without a mark or an earlier green become pr-gates once, and keep their old reason (w10868)', async () => {
  const nowMs = Date.parse('2026-12-24T06:00:00Z');
  const { history, cleanup } = tmpHistory(() => nowMs);
  try {
    const GREEN = '0000111100001111';
    const at = (runId: number) => `2026-12-0${runId < 200 ? 4 : 5}T01:00:00.${runId}Z`;
    const run = (runId: number, o: Partial<CiRunRecord> & { hit?: 0 | 1; noSteps?: boolean } = {}): CiRunRecord => {
      const { hit, noSteps, ...rest } = o;
      return {
        repo: FFU_REPO, runId, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'pull_request', reason: 'recheck', branch: 'b', sha: `s${runId}`,
        pr: 1, request: null, status: 'completed', conclusion: 'success', createdAt: at(runId), startedAt: at(runId), completedAt: at(runId),
        queueS: 0, runS: 60, runnerS: 60, greenKey: null, url: null,
        jobs: [
          {
            jobId: runId, name: 'gate', status: 'completed', conclusion: 'success', runner: 'r', computer: null, createdAt: at(runId), startedAt: at(runId),
            completedAt: at(runId), queueS: 0, runS: 60, cacheHit: hit ?? null,
            steps: noSteps ? [] : [{ stepNum: 1, name: 'Set up job', category: 'setup', conclusion: 'success', startedAt: null, completedAt: null, runS: 1 }],
          },
        ],
        ...rest,
      };
    };
    const wrong = [run(101), run(102, { greenKey: 'a'.repeat(40) }), run(103, { runnerS: 0, conclusion: 'cancelled', jobs: [] }), run(201)];
    // Enough of them for more than one batch.
    for (let i = 0; i < 120; i++) wrong.push(run(300 + i));
    const right = [
      run(110, { reason: 'pr-gate', greenKey: GREEN }),
      run(111, { greenKey: GREEN }),
      run(112, { pr: 2, hit: 1 }),
      run(113, { pr: 3, hit: 0 }),
      run(114, { noSteps: true }),
      run(115, { event: 'workflow_dispatch', pr: null }),
      run(116, { repo: GAME_REPO }),
    ];
    // The same key is no evidence on another pull request, after a failure, or from a later run.
    wrong.push(run(120, { pr: 4, greenKey: GREEN }), run(121, { pr: 5, greenKey: GREEN, conclusion: 'failure' }), run(122, { pr: 5, greenKey: GREEN }));
    history.addCiRuns([...wrong, ...right]);
    const reasons = () => new Map(history.all('SELECT run_id, reason FROM ci_runs').map((r) => [Number(r.run_id), r.reason]));
    const before = reasons();
    const logs: string[] = [];
    const look = () =>
      new CiMetricsCollector({
        cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
        history,
        gh: fakeGitHub(() => []),
        now: () => nowMs,
        backfillDays: 1,
        log: (l) => logs.push(l),
      }).look();
    await look();
    const after = reasons();
    for (const r of wrong) assert.equal(after.get(r.runId), 'pr-gate', `run ${r.runId}`);
    for (const r of right) assert.equal(after.get(r.runId), before.get(r.runId), `run ${r.runId}`);
    const kept = () => history.all('SELECT run_id, old_reason, new_reason FROM ci_reason_changes ORDER BY run_id');
    assert.deepEqual(kept().map((r) => Number(r.run_id)), wrong.map((r) => r.runId).sort((a, b) => a - b));
    assert.ok(kept().every((r) => r.old_reason === 'recheck' && r.new_reason === 'pr-gate'));
    assert.ok(logs.some((l) => l.includes('relabelled 127 recheck runs') && l.includes('2026-12-04 6, 2026-12-05 121')), logs.join('\n'));
    assert.ok(logs.some((l) => l.includes('1 recheck runs') && l.includes('114#1')), logs.join('\n'));

    // A second pass changes nothing, by the mark and by the rows themselves.
    const n = logs.length;
    await look();
    assert.equal(logs.length, n);
    const again = history.relabelRechecks(FFU_REPO, { runId: 0, attempt: 0 }, 1000);
    assert.deepEqual(again, { changed: {}, undecided: [{ runId: 114, attempt: 1, why: 'it ran, but none of its steps are stored' }], next: null });
    assert.deepEqual(reasons(), after);
    assert.equal(kept().length, wrong.length);
  } finally {
    cleanup();
  }
});

test('w11690: the look counts each limited repository, every page of it, and a failed read keeps the last count with its time', async () => {
  const { dir, history, cleanup } = tmpHistory();
  try {
    let now = Date.parse('2026-12-27T12:00:00Z');
    let down = false;
    const asked: string[] = [];
    const logged: string[] = [];
    const gh: CiMetricsGh = {
      runs: async () => [],
      jobs: async () => [],
      prs: async () => [],
      openPrs: async (repo, page) => {
        asked.push(`${repo} ${page}`);
        if (down) throw new Error('GitHub said 502');
        return page === 1 ? Array.from({ length: 100 }, (_, i) => ({ number: 3200 - i, names: i < 2 ? ['w12'] : [] })) : [{ number: 3000, names: ['w11', 'w12'] }, { number: 2990, names: [] }];
      },
    };
    const make = () => new CiMetricsCollector({ cfg: { dataDir: dir, testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } }, history, gh, now: () => now, log: (s) => void logged.push(s) });
    const collector = make();
    assert.equal(collector.openPrs(FFU_REPO), undefined);
    await collector.look();
    const counted = { at: '2026-12-27T12:00:00.000Z', open: 102, newest: 3200, names: ['w11', 'w12'] };
    assert.deepEqual(collector.openPrs(FFU_REPO), counted);
    assert.deepEqual(asked, [`${FFU_REPO} 1`, `${FFU_REPO} 2`], 'one page after the other, and no repository without a limit');
    down = true;
    now += 5 * 60_000;
    await collector.look();
    assert.deepEqual(collector.openPrs(FFU_REPO), counted);
    assert.ok(logged.some((l) => /open pull request limit: could not count Final-Factory\/ffu's: GitHub said 502/.test(l)));
    assert.deepEqual(make().openPrs(FFU_REPO), counted, 'a restarted portal reads it back');
  } finally {
    cleanup();
  }
});

test('w11769: the open pull request count, readings and adjusting state are written once the writer thread is done, never against its lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ci-metrics-'));
  const history = new TestHistory({ dataDir: dir, busyMs: 0 });
  const other = new DatabaseSync(history.file);
  let locked = false;
  const lock = () => {
    other.exec('BEGIN IMMEDIATE');
    locked = true;
  };
  history.idle = async () => {
    if (!locked) return;
    await new Promise((r) => setImmediate(r));
    if (locked) other.exec('COMMIT');
    locked = false;
  };
  try {
    const now = Date.parse('2026-12-28T07:03:00Z');
    const logged: string[] = [];
    const gh: CiMetricsGh = {
      runs: async () => [],
      jobs: async () => [],
      prs: async () => [],
      openPrs: async () => {
        lock();
        return [{ number: 3000, names: [] }];
      },
    };
    const store = { work: { get: () => undefined } } as unknown as ConstructorParameters<typeof CiMetricsCollector>[0]['store'];
    const collector = new CiMetricsCollector({ cfg: { dataDir: dir, testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } }, history, store, gh, now: () => now, log: (s) => void logged.push(s) });
    const setMeta = history.setMeta.bind(history);
    history.setMeta = (k, v) => {
      setMeta(k, v);
      if (k.startsWith('open_prs:')) lock();
    };
    await collector.look();
    assert.equal(collector.openPrs(FFU_REPO) !== 'off' && (collector.openPrs(FFU_REPO) as { open: number }).open, 1);
    assert.equal(collector.openPrReadings(FFU_REPO)?.at, new Date(now).toISOString());
    if (!locked) lock();
    const state = { value: 25, at: new Date(now).toISOString(), why: 'starts', under: '25/log/25-60', moves: [] };
    await collector.saveOpenPrAdjustState(FFU_REPO, state);
    assert.deepEqual(collector.openPrAdjustState(FFU_REPO), state);
    assert.deepEqual(logged.filter((l) => /locked/.test(l)), []);
  } finally {
    if (locked) other.exec('ROLLBACK');
    other.close();
    history.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});
