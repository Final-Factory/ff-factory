import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiskShort, readSlotState, releaseSlot, retakeAfterAsk, slotsReport, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { admissionNeedGB, judgeAdmission, measuredBuildGB, pendingGB, targetSizeGB, type SlotGrowth, type TargetSize } from '../machine/ffuSlotAdmission.ts';
import { cargoFloorGB, ffuBuildGB, ffuSlotFreeOf, ffuSlotsFullOf, isStartedBuildsWhy } from '../shared/capacity.ts';
import { ffuRoom, ffuRoomLineGB, underFfuFloor } from './ffuFloor.ts';
import { limitFfuReport } from '../shared/ffuSlotCount.ts';
import type { FfuSlotsReport } from '../shared/types.ts';
import { NOW, deps, world } from './ffuSlotsTestKit.ts';

// m3, 2026-12-24 18:51 to 19:03Z: a slot of about 15 GB was handed to another branch for 10 GB at 31.7 GB free; one normal pull
// request's builds added about 18 GB to it, and the disk was at 14 GB twelve minutes later.
const GB = 1024 ** 3;
const HOUR = 3_600_000;
const g = (gb: number, agoH = 1): SlotGrowth => ({ slot: 'slot1', gb, at: new Date(NOW - agoH * HOUR).toISOString() });

test('w10337: a computer\'s own figure is its builds\' upper quartile, from four builds on, and one odd session does not set it', () => {
  assert.equal(measuredBuildGB(undefined, NOW), undefined);
  assert.equal(measuredBuildGB([g(18), g(19), g(17.2)], NOW), undefined, 'three are too few: their quartile is the largest');
  assert.equal(measuredBuildGB([g(18), g(19), g(17.2), g(17.6)], NOW), 18);
  for (const n of [3, 4, 5, 8, 11]) assert.equal(measuredBuildGB([...Array(n).fill(g(2)), g(24)], NOW), 2, `one long session among ${n + 1}`);
  assert.equal(measuredBuildGB(Array(4).fill(g(40)), NOW), 24, 'never over a long session');
  assert.equal(measuredBuildGB([g(18), g(19), g(18), g(18, 15 * 24)], NOW), undefined, 'older than a fortnight does not count');
  assert.equal(measuredBuildGB([g(18), g(19), g(18), g(0.2)], NOW), undefined, 'a holder that built nothing says nothing');
  assert.equal(measuredBuildGB([...Array(4).fill(g(20)), ...Array(12).fill(g(3))], NOW), 3, 'the newest twelve');
});

test('w10337: the need is the measured figure when that is more, and a warm slot of the own branch still needs nothing', () => {
  assert.equal(admissionNeedGB({ targetGB: 15, ownBranch: false }), 10);
  assert.equal(admissionNeedGB({ targetGB: 15, ownBranch: false, measuredGB: 18 }), 18);
  assert.equal(admissionNeedGB({ targetGB: 15, ownBranch: false, measuredGB: 4 }), 10, 'never under the rule for every computer');
  assert.equal(admissionNeedGB({ targetGB: 15, ownBranch: true, measuredGB: 18 }), 0);
  const v = judgeAdmission({ slot: 'new', fresh: true, target: { gb: 0, whole: true }, ownBranch: false, freeGB: 49, others: [{ slot: 'slot2', gb: 18 }], warnGB: 15, measuredGB: 18 });
  assert.equal(v.fits, false);
  assert.match(v.text, /^needs 18\.0 GB, .*builds here added 18 GB \(measured\)/);
});

test('w10337: with no other build writing the measured figure keeps nobody out, and what it reserves is still the figure', () => {
  const judge = (freeGB: number, others: { slot: string; gb: number }[] = []) => judgeAdmission({ slot: 'slot1', target: { gb: 15, whole: true }, ownBranch: false, freeGB, others, warnGB: 15, measuredGB: 24 });
  const v = judge(30);
  assert.equal(v.fits, true, 'at the 30 GB floor, however much builds here add');
  assert.equal(v.needGB, 24);
  assert.match(v.text, /more than is left, but no other build is writing/);
  assert.equal(judge(24.9).fits, false, 'the rule for every computer still holds');
  assert.equal(judge(39.9, [{ slot: 'slot2', gb: 1 }]).fits, false);
  assert.equal(judge(40, [{ slot: 'slot2', gb: 1 }]).fits, true);
});

