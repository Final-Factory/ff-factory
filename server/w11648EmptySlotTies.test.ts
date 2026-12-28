// w11648: what keeps FFU work off an empty ffu slot: a move, a group member's words, and decide_work queue with needs_only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, until } from './orchestratorsTestKit.ts';
import { FFU, two } from './w11648TestKit.ts';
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
  const yes = await queue({ needs_only: true });
  assert.equal(yes.isError, false, yes.text);
  const w = e.store.work.get('w1')!;
  assert.deepEqual([w.status, w.queuedFor?.needs, w.queuedFor?.only], ['queued', ['big'], true]);
  await e.auto();
  assert.deepEqual(e.on(), [], 'and it waits for big');
});
