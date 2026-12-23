import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_UP_CARD_MS, workLive, workLiveAll, type WorkLiveFacts } from '../shared/workState.ts';
import type { QueueWait } from '../shared/queueWaits.ts';
import type { Requester, SessionInfo, WorkItem } from '../shared/types.ts';

/**
 * w7751 (lothsahn, 2026-12-02: "Why do a bunch of blocked tasks show under the working category in FF portal?" "7591 is one
 * example"): the Working chip of the request list (DispatcherPanel, by useWorkLive) and list_work's live state both come
 * from workLiveAll. These pin the cases read off the ledger at 16:51Z: a request blocked on a gate with its worker stopped
 * and a resume held (w7591) is Blocked, even while a follow-up of it works; follow-ups still to be filed no longer turn a
 * gate-blocked request Working (w7744); a worker between turns whose bench ticket waits in the queue is Blocked on it (w1949,
 * w7734).
 */

const NOW = Date.parse('2026-12-02T16:51:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };

const item = (id: string, o: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: `Request ${id}`,
  brief: 'Do it.',
  priority: 'high',
  keys: [],
  requestedBy: LOTH,
  requesters: [LOTH],
  humanAsked: true,
  status: 'active',
  createdAt: ago(600),
  updatedAt: ago(8),
  sessionIds: [],
  overlaps: [],
  asks: 0,
  log: [],
  ...o,
});
const session = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  kind: 'worker',
  title: `worker ${id}`,
  status: 'stopped',
  permissionMode: 'default',
  createdAt: ago(700),
  lastActivityAt: ago(220),
  turns: 4,
  costUsd: 1,
  pendingPermissions: [],
  machineId: 'lothdesktop',
  ...o,
});
/** As the page builds them (useWorkLive: no send queue, the session's own queuedSend) and as list_work does. */
const both = (items: WorkItem[], sessions: SessionInfo[], extra: Partial<WorkLiveFacts> = {}) => {
  const page: Omit<WorkLiveFacts, 'items'> = { session: (id) => sessions.find((s) => s.id === id), now: NOW, ...extra };
  const server: Omit<WorkLiveFacts, 'items'> = { ...page, queuedSend: () => undefined };
  return [workLiveAll(items, page), workLiveAll(items, server)];
};
const gate: WorkItem['blocked'] = { kind: 'request', ref: 'w7742', what: 'lothsahn lifting the FFU CI pause (w7742)', at: ago(15), by: 'dispatcher' };

test('w7751: w7591 (stopped worker, a resume held for its gate, a filed follow-up mid-turn) is Blocked on its gate, on the page and in list_work', () => {
  const w7591 = item('w7591', {
    status: 'blocked',
    blocked: gate,
    sessionIds: ['25cf654e'],
    heldCheckIns: [{ session: '25cf654e', at: ago(8), note: 'CI cleared', resume: true }] as unknown as WorkItem['heldCheckIns'],
    handedUp: { worker: '25cf654e', at: ago(220), count: 1, items: [], to: ['lothsahn'], filed: ['w7696'] } as unknown as WorkItem['handedUp'],
  });
  // Its follow-up, whose title starts "w7591 follow-up", works mid-turn under its own worker: Working, and it is w7696's row.
  const w7696 = item('w7696', { title: 'w7591 follow-up: white-hole timing', sessionIds: ['74c3243b'], relatedIds: ['w7591'] } as Partial<WorkItem>);
  const sessions = [session('25cf654e', { lastResult: 'w7591: still open: blocked on CI on Final-Factory/ffu#1465' }), session('74c3243b', { status: 'running' })];
  for (const m of both([w7591, w7696], sessions)) {
    assert.equal(m.get('w7591')?.state, 'blocked');
    assert.deepEqual(m.get('w7591')?.waitsOn, ['w7742 finishing']);
    assert.equal(m.get('w7696')?.state, 'working', 'the follow-up is what was mid-turn');
  }
  // An idle worker (no job, no check-in) and a stopped one with a queued message read the same.
  for (const s of [session('25cf654e', { status: 'idle' }), session('25cf654e', { queuedSend: 'a resume' })]) {
    for (const m of both([w7591, w7696], [s, sessions[1]])) assert.equal(m.get('w7591')?.state, 'blocked', s.status);
  }
});

