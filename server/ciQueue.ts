// w9702: FF Factory's CI priority queue, the pure half (the GitHub half is server/ciQueueWatch.ts). GitHub hands a repo's
// queued jobs to its self-hosted runners knowing nothing of priority: on 2026-12-17 ffu#2686, a frantic CI fix, waited about
// 30 minutes behind some 40 normal PR gate runs. Nor is its order oldest first (w10518, measured on 26 h of ffu's PR gates,
// 2026-12-22 10:09Z to 12-23 12:21Z): with 3 or more gates waiting the oldest got the runner in 63 of 119 starts (53%; a
// random pick would give 29%), and of two gates waiting together the newer started first in 94 of 315 pairs (30%), alike
// on every runner. So a run's place in GitHub's queue promises nothing; only what is kept out of that queue cannot pass it.
// FF Factory now decides when each of its own PR gate runs starts:
//
// - Only about as many gate runs as there are idle matching runners, plus a buffer of QUEUE_BUFFER jobs (and never fewer
//   than QUEUE_FLOOR runs, so the queue's top runs are never starved by other people's queued jobs), sit in GitHub's
//   queue at once. A queued run past that is cancelled; a queued run holds no runner, so nothing ran is lost. It is
//   "held back": its worker's CI wait reads "held back in FF Factory's CI queue" instead of "cancelled" and does not wake.
// - A held-back run is admitted as runners free up, highest request priority first (frantic > urgent > high > normal >
//   low), then oldest. Every ADMIT_OLDEST_EVERY-th place goes to the oldest waiter whatever its priority, so normal and
//   low PRs still move during a stream of urgent ones (ageing alone would let a backlog of aged normals outrank a fresh
//   frantic).
// - While a frantic run (or a trunk fix) waits for a runner, nothing lower joins GitHub's queue and what waits there is held
//   back, unless idle runners are left over for it: any of them could take the runner first (w10518: ffu#3148 was passed by
//   later, lower gates for 48 min). After FRANTIC_ALONE_MS of that without a break, the oldest lower one gets one place at a
//   time, so neither a stream of frantic runs nor one GitHub never starts can stop the rest.
// - On admission the run starts on today's trunk: a branch that already holds the trunk's tip has its run re-run; any
//   other has the trunk merged in on GitHub (update-branch), whose push starts a fresh run. A conflict starts nothing: the
//   worker is woken to resolve it, and keeps its place by age when it pushes.
// - Runs FF Factory does not wait on (Ben's own pushes, FFBox, Dependabot, a worker that has not blocked on CI yet), the
//   trunk's own runs, releases, tags, schedules and dispatches are never held back; their queued jobs are counted.
// - Fail open: nothing is held back unless FF Factory is up to do it. A push always creates its run, and a held-back wait
//   whose queue's looks have all failed for QUEUE_STALE_MS wakes its worker as a plain cancel did before. A slow look is
//   not a failed one (w10845): the age of the last look says nothing, for one tick may take longer than any limit on it.
// - A repo-wide hold (an owner's, a trunk-red hold, a mass merge; w7945, w9701) is this queue's paused state: while one
//   holds, the queue cancels and admits nothing (the hold does its own cancels and paced give-backs), so no run is
//   cancelled twice by two mechanisms; the runs re-pushed when it clears enter the queue like any other.
import type { CiQueueCancel, CiQueueEntry, CiQueueState, WorkPriority } from '../shared/types.ts';
import { priorityIndex } from '../shared/types.ts';
import type { ActionsRunner } from './repoCi.ts';

/** Queued jobs past the idle runners kept in GitHub's queue, so a runner that frees takes the next at once. */
export const QUEUE_BUFFER = 1;
/**
 * The places that stay in or join GitHub's queue however busy the pool is. Live on 2026-12-18 (09:04Z to 13:08Z) the room
 * alone admitted 1 of 17 held-back ffu runs and 0 of 5 FinalFactory runs (3 of them frantic): the jobs of runs the queue
 * does not order (FFBox, schedules) were always queued, so the room stayed 0 and the queue's own runs never got to compete
 * for a runner. With this floor the queue's top runs always wait in GitHub's queue beside the others; the throttle still
 * keeps the rest out of it. While a frantic run waits, only frantic runs and trunk fixes use the floor (w10518).
 */
