// The master view (w8925, docs/master-view.md): one chat and one Waiting list across every project the person holds.
// Nothing new runs on a server for it: each project answers `GET <its base>/api/for-me` for the signed-in person (a cell's
// through the hub's proxy, under that person's own grant), and every write is that project's own route, sent as from its
// own page: the message to the person's own orchestrator there, a button's answer, an intake approve or decline.
import { useSyncExternalStore } from 'react';
import { hub, projectApi } from './base';
import type { ProjectTab } from './api';
import type { ForMe, ForMeCard, ForMeLine } from '../../shared/forMe';
import type { RouteAnswer } from '../../shared/masterRoute';

/** What the view holds of one project. */
export interface MasterProject {
  id: string;
  name: string;
  /** `/p/<id>` for a cell, '' for the hub's own project. */
  base: string;
  /** The tab's path, for "Open in <project>". */
  path: string;
  orchestrator: { id: string; status: string } | null;
  chat: ForMeLine[];
  cards: ForMeCard[];
  recent: string[];
  /** The last read failed: why, shown on that project's chip. */
  error?: string;
  loaded: boolean;
}

export interface MasterState {
  projects: MasterProject[];
}

/** Lines kept per project; older ones are in the project's own chat. */
const KEEP_LINES = 200;
const FAST_MS = 4000;
const SLOW_MS = 60_000;

let state: MasterState = { projects: [] };
const listeners = new Set<() => void>();
const emit = (next: MasterState) => {
  state = next;
  for (const l of listeners) l();
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const useMaster = <T>(pick: (s: MasterState) => T): T => useSyncExternalStore(subscribe, () => pick(state));

function patch(id: string, f: (p: MasterProject) => MasterProject) {
  emit({ projects: state.projects.map((p) => (p.id === id ? f(p) : p)) });
}

/** The tab bar's projects as the view's: a tab whose path is `/` is the hub's own. */
export function setProjects(tabs: readonly ProjectTab[]) {
  const old = new Map(state.projects.map((p) => [p.id, p]));
  const next = tabs.map((t): MasterProject => {
    const base = t.path === '/' ? '' : t.path.replace(/\/$/, '');
    const was = old.get(t.id);
    return was && was.base === base ? { ...was, name: t.name, path: t.path } : { id: t.id, name: t.name, base, path: t.path, orchestrator: null, chat: [], cards: [], recent: [], loaded: false };
  });
  if (next.length === state.projects.length && next.every((p, i) => p === state.projects[i])) return;
  emit({ projects: next });
}

class MasterHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(method: 'GET' | 'POST', url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    // Every write is JSON: the server refuses other content types (CSRF).
    headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(method === 'GET' ? 20_000 : 60_000),
  });
  const text = await res.text();
  let v: unknown;
  try {
    v = text ? JSON.parse(text) : {};
  } catch {
    v = { error: text.slice(0, 200) };
  }
  if (!res.ok) throw new MasterHttpError(res.status, (v as { error?: string })?.error ?? `HTTP ${res.status}`);
  return v as T;
}

const errorText = (e: unknown) => (e instanceof MasterHttpError && (e.status === 502 || e.status === 503 || e.status === 504) ? 'not running' : (e as Error)?.message || 'no answer');

/** Read one project's lines after the last one held, and its cards now. */
async function readOne(id: string) {
  const p = state.projects.find((x) => x.id === id);
  if (!p) return;
  const after = p.chat.at(-1)?.seq ?? 0;
  try {
    const r = await call<ForMe>('GET', projectApi(p.base, `/for-me?after=${after}`));
    patch(id, (q) => {
      // A new orchestrator starts its seqs again: its chat replaces the last one's.
      const fresh = q.orchestrator?.id !== r.orchestrator?.id;
      const have = new Set(fresh ? [] : q.chat.map((l) => l.seq));
      const chat = [...(fresh ? [] : q.chat), ...r.chat.filter((l) => !have.has(l.seq))].slice(-KEEP_LINES);
      return { ...q, orchestrator: r.orchestrator, chat, cards: r.cards, recent: r.recent, loaded: true, error: undefined };
    });
  } catch (e) {
    patch(id, (q) => ({ ...q, loaded: true, error: errorText(e) }));
  }
}

export const readAll = () => Promise.all(state.projects.map((p) => readOne(p.id)));
export const readProject = (id: string) => readOne(id);

