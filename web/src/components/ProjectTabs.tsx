import { Activity, Suspense, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { lazyPanel } from '../lazyPanel';
import { api, type ProjectTab } from '../api';
import type { CellStartView } from '../../../shared/types';
import { BASE, PAGE_PATH, PROJECT } from '../base';
import { logout, refreshTabs, switchProject, useProject, useStore } from '../store';
import { DeviceRequests } from './DeviceRequests';
import { NewProjectForm } from './Projects';
import { NewVersionBanner } from '../App';
import { Lightbox } from './Images';
import { MasterView } from './MasterView';
import { setAddingProject, setMasterOpen, setPortalSettingsOpen, useAddingProject, useMasterOpen, usePortalSettingsOpen } from '../master';
import { Icon } from './ui';
import { useRoute } from '../util';
import { scopeOf } from '../ledgerScope';
import { allWaiting } from '../../../shared/waiting';

const PortalSettingsModal = lazyPanel(() => import('./Settings').then((m) => m.PortalSettingsModal));

/**
 * w8913 (docs/multi-project.md §8, S2b): one tab per project this login can open, along the top of the page, the current
 * one lit. A tab is a link to its project's page (`/` or `/p/<id>/`); a click switches to it in the page itself
 * (switchProject: no load, the bar stays, the project's saved copy is drawn at once), while a middle click or Ctrl+click
 * still opens it in a browser tab of its own. A login with one project sees no bar, so Final Factory's page is as it
 * always was.
 *
 * Each tab keeps a place after its name for what the project waits on (S3's needs-attention count). The admin always
 * sees the bar, with a "+" at its end that adds a project (S2c); its people and grants are in the portal's Settings (w8937).
 */
export function ProjectTabs({ children }: { children: ReactNode }) {
  const tabs = useStore((s) => s.tabs);
  const admin = useStore((s) => !!s.tabsAdmin);
  // w8937: who manages the portal itself sees the bar and All projects even with one project: the portal's settings are there.
  const portal = useStore((s) => !!s.tabsPortal);
  const tabsCurrent = useStore((s) => s.tabsCurrent);
  // In web/src/master.ts: the All projects view of a person with no project opens the same form in its own page, and
  // only one of the two is open at a time (w8938).
  const adding = useAddingProject();
  const setAdding = setAddingProject;
  const masterOpen = useMasterOpen();
  const settingsOpen = usePortalSettingsOpen();
  useProject();
  // w8937: the page is always under the same wrapper, bar or none, so the bar's arrival (after /api/projects answers)
  // adds the bar and keeps the page mounted: no remount that drops the focus and caret restored at load.
  const bar = !!tabs && (tabs.length >= 2 || admin || portal);
  // w8925 (docs/master-view.md): "All projects", for a login of two or more projects or a portal owner.
  const hasAll = bar && (tabs.length >= 2 || portal);
  // w9008: portal owners use the standard orchestrator Shell (Sidebar + OrchestratorView + WaitingPanel) on the hub
  // directly—never the separate MasterView aggregator overlay. Non-portal multi-project members keep MasterView.
  const master = hasAll && !portal && masterOpen;
  // w8997 / w9008: All projects is lit on the hub's portal routes (and on a portal-only hub's `/`).
  const route = useRoute();
  const portalOnly = tabsCurrent === 'portal' && BASE === '';
  const allViews = hasAll && portal && BASE === '' && (portalOnly || scopeOf(route) === 'portal');
  const allLit = master || allViews;
  const portalWaiting = useStore((s) => s.portalWaiting);
  const { n: waitingAll, title: waitingWhere } = allWaiting(tabs, portalWaiting);
  // w8937: on a phone the strip scrolls; the Settings button at its end scrolls the current tab out of view, so bring it
  // back whenever the current tab or the Portal settings sheet changes.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const current = nav.current?.querySelector(':scope > .project-tab.current');
    if (nav.current && current) reveal(nav.current, current);
  }, [allLit, settingsOpen, tabs?.length]);
  // w8938: the strip has no scrollbar, so an end with tabs out of sight shows an arrow, as the portal's other tab rows do
  // (TabRow, ui.tsx). By the tabs, not scrollWidth: a tab under the pinned gear is out of sight, one that only stands in
  // the bar's own padding is not. The state is set only when a flag flips, so a scroll draws nothing new meanwhile.
  const [more, setMore] = useState({ start: false, end: false });
  // After an arrow's press the tab that slides under the still pointer is not lit as if picked (as TabRow): the strip
  // stays quiet till the pointer moves.
  const [quiet, setQuiet] = useState<{ x: number; y: number } | null>(null);
  const tabsKey = (tabs ?? []).map((t) => `${t.id}:${t.down ? 1 : 0}:${t.waiting ?? 0}`).join('|');
  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    const measure = () => {
      const { rects, first, last, left, right } = strip(el);
      const start = !!first && first.left < left - 1;
      const end = !!last && last.right > right + 1;
      setMore((m) => (m.start === start && m.end === end ? m : { start, end }));
      // w8988: the strip's own end stops it short of a tab's edge, so the tab before the "Earlier projects" arrow can rest
      // there as a sliver (the live probe's phone, after one press: the "ts" of All projects and its lit edge, 14 px). At
      // the end only: a tab's start swiped into sight by hand stays, to be tapped. A part too narrow to read is covered by
      // the arrow's own background (styles.css). Written to the element, not state: it changes with every frame of a scroll.
      const arrow = parseFloat(getComputedStyle(el).getPropertyValue('--project-tabs-arrow')) || 32;
      const from = left + arrow;
      const atEnd = el.scrollLeft >= el.scrollWidth - el.clientWidth - 1;
      const head = start && atEnd ? rects.find((r) => r.left < from && r.right > from) : undefined;
      cover(el, head ? head.right - from : 0);
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    ro?.observe(el);
    for (const c of Array.from(el.children)) ro?.observe(c);
    return () => {
      el.removeEventListener('scroll', measure);
      ro?.disconnect();
    };
  }, [bar, tabsKey, admin, portal]);
  // A page that way, to a tab's edge: the first tab cut at the far end lands whole beside the arrow at the near one (and
  // the last cut at the start, beside the far one), so no name rests half under an arrow or the gear. The strip's own
  // start and end stop it sooner.
  const page = (dir: 1 | -1, e: MouseEvent<HTMLElement>) => {
    const el = nav.current;
    if (!el) return;
    const { rects, left, right } = strip(el);
    const from = left + e.currentTarget.offsetWidth;
    const to = right - e.currentTarget.offsetWidth;
    // 16 px: a tab that would not move the strip on (one wider than the room between the arrows) is passed over.
    const cut =
      dir > 0 ? rects.find((r) => r.right > to + 1 && r.left - from > 16) : [...rects].reverse().find((r) => r.left < from - 1 && to - r.right > 16);
    const by = cut ? (dir > 0 ? cut.left - from : cut.right - to) : dir * el.scrollWidth;
    setQuiet({ x: e.clientX, y: e.clientY });
    el.scrollTo({ left: el.scrollLeft + by, behavior: 'smooth' });
  };
  // w8980: a reload of All projects knows it comes back there (sessionStorage, web/src/master.ts) before /api/projects
  // answers; the bar's place is kept for it, so its arrival does not push the page down (measured: a 0.026 layout shift).
  const reserve = !tabs && masterOpen;
  return (
    <div className="with-tabs">
      {reserve && <nav className="project-tabs" aria-hidden="true" data-testid="project-tabs-reserved" />}
      {bar && (
        <nav
          ref={nav}
          className={`project-tabs${quiet ? ' quiet' : ''}`}
          aria-label="Projects"
          data-testid="project-tabs"
          onPointerMove={quiet ? (e) => Math.abs(e.clientX - quiet.x) + Math.abs(e.clientY - quiet.y) > 2 && setQuiet(null) : undefined}
          // A tab the keyboard reaches stands clear of the arrows and the gear too. Not one a pointer pressed: moving the
          // strip under a press would lose its click.
          onFocus={(e) => e.target.parentElement === e.currentTarget && e.target.matches('.project-tab:focus-visible') && reveal(e.currentTarget, e.target)}
        >
          {/* w8938: a cap at each end stays in sight while the tabs scroll under it (styles.css .project-tabs-cap). It
              takes no room in the row; its arrow lies over the tabs, so one that shows or goes moves no tab. */}
          <span className="project-tabs-cap project-tabs-cap-start">
            {more.start && (
              <button
                type="button"
                className="project-tabs-arrow project-tabs-earlier"
                title="Earlier projects"
                aria-label="Earlier projects"
                data-testid="project-tabs-earlier"
                onClick={(e) => page(-1, e)}
              >
                <Icon name="back" size={15} />
              </button>
            )}
          </span>
          {hasAll && (
            <button
              type="button"
              className={`project-tab project-tab-all${allLit ? ' current' : ''}`}
              onClick={() => {
                if (portal) {
                  setMasterOpen(false);
                  switchProject('/', false, tabsCurrent === 'portal' ? '#/' : '#/portal');
                } else {
                  setMasterOpen(true);
                }
              }}
              aria-current={allLit ? 'page' : undefined}
              title={portal ? 'Master orchestrator (All projects)' : 'Every project: one chat and one Waiting list'}
              data-testid="project-tab-all"
            >
              <span className="project-tab-name">All projects</span>
              {waitingAll ? (
                <span className="project-tab-badge sum" title={waitingWhere} data-testid="project-tab-all-badge">
                  {waitingAll > 99 ? '99+' : waitingAll}
                </span>
              ) : null}
            </button>
          )}
          {(tabs ?? []).map((t) => (
            <Tab key={t.id} tab={t} current={!allLit && t.path === PAGE_PATH} />
          ))}
          {admin && (
            <button
              type="button"
              className="project-tab project-tab-add"
              title="Add a project"
              aria-label="Add a project"
              data-testid="project-tab-add"
              onClick={() => setAdding(adding === 'bar' ? false : 'bar')}
            >
              +
            </button>
          )}
          <span className={`project-tabs-cap project-tabs-cap-end${portal ? ' project-tabs-cap-gear' : ''}`}>
            {more.end && (
              <button
                type="button"
                className="project-tabs-arrow project-tabs-more"
                title="More projects"
                aria-label="More projects"
                data-testid="project-tabs-more"
                onClick={(e) => page(1, e)}
              >
                <Icon name="chevron" size={15} />
              </button>
            )}
            {portal && (
              <button
                type="button"
                className="project-tab project-tab-settings"
                aria-expanded={settingsOpen}
                title="The portal's settings: the vault, people, devices"
                aria-label="Portal settings"
                data-testid="portal-settings-open"
                onClick={() => setPortalSettingsOpen(true)}
              >
                <Icon name="settings" size={16} />
                <span className="project-tab-name">Settings</span>
              </button>
            )}
          </span>
        </nav>
      )}
      <Suspense fallback={null}>
        {bar && portal && settingsOpen && <PortalSettingsModal onClose={() => setPortalSettingsOpen(false)} />}
      </Suspense>
      {bar && adding === 'bar' && (
        <div className="project-add-pop" role="dialog" aria-label="Add a project">
          <h3>New project</h3>
          <NewProjectForm
            autoFocus
            onCancel={() => setAdding(false)}
            onAdded={(p) => {
              setAdding(false);
              refreshTabs();
              switchProject(`/p/${p.id}/`);
            }}
          />
        </div>
      )}
      <div className="gbars portal-gbars" data-testid="portal-gbars">
        <NewVersionBanner />
        <DeviceRequests active={portal} />
      </div>
      <div className="tabs-body">
        {master && <MasterView />}
        {/* The project's own page stays mounted under the view, paused via Activity so going back to it is instant without burning timers/renders underneath. */}
        <Activity mode={master ? 'hidden' : 'visible'}>
          <div className="tabs-project">{children}</div>
        </Activity>
      </div>
      {/* One full-size viewer for whichever is up, a project's page or the All projects view (w8938): inside the project's
          page it was hidden with that page, so a still clicked in All projects opened nothing. */}
      <Lightbox />
    </div>
  );
}

