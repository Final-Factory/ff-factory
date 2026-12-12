// The master view (w8925, docs/master-view.md): one chat and one Waiting list across every project the person holds.
// Nothing new runs on a server for it: each project answers `GET <its base>/api/for-me` for the signed-in person (a cell's
// through the hub's proxy, under that person's own grant), and every write is that project's own route, sent as from its
// own page: the message to the person's own orchestrator there, a button's answer, an intake approve or decline.
import { useSyncExternalStore } from 'react';
import { hub, projectApi } from './base';
import type { ProjectTab } from './api';
import type { ForMe, ForMeAnswer, ForMeCard, ForMeDecided, ForMeLine } from '../../shared/forMe';
import { FIRST_READ_CAP_MS, atWork, failedRead, legFor, mergeRead, opensAtLoad, readPace, settle, type PendingSend } from '../../shared/masterChat';
import { PORTAL_ENTRY, PORTAL_ENTRY_NAME, type RouteAnswer } from '../../shared/masterRoute';

/** What the view holds of one project. */
export interface MasterProject {
  id: string;
  name: string;
  /** `/p/<id>` for a cell, '' for the hub's own project. */
  base: string;
  /** The tab's path, for "Open in <project>". */
  path: string;
  /**
   * w8945 (docs/multi-project.md §8.1 H3): the portal's own entry, "FF Factory", for a portal owner: the hub's portal
   * ledger and the person's portal orchestrator there (`?ledger=portal` on its reads), not a project.
   */
  ledger?: 'portal';
  orchestrator: { id: string; status: string } | null;
  chat: ForMeLine[];
  cards: ForMeCard[];
  recent: string[];
  /** w9012: the permission answers its last read named (ForMe.answered), for an answered notice's words. */
  answered?: ForMeAnswer[];
  /** w9012: the delegation requests decided lately (ForMe.decided). */
  decided?: ForMeDecided[];
  /** The last read failed: why, shown on that project's chip. */
  error?: string;
  loaded: boolean;
  /** w8987: the hub has no way to it (ProjectTab.down): it is not read, so a stopped project logs no failed load. */
  down?: boolean;
}

export interface MasterState {
  projects: MasterProject[];
  /** The person's messages on their way (shared/masterChat.ts), oldest first: shown until their project's chat shows them. */
  pending: readonly PendingSend[];
  /**
   * When the first-read cap passed (w8980, shared/masterChat.ts FIRST_READ_CAP_MS), and the projects not read by then or
   * added after it: their lines and cards land after what is shown. Held in this page only, never on the device.
   */
  capAt?: string;
  late: readonly string[];
}

/** Lines kept per project; older ones are in the project's own chat. */
const KEEP_LINES = 200;
const FAST_MS = 4000;
const SLOW_MS = 60_000;
/** How long a project is read at the quick pace after the person wrote to it (its orchestrator at work keeps it there). */
const HOT_FOR_MS = 20_000;
/** How long after the person last touched the page they count as there. */
const THERE_FOR_MS = 180_000;