export const QUEUE_FLOOR = 2;
/** Every this many admissions one goes to the oldest waiter, whatever its priority (anti-starvation). */
export const ADMIT_OLDEST_EVERY = 4;
/**
 * w10518: how long without a break waiting frantic runs keep every lower run out of GitHub's queue; past it the oldest lower
 * run gets one place at a time. Longer than any ffu PR gate that ran had waited for its runner (median 4.4 min, 90th
 * percentile 18.4, longest 40.3; 326 gates, 2026-12-22/23).
 */
export const FRANTIC_ALONE_MS = 45 * 60_000;
/** An admitted run not seen yet counts against the runners this long (a re-run or a merge push takes seconds). */
export const ADMIT_GRACE_MS = 5 * 60_000;
/** An admitted entry whose new run never came (a docs-only change runs nothing) is dropped after this. */
export const ADMIT_DROP_MS = 20 * 60_000;
/**
 * Fail open: a queue whose looks failed this long, with none good between, holds no wait back; its cancels read as plain
 * cancels again. An hour (w10845; it was 10 min), as long as GitHub's rate limit takes to refill: waking every held-back
 * pull request's worker over a shorter outage costs more than the outage.
 */
export const QUEUE_STALE_MS = 60 * 60_000;
/** w10856: the wait after a temporary GitHub error at admission; it doubles with each failed try, up to ADMIT_RETRY_MAX_MS. */
export const ADMIT_RETRY_MS = 60_000;
export const ADMIT_RETRY_MAX_MS = 15 * 60_000;
/** How long to wait after the `tries`-th failed try (1 for the first). */
export const admitRetryMs = (tries: number) => Math.min(ADMIT_RETRY_MAX_MS, ADMIT_RETRY_MS * 2 ** Math.min(10, Math.max(0, tries - 1)));
/** How often a repo's queue looks (the blocker watch looks every minute). */
export const QUEUE_LOOK_MS = 60_000;
/** w10750: minimum time between early conflict wakes for the same held-back PR (settled by 3-day replay). */
export const EARLY_CONFLICT_COOLDOWN_MS = 30 * 60_000;
/** w10750: maximum early conflict wakes per held-back PR while waiting before falling back to admission-time check. */
export const EARLY_CONFLICT_MAX_WAKES = 2;
/** w10750: max workers woken for an early conflict per 1-min look; the rest are woken by the next looks. */
export const EARLY_CONFLICT_WAKES_PER_LOOK = 8;
/** w10758: default front-of-queue window size for early conflict checks when ciEarlyConflictFront is 'on' (c2: 4..6 PRs). */
export const EARLY_CONFLICT_FRONT_DEFAULT = 5;
/** w10758: maximum front-of-queue window size accepted by ciEarlyConflictFront. */
export const EARLY_CONFLICT_FRONT_MAX = 50;
/** w10750: max times a PR may be passed over at admission due to file overlap with an in-flight PR (anti-starvation). */
export const CONFLICT_PASSOVER_MAX = 3;
/** w10750: max uncached PR file-list reads per 1-min look. */
export const FILE_FETCH_BUDGET_PER_LOOK = 12;
/** w10758: how long without a break queued rechecks keep fresh normal runs out of GitHub's queue (anti-starvation). */
export const RECHECK_ALONE_MS = 30 * 60_000;
/** w10758: max extra held-back candidates tried per look when admission-time updateBranch hits a conflict. */
export const MAX_CONFLICT_BACKFILLS = 4;
/** w11691: a branch in use (branchInUse: its worker's turn, or commits not pushed) this long wakes its worker: nothing else would. */
export const IN_USE_WAKE_MS = 60 * 60_000;

export type CiQueueConflictsMode = 'off' | 'early' | 'on';

/** w10750: config ciQueueConflicts as read. Unset is 'on'; 'off' disables all w10750 behaviour at once. */
export function ciQueueConflictsMode(v: unknown): CiQueueConflictsMode {
  return v === 'off' || v === 'early' || v === 'on' ? v : 'on';
}

export type CiQueueScaleMode = 'off' | 'poll-only' | 'on';

/** w10758: config ciQueueScale as read. Unset is 'on'; 'off' disables all w10758 behaviour at once. */
export function ciQueueScaleMode(v: unknown): CiQueueScaleMode {
  return v === 'off' || v === 'poll-only' || v === 'on' ? v : 'on';
}