function Tab({ tab, current }: { tab: ProjectTab; current: boolean }) {
  return (
    <a
      className={`project-tab${current ? ' current' : ''}${tab.down ? ' down' : ''}`}
      href={tab.path}
      onClick={(e) => inPage(e, tab.path)}
      aria-current={current ? 'page' : undefined}
      title={tab.down ? `${tab.name}: not running` : tab.name}
      data-testid={`project-tab-${tab.id}`}
    >
      <span className="project-tab-name">{tab.name}</span>
      {/* w8984: a project that is not running says so on its tab, as its page and the All projects view do. */}
      {tab.down && (
        <span className="project-tab-down" data-testid={`project-tab-down-${tab.id}`}>
          not running
        </span>
      )}
      {tab.waiting ? (
        <span className="project-tab-badge" title={`${tab.waiting} waiting on you`} data-testid={`project-tab-waiting-${tab.id}`}>
          {tab.waiting > 99 ? '99+' : tab.waiting}
        </span>
      ) : null}
    </a>
  );
}

/**
 * w8938: the strip as the screen has it, in px. `rects` are its own tabs (All projects, each project's and "+"; the gear
 * stands in the end cap). `left` and `right` are where a tab is out of sight: the bar's left edge, and the pinned gear's
 * left edge or, with no gear, the bar's right edge.
 */
