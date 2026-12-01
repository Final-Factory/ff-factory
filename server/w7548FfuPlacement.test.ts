// w7548 (lothsahn, 2026-12-01): about 9 FFU workers on lothdesktop waited 30 to 60 minutes each on its 4 held ffu build
// slots while m5 had slot3 free. Placement read the sandbox room, the load and placement.prefer, never the ffu slots. Now FFU
// work passes over a computer whose slots are all held while a computer it may use has room and a slot to take; with none,
// it is placed as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ffuSlotFreeOf, ffuSlotsFullOf, ffuSlotsPass } from '../shared/capacity.ts';
import { roomShares, workLiveAll, type WorkLiveFacts } from '../shared/workState.ts';
import type { FfuSlotsReport, FfuSlotView, Requester, WorkItem } from '../shared/types.ts';
import { capacityLines, fitOf, forFfu, pickComputer, placementHint, roomForWork, roomNow, type Computer, type PlacementPrefs } from './placement.ts';
import { moveDecision, type MoveFacts } from './resumeMove.ts';

const FFU = 'Final-Factory/ffu';
const slot = (id: string, held: boolean, stale = false): FfuSlotView => ({ id, ...(held ? { holder: `s-${id}` } : {}), free: !held || stale, stale: held && stale });
const report = (slots: FfuSlotView[], max = 4): FfuSlotsReport => ({ at: '2026-12-01T23:00:00.000Z', max, slots });
const ALL_HELD = report([slot('slot1', true), slot('slot2', true), slot('slot3', true), slot('slot4', true)]);
const ONE_FREE = report([slot('slot1', true), slot('slot2', true), slot('slot3', false)]);

const pc = (id: string, r: FfuSlotsReport | undefined, extra: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 1,
  midTurn: 1,
  maxAgents: 10,
  sandboxes: 6,
  maxSandboxes: 8,
  freeSandboxes: 2,
  agentSeats: 6,
  platform: 'win32',
  ...(ffuSlotsFullOf(r) ? { ffuSlotsFull: ffuSlotsFullOf(r) } : {}),
  ...(ffuSlotFreeOf(r) ? { ffuSlotFree: true } : {}),
  ...extra,
});
// The evening of 2026-12-01: lothdesktop first in placement.prefer, every slot held; m5 with slot3 free.
const LOTH = pc('lothdesktop', ALL_HELD);
const M5 = pc('m5', ONE_FREE, { platform: 'darwin', maxAgents: 4 });
const PREFS: PlacementPrefs = { prefer: ['lothdesktop', 'm5'] };

test('w7548: a report is full only when no slot is free and no more may be made; unknown is neither full nor free', () => {
  assert.match(ffuSlotsFullOf(ALL_HELD)!, /all 4 of its ffu build slots are held \(up to 4\)/);
  assert.equal(ffuSlotFreeOf(ALL_HELD), false);
  assert.equal(ffuSlotsFullOf(ONE_FREE), undefined);
  assert.equal(ffuSlotFreeOf(ONE_FREE), true);
  const fewer = report([slot('slot1', true), slot('slot2', true)]);
  assert.equal(ffuSlotsFullOf(fewer), undefined, 'two held of up to 4: it makes a third');
  assert.equal(ffuSlotFreeOf(fewer), true);
  const stale = report([slot('slot1', true), slot('slot2', true), slot('slot3', true), slot('slot4', true, true)]);
  assert.equal(ffuSlotsFullOf(stale), undefined, 'a stale hold is one the next take frees');
  assert.equal(ffuSlotFreeOf(stale), true);
  assert.equal(ffuSlotsFullOf(undefined), undefined);
  assert.equal(ffuSlotFreeOf(undefined), false);
  assert.deepEqual(fitOf(LOTH).ffuSlotsFull, LOTH.ffuSlotsFull, 'fitOf carries it, as it does cargoShort');
  assert.equal(fitOf(M5).ffuSlotFree, true);
});

