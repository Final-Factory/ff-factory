import type { ReactNode } from 'react';
import type { ProjectTab } from '../api';
import { PAGE_PATH, PROJECT } from '../base';
import { logout, useStore } from '../store';

/**
 * w8913 (docs/multi-project.md §8, S2b): one tab per project this login can open, along the top of the page, the current
 * one lit. A tab is a plain link to its project's page (`/` or `/p/<id>/`): switching loads that page, its own state and
 * its own saved copy. A login with one project sees no bar, so Final Factory's page is as it always was.
 *
 * Each tab keeps a place after its name for what the project waits on (S3's needs-attention count). The admin's "+" (a
 * new project) comes with S2c; until then the admin adds people and grants in Settings.
 */
export function ProjectTabs({ children }: { children: ReactNode }) {
  const tabs = useStore((s) => s.tabs);
  if (!tabs || tabs.length < 2) return <>{children}</>;
  return (
    <div className="with-tabs">
      <nav className="project-tabs" aria-label="Projects" data-testid="project-tabs">
        {tabs.map((t) => (
          <Tab key={t.id} tab={t} current={t.path === PAGE_PATH} />
        ))}
      </nav>
      <div className="tabs-body">{children}</div>
    </div>
  );
}

function Tab({ tab, current }: { tab: ProjectTab; current: boolean }) {
  return (
    <a className={`project-tab${current ? ' current' : ''}`} href={tab.path} aria-current={current ? 'page' : undefined} title={tab.name} data-testid={`project-tab-${tab.id}`}>
      <span className="project-tab-name">{tab.name}</span>
      {/* S3: the project's needs-attention count goes here (.project-tab-badge). */}
    </a>
  );
}

/** w8913: a cell's page whose project does not answer. The socket keeps trying; the project's first state opens the page. */
export function ProjectDown() {
  const name = useStore((s) => s.tabs?.find((t) => t.id === PROJECT)?.name) ?? PROJECT;
  return (
    <div className="login" data-testid="project-down">
      <div className="login-card">
        <h1>{name} is not running</h1>
        <p className="dim project-down-text">Its page opens by itself as soon as it starts. Nothing here needs you meanwhile.</p>
        <button type="button" onClick={() => void logout()}>
          Sign out
        </button>
      </div>
    </div>
  );
}
