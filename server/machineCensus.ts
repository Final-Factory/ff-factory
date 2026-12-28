import { PROJECT_ID } from './auth.ts';
import { MACHINE_ID } from './machineTokens.ts';
import type { ProjectOccupancy } from './machineProtocol.ts';
import type { CleanupSummary, OtherProjectCount } from '../shared/types.ts';
import { PARENT_RUN_KEYS } from '../shared/machineBaseline.ts';
import { effectiveFlag } from '../shared/machineStandard.ts';
import type { MachinePlatform } from '../shared/types.ts';

/**
 * w8913 S4 (docs/multi-project.md §6): the machine census. Every project sees what every machine is doing, without
 * seeing whose work it is.
 *
 * - On the hub, each parent daemon's beat carries its children's occupancy (`projects` on `stats`); `Occupancy` keeps it
 *   while it is fresh. Final Factory's placement counts the other projects' agents against a machine's total (capFull,
 *   the Computer's midTurn), list_machines shows them, and each page shows them under a project's name only to a person
 *   with a grant to it (labelOthers).
 * - Every 15 s the hub sends each cell the census (PUT /internal/census, censusFor): every machine's facts (online, load,
 *   memory, disk, pause, the person playing there, noLoadTests) and the agents of every project there, Final Factory's
 *   included, with the project names and grants of that cell's own people only. The cell (`CellCensus`) counts the others
 *   on its own machines the same way and shows the machines it is not on in list_machines.
 *
 * It enforces nothing: the parent daemon's admission does (machine/childAdmission.ts). Agents see counts only, never
 * another project's name; titles, request ids, branches and repos never leave their project.
 */

/** How long a beat's occupancy counts (three missed beats; agentCensus.ts CENSUS_FRESH_MS is the same). */
export const OCCUPANCY_FRESH_MS = 45_000;
/** How long a cell trusts the hub's census (four missed sends). */
export const CELL_CENSUS_FRESH_MS = 60_000;
const MAX_PROJECTS = 32;
const MAX_MACHINES = 200;
const MAX_COUNT = 1000;
/** What a viewer without a grant sees in place of the projects' names, summed. */
export const OTHER_PROJECTS = 'other projects';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const count = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_COUNT ? v : 0);

/** A beat's `projects`, checked: a bad entry is left out; undefined when it is no list. */
export function occupancyOf(raw: unknown): ProjectOccupancy[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ProjectOccupancy[] = [];
  for (const r of raw.slice(0, MAX_PROJECTS)) {
    if (!isObj(r) || typeof r.project !== 'string' || !PROJECT_ID.test(r.project)) continue;
    out.push({ project: r.project, workers: count(r.workers), cap: count(r.cap), reserve: count(r.reserve), running: r.running === true, ...(count(r.kept) ? { kept: count(r.kept) } : {}) });
  }
  return out;
}

/** The other projects' agents per machine, from the parent daemons' beats (the hub) or the hub's census (a cell). */
export class Occupancy {
  private readonly on = new Map<string, { at: number; list: ProjectOccupancy[] }>();

  /** A machine's beat: its `projects`, or none (no child runs there now, or a daemon before S4). */
  note(id: string, raw: unknown, now: number): void {
    const list = occupancyOf(raw);
    if (list?.length) this.on.set(id, { at: now, list });
    else this.on.delete(id);
  }

  set(id: string, list: ProjectOccupancy[], now: number): void {
    if (list.length) this.on.set(id, { at: now, list });
    else this.on.delete(id);
  }

  /** The machine went offline: what it said no longer counts. */
  clear(id: string): void {
    this.on.delete(id);
  }

  /** The other projects there while the last word is fresh, else none. */
  listOn(id: string, now: number): ProjectOccupancy[] {
    const e = this.on.get(id);
    return e && now - e.at <= OCCUPANCY_FRESH_MS ? e.list : [];
  }

  /** The other projects' agents mid-turn there, summed (what placement adds to its own count). */
  workersOn(id: string, now: number): number {
    return this.listOn(id, now).reduce((n, p) => n + p.workers, 0);
  }

  /** w11648: and the places kept free there for those projects: what a computer's agent limit counts as taken. */
  takenOn(id: string, now: number): number {
    return this.workersOn(id, now) + this.keptOn(id, now);
  }

  /** w11648: those kept places alone: nothing runs in them, so they are no load. */
  keptOn(id: string, now: number): number {
    return this.listOn(id, now).reduce((n, p) => n + (p.kept ?? 0), 0);
  }
}

