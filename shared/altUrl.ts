// Alternate portal URLs (w9248): when the Tailscale/public address cannot connect, offer a clickable link to the
// LAN address (and vice versa when viewing on the LAN address). Pure logic shared between tests and the web UI.

export interface PortalUrls {
  publicUrl?: string;
  lanUrl?: string;
}

export interface AltPortalLink {
  kind: 'lan' | 'public';
  /** Normalized base URL (origin, no trailing slash), e.g. "https://192.168.51.10:18790". */
  url: string;
  /** Host[:port] shown to the user, e.g. "192.168.51.10:18790". */
  host: string;
  /** Short button label, e.g. "Open LAN". */
  label: string;
}

export const PORTAL_URLS_KEY = 'ffsb.portalUrls';

/** Parse an http(s) base URL to its origin and host, or undefined if missing/invalid. */
export function parseBaseUrl(raw: unknown): { origin: string; host: string; hostname: string } | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return { origin: u.origin, host: u.host, hostname: u.hostname.toLowerCase() };
  } catch {
    return undefined;
  }
}

/**
 * Pick the alternate portal address to offer when the current origin cannot connect:
 * - On the Tailscale/public origin (or any origin other than lanUrl): offer lanUrl.
 * - On the LAN origin itself: never offer lanUrl; offer publicUrl if configured and different.
 */
export function pickAltPortalLink(urls: PortalUrls | undefined, currentOrigin: string): AltPortalLink | undefined {
  if (!urls) return undefined;
  const cur = parseBaseUrl(currentOrigin)?.origin.toLowerCase();
  const lan = parseBaseUrl(urls.lanUrl);
  const pub = parseBaseUrl(urls.publicUrl);
  if (lan && (!cur || lan.origin.toLowerCase() !== cur)) {
    return {
      kind: 'lan',
      url: lan.origin,
      host: lan.host,
      label: `Open LAN (${lan.host})`,
    };
  }
  if (pub && (!cur || pub.origin.toLowerCase() !== cur)) {
    const isTs = pub.hostname.endsWith('.ts.net');
    return {
      kind: 'public',
      url: pub.origin,
      host: pub.host,
      label: isTs ? 'Open via Tailscale' : `Open ${pub.host}`,
    };
  }
  return undefined;
}

export function serializePortalUrls(urls: PortalUrls | undefined): string | null {
  const lan = parseBaseUrl(urls?.lanUrl)?.origin;
  const pub = parseBaseUrl(urls?.publicUrl)?.origin;
  if (!lan && !pub) return null;
  return JSON.stringify({ ...(pub ? { publicUrl: pub } : {}), ...(lan ? { lanUrl: lan } : {}) });
}

export function readStoredPortalUrls(raw: string | null): PortalUrls | undefined {
  if (!raw) return undefined;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const lanUrl = parseBaseUrl(o.lanUrl)?.origin;
    const publicUrl = parseBaseUrl(o.publicUrl)?.origin;
    if (!lanUrl && !publicUrl) return undefined;
    return { ...(publicUrl ? { publicUrl } : {}), ...(lanUrl ? { lanUrl } : {}) };
  } catch {
    return undefined;
  }
}
