import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Machine } from '../shared/types.ts';
import { MachineSends } from './machineSends.ts';

const machine = (id: string, name = id) => ({ id, name }) as unknown as Machine;

/** Runs turns of the event loop until `done`; `each` runs before every turn. */
async function turns(done: () => boolean, each: () => void = () => {}) {
  for (let i = 0; i < 100_000 && !done(); i++) {
    each();
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(done(), 'nothing more came');
}

test('w10983: a machine saved many times is sent once, as it is at the end, and nothing is sent inside the save', async () => {
  const sent: string[] = [];
  const s = new MachineSends((m) => sent.push(`${m.id}:${m.name}`), 0);
  for (let i = 0; i < 5; i++) s.add(machine('a', `v${i}`));
  s.add(machine('b'));
  assert.deepEqual(sent, []);
  await turns(() => sent.length >= 2);
  assert.deepEqual(sent, ['a:v4', 'b:b']);
});

test('w10983: machines are sent one per turn of the event loop', async () => {
  const sent: string[] = [];
  let inTurn = 0;
  let most = 0;
  const s = new MachineSends((m) => {
    sent.push(m.id);
    most = Math.max(most, ++inTurn);
  }, 0);
  for (const id of ['a', 'b', 'c', 'd']) s.add(machine(id));
  await turns(() => sent.length === 4, () => (inTurn = 0));
  assert.equal(most, 1);
});

test('w10983: a removed machine is not sent, a change made while sending is, and a failed send stops no other', async (t) => {
  t.mock.method(console, 'error', () => {});
  const sent: string[] = [];
  const s: MachineSends = new MachineSends((m) => {
    if (m.id === 'bad') throw new Error('no view');
    sent.push(`${m.id}:${m.name}`);
    if (m.name === 'first') s.add(machine('a', 'second'));
  }, 0);
  s.add(machine('bad'));
  s.add(machine('a', 'first'));
  s.add(machine('gone'));
  s.drop('gone');
  await turns(() => sent.length >= 2);
  assert.deepEqual(sent, ['a:first', 'a:second']);
  s.add(machine('later'));
  await turns(() => sent.length >= 3);
  assert.equal(sent[2], 'later:later');
});

test('w10983: a view built before a machine changed, or before a newer one was sent, is known to be old', async () => {
  const sent: string[] = [];
  const s = new MachineSends((m) => sent.push(m.id), 0);
  s.add(machine('a'));
  const before = s.seq;
  assert.equal(s.movedSince('a', before), false);
  assert.equal(s.movedSince('b', before), false);
  s.add(machine('b'));
  assert.equal(s.movedSince('b', before), true);
  assert.equal(s.movedSince('a', before), false);
  await turns(() => sent.length === 2);
  assert.equal(s.movedSince('a', before), true, 'sent to the open pages, which a page opening then missed');
  assert.equal(s.movedSince('a', s.seq), false);
});