/** Reads every project while the view is open: every 4 s while the page is seen, every minute while it is not. */
export function startPolling(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tick = async () => {
    await readAll();
    if (!stopped) timer = setTimeout(tick, document.visibilityState === 'visible' ? FAST_MS : SLOW_MS);
  };
  const onShow = () => {
    if (document.visibilityState !== 'visible' || stopped) return;
    clearTimeout(timer);
    void tick();
  };
  document.addEventListener('visibilitychange', onShow);
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onShow);
  };
}

/** The person's own orchestrator in a project, made on first use as opening its chat makes it. */
async function orchestratorOf(p: MasterProject): Promise<string> {
  if (p.orchestrator) return p.orchestrator.id;
  const o = await call<{ id: string; status: string }>('POST', projectApi(p.base, '/for-me/orchestrator'));
  patch(p.id, (q) => ({ ...q, orchestrator: o }));
  return o.id;
}

const project = (id: string) => {
  const p = state.projects.find((x) => x.id === id);
  if (!p) throw new Error(`no project ${id}`);
  return p;
};

/** The person's words, unchanged, to their own orchestrator in that project (its /message, as its own chat box sends). */
export async function sendTo(id: string, text: string, replyTo?: number, more: { images?: { mediaType: string; data: string }[]; clientId?: string; voice?: boolean } = {}): Promise<void> {
  const p = project(id);
  const sid = await orchestratorOf(p);
  // The project's own message route, as its chat's composer sends (images inline, the voice mark of w8923); one clientId per
  // project, so a message sent to two projects is two messages and a retry of either is taken once.
  const clientId = more.clientId ? `${more.clientId}:${id}` : crypto.randomUUID();
  await call('POST', projectApi(p.base, `/sessions/${encodeURIComponent(sid)}/message`), {
    text,
    clientId,
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(more.images?.length ? { images: more.images } : {}),
    ...(more.voice ? { voice: true } : {}),
  });
  void readOne(id);
}

/** A button of the orchestrator's own question (an ask card): its /answer, as a click in its chat. */
export async function answerAsk(id: string, sessionId: string, seq: number, choice: number): Promise<void> {
  const p = project(id);
  await call('POST', projectApi(p.base, `/sessions/${encodeURIComponent(sessionId)}/answer`), { seq, choice, clientId: crypto.randomUUID() });
  void readOne(id);
}

/** An intake request approved or declined in its project, as its own Waiting tab does. */
export async function decideIntake(id: string, workId: string, approve: boolean, note?: string): Promise<void> {
  const p = project(id);
  await call('POST', projectApi(p.base, `/work/${encodeURIComponent(workId)}/${approve ? 'approve' : 'decline'}`), approve ? {} : { note });
  void readOne(id);
}

/** Which of the person's projects a message is for (the hub's router, docs/master-view.md §3). */
export function routeMessage(text: string): Promise<RouteAnswer> {
  const recent = Object.fromEntries(state.projects.map((p) => [p.id, p.recent]));
  return call<RouteAnswer>('POST', hub('/api/master/route'), { text, recent });
}

// ---- open or closed: kept for this browser tab, so a reload comes back to it.

const OPEN_KEY = 'ffsb.master.open';
let open = (() => {
  try {
    return sessionStorage.getItem(OPEN_KEY) === '1';
  } catch {
    return false;
  }
})();
const openListeners = new Set<() => void>();
export function setMasterOpen(v: boolean) {
  if (v === open) return;
  open = v;
  try {
    if (v) sessionStorage.setItem(OPEN_KEY, '1');
    else sessionStorage.removeItem(OPEN_KEY);
  } catch {
    // Storage refused (a private window): open for this page only.
  }
  for (const l of openListeners) l();
}
export const useMasterOpen = () =>
  useSyncExternalStore(
    (fn) => {
      openListeners.add(fn);
      return () => openListeners.delete(fn);
    },
    () => open,
  );

// ---- w8937: the portal's own settings (the master settings), opened from the All projects view or a project's Settings.

let settingsOpen = false;
const settingsListeners = new Set<() => void>();
/** Open (or close) the portal's settings; opening them shows the All projects view under them, where they belong. */
export function setPortalSettingsOpen(v: boolean) {
  if (v) setMasterOpen(true);
  if (v === settingsOpen) return;
  settingsOpen = v;
  for (const l of settingsListeners) l();
}
export const usePortalSettingsOpen = () =>
  useSyncExternalStore(
    (fn) => {
      settingsListeners.add(fn);
      return () => settingsListeners.delete(fn);
    },
    () => settingsOpen,
  );
