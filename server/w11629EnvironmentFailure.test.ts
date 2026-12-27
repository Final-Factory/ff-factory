// Tests for w11629: a red ffu main job whose log carries FFU_ENVIRONMENT_FAILURE (a full or hung graphics card) is infrastructure,
// unless the same test failed in another job without the marker or that job has another failure the marker does not explain. A log
// that cannot be read changes nothing and is recorded as such.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { jobEnvironmentIn } from './breakEvidence.ts';
import { CiMetricsCollector } from './ciMetricsCollect.ts';
import { deriveMainBreaks } from './mainBreaks.ts';
import { FFU_REPO, GAME_REPO, queryTestHistory, TestHistory } from './testHistory.ts';

const SINCE = '2026-12-25T00:00:00Z';
const UNTIL = '2026-12-25T13:00:00Z';
const RUN = 501;
const WINDOW = 'ffu-client/ui_drive::the_window_opens';
const WINDOW_2 = 'ffu-client/ui_drive::the_map_opens';
const SERVER = 'ffu-server/gateway_standby::a_client_follows';

const at = (lines: string[]) => lines.map((l) => `2026-12-25T08:50:33.1650248Z ${l}`).join('\r\n');
/** One test program's section, in the shape of ffu ci.yml job 154998055595 (2026-12-18, check (Windows)). */
const section = (crate: string, target: string, failed: string[], marker?: string) => [
  `     Running ${crate} test it::${target} (C:\\ffu\\target\\debug\\deps\\it-90.exe) 15.1s, 55 MB, at 17s`,
  `test ${target}::another_test ... ok <1.2s>`,
  ...failed.map((t) => `test ${target}::${t} ... FAILED <16.913s>`),
  `test result: ${failed.length ? 'FAILED' : 'ok'}. 1 passed; ${failed.length} failed; 0 ignored; 0 measured; 0 filtered out`,
  ...(marker ? [`##[error]FFU_ENVIRONMENT_FAILURE ${marker}`, `FFU_ENVIRONMENT_FAILURE ${marker}`] : []),
  `gpu_mem: ${crate} it: peak VRAM 3645 of 8188 MB on the card; 729 samples`,
];
const end = (...items: string[]) => [`run_tests_parallel: FAILED: ${items.join('; ')}`, '##[error]Process completed with exit code 1.'];
const HUNG = 'gpu-hung-on-a-full-card: the GPU binary hung while other processes held 3645 of its 8188 MB (a.exe pid 1 2377 MB); this job held at most 1560 MB';
const OOM = 'gpu-out-of-memory: the GPU binary ran out of memory (a.exe pid 1 2377 MB)';

const MARKED = at([...section('ffu-client', 'ui_drive', ['the_window_opens', 'the_map_opens'], HUNG), ...section('ffu-client', 'world_ui', []), ...end('ffu-client/test/ui_drive (exit 1: timed out: ui_drive::x after 9s (limit 9s); peak 55 MB)')]);
const UNMARKED = at([...section('ffu-client', 'ui_drive', ['the_window_opens']), ...end('ffu-client/test/ui_drive (exit 101)')]);
const MARKED_AND_REAL = at([
  ...section('ffu-client', 'ui_drive', ['the_window_opens'], OOM),
  ...section('ffu-server', 'gateway_standby', ['a_client_follows']),
  ...end('ffu-client/test/ui_drive (exit 101)', 'ffu-server/test/gateway_standby (exit 101)'),
]);

interface Batch {
  run: number;
  at: string;
  /** The failed jobs, each with its log (undefined: gone) and the tests recorded for it. */
  jobs: { name: string; log: string | undefined; tests: string[]; passed?: boolean }[];
}

