import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FFU_REPO, GAME_REPO, TEST_HISTORY_FILE, TestHistory, classOf, ffuMainLabel, labelFailures, ownSourceIn, pathKind, readyQuery, repoNamed, type TestCase } from './testHistory.ts';
import { FFU_ARTIFACT_PREFIX, TestHistoryCi, ffuSourceOf, type ArtifactRef, type TestHistoryGh } from './testHistoryCi.ts';
import { findMisses } from './gateTuning.ts';
import { tmpDir } from './testTmp.ts';

// w7904: FFU's (Final-Factory/ffu) Rust tests in the per-test history beside the game repo's (docs/test-history.md).

const TIP1 = '1'.repeat(40);
const TIP2 = '2'.repeat(40);
const T0 = Date.parse('2026-12-01T12:00:00Z');
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const opened: TestHistory[] = [];
const history = (now = T0 + 3 * 86_400_000, dataDir = tmpDir('test-history-ffu-')) => {
  const h = new TestHistory({ dataDir, now: () => now });
  opened.push(h);
  return h;
};
after(() => {
  for (const h of opened) {
    try {
      h.close();
    } catch {
      // closed by its test
    }
  }
});
const tc = (name: string, outcome: TestCase['outcome'], ms = 10): TestCase => ({ name, outcome, ms });
const labelOf = (h: TestHistory, name: string) => h.all('SELECT f.label, f.reason FROM failures f JOIN tests t ON t.id = f.test_id WHERE t.name = ? ORDER BY f.id', name);

test('w7904: Rust names, paths and repositories', () => {
  assert.equal(classOf('ffu-sim/ffu_sim::belt::tests::moves'), 'ffu-sim/ffu_sim::belt::tests');
  assert.equal(classOf('A.B.C'), 'A.B');
  assert.equal(classOf('Ns.T.Case("a::b")'), 'Ns.T', 'a game case whose argument holds :: stays a game name');
  assert.deepEqual(ownSourceIn('Ns.PanelTest.Case("a::b")', ['Assets/Tests/PanelTest.cs']), ['Assets/Tests/PanelTest.cs']);
  assert.equal(pathKind('crates/ffu-sim/src/belt.rs'), 'game');
  assert.equal(pathKind('crates/ffu-sim/tests/belts.rs'), 'test');
  assert.equal(pathKind('crates/ffu-sim/src/belt/tests.rs'), 'test');
  assert.equal(pathKind('Cargo.lock'), 'game');
  assert.equal(pathKind('art/ff1/vfx/shaders/VfxImpact.shader'), 'game', 'include_str! into the engine');
  assert.equal(pathKind('looks/ffu.look'), 'game');
  assert.equal(pathKind('golden/hashcheck.txt'), 'test', 'an expected output');
  assert.equal(pathKind('lavapipe-captures/hud.png'), 'test');
  assert.equal(pathKind('crates/ffu-render/golden/marks.png'), 'test', "a crate's re-blessed golden image");
  assert.equal(pathKind('Assets/Scripts/Belt.cs'), 'game', 'the game repo keeps its own rules');
  assert.deepEqual(ownSourceIn('ffu-sim/belts::moves', ['crates/ffu-sim/tests/belts.rs', 'crates/ffu-sim/src/belt.rs']), ['crates/ffu-sim/tests/belts.rs']);
  assert.equal(repoNamed('ffu'), FFU_REPO);
  assert.equal(repoNamed('finalfactory'), GAME_REPO);
  assert.equal(repoNamed(undefined), undefined);
  assert.equal(ffuSourceOf('pull_request', 'feat'), 'pr-gate');
  assert.equal(ffuSourceOf('push', 'main'), 'master-batch');
  assert.equal(ffuSourceOf('workflow_dispatch', 'main'), 'master-batch');
  assert.equal(ffuSourceOf('push', 'v0.3.1'), 'release');
  assert.equal(ffuSourceOf('workflow_dispatch', 'feat'), 'ci-other');
});

