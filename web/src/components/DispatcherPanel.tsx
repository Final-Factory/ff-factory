import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { FLAG_LABEL, type AppState, type IntakeSummary, type WorkItem, type WorkPriority } from '../../../shared/types';

/** The priorities the dashboard sets (w2049), highest first. */
const PRIORITY_CHOICES: readonly WorkPriority[] = ['frantic', 'urgent', 'high', 'normal', 'low'];
import { decisionOf } from '../../../shared/decision';
import { latestLine } from '../../../shared/latestLine';
import { api } from '../api';
import { effectivePriority, raisedWhy } from '../../../shared/effectivePriority';
import { isMine, ledgerOrder } from '../../../shared/workOrder';
import { WORK_LIVE_LABEL, WORK_LIVE_STATES, liveCounts, type WorkLive, type WorkLiveState } from '../../../shared/workState';
import { gatesName, gatesOf } from '../../../shared/blockers';
import { groupLine, namesReporter, namesRequesters, sourceLabel, untrustedLabel } from '../../../shared/workLabels';
import { FFBOX_LAN_LABEL, ffboxConversationHref, isFfboxConversationId } from '../../../shared/ffboxLinks';
import { sessionRoute, useOnYou } from '../attention';
import { attempt, focusWait, reloadTranscript, sessionIndex, sessionsByIds, toast } from '../store';
import { CostChip, RequestSpendBlock, SpendTab, useSpendSummary } from './Spend';
import { contextGlance, dispatcherGlance, useWorkLive, fmtCost, fmtRelative, href, isBusy, isOpenWork, lsGet, lsSet, navigate, shownEl, useNow, workLabel, workTone, type Tone } from '../util';
import { Markdown } from './Markdown';
import { SessionView } from './SessionView';
import { PermissionCard } from './Transcript';
import { accountOf, sessionAccountName } from './SystemMeters';
import { Chip, Confirm, Dot, Icon, Menu, ModelChip, TabRow, ToggleChip } from './ui';
import { TimersButton } from './Timers';
import { IntakeApproveCard, WaitingTab } from './WaitingTab';
import { ownerAnswersFor } from '../../../shared/waiting';
import { useKeepScroll } from '../scrollKeep';
import { linkedExtra, REVEAL_REQUEST_EVENT, workRowId } from '../../../shared/ledgerLink';
import { ReportPage, ReportsTab, WorkReports } from './Reports';
import { inLedger, scopeWork, type LedgerScope } from '../../../shared/ledgerScope';
import { dispatcherIn, usePortalViews } from '../ledgerScope';

const CiMetricsTab = lazy(() => import('./CiMetrics').then((m) => ({ default: m.CiMetricsTab })));

type Tab = 'requests' | 'waiting' | 'intake' | 'reports' | 'spend' | 'ci' | 'conversation';

const names = (w: WorkItem) => w.requesters.map((r) => r.displayName).join(', ');

const pendingApproval = (w: WorkItem) => w.approval?.state === 'pending' && isOpenWork(w);

/** The triage in two words: "obvious bug", "needs a human", "asked by a person", "follow-up". */
export const triageLabel: Record<NonNullable<WorkItem['triage']>['class'], string> = {
  'obvious-bug': 'obvious bug',
  'needs-human': 'needs a human',
  person: 'asked by a person',
  'follow-up': 'follow-up',
  regression: 'nightly regression',
  'ffbox-desync': 'FFBox desync PR',
  'ffbox-crash': 'FFBox crash or hang',
};

/** What a pending intake request waits for, as its status reads. */
const waitingLabel = (w: WorkItem) => (w.triage?.class === 'needs-human' ? 'Needs a human' : 'Awaiting approval');
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A row's status in words (w319): "Needs a human" only while it waits; then who approved or declined it and when, or that
 * it closed by itself. Past approval, a working or finished request shows its status and the approval after it.
 */
function statusText(w: WorkItem): string {
  const d = decisionOf(w);
  if (w.autoClosed) return 'Auto-closed';
  if (pendingApproval(w)) return waitingLabel(w);
  if (!d) return workLabel[w.status];
  if (d.state === 'declined') return cap(d.text);
  if (d.state === 'approved' || d.state === 'auto-approved') return w.status === 'new' || w.status === 'queued' ? cap(d.text) : `${workLabel[w.status]} · ${d.text}`;
  return workLabel[w.status];
}

/** Where the dispatcher's input would be: nobody chats with it, a person talks to their own orchestrator (docs/orchestrators.md). */
function TalkToYourOrchestrator() {
  return (
    <>
      Nobody writes to the dispatcher.{' '}
      <a href={href({ view: 'home' })} data-testid="talk-to-orchestrator">
        Talk to your orchestrator
      </a>
      : it files work with the dispatcher for you.
    </>
  );
}

/**
 * The dispatcher (docs/orchestrators.md): the ledger of everyone's requests with what was decided and who works on
 * them, the intake from Discord and FFBox (docs/intake.md), and its conversation, which only the owner writes to.
 * `tab`: "intake", "conversation", or a request id to open.
 */
/**
 * Bring a request's row into view when a link opens it (a notice, or an id in a chat, w6216), and leave the list alone
 * when its top already shows: the row opens expanded, often taller than the panel, and `scrollIntoView` 'nearest' then
 * scrolled it to the top even from in view, cutting the filter chips above it in half (the ui-critic's s8, w6216).
 */
function revealRow(row: HTMLElement | null) {
  if (!row) return;
  let box: HTMLElement | null = row.parentElement;
  while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
  const view = box ? box.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  const top = row.getBoundingClientRect().top;
  if (top >= view.top && top <= view.bottom - 48) return;
  row.scrollIntoView({ block: 'nearest' });
}

