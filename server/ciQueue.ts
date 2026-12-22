// w9702: FF Factory's CI priority queue, the pure half (the GitHub half is server/ciQueueWatch.ts). GitHub hands a repo's
// queued jobs to its self-hosted runners first come, first served: on 2026-12-17 ffu#2686, a frantic CI fix, waited about
// 30 minutes behind some 40 normal PR gate runs. FF Factory now decides when each of its own PR gate runs starts:
//
// - Only about as many gate runs as there are idle matching runners, plus a buffer of QUEUE_BUFFER jobs (and never fewer
//   than QUEUE_FLOOR runs, so the queue's top runs are never starved by other people's queued jobs), sit in GitHub's
//   queue at once. A queued run past that is cancelled; a queued run holds no runner, so nothing ran is lost. It is
//   "held back": its worker's CI wait reads "held back in FF Factory's CI queue" instead of "cancelled" and does not wake.
// - A held-back run is admitted as runners free up, highest request priority first (frantic > urgent > high > normal >
//   low), then oldest. Every ADMIT_OLDEST_EVERY-th place goes to the oldest waiter whatever its priority, so normal and
//   low PRs still move during a stream of urgent ones (ageing alone would let a backlog of aged normals outrank a fresh
//   frantic).
// - On admission the run starts on today's trunk: a branch that already holds the trunk's tip has its run re-run; any
//   other has the trunk merged in on GitHub (update-branch), whose push starts a fresh run. A conflict starts nothing: the
//   worker is woken to resolve it, and keeps its place by age when it pushes.
// - Runs FF Factory does not wait on (Ben's own pushes, FFBox, Dependabot, a worker that has not blocked on CI yet), the
//   trunk's own runs, releases, tags, schedules and dispatches are never held back; their queued jobs are counted.
// - Fail open: nothing is held back unless FF Factory is up to do it. A push always creates its run, and a held-back wait
//   whose queue has not looked for QUEUE_STALE_MS wakes its worker as a plain cancel did before.
// - A repo-wide hold (an owner's, a trunk-red hold, a mass merge; w7945, w9701) is this queue's paused state: while one
//   holds, the queue cancels and admits nothing (the hold does its own cancels and paced give-backs), so no run is
//   cancelled twice by two mechanisms; the runs re-pushed when it clears enter the queue like any other.
import type { CiQueueEntry, CiQueueState, WorkPriority } from '../shared/types.ts';
import { priorityIndex } from '../shared/types.ts';
import type { ActionsRunner } from './repoCi.ts';

/** Queued jobs past the idle runners kept in GitHub's queue, so a runner that frees takes the next at once. */
export const QUEUE_BUFFER = 1;
/**
 * The places that stay in or join GitHub's queue however busy the pool is. Live on 2026-12-18 (09:04Z to 13:08Z) the room
 * alone admitted 1 of 17 held-back ffu runs and 0 of 5 FinalFactory runs (3 of them frantic): GitHub hands a freed runner
 * to the oldest queued job, and the jobs of runs the queue does not order (FFBox, schedules) were always queued, so the
 * room stayed 0 and the queue's own runs starved behind them. With this floor the queue's top runs always wait in GitHub's
 * queue beside the others; the throttle still keeps the rest out of it.
 */
export const QUEUE_FLOOR = 2;
/** Every this many admissions one goes to the oldest waiter, whatever its priority (anti-starvation). */
export const ADMIT_OLDEST_EVERY = 4;
/** An admitted run not seen yet counts against the runners this long (a re-run or a merge push takes seconds). */
export const ADMIT_GRACE_MS = 5 * 60_000;
/** An admitted entry whose new run never came (a docs-only change runs nothing) is dropped after this. */
export const ADMIT_DROP_MS = 20 * 60_000;
/** Fail open: a queue that has not looked this long holds no wait back; its cancels read as plain cancels again. */
export const QUEUE_STALE_MS = 10 * 60_000;
/** How often a repo's queue looks (the blocker watch looks every minute). */
export const QUEUE_LOOK_MS = 60_000;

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
  /** A repo-wide hold holds it: neither admitted nor cancelled by the queue. */
  held?: boolean;
}

/** The runners that can take a job asking for `labels` (each one carries them all), and how many are idle. */
export function poolOf(runners: readonly ActionsRunner[], labels: readonly string[]): { online: number; idle: number } {
  const want = labels.map((l) => l.toLowerCase());
  const pool = runners.filter((r) => r.status === 'online' && want.every((l) => r.labels.some((x) => x.toLowerCase() === l)));
  return { online: pool.length, idle: pool.filter((r) => !r.busy).length };
}

/** Whether a queued job asking for `labels` could take a runner of the pool (some pool runner carries all its labels). */
export function needsPool(runners: readonly ActionsRunner[], pool: readonly string[], labels: readonly string[]): boolean {
  const want = pool.map((l) => l.toLowerCase());
  const job = labels.map((l) => l.toLowerCase());
  return runners.some((r) => {
    const has = r.labels.map((x) => x.toLowerCase());
    return want.every((l) => has.includes(l)) && job.every((l) => has.includes(l));
  });
}

/** Priority order: frantic first, unknown read as normal. */
const prio = (c: QueueCand) => {
  const i = priorityIndex(c.priority);
  return i < 0 ? priorityIndex('normal') : i;
};
const byPriority = (a: QueueCand, b: QueueCand) => prio(b) - prio(a) || a.since - b.since || a.ref.localeCompare(b.ref);
const byAge = (a: QueueCand, b: QueueCand) => a.since - b.since || a.ref.localeCompare(b.ref);

