// The three FFU breaks of 2026-12-22 that ci_breaks got wrong (w10304), as their batches recorded them, and the evidence read
// from pull request texts and job logs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MainBreakSummary } from '../shared/ciMetrics.ts';
import { blamesOf, compileErrorIn, joinReruns, rerunVerdictsIn, tipVerdictsIn } from './breakEvidence.ts';
import { buildScoreboard, deriveWindowSnapshot, formatScoreboardText } from './ciMetrics.ts';
import { CiMetricsCollector } from './ciMetricsCollect.ts';
import { deriveMainBreaks } from './mainBreaks.ts';
import { FFU_REPO, GAME_REPO, queryTestHistory, TestHistory } from './testHistory.ts';

const SINCE = '2026-12-21T06:00:00.000Z';
const UNTIL = '2026-12-23T06:00:00.000Z';
const shaOf = (n: number) => String(n).padStart(40, '0');
type Leg = [tests: number, failed: string[]];

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-breaks-'));
  const h = new TestHistory({ dataDir: dir, now: () => Date.parse(UNTIL) });
  let legNo = 0;
  return {
    h,
    /** A concluded run on main: `pr` is the merge it ran on, `at` its creation. */
    batch(runId: number, at: string, pr: number, conclusion: string, o: { legs?: Leg[]; workflow?: string; compile?: string; runnerS?: number } = {}) {
      const done = new Date(Date.parse(at) + 3_600_000).toISOString();
      h.addCiRuns([
        {
          repo: FFU_REPO, runId, attempt: 1, workflow: o.workflow ?? 'ci.yml', name: null, event: 'push', reason: 'main-batch', branch: 'main', sha: shaOf(pr),
          pr: null, request: null, status: 'completed', conclusion, createdAt: at, startedAt: at, completedAt: done, queueS: 0, runS: 3600,
          runnerS: o.runnerS ?? 3600, greenKey: null, url: null, jobs: [],
        },
      ]);
      for (const [tests, failed] of o.legs ?? []) {
        h.addRun(
          { source: 'master-batch', key: `leg${++legNo}`, repo: FFU_REPO, ciRun: runId, attempt: 1, sha: shaOf(pr), finished: done },
          [
            ...failed.map((name) => ({ name, outcome: 'fail' as const, ms: 1 })),
            ...Array.from({ length: tests - failed.length }, (_, i) => ({ name: `ffu/ok::t${i}`, outcome: 'pass' as const, ms: 1 })),
          ],
        );
      }
      if (o.compile !== undefined) h.noteCompileError(FFU_REPO, runId, 1, o.compile);
    },
    merged(pr: number, mergedAt: string, title = `PR ${pr}`, body = '') {
      h.addCiPrs([
        {
          repo: FFU_REPO, pr, title, branch: `b${pr}`, base: 'main', headSha: null, mergeSha: shaOf(pr), request: null, author: 'x', state: 'merged',
          createdAt: mergedAt, mergedAt, closedAt: mergedAt, updatedAt: mergedAt, blames: JSON.stringify(blamesOf(title, body, null)),
        },
      ]);
    },
    breaks: async (since = SINCE) => (await deriveMainBreaks(h, FFU_REPO, since, UNTIL, async (sql, ...args) => h.all(sql, ...args))).breaks,
    async close() {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}
type Fixture = ReturnType<typeof fixture>;

async function withFixture(run: (f: Fixture) => Promise<void>) {
  const f = fixture();
  try {
    await run(f);
  } finally {
    await f.close();
  }
}

const row = (b: MainBreakSummary) => ({ pr: b.pr, cause: b.cause, redRuns: b.redRuns });
const WINDOWS = ['ffu-client/ui_drive::j_toggles', 'ffu-client/ui_drive::rename_on_the_route_panel'];
const PANELS = 'ffu-ui/gate::every_panel_passes_the_ui_gate';
const DRAWS = 'ffu-client/start::a_new_game_draws_the_stations_around_the_one_it_follows';

/** #3013 broke the Windows window tests until #3050; #3011 and #3035 broke one test each while it lasted. */
function lastingBreak(f: Fixture) {
  f.merged(3013, '2026-12-22T17:30:00Z');
  f.merged(3011, '2026-12-22T19:02:00Z');
  f.merged(3051, '2026-12-22T21:05:00Z');
  f.merged(3035, '2026-12-22T22:03:00Z');
  f.merged(3057, '2026-12-22T22:23:00Z', 'fix the ui gate', '## Root Cause\n`w10170` (PR #3011, merged 19:02) widened a card.');
  f.merged(3043, '2026-12-22T23:10:00Z');
  f.merged(3050, '2026-12-23T00:16:00Z', 'ffu.exe starts again on Windows', 'It exited silently.');
  f.merged(3056, '2026-12-23T01:00:00Z');
  f.merged(3080, '2026-12-23T01:23:00Z', 'followers draw enemy camps', 'Since #3035 (enemy camps as in FF1) a follower drew no stations.');
  const small: Leg = [200, []];
  const big: Leg = [8700, []];
  f.batch(1, '2026-12-22T14:00:00Z', 3000, 'success', { legs: [small, small, big, big] });
  f.batch(2, '2026-12-22T17:54:00Z', 3013, 'failure', { legs: [[200, WINDOWS], small, big, big] });
  f.batch(3, '2026-12-22T21:10:00Z', 3051, 'failure', { legs: [[200, WINDOWS], small, [8700, [PANELS]], big] });
  f.batch(4, '2026-12-22T22:13:00Z', 3035, 'failure', { legs: [[200, WINDOWS], small, [8700, [PANELS]], [8700, [DRAWS]]] });
  f.batch(5, '2026-12-22T23:18:00Z', 3043, 'failure', { legs: [[200, WINDOWS], small, big, [8700, [DRAWS]]] });
  f.batch(6, '2026-12-23T01:05:00Z', 3056, 'failure', { legs: [small, small, big, [8700, [DRAWS]]] });
  f.batch(7, '2026-12-23T01:42:00Z', 3080, 'success', { legs: [small, small, big, big] });
  // The hash check runs on every merge and stays green meanwhile: it says nothing about the full batch's tests.
  for (const [i, at] of ['18:20', '21:40', '22:50', '23:50'].entries()) f.batch(20 + i, `2026-12-22T${at}:00Z`, 3051, 'success', { workflow: 'mainhash.yml', runnerS: 60 });
}

test('case 1: a break that lasts over four red batches is one break, owned by the first (#3013)', () =>
  withFixture(async (f) => {
    lastingBreak(f);
    const breaks = await f.breaks();
    // No verdict and no fix names #3013, the merge at the head of the first red batch (w10822).
    assert.deepEqual(row(breaks[0]!), { pr: null, cause: 'gate-missed', redRuns: 4 });
    assert.equal(breaks[0]!.startedAt, '2026-12-22T17:30:00Z');
    assert.equal(breaks[0]!.fixedAt, '2026-12-23T02:05:00.000Z'); // batch 6 ran the window tests and they passed
    assert.deepEqual(breaks.map((b) => b.pr), [null, 3011, 3035]); // no row for #3051, #3043 or #3056
  }));

test('case 2: the pull request a merged fix names owns the break, not the batch it was seen in (#3035, not #3056)', () =>
  withFixture(async (f) => {
    lastingBreak(f);
    // Even when the culprit job named another one.
    f.h.noteMainVerdict(FFU_REPO, { tip: shaOf(3035), verdict: 'named', pr: 3051 });
    const b = (await f.breaks()).find((x) => x.test === DRAWS)!;
    assert.equal(b.pr, 3035);
    assert.equal(b.redRuns, 3);
    assert.equal(b.fixedAt, '2026-12-23T02:42:00.000Z');
  }));

test('the red batches\' cost and the red hours are not counted once per break', () =>
  withFixture(async (f) => {
    lastingBreak(f);
    const read = async (sql: string, ...args: (string | number | null)[]) => f.h.all(sql, ...args);
    const { breaks, redIntervals, redMainRunnerHours } = await deriveMainBreaks(f.h, FFU_REPO, SINCE, UNTIL, read);
    assert.equal(redMainRunnerHours, 5);
    assert.ok(Math.abs(breaks.reduce((s, b) => s + b.runnerHours, 0) - 5) < 0.03);
    assert.equal(redIntervals.length, 1);
    const { snapshot } = await deriveWindowSnapshot(f.h, { repo: FFU_REPO, sinceIso: SINCE, untilIso: UNTIL, read });
    assert.equal(snapshot.mainHealth.breaks, 3);
    assert.equal(snapshot.mainHealth.mainRedHours, 9.2); // 17:30 to 02:42
  }));

test('case 3: main that does not compile is one merge clash, not a test the gate did not run (#2970)', () =>
  withFixture(async (f) => {
    const E0063 = 'error[E0063]: missing fields `costs_caption`, `note` in initializer of `Tip`';
    f.merged(2990, '2026-12-22T12:34:00Z');
    f.merged(2970, '2026-12-22T12:37:00Z');
    f.merged(3004, '2026-12-22T13:58:00Z', 'main compiles again', 'Fixes the break from merging PR #2970.');
    f.h.noteMainVerdict(FFU_REPO, { tip: shaOf(2970), verdict: 'not reproduced' });
    const wf = { workflow: 'mainhash.yml' };
    f.batch(1, '2026-12-22T12:00:00Z', 2969, 'success', wf);
    f.batch(2, '2026-12-22T12:37:20Z', 2970, 'failure', { ...wf, compile: E0063 });
    f.batch(3, '2026-12-22T12:40:00Z', 2971, 'failure', { ...wf, compile: E0063 });
    f.batch(4, '2026-12-22T14:14:00Z', 3004, 'success', wf);
    const breaks = await f.breaks();
    assert.deepEqual(breaks.map(row), [{ pr: 2970, cause: 'merge-clash', redRuns: 2 }]);
    assert.equal(breaks[0]!.test, E0063);
  }));

test('a red batch cut short before the test ran does not end its break; one that ran it does', () =>
  withFixture(async (f) => {
    f.merged(10, '2026-12-22T01:00:00Z');
    f.batch(1, '2026-12-22T02:00:00Z', 10, 'failure', { legs: [[8700, [DRAWS]], [200, []]] });
    f.batch(2, '2026-12-22T04:00:00Z', 11, 'failure', { legs: [[3000, []], [200, [WINDOWS[0]!]]] });
    f.batch(3, '2026-12-22T06:00:00Z', 12, 'failure', { legs: [[8700, []], [200, [WINDOWS[0]!]]] });
    const b = (await f.breaks()).find((x) => x.test === DRAWS)!;
    assert.equal(b.fixedAt, '2026-12-22T07:00:00.000Z');
  }));

test('a break begun before the window is shown as carried in and counted in the window it began in', () =>
  withFixture(async (f) => {
    lastingBreak(f);
    const since = '2026-12-22T20:00:00.000Z';
    const breaks = await f.breaks(since);
    assert.deepEqual(breaks.map((b) => [b.pr, b.carriedIn, b.redRuns]), [[null, true, 3], [3011, false, 2], [3035, false, 3]]);
    const { snapshot } = await deriveWindowSnapshot(f.h, { repo: FFU_REPO, sinceIso: since, untilIso: UNTIL, read: async (sql, ...args) => f.h.all(sql, ...args) });
    assert.equal(snapshot.mainHealth.breaks, 2);
  }));

test('blamesOf reads the cause a fix states, not a pull request it mentions in passing', () => {
  assert.deepEqual(blamesOf('Fix', '### Cause\nPR #2992 made the card clickable.\n### Fix\nas in #1', null).prs, [2992]);
  assert.deepEqual(blamesOf('Fix', '### Root cause\nTwo pull requests clash:\n- PR #2943 gated it\n- PR #2953 made it clickable', null).prs, [2943, 2953]);
  assert.deepEqual(blamesOf('Revert "w1: x"', 'Reverts Final-Factory/ffu#77', 'revert-77-w1-x').prs, [77]);
  assert.deepEqual(blamesOf('A feature', `Adds a thing, see #12.\n${'x '.repeat(400)}\nMerged main again after #3035.`, null).prs, []);
  const fix = blamesOf('fix the test', 'Not compiled since #2998: `a_streamed_log_reads_as_the_whole_one` (E0308).', null);
  assert.deepEqual(fix, { prs: [2998], tests: ['a_streamed_log_reads_as_the_whole_one'], compile: true });
});

test('compileErrorIn finds a compile error in a coloured job log, and no other failure', () => {
  const t = '2026-12-22T12:38:39.2370432Z ';
  const E = '\u001b';
  const log = [
    `${t}   Compiling ffu-ui v0.1.0`,
    `${t}${E}[1m${E}[91merror[E0063]${E}[0m${E}[1m: missing fields \`note\` in initializer of \`Tip\`${E}[0m`,
    `${t}${E}[1m${E}[91merror${E}[0m: could not compile \`ffu-ui\` (lib) due to 1 previous error`,
  ].join('\n');
  assert.equal(compileErrorIn(log), 'error[E0063]: missing fields `note` in initializer of `Tip`');
  assert.equal(compileErrorIn(`${t}error: test failed, to rerun pass \`-p ffu-client\``), null);
  assert.equal(compileErrorIn(`${t}error: could not compile \`ffu-ui\` (lib)\n${t}Caused by: signal: 9, SIGKILL: kill`), null);
  assert.equal(compileErrorIn(`${t}error: linking with \`cc\` failed: exit status: 1\n${t}error: could not compile \`ffu\` (bin) due to 1 previous error`), null);
  assert.equal(compileErrorIn(`${t}Assets/A.cs(3,4): error CS0246: The type 'B' could not be found\n${t}Error: Scripts have compiler errors.`), "error CS0246: The type 'B' could not be found");
});

/** What cargo printed on ffu main run 51794822593 when Windows ran out of memory under rustc (w11455). */
const OOM_LOG = [
  'memory allocation of 2097152 bytes failed',
  'memory allocation of 34603024 bytes failed',
  'error: could not compile `ffu-sim` (lib test)',
  'memory allocation of 2097152 bytes failed',
  'error: could not compile `ffu-render` (lib)',
  'error: only metadata stub found for `rlib` dependency `core`',
  'error: could not compile `ffu-sim` (lib) due to 1 previous error',
];
const REAL_ERROR = 'error[E0063]: missing field `minimap` in initializer of `View`';
const REAL_ERROR_END = 'error: could not compile `ffu-ui` (lib) due to 1 previous error';

test('w11455: compileErrorIn does not count a compiler killed by lack of memory, nor the crates that then miss its output', () => {
  assert.equal(compileErrorIn(OOM_LOG.join('\n')), null);
});

test('w11455: compileErrorIn still finds a real compile error in a log where another compiler was killed', () => {
  assert.equal(compileErrorIn([...OOM_LOG, REAL_ERROR, REAL_ERROR_END].join('\n')), REAL_ERROR);
  assert.equal(compileErrorIn([REAL_ERROR, REAL_ERROR_END, ...OOM_LOG].join('\n')), REAL_ERROR);
  // Cargo builds crates side by side: the real error can come between the stub error and its crate's last line.
  assert.equal(compileErrorIn([...OOM_LOG.slice(0, -1), REAL_ERROR, OOM_LOG.at(-1), REAL_ERROR_END].join('\n')), REAL_ERROR);
});

test('w11455: a killed compiler stored as a compile error is forgotten when the database opens, so its run is read again', () =>
  withFixture(async (f) => {
    const stored = ['error: could not compile `ffu-sim` (lib test)', REAL_ERROR, ''];
    stored.forEach((compile, i) => f.batch(i + 1, SINCE, i + 1, 'failure', { compile }));
    const again = new TestHistory({ dataDir: path.dirname(f.h.file) });
    try {
      assert.deepEqual(again.all('SELECT compile_error AS e FROM ci_runs ORDER BY run_id').map((r) => r.e), [null, REAL_ERROR, '']);
      assert.ok(again.unreadRedMainRuns(FFU_REPO, SINCE, 10).some((r) => r.runId === 1));
    } finally {
      again.close();
    }
  }));

test('the collector reads each red main run\'s logs once, tries a failed read again, and reads old pull requests once more for their blames', () =>
  withFixture(async (f) => {
    const log = 'error[E0308]: mismatched types\nerror: could not compile `ffu-sim` (lib test) due to 2 previous errors';
    const now = Date.parse(UNTIL);
    const job = (id: number, conclusion: string) => ({
      id, name: `job ${id}`, status: 'completed', conclusion, runnerName: null, createdAt: SINCE, startedAt: SINCE, completedAt: SINCE, steps: [],
    });
    const run = (id: number, conclusion: string) => ({
      id, runAttempt: 1, workflow: 'mainhash.yml', name: null, event: 'push', branch: 'main', sha: shaOf(id), pr: null, status: 'completed', conclusion,
      createdAt: '2026-12-22T12:00:00Z', startedAt: null, updatedAt: null, commitMessage: null, url: null,
    });
    const jobs: Record<number, ReturnType<typeof job>[]> = { 1: [job(10, 'success'), job(11, 'failure')], 2: [job(20, 'failure')], 3: [job(30, 'success')] };
    const asked: number[] = [];
    f.h.setMeta(`ci_metrics_pr_backfill_done:${FFU_REPO}`, SINCE);
    const pages: number[] = [];
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history: f.h,
      now: () => now,
      backfillDays: 2,
      gh: {
        runs: async (repo, { page, created }) => (repo === FFU_REPO && page === 1 && !created ? [run(1, 'failure'), run(2, 'failure'), run(3, 'success')] : []),
        jobs: async (_repo, id) => jobs[id]!,
        prs: async (repo, page) => {
          if (repo === FFU_REPO) pages.push(page);
          return [];
        },
        jobLog: async (_repo, id) => {
          asked.push(id);
          if (id === 20 && asked.filter((n) => n === 20).length === 1) throw new Error('HTTP 502');
          return id === 11 ? log : undefined;
        },
      },
    });
    const kept = () => f.h.all('SELECT compile_error AS e FROM ci_runs ORDER BY run_id').map((r) => r.e);
    await collector.look();
    assert.deepEqual(kept(), ['error[E0308]: mismatched types', null, null]);
    await collector.look();
    assert.deepEqual(kept(), ['error[E0308]: mismatched types', '', null]);
    await collector.look();
    assert.deepEqual(asked.sort(), [11, 20, 20]);
    assert.deepEqual(pages, [1, 2, 1, 1]);
  }));

