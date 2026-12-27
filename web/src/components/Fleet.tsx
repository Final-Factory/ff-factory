// Every computer and what it is working on (shared/fleet.ts), drawn twice: as collapsible groups in the
// sidebar, and as one card per computer on the Overview board. A group is its header (name, online, load,
// sandbox and editor counts) and its sandboxes with their live agents (every worker runs in one, w536).
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AppState, HostHealth, Provider, SessionInfo, UserInfo } from '../../../shared/types';
import { benchGlance } from '../../../shared/benchGlance';
import { BenchStopButtons } from './BenchStop';
import { cpuPct, disksHint, memPct, metricsLine, metricsStale, rootDisk } from '../../../shared/providerMetrics';
import { agentLimitHint, agentsLine, capacityHint, capacityLine, ffuLine, fleetOf, placesLine, slotCall, type FleetComputer, type FleetSandbox, type PersonWait, type PlaceAgents, type SlotCall } from '../../../shared/fleet';
import { liveReady } from '../../../shared/liveReady';
import { useAttention } from '../attention';
import { sessionIndex } from '../store';
import { heavyWorkLine } from '../../../shared/workSettings.ts';
import { agentView, fmtBytes, fmtRelative, lsGet, lsSet, machineSandboxGlance, navigate, providerOffWord, unityLabel, unityTone, useNow, type Glance, type Route, type Tone } from '../util';
import { PAUSED_STATE } from '../../../shared/availability.ts';
import { AttentionButton, DrawerButton } from './ShellButtons';
import { describe, gpuPct, level, ramLvl, ramPct, type Lvl } from './SystemMeters';
import { Dot, Icon } from './ui';
import { useKeepScroll } from '../scrollKeep';
import { OVERVIEW_MODE_KEY, cardsSummary, readMode, writeMode, type OverviewMode } from '../../../shared/workerCards';
import { WorkerBoard, useWorkerCards } from './WorkerCards';
import { scopeCards, type LedgerScope } from '../../../shared/ledgerScope';
import { usePortalViews } from '../ledgerScope';

type Variant = 'side' | 'board';

/** Where the user is, so the sidebar can mark it. */
export interface FleetSelection {
  sandbox?: string;
  sessionId?: string;
}

const osName = (p: string | undefined) => (!p ? '' : p.startsWith('win') ? 'Windows' : p.startsWith('darwin') ? 'Mac' : p.startsWith('linux') ? 'Linux' : p.split(' ')[0]);

const ago = (iso: string, now: number) => fmtRelative(iso, now).replace(' ago', '').replace('just now', 'now');

/**
 * An agent in a few words: needs you (a permission), busy, starting, between turns (w475: working on a check-in or a task, or
 * queued or blocked, w643), waiting on a person (w1430; w1521: "asked you" when that is the viewer, "waits on Ben" otherwise,
 * in grey: it is answered in the orchestrator chat, not here), or idle.
 */
function agentState(s: SessionInfo, wait?: PersonWait, me?: Pick<UserInfo, 'displayName'>): { word: string; tone: Tone; detail?: string } {
  if (s.pendingPermissions.length || s.status === 'waiting_permission') return { word: 'needs you', tone: 'amber' };
  // No agent host started for it (w691): blocked on its machine, whatever its status says.
  if (s.hostFailure) return { word: 'blocked', tone: 'violet', detail: agentView(s).waitsOn };
  // w1968: a ticket of its own waits in its machine's bench queue (or for a Unity slot): blocked on it, not busy; a ticket it
  // holds is said beside busy.
  const q = agentView(s);
  if (q.label === 'Blocked' && q.waitsOn?.startsWith('waiting for ')) return { word: 'blocked', tone: 'violet', detail: q.waitsOn };
  const holds = q.waitsOn?.startsWith('holds ') ? q.waitsOn.split(' · ')[0] : undefined;
  if (s.status === 'running') return { word: holds ? 'holds lock' : 'busy', tone: 'blue', ...(holds ? { detail: holds } : {}) };
  if (s.status === 'starting') return { word: 'starting', tone: 'blue' };
  if (wait) {
    const mine = !!me && wait.on.some((n) => n.toLowerCase() === me.displayName.toLowerCase());
    return { word: mine ? 'asked you' : `waits on ${wait.on.join(', ') || 'a person'}`, tone: 'grey', detail: s.waitingOn?.what };
  }
  const v = agentView(s);
  if (v.waitsOn) return { word: v.label.toLowerCase(), tone: v.tone, detail: v.waitsOn };
  // Stopped, but its check-in or a queued message will resume it (w509): listed as Stopped.
  if (s.status === 'stopped') return { word: 'stopped', tone: 'grey', detail: v.text.replace(/^Stopped \(|\)$/g, '') };
  return { word: 'idle', tone: 'grey' };
}

/** The tooltip's second line: the live agents by name. */
const agentsHint = (a: PlaceAgents) => (a.live.length ? `\nAgents: ${a.live.map((s) => s.title).join(', ')}` : '');

const sandboxRoute = (sb: FleetSandbox, sessionId?: string): Route => ({ view: 'msandbox', machineId: sb.machineId!, sandboxId: sb.id, sessionId });

// ---------------------------------------------------------------- collapsed groups (per viewer)

const COLLAPSED = 'ffsb.fleet.collapsed';

function useCollapsed(): [Set<string>, (key: string) => void] {
  const [set, setSet] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(lsGet(COLLAPSED) ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  });
  const toggle = (key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSet(next);
    lsSet(COLLAPSED, next.size ? JSON.stringify([...next]) : null);
  };
  return [set, toggle];
}

// ---------------------------------------------------------------- the pieces