/** w10758: config ciOnceGreenFirst as read. Unset is on; 'off' puts back the order and the starvation limits it replaced. */
export function ciOnceGreenFirstOn(v: unknown): boolean {
  return v !== 'off';
}

/** w10758: held-back pull requests per look whose earlier gates are read (two or three GitHub reads each, kept on the entry). */
export const ONCE_GREEN_READS_PER_LOOK = 10;

/**
 * w10758: config ciEarlyConflictFront as a front-of-queue limit (0 = uncapped, preserving w10750's full sweep).
 * Unset or 'off' -> 0 (uncapped); 'on' -> EARLY_CONFLICT_FRONT_DEFAULT (5); integer 1..EARLY_CONFLICT_FRONT_MAX -> that limit.
 */
export function ciEarlyConflictFrontLimit(v: unknown): number {
  if (v === 'on') return EARLY_CONFLICT_FRONT_DEFAULT;
  if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= EARLY_CONFLICT_FRONT_MAX) return v;
  return 0;
}

/** One pull request the queue orders: a gate run queued in GitHub now, or one it held back. */
export interface QueueCand {
  ref: string;
  pr: number;
  head: string;
  /** The queued run (queued) or the cancelled one (held back). */
  run: number;
  /** In GitHub's queue now (else held back by FF Factory). */
  queued: boolean;
  request: string;
  priority?: WorkPriority;
  since: number;
  /** Admitted already: its run is let through and never cancelled. */
  admitted?: boolean;
  /** w10234: fixes a broken trunk (red main): always goes first, bypasses throttle, never held back. */
  trunkFix?: boolean;
  /** w10234: in-flight pre-merge freshness recheck: never cancelled/re-queued by the queue. */
  recheck?: boolean;
  /** w10758: its own content passed its gate before (repoCi.ts onceGreen): ahead of first gates of its priority. */
  onceGreen?: boolean;
  /** A repo-wide hold holds it: neither admitted nor cancelled by the queue. */
  held?: boolean;
  /** w10856: GitHub failed to start it a moment ago (CiQueueEntry.retryAt): it keeps its place, and the places go to the others. */
  backoff?: boolean;
  /** w10750: repo-relative files changed by this PR (used for file-overlap concurrency avoidance). */
  files?: readonly string[];
  /** w10750: times this PR was passed over at admission due to file overlap (capped at CONFLICT_PASSOVER_MAX). */
  passovers?: number;
}

/**
 * The runners that can take a pull request's job asking for `labels` (each one carries them all), and how many are idle.
 * w10518: one a runner group reserves for the trunk is left out: idle, it still takes no gate (ffu-beast-3, 2026-12-23).
 */
export function poolOf(runners: readonly ActionsRunner[], labels: readonly string[]): { online: number; idle: number } {
  const want = labels.map((l) => l.toLowerCase());
  const pool = runners.filter((r) => r.status === 'online' && !r.reserved && want.every((l) => r.labels.some((x) => x.toLowerCase() === l)));
  return { online: pool.length, idle: pool.filter((r) => !r.busy).length };
}

/** Whether a queued job asking for `labels` could take a runner of the pool (some pool runner carries all its labels). */
export function needsPool(runners: readonly ActionsRunner[], pool: readonly string[], labels: readonly string[]): boolean {
  const want = pool.map((l) => l.toLowerCase());
  const job = labels.map((l) => l.toLowerCase());
  return runners.some((r) => {
    if (r.reserved) return false;
    const has = r.labels.map((x) => x.toLowerCase());
    return want.every((l) => has.includes(l)) && job.every((l) => has.includes(l));
  });
}

/** Priority order: frantic first, unknown read as normal. */
const prio = (c: QueueCand) => {
  const i = priorityIndex(c.priority);
  return i < 0 ? priorityIndex('normal') : i;
};
const byPriority = (a: QueueCand, b: QueueCand) => prio(b) - prio(a) || byOnceGreen(a, b);
const byAge = (a: QueueCand, b: QueueCand) => a.since - b.since || a.ref.localeCompare(b.ref);
const byOnceGreen = (a: QueueCand, b: QueueCand) => Number(!!b.onceGreen) - Number(!!a.onceGreen) || byAge(a, b);
/** Whether the place after `n` admissions is the one in ADMIT_OLDEST_EVERY kept for the oldest. */
const oldestTurn = (n: number) => n % ADMIT_OLDEST_EVERY === ADMIT_OLDEST_EVERY - 1;

