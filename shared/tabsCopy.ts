// The tab bar's saved copy (w8938). The page drew first and asked the hub for its tabs after (GET /api/projects, once
// the first state said who is signed in), so on every load the bar arrived one round trip after the page and pushed it
// down by its own height, and a reload on All projects showed a project's page first. Measured on the e2e fixture, 7
// reloads each: the bar 29 ms (desktop Chromium) and 46 ms (iPhone WebKit) after the page, the page moved 38 px each time.
//
// Now the browser keeps the last answer (localStorage, one key for the whole portal: the bar is the same in every
// project's tab) and the page draws the bar with its first paint; the hub's answer still follows and corrects it. The
// copy is only what the bar draws. It gives no access: the server checks every grant on every request, and a tab the
// copy still lists for a project since taken away opens the page that says so.
//
// Whose it is: the hub's answer names the login it answered (`user`), the record is kept under that name and read only
// when the page's own state names the same login (UserInfo.userId, the login name in the hub and in every cell). It is
// removed with the login (a sign-out, or a session the server no longer knows), and an answer asked for under an
// earlier login is dropped when it lands late, so the next person at this browser never sees it.

export const TABS_COPY_V = 1;
/** localStorage; no project in the key (web/src/base.ts SCOPED_NAMES): one bar for every project's page. */
export const TABS_COPY_KEY = 'ffsb.tabs';

/** A tab as the bar draws it (web/src/api.ts ProjectTab). */
export interface TabCopy {
  id: string;
  name: string;
  role: 'owner' | 'member';
  path: string;
  waiting?: number;
  /** w8987: the hub has no way to its cell now (server/projects.ts ProjectTab.down). */
  down?: boolean;
}

export interface TabsCopy {
  projects: TabCopy[];
  admin: boolean;
  portal: boolean;
}

/** A project id, as server/auth.ts PROJECT_ID. */
const ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
/** More tabs than any portal has: a record beyond it is not one this page wrote. */
const MAX_TABS = 200;
const MAX_NAME = 200;

/** What the page stores once the hub answered: its tabs, under the login the hub says it answered. */
export function tabsCopy(user: string, tabs: TabsCopy): string {
  return JSON.stringify({ v: TABS_COPY_V, user, projects: tabs.projects.map(tabOf), admin: !!tabs.admin, portal: !!tabs.portal });
}

function tabOf(t: TabCopy): TabCopy {
  return { id: t.id, name: t.name, role: t.role, path: t.path, ...(t.waiting ? { waiting: t.waiting } : {}), ...(t.down ? { down: true } : {}) };
}

/**
 * The stored copy read back for `user`, or undefined when it is not one the bar can draw: another person's, another
 * version's, not JSON, or any tab that is not a tab (a path that is not `/` or its own `/p/<id>/`, so a stored record
 * can never point a tab anywhere else). All or nothing: half a bar is worse than the round trip.
 */
export function readTabsCopy(raw: string | null | undefined, user: string | undefined): TabsCopy | undefined {
  if (!raw || !user) return undefined;
  let r: unknown;
  try {
    r = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!r || typeof r !== 'object') return undefined;
  const c = r as { v?: unknown; user?: unknown; projects?: unknown; admin?: unknown; portal?: unknown };
  if (c.v !== TABS_COPY_V || c.user !== user || !Array.isArray(c.projects) || c.projects.length > MAX_TABS) return undefined;
  if (typeof c.admin !== 'boolean' || typeof c.portal !== 'boolean') return undefined;
  const projects: TabCopy[] = [];
  const seen = new Set<string>();
  for (const p of c.projects as unknown[]) {
    const t = readTab(p);
    // One tab per project, and one page per tab: two tabs on `/` would both be lit.
    if (!t || seen.has(t.id) || seen.has(t.path)) return undefined;
    seen.add(t.id);
    seen.add(t.path);
    projects.push(t);
  }
  return { projects, admin: c.admin, portal: c.portal };
}

function readTab(p: unknown): TabCopy | undefined {
  if (!p || typeof p !== 'object') return undefined;
  const t = p as { id?: unknown; name?: unknown; role?: unknown; path?: unknown; waiting?: unknown; down?: unknown };
  if (typeof t.id !== 'string' || !ID.test(t.id)) return undefined;
  if (typeof t.name !== 'string' || !t.name || t.name.length > MAX_NAME) return undefined;
  if (t.role !== 'owner' && t.role !== 'member') return undefined;
  if (t.path !== '/' && t.path !== `/p/${t.id}/`) return undefined;
  if (t.waiting !== undefined && (typeof t.waiting !== 'number' || !Number.isInteger(t.waiting) || t.waiting < 0)) return undefined;
  if (t.down !== undefined && typeof t.down !== 'boolean') return undefined;
  return { id: t.id, name: t.name, role: t.role, path: t.path, ...(t.waiting ? { waiting: t.waiting } : {}), ...(t.down ? { down: true } : {}) };
}
