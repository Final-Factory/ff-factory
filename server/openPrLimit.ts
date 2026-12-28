// The limit on a repository's open pull requests (w11690, docs/orchestrators.md "The open pull request limit"): automatic
// placement starts an unstarted request only while its repository has room under `placement.openPrLimit`, so finished work
// lands before new work begins (lothsahn, 2026-12-27: "Let's do your recommendations including limiting the number of open
// prs"). This file decides; Orchestrators.openPrPass and openPrStart hold and release.

import { effectivePriority } from '../shared/effectivePriority.ts';
import { gatesOf, newestFirst } from '../shared/blockers.ts';
import { readsAsFfuWork } from '../shared/capacity.ts';
import { atLeast, priorityRank, type WorkItem } from '../shared/types.ts';
import type { WorkLive } from '../shared/workState.ts';
import { failureOf } from './failurePriority.ts';
import { requestIdsIn, titleIdsIn } from './ledgerRules.ts';
import { startProblem, capacityOrder } from './work.ts';

export type OpenPrLimit = number | 'off';

/** The limits in force with nothing set. A repository in neither this nor the setting has none. */
export const DEFAULT_OPEN_PR_LIMIT: Readonly<Record<string, OpenPrLimit>> = { 'Final-Factory/ffu': 25 };
export const MAX_OPEN_PR_LIMIT = 500;

/** Past this age a count is not trusted: the collector reads every 5 minutes, so an hour is a dozen reads that failed. */
export const OPEN_PR_COUNT_OLD_MS = 60 * 60_000;
/** With no count to trust, one start per this long: work never stops for good, and never all starts at once. */
export const OPEN_PR_TRICKLE_MS = 15 * 60_000;
/** A started request with no pull request holds its place this long: past it, it is taken to be one that opens none. */
export const OPEN_PR_PENDING_MS = 24 * 60 * 60_000;
/** A request free to start this long without starting (its computers are busy) no longer keeps the place from the next one. */
export const OPEN_PR_TURN_MS = 30 * 60_000;

/** The most held requests one look lets go: the rest go in the next minutes, highest first. */
export const OPEN_PR_RELEASES = 25;

/** How long the live states of started requests are kept: as long as a count, so both are of about the same moment. */
export const OPEN_PR_LIVE_MS = 5 * 60_000;

/**
 * What the collector read of a repository: `newest` is its highest open pull request number, which tells a later one apart;
 * `names` the requests its open pull requests name (openPrNames), absent from a count kept by an older portal.
 */
export interface OpenPrCount {
  at: string;
  open: number;
  newest: number;
  names?: string[];
}

/** The requests an open pull request is for: its `Request:` and `Part of:` lines, its title's ids and its branch's. */
export function openPrNames(p: { title?: unknown; body?: unknown; branch?: unknown }): string[] {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const branch = [...text(p.branch).matchAll(/(?<![a-z0-9])w\d+(?![a-z0-9])/gi)].map((m) => m[0].toLowerCase());
  return [...new Set([...requestIdsIn(text(p.body)), ...titleIdsIn(text(p.title)).ids, ...branch])];
}

export interface RepoLimit {
  repo: string;
  limit: number;
  /** Where the number comes from, for the gate and the log (w11769); unset: placement.openPrLimit. */
  why?: string;
}

/** A start refused because its request is held on the limit: auto-dispatch takes it as handled, not as a failure. */
export class OpenPrHeld extends Error {}

const FFU = 'final-factory/ffu';

/** "owner/name", lower case, from a slug, a URL or a remote; a bare "ffu" is Final-Factory/ffu. */
export function repoKey(repo: string | undefined): string | undefined {
  const r = repo?.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
  if (!r) return undefined;
  if (r === 'ffu') return FFU;
  return /([^/:\s]+\/[^/:\s]+)$/.exec(r)?.[1];
}

/** The limits in force, by repoKey: the defaults with the setting over them; "off" removes one. */
export function openPrLimits(set: Record<string, OpenPrLimit> | undefined): Map<string, RepoLimit> {
  const out = new Map<string, RepoLimit>();
  for (const [repo, limit] of [...Object.entries(DEFAULT_OPEN_PR_LIMIT), ...Object.entries(set ?? {})]) {
    const key = repoKey(repo)!;
    if (limit === 'off') out.delete(key);
    else out.set(key, { repo: out.get(key)?.repo ?? repo, limit });
  }
  return out;
}

