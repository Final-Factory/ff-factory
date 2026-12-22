import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cargoShortOf, ffuSlotFreeOf, ffuSlotsFullOf, ffuSlotsPass } from '../shared/capacity.ts';
import type { FfuSlotsReport, FfuSlotView } from '../shared/types.ts';
import { fitOf, forFfu, pickComputer, type Computer, type PlacementPrefs } from './placement.ts';

const slot = (id: string, held: boolean): FfuSlotView => ({ id, ...(held ? { holder: `s-${id}` } : {}), free: !held, stale: false });
const pc = (id: string, r: FfuSlotsReport | undefined, extra: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 1,
  midTurn: 1,
  maxAgents: 6,
  sandboxes: 2,
  maxSandboxes: 4,
  freeSandboxes: 1,
  agentSeats: 5,
  platform: 'darwin',
  ...(ffuSlotsFullOf(r) ? { ffuSlotsFull: ffuSlotsFullOf(r) } : {}),
  ...(ffuSlotFreeOf(r) ? { ffuSlotFree: true } : {}),
  ...extra,
});

const PREFS: PlacementPrefs = { prefer: ['lothdesktop', 'm3', 'm5'] };

test('w10073: ffuSlotsFullOf treats an active w8726 disk-admission waiter as full even when a slot is free', () => {
  const diskBlocked: FfuSlotsReport = {
    at: '2026-12-22T06:00:00.000Z',
    max: 4,
    slots: [slot('slot1', true), slot('slot2', false)],
    waiters: [{ session: '5cb091a8', since: '2026-12-22T05:55:00.000Z', seen: '2026-12-22T05:59:00.000Z', disk: true }],
  };
  assert.match(ffuSlotsFullOf(diskBlocked)!, /waiting on FFU disk admission \(w8726\)/);
  assert.equal(ffuSlotFreeOf(diskBlocked), false);

  const m3 = pc('m3', diskBlocked);
  const m5 = pc('m5', { at: '2026-12-22T06:00:00.000Z', max: 4, slots: [slot('slot1', false)] });
  assert.equal(pickComputer([m3, m5], undefined, forFfu(PREFS, true), 'agent')!.pick.id, 'm5');
  assert.equal(pickComputer([m3], undefined, forFfu(PREFS, true), 'agent'), undefined, 'only m3 (disk-admission blocked): queues');
});

test('w10073: cargoShortOf enforces warnGB + 14 GB cold-build disk admission above CARGO_MIN_FREE_GB', () => {
  const gb = (n: number) => n * 1024 ** 3;
  // Default warnGB = 15 -> max(30, 29) = 30 GB
  assert.equal(cargoShortOf(gb(31), 15), undefined);
  assert.match(cargoShortOf(gb(29), 15)!, /under the 30 GB/);
  // Higher warnGB = 25 -> max(30, 39) = 39 GB
  assert.match(cargoShortOf(gb(35), 25)!, /under the 39 GB/);
  assert.equal(cargoShortOf(gb(40), 25), undefined);
});

test('w10073: ffuSlotsPass hard-gates full computers even when no other computer has a free slot', () => {
  const allHeld: FfuSlotsReport = {
    at: '2026-12-22T06:00:00.000Z',
    max: 4,
    slots: [slot('slot1', true), slot('slot2', true), slot('slot3', true), slot('slot4', true)],
  };
  const loth = pc('lothdesktop', allHeld, { platform: 'win32' });
  const m5 = pc('m5', allHeld);
  const pass = ffuSlotsPass({ repo: 'Final-Factory/ffu' }, ['lothdesktop', 'm5'], {
    lothdesktop: fitOf(loth),
    m5: fitOf(m5),
  });
  assert.deepEqual(pass.ids, []);
  assert.equal(pass.passed.length, 2);
});
