import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DiskShort, releaseSlot, slotsReport, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { ffuSlotFreeOf, ffuSlotsFullOf } from '../shared/capacity.ts';
import type { FfuSlotsReport } from '../shared/types.ts';
import { NOW, deps, world } from './ffuSlotsTestKit.ts';

// m3, 2026-12-24 03:20:48 to 03:21:00Z: three FFU workers started together were each given an empty slot at 39.1 GB free with
// "no other build writing", and their builds took the disk to 8 GB. The daemon takes a worker's slot before the worker starts,
// so the cleanup facts did not list the other holders as running yet.
const GB = 1024 ** 3;
const FREE = 39.1;

/** A take at `now` whose facts were written at `factsAt` and list only `live`. */
function starting(root: string, session: string, now: number, factsAt: number, log: string[], o: { live?: string[]; sizes?: Record<string, number> } = {}): FfuSlotDeps {
  return {
    ...deps(root, session, { live: o.live ?? [], factsAt, max: 4 }),
    now: () => now,
    freeGB: () => FREE,
    admission: {
      mode: () => 'on',
      sizeOf: (dir) => ({ gb: o.sizes?.[path.basename(path.dirname(dir))] ?? 0, whole: true }),
      log: (l) => void log.push(l),
    },
  };
}

/** An install with three released slots whose targets are gone, as m3 had after its clean-up. */
function swept(t: Parameters<typeof world>[0]) {
  const w = world(t);
  const before = NOW - 3 * 3_600_000;
  const mk = (s: string) => ({ ...starting(w.root, s, before, before, [], { live: ['old1', 'old2', 'old3'] }), freeGB: () => 500 });
  for (const s of ['old1', 'old2', 'old3']) takeSlot(mk(s), { remote: w.remote });
  for (const s of ['old1', 'old2', 'old3']) releaseSlot(mk(s), {});
  return w;
}

test('w10337: workers started together, none on the running list yet, do not all get the same free disk', (t) => {
  const { root, remote } = swept(t);
  const log: string[] = [];
  const facts = NOW - 60_000;
  assert.equal(takeSlot(starting(root, 'aaaa1111', NOW, facts, log), { remote }), 'slot1');
  for (const [i, s] of ['bbbb2222', 'cccc3333'].entries()) {
    assert.throws(() => takeSlot(starting(root, s, NOW + (i + 1) * 6_000, facts, log), { remote }), (e: unknown) => e instanceof DiskShort && /14\.0 GB the other holders' builds still have to write \(slot1 14\.0\)/.test(e.message));
  }
});

test('w10337: facts written between a take and its worker\'s start still count it; a holder gone for longer counts for nothing', (t) => {
  const { root, remote } = swept(t);
  const log: string[] = [];
  takeSlot(starting(root, 'aaaa1111', NOW, NOW, log), { remote });
  assert.equal(slotsReport(starting(root, '', NOW + 10_000, NOW + 5_000, log)).pendingGB, 14);
  assert.equal(slotsReport(starting(root, '', NOW + 5 * 60_000, NOW + 4 * 60_000, log)).pendingGB, undefined);
});

test('w10337: the slot report says what the started builds still have to write, and less as they write', (t) => {
  const { root, remote } = swept(t);
  const log: string[] = [];
  takeSlot(starting(root, 'aaaa1111', NOW, NOW, log), { remote });
  assert.equal(slotsReport(starting(root, '', NOW + 10_000, NOW, log)).pendingGB, 14);
  const later = NOW + 10 * 60_000;
  assert.equal(slotsReport(starting(root, '', later, later, log, { live: ['aaaa1111'], sizes: { slot1: 9 } })).pendingGB, 5);
  assert.equal(slotsReport(starting(root, '', later, later, log, { live: ['aaaa1111'], sizes: { slot1: 15 } })).pendingGB, undefined);
  const warn = starting(root, '', NOW + 10_000, NOW, log);
  warn.admission!.mode = () => 'warn';
  assert.equal(slotsReport(warn).pendingGB, undefined, 'takes do not wait: nothing is reserved');
});

test('w10337: placement counts the builds already started, so a burst does not all go to one computer', () => {
  const r: FfuSlotsReport = { at: '2026-12-24T03:20:00.000Z', max: 4, slots: ['slot1', 'slot2', 'slot3', 'slot4'].map((id) => ({ id, free: true, stale: false })) };
  // m3's case: the first is placed, the second and third see 39.1 GB less 14 for the first.
  assert.equal(ffuSlotsFullOf(r, 0, FREE * GB, 15), undefined);
  assert.match(ffuSlotsFullOf(r, 1, FREE * GB, 15)!, /39\.1 GB free less 14\.0 GB for the FFU builds already started there .* under the 30 GB/);
  assert.equal(ffuSlotFreeOf(r, 1, FREE * GB, 15), false);
  // Its slot taken, the report carries the need instead; it shrinks as the build writes.
  assert.match(ffuSlotsFullOf({ ...r, pendingGB: 14 }, 0, FREE * GB, 15)!, /14\.0 GB still to write in held slots, 0 workers/);
  assert.equal(ffuSlotFreeOf({ ...r, pendingGB: 5 }, 0, 36 * GB, 15), true);
  // Room for two: 60 GB less 28 is 32. A third waits.
  assert.equal(ffuSlotFreeOf(r, 2, 60 * GB, 15), true);
  assert.equal(ffuSlotFreeOf(r, 3, 60 * GB, 15), false);
  // No disk reading: only the slots count, as before.
  assert.equal(ffuSlotsFullOf(r, 3), undefined);
});
