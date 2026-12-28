import { NOW, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CHILDREN, ChildDaemons } from '../machine/childDaemons.ts';
import { ADMISSION, ADMISSION_TAG, Admission, slotHoldersOf, type MachineHolds, type SlotHolder } from '../machine/childAdmission.ts';
import { FFU_COLD_BUILD_GB, FFU_HANDOVER_GB, FFU_WARM_TARGET_MIN_GB, admissionNeedGB, judgeAdmission } from '../machine/ffuSlotAdmission.ts';
import { ffuSlotMain, lostSlotLines, readSlotState, releaseSlot, sayTail, slotTarget, slotsReport, takeSlot, waitersAhead, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { SleeperClock, keepSetAsides, readSetAsides } from '../machine/ffuSlotPlaces.ts';
import { FFU_WARM_TARGET_GB, cargoFloorGB, cargoShortOf, ffuSlotFreeOf, ffuSlotsFullOf, steadyFloorGB } from '../shared/capacity.ts';
import { priorityRank, type FfuSlotView, type FfuSlotsReport } from '../shared/types.ts';
import { slotTurn, type SlotWait } from './ffuSlotWait.ts';
import { Occupancy, agentOthersLine, occupancyOf } from './machineCensus.ts';
import { agentBusyReasons, busyReasons, forFfu, forFirstFfu, pickComputer, loadOf, roomForWork, roomNow, swampedWhy, type Computer } from './placement.ts';

/**
 * w11648: m3 (18 GB RAM, one ffu build slot, 15 to 30 GB free) stood without an FFU build for hours while FFU work waited: its
 * disk line held a 10 GB build behind a sleeper with 15 GB free, its last agent place went to other projects, and its CPU, full of
 * other agents' test runs, barred new work. `steadyFfu` on its record changes those rules there; every test also reads them without.
 */

const GB = 1024 ** 3;
const MIN = 60_000;
const iso = (min: number) => new Date(NOW + min * MIN).toISOString();

// ---- the disk line (machine/ffuSlots.ts)

const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];

/** Slot1 warm on main (8 GB) and free; bbbb2222 was refused for disk on another branch at minute 1 and sleeps in line since minute 2.
 * A refusal for disk counts as asking for 3 minutes, so at minute 3 only its sleep says that it will not take the room. */
function line(t: TestContext, steady: boolean, o: { max?: number } = {}) {
  const { root, remote } = world(t);
  const as = (session: string, min: number, free: number, owners: Owners = {}): FfuSlotDeps & { said: string[] } => {
    const d = at(root, session, NOW + min * MIN, { live, max: o.max ?? 1, owners: { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active'), ...owners } });
    Object.assign(d.facts!, { warnFreeGB: 5, ...(steady ? { steadyFfu: true } : {}) });
    d.freeGB = () => free;
    d.admission = { mode: () => 'on', sizeOf: (dir) => ({ gb: path.basename(path.dirname(dir)) === 'slot1' ? 8 : 0, whole: true }), log: () => undefined };
    return d;
  };
  takeSlot(as('aaaa1111', 0, 100), { remote });
  releaseSlot(as('aaaa1111', 0.5, 100));
  const b = as('bbbb2222', 1, 8);
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], b), 4, b.said.join(''));
  assert.equal(readSlotState(root).waiters?.[0]?.disk, true);
  const asleep: Owners = { bbbb2222: { ...own('blocked'), slotWait: iso(2) } };
  return { root, as, asleep };
}

test('w11648: a worker asleep in the disk line lets the next one take the room, and keeps its place', (t) => {
  const { root, as, asleep } = line(t, true);
  const c = as('cccc3333', 3, 15.5, asleep);
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], c), 0, c.said.join(''));
  const st = readSlotState(root);
  assert.equal(st.slots[0].holder, 'cccc3333');
  assert.deepEqual(st.waiters?.map((w) => [w.session, w.since]), [['bbbb2222', iso(1)]]);
});

test('w11648: without steadyFfu the sleeper holds the room for 3 minutes, as before', (t) => {
  const { as, asleep } = line(t, false);
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], as('cccc3333', 3, 15.5, asleep)), 4);
});

test('w11648: one still asking for disk is not passed', (t) => {
  const { as } = line(t, true);
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], as('cccc3333', 2, 15.5)), 4);
});

test('w11648: a take that waited for the lock reads the setting again under it', (t) => {
  const { as, asleep } = line(t, true);
  const c = as('cccc3333', 3, 15.5, asleep);
  const { steadyFfu: _, ...pressed } = c.facts!;
  let reads = 0;
  c.readFacts = () => (reads++, pressed as typeof c.facts);
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], c), 4, c.said.join(''));
  assert.ok(reads > 0);
});

