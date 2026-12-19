import type { Page, WebSocketRoute } from '@playwright/test';
import { expect, expectNoHorizontalOverflow, test } from './fixtures.ts';

const LAN_URL = 'https://192.168.51.10:18790';
const PUBLIC_URL = 'https://fff.tailedfcad.ts.net';

/**
 * Inject publicUrl + lanUrl into /api/state and the WebSocket initial state (as a configured portal does),
 * and return a `blockPortal()` handle that drops the active WebSocket and aborts all network requests to
 * the portal's origin (simulating Tailscale Funnel unreachable while the LAN host remains reachable).
 */
async function withPortalUrls(page: Page, urls: { publicUrl?: string; lanUrl?: string }) {
  const isWebKit = page.context().browser()?.browserType().name() === 'webkit';
  let blocked = false;
  const origin = new URL(page.url()).origin;
  const openSockets = new Set<{ ws: WebSocketRoute; server: ReturnType<WebSocketRoute['connectToServer']> }>();
  const patch = (cfg: Record<string, unknown>) => ({ ...cfg, ...urls });

  await page.context().route(`${origin}/**`, async (route) => {
    if (blocked) {
      // Playwright WebKit's route.abort blocks navigation before the Service Worker sees it ("Blocked by Web Inspector");
      // fulfilling 503 exercises the Service Worker's gateway-error fallback (the exact status Tailscale Funnel returns when down).
      if (isWebKit) return route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' });
      return route.abort('failed');
    }
    if (new URL(route.request().url()).pathname === '/api/state') {
      const res = await route.fetch();
      const state = await res.json();
      state.config = patch(state.config ?? {});
      return route.fulfill({ response: res, json: state });
    }
    return route.continue();
  });

  if (isWebKit) {
    // w9962: Playwright WebKit's context.route does not see the page's fetch() once a Service Worker controls the page, so an
    // /api/state answer would reach the app without the injected URLs and store config without them (CI run 50510227140).
    // Patch /api/state answers in the page itself, from the next load on.
    await page.addInitScript((injected) => {
      const orig = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const res = await orig(input, init);
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!res.ok || new URL(raw, location.href).pathname !== '/api/state') return res;
        const state = await res.clone().json();
        state.config = { ...(state.config ?? {}), ...injected };
        return new Response(JSON.stringify(state), { status: res.status, statusText: res.statusText, headers: res.headers });
      };
    }, urls);
  }

  await page.routeWebSocket(/\/ws/, (ws) => {
    if (blocked) {
      ws.close({ code: 1001, reason: 'offline' });
      return;
    }
    const server = ws.connectToServer();
    const pair = { ws, server };
    openSockets.add(pair);
    ws.onMessage((m) => {
      if (!blocked) server.send(m);
    });
    server.onMessage((m) => {
      if (blocked) return;
      try {
        const ev = JSON.parse(String(m));
        if (ev.type === 'state') ev.state.config = patch(ev.state.config ?? {});
        ws.send(JSON.stringify(ev));
      } catch {
        ws.send(m);
      }
    });
    ws.onClose(() => openSockets.delete(pair));
  });

  return {
    async blockPortal() {
      blocked = true;
      if (isWebKit) {
        // Playwright WebKit's context.route does not intercept page fetch() once a Service Worker controls the page,
        // so background /api/state polls would hit the real e2e server (without injected lanUrl/publicUrl) and wipe
        // localStorage['ffsb.portalUrls'] mid-test. Fail same-origin fetches in the page while blocked.
        await page.evaluate((blockedOrigin) => {
          const w = window as unknown as { __ffOrigFetch?: typeof fetch };
          if (!w.__ffOrigFetch) {
            w.__ffOrigFetch = window.fetch.bind(window);
            window.fetch = (input, init) => {
              const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
              if (new URL(raw, location.href).origin === blockedOrigin) {
                return Promise.reject(new TypeError('Failed to fetch (portal blocked)'));
              }
              return w.__ffOrigFetch!(input, init);
            };
          }
        }, origin);
      }
      for (const { ws, server } of openSockets) {
        try {
          await ws.close({ code: 1001, reason: 'offline' });
        } catch {
          // already closed
        }
        try {
          await server.close({ code: 1001, reason: 'offline' });
        } catch {
          // already closed
        }
      }
      openSockets.clear();
    },
    async unblockPortal() {
      blocked = false;
      if (isWebKit) {
        await page
          .evaluate(() => {
            const w = window as unknown as { __ffOrigFetch?: typeof fetch };
            if (w.__ffOrigFetch) {
              window.fetch = w.__ffOrigFetch;
              delete w.__ffOrigFetch;
            }
          })
          .catch(() => {});
      }
      await page.context().unroute(`${origin}/**`);
    },
  };
}

