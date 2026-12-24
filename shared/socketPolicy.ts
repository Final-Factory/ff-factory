// When the page's live socket (web/src/api.ts connectSocket) gives up on an attempt and tries again (w5318).
// lothsahn's page went 14 min without a live connection on 2026-11-23 (18:53:06 to 19:07:17Z) while the portal and
// the orchestrator answered within seconds: Tailscale Funnel was failing (layer 9, from 18:52Z and 18:59Z), and an
// attempt through it can hang with no close event. The page only replaced a socket that was open and silent, never one
// still connecting, and a tab coming back did nothing while one was in flight, so one hung attempt held the page dark.

/** An attempt not open by then gets a second one tried beside it (w7545: it is kept until SOCKET_SPARE_MAX_MS). */
export const SOCKET_CONNECT_TIMEOUT_MS = 10_000;
/**
 * w7545: an attempt past SOCKET_CONNECT_TIMEOUT_MS is not closed but kept beside the next one, in case it was only slow
 * (lothsahn's took 7-9.5 s to reach the portal on 2026-12-01, and closing them at 10 s made each reconnect 15-30 s).
 * It is closed once it has had this long, started at `spareAt`: by then it has hung (w5318).
 */
export const SOCKET_SPARE_MAX_MS = SOCKET_CONNECT_TIMEOUT_MS * 3;

/** Whether a kept slow attempt that started at `spareAt` has had its time (`maxMs`, SOCKET_SPARE_MAX_MS by default) and goes. */
export function socketSpareExpired(spareAt: number, now: number, maxMs = SOCKET_SPARE_MAX_MS): boolean {
  return now - spareAt >= maxMs;
}

/**
 * w7668: the longest an attempt may take to open before another is tried. On 2026-12-02 the portal's loop was blocked
 * 2-66 s at a time and an upgrade reached it 19.5 s after the page began; every attempt timed out at 10 s, the page tried
 * again, and the server built a whole 4.5 MB state for each attempt that got through, the page having moved on: three
 * pages opened 343 sockets in 35 minutes (335 why=timeout) and kept the portal blocked.
 */
export const SOCKET_CONNECT_TIMEOUT_MAX_MS = 60_000;

/**
 * w7668: an attempt's own timeout after `slow` attempts in a row timed out: 10 s, then 20, 40 and 60 s, with a ±25% jitter
 * (`rand` in [0, 1)) so pages that timed out together do not try again together. A slow portal gets the time it needs.
 */
export function socketConnectTimeoutMs(slow: number, rand: number): number {
  if (slow <= 0) return SOCKET_CONNECT_TIMEOUT_MS;
  return Math.min(SOCKET_CONNECT_TIMEOUT_MAX_MS, SOCKET_CONNECT_TIMEOUT_MS * 2 ** Math.min(slow, 6)) * (0.75 + rand * 0.5);
}

/** The state fetch a failed attempt makes (is this login still good?) gives up after this: it carries the whole state. */
export const SOCKET_FAILURE_CHECK_MS = 30_000;
/** A failed attempt takes the whole state only if the page's is older than this (w6336); else it only checks the login. */
export const SOCKET_STATE_REFRESH_MS = 5_000;
/**
 * The longest wait between attempts. w6336: 15 s left a page dark up to ~45 s after a portal restart (the server back
 * in ~28 s, the page asleep in a 15 s wait: lothsahn's "almost a minute", 2026-11-27 06:48Z); 2 s finds it within
 * about 2 s. An attempt to a portal that is down is refused at once and costs it nothing.
 */
export const SOCKET_MAX_BACKOFF_MS = 2_000;

/**
 * w7668: the longest wait between attempts once they keep timing out (a portal that is up but slow, not one that is down).
 * An attempt that is refused (a portal restarting) costs the portal nothing and keeps SOCKET_MAX_BACKOFF_MS; one that
 * timed out may have cost it a whole state build, so the page waits longer each time: 4, 8, 16, then 30 s.
 */
export const SOCKET_SLOW_BACKOFF_MS = 30_000;

/**
 * w7668 (review note 1): an attempt that fails before it opens within this long was refused (the portal down or
 * restarting, or a proxy answering for it at once), not left waiting by a stalled portal, whose upgrades hang for
 * SOCKET_CONNECT_TIMEOUT_MS or more. The count of slow attempts then starts again, so a page that had timed out twice
 * before a watchdog restart looks again within about 2 s once the portal is back, not in 15-45 s.
 */
