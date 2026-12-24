import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FFU_PLACED_GRACE_MS, ffuComing, ffuPlacedSince, ffuSlotFreeOf, ffuSlotsFullOf, isStartedBuildsWhy } from '../shared/capacity.ts';
import type { FfuSlotsReport } from '../shared/types.ts';
import { readSlotState, releaseSlot, slotsReport, takeSlot } from '../machine/ffuSlots.ts';
import { DiskRefusals, HOLD_LOG_MINUTES } from './diskRefusals.ts';
import { NOW, deps, world } from './ffuSlotsTestKit.ts';

// m3, 2026-12-24 06:47Z: 34.2 GB free, its slots free, and no FFU work placed: 14 GB was kept for a worker resumed at 06:25Z only
// to merge its PR. The daemon had asked for a slot as it started, was refused, and left it in line; it finished at 06:27Z.
const GB = 1024 ** 3;
const m3 = (o: Partial<FfuSlotsReport> = {}): FfuSlotsReport => ({
  at: '2026-12-24T06:46:00.000Z',
  max: 4,
  slots: ['slot1', 'slot2', 'slot3', 'slot4'].map((id) => ({ id, free: true, stale: false })),
  ...o,
});
const inLine = (seen: string) => [{ session: 'w-line', since: '2026-12-24T06:25:35.000Z', seen }];
const place = (r: FfuSlotsReport, workers: { id: string; createdAt: string }[], freeGB: number) => ffuSlotsFullOf(r, ffuPlacedSince(r, workers), freeGB * GB, 15);

test('w10337: a worker refused a slot at its start that never asked again keeps no disk and no slot', () => {
  const r = m3({ waiters: inLine('2026-12-24T06:25:35.000Z') });
  assert.equal(ffuPlacedSince(r, []), 0);
  assert.equal(place(r, [], 34.2), undefined);
  assert.equal(ffuSlotFreeOf(r, ffuPlacedSince(r, []), 34.2 * GB, 15), true);
});

test('w10337: one still asking for a slot at the report keeps its 14 GB', () => {
  const r = m3({ waiters: inLine('2026-12-24T06:45:30.000Z') });
  assert.deepEqual(ffuComing(r, []), ['w-line']);
  assert.match(place(r, [], 34.2)!, /34\.2 GB free less 14\.0 GB .*1 worker with no slot yet/);
});

test('w10337: a worker that gave its slot back is not counted for having started lately, unless it asks again', () => {
  const w = [{ id: 'w-new', createdAt: '2026-12-24T06:40:00.000Z' }];
  assert.match(place(m3(), w, 34.2)!, /1 worker with no slot yet/, 'started 6 minutes ago, no slot yet: it is about to build');
  assert.equal(place(m3({ released: ['w-new'] }), w, 34.2), undefined);
  assert.equal(ffuPlacedSince(m3({ released: ['w-new'], waiters: [{ session: 'w-new', since: '2026-12-24T06:45:00.000Z', seen: '2026-12-24T06:45:30.000Z' }] }), w), 1);
});

test('w10337: the 03:20Z case stays covered: three started within 6 seconds on 39.1 GB, only the first is placed', () => {
  const r = m3({ at: '2026-12-24T03:20:00.000Z' });
  const at = (s: number) => ({ id: `w${s}`, createdAt: `2026-12-24T03:20:${s}.000Z` });
  assert.equal(place(r, [], 39.1), undefined);
  assert.ok(isStartedBuildsWhy(place(r, [at(48)], 39.1)!));
  assert.ok(isStartedBuildsWhy(place(r, [at(48), at(51)], 39.1)!));
});

test('w10337: the slot report names who gave a slot back, for 30 minutes and until it takes one again', (t) => {
  const { root, remote } = world(t);
  const at = (now: number) => ({ ...deps(root, 'aaaa1111', { live: ['aaaa1111'], factsAt: now, max: 4 }), now: () => now, freeGB: () => 500 });
  releaseSlot(at(NOW));
  assert.equal(slotsReport(at(NOW)).released, undefined, 'a release that gave nothing back says nothing');
  takeSlot(at(NOW), { remote });
  assert.equal(slotsReport(at(NOW)).released, undefined);
  releaseSlot(at(NOW + 60_000));
  assert.deepEqual(slotsReport(at(NOW + 120_000)).released, ['aaaa1111']);
  assert.equal(slotsReport(at(NOW + 60_000 + FFU_PLACED_GRACE_MS)).released, undefined);
  takeSlot(at(NOW + 180_000), { remote });
  assert.equal(slotsReport(at(NOW + 180_000)).released, undefined);
  assert.equal(readSlotState(root).released, undefined);
});

test('w10337: a hold for started builds is logged with its reason, every 10 minutes per computer while it lasts', () => {
  const log: string[] = [];
  let now = NOW;
  const d = new DiskRefusals({ ask: () => assert.fail('a hold asks for no clean-up'), log: (l) => void log.push(l), now: () => now });
  const why = place(m3(), [{ id: 'w-new', createdAt: '2026-12-24T06:40:00.000Z' }], 34.2)!;
  assert.ok(isStartedBuildsWhy(why));
  assert.equal(isStartedBuildsWhy('its 2 ffu build slots to take go to the 2 FFU workers there that hold none yet'), false);
  d.held('M3', why);
  d.held('m3', why);
  d.held('m5', why);
  now += HOLD_LOG_MINUTES * 60_000;
  d.held('m3', why);
  assert.deepEqual(log.map((l) => l.slice(0, 24)), ['disk hold (w10337): m3: ', 'disk hold (w10337): m5: ', 'disk hold (w10337): m3: ']);
});
