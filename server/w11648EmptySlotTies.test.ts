// w11648: what keeps FFU work off an empty ffu slot: a move, a group member's words, and decide_work queue with needs_only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, until } from './orchestratorsTestKit.ts';
import { FFU, two } from './w11648TestKit.ts';
import type { WorkItem } from '../shared/types.ts';
import type { Computer } from './placement.ts';

const T = new Date().toISOString();
const need = { queuedFor: { at: T, needs: ['big'] } };

test('w11648: a worker moved off the computer does not go straight back to the slot it left', async (t) => {
  const e = await two(t);
  putRequests(e.store, [{ id: 'w1', ...FFU, ...need, handedBack: { at: T, from: 'pc/alpha', session: 'gone', why: 'more disk', note: 'half done', how: 'moved', to: 'big' } }]);
  assert.equal(await e.auto(), 'handled');
  await until('it starts', () => e.on().length === 1);
  assert.deepEqual(e.on(), ['big']);
});

test("w11648: a group goes to the empty slot only when each member's words let it", async (t) => {
  const e = await two(t);
  const group = { id: 'g1', state: 'confirmed', lead: 'w1', members: ['w1', 'w2'], repo: 'Final-Factory/ffu', at: T, by: 'dispatcher', why: 'one job' } as never;
  putRequests(e.store, [{ id: 'w1', ...FFU, ...need, group }, { id: 'w2', ...FFU, title: 'Fix a belt sum', ...need, group, constraints: 'Must run on big.' }]);
  await e.auto();
  await until('it starts', () => e.on().length === 1);
  assert.deepEqual(e.on(), ['big']);
});

test('w11648: decide_work queue is refused for the empty slot, says needs_only, and takes it', async (t) => {
  const e = await two(t);
  const inside = e.agents as unknown as { placesWork(): Computer[] };
  const places = inside.placesWork.bind(e.agents);
  inside.placesWork = () => places().map((p) => (p.id === 'big' ? { ...p, midTurn: p.maxAgents } : p));
  putRequests(e.store, [{ id: 'w1', ...FFU, status: 'new' }]);
  const queue = (more: Record<string, unknown>) => (e.row(), e.call(e.dispatcher().info, 'decide_work', { id: 'w1', action: 'queue', needs: ['big'], note: 'big is full', ...more }));
  const no = await queue({});
  assert.equal(no.isError, true, no.text);
  assert.match(no.text, /pc is offered past its needs because its ffu slot stands empty.*needs_only true/);
  const alone = await queue({ needs: undefined, needs_only: true });
  assert.match(alone.text, /needs_only goes with needs/);
  const yes = await queue({ needs_only: true });
  assert.equal(yes.isError, false, yes.text);
  const w = e.store.work.get('w1')!;
  assert.deepEqual([w.status, w.queuedFor?.needs, w.queuedFor?.only], ['queued', ['big'], true]);
  await e.auto();
  assert.deepEqual(e.on(), [], 'and it waits for big');
});

test('w11648: needs_only holds when its computers are away past the grace, where plain needs are dropped', async (t) => {
  const e = await two(t);
  putRequests(e.store, [{ id: 'w1', ...FFU, queuedFor: { at: T, needs: ['big'], only: true, why: 'its save is there' } }, { id: 'w2', ...FFU, ...need }]);
  const inside = e.agents as unknown as { longAwayOf(m: string): unknown; unpinAwayNeeds(w: WorkItem, now: number): unknown[] };
  inside.longAwayOf = (m) => ({ line: `${m} (offline)` });
  for (const id of ['w1', 'w2']) inside.unpinAwayNeeds(e.store.work.get(id)!, Date.now());
  const [only, plain] = ['w1', 'w2'].map((id) => e.store.work.get(id)!);
  assert.deepEqual([only!.queuedFor?.needs, only!.queuedFor?.only, only!.machinePin?.ids], [['big'], true, ['big']]);
  assert.match(only!.machinePin!.why, /needs_only: its save is there/);
  assert.equal(plain!.queuedFor?.needs, undefined);
});

test("w11648: a person's words that name the other computer (pin_words) are not refused for the empty slot", async (t) => {
  const e = await two(t);
  putRequests(e.store, [{ id: 'w1', ...FFU }]);
  const r = await e.byHand('big', { pin_words: 'run it on big' });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(e.on(), ['big']);
});

test("w11648: a person's later computer, or a lifted pin, ends needs_only: the next look does not bring it back", async (t) => {
  const e = await two(t);
  const only = { queuedFor: { at: T, needs: ['big'], only: true as const, why: 'its save is there' } };
  putRequests(e.store, [{ id: 'w1', ...FFU, ...only }, { id: 'w2', ...FFU, ...only, queuedFor: { ...only.queuedFor } }]);
  const inside = e.agents as unknown as { longAwayOf(m: string): unknown; unpinAwayNeeds(w: WorkItem, now: number): unknown[] };
  inside.longAwayOf = (m) => (m === 'big' ? { line: 'big (offline)' } : undefined);
  const look = () => ['w1', 'w2'].forEach((id) => inside.unpinAwayNeeds(e.store.work.get(id)!, Date.now()));
  look();
  e.now.freeGB = 5;
  const low = await e.byHand('pc', { pin_words: 'then use pc' });
  assert.equal(low.isError, true, 'its disk is low');
  const lift = await e.call(e.dispatcher().info, 'decide_work', { id: 'w2', pin: 'none', note: 'any computer will do' });
  assert.equal(lift.isError, false, lift.text);
  look();
  const [named, lifted] = ['w1', 'w2'].map((id) => e.store.work.get(id)!);
  assert.deepEqual([named!.machinePin?.ids, named!.queuedFor?.needs, named!.queuedFor?.only], [['pc'], ['pc'], undefined]);
  assert.deepEqual([lifted!.machinePin, lifted!.queuedFor?.needs, lifted!.queuedFor?.only], [undefined, undefined, undefined]);
  e.now.freeGB = 26;
  await e.auto();
  await until('it starts', () => e.on().length === 1);
  assert.deepEqual(e.on(), ['pc']);
});
