import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UPDATE_WAIT, updateWaitFor } from './worker.ts';

test('w8201: only a test install shortens the update wait with testUpdateQuietMs, and never lengthens it', () => {
  const test = { leftovers: false };
  assert.deepEqual(updateWaitFor({}, { ...test, testUpdateQuietMs: 60_000 }), { ...UPDATE_WAIT, quietMs: 60_000 });
  // An ordinary root keeps the w7646 wait whatever its daemon.json says.
  assert.equal(updateWaitFor({}, { testUpdateQuietMs: 60_000 }), UPDATE_WAIT);
  // w7042: a root installed as an ordinary one, whose leftovers: false came from the machine config file.
  assert.equal(updateWaitFor({ testInstall: false }, { ...test, testUpdateQuietMs: 60_000 }), UPDATE_WAIT);
  // Absent, zero, junk or longer: UPDATE_WAIT's quietMs.
  for (const v of [undefined, 0, -5, 'soon', 60 * 60_000]) assert.equal(updateWaitFor({}, { ...test, testUpdateQuietMs: v }).quietMs, UPDATE_WAIT.quietMs, String(v));
  assert.equal(updateWaitFor({}, { ...test, testUpdateQuietMs: 1_000 }).maxMs, UPDATE_WAIT.maxMs);
});