/** w10518: a run nothing lower may race for a runner: a frantic one, or a fix of a broken trunk. */
export const leads = (c: QueueCand) => !!c.trunkFix || c.priority === 'frantic';

/**
 * The queue's order: trunk-fix PRs first, then admitted/recheck runs, then by priority, once-green and age, with every
 * ADMIT_OLDEST_EVERY-th place (counted on from `admittedSoFar`, the repo's admissions ever) given to the oldest waiter
 * left. Held ones are left out.
 */
export function queueOrder(cands: readonly QueueCand[], admittedSoFar = 0): QueueCand[] {
  const fixes = cands.filter((c) => c.trunkFix && !c.held).sort(byAge);
  const first = cands.filter((c) => !c.trunkFix && (c.admitted || c.recheck) && !c.held).sort(byAge);
  const rest = cands.filter((c) => !c.trunkFix && !c.admitted && !c.recheck && !c.held);
  const out = [...fixes, ...first];
  const left = new Set(rest);
  for (let k = 0; left.size; k++) {
    const pool = [...left];
    const pick = pool.sort(oldestTurn(admittedSoFar + k) ? byAge : byPriority)[0];
    out.push(pick);
    left.delete(pick);
  }
  return out;
}

/** w11660: why a held-back pull request was started before the next one that waited. */
export type PickWhy = 'main fix' | 'recheck' | 'priority' | 'green before' | 'longest waiting' | 'fairness place' | 'overlap pass-over' | 'only one waiting';

/** w11660: the pick's reason, and the waiting pull request it was picked over (absent when no other waited). */
export interface PickReason {
  why: PickWhy;
  over?: string;
}

/** The part of the order above priority: trunk fixes, then rechecks (both by age among themselves). */
const rank = (c: QueueCand) => (c.trunkFix ? 2 : c.recheck ? 1 : 0);

/**
 * w11660: the first rule that puts `x` before the best of the others left (`left`: those after it in the order it was picked
 * from). `oldest`: its place was one kept for the oldest waiter; `by`: the order the place would have had otherwise.
 */
function reasonOf(x: QueueCand, left: readonly QueueCand[], oldest: boolean, by: typeof byAge = byPriority): PickReason {
  const next = left.filter((c) => c !== x && !c.queued && !c.admitted && !c.backoff).sort((a, b) => rank(b) - rank(a) || (rank(a) ? byAge(a, b) : by(a, b)))[0];
  if (!next) return { why: 'only one waiting' };
  const over = next.ref;
  if (rank(x) !== rank(next)) return { why: x.trunkFix ? 'main fix' : 'recheck', over };
  if (rank(x)) return { why: 'longest waiting', over };
  if (oldest && by(next, x) < 0) return { why: 'fairness place', over };
  if (by === byPriority && prio(x) !== prio(next)) return { why: 'priority', over };
  return { why: !!x.onceGreen !== !!next.onceGreen ? 'green before' : 'longest waiting', over };
}

/** w11660: why `x` was next in `order` (queueOrder's, for `admittedSoFar`), with those in `taken` no longer waiting. */
export function pickReason(order: readonly QueueCand[], x: QueueCand, admittedSoFar = 0, taken?: { has(c: QueueCand): boolean }): PickReason {
  const at = order.indexOf(x);
  const k = order.slice(0, at).filter((c) => !rank(c) && !c.admitted).length;
  return reasonOf(x, order.slice(at + 1).filter((c) => !taken?.has(c)), oldestTurn(admittedSoFar + k));
}

/** w11660: how the log says it, after what the admission did. */
export const pickText = (r: PickReason | undefined): string => (r ? `; picked${r.over ? ` over ${r.over}` : ''}: ${r.why}` : '');

export interface QueuePlan {
  /** Gate runs (in jobs) GitHub's queue may hold now. */
  room: number;
  order: QueueCand[];
  /** Queued runs to hold back (cancel). */
  cancel: QueueCand[];
  /** Held-back runs to start now. */
  admit: QueueCand[];
  /** w11660: why each of `admit` was picked. */
  why: Map<QueueCand, PickReason>;
  /** w10750: held-back candidates passed over this look because their files overlap an in-flight/admitted PR. */
  passedOver?: QueueCand[];
}

