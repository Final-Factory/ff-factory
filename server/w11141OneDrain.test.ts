// w11141: a computer's dropped link ends each of its agents in one go, and each asked for a drain of the send queue: an
// immediate each, run one after the other with no turn of the event loop between (5.1 s on 2026-12-24 at 23:12Z).
// These tests count drains; CI runs no timing tests.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './orchestratorsTestKit.ts';

type Inside = {
  queue: { id: string; text: string; at: string; why: string; uuid: string }[];
  sessions: Map<string, unknown>;
  events: { emit(name: string, s: unknown): boolean };
  drainSliced(): void;
  drainSoon(): void;
  [hook: string]: unknown;
};

const turn = () => new Promise<void>((r) => setImmediate(r));

/** A manager with one waiting message for each of three agents, whose computers are full while `full` has them. */
function waiting(t: TestContext) {
  const s = setup(t).sessions as unknown as Inside;
  for (const hook of ['poolWait', 'staleResume', 'compactHold', 'deployMove', 'machineHold', 'drainOrphan', 'pauseHeld', 'roomMove', 'freshStart', 'placementPass', 'placementFree']) s[hook] = undefined;
  s.freshStartMaybe = () => false;
  s.moveFor = () => undefined;
  const asked: string[] = [];
  const sent: string[] = [];
  const full = new Set(['a', 'b', 'c']);
  s.fullFor = (h: { id: string }) => (asked.push(h.id), full.has(h.id) ? 'no sandbox on pc is free' : undefined);
  for (const id of full) {
    s.sessions.set(id, { id, info: { id, kind: 'worker', status: 'stopped' }, stop() {}, send: (text: string) => sent.push(text) });
    s.queue.push({ id, text: `to ${id}`, at: new Date().toISOString(), why: 'x', uuid: `u-${id}` });
  }
  return { s, asked, sent, full };
}

test('w11141: twenty agents ending at once run the send queue once, and an agent ending later runs it again', async (t) => {
  const { s, asked, sent, full } = waiting(t);
  const gone = { id: 'gone', info: { id: 'gone', kind: 'worker', status: 'stopped' } };
  for (let i = 0; i < 20; i++) s.events.emit('ended', gone);
  // Room that comes after the first asked, before the drain runs, is read by it.
  full.delete('b');
  await turn();
  assert.deepEqual(asked, ['a', 'b', 'c']);
  assert.deepEqual(sent, ['to b']);
  full.delete('c');
  s.events.emit('ended', gone);
  await turn();
  assert.deepEqual(asked.slice(3), ['a', 'c']);
  assert.deepEqual(sent, ['to b', 'to c']);
});

test('w11141: an agent that ends during a drain gets a drain after it', async (t) => {
  const { s, sent, full } = waiting(t);
  const read = s.fullFor as (h: { id: string }) => string | undefined;
  let once = false;
  s.fullFor = (h: { id: string }) => {
    const why = read(h);
    if (h.id === 'c' && !once) {
      once = true;
      full.delete('a'); // after 'a' was read
      s.drainSoon();
    }
    return why;
  };
  s.drainSoon();
  await turn();
  await turn();
  assert.deepEqual(sent, ['to a']);
});
