// What a Blocked request waits on, and when that clears (w643, asked by Lothsahn: "make sure you consistently apply all
// 3 states in all cases"). Waiting on input is a person, Queued is capacity only, and Blocked is a thing: another
// request finishing or reporting, a deploy, a machine, a usage limit, a lock, a time, or CI. Pure: the blocker watch
// (server/blockerWatch.ts) reads the verdicts and unblocks, stalls or asks; list_work, read_work and the Dispatcher page
// name the blocker (docs/orchestrators.md, "Waiting, Queued, Blocked").
import type { GateResume, SessionInfo, WorkBlocker, WorkBlockerKind, WorkItem, WorkPair } from './types.ts';
import { capacityBlockProblem, pairDidNotRun } from './capacity.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * How long a blocker may stay open before the request counts as stuck and the cleanup stalls it, by kind. Judgments
 * (w643): a CI run takes minutes to an hour, so 6 hours is a hung run; a lock held a day is a run that never ended; a
 * machine away three days is down, not asleep; a weekly usage limit resets within 7 days; a deploy is a person's call,
 * and a week without one is worth their look. A request blocker has none: it follows that request, which the cleanup
 * stalls by itself when nothing works on it. A time blocker clears at its time. A pull request (w754) can wait for review
 * for days; a week open is worth a person's look.
 */
export const BLOCKER_STUCK_MS: Record<WorkBlockerKind, number | undefined> = {
  request: undefined,
  deploy: 7 * DAY,
  machine: 3 * DAY,
  usage: 8 * DAY,
  lock: DAY,
  time: undefined,
  ci: 6 * HOUR,
  pr: 7 * DAY,
  // w2459: signing in to Steam is a person's act; a week without it is worth their look.
  steam: 7 * DAY,
  // w2476: a leg that runs a day without its DONE or a final report is worth a person's look.
  worker: DAY,
  // w3338: a sandbox volume low for a day is past its clean-up passes and clean-up workers: worth a person's look.
  disk: DAY,
  // w10898: a day in line for a build slot is worth a person's look at that computer.
  ffuslot: DAY,
  // w11690: over the limit is working as asked; Orchestrators.openPrPass releases it, with no count too.
  openprs: undefined,
  // w11771: it starts with its group's lead; Orchestrators.groupPass frees it when the group ends or its lead cannot start.
  group: undefined,
};

/**
 * w3338: how far above its warning line (disk_warn_gb) a machine's sandbox volume must be before a disk gate clears: the
 * daemon's own guard lifts its warning at the same margin (machine/sandboxes.ts diskGuard, hysteresisGB 5), so a worker is
 * not resumed into a disk that drops back under the line with its first build.
 */
export const DISK_RESUME_MARGIN_GB = 5;

/**
 * w4257: whether a machine's sandbox volume is at or above the line a disk gate clears at (warning line plus the margin),
 * as the gate's verdict below reads it, with a line saying so; undefined while the reading is unknown or under that line.
 */
export function diskAboveLine(machine: string, d: { freeBytes: number; warnGB: number } | undefined): string | undefined {
  if (!d) return undefined;
  const free = d.freeBytes / 1024 ** 3;
  const need = d.warnGB + DISK_RESUME_MARGIN_GB;
  return free >= need ? `${machine} has ${free.toFixed(0)} GB free (its warning line ${d.warnGB} GB + ${DISK_RESUME_MARGIN_GB})` : undefined;
}

/**
 * w4257: the notice a critical disk sends the agents mid-turn on that machine. It reaches a worker only at its next tool
 * round, which can be minutes after the clean-up has already freed the disk (biscuit 2026-11-15: critical at 8 GB at
 * 02:00:53Z, 24 GB at 02:01:20Z, and w4242's and w4241's workers stopped at 02:07 and 02:09 with 41 and 40 GB free), so it
 * carries its own time and reading, and blocked_on disk refuses a wait the disk has already cleared.
 */
export function diskCriticalNotice(at: Date, reading?: string): string {
  return `[disk critical] At ${at.toISOString().slice(11, 19)}Z free disk space on this machine was critically low${reading ? ` (${reading})` : ''}. Commit and push your work now (a WIP commit is fine), then call blocked_on with disk: true and end your turn; new work waits until space is freed. If blocked_on answers that the disk is back above its warning line, the clean-up has already freed it: carry on with your work and do not end your turn for it. If a cargo build of yours was just ended by a signal, that may have been FF Factory keeping the disk from filling (your ffu slot was over its size cap; slotGrowthStopMode): its finished units are kept, so build again once there is room. You are resumed when the disk of this machine is back above its warning line.`;
}

/**
 * How long a CI blocker may go without FF Factory being able to read the checks before it gives up and lets the worker
 * look for itself (w829: the portal's fine-grained GitHub token could not read statusCheckRollup, every read failed in
 * silence, and w814, w818 and w808 sat Blocked for hours after their CI finished). Several failed reads in a row.
 */
export const CI_UNREADABLE_MS = 15 * 60_000;

/**
 * How long a pull request's head commit may have no CI run before a ci gate stops waiting for it (w907). Measured on
 * ff-factory PR #283 (2026-10-10): CI started 18:30:39Z for a push made seconds before, so a run normally exists within a
 * minute; ten minutes is far past any queueing and short against the hour w890 sat on a head that never got one (its push
 * had silently failed, the PR conflicted with main, and GitHub runs no CI on a conflicted PR).
 */
export const CI_NO_RUN_MS = 10 * 60_000;

/**
 * w7945: after a repo-wide CI hold clears, how long a CI wait it gave back holds on a reading whose runs were all cancelled
 * (the hold's own cancel) before its worker is woken to re-run them once. The owner who cancelled them re-runs them
 * ("then re-run them", lothsahn on 2026-12-03); 15 minutes is the brief's figure (w7945).
 */