/** CPU, RAM, GPU and disk in one line: a small bar and a number each; hover for the full numbers. */
function Meters({ c, health, now }: { c: FleetComputer; health?: HostHealth; now: number }) {
  const s = c.stats;
  if (!s) {
    const m = c.machine;
    const text = !c.online ? `offline${m?.lastSeen ? ` · seen ${fmtRelative(m.lastSeen, now)}` : ''}` : 'no numbers yet';
    return <span className="fl-meters fl-meters-off">{text}</span>;
  }
  // The host's disks are its guard's volumes where it has them: the fullest one stands for them all.
  const guarded = c.host && health?.disks.length ? health.disks.filter((d) => d.totalBytes && d.freeBytes !== undefined) : [];
  const disk = guarded.length
    ? guarded.map((d) => ({ used: ((d.totalBytes! - d.freeBytes!) / d.totalBytes!) * 100, free: d.freeBytes!, lvl: (d.level === 'critical' ? 'crit' : d.level) as Lvl })).sort((a, b) => b.used - a.used)[0]
    : s.diskTotalBytes && s.diskFreeBytes !== undefined
      ? { used: ((s.diskTotalBytes - s.diskFreeBytes) / s.diskTotalBytes) * 100, free: s.diskFreeBytes, lvl: level(((s.diskTotalBytes - s.diskFreeBytes) / s.diskTotalBytes) * 100, 85, 95) }
      : undefined;
  const g = gpuPct(s);
  const orphans = s.unity?.playerList?.filter((p) => p.owner === 'orphan' || p.owner === 'stopped').length ?? 0;
  const cells: { label: string; pct?: number; text: string; lvl: Lvl }[] = [
    { label: 'CPU', pct: s.loadPct, text: `${Math.round(s.loadPct)}%`, lvl: level(s.loadPct) },
    { label: 'RAM', pct: ramPct(s), text: `${Math.round(ramPct(s))}%`, lvl: ramLvl(s) },
    // "GPU" either way (VRAM in use on a discrete card, how busy it is on Apple Silicon); the hover says which.
    ...(g !== undefined ? [{ label: 'GPU', pct: g, text: `${Math.round(g)}%`, lvl: level(g) }] : []),
    // "1.1T" free: the unit's letter only, so the four fit the sidebar on any font.
    ...(disk ? [{ label: 'Disk', pct: disk.used, text: fmtBytes(disk.free).replace(/ ([KMGT])B$/, '$1'), lvl: disk.lvl }] : []),
  ];
  return (
    <span className="fl-meters" title={describe({ name: c.name, stats: s, online: c.online, host: c.host })}>
      {cells.map((m) => (
        <span key={m.label} className="fl-meter" data-testid={`meter-${m.label}`}>
          <span className={`mbar lvl-bg-${m.lvl}`} aria-hidden>
            <i style={{ height: `${Math.max(8, Math.min(100, m.pct ?? 0))}%` }} />
          </span>
          {m.label} <b className={`lvl-${m.lvl}`}>{m.text}</b>
        </span>
      ))}
      {/* Game players nobody owns (w1196): the daemon ends them; until it has, they show here. The hover lists each. */}
      {orphans > 0 && (
        <span className="fl-meter lvl-warn" data-testid="orphan-players">
          {orphans} leftover player{orphans === 1 ? '' : 's'}
        </span>
      )}
      {/* w8913 S4: other projects' agents here; a project's name only for a person with a grant to it (server/machineCensus.ts). */}
      {!!s.others?.length && (
        <span className="fl-meter" data-testid="other-projects" title="Agents of other projects on this computer. They count against its agent limit.">
          Others: {s.others.map((o) => `${o.name} ${o.workers}${o.cap ? `/${o.cap}` : ''}`).join(', ')}
        </span>
      )}
    </span>
  );
}

/** A computer's name, state, load and counts. */
function Head({ c, health, now, fold, bench = true }: { c: FleetComputer; health?: HostHealth; now: number; fold?: boolean; bench?: boolean }) {
  // The host with its own daemon (docs/beast-machine.md): its dot says whether that daemon, which runs its sandboxes, is up.
  const d = c.daemon;
  const tone: Tone = c.machine
    ? c.machine.status === 'deploying'
      ? 'blue'
      : c.machine.status === 'error'
        ? 'red'
        : c.online
          ? c.machine.pause?.paused
            ? 'amber'
            : 'green'
          : 'grey'
    : d && (!d.online || d.status === 'error')
      ? 'red'
      : d?.status === 'deploying'
        ? 'blue'
        : 'green';
  const state = c.machine?.status === 'deploying' ? 'setting up' : c.machine?.status === 'error' ? 'error' : c.online ? (c.machine?.pause?.paused ? PAUSED_STATE : 'online') : 'offline';
  const heavy = heavyWorkLine(c.machine ?? c.daemon, now);
  const daemonState = d ? (d.status === 'deploying' ? 'daemon setting up' : !d.online ? 'daemon offline' : d.status === 'error' ? 'daemon error' : '') : '';
  return (
    <>
      <span className="fl-title">
        <Dot tone={tone} pulse={tone === 'blue'} title={c.host ? daemonState || (d ? 'host and its daemon online' : 'host') : state} />
        <span className="fl-name">{c.name}</span>
        <span className="fl-os" data-testid="fl-os" title={c.machine?.pause?.paused ? c.machine.pause.detail : undefined}>
          {/* An offline computer without numbers says "offline · seen 3h ago" on the line under it: not twice (w8985). */}
          {[osName(c.platform), c.host ? 'host' : state === 'online' || (state === 'offline' && !c.stats) ? '' : state, daemonState].filter(Boolean).join(' · ')}
        </span>
        {c.attention > 0 && (
          <span className="badge badge-amber" title="Waiting on you">
            {c.attention}
          </span>
        )}
        {fold && <Icon name="chevron" size={12} />}
      </span>
      {heavy && (
        <span className="fl-cap" data-testid="fl-no-heavy" title={heavy}>
          {heavy}
        </span>
      )}
      <Meters c={c} health={health} now={now} />
      <SlotLines c={c} />
      <span className="fl-cap" data-testid="fl-capacity" title={capacityHint(c)}>
        {capacityLine(c)}
      </span>
      {bench && <BenchLine c={c} now={now} compact={fold} />}
    </>
  );
}