test('w11648: a worker resumed for the room has the slot set aside until it asks', (t) => {
  const { as } = line(t, true);
  const woken: Owners = { bbbb2222: { ...own('active'), slotWait: iso(2), slotGranted: iso(8) } };
  const c = as('cccc3333', 9, 15.5, woken);
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], c), 4, c.said.join(''));
  const b = as('bbbb2222', 10, 15.5, woken);
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], b), 0, b.said.join(''));
});

test('w11648: one that does not come within its 10 minutes is passed', (t) => {
  const { as } = line(t, true);
  const c = as('cccc3333', 19, 15.5, { bbbb2222: { ...own('active'), slotWait: iso(2), slotGranted: iso(8) } });
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], c), 0, c.said.join(''));
});

// ---- waking (server/ffuSlotWait.ts)

const view = (n: number, holder?: string): FfuSlotView => ({ id: `slot${n}`, free: !holder, stale: false, why: '', targetBytes: 8 * GB, ...(holder ? { holder, holderIs: 'working' } : {}) }) as FfuSlotView;
const report = (over: Partial<FfuSlotsReport> = {}): FfuSlotsReport => ({ at: iso(10), max: 1, slots: [view(1)], ...over });
const waits: SlotWait[] = [{ session: 'bbbb', machine: 'm3', since: iso(2), rank: priorityRank('normal') } as SlotWait];
const turn = (r: FfuSlotsReport, freeGB: number, steady: boolean) =>
  slotTurn({ machine: 'm3', session: 'bbbb', waits, report: r, freeBytes: freeGB * GB, warnGB: 10, ...(steady ? { floorGB: steadyFloorGB(10, r) } : {}), rankOf: () => priorityRank('normal') }).ready;

// ---- the slot line: a sleeper its portal does not resume

/** Slot1 is held until minute `freed`; bbbb2222 was refused it at minute 1 and sleeps in line since minute 2. */
function slotLine(t: TestContext, steady: boolean, freed = 5, could = 0) {
  const { root, remote } = world(t);
  const as = (session: string, min: number, over: Partial<Owners[string]> = {}): FfuSlotDeps & { said: string[] } => {
    const asleep = min >= 2 ? { bbbb2222: { ...own('blocked'), slotWait: iso(2), ...over } } : { bbbb2222: own('active') };
    const d = at(root, session, NOW + min * MIN, { live, max: 1, owners: { aaaa1111: own('active'), cccc3333: own('active'), ...asleep } });
    Object.assign(d.facts!, { warnFreeGB: 5, ...(steady ? { steadyFfu: true, sleepersSince: iso(could) } : {}) });
    d.freeGB = () => 100;
    return d;
  };
  takeSlot(as('aaaa1111', 0), { remote });
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], as('bbbb2222', 1)), 4);
  assert.equal(readSlotState(root).waiters?.[0]?.disk, undefined);
  releaseSlot(as('aaaa1111', freed));
  const take = (min: number, over: Partial<Owners[string]> = {}) => {
    const d = as('cccc3333', min, over);
    return { code: ffuSlotMain(['take', '--branch', 'feat'], d), said: d.said.join('') };
  };
  return { root, as, take };
}

test('w11648: a sleeper nobody resumes holds a released slot for 10 minutes, then the one that asks has it', (t) => {
  const { root, as, take } = slotLine(t, true);
  assert.equal(take(14).code, 4, 'its portal has time to resume it');
  assert.equal(slotsReport(as('aaaa1111', 14)).slots[0].waits, 'line');
  const c = take(15);
  assert.equal(c.code, 0, c.said);
  const st = readSlotState(root);
  assert.equal(st.slots[0].holder, 'cccc3333');
  assert.deepEqual(st.waiters?.map((w) => [w.session, w.since]), [['bbbb2222', iso(1)]], 'it keeps its place');
});

test('w11648: such a slot reads as free to all in the report', (t) => {
  const { as } = slotLine(t, true);
  assert.equal(slotsReport(as('aaaa1111', 200)).slots[0].waits, undefined);
});

test('w11648: without steadyFfu a sleeper holds it as long as it sleeps, as before', (t) => {
  assert.equal(slotLine(t, false).take(200).code, 4);
});

test('w11648: a slot set aside for a resumed worker is its alone, however long the slot stood free', (t) => {
  const { take } = slotLine(t, true);
  assert.equal(take(60, { slotGranted: iso(55) }).code, 4);
});

test('w11648: time in which nobody could be resumed does not count against a sleeper', (t) => {
  const { take } = slotLine(t, true, 5, 30);
  assert.equal(take(39).code, 4);
  assert.equal(take(40).code, 0);
});

