import { useContext, useSyncExternalStore } from 'react';
import type { AppState, ServerEvent, SessionInfo, TranscriptEvent } from '../../shared/types';
import { api, connectSocket, setNoAccessHandler, setProjectDownHandler, setUnauthorizedHandler, UnauthorizedError, type Me, type ProjectTab, type WsStatus } from './api';
import { noteServedBuild } from './freshness';
import { initNotifications, onNotice } from './notify';
import { forgetPortalUrls, rememberPortalUrls, warmOfflineShell } from './altUrl';
import { noteMachineStats, PageBaseContext, setKeptHash } from './util';
import { SOCKET_FAILURE_CHECK_MS, SOCKET_STATE_REFRESH_MS } from '../../shared/socketPolicy';
import { sessionsHave } from '../../shared/pageSessions';
import { tabsWithWaiting } from '../../shared/waiting';
import { afterLogin } from '../../shared/afterLogin';
import { setMasterOpen } from './master';
import { isPortalHash } from '../../shared/ledgerScope';
import { readTabsCopy, TABS_COPY_KEY, tabsCopy } from '../../shared/tabsCopy';
import { partsHave } from '../../shared/pageParts';
import { applyState, bootFrom, bootQuery, cacheRecord, PAGE_CACHE_READ_WAIT_MS, PAGE_CACHE_SAVE_EVERY_MS, type PageBoot, type PageCacheRecord } from '../../shared/pageCache';
import { BUILD_META } from '../../shared/freshness';
import { clearPageCache, forgetPageCaches, readPageCache, writePageCache } from './pageCache';
import { BASE, baseOf, keyProject, onBaseChange, PAGE_PATH, PROJECT, SCOPED_NAMES, setBase } from './base';

/** w6763: when this script began, in ms since the page began loading (the ready report says it). */
const SCRIPT_AT = performance.now();
/** When this project's page began: the script's start, or the tab switch that opened it (w8913), for the ready report. */
let scriptAt = SCRIPT_AT;

/**
 * elsewhere (w8913): signed in, but with no grant to this page's project; the page lists the projects it may enter.
 * down (w8913): a cell's page whose project does not answer (not running); the page says so and keeps trying.
 */
export type AuthState = 'unknown' | 'needed' | 'ok' | 'elsewhere' | 'down';

export interface StoreState {
  auth: AuthState;
  /** w8913: 'down' because the project's cell is still taking this login in (the hub's GETTING_READY), not because it is off. */
  opening?: boolean;
  /** w8913: who this login is, when the page is 'elsewhere' (its projects). */
  me?: Me;
  /** w8913: the projects this login can open (the tab bar, two or more), from the hub's /api/projects. */
  tabs?: ProjectTab[];
  /** w8913 S2c: this login is the portal's admin (the tab bar's "+"). */
  tabsAdmin?: boolean;
  /** w8937: the login manages the portal itself (the All projects view's Settings): the admin or an owner of the hub's project. */
  tabsPortal?: boolean;
  /** w8946: what /api/projects reports as `current` ('portal' on a portal-only hub, else the hub's built-in project id). */
  tabsCurrent?: string;
  /** w11643: what waits on this login in the portal's own list, on a portal-only hub: no project's tab holds it. */
  portalWaiting?: number;
  app: AppState | null;
  /** w6763: `app` is the copy saved at this time (Date.now()), drawn while the first live state is on its way; null once live. */
  shell: number | null;
  ws: WsStatus;
  /** Persisted transcript per session id, ordered by seq, de-duplicated. */
  transcripts: Record<string, TranscriptEvent[]>;
  /** Live streamed assistant text for a turn in flight, per session id. */
  streaming: Record<string, string>;
  /** Session ids whose history has been fetched at least once. */
  loaded: Record<string, true>;
  /** A permission request the UI should scroll to (set by the "needs you" jump). */
  focusRequestId: string | null;
  /** A request on the Dispatcher's "Waiting on input" tab to scroll to (set by a "needs you" item, w1356). */
  focusWaitId: string | null;
  toasts: Toast[];
  /** A transcript event to scroll to and flash (a search hit). */
  focusEvent: { sessionId: string; seq: number } | null;
  /** The full-size image viewer, when open. */
  lightbox: { items: LightboxItem[]; index: number } | null;
  /** A sandbox or machine whose details should open (the attention list's "Unity is stuck"). */
  focusDetails: string | null;
  /** The phone's navigation drawer is open. */
  drawer: boolean;
  /** The message each orchestrator chat's composer is replying to (w866), by session id. */
  replying: Record<string, ReplyTarget>;
  /** Bumped when this page's composer sent a message to the chat: its transcript scrolls to the end (w866). */
  showLatest: Record<string, number>;
  /** The messages from people this page's bubble cleared (w1546), by session id: hidden until the server drops them. */
  clearing: Record<string, string[]>;
  /**
   * w5907: sessions a view asked for that the page's state left out (finished, older than its window): `loading` while
   * fetched, `none` when the server has no such session. A fetched one joins app.sessions.
   */
  sessionLookups: Record<string, 'loading' | 'none'>;
  /**
   * w6825: the question cards this page answered, by card id (QuestionCard's id: `wait.w12`, `ask.<session>.<seq>`, ...): what
   * was asked and what the person answered. Kept here, not in the card, so the Waiting on you panel's receipt ("You answered:
   * ...") and a card's "Sent" line survive the panel giving way to another page and coming back.
   */
  answered: Record<string, AnsweredCard>;
  /** w6825: the Waiting on you list's open card (an OnYouItem key); null opens the first one not yet answered. */
  waitOpen: string | null;
  /** w9956: how many times a card was asked for, so asking again for the open one still brings it into view and flashes it. */
  waitOpenN: number;
}

export interface AnsweredCard {
  question: string;
  text: string;
  /** When it was answered (ms). */
  at: number;
}

/** A message being replied to: its seq (the server quotes it from the transcript), and how the page labels it. */
export interface ReplyTarget {
  seq: number;
  from: string;
  excerpt: string;
  /** Which chat of a composer target it is in (w8929: the All projects chat's project id). */
  key?: string;
  /** Bumped by every Reply press, so the composer takes the focus again. */
  n: number;
}

export interface LightboxItem {
  src: string;
  name: string;
  /** A video (MP4/WebM): shown with player controls instead of as an image. */
  video?: boolean;
}

export interface Toast {
  id: number;
  text: string;
  tone: 'error' | 'info';
}

let state: StoreState = {
  auth: 'unknown',
  app: null,
  shell: null,
  ws: 'closed',
  transcripts: {},
  streaming: {},
  loaded: {},
  focusRequestId: null,
  focusWaitId: null,
  toasts: [],
  lightbox: null,
  focusEvent: null,
  focusDetails: null,
  drawer: false,
  replying: {},
  showLatest: {},
  clearing: {},
  sessionLookups: {},
  answered: {},
  waitOpen: null,
  waitOpenN: 0,
};

const listeners = new Set<() => void>();

/** Inside flushEvents: changes are applied but the listeners hear of them once, at the end. */
let batching = false;
let dirty = false;

function set(patch: Partial<StoreState> | ((s: StoreState) => Partial<StoreState>)) {
  // A change from outside the socket (a fetch, a click) lands after the server events that came before it.
  if (!batching && queue.length) flushEvents();
  const p = typeof patch === 'function' ? patch(state) : patch;
  if (!Object.keys(p).length) return;
  state = { ...state, ...p };
  if (p.app) noteMachineStats(state.app?.machineStats);
  if (batching) dirty = true;
  else listeners.forEach((l) => l());
}

// ---------- server events, one render per frame ----------

/**
 * Server events wait for the next frame and are applied together, so a burst (agents' tool calls, streamed text,
 * meters) costs the page one render rather than one each: typing stays responsive while agents work. A timer
 * backs up the frame, which a hidden tab never draws.
 */
const queue: ServerEvent[] = [];
let frame = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function enqueueEvent(ev: ServerEvent) {
  // A notice has no state to batch, and may need to reach a hidden page at once.
  if (ev.type === 'notify') return onNotice(ev.notice);
  queue.push(ev);
  if (timer !== undefined) return;
  frame = requestAnimationFrame(flushEvents);
  timer = setTimeout(flushEvents, 100);
}

