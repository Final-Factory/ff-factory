import { useState, type ReactNode } from 'react';
import type { AppState, SessionInfo } from '../../../shared/types';
import type { FleetComputer } from '../../../shared/fleet';
import { sessionIndex, useStore } from '../store';
import { PAGE_PATH, PROJECT } from '../base';
import { useAttention, type AttentionItem } from '../attention';
import {
  contextGlance,
  chatOwner,
  otherChats,
  dispatcherGlance,
  fmtCost,
  isBusy,
  isOpenWork,
  navigate,
  providerGlance,
  agentView,
  standingGlance,
  useNow,
  useWorkLive,
  versionLabel,
  type Glance,
  type Route,
} from '../util';
import { Dot, Icon, type IconName } from './ui';
import { pushMode, usePush } from '../notify';
import { bubbleItems, unreadHere, type BubbleItem } from './PeopleMessages';
import { SettingsModal } from './Settings';
import { SystemFooter } from './SystemMeters';
import { ExternalStrip } from './External';
import { FleetGroups, fleetFor, type FleetSelection } from './Fleet';
import { brandOf, pageProject, productOf } from '../brand';
import { scopeWork } from '../../../shared/ledgerScope';
import { usePortalViews } from '../ledgerScope';

export function Sidebar({
  app,
  route,
  portalScope,
  portalOnly,
  onNewSandbox,
  onNewStanding,
  onNewMachine,
  onNavigate,
}: {
  app: AppState;
  route: Route;
  portalScope?: boolean;
  portalOnly?: boolean;
  onNewSandbox: () => void;
  onNewStanding: () => void;
  onNewMachine: () => void;
  onNavigate: () => void;
}) {
  const push = usePush();
  const notifying = pushMode(push) !== 'off';
  const now = useNow(15_000);
  const [settings, setSettings] = useState(false);
  const attention = useAttention(app);
  const sessionsById = sessionIndex(app.sessions);
  const orchId = portalScope && app.portalOrchestratorId ? app.portalOrchestratorId : app.orchestratorId;
  const orch = sessionsById.get(orchId);
  // Messages from people still unread in your chat, and your orchestrator's own "[for you]" ones (w3253): those its bubble
  // cleared and can still undo are not counted (w1546).
  const clearing = useStore((s) => s.clearing[orchId]);
  const unread = unreadHere(bubbleItems(orch), clearing);
  // The other people's own orchestrators (read only here), and the dispatcher with its open requests (docs/orchestrators.md).
  // w9026: one row per person, never the viewer's own project orchestrator (All projects) nor anyone's portal one.
  const others = otherChats(app.sessions, [orchId, app.orchestratorId], app.me?.userId);
  const dispatcher = app.dispatcherId ? sessionsById.get(app.dispatcherId) : undefined;
  // The one orchestration worker in the portal VM (w597, docs/ops-worker.md): its own row, never game capacity.
  const ops = app.sessions.find((s) => s.kind === 'ops');
  // The same live states the Dispatcher page counts (w1089): one workLiveAll map, so the row and the page always agree.
  const live = useWorkLive(app, app.work ?? [], now);
  // w8997 / w9008: scope the Dispatcher row to the portal ledger in All projects, and the project ledger in a project tab.
  const portalViews = usePortalViews();
  const scopedWork = portalScope ? scopeWork(app.work, 'portal') : portalViews ? scopeWork(app.work, 'project') : (app.work ?? []);
  const ledger = dispatcherGlance(dispatcher, scopedWork.filter(isOpenWork), live, app.me?.userId);
  // Something waits on this person at the dispatcher (w1228): its row opens the page that clears it.
  const waitsOnMe = attention.some((i) => i.kind === 'wait');
  const selection = selectionOf(route, sessionsById);
  const fleet = fleetFor(app);
  // w8913: a cell's page reads as its project (its tab's name, once the tab bar has it).
  useStore((s) => s.tabs);
  // w8984: this page's project by its tab's name, when the login has more than one.
  const tabName = useStore((s) => ((s.tabs?.length ?? 0) > 1 ? s.tabs?.find((t) => t.path === PAGE_PATH)?.name : undefined));
  const project = pageProject(app.config?.project);

  const go = (r: Route) => {
    navigate(r);
    onNavigate();
  };

  return (
    <aside className="sidebar">
      <div className="side-head">
        <div className="brand-mark" aria-hidden>
          <svg viewBox="0 0 32 32" width="24" height="24">
            <rect width="32" height="32" rx="7" fill="var(--panel-2)" />
            <path d="M8 23V9h13M8 16h9" stroke="var(--accent)" strokeWidth="3.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            <circle cx="24" cy="22" r="3" fill="var(--accent)" />
          </svg>
        </div>
        {/* w15: another job's install reads "Ryding Factory" over "for <project>". w9003: Final Factory's too reads "Ryding
            Factory" over its project or host name, stacked: beside the longer name the host was squeezed a letter a line. */}
        <div className="brand-text brand-stacked" title={brandOf(project)}>
          <span className="brand-name">{productOf(project)}</span>
          {project?.custom ? (
            <span className="brand-host">{project.product ? `for ${project.name}` : project.name}</span>
          ) : tabName ? (
            // w8984 (the w8938 walk): with more than one project the drawer names the one it belongs to; the host is its hover.
            <>
              <span className="brand-host brand-project" title={app.system?.hostname ? `on ${app.system.hostname}` : undefined} data-testid="brand-project">
                {tabName}
              </span>
              {app.system?.hostname && <span className="brand-host brand-host-wide">{app.system.hostname}</span>}
            </>
          ) : (
            app.system?.hostname && <span className="brand-host">{app.system.hostname}</span>
          )}
        </div>
        <button className="btn btn-ghost btn-icon side-icon" title="Search every conversation" aria-label="Search" onClick={() => go({ view: 'search' })}>
          <Icon name="search" size={17} />
        </button>
        <button className="btn btn-ghost btn-icon side-icon" title={notifying ? 'Settings: notifications are on' : 'Settings: notifications and voice'} aria-label="Settings" onClick={() => setSettings(true)}>
          <Icon name={notifying ? 'bell' : 'bellOff'} size={17} />
        </button>
      </div>

      <div className="side-scroll">
        {orch && (
          <Row
            active={portalScope ? (portalOnly ? route.view === 'home' : route.view === 'portal-home') : route.view === 'home'}
            icon="chat"
            tone={agentView(orch).tone}
            pulse={orch.status === 'running'}
            title="Orchestrator"
            sub={<span className={`tone-${agentView(orch).tone}`}>{agentView(orch).text}</span>}
            hint={ctxHint(portalScope ? 'Your master (All projects) orchestrator' : 'Your own orchestrator', orch)}
            badge={unread.length ? { count: unread.length, hint: `Unread: ${peopleMessagesHint(unread)}` } : undefined}
            onClick={() => go(portalScope && !portalOnly ? { view: 'portal-home' } : { view: 'home' })}
          />
        )}
        {others.length <= 2 ? (
          others.map((s) => {
            const who = chatOwner(s)!;
            return (
              <Row
                key={s.id}
                active={route.view === 'chat' && route.userId.toLowerCase() === who.userId.toLowerCase()}
                icon="chat"
                tone={agentView(s).tone}
                pulse={s.status === 'running'}
                title={who.displayName}
                sub={
                  <>
                    <span className="row-prefix">Orchestrator · </span>
                    <span className={`tone-${agentView(s).tone}`}>{agentView(s).text}</span>
                  </>
                }
                hint={ctxHint(`${who.displayName}’s own orchestrator (read only)`, s)}
                onClick={() => go({ view: 'chat', userId: who.userId })}
              />
            );
          })
        ) : (
          <OtherPeopleChats others={others} route={route} go={go} />
        )}
        {dispatcher && (
          <Row
            active={route.view === 'dispatcher' && (portalScope ? portalOnly || !!route.portal : !route.portal)}
            icon="inbox"
            tone={ledger.tone}
            pulse={isBusy(dispatcher)}
            title="Dispatcher"
            sub={<span className={`tone-${ledger.tone}`}>{ledger.label}</span>}
            hint={ctxHint(waitsOnMe ? 'Requests that wait on you to approve, decline or answer' : 'Everyone’s requests for work and what became of them', dispatcher)}
            onClick={() =>
              go(
                portalScope && !portalOnly
                  ? { view: 'dispatcher', portal: true }
                  : { view: 'dispatcher', ...(waitsOnMe ? { tab: 'waiting' } : {}) },
              )
            }
          />
        )}
        {ops && (
          <Row
            active={route.view === 'session' && route.sessionId === ops.id}
            icon="tools"
            tone={agentView(ops).tone}
            pulse={ops.status === 'running'}
            title="Orchestration worker"
            sub={
              <>
                <span className="row-prefix">Portal VM · </span>
                <span className={`tone-${agentView(ops).tone}`}>{agentView(ops).text}</span>
              </>
            }
            hint="The shell portal owners' orchestrators run orchestration jobs with (ssh to the computers, portal state, computer credentials): every command it runs is in its transcript"
            onClick={() => go({ view: 'session', sessionId: ops.id })}
          />
        )}

        <Row
          active={portalScope ? route.view === 'overview' || route.view === 'workers' || route.view === 'computers' : route.view === 'overview' && !route.portal}
          icon="monitor"
          tone={fleet.some((c) => c.busy > 0) ? 'blue' : 'grey'}
          title="Overview"
          sub={<span>{overviewLine(fleet)}</span>}
          onClick={() => go(portalScope && !portalOnly ? { view: 'overview', portal: true } : { view: 'overview' })}
        />

        {attention.length > 0 && <AttentionList items={attention} onPick={onNavigate} />}

        <Section title="Computers" count={app.machines.filter((m) => !m.local).length + 1 + (app.providers?.length ?? 0)} add="New sandbox" onAdd={onNewSandbox}>
          <FleetGroups app={app} sel={selection} go={go} onNewSandbox={onNewSandbox} />
          {!PROJECT && (
            <button className="link-btn fl-add-machine" onClick={onNewMachine}>
              {app.machines.length ? 'Add a computer' : 'Add a Mac or Windows PC where agents can work'}
            </button>
          )}
        </Section>

        {(app.providers ?? []).length > 0 && (
          <Section title="Providers" count={app.providers!.length}>
            {app.providers!.map((p) => (
              <PlaceRow
                key={p.id}
                title={p.name}
                glance={providerGlance(p, now)}
                active={route.view === 'provider' && route.providerId === p.id}
                hint={`${p.name}: CPU-only containers, reached through its connector${p.connector ? ` (${p.connector.version})` : ''}`}
                onClick={() => go({ view: 'provider', providerId: p.id })}
              />
            ))}
          </Section>
        )}

        <Section title="Standing agents" count={app.standingAgents.length} add="New standing agent" onAdd={onNewStanding}>
          {app.standingAgents.length === 0 && (
            <p className="side-empty">
              Long-lived agents with a job and a schedule.{' '}
              <button className="link-btn" onClick={onNewStanding}>
                Define one
              </button>
              .
            </p>
          )}
          {app.standingAgents.map((a) => (
            <PlaceRow
              key={a.id}
              title={a.name}
              glance={standingGlance(
                a,
                app.delegations.filter((d) => d.agentId === a.id && d.status === 'pending').length,
                now,
              )}
              active={route.view === 'agent' && route.agentId === a.id}
              hint={`${a.model} · today ${fmtCost(a.spend.usd)} of $${a.budget.perDayUsd.toFixed(0)}`}
              onClick={() => go({ view: 'agent', agentId: a.id })}
            />
          ))}
        </Section>
      </div>

      <ExternalStrip app={app} route={route} onNavigate={onNavigate} />
      <SystemFooter app={app} />
      {app.app && (
        <div className="side-foot" data-testid="app-version" title={`${productOf(app.config?.project)} version and git commit`}>
          {versionLabel(app.app)}
        </div>
      )}
      {settings && <SettingsModal app={app.app} onClose={() => setSettings(false)} />}
    </aside>
  );
}