test('w7548: FFU work passes over lothdesktop, first in placement.prefer with every slot held, for m5 with a free slot', () => {
  for (const kind of ['agent', 'game'] as const) {
    const p = pickComputer([LOTH, M5], undefined, forFfu(PREFS, true), kind)!;
    assert.equal(p.pick.id, 'm5', kind);
    assert.match(p.why, /^FFU work, and lothdesktop: all 4 of its ffu build slots are held.*passed over for a computer with an ffu slot to take; /);
  }
  assert.equal(pickComputer([LOTH, M5], undefined, PREFS, 'agent')!.pick.id, 'lothdesktop', 'other work: placement.prefer as before');
  assert.equal(pickComputer([LOTH, M5], undefined, forFfu(PREFS, false), 'agent')!.pick.id, 'lothdesktop');
});

test('w7548: soft: with no usable computer that has a slot to take, or nothing reported, FFU work is placed as before', () => {
  const m5Full = pc('m5', ALL_HELD, { platform: 'darwin', maxAgents: 4 });
  assert.equal(pickComputer([LOTH, m5Full], undefined, forFfu(PREFS, true), 'agent')!.pick.id, 'lothdesktop', 'both full');
  const m5Unknown = pc('m5', undefined, { platform: 'darwin', maxAgents: 4 });
  assert.equal(pickComputer([LOTH, m5Unknown], undefined, forFfu(PREFS, true), 'agent')!.pick.id, 'lothdesktop', 'm5 reports no slots: not known to have one');
  const m5Busy = { ...M5, midTurn: 4, live: 4, agentSeats: 0 };
  assert.equal(pickComputer([LOTH, m5Busy], undefined, forFfu(PREFS, true), 'agent')!.pick.id, 'lothdesktop', 'm5 has no room');
  assert.equal(pickComputer([LOTH, M5], undefined, forFfu({ ...PREFS, hold: { m5: 'Ben testing' } }, true), 'agent')!.pick.id, 'lothdesktop', 'm5 is held');
  assert.equal(pickComputer([LOTH, M5], undefined, forFfu({ ...PREFS, avoid: { m5: 'flaky' } }, true), 'agent')!.pick.id, 'lothdesktop', 'm5 is avoided');
  // A computer whose slots are unknown is not passed over: only one known full is.
  const loth = pc('lothdesktop', undefined);
  assert.equal(pickComputer([loth, M5], undefined, forFfu(PREFS, true), 'agent')!.pick.id, 'lothdesktop');
  // Held computers stay held: a full lothdesktop held, m5 with a slot: m5 either way, and never a held one.
  assert.equal(pickComputer([LOTH, m5Full], undefined, forFfu({ ...PREFS, hold: { lothdesktop: 'lothsahn playing' } }, true), 'agent')!.pick.id, 'm5');
});