test('w11648: a daemon that does not say since when passes no sleeper', (t) => {
  const { as } = slotLine(t, true);
  const d = as('cccc3333', 60);
  delete d.facts!.sleepersSince;
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], d), 4);
});

test('w11648: beside a slot that stood free for long, one released just now still waits for the sleeper', (t) => {
  const { root, as } = slotLine(t, true);
  const st = readSlotState(root);
  st.slots.push({ id: 'slot2', usedAt: iso(59) });
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify(st));
  const ahead = (min: number) => waitersAhead(Object.assign(as('cccc3333', min), { max: 2 }), readSlotState(root)).map((w) => w.session);
  assert.deepEqual(ahead(60), ['bbbb2222']);
  assert.deepEqual(ahead(69), []);
});

test('w11648: the sleepers\' clock starts anew after memory pressure and after a set-aside', (t) => {
  const { root } = world(t);
  const base = path.join(root, 'ffu-sandboxes');
  const clock = new SleeperClock();
  const note = (min: number, steady = true) => clock.note(steady, Object.keys(readSetAsides(base, NOW + min * MIN)).length > 0, NOW + min * MIN);
  assert.equal(note(0), iso(0));
  assert.equal(note(5), iso(0));
  assert.equal(note(6, false), undefined);
  assert.equal(note(8), iso(8));
  keepSetAsides(base, 'hub', { bbbb2222: { ...own('active'), slotWait: iso(1), slotGranted: iso(9) } }, NOW + 9 * MIN);
  assert.equal(note(12), iso(12));
  assert.equal(note(18.5), iso(18.5));
  assert.equal(note(20), iso(18.5), 'the set-aside ran out at 19');
});

test('w11648: the daemon logs the last line of a refusal, plain and never cut inside a word', () => {
  assert.equal(sayTail('note\nffu-slot: no \x1b[31mfree\x1b[0m slot\n'), 'no free slot');
  const secret = `x${'y'.repeat(60)}`;
  const long = sayTail(`${'word '.repeat(55)}${secret} end`);
  assert.ok(!long.includes('xy') && long.endsWith(' ...'), long);
});

test('w11648: a worker that still asks is not passed', (t) => {
  const { root, as, take } = slotLine(t, true, 5);
  const st = readSlotState(root);
  st.waiters![0].seen = iso(19);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify(st));
  assert.equal(take(20, { slotWait: iso(2) }).code, 4);
  assert.equal(slotsReport(as('aaaa1111', 20)).slots[0].waits, 'line');
});

test('w11648: a worker asleep since a refusal for disk is woken once the room is there, and not before', () => {
  const r = report({ warmGB: 11, pendingGB: 3, waiters: [{ session: 'bbbb', since: iso(1), seen: iso(9), disk: true }] });
  assert.equal(turn(r, 23.5, true), false, 'under 10 + 11 and the 3 another build still writes');
  assert.equal(turn(r, 24.5, true), true);
  assert.equal(turn(r, 29, false), false, 'without it: 30 GB');
  assert.equal(turn(r, 40, false), false, 'without it: its own disk wait bars it');
});

test('w11648: beside other builds the measured size counts in full, so none is let in that the take refuses', () => {
  const big = { max: 2, slots: [view(1), view(2)], buildGB: 24, warmGB: 24 };
  const full = (over: Partial<FfuSlotsReport>, placed: number, freeGB: number) => {
    const r = report({ ...big, ...over });
    return !!ffuSlotsFullOf(r, placed, freeGB * GB, 10, false, steadyFloorGB(10, r));
  };
  assert.equal(full({}, 1, 50), true, '50 less the placed one is under 10 + 24');
  assert.equal(full({}, 1, 58), false);
  assert.equal(full({ pendingGB: 9 }, 0, 40), true, '31 is under 10 + 24');
  assert.equal(full({ pendingGB: 9 }, 0, 43), false);
});

test('w11648: one still asking for disk ahead of it is woken for no one else', () => {
  const r = report({ warmGB: 11, waiters: [{ session: 'aaaa', since: iso(0), seen: iso(10), disk: true }, { session: 'bbbb', since: iso(1), seen: iso(1), disk: true }] });
  assert.equal(turn(r, 25, true), false);
});

// ---- the charge and the floor

