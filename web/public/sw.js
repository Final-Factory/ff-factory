// FF Factory service worker: Web Push notifications (server/notify.ts) and minimal offline app-shell caching (w9248).
// Only the static HTML shell and static assets (/assets/*, icons, manifest) are cached so the page can load and offer
// the LAN fallback link when the Tailscale address is unreachable. API responses, WebSockets and private data are NEVER cached.

const SHELL_CACHE = 'ffsb-shell-v1';
const STATIC_SHELL_FILES = new Set(['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/voice-tap.js']);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) =>
  e.waitUntil(
    (async () => {
      if (typeof caches !== 'undefined') {
        const names = await caches.keys();
        await Promise.all(names.filter((n) => n.startsWith('ffsb-shell-') && n !== SHELL_CACHE).map((n) => caches.delete(n)));
      }
      await self.clients.claim();
    })(),
  ),
);

// w8913: the project page a notification belongs to, `/` (Final Factory's) or `/p/<id>/` (web/src/base.ts PAGE_PATH); any
// other value opens Final Factory's. A page's project is its path's `/p/<id>` ('' for Final Factory's).
const CELL_PATH = /^\/p\/([a-z0-9][a-z0-9-]{1,31})\//;
const pagePath = (p) => (typeof p === 'string' && (p === '/' || /^\/p\/[a-z0-9][a-z0-9-]{1,31}\/$/.test(p)) ? p : '/');
const baseOf = (pathname) => {
  const m = CELL_PATH.exec(pathname);
  return m ? `/p/${m[1]}` : '';
};

const isShellNav = (pathname) => pathname === '/' || pathname === '/index.html' || /^\/p\/[a-z0-9][a-z0-9-]{1,31}\/?$/.test(pathname);
const shellKey = (pathname) => (pathname === '/index.html' ? '/' : /^\/p\/[a-z0-9][a-z0-9-]{1,31}$/.test(pathname) ? `${pathname}/` : pathname);
const isHtml = (res) => (res.headers && typeof res.headers.get === 'function' ? (res.headers.get('content-type') || '').includes('text/html') : false);

async function matchShell(cache, key) {
  return (await cache.match(key)) || (key !== '/' ? await cache.match('/') : undefined);
}

async function networkFirstShell(req, key) {
  const cache = typeof caches !== 'undefined' ? await caches.open(SHELL_CACHE) : undefined;
  try {
    const res = await fetch(req);
    if (cache && res && res.ok && isHtml(res)) {
      void cache.put(key, res.clone()).catch(() => {});
    }
    if (cache && res && (res.status === 502 || res.status === 503 || res.status === 504)) {
      const hit = await matchShell(cache, key);
      if (hit) return hit;
    }
    return res;
  } catch (err) {
    if (cache) {
      const hit = await matchShell(cache, key);
      if (hit) return hit;
    }
    throw err;
  }
}

async function cacheFirstAsset(req) {
  const cache = typeof caches !== 'undefined' ? await caches.open(SHELL_CACHE) : undefined;
  if (cache) {
    const hit = await cache.match(req);
    if (hit) return hit;
  }
  const res = await fetch(req);
  if (cache && res && res.ok) {
    void cache.put(req, res.clone()).catch(() => {});
  }
  return res;
}

async function networkFirstStatic(req) {
  const cache = typeof caches !== 'undefined' ? await caches.open(SHELL_CACHE) : undefined;
  try {
    const res = await fetch(req);
    if (cache && res && res.ok) {
      void cache.put(req, res.clone()).catch(() => {});
    }
    return res;
  } catch (err) {
    if (cache) {
      const hit = await cache.match(req);
      if (hit) return hit;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  // Never intercept or cache API calls, WebSockets, live streams, login or internal endpoints.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws') || url.pathname.startsWith('/live/') || url.pathname.startsWith('/internal/') || url.pathname === '/mcp') {
    return;
  }
  if (req.mode === 'navigate' && isShellNav(url.pathname)) {
    event.respondWith(networkFirstShell(req, shellKey(url.pathname)));
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirstAsset(req));
    return;
  }
  if (STATIC_SHELL_FILES.has(url.pathname)) {
    event.respondWith(networkFirstStatic(req));
  }
});

// "Turn off" on this device (web/src/notify.ts) leaves this flag in the Cache API, the one store a worker and the page
// share; the push service should have no subscription left, but a push that still arrives is dropped here.
async function turnedOff() {
  try {
    return !!(await (await caches.open('ffsb-device')).match('/__notify-off'));
  } catch {
    return false;
  }
}

self.addEventListener('push', (event) => {
  let n = {};
  try {
    n = event.data ? event.data.json() : {};
  } catch {
    n = { title: 'FF Factory', body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    (async () => {
      if (await turnedOff()) {
        // The browser still holds a subscription the person turned off: end it, so the push service stops sending.
        const sub = await self.registration.pushManager.getSubscription();
        if (sub) await sub.unsubscribe();
        return;
      }
      // Someone is looking at the app right now: the page itself shows what changed.
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (wins.some((w) => w.focused && w.visibilityState === 'visible') && n.tag !== 'test') return;
      await self.registration.showNotification(n.title || 'FF Factory', {
        body: n.body || '',
        tag: n.tag,
        renotify: !!n.tag,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        data: { url: n.url || '#/', path: pagePath(n.path) },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Only an in-app link (starting with #) is followed, on the dashboard's own origin; anything else opens the root (w5537).
  const url = event.notification.data && event.notification.data.url;
  const hash = typeof url === 'string' && url.startsWith('#') ? url : '#/';
  const path = pagePath(event.notification.data && event.notification.data.path);
  const target = new URL(path + hash, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of wins) {
        const at = new URL(w.url);
        // w8913: a window of the notification's own project; another project's page is left as it is.
        if (at.origin === self.location.origin && baseOf(at.pathname) === baseOf(path)) {
          await w.focus();
          w.postMessage({ type: 'navigate', hash });
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