/** Applies every queued server event, then tells the page once. Exported for the tests. */
export function flushEvents() {
  cancelAnimationFrame(frame);
  clearTimeout(timer);
  timer = undefined;
  if (!queue.length) return;
  const events = queue.splice(0);
  batching = true;
  try {
    applyBatch(events);
  } finally {
    batching = false;
  }
  if (dirty) {
    dirty = false;
    listeners.forEach((l) => l());
  }
}

/**
 * Coalesce a frame's burst of server events so rapid session/delta/transcript/machine_stats/work updates
 * allocate each array or map at most once per frame instead of once per event.
 */
function applyBatch(events: ServerEvent[]) {
  if (events.length === 1) {
    applyEvent(events[0]);
    return;
  }
  let i = 0;
  while (i < events.length) {
    const ev = events[i];
    if (ev.type === 'delta') {
      const deltas = new Map<string, string>();
      while (i < events.length && events[i].type === 'delta') {
        const d = events[i] as Extract<ServerEvent, { type: 'delta' }>;
        if (openSessions.has(d.sessionId)) deltas.set(d.sessionId, (deltas.get(d.sessionId) ?? '') + d.text);
        i++;
      }
      if (deltas.size) {
        set((s) => {
          const streaming = { ...s.streaming };
          for (const [id, text] of deltas) streaming[id] = (streaming[id] ?? '') + text;
          return { streaming };
        });
      }
      continue;
    }
    if (ev.type === 'transcript') {
      const bySession = new Map<string, TranscriptEvent[]>();
      const clearStream = new Set<string>();
      while (i < events.length && events[i].type === 'transcript') {
        const t = events[i] as Extract<ServerEvent, { type: 'transcript' }>;
        if (openSessions.has(t.sessionId) || state.loaded[t.sessionId]) {
          let list = bySession.get(t.sessionId);
          if (!list) {
            list = [];
            bySession.set(t.sessionId, list);
          }
          list.push(t.event);
          if (t.event.kind === 'assistant' || t.event.kind === 'result') clearStream.add(t.sessionId);
        }
        i++;
      }
      if (bySession.size) {
        set((s) => {
          const transcripts = { ...s.transcripts };
          for (const [id, batch] of bySession) transcripts[id] = mergeEvents(s.transcripts[id], batch);
          let streaming = s.streaming;
          for (const id of clearStream) streaming = omit(streaming, id);
          return streaming === s.streaming ? { transcripts } : { transcripts, streaming };
        });
      }
      continue;
    }
    if (ev.type === 'session') {
      const updates = new Map<string, SessionInfo>();
      while (i < events.length && events[i].type === 'session') {
        const sEv = events[i] as Extract<ServerEvent, { type: 'session' }>;
        updates.set(sEv.session.id, sEv.session);
        i++;
      }
      set((s) => {
        if (!s.app) return {};
        const sessions = upsertManyById(s.app.sessions, updates);
        let streaming = s.streaming;
        for (const sess of updates.values()) {
          if (TERMINAL.includes(sess.status)) streaming = omit(streaming, sess.id);
        }
        const patch: Partial<StoreState> = { app: { ...s.app, sessions } };
        if (streaming !== s.streaming) patch.streaming = streaming;
        return patch;
      });
      continue;
    }
    if (ev.type === 'machine_stats') {
      const updates = new Map<string, Extract<ServerEvent, { type: 'machine_stats' }>['stats']>();
      while (i < events.length && events[i].type === 'machine_stats') {
        const mEv = events[i] as Extract<ServerEvent, { type: 'machine_stats' }>;
        updates.set(mEv.id, mEv.stats);
        i++;
      }
      set((s) => {
        if (!s.app) return {};
        const machineStats = { ...s.app.machineStats };
        for (const [id, stats] of updates) {
          if (stats) machineStats[id] = stats;
          else delete machineStats[id];
        }
        return { app: { ...s.app, machineStats } };
      });
      continue;
    }
    if (ev.type === 'work') {
      const updates = new Map<string, Extract<ServerEvent, { type: 'work' }>['item']>();
      while (i < events.length && events[i].type === 'work') {
        const wEv = events[i] as Extract<ServerEvent, { type: 'work' }>;
        updates.set(wEv.item.id, wEv.item);
        i++;
      }
      set((s) => (s.app ? { app: { ...s.app, work: upsertManyById(s.app.work ?? [], updates) } } : {}));
      continue;
    }
    applyEvent(ev);
    i++;
  }
}

