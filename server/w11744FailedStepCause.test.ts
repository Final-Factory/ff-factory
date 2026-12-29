// w11744: a failed job's cause is read from the step that failed, never from what a passing test or a passing step printed.
// The log below has the shape of ffu main run 52169923389, job "test (Windows)" (161322399540), cut to the lines that matter.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { causeLines, tempLeakIn, tempLeakText } from '../shared/ciLog.ts';
import { notThisPrs, verdictLines } from '../shared/ciVerdict.ts';
import { checkFlakyRerun, classifyMachineFailure, resourceFault, tempLeakOf, type RerunReader } from './rerunGuard.ts';
import { CiMetricsCollector } from './ciMetricsCollect.ts';
import { deriveMainBreaks } from './mainBreaks.ts';
import { FFU_REPO, GAME_REPO, TestHistory } from './testHistory.ts';

const T = (s: string, l: string) => `2026-12-27T${s}Z ${l}`;
const FP = '##[error]fp-math on windows/x86_64 (ffu-lothlaptop-1) at 1 threads differs from golden/crosscheck/fp-math.csv at tick 0: 1e13466e5227c3ed where 0e13466e5227c3ed was expected (no part differs: only the total)';
const GPU = 'ffu: the GPU is out of memory (Out of Memory)';
const DIR = String.raw`V:\ffw\ffu-runners\ffu-lothlaptop-1\_work\_temp`;
const BUILD = [T('20:53:37.6509495', '##[group]Run tools/ci-runners/build_gate.sh cargo test --no-run'), T('21:07:13.0000000', 'Finished `test` profile')];
const PLANTED = [
  T('21:27:31.9576508', 'running 2 tests'),
  T('21:27:31.9577037', 'test determinism::deliberately_wrong_golden_hash_fails_crosscheck_binary ... ok <0.051s>'),
  T('21:27:31.9579849', 'test determinism::the_quick_scenarios_match_under_adversarial_job_orders ... ok <4.617s>'),
  T('21:27:31.9584683', FP),
  T('21:27:31.9592729', 'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 230 filtered out; finished in 4.62s'),
];
const LEAK = [
  T('21:33:21.7947848', `temp leak check: the command left 1 entries in its temp folder ${DIR}/ffu-leak-check.Oe3E1Y:`),
  T('21:33:21.8393890', `${DIR}/ffu-leak-check.Oe3E1Y/ffu-save-unreadable-KPoVyM`),
  T('21:33:21.8396750', 'Make each scratch folder or file with ffu_testdir::tempdir or ffu_testdir::builder(), so it goes when its test ends.'),
];
const EXIT = T('21:33:21.8446174', '##[error]Process completed with exit code 1.');
const TESTS = (...body: string[]) => [T('21:07:14.7521692', '##[group]Run rm -rf crosscheck-out'), ...body, EXIT];
const GOLDEN = [
  T('21:33:25.6203291', '##[group]Run mkdir -p warp-captures && ./tools/check_temp_leaks.sh python3 tools/ci-runners/warp_tests.py'),
  T('21:40:14.6000000', 'running 1 test'),
  T('21:40:14.6010380', GPU),
  T('21:40:14.6010599', 'test mesh::tests::a_frame_after_the_gpu_ran_out_of_memory_is_an_error ... ok'),
  T('21:40:14.6010700', 'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s'),
];
const LOG = [...BUILD, ...TESTS(...PLANTED, ...LEAK), ...GOLDEN].join('\r\n');
const STEPS = [
  { name: 'Run tools/ci-runners/build_gate.sh cargo test', status: 'completed', conclusion: 'success', startedAt: '2026-12-27T20:53:37Z', completedAt: '2026-12-27T21:07:14Z' },
  { name: 'Run rm -rf crosscheck-out', status: 'completed', conclusion: 'failure', startedAt: '2026-12-27T21:07:14Z', completedAt: '2026-12-27T21:33:21Z' },
  { name: 'renderer golden images on WARP', status: 'completed', conclusion: 'success', startedAt: '2026-12-27T21:33:25Z', completedAt: '2026-12-27T21:40:14Z' },
];
const job = { conclusion: 'failure', steps: STEPS };
const SAID = 'temp leak check: 1 entry left behind: ffu-save-unreadable-KPoVyM';

