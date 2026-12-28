// w11648: the dispatcher's own starts elsewhere while an ffu slot stands empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, until } from './orchestratorsTestKit.ts';
import { FFU, slots, two } from './w11648TestKit.ts';

test('w11648: a start by hand elsewhere is refused once while the empty slot can take it, and logged when it goes ahead', async (t) => {
  const e = await two(t);
  putRequests(e.store, [{ id: 'w1', ...FFU }]);
  const no = await e.byHand('big');
  assert.equal(no.isError, true, no.text);
  assert.match(no.text, /w1 can start on pc: its ffu slot stands empty/);
  assert.deepEqual(e.on(), []);
  const yes = await e.byHand('big');
  assert.equal(yes.isError, false, yes.text);
  await until('it starts', () => e.on().length === 1);
  assert.deepEqual(e.on(), ['big']);
  assert.match(e.log.join('\n'), /w1 goes to big, not to pc, whose ffu slot stands empty: the dispatcher asked again/);
});

test('w11648: a start by hand elsewhere goes ahead at once when the empty slot cannot take it, with the reason logged', async (t) => {
  const e = await two(t);
  putRequests(e.store, [{ id: 'w1', ...FFU }]);
  const yes = await e.byHand('big', { prompt: 'Fix the FFU bug. It shows on big only.' });
  assert.equal(yes.isError, false, yes.text);
  assert.match(e.log.join('\n'), /w1 goes to big, not to pc, .*keep it on big/);
  const f = await two(t);
  putRequests(f.store, [{ id: 'w1', ...FFU }]);
  f.now.ffuSlots = slots('a-worker');
  const held = await f.byHand('big');
  assert.equal(held.isError, false, held.text);
  assert.doesNotMatch(f.log.join('\n'), /stands empty/, 'no slot is empty');
});
