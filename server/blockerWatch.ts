// The blocker watch (w643; docs/orchestrators.md, "Waiting, Queued, Blocked"). Every minute, and at once when a request
// is blocked, it looks at each Blocked request's blocker (shared/blockers.ts blockerVerdict) and:
//
// - clear: unblocks it, and the dispatcher is told to start it now (Orchestrators.unblock), with no person nudging it. A request
//   with several gates (w754) is unblocked only when all have cleared; the cleared ones are dropped as they clear;
// - stuck (the blocker stalled, or did not clear in its time): stalls it with the reason (Orchestrators.blockerStuck);
// - decide (what it waited on closed without delivering): asks its requester (Orchestrators.blockerDecide);
// - open: leaves it, and the ledger cleanup leaves it too (stallCandidate never takes a blocked request).
//
// CI (w829): checks are read from statusCheckRollup, and where GitHub refuses that (a fine-grained token has no Checks
// permission) from the pull request's GitHub Actions runs. A read that fails is logged, and checks unreadable for
// CI_UNREADABLE_MS clear the block so its worker looks itself; the check-in a block cancelled is handed back on any clear
// (Orchestrators.unblock).
//
// A block that is only a wait for capacity (a free sandbox, slot, editor, RAM) is Queued instead (requeueCapacityBlocks, w1089).
// It also flags requests queued for capacity while a computer that could take them has room (flagQueuedWithRoom).
// A deploy blocker the ledger cleanup set itself (a merged request whose only step left is a deploy) is the cleanup's:
// it closes the request when the deploy runs the merge (server/ledgerSweep.ts), so this watch leaves it alone.
import { gameMergeSaid } from '../shared/gameHold.ts';
import { heldForGame } from '../shared/gameHold.ts';
import fs from 'node:fs';
import type { Store } from './store.ts';
import type { Orchestrators } from './orchestrators.ts';
import { conflictWakeLine, remergeHint } from './ffuConflicts.ts';
import { run as runProc, type RunOptions, type RunResult } from './proc.ts';
import { blockerVerdict, CI_REF, cycleBreak, FULL_SHA, gateSetter, gatesOf, newestFirst, onRequest, followMerged, gateWaitsOn, ownsPr, partOfPr, reviewsPr, prLabel, resumeComing, RESUME_SWEEP_MS, sameCommit, waitCycles, waitElsewhere, type BlockerFacts, type BlockerVerdict, CI_RERUN_WAIT_MS, CANCEL_RAN_MIN, ranLongNote, type PrHealth } from '../shared/blockers.ts';
import { conditionalVerdict } from '../shared/conditional.ts';
import { comesBackByItself } from '../shared/agentState.ts';
import { ghRunner, isRateLimitText } from './githubTokens.ts';
import { budgetOf, ghGet, GH_LOW_EVERY_MS, GH_LOW_REMAINING } from './ghBudget.ts';
import { evidenceArgs, evidenceGated, evidencePython, evidenceRefusal, evidenceVerdict, fetchHudData, findLocalPrEvidence, noScriptRefusal } from '../machine/evidenceGate.ts';
import { pairDelivers, partOfIdsIn, reportDelivers, requestIdsIn, stillOpenIn } from './ledgerRules.ts';
import { isOpen } from './work.ts';
import { GAME_REPO } from './pairRuns.ts';
import { findWork, unreadWork, type OwnLedger } from './peerLedger.ts';
import { diskWaitIn, handUpClosedRef, handUpWaitRef, lastOpenLine, personWaitIn, personWaitOn, portalWaitIn, reportAt, requestWaitOf, siblingWaitOf, timedRefusalIn, type WorkLive } from '../shared/workState.ts';
import type { SessionInfo, WorkBlocker, WorkItem, WorkRaise } from '../shared/types.ts';
import type { RoomNow } from './placement.ts';
import { steamShortIn } from '../shared/capacity.ts';
import { awayLabels, awayLabelsOf, awayNote, failedNote, isAwayLeg, mergeRunners, nextRunnerPage, runnerListPaths, settleJobs, offlineByMachine, type Leg, type Runner as AwayRunner } from '../machine/awayRunners.ts';
import { mergeTimeProblem } from './mergeOwner.ts';
import type { GithubStatusRead } from './githubStatus.ts';
import { checkStaleAtCap, staleHeldLine, type StaleCheckResult } from './staleFiles.ts';
import { checkClashAtCap, clashFlagLine, clashTypes, type ClashCheckResult } from './clashCheck.ts';
import { assessPreMergeFreshness, checkPreMergeFreshness, MAX_FRESH_RECHECKS, type FreshAssessResult, type FreshCheckResult } from './freshBeforeMerge.ts';
import { ciQueueScaleMode, IN_USE_WAKE_MS, isHeldBackText } from './ciQueue.ts';
import { repoCi } from './repoCi.ts';
import { PLACES_SLICE, runSliced, runWhole } from './slices.ts';
import { fixesState, openFixes, readRedLogs, waitsFixText, type RedLogs } from './redRun.ts';
import { capLines, notThisPrs, verdictLines } from '../shared/ciVerdict.ts';

const EVERY_MS = 60_000;
/** How often the workers asleep for an ffu build slot are looked at, apart from the look at GitHub (w10898, slotLook). */
export const SLOT_LOOK_MS = 15_000;
/**
 * A pull request's checks are read at most this often each (gh; GitHub's rate limit is 5000 calls an hour, and a read is
 * 1 call, 3 where the checks are refused: 10 gates cost at most 900 an hour). Two minutes (w846, was 5): a worker waiting
 * on CI is resumed within about 4 minutes of its checks finishing (2 to read, 1 for the watch, 1 for its check-in).
 */
const CI_EVERY_MS = 2 * 60_000;
/** w10758: active (not held-back) CI gates are read at most this often when ciQueueScale is 'on' so green PRs merge immediately. */
export const CI_ACTIVE_EVERY_MS = 30_000;
/** w10758: held-back CI gates skip GitHub polling (O(1) API scaling), with a 15-min backstop read for external merges/closes. */
export const HELD_BACKSTOP_MS = 15 * 60_000;
/**
 * w7760: the longest gap between reads of a head with no run while GitHub reports an Actions or Webhooks incident: the reads
 * back off from CI_EVERY_MS, doubling each time, up to this (an outage is no time to spend the token's budget every 2 min).
 */
export const INCIDENT_READ_MAX_MS = 10 * 60_000;
/** w3786: a CI reading is kept per pull request and commit waited on ("owner/repo#1@<sha>"; the bare ref with no head). */
const ciKey = (ref: string, head?: string) => (head ? `${ref}@${head.toLowerCase()}` : ref);
/** A pull request that cannot be read is logged when it starts failing and again this often while it does (w829). */
const READ_FAIL_LOG_MS = 30 * 60_000;
const BUSY: ReadonlySet<SessionInfo['status']> = new Set(['running', 'starting', 'waiting_permission']);

/** w7753: the longest the blocker watch acts on cleared gates before it lets the portal answer (BlockerWatch.tick). */
export const GATE_SLICE_MS = 25;

/** `none`: no check or workflow run exists for the pull request's head yet (w907: it may never get one). */
/** `green` (w2045): done with every check passed or skipped, the only reading the merge-on-green pilot merges on. */
/** `failed` (w2140): the failed runs, "Windows tests: failure", when it finished red. */
/** `head` (w3786): the commit the reading is of, when known. */
/**
 * `cancelled` (w7945): done with every run (or check) that did not pass cancelled, none failed. Its text says "cancelled, not
 * failed": a cancel is often on purpose (an owner clearing the queue so other PRs go first), and a worker that takes it for
 * a failure re-runs the CI and undoes it (2026-12-03, ffu).
 */
/**
 * `ranLong` (w7945): of a `cancelled` reading, a cancelled job ran on a runner for CANCEL_RAN_MS or more before it ended, or
 * the jobs could not be read: it may have hit its time limit (GitHub cancels such a job: ffu#1328's first attempt, at its
 * 90-minute limit), so a repo-wide CI hold never holds it. A queued job cancelled has no runner (measured 2026-12-03 on
 * Final-Factory/ffu: the cancelled queued jobs of the 15:53Z clear-out have no runner_name, and their started_at is their
 * created_at, up to 80 min before the cancel).
 */
export type CiState = { done: boolean; text: string; none?: boolean; green?: true; failed?: string; head?: string; cancelled?: true; ranLong?: true; cancelId?: string; queued?: true; merged?: true; said?: string };

/** w11691: red runs whose logs are read in one look (a few GitHub calls each); the others are read, and wake their workers, a look later. */
const RED_READS_PER_LOOK = 4;
/** w11691: how long a red run's log lines are kept, for a wake that did not go through at once. */
const RED_KEPT_MS = 10 * 60_000;

/** w7945: a cancelled job that ran on a runner this long may have hit its time limit (ranLong). */
export const CANCEL_RAN_MS = CANCEL_RAN_MIN * 60_000;
/**
 * w7945: a ranLong reading's text ends with a note naming its PR, so a gate cleared with it is told apart in the clearing's
 * reasons (RAN_LONG_RE); the PR is named in the note itself because job names hold parentheses (review 11).
 */
const ranLongText = (s: CiState): CiState => ({ ...s, ranLong: true, text: `${s.text}${ranLongNote(/^CI on (\S+#\d+) /.exec(s.text)?.[1] ?? 'this pull request')}` });
/** A pull request's state (w754): open, merged, or closed without merging, and a line saying how. */
export type PrState = { state: 'open' | 'merged' | 'closed'; text: string; sha?: string };

/** w11565: this gate's pull request is merged at the very head FF Factory had asked GitHub to merge: its own merge, whose answer it never read. */
const ownMerge = (g: { kind: string; mergeOnGreen?: { head: string; merging?: { head: string } } }, s: CiState | undefined): boolean =>
  g.kind === 'ci' && !!s?.merged && !!g.mergeOnGreen?.merging && sameCommit(g.mergeOnGreen.merging.head, g.mergeOnGreen.head) && sameCommit(s.head, g.mergeOnGreen.head);

export interface BlockerWatchDeps {
  store: Store;
  orchestrators: Pick<Orchestrators, 'unblock' | 'blockerStuck' | 'blockerMoving' | 'blockerDecide' | 'gatesCleared' | 'flagQueuedWithRoom' | 'carryOutConditional' | 'dropConditional'> &
    Partial<Pick<Orchestrators, 'gameMergeCheck' | 'mergeBegun' | 'sweepKeptCheckIns' | 'noteSlotPause' | 'prLeg' | 'cutDefaultPairs' | 'tellPrConflict' | 'prWorker' | 'handPrGate' | 'recordTimedRefusal' | 'recordReportedWait' | 'resumeClosedWait' | 'retellReportWaits' | 'noticeLongOffline' | 'openPrPass' | 'raiseBlockers' | 'outsideWaiters' | 'groupPass' | 'noteCiRead' | 'noteReadPaused' | 'sweepResumes' | 'requeueCapacityBlocks' | 'requeueBrokenPairs' | 'pairDidNotCompile' | 'replaceNoTimedWaits' | 'timedLegBoundSliced' | 'mergedOnGreen' | 'keepMergeReport' | 'undecidedBound' | 'holdSteamPairs' | 'flagDeadWait' | 'auditExclusions' | 'ledgerEdit' | 'ciHoldPrs' | 'ciHoldsPass' | 'ciHoldCatch' | 'ciHoldRelease' | 'brokeOnTrunk' | 'isMassMergeHold' | 'moveCiHead' | 'ciQueuePaused' | 'isTrunkFixWork' | 'recordCiCancel' | 'noteOnWork' | 'branchInUse'>>;
  /** w1841: tell the workers waiting on a bench lock that is free now (Agents.resumeBenchWaits): request id to what it did. */
  benchResume?: () => [string, string][];
  /** w2544: work waiting on a computer away (offline or paused) past the grace moves elsewhere (Agents.moveAwayWork). */
  awayMove?: () => Generator<void, [string, string][]>;
  /** Whether a message to a session waits in the send queue (for a sandbox, a slot or its machine): its resume is on its way (w1094). */
  queued?: (sessionId: string) => boolean;
  /** Whether a session's wake_me check-in is pending (w2422: a worker that will come back by itself is left be). */
  checkInPending?: (sessionId: string) => boolean;
  /** The live state list_work shows for these requests (Agents.workLive, w11288). */
  workLive?: (of: readonly WorkItem[]) => ReadonlyMap<string, WorkLive>;
  /** The commit the portal runs. */
  portalSha?: () => string | undefined;
  /** The commit a machine's daemon runs. */
  daemonSha?: (machineId: string) => string | undefined;
  /** Whether a machine is online; undefined for one this portal does not have. */
  online?: (machineId: string) => boolean | undefined;
  /** w2443: whether a machine is paused from its tray app. */
  paused?: (machineId: string) => boolean;
  /** w10890: why a worker cannot run now (its computer on hold, paused or offline), or undefined. */
  workerAway?: (sessionId: string) => string | undefined;
  /** Whether request `waiter`, blocked by `gate` on a Claude account's limit (its email or label), may go on; undefined when unknown (w11701). */
  usageClear?: BlockerFacts['usageClear'];
  /** w10898: whether an ffu build slot on a machine is this worker's to take now (server/ffuSlotWait.ts slotTurn). */
  ffuSlot?: BlockerFacts['ffuSlot'];
  /** w3338: a machine's sandbox volume, its free bytes and its warning line (Machines.diskRoom); undefined when unknown. */
  disk?: (machineId: string) => { freeBytes: number; warnGB: number } | undefined;
  /** When the nightly lab last posted its results (ms). */
  nightlyAt?: () => number | undefined;
  /**
   * A pull request's checks ("owner/repo#123"); default gh, on the GitHub token of `person` (the person the first request
   * waiting on it is for, w868; server/githubTokens.ts). Throws (or answers undefined) when they cannot be read.
   */
  ci?: (ref: string, person?: string, head?: string) => Promise<CiState | undefined>;
  /** w11691: the logs of a red head's failed jobs (server/redRun.ts); default gh, unless `ci` is injected. */
  redLogs?: (ref: string, head: string, person?: string) => Promise<RedLogs>;
  /**
   * w7760: GitHub's status page (server/githubStatus.ts GithubStatus.read, cached and timed out there), read only while a
   * ci gate's head has no run: its open Actions or Webhooks incidents hold the "no CI run" wake. Absent or undefined: as before.
   */
  githubStatus?: () => Promise<GithubStatusRead | undefined>;
  /** A pull request's head and mergeability ("owner/repo#123", w907); default gh, as for ci. */
  prHealth?: (ref: string, person?: string) => Promise<PrHealth | undefined>;
  /** w11746: marks in a health read the numbers that are another ledger's requests (server/otherLedger.ts); absent: one ledger. */
  otherLedgers?: (ref: string, h: PrHealth) => PrHealth;
  /** A pull request's state ("owner/repo#123"); default gh, as for ci. */
  pr?: (ref: string, person?: string) => Promise<PrState | undefined>;
  /** w2045: merge a pull request at exactly this head (merge-on-green pilot); default gh, as for ci. Throws with what GitHub said. */
  merge?: (ref: string, head: string, person?: string) => Promise<void>;
  /** w10154: pre-merge freshness check for merge-on-green; default checkPreMergeFreshness on repos with freshBeforeMerge. */
  freshCheck?: (ref: string, head: string, person?: string) => Promise<FreshCheckResult>;
  /** w11691: the same check without moving the branch, for one whose worker is using it; default gh. */
  freshAssess?: (ref: string, head: string, person?: string) => Promise<FreshAssessResult>;
  /** w11479: live config ciClashCheck; false: no clash check at the recheck cap. Absent: on. */
  clashCheckOn?: () => boolean;
  /** w11479: the clash check at the recheck cap (server/clashCheck.ts); default checkClashAtCap, unless freshCheck is injected. */
  clashCheck?: (ref: string, head: string, person?: string) => Promise<ClashCheckResult>;
  /** w11697: live config ciStaleFilesCheck; false: no stale-files check at the recheck cap. Absent: on. */
  staleFilesOn?: () => boolean;
  /** w11697: the stale-files check at the recheck cap (server/staleFiles.ts); default checkStaleAtCap, unless freshCheck is injected. */
  staleCheck?: (ref: string, head: string, person?: string) => Promise<StaleCheckResult>;
  /**
   * w3110: where the default merge finds pr_evidence.py. The portal passes its own checkout (machine/evidenceGate.ts
   * portalPrEvidence): this runs on the portal, which has no plugin cache or FF_SKILLS. Default: findLocalPrEvidence.
   */
  evidenceScript?: () => string | undefined | Promise<string | undefined>;
  /** Whose GitHub token a request's reads use (w868); undefined: the portal's own gh login. */
  githubPerson?: (w: WorkItem) => string | undefined;
  /** w9701: holds PR CI while a repo's trunk does not build, and runs a mass merge's cancels and check (server/trunkWatch.ts). */
  trunkWatch?: { tick(): Promise<void> };
  /**
   * w9702 / w10758: FF Factory's CI priority queue (server/ciQueueWatch.ts): holds back PR gate runs past the free runners
   * and admits them by priority; `hold` is the text a held-back wait reads instead of its cancel, or undefined (fail open).
   * `isHeldBack` checks held-back state without GitHub API calls; `consumeJustFinished` returns refs whose gate just completed.
   */
  ciQueue?: {
    tick(): Promise<void>;
    hold(ref: string, head: string | undefined, read: CiState | undefined): string | undefined;
    isHeldBack?(ref: string, head: string | undefined): string | undefined;
    consumeJustFinished?(): Set<string>;
  };
  /** w10758: live config ciQueueScale ('off' | 'poll-only' | 'on'; unset = 'on'). */
  scaleMode?: () => unknown;
  /** w10758: live config ciFreshRecheckMax (integer 0..5; unset = MAX_FRESH_RECHECKS (2)). */
  freshRecheckMax?: () => number;
  /** w8934: why FF Factory may not merge this request's PR (an owner-only repo, and not every person of it an owner of Final Factory), else undefined. Absent: not checked. */
  ownerOnlyMerge?: (w: WorkItem, ref: string) => string | undefined;
  /**
   * w4925: what CI says of a commit's compile (ghCompileVerdict): its `error CS` lines once a run failed on them. Set by the
   * server; absent in tests that do not read GitHub, where no pair run is checked.
   */
  compile?: (repo: string, sha: string, person?: string) => Promise<CompileVerdict | undefined>;
  /** The computers with room for one more game worker now. */
  room?: () => string[];
  /** Room for each kind of work and the held computers (w1089, w1098); preferred over `room`. */
  roomFacts?: () => RoomNow;
  /**
   * w6769: runs `fn`, the look's last synchronous steps (the exclusion audit, the pair cut, the room and its flag), with places()
   * and each machine's claims worked out once (Agents.placementRead); placementChanged empties both after a step changed the
   * ledger. Each step read places afresh: 5 places a look, 0.7-5.0 s blocks (169 s of 653 s blocked, 05-12Z on 2026-11-28).
   */
  placementOnce?: <T>(fn: () => T) => T;
  placementChanged?: () => void;
  /** w6235: clear the pre-w5297 mark of queued pair runs whose commit reads FF_GAME_DATA_DIR (Agents.recheckLegacyPairs). */
  legacyPairs?: () => Promise<string[]>;
  now?: () => number;
}

/** w2422: how old a worker's report may be for the ledger to record the wait it names (older ones are a person's to look at). */
export const REPORTED_WAIT_MS = 3 * 24 * 3600_000;
/** A worker that is not in a turn. */
/** w11534: a follow-up filed for `w`'s hand-up that cannot be read now: whether every one has closed is not known. */
const unreadHandUp = (store: Store, w: WorkItem) => !!w.handedUp?.filed.some((id) => unreadWork(store, id));

const STOPPED: ReadonlySet<string> = new Set(['idle', 'stopped', 'error']);
/** w2457: how long a waited-on request's worker sits idle with nothing to wake it before the wait is flagged. */
const DEAD_WAIT_MS = 30 * 60_000;
/** w11371: log when a BlockerWatch tick runs longer than this, and self-recover if it stays stuck past BLOCKER_STUCK_MS. */
export const BLOCKER_SLOW_MS = 2 * 60_000;
export const BLOCKER_STUCK_MS = 10 * 60_000;

