// w7548 (lothsahn, 2026-12-01): about 9 FFU workers on lothdesktop waited 30 to 60 minutes each on its 4 held ffu build
// slots while m5 had slot3 free. Placement read the sandbox room, the load and placement.prefer, never the ffu slots. Now FFU
// work passes over a computer whose slots are all held while a computer it may use has room and a slot to take; with none,
// it is placed as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FFU_REPORT_KEEP_MS, keptFfuReport, ffuPlacedSince, ffuSlotFreeOf, ffuSlotsFullOf, ffuSlotsPass, ffuSlotsToTake } from '../shared/capacity.ts';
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

test('w7548/w10073: with no usable computer that has a slot to take, FFU work queues instead of starting on a full box; unknown stays eligible', () => {
  const m5Full = pc('m5', ALL_HELD, { platform: 'darwin', maxAgents: 4 });
  assert.equal(pickComputer([LOTH, m5Full], undefined, forFfu(PREFS, true), 'agent'), undefined, 'both full: queues (w10073)');
  const m5Unknown = pc('m5', undefined, { platform: 'darwin', maxAgents: 4 });
  assert.equal(pickComputer([LOTH, m5Unknown], undefined, forFfu(PREFS, true), 'agent')!.pick.id, 'm5', 'm5 reports no slots: unknown stays eligible while lothdesktop is full');
  const m5Busy = { ...M5, midTurn: 4, live: 4, agentSeats: 0 };
  assert.equal(pickComputer([LOTH, m5Busy], undefined, forFfu(PREFS, true), 'agent'), undefined, 'm5 has no room and lothdesktop is full: queues');
  assert.equal(pickComputer([LOTH, M5], undefined, forFfu({ ...PREFS, hold: { m5: 'Ben testing' } }, true), 'agent'), undefined, 'm5 is held and lothdesktop is full: queues');
  assert.equal(pickComputer([LOTH, M5], undefined, forFfu({ ...PREFS, avoid: { m5: 'flaky' } }, true), 'agent')!.pick.id, 'm5', 'm5 is avoided but has a free slot while lothdesktop is full');
  // A computer whose slots are unknown is not passed over: only one known full is.
  const loth = pc('lothdesktop', undefined);
  assert.equal(pickComputer([loth, M5], undefined, forFfu(PREFS, true), 'agent')!.pick.id, 'lothdesktop');
  // Held computers stay held: a full lothdesktop held, m5 full: queues, never picks a held or full box.
  assert.equal(pickComputer([LOTH, m5Full], undefined, forFfu({ ...PREFS, hold: { lothdesktop: 'lothsahn playing' } }, true), 'agent'), undefined);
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
  assert.deepEqual(roomForWork(roomNow([LOTH, pc('m5', ALL_HELD)]), w).ids, [], 'both full: queues (w10073)');
  assert.deepEqual(ffuSlotsPass({ repo: FFU }, ['lothdesktop', 'm3', 'm5'], { lothdesktop: fitOf(LOTH), m5: fitOf(M5) }).ids, ['m3', 'm5'], 'm3 reports nothing: kept');
});

