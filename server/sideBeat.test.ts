import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SIDE_FRESH_MS, SIDE_KEEP_MS, keptBySideBeat, parseSideBeat } from './sideBeat.ts';

test('w8416: a fresh side beat of a held main loop keeps the link', () => {
  assert.equal(keptBySideBeat({ at: 1000, mainAgeMs: 50_000 }, 6000), true);
});

test('w8416: no side beat, a stale one or a hold near the freeze watch kill drops it as before', () => {
  assert.equal(keptBySideBeat(undefined, 0), false);
  assert.equal(keptBySideBeat({ at: 0, mainAgeMs: 20_000 }, SIDE_FRESH_MS + 1), false, 'stale');
  assert.equal(keptBySideBeat({ at: 0, mainAgeMs: SIDE_KEEP_MS - 5000 }, 6000), false, 'past the keep limit counting the time since');
  assert.equal(keptBySideBeat({ at: 0, mainAgeMs: SIDE_KEEP_MS - 5000 }, 4000), true);
});

test('w8416: the beat body is checked', () => {
  assert.deepEqual(parseSideBeat({ mainAgeMs: 61_000 }, 5), { at: 5, mainAgeMs: 61_000 });
  for (const b of [null, {}, { mainAgeMs: -1 }, { mainAgeMs: 'x' }, { mainAgeMs: Infinity }]) assert.equal(parseSideBeat(b, 5), undefined);
});
