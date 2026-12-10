import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import type { ProjectTab } from '../api';
import { PAGE_PATH, PROJECT } from '../base';
import { logout, refreshTabs, switchProject, useProject, useStore } from '../store';
import { NewProjectForm } from './Projects';
import { Lightbox } from './Images';
import { MasterView } from './MasterView';
import { setAddingProject, setMasterOpen, setPortalSettingsOpen, useAddingProject, useMasterOpen, usePortalSettingsOpen } from '../master';
import { PortalSettingsModal } from './Settings';
import { Icon } from './ui';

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
  // w8925 (docs/master-view.md): "All projects", one chat and one Waiting list across them, for a login of two or more.
  const hasAll = bar && (tabs.length >= 2 || portal);
  const master = hasAll && masterOpen;
  const waitingAll = (tabs ?? []).reduce((n, t) => n + (t.waiting ?? 0), 0);
  // w8937: on a phone the strip scrolls; the Settings button at its end scrolls the current tab out of view, so bring it
  // back whenever the current tab or the Portal settings sheet changes.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    nav.current?.querySelector('.project-tab.current')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [master, settingsOpen, tabs?.length]);
  // w8980: a reload of All projects knows it comes back there (sessionStorage, web/src/master.ts) before /api/projects
  // answers; the bar's place is kept for it, so its arrival does not push the page down (measured: a 0.026 layout shift).
  const reserve = !tabs && masterOpen;
  return (
    <div className="with-tabs">
      {reserve && <nav className="project-tabs" aria-hidden="true" data-testid="project-tabs-reserved" />}
      {bar && (
        <nav ref={nav} className="project-tabs" aria-label="Projects" data-testid="project-tabs">
          {hasAll && (
            <button
              type="button"
              className={`project-tab project-tab-all${master ? ' current' : ''}`}
              onClick={() => setMasterOpen(true)}
              aria-current={master ? 'page' : undefined}
              title="Every project: one chat and one Waiting list"
              data-testid="project-tab-all"
            >
              <span className="project-tab-name">All projects</span>
              {waitingAll ? (
                <span className="project-tab-badge" title={`${waitingAll} waiting on you`}>
                  {waitingAll > 99 ? '99+' : waitingAll}
                </span>
              ) : null}
            </button>
          )}
          {(tabs ?? []).map((t) => (
            <Tab key={t.id} tab={t} current={!master && t.path === PAGE_PATH} />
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
        </nav>
      )}
      {bar && portal && settingsOpen && <PortalSettingsModal onClose={() => setPortalSettingsOpen(false)} />}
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
      <div className="tabs-body">
        {master && <MasterView />}
        {/* The project's own page stays as it was under the view, so going back to it is instant. */}
        <div className="tabs-project" style={master ? { display: 'none' } : undefined}>
          {children}
        </div>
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
      aria-label={tab.down ? `${tab.name} (not running)` : undefined}
      data-testid={`project-tab-${tab.id}`}
    >
      {/* w8984: a project that is not running says so on its tab, as its page and the All projects view do. */}
      {tab.down && <span className="project-tab-down" aria-hidden data-testid={`project-tab-down-${tab.id}`} />}
      <span className="project-tab-name">{tab.name}</span>
      {tab.waiting ? (
        <span className="project-tab-badge" title={`${tab.waiting} waiting on you`} data-testid={`project-tab-waiting-${tab.id}`}>
          {tab.waiting > 99 ? '99+' : tab.waiting}
        </span>
      ) : null}
    </a>
  );
}

/** w8913: a plain click on a link to a project's page switches in the page; any other (a new tab, a download) is the browser's. */
export function inPage(e: MouseEvent<HTMLAnchorElement>, path: string) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.defaultPrevented) return;
  e.preventDefault();
  setMasterOpen(false);
  switchProject(path);
}

/** w8913: a cell's page whose project does not answer. The socket keeps trying; the project's first state opens the page. */
export function ProjectDown() {
  const name = useStore((s) => s.tabs?.find((t) => t.id === PROJECT)?.name) ?? PROJECT;
  // w8913: one sign-in covers every tab; a cell still taking this login in opens by itself in a few seconds.
  const opening = useStore((s) => s.opening);
  const tabs = useStore((s) => s.tabs);
  const admin = useStore((s) => !!s.tabsAdmin);
  const portal = useStore((s) => !!s.tabsPortal);
  // w8984: a way on from here, never a dead end. Who has All projects goes back to it; the admin, who can see why the project
  // is down and start it, gets Portal settings (its Projects list says the server's state); a one-project login can only
  // wait or sign out.
  const all = !!tabs && (tabs.length >= 2 || portal);
  const fix = admin && portal;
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
              ? `It restarts by itself after a crash. If it stays down, restart it on the computer that runs it: Portal settings, under Projects, names that computer and says why it is down.`
              : `The portal's admin can start it.`}
          </p>
        )}
        <div className="project-down-actions">
          {all && (
            <button type="button" className="btn btn-outline" data-testid="project-down-all" onClick={() => setMasterOpen(true)}>
              Back to All projects
            </button>
          )}
          {fix && !opening && (
            <button type="button" className="btn btn-outline" data-testid="project-down-settings" onClick={() => setPortalSettingsOpen(true)}>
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
