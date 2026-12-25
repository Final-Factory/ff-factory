// The built web UI (web/dist). The bundles under /assets/ carry a content hash in their names, so they are
// cached for good; index.html names them and must be fetched fresh, or a browser keeps an old UI after a
// deploy. A page also stays open for days, so the page learns the build it was served (a <meta> tag in
// index.html) and the build the server holds now (webBuild, in /api/health and the app state), and reloads
// when they differ (web/src/freshness.ts).
import type http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acceptsGzip, gzippedFile } from './compress.ts';
import { fileKey } from './fileStamps.ts';
import { BUILD_META } from '../shared/freshness.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

export const IMMUTABLE = 'public, max-age=31536000, immutable';
/** Kept, but asked about again before each use: an unchanged file costs a 304. */
export const REVALIDATE = 'no-cache';

const builds = new Map<string, { of: string; html: string; build: string }>();

/** index.html as built, and its build id (a hash of it: it names every hashed bundle); re-read when the file changes. */
function readIndex(webDir: string): { html: string; build: string } | undefined {
  const file = path.join(webDir, 'index.html');
  const of = fileKey(file);
  if (of === 'missing') return undefined;
  const hit = builds.get(file);
  if (hit && hit.of === of) return hit;
  let html: string;
  try {
    html = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined; // gone since the last look: a build is replacing it
  }
  const entry = { of, html, build: crypto.createHash('sha256').update(html).digest('hex').slice(0, 12) };
  builds.set(file, entry);
  return entry;
}

/** The web UI build in `webDir` now; undefined while it is not built. A rebuild shows without a restart. */
export function webBuild(webDir: string): string | undefined {
  return readIndex(webDir)?.build;
}

/** index.html with the build it is named in a <meta> tag, which the page reads at start. */
export function withBuildMeta(html: string, build: string): string {
  return html.replace(/<head>/i, (h) => `${h}\n    <meta name="${BUILD_META}" content="${build}" />`);
}

/**
 * The install's own name for the page and the PWA (w15): unset on Final Factory's install, which serves the build's
 * "FF Factory" as it is; on another install `title` ("Ryding Factory for Lens Scout") names the page and the installed
 * app, `short` (the project, "Lens Scout") its Home Screen label.
 */
export interface WebBrand {
  title: string;
  short: string;
}

const escapeHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** index.html with this install's name in its <title> and Home Screen title (w15). */
export function withBrand(html: string, brand: WebBrand | undefined): string {
  if (!brand) return html;
  return html
    .replace(/<title>[^<]*<\/title>/i, `<title>${escapeHtml(brand.title)}</title>`)
    .replace(/(<meta name="apple-mobile-web-app-title" content=")[^"]*(")/i, (_m, a: string, b: string) => `${a}${escapeHtml(brand.short)}${b}`);
}

/** The PWA manifest with this install's name (w15). */
export function brandedManifest(json: string, brand: WebBrand): string {
  const m = JSON.parse(json) as Record<string, unknown>;
  m.name = brand.title;
  m.short_name = brand.short;
  if (typeof m.description === 'string') m.description = `The control room for ${brand.short}'s agents: sandboxes, machines and standing agents.`;
  return JSON.stringify(m, null, 2);
}

/** w8913: the service worker (web/public/sw.js), at the root so its scope is every project's page. */
const SW_PATH = '/sw.js';
/** w8913: every script the app page runs: the hub's hashed bundles, the voice tap's AudioWorklet and the service worker. */
const SCRIPT_PATHS = ['/assets/', '/voice-tap.js', SW_PATH];

/**
 * The app page's Content-Security-Policy (w5518, finding 12 of the w5452 audit): scripts only from this origin, so markup an
 * agent's text or a diagram slips into the page cannot run script; no plug-ins; no framing (clickjacking). What the built app
 * needs, from web/dist and web/src: its hashed bundles and sw.js ('self'); styles inline as well (React's style attributes,
 * Mermaid's <style> inside the SVG it draws); stills and clips from /api/image and the review folders ('self'), a data: still
 * in a message, and blob: previews of a file before it is sent (PendingFiles.tsx); the page socket and /live/ on this host.
 * A remote image in agent text no longer loads (img-src has no remote origin). The voice tap's AudioWorklet is a file of its
 * own (web/public/voice-tap.js), so script-src needs no blob:. `host` (the request's Host) names the socket's origin
 * outright as well as 'self', for browsers that do not match ws: and wss: to 'self'; an odd Host is left out.
 *
 * w8913 (S2b, docs/multi-project.md §8): one origin serves every project's page, and each cell's own routes sit under it
 * (`/p/<id>/...`, proxied by the hub). Scripts and the worker are named by path instead of 'self', so nothing a cell
 * serves can run as script in any project's page: only the hub's bundles (/assets/), the voice tap and the service
 * worker. 'self' takes no path, so they are named on the request's Host; an odd Host keeps 'self'.
 */
export function appCsp(host?: string): string {
  const okHost = !!host && /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?$/.test(host);
  return [
    "default-src 'self'",
    `script-src ${okHost ? SCRIPT_PATHS.map((p) => `${host}${p}`).join(' ') : "'self'"}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src 'self'${okHost ? ` wss://${host} ws://${host}` : ''}`,
    "font-src 'self' data:",
    `worker-src ${okHost ? `${host}${SW_PATH}` : "'self'"}`,
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function etagMatches(header: string | undefined, etag: string): boolean {
  return !!header && header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

/** Whether `file` is `dir` or inside it: a folder beside `dir` whose name starts with `dir`'s is outside (w8916). */
export const insideDir = (dir: string, file: string): boolean => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** Serves a file of the built web UI; any other path is the app (index.html), except a missing bundle. */
export async function serveStatic(webDir: string, req: http.IncomingMessage, url: URL, res: http.ServerResponse, brand?: WebBrand) {
  let file: string;
  try {
    file = path.normalize(path.join(webDir, decodeURIComponent(url.pathname)));
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain' });
    return res.end('bad request');
  }
  if (!insideDir(path.normalize(webDir), file)) {
    res.writeHead(403, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'forbidden' }));
  }
  // w11167: looked at off the event loop: every page load comes here, and a slow disk under the app folder held the whole portal
  const st = await fs.promises.stat(file).catch(() => undefined);
  const missing = !st || st.isDirectory();
  // A page from an older build asking for one of its bundles that a rebuild removed: index.html in its place
  // would fail as a script with a MIME error, which the page cannot tell from a network error.
  if (missing && url.pathname.startsWith('/assets/')) {
    res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    return res.end('not found');
  }
  if (missing || file === path.join(webDir, 'index.html')) return serveIndex(webDir, req, res, brand);
  if (brand && path.extname(file) === '.webmanifest') {
    const body = Buffer.from(brandedManifest(await fs.promises.readFile(file, 'utf8'), brand));
    res.writeHead(200, { 'content-type': TYPES['.webmanifest'], 'cache-control': REVALIDATE, 'content-length': body.length });
    return res.end(body);
  }
  const headers = {
    'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': file.includes(`${path.sep}assets${path.sep}`) ? IMMUTABLE : REVALIDATE,
  };
  // The bundle and styles gzipped (made once per build, server/compress.ts).
  const gz = acceptsGzip(req.headers['accept-encoding']) ? await gzippedFile(file, st) : undefined;
  if (gz) {
    res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'Accept-Encoding', 'content-length': gz.length });
    return res.end(gz);
  }
  res.writeHead(200, headers);
  fs.createReadStream(file)
    .on('error', () => res.destroy())
    .pipe(res);
}

/**
 * w8913 (S2b): a project's page at `/p/<id>/...`: the hub's own index.html, named for the project. `tag` (what the brand
 * was made from) gives it an ETag of its own, so a copy the browser kept under another name is not taken for it.
 */
export function servePage(webDir: string, req: http.IncomingMessage, res: http.ServerResponse, brand: WebBrand | undefined, tag: string) {
  serveIndex(webDir, req, res, brand, tag);
}

function serveIndex(webDir: string, req: http.IncomingMessage, res: http.ServerResponse, brand?: WebBrand, tag?: string) {
  const index = readIndex(webDir);
  if (!index) {
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    return res.end('Web UI not built. Run: npm run build');
  }
  const etag = tag ? `"${index.build}-${crypto.createHash('sha256').update(tag).digest('hex').slice(0, 8)}"` : `"${index.build}"`;
  const headers = { 'content-type': TYPES['.html'], 'cache-control': REVALIDATE, etag, 'content-security-policy': appCsp(req.headers.host), 'x-content-type-options': 'nosniff' };
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const body = Buffer.from(withBrand(withBuildMeta(index.html, index.build), brand));
  res.writeHead(200, { ...headers, 'content-length': body.length });
  res.end(body);
}