/**
 * Its bench queue (w1835; lothsahn: "Please display on FF factory's webpage for the machine view whether each machine is in
 * shared or exclusive lock mode"): Exclusive, Shared or Free, who holds it and for how long, what waits, and the next timed
 * leg; the hover lists every ticket. Nothing for an offline machine or a daemon that does not report it.
 */
function BenchLine({ c, now, compact }: { c: FleetComputer; now: number; compact?: boolean }) {
  const g = c.online ? benchGlance(c.bench, now) : undefined;
  if (!g) return null;
  // Two short lines, so the sidebar's width keeps both: who holds it, then its times, what waits and what its turn closed.
  // A warned turn (w1832: it ends in 5 minutes) says so first, in the mode's colour.
  // The sidebar's narrow column keeps two short lines: who holds it, its times and how many wait; the rest is in the hover.
  const rest = (compact ? [g.waiting] : [g.waiting, g.next, g.closed]).filter(Boolean).join(' · ');
  const sub = g.times || rest ? (
    <>
      {g.times && (g.warned ? <b className="tone-amber">{g.times}</b> : g.times)}
      {g.times && rest && ' · '}
      {rest}
    </>
  ) : null;
  return (
    <span className="fl-bench" data-testid="fl-bench" data-mode={g.mode} title={g.hint}>
      <span className="fl-bench-line">
        Bench lock <b className={`tone-${g.tone}`}>{g.label}</b>
        {(compact ? g.short : g.detail) && ` · ${compact ? g.short : g.detail}`}
      </span>
      {sub && (
        <span className="fl-bench-line" data-testid="fl-bench-sub">
          {sub}
        </span>
      )}
    </span>
  );
}

function AgentLine({ s, wait, me, now, active, variant, onOpen }: { s: SessionInfo; wait?: PersonWait; me?: UserInfo; now: number; active: boolean; variant: Variant; onOpen: () => void }) {
  const st = agentState(s, wait, me);
  return (
    <button
      className={`fl-agent${active ? ' active' : ''}`}
      onClick={onOpen}
      title={`${s.title}: ${st.word}${st.detail ? ` (${st.detail})` : ''}, last active ${fmtRelative(s.lastActivityAt, now)}${s.requestedBy ? ` · for ${s.requestedBy.displayName}` : ''}${s.model ? ` · ${s.model}` : ''}`}
      data-testid="fl-agent"
    >
      <Dot tone={st.tone} pulse={s.status === 'running'} />
      <span className="fl-agent-title">{s.title}</span>
      {/* w8985: every board row has the column, so the names line up; empty where no person is named. */}
      {variant === 'board' && (
        <span className="fl-agent-for" title={s.requestedBy ? `for ${s.requestedBy.displayName}` : undefined}>
          {s.requestedBy?.displayName}
        </span>
      )}
      <span className={`fl-agent-state tone-${st.tone}`}>{st.word}</span>
      {variant === 'board' && st.detail && (
        <span className="fl-agent-why" data-testid="fl-agent-why">
          {st.detail}
        </span>
      )}
      <span className="fl-agent-age">{ago(s.lastActivityAt, now)}</span>
    </button>
  );
}

/**
 * A place's chats (w1430): those that matter now (shared/fleet.ts chatMatters), and the open chat. w6993 (lothsahn: "The regular
 * sandbox slots don't need to show +older"): no finished chats here; the portal sends only the agents at work in each place
 * (server/index.ts machineView), and a place's own page lists its whole history.
 */
function Agents({ agents, me, now, sel, variant, open }: { agents: PlaceAgents; me?: UserInfo; now: number; sel: FleetSelection; variant: Variant; open: (s: SessionInfo) => void }) {
  const picked = agents.older.find((s) => s.id === sel.sessionId);
  const list = picked ? [...agents.shown, picked] : agents.shown;
  if (!list.length) return null;
  const waitOf = (s: SessionInfo) => agents.waits.find((x) => x.session.id === s.id);
  return (
    <div className="fl-agents">
      {list.map((s) => (
        <AgentLine key={s.id} s={s} wait={waitOf(s)} me={me} now={now} active={sel.sessionId === s.id} variant={variant} onOpen={() => open(s)} />
      ))}
    </div>
  );
}

/**
 * The slot's call to the viewer (w1430): "Live view: go" opens the waiting worker's Live view. It is the first line under the
 * slot's row, on the row's text edge, so the row keeps its name, branch and Unity mark where they were. A question has no
 * button (w1521): it is answered in the orchestrator chat.
 */
