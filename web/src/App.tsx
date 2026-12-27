import { Activity, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { lazyPanel } from './lazyPanel';
import { dismissedUserKey, undismissed, unitEventKey } from '../../shared/dismissals';
import type { AppState, HostStatus } from '../../shared/types';
import { OnYouProvider, useAttention } from './attention';
import { WaitingPanel } from './components/WaitingPanel';
import { Login } from './components/Login';
import { NoAccess } from './components/Projects';
import { ProjectDown, ProjectTabs } from './components/ProjectTabs';
import { OrchestratorView } from './components/OrchestratorView';
import { SessionView } from './components/SessionView';
import { Sidebar } from './components/Sidebar';
import { api } from './api';
import { Icon } from './components/ui';
import { OverviewBoard } from './components/Fleet';
import { scopeOf, usePortalViews } from './ledgerScope';
import { Toasts } from './components/Toasts';
import { reloadNow, useNewVersion } from './freshness';
import { altPortalLink } from './altUrl';
import { BASE } from './base';
import { allWaiting } from '../../shared/waiting';
import { getState, PageBaseContext, personalOrchestrators, sessionIndex, setDrawer, toast, toastError, useMountedPages, useProject, useStore, wantSession } from './store';
import { sessionRoute } from './attention';
import { displayName, fmtBytes, fmtClock, href, navigate, useMediaQuery, useRoute, type Route } from './util';
import { brandOf, productOf, useProduct } from './brand';

// Route panels and modals not shown on the default home page: loaded on demand to keep initial index.js small.
const NewSandboxModal = lazyPanel(() => import('./components/Modals').then((m) => m.NewSandboxModal), true);
const DispatcherPanel = lazyPanel(() => import('./components/DispatcherPanel').then((m) => m.DispatcherPanel), true);
const StandingAgentModal = lazyPanel(() => import('./components/StandingModal').then((m) => m.StandingAgentModal));
const StandingPanel = lazyPanel(() => import('./components/StandingPanel').then((m) => m.StandingPanel), true);
const MachinePanel = lazyPanel(() => import('./components/MachinePanel').then((m) => m.MachinePanel), true);
const AddMachineModal = lazyPanel(() => import('./components/MachinePanel').then((m) => m.AddMachineModal));
const ProviderPanel = lazyPanel(() => import('./components/ProviderPanel').then((m) => m.ProviderPanel));
const MaxPanel = lazyPanel(() => import('./components/MaxPanel').then((m) => m.MaxPanel));
const MachineSandboxPanel = lazyPanel(() => import('./components/MachineSandboxPanel').then((m) => m.MachineSandboxPanel));
const LiveView = lazyPanel(() => import('./components/LiveView').then((m) => m.LiveView));
const SearchView = lazyPanel(() => import('./components/SearchView').then((m) => m.SearchView), true);

const PanelFallback = (
  <div className="panel-empty">
    <span className="spinner" />
  </div>
);

export function App() {
  // w8913: the project tab bar, over whatever the page shows (none for a login with one project).
  return (
    <ProjectTabs>
      <ProjectPage />
    </ProjectTabs>
  );
}

/**
 * w8913: the page of the project the tab bar has open. A tab switch (store.ts switchProject) keeps the bar and shows
 * that project's own page, so nothing a view held for one project (a scroll place, an open card, a draft's box) shows in
 * the next. w8989: the pages of the last projects opened stay mounted, hidden (store.ts KEEP_MOUNTED), so a tab opened
 * again only shows its page as it was left, with nothing drawn anew; a hidden page's effects are ended until then.
 */
function ProjectPage() {
  const project = useProject();
  const pages = useMountedPages();
  // The browser tab's title until the project's state names it (BrowserTitle): the server set it for the page it served.
  const first = useRef(project);
  useEffect(() => {
    if (project !== first.current && !getState().app) document.title = brandOf(undefined);
  }, [project]);
  const base = project ? `/p/${project}` : '';
  // w8989: where a tab switch's time goes, for the live tabs probe (e2e/probe/tabs.spec.ts): React's commit of the page
  // shown (its layout effects, then its passive ones) after the store's switch (store.ts enterProject's marks).
  useLayoutEffect(() => void performance.mark('fff:tab-layout'), [base]);
  useEffect(() => void performance.mark('fff:tab-effects'), [base]);
  return pages.map((b) => (
    <Activity key={b} mode={b === base ? 'visible' : 'hidden'}>
      <KeptPage base={b} />
    </Activity>
  ));
}

/** One project's page, reading that project's state (store.ts useStore): its own while hidden, the page's once shown. */
const KeptPage = memo(function KeptPage({ base }: { base: string }) {
  const tabsCurrent = useStore((s) => s.tabsCurrent);
  return (
    <PageBaseContext.Provider value={base}>
      <div className="project-page" data-project={base.slice(3) || tabsCurrent || 'portal'}>
        <Page />
      </div>
    </PageBaseContext.Provider>
  );
});

function Page() {
  const auth = useStore((s) => s.auth);
  const app = useStore((s) => s.app);
  const portalOnly = useStore((s) => s.tabsCurrent === 'portal' && BASE === '');
  const tabsPortal = useStore((s) => !!s.tabsPortal);
  const tabsCount = useStore((s) => s.tabs?.length ?? 0);

  if (auth === 'needed') return <Login />;
  // w8946: on a portal-only hub, a non-portal multi-project login uses All projects (MasterView) directly with no hub socket.
  if (portalOnly && !tabsPortal && tabsCount >= 2) return null;
  if (auth === 'elsewhere') return <NoAccess />;
  if (auth === 'down' && !app) return <ProjectDown />;
  if (auth === 'unknown' || !app) {
    return <ConnectingSplash />;
  }
  return (
    <OnYouProvider app={app}>
      <Shell app={app} />
    </OnYouProvider>
  );
}

/** The browser tab's title, with the Waiting on you count in front (w6825: the same count as the panel and the bell). */
function BrowserTitle({ brand }: { brand: string }) {
  const here = useAttention().length;
  // w11643: on a portal-only hub this page is All projects: its title counts what that tab counts.
  const all = useStore((s) => (s.tabsCurrent === 'portal' && BASE === '' && s.tabsPortal && s.tabs ? allWaiting(s.tabs, here).n : undefined));
  const waiting = all ?? here;
  useEffect(() => {
    document.title = waiting ? `(${waiting}) ${brand}` : brand;
  }, [waiting, brand]);
  return null;
}

function Shell({ app }: { app: AppState }) {
  const route = useRoute();
  const wide = useMediaQuery('(min-width: 1280px)');
  const mobile = useMediaQuery('(max-width: 860px)');
  const drawer = useStore((s) => s.drawer);
  const [newSandbox, setNewSandbox] = useState(false);
  const [newStanding, setNewStanding] = useState(false);
  const [newMachine, setNewMachine] = useState(false);
  useStore((s) => s.tabs); // w8913: a cell's page takes its tab's name
  const brand = brandOf(app.config?.project);

  useEffect(() => {
    if (!mobile) setDrawer(false);
  }, [mobile]);

  // Any navigation closes the phone drawer, including one from a modal opened in it (a new standing agent opens its page).
  const at = href(route);
  useEffect(() => setDrawer(false), [at]);

  const byId = sessionIndex(app.sessions);
  const orch = byId.get(app.orchestratorId);
  const portalViews = usePortalViews();
  const portalOnly = useStore((s) => s.tabsCurrent === 'portal' && BASE === '');
  const inPortal = portalOnly || (portalViews && scopeOf(route) === 'portal');
  const portalOrch = app.portalOrchestratorId ? byId.get(app.portalOrchestratorId) : undefined;
  const activeOrch = inPortal ? (portalOrch ?? orch) : orch;
  const openNewSandbox = useCallback(() => setNewSandbox(true), []);
  const openNewStanding = useCallback(() => setNewStanding(true), []);
  const openNewMachine = useCallback(() => setNewMachine(true), []);
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const content = renderRoute(route, app, wide, portalViews, openNewMachine, portalOnly, inPortal, activeOrch);

  return (
    <div className={`shell${drawer ? ' drawer-open' : ''}`}>
      <BrowserTitle brand={brand} />
      <div className="sidebar-wrap">
        <Sidebar
          app={app}
          route={route}
          portalScope={inPortal}
          portalOnly={portalOnly}
          onNewSandbox={openNewSandbox}
          onNewStanding={openNewStanding}
          onNewMachine={openNewMachine}
          onNavigate={closeDrawer}
        />
      </div>
      <div className="scrim" onClick={closeDrawer} />

      <div className="main-col">
        {/* Global notices sit above the page in the layout flow: they push it down, never cover its header. */}
        <div className="gbars">
          <ConnectionBanner />
          <HostBanner host={app.host} app={app} />
        </div>
        <main className={`main main-${content.layout}`}>
          <Suspense fallback={PanelFallback}>{content.node ?? <OrchestratorView session={activeOrch} />}</Suspense>
        </main>
      </div>

      <Suspense fallback={null}>
        {newSandbox && <NewSandboxModal app={app} onClose={() => setNewSandbox(false)} />}
        {newStanding && <StandingAgentModal app={app} onClose={() => setNewStanding(false)} />}
        {newMachine && <AddMachineModal app={app} onClose={() => setNewMachine(false)} />}
      </Suspense>
      <Toasts />
    </div>
  );
}

/**
 * One global notice: an opaque one-line bar in the layout flow above the page (it pushes the page down, never
 * covers it). The text is cut to one line; hover shows it all (title), a click or tap unfolds it. `onDismiss`
 * adds a close button.
 */
/** The GitHub token banner's "Re-check now" (w904): the probe runs at once; the banner clears by itself when it passes. */
async function recheckGithub() {
  try {
    const r = await api.githubRecheck();
    toast(r.ran ? 'GitHub tokens checked again: the banner clears if nothing is missing and GitHub is not rate limiting us' : 'Checked less than 30 seconds ago; try again shortly');
  } catch (e) {
    toastError(e);
  }
}

function Bar({ kind, text, children, onDismiss, busy, action, link }: { kind: 'warn' | 'error'; text: string; children: ReactNode; onDismiss?: () => void; busy?: boolean; action?: { label: string; onClick: () => void }; link?: { label: string; href: string; title?: string } }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`gbar gbar-${kind}${open ? ' open' : ''}${link ? ' gbar-has-link' : ''}`} role="status">
      {busy && <span className="spinner spinner-sm" />}
      <button type="button" className="gbar-text" title={text} aria-expanded={open} onClick={() => setOpen(!open)}>
        {children}
      </button>
      {link && (
        <a href={link.href} target="_blank" rel="noopener noreferrer" className="btn btn-sm gbar-link" title={link.title ?? link.href} data-testid="connection-alt-link">
          <span>{link.label}</span>
          <Icon name="external" size={12} />
        </a>
      )}
      {action && (
        <button type="button" className="btn btn-sm gbar-x" onClick={action.onClick}>
          {action.label}
        </button>
      )}
      {onDismiss && (
        <button type="button" className="btn btn-ghost btn-sm gbar-x" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
          <Icon name="x" size={12} />
        </button>
      )}
    </div>
  );
}

