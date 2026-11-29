import type http from 'node:http';

/**
 * How long Tailscale serve and Funnel keep an idle connection to the portal open for the next request: tailscaled's
 * reverse proxy uses an http.Transport with IdleConnTimeout 90 s (tailscale ipn/ipnlocal/serve.go, getTransport).
 */
export const PROXY_IDLE_MS = 90_000;

/**
 * How long the portal keeps an idle kept-alive connection open: longer than the proxy in front of it, so the proxy always
 * closes an idle connection first and the portal never closes one under a request (w7098).
 *
 * With Node's default (keepAliveTimeout 5 s, closed at 6 s with keepAliveTimeoutBuffer) the portal closed tailscaled's
 * idle connections itself. A request the proxy wrote on one just as the portal closed it was reset: tailscaled logged
 * "http: proxy error: read tcp 127.0.0.1:33164->127.0.0.1:8790: read: connection reset by peer" (2026-11-29 13:49:43
 * -07:00) and answered 502. Go's proxy retries a GET on a reused connection but never a POST, so it showed on POSTs such as
 * /api/login ("a wrong password gives a 502"); the request never reached the login code (no "login failed" line was logged
 * for it). Measured on Node 24: of 60 connections reused at 5950-6009 ms idle, 3 got ECONNRESET with the default and none
 * with KEEP_ALIVE_MS. e2e/server.ts had the same failure with Playwright's pooled sockets (w1758).
 */
export const KEEP_ALIVE_MS = 120_000;

/** Keep idle connections open past the proxy's idle timeout (KEEP_ALIVE_MS). */
export function keepIdleConnections(server: http.Server): void {
  server.keepAliveTimeout = KEEP_ALIVE_MS;
}