test('w11648: a warm slot is charged what builds there measured, a cold one a cold build', () => {
  const need = (targetGB: number, measuredGB?: number, steady = true) => admissionNeedGB({ targetGB, ownBranch: false, measuredGB, steady });
  assert.equal(need(12, 4), 4);
  assert.equal(need(12, 4, false), FFU_HANDOVER_GB);
  assert.equal(need(12, 11), 11, 'more than 10 stays more');
  assert.equal(need(12), FFU_HANDOVER_GB, 'nothing measured');
  assert.equal(need(8, 4), FFU_COLD_BUILD_GB - 8);
  assert.equal(need(1, 4), FFU_COLD_BUILD_GB - 1 > FFU_HANDOVER_GB ? FFU_COLD_BUILD_GB - 1 : FFU_HANDOVER_GB);
  const v = (steady: boolean) => judgeAdmission({ slot: 'slot1', target: { gb: 12, whole: true }, ownBranch: false, freeGB: 15, others: [], warnGB: 10, measuredGB: 4, steady }).fits;
  assert.deepEqual([v(true), v(false)], [true, false]);
});

test('w11648: placement\'s floor follows the line of the computer and what its slot still needs', () => {
  assert.equal(FFU_WARM_TARGET_GB, FFU_WARM_TARGET_MIN_GB);
  assert.equal(steadyFloorGB(10, report({ warmGB: 11, pendingGB: 3 })), 21, 'beside another build: as measured');
  assert.equal(steadyFloorGB(10, report({ warmGB: 11 })), 20, 'alone: never more than the fixed figure, as the take');
  assert.equal(steadyFloorGB(10, report({ warmGB: 4 })), 16, 'measured less, and the 14 - 8 the target lacks');
  assert.equal(steadyFloorGB(15, report({ warmGB: 18, pendingGB: 3 })), cargoFloorGB(15), 'never over the usual floor');
  assert.equal(steadyFloorGB(10, undefined), 10 + FFU_COLD_BUILD_GB);
  const r = report({ warmGB: 11 });
  assert.equal(ffuSlotFreeOf(r, 0, 22 * GB, 10, steadyFloorGB(10, r)), true);
  assert.equal(ffuSlotFreeOf(r, 0, 22 * GB, 10), false);
  assert.match(cargoShortOf(20 * GB, 10, 21) ?? '', /21/);
});

test('w11648: with every slot held, a start is judged by the slot it will get, not as a cold build', () => {
  const held = (n: number, gb?: number): FfuSlotView => ({ ...view(n, 'aaaa'), targetBytes: gb === undefined ? undefined : gb * GB });
  const floor = (slots: FfuSlotView[], over: Partial<FfuSlotsReport> = {}) => steadyFloorGB(10, report({ warmGB: 9, slots, max: slots.length, ...over }));
  assert.equal(floor([held(1, 23)]), 19);
  assert.equal(floor([held(1, 23)], { pendingGB: 5 }), 19, "the holder's own growth is kept apart, by ffuSlotsFullOf");
  assert.equal(floor([held(1)]), 24, 'size unknown: cold');
  assert.equal(floor([held(1, 1)]), 24, 'cold');
  assert.equal(floor([held(1, 23), held(2, 1)]), 24, 'it may get the cold one');
  assert.equal(floor([held(1, 23)], { max: 2 }), 24, 'one more may be made, and that is cold');
  assert.equal(floor([held(1, 23), held(2, 23), { ...view(4), free: false, over: true }], { max: 3 }), 24, 'a slot above a lowered count is not one of them');
  assert.equal(floor([held(1, 1), view(2)]), 19, 'a free warm one: as before');
  const r = report({ warmGB: 9, slots: [held(1, 23)] });
  assert.match(ffuSlotsFullOf(r, 0, 20 * GB, 10, false, steadyFloorGB(10, r)) ?? '', /are held/, 'the start still waits for the slot, and says so');
  // What the take of that slot is then charged is never more than the start was asked for.
  const v = judgeAdmission({ slot: 'slot1', target: { gb: 23, whole: true }, ownBranch: false, freeGB: 19, others: [], warnGB: 10, measuredGB: 9, steady: true });
  assert.deepEqual([v.fits, v.needGB], [true, 9]);
});

test('w11648: a release records the size of what was built, and the report gives it', (t) => {
  for (const steady of [true, false]) {
    const { root, remote } = world(t);
    const as = (min: number, gb: number) => {
      const d = at(root, 'aaaa1111', NOW + min * MIN, { live, max: 1, owners: { aaaa1111: own('active') } });
      Object.assign(d.facts!, { warnFreeGB: 5, ...(steady ? { steadyFfu: true } : {}) });
      d.freeGB = () => 100;
      d.admission = { mode: () => 'on', sizeOf: () => ({ gb, whole: true }), log: () => undefined };
      return d;
    };
    takeSlot(as(0, 0), { remote });
    fs.mkdirSync(slotTarget(root, 'slot1'), { recursive: true });
    releaseSlot(as(20, 9));
    const s = slotsReport(as(21, 9)).slots[0];
    assert.deepEqual([s.targetBytes, s.sizedAt], steady ? [9 * GB, iso(20)] : [undefined, undefined], `steady ${steady}`);
    fs.renameSync(slotTarget(root, 'slot1'), path.join(root, 'moved-aside'));
    assert.equal(slotsReport(as(22, 9)).slots[0].targetBytes, steady ? 0 : undefined, 'its target is gone: cold');
  }
});