export const SOCKET_REFUSED_MS = 2_000;

/** RFC 6455 Service Restart (w9264): the portal is restarting for a deploy or planned stop; reconnect on the fast schedule. */
export const SOCKET_CLOSE_RESTART = 1012;

/** The count of slow attempts in a row after an attempt failed `failedAfterMs` after it began, before it opened. */
export function socketSlowAfterFailure(slow: number, failedAfterMs: number, closeCode?: number): number {
  if (closeCode === SOCKET_CLOSE_RESTART) return 0;
  return failedAfterMs < SOCKET_REFUSED_MS ? 0 : slow;
}

/**
 * w9264: what a waking tab (`visibilitychange` to visible, or `online`) does with its current socket state.
 * Resets any stale slow-timeout backoff accumulated while backgrounded/offline, and on `online` replaces a
 * pre-offline CONNECTING socket at once instead of waiting up to SOCKET_CONNECT_TIMEOUT_MAX_MS (60 s).
 */
export function socketWakeAction(
  state: 'connecting' | 'open' | 'none',
  eventType: string,
  verdict: 'keep' | 'stale' | 'timeout',
): 'open' | 'abandon-stale' | 'abandon-timeout' | 'keep' {
  if (state === 'none') return 'open';
  if (verdict === 'stale') return 'abandon-stale';
  if (verdict === 'timeout' || (state === 'connecting' && eventType === 'online')) return 'abandon-timeout';
  return 'keep';
}

/**
 * w7668 (review note 1): when a kept slow attempt (the spare) is closed from the far end while the page waits out a
 * backoff, the portal ended it (a restart drops every connection) or a proxy gave up on it. Try once soon instead of
 * sitting out the rest of the wait: at most `leftMs`, else 0.375-0.625 s. The count of slow attempts is kept, so if
 * that attempt hangs too, the waits grow as before; if it is refused, socketSlowAfterFailure starts them again.
 */
export function socketRetryAfterSpareClosedMs(leftMs: number, rand: number): number {
  return Math.max(0, Math.min(leftMs, socketBackoffMs(0, rand)));
}

/**
 * The wait before attempt `attempt` (0 first), with `rand` in [0, 1) for the jitter: ±25%, and ±50% once `slow` attempts
 * in a row timed out (w7668: SOCKET_SLOW_BACKOFF_MS), so pages stalled together spread out.
 */
export function socketBackoffMs(attempt: number, rand: number, slow = 0): number {
  const base = 500 * 2 ** Math.min(attempt, 30);
  if (slow < 2) return Math.min(SOCKET_MAX_BACKOFF_MS, base) * (0.75 + rand * 0.5);
  const cap = Math.min(SOCKET_SLOW_BACKOFF_MS, SOCKET_MAX_BACKOFF_MS * 2 ** Math.min(slow - 1, 10));
  return Math.min(cap, base) * (0.5 + rand);
}

export interface SocketLook {
  /** The browser's readyState as a word: an attempt in flight, an open socket, or none (closing or closed). */
  state: 'connecting' | 'open' | 'none';
  /** When this attempt started (ms). */
  startedAt: number;
  /** When the open socket last delivered anything, the server's ping included (ms). */
  heard: number;
  now: number;
  /** Silence after which an open socket counts as dead (SOCKET_STALE_MS). */
  staleMs: number;
  /** w7668: this attempt's own timeout (socketConnectTimeoutMs); SOCKET_CONNECT_TIMEOUT_MS when absent. */
  connectMs?: number;
}

/**
 * keep, or replace it now: `stale` an open socket that went silent, `timeout` an attempt still connecting past
 * SOCKET_CONNECT_TIMEOUT_MS (it hung: the path took the connection and passes nothing back).
 */
export function socketVerdict(s: SocketLook): 'keep' | 'stale' | 'timeout' {
  if (s.state === 'open') return s.now - s.heard >= s.staleMs ? 'stale' : 'keep';
  if (s.state === 'connecting') return s.now - s.startedAt >= (s.connectMs ?? SOCKET_CONNECT_TIMEOUT_MS) ? 'timeout' : 'keep';
  return 'keep';
}