export function getState() {
  return state;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Outside React (voice mode watches for a turn's reply): called after every change. */
export const subscribeStore = subscribe;

export { PageBaseContext };

export function useStore<T>(selector: (s: StoreState) => T): T {
  const base = useContext(PageBaseContext);
  return useSyncExternalStore(subscribe, () => selector(base === undefined || base === BASE ? state : (keptLive.get(base)?.state ?? state)));
}

const indexes = new WeakMap<SessionInfo[], Map<string, SessionInfo>>();
const positions = new WeakMap<SessionInfo[], Map<string, number>>();
const opsCache = new WeakMap<SessionInfo[], SessionInfo | null>();
const personalOrchCache = new WeakMap<SessionInfo[], SessionInfo[]>();

/** Sessions by id, built once per sessions list (a portal holds thousands: never look them up with find). */
export function sessionIndex(sessions: SessionInfo[]): Map<string, SessionInfo> {
  let m = indexes.get(sessions);
  if (!m) {
    m = new Map(sessions.map((s) => [s.id, s]));
    indexes.set(sessions, m);
  }
  return m;
}

function sessionPos(sessions: SessionInfo[]): Map<string, number> {
  let m = positions.get(sessions);
  if (!m) {
    m = new Map();
    for (let i = 0; i < sessions.length; i++) m.set(sessions[i].id, i);
    positions.set(sessions, m);
  }
  return m;
}

/** The one orchestration worker (kind === 'ops'), cached per sessions list. */
export function opsSession(sessions: SessionInfo[]): SessionInfo | undefined {
  let hit = opsCache.get(sessions);
  if (hit === undefined) {
    hit = sessions.find((s) => s.kind === 'ops') ?? null;
    opsCache.set(sessions, hit);
  }
  return hit ?? undefined;
}

/** Personal project orchestrators, cached per sessions list so Sidebar and chat routes never scan 7,000 sessions. */
export function personalOrchestrators(sessions: SessionInfo[]): SessionInfo[] {
  let list = personalOrchCache.get(sessions);
  if (!list) {
    list = [];
    for (const s of sessions) {
      if (s.kind === 'orchestrator' && s.orchestratorRole === 'personal' && !s.portal) list.push(s);
    }
    personalOrchCache.set(sessions, list);
  }
  return list;
}

/** The sessions with these ids, in that order, skipping any that are gone. */
export function sessionsByIds(sessions: SessionInfo[], ids: string[]): SessionInfo[] {
  const byId = sessionIndex(sessions);
  const out: SessionInfo[] = [];
  for (const id of ids) {
    const s = byId.get(id);
    if (s) out.push(s);
  }
  return out;
}

// ---------- merge helpers ----------

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

function upsertSessionById(list: SessionInfo[], item: SessionInfo): SessionInfo[] {
  const idx = sessionPos(list).get(item.id);
  if (idx === undefined) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

function upsertManyById<T extends { id: string }>(list: T[], updates: Map<string, T>): T[] {
  if (!updates.size) return list;
  const next = list.slice();
  const pos = new Map<string, number>();
  for (let i = 0; i < next.length; i++) pos.set(next[i].id, i);
  for (const [id, item] of updates) {
    const idx = pos.get(id);
    if (idx === undefined) {
      pos.set(id, next.length);
      next.push(item);
    } else {
      next[idx] = item;
    }
  }
  return next;
}

function mergeEvents(existing: TranscriptEvent[] | undefined, incoming: TranscriptEvent[]): TranscriptEvent[] {
  if (!existing || existing.length === 0) {
    return dedupeSorted([...incoming].sort((a, b) => a.seq - b.seq));
  }
  if (incoming.length === 1) {
    const ev = incoming[0];
    const last = existing[existing.length - 1];
    if (ev.seq > last.seq) return [...existing, ev];
    // Same seq again: the server may re-send an entry with updated fields (e.g. a permission decision).
    const i = existing.findIndex((e) => e.seq === ev.seq);
    if (i !== -1) {
      const next = existing.slice();
      next[i] = ev;
      return next;
    }
  }
  return dedupeSorted([...existing, ...incoming].sort((a, b) => a.seq - b.seq));
}

function dedupeSorted(list: TranscriptEvent[]): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  for (const e of list) {
    if (out.length && out[out.length - 1].seq === e.seq) out[out.length - 1] = e;
    else out.push(e);
  }
  return out;
}

function omit<T>(rec: Record<string, T>, key: string): Record<string, T> {
  if (!(key in rec)) return rec;
  const next = { ...rec };
  delete next[key];
  return next;
}

const TERMINAL: SessionInfo['status'][] = ['idle', 'stopped', 'error'];

// ---------- server events ----------

function applyEvent(ev: ServerEvent) {
  switch (ev.type) {
    case 'state':
      gotState(ev.state);
      noteServedBuild(ev.state.app?.web);
      return;
    case 'system':
      set((s) => (s.app ? { app: { ...s.app, system: ev.system } } : {}));
      return;
    case 'host':
      set((s) => (s.app ? { app: { ...s.app, host: ev.host } } : {}));
      return;
    case 'usage':
      set((s) => (s.app ? { app: { ...s.app, usage: ev.usage } } : {}));
      return;
    case 'accounts':
      set((s) => (s.app ? { app: { ...s.app, accounts: ev.accounts } } : {}));
      return;
    case 'antigravity':
      set((s) => (s.app ? { app: { ...s.app, antigravity: ev.antigravity } } : {}));
      return;
    case 'machine_stats':
      set((s) => {
        if (!s.app) return {};
        const machineStats = { ...s.app.machineStats };
        if (ev.stats) machineStats[ev.id] = ev.stats;
        else delete machineStats[ev.id];
        return { app: { ...s.app, machineStats } };
      });
      return;
    case 'machine':
      set((s) => (s.app ? { app: { ...s.app, machines: upsertById(s.app.machines, ev.machine) } } : {}));
      return;
    case 'provider': {
      // Only a provider that is switched on or has a token is listed (as /api/state does).
      const p = ev.provider;
      const keep = p.enabled || p.tokenSet;
      set((s) => (s.app ? { app: { ...s.app, ffbox: p.id === 'ffbox' ? p : s.app.ffbox, providers: keep ? upsertById(s.app.providers ?? [], p) : (s.app.providers ?? []).filter((x) => x.id !== p.id) } } : {}));
      return;
    }
    case 'max':
      set((s) => (s.app ? { app: { ...s.app, max: ev.max } } : {}));
      return;
    case 'live':
      set((s) => (s.app ? { app: { ...s.app, live: ev.views } } : {}));
      return;
    case 'machine_removed':
      set((s) => (s.app ? { app: { ...s.app, machines: s.app.machines.filter((x) => x.id !== ev.id) } } : {}));
      return;
    case 'standing':
      set((s) => (s.app ? { app: { ...s.app, standingAgents: upsertById(s.app.standingAgents, ev.agent) } } : {}));
      return;
    case 'standing_removed':
      set((s) => (s.app ? { app: { ...s.app, standingAgents: s.app.standingAgents.filter((x) => x.id !== ev.id) } } : {}));
      return;
    case 'delegation':
      set((s) => (s.app ? { app: { ...s.app, delegations: upsertById(s.app.delegations, ev.request) } } : {}));
      return;
    case 'work':
      set((s) => (s.app ? { app: { ...s.app, work: upsertById(s.app.work ?? [], ev.item) } } : {}));
      return;
    case 'report':
      set((s) => (s.app ? { app: { ...s.app, reports: upsertById(s.app.reports ?? [], ev.report) } } : {}));
      return;
    case 'ledger':
      set((s) => (s.app ? { app: { ...s.app, ledger: ev.ledger } } : {}));
      return;
    case 'intake':
      set((s) => (s.app ? { app: { ...s.app, intake: ev.intake } } : {}));
      return;
    case 'session':
      set((s) => {
        if (!s.app) return {};
        const patch: Partial<StoreState> = { app: { ...s.app, sessions: upsertSessionById(s.app.sessions, ev.session) } };
        if (TERMINAL.includes(ev.session.status)) patch.streaming = omit(s.streaming, ev.session.id);
        return patch;
      });
      return;
    case 'session_removed':
      set((s) => ({
        app: s.app ? { ...s.app, sessions: s.app.sessions.filter((x) => x.id !== ev.id) } : s.app,
        transcripts: omit(s.transcripts, ev.id),
        streaming: omit(s.streaming, ev.id),
        loaded: omit(s.loaded, ev.id),
      }));
      return;
    case 'transcript':
      // Only chats on screen or cached keep their live events; any other is fetched when it opens (a portal's
      // running agents would otherwise pile up every tool call they make in the page's memory).
      if (!openSessions.has(ev.sessionId) && !state.loaded[ev.sessionId]) return;
      set((s) => {
        const patch: Partial<StoreState> = {
          transcripts: { ...s.transcripts, [ev.sessionId]: mergeEvents(s.transcripts[ev.sessionId], [ev.event]) },
        };
        if (ev.event.kind === 'assistant' || ev.event.kind === 'result') {
          patch.streaming = omit(s.streaming, ev.sessionId);
        }
        return patch;
      });
      return;
    case 'settings':
      set((s) => (s.app ? { app: { ...s.app, settings: ev.settings } } : {}));
      return;
    case 'notify':
      onNotice(ev.notice);
      return;
    case 'delta':
      if (!openSessions.has(ev.sessionId)) return;
      set((s) => ({ streaming: { ...s.streaming, [ev.sessionId]: (s.streaming[ev.sessionId] ?? '') + ev.text } }));
      return;
  }
}

// ---------- transcripts ----------

/** Ref-counted set of sessions currently on screen; refetched after a reconnect. */
const openSessions = new Map<string, number>();
/** Chats that left the screen, oldest first: the last few stay cached (instant to reopen), older ones are dropped. */
const closedSessions: string[] = [];
const KEEP_CLOSED = 6;

/**
 * w7545: the waits before a reconnect's transcript reload tries again. The first fetch after a socket comes back over a
 * slow path can fail ("Failed to fetch") though the next one works: that used to be a red toast on every such reconnect.
 */
export const RELOAD_RETRY_MS = [2_000, 5_000, 10_000];

/**
 * Fetch a chat's persisted transcript and lay it on the page's copy. `retryMs`: on a failure, wait each of these and try
 * again before saying so (a reconnect's reload, w7545); the red toast comes only if the last try fails too.
 */
export async function loadTranscript(sessionId: string, retryMs: readonly number[] = []) {
  const my = epoch;
  for (let i = 0; ; i++) {
    try {
      const events = await api.events(sessionId, 500);
      // w8989: the page moved to another project meanwhile: these are the other project's events.
      if (my !== epoch) return;
      set((s) => ({
        transcripts: { ...s.transcripts, [sessionId]: mergeEvents(s.transcripts[sessionId], events) },
        loaded: { ...s.loaded, [sessionId]: true },
      }));
      return;
    } catch (e) {
      if (e instanceof UnauthorizedError || my !== epoch) return;
      // A chat closed meanwhile no longer needs it.
      if (i >= retryMs.length || !openSessions.has(sessionId)) {
        if (openSessions.has(sessionId) || !retryMs.length) toastError(e);
        return;
      }
      await new Promise((r) => setTimeout(r, retryMs[i]));
      if (my !== epoch || !openSessions.has(sessionId)) return;
    }
  }
}

export function openSession(sessionId: string): () => void {
  // w8989: a chat closed after its page's project was left (its page hidden or gone) was counted with that project's.
  const my = epoch;
  openSessions.set(sessionId, (openSessions.get(sessionId) ?? 0) + 1);
  const i = closedSessions.indexOf(sessionId);
  if (i !== -1) closedSessions.splice(i, 1);
  if (!state.loaded[sessionId]) void loadTranscript(sessionId);
  else if (staleChats.delete(sessionId)) void loadTranscript(sessionId, RELOAD_RETRY_MS);
  return () => {
    if (my !== epoch) return;
    const n = (openSessions.get(sessionId) ?? 1) - 1;
    if (n > 0) return void openSessions.set(sessionId, n);
    openSessions.delete(sessionId);
    closedSessions.push(sessionId);
    const drop = closedSessions.splice(0, Math.max(0, closedSessions.length - KEEP_CLOSED));
    if (drop.length) {
      set((s) => {
        let { transcripts, loaded, streaming } = s;
        for (const id of drop) {
          transcripts = omit(transcripts, id);
          loaded = omit(loaded, id);
          streaming = omit(streaming, id);
        }
        return { transcripts, loaded, streaming };
      });
    }
  };
}

// ---------- lifecycle ----------

let disconnect: (() => void) | null = null;
/** When the page last took a whole state (Date.now()): a socket that keeps failing still refreshes it now and then. */
let stateAt = 0;
/** A failed attempt's state fetch in flight (w7545): one at a time, and never one the next attempt waits on. */
let failureFetch: Promise<void> | undefined;

function startSocket() {
  if (disconnect) return;
  disconnect = connectSocket({
    onEvent: enqueueEvent,
    onStatus: (ws) => set({ ws }),
    onReconnect: () => {
      // Deltas from the gap are gone; the persisted transcript is the truth.
      set({ streaming: {} });
      for (const id of openSessions.keys()) void loadTranscript(id, RELOAD_RETRY_MS);
    },
    have: (gapMs) => sessionsHave(state.app ?? undefined, gapMs),
    parts: () => partsHave(state.app),
    boot: () => (pageBoot ? bootQuery(pageBoot, PROJECT) : undefined),
    timing: () => ({ script: scriptAt, ...(shellDrawnAt !== undefined ? { shell: shellDrawnAt } : {}) }),
    onFailure: async () => {
      try {
        // Bounded: a path that hangs (w5318) must not hold the next attempt. w6336: a page whose state is fresh only asks
        // whether its login is still good (/api/me, bytes): the whole state (megabytes) on every failed attempt, now every
        // 2 s, cost the portal a full build each time it was slowest. A page whose socket keeps failing while the portal
        // answers (a path that refuses /ws) still takes the whole state, at most every SOCKET_STATE_REFRESH_MS.
        // w7545: the whole state no longer holds the next attempt: over a slow path it took seconds (836 KB on
        // 2026-12-01) before the page even tried again. It is fetched beside the attempts; a 401 still signs the page
        // out (the unauthorized handler stops the socket). A state the socket delivered meanwhile is newer: it stays.
        if (state.app && Date.now() - stateAt < SOCKET_STATE_REFRESH_MS) {
          // w8913: signed in, but no longer in this project (its grant was taken away): the page shows its projects.
          const me = await api.me(SOCKET_FAILURE_CHECK_MS);
          if (me.username && !me.role) noAccess(me);
        }
        else if (!state.app) gotState(await api.state(SOCKET_FAILURE_CHECK_MS));
        else if (!failureFetch) {
          const began = stateAt;
          failureFetch = api
            .state(SOCKET_FAILURE_CHECK_MS)
            .then(
              (app) => {
                if (stateAt === began) gotState(app);
              },
              () => {},
            )
            .finally(() => (failureFetch = undefined));
        }
        return true;
      } catch (e) {
        return !(e instanceof UnauthorizedError);
      }
    },
  });
}

function stopSocket() {
  disconnect?.();
  disconnect = null;
}

setUnauthorizedHandler(() => {
  stopSocket();
  forgetPageCache(true);
  // w8938: the login is gone, and so is its tab bar: whoever signs in next is asked for theirs.
  forgetTabs();
  forgetPortalUrls();
  set({ auth: 'needed', shell: null, tabs: undefined, tabsAdmin: undefined, tabsPortal: undefined, tabsCurrent: undefined, portalWaiting: undefined });
});

// w8913: a good login with no grant to this project (removed while the page was open, or never given): no socket, no state;
// the page shows the projects it may enter. The socket's refusals carry no reason, so the first refused request decides.
function noAccess(me?: Me) {
  // w8946: on a portal-only hub, a non-portal multi-project login at `/` opens All projects directly without showing NoAccess.
  if (state.tabsCurrent === 'portal' && BASE === '' && !state.tabsPortal && (state.tabs?.length ?? 0) >= 2) {
    stopSocket();
    setMasterOpen(true);
    set({ auth: 'ok', app: null, shell: null });
    return;
  }
  if (state.auth === 'elsewhere') return;
  stopSocket();
  forgetPageCache();
  set({ auth: 'elsewhere', app: null, shell: null, transcripts: {}, loaded: {}, streaming: {}, ...(me ? { me } : {}) });
  // On a cell's page the hub says who this is: the cell refused, or has no such project (w8913).
  if (!me) void (BASE ? api.hubMe() : api.me()).then((m) => set({ me: m }), () => {});
  loadTabs();
}
setNoAccessHandler(() => noAccess());

// w8913: a cell's page whose project does not answer (not running, or no way to it yet). A page already showing its
// project keeps it, as on any lost connection; one with nothing to show says so. The socket keeps trying either way, and
// the project's first state opens the page.
setProjectDownHandler((opening) => {
  if (state.auth === 'down' && state.opening !== opening && !state.app) set({ opening });
  if (state.auth === 'needed' || state.auth === 'elsewhere' || state.auth === 'down' || (state.app && state.shell === null)) return;
  set({ auth: 'down', opening, app: null, shell: null });
  loadTabs();
});

// ---------- the tab bar (w8913) ----------

let tabsAsked = false;
/** Counts the logins this page has seen end: an answer asked for under an earlier one is the last person's (w8938). */
let tabsEpoch = 0;

/**
 * The projects this login can open, asked of the hub once the page knows who is signed in. The keys a page stores for
 * a project no longer listed go (F9): its saved copy, kept boxes, drafts and meters choice. Final Factory's keys carry no
 * project and never go.
 */
function loadTabs() {
  if (tabsAsked) return;
  tabsAsked = true;
  refreshTabs();
}

/** w8913 S2c: ask again for the tab bar's counts (what waits on you in each project) every minute, and when the page comes back. */
let tabsTimer: ReturnType<typeof setInterval> | undefined;
const TABS_MARK_MS = 5000;
/** The mark that came with the bar's counts (GET /api/projects). */
let tabsMark: string | undefined;
let markAsked = false;
function checkTabsMark() {
  if (markAsked || !state.tabs || state.auth === 'needed') return;
  markAsked = true;
  api
    .projectsMark()
    .then(
      (r) => {
        // The bar's own answer brings its mark, so one that fails is asked for again.
        if (r.mark !== tabsMark) refreshTabs();
      },
      // An older hub, or none just now: the minute's poll still asks.
      () => undefined,
    )
    .finally(() => (markAsked = false));
}
function refreshTabsLater() {
  if (tabsTimer) return;
  tabsTimer = setInterval(() => document.visibilityState === 'visible' && refreshTabs(), 60_000);
  // w11643 (lothsahn: "Still says 1"): a card answered or closed in another project shows here within seconds.
  setInterval(() => document.visibilityState === 'visible' && checkTabsMark(), TABS_MARK_MS);
  window.addEventListener('focus', () => refreshTabs());
}

/**
 * w9032 (lothsahn: "The tab just went to zero", a minute after its cards closed): the shown project's own count, from the
 * list its page works out from the live state (attention.tsx, shared/waiting.ts onYou, the same list /api/projects counts),
 * so its tab badge moves with the cards, not at the next minute's poll. `base` is the page's PageBaseContext ('' for the hub).
 */
export function setTabWaiting(base: string, waiting: number) {
  shownWaiting = { base, waiting };
  set((s) => withShownWaiting(s));
}

/** The page that said it is no longer shown: the hub's count stands for it again. */
export function forgetTabWaiting(base: string) {
  if (shownWaiting?.base === base) shownWaiting = undefined;
}

/** The shown page's own count, kept so an answer of the hub that was on its way before a click does not bring the old one back. */
let shownWaiting: { base: string; waiting: number } | undefined;

/** `s` with the shown page's count in place of the hub's: its project's tab, or (w11643) the portal's own on a portal-only hub. */
function withShownWaiting(s: Pick<StoreState, 'tabs' | 'tabsCurrent' | 'tabsPortal' | 'portalWaiting'>): Partial<StoreState> {
  if (!shownWaiting) return {};
  const { base, waiting } = shownWaiting;
  if (base === '' && s.tabsCurrent === 'portal') return s.tabsPortal && s.portalWaiting !== waiting ? { portalWaiting: waiting } : {};
  const tabs = tabsWithWaiting(s.tabs, base, waiting);
  return tabs ? { tabs } : {};
}

export function refreshTabs() {
  refreshTabsLater();
  const my = tabsEpoch;
  void api.projects().then(
    (r) => {
      // Not on a page that signed out meanwhile, or that someone else signed in to since: an answer still on its way
      // is the last person's.
      if (my !== tabsEpoch || state.auth === 'needed') return;
      if (r.mark) tabsMark = r.mark;
      const bar = { tabs: r.projects, tabsAdmin: !!r.admin, tabsPortal: !!r.portal, tabsCurrent: r.current, portalWaiting: r.portalWaiting };
      set({ ...bar, ...withShownWaiting(bar) });
      saveTabs(r.user);
      if (r.user) readAhead(r.projects, r.user);
      forgetProjects(new Set(r.projects.map((p) => p.id)));
      // w8946: on a portal-only hub (`current: 'portal'`), `/` is the portal shell, not Final Factory.
      if (r.current === 'portal' && BASE === '') {
        const ff = r.projects.find((p) => p.id === 'final-factory');
        const h = location.hash;
        const legacyFfHash = /^#\/?(?:provider\/ffbox|max|intake)(?:\/|$)/.test(h) || (() => {
          const m = /^#\/?dispatcher\/(w\d+)(?:\/|$)/.exec(h);
          if (!m) return false;
          // If the hub's portal ledger is loaded and doesn't contain this request, it belongs to the FF cell.
          return !state.app?.work?.some((w) => w.id === m[1]);
        })();
        if (ff && legacyFfHash) {
          setMasterOpen(false);
          switchProject(ff.path, true, h);
          return;
        }
        if (!r.portal) {
          if (r.projects.length === 1) {
            setMasterOpen(false);
            switchProject(r.projects[0].path, true);
            return;
          }
          if (r.projects.length >= 2) {
            stopSocket();
            setMasterOpen(true);
            set({ auth: 'ok', app: null, shell: null });
            return;
          }
        }
      }
    },
    () => (tabsAsked = false),
  );
}