test('w11648: the daemon measures a free slot released unmeasured, once, and keeps the size', (t) => {
  const { root, remote } = world(t);
  let walks = 0;
  const as = (session: string, min: number, steady: boolean, whole = true) => {
    const d = at(root, session, NOW + min * MIN, { live, max: 1, owners: { aaaa1111: own('active') } });
    Object.assign(d.facts!, { warnFreeGB: 5, ...(steady ? { steadyFfu: true } : {}) });
    d.freeGB = () => 100;
    d.admission = { mode: () => 'on', sizeOf: () => (walks++, { gb: whole ? 9 : 2, whole }), log: () => undefined };
    return d;
  };
  takeSlot(as('aaaa1111', 0, false), { remote });
  fs.mkdirSync(slotTarget(root, 'slot1'), { recursive: true });
  const size = (d: ReturnType<typeof as>) => slotsReport(d).slots[0].targetBytes;
  walks = 0;
  assert.equal(size(as('', 10, true)), undefined, 'held: its build is still writing');
  releaseSlot(as('aaaa1111', 20, false)); // memory pressure: no steadyFfu in its facts
  walks = 0;
  assert.equal(size(as('', 21, false)), undefined, 'not without the setting');
  assert.equal(size(as('aaaa1111', 21, true)), undefined, "a worker's own list measures nothing");
  assert.equal(walks, 0);
  assert.equal(size(as('', 22, true, false)), undefined, 'a walk cut short says nothing');
  assert.equal(size(as('', 23, true)), 9 * GB);
  assert.equal(walks, 2);
  assert.equal(size(as('', 25, true)), 9 * GB);
  assert.equal(walks, 2, 'kept: one walk a change');
});

// ---- the CPU rule (server/placement.ts)

const m3 = (over: Partial<Computer> = {}): Computer => ({
  id: 'm3', online: true, live: 2, midTurn: 2, maxAgents: 4, sandboxes: 1, maxSandboxes: 2, freeSandboxes: 1, agentSeats: 5, platform: 'darwin', cpuPct: 99, ffuSlotFree: true, ffuSlotsFree: 1, ...over,
}) as Computer;
const ffuWork = { id: 'w1', repo: 'Final-Factory/ffu', title: 'Fix a hash', brief: '', priority: 'normal' as const, needs: 'agent' as const };
const other = { id: 'w2', repo: 'Final-Factory/ff-factory', title: 'Fix a page', brief: '', priority: 'normal' as const, needs: 'agent' as const };

test('w11648: a full CPU does not bar the first FFU build, and still bars everything else', () => {
  const first = m3({ firstFfuBuild: true });
  assert.match(agentBusyReasons(first).join(), /CPU 99%/);
  assert.match(busyReasons(first).join(), /CPU 99%/);
  assert.deepEqual(agentBusyReasons(forFirstFfu(first)), []);
  assert.equal(pickComputer([first], undefined, forFfu({}, true), 'agent')?.pick.id, 'm3');
  assert.deepEqual(pickComputer([first], undefined, {}, 'agent')?.pick.id, pickComputer([m3()], undefined, {}, 'agent')?.pick.id, 'other work: as without it');
  const room = roomNow([first]);
  assert.deepEqual([room.agent, room.game, room.ffuAgent], [[], [], ['m3']]);
  assert.deepEqual(roomForWork(room, ffuWork).ids, ['m3']);
  assert.deepEqual(roomForWork(room, other).ids, []);
  assert.deepEqual(roomForWork(roomNow([m3()]), ffuWork).ids, [], 'not flagged');
});

test('w11648: FFU work fills the empty slot first, before a computer with more room, the preferred one or though it is avoided', () => {
  const big = m3({ id: 'biscuit', platform: 'linux', midTurn: 0, live: 0, maxAgents: 12, cpuPct: 1, ffuSlotsFree: 4 });
  const small = m3({ cpuPct: 60 });
  const empty = m3({ cpuPct: 60, emptyFfuSlot: true });
  const prefs = { prefer: ['biscuit'], spillAtPercent: 80 };
  assert.equal(pickComputer([big, small], undefined, forFfu(prefs, true), 'agent')?.pick.id, 'biscuit', 'without the setting');
  const p = pickComputer([big, empty], undefined, forFfu(prefs, true), 'agent');
  assert.equal(p?.pick.id, 'm3');
  assert.match(p!.why, /stands empty/);
  assert.equal(pickComputer([big, empty], undefined, prefs, 'agent')?.pick.id, 'biscuit', 'other work: as before');
  const avoided = pickComputer([big, empty], undefined, forFfu({ ...prefs, avoid: { m3: 'small' } }, true), 'agent');
  assert.deepEqual([avoided?.pick.id, /avoided for other work \(small\)/.test(avoided!.why)], ['m3', true]);
  assert.deepEqual(roomForWork(roomNow([big, empty]), ffuWork).ids, ['m3', 'biscuit'], 'the dispatcher reads it first too');
  assert.deepEqual(roomForWork(roomNow([big, empty]), other).ids, ['biscuit', 'm3']);
});