/**
 * The other projects on a machine as one person may see them: each project they hold a grant to under its name (with its
 * id and cap), the rest summed as "other projects" when any agent of theirs runs there. Nobody learns from it how many
 * projects they cannot see exist.
 */
export function labelOthers(list: readonly Pick<ProjectOccupancy, 'project' | 'workers' | 'cap'>[], canSee: (project: string) => boolean, nameOf: (project: string) => string | undefined): OtherProjectCount[] {
  const out: OtherProjectCount[] = [];
  let hidden = 0;
  for (const p of list) {
    if (canSee(p.project)) out.push({ name: nameOf(p.project) ?? p.project, workers: p.workers, project: p.project, ...(p.cap ? { cap: p.cap } : {}) });
    else hidden += p.workers;
  }
  if (hidden) out.push({ name: OTHER_PROJECTS, workers: hidden });
  return out;
}

/** "Wingman 1 of 2, other projects 3": a labelled list in one line. */
export function othersText(others: readonly OtherProjectCount[]): string {
  return others.map((o) => `${o.name} ${o.workers}${o.cap ? ` of ${o.cap}` : ''}`).join(', ');
}

/** The list_machines line for agents: counts only, never another project's name (§6). Empty when none runs there. */
export function agentOthersLine(list: readonly ProjectOccupancy[]): string | undefined {
  const n = list.reduce((s, p) => s + p.workers, 0);
  if (!n) return undefined;
  return `  other projects (w8913, counts only): ${n} agent${n === 1 ? '' : 's'} of other projects mid-turn here; they count against this machine's agent limit, and its parent daemon refuses a start past it`;
}

// ---------------------------------------------------------------- the hub's census for a cell (PUT /internal/census)

/** One machine in the census: machine facts every project may see, and every project's agents there. */
export interface CensusMachine {
  id: string;
  name: string;
  online: boolean;
  platform?: string;
  loadPct?: number;
  memUsedPct?: number;
  diskFreeGb?: number;
  /** Why it is paused; absent: not paused. */
  paused?: string;
  /** Who plays the game there now (w1894). */
  person?: string;
  /** Why it takes no load tests (w8509). */
  noLoadTests?: string;
  /** w11762: what the computer's main daemon does for every project there: its last clean-up pass, and its switches in force. */
  main?: MainDaemonFacts;
  /** Every project's agents there, Final Factory's included; the cell leaves out its own. */
  projects: { project: string; workers: number; cap?: number }[];
}

/** w11762: numbers and setting names only: a path in a pass can name another project's folders. */
export interface MainDaemonFacts {
  cleanup?: CleanupSummary;
  /** PARENT_RUN_KEYS by the value the main daemon runs by; one it does not report is left out. */
  modes: Record<string, string>;
}

/** The main daemon's facts, from what the hub last heard of it. */
export function mainDaemonFacts(m: { id: string; platform?: MachinePlatform; lastCleanup?: CleanupSummary; info?: { baseline?: { flags: Record<string, string> } } }): MainDaemonFacts {
  const flags = m.info?.baseline?.flags ?? {};
  const modes: Record<string, string> = {};
  for (const k of PARENT_RUN_KEYS) if (Object.hasOwn(flags, k)) modes[k] = effectiveFlag(m.platform, k, flags[k]!, m.id);
  const c = m.lastCleanup && cleanupFacts(m.lastCleanup);
  return { ...(c ? { cleanup: c } : {}), modes };
}

const TRIGGERS = ['hourly', 'low-space', 'critical', 'asked'];
/** A pass's numbers, checked (the hub's own words go the same way); undefined when it is no pass. */
function cleanupFacts(v: unknown): CleanupSummary | undefined {
  if (!isObj(v) || typeof v.at !== 'string' || !Number.isFinite(Date.parse(v.at)) || !TRIGGERS.includes(v.trigger as string)) return undefined;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1e16 ? Math.round(x) : undefined);
  const keptBy = Array.isArray(v.keptBy) ? v.keptBy.slice(0, 20).flatMap((k) => (isObj(k) && typeof k.hold === 'string' ? [{ hold: k.hold.slice(0, 120), items: n(k.items) ?? 0, bytes: n(k.bytes) ?? 0 }] : [])) : [];
  const [failed, freeBytes] = [n(v.failed), n(v.freeBytes)];
  return {
    at: v.at.slice(0, 40),
    by: 'main-daemon',
    trigger: v.trigger as CleanupSummary['trigger'],
    removed: n(v.removed) ?? 0,
    freedBytes: n(v.freedBytes) ?? 0,
    ...(failed ? { failed } : {}),
    ...(freeBytes !== undefined ? { freeBytes } : {}),
    softFreeGB: n(v.softFreeGB) ?? 0,
    ...(v.belowSoft === true ? { belowSoft: true } : {}),
    ...(v.cutOff === true ? { cutOff: true } : {}),
    ...(keptBy.length ? { keptBy } : {}),
  };
}