/**
 * The queue's order: trunk-fix PRs first, then admitted/recheck runs, then by priority and age, with every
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
    const oldestTurn = (admittedSoFar + k) % ADMIT_OLDEST_EVERY === ADMIT_OLDEST_EVERY - 1;
    const pick = pool.sort(oldestTurn ? byAge : byPriority)[0];
    out.push(pick);
    left.delete(pick);
  }
  return out;
}

export interface QueuePlan {
  /** Gate runs (in jobs) GitHub's queue may hold now. */
  room: number;
  order: QueueCand[];
  /** Queued runs to hold back (cancel). */
  cancel: QueueCand[];
  /** Held-back runs to start now. */
  admit: QueueCand[];
}

/**
 * What to do this look. `idle`: idle runners of the gate's pool; `otherQueued`: jobs queued for that pool the queue does
 * not hold back (other PRs, the trunk, releases); `pending`: admitted runs not seen yet; `jobs`: a gate run's jobs.
 * The first `room` places (at least QUEUE_FLOOR) stay in or join GitHub's queue; a queued run past them (and one place more, so a run that
 * would start next is not cancelled and started again) is held back. While `paused` (a hold that stops every admission),
 * nothing is admitted or cancelled: the hold cancels what it holds.
 */
export function queuePlan(o: { cands: readonly QueueCand[]; idle: number; otherQueued: number; pending: number; jobs: number; admittedSoFar?: number; paused?: boolean; floor?: number }): QueuePlan {
  const order = queueOrder(o.cands, o.admittedSoFar ?? 0);
  const room = Math.max(0, Math.floor((o.idle + QUEUE_BUFFER - o.otherQueued - o.pending) / Math.max(1, o.jobs)));
  if (o.paused) return { room, order, cancel: [], admit: [] };
  const protectedCount = order.filter((c) => c.trunkFix || c.admitted || c.recheck).length;
  const hasQueuedTrunkFix = order.some((c) => c.trunkFix && c.queued);
  const places = hasQueuedTrunkFix ? Math.max(room, protectedCount) : Math.max(room, o.floor ?? QUEUE_FLOOR, protectedCount);
  const admit = order.slice(0, places).filter((c) => !c.queued && !c.admitted);
  const cancel = order.slice(hasQueuedTrunkFix ? places : places + 1).filter((c) => c.queued && !c.admitted && !c.trunkFix && !c.recheck);
  return { room, order, cancel, admit };
}

/** A held-back wait's place, for its CI wait's text and ci_hold's listing (1-based), with the line to show. */
export function placeOf(s: CiQueueState | undefined, ref: string, head: string | undefined, order?: readonly string[]): { place: number; of: number; entry: CiQueueEntry } | undefined {
  const e = s?.entries.find((x) => x.ref.toLowerCase() === ref.toLowerCase() && (!head || sameSha(x.head, head) || (!!x.from && sameSha(x.from, head))));
  if (!e) return undefined;
  const refs = order ?? s!.entries.map((x) => x.ref);
  const i = refs.findIndex((r) => r.toLowerCase() === e.ref.toLowerCase());
  return { place: i < 0 ? refs.length : i + 1, of: Math.max(refs.length, i + 1), entry: e };
}

export function sameSha(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return !!x && !!y && (x.startsWith(y) || y.startsWith(x));
}

/** Whether the queue is live for a fail-open check: it looked within QUEUE_STALE_MS, or the portal started that recently. */
export function queueAlive(s: CiQueueState | undefined, now: number, startedAt: number): boolean {
  const looked = Date.parse(s?.lookedAt ?? '') || 0;
  return now - looked < QUEUE_STALE_MS || now - startedAt < QUEUE_STALE_MS;
}

/** The text a held-back CI wait reads instead of its cancel. */
export function heldBackText(ref: string, p: { place: number; of: number; entry: CiQueueEntry }): string {
  const e = p.entry;
  if (e.conflict) return `${ref}: held back in FF Factory's CI queue; merging the trunk in conflicted (${e.conflict}): resolve, ff-pr push, and block on CI again`;
  if (e.admittedAt) return `${ref}: admitted from FF Factory's CI queue at ${e.admittedAt.slice(11, 16)}Z (${e.how === 'merged' ? 'the trunk merged in, a fresh run starting' : 'its run re-run'})`;
  const by = e.why === 'queue' ? 'no free runner' : `held by ${e.why}`;
  return `${ref}: held back in FF Factory's CI queue, place ${p.place} of ${p.of} (${by}, since ${e.since.slice(11, 16)}Z); it starts on today's trunk when admitted: do not re-run it`;
}

/** One line per repo for ci_hold's listing and the log. */
export function queueLine(repo: string, s: CiQueueState | undefined, mode: string, order?: readonly { ref: string; priority?: string; since: number; request: string }[]): string {
  const n = s?.entries.length ?? 0;
  const c = s?.counts;
  const head = `CI queue on ${repo} (${mode}): ${n} held back${c ? `; so far ${c.deferred} held back, ${c.admitted} admitted (${c.merged} with the trunk merged in), ${c.conflicts} conflicts` : ''}${s?.lookedAt ? `; looked ${s.lookedAt.slice(11, 19)}Z` : ''}`;
  if (!order?.length) return head;
  return `${head}\n${order.map((x, i) => `  ${i + 1}. ${x.ref} ${x.request} (${x.priority ?? 'normal'}, waiting since ${new Date(x.since).toISOString().slice(11, 16)}Z)`).join('\n')}`;
}