// w8938 (shared/tabsCopy.ts): the bar's last answer, kept in this browser and drawn with the page's first paint. The
// bar used to arrive one round trip after the page on every load and push it down; a reload on All projects showed a
// project's page first.

/** What localStorage holds now, as this page wrote or read it: the same answer is not written again each minute. */
let tabsStored: string | null | undefined;

/**
 * The saved bar for `user`, to set in the same render as the page's first state (the saved copy's, or the socket's).
 * Nothing once the page has a bar: the hub's answer is newer than any copy.
 */
function savedTabs(user: string | undefined): Pick<StoreState, 'tabs' | 'tabsAdmin' | 'tabsPortal'> | undefined {
  if (!user || state.tabs) return undefined;
  if (tabsStored === undefined) {
    try {
      tabsStored = localStorage.getItem(TABS_COPY_KEY);
    } catch {
      // Storage refused (a private window): no copy, and the bar comes with the hub's answer as it always did.
      tabsStored = null;
    }
  }
  const copy = readTabsCopy(tabsStored, user);
  return copy && { tabs: copy.projects, tabsAdmin: copy.admin, tabsPortal: copy.portal };
}

/**
 * Keep the hub's answer under the login the hub says it answered: the session's, whatever this page believes (a second
 * tab can still show the last person's page for a moment after someone else signed in).
 */
