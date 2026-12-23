import assert from 'node:assert/strict';
import test from 'node:test';
import { SOCKET_CLOSE_RESTART, SOCKET_CONNECT_TIMEOUT_MAX_MS, SOCKET_CONNECT_TIMEOUT_MS, SOCKET_MAX_BACKOFF_MS, SOCKET_SLOW_BACKOFF_MS, SOCKET_REFUSED_MS, SOCKET_SPARE_MAX_MS, socketBackoffMs, socketConnectTimeoutMs, socketRetryAfterSpareClosedMs, socketSlowAfterFailure, socketSpareExpired, socketVerdict, socketWakeAction } from '../shared/socketPolicy.ts';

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

test('w7668: attempts that keep timing out get longer to open and wait longer between them, with a jitter', () => {
  // The first attempt, and the first after a socket was open, keep the 10 s timeout.
  assert.equal(socketConnectTimeoutMs(0, 0.5), SOCKET_CONNECT_TIMEOUT_MS);
  assert.equal(socketConnectTimeoutMs(1, 0.5), 20_000);
  assert.equal(socketConnectTimeoutMs(2, 0.5), 40_000);
  assert.equal(socketConnectTimeoutMs(3, 0.5), SOCKET_CONNECT_TIMEOUT_MAX_MS);
  assert.equal(socketConnectTimeoutMs(500, 0.5), SOCKET_CONNECT_TIMEOUT_MAX_MS);
  // 2026-12-02: an upgrade reached the stalled portal 19.5 s after the page began; the second attempt now outlasts that.
  assert.ok(socketConnectTimeoutMs(1, 0) > 19_500 * 0.75);
  // Pages that timed out together try again apart.
  assert.notEqual(socketConnectTimeoutMs(2, 0), socketConnectTimeoutMs(2, 0.999));
  // An attempt is judged by its own timeout.
  const base = { startedAt: 1_000, heard: 0, staleMs: 45_000, state: 'connecting' as const };
  assert.equal(socketVerdict({ ...base, now: 1_000 + 30_000, connectMs: 40_000 }), 'keep');
  assert.equal(socketVerdict({ ...base, now: 1_000 + 40_000, connectMs: 40_000 }), 'timeout');
  // A spare is kept three of its own timeouts.
  assert.equal(socketSpareExpired(1_000, 1_000 + 100_000, 120_000), false);
  assert.equal(socketSpareExpired(1_000, 1_000 + 120_000, 120_000), true);

  // One timeout keeps the 2 s ceiling; two or more in a row raise it: 4, 8, 16, then 30 s, ±50%.
  assert.ok(socketBackoffMs(10, 0.999, 1) <= SOCKET_MAX_BACKOFF_MS * 1.25);
  assert.equal(socketBackoffMs(10, 0.5, 2), 4_000);
  assert.equal(socketBackoffMs(10, 0.5, 3), 8_000);
  assert.equal(socketBackoffMs(10, 0.5, 4), 16_000);
  assert.equal(socketBackoffMs(10, 0.5, 5), SOCKET_SLOW_BACKOFF_MS);
  assert.equal(socketBackoffMs(10, 0.5, 500), SOCKET_SLOW_BACKOFF_MS);
  assert.equal(socketBackoffMs(10, 0, 5), SOCKET_SLOW_BACKOFF_MS / 2);
  assert.ok(socketBackoffMs(10, 0.999, 5) < SOCKET_SLOW_BACKOFF_MS * 1.5);
  // Refused attempts (a portal restarting, slow stays 0) still find it within about 2 s (w6336).
  assert.ok(socketBackoffMs(40, 0.999, 0) <= 2_500);

  // The storm of 2026-12-02 replayed against the page's rules: a page whose attempts all time out opens at most this many
  // sockets in 35 minutes (it opened 108-118 each). Each wait is the attempt's timeout and then the backoff, at their shortest.
  let t = 0;
  let n = 0;
  for (let slow = 0, attempt = 0; t < 35 * 60_000; slow++, attempt++) {
    n++;
    t += socketConnectTimeoutMs(slow, 0) + socketBackoffMs(attempt, 0, slow + 1);
  }
  assert.ok(n <= 45, `${n} attempts in 35 min`);
});

