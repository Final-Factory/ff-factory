import assert from 'node:assert/strict';
import test from 'node:test';
import { SOCKET_CONNECT_TIMEOUT_MS, SOCKET_MAX_BACKOFF_MS, SOCKET_SPARE_MAX_MS, socketBackoffMs, socketSpareExpired, socketVerdict } from '../shared/socketPolicy.ts';

// The rules behind web/src/api.ts connectSocket (w5318): when the page's live socket gives up on an attempt.

test('w5318: an attempt still connecting past the timeout is replaced; one open and heard from is kept', () => {
  const base = { startedAt: 1_000, heard: 0, staleMs: 45_000 };
  assert.equal(socketVerdict({ ...base, state: 'connecting', now: 1_000 + SOCKET_CONNECT_TIMEOUT_MS - 1 }), 'keep');
  assert.equal(socketVerdict({ ...base, state: 'connecting', now: 1_000 + SOCKET_CONNECT_TIMEOUT_MS }), 'timeout');
  // lothsahn's page, 2026-11-23: an attempt through a failing Funnel hung for minutes; before w5318 it read 'keep' forever.
  assert.equal(socketVerdict({ ...base, state: 'connecting', now: 1_000 + 10 * 60_000 }), 'timeout');
  // An open socket is judged by what it last delivered, never by when it started.
  assert.equal(socketVerdict({ ...base, state: 'open', heard: 100_000, now: 100_000 + 44_999 }), 'keep');
  assert.equal(socketVerdict({ ...base, state: 'open', heard: 100_000, now: 100_000 + 45_000 }), 'stale');
  assert.equal(socketVerdict({ ...base, state: 'none', now: 10 * 60_000 }), 'keep');
});

test('w5318, w6336: the wait between attempts doubles from 0.5 s to at most 2 s, with a ±25% jitter', () => {
  assert.equal(socketBackoffMs(0, 0.5), 500);
  assert.equal(socketBackoffMs(1, 0.5), 1_000);
  assert.equal(socketBackoffMs(0, 0), 375);
  assert.equal(socketBackoffMs(50, 0.5), SOCKET_MAX_BACKOFF_MS);
  assert.ok(socketBackoffMs(1_000, 0.999) <= SOCKET_MAX_BACKOFF_MS * 1.25);
  // A hung attempt costs at most the timeout plus one wait: the page is never dark for minutes on one attempt.
  assert.ok(SOCKET_CONNECT_TIMEOUT_MS + SOCKET_MAX_BACKOFF_MS * 1.25 < 30_000);
  // w6336: a page comes back within 2.5 s of the portal after a restart, whenever in it the portal came back.
  assert.equal(SOCKET_MAX_BACKOFF_MS, 2_000);
  const waits = Array.from({ length: 40 }, (_, i) => socketBackoffMs(i, 0.999));
  assert.ok(Math.max(...waits) <= 2_500);
});

test('w7545: an attempt past the timeout is kept beside the next one, long enough to open, then dropped as hung', () => {
  // lothsahn's attempts on 2026-12-01 took 7-9.5 s to reach the portal and opened just after 10 s: a kept one must
  // outlive the timeout by more than one more such attempt.
  assert.ok(SOCKET_SPARE_MAX_MS >= SOCKET_CONNECT_TIMEOUT_MS * 2);
  assert.equal(socketSpareExpired(1_000, 1_000 + SOCKET_CONNECT_TIMEOUT_MS + 9_500), false);
  assert.equal(socketSpareExpired(1_000, 1_000 + SOCKET_SPARE_MAX_MS - 1), false);
  // A hung one (w5318) goes: it never holds a socket open for minutes.
  assert.equal(socketSpareExpired(1_000, 1_000 + SOCKET_SPARE_MAX_MS), true);
  assert.equal(socketSpareExpired(1_000, 1_000 + 10 * 60_000), true);
});