function saveTabs(user: string | undefined) {
  if (!user || !state.tabs) return;
  const copy = tabsCopy(user, { projects: state.tabs, admin: !!state.tabsAdmin, portal: !!state.tabsPortal });
  if (copy === tabsStored) return;
  tabsStored = copy;
  try {
    localStorage.setItem(TABS_COPY_KEY, copy);
  } catch {
    // Storage full or refused: the next load asks first, as before.
  }
}

/** The login is gone: its bar is not the next person's to see. */
function forgetTabs() {
  tabsEpoch++;
  tabsAsked = false;
  tabsStored = null;
  try {
    localStorage.removeItem(TABS_COPY_KEY);
  } catch {
    // Nothing was kept.
  }
}

function forgetProjects(listed: ReadonlySet<string>) {
  forgetPageCaches(listed);
  for (const store of [localStorage, sessionStorage]) {
    try {
      const gone: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        const p = k ? keyProject(k, SCOPED_NAMES) : undefined;
        if (k && p && !listed.has(p)) gone.push(k);
      }
      for (const k of gone) store.removeItem(k);
    } catch {
      // Storage refused (a private window): nothing was kept.
    }
  }
}

/**
 * A whole state, from the socket or a fetch: the page is signed in. The first one starts its notifications. Not after a
 * logout: a state still on its way from the old socket does not sign the page back in.
 */
function gotState(next: AppState) {
  if (state.auth === 'needed' || state.auth === 'elsewhere') return;
  if (!tabsAsked) loadTabs();
  // w6336: the parts a reconnect left out as unchanged come from the page's own copy (shared/pageParts.ts); w5907: a
  // delta lays the changed sessions on the page's own, and the older ones views fetched stay. w6763: a first connect's
  // delta lands on the saved copy (shared/pageCache.ts), drawn or not.
  const base = state.shell === null && state.app ? state.app : (pageBoot?.base ?? state.app);
  const got = applyState(base, next, fetchedSessions);
  if (!got) {
    // Only what changed, and nothing to lay it on (cannot happen: the page sends its rev and hashes only with a state): fetch it all.
    pageBoot = undefined;
    void api.state(SOCKET_FAILURE_CHECK_MS).then(gotState, () => {});
    return;
  }
  pageBoot = undefined;
  stateAt = Date.now();
  // w8938: the bar with the page's first paint, from this browser's copy, until the hub's answer lands.
  set({ app: got.app, auth: 'ok', shell: null, ...savedTabs(got.app.me?.userId) });
  rememberPortalUrls(got.app.config);
  if (got.missing.length) void fetchSessions(got.missing, false);
  if (!notificationsStarted) {
    notificationsStarted = true;
    void initNotifications();
    void warmOfflineShell();
  }
  savePageSoon();
}

let notificationsStarted = false;

// ---------- the saved copy (w6763) ----------

/** The saved copy this page booted with, until its first live state has landed on it. */
let pageBoot: PageBoot | undefined;
/** When the saved copy was on screen (performance.now()), for the ready report. */
let shellDrawnAt: number | undefined;
const pageBuild = document.querySelector<HTMLMetaElement>(`meta[name="${BUILD_META}"]`)?.content || undefined;
let savedAt = 0;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let unsaved = false;

/** Save the live state: at once when the copy is older than PAGE_CACHE_SAVE_EVERY_MS, else then. A hidden tab waits for its next look. */
function savePageSoon() {
  unsaved = true;
  if (saveTimer || document.visibilityState === 'hidden') return;
  saveTimer = setTimeout(savePageNow, Math.max(0, savedAt + PAGE_CACHE_SAVE_EVERY_MS - Date.now()));
}

function savePageNow() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  if (!unsaved || state.auth !== 'ok' || state.shell !== null || !state.app) return;
  const rec = cacheRecord(state.app, pageBuild, Date.now());
  if (!rec) return;
  unsaved = false;
  savedAt = rec.savedAt;
  writePageCache(rec);
}

/** `signedOut`: the login is gone, so every project's copy goes (w8913), not only this page's. */
function forgetPageCache(signedOut = false) {
  pageBoot = undefined;
  unsaved = false;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  clearPageCache(signedOut);
  // The other projects' pages kept mounted were this login's (w8989).
  forgetKeptLive();
  // The other projects' chats kept for a tab switch were this login's: the next one starts with none.
  if (signedOut) forgetKeptChats();
}