/**
 * Splash screen before the first state lands (including an offline reload when IndexedDB has no saved copy, w9248):
 * after a moment, offer the alternate portal address (LAN or Tailscale) if this browser remembers one from login.
 */
function ConnectingSplash() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 2500);
    return () => clearTimeout(t);
  }, []);
  const alt = slow ? altPortalLink() : undefined;
  return (
    <div className="splash">
      <div className="splash-box">
        <div className="splash-status">
          <span className="spinner" /> Connecting…
        </div>
        {alt && (
          <div className="splash-alt" role="status">
            <p className="splash-alt-hint">Can’t reach this address right now.</p>
            <a href={alt.url} target="_blank" rel="noopener noreferrer" className="btn btn-primary splash-alt-btn" title={`Open ${alt.url} in a new tab`} data-testid="connection-alt-link">
              <span>{alt.label}</span>
              <Icon name="external" size={14} />
            </a>
          </div>
        )}
      </div>
      <Toasts />
    </div>
  );
}

/** The live connection dropped: say so (after a moment, so a quick reconnect does not flash). */
function ConnectionBanner() {
  const open = useStore((s) => s.ws === 'open');
  const shell = useStore((s) => s.shell);
  const appConfig = useStore((s) => s.app?.config);
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (open) {
      setShow(false);
      return;
    }
    const t = setTimeout(() => setShow(true), 2500);
    return () => clearTimeout(t);
  }, [open]);
  if (!show) return null;
  const alt = altPortalLink(appConfig);
  const link = alt ? { label: alt.label, href: alt.url, title: `Open ${alt.url} in a new tab` } : undefined;
  // w6763: a fresh load drawn from the page's saved copy says how old what it shows is until the live state lands.
  if (shell !== null) {
    const at = new Date(shell).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return (
      <Bar kind="warn" busy text={`Showing the copy saved at ${at}. Connecting…${alt ? ` (${alt.url})` : ''}`} link={link}>
        <b>Showing the copy saved at {at}.</b> Connecting…
      </Bar>
    );
  }
  return (
    <Bar kind="warn" busy text={`Connection lost. Reconnecting…${alt ? ` (${alt.url})` : ''}`} link={link}>
      <b>Connection lost.</b> Reconnecting…
    </Bar>
  );
}

