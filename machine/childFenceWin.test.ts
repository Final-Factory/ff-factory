/**
 * The live worker-fence tests (childGit.test.ts, fenceGuard.test.ts, childFenceStart.test.ts; w11555; closedFenced.test.ts, w11561) as a signed-in person's daemon runs them on
 * Windows: a Medium token with Administrators deny-only and no privilege but SeChangeNotify. A GitHub runner's own token
 * passes every integrity label, so there they skip, and this is their only run.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { testsAsDaemon } from '../server/lowRunTest.ts';
import { tmpDir } from '../server/testTmp.ts';
import { ELEVATED, win } from './fencedTestKit.ts';

test('the live fence tests hold for an unelevated daemon', { skip: !win && 'needs Windows', timeout: 290_000 }, (t) => {
  const files = ['childGit', 'fenceGuard', 'childFenceStart', 'closedFenced'].map((n) => path.join(import.meta.dirname, `${n}.test.ts`));
  const { status, out, err } = testsAsDaemon(tmpDir('w11555-win-', t), files);
  assert.equal(status, 0, `${err}\n${out.slice(-12_000)}`);
  assert.ok(!out.includes(ELEVATED), out);
  // One is left out on Windows: the junction swapped again and again (childGit.test.ts).
  assert.match(out, /^\S+ skipped 1\r?$/m, out);
});