test('w11648: an empty slot is passed over while held, full, barred or out of agent places', () => {
  const big = m3({ id: 'biscuit', platform: 'linux', midTurn: 0, live: 0, maxAgents: 12, cpuPct: 1 });
  const at = (over: Partial<Computer>, prefs = {}) => pickComputer([big, m3({ cpuPct: 60, emptyFfuSlot: true, ...over })], undefined, forFfu(prefs, true), 'agent')?.pick.id;
  assert.equal(at({}), 'm3');
  assert.equal(at({}, { hold: { m3: 'a person' } }), 'biscuit');
  assert.equal(at({ midTurn: 4 }), 'biscuit');
  assert.equal(at({ noNewHeavyWork: 'its settings' }), 'biscuit');
  assert.equal(at({ noBuildWork: 'its settings' } as Partial<Computer>), 'biscuit');
  assert.equal(at({ cargoShort: 'low' }), 'biscuit');
  assert.equal(at({ online: false }), 'biscuit');
});

test('w11648: a kept place counts against the agent limit, and is no load', () => {
  const p = { midTurn: 2, maxAgents: 4, cpuPct: 99, memTotalBytes: 100, memUsedBytes: 10 };
  assert.match(swampedWhy(p) ?? '', /2 of 4/);
  assert.equal(swampedWhy({ ...p, kept: 1 }), undefined);
  assert.equal(loadOf({ ...p, cpuPct: 0, kept: 1 }), 25);
  assert.equal(loadOf({ ...p, cpuPct: 0 }), 50);
  assert.equal(roomNow([m3({ cpuPct: 5, midTurn: 4, kept: 1 })]).agent.length, 0, 'the limit counts it');
});

test('w11648: every other reason still bars the first FFU build', () => {
  for (const over of [{ midTurn: 4 }, { online: false }, { agentSeats: 0 }, { memTotalBytes: 18 * GB, memUsedBytes: 17.9 * GB }] as Partial<Computer>[]) {
    assert.equal(roomNow([m3({ firstFfuBuild: true, ...over })]).ffuAgent, undefined, JSON.stringify(over));
  }
  assert.equal(roomNow([m3({ firstFfuBuild: true })], { hold: { m3: 'a person' } } as never).ffuAgent, undefined);
});

// ---- the kept agent place (machine/childAdmission.ts, server/machineCensus.ts)

const T0 = 1_800_000_000_000;
const holds = (parentUsed: number, over: Partial<MachineHolds> = {}): MachineHolds => ({ total: 3, parentUsed, ...over });
const admission = (steady: boolean) => {
  const a = new Admission((p) => steady && p === 'ff');
  a.set('ff', { cap: 2, reserve: 1 });
  a.set('gizmo', { cap: 2, reserve: 0 });
  return a;
};

test('w11648: the last place of the computer stays free for a project that has not asked', () => {
  const a = admission(true);
  assert.equal(a.kept('ff', T0, 3), 1);
  assert.match(a.parentRefusal(2, 3, T0) ?? '', /held for other projects under their reserve/);
  assert.match(a.admit('gizmo', 'g1', holds(2), T0) ?? '', /held for other projects/);
  assert.equal(a.parentRefusal(1, 3, T0), undefined);
  assert.equal(a.admit('ff', 'f1', holds(2), T0), undefined);
  assert.equal(a.kept('ff', T0, 3), 0);
  const b = admission(false);
  assert.equal(b.kept('ff', T0, 3), 0);
  assert.equal(b.parentRefusal(2, 3, T0), undefined);
});

test('w11648: the kept place takes no start under memory pressure, and stays kept', () => {
  const a = admission(true);
  for (const pressure of ['warn', 'critical'] as const) {
    const why = a.admit('ff', 'f1', holds(0, { pressure }), T0) ?? '';
    assert.match(why, new RegExp(`memory pressure is ${pressure}`));
    assert.ok(why.includes(ADMISSION_TAG), 'it goes back to the queue');
  }
  assert.equal(a.kept('ff', T0, 3), 1);
  assert.equal(admission(false).admit('ff', 'f1', holds(0, { pressure: 'warn' }), T0), undefined, 'without it: as before');
});

