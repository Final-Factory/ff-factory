// w10866: the per-minute passes read every computer's places as few times as their facts change. Counts, never times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import type { PlaceAgain } from './placeAgain.ts';

const AT = '2026-12-24T05:00:00.000Z';
type Inside = { placesWork(): unknown; placeAgain: PlaceAgain };

test('w10866: the ffu move offer works a computer\'s claims out once, not once per sandbox', async (t) => {
  const { agents } = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { placeAgain } = agents as unknown as Inside;
  const before = placeAgain.claimsMade;
  assert.deepEqual(agents.ffuMovePass(Date.now()), []);
  assert.equal(placeAgain.claimsMade - before, 1);
});

test('w10866: a release pass with nothing pressing reads the places once, for the queued work and pair runs together', async (t) => {
  const { store, agents } = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  putRequests(store, [
    { id: 'w1', status: 'queued', queuedFor: { at: AT }, priority: 'high' },
    { id: 'w2', status: 'queued', queuedFor: { at: AT }, pair: { legs: 2 } },
  ]);
  const a = agents as unknown as Inside;
  const real = a.placesWork.bind(agents);
  let reads = 0;
  a.placesWork = () => (reads++, real());
  a.placeAgain.tick();
  assert.equal(reads, 1);
});
