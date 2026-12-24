// w7668: a page socket's first state is built one page per turn of the event loop, and never for a socket that closed first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PageOpenQueue } from './pageOpenQueue.ts';

/** A queue whose turns the test runs by hand, on a clock it sets. */
function manual() {
  const turns: (() => void)[] = [];
  let now = 0;
  const q = new PageOpenQueue((fn) => void turns.push(fn), () => now);
  return { q, turns, step: () => turns.shift()?.(), at: (t: number) => (now = t) };
}

test('w7668: opens that arrive together are built one per turn of the loop, in arrival order', () => {
  const { q, turns, step } = manual();
  const ran: string[] = [];
  for (const id of ['a', 'b', 'c']) q.add(() => true, () => void ran.push(id));
  // One turn asked for, however many came in: the loop's I/O (a daemon's handshake) runs before each build.
  assert.equal(turns.length, 1);
  assert.deepEqual(ran, []);
  step();
  assert.deepEqual(ran, ['a']);
  assert.equal(turns.length, 1, 'the next build waits for a turn of its own');
  step();
  step();
  assert.deepEqual(ran, ['a', 'b', 'c']);
  assert.equal(turns.length, 0);
  assert.equal(q.built, 3);
});

test('w7668: an open whose socket the page closed while it waited is never built', () => {
  const { q, step, at } = manual();
  const ran: string[] = [];
  const skipped: [string, number][] = [];
  const open = new Map([['a', true], ['b', true], ['c', true]]);
  at(100);
  for (const id of ['a', 'b', 'c']) q.add(() => open.get(id)!, () => void ran.push(id), (ms) => void skipped.push([id, ms]));
  // 2026-12-02: the page gave up on attempts the stalled portal had not yet served, and the portal built 4.5 MB for each.
  open.set('a', false);
  open.set('b', false);
  at(2_600);
  step();
  assert.deepEqual(ran, ['c'], 'the closed ones are passed over in the same turn');
  assert.deepEqual(skipped, [['a', 2_500], ['b', 2_500]]);
  assert.equal(q.skipped, 2);
  assert.equal(q.size, 0);
});

test('w7668: one failed build neither stops the queue nor the process', (t) => {
  const { q, step } = manual();
  t.mock.method(console, 'warn', () => undefined);
  const ran: string[] = [];
  q.add(() => true, () => {
    throw new Error('login required');
  });
  q.add(() => true, (waited) => void ran.push(`b ${waited}`));
  step();
  step();
  assert.deepEqual(ran, ['b 0']);
});

test('w10983: a first part is built on the turn before the rest, once, and a page that left in between gets no more', () => {
  const { q, turns, step } = manual();
  const ran: string[] = [];
  let open = true;
  q.add(() => true, () => void ran.push('a'), undefined, [() => void ran.push('a first')]);
  q.add(() => open, () => void ran.push('b'), () => void ran.push('b left'), [() => void ran.push('b first'), () => void ran.push('b second')]);
  step();
  assert.deepEqual(ran, ['a first'], 'the rest waits for a turn of its own');
  assert.equal(turns.length, 1);
  step();
  assert.deepEqual(ran, ['a first', 'a']);
  step();
  assert.deepEqual(ran, ['a first', 'a', 'b first'], 'one part a turn');
  open = false;
  step();
  assert.deepEqual(ran, ['a first', 'a', 'b first', 'b left']);
  assert.equal(q.built, 1);
  assert.equal(turns.length, 0);
});

test('w10983: a first part that fails leaves its page to the rest of the build', (t) => {
  const { q, step } = manual();
  t.mock.method(console, 'warn', () => undefined);
  const ran: string[] = [];
  q.add(() => true, () => void ran.push('a'), undefined, [
    () => {
      throw new Error('no places');
    },
    () => void ran.push('a second'),
  ]);
  step();
  step();
  step();
  assert.deepEqual(ran, ['a second', 'a']);
});