test('w10546: OOM-killed red main runs (#3087 exit 137, #3098 warp_tests SIGKILL) classify as infrastructure, not gate-missed or flaky', () =>
  withFixture(async (f) => {
    const oom3087 = [
      '2026-12-23T03:45:22.271Z run_tests_parallel: waits for memory: -786 MB free, 5392 MB needed (9.2 of 26.5 GB available, swap 0.2 of 8.0 GB free)',
      '2026-12-23T03:46:24.708Z ##[error]Process completed with exit code 137.',
    ].join('\n');
    const oom3098Leg1 = [
      '2026-12-23T06:46:05.769Z warp_tests: FAILED: ffu-render ffu_render 2/2 (exit -9, SIGKILL: the kernel\'s OOM killer, likely; peak 3121 MB)',
      '2026-12-23T06:46:05.925Z build gate: done after 530 s, exit 1; 6.1 of 26.5 GB available, swap 0.1 of 8.0 GB free',
      '2026-12-23T06:46:06.059Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    const oom3098Leg2 = [
      '2026-12-23T08:30:27.982Z warp_tests: FAILED: ffu-render ffu_render 2/2 (exit -9, SIGKILL: the kernel\'s OOM killer, likely; peak 3579 MB)',
      '2026-12-23T08:30:28.277Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    const downstreamMissingArtifact = '2026-12-23T06:56:57.526Z ##[error]artifact download incomplete: linux windows\n2026-12-23T06:56:57.570Z ##[error]Process completed with exit code 1.';

    f.merged(3087, '2026-12-23T03:26:00Z');
    f.merged(3098, '2026-12-23T05:34:00Z');
    // #3087 had no main_verdicts row and a failed step "Run rm -rf crosscheck-out" (category: test).
    // #3098 leg 1 had verdict "not reproduced" before w10285 deployed.
    f.h.noteMainVerdict(FFU_REPO, { tip: shaOf(3098), verdict: 'not reproduced' });

    const mkRun = (id: number, pr: number, at: string, conclusion: string) => ({
      id, runAttempt: 1, workflow: 'ci.yml', name: 'ci', event: 'workflow_dispatch', branch: 'main', sha: shaOf(pr),
      pr: null, status: 'completed', conclusion, createdAt: at, startedAt: at, updatedAt: at, commitMessage: null, url: null,
    });
    const mkJob = (id: number, name: string, conclusion: string, stepName: string) => ({
      id, name, status: 'completed', conclusion, runnerName: 'ffu-biscuit', createdAt: '2026-12-23T03:27:00Z',
      startedAt: '2026-12-23T03:27:00Z', completedAt: '2026-12-23T03:46:00Z',
      steps: [{ number: 1, name: stepName, conclusion, startedAt: '2026-12-23T03:27:00Z', completedAt: '2026-12-23T03:46:00Z' }],
    });
    const jobsByRun: Record<number, ReturnType<typeof mkJob>[]> = {
      100: [mkJob(1001, 'check-oracle', 'failure', 'Run rm -rf crosscheck-out')],
      101: [mkJob(1011, 'check-oracle', 'success', 'Run rm -rf crosscheck-out')],
      102: [
        mkJob(1021, 'check (Linux)', 'failure', 'renderer golden images on lavapipe'),
        mkJob(1022, 'crosscompare', 'failure', 'download'),
      ],
      103: [mkJob(1031, 'check (Linux)', 'failure', 'renderer golden images on lavapipe')],
    };
    const logsByJob: Record<number, string> = {
      1001: oom3087,
      1021: oom3098Leg1,
      1022: downstreamMissingArtifact,
      1031: oom3098Leg2,
    };
    f.h.setMeta(`ci_metrics_pr_backfill_done:${FFU_REPO}`, SINCE);
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history: f.h,
      now: () => Date.parse('2026-12-23T09:00:00.000Z'),
      backfillDays: 2,
      gh: {
        runs: async (repo, { page, created }) =>
          repo === FFU_REPO && page === 1 && !created
            ? [
                mkRun(100, 3087, '2026-12-23T03:27:00Z', 'failure'),
                mkRun(101, 3090, '2026-12-23T04:40:00Z', 'success'),
                mkRun(102, 3098, '2026-12-23T05:43:00Z', 'failure'),
                mkRun(103, 3099, '2026-12-23T07:03:00Z', 'failure'),
              ]
            : [],
        jobs: async (_repo, id) => jobsByRun[id]!,
        prs: async () => [],
        jobLog: async (_repo, id) => logsByJob[id],
      },
    });
    await collector.look();

    const breaks = (await deriveMainBreaks(f.h, FFU_REPO, SINCE, '2026-12-23T09:00:00.000Z', async (sql, ...args) => f.h.all(sql, ...args))).breaks;
    assert.deepEqual(
      breaks.map((b) => ({ pr: b.pr, cause: b.cause })),
      [
        { pr: null, cause: 'infrastructure' },
        { pr: null, cause: 'infrastructure' },
      ],
    );
  }));