/** Each condition the offline shell needs, by name, so a failed wait says which one stuck (w9962). */
async function shellState(page: Page) {
  return page.evaluate(async () => {
    const urls = localStorage.getItem('ffsb.portalUrls');
    const reg = await navigator.serviceWorker.getRegistration('/sw.js');
    const keys = await (await caches.open('ffsb-shell-v1')).keys();
    const paths = keys.map((k) => new URL(k.url).pathname);
    return {
      lanUrl: !!urls && urls.includes('192.168.51.10:18790'),
      swActivated: reg?.active?.state === 'activated',
      controlled: !!navigator.serviceWorker.controller,
      html: paths.includes('/'),
      asset: paths.some((p) => p.startsWith('/assets/')),
      noApi: !paths.some((p) => p.startsWith('/api/')),
    };
  });
}

for (let rep = 0; rep < 60; rep++) test(`w9248: already-open tab and offline reload both show the connecting banner with a clickable new-tab LAN button #${rep}`, async ({ authed: page, browserName }) => {
  // w9962: let the service worker finish activating, claim this page and warm the app-shell cache BEFORE any route is set
  // and before the reload. A reload in the middle of activation is what made this flaky on Linux WebKit (CI run 50506618322,
  // 3 of 40): either the worker had activated and claimed just before the reload, and the reloaded page (whose navigation
  // Playwright WebKit's context.route takes before the worker sees it) was never controlled; or the reload landed during
  // activation and the worker stayed "activating" for the whole wait, holding the fetches that store '/' in the cache.
  await expect(async () => {
    const { lanUrl: _, ...sw } = await shellState(page);
    expect(sw).toEqual({ swActivated: true, controlled: true, html: true, asset: true, noApi: true });
  }).toPass({ timeout: 15_000 });

  const net = await withPortalUrls(page, { publicUrl: PUBLIC_URL, lanUrl: LAN_URL });
  // Simulate the LAN host answering when the user clicks the LAN button.
  await page.context().route(`${LAN_URL}/**`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>LAN Portal</title><h1>LAN Portal</h1>' }),
  );
  await page.reload();

  // The reloaded page stored the injected LAN URL, the shell cache still holds the HTML and assets and no API response, and
  // (where the reload goes through the worker) the worker controls the page. In Playwright WebKit on Linux the route can take
  // the reload's navigation before the worker sees it, leaving that page uncontrolled (it was in CI, macOS's was not); the
  // WebKit leg does not use the worker after this point (the offline-reload step below runs on Chromium only).
  await expect(async () => {
    const { controlled, ...rest } = await shellState(page);
    expect({ ...rest, controlled: browserName === 'webkit' || controlled }).toEqual({ lanUrl: true, swActivated: true, controlled: true, html: true, asset: true, noApi: true });
  }).toPass({ timeout: 15_000 });

  // Flush the IndexedDB pageCache so reload renders the cached shell immediately.
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
  });

  // 1) Already-open tab: block the portal host.
  await net.blockPortal();
  try {
    const bar = page.locator('.gbar', { hasText: /Connection lost|Connecting/ });
    await expect(bar).toBeVisible({ timeout: 10_000 });
    const link = bar.getByTestId('connection-alt-link');
    await expect(link).toBeVisible();
    await expect(link).toHaveText('Open LAN (192.168.51.10:18790)');
    await expect(link).toHaveAttribute('href', LAN_URL);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /\bnoopener\b/);
    await expectNoHorizontalOverflow(page);

    // Clicking the button opens the LAN URL in a new tab.
    if (process.env.W9248_STILLS_DIR) {
      const tag = browserName === 'webkit' ? 'mobile' : 'desktop';
      await page.screenshot({ path: `${process.env.W9248_STILLS_DIR}/${tag}-open-tab.png` });
      const box = await bar.boundingBox();
      if (box && tag === 'desktop') {
        await page.screenshot({
          path: `${process.env.W9248_STILLS_DIR}/desktop-banner-crop.png`,
          clip: { x: Math.max(0, box.x - 16), y: Math.max(0, box.y - 12), width: Math.min(1440 - Math.max(0, box.x - 16), box.width + 32), height: Math.min(200, box.height + 80) },
        });
      }
    }
    const popupPromise = page.context().waitForEvent('page');
    await link.click();
    const popup = await popupPromise;
    await popup.waitForLoadState('domcontentloaded');
    expect(popup.url()).toMatch(/^https:\/\/192\.168\.51\.10:18790\/?$/);
    await popup.close();

    // 2) Reload while the portal host is still blocked: SW serves cached shell and shows the banner + LAN button.
    // Playwright WebKit's context.route intercepts navigations before WebKit invokes the Service Worker's fetch handler,
    // so the blocked-reload step runs on Chromium (SW fetch fallback itself is also unit-tested in server/altUrl.test.ts).
    if (browserName !== 'webkit') {
      await page.reload({ waitUntil: 'domcontentloaded' });
      const reloadLink = page.getByTestId('connection-alt-link');
      await expect(reloadLink).toBeVisible({ timeout: 10_000 });
      await expect(reloadLink).toHaveText('Open LAN (192.168.51.10:18790)');
      await expect(reloadLink).toHaveAttribute('href', LAN_URL);
      await expect(reloadLink).toHaveAttribute('target', '_blank');
      await expect(reloadLink).toHaveAttribute('rel', /\bnoopener\b/);
      await expectNoHorizontalOverflow(page);
      if (process.env.W9248_STILLS_DIR) {
        await page.screenshot({ path: `${process.env.W9248_STILLS_DIR}/desktop-offline-reload.png` });
      }

      // Clicking the button after offline reload also opens the LAN URL in a new tab.
      const popup2Promise = page.context().waitForEvent('page');
      await reloadLink.click();
      const popup2 = await popup2Promise;
      await popup2.waitForLoadState('domcontentloaded');
      expect(popup2.url()).toMatch(/^https:\/\/192\.168\.51\.10:18790\/?$/);
      await popup2.close();
    }
  } finally {
    await net.unblockPortal();
    await page.context().unroute(`${LAN_URL}/**`);
  }
});

test('w9248: when viewed on the LAN address itself, the banner does not offer the LAN link (offers Tailscale instead)', async ({ authed: page }) => {
  const currentOrigin = new URL(page.url()).origin;
  const net = await withPortalUrls(page, { publicUrl: PUBLIC_URL, lanUrl: currentOrigin });
  await page.reload();

  await expect(async () => {
    const urls = await page.evaluate(() => localStorage.getItem('ffsb.portalUrls'));
    expect(urls).toContain(currentOrigin);
  }).toPass({ timeout: 10_000 });

  await net.blockPortal();
  try {
    const bar = page.locator('.gbar', { hasText: /Connection lost|Connecting/ });
    await expect(bar).toBeVisible({ timeout: 10_000 });
    const link = bar.getByTestId('connection-alt-link');
    await expect(link).toBeVisible();
    await expect(link).toHaveText('Open via Tailscale');
    await expect(link).toHaveAttribute('href', PUBLIC_URL);
    await expect(link).not.toHaveAttribute('href', currentOrigin);
  } finally {
    await net.unblockPortal();
  }
});