export const CI_RERUN_WAIT_MS = 15 * 60_000;
/** w7945: minutes a cancelled job ran on a runner to count as a possible time-limit hang (server/blockerWatch.ts CANCEL_RAN_MS). */
export const CANCEL_RAN_MIN = 5;
/** w7945: how a reading that may be a time-limit hang (ranLong) ends its text: "…cancelled, not failed (ci)" + this. */
export const ranLongNote = (ref: string) => `; CI on ${ref} may have hit its time limit (a job or check ran ${CANCEL_RAN_MIN} min or more before the cancel, or its jobs or times could not be read)`;
/** The pull requests whose CI a gate-clearing reason says ended in such a cancel. */
export const RAN_LONG_RE = /; CI on (\S+#\d+) may have hit its time limit/g;

/**
 * How long after a gate cleared the sweep looks again (w1094; lothsahn: "any ci: gate whose checks finished more than 5
 * minutes ago and whose worker hasn't been resumed is resumed, and logged loudly"): at a request still Blocked on CI that
 * finished, and at a worker resumed that has not taken the message.
 */
export const RESUME_SWEEP_MS = 5 * 60_000;

/**
 * w11625: how long after its gate cleared a resume its worker has not taken still counts as on its way (the sweep sends it
 * again), so its request is Blocked, not Stalled, and nothing waiting on it is told it may wait forever. Measured in the
 * portal's journal on 2026-12-26: a computer's update took 16 s to 16 min 4 s, its link down for 2 s to 3 min 26 s of that.
 * The longest update, plus the sweep's RESUME_SWEEP_MS after it and a few minutes for the watch and the wake.
 */
export const RESUME_LATE_MS = 25 * 60_000;

/** The gate's resume of `w` still on its way to its worker `s` (w11625), or undefined: none, taken, or past RESUME_LATE_MS. */
export function resumeComing(w: Pick<WorkItem, 'status' | 'gateResumes' | 'lostCheckIn'>, s: Pick<SessionInfo, 'id' | 'lastResultAt'>, now: number): GateResume | undefined {
  if (w.status !== 'active' && w.status !== 'stalled') return undefined;
  const r = w.gateResumes?.find((x) => x.session === s.id);
  if (!r) return undefined;
  const from = Date.parse(r.first ?? r.at);
  // It ended a turn since: it has the message, and the sweep has not noted that yet.
  if (Date.parse(s.lastResultAt ?? '') > from) return undefined;
  // w6768: its wake gave up since: Stalled with that reason.
  if (w.lostCheckIn?.worker === s.id && Date.parse(w.lostCheckIn.seen) >= from) return undefined;
  return now - from < RESUME_LATE_MS ? r : undefined;
}

/** What a pull request says about its own head and mergeability (w907), read with the Pull requests permission only. */
export interface PrHealth {
  state: 'open' | 'merged' | 'closed';
  /** GitHub's mergeability is CONFLICTING (REST: mergeable_state "dirty"): CI cannot run. The base branch it conflicts with. */
  conflict?: { base: string };
  /** The head commit, and its branch. */
  head?: string;
  headRef?: string;
  /** w5549: the repository (owner/name) its head branch is in, and whether GitHub calls it another repository's (a fork). */
  headRepo?: string;
  crossRepo?: true;
  /** Since when (ms) this portal has seen this head commit (set by the blocker watch). */
  headSeenAt?: number;
  /** w3572: the requests its description names with a `Request:` line (lower case); w5845: `Part of:` lines are `partOf`. */
  requests?: string[];
  /** w5845: the requests its description names with a `Part of:` line only (lower case): the planner a row's PR is a step of. */
  partOf?: string[];
  /**
   * w11746: the numbers in its description or its branch's name that are another ledger's requests, not this one's (lower case;
   * server/otherLedger.ts). The request here with such a number does not own it by that number; a ledger link still counts.
   */
  others?: string[];
  /** w4498: GitHub marks it a draft, which `gh pr merge` refuses ("Pull Request is still a draft"). */
  draft?: true;
}

/**
 * Whether request `w` owns pull request `ref` (w3572): the ledger linked it to `w` (its Request line, its own worker opened
 * it, its branch, its title), its description names `w` with a `Request:` line, or its head branch is `w`'s own. Only the
 * owner is woken to merge the base into a conflicting PR; a request that only waits for another request's PR to merge is
 * not (w3423 and five others waiting on ffu#397, w3445's, were each woken three times in an hour to resolve a conflict on a
 * PR none of them owned).
 *
 * w5845: a `Part of:` line (or a ledger link made from one) makes `w` its owner only when no `Request:` line names any
 * request: a request's own step PR. A row's PR that says `Request: w5476` and `Part of: w2895` is w5476's; w2895, the
 * planner, is its parent (partOfPr). On 2026-11-25 at 21:51Z ffu#1140 (w5476's) and ffu#1097 (w5472's) conflicted with main
 * and w2895's worker 00d724a6 was told each "is w2895's", while w5476's own worker and another w2895 worker worked on them.
 */
export function ownsPr(w: Pick<WorkItem, 'id' | 'prs' | 'source' | 'mergedInto'> | undefined, ref: string | undefined, h: Pick<PrHealth, 'requests' | 'partOf' | 'headRef' | 'others'> | undefined): boolean {
  if (!w || !ref) return false;
  const [repo, num] = [ref.slice(0, ref.lastIndexOf('#')).toLowerCase(), Number(ref.slice(ref.lastIndexOf('#') + 1))];
  const claimed = !!h?.requests?.length;
  if (w.prs?.some((p) => p.repo.toLowerCase() === repo && p.number === num && !(p.partOf && claimed))) return true;
  const ids = idsIn(w, h);
  if (h?.requests?.some((r) => ids.includes(r.toLowerCase()))) return true;
  if (!claimed && h?.partOf?.some((r) => ids.includes(r.toLowerCase()))) return true;
  return !!(h?.headRef && w.source?.branch && h.headRef === w.source.branch);
}

/** The ids (lower case) a pull request may name `w` by: its own and the one it is merged into, less another ledger's of that number (w11746). */
const idsIn = (w: Pick<WorkItem, 'id' | 'mergedInto'>, h: Pick<PrHealth, 'others'> | undefined): string[] =>
  [w.id, ...(w.mergedInto ? [w.mergedInto] : [])].map((x) => x.toLowerCase()).filter((x) => !h?.others?.includes(x));

/** Whether a branch is named for the request: the id as a whole word (`w5549-merge-owner`, `design/w5549`, not `w55490`; w5549). */
export function branchCarriesRequest(branch: string, request: string): boolean {
  const id = request.trim().toLowerCase();
  if (!/^w\d+$/.test(id)) return false;
  return new RegExp(`(^|[^a-z0-9])${id}(?![0-9])`, 'i').test(branch);
}

/**
 * w8060: pull request `ref` is request `w`'s own, so a wait for it to merge waits on nothing but `w`'s own worker: `w` owns
 * it (ownsPr: linked to it, its `Request:` line, the request's branch) or its head branch is named for `w`. w7682's worker
 * 8476ec6e blocked on "w7742 finishing and PR Final-Factory/ffu#1519 merging" at 16:43Z on 2026-12-02, #1519 being its own
 * (`Request: w7682`); w7742 cleared at 00:04Z on 12-04 and w7682 sat Blocked on that merge for 35 h with its worker stopped.
 */
export function ownPrMerge(w: Pick<WorkItem, 'id' | 'prs' | 'source' | 'mergedInto'> | undefined, ref: string | undefined, h: Pick<PrHealth, 'requests' | 'partOf' | 'headRef' | 'others'> | undefined): boolean {
  if (!w || !ref) return false;
  return ownsPr(w, ref, h) || (!!h?.headRef && !h.requests?.length && !h.others?.includes(w.id.toLowerCase()) && branchCarriesRequest(h.headRef, w.id));
}

/**
 * w8065: whose leg of request `w` pull request `ref` is, for a wait by its worker `waiter`: `mine` when its head is the
 * waiter's own sandbox branch, `other` when another worker on `w` with work left has it open (its head is that worker's
 * sandbox branch, that worker waits on its CI, or that worker is mid-turn on `w` while the head is not the waiter's), else
 * undefined (no leg tells: ownPrMerge decides by the request). Ownership by the request alone made leg B of a fan-out unable
 * to wait on leg A's pull request merging, and cleared such a wait with "merge it yourself" (w8062's review of #1921).
 */
export type PrLeg = 'mine' | 'other' | undefined;

/**
 * w8065: ownPrMerge for one worker of the request: the request's own pull request is the waiter's unless another leg has it
 * open (PrLeg `other`). Being on the waiter's sandbox branch alone never makes it the waiter's: a reviewer whose sandbox sits
 * on another request's branch may wait on that PR merging.
 */
export function ownPrMergeBy(w: Pick<WorkItem, 'id' | 'prs' | 'source' | 'mergedInto'> | undefined, ref: string | undefined, h: Pick<PrHealth, 'requests' | 'partOf' | 'headRef' | 'others'> | undefined, leg: PrLeg): boolean {
  return leg !== 'other' && ownPrMerge(w, ref, h);
}

/** w8060: the refusal blocked_on answers for a wait on the caller's own pull request merging. */
export function ownPrMergeRefusal(ref: string, w: string): string {
  return (
    `${ref} is ${w}'s own pull request, so nothing merges it but you: a wait for it to merge never clears (w8060; w7682 sat Blocked 35 h on its own ffu#1519). ` +
    `Wait on its CI instead (prs: ["ci:${ref}"] with head, then merge it yourself on green), on a review or a person with waiting_on_person, ` +
    `and on anything else by its own kind (requests, reports, deploys). Nothing was recorded.`
  );
}

/** w5845: pull request `ref` names `w` only as the request it is one step of (`Part of:`), and it is not `w`'s own (ownsPr). */
export function partOfPr(w: Pick<WorkItem, 'id' | 'prs' | 'source' | 'mergedInto'> | undefined, ref: string | undefined, h: Pick<PrHealth, 'requests' | 'partOf' | 'headRef' | 'others'> | undefined): boolean {
  if (!w || !ref || ownsPr(w, ref, h)) return false;
  const [repo, num] = [ref.slice(0, ref.lastIndexOf('#')).toLowerCase(), Number(ref.slice(ref.lastIndexOf('#') + 1))];
  const ids = idsIn(w, h);
  return !!h?.partOf?.some((r) => ids.includes(r.toLowerCase())) || !!w.prs?.some((p) => p.partOf && p.repo.toLowerCase() === repo && p.number === num);
}

/** A full 40-character commit sha, the only form GitHub's expectedHeadOid (`gh pr merge --match-head-commit`) takes (w3021). */
export const FULL_SHA = /^[0-9a-f]{40}$/;

/** w3786: two commit ids name the same commit (either may be short, at least 7 characters). */
export const sameCommit = (a: string | undefined, b: string | undefined): boolean => {
  const x = (a ?? '').trim().toLowerCase();
  const y = (b ?? '').trim().toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
};

/** "PR #283" from "owner/repo#283". */
export const prLabel = (ref: string | undefined) => `PR #${(ref ?? '').split('#').pop()}`;

/** The words a worker is resumed with when its pull request conflicts (w907); also what unblock reads to skip the "read the checks" hint. */
export const conflictText = (ref: string | undefined, base: string) => `${prLabel(ref)} conflicts with ${base} (CI can't run): merge ${base} in, resolve, push, and wait again`;

/** "16:29 UTC" or "10-08 16:29 UTC". */
const utc = (iso: string | undefined, now: number) => {
  if (!iso) return 'a time';
  const day = (t: number) => Math.floor(t / DAY);
  return day(Date.parse(iso)) === day(now) ? `${iso.slice(11, 16)} UTC` : `${iso.slice(5, 10)} ${iso.slice(11, 16)} UTC`;
};

/** What "Blocked on …" names: "w633 finishing", "a portal deploy", "lothdesktop coming back", "CI on PR #12". */
export function blockerName(b: Pick<WorkBlocker, 'kind' | 'ref' | 'on' | 'until' | 'holder' | 'pause'>, now: number = Date.now()): string {
  switch (b.kind) {
    case 'request':
      return `${b.ref} ${b.on === 'report' ? 'reporting' : 'finishing'}`;
    case 'deploy':
      return b.ref === 'machines' ? "the machines' update" : b.ref ? `${b.ref}'s update` : 'a portal deploy';
    case 'machine':
      return b.pause ? `${b.ref} running again (its pause)` : `${b.ref} coming back online`;
    case 'usage':
      return `${b.ref ?? 'a Claude account'}'s usage limit`;
    case 'lock':
      return `${b.ref ?? 'a lock'}${b.holder ? ` (held by ${b.holder})` : ''}`;
    case 'time':
      return utc(b.until, now);
    case 'ci':
      return `CI on ${b.ref}`;
    case 'pr':
      return `PR ${b.ref} merging`;
    case 'steam':
      return 'computers signed in to Steam';
    case 'worker':
      return `worker ${b.ref}'s part`;
    case 'disk':
      return `disk space on ${b.ref ?? 'its machine'}`;
    case 'ffuslot':
      return `an ffu build slot on ${b.ref ?? 'its machine'}`;
    case 'openprs':
      return `fewer open pull requests in ${b.ref ?? 'its repository'}`;
    case 'group':
      return `the start of its group${b.ref ? ` with ${b.ref}` : ''}`;
  }
}

/**
 * The worker that set a gate with its blocked_on tool ("worker <id>"), or whose own wait the blocker watch turned into this
 * merge wait (setBy, w11607); undefined for the dispatcher's and the ledger cleanup's.
 */
export const gateSetter = (g: Pick<WorkBlocker, 'by' | 'setBy'>): string | undefined => /^worker (\S+)$/.exec(g.by)?.[1] ?? g.setBy;

/** w11607: a merge wait the blocker watch set in place of a CI or merge wait, its pull request being another request's to act on (w5845). */
export const isHandedGate = (g: WorkBlocker): boolean => g.kind === 'pr' && g.by === 'blocker watch' && !!gateWaitsOn(g);

/**
 * The gates on `w` that another of its workers set for its own part (w2153), apart from `actor`'s: the setter is still on
 * the request (in sessionIds, not moved off it, not done with its part). A request with several workers (a pair run's
 * legs, w1945) holds each one's wait: one worker's blocked_on, start or move keeps the others'. w2146 on 2026-10-25: the
 * client leg 26258346's blocked_on at 14:22Z replaced the host leg a4d94148's ci gate on #2524, the release pass stopped
 * a4d94148 at 14:23Z as "with another worker now", and #2524 waited 1.5 h for a person; w2137's host leg 6e664be4 did the
 * same to the client leg 6ebd3483's wait on #2511 and #2516 at 12:27Z.
 */
export function othersGates(w: Pick<WorkItem, 'sessionIds' | 'blocked' | 'alsoBlocked' | 'done' | 'movedOff'>, actor?: string): WorkBlocker[] {
  return gatesOf(w).filter((g) => {
    const by = gateSetter(g);
    return !!by && by !== actor && w.sessionIds.includes(by) && !w.done?.[by] && !w.movedOff?.[by];
  });
}

/**
 * Whether a request is with worker `sessionId` (w1094): it is its newest worker, or it set one of the request's open gates.
 * w1049 (PR #1507): 0b5f813d blocked on its own PR's CI while 39772f0c, linked later to the same request, waited on Ben;
 * reading only the newest, the release pass stopped 0b5f813d as "with another worker now", and the CI's end resumed
 * 39772f0c, which did not know the PR was its to merge.
 */
export function isWith(w: Pick<WorkItem, 'sessionIds' | 'links' | 'status' | 'blocked' | 'alsoBlocked'> & Partial<Pick<WorkItem, 'movedOff'>>, sessionId: string): boolean {
  // w2026: a worker not in sessionIds is never its newest worker, so newestFirst's sort runs only for the request's own workers (the
  // release pass asks this of every request for every worker each minute: 9 s of the portal's 37 s stalls on 2026-10-24).
  return (w.sessionIds.includes(sessionId) && latestWorker(w) === sessionId) || (w.status === 'blocked' && !offSince(w, sessionId) && gatesOf(w).some((g) => gateSetter(g) === sessionId));
}

/**
 * A request's newest worker (w1696): the one it was last sent or linked to (WorkItem.links), not the last in sessionIds.
 * Sending a request again to a worker already on it keeps that worker's place in sessionIds (a Set) and only renews its
 * link, so the last in the list can be a worker given a side job long ago: w665 was sent to dc19eb45 on 2026-10-07 for
 * the m5's logs, then to d558ba14 again on 2026-10-21, and the release pass stopped d558ba14 twice as "with another worker
 * now (w665: dc19eb45)". A worker with no link record (given it before w418) is older than any with one; on a tie, the
 * later in sessionIds.
 */
export const latestWorker = (w: Pick<WorkItem, 'sessionIds' | 'links'> & Partial<Pick<WorkItem, 'movedOff'>>): string | undefined => newestFirst(w)[0];

/**
 * w3855: Date.parse of a link's time, kept by its text: the release pass asks every worker's requests for their newest worker
 * each minute, and parsing their link times was a fifth of the pass (restart-lag-bench's CPU profile).
 */
const parsedTimes = new Map<string, number>();
function parsedAt(text: string): number {
  let t = parsedTimes.get(text);
  if (t === undefined) {
    if (parsedTimes.size >= 100_000) parsedTimes.clear();
    parsedTimes.set(text, (t = Date.parse(text)));
  }
  return t;
}

/**
 * w6309 (the w6302 review, R1 and R2): worker `sid` was moved off `w` and not sent or linked to it since. Off its list, or
 * on it again only through a merge (which keeps the mark and brings no link of its own for it): either way it never takes
 * `w` up again (w2079). Every placement and link links its worker, so a worker put on `w` again is not off it.
 */
export function offSince(w: Pick<WorkItem, 'sessionIds' | 'links' | 'movedOff'>, sid: string): boolean {
  const off = w.movedOff?.[sid];
  if (!off) return false;
  return !w.sessionIds.includes(sid) || !(parsedAt(w.links?.[sid]?.at ?? '') >= parsedAt(off));
}

/**
 * w6309: what a worker of request `w` may do, settled here and read by every route (the w6318..w6329 reviews of #1430).
 * A worker moved off `w` that a merge listed again (offSince while listed) is heard, not on it:
 * - heardOn (listed): a person's [answer] or [note] to it still goes (staleResume, w2495), and what it says back is kept
 *   with `w` (itemsOf: Findings, outcome, orchestratorStep, unfiledInReport, intakeMarkers). Its DONE is refused with why.
 * - onRequest (listed and not offSince): it holds `w` (holdsOf, servedBy), is its newest worker (newestFirst, isWith),
 *   is woken for it (gateOwner, deployHeld, resumeAfterDeploy, held check-ins), carries it in a move (movableWorkOf),
 *   uses a worker tool on it (workerRequest), closes it with DONE, and its reports clear `w`'s gates (BlockerWatch
 *   reportedSince, deliveredSince). None of these for a merged-back moved-off worker (w2079).
 * The rule in one line: such a worker is treated as one not listed on `w`, except that it is heard. Every reader that
 * asks who is on `w` reads onRequest; only the resume of a person's words (staleResume, asPutBack, a person's FFBox
 * follow-up relayed to busy workers) and what keeps its reply (itemsOf) read heardOn. Closing (DONE, LEG DONE,
 * SUPERSEDED), starting beside it (workersOn, otherWorkerOn, busyIn), legs, crash facts, gates and their hand-over,
 * grants and read scope, heirs, wakes for builds, intake twins and FFBox, and the Waiting board all read onRequest
 * (the w6331 sweep of every sessionIds reader).
 */
export function heardOn(w: Pick<WorkItem, 'sessionIds'>, sid: string): boolean {
  return w.sessionIds.includes(sid);
}

/** w6309: worker `sid` is on request `w` (see heardOn above): listed, and not off it since a move (offSince). */
export function onRequest(w: Pick<WorkItem, 'sessionIds' | 'links'> & Partial<Pick<WorkItem, 'movedOff'>>, sid: string): boolean {
  return w.sessionIds.includes(sid) && !(w.movedOff && offSince(w as Pick<WorkItem, 'sessionIds' | 'links' | 'movedOff'>, sid));
}

/**
 * A request's workers on it (onRequest), the one it was last sent or linked to first (latestWorker); every "its newest
 * worker" and "its first worker that exists" reads this. w6309 (the w6318 and w6320 reviews): one off it since its move
 * (offSince: a merge listed it again) is left out, so no route picks it, alone on the request or not: the answer
 * (answerNeedsYou), the release pass (isWith), a gate's end (gateOwner), a held deploy (deployHeld), a deploy's step after
 * it (resumeAfterDeploy), the dispatcher's unblock notice.
 */
export function newestFirst(w: Pick<WorkItem, 'sessionIds' | 'links'> & Partial<Pick<WorkItem, 'movedOff'>>): string[] {
  const at = (sid: string) => {
    const t = parsedAt(w.links?.[sid]?.at ?? '');
    return Number.isFinite(t) ? t : -Infinity;
  };
  // A stable sort, oldest first, then reversed: on a tie the later in sessionIds comes first.
  const order = w.sessionIds.map((sid, i) => ({ sid, i, t: at(sid) })).sort((a, b) => a.t - b.t || a.i - b.i).reverse().map((x) => x.sid);
  if (!w.movedOff) return order;
  return order.filter((sid) => onRequest(w as Pick<WorkItem, 'sessionIds' | 'links' | 'movedOff'>, sid));
}

/** Every gate of a request, first the primary `blocked` and then `alsoBlocked` (w754); empty when it has none. */
export function gatesOf(w: Pick<WorkItem, 'blocked' | 'alsoBlocked'>): WorkBlocker[] {
  return w.blocked ? [w.blocked, ...(w.alsoBlocked ?? [])] : [];
}

/** "w727 finishing and PR Final-Factory/FinalFactory#1291 merging": what a request with several gates waits on. */
export function gatesName(gates: readonly WorkBlocker[], now: number = Date.now()): string {
  const names = gates.map((g) => blockerName(g, now));
  return names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** Whether two gates are the same wait (the later one replaces the earlier when a request is blocked again, w754). A lock's holder is part of it; a pr gate's holder (w6446) is not. */
// A CI hold's stand-in (w7945, `ciHold`) is never the same gate as a real wait on the same pull request.
export const sameGate = (a: Pick<WorkBlocker, 'kind' | 'ref' | 'holder' | 'ciHold'>, b: Pick<WorkBlocker, 'kind' | 'ref' | 'holder' | 'ciHold'>) =>
  a.kind === b.kind && (a.ref ?? '').toLowerCase() === (b.ref ?? '').toLowerCase() && (a.kind !== 'lock' || (a.holder ?? '').toLowerCase() === (b.holder ?? '').toLowerCase()) && (a.ciHold ?? '') === (b.ciHold ?? '');

/** The most gates one request may have. */
export const MAX_GATES = 6;

/** What each kind waits on and when it clears, for the tool's description and the docs. */
export const BLOCKER_KIND_HELP: Record<WorkBlockerKind, string> = {
  request: 'another request (ref: its id, "w633"): clears when it closes as done, or with on "report" when it reports its result',
  deploy: "a deploy (ref: a machine id for that machine's daemon update; none for the portal): clears when a different commit runs there",
  machine: 'a machine offline or asleep (ref: its id): clears when it is online',
  usage: "a Claude account's usage limit or pool hold (ref: the vault token's name as the pool shows it, \"vault-lothsahn-1\" or \"vault-lothsahn-1 …EAAA\", or the person whose pool it is, \"lothsahn\"; another account by its email or label; until: when the hold ends, optional, the pool's first reset is filled in): clears when that pool can serve a worker again or at until, whichever comes first, and the request's worker is resumed then (w1126)",
  lock: 'a shared lock or named hold (ref: its name; holder: the request holding it; until: when to look again): clears when the holder closes or reports, at until, or, ref "lab.lock" only, when the nightly lab reports; else by hand',
  time: 'a time (until: ISO): clears when it passes',
  ci: 'CI or checks on a pull request (ref: "owner/repo#123"): clears when no check is still running, or the PR merged or closed',
  pr: 'a pull request MERGING (ref: "owner/repo#123"): clears when it merges; one closed without merging asks the requester. Use it for "wait for #1291 to merge"; ci clears when the checks finish, merged or not',
  steam: 'a pair run that needs Steam (w2459; no ref): fewer computers than its legs are signed in to Steam with different accounts; clears when enough are (FF Factory sets it itself when such a pair is filed or queued)',
  worker: "another worker of the same request (w2476; ref: its session id): clears when it says DONE for its part or stops with a final report (no still-open line); FF Factory sets it from a stopped worker's report that waits on it",
  disk: `free disk space (ref: a machine id; w3338): clears ${DISK_RESUME_MARGIN_GB} GB above its warning line; refused if above it`,
  ffuslot: 'an ffu build slot on its worker\'s computer (w10898; ref: the machine id): clears when one is that worker\'s to take, in line order; only the worker sets it (blocked_on ffu_slot)',
  openprs: 'its repository having fewer open pull requests than placement.openPrLimit (w11690; ref: the repository): clears when there is room for its turn; only FF Factory sets it, on requests no worker has started',
  group: 'the request that leads its group (w11771; ref: that request): one worker starts on them all when it does; set and lifted by group_work and FF Factory only',
};

export interface BlockerFacts {
  now: number;
  /** A request by id. */
  work: (id: string) => WorkItem | undefined;
  /** w11534: why a request `work` does not give may still exist (the other ledger could not be read); undefined when it does not. */
  unread?: (id: string) => string | undefined;
  /** w11590: which portal an id belongs to, as a sentence, when this one does not hand out its number. */
  whose?: (id: string) => string | undefined;
  /** Whether a worker on `w` finished a turn (reported) after `since` (ms); `notCheckIn` (w2446): not one that ended with a check-in pending. */
  reportedSince?: (w: WorkItem, since: number, o?: { notCheckIn?: boolean }) => boolean;
  /**
   * Whether a worker on `w` reported after `since` (ms) with what `waiter` waits for (w1869): its DONE, a `For <waiter>:`
   * line, or a still-open line that waits on `waiter` (server/ledgerRules.ts `reportDelivers`). A progress report
   * (`w1785: still open: the A/B is running`), a reply, or a turn end with no status line is not one (w2426). A pair run's
   * client legs never deliver by themselves: its host leg's `For <waiter>:` line with DONE, or every leg's DONE
   * (`pairDelivers`, w2426).
   */
  deliveredSince?: (w: WorkItem, since: number, waiter?: string) => boolean;
  /** The commit the portal runs now. */
  portalSha?: string;
  /** The commit a machine's daemon runs now, or undefined when unknown. */
  daemonSha?: (machineId: string) => string | undefined;
  /** Whether a machine is online; undefined for a machine this portal does not have. */
  online?: (machineId: string) => boolean | undefined;
  /** w2443: whether a machine is paused from its tray app (a pause gate waits for both online and not paused). */
  paused?: (machineId: string) => boolean;
  /** Whether work waiting on a Claude account's limit may go on; undefined when unknown. `gate` and `waiter` (the blocked request) say whose work it is (w11701). */
  usageClear?: (account: string, gate?: WorkBlocker, waiter?: string) => boolean | undefined;
  /** When the nightly lab last posted its results (ms), if ever. */
  nightlyAt?: number;
  /** A pull request's checks: done (none still running, or it merged or closed) and a line saying how. */
  /** w3786: `head`, the commit the gate waits on, when it names one; the reading's `head` is the commit it is of. */
  /** w10890: `queued`: FF Factory's CI queue holds its run back, so nothing runs and no time limit counts. */
  ci?: (ref: string, head?: string) => { done: boolean; text: string; none?: boolean; head?: string; cancelled?: true; ranLong?: true; queued?: true; said?: string } | undefined;
  /** w10890: why a worker cannot run now (its computer on hold, paused or offline), or undefined when it can. */
  workerAway?: (sessionId: string) => string | undefined;
  /**
   * w7760: GitHub's status page (server/githubStatus.ts): its open Actions or Webhooks incidents, and when this portal last
   * saw one end; undefined when unknown (not read, unreachable), and a ci wait then behaves as without it (fail open).
   */
  github?: { open: GithubIncidentRef[]; resolvedAt?: number };
  /** w907: a pull request's head and mergeability; undefined when it cannot be read. */
  prHealth?: (ref: string) => PrHealth | undefined;
  /** w8065: whose leg of the request a pull request is, for a wait set by worker `waiter` (PrLeg); absent: by the request. */
  prLeg?: (w: WorkItem, waiter: string | undefined, ref: string, h: PrHealth) => PrLeg;
  /** w829: since when (ms) a pull request's checks could not be read, and why; undefined while they can be. */
  ciUnreadable?: (ref: string) => { since: number; why: string; rateLimited?: boolean } | undefined;
  /** A pull request's state (w754, the pr blocker): open, merged, or closed without merging; undefined when unknown. */
  pr?: (ref: string) => { state: 'open' | 'merged' | 'closed'; text: string } | undefined;
  /** w2459: why the fleet cannot hold this pair run that needs Steam (shared/capacity.ts steamPairShort), undefined when it can. */
  steamShort?: (pair: WorkPair) => string | undefined;
  /** w2476: a worker's report when it stopped after `since` (ms) with a final one on `workId` (no still-open line), else undefined. */
  workerEnded?: (sessionId: string, since: number, workId: string) => string | undefined;
  /** w3338: a machine's sandbox volume, its free bytes and its warning line (disk_warn_gb); undefined when unknown. */
  disk?: (machineId: string) => { freeBytes: number; warnGB: number } | undefined;
  /** w10898: whether an ffu build slot on a machine is this worker's to take now (server/ffuSlotWait.ts slotTurn). */
  ffuSlot?: (machineId: string, session: string) => { ready: boolean; why: string; paused?: string };
}

/**
 * open: still waiting, and its blocker is still progressing. clear: it may go (the dispatcher is told to start it).
 * stuck: the blocker stalled or did not clear in time (the request is stalled with this reason). decide: the blocker
 * closed without delivering, so a person must say whether it is still wanted (the request waits on its requester).
 */
export type BlockerVerdict = { state: 'open' | 'clear' | 'stuck' | 'decide'; why: string; incident?: GithubIncidentRef; ended?: true; unread?: true };

/** w7760: a GitHub incident (githubstatus.com) on Actions or Webhooks: its id, name and link. */
export type GithubIncidentRef = { id: string; name: string; url: string };

const STATUS_DONE_WORDS: Partial<Record<WorkItem['status'], string>> = { rejected: 'declined', cancelled: 'cancelled' };

/** Whether a request is closed (done, declined or cancelled): a wait on it has nothing left to wait for. */
export const workClosed = (t: Pick<WorkItem, 'status'>): boolean => t.status === 'done' || t.status === 'rejected' || t.status === 'cancelled';

/**
 * w7433: how a closed request ended, for a worker that waits on it: "w7406 closed as done: <its outcome, cut>", the words a
 * refused blocked_on and the resume of a wait on it carry, so the worker goes on with the result instead of waiting.
 */
export function closedOutcome(t: Pick<WorkItem, 'id' | 'status' | 'outcome'>, max = 600): string {
  const how = t.status === 'done' ? 'closed as done' : `was ${STATUS_DONE_WORDS[t.status] ?? t.status}`;
  const text = (t.outcome ?? '').trim().replace(/\s+/g, ' ');
  const cut = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return `${t.id} ${how}${cut ? `: "${cut}"` : ' (no report recorded)'}`;
}

/** The request a merged one continues as (merges are followed a few steps). */
function follow(id: string, f: BlockerFacts): WorkItem | undefined {
  return followMerged(id, f.work);
}

/**
 * w11534: why the request `id` (or the one it was merged into) cannot be told from one that does not exist: the ledger that
 * may hold it was not read. Undefined when it was found, or every ledger answered that it has none.
 */
export function unreadOf(id: string, f: Pick<BlockerFacts, 'work' | 'unread'>): string | undefined {
  let at = id;
  let t = f.work(at);
  for (let i = 0; i < 5 && t?.status === 'merged' && t.mergedInto; i++) t = f.work((at = t.mergedInto));
  return t ? undefined : f.unread?.(at);
}

/** w6446: `follow` for any lookup of requests by id. */
export function followMerged(id: string, work: (id: string) => WorkItem | undefined): WorkItem | undefined {
  let t = work(id);
  for (let i = 0; i < 5 && t?.status === 'merged' && t.mergedInto; i++) t = work(t.mergedInto);
  return t;
}

/**
 * w6446: the request a gate makes its request wait on: a request gate's ref (done or report), or the request a w5845
 * merge wait was handed to (Orchestrators.handPrGate: its holder, or "(wN works on it, w5845)" in its words for one set
 * before the holder was kept). Undefined for every other gate.
 */
export function gateWaitsOn(g: WorkBlocker): string | undefined {
  if (g.kind === 'request') return g.ref;
  if (g.kind === 'pr' && g.by === 'blocker watch') return g.holder ?? /\((w\d+) works on it, w5845\)/i.exec(g.what)?.[1];
  return undefined;
}

/**
 * w6446: request `w` reviews pull request `ref` (owned by `owner`): its title or brief says review, re-review or independent
 * check of that PR (its number within the same sentence), or its title says review and it is related to the owner. A
 * reviewer reads the PR and reports; the PR merges only after it, so it never waits for that merge (w5845 would deadlock it:
 * w6090 re-reviewing ff-factory #1366 and w6102 reviewing #1368 each waited a day for the PR they review to merge). A
 * request that owns the PR, or whose words say it addresses or fixes a review, is not a reviewer.
 */
export function reviewsPr(w: Pick<WorkItem, 'id' | 'title' | 'brief' | 'relatedIds'>, ref: string, owner?: Pick<WorkItem, 'id'>): boolean {
  const m = CI_REF.exec(ref);
  if (!m) return false;
  const text = `${w.title ?? ''}\n${w.brief ?? ''}`;
  if (/\b(?:address|fix|apply|answer|act on)\w*\s+(?:the\s+|its\s+|a\s+)?(?:re-?review|review|independent check)/i.test(text)) return false;
  const REVIEW = String.raw`(?:re-?review|review|independent(?:ly)? check)`;
  const n = m[2];
  const named = new RegExp(String.raw`\b${REVIEW}\w*\b[^\n.]{0,100}?(?:#|/pull/)${n}\b|(?:#|/pull/)${n}\b[^\n.]{0,40}?\b${REVIEW}`, 'i').test(text);
  const related = !!owner && owner.id.toLowerCase() !== w.id.toLowerCase() && (w.relatedIds ?? []).some((r) => r.toLowerCase() === owner.id.toLowerCase()) && new RegExp(String.raw`\b${REVIEW}`, 'i').test(w.title ?? '');
  return named || related;
}

const firstLine = (s: string | undefined) => (s ?? '').split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 160) ?? '';

/**
 * w11654: whether a lock gate is on the nightly lab itself ("lab.lock", "the nightly lab", "nightly-report"): its whole name
 * is made of the nightly's own words. A hold that only mentions it ("not-before-nightly-fix") is a hold of its own. On
 * 2026-12-27 the nightly's report cleared every lock gate, among them holds that waited on lothsahn's go.
 */
export function onNightly(b: Pick<WorkBlocker, 'kind' | 'ref'>): boolean {
  if (b.kind !== 'lock') return false;
  const words = (b.ref ?? '').toLowerCase().replace(/['\u2019]s\b/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  const own = new Set(['the', 'next', 'nightly', 'lab', 'lock', 'e2e', 'run', 'report', 'results']);
  return words.every((w) => own.has(w)) && (words.includes('nightly') || (words.includes('lab') && words.includes('lock')));
}

/**
 * w11654: whether nothing FF Factory can check ends this gate, so the requester's orchestrator, the dispatcher or a person
 * must: a named hold with no holder and no time, not on the nightly, or a time gate whose time cannot be read. list_work
 * shows it as waiting on them (shared/workState.ts blockedLive).
 */
export function clearedByHand(b: Pick<WorkBlocker, 'kind' | 'ref' | 'holder' | 'until'>): boolean {
  const timed = Number.isFinite(Date.parse(b.until ?? ''));
  return b.kind === 'time' ? !timed : b.kind === 'lock' && !b.holder && !timed && !onNightly(b);
}

/** Whether a blocker has cleared, is still open, or is stuck, and why. `waiter`: the request it blocks. */
export function blockerVerdict(b: WorkBlocker, f: BlockerFacts, waiter?: string): BlockerVerdict {
  const at = Date.parse(b.at) || f.now;
  const age = f.now - at;
  const since = (h: number) => (h < 2 * DAY ? `${Math.round(h / HOUR)} h` : `${Math.round(h / DAY)} days`);
  const late = (open: string): BlockerVerdict => {
    const max = BLOCKER_STUCK_MS[b.kind];
    return max !== undefined && age >= max ? { state: 'stuck', why: `${open} for ${since(age)} (a ${b.kind} blocker is looked at after ${since(max)})` } : { state: 'open', why: open };
  };
  switch (b.kind) {
    case 'request': {
      const t = b.ref ? follow(b.ref, f) : undefined;
      // w11534: a ledger that did not answer says nothing about the request: the wait stands and is looked at again.
      const unread = !t && b.ref ? unreadOf(b.ref, f) : undefined;
      if (unread) return { state: 'open', why: `${b.ref}: ${unread}`, unread: true };
      if (!t) return { state: 'stuck', why: `${b.ref ?? 'the request it waits on'} is not in the ledger${f.unread ? ' (both ledgers were read)' : ''}` };
      const name = t.id === b.ref ? t.id : `${b.ref} (merged into ${t.id})`;
      // w2610: merged into the request it blocks (w2607 Blocked on w2608, its own copy): a wait on itself, gone.
      if (waiter && t.id.toLowerCase() === waiter.toLowerCase()) return { state: 'clear', why: `${b.ref} was merged into ${waiter} itself, so nothing is left to wait for (w2610)` };
      if (t.status === 'done') {
        if (t.pair && pairDidNotRun(t)) return { state: 'clear', why: `${name} closed without running the check (nothing was compared; w11350)${t.outcome ? `: ${firstLine(t.outcome)}` : ''}` };
        return { state: 'clear', why: `${name} closed as done${t.outcome ? `: ${firstLine(t.outcome)}` : ''}` };
      }
      if (STATUS_DONE_WORDS[t.status]) return { state: 'decide', why: `${name} was ${STATUS_DONE_WORDS[t.status]} without delivering ${b.what}${t.outcome ? ` (${firstLine(t.outcome)})` : ''}` };
      if (t.status === 'stalled') return { state: 'stuck', why: `${name}, which it waits on, stalled${t.stalled ? `: ${firstLine(t.stalled.reason)}` : ''}` };
      if (b.on === 'report' && f.deliveredSince?.(t, at, waiter)) return { state: 'clear', why: `${name}'s worker reported (${b.what})` };
      // w2377: a timed leg's turn wakes the request that filed it only with a result for it (deliveredSince above: a
      // "For <waiter>:" line, DONE, or a wait on it, w2357), or once the leg itself is Blocked after that request's gate: a
      // turn that says only that its bench ticket is still queued, or "understood", leaves it Blocked (w2335 woke four times
      // so on 2026-10-27; before, any turn of the leg cleared it).
      // w2610: only a leg Blocked on the waiter itself (it needs a commit or an answer from it) wakes it; a leg Blocked on anything
      // else (a copy of itself, a time, a person) leaves the waiter Blocked, which clears on the leg's real report or done:
      // w2597 was woken three times on 2026-10-30 by w2607 Blocked on its own copies, and blocked again each time.
      const onWaiter = (g: WorkBlocker) => (g.kind === 'request' || g.kind === 'lock') && [g.ref, g.holder].some((r) => r && follow(r, f)?.id.toLowerCase() === waiter?.toLowerCase());
      if (b.on === 'report' && waiter && t.timedLeg?.for?.toLowerCase() === waiter.toLowerCase() && t.status === 'blocked' && gatesOf(t).some((g) => (Date.parse(g.at) || 0) > at && onWaiter(g)))
        return { state: 'clear', why: `${name}, its timed leg, is itself Blocked on ${waiter} (${gatesOf(t).filter(onWaiter).map((g) => g.what ?? g.ref ?? g.kind).join('; ')}): read its report` };
      if (b.on === 'report' && f.reportedSince?.(t, at)) return { state: 'open', why: `${name}'s worker reported progress only, not yet ${b.what}` };
      return { state: 'open', why: `${name} is ${t.status === 'blocked' ? 'itself blocked' : t.status}` };
    }
    case 'deploy': {
      const sameCommit = (a: string, c: string) => { const n = Math.min(a.length, c.length); return n >= 7 && a.slice(0, n).toLowerCase() === c.slice(0, n).toLowerCase(); };
      const now = b.ref ? f.daemonSha?.(b.ref) : f.portalSha;
      const where = b.ref ? `${b.ref}'s daemon` : 'the portal';
      if (now && b.sha && now !== b.sha) return { state: 'clear', why: `${where} runs ${now.slice(0, 12)} now (${b.sha.slice(0, 12)} when it was blocked)` };
      // w4672: a machine's gate set with no commit to start from (it was offline, before the portal kept the last one) clears
      // once its daemon runs the portal's own commit: w4672's gate on LothLaptop stayed Blocked after it updated twice.
      if (now && !b.sha && b.ref && f.portalSha && sameCommit(now, f.portalSha)) return { state: 'clear', why: `${where} runs ${now.slice(0, 12)} now, the portal's own commit` };
      return late(`${where} still runs ${(now ?? b.sha ?? 'an unknown commit').slice(0, 12)}`);
    }
    case 'machine': {
      const on = b.ref ? f.online?.(b.ref) : undefined;
      if (on === true && b.pause && b.ref && f.paused?.(b.ref)) return late(`${b.ref} is still paused from its tray app`);
      if (on === true) return { state: 'clear', why: b.pause ? `${b.ref} is online and runs again` : `${b.ref} is online` };
      if (on === undefined && f.online) return { state: 'stuck', why: `${b.ref ?? 'its machine'} is not a machine of this portal` };
      return late(`${b.ref} is offline`);
    }
    case 'disk': {
      // w3338: clears above the warning line plus a margin, read against the pool's line (Machines.diskRoom), never while
      // the machine is away or its free space unknown (a resumed worker could not start there anyway).
      if (b.ref && f.online?.(b.ref) === false) return late(`${b.ref} is offline`);
      const d = b.ref ? f.disk?.(b.ref) : undefined;
      if (!d) return late(`${b.ref ?? 'its machine'}'s free disk space is not known yet`);
      const free = d.freeBytes / 1024 ** 3;
      const need = d.warnGB + DISK_RESUME_MARGIN_GB;
      const above = diskAboveLine(b.ref ?? 'its machine', d);
      if (above) return { state: 'clear', why: above };
      return late(`${b.ref} has ${free.toFixed(0)} GB free, under ${need} GB (its warning line ${d.warnGB} GB + ${DISK_RESUME_MARGIN_GB})`);
    }
    case 'ffuslot': {
      if (b.ref && f.online?.(b.ref) === false) return late(`${b.ref} is offline`);
      if (b.ref && f.paused?.(b.ref)) return late(`${b.ref} is paused from its tray app`);
      const setter = gateSetter(b);
      const turn = b.ref && setter ? f.ffuSlot?.(b.ref, setter) : undefined;
      if (!turn) return late(`whether an ffu build slot on ${b.ref ?? 'its machine'} is free is not known yet`);
      if (turn.ready) return { state: 'clear', why: turn.why };
      // w11596: time in a line that was kept and handed out nothing (heldUntil) is not the slot's lateness; two days in all is.
      const waited = f.now - Math.max(at, Date.parse(b.heldUntil ?? '') || 0);
      return waited < DAY && age < 2 * DAY ? { state: 'open', why: turn.why } : late(turn.why);
    }
    case 'usage': {
      // w1126: whichever comes first, the pool having room again (each usage poll moves it) or the hold's own end (`until`,
      // the pool's first reset when it was blocked): a reading that lags its reset does not keep the work waiting.
      if (b.ref && f.usageClear?.(b.ref, b, waiter) === true) return { state: 'clear', why: `an account it may use has room (it waited on ${b.ref}'s usage limit)` };
      if (b.until && f.now >= Date.parse(b.until)) return { state: 'clear', why: `the hold on ${b.ref ?? 'the account'} ended at ${utc(b.until, f.now)}` };
      return late(`${b.ref ?? 'the account'} is still at its limit${b.until ? ` (until ${utc(b.until, f.now)})` : ''}`);
    }
    case 'lock': {
      const h = b.holder ? follow(b.holder, f) : undefined;
      if (h && !['new', 'question', 'queued', 'blocked', 'active'].includes(h.status)) return { state: 'clear', why: `${h.id}, which held ${b.ref ?? 'it'}, is ${h.status}` };
      // w2446: a turn the holder ended with a check-in pending (its timed run still holds the lock) is no report that it let go
      if (h && f.reportedSince?.(h, at, { notCheckIn: true })) return { state: 'clear', why: `${h.id}, which held ${b.ref ?? 'it'}, reported` };
      // w11654: only a wait on the nightly itself; any other lock is a hold somebody named, which its report says nothing about.
      if (onNightly(b) && f.nightlyAt && f.nightlyAt > at) return { state: 'clear', why: `the nightly lab reported since (${new Date(f.nightlyAt).toISOString().slice(0, 16).replace('T', ' ')} UTC)` };
      if (b.until && f.now >= Date.parse(b.until)) return { state: 'clear', why: `time to look again at ${b.ref ?? 'the lock'} (${utc(b.until, f.now)})` };
      // w11654: a hold only somebody can clear stays until they do, and one with a time ahead until that time: neither is stuck.
      if (clearedByHand(b)) return { state: 'open', why: `${b.ref ?? 'the hold'} stays until somebody clears it` };
      if (b.until && Number.isFinite(Date.parse(b.until))) return { state: 'open', why: `${b.ref ?? 'the lock'} is held${h ? ` by ${h.id}` : ''} until ${utc(b.until, f.now)}` };
      return late(`${b.ref ?? 'the lock'} is held${h ? ` by ${h.id}` : ''}`);
    }
    case 'time': {
      const t = Date.parse(b.until ?? '');
      // w11654: a time that cannot be read is no time that passed: it waits for somebody (clearedByHand).
      if (!Number.isFinite(t)) return { state: 'open', why: 'it has no time that can be read, so it stays until somebody clears it' };
      if (f.now >= t) return { state: 'clear', why: `it is past ${utc(b.until, f.now)}` };
      return { state: 'open', why: `until ${utc(b.until, f.now)}` };
    }
    case 'ci': {
      const read = b.ref ? f.ci?.(b.ref, b.head) : undefined;
      // w10890: the time our own queue held its run back is not the run's: the 6 h limit counts from its admission.
      const heldUntil = Date.parse(b.heldUntil ?? '') || 0;
      const sinceAdmitted = f.now - Math.max(at, heldUntil);
      // w10890: merge on green needs no worker, and one whose computer is on hold, paused or offline cannot look at a slow or
      // unread CI: the wait stays (in the queue, merged on green), and is given to the worker once its computer is back.
      const away = b.mergeOnGreen ? f.workerAway?.(b.mergeOnGreen.session) : undefined;
      // w3786: with a head, only a reading of that commit counts: w3681's wait at fa33b83 on ffu#500 was cleared three
      // times in 90 s by a reading of the old head 3514881 ("3 of 4 workflow runs failed") while its own runs were queued.
      const stale = !!b.head && !!read?.head && !sameCommit(read.head, b.head);
      const c = stale ? { done: false, text: `CI on ${b.ref} at ${b.head!.slice(0, 7)} is not read yet (the last reading is of ${read!.head!.slice(0, 7)})` } : read;
      // w7945: cancelled runs on a pull request that conflicts with its base: the conflict is the news (a re-run cannot help;
      // a merge of the base and a push can), with or without a hold.
      const hc = b.ref ? f.prHealth?.(b.ref) : undefined;
      if (c?.done && c.cancelled && hc?.state === 'open' && hc.conflict) return { state: 'clear', why: conflictText(b.ref, hc.conflict.base) };
      // w7945: a wait a repo-wide CI hold gave back waits CI_RERUN_WAIT_MS for its cancelled runs to be re-run, then wakes its
      // worker to re-run them once; any other finish (a re-run's, green or red) wakes it as ever, told of the hold.
      if (c?.done && b.afterHold) {
        const after = f.now - (Date.parse(b.afterHold.at) || at);
        // A cancel after a job ran long on a runner may be a time-limit hang (the owner's re-run hung): it is not waited out.
        if (c.cancelled && c.ranLong) return { state: 'clear', why: `${c.text} (${b.afterHold.text}). If its log says it hit its time limit, it hung, and that is yours to fix; otherwise re-run its cancelled runs once (if one still shows in progress, wait for it to end first: gh run watch <run>) and block on its CI again` };
        if (c.cancelled && after < CI_RERUN_WAIT_MS) return { state: 'open', why: `${b.afterHold.text}; waiting for ${prLabel(b.ref)}'s cancelled runs to be re-run (its worker is woken to re-run them once if none starts by ${utc(new Date((Date.parse(b.afterHold.at) || at) + CI_RERUN_WAIT_MS).toISOString(), f.now)})` };
        if (c.cancelled) return { state: 'clear', why: `${b.afterHold.text}. ${c.text}, and no run of it started in the ${CI_RERUN_WAIT_MS / 60_000} min since the hold gave this wait back: re-run its cancelled runs once (gh run list --commit <head>, then gh run rerun <run>; if one still shows in progress, wait for it to end first: gh run watch <run>), then block on its CI again. A job that hit its time limit reads cancelled too: if its log says so, it hung, and that is yours to fix first` };
        return { state: 'clear', why: `${c.text} (${b.afterHold.text})${c.said ?? ''}` };
      }
      if (c?.done) return { state: 'clear', why: `${c.text}${c.said ?? ''}` };
      // w10890: held back in FF Factory's own CI queue: no run exists to be late or missing, however long it waits there
      // (nine ffu pull requests lost their place on 2026-12-23, their 6 h spent in the queue and their workers on hold).
      if (c?.queued) return { state: 'open', why: c.text };
      // w829: checks FF Factory cannot read do not hold the request in silence: after CI_UNREADABLE_MS its worker looks.
      // The clock starts at the later of the first failed read and this block, so a request blocked again on the same
      // unreadable CI waits its own CI_UNREADABLE_MS (no clear-and-block-again loop every minute).
      // w907: a pull request that conflicts with its base gets no CI (w890's #283 waited an hour for checks that could
      // not start), nor one whose head has had no run for CI_NO_RUN_MS (a push that never reached it): the worker looks.
      const h = b.ref ? f.prHealth?.(b.ref) : undefined;
      if (h?.state === 'open' && h.conflict && (!c || c.none)) return { state: 'clear', why: conflictText(b.ref, h.conflict.base) };
      // w3786: the head waited on was pushed no earlier than the wait was set when the pull request still reads another head.
      const pushedAt = h?.headSeenAt === undefined ? undefined : b.head && !sameCommit(h.head, b.head) ? at : h.headSeenAt;
      if (h?.state === 'open' && c?.none && pushedAt !== undefined && f.now - pushedAt >= CI_NO_RUN_MS) {
        // w7760: GitHub's own incident on Actions or Webhooks explains the missing run: the wait holds while it is open, and
        // for CI_NO_RUN_MS after it ends; a run that appears meanwhile is waited on as ever. Unknown status: as before. The
        // hold ends at the ci gate's own limit (BLOCKER_STUCK_MS.ci, 6 h), so a long incident still wakes it; counted from the
        // earlier of the push as seen and the gate's own time (kept in the ledger), so a portal restart does not reset it.
        const inc = f.github?.open[0];
        const sha = (b.head ?? h.head ?? '').slice(0, 7);
        const capped = f.now - Math.max(Math.min(pushedAt, at), heldUntil) >= BLOCKER_STUCK_MS.ci!;
        if (inc && !capped) return { state: 'open', why: `waiting on GitHub incident "${inc.name}" (${inc.url}): no CI run for ${prLabel(b.ref)}'s head ${sha} yet; held until a run appears or ${CI_NO_RUN_MS / 60_000} min after it ends`, incident: inc };
        const ended = f.github?.resolvedAt;
        if (ended !== undefined && ended > pushedAt && f.now - ended < CI_NO_RUN_MS && !capped) return { state: 'open', why: `GitHub's Actions/Webhooks incident ended at ${utc(new Date(ended).toISOString(), f.now)}; with still no CI run for ${prLabel(b.ref)}'s head ${sha} ${CI_NO_RUN_MS / 60_000} min after that, its worker is woken`, ended: true };
        return { state: 'clear', why: `no CI run exists for ${prLabel(b.ref)}'s head ${(b.head ?? h.head ?? '').slice(0, 7)} ${Math.round((f.now - pushedAt) / 60_000)} min after it was pushed (${c.text}): check that your push reached it (gh pr view ${b.ref?.split('#')[1]} --json headRefOid), push, and wait again` };
      }
      const u = !c && b.ref ? f.ciUnreadable?.(b.ref) : undefined;
      // w3758: a read GitHub's rate limit refused says nothing about the checks: the wait holds (paused) until the limit
      // refills and a read answers, never cleared (ffu#518 at 23:39Z and FinalFactory#3469 and #3470 at 00:00Z on 2026-11-09
      // were cleared after 16 minutes of rate-limited reads, waking their workers to CI that was still running).
      if (u?.rateLimited) return { state: 'open', why: `paused: GitHub's rate limit refuses reads of CI on ${b.ref} (${u.why}); FF Factory reads it again when the limit refills` };
      const unreadableFor = u ? f.now - Math.max(u.since, at) : 0;
      if (u && unreadableFor >= CI_UNREADABLE_MS && away) return { state: 'open', why: `FF Factory could not read CI on ${b.ref} for ${Math.round(unreadableFor / 60_000)} min (${u.why}); it keeps trying, and merges it on green, while its worker cannot run (${away})` };
      if (u && unreadableFor >= CI_UNREADABLE_MS) return { state: 'clear', why: `FF Factory could not read CI on ${b.ref} for ${Math.round(unreadableFor / 60_000)} min (${u.why}), so its worker checks CI itself` };
      // w1094: a run hung past its limit wakes the worker that waits on it (it looks for itself), never a silent stall.
      const open = c?.text ?? `CI on ${b.ref} is running`;
      if (sinceAdmitted < BLOCKER_STUCK_MS.ci!) return { state: 'open', why: open };
      if (away) return { state: 'open', why: `${open} for ${since(sinceAdmitted)}; its worker looks at it once it can run (${away}), and FF Factory merges it if it passes first` };
      return { state: 'clear', why: `${open} for ${since(sinceAdmitted)}: CI has not finished in ${since(BLOCKER_STUCK_MS.ci!)}, so its worker looks at it itself` };
    }
    case 'pr': {
      const p = b.ref ? f.pr?.(b.ref) : undefined;
      // w7945: a gate a repo-wide CI hold set never clears by itself: the hold's clearing (every PR merged or closed, lifted,
      // lapsed) gives back the CI wait it set aside, staggered (Orchestrators.ciHoldsPass).
      if (b.ciHold) return { state: 'open', why: `${p?.text ?? `PR ${b.ref} is open`} (CI hold ${b.ciHold})` };
      if (p?.state === 'merged') return { state: 'clear', why: p.text };
      if (p?.state === 'closed') return { state: 'decide', why: `${p.text} without delivering ${b.what}` };
      // w907: a PR its own worker waits on cannot merge while it conflicts: the worker is woken to merge the base in.
      // w3572: only when the waiting request owns it; one that waits for another request's PR stays Blocked until it
      // merges or closes (its owner is told once, BlockerWatch.tellPrConflicts).
      const h = b.ref && b.by.startsWith('worker ') ? f.prHealth?.(b.ref) : undefined;
      if (h?.state === 'open' && h.conflict && ownsPr(waiter ? f.work(waiter) : undefined, b.ref, h)) return { state: 'clear', why: conflictText(b.ref, h.conflict.base) };
      // w8060: a wait on the waiting request's own pull request merging (set before blocked_on refused one) waits on nothing
      // but its own worker: it clears, so a compound gate whose other parts cleared resumes that worker (gatesCleared).
      // w8065: leg B of a fan-out waiting on leg A's pull request is a real wait: by the setter's leg, not the request.
      const ww = waiter ? f.work(waiter) : undefined;
      const setter = b.setBy ? undefined : gateSetter(b);
      if (h?.state === 'open' && ownPrMergeBy(ww, b.ref, h, ww && b.ref ? f.prLeg?.(ww, setter, b.ref, h) : undefined))
        return { state: 'clear', why: `${b.ref} is ${waiter}'s own pull request, which nothing merges but its worker (w8060): wait on its CI (ci:${b.ref}) and merge it yourself on green` };
      return late(p?.text ?? `PR ${b.ref} is open`);
    }
    case 'openprs':
    case 'group':
      return { state: 'open', why: b.what };
    case 'steam': {
      // w2459: clears once enough computers are signed in to different Steam accounts for the pair run (busy or offline
      // ones count: what is left is capacity, and the request goes back to the dispatcher to queue or start).
      const t = waiter ? f.work(waiter) : undefined;
      if (!t?.pair?.steam) return { state: 'clear', why: `${waiter ?? 'it'} is no pair run that needs Steam` };
      const short = f.steamShort?.(t.pair);
      if (short === undefined && f.steamShort) return { state: 'clear', why: 'enough computers are signed in to different Steam accounts' };
      return late(short ?? 'this portal does not know the computers\' Steam clients');
    }
    case 'worker': {
      // w2476: another worker of the same request: its DONE for its part, a final report, or its leaving the request clears it.
      const t = waiter ? f.work(waiter) : undefined;
      const sid = b.ref ?? '';
      if (!t) return { state: 'clear', why: `${waiter ?? 'the request'} is not in the ledger` };
      const done = t.done?.[sid];
      if (done && (Date.parse(done.at) || 0) > at) return { state: 'clear', why: `worker ${sid} said DONE for its part${done.report ? `: ${firstLine(done.report)}` : ''}` };
      if (!t.sessionIds.includes(sid) || t.movedOff?.[sid]) return { state: 'clear', why: `worker ${sid} is no longer on ${t.id}` };
      const ended = f.workerEnded?.(sid, at, t.id);
      if (ended !== undefined) return { state: 'clear', why: `worker ${sid} stopped with its final report${ended ? `: ${firstLine(ended)}` : ''}` };
      return late(`worker ${sid} is still on its part`);
    }
  }
}

/**
 * The worker of `w` that these gates' end resumes (w1094, Orchestrators.gateOwner): the worker that set one, when it still
 * exists; else, for a CI, deploy or usage gate, a merge wait that replaced one (w11607) or one a worker set, its newest that exists, with `gone` naming the setter it
 * stands in for. Undefined: the dispatcher starts the request.
 */
export function gateOwnerOf(w: WorkItem, gates: readonly WorkBlocker[], has: (sid: string) => boolean): { sid: string; gone?: string } | undefined {
  const exists = (sid: string) => has(sid) && onRequest(w, sid);
  const setters = [...new Set(gates.map(gateSetter).filter((x): x is string => !!x))];
  const setter = setters.find(exists);
  if (setter) return { sid: setter };
  // w1126: a usage hold stopped a worker that has work in hand (w1116..w1124 waited two hours for someone to message them):
  // its end resumes that worker as CI's and a deploy's do; with none, the dispatcher starts the request.
  if (!setters.length && !gates.some((g) => g.kind === 'ci' || g.kind === 'deploy' || g.kind === 'usage' || isHandedGate(g))) return undefined;
  const sid = newestFirst(w).find(exists);
  return sid ? { sid, ...(setters.length ? { gone: setters[0] } : {}) } : undefined;
}

/**
 * w10691: another request whose recorded wait brings back a worker that also holds `w`: its gates clear and resume that worker,
 * for all it holds (ee8bc742 waited on w10248's CI on 2026-12-23 while w9035 and w9673, its others, read Stalled and eleven
 * requests behind them were said to wait forever). Read from there, never copied, so the worker is woken once. Not a wait that
 * leads back to `w` itself: that one never clears.
 */
export function waitElsewhere(w: WorkItem, work: Iterable<WorkItem>, has: (sid: string) => boolean, lookup?: (id: string) => WorkItem | undefined): WorkItem | undefined {
  const all = [...work];
  const mine = w.sessionIds.filter((sid) => has(sid) && onRequest(w, sid) && !w.done?.[sid]);
  if (!mine.length) return undefined;
  let byId: Map<string, WorkItem> | undefined;
  const getById = lookup ?? ((id: string) => (byId ??= new Map(all.map((x) => [x.id.toLowerCase(), x]))).get(id.toLowerCase()));
  const leadsBack = (from: WorkItem) => {
    const seen = new Set<string>();
    const next = [from];
    for (let x = next.pop(); x; x = next.pop()) {
      if (x.status !== 'blocked') continue;
      for (const g of gatesOf(x)) {
        const to = gateWaitsOn(g);
        const t = to ? followMerged(to, getById) : undefined;
        if (!t || seen.has(t.id)) continue;
        if (t.id === w.id) return true;
        seen.add(t.id);
        next.push(t);
      }
    }
    return false;
  };
  return all.find((x) => {
    if (x.id === w.id || x.status !== 'blocked' || !x.blocked) return false;
    const owner = gateOwnerOf(x, gatesOf(x), has);
    return !!owner && mine.includes(owner.sid) && !leadsBack(x);
  });
}

/** A pull request as a ci or pr blocker names it: "owner/repo#123". */
export const CI_REF = /^([\w.-]+\/[\w.-]+)#(\d+)$/;

/**
 * Wait cycles among open requests (w2357): each a list of ids where every one waits on the next, and the last on the
 * first. A wait is a Blocked request's `request` gate, or, through `saysWaitsOn`, the request another open request's idle
 * worker last said it waits on (the ledger's derived "Blocked on", shared/workState.ts requestWaitOf). w2335 was Blocked on
 * its timed leg w2338's report while w2338's worker wrote "w2338: still open: waiting for w2335's worker … to send its fix
 * commit": no blocker in such a cycle clears by itself, so the blocker watch resumes one side (cycleBreak). Each cycle
 * once, from its smallest id.
 */
export function waitCycles(work: Iterable<WorkItem>, saysWaitsOn?: (w: WorkItem) => string | undefined): string[][] {
  const edges = new Map<string, string[]>();
  const all = [...work];
  const byKey = new Map(all.map((w) => [w.id.toLowerCase(), w]));
  // w6446: a wait on a merged request is a wait on the one it merged into (w6077 waited on w6105, merged into w6090).
  const to = (id: string) => followMerged(id, (x) => byKey.get(x.toLowerCase()))?.id.toLowerCase() ?? id.toLowerCase();
  for (const w of all) {
    const id = w.id.toLowerCase();
    if (w.status === 'blocked') {
      // w6446: a w5845 wait for a PR to merge waits on the request that works on it (its holder).
      const next = [...new Set(gatesOf(w).map(gateWaitsOn).filter((x): x is string => !!x).map(to))].filter((x) => x !== id);
      if (next.length) edges.set(id, next);
    } else if (w.status === 'active') {
      const said = saysWaitsOn?.(w);
      const next = said ? to(said) : undefined;
      if (next && next !== id) edges.set(id, [next]);
    }
  }
  // w2405: a gate whose words say the request it waits on "needs nothing from" it rules out a wait back read from that
  // request's worker's words (w2396 Blocked on "w2401's report …; it needs nothing from w2396"): no cycle through it.
  for (const w of all) {
    if (w.status !== 'blocked') continue;
    const id = w.id.toLowerCase();
    for (const g of gatesOf(w)) {
      const to = g.kind === 'request' ? g.ref?.toLowerCase() : undefined;
      const back = to ? all.find((x) => x.id.toLowerCase() === to) : undefined;
      if (back?.status === 'active' && edges.get(to!)?.includes(id) && new RegExp(`\\bneeds? nothing from ${id}\\b`, 'i').test(g.what ?? '')) edges.delete(to!);
    }
  }
  const out = new Map<string, string[]>();
  const walk = (path: string[]) => {
    for (const next of edges.get(path[path.length - 1]) ?? []) {
      const i = path.indexOf(next);
      if (i >= 0) {
        const c = path.slice(i);
        const start = c.indexOf([...c].sort(byId)[0]);
        const key = [...c.slice(start), ...c.slice(0, start)];
        out.set(key.join('>'), key);
      } else if (path.length < 20) walk([...path, next]);
    }
  };
  for (const id of edges.keys()) walk([id]);
  return [...out.values()];
}

const byId = (a: string, b: string) => (Number(a.slice(1)) || 0) - (Number(b.slice(1)) || 0) || a.localeCompare(b);

/**
 * Which side of a wait cycle to resume (w2357), and its gate on the next one: the side that can act, among the Blocked
 * ones (a side that only said it waits has no gate to clear; its worker is idle, and is resumed by the other side's
 * report). First one whose next has reported since it was blocked (it has news: a timed leg's "before" side, what it
 * asks for); then the request a timed leg in the cycle was filed for (it holds the commit the leg needs); then the one
 * blocked longest.
 */
export function cycleBreak(cycle: readonly string[], f: Pick<BlockerFacts, 'work' | 'reportedSince' | 'deliveredSince'>): { id: string; gate: WorkBlocker; why: string } | undefined {
  const to = (id: string) => followMerged(id, f.work)?.id.toLowerCase() ?? id.toLowerCase();
  const sides = cycle
    .map((id, i) => {
      const w = f.work(id);
      const next = cycle[(i + 1) % cycle.length];
      const gates = w?.status === 'blocked' ? gatesOf(w).filter((g) => { const x = gateWaitsOn(g); return !!x && to(x) === next; }) : [];
      // w6446: the w5845 merge wait first: it is the one FF Factory set, not the worker.
      const gate = gates.find((g) => g.kind === 'pr') ?? gates[0];
      return w && gate ? { w, gate, next: f.work(next) } : undefined;
    })
    .filter((s): s is { w: WorkItem; gate: WorkBlocker; next: WorkItem | undefined } => !!s);
  if (!sides.length) return undefined;
  const loop = [...cycle, cycle[0]].join(' -> ');
  // w6446: a wait the blocker watch set for a PR to merge (w5845) because another request works on it, while that request
  // waits on this one: the PR merges only after this one acts (a review it waits on), so the merge wait goes. w6102, the
  // review of ff-factory #1368, waited for #1368 to merge while its author w6085 waited on w6102's report, for a day.
  const handed = sides.find((s) => s.gate.kind === 'pr');
  if (handed) return { id: handed.w.id, gate: handed.gate, why: `a wait cycle (${loop}): ${handed.w.id} was set to wait for ${handed.gate.ref} to merge because ${handed.next?.id ?? gateWaitsOn(handed.gate)} works on it (w5845), but that request waits on ${handed.w.id} in turn, so the merge wait is dropped and ${handed.w.id} goes on (w6446)` };
  // w2464: a pair run's news is its delivered result (its host leg's "For <waiter>:" line), never a leg's progress line.
  const since = (s: { gate: WorkBlocker }) => Date.parse(s.gate.at) || 0;
  const news = sides.find((s) => s.next && (s.next.pair ? f.deliveredSince?.(s.next, since(s), s.w.id) : f.reportedSince?.(s.next, since(s))));
  if (news) return { id: news.w.id, gate: news.gate, why: `a wait cycle (${loop}): ${news.next!.id}'s worker reported since ${news.w.id} was blocked on it, and waits on ${news.w.id} in turn, so ${news.w.id} acts on that report` };
  const parent = sides.find((s) => cycle.some((id) => f.work(id)?.timedLeg?.for === s.w.id));
  if (parent) return { id: parent.w.id, gate: parent.gate, why: `a wait cycle (${loop}): ${parent.w.id} filed the timed leg in it, and holds what the leg waits for` };
  const oldest = [...sides].sort((a, b) => (Date.parse(a.gate.at) || 0) - (Date.parse(b.gate.at) || 0))[0];
  return { id: oldest.w.id, gate: oldest.gate, why: `a wait cycle (${loop}): nothing in it can clear by itself, so ${oldest.w.id}, blocked longest, looks again` };
}

/** "owner/repo#123" from that, or from a github.com pull request link; undefined for anything else (a bare "#123" has no repo). */
export function prRefOf(text: string): string | undefined {
  const t = text.trim();
  if (CI_REF.test(t)) return t;
  const m = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(t);
  return m ? `${m[1]}#${m[2]}` : undefined;
}

/** Why a blocker cannot be set as given, or undefined (decide_work block). */
export function blockerProblem(b: Pick<WorkBlocker, 'kind' | 'ref' | 'until' | 'on' | 'holder' | 'what'>, self: string, f: Pick<BlockerFacts, 'now' | 'work' | 'unread' | 'whose' | 'online' | 'disk'>): string | undefined {
  if (!b.what.trim()) return 'say what it waits for (blocker.what), e.g. "w633\'s timing table"';
  // w1089: capacity is Queued, never Blocked on a time (w1084 to w1088 sat "blocked until 04:35" for a free sandbox).
  // w10898: a worker's place in the ffu slot line is the one capacity wait it declares itself.
  const capacity = b.kind === 'ffuslot' ? undefined : capacityBlockProblem(b.what, 'dispatcher');
  if (capacity) return capacity;
  const until = b.until ? Date.parse(b.until) : undefined;
  if (b.until && !Number.isFinite(until)) return `blocker.until "${b.until}" is not a time (ISO, e.g. 2026-10-08T06:00:00Z)`;
  const req = (id: string | undefined, field: string) => {
    if (!id) return `blocker.${field}: the request id, e.g. "w633"`;
    if (id.toLowerCase() === self.toLowerCase()) return 'a request cannot be blocked on itself';
    const t = follow(id, f as BlockerFacts);
    // w11534: a wait on a request of a ledger that cannot be read now is taken; the blocker watch judges it once it answers.
    if (!t && unreadOf(id, f)) return undefined;
    const whose = t ? undefined : f.whose?.(id);
    if (!t) return `no request "${id}"${whose ? `. ${whose}` : ''}`;
    if (t.id.toLowerCase() === self.toLowerCase()) return `${id} is merged into ${self}: a wait on it is a wait on ${self} itself, which never clears (w2610)`;
    // w7433: refused with how it ended, so whoever asked goes on with its result (w5616's worker waited 2 h on w7406, closed).
    if (workClosed(t)) return `${id} is ${t.status} already, nothing to wait for: ${closedOutcome(t)} (read_work ${t.id} for its whole result). Go on with that result (start this one), or say what else it waits for`;
    if (gatesOf(t).some((g) => g.kind === 'request' && g.ref?.toLowerCase() === self.toLowerCase())) return `${id} is itself blocked on ${self}: they would wait on each other`;
    return undefined;
  };
  switch (b.kind) {
    case 'request':
      return req(b.ref, 'ref');
    case 'lock':
      return b.holder ? req(b.holder, 'holder') : !b.ref ? 'blocker.ref: the lock, e.g. "lab.lock"' : undefined;
    case 'machine':
      if (!b.ref) return 'blocker.ref: the machine id';
      if (f.online?.(b.ref) === undefined) return `no machine "${b.ref}"`;
      if (f.online(b.ref)) return `${b.ref} is online: start it there, or say what else it waits for`;
      return undefined;
    case 'deploy':
      if (b.ref && f.online?.(b.ref) === undefined) return `no machine "${b.ref}" (leave ref out for a portal deploy)`;
      return undefined;
    case 'usage':
      return b.ref ? undefined : 'blocker.ref: the vault token ("vault-lothsahn-1") or the person whose Claude pool it is ("lothsahn")';
    case 'time':
      if (until === undefined) return 'blocker.until: when it may go (ISO)';
      return until! <= f.now ? `${b.until} has passed: start it now` : undefined;
    case 'ci':
    case 'pr':
      return b.ref && CI_REF.test(b.ref) ? undefined : 'blocker.ref: the pull request, "owner/repo#123"';
    case 'steam':
      return f.work(self)?.pair?.steam ? undefined : `${self} is no pair run that needs Steam: a steam gate holds only one (w2459)`;
    case 'worker': {
      // w6309: a worker on it (onRequest), not one moved off it that a merge listed again.
      const t = f.work(self);
      return b.ref && t && onRequest(t, b.ref) ? undefined : `blocker.ref: a worker's session id on ${self} (w2476)`;
    }
    case 'openprs':
      return 'FF Factory alone sets an openprs gate (placement.openPrLimit, w11690)';
    case 'group':
      return 'a group gate comes from group_work (w11771)';
    case 'ffuslot':
      return b.ref ? undefined : 'blocker.ref: the machine id';
    case 'disk':
      if (!b.ref) return 'blocker.ref: the machine id';
      if (f.online && f.online(b.ref) === undefined) return `no machine "${b.ref}"`;
      {
        // w5167: a disk gate filed while the disk is already over the line it clears at would clear on the next sweep, a
        // blocked → unblocked flip with its notifications for nothing (lothdesktop 2026-11-23 03:52Z, w5154/w5155/w5162/w5163
        // at 24 GB free over a 15 + 5 GB line). It is refused instead, with the reading the gate's own verdict uses.
        const above = f.disk ? diskAboveLine(b.ref.trim().toLowerCase(), f.disk(b.ref.trim().toLowerCase())) : undefined;
        return above ? `disk: ${above}, already above the line a disk gate clears at, so the disk is not low now and nothing is recorded: start it now (a worker: carry on with your work)` : undefined;
      }
  }
}