test('w10546: an fp-labelled flake does not hijack failedTests[0] ahead of non-fp failures in the same red batch', () =>
  withFixture(async (f) => {
    const FLAKE = 'ffu-client/ui_drive::flying_up_to_the_first_guardian_field_plays_the_guardian_cinematic';
    const HANG = 'ffu-headless/crosscheck_golden::(binary)';
    f.merged(3100, '2026-12-23T05:00:00Z');
    // PR #3100 had a green gate that ran FLAKE (but not HANG).
    f.h.addCiRuns([
      {
        repo: FFU_REPO, runId: 50, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'pull_request', reason: 'pr-gate', branch: 'b3100',
        sha: shaOf(3100), pr: 3100, request: null, status: 'completed', conclusion: 'success',
        createdAt: '2026-12-23T04:00:00Z', startedAt: '2026-12-23T04:00:00Z', completedAt: '2026-12-23T04:30:00Z',
        queueS: 0, runS: 1800, runnerS: 1800, greenKey: null, url: null, jobs: [],
      },
    ]);
    f.h.addRun(
      { source: 'pr-gate', key: 'gate3100', repo: FFU_REPO, ciRun: 50, attempt: 1, sha: shaOf(3100), pr: 3100, finished: '2026-12-23T04:30:00Z' },
      [{ name: FLAKE, outcome: 'pass', ms: 100 }],
    );
    f.batch(51, '2026-12-23T05:10:00Z', 3100, 'failure', { legs: [[200, [FLAKE]], [8700, [HANG]]] });
    const flakeRow = f.h.all('SELECT f.id FROM failures f JOIN tests t ON t.id = f.test_id WHERE t.name = ?', FLAKE)[0]!;
    f.h.label(Number(flakeRow.id), 'fp', 'passed alone on rerun', 'worker:test');

    const breaks = await f.breaks();
    assert.equal(breaks.length, 1);
    assert.equal(breaks[0]!.test, HANG);
    assert.equal(breaks[0]!.cause, 'gate-missed');
  }));