function mainFactsOf(v: unknown): MainDaemonFacts | undefined {
  if (!isObj(v)) return undefined;
  const modes: Record<string, string> = {};
  if (isObj(v.modes)) for (const k of PARENT_RUN_KEYS) if (Object.hasOwn(v.modes, k) && typeof v.modes[k] === 'string') modes[k] = (v.modes[k] as string).slice(0, 80);
  const cleanup = cleanupFacts(v.cleanup);
  return { ...(cleanup ? { cleanup } : {}), modes };
}

/**
 * w11762: a project page's lines on what the computer's main daemon does there: until this it showed the project daemon's
 * last pass (LothDesktop's was three days old) and its switches, all `off` by design, as if they were the computer's.
 */
export function mainDaemonLines(f: MainDaemonFacts | undefined, describe: (s: CleanupSummary) => string): { cleanup: string; modes: string } {
  const values = Object.entries(f?.modes ?? {});
  return {
    cleanup: `  last clean-up: by the computer's main daemon, which cleans this disk for every project on it: ${f?.cleanup ? describe(f.cleanup) : f ? 'none reported yet' : 'not known now (the main portal has not said in the last minute)'}`,
    modes: `  run by the computer's main daemon, in force here${values.length ? `: ${values.map(([k, v]) => `${k} ${v.replace(/^"(.*)"$/, '$1')}`).join(', ')}` : ': values not known now'} (this project's own daemon has them off by design)`,
  };
}

export interface CellCensus {
  machines: CensusMachine[];
  /** The names of the projects the cell's people hold a grant to, and no others. */
  names: Record<string, string>;
  /** Per login of the cell's people (lower case), the projects they hold a grant to. */
  grants: Record<string, string[]>;
}

const num = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 10) / 10 : undefined);
const text = (v: unknown, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);

/** A PUT /internal/census body, checked: a string says what is wrong. A bad machine or project in it is left out. */
export function checkCensus(raw: unknown): CellCensus | string {
  if (!isObj(raw)) return 'the body is an object';
  if (!Array.isArray(raw.machines)) return 'machines is a list';
  if (raw.machines.length > MAX_MACHINES) return `at most ${MAX_MACHINES} machines`;
  const machines: CensusMachine[] = [];
  for (const m of raw.machines) {
    if (!isObj(m) || typeof m.id !== 'string' || !MACHINE_ID.test(m.id)) continue;
    const projects = Array.isArray(m.projects)
      ? m.projects
          .slice(0, MAX_PROJECTS)
          .filter((p): p is Record<string, unknown> => isObj(p) && typeof p.project === 'string' && PROJECT_ID.test(p.project))
          .map((p) => ({ project: p.project as string, workers: count(p.workers), ...(count(p.cap) ? { cap: count(p.cap) } : {}) }))
      : [];
    const opt = <T>(k: string, v: T | undefined) => (v === undefined ? {} : { [k]: v });
    machines.push({
      id: m.id,
      name: text(m.name, 80) ?? m.id,
      online: m.online === true,
      ...opt('platform', text(m.platform, 20)),
      ...opt('loadPct', num(m.loadPct, 100)),
      ...opt('memUsedPct', num(m.memUsedPct, 100)),
      ...opt('diskFreeGb', num(m.diskFreeGb, 1e6)),
      ...opt('paused', text(m.paused)),
      ...opt('person', text(m.person, 80)),
      ...opt('noLoadTests', text(m.noLoadTests)),
      ...opt('main', mainFactsOf(m.main)),
      projects,
    });
  }
  const names: Record<string, string> = {};
  if (isObj(raw.names)) for (const [k, v] of Object.entries(raw.names)) if (PROJECT_ID.test(k) && typeof v === 'string') names[k] = v.slice(0, 80);
  const grants: Record<string, string[]> = {};
  if (isObj(raw.grants))
    for (const [k, v] of Object.entries(raw.grants)) if (Array.isArray(v)) grants[k.toLowerCase()] = v.filter((p): p is string => typeof p === 'string' && PROJECT_ID.test(p));
  return { machines, names, grants };
}

