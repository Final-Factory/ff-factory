// w10073: prefer warm game sandboxes and idle Unity editors to reduce cold starts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pickComputer, pickFreeGameSandbox, WARM_EDITOR_MARGIN_PCT, type Computer, type PlacementPrefs } from './placement.ts';

const pc = (id: string, over: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents: 6,
  sandboxes: 4,
  maxSandboxes: 6,
  freeSandboxes: 2,
  cpuPct: 10,
  platform: 'win32',
  ...over,
});

const PREFS: PlacementPrefs = { prefer: ['lothdesktop', 'm5', 'biscuit', 'beast'] };

test('w10073 pickFreeGameSandbox: prefers a free sandbox with a warm running or starting Unity editor over a cold sandbox', () => {
  const sbs = [
    { id: 'slot1', busy: false, unity: { state: 'stopped' } },
    { id: 'slot2', busy: true, unity: { state: 'running' } },
    { id: 'slot3', busy: false, unity: { state: 'running' } },
    { id: 'slot4', busy: false, unity: { state: 'starting' } },
  ];
  assert.equal(pickFreeGameSandbox(sbs, (s) => !s.busy)?.id, 'slot3');

  // If only starting is free, picks starting over stopped
  const sbs2 = [
    { id: 'slot1', busy: false, unity: { state: 'stopped' } },
    { id: 'slot4', busy: false, unity: { state: 'starting' } },
  ];
  assert.equal(pickFreeGameSandbox(sbs2, (s) => !s.busy)?.id, 'slot4');

  // If no warm sandbox is free, falls back to first free cold sandbox
  const sbs3 = [
    { id: 'slot1', busy: true, unity: { state: 'running' } },
    { id: 'slot2', busy: false, unity: { state: 'stopped' } },
  ];
  assert.equal(pickFreeGameSandbox(sbs3, (s) => !s.busy)?.id, 'slot2');

  // None free -> undefined
  assert.equal(pickFreeGameSandbox(sbs3, () => false), undefined);
});

test('w10073 pickComputer(game): prefers existing freeSandboxes over cold sandbox creation', () => {
  const lothCold = pc('lothdesktop', { cpuPct: 5, sandboxes: 4, maxSandboxes: 6, freeSandboxes: 0 });
  const m5Free = pc('m5', { platform: 'darwin', cpuPct: 20, sandboxes: 4, maxSandboxes: 6, freeSandboxes: 2 });

  // Game work picks m5 (has existing free sandbox) instead of cloning a new cold sandbox on lothdesktop
  assert.equal(pickComputer([lothCold, m5Free], undefined, PREFS, 'game')?.pick.id, 'm5');

  // Agent work ignores freeSandboxes and picks less-loaded lothdesktop
  assert.equal(pickComputer([lothCold, m5Free], undefined, PREFS, 'agent')?.pick.id, 'lothdesktop');
});

test('w10073 pickComputer(game): prefers a computer with a warm idle editor within WARM_EDITOR_MARGIN_PCT of lowest load', () => {
  const lothCold = pc('lothdesktop', { cpuPct: 10, idleEditors: 0 });
  const m5Warm = pc('m5', { platform: 'darwin', cpuPct: 10 + WARM_EDITOR_MARGIN_PCT, idleEditors: 1 });
  const biscuitHotWarm = pc('biscuit', { cpuPct: 10 + WARM_EDITOR_MARGIN_PCT + 5, idleEditors: 1 });

  // Within margin (20% vs 10%): picks warm m5 over cold lothdesktop
  assert.equal(pickComputer([lothCold, m5Warm], undefined, PREFS, 'game')?.pick.id, 'm5');

  // Outside margin (25% vs 10%): does NOT overload biscuit just for a warm editor; picks cold lothdesktop
  assert.equal(pickComputer([lothCold, biscuitHotWarm], undefined, PREFS, 'game')?.pick.id, 'lothdesktop');

  // Agent work ignores idleEditors and picks cold lothdesktop (10% < 20%)
  assert.equal(pickComputer([lothCold, m5Warm], undefined, PREFS, 'agent')?.pick.id, 'lothdesktop');
});