/** What the sidebar marks as open: a sandbox (host "alpha" or machine "m5/sb1"), an agent in one. */
function selectionOf(route: Route, sessions: Map<string, SessionInfo>): FleetSelection {
  if (route.view === 'sandbox') return { sandbox: route.sandboxId, sessionId: route.sessionId };
  if (route.view === 'msandbox') return { sandbox: `${route.machineId}/${route.sandboxId}`, sessionId: route.sessionId };
  if (route.view !== 'session') return {};
  const s = sessions.get(route.sessionId);
  if (s?.sandboxId) return { sandbox: s.sandboxId, sessionId: s.id };
  if (s?.machineId && s.machineSandbox) return { sandbox: `${s.machineId}/${s.machineSandbox}`, sessionId: s.id };
  return {};
}

/** The Overview row's line: how many agents are live and busy across every computer. */
function overviewLine(fleet: FleetComputer[]): string {
  const live = fleet.reduce((n, c) => n + c.live, 0);
  const busy = fleet.reduce((n, c) => n + c.busy, 0);
  return `${fleet.length} ${fleet.length === 1 ? 'computer' : 'computers'} · ${busy} of ${live} ${live === 1 ? 'agent' : 'agents'} busy`;
}

// ---------------------------------------------------------------- rows

function Row({
  active,
  icon,
  tone,
  pulse,
  title,
  sub,
  hint,
  badge,
  onClick,
}: {
  active: boolean;
  icon: IconName;
  tone: Glance['tone'];
  pulse?: boolean;
  title: string;
  sub: ReactNode;
  hint?: string;
  /** Unread messages from other people in your own chat. */
  badge?: { count: number; hint: string };
  onClick: () => void;
}) {
  return (
    <button className={`row${active ? ' active' : ''}`} onClick={onClick} aria-current={active ? 'page' : undefined} title={hint}>
      <span className="row-icon">
        <Icon name={icon} size={16} />
      </span>
      <span className="row-main">
        <span className="row-title">{title}</span>
        <span className="row-sub">{sub}</span>
      </span>
      {badge && (
        <span className="badge badge-amber" title={badge.hint} data-testid="unread-people">
          {badge.count}
        </span>
      )}
      <Dot tone={tone} pulse={pulse} />
    </button>
  );
}

