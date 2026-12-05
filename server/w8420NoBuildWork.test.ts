// w8420: LothLaptop takes no build or test work (lothsahn's standing rule: it shuts off when our work runs on it; it went
// down at 08:51Z on 2026-12-05 with four ffu CI jobs on it, w8413). The placement, capacity, timed and ffu move-offer lines
// never name it for game-repo, FFU, timed, player or window work; read-only agent work still goes there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_BUILD_WORK, noBuildWorkOf, timedPlacementRefusalOf } from './machines.ts';
import { busyReasons, capacityLines, fitOf, hasAgentRoom, hasRoom, pickComputer, pickTimed, timedLine, type Computer } from './placement.ts';
import { ffuMovePass } from './ffuMove.ts';
import { buildWorkOf, unfitWhy } from '../shared/capacity.ts';
import type { FfuSlotsReport, SessionInfo } from '../shared/types.ts';

const GB = 1024 ** 3;
const NOW = Date.parse('2026-12-05T12:00:00Z');
// LothLaptop as the portal builds it (agents.ts): its timed refusal and its no-build-work reason both from machines.ts.
const LAPTOP = { noTimedRuns: timedPlacementRefusalOf({ id: 'lothlaptop' }), noBuildWork: noBuildWorkOf('lothlaptop') };
const box = (id: string, maxAgents: number, platform: string, o: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents,
  sandboxes: 1,
  maxSandboxes: Math.max(1, Math.ceil(maxAgents / 2)),
  freeSandboxes: 1,
  memUsedBytes: 8 * GB,
  memTotalBytes: 64 * GB,
  editors: 0,
  maxEditors: 2,
  platform,
  ...o,
});
// LothLaptop idle with every kind of room; every other computer full, so a bare room count would pick it.
const laptop = (o: Partial<Computer> = {}) => box('lothlaptop', 4, 'win32', { ...LAPTOP, ffuSlotFree: true, agentSeats: 2, ...o });
const full = (c: Computer): Computer => ({ ...c, freeSandboxes: 0, sandboxes: c.maxSandboxes, agentSeats: 0 });
const fleet = () => [full(box('beast', 6, 'win32')), full(box('lothdesktop', 10, 'win32')), laptop()];
const work = (o: Record<string, unknown>) => ({ needs: 'agent' as const, title: 'read the logs', brief: 'read only', notes: [], ...o });

test('w8420: the policy names LothLaptop alone, quoting lothsahn; any id case', () => {
  assert.deepEqual(Object.keys(NO_BUILD_WORK), ['lothlaptop']);
  assert.match(noBuildWorkOf('lothlaptop') ?? '', /takes no build or test work.*overheats.*read-only agent work is fine \(w8420\)/);
  assert.equal(noBuildWorkOf({ id: 'lothlaptop' }), NO_BUILD_WORK.lothlaptop);
  for (const id of ['lothdesktop', 'beast', 'm3', 'm5', 'biscuit', undefined]) assert.equal(noBuildWorkOf(id), undefined, String(id));
  assert.match(timedPlacementRefusalOf({ id: 'lothlaptop' }) ?? '', /^it takes no build or test work: lothsahn/);
});

