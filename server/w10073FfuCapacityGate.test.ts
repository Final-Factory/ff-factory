import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cargoShortOf, ffuSlotFreeOf, ffuSlotsFullOf, ffuSlotsPass, isFfuCargoWork } from '../shared/capacity.ts';
import type { FfuSlotsReport, FfuSlotView } from '../shared/types.ts';
import { priorityRank } from '../shared/types.ts';
import { fitOf, forFfu, pickComputer, type Computer, type PlacementPrefs } from './placement.ts';
import { FFU_SLOT_CONTENDED_IDLE_MS, FFU_SLOT_CONTENDED_WAIT_MS, FFU_SLOT_WAIT_GRACE_MS, sweepSlots, takeSlot } from '../machine/ffuSlots.ts';
import { NOW, at, own, ownP, settle, world } from './ffuSlotsTestKit.ts';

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

test('w10073: isFfuCargoWork and ffuSlotsPass catch agent-seat FFU requests filed without repo while excluding portal/game/skill work', () => {
  // Real patterns from w10289, w10301, w10283, w10254 (filed with repo: undefined, needs: 'agent')
  assert.equal(isFfuCargoWork({ needs: 'agent', title: 'FFU: join Direct structures to Junction' }), true);
  assert.equal(isFfuCargoWork({ needs: 'agent', title: 'FFU ff1 import: carry building health & heat temperatures' }), true);
  assert.equal(isFfuCargoWork({ needs: 'agent', title: 'Fix flaky owner_term standby-port test', brief: 'Repo Final-Factory/ffu. Check crates/ffu-server/tests/owner_term.rs.' }), true);
  assert.equal(isFfuCargoWork({ repo: 'Final-Factory/ffu', needs: 'agent', title: 'Bot soak run' }), true);

  // Exclusions: explicit non-FFU repo, game-sandbox work, portal/ffbox/ff-agents/skill work
  assert.equal(isFfuCargoWork({ repo: 'Final-Factory/ff-factory', needs: 'agent', title: 'FFU slot gate' }), false);
  assert.equal(isFfuCargoWork({ repo: 'Final-Factory/FinalFactory', needs: 'game', title: 'FF1 fix (check FFU too)' }), false);
  assert.equal(isFfuCargoWork({ needs: 'game', title: 'FFU: wait before seat flip' }), false);
  assert.equal(isFfuCargoWork({ needs: 'agent', title: 'FF Factory: broken-test CI hold on ffu stayed on' }), false);
  assert.equal(isFfuCargoWork({ needs: 'agent', title: 'ffu-build-test skill: ci_local.sh lock fix' }), false);

  const allHeld: FfuSlotsReport = {
    at: '2026-12-23T05:15:00.000Z',
    max: 4,
    slots: [slot('slot1', true), slot('slot2', true), slot('slot3', true), slot('slot4', true)],
  };
  const biscuit = pc('biscuit', allHeld, { platform: 'linux' });
  const pass = ffuSlotsPass(
    { needs: 'agent', title: 'FFU ff1 import: building damage and temperatures are dropped' },
    ['biscuit'],
    { biscuit: fitOf(biscuit) },
  );
  assert.deepEqual(pass.ids, []);
  assert.equal(pass.passed.length, 1);
});

test('w10073: stopped/CI-waiting slots free after 5 min and portal-queued ffuQueued triggers contended sweep with zero local waiters', (t) => {
  assert.equal(FFU_SLOT_WAIT_GRACE_MS, 5 * 60_000);
  assert.equal(FFU_SLOT_CONTENDED_WAIT_MS, 5 * 60_000);

  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { max: 2 }), { branch: 'w10158-compare', remote });
  takeSlot(at(root, 'bbbb2222', NOW, { max: 2, live: ['aaaa1111', 'bbbb2222'] }), { branch: 'w10216-urgent', remote });
  settle(root, 'slot1');
  settle(root, 'slot2');

  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: ownP('active', 'high'), bbbb2222: ownP('active', 'urgent') };
  const afterIdle = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;

  // Without local waiters or portal ffuQueued, sweep keeps running holders until 2 h.
  const quiet = at(root, '', afterIdle, { live, owners, max: 2 });
  quiet.procs = () => ['node'];
  assert.deepEqual(sweepSlots(quiet), []);

  // With portal-queued high-priority FFU work (ffuQueued) and zero local waiters, sweep frees the idle high-priority
  // holder (slot1) while keeping the higher-priority urgent holder (slot2).
  const queued = at(root, '', afterIdle, { live, owners, max: 2 });
  queued.procs = () => ['node'];
  queued.facts!.ffuQueued = [priorityRank('high')];
  assert.deepEqual(sweepSlots(queued), ['slot1']);
});

test('w10073: m3 with 3/3 slots held (max 4) and 23 GB free (< 40 GB new-slot floor) is full, not advertised as Next FFU work', () => {
  const m3Report: FfuSlotsReport = {
    at: '2026-12-23T05:35:00.000Z',
    max: 4,
    slots: [slot('slot1', true), slot('slot2', true), slot('slot3', true)],
  };
  const gb23 = 23 * 1024 ** 3;
  const gb45 = 45 * 1024 ** 3;

  // Under 40 GB: cannot make slot 4 -> full, not free.
  assert.match(ffuSlotsFullOf(m3Report, 0, gb23)!, /cannot make slot 4 with 23\.0 GB free, under 40 GB/);
  assert.equal(ffuSlotFreeOf(m3Report, 0, gb23), false);

  // At 45 GB: can make slot 4 -> free, not full.
  assert.equal(ffuSlotsFullOf(m3Report, 0, gb45), undefined);
  assert.equal(ffuSlotFreeOf(m3Report, 0, gb45), true);

  // pickComputer(ffu) skips m3 (23 GB) and queues when m3 is the only computer.
  const m3Low: Computer = {
    ...pc('m3', undefined),
    ffuSlotsFull: ffuSlotsFullOf(m3Report, 0, gb23),
    ffuSlotFree: ffuSlotFreeOf(m3Report, 0, gb23),
    cargoShort: cargoShortOf(gb23, 15),
  };
  assert.equal(pickComputer([m3Low], undefined, forFfu(PREFS, true), 'agent'), undefined);
});