/** The server serves a newer web UI than this page runs, and reloading by itself now would lose something (web/src/freshness.ts). */
export function NewVersionBanner() {
  const product = useProduct();
  if (!useNewVersion()) return null;
  return (
    <Bar kind="warn" text={`A new version of ${product} is ready. This page reloads by itself once nothing here would be lost: pictures and files not yet sent, an open dialog, text in a box that keeps no draft. Reload now to use it at once.`} action={{ label: 'Reload', onClick: reloadNow }}>
      <b>A new version of {product} is ready.</b> This page reloads by itself once nothing here would be lost: pictures and files not yet sent, an open dialog, text in a box that keeps no draft. Reload now to use it at once.
    </Bar>
  );
}

/**
 * The server's own trouble: running elevated (no Unity), a restart waiting for agents, the host guard's alarms.
 * Each can be dismissed; it comes back when what it says changes. The VM watchdog's restarts are remembered per person on the
 * server (w751): a closed restart stays closed, a new one shows the bar again.
 */
const HostBanner = memo(function HostBanner({ host, app }: { host?: HostStatus; app: AppState }) {
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const h = host?.health;
  const drive = h && h.sandboxRoot !== 'ok';
  const disk = h && h.level !== 'ok';
  const path = host?.pathHealth;
  const pathShown = !!path?.problems.length || path?.silentMinutes !== undefined;
  const wd = host?.unitWatchdog;
  const gaveUp = wd?.units.filter((u) => u.state === 'gave-up') ?? [];
  // The restarts this person has not closed (w751): the server keeps their closed ones, so a reload, another device and a portal
  // restart do not bring the banner back for the same event; a new restart (another time or unit) does.
  const closed = app.me ? app.settings.dismissedEvents?.[dismissedUserKey(app.me.userId)] : undefined;
  const restarts = undismissed((wd?.events ?? []).filter((e) => e.action !== 'gave-up' && Date.now() - Date.parse(e.at) <= 24 * 3_600_000), closed);
  const wdShown = gaveUp.length > 0 || wd?.silentMinutes !== undefined || restarts.length > 0;
  const tokenWarnings = host?.tokenWarnings ?? [];
  if (!host || (!host.elevated && !host.drain && !drive && !disk && !host.dryRun && !pathShown && !wdShown && !tokenWarnings.length)) return null;
  const low = h?.disks.filter((d) => d.level !== 'ok').map((d) => `${d.path} ${d.freeBytes === undefined ? '?' : fmtBytes(d.freeBytes)} free`).join(', ');
  const byId = sessionIndex(app.sessions);
  const title = (id: string) => byId.get(id)?.title ?? id;
  // `events`: the event keys closing the bar remembers for this person (on the server); other bars are forgotten on reload.
  const bars: { key: string; kind: 'warn' | 'error'; lead: string; rest: string; fixed?: boolean; events?: string[]; action?: { label: string; onClick: () => void } }[] = [];
  // Not dismissible: a dry run (FFSB_DRY_RUN=1) must never pass for the real portal.
  if (host.dryRun) bars.push({ key: 'dryrun', kind: 'error', lead: 'DRY RUN: this is a copy, not the real portal.', rest: host.dryRun, fixed: true });
  if (host.elevated) {
    bars.push({
      key: 'elevated',
      kind: 'error',
      lead: `${productOf(app.config?.project)} is running with administrator rights.`,
      rest: `Every orchestrator shell has admin rights. Run scripts\\restart.cmd to bring it back non-elevated.${host.elevatedWhy ? ` (${host.elevatedWhy})` : ''}`,
    });
  }
  if (drive) {
    bars.push({ key: 'drive', kind: 'error', lead: 'The sandbox drive is offline', rest: `(${h.sandboxRoot}${h.detail ? `: ${h.detail}` : ''}). ${productOf(app.config?.project)} is reattaching it by itself; the editors and agents that were working there come back afterwards.` });
  }
  if (disk && !drive) {
    bars.push({
      key: 'disk',
      kind: h.level === 'critical' ? 'error' : 'warn',
      lead: `Disk space ${h.level === 'critical' ? 'critical' : 'low'}`,
      rest: `(${low}). New editors and agents wait until space is freed${h.level === 'critical' ? '; busy agents were asked to checkpoint, idle editors stopped, and known-safe junk is cleaned up' : ''}.`,
    });
  }
  // The FFBox host's watchdog (fff-vm watch): what is broken on the path from the internet to this portal, which it could not
  // repair, and who must act. Not dismissible: it stays until the check passes. It shows here even while Funnel is down.
  for (const p of path?.problems ?? []) {
    bars.push({
      key: `path-${p.id}`,
      kind: 'error',
      lead: `Portal path problem: ${p.name} (layer ${p.id})${p.since ? ` since ${fmtSince(p.since)}` : ''}.`,
      rest: `${p.line}${p.repair ? ` Last repair: ${p.repair}.` : ''} Who must act: ${p.who || 'see sudo fff-vm watch status on the FFBox host'}.`,
      fixed: true,
    });
  }
  if (path?.silentMinutes !== undefined) {
    bars.push({
      key: 'path-silent',
      kind: 'warn',
      lead: `The portal's path watchdog has been silent for ${path.silentMinutes} minutes.`,
      rest: `Nobody is checking the path from the internet to this portal (fff-vm watch on ${path.host || 'the FFBox host'}; sudo fff-vm watch status).`,
      fixed: true,
    });
  }
  // The VM's unit watchdog (fff-health): a critical systemd unit it gave up restarting needs a person; a silent watchdog restarts
  // nothing; its restarts of the last 24 hours are one bar a person can dismiss (it returns when a new restart happens).
  for (const g of gaveUp) {
    const last = wd?.events.filter((e) => e.unit === g.unit).at(-1);
    bars.push({
      key: `unit-gaveup-${g.unit}`,
      kind: 'error',
      lead: `The VM watchdog gave up restarting ${g.unit}.`,
      rest: `It restarted it ${g.attempts} time${g.attempts === 1 ? '' : 's'} and it did not stay up${last?.why ? ` (${last.why})` : ''}. A person must act: run sudo fffctl status on the VM.`,
      fixed: true,
    });
  }
  if (wd?.silentMinutes !== undefined) {
    bars.push({
      key: 'unit-silent',
      kind: 'warn',
      lead: `The VM's unit watchdog has been silent for ${wd.silentMinutes} minutes.`,
      rest: `Nobody is restarting a critical unit that fails (fff-health${wd.host ? ` on ${wd.host}` : ''}; sudo fffctl status).`,
      fixed: true,
    });
  }
  if (restarts.length) {
    const list = restarts.slice(-3).reverse().map((e) => `${e.unit} at ${fmtSince(e.at)}${e.why ? ` (${e.why})` : ''}`).join('; ');
    bars.push({
      key: 'unit-restarts',
      kind: 'warn',
      lead: `The VM watchdog restarted a critical unit ${restarts.length === 1 ? 'once' : `${restarts.length} times`} in the last 24 hours.`,
      rest: `${list}${restarts.length > 3 ? `; ${restarts.length - 3} more` : ''}.`,
      events: restarts.map(unitEventKey),
    });
  }
  // The Claude token pools (w739): a person's tokens used up or over their caps, and runs inside the dispatcher's reserve.
  // The text names no token but its last four characters; a banner returns when its text changes.
  for (const w of tokenWarnings) {
    // A GitHub token that lacks a requirement (w904): its fix is on github.com; Re-check now reads it again at once.
    if (w.kind === 'github-token') {
      bars.push({ key: `token-${w.id}`, kind: 'warn', lead: 'A GitHub token needs updating.', rest: w.text, action: { label: 'Re-check now', onClick: () => void recheckGithub() } });
      continue;
    }
    // A machine's own gh login that GitHub refuses (w5932): a person signs gh in again at that computer.
    if (w.kind === 'gh-login') {
      bars.push({ key: `token-${w.id}`, kind: 'warn', lead: 'GitHub refuses a computer\'s gh login.', rest: w.text });
      continue;
    }
    // GitHub's rate limit on a token's account (w1186): no permission is missing, so nothing to edit on github.com.
    if (w.kind === 'github-rate-limit') {
      bars.push({ key: `token-${w.id}`, kind: 'warn', lead: 'GitHub is rate limiting us.', rest: w.text, action: { label: 'Re-check now', onClick: () => void recheckGithub() } });
      continue;
    }
    bars.push({ key: `token-${w.id}`, kind: w.kind === 'exhausted' ? 'error' : 'warn', lead: w.kind === 'ci-read' ? `${productOf(app.config?.project)} cannot read CI on pull requests.` : w.kind === 'reserve' ? 'The dispatcher\'s Claude token buffer is in use.' : w.kind === 'exhausted' ? 'All your Claude tokens are used up.' : 'All your Claude tokens are at a limit.', rest: w.text });
  }
  if (host.drain) {
    const d = host.drain;
    bars.push({
      key: 'drain',
      kind: 'warn',
      lead: 'Restart pending',
      rest: `(${d.reason}): waiting for ${d.waitingFor.length ? d.waitingFor.map(title).join(', ') : 'nothing'} to finish, at the latest ${fmtClock(d.deadline)}. Interrupted agents are resumed afterwards.`,
    });
  }
  const shown = bars.filter((b) => !dismissed.has(`${b.key}:${b.lead} ${b.rest}`));
  const dismiss = (b: { key: string; lead: string; rest: string; events?: string[] }) => {
    setDismissed((s) => new Set(s).add(`${b.key}:${b.lead} ${b.rest}`));
    if (b.events?.length) api.dismissEvents(b.events).catch(() => undefined); // on failure the bar returns at the next reload, as before
  };
  if (!shown.length) return null;
  return (
    <>
      {shown.map((b) => (
        <Bar key={b.key} kind={b.kind} text={`${b.lead} ${b.rest}`} onDismiss={b.fixed ? undefined : () => dismiss(b)} action={b.action}>
          <b>{b.lead}</b> {b.rest}
        </Bar>
      ))}
    </>
  );
}, (prev, next) =>
  prev.host === next.host &&
  prev.app.me === next.app.me &&
  prev.app.settings.dismissedEvents === next.app.settings.dismissedEvents &&
  prev.app.config?.project === next.app.config?.project &&
  (!next.host?.drain || prev.app.sessions === next.app.sessions),
);