test('w8420: no game room on LothLaptop (so no game placement, room move or away move goes there); agent room stays', () => {
  const p = laptop();
  assert.equal(hasRoom(p), false);
  assert.ok(busyReasons(p).some((r) => /takes no build or test work \(lothsahn/.test(r)), busyReasons(p).join('; '));
  assert.equal(hasAgentRoom(p), true, 'read-only agent work still has room there');
  assert.equal(pickComputer(fleet(), undefined, {}, 'game'), undefined, 'game work waits; it never names lothlaptop');
  assert.equal(pickComputer(fleet(), 'lothlaptop', {}, 'game'), undefined, 'not even as the last computer used');
  assert.equal(pickComputer(fleet(), undefined, { prefer: ['lothlaptop'] }, 'game'), undefined, 'not even preferred');
  assert.equal(pickComputer(fleet(), undefined, {}, 'agent')?.pick.id, 'lothlaptop', 'read-only agent work goes there when nothing else has room');
});

test('w8420: FFU work never goes to LothLaptop, even with an ffu slot free and agent room; it goes elsewhere or waits', () => {
  assert.equal(pickComputer(fleet(), undefined, { ffu: true }, 'agent'), undefined);
  const withM5 = [...fleet(), box('m5', 4, 'darwin', { ffuSlotFree: true, agentSeats: 2 })];
  const p = pickComputer(withM5, undefined, { ffu: true }, 'agent')!;
  assert.equal(p.pick.id, 'm5');
  assert.match(p.why, /never lothlaptop \(it takes no build or test work/);
  assert.equal(fitOf(laptop()).ffuSlotFree, undefined, 'the room fit never says LothLaptop has an ffu slot to take');
});

test('w8420: timed work, its capacity line and timed placement never name LothLaptop', () => {
  assert.equal(pickTimed(fleet(), {}, 'timed'), undefined);
  assert.equal(pickTimed([laptop()], {}, 'timed:win32'), undefined);
  assert.equal(pickComputer(fleet(), undefined, {}, 'game', false, 'timed'), undefined);
  const open = [box('beast', 6, 'win32'), laptop()];
  assert.equal(pickTimed(open, {}, 'timed')?.pick.id, 'beast');
  const line = timedLine(open) ?? '';
  assert.match(line, /^Next timed work .*: beast \(/);
  assert.doesNotMatch(line, /\): lothlaptop|> lothlaptop/);
  const busy = timedLine([full(box('beast', 6, 'win32')), laptop()]) ?? '';
  assert.doesNotMatch(busy, /first of: [^;]*lothlaptop/, busy);
  for (const l of capacityLines(open, undefined, {})) {
    if (l.startsWith('Next timed work') || l.startsWith('Next game work') || /goes to|first of/.test(l)) assert.doesNotMatch(l.replace(/never lothlaptop \([^)]*\)+/g, ''), /\blothlaptop\b(?! \(it takes no)/, l);
  }
});

test('w8420: unfitWhy keeps build, test, timed, player, Live view and window work off LothLaptop; read-only agent work fits', () => {
  const fit = { lothlaptop: fitOf(laptop()), beast: fitOf(box('beast', 6, 'win32')) };
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ needs: 'game' }, /game-repo work/],
    [{ repo: 'Final-Factory/ffu' }, /FFU work/],
    [{ timedLeg: true }, /timed work/],
    [{ needs: 'game', brief: 'run a perf A/B benchmark of the two branches' }, /game-repo work/],
    [{ windowMark: { window: true, at: '2026-12-05T10:00:00Z', by: 'lothsahn', note: 'takes a still' } }, /window/],
  ];
  for (const [o, re] of cases) {
    const why = unfitWhy(work(o) as Parameters<typeof unfitWhy>[0], 'lothlaptop', fit);
    assert.match(why ?? '', /^lothlaptop takes no build or test work \(lothsahn.*w8420\)+, and this is .*: only read-only agent work goes there$/, JSON.stringify(o));
    assert.match(why ?? '', re, JSON.stringify(o));
    assert.equal(unfitWhy(work(o) as Parameters<typeof unfitWhy>[0], 'beast', fit) === why, false);
  }
  assert.equal(unfitWhy(work({}) as Parameters<typeof unfitWhy>[0], 'lothlaptop', fit), undefined, 'reading, no build, no test, no timing fits');
  assert.equal(buildWorkOf(work({}) as Parameters<typeof buildWorkOf>[0]), undefined);
  assert.match(buildWorkOf(undefined) ?? '', /game-repo work/);
});

test('w8420: the ffu move pass never offers LothLaptop as a place to move to', () => {
  const report = (free: number): FfuSlotsReport => ({ at: new Date(NOW - 60_000).toISOString(), max: 4, slots: [0, 1, 2, 3].map((i) => (i < free ? { id: `slot${i + 1}`, free: true, stale: false } : { id: `slot${i + 1}`, free: false, stale: false, holder: `h${i}` })) });
  const waiters = [{ session: 'good', since: new Date(NOW - 40 * 60_000).toISOString(), seen: new Date(NOW - 30_000).toISOString() }];
  const said: string[] = [];
  const pass = (places: Computer[]) =>
    ffuMovePass(
      {
        places,
        statsOf: (id) => ({ ffuSlots: id === 'lothdesktop' ? { ...report(0), waiters } : report(4) }),
        session: (id) => ({ id, kind: 'worker', status: 'idle', machineId: 'lothdesktop', machineSandbox: 'slot5', pendingPermissions: [] }) as unknown as SessionInfo,
        openWork: () => [{ id: 'w9001', title: 'ffu work' }],
        told: new Map(),
        report: (t) => said.push(t),
      },
      NOW,
    );
  const desk = box('lothdesktop', 10, 'win32', { ffuSlotsFull: 'all 4 held' });
  assert.deepEqual(pass([desk, laptop()]), [], 'lothlaptop has 4 free slots and room, and is never offered');
  assert.equal(said.length, 0);
  assert.deepEqual(pass([desk, laptop(), box('m5', 4, 'darwin', { ffuSlotFree: true, agentSeats: 2 })]), ['good']);
  assert.match(said[0] ?? '', /move_to "m5"/);
  assert.doesNotMatch(said[0] ?? '', /lothlaptop"/);
});

test('w8420: agent work goes to LothLaptop only when no other computer has room, and the line says read-only work only there', () => {
  const open = [box('beast', 6, 'win32', { agentSeats: 2 }), laptop()];
  const p = pickComputer(open, 'lothlaptop', { prefer: ['lothlaptop'] }, 'agent')!;
  assert.equal(p.pick.id, 'beast', 'another computer with room comes first, even preferred or last used');
  const q = pickComputer(fleet(), undefined, {}, 'agent')!;
  assert.equal(q.pick.id, 'lothlaptop');
  assert.match(q.why, /read-only work only there: it takes no build or test work \(lothsahn/);
});