test('w7548: room shares give FFU work the room on m5 first, and lothdesktop only once m5 has none left', () => {
  const r = roomNow([LOTH, M5]);
  const f = { room: r.game, agentRoom: r.agent, roomFit: r.fit, roomSlots: { 'agent:lothdesktop': 5, 'agent:m5': 1 } };
  const a = item('w7541', '2026-12-01T22:00:00.000Z');
  const b = item('w7542', '2026-12-01T22:01:00.000Z');
  const shares = roomShares([a, b], f)!;
  assert.deepEqual({ ...shares.get('w7541'), ffuPassed: undefined }, { gets: 'm5', ahead: [], ffuPassed: undefined }, 'not lothdesktop, though it has more room left');
  assert.deepEqual(shares.get('w7541')!.ffuPassed!.map((x) => x.id), ['lothdesktop']);
  assert.equal(shares.get('w7542')!.gets, undefined, "m5's one place taken and lothdesktop full: w7542 waits queued (w10073)");
  assert.deepEqual(shares.get('w7542')!.ahead, ['w7541']);
  assert.deepEqual(shares.get('w7542')!.ffuPassed!.map((x) => x.id), ['lothdesktop']);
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

// The review of PR #1832 (w7553), P2-1: with A and B both FFU work, A older, m5 one seat with a free slot and lothdesktop
// full, the shares gave A m5 and B lothdesktop, while B's Queued line said m5 had room ("the dispatcher should start it")
// and decide_work queue named m5. Now the line, the WRONG flag and the queue read the ffu pass B's share made.
test('w7548 P2-1: the second FFU request\'s Queued line names the computer its room share gives it, not the first one\'s m5', () => {
  const r = roomNow([LOTH, M5]);
  const a = item('w7541', '2026-12-01T22:00:00.000Z');
  const b = item('w7542', '2026-12-01T22:01:00.000Z');
  const f = { session: () => undefined, room: r.game, agentRoom: r.agent, roomFit: r.fit, roomSlots: { 'agent:lothdesktop': 5, 'agent:m5': 1 }, now: Date.parse('2026-12-01T23:00:00.000Z') } as Omit<WorkLiveFacts, 'items'>;
  const shares = roomShares([a, b], f)!;
  assert.equal(shares.get('w7541')!.gets, 'm5');
  assert.match(shares.get('w7541')!.ffuPassed![0]!.why, /^lothdesktop: all 4 of its ffu build slots are held/);
  assert.equal(shares.get('w7542')!.gets, undefined, 'm5 is taken and lothdesktop is full: B waits queued (w10073)');
  assert.deepEqual(shares.get('w7542')!.ffuPassed!.map((x) => x.id), ['lothdesktop']);
  const live = workLiveAll([a, b], f);
  assert.deepEqual(live.get('w7541')!.roomOn, ['m5']);
  const lb = live.get('w7542')!;
  assert.equal(lb.roomOn, undefined, JSON.stringify(lb));
  assert.deepEqual(roomForWork(r, b, undefined, shares.get('w7542')).ids, ['m5'], 'lothdesktop excluded by share ffuPassed; m5 still in static room');
  assert.deepEqual(roomForWork(r, a, undefined, shares.get('w7541')).ids, ['m5']);
  assert.deepEqual(roomForWork(r, b).ids, ['m5'], 'without a share (an older reader): the static pass, as before');
});

// P2-2: the slot report comes every 2 minutes, so a burst of FFU work all went to the one computer with a free slot. The FFU
// workers placed there since the report, holding none in it, now use up its slots to take.
test('w7548 P2-2: FFU workers placed since the last slot report use up its slots to take; then it counts as full', () => {
  assert.equal(ffuSlotsToTake(ONE_FREE), 2, 'slot3 free, and a fourth it may make');
  const after = (id: string, min: number) => ({ id, createdAt: `2026-12-01T23:${String(min).padStart(2, '0')}:00.000Z` });
  assert.equal(ffuPlacedSince(ONE_FREE, [after('s-new1', 1), after('s-old', 0), { id: 's-before', createdAt: '2026-12-01T22:29:00.000Z' }]), 2, 'after the report, or within the grace before it (w10397)');
  assert.equal(ffuPlacedSince(ONE_FREE, [after('s-slot1', 1)]), 0, 'one that already holds a slot in it is in the report');
  assert.equal(ffuPlacedSince(undefined, [after('s-new1', 1)]), 0);
  assert.equal(ffuSlotFreeOf(ONE_FREE, 1), true);
  assert.equal(ffuSlotsFullOf(ONE_FREE, 1), undefined);
  assert.equal(ffuSlotFreeOf(ONE_FREE, 2), false);
  assert.match(ffuSlotsFullOf(ONE_FREE, 2)!, /^its 2 ffu build slots to take go to the 2 FFU workers there that hold none yet \(slot report of 23:00 UTC\)/);
  // A burst: m5 takes FFU work while its slots to take last, then queues once both are full (w10073).
  const m5 = (placed: number) => pc('m5', undefined, { platform: 'darwin', maxAgents: 10, ...(ffuSlotsFullOf(ONE_FREE, placed) ? { ffuSlotsFull: ffuSlotsFullOf(ONE_FREE, placed) } : {}), ...(ffuSlotFreeOf(ONE_FREE, placed) ? { ffuSlotFree: true } : {}) });
  const picks = [0, 1, 2, 3].map((placed) => pickComputer([LOTH, m5(placed)], undefined, forFfu(PREFS, true), 'agent')?.pick.id);
  assert.deepEqual(picks, ['m5', 'm5', undefined, undefined]);
  // And in the Queued room: m5 full after two, lothdesktop full: neither fits, stays queued.
  assert.deepEqual(roomForWork(roomNow([LOTH, m5(2)]), item('w7544', '2026-12-01T23:00:00.000Z')).ids, []);
});

// w10397: 2026-12-23, 09:24 to 09:44Z: 17 FFU workers went to lothdesktop's 4 slots, each forgotten at the next 2-minute report.
test('w10397: a worker placed before the next slot report still counts until it holds a slot, and so does one in line', () => {
  const early = [{ id: 's-a', createdAt: '2026-12-01T22:58:00.000Z' }, { id: 's-b', createdAt: '2026-12-01T22:35:00.000Z' }];
  assert.equal(ffuPlacedSince(ONE_FREE, early), 2);
  assert.match(ffuSlotsFullOf(ONE_FREE, ffuPlacedSince(ONE_FREE, early))!, /go to the 2 FFU workers there that hold none yet/);
  const inLine = { ...ONE_FREE, waiters: [{ session: 's-w', since: '2026-12-01T21:00:00.000Z', seen: '2026-12-01T22:59:50.000Z' }, { session: 's-a', since: '2026-12-01T22:59:00.000Z', seen: '2026-12-01T22:59:50.000Z' }] };
  assert.equal(ffuPlacedSince(inLine, early), 3, 'the one in line for hours counts, and s-a once');
  assert.equal(ffuPlacedSince({ ...inLine, waiters: [{ ...inLine.waiters[0]!, session: 's-slot1' }] }, []), 0, 'a holder is not coming');
});

test('w10397: a failed slot listing keeps the last report for a while, then the slots are unknown', () => {
  const at = Date.parse(ALL_HELD.at);
  assert.equal(keptFfuReport(undefined, ALL_HELD, at + 5 * 60_000), ALL_HELD);
  assert.equal(keptFfuReport(ONE_FREE, ALL_HELD, at + 5 * 60_000), ONE_FREE, 'a new one always wins');
  assert.equal(keptFfuReport(undefined, ALL_HELD, at + FFU_REPORT_KEEP_MS), undefined);
  assert.equal(keptFfuReport(undefined, undefined, at), undefined);
});

// P3: pair runs were not left out everywhere: an FFU pair leg's resume or agent-cap move preferred a computer by its slots.
test('w7548 P3: a pair run\'s move is placed without the ffu slot preference', () => {
  const pairLeg = moveDecision(moveFacts({ requests: [{ id: 'w7545', priority: 'normal', kind: 'agent', ffu: true, pair: { leg: 1, others: ['beast'] } }] }));
  assert.ok('move' in pairLeg && pairLeg.move.to === 'lothdesktop', JSON.stringify(pairLeg));
  // A single FFU request moved with a pair leg in hand: the pair's legs decide, so no preference either.
  const mixed = moveDecision(moveFacts({ requests: [{ id: 'w7543', priority: 'normal', kind: 'agent', ffu: true }, { id: 'w7545', priority: 'normal', kind: 'agent', pair: { leg: 1, others: ['beast'] } }] }));
  assert.ok('move' in mixed && mixed.move.to === 'lothdesktop', JSON.stringify(mixed));
  // Room: an FFU pair run's room is never cut by the slots (roomForWork and the shares skip the pass).
  const r = roomNow([LOTH, M5]);
  const pair = item('w7546', '2026-12-01T22:00:00.000Z', { pair: { legs: 2 } });
  assert.deepEqual(roomForWork(r, pair).ids.sort(), ['lothdesktop', 'm5']);
});