export function DispatcherPanel({ app, tab, onClose, scope = 'project', portalOnly = false }: { app: AppState; tab?: string; onClose?: () => void; scope?: LedgerScope; portalOnly?: boolean }) {
  const now = useNow(15_000);
  const [confirmReset, setConfirmReset] = useState(false);
  const session = app.dispatcherId ? sessionIndex(app.sessions).get(app.dispatcherId) : undefined;
  const portalViews = usePortalViews();
  const portal = scope === 'portal';
  // w8997: a request named in the address is listed in its own ledger's Dispatcher: the All projects one for a portal
  // request, the project's for the others. A login without All projects' views sees a portal request in the project's.
  const named = useMemo(() => (tab && /^w\d+$/.test(tab) ? app.work?.find((w) => w.id === tab) : undefined), [app.work, tab]);
  const elsewhere = !!named && !inLedger(named, scope) && (portal || portalViews);
  useEffect(() => {
    if (elsewhere && named) navigate(dispatcherIn(portal ? 'project' : 'portal', named.id), true);
  }, [elsewhere, named, portal]);
  // Open requests first (questions, new, queued, active), then the closed ones; the viewer's own first within each (shared/workOrder.ts).
  // w8997: only this scope's ledger (shared/ledgerScope.ts), with the one request the address names when it has no other place.
  const work = useMemo(() => {
    const scoped = portalViews || portal ? scopeWork(app.work, scope) : (app.work ?? []);
    return ledgerOrder(named && !scoped.includes(named) && !elsewhere ? [...scoped, named] : scoped, app.me?.userId);
  }, [app.work, app.me?.userId, portalViews, portal, scope, named, elsewhere]);
  const { open, stalled, closed, waiting } = useMemo(() => {
    const open: WorkItem[] = [];
    const stalled: WorkItem[] = [];
    const closed: WorkItem[] = [];
    let waiting = 0;
    for (const w of work) {
      if (isOpenWork(w)) open.push(w);
      else if (w.status === 'stalled') stalled.push(w);
      else closed.push(w);
      if (pendingApproval(w)) waiting++;
    }
    return { open, stalled, closed, waiting };
  }, [work]);
  // A report's page (w2541) is "rN", under the Reports tab.
  const reportId = tab && /^r\d+$/.test(tab) ? tab : undefined;
  const picked: Tab = tab === 'conversation' ? 'conversation' : tab === 'waiting' ? 'waiting' : tab === 'intake' ? 'intake' : tab === 'reports' || reportId ? 'reports' : tab === 'spend' ? 'spend' : tab === 'ci' ? 'ci' : 'requests';
  // w8997: the All projects Dispatcher lists the portal's requests and the dispatcher's own conversation (its log); the
  // tabs of the whole page (everyone's waits, intake, reports, spend) stay on the project's.
  // w11855: on a portal-only hub there is no project tab, so the portal Dispatcher also owns the Waiting on input tab.
  const showWaitingTab = !portal || portalOnly;
  const current: Tab = portal && picked !== 'conversation' && !(portalOnly && picked === 'waiting') ? 'requests' : picked;
  const focus = tab && /^w\d+$/.test(tab) && !elsewhere ? tab : undefined;
  const setTab = (t: Tab) => navigate(dispatcherIn(scope, t === 'requests' ? undefined : t), true);
  const owner = app.me?.role === 'owner';
  const live = useWorkLive(app, work, now);
  const glance = dispatcherGlance(session, open, live, app.me?.userId);
  // Everything waiting on a person, in one queue (w1228), counted by the one list every count reads (w6825, shared/waiting.ts
  // onYou): the tab, its badge, its tooltip and the banner agree with the panel, the sidebar, the bell and the browser title.
  const { list } = useOnYou();
  const totals = { total: list.items.length + list.others.length, onMe: list.items.length, onOthers: list.others.length };
  const onMe = totals.onMe;
  const account = session ? accountOf(app, session.id) : undefined;
  // Its context and last compaction (w535).
  const ctx = session ? contextGlance(session, now) : undefined;

  return (
    <section className={`sb-panel sa-panel dispatcher-panel${portal ? ' dispatcher-portal' : ''}`} data-testid={portal ? 'dispatcher-portal' : 'dispatcher-project'}>
      <header className="sb-head">
        <div className="sb-head-top">
          {onClose && (
            <button className="btn btn-ghost btn-icon" onClick={onClose} title="Close" aria-label="Close">
              <Icon name="back" />
            </button>
          )}
          <Dot tone={glance.tone} pulse={isBusy(session)} />
          <h2 className="ellipsis pane-title">{portal ? 'Ryding Factory dispatcher' : 'Dispatcher'}</h2>
          <div className="spacer" />
          {session && <ModelChip session={session} />}
          {ctx && (
            <span className="hb-on hide-phone" title={ctx.line} data-testid="context-size">
              Context {ctx.short}
            </span>
          )}
          {owner && session && <TimersButton sessionId={session.id} label="Dispatcher" />}
          {owner && session && (
            <Menu label="Dispatcher options">
              {(close) => (
                <>
                  <button
                    className="menu-item"
                    onClick={() => {
                      close();
                      setConfirmReset(true);
                    }}
                  >
                    <Icon name="plus" size={15} /> New conversation…
                  </button>
                  <button
                    className="menu-item"
                    title="Summarise the dispatcher's conversation so far, so each of its turns costs less"
                    onClick={async () => {
                      close();
                      const ok = await attempt(api.compact(session.id));
                      if (ok?.note) toast(ok.note);
                    }}
                  >
                    <Icon name="refresh" size={15} /> Compact conversation
                  </button>
                  <div className="menu-foot">
                    {session.model ?? 'default model'}
                    {account ? ` on ${sessionAccountName(account).label}` : ''} · {fmtCost(session.costUsd)} over {session.turns} turns · active {fmtRelative(session.lastActivityAt, now)}
                    {ctx && (
                      <>
                        <br />
                        {ctx.line}
                      </>
                    )}
                  </div>
                </>
              )}
            </Menu>
          )}
        </div>
        {/* A phone reads the short form on one line (w8938): there the long one took two of the few lines above the list. */}
        <p className="sb-head-purpose">
          {portal ? (
            <>
              Ryding Factory’s own requests<span className="hide-phone"> (the portal’s ledger), what was decided,</span> and who is on them.
            </>
          ) : (
            <>
              Everyone’s requests<span className="hide-phone"> for work, what was decided,</span> and who is on them.
            </>
          )}
        </p>
      </header>

      <TabRow selected={current}>
        <button role="tab" aria-selected={current === 'requests'} className={`tab${current === 'requests' ? ' active' : ''}`} onClick={() => setTab('requests')}>
          Requests <span className="dim">{open.length}</span>
        </button>
        {showWaitingTab && (
        <button role="tab" aria-selected={current === 'waiting'} className={`tab${current === 'waiting' ? ' active' : ''}`} onClick={() => setTab('waiting')} data-testid="tab-waiting" title="Waiting on input">
          {/* A narrow row shows "Waiting" alone (TabRow's .tab-tail): beside the chat the six tabs then fit (w8938). The
              label is one element: the tab is a flex row, and a tail put straight in it would hold a gap open. */}
          <span>
            Waiting<span className="tab-tail"> on input</span>
          </span>{' '}
          {totals.total > 0 && (
            <span className={onMe ? 'tone-amber' : 'dim'} title={`${onMe} on you, ${totals.onOthers} on someone else`}>
              {totals.total}
            </span>
          )}
        </button>
        )}
        {app.intake && !portal && (
          <button role="tab" aria-selected={current === 'intake'} className={`tab${current === 'intake' ? ' active' : ''}`} onClick={() => setTab('intake')}>
            Intake {waiting > 0 && <span className="tone-amber" title="Needs a human">{waiting}</span>}
          </button>
        )}
        {!portal && (
          <>
            <button role="tab" aria-selected={current === 'reports'} className={`tab${current === 'reports' ? ' active' : ''}`} onClick={() => setTab('reports')} data-testid="tab-reports">
              Reports {app.reports?.length ? <span className="dim">{app.reports.length}</span> : null}
            </button>
            <button role="tab" aria-selected={current === 'spend'} className={`tab${current === 'spend' ? ' active' : ''}`} onClick={() => setTab('spend')}>
              Spend
            </button>
            <button role="tab" aria-selected={current === 'ci'} className={`tab${current === 'ci' ? ' active' : ''}`} onClick={() => setTab('ci')} data-testid="tab-ci">
              CI
            </button>
          </>
        )}
        <button role="tab" aria-selected={current === 'conversation'} className={`tab${current === 'conversation' ? ' active' : ''}`} onClick={() => setTab('conversation')}>
          Conversation
        </button>
      </TabRow>

      {current === 'requests' && focus && <RequestNotFound work={app.work} id={focus} scope={scope} />}
      {current === 'requests' && <Requests app={app} live={live} open={open} stalled={stalled} closed={closed} focus={focus} now={now} waiting={showWaitingTab ? totals.total : 0} onMe={onMe} scope={scope} />}
      {current === 'waiting' && <WaitingTab app={app} now={now} />}
      {current === 'intake' && app.intake && <IntakeTab app={app} intake={app.intake} work={work} live={live} now={now} />}
      <Suspense fallback={<div className="panel-empty"><span className="spinner" /></div>}>
        {current === 'reports' && (reportId ? <ReportPage key={reportId} app={app} id={reportId} now={now} /> : <ReportsTab app={app} now={now} />)}
        {current === 'spend' && <SpendTab />}
        {current === 'ci' && <CiMetricsTab />}
      </Suspense>
      {current === 'conversation' &&
        (session ? (
          <SessionView key={session.id} session={session} embedded readOnly={<TalkToYourOrchestrator />} answeredBy={owner ? undefined : 'the owner'} />
        ) : (
          <div className="panel-empty">
            <p>No dispatcher yet.</p>
          </div>
        ))}

      {confirmReset && (
        <Confirm
          title="Start the dispatcher afresh?"
          confirmLabel="New conversation"
          body="The dispatcher forgets its conversation. The requests, sandboxes and agents all stay, and it is told which requests still wait for it."
          onConfirm={async () => {
            const ok = await attempt(api.resetOrchestrator('dispatcher'));
            if (ok !== undefined) reloadTranscript(ok.id);
          }}
          onClose={() => setConfirmReset(false)}
        />
      )}
    </section>
  );
}

