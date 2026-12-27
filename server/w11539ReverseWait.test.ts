import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import { PeerLedger } from './peerLedger.ts';
import { agentsRoom, firstTurn, putRequests, setup, setupOnMachine } from './orchestratorsTestKit.ts';

/**
 * w11539: the reverse of w11534. Final Factory's w11178 and w11161 wait on the portal's w11194, and its ledger answers a
 * list_work of w11194 with "a request of the portal's ledger, not of this one". That refuses reading or changing it there,
 * never the wait. Both sides here are real ledgers with their own watch, joined by the message the hub's call carries.
 */

const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test('w11539: a Final Factory request waits on a portal request, by its worker or from before the split, and goes on when that closes', async (t) => {
  const hub = setup(t, { portalOnly: true });
  const cell = await setupOnMachine(t, { project: 'final-factory' });
  agentsRoom(hub.agents, []);
  agentsRoom(cell.agents, ['pc']);
  let now = Date.now();
  const clock = () => now;
  hub.store.peer = new PeerLedger('the Final Factory ledger', clock);
  cell.store.peer = new PeerLedger("the portal's ledger", clock);
  const hubWatch = new BlockerWatch({ store: hub.store, orchestrators: hub.o, now: clock });
  const watch = new BlockerWatch({ store: cell.store, orchestrators: cell.o, now: clock, checkInPending: (id) => cell.agents.waker.pending(id) !== undefined });
  const exchange = () => {
    now += 11_000;
    assert.equal(cell.store.peer!.take(wire(hub.store.peer!.message(hubWatch.ownLedger()))), undefined);
    assert.equal(hub.store.peer!.take(wire(cell.store.peer!.message(watch.ownLedger()))), undefined);
  };
  const status = (id: string) => cell.store.work.get(id)!.status;

  putRequests(hub.store, [{ id: 'w11194', status: 'active' }, { id: 'w11195', status: 'active' }]);
  const since = new Date(now - 3 * 86_400_000).toISOString();
  const old = (ref: string) => ({ status: 'blocked' as const, blocked: { kind: 'request' as const, ref, what: `${ref} finishing`, at: since, by: 'dispatcher' } });
  putRequests(cell.store, [{ id: 'w11178', ...old('w11194') }, { id: 'w11161', ...old('w11194') }, { id: 'w11162', ...old('w11195') }, { id: 'w100200' }]);

  const started = await cell.call(cell.dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Fix it', title: 'w100200: fix', work_id: 'w100200' });
  assert.equal(started.isError, false, started.text);
  const worker = /Started agent (\w+)/.exec(started.text)![1];
  await firstTurn(cell.store.sessions.get(worker)!);

  // The portal's ledger is read, and list_work on this side refuses w11194 in the words Final Factory's orchestrator saw.
  await watch.tick();
  exchange();
  exchange();
  await assert.rejects(
    async () => {
      throw new Error((await cell.call(cell.dispatcher().info, 'list_work', { id: 'w11194' })).text);
    },
    /w11194 is a request of the portal's ledger, not of this one \(active there\)/,
  );
  // The same id is taken as a wait.
  assert.match(cell.o.workerBlocked(worker, { requests: ['w11194'], what: 'w11194 finishing' }), /^Recorded: w100200 is Blocked on w11194/);
  assert.deepEqual([cell.store.work.get('w100200')!.blocked?.kind, cell.store.work.get('w100200')!.blocked?.ref], ['request', 'w11194']);
  Object.assign(cell.store.sessions.get(worker)!, { status: 'stopped' });

  exchange();
  await watch.tick();
  assert.deepEqual(['w11178', 'w11161', 'w11162', 'w100200'].map(status), ['blocked', 'blocked', 'blocked', 'blocked'], 'open there: they wait');

  Object.assign(hub.store.work.get('w11194')!, { status: 'done', outcome: 'Clean-up reaches every clone' });
  exchange();
  const cleared = await watch.tick();
  for (const id of ['w11178', 'w11161', 'w100200']) {
    assert.match(cleared.get(id) ?? '', /^clear: w11194 closed as done: Clean-up reaches every clone/, id);
    assert.ok(!['blocked', 'stalled'].includes(status(id)), `${id} is ${status(id)}`);
  }
  assert.equal(status('w11162'), 'blocked', 'a wait on another portal request stands');
  assert.ok(cell.agents.waker.pending(worker), 'the worker that waited is resumed');
});