function CallButton({ call, onGo }: { call: SlotCall; onGo: () => void }) {
  const what = call.session.waitingOn?.what;
  const ready = call.ready;
  // w1838: a view that cannot be used now says what it waits on, in the outlined chip with its state's dot; never the go pill.
  const notReady = !!ready && !ready.ready;
  // w1599: a view up that waits on nobody here is the outlined chip of the board's free-slot line, not the amber pill.
  const quiet = call.kind === 'watch' || notReady;
  const asks = `${call.request && !call.session.title.startsWith(`${call.request}:`) ? `${call.request}: ` : ''}${call.session.title} waits on you${what ? `: ${what}` : ''}`;
  const title = notReady
    ? `${call.kind === 'watch' ? call.session.title : asks}\nLive view ${ready.label.toLowerCase()}: ${ready.why} ${ready.back}`
    : call.kind === 'watch'
      ? `${call.session.title}: its Live view is up, and you may watch it`
      : `${asks}${what ? '' : ': its Live view is up for you to move the knobs'}`;
  return (
    <button type="button" className={quiet ? 'fl-chip fl-call fl-call-quiet' : 'needs-you fl-call'} onClick={onGo} title={title} data-testid="fl-call" data-ready={ready?.kind}>
      {notReady ? <Dot tone={ready.tone} /> : <span className="lv-rec" aria-hidden />}
      {call.label}
    </button>
  );
}

/** A place row: the state dot, the label (with a FREE badge or the Unity mark), and a line under it. */
function PlaceHead({ glance: g, title, unused, free, unity, sub, active, hint, onClick, testId, link }: { glance: Glance; title: string; unused: boolean; free?: boolean; unity?: { tone: Tone; label: string }; sub: ReactNode; active: boolean; hint: string; onClick: () => void; testId: string; /** A row on a page that reads as a link: a chevron at its end (w8985). */ link?: boolean }) {
  return (
    <button className={`row place fl-place${active ? ' active' : ''}${g.attention ? ' has-attn' : ''}`} onClick={onClick} title={`${title}\n${hint}`} aria-current={active ? 'page' : undefined} data-testid={testId}>
      <span className="row-icon">
        <Dot tone={g.tone} pulse={g.tone === 'blue'} />
      </span>
      <span className="row-main">
        <span className="fl-place-title">
          <span className={`row-title${unused ? ' is-unused' : ''}`}>{title}</span>
          {free && <span className="fl-free">FREE</span>}
          {unity && (
            <span className={`fl-unity tone-${unity.tone}`} title={unity.label} data-testid="fl-unity">
              {unity.label}
            </span>
          )}
        </span>
        <span className="row-sub">{sub}</span>
        {g.progress && <span className="indeterminate row-progress" />}
      </span>
      {g.attention > 0 && (
        <span className="badge badge-amber" title="Waiting on you">
          {g.attention}
        </span>
      )}
      {link && (
        <span className="fl-place-go" aria-hidden>
          <Icon name="chevron" size={14} />
        </span>
      )}
    </button>
  );
}

function SandboxItem({ sb, me, call, now, sel, variant, go, light, page }: { sb: FleetSandbox; me?: UserInfo; call?: SlotCall; now: number; sel: FleetSelection; variant: Variant; go: (r: Route) => void; light?: boolean; /** On a computer's own page (w8985). */ page?: boolean }) {
  const placeGlance = machineSandboxGlance(sb.machineSandbox!, sb.agents.live);
  // A worker here waits on you (w1430): the slot says "Asked you", quietly, with no badge (w1521: "Needs you" and its badge are a
  // permission's, which placeGlance already says), unless something more urgent (a permission, a blocked editor, a failure)
  // already speaks for it; what it is doing is that worker's title.
  const calls = call && call.kind !== 'watch'; // w1599: a view you may watch calls nobody
  const g: Glance = calls && placeGlance.tone !== 'red' && placeGlance.tone !== 'amber' ? { ...placeGlance, tone: 'grey', label: 'Asked you', progress: false } : placeGlance;
  const unityAbout = /^Unity/.test(g.label);
  // One set of words for the editor everywhere (w8985): the sidebar, the Overview and a computer's page say "Unity running",
  // "Unity starting" or "Unity crashed" at the row's end, and nothing while it is off (the hover says "Unity off"). A grey
  // "UNITY" in the sidebar beside the page's "UNITY OFF" gave two answers about one sandbox on one screen (w8938's critic),
  // and a caps "UNITY OFF" on every idle row named a non-state. A row whose own state says it ("Unity blocked") carries no
  // second mark.
  const unity = sb.status === 'ready' && !light && sb.unity !== 'stopped' && !unityAbout ? { tone: unityTone(sb.unity), label: unityLabel[sb.unity] } : undefined;
  const free = sb.free && !calls;
  // The label is the sandbox's name (w575); what it is doing is its live agents' titles, Working first.
  const title = sb.id;
  const titles = calls && !sb.doing.includes(call.session.title) ? [call.session.title, ...sb.doing] : sb.doing;
  // w8985: the agent rows under it name the agents they list, so the line under the name does not say them again (it
  // repeated the row right below it); it counts the ones without a row. With no rows, it names the first at work.
  const rest = titles.filter((t) => !sb.agents.shown.some((s) => s.title === t));
  const doing = !rest.length ? '' : sb.agents.shown.length ? `${rest.length} more ${rest.length === 1 ? 'agent' : 'agents'}` : `${rest[0]}${rest.length > 1 ? ` (+${rest.length - 1})` : ''}`;
  const head = (
    <PlaceHead
      glance={g}
      title={title}
      unused={free}
      free={free}
      unity={unity}
      sub={
        <>
          {!free && (
            <>
              <span className={`tone-${g.tone}`}>{g.label}</span>
              {doing && (
                <>
                  {' · '}
                  <span className="fl-doing" data-testid="fl-doing" title={titles.join('\n')}>
                    {doing}
                  </span>
                </>
              )}
              {sb.branch && ' · '}
            </>
          )}
          {/* w6993: a light agent folder has no branch and no editor: no empty field between two dots, no "Unity off". */}
          {sb.branch && <span className="mono fl-branch">{sb.branch}</span>}
        </>
      }
      active={sel.sandbox === sb.key && !sel.sessionId}
      link={page}
      hint={`Slot ${sb.key} · ${sb.branch}${sb.status === 'ready' ? ` · ${unityLabel[sb.unity]}` : ''}${agentsHint(sb.agents)}${call?.kind === 'asked' ? `\nAsked you${call.session.waitingOn?.what ? `: ${call.session.waitingOn.what}` : ''} (answer it in your orchestrator chat)` : ''}${calls && sb.free ? '\nIts worker is stopped while it waits on you: placement may give the sandbox other work meanwhile' : ''}`}
      onClick={() => go(sandboxRoute(sb))}
      testId="fl-sandbox-row"
    />
  );
  return (
    <div className="fl-sb" data-testid={`fl-sandbox-${sb.key}`}>
      {head}
      {call && call.kind !== 'asked' && (
        <div className="fl-call-line">
          <CallButton call={call} onGo={() => go({ view: 'live', sessionId: call.session.id })} />
        </div>
      )}
      <Agents agents={sb.agents} me={me} now={now} sel={sel} variant={variant} open={(s) => go(sandboxRoute(sb, s.id))} />
    </div>
  );
}

