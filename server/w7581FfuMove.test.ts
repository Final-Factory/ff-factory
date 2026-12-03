// w7581: a worker waiting long in an ffu slot line is offered a computer with a free slot (shared/capacity.ts ffuMoveOffers).
import assert from 'node:assert/strict';
import test from 'node:test';
import { ffuMoveOffers } from '../shared/capacity.ts';
import { FFU_MOVE_AFTER_MS } from '../shared/ffuSlots.ts';
import type { FfuSlotsReport, SessionInfo } from '../shared/types.ts';
import { ffuMovePass } from './ffuMove.ts';
import type { Computer } from './placement.ts';

const NOW = Date.parse('2026-12-02T03:35:00Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const held = (id: string, holder: string) => ({ id, holder, free: false, stale: false });
const free = (id: string) => ({ id, free: true, stale: false });
const report = (slots: FfuSlotsReport['slots'], waiters: FfuSlotsReport['waiters'] = []): FfuSlotsReport => ({ at: iso(60_000), max: 4, slots, ...(waiters.length ? { waiters } : {}) });

// lothdesktop on 2026-12-02 ~03:35Z: 4 slots held, w7539's worker in line since 21:58, w7526's since ~02:00; m5's 4 free.
const loth = (waiters: FfuSlotsReport['waiters']) => ({ id: 'lothdesktop', online: true, room: true, report: report([held('slot1', 'df3983a3'), held('slot2', 'd93310d1'), held('slot3', '16445eae'), held('slot4', '2fe921ea')], waiters) });
const m5 = { id: 'm5', online: true, room: true, ffuSlotFree: true, report: report([free('slot1'), free('slot2'), free('slot3'), free('slot4')]) };

test('w7581: waiters in line 20 min or more on a full computer are offered the computer with a free slot', () => {
  const offers = ffuMoveOffers(
    [
      loth([
        { session: '02edd1c6', since: iso(5.6 * 3_600_000), seen: iso(30_000), branch: 'm7.40-production-stats' },
        { session: '586c4cef', since: iso(95 * 60_000), seen: iso(10 * 60_000) },
        { session: 'aaaa1111', since: iso(FFU_MOVE_AFTER_MS - 60_000), seen: iso(30_000) },
      ]),
      m5,
    ],
    NOW,
  );
  assert.deepEqual(
    offers.map((o) => [o.session, o.from, o.to.join(','), o.branch ?? '']),
    [
      ['02edd1c6', 'lothdesktop', 'm5', 'm7.40-production-stats'],
      ['586c4cef', 'lothdesktop', 'm5', ''],
    ],
    'the one in line 19 min is not offered yet',
  );
});

test('w7581: no offer when no other computer has a slot to take, room, or is online; nor to a slot holder or one that left the line', () => {
  const waiters = [
    { session: '02edd1c6', since: iso(60 * 60_000), seen: iso(30_000) },
    { session: 'gone0000', since: iso(90 * 60_000), seen: iso(31 * 60_000) },
    { session: 'd93310d1', since: iso(60 * 60_000), seen: iso(30_000) },
  ];
  assert.deepEqual(ffuMoveOffers([loth(waiters), { ...m5, ffuSlotFree: false }], NOW), [], 'm5 has no slot to take');
  assert.deepEqual(ffuMoveOffers([loth(waiters), { ...m5, room: false }], NOW), [], 'm5 has no room');
  assert.deepEqual(ffuMoveOffers([loth(waiters), { ...m5, online: false }], NOW), [], 'm5 is offline');
  const offers = ffuMoveOffers([loth(waiters), m5], NOW);
  assert.deepEqual(offers.map((o) => o.session), ['02edd1c6'], 'gone0000 last asked 31 min ago; d93310d1 holds slot2 (a waiter for a second slot)');
});

test('w7581: the computers offered go most slots to take first, never the waiter\'s own', () => {
  const beast = { id: 'beast', online: true, room: true, ffuSlotFree: true, report: report([held('slot1', 'x'), free('slot2')]) };
  const offers = ffuMoveOffers([loth([{ session: '02edd1c6', since: iso(30 * 60_000), seen: iso(30_000) }]), beast, m5, { ...m5, id: 'm3', report: undefined }], NOW);
  assert.deepEqual(offers[0]?.to, ['m5', 'beast'], 'm5 has 4 to take, beast 3 (2 it may still make); m3 reports none');
});

// ffuMovePass (server/ffuMove.ts), the pass AgentManager runs every 60 s, with fake computers, stats and sessions (review w7587).
type Pass = Parameters<typeof ffuMovePass>[0];
const pc = (id: string, over: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 6, maxSandboxes: 6, freeSandboxes: 3, platform: 'darwin', ...over });
const worker = (id: string, over: Partial<SessionInfo> = {}) => ({ id, kind: 'worker', status: 'idle', machineId: 'lothdesktop', machineSandbox: 'slot5', pendingPermissions: [], ...over }) as unknown as SessionInfo;
const waiting = (session: string, minutes: number) => ({ session, since: iso(minutes * 60_000), seen: iso(30_000) });
function world(o: { waiters: FfuSlotsReport['waiters']; m5Free?: number; m5?: Partial<Computer>; sessions: SessionInfo[]; work?: Record<string, string[]> }) {
  const m5Slots = [0, 1, 2, 3].map((i) => (i < (o.m5Free ?? 4) ? free(`slot${i + 1}`) : held(`slot${i + 1}`, `h${i}`)));
  const said: string[] = [];
  const d: Pass = {
    places: [pc('lothdesktop', { platform: 'win32', ffuSlotsFull: 'all 4 held' }), pc('m5', { ...((o.m5Free ?? 4) > 0 ? { ffuSlotFree: true } : {}), ...o.m5 })],
    statsOf: (id) => ({ ffuSlots: id === 'm5' ? report(m5Slots) : loth(o.waiters).report }),
    session: (id) => o.sessions.find((s) => s.id === id),
    openWork: (info) => (o.work?.[info.id] ?? ['w9001']).map((w) => ({ id: w, title: `work of ${info.id}` })),
    told: new Map(),
    report: (t) => said.push(t),
  };
  return { d, said };
}

