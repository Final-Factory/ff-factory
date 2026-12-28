// w11155: what class a main break gets when no culprit is established, and when the culprit's gate ran the test on another OS.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyBreakCause, deriveMainBreaks } from './mainBreaks.ts';
import { FFU_REPO, labelFailures, TestHistory } from './testHistory.ts';

const LIMITED = 'ffu-lint/tools::limited_checks';
const HEAD = 3409;
const CULPRIT = 3403;
const shaOf = (n: number) => String(n).padStart(40, '0');
const at = (hhmm: string) => `2026-12-24T${hhmm}:00.000Z`;

interface Leg {
  mode: string;
  failed?: string[];
  passed?: string[];
  skipped?: string[];
}

/** The 2026-12-24 ffu break as recorded: #3403 merged 13:22, #3409 at the head of the batch that went red at 16:24. */
async function classOf(o: {
  red: Leg[];
  /** The legs of the last green gates of the culprit and of the head merge. */
  gate?: Leg[];
  headGate?: Leg[];
  /** Tests the red run's runner saw fail again alone. */
  alone?: string[];
  verdict?: string;
  verdictPr?: number;
  /** A pull request that blames the culprit merges only after main went green. */
  lateBlame?: boolean;
  /** The later gates' runs do not say whose they are: GitHub can leave it out. */
  laterNoPr?: boolean;
  fixNamesCulprit?: boolean;
  /** Pull request gates after the merge, on their own branches. */
  later?: Leg[];
  laterAt?: string;
  /** Whose gate that is; default an innocent pull request's. */
  laterPr?: number;
  /** When that branch passed the test again, its diff unchanged. */
  laterPass?: { created: string; done: string };
  /** Run the automatic labeller; label every failure `fp`, by hand; or label those of one leg. */
  label?: 'auto' | 'by hand' | { mode: string };
  /** A test whose failures a person labelled `fp`. */
  handFp?: string;
  /** A second red main run, before the fix, and the tests it saw fail again alone. */
  second?: { red: Leg[]; alone?: string[] };
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11155-'));
  const h = new TestHistory({ dataDir: dir, now: () => Date.parse(at('23:00')) });
  let key = 0;
  const ciRun = (runId: number, reason: 'main-batch' | 'pr-gate', pr: number, created: string, done: string, conclusion: string, legs: Leg[]) => {
    h.addCiRuns([
      {
        repo: FFU_REPO, runId, attempt: 1, workflow: 'ci.yml', name: null, event: 'push', reason, branch: 'b', sha: shaOf(pr), pr: reason === 'pr-gate' ? pr : null,
        request: null, status: 'completed', conclusion, createdAt: created, startedAt: created, completedAt: done, queueS: 0, runS: 60, runnerS: 60, greenKey: null,
        url: null, jobs: [],
      },
    ]);
    for (const leg of legs) {
      h.addRun(
        {
          source: reason === 'pr-gate' ? 'pr-gate' : 'master-batch', key: `leg${++key}`, repo: FFU_REPO, ciRun: runId, attempt: 1, sha: shaOf(pr), mode: leg.mode,
          started: created, finished: done, branch: reason === 'pr-gate' ? `b${pr}` : 'main', ...(reason === 'pr-gate' && !(o.laterNoPr && (runId === 5 || runId === 8)) ? { pr } : {}),
        },
        [
          ...(leg.failed ?? []).map((name) => ({ name, outcome: 'fail' as const, ms: 1 })),
          ...(leg.passed ?? []).map((name) => ({ name, outcome: 'pass' as const, ms: 1 })),
          ...(leg.skipped ?? []).map((name) => ({ name, outcome: 'skip' as const, ms: 0 })),
          ...Array.from({ length: 100 }, (_, i) => ({ name: `ffu/ok::t${i}`, outcome: 'pass' as const, ms: 1 })),
        ],
      );
    }
  };
  const merged = (pr: number, mergedAt: string, blames: object = { prs: [], tests: [], compile: false }) =>
    h.addCiPrs([
      {
        repo: FFU_REPO, pr, title: `PR ${pr}`, branch: `b${pr}`, base: 'main', headSha: null, mergeSha: shaOf(pr), request: null, author: 'x', state: 'merged',
        createdAt: mergedAt, mergedAt, closedAt: mergedAt, updatedAt: mergedAt, blames: JSON.stringify(blames),
      },
    ]);
  try {
    ciRun(1, 'main-batch', 3000, at('12:00'), at('12:50'), 'success', [{ mode: 'test-Windows' }]);
    merged(3395, at('13:20')); // makes the culprit's gate stale
    merged(CULPRIT, at('13:22'));
    merged(3421, at('15:51')); // and the head's
    merged(HEAD, at('16:07'));
    if (o.gate) ciRun(2, 'pr-gate', CULPRIT, at('12:59'), at('13:19'), 'success', o.gate);
    if (o.headGate) ciRun(3, 'pr-gate', HEAD, at('15:20'), at('15:50'), 'success', o.headGate);
    ciRun(4, 'main-batch', HEAD, at('16:24'), at('17:45'), 'failure', o.red);
    if (o.alone) h.noteReruns(FFU_REPO, 4, 1, JSON.stringify({ passed: {}, failed: o.alone }));
    if (o.verdict) h.noteMainVerdict(FFU_REPO, { tip: shaOf(HEAD), verdict: o.verdict, pr: o.verdictPr });
    if (o.later) ciRun(5, 'pr-gate', o.laterPr ?? 3447, o.laterAt ?? at('17:00'), o.laterAt ? at('21:00') : at('17:20'), 'failure', o.later);
    if (o.second) ciRun(7, 'main-batch', 3450, at('18:30'), at('19:10'), 'failure', o.second.red);
    if (o.second?.alone) h.noteReruns(FFU_REPO, 7, 1, JSON.stringify({ passed: {}, failed: o.second.alone }));
    if (o.laterPass) ciRun(8, 'pr-gate', o.laterPr ?? 3447, o.laterPass.created, o.laterPass.done, 'success', on('gate-Linux'));
    if (o.handFp) for (const f of h.all('SELECT f.id FROM failures f JOIN tests t ON t.id = f.test_id WHERE t.name = ?', o.handFp)) h.label(Number(f.id), 'fp', 'a flake', 'worker:x');
    if (o.label === 'auto') assert.ok((await labelFailures(h, async () => ({ files: [], mainMoved: false }))) > 0);
    else if (o.label) {
      const mode = o.label === 'by hand' ? '%' : o.label.mode;
      const ids = h.all('SELECT f.id FROM failures f JOIN runs r ON r.id = f.run_id WHERE r.mode LIKE ?', mode);
      assert.ok(ids.length > 0);
      for (const f of ids) assert.ok(h.label(Number(f.id), 'fp', 'a flake', 'worker:x'));
    }
    if (o.lateBlame) merged(3490, at('22:30'), { prs: [CULPRIT], tests: [], compile: false });
    if (o.fixNamesCulprit) merged(3480, at('19:30'), { prs: [CULPRIT], tests: ['limited_checks'], compile: false });
    ciRun(6, 'main-batch', 3480, at('20:00'), at('21:00'), 'success', [{ mode: 'test-Windows', passed: [LIMITED] }]);
    const { breaks } = await deriveMainBreaks(h, FFU_REPO, at('00:00'), at('23:00'), async (sql, ...args) => {
      for (const step of h.all(`EXPLAIN QUERY PLAN ${sql}`, ...args)) assert.doesNotMatch(String(step.detail), /^SCAN /, sql);
      return h.all(sql, ...args);
    });
    assert.equal(breaks.length, 1);
    return { cause: breaks[0]!.cause, pr: breaks[0]!.pr };
  } finally {
    h.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const redOnWindows: Leg[] = [{ mode: 'test-Windows', failed: [LIMITED] }];
const on = (mode: string): Leg[] => [{ mode, passed: [LIMITED] }];

test('no culprit established: the stale green gate of the merge at the head of the batch does not make it a clash', async () => {
  assert.deepEqual(await classOf({ red: redOnWindows, headGate: on('gate-Windows') }), { cause: 'gate-missed', pr: null });
});

test('the limited_checks row as recorded: "not reproduced" elsewhere does not make a test flaky that failed again alone', async () => {
  const row = { red: redOnWindows, headGate: on('gate-Linux'), gate: on('gate-linux-Linux'), verdict: 'not reproduced' };
  assert.deepEqual(await classOf({ ...row, alone: [LIMITED] }), { cause: 'gate-missed', pr: null });
  // Without a failure alone the culprit job's word stands.
  assert.equal((await classOf(row)).cause, 'flaky');
  assert.equal((await classOf({ ...row, alone: ['ffu-sim/other::test'] })).cause, 'flaky');
});

test('a culprit whose gate ran the test only on another OS: the gate did not run the test', async () => {
  const named = { red: redOnWindows, fixNamesCulprit: true };
  assert.deepEqual(await classOf({ ...named, gate: on('gate-linux-Linux') }), { cause: 'gate-missed', pr: CULPRIT });
  // A failure there before the merge, or a pass there after it, changes nothing.
  assert.equal((await classOf({ ...named, gate: on('gate-linux-Linux'), later: on('gate-Linux') })).cause, 'gate-missed');
  assert.equal((await classOf({ ...named, gate: on('gate-linux-Linux'), later: [{ mode: 'gate-Linux', failed: [LIMITED] }], laterAt: at('10:00') })).cause, 'gate-missed');
});

test('a real clash stays a clash', async () => {
  const named = { red: redOnWindows, fixNamesCulprit: true };
  const clash = { cause: 'merge-clash', pr: CULPRIT };
  // Its gate ran the test green on the OS main is red on, there alone or there too.
  assert.deepEqual(await classOf({ ...named, gate: on('gate-Windows') }), clash);
  assert.deepEqual(await classOf({ ...named, gate: [...on('gate-linux-Linux'), ...on('gate-Windows')] }), clash);
  // Red on main on both.
  assert.deepEqual(await classOf({ ...named, gate: on('gate-Linux'), red: [...redOnWindows, { mode: 'check-oracle-Linux', failed: [LIMITED] }] }), clash);
  // Main runs it on Windows only, but it fails on the gate's OS too since the merge.
  assert.deepEqual(await classOf({ ...named, gate: on('gate-Linux'), later: [{ mode: 'gate-Linux', failed: [LIMITED] }] }), clash);
  // A leg that names no OS proves nothing.
  assert.deepEqual(await classOf({ ...named, gate: on('gate') }), clash);
  assert.deepEqual(await classOf({ ...named, gate: on('gate-Linux'), red: [{ mode: 'test', failed: [LIMITED] }] }), clash);
});

test('the automatic fp label of a "not reproduced" run does not make a test flaky that failed again alone; a label set by hand does', async () => {
  const row = { red: redOnWindows, headGate: on('gate-Linux'), verdict: 'not reproduced' };
  assert.equal((await classOf({ ...row, alone: [LIMITED], label: 'auto' })).cause, 'gate-missed');
  assert.equal((await classOf({ ...row, label: 'auto' })).cause, 'flaky');
  assert.equal((await classOf({ ...row, alone: [LIMITED], label: 'by hand' })).cause, 'flaky');
});

test('a failure alone in a later red run of the break counts too', async () => {
  const row = { red: redOnWindows, verdict: 'not reproduced' };
  assert.equal((await classOf({ ...row, second: { red: redOnWindows, alone: [LIMITED] } })).cause, 'gate-missed');
});

test('a false positive on an OS is no failure there, and a skipped test did not run', async () => {
  const named = { red: redOnWindows, fixNamesCulprit: true };
  const linuxFail = { mode: 'gate-Linux', failed: [LIMITED] };
  assert.equal((await classOf({ ...named, gate: on('gate-linux-Linux'), later: [linuxFail], label: { mode: 'gate-Linux' } })).cause, 'gate-missed');
  const both = [...redOnWindows, { mode: 'check-oracle-Linux', failed: [LIMITED] }];
  assert.equal((await classOf({ ...named, gate: on('gate-linux-Linux'), red: both, label: { mode: 'check-oracle-Linux' } })).cause, 'gate-missed');
  assert.equal((await classOf({ ...named, gate: [{ mode: 'gate-Windows', skipped: [LIMITED] }] })).cause, 'gate-missed');
});

test('a build step that failed with no test to name is a clash with or without a culprit; a killed machine is not', () => {
  const noGate = { culpritPrGateRanTest: null, culpritPrHadGreenGate: false, culpritPrGateStale: false };
  const build = { failedTests: [], failedSteps: [{ category: 'compile', name: 'clippy' }], jobConclusions: ['failure'], ...noGate };
  assert.equal(classifyBreakCause(build), 'merge-clash');
  assert.equal(classifyBreakCause({ ...build, machineKill: true }), 'infrastructure');
  assert.equal(classifyBreakCause({ ...build, failedTests: [{ name: LIMITED, label: null }] }), 'gate-missed');
});

test('a later gate red on the gate\'s OS only until main was fixed is no flake, whatever the labeller says; one that passed while main was broken is', async () => {
  const named = { red: redOnWindows, fixNamesCulprit: true, gate: on('gate-linux-Linux'), later: [{ mode: 'gate-Linux', failed: [LIMITED] }], label: 'auto' as const };
  assert.equal((await classOf({ ...named, laterPass: { created: at('21:30'), done: at('22:00') } })).cause, 'merge-clash');
  assert.equal((await classOf({ ...named, laterPass: { created: at('19:05'), done: at('19:20') } })).cause, 'gate-missed');
  // Fixed is when the fix merged (19:30), not when the next batch began (20:00).
  assert.equal((await classOf({ ...named, laterPass: { created: at('19:32'), done: at('19:52') } })).cause, 'merge-clash');
  // The fix's own gate, red and then green before it merged, is no flake either.
  assert.equal((await classOf({ ...named, laterPr: 3480, laterPass: { created: at('19:05'), done: at('19:20') } })).cause, 'merge-clash');
  // With no known fix, a pass before the last red batch began is a flake, one after it is not.
  const byVerdict = { ...named, fixNamesCulprit: false, verdict: 'named', verdictPr: CULPRIT };
  assert.equal((await classOf({ ...byVerdict, laterPass: { created: at('17:45'), done: at('18:10') }, second: { red: redOnWindows } })).cause, 'gate-missed');
  assert.equal((await classOf({ ...byVerdict, laterPass: { created: at('19:32'), done: at('19:52') }, second: { red: redOnWindows } })).cause, 'merge-clash');
  // A pull request that blames the culprit after main went green did not repair it.
  assert.equal((await classOf({ ...byVerdict, lateBlame: true, laterPass: { created: at('21:30'), done: at('22:00') } })).cause, 'merge-clash');
  // The fix's own branch is known by its name when the run names no pull request.
  assert.equal((await classOf({ ...named, laterPr: 3480, laterNoPr: true, laterPass: { created: at('19:05'), done: at('19:20') } })).cause, 'merge-clash');
  // Another test of the break that stays red longer does not keep this one broken.
  const other = 'ffu-sim/other::stays_red';
  const redBoth = [{ mode: 'test-Windows', failed: [LIMITED, other] }];
  assert.equal((await classOf({ ...byVerdict, red: redBoth, second: { red: [{ mode: 'test-Windows', failed: [other], passed: [LIMITED] }] }, handFp: other, laterPass: { created: at('17:50'), done: at('18:10') } })).cause, 'merge-clash');
  // A failure there after main was fixed is another matter.
  assert.equal((await classOf({ ...named, label: undefined, laterAt: at('20:30') })).cause, 'gate-missed');
});

test('a build step that ran out of time is not main failing to compile', () => {
  const gate = { culpritPrGateRanTest: null, culpritPrHadGreenGate: false, culpritPrGateStale: false };
  assert.equal(classifyBreakCause({ failedTests: [], failedSteps: [{ category: 'compile', name: 'clippy' }], jobConclusions: ['timed_out'], ...gate }), 'gate-missed');
});
