import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until, type WaitClock } from './testWait.ts';

/** A clock of the test's own: each sleep takes what was asked, and the one numbered `stallAt` takes `stallMs` more. */
function fakeClock(stallAt = 0, stallMs = 0) {
  let t = 0;
  let sleeps = 0;
  const clock: WaitClock = {
    now: () => t,
    sleep: async (ms) => {
      t += ms + (++sleeps === stallAt ? stallMs : 0);
    },
  };
  return { clock, now: () => t, sleeps: () => sleeps };
}

test('w10436: until() does not give up on the first look after a stall longer than its limit', async () => {
  const c = fakeClock(3, 60_000);
  // Done a few turns of the event loop after the stall, as work that was due when it ended.
  await until(() => c.sleeps() >= 8, 'the work', 4000, c.clock);
  assert.equal(c.sleeps(), 8);
  assert.ok(c.now() > 60_000);
});

test('w10436: until() still fails what never happens after its limit of running time, and says how long it stalled', async () => {
  const c = fakeClock();
  await assert.rejects(until(() => false, 'the work', 400, c.clock), /^Error: timed out waiting for the work \(405 ms running\)$/);
  assert.equal(c.now(), 405);
  const s = fakeClock(3, 10_000);
  await assert.rejects(until(() => false, 'the work', 400, s.clock), /^Error: timed out waiting for the work \(\d+ ms running, 9955 ms stalled\)$/);
});
