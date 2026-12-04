import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEST_QUIET_FLOOR_MS, UPDATE_WAIT, updateWaitFor } from './worker.ts';

test('w8201: only a test install shortens the update wait with testUpdateQuietMs, and never lengthens it', () => {
  const testRoot = { leftovers: false };
  assert.deepEqual(updateWaitFor({}, { ...testRoot, testUpdateQuietMs: 30_000 }), { ...UPDATE_WAIT, quietMs: 30_000 });
  // An ordinary root keeps the w7646 wait whatever its daemon.json says.
  assert.deepEqual(updateWaitFor({}, { testUpdateQuietMs: 30_000 }), UPDATE_WAIT);
  // w7042: a root installed as an ordinary one, whose leftovers: false came from the machine config file.
  assert.deepEqual(updateWaitFor({ testInstall: false }, { ...testRoot, testUpdateQuietMs: 30_000 }), UPDATE_WAIT);
  // Absent, zero, negative, not a number, or longer than UPDATE_WAIT: UPDATE_WAIT's quietMs.
  for (const v of [undefined, 0, -5, 'soon', '30000', true, [30_000], Number.NaN, 60 * 60_000]) assert.equal(updateWaitFor({}, { ...testRoot, testUpdateQuietMs: v }).quietMs, UPDATE_WAIT.quietMs, String(v));
  // A tiny value is held at the floor; maxMs never moves.
  assert.equal(updateWaitFor({}, { ...testRoot, testUpdateQuietMs: 1 }).quietMs, TEST_QUIET_FLOOR_MS);
  assert.equal(updateWaitFor({}, { ...testRoot, testUpdateQuietMs: 1_000 }).maxMs, UPDATE_WAIT.maxMs);
  // A copy each time: a caller cannot change UPDATE_WAIT.
  assert.notEqual(updateWaitFor({}, {}), UPDATE_WAIT);
});