/** A live state's tone: working blue, waiting on input amber, queued grey, blocked violet, merged with a follow-up green, stalled red. */
const LIVE_TONE: Record<WorkLiveState, Tone> = { working: 'blue', sleeping: 'grey', waiting: 'amber', queued: 'grey', blocked: 'violet', paused: 'grey', followup: 'green', stalled: 'red' };

/** The live states picked on one list, kept in this browser across reloads (w418, Lothsahn: "select multiple types"). */
function usePickedStates(key: string): [ReadonlySet<WorkLiveState>, (next: ReadonlySet<WorkLiveState>) => void] {
  const storage = `ffsb.ledgerStates.${key}`;
  const [picked, setPicked] = useState<ReadonlySet<WorkLiveState>>(() => new Set((lsGet(storage) ?? '').split(',').filter((s): s is WorkLiveState => (WORK_LIVE_STATES as readonly string[]).includes(s))));
  const set = (next: ReadonlySet<WorkLiveState>) => {
    setPicked(next);
    lsSet(storage, WORK_LIVE_STATES.filter((s) => next.has(s)).join(','));
  };
  return [picked, set];
}

/**
 * One toggle chip per live state with its count; several can be on at once. "All" (or "Clear") turns them all off,
 * which shows the usual list. A picked state with no request now stays shown, so it can be turned off.
 */
function StateFilter({ live, picked, onChange, testId }: { live: ReadonlyMap<string, WorkLive>; picked: ReadonlySet<WorkLiveState>; onChange: (next: ReadonlySet<WorkLiveState>) => void; testId: string }) {
  const n = liveCounts(live.values());
  const toggle = (s: WorkLiveState) => {
    const next = new Set(picked);
    if (next.has(s)) next.delete(s);
    else next.add(s);
    onChange(next);
  };
  return (
    <div className="ledger-states" role="toolbar" aria-label="Show requests by what they are doing now (pick several)" data-testid={testId}>
      <button className={`ledger-state${picked.size === 0 ? ' on' : ''}`} aria-pressed={picked.size === 0} onClick={() => onChange(new Set())} data-testid="ledger-state-all">
        All <span className="mono">{live.size}</span>
      </button>
      {WORK_LIVE_STATES.filter((s) => n[s] || picked.has(s)).map((s) => (
        <button key={s} className={`ledger-state${picked.has(s) ? ' on' : ''}`} aria-pressed={picked.has(s)} onClick={() => toggle(s)} data-testid={`ledger-state-${s}`}>
          <Dot tone={LIVE_TONE[s]} /> {WORK_LIVE_LABEL[s]} <span className="mono">{n[s]}</span>
        </button>
      ))}
      {picked.size > 0 && (
        <button className="link-btn small" onClick={() => onChange(new Set())} data-testid="ledger-state-clear">
          Clear
        </button>
      )}
    </div>
  );
}

const pickedLabel = (picked: ReadonlySet<WorkLiveState>) => WORK_LIVE_STATES.filter((s) => picked.has(s)).map((s) => WORK_LIVE_LABEL[s].toLowerCase()).join(' or ');

/**
 * w8984: the address of a request the page does not hold (`#/dispatcher/w99999`) says so, once the ledger is in, rather
 * than showing the list as if the link had worked. The page holds every open request and those closed in the last 3 days
 * (AppState.work), so an older closed one is "not here", and only a number past the newest is "no such request".
 */
function RequestNotFound({ work, id, scope }: { work?: WorkItem[]; id: string; scope: LedgerScope }) {
  if (!work || work.some((w) => w.id === id)) return null;
  const n = Number(id.slice(1));
  const newest = work.reduce((m, w) => Math.max(m, Number(w.id.slice(1)) || 0), 0);
  const never = work.length > 0 && n > newest;
  return (
    <div className="request-not-found" role="status" data-testid="request-not-found">
      <Icon name="search" size={16} />
      <p>
        {never ? (
          <>
            There is no request <b>{id}</b> yet.
          </>
        ) : (
          <>
            Request <b>{id}</b> was not found: it is not open, and did not close in the last 3 days.
          </>
        )}
      </p>
      <button type="button" className="btn btn-sm btn-outline" onClick={() => navigate(dispatcherIn(scope), true)}>
        Show all requests
      </button>
    </div>
  );
}

