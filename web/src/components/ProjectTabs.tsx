import { useState, type MouseEvent, type ReactNode } from 'react';
import type { ProjectTab } from '../api';
import { PAGE_PATH, PROJECT } from '../base';
import { logout, refreshTabs, switchProject, useProject, useStore } from '../store';
import { NewProjectForm } from './Projects';
import { MasterView } from './MasterView';
import { setMasterOpen, useMasterOpen } from '../master';

/**
 * w8913 (docs/multi-project.md §8, S2b): one tab per project this login can open, along the top of the page, the current
 * one lit. A tab is a link to its project's page (`/` or `/p/<id>/`); a click switches to it in the page itself
 * (switchProject: no load, the bar stays, the project's saved copy is drawn at once), while a middle click or Ctrl+click
 * still opens it in a browser tab of its own. A login with one project sees no bar, so Final Factory's page is as it
 * always was.
 *
 * Each tab keeps a place after its name for what the project waits on (S3's needs-attention count). The admin always
 * sees the bar, with a "+" at its end that adds a project (S2c); its people and grants are in Settings.
 */
export function ProjectTabs({ children }: { children: ReactNode }) {
  const tabs = useStore((s) => s.tabs);
  const admin = useStore((s) => !!s.tabsAdmin);
  const [adding, setAdding] = useState(false);
  const masterOpen = useMasterOpen();
  useProject();
  if (!tabs || (tabs.length < 2 && !admin)) return <>{children}</>;
  // w8925 (docs/master-view.md): "All projects", one chat and one Waiting list across them, for a login of two or more.
  const master = tabs.length >= 2 && masterOpen;
  const waitingAll = tabs.reduce((n, t) => n + (t.waiting ?? 0), 0);
  return (
    <div className="with-tabs">
      <nav className="project-tabs" aria-label="Projects" data-testid="project-tabs">
        {tabs.length >= 2 && (
          <button type="button" className={`project-tab project-tab-all${master ? ' current' : ''}`} onClick={() => setMasterOpen(true)} aria-current={master ? 'page' : undefined} title="Every project: one chat and one Waiting list" data-testid="project-tab-all">
            <span className="project-tab-name">All projects</span>
            {waitingAll ? (
              <span className="project-tab-badge" title={`${waitingAll} waiting on you`}>
                {waitingAll > 99 ? '99+' : waitingAll}
              </span>
            ) : null}
          </button>
        )}
        {tabs.map((t) => (
          <Tab key={t.id} tab={t} current={!master && t.path === PAGE_PATH} />
        ))}
        {admin && (
          <button type="button" className="project-tab project-tab-add" title="Add a project" aria-label="Add a project" data-testid="project-tab-add" onClick={() => setAdding(!adding)}>
            +
          </button>
        )}
      </nav>
      {adding && (
        <div className="project-add-pop" role="dialog" aria-label="Add a project">
          <h3>New project</h3>
          <NewProjectForm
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
    </div>
  );
}

function Tab({ tab, current }: { tab: ProjectTab; current: boolean }) {
  return (
    <a className={`project-tab${current ? ' current' : ''}`} href={tab.path} onClick={(e) => inPage(e, tab.path)} aria-current={current ? 'page' : undefined} title={tab.name} data-testid={`project-tab-${tab.id}`}>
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
  return (
    <div className="login" data-testid="project-down">
      <div className="login-card">
        <h1>{opening ? `Opening ${name}…` : `${name} is not running`}</h1>
        <p className="dim project-down-text">
          {opening ? 'You are signed in. This takes a few seconds and opens by itself.' : 'Its page opens by itself as soon as it starts. Nothing here needs you meanwhile.'}
        </p>
        <button type="button" onClick={() => void logout()}>
          Sign out
        </button>
      </div>
    </div>
  );
}
