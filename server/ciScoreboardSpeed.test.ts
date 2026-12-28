import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SpendStore } from './spend.ts';
import { buildScoreboard } from './ciMetrics.ts';
import { FIXTURE_NOW, scoreboardFixture } from './ciScoreboardFixture.ts';
import { FFU_REPO, GAME_REPO, type ReadRows, type TestHistory } from './testHistory.ts';

/** A spend store in which every request cost something else. */
const spend = {
  request: (id: string) => {
    const n = Number(id.slice(1));
    return { turns: (n % 50) + 1, total: { in: n * 10, out: 5, cr: 0, cw: 0, usd: 1 }, phaseDays: {} };
  },
} as unknown as Pick<SpendStore, 'request'>;

async function withFixture(run: (h: TestHistory) => Promise<void>, scale = 0.1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ci-speed-'));
  const h = scoreboardFixture(dir, scale);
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

/**
 * What the scoreboard of commit c8f3c5ed4, before w10318 touched its queries, says of the same fixture. A change that means
 * to move a figure sets these anew; one that means to make it faster must not. Set anew by w10400 (the green marks' figures
 * only) and w10758 (added gates_per_merged_pr and backlogThroughput),
 * and by w10822 (added the breaks a merge caused; no other figure moved), and ffu's by w11155 (a break with no established
 * culprit is no longer a clash because of the head merge's gate: one break went from clash to gate-missed, nothing else moved),
 * and by w11699 (a request's spend is shared by its merged pull requests, and agent_other_turns_per_pr is new: of 3,152 figures only
 * the agent's turns and tokens moved).
 */
const BEFORE = [
  { repo: FFU_REPO, comparePr: undefined, sha: '6b4c565c7699a4b6' },
  { repo: FFU_REPO, comparePr: 300, sha: '8199712918ad2bae' },
  { repo: GAME_REPO, comparePr: undefined, sha: 'ade22ff490cd9676' },
  { repo: GAME_REPO, comparePr: 90, sha: '3080a44fdb5d8429' },
];

test('w10318: every figure of the scoreboard is what it was before its queries were made fast', () =>
  withFixture(async (h) => {
    for (const { repo, comparePr, sha } of BEFORE) {
      const sb = await buildScoreboard(h, { repo, comparePr, nowMs: FIXTURE_NOW, spend });
      assert.equal(!!sb.comparison, !!comparePr);
      assert.ok(sb.trend.some((d) => d.breaks > 0) && sb.prev7d.mergedPrs > 0, `${repo}: the fixture must have breaks and merges to compare`);
      // w10994 added the figures over covered merges and moved no other: without them the hashes are the old ones.
      if (repo === FFU_REPO) assert.ok(sb.prev7d.mainHealth.coverage!.coveredMerges > 0, 'the fixture must have covered merges');
      for (const w of [sb.today, sb.prev7d]) {
        assert.ok(w.mainHealth.coverage, 'coverage');
        delete w.mainHealth.coverage;
      }
      // So did w10941 with the held-back time, in the comparison's windows too, and w11419 with the timed-out cause bucket.
      for (const w of [sb.today, sb.prev7d, ...(sb.comparison ? [sb.comparison.before, sb.comparison.after] : [])]) {
        assert.ok('heldBackMin' in w.speed, 'held back');
        delete (w.speed as Partial<typeof w.speed>).heldBackMin;
        assert.deepEqual(w.mainHealth.byCause['timed-out'], { breaks: 0, runnerHours: 0 }, 'timed-out bucket');
        delete (w.mainHealth.byCause as Partial<typeof w.mainHealth.byCause>)['timed-out'];
        // And w11782 with the one-OS compile error and the flakes that blocked nothing.
        assert.deepEqual(w.mainHealth.byCause['other-os'], { breaks: 0, runnerHours: 0 }, 'other-os bucket');
        delete (w.mainHealth.byCause as Partial<typeof w.mainHealth.byCause>)['other-os'];
        assert.equal(w.mainHealth.nonBlockingFlakes, 0);
        delete w.mainHealth.nonBlockingFlakes;
      }
      // And w11800 with main's newest full run, ffu's only.
      assert.equal(!!sb.mainRun, repo === FFU_REPO, 'mainRun');
      delete sb.mainRun;
      assert.equal(createHash('sha256').update(JSON.stringify(sb)).digest('hex').slice(0, 16), sha, `${repo} comparePr ${comparePr}`);
    }
  }, 0.3));

/** One break of ffu's main an hour before the end whose culprit is named: only such a pull request's gate is looked up (w11155). */
function breakWithCulprit(h: TestHistory) {
  const [pr, sha, name] = [900_001, 'c'.repeat(40), 'ffu-sim/planted::broken_by_the_culprit'];
  const ago = (min: number) => new Date(FIXTURE_NOW - min * 60_000).toISOString();
  h.addCiPrs([{ repo: FFU_REPO, pr, title: 'the culprit', branch: 'c', base: 'main', headSha: null, mergeSha: sha, request: null, author: 'x', state: 'merged', createdAt: ago(200), mergedAt: ago(61), closedAt: ago(61), updatedAt: ago(61) }]);
  for (const [runId, reason, conclusion, from, to] of [[1, 'pr-gate', 'success', 120, 90], [2, 'main-batch', 'failure', 60, 30]] as const) {
    const gate = reason === 'pr-gate';
    h.addCiRuns([
      {
        repo: FFU_REPO, runId, attempt: 1, workflow: 'ci.yml', name: null, event: 'push', reason, branch: gate ? 'c' : 'main', sha, pr: gate ? pr : null, request: null, status: 'completed', conclusion,
        createdAt: ago(from), startedAt: ago(from), completedAt: ago(to), queueS: 0, runS: 60, runnerS: 60, greenKey: null, url: null, jobs: [],
      },
    ]);
    // On two systems, so that the gate's own system's later failures are looked up too.
    h.addRun({ source: gate ? 'pr-gate' : 'master-batch', key: `planted${runId}`, repo: FFU_REPO, ciRun: runId, attempt: 1, sha, mode: gate ? 'gate-Linux' : 'test-Windows', started: ago(from), finished: ago(to) }, [
      { name, outcome: gate ? 'pass' : 'fail', ms: 1 },
    ]);
  }
  h.noteMainVerdict(FFU_REPO, { tip: sha, verdict: 'named', pr });
}

// By plan, not by the clock: CI runs no timing tests (w1173), and a plan is the same on every machine.
test('w10318: no scoreboard query reads a whole table, or a repository\'s every job or step', () =>
  withFixture(async (h) => {
    breakWithCulprit(h);
    const plans = new Map<string, string[]>();
    const read: ReadRows = async (sql, ...args) => {
      plans.set(sql, h.all(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => String(r.detail)));
      return h.all(sql, ...args);
    };
    for (const { repo, comparePr } of BEFORE) await buildScoreboard(h, { repo, comparePr, nowMs: FIXTURE_NOW, spend, read });
    assert.ok([...plans.keys()].some((s) => s.includes('FROM results')), 'the culprit\'s gate was looked up');
    assert.ok([...plans.keys()].some((s) => s.includes('FROM tests t JOIN failures')), 'and later failures on its system');
    for (const [sql, plan] of plans) {
      for (const step of plan) {
        assert.doesNotMatch(step, /^SCAN /, sql);
        assert.doesNotMatch(step, /^SEARCH (j|s|ci_jobs|ci_steps) .*\(repo=\?\)$/, sql);
      }
    }
  }));

// Live, each answer waited for a turn of the portal's busy loop, and 400 reads in a row took 18 s with fast queries.
test('w10318: a scoreboard asks for what it can at once, not one read after another', () =>
  withFixture(async (h) => {
    let reads = 0;
    let turns = 0;
    let waiting: (() => void)[] = [];
    const read: ReadRows = (sql, ...args) =>
      new Promise((resolve, reject) => {
        reads++;
        if (!waiting.length)
          setImmediate(() => {
            turns++;
            const now = waiting;
            waiting = [];
            for (const answer of now) answer();
          });
        waiting.push(() => {
          try {
            resolve(h.all(sql, ...args));
          } catch (e) {
            reject(e);
          }
        });
      });
    await buildScoreboard(h, { repo: FFU_REPO, comparePr: 300, nowMs: FIXTURE_NOW, spend, read });
    assert.ok(reads > 200, `${reads} reads`);
    assert.ok(turns <= 50, `${turns} turns for ${reads} reads`);
  }, 0.3));

test('w10318: a reader answers many reads, passes on an error, and refuses once it is closed', () =>
  withFixture(async (h) => {
    const reader = h.reader();
    const [one, bad, two] = await Promise.allSettled([reader.read('SELECT ? AS n', 1), reader.read('SELECT missing'), reader.read('SELECT ? AS n', 2)]);
    assert.deepEqual([one, two].map((r) => r.status === 'fulfilled' && r.value[0]!.n), [1, 2]);
    assert.match(String(bad.status === 'rejected' && bad.reason), /no such column/);
    const cut = reader.read('SELECT 3');
    reader.close();
    await assert.rejects(cut, /closed/);
    await assert.rejects(reader.read('SELECT 4'), /closed/);
    await assert.rejects(h.reader(1).read('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000000) SELECT max(i) FROM n'), /stopped after/);
  }));