/** What the hub knows of one machine, to build its census entry. */
export interface HubMachineFacts {
  id: string;
  name: string;
  online: boolean;
  platform?: string;
  loadPct?: number;
  memUsedPct?: number;
  diskFreeGb?: number;
  paused?: string;
  person?: string;
  noLoadTests?: string;
  main?: MainDaemonFacts;
  /** Final Factory's own agents mid-turn there. */
  hubWorkers: number;
  /** The other projects there (the parent daemon's beat). */
  projects: readonly ProjectOccupancy[];
}

/**
 * The census for the cell `cell`: every machine's facts, every project's agents there (Final Factory's as `hub`), and
 * the names and grants of the cell's own people only (`people`, `grantsOf`), so the cell can label them per person.
 */
export function censusFor(cell: string, hub: { id: string; name: string }, machines: readonly HubMachineFacts[], people: readonly string[], grantsOf: (user: string) => string[], nameOf: (project: string) => string | undefined): CellCensus {
  const grants: Record<string, string[]> = {};
  const names: Record<string, string> = {};
  for (const u of people) {
    const g = grantsOf(u).filter((p) => p !== cell);
    grants[u.toLowerCase()] = g;
    for (const p of g) names[p] = p === hub.id ? hub.name : (nameOf(p) ?? p);
  }
  return {
    machines: machines.map(({ hubWorkers, projects, ...m }) => ({
      ...m,
      projects: [...(hubWorkers ? [{ project: hub.id, workers: hubWorkers }] : []), ...projects.map((p) => ({ project: p.project, workers: p.workers, ...(p.cap ? { cap: p.cap } : {}) }))],
    })),
    names,
    grants,
  };
}

/** A cell's copy of the hub's census: its machines' others count in its placement, and its list_machines shows the rest. */
export class CellCensusStore {
  private last?: { at: number; census: CellCensus };
  private readonly self: string;
  private readonly occupancy: Occupancy;
  constructor(self: string, occupancy: Occupancy) {
    this.self = self;
    this.occupancy = occupancy;
  }

  /** The hub's census arrived: the other projects on each machine (this cell's own left out) count from now. */
  put(c: CellCensus, now: number): void {
    this.last = { at: now, census: c };
    for (const m of c.machines)
      this.occupancy.set(
        m.id,
        m.projects.filter((p) => p.project !== this.self).map((p) => ({ project: p.project, workers: p.workers, cap: p.cap ?? 0, reserve: 0, running: true })),
        now,
      );
  }

  current(now: number): CellCensus | undefined {
    return this.last && now - this.last.at <= CELL_CENSUS_FRESH_MS ? this.last.census : undefined;
  }

  /** w11762: what the hub last said of the computer's main daemon; undefined when it said nothing in the last minute. */
  mainOf(machine: string, now: number): MainDaemonFacts | undefined {
    return this.current(now)?.machines.find((m) => m.id === machine)?.main;
  }

  /** The others on `machine` as `user` may see them. */
  othersFor(machine: string, user: string, now: number): OtherProjectCount[] {
    const c = this.current(now);
    if (!c) return [];
    const held = new Set(c.grants[user.toLowerCase()] ?? []);
    return labelOthers(this.occupancy.listOn(machine, now), (p) => held.has(p), (p) => c.names[p]);
  }

  /** list_machines' section on the machines this project is not on: machine facts and counts only. */
  elsewhereLines(linked: (id: string) => boolean, now: number): string[] {
    const c = this.current(now);
    if (!c) return [];
    const rest = c.machines.filter((m) => !linked(m.id));
    if (!rest.length) return [];
    return [
      '',
      'Machines this project is not on (w8913 census, shared machine facts only; work goes only to the machines above):',
      ...rest.map((m) => {
        const n = m.projects.filter((p) => p.project !== this.self).reduce((s, p) => s + p.workers, 0);
        const facts = [
          m.online ? (m.paused ? `paused (${m.paused})` : 'online') : 'offline',
          m.platform,
          m.loadPct !== undefined ? `CPU ${Math.round(m.loadPct)}%` : undefined,
          m.memUsedPct !== undefined ? `RAM ${Math.round(m.memUsedPct)}%` : undefined,
          m.diskFreeGb !== undefined ? `${Math.round(m.diskFreeGb)} GB free` : undefined,
          m.person ? `${m.person} is playing there` : undefined,
          m.noLoadTests ? `no load tests (${m.noLoadTests})` : undefined,
          `${n} agent${n === 1 ? '' : 's'} of other projects mid-turn`,
        ].filter(Boolean);
        return `- "${m.name}" (machine ${m.id}): ${facts.join('; ')}`;
      }),
    ];
  }
}