test('w11744: the temp leak check is named, not the graphics memory line or the planted golden difference', () => {
  assert.equal(classifyMachineFailure(job, LOG), undefined);
  assert.equal(classifyMachineFailure({ conclusion: 'failure' }, LOG), undefined, 'also when the job does not say which step failed');
  assert.equal(tempLeakText(tempLeakOf(LOG, STEPS)!), SAID);
  assert.deepEqual(verdictLines(LOG), [SAID]);
  assert.equal(notThisPrs(LOG), undefined);
});

test('w11744: the passing test printing it in the failed step itself is no cause either', () => {
  const log = [...BUILD, ...TESTS(...GOLDEN.slice(1))].join('\n');
  assert.equal(classifyMachineFailure(job, log), undefined);
  assert.deepEqual(verdictLines(log), []);
  // A program that died later never says "test result": the line stands right before the passing test's own.
  const died = [...BUILD, ...TESTS(...GOLDEN.slice(1, 4))].join('\n');
  assert.equal(classifyMachineFailure(job, died), undefined);
});

test('w11744: a true graphics memory failure is still recognised', () => {
  const log = [...BUILD, ...TESTS(...PLANTED, T('21:30:00.0000000', 'running 2 tests'), T('21:30:01.0000000', 'test mesh::tests::a ... ok'), T('21:30:02.0000000', GPU))].join('\n');
  for (const j of [job, { conclusion: 'failure' }]) assert.deepEqual(classifyMachineFailure(j, log), { kind: 'resource', reason: GPU, runnerDied: false });
});

test('w11744: a true resource fault under the temp leak check is still the cause', () => {
  const log = [...BUILD, ...TESTS(T('21:20:00.0000000', 'error: linking with `rust-lld.exe` failed'), T('21:20:00.1000000', '  = note: LLVM ERROR: out of memory'), ...LEAK)].join('\n');
  assert.match(resourceFault(log, STEPS)!, /LLVM ERROR: out of memory/);
  const benign = [...BUILD, ...TESTS(T('21:20:00.0000000', 'cache: No space left on device, going on without it'), ...LEAK)].join('\n');
  assert.equal(resourceFault(benign, STEPS), undefined, 'only the leak check failed');
});

test('w11744: a real golden difference is still named', () => {
  const failed = PLANTED.map((l) => l.replace('test result: ok. 2 passed; 0 failed', 'test result: FAILED. 1 passed; 1 failed').replace('orders ... ok', 'orders ... FAILED'));
  const said = verdictLines([...BUILD, ...TESTS(...failed), ...GOLDEN].join('\n'));
  assert.ok(said.includes(FP.replace('##[error]', '')), said.join('\n'));
  const bare = verdictLines([...BUILD, ...TESTS(T('21:20:00.0000000', FP))].join('\n'));
  assert.deepEqual(bare, [FP.replace('##[error]', '')], 'printed by a step that is no test program');
});

test('w11744: the job\'s own step times win over a marker of a step that was allowed to fail', () => {
  const allowed = [T('20:50:00.0000000', '##[group]Run ./optional.sh'), T('20:50:01.0000000', 'No space left on device'), T('20:50:02.0000000', '##[error]Process completed with exit code 1.')];
  const log = [...allowed, ...BUILD, ...TESTS('plain'), ...GOLDEN].join('\n');
  assert.equal(resourceFault(log, STEPS), undefined);
  assert.ok(!causeLines(log, STEPS).some((l) => l.includes('optional.sh')));
});

test('w11744: leftovers are named without their folder, and many are cut short', () => {
  const k = tempLeakIn(['temp leak check: the command left 7 entries in its temp folder /tmp/ffu-leak-check.ab:', ...'abcdefg'.split('').map((x) => `  ffu-${x}`), 'Make each scratch folder'])!;
  assert.equal(k.entries.length, 7);
  assert.equal(tempLeakText(k), 'temp leak check: 7 entries left behind: ffu-a, ffu-b, ffu-c, ffu-d, ffu-e and 2 more');
});