/** Who is looking and the live views they may watch: what a slot's call (slotCall) is worked out from. */
interface Viewer {
  me?: UserInfo;
  views?: AppState['live'];
}

const viewerOf = (app: AppState): Viewer => ({ me: app.me, views: app.config.live?.enabled ? app.live : undefined });

/** A computer's places: its sandboxes (free ones last). On the board, free sandboxes are one line of chips. */
function Places({ c, viewer, now, sel, variant, go, onNewSandbox, rows }: { c: FleetComputer; viewer: Viewer; now: number; sel: FleetSelection; variant: Variant; go: (r: Route) => void; onNewSandbox?: () => void; /** The board's look with every sandbox a row, free ones too (a computer's own page). */ rows?: boolean }) {
  // A free slot where a worker waits on the viewer stays a row, so its call shows (w1430).
  // w1838: the badge reads the view with its sandbox's editor (shared/liveReady.ts), so it says "go" only when it can be used.
  const callOf = (sb: FleetSandbox) => slotCall(sb.agents, viewer.views, viewer.me, (v, s) => liveReady(v, { sandbox: sb.machineSandbox, session: s }));
  const calls = new Map<string, SlotCall | undefined>();
  const free: FleetSandbox[] = [];
  const shown: FleetSandbox[] = [];
  const splitFree = variant === 'board' && !rows;
  for (const sb of c.sandboxes) {
    const call = callOf(sb);
    calls.set(sb.key, call);
    if (splitFree && sb.free && !call) free.push(sb);
    else shown.push(sb);
  }
  return (
    <div className="fl-places">
      {shown.map((sb) => (
        <SandboxItem key={sb.key} sb={sb} me={viewer.me} call={calls.get(sb.key)} now={now} sel={sel} variant={variant} go={go} page={rows} />
      ))}
      {free.length > 0 && (
        <div className="fl-free-line" data-testid="fl-free-line">
          <span className="fl-free">FREE</span>
          {free.map((sb) => (
            <button key={sb.key} className="fl-chip mono" onClick={() => go(sandboxRoute(sb))} title={`${sb.key} · ${sb.branch} · ${unityLabel[sb.unity]}`}>
              {sb.id}
            </button>
          ))}
        </div>
      )}
      {/* w5924: the agents outside a game sandbox, each in a folder of its own: counted in the agents line like any other (w10894). */}
      {(c.lights?.length ?? 0) > 0 && (
        <div className="fl-lights" data-testid="fl-lights">
          {c.lights.map((sb) => (
            <SandboxItem key={sb.key} sb={sb} me={viewer.me} call={callOf(sb)} now={now} sel={sel} variant={variant} go={go} light page={rows} />
          ))}
        </div>
      )}
      {c.host && !c.daemon && (
        <p className="side-empty">The portal runs the orchestrators and the dispatcher; sandboxes and workers are on the computers.</p>
      )}
      {c.host && c.daemon && c.sandboxes.length === 0 && (
        <p className="side-empty">
          No sandboxes yet. Ask the orchestrator for work
          {onNewSandbox && (
            <>
              , or{' '}
              <button className="link-btn" onClick={onNewSandbox}>
                create one
              </button>
            </>
          )}
          .
        </p>
      )}
    </div>
  );
}

/** The inputs and result of the last fleetFor: the sidebar, its groups and the Overview share one per state change. */
let lastFleet: { key: unknown[]; fleet: FleetComputer[] } | undefined;

/** fleetOf, computed once per change of what it reads (the page re-renders on every server event). */
function sameAgentInFleet(a: SessionInfo, b: SessionInfo): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.status === b.status &&
    a.pendingPermissions.length === b.pendingPermissions.length &&
    a.hostFailure === b.hostFailure &&
    a.waitingOn === b.waitingOn &&
    a.wakeAt === b.wakeAt &&
    a.wakeNote === b.wakeNote &&
    a.queuedSend === b.queuedSend &&
    a.queuedOn === b.queuedOn &&
    a.noResume === b.noResume &&
    a.heldSince === b.heldSince &&
    a.placeReleased === b.placeReleased &&
    a.backgroundTasks === b.backgroundTasks &&
    a.backgroundJobs === b.backgroundJobs &&
    a.statusDetail === b.statusDetail
  );
}

function sameSandboxInFleet(a: FleetSandbox, b: FleetSandbox): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.id !== b.id ||
    a.branch !== b.branch ||
    a.unity !== b.unity ||
    a.free !== b.free ||
    a.machineSandbox !== b.machineSandbox ||
    a.agents.stopped !== b.agents.stopped ||
    a.agents.live.length !== b.agents.live.length
  ) {
    return false;
  }
  for (let i = 0; i < a.agents.live.length; i++) {
    if (!sameAgentInFleet(a.agents.live[i], b.agents.live[i])) return false;
  }
  return true;
}

