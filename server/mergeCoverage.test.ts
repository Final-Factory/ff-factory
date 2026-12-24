import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildScoreboard, formatScoreboardText } from './ciMetrics.ts';
import { CiMetricsCollector, parseGhCommits, type CiMetricsGh } from './ciMetricsCollect.ts';
import { readMainCommits, type MainCommit } from './mergeCoverage.ts';
import { FFU_REPO, GAME_REPO, TestHistory, type CiPrRecord, type CiRunRecord } from './testHistory.ts';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const at = (hhmm: string) => `2026-12-24T${hhmm}:00Z`;

async function withHistory(run: (h: TestHistory) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-coverage-'));
  const h = new TestHistory({ dataDir: dir, now: () => NOW });
  try {
    await run(h);
  } finally {
    h.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows WAL handle may still be releasing from worker thread */
    }
  }
}

const pr = (n: number, sha: string, merged: string, base = 'main'): CiPrRecord => ({
  repo: FFU_REPO, pr: n, title: `PR ${n}`, branch: `b${n}`, base, headSha: `h${n}`, mergeSha: sha, request: null, author: null,
  state: 'merged', createdAt: at('00:00'), mergedAt: merged, closedAt: merged, updatedAt: merged,
});

let runId = 100;
const run = (sha: string, conclusion: string, created: string, completed: string, more: Partial<CiRunRecord> = {}): CiRunRecord => ({
  repo: FFU_REPO, runId: ++runId, attempt: 1, name: null, url: null, workflow: 'ci.yml', event: 'workflow_dispatch', reason: 'main-batch', branch: 'main', sha,
  pr: null, request: null, status: 'completed', conclusion, createdAt: created, startedAt: created, completedAt: completed,
  queueS: 0, runS: 6000, runnerS: 12_000, greenKey: null, jobs: [], ...more,
});

/** Main's line m0 <- m1 <- ... <- m6, each merge with a second parent of its branch. */
const line = (n: number): MainCommit[] => Array.from({ length: n + 1 }, (_, i) => ({ sha: `m${i}`, parents: i ? [`m${i - 1}`, `side${i}`] : [], at: at(`0${i}:00`) }));

const coverage = async (h: TestHistory, repo = FFU_REPO) => (await buildScoreboard(h, { repo, nowMs: NOW })).today.mainHealth;

test('w10994: a merge is covered by the first finished full run whose head holds it', () =>
  withHistory(async (h) => {
    h.addMainCommits(FFU_REPO, line(6));
    h.addCiPrs([1, 2, 3, 4, 5, 6].map((n) => pr(n, `m${n}`, at(`0${n}:00`))));
    h.addCiRuns([
      run('m2', 'success', at('02:30'), at('04:00')),
      // Red covers as green does. It started after merge 4 but its head does not hold it: ancestry decides, not times.
      run('m3', 'failure', at('04:30'), at('06:00')),
    ]);
    const { coverage: c, breaks } = await coverage(h);
    assert.equal(breaks, 1);
    assert.deepEqual(c, {
      merges: 6,
      coveredMerges: 3,
      uncoveredMerges: 3,
      breaksPerCoveredMergePct: 33.33,
      mergeBreaksPerCoveredMergePct: c!.mergeBreaksPerCoveredMergePct,
      oldestUncoveredAt: at('04:00'),
      oldestUncoveredAgeMin: 480,
      mergeToCoveredMin: { p50: 180, p90: 180 }, // 180, 120, 180
      unreadRuns: 0,
    });
    const text = formatScoreboardText(await buildScoreboard(h, { repo: FFU_REPO, nowMs: NOW }));
    assert.match(text, /today: breaks 33\.3% red for any cause, .* of 3 covered merges; 3 of 6 not covered yet \(oldest merged 8\.0 h ago\); merge to end of covering run p50 180 min \/ p90 180 min\n/);
  }));

const covered = (name: string, r: CiRunRecord, want: number) =>
  test(`w10994: ${name}`, () =>
    withHistory(async (h) => {
      h.addMainCommits(FFU_REPO, line(4));
      h.addCiPrs([1, 2, 3, 4].map((n) => pr(n, `m${n}`, at(`0${n}:00`))));
      h.addCiRuns([run('m1', 'success', at('01:30'), at('03:00')), r]);
      const { coverage: c } = await coverage(h);
      assert.deepEqual([c!.coveredMerges, c!.uncoveredMerges, c!.unreadRuns], [want, 4 - want, 0]);
    }));