test('w11744: the rerun guard refuses the leak by name', async () => {
  const reader: RerunReader = {
    jobs: () => [{ id: 1, name: 'test (Windows)', conclusion: 'failure', steps: STEPS, run_attempt: 1 }],
    annotations: () => [],
    log: () => LOG,
  };
  const no = await checkFlakyRerun('gh run rerun 52169923389 --failed -R Final-Factory/ffu', { reader });
  assert.match(no ?? '', /^Refused \(w3784\).*ffu-save-unreadable-KPoVyM/);
});

test('w11744: a machine kill kept from the planted line is forgotten once, other kills stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11744-'));
  try {
    const file = path.join(dir, 'h.db');
    new TestHistory({ dataDir: dir, file }).close();
    const db = new DatabaseSync(file);
    const add = (id: number, kill: string) =>
      db.prepare("INSERT INTO ci_runs (repo, run_id, attempt, workflow, event, reason, status, conclusion, created_at, recorded, machine_kill) VALUES ('r', ?, 1, 'ci.yml', 'push', 'main-batch', 'completed', 'failure', '2026-12-27', '2026-12-27', ?)").run(id, kill);
    const EXIT137 = 'exit-137: ##[error]Process completed with exit code 137.';
    add(1, `resource: ${GPU}`);
    add(2, EXIT137);
    db.exec('ALTER TABLE ci_runs DROP COLUMN temp_leak');
    const rows = () => db.prepare('SELECT machine_kill AS k, temp_leak AS l FROM ci_runs ORDER BY run_id').all().map((r) => ({ ...r }));
    const h = new TestHistory({ dataDir: dir, file });
    assert.deepEqual(rows(), [{ k: null, l: null }, { k: EXIT137, l: null }]);
    h.noteTempLeak('r', 1, 1, SAID);
    h.noteMachineKill('r', 1, 1, `resource: ${GPU}`);
    h.close();
    new TestHistory({ dataDir: dir, file }).close();
    assert.deepEqual(rows()[0], { k: `resource: ${GPU}`, l: SAID }, 'a true one read later is kept');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11744: the collector stores the leak, not a machine kill, and the break is called by it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11744-'));
  const h = new TestHistory({ dataDir: dir });
  try {
    const at = '2026-12-27T20:50:00Z';
    h.setMeta(`ci_metrics_pr_backfill_done:${FFU_REPO}`, at);
    const collector = new CiMetricsCollector({
      cfg: { dataDir: '', testHistory: { enabled: true, repo: GAME_REPO, ffuRepo: FFU_REPO } },
      history: h,
      now: () => Date.parse('2026-12-27T23:00:00Z'),
      backfillDays: 2,
      gh: {
        runs: async (repo, { page, created }) =>
          repo === FFU_REPO && page === 1 && !created
            ? [{ id: 52169923389, runAttempt: 1, workflow: 'ci.yml', name: null, event: 'push', branch: 'main', sha: 'b7237c0a1'.padEnd(40, '0'), pr: null, status: 'completed', conclusion: 'failure', createdAt: at, startedAt: null, updatedAt: null, commitMessage: null, url: null }]
            : [],
        jobs: async () => [{ id: 161322399540, name: 'test (Windows)', status: 'completed', conclusion: 'failure', runnerName: null, createdAt: at, startedAt: at, completedAt: at, steps: [] }],
        prs: async () => [],
        jobLog: async () => LOG,
      },
    });
    await collector.look();
    const row = h.all('SELECT machine_kill, compile_error, temp_leak FROM ci_runs WHERE run_id = 52169923389')[0]!;
    assert.deepEqual({ ...row }, { machine_kill: '', compile_error: '', temp_leak: SAID });
    const { breaks } = await deriveMainBreaks(h, FFU_REPO, '2026-12-27T00:00:00Z', '2026-12-28T00:00:00Z');
    assert.equal(breaks.length, 1);
    assert.equal(breaks[0]!.cause, 'gate-missed');
    assert.equal(breaks[0]!.test, SAID);
  } finally {
    await h.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