function sameFleetComputer(a: FleetComputer, b: FleetComputer): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.name !== b.name ||
    a.online !== b.online ||
    a.stats !== b.stats ||
    a.machine !== b.machine ||
    a.daemon !== b.daemon ||
    a.bench !== b.bench ||
    agentsLine(a) !== agentsLine(b) ||
    ffuLine(a) !== ffuLine(b) ||
    a.ffu?.holders.join() !== b.ffu?.holders.join() ||
    a.live !== b.live ||
    a.busy !== b.busy ||
    a.editors !== b.editors ||
    a.editorLimit !== b.editorLimit ||
    a.sandboxLimit !== b.sandboxLimit ||
    a.sandboxes.length !== b.sandboxes.length ||
    (a.lights?.length ?? 0) !== (b.lights?.length ?? 0)
  ) {
    return false;
  }
  for (let i = 0; i < a.sandboxes.length; i++) {
    if (!sameSandboxInFleet(a.sandboxes[i], b.sandboxes[i])) return false;
  }
  const al = a.lights ?? [];
  const bl = b.lights ?? [];
  for (let i = 0; i < al.length; i++) {
    if (!sameSandboxInFleet(al[i], bl[i])) return false;
  }
  return true;
}

export function fleetFor(app: AppState): FleetComputer[] {
  const key = [app.sessions, app.machines, app.system, app.machineStats, app.work];
  if (!lastFleet || key.some((k, i) => k !== lastFleet!.key[i])) {
    const next = fleetOf(app, sessionIndex(app.sessions));
    if (lastFleet) {
      const prevByKey = new Map(lastFleet.fleet.map((c) => [c.key, c]));
      for (let i = 0; i < next.length; i++) {
        const prev = prevByKey.get(next[i].key);
        if (prev && sameFleetComputer(prev, next[i])) next[i] = prev;
      }
    }
    lastFleet = { key, fleet: next };
  }
  return lastFleet.fleet;
}

/**
 * One computer's sandboxes and their agents, each a link to its own page: the body of the computer's page (w8938: it
 * said "Workers run in this machine's sandboxes, each with its own page" and linked none of them). The Overview's rows,
 * with every sandbox a row, the free ones too: this page is about the one computer. `empty` shows when it has none.
 */
/**
 * A computer's own page, below its header: what it is (the sidebar card's OS, CPU, RAM, GPU and disk, w8985), then its
 * sandboxes, each a link to its own page, with a way to make one where it has room. `empty` stands in for the list
 * under the same heading when it has none.
 */
export function ComputerPlaces({ app, machineId, empty, onNewSandbox }: { app: AppState; machineId: string; empty: ReactNode; onNewSandbox?: () => void }) {
  const now = useNow(15_000);
  const c = fleetFor(app).find((x) => (x.machine ?? x.daemon)?.id === machineId);
  const none = !c || c.sandboxes.length + (c.lights?.length ?? 0) === 0;
  const room = !!c && c.online && !!onNewSandbox && c.sandboxLimit !== undefined && c.sandboxes.length < c.sandboxLimit;
  return (
    <>
      {c && <ComputerFacts c={c} health={c.host ? app.host?.health : undefined} now={now} />}
      <section className="machine-places" data-testid={none ? undefined : 'machine-places'} aria-label="Sandboxes">
        <h3 className="section-head machine-places-head">
          <span>Sandboxes</span>
          {c && !none && (
            <span className="machine-places-cap" title={capacityHint(c)} data-testid="machine-capacity">
              {placesLine(c)}
            </span>
          )}
          {room && (
            <button className="btn btn-ghost btn-sm machine-places-add" onClick={onNewSandbox} data-testid="machine-new-sandbox" title={`Make a sandbox on ${c!.name}: a worktree of its main clone`}>
              <Icon name="plus" size={13} /> New sandbox
            </button>
          )}
        </h3>
        {none ? empty : <Places c={c!} viewer={viewerOf(app)} now={now} sel={{}} variant="board" go={navigate} rows />}
      </section>
    </>
  );
}

/** "Windows · AMD Ryzen 9 9950X, 32 cores · 64 GB RAM · RTX 4090 · 2 TB disk", then the sidebar's meters. */
function ComputerFacts({ c, health, now }: { c: FleetComputer; health?: HostHealth; now: number }) {
  const s = c.stats;
  const facts = [
    osName(c.platform),
    s?.cpuModel && `${s.cpuModel}${s.cpuCount ? `, ${s.cpuCount} cores` : ''}`,
    s?.memTotalBytes && `${fmtBytes(s.memTotalBytes)} RAM`,
    s?.gpu?.name,
    s?.diskTotalBytes && `${fmtBytes(s.diskTotalBytes)} disk`,
  ].filter(Boolean);
  return (
    <div className="machine-facts" data-testid="machine-facts">
      <span className="machine-facts-text">{facts.join(' · ')}</span>
      {/* Offline, the header already says since when: the meters' "offline · seen 11h ago" would say it again. */}
      {s && <Meters c={c} health={health} now={now} />}
      <SlotLines c={c} />
    </div>
  );
}

// ---------------------------------------------------------------- the sidebar's groups