test('w7668 review note 1: after a portal restart a page that had timed out looks again within about 2 s, not 15-45 s', () => {
  // A page that timed out twice waits 4 s (±50%) and up; at five in a row, 15-45 s.
  assert.ok(socketBackoffMs(10, 0, 5) >= 15_000);
  // An attempt refused at once (the portal down or restarting) starts the slow count again, so the next wait is the
  // usual one of at most 2 s (±25%).
  assert.equal(socketSlowAfterFailure(5, 30), 0);
  assert.equal(socketSlowAfterFailure(5, SOCKET_REFUSED_MS - 1), 0);
  assert.ok(socketBackoffMs(10, 0.999, socketSlowAfterFailure(5, 30)) <= SOCKET_MAX_BACKOFF_MS * 1.25);
  // One that failed late was not refused: a stalled portal keeps its long waits.
  assert.equal(socketSlowAfterFailure(5, SOCKET_REFUSED_MS), 5);
  assert.equal(socketSlowAfterFailure(5, SOCKET_CONNECT_TIMEOUT_MS), 5);
  assert.ok(SOCKET_REFUSED_MS < SOCKET_CONNECT_TIMEOUT_MS / 2);
  // The held slow attempt closed by the far end (a restart drops it) while the page waits 30 s: try again in about 0.5 s,
  // never later than the wait it replaces, and never at once.
  const soon = socketRetryAfterSpareClosedMs(30_000, 0.5);
  assert.equal(soon, 500);
  assert.ok(socketRetryAfterSpareClosedMs(30_000, 0) >= 375);
  assert.ok(socketRetryAfterSpareClosedMs(30_000, 0.999) < 625);
  assert.equal(socketRetryAfterSpareClosedMs(200, 0.5), 200);
  assert.equal(socketRetryAfterSpareClosedMs(-5, 0.5), 0);
});

test('w9264: planned deploy restart (1012) and tab wake/online reset stale slow backoff so reconnect stays fast', () => {
  // After 5 timeouts (e.g. while sleeping/backgrounded), connect timeout is 60 s and backoff is 15-45 s.
  assert.equal(socketConnectTimeoutMs(5, 0.5), SOCKET_CONNECT_TIMEOUT_MAX_MS);
  assert.ok(socketBackoffMs(10, 0, 5) >= 15_000);
  // Planned portal restart (RFC 6455 1012 Service Restart) resets slow even when the close arrives late (> SOCKET_REFUSED_MS).
  const slowAfterRestart = socketSlowAfterFailure(5, SOCKET_REFUSED_MS + 5_000, SOCKET_CLOSE_RESTART);
  assert.equal(slowAfterRestart, 0);
  assert.equal(socketConnectTimeoutMs(slowAfterRestart, 0.5), SOCKET_CONNECT_TIMEOUT_MS);
  assert.ok(socketBackoffMs(0, 0.999, slowAfterRestart) <= SOCKET_MAX_BACKOFF_MS * 1.25);
  // Non-restart late failures still keep the slow count to avoid hammering a stalled portal.
  assert.equal(socketSlowAfterFailure(5, SOCKET_REFUSED_MS + 5_000, 1006), 5);
  // Waking a tab or regaining network:
  // - no socket -> open immediately
  assert.equal(socketWakeAction('none', 'visibilitychange', 'keep'), 'open');
  assert.equal(socketWakeAction('none', 'online', 'keep'), 'open');
  // - open silent socket -> abandon-stale
  assert.equal(socketWakeAction('open', 'visibilitychange', 'stale'), 'abandon-stale');
  assert.equal(socketWakeAction('open', 'visibilitychange', 'keep'), 'keep');
  // - connecting socket that timed out -> abandon-timeout
  assert.equal(socketWakeAction('connecting', 'visibilitychange', 'timeout'), 'abandon-timeout');
  // - connecting socket when `online` fires -> replace immediately instead of waiting out a dead pre-offline TCP attempt
  assert.equal(socketWakeAction('connecting', 'online', 'keep'), 'abandon-timeout');
  // - connecting socket still within timeout on plain visibilitychange -> keep
  assert.equal(socketWakeAction('connecting', 'visibilitychange', 'keep'), 'keep');
});
