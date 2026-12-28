// The open pull request limit that adjusts itself (w11769, docs/orchestrators.md "The limit that adjusts itself"): between a
// floor and a ceiling per repository, one slow step at a time, from readings of the portal's own test history. The number in
// `placement.openPrLimit` stays the start, the fallback and the whole limit with adjusting off. This file decides;
// Orchestrators.openPrPass applies and CiMetricsCollector reads.

import { MERGE_BREAK_CAUSES } from '../shared/ciMetrics.ts';
import { percentile } from './ciMetrics.ts';
import { deriveMainBreaks } from './mainBreaks.ts';
import { MAX_OPEN_PR_LIMIT, repoKey } from './openPrLimit.ts';
import type { TestHistory } from './testHistory.ts';

/** on: the limit moves. log: what it would do is logged and the fixed number holds. off: the fixed number, nothing logged. */
export type OpenPrAdjustMode = 'on' | 'log' | 'off';
export interface OpenPrAdjust {
  mode: OpenPrAdjustMode;
  floor: number;
  ceiling: number;
}

/** In force with nothing set: ffu, in the log only until its log has shown the moves are right. */
export const DEFAULT_OPEN_PR_ADJUST: Readonly<Record<string, OpenPrAdjust>> = { 'Final-Factory/ffu': { mode: 'log', floor: 25, ceiling: 60 } };

const MIN = 60_000;
const HOUR = 60 * MIN;
export const ADJUST_STEP = 5;
/** At least this long between two moves: a merge started before one shows its effect after about as long. */
export const ADJUST_EVERY_MS = 3 * HOUR;
/** Readings are taken at most this often. */
export const READINGS_EVERY_MS = 15 * MIN;
/** Past this age readings are not trusted, and the fixed number holds. */
export const READINGS_OLD_MS = 60 * MIN;
export const MERGE_WINDOW_H = 6;
export const WAIT_WINDOW_H = 3;
export const BREAK_WINDOW_H = 24;
/** Hours the open pull requests take to merge at the current speed: under the first there is room for more, over the second too many. */
export const DRAIN_RAISE_H = 5;
export const DRAIN_LOWER_H = 10;
/** Median minutes a pull request's checks wait for a runner. */
export const WAIT_RAISE_MIN = 30;
export const WAIT_LOWER_MIN = 60;
/** Main breaks a merge is at fault for, as a share of merges; fewer than BREAKS_MIN say nothing. */
export const BREAK_RAISE = 0.05;
export const BREAK_LOWER = 0.1;
export const BREAKS_MIN = 4;
const LOG_KEPT = 200;

export interface OpenPrReadings {
  at: string;
  /** Merged in the last MERGE_WINDOW_H hours. */
  merged: number;
  /** Median minutes until a runner took the first job of a pull request's checks, over the runs that ended in WAIT_WINDOW_H; null when none ran. */
  waitMin: number | null;
  /** Over BREAK_WINDOW_H: main breaks a merge is at fault for, and merges. */
  breaks: number;
  mergedDay: number;
  /** Median hours from a request's first start to its first pull request, over the pull requests of the last day; not used to decide. */
  startToPrH?: number;
}

export interface OpenPrMove {
  at: string;
  from: number;
  to: number;
  why: string;
  /** Only logged: the fixed number held. */
  log?: true;
  open?: number;
  held?: number;
  readings?: OpenPrReadings;
}

export interface OpenPrAdjustState {
  value: number;
  /** When `value` last moved. */
  at: string;
  why: string;
  /** The fixed number, the band and the mode `value` was worked out under: another one starts it afresh. */
  under: string;
  /** Whether the readings were unusable at the last look, as said in the log. */
  stale?: string;
  moves: OpenPrMove[];
}