const filesOverlap = (files: readonly string[] | undefined, active: ReadonlySet<string>): boolean =>
  !!files?.length && files.some((f) => active.has(f));

/**
 * w10750: select `count` held-back candidates to admit from `order`, avoiding admitting a PR whose changed files
 * overlap `activeFiles` (in-flight / queued / already-chosen PRs) when another held-back PR in the SAME priority tier
 * does not overlap. Frantic/trunk-fix PRs, rechecks, and PRs already passed over CONFLICT_PASSOVER_MAX times are never
 * passed over; if all candidates in the tier overlap, the top one is still admitted so no runner sits idle.
 */
function pickConflictAwareAdmits(
  order: readonly QueueCand[],
  places: number,
  inFlightFiles: ReadonlySet<string>,
  admittedSoFar: number,
): Pick<QueuePlan, 'admit' | 'why'> & { passedOver: QueueCand[] } {
  const top = order.slice(0, places);
  const need = top.filter((c) => !c.queued && !c.admitted).length;
  const why: QueuePlan['why'] = new Map();
  if (!need) return { admit: [], why, passedOver: [] };
  const active = new Set<string>(inFlightFiles);
  for (const c of top) {
    if ((c.queued || c.admitted) && c.files) for (const f of c.files) active.add(f);
  }
  const pool = order.filter((c) => !c.queued && !c.admitted);
  const chosen = new Set<QueueCand>();
  const admit: QueueCand[] = [];
  const passedOverSet = new Set<QueueCand>();
  for (let i = 0; i < need; i++) {
    const remaining = pool.filter((c) => !chosen.has(c));
    if (!remaining.length) break;
    const head = remaining[0];
    let pick = head;
    if (
      !leads(head) &&
      !head.recheck &&
      (head.passovers ?? 0) < CONFLICT_PASSOVER_MAX &&
      filesOverlap(head.files, active)
    ) {
      const headPrio = prio(head);
      const alt = remaining.find((c) => c !== head && !leads(c) && prio(c) === headPrio && !filesOverlap(c.files, active));
      if (alt) {
        pick = alt;
        passedOverSet.add(head);
      }
    }
    why.set(pick, pick === head ? pickReason(order, pick, admittedSoFar, chosen) : { why: 'overlap pass-over', over: head.ref });
    chosen.add(pick);
    admit.push(pick);
    if (pick.files) for (const f of pick.files) active.add(f);
  }
  return { admit, why, passedOver: [...passedOverSet] };
}

/**
 * What to do this look. `idle`: idle runners of the gate's pool; `otherQueued`: jobs queued for that pool the queue does
 * not hold back (other PRs, the trunk, releases); `pending`: admitted runs not seen yet; `jobs`: a gate run's jobs.
 * The first `room` places (at least QUEUE_FLOOR) stay in or join GitHub's queue; a queued run past them (and one place more, so a run that
 * would start next is not cancelled and started again) is held back. While `paused` (a hold that stops every admission),
 * nothing is admitted or cancelled: the hold cancels what it holds.
 *
 * w10518: while a frantic run or a trunk fix waits (`leads`), those alone have the places; the others get only the idle
 * runners left once every queued job, and each of those, has one. `franticFor`: how long that has lasted; past
 * FRANTIC_ALONE_MS the oldest of the others has one place. Admitted and recheck runs are never cancelled, and use up that room.
 *
 * w10758: `aloneFor` (set while ciOnceGreenFirst is on) replaces `franticFor` and `recheckFor`: how long the two together have
 * kept the others out. Past the limit one of the others has one place (beside a frantic run: a once-green one, then the
 * oldest, with every ADMIT_OLDEST_EVERY-th place the oldest's), and only another admitted run waiting for its runner uses it
 * up. (Before, any queued recheck used it up, and each clock started again when the other took over: on 2026-12-24 nothing
 * held back was admitted from 11:03Z to past 13:00Z.)
 */
