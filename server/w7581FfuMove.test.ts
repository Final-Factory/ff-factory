// w7581: a worker waiting long in an ffu slot line is offered a computer with a free slot (shared/capacity.ts ffuMoveOffers).
import assert from 'node:assert/strict';
import test from 'node:test';
import { ffuMoveOffers } from '../shared/capacity.ts';
import { FFU_MOVE_AFTER_MS } from '../shared/ffuSlots.ts';
import type { FfuSlotsReport } from '../shared/types.ts';

const NOW = Date.parse('2026-12-02T03:35:00Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const held = (id: string, holder: string) => ({ id, holder, free: false, stale: false });
const free = (id: string) => ({ id, free: true, stale: false });
const report = (slots: FfuSlotsReport['slots'], waiters: FfuSlotsReport['waiters'] = []): FfuSlotsReport => ({ at: iso(60_000), max: 4, slots, ...(waiters.length ? { waiters } : {}) });

// lothdesktop on 2026-12-02 ~03:35Z: 4 slots held, w7539's worker in line since 21:58, w7526's since ~02:00; m5's 4 free.
const loth = (waiters: FfuSlotsReport['waiters']) => ({ id: 'lothdesktop', online: true, room: true, report: report([held('slot1', 'df3983a3'), held('slot2', 'd93310d1'), held('slot3', '16445eae'), held('slot4', '2fe921ea')], waiters) });
const m5 = { id: 'm5', online: true, room: true, ffuSlotFree: true, report: report([free('slot1'), free('slot2'), free('slot3'), free('slot4')]) };

test('w7581: waiters in line 20 min or more on a full computer are offered the computer with a free slot', () => {
  const offers = ffuMoveOffers(
    [
      loth([
        { session: '02edd1c6', since: iso(5.6 * 3_600_000), seen: iso(30_000), branch: 'm7.40-production-stats' },
        { session: '586c4cef', since: iso(95 * 60_000), seen: iso(10 * 60_000) },
        { session: 'aaaa1111', since: iso(FFU_MOVE_AFTER_MS - 60_000), seen: iso(30_000) },
      ]),
      m5,
    ],
    NOW,
  );
  assert.deepEqual(
    offers.map((o) => [o.session, o.from, o.to.join(','), o.branch ?? '']),
    [
      ['02edd1c6', 'lothdesktop', 'm5', 'm7.40-production-stats'],
      ['586c4cef', 'lothdesktop', 'm5', ''],
    ],
    'the one in line 19 min is not offered yet',
  );
});

test('w7581: no offer when no other computer has a slot to take, room, or is online; nor to a slot holder or one that left the line', () => {
  const waiters = [
    { session: '02edd1c6', since: iso(60 * 60_000), seen: iso(30_000) },
    { session: 'gone0000', since: iso(90 * 60_000), seen: iso(31 * 60_000) },
    { session: 'd93310d1', since: iso(60 * 60_000), seen: iso(30_000) },
  ];
  assert.deepEqual(ffuMoveOffers([loth(waiters), { ...m5, ffuSlotFree: false }], NOW), [], 'm5 has no slot to take');
  assert.deepEqual(ffuMoveOffers([loth(waiters), { ...m5, room: false }], NOW), [], 'm5 has no room');
  assert.deepEqual(ffuMoveOffers([loth(waiters), { ...m5, online: false }], NOW), [], 'm5 is offline');
  const offers = ffuMoveOffers([loth(waiters), m5], NOW);
  assert.deepEqual(offers.map((o) => o.session), ['02edd1c6'], 'gone0000 last asked 31 min ago; d93310d1 holds slot2 (a waiter for a second slot)');
});

test('w7581: the computers offered go most slots to take first, never the waiter\'s own', () => {
  const beast = { id: 'beast', online: true, room: true, ffuSlotFree: true, report: report([held('slot1', 'x'), free('slot2')]) };
  const offers = ffuMoveOffers([loth([{ session: '02edd1c6', since: iso(30 * 60_000), seen: iso(30_000) }]), beast, m5, { ...m5, id: 'm3', report: undefined }], NOW);
  assert.deepEqual(offers[0]?.to, ['m5', 'beast'], 'm5 has 4 to take, beast 3 (2 it may still make); m3 reports none');
});
