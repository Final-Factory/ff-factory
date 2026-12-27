import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { binaryTests, noHarness, parseLibtest, recordable, reportArgs, targetOf, writeRecord } from './ffuTestRunner.ts';
import { parseLocalRecord } from '../server/testHistory.ts';
import { ownerGone } from './testHistorySpool.ts';

// What a libtest binary printed with -Z unstable-options --report-time (rustc 1.94, a probe crate, 2026-12-03).
const CAPTURED = `
running 4 tests
test tests::fast ... ok <0.000s>
test tests::skipped ... ignored, why
test tests::bad ... FAILED <0.002s>
test tests::slow ... ok <0.124s>

failures:

---- tests::bad stdout ----
hello out

thread 'tests::bad' (281946610) panicked at src/lib.rs:5:47:
assertion \`left == right\` failed: one is not two

failures:
    tests::bad

test result: FAILED. 2 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.12s
`;

// The same with --nocapture --test-threads 1: the test's own output comes between its name and its result.
const NOCAPTURE = `
running 2 tests
test tests::bad ... hello out

thread 'tests::bad' (281946630) panicked at src/lib.rs:5:47:
assertion \`left == right\` failed: one is not two
FAILED <0.000s>
test tests::slow ... ok <0.124s>
`;

const tmp = (t: { after: (f: () => void) => void }) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ffu-runner-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('w7904: each result with its time and failure message, as ffu tools/test_results.py reads them', () => {
  const got = new Map(parseLibtest(CAPTURED, 'probe-rt/probe_rt').map((r) => [r.name, r]));
  assert.deepEqual([...got.keys()].sort(), ['bad', 'fast', 'skipped', 'slow'].map((n) => `probe-rt/probe_rt::tests::${n}`));
  assert.deepEqual(got.get('probe-rt/probe_rt::tests::slow'), { name: 'probe-rt/probe_rt::tests::slow', outcome: 'pass', ms: 124 });
  assert.equal(got.get('probe-rt/probe_rt::tests::skipped')?.outcome, 'skip');
  const bad = got.get('probe-rt/probe_rt::tests::bad')!;
  assert.deepEqual([bad.outcome, bad.ms], ['fail', 2]);
  assert.match(bad.message ?? '', /one is not two/);
  assert.doesNotMatch(bad.message ?? '', /failures:/);
  const nc = new Map(parseLibtest(NOCAPTURE, 'p/x').map((r) => [r.name, r]));
  assert.equal(nc.get('p/x::tests::bad')?.outcome, 'fail');
  assert.match(nc.get('p/x::tests::bad')?.message ?? '', /one is not two/);
  assert.equal(nc.get('p/x::tests::slow')?.ms, 124);
});

test('w7904: a binary that fails naming no failing test is one failing (binary) entry; a passing one has none', () => {
  const got = binaryTests('p', 'x-y', 'signal SIGABRT', 'running 3 tests\ntest a ... ok <0.001s>\n');
  assert.deepEqual(got.map((r) => r.name), ['p/x_y::a', 'p/x_y::(binary)']);
  assert.equal(got[1]!.outcome, 'fail');
  assert.match(got[1]!.message ?? '', /^signal SIGABRT/);
  assert.deepEqual(binaryTests('p', 'x', undefined, 'test a ... ok <0.001s>\n').map((r) => r.name), ['p/x::a']);
});

test('w7904: only a worker\'s libtest binaries in deps/ are timed and recorded; the rest pass through untouched', (t) => {
  const d = tmp(t);
  fs.writeFileSync(path.join(d, 'Cargo.toml'), '[package]\nname = "p"\n\n[[test]]\nname = "crash-monitor"\nharness = false\n\n[[test]]\nname = "plain"\n\n[dependencies]\nharness = "1"\n');
  assert.deepEqual([...noHarness(fs.readFileSync(path.join(d, 'Cargo.toml'), 'utf8'))], ['crash_monitor'], 'named as cargo names its file');
  const exe = (n: string) => path.join(d, 'target', 'debug', 'deps', `${n}-0123456789abcdef${process.platform === 'win32' ? '.exe' : ''}`);
  assert.equal(targetOf(exe('plain')), 'plain');
  assert.equal(targetOf(path.join(d, 'target', 'debug', 'ffu')), undefined, 'cargo run of a binary is no test');
  const env = { FF_TEST_HISTORY_DIR: path.join(d, 'h'), CARGO_PKG_NAME: 'p', CARGO_MANIFEST_DIR: d };
  assert.deepEqual(recordable(exe('plain'), [], env), { target: 'plain', pkg: 'p' });
  assert.equal(recordable(exe('crash_monitor'), [], env), undefined, 'harness = false takes no libtest flag');
  assert.equal(recordable(exe('plain'), ['--exact', 'a::b'], env), undefined, 'one test by name (nextest): no record');
  assert.equal(recordable(exe('plain'), ['--format=json'], env), undefined);
  assert.equal(recordable(exe('plain'), ['--bench'], env), undefined);
  assert.equal(recordable(exe('plain'), [], { ...env, FF_TEST_HISTORY_DIR: '' }), undefined, 'a person\'s shell records nothing');
  assert.equal(recordable(exe('plain'), [], { ...env, FF_FFU_TEST_RUNNER: 'off' }), undefined);
  assert.deepEqual(reportArgs(['--nocapture', 'packs']), ['-Z', 'unstable-options', '--report-time']);
  for (const own of [['--list'], ['-q'], ['-Z', 'x'], ['--format', 'terse']]) assert.deepEqual(reportArgs(own), [], own.join(' '));
});