/** Slot deps at `now` with one size for every target. */
function at(root: string, session: string, now: number, size: TargetSize, o: { free?: number; mode?: 'on' | 'warn'; max?: number; live?: string[] } = {}): FfuSlotDeps {
  return {
    ...deps(root, session, { live: [session, ...(o.live ?? [])], factsAt: now, max: o.max ?? 1 }),
    now: () => now,
    freeGB: () => o.free ?? 200,
    admission: { mode: () => o.mode ?? 'on', sizeOf: () => size, log: () => {} },
  };
}

/** `n` workers one after the other, each on its own branch, whose builds take the slot's target from 15 to `to` GB. */
function worked(root: string, remote: string, n: number, to: TargetSize): number {
  let now = NOW - 10 * HOUR;
  for (let i = 0; i < n; i++) {
    const s = `wrk${i}aaaa`;
    takeSlot(at(root, s, now, { gb: 15, whole: true }), { remote, branch: `b${i}` });
    now += 30 * 60_000;
    releaseSlot(at(root, s, now, to));
    now += 5 * 60_000;
  }
  return now;
}

test('w10337: a release records what a hand-over\'s builds added, and the next build beside one is judged by it', (t) => {
  const { root, remote } = world(t);
  const now = worked(root, remote, 5, { gb: 33, whole: true });
  // the first take made the slot: a cold build's 33 GB says nothing about a hand-over
  assert.deepEqual(readSlotState(root).growth?.map((x) => x.gb), [18, 18, 18, 18]);
  const size = { gb: 15, whole: true };
  const r = slotsReport(at(root, '', now, size));
  assert.equal(r.buildGB, 18);
  assert.equal(limitFfuReport(r, 1).buildGB, 18, 'the portal\'s copy keeps it');
  assert.equal(takeSlot(at(root, 'next1111', now, size, { free: 31.7 }), { remote, branch: 'other' }), 'slot1', 'alone: let in');
  assert.equal(slotsReport(at(root, 'next1111', now, size)).pendingGB, 18, 'and the next one is told of all 18, not 10');
  assert.throws(() => takeSlot(at(root, 'more1111', now, size, { free: 47, max: 2, live: ['next1111'] }), { remote, branch: 'third' }), (e: unknown) => e instanceof DiskShort && /needs 18\.0 GB/.test(e.message));
  assert.equal(takeSlot(at(root, 'more1111', now, size, { free: 51, max: 2, live: ['next1111'] }), { remote, branch: 'third' }), 'slot2');
  assert.equal(slotsReport(at(root, '', now, size, { mode: 'warn' })).buildGB, undefined, 'takes that never wait raise no floor');
});

test('w10337: a lone build under the measured room asks the clean-up once, then goes in whatever that freed', async (t) => {
  const { root, remote } = world(t);
  const now = worked(root, remote, 5, { gb: 33, whole: true });
  for (const freed of [false, true]) {
    const s = freed ? 'more1111' : 'next1111';
    const d = at(root, s, now, { gb: 15, whole: true }, { free: 31.7 });
    d.admission!.canAsk = true;
    let asks = 0;
    const take = () => {
      try {
        assert.equal(takeSlot(d, { remote, branch: s }), 'slot1');
        return 0;
      } catch (e) {
        assert.ok(e instanceof DiskShort, String(e));
        assert.match(e.message, /the clean-up is asked for that room once/);
        return 4;
      }
    };
    const first = take();
    assert.equal(first, 4);
    assert.equal(await retakeAfterAsk(['take'], first, d.admission, async () => (asks++, freed), take), 0);
    assert.equal(asks, 1);
    releaseSlot(d);
  }
});

test('w10337: new slots\' cold builds leave the figure alone', (t) => {
  const { root, remote } = world(t);
  let now = NOW - 10 * HOUR;
  for (let i = 0; i < 5; i++) {
    takeSlot(at(root, `wrk${i}aaaa`, now, { gb: 1, whole: true }), { remote, branch: `b${i}` });
    releaseSlot(at(root, `wrk${i}aaaa`, (now += HOUR), { gb: 21, whole: true }));
  }
  assert.equal(readSlotState(root).growth, undefined);
  assert.equal(slotsReport(at(root, '', now, { gb: 21, whole: true })).buildGB, undefined);
});

