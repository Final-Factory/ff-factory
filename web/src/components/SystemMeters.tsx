import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { noSessionLimit, type AccountUsage, type AgyPlan, type AppState, type CleanupSummary, type HostHealth, type HostStats, type OtherProjectCount, type PlanUsage, type Provider, type ProviderMetrics, type SessionInfo, type SystemStats, type UnitySlotsReport, type UsageMeter } from '../../../shared/types';
import { resetClock, resetText, resetWhen } from '../../../shared/resetText';
import { unitySlotsLine } from '../../../shared/fleet';
import { agyPlanView, type AgyPlanView } from '../../../shared/agyPlanView';
import { cpuPct, disksHint, memPct, metricsLine, metricsStale, rootDisk } from '../../../shared/providerMetrics';
import { memUsed as memUsedOf } from '../../../shared/stats';
import { fmtBytes, fmtClock, fmtCost, fmtRelative, lsGet, lsSet, providerOffWord, useNow } from '../util';
import { Icon } from './ui';
import { api } from '../api';
import { attempt, sessionIndex } from '../store';
import { currentProduct } from '../brand';
import { storeKey } from '../base';

// The sidebar's footer: the load of every computer and the plan usage of every Claude account, in two
// quiet lines; a tap opens the meters. With machines connected each computer is a name and three mini
// bars (CPU, RAM, GPU), so the footer stays the size it was with the host alone.

export type Lvl = 'ok' | 'warn' | 'crit';
export const level = (pct: number, warn = 75, crit = 90): Lvl => (pct >= crit ? 'crit' : pct >= warn ? 'warn' : 'ok');
const worse = (a: Lvl, b: Lvl): Lvl => (a === 'crit' || b === 'crit' ? 'crit' : a === 'warn' || b === 'warn' ? 'warn' : 'ok');

/** One computer in the footer: the host (always first) or a machine, with its numbers when it has any. */
export interface Computer {
  name: string;
  stats?: HostStats & { unity?: UnitySlotsReport; others?: OtherProjectCount[] };
  online: boolean;
  host?: boolean;
  /** Its last clean-up pass (server/cleanup.ts). */
  cleanup?: CleanupSummary;
}

export function computersOf(app: AppState): Computer[] {
  const host: Computer[] = app.system ? [{ name: shortHost(app.system.hostname), stats: app.system, online: true, host: true, cleanup: app.host?.health?.lastCleanup }] : [];
  // The host's own daemon (docs/beast-machine.md) is this same computer: the host's line stands for it.
  return [...host, ...app.machines.filter((m) => !m.local).map((m) => ({ name: m.id, stats: app.machineStats?.[m.id], online: m.online, cleanup: m.lastCleanup }))];
}

const shortHost = (h: string) => h.replace(/\.(local|lan|home)$/i, '');

/**
 * A provider (FFBox) among the computers: what its connector last pushed (shared/providerMetrics.ts), and a marker
 * once that is stale (two minutes without an update) or the connector is gone. Its last numbers stay, dimmed.
 */
export interface ProviderLoad {
  p: Provider;
  m?: ProviderMetrics;
  /** load1 over the logical cores: above 100% when more is runnable than it has cores. */
  cpu?: number;
  ram?: number;
  marker?: string;
  title: string;
}

