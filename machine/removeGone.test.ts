// w8518: the daemon's run of `worker.ts prompt-rules --remove-gone` for a worker (machine/removeGone.ts), and the CLI's
// words when root.json cannot be read (worker.ts manifestProblem).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OUTPUT_CAP, removeGoneCommand, runRemoveGone } from './removeGone.ts';
import { manifestProblem } from '../scripts/worker/worker.ts';

test('w8518: the daemon runs worker.ts in its install checkout on its own root, with its TypeScript flags', () => {
  const args = removeGoneCommand({ appDir: 'F:\\ffw\\daemon', root: 'F:\\ffw', nodeArgs: ['--experimental-strip-types'] });
  assert.deepEqual(args, ['--experimental-strip-types', path.join('F:\\ffw\\daemon', 'src', 'scripts', 'worker', 'worker.ts'), 'prompt-rules', '--root', 'F:\\ffw', '--remove-gone']);
});

test('w8518: the run answers its whole output, ok on exit 0, the exit code otherwise, and ends a run past its limit', async () => {
  const node = process.execPath;
  const ok = await runRemoveGone({ node, args: ['-e', "console.log('Before:'); console.error('removed: r1'); console.log('After:')"], cwd: os.tmpdir() });
  assert.equal(ok.ok, true, ok.error ?? '');
  assert.deepEqual(ok.output.split(/\r?\n/).sort(), ['After:', 'Before:', 'removed: r1']);
  let streamed = '';
  await runRemoveGone({ node, args: ['-e', "console.log('Before:')"], cwd: os.tmpdir(), onOutput: (s) => (streamed += s) });
  assert.match(streamed, /^Before:/, 'each piece goes to onOutput as it comes');
  const bad = await runRemoveGone({ node, args: ['-e', "console.log('Before:'); process.exit(3)"], cwd: os.tmpdir() });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'prompt-rules --remove-gone exited 3');
  assert.equal(bad.output, 'Before:');
  const slow = await runRemoveGone({ node, args: ['-e', "console.log('Before:'); setTimeout(() => {}, 60000)"], cwd: os.tmpdir(), timeoutMs: 5000 });
  assert.equal(slow.ok, false);
  assert.match(slow.error!, /did not end within .* it was ended/);
  assert.equal(slow.output, 'Before:');
  const big = await runRemoveGone({ node, args: ['-e', `process.stdout.write('x'.repeat(${OUTPUT_CAP + 5000}))`], cwd: os.tmpdir() });
  assert.equal(big.ok, true);
  assert.match(big.output, new RegExp(`\\[output cut at ${OUTPUT_CAP} characters\\]$`));
  const none = await runRemoveGone({ node: path.join(os.tmpdir(), 'no-such-node-w8518.exe'), args: [], cwd: os.tmpdir() });
  assert.equal(none.ok, false);
  assert.ok(none.error, 'a missing program is a failed run with its reason, never a throw');
});

test("w8518: --remove-gone says why root.json gave nothing: missing, unreadable (access denied), or broken", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8518-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(manifestProblem(path.join(dir, 'none')), 'holds no worker install');
  fs.writeFileSync(path.join(dir, 'root.json'), '{ not json');
  assert.match(manifestProblem(dir), /^cannot read root\.json \(/);
  fs.writeFileSync(path.join(dir, 'root.json'), '\uFEFF{}');
  assert.equal(manifestProblem(dir), 'reads');
  // An ACL that refuses this account (BEAST's agent account on F:\ffw\root.json) reads EPERM or EACCES.
  const denied = Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
  t.mock.method(fs, 'readFileSync', () => {
    throw denied;
  });
  assert.match(manifestProblem(dir), /^cannot read root\.json \(access denied\)/);
  denied.code = 'EACCES';
  assert.match(manifestProblem(dir), /^cannot read root\.json \(access denied\)/);
});