/** w8988: a tab's part beside an arrow narrower than this is a sliver, not a name: about two letters. */
const SLIVER = 32;

function cover(el: HTMLElement, width: number) {
  if (width > 0.5 && width < SLIVER) {
    el.style.setProperty('--project-tabs-cover', `${Math.ceil(width)}px`);
    el.dataset.cover = '';
  } else if ('cover' in el.dataset) {
    el.style.removeProperty('--project-tabs-cover');
    delete el.dataset.cover;
  }
}

function strip(el: HTMLElement) {
  const box = el.getBoundingClientRect();
  const cap = el.querySelector(':scope > .project-tabs-cap-end')?.getBoundingClientRect();
  const rects = Array.from(el.querySelectorAll(':scope > .project-tab')).map((t) => t.getBoundingClientRect());
  return { rects, first: rects[0], last: rects[rects.length - 1], left: box.left, right: cap && cap.width > 0 ? cap.left : box.right };
}

/**
 * w8938: scrolls the strip, if it must, so this tab stands whole between the arrows' places, clear of an arrow and the
 * gear; a tab wider than that room shows its start. In code, not `scroll-padding` on the strip: with a padding, a press
 * on an arrow or the gear (they stand inside it, and a button that takes the focus is scrolled "into view") moved the
 * strip by itself (measured in Chromium and WebKit: 160 and 191 px), so one press of an arrow ran to the bar's end.
 */