// ------------------------------------------------ breaks by their true cause (w10822)

const JOIN = 'ffu-server/world_identity::a_join_token_survives_moves';
const full = (failed: string[] = []): Leg => [8700, failed];

test('w10822: rerunVerdictsIn reads the rerun-alone lines and the FFU-FLAKY items of one log, each verdict once', () => {
  const t = '2026-12-23T19:59:01.1Z ';
  const log = [
    `${t}run_tests_parallel: rerun alone: a::one: passed (flaky)`,
    `${t}FFU-FLAKY {"test":"a::one","verdict":"flaky","blocks":false}`,
    `${t}run_tests_parallel: rerun alone: a::two: FAILED (broken)`,
    `${t}FFU-FLAKY {"test":"a::three","verdict":"quarantined","blocks":false}`,
    `${t}FFU-FLAKY {"test":"a::cut","verd`,
    `${t}run_tests_parallel: rerun alone: a::four: could not run`,
  ].join('\n');
  const v = rerunVerdictsIn(log);
  assert.deepEqual(v, { passed: { 'a::one': 1, 'a::three': 1 }, nonBlocking: { 'a::one': 1, 'a::three': 1 }, failed: ['a::two'] });
  assert.deepEqual(joinReruns([v, v]).passed, { 'a::one': 2, 'a::three': 2 });
  assert.deepEqual(rerunVerdictsIn('nothing here'), { passed: {}, nonBlocking: {}, failed: [] });
});

test('w11144: tipVerdictsIn reads whether a failed test passes at the base, and not the line that only announces the look', () => {
  const t = '2026-12-24T16:50:51.6Z ';
  const log = [
    `${t}inherited: 2 failing tests; each runs at main's tip 5bb70a6bd0 (the merge's first parent)`,
    `${t}##[warning]a/b::one fails at main's tip 5bb70a6bd0 too: main is red on it, not this pull request.`,
    `${t}##[error]a/b::two passes at main's tip 5bb70a6bd0: this pull request breaks it.`,
  ].join('\n');
  assert.deepEqual(tipVerdictsIn(log), [
    { test: 'a/b::one', passes: false, base: '5bb70a6bd0' },
    { test: 'a/b::two', passes: true, base: '5bb70a6bd0' },
  ]);
  assert.deepEqual(tipVerdictsIn('nothing here'), []);
});

/** #1 is green, #2 merges, its batch is red for `failed` with `reruns`, and the batch after it is as `then` says. */
async function redOnce(f: Fixture, o: { failed: string[]; passed?: Record<string, number>; alone?: string[]; kill?: string }) {
  f.merged(1, '2026-12-22T12:00:00Z');
  f.batch(1, '2026-12-22T12:10:00Z', 1, 'success', { legs: [full()] });
  f.merged(2, '2026-12-22T14:00:00Z');
  f.batch(2, '2026-12-22T14:10:00Z', 2, 'failure', { legs: [full(o.failed)] });
  f.h.noteReruns(FFU_REPO, 2, 1, JSON.stringify({ passed: o.passed ?? {}, failed: o.alone ?? [] }));
  if (o.kill) f.h.noteMachineKill(FFU_REPO, 2, 1, o.kill);
}
const green = (f: Fixture) => f.batch(9, '2026-12-22T20:00:00Z', 2, 'success', { legs: [full()] });
/** Main's breaks; a flake that blocked nothing is none, and `flakes` lists those (w11782). */
const causes = async (f: Fixture) => (await f.breaks()).filter((b) => !b.nonBlocking).map((b) => ({ test: b.test, cause: b.cause, pr: b.pr }));
const flakes = async (f: Fixture) => (await f.breaks()).filter((b) => b.nonBlocking).map((b) => ({ test: b.test, cause: b.cause, redRuns: b.redRuns, redHours: b.redHours, runnerHours: b.runnerHours }));

test('w10822: a test that passed alone neither speaks for the break beside it nor makes it flaky', () =>
  withFixture(async (f) => {
    await redOnce(f, { failed: [JOIN, PANELS], passed: { [JOIN]: 1 }, alone: [PANELS] });
    green(f);
    f.merged(5, '2026-12-22T19:00:00Z', 'fix the ui gate', '## Cause\nPR #2 widened a card: `every_panel_passes_the_ui_gate`.');
    f.h.noteMainVerdict(FFU_REPO, { tip: shaOf(2), verdict: 'no culprit' });
    assert.deepEqual(await causes(f), [{ test: PANELS, cause: 'gate-missed', pr: 2 }]);
  }));

