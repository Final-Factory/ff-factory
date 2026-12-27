// w10073: FFU slot-utilization spreading in pickComputer + placement-aware ranking in ffuMovePass.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { FfuSlotsReport, SessionInfo } from '../shared/types.ts';
import { ffuMovePass } from './ffuMove.ts';
import { ffuLoadOf, forFfu, pickComputer, type Computer, type PlacementPrefs } from './placement.ts';

const pc = (id: string, over: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents: 6,
  sandboxes: 4,
  maxSandboxes: 6,
  freeSandboxes: 4,
  cpuPct: 10,
  platform: 'win32',
  ...over,
});

const PREFS: PlacementPrefs = { prefer: ['lothdesktop', 'm5', 'biscuit', 'beast', 'm3'] };

test('w10073 ffuLoadOf: factors FFU slot utilization into effective load', () => {
  // 2 of 4 slots held (2 free) => 50% slot load, overrides 10% CPU
  assert.equal(ffuLoadOf(pc('lothdesktop', { cpuPct: 10, ffuSlotsFree: 2, ffuSlotsMax: 4 })), 50);
  // 0 of 4 slots held (4 free) => 0% slot load, keeps 15% CPU
  assert.equal(ffuLoadOf(pc('m5', { cpuPct: 15, ffuSlotsFree: 4, ffuSlotsMax: 4 })), 15);
  // 3 of 4 slots held (1 free) => 75% slot load
  assert.equal(ffuLoadOf(pc('lothdesktop', { cpuPct: 20, ffuSlotsFree: 1, ffuSlotsMax: 4 })), 75);
  // Unknown FFU slots => falls back to base loadOf
  assert.equal(ffuLoadOf(pc('m3', { cpuPct: 12 })), 12);
});

test('w10073 pickComputer(ffu): spreads FFU builds to preferred computer with more free FFU slots before saturating one box', () => {
  const loth = pc('lothdesktop', { cpuPct: 15, midTurn: 2, maxAgents: 10, ffuSlotFree: true, ffuSlotsFree: 2, ffuSlotsMax: 4 });
  const m5 = pc('m5', { platform: 'darwin', cpuPct: 15, midTurn: 0, maxAgents: 4, ffuSlotFree: true, ffuSlotsFree: 4, ffuSlotsMax: 4 });
  const biscuit = pc('biscuit', { cpuPct: 10, midTurn: 1, maxAgents: 4, ffuSlotFree: true, ffuSlotsFree: 3, ffuSlotsMax: 4 });

  // FFU work sees loth at 50% (2/4 slots), biscuit at 25% (1/4 slots), m5 at 15% (0/4 slots, 15% CPU) -> picks m5
  const ffuPick = pickComputer([loth, m5, biscuit], undefined, forFfu(PREFS, true), 'agent');
  assert.equal(ffuPick?.pick.id, 'm5');

  // Once m5 has 1 slot used (25%) and biscuit has 0 slots used (10% CPU), picks biscuit
  const m5Used1 = { ...m5, ffuSlotsFree: 3 };
  const biscuitFree4 = { ...biscuit, ffuSlotsFree: 4, midTurn: 0 };
  const ffuPick2 = pickComputer([loth, m5Used1, biscuitFree4], undefined, forFfu(PREFS, true), 'agent');
  assert.equal(ffuPick2?.pick.id, 'biscuit');

  // Non-FFU work ignores ffuSlotsFree/ffuSlotsMax and uses base loadOf (loth 20%, biscuit 25%, m5 15%) -> still m5,
  // but when loth is 10% base load and m5 is 20% base load, non-FFU picks loth even if loth has 3/4 FFU slots held.
  const lothLowCpu = pc('lothdesktop', { cpuPct: 10, midTurn: 1, maxAgents: 10, ffuSlotFree: true, ffuSlotsFree: 1, ffuSlotsMax: 4 });
  const m5MidCpu = pc('m5', { platform: 'darwin', cpuPct: 20, midTurn: 0, maxAgents: 4, ffuSlotFree: true, ffuSlotsFree: 4, ffuSlotsMax: 4 });
  assert.equal(pickComputer([lothLowCpu, m5MidCpu], undefined, PREFS, 'agent')?.pick.id, 'lothdesktop');
  assert.equal(pickComputer([lothLowCpu, m5MidCpu], undefined, forFfu(PREFS, true), 'agent')?.pick.id, 'm5');
});