/** The value of placement.openPrAdjust, checked. */
export function readOpenPrAdjust(value: unknown, gameRepo: string | undefined): Record<string, OpenPrAdjust> | undefined {
  const name = 'placement.openPrAdjust';
  const shape = '{ "mode": "on", "log" or "off", "floor": 25, "ceiling": 60 }';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${name} is an object: repository to ${shape}`);
  const out: Record<string, OpenPrAdjust> = {};
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(value)) {
    const repo = k.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`${name}: "${k.slice(0, 60)}" is not a repository ("owner/name")`);
    const key = repoKey(repo)!;
    if (seen.has(key)) throw new Error(`${name} names ${repo} twice`);
    seen.add(key);
    if (key === repoKey(gameRepo)) throw new Error(`${name}: ${repo} is the game repository, which has no limit (w11690)`);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`${name}["${repo}"] is ${shape}`);
    const extra = Object.keys(v).find((f) => !['mode', 'floor', 'ceiling'].includes(f));
    if (extra) throw new Error(`${name}["${repo}"] has no "${extra.slice(0, 40)}": it is ${shape}`);
    const std = byKey(DEFAULT_OPEN_PR_ADJUST).get(key);
    const { mode, floor = std?.floor, ceiling = std?.ceiling } = v as Partial<OpenPrAdjust>;
    if (mode !== 'on' && mode !== 'log' && mode !== 'off') throw new Error(`${name}["${repo}"].mode is "on", "log" or "off"`);
    const whole = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_OPEN_PR_LIMIT;
    if (!whole(floor) || !whole(ceiling)) throw new Error(`${name}["${repo}"] needs a floor and a ceiling, whole numbers from 1 to ${MAX_OPEN_PR_LIMIT}`);
    if (floor > ceiling) throw new Error(`${name}["${repo}"]: the floor (${floor}) is above the ceiling (${ceiling})`);
    out[repo] = { mode, floor, ceiling };
  }
  if (seen.size > 12) throw new Error(`${name} names at most 12 repositories`);
  return seen.size ? out : undefined;
}

const byKey = (set: Readonly<Record<string, OpenPrAdjust>>) => new Map(Object.entries(set).map(([repo, a]) => [repoKey(repo)!, a]));

/** How each repository's limit adjusts itself, by repoKey; one with mode off is absent. */
export function openPrAdjusts(set: Record<string, OpenPrAdjust> | undefined): Map<string, OpenPrAdjust> {
  const out = new Map([...byKey(DEFAULT_OPEN_PR_ADJUST), ...byKey(set ?? {})]);
  for (const [key, a] of out) if (a.mode === 'off') out.delete(key);
  return out;
}

const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;
const one = (n: number) => `${Math.round(n * 10) / 10}`;

/** Which way the readings point, and why. `held`: requests waiting for a place now, 0 while places are free. */
export function openPrDirection(r: OpenPrReadings, open: number, held: number, floor: number): { step: -1 | 0 | 1; why: string } {
  const perHour = r.merged / MERGE_WINDOW_H;
  const drain = perHour ? open / perHour : open ? Infinity : 0;
  const speed = `${open} open merge in ${Number.isFinite(drain) ? `about ${one(drain)} h` : 'no known time'} at ${one(perHour)} merges an hour`;
  const share = r.mergedDay ? r.breaks / r.mergedDay : 0;
  const known = r.breaks >= BREAKS_MIN;
  const broke = `${r.breaks} of ${r.mergedDay} merges broke main in ${BREAK_WINDOW_H} h (${pct(share)})`;
  const waits = `checks wait ${r.waitMin === null ? 'unknown: none ran' : `${Math.round(r.waitMin)} min for a runner`}`;
  if (r.waitMin !== null && r.waitMin >= WAIT_LOWER_MIN) return { step: -1, why: `${waits}, ${WAIT_LOWER_MIN} or more` };
  if (known && share >= BREAK_LOWER) return { step: -1, why: `${broke}, ${pct(BREAK_LOWER)} or more` };
  if (drain > DRAIN_LOWER_H && open >= floor) return { step: -1, why: `${speed}, over ${DRAIN_LOWER_H} h` };
  if (!held) return { step: 0, why: `nothing waits for a place; ${speed}` };
  if (drain >= DRAIN_RAISE_H) return { step: 0, why: `${speed}, not under ${DRAIN_RAISE_H} h` };
  if (r.waitMin === null || r.waitMin >= WAIT_RAISE_MIN) return { step: 0, why: `${waits}, not under ${WAIT_RAISE_MIN} min` };
  if (known && share >= BREAK_RAISE) return { step: 0, why: `${broke}, not under ${pct(BREAK_RAISE)}` };
  return { step: 1, why: `${held} wait for a place, ${speed}, ${waits}` };
}

const clamp = (n: number, a: OpenPrAdjust) => Math.min(a.ceiling, Math.max(a.floor, n));

export interface OpenPrLimitNow {
  /** The limit in force. */
  limit: number;
  /** For the gate and the log: where the number comes from. */
  why: string;
}

/** Why the readings cannot be used, or undefined when they can. */
function unusable(r: OpenPrReadings | undefined, now: number): string | undefined {
  if (!r) return 'the merge readings are missing';
  return now - Date.parse(r.at) > READINGS_OLD_MS ? `the merge readings are from ${r.at.slice(0, 16)}Z, over ${READINGS_OLD_MS / MIN} min old` : undefined;
}

const ENDED = 'ended';
const underOf = (fixed: number, a: OpenPrAdjust) => `${fixed}/${a.mode}/${a.floor}-${a.ceiling}`;

/** The limit in force now. `fixed` is placement.openPrLimit's number. */
export function openPrLimitNow(fixed: number, a: OpenPrAdjust | undefined, state: OpenPrAdjustState | undefined, r: OpenPrReadings | undefined, now: number): OpenPrLimitNow {
  if (!a) return { limit: fixed, why: 'placement.openPrLimit' };
  const lost = unusable(r, now);
  const s = state?.under === underOf(fixed, a) ? state : undefined;
  if (a.mode === 'log') return { limit: fixed, why: `placement.openPrLimit; adjusting itself, in the log only, ${lost ? `stands still: ${lost}` : `would have ${s?.value ?? clamp(fixed, a)}`}` };
  if (lost) return { limit: fixed, why: `the fixed number of placement.openPrLimit, since ${lost}` };
  const band = `adjusts itself from ${a.floor} to ${a.ceiling}`;
  return s ? { limit: s.value, why: `${band}; since ${s.at.slice(0, 16)}Z: ${s.why}` } : { limit: clamp(fixed, a), why: `${band}; starts from placement.openPrLimit` };
}

/** Adjusting was switched off, or the repository has no limit (`fixed` unset): switched on again, it starts from the fixed number. */
export function endOpenPrAdjust(repo: string, state: OpenPrAdjustState | undefined, fixed: number | undefined): { state: OpenPrAdjustState; say: string[] } | undefined {
  if (!state || state.under === ENDED) return undefined;
  return { state: { ...state, under: ENDED }, say: [`open pull request limit of ${repo}: no longer adjusts itself${state.under.split('/')[1] === 'on' ? `, at ${state.value} until now` : ''}; ${fixed === undefined ? 'no limit is set' : `the fixed number ${fixed} holds`}`] };
}

/**
 * One look: the state after it and the lines to log. Moves at most ADJUST_STEP, and not within ADJUST_EVERY_MS of the last
 * move. A changed fixed number, band or mode starts again from the fixed number, so a change by hand holds at once.
 */
export function adjustOpenPrLimit(x: { repo: string; fixed: number; adjust: OpenPrAdjust; state: OpenPrAdjustState | undefined; readings: OpenPrReadings | undefined; open: number | undefined; held: number; now: number }): { state: OpenPrAdjustState; say: string[]; changed: boolean } {
  const { adjust: a, readings: r, now } = x;
  const at = new Date(now).toISOString();
  const under = underOf(x.fixed, a);
  const say: string[] = [];
  const logOnly = a.mode === 'log';
  const tell = (s: string) => say.push(`open pull request limit of ${x.repo}${logOnly ? ' (log only, not in force)' : ''}: ${s}`);
  let s = x.state;
  let changed = false;
  const move = (from: number, to: number, why: string, readings?: OpenPrReadings) => {
    s = { value: to, at, why, under, ...(s?.stale ? { stale: s.stale } : {}), moves: [...(s?.moves ?? []), { at, from, to, why, ...(logOnly ? { log: true as const } : {}), ...(x.open === undefined ? {} : { open: x.open }), held: x.held, ...(readings ? { readings } : {}) }].slice(-LOG_KEPT) };
    changed = true;
    tell(`${from === to ? `${to}` : `${from} to ${to}`}: ${why}`);
  };
  if (!s || s.under !== under) {
    const to = clamp(x.fixed, a);
    // From the number that was in force. The log's own number counts only against another of the log.
    const [wasFixed, wasMode] = s?.under.split('/') ?? [];
    const from = s && (wasMode === 'on' || wasMode === a.mode) ? s.value : Number(wasFixed) || to;
    move(from, to, s ? `its settings changed: starts again from the fixed number ${x.fixed}, floor ${a.floor}, ceiling ${a.ceiling}` : `starts from the fixed number ${x.fixed}, floor ${a.floor}, ceiling ${a.ceiling}`);
  }
  const lost = unusable(r, now) ?? (x.open === undefined ? 'the open pull requests have no recent count' : undefined);
  const kind = lost && (r ? (x.open === undefined && !unusable(r, now) ? 'count' : 'old') : 'missing');
  if (kind !== s!.stale) {
    s = { ...s!, stale: kind };
    changed = true;
    tell(lost ? `it does not move, since ${lost}${kind === 'count' ? '' : `; the fixed number ${x.fixed} holds`}` : `its readings are back: ${s.value}`);
  }
  if (!lost && now - Date.parse(s!.at) >= ADJUST_EVERY_MS) {
    const d = openPrDirection(r!, x.open!, x.held, a.floor);
    const to = clamp(s!.value + d.step * ADJUST_STEP, a);
    if (to !== s!.value) move(s!.value, to, `${d.step > 0 ? 'raised' : 'lowered'}: ${d.why}`, r);
  }
  return { state: s!, say, changed };
}

/**
 * The readings of one repository, all from the test history database: no read of GitHub. `firstStart`: when a request's first
 * worker started, when that is known.
 */
export async function readOpenPrReadings(h: TestHistory, repo: string, now: number, firstStart: (request: string) => string | undefined): Promise<OpenPrReadings> {
  const ago = (hours: number) => new Date(now - hours * HOUR).toISOString();
  const at = new Date(now).toISOString();
  const reader = h.reader();
  try {
    const [merges] = await reader.read('SELECT count(*) AS day, coalesce(sum(merged_at >= ?), 0) AS late FROM ci_prs WHERE repo = ? AND merged_at >= ? AND merged_at <= ?', ago(MERGE_WINDOW_H), repo, ago(BREAK_WINDOW_H), at);
    // By completion: a run that waited long is also recorded long after its creation.
    const waits = await reader.read("SELECT queue_s FROM ci_runs INDEXED BY ci_runs_created WHERE repo = ? AND created_at >= ? AND completed_at >= ? AND reason IN ('pr-gate', 'recheck') AND queue_s IS NOT NULL", repo, ago(24), ago(WAIT_WINDOW_H));
    const wait = percentile(waits.map((r) => Number(r.queue_s)), 50);
    const { breaks } = await deriveMainBreaks(h, repo, ago(BREAK_WINDOW_H), at, reader.read);
    const firsts = await reader.read('SELECT request, min(created_at) AS first FROM ci_prs WHERE repo = ? AND request IN (SELECT request FROM ci_prs WHERE repo = ? AND created_at >= ?) GROUP BY request HAVING first >= ?', repo, repo, ago(24), ago(24));
    const took = firsts
      .map((r) => (Date.parse(String(r.first)) - Date.parse(firstStart(String(r.request).toLowerCase()) ?? '')) / HOUR)
      .filter((n) => n >= 0);
    const startToPr = percentile(took, 50);
    return {
      at,
      merged: Number(merges?.late ?? 0),
      waitMin: wait === null ? null : wait / 60,
      breaks: breaks.filter((b) => !b.carriedIn && (MERGE_BREAK_CAUSES as readonly string[]).includes(b.cause)).length,
      mergedDay: Number(merges?.day ?? 0),
      ...(startToPr === null ? {} : { startToPrH: Math.round(startToPr * 10) / 10 }),
    };
  } finally {
    reader.close();
  }
}