export function queuePlan(o: { cands: readonly QueueCand[]; idle: number; otherQueued: number; pending: number; jobs: number; admittedSoFar?: number; paused?: boolean; floor?: number; franticFor?: number; recheckExclusive?: boolean; recheckFor?: number; aloneFor?: number; conflictAware?: boolean; inFlightFiles?: ReadonlySet<string> }): QueuePlan {
  const full = queueOrder(o.cands, o.admittedSoFar ?? 0);
  if (full.some((c) => c.backoff)) return { ...queuePlan({ ...o, cands: o.cands.filter((c) => !c.backoff) }), order: full };
  const order = full;
  const soFar = o.admittedSoFar ?? 0;
  const starting = (picked: readonly QueueCand[], reason = (c: QueueCand) => pickReason(order, c, soFar)): Pick<QueuePlan, 'admit' | 'why'> => {
    const admit = picked.filter((c) => !c.queued && !c.admitted);
    return { admit, why: new Map(admit.map((c) => [c, reason(c)])) };
  };
  const room = Math.max(0, Math.floor((o.idle + QUEUE_BUFFER - o.otherQueued - o.pending) / Math.max(1, o.jobs)));
  // w11438: while paused (a hold is active), ordinary PRs are neither admitted nor cancelled, but a recognised trunk
  // repair whose run was cancelled (e.g. before it was linked to its red-main request) is restarted immediately.
  if (o.paused) return { room, order, cancel: [], ...starting(order.filter((c) => c.trunkFix)) };
  const protectedCount = order.filter((c) => c.trunkFix || c.admitted || c.recheck).length;
  const hasQueuedTrunkFix = order.some((c) => c.trunkFix && c.queued);
  const places = hasQueuedTrunkFix ? Math.max(room, protectedCount) : Math.max(room, o.floor ?? QUEUE_FLOOR, protectedCount);
  const lead = order.filter(leads);
  const placeTaken = order.some((c) => c.admitted && !c.recheck && !leads(c));
  /** The places of those held out: the spare runners, or the one place past `limit`. */
  const placesLeft = (spare: number, limit: number): number => Math.max(0, spare, o.aloneFor! >= limit && !placeTaken ? 1 : 0);
  if (lead.length) {
    const kept = (c: QueueCand) => !!(c.admitted || c.recheck);
    const others = order.filter((c) => !leads(c));
    const overdue = (o.franticFor ?? 0) >= FRANTIC_ALONE_MS;
    const spare = Math.floor((o.idle - o.otherQueued - o.pending) / Math.max(1, o.jobs)) - lead.length;
    const left = o.aloneFor === undefined
      ? Math.max(0, Math.max(spare, overdue ? 1 : 0) - others.filter(kept).length)
      : placesLeft(spare - others.filter(kept).length, FRANTIC_ALONE_MS);
    const waiting = others.filter((c) => !kept(c));
    const pastLimit = o.aloneFor === undefined ? overdue : o.aloneFor >= FRANTIC_ALONE_MS;
    const oldest = o.aloneFor === undefined || oldestTurn(soFar);
    if (pastLimit) waiting.sort(oldest ? byAge : byOnceGreen);
    const start = [...lead.slice(0, places), ...others.filter(kept), ...waiting.slice(0, left)];
    const back = [...lead.slice(hasQueuedTrunkFix ? places : places + 1), ...waiting.slice(left)];
    const reason = (c: QueueCand) => (pastLimit && waiting.includes(c) ? reasonOf(c, waiting.slice(waiting.indexOf(c) + 1), oldest, byOnceGreen) : pickReason(order, c, soFar));
    return { room, order, ...starting(start, reason), cancel: back.filter((c) => c.queued && !kept(c) && !c.trunkFix) };
  }
  // w10758: when a pre-merge freshness recheck is waiting in GitHub's queue (and no frantic/trunk-fix leads),
  // hold back fresh non-admitted runs beyond spare idle runners so the recheck grabs the next free runner immediately
  // instead of waiting 15-48 min in GitHub's non-FIFO queue and going stale again (capped by RECHECK_ALONE_MS).
  const rechecks = o.recheckExclusive ? order.filter((c) => c.recheck && c.queued) : [];
  if (rechecks.length) {
    const kept = (c: QueueCand) => !!(c.admitted || c.recheck);
    const others = order.filter((c) => !kept(c));
    const overdue = (o.recheckFor ?? 0) >= RECHECK_ALONE_MS;
    const spare = Math.floor((o.idle - o.otherQueued - o.pending) / Math.max(1, o.jobs)) - order.filter(kept).length;
    const left = o.aloneFor === undefined ? Math.max(0, Math.max(spare, overdue ? 1 : 0)) : placesLeft(spare, RECHECK_ALONE_MS);
    const start = [...order.filter(kept), ...others.slice(0, left)];
    const back = others.slice(left);
    return { room, order, ...starting(start), cancel: back.filter((c) => c.queued && !kept(c) && !c.trunkFix) };
  }
  const cancel = order.slice(hasQueuedTrunkFix ? places : places + 1).filter((c) => c.queued && !c.admitted && !c.trunkFix && !c.recheck);
  if (o.conflictAware) {
    const { admit, why, passedOver } = pickConflictAwareAdmits(order, places, o.inFlightFiles ?? new Set(), soFar);
    return { room, order, cancel, admit, why, ...(passedOver.length ? { passedOver } : {}) };
  }
  return { room, order, cancel, ...starting(order.slice(0, places)) };
}

