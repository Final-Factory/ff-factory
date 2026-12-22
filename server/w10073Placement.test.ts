// w10073 (lothsahn, 2026-12-22): balanced load-aware placement across placement.prefer + CI-runner & RAM load awareness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CI_BUSY_LOAD_PCT, RAM_LOAD_FLOOR_PCT, loadOf, loadText, pickComputer, type Computer, type PlacementPrefs } from './placement.ts';

const GB = 1024 ** 3;
const PREFS: PlacementPrefs = { prefer: ['lothdesktop', 'm5', 'biscuit', 'm3', 'beast'] };

const pc = (id: string, maxAgents: number, extra: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents,
  sandboxes: 4,
  maxSandboxes: 6,
  freeSandboxes: 4,
  memUsedBytes: 16 * GB,
  memTotalBytes: 64 * GB,
  editors: 0,
  maxEditors: 3,
  platform: 'win32',
  ...extra,
});

test('w10073: balances across placement.prefer instead of piling onto prefer[0] while others are idle', () => {
  const cs = [
    pc('lothdesktop', 10, { maxTotalAgents: 20, midTurn: 4, live: 4, cpuPct: 45 }),
    pc('m5', 4, { maxTotalAgents: 8, midTurn: 0, live: 0, cpuPct: 9 }),
    pc('biscuit', 4, { maxTotalAgents: 8, midTurn: 0, live: 0, cpuPct: 3 }),
    pc('beast', 6, { maxTotalAgents: 12, midTurn: 0, live: 0, cpuPct: 18 }),
    pc('lothlaptop', 1, { midTurn: 0, live: 0, cpuPct: 2 }),
  ];
  const p = pickComputer(cs, undefined, PREFS, 'agent')!;
  assert.equal(p.pick.id, 'biscuit', 'biscuit (3%) picked over lothdesktop (45%); lothlaptop stays overflow-only');
  assert.match(p.why, /least loaded in placement\.prefer/);
});

test('w10073: sequential placements spread evenly across idle preferred computers, never touching overflow while under spill', () => {
  const fleet = [
    pc('lothdesktop', 10, { maxTotalAgents: 20, cpuPct: 0 }),
    pc('m5', 4, { maxTotalAgents: 8, cpuPct: 0 }),
    pc('biscuit', 4, { maxTotalAgents: 8, cpuPct: 0 }),
    pc('m3', 3, { maxTotalAgents: 6, cpuPct: 0 }),
    pc('beast', 6, { maxTotalAgents: 12, cpuPct: 0 }),
    pc('lothlaptop', 1, { cpuPct: 0 }),
  ];
  const picks: string[] = [];
  for (let i = 0; i < 5; i++) {
    const p = pickComputer(fleet, undefined, PREFS, 'agent')!;
    picks.push(p.pick.id);
    p.pick.midTurn += 1;
    p.pick.live += 1;
  }
  assert.deepEqual(picks, ['lothdesktop', 'm5', 'biscuit', 'm3', 'beast'], 'one per preferred machine, lothlaptop untouched');
});

test('w10073: busy CI runners add CI_BUSY_LOAD_PCT to loadOf and route local work to CI-free machines', () => {
  assert.equal(CI_BUSY_LOAD_PCT, 25);
  const ldCi = pc('lothdesktop', 10, { maxTotalAgents: 20, midTurn: 2, live: 2, cpuPct: 15, ciBusy: 1 });
  assert.equal(loadOf(ldCi), 35, '10% agents + 25% CI = 35% > 15% CPU');
  assert.match(loadText(ldCi), /1 CI job/);
  const ldTwoCi = pc('lothdesktop', 10, { maxTotalAgents: 20, midTurn: 2, live: 2, cpuPct: 15, ciBusy: 2 });
  assert.equal(loadOf(ldTwoCi), 60, '10% agents + 50% CI = 60% (>= 50% spill)');
  assert.match(loadText(ldTwoCi), /2 CI jobs/);

  const beastIdle = pc('beast', 6, { maxTotalAgents: 12, midTurn: 0, live: 0, cpuPct: 18, ciBusy: 0 });
  const p = pickComputer([ldCi, beastIdle], undefined, PREFS, 'agent')!;
  assert.equal(p.pick.id, 'beast', 'beast (18%, 0 CI) beats lothdesktop (35%, 1 CI)');
});

test('w10073: high RAM (>= 70%) enters loadOf so RAM-bound machines are avoided before hitting 85% busy wall', () => {
  assert.equal(RAM_LOAD_FLOOR_PCT, 70);
  const m3Ram = pc('m3', 3, { midTurn: 0, cpuPct: 10, memUsedBytes: 14 * GB, memTotalBytes: 18 * GB });
  assert.equal(loadOf(m3Ram), 78, '14/18 GB = 78% >= 70% floor');
  const m3Normal = pc('m3', 3, { midTurn: 0, cpuPct: 10, memUsedBytes: 10 * GB, memTotalBytes: 18 * GB });
  assert.equal(loadOf(m3Normal), 10, '10/18 GB = 56% < 70% floor: does not inflate loadOf');
  const beastCalm = pc('beast', 6, { midTurn: 1, cpuPct: 25, memUsedBytes: 24 * GB, memTotalBytes: 64 * GB });
  const p = pickComputer([m3Ram, beastCalm], undefined, PREFS, 'agent')!;
  assert.equal(p.pick.id, 'beast', 'beast (25%) beats RAM-bound m3 (78%)');
});

test('w10073: when all computers are >= 50%, picks least loaded preferred computer instead of prefer[0]', () => {
  const cs = [
    pc('lothdesktop', 10, { maxTotalAgents: 20, midTurn: 6, live: 6, cpuPct: 95 }),
    pc('m5', 4, { maxTotalAgents: 8, midTurn: 3, live: 3, cpuPct: 70 }),
    pc('beast', 6, { maxTotalAgents: 12, midTurn: 3, live: 3, cpuPct: 55 }),
    pc('lothlaptop', 1, { midTurn: 0, live: 0, cpuPct: 60 }),
  ];
  const p = pickComputer(cs, undefined, PREFS, 'agent')!;
  assert.equal(p.pick.id, 'beast', 'beast (55%) beats overloaded lothdesktop (95%) and stays off overflow lothlaptop');
});
