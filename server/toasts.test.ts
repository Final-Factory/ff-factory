import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, mock } from 'node:test';

// web/src/toasts.ts listens for the tab coming back: a page of one listener each.
const heard: Record<string, () => void> = {};
const listen = (name: string, fn: () => void) => void (heard[name] = fn);
Object.assign(globalThis, { document: { addEventListener: listen }, addEventListener: listen });
const { TOAST_MS, clearToasts, dismissToast, dropExpired, getToasts, subscribeToasts, toast } = await import('../web/src/toasts.ts');

const texts = () => getToasts().map((t) => t.text);

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }));
afterEach(() => {
  clearToasts();
  mock.timers.reset();
});

test('w11644: a confirmation goes 3 s after it appears, and its going is told', () => {
  let told = 0;
  const off = subscribeToasts(() => told++);
  toast('Sent to your orchestrator: it records the answer on w1.');
  assert.equal(TOAST_MS, 3000);
  mock.timers.tick(2999);
  assert.equal(texts().length, 1);
  mock.timers.tick(1);
  assert.deepEqual(texts(), []);
  assert.equal(told, 2);
  off();
});

test('w11644: each confirmation has its own 3 s, and the same words again start afresh as one', () => {
  toast('a');
  mock.timers.tick(2000);
  toast('b');
  toast('a');
  assert.deepEqual(texts(), ['b', 'a']);
  mock.timers.tick(1000);
  assert.deepEqual(texts(), ['b', 'a'], "the first a's timer takes nothing off");
  mock.timers.tick(2000);
  assert.deepEqual(texts(), []);
});

test('w11644: an error, and a warning, stay until dismissed and never pile up as copies', () => {
  toast('Failed to fetch', 'error');
  toast('Failed to fetch', 'error');
  toast('Assigned. Its computer is offline', 'warn');
  mock.timers.tick(3_600_000);
  dropExpired();
  assert.deepEqual(texts(), ['Failed to fetch', 'Assigned. Its computer is offline']);
  for (const t of getToasts()) dismissToast(t.id);
  assert.deepEqual(texts(), []);
});

test('w11644: a tab back from the background drops what is past its time though its timer never ran', () => {
  for (const event of ['visibilitychange', 'pageshow']) {
    toast('Saved');
    toast('Not sent', 'error');
    const now = Date.now();
    // The browser held the timer back: only the clock moved.
    const clock = mock.method(Date, 'now', () => now + 2999);
    heard[event]();
    assert.deepEqual(texts(), ['Saved', 'Not sent'], event);
    clock.mock.mockImplementation(() => now + 3000);
    heard[event]();
    assert.deepEqual(texts(), ['Not sent'], event);
    clock.mock.restore();
    clearToasts();
  }
});