test('w11648: under memory pressure the project starts nothing there, under its reserve or over it', () => {
  const a = admission(true);
  assert.equal(a.admit('ff', 'f1', holds(0), T0), undefined);
  assert.match(a.admit('ff', 'f2', holds(0, { pressure: 'warn' }), T0) ?? '', /memory pressure is warn/);
  assert.equal(a.admit('gizmo', 'g1', holds(0, { pressure: 'warn' }), T0), undefined, 'a project it keeps nothing for: as before');
  const one = admission(true);
  assert.ok(one.admit('ff', 'f1', holds(0, { total: 1, pressure: 'warn' }), T0));
  assert.equal(one.parentRefusal(0, 1, T0), undefined, 'it waits for the pressure, and holds nobody back');
});

test('w11648: the last place of a computer is never kept', () => {
  const a = admission(true);
  assert.equal(a.kept('ff', T0, 1), 0);
  assert.equal(a.parentRefusal(0, 1, T0), undefined);
  a.set('ff', { cap: 3, reserve: 3 });
  assert.equal(a.kept('ff', T0, 3), 2);
  assert.equal(a.parentRefusal(0, 3, T0), undefined);
});

/** m3: 3 places, one ffu slot, held by ff's f1; the main daemon's agents are only counted. */
const seated = (holder: Partial<SlotHolder> = {}) => {
  const a = new Admission((p) => p === 'ff', () => [{ session: 'f1', project: 'ff', takenAt: T0, ...holder }]);
  a.set('ff', { cap: 3, reserve: 1 });
  a.set('gizmo', { cap: 2, reserve: 0 });
  return a;
};
const HELD = /kept for the worker that holds the ffu build slot/;

test('w11648: the slot\'s holder finds a place at its next turn, though another worker of its project runs', () => {
  const a = seated();
  a.report('ff', ['f2'], T0); // meets the reserve of 1: before this, nothing was kept
  assert.equal(a.kept('ff', T0, 3), 0);
  assert.equal(a.slotSeats(T0, 3, 'ff'), 1);
  assert.match(a.parentRefusal(1, 3, T0, 'h1') ?? '', HELD);
  assert.match(a.admit('gizmo', 'g1', holds(1), T0) ?? '', HELD);
  const why = a.admit('ff', 'f3', holds(1), T0) ?? '';
  assert.match(why, HELD);
  assert.ok(why.includes(ADMISSION_TAG), 'it goes back to the queue');
  assert.equal(a.admit('ff', 'f1', holds(1), T0), undefined);
  assert.match(a.parentRefusal(1, 3, T0, 'h1') ?? '', /every project's together \(its total 3\)/, 'never over the limit');
  assert.match(a.admit('ff', 'f4', holds(0), T0 + 1) ?? 'admitted', /admitted/, 'mid-turn it needs no second place');
});

test('w11648: the holder is refused at the full limit, and the next free place is its own', () => {
  const a = seated();
  const later = T0 + ADMISSION.SLOT_SEAT_MS - 1;
  assert.match(a.admit('ff', 'f1', holds(3), later) ?? '', /its total 3/);
  const after = later + ADMISSION.SLOT_SEAT_MS;
  assert.match(a.parentRefusal(2, 3, after, 'h1') ?? '', HELD);
  assert.equal(a.admit('ff', 'f1', holds(2), after), undefined);
});

test('w11648: a holder that waits long keeps no place, and its last turn counts from its end', () => {
  const a = seated();
  a.report('ff', ['f1', 'f2'], T0 + 60 * MIN);
  a.report('ff', ['f2'], T0 + 90 * MIN);
  assert.match(a.parentRefusal(1, 3, T0 + 99 * MIN, 'h1') ?? '', HELD);
  assert.equal(a.parentRefusal(1, 3, T0 + 101 * MIN, 'h1'), undefined);
});

test('w11648: the main daemon\'s own holder has its place too, before a project\'s reserve', () => {
  const a = seated({ session: 'h9', project: undefined });
  assert.match(a.admit('ff', 'f1', holds(2), T0) ?? '', HELD);
  assert.equal(a.parentRefusal(2, 3, T0, 'h9'), undefined);
  assert.equal(seated({ session: 'h9', project: undefined, midTurn: true }).admit('ff', 'f1', holds(2), T0), undefined);
});

test('w11648: a project at one under its cap leaves that for its slot\'s holder', () => {
  const a = seated();
  a.set('ff', { cap: 2, reserve: 1 });
  a.report('ff', ['f2'], T0);
  assert.match(a.admit('ff', 'f3', holds(0), T0) ?? '', /its cap 2\); the last free place is kept/);
  assert.equal(a.admit('ff', 'f1', holds(0), T0), undefined);
});

