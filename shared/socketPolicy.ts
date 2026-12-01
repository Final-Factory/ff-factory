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

/** Whether a kept slow attempt that started at `spareAt` has had its time (SOCKET_SPARE_MAX_MS) and goes. */
export function socketSpareExpired(spareAt: number, now: number): boolean {
  return now - spareAt >= SOCKET_SPARE_MAX_MS;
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

/** The wait before attempt `attempt` (0 first), with `rand` in [0, 1) for a ±25% jitter. */
export function socketBackoffMs(attempt: number, rand: number): number {
  return Math.min(SOCKET_MAX_BACKOFF_MS, 500 * 2 ** Math.min(attempt, 30)) * (0.75 + rand * 0.5);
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
}

/**
 * keep, or replace it now: `stale` an open socket that went silent, `timeout` an attempt still connecting past
 * SOCKET_CONNECT_TIMEOUT_MS (it hung: the path took the connection and passes nothing back).
 */
export function socketVerdict(s: SocketLook): 'keep' | 'stale' | 'timeout' {
  if (s.state === 'open') return s.now - s.heard >= s.staleMs ? 'stale' : 'keep';
  if (s.state === 'connecting') return s.now - s.startedAt >= SOCKET_CONNECT_TIMEOUT_MS ? 'timeout' : 'keep';
  return 'keep';
}