function reveal(el: HTMLElement, tab: Element) {
  const { left, right } = strip(el);
  const arrow = parseFloat(getComputedStyle(el).getPropertyValue('--project-tabs-arrow')) || 32;
  const r = tab.getBoundingClientRect();
  const from = left + arrow;
  const to = right - arrow;
  const by = r.left < from || r.width > to - from ? r.left - from : r.right > to ? r.right - to : 0;
  // The strip's own start and end stop it: there no arrow stands, and the tab is whole at the bar's padding.
  if (Math.abs(by) > 0.5) el.scrollLeft += by;
}

/** w8913: a plain click on a link to a project's page switches in the page; any other (a new tab, a download) is the browser's. */
export function inPage(e: MouseEvent<HTMLAnchorElement>, path: string) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.defaultPrevented) return;
  e.preventDefault();
  setMasterOpen(false);
  switchProject(path);
}

/** w11544: an owner starts the project's stopped portal from its own page; the page opens by itself once it answers. */
function StartProject() {
  const [view, setView] = useState<CellStartView>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let off = false;
    const read = () =>
      api.projectStart(PROJECT).then(
        (v) => !off && setView(v),
        () => {},
      );
    void read();
    const t = setInterval(() => void read(), 5_000);
    return () => {
      off = true;
      clearInterval(t);
    };
  }, []);
  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setView(await api.startProject(PROJECT));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const failed = error ?? view?.failed;
  if (!view || (!view.canStart && !view.starting && !failed)) return null;
  return (
    <>
      <div className="project-down-actions">
        <button type="button" className="btn btn-primary" data-testid="project-down-start" disabled={busy || !view.canStart} onClick={() => void start()}>
          {busy || view.starting ? 'Starting…' : 'Start'}
        </button>
      </div>
      {!busy && !view.starting && failed && (
        <p className="small project-down-text" role="alert" data-testid="project-down-failed">
          It did not start: {failed}
        </p>
      )}
    </>
  );
}