const NOW = Date.parse('2026-12-22T06:00:00Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const held = (id: string, holder: string) => ({ id, holder, free: false, stale: false });
const free = (id: string) => ({ id, free: true, stale: false });
const report = (slots: FfuSlotsReport['slots'], waiters: FfuSlotsReport['waiters'] = []): FfuSlotsReport => ({ at: iso(60_000), max: 4, slots, ...(waiters.length ? { waiters } : {}) });
const worker = (id: string) => ({ id, kind: 'worker', status: 'idle', machineId: 'lothdesktop', machineSandbox: 'slot5', pendingPermissions: [] }) as unknown as SessionInfo;

test('w10073 ffuMovePass: ranks preferred non-avoided computers ahead of overflow/avoided lothlaptop even when lothlaptop has more free slots', () => {
  const lothReport = report([held('s1', 'h1'), held('s2', 'h2'), held('s3', 'h3'), held('s4', 'h4')], [{ session: 'waiter1', since: iso(40 * 60_000), seen: iso(30_000) }]);
  const laptopReport = report([free('s1'), free('s2'), free('s3'), free('s4')]); // 4 free
  const m5Report = report([held('s1', 'x'), free('s2'), free('s3')]); // 3 free (s2, s3 + s4 creatable)
  const biscuitReport = report([held('s1', 'x'), held('s2', 'y'), free('s3')]); // 2 free
  const said: string[] = [];
  const told = ffuMovePass(
    {
      places: [
        pc('lothdesktop', { ffuSlotsFull: 'all 4 held' }),
        pc('lothlaptop', { cpuPct: 5, ffuSlotFree: true }), // overflow (not in prefer)
        pc('m5', { platform: 'darwin', cpuPct: 35, ffuSlotFree: true }),
        pc('biscuit', { cpuPct: 10, ffuSlotFree: true }),
      ],
      statsOf: (id) => ({ ffuSlots: id === 'lothdesktop' ? lothReport : id === 'lothlaptop' ? laptopReport : id === 'm5' ? m5Report : biscuitReport }),
      session: (id) => (id === 'waiter1' ? worker('waiter1') : undefined),
      openWork: () => [{ id: 'w10073', title: 'test ffu move' }],
      told: new Map(),
      report: (t) => said.push(t),
      prefs: PREFS,
    },
    NOW,
  );
  assert.deepEqual(told, ['waiter1']);
  assert.equal(said.length, 1);
  // biscuit (preferred, 10% load) beats m5 (preferred, 35% load), and both beat lothlaptop (overflow, 4 free)
  assert.match(said[0]!, /stop_agent waiter1 with move_to "biscuit"/);
  assert.match(said[0]!, /while biscuit, m5, lothlaptop have one to take/);
});

test('w10073 ffuMovePass: excludes held computers from move offers', () => {
  const lothReport = report([held('s1', 'h1'), held('s2', 'h2'), held('s3', 'h3'), held('s4', 'h4')], [{ session: 'waiter1', since: iso(40 * 60_000), seen: iso(30_000) }]);
  const free4 = report([free('s1'), free('s2'), free('s3'), free('s4')]);
  const said: string[] = [];
  const told = ffuMovePass(
    {
      places: [
        pc('lothdesktop', { ffuSlotsFull: 'all 4 held' }),
        pc('m5', { platform: 'darwin', cpuPct: 5, ffuSlotFree: true }),
        pc('biscuit', { cpuPct: 20, ffuSlotFree: true }),
      ],
      statsOf: (id) => ({ ffuSlots: id === 'lothdesktop' ? lothReport : free4 }),
      session: (id) => (id === 'waiter1' ? worker('waiter1') : undefined),
      openWork: () => [{ id: 'w10073', title: 'test held' }],
      told: new Map(),
      report: (t) => said.push(t),
      prefs: { ...PREFS, hold: { m5: 'Ben testing' } },
    },
    NOW,
  );
  assert.deepEqual(told, ['waiter1']);
  assert.match(said[0]!, /stop_agent waiter1 with move_to "biscuit"/);
  assert.doesNotMatch(said[0]!, /\bm5\b/);
});