/** "14:05" for today, "Oct 7 14:05" for another day. */
function fmtSince(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const time = fmtClock(iso);
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

function renderRoute(
  route: Route,
  app: AppState,
  wide: boolean,
  portalViews: boolean,
  onNewMachine: () => void,
  portalOnly: boolean,
  inPortal: boolean,
  activeOrch: AppState['sessions'][number] | undefined,
): { node: ReactNode; layout: string; title: string } {
  // An old #/sandbox/<id> link (the portal's own sandboxes, gone in w510): the same name on this host's own daemon.
  if (route.view === 'sandbox') route = { view: 'msandbox', machineId: app.machines.find((m) => m.local)?.id ?? '', sandboxId: route.sandboxId, sessionId: route.sessionId };
  const byId = sessionIndex(app.sessions);
  const orch = activeOrch ?? byId.get(app.orchestratorId);
  const homeRoute: Route = inPortal && !portalOnly ? { view: 'portal-home' } : { view: 'home' };
  if (route.view === 'portal-home') {
    if (!portalViews) return { node: <Missing what="page" />, layout: 'single', title: 'Not found' };
    return home(app, wide, orch);
  }
  if (route.view === 'chat') {
    // Someone else's own orchestrator, read only; your own is the home page.
    const targetUser = route.userId.toLowerCase();
    const s = personalOrchestrators(app.sessions).find((x) => x.requestedBy?.userId.toLowerCase() === targetUser);
    if (!s) return { node: <Missing what="conversation" />, layout: 'single', title: 'Not found' };
    if (s.id === app.orchestratorId) return home(app, wide, orch);
    return { layout: 'single', title: s.title, node: <OrchestratorView key={s.id} session={s} readOnly /> };
  }
  // w8997 / w9008: All projects' Dispatcher, Workers and Computers reuse the standard orchestrator layout (no separate top bar).
  if ((route.view === 'dispatcher' && (route.portal || portalOnly)) || route.view === 'workers' || route.view === 'computers' || (route.view === 'overview' && (route.portal || portalOnly))) {
    if (!portalViews) return { node: <Missing what="page" />, layout: 'single', title: 'Not found' };
    if (route.view === 'workers') return { layout: 'single', title: 'Overview', node: <OverviewBoard app={app} scope="portal" initialMode="workers" onNewMachine={onNewMachine} /> };
    if (route.view === 'computers') return { layout: 'single', title: 'Overview', node: <OverviewBoard app={app} scope="portal" initialMode="machines" onNewMachine={onNewMachine} /> };
    if (route.view === 'overview') return { layout: 'single', title: 'Overview', node: <OverviewBoard app={app} scope="portal" onNewMachine={onNewMachine} /> };
    const panel = <DispatcherPanel app={app} tab={route.tab} scope="portal" onClose={() => navigate(homeRoute)} />;
    if (wide) {
      return {
        layout: 'split',
        title: 'Dispatcher',
        node: (
          <>
            <OrchestratorView session={orch} compact />
            {panel}
          </>
        ),
      };
    }
    return { layout: 'single', title: 'Dispatcher', node: panel };
  }
  if (route.view === 'dispatcher') {
    const panel = <DispatcherPanel app={app} tab={route.tab} onClose={() => navigate({ view: 'home' })} />;
    if (wide) {
      return {
        layout: 'split',
        title: 'Dispatcher',
        node: (
          <>
            <OrchestratorView session={orch} compact />
            {panel}
          </>
        ),
      };
    }
    return { layout: 'single', title: 'Dispatcher', node: panel };
  }
  if (route.view === 'waiting') {
    if (route.portal && !portalViews) return { node: <Missing what="page" />, layout: 'single', title: 'Not found' };
    // From 1280 px the list is the home page's panel; below, its own page (the header's button and the phone's bell open it).
    if (wide) return home(app, wide, orch);
    return { layout: 'single', title: 'Waiting on you', node: <WaitingPanel app={app} page /> };
  }
  if (route.view === 'search') {
    return { layout: 'single', title: 'Search', node: <SearchView key={route.q ?? ''} app={app} initial={route.q} /> };
  }
  if (route.view === 'machine') {
    const m = app.machines.find((x) => x.id === route.machineId);
    if (!m) return { node: <Missing what="computer" name={route.machineId} />, layout: 'single', title: 'Not found' };
    const panel = <MachinePanel app={app} machine={m} onClose={() => navigate({ view: 'home' })} />;
    if (wide) {
      return {
        layout: 'split',
        title: m.name ?? m.id,
        node: (
          <>
            <OrchestratorView session={orch} compact />
            {panel}
          </>
        ),
      };
    }
    return { layout: 'single', title: m.name ?? m.id, node: panel };
  }
  if (route.view === 'msandbox') {
    const m = app.machines.find((x) => x.id === route.machineId);
    const sb = m?.sandboxes?.find((x) => x.id === route.sandboxId);
    if (!m || !sb) return { node: <Missing what="sandbox" />, layout: 'single', title: 'Not found' };
    const panel = <MachineSandboxPanel app={app} machine={m} sandbox={sb} sessionId={route.sessionId} onClose={() => navigate({ view: 'home' })} />;
    if (wide) {
      return {
        layout: 'split',
        title: displayName(sb),
        node: (
          <>
            <OrchestratorView session={orch} compact />
            {panel}
          </>
        ),
      };
    }
    return { layout: 'single', title: displayName(sb), node: panel };
  }
  if (route.view === 'overview') {
    return { layout: 'single', title: 'Overview', node: <OverviewBoard app={app} /> };
  }
  if (route.view === 'max') {
    if (!app.max) return { node: <Missing what="page" />, layout: 'single', title: 'Not found' };
    const panel = <MaxPanel app={app} max={app.max} tab={route.tab} onClose={() => navigate({ view: 'home' })} />;
    if (wide) {
      return {
        layout: 'split',
        title: 'Max',
        node: (
          <>
            <OrchestratorView session={orch} compact />
            {panel}
          </>
        ),
      };
    }
    return { layout: 'single', title: 'Max', node: panel };
  }
  if (route.view === 'provider') {
    // FFBox is listed only while switched on or set up; its page (with what it needs) opens either way.
    const p = app.providers?.find((x) => x.id === route.providerId) ?? (app.ffbox?.id === route.providerId ? app.ffbox : undefined);
    if (!p) return { node: <Missing what="provider" />, layout: 'single', title: 'Not found' };
    const panel = <ProviderPanel provider={p} tab={route.tab} item={route.item} onClose={() => navigate({ view: 'home' })} />;
    if (wide) {
      return {
        layout: 'split',
        title: p.name,
        node: (
          <>
            <OrchestratorView session={orch} compact />
            {panel}
          </>
        ),
      };
    }
    return { layout: 'single', title: p.name, node: panel };
  }
  if (route.view === 'agent') {
    const a = app.standingAgents.find((x) => x.id === route.agentId);
    if (!a) return { node: <Missing what="standing agent" />, layout: 'single', title: 'Not found' };
    const panel = <StandingPanel app={app} agent={a} tab={route.tab} onClose={() => navigate({ view: 'home' })} />;
    if (wide) {
      return {
        layout: 'split',
        title: a.name,
        node: (
          <>
            <OrchestratorView session={orch} compact />
            {panel}
          </>
        ),
      };
    }
    return { layout: 'single', title: a.name, node: panel };
  }
  if (route.view === 'live') {
    // Off, or no view for this session (it ended, or this person may not watch it): the same panel as any page that is gone.
    const s = byId.get(route.sessionId);
    const v = app.live?.find((x) => x.sessionId === route.sessionId);
    if (!app.config.live?.enabled || !s || !v) return { node: <Missing what="live view" />, layout: 'single', title: 'Not found' };
    return { layout: wide ? 'live' : 'single', title: s.title, node: <LiveView app={app} session={s} view={v} wide={wide} /> };
  }
  if (route.view === 'session') {
    const s = byId.get(route.sessionId);
    if (!s) return { node: <MissingSession id={route.sessionId} />, layout: 'single', title: 'Session' };
    if (s.id === app.orchestratorId || s.id === app.portalOrchestratorId) return home(app, wide, s);
    if (s.kind === 'orchestrator') return renderRoute(sessionRoute(s, app), app, wide, portalViews, onNewMachine, portalOnly, inPortal, activeOrch);
    return {
      layout: 'single',
      title: s.title,
      node: (
        <SessionView
          session={s}
          fullWidth
          readOnly={s.kind === 'ops' ? "Only portal owners' own orchestrators give the orchestration worker jobs (their ops_worker tool); nobody writes to it here. Every command it runs is in this transcript, with secrets redacted." : undefined}
          onBack={() =>
            navigate(
              s.machineId && s.machineSandbox
                  ? { view: 'msandbox', machineId: s.machineId, sandboxId: s.machineSandbox, sessionId: s.id }
                  : s.machineId && !s.standingId
                  ? { view: 'machine', machineId: s.machineId, sessionId: s.id }
                  : s.standingId
                  ? { view: 'agent', agentId: s.standingId, tab: 'conversation' }
                  : { view: 'home' },
            )
          }
        />
      ),
    };
  }
  return home(app, wide, orch);
}

/**
 * The home page (w6825, layout B of r228): your orchestrator, and from 1280 px the Waiting on you list as its right panel, with
 * no click. Below that the chat alone: its header's "N waiting on you" button (or the phone's bell) opens the list's page.
 * The chat is the same element as on the other split pages, so it stays mounted when another page takes the panel.
 */
function home(app: AppState, wide: boolean, orchOverride?: AppState['sessions'][number]): { node: ReactNode; layout: string; title: string } {
  const orch = orchOverride ?? sessionIndex(app.sessions).get(app.orchestratorId);
  if (!wide) return { node: <OrchestratorView session={orch} />, layout: 'single', title: 'Orchestrator' };
  return {
    layout: 'split',
    title: 'Orchestrator',
    node: (
      <>
        <OrchestratorView session={orch} compact />
        <WaitingPanel app={app} />
      </>
    ),
  };
}

/**
 * A session the page's state does not hold (w5907): a finished one older than the page's window is fetched (wantSession)
 * and shown once it comes; only one the server has no record of is "no longer exists".
 */
function MissingSession({ id }: { id: string }) {
  const lookup = useStore((s) => s.sessionLookups[id]);
  useEffect(() => wantSession(id), [id]);
  if (lookup === 'none') return <Missing what="session" />;
  return <div className="panel-empty">{lookup === 'loading' ? <p>Loading this older session…</p> : <p>Loading…</p>}</div>;
}

/**
 * A page the address names but the portal does not hold. With the name the address gave (w8984), it says the name is not
 * known: the portal cannot tell one that never existed from one removed, so it claims neither.
 */
function Missing({ what, name }: { what: string; name?: string }) {
  return (
    <div className="panel-empty" data-testid="not-found">
      <p>{name ? <>The portal does not know a {what} called “{name}”.</> : <>That {what} no longer exists.</>}</p>
      <button className="btn btn-outline" onClick={() => navigate({ view: 'home' })}>
        Back to the orchestrator
      </button>
    </div>
  );
}
