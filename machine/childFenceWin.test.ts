/**
 * The live worker-fence tests (childGit.test.ts, fenceGuard.test.ts, childFenceStart.test.ts; w11555; closedFenced.test.ts, w11561) as a signed-in person's daemon runs them on
 * Windows: a Medium token with Administrators deny-only and no privilege but SeChangeNotify. A GitHub runner's own token
 * passes every integrity label, so there they skip, and this is their only run.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { lowRunner, testsAsDaemon } from '../server/lowRunTest.ts';
import { tmpDir } from '../server/testTmp.ts';
import { ELEVATED, fencedSession, win } from './fencedTestKit.ts';

test('the live fence tests hold for an unelevated daemon', { skip: !win && 'needs Windows', timeout: 290_000 }, (t) => {
  const fenced = fencedSession();
  if (fenced) return t.skip(fenced);
  const files = ['childGit', 'fenceGuard', 'childFenceStart', 'closedFenced'].map((n) => path.join(import.meta.dirname, `${n}.test.ts`));
  const { status, out, err } = testsAsDaemon(tmpDir('w11555-win-', t), files);
  assert.equal(status, 0, `${err}\n${out.slice(-12_000)}`);
  assert.ok(!out.includes(ELEVATED), out);
  // One is left out on Windows: the junction swapped again and again (childGit.test.ts).
  assert.match(out, /^\S+ skipped 1\r?$/m, out);
});

test('fencedSession: only a level below Medium stops a daemon run; an unread one does not', () => {
  assert.match(fencedSession('low') ?? '', /already inside the worker fence \(low integrity\)/);
  assert.ok(fencedSession('untrusted'));
  for (const l of ['medium', 'high', 'system', undefined]) assert.equal(l ? fencedSession(l) : win ? undefined : fencedSession(), undefined);
});

test("from a worker's own session the live fence tests skip and say why, and a daemon run says why it cannot start", { skip: !win && 'needs Windows', timeout: 280_000 }, (t) => {
  const fenced = fencedSession();
  if (fenced) return t.skip(fenced);
  const dir = tmpDir('w11579-low-', t);
  const temp = path.join(dir, 'temp');
  fs.mkdirSync(temp);
  const label = spawnSync('icacls', [temp, '/setintegritylevel', '(OI)(CI)L'], { encoding: 'utf8', windowsHide: true });
  assert.equal(label.status, 0, label.stderr);
  const low = lowRunner(path.join(dir, 'bin'));
  const repo = path.join(import.meta.dirname, '..');
  const at = `cd /d "${repo}" && set "TEMP=${temp}" && set "TMP=${temp}" && set "NODE_TEST_CONTEXT=" && set "NODE_V8_COVERAGE="`;
  const node = `"${process.execPath}" --import ./scripts/testEnv.ts --no-warnings`;

  const skipped = low(`${at} && ${node} --test --test-reporter=spec --test-name-pattern="inside the main fence" machine/projectFence.test.ts`);
  assert.equal(skipped.launch, undefined);
  assert.equal(skipped.status, 0, skipped.out);
  assert.match(skipped.out, /already inside the worker fence \(low integrity\)/, skipped.out);
  assert.match(skipped.out, /^\S+ skipped 1\r?$/m, skipped.out);

  const script = path.join(dir, 'daemonRun.ts');
  fs.writeFileSync(script, `import { testsAsDaemon } from ${JSON.stringify(pathToFileURL(path.join(repo, 'server', 'lowRunTest.ts')).href)};
console.log(JSON.stringify(testsAsDaemon(process.argv[2]!, ['no-such.test.ts'])));`);
  const refused = low(`${at} && ${node} "${script}" "${temp}"`);
  assert.match(refused.out, /"status":97,"out":""/, refused.out);
  assert.match(refused.out, /(SetTokenInformation|CreateProcessAsUser) failed: \d+/, refused.out);
  t.diagnostic(refused.out.trim());
});