/** A held-back wait's place, for its CI wait's text and ci_hold's listing (1-based), with the line to show. */
export function placeOf(s: CiQueueState | undefined, ref: string, head: string | undefined, order?: readonly string[]): { place: number; of: number; entry: CiQueueEntry } | undefined {
  const e = s?.entries.find((x) => x.ref.toLowerCase() === ref.toLowerCase() && (!head || sameSha(x.head, head) || (!!x.from && sameSha(x.from, head))));
  if (!e) return undefined;
  const refs = order ?? s!.entries.map((x) => x.ref);
  const i = refs.findIndex((r) => r.toLowerCase() === e.ref.toLowerCase());
  return { place: i < 0 ? refs.length : i + 1, of: Math.max(refs.length, i + 1), entry: e };
}

/** How long a run the queue cancelled is remembered after its last hold back (w10624). */
export const CANCEL_MEMORY_MS = 7 * 24 * 60 * 60_000;

/** w10624 / w11371: the queue's (or a hold's) own cancel of `ref`'s run at `head`, not started again since; matches empty `ref` (runs whose pull_requests[] was empty) by `head`. */
export function cancelOf(s: CiQueueState | undefined, ref: string, head: string | undefined): CiQueueCancel | undefined {
  if (!head) return undefined;
  const k = ref.toLowerCase();
  return (
    s?.cancelled?.find((x) => x.ref.toLowerCase() === k && sameSha(x.head, head)) ??
    s?.cancelled?.find((x) => !x.ref && sameSha(x.head, head))
  );
}

/** The held-back entry a remembered cancel stands for. */
export function entryOf(x: CiQueueCancel, ref?: string): CiQueueEntry {
  return {
    ref: x.ref || ref || '',
    head: x.head,
    run: x.run,
    since: x.since,
    why: x.why ?? 'queue',
    ...(x.attempt !== undefined ? { attempt: x.attempt } : {}),
    ...(x.moot ? { moot: true as const } : {}),
  };
}

/** w11474: whether a reading is the failure on the trunk's break that `x` holds moot (`x.head` not yet run again). */
export function isMootRead(x: { head: string; moot?: true } | undefined, read: { done: boolean; cancelled?: true; failed?: string; head?: string } | undefined): boolean {
  return !!x?.moot && !!read?.done && !!read.failed && !read.cancelled && (!read.head || sameSha(read.head, x.head));
}

/**
 * w11352 / w11371: whether a cancelled CI reading (`cancelId`, e.g. `runs:5003/1`) matches the run (and attempt) FF Factory
 * cancelled (`run`, `attempt`). Returns true when `run` is 0 (`lostHold`) or `cancelId` carries no run IDs (statusCheckRollup
 * or tests); returns false when `cancelId` names specific run IDs and the newest run is not `run`, or when `attempt` is
 * recorded and a later attempt (`> attempt`, e.g. a person's re-run that hit a time limit or was cancelled) ran.
 */
export function matchesCancelledRun(run: number, cancelId: string | undefined, attempt?: number): boolean {
  if (!run || !cancelId?.startsWith('runs:')) return true;
  const parsed = cancelId
    .slice(5)
    .split(',')
    .map((part) => {
      const [idStr, attStr] = part.split('/');
      return { id: Number(idStr), att: Number(attStr) || 1 };
    })
    .filter((x) => Number.isFinite(x.id) && x.id > 0);
  if (!parsed.length) return true;
  const maxId = Math.max(...parsed.map((x) => x.id));
  if (maxId !== run) return false;
  if (attempt !== undefined) {
    const maxAtt = Math.max(...parsed.filter((x) => x.id === run).map((x) => x.att));
    if (maxAtt > attempt) return false;
  }
  return true;
}

