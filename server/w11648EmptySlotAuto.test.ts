// w11648: auto-dispatch and FFU work queued for another computer while an ffu slot stands empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, until } from './orchestratorsTestKit.ts';
import { FFU, slots, two } from './w11648TestKit.ts';

test('w11648: auto-dispatch starts work queued for another computer on the one whose ffu slot stands empty', async (t) => {
  const e = await two(t);
  putRequests(e.store, [{ id: 'w1', ...FFU, queuedFor: { at: new Date().toISOString(), needs: ['big'] } }]);
  assert.equal(await e.auto(), 'handled');
  await until('it starts', () => e.on().length === 1);
  assert.deepEqual(e.on(), ['pc']);
});

test('w11648: and so when every computer it was queued for is paused', async (t) => {
  const e = await two(t);
  (e.agents as unknown as { awayProblem: (id: string) => string | undefined }).awayProblem = (id) => (id === 'big' ? 'big is paused' : undefined);
  putRequests(e.store, [{ id: 'w1', ...FFU, queuedFor: { at: new Date().toISOString(), needs: ['big'] } }]);
  assert.equal(await e.auto(), 'handled');
  await until('it starts', () => e.on().length === 1);
  assert.deepEqual(e.on(), ['pc']);
});

for (const [what, set] of [
  ['a pin', (e) => e.store.putWork({ ...e.store.work.get('w1')!, machinePin: { ids: ['big'], why: 'the dispatcher: it shows there only' } })],
  ['words that name it', (e) => e.store.putWork({ ...e.store.work.get('w1')!, brief: 'The hash of a belt differs, on big only.' })],
  ['a held slot', (e) => void (e.now.ffuSlots = slots('a-worker'))],
  ['memory pressure', (e) => void (e.now.memPressure = 'warn')],
  ['too little disk', (e) => void (e.now.freeGB = 12)],
] as [string, (e: Awaited<ReturnType<typeof two>>) => void][])
  test(`w11648: ${what} keeps queued work on the computer it is for`, async (t) => {
    const e = await two(t);
    putRequests(e.store, [{ id: 'w1', ...FFU, queuedFor: { at: new Date().toISOString(), needs: ['big'] } }]);
    set(e);
    assert.equal(await e.auto(), 'handled');
    await until('it starts', () => e.on().length === 1);
    assert.deepEqual(e.on(), ['big']);
  });
