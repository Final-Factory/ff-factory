import { SOCKET_CONNECT_TIMEOUT_MS } from '../shared/socketPolicy.ts';
import { expect, test } from './fixtures.ts';

// w5318: on 2026-11-23 lothsahn's page went 14 min without its live socket (18:53:06 to 19:07:17Z) while the portal
// answered within seconds. Tailscale Funnel was failing, and an attempt through it can hang: it never opens and never
// closes. The page used to wait on such an attempt for as long as the browser did. Now it gives up after
// SOCKET_CONNECT_TIMEOUT_MS and tries again, and the server's log line says why (timeout) and how many tries failed.

/** Installed before the page's own scripts: the first /ws attempt hangs (a fake that never opens), the rest are real. */
function hangFirstSocket() {
  const Real = window.WebSocket;
  const w = window as unknown as { __wsUrls: string[] };
  w.__wsUrls = [];
  let hung = false;
  function Hanging(this: unknown, url: string | URL, protocols?: string | string[]) {
    const u = String(url);
    if (!/\/ws(\?|$)/.test(new URL(u).pathname + new URL(u).search)) return new Real(url, protocols);
    w.__wsUrls.push(u);
    if (hung) return new Real(url, protocols);
    hung = true;
    const fake = {
      url: u,
      readyState: 0,
      onopen: null,
      onclose: null,
      onmessage: null,
      onerror: null,
      send() {},
      close() {
        fake.readyState = 3;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return fake;
  }
  Object.assign(Hanging, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  (window as unknown as { WebSocket: unknown }).WebSocket = Hanging;
}

test('w5318: a socket attempt that hangs is abandoned and tried again, so the page does not stay "Connection lost"', async ({ authed: page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(hangFirstSocket);
  await page.reload();
  // The hung attempt holds the page: the banner says so after its 2.5 s grace.
  await expect(page.getByText('Connection lost.')).toBeVisible({ timeout: SOCKET_CONNECT_TIMEOUT_MS });
  // Then the page gives up on it and opens a real one: the banner goes.
  await expect(page.getByText('Connection lost.')).toBeHidden({ timeout: SOCKET_CONNECT_TIMEOUT_MS + 10_000 });
  const urls = await page.evaluate(() => (window as unknown as { __wsUrls: string[] }).__wsUrls);
  expect(urls.length).toBeGreaterThanOrEqual(2);
  const second = new URL(urls[1]).searchParams;
  expect(second.get('why')).toBe('timeout');
  expect(second.get('tries')).toBe('1');
});

/**
 * Installed before the page's own scripts (w7545): the first /ws attempt is slow, a real socket that starts only
 * once the page has made a second attempt beside it (lothsahn's attempts took 7-9.5 s to reach the portal on 2026-12-01), and every
 * later attempt hangs. The page connects only if it keeps the slow attempt past SOCKET_CONNECT_TIMEOUT_MS.
 * Not at a fixed time (w11685): on a busy runner the slow one could open before the second attempt was made.
 */
function slowFirstSocket() {
  const Real = window.WebSocket;
  const w = window as unknown as { __wsUrls: string[]; __wsClosedSlow: boolean };
  w.__wsUrls = [];
  w.__wsClosedSlow = false;
  let first = true;
  let startSlow: (() => void) | undefined;
  type Fake = {
    url: string;
    readyState: number;
    onopen: ((e: Event) => void) | null;
    onclose: ((e: CloseEvent) => void) | null;
    onmessage: ((e: MessageEvent) => void) | null;
    onerror: ((e: Event) => void) | null;
    send(d: string): void;
    close(code?: number, reason?: string): void;
    addEventListener(): void;
    removeEventListener(): void;
  };
  function Slow(this: unknown, url: string | URL, protocols?: string | string[]) {
    const u = String(url);
    if (new URL(u).pathname !== '/ws') return new Real(url, protocols);
    w.__wsUrls.push(u);
    const slow = first;
    first = false;
    if (!slow) {
      startSlow?.();
      startSlow = undefined;
    }
    let inner: WebSocket | undefined;
    const fake: Fake = {
      url: u,
      readyState: 0,
      onopen: null,
      onclose: null,
      onmessage: null,
      onerror: null,
      send(d) {
        inner?.send(d);
      },
      close(code, reason) {
        if (slow && fake.readyState === 0) w.__wsClosedSlow = true;
        fake.readyState = 3;
        if (slow) startSlow = undefined;
        inner?.close(code, reason);
      },
      addEventListener() {},
      removeEventListener() {},
    };
    if (slow) {
      startSlow = () => {
        inner = new Real(url, protocols);
        inner.onopen = (e) => {
          fake.readyState = 1;
          fake.onopen?.(e);
        };
        inner.onmessage = (e) => fake.onmessage?.(e);
        inner.onclose = (e) => {
          fake.readyState = 3;
          fake.onclose?.(e);
        };
      };
    }
    return fake;
  }
  Object.assign(Slow, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  (window as unknown as { WebSocket: unknown }).WebSocket = Slow;
}

test('w7545: an attempt slower than the timeout is kept, not closed, so a slow path costs one attempt, not three', async ({ authed: page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(slowFirstSocket);
  await page.reload();
  await expect(page.getByText('Connection lost.')).toBeVisible({ timeout: SOCKET_CONNECT_TIMEOUT_MS });
  // Every attempt after the first hangs: only the kept slow one can bring the page back.
  await expect(page.getByText('Connection lost.')).toBeHidden({ timeout: SOCKET_CONNECT_TIMEOUT_MS + 10_000 });
  const seen = await page.evaluate(() => {
    const w = window as unknown as { __wsUrls: string[]; __wsClosedSlow: boolean };
    return { __wsUrls: w.__wsUrls, __wsClosedSlow: w.__wsClosedSlow };
  });
  expect(seen.__wsClosedSlow).toBe(false);
  // A second attempt was tried beside it once it passed the timeout (the w5318 path still runs).
  expect(seen.__wsUrls.length).toBeGreaterThanOrEqual(2);
  expect(new URL(seen.__wsUrls[1]).searchParams.get('why')).toBe('timeout');
});