// A tab being hidden or closed saves what it shows now (the next load then lays the least on it); one coming back saves as it changes.
document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? savePageNow() : unsaved && savePageSoon()));
addEventListener('pagehide', savePageNow);

/** Older sessions views fetched by id (wantSession): kept across new states until the page reloads. */
const fetchedSessions = new Set<string>();

async function fetchSessions(ids: string[], extra: boolean) {
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    try {
      const got = await api.sessions(chunk);
      const found = new Set(got.map((x) => x.id));
      if (extra) for (const id of found) fetchedSessions.add(id);
      set((s) => {
        if (!s.app) return {};
        const byId = sessionIndex(s.app.sessions);
        // A live event may have brought a newer copy meanwhile: that one stays.
        const added = got.filter((x) => !byId.has(x.id));
        const sessions = added.length ? [...s.app.sessions, ...added] : s.app.sessions;
        const sessionLookups = { ...s.sessionLookups };
        for (const id of chunk) {
          if (found.has(id)) delete sessionLookups[id];
          else if (sessionLookups[id]) sessionLookups[id] = 'none';
        }
        return { app: { ...s.app, sessions }, sessionLookups };
      });
    } catch {
      // Unreachable: let a view ask again (wantSession) rather than say "not found".
      set((s) => ({ sessionLookups: Object.fromEntries(Object.entries(s.sessionLookups).filter(([id]) => !chunk.includes(id))) }));
    }
  }
}

/** Older sessions a place lists ("+N older", w5907): fetched once, then shown with the rest. */
export function loadSessions(ids: string[]) {
  const byId = state.app ? sessionIndex(state.app.sessions) : undefined;
  const want = ids.filter((id) => !state.sessionLookups[id] && !byId?.has(id));
  if (!want.length) return;
  set((s) => ({ sessionLookups: { ...s.sessionLookups, ...Object.fromEntries(want.map((id) => [id, 'loading' as const])) } }));
  void fetchSessions(want, true);
}

/**
 * A view shows this session (w5907): when the page's state left it out (finished and older than the page's window),
 * fetch it. Call from an effect; sessionLookups says `loading` meanwhile and `none` when the server has no such session.
 */
export function wantSession(id: string | undefined) {
  if (!id || !state.app || sessionIndex(state.app.sessions).has(id) || state.sessionLookups[id]) return;
  set((s) => ({ sessionLookups: { ...s.sessionLookups, [id]: 'loading' } }));
  void fetchSessions([id], true);
}

/** A socket attempt not open by then (w5318: a Funnel attempt can hang) no longer holds the page: it fetches the state. */
export const BOOT_FETCH_AFTER_MS = 2500;

export async function boot() {
  const my = epoch;
  // w8946: on a portal-only hub, a non-portal multi-project login at `/` uses MasterView directly with no hub socket.
  if (state.tabsCurrent === 'portal' && BASE === '' && state.tabs && !state.tabsPortal) {
    if (state.tabs.length === 1) {
      switchProject(state.tabs[0].path, true);
      return;
    }
    if (state.tabs.length >= 2) {
      stopSocket();
      setMasterOpen(true);
      set({ auth: 'ok', app: null, shell: null });
      return;
    }
  }
  // w5861: the socket's first message is the whole state (megabytes at thousands of sessions), and the page used to
  // fetch /api/state first as well: two copies before the page was connected, 5-10 s over Funnel. Now the socket's is
  // the one. A failed attempt fetches the state (onFailure: signed out shows the login), and so does an attempt that
  // has not opened after BOOT_FETCH_AFTER_MS; an open socket is already sending it.
  // w6763: the saved copy first (tens of ms): drawn at once when it is this build's, and either way the first socket
  // sends its rev and hashes, so the first state is only what changed since it was saved.
  if (!state.app && state.auth === 'unknown') {
    // w8913: a tab opened again draws what the page kept of it, in the same task as the click; else the saved copy.
    const kept = keptPages.get(BASE);
    keptPages.delete(BASE);
    const saved = kept ?? (await readPageCache(PAGE_CACHE_READ_WAIT_MS));
    // w8913: the page moved to another project meanwhile; that project's boot() reads its own copy.
    if (my !== epoch) return;
    pageBoot = bootFrom(saved, pageBuild, Date.now());
    if (pageBoot?.show && !state.app && state.auth === 'unknown') {
      set({ app: pageBoot.base, auth: 'ok', shell: pageBoot.savedAt, ...savedTabs(pageBoot.user) });
      requestAnimationFrame(() => setTimeout(() => (shellDrawnAt ??= performance.now()), 0));
    }
  }
  stopSocket();
  startSocket();
  await new Promise((r) => setTimeout(r, BOOT_FETCH_AFTER_MS));
  if (my !== epoch) return;
  if ((state.app && state.shell === null) || (state.auth !== 'unknown' && state.shell === null) || state.ws === 'open') return;
  try {
    const app = await api.state(SOCKET_FAILURE_CHECK_MS);
    if (!state.app || state.shell !== null) gotState(app);
  } catch (e) {
    // Signed out: the unauthorized handler showed the login. Unreachable: the socket loop keeps trying.
    if (!(e instanceof UnauthorizedError) && state.auth !== 'elsewhere') toastError(e);
  }
}

// ---------- switching projects (w8913) ----------

/** Bumped on each tab switch: a boot() of the project the page left stops at its next step. */
let epoch = 0;
/** Where each project's page was (its `#/...` route, by PAGE_PATH): a tab opens again where it was left. */
const lastRoute = new Map<string, string>();
// w8997: the All projects view's Dispatcher and Workers (`#/portal/...`) are no route of the project's own page: its tab
// opened again shows where the project was left, never them.
const keepRoute = () => {
  if (!isPortalHash(location.hash)) lastRoute.set(PAGE_PATH, location.hash);
};
keepRoute();
addEventListener('hashchange', keepRoute);
// w8989: a page kept hidden shows where it was left, which is where its tab opens it again (switchProject): lastRoute.
setKeptHash((base) => (base === BASE ? undefined : (lastRoute.get(`${base}/`) ?? '')));

/**
 * w8913 (ben, 2026-12-09: "when i click a tab the whole app seems to reload. it should be more like claude app and feel
 * seamless switching between things"): move the page to the project at `path` (`/` or `/p/<id>/`, a tab's path) with no
 * page load. The tab bar stays; the project's page draws its saved copy at once when it has one (w6763), and its socket's
 * first state lays only what changed on it, as on a load. `replace`: no new history entry (a redirect, not a click).
 *
 * Any place a person moves between projects goes through here, so a later page that is no project's own (a view across
 * projects) is one more path for the tab bar and this switch, not a second way to move.
 */
export function switchProject(path: string, replace = false, hash?: string) {
  if (baseOf(path) === BASE) {
    // The page's own project: only the route moves (a card's request link in the All projects view, w8983). w8997: from
    // the All projects view's Dispatcher or Workers, the project's tab goes back to its own page, where it was left.
    const to = hash ?? (isPortalHash(location.hash) ? (lastRoute.get(path) ?? '#/') : undefined);
    if (to !== undefined) {
      if (to === '') {
        history.pushState(null, '', path);
        dispatchEvent(new HashChangeEvent('hashchange'));
      } else {
        location.hash = to;
      }
    }
    return;
  }
  const url = path + (hash ?? lastRoute.get(path) ?? '');
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
  enterProject();
}

// The browser's back and forward between projects (a hash move within one is the page's own route).
addEventListener('popstate', () => {
  if (baseOf(location.pathname) !== BASE) enterProject();
});

/**
 * w8913 (ben: "feel seamless switching between things"): the chats a project's page had loaded, kept while another tab is
 * up, by the project's base. A tab opened again draws them at once instead of "Loading the conversation…", then each one
 * that opens fetches its newest events again (staleChats), as a reconnect does: its socket was closed meanwhile.
 */
const keptChats = new Map<string, { transcripts: StoreState['transcripts']; loaded: StoreState['loaded']; order: string[] }>();
/** Chats drawn from keptChats that have not been fetched again since. */
const staleChats = new Set<string>();

function forgetKeptChats() {
  keptChats.clear();
  staleChats.clear();
  keptPages.clear();
  readAheadFor = undefined;
}