/** w8913: a cell's page whose project does not answer. The socket keeps trying; the project's first state opens the page. */
export function ProjectDown() {
  const name = useStore((s) => s.tabs?.find((t) => t.id === PROJECT)?.name) ?? PROJECT;
  // w8913: one sign-in covers every tab; a cell still taking this login in opens by itself in a few seconds.
  const opening = useStore((s) => s.opening);
  const tabs = useStore((s) => s.tabs);
  const tabsCurrent = useStore((s) => s.tabsCurrent);
  const admin = useStore((s) => !!s.tabsAdmin);
  const portal = useStore((s) => !!s.tabsPortal);
  // w8984: a way on from here, never a dead end. Who has All projects goes back to it; the admin, who can see why the project
  // is down and start it, gets Portal settings (its Projects list says the server's state); a one-project login can only
  // wait or sign out.
  const all = !!tabs && (tabs.length >= 2 || portal);
  const fix = admin && portal;
  const openAll = () => {
    if (portal) {
      setMasterOpen(false);
      switchProject('/', false, tabsCurrent === 'portal' ? '#/' : '#/portal');
    } else {
      setMasterOpen(true);
    }
  };
  return (
    <div className="login" data-testid="project-down">
      <div className="login-card">
        <h1>{opening ? `Opening ${name}…` : `${name} is not running`}</h1>
        <p className="dim project-down-text">
          {opening
            ? 'You are signed in. This takes a few seconds and opens by itself.'
            : fix
              ? 'Its page opens by itself as soon as it starts.'
              : 'Its page opens by itself as soon as it starts. Nothing here needs you meanwhile.'}
        </p>
        {!opening && (
          <p className="small dim project-down-text" data-testid="project-down-why">
            {fix
              ? `It restarts by itself after a crash. If it stays down, Portal settings, under Projects, names the computer that runs it and says why it is down.`
              : portal
                ? 'It restarts by itself after a crash.'
                : `The portal's admin can start it.`}
          </p>
        )}
        {portal && !opening && <StartProject />}
        <div className="project-down-actions">
          {all && (
            <button type="button" className="btn btn-outline" data-testid="project-down-all" onClick={openAll}>
              Back to All projects
            </button>
          )}
          {fix && !opening && (
            <button
              type="button"
              className="btn btn-outline"
              data-testid="project-down-settings"
              onClick={() => {
                openAll();
                setPortalSettingsOpen(true);
              }}
            >
              See why in portal settings
            </button>
          )}
          {!opening && (
            <button type="button" className={`btn ${all ? 'btn-ghost' : 'btn-outline'}`} data-testid="project-down-signout" onClick={() => void logout()}>
              Sign out
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