test('w10822: when everything passed alone, what else failed is the cause: signal 9 is infrastructure', () =>
  withFixture(async (f) => {
    await redOnce(f, { failed: [JOIN], passed: { [JOIN]: 1 }, kill: 'oom: sccache: Compile terminated by signal 9' });
    green(f);
    assert.deepEqual((await causes(f)).map((r) => [r.cause, r.pr]), [['infrastructure', null]]);
  }));

test('w10822: a test that failed alone stays a break beside a machine kill, and its head merge is not established as the culprit', () =>
  withFixture(async (f) => {
    await redOnce(f, { failed: [JOIN], alone: [JOIN], kill: 'oom: signal 9' });
    green(f);
    assert.deepEqual(await causes(f), [{ test: JOIN, cause: 'gate-missed', pr: null }]);
    const shown = () => queryTestHistory(f.h, { query: 'ci_breaks', repo: 'ffu', days: 7 }, Date.parse(UNTIL));
    assert.match(await shown(), /not established/);
    f.h.noteMainVerdict(FFU_REPO, { tip: shaOf(2), verdict: 'named', pr: 2 });
    assert.equal((await causes(f))[0]!.pr, 2);
    assert.match(await shown(), /#2 /);
  }));

test('w10822: one pass alone does not excuse a test that failed on two legs', () =>
  withFixture(async (f) => {
    f.batch(1, '2026-12-22T12:10:00Z', 1, 'success', { legs: [full(), full()] });
    f.batch(2, '2026-12-22T14:10:00Z', 2, 'failure', { legs: [full([JOIN]), full([JOIN])] });
    f.h.noteReruns(FFU_REPO, 2, 1, JSON.stringify({ passed: { [JOIN]: 1 }, failed: [] }));
    assert.equal((await causes(f))[0]!.cause, 'gate-missed');
  }));

/** The test is red in two batches after #2 and passed alone in both. */
async function redTwice(f: Fixture) {
  await redOnce(f, { failed: [JOIN], passed: { [JOIN]: 1 } });
  f.batch(3, '2026-12-22T16:00:00Z', 2, 'failure', { legs: [full([JOIN])] });
  f.h.noteReruns(FFU_REPO, 3, 1, JSON.stringify({ passed: { [JOIN]: 1 }, failed: [] }));
  green(f);
}

test('w11782: a race red in two batches that passed alone and blocked nothing in both is one flake, and what else failed is the break', () =>
  withFixture(async (f) => {
    await redTwice(f);
    assert.deepEqual(await flakes(f), [{ test: JOIN, cause: 'flaky', redRuns: 2, redHours: 0, runnerHours: 0 }]);
    // Nothing else is recorded as failed, so the batches are red for the machine, not the merge.
    assert.deepEqual((await causes(f)).map((b) => b.cause), ['infrastructure']);
  }));

test('w10822: a test that failed alone in one batch is flaky once another main batch failed it and went green', () =>
  withFixture(async (f) => {
    await redOnce(f, { failed: [JOIN], alone: [JOIN] });
    green(f);
    assert.equal((await causes(f))[0]!.cause, 'gate-missed');
    f.batch(10, '2026-12-22T22:00:00Z', 2, 'success', { legs: [full([JOIN])] });
    assert.deepEqual(await causes(f), [{ test: JOIN, cause: 'flaky', pr: null }]);
  }));

test('w10822: the scoreboard shows all red causes and those a merge caused side by side', () =>
  withFixture(async (f) => {
    await redOnce(f, { failed: [JOIN], alone: [JOIN] });
    f.batch(3, '2026-12-22T16:00:00Z', 2, 'success', { legs: [full([JOIN])] });
    f.batch(4, '2026-12-22T18:00:00Z', 2, 'failure', { legs: [full([PANELS])] });
    f.batch(5, '2026-12-22T20:00:00Z', 2, 'success', { legs: [full()] });
    const { snapshot } = await deriveWindowSnapshot(f.h, { repo: FFU_REPO, sinceIso: SINCE, untilIso: UNTIL, read: async (sql, ...args) => f.h.all(sql, ...args) });
    assert.deepEqual([snapshot.mainHealth.breaks, snapshot.mainHealth.mergeBreaks], [2, 1]);
    assert.deepEqual([snapshot.metrics.breaks_per_merged_pr_pct, snapshot.metrics.merge_breaks_per_merged_pr_pct], [100, 50]);
    const text = formatScoreboardText(await buildScoreboard(f.h, { repo: FFU_REPO, nowMs: Date.parse(UNTIL) }));
    assert.match(text, /2 red for any cause, 1 caused by a merge/);
  }));

test('w10822: the collector reads a red ffu run\'s verdicts from its green test jobs too, where a passed-alone test leaves them', () =>
  withFixture(async (f) => {
    const job = (id: number, name: string, conclusion: string) => ({
      id, name, status: 'completed', conclusion, runnerName: null, createdAt: SINCE, startedAt: SINCE, completedAt: SINCE, steps: [],
    });
    const logs: Record<number, string> = {
      11: `run_tests_parallel: rerun alone: ${PANELS}: FAILED (broken)`,
      12: `run_tests_parallel: rerun alone: ${JOIN}: passed (flaky)`,
    };
    const asked: number[] = [];
    f.h.setMeta(`ci_metrics_pr_backfill_done:${FFU_REPO}`, SINCE);
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history: f.h,
      now: () => Date.parse(UNTIL),
      backfillDays: 2,
      gh: {
        runs: async (repo, { page, created }) =>
          repo === FFU_REPO && page === 1 && !created
            ? [{ id: 1, runAttempt: 1, workflow: 'ci.yml', name: null, event: 'push', branch: 'main', sha: shaOf(1), pr: null, status: 'completed', conclusion: 'failure', createdAt: '2026-12-22T12:00:00Z', startedAt: null, updatedAt: null, commitMessage: null, url: null }]
            : [],
        jobs: async () => [job(11, 'check (Windows)', 'failure'), job(12, 'test (Windows)', 'success'), job(13, 'select', 'success')],
        prs: async () => [],
        jobLog: async (_repo, id) => {
          asked.push(id);
          return logs[id];
        },
      },
    });
    await collector.look();
    await collector.look();
    assert.deepEqual(asked.sort(), [11, 12]);
    assert.deepEqual(JSON.parse(String(f.h.all('SELECT reruns FROM ci_runs')[0]!.reruns)), { passed: { [JOIN]: 1 }, nonBlocking: {}, failed: [PANELS] });
  }));

const LOAD_GATE = 'ffu-lint/tools::p4_load_gate';
const RIDE = 'ffu-client/ride_window::the_game_window_gets_on_rides_and_gets_off_a_moving_station';
const DEAD_CONST = 'error: constant `MAX_BYTES` is never used';
const rerunLine = (name: string) => `run_tests_parallel: rerun alone: ${name}: passed (flaky)`;
const flakyItem = (name: string, blocks: boolean) => `FFU-FLAKY ${JSON.stringify({ test: name, verdict: blocks ? 'flaky-in-changed-code' : 'flaky', blocks, where: 'main' })}`;

/** One red batch after a green one, whose only failed test is LOAD_GATE, with what its job log says of the rerun. */
async function loadGateRed(f: Fixture, log: string) {
  await redOnce(f, { failed: [LOAD_GATE] });
  f.h.noteReruns(FFU_REPO, 2, 1, JSON.stringify(rerunVerdictsIn(log)));
  green(f);
}

