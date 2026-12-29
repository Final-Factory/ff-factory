/**
 * w11810 (lothsahn: "a configurable limit per sub per project so that we can limit one project while letting others
 * continue"): the share of one subscription's week that one project may use. docs/vault.md section 18.
 *
 * The main portal keeps the limits (data/project-limits.json, by vault entry id, so a rename keeps them), counts each
 * project's use of each account, and decides which project is held off which account until its weekly reset. It sends a project
 * portal its answer with the account state (server/accountBroker.ts), and each portal obeys it wherever it picks an account.
 *
 * The count: every portal's own turn log says what its turns cost (dollars on Claude, weighted tokens on Gemini). The account's
 * meter, which only the provider has, is shared out by those costs since the week began. Use nobody here made (the owner's own)
 * would be shared out too, so a project never counts more than its own cost at the account's measured cost per percent, less
 * RATE_MARGIN: early rather than late. A turn is counted when it ends.
 */
import path from 'node:path';
import { checkObject, readJsonCached, readJsonDurable, writeJsonDurable } from './durable.ts';
import { forgetKey } from './fileStamps.ts';
import { saveJsonSoon } from './writeLane.ts';
import type { TokenOutMark } from './usage.ts';
import type { CalibrationTurn, QuotaSample } from './quotaCalibration.ts';
import type { ProjectLimitAccount, ProjectLimitRow, ProjectLimitState } from '../shared/types.ts';

export const PROJECT_LIMITS_FILE = 'project-limits.json';
export const PROJECT_USE_FILE = 'project-limits-use.json';
/** The main portal's own work, as a project of these limits. No project id can be this (auth.ts PROJECT_ID). */
export const MAIN_WORK = '@main';
export const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;
/** How far back a portal reports its use: a week, and a day so that the week before a reset is whole. */
export const USE_REPORT_MS = 8 * 24 * HOUR_MS;
/** A reading older than this no longer says how full the account is (as agyCap's, w9491). */
export const LIMIT_STALE_MS = HOUR_MS;
/** A meter that falls this much started a new week, whatever its reset time says: resets come unannounced (25 Dec 2026). */
const DROP_POINTS = 10;
/** With the reset time moved too, a smaller fall is a reset. */
const MOVED_DROP_POINTS = 3;
const MOVED_MS = 15 * 60_000;
/** Cost per percent is measured over at least this many points. */
const RATE_MIN_POINTS = 20;
/** A project's cost counts as this much more than measured: the measured cost per percent is good to about 5%. */
export const RATE_MARGIN = 0.9;