/** The value of placement.openPrLimit, checked: { "owner/name": 1 to 500, or "off" }. */
export function readOpenPrLimit(value: unknown, gameRepo: string | undefined): Record<string, OpenPrLimit> | undefined {
  const name = 'placement.openPrLimit';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${name} is an object: repository to the open pull requests it may have before no new request starts, or "off", e.g. { "Final-Factory/ffu": 25 }`);
  const out: Record<string, OpenPrLimit> = {};
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(value)) {
    const repo = k.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`${name}: "${k.slice(0, 60)}" is not a repository ("owner/name")`);
    const key = repoKey(repo)!;
    if (seen.has(key)) throw new Error(`${name} names ${repo} twice`);
    seen.add(key);
    if (key === repoKey(gameRepo)) throw new Error(`${name}: ${repo} is the game repository, which has no limit (w11690)`);
    if (v !== 'off' && !(Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_OPEN_PR_LIMIT)) throw new Error(`${name}["${repo}"] is a whole number from 1 to ${MAX_OPEN_PR_LIMIT}, or "off"`);
    out[repo] = v as OpenPrLimit;
  }
  if (seen.size > 12) throw new Error(`${name} names at most 12 repositories`);
  return seen.size ? out : undefined;
}

/** The limited repository a request is for: its own `repo`, else Final-Factory/ffu when it names none and reads as FFU work. */
export function limitedRepoOf(w: WorkItem, limits: ReadonlyMap<string, RepoLimit>): string | undefined {
  const key = w.repo?.trim() ? repoKey(w.repo) : readsAsFfuWork(w) ? FFU : undefined;
  return key && limits.has(key) ? key : undefined;
}

/** Whether a request ever had a worker. */
export function hadWorker(w: WorkItem): boolean {
  return !!(w.sessionIds.length || Object.keys(w.links ?? {}).length || Object.keys(w.movedOff ?? {}).length || Object.keys(w.done ?? {}).length);
}

/**
 * The requests that open, started work waits on, by id: the requests and lock holders its gates name, what those wait on in
 * turn, and the pair runs and timed legs filed for it.
 */
export function waitedOnByStarted(open: Iterable<WorkItem>, find: (id: string) => WorkItem | undefined): Set<string> {
  const all = [...open];
  const out = new Set<string>();
  const todo = all.filter(hadWorker);
  const childrenOf = new Map<string, WorkItem[]>();
  for (const w of all) {
    for (const parent of [w.pair?.for, w.timedLeg?.for]) {
      const p = parent?.toLowerCase();
      if (p) childrenOf.set(p, [...(childrenOf.get(p) ?? []), w]);
    }
  }
  const add = (id: string | undefined) => {
    let w = id ? find(id) : undefined;
    for (let hops = 0; w?.mergedInto && hops < 10; hops++) w = find(w.mergedInto);
    if (!w || out.has(w.id)) return;
    out.add(w.id);
    todo.push(w);
  };
  for (let w = todo.pop(); w; w = todo.pop()) {
    for (const g of [...gatesOf(w), ...(w.stalled?.gates ?? []), ...(w.ciHeld?.gates ?? [])]) {
      if (g.kind === 'request') add(g.ref);
      if (g.kind === 'lock') add(g.holder);
    }
    for (const child of childrenOf.get(w.id.toLowerCase()) ?? []) add(child.id);
  }
  return out;
}

/** Why the limit never holds `w`, or undefined when it does. */
export function openPrExempt(w: WorkItem, facts: { waitedOn: () => ReadonlySet<string>; fixesTrunk: () => boolean }): string | undefined {
  if (hadWorker(w)) return 'it already had a worker';
  if (w.prs?.some((p) => p.via && p.state === 'open')) return 'it has an open pull request already';
  if (w.openPrPass) return `${w.openPrPass.by} asked to start it`;
  if (w.diskCleanup) return 'it is a disk clean-up';
  const failure = failureOf(w);
  if (failure) return `it is a ${failure.kind}`;
  if (facts.waitedOn().has(w.id)) return 'a started request waits on it';
  if (facts.fixesTrunk()) return 'it fixes a broken main';
  return undefined;
}

export interface OpenPrPlan extends RepoLimit {
  /** Starts possible now; never below 0. */
  room: number;
  /** The unstarted requests that may start now; every other candidate is held. */
  free: Set<string>;
  /** The gate's words: the count, the limit and what is counted. */
  what: string;
  /** Why the count cannot be used, when it cannot. */
  unknown?: string;
}

/** Whether `w` is one the limit places: unstarted, open, and waiting on nothing but its turn. */
export function openPrCandidate(w: WorkItem): boolean {
  if (startProblem(w)) return false;
  if (w.status === 'blocked') return gatesOf(w).every((g) => g.kind === 'openprs');
  return w.status === 'new' || w.status === 'queued';
}

const prsIn = (w: WorkItem, key: string) => (w.prs ?? []).filter((p) => repoKey(p.repo) === key);
/**
 * When a request's first worker started. A message to a worker renews its `links` time, so that is read only for one started
 * before `firstStartAt` was kept.
 */
export const firstStart = (w: WorkItem): number | undefined => {
  const kept = Date.parse(w.firstStartAt ?? '');
  if (Number.isFinite(kept)) return kept;
  const at = Object.values(w.links ?? {}).map((l) => Date.parse(l.at)).filter(Number.isFinite);
  return at.length ? Math.min(...at) : undefined;
};

/** Whether a started request with no pull request yet can take a place: not one that opens none, or started a day ago. */
export function mayOpenPr(w: WorkItem, key: string, now: number): boolean {
  if (!hadWorker(w) || prsIn(w, key).length || w.status === 'stalled' || w.report || w.pair || w.timedLeg || w.diskCleanup) return false;
  const since = firstStart(w);
  return since !== undefined && now - since < OPEN_PR_PENDING_MS;
}

/**
 * Whether a started request is being worked on, so its pull request is on its way (w11769). One Blocked on another request, a
 * date or the like, waiting on a person, paused, or asleep until a check-in opens none until it works again, and counts
 * again then: about 16 of 23 places were held by such requests while new work waited (an orchestrator's list, 2026-12-28).
 * Blocked with no gate and on no other request (a computer's queue, a resume or a message on its way) or on an ffu build slot alone is short and ends
 * in more work, so it keeps its place. `linkDown`: its worker's computer has just dropped off (a daemon update, a portal
 * restart), which reads as a stopped worker, or gates it on that computer, while it still runs.
 */
export function atWork(w: WorkItem, live: WorkLive | undefined, linkDown: boolean): boolean {
  switch (live?.state) {
    case undefined:
    case 'queued':
      return true;
    case 'working':
      return !live!.inReview && !live!.backlog;
    case 'blocked':
      if (!gatesOf(w).length) return !live!.waitsOn?.some((on) => /^w\d+\b/.test(on));
      return gatesOf(w).every((g) => g.kind === 'ffuslot' || (g.kind === 'machine' && linkDown));
    case 'stalled':
      return linkDown && w.status !== 'stalled';
    default:
      return false;
  }
}

/** One of each group with the same newest worker: it opens their pull requests one after another. */
function onePerWorker(of: readonly WorkItem[]): WorkItem[] {
  const seen = new Set<string>();
  return of.filter((w) => {
    const worker = newestFirst(w)[0];
    if (!worker) return true;
    if (seen.has(worker)) return false;
    seen.add(worker);
    return true;
  });
}

/**
 * How many pull requests `coming` stands for: the members of a started group open ONE between them (w11771), so once any of
 * them has it the others add nothing, and before that they count as one. A request in no group counts as itself, as before.
 */
function comingPrs(of: readonly WorkItem[], coming: readonly WorkItem[], key: string, newest: number): number {
  const jobs = new Set<string>();
  const group = (w: WorkItem) => (w.group?.state === 'started' ? w.group.id : undefined);
  // Its pull request is counted already: open ones up to `newest` are in the count, a merged one is behind it.
  const counted = new Set(of.filter((w) => group(w) && prsIn(w, key).some((p) => p.state !== 'open' || p.number <= newest)).map((w) => group(w)!));
  for (const w of coming) {
    const g = group(w);
    if (!g) jobs.add(w.id);
    else if (!counted.has(g) || prsIn(w, key).some((p) => p.state === 'open' && p.number > newest)) jobs.add(g);
  }
  return jobs.size;
}

/**
 * What one repository may start now. `of` is every open request for it; `candidates` those of them the limit places (not
 * exempt); `atWork` whether a started one is being worked on (atWork above); `turns` how long each has been free to start without starting; `last` when each had its turn or was last let go.
 */
export function planOpenPrs(x: {
  key: string;
  limit: RepoLimit;
  count: OpenPrCount | undefined;
  now: number;
  of: readonly WorkItem[];
  candidates: readonly WorkItem[];
  underWay: (id: string) => boolean;
  atWork?: (w: WorkItem) => boolean;
  turns: ReadonlyMap<string, number>;
  last: ReadonlyMap<string, number>;
}): OpenPrPlan {
  const { key, limit: { repo, limit, why = 'placement.openPrLimit' }, count, now } = x;
  const starting = x.of.filter((w) => !hadWorker(w) && x.underWay(w.id));
  const age = count ? now - Date.parse(count.at) : undefined;
  let room: number;
  let what: string;
  let unknown: string | undefined;
  if (count && age! <= OPEN_PR_COUNT_OLD_MS) {
    const opened = x.of.filter((w) => hadWorker(w) && prsIn(w, key).some((p) => p.state === 'open' && p.number > count.newest));
    const named = new Set(count.names);
    const coming = onePerWorker(x.of.filter((w) => mayOpenPr(w, key, now) && !named.has(w.id.toLowerCase()) && (x.atWork?.(w) ?? true)));
    const pending = comingPrs(x.of, [...opened, ...coming], key, count.newest) + starting.length;
    room = Math.max(0, limit - count.open - pending);
    what = `${repo} has ${count.open} open pull requests${pending ? ` and ${pending} started request${pending === 1 ? '' : 's'} whose pull request is still to come` : ''}; no new work starts there at ${limit} or more (${why})${room ? `; the ${room} free place${room === 1 ? ' goes' : 's go'} by priority, then age` : ''}`;
  } else {
    unknown = count ? `the last count is from ${count.at.slice(0, 16)}Z, over ${OPEN_PR_COUNT_OLD_MS / 60_000} min old` : 'they have not been counted yet';
    const last = Math.max(0, ...x.of.map((w) => firstStart(w) ?? 0));
    room = !starting.length && now - last >= OPEN_PR_TRICKLE_MS ? 1 : 0;
    what = `${repo} may have ${limit} open pull requests (${why}), but ${unknown}: one request starts every ${OPEN_PR_TRICKLE_MS / 60_000} min until a new count`;
  }
  const order = [...x.candidates].sort(capacityOrder);
  const had = (w: WorkItem) => (x.turns.get(w.id) ?? 0) >= OPEN_PR_TURN_MS;
  const heldOn = (w: WorkItem) => gatesOf(w).some((g) => g.kind === 'openprs');
  // One let go before stays free while there is any room: held again for the next one's turn, it would go back and forth
  // between Blocked and Queued for as long as every computer is busy.
  const kept = room ? order.filter((w) => had(w) && !heldOn(w)) : [];
  // By priority, then the least recently let go. One kept free takes a place only from those of its priority or lower.
  const again: WorkItem[] = [];
  for (const w of order.filter((o) => had(o) && heldOn(o)).sort((a, b) => priorityRank(effectivePriority(b)) - priorityRank(effectivePriority(a)) || (x.last.get(a.id) ?? 0) - (x.last.get(b.id) ?? 0))) {
    if (kept.filter((k) => atLeast(effectivePriority(k), effectivePriority(w))).length + again.length < room) again.push(w);
  }
  const fresh = order.filter((w) => !had(w)).slice(0, room);
  const recent = kept.filter((k) => now - (x.last.get(k.id) ?? 0) < OPEN_PR_TURN_MS).length;
  // Beside the others, never in the place of one that had no turn yet. At most `room` in OPEN_PR_TURN_MS while there is room,
  // or each look would let another go.
  const waiting = order.filter((w) => had(w) && heldOn(w) && !again.includes(w)).sort((a, b) => (x.last.get(a.id) ?? 0) - (x.last.get(b.id) ?? 0));
  const beside = waiting.slice(0, Math.max(0, room - recent));
  const free = new Set([...fresh, ...kept, ...again, ...beside].map((w) => w.id));
  return { repo, limit, room, free, what, ...(unknown ? { unknown } : {}) };
}