test('w11782: a failure whose job logged FFU-FLAKY with blocks false is in the flaky figure and in neither break count', () =>
  withFixture(async (f) => {
    await loadGateRed(f, `${rerunLine(LOAD_GATE)}\n${flakyItem(LOAD_GATE, false)}`);
    f.h.noteCompileError(FFU_REPO, 2, 1, DEAD_CONST);
    assert.deepEqual(await causes(f), [{ test: DEAD_CONST, cause: 'merge-clash', pr: null }]);
    assert.deepEqual(await flakes(f), [{ test: LOAD_GATE, cause: 'flaky', redRuns: 1, redHours: 0, runnerHours: 0 }]);
    const { snapshot } = await deriveWindowSnapshot(f.h, { repo: FFU_REPO, sinceIso: SINCE, untilIso: UNTIL, read: async (sql, ...args) => f.h.all(sql, ...args) });
    const m = snapshot.mainHealth;
    assert.deepEqual([m.breaks, m.mergeBreaks, m.byCause.flaky.breaks, m.nonBlockingFlakes], [1, 1, 1, 1]);
    const shown = await queryTestHistory(f.h, { query: 'ci_breaks', repo: 'ffu', days: 7 }, Date.parse(UNTIL));
    assert.match(shown, /1 distinct breaks, 1 of them caused by a merge; and 1 flaky, blocked nothing, not counted as breaks/);
    assert.match(shown, /flaky \(blocked nothing\)/);
  }));

for (const [what, log] of [
  ['failed again alone', `run_tests_parallel: rerun alone: ${LOAD_GATE}: FAILED (broken)\nFFU-FLAKY {"test":"${LOAD_GATE}","verdict":"broken","blocks":true}`],
  ['passed alone but blocks', `${rerunLine(LOAD_GATE)}\n${flakyItem(LOAD_GATE, true)}`],
  ['has no FFU-FLAKY line', rerunLine(LOAD_GATE)],
  ['has an FFU-FLAKY line that is cut', `${rerunLine(LOAD_GATE)}\n${flakyItem(LOAD_GATE, false).slice(0, -25)}`],
  ['has an FFU-FLAKY line without blocks', `${rerunLine(LOAD_GATE)}\nFFU-FLAKY {"test":"${LOAD_GATE}","verdict":"flaky"}`],
  ['has a log with nothing about it', 'test result: FAILED'],
] as const) {
  test(`w11782: a failure that ${what} still counts as a break`, () =>
    withFixture(async (f) => {
      await loadGateRed(f, log);
      assert.deepEqual(await causes(f), [{ test: LOAD_GATE, cause: 'gate-missed', pr: null }]);
      assert.deepEqual(await flakes(f), []);
    }));
}

test('w11782: a flake beside a break neither ends it nor starts one', () =>
  withFixture(async (f) => {
    await redOnce(f, { failed: [JOIN], alone: [JOIN] });
    f.merged(3, '2026-12-22T15:30:00Z');
    f.batch(3, '2026-12-22T16:00:00Z', 3, 'failure', { legs: [full([JOIN, PANELS])] });
    f.h.noteReruns(FFU_REPO, 3, 1, JSON.stringify({ passed: { [JOIN]: 1 }, nonBlocking: { [JOIN]: 1 }, failed: [PANELS] }));
    f.batch(4, '2026-12-22T18:00:00Z', 2, 'failure', { legs: [full([JOIN])] });
    f.h.noteReruns(FFU_REPO, 4, 1, JSON.stringify({ passed: {}, nonBlocking: {}, failed: [JOIN] }));
    green(f);
    const breaks = (await f.breaks()).filter((b) => !b.nonBlocking);
    assert.deepEqual(breaks.map((b) => [b.test, b.redRuns]), [[JOIN, 2], [PANELS, 1]]);
    assert.deepEqual((await flakes(f)).map((b) => [b.test, b.redRuns]), [[JOIN, 1]]);
  }));

/** A collector over one red ffu main run with these jobs and logs. */
function collectorOf(f: Fixture, jobs: { id: number; name: string; conclusion: string }[], logs: Record<number, string>, asked: number[]) {
  f.h.setMeta(`ci_metrics_pr_backfill_done:${FFU_REPO}`, SINCE);
  return new CiMetricsCollector({
    cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
    history: f.h,
    now: () => Date.parse(UNTIL),
    backfillDays: 2,
    gh: {
      runs: async (repo, { page, created }) =>
        repo === FFU_REPO && page === 1 && !created
          ? [{ id: 2, runAttempt: 1, workflow: 'ci.yml', name: null, event: 'push', branch: 'main', sha: shaOf(2), pr: null, status: 'completed', conclusion: 'failure', createdAt: '2026-12-22T14:10:00Z', startedAt: null, updatedAt: null, commitMessage: null, url: null }]
          : [],
      jobs: async () => jobs.map((j) => ({ ...j, status: 'completed', runnerName: null, createdAt: SINCE, startedAt: SINCE, completedAt: SINCE, steps: [] })),
      prs: async () => [],
      jobLog: async (_repo, id) => {
        asked.push(id);
        return logs[id];
      },
    },
  });
}

// ffu run 52235013354 (2026-12-28): a Windows-only constant broke the Linux build, and p4_load_gate, green on its rerun, was
// counted as a second break because a compile error stopped the reading of the other jobs' logs.
const RUN_52235013354 = [
  { id: 21, name: 'check-oracle', conclusion: 'failure' },
  { id: 22, name: 'check (Linux)', conclusion: 'failure' },
  { id: 23, name: 'test (Windows)', conclusion: 'success' },
  { id: 24, name: 'check (Windows)', conclusion: 'failure' },
];
const LOGS_52235013354 = {
  21: `${DEAD_CONST}\nerror: could not compile \`ffu-render\` (lib) due to 1 previous error`,
  22: `${DEAD_CONST}\nerror: could not compile \`ffu-render\` (lib) due to 1 previous error`,
  23: `${rerunLine(LOAD_GATE)}\n${flakyItem(LOAD_GATE, false)}`,
  24: `run_tests_parallel: rerun alone: ${RIDE}: FAILED (broken)`,
};
/** Its legs, and the batch before it, red for RIDE already. */
function legsOf52235013354(f: Fixture) {
  f.batch(1, '2026-12-22T12:10:00Z', 1, 'failure', { legs: [[326, [RIDE]]] });
  f.h.noteReruns(FFU_REPO, 1, 1, JSON.stringify({ passed: {}, nonBlocking: {}, failed: [RIDE] }));
  for (const [mode, tests, failed] of [['test-Windows', 12114, LOAD_GATE], ['check-Windows', 327, RIDE]] as const)
    f.h.addRun({ source: 'master-batch', key: `2-${mode}`, repo: FFU_REPO, ciRun: 2, attempt: 1, mode, started: '2026-12-22T14:20:00Z', finished: '2026-12-22T14:50:00Z' }, [
      { name: failed, outcome: 'fail', ms: 1 },
      ...Array.from({ length: tests - 1 }, (_, i) => ({ name: `ffu/ok::t${i}`, outcome: 'pass' as const, ms: 1 })),
    ]);
}

test('w11782: run 52235013354 counts once, for code that compiles on one OS only; its flake is read beside the compile error', () =>
  withFixture(async (f) => {
    const asked: number[] = [];
    legsOf52235013354(f);
    const collector = collectorOf(f, RUN_52235013354, LOGS_52235013354, asked);
    await collector.look();
    await collector.look();
    green(f);
    assert.deepEqual(asked.sort(), [21, 22, 23, 24], 'each log once');
    const began = (await f.breaks()).filter((b) => b.startedAt.startsWith('2026-12-22T14:10'));
    assert.deepEqual(began.filter((b) => !b.nonBlocking).map((b) => [b.test, b.cause]), [[DEAD_CONST, 'other-os']]);
    assert.deepEqual(began.filter((b) => b.nonBlocking).map((b) => b.test), [LOAD_GATE]);
  }));