const ID = /^[A-Za-z0-9._-]{1,64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const goodPercent = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 100;

export type LimitKind = 'claude' | 'antigravity';
/** Units (dollars or weighted tokens) by hour: [the hour's start in ms, units]. */
export type HourUse = [number, number][];

/** What a portal says it used, in its answer to POST /internal/account-events. */
export interface ProjectUseReport {
  at: number;
  since: number;
  /** By account: `id:<the main portal's entry id>`, else what the turn log recorded (`agy:<hash>`, `token:<hash>`, `name:<entry>`). */
  use: Record<string, HourUse>;
}

const USE_KEY = /^(id:[A-Za-z0-9._-]{1,64}|(token|agy):[0-9a-f]{8,64}|name:[A-Za-z0-9._-]{1,64})$/;
const MAX_KEYS = 2500; // a Google sign-in's value changes often, and a turn may name any of the earlier ones
const MAX_HOURS = 24 * 9;

export function checkUseReport(v: unknown): ProjectUseReport | undefined {
  if (!isObj(v) || !Number.isFinite(v.at) || !Number.isFinite(v.since) || !isObj(v.use)) return undefined;
  const entries = Object.entries(v.use);
  if (entries.length > MAX_KEYS) return undefined;
  const use: Record<string, HourUse> = {};
  for (const [k, list] of entries) {
    if (!USE_KEY.test(k) || !Array.isArray(list) || list.length > MAX_HOURS) return undefined;
    if (!list.every((x) => Array.isArray(x) && x.length === 2 && Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[1] >= 0)) return undefined;
    use[k] = list.map(([h, u]) => [h, u]);
  }
  return { at: v.at as number, since: v.since as number, use };
}

/** The vault entry a turn log's account names. */
export interface AccountRef {
  /** `token:<hash>` or `agy:<hash>`. */
  key?: string;
  name?: string;
}

/** Reads the account text of a turn log line: "account agy:<hash>", "vault token ben-1 …4f2a (…)", "Antigravity sign-in agy-ben". */
export function accountRef(account: string): AccountRef | undefined {
  const key = /(?:^|\s)((?:token|agy):[0-9a-f]{8,64})\b/.exec(account)?.[1];
  if (key) return { key };
  const name = /(?:vault token|Antigravity sign-in) ([A-Za-z0-9._-]{1,64})/.exec(account)?.[1];
  return name ? { name } : undefined;
}

/** Turns summed by hour for each account `keyOf` names; one it answers undefined for is left out. */
export function useByHour(turns: readonly CalibrationTurn[], keyOf: (t: CalibrationTurn) => string | undefined): Record<string, HourUse> {
  const names = new Map<string, string | undefined>();
  const sums = new Map<string, Map<number, number>>();
  for (const t of turns) {
    const memo = `${t.provider} ${t.account}`;
    if (!names.has(memo)) names.set(memo, keyOf(t));
    const key = names.get(memo);
    if (!key) continue;
    const hour = Math.floor(t.atMs / HOUR_MS) * HOUR_MS;
    const m = sums.get(key) ?? new Map<number, number>();
    m.set(hour, (m.get(hour) ?? 0) + t.units);
    sums.set(key, m);
  }
  return Object.fromEntries([...sums].map(([k, m]) => [k, [...m].sort((a, b) => a[0] - b[0]).map(([h, u]): [number, number] => [h, Number(u.toPrecision(7))])]));
}

/** Units from `from` on; the hour `from` falls in counts whole. */
export const unitsSince = (use: HourUse | undefined, from: number, to = Infinity): number =>
  (use ?? []).reduce((a, [h, u]) => (h + HOUR_MS > from && h < to ? a + u : a), 0);

/** Where the account's current week stands. */
export interface MeterWindow {
  start: number;
  /** Percent used at the last reading; 0 when the week began after it. */
  pct?: number;
  readAt?: number;
  resetsAt?: string;
  /** The week turned over after the last reading: how full the new one is has not been read. */
  rolled?: boolean;
}

interface Reading {
  at: number;
  pct: number;
  resetMs?: number;
  resetsAt?: string;
}
const readings = (samples: readonly QuotaSample[]): Reading[] =>
  samples
    .map((s) => ({ at: Date.parse(s.at), pct: s.weeklyPct as number, resetMs: s.weeklyResetsAt ? Date.parse(s.weeklyResetsAt) : undefined, resetsAt: s.weeklyResetsAt }))
    .filter((r) => Number.isFinite(r.at) && typeof r.pct === 'number')
    .sort((a, b) => a.at - b.at);

/** When a new week began between two readings, or undefined. */
function resetBetween(a: Reading, b: Reading): number | undefined {
  const due = a.resetMs !== undefined && a.resetMs > a.at && a.resetMs <= b.at ? a.resetMs : undefined;
  const moved = a.resetMs !== undefined && b.resetMs !== undefined && b.resetMs - a.resetMs > MOVED_MS;
  if (due !== undefined && (moved || b.pct < a.pct)) return due;
  if (a.pct - b.pct >= DROP_POINTS || (moved && a.pct - b.pct >= MOVED_DROP_POINTS)) return due ?? a.at;
  return undefined;
}

export function meterWindow(samples: readonly QuotaSample[], saved: number | undefined, now: number): MeterWindow {
  const list = readings(samples);
  const last = list.at(-1);
  if (!last) return { start: Math.max(saved ?? 0, now - WEEK_MS) };
  if (last.resetMs !== undefined && last.resetMs <= now && last.resetMs > last.at) return { start: last.resetMs, pct: 0, readAt: last.at, rolled: true };
  let start: number | undefined;
  for (let i = 1; i < list.length; i++) start = resetBetween(list[i - 1], list[i]) ?? start;
  const planned = last.resetMs !== undefined ? last.resetMs - WEEK_MS : now - WEEK_MS;
  return { start: Math.max(start ?? saved ?? 0, planned), pct: last.pct, readAt: last.at, ...(last.resetsAt ? { resetsAt: last.resetsAt } : {}) };
}

/** Units per percent of the account's week, all projects together, over the readings since `from`; undefined below RATE_MIN_POINTS. */
export function unitsPerPercent(samples: readonly QuotaSample[], use: readonly (HourUse | undefined)[], from: number): { rate: number; points: number } | undefined {
  const list = readings(samples).filter((r) => r.at >= from);
  if (list.length < 2) return undefined;
  let points = 0;
  let base = list[0].pct;
  let top = base;
  for (let i = 1; i < list.length; i++) {
    if (resetBetween(list[i - 1], list[i]) !== undefined) {
      points += top - base;
      base = 0;
      top = 0;
    }
    top = Math.max(top, list[i].pct);
  }
  points += top - base;
  const units = use.reduce((a, u) => a + unitsSince(u, list[0].at, list.at(-1)!.at), 0);
  return points >= RATE_MIN_POINTS && units > 0 ? { rate: units / points, points } : undefined;
}

export interface CountInput {
  window: MeterWindow;
  /** Each project's units since the week began; undefined for one whose portal cannot say (an older release). */
  units: ReadonlyMap<string, number | undefined>;
  rate?: number;
  now: number;
}

/** Percent of the account's week `project` used; `unknown` when neither the meter nor the cost per percent can say. */
export function countUse(project: string, i: CountInput): { used?: number; unknown?: string } {
  const { pct, readAt, rolled, start } = i.window;
  const fresh = !rolled && pct !== undefined && readAt !== undefined && i.now - readAt <= LIMIT_STALE_MS;
  const all = [...i.units.values()].reduce<number>((a, u) => a + (u ?? 0), 0);
  const mine = i.units.get(project);
  const capped = (n: number) => Math.min(100, Math.max(0, n));
  const noReading = readAt === undefined ? 'no reading of the account yet' : `the last reading of the account is from ${stamp(readAt)}`;
  if (mine === undefined) {
    // Its portal cannot say what it used: it is charged what the others' use does not explain.
    if (fresh) return { used: capped(i.rate ? pct! - all / i.rate : pct!) };
    return rolled && i.now - start <= LIMIT_STALE_MS ? { used: 0 } : { unknown: noReading };
  }
  if (mine <= 0) return { used: 0 };
  const byCost = i.rate ? mine / (RATE_MARGIN * i.rate) : undefined;
  if (fresh) return { used: capped(Math.min((mine / all) * pct!, byCost ?? Infinity)) };
  if (byCost !== undefined) return { used: capped(byCost) };
  return rolled && i.now - start <= LIMIT_STALE_MS ? { used: 0 } : { unknown: noReading };
}

const stamp = (t: number | string) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** The decision for one project on one account under `percent`, in words for people and agents. */
export function limitState(o: { project: string; account: string; percent: number; use: { used?: number; unknown?: string }; resetsAt?: string }): ProjectLimitState {
  const { used, unknown } = o.use;
  const reset = o.resetsAt ? stamp(o.resetsAt) : 'its next weekly reset';
  const base = { percent: o.percent, ...(used !== undefined ? { used: Math.round(used * 10) / 10 } : {}), ...(o.resetsAt ? { resetsAt: o.resetsAt } : {}) };
  if (used === undefined) {
    const why = `${o.project} is held off ${o.account}: its limit there is ${o.percent}% of the week, and how much it used cannot be told (${unknown}); it goes on when the account is read again`;
    return { ...base, held: true, why, line: why };
  }
  // Compared as shown, so the page never says "50% of 50%" for one that is not held.
  if (base.used! >= o.percent) {
    const why = `${o.project} reached its limit on ${o.account}: it used ${base.used}% of the account's week, its limit is ${o.percent}%, and it is held there until ${reset}; other projects go on`;
    return { ...base, held: true, why, line: why, ...(o.resetsAt ? { until: o.resetsAt } : {}) };
  }
  return { ...base, held: false, line: `${o.project} used ${base.used}% of ${o.account}'s week; its limit there is ${o.percent}%, resets ${reset}` };
}

/** Whether a sent or kept decision still holds: to its reset time, or without one while the main portal's word is current. */
export const limitHolds = (s: ProjectLimitState | undefined, now: number, current = true): { why: string; until?: string } | undefined => {
  if (!s?.held) return undefined;
  if (s.until ? Date.parse(s.until) <= now : !current) return undefined;
  return { why: s.why ?? s.line, ...(s.until ? { until: s.until } : {}) };
};

/** Two holds on one account: it is held until both are over, for both reasons. */
export function bothHolds(a: { why: string; until?: string } | undefined, b: { why: string; until?: string } | undefined): { why: string; until?: string } | undefined {
  if (!a || !b) return a ?? b;
  const until = a.until && b.until ? (Date.parse(a.until) >= Date.parse(b.until) ? a.until : b.until) : undefined;
  return { why: `${a.why}; ${b.why}`, ...(until ? { until } : {}) };
}

/**
 * A hold as the out mark a portal of an older release obeys. Without a reset time it is a mark renewed while it lasts, its end on
 * a half-hour so that the payload does not change with every push.
 */
export function oldCellMark(h: { why: string; until?: string }, now: number): TokenOutMark {
  const until = h.until ? Date.parse(h.until) : (Math.floor(now / 1_800_000) + 2) * 1_800_000;
  return { field: 'weekly', until, at: until - WEEK_MS, why: h.why.slice(0, 500) };
}
export const laterMark = (a: TokenOutMark | null | undefined, b: TokenOutMark): TokenOutMark => (a && a.until >= b.until ? a : b);

/** Validate a limit decision sent by the main portal; undefined when malformed. */
export function checkLimitState(v: unknown): ProjectLimitState | undefined {
  if (!isObj(v) || !Number.isFinite(v.percent) || typeof v.held !== 'boolean' || typeof v.line !== 'string') return undefined;
  const iso = (x: unknown) => (typeof x === 'string' && Number.isFinite(Date.parse(x)) ? x.slice(0, 40) : undefined);
  const until = iso(v.until);
  const resetsAt = iso(v.resetsAt);
  return {
    percent: v.percent as number,
    held: v.held,
    line: v.line.slice(0, 500),
    ...(Number.isFinite(v.used) ? { used: v.used as number } : {}),
    ...(typeof v.why === 'string' ? { why: v.why.slice(0, 500) } : {}),
    ...(until ? { until } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

interface LimitsFile {
  version: 1;
  /** vault entry id → project → percent of the account's week. */
  limits: Record<string, Record<string, number>>;
  /**
   * w11813: who last changed each limit, and when, for the percent it is about (null: cleared). Beside `limits`, as
   * claude-lending.json keeps its own (server/claudeLending.ts): the release before reads and keeps it.
   */
  changes?: Record<string, Record<string, { percent: number | null; by: string; at: string }>>;
}
function checkLimits(v: unknown): string | undefined {
  const c = checkObject(v);
  if (c) return c;
  const f = v as Partial<LimitsFile>;
  if (f.version !== 1 || !isObj(f.limits)) return 'not a version 1 project limits file';
  for (const [entry, m] of Object.entries(f.limits)) {
    if (!ID.test(entry) || !isObj(m)) return 'a malformed account';
    for (const [p, n] of Object.entries(m)) if (!(p === MAIN_WORK || ID.test(p)) || !goodPercent(n)) return 'a malformed limit';
  }
  return undefined;
}

interface UseFile {
  version: 1;
  /** Each project's last report, its accounts by entry id. */
  reports: Record<string, { at: number; since: number; use: Record<string, HourUse>; unmatched?: number }>;
  /** When each account's current week began, for when the readings that showed it are gone. */
  starts: Record<string, number>;
  rates: Record<string, { rate: number; points: number; at: number }>;
}

export interface LimitEntry {
  id: string;
  name: string;
  kind: LimitKind;
  owner?: string;
}

export interface ProjectLimitsDeps {
  dataDir: string;
  /** The Claude and Antigravity entries of the main portal's vault. */
  entries: () => LimitEntry[];
  /** The projects with a portal of their own. */
  projects: () => { id: string; name: string }[];
  /** What the main portal's own work is called. */
  mainName: () => string;
  /** The account's readings, oldest first. */
  samples: (e: LimitEntry) => readonly QuotaSample[];
  /** The main portal's own turns since a time. */
  turns: (sinceMs: number) => readonly CalibrationTurn[];
  /** The entry an account text or key names, earlier values of a sign-in included. */
  resolve: (ref: AccountRef, kind?: LimitKind) => string | undefined;
  /** The entry ids a project is lent now. */
  lent: (project: string) => readonly string[];
  now?: () => number;
  log?: (line: string) => void;
}

/** The main portal's limits, its projects' use, and what follows from both. */
export class ProjectLimits {
  private readonly d: ProjectLimitsDeps;
  private readonly now: () => number;
  private readonly file: string;
  private readonly useFile: string;
  private readonly use: UseFile;
  private states = new Map<string, ProjectLimitState>();

  constructor(d: ProjectLimitsDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.file = path.join(d.dataDir, PROJECT_LIMITS_FILE);
    this.useFile = path.join(d.dataDir, PROJECT_USE_FILE);
    const kept = readJsonDurable<UseFile>(this.useFile, { check: checkObject });
    this.use = { version: 1, reports: isObj(kept?.reports) ? kept.reports : {}, starts: isObj(kept?.starts) ? kept.starts : {}, rates: isObj(kept?.rates) ? kept.rates : {} };
  }

  private read(): LimitsFile {
    return readJsonCached<LimitsFile>(this.file, { check: checkLimits }) ?? { version: 1, limits: {} };
  }

  limit(entryId: string, project: string): number | undefined {
    return this.read().limits[entryId]?.[project];
  }

  any(): boolean {
    return Object.keys(this.read().limits).length > 0;
  }

  /** w11813: who last changed the project's limit on the account, and when; undefined when nobody did or it is not known. */
  changed(entryId: string, project: string): { by: string; at: string } | undefined {
    const c = this.read().changes?.[entryId]?.[project];
    if (!c || typeof c.by !== 'string' || typeof c.at !== 'string' || c.percent !== (this.limit(entryId, project) ?? null)) return undefined;
    return { by: c.by, at: c.at };
  }

  /** Set, change or (null) clear one project's limit on one account. Who may is the caller's check (setBy). */
  set(entryId: string, project: string, percent: number | null, by?: string): void {
    if (!ID.test(entryId) || !(project === MAIN_WORK || ID.test(project))) throw new Error('a malformed account or project');
    if (percent !== null && !goodPercent(percent)) throw new Error('a limit is a whole percent of the week from 1 to 100, or null for none');
    forgetKey(this.file);
    const f = structuredClone(this.read());
    const mine = { ...(f.limits[entryId] ?? {}) };
    if (by && (mine[project] ?? null) !== percent) {
      const changes = isObj(f.changes) ? f.changes : {};
      f.changes = { ...changes, [entryId]: { ...(changes[entryId] ?? {}), [project]: { percent, by, at: new Date(this.now()).toISOString() } } };
    }
    if (percent === null) delete mine[project];
    else mine[project] = percent;
    if (Object.keys(mine).length) f.limits[entryId] = mine;
    else delete f.limits[entryId];
    writeJsonDurable(this.file, f, { indent: 2 });
    this.refresh();
  }

  /**
   * A limit on `person`'s account, by its name: only the account's owner sets it, or the admin (`by`) for them (w11813; the
   * caller checks the admin flag). The reason it was refused, or undefined.
   */
  setBy(person: string, account: string, project: string, percent: number | null, by: string = person): { status: number; error: string } | undefined {
    const e = this.d.entries().find((x) => x.name.toLowerCase() === account.toLowerCase());
    if (!e) return { status: 404, error: `no Claude or Google sign-in "${account}" in the vault` };
    if (by !== person && e.owner?.toLowerCase() !== person.toLowerCase()) return { status: 404, error: `${person} owns no Claude or Google sign-in "${account}"` };
    if (!e.owner || e.owner.toLowerCase() !== person.toLowerCase()) return { status: 403, error: `only the owner of ${e.name}${e.owner ? ` (${e.owner})` : ', and it has none,'} sets what a project may use of it` };
    if (project !== MAIN_WORK && !this.d.projects().some((p) => p.id === project)) return { status: 404, error: `no project with a portal of its own by the id "${project}"; "${MAIN_WORK}" is the main portal's own work` };
    if (percent !== null && !goodPercent(percent)) return { status: 400, error: 'percent is a whole number from 1 to 100 (of the account\'s week), or null for no limit' };
    this.set(e.id, project, percent, by);
    return undefined;
  }

  /** A project portal's report; undefined: it answered without one, so its release cannot count. */
  noteReport(project: string, r: ProjectUseReport | undefined): void {
    if (!r) {
      if (this.use.reports[project]) this.d.log?.(`w11810: ${project}'s portal no longer reports what it used of each account (an older release)`);
      delete this.use.reports[project];
      return this.save();
    }
    const known = new Map(this.d.entries().map((e) => [e.id, e]));
    const lent = this.d.lent(project).map((id) => known.get(id));
    const google = lent.filter((e) => e?.kind === 'antigravity');
    const sums = new Map<string, Map<number, number>>();
    let unmatched = 0;
    for (const [k, list] of Object.entries(r.use)) {
      const [scheme, rest] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
      const id =
        scheme === 'id' ? (known.has(rest) ? rest : undefined) : (this.d.resolve(scheme === 'name' ? { name: rest } : { key: k }) ?? (scheme === 'agy' && google.length === 1 ? google[0]!.id : undefined));
      if (!id) {
        if (scheme !== 'id') unmatched++;
        continue;
      }
      const m = sums.get(id) ?? new Map<number, number>();
      for (const [h, u] of list) m.set(h, (m.get(h) ?? 0) + u);
      sums.set(id, m);
    }
    const use = Object.fromEntries([...sums].map(([id, m]) => [id, [...m].sort((a, b) => a[0] - b[0])]));
    this.use.reports[project] = { at: this.now(), since: r.since, use, ...(unmatched ? { unmatched } : {}) };
    this.save();
  }

  private save() {
    saveJsonSoon(this.useFile, this.use);
  }

  /** Every account's rows, or only those with a limit. */
  private compute(onlyLimited: boolean, only?: (e: LimitEntry) => boolean): { entry: LimitEntry; window: MeterWindow; rate?: number; rows: { project: string; name: string; state?: ProjectLimitState; use: { used?: number; unknown?: string }; note?: string }[] }[] {
    const { limits } = this.read();
    const entries = this.d.entries().filter((e) => (!onlyLimited || limits[e.id]) && (!only || only(e)));
    if (!entries.length) return [];
    const now = this.now();
    const from = now - USE_REPORT_MS;
    const google = this.d.entries().filter((e) => e.kind === 'antigravity');
    const own = useByHour(this.d.turns(from), (t) => {
      const kind = t.provider === 'gemini' ? 'antigravity' : 'claude';
      const ref = accountRef(t.account);
      return (ref && this.d.resolve(ref, kind)) ?? (kind === 'antigravity' && google.length === 1 ? google[0].id : undefined);
    });
    const projects = [{ id: MAIN_WORK, name: this.d.mainName() }, ...this.d.projects()];
    const lent = new Map(this.d.projects().map((p) => [p.id, new Set(this.d.lent(p.id))]));
    let dirty = false;
    const out = entries.map((entry) => {
      const samples = this.d.samples(entry);
      const window = meterWindow(samples, this.use.starts[entry.id], now);
      if (window.readAt !== undefined && this.use.starts[entry.id] !== window.start) {
        this.use.starts[entry.id] = window.start;
        dirty = true;
      }
      const useOf = (id: string): HourUse | undefined => (id === MAIN_WORK ? (own[entry.id] ?? []) : this.use.reports[id] ? (this.use.reports[id].use[entry.id] ?? []) : undefined);
      // The cost per percent is measured only while every project on the account says what it used.
      const silent = projects.some((p) => useOf(p.id) === undefined && lent.get(p.id)?.has(entry.id));
      const late = projects.some((p) => p.id !== MAIN_WORK && lent.get(p.id)?.has(entry.id) && now - (this.use.reports[p.id]?.at ?? 0) > LIMIT_STALE_MS);
      const measured = silent || late ? undefined : unitsPerPercent(samples, projects.map((p) => useOf(p.id)), from);
      const old = this.use.rates[entry.id];
      if (measured && measured.rate !== old?.rate) {
        this.use.rates[entry.id] = { ...measured, at: now };
        dirty = true;
      }
      const rate = this.use.rates[entry.id]?.rate;
      const units = new Map<string, number | undefined>();
      for (const p of projects) {
        const u = useOf(p.id);
        if (u) units.set(p.id, unitsSince(u, window.start));
        else if (lent.get(p.id)?.has(entry.id) || limits[entry.id]?.[p.id] !== undefined) units.set(p.id, undefined);
      }
      const rows = projects
        .filter((p) => units.has(p.id))
        .map((p) => {
          const use = countUse(p.id, { window, units, rate, now });
          const percent = limits[entry.id]?.[p.id];
          const r = this.use.reports[p.id];
          const note =
            p.id === MAIN_WORK
              ? undefined
              : !r
                ? 'its portal is on an older release that cannot say what it used, so all use of the account nobody else reports counts as its own'
                : now - r.at > LIMIT_STALE_MS
                  ? `its portal last reported ${stamp(r.at)}`
                  : r.unmatched
                    ? `${r.unmatched} account${r.unmatched === 1 ? '' : 's'} in its records could not be matched to a sign-in here and ${r.unmatched === 1 ? 'is' : 'are'} not counted`
                    : undefined;
          return { project: p.id, name: p.name, use, ...(percent !== undefined ? { state: limitState({ project: p.name, account: entry.name, percent, use, resetsAt: window.resetsAt }) } : {}), ...(note ? { note } : {}) };
        });
      return { entry, window, rate, rows };
    });
    if (dirty) this.save();
    return out;
  }

  /** Decide again; true when who is held, or a limit, changed. Run every half minute and after each change. */
  refresh(): boolean {
    const next = new Map<string, ProjectLimitState>();
    for (const a of this.compute(true)) for (const r of a.rows) if (r.state) next.set(`${r.project}\n${a.entry.id}`, r.state);
    const sig = (m: Map<string, ProjectLimitState>) => JSON.stringify([...m].map(([k, s]) => [k, s.percent, s.held, s.until]));
    const changed = sig(next) !== sig(this.states);
    for (const [k, s] of next) if (s.held && !this.states.get(k)?.held) this.d.log?.(`w11810: ${s.line}`);
    for (const [k, s] of this.states) if (s.held && !next.get(k)?.held) this.d.log?.(`w11810: ${next.get(k)?.line ?? `the limit is gone: ${s.line}`}`);
    this.states = next;
    return changed;
  }

  /** The decision for a project on an account, or undefined with no limit there. */
  state(project: string, entryId: string): ProjectLimitState | undefined {
    return this.states.get(`${project}\n${entryId}`);
  }

  /** Whether the project's portal counts its use, and so obeys a limit by itself (else the main portal marks the account out there). */
  reports(project: string): boolean {
    return project === MAIN_WORK || !!this.use.reports[project];
  }

  /** The page's view of `person`'s own accounts. */
  view(person: string): ProjectLimitAccount[] {
    return this.compute(false, (e) => e.owner?.toLowerCase() === person.toLowerCase()).map(({ entry, window, rows }) => ({
      name: entry.name,
      kind: entry.kind,
      ...(window.rolled || window.pct === undefined ? {} : { weekly: Math.round(window.pct * 10) / 10 }),
      ...(window.readAt !== undefined ? { readAt: new Date(window.readAt).toISOString() } : {}),
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      projects: rows.map(
        (r): ProjectLimitRow => ({
          project: r.project,
          name: r.name,
          ...(r.state ? { percent: r.state.percent } : {}),
          ...(r.use.used !== undefined ? { used: Math.round(r.use.used * 10) / 10 } : {}),
          held: !!r.state?.held,
          ...(r.state ? { line: r.state.line } : {}),
          ...(r.note ? { note: r.note } : {}),
          ...(this.changed(entry.id, r.project) ? { changed: this.changed(entry.id, r.project) } : {}),
        }),
      ),
    }));
  }

  /** One line per limit, for system_status. */
  lines(): string[] {
    return this.compute(true).flatMap((a) => a.rows.filter((r) => r.state).map((r) => `Project limit: ${r.state!.line}${r.note ? ` (${r.note})` : ''}`));
  }
}
