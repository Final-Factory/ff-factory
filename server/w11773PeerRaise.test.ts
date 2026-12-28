// w11773: a wait on a request in the other portal's ledger raises it there, and drops back when the reason goes.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkBlocker, WorkItem } from '../shared/types.ts';
import { effectivePriority, priorityText } from '../shared/effectivePriority.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { FRESH_MS, PeerLedger, type LedgerMessage } from './peerLedger.ts';
import { putRequests, setup } from './orchestratorsTestKit.ts';

const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const gate = (ref: string): WorkBlocker => ({ kind: 'request', ref, what: `${ref} finishing`, at: '2026-12-27T12:00:00.000Z', by: 'w' });
const on = (ref: string) => ({ status: 'blocked' as const, blocked: gate(ref) });

/** Two real ledgers joined by the messages the hub's call carries. `old`: that side's release sends and reads no waiter. */
function halves(t: TestContext) {
  const clock = { now: Date.parse('2026-12-27T12:00:00.000Z') };
  const half = (name: string) => {
    const e = setup(t);
    const peer = (e.store.peer = new PeerLedger(name, () => clock.now));
    const watch = new BlockerWatch({ store: e.store, orchestrators: e.o, now: () => clock.now });
    return {
      e, peer,
      message: () => wire(peer.message(watch.ownLedger())),
      put: (...ws: Parameters<typeof putRequests>[1]) => putRequests(e.store, ws),
      set: (id: string, over: Partial<WorkItem>) => e.store.putWork({ ...e.store.work.get(id)!, ...over }),
      look: () => e.o.raiseBlockers(),
      goes: (id: string) => effectivePriority(e.store.work.get(id)!),
      get: (id: string) => e.store.work.get(id)!,
    };
  };
  const hub = half('the Final Factory ledger');
  const cell = half("the portal's ledger");
  const strip = (m: LedgerMessage): LedgerMessage => ({ ...m, want: m.want.map(({ waiter: _, ...w }) => w) });
  /** Two calls, then both look: the cell has its answers a call later than the hub, so it asks each id every second one. */
  const exchange = (o: { oldHub?: boolean } = {}) => {
    for (let i = 0; i < 2; i++) {
      clock.now += 11_000;
      const m = hub.message();
      assert.equal(cell.peer.take(o.oldHub ? strip(m) : m), undefined);
      assert.equal(hub.peer.take(cell.message()), undefined);
    }
    hub.look();
    cell.look();
  };
  return { clock, hub, cell, exchange };
}