export class BlockerWatch {
  private timer?: NodeJS.Timeout;
  private slotTimer?: NodeJS.Timeout;
  private raiseTimer?: NodeJS.Timeout;
  private busy = false;
  private busySince = 0;
  private phase = '';
  private slowLoggedAt = 0;
  private tickGen = 0;
  private again = false;
  private readonly ciSeen = new Map<string, { at: number; state?: CiState; quiet?: number }>();
  /** w1094: since when this portal has read each pull request's checks as finished. */
  private readonly ciDoneAt = new Map<string, number>();
  /**
   * w7945 (reviews 8, 9) / w11371: when each ranLong cancel was first read on a wait, keyed by who set the wait, ref@head
   * and the cancel itself (cancelId: its runs and attempts). Its worker is woken for it once; a CI wait on that same cancel
   * set after that by the same setter (the worker read the log and blocked again, as its note says) is held like any cancel.
   * A re-run (a new attempt, or the reading seen running) is a new cancel, and wakes again. Persisted in store.settings.ranLongSeen
   * so a portal restart during a hold never re-wakes already-held or re-blocked waits.
   */
  private readonly ranLongSeen = new Map<string, number>();
  /** w1094: requests the sweep has said are still Blocked on finished CI ("<id>@<ref>"), so it says each once. */
  private readonly swept = new Set<string>();
  /** w11691: what the log of each red run said (its failure lines, and its tests when none is the pull request's), and when it was read. */
  /** w11691: since when a green merge waits for its worker's turn or unpushed commits, per request and pull request. */
  private readonly freshInUse = new Map<string, { at: number; head: string }>();
  private readonly redSeen = new Map<string, { at: number; lines: string[]; tests?: string[] }>();
  /** w829: pull requests whose checks could not be read: since when, why, and when that was last logged. */
  private readonly ciFailing = new Map<string, Failing>();
  private readonly healthSeen = new Map<string, { at: number; state?: PrHealth }>();
  /** "<ref>@<head sha>" to when this portal first saw that head (w907: the clock of the no-CI-run rule). */
  private readonly headFirstSeen = new Map<string, number>();
  /** w7760: GitHub's status as last read (undefined: not read, or unreachable), and the incidents each request's log names already. */
  private ghStatus: GithubStatusRead | undefined;
  private readonly incidentNoted = new Map<string, string>();
  /** w3572: the conflicting pull request heads (`ref@head`) whose owner was told, or found to have none: once each. */
  private readonly conflictTold = new Set<string>();
  private readonly prSeen = new Map<string, { at: number; state?: PrState }>();
  /**
   * w7730: pull requests FF Factory merged on green in this look, by lower-case ref. A pr gate on one of them is judged on
   * this, not on the read the look took before the merge: w7631's gate on ffu#1474 read "open" at the start of the look in
   * which the merge-on-green pilot merged #1474 (15:53Z on 2026-12-02), and held until the next look's clearing, minutes on.
   */
  private readonly mergedThisLook = new Map<string, PrState>();
  /** w4531: failed merge-on-green tries per request and pull request, while GitHub's error is a transient one. */
  private readonly mergeTries = new Map<string, number>();
  /** w10154: automatic pre-merge freshness branch updates per request and pull request (capped at MAX_FRESH_RECHECKS). */
  private readonly freshRechecks = new Map<string, number>();
  private readonly healthFailing = new Map<string, Failing>();
  private readonly prFailing = new Map<string, Failing>();
  /** w3758: pull requests whose reads GitHub's rate limit refuses now (their gates' logs say so once). */
  private readonly paused = new Set<string>();
  /** w3758: refusals that do not change, remembered between reads (ghChecks CheckReads). */
  private readonly refused = new Map<string, number>();
  /** w4925: the compile verdict of each pair run's commit, by "<repo>@<sha>", and when it was read. */
  private readonly compileSeen = new Map<string, { at: number; done: boolean; lines?: string[]; run?: string }>();
  private readonly d: BlockerWatchDeps;
  /** The budgets of the look's stretches (w10866); a test sets them to let go at every step (-1) or never (Infinity). */
  sliceMs = GATE_SLICE_MS;
  placesSliceMs = PLACES_SLICE.ms;