async function collected(batches: Batch[], run: (h: TestHistory) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11629-'));
  const h = new TestHistory({ dataDir: dir, now: () => Date.parse(UNTIL) });
  try {
    h.setMeta(`ci_metrics_pr_backfill_done:${FFU_REPO}`, SINCE);
    const logs = new Map<number, string | undefined>();
    const step = (name: string, conclusion: string) => ({ number: 14, name, status: 'completed', conclusion, startedAt: SINCE, completedAt: SINCE });
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } } as never,
      history: h,
      now: () => Date.parse(UNTIL),
      backfillDays: 2,
      gh: {
        runs: async (repo: string, { page, created }: { page: number; created?: string }) =>
          repo === FFU_REPO && page === 1 && !created
            ? [...batches].reverse().map((b) => ({
                id: b.run, runAttempt: 1, workflow: 'ci.yml', name: null, event: 'push', branch: 'main', sha: String(b.run).padStart(40, '0'), pr: null,
                status: 'completed', conclusion: b.jobs.every((j) => j.passed) ? 'success' : 'failure', createdAt: b.at, startedAt: b.at, completedAt: b.at.replace(':00:00Z', ':50:00Z'), url: null,
              }))
            : [],
        jobs: async (_repo: string, id: number) =>
          batches.find((b) => b.run === id)!.jobs.map((j, i, all) => {
            const doneAt = batches.find((b) => b.jobs === all)!.at.replace(':00:00Z', ':50:00Z');
            logs.set(id * 10 + i, j.log);
            return { id: id * 10 + i, name: j.name, status: 'completed', conclusion: j.passed ? 'success' : 'failure', runnerName: null, createdAt: SINCE, startedAt: SINCE, completedAt: doneAt, steps: [step('Run tests', j.passed ? 'success' : 'failure')] };
          }),
        prs: async () => [],
        jobLog: async (_repo: string, id: number) => logs.get(id),
      } as never,
    });
    for (const b of batches) {
      b.jobs.forEach((j, i) => {
        h.addRun(
          { source: 'master-batch', key: `run-${b.run}-${i}`, repo: FFU_REPO, ciRun: b.run, attempt: 1, sha: String(b.run).padStart(40, '0'), mode: j.name, started: b.at, finished: b.at },
          [...j.tests.map((name) => ({ name, outcome: 'fail' as const, ms: 100 })), { name: 'ffu-sim/ok::passes', outcome: 'pass' as const, ms: 10 }],
        );
      });
    }
    await collector.look();
    await run(h);
  } finally {
    h.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
const breaksOf = async (h: TestHistory) => (await deriveMainBreaks(h, FFU_REPO, SINCE, UNTIL)).breaks;
const T = '2026-12-25T08:00:00Z';

test('w11629: the marker alone is infrastructure', () =>
  collected([{ run: RUN, at: T, jobs: [{ name: 'check-Windows', log: MARKED, tests: [WINDOW, WINDOW_2] }] }], async (h) => {
    const breaks = await breaksOf(h);
    assert.deepEqual(breaks.map((b) => [b.cause, b.test, b.logUnreadable]), [['infrastructure', 'Run tests', undefined]]);
    assert.ok(breaks[0]!.redHours > 0, 'main still counts as red');
  }));

test('w11629: the same test failing in another job without the marker stays a code break', () =>
  collected(
    [{ run: RUN, at: T, jobs: [{ name: 'check-Windows', log: MARKED, tests: [WINDOW, WINDOW_2] }, { name: 'check-Linux', log: UNMARKED, tests: [WINDOW] }] }],
    async (h) => assert.deepEqual((await breaksOf(h)).map((b) => [b.cause, b.test]), [['gate-missed', WINDOW]]),
  ));

test('w11629: the same test failing without the marker in a job that then passed it alone is not explained away', () =>
  collected(
    [{ run: RUN, at: T, jobs: [{ name: 'check-Windows', log: MARKED, tests: [WINDOW] }, { name: 'check (Linux)', log: at(section('ffu-client', 'ui_drive', ['the_window_opens'])), tests: [WINDOW], passed: true }] }],
    async (h) => assert.deepEqual((await breaksOf(h)).map((b) => [b.cause, b.test]), [['gate-missed', WINDOW]]),
  ));

test('w11629: another failure in the same job that the marker does not explain stays a code break, and is the one blamed', () =>
  collected([{ run: RUN, at: T, jobs: [{ name: 'check-Windows', log: MARKED_AND_REAL, tests: [WINDOW, SERVER] }] }], async (h) =>
    assert.deepEqual((await breaksOf(h)).map((b) => [b.cause, b.test]), [['gate-missed', SERVER]]),
  ));

test('w11629: an unreadable log keeps the result it had and is recorded as unreadable', () =>
  collected([{ run: RUN, at: T, jobs: [{ name: 'check-Windows', log: MARKED, tests: [WINDOW] }, { name: 'test-Windows', log: undefined, tests: [] }] }], async (h) => {
    assert.deepEqual((await breaksOf(h)).map((b) => [b.cause, b.test, b.logUnreadable]), [['gate-missed', WINDOW, true]]);
    const noted = JSON.parse(String(h.all('SELECT environment FROM ci_runs')[0]!.environment));
    assert.deepEqual(noted.unreadable, [RUN * 10 + 1]);
    assert.match(await queryTestHistory(h, { query: 'ci_breaks', repo: 'ffu', days: 2 }, Date.parse(UNTIL)), /not readable/);
  }));

test('w11629: a test already broken on main stays one open break through a batch in which the card failed it', () =>
  collected(
    [
      { run: 501, at: '2026-12-25T04:00:00Z', jobs: [{ name: 'check-Windows', log: UNMARKED, tests: [WINDOW] }] },
      { run: 502, at: '2026-12-25T06:00:00Z', jobs: [{ name: 'check-Windows', log: MARKED, tests: [WINDOW] }] },
      { run: 503, at: '2026-12-25T08:00:00Z', jobs: [{ name: 'check-Windows', log: UNMARKED, tests: [WINDOW] }] },
      { run: 504, at: '2026-12-25T10:00:00Z', jobs: [{ name: 'check-Windows', log: '', tests: [], passed: true }] },
    ],
    async (h) => {
      const code = (await breaksOf(h)).filter((b) => b.cause !== 'infrastructure');
      assert.deepEqual(code.map((b) => [b.test, b.fixedAt, b.redRuns]), [[WINDOW, '2026-12-25T10:50:00Z', 2]]);
    },
  ));

test('w11629: a later read of logs that are gone keeps what an earlier one found', () =>
  collected([{ run: RUN, at: T, jobs: [{ name: 'check-Windows', log: MARKED, tests: [WINDOW] }] }], async (h) => {
    const read = () => h.all('SELECT environment, reruns FROM ci_runs')[0]!;
    h.noteReruns(FFU_REPO, RUN, 1, '{"passed":{},"failed":["a"]}');
    const before = read();
    h.noteEnvironment(FFU_REPO, RUN, 1, '{"reason":"","tests":[],"only":false,"unreadable":[5010]}');
    h.noteReruns(FFU_REPO, RUN, 1, '');
    assert.deepEqual(read(), before);
  }));

test('w11629: what a job log says beside the marker', () => {
  const only = (log: string) => jobEnvironmentIn(log).only;
  assert.equal(only(MARKED), true);
  assert.equal(only(MARKED_AND_REAL), false);
  assert.equal(only(at([...section('ffu-client', 'ui_drive', ['a'], HUNG), ...end('ffu-client/test/ui_drive (exit 101)', 'suite timed out after 2700s (limit 2700s)')])), true);
  for (const item of ['doctests', 'ffu-ui/test/bounds (exit 101)', 'quarantine: x'])
    assert.equal(only(at([...section('ffu-client', 'ui_drive', ['a'], HUNG), ...end('ffu-client/test/ui_drive (exit 101)', item)])), false, item);
  assert.equal(only(`${MARKED}\n##[error]Process completed with exit code 2.`), false, 'a second step failed');
  assert.equal(only(MARKED.replaceAll('gpu-hung-on-a-full-card', 'programs-did-not-start')), false);
  assert.equal(only(at(['FFU_ENVIRONMENT_FAILURE gpu-out-of-memory: printed by no test program', ...end('ffu-client/test/ui_drive (exit 101)')])), false);
  const alone = MARKED.replace(/(?=2026\S+ run_tests_parallel: FAILED)/, `${at(['run_tests_parallel: rerunning alone', 'test ui_drive::the_window_opens ... FAILED <3s>'])}\n`);
  assert.equal(only(alone), true, 'the same test run again alone is not another failure');
});