test('w11782: an ffu run with a compile error read before its reruns were is read once more, and a log that is gone does not loop', () =>
  withFixture(async (f) => {
    await collectorOf(f, RUN_52235013354, LOGS_52235013354, []).look();
    const old = JSON.stringify({ passed: { [PANELS]: 1 }, failed: [] });
    const unread = () => f.h.unreadRedMainRuns(FFU_REPO, SINCE, 5).map((r) => r.runId);
    for (const logs of [LOGS_52235013354, {}]) {
      f.h.noteReruns(FFU_REPO, 2, 1, old);
      assert.deepEqual(unread(), [2]);
      const collector = collectorOf(f, RUN_52235013354, logs, []);
      for (let look = 0; look < 4; look++) await collector.look();
      assert.deepEqual(unread(), []);
      const [now] = f.h.all('SELECT reruns, compile_error FROM ci_runs WHERE run_id = 2');
      assert.deepEqual(JSON.parse(String(now!.reruns)).nonBlocking, 23 in logs ? { [LOAD_GATE]: 1 } : { [PANELS]: 1 });
      assert.equal(now!.compile_error, DEAD_CONST);
    }
  }));

test('w11824: a cancelled main-batch run with a failed job counts as red for breaks, attribution, and log reading; cancelled jobs are not red', () =>
  withFixture(async (f) => {
    const AUTO_ZONES = 'ffu-sim/auto_zones::auto_zone_connects';
    f.merged(3898, '2026-12-22T09:00:00Z');
    f.merged(3899, '2026-12-22T09:52:00Z');
    f.merged(3916, '2026-12-22T15:30:00Z', 'fix auto_zones', '## Cause\nSince PR #3899, `auto_zone_connects` failed.');
    f.batch(1, '2026-12-22T09:10:00Z', 3898, 'success', { legs: [[8700, []]] });
    // Real-case shape (run 52287049204): check-oracle and test (Windows) failed, check (Linux) and culprit-late were cancelled.
    f.h.addCiRuns([
      {
        repo: FFU_REPO, runId: 2, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'workflow_dispatch', reason: 'main-batch', branch: 'main',
        sha: shaOf(3899), pr: null, request: null, status: 'completed', conclusion: 'cancelled',
        createdAt: '2026-12-22T11:38:00Z', startedAt: '2026-12-22T11:39:00Z', completedAt: '2026-12-22T14:57:00Z',
        queueS: 60, runS: 11880, runnerS: 7200, greenKey: null, url: null,
        jobs: [
          { jobId: 201, name: 'check-oracle', status: 'completed', conclusion: 'failure', runner: null, computer: null, createdAt: '2026-12-22T11:39:00Z', startedAt: '2026-12-22T11:40:00Z', completedAt: '2026-12-22T12:09:00Z', queueS: 60, runS: 1740, cacheHit: null, steps: [] },
          { jobId: 202, name: 'test (Windows)', status: 'completed', conclusion: 'failure', runner: null, computer: null, createdAt: '2026-12-22T11:39:00Z', startedAt: '2026-12-22T11:39:00Z', completedAt: '2026-12-22T12:22:00Z', queueS: 0, runS: 2580, cacheHit: null, steps: [] },
          { jobId: 203, name: 'check (Windows)', status: 'completed', conclusion: 'success', runner: null, computer: null, createdAt: '2026-12-22T11:39:00Z', startedAt: '2026-12-22T11:39:00Z', completedAt: '2026-12-22T12:46:00Z', queueS: 0, runS: 4020, cacheHit: null, steps: [] },
          { jobId: 204, name: 'check (Linux)', status: 'completed', conclusion: 'cancelled', runner: null, computer: null, createdAt: '2026-12-22T11:39:00Z', startedAt: '2026-12-22T11:39:00Z', completedAt: '2026-12-22T14:57:00Z', queueS: 0, runS: 0, cacheHit: null, steps: [] },
          { jobId: 205, name: 'culprit-late', status: 'completed', conclusion: 'cancelled', runner: null, computer: null, createdAt: '2026-12-22T14:57:00Z', startedAt: '2026-12-22T14:57:00Z', completedAt: '2026-12-22T14:57:00Z', queueS: 0, runS: 0, cacheHit: null, steps: [] },
        ],
      },
    ]);
    f.h.addRun(
      { source: 'master-batch', key: 'leg-2-win', repo: FFU_REPO, ciRun: 2, attempt: 1, sha: shaOf(3899), mode: 'test-Windows', finished: '2026-12-22T12:22:00Z' },
      [{ name: AUTO_ZONES, outcome: 'fail', ms: 1 }, ...Array.from({ length: 8699 }, (_, i) => ({ name: `ffu/ok::t${i}`, outcome: 'pass' as const, ms: 1 }))],
    );
    f.batch(3, '2026-12-22T16:00:00Z', 3916, 'success', { legs: [[8700, []]] });

    const breaks = await f.breaks();
    assert.deepEqual(breaks.map(row), [{ pr: 3899, cause: 'gate-missed', redRuns: 1 }]);
    assert.equal(breaks[0]!.test, AUTO_ZONES);
    assert.equal(breaks[0]!.fixedAt, '2026-12-22T17:00:00.000Z');

    // unreadRedMainRuns picks up the cancelled-red run, with only its failed jobs and green jobs (never cancelled jobs).
    const unread = f.h.unreadRedMainRuns(FFU_REPO, SINCE, 10);
    assert.equal(unread.length, 1);
    assert.equal(unread[0]!.runId, 2);
    assert.deepEqual(unread[0]!.jobs, [201, 202]);
    assert.deepEqual(unread[0]!.greenJobs, [{ id: 203, name: 'check (Windows)' }]);

    // Runner-hours are counted in redMain and not double-counted in waste.cancelled.
    const { snapshot } = await deriveWindowSnapshot(f.h, { repo: FFU_REPO, sinceIso: SINCE, untilIso: UNTIL, read: async (sql, ...args) => f.h.all(sql, ...args) });
    assert.equal(snapshot.mainHealth.breaks, 1);
    assert.equal(snapshot.cost.waste.redMain, 2);
    assert.equal(snapshot.cost.waste.cancelled, 0);
  }));