/** A sandbox, machine or standing agent: its name, then what it is doing in words (coloured) and for whom. */
function PlaceRow({ title, unused, prefix, glance: g, active, hint, onClick }: { title: string; unused?: boolean; prefix?: string; glance: Glance; active: boolean; hint: string; onClick: () => void }) {
  return (
    <button className={`row place${active ? ' active' : ''}${g.attention ? ' has-attn' : ''}`} onClick={onClick} title={`${title}\n${hint}`} aria-current={active ? 'page' : undefined}>
      <span className="row-icon">
        <Dot tone={g.tone} pulse={g.tone === 'blue'} />
      </span>
      <span className="row-main">
        <span className={`row-title${unused ? ' is-unused' : ''}`}>{title}</span>
        <span className="row-sub">
          {prefix && <span className="row-prefix">{prefix} · </span>}
          <span className={`tone-${g.tone}`}>{g.label}</span>
          {g.detail && <span className="row-detail"> · {g.detail}</span>}
        </span>
        {g.progress && <span className="indeterminate row-progress" />}
      </span>
      {g.attention > 0 && (
        <span className="badge badge-amber" title="Waiting on you">
          {g.attention}
        </span>
      )}
    </button>
  );
}

function Section({ title, count, add, onAdd, children }: { title: string; count: number; add?: string; onAdd?: () => void; children: ReactNode }) {
  return (
    <section className="side-section">
      <div className="section-head">
        <span>{title}</span>
        {count > 0 && <span className="count">{count}</span>}
        {add && onAdd && (
          <button className="btn btn-ghost btn-icon section-add" onClick={onAdd} title={add} aria-label={add}>
            <Icon name="plus" size={15} />
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

const ATTN_ICON: Record<AttentionItem['kind'], IconName> = { permission: 'bell', delegation: 'inbox', wait: 'inbox', ask: 'chat' };

/** The Waiting on you list's first four rows, in its order (w6825), then "N more"; each opens its card in the list. */
function AttentionList({ items, onPick }: { items: AttentionItem[]; onPick: () => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, 4);
  return (
    <section className="attn" aria-label="Needs you">
      <div className="attn-head">
        <Icon name="bell" size={14} />
        <span>Needs you</span>
        <span className="count">{items.length}</span>
      </div>
      {shown.map((it) => (
        <button
          key={it.key}
          className="attn-item"
          onClick={() => {
            it.open();
            onPick();
          }}
        >
          <Icon name={ATTN_ICON[it.kind]} size={15} />
          <span className="attn-text">
            <span className="attn-title">{it.title}</span>
            <span className="attn-detail">{it.detail}</span>
          </span>
          <Icon name="chevron" size={12} />
        </button>
      ))}
      {items.length > shown.length && (
        <button className="link-btn attn-more" onClick={() => setAll(true)}>
          {items.length - shown.length} more
        </button>
      )}
    </section>
  );
}

/**
 * w9082: when a project has 4+ users (3+ other people), group other people's personal orchestrators behind a compact
 * collapsible row so Dispatcher, Overview, Computers and Standing agents stay above the fold on desktop and phone.
 */
function OtherPeopleChats({ others, route, go }: { others: SessionInfo[]; route: Route; go: (r: Route) => void }) {
  const viewingOther = route.view === 'chat' && others.some((s) => chatOwner(s)?.userId.toLowerCase() === route.userId.toLowerCase());
  const [open, setOpen] = useState(viewingOther);
  const [filter, setFilter] = useState('');
  const running = others.filter((s) => s.status === 'running').length;
  const shown = open || viewingOther;
  const q = filter.trim().toLowerCase();
  const visible = q ? others.filter((s) => {
    const who = chatOwner(s);
    return !!who && (who.displayName.toLowerCase().includes(q) || who.userId.toLowerCase().includes(q));
  }) : others;
  return (
    <div className="side-people" data-testid="sidebar-other-people">
      <button
        type="button"
        className={`row side-people-toggle${viewingOther ? ' active' : ''}`}
        aria-expanded={shown}
        data-testid="sidebar-other-people-toggle"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="chat" size={16} />
        <span className="row-body">
          <span className="row-top">
            <span className="row-title">Other people</span>
            <span className="side-people-meta">
              {running > 0 && <Dot tone="blue" pulse title={`${running} working`} />}
              <span className="row-badge">{others.length}</span>
              <span className={shown ? 'side-people-chev rot-90' : 'side-people-chev'}>
                <Icon name="chevron" size={12} />
              </span>
            </span>
          </span>
          <span className="row-sub dim">
            {running > 0 ? `${running} working` : `${others.length} orchestrators`}
          </span>
        </span>
      </button>
      {shown && (
        <div className="side-people-list" data-testid="sidebar-other-people-list">
          {others.length >= 6 && (
            <input
              type="search"
              className="input input-sm side-people-filter"
              aria-label="Filter people"
              data-testid="sidebar-people-filter"
              placeholder="Filter people…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          )}
          {visible.map((s) => {
            const who = chatOwner(s)!;
            return (
              <Row
                key={s.id}
                active={route.view === 'chat' && route.userId.toLowerCase() === who.userId.toLowerCase()}
                icon="chat"
                tone={agentView(s).tone}
                pulse={s.status === 'running'}
                title={who.displayName}
                sub={
                  <>
                    <span className="row-prefix">Orchestrator · </span>
                    <span className={`tone-${agentView(s).tone}`}>{agentView(s).text}</span>
                  </>
                }
                hint={ctxHint(`${who.displayName}’s own orchestrator (read only)`, s)}
                onClick={() => go({ view: 'chat', userId: who.userId })}
              />
            );
          })}
          {visible.length === 0 && <p className="small dim side-people-empty">No match.</p>}
        </div>
      )}
    </div>
  );
}

/** A row's hint with the orchestrator's context and last compaction under it (w535). */
function ctxHint(what: string, s: SessionInfo): string {
  const c = contextGlance(s, Date.now());
  return c ? `${what}\n${c.line}` : what;
}

/** "2 from Lothsahn, 1 from Ben": whose messages wait in your chat. */
function peopleMessagesHint(list: readonly BubbleItem[]): string {
  const by = new Map<string, number>();
  for (const m of list) by.set(m.from, (by.get(m.from) ?? 0) + 1);
  return [...by].map(([name, n]) => `${n} ${n === 1 ? 'message' : 'messages'} from ${name}`).join(', ');
}
