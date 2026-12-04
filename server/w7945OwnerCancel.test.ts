// w7945 (review 15): an owner's cancel of an ffu run, read by the portal (rollup refused, Actions runs path) while the run is
// still in_progress because crosscompare (scheduled after the cancel) is queued. Jobs copied from Final-Factory/ffu run
// 47145167276 (gh api, read 2026-12-03): 11 jobs cancelled at 16:00:03Z with no runner, 3 skipped, crosscompare
// 16:00:03Z-16:09:52Z. Mid-window (say 16:02Z) crosscompare is not completed yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ghChecks, ownerCancel } from './blockerWatch.ts';

const c = (name: string) => ({ name, status: 'completed', conclusion: 'cancelled', runner_name: '', started_at: '2026-12-03T15:59:22Z', completed_at: '2026-12-03T16:00:03Z', labels: [] as string[] });
const s = (name: string) => ({ name, status: 'completed', conclusion: 'skipped', runner_name: null, started_at: '2026-12-03T15:59:22Z', completed_at: '2026-12-03T15:59:22Z', labels: [] as string[] });
const MID = [
  ...['check-oracle', 'check (Windows)', 'release (ffu-windows)', 'test (ffu-windows)', 'hashcheck (ffu-linux)', 'clippy (ffu-windows)', 'check-release', 'hashcheck (ffu-windows)', 'release (ffu-linux-biscuit)', 'check (Linux)', 'lint'].map(c),
  ...['select', 'gate-gpu', 'gate'].map(s),
  { name: 'crosscompare', status: 'queued', conclusion: null, runner_name: null, started_at: '2026-12-03T16:00:03Z', completed_at: null, labels: [] as string[] },
];
const AFTER = MID.map((j) => (j.name === 'crosscompare' ? { ...j, status: 'completed', conclusion: 'cancelled', completed_at: '2026-12-03T16:09:52Z' } : j));

const portalGh = (jobs: object[], runStatus: string, runConclusion: string | null) => async (_cmd: string, args: string[]) => {
  const a = args.join(' ');
  if (a.includes('statusCheckRollup')) return { code: 1, stdout: '', stderr: 'Resource not accessible by personal access token' };
  if (a.includes('state,headRefOid')) return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'c'.repeat(40) }), stderr: '' };
  if (a.includes('/actions/runners')) return { code: 1, stdout: '', stderr: 'HTTP 403' };
  if (a.includes('/jobs')) return { code: 0, stdout: JSON.stringify({ jobs }), stderr: '' };
  if (a.includes('actions/runs?head_sha')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 47145167276, name: 'ci', status: runStatus, conclusion: runConclusion }] }), stderr: '' };
  return { code: 1, stdout: '', stderr: `unexpected ${a}` };
};

test('w7945: an owner cancel of an ffu batch run read while crosscompare is still queued reads cancelled, with the cancelId of the finished run (review 15)', async () => {
  const ref = 'Final-Factory/ffu#1600';
  const mid = await ghChecks(ref, portalGh(MID, 'in_progress', null) as never, () => true);
  const after = await ghChecks(ref, portalGh(AFTER, 'completed', 'cancelled') as never, () => true);
  assert.equal(mid.cancelled, true, mid.text);
  assert.match(mid.text, /cancelled, not failed/);
  assert.doesNotMatch(mid.text, /w3272/);
  assert.equal(after.cancelled, true);
  assert.equal(mid.cancelId, after.cancelId, 'the finished run is the same cancel, never a second wake');
});

test('w7945: fail-fast still reads a real failure, or a cancel after a leg ran 5 min or more on a runner, as failed (review 15)', async () => {
  const ref = 'Final-Factory/ffu#1600';
  const failedLeg = MID.map((j) => (j.name === 'lint' ? { ...j, conclusion: 'failure', runner_name: 'r1' } : j));
  const r1 = await ghChecks(ref, portalGh(failedLeg, 'in_progress', null) as never, () => true);
  assert.equal(r1.cancelled, undefined);
  assert.match(r1.text, /failed/);
  const longLeg = MID.map((j) => (j.name === 'lint' ? { ...j, runner_name: 'r1', started_at: '2026-12-03T14:30:00Z' } : j));
  assert.equal(ownerCancel(longLeg), false);
  assert.equal(ownerCancel(MID), true);
  assert.equal(ownerCancel([]), false);
});
