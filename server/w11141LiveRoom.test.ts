// w11141: the waiting counts and an agent's read_work work out which computers have room only for a request that waits for
// one, and answer as with the whole reading. Counts, never times.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import { onYou } from '../shared/waiting.ts';
import type { WorkItem } from '../shared/types.ts';
import type { WorkLive } from '../shared/workState.ts';

const AT = '2026-12-24T05:00:00.000Z';
const BEN = { userId: 'ben', displayName: 'Ben' };

test('w11141: the waiting counts and read_work ask the computers\' places only for a request that waits for one', async (t) => {
  const { store, agents, dispatcher, call } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  putRequests(store, [
    { id: 'w1' },
    { id: 'w2', status: 'queued', queuedFor: { at: AT }, relatedIds: ['w1'] },
    { id: 'w3', status: 'queued', queuedFor: { at: AT }, flag: { kind: 'design', text: 'Red or blue?', for: [BEN], at: AT } as unknown as WorkItem['flag'] },
    { id: 'w4', status: 'new' },
    { id: 'w5', status: 'new', approval: { state: 'pending' } as WorkItem['approval'] },
    { id: 'w6', status: 'queued', queuedFor: { at: AT }, pair: { legs: 2 } as never },
    // A leg queued beside a computer with room comes before the question: Queued, not Waiting on input (w1863).
    { id: 'w7', status: 'active', legs: [{ at: AT, needs: ['pc'] }] as unknown as WorkItem['legs'], question: { text: 'Go on?', at: AT } as WorkItem['question'] },
  ]);
  const r = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'w1: Job', work_id: 'w1' });
  assert.equal(r.isError, false, r.text);
  const worker = /Started agent (\w+)/.exec(r.text)![1];
  const now = new Date();
  (agents.orchestrators as unknown as { now: () => Date }).now = () => now;
  const reads = <T>(fn: () => T): { got: T; n: number } => {
    const before = agents.placeCost.places.n;
    const got = fn();
    return { got, n: agents.placeCost.places.n - before };
  };
  const card = (live: ReadonlyMap<string, WorkLive>) =>
    onYou({ sessions: [...store.sessions.values()], work: [...store.work.values()], live, me: { ...BEN, reviewer: true, role: 'owner' } as never });

  const inner = agents as unknown as { roomNow: () => string[]; roomSeen: Map<string, number> };
  inner.roomNow = () => ['pc'];
  inner.roomSeen.set('game:pc', 0);
  const whole = reads(() => agents.workLive());
  assert.equal(whole.n, 1);
  assert.equal(whole.got.get('w7')!.state, 'queued');
  const withLeg = reads(() => agents.workLiveForWaits());
  assert.equal(withLeg.n, 1, 'the leg asks which computers have room');
  assert.deepEqual(card(withLeg.got), card(whole.got));
  assert.deepEqual(card(whole.got).queue.map((i) => i.w.id).sort(), ['w3', 'w5', 'w7']);

  inner.roomNow = () => [];
  assert.equal(agents.workLive().get('w7')!.state, 'waiting', 'no room for the leg: the question waits');
  assert.deepEqual(card(agents.workLiveForWaits()), card(agents.workLive()));
  delete store.work.get('w7')!.legs;
  const waits = reads(() => agents.workLiveForWaits());
  assert.equal(waits.n, 0, 'no card names a computer');
  const after = agents.workLive();
  assert.deepEqual([...waits.got].map(([id, l]) => [id, l.state]), [...after].map(([id, l]) => [id, l.state]));
  assert.deepEqual(card(waits.got), card(after));

  // In steps: others run between the two reads, and the second reads the requests again as they are by then.
  const passes = mock.method(agents as unknown as { workLiveNow: (...a: unknown[]) => unknown }, 'workLiveNow');
  let between = -1;
  setImmediate(() => {
    between = passes.mock.callCount();
    putRequests(store, [{ id: 'w8', status: 'question', question: { text: 'Which?', at: AT } as WorkItem['question'] }]);
  });
  const sliced = await agents.workLiveForWaitsSliced();
  assert.equal(between, 1, 'the loop was free after the first read');
  assert.equal(passes.mock.callCount(), 2);
  passes.mock.restore();
  assert.equal(sliced.get('w8')?.state, 'waiting', 'a request filed between the reads has its state');
  assert.deepEqual(card(sliced), card(agents.workLive()));
  assert.deepEqual(card(sliced), card(agents.workLiveForWaits()));
  store.work.delete('w8');

  // Its own request: no computer is asked. One it names that is queued: once, and the line is the ledger's.
  const mine = reads(() => agents.readWorkFor(worker, { id: 'w1' }));
  assert.equal(mine.n, 0);
  assert.ok(mine.got.includes(agents.workLive().get('w1')!.why), mine.got);
  store.work.get('w1')!.relatedIds = ['w2'];
  const named = reads(() => agents.readWorkFor(worker, { id: 'w2' }));
  assert.equal(named.n, 1);
  assert.ok(named.got.includes(agents.workLive().get('w2')!.why), named.got);
  const list = reads(() => agents.readWorkFor(worker, {}));
  assert.equal(list.n, 1, 'the list asks once for all it shows');
  assert.ok(list.got.includes(agents.workLive().get('w2')!.why), list.got);
});
