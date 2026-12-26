/**
 * The live worker-fence tests (childGit.test.ts, fenceGuard.test.ts, childFenceStart.test.ts; w11555; closedFenced.test.ts, w11561) as a signed-in person's daemon runs them on
 * Windows: a Medium token with Administrators deny-only and no privilege but SeChangeNotify. A GitHub runner's own token
 * passes every integrity label, so there they skip, and this is their only run.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { LOWRUN } from '../server/lowRunTest.ts';
import { tmpDir } from '../server/testTmp.ts';
import { ELEVATED, win } from './fencedTestKit.ts';

const DAEMON_RUN = LOWRUN.replace('S-1-16-4096', 'S-1-16-8192').replace('120000', '270000');

test('the live fence tests hold for an unelevated daemon', { skip: !win && 'needs Windows', timeout: 290_000 }, (t) => {
  assert.ok(DAEMON_RUN.includes('S-1-16-8192') && DAEMON_RUN.includes('270000') && !DAEMON_RUN.includes('S-1-16-4096'));
  const dir = tmpDir('w11555-win-', t);
  const at = (n: string) => path.join(dir, n);
  fs.writeFileSync(at('run.ps1'), DAEMON_RUN);
  const files = ['childGit', 'fenceGuard', 'childFenceStart', 'closedFenced'].map((n) => `"${path.join(import.meta.dirname, `${n}.test.ts`)}"`);
  fs.writeFileSync(at('cmd.txt'), `"${process.execPath}" --import ./scripts/testEnv.ts --test --test-reporter=spec --test-timeout=240000 ${files.join(' ')}`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // else the inner runner reports to this one and prints nothing
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', at('run.ps1'), at('cmd.txt'), at('out.txt'), path.join(import.meta.dirname, '..')], { env, encoding: 'utf8', windowsHide: true, timeout: 280_000 });
  const out = fs.existsSync(at('out.txt')) ? fs.readFileSync(at('out.txt'), 'utf8') : '';
  assert.equal(r.status, 0, `${r.error ?? ''}${r.stderr}${r.stdout}\n${out.slice(-12_000)}`);
  assert.ok(!out.includes(ELEVATED), out);
  // One is left out on Windows: the junction swapped again and again (childGit.test.ts).
  assert.match(out, /^\S+ skipped 1\r?$/m, out);
});
