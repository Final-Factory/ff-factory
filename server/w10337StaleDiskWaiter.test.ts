import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ffuSlotFreeOf, ffuSlotsFullOf } from '../shared/capacity.ts';
import type { FfuSlotsReport } from '../shared/types.ts';

// m3, 2026-12-23 22:08 to 22:11Z: its four ffu slots free, 47 GB free, no agent mid-turn, and still "waiting on FFU disk
// admission": a waiter stays in the report 30 minutes after it last asked, and placement counted it all that time.
const GB = 1024 ** 3;
const report = (seen: string): FfuSlotsReport => ({
  at: '2026-12-23T22:10:00.000Z',
  max: 4,
  slots: ['slot1', 'slot2', 'slot3', 'slot4'].map((id) => ({ id, free: true, stale: false })),
  waiters: [{ session: 'w-disk', since: '2026-12-23T21:40:00.000Z', seen, disk: true }],
});

test('w10337: a disk waiter that stopped asking does not keep a computer with free slots and room from new FFU work', () => {
  const r = report('2026-12-23T21:50:00.000Z');
  assert.equal(ffuSlotsFullOf(r, 0, 47 * GB), undefined);
  assert.equal(ffuSlotFreeOf(r, 0, 47 * GB), true);
});

test('w10337: a disk waiter still asking at the report does, however old the report is', () => {
  const r = report('2026-12-23T22:09:30.000Z');
  assert.match(ffuSlotsFullOf(r, 0, 47 * GB)!, /waiting on FFU disk admission \(w8726\)/);
  assert.equal(ffuSlotFreeOf(r, 0, 47 * GB), false);
});

test('w10337: the 3 minutes end exactly where the slot line\'s own count of waiters still asking ends; an unreadable time counts as stopped', () => {
  assert.equal(ffuSlotFreeOf(report('2026-12-23T22:07:00.001Z'), 0, 47 * GB), false);
  assert.equal(ffuSlotFreeOf(report('2026-12-23T22:07:00.000Z'), 0, 47 * GB), true);
  assert.equal(ffuSlotFreeOf(report('?'), 0, 47 * GB), true);
});