/**
 * w8913 (the live tabs probe on 3c0d870: a tab opened again was up 330-400 ms after its click, the 400 ms the boot waits
 * for IndexedDB): each project's last state, by base, kept in memory while another tab is up, so boot() draws it with no
 * wait. A tab left puts its live state here; the other tabs' saved copies are read in ahead once the bar is known
 * (readAhead), so a tab's first open in this page draws at once too when this browser saved one before.
 */
const keptPages = new Map<string, PageCacheRecord>();
/** Whose copies were read ahead: once per login on this page. */
let readAheadFor: string | undefined;

function keepPage(base: string) {
  const rec = state.auth === 'ok' && state.shell === null && state.app ? cacheRecord(state.app, pageBuild, Date.now()) : undefined;
  if (rec) keptPages.set(base, rec);
}

function readAhead(tabs: readonly ProjectTab[], user: string) {
  if (readAheadFor === user) return;
  readAheadFor = user;
  for (const t of tabs) {
    const base = baseOf(t.path);
    if (base === BASE || keptPages.has(base)) continue;
    void readPageCache(5_000, base.slice(3)).then((raw) => {
      const r = raw as PageCacheRecord | undefined;
      // A copy of this login only, and never over what a tab left meanwhile (newer).
      if (readAheadFor !== user || r?.user !== user || base === BASE || keptPages.has(base) || !bootFrom(r, pageBuild, Date.now())?.show) return;
      keptPages.set(base, r);
    });
  }
}

function keepChats(base: string) {
  // On screen when the tab was left, then the cached ones, newest last (what openSession's KEEP_CLOSED trims from).
  const order = [...closedSessions, ...openSessions.keys()].filter((id, i, all) => state.loaded[id] && all.lastIndexOf(id) === i).slice(-KEEP_CLOSED);
  if (!order.length) return void keptChats.delete(base);
  const transcripts: StoreState['transcripts'] = {};
  const loaded: StoreState['loaded'] = {};
  for (const id of order) {
    if (!state.transcripts[id]) continue;
    transcripts[id] = state.transcripts[id];
    loaded[id] = true;
  }
  keptChats.set(base, { transcripts, loaded, order: order.filter((id) => loaded[id]) });
}

/**
 * w8989 (the live tabs probe on 20050d8: Final Factory opened again was on screen 160 ms after its click, all of it its
 * page drawn anew from the kept state): the pages of the last KEEP_MOUNTED projects opened stay mounted, hidden
 * (React's <Activity>, App.tsx ProjectPage), each reading the state it was left with (useStore, PageBaseContext). A tab
 * opened again puts that same state back and shows its page: nothing on it is drawn again, and its socket's first state
 * lays only what changed meanwhile, as on a load. A hidden page's effects are ended (its chats, timers and listeners) and
 * the page has one socket, the shown project's. Sign-out forgets them all (forgetPageCache).
 */
export const KEEP_MOUNTED = 6;
interface LivePage {
  state: StoreState;
  /** The chats it had loaded, as keepChats: each is fetched again when it opens. */
  order: string[];
  pageBoot: PageBoot | undefined;
  leftAt: number;
}
const keptLive = new Map<string, LivePage>();
/** The projects whose pages are mounted, by base, in the order first mounted (a page never moves in the DOM). */
let mountedList: readonly string[] | undefined;
/** Read at each call: the first project's base is the one the page opened on (a module constant would keep it, w8913). */
const mountedNow = () => (mountedList ??= [BASE]);
const mountedListeners = new Set<() => void>();
function setMounted(next: readonly string[]) {
  const mounted = mountedNow();
  if (next.length === mounted.length && next.every((b, i) => b === mounted[i])) return;
  mountedList = next;
  for (const l of mountedListeners) l();
}
function subscribeMounted(l: () => void) {
  mountedListeners.add(l);
  return () => void mountedListeners.delete(l);
}
/** The bases of the project pages mounted (App.tsx ProjectPage): the one shown is BASE, every other one is kept hidden. */
export function useMountedPages(): readonly string[] {
  return useSyncExternalStore(subscribeMounted, mountedNow);
}

function keepLive(base: string) {
  if (state.auth !== 'ok' || !state.app) return void keptLive.delete(base);
  const order = [...closedSessions, ...openSessions.keys()].filter((id, i, all) => state.loaded[id] && all.lastIndexOf(id) === i).slice(-KEEP_CLOSED);
  keptLive.set(base, { state, order, pageBoot, leftAt: Date.now() });
}

/** Mount the page now shown beside the kept ones, dropping the longest unseen past KEEP_MOUNTED and any with no kept state. */
function mountOnly(base: string) {
  let next = mountedNow().filter((b) => b === base || keptLive.has(b));
  if (!next.includes(base)) next = [...next, base];
  while (next.length > KEEP_MOUNTED) {
    const oldest = next.filter((b) => b !== base).sort((a, b) => keptLive.get(a)!.leftAt - keptLive.get(b)!.leftAt)[0];
    keptLive.delete(oldest);
    next = next.filter((b) => b !== oldest);
  }
  setMounted(next);
}

function forgetKeptLive() {
  keptLive.clear();
  setMounted([BASE]);
}

/** Back on a tab whose page was kept mounted: its state as it was left, its page shown, its socket started. */
function returnTo(live: LivePage) {
  keptLive.delete(BASE);
  keptPages.delete(BASE);
  keptChats.delete(BASE);
  const app = live.state.app!;
  // What its first live state lands on: the copy it booted with when that had not been replaced yet, else what it showed.
  pageBoot = live.state.shell !== null && live.pageBoot ? live.pageBoot : bootFrom(cacheRecord(app, pageBuild, live.leftAt), pageBuild, Date.now());
  set({
    ...live.state,
    // The hub's own (the login and its tab bar) are the page's now, not as they were when it was left.
    me: state.me,
    // As it was left when the bar did not change meanwhile: a new copy would draw the page's shell again (Shell reads it).
    tabs: JSON.stringify(live.state.tabs) === JSON.stringify(state.tabs) ? live.state.tabs : state.tabs,
    tabsAdmin: state.tabsAdmin,
    tabsPortal: state.tabsPortal,
    tabsCurrent: state.tabsCurrent,
    portalWaiting: state.portalWaiting,
    ws: 'closed',
    drawer: false,
    shell: live.state.shell ?? live.leftAt,
  });
  mountOnly(BASE);
  dispatchEvent(new HashChangeEvent('hashchange'));
  // w8989 (the live tabs probe on c72ab8e: 169 ms to the screen): the socket starts after the page is drawn, not in the
  // click's task. Its URL carries what the page has (partsHave: the whole ledger as JSON, hashed), megabytes on this one.
  const my = epoch;
  requestAnimationFrame(() =>
    setTimeout(() => {
      shellDrawnAt ??= performance.now();
      if (my === epoch) void boot();
    }, 0),
  );
}

/** The page's URL now names another project: leave this one (its copy saved) and open that one. */
function enterProject() {
  // w8989: the live tabs probe's breakdown of a switch (e2e/probe/tabs.spec.ts): the store's part, from here to switched.
  performance.mark('fff:tab-switch');
  // Saved under the project being left: the key is read before the base moves.
  savePageNow();
  stopSocket();
  const leaving = BASE;
  if (baseOf(location.pathname) === BASE) return;
  keepPage(leaving);
  keepLive(leaving);
  setBase(location.pathname);
  keepChats(leaving);
  const back = keptChats.get(BASE);
  keptChats.delete(BASE);
  const live = keptLive.get(BASE);
  epoch++;
  scriptAt = performance.now();
  shellDrawnAt = undefined;
  // What the last project's socket sent and the page has not applied yet is that project's.
  cancelAnimationFrame(frame);
  clearTimeout(timer);
  timer = undefined;
  queue.length = 0;
  pageBoot = undefined;
  unsaved = false;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  savedAt = 0;
  stateAt = 0;
  failureFetch = undefined;
  fetchedSessions.clear();
  // The chats on the page left were that project's: its page's effects end with the epoch moved (openSession).
  openSessions.clear();
  closedSessions.length = 0;
  staleChats.clear();
  const order = live?.order ?? back?.order ?? [];
  closedSessions.push(...order);
  for (const id of order) staleChats.add(id);
  if (live) {
    returnTo(live);
    performance.mark('fff:tab-switched');
    return;
  }
  mountOnly(BASE);
  set({
    auth: state.auth === 'needed' ? 'needed' : 'unknown',
    opening: undefined,
    app: null,
    shell: null,
    ws: 'closed',
    transcripts: back?.transcripts ?? {},
    streaming: {},
    loaded: back?.loaded ?? {},
    focusRequestId: null,
    focusWaitId: null,
    focusEvent: null,
    focusDetails: null,
    lightbox: null,
    drawer: false,
    replying: {},
    showLatest: {},
    clearing: {},
    sessionLookups: {},
    answered: {},
    waitOpen: null,
  });
  // The route hooks read the hash again (the new project's, or none).
  dispatchEvent(new HashChangeEvent('hashchange'));
  if (state.auth !== 'needed') void boot();
}

