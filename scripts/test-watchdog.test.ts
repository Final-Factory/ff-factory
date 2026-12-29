import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanPsPolicyProbes, descendants, GRACE_MS, inflightLines, runsFile } from './test-watchdog.ts';
import { failAnnotation, track, type InflightTest } from './test-inflight-reporter.ts';

const WATCHDOG = path.join(import.meta.dirname, 'test-watchdog.ts');
// A URL: node loads a reporter as a module, and on Windows an absolute path is not one.
const REPORTER = pathToFileURL(path.join(import.meta.dirname, 'test-inflight-reporter.ts')).href;

test('in-flight reporter: a test is listed from its dequeue until it passes or fails', () => {
  const running = new Map<string, InflightTest>();
  const a = { file: '/r/a.test.ts', line: 3, column: 1, name: 'a', nesting: 0 };
  assert.equal(track(running, 'test:dequeue', a, 1000), true);
  assert.equal(track(running, 'test:diagnostic', a, 1001), false, 'other events change nothing');
  assert.deepEqual([...running.values()], [{ file: '/r/a.test.ts', name: 'a', nesting: 0, since: 1000 }]);
  track(running, 'test:pass', a, 2000);
  assert.equal(running.size, 0);
  track(running, 'test:dequeue', a, 3000);
  track(running, 'test:fail', a, 4000);
  assert.equal(running.size, 0);
});

test("w8173 in-flight reporter: a test file's own entry ends at its test:complete, since node 24 sends it no test:pass", () => {
  const running = new Map<string, InflightTest>();
  const file = { file: '/r/server/a.test.ts', line: 1, column: 1, name: 'server/a.test.ts', nesting: 0 };
  track(running, 'test:dequeue', file, 1000);
  assert.equal(track(running, 'test:complete', file, 2000), true);
  assert.equal(running.size, 0, 'listed as running to the end of the run before w8173');
});

test('w8173 in-flight reporter, a real run: a file that has ended is not listed as running', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8173-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.test.mjs'), "import { test } from 'node:test';\ntest('a', () => {});\n");
    const inflight = path.join(dir, 'inflight.json');
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: '', FF_TEST_INFLIGHT: inflight, GITHUB_ACTIONS: '' };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, '--test-reporter-destination=stdout', 'a.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(inflight, 'utf8')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('in-flight reporter (w7063): a failed test is an ::error annotation with its file, line and first error line', () => {
  const cwd = path.resolve('/r');
  const at = { file: path.join(cwd, 'server', 'a.test.ts'), line: 12, column: 1, nesting: 1 };
  const cause = new Error('timed out waiting for the held message went\n    at until (x.ts:1:1)');
  assert.equal(
    failAnnotation({ ...at, name: 'held, sent', details: { error: { message: 'wrapped', failureType: 'testCodeFailure', cause } } }, cwd),
    '::error file=server/a.test.ts,line=12,title=Test failed::held, sent: timed out waiting for the held message went\n',
  );
  assert.equal(failAnnotation({ ...at, name: 'parent', details: { error: { message: '1 subtest failed', failureType: 'subtestsFailed' } } }, cwd), undefined, 'a parent is named by its subtest');
  assert.equal(
    failAnnotation({ name: 'no file: 100%', nesting: 0, details: { error: { message: '\n\nExpected values:\n1 !== 2' } } }, cwd),
    '::error title=Test failed::no file: 100%25: Expected values:\n',
  );
});