export function sameSha(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return !!x && !!y && (x.startsWith(y) || y.startsWith(x));
}

/** A repo's looks that failed in a row, with no good one since: when the first and the last of them began (ms). */
export interface QueueFailing {
  since: number;
  last: number;
}

/**
 * Whether the queue still answers for what it held back; false (fail open) once its looks failed for QUEUE_STALE_MS.
 * w10845: this was the age of the last look by the clock. On 2026-12-24, after a restart, one tick looked at 02:27:18Z and
 * then read about 100 CI waits from GitHub until 02:37:55Z: its own good look was past the 10 minutes by the time the same
 * tick judged the waits, so all of the queue's cancels read as plain ones and some 60 workers were woken.
 */
export function queueAlive(f: QueueFailing | undefined): boolean {
  return !f || f.last - f.since < QUEUE_STALE_MS;
}

/** How a held-back wait's text starts, after its pull request (w10845: also how the ledger's last read of a wait is known as one). */
const HELD_BACK = "held back in FF Factory's CI queue, place ";

/** w10890: whether a CI wait's text says its run is held back in the queue (not admitted, no conflict). */
export const isHeldBackText = (text: string | undefined): boolean => !!text?.includes(HELD_BACK);

/**
 * w10845: since when a CI wait was held back, by the ledger's last read of it (heldBackText), or undefined when that read
 * was anything else. The text has the time only; its day is the last one that puts it at or before the wait was set.
 */
export function heldSinceOf(text: string | undefined, setAt: string): string | undefined {
  if (!text || !isHeldBackText(text)) return undefined;
  const set = Date.parse(setAt);
  if (!set) return undefined;
  const m = /, since (\d\d):(\d\d)Z\)/.exec(text);
  if (!m) return new Date(set).toISOString();
  const t = new Date(set);
  t.setUTCHours(Number(m[1]), Number(m[2]), 0, 0);
  return new Date(t.getTime() > set ? t.getTime() - 24 * 60 * 60_000 : t.getTime()).toISOString();
}

/** The text a held-back CI wait reads instead of its cancel. */
export function heldBackText(ref: string, p: { place: number; of: number; entry: CiQueueEntry }): string {
  const e = p.entry;
  if (e.conflict) return `${ref}: held back in FF Factory's CI queue; merging the trunk in conflicted (${e.conflict}): resolve, ff-pr push, and block on CI again`;
  if (e.admittedAt) return `${ref}: admitted from FF Factory's CI queue at ${e.admittedAt.slice(11, 16)}Z (${e.how === 'merged' ? 'the trunk merged in, a fresh run starting' : 'its run re-run'})`;
  const by = e.why === 'queue' ? 'no free runner' : `held by ${e.why}`;
  const again = e.inUseSince ? "; its turn came, and it waits for its worker's turn to end or its commits to be pushed" : e.retryAt ? `; GitHub failed to start it (${e.tries ?? 1} so far), tried again from ${e.retryAt.slice(11, 16)}Z` : '';
  return `${ref}: ${HELD_BACK}${p.place} of ${p.of} (${by}, since ${e.since.slice(11, 16)}Z)${again}; it starts on today's trunk when admitted: do not re-run it`;
}

/** One line per repo for ci_hold's listing and the log. */
export function queueLine(repo: string, s: CiQueueState | undefined, mode: string, order?: readonly { ref: string; priority?: string; since: number; request: string }[]): string {
  const n = s?.entries.length ?? 0;
  const c = s?.counts;
  const early = c?.earlyConflicts ? `, ${c.earlyConflicts} caught early` : '';
  const head = `CI queue on ${repo} (${mode}): ${n} held back${c ? `; so far ${c.deferred} held back, ${c.admitted} admitted (${c.merged} with the trunk merged in), ${c.conflicts} conflicts${early}` : ''}${s?.lookedAt ? `; looked ${s.lookedAt.slice(11, 19)}Z` : ''}`;
  if (!order?.length) return head;
  return `${head}\n${order.map((x, i) => `  ${i + 1}. ${x.ref} ${x.request} (${x.priority ?? 'normal'}, waiting since ${new Date(x.since).toISOString().slice(11, 16)}Z)`).join('\n')}`;
}