test('w7751: follow-ups still to be filed leave a gate-blocked request Blocked on its gate, and name themselves', () => {
  const handedUp = { worker: '4b0fb564', at: ago(30), count: 1, items: [{ title: 'Fix it', brief: 'b' }], to: ['lothsahn'], filed: [] } as unknown as WorkItem['handedUp'];
  const ci: WorkItem['blocked'] = { kind: 'ci', ref: 'Final-Factory/ff-factory#1861', what: 'CI on Final-Factory/ff-factory#1861', at: ago(20), by: '4b0fb564' } as WorkItem['blocked'];
  const w7744 = item('w7744', { status: 'blocked', blocked: ci, sessionIds: ['4b0fb564'], handedUp });
  for (const m of both([w7744], [session('4b0fb564')])) {
    const l = m.get('w7744')!;
    assert.equal(l.state, 'blocked', 'was "Working on lothsahn\'s orchestrator"');
    assert.match(l.why, /^CI on Final-Factory\/ff-factory#1861/);
    assert.match(l.why, /meanwhile 1 follow-up request its worker 4b0fb564 handed up .*lothsahn's orchestrator has it to file or drop/);
    assert.ok(!l.orchestrator, 'not counted in the orchestrator backlog as Working');
  }
  // Not blocked: Working on the orchestrator, as before (w6581).
  const open = item('w7744', { sessionIds: ['4b0fb564'], handedUp });
  const l = workLive(open, { items: [open], session: () => session('4b0fb564'), now: NOW })!;
  assert.equal(l.state, 'working');
  assert.deepEqual(l.waitsOn, ["lothsahn's orchestrator"]);
  // From 12 h on it is lothsahn's card: Waiting on input on them, gate or not (w5577).
  const carded = { ...handedUp!, at: new Date(NOW - HAND_UP_CARD_MS - 60_000).toISOString(), card: { at: ago(1) } } as unknown as WorkItem['handedUp'];
  const card = item('w7744', { status: 'blocked', blocked: ci, sessionIds: ['4b0fb564'], handedUp: carded });
  const c = workLive(card, { items: [card], session: () => session('4b0fb564'), now: NOW })!;
  assert.equal(c.state, 'waiting');
  assert.deepEqual(c.waitsOn, ['Lothsahn'], 'w9032: by the name the counts and filters use, not the hand-up\'s user id');
});

test('w7751: a worker between turns whose bench ticket waits in the queue is Blocked on the bench lock, gate or not', () => {
  const wait: QueueWait = { kind: 'bench', machine: 'lothdesktop', session: '6bcdd063', on: 'the exclusive bench lock on lothdesktop (held by w7700 / t00001300, next in queue)', what: 'an exclusive ticket t00001310 (timed: fps)' };
  const idle = session('6bcdd063', { status: 'idle', backgroundJobs: [{ type: 'bash', description: 'Join bench queue via daemon for exclusive ticket' }] });
  for (const w of [item('w7734', { sessionIds: ['6bcdd063'] }), item('w7734', { status: 'blocked', blocked: gate, sessionIds: ['6bcdd063'] })]) {
    for (const m of both([w], [idle], { queueWaits: [wait] })) {
      const l = m.get('w7734')!;
      assert.equal(l.state, 'blocked', w.status);
      assert.match(l.why + (l.waitsOn ?? []).join(' '), /exclusive bench lock on lothdesktop/);
    }
  }
  // With no waiter reported for it (granted, or the daemon's state not in), its job is work (w754).
  const free = item('w7734', { sessionIds: ['6bcdd063'] });
  const fl = workLive(free, { items: [free], session: () => idle, now: NOW });
  assert.equal(fl?.state, 'working', fl?.why ?? 'no live state');
});