test('w11824: a cancelled main-batch run with a timed_out job counts as red, and cancelled sibling jobs never count as red', () =>
  withFixture(async (f) => {
    f.merged(10, '2026-12-22T10:00:00Z');
    f.batch(1, '2026-12-22T09:00:00Z', 9, 'success');
    // Cancelled run with a timed_out job -> counted as red and queued for log reading.
    f.h.addCiRuns([
      {
        repo: FFU_REPO, runId: 2, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'workflow_dispatch', reason: 'main-batch', branch: 'main',
        sha: shaOf(10), pr: null, request: null, status: 'completed', conclusion: 'cancelled',
        createdAt: '2026-12-22T11:00:00Z', startedAt: '2026-12-22T11:00:00Z', completedAt: '2026-12-22T12:00:00Z',
        queueS: 0, runS: 3600, runnerS: 3600, greenKey: null, url: null,
        jobs: [
          { jobId: 301, name: 'test (Windows)', status: 'completed', conclusion: 'timed_out', runner: null, computer: null, createdAt: '2026-12-22T11:00:00Z', startedAt: '2026-12-22T11:00:00Z', completedAt: '2026-12-22T11:45:00Z', queueS: 0, runS: 2700, cacheHit: null, steps: [] },
          { jobId: 302, name: 'check (Linux)', status: 'completed', conclusion: 'cancelled', runner: null, computer: null, createdAt: '2026-12-22T11:00:00Z', startedAt: '2026-12-22T11:00:00Z', completedAt: '2026-12-22T12:00:00Z', queueS: 0, runS: 0, cacheHit: null, steps: [] },
        ],
      },
    ]);
    // Cancelled run with a failed test step (no named test) and a cancelled sibling job -> must NOT be classified as infrastructure due to the cancelled job.
    f.h.addCiRuns([
      {
        repo: FFU_REPO, runId: 3, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'workflow_dispatch', reason: 'main-batch', branch: 'main',
        sha: shaOf(10), pr: null, request: null, status: 'completed', conclusion: 'cancelled',
        createdAt: '2026-12-22T14:00:00Z', startedAt: '2026-12-22T14:00:00Z', completedAt: '2026-12-22T15:00:00Z',
        queueS: 0, runS: 3600, runnerS: 3600, greenKey: null, url: null,
        jobs: [
          {
            jobId: 401, name: 'check-oracle', status: 'completed', conclusion: 'failure', runner: null, computer: null,
            createdAt: '2026-12-22T14:00:00Z', startedAt: '2026-12-22T14:00:00Z', completedAt: '2026-12-22T14:30:00Z',
            queueS: 0, runS: 1800, cacheHit: null,
            steps: [{ stepNum: 1, name: 'Run oracle tests', category: 'test', conclusion: 'failure', startedAt: '2026-12-22T14:05:00Z', completedAt: '2026-12-22T14:30:00Z', runS: 1500 }],
          },
          { jobId: 402, name: 'check (Linux)', status: 'completed', conclusion: 'cancelled', runner: null, computer: null, createdAt: '2026-12-22T14:00:00Z', startedAt: '2026-12-22T14:00:00Z', completedAt: '2026-12-22T15:00:00Z', queueS: 0, runS: 0, cacheHit: null, steps: [] },
        ],
      },
    ]);
    f.batch(4, '2026-12-22T16:00:00Z', 10, 'success');

    const unread = f.h.unreadRedMainRuns(FFU_REPO, SINCE, 10);
    assert.deepEqual(unread.map((r) => [r.runId, r.jobs]), [[3, [401]], [2, [301]]]);
    const breaks = await f.breaks();
    assert.equal(breaks.length, 2);
    assert.equal(breaks[0]!.test, 'test (Windows)');
    assert.equal(breaks[1]!.test, 'Run oracle tests');
    assert.equal(breaks[1]!.cause, 'gate-missed');
  }));

test('w11824: a cancelled main-batch run with no red job is ignored, never counts as green, and never has its logs read', () =>
  withFixture(async (f) => {
    f.merged(10, '2026-12-22T09:00:00Z');
    f.batch(1, '2026-12-22T10:00:00Z', 10, 'failure', { legs: [[8700, [PANELS]]] });
    // Cancelled run with only cancelled/success/skipped jobs (no failure or timed_out).
    f.h.addCiRuns([
      {
        repo: FFU_REPO, runId: 2, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'workflow_dispatch', reason: 'main-batch', branch: 'main',
        sha: shaOf(10), pr: null, request: null, status: 'completed', conclusion: 'cancelled',
        createdAt: '2026-12-22T12:00:00Z', startedAt: '2026-12-22T12:00:00Z', completedAt: '2026-12-22T13:00:00Z',
        queueS: 0, runS: 3600, runnerS: 3600, greenKey: null, url: null,
        jobs: [
          { jobId: 501, name: 'check (Windows)', status: 'completed', conclusion: 'success', runner: null, computer: null, createdAt: '2026-12-22T12:00:00Z', startedAt: '2026-12-22T12:00:00Z', completedAt: '2026-12-22T12:30:00Z', queueS: 0, runS: 1800, cacheHit: null, steps: [] },
          { jobId: 502, name: 'check (Linux)', status: 'completed', conclusion: 'cancelled', runner: null, computer: null, createdAt: '2026-12-22T12:00:00Z', startedAt: '2026-12-22T12:00:00Z', completedAt: '2026-12-22T13:00:00Z', queueS: 0, runS: 0, cacheHit: null, steps: [] },
          { jobId: 503, name: 'gate', status: 'completed', conclusion: 'skipped', runner: null, computer: null, createdAt: '2026-12-22T12:00:00Z', startedAt: '2026-12-22T12:00:00Z', completedAt: '2026-12-22T12:00:00Z', queueS: 0, runS: 0, cacheHit: null, steps: [] },
        ],
      },
      // Superseded pending cancelled run with no jobs at all.
      {
        repo: FFU_REPO, runId: 3, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'workflow_dispatch', reason: 'main-batch', branch: 'main',
        sha: shaOf(10), pr: null, request: null, status: 'completed', conclusion: 'cancelled',
        createdAt: '2026-12-22T13:30:00Z', startedAt: null, completedAt: '2026-12-22T13:31:00Z',
        queueS: 60, runS: 0, runnerS: 0, greenKey: null, url: null, jobs: [],
      },
    ]);

    const breaks = await f.breaks();
    // Run 1 stays open (neither cancelled run closed it as green), and neither cancelled run created a break.
    assert.equal(breaks.length, 1);
    assert.equal(breaks[0]!.test, PANELS);
    assert.equal(breaks[0]!.fixedAt, null);
    assert.equal(breaks[0]!.redRuns, 1);
    assert.deepEqual(f.h.unreadRedMainRuns(FFU_REPO, SINCE, 10).map((r) => r.runId), [1]);
  }));

test('w11824: a cancelled main-batch run never counts as covering merges, even when it has a failed job', () =>
  withFixture(async (f) => {
    f.merged(10, '2026-12-22T10:00:00Z');
    f.h.addMainCommits(FFU_REPO, [{ sha: shaOf(10), parents: [], at: '2026-12-22T10:00:00Z' }]);
    f.h.addCiRuns([
      {
        repo: FFU_REPO, runId: 2, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'workflow_dispatch', reason: 'main-batch', branch: 'main',
        sha: shaOf(10), pr: null, request: null, status: 'completed', conclusion: 'cancelled',
        createdAt: '2026-12-22T11:00:00Z', startedAt: '2026-12-22T11:00:00Z', completedAt: '2026-12-22T13:00:00Z',
        queueS: 0, runS: 7200, runnerS: 7200, greenKey: null, url: null,
        jobs: [
          { jobId: 601, name: 'test (Windows)', status: 'completed', conclusion: 'failure', runner: null, computer: null, createdAt: '2026-12-22T11:00:00Z', startedAt: '2026-12-22T11:00:00Z', completedAt: '2026-12-22T11:45:00Z', queueS: 0, runS: 2700, cacheHit: null, steps: [] },
          { jobId: 602, name: 'check (Linux)', status: 'completed', conclusion: 'cancelled', runner: null, computer: null, createdAt: '2026-12-22T11:00:00Z', startedAt: '2026-12-22T11:00:00Z', completedAt: '2026-12-22T13:00:00Z', queueS: 0, runS: 0, cacheHit: null, steps: [] },
        ],
      },
    ]);
    const sb = await buildScoreboard(f.h, { repo: FFU_REPO, nowMs: Date.parse(UNTIL), trendDays: 1 });
    assert.equal(sb.today.mainHealth.breaks, 1);
    assert.equal(sb.today.mainHealth.coverage?.merges, 1);
    assert.equal(sb.today.mainHealth.coverage?.coveredMerges, 0);
    assert.equal(sb.today.mainHealth.coverage?.uncoveredMerges, 1);
  }));