const ComputerGroup = memo(function ComputerGroup({
  c,
  closed,
  health,
  viewer,
  now,
  sel,
  go,
  toggle,
  onNewSandbox,
}: {
  c: FleetComputer;
  closed: boolean;
  health?: HostHealth;
  viewer: Viewer;
  now: number;
  sel: FleetSelection;
  go: (r: Route) => void;
  toggle: (key: string) => void;
  onNewSandbox?: () => void;
}) {
  return (
    <div className={`fl-group${closed ? ' collapsed' : ''}`} data-testid={`fl-group-${c.key}`}>
      <button className="fl-head" onClick={() => toggle(c.key)} aria-expanded={!closed} title={closed ? `Show ${c.name}'s sandboxes and agents` : `Hide ${c.name}'s sandboxes and agents`}>
        <Head c={c} health={health} now={now} fold />
      </button>
      {!closed && <Places c={c} viewer={viewer} now={now} sel={sel} variant="side" go={go} onNewSandbox={onNewSandbox} />}
    </div>
  );
});

export const FleetGroups = memo(function FleetGroups({ app, sel, go, onNewSandbox }: { app: AppState; sel: FleetSelection; go: (r: Route) => void; onNewSandbox: () => void }) {
  const now = useNow(15_000);
  const [collapsed, toggle] = useCollapsed();
  const toggleStable = useCallback(toggle, [collapsed]);
  const liveViews = app.config.live?.enabled ? app.live : undefined;
  const viewer = useMemo<Viewer>(() => ({ me: app.me, views: liveViews }), [app.me, liveViews]);
  const fleet = fleetFor(app);
  return (
    <>
      {/* Providers first: a short group with no sandboxes, so it stays in view above the machines' lists. */}
      {(app.providers ?? []).map((p) => (
        <ProviderGroup key={p.id} p={p} now={now} go={go} />
      ))}
      {fleet.map((c) => (
        <ComputerGroup
          key={c.key}
          c={c}
          closed={collapsed.has(c.key)}
          health={c.host ? app.host?.health : undefined}
          viewer={viewer}
          now={now}
          sel={sel}
          go={go}
          toggle={toggleStable}
          onNewSandbox={c.host ? onNewSandbox : undefined}
        />
      ))}
    </>
  );
});

/** "425G": a byte count in the unit's letter only, so the cells fit the sidebar. */
const short = (n: number) => fmtBytes(n).replace(/ ([KMGT])B$/, '$1');

/**
 * A provider among the computers (FFBox), from the metrics its connector pushes (shared/providerMetrics.ts): CPU as the
 * 1-minute load over the logical cores (above 100% when more is runnable than it has cores), RAM used of total, GPU
 * "none" (its classes are CPU-only), and free of total for its root filesystem (the others in the hover). After two minutes without an
 * update, or with the connector gone, the last numbers stay, dimmed, under a "stale" or "offline" marker. It opens the
 * provider's page.
 */
