// What waits on the user, everywhere at once (w6825): one list and order (shared/waiting.ts onYou), worked out once per state
// by OnYouProvider in the shell. The orchestrator page's right panel and its "Waiting on you" page show it, the Dispatcher's
// Waiting on input tab shows it as its "Waiting on you" section, the sidebar's Needs you block lists its first rows, and the
// phone's bell, the header's "N waiting on you" button and the browser title count it.
import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import type { AppState, SessionInfo } from '../../shared/types';
import { onYou, type OnYou, type OnYouItem, type WaitingItem } from '../../shared/waiting';
import { splitMedia } from '../../shared/ask';
import { cardQuestions } from '../../shared/questionCard';
import { summarizeToolInput, toolDisplayName } from './components/toolSummary';
import { isPortalHash } from '../../shared/ledgerScope';
import { forgetTabWaiting, openWait, PageBaseContext, sessionIndex, setTabWaiting, useStore } from './store';
import { BASE } from './base';
import { isOpenWork, navigate, useNow, useWorkLive, type Route } from './util';

export interface AttentionItem {
  key: string;
  kind: OnYouItem['kind'];
  /** Who or what: the agent, the standing agent, the request, the question. */
  title: string;
  /** What it wants, in one line. */
  detail: string;
  at: string;
  item: OnYouItem;
  /** Opens it in the Waiting on you list, its card open. */
  open: () => void;
}

/**
 * Where a session's conversation is shown: your own orchestrator on the home page, someone else's on theirs, the
 * dispatcher on its page (docs/orchestrators.md).
 */
export function sessionRoute(s: SessionInfo, app: Pick<AppState, 'orchestratorId' | 'portalOrchestratorId'>): Route {
  if (s.id === app.orchestratorId) return { view: 'home' };
  if (s.id === app.portalOrchestratorId) return { view: 'portal-home' };
  if (s.kind === 'orchestrator' && s.orchestratorRole === 'personal' && !s.portal && s.requestedBy) return { view: 'chat', userId: s.requestedBy.userId };
  if (s.kind === 'orchestrator' && s.orchestratorRole === 'dispatcher') return { view: 'dispatcher', tab: 'conversation' };
  if (s.standingId) return { view: 'agent', agentId: s.standingId, tab: 'conversation' };
  if (s.machineId && s.machineSandbox) return { view: 'msandbox', machineId: s.machineId, sandboxId: s.machineSandbox, sessionId: s.id };
  if (s.machineId) return { view: 'machine', machineId: s.machineId, sessionId: s.id };
  return { view: 'session', sessionId: s.id };
}

/** The window width from which the list is the home page's right panel (App.tsx's `wide`). */
export const WIDE_QUERY = '(min-width: 1280px)';