let state: MasterState = { projects: [], pending: [], late: [] };
const listeners = new Set<() => void>();
const emit = (next: Partial<MasterState>) => {
  state = { ...state, ...next };
  if (state.capAt) {
    const out = state.projects.filter((p) => !p.loaded && !state.late.includes(p.id)).map((p) => p.id);
    if (out.length) state = { ...state, late: [...state.late, ...out] };
  }
  for (const l of listeners) l();
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const useMaster = <T>(pick: (s: MasterState) => T): T => useSyncExternalStore(subscribe, () => pick(state));

/** Changes one project; `f` answering the project itself changes nothing, and nobody is told (w8938). */
function patch(id: string, f: (p: MasterProject) => MasterProject) {
  const was = state.projects.find((p) => p.id === id);
  if (!was) return;
  const next = f(was);
  if (next === was) return;
  const projects = state.projects.map((p) => (p === was ? next : p));
  // A message on its way leaves the list in the same step its line arrives, so it is never shown twice or not at all.
  emit({ projects, pending: settle(state.pending, (pid) => projects.find((p) => p.id === pid)) });
}

/**
 * The tab bar's projects as the view's: a tab whose path is `/` is the hub's own. w8945: a portal owner (`portal`) has the
 * portal's own entry too, last, at the hub.
 */
export function setProjects(tabs: readonly ProjectTab[], portal = false) {
  const old = new Map(state.projects.map((p) => [p.id, p]));
  const next = tabs.map((t): MasterProject => {
    const base = t.path === '/' ? '' : t.path.replace(/\/$/, '');
    const was = old.get(t.id);
    const down = !!t.down;
    if (was && was.base === base && was.name === t.name && was.path === t.path && !!was.down === down) return was;
    return was && was.base === base ? { ...was, name: t.name, path: t.path, down } : { id: t.id, name: t.name, base, path: t.path, orchestrator: null, chat: [], cards: [], recent: [], loaded: false, down };
  });
  if (portal) next.push(old.get(PORTAL_ENTRY) ?? { id: PORTAL_ENTRY, name: PORTAL_ENTRY_NAME, base: '', path: '/', ledger: 'portal', orchestrator: null, chat: [], cards: [], recent: [], loaded: false });
  if (next.length === state.projects.length && next.every((p, i) => p === state.projects[i])) return;
  emit({ projects: next });
  armCap();
  replan();
}

let capTimer: ReturnType<typeof setTimeout> | undefined;
/** The first-read cap runs once per page, from when the view is open and its projects are known. */
function armCap() {
  if (capTimer || state.capAt || !polling || !state.projects.length) return;
  capTimer = setTimeout(() => emit({ capAt: new Date().toISOString() }), FIRST_READ_CAP_MS);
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

/** A project's own route; the portal's entry (w8945) names its ledger on the reads that are per ledger. */
const apiOf = (p: MasterProject, route: string) => projectApi(p.base, p.ledger ? `${route}${route.includes('?') ? '&' : '?'}ledger=${p.ledger}` : route);

/** The read of each project that is under way, and what each project's last read took. */
const reading = new Map<string, Promise<void>>();
const lastReadMs = new Map<string, number>();

async function read(id: string) {
  const p = state.projects.find((x) => x.id === id);
  if (!p) return;
  // w8987: the hub said it has no way to this project; the tab bar's next answer (each minute) says when it has.
  if (p.down) return patch(id, (q) => failedRead(q, 'not running'));
  const after = p.chat.at(-1)?.seq ?? 0;
  const t0 = performance.now();
  try {
    const r = await call<ForMe>('GET', apiOf(p, `/for-me?after=${after}`));
    // A read that brings nothing new changes nothing here, so the page draws nothing for it (shared/masterChat.ts).
    patch(id, (q) => mergeRead(q, r, KEEP_LINES));
  } catch (e) {
    patch(id, (q) => failedRead(q, errorText(e)));
  }
  lastReadMs.set(id, performance.now() - t0);
}

/**
 * Read one project's lines after the last one held, and its cards now. One read of a project runs at a time: a second
 * caller gets the one under way, or with `fresh` (something was just written there) a new one after it.
 */
function readOne(id: string, fresh = false): Promise<void> {
  const under = reading.get(id);
  if (under) return fresh ? under.then(() => readOne(id)) : under;
  const run = read(id).finally(() => {
    reading.delete(id);
    plan(id);
  });
  reading.set(id, run);
  return run;
}

export const readAll = () => Promise.all(state.projects.map((p) => readOne(p.id)));
export const readProject = (id: string) => readOne(id);

// ---- the pace of the reads while the view is open.
//
// Each project is read on its own timer, so one that answers slowly (or not at all, for 20 s) holds up nobody else:
// every 4 s while the page is seen and every minute while it is not, and at the quick pace (shared/masterChat.ts hotWait:
// about a second) while its orchestrator is at work or the person just wrote to it. Before w8938 an answer waited for the
// next 4 s round of every project (measured: seen 2.1 to 2.4 s after it was written).

let polling = false;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const hotUntil = new Map<string, number>();
const seen = () => document.visibilityState === 'visible';
/** When the person last touched the page: the quick pace is for someone who is there, not for a view left open overnight. */
let lastHere = 0;
const here = () => Date.now() - lastHere < THERE_FOR_MS;
const busy = (p: MasterProject) => !!atWork(p) || (hotUntil.get(p.id) ?? 0) > Date.now();
const paceOf = (p: MasterProject) => readPace({ seen: seen(), there: here(), busy: busy(p), lastReadMs: lastReadMs.get(p.id) ?? 0 }, FAST_MS, SLOW_MS);

/** Sets when `id` is read next, from how things stand now. */
function plan(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  const p = state.projects.find((x) => x.id === id);
  if (!polling || !p) return;
  timers.set(
    id,
    setTimeout(() => void readOne(id), paceOf(p)),
  );
}

/** The projects changed: a timer for each one there is, none for one that left. */
function replan() {
  for (const id of [...timers.keys()]) if (!polling || !state.projects.some((p) => p.id === id)) plan(id);
  if (polling) for (const p of state.projects) if (!timers.has(p.id) && !reading.has(p.id)) void readOne(p.id);
}

/** The person wrote to `id`: it is read at the quick pace for a while, so the answer shows as it is written. */
function heat(id: string) {
  lastHere = Date.now();
  hotUntil.set(id, Date.now() + HOT_FOR_MS);
}

/** What a person at the page does. Each costs a clock read; coming back after a while sets the busy projects' pace again. */
const HERE_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;
function onHere() {
  const was = here();
  lastHere = Date.now();
  if (!was && polling) for (const p of state.projects) if (busy(p) && !reading.has(p.id)) plan(p.id);
}

/** Reads every project while the view is open (the pace is above). */
export function startPolling(): () => void {
  polling = true;
  // Opening the view is being there.
  lastHere = Date.now();
  const onShow = () => {
    if (seen() && polling) void readAll();
  };
  document.addEventListener('visibilitychange', onShow);
  for (const ev of HERE_EVENTS) window.addEventListener(ev, onHere, { passive: true, capture: true });
  void readAll();
  armCap();
  return () => {
    polling = false;
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    document.removeEventListener('visibilitychange', onShow);
    for (const ev of HERE_EVENTS) window.removeEventListener(ev, onHere, { capture: true });
  };
}

// ---- a message on its way: the page shows it the moment it is sent.

/** The person sent a message: it shows at once. Its project is not known yet (aimSend says it). Answers its id. */
export function beginSend(m: { text: string; images: number; voice: boolean; quote?: string }): string {
  const id = crypto.randomUUID();
  emit({ pending: [...state.pending, { id, at: new Date().toISOString(), text: m.text, images: m.images, voice: m.voice, ...(m.quote ? { quote: m.quote } : {}), legs: [] }] });
  return id;
}

/** It goes to these projects. */
export function aimSend(id: string, projects: readonly string[]) {
  emit({ pending: state.pending.map((m) => (m.id === id ? { ...m, legs: projects.map((p) => legFor(p, state.projects.find((x) => x.id === p))) } : m)) });
}

/** Right before it goes to `project`: its line is a new one after what that chat holds now. */
function aimLeg(id: string, project: string) {
  const held = state.projects.find((x) => x.id === project);
  emit({ pending: state.pending.map((m) => (m.id === id ? { ...m, legs: m.legs.map((l) => (l.project === project ? legFor(project, held) : l)) } : m)) });
}

/** It is not on its way any more: the send failed, or it waits for the person to say which project. */
export function dropSend(id: string) {
  if (state.pending.some((m) => m.id === id)) emit({ pending: state.pending.filter((m) => m.id !== id) });
}

/** A project took it (`line`: its chat will show a line for it), or answered that there is no line to wait for. */
function legTaken(id: string, project: string, line: boolean) {
  const next = state.pending.flatMap((m) => {
    if (m.id !== id) return [m];
    const legs = line ? m.legs.map((l) => (l.project === project ? { ...l, posted: true } : l)) : m.legs.filter((l) => l.project !== project);
    return legs.length ? [{ ...m, legs }] : [];
  });
  emit({ pending: next });
}

/** The person's own orchestrator in a project, made on first use as opening its chat makes it. */
async function orchestratorOf(p: MasterProject): Promise<string> {
  if (p.orchestrator) return p.orchestrator.id;
  const o = await call<{ id: string; status: string }>('POST', apiOf(p, '/for-me/orchestrator'));
  patch(p.id, (q) => ({ ...q, orchestrator: o }));
  return o.id;
}

const project = (id: string) => {
  const p = state.projects.find((x) => x.id === id);
  if (!p) throw new Error(`no project ${id}`);
  return p;
};

/** The person's words, unchanged, to their own orchestrator in that project (its /message, as its own chat box sends). */
/** w8983: the whole text of a chat line the poll sent cut at LINE_MAX, read from its own project. */
export async function readWholeLine(base: string, seq: number): Promise<string> {
  return (await call<{ text: string }>('GET', projectApi(base, `/for-me/line?seq=${seq}`))).text;
}

export async function sendTo(
  id: string,
  text: string,
  replyTo?: number,
  more: { images?: { mediaType: string; data: string }[]; clientId?: string; voice?: boolean; /** Its id from beginSend. */ pending?: string } = {},
): Promise<{ note?: string }> {
  // A project not read yet is read first, so the message's own line is told from the lines before it.
  if (!project(id).loaded) await readOne(id);
  const p = project(id);
  const sid = await orchestratorOf(p);
  if (more.pending) aimLeg(more.pending, id);
  // The project's own message route, as its chat's composer sends (images inline, the voice mark of w8923); one clientId per
  // project, so a message sent to two projects is two messages and a retry of either is taken once.
  const clientId = more.clientId ? `${more.clientId}:${id}` : crypto.randomUUID();
  const res = await call<{ note?: string; duplicate?: boolean }>('POST', projectApi(p.base, `/sessions/${encodeURIComponent(sid)}/message`), {
    text,
    clientId,
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(more.images?.length ? { images: more.images } : {}),
    ...(more.voice ? { voice: true } : {}),
  });
  // A command (`/compact` answers a note) and a repeat the project took before leave no new line to wait for.
  if (more.pending) legTaken(more.pending, id, res.note === undefined && !res.duplicate);
  heat(id);
  void readOne(id, true);
  return res;
}

/** A button of the orchestrator's own question (an ask card): its /answer, as a click in its chat. */
export async function answerAsk(id: string, sessionId: string, seq: number, choice: number): Promise<void> {
  const p = project(id);
  await call('POST', projectApi(p.base, `/sessions/${encodeURIComponent(sessionId)}/answer`), { seq, choice, clientId: crypto.randomUUID() });
  heat(id);
  void readOne(id, true);
}

/**
 * A worker's permission prompt allowed or denied in its project (w8979), through that project's own route, as its own
 * Waiting tab's Allow and Deny answer it (w8913: never another project's route).
 */
export async function decidePermission(id: string, sessionId: string, requestId: string, allow: boolean): Promise<void> {
  const p = project(id);
  await call('POST', projectApi(p.base, `/sessions/${encodeURIComponent(sessionId)}/permission`), { requestId, allow });
  void readOne(id, true);
}

/**
 * w9012: a standing agent's delegation request approved in its project, through that project's own route (its own cookie
 * checks the person there, w8913), as the Approve on the standing agent's page does (api.ts decideDelegation).
 */
export async function approveDelegation(id: string, delegationId: string): Promise<void> {
  const p = project(id);
  await call('POST', projectApi(p.base, `/delegations/${encodeURIComponent(delegationId)}/approve`), {});
  void readOne(id, true);
}

/** An intake request approved or declined in its project, as its own Waiting tab does. */
export async function decideIntake(id: string, workId: string, approve: boolean, note?: string): Promise<void> {
  const p = project(id);
  await call('POST', projectApi(p.base, `/work/${encodeURIComponent(workId)}/${approve ? 'approve' : 'decline'}`), approve ? {} : { note });
  void readOne(id, true);
}

/** Which of the person's projects a message is for (the hub's router, docs/master-view.md §3). */
export function routeMessage(text: string): Promise<RouteAnswer> {
  const recent = Object.fromEntries(state.projects.map((p) => [p.id, p.recent]));
  return call<RouteAnswer>('POST', hub('/api/master/route'), { text, recent });
}

// ---- open or closed: kept for this browser tab, so a reload comes back to it.

const OPEN_KEY = 'ffsb.master.open';

/** How this page was loaded ('navigate', 'reload', 'back_forward'), or undefined where the browser does not say. */
function loadKind(): string | undefined {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav?.type) return nav.type;
    // A browser without the entry: the older field, 1 a reload and 2 Back or Forward.
    const old = (performance as { navigation?: { type?: number } }).navigation?.type;
    return old === 1 ? 'reload' : old === 2 ? 'back_forward' : old === 0 ? 'navigate' : undefined;
  } catch {
    return undefined;
  }
}

