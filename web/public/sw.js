// FF Factory service worker: Web Push notifications (server/notify.ts). No offline caching: the app
// is live data over a WebSocket, and a stale cached shell would only confuse.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// w8913: the project page a notification belongs to, `/` (Final Factory's) or `/p/<id>/` (web/src/base.ts PAGE_PATH); any
// other value opens Final Factory's. A page's project is its path's `/p/<id>` ('' for Final Factory's).
const CELL_PATH = /^\/p\/([a-z0-9][a-z0-9-]{1,31})\//;
const pagePath = (p) => (typeof p === 'string' && (p === '/' || /^\/p\/[a-z0-9][a-z0-9-]{1,31}\/$/.test(p)) ? p : '/');
const baseOf = (pathname) => {
  const m = CELL_PATH.exec(pathname);
  return m ? `/p/${m[1]}` : '';
};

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
