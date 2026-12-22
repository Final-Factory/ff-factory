// The page's project (w8913, docs/multi-project.md §8 and §4.9). One origin serves every project: Final Factory's page is
// `/`, a cell's is `/p/<id>/`, the same app from the hub's /assets/. The page takes its base from location.pathname, and
// every URL it builds and every key it stores goes through here. A tab switch (w8913, "seamless") moves the page to
// another project without a reload: setBase() changes BASE, PROJECT and PAGE_PATH, live bindings every importer reads
// at call time, so nothing may copy them into a module-level constant:
//   at('/api/state')    the page's own project: `/api/state` on Final Factory, `/p/wingman/api/state` in Wingman's tab;
//   hub('/api/me')      the hub's own routes, the same in every tab: logins, the tab bar, the People page, devices, push
//                       and the hub's build (HUB_PATHS; server/webBase.test.ts fails on any other absolute one);
//   storeKey('last')    a stored key: unchanged on Final Factory, `last@wingman` in Wingman's tab (F9).

/** A project id, as server/auth.ts PROJECT_ID. */
const ID = '[a-z0-9][a-z0-9-]{1,31}';
const CELL_PATH = new RegExp(`^/p/(${ID})/`);

/** The base of a page at `pathname`: `/p/<id>` for a cell's page, '' for Final Factory's. */
export function baseOf(pathname: string): string {
  const m = CELL_PATH.exec(pathname);
  return m ? `/p/${m[1]}` : '';
}

/** This page's base ('' on Final Factory's page, where every URL and key is as it always was). */
export let BASE = typeof location === 'undefined' ? '' : baseOf(location.pathname);
/** This page's project id when it is a cell's ('' on Final Factory's page). */
export let PROJECT = BASE.slice(3);
/** The path of this page itself (what a notification click opens): `/` or `/p/<id>/`. */
export let PAGE_PATH = `${BASE}/`;

const baseListeners = new Set<() => void>();
/**
 * w8913: the page now shows the project at `pathname` (a tab switch, or the browser's back and forward). True when that
 * moved it. Listeners run after the new base is set: a module that keeps something of one project drops it here.
 */
export function setBase(pathname: string): boolean {
  const next = baseOf(pathname);
  if (next === BASE) return false;
  BASE = next;
  PROJECT = BASE.slice(3);
  PAGE_PATH = `${BASE}/`;
  for (const l of baseListeners) l();
  return true;
}
/** Called after every setBase() that moved the page; returns the unsubscribe. */
export function onBaseChange(fn: () => void): () => void {
  baseListeners.add(fn);
  return () => baseListeners.delete(fn);
}

/** A URL of this page's project. */
export const at = (path: string): string => BASE + path;

/**
 * The hub's own routes, which every tab calls at the root. Only these may be passed to hub() (server/webBase.test.ts):
 * logins and the hub's identity (auth.ts is the hub's, §4.8), the tab bar (`/api/projects`), the admin's People page,
 * device approval, push (one subscription, the hub's: F8), and /api/health, whose webBuild is the build of the page the
 * hub served (web/src/freshness.ts), not a cell's; and voice (w8993): the hub's Whisper (BEAST's GPU, else its own) on
 * every tab, since a cell has none and would answer "unavailable" (server/hubVoice.ts).
 */
export const HUB_PATHS = ['/api/login', '/api/logout', '/api/me', '/api/projects', '/api/master/', '/api/admin/', '/api/devices', '/api/push', '/api/health', '/api/voice'] as const;

/** A path (query and all) that is one of the hub's own (HUB_PATHS), not a project's. */
export function isHubPath(path: string): boolean {
  const p = path.split('?')[0];
  return HUB_PATHS.some((h) => (h.endsWith('/') ? p.startsWith(h) : p === h || p.startsWith(`${h}/`)));
}

/**
 * w8925: a URL of another project's API, for the master view (docs/master-view.md), which reads and answers every project
 * the person holds from one page: `projectBase` is '' for the hub's own project or `/p/<id>` for a cell, `path` the part
 * after `/api` (`/for-me`).
 */
export const projectApi = (projectBase: string, path: string): string => `${projectBase}/api${path}`;

/** A URL of the hub's own (HUB_PATHS), the same from every project's page. */
export const hub = (path: string): string => path;

/**
 * w8937: a route both the hub and a cell serve for themselves (the vault): the hub's own from the portal's settings
 * (`where` 'hub', the All projects view's Settings), else this page's project's. Paths: VAULT_PATHS.
 */
export const atOrHub = (where: 'hub' | 'page', path: string): string => (where === 'hub' ? hub(path) : at(path));

/** The routes atOrHub() takes (server/webBase.test.ts): the vault's, served by the hub and by every cell for itself. */
export const SHARED_PATHS = ['/api/vault', '/api/github/recheck', '/api/machines/'] as const;

/** A socket URL of this page's project (`/ws`, `/live/<id>`). */
export const socketUrl = (path: string): string => `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${at(path)}`;

/**
 * A key this page stores (IndexedDB, localStorage, sessionStorage) for its project. Final Factory's are unchanged, so
 * nobody loses a draft or the saved copy on deploy; a cell's carry `@<id>` right after the name: `ffsb.kept@wingman.`.
 */
export const storeKey = (name: string, project: string = PROJECT): string => (project ? `${name}@${project}` : name);

/** The project a stored key belongs to (its `@<id>`), or undefined for one of Final Factory's or not this page's. */
export function keyProject(key: string, names: readonly string[]): string | undefined {
  for (const n of names) {
    if (!key.startsWith(`${n}@`)) continue;
    const m = new RegExp(`^(${ID})(?:[.:]|$)`).exec(key.slice(n.length + 1));
    if (m) return m[1];
  }
  return undefined;
}

/** The names storeKey() scopes in storage (each a whole key or the prefix before a key's own part). */
export const SCOPED_NAMES = ['ffsb.kept', 'ffsb.draft', 'ffsb.meters'] as const;
