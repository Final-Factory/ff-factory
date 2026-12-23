import assert from 'node:assert/strict';
import test from 'node:test';
import { runCiQueueSimSweep } from './ciQueueSim.ts';

const SEEDS = [1, 2, 3, 4, 5];

test('w10758 simulator: baseline reproduces death-spiral collapse at 200 waiting PRs', () => {
  const b25 = runCiQueueSimSweep({ standingBacklog: 25, persistRecheckCap: false }, SEEDS);
  const b200 = runCiQueueSimSweep({ standingBacklog: 200, persistRecheckCap: false }, SEEDS);
  assert.ok(b25.mergesPerHour >= 5.5 && b25.mergesPerHour <= 7.5, `expected realistic baseline at 25, got ${b25.mergesPerHour}`);
  assert.ok(b200.rateLimitedPct >= 90, `expected API exhaustion at 200 waiting in baseline, got ${b200.rateLimitedPct}%`);
  assert.ok(b200.mergesPerHour < 1.0, `expected baseline collapse at 200 waiting, got ${b200.mergesPerHour} merges/h`);
});

test('w10758 simulator regression: merges/h at 200 and 500 waiting never falls clearly below 25 waiting', () => {
  const liveFixes = {
    skipHeldPoll: true,
    immediateMergeOnGreen: true,
    recheckExclusive: true,
    backfillOnConflict: true,
    persistRecheckCap: true,
  };
  const b25 = runCiQueueSimSweep({ ...liveFixes, standingBacklog: 25 }, SEEDS);
  const b200 = runCiQueueSimSweep({ ...liveFixes, standingBacklog: 200 }, SEEDS);
  const b500 = runCiQueueSimSweep({ ...liveFixes, standingBacklog: 500 }, SEEDS);

  assert.equal(b25.rateLimitedPct, 0, '25 waiting should never hit GitHub rate limit');
  assert.equal(b200.rateLimitedPct, 0, '200 waiting should never hit GitHub rate limit');
  assert.equal(b500.rateLimitedPct, 0, '500 waiting should never hit GitHub rate limit');

  // Automated anti-death-spiral invariant (w10758): merges/h at 200 (and 500) must stay within 10% of 25 waiting.
  assert.ok(
    b200.mergesPerHour >= b25.mergesPerHour * 0.9,
    `death spiral regression: merges/h fell from ${b25.mergesPerHour} at 25 waiting to ${b200.mergesPerHour} at 200 waiting`,
  );
  assert.ok(
    b500.mergesPerHour >= b25.mergesPerHour * 0.9,
    `death spiral regression: merges/h fell from ${b25.mergesPerHour} at 25 waiting to ${b500.mergesPerHour} at 500 waiting`,
  );
  assert.ok(
    b200.gatesPerMerge <= b25.gatesPerMerge * 1.1,
    `gates/merge regression: rose from ${b25.gatesPerMerge} at 25 waiting to ${b200.gatesPerMerge} at 200 waiting`,
  );
});