test('w11648: the last place of a computer is never kept for a holder, nor any without the setting', () => {
  assert.equal(seated().slotSeats(T0, 1), 0);
  assert.equal(admission(true).slotSeats(T0, 3), 0);
});

test('w11648: a holder\'s place under memory pressure, without the setting, or with its project gone: none', () => {
  let pressure: 'warn' | undefined;
  let steady = true;
  const child = { rec: { project: 'ff', cap: 2, reserve: 1 } as { project: string; leaving?: unknown }, attempts: 0, endedAt: 0, proc: {} as unknown };
  const kids = new ChildDaemons({ cfg: {}, appDir: 'nowhere', script: '', nodeArgs: [], version: '', holds: () => holds(0, pressure ? { pressure } : {}), send: () => undefined, log: () => undefined, steady: () => steady, slotHolders: () => [{ session: 'f1', project: 'ff', takenAt: T0 }], now: () => T0 } as unknown as ConstructorParameters<typeof ChildDaemons>[0]);
  (kids as unknown as { children: Map<string, unknown> }).children.set('ff', child);
  kids.admission.set('ff', { cap: 2, reserve: 1 });
  kids.admission.report('ff', ['f2'], T0);
  assert.equal(kids.occupancy()[0]!.kept, 1, 'the portals are told');
  pressure = 'warn';
  assert.equal(kids.admission.slotSeats(T0, 3), 0);
  pressure = undefined;
  steady = false;
  assert.equal(kids.admission.slotSeats(T0, 3), 0);
  steady = true;
  child.proc = undefined;
  assert.equal(kids.admission.slotSeats(T0, 3), 0);
});

test('w11648: whose worker holds a slot is the label of the take that gave it', () => {
  const at = new Date(T0).toISOString();
  assert.deepEqual(slotHoldersOf([{ holder: 'a', takenAt: at, label: { session: 'a', scope: 'ff' } }, { holder: 'b', takenAt: at, label: { session: 'a', scope: 'ff' } }, { holder: 'c', label: { session: 'c', scope: 'hub' } }, {}], new Set(['b'])), [
    { session: 'a', takenAt: T0, project: 'ff' },
    { session: 'b', takenAt: T0, midTurn: true },
    { session: 'c', takenAt: 0 },
  ]);
});

test('w11648: a take that got another worker\'s slot says for the log who lost it and why', () => {
  const why = 'held by 9c1d2384, stopped, unused for 6 min while another worker asks for a slot and none is free';
  assert.deepEqual(lostSlotLines(`ffu-slot: note\nffu-slot: took slot1 (last on w1-x): ${why}\nffu-slot: slot1 is ready\n`), [`took slot1 (last on w1-x): ${why}`]);
  assert.deepEqual(lostSlotLines('ffu-slot: took slot1: released\nffu-slot: took slot2 (last on b): yours\n'), []);
});

test('w11648: a project\'s place outlasts a restart of its daemon by 5 minutes, and a leaving one keeps none', () => {
  let now = T0;
  const kids = new ChildDaemons({ cfg: {}, appDir: 'nowhere', script: '', nodeArgs: [], version: '', holds: () => holds(0), send: () => undefined, log: () => undefined, steady: () => true, now: () => now } as unknown as ConstructorParameters<typeof ChildDaemons>[0]);
  const child = { rec: { project: 'ff', cap: 2, reserve: 1 } as { project: string; leaving?: unknown }, attempts: 0, endedAt: T0, proc: undefined as unknown };
  (kids as unknown as { children: Map<string, unknown> }).children.set('ff', child);
  kids.admission.set('ff', { cap: 2, reserve: 1 });
  const kept = () => kids.admission.kept('ff', now, 3);
  now = T0 + CHILDREN.KEEP_PLACES_MS - 1;
  assert.equal(kept(), 1);
  now += 1;
  assert.equal(kept(), 0, 'it does not come back');
  child.proc = {};
  assert.equal(kept(), 1);
  child.rec.leaving = { at: iso(0) };
  assert.equal(kept(), 0);
});

test('w11648: the other portal counts the kept place as taken, and shows only the agents that run', () => {
  const list = occupancyOf([{ project: 'ff', workers: 1, cap: 2, reserve: 2, running: true, kept: 1 }])!;
  assert.equal(list[0].kept, 1);
  assert.equal('kept' in occupancyOf([{ project: 'ff', workers: 1, cap: 2, reserve: 1, running: true }])![0], false);
  const o = new Occupancy();
  o.set('m3', list, T0);
  assert.deepEqual([o.takenOn('m3', T0), o.workersOn('m3', T0)], [2, 1]);
  assert.match(agentOthersLine(list) ?? '', /1 agent of other projects/);
});