test('w7548: the start note and the Capacity block say where FFU work goes and why', () => {
  const note = placementHint('lothdesktop', [LOTH, M5], undefined, forFfu(PREFS, true), undefined, 'agent')!;
  assert.match(note, /the next new non-game work goes to m5 \(FFU work, and lothdesktop: all 4 of its ffu build slots are held/);
  assert.equal(placementHint('lothdesktop', [LOTH, M5], undefined, PREFS, undefined, 'agent'), undefined, 'other work: lothdesktop is the next');
  const lines = capacityLines([LOTH, M5], undefined, PREFS);
  const ffu = lines.find((l) => l.startsWith('Next FFU work (w7548): '));
  assert.ok(ffu, lines.join('\n'));
  assert.match(ffu!, /^Next FFU work \(w7548\): m5 \(/);
  assert.equal(capacityLines([pc('lothdesktop', ONE_FREE), M5], undefined, PREFS).find((l) => l.startsWith('Next FFU work')), undefined, 'no line while no computer is full');
});

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const item = (id: string, createdAt: string, extra: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: `${id}: an ffu change`,
  brief: 'Do it.',
  priority: 'normal',
  needs: 'agent',
  repo: FFU,
  keys: [],
  requestedBy: BEN,
  requesters: [BEN],
  humanAsked: true,
  status: 'queued',
  queuedFor: { at: createdAt },
  createdAt,
  updatedAt: createdAt,
  sessionIds: [],
  overlaps: [],
  asks: 0,
  log: [],
  ...extra,
});

test('w7548: a Queued FFU request has room only on m5 while lothdesktop is full, and says why; other work fits both', () => {
  const r = roomNow([LOTH, M5]);
  const w = item('w7540', '2026-12-01T22:00:00.000Z');
  const f = roomForWork(r, w);
  assert.deepEqual(f.ids, ['m5']);
  assert.match(f.unfit.find((u) => u.id === 'lothdesktop')!.why, /^lothdesktop: all 4 of its ffu build slots are held .*; m5 has room and an ffu slot to take$/);
  assert.deepEqual(roomForWork(r, { ...w, repo: 'Final-Factory/FinalFactory' }).ids.sort(), ['lothdesktop', 'm5']);
  assert.deepEqual(roomForWork(roomNow([LOTH, pc('m5', ALL_HELD)]), w).ids.sort(), ['lothdesktop', 'm5'], 'both full: as before');
  assert.deepEqual(ffuSlotsPass({ repo: FFU }, ['lothdesktop', 'm3', 'm5'], { lothdesktop: fitOf(LOTH), m5: fitOf(M5) }).ids, ['m3', 'm5'], 'm3 reports nothing: kept');
});

test('w7548: room shares give FFU work the room on m5 first, and lothdesktop only once m5 has none left', () => {
  const r = roomNow([LOTH, M5]);
  const f = { room: r.game, agentRoom: r.agent, roomFit: r.fit, roomSlots: { 'agent:lothdesktop': 5, 'agent:m5': 1 } };
  const a = item('w7541', '2026-12-01T22:00:00.000Z');
  const b = item('w7542', '2026-12-01T22:01:00.000Z');
  const shares = roomShares([a, b], f)!;
  assert.deepEqual(shares.get('w7541'), { gets: 'm5', ahead: [] }, 'not lothdesktop, though it has more room left');
  assert.deepEqual(shares.get('w7542'), { gets: 'lothdesktop', ahead: [] }, "m5's one place taken: lothdesktop, as before");
  // The Queued line (without counts): only m5's room makes it WRONG to wait; lothdesktop's is said as no room for it.
  const live = workLiveAll([a], { session: () => undefined, room: r.game, agentRoom: r.agent, roomFit: r.fit, now: Date.parse('2026-12-01T23:00:00.000Z') } as Omit<WorkLiveFacts, 'items'>).get('w7541')!;
  assert.deepEqual(live.roomOn, ['m5'], JSON.stringify(live));
});

const moveFacts = (over: Partial<MoveFacts> = {}): MoveFacts => ({
  machine: 'beast',
  released: true,
  branch: 'w7543-ffu',
  canSave: true,
  requests: [{ id: 'w7543', priority: 'normal', kind: 'agent', ffu: true }],
  places: [pc('beast', ONE_FREE, { midTurn: 10, live: 10, agentSeats: 0 }), LOTH, M5],
  prefs: PREFS,
  ...over,
});

test('w7548: a resume of FFU work that moves for room goes to the computer with an ffu slot to take', () => {
  const d = moveDecision(moveFacts());
  assert.ok('move' in d, JSON.stringify(d));
  assert.equal(d.move.to, 'm5');
  const other = moveDecision(moveFacts({ requests: [{ id: 'w7543', priority: 'normal', kind: 'agent' }] }));
  assert.ok('move' in other && other.move.to === 'lothdesktop', JSON.stringify(other));
});