function Requests({ app, live, open, stalled, closed, focus, now, waiting, onMe, scope }: { app: AppState; live: ReadonlyMap<string, WorkLive>; open: WorkItem[]; stalled: WorkItem[]; closed: WorkItem[]; focus?: string; now: number; waiting: number; onMe: number; scope: LedgerScope }) {
  // Opened from a link, the list goes to the request, not back to where it was last scrolled (w7954): the kept place
  // was put back for 1.5 s as rows drew, undoing the scroll to the row.
  const keep = useKeepScroll(scope === 'portal' ? 'dispatcher:portal' : 'dispatcher:requests', !focus);
  const spend = useSpendSummary();
  const [picked, setPicked] = usePickedStates(scope === 'portal' ? 'portal' : 'requests');
  const only = picked.size > 0;
  const [expanded, setExpanded] = useState<string | null>(focus ?? null);
  const toggleRow = useCallback((id: string) => setExpanded((cur) => (cur === id ? null : id)), []);
  const [showClosed, setShowClosed] = useState(false);
  const [showStalled, setShowStalled] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  // The request a link opened on this visit (w7954, shared/ledgerLink.ts): shown above the list while the filters hide
  // it, and gone when the tab is left, since this state goes with it; the saved filters are never touched.
  const [linked, setLinked] = useState<string | undefined>(focus);
  const [flash, setFlash] = useState<string | undefined>();
  const ledger = app.ledger;
  useEffect(() => {
    let flashTimer: number | undefined;
    const reveal = (id: string) => {
      setLinked(id);
      setExpanded(id);
      setFlash(id);
      // Two frames: the extra row and the opened detail are drawn first, then scrolled to.
      requestAnimationFrame(() => requestAnimationFrame(() => revealRow(shownEl(`[id="${CSS.escape(workRowId(id))}"]`))));
      window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(() => setFlash((f) => (f === id ? undefined : f)), 2400);
    };
    if (focus) reveal(focus);
    // The same link clicked again while the page is on it (IdRef): the hash does not change, so it says so here.
    const again = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id === focus) reveal(id);
    };
    window.addEventListener(REVEAL_REQUEST_EVENT, again);
    return () => {
      window.clearTimeout(flashTimer);
      window.removeEventListener(REVEAL_REQUEST_EVENT, again);
    };
    // The focus comes from a link (a notice in a chat): open it once, then leave the rows to the user.
  }, [focus]);

  if (!open.length && !closed.length && !stalled.length) {
    return (
      <div className="panel-empty">
        <Icon name="inbox" size={28} />
        <p>No requests yet.</p>
        <p className="dim small">
          {scope === 'portal'
            ? 'When you ask the All projects chat for work on Ryding Factory itself, the request shows here with what the dispatcher decided.'
            : 'When someone asks their orchestrator for work, the request shows here with what the dispatcher decided.'}
        </p>
      </div>
    );
  }
  const drawRow = (w: WorkItem, fromLink: boolean) => (
    <WorkRow key={w.id} app={app} w={w} live={live.get(w.id)} spend={spend} open={expanded === w.id} onToggle={toggleRow} now={now} flash={flash === w.id} fromLink={fromLink} />
  );
  const row = (w: WorkItem) => drawRow(w, false);
  // States picked: every open and stalled request in one of them, whatever its stored status.
  const shown = only ? [...open, ...stalled].filter((w) => picked.has(live.get(w.id)?.state as WorkLiveState)) : [];
  const extra = linkedExtra(linked, { open, stalled, closed }, { picked, stateOf: (id) => live.get(id)?.state, showStalled, showClosed });
  return (
    <div className="sa-scroll" ref={keep}>
      {waiting > 0 && (
        <p className="wait-banner" data-testid="waiting-banner">
          <Dot tone={onMe ? 'amber' : 'grey'} /> {waiting} waiting on input · {onMe} on you.{' '}
          <button className="link-btn small" onClick={() => navigate({ view: 'dispatcher', tab: 'waiting' }, true)}>
            Go through them
          </button>
        </p>
      )}
      {live.size > 0 && <StateFilter live={live} picked={picked} onChange={setPicked} testId="ledger-states" />}
      {extra && (
        <div className="ledger-linked" data-testid="ledger-linked">
          <p className="dim small ledger-none">Your filters hide this request. It shows here because you opened its link, until you leave this page.</p>
          <div className="run-list">{drawRow(extra, true)}</div>
        </div>
      )}
      {only ? (
        shown.length ? <div className="run-list" data-testid="ledger-picked">{shown.map(row)}</div> : <p className="dim small ledger-none">None {pickedLabel(picked)} now.</p>
      ) : open.length ? (
        <div className="run-list">{open.map(row)}</div>
      ) : (
        <p className="dim small ledger-none">Nothing open.</p>
      )}
      {!only && stalled.length > 0 && (
        <>
          <button className="link-btn small ledger-closed" data-testid="stalled-filter" onClick={() => setShowStalled(!showStalled)} aria-expanded={showStalled}>
            {showStalled ? 'Hide stalled by the cleanup' : `${stalled.length} stalled by the cleanup`}
          </button>
          {showStalled && (
            <>
              <p className="dim small ledger-none">Nothing is working on these. The cleanup never closes them on its own: close or reopen each (tell your orchestrator, or write a note on it to revive it).</p>
              <div className="run-list" data-testid="stalled-list">{stalled.map(row)}</div>
            </>
          )}
        </>
      )}
      {!only && closed.length > 0 && (
        <>
          <button className="link-btn small ledger-closed" onClick={() => setShowClosed(!showClosed)} aria-expanded={showClosed}>
            {showClosed ? 'Hide closed' : `${closed.length} closed`}
          </button>
          {showClosed && <div className="run-list">{closed.map(row)}</div>}
        </>
      )}
      {ledger?.enabled && (
        <p className="dim small ledger-none" data-testid="ledger-cleanup">
          Cleanup every {ledger.everyHours} h: {ledger.lastRunAt ? `last ${fmtRelative(ledger.lastRunAt, now)}, ${ledger.lastSummary ?? 'nothing to do'}` : 'not run yet'}.{' '}
          {app.me?.role === 'owner' && (
            <button
              className="link-btn small"
              disabled={cleaning || ledger.running}
              onClick={async () => {
                setCleaning(true);
                const r = await attempt(api.ledgerCleanup());
                setCleaning(false);
                if (r?.summary) toast(`Cleanup: ${r.summary}`);
              }}
            >
              Clean up now
            </button>
          )}
        </p>
      )}
    </div>
  );
}

const onOff = (on: boolean) => (on ? 'on' : 'off');

/** w8984: a source's state that no click changes: a dot and its words, not a chip that looks like the switches beside it. */
function SourceState({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span className={`intake-state${on ? ' on' : ''}`} data-testid="intake-state">
      <span className="intake-state-dot" aria-hidden />
      {children}
    </span>
  );
}

/** w8984: a source's settings in full, folded under its plain line (they are the "intake" settings in config.json). */
function SourceMore({ children }: { children: ReactNode }) {
  return (
    <details className="intake-more small">
      <summary>Details</summary>
      <span className="dim">{children}</span>
    </details>
  );
}

/**
 * The intake (docs/intake.md): what is switched on, today's numbers, the Discord and FFBox requests waiting for a
 * person's approval (Approve / Decline), those already in the ledger with their state and how the fix reaches players,
 * and what the intake saw lately. The settings are config.json's; this page shows them, and the two nightly chips are switches.
 */