export function providerLoad(p: Provider, now: number): ProviderLoad {
  const m = p.metrics;
  const marker = !m ? undefined : !p.online ? `${providerOffWord(p)} · seen ${fmtRelative(p.lastSeen ?? m.receivedAt, now)}` : metricsStale(m, now) ? `stale · updated ${fmtRelative(m.receivedAt, now)}` : undefined;
  return { p, m, cpu: m && cpuPct(m), ram: m && memPct(m), marker, title: `${p.name} (provider${p.home ? ` in ${p.home.name}'s portal` : ''}, CPU-only)\n${metricsLine(m, now)}${marker ? `\n${marker}` : ''}` };
}

export const ramPct = (s: HostStats) => (memUsedOf(s) / s.memTotalBytes) * 100;
/** RAM's level: its share, raised by the Mac's own memory pressure (the better signal where RAM is also the GPU's). */
export const ramLvl = (s: HostStats) => worse(level(ramPct(s), 85, 95), s.memPressure === 'critical' ? 'crit' : s.memPressure === 'warn' ? 'warn' : 'ok');
/** A discrete GPU: its VRAM in use. Apple Silicon shares RAM, so how busy it is says more. */
export const gpuPct = (s: HostStats) => (!s.gpu ? undefined : s.gpu.unified ? s.gpu.utilPct : (s.gpu.memUsedMiB / s.gpu.memTotalMiB) * 100);

export function describe(c: Computer): string {
  const s = c.stats;
  if (!s) return c.online ? `${c.name}: online, no numbers yet` : `${c.name}: offline`;
  const gpu = !s.gpu
    ? 'GPU n/a'
    : s.gpu.unified
      ? `GPU ${Math.round(s.gpu.utilPct)}% busy (${(s.gpu.memUsedMiB / 1024).toFixed(1)} GB of the shared RAM)`
      : `VRAM ${Math.round(gpuPct(s)!)}% (${(s.gpu.memUsedMiB / 1024).toFixed(1)} of ${(s.gpu.memTotalMiB / 1024).toFixed(0)} GB), GPU ${Math.round(s.gpu.utilPct)}%`;
  return [
    `${c.name} · ${s.cpuModel} x${s.cpuCount}`,
    `CPU ${Math.round(s.loadPct)}%`,
    `RAM ${Math.round(ramPct(s))}% (${fmtBytes(memUsedOf(s))} of ${fmtBytes(s.memTotalBytes)})${s.memPressure ? `, pressure ${s.memPressure}` : ''}`,
    gpu,
    s.diskFreeBytes !== undefined ? `Disk ${fmtBytes(s.diskFreeBytes)} free` : '',
    // Its Unity editors and game players, each player with its owner and age; an orphan says so (w1196).
    s.unity ? `Unity ${unitySlotsLine(s.unity)}` : '',
    c.cleanup ? `Last clean-up${c.cleanup.by ? " (by the computer's main daemon)" : ''} ${fmtClock(c.cleanup.at)}: ${fmtBytes(c.cleanup.freedBytes ?? 0)} freed (${c.cleanup.removed} item(s))${c.cleanup.listed?.length ? `, ${c.cleanup.listed.length} stale-looking item(s) kept for a person` : ''}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// ---------------------------------------------------------------- accounts

/**
 * The account a session runs on, where the server knows it and there is more than one to tell apart: a Claude account, or
 * (w9097) an Antigravity sign-in, the two engines' accounts counted together. The store's own object, so a selector keeps it.
 */
export function accountOf(app: AppState, sessionId: string): AccountUsage | AgyPlan | undefined {
  const claude = app.accounts ?? [];
  const agy = app.antigravity ?? [];
  if (claude.length + agy.length < 2) return undefined;
  return claude.find((a) => a.sessionIds.includes(sessionId)) ?? agy.find((p) => p.sessionIds.includes(sessionId));
}

const isClaude = (a: AccountUsage | AgyPlan): a is AccountUsage => 'sources' in a;

/** A few characters that tell accounts apart: "…9AAA", a login's name before the @, or an Antigravity sign-in's name. */
export function accountTag(a: AccountUsage | AgyPlan): string {
  if (!isClaude(a)) return a.name.slice(0, 10);
  if (a.kind === 'token') return a.label.slice(a.label.indexOf('…'));
  return (a.email ?? a.label).split('@')[0].slice(0, 10);
}

/** An account as a session's line names it (w9097): "host token …9AAA", "agy-ben", and its engine for the hover. */
export function sessionAccountName(a: AccountUsage | AgyPlan): { engine: 'Claude account' | 'Antigravity sign-in'; label: string } {
  return isClaude(a) ? { engine: 'Claude account', label: a.label } : { engine: 'Antigravity sign-in', label: a.name };
}

/**
 * Where an account stands now: spent until a reset (its weekly or 5-hour window is full and not yet reset), and whether
 * agents run on it this minute. A window whose reset time passed is not spent.
 */
export function accountState(a: AccountUsage, now: number, live = 0): { spentUntil?: string; inUse: boolean } {
  const u = a.usage?.available ? a.usage : undefined;
  const full = [u?.weekly, u?.session].filter((m): m is UsageMeter => !!m && m.percent >= 99.5 && !(m.resetsAt && Date.parse(m.resetsAt) <= now));
  const until = full.map((m) => m.resetsAt).filter((t): t is string => !!t).sort((x, y) => Date.parse(y) - Date.parse(x))[0];
  return { spentUntil: full.length ? (until ?? '') : undefined, inUse: live > 0 };
}

const isLive = (s: SessionInfo | undefined) => !!s && s.status !== 'stopped' && s.status !== 'error';

/** The plan cell: the account closest to its weekly limit, with its hottest other window, and how many more there are. */
function planGlance(app: AppState): { weekly?: UsageMeter; hot?: UsageMeter; tag?: string; more: number; title: string } {
  const accounts = app.accounts;
  if (!accounts) {
    const u = app.usage;
    return { weekly: u?.available ? u.weekly : undefined, hot: hottest(u), more: 0, title: 'Claude plan usage' };
  }
  const known = accounts.filter((a) => a.usage?.available && a.usage.weekly);
  const top = known.sort((a, b) => b.usage!.weekly!.percent - a.usage!.weekly!.percent)[0];
  const title = accounts.map((a) => `${a.label}: ${a.usage?.available && a.usage.weekly ? `weekly ${Math.round(a.usage.weekly.percent)}%` : 'unknown'}`).join('\n');
  return { weekly: top?.usage?.weekly, hot: hottest(top?.usage), tag: accounts.length > 1 && top ? accountTag(top) : undefined, more: Math.max(0, accounts.length - 1), title };
}

function hottest(u: PlanUsage | undefined): UsageMeter | undefined {
  if (!u?.available) return undefined;
  return [u.session, ...u.models].filter((m): m is UsageMeter => !!m && m.percent >= 75).sort((a, b) => b.percent - a.percent)[0];
}

// ---------------------------------------------------------------- the footer

const shortMeterLabel = (label: string) => label.replace(/^Weekly\s+/i, '').replace(/^Session \(5 h\)$/i, '5h');

function Val({ pct, children, warn, crit, lvl }: { pct: number; children: ReactNode; warn?: number; crit?: number; lvl?: Lvl }) {
  return <b className={`lvl-${lvl ?? level(pct, warn, crit)}`}>{children}</b>;
}

export const SystemFooter = memo(function SystemFooter({ app }: { app: AppState }) {
  const [open, setOpen] = useState(() => lsGet(storeKey('ffsb.meters')) === '1');
  const now = useNow(15_000);
  const sys = app.system;
  const rows = useMemo(() => (app.accounts ? planRows(app, now) : undefined), [app.accounts, app.sessions, now]);
  if (!sys) return null;
  const toggle = () => {
    setOpen(!open);
    lsSet(storeKey('ffsb.meters'), open ? null : '1');
  };
  const computers = computersOf(app);
  const providers = (app.providers ?? []).map((p) => providerLoad(p, now));
  const many = computers.length + providers.length > 1;
  const plan = planGlance(app);
  const vram = gpuPct(sys);
  const hasPlan = !!app.usage || !!app.accounts?.length || !!app.antigravity?.length;
  return (
    <div className={`sys-foot${open ? ' open' : ''}${many ? ' many' : ''}`}>
      {open && (
        <div className="sys-sheet-head" data-testid="sys-sheet-head">
          <span className="sys-sheet-title">Computers &amp; plan usage</span>
          <button className="sys-close" onClick={toggle} aria-label="Close the meters" title="Close the meters">
            <Icon name="x" size={14} />
          </button>
        </div>
      )}
      {open && (
        <div className="sys-detail">
          {hasPlan && <UsageRefresh />}
          {rows ? <PlanList rows={rows} agy={app.antigravity} now={now} /> : app.usage && <PlanMeters usage={app.usage} />}
          {!app.accounts && !!app.antigravity?.length && <PlanList rows={[]} agy={app.antigravity} now={now} />}
          {many ? (
            <MachineTable computers={computers} providers={providers} health={app.host?.health} />
          ) : (
            <Meters sys={sys} health={app.host?.health} belowSoft={computers[0]?.cleanup?.belowSoft} />
          )}
        </div>
      )}
      <button className="sys-toggle" onClick={toggle} aria-expanded={open} title={many ? 'Every computer, Claude account and Antigravity sign-in. Tap for the meters.' : `${sys.cpuModel} · ${sys.cpuCount} threads. Tap for the meters.`}>
        <span className="sys-cells">
            {many && computers.map((c) => <MiniBars key={c.name} c={c} />)}
            {many && providers.map((l) => <ProviderMiniBars key={l.p.id} l={l} />)}
            {!many && (
              <>
                <span>
                  CPU <Val pct={sys.loadPct}>{Math.round(sys.loadPct)}%</Val>
                </span>
                <span>
                  RAM <Val pct={ramPct(sys)} lvl={ramLvl(sys)}>{Math.round(ramPct(sys))}%</Val>
                </span>
                {vram !== undefined && (
                  <span>
                    {sys.gpu?.unified ? 'GPU' : 'VRAM'} <Val pct={vram}>{Math.round(vram)}%</Val>
                  </span>
                )}
              </>
            )}
            {hasPlan && rows && rows.length > 1 && <PlanSummary rows={rows} now={now} />}
            {hasPlan && !(rows && rows.length > 1) && (
              <span title={plan.title} data-testid="plan-glance">
                Plan{' '}
                {plan.weekly ? (
                  <>
                    <Val pct={plan.weekly.percent}>{Math.round(plan.weekly.percent)}%</Val>
                    {plan.tag && <span className="plan-tag"> {plan.tag}</span>}
                    {plan.hot && (
                      <>
                        {' · '}
                        {shortMeterLabel(plan.hot.label)} <Val pct={plan.hot.percent}>{Math.round(plan.hot.percent)}%</Val>
                      </>
                    )}
                    {plan.more > 0 && <span className="plan-more"> +{plan.more}</span>}
                  </>
                ) : (
                  <b className="lvl-warn">?</b>
                )}
              </span>
            )}
        </span>
        <Icon name="chevron" size={12} />
      </button>
    </div>
  );
}, (prev, next) => {
  if (
    prev.app.system !== next.app.system ||
    prev.app.machines !== next.app.machines ||
    prev.app.machineStats !== next.app.machineStats ||
    prev.app.providers !== next.app.providers ||
    prev.app.accounts !== next.app.accounts ||
    prev.app.antigravity !== next.app.antigravity ||
    prev.app.usage !== next.app.usage ||
    prev.app.host?.health !== next.app.host?.health
  ) {
    return false;
  }
  if (prev.app.sessions === next.app.sessions || !next.app.accounts?.length) return true;
  const pById = sessionIndex(prev.app.sessions);
  const nById = sessionIndex(next.app.sessions);
  for (const a of next.app.accounts) {
    for (const id of a.sessionIds) {
      if (isLive(pById.get(id)) !== isLive(nById.get(id))) return false;
    }
  }
  return true;
});

/** One account as the sheet and the footer read it: a short name, where it stands, and the agents on it. */
export interface PlanRow {
  a: AccountUsage;
  /** "ben-2" for the vault token vault-ben-2; a login's name before the @. */
  name: string;
  live: number;
  inUse: boolean;
  /** Spent: a window is full and not yet reset; the empty string when it gives no reset time. */
  spentUntil?: string;
  title: string;
  /** One line for the footer's hover: "ben-2: in use, 5h 38%, weekly 62%". */
  line: string;
}

/**
 * What a plan is called: the account's email where a person recorded one on the vault entry (w785; a setup-token cannot say
 * whose it is, docs/vault.md 12.0), else the vault name without "vault-" ("ben-2"); a login's name before the @.
 */
const accountName = (a: AccountUsage) => a.vaultEmail ?? (a.kind === 'token' ? a.label.split(' …')[0].replace(/^vault-/, '') : (a.email ?? a.label).split('@')[0]);

export function planRows(app: AppState, now: number): PlanRow[] {
  const sessions = sessionIndex(app.sessions);
  return (app.accounts ?? []).map((a) => {
    const live = a.sessionIds.filter((id) => isLive(sessions.get(id))).length;
    const st = accountState(a, now, live);
    const u = a.usage?.available ? a.usage : undefined;
    const win = (name: string, m?: UsageMeter) => `${name}: ${m ? `${Math.round(m.percent)}%. ${resetText(m.resetsAt, now)}` : 'unknown'}`;
    const title = [
      ...(a.vaultEmail ? [a.vaultEmail] : []),
      a.label,
      ...(u ? [...(noSessionLimit(u) ? [] : [win('5-hour session', u.session)]), win('Weekly', u.weekly), ...u.models.map((m) => win(m.label, m))] : [a.usage ? `Usage unavailable${a.usage.why ? `: ${a.usage.why}` : ''}` : 'Usage not fetched yet']),
      st.spentUntil !== undefined ? `Spent${st.spentUntil ? ` until ${resetWhen(st.spentUntil, now)}` : ''}` : live ? `In use now: ${live} agent${live === 1 ? '' : 's'}` : 'Not in use',
      ...a.where.filter((w) => w !== a.vaultEmail),
      ...(a.pool ? [a.pool.text] : []),
    ].join('\n');
    const state = st.spentUntil !== undefined ? `spent${st.spentUntil ? ` until ${resetWhen(st.spentUntil, now)}` : ''}` : live ? 'in use' : 'free';
    const line = `${accountName(a)}: ${state}${u?.session ? `, 5h ${Math.round(u.session.percent)}%` : ''}${u?.weekly ? `, weekly ${Math.round(u.weekly.percent)}%` : ''}`;
    return { a, name: accountName(a), line, live, inUse: live > 0, spentUntil: st.spentUntil, title };
  });
}

/**
 * The collapsed footer's plan cell with more than one account, in plain words: the plan agents run on now with its two
 * windows, and how many are spent. Each account is in the open sheet.
 */
function PlanSummary({ rows, now }: { rows: PlanRow[]; now: number }) {
  const using = rows.filter((r) => r.inUse).sort((x, y) => y.live - x.live);
  const spent = rows.filter((r) => r.spentUntil !== undefined);
  const first = using[0];
  const u = first?.a.usage?.available ? first.a.usage : undefined;
  const pct = (m?: UsageMeter) => (m ? `${Math.round(m.percent)}%` : '?');
  const back = spent.map((r) => r.spentUntil!).filter(Boolean).sort((x, y) => Date.parse(x) - Date.parse(y))[0];
  // Pieces that wrap whole, with a gap between and no separator character: a narrow footer breaks between them, never inside one
  // and never leaves a dot at a line's end. The numbers read and colour as the open sheet's line does.
  return (
    <span className="plan-line" data-testid="plan-glance" title={rows.map((r) => r.line).join('\n')}>
      <span className="pf-lead">
        {first ? (
          <>
            <span className="pf-label">Plan in use:</span>{' '}
            <span className="plan-name" title={first.name}>{first.name}</span>
            {using.length > 1 && <span className="pf-use">{` +${using.length - 1}`}</span>}
          </>
        ) : (
          <span className="pf-label">No plan in use</span>
        )}
      </span>{' '}
      {first && u && (
        <>
          <span className={`pf-nums pl-${planTone(first)}`}>{`weekly ${pct(u.weekly)}${noSessionLimit(u) ? '' : `, session ${pct(u.session)}`}`}</span>{' '}
        </>
      )}
      {spent.length === rows.length ? (
        <span className="lvl-crit pf-spent">all {rows.length} plans spent{back ? `, first back ${localTime(back, now)}` : ''}</span>
      ) : spent.length ? (
        <span className="lvl-crit pf-spent">{spent.length} of {rows.length} plans spent</span>
      ) : (
        <span className="pf-spent">none spent</span>
      )}
    </span>
  );
}

/** A computer in the collapsed footer: its name and three bars (CPU, RAM, GPU); hover for the numbers. */
function MiniBars({ c }: { c: Computer }) {
  const s = c.stats;
  const bars: [string, number | undefined, Lvl | undefined][] = s
    ? [
        ['CPU', s.loadPct, undefined],
        ['RAM', ramPct(s), ramLvl(s)],
        [s.gpu?.unified ? 'GPU' : 'VRAM', gpuPct(s), undefined],
      ]
    : [];
  const text = describe(c);
  return (
    <span className={`mcell${s ? '' : ' mcell-off'}`} title={text} aria-label={text.replace(/\n/g, ', ')} data-testid={`mcell-${c.name}`}>
      <span className="mname">{c.name}</span>
      {s ? (
        <span className="mbars" aria-hidden>
          {bars.map(([label, pct, lvl]) => (
            <span key={label} className={`mbar lvl-bg-${pct === undefined ? 'none' : (lvl ?? level(pct))}`}>
              <i style={{ height: `${Math.max(pct === undefined ? 0 : 8, Math.min(100, pct ?? 0))}%` }} />
            </span>
          ))}
        </span>
      ) : (
        <span className="moff">{c.online ? '…' : 'off'}</span>
      )}
    </span>
  );
}

/**
 * A provider in the collapsed footer, drawn like a computer: CPU (the bar full at 100%; the hover says the real
 * share), RAM, and an empty GPU bar (FFBox is CPU-only). Dimmed once stale or offline.
 */
function ProviderMiniBars({ l }: { l: ProviderLoad }) {
  const { p, m, cpu, ram } = l;
  const bars: [string, number | undefined, Lvl][] = [
    ['CPU', cpu, level(cpu ?? 0)],
    ['RAM', ram, level(ram ?? 0, 85, 95)],
    ['GPU', undefined, 'ok'],
  ];
  return (
    <span className={`mcell${m ? '' : ' mcell-off'}${l.marker ? ' mcell-stale' : ''}`} title={l.title} aria-label={l.title.replace(/\n/g, ', ')} data-testid={`mcell-${p.name}`}>
      <span className="mname">{p.name}</span>
      {m ? (
        <span className="mbars" aria-hidden>
          {bars.map(([label, pct, lvl]) => (
            <span key={label} className={`mbar lvl-bg-${pct === undefined ? 'none' : lvl}`}>
              <i style={{ height: `${Math.max(pct === undefined ? 0 : 8, Math.min(100, pct ?? 0))}%` }} />
            </span>
          ))}
        </span>
      ) : (
        <span className="moff">{p.online ? '…' : p.home?.state === 'unknown' ? '?' : 'off'}</span>
      )}
    </span>
  );
}

function Meter({ label, pct, value, note, title, warn = 75, crit = 90, lvl }: { label: string; pct: number; value: string; note?: ReactNode; title?: string; warn?: number; crit?: number; lvl?: Lvl }) {
  const p = Math.max(0, Math.min(100, pct));
  return (
    <div className={`meter meter-${lvl ?? level(p, warn, crit)}`} title={title}>
      <div className="meter-row">
        <span className="meter-label">{label}</span>
        <span className="meter-value">{value}</span>
      </div>
      <div className="meter-bar">
        <i style={{ width: `${p}%` }} />
      </div>
      {note && <div className="meter-note">{note}</div>}
    </div>
  );
}

/** "Resets Sun 04:00 MDT (in 2 d 22 h)": a line that has to wrap breaks before the countdown, never inside it. */
function ResetNote({ text }: { text: string }) {
  const i = text.indexOf(" (in ");
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)} <span className="nowrap">{text.slice(i + 1)}</span>
    </>
  );
}

/** The host alone (no machines): its meters, as before. */
function Meters({ sys, health, belowSoft }: { sys: SystemStats; health?: HostHealth; belowSoft?: boolean }) {
  const memUsed = memUsedOf(sys);
  return (
    <div className="meters">
      <Meter label="CPU" pct={sys.loadPct} value={`${Math.round(sys.loadPct)}%`} />
      <Meter label="RAM" pct={(memUsed / sys.memTotalBytes) * 100} value={`${fmtBytes(memUsed)} of ${fmtBytes(sys.memTotalBytes)}`} lvl={ramLvl(sys)} />
      {sys.gpu && (
        <Meter
          label={sys.gpu.unified ? 'GPU' : 'VRAM'}
          pct={gpuPct(sys)!}
          value={
            sys.gpu.unified
              ? `${Math.round(sys.gpu.utilPct)}% busy · ${(sys.gpu.memUsedMiB / 1024).toFixed(1)} GB shared`
              : `${(sys.gpu.memUsedMiB / 1024).toFixed(1)} of ${(sys.gpu.memTotalMiB / 1024).toFixed(0)} GB · GPU ${Math.round(sys.gpu.utilPct)}%`
          }
        />
      )}
      <HostDisks sys={sys} health={health} belowSoft={belowSoft} />
    </div>
  );
}

/** A disk still under the clean-up's soft free-space threshold after its last pass is at least a warning (it was the orange clean-up line). */
const lowLvl = (belowSoft?: boolean): Lvl => (belowSoft ? 'warn' : 'ok');

function HostDisks({ sys, health, belowSoft }: { sys: HostStats; health?: HostHealth; belowSoft?: boolean }) {
  if (health?.disks.length) {
    // The host guard's volumes, coloured by its own levels (hostGuard.warnFreeGB / criticalFreeGB).
    return (
      <>
        {health.disks.map((d) =>
          d.totalBytes !== undefined && d.freeBytes !== undefined ? (
            <Meter
              key={d.path}
              label={`Disk ${d.path.replace(/[\\/]+$/, '')}`}
              pct={((d.totalBytes - d.freeBytes) / d.totalBytes) * 100}
              value={`${fmtBytes(d.freeBytes)} free`}
              lvl={worse(d.level === 'critical' ? 'crit' : d.level, lowLvl(belowSoft))}
            />
          ) : (
            <Meter key={d.path} label={`Disk ${d.path.replace(/[\\/]+$/, '')}`} pct={0} value="offline" lvl="crit" />
          ),
        )}
      </>
    );
  }
  if (sys.diskTotalBytes === undefined || sys.diskFreeBytes === undefined) return null;
  const used = ((sys.diskTotalBytes - sys.diskFreeBytes) / sys.diskTotalBytes) * 100;
  return <Meter label="Disk" pct={used} value={`${fmtBytes(sys.diskFreeBytes)} free`} lvl={worse(level(used, 85, 95), lowLvl(belowSoft))} />;
}

function MeterCell({ pct, text, lvl, title }: { pct?: number; text: string; lvl?: Lvl; title?: string }) {
  return (
    <span className={`mt-cell meter-${pct === undefined ? 'ok' : (lvl ?? level(pct))}`} title={title}>
      <span className="mt-num">{text}</span>
      <span className="meter-bar">
        <i style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }} />
      </span>
    </span>
  );
}

/** Every computer, one compact row each: a bar and a number per resource. */
function MachineTable({ computers, providers = [], health }: { computers: Computer[]; providers?: ProviderLoad[]; health?: HostHealth }) {
  return (
    <div className="meters mtable" role="table" aria-label="Load of every computer">
      <div className="mt-row mt-head" role="row">
        <span />
        <span>CPU</span>
        <span>RAM</span>
        <span>GPU</span>
        <span>Disk</span>
      </div>
      {computers.map((c) => {
        const s = c.stats;
        if (!s)
          return (
            <div key={c.name} className="mt-row mt-off" role="row">
              <span className="mt-name">{c.name}</span>
              <span className="mt-note">{c.online ? 'online, no numbers yet' : 'offline'}</span>
            </div>
          );
        const g = gpuPct(s);
        // The host's disks are the guard's volumes where it has them: the fullest one stands for them all.
        const low = lowLvl(c.cleanup?.belowSoft);
        const disks = c.host && health?.disks.length ? health.disks.filter((d) => d.totalBytes && d.freeBytes !== undefined) : [];
        const disk = disks.length
          ? disks.map((d) => ({ used: ((d.totalBytes! - d.freeBytes!) / d.totalBytes!) * 100, free: d.freeBytes!, lvl: (d.level === 'critical' ? 'crit' : d.level) as Lvl })).sort((a, b) => b.used - a.used)[0]
          : s.diskTotalBytes && s.diskFreeBytes !== undefined
            ? { used: ((s.diskTotalBytes - s.diskFreeBytes) / s.diskTotalBytes) * 100, free: s.diskFreeBytes, lvl: level(((s.diskTotalBytes - s.diskFreeBytes) / s.diskTotalBytes) * 100, 85, 95) }
            : undefined;
        return (
          <div key={c.name} className="mt-row" role="row" data-testid={`mrow-${c.name}`} title={describe(c)}>
            <span className="mt-name">{c.name}</span>
            <MeterCell pct={s.loadPct} text={`${Math.round(s.loadPct)}%`} />
            <MeterCell pct={ramPct(s)} lvl={ramLvl(s)} text={`${Math.round(ramPct(s))}%`} title={`${fmtBytes(memUsedOf(s))} of ${fmtBytes(s.memTotalBytes)}${s.memPressure ? `, pressure ${s.memPressure}` : ''}`} />
            {g === undefined ? <span className="mt-note">n/a</span> : <MeterCell pct={g} text={`${Math.round(g)}%`} title={s.gpu?.unified ? 'GPU busy (Apple Silicon shares the RAM)' : 'VRAM in use'} />}
            {disk ? <MeterCell pct={disk.used} lvl={worse(disk.lvl, low)} text={fmtBytes(disk.free)} title={`${fmtBytes(disk.free)} free${c.cleanup?.belowSoft ? `, below the clean-up's soft threshold of ${c.cleanup.softFreeGB} GB after its last pass` : ''}`} /> : <span className="mt-note">n/a</span>}
          </div>
        );
      })}
      {providers.map((l) => {
        const { p, m, cpu, ram } = l;
        if (!m)
          return (
            <div key={p.id} className="mt-row mt-off" role="row" data-testid={`mrow-${p.name}`} title={l.title}>
              <span className="mt-name">{p.name}</span>
              <span className="mt-note">{p.online ? 'no metrics from its connector' : providerOffWord(p)}</span>
            </div>
          );
        // One disk, the root filesystem; the others are in its hover.
        const disk = rootDisk(m);
        const used = disk && ((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100;
        return (
          <div key={p.id} className={`mt-provider${l.marker ? ' mt-stale' : ''}`} data-testid={`mrows-${p.name}`}>
            <div className="mt-row" role="row" data-testid={`mrow-${p.name}`} title={l.title}>
              <span className="mt-name">{p.name}</span>
              {cpu !== undefined ? <MeterCell pct={cpu} text={`${Math.round(cpu)}%`} title={m.cpu ? `load ${m.cpu.load1} on ${m.cpu.cores} cores` : undefined} /> : <span className="mt-note">n/a</span>}
              {ram !== undefined && m.mem ? <MeterCell pct={ram} lvl={level(ram, 85, 95)} text={`${Math.round(ram)}%`} title={`${fmtBytes(m.mem.usedBytes)} of ${fmtBytes(m.mem.totalBytes)}`} /> : <span className="mt-note">n/a</span>}
              <span className="mt-note" title="CPU-only">
                none
              </span>
              {disk ? <MeterCell pct={used} lvl={level(used!, 85, 95)} text={fmtBytes(disk.freeBytes)} title={`${fmtBytes(disk.freeBytes)} free of ${fmtBytes(disk.totalBytes)}
${disksHint(m)}`} /> : <span className="mt-note">n/a</span>}
            </div>
            {l.marker && (
              <div className="mt-row mt-sub" role="row" data-testid="provider-load-stale">
                <span />
                <span className="mt-note mt-marker">{l.marker}</span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Poll every account's usage now (they are polled every config usagePollMinutes, default 15): each Claude account here and on
 * each connected machine, and each Antigravity sign-in (w9097). The numbers arrive by themselves over /ws; each says as of when.
 */
function UsageRefresh() {
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const refresh = async () => {
    setBusy(true);
    await attempt(api.refreshUsage());
    // A poll takes a few seconds (a minute at most); the button stays quiet meanwhile.
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setBusy(false), 5_000);
  };
  return (
    <div className="plan-refresh">
      <span className="plan-refresh-title">Plan usage</span>
      <button className="btn btn-ghost btn-sm" onClick={() => void refresh()} disabled={busy} title="Ask every account for its usage now: each Claude account, here and on each computer, and each Antigravity sign-in" data-testid="usage-refresh">
        <Icon name="refresh" size={12} /> {busy ? 'Refreshing…' : 'Refresh usage'}
      </button>
    </div>
  );
}

/** How worn an account is, as the list colours it: red when spent, yellow from 80% (either window), blue otherwise. */
export type PlanTone = 'red' | 'yellow' | 'blue';
export const planTone = (r: PlanRow): PlanTone => {
  if (r.spentUntil !== undefined) return 'red';
  const u = r.a.usage?.available ? r.a.usage : undefined;
  return Math.max(u?.weekly?.percent ?? 0, u?.session?.percent ?? 0) >= 80 ? 'yellow' : 'blue';
};

/**
 * Every Claude account in a plain list, in order (Ben, w1389: "just list them in squence with name - weekly %, session%
 * thats it. make it red if its used up, yellow if its at 80+% and blue otherwise"). The resets, the agents on it and the
 * rest are each line's hover.
 */
function PlanList({ rows, agy = [], now }: { rows: PlanRow[]; agy?: AgyPlan[]; now: number }) {
  const [tip, setTip] = useState<{ row: PlanRow | AgyPlan; at: DOMRect; list: DOMRect; sheet: DOMRect } | null>(null);
  // The hover is a card of its own, drawn like the account's block on the main tab before it was condensed (w1389): a bar per
  // limit with its reset under it. A browser's own title tooltip cannot hold that, and never shows on a phone or in a screenshot.
  const show = (e: { currentTarget: HTMLElement }, row: PlanRow | AgyPlan) => {
    const sheet = e.currentTarget.closest('.sys-foot') ?? e.currentTarget;
    const list = e.currentTarget.closest('.plan-list') ?? e.currentTarget;
    setTip({ row, at: e.currentTarget.getBoundingClientRect(), list: list.getBoundingClientRect(), sheet: sheet.getBoundingClientRect() });
  };
  const asOf = rows.map((r) => r.a.usage?.asOf).filter((t): t is string => !!t).sort()[0];
  return (
    <div className="meters plan-list" data-testid="plans-table">
      <div className="plan-rows" role="list" aria-label="Plan usage of every Claude account">
        {rows.map((r) => {
          const u = r.a.usage?.available ? r.a.usage : undefined;
          const pct = (m?: UsageMeter) => (m ? `${Math.round(m.percent)}%` : '?');
          return (
            <div key={r.a.id} className={`plan-item pl-${planTone(r)}`} role="listitem" tabIndex={0} data-testid={`account-${accountTag(r.a)}`} data-tip={r.title} aria-label={r.title.replace(/\n/g, '. ')} onMouseEnter={(e) => show(e, r)} onMouseLeave={() => setTip(null)} onFocus={(e) => show(e, r)} onBlur={() => setTip(null)}>
              <span className="plan-item-name">{r.name}</span>
              <span className="plan-item-tail">
                <span className="plan-item-sep">{' - '}</span>
                {u ? `weekly ${pct(u.weekly)}${noSessionLimit(u) ? '' : `, session ${pct(u.session)}`}` : r.a.usage ? 'usage unavailable' : 'not fetched yet'}
              </span>
            </div>
          );
        })}
        {agy.map((p) => {
          // w9069: an Antigravity sign-in is one more line of the list, read as an account's is; its hover says what kind it is.
          const v = agyPlanView(p);
          const tipText = agyTipText(v, now);
          return (
            <div key={`agy-${v.name}`} className={`plan-item pl-${v.tone}`} role="listitem" tabIndex={0} data-testid={`agy-${v.name}`} data-tip={tipText} aria-label={tipText.replace(/\n/g, '. ')} onMouseEnter={(e) => show(e, p)} onMouseLeave={() => setTip(null)} onFocus={(e) => show(e, p)} onBlur={() => setTip(null)}>
              <span className="plan-item-name">{v.name}</span>
              <span className="plan-item-tail">
                <span className="plan-item-sep">{' - '}</span>
                {v.line}
              </span>
            </div>
          );
        })}
      </div>
      {rows.length > 0 && <div className="plan-asof" title={rows.map((r) => (r.a.usage?.source ? `${r.name}: from ${r.a.usage.source}` : '')).filter(Boolean).join('\n') || undefined}>
        {asOf ? `as of ${fmtClock(asOf)}` : 'not fetched yet'}
      </div>}
      {tip && (
        <TipCard at={tip.at} list={tip.list} sheet={tip.sheet}>
          {'sessionIds' in tip.row && !('a' in tip.row) ? <AgyCard plan={tip.row} now={now} /> : <PlanCard row={tip.row as PlanRow} now={now} />}
        </TipCard>
      )}
    </div>
  );
}

/**
 * One account's hover card (w1528): who it is, a bar for each limit with when it resets (the weekly, the 5-hour session and
 * each per-model weekly limit, as the main tab drew them before w1389), whether it is spent or in use, and where it is used.
 * Fixed to the window and kept inside the open sheet: beside the row it hovers over, below it when it fits, else above.
 */
function TipCard({ at, list, sheet, children }: { at: DOMRect; list: DOMRect; sheet: DOMRect; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const pad = 6;
    // The plan list's width less an inset; the sheet's edges where the list is wider than it.
    // inset a little on both sides, so it reads as raised over the list and not as a part of it.
    const inset = 8;
    const width = Math.min(list.width - 2 * inset, 360, sheet.width - 2 * pad);
    const left = Math.max(sheet.left + pad, Math.min(list.left + inset, sheet.right - width - pad));
    // The room is the sheet's, and the window's where the sheet runs off it.
    const lo = Math.max(sheet.top, 0) + pad;
    const hi = Math.min(sheet.bottom, window.innerHeight) - pad;
    const h = el.offsetHeight;
    const below = at.bottom + 4;
    const top = below + h <= hi ? below : at.top - 4 - h >= lo ? at.top - 4 - h : Math.max(lo, hi - h);
    setPos({ left, top, width });
  }, [at, list, sheet]);
  return (
    <div ref={ref} className="plan-tip" role="tooltip" data-testid="plan-tip" style={pos ?? { left: list.left + 8, top: 0, visibility: 'hidden', width: Math.min(list.width - 16, 360, sheet.width - 12) }}>
      {children}
    </div>
  );
}

function PlanCard({ row: r, now }: { row: PlanRow; now: number }) {
  const a = r.a;
  const u = a.usage?.available ? a.usage : undefined;
  const limits = u ? [{ label: u.weekly?.label ?? 'Weekly', m: u.weekly }, { label: u.session?.label ?? 'Session (5 h)', m: u.session }, ...u.models.map((m) => ({ label: m.label, m }))] : [];
  const state = r.spentUntil !== undefined ? `Spent${r.spentUntil ? ` until ${resetClock(r.spentUntil, now)}` : ''}` : r.live ? `In use now: ${r.live} agent${r.live === 1 ? '' : 's'}` : 'Not in use';
  const where = [...(a.vaultEmail ? [a.label] : []), ...a.where.filter((w) => w !== a.vaultEmail)];
  return (
    <>
      <div className="acct-head">
        <span className="acct-label">{a.vaultEmail ?? a.label}</span>
        <span className={`acct-agents${r.spentUntil !== undefined ? ' acct-spent' : ''}`}>{state}</span>
        {where.length > 0 && <div className="acct-where">{where.join(' · ')}</div>}
        {a.pool && <div className="acct-where">{a.pool.text}</div>}
      </div>
      {u ? (
        limits.map(({ label, m }, i) => <Meter key={`${label}-${i}`} label={label} pct={m?.percent ?? 0} value={m ? `${Math.round(m.percent)}%` : 'unknown'} note={m ? <ResetNote text={resetText(m.resetsAt, now)} /> : undefined} />)
      ) : (
        <div className="plan-asof">{a.usage ? `Usage unavailable${a.usage.why ? `: ${a.usage.why}` : ''}` : 'Usage not fetched yet'}</div>
      )}
    </>
  );
}

/** One account's plan limits (server/usage.ts): weekly first, then the 5-hour session and per-model weekly windows. */
function PlanMeters({ usage: u }: { usage?: PlanUsage }) {
  const now = useNow(60_000);
  if (!u) {
    return (
      <div className="meters plan-meters">
        <div className="plan-asof">not fetched yet</div>
      </div>
    );
  }
  const asOf = `as of ${fmtClock(u.asOf)}${u.reading ? ` (${u.reading.kind} reading: ${u.reading.why})` : u.error ? ' (refresh failed)' : ''}`;
  if (!u.available) {
    return (
      <div className="meters plan-meters" title={u.why}>
        <div className="meter-row">
          <span className="meter-label">Claude plan</span>
          <span className="meter-value">unavailable</span>
        </div>
        {u.why && <div className="plan-asof">{u.why}</div>}
        {u.spendWeekUsd !== undefined && (
          <div className="meter-row" title={`What ${currentProduct()}'s own agents cost over the last 7 days, from their reported cost. This is spend, not the plan's usage limit.`}>
            <span className="meter-label">Portal spend, 7 days</span>
            <span className="meter-value">{fmtCost(u.spendWeekUsd)}</span>
          </div>
        )}
        <div className="plan-asof">{asOf}</div>
      </div>
    );
  }
  // Session first, then weekly, then each model's weekly window, two to a row (a phone's width holds two).
  const rows = [u.session, u.weekly, ...u.models].filter((m): m is UsageMeter => !!m);
  return (
    <div className="meters plan-meters" title={`Claude ${u.plan ?? ''} plan usage limits, from ${u.source ? `the API's ${u.source}` : 'the claude.ai usage endpoint'}`}>
      <div className="plan-grid">
        {rows.map((m) => (
          <Meter key={m.label} label={m.label.replace(/^Session \(5 h\)$/i, 'Session 5h')} pct={m.percent} value={`${Math.round(m.percent)}%`} title={`${m.label}: ${Math.round(m.percent)}%. ${resetText(m.resetsAt, now)}`} note={m.resetsAt ? (Date.parse(m.resetsAt) <= now ? 'resetting' : `resets ${localTime(m.resetsAt, now)}`) : undefined} />
        ))}
      </div>
      <div className="plan-asof">
        Claude {u.plan ?? 'plan'} · {asOf}
        {u.source ? ` · from ${u.source}` : ''}
      </div>
    </div>
  );
}

/** The hover names a window as the line does: "session (5 h)", "weekly". */
const agyLabel = (l: string) => (l === '5h' ? 'session (5 h)' : l.toLowerCase());

/** w9069: an Antigravity sign-in's hover as plain text (the row's screen-reader label): its type, who runs on it, each window. */
function agyTipText(v: AgyPlanView, now: number): string {
  return [
    `${v.name}: ${v.type}`,
    v.sub,
    ...v.groups.flatMap((g) => g.meters.map((m) => `${g.name} ${agyLabel(m.label)}: ${m.pct === undefined ? 'unknown' : `${m.value}. ${resetText(m.resetsAt, now)}`}`)),
    ...(v.unknown ? [v.unknown] : []),
    ...(v.error ? [v.error] : []),
    v.checkedAt ? `checked ${fmtRelative(new Date(v.checkedAt).toISOString(), now)}` : 'not checked yet',
  ].join('\n');
}

/**
 * w9018, w9069: an Antigravity CLI sign-in's hover card (Gemini 4 Neon on agy), drawn as a Claude account's: its type, who runs
 * on it, a bar per quota group's 5-hour and weekly window as `agy usage` printed them at its last check, "unknown" where it read none.
 */
function AgyCard({ plan, now }: { plan: AgyPlan; now: number }) {
  const v = agyPlanView(plan);
  return (
    <>
      <div className="acct-head">
        <span className="acct-label">{v.name}</span>
        <span className="acct-agents">{v.sub}</span>
        <div className="acct-where" data-testid="plan-tip-type">{v.type}</div>
      </div>
      {v.groups.flatMap((g) =>
        g.meters.map((m) => <Meter key={`${g.name}-${m.label}`} label={`${g.name} ${agyLabel(m.label)}`} pct={m.pct ?? 0} value={m.value} note={m.resetsAt ? <ResetNote text={resetText(m.resetsAt, now)} /> : undefined} />),
      )}
      {v.unknown && <div className="plan-asof">{v.unknown}</div>}
      {v.error && <div className="plan-asof acct-spent">{v.error}</div>}
      <div className="plan-asof">{v.checkedAt ? `checked ${fmtRelative(new Date(v.checkedAt).toISOString(), now)}` : 'not checked yet'}</div>
    </>
  );
}

/** A time in the viewer's own zone: "3:40 PM" today, "Thu 9:00 AM" on another day. */
export function localTime(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (isNaN(t)) return '';
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}