function ProviderGroup({ p, now, go }: { p: Provider; now: number; go: (r: Route) => void }) {
  const m = p.metrics;
  const stale = !!m && metricsStale(m, now);
  const tone: Tone = !p.online ? 'grey' : stale || !m ? 'amber' : 'green';
  const marker = !m ? undefined : !p.online ? `${providerOffWord(p)} · seen ${fmtRelative(p.lastSeen ?? m.receivedAt, now)}` : stale ? `stale · updated ${fmtRelative(m.receivedAt, now)}` : undefined;
  const cpu = m && cpuPct(m);
  const ram = m && memPct(m);
  const hasGpu = p.capacity?.classes.some((k) => k.gpu);
  // One disk, the root filesystem: the others are in the hover (Lothsahn, 2026-10-03: they took too much room).
  const disk = m && rootDisk(m);
  const diskUsed = disk && ((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100;
  const cells: { label: string; pct?: number; text: string; lvl: Lvl; hint?: string }[] = m
    ? [
        ...(cpu !== undefined && m.cpu ? [{ label: 'CPU', pct: cpu, text: `${Math.round(cpu)}%`, lvl: level(cpu), hint: `load ${m.cpu.load1} on ${m.cpu.cores} cores` }] : []),
        ...(ram !== undefined && m.mem ? [{ label: 'RAM', pct: ram, text: `${short(m.mem.usedBytes)}/${short(m.mem.totalBytes)}`, lvl: level(ram, 85, 95) }] : []),
        { label: 'GPU', text: hasGpu ? 'n/a' : 'none', lvl: 'ok' as Lvl, hint: hasGpu ? 'not reported' : 'CPU-only' },
        ...(disk ? [{ label: 'Disk', pct: diskUsed, text: `${short(disk.freeBytes)}/${short(disk.totalBytes)}`, lvl: level(diskUsed!, 85, 95), hint: `free of total
${disksHint(m)}` }] : []),
      ]
    : [];
  return (
    <div className="fl-group" data-testid={`fl-group-provider-${p.id}`}>
      <button className="fl-head" onClick={() => go({ view: 'provider', providerId: p.id })} title={`${p.name}: ${metricsLine(m, now)}`}>
        <span className="fl-title">
          <Dot tone={tone} title={p.online ? (stale ? 'connected, metrics stale' : 'connected') : providerOffWord(p)} />
          <span className="fl-name">{p.name}</span>
          <span className="fl-os" data-testid="fl-os">
            Linux · provider{p.home ? ` in ${p.home.name}'s portal` : ''}{m?.cpu ? ` · ${m.cpu.cores} cores` : ''}
          </span>
          {marker && (
            <span className={`fl-stale-tag tone-${tone}`} data-testid="provider-metrics-stale">
              {marker}
            </span>
          )}
        </span>
        {!m ? (
          <span className="fl-meters fl-meters-off" data-testid="provider-metrics-off">
            {p.home && !p.online ? providerOffWord(p) : 'no metrics'}
          </span>
        ) : (
          <span className={`fl-pv-meters${marker ? ' fl-stale' : ''}`} data-testid="provider-meters">
            <span className="fl-meters">
              {cells.map((c) => (
                <span key={c.label} className="fl-meter" data-testid={`meter-${c.label}`} title={c.hint}>
                  {c.pct !== undefined && (
                    <span className={`mbar lvl-bg-${c.lvl}`} aria-hidden>
                      <i style={{ height: `${Math.max(8, Math.min(100, c.pct))}%` }} />
                    </span>
                  )}
                  {c.label} <b className={`lvl-${c.lvl}`}>{c.text}</b>
                </span>
              ))}
            </span>
          </span>
        )}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- the Overview board

export function OverviewBoard({ app, scope = 'project', initialMode, onNewMachine }: { app: AppState; scope?: LedgerScope; initialMode?: OverviewMode; onNewMachine?: () => void }) {
  const isPortal = scope === 'portal';
  const keep = useKeepScroll(isPortal ? 'portal:overview' : 'overview');
  const keepCards = useKeepScroll(isPortal ? 'portal:workers' : 'overview:workers');
  const now = useNow(15_000);
  const fleet = fleetFor(app);
  const live = fleet.reduce((n, c) => n + c.live, 0);
  const busy = fleet.reduce((n, c) => n + c.busy, 0);
  const waiting = useAttention(app).length;
  // The machine view, or one card per worker (w1837); remembered in this browser unless the route names one.
  const [mode, setModeState] = useState<OverviewMode>(() => initialMode ?? readMode(lsGet(OVERVIEW_MODE_KEY)));
  useEffect(() => {
    if (initialMode) setModeState(initialMode);
  }, [initialMode]);
  const setMode = (m: OverviewMode) => {
    setModeState(m);
    lsSet(OVERVIEW_MODE_KEY, writeMode(m));
  };
  const all = useWorkerCards(app, fleet, now, mode === 'workers');
  // w8997 / w9008: scope worker cards to the portal ledger in All projects, and the project ledger in a project tab.
  const portalViews = usePortalViews();
  const cards = useMemo(() => (portalViews || isPortal ? scopeCards(all, app.work, scope) : all), [portalViews, isPortal, scope, all, app.work]);
  const go = (r: Route) => navigate(r);
  return (
    <section className={`overview${isPortal ? ' overview-portal' : ''}`} data-testid={isPortal && mode === 'workers' ? 'portal-workers' : 'overview'} data-mode={mode}>
      <header className="page-head">
        <DrawerButton />
        <span className="page-title">Overview</span>
        <span className="overview-sum dim small">
          {mode === 'workers' ? cardsSummary(cards) : `${live} ${live === 1 ? 'agent' : 'agents'} live · ${busy} busy${waiting ? ` · ${waiting} waiting on you` : ''}`}
        </span>
        <span className="spacer" />
        {isPortal && mode === 'machines' && onNewMachine && (
          <button type="button" className="btn btn-sm btn-outline" data-testid="portal-add-machine" onClick={onNewMachine}>
            Add a computer
          </button>
        )}
        <span className="ov-mode" role="group" aria-label="Show the Overview by" data-testid="overview-mode">
          {(['machines', 'workers'] as const).map((m) => (
            <button key={m} type="button" className={`ov-mode-btn${mode === m ? ' on' : ''}`} aria-pressed={mode === m} onClick={() => setMode(m)} title={m === 'machines' ? 'One column per computer, with its sandboxes' : 'One card per worker: what it is doing and where'} data-testid={`overview-mode-${m}`}>
              {m === 'machines' ? 'Computers' : 'Workers'}
            </button>
          ))}
        </span>
        <AttentionButton portal={isPortal} />
      </header>
      {mode === 'workers' ? (
        <WorkerBoard
          cards={cards}
          now={now}
          scrollRef={keepCards}
          empty={isPortal ? "No worker is on Ryding Factory's own requests now. Ask the All projects chat for work on Ryding Factory and its workers show here." : undefined}
        />
      ) : (
        <div className="board" ref={keep}>
          {fleet.map((c) => (
            <article key={c.key} className="board-card" data-testid={`board-${c.key}`}>
              <header className="board-head">
                {c.machine ? (
                  <button className="board-head-link" onClick={() => go({ view: 'machine', machineId: c.machine!.id })} title={`Open ${c.name}`}>
                    <Head c={c} now={now} bench={false} />
                  </button>
                ) : c.daemon ? (
                  <button className="board-head-link" onClick={() => go({ view: 'machine', machineId: c.daemon!.id })} title={`Open ${c.name}'s daemon (${c.daemon.id})`}>
                    <Head c={c} health={app.host?.health} now={now} bench={false} />
                  </button>
                ) : (
                  <div className="board-head-link">
                    <Head c={c} health={app.host?.health} now={now} bench={false} />
                  </div>
                )}
              </header>
              {/* The card's own row, at its full width (w1835): inside the head it would set the head's width, and with it
                  where the agent count beside the name sits. */}
              <div className="board-bench">
                <BenchLine c={c} now={now} />
                {/* w3730: Stop on the ticket that holds the lock, asked first (the machine's page has one on every ticket). */}
                <BenchStopButtons machineId={(c.machine ?? c.daemon)?.id} bench={c.online ? c.bench : undefined} exclusiveOnly />
              </div>
              <Places c={c} viewer={viewerOf(app)} now={now} sel={{}} variant="board" go={go} />
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/** w10894 (lothsahn): a computer's agents used and available, and its FFU build slots with their holders on hover. */
export function SlotLines({ c }: { c: FleetComputer }) {
  const agents = agentsLine(c);
  const ffu = ffuLine(c);
  return (
    <>
      {agents && (
        <span className="fl-cap" data-testid="fl-agents" title={agentLimitHint(c)}>
          {agents}
        </span>
      )}
      {ffu && (
        <span className="fl-cap" data-testid="fl-ffu" title={[ffu, ...c.ffu!.holders].join('\n')}>
          {ffu}
        </span>
      )}
    </>
  );
}