covered('a finished run covers all its head holds', run('m4', 'success', at('05:00'), at('07:00')), 4);
covered('a red run covers', run('m4', 'failure', at('05:00'), at('07:00')), 4);
covered('a merge newer than the last finished run is not covered', run('m3', 'success', at('05:00'), at('07:00')), 3);
covered('a cancelled run covers nothing', run('m4', 'cancelled', at('05:00'), at('07:00')), 1);
covered('a green run that only decided whether to start a batch covers nothing', run('m4', 'success', at('05:00'), at('05:01'), { runnerS: 15 }), 1);
covered('a green run of another workflow covers nothing', run('m4', 'success', at('05:00'), at('07:00'), { workflow: 'mainhash.yml' }), 1);
covered('a run of another branch covers nothing', run('m4', 'success', at('05:00'), at('07:00'), { branch: 'pre-1.0' }), 1);
covered('a run that is still going covers nothing', run('m4', '', at('05:00'), at('07:00'), { conclusion: null, completedAt: null }), 1);

test('w10994: a merge into another branch is not judged, and a run whose commits are not read is said', () =>
  withHistory(async (h) => {
    h.addMainCommits(FFU_REPO, line(1));
    h.addCiPrs([pr(1, 'm1', at('01:00')), pr(2, 'x2', at('02:00'), 'pre-1.0')]);
    h.addCiRuns([run('m1', 'success', at('01:30'), at('03:00')), run('m9', 'success', at('04:00'), at('06:00'))]);
    const sb = await buildScoreboard(h, { repo: FFU_REPO, nowMs: NOW });
    const c = sb.today.mainHealth.coverage!;
    assert.deepEqual([c.merges, c.coveredMerges, c.oldestUncoveredAt, c.unreadRuns], [1, 1, null, 1]);
    assert.match(formatScoreboardText(sb), /the commits of 1 finished runs are not read yet/);
  }));

test('w10994: main\'s commits are read back to the ones kept, or to the cutoff', async () => {
  const day = (i: number) => new Date(NOW - i * 3_600_000).toISOString();
  const all: MainCommit[] = Array.from({ length: 450 }, (_, i) => ({ sha: `c${i}`, parents: [`c${i + 1}`], at: day(i) }));
  const pages: number[] = [];
  const page = async (n: number) => (pages.push(n), all.slice((n - 1) * 100, n * 100));
  const first = await readMainCommits('c0', day(250), page, () => false);
  assert.deepEqual([pages, first.commits.length, first.complete], [[1, 2, 3], 300, true]);
  pages.length = 0;
  await readMainCommits('c0', day(250), page, (sha) => sha === 'c40');
  assert.deepEqual(pages, [1]);
});

test('w10994: the collector asks for commits only when a finished full run is new, and stops asking for one it cannot read', () =>
  withHistory(async (h) => {
    const asked: string[] = [];
    let fail = false;
    const gh: CiMetricsGh = {
      runs: async () => [],
      jobs: async () => [],
      prs: async () => [],
      commits: async (_repo, head, page) => {
        asked.push(`${head} p${page}`);
        if (fail) throw new Error('HTTP 502');
        const all = line(4).reverse();
        return all.slice(all.findIndex((c) => c.sha === head));
      },
    };
    const collector = new CiMetricsCollector({ cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } }, history: h, gh, now: () => NOW });
    h.addCiRuns([run('m1', 'success', at('01:30'), at('03:00')), run('m2', 'failure', at('02:30'), at('04:00')), run('m4', 'cancelled', at('05:00'), at('07:00'))]);
    await collector.look();
    assert.deepEqual(asked, ['m2 p1'], 'the newest head holds the older one, and a cancelled run needs none');
    await collector.look();
    assert.equal(asked.length, 1);
    h.addCiPrs([1, 2, 3].map((n) => pr(n, `m${n}`, at(`0${n}:00`))));
    assert.equal((await coverage(h)).coverage!.coveredMerges, 2);

    fail = true;
    h.addCiRuns([run('m3', 'success', at('08:00'), at('09:00'))]);
    for (let i = 0; i < 5; i++) await collector.look();
    assert.equal(asked.filter((a) => a === 'm3 p1').length, 3);
  }));

test('w10994: GitHub\'s commit list gives each commit with its parents', () => {
  assert.deepEqual(parseGhCommits([{ sha: 'a', commit: { committer: { date: at('01:00') } }, parents: [{ sha: 'b' }, { sha: 'c' }] }, { nope: 1 }]), [
    { sha: 'a', parents: ['b', 'c'], at: at('01:00') },
  ]);
  assert.deepEqual(parseGhCommits({ message: 'Not Found' }), []);
});