// w8938: only a reload or Back and Forward come back to the view (opensAtLoad). A link, a typed address or a notification
// that loads the page in this tab shows its target, and the kept flag goes with it: a later reload stays on that target.
let open = (() => {
  try {
    const stored = sessionStorage.getItem(OPEN_KEY) === '1';
    const yes = opensAtLoad(stored, loadKind());
    if (stored && !yes) sessionStorage.removeItem(OPEN_KEY);
    return yes;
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

// ---- w8938: the bar's "new project" form, opened by its + and by the All projects view of a person with no project.

/** Where the form is open: under the bar's + ('bar'), or in the All projects page, where its own button was pressed ('page'). */
export type AddingProject = false | 'bar' | 'page';
let addingProject: AddingProject = false;
const addingListeners = new Set<() => void>();
export function setAddingProject(v: AddingProject) {
  if (v === addingProject) return;
  addingProject = v;
  for (const l of addingListeners) l();
}
export const useAddingProject = () =>
  useSyncExternalStore(
    (fn) => {
      addingListeners.add(fn);
      return () => addingListeners.delete(fn);
    },
    () => addingProject,
  );

// ---- w8937: the portal's own settings (the master settings), opened from the All projects view or a project's Settings.

let settingsOpen = false;
const settingsListeners = new Set<() => void>();
/** Open (or close) the portal's settings. */
export function setPortalSettingsOpen(v: boolean) {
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