test("w7904: the culprit job's verdict labels ffu main's failures", () => {
  assert.equal(ffuMainLabel(undefined), undefined);
  assert.equal(ffuMainLabel({ verdict: 'not reproduced', culprit: null, pr: null, why: '' })?.label, 'fp');
  const d = ffuMainLabel({ verdict: 'reverted', culprit: 'abcdef1234567', pr: 1500, why: 'x' });
  assert.equal(d?.label, 'detect');
  assert.match(d!.reason, /ffu PR #1500/);
  assert.equal(ffuMainLabel({ verdict: 'no culprit', culprit: null, pr: null, why: 'y' })?.label, 'unknown');
});

test('w7904: the CI collector reads ffu artifacts by prefix, labels gate and main failures, and the repo filter splits the queries', async () => {
  const now = T0 + 3600_000;
  const h = history(now);
  // a game repo run, so the filter has something to leave out
  h.addRun({ source: 'pr-gate', key: 'game', repo: GAME_REPO, sha: 'g1', branch: 'x', pr: 3, finished: iso(0) }, [tc('A.T.slowGame', 'pass', 90_000)]);
  const art = (id: number, name: string, runId: number, sha: string, branch: string, minutes: number): ArtifactRef => ({ id, name, created: iso(minutes), expired: false, runId, sha, branch });
  const rec = (tests: TestCase[], finished: number) => JSON.stringify({ version: 1, repo: FFU_REPO, mode: 'parallel', started: iso(finished - 5), finished: iso(finished), machine: 'runner', head: 'x', job: 'gate', tests });
  const lists: ArtifactRef[] = [
    art(14, `${FFU_ARTIFACT_PREFIX}check-Linux-0-1`, 40, TIP2, 'main', 30),
    art(13, `${FFU_ARTIFACT_PREFIX}check-Linux-0-1`, 30, TIP1, 'main', 20),
    art(12, `${FFU_ARTIFACT_PREFIX}gate-Linux-0-1`, 20, 'bbb', 'feat', 10),
    art(99, 'crosscheck-linux', 25, 'bbb', 'feat', 10),
    art(11, `${FFU_ARTIFACT_PREFIX}gate-Linux-0-1`, 10, 'aaa', 'feat', 0),
  ];
  const files: Record<number, string> = {
    10: rec([tc('ffu-sim/ffu_sim::belt::tests::moves', 'fail', 40), tc('ffu-sim/ffu_sim::big::slow', 'pass', 70_000)], 0),
    20: rec([tc('ffu-sim/ffu_sim::belt::tests::moves', 'pass', 40), tc('ffu-sim/ffu_sim::big::slow', 'pass', 71_000)], 10),
    30: rec([tc('ffu-net/net::flaky', 'fail', 5), tc('ffu-sim/ffu_sim::big::slow', 'pass', 72_000)], 20),
    40: rec([tc('ffu-net/net::broke', 'fail', 5)], 30),
  };
  let downloads = 0;
  const gh: TestHistoryGh = {
    artifacts: async (repo, name, page) => (repo === FFU_REPO && name === '' && page === 1 ? lists : []),
    run: async (_repo, runId) => ({ event: runId >= 30 ? 'push' : 'pull_request', attempt: 1, prs: runId >= 30 ? [] : [1501], url: `u${runId}`, status: 'completed' }),
    download: async (_repo, runId, _name, dir) => {
      downloads++;
      fs.writeFileSync(path.join(dir, `r${runId}.json`), files[runId] ?? '');
    },
    // between the gate's heads only a test file changed: the failure was the test's own
    diff: async (_repo, sha) => new Map(sha === 'aaa' ? [['crates/ffu-sim/src/belt/tests.rs', '1']] : [['crates/ffu-sim/src/belt/tests.rs', '2']]),
  };
  h.noteMainVerdict(FFU_REPO, { tip: TIP1, verdict: 'not reproduced', why: 'passed on a re-run' });
  h.noteMainVerdict(FFU_REPO, { tip: TIP2, verdict: 'named', culprit: 'cafe00112233', pr: 1499, why: 'bisected' });
  const ci = new TestHistoryCi({ cfg: { dataDir: tmpDir('test-history-ffu-ci-') }, history: h, gh, now: () => now });
  const got = await ci.look();
  assert.equal(got?.ingested, 4, 'the four ffu-test-results artifacts, not the crosscheck one');
  assert.equal(downloads, 4);
  assert.equal(labelOf(h, 'ffu-sim/ffu_sim::belt::tests::moves')[0]!.label, 'fp');
  assert.equal(labelOf(h, 'ffu-net/net::flaky')[0]!.label, 'fp');
  assert.equal(labelOf(h, 'ffu-net/net::broke')[0]!.label, 'detect');
  assert.deepEqual(h.all("SELECT DISTINCT repo FROM tests WHERE name LIKE 'ffu-%'").map((r) => r.repo), [FFU_REPO]);
  assert.equal(h.all("SELECT count(*) AS n FROM runs WHERE repo = ? AND source = 'pr-gate' AND pr = 1501 AND mode = 'gate-Linux'", FFU_REPO)[0]!.n, 2);

  const slow = (await readyQuery(h, { query: 'slowest', repo: 'ffu', limit: 5 }, now)).rows;
  assert.equal(slow[0]!.test, 'ffu-sim/ffu_sim::big::slow');
  assert.ok(slow.every((r) => String(r.test).startsWith('ffu-')), JSON.stringify(slow));
  const game = (await readyQuery(h, { query: 'slowest', repo: 'FinalFactory', limit: 5 }, now)).rows;
  assert.deepEqual(game.map((r) => r.test), ['A.T.slowGame']);
  const fp = (await readyQuery(h, { query: 'false_positives', repo: 'ffu' }, now)).rows.map((r) => r.test).sort();
  assert.deepEqual(fp, ['ffu-net/net::flaky', 'ffu-sim/ffu_sim::belt::tests::moves']);
  const summary = (await readyQuery(h, { query: 'summary', repo: 'ffu' }, now)).rows;
  assert.ok(summary.length && summary.every((r) => r.repo === FFU_REPO), JSON.stringify(summary));
  const sumTitle = (await readyQuery(h, { query: 'summary', repo: 'FinalFactory' }, now)).title;
  assert.match(sumTitle, / 1 tests /, 'the game repo has one test');
  assert.match(sumTitle, /Labels: none yet/, "ffu's labels are not the game repo's"); 
  await assert.rejects(readyQuery(h, { query: 'slowest', repo: 'not a repo!' }, now), /no repository/);
  assert.deepEqual(await ci.look(), { ingested: 0, tests: 0, labelled: 0 });
});

test('w7904: an ffu main failure the culprit job never judged is unknown after a day', async () => {
  const h = history(T0 + 2 * 86_400_000);
  h.addRun({ source: 'master-batch', key: 'm', repo: FFU_REPO, sha: 'tip', branch: 'main', finished: iso(0) }, [tc('p/x::a', 'fail')]);
  await labelFailures(h, async () => [], T0 + 3600_000);
  assert.equal(labelOf(h, 'p/x::a')[0]!.label, null, 'waits for the verdict');
  await labelFailures(h, async () => [], T0 + 2 * 86_400_000);
  assert.equal(labelOf(h, 'p/x::a')[0]!.label, 'unknown');
});

test('w7904: a database made before tests.repo opens with every test the game repo\'s', () => {
  const dir = tmpDir('test-history-ffu-old-');
  const h = history(T0, dir);
  h.addRun({ source: 'local', key: 'l', finished: iso(0) }, [tc('A.T.x', 'pass')]);
  h.close();
  const db = new DatabaseSync(path.join(dir, TEST_HISTORY_FILE));
  db.exec('DROP INDEX tests_repo; ALTER TABLE tests DROP COLUMN repo; DROP TABLE main_verdicts');
  db.close();
  const again = history(T0, dir);
  assert.deepEqual(again.all('SELECT name, repo FROM tests').map((r) => ({ ...r })), [{ name: 'A.T.x', repo: GAME_REPO }]);
  again.noteMainVerdict(FFU_REPO, { tip: TIP1, verdict: 'named', culprit: 'c', pr: 1 });
  assert.equal(again.mainVerdict(FFU_REPO, TIP1)?.pr, 1);
});

test("w7904: gate tuning reads the game repo's tests only", async () => {
  const h = history(T0 + 86_400_000);
  h.addRun({ source: 'master-batch', key: 'f', repo: FFU_REPO, sha: TIP1, branch: 'main', finished: iso(0) }, [tc('p/x::a', 'fail')]);
  h.addRun({ source: 'master-batch', key: 'g', repo: GAME_REPO, sha: 'g', branch: 'master', finished: iso(1) }, [tc('A.T.b', 'fail')]);
  h.applyBatchVerdict(1, { culprits: [{ sha: 'abcdef1234', pr: 5, tests: ['p/x::a'] }] });
  h.applyBatchVerdict(2, { culprits: [{ sha: 'abcdef1234', pr: 6, tests: ['A.T.b'] }] });
  const misses = await findMisses(h, GAME_REPO, async () => undefined, 0);
  assert.deepEqual(misses.map((m) => m.test), ['A.T']);
});

// w8158: a Windows runner kept earlier jobs' records in its upload folder, and later artifacts carried them again.
const dayOf = (h: TestHistory, name: string) =>
  h.all('SELECT d.source, d.runs, d.passes, d.fails FROM test_days d JOIN tests t ON t.id = d.test_id WHERE t.name = ? ORDER BY d.source', name).map((r) => ({ ...r }));
const ffuRun = (artifact: number, file: string, source: 'pr-gate' | 'master-batch' = 'pr-gate', ciFile = true) => ({
  source, key: `gh:${artifact}:${file}`, repo: FFU_REPO, finished: iso(0), mode: 'gate-gpu-Windows', ...(ciFile ? { ciFile: { file, artifact } } : {}),
});
const OLD = [tc('ffu-world/it::world_identity', 'fail'), tc('ffu-world/it::ok', 'pass')];

test('w8158: one ffu record file is one run, whichever artifact carries it and in whatever order they are read', () => {
  const h = history();
  assert.equal(h.addRun(ffuRun(30, 'a.json'), OLD).added, true, 'a later artifact read first');
  assert.equal(h.addRun(ffuRun(40, 'a.json'), OLD).added, false, 'a still later copy is not counted');
  assert.equal(h.addRun(ffuRun(20, 'a.json'), OLD).added, true, 'the artifact that wrote it replaces the later copy');
  assert.equal(h.addRun(ffuRun(30, 'a.json'), OLD).added, false);
  assert.deepEqual(h.all("SELECT key FROM runs").map((r) => r.key), ['gh:20:a.json']);
  assert.equal(labelOf(h, 'ffu-world/it::world_identity').length, 1);
  assert.deepEqual(dayOf(h, 'ffu-world/it::world_identity'), [{ source: 'pr-gate', runs: 1, passes: 0, fails: 1 }]);
  assert.deepEqual(dayOf(h, 'ffu-world/it::ok'), [{ source: 'pr-gate', runs: 1, passes: 1, fails: 0 }]);
});

test('w8158: the copies stored before ci_files are dropped once, the oldest artifact kept, their day counts taken out', () => {
  const h = history();
  h.addRun({ ...ffuRun(10, 'a.json', 'pr-gate', false) }, OLD);
  h.addRun({ ...ffuRun(12, 'a.json', 'master-batch', false) }, OLD);
  h.addRun({ ...ffuRun(11, 'a.json', 'pr-gate', false) }, OLD);
  h.addRun({ ...ffuRun(11, 'b.json', 'pr-gate', false) }, [tc('ffu-world/it::ok', 'pass')]);
  h.addRun({ ...ffuRun(13, 'm.json', 'master-batch', false) }, OLD);
  h.addRun({ ...ffuRun(14, 'm.json', 'master-batch', false) }, OLD);
  h.addRun({ source: 'pr-gate', key: 'gh:15', repo: GAME_REPO, finished: iso(0) }, [tc('A.T.x', 'fail')]);
  assert.equal(labelOf(h, 'ffu-world/it::world_identity').length, 5);
  assert.deepEqual(h.dedupeCiFiles(), { files: 2, dropped: 3, failures: 3, inexact: 1 });
  assert.equal(h.dedupeCiFiles(), undefined, 'once per database');
  assert.deepEqual(h.all('SELECT key FROM runs ORDER BY key').map((r) => r.key), ['gh:10:a.json', 'gh:11:b.json', 'gh:13:m.json', 'gh:15']);
  assert.equal(labelOf(h, 'ffu-world/it::world_identity').length, 2);
  assert.deepEqual(dayOf(h, 'ffu-world/it::world_identity'), [
    { source: 'master-batch', runs: 1, passes: 0, fails: 1 },
    { source: 'pr-gate', runs: 1, passes: 0, fails: 1 },
  ]);
  // m.json's dropped master-batch copy kept no passes in results: its pass stays in the day count (inexact: 1)
  assert.deepEqual(dayOf(h, 'ffu-world/it::ok'), [
    { source: 'master-batch', runs: 2, passes: 2, fails: 0 },
    { source: 'pr-gate', runs: 2, passes: 2, fails: 0 },
  ]);
  assert.equal(h.addRun(ffuRun(16, 'a.json'), OLD).added, false, 'a later copy of a file stored before ci_files is not counted');
});

test('w8158: the CI collector counts a record file carried by later artifacts once', async () => {
  const now = T0 + 3600_000;
  const h = history(now);
  const art = (id: number, runId: number): ArtifactRef => ({ id, name: `${FFU_ARTIFACT_PREFIX}gate-gpu-Windows-0-1`, created: iso(runId), expired: false, runId, sha: `s${runId}`, branch: 'feat' });
  const rec = (tests: TestCase[]) => JSON.stringify({ version: 1, repo: FFU_REPO, mode: 'parallel', started: iso(-5), finished: iso(0), machine: 'ffu-lothdesktop-2', head: 'x', job: 'gate-gpu', tests });
  const held: Record<number, Record<string, string>> = {
    1: { 'r1.json': rec(OLD) },
    2: { 'r1.json': rec(OLD), 'r2.json': rec([tc('ffu-world/it::ok', 'pass')]) },
    3: { 'r1.json': rec(OLD), 'r2.json': rec([tc('ffu-world/it::ok', 'pass')]), 'r3.json': rec([tc('ffu-world/it::ok', 'pass')]) },
  };
  const gh: TestHistoryGh = {
    artifacts: async (repo, name, page) => (repo === FFU_REPO && name === '' && page === 1 ? [art(103, 3), art(102, 2), art(101, 1)] : []),
    run: async (_repo, runId) => ({ event: 'pull_request', attempt: 1, prs: [1600 + runId], url: `u${runId}`, status: 'completed' }),
    download: async (_repo, runId, _name, dir) => {
      for (const [f, body] of Object.entries(held[runId]!)) fs.writeFileSync(path.join(dir, f), body);
    },
    diff: async () => new Map(),
  };
  const ci = new TestHistoryCi({ cfg: { dataDir: tmpDir('test-history-ffu-ci-') }, history: h, gh, now: () => now });
  await ci.look();
  assert.deepEqual(h.all("SELECT key, pr FROM runs ORDER BY key").map((r) => ({ ...r })), [
    { key: 'gh:101:r1.json', pr: 1601 },
    { key: 'gh:102:r2.json', pr: 1602 },
    { key: 'gh:103:r3.json', pr: 1603 },
  ]);
  assert.equal(labelOf(h, 'ffu-world/it::world_identity').length, 1);
  assert.deepEqual(dayOf(h, 'ffu-world/it::ok'), [{ source: 'pr-gate', runs: 3, passes: 3, fails: 0 }]);
});