test('w10337: a target over 24 GB is measured whole, so what its builds still have to write counts', { skip: process.platform === 'win32' ? 'a sparse file takes its whole size on NTFS' : false }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-bigtarget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.rlib'), '');
  fs.truncateSync(path.join(dir, 'a.rlib'), 30 * GB);
  const from = targetSizeGB(dir);
  assert.deepEqual(from, { gb: 30, whole: true });
  assert.equal(pendingGB({ targetGB: 35, takenMsAgo: 60_000, live: true, needGB: 18, fromGB: from.gb }), 13);
});

test('w10337: small builds change nothing, and a size cut off or a warm retake is not recorded', (t) => {
  const a = world(t);
  let now = worked(a.root, a.remote, 5, { gb: 17, whole: true });
  assert.equal(slotsReport(at(a.root, '', now, { gb: 15, whole: true })).buildGB, undefined);
  assert.equal(takeSlot(at(a.root, 'next1111', now, { gb: 15, whole: true }, { free: 25.5 }), { remote: a.remote, branch: 'other' }), 'slot1');

  const b = world(t);
  worked(b.root, b.remote, 2, { gb: 20, whole: false });
  assert.equal(readSlotState(b.root).growth, undefined, 'cut off at 20: not known');

  const c = world(t);
  now = worked(c.root, c.remote, 2, { gb: 20, whole: true });
  assert.equal(readSlotState(c.root).growth?.length, 1);
  takeSlot(at(c.root, 'wrk1aaaa', now, { gb: 20, whole: true }), { remote: c.remote, branch: 'b1' });
  releaseSlot(at(c.root, 'wrk1aaaa', now + HOUR, { gb: 26, whole: true }));
  assert.equal(readSlotState(c.root).growth?.length, 1, 'its own warm slot: no hand-over');
});

test('w10337: a release refused for work left in the slot records nothing', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'wrk0aaaa', NOW, { gb: 0, whole: true }), { remote, branch: 'b0' });
  const d = at(root, 'wrk0aaaa', NOW + HOUR, { gb: 12, whole: true });
  const git = d.git;
  d.git = (args, ...rest) => (args.includes('status') ? { code: 0, out: ' M a.rs\n', err: '' } : git(args, ...rest));
  assert.throws(() => releaseSlot(d));
  assert.equal(readSlotState(root).growth, undefined);
});

test('w10337: placement, the take and the clean-up all go by the same floor', () => {
  const r = (o: Partial<FfuSlotsReport> = {}): FfuSlotsReport => ({ at: new Date(NOW).toISOString(), max: 3, slots: ['slot1', 'slot2', 'slot3'].map((id) => ({ id, free: true, stale: false })), ...o });
  assert.equal(ffuBuildGB(), 14);
  assert.equal(ffuBuildGB(9), 14);
  assert.equal(ffuBuildGB(17.2), 18);
  assert.equal(ffuBuildGB(90), 24);
  assert.equal(cargoFloorGB(15), 30);
  assert.equal(cargoFloorGB(15, 18), 33);
  // At any free space, alone or beside a build, what placement lets in is what a take lets in.
  for (const pending of [0, 5])
    for (const free of [28.9, 29, 31.7, 33, 37.9, 38, 45]) {
      const take = judgeAdmission({ slot: 'new', fresh: true, target: { gb: 0, whole: true }, ownBranch: false, freeGB: free, others: pending ? [{ slot: 'slot2', gb: pending }] : [], warnGB: 16, measuredGB: 18 }).fits;
      assert.equal(ffuSlotFreeOf(r({ buildGB: 18, ...(pending ? { pendingGB: pending } : {}) }), 0, free * GB, 16), take && free >= 30, `${free} GB, ${pending} pending`);
    }
  // One worker on its way there keeps 18, not 14.
  assert.equal(ffuSlotsFullOf(r(), 1, 48 * GB, 15), undefined);
  assert.ok(isStartedBuildsWhy(ffuSlotsFullOf(r({ buildGB: 18 }), 1, 48 * GB, 15)!));
  // The clean-up keeps that much free, and starts before it is gone.
  assert.equal(underFfuFloor(31.7 * GB, 15), false);
  assert.equal(underFfuFloor(31.7 * GB, 15, 18), true);
  assert.deepEqual(ffuRoom({ mode: 'on', hasSlots: true, warnGB: 15, buildGB: 18, sandboxFreeBytes: 31.7 * GB }), { lineGB: 45, floorGB: 33 });
  assert.ok(ffuRoomLineGB(15, 24) > cargoFloorGB(15, 24));
});
