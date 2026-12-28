// w11800: ffu main's green or red never stands alone when its Linux graphics card tests did not run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { linuxGpuText } from '../shared/ciMetrics.ts';
import { buildScoreboard, formatScoreboardText } from './ciMetrics.ts';
import { linuxGpuNote, linuxGpuOf } from './linuxGpuRun.ts';
import { deriveMainBreaks } from './mainBreaks.ts';
import { FFU_REPO, GAME_REPO, queryTestHistory, TestHistory, type CiJobRecord } from './testHistory.ts';

const NOW = Date.parse('2026-12-28T20:00:00Z');
const at = (hhmm: string) => `2026-12-28T${hhmm}:00Z`;
type Jobs = Record<string, string | null>;
const ALL: Jobs = { 'linux-gpu': 'success', 'check (Linux)': 'success', 'check (Windows)': 'success', 'test (Windows)': 'success' };
const { 'check (Linux)': _left, ...OFFLINE } = ALL;
const LINUX_RED: Jobs = { ...ALL, 'check (Linux)': 'failure' };
const seen = (jobs: Jobs) => Object.entries(jobs).map(([name, conclusion]) => ({ name, conclusion }));

function history(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-linux-gpu-'));
  const h = new TestHistory({ dataDir: dir, now: () => NOW });
  t.after(() => {
    h.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  let jobId = 0;
  return {
    h,
    /** A batch of main created on the hour `hh`, its jobs done 40 minutes later; `linuxFails` / `windowsFails`: the tests each leg failed. */
    batch(runId: number, hh: string, conclusion: string, jobs: Jobs, o: { linuxFails?: string[]; windowsFails?: string[]; repo?: string } = {}) {
      const done = at(`${hh}:40`);
      const repo = o.repo ?? FFU_REPO;
      h.addCiRuns([
        {
          repo, runId, attempt: 1, workflow: 'ci.yml', name: null, event: 'workflow_dispatch', reason: 'main-batch', branch: 'main', sha: `sha${runId}`, pr: null, request: null,
          status: 'completed', conclusion, createdAt: at(`${hh}:00`), startedAt: at(`${hh}:00`), completedAt: at(`${hh}:50`), queueS: 0, runS: 3000, runnerS: 6000, greenKey: null, url: null,
          jobs: seen(jobs).map(({ name, conclusion: c }): CiJobRecord => ({
            jobId: ++jobId, name, status: 'completed', conclusion: c, runner: null, computer: null, createdAt: at(`${hh}:00`), startedAt: at(`${hh}:00`), completedAt: done, queueS: 0, runS: 2400, cacheHit: null, steps: [],
          })),
        },
      ]);
      const leg = (mode: string, failed: string[]) =>
        h.addRun({ source: 'master-batch', key: `${runId}-${mode}`, repo, ciRun: runId, attempt: 1, sha: `sha${runId}`, mode, finished: done }, [
          ...failed.map((name) => ({ name, outcome: 'fail' as const, ms: 1 })),
          ...Array.from({ length: 300 - failed.length }, (_, i) => ({ name: `ffu/ok::t${i}`, outcome: 'pass' as const, ms: 1 })),
        ]);
      if ('check (Linux)' in jobs) leg('check-Linux', o.linuxFails ?? []);
      if ('check (Windows)' in jobs) leg('check-Windows', o.windowsFails ?? []);
    },
    breaks: async () => (await deriveMainBreaks(h, FFU_REPO, at('00:00'), new Date(NOW).toISOString())).breaks.map((b) => ({ test: b.test, fixedAt: b.fixedAt, redRuns: b.redRuns })),
    scoreboard: (repo = FFU_REPO) => buildScoreboard(h, { repo, nowMs: NOW }),
  };
}

const LINE = 'Linux graphics card tests not run (biscuit offline) since 2026-12-28 08:40Z';

test('w11800: a run\'s jobs say whether check (Linux) ran, and biscuit is called offline only when the run left it out for that', () => {
  assert.equal(linuxGpuOf(seen(ALL)), 'ran');
  assert.equal(linuxGpuOf(seen(LINUX_RED)), 'ran');
  assert.deepEqual(linuxGpuOf(seen(OFFLINE)), { state: 'not-run', offline: true });
  // Cut off before `check` was made, the asking job failed, or an older ci.yml without it: absent, for no known reason.
  assert.deepEqual(linuxGpuOf(seen({ 'linux-gpu': 'success', check: 'skipped' })), { state: 'not-run', offline: false });
  assert.deepEqual(linuxGpuOf(seen({ 'linux-gpu': 'failure', 'check (Windows)': 'success' })), { state: 'not-run', offline: false });
  assert.deepEqual(linuxGpuOf(seen({ 'check (Windows)': 'success' })), { state: 'not-run', offline: false });
  assert.deepEqual(linuxGpuOf(seen({ ...ALL, 'check (Linux)': 'cancelled' })), { state: 'unfinished', offline: false });
  assert.equal(linuxGpuOf([]), 'unknown');
  // While the run goes: still coming, or already known to be left out.
  assert.equal(linuxGpuOf(seen({ ...ALL, 'check (Linux)': null }), false), 'unknown');
  assert.equal(linuxGpuOf(seen({ 'linux-gpu': null }), false), 'unknown');
  assert.deepEqual(linuxGpuOf(seen({ ...OFFLINE, 'check (Windows)': null }), false), { state: 'not-run', offline: true });

  assert.equal(linuxGpuText({ state: 'not-run', offline: true, since: at('08:40') }), LINE);
  assert.equal(linuxGpuText({ state: 'not-run', offline: true, since: null }), 'Linux graphics card tests not run (biscuit offline)');
  assert.equal(linuxGpuText({ state: 'not-run', offline: false, since: at('08:40') }), 'Linux graphics card tests not run (reason not known) since 2026-12-28 08:40Z');
  assert.equal(linuxGpuText({ state: 'unfinished', offline: false, since: at('08:40') }), 'Linux graphics card tests did not finish; last finished 2026-12-28 08:40Z');
});

test('w11800: the note of a run read from GitHub is for ffu only, and a time that cannot be read is left out', async () => {
  assert.equal(await linuxGpuNote(FFU_REPO, seen(OFFLINE), true, async () => at('08:40')), LINE);
  assert.equal(await linuxGpuNote(FFU_REPO, seen(OFFLINE), true, () => Promise.reject(new Error('busy'))), 'Linux graphics card tests not run (biscuit offline)');
  assert.equal(await linuxGpuNote(FFU_REPO, seen(ALL), true), undefined);
  assert.equal(await linuxGpuNote(GAME_REPO, seen({ editmode: 'success' }), true), undefined);
});

test('w11800: present and green, present and red: main\'s state has no line', async (t) => {
  const f = history(t);
  f.batch(1, '07', 'success', ALL);
  let sb = await f.scoreboard();
  assert.deepEqual(sb.mainRun, { runId: 1, green: true, completedAt: at('07:50') });
  assert.match(formatScoreboardText(sb), /^Now: main's newest full run: green \(run 1, finished 2026-12-28 07:50Z\)$/m);
  f.batch(2, '08', 'failure', LINUX_RED, { linuxFails: ['ffu-render/gpu::a'] });
  sb = await f.scoreboard();
  assert.deepEqual(sb.mainRun, { runId: 2, green: false, completedAt: at('08:50') });
});

test('w11800: absent: green or red stays, with the line beside it on the scoreboard and ci_breaks, and no break is made of it', async (t) => {
  const f = history(t);
  f.batch(1, '07', 'success', ALL);
  f.batch(2, '08', 'failure', LINUX_RED, { linuxFails: ['ffu-render/gpu::a'] });
  // Finished later, but cancelled: neither main's state nor a finished check (Linux).
  f.batch(3, '09', 'cancelled', { ...ALL, 'check (Linux)': 'cancelled' });
  f.batch(4, '10', 'success', OFFLINE);
  const sb = await f.scoreboard();
  assert.deepEqual(sb.mainRun, { runId: 4, green: true, completedAt: at('10:50'), linuxGpu: { state: 'not-run', offline: true, since: at('08:40') } });
  assert.ok(formatScoreboardText(sb).includes(`green (run 4, finished 2026-12-28 10:50Z). ${LINE}\n`));
  assert.ok((await queryTestHistory(f.h, { query: 'ci_breaks' }, NOW)).includes(`green (run 4, finished 2026-12-28 10:50Z). ${LINE}\n`));
  f.batch(5, '11', 'failure', { ...OFFLINE, 'check (Windows)': 'failure' }, { windowsFails: ['ffu/w::b'] });
  const red = await f.scoreboard();
  assert.equal(red.mainRun?.green, false);
  assert.ok(formatScoreboardText(red).includes(`red (run 5, finished 2026-12-28 11:50Z). ${LINE}\n`));
  assert.deepEqual((await f.breaks()).map((b) => b.test).sort(), ['ffu-render/gpu::a', 'ffu/w::b']);
});

test('w11800: another repo gets no such line', async (t) => {
  const f = history(t);
  f.batch(1, '07', 'success', { editmode: 'success' }, { repo: GAME_REPO });
  assert.equal((await f.scoreboard(GAME_REPO)).mainRun, undefined);
});

test('w11800: a run without check (Linux) never repairs what was red only there; the next run that has it does', async (t) => {
  const f = history(t);
  const gpu = 'ffu-render/gpu::a';
  const both = 'ffu/both::c';
  f.batch(1, '06', 'success', ALL);
  f.batch(2, '07', 'failure', { ...LINUX_RED, 'check (Windows)': 'failure' }, { linuxFails: [gpu, both], windowsFails: [both] });
  f.batch(3, '08', 'success', OFFLINE);
  assert.deepEqual((await f.breaks()).map((b) => b.fixedAt), [null], 'the Linux-only test is still broken as far as anyone knows');
  // A red run without the job is no proof either, whatever its other legs ran.
  f.batch(4, '09', 'failure', { ...OFFLINE, 'check (Windows)': 'failure' }, { windowsFails: ['ffu/w::b'] });
  assert.equal((await f.breaks())[0]!.fixedAt, null);
  f.batch(5, '10', 'success', ALL);
  assert.deepEqual((await f.breaks()).map((b) => b.fixedAt), [at('10:50'), at('10:50')]);
});

test('w11800: a check (Linux) that failed with no test named is not repaired by a run without it, and one red on Windows too is', async (t) => {
  const f = history(t);
  f.batch(1, '06', 'success', ALL);
  f.batch(2, '07', 'failure', LINUX_RED);
  f.batch(3, '08', 'success', OFFLINE);
  assert.deepEqual((await f.breaks()).map((b) => b.fixedAt), [null]);
  const g = history(t);
  g.batch(1, '06', 'success', ALL);
  g.batch(2, '07', 'failure', { ...LINUX_RED, 'check (Windows)': 'failure' });
  g.batch(3, '08', 'success', OFFLINE);
  assert.deepEqual((await g.breaks()).map((b) => b.fixedAt), [at('08:50')]);
});
