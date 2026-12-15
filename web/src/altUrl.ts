// Alternate portal URL persistence and offline app-shell warming (w9248).
// Authenticated sessions persist { publicUrl, lanUrl } in localStorage (cleared on sign-out) so both an already-open
// tab and an offline reload (even without IndexedDB pageCache) can offer the clickable LAN button.
import { pickAltPortalLink, PORTAL_URLS_KEY, readStoredPortalUrls, serializePortalUrls, type AltPortalLink, type PortalUrls } from '../../shared/altUrl';
import { PAGE_PATH } from './base';

const SHELL_CACHE = 'ffsb-shell-v1';

let cachedUrls: PortalUrls | undefined;
let loadedFromStorage = false;

function storedUrls(): PortalUrls | undefined {
  if (loadedFromStorage) return cachedUrls;
  loadedFromStorage = true;
  try {
    cachedUrls = readStoredPortalUrls(localStorage.getItem(PORTAL_URLS_KEY));
  } catch {
    cachedUrls = undefined;
  }
  return cachedUrls;
}

/** Remember the portal's public/LAN URLs from an authenticated AppState.config. */
export function rememberPortalUrls(cfg: PortalUrls | undefined) {
  const serialized = serializePortalUrls(cfg);
  cachedUrls = readStoredPortalUrls(serialized);
  loadedFromStorage = true;
  try {
    if (serialized) localStorage.setItem(PORTAL_URLS_KEY, serialized);
    else localStorage.removeItem(PORTAL_URLS_KEY);
  } catch {
    // Storage refused (e.g. private browsing): in-memory copy still works for this tab.
  }
}

/** Clear remembered portal URLs on sign-out or 401 so logged-out visitors never see them offline. */
export function forgetPortalUrls() {
  cachedUrls = undefined;
  loadedFromStorage = true;
  try {
    localStorage.removeItem(PORTAL_URLS_KEY);
  } catch {
    // ignore
  }
}

/** Pick the alternate portal link (LAN when on Tailscale/public, or Tailscale when on LAN) for the current origin. */
export function altPortalLink(cfg?: PortalUrls): AltPortalLink | undefined {
  const urls = cfg && (cfg.lanUrl || cfg.publicUrl) ? cfg : storedUrls();
  return pickAltPortalLink(urls, location.origin);
}

let shellWarmed = false;

/**
 * Pre-warm the service worker's static app-shell cache on first authenticated load so an immediate offline reload
 * works even before the service worker has intercepted a navigation. Never caches API responses or private data.
 */
export async function warmOfflineShell() {
  if (shellWarmed) return;
  if (typeof caches === 'undefined' || !('serviceWorker' in navigator)) return;
  shellWarmed = true;
  try {
    const cache = await caches.open(SHELL_CACHE);
    const origin = location.origin;
    const assets = new Set<string>();
    for (const el of document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>('script[src], link[rel="stylesheet"][href], link[rel="modulepreload"][href]')) {
      const raw = 'src' in el ? el.src : el.href;
      if (!raw) continue;
      try {
        const u = new URL(raw, origin);
        if (u.origin === origin && u.pathname.startsWith('/assets/')) assets.add(u.pathname);
      } catch {
        // ignore malformed
      }
    }
    const navKey = PAGE_PATH || '/';
    // Cache current HTML shell (and root '/' if on a project path) plus current hashed assets.
    const toFetch = [navKey, ...assets, '/manifest.webmanifest', '/icon-192.png'];
    await Promise.all(
      toFetch.map(async (p) => {
        try {
          if (p.startsWith('/assets/') && (await cache.match(p))) return;
          const res = await fetch(p, { credentials: 'same-origin' });
          if (!res.ok) return;
          if (p === navKey && !(res.headers.get('content-type') || '').includes('text/html')) return;
          await cache.put(p, res);
        } catch {
          // Offline or blocked: ignore; SW fetch handler will populate on next online load.
        }
      }),
    );
    // Prune stale /assets/* entries from older builds so cache size stays bounded.
    if (assets.size > 0) {
      const keys = await cache.keys();
      await Promise.all(
        keys.map(async (k) => {
          try {
            const u = new URL(k.url);
            if (u.pathname.startsWith('/assets/') && !assets.has(u.pathname)) await cache.delete(k);
          } catch {
            // ignore
          }
        }),
      );
    }
  } catch {
    // Cache API unavailable or blocked (e.g. perf bench with serviceWorkers: 'block').
  }
}