test('w7581 ffuMovePass: skips a worker mid-turn, one with a pending permission, one with no open work, and one no longer on the computer it waits on', () => {
  const { d, said } = world({
    waiters: [waiting('busy', 40), waiting('perm', 40), waiting('idle', 40), waiting('gone', 40), waiting('good', 40)],
    sessions: [
      worker('busy', { status: 'running' } as Partial<SessionInfo>),
      worker('perm', { pendingPermissions: [{ id: 'p1' }] } as unknown as Partial<SessionInfo>),
      worker('idle'),
      worker('gone', { machineId: 'beast' } as Partial<SessionInfo>),
      worker('good'),
    ],
    work: { idle: [] },
  });
  assert.deepEqual(ffuMovePass(d, NOW), ['good']);
  assert.equal(said.length, 1);
  assert.match(said[0]!, /stop_agent good with move_to "m5"/);
  assert.match(said[0]!, /w9001/);
});

test('w7581 ffuMovePass: one offer per worker per 20 min, even when the target has no room for one tick', () => {
  const m5 = { midTurn: 0 };
  const { d, said } = world({ waiters: [waiting('good', 40)], sessions: [worker('good')] });
  const pass = (at: number) => {
    d.places = d.places.map((p) => (p.id === 'm5' ? { ...p, ...m5 } : p));
    return ffuMovePass(d, at);
  };
  assert.deepEqual(pass(NOW), ['good']);
  m5.midTurn = 6; // m5's agent slots full: no offer this tick
  assert.deepEqual(pass(NOW + 60_000), []);
  m5.midTurn = 0;
  for (let t = 2; t < 20; t++) assert.deepEqual(pass(NOW + t * 60_000), [], `minute ${t}`);
  assert.equal(said.length, 1, 'told once in 20 min');
  assert.deepEqual(pass(NOW + FFU_MOVE_AFTER_MS), ['good'], 'told again after 20 min while it still waits');
});

test('w7581 ffuMovePass: one free slot is offered to one waiter per pass', () => {
  const { d, said } = world({ waiters: [waiting('a', 60), waiting('b', 50)], m5Free: 1, sessions: [worker('a'), worker('b')] });
  assert.deepEqual(ffuMovePass(d, NOW), ['a']);
  assert.equal(said.length, 1);
  const two = world({ waiters: [waiting('a', 60), waiting('b', 50)], m5Free: 2, sessions: [worker('a'), worker('b')] });
  assert.deepEqual(ffuMovePass(two.d, NOW), ['a', 'b']);
});

test('w7622 ffuMovePass: FFU workers placed on the target since its slot report count against the slots offered', () => {
  // m5 reports 2 free slots, but 1 FFU worker was placed there since that report: only one waiter is offered this pass.
  const one = world({ waiters: [waiting('a', 60), waiting('b', 50)], m5Free: 2, m5: { ffuPlaced: 1 }, sessions: [worker('a'), worker('b')] });
  assert.deepEqual(ffuMovePass(one.d, NOW), ['a']);
  assert.match(one.said[0]!, /a new worker there can take a slot/);
  // 2 placed since a report of 2 free: none offered.
  const none = world({ waiters: [waiting('a', 60)], m5Free: 2, m5: { ffuPlaced: 2 }, sessions: [worker('a')] });
  assert.deepEqual(ffuMovePass(none.d, NOW), []);
  assert.equal(none.said.length, 0);
});