/** Open the Waiting on you list at this item: the home page's panel when the window is wide, else the list's own page. */
export function openOnYou(key: string | null) {
  openWait(key);
  const portal = isPortalHash(location.hash);
  navigate(
    window.matchMedia(WIDE_QUERY).matches
      ? portal
        ? { view: 'portal-home' }
        : { view: 'home' }
      : portal
        ? { view: 'waiting', portal: true }
        : { view: 'waiting' },
  );
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Who a permission prompt is from, as its row and card name it. */
export function promptFrom(s: SessionInfo | undefined, app: AppState): string {
  if (!s) return 'An agent';
  if (s.id === app.orchestratorId) return 'Your orchestrator';
  if (s.kind === 'orchestrator') return 'The dispatcher';
  // The line says whose worker it is when it is not yours (w891: an owner answers any).
  const forOther = s.kind === 'worker' && s.requestedBy && s.requestedBy.userId.toLowerCase() !== app.me?.userId.toLowerCase() ? ` (for ${s.requestedBy.displayName})` : '';
  return `${s.title}${forOther}`;
}

/** What a request in the list asks, in one line. */
function waitLine(i: WaitingItem): string {
  const w = i.w;
  if (i.ask === 'approve') return `Approve or decline ${w.id}`;
  const cq = cardQuestions(w);
  if (cq.asks.length) return `Answer ${w.id}: ${clip(splitMedia(cq.asks[0].question).text, 90)}`;
  if (w.question) return `Answer ${w.id}: ${clip(w.question.text, 90)}`;
  if (w.flag) return `Answer ${w.id}: ${clip(w.flag.text, 90)}`;
  if (w.needsYou && !w.needsYou.answered) return `Answer ${w.id}: ${clip(w.needsYou.question, 90)}`;
  return `${w.id}: ${clip(i.text, 90)}`;
}

/** Each item of the list with the words its row says (the sidebar's Needs you, the bell's tooltip). */
export function attentionRows(app: AppState, list: OnYou): AttentionItem[] {
  const byId = sessionIndex(app.sessions);
  return list.items.map((it) => {
    const open = () => openOnYou(it.key);
    switch (it.kind) {
      case 'permission': {
        const s = byId.get(it.sessionId);
        const p = s?.pendingPermissions.find((x) => x.requestId === it.requestId);
        const what = p ? summarizeToolInput(p.toolName, p.input) : '';
        return { key: it.key, kind: it.kind, title: promptFrom(s, app), detail: p ? `Allow ${toolDisplayName(p.toolName).tool}${what ? `: ${what}` : '?'}` : 'Allow a tool?', at: it.at, item: it, open };
      }
      case 'delegation': {
        const d = app.delegations.find((x) => x.id === it.delegationId);
        return { key: it.key, kind: it.kind, title: d?.agentName ?? 'A standing agent', detail: `Wants a worker: ${d?.title ?? ''}`, at: it.at, item: it, open };
      }
      case 'wait':
        return { key: it.key, kind: it.kind, title: it.item.w.title, detail: waitLine(it.item), at: it.at, item: it, open };
      case 'ask':
        return { key: it.key, kind: it.kind, title: it.item.w?.title ?? 'Your orchestrator asks', detail: `Answer your orchestrator: ${clip(it.item.a.ask.question, 90)}`, at: it.at, item: it, open };
    }
  });
}

export interface OnYouState {
  list: OnYou;
  rows: AttentionItem[];
}

const EMPTY: OnYouState = { list: { items: [], queue: [], others: [] }, rows: [] };
const OnYouContext = createContext<OnYouState>(EMPTY);

/**
 * Works the list out once for the whole page (it needs the requests' live states, shared/workState.ts), and again when the
 * state or the clock (every 15 s, for waits that turn stale) moves. Its children are passed through unchanged, so only the
 * places that read the list render again.
 */
export function OnYouProvider({ app, children }: { app: AppState | null; children: ReactNode }) {
  if (!app) return <OnYouContext.Provider value={EMPTY}>{children}</OnYouContext.Provider>;
  return <Computed app={app}>{children}</Computed>;
}

function sameOnYou(a: OnYouState, b: OnYouState): boolean {
  if (a.rows.length !== b.rows.length || a.list.items.length !== b.list.items.length || a.list.queue.length !== b.list.queue.length || a.list.others.length !== b.list.others.length) return false;
  for (let i = 0; i < a.rows.length; i++) {
    const x = a.rows[i];
    const y = b.rows[i];
    if (x.key !== y.key || x.title !== y.title || x.detail !== y.detail || x.at !== y.at) return false;
  }
  for (let i = 0; i < a.list.items.length; i++) {
    const x = a.list.items[i];
    const y = b.list.items[i];
    if (x.key !== y.key || x.holds !== y.holds || x.at !== y.at) return false;
    if (x.kind === 'wait' && y.kind === 'wait' && (x.item.w !== y.item.w || x.item.live.state !== y.item.live.state || x.item.live.why !== y.item.live.why)) return false;
  }
  for (let i = 0; i < a.list.queue.length; i++) {
    const x = a.list.queue[i];
    const y = b.list.queue[i];
    if (x.w !== y.w || x.since !== y.since || x.live.state !== y.live.state) return false;
  }
  for (let i = 0; i < a.list.others.length; i++) {
    const x = a.list.others[i];
    const y = b.list.others[i];
    if (x.w !== y.w || x.since !== y.since || x.live.state !== y.live.state) return false;
  }
  return true;
}

function Computed({ app, children }: { app: AppState; children: ReactNode }) {
  const now = useNow(15_000);
  const work = app.work;
  const open = useMemo(() => (work ?? []).filter(isOpenWork), [work]);
  const live = useWorkLive(app, open, now);
  const prev = useRef<OnYouState>(EMPTY);
  const value = useMemo<OnYouState>(() => {
    if (!app.me) return (prev.current = EMPTY);
    const me = app.me;
    const reviewer = !!app.intake?.reviewerIds.some((id) => id.toLowerCase() === me.userId.toLowerCase());
    const list = onYou({
      sessions: app.sessions,
      delegations: app.delegations,
      work: open,
      allWork: work ?? [],
      live,
      me: { userId: me.userId, displayName: me.displayName, reviewer, role: me.role },
      orchestratorId: app.orchestratorId,
    });
    const next: OnYouState = { list, rows: attentionRows(app, list) };
    if (sameOnYou(prev.current, next)) return prev.current;
    prev.current = next;
    return next;
  }, [app.sessions, app.delegations, app.me, app.intake, app.orchestratorId, open, work, live]);
  // w9032: the tab bar's badge for this page's project follows this list as the live state moves (a hidden page's effects
  // are ended, so only the shown page sets it).
  const base = useContext(PageBaseContext);
  const n = value.list.items.length;
  // w11643: not from the saved copy a page draws before its live state: what it holds may be answered since.
  const counted = useStore((s) => s.shell === null) && !!app.me;
  useEffect(() => {
    if (!counted) return;
    setTabWaiting(base ?? BASE, n);
    return () => forgetTabWaiting(base ?? BASE);
  }, [base, n, counted]);
  return <OnYouContext.Provider value={value}>{children}</OnYouContext.Provider>;
}

/** The list, its count (`rows.length`) and its rows' words, as the shell worked them out. */
export function useOnYou(): OnYouState {
  return useContext(OnYouContext);
}

/** The list's rows (one per item, in its order): every count and list of what waits on the user reads this. */
export function useAttention(_app?: AppState | null): AttentionItem[] {
  return useContext(OnYouContext).rows;
}