test('w7904: the record is the spool\'s local test record, which the portal reads as FFU\'s', (t) => {
  const d = tmp(t);
  const file = writeRecord(d, [{ name: 'p/x::a', outcome: 'pass', ms: 3 }], Date.parse('2026-12-03T08:20:00Z'), Date.parse('2026-12-03T08:21:00.500Z'), 'cargo test', d, { FF_MACHINE_ID: 'm5', FF_SESSION_ID: 'abcd1234' });
  assert.ok(file);
  assert.match(path.basename(file), /^[0-9TZ]{18,20}-[0-9a-f]{8}\.json$/, 'the daemon spool\'s file name');
  assert.deepEqual(fs.readdirSync(d), [path.basename(file)], 'no .part left behind');
  const rec = parseLocalRecord(fs.readFileSync(file, 'utf8'));
  assert.equal(rec?.info.repo, 'Final-Factory/ffu');
  assert.deepEqual(rec?.tests.map((r) => [r.name, r.outcome, r.ms]), [['p/x::a', 'pass', 3]]);
  assert.equal(writeRecord(d, [], 0, 1, 'cargo test', d), undefined, 'no tests, no record');
});

test("w7904: one cargo run's binaries join one running record, owner first, which the spool reads", async (t) => {
  const d = tmp(t);
  const at = Date.parse('2026-12-03T08:20:00Z');
  const one = writeRecord(d, [{ name: 'p/x::a', outcome: 'fail', ms: 3 }], at, at + 10, 'cargo test', d, {}, 777)!;
  assert.match(path.basename(one), /^[0-9TZ]{18,20}-[0-9a-f]{8}\.running\.json$/);
  assert.ok(fs.readFileSync(one, 'utf8').startsWith('{"owner":{"pid":777}'), 'the spool reads the owner from the first bytes');
  const two = writeRecord(d, [{ name: 'p/y::b', outcome: 'pass', ms: 5 }, { name: 'p/x::a', outcome: 'pass', ms: 4 }], at + 20, at + 30, 'cargo test', d, {}, 777);
  assert.equal(two, one, 'the same run, the same file');
  const other = writeRecord(d, [{ name: 'p/z::c', outcome: 'pass', ms: 1 }], at + 40, at + 50, 'cargo test', d, {}, 778);
  assert.notEqual(other, one, 'another cargo run, its own record');
  assert.equal(await ownerGone(one, (pid) => pid !== 777), true);
  assert.equal(await ownerGone(one, () => true), false);
  const rec = parseLocalRecord(fs.readFileSync(one, 'utf8'));
  assert.deepEqual(rec?.tests.map((r) => [r.name, r.outcome]), [['p/y::b', 'pass'], ['p/x::a', 'pass']], 'a re-run test keeps its last result');
});

test('w7904: the runner passes output and exit through and writes the record', { skip: process.platform === 'win32' && 'a shell script stands in for the test binary' }, (t) => {
  const d = tmp(t);
  const deps = path.join(d, 'target', 'debug', 'deps');
  fs.mkdirSync(deps, { recursive: true });
  const exe = path.join(deps, 'probe-0123456789abcdef');
  fs.writeFileSync(exe, '#!/bin/sh\necho "args: $*"\necho "test t::a ... ok <0.050s>"\necho "test t::b ... FAILED <0.001s>"\nexit 101\n');
  fs.chmodSync(exe, 0o755);
  const hist = path.join(d, 'h');
  const runner = path.join(import.meta.dirname, 'ffuTestRunner.ts');
  const r = spawnSync(process.execPath, [runner, exe, '--nocapture'], { encoding: 'utf8', env: { ...process.env, FF_TEST_HISTORY_DIR: hist, CARGO_PKG_NAME: 'pk', CARGO_MANIFEST_DIR: d } });
  assert.equal(r.status, 101, 'the binary\'s exit code');
  assert.match(r.stdout, /^args: --nocapture -Z unstable-options --report-time$/m);
  assert.match(r.stdout, /test t::b \.\.\. FAILED/);
  const [file] = fs.readdirSync(hist);
  assert.match(file!, /\.running\.json$/, "a running record, owned by the runner's parent (cargo; here this test)");
  assert.ok(fs.readFileSync(path.join(hist, file!), 'utf8').startsWith(`{"owner":{"pid":${process.pid}}`));
  const rec = parseLocalRecord(fs.readFileSync(path.join(hist, file!), 'utf8'));
  assert.deepEqual(rec?.tests.map((x) => [x.name, x.outcome, x.ms]), [['pk/probe::t::a', 'pass', 50], ['pk/probe::t::b', 'fail', 1]]);
  // A program cargo runs that is no test binary: untouched, nothing recorded.
  const plain = spawnSync(process.execPath, [runner, '/bin/sh', '-c', 'echo hi; exit 3'], { encoding: 'utf8', env: { ...process.env, FF_TEST_HISTORY_DIR: path.join(d, 'h2') } });
  assert.deepEqual([plain.status, plain.stdout], [3, 'hi\n']);
  assert.ok(!fs.existsSync(path.join(d, 'h2')));
});