test('in-flight reporter (w7063): on GitHub Actions a run prints one annotation per failing test, none elsewhere', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-annotate-'));
  try {
    const file = path.join(dir, 'fails.test.ts');
    fs.writeFileSync(
      file,
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => {});\ntest('outer', async (t) => { await t.test('inner', () => assert.equal(1, 2)); });\ntest('throws', () => { throw new Error('boom'); });\n",
    );
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: '', FF_TEST_INFLIGHT: '' };
    delete env.NODE_TEST_CONTEXT;
    const run = (gha: string) =>
      spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, '--test-reporter-destination=stdout', file], { encoding: 'utf8', cwd: dir, env: { ...env, GITHUB_ACTIONS: gha } });
    const on = run('true');
    assert.equal(on.status, 1);
    assert.deepEqual(on.stdout.split('\n').filter((l) => l.startsWith('::error')), [
      '::error file=fails.test.ts,line=4,title=Test failed::inner: Expected values to be strictly equal:',
      '::error file=fails.test.ts,line=5,title=Test failed::throws: boom',
    ]);
    assert.doesNotMatch(run('').stdout, /::error/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('in-flight reporter (w11658): a file whose process dies with no failing test says its signal or exit code', { skip: process.platform === 'win32' && 'no signals there' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11658-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.test.mjs'), "import { test } from 'node:test';\ntest('a', async () => { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); });\n");
    fs.writeFileSync(path.join(dir, 'b.test.mjs'), "import { test } from 'node:test';\ntest('b', () => process.exit(7));\n");
    fs.writeFileSync(path.join(dir, 'c.test.mjs'), "import { test } from 'node:test';\ntest('c', () => { throw new Error('boom'); });\n");
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: '', FF_TEST_INFLIGHT: '', GITHUB_ACTIONS: 'true' };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, '--test-reporter-destination=stdout', 'a.test.mjs', 'b.test.mjs', 'c.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
    assert.deepEqual(r.stdout.split('\n').filter((l) => l.startsWith('::error')).map((l) => l.replace(/^::error .*?::/, '')).sort(), [
      'a.test.mjs: test failed (its process was ended by SIGKILL, with no failing test: a crash, or a kill from outside)',
      'b.test.mjs: test failed (its process exited with code 7, with no failing test)',
      'c: boom',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchdog: the tests still running, by file; a file with none left is a process that does not exit', () => {
  const now = 100_000;
  const lines = inflightLines(
    [
      { file: '/r/a.test.ts', name: '/r/a.test.ts', nesting: 0, since: 10_000 },
      { file: '/r/a.test.ts', name: 'hangs', nesting: 0, since: 40_000 },
      { file: '/r/b.test.ts', name: '/r/b.test.ts', nesting: 0, since: 20_000 },
    ],
    now,
  );
  assert.deepEqual(lines.slice(0, 2), ['/r/a.test.ts: running for 90 s', '  hangs: running for 60 s']);
  assert.match(lines[2], /^\/r\/b\.test\.ts: running for 80 s; its tests are done and its process has not exited/);
  assert.match(inflightLines([], now)[0], /no test is running/);
  assert.match(inflightLines([], now, () => false, true)[0], /every test file has ended: node's runner itself is past its last file\. It merges every file's coverage/, 'w8173');
  const plain = inflightLines([], now, () => false)[0];
  assert.match(plain, /past its last file\. It prints the results it held back and exits, in seconds \(no coverage to merge/, 'w8181: a run without coverage (windows.yml) is not told it merges coverage');
  assert.doesNotMatch(plain, /merges every file's coverage/);
});

test('watchdog (w7031): a file named by its relative path is a file, and one whose process has ended is counted, not listed as running', () => {
  const now = 600_000;
  const tests: InflightTest[] = [
    { file: '/w/machine/agentIntegrity.test.ts', name: 'machine/agentIntegrity.test.ts', nesting: 0, since: 0 },
    { file: '/w/machine/agentIntegrity.test.ts', name: 'reads the hooks', nesting: 0, since: 1_000 },
    { file: '/w/server/supervisorWin.test.ts', name: 'server/supervisorWin.test.ts', nesting: 0, since: 400_000 },
    { file: '/w/server/supervisorWin.test.ts', name: 'a daemon stuck mid-exit', nesting: 0, since: 401_000 },
    { file: 'D:\\w\\server\\x.test.ts', name: 'server\\x.test.ts', nesting: 0, since: 2_000 },
  ];
  const procs = [
    { pid: 11, ppid: 10, cmd: '/usr/bin/node --test-coverage-lines=0 --test-isolation=process server/supervisorWin.test.ts' },
    { pid: 12, ppid: 11, cmd: '/usr/bin/pwsh -File /tmp/ffsup-1/run-daemon.ps1' },
  ];
  const live = (f: InflightTest) => procs.some((p) => runsFile(p.cmd, f));
  const lines = inflightLines(tests, now, live);
  assert.deepEqual(lines, [
    'server/supervisorWin.test.ts: running for 200 s (its process is running)',
    '  a daemon stuck mid-exit: running for 199 s',
    "2 more file(s) and 1 test(s) in them are listed as running but their processes have ended: node reports a file's results only after the files before it, so they wait behind the ones above (w7031)",
  ]);
  // Without a process list every file is listed, grouped under its file as before.
  assert.deepEqual(inflightLines(tests, now).slice(0, 2), ['machine/agentIntegrity.test.ts: running for 600 s', '  reads the hooks: running for 599 s']);
  assert.match(inflightLines(tests.slice(0, 1), now, () => false)[0], /^no test file has a process left/);
  // A file's path as its own word, as given or absolute, quoted on Windows; not a longer name that ends the same.
  assert.equal(runsFile('node "D:\\w\\server\\x.test.ts"', tests[4]), true);
  assert.equal(runsFile('node /w/server/supervisorWin.test.ts', tests[2]), true);
  assert.equal(runsFile('node server/xsupervisorWin.test.ts server/supervisorWinHold.test.ts', tests[2]), false);
});

test('watchdog: the processes below the run, not its siblings', () => {
  const procs = [
    { pid: 1, ppid: 0, cmd: 'init' },
    { pid: 10, ppid: 1, cmd: 'node --test' },
    { pid: 11, ppid: 10, cmd: 'node a.test.ts' },
    { pid: 12, ppid: 11, cmd: 'powershell.exe' },
    { pid: 20, ppid: 1, cmd: 'other' },
  ];
  assert.deepEqual(descendants(procs, 10).map((p) => p.pid), [11, 12]);
});


// FF_HANG_PID: the file writes its pid there. FF_HANG_GRANDCHILD: it starts a detached process (in no job of node's, like
// one PowerShell's Start-Process makes) that lives 60 s, and writes that one's pid there.
const HANG_TEST = "import { test } from 'node:test';\nimport fs from 'node:fs';\nimport { spawn } from 'node:child_process';\nif (process.env.FF_HANG_PID) fs.writeFileSync(process.env.FF_HANG_PID, String(process.pid));\nif (process.env.FF_HANG_GRANDCHILD) fs.writeFileSync(process.env.FF_HANG_GRANDCHILD, String(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' }).pid));\ntest('quick', () => {});\ntest('waits forever', () => new Promise(() => setInterval(() => {}, 1000)));\n";

/**
 * Run the watchdog over a test file that hangs. Its time: the deadline, then GRACE_MS, in which the watchdog names what
 * hung and ends the run whatever WMI does, then 20 s for its node processes to start and end (on Windows GRACE_KILL_MS,
 * 2 s, of it goes to the tree's taskkill before the runner is killed). Before w7716 the watchdog
 * could wait 60 s on its list and 60 s on taskkill. When WMI stalled on a loaded runner (run 46894100435, shard 4/4),
 * this test stopped the watchdog mid-list at 43 s (status null), before the watchdog's own stop.
 */
function hangRun(dir: string, minutes: number, extra: NodeJS.ProcessEnv = {}) {
  // Coverage off below: the watchdog ends these node processes by force, and one ended while it writes its coverage
  // file leaves it empty (w906). An empty NODE_V8_COVERAGE, as node copies a missing one into every child. And no
  // NODE_TEST_CONTEXT, with which a node --test inside a test file runs no files.
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: '', FF_TEST_INFLIGHT: path.join(dir, 'inflight.json'), ...extra };
  delete env.NODE_TEST_CONTEXT;
  const file = path.join(dir, 'hang.test.ts');
  fs.writeFileSync(file, HANG_TEST);
  const r = spawnSync(process.execPath, [WATCHDOG, '--minutes', String(minutes), '--', process.execPath, '--test', `--test-reporter=${REPORTER}`, '--test-reporter-destination=stdout', file], {
    encoding: 'utf8',
    env,
    timeout: minutes * 60_000 + GRACE_MS + 20_000,
  });
  return { ...r, why: r.status === null ? `the watchdog itself did not end in time (${r.signal}); its stderr:\n${r.stderr}` : r.stderr };
}

// Three runs at most: 3 + 15 + 45 s of deadlines and 3 x 40 s, 183 s, over the file caps; only a run that keeps ending
// before its hang began (w1758) goes past the first, and one that reaches its hang ends within its deadline + GRACE_MS.
test('watchdog: a hung run is ended at its deadline with exit 124, naming the test that hung', { timeout: 200_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-watchdog-'));
  try {
    // The run must reach the hanging test before the deadline. Two node processes start first, and on a loaded runner
    // that took longer than 3 s: the file was 1 s old at the deadline, 'waits forever' not yet started (w1758; here 22 of
    // 24 runs beside 24 busy processes). A run that ended before its hang began goes again with a longer deadline; one
    // that never names the hung test still fails, at the last.
    const reached = (stderr: string) => /waits forever: running/.test(stderr);
    let r = hangRun(dir, 0.05);
    for (const minutes of [0.25, 0.75]) if (r.status === 124 && !reached(r.stderr)) r = hangRun(dir, minutes);
    assert.equal(r.status, 124, r.why);
    assert.match(r.stderr, /WATCHDOG: the run is still going/);
    assert.match(r.stderr, /hang\.test\.ts: running for \d+ s( \(its process is running\))?\n\s+waits forever: running for \d+ s/);
    assert.doesNotMatch(r.stderr, /quick: running/, 'a finished test is not listed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7716: a process list that never answers, even past its kill (a stalled WMI), still ends the run with exit 124 within GRACE_MS', { timeout: 90_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-watchdog-'));
  try {
    // The list's stand-in answers nothing for 45 s and its own time is longer, so it is still unanswered at GRACE_MS: like a
    // PowerShell stuck in WMI, which outlives its timeout's kill (server/probeGuard.ts).
    // hangRun's own time (3 + 20 + 20 s) is under the stand-in's 45 s, so a 124 shows the watchdog did not wait for it.
    const pidFile = path.join(dir, 'hang.pid');
    const grandFile = path.join(dir, 'grandchild.pid');
    const win = process.platform === 'win32';
    const r = hangRun(dir, 0.05, { FF_WATCHDOG_LIST_CMD: JSON.stringify([process.execPath, '-e', 'setTimeout(() => {}, 45000)']), FF_WATCHDOG_LIST_TIMEOUT_MS: '60000', FF_HANG_PID: pidFile, ...(win ? { FF_HANG_GRANDCHILD: grandFile } : {}) });
    assert.equal(r.status, 124, r.why);
    assert.match(r.stderr, /WATCHDOG: the run is still going/);
    assert.match(r.stderr, new RegExp(`\\(no process list: it did not answer in ${GRACE_MS / 1000} s\\)`));
    assert.match(r.stderr, /it is ended now, without waiting on the process list/);
    // The hung test's own process is ended with the run, not left behind (it may take a moment to go).
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0, 'the hung test wrote its pid');
    const alive = (p: number) => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    };
    // On Windows also a detached grandchild, which only the grace path's taskkill /T reaches (a Mac or Linux kills the
    // process group, and the hung test's file is in it).
    const pids = [pid, ...(win ? [Number(fs.readFileSync(grandFile, 'utf8'))] : [])];
    const until = Date.now() + 10_000;
    while (pids.some(alive) && Date.now() < until) spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);
    for (const p of pids) assert.equal(alive(p), false, `process ${p} of the hung run is gone (the hung test ${pid})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('w7716: a run that ends by itself after its deadline, before the process list answers, still says what was running', { timeout: 120_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-watchdog-'));
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_V8_COVERAGE: '',
      FF_TEST_INFLIGHT: path.join(dir, 'inflight.json'),
      FF_WATCHDOG_LIST_CMD: JSON.stringify([process.execPath, '-e', 'setTimeout(() => {}, 15000)']),
      FF_WATCHDOG_LIST_TIMEOUT_MS: '60000',
    };
    delete env.NODE_TEST_CONTEXT;
    // The file's one test passes 5 s after the deadline and the run ends, while the list's stand-in, started at the
    // deadline, waits 15 s (under GRACE_MS). It must be running at the deadline: on a loaded runner node can take longer
    // than 3 s to start it (w1758), so a run that did not reach it goes again with a 12 s deadline.
    const file = path.join(dir, 'late.test.ts');
    const run = (deadlineS: number) => {
      fs.writeFileSync(file, `import { test } from 'node:test';\ntest('slow', () => new Promise((r) => setTimeout(r, ${(deadlineS + 5) * 1000})));\n`);
      return spawnSync(process.execPath, [WATCHDOG, '--minutes', String(deadlineS / 60), '--', process.execPath, '--test', `--test-reporter=${REPORTER}`, '--test-reporter-destination=stdout', file], { encoding: 'utf8', env, timeout: (deadlineS + 30) * 1000 });
    };
    let r = run(3);
    if (r.status === 124 && !/slow: running/.test(r.stderr)) r = run(12);
    assert.equal(r.status, 124, r.stderr);
    assert.match(r.stderr, /slow: running for \d+ s/);
    assert.match(r.stderr, /WATCHDOG: the run outlived its deadline \([\d.]+ min\) and ended by itself \d+ s later, before the process list answered/);
    assert.match(r.stderr, /\(no process list: the run ended before it answered\)/);
    // What was running is read at the deadline, not after the run ended: no finished file called a stuck process, no
    // negative age (both seen when it was read at the end).
    assert.doesNotMatch(r.stderr, /has not exited|running for -/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('watchdog: a bad FF_WATCHDOG_LIST_CMD is refused before the run starts, not at its deadline', () => {
  const r = spawnSync(process.execPath, [WATCHDOG, '--minutes', '1', '--', process.execPath, '-e', 'process.exit(0)'], { encoding: 'utf8', env: { ...process.env, FF_WATCHDOG_LIST_CMD: 'not json' }, timeout: 30_000 });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /test-watchdog: /);
});

test('watchdog: a run inside its deadline keeps its own exit code', () => {
  const ok = spawnSync(process.execPath, [WATCHDOG, '--minutes', '1', '--', process.execPath, '-e', 'process.exit(3)'], { encoding: 'utf8', env: { ...process.env, NODE_V8_COVERAGE: '' } });
  assert.equal(ok.status, 3);
  const usage = spawnSync(process.execPath, [WATCHDOG, '--', process.execPath], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
});

test('w11832: cleanPsPolicyProbes removes PowerShell AppLocker probe files and leaves everything else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ps-probe-'));
  try {
    fs.writeFileSync(path.join(dir, '__PSScriptPolicyTest_kbwbqfvv.kpv.ps1'), '');
    fs.writeFileSync(path.join(dir, '__PSScriptPolicyTest_mwbuloio.nln.psm1'), '');
    fs.writeFileSync(path.join(dir, 'keep.ps1'), 'x');
    fs.mkdirSync(path.join(dir, '__PSScriptPolicyTest_12345678.abc.ps1'));
    assert.equal(cleanPsPolicyProbes(dir), 2);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['__PSScriptPolicyTest_12345678.abc.ps1', 'keep.ps1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