test('w11773: a wait each way raises the request in the other ledger, names the waiter and its ledger, and drops back', async (t) => {
  const { hub, cell, exchange } = halves(t);
  hub.put({ id: 'w1', priority: 'urgent', ...on('w100001') }, { id: 'w2', priority: 'low', status: 'queued' });
  cell.put({ id: 'w100001', priority: 'normal', status: 'queued' }, { id: 'w100002', priority: 'high', ...on('w2') });
  exchange();
  assert.deepEqual(cell.get('w100001').raised, { to: 'urgent', by: 'w1', ledger: "the portal's ledger" });
  assert.deepEqual(hub.get('w2').raised, { to: 'high', by: 'w100002', ledger: 'the Final Factory ledger' });
  assert.equal(cell.get('w100001').priority, 'normal');
  assert.equal(priorityText(cell.get('w100001')), "urgent, raised from normal: w1 (urgent, in the portal's ledger) waits on it");
  assert.match((await cell.e.call(cell.e.dispatcher().info, 'list_work', { id: 'w100001' })).text, /w1 \(urgent, in the portal's ledger\) waits on it/);

  hub.set('w1', { priority: 'high' });
  exchange();
  assert.equal(cell.goes('w100001'), 'high', 'it follows the waiter down');
  hub.set('w1', { status: 'active', blocked: undefined });
  cell.set('w100002', { status: 'done' });
  exchange();
  assert.equal(cell.get('w100001').raised, undefined);
  assert.equal(hub.get('w2').raised, undefined);
});

test('w11773: chains on both sides of the crossing count, and the highest waiter of either ledger wins', (t) => {
  const { hub, cell, exchange } = halves(t);
  hub.put({ id: 'w1', priority: 'urgent', ...on('w2') }, { id: 'w2', priority: 'low', ...on('w100001') });
  cell.put(
    { id: 'w100001', priority: 'normal', ...on('w100002') }, { id: 'w100002', priority: 'low', status: 'queued' },
    { id: 'w100003', priority: 'high', ...on('w100001') },
  );
  exchange();
  assert.deepEqual(cell.get('w100001').raised, { to: 'urgent', by: 'w1', through: 'w2', ledger: "the portal's ledger" });
  assert.deepEqual(cell.get('w100002').raised, { to: 'urgent', by: 'w1', through: 'w100001', ledger: "the portal's ledger" });
  cell.set('w100003', { priority: 'frantic' });
  cell.look();
  assert.deepEqual(cell.get('w100001').raised, { to: 'frantic', by: 'w100003' });
});

test('w11773: a loop across both ledgers drops back when the reason goes', (t) => {
  const { hub, cell, exchange } = halves(t);
  hub.put({ id: 'w1', priority: 'normal', ...on('w100001') }, { id: 'w9', priority: 'urgent', ...on('w1') });
  cell.put({ id: 'w100001', priority: 'low', ...on('w1') });
  exchange();
  exchange();
  assert.equal(hub.goes('w1'), 'urgent');
  assert.equal(cell.goes('w100001'), 'urgent');
  assert.deepEqual(hub.peer.waiters().map((w) => [w.id, w.by, w.priority]), [['w1', 'w100001', 'low']], 'its own priority is sent, not the raise');
  hub.set('w9', { status: 'done' });
  exchange();
  exchange();
  assert.equal(hub.get('w1').raised, undefined);
  assert.equal(cell.goes('w100001'), 'normal', 'w1 itself still waits on it');
});

test('w11773: an older release on the other side is no waiter, and one that goes back to it ends the raise', (t) => {
  const { hub, cell, exchange } = halves(t);
  hub.put({ id: 'w1', priority: 'urgent', ...on('w100001') });
  cell.put({ id: 'w100001', priority: 'normal', status: 'queued' });
  exchange({ oldHub: true });
  assert.equal(cell.get('w100001').raised, undefined);
  exchange();
  assert.equal(cell.goes('w100001'), 'urgent');
  exchange({ oldHub: true });
  assert.equal(cell.get('w100001').raised, undefined);
  // What cannot be read is no waiter either.
  for (const waiter of [null, 'w1', { by: 'w1' }, { priority: 'top', by: 'w1' }, { priority: 'urgent', by: '<b>' }]) {
    assert.equal(cell.peer.take({ want: [{ id: 'w100001', waiter }], answers: [] }), undefined);
    assert.deepEqual(cell.peer.waiters(), []);
  }
});

test('w11773: word over FRESH_MS old raises nothing, and an id left out of one message keeps its raise', (t) => {
  const { clock, hub, cell, exchange } = halves(t);
  hub.put({ id: 'w1', priority: 'urgent', ...on('w100001') });
  cell.put({ id: 'w100001', priority: 'normal', status: 'queued' });
  exchange();
  clock.now += 5_000;
  const m = hub.message();
  assert.deepEqual(m.want, [], 'answered under 10 s ago: not due');
  cell.peer.take(m);
  cell.look();
  assert.equal(cell.goes('w100001'), 'urgent');
  clock.now += FRESH_MS - 5_000;
  cell.look();
  assert.equal(cell.goes('w100001'), 'urgent');
  clock.now += 1;
  cell.look();
  assert.equal(cell.get('w100001').raised, undefined);
});

test('w11773: placement.raiseBlockers off neither raises here nor tells the other side', (t) => {
  const { hub, cell, exchange } = halves(t);
  hub.put({ id: 'w1', priority: 'urgent', ...on('w100001') }, { id: 'w2', priority: 'low', status: 'queued' });
  cell.put({ id: 'w100001', priority: 'normal', status: 'queued' }, { id: 'w100002', priority: 'high', ...on('w2') });
  exchange();
  cell.e.cfg.placement = { raiseBlockers: 'off' };
  exchange();
  assert.equal(cell.get('w100001').raised, undefined);
  assert.equal(hub.get('w2').raised, undefined);
  cell.e.cfg.placement = {};
  exchange();
  assert.equal(cell.goes('w100001'), 'urgent');
  assert.equal(hub.goes('w2'), 'high');
});

test("w11773: a number both ledgers used is each side's own request, as what is waited on and as what waits", (t) => {
  const { hub, cell, exchange } = halves(t);
  // w5 is in both: the hub's w1 waits on the hub's. w7 is in both: the hub's w7 waits on the cell's w100001.
  hub.put({ id: 'w1', priority: 'urgent', ...on('w5') }, { id: 'w5', priority: 'low', status: 'queued' }, { id: 'w7', priority: 'high', ...on('w100001') });
  cell.put({ id: 'w5', priority: 'low', status: 'queued' }, { id: 'w7', priority: 'low', status: 'queued' }, { id: 'w100001', priority: 'normal', status: 'queued' });
  hub.peer.get('w5'); // asked all the same: it carries no waiter
  exchange();
  assert.equal(hub.goes('w5'), 'urgent');
  assert.equal(cell.get('w5').raised, undefined);
  assert.deepEqual(cell.get('w100001').raised, { to: 'high', by: 'w7', ledger: "the portal's ledger" });
  assert.equal(cell.get('w7').raised, undefined);
});

test('w11773: a stalled request passes on what waits on it across the ledgers, though nothing looks its gate up', (t) => {
  const { hub, cell, exchange } = halves(t);
  hub.put({ id: 'w1', priority: 'urgent', ...on('w2') }, { id: 'w2', priority: 'normal', status: 'stalled', stalled: { at: '', kind: 'blocked', reason: 'x', gates: [gate('w100001')] } });
  cell.put({ id: 'w100001', priority: 'normal', status: 'queued' });
  exchange();
  assert.deepEqual(cell.get('w100001').raised, { to: 'urgent', by: 'w1', through: 'w2', ledger: "the portal's ledger" });
});
