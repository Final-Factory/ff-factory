import { NOW, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ADMISSION_TAG, Admission, type MachineHolds } from '../machine/childAdmission.ts';
import { FFU_COLD_BUILD_GB, FFU_HANDOVER_GB, FFU_WARM_TARGET_MIN_GB, admissionNeedGB, judgeAdmission } from '../machine/ffuSlotAdmission.ts';
import { ffuSlotMain, readSlotState, releaseSlot, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { FFU_WARM_TARGET_GB, cargoShortOf, ffuSlotFreeOf, steadyFloorGB } from '../shared/capacity.ts';
import { priorityRank, type FfuSlotView, type FfuSlotsReport } from '../shared/types.ts';
import { slotTurn, type SlotWait } from './ffuSlotWait.ts';
import { Occupancy, agentOthersLine, occupancyOf } from './machineCensus.ts';
import { agentBusyReasons, busyReasons, forFfu, forFirstFfu, pickComputer, roomForWork, roomNow, type Computer } from './placement.ts';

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

test('w11648: a worker asleep since a refusal for disk is woken once the room is there, and not before', () => {
  const r = report({ warmGB: 11, waiters: [{ session: 'bbbb', since: iso(1), seen: iso(9), disk: true }] });
  assert.equal(turn(r, 20.5, true), false, 'under 10 + 11');
  assert.equal(turn(r, 21.5, true), true);
  assert.equal(turn(r, 29, false), false, 'without it: 30 GB');
  assert.equal(turn(r, 40, false), false, 'without it: its own disk wait bars it');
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
  assert.equal(steadyFloorGB(10, report({ warmGB: 11 })), 21);
  assert.equal(steadyFloorGB(10, undefined), 10 + FFU_COLD_BUILD_GB);
  const r = report({ warmGB: 11 });
  assert.equal(ffuSlotFreeOf(r, 0, 22 * GB, 10, steadyFloorGB(10, r)), true);
  assert.equal(ffuSlotFreeOf(r, 0, 22 * GB, 10), false);
  assert.match(cargoShortOf(20 * GB, 10, 21) ?? '', /21/);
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
  assert.equal(a.kept('ff', T0), 1);
  assert.match(a.parentRefusal(2, 3, T0) ?? '', /held for other projects under their reserve/);
  assert.match(a.admit('gizmo', 'g1', holds(2), T0) ?? '', /held for other projects/);
  assert.equal(a.parentRefusal(1, 3, T0), undefined);
  assert.equal(a.admit('ff', 'f1', holds(2), T0), undefined);
  assert.equal(a.kept('ff', T0), 0);
  const b = admission(false);
  assert.equal(b.kept('ff', T0), 0);
  assert.equal(b.parentRefusal(2, 3, T0), undefined);
});

test('w11648: the kept place takes no start under memory pressure, and stays kept', () => {
  const a = admission(true);
  for (const pressure of ['warn', 'critical'] as const) {
    const why = a.admit('ff', 'f1', holds(0, { pressure }), T0) ?? '';
    assert.match(why, new RegExp(`memory pressure is ${pressure}`));
    assert.ok(why.includes(ADMISSION_TAG), 'it goes back to the queue');
  }
  assert.equal(a.kept('ff', T0), 1);
  assert.equal(admission(false).admit('ff', 'f1', holds(0, { pressure: 'warn' }), T0), undefined, 'without it: as before');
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
