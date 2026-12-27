import { NOW, at, ownP, settle, world } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FFU_SLOT_CONTENDED_IDLE_MS, ffuSlotMain, readSlotState, realFfuSlotDeps, slotTarget, slotsReport, sweepSlots, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { benchLockDir } from '../machine/benchLock.ts';
import { benchQueueDir } from '../machine/benchQueue.ts';

/**
 * w10898: on biscuit (2026-12-24 14:06Z) the sweep freed a slot as "unused for 44 min" while its worker ran timed legs from
 * that slot's builds. A run writes nothing in the slot; it was freed between one pair of legs and the next.
 */

const MIN = 60_000;
const LATE = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 5 * MIN;
const owners = { aaaa1111: ownP('active', 'normal'), bbbb2222: ownP('active', 'normal') };

/** aaaa1111 holds the only slot, built at NOW; bbbb2222 asks for one at `when`. */
function held(t: { after: (fn: () => void) => void }) {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live: ['aaaa1111'], owners }), { remote });
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'release'), { recursive: true });
  settle(root, 'slot1');
  return root;
}
const as = (root: string, session: string, when: number, over: Partial<FfuSlotDeps> = {}, live = ['aaaa1111', 'bbbb2222']) =>
  Object.assign(at(root, session, when, { live, owners }), { procs: () => ['explorer.exe'] }, over);
const asks = (root: string, when: number, over: Partial<FfuSlotDeps> = {}) => ffuSlotMain(['take'], as(root, 'bbbb2222', when, over));
const holder = (root: string) => readSlotState(root).slots[0].holder;

test('w10898: a timed ticket of the holder, running or in line, keeps its slot; without one the slot goes as before', (t) => {
  const root = held(t);
  const timedTicket = (s: string) => (s === 'aaaa1111' ? 'guardian soak A3' : undefined);
  assert.equal(asks(root, LATE, { timedTicket }), 4);
  assert.deepEqual(sweepSlots(as(root, '', LATE + MIN, { timedTicket })), []);
  assert.equal(holder(root), 'aaaa1111');
  const other = (s: string) => (s === 'cccc3333' ? 'a leg of someone else' : undefined);
  assert.equal(asks(root, LATE + 2 * MIN, { timedTicket: other }), 0);
  assert.equal(holder(root), 'bbbb2222');
});

test('w10898: the idle time counts from the last run the daemon saw, so the minutes between two legs free nothing', (t) => {
  const root = held(t);
  const leg = `${slotTarget(root, 'slot1')}/release/ffu-server --guardians 2`;
  slotsReport(as(root, '', LATE, { procs: () => [leg] }));
  assert.equal(asks(root, LATE + 3 * MIN), 4, 'the leg ended, the next has not begun');
  assert.deepEqual(sweepSlots(as(root, '', LATE + 4 * MIN)), []);
  assert.equal(holder(root), 'aaaa1111');
  assert.equal(asks(root, LATE + FFU_SLOT_CONTENDED_IDLE_MS + MIN), 0, 'no run for the whole limit: it goes');
});

test('w10898: a process a gone holder left is not noted, and one holder\'s run says nothing of the next', (t) => {
  const root = held(t);
  const leg = `${slotTarget(root, 'slot1')}/release/ffu-server`;
  const file = path.join(root, 'ffu-sandboxes', 'runs.json');
  slotsReport(as(root, '', LATE, { procs: () => [leg] }, ['bbbb2222']));
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, JSON.stringify({ slot1: { holder: 'cccc3333', at: new Date(LATE).toISOString() } }));
  assert.equal(asks(root, LATE + MIN), 0);
  fs.writeFileSync(file, '{ torn');
  assert.equal(slotsReport(as(root, '', LATE + 2 * MIN)).slots.length, 1, 'an unreadable file changes nothing');
});

test('w10898: the real reader finds an exclusive ticket by its session, not a shared or a revoked one', (t) => {
  const { root } = world(t);
  const q = benchQueueDir(benchLockDir(root));
  const ticket = (n: number, session: string, mode: string) => {
    const dir = path.join(q, `t0000000${n}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ pid: process.pid, mode, session, what: `leg ${n}`, created: new Date().toISOString() }));
    return dir;
  };
  ticket(1, 'aaaa1111', 'exclusive');
  ticket(2, 'bbbb2222', 'shared');
  fs.writeFileSync(path.join(ticket(3, 'cccc3333', 'exclusive'), 'revoked'), JSON.stringify({ at: new Date().toISOString(), why: 'over' }));
  const d = realFfuSlotDeps({ FF_WORKER_ROOT: root });
  assert.deepEqual(['aaaa1111', 'bbbb2222', 'cccc3333'].map((s) => d.timedTicket!(s)), ['leg 1', undefined, undefined]);
});