  constructor(d: BlockerWatchDeps) {
    this.d = d;
    const saved = d.store.settings?.ranLongSeen;
    if (saved) {
      for (const [k, v] of Object.entries(saved)) {
        if (typeof v === 'number' && Number.isFinite(v)) this.ranLongSeen.set(k, v);
      }
    }
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  start() {
    // The first look waits for the server's module to finish loading (w1094: run at once, it read the usage meters before
    // they existed, "Cannot access 'usage' before initialization", and every restart lost its first look).
    this.kick();
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    this.timer.unref?.();
    this.slotTimer = setInterval(() => this.slotLook(), SLOT_LOOK_MS);
    this.slotTimer.unref?.();
    // w11770: apart from the tick, which can take minutes: a raise whose reason is gone ends within one.
    this.raiseTimer = setInterval(() => this.raiseLook(), EVERY_MS);
    this.raiseTimer.unref?.();
    return this;
  }

  close() {
    clearInterval(this.timer);
    clearInterval(this.slotTimer);
    clearInterval(this.raiseTimer);
  }

  /**
   * w2422: an open request with no gate whose newest worker stopped on a report that says it is blocked on another request
   * ("w2335: still open: blocked on w2338 reporting (the ledger may not show the block because the portal was
   * unreachable)") gets that wait as a gate, as if its blocked_on had been recorded. Before, the line showed Blocked only
   * while w2338 was open, nothing resumed the worker when it closed, and w2335 sat Stalled for 9 hours. Once per report; a
   * worker mid-turn, with a check-in pending or a message on its way, a wait on a request that waits on this one (a cycle,
   * w2357) and a report older than REPORTED_WAIT_MS are left be.
   */
  recordReportedWaits(): [string, string][] {
    return runWhole(this.recordReportedWaitSteps());
  }

  /** recordReportedWaits, letting go before each request, which is read again after (w10866). */
  private *recordReportedWaitSteps(): Generator<void, [string, string][]> {
    const record = this.d.orchestrators.recordReportedWait?.bind(this.d.orchestrators);
    const resume = this.d.orchestrators.resumeClosedWait?.bind(this.d.orchestrators);
    if (!record) return [];
    const now = this.now();
    const out: [string, string][] = [];
    const waits = (w: WorkItem) => (w.status === 'active' || w.status === 'stalled') && !gatesOf(w).length;
    for (const id of [...this.d.store.work.values()].filter(waits).map((w) => w.id)) {
      yield;
      const w = this.d.store.work.get(id);
      if (!w || !waits(w)) continue;
      try {
        // The newest worker's report (w2422); w2476: any other worker still on it, for a wait on another of its workers only (w2448's
        // b9cd085e waited on 17cae99a, the newer one, which ran on).
        const team = [...new Set([w.requestedBy, ...w.requesters].map((r) => r.displayName))];
        const newest = newestFirst(w).find((x) => this.d.store.sessions.get(x));
        for (const sid of newestFirst(w)) {
          const s = this.d.store.sessions.get(sid);
          if (!s || (sid !== newest && (w.done?.[sid] || w.movedOff?.[sid]))) continue;
          if (!STOPPED.has(s.status) || s.queuedSend || this.d.queued?.(s.id) || this.d.checkInPending?.(s.id)) continue;
          const l = lastOpenLine(w, s, now);
          // w2495: a line that waits on a person is the person's wait (the live state's Waiting on input), never a gate the
          // ledger infers, whatever else it names: w2443's "waiting on lothsahn to click Pause in FF Factory's tray" became
          // a deploy gate and held lothsahn's answer.
          if (l && personWaitOn(l.line, team)) continue;
          // w6397: a wait on its own handed-up follow-up, named by no id (it was never told one): the follow-up filed for it.
          // w7433: or, when every follow-up filed for it has closed, the newest of them (handUpClosedRef): resumed below with its outcome.
          const lookup = (id: string) => findWork(this.d.store, id);
          const named = l ? requestWaitOf(l.line, w.id) : undefined;
          const handUp = l && !named ? (handUpWaitRef(w, l.line, lookup) ?? (unreadHandUp(this.d.store, w) ? undefined : handUpClosedRef(w, l.line, lookup))) : undefined;
          const ref = named ?? handUp;
          const portal = !!l && portalWaitIn(l.line, team);
          // w3338: a worker that stopped for low disk on its machine ("paused for low disk"), never a disk clean-up's own worker (w3328).
          const disk = !!l && !w.diskCleanup && !!s.machineId && diskWaitIn(l.line, team) ? s.machineId : undefined;
          // w2476: another worker of this request, still on it ("waiting for worker 17cae99a's LothLaptop leg").
          const siblings = w.sessionIds
            .filter((x) => x !== s.id && !w.done?.[x] && !w.movedOff?.[x])
            .map((x) => this.d.store.sessions.get(x))
            .filter((x): x is SessionInfo => !!x)
            .map((x) => ({ id: x.id, names: [x.machineId ?? '', x.sandboxId ?? ''] }));
          const sibling = l ? siblingWaitOf(l.line, siblings) : undefined;
          if (!l || (!sibling && (sid !== newest || (!ref && !portal && !disk)))) continue;
          const at = l.at ?? reportAt(s);
          const key = `${s.id}@${at}`;
          // w2457: a report from before its last gate went names a wait that is over (the deploy that woke it, the request it named).
          // w10144: handed-up follow-ups can sit waiting to be filed for days or weeks (w6806 waited 12 days for w9587), so
          // REPORTED_WAIT_MS does not expire a wait on a handed-up follow-up.
          if (w.waitRecorded === key || !at || (!handUp && now - at > REPORTED_WAIT_MS) || (w.gateEndedAt && at <= w.gateEndedAt)) continue;
          if (sibling) {
            if (record(w.id, s.id, { worker: sibling, line: l.line, at, key })) {
              out.push([w.id, `recorded: the wait on worker ${sibling} its worker ${s.id}'s report names (w2476)`]);
              break;
            }
            continue;
          }
          // w7433: a wait on a request closed already, named or handed up, is over: its worker is resumed now with that request's
          // outcome (once per worker and request), never left stopped. Not when the line also waits on a deploy or the disk (w2434's
          // line quoted w1995, closed, and waited on the portal: the deploy below is its wait).
          const closed = ref ? followMerged(ref, lookup) : undefined;
          if (ref && closed && ['done', 'rejected', 'cancelled'].includes(closed.status) && !portal && !disk) {
            if (resume?.(w.id, s.id, { ref, handedUp: !!handUp && ref === handUp, line: l.line, key })) {
              out.push([w.id, `resumed: its worker ${s.id}'s report waits on ${closed.id}, closed already (w7433)`]);
              break;
            }
            continue;
          }
          if (ref) {
            // One the request it names waits on in turn is a wait cycle: the cycle break (w2357, below) resumes a side of it.
            const other = lookup(ref);
            if (other && gatesOf(other).some((g) => g.kind === 'request' && g.ref?.toLowerCase() === w.id.toLowerCase())) continue;
            const onReport = new RegExp(`\\b${ref}\\b[^;.]{0,40}\\breport`, 'i').test(l.line);
            if (record(w.id, s.id, { ref, onReport, line: l.line, at, key })) {
              out.push([w.id, `recorded: the wait on ${ref} its worker ${s.id}'s report names (w2422)`]);
              break;
            }
          }
          // w3338: no open request named, but it stopped for low disk on its machine: that disk's recovery resumes it.
          if (disk && !ref && record(w.id, s.id, { disk, line: l.line, at, key })) {
            out.push([w.id, `recorded: the wait on disk space on ${disk} its worker ${s.id}'s report names (w3338)`]);
            break;
          }
          // w11876: a timed leg its computer's guard refused waits for its own computer, never for a deploy.
          if (!ref && w.timedLeg && timedRefusalIn(l.line)) {
            if (this.d.orchestrators.recordTimedRefusal?.(w.id, s.id, l.line)) {
              out.push([w.id, `marked: its worker ${s.id}'s computer refused its timed run, so it goes back in the queue (w11876)`]);
              break;
            }
            continue;
          }
          // w2457: no open request named (w2434's line quoted w1995, closed), but it waits on FF Factory: the next portal deploy.
          if (portal && record(w.id, s.id, { deploy: 'portal', line: l.line, at, key })) {
            out.push([w.id, `recorded: the wait on a portal deploy its worker ${s.id}'s report names (w2457)`]);
            break;
          }
        }
        // w10144: if no live worker session remains on `w`, still pick up a handed-up follow-up wait from its log/outcome
        // so a pre-existing stuck request whose session is gone is gated or handed back to the dispatcher.
        if (!newest && !gatesOf(w).length && w.handedUp?.worker && !w.done?.[w.handedUp.worker] && !w.movedOff?.[w.handedUp.worker]) {
          const sid = w.handedUp.worker;
          const l = lastOpenLine(w, { id: sid, lastResult: undefined }, now);
          const line = l?.line ?? (w.outcome ? stillOpenIn(w.outcome).get(w.id) : undefined);
          if (line && !personWaitOn(line, team)) {
            const lookup = (id: string) => findWork(this.d.store, id);
            const named = requestWaitOf(line, w.id);
            const handUp = !named ? (handUpWaitRef(w, line, lookup) ?? (unreadHandUp(this.d.store, w) ? undefined : handUpClosedRef(w, line, lookup))) : undefined;
            const at = l?.at ?? (Date.parse(w.handedUp.at) || now);
            const key = `${sid}@${at}`;
            if (handUp && w.waitRecorded !== key && (!w.gateEndedAt || at > w.gateEndedAt)) {
              const closed = followMerged(handUp, lookup);
              if (closed && ['done', 'rejected', 'cancelled'].includes(closed.status)) {
                if (resume?.(w.id, sid, { ref: handUp, handedUp: true, line, key })) {
                  out.push([w.id, `resumed: its worker ${sid}'s report waits on ${closed.id}, closed already (w10144)`]);
                }
              } else if (record(w.id, sid, { ref: handUp, onReport: false, line, at, key })) {
                out.push([w.id, `recorded: the wait on ${handUp} its worker ${sid}'s report names (w10144)`]);
              }
            }
          }
        }
      } catch (e) {
        console.warn(`blocker watch: ${w.id}: recording its worker's reported wait: ${(e as Error).message}`);
      }
    }
    return out;
  }

  /**
   * w2457: a request Blocked on another request (its finishing or its report) whose worker is stopped with nothing to wake
   * it for DEAD_WAIT_MS: no gate of its own, no check-in, no message on its way, no person asked (personWakes), and no
   * background task still running (w7861: comesBackByItself, the ledger's own Working between turns), and not Queued for
   * capacity (w11288: list_work's own live state). w2446 waited on
   * w2434's report while w2434's worker sat idle waiting on w2446's fix, which no gate named. Flagged once per state of the
   * blocker (its worker and that worker's last report, w8226), kept on the waiting request (deadWaitFlagged) so a portal
   * restart does not say it again (Orchestrators.flagDeadWait), never cleared here: a person or the dispatcher decides
   * which side moves.
   */
  flagDeadWaits(): [string, string][] {
    return runWhole(this.flagDeadWaitSteps());
  }

  /** flagDeadWaits, letting go before each request, which is read again after (w10866). */
  private *flagDeadWaitSteps(): Generator<void, [string, string][]> {
    const flag = this.d.orchestrators.flagDeadWait?.bind(this.d.orchestrators);
    if (!flag) return [];
    const now = this.now();
    const out: [string, string][] = [];
    const openWork = this.d.store.openWork ?? this.d.store.work;
    for (const id of [...openWork.values()].filter((w) => w.status === 'blocked').map((w) => w.id)) {
      yield;
      const w = this.d.store.work.get(id);
      if (w?.status !== 'blocked') continue;
      for (const g of gatesOf(w)) {
        const t = g.kind === 'request' && g.ref ? this.d.store.work.get(g.ref.toLowerCase()) : undefined;
        if (!t || (t.status !== 'active' && t.status !== 'stalled') || gatesOf(t).length) continue;
        const sid = newestFirst(t).find((x) => this.d.store.sessions.get(x));
        const s = sid ? this.d.store.sessions.get(sid) : undefined;
        // w7861: nor while it comes back by itself, as the ledger's Working says ("f31fffee between turns: Wait for an ffu
        // slot in the background"): a live background task (w7838's slot wait) wakes it with its notice when it ends.
        if (!s || !STOPPED.has(s.status) || s.queuedSend || this.d.queued?.(s.id) || this.d.checkInPending?.(s.id) || comesBackByItself(s, now)) continue;
        // w11625: nor while its cleared wait's resume is on its way: the sweep sends one its computer's update lost again.
        if (resumeComing(t, s, now)) continue;
        // w8226: nor while a person is asked on it: their answer resumes its worker.
        if (this.personWakes(t, s)) continue;
        // w10691: nor while its worker's wait on another of its requests is open: that one's end resumes the worker for both.
        if (waitElsewhere(t, openWork.values(), (id) => !!this.d.store.sessions.get(id), (id) => this.d.store.work.get(id.toLowerCase()))) continue;
        const since = Date.parse(s.lastActivityAt) || 0;
        if (!since || now - since < DEAD_WAIT_MS) continue;
        // w8226: w8014 was flagged six times on one stop of w8013's worker (2026-12-04, 30 to 121 min): the in-memory key
        // was lost on each portal restart, and its lastActivityAt moved with no new turn. The blocker's state is its worker
        // and the end of that worker's last turn.
        const key = `${t.id}:${s.id}@${reportAt(s)}`;
        if (w.deadWaitFlagged?.[t.id] === key) continue;
        // w11288: nor while it is Queued: a leg of it waits for capacity on another computer, and the queue starts a worker
        // there (w11228 for w11004, w10776 for w11266). Asked last: working out the computers' room is the costly part.
        const live = this.d.workLive?.([t]).get(t.id)?.state;
        if (live === 'queued') continue;
        w.deadWaitFlagged = { ...w.deadWaitFlagged, [t.id]: key };
        const why = `${t.id}, which it waits on, has nothing to wake it: its worker ${s.id} stopped ${Math.round((now - since) / 60_000)} min ago with no wait of its own, no check-in and no message on its way. Resume ${t.id}'s worker, or unblock ${w.id}`;
        flag(w.id, why, `${t.id} is ${live ?? 'unknown'}, ${t.legs?.length ?? 0} legs queued`);
        out.push([w.id, `flagged: ${why}`]);
      }
    }
    return out;
  }

  /**
   * w8226: whether a person's answer wakes request `t`'s stopped worker `s`: its waiting_on_person declaration, an
   * open [needs you] on `t`, the dispatcher's decide_work ask or a design question on `t`, an open ask_person card about `t`
   * on any orchestrator, or the "still open:" line of its last report waiting on a person (w691's backstop, the ledger's
   * own Waiting on input). The person's answer resumes that worker, so the wait on `t` is not dead.
   */
  private personWakes(t: WorkItem, s: SessionInfo): boolean {
    if (s.waitingOn || (t.needsYou && !t.needsYou.answered) || t.question || t.flag) return true;
    const askSessions = this.d.store.openAskSessions ?? this.d.store.sessions;
    for (const o of askSessions.values()) if (o.openAsks?.some((a) => a.request?.toLowerCase() === t.id)) return true;
    const people = [t.requestedBy, ...t.requesters].flatMap((r) => (r ? [r.displayName, r.userId] : []));
    return !!personWaitIn(s.lastResult, t.id, people);
  }

  /** Look now (a request was just blocked, or something it may wait on changed). */
  kick() {
    setImmediate(() => void this.tick());
  }

  /** w11770: which requests go at the priority of what waits on them, now. */
  private raiseLook(): [string, string][] {
    try {
      return this.d.orchestrators.raiseBlockers?.() ?? [];
    } catch (e) {
      console.warn(`blockers first: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      return [];
    }
  }

  /**
   * w10898: the workers asleep for an ffu build slot, looked at apart from tick(): their wait is judged on what the portal
   * holds in memory, while a tick reads GitHub for every CI and pull request wait first. On 2026-12-25 those ticks took 195
   * to 274 s each, and slots freed on biscuit at 07:24Z and 07:28Z woke nobody until 07:39Z. It only clears a wait that is
   * for a slot alone; tick() still judges the rest of it (a day without one). Returns what it did, for the tests.
   */
  slotLook(): Map<string, string> {
    const did = new Map<string, string>();
    if (!this.d.ffuSlot) return did;
    const asleep = [...(this.d.store.openWork ?? this.d.store.work).values()].filter((w) => {
      const gates = w.status === 'blocked' && w.blocked && w.blocked.by !== 'ledger cleanup' ? gatesOf(w) : [];
      return gates.length > 0 && gates.every((g) => g.kind === 'ffuslot');
    });
    if (!asleep.length) return did;
    const facts = this.facts(new Map(), new Map(), new Map());
    for (const { id } of asleep) {
      try {
        // Read again: resuming the one before it may have changed it, and the slot it was given is counted as taken.
        const w = this.d.store.work.get(id);
        if (w?.status !== 'blocked') continue;
        const verdicts = gatesOf(w).map((g) => blockerVerdict(g, facts, w.id));
        if (!verdicts.length || verdicts.some((v) => v.state !== 'clear')) {
          for (const g of gatesOf(w)) {
            const sid = gateSetter(g);
            if (g.ref && sid) this.d.orchestrators.noteSlotPause?.(w.id, sid, g.ref, this.d.ffuSlot(g.ref, sid).paused);
          }
          continue;
        }
        const why = verdicts.map((v) => ('why' in v ? v.why : '')).join('; ');
        this.d.orchestrators.unblock(id, why);
        did.set(id, `clear: ${why}`);
      } catch (e) {
        console.warn(`blocker watch: slot look: ${id}: ${(e as Error).message}`);
      }
    }
    return did;
  }

  /** One look at every blocked request; returns what it did, by request id (for the tests). */
  async tick(): Promise<Map<string, string>> {
    const did = new Map<string, string>();
    const tickStart = this.now();
    if (this.busy) {
      const elapsed = tickStart - this.busySince;
      if (elapsed >= BLOCKER_STUCK_MS) {
        console.warn(`blocker watch: WARNING: tick stuck for ${Math.round(elapsed / 60_000)} min in ${this.phase || 'unknown'}; recovering`);
        this.busy = false;
      } else {
        if (elapsed >= BLOCKER_SLOW_MS && tickStart - this.slowLoggedAt >= BLOCKER_SLOW_MS) {
          console.log(`blocker watch: tick still running after ${Math.round(elapsed / 60_000)} min in ${this.phase || 'unknown'}`);
          this.slowLoggedAt = tickStart;
        }
        this.again = true;
        return did;
      }
    }
    const gen = ++this.tickGen;
    this.busy = true;
    this.busySince = tickStart;
    this.phase = 'start';
    this.slowLoggedAt = 0;
    // w7753: the gates that cleared are acted on in slices: each clear resumes a worker (its wake, syncWaiting and the
    // ledger's index again), and 50 at once were one 2.8 s block at 16:41:43Z on 2026-12-02 (resumeGatedWorker > schedule).
    // w10866: and so is the rest of the look, between its steps and between requests: one stretch from the last read of
    // GitHub to its end held the loop 1.1 to 2.2 s every few minutes on 2026-12-24. What follows a breath reads its request again.
    let slice = performance.now();
    const breathe = async () => {
      if (performance.now() - slice <= this.sliceMs) return;
      await new Promise<void>((r) => setImmediate(r));
      slice = performance.now();
    };
    const paced = async <T>(steps: Generator<void, T>): Promise<T> => {
      for (;;) {
        const r = steps.next();
        if (r.done) return r.value;
        await breathe();
      }
    };
    try {
      // w6235: a queued pair run marked pre-w5297 whose commit reads FF_GAME_DATA_DIR is placed like any other, before the queue is read.
      for (const id of await this.d.legacyPairs?.().catch((): string[] => []) ?? []) did.set(id, 'its commit reads FF_GAME_DATA_DIR: no longer a pre-w5297 pair run');
      // w1089: a block that is only a wait for capacity is Queued, not Blocked, whoever set it and whenever.
      for (const id of this.d.orchestrators.requeueCapacityBlocks?.() ?? []) did.set(id, 'requeued: a block that waited only for capacity');
      await breathe();
      // w2304: a pair run that lost a leg mid-run starts again whole, Queued, never Stalled.
      for (const id of this.d.orchestrators.requeueBrokenPairs?.() ?? []) did.set(id, 'requeued: a pair run that lost a leg mid-run');
      await breathe();
      // w4925: a pair run whose commit CI failed to compile ends with the errors, before its legs build and run players.
      for (const [id, why] of await this.compileFailedPairs()) did.set(id, why);
      // w2422: a wait a stopped worker's report names with no blocked_on recorded becomes its gate first, so the look below
      // clears it and resumes that worker like any other.
      for (const [id, why] of await paced(this.recordReportedWaitSteps())) did.set(id, why);
      await breathe();
      // w3289: a worker on a request others wait on the report of, never told what to mark (it started, or slept, when the
      // block was set), is told now, so a milestone it reached (a release live with its notes posted) unblocks them.
      for (const [id, why] of this.d.orchestrators.retellReportWaits?.() ?? []) did.set(id, why);
      await breathe();
      // w2433: requests Blocked on a machine offline past ledger.offlineNoticeMinutes under their workers are named to the dispatcher.
      for (const id of this.d.orchestrators.noticeLongOffline?.() ?? []) did.set(id, 'named to the dispatcher: its machine has been offline long');
      // w11770: what others wait on goes at their priority, before the CI queue and the open pull request limit order their waits.
      for (const [id, why] of this.raiseLook()) did.set(id, why);
      // w9701: trunk-red holds set or cleared, and held runs cancelled, before the holds are read below.
      this.phase = 'trunkWatch';
      await this.d.trunkWatch?.tick().catch((e: Error) => console.log(`trunk hold: ${e.message}`));
      // w9702: the CI queue holds back and admits PR gate runs, after the holds (a hold pauses it).
      this.phase = 'ciQueue';
      await this.d.ciQueue?.tick().catch((e: Error) => console.log(`ci queue: ${e.message}`));
      // w11771: before the limit, which counts a group once: small related requests are grouped, and groups that no longer fit undone.
      this.phase = 'groups';
      try {
        for (const [id, why] of this.d.orchestrators.groupPass?.() ?? []) did.set(id, why);
      } catch (e) {
        console.warn(`request groups: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      }
      // w11690: requests over their repository's open pull request limit are held, and those whose turn it is start.
      this.phase = 'openPrs';
      try {
        for (const [id, why] of this.d.orchestrators.openPrPass?.() ?? []) did.set(id, why);
      } catch (e) {
        console.warn(`open pull request limit: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      }
      this.phase = 'blockedReads';
      const scaleMode = ciQueueScaleMode(this.d.scaleMode?.());
      // w10758: PRs whose in-progress gate run just disappeared from unfinishedRuns get their cache invalidated
      // so BlockerWatch reads their completion and merges on green immediately on this tick.
      const justFinished = scaleMode === 'on' ? (this.d.ciQueue?.consumeJustFinished?.() ?? new Set<string>()) : new Set<string>();
      if (justFinished.size) {
        for (const key of [...this.ciSeen.keys()]) {
          const ref = key.split('@')[0].toLowerCase();
          if (justFinished.has(ref)) this.ciSeen.delete(key);
        }
      }
      const pr = new Map<string, PrState | undefined>();
      // w7945: a repo-wide CI hold's PRs are read first; a hold whose PRs all merged clears, one still holding sets aside the
      // CI waits set in its repo since the last look, and the waits of a cleared hold are given back, staggered.
      // A pr gate on one of them set after its last read reads it again (w7730), as below.
      const openWork = this.d.store.openWork ?? this.d.store.work;
      const prGateAt = (ref: string) => Math.max(0, ...[...openWork.values()].filter((x) => x.status === 'blocked').flatMap((x) => gatesOf(x)).filter((g) => g.kind === 'pr' && g.ref?.toLowerCase() === ref.toLowerCase()).map((g) => Date.parse(g.at) || 0));
      for (const { ref, w } of this.d.orchestrators.ciHoldPrs?.() ?? []) if (!pr.has(ref)) pr.set(ref, await this.prOf(ref, this.d.githubPerson?.(w), prGateAt(ref)));
      for (const [id, why] of this.d.orchestrators.ciHoldsPass?.((ref) => pr.get(ref)) ?? []) did.set(id, why);
      const blocked = [...openWork.values()].filter((w) => w.status === 'blocked' && w.blocked && w.blocked.by !== 'ledger cleanup');
      const ci = new Map<string, CiState | undefined>();
      const health = new Map<string, PrHealth | undefined>();
      // w7730: a pr gate set after the last read of its pull request reads it again now, so a PR that merged before the
      // gate was set (or between that read and the gate) clears at this look, not one cache period later.
      const gateSetAt = new Map<string, number>();
      for (const w of blocked) for (const g of gatesOf(w)) if (g.kind === 'pr' && g.ref) gateSetAt.set(g.ref.toLowerCase(), Math.max(gateSetAt.get(g.ref.toLowerCase()) ?? 0, Date.parse(g.at) || 0));
      this.mergedThisLook.clear();
      // w10845: at most a fifteenth of the held-back waits are read a look, so each is still read about every 15 min. After
      // a restart none has been read yet, and reading them all in one look took it 10 min (2026-12-24, 02:28Z to 02:37Z).
      const heldBack = new Map<string, string>();
      if (scaleMode !== 'off')
        for (const w of blocked)
          for (const g of gatesOf(w)) {
            const text = g.kind === 'ci' && g.ref ? this.d.ciQueue?.isHeldBack?.(g.ref, g.head) : undefined;
            if (text) heldBack.set(ciKey(g.ref!, g.head), text);
          }
      let heldReadsLeft = Math.ceil(heldBack.size / (HELD_BACKSTOP_MS / EVERY_MS));
      for (const w of blocked) {
        for (const g of gatesOf(w)) {
          if (!g.ref) continue;
          // w10758: when a CI gate is held back by FF Factory's CI queue (cancelled while queued, not yet admitted),
          // skip per-PR GitHub API polling (with a 15-min backstop read) so 100-500 waiting PRs never exhaust the
          // 5000/hr GitHub REST limit. Active (non-held) PRs still poll every tick/30s for immediate merge on green.
          if (g.kind === 'ci') {
            const key = ciKey(g.ref, g.head);
            const heldText = heldBack.get(key);
            if (heldText && !ci.has(key)) {
              if (this.now() - (this.ciSeen.get(key)?.at ?? 0) < HELD_BACKSTOP_MS || heldReadsLeft <= 0) {
                ci.set(key, { done: false, text: heldText, queued: true, ...(g.head ? { head: g.head } : {}) });
                continue;
              }
              heldReadsLeft--;
            } else if (heldText) continue;
          }
          // A pull request several requests wait on is read once, on the first one's person's token.
          // w907: its head and mergeability, for a ci gate and for a pr gate its worker set itself. Read first (w3758): the
          // CI read takes its state and head from it instead of asking GitHub again.
          if ((g.kind === 'ci' || (g.kind === 'pr' && g.by.startsWith('worker ') && !g.ciHold)) && !health.has(g.ref)) health.set(g.ref, await this.healthOf(g.ref, this.d.githubPerson?.(w)));
          // w3786: read per commit waited on, so a wait at a new head never takes the old head's reading.
          if (g.kind === 'ci' && !ci.has(ciKey(g.ref, g.head))) ci.set(ciKey(g.ref, g.head), await this.ciOf(g.ref, this.d.githubPerson?.(w), health.get(g.ref), g.head, scaleMode === 'on'));
          else if (g.kind === 'pr' && !pr.has(g.ref)) pr.set(g.ref, await this.prOf(g.ref, this.d.githubPerson?.(w), gateSetAt.get(g.ref.toLowerCase())));
        }
      }
      // w7945 / w11371: the CI waits a hold set aside are read too: one that finished other than cancelled (it passed or failed)
      // or whose pull request conflicts gets its gates back now, so the verdicts below wake its worker in this look, as without a hold.
      // w11371: skip massMerged gates (already merged, waiting on trunk check), never use fastActive (30s) for held PRs, and pace
      // uncached/stale reads across ticks so a mass-merge hold with 100+ held PRs never stalls BlockerWatch/CiQueueWatch for 10+ min.
      this.phase = 'heldReads';
      const heldReads = blocked.flatMap((w) => (w.ciHeld?.gates ?? []).filter((g) => g.kind === 'ci' && g.ref && !g.massMerged).map((g) => ({ w, g })));
      let heldCiReadsLeft = Math.max(10, Math.ceil(heldReads.length / (HELD_BACKSTOP_MS / EVERY_MS)));
      const heldFast = scaleMode === 'on' && heldReads.length <= 10;
      for (const { w, g } of heldReads) {
        const key = ciKey(g.ref!, g.head);
        if (ci.has(key)) continue;
        const seen = this.ciSeen.get(key);
        const heldBackText = scaleMode !== 'off' ? this.d.ciQueue?.isHeldBack?.(g.ref!, g.head) : undefined;
        const interval = heldBackText ? HELD_BACKSTOP_MS : heldFast ? CI_ACTIVE_EVERY_MS : CI_EVERY_MS;
        if (seen && this.now() - seen.at < interval) {
          if (!health.has(g.ref!) && this.healthSeen.has(g.ref!)) health.set(g.ref!, this.healthSeen.get(g.ref!)!.state);
          ci.set(key, seen.state);
          continue;
        }
        if (heldCiReadsLeft <= 0) {
          if (!health.has(g.ref!) && this.healthSeen.has(g.ref!)) health.set(g.ref!, this.healthSeen.get(g.ref!)!.state);
          if (seen) ci.set(key, seen.state);
          else if (heldBackText) ci.set(key, { done: false, text: heldBackText, queued: true, ...(g.head ? { head: g.head } : {}) });
          continue;
        }
        heldCiReadsLeft--;
        if (!health.has(g.ref!)) health.set(g.ref!, await this.healthOf(g.ref!, this.d.githubPerson?.(w)));
        if (!ci.has(key)) ci.set(key, await this.ciOf(g.ref!, this.d.githubPerson?.(w), health.get(g.ref!), g.head, heldFast && !heldBackText));
      }
      this.phase = 'judge';
      // w9702 / w11371: a run FF Factory's CI queue or a hold cancelled reads as waiting, not done, so its worker sleeps on;
      // while the queue is not looking (FF Factory stopped, an error) the cancel reads as a cancel. Never hide a conflict with main.
      if (this.d.ciQueue) {
        for (const [key, r] of ci) {
          const at = key.lastIndexOf('@');
          const ref = at < 0 ? key : key.slice(0, at);
          const hl = health.get(ref);
          if (r?.cancelled && hl?.state === 'open' && hl.conflict) continue;
          const head = (at < 0 ? undefined : key.slice(at + 1)) || r?.head;
          const text = this.d.ciQueue.hold(ref, head, r);
          if (text) ci.set(key, { done: false, text, ...(isHeldBackText(text) ? { queued: true as const } : {}), ...(r?.head ? { head: r.head } : {}) });
        }
      }
      // w7760: GitHub's status, only while some head has no run (the one case it changes), from its cache most looks; read
      // before the held waits are judged, so they see this look's status as the live ones do.
      this.ghStatus = [...ci.values()].some((c) => c?.none) ? await this.d.githubStatus?.().catch(() => undefined) : undefined;
      // Released by the ordinary verdict of the held gate itself (its own start time, so a hung run's 6 h, an unreadable
      // read's and a missing run's clocks run on while it is held), for anything but runs read cancelled that did not run
      // long (ranLong: a time-limit hang is released, as without a hold). A reading done other than cancelled for
      // RESUME_SWEEP_MS is released too, as the sweep below wakes a live wait on it (a PR merged at a head someone moved).
      const heldFacts = this.facts(ci, pr, health);
      const tickNow = this.now();
      const seenKey = (g: WorkBlocker, r: CiState) => `${g.by}|${ciKey(g.ref!, g.head)}|${r.cancelId ?? r.text}`;
      let ranLongDirty = false;
      for (const w of blocked) {
        for (const g of w.ciHeld?.gates ?? []) {
          const r = g.kind === 'ci' && g.ref ? ci.get(ciKey(g.ref, g.head)) : undefined;
          if (!r?.done || !r.cancelled || !r.ranLong) continue;
          const k = seenKey(g, r);
          const cid = r.cancelId ?? r.text;
          // w11371: a gate already held as heldCancelled for this cancelId (or legacy heldCancelled with no heldCancelId yet)
          // was already caught before a restart: seed ranLongSeen strictly before g.at so it stays held across restarts.
          if (g.heldCancelled && (!g.heldCancelId || g.heldCancelId === cid)) {
            const beforeAt = Math.min(tickNow, (Date.parse(g.at) || tickNow) - 1);
            const cur = this.ranLongSeen.get(k);
            if (cur === undefined || cur > beforeAt) {
              this.ranLongSeen.set(k, beforeAt);
              ranLongDirty = true;
            }
          } else if (!this.ranLongSeen.has(k)) {
            this.ranLongSeen.set(k, tickNow);
            ranLongDirty = true;
          }
        }
        for (const g of gatesOf(w)) {
          const r = g.kind === 'ci' && g.ref ? ci.get(ciKey(g.ref, g.head)) : undefined;
          if (r?.done && r.cancelled && r.ranLong && !this.ranLongSeen.has(seenKey(g, r))) {
            this.ranLongSeen.set(seenKey(g, r), tickNow);
            ranLongDirty = true;
          }
        }
      }
      for (const [key, t] of this.ranLongSeen) {
        const r = ci.get(key.split('|')[1]);
        if (tickNow - t > 86_400_000 || (r && !r.done)) {
          this.ranLongSeen.delete(key);
          ranLongDirty = true;
        }
      }
      if (ranLongDirty) this.d.store.putSettings?.({ ranLongSeen: Object.fromEntries(this.ranLongSeen) });
      // A ranLong cancel is held only for a wait its setter set after it was first read on one of theirs (woken once already),
      // or a wait already held in w.ciHeld as heldCancelled for the same cancelId (w11371: survives portal restarts).
      const heldCancel = (r: CiState | undefined, g: WorkBlocker) => {
        if (!r?.done || !r.cancelled) return false;
        if (!r.ranLong) return true;
        if (g.heldCancelled && (!g.heldCancelId || g.heldCancelId === (r.cancelId ?? r.text))) return true;
        const seen = g.ref ? this.ranLongSeen.get(seenKey(g, r)) : undefined;
        // Strictly after: a wait given back in this look (its `at` is now) is not caught again in it.
        return seen !== undefined && (Date.parse(g.at) || 0) > seen;
      };
      const isMergedCi = (r: CiState | undefined, hl: PrHealth | undefined) => hl?.state === 'merged' || !!r?.merged || / is merged$/i.test(r?.text ?? '');
      const wouldWake = (w: WorkItem, g: WorkBlocker) => {
        if (this.gameWaits(w, g)) return false; // w11793: green, but its merge waits for a reviewer
        const r = g.ref ? ci.get(ciKey(g.ref, g.head)) : undefined;
        const hl = g.ref ? health.get(g.ref) : undefined;
        // w11362: a PR merged during a mass-merge hold waits on the hold's full trunk check instead of waking at merge time.
        if (w.ciHeld && this.d.orchestrators.isMassMergeHold?.(w.ciHeld.hold) && isMergedCi(r, hl)) return false;
        if (heldCancel(r, g) && !(hl?.state === 'open' && hl.conflict)) return false;
        // w9701: a run that failed on its trunk-red hold's break is the trunk's failure, not the worker's: it stays held.
        if (r?.done && r.failed && !r.cancelled && !(hl?.state === 'open' && hl.conflict) && this.d.orchestrators.brokeOnTrunk?.(w, r.head ?? g.head)) return false;
        if (g.ref && r?.done && !r.cancelled && tickNow - (this.ciDoneAt.get(ciKey(g.ref, g.head)) ?? tickNow) >= RESUME_SWEEP_MS) return true;
        return blockerVerdict({ ...g, afterHold: undefined }, heldFacts, w.id).state === 'clear';
      };
      const readNow = (g: WorkBlocker): 'cancelled' | 'running' | 'merged' | undefined => {
        const r = g.ref ? ci.get(ciKey(g.ref, g.head)) : undefined;
        const hl = g.ref ? health.get(g.ref) : undefined;
        if (isMergedCi(r, hl)) return 'merged';
        return heldCancel(r, g) ? 'cancelled' : r && !r.done && !r.none ? 'running' : undefined;
      };
      const cancelIdOf = (g: WorkBlocker): string | undefined => {
        const r = g.ref ? ci.get(ciKey(g.ref, g.head)) : undefined;
        return r?.done && r.cancelled ? (r.cancelId ?? r.text) : undefined;
      };
      // This look's clock (review 10): a wait given back now is stamped tickNow, never a later millisecond that heldCancel
      // would take for a re-block after the cancel was seen.
      for (const [id, why] of this.d.orchestrators.ciHoldRelease?.(wouldWake, readNow, tickNow, cancelIdOf) ?? []) did.set(id, why);
      // w7945: a CI wait in a held repo whose runs were only cancelled waits for the hold's PRs, before any gate clears below.
      // A pull request that conflicts or closed unmerged is not caught: its verdict wakes its worker with what to do.
      // w11362: a PR merged during an active mass-merge hold is passed as `{ done: true, merged: true }` so ciHoldCatch holds it on the trunk check.
      for (const [id, why] of this.d.orchestrators.ciHoldCatch?.((ref, head, g) => {
        const hl = health.get(ref);
        const r = ci.get(ciKey(ref, head));
        if (isMergedCi(r, hl)) return { done: true, merged: true as const, ...(r?.head ? { head: r.head } : {}) };
        return (hl && (hl.state !== 'open' || hl.conflict)) || (r?.ranLong && !heldCancel(r, g)) ? undefined : r;
      }) ?? []) did.set(id, why);
      // w11691: a red run says what failed in its worker's wake, or waits asleep for the open fix of tests that are not its own.
      this.phase = 'red runs';
      await this.readReds(ci, health);
      this.phase = 'judge';
      // w1094: what each pull request's checks say now, on its gates, so a gate still open says why in the ledger.
      for (const [key, state] of ci) {
        if (!state) continue;
        await breathe();
        this.d.orchestrators.noteCiRead?.(key.split('@')[0], state.text, { head: key.split('@')[1], ...(state.queued ? { queued: true } : {}) });
      }
      // w3758: a read GitHub's rate limit refused pauses the gate (it never clears it), once in each waiting request's log.
      for (const ref of new Set([...ci.keys(), ...pr.keys()])) {
        const f = this.ciFailing.get(ref)?.rateLimited ? this.ciFailing.get(ref) : this.prFailing.get(ref)?.rateLimited ? this.prFailing.get(ref) : undefined;
        if (!!f === this.paused.has(ref)) continue;
        if (f) this.paused.add(ref);
        else this.paused.delete(ref);
        this.d.orchestrators.noteReadPaused?.(ref, f ? `paused: GitHub's rate limit refused the read of ${ref} (${f.why}); FF Factory keeps waiting and reads it again when the limit refills` : undefined);
      }
      const facts = this.facts(ci, pr, health);
      // w9032: a request the ledger stalled because a request it waits on stalled (blockerStuck) is Blocked on it again once
      // that one moves: w8486 sat Stalled, read as waiting on lothsahn through w8965's old "waiting on lothsahn to pick" line,
      // after lothsahn answered w8965 and it ran again. Only request gates: theirs is the only stall that can end so.
      for (const { id, status } of this.d.store.work.values()) {
        if (status !== 'stalled') continue;
        await breathe();
        const w = this.d.store.work.get(id);
        if (w?.status !== 'stalled' || w.stalled?.kind !== 'blocked') continue;
        const gates = w.stalled.gates ?? gatesOf(w);
        if (!gates.length || !gates.every((g) => g.kind === 'request')) continue;
        const verdicts = gates.map((g) => blockerVerdict(g, facts, w.id));
        if (verdicts.some((v) => v.state === 'stuck' || v.state === 'decide')) continue;
        // w11534: a ledger that cannot be read says nothing moved, so the stall stands. But one an older portal set only because
        // it could not find the request in its own half of the ledger was never true: that wait is put back at once.
        if (verdicts.some((v) => v.unread) && !/ is not in the ledger$/.test(w.stalled.reason)) continue;
        if (this.d.orchestrators.blockerMoving(w.id, verdicts.map((v) => v.why).join('; '))) did.set(w.id, `moving: ${verdicts.map((v) => v.why).join('; ')}`);
      }
      await breathe();
      for (const [id, why] of this.oneWakePerPr(blocked, facts)) did.set(id, why);
      // w7760: a request that left Blocked by any route forgets the incident its log named.
      for (const id of this.incidentNoted.keys()) if (!blocked.some((w) => w.id === id)) this.incidentNoted.delete(id);
      // Returns whether it acted on the request (a gate cleared, stuck or to decide).
      const judge = async (w: WorkItem): Promise<boolean> => {
        // One request that throws does not hold up the others (w1094: a throw ended the whole look).
        try {
          const live = this.d.store.work.get(w.id);
          if (!live || live.status !== 'blocked' || !live.blocked) return false;
          // Every gate (w754): the request starts only when all have cleared. One that is stuck or closed without delivering
          // decides it at once; the cleared ones are dropped as they clear.
          const gates = gatesOf(live).map((g) => ({ g, v: blockerVerdict(g, facts, live.id) }));
          this.noteIncident(live, gates);
          const bad = gates.find((x) => x.v.state === 'stuck') ?? gates.find((x) => x.v.state === 'decide');
          const cleared = gates.filter((x) => x.v.state === 'clear');
          if (bad?.v.state === 'stuck') this.d.orchestrators.blockerStuck(live.id, bad.v.why, bad.g);
          else if (bad) this.d.orchestrators.blockerDecide(live.id, bad.v.why, bad.g);
          else if (cleared.length === gates.length) await this.clearAll(live, gates.map((x) => x.g), cleared.map((x) => x.v.why).join('; '), ci);
          else if (cleared.length) await this.clearSome(live, gates, cleared, ci);
          else return false;
          const was = bad ?? cleared[0];
          did.set(live.id, `${bad ? was.v.state : 'clear'}: ${(bad ? [bad] : cleared).map((x) => x.v.why).join('; ')}`);
          return true;
        } catch (e) {
          console.warn(`blocker watch: ${w.id}: ${(e as Error).message}`);
          return false;
        }
      };
      const seenAt = new Map<string, number>();
      for (const w of blocked) {
        await breathe();
        seenAt.set(w.id, this.mergedThisLook.size);
        await judge(w);
      }
      // w7730: a request judged before the merge-on-green pilot merged the PR it waits on, in this same look, is judged again
      // on the merge (w7631 on ffu#1474, which w7603's gate merged at 15:53Z on 2026-12-02).
      // Only the requests judged before a merge they wait on (seenAt: how many merges there were when each was judged); a
      // request with other gates that cleared at its first judging (clearSome) is judged again too, on what is left.
      if (this.mergedThisLook.size) {
        const after = (w: WorkItem) => [...this.mergedThisLook.keys()].slice(seenAt.get(w.id) ?? 0);
        for (const w of blocked) {
          const late = after(w);
          const live = this.d.store.work.get(w.id);
          if (!late.length || !live || !gatesOf(live).some((g) => g.kind === 'pr' && g.ref && late.includes(g.ref.toLowerCase()))) continue;
          await breathe();
          await judge(w);
        }
      }
      // w2357: a wait cycle (A Blocked on B, B Blocked on A) clears by itself never: the side that can act is resumed, and it
      // is logged. w2335 and its timed leg w2338 waited on each other until the 4-hourly unjam sweep found them.
      await breathe();
      for (const cycle of waitCycles(this.d.store.work.values(), (w) => this.saysWaitsOn(w))) {
        try {
          const brk = cycleBreak(cycle, facts);
          const w = brk && this.d.store.work.get(brk.id.toLowerCase());
          if (!brk || !w || w.status !== 'blocked') continue;
          console.warn(`blocker watch: CYCLE: ${[...cycle, cycle[0]].join(' -> ')}: resuming ${brk.id} (${brk.why})`);
          if (gatesOf(w).length === 1) this.d.orchestrators.unblock(w.id, brk.why);
          else this.d.orchestrators.gatesCleared(w.id, [brk.gate], brk.why);
          did.set(w.id, `cycle: ${brk.why}`);
        } catch (e) {
          console.warn(`blocker watch: CYCLE: ${cycle.join(', ')}: ${(e as Error).message}`);
        }
      }
      await breathe();
      for (const [id, why] of this.tellPrConflicts(health)) did.set(id, why);
      for (const [id, why] of await paced(this.flagDeadWaitSteps())) did.set(id, why);
      // w1094, the backstop: a request still Blocked on CI that finished more than RESUME_SWEEP_MS ago (the clearing above
      // threw for it) is said loudly, once, and its CI gate is cleared again.
      const now = this.now();
      // w3796: keyed like the readings (ref@head, w3786), and only for what was read this pass: w3753's wait set before
      // d24c7e7 had no head, finished at 04:08Z on 2026-11-09 and left its bare "ffu#533" entry, which nothing deleted any
      // more, so its new wait at 98b6c01 was swept at once at 04:24Z and 04:26Z ("finished 16 min ago (1 of 1 workflow runs
      // ... still running)").
      for (const key of this.ciDoneAt.keys()) if (!ci.has(key)) this.ciDoneAt.delete(key);
      for (const [key, state] of ci) {
        if (!state?.done) this.ciDoneAt.delete(key);
        else if (!this.ciDoneAt.has(key)) this.ciDoneAt.set(key, now);
      }
      for (const { id, status } of this.d.store.work.values()) {
        if (status !== 'blocked') continue;
        await breathe();
        const w = this.d.store.work.get(id);
        if (w?.status !== 'blocked') continue;
        // w7945: a CI wait given back after a hold, whose runs are only cancelled, waits CI_RERUN_WAIT_MS for their re-run first.
        const g = gatesOf(w).find((x) => x.kind === 'ci' && x.ref && !this.gameWaits(w, x) && ci.get(ciKey(x.ref, x.head))?.done && now - (this.ciDoneAt.get(ciKey(x.ref, x.head)) ?? now) >= RESUME_SWEEP_MS && !(x.afterHold && ci.get(ciKey(x.ref, x.head))?.cancelled && now - (Date.parse(x.afterHold.at) || now) < CI_RERUN_WAIT_MS));
        if (!g) continue;
        const doneAt = this.ciDoneAt.get(ciKey(g.ref!, g.head))!;
        const text = ci.get(ciKey(g.ref!, g.head))?.text ?? `CI on ${g.ref} finished`;
        const key = `${w.id}@${g.ref}`;
        if (!this.swept.has(key)) console.warn(`blocker watch: SWEEP: ${w.id} is still Blocked on CI on ${g.ref}, which finished ${Math.round((now - doneAt) / 60_000)} min ago (${text}); clearing it again`);
        this.swept.add(key);
        try {
          if (gatesOf(w).length === 1) this.d.orchestrators.unblock(w.id, text);
          else this.d.orchestrators.gatesCleared(w.id, [g], text);
          did.set(w.id, `sweep: cleared CI that finished: ${text}`);
        } catch (e) {
          console.warn(`blocker watch: SWEEP: ${w.id}: ${(e as Error).message}`);
        }
      }
      // w1094: a worker a gate's clearing resumed that never took the message is resumed again (Orchestrators.sweepResumes).
      await breathe();
      const swept = this.d.orchestrators.sweepResumes?.((sid) => this.d.queued?.(sid) ?? false);
      if (swept) for (const [id, what] of swept) did.set(id, `sweep: ${what}`);
      // w11607: a check-in kept while its worker's computer was away or held goes when that computer takes it, or is dropped.
      for (const [id, what] of this.d.orchestrators.sweepKeptCheckIns?.() ?? []) did.set(id, `kept check-in: ${what}`);
      // w1841: a worker whose report waits on a machine's bench lock, with nothing else to bring it back, is told it is free.
      await breathe();
      for (const [id, what] of this.d.benchResume?.() ?? []) did.set(id, `bench: ${what}`);
      await breathe();
      // w10772: the loop goes free between two workers.
      if (this.d.awayMove) for (const [id, what] of await paced(this.d.awayMove())) did.set(id, `away: ${what}`);
      // Conditional decisions (w830): a person's "close it once #1314 merges", carried out or dropped when the fact is met.
      const decided = [...this.d.store.work.values()].filter((w) => w.conditional?.length);
      for (const w of decided) for (const c of w.conditional!) if (c.when.kind !== 'request_done' && !pr.has(c.when.ref)) pr.set(c.when.ref, await this.prOf(c.when.ref));
      const cfacts = { now: this.now(), work: (id: string) => findWork(this.d.store, id), unread: (id: string) => unreadWork(this.d.store, id), pr: (ref: string) => this.mergedThisLook.get(ref.toLowerCase()) ?? pr.get(ref) };
      for (const w of decided) {
        await breathe();
        for (const c of [...(this.d.store.work.get(w.id)?.conditional ?? [])]) {
          const v = conditionalVerdict(c, cfacts);
          if (v.state === 'wait') continue;
          if (v.state === 'run') this.d.orchestrators.carryOutConditional(w.id, c.id, v.why);
          else this.d.orchestrators.dropConditional(w.id, c.id, v.why);
          did.set(c.id, `${v.state}: ${v.why}`);
        }
      }
      // w2217: a request left undecided past the bound is offered to the dispatcher again, once. Not one of the blocked
      // requests this map is about: its log line and the journal say it.
      await breathe();
      this.d.orchestrators.undecidedBound?.();
      await breathe();
      // Timed work waiting on a computer that takes no timed runs (w1872): re-placed first, so the room flag below can start it.
      for (const id of this.d.orchestrators.replaceNoTimedWaits?.() ?? []) did.set(id, 're-placed: timed work off a computer that takes no timed runs');
      // A Queued timed leg (w1969, w2048, w2055): started on an idle computer, pre-empted onto a small one, or re-queued by priority.
      await breathe();
      for (const id of await this.d.orchestrators.timedLegBoundSliced?.() ?? []) did.set(id, 'timed leg: started, pre-empted or re-queued (w2055)');
      // A Steam pair run on a fleet short of computers signed in to Steam (w2459): Blocked on that, not Queued.
      await breathe();
      for (const id of this.d.orchestrators.holdSteamPairs?.() ?? []) did.set(id, 'blocked: too few computers signed in to Steam for its pair run (w2459)');
      // w6769: the steps below read places() and the claims once between them, again only after one saved or dropped a
      // request (Store.workRev) or said it changed one. w10866: and again after a yield, which lets the event loop go between
      // two of the three; roomFacts and the flags it leads to stay in one stretch.
      const tail = function* (this: BlockerWatch): Generator<void, void> {
        let rev = this.d.store.workRev;
        const after = (ids: readonly unknown[]) => {
          if (ids.length || this.d.store.workRev !== rev) this.d.placementChanged?.();
          rev = this.d.store.workRev;
        };
        // w6687 stage 1: machine exclusions that cite no live hold, config rule, capability or person's words are logged, not dropped.
        // Its own catch (w6697 review): a throw in the audit must not skip the pair cut and the room flag below.
        let audited: string[] = [];
        try {
          audited = this.d.orchestrators.auditExclusions?.() ?? [];
          for (const id of audited) did.set(id, 'a machine exclusion that cites no live reason: logged, or dropped under config placement.exclusions enforce (w6687, w6754)');
        } catch (e) {
          console.warn(`blocker watch: exclusion audit (w6687): ${(e as Error).message}`);
        }
        after(audited);
        yield;
        // w4618: a Queued pair run that one computer runs (no reason to need computers at once) is cut to one leg, once.
        const cut = this.d.orchestrators.cutDefaultPairs?.() ?? [];
        for (const id of cut) did.set(id, 'cut to one leg: a pair run with no reason to need computers at once (w4618)');
        after(cut);
        yield;
        // Queued with room (w643): the same room test the page and decide_work queue read, for game work and for agent-slot work (w1098).
        const room: RoomNow | undefined = this.d.roomFacts?.() ?? (this.d.room ? { game: this.d.room(), agent: [], held: [] } : undefined);
        if (room && (room.game.length || room.agent.length || room.reserved?.length)) for (const id of this.d.orchestrators.flagQueuedWithRoom(room)) did.set(id, 'flagged: queued while a computer has room');
      };
      await breathe();
      await runSliced(tail.call(this), this.placesSliceMs, this.d.placementOnce);
    } catch (e) {
      console.warn(`blocker watch: ${(e as Error).message}`);
    } finally {
      if (this.tickGen === gen) {
        const took = this.now() - tickStart;
        if (took >= BLOCKER_SLOW_MS) console.log(`blocker watch: slow tick finished in ${Math.round(took / 1000)}s`);
        this.busy = false;
        this.phase = '';
      }
    }
    if (this.again) {
      this.again = false;
      this.kick();
    }
    return did;
  }

  /**
   * w4925: open pair runs whose recorded commit CI failed to compile, each ended by Orchestrators.pairDidNotCompile with
   * the `error CS` lines. A commit is read at most every COMPILE_READ_MS until its runs finish, then never again.
   */
  private async compileFailedPairs(): Promise<[string, string][]> {
    const out: [string, string][] = [];
    if (!this.d.compile || !this.d.orchestrators.pairDidNotCompile) return out;
    const now = this.now();
    for (const w of [...this.d.store.work.values()]) {
      const sha = w.pair?.commit;
      if (!sha || !isOpen(w)) continue;
      const repo = w.pair!.pr?.split('#')[0] || GAME_REPO;
      const key = `${repo.toLowerCase()}@${sha.toLowerCase()}`;
      let seen = this.compileSeen.get(key);
      if (!seen || (!seen.done && now - seen.at >= COMPILE_READ_MS)) {
        let v: CompileVerdict | undefined;
        try {
          v = await this.d.compile(repo, sha, this.d.githubPerson?.(w));
        } catch (e) {
          console.warn(`blocker watch: ${w.id}: CI of ${sha.slice(0, 10)} unread: ${clipLine((e as Error).message, 200)}`);
        }
        seen = { at: now, done: !!v?.done || !!v?.lines?.length, ...(v?.lines?.length ? { lines: v.lines } : {}), ...(v?.run ? { run: v.run } : {}) };
        this.compileSeen.set(key, seen);
      }
      if (!seen.lines?.length) continue;
      const why = this.d.orchestrators.pairDidNotCompile(w.id, sha, seen.lines, seen.run);
      if (why) out.push([w.id, why]);
    }
    for (const [k, v] of this.compileSeen) if (now - v.at > 24 * 3600_000) this.compileSeen.delete(k);
    return out;
  }

  /**
   * Every gate cleared: unblock, unless it is the merge-on-green pilot's (w2045) and its CI is green. Then FF Factory merges the
   * pull request itself at the head the worker pushed, and files the worker's report (Orchestrators.mergedOnGreen), with no
   * model turn. Red CI, a reading that is not green (unreadable, closed), or a merge GitHub refuses: unblocked as without it,
   * and the worker hears why.
   */
  private async clearAll(w: WorkItem, gates: readonly { kind: string; ref?: string; head?: string; mergeOnGreen?: { head: string; headRef?: string } }[], why: string, ci: ReadonlyMap<string, CiState | undefined>) {
    const g = gates.length === 1 && gates[0].kind === 'ci' && gates[0].ref && gates[0].mergeOnGreen ? gates[0] : undefined;
    if (!g || !this.d.orchestrators.mergedOnGreen) return this.d.orchestrators.unblock(w.id, why);
    if (ownMerge(g, ci.get(ciKey(g.ref!, g.head)))) return this.finishMerge(w, g.ref!, why);
    if (!ci.get(ciKey(g.ref!, g.head))?.green) return this.d.orchestrators.unblock(w.id, `${why}; FF Factory did not merge it (the checks are not all green), and the report you left with merge_on_green was not filed`);
    let unchecked: string | undefined;
    if (this.gameWaits(w, g)) return;
    try {
      await this.ownedAtMerge(w, g);
      if (await this.gameHeld(w, g)) return;
      const fresh = await this.checkFreshBeforeMerge(w, g);
      if (fresh.defer) return;
      unchecked = fresh.why;
      // On disk before GitHub is asked (w11565): a portal killed in between knows the merge as its own at its next start.
      if (this.d.orchestrators.mergeBegun && !(await this.d.orchestrators.mergeBegun(w.id, g as WorkBlocker))) return;
      await (this.d.merge ? this.d.merge(g.ref!, g.mergeOnGreen!.head, this.d.githubPerson?.(w)) : ghMerge(g.ref!, g.mergeOnGreen!.head, ghRunner(this.d.githubPerson?.(w), `the merge of ${g.ref}`), this.d.evidenceScript));
    } catch (e) {
      const said = clipLine((e as Error).message, 1200);
      if (this.retryMerge(w, g.ref!, said, unchecked)) return;
      console.warn(`blocker watch: ${w.id}: merge on green of ${g.ref} failed${unchecked ? ` (${unchecked})` : ''}: ${said}`);
      return this.d.orchestrators.unblock(w.id, `${why}; FF Factory tried to merge it: ${said}. ${this.afterRefusal(w, g as WorkBlocker, said)}`);
    }
    this.logUnchecked(w, g, unchecked);
    // Merged: its state is read back from GitHub (noteMerged, w7730) and other gates on it judged on that.
    this.mergeTries.delete(`${w.id} ${g.ref}`);
    this.freshRechecks.delete(`${w.id} ${g.ref}`);
    this.d.orchestrators.mergedOnGreen(w.id, why);
    await this.noteMerged(g.ref!, this.d.githubPerson?.(w));
  }

  /** w11565: a merge FF Factory began and was stopped in the middle of (ownMerge): the rest of it, the report included. */
  private async finishMerge(w: WorkItem, ref: string, why: string, g?: WorkBlocker) {
    console.log(`blocker watch: ${w.id}: ${ref} was merged by FF Factory before it was stopped; finishing that merge now (w11565)`);
    this.d.orchestrators.mergedOnGreen!(w.id, `${why}; FF Factory merged it, and was stopped before it read GitHub's answer`, g);
    await this.noteMerged(ref, this.d.githubPerson?.(w));
  }

  /**
   * w10154: before merge-on-green merges a PR, check whether the trunk moved in overlapping src/ crates since its green
   * gate started. `defer`: the merge waits (the branch was updated for the fast recheck). Else merge now;
   * `why` (w11156) says why without a further recheck and how many it used, for the one journal line of the merge
   * (logUnchecked), and is absent for a repo without the check.
   * w11479: at the recheck cap a text check of both diffs (server/clashCheck.ts) may still ask for one recheck more, once:
   * the count then stands above the cap. w11697: so may the same source files changed by a trunk 3 or more merges on
   * (server/staleFiles.ts); the two share that one recheck.
   * Throws on a merge conflict so afterRefusal keeps the report and wakes the worker to resolve it.
   */
  private async checkFreshBeforeMerge(w: WorkItem, g: { ref?: string; head?: string; mergeOnGreen?: { head: string; headRef?: string; rechecks?: number } }): Promise<{ defer: true } | { defer: false; why?: string }> {
    const m = CI_REF.exec(g.ref ?? '');
    if (!m || !g.mergeOnGreen) return { defer: false };
    const c = repoCi(m[1]);
    if (!this.d.freshCheck && (!c?.freshBeforeMerge || this.d.merge)) return { defer: false };
    const maxRechecks = this.d.freshRecheckMax?.() ?? MAX_FRESH_RECHECKS;
    const key = `${w.id} ${g.ref}`;
    const n = Math.max(this.freshRechecks.get(key) ?? 0, g.mergeOnGreen.rechecks ?? 0);
    const mergeNow = (why: string) => ({ defer: false as const, why: `without a further freshness recheck: ${why}; rechecks used ${n}/${maxRechecks}` });
    if (this.d.orchestrators.ciQueuePaused?.(m[1])) return mergeNow('the CI queue is paused (a CI hold is on)');
    // w10234: a PR fixing a red trunk (build, test, or automatic revert) must merge on its first green run without trunk-merge restarts.
    if (this.d.orchestrators.isTrunkFixWork?.(w, m[1], Number(m[2]), g.mergeOnGreen.headRef)) return mergeNow('it fixes a red trunk');
    if (!maxRechecks) return mergeNow('automatic rechecks are off (ciFreshRecheckMax 0)');
    const atCap = n >= maxRechecks;
    if (n > maxRechecks) return mergeNow('the recheck cap is reached');
    const person = this.d.githubPerson?.(w);
    const head = g.mergeOnGreen.head;
    const pr = Number(m[2]);
    // w11691: this may merge the trunk into the branch, which never moves under its worker: the merge waits for it.
    const use = this.d.orchestrators.branchInUse?.(g.ref!, head);
    if (use) {
      const was = this.freshInUse.get(key);
      const since = was && sameCommit(was.head, head) ? was.at : undefined;
      if (since === undefined) {
        // Nothing to merge in: no branch moves, so nothing waits. Read once, as the wait starts.
        const fresh = atCap ? undefined : this.d.freshAssess ? await this.d.freshAssess(g.ref!, head, person) : this.d.freshCheck ? undefined : await assessPreMergeFreshness(ghRunner(person, `freshness check of ${g.ref}`), c!, pr, head);
        if (fresh?.action === 'merge') return mergeNow(fresh.why ?? 'the freshness check found nothing stale');
        this.freshInUse.set(key, { at: this.now(), head });
        console.log(`blocker watch: ${w.id}: ${g.ref} is green and stale, and ${use.why}: its merge waits for that`);
        return { defer: true };
      }
      if (this.now() - since < IN_USE_WAKE_MS) return { defer: true };
      this.freshInUse.delete(key);
      throw new Error(`not merged: ${use.why}, for an hour now; push them or finish, then merge`);
    }
    this.freshInUse.delete(key);
    let res: ClashCheckResult & StaleCheckResult = { action: 'merge' };
    if (!atCap) res = this.d.freshCheck ? await this.d.freshCheck(g.ref!, head, person) : await checkPreMergeFreshness(ghRunner(person, `freshness check of ${g.ref}`), c!, pr, head);
    else {
      if (this.d.clashCheckOn?.() !== false) {
        if (this.d.clashCheck) res = await this.d.clashCheck(g.ref!, head, person);
        else if (!this.d.freshCheck) res = await checkClashAtCap(ghRunner(person, `clash check of ${g.ref}`), c!, pr, head);
      }
      if (res.action === 'merge' && !res.clashes?.length && this.d.staleFilesOn?.() !== false) {
        if (this.d.staleCheck) res = await this.d.staleCheck(g.ref!, head, person);
        else if (!this.d.freshCheck) res = await checkStaleAtCap(ghRunner(person, `stale files check of ${g.ref}`), c!, pr, head);
      }
    }
    if (res.clashes?.length) console.log(clashFlagLine({ route: 'merge-on-green', pr: g.ref!, head, types: clashTypes(res.clashes), request: w.id, detail: res.clashes.map((x) => x.text).join('; ') }));
    if (res.stale) console.log(staleHeldLine({ route: 'merge-on-green', pr: g.ref!, head, request: w.id, ...res.stale }));
    if (atCap && res.action === 'merge') return mergeNow('the recheck cap is reached');
    if (res.action === 'merge') return mergeNow(res.why ?? 'the freshness check found nothing stale');
    if (res.action === 'conflict') throw new Error(`not merged: Pull request is not mergeable (${res.why})`);
    if (!this.d.orchestrators.moveCiHead) return mergeNow(`stale (${res.why}), but its CI wait cannot be moved to the new head`);
    this.freshRechecks.set(key, n + 1);
    this.d.orchestrators.moveCiHead(g.ref!, g.mergeOnGreen.head, res.newHead, { by: 'fresh-before-merge', recheck: true });
    console.log(`blocker watch: ${w.id}: ${g.ref} stale before merge (${res.why}); merged trunk -> ${res.newHead.slice(0, 10)} for fast recheck (${n + 1}/${maxRechecks}${atCap ? `, one more for ${res.stale ? 'the same source files changed' : 'a possible type clash'}` : ''})`);
    return { defer: true };
  }

  /**
   * w11156: the one journal line of a portal merge of a repo with freshBeforeMerge, written once it merged (never per look):
   * ffu#3107 merged on 2026-12-23 on a gate older than an overlapping merge, and nothing said why it was not rechecked.
   * A merge GitHub answered with an error carries the same words in its failure line, since it may have landed.
   */
  private logUnchecked(w: WorkItem, g: { ref?: string; mergeOnGreen?: { head: string } }, why: string | undefined): void {
    if (why) console.log(`blocker watch: ${w.id}: merged ${g.ref} at ${g.mergeOnGreen!.head.slice(0, 10)} ${why}`);
  }

  /**
   * w5549: at the merge, the pull request's head is read from GitHub again (the tick's reading, healthOf) and must still be
   * the worker's own branch the gate was armed on (server/mergeOwner.ts): else it throws, and the worker merges by hand.
   */
  private async ownedAtMerge(w: WorkItem, g: { ref?: string; mergeOnGreen?: { headRef?: string } }): Promise<void> {
    const owner = this.d.ownerOnlyMerge?.(w, g.ref!);
    if (owner) throw new Error(`not merged: ${owner}`);
    const h = await this.healthOf(g.ref!, this.d.githubPerson?.(w));
    const why = mergeTimeProblem(g.ref!, h, g.mergeOnGreen?.headRef);
    if (why) throw new Error(`not merged: ${why}`);
  }

  /** w11793: a reviewer has yet to approve the game change of the very commit this gate merges: nothing to ask again. */
  private gameWaits(w: WorkItem, g: { ref?: string; mergeOnGreen?: { head: string } }): boolean {
    const held = this.d.store.work.get(w.id)?.gameReview?.merge;
    return !!held && heldForGame(this.d.store.work.get(w.id)!) && held.ref === g.ref && !!g.mergeOnGreen && sameCommit(held.head, g.mergeOnGreen.head);
  }

  /** w11793: whether the game review holds this merge for a reviewer. The gate stays: approved, the next tick merges. A declined one throws. */
  private async gameHeld(w: WorkItem, g: { ref?: string; mergeOnGreen?: { head: string } }): Promise<boolean> {
    const a = await this.d.orchestrators.gameMergeCheck?.(g.ref!, { works: [w], userId: this.d.githubPerson?.(w), head: g.mergeOnGreen!.head });
    if (!a?.hold) return false;
    if (a.wait) return true;
    throw new Error(`not merged: ${gameMergeSaid(g.ref!, a)}`);
  }

  /**
   * w4531: GitHub failed the merge on green with a transient error (a 502, "GraphQL: Something went wrong", a timeout):
   * the gate stays and the next tick tries again, up to MERGE_TRIES tries, before the worker is resumed to merge it by
   * hand. Between 2026-11-16 03:27Z and 09:40Z four merges (ffu#852, #856, #860, #862) failed so, and each resumed its
   * worker for a merge GitHub would have taken a minute later. True: wait for the next tick.
   */
  private retryMerge(w: WorkItem, ref: string, said: string, unchecked?: string): boolean {
    const key = `${w.id} ${ref}`;
    if (!transientMergeError(said)) {
      this.mergeTries.delete(key);
      return false;
    }
    const n = (this.mergeTries.get(key) ?? 0) + 1;
    if (n >= MERGE_TRIES) {
      this.mergeTries.delete(key);
      return false;
    }
    this.mergeTries.set(key, n);
    console.warn(`blocker watch: ${w.id}: merge on green of ${ref} failed (try ${n} of ${MERGE_TRIES}, transient; trying again next tick)${unchecked ? ` (${unchecked})` : ''}: ${said}`);
    return true;
  }

  /**
   * What the worker is told after GitHub refused a merge on green (w3906). Not mergeable (main moved under the pull request
   * and conflicts with it): the report it left is kept (Orchestrators.keepMergeReport) and it gets one job, the remerge, after
   * which its next blocked_on re-arms the merge with that report. Anything else (a head that moved, the Evidence check):
   * merge it by hand, as before.
   */
  private afterRefusal(w: WorkItem, g: WorkBlocker, said: string): string {
    if (!notMergeableRefusal(said) || !this.d.orchestrators.keepMergeReport) return 'Merge it yourself (ff-pr merge), then report; the report you left with merge_on_green was not filed';
    this.d.orchestrators.keepMergeReport(w.id, g, said);
    const line = conflictWakeLine('merge-on-green', g.ref!, w.id, [w.id]);
    if (line) console.log(line);
    return remergeJob(g.ref!, g.head ?? g.mergeOnGreen?.head);
  }

  /**
   * Some gates cleared while others hold the request (w754). w2153: a gate a worker left with merge_on_green, the last of that
   * worker's own, is merged on green now and its report filed (DONE for its part), though another worker's gates (a pair
   * run's other leg) still hold the request: w2146's host leg left #2524's report at 14:20Z and lost it to the client leg's
   * wait at 14:22Z. The rest clear as before (gatesCleared, which resumes a worker whose own gates have all cleared).
   */
  private async clearSome(w: WorkItem, gates: readonly { g: WorkBlocker; v: { why: string } }[], cleared: readonly { g: WorkBlocker; v: { why: string } }[], ci: ReadonlyMap<string, CiState | undefined>) {
    const by = (g: WorkBlocker) => gateSetter(g);
    const merge = this.d.orchestrators.mergedOnGreen
      ? cleared.filter((x) => x.g.kind === 'ci' && x.g.ref && x.g.mergeOnGreen && ci.get(ciKey(x.g.ref, x.g.head))?.green && by(x.g) && gates.every((y) => by(y.g) !== by(x.g) || cleared.includes(y)))
      : [];
    const own = this.d.orchestrators.mergedOnGreen ? cleared.filter((x) => x.g.ref && ownMerge(x.g, ci.get(ciKey(x.g.ref, x.g.head))) && gates.every((y) => by(y.g) !== by(x.g) || cleared.includes(y))) : [];
    const rest = cleared.filter((x) => !merge.includes(x) && !own.includes(x));
    for (const x of own) await this.finishMerge(w, x.g.ref!, x.v.why, x.g);
    for (const x of merge) {
      const g = x.g;
      let unchecked: string | undefined;
      if (this.gameWaits(w, g)) continue;
      try {
        await this.ownedAtMerge(w, g);
        if (await this.gameHeld(w, g)) continue;
        const fresh = await this.checkFreshBeforeMerge(w, g);
        if (fresh.defer) continue;
        unchecked = fresh.why;
        // As in clearAll (w11565).
        if (this.d.orchestrators.mergeBegun && !(await this.d.orchestrators.mergeBegun(w.id, g))) continue;
        await (this.d.merge ? this.d.merge(g.ref!, g.mergeOnGreen!.head, this.d.githubPerson?.(w)) : ghMerge(g.ref!, g.mergeOnGreen!.head, ghRunner(this.d.githubPerson?.(w), `the merge of ${g.ref}`), this.d.evidenceScript));
      } catch (e) {
        const said = clipLine((e as Error).message, 1200);
        if (this.retryMerge(w, g.ref!, said, unchecked)) continue;
        console.warn(`blocker watch: ${w.id}: merge on green of ${g.ref} failed${unchecked ? ` (${unchecked})` : ''}: ${said}`);
        rest.push({ g, v: { why: `${x.v.why}; FF Factory tried to merge it: ${said}. ${this.afterRefusal(w, g, said)}` } });
        continue;
      }
      this.logUnchecked(w, g, unchecked);
      this.mergeTries.delete(`${w.id} ${g.ref}`);
      this.freshRechecks.delete(`${w.id} ${g.ref}`);
      this.d.orchestrators.mergedOnGreen!(w.id, x.v.why, g);
      await this.noteMerged(g.ref!, this.d.githubPerson?.(w));
    }
    if (rest.length) this.d.orchestrators.gatesCleared(w.id, rest.map((x) => x.g), rest.map((x) => x.v.why).join('; '));
  }

  /**
   * The request an open request's idle worker last said it waits on (w2357): its newest report's still-open line for it,
   * read as the ledger reads it (shared/workState.ts requestWaitOf). A busy worker is acting, so it waits on nothing yet.
   * Only a wait that holds now counts (w2371: w2338's report "waiting for w2335's worker to send its fix commit" kept
   * waking w2335 three times between 08:54Z and 08:56Z, after w2335 had pushed it and w2338 waited only for a sandbox):
   * none while a message to the worker waits in the send queue (it was answered, and waits for capacity), and none once
   * a worker of the request it names finished a turn after that report (it was resumed on it, and blocked again).
   */
  /**
   * w6446: request `w` waits on request `on`: through its gates (a request gate, done or report, or a w5845 merge wait on
   * the request it was handed to), or its idle worker's words (saysWaitsOn), following merged requests and chains of
   * such waits a few steps. w6077 waited on w6105, which was merged into w6090.
   */
  private waitsOn(w: WorkItem, on: string): boolean {
    const target = (id: string) => followMerged(id, (x) => this.d.store.work.get(x.toLowerCase()))?.id.toLowerCase() ?? id.toLowerCase();
    const goal = target(on);
    const seen = new Set<string>();
    let front = [w];
    for (let depth = 0; depth < 6 && front.length; depth++) {
      const next: WorkItem[] = [];
      for (const x of front) {
        const ids = x.status === 'blocked' ? gatesOf(x).map(gateWaitsOn).filter((y): y is string => !!y) : x.status === 'active' ? [this.saysWaitsOn(x)].filter((y): y is string => !!y) : [];
        for (const id of ids.map(target)) {
          if (id === goal) return true;
          if (seen.has(id)) continue;
          seen.add(id);
          const t = this.d.store.work.get(id);
          if (t) next.push(t);
        }
      }
      front = next;
    }
    return false;
  }

  private saysWaitsOn(w: WorkItem): string | undefined {
    const s = newestFirst(w).map((sid) => this.d.store.sessions.get(sid)).find((x) => x?.kind === 'worker' && x.lastResult);
    if (!s || BUSY.has(s.status) || s.queuedSend) return undefined;
    const line = stillOpenIn(s.lastResult!).get(w.id.toLowerCase());
    const on = line ? requestWaitOf(line, w.id) : undefined;
    if (!on) return undefined;
    const said = Date.parse(s.lastResultAt ?? s.lastActivityAt) || 0;
    const t = this.d.store.work.get(on.toLowerCase());
    const actedSince = t?.sessionIds.some((sid) => {
      if (!onRequest(t, sid)) return false;
      const x = this.d.store.sessions.get(sid);
      return x?.kind === 'worker' && (Date.parse(x.lastResultAt ?? '') || 0) > said;
    });
    return actedSince ? undefined : on;
  }

  /** w11534: this ledger as it answers the other half's questions (server/peerLedger.ts): by the same facts a wait here is judged by. */
  ownLedger(): OwnLedger {
    const f = this.facts(new Map(), new Map(), new Map());
    return { work: this.d.store.work, delivered: (w, since, waiter) => f.deliveredSince!(w, since, waiter), reported: (w, since) => f.reportedSince!(w, since), waiters: this.outsideWaiters() };
  }

  /** w11773: a failure here raises nothing there, and never stops the lookups. */
  private outsideWaiters(): ReadonlyMap<string, WorkRaise> | undefined {
    try {
      return this.d.orchestrators.outsideWaiters?.();
    } catch (e) {
      console.warn(`blockers first: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      return undefined;
    }
  }

  private facts(ci: ReadonlyMap<string, CiState | undefined>, pr: ReadonlyMap<string, PrState | undefined>, health: ReadonlyMap<string, PrHealth | undefined>): BlockerFacts {
    const store = this.d.store;
    return {
      now: this.now(),
      work: (id) => findWork(store, id),
      ...(store.peer ? { unread: (id: string) => unreadWork(store, id) } : {}),
      // w6309 (the w6329 review): only a worker on it (onRequest) reports for it; a merged-back moved-off one clears no gate.
      reportedSince: (w: WorkItem, since: number, o?: { notCheckIn?: boolean }) =>
        store.peer?.has(w) ? store.peer.reported(w, since) : w.sessionIds.filter((sid) => onRequest(w, sid)).some((sid) => {
          const s = store.sessions.get(sid);
          if (o?.notCheckIn && this.d.checkInPending?.(sid)) return false;
          return !!s && !BUSY.has(s.status) && !!s.lastResult && (Date.parse(s.lastActivityAt) || 0) > since;
        }),
      deliveredSince: (w: WorkItem, since: number, waiter?: string) => {
        if (store.peer?.has(w)) return store.peer.delivered(w, since, waiter);
        // w2426: a pair run delivers through its host leg's result or every leg's DONE, never one client leg's turn end.
        if (w.pair) {
          const legs = (w.pair.started?.legs ?? []).map((l) => store.sessions.get(l.session));
          const fresh = legs.some((s) => !!s && !BUSY.has(s.status) && (Date.parse(s.lastActivityAt) || 0) > since);
          return fresh && pairDelivers(legs.map((s) => (s && !BUSY.has(s.status) ? s.lastResult : undefined)), w.id, waiter);
        }
        return w.sessionIds.filter((sid) => onRequest(w, sid)).some((sid) => {
          const s = store.sessions.get(sid);
          return !!s && !BUSY.has(s.status) && (Date.parse(s.lastActivityAt) || 0) > since && reportDelivers(s.lastResult, w.id, waiter);
        });
      },
      portalSha: this.d.portalSha?.(),
      // w2476: a worker that stopped after `since` with a final report on the request (no still-open line for it).
      workerEnded: (sid: string, since: number, workId: string) => {
        const s = store.sessions.get(sid);
        if (!s || BUSY.has(s.status) || !s.lastResult || (Date.parse(s.lastActivityAt) || 0) <= since || this.d.checkInPending?.(sid) || s.waitingOn) return undefined;
        return stillOpenIn(s.lastResult).has(workId.toLowerCase()) ? undefined : s.lastResult;
      },
      steamShort: (p) => steamShortIn(store.machines?.values() ?? [])(p),
      ...(this.d.daemonSha ? { daemonSha: this.d.daemonSha } : {}),
      ...(this.d.online ? { online: this.d.online } : {}),
      ...(this.d.paused ? { paused: this.d.paused } : {}),
      ...(this.d.workerAway ? { workerAway: this.d.workerAway } : {}),
      ...(this.d.usageClear ? { usageClear: this.d.usageClear } : {}),
      ...(this.d.disk ? { disk: this.d.disk } : {}),
      ...(this.d.ffuSlot ? { ffuSlot: this.d.ffuSlot } : {}),
      nightlyAt: this.d.nightlyAt?.(),
      ci: (ref, head) => ci.get(ciKey(ref, head)),
      ciUnreadable: (ref) => {
        const f = this.ciFailing.get(ref);
        return f && { since: f.since, why: f.why, ...(f.rateLimited ? { rateLimited: true } : {}) };
      },
      pr: (ref) => this.mergedThisLook.get(ref.toLowerCase()) ?? pr.get(ref),
      prHealth: (ref) => health.get(ref),
      ...(this.d.orchestrators.prLeg ? { prLeg: (w, waiter, ref, h) => this.d.orchestrators.prLeg!(w, waiter, ref, h) } : {}),
      ...(this.ghStatus ? { github: { open: this.ghStatus.open, ...(this.ghStatus.resolvedAt !== undefined ? { resolvedAt: this.ghStatus.resolvedAt } : {}) } } : {}),
    };
  }

  /**
   * w7760: a request held by a GitHub incident says so in its log, once per incident: its name and link (a line its log
   * holds already, from before a portal restart, is not written again). When the incident ends with still no run, the hold
   * after it says so once. A run that appears, or a gate that clears, writes nothing here: the gate's own words stand.
   */
  private noteIncident(w: WorkItem, gates: { g: WorkBlocker; v: BlockerVerdict }[]) {
    const v = gates.find((x) => x.v.incident)?.v;
    const was = this.incidentNoted.get(w.id);
    if (v?.incident) {
      if (was === v.incident.id) return;
      this.incidentNoted.set(w.id, v.incident.id);
      if (was === undefined && w.log.some((l) => l.includes('waiting on GitHub') && l.includes(v.incident!.url))) return;
      this.d.orchestrators.ledgerEdit?.(w.id, `${v.why} (w7760)`, () => undefined, true);
      return;
    }
    const e = gates.find((x) => x.v.ended)?.v;
    if (e && was !== undefined && !was.startsWith('ended:')) {
      this.incidentNoted.set(w.id, `ended:${was}`);
      this.d.orchestrators.ledgerEdit?.(w.id, `${e.why} (w7760)`, () => undefined, true);
      return;
    }
    if (!e) this.incidentNoted.delete(w.id);
  }

  /**
   * w5845: several requests wait on one pull request's CI (or on its merge, with a worker's pr gate, which a conflict
   * clears) and would all be woken in this look: only one is, so two workers never push one branch at once. The PR's owner
   * (shared/blockers.ts ownsPr) first, else the request whose worker called blocked_on on it last; each other one's gate
   * becomes a wait for the PR to merge (Orchestrators.handPrGate). On 2026-11-25 ffu#1097 (w5472's) cleared for w5472 and
   * for w2895's planner worker d9f4e2ce at once, and a third worker stood down on it after finding the collision.
   */
  private oneWakePerPr(blocked: readonly WorkItem[], facts: BlockerFacts): [string, string][] {
    const did: [string, string][] = [];
    const byRef = new Map<string, { w: WorkItem; g: WorkBlocker }[]>();
    for (const b of blocked) {
      const w = this.d.store.work.get(b.id);
      if (!w || w.status !== 'blocked' || !w.blocked) continue;
      for (const g of gatesOf(w)) {
        if (!g.ref || !(g.kind === 'ci' || (g.kind === 'pr' && g.by.startsWith('worker ')))) continue;
        // A merge (or a close) is news for every waiter; only the wakes that send a worker to the branch are rationed.
        if (g.kind === 'pr' && facts.pr?.(g.ref)?.state !== 'open') continue;
        if (blockerVerdict(g, facts, w.id).state !== 'clear') continue;
        const list = byRef.get(g.ref.toLowerCase()) ?? [];
        if (!list.some((x) => x.w.id === w.id)) list.push({ w, g });
        byRef.set(g.ref.toLowerCase(), list);
      }
    }
    for (const list of byRef.values()) {
      if (list.length < 2) continue;
      const ref = list[0].g.ref!;
      const h = facts.prHealth?.(ref);
      const owns = (x: { w: WorkItem }) => ownsPr(x.w, ref, h);
      const sorted = [...list].sort((a, b) => Number(owns(b)) - Number(owns(a)) || (Date.parse(b.g.at) || 0) - (Date.parse(a.g.at) || 0));
      const keep = sorted[0];
      const why = owns(keep) ? `${keep.w.id} owns it (its Request: line, ledger link or branch)` : `none of them owns it and ${keep.w.id}'s worker called blocked_on on it last (${keep.g.at})`;
      // w6446: a request that reviews the PR is woken with the owner: it reads and reports, never pushes, and the PR merges
      // only after its report. Nor is a request the owner waits on (directly, or through one merged into it) told to wait
      // for the merge: the two would wait on each other (w6090 and w6102 sat a day each).
      const exempt = new Map<string, string>();
      for (const x of sorted.slice(1)) {
        if (ownsPr(x.w, ref, h)) continue;
        if (reviewsPr(x.w, ref, keep.w)) exempt.set(x.w.id, `${x.w.id} reviews ${ref}, which merges only after its review`);
        else if (this.waitsOn(keep.w, x.w.id)) exempt.set(x.w.id, `${keep.w.id} waits on ${x.w.id}: a wait for the merge would make them wait on each other`);
      }
      for (const [id, reason] of exempt) console.log(`blocker watch: ${ref}: ${id} is woken with ${keep.w.id}, not set to wait for it to merge (${reason}) (w6446)`);
      const rest = sorted.slice(1).filter((x) => !exempt.has(x.w.id));
      if (!rest.length) continue;
      console.log(`blocker watch: ${ref}: ${list.map((x) => x.w.id).join(', ')} would all be woken; only ${keep.w.id} is (${why}); ${rest.map((x) => x.w.id).join(', ')} now wait for it to merge (w5845)`);
      for (const x of rest) {
        try {
          if (this.d.orchestrators.handPrGate?.(x.w.id, x.g, keep.w.id, why)) did.push([x.w.id, `waits for ${prLabel(ref)} to merge: ${keep.w.id} works on it (w5845)`]);
        } catch (e) {
          console.warn(`blocker watch: ${x.w.id}: handing ${ref} to ${keep.w.id}: ${(e as Error).message}`);
        }
      }
    }
    return did;
  }

  /**
   * w3572: a pull request other requests wait to merge (a pr gate) conflicts with its base: those requests stay Blocked
   * (blockerVerdict wakes only the PR's owner, shared/blockers.ts ownsPr), and the request that owns it is told once per
   * head commit (Orchestrators.tellPrConflict). An owner Blocked on that PR itself (ci: or pr) is not told: its own gate
   * wakes it with the conflict. ffu#397 (w3445's) conflicted with main and w3423, w3416, w3419, w3421, w3422 and w3424, which
   * only waited for it to merge, were each woken to "merge main in, resolve, push", several times an hour.
   *
   * w5845: one request is told, never two: the owner (its Request: line, ledger link or branch) with a live worker, the
   * Request: line first. The planner a `Part of:` line names hears only when no owner is open with a worker. Who was told,
   * and who was not and why, goes in the portal's log. On 2026-11-25 at 21:51Z w2895 (the FFU planner) was told ffu#1140
   * "is w2895's" while w5476, whose PR it is, had its own worker on it.
   */
  private tellPrConflicts(health: ReadonlyMap<string, PrHealth | undefined>): [string, string][] {
    const did: [string, string][] = [];
    const all = [...this.d.store.work.values()];
    for (const [ref, h] of health) {
      if (h?.state !== 'open' || !h.conflict) continue;
      const key = `${ref}@${h.head ?? ''}`;
      if (this.conflictTold.has(key)) continue;
      const gated = (w: WorkItem) => w.status === 'blocked' && gatesOf(w).some((g) => (g.kind === 'pr' || g.kind === 'ci') && g.ref === ref);
      const waiters = all.filter((w) => gated(w) && !ownsPr(w, ref, h)).map((w) => w.id);
      if (!waiters.length) continue;
      const owners = all.filter((w) => isOpen(w) && ownsPr(w, ref, h));
      const parents = all.filter((w) => isOpen(w) && partOfPr(w, ref, h));
      const ownGate = owners.find(gated);
      if (ownGate) {
        // Its own gate wakes it with the conflict (blockerVerdict); nobody else is told.
        const others = [...owners, ...parents].filter((w) => w !== ownGate).map((w) => w.id);
        if (others.length) console.log(`blocker watch: ${ref} conflicts with ${h.conflict.base}: ${ownGate.id} waits on it itself, so its own gate wakes it; ${others.join(', ')} not told (w5845)`);
        this.conflictTold.add(key);
        continue;
      }
      const worker = (w: WorkItem) => this.d.orchestrators.prWorker?.(w.id);
      const byLine = (w: WorkItem) => (h.requests ?? []).includes(w.id.toLowerCase());
      const live = owners.filter(worker).sort((a, b) => Number(byLine(b)) - Number(byLine(a)) || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      const parent = parents.find(worker);
      let pick: WorkItem | undefined;
      let why: string;
      if (live.length) {
        pick = live[0];
        why = `${pick.id} owns it (${byLine(pick) ? 'its Request: line' : 'the ledger link or its branch'}) and has worker ${worker(pick)}`;
      } else if (parent) {
        pick = parent;
        why = owners.length ? `its owner ${owners.map((w) => w.id).join(', ')} has no worker now, so ${parent.id}, which its Part of: line names, is told` : `no open request owns it, so ${parent.id}, which its Part of: line names, is told`;
      } else if (owners.length) {
        pick = owners[0];
        why = `${pick.id} owns it and has no worker now: the line waits in its log for its next turn`;
      } else {
        why = 'no open request owns it (no Request: line, ledger link or branch) and none its Part of: line names is open';
      }
      const skipped = [...owners, ...parents].filter((w) => w !== pick).map((w) => w.id);
      console.log(`blocker watch: ${ref} conflicts with ${h.conflict.base}; ${waiters.join(', ')} wait for it to merge: ${pick ? `telling ${pick.id}` : 'nobody is told'} (${why})${skipped.length ? `; not told: ${skipped.join(', ')}` : ''} (w5845)`);
      if (!pick) {
        this.conflictTold.add(key);
        continue;
      }
      const whose = owners.includes(pick) ? `It is ${pick.id}'s` : `It is ${owners.length ? `${owners.map((w) => w.id).join(', ')}'s, which has no worker now, and` : ''} one step of ${pick.id} (its Part of: line), so it is yours`;
      const text = `${prLabel(ref)} (${ref}) conflicts with ${h.conflict.base}, so it cannot merge and CI cannot run on it; ${waiters.join(', ')} wait for it to merge. ${whose}: merge ${h.conflict.base} into its branch, resolve${remergeHint(ref.split('#')[0])}, push, and wait on its CI again. The requests waiting on it stay Blocked and do not touch it.`;
      try {
        if (this.d.orchestrators.tellPrConflict?.(pick.id, { mark: `${ref} conflicts at ${(h.head ?? 'its head').slice(0, 7)}`, text })) {
          did.push([pick.id, `told: ${prLabel(ref)} conflicts with ${h.conflict.base} (w3572)`]);
          const line = conflictWakeLine('waited-on', ref, pick.id, [pick.id]);
          if (line) console.log(line);
        }
        this.conflictTold.add(key);
      } catch (e) {
        console.warn(`blocker watch: ${pick.id}: telling it ${ref} conflicts: ${(e as Error).message}`);
      }
    }
    return did;
  }

  /**
   * A pull request's head and mergeability, read at most every CI_EVERY_MS (w907). A read that fails is logged as for CI
   * and answers undefined (no conflict is assumed). The first time a head commit is seen starts its no-CI-run clock.
   */
  private async healthOf(ref: string, person?: string): Promise<PrHealth | undefined> {
    const seen = this.healthSeen.get(ref);
    const now = this.now();
    if (seen && now - seen.at < this.every(person)) return seen.state;
    let state: PrHealth | undefined;
    let why = 'no answer';
    try {
      state = await (this.d.prHealth ? this.d.prHealth(ref, person) : ghPrHealth(ref, ghRunner(person, `the head of ${ref}`)));
      if (state && this.d.otherLedgers) state = this.d.otherLedgers(ref, state);
    } catch (e) {
      why = clipLine((e as Error).message, 300);
    }
    if (state?.head) {
      const key = `${ref}@${state.head}`;
      if (!this.headFirstSeen.has(key)) this.headFirstSeen.set(key, now);
      state = { ...state, headSeenAt: this.headFirstSeen.get(key) };
      for (const [k, at] of this.headFirstSeen) if (now - at > 7 * 86_400_000) this.headFirstSeen.delete(k);
    }
    this.healthSeen.set(ref, { at: now, state });
    // A log line, not a warning: a failed head read only costs the conflict wake (the CI read itself is what warns, w829).
    this.noteRead(this.healthFailing, 'the head of', ref, now, state ? 'read' : undefined, why, console.log);
    return state;
  }

  /**
   * w7730: FF Factory merged `ref` on green: its state is read again now, and once GitHub says merged every pr gate on it is
   * judged on that in this look.
   */
  private async noteMerged(ref: string, person?: string): Promise<string | undefined> {
    // Read back, not assumed: on a branch with a merge queue, gh pr merge exiting 0 can mean queued, not merged.
    this.prSeen.delete(ref.toLowerCase());
    const state = await this.prOf(ref, person);
    if (state?.state === 'merged') {
      this.mergedThisLook.set(ref.toLowerCase(), state);
      return state.sha;
    }
    // Not merged yet: the next look reads it fresh, as before w7730, not from this read's cache.
    this.prSeen.delete(ref.toLowerCase());
    return undefined;
  }

  /**
   * A pull request's state, read at most every CI_EVERY_MS (w754), and again when a gate on it was set after the last read
   * (`gateAt`, w7730). A read that fails is logged as for CI (w829).
   */
  private async prOf(ref: string, person?: string, gateAt = 0): Promise<PrState | undefined> {
    const seen = this.prSeen.get(ref.toLowerCase());
    const now = this.now();
    if (seen && now - seen.at < this.every(person) && (seen.state?.state === 'merged' || gateAt <= seen.at)) return seen.state;
    let state: PrState | undefined;
    let why = 'no answer';
    try {
      state = await (this.d.pr ? this.d.pr(ref, person) : ghPr(ref, ghRunner(person, `the state of ${ref}`)));
    } catch (e) {
      why = clipLine((e as Error).message, 300);
    }
    this.prSeen.set(ref.toLowerCase(), { at: now, state });
    this.noteRead(this.prFailing, 'the state of', ref, now, state?.text, why, console.warn, this.rateLimited(why, person));
    return state;
  }

  /**
   * Remembers and logs a read of a pull request that failed: the first time, every 30 minutes after, and when it reads
   * again (w829: CI reads failed in silence for hours).
   */
  private noteRead(failing: Map<string, Failing>, what: string, ref: string, now: number, read: string | undefined, why: string, warn: (line: string) => void = console.warn, rateLimited = false) {
    const was = failing.get(ref);
    if (read !== undefined) {
      if (was) console.log(`blocker watch: ${what} ${ref} reads again after ${Math.round((now - was.since) / 60_000)} min: ${read}`);
      failing.delete(ref);
    } else if (rateLimited) {
      // w3758: GitHub's rate limit, not the checks: a pause. Its clock starts again at each refused read, so the w829 rule
      // (unreadable for CI_UNREADABLE_MS: the worker looks) counts only failures after the limit refilled.
      if (!was?.rateLimited) warn(`blocker watch: ${what} ${ref} paused: GitHub's rate limit refuses it (${why}); the wait holds until it refills (w3758)`);
      failing.set(ref, { since: now, why, logged: was?.rateLimited ? was.logged : now, rateLimited: true });
    } else if (!was || was.rateLimited || now - was.logged >= READ_FAIL_LOG_MS) {
      warn(`blocker watch: cannot read ${what} ${ref}${was && !was.rateLimited ? ` (for ${Math.round((now - was.since) / 60_000)} min)` : ''}: ${why}`);
      failing.set(ref, { since: was && !was.rateLimited ? was.since : now, why, logged: now });
    } else failing.set(ref, { ...was, why });
  }

  /**
   * w3758: how often a person's pull requests are read now: every CI_EVERY_MS, or every GH_LOW_EVERY_MS while their token's
   * REST budget (as its last answer reported it) is below GH_LOW_REMAINING, so the portal leaves the rest to the workers' merges.
   */
  private every(person?: string): number {
    const b = budgetOf(person, this.now());
    return b && b.remaining < GH_LOW_REMAINING ? GH_LOW_EVERY_MS : CI_EVERY_MS;
  }

  /**
   * w3758 (w1186's rule): a failed read is GitHub's rate limit, never a missing permission or unreadable checks, when gh or
   * GitHub says so anywhere in it, or when the token's REST budget is spent: the GraphQL "Resource not accessible by personal
   * access token" on statusCheckRollup comes first in the words of every failed CI read under a fine-grained token, and
   * during exhaustion it hid "API rate limit exceeded" behind it (ffu#518 and FinalFactory#3469, 2026-11-08 23:39Z and 00:00Z).
   */
  private rateLimited(why: string, person?: string): boolean {
    return isRateLimitText(why) || budgetOf(person, this.now())?.remaining === 0;
  }

  /**
   * A pull request's checks, read at most every CI_EVERY_MS. A read that fails is remembered (ciUnreadable) and logged, the
   * first time and every 30 minutes after (w829: it failed in silence for hours), and so is its recovery.
   */
  /**
   * w11691: before a red run wakes its worker: its log is read once, so the wake names what failed (`said`), not only the run.
   * When every failure is not the pull request's by its gate's own verdicts, and an open request fixes each of those tests,
   * the worker sleeps on instead (`waitsFix`) until the fixes merge; the CI queue then merges today's trunk in and starts one
   * run. A failure nobody is fixing is never run again here: it wakes the worker. A log that cannot be read changes nothing.
   */
  private async readReds(ci: Map<string, CiState | undefined>, health: ReadonlyMap<string, PrHealth | undefined>): Promise<void> {
    const read = this.d.redLogs ?? (this.d.ci ? undefined : (ref: string, head: string, person?: string) => readRedLogs(ghRunner(person, `the failed tests of ${ref}`), ref.split('#')[0], head));
    if (!read) return;
    const now = this.now();
    for (const [k, v] of this.redSeen) if (now - v.at > RED_KEPT_MS || !ci.get(k)?.done) this.redSeen.delete(k);
    const work = this.d.store.work;
    const gatesAt = (key: string) => [...work.values()].filter((w) => w.status === 'blocked').flatMap((w) => gatesOf(w).filter((g) => g.kind === 'ci' && g.ref && ciKey(g.ref, g.head) === key).map((g) => ({ w, g })));
    const keys = new Set([...work.values()].filter((w) => w.status === 'blocked').flatMap((w) => gatesOf(w)).filter((g) => g.kind === 'ci' && g.ref).map((g) => ciKey(g.ref!, g.head)));
    let left = RED_READS_PER_LOOK;
    const one = async (key: string): Promise<void> => {
      const r = ci.get(key);
      let on = gatesAt(key);
      if (!r || !on.length) return;
      const ref = on[0].g.ref!;
      const hl = health.get(ref);
      const note = (line: string, set: (g: WorkBlocker) => void) => {
        for (const { w, g } of on) {
          set(g);
          this.d.orchestrators.noteOnWork?.(w, line);
        }
      };
      // It runs again (a person's re-run): what it waited for was the old run's failure.
      if (!r.done && !r.none && on.some(({ g }) => g.waitsFix)) note(`CI on ${ref} runs again: it no longer waits for a fix`, (g) => delete g.waitsFix);
      if (!r.done || !r.failed || r.cancelled || r.merged || (hl && (hl.state !== 'open' || hl.conflict))) return;
      const head = hl?.head && sameCommit(hl.head, r.head ?? on[0].g.head) ? hl.head : (r.head ?? on[0].g.head);
      if (!head) return;
      const repo = ref.split('#')[0];
      const held = on.map(({ g }) => g.waitsFix).find((x) => x && sameCommit(x.head, head));
      let ended = '';
      if (held) {
        const s = fixesState(work, repo, held, now);
        if (s === 'open') {
          for (const { w, g } of on) if (!g.waitsFix) (g.waitsFix = held), this.d.orchestrators.noteOnWork?.(w, waitsFixText(ref, held));
          ci.set(key, { done: false, text: waitsFixText(ref, held), queued: true, head });
          return;
        }
        const waited = (g: WorkBlocker) => {
          delete g.waitsFix;
          g.fixWaited = [...new Set([...(g.fixWaited ?? []), ...held.tests])];
        };
        const ids = held.fixes.map((f) => f.id).join(', ');
        if (s === 'merged' && this.d.ciQueue && this.d.orchestrators.recordCiCancel) {
          this.d.orchestrators.recordCiCancel(repo, { ref, head, run: 0, since: on.map(({ g }) => g.at).sort()[0], why: `${ids} merged the fix of the tests it failed on`, moot: true });
          const text = `${ids} merged the fix CI on ${ref} waited for: FF Factory's CI queue runs it again on today's trunk`;
          note(text, waited);
          ci.set(key, { done: false, text, queued: true, head });
          return;
        }
        ended = ` It waited for a fix of ${held.tests.join(', ')}, but ${s === 'merged' ? `FF Factory's CI queue is off, so it does not run it again` : typeof s === 'object' ? s.ended : ''}.`;
        note(`CI on ${ref} stops waiting for a fix:${ended}`, waited);
      }
      let red = this.redSeen.get(key);
      if (!red) {
        if (left-- <= 0) {
          ci.set(key, { done: false, text: `${r.text}; FF Factory reads what failed`, head });
          return;
        }
        red = { at: now, lines: [] };
        try {
          const got = await read(ref, head, this.d.githubPerson?.(on[0].w));
          red.lines = capLines(got.logs.flatMap(verdictLines));
          const tests = got.logs.map(notThisPrs);
          if (got.all && tests.length && tests.every((t) => t)) red.tests = [...new Set(tests.flatMap((t) => t!))];
        } catch (e) {
          console.warn(`blocker watch: ${ref}: its red run's log could not be read, so its wake names only the run: ${clipLine((e as Error).message, 200)}`);
        }
        this.redSeen.set(key, red);
        // The ledger may have moved while GitHub answered.
        on = gatesAt(key);
        if (!on.length) return;
      }
      const c = repoCi(repo);
      const tests = red.tests;
      if (tests && !ended && c?.lang === 'rust' && c.queue.mode === 'on' && this.d.ciQueue && this.d.orchestrators.recordCiCancel) {
        const again = on.flatMap(({ g }) => g.fixWaited ?? []).filter((t) => tests.includes(t));
        const owners = [...work.values()].filter((w) => w.prs?.some((p) => `${p.repo}#${p.number}`.toLowerCase() === ref.toLowerCase()));
        const fixes = again.length ? undefined : openFixes(work, repo, tests, [...new Set([...on.map((x) => x.w), ...owners])]);
        if (fixes) {
          const x = { at: new Date(now).toISOString(), head, tests, fixes };
          note(waitsFixText(ref, x), (g) => (g.waitsFix = x));
          ci.set(key, { done: false, text: waitsFixText(ref, x), queued: true, head });
          return;
        }
        if (again.length) ended = ` ${again.join(', ')} failed again after the fix it waited for.`;
      }
      if (ended || red.lines.length) ci.set(key, { ...r, said: `${ended}${red.lines.length ? ` Its log says: ${(on.some(({ w }) => gatesOf(w).length > 1) ? red.lines.slice(0, 2).map((l) => clipLine(l, 120)) : red.lines).join(' | ')}` : ''}` });
    };
    for (const key of keys) {
      const r = ci.get(key);
      // One that throws wakes its worker as before, and stops no other request's look.
      await one(key).catch((e: unknown) => {
        console.warn(`blocker watch: ${key}: its red run was not looked into: ${clipLine((e as Error).message, 200)}`);
        ci.set(key, r);
      });
    }
  }

  private async ciOf(ref: string, person?: string, health?: PrHealth, head?: string, fastActive = false): Promise<CiState | undefined> {
    const seen = this.ciSeen.get(ciKey(ref, head));
    const now = this.now();
    // w7760: a head with no run during a GitHub incident is read less and less often (2, 4, 8, then every 10 min).
    const quiet = seen?.state?.none && this.ghStatus?.open.length ? (seen.quiet ?? 0) : 0;
    const baseEvery = fastActive && this.every(person) === CI_EVERY_MS ? CI_ACTIVE_EVERY_MS : this.every(person);
    const every = Math.max(baseEvery, quiet ? Math.min(CI_EVERY_MS * 2 ** quiet, INCIDENT_READ_MAX_MS) : 0);
    if (seen && now - seen.at < every) return seen.state;
    let state: CiState | undefined;
    let why = 'no answer';
    const b = budgetOf(person, now);
    if (b?.remaining === 0) {
      // w3758: the budget is spent until it refills: a read now is refused for certain, so none is made.
      why = `GitHub's API rate limit exceeded (0 calls left; it refills at ${new Date(b.resetAt).toISOString().slice(11, 16)}Z)`;
    } else {
      try {
        const known = health?.head ? { state: health.state === 'merged' ? 'MERGED' : health.state === 'closed' ? 'CLOSED' : 'OPEN', head: health.head } : undefined;
        state = await (this.d.ci ? this.d.ci(ref, person, head) : ghChecks(ref, ghRunner(person, `CI on ${ref}`), this.d.online, { who: person, refused: this.refused, known, ...(head ? { head } : {}), now: () => this.now() }));
      } catch (e) {
        why = clipLine((e as Error).message, 300);
      }
    }
    this.ciSeen.set(ciKey(ref, head), { at: now, state, ...(state?.none && this.ghStatus?.open.length ? { quiet: quiet + 1 } : {}) });
    for (const [k, v] of this.ciSeen) if (now - v.at > 86_400_000) this.ciSeen.delete(k);
    this.noteRead(this.ciFailing, 'CI on', ref, now, state?.text, why, console.warn, !state && this.rateLimited(why, person));
    return state;
  }
}

type Failing = { since: number; why: string; logged: number; rateLimited?: true };

interface GhCheck {
  name?: string;
  context?: string;
  status?: string;
  state?: string;
  conclusion?: string;
  startedAt?: string;
  completedAt?: string;
}

/** What a pull request's checks say (statusCheckRollup): done when none is still running, or the PR merged or closed. */
export function checksState(pr: { state?: string; statusCheckRollup?: GhCheck[] }, ref: string, away: readonly string[] = []): CiState {
  if (pr.state === 'MERGED') return { done: true, merged: true, text: `${ref} is merged` };
  if (pr.state === 'CLOSED') return { done: true, text: `${ref} is closed` };
  // w3147: a leg queued on an away runner label (machine/awayRunners.ts) neither holds nor fails the verdict.
  const all = pr.statusCheckRollup ?? [];
  const checks = all.filter((c) => !isAwayLeg(c, away));
  const note = all.length > checks.length ? awayNote(all.length - checks.length, away) : '';
  const running = checks.filter((c) => (c.status ? c.status !== 'COMPLETED' : c.state === 'PENDING' || c.state === 'EXPECTED'));
  if (!checks.length) return { done: false, text: `${ref} has no checks yet`, none: true };
  const failed = checks.filter((c) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes((c.conclusion ?? c.state ?? '').toUpperCase()));
  // w3272: in a repository with away labels (ffu), a failed leg ends the wait at once, as the Actions-runs reading does.
  const failFast = failed.length > 0 && awayLabelsOf(CI_REF.exec(ref)?.[1] ?? '').length > 0;
  if (running.length && !failFast) return { done: false, text: `${running.length} of ${checks.length} checks on ${ref} still running` };
  // w7945: only cancelled ones, none still running: said so, never "failed".
  // A check with no times, or one that ran CANCEL_RAN_MS or more, may have hit its time limit (ranLong): a check has no runner
  // to tell a queued one by, so this errs to waking its worker.
  const ranLong = failed.some((c) => !c.startedAt || !c.completedAt || Date.parse(c.completedAt) - Date.parse(c.startedAt) >= CANCEL_RAN_MS);
  const cancelId = `checks:${failed.map((c) => c.completedAt ?? '').sort().pop() ?? ''}`;
  if (failed.length && !running.length && failed.every((c) => (c.conclusion ?? c.state ?? '').toUpperCase() === 'CANCELLED')) return (ranLong ? ranLongText : (x: CiState) => x)({ done: true, cancelled: true, cancelId, text: `CI on ${ref} finished: ${failed.length} of ${checks.length} checks cancelled, not failed (${failed.slice(0, 3).map((c) => c.name ?? c.context).join(', ')})` });
  return failed.length ? { done: true, text: `CI on ${ref} finished: ${failed.length} of ${checks.length} checks failed (${failed.slice(0, 3).map((c) => c.name ?? c.context).join(', ')})` } : { done: true, green: true, text: `CI on ${ref} finished: all ${checks.length} checks passed or skipped${note}` };
}

/** A pull request's merge state as REST gives it (GET /repos/{owner}/{repo}/pulls/{n}), with its head commit. */
export interface MergeState {
  mergeable_state?: string | null;
  head?: string;
}

/** Pull requests whose merge state this portal saw "unstable" (checks pending or failing), by "<ref>@<head sha>" (w889). */
const sawUnstable = new Map<string, number>();

/**
 * CI's end read from a pull request's merge state, the reading for a token that can read neither checks nor Actions runs
 * (w889; it needs only "Pull requests: read"). GitHub calls a PR "unstable" while a check is pending or failing and
 * "clean" (or "has_hooks") once every check passed (measured 2026-10-10 on Final-Factory/FinalFactory #1393, CI running:
 * unstable; #1387, CI green: clean). "clean" counts only after "unstable" was seen on the same head commit, so a PR whose
 * checks have not started yet is never taken for green. Running and failed CI look the same ("unstable"): undefined, and
 * the caller treats the checks as unreadable, so a red CI still clears after CI_UNREADABLE_MS.
 */
export function mergeStateCi(pr: MergeState, ref: string, seen: Map<string, number> = sawUnstable, now = Date.now()): CiState | undefined {
  const key = `${ref}@${pr.head ?? ''}`;
  const state = (pr.mergeable_state ?? '').toLowerCase();
  if (state === 'unstable') {
    seen.set(key, now);
    for (const [k, at] of seen) if (now - at > 7 * 86_400_000) seen.delete(k);
    return undefined;
  }
  if ((state === 'clean' || state === 'has_hooks') && seen.has(key)) {
    seen.delete(key);
    return { done: true, green: true, text: `CI on ${ref} finished: every check passed (read from the pull request's merge state, "${state}" after "unstable": FF Factory's GitHub token cannot read the checks themselves, docs/vault.md section 13.2)` };
  }
  return undefined;
}

interface GhRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
  head_sha?: string;
}

/** w4925: how often an open pair run's commit is read for a compile failure while its CI runs. */
export const COMPILE_READ_MS = 2 * 60_000;

/** w4925: what CI says of a commit's compile: done once no run is still going; `lines` the `error CS` lines of a failed run. */
export interface CompileVerdict {
  done: boolean;
  lines?: string[];
  /** The failed run's link. */
  run?: string;
}

const CS_ERROR = /(?:[^\s'"]+\.cs\(\d+,\d+\): )?error CS\d{4}: [^\r\n]*/g;

/**
 * w4925: the distinct C# compile errors in a CI log (`gh run view --log-failed`: "<job>, <step>, <time> <line>"), at most
 * `max`, each "<file>(<line>,<col>): error CSnnnn: <message>". Unity prints each error more than once; a repeat is dropped.
 */
export function compileErrorsIn(log: string, max = 5): string[] {
  const out: string[] = [];
  for (const m of log.matchAll(CS_ERROR)) {
    const line = m[0].replace(/\s+$/, '');
    if (!out.includes(line)) out.push(line);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * w4925: whether CI on `sha` of `repo` failed to compile, read from its Actions runs (a fine-grained token reads them, w829)
 * and the failed log of each failed run (at most two). A short sha is resolved first (the runs filter takes a full one).
 */
export async function ghCompileVerdict(repo: string, sha: string, run: Runner = runProc): Promise<CompileVerdict> {
  const opts: RunOptions = { timeoutMs: 60_000 };
  let full = sha.toLowerCase();
  if (full.length < 40) {
    const r = await run('gh', ['api', `repos/${repo}/commits/${full}`, '--jq', '.sha'], opts);
    if (r.code !== 0) throw new Error(`gh could not resolve ${full} in ${repo}: ${clipLine(r.stderr || r.stdout, 200)}`);
    full = r.stdout.trim().toLowerCase();
  }
  const r = await run('gh', ['api', `repos/${repo}/actions/runs?head_sha=${full}&per_page=50`], opts);
  if (r.code !== 0) throw new Error(`gh could not read the runs of ${full.slice(0, 10)} in ${repo}: ${clipLine(r.stderr || r.stdout, 200)}`);
  const runs = ((JSON.parse(r.stdout) as { workflow_runs?: (GhRun & { id?: number; html_url?: string })[] }).workflow_runs ?? []).filter((x) => !x.head_sha || sameCommit(x.head_sha, full));
  const failed = runs.filter((x) => (x.status ?? '').toLowerCase() === 'completed' && (x.conclusion ?? '').toLowerCase() === 'failure' && x.id);
  for (const f of failed.slice(0, 2)) {
    const log = await run('gh', ['run', 'view', String(f.id), '-R', repo, '--log-failed'], { ...opts, timeoutMs: 120_000 });
    const lines = log.code === 0 ? compileErrorsIn(log.stdout) : [];
    if (lines.length) return { done: true, lines, ...(f.html_url ? { run: f.html_url } : {}) };
  }
  return { done: runs.length > 0 && runs.every((x) => (x.status ?? '').toLowerCase() === 'completed') };
}

/**
 * What a commit's GitHub Actions runs say (GET /repos/{owner}/{repo}/actions/runs?head_sha=...), the reading for a token
 * without Checks permission (w829): done when none is still queued, waiting or in progress. A re-run is the same run back
 * in progress, so it counts as running again. w3786: with `head`, only runs at that commit count (a run whose head_sha is
 * another commit, an older push's, is left out), and the reading says it is of `head`.
 */
export function runsState(body: { workflow_runs?: GhRun[] }, ref: string, head?: string): CiState {
  const runs = (body.workflow_runs ?? []).filter((r) => !head || !r.head_sha || sameCommit(r.head_sha, head));
  const at = head ? { head } : {};
  if (!runs.length) return { done: false, text: `${ref} has no workflow runs yet${head ? ` at ${head.slice(0, 7)}` : ''}`, none: true, ...at };
  const running = runs.filter((r) => (r.status ?? '').toLowerCase() !== 'completed');
  if (running.length) return { done: false, text: `${running.length} of ${runs.length} workflow runs on ${ref} still running (${running.slice(0, 3).map((r) => r.name).join(', ')})`, ...at };
  const failed = runs.filter((r) => ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes((r.conclusion ?? '').toLowerCase()));
  const which = failed.slice(0, 3).map((r) => `${r.name}: ${r.conclusion}`).join(', ');
  // w7945: every run that did not pass was cancelled: said so, never "failed" (a mix with a real failure is a failure, as before).
  if (failed.length && failed.every((r) => (r.conclusion ?? '').toLowerCase() === 'cancelled')) return { done: true, cancelled: true, failed: which, text: `CI on ${ref} finished: ${failed.length} of ${runs.length} workflow runs cancelled, not failed (${failed.slice(0, 3).map((r) => r.name).join(', ')})`, ...at };
  return failed.length ? { done: true, failed: which, text: `CI on ${ref} finished: ${failed.length} of ${runs.length} workflow runs failed (${which})`, ...at } : { done: true, green: true, text: `CI on ${ref} finished: all ${runs.length} workflow runs passed or skipped`, ...at };
}

const clipLine = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** What a pull request says about itself (gh pr view): open, merged, or closed without merging (w754). */
export function prState(pr: { state?: string; mergeCommit?: { oid?: string } | null }, ref: string): PrState {
  if (pr.state === 'MERGED') return { state: 'merged', text: `${ref} merged`, ...(pr.mergeCommit?.oid ? { sha: pr.mergeCommit.oid } : {}) };
  if (pr.state === 'CLOSED') return { state: 'closed', text: `${ref} was closed without merging` };
  return { state: 'open', text: `${ref} is still open` };
}

/** What `gh pr view` says for a pull request's health (w907): its state, GitHub's mergeability, base branch and head commit. */
export function prHealthOf(pr: {
  state?: string;
  mergeable?: string;
  baseRefName?: string;
  headRefOid?: string;
  headRefName?: string;
  body?: string;
  isDraft?: boolean;
  headRepository?: { name?: string } | null;
  headRepositoryOwner?: { login?: string } | null;
  isCrossRepository?: boolean;
}): PrHealth {
  // w5549: the head's repository, for merge on green's check that the pull request is the worker's own (server/mergeOwner.ts).
  const headRepo = pr.headRepository?.name && pr.headRepositoryOwner?.login ? `${pr.headRepositoryOwner.login}/${pr.headRepository.name}` : undefined;
  // w5845: a Request: line names the PR's owner; a Part of: line only the request it is one step of (shared/blockers.ts ownsPr).
  const partOf = partOfIdsIn(pr.body ?? '');
  const requests = requestIdsIn(pr.body ?? '').filter((id) => !partOf.includes(id));
  const state = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open';
  return {
    state,
    ...(pr.mergeable === 'CONFLICTING' ? { conflict: { base: pr.baseRefName || 'its base branch' } } : {}),
    ...(pr.headRefOid ? { head: pr.headRefOid } : {}),
    ...(pr.headRefName ? { headRef: pr.headRefName } : {}),
    ...(headRepo ? { headRepo } : {}),
    ...(pr.isCrossRepository === true ? { crossRepo: true as const } : {}),
    ...(requests.length ? { requests } : {}),
    ...(partOf.length ? { partOf } : {}),
    ...(pr.isDraft === true ? { draft: true as const } : {}),
  };
}

/**
 * A pull request's health through gh (Pull requests: read only; no checks, no Actions). `mergeable` is UNKNOWN for a
 * moment after a push while GitHub works it out: that reads as no conflict, and the next read decides.
 */
export async function ghPrHealth(ref: string, run: Runner = runProc): Promise<PrHealth> {
  const m = CI_REF.exec(ref);
  if (!m) throw new Error(`"${ref}" is not a pull request (owner/repo#123)`);
  const r = await run('gh', ['pr', 'view', m[2], '-R', m[1], '--json', 'state,mergeable,baseRefName,headRefOid,headRefName,body,isDraft,headRepository,headRepositoryOwner,isCrossRepository'], { timeoutMs: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  if (r.code !== 0) throw new Error(`gh pr view ${ref}: ${ghSaid(r)}`);
  return prHealthOf(JSON.parse(r.stdout) as Parameters<typeof prHealthOf>[0]);
}

/** A pull request's state through gh; throws, saying what gh said, when it cannot be read (w829). */
export async function ghPr(ref: string, run: Runner = runProc): Promise<PrState> {
  const m = CI_REF.exec(ref);
  if (!m) throw new Error(`"${ref}" is not a pull request (owner/repo#123)`);
  const r = await run('gh', ['pr', 'view', m[2], '-R', m[1], '--json', 'state,mergeCommit'], { timeoutMs: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  if (r.code !== 0) throw new Error(`gh pr view ${ref}: ${ghSaid(r)}`);
  return prState(JSON.parse(r.stdout) as { state?: string; mergeCommit?: { oid?: string } | null }, ref);
}

type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

/** What a failed gh call said, on one line. */
const ghSaid = (r: RunResult) => clipLine(r.stderr || r.stdout || `exit ${r.code}`, 200);

/** Logged once per server: statusCheckRollup is refused, so CI is read from Actions runs (w829). */
let rollupRefusedLogged = false;

/**
 * A pull request's checks through gh. statusCheckRollup first (it covers every check and status). Where GitHub refuses it
 * (w829: the portal's gh logs in with a fine-grained token, docs/portal-on-ffbox-host.md D7, and GitHub gives those no
 * Checks permission, so every read failed and the CI blocks of w814, w818 and w808 never cleared), the PR's state and its
 * head commit's GitHub Actions runs, which "Actions: read" covers. Throws, saying what gh said, when neither can be read.
 */
/**
 * w3906: GitHub refused a merge because the pull request does not merge into its base as it stands: a conflict ("Pull request
 * Final-Factory/ffu#593 is not mergeable: the merge commit cannot be cleanly created", 2026-11-09), or a base whose rules want
 * the branch up to date. Not a head that moved, a red check or the Evidence check: those are the worker's to read.
 */
export function notMergeableRefusal(said: string): boolean {
  return /is not mergeable|cannot be cleanly created|merge conflict|head branch is not up to date|out of date with the base/i.test(said);
}

/** w4531: tries of one merge on green while GitHub's error is transient (BlockerWatch.retryMerge), a tick (EVERY_MS) apart. */
export const MERGE_TRIES = 4;

/**
 * w4531: a merge GitHub failed for a reason of its own that passes (BlockerWatch.retryMerge): a 5xx ("non-200 OK status
 * code: 502 Bad Gateway", ffu#856 2026-11-16), "GraphQL: Something went wrong while executing your query" (ffu#852), a
 * timeout or a dropped connection. Never a refusal of the pull request itself (a conflict, a moved head, a draft, Evidence).
 */
export function transientMergeError(said: string): boolean {
  if (notMergeableRefusal(said) || /head branch was modified|draft|evidence check/i.test(said)) return false;
  return /\b50[0234]\b|bad gateway|service unavailable|gateway time-?out|something went wrong while executing|timed? ?out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up/i.test(said);
}

/**
 * w3906: the one job a worker gets when its merge on green was refused as not mergeable: ff-pr push merges the base in and
 * names the conflicted files; in ffu it runs tools/keep_sorted.py --remerge on them first (ffu #602, #607, w11720).
 * "not mergeable as it stands" also keeps the resume from saying "Run ff-pr merge now" (Orchestrators.resumeGatedWorker).
 */
export function remergeJob(ref: string, head?: string): string {
  const repo = CI_REF.exec(ref)?.[1] ?? '';
  return (
    `GitHub says ${ref} is not mergeable as it stands${head ? ` at ${head.slice(0, 12)}` : ''}: its base moved under it and conflicts. FF Factory kept the report you left with merge_on_green (w3906). ` +
    `Your one job: run ff-pr push, which merges the base in when it conflicts (\`--merge-base\` merges it anyway) and names the files in conflict; resolve them${remergeHint(repo)}, build and run the checks the merge touches, commit, and ff-pr push again. ` +
    `Then call blocked_on with the same prs, the new head, and no merge_on_green: FF Factory re-arms the merge on green with the report it kept. Do not write that report again, and end your turn with only the still-open line.`
  );
}

/**
 * w3088: the Evidence check a merge in a gated repository needs, as ff-pr merge runs it (machine/prFlow.ts evidencePasses):
 * pr_evidence.py through the same runner, so the script's own gh calls carry the person's token. Undefined when it passes or
 * the repository is not gated; else why not (no script, no python, a FAIL or a usage error), with the failing lines.
 * w4498: also run when a worker arms merge on green, so a missing Evidence section is refused then, not after green CI.
 */
export async function ghEvidenceRefusal(ref: string, run: Runner = runProc, evidenceScript: () => string | undefined | Promise<string | undefined> = findLocalPrEvidence): Promise<string | undefined> {
  const m = CI_REF.exec(ref);
  if (!m) return `"${ref}" is not a pull request (owner/repo#123)`;
  if (!evidenceGated(m[1])) return undefined;
  const opts = { timeoutMs: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } };
  const script = await evidenceScript();
  if (!script) return noScriptRefusal(m[1], m[2]);
  // w3190: the game repo's HUD pins, which the script reads from a game checkout; the portal has none (machine/evidenceGate.ts fetchHudData).
  const hud = await fetchHudData(m[1], m[2], run, opts);
  if (hud && 'error' in hud) return `the Evidence check could not run for ${m[1]}#${m[2]}: ${hud.error}`;
  const env = hud ? { ...opts.env, FF_HUD_DATA: hud.dir } : opts.env;
  // w6476: the fetched pins' folder goes once the script has read it (it was left in the temp folder on every check).
  let e: RunResult;
  try {
    e = await run(evidencePython(), evidenceArgs(script, m[1], m[2]), { ...opts, env, timeoutMs: 5 * 60_000 });
  } finally {
    if (hud) fs.rmSync(hud.dir, { recursive: true, force: true, maxRetries: 5 });
  }
  const v = evidenceVerdict(e.code, e.stdout, e.stderr);
  return v.ok ? undefined : evidenceRefusal(m[1], m[2], e.code, v);
}

/**
 * w2045: `gh pr merge` at exactly `head` (a newer push, or one GitHub's rules refuse, is not merged). Throws with what gh said.
 * w3021: GitHub refuses a short sha there ("Could not coerce value "3e14de3aa516" to GitObjectID", ffu#200), so a short head
 * is first resolved to the pull request's own head commit, and only when that commit starts with it: a head that moved
 * since the worker recorded it is never merged.
 */
export async function ghMerge(ref: string, head: string, run: Runner = runProc, evidenceScript: () => string | undefined | Promise<string | undefined> = findLocalPrEvidence): Promise<void> {
  const m = CI_REF.exec(ref);
  if (!m) throw new Error(`"${ref}" is not a pull request (owner/repo#123)`);
  const opts = { timeoutMs: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } };
  let full = head.trim().toLowerCase();
  if (!FULL_SHA.test(full)) {
    if (!/^[0-9a-f]{7,39}$/.test(full)) throw new Error(`gh pr merge ${ref}: not merged: "${head}" is not a commit sha`);
    const p = await run('gh', ['pr', 'view', m[2], '-R', m[1], '--json', 'headRefOid'], opts);
    if (p.code !== 0) throw new Error(`gh pr merge ${ref}: not merged: its head commit, to resolve ${full}, cannot be read: ${ghSaid(p)}`);
    const oid = String((JSON.parse(p.stdout) as { headRefOid?: string }).headRefOid ?? '').toLowerCase();
    if (!FULL_SHA.test(oid) || !oid.startsWith(full)) throw new Error(`gh pr merge ${ref}: not merged: its head is ${oid.slice(0, 12) || 'unknown'}, not ${full}, the commit recorded to merge`);
    full = oid;
  }
  // w3088: in a gated repository the pilot merges only what pr_evidence.py passes, as ff-pr merge does (machine/evidenceGate.ts):
  // #3180 merged on green with its Evidence section failing. Through the same runner, so the script's own gh calls carry the
  // person's token. No script, no python, a FAIL or a usage error: not merged, and the worker hears the failing lines.
  const refused = await ghEvidenceRefusal(ref, run, evidenceScript);
  if (refused) throw new Error(`not merged: ${refused}`);
  const r = await run('gh', ['pr', 'merge', m[2], '-R', m[1], '--merge', '--match-head-commit', full], opts);
  if (r.code !== 0) throw new Error(`gh pr merge ${ref}: ${ghSaid(r)}`);
}

/**
 * w3758: what one portal saves between reads of a pull request's checks, so each read spends as little of the token's hourly
 * REST budget as it can: the refusals that do not change (a fine-grained token is refused statusCheckRollup and the runner
 * list every time: one GraphQL and one REST call per read, every two minutes, per gate), each remembered for REFUSED_FOR_MS
 * and then tried again, and the credential (`who`) its conditional reads are cached by (server/ghBudget.ts ghGet).
 */
export interface CheckReads {
  who?: string;
  refused: Map<string, number>;
  /** The pull request's state and head as the watch just read them (its health read): no second `gh pr view` for them. */
  known?: { state?: string; head?: string };
  /**
   * w3786: the commit the wait is for (its gate's head, what the worker pushed). Only that commit's checks or runs are read:
   * a pull request whose head is still another commit, as a cached or lagging read says straight after a push, is CI not
   * started yet, never the old head's verdict.
   */
  head?: string;
  now?: () => number;
}

/** w3786: what a reading at another commit than the wait's says: CI at the wait's head has not been read yet, so it holds. */
function notAtHead(ref: string, head: string, at: string | undefined): CiState {
  return { done: false, head: at, text: `${ref}'s head reads ${(at ?? 'unknown').slice(0, 7)}, not ${head.slice(0, 7)} (the commit waited on): CI at ${head.slice(0, 7)} is not read yet` };
}
/** How long a refusal that does not change is remembered before it is tried again (a token given the permission is seen within it). */
export const REFUSED_FOR_MS = 60 * 60_000;
const refusedNow = (c: CheckReads | undefined, key: string) => !!c && (c.refused.get(`${c.who ?? 'portal'} ${key}`) ?? 0) > (c.now?.() ?? Date.now());
const noteRefused = (c: CheckReads | undefined, key: string) => c?.refused.set(`${c.who ?? 'portal'} ${key}`, (c.now?.() ?? Date.now()) + REFUSED_FOR_MS);
/** A refusal for want of a permission, never a rate limit (w1186) or a failure to reach GitHub. */
const permissionRefusal = (r: RunResult) => r.code !== 0 && /Resource not accessible|HTTP 403/i.test(`${r.stderr}${r.stdout}`) && !isRateLimitText(`${r.stderr}${r.stdout}`);

export async function ghChecks(ref: string, run: Runner = runProc, online?: (machineId: string) => boolean | undefined, reads?: CheckReads): Promise<CiState> {
  const m = CI_REF.exec(ref);
  if (!m) throw new Error(`"${ref}" is not a pull request (owner/repo#123)`);
  const opts = { timeoutMs: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } };
  const get = (path: string) => ghGet(run, path, opts, reads?.who);
  const want = reads?.head?.trim().toLowerCase() || undefined;
  const away = await awayNow(m[1], run, opts, online, reads);
  const rollupKey = `${m[1]} statusCheckRollup`;
  // w3758: a rollup this credential was refused is not asked for again until REFUSED_FOR_MS has passed.
  const r: RunResult = refusedNow(reads, rollupKey)
    ? { code: 1, stdout: '', stderr: 'statusCheckRollup: refused to this token (remembered, w3758)' }
    : await run('gh', ['pr', 'view', m[2], '-R', m[1], '--json', 'state,statusCheckRollup,headRefOid'], opts);
  if (r.code === 0) {
    const pr = JSON.parse(r.stdout) as { state?: string; statusCheckRollup?: GhCheck[]; headRefOid?: string };
    // w3786: a rollup of another commit than the one waited on (GitHub not caught up with the push yet, or a later push)
    // says nothing of the wait's CI: that commit's own runs are read instead.
    if (want && pr.state !== 'MERGED' && pr.state !== 'CLOSED' && !sameCommit(pr.headRefOid, want)) return runsAtHead(ref, m[1], want, pr.headRefOid, away, get);
    const s = { ...checksState(pr, ref, away), ...(pr.headRefOid ? { head: pr.headRefOid } : {}) };
    return s.none && pr.headRefOid ? queuedRunsOr(s, ref, m[1], pr.headRefOid, get) : s;
  }
  if (permissionRefusal(r)) noteRefused(reads, rollupKey);
  let pr: { state?: string; headRefOid?: string };
  if (reads?.known?.head && reads.known.state) pr = { state: reads.known.state, headRefOid: reads.known.head };
  else {
    const p = await run('gh', ['pr', 'view', m[2], '-R', m[1], '--json', 'state,headRefOid'], opts);
    if (p.code !== 0) throw new Error(`gh pr view ${ref}: ${ghSaid(p)}`);
    pr = JSON.parse(p.stdout) as { state?: string; headRefOid?: string };
  }
  if (pr.state === 'MERGED' || pr.state === 'CLOSED') return { ...checksState(pr, ref), ...(pr.headRefOid ? { head: pr.headRefOid } : {}) };
  if (!pr.headRefOid) throw new Error(`gh pr view ${ref} gave no head commit; its checks: ${ghSaid(r)}`);
  // w3786: the runs of the commit waited on, whatever head the (possibly cached) health read gave.
  const a = await get(`repos/${m[1]}/actions/runs?head_sha=${want ?? pr.headRefOid}&per_page=100`);
  if (a.code !== 0) {
    // w889: the last reading, the PR's merge state (Pull requests: read), which tells a green finish from a running CI.
    const ms = await get(`repos/${m[1]}/pulls/${m[2]}`);
    const said = `its checks: ${ghSaid(r)}; its Actions runs: ${ghSaid(a)}`;
    if (ms.code !== 0) throw new Error(`${said}; its merge state: ${ghSaid(ms)}`);
    const pull = JSON.parse(ms.stdout) as { mergeable_state?: string; head?: { sha?: string } | string };
    const state: MergeState = { mergeable_state: pull.mergeable_state, head: typeof pull.head === 'string' ? pull.head : pull.head?.sha };
    if (want && !sameCommit(state.head, want)) return notAtHead(ref, want, state.head);
    const green = mergeStateCi(state, ref);
    if (green) return { ...green, ...(state.head ? { head: state.head } : {}) };
    throw new Error(`${said}; its merge state: ${state.mergeable_state ?? 'unknown'} (pending or failed checks cannot be told apart from it)`);
  }
  if (!rollupRefusedLogged) {
    rollupRefusedLogged = true;
    console.warn(`blocker watch: gh cannot read pull requests' checks (${ghSaid(r)}); CI blocks read their GitHub Actions runs instead`);
  }
  const body = JSON.parse(a.stdout) as { workflow_runs?: (GhRun & { id?: number })[] };
  const runs = await orUnindexedRuns(m[1], want ?? pr.headRefOid, body.workflow_runs ?? [], get);
  const settled = await settleAwayRuns(m[1], runs, away, get);
  const s = await ranLongOf(runsState({ workflow_runs: runs }, ref, want ?? pr.headRefOid), m[1], runs, get);
  return settled && s.green ? { ...s, text: s.text + awayNote(settled, away) } : s;
}

/** w7945: what each finished run attempt's jobs say ("owner/repo/<run id>/<attempt>"): a job failed, or one ran long. */
const cancelRuns = new Map<string, { failed?: string; long?: true }>();
/** The most cancelled runs of one reading whose jobs ranLongOf reads; more count as ranLong. */
const CANCEL_RUNS_READ = 10;
const JOB_FAILED = ['failure', 'timed_out', 'startup_failure', 'action_required'];

/**
 * w7945: a cancelled reading looked at through the jobs of its cancelled runs (at most CANCEL_RUNS_READ).
 * - A job that failed inside a run GitHub reports cancelled (lint failed, then an owner's clear-out cancelled the rest:
 *   14 of 60 cancelled ffu PR runs, measured 2026-12-03 in review 9) makes it a failure, worded and woken as one.
 * - A cancelled job with a runner that ran CANCEL_RAN_MS or more, jobs that cannot be read, or too many runs to read,
 *   may be a time-limit hang (`ranLong`), which a CI hold does not hold.
 * `cancelId` names the cancel (its runs and attempts), so a re-run's cancel is a new one.
 */
export async function ranLongOf(s: CiState, repo: string, runs: readonly (GhRun & { id?: number; run_attempt?: number })[], get: (path: string) => Promise<RunResult>): Promise<CiState> {
  if (!s.cancelled) return s;
  const lc = (x: string | null | undefined) => (x ?? '').toLowerCase();
  const cancelled = runs.filter((r) => lc(r.conclusion) === 'cancelled');
  const out: CiState = { ...s, cancelId: `runs:${cancelled.map((r) => `${r.id ?? '?'}/${r.run_attempt ?? 1}`).sort().join(',')}` };
  let long = cancelled.length > CANCEL_RUNS_READ;
  for (const r of cancelled.slice(0, CANCEL_RUNS_READ)) {
    if (!r.id) {
      long = true;
      continue;
    }
    const key = `${repo}/${r.id}/${r.run_attempt ?? 1}`;
    let v = cancelRuns.get(key);
    if (!v) {
      const j = await get(`repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`);
      let jobs: { name?: string; status?: string | null; conclusion?: string | null; runner_name?: string | null; started_at?: string | null; completed_at?: string | null }[];
      try {
        if (j.code !== 0) throw new Error(j.stderr);
        jobs = (JSON.parse(j.stdout) as { jobs?: typeof jobs }).jobs ?? [];
      } catch {
        long = true;
        continue;
      }
      const bad = jobs.filter((x) => JOB_FAILED.includes(lc(x.conclusion)));
      v = {
        ...(bad.length ? { failed: `${r.name}: ${bad.slice(0, 3).map((x) => `${x.name ?? 'a job'} ${lc(x.conclusion)}`).join(', ')}, then cancelled` } : {}),
        ...(jobs.some((x) => lc(x.conclusion) === 'cancelled' && !!x.runner_name && Date.parse(x.completed_at ?? '') - Date.parse(x.started_at ?? '') >= CANCEL_RAN_MS) ? { long: true as const } : {}),
      };
      // Read once: a finished attempt's jobs never change (review 8); kept only once every job reads completed.
      if (jobs.every((x) => lc(x.status ?? 'completed') === 'completed')) {
        cancelRuns.set(key, v);
        if (cancelRuns.size > 2000) cancelRuns.delete(cancelRuns.keys().next().value!);
      }
    }
    if (v.failed) {
      const { cancelled: _c, ranLong: _r, cancelId: _i, ...rest } = s;
      return { ...rest, failed: v.failed, text: s.text.replace(/cancelled, not failed \(.*\)$/, `failed (${v.failed})`) };
    }
    if (v.long) long = true;
  }
  return long ? ranLongText(out) : out;
}

/**
 * w3786: CI at `head`, the commit a wait is for, read from its own Actions runs when the pull request reads another head
 * (`at`). No run at it, or runs that cannot be read, hold the wait (notAtHead), never the other head's verdict.
 */
async function runsAtHead(ref: string, repo: string, head: string, at: string | undefined, away: readonly string[], get: (path: string) => Promise<RunResult>): Promise<CiState> {
  const a = await get(`repos/${repo}/actions/runs?head_sha=${head}&per_page=100`);
  if (a.code !== 0) return notAtHead(ref, head, at);
  let runs: (GhRun & { id?: number })[];
  try {
    runs = (JSON.parse(a.stdout) as { workflow_runs?: (GhRun & { id?: number })[] }).workflow_runs ?? [];
  } catch {
    return notAtHead(ref, head, at);
  }
  runs = (await orUnindexedRuns(repo, head, runs, get)).filter((r) => !r.head_sha || sameCommit(r.head_sha, head));
  if (!runs.length) return { ...notAtHead(ref, head, at), none: true };
  const settled = await settleAwayRuns(repo, runs, away, get);
  const s = await ranLongOf(runsState({ workflow_runs: runs }, ref, head), repo, runs, get);
  return settled && s.green ? { ...s, text: s.text + awayNote(settled, away) } : s;
}

/**
 * w3527: a pull request with no check runs may still have a workflow run for its head: a run "pending" on a concurrency
 * group or "queued" for a busy self-hosted runner has no jobs yet, so no check runs (measured 2026-11-08 on
 * Final-Factory/ffu#433: run 42435334681 status "pending", zero jobs, an empty rollup for 15+ min). Such a run is CI that
 * exists and is pending, never "no CI run" (w3504's worker was woken four times in 20 minutes by that clear). When the
 * runs cannot be read, the rollup's answer stands.
 */
async function queuedRunsOr(none: CiState, ref: string, repo: string, head: string, get: (path: string) => Promise<RunResult>): Promise<CiState> {
  const a = await get(`repos/${repo}/actions/runs?head_sha=${head}&per_page=100`);
  if (a.code !== 0) return none;
  let runs: (GhRun & { id?: number })[];
  try {
    runs = (JSON.parse(a.stdout) as { workflow_runs?: (GhRun & { id?: number })[] }).workflow_runs ?? [];
  } catch {
    return none;
  }
  const at = (await orUnindexedRuns(repo, head, runs, get)).filter((r) => !r.head_sha || sameCommit(r.head_sha, head));
  const q = queuedRunsState(at, ref);
  if (q) return { ...q, head };
  // w7760: finished runs at the head are its CI too. A run started by hand (workflow_dispatch) while GitHub created no
  // pull_request run for the push is not in the pull request's checks: measured 2026-12-02 on Final-Factory/ff-factory#1859
  // (run 46934279952 at 33ac05d) and #1867 (run 46934122636 at 9a7a677), both finished green, both absent from the
  // head_sha filter and found only in the unfiltered list. Read as "no checks yet", each woke its worker to push again.
  // Their finish ends the wait, but never as `green`: the pull request's own workflows (path-filtered ones such as
  // vm-scripts.yml, the merge with its base) may not have run, so merge on green (clearAll) leaves the merge to the worker.
  if (at.length) {
    const { green: _green, ...s } = await ranLongOf(runsState({ workflow_runs: at }, ref, head), repo, at, get);
    const passed = _green ? "; FF Factory does not merge on these by itself, since the pull request's own workflows may not have run" : '';
    return { ...s, text: `${s.text} (runs at the head that the pull request's checks do not list, such as one started by hand${passed})` };
  }
  return none;
}

/**
 * w6158: a commit's runs when the `head_sha` filter gave none of them. GitHub's filtered run search (head_sha, branch,
 * status, event, created, check_suite_id) can miss a run for a long time while the unfiltered list has it: measured
 * 2026-11-26 on Final-Factory/ffu#1203, run 45871131161 (pull_request, head b3d2850, created 17:50:46Z, status "queued"
 * with jobs running) was absent from every filtered list at 18:15 and after, while `actions/runs?per_page=100` and
 * `commits/<sha>/check-suites` both had it. Two workers were resumed with "no CI run exists" by that miss. So the newest
 * 100 runs unfiltered are searched for the head, then the commit's GitHub Actions check suites (those with check runs; a
 * suite with none is an app that never ran here). Runs that cannot be read leave `runs` as they were.
 */
export async function orUnindexedRuns(repo: string, head: string, runs: (GhRun & { id?: number })[], get: (path: string) => Promise<RunResult>): Promise<(GhRun & { id?: number })[]> {
  if (runs.some((r) => !r.head_sha || sameCommit(r.head_sha, head))) return runs;
  const l = await get(`repos/${repo}/actions/runs?per_page=100`);
  if (l.code === 0) {
    try {
      const found = ((JSON.parse(l.stdout) as { workflow_runs?: (GhRun & { id?: number })[] }).workflow_runs ?? []).filter((r) => !!r.head_sha && sameCommit(r.head_sha, head));
      if (found.length) return found;
    } catch {
      /* unreadable: the check suites next */
    }
  }
  const c = await get(`repos/${repo}/commits/${head}/check-suites?per_page=100`);
  if (c.code !== 0) return runs;
  try {
    const suites = (JSON.parse(c.stdout) as { check_suites?: { id?: number; status?: string; conclusion?: string | null; head_sha?: string; latest_check_runs_count?: number; app?: { slug?: string } }[] }).check_suites ?? [];
    const actions = suites.filter((x) => x.app?.slug === 'github-actions' && (x.latest_check_runs_count ?? 0) > 0);
    return actions.length ? actions.map((x) => ({ name: `GitHub Actions check suite ${x.id ?? '?'}`, status: x.status, conclusion: x.conclusion, head_sha: x.head_sha ?? head })) : runs;
  } catch {
    return runs;
  }
}

/** w3527: what a head's workflow runs say when its pull request has no check runs yet: pending while any is unfinished; undefined when it has none or all finished (w7760: finished ones are then read by runsState in queuedRunsOr). */
export function queuedRunsState(runs: (GhRun & { id?: number })[], ref: string): CiState | undefined {
  const open = runs.filter((r) => (r.status ?? '').toLowerCase() !== 'completed');
  if (!open.length) return undefined;
  const which = open.slice(0, 3).map((r) => `${r.name ?? 'a run'}${r.id ? ` (run ${r.id})` : ''} ${(r.status ?? 'queued').toLowerCase()}`).join(', ');
  return { done: false, text: `${open.length} of ${runs.length} workflow runs on ${ref} waiting to start, no jobs picked up yet: ${which}` };
}

/**
 * w3147: the away labels (machine/awayRunners.ts) of `repo` whose runners are all offline now; when no runner list is
 * readable, those whose FF Factory machine is offline. w6828: the repository's list and the organization's (w6824 moved the
 * machines' ffu runners to an organization runner group) are read and merged; a label no listed runner carries goes by
 * the machine link too (awayLabels). Either list refused or unreadable, the other stands alone.
 */
async function awayNow(repo: string, run: Runner, opts: RunOptions, online?: (machineId: string) => boolean | undefined, reads?: CheckReads): Promise<readonly string[]> {
  const labels = awayLabelsOf(repo);
  if (!labels.length) return [];
  const paths = runnerListPaths(repo);
  // w3758: a runner list this credential was refused is not asked for again until REFUSED_FOR_MS has passed (one REST call a read).
  // A list cut short (a later page failed) is unreadable, not whole: a runner on the unread page may be online (w6830).
  const list = async (path: string, key: string): Promise<{ runners?: AwayRunner[] } | undefined> => {
    if (refusedNow(reads, key)) return undefined;
    const runners: AwayRunner[] = [];
    for (let page: number | undefined = 1; page !== undefined; ) {
      const r = await ghGet(run, `${path}?per_page=100${page > 1 ? `&page=${page}` : ''}`, opts, reads?.who);
      // The repository's list needs Administration: read, the organization's Self-hosted runners: read (organization).
      if (r.code !== 0) {
        if (permissionRefusal(r)) noteRefused(reads, key);
        return undefined;
      }
      let body: { runners?: AwayRunner[]; total_count?: number };
      try {
        body = JSON.parse(r.stdout) as typeof body;
      } catch {
        return undefined;
      }
      runners.push(...(body.runners ?? []));
      page = nextRunnerPage(page, body, runners.length);
    }
    return { runners };
  };
  const [own, org] = [await list(paths.repo, `${repo} runners`), await list(paths.org, `${repo.split('/')[0]} org runners`)];
  if (!own && !org) return offlineByMachine(labels, online);
  return awayLabels(mergeRunners(own, org), labels, online);
}

/** w7945 (review 15): whether a run's ended bad legs are all cancels that never ran on a runner for CANCEL_RAN_MS. */
const lcOf = (x: string | null | undefined) => (x ?? '').toLowerCase();
export function ownerCancel(jobs: readonly (Leg & { runner_name?: string | null; started_at?: string | null; completed_at?: string | null })[]): boolean {
  const bad = jobs.filter((x) => !!x.conclusion && !['success', 'skipped', 'neutral'].includes(lcOf(x.conclusion)));
  return bad.length > 0 && bad.every((x) => lcOf(x.conclusion) === 'cancelled' && !(x.runner_name && Date.parse(x.completed_at ?? '') - Date.parse(x.started_at ?? '') >= CANCEL_RAN_MS));
}

/**
 * w3147: mark each unfinished run that waits only on away legs as a green finish, in place; answers how many away legs it
 * skipped. w3272: and each unfinished run with a failed leg as a red one, whether or not a label is away now.
 */
async function settleAwayRuns(repo: string, runs: (GhRun & { id?: number })[], away: readonly string[], get: (path: string) => Promise<RunResult>): Promise<number> {
  if (!awayLabelsOf(repo).length) return 0;
  let legs = 0;
  for (const w of runs) {
    if ((w.status ?? '').toLowerCase() === 'completed' || !w.id) continue;
    const j = await get(`repos/${repo}/actions/runs/${w.id}/jobs?per_page=100`);
    if (j.code !== 0) continue;
    let jobs: Leg[];
    try {
      jobs = (JSON.parse(j.stdout) as { jobs?: Leg[] }).jobs ?? [];
    } catch {
      continue;
    }
    const s = settleJobs(jobs, away);
    if (!s) continue;
    w.status = 'completed';
    // w7945 (review 15): an owner's cancel of an ffu batch run keeps it in progress for minutes, at times over an hour (crosscompare and culprit run always()),
    // and fail-fast would read its cancelled legs as failed. When every bad leg is a cancel that did not run on a runner for
    // CANCEL_RAN_MS (not a possible time-limit hang), the run is settled cancelled: told "cancelled, not failed" and held as one.
    if (s.conclusion === 'failure' && ownerCancel(jobs)) {
      w.conclusion = 'cancelled';
      continue;
    }
    w.conclusion = s.conclusion;
    if (s.conclusion === 'failure') w.name = `${w.name ?? w.id}${failedNote(s.failed)}`;
    else legs += s.legs;
  }
  return legs;
}
