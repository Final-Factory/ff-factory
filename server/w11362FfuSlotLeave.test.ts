// w11362 (follow-up): a worker that no longer needs an ffu build slot leaves its computer's slot line immediately
// (instead of holding a place or a 10-min slot reservation for nobody):
// - `ffu-slot leave` explicitly removes the session from waiters and `.line-seen` (local and brokered RPC args);
// - daemon `lineOf` / `sweepSlots` automatically drop waiters whose wait changed to anything other than a slot
//   (blocked on CI or a request, waiting on a person, DONE/closed, or stopped for good);
// - portal `slotWaitsOf` / `workerBlocked` / `workerTurnEnded` drop any active `slotGrants` when the wait changes
//   or the worker's turn ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NOW, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { brokeredSlotArgs, ffuSlotMain, readSlotState, releaseSlot, sweepSlots, takeSlot } from '../machine/ffuSlots.ts';
import { leftSlotLine, readPlace } from '../machine/ffuSlotPlaces.ts';
import { SLOT_GRANT_MS, slotWaitsOf } from './ffuSlotWait.ts';
import type { WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const iso = (min: number) => new Date(NOW + min * MIN).toISOString();

test('w11362: ffu-slot leave and daemon auto-dequeue drop waiters whose wait changed or who stopped', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'];
  const awake: Owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active'), dddd4444: own('active') };
  const as = (s: string, min: number, o = awake, lv = live) => at(root, s, NOW + min * MIN, { live: lv, owners: o });

  takeSlot(as('aaaa1111', 0), { remote });
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 1)), 4);
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 1)), 4);
  assert.equal(ffuSlotMain(['take'], as('dddd4444', 1)), 4);
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222', 'cccc3333', 'dddd4444']);
  assert.ok(readPlace(`${root}/ffu-sandboxes`, 'bbbb2222'));

  // 1. Explicit `ffu-slot leave`: removes bbbb2222 from waiters and drops its place file.
  const leaveDep = as('bbbb2222', 2);
  assert.equal(ffuSlotMain(['leave'], leaveDep), 0);
  assert.match(leaveDep.said.join(''), /left the ffu build slot line/);
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['cccc3333', 'dddd4444']);
  assert.equal(readPlace(`${root}/ffu-sandboxes`, 'bbbb2222'), undefined);

  // Calling leave again when not in line succeeds cleanly.
  const leaveAgain = as('bbbb2222', 2);
  assert.equal(ffuSlotMain(['leave'], leaveAgain), 0);
  assert.match(leaveAgain.said.join(''), /were not in the ffu build slot line/);

  // 2. Daemon auto-dequeue: cccc3333's wait changes to blocked on CI/request (no slotWait) -> immediately dropped!
  releaseSlot(as('aaaa1111', 2));
  // While cccc3333 is still active and asking, dddd4444 cannot jump ahead.
  assert.equal(ffuSlotMain(['take'], as('dddd4444', 2)), 4);
  const blockedOnCi: Owners = { ...awake, cccc3333: own('blocked') };
  assert.equal(leftSlotLine(as('dddd4444', 2, blockedOnCi).facts, 'cccc3333', NOW + 2 * MIN), true);
  const { facts } = as('dddd4444', 2, { ...awake, cccc3333: own('blocked') });
  assert.equal(leftSlotLine({ ...facts!, known: ['dddd4444'] }, 'cccc3333', NOW + 2 * MIN), false, 'w11563: a worker this portal does not know keeps its place');
  // Now dddd4444 takes the slot right away!
  assert.equal(ffuSlotMain(['take'], as('dddd4444', 2, blockedOnCi)), 0);

  // 3. Stopped/DONE waiter is pruned from slots.json and .line-seen by sweepSlots.
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 3)), 4);
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222']);
  const afterDone: Owners = { aaaa1111: own('active'), dddd4444: own('active') };
  sweepSlots(as('', 3, afterDone, ['aaaa1111', 'dddd4444']));
  assert.equal(readSlotState(root).waiters, undefined, 'stopped/DONE waiter pruned from slots.json by sweep');
  assert.equal(readPlace(`${root}/ffu-sandboxes`, 'bbbb2222'), undefined, 'place file dropped');

  // 4. A sleeper WITH slotWait is NOT dropped even when stopped.
  const sleeperOwners: Owners = { ...awake, bbbb2222: { ...own('blocked'), slotWait: iso(3) } };
  assert.equal(leftSlotLine(as('dddd4444', 4, sleeperOwners, ['aaaa1111', 'dddd4444']).facts, 'bbbb2222', NOW + 4 * MIN), false);

  // 5. brokeredSlotArgs accepts `leave` with no extra flags.
  assert.deepEqual(brokeredSlotArgs({ cmd: 'leave' }), ['leave']);
  assert.throws(() => brokeredSlotArgs({ cmd: 'leave', branch: 'x' }), /leave takes no branch/);
});

test('w11362: slotWaitsOf drops a 10-min slotGrant once the request is blocked on CI/request, waiting on a person, or done', () => {
  const mk = (id: string, status: WorkItem['status'], extra: Partial<WorkItem> = {}) =>
    ({ id, title: id, status, sessionIds: ['bbbb'], slotGrants: [{ session: 'bbbb', machine: 'm5', since: iso(1), at: iso(5) }], ...extra }) as unknown as WorkItem;
  const atNow = NOW + 6 * MIN;
  assert.equal(slotWaitsOf([mk('w1', 'active')], atNow).length, 1, 'active request keeps its grant while worker takes slot');
  assert.equal(slotWaitsOf([mk('w1', 'blocked', { blocked: { kind: 'ci', ref: 'Final-Factory/ffu#1', what: 'CI', at: iso(6), by: 'worker bbbb' } })], atNow).length, 0, 'blocked on CI drops slot grant immediately');
  assert.equal(slotWaitsOf([mk('w1', 'question')], atNow).length, 0, 'waiting on a person drops slot grant immediately');
  assert.equal(slotWaitsOf([mk('w1', 'done')], atNow).length, 0, 'DONE request drops slot grant immediately');
  assert.equal(slotWaitsOf([mk('w1', 'active', { movedOff: { bbbb: iso(6) } })], atNow).length, 0, 'moved-off worker drops slot grant immediately');
  assert.equal(slotWaitsOf([mk('w1', 'active')], NOW + 5 * MIN + SLOT_GRANT_MS).length, 0, 'expired grant still lapses');
});
