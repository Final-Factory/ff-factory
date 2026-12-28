import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  TestHistory,
  beingWritten,
  classOf,
  ownSourceIn,
  relabelByHand,
  labelFailures,
  labelFromChange,
  localRunKey,
  localRunTags,
  parseLocalRecord,
  parseNunit,
  queryTestHistory,
  readyQuery,
  runSql,
  sessionOfTemp,
  sqlProblem,
  type TestCase,
} from './testHistory.ts';
import { BATCH_ARTIFACT, EDITMODE_ARTIFACT, TestHistoryCi, prDiffFrom, sourceOf, type ArtifactRef, type TestHistoryGh } from './testHistoryCi.ts';
import { DatabaseSync } from 'node:sqlite';
import { ROOT_SPOOL_DIR, STALE_MS, TestHistorySpool, SPOOL_DIR, sandboxOfProject } from '../machine/testHistorySpool.ts';
import { tmpDir } from './testTmp.ts';

// The per-test history (w4922, docs/test-history.md): what goes in, how failures are labelled, the queries.

const changed = (...files: string[]) => ({ files, mainMoved: false });
const SAME = changed();

const T0 = Date.parse('2026-11-20T12:00:00Z');
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const tmp = (what: string) => tmpDir(`test-history-${what}-`);
// w6476: an open database holds its folder on Windows; every one is closed when the file's tests are done, before the folder goes.
const opened: TestHistory[] = [];
const history = (now = T0 + 3 * 86_400_000) => {
  const h = new TestHistory({ dataDir: tmp('db'), now: () => now });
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
const tc = (name: string, outcome: TestCase['outcome'], ms = 10, extra: Partial<TestCase> = {}): TestCase => ({ name, outcome, ms, ...extra });
const labelOf = (h: TestHistory, test: string) => h.all('SELECT f.label, f.reason FROM failures f JOIN tests t ON t.id = f.test_id WHERE t.name = ? ORDER BY f.id', test);

const NUNIT = `<?xml version="1.0"?>
<test-run>
 <test-suite type="TestFixture" fullname="FF.Tests.BeltTest">
  <test-case id="1" name="Moves" fullname="FF.Tests.BeltTest.Moves" result="Passed" duration="0.25" />
  <test-case id="2" name="Stops(1,&quot;a&quot;)" fullname="FF.Tests.BeltTest.Stops(1,&quot;a&quot;)" result="Failed" duration="1.5">
   <properties><property name="Category" value="Performance" /></properties>
   <failure><message><![CDATA[Expected 3 but was 4]]></message></failure>
  </test-case>
  <test-case id="3" name="Later" fullname="FF.Tests.BeltTest.Later" result="Skipped" duration="0" />
 </test-suite>
</test-run>`;

test('parseNunit reads each case, its time, its categories and the failure message', () => {
  const cases = parseNunit(NUNIT);
  assert.equal(cases.length, 3);
  assert.deepEqual(cases[0], { name: 'FF.Tests.BeltTest.Moves', outcome: 'pass', ms: 250 });
  assert.equal(cases[1]!.name, 'FF.Tests.BeltTest.Stops(1,"a")');
  assert.equal(cases[1]!.outcome, 'fail');
  assert.equal(cases[1]!.ms, 1500);
  assert.deepEqual(cases[1]!.categories, ['Performance']);
  assert.match(cases[1]!.message ?? '', /Expected 3 but was 4/);
  assert.equal(cases[2]!.outcome, 'skip');
  assert.equal(classOf('FF.Tests.BeltTest.Stops(1,"a.b")'), 'FF.Tests.BeltTest');
});

test('labelFromChange: nothing or only tests changed is fp, only game code is detect, both is unknown', () => {
  assert.equal(labelFromChange([], 'x').label, 'fp');
  assert.equal(labelFromChange(['Assets/Tests/BeltTest.cs'], 'x').label, 'fp');
  assert.equal(labelFromChange(['scripts/test_select.py', 'docs/a.md'], 'x').label, 'fp');
  assert.equal(labelFromChange(['Assets/Scripts/FFSystems/Belt.cs'], 'x').label, 'detect');
  assert.equal(labelFromChange(['Assets/Scripts/FFSystems/Belt.cs', 'Assets/Tests/BeltTest.cs'], 'x').label, 'unknown');
  assert.equal(labelFromChange(undefined, 'x').label, 'unknown');
});

test('a re-run at the same commit that passes makes a gate failure fp; a later head with only game code changed makes it detect', async () => {
  const h = history();
  const base = { repo: 'o/r', branch: 'feature', pr: 7 };
  h.addRun({ ...base, source: 'pr-gate', key: 'a1', sha: 'aaa', ciRun: 5, finished: iso(0) }, [tc('A.T.flaky', 'fail'), tc('A.T.real', 'fail')]);
  h.addRun({ ...base, source: 'pr-gate', key: 'a2', sha: 'aaa', ciRun: 5, finished: iso(10) }, [tc('A.T.flaky', 'pass')]);
  h.addRun({ ...base, source: 'pr-gate', key: 'b1', sha: 'bbb', finished: iso(20) }, [tc('A.T.real', 'pass')]);
  const asked: string[] = [];
  const n = await labelFailures(h, async (_repo, a, b) => (asked.push(`${a}..${b}`), changed('Assets/Scripts/FFSystems/Belt.cs')), T0 + 3600_000);
  assert.equal(n, 2);
  assert.equal(labelOf(h, 'A.T.flaky')[0]!.label, 'fp');
  assert.equal(labelOf(h, 'A.T.real')[0]!.label, 'detect');
  assert.deepEqual(asked, ['aaa..bbb']);
});

test('w10772: the labeller reads what ran next in a reader thread, never on the loop', async () => {
  const h = history();
  const base = { repo: 'o/r', branch: 'feature', pr: 7 };
  h.addRun({ ...base, source: 'pr-gate', key: 'a1', sha: 'aaa', ciRun: 5, finished: iso(0) }, [tc('A.T.flaky', 'fail'), tc('A.T.gone', 'fail')]);
  h.addRun({ ...base, source: 'pr-gate', key: 'a2', sha: 'aaa', ciRun: 5, finished: iso(10) }, [tc('A.T.flaky', 'pass')]);
  const inline = new Map(h.pending().map((f) => [f.id, h.nextOnLine(f)]));
  h.nextOnLine = () => assert.fail('read on the loop');
  let readers = 0;
  let closed = 0;
  const reader = h.reader.bind(h);
  h.reader = (ms) => {
    const r = reader(ms);
    readers++;
    return { read: r.read, close: () => (closed++, r.close()) };
  };
  const r = h.reader();
  for (const f of h.pending()) assert.deepEqual(await h.nextOnLineApart(f, r.read), inline.get(f.id));
  r.close();
  assert.equal(await labelFailures(h, async () => SAME, T0 + 3600_000), 1);
  assert.equal(labelOf(h, 'A.T.flaky')[0]!.label, 'fp');
  assert.deepEqual([readers, closed], [2, 2], 'one thread for the pass, and it is closed');
});

test('w11790: failures that wait for a run or for GitHub never hold up a newer one that can be decided', async () => {
  const h = history();
  const repo = 'o/r';
  const many = (what: string) => Array.from({ length: 600 }, (_, i) => `A.${what}.t${i}`);
  // 600 older failures no later run decides, on CI and local lines; the first line's other OS passed, which says nothing.
  h.addRun({ source: 'pr-gate', key: 'w', repo, branch: 'waits', sha: 'w1', mode: 'test-Windows', finished: iso(0) }, many('Wait').map((t) => tc(t, 'fail')));
  h.addRun({ source: 'pr-gate', key: 'w-linux', repo, branch: 'waits', sha: 'w1', mode: 'test-Linux', finished: iso(1) }, many('Wait').map((t) => tc(t, 'pass')));
  const local = { source: 'local' as const, repo, machine: 'm', branch: 'b', sha: 'l', base: 'm', changes: {} };
  h.addRun({ ...local, key: 'l1', sandbox: 's1', finished: iso(0) }, [tc('A.Local.t', 'fail')]);
  h.addRun({ ...local, key: 'l2', sandbox: 's2', finished: iso(1) }, [tc('A.Local.t', 'pass')]);
  // 600 that passed again, in a pair GitHub does not answer for.
  h.addRun({ source: 'pr-gate', key: 'u1', repo, branch: 'unread', sha: 'u1', ciRun: 1, finished: iso(2) }, many('Unread').map((t) => tc(t, 'fail')));
  h.addRun({ source: 'pr-gate', key: 'u2', repo, branch: 'unread', sha: 'u2', ciRun: 2, finished: iso(3) }, many('Unread').map((t) => tc(t, 'pass')));
  const diff = async (_repo: string, a: string) => (a === 'u1' ? Promise.reject(new Error('GitHub is down')) : changed('Assets/Scripts/FFSystems/Belt.cs'));
  const now = T0 + 3600_000;
  assert.equal((await h.decidableApart(now, 5000)).length, 600, 'only the failures with a later pass on their own line and OS');
  assert.equal(await labelFailures(h, diff, now), 0);

  h.addRun({ source: 'pr-gate', key: 'n1', repo, branch: 'new', sha: 'n1', ciRun: 3, finished: iso(10) }, [tc('A.New.t', 'fail')]);
  assert.equal(await labelFailures(h, diff, now), 0, 'no later run yet');
  h.addRun({ source: 'pr-gate', key: 'n2', repo, branch: 'new', sha: 'n2', ciRun: 4, finished: iso(20) }, [tc('A.New.t', 'pass')]);
  assert.equal(await labelFailures(h, diff, now), 1);
  assert.equal(labelOf(h, 'A.New.t')[0]!.label, 'detect');

  // GitHub answers again: the ones that waited for it follow, 500 a pass; the rest go once their wait is over.
  const up = async () => changed('Assets/Scripts/FFSystems/Belt.cs');
  assert.equal(await labelFailures(h, up, now), 500);
  assert.equal(await labelFailures(h, up, now), 100);
  assert.equal(await labelFailures(h, up, T0 + 8 * 86_400_000), 500);
  assert.equal(await labelFailures(h, up, T0 + 8 * 86_400_000), 101);
  assert.equal(h.pending().length, 0);
});

test('a failure that never passes again waits, then is unknown after the window; a person\'s label is never overwritten', async () => {
  const h = history(T0 + 3600_000);
  h.addRun({ source: 'pr-gate', key: 'x', repo: 'o/r', branch: 'b', sha: 's', finished: iso(0) }, [tc('A.T.one', 'fail'), tc('A.T.two', 'fail')]);
  assert.equal(await labelFailures(h, async () => SAME, T0 + 3600_000), 0);
  const id = h.failureId(1, 'A.T.two')!;
  assert.ok(h.label(id, 'detect', 'I fixed the bug it found', 'lothsahn'));
  assert.equal(await labelFailures(h, async () => SAME, T0 + 8 * 86_400_000), 1);
  assert.equal(labelOf(h, 'A.T.one')[0]!.label, 'unknown');
  assert.equal(labelOf(h, 'A.T.two')[0]!.label, 'detect');
  assert.equal(h.label(id, 'fp', 'auto try', 'auto'), false);
});

test('local runs: a pass in the same sandbox after only the test changed is fp; after the base moved it is unknown', async () => {
  const h = history();
  const run = (key: string, at: number, changes: Record<string, string>, outcome: TestCase['outcome'], baseSha = 'm1', sandbox = 'slot4') =>
    h.addRun({ source: 'local', key, machine: 'beast', sandbox, branch: 'w1', sha: `h${at}`, base: baseSha, finished: iso(at), changes }, [tc('A.T.loc', outcome)]);
  run('l1', 0, { 'Assets/Tests/X.cs': '1', 'Assets/Scripts/Y.cs': '1' }, 'fail');
  run('other', 1, { 'Assets/Tests/X.cs': '1' }, 'pass', 'm1', 'slot5');
  run('l2', 5, { 'Assets/Tests/X.cs': '2', 'Assets/Scripts/Y.cs': '1' }, 'pass');
  run('l3', 6, { 'Assets/Tests/X.cs': '2' }, 'fail', 'm1');
  run('l4', 7, { 'Assets/Tests/X.cs': '2' }, 'pass', 'm2');
  await labelFailures(h, async () => undefined, T0 + 3600_000);
  const labels = labelOf(h, 'A.T.loc');
  assert.equal(labels[0]!.label, 'fp');
  assert.equal(labels[1]!.label, 'unknown');
  assert.match(String(labels[1]!.reason), /base moved/);
});

test('w5457: a local failure while the test file was being written or edited is unknown, not fp', async () => {
  const h = history();
  const T = 'FF.Tests.PanelsHiddenHintTest.Shows';
  const F = 'Assets/Tests/UI/PanelsHiddenHintTest.cs';
  const run = (key: string, at: number, changes: Record<string, string>, outcome: TestCase['outcome'], sandbox: string) =>
    h.addRun({ source: 'local', key, machine: 'beast', sandbox, branch: 'w1', sha: `h${at}`, base: 'm1', finished: iso(at), changes }, [tc(T, outcome)]);
  // PanelsHiddenHint shape: fails with the test file new and dirty, passes after the test file's blob changed.
  run('a1', 0, { [F]: 'blob1' }, 'fail', 's4');
  run('a2', 2, { [F]: 'blob2' }, 'pass', 's4');
  // The test file dirty in the failing run only (committed before the pass): still the author's run.
  run('b1', 0, { [F]: 'blob1' }, 'fail', 's5');
  run('b2', 2, {}, 'pass', 's5');
  // Same dirty test file, re-run with nothing changed.
  run('c1', 0, { [F]: 'blob1' }, 'fail', 's6');
  run('c2', 2, { [F]: 'blob1' }, 'pass', 's6');
  // Another test file changed, not this one: still fp (the existing rule).
  run('d1', 0, { 'Assets/Tests/UI/OtherTest.cs': '1' }, 'fail', 's7');
  run('d2', 2, { 'Assets/Tests/UI/OtherTest.cs': '2' }, 'pass', 's7');
  await labelFailures(h, async () => undefined, T0 + 3600_000);
  const l = labelOf(h, T);
  assert.deepEqual(l.map((x) => x.label), ['unknown', 'unknown', 'unknown', 'fp']);
  assert.match(String(l[0]!.reason), /being written or edited/);
});

test('w5467: a stalled local failure (331 s against a 1 s median) stays counted: it is lost agent time, not authoring', async () => {
  const h = history();
  const at = (i: number, outcome: TestCase['outcome'], ms: number) => h.addRun({ source: 'local', key: `s${i}`, machine: 'm', sandbox: 's', branch: 'b', sha: `h${i}`, base: 'm1', finished: iso(i), changes: {} }, [{ ...tc('A.T.slow', outcome), ms }]);
  for (let i = 0; i < 6; i++) at(i, 'pass', 1000);
  at(10, 'fail', 331_372);
  at(11, 'pass', 1000);
  await labelFailures(h, async () => undefined, T0 + 3600_000);
  assert.equal(labelOf(h, 'A.T.slow')[0]!.label, 'fp');
  assert.match(await relabelByHand(h, { query: 'relabel' }, T0 + 3600_000, undefined), /0 now unknown/);
});

test('w5467: relabel recomputes only the labeller\'s own local fp rows, logs them, and can undo the batch', async () => {
  const h = history();
  const T = 'FF.Tests.PanelsHiddenHintTest.Shows';
  const F = 'Assets/Tests/UI/PanelsHiddenHintTest.cs';
  const run = (key: string, at: number, changes: Record<string, string>, outcome: TestCase['outcome'], sandbox: string) =>
    h.addRun({ source: 'local', key, machine: 'beast', sandbox, branch: 'w1', sha: `h${at}`, base: 'm1', finished: iso(at), changes }, [tc(T, outcome)]);
  // Labelled fp by the old rules (authoring), a hand-labelled twin, a real flake, and a failure outside the window.
  run('a1', 0, { [F]: 'b1' }, 'fail', 's4');
  run('a2', 2, { [F]: 'b2' }, 'pass', 's4');
  run('b1', 0, { [F]: 'b1' }, 'fail', 's5');
  run('b2', 2, { [F]: 'b2' }, 'pass', 's5');
  run('c1', 0, { 'Assets/Tests/UI/OtherTest.cs': '1' }, 'fail', 's6');
  run('c2', 2, { 'Assets/Tests/UI/OtherTest.cs': '2' }, 'pass', 's6');
  h.all('SELECT 1');
  const ids = [1, 3, 5].map((r) => h.failureId(r, T)!);
  for (const id of ids) assert.ok(h.label(id, 'fp', 'passed again after only the tests changed', 'auto'));
  assert.ok(h.label(ids[1]!, 'fp', 'I saw it flake', 'worker:s1'));
  const now = T0 + 3600_000;
  const dry = await relabelByHand(h, { query: 'relabel' }, now, undefined);
  assert.match(dry, /DRY RUN.*scanned 2 .*1 now unknown/);
  assert.equal(labelOf(h, T)[0]!.label, 'fp');
  await assert.rejects(relabelByHand(h, { query: 'relabel', dryRun: false }, now, undefined), /not known/);
  const wet = await relabelByHand(h, { query: 'relabel', dryRun: false }, now, 'worker:s9');
  assert.match(wet, /batch (\S+) by worker:s9: scanned 2 .*1 now unknown/);
  const l = labelOf(h, T);
  assert.deepEqual(l.map((x) => x.label), ['unknown', 'fp', 'fp']);
  assert.match(String(l[0]!.reason), /being written or edited/);
  assert.equal(l[1]!.reason, 'I saw it flake');
  const log = h.all('SELECT batch, failure_id, old_label, old_reason, new_label FROM relabel_log');
  assert.equal(log.length, 1);
  assert.equal(log[0]!.old_label, 'fp');
  assert.equal(log[0]!.old_reason, 'passed again after only the tests changed');
  assert.match(await relabelByHand(h, { query: 'relabel' }, now, undefined), /scanned 1 .*0 now unknown/);
  const batch = String(log[0]!.batch);
  assert.match(await relabelByHand(h, { query: 'relabel', batch, dryRun: false }, now, 'worker:s9'), /reverted 1 row/);
  assert.deepEqual(labelOf(h, T).map((x) => x.label), ['fp', 'fp', 'fp']);
  assert.equal(labelOf(h, T)[0]!.reason, 'passed again after only the tests changed');
  assert.match(await relabelByHand(h, { query: 'relabel', batch, dryRun: false }, now, 'worker:s9'), /reverted 0 row/);
});

test('w5457: ownSourceIn names the test class file only, and beingWritten leaves other changes alone', () => {
  assert.deepEqual(ownSourceIn('A.B.FooTest.Case(1,2)', ['Assets/Tests/FooTest.cs', 'Assets/Tests/FooTest.cs.meta', 'Assets/Tests/BarTest.cs']), ['Assets/Tests/FooTest.cs']);
  assert.deepEqual(ownSourceIn('A.B.FooTest+Inner.Case', ['x/FooTest.cs']), ['x/FooTest.cs']);
  assert.equal(beingWritten('A.B.FooTest.Case', { 'Assets/Scripts/Foo.cs': '1' }, ['Assets/Tests/BarTest.cs']), undefined);
  assert.equal(beingWritten('A.B.FooTest.Case', undefined, ['Assets/Tests/FooTest.cs'])?.label, 'unknown');
});

test("w5480: ownSourceIn names a partial class's own files (Class.Part.cs), not a class that only shares the start of the name", () => {
  // biscuit/slot3's run of 2026-11-23 11:50: w5254 was writing BlueprintProjectorTests.W5254.cs; the next run, with only that file
  // changed, passed, and the five failures stayed fp.
  const failing = {
    'Assets/Scripts/Serialization/UpgradeSteps/Step1_0_0_63ProjectorsKeepTheirArea.cs': '59a25a19',
    'Assets/Tests/Blueprints/BlueprintProjectorTests.W5254.cs': '2841827d',
    'Assets/Tests/Blueprints/BlueprintProjectorTests.W5254.cs.meta': '13719980',
  };
  const test = 'Tests.Blueprints.BlueprintProjectorTests.W5254_AProjectorWithItsSavedArea_BuildsWhereItDid_OnceUpgraded("4x2",0,False)';
  assert.deepEqual(ownSourceIn(test, Object.keys(failing)), ['Assets/Tests/Blueprints/BlueprintProjectorTests.W5254.cs']);
  assert.equal(beingWritten(test, failing, ['Assets/Tests/Blueprints/BlueprintProjectorTests.W5254.cs'])?.label, 'unknown');
  assert.deepEqual(ownSourceIn('A.B.FooTest.Case', ['x/FooTest.Part.cs', 'x/FooTests.cs', 'x/FooTestHelpers.cs', 'x/Bar.FooTest.cs']), ['x/FooTest.Part.cs']);
});

test("the master batch's verdict labels its failures, and it keeps only failures per run (its passes are in the day rollup)", async () => {
  const h = history();
  const { runId } = h.addRun({ source: 'master-batch', key: 'mb', sha: 'tip', branch: 'master', finished: iso(0) }, [
    tc('A.T.ok', 'pass'), tc('A.T.flaky', 'fail'), tc('A.T.broken', 'fail'), tc('A.T.lost', 'fail'), tc('A.T.cut', 'fail'),
  ]);
  h.applyBatchVerdict(runId, { flaky: ['A.T.flaky'], culprits: [{ sha: 'abcdef1234', pr: 99, tests: ['A.T.broken'] }], unresolved: ['A.T.lost'] });
  assert.equal(labelOf(h, 'A.T.flaky')[0]!.label, 'fp');
  assert.equal(labelOf(h, 'A.T.broken')[0]!.label, 'detect');
  assert.match(String(labelOf(h, 'A.T.broken')[0]!.reason), /PR #99/);
  assert.equal(labelOf(h, 'A.T.lost')[0]!.label, 'unknown');
  await labelFailures(h, async () => SAME, T0 + 2 * 86_400_000);
  assert.equal(labelOf(h, 'A.T.cut')[0]!.label, 'unknown');
  assert.equal(h.all('SELECT count(*) AS n FROM results')[0]!.n, 4);
  assert.equal(h.all('SELECT sum(runs) AS n FROM test_days')[0]!.n, 5);
  assert.equal(h.addRun({ source: 'master-batch', key: 'mb', finished: iso(0) }, []).added, false);
});

test('w5465: a test that fails in 3 master-line batches in a row is no flake: detect when game code changed before it ran clean, else unknown', async () => {
  const h = history();
  const repo = 'Final-Factory/FinalFactory';
  // Each batch keeps an EditMode run (the failures) and a smoke run beside it; a release run on master is on the line too.
  const batch = (i: number, fails: string[], source: 'master-batch' | 'release' = 'master-batch') => {
    const { runId } = h.addRun({ source, key: `${source}-${i}`, sha: `s${i}`, branch: 'master', repo, finished: iso(i * 30) }, [
      tc('A.T.ok', 'pass'), ...fails.map((t) => tc(t, 'fail')),
    ]);
    if (source === 'master-batch') h.addRun({ source, key: `${source}-${i}-smoke`, sha: `s${i}`, branch: 'master', repo, finished: iso(i * 30) }, [tc('A.Smoke.s', 'pass')]);
    h.applyBatchVerdict(runId, { verdict: 'flaky', flaky: fails });
  };
  batch(0, ['A.T.flake']);
  batch(1, ['A.T.polluted', 'A.T.alongside']);
  batch(2, ['A.T.polluted', 'A.T.alongside', 'A.T.flake'], 'release');
  batch(3, ['A.T.polluted', 'A.T.alongside']);
  batch(4, []);
  batch(5, ['A.T.polluted', 'A.T.alongside', 'A.T.still']);
  batch(6, ['A.T.still']);
  batch(7, ['A.T.still']);
  const asked: string[] = [];
  const diff = async (_repo: string, a: string, b: string) => {
    asked.push(`${a}..${b}`);
    return a === 's3' ? changed('Assets/Scripts/UI/World/MinimapProbe.cs', 'Assets/Tests/Map/MinimapProbeTest.cs') : changed('Assets/Tests/Other.cs');
  };
  await labelFailures(h, diff, T0 + 86_400_000);
  const labels = (t: string) => labelOf(h, t).map((r) => r.label);
  // Three batches in a row (s1, the release run s2, s3), clean from s4 after a game change: a real failure a merge fixed.
  assert.deepEqual(labels('A.T.polluted'), ['detect', 'detect', 'detect', 'fp']);
  assert.match(String(labelOf(h, 'A.T.polluted')[0]!.reason), /3 batches in a row, then ran clean from s4 on, after a change to game code/);
  // Another test in the same streak: the same; its lone failure in s5 is one batch, still the confirm's flake.
  assert.deepEqual(labels('A.T.alongside'), ['detect', 'detect', 'detect', 'fp']);
  assert.deepEqual(labels('A.T.flake'), ['fp', 'fp']);
  // Still failing at the line's end: not a flake, but nothing says what fixes it.
  assert.deepEqual(labels('A.T.still'), ['unknown', 'unknown', 'unknown']);
  assert.match(String(labelOf(h, 'A.T.still')[0]!.reason), /has not passed since/);
  assert.deepEqual(asked, ['s3..s4']);
  // A second pass changes nothing.
  assert.equal(await labelFailures(h, diff, T0 + 86_400_000), 0);
});

test('w5465: a streak that ran clean after only test files changed is unknown, not fp', async () => {
  const h = history();
  for (let i = 0; i < 4; i++) {
    const { runId } = h.addRun({ source: 'master-batch', key: `b${i}`, sha: `s${i}`, branch: 'master', repo: 'r', finished: iso(i) }, i < 3 ? [tc('A.T.x', 'fail')] : [tc('A.T.ok', 'pass')]);
    if (i < 3) h.applyBatchVerdict(runId, { flaky: ['A.T.x'] });
  }
  await labelFailures(h, async () => changed('Assets/Tests/X.cs'), T0 + 86_400_000);
  assert.deepEqual(labelOf(h, 'A.T.x').map((r) => r.label), ['unknown', 'unknown', 'unknown']);
  assert.match(String(labelOf(h, 'A.T.x')[0]!.reason), /after only tests or other files changed/);
});

test('w5415: a hung or unresolved batch labels its unresolved tests unknown, saying no run confirmed them', () => {
  const h = history();
  const { runId } = h.addRun({ source: 'master-batch', key: 'mb-hung', sha: 'tip', branch: 'master', finished: iso(0) }, [tc('A.Smoke.hung', 'fail')]);
  h.applyBatchVerdict(runId, { verdict: 'hung', unresolved: ['A.Smoke.hung'] });
  const l = labelOf(h, 'A.Smoke.hung')[0]!;
  assert.equal(l.label, 'unknown');
  assert.match(String(l.reason), /no run confirmed it/);
});

test('the ready-made queries: slowest, false positives, detections and never_caught, Performance tests left out', async () => {
  const h = history(T0 + 86_400_000);
  for (let i = 0; i < 6; i++)
    h.addRun({ source: 'master-batch', key: `mb${i}`, sha: `t${i}`, branch: 'master', finished: iso(i) }, [
      tc('A.Slow.big', 'pass', 5000), tc('A.Fast.small', i === 0 ? 'fail' : 'pass', 5), tc('A.Catch.it', i === 1 ? 'fail' : 'pass', 20),
      tc('A.Perf.timed', 'pass', 9000, { categories: ['Performance'] }),
    ]);
  h.applyBatchVerdict(1, { flaky: ['A.Fast.small'] });
  h.applyBatchVerdict(2, { culprits: [{ sha: 'c', pr: 5, tests: ['A.Catch.it'] }] });
  h.setCoverage('t5', { 'A.Slow': ['Belt', 'Splitter'] });
  const now = T0 + 86_400_000;
  assert.equal((await readyQuery(h, { query: 'slowest', limit: 1 }, now)).rows[0]!.test, 'A.Slow.big');
  assert.equal((await readyQuery(h, { query: 'slowest', limit: 1, performance: true }, now)).rows[0]!.test, 'A.Perf.timed');
  const fp = (await readyQuery(h, { query: 'false_positives', byRate: true, minRuns: 5 }, now)).rows;
  assert.equal(fp[0]!.test, 'A.Fast.small');
  assert.equal(fp[0]!.runs, 6);
  assert.equal((await readyQuery(h, { query: 'detections' }, now)).rows[0]!.test, 'A.Catch.it');
  const never = (await readyQuery(h, { query: 'never_caught' }, now)).rows;
  assert.deepEqual(never.map((r) => r.test), ['A.Slow.big', 'A.Fast.small']);
  assert.equal(never[0]!.covers, 'Belt Splitter');
  assert.match(await queryTestHistory(h, { query: 'summary' }, now), /master-batch \| 6/);
  assert.match(await queryTestHistory(h, { query: 'test', test: 'Catch' }, now), /A\.Catch\.it/);
});

test('ad-hoc sql: one read-only SELECT, refused otherwise, rows capped', async () => {
  assert.equal(sqlProblem('SELECT 1'), undefined);
  assert.equal(sqlProblem('with x as (select 1) select * from x;'), undefined);
  assert.ok(sqlProblem('DELETE FROM tests'));
  assert.ok(sqlProblem('SELECT 1; DROP TABLE tests'));
  assert.ok(sqlProblem("SELECT 1 FROM x WHERE 1 = (ATTACH 'y' AS z)"));
  assert.equal(sqlProblem("SELECT 'delete me' AS x"), undefined);
  const h = history();
  h.addRun({ source: 'local', key: 'k', finished: iso(0) }, [tc('A.B.c', 'pass'), tc('A.B.d', 'pass')]);
  const r = await runSql(h.file, 'SELECT name FROM tests ORDER BY name', 1);
  assert.deepEqual(r.rows, [{ name: 'A.B.c' }]);
  assert.equal(r.more, true);
  await assert.rejects(runSql(h.file, 'UPDATE tests SET name = 1'), /refused/);
  await assert.rejects(runSql(h.file, 'SELECT nope FROM tests'), /no such column/);
});

test('parseLocalRecord reads what TestHistoryRecorder.cs writes', () => {
  const rec = {
    version: 1, recorder: 'unity-editor', machine: 'BEAST', mode: 'EditMode', started: iso(0), finished: iso(1), head: 'h', branch: 'w1', base: 'm',
    changes: { 'Assets/Tests/X.cs': 'abc' },
    tests: [{ name: 'A.B.c', outcome: 'pass', ms: 12 }, { name: 'A.B.d', outcome: 'fail', ms: 3, message: 'boom', categories: ['Performance'] }, { name: '', outcome: 'pass' }],
  };
  const r = parseLocalRecord(JSON.stringify(rec))!;
  assert.equal(r.tests.length, 2);
  assert.equal(r.info.sha, 'h');
  assert.deepEqual(r.info.changes, { 'Assets/Tests/X.cs': 'abc' });
  assert.equal(parseLocalRecord('{"version":2,"tests":[]}'), undefined);
  assert.equal(parseLocalRecord('not json'), undefined);
});

test("the CI collector reads new gate and batch artifacts once, labels by a PR's diff, and keeps the newest coverage", async () => {
  const h = history(T0 + 3600_000);
  const art = (id: number, name: string, runId: number, sha: string, branch: string, minutes: number): ArtifactRef => ({ id, name, created: iso(minutes), expired: false, runId, sha, branch });
  const lists: Record<string, ArtifactRef[]> = {
    [EDITMODE_ARTIFACT]: [art(3, EDITMODE_ARTIFACT, 30, 'bbb', 'feat', 20), art(1, EDITMODE_ARTIFACT, 10, 'aaa', 'feat', 0)],
    [BATCH_ARTIFACT]: [art(2, BATCH_ARTIFACT, 20, 'tip', 'master', 5)],
  };
  const files: Record<number, Record<string, string>> = {
    10: { 'editmode-results.xml': `<test-case fullname="A.T.x" result="Failed" duration="0.1"><failure><message>no</message></failure></test-case>` },
    30: { 'editmode-results.xml': `<test-case fullname="A.T.x" result="Passed" duration="0.1" />` },
    20: {
      '00-full.xml': `<test-case fullname="A.T.y" result="Failed" duration="2" /><test-case fullname="A.T.x" result="Passed" duration="0.1" />`,
      'verdict.json': JSON.stringify({ verdict: 'red', tip: 'tip', flaky: ['A.T.y'] }),
      'coverage.json': JSON.stringify({ sha: 'tip', classes: { 'A.T': ['Belt'] } }),
    },
  };
  let downloads = 0;
  const gh: TestHistoryGh = {
    artifacts: async (_repo, name, page) => (page === 1 ? (lists[name] ?? []) : []),
    run: async (_repo, runId) => ({ event: runId === 20 ? 'workflow_run' : 'pull_request', attempt: 1, prs: runId === 20 ? [] : [7], url: `u${runId}`, status: 'completed' }),
    download: async (_repo, runId, _name, dir) => {
      downloads++;
      for (const [f, text] of Object.entries(files[runId] ?? {})) fs.writeFileSync(path.join(dir, f), text);
    },
    diff: async (_repo, sha) => new Map(sha === 'aaa' ? [['Assets/Scripts/A.cs', '1']] : [['Assets/Scripts/A.cs', '2']]),
    between: async () => ({ files: ['Assets/Scripts/A.cs'], linear: true }),
  };
  const ci = new TestHistoryCi({ cfg: { dataDir: tmp('ci') }, history: h, gh, now: () => T0 + 3600_000 });
  const first = await ci.look();
  assert.deepEqual(first, { ingested: 3, tests: 4, labelled: 1 });
  assert.equal(labelOf(h, 'A.T.x')[0]!.label, 'detect');
  assert.equal(labelOf(h, 'A.T.y')[0]!.label, 'fp');
  assert.equal(h.all("SELECT count(*) AS n FROM runs WHERE source = 'pr-gate' AND pr = 7")[0]!.n, 2);
  assert.equal(h.all('SELECT type FROM coverage')[0]!.type, 'Belt');
  assert.deepEqual(await ci.look(), { ingested: 0, tests: 0, labelled: 0 });
  assert.equal(downloads, 3);
  assert.equal(sourceOf('push', 'master'), 'release');
  assert.equal(sourceOf('workflow_dispatch', 'x'), 'ci-other');
});

test('w11789 prDiffFrom: two commits of one branch by their own compare; a merge of main by the heads\' own diffs, which say nothing once in main', async () => {
  const asked: string[] = [];
  const own: Record<string, Map<string, string>> = { a: new Map([['x', '1'], ['y', '1'], ['gone', '1']]), b: new Map([['x', '1'], ['y', '2'], ['new', '1']]) };
  let down = false;
  const diff = prDiffFrom({
    diff: async (_r, sha) => (asked.push(sha), own[sha]),
    between: async (_r, a, b) => {
      asked.push(`${a}..${b}`);
      if (down) throw new Error('HTTP 502');
      return b === 'forced' ? undefined : { files: ['z', 'fix'], linear: b === 'next' };
    },
  });
  assert.deepEqual(await diff('o/r', 'a', 'next'), { files: ['fix', 'z'], mainMoved: false });
  assert.deepEqual(asked, ['a..next'], 'main is not asked about');
  assert.deepEqual(await diff('o/r', 'a', 'b'), { files: ['gone', 'new', 'y'], mainMoved: true });
  assert.deepEqual(await diff('o/r', 'a', 'b', { mainLine: true }), { files: ['fix', 'z'], mainMoved: false });
  assert.equal(await diff('o/r', 'a', 'b', { exactOnly: true }), undefined);
  assert.equal(await diff('o/r', 'a', 'merged'), undefined, 'a head already in main has no diff against it');
  assert.equal(await diff('o/r', 'a', 'forced'), undefined);
  down = true;
  await assert.rejects(diff('o/r', 'a', 'later'), /502/);
  down = false;
  assert.deepEqual(await diff('o/r', 'a', 'later', { mainLine: true }), { files: ['fix', 'z'], mainMoved: false }, 'a failed ask is not remembered');
});

test("the daemon's spool sends each sandbox's records a few at a time and deletes one once the portal answers", async () => {
  const root = tmp('spool');
  const dir = path.join(root, SPOOL_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const names = ['20261120T120000000-0000000a.json', '20261120T120001000-0000000b.json', '20261120T120002000-0000000c.json', '20261120T120003000-0000000d.json', '20261120T120004000-0000000e.json'];
  for (const n of names) fs.writeFileSync(path.join(dir, n), '{}');
  fs.writeFileSync(path.join(dir, '20261120T120005000-0000000f.json.tmp'), 'half');
  const sent: string[] = [];
  let now = T0;
  const spool = new TestHistorySpool({ places: () => [{ id: 'slot4', path: root }], send: (m) => (sent.push(m.file), true), now: () => now });
  assert.equal(await spool.tick(), 4);
  assert.deepEqual(sent, names.slice(0, 4));
  assert.equal(await spool.tick(), 1);
  assert.equal(await spool.tick(), 0);
  await spool.ack('slot4', names[0]!, true);
  await spool.ack('slot4', '../../etc/passwd', true);
  assert.equal(fs.existsSync(path.join(dir, names[0]!)), false);
  now += 31 * 60_000;
  sent.length = 0;
  assert.equal(await spool.tick(), 4);
  assert.deepEqual(sent, names.slice(1));
});

test("w7904: an ffu cargo run's running record is sent once its owner (cargo) has exited, not before; a game recorder's waits as before", async () => {
  const root = tmp('spool-owner');
  const dir = path.join(root, SPOOL_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const cargo = '20261203T080000000-000000a1.running.json';
  const game = '20261203T080001000-000000a2.running.json';
  fs.writeFileSync(path.join(dir, cargo), JSON.stringify({ owner: { pid: 4242 }, version: 1, tests: [] }));
  fs.writeFileSync(path.join(dir, game), JSON.stringify({ version: 1, status: 'running', tests: [] }));
  // written a minute before the spool's clock: past OWNER_GRACE_MS
  for (const n of [cargo, game]) fs.utimesSync(path.join(dir, n), new Date(T0 - 60_000), new Date(T0 - 60_000));
  const live = new Set([4242]);
  const sent: { type: string; file: string }[] = [];
  const spool = new TestHistorySpool({ places: () => [{ id: 'slot4', path: root }], send: (m) => (sent.push({ type: m.type, file: m.file }), true), now: () => T0, alive: (pid) => live.has(pid) });
  await spool.tick();
  assert.deepEqual(sent.map((m) => m.type), ['test_history_started', 'test_history_started'], 'both only announced while running');
  sent.length = 0;
  live.delete(4242);
  await spool.tick();
  assert.deepEqual(sent, [{ type: 'test_history', file: '20261203T080000000-000000a1.json' }], 'cargo exited: sent as finished, same key');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['20261203T080000000-000000a1.json', game]);
});

test('hand labels are recorded as whose they are: a worker replaces the labeller, a person replaces a worker, never the other way', async () => {
  const h = history();
  h.addRun({ source: 'pr-gate', key: 'k', repo: 'o/r', branch: 'b', sha: 's', finished: iso(0) }, [tc('A.T.one', 'fail'), tc('A.T.two', 'fail')]);
  const one = h.failureId(1, 'A.T.one')!;
  const two = h.failureId(1, 'A.T.two')!;
  assert.ok(h.label(one, 'unknown', 'auto said so', 'auto'));
  const set = (a: Record<string, unknown>, by?: string) => queryTestHistory(h, { query: 'set_label', ...a } as never, T0, by);
  assert.match(await set({ failureId: one, label: 'fp', reason: 'passed on a re-run at the same commit' }, 'worker:c9560245'), /now fp, set by worker:c9560245 \(was unknown by auto\)/);
  await assert.rejects(set({ failureId: one, label: 'fp', reason: 'x' }), /caller is not known/);
  await assert.rejects(set({ failureId: one, label: 'fp', reason: 'x' }, 'auto'), /caller is not known/);
  await assert.rejects(set({ failureId: one, label: 'fp' }, 'worker:a'), /needs reason/);
  await assert.rejects(set({ failureId: 999, label: 'fp', reason: 'x' }, 'worker:a'), /no failure 999/);
  assert.match(await set({ failureId: two, label: 'detect', reason: 'the fix in #12 made it pass' }, 'person:lothsahn (personal 1234abcd)'), /now detect/);
  assert.match(await set({ failureId: two, label: 'fp', reason: 'I think it flaked' }, 'worker:c9560245'), /^Not changed/);
  assert.equal(h.label(one, 'detect', 'auto again', 'auto'), false);
  assert.ok(h.label(one, 'detect', 'person overrides worker', 'person:lothsahn'));
  const rows = h.all('SELECT t.name, f.label, f.labelled_by FROM failures f JOIN tests t ON t.id = f.test_id ORDER BY t.name');
  assert.deepEqual(
    rows.map((r) => [r.name, r.label, r.labelled_by]),
    [
      ['A.T.one', 'detect', 'person:lothsahn'],
      ['A.T.two', 'detect', 'person:lothsahn (personal 1234abcd)'],
    ],
  );
  const det = (await readyQuery(h, { query: 'detections' }, T0 + 86_400_000)).rows;
  assert.deepEqual(
    det.map((r) => [r.test, r.by_worker, r.by_person]),
    [
      ['A.T.one', 0, 1],
      ['A.T.two', 0, 1],
    ],
  );
});

test("a local run is tagged by the session in its record, else by its sandbox's workers, else untagged; a run that never finished is kept", async () => {
  const src = {
    workInSandbox: (_m: string, sb: string) =>
      sb === 'slot4' ? { sessions: ['aaaa1111'], requests: ['w1'] } : sb === 'slot5' ? { sessions: ['b1', 'b2'], requests: ['w2', 'w3'] } : { sessions: [], requests: [] },
    sessionWork: (id: string) => (id === 'c9560245' ? ['w4922'] : undefined),
  };
  assert.deepEqual(localRunTags(src, 'beast', 'slot4', 'c9560245'), { sessions: ['c9560245'], requests: ['w4922'], tagged: 'session' });
  assert.deepEqual(localRunTags(src, 'beast', 'slot4'), { sessions: ['aaaa1111'], requests: ['w1'], tagged: 'sandbox' });
  assert.deepEqual(localRunTags(src, 'beast', 'slot5', 'gone0000'), { sessions: ['b1', 'b2'], requests: ['w2', 'w3'], tagged: 'shared' });
  assert.deepEqual(localRunTags(src, 'beast', '', 'gone0000'), { sessions: ['gone0000'], requests: [], tagged: 'none' });
  assert.equal(sessionOfTemp('F:/ffw/tmp/ffa-c9560245'), 'c9560245');
  assert.equal(sessionOfTemp('C:\\Users\\x\\AppData\\Local\\Temp'), undefined);

  const running = parseLocalRecord(
    JSON.stringify({ version: 1, status: 'running', planned: 300, tmp: 'F:/ffw/tmp/ffa-c9560245/', finished: iso(5), tests: [{ name: 'A.B.c', outcome: 'pass', ms: 4 }] }),
  )!;
  assert.equal(running.running, true);
  assert.equal(running.session, 'c9560245');
  assert.match(running.info.verdict!, /^incomplete: 1 of 300 tests finished/);
  const ended = parseLocalRecord(JSON.stringify({ version: 1, status: 'finished', session: 'dddd0000', tmp: 'F:/ffw/tmp/ffa-c9560245', finished: iso(5), tests: [] }))!;
  assert.equal(ended.running, false);
  assert.equal(ended.session, 'dddd0000');

  const h = history(T0 + 86_400_000);
  h.addRun({ ...running.info, source: 'local', key: 'local:beast/slot4/a.json', machine: 'beast', sandbox: 'slot4', ...localRunTags(src, 'beast', 'slot4', running.session) }, running.tests);
  h.addRun({ source: 'local', key: 'local:beast//b.json', machine: 'beast', finished: iso(6), ...localRunTags(src, 'beast', '') }, []);
  const all = (await readyQuery(h, { query: 'local_runs' }, T0 + 86_400_000)).rows;
  assert.deepEqual(
    all.map((r) => [r.tagged, r.requests, r.tests]),
    [
      ['none', null, 0],
      ['session', 'w4922', 1],
    ],
  );
  assert.equal((await readyQuery(h, { query: 'local_runs', untagged: true }, T0 + 86_400_000)).rows.length, 1);
  assert.deepEqual(
    (await readyQuery(h, { query: 'local_runs', request: 'w4922' }, T0 + 86_400_000)).rows.map((r) => r.verdict),
    [running.info.verdict],
  );
});

test('an editor run is tagged with the workers in its sandbox when it started, though they left before its record came', () => {
  let inSlot4 = ['aaaa1111'];
  const src = { workInSandbox: () => ({ sessions: inSlot4, requests: inSlot4.length ? ['w4922'] : [] }), sessionWork: () => undefined };
  const h = history(T0 + 86_400_000);
  const key = localRunKey('beast', 'slot4', '20261120T174741612-cc994a6e.running.json');
  assert.equal(key, 'local:beast/slot4/20261120T174741612-cc994a6e.json');
  h.noteStart(key, localRunTags(src, 'beast', 'slot4'));
  inSlot4 = ['bbbb2222'];
  h.noteStart(key, localRunTags(src, 'beast', 'slot4'));
  inSlot4 = [];
  assert.deepEqual(localRunTags(src, 'beast', 'slot4', undefined, h.startTags(key)), { sessions: ['aaaa1111'], requests: ['w4922'], tagged: 'sandbox' });
  // Without a start the record's own time decides, as before.
  assert.deepEqual(localRunTags(src, 'beast', 'slot4', undefined, h.startTags('local:beast/slot4/other.json')), { sessions: [], requests: [], tagged: 'none' });
  // A batch run's own session still wins.
  const own = { ...src, sessionWork: (id: string) => (id === 'c9560245' ? ['w1'] : undefined) };
  assert.equal(localRunTags(own, 'beast', 'slot4', 'c9560245', h.startTags(key)).tagged, 'session');
});

test('a database made before runs.tagged gains the column when the portal opens it', () => {
  const dir = tmp('old');
  new TestHistory({ dataDir: dir }).close();
  const old = new DatabaseSync(path.join(dir, 'test-history.db'));
  old.exec('ALTER TABLE runs DROP COLUMN tagged');
  assert.ok(!old.prepare('PRAGMA table_info(runs)').all().some((c) => c.name === 'tagged'));
  old.close();
  const h = new TestHistory({ dataDir: dir });
  assert.ok(h.all('PRAGMA table_info(runs)').some((c) => c.name === 'tagged'));
  h.close();
});

test("the daemon's spool reads the machine's spool too, names a record's sandbox by its project, and sends a running file only once it is stale", async () => {
  const root = tmp('root');
  const sbPath = path.join(root, 'sandboxes', 'slot4');
  const dir = path.join(root, ROOT_SPOOL_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const inSandbox = '20261120T120000000-0000000a.json';
  const outside = '20261120T120001000-0000000b.json';
  const live = '20261120T120002000-0000000c.running.json';
  fs.writeFileSync(path.join(dir, inSandbox), JSON.stringify({ project: sbPath.replace(/\\/g, '/') }));
  fs.writeFileSync(path.join(dir, outside), JSON.stringify({ project: path.join(root, 'tmp', 'ffa-x', 'clone') }));
  fs.writeFileSync(path.join(dir, live), JSON.stringify({ project: sbPath }));
  let now = Date.now();
  const sent: [string, string][] = [];
  const started: [string, string][] = [];
  const spool = new TestHistorySpool({
    places: () => [{ id: 'slot4', path: sbPath }],
    root,
    send: (m) => ((m.type === 'test_history_started' ? started : sent).push([m.sandbox, m.file]), true),
    now: () => now,
  });
  assert.equal(await spool.tick(), 2);
  // The running file is announced once, by its project's sandbox, so the portal tags the run as it starts.
  assert.deepEqual(started, [['slot4', live]]);
  await spool.tick();
  assert.equal(started.length, 1);
  assert.deepEqual(sent, [
    ['slot4', inSandbox],
    ['', outside],
  ]);
  assert.equal(sandboxOfProject(`${sbPath}/sub`, [{ id: 'slot4', path: sbPath }]), 'slot4');
  now += STALE_MS + 60_000;
  // The two unanswered ones go again (RESEND_MS), and the running file, stale now, with them.
  assert.equal(await spool.tick(), 3);
  assert.deepEqual(sent[sent.length - 1], ['slot4', live]);
  await spool.ack('', outside, true);
  await spool.ack('slot4', live, true);
  assert.deepEqual(fs.readdirSync(dir), [inSandbox]);
});

test("w5616: the daemon's spool reads each sandbox's own folder in the machine's spool, by the folder's name, and deletes a file there once the portal answers", async () => {
  const root = tmp('slotspool');
  const top = path.join(root, ROOT_SPOOL_DIR);
  const mine = path.join(top, 'slot4');
  fs.mkdirSync(mine, { recursive: true });
  const a = '20261120T120000000-0000000a.json';
  const b = '20261120T120001000-0000000b.json';
  const c = '20261120T120002000-0000000c.json';
  const planted = '20261120T120003000-0000000d.json';
  fs.writeFileSync(path.join(mine, a), '{}');
  fs.writeFileSync(path.join(top, b), JSON.stringify({}));
  // A folder with a name no sandbox has, and a link to a folder: neither is read.
  fs.mkdirSync(path.join(top, '.bad'));
  fs.writeFileSync(path.join(top, '.bad', c), '{}');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, planted), '{}');
  fs.symlinkSync(elsewhere, path.join(top, 'slot9'), process.platform === 'win32' ? 'junction' : 'dir');
  const sent: [string, string][] = [];
  const start = () => new TestHistorySpool({ places: () => [], root, send: (m) => (sent.push([m.sandbox, m.file]), true) });
  const spool = start();
  assert.equal(await spool.tick(), 2);
  assert.deepEqual(sent, [['', b], ['slot4', a]], "the machine's spool first, then each sandbox's folder");
  await spool.ack('slot4', a, true);
  assert.equal(fs.existsSync(path.join(mine, a)), false, 'deleted from the sandbox folder');
  // A daemon restarted since the send finds the file by the sandbox's name.
  fs.writeFileSync(path.join(mine, c), '{}');
  await start().ack('slot4', c, true);
  assert.equal(fs.existsSync(path.join(mine, c)), false);
  assert.ok(fs.existsSync(path.join(top, '.bad', c)));
  assert.ok(fs.existsSync(path.join(elsewhere, planted)), 'a linked folder is never read or deleted from');
});