/** The project the page shows ('' for Final Factory): a component keyed on it starts afresh in each project. */
export function useProject(): string {
  return useSyncExternalStore(onBaseChange, () => PROJECT);
}

export async function logout() {
  try {
    await api.logout();
  } finally {
    forgetPageCache(true);
    forgetTabs();
    forgetPortalUrls();
    set({ auth: 'needed', me: undefined, tabs: undefined, tabsAdmin: undefined, tabsPortal: undefined, tabsCurrent: undefined, portalWaiting: undefined, shell: null, transcripts: {}, loaded: {}, streaming: {} });
  }
}

/** Sign in; { pending } when this browser waits for an owner's approval (device approval) and no session was opened. */
export async function login(username: string, password: string): Promise<{ pending?: string }> {
  const r = await api.login(username, password);
  if (r.pending) return { pending: r.error ?? 'This device waits for an owner to approve it.' };
  // Sent here by a page that needs a login first (the Antigravity CLI sign-in's, shared/afterLogin.ts; w8938): back to it,
  // with no boot of this app in between. The wait keeps the form at "Checking…" while the browser leaves; should it not
  // leave, the portal opens as after any login.
  const next = afterLogin(location.search);
  if (next) {
    location.replace(next);
    await new Promise((res) => setTimeout(res, 10_000));
  }
  forgetKeptChats();
  forgetKeptLive();
  // w8946 (Ben's 13:34 note, from the w8938 review): a sign-in lands on All projects, not on one project's page. The tab
  // bar shows the view only to a login that has it (two projects or the portal grant); for anyone else this is a no-op.
  setMasterOpen(true);
  set({ auth: 'unknown', me: undefined, transcripts: {}, loaded: {}, streaming: {} });
  // w8938: this browser holds no copy of the bar after a login, so ask beside the page's state, not after it: the small
  // answer is usually there first, and the bar then draws with the page.
  loadTabs();
  await boot();
  return {};
}

// ---------- ui helpers ----------

export function focusPermission(requestId: string | null) {
  set({ focusRequestId: requestId });
}

/** The request whose card the "Waiting on input" tab scrolls to when it shows (null: done). */
export function focusWait(id: string | null) {
  set({ focusWaitId: id });
}

/** w6825: a question card's answer went through: its receipt and its "Sent" line read this. */
export function noteAnswered(cardId: string, question: string, text: string) {
  set((s) => ({ answered: { ...s.answered, [cardId]: { question, text, at: Date.now() } } }));
}

/** w6825: open this item's card in the Waiting on you list (null: the first one not answered). */
export function openWait(key: string | null) {
  set((s) => ({ waitOpen: key, waitOpenN: s.waitOpenN + 1 }));
}

/** Open the details of this sandbox or machine when its page shows (null: done). */
export function focusDetails(id: string | null) {
  set({ focusDetails: id });
}

/** Reply to a message of this chat (w866): the composer shows it and the next send carries it. */
let replyPresses = 0;
export function startReply(sessionId: string, target: Omit<ReplyTarget, 'n'>) {
  set((s) => ({ replying: { ...s.replying, [sessionId]: { ...target, n: ++replyPresses } } }));
}

/** The composer sent a message: the chat shows its end. */
export function showLatest(sessionId: string) {
  set((s) => ({ showLatest: { ...s.showLatest, [sessionId]: (s.showLatest[sessionId] ?? 0) + 1 } }));
}

/** Hides (or shows again) messages from people the bubble cleared, there and in the sidebar's count alike (w1546). */
export function hidePersonMessages(sessionId: string, ids: string[], hidden: boolean) {
  set((s) => {
    const was = s.clearing[sessionId] ?? [];
    const now = hidden ? [...new Set([...was, ...ids])] : was.filter((id) => !ids.includes(id));
    return { clearing: { ...s.clearing, [sessionId]: now } };
  });
}

/**
 * w9430: a clear still in its undo window, per chat, as the bubble's function that sends it now. The person's next message
 * sends it first (flushPendingClear), so the server lists no [for you] message they just cleared beside that message, and
 * the orchestrator is never told to close one that is already gone.
 */
const pendingClears = new Map<string, () => Promise<unknown>>();

/** The bubble has a clear waiting in its undo window (or none any more: undefined). */
export function setPendingClear(sessionId: string, flush: (() => Promise<unknown>) | undefined) {
  if (flush) pendingClears.set(sessionId, flush);
  else pendingClears.delete(sessionId);
}

/** Sends a clear waiting in its undo window now, before a message of the person's: resolves once the server has it. */
export async function flushPendingClear(sessionId: string): Promise<void> {
  const flush = pendingClears.get(sessionId);
  if (!flush) return;
  pendingClears.delete(sessionId);
  await flush().catch(() => undefined);
}

export function clearReply(sessionId: string) {
  set((s) => {
    if (!s.replying[sessionId]) return {};
    const { [sessionId]: _gone, ...rest } = s.replying;
    return { replying: rest };
  });
}

export function setDrawer(open: boolean) {
  // w8989: a page shown again runs its effects again, each closing the drawer: closed already, nothing to wake.
  if (state.drawer !== open) set({ drawer: open });
}

/** Jump to an event in a session's transcript, loading older history if it is not there yet. */
export function focusEvent(sessionId: string, seq: number) {
  set({ focusEvent: { sessionId, seq } });
  const have = state.transcripts[sessionId];
  if (!have?.length || have[0].seq > seq) void loadFrom(sessionId, Math.max(1, seq - 20));
}

export function clearFocusEvent() {
  set({ focusEvent: null });
}

async function loadFrom(sessionId: string, seq: number) {
  try {
    const events = await api.eventsFrom(sessionId, seq);
    set((s) => ({
      transcripts: { ...s.transcripts, [sessionId]: mergeEvents(s.transcripts[sessionId], events) },
      loaded: { ...s.loaded, [sessionId]: true },
    }));
  } catch (e) {
    toastError(e);
  }
}

export function openLightbox(items: LightboxItem[], index = 0) {
  set({ lightbox: { items, index } });
}

export function closeLightbox() {
  set({ lightbox: null });
}

let toastSeq = 0;
export function toast(text: string, tone: Toast['tone'] = 'info') {
  const id = ++toastSeq;
  set((s) => ({ toasts: [...s.toasts, { id, text, tone }] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), tone === 'error' ? 7000 : 3500);
}

export function toastError(e: unknown) {
  if (e instanceof UnauthorizedError) return;
  toast(e instanceof Error ? e.message : String(e), 'error');
}

/** Run an API call, surfacing failures as a toast. Returns undefined on failure. */
export async function attempt<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    toastError(e);
    return undefined;
  }
}

// Seed a freshly started session into state so navigation works before its WS event lands.
export function upsertSession(session: SessionInfo) {
  applyEvent({ type: 'session', session });
}

export function upsertMachine(machine: import('../../shared/types').Machine) {
  applyEvent({ type: 'machine', machine });
}

export function upsertStanding(agent: import('../../shared/types').StandingAgent) {
  applyEvent({ type: 'standing', agent });
}

/** Drop a session's cached transcript and fetch it again (after a reset). */
export function reloadTranscript(sessionId: string) {
  set((s) => ({
    transcripts: omit(s.transcripts, sessionId),
    loaded: omit(s.loaded, sessionId),
    streaming: omit(s.streaming, sessionId),
  }));
  void loadTranscript(sessionId);
}
