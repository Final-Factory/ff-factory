// w10772: a drain of the send queue held the portal's event loop 19.8 s on 2026-12-23, after a computer's daemon dropped its link.
// The portal now drains in stretches (SessionManager.drainSliced). These tests hold that no stretch is long, that the same
// messages go in the same order, and that what changes between two stretches is read. CI runs no timing tests: the clock is a stand-in.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './orchestratorsTestKit.ts';

const N = 220;
/** The longest a drain may hold the loop (w10772's target). */
const TARGET_MS = 250;
/** The stand-in costs: building places and claims, reading them for one message, and sending one. */
const [BUILD_MS, READ_MS, SEND_MS] = [100, 10, 5];

type Q = { id: string; text: string; at: string; why: string; uuid: string };
type Inside = {
  queue: Q[];
  sessions: Map<string, unknown>;
  drain(): number;
  drainSliced(): void;
  drainPass?: unknown;
  placementPass: <T>(fn: () => T) => T;
  placementFree: <T>(fn: () => T) => T;
  [hook: string]: unknown;
};

/** A manager whose queue holds two messages for each of N/2 sessions; every third session's computer is full. */
function queued(t: TestContext) {
  const env = setup(t);
  const s = env.sessions as unknown as Inside;
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  for (const hook of ['poolWait', 'staleResume', 'compactHold', 'deployMove', 'machineHold', 'drainOrphan', 'pauseHeld', 'roomMove', 'freshStart']) s[hook] = undefined;
  s.freshStartMaybe = () => false;
  s.moveFor = () => undefined;
  let memo = false;
  s.placementPass = (fn) => {
    memo = false;
    return fn();
  };
  s.placementFree = (fn) => {
    memo = false;
    return fn();
  };
  const full = new Set<string>();
  const sent: string[] = [];
  s.fullFor = (h: { id: string }) => {
    if (!memo) clock += BUILD_MS;
    memo = true;
    clock += READ_MS;
    return full.has(h.id) ? 'no sandbox on pc is free' : undefined;
  };
  const queue: Q[] = [];
  for (let i = 0; i < N; i++) {
    const id = `s${i % (N / 2)}`;
    queue.push({ id, text: `m${i}`, at: new Date().toISOString(), why: 'x', uuid: `u${i}` });
    if (i >= N / 2) continue;
    if (i % 3 === 0) full.add(id);
    s.sessions.set(id, { id, info: { id, kind: 'worker', status: 'stopped' }, stop() {}, send: (text: string) => ((clock += SEND_MS), sent.push(text)) });
  }
  s.queue = queue;
  /** The drain's stretches: the loop's turns, each with what the clock moved since the last. */
  const sliced = async (between?: (turn: number) => void) => {
    const held: number[] = [];
    let from = clock;
    s.drainSliced();
    held.push(clock - from);
    while (s.drainPass) {
      between?.(held.length);
      from = clock;
      await new Promise<void>((r) => setImmediate(r));
      held.push(clock - from);
    }
    return held;
  };
  return { s, sent, full, queue: [...queue], sliced };
}

test('w10772: a drain of 220 queued messages never holds the loop beyond 250 ms, and sends what a whole drain sends, in its order', async (t) => {
  const whole = queued(t);
  assert.equal(whole.s.drain(), whole.sent.length);
  t.mock.restoreAll();
  const cut = queued(t);
  const held = await cut.sliced();
  assert.deepEqual(cut.sent, whole.sent);
  assert.ok(cut.sent.length > 100, `${cut.sent.length} went`);
  assert.deepEqual(cut.s.queue.map((q) => [q.uuid, q.why]), whole.s.queue.map((q) => [q.uuid, q.why]), 'the same messages stay, for the same reason');
  assert.ok(held.length > 10, `${held.length} stretches`);
  assert.ok(Math.max(...held) <= TARGET_MS, `the longest stretch held the loop ${Math.max(...held)} ms`);
});

test('w10772: held messages share one placement result for a whole stretch, however long it took to build', async (t) => {
  const { s, full, sliced } = queued(t);
  for (let i = 0; i < N / 2; i++) full.add(`s${i}`);
  const held = await sliced();
  assert.equal(s.queue.length, N);
  assert.ok(held.length <= Math.ceil(N / 2 / 10) + 1, `${held.length} stretches for ${N / 2} sessions: about ten messages each`);
  assert.ok(Math.max(...held) <= TARGET_MS);
});

test('w10772: between two stretches a message taken back does not go, one put before another of its session goes first, and room is read again', async (t) => {
  const { s, sent, full, queue, sliced } = queued(t);
  const [gone, late, freed] = [queue[100], queue[101], 's99'];
  assert.ok(full.has(freed), 'its computer is full at the start');
  await sliced((turn) => {
    if (turn !== 1) return;
    s.queue = s.queue.filter((q) => q !== gone);
    s.queue.unshift({ ...late, text: 'first', uuid: 'first' });
    full.delete(freed);
  });
  // The changed session waits for the round after, which the drain asks for itself.
  for (let i = 0; i < 50 && s.queue.some((q) => q.id === late.id); i++) await new Promise<void>((r) => setImmediate(r));
  assert.ok(!sent.includes(gone.text));
  assert.deepEqual(sent.filter((x) => ['first', late.text, `m${101 + N / 2}`].includes(x)), ['first', late.text, `m${101 + N / 2}`]);
  assert.ok(sent.includes('m99'), 'sent in the same drain: its room was read after the change');
});

test('w10772: a whole drain asked between two stretches finishes the queue before it returns; nothing goes twice', async (t) => {
  const { s, sent } = queued(t);
  s.drainSliced();
  assert.ok(s.drainPass, 'more to do');
  s.drain();
  assert.equal(s.drainPass, undefined);
  const n = sent.length;
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(sent.length, n);
  assert.equal(new Set(sent).size, n);
});