function IntakeTab({ app, intake: s, work, live, now }: { app: AppState; intake: IntakeSummary; work: WorkItem[]; live: ReadonlyMap<string, WorkLive>; now: number }) {
  const keep = useKeepScroll('dispatcher:intake');
  const spend = useSpendSummary();
  const [expanded, setExpanded] = useState<string | null>(null);
  const toggleRow = useCallback((id: string) => setExpanded((cur) => (cur === id ? null : id)), []);
  const [busy, setBusy] = useState<string | null>(null);
  // w11793: a person's own request the game review holds is decided here too.
  const items = work.filter((w) => w.source || pendingApproval(w));
  const pending = items.filter(pendingApproval);
  const reviewer = !!app.me && s.reviewerIds.some((id) => id.toLowerCase() === app.me!.userId.toLowerCase());
  const auto = items.filter((w) => w.autoClosed).sort((a, b) => b.autoClosed!.at.localeCompare(a.autoClosed!.at));
  // Auto-approved requests wait on nobody (w2143, lothsahn: "Why show it if approved?"): a folded list of their own, not the ledger's.
  const autoApproved = items.filter((w) => !pendingApproval(w) && !w.autoClosed && decisionOf(w)?.state === 'auto-approved');
  const rest = items.filter((w) => !pendingApproval(w) && !w.autoClosed && decisionOf(w)?.state !== 'auto-approved');
  const anyOn = s.discord.enabled || s.ffbox.enabled || s.release.enabled || !!s.nightly?.enabled;
  // The nightly chips are switches (w903): config.json's setting flips live; the server pushes the new summary to every page.
  const flip = (which: 'enabled' | 'run' | 'review', on: boolean) => void act(`nightly-${which}`, () => api.toggleNightly(which, on));
  const act = async (id: string, f: () => Promise<unknown>) => {
    setBusy(id);
    await attempt(f());
    setBusy(null);
  };
  const [picked, setPicked] = usePickedStates('intake');
  // The ledger list's filter counts only its own (intake) requests.
  const restIds = new Set(rest.map((w) => w.id));
  const restLive = new Map([...live].filter(([id]) => restIds.has(id)));
  // A stalled one is named on the fold's line, so folding it hides no trouble.
  const autoStalled = autoApproved.filter((w) => live.get(w.id)?.state === 'stalled').length;
  const restShown = picked.size ? rest.filter((w) => picked.has(live.get(w.id)?.state as WorkLiveState)) : rest;
  const row = (w: WorkItem) => <WorkRow key={w.id} app={app} w={w} live={live.get(w.id)} spend={spend} open={expanded === w.id} onToggle={toggleRow} now={now} />;
  const d = s.discord;
  const f = s.ffbox;
  const n = s.nightly;
  return (
    <div className="sa-scroll intake-tab" data-testid="intake-tab" ref={keep}>
      <section className="intake-settings" data-testid="intake-settings">
        <div className="intake-source">
          <SourceState on={d.enabled}>Discord {onOff(d.enabled)}</SourceState>
          <span className="small">{d.enabled ? 'Files bug reports, and requests to Max, from Discord.' : 'Files nothing from Discord.'}</span>
          <SourceMore>
            bug reports from {d.bugChannels.map((c) => `#${c.replace(/_/g, '-')}`).join(', ') || 'no channel'}{d.ffboxOwned?.length ? ` (${d.ffboxOwned.map((c) => `#${c.replace(/_/g, '-')}`).join(', ')}: FFBox's, never filed from)` : ''}; requests to Max in {d.requestChannels.map((c) => `#${c.replace(/_/g, '-')}`).join(', ') || 'no channel'} from {d.trustedPeople.length ? d.trustedPeople.join(', ') : 'nobody trusted yet'}; at most {d.dailyCap} a day, {d.perReporterPerDay} per reporter; auto-approve {d.autoApprove.enabled ? `on, ${d.autoApprove.maxPerDay} a day${!d.autoApprove.bugs ? ', not bug reports' : ''}${!d.autoApprove.requests ? ', not requests' : ''}` : 'off'}
            {d.polledAt ? `; checked ${fmtRelative(d.polledAt, now)}` : ''}
          </SourceMore>
        </div>
        <div className="intake-source">
          <SourceState on={f.enabled}>FFBox {onOff(f.enabled)}</SourceState>
          <span className="small">{f.enabled ? 'Takes fixes and diagnoses from FFBox, the game’s build server.' : 'Takes nothing from FFBox, the game’s build server.'}</span>
          <SourceMore>
            fix branches {onOff(f.branches)}, diagnoses {onOff(f.diagnoses)}, its own requests {onOff(f.requests)}, its ledger check {onOff(f.boardCheck)}, sending it work {onOff(f.sendWork)}; at most {f.dailyCap} a day; auto-approve {f.autoApprove.enabled ? `on, ${f.autoApprove.maxPerDay} a day` : 'off'}{f.autoApprove.kinds ? `; only these start by themselves: ${f.autoApprove.kinds.join(', ') || 'none'}` : ''}
            {f.desync ? `; desync PRs ${f.desync.enabled ? `approved at once under the desync PR policy, ${f.desync.maxPerDay} a day` : 'off (the usual triage)'}` : ''}
          </SourceMore>
        </div>
        <div className="intake-source">
          <SourceState on={s.release.enabled}>Release follow-ups {onOff(s.release.enabled)}</SourceState>
          <span className="small">{s.release.enabled ? 'Tells each reporter when the release with their fix is out.' : 'Tells no reporter when their fix ships.'}</span>
          <SourceMore>
            a “live in {s.release.lastVersion ?? '<version>'}” reply {s.release.delayMinutes} min after the release that carries each fix{s.release.checkedAt ? `; checked ${fmtRelative(s.release.checkedAt, now)}` : ''}
          </SourceMore>
        </div>
        {n && (
          <div className="intake-source">
            <ToggleChip
              tone={n.enabled ? 'green' : 'grey'}
              testId="nightly-regressions-toggle"
              disabled={busy === 'nightly-enabled'}
              onClick={() => flip('enabled', !n.enabled)}
              title={`Click to turn ${n.enabled ? 'off' : 'on'}: whether the lab's new and flaky regressions are filed as intake requests (config intake.nightly.enabled). Every night is recorded either way.`}
            >
              File regressions based on Nightly run: {onOff(n.enabled)}
            </ToggleChip>
            <span className="small">Files the lab’s new regressions as requests.</span>
            <SourceMore>
              new regressions, and scenarios flaky {n.flakyNights} nights running, from the lab's report; more than {n.batchOver} in a night become one request; at most {n.dailyCap} a day; auto-approve {n.autoApprove.enabled ? `on, ${n.autoApprove.maxPerDay} a day` : 'off'}
              {n.last ? `; last report ${n.last.date} from ${n.last.lab} (master ${n.last.sha.slice(0, 9)}): ${n.last.filed} filed, ${n.last.attached} added to open requests, ${n.last.skipped} skipped` : ''}
            </SourceMore>
          </div>
        )}
        {n?.run && (
          <div className="intake-source" data-testid="nightly-run">
            <ToggleChip
              tone={n.run.enabled ? 'green' : 'grey'}
              testId="nightly-run-toggle"
              disabled={busy === 'nightly-run'}
              onClick={() => flip('run', !n.run!.enabled)}
              title={`Click to turn ${n.run.enabled ? 'off' : 'on'}: whether the portal starts the nightly lab run on its schedule (config intake.nightly.run, enabled). The time, zone, computer and person stay as they are.`}
            >
              Nightly run {onOff(n.run.enabled)}
            </ToggleChip>
            <span className="small">Runs the game’s test lab every night at {n.run.time}.</span>
            <SourceMore>
              the portal starts the lab every night at {n.run.time} {n.run.tz} on {n.run.machine}
              {n.run.person ? ` for ${n.run.person}` : ''}; no report within {n.run.reportWithinHours} h is an alarm{n.run.next ? `; next ${fmtRelative(n.run.next, now)}` : ''}
            </SourceMore>
          </div>
        )}
        {n?.review && (
          <div className="intake-source" data-testid="nightly-review">
            <ToggleChip
              tone={n.review.enabled ? 'green' : 'grey'}
              testId="nightly-review-toggle"
              disabled={busy === 'nightly-review'}
              onClick={() => flip('review', !n.review!.enabled)}
              title={`Click to turn ${n.review.enabled ? 'off' : 'on'}: whether the portal starts the nightly merge review (the Nightly Regression Sentry's duties) on its schedule (config intake.nightly.review, enabled). The time, zone, computer and person stay as they are.`}
            >
              Nightly merge review {onOff(n.review.enabled)}
            </ToggleChip>
            <span className="small">Checks the day’s risky merges at {n.review.time}.</span>
            <SourceMore>
              regression checks on risky merges and a guarding test for every merged fix, filed every day at {n.review.time} {n.review.tz} on {n.review.machine}
              {n.review.person ? ` for ${n.review.person}` : ''}
              {n.review.next ? `; next ${fmtRelative(n.review.next, now)}` : ''}
              {n.reviews?.[0] ? `; last ${n.reviews[0].date}: ${n.reviews[0].status}${n.reviews[0].jobs?.length ? `, filed ${n.reviews[0].jobs.join(', ')}` : ''}${n.reviews[0].cause ? ` (${n.reviews[0].cause})` : ''}` : ''}
            </SourceMore>
          </div>
        )}
        {!!n?.nights?.length && (
          <ul className="small intake-nights" data-testid="nightly-nights">
            {n.nights.map((x) => (
              <li key={x.date}>
                <Chip tone={x.status === 'passed' ? 'green' : x.status === 'running' ? 'grey' : 'red'}>{x.date} {x.status}</Chip>{' '}
                <span className="dim">
                  {x.counts ? `${x.counts.passed} of ${x.counts.ran} passed${x.counts.failed ? `, ${x.counts.failed} failed` : ''}${x.counts.flaky ? `, ${x.counts.flaky} flaky` : ''}` : ''}
                  {x.cause ? ` ${x.cause}` : ''}
                  {x.sha ? ` (master ${x.sha.slice(0, 9)})` : ''}
                  {x.workId ? ` run ${x.workId}` : ''}
                  {x.work?.length ? `; filed on ${x.work.join(', ')}` : ''}
                  {x.steamPair ? `; Steam lobby test: ${x.steamPair.state.replaceAll('-', ' ')}${x.steamPair.reason ? ` (${x.steamPair.reason})` : ''}${x.steamPair.workId ? ` ${x.steamPair.workId}` : ''}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="dim small">
          Today: {s.today.filed} filed, {s.today.autoApproved} auto-approved, {s.today.skipped} skipped, {s.today.pending} need a human. Reviewers (approve, decline, answer design questions): {s.reviewers.join(', ') || 'the owner'}. Only obvious bugs and nightly regressions are ever worked without them, and only with their auto-approve on.{' '}
          {anyOn ? 'To change the rest, ask the orchestrator.' : 'Everything is off: ask the orchestrator to turn a source on.'}
        </p>
        {d.error && <p className="small tone-red">Last problem: {d.error}</p>}
        {d.enabled && (
          <button className="btn btn-sm btn-outline" disabled={busy === 'poll'} onClick={() => void act('poll', () => api.intakePoll())}>
            <Icon name="refresh" size={14} /> Check Discord now
          </button>
        )}
      </section>

      <h3 className="intake-h">Needs a human</h3>
      <p className="dim small ledger-none">
        Player reports that are not obvious bugs, design questions and FFBox work wait here. Nothing is worked until {s.reviewers.join(' or ') || 'a reviewer'} approves it (then the dispatcher decides it like any request) or declines it.
      </p>
      {pending.length ? (
        <div className="wait-list intake-cards">
          {pending.map((w) => (
            <IntakeApproveCard key={w.id} app={app} w={w} reviewer={reviewer} now={now} />
          ))}
        </div>
      ) : (
        <p className="dim small ledger-none">Nothing needs a human.</p>
      )}

      {autoApproved.length > 0 && (
        <details className="intake-fold" data-testid="intake-auto-approved">
          <summary className="intake-h">
            Auto-approved · {autoApproved.length}
            {autoStalled > 0 && (
              <span className="tone-red" data-testid="intake-auto-stalled">
                {' '}
                · {autoStalled} stalled
              </span>
            )}
          </summary>
          <p className="dim small ledger-none">Obvious bugs and regressions the intake's auto-approve rules passed to the dispatcher. Nobody needs to approve them; the Requests tab follows their work.</p>
          <div className="run-list">{autoApproved.map(row)}</div>
        </details>
      )}

      {auto.length > 0 && (
        <details className="intake-fold" data-testid="intake-auto-closed">
          <summary className="intake-h">Closed automatically · {auto.length}</summary>
          <p className="dim small ledger-none">Their work already merged (a branch, a PR, or a linked request that is done), so they closed as done without a review.</p>
          <div className="run-list">{auto.map(row)}</div>
        </details>
      )}

      <h3 className="intake-h">In the ledger</h3>
      {restLive.size > 0 && <StateFilter live={restLive} picked={picked} onChange={setPicked} testId="intake-states" />}
      {restShown.length ? (
        <div className="run-list" data-testid="intake-ledger">{restShown.map(row)}</div>
      ) : (
        <p className="dim small ledger-none">{picked.size ? `None ${pickedLabel(picked)} now.` : 'No Discord or FFBox requests yet.'}</p>
      )}

      {s.recent.length > 0 && (
        <details className="deleg-log intake-recent">
          <summary className="dim small">What the intake saw lately · {s.recent.length}</summary>
          <ul className="intake-log">
            {s.recent.map((e, i) => (
              <li key={`${e.at}-${i}`} className="small">
                <span className="mono dim">{fmtRelative(e.at, now)}</span> <span className={e.action === 'filed' || e.action === 'closed' ? 'tone-green' : e.action === 'skipped' ? 'tone-amber' : 'dim'}>{e.action}</span> {e.title}
                {e.workId ? <span className="mono"> {e.workId}</span> : null}
                {e.why ? <span className="dim"> ({e.why})</span> : null}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** How an intake fix is reaching players: landed, replied in Discord, thread closed, released. */
function deliveryLine(w: WorkItem): string {
  const d = w.delivery;
  if (!d) return '';
  return [d.fixCommit && `fix ${d.fixCommit.slice(0, 10)}`, d.landedAt && 'on master', d.repliedAt && 'replied in Discord', d.closedAt && 'thread closed', d.releasedIn && `live in ${d.releasedIn}`, d.announcedBy && `follow-up ${d.announcedBy}`].filter(Boolean).join(' · ');
}

const WorkRow = memo(function WorkRow({
  app,
  w,
  live,
  spend,
  open,
  onToggle,
  now,
  flash = false,
  fromLink = false,
}: {
  app: AppState;
  w: WorkItem;
  live?: WorkLive;
  spend: ReturnType<typeof useSpendSummary>;
  open: boolean;
  onToggle: (id: string) => void;
  now: number;
  flash?: boolean;
  fromLink?: boolean;
}) {
  const workers = open ? sessionsByIds(app.sessions, w.sessionIds) : [];
  const portalViews = usePortalViews();
  const tone = live ? LIVE_TONE[live.state] : w.approval?.state === 'pending' && isOpenWork(w) ? 'amber' : workTone(w.status);
  const s = w.source;
  const delivery = open ? deliveryLine(w) : '';
  // w4238: another owner's waiting question this owner may answer for them; its card is on the Waiting on input tab.
  const raised = isOpenWork(w) || w.status === 'stalled' ? raisedWhy(w) : undefined;
  const goesAt = effectivePriority(w);
  const forOwner = live?.state === 'waiting' || w.question || w.flag ? ownerAnswersFor(w, live, app.me, app.owners)?.join(' and ') : undefined;
  return (
    <div id={workRowId(w.id)} className={`run-row work-row${open ? ' open' : ''}${flash ? ' work-row-flash' : ''}`} data-testid={`work-${w.id}`} data-from-link={fromLink || undefined}>
      <button className="run-row-top" onClick={() => onToggle(w.id)} aria-expanded={open}>
        <Dot tone={tone} pulse={live?.state === 'working'} title={live ? WORK_LIVE_LABEL[live.state] : workLabel[w.status]} />
        <span className="work-main">
          <span className="work-title">
            {fromLink && (
              <span className="work-from-link" data-testid="work-from-link">
                shown from link
              </span>
            )}
            {/* w8945: a request in the portal's own ledger is FF Factory's work, not this project's; its news goes to the
                portal owners' Ryding Factory chat in the All projects view. */}
            {w.ledger === 'portal' && (
              <span className="work-from-link" title="In the portal's own ledger: Ryding Factory's work, worked from the All projects view" data-testid={`work-portal-${w.id}`}>
                Ryding Factory
              </span>
            )}
            {w.title}
          </span>
          <span className="work-sub">
            {live ? (
              <span className={`tone-${tone}`} title={live.why} data-testid={`live-${w.id}`}>
                {WORK_LIVE_LABEL[live.state]}
                {live.waitsOn?.length ? ` on ${live.waitsOn.join(', ')}` : ''}
                {live.roomOn?.length ? (
                  <span className="tone-red" data-testid={`room-${w.id}`}>
                    {' '}
                    · but {live.roomOn.join(', ')} {live.roomOn.length > 1 ? 'have' : 'has'} room
                  </span>
                ) : null}
                <span className="dim"> · {statusText(w)}</span>
              </span>
            ) : (
              <span className={`tone-${tone}`}>{statusText(w)}</span>
            )}
            {w.mergedInto ? ` into ${w.mergedInto}` : ''}
            {live?.state === 'working' && live.machines?.length ? (
              <span title={`Working on ${live.machines.join(', ')}`} data-testid={`work-machine-${w.id}`}>
                {' · '}
                {live.machines.join(', ')}
              </span>
            ) : null}{' '}
            · {s ? sourceLabel(s) : names(w)}
            {w.delegation ? (
              <span data-testid={`work-delegation-${w.id}`}>
                {' '}
                · from {w.delegation.agentName}
                {w.delegation.auto ? ' (auto-approved)' : ''}
              </span>
            ) : null}
            {isMine(w, app.me?.userId) ? <span className="tone-blue" data-testid="work-yours"> · yours</span> : null}
            {w.triage && w.triage.class !== 'needs-human' ? <span> · {triageLabel[w.triage.class]}</span> : null}
            {raised ? <span className={goesAt === 'normal' ? undefined : 'tone-amber'} data-testid={`work-raised-${w.id}`}> · {goesAt}: {raised}</span> : w.priority === 'frantic' || w.priority === 'urgent' || w.priority === 'high' ? <span className="tone-amber"> · {w.priority}</span> : w.priority === 'low' ? <span className="dim" data-testid={`work-low-${w.id}`}> · low</span> : null}
            {w.flag ? <span className="tone-amber"> · {FLAG_LABEL[w.flag.kind].toLowerCase()}</span> : null}
            {forOwner ? <span className="tone-blue" data-testid={`work-for-owner-${w.id}`}> · you may answer for {forOwner}</span> : null}
            <CostChip id={w.id} summary={spend} />
          </span>
        </span>
        {/* The number in a column of its own (w2143): at the end of the one-line state it was cut off on a phone. */}
        <span className="work-side">
          <span className="mono work-id" data-testid={`work-id-${w.id}`}>
            {w.id}
          </span>
          <span className="run-cost mono dim" title={new Date(w.updatedAt).toLocaleString()}>
            {fmtRelative(w.updatedAt, now)}
          </span>
        </span>
      </button>
      {open && (
        <div className="run-detail work-detail">
          {s && (
            <p className="small intake-facts">
              {sourceLabel(s)}
              {s.untrusted ? <span className="tone-amber"> · {untrustedLabel(s)}</span> : null}
              {s.version ? ` · version ${s.version}` : ''}
              {namesReporter(s) ? ` · reported by ${s.reporter}` : ''}
              {s.kind.startsWith('ffbox') && isFfboxConversationId(s.conversation) ? (
                <>
                  {' · '}
                  <a href={ffboxConversationHref(s.conversation)} data-testid={`work-ffbox-conversation-${w.id}`}>
                    FFBox conversation
                  </a>
                </>
              ) : null}
              {s.url ? (
                <>
                  {' · '}
                  {s.url.startsWith('https://discord.com/') ? (
                    <a href={s.url} target="_blank" rel="noreferrer noopener">
                      Discord thread
                    </a>
                  ) : (
                    <a href={s.url} target="_blank" rel="noreferrer noopener" title="FFBox's own page: it opens only on Lothsahn's home network">
                      FFBox {FFBOX_LAN_LABEL}
                    </a>
                  )}
                </>
              ) : null}
              {s.alsoThreads?.length ? ` · also reported ${s.alsoThreads.length} more time(s)` : ''}
              {namesRequesters(s, names(w)) ? ` · for ${names(w)}` : ''}
            </p>
          )}
          {live && (
            <p className={`small tone-${tone}`} data-testid={`live-why-${w.id}`}>
              {WORK_LIVE_LABEL[live.state]}
              {live.waitsOn?.length ? ` on ${live.waitsOn.join(', ')}` : ''}: {live.why}
            </p>
          )}
          {forOwner && (
            <p className="small">
              <button
                type="button"
                className="btn btn-sm"
                data-testid={`work-answer-for-owner-${w.id}`}
                onClick={() => {
                  navigate({ view: 'dispatcher', tab: 'waiting' });
                  focusWait(w.id);
                }}
              >
                Answer it for {forOwner}
              </button>{' '}
              <span className="dim">Its question, stills and buttons, on the Waiting on input tab. {forOwner} is told who answered and what.</span>
            </p>
          )}
          {isOpenWork(w) && (isMine(w, app.me?.userId) || app.me?.role === 'owner') && (
            <p className="small" data-testid={`work-priority-${w.id}`}>
              Priority{' '}
              <select
                className="input"
                aria-label={`Priority of ${w.id}`}
                value={w.priority}
                onChange={(e) => void attempt(api.setWorkPriority(w.id, e.target.value as WorkPriority))}
              >
                {PRIORITY_CHOICES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
              <br />
              <span className="dim">Every queue takes frantic, then urgent, high, normal and low, oldest first within one; low still starts whenever nothing above it fits.</span>
              {raised && (
                <>
                  <br />
                  <span className="dim">It goes at {goesAt} now, because {raised}. It goes back to {w.priority} by itself when nothing higher waits on it.</span>
                </>
              )}
            </p>
          )}
          {w.triage && (
            <p className={`small ${pendingApproval(w) && w.triage.class === 'needs-human' ? 'tone-amber' : 'dim'}`} data-testid="triage">
              {decisionOf(w) && decisionOf(w)!.state !== 'waiting' ? 'Triage at filing' : 'Triage'}: {w.triage.reason}
            </p>
          )}
          {decisionOf(w) && decisionOf(w)!.state !== 'waiting' && (
            <p className="small" data-testid="decision">
              {cap(decisionOf(w)!.text)}
            </p>
          )}
          {/* Players' text is shown as it is, never as Markdown: no links, images or formatting from it. */}
          {s?.untrusted ? <pre className="code intake-brief">{w.brief}</pre> : <Markdown text={w.brief} />}
          {w.constraints && <p className="dim small">Constraints: {w.constraints}</p>}
          {w.flag && (
            <p className="small tone-amber">
              {FLAG_LABEL[w.flag.kind]} for {w.flag.for.map((r) => r.displayName).join(', ')}: {w.flag.text}
            </p>
          )}
          {w.outcome && (
            <p className="small">
              <span className="dim">Latest: </span>
              {latestLine(w)}
            </p>
          )}
          {w.autoClosed && (
            <p className="small dim" data-testid={`auto-closed-${w.id}`}>
              Closed automatically, no review needed: {w.autoClosed.text}.
            </p>
          )}
          {w.stalled && (
            <p className="small tone-amber" data-testid={`stalled-${w.id}`}>
              Stalled ({w.stalled.kind}): {w.stalled.reason}
            </p>
          )}
          {w.status === 'blocked' && w.blocked && (
            <p className="small tone-violet" data-testid={`blocked-${w.id}`}>
              Blocked on {gatesName(gatesOf(w), now)}: {gatesOf(w).map((g) => g.what).join('; ')} (set by {w.blocked.by}, {fmtRelative(w.blocked.at, now)}). It starts by itself when {w.alsoBlocked?.length ? 'all of them clear' : 'that clears'}.
            </p>
          )}
          {w.group && (
            <p className="small dim" data-testid={`group-${w.id}`}>
              {groupLine(w)}.
            </p>
          )}
          <RequestSpendBlock id={w.id} app={app} />
          {w.reports?.length ? <WorkReports reports={w.reports} /> : w.report && isOpenWork(w) ? <p className="small dim" data-testid={`work-report-due-${w.id}`}>Its result is a report ({w.report.kind}, asked by {w.report.by}); none filed yet.</p> : null}
          {w.prs?.length ? (
            <p className="small dim" data-testid={`prs-${w.id}`}>
              Pull requests:{' '}
              {w.prs.map((p, i) => (
                <span key={`${p.repo}#${p.number}`}>
                  {i ? ', ' : ''}
                  {p.url ? (
                    <a href={p.url} target="_blank" rel="noreferrer noopener">
                      #{p.number}
                    </a>
                  ) : (
                    `#${p.number}`
                  )}{' '}
                  {p.state}
                </span>
              ))}
            </p>
          ) : null}
          {delivery && <p className="small dim">To players: {delivery}</p>}
          {w.runsFor && (
            <p className="small dim" data-testid={`runs-for-${w.id}`}>
              Runs for {w.runsFor.displayName}: {w.runsFor.why} ({fmtRelative(w.runsFor.at, now)}). Its next worker starts on their Claude pool and GitHub token.
            </p>
          )}
          {w.ffbox && (
            <p className="small dim">
              On FFBox: {w.ffbox.state} ({w.ffbox.class}){w.ffbox.branch ? `, branch ${w.ffbox.branch}` : ''}
              {w.ffbox.reason ? `, ${w.ffbox.reason}` : ''}
            </p>
          )}
          {w.mergedInto && (
            <button className="link-btn small" onClick={() => navigate(dispatcherIn(w.ledger === 'portal' && portalViews ? 'portal' : 'project', w.mergedInto))}>
              Continues as {w.mergedInto}
            </button>
          )}
          {workers.flatMap((x) =>
            x.pendingPermissions.map((p) => (
              <div key={p.requestId} data-testid={`work-permission-${w.id}`}>
                <p className="small tone-amber">
                  {x.title} ({x.id}) waits for an OK
                  {x.requestedBy && x.requestedBy.userId.toLowerCase() !== app.me?.userId.toLowerCase() ? `, for ${x.requestedBy.displayName}` : ''}:
                </p>
                <PermissionCard sessionId={x.id} requestId={p.requestId} toolName={p.toolName} input={p.input} reason={p.reason} pending />
              </div>
            )),
          )}
          {workers.map((x) => (
            <button key={x.id} className="link-btn small" onClick={() => navigate(sessionRoute(x, app))}>
              Open {x.title}
              {x.sandboxId ? ` in ${x.sandboxId}` : x.machineId && x.machineSandbox ? ` in ${x.machineId}/${x.machineSandbox}` : x.machineId ? ` on ${x.machineId}` : ''}
            </button>
          ))}
          {w.overlaps.length > 0 && (
            <p className="dim small">
              Found at filing, may repeat: {w.overlaps.map((o) => `${o.ref} “${o.title}” (${o.why})`).join('; ')}
            </p>
          )}
          {w.log.length > 0 && (
            <details className="deleg-log">
              <summary className="dim small">Log · {w.log.at(-1)}</summary>
              <pre className="code">{w.log.join('\n')}</pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
});
