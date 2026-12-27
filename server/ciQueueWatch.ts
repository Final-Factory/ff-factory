// w9702: FF Factory's CI priority queue, the GitHub half (the rules are server/ciQueue.ts). Each look of the blocker watch,
// once a minute a repo: read the repo's unfinished runs and the org's runners, order FF Factory's own waiting PR gate runs
// (requests Blocked on CI there) by priority and age, hold back (cancel) the queued ones past the free runners, and admit
// held-back ones as runners free, on today's trunk. Never throws; a failed read does nothing this look (fail open).
import type { CiQueueCancel, CiQueueEntry, CiQueueState, WorkPriority } from '../shared/types.ts';
import { isTemporaryGithubError, type Runner } from './githubTokens.ts';
import { conflictWakeLine, remergeHint, type ConflictWakeRoute } from './ffuConflicts.ts';
import { ADMIT_DROP_MS, ADMIT_GRACE_MS, CANCEL_MEMORY_MS, CONFLICT_PASSOVER_MAX, EARLY_CONFLICT_COOLDOWN_MS, EARLY_CONFLICT_MAX_WAKES, EARLY_CONFLICT_WAKES_PER_LOOK, FILE_FETCH_BUDGET_PER_LOOK, MAX_CONFLICT_BACKFILLS, IN_USE_WAKE_MS, ONCE_GREEN_READS_PER_LOOK, QUEUE_LOOK_MS, admitRetryMs, cancelOf, ciEarlyConflictFrontLimit, ciOnceGreenFirstOn, ciQueueConflictsMode, ciQueueScaleMode, entryOf, leads, matchesCancelledRun, needsPool, heldSinceOf, isMootRead, placeOf, poolOf, queueAlive, queueLine, queuePlan, sameSha, heldBackText, type QueueCand, type QueueFailing, pickReason, pickText } from './ciQueue.ts';
import { REPO_CI, behindTrunk, cancelRun, isTrunkMergeOf, onceGreen, type OnceGreen, orgRunners, prFilePaths, prHead, prOfRun, prsMergeable, rerunRun, reservedRunners, runJobs, runOf, runsOfHead, trunkTip, unfinishedRuns, updateBranch, workflowOf, type ActionsRun, type ActionsRunner, type RepoCi } from './repoCi.ts';
import { isRevertBranch } from './trunkHold.ts';

/** One request's CI wait on a pull request of a queue repo, as the ledger has it. */
export interface CiQueueWait {
  request: string;
  priority?: WorkPriority;
  ref: string;
  pr: number;
  head?: string;
  /** When the wait was set (ISO). */
  at: string;
  /** w10234: fixes a broken trunk (red main): always goes first, bypasses throttle, never held back. */
  trunkFix?: boolean;
  /** w10234: in-flight pre-merge freshness recheck: never cancelled/re-queued by the queue. */
  recheck?: boolean;
  /** w10845: what the blocker watch last read of it, as the ledger keeps it (it outlives the queue's own state). */
  lastRead?: string;
}

export interface CiQueueLedger {
  /** The open CI waits (Blocked requests' ci gates, not set aside by a hold) on pull requests of `repo`. */
  ciQueueWaits(repo: string): CiQueueWait[];
  /** Whether a CI hold of any kind holds `repo` now (the queue then admits and cancels nothing). */
  ciQueuePaused(repo: string): boolean;
  getCiQueue(repo: string): CiQueueState | undefined;
  putCiQueue(repo: string, s: CiQueueState): void;
  /** The trunk was merged into a waited-on branch: its CI waits at `from` now wait on `to`. */
  moveCiHead(ref: string, from: string, to: string, opts?: { by?: 'ci-queue' | 'fresh-before-merge'; recheck?: boolean }): void;
  /** Merging the trunk in conflicted: wake the requests waiting on `ref` with `why`. */
  wakeCiWait(ref: string, why: string): string[];
  /** w11691: why the trunk may not be merged into `ref`'s branch now (its worker is in a turn, or has unpushed commits). */
  branchInUse?: (ref: string, head: string) => { why: string } | undefined;
  /** w11660: the pull request gate runs of `repo` that failed on a break of the trunk. */
  trunkBreakRuns?: (repo: string) => ReadonlySet<number>;
  /** w10234: PR numbers of open automatic batch-revert PRs in `repo` (first in the CI queue). */
  pendingReverts?: (repo: string) => number[];
}

export interface CiQueueWatchDeps {
  ledger: CiQueueLedger;
  gh: (repo: string) => Runner;
  now?: () => number;
  repos?: readonly RepoCi[];
  log?: (line: string) => void;
  /** The org's runners (default: read through the repo's gh). */
  runners?: (gh: Runner, org: string) => Promise<ActionsRunner[]>;
  /** The places always kept in GitHub's queue (default QUEUE_FLOOR; tests of the room alone set 0). */
  floor?: number;
  /** w10750: live config ciQueueConflicts ('off' | 'early' | 'on'; unset = 'on'). */
  conflictsMode?: () => unknown;
  /** w10758: live config ciQueueScale ('off' | 'poll-only' | 'on'; unset = 'on'). */
  scaleMode?: () => unknown;
  /** w10758: live config ciEarlyConflictFront ('off' | 'on' | 1..50; unset = 'off' uncapped). */
  earlyConflictFront?: () => unknown;
  /** w10758: live config ciOnceGreenFirst ('on' | 'off'; unset = 'on'). */
  onceGreenFirst?: () => unknown;
}

/** Max cached PR file-path lists kept in memory (keyed by repo#pr@head). */
const PR_FILES_CACHE_MAX = 500;

/** How often the org's runner groups are read for runners reserved from pull requests (they change by hand, rarely). */
export const RESERVED_READ_MS = 30 * 60_000;
/** w11371: if a CiQueueWatch tick stays busy longer than this (e.g. hung GitHub call), log and self-recover. */
export const QUEUE_STUCK_MS = 5 * 60_000;

const iso = (t: number) => new Date(t).toISOString();
/** w10856: GitHub's refusal of a second start: the branch moved off the head named (update-branch), or the run runs already. */
const ALREADY_STARTED = /expected.head.sha|already running/i;
/** w10856: `e` was started (or its worker has it): nothing is left of its failed tries. */
const started = (e: CiQueueEntry) => {
  for (const k of ['tries', 'retryAt', 'lastError', 'asked', 'inUseSince'] as const) delete e[k];
};

export class CiQueueWatch {
  private lastLook = new Map<string, number>();
  private busy = false;
  private busySince = 0;
  private busyRepo?: string;
  private slowLoggedAt = 0;
  private tickGen = 0;
  /** w10845: the looks of each repo that failed in a row (fail open once they did for QUEUE_STALE_MS). */
  private failing = new Map<string, QueueFailing>();
  /** w10845: the repos whose saved state this process has checked against the ledger's CI waits (once, at its first look). */
  private checked = new Set<string>();
  /** The newest order per repo, refs first to last, for a wait's place. */
  private orders = new Map<string, QueueCand[]>();
  /** The runners reserved from pull requests per repo, and when they were read. */
  private reserved = new Map<string, { at: number; names: string[] }>();
  /** w10750: cached changed file paths per PR head (`repo#pr@head`). */
  private prFilesCache = new Map<string, string[]>();
  /** w10750: carry early-wake history across conflict re-pushes for the same PR. */
  private earlyHistory = new Map<string, { wakes: number; lastAt?: string }>();
  /** w10758: in-progress gate runs seen on the previous look per repo (`ref@head` -> lower-case ref). */
  private prevInProgress = new Map<string, Map<string, string>>();
  /** w10758: PR refs whose in-progress gate run disappeared since the last look (just finished -> poll immediately). */
  private justFinished = new Set<string>();
  /** w10758: whether a head's own content passed its gate before (readOnceGreen), and the failure that says it did not. */
  private onceGreenHeads = new Map<string, OnceGreen>();
  private d: CiQueueWatchDeps;

  constructor(d: CiQueueWatchDeps) {
    this.d = d;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  private log(line: string) {
    (this.d.log ?? console.log)(`ci queue: ${line}`);
  }

  private repos() {
    return (this.d.repos ?? REPO_CI).filter((c) => c.queue.mode !== 'off');
  }

  async tick(): Promise<void> {
    const startNow = this.now();
    if (this.busy) {
      const elapsed = startNow - this.busySince;
      if (elapsed >= QUEUE_STUCK_MS) {
        this.log(`WARNING: look on ${this.busyRepo ?? 'unknown'} stuck for ${Math.round(elapsed / 60_000)} min; recovering`);
        this.busy = false;
      } else {
        if (elapsed >= 2 * QUEUE_LOOK_MS && startNow - this.slowLoggedAt >= 2 * QUEUE_LOOK_MS) {
          this.log(`look on ${this.busyRepo ?? 'unknown'} still running after ${Math.round(elapsed / 60_000)} min`);
          this.slowLoggedAt = startNow;
        }
        return;
      }
    }
    const gen = ++this.tickGen;
    this.busy = true;
    this.busySince = startNow;
    this.slowLoggedAt = 0;
    try {
      for (const c of this.repos()) {
        const now = this.now();
        if (now - (this.lastLook.get(c.repo) ?? 0) < QUEUE_LOOK_MS - 5_000) continue;
        this.lastLook.set(c.repo, now);
        this.busyRepo = c.repo;
        try {
          await this.look(c);
          this.failing.delete(c.repo);
          this.checked.add(c.repo);
        } catch (e) {
          this.failing.set(c.repo, { since: this.failing.get(c.repo)?.since ?? now, last: now });
          this.log(`${c.repo}: ${(e as Error).message}`);
        }
      }
    } finally {
      if (this.tickGen === gen) {
        this.busy = false;
        this.busyRepo = undefined;
      }
    }
  }

  /**
   * The text a CI wait on `ref` at `head` reads instead of its run's cancel (or its missing run, once admitted), or undefined:
   * not held back, or the queue's looks keep failing (fail open: the cancel then reads as a cancel and wakes its worker).
   */
  hold(ref: string, head: string | undefined, read: { cancelled?: true; failed?: string; none?: boolean; done: boolean; head?: string; cancelId?: string } | undefined): string | undefined {
    const c = this.repos().find((x) => ref.toLowerCase().startsWith(`${x.repo.toLowerCase()}#`));
    if (!c || c.queue.mode !== 'on') return undefined;
    const s = this.d.ledger.getCiQueue(c.repo);
    const alive = queueAlive(this.failing.get(c.repo));
    const paused = this.d.ledger.ciQueuePaused(c.repo);
    if (!alive && !paused) return undefined;
    const h = head || read?.head;
    const order = (this.orders.get(c.repo) ?? []).map((x) => x.ref);
    const p = placeOf(s, ref, h, order.length ? order : undefined);
    if (!p) {
      // w10624 / w11352 / w11371: no entry, but FF Factory (the queue or a trunk/mass-merge hold) cancelled this very run
      // (its wait went and was set again, moved to another grouped request, or was set after the cancel): the next look
      // re-queues it. A different run or later attempt on the same head cancelled by a person or time limit does not match
      // and wakes its worker.
      const known = cancelOf(s, ref, h);
      const moot = isMootRead(known, read);
      const x = moot ? known : read?.cancelled ? (known ?? this.lostHold(c, s, ref, h)) : undefined;
      if (!x) return undefined;
      if (!alive && (!x.why || x.why === 'queue')) return undefined;
      return moot || matchesCancelledRun(x.run, read?.cancelId, x.attempt) ? heldBackText(ref, { place: order.length + 1, of: order.length + 1, entry: entryOf(x, ref) }) : undefined;
    }
    if (!alive && (!p.entry.why || p.entry.why === 'queue')) return undefined;
    if (p.entry.conflict) return undefined;
    // w11474: it failed on the trunk's break, since fixed: that result wakes nobody, its fresh run's does.
    if (isMootRead(p.entry, read)) return heldBackText(ref, p);
    if (read?.cancelled && !matchesCancelledRun(p.entry.run, read.cancelId, p.entry.attempt)) return undefined;
    // Held back: its run reads cancelled. Admitted: the re-run or the merged head's run may not be read yet. w10890: a read
    // that failed says nothing against the queue's own cancel, so a held-back wait stays one (two failed backstop reads 15
    // min apart read as "could not read CI for 15 min" and cleared it).
    if (!read || read.cancelled || (p.entry.admittedAt && read.none)) return heldBackText(ref, p);
    return undefined;
  }

  /**
   * w10758: O(1) check (zero GitHub API calls) whether `ref` at `head` is currently held back in the CI queue
   * (cancelled and not yet admitted or conflicted). BlockerWatch uses this to skip per-PR polling of held-back PRs,
   * eliminating the O(N) GitHub REST rate-limit death spiral at 100-500 waiting PRs.
   */
  isHeldBack(ref: string, head: string | undefined): string | undefined {
    if (ciQueueScaleMode(this.d.scaleMode?.()) === 'off') return undefined;
    const c = this.repos().find((x) => ref.toLowerCase().startsWith(`${x.repo.toLowerCase()}#`));
    if (!c || c.queue.mode !== 'on') return undefined;
    const s = this.d.ledger.getCiQueue(c.repo);
    if (!queueAlive(this.failing.get(c.repo))) return undefined;
    const order = (this.orders.get(c.repo) ?? []).map((x) => x.ref);
    const p = placeOf(s, ref, head, order.length ? order : undefined);
    if (!p) {
      const x = cancelOf(s, ref, head);
      return x ? heldBackText(ref, { place: order.length + 1, of: order.length + 1, entry: entryOf(x) }) : undefined;
    }
    if (p.entry.conflict || p.entry.admittedAt) return undefined;
    return heldBackText(ref, p);
  }

  /**
   * w10845: until this process's first good look has checked the saved state, a wait the ledger last read as held back is
   * taken as held back though the state has no trace of it (it was lost across the restart): restoreLost puts it back.
   */
  private lostHold(c: RepoCi, s: CiQueueState | undefined, ref: string, head: string | undefined): CiQueueCancel | undefined {
    if (!head || this.checked.has(c.repo)) return undefined;
    const w = this.lost(c, s).find((x) => x.w.ref.toLowerCase() === ref.toLowerCase() && sameSha(x.w.head!, head));
    return w && { ref: w.w.ref, head, run: 0, since: w.since, at: iso(this.now()) };
  }

  /** The waits the ledger last read as held back that the queue's state knows nothing of, with since when they were. */
  private lost(c: RepoCi, s: CiQueueState | undefined): { w: CiQueueWait; since: string }[] {
    return this.d.ledger.ciQueueWaits(c.repo).flatMap((w) => {
      const since = heldSinceOf(w.lastRead, w.at);
      const known = s?.entries.some((e) => e.ref.toLowerCase() === w.ref.toLowerCase()) || cancelOf(s, w.ref, w.head);
      return since && w.head && !known ? [{ w, since }] : [];
    });
  }

  /**
   * w10845: the guard at a process's first look. The ledger's CI waits, not the queue's saved state, say what was held back
   * before the restart: a wait last read as held back that the state lost is remembered as the queue's cancel again (its
   * run read from GitHub), and the look puts it back at its old place. A GitHub error throws: the look fails, the waits stay
   * held (lostHold), and the next look tries again.
   */
  private async restoreLost(gh: Runner, c: RepoCi, s: CiQueueState, now: number): Promise<void> {
    const lost = this.lost(c, s);
    let back = 0;
    for (const { w, since } of lost) {
      const runs = (await runsOfHead(gh, c, w.head!)).filter((r) => r.event === 'pull_request' && workflowOf(r) === c.gateWorkflow);
      const run = runs.sort((a, b) => b.id - a.id)[0];
      if (run?.status !== 'completed' || run.conclusion !== 'cancelled') continue;
      s.cancelled!.push({ ref: w.ref, head: w.head!, run: run.id, since, at: iso(now) });
      back++;
    }
    if (lost.length) this.log(`WARNING: ${c.repo}: ${lost.length} waits were held back before the restart and are not in the saved queue; ${back} put back from the ledger's CI waits`);
  }

  /** w10758: consume PR refs whose in-progress gate run finished since the last look (so BlockerWatch merges them immediately). */
  consumeJustFinished(): Set<string> {
    const out = new Set(this.justFinished);
    this.justFinished.clear();
    return out;
  }

  /** ci_hold's listing: one block per queue repo. */
  listing(): string {
    return this.repos()
      .map((c) => {
        const order = this.orders.get(c.repo) ?? [];
        return queueLine(c.repo, this.d.ledger.getCiQueue(c.repo), c.queue.mode, order.map((x) => ({ ref: x.ref, priority: x.priority, since: x.since, request: `${x.request}${x.admitted ? ' admitted' : x.queued ? ' in GitHub\'s queue' : ' held back'}` })));
      })
      .join('\n');
  }

  /** One repo's look (public for tests). */
  async look(c: RepoCi): Promise<void> {
    const gh = this.d.gh(c.repo);
    const now = this.now();
    const dry = c.queue.mode !== 'on';
    const prev = this.d.ledger.getCiQueue(c.repo);
    const s: CiQueueState = {
      entries: dry ? [] : [...(prev?.entries ?? [])],
      ...(prev?.lastTrunkTip ? { lastTrunkTip: prev.lastTrunkTip } : {}),
      counts: { deferred: 0, admitted: 0, merged: 0, conflicts: 0, ...prev?.counts },
    };
    const runs = await unfinishedRuns(gh, c);
    const gate = runs.filter((r) => r.event === 'pull_request' && workflowOf(r) === c.gateWorkflow);
    // w10758: track in-progress gate runs that disappeared since the last look (just completed -> immediate BlockerWatch poll).
    const curInProg = new Map<string, string>();
    for (const r of gate) {
      if (r.status !== 'in_progress' || !r.head_sha) continue;
      const pr = prOfRun(r);
      if (pr) curInProg.set(`${c.repo.toLowerCase()}#${pr}@${r.head_sha.toLowerCase()}`, `${c.repo.toLowerCase()}#${pr}`);
    }
    const prevInProg = this.prevInProgress.get(c.repo);
    if (prevInProg) {
      for (const [key, ref] of prevInProg) {
        if (!curInProg.has(key)) this.justFinished.add(ref);
      }
    }
    this.prevInProgress.set(c.repo, curInProg);
    // w11371: a hold (`why && why !== 'queue'`) cancels in-progress runs, which stay `in_progress` for ~15-90s while the
    // runner tears down; never let that dying run wipe its own cancel record. A queue cancel (`why === 'queue'` / absent)
    // only cancels queued runs, so if that run is `in_progress` the cancel was refused and it started (w10624).
    const sameCancelledRun = (r: ActionsRun, run?: number, attempt?: number) =>
      !!run && r.id === run && (attempt === undefined || (r.run_attempt ?? 1) <= attempt);
    const isHoldCancel = (why?: string) => !!why && why !== 'queue';
    const runningOther = (head: string, run?: number, attempt?: number, why?: string) =>
      gate.some((r) => r.status === 'in_progress' && r.head_sha && sameSha(r.head_sha, head) && !(isHoldCancel(why) && sameCancelledRun(r, run, attempt)));
    const forget = (ref: string) => (s.cancelled = s.cancelled!.filter((x) => x.ref.toLowerCase() !== ref.toLowerCase()));
    // w10624 / w11371: the runs the queue or a hold cancelled, kept past their entry until they run again.
    s.cancelled = (prev?.cancelled ?? []).filter((x) => now - Date.parse(x.at) < CANCEL_MEMORY_MS && !runningOther(x.head, x.run, x.attempt, x.why));
    // A held-back run that is running was started by someone else, or its cancel never landed: nothing is held back.
    if (!dry && !this.checked.has(c.repo)) await this.restoreLost(gh, c, s, now);
    const waits = this.d.ledger.ciQueueWaits(c.repo);
    // w10856: a start GitHub answered with an error may have happened all the same: then it counts as admitted, never started twice.
    const unsettled = new Set<CiQueueEntry>();
    for (const e of [...s.entries]) {
      if (e.admittedAt || e.conflict || !e.asked) continue;
      if (!waits.some((w) => w.ref.toLowerCase() === e.ref.toLowerCase() && w.head && sameSha(w.head, e.head))) continue;
      const r = await this.settleStart(gh, c, e, runs);
      if (r === 'unknown') unsettled.add(e);
      else if (r === 'other') this.letGo(s, e, 'its branch was pushed while GitHub was failing to start its run');
      else if (r) {
        const from = e.head;
        this.log(`${e.ref}: GitHub had started it although it answered "${e.lastError}"; not started again${r.head ? `, now at ${r.head.slice(0, 10)}` : ''}`);
        Object.assign(e, { admittedAt: iso(now), ...(r.head ? { how: 'merged' as const, from, head: r.head } : { how: 'rerun' as const }) });
        if (r.head) {
          this.d.ledger.moveCiHead(e.ref, from, r.head);
          delete e.moot;
          s.counts!.merged++;
        }
        started(e);
        forget(e.ref);
        this.earlyHistory.delete(e.ref.toLowerCase());
        s.counts!.admitted++;
        this.d.ledger.putCiQueue(c.repo, s);
      }
    }
    s.entries = s.entries.filter((e) => e.admittedAt || !runningOther(e.head, e.run, e.attempt, e.why));
    for (const e of s.entries) {
      if (e.admittedAt || e.conflict) continue;
      forget(e.ref);
      s.cancelled.push({
        ref: e.ref,
        head: e.head,
        run: e.run,
        ...(e.attempt !== undefined ? { attempt: e.attempt } : {}),
        since: e.since,
        at: iso(now),
        ...(e.why && e.why !== 'queue' ? { why: e.why } : {}),
        ...(e.moot ? { moot: true as const } : {}),
      });
    }
    // 1. Admitted entries: the merged head is picked up, a run seen started ends the entry, one never seen is dropped.
    for (const e of [...s.entries]) {
      if (!e.admittedAt) continue;
      const age = now - Date.parse(e.admittedAt);
      if (e.how === 'merged' && e.from && sameSha(e.head, e.from)) {
        const pr = Number(e.ref.split('#')[1]);
        const h = (await prHead(gh, c, pr).catch(() => undefined))?.head;
        if (h && !sameSha(h, e.from)) {
          this.d.ledger.moveCiHead(e.ref, e.from, h);
          e.head = h;
          delete e.moot;
          this.log(`${e.ref}: the trunk merged in, now at ${h.slice(0, 10)}`);
        }
      }
      const run = runs.find((r) => r.head_sha && sameSha(r.head_sha, e.head) && workflowOf(r) === c.gateWorkflow);
      if ((run && run.status === 'in_progress') || (!run && age > ADMIT_DROP_MS) || (!run && age > ADMIT_GRACE_MS && !(e.how === 'merged' && e.from && sameSha(e.head, e.from)))) s.entries = s.entries.filter((x) => x !== e);
    }
    // w11352: a wait set without `head` (e.g. after a grouped request moves between workers) still matches a queue entry or
    // self-cancelled run if the pull request's current head on GitHub is the same commit.
    const headOf = new Map<string, string>();
    for (const w of waits) {
      if (w.head) continue;
      const k = w.ref.toLowerCase();
      if (headOf.has(k)) continue;
      const known = s.entries.some((e) => e.ref.toLowerCase() === k && !e.conflict) || s.cancelled.some((x) => !x.ref || x.ref.toLowerCase() === k);
      if (!known) continue;
      const h = (await prHead(gh, c, w.pr).catch(() => undefined))?.head;
      if (h) headOf.set(k, h);
    }
    const waitHead = (w: CiQueueWait) => w.head ?? headOf.get(w.ref.toLowerCase());
    // 2. Entries whose wait is gone (unblocked, closed, a new push) end; a conflict's entry stays until its next wait, for its place.
    s.entries = s.entries.filter((e) => e.admittedAt || waits.some((w) => {
      const wh = waitHead(w);
      return w.ref.toLowerCase() === e.ref.toLowerCase() && (e.conflict || (wh && (sameSha(wh, e.head) || (e.from && sameSha(wh, e.from)))));
    }));
    // 3. The candidates: each wait's queued gate run, or its held-back entry.
    const cands: QueueCand[] = [];
    const told = new Set<string>();
    for (const w of waits) {
      if (told.has(w.ref.toLowerCase())) continue;
      const wh = waitHead(w);
      let e = s.entries.find((x) => x.ref.toLowerCase() === w.ref.toLowerCase());
      // w10624 / w11352 / w11371: a wait set again (or moved to another grouped request, or set after cancel) on a head whose
      // run FF Factory cancelled gets its entry back, at the place of its first wait.
      const found = !dry && !e ? cancelOf(s, w.ref, wh) : undefined;
      const mine = found && !runningOther(wh ?? '', found.run, found.attempt, found.why) ? found : undefined;
      if (mine) {
        e = entryOf(mine, w.ref);
        s.entries.push(e);
        this.log(`${w.ref} ${w.request}: back in the queue, waiting since ${e.since.slice(11, 16)}Z (${e.why === 'queue' ? 'the queue' : e.why}${e.moot ? ': what it failed on is fixed on the trunk' : ` cancelled run ${e.run || 'not known yet'}`})`);
      }
      const since = Math.min(Date.parse(w.at) || now, e ? Date.parse(e.since) || now : now);
      if (e && !e.conflict && wh && (sameSha(wh, e.head) || (e.from && sameSha(wh, e.from)))) {
        const queued = gate.find((r) => r.status !== 'in_progress' && r.head_sha && sameSha(r.head_sha, e.head));
        // w11691: its turn came while its branch was in use: it takes no other's turn until that ends, and wakes its worker after an hour.
        const use = e.inUseSince && !queued ? this.d.ledger.branchInUse?.(e.ref, e.head) : undefined;
        if (!use) delete e.inUseSince;
        else if (now - Date.parse(e.inUseSince!) >= IN_USE_WAKE_MS) {
          delete e.inUseSince;
          // Another wait on it does not start it in this look, under the worker just told.
          told.add(w.ref.toLowerCase());
          const woke = this.d.ledger.wakeCiWait(w.ref, `${w.ref}: FF Factory's CI queue would start its CI, but ${use.why}, for an hour now, so it does not merge ${c.trunk} into the branch: push what you have (ff-pr push --merge-base), and block on CI again`);
          this.log(`${w.ref}: ${use.why}; woke ${woke.join(', ') || 'nobody'}`);
          continue;
        }
        cands.push({
          ref: w.ref,
          pr: w.pr,
          head: e.head,
          run: queued?.id ?? e.run,
          queued: !!queued,
          request: w.request,
          ...(w.priority ? { priority: w.priority } : {}),
          since,
          ...(e.admittedAt ? { admitted: true } : {}),
          ...(!e.admittedAt && !queued && (use || unsettled.has(e) || (e.retryAt && Date.parse(e.retryAt) > now)) ? { backoff: true } : {}),
          ...(e.passovers ? { passovers: e.passovers } : {}),
          ...(w.trunkFix ? { trunkFix: true } : {}),
          ...(w.recheck ? { recheck: true } : {}),
        });
        continue;
      }
      if (!w.head) continue;
      const q = gate.find((r) => r.status !== 'in_progress' && r.head_sha && sameSha(r.head_sha, w.head!));
      if (!q) continue;
      if (e?.conflict) {
        if (e.earlyWakes) this.earlyHistory.set(e.ref.toLowerCase(), { wakes: e.earlyWakes, ...(e.lastEarlyWakeAt ? { lastAt: e.lastEarlyWakeAt } : {}) });
        s.entries = s.entries.filter((x) => x !== e);
      }
      cands.push({
        ref: w.ref,
        pr: w.pr,
        head: w.head,
        run: q.id,
        queued: true,
        request: w.request,
        ...(w.priority ? { priority: w.priority } : {}),
        since,
        ...(w.trunkFix ? { trunkFix: true } : {}),
        ...(w.recheck ? { recheck: true } : {}),
      });
    }
    // w10234: automatic batch-revert PRs (branch `revert-<n>-<head>` or open in BatchReverts) have no blocked worker wait,
    // yet must count as trunk fixes: first in the CI queue and never held back.
    const pendingReverts = new Set(this.d.ledger.pendingReverts?.(c.repo) ?? []);
    const candRunIds = new Set(cands.map((x) => x.run));
    for (const q of gate) {
      if (q.status === 'in_progress' || candRunIds.has(q.id)) continue;
      const pr = prOfRun(q);
      if (!isRevertBranch(q.head_branch) && !(pr !== undefined && pendingReverts.has(pr))) continue;
      const prNum = pr ?? 0;
      cands.push({
        ref: prNum ? `${c.repo}#${prNum}` : `${c.repo}@${q.head_branch ?? q.id}`,
        pr: prNum,
        head: q.head_sha ?? '',
        run: q.id,
        queued: true,
        request: 'batch-revert',
        priority: 'frantic',
        since: Date.parse(q.created_at ?? '') || now,
        trunkFix: true,
      });
    }
    // Nothing to order (no wait's gate run queued, nothing held back or admitted): no runner or job reads, the look ends here.
    if (!cands.length && !s.entries.length) {
      this.orders.set(c.repo, []);
      s.lookedAt = iso(now);
      if (!dry || prev?.lookedAt === undefined || now - Date.parse(prev.lookedAt) > 5 * 60_000) this.d.ledger.putCiQueue(c.repo, s);
      return;
    }
    const org = c.repo.split('/')[0];
    const reserved = await this.reservedOf(gh, c, org);
    const runners = (await (this.d.runners ?? orgRunners)(gh, org)).map((r) => (reserved.has(r.name.toLowerCase()) ? { ...r, reserved: true } : r));
    // 4. The room: idle pool runners, less the jobs queued for the pool that the queue does not order, less admissions pending.
    const pool = poolOf(runners, c.queue.labels);
    const mine = new Set(cands.filter((x) => x.queued).map((x) => x.run));
    const otherQueued = await this.otherQueued(gh, c, runs.filter((r) => !mine.has(r.id)), runners);
    const pending = s.entries.filter((e) => e.admittedAt && !cands.some((x) => x.ref === e.ref && x.queued)).length * c.queue.jobs;
    const paused = this.d.ledger.ciQueuePaused(c.repo);
    const conflictsMode = ciQueueConflictsMode(this.d.conflictsMode?.());
    const scaleMode = ciQueueScaleMode(this.d.scaleMode?.());
    // w10750 (b): when conflict-aware admission is on and there are held-back PRs, attach cached PR file lists and
    // collect files of currently in-flight gate runs so overlapping PRs in the same priority tier are not gated concurrently.
    let inFlightFiles: Set<string> | undefined;
    if (conflictsMode === 'on' && !paused && cands.some((x) => !x.queued && !x.admitted)) {
      inFlightFiles = await this.populateConflictFiles(gh, c, gate, cands);
    }
    if (cands.some((x) => leads(x) && !x.held)) s.franticSince = prev?.franticSince ?? iso(now);
    const franticFor = s.franticSince ? now - Date.parse(s.franticSince) : 0;
    const hasQueuedRecheck = cands.some((x) => x.recheck && x.queued && !x.held);
    if (scaleMode === 'on' && hasQueuedRecheck && !cands.some((x) => leads(x) && !x.held)) {
      s.recheckSince = prev?.recheckSince ?? iso(now);
    }
    const recheckFor = s.recheckSince ? now - Date.parse(s.recheckSince) : 0;
    const onceGreenFirst = ciOnceGreenFirstOn(this.d.onceGreenFirst?.());
    if (onceGreenFirst) {
      await this.readOnceGreen(gh, c, s, cands);
      if (cands.some((x) => leads(x) && !x.held) || (scaleMode === 'on' && hasQueuedRecheck)) s.aloneSince = prev?.aloneSince ?? iso(now);
    }
    const aloneFor = s.aloneSince ? now - Date.parse(s.aloneSince) : 0;
    const plan = queuePlan({
      cands,
      ...(onceGreenFirst ? { aloneFor } : {}),
      franticFor,
      recheckExclusive: scaleMode === 'on',
      recheckFor,
      idle: pool.idle,
      otherQueued,
      pending,
      jobs: c.queue.jobs,
      admittedSoFar: s.counts!.admitted,
      paused,
      floor: this.d.floor,
      conflictAware: conflictsMode === 'on',
      ...(inFlightFiles ? { inFlightFiles } : {}),
    });
    this.orders.set(c.repo, plan.order);
    const tag = dry ? 'dry: would ' : '';
    // w10624: the runs and runners are read, so this look counts, and from here every hold back and admission is in the saved
    // state before GitHub is asked: a portal stopped between the two (every deploy) kept no trace of the runs it had just
    // cancelled, so their waits read as plain cancels (ffu#3196 and #3200, 2026-12-23).
    s.lookedAt = iso(now);
    const save = () => this.d.ledger.putCiQueue(c.repo, s);
    // Record pass-overs for anti-starvation (CONFLICT_PASSOVER_MAX).
    if (!dry && plan.passedOver?.length) {
      for (const x of plan.passedOver) {
        const e = s.entries.find((y) => y.ref.toLowerCase() === x.ref.toLowerCase());
        if (!e) continue;
        e.passovers = (e.passovers ?? 0) + 1;
        s.counts!.conflictPassovers = (s.counts!.conflictPassovers ?? 0) + 1;
        this.log(`deferred ${x.ref} ${x.request} (file overlap with in-flight PR, passover ${e.passovers}/${CONFLICT_PASSOVER_MAX})`);
      }
    }
    // 5. Hold back.
    for (const x of plan.cancel) {
      this.log(`${tag}hold back ${x.ref} ${x.request} (${x.priority ?? 'normal'}), run ${x.run}: ${pool.idle} of ${pool.online} runners idle, ${otherQueued} other jobs queued`);
      if (dry) continue;
      // It may have started since the runs were read: a running job is never cancelled (nor one whose state cannot be read).
      const jobs = await runJobs(gh, c, x.run).catch(() => undefined);
      if (!jobs || jobs.some((j) => j.status === 'in_progress')) {
        this.log(`${x.ref}: not held back, run ${x.run} ${jobs ? 'has started' : 'could not be read'}`);
        continue;
      }
      const hist = this.earlyHistory.get(x.ref.toLowerCase());
      const e: CiQueueEntry = {
        ref: x.ref,
        head: x.head,
        run: x.run,
        since: iso(x.since),
        why: 'queue',
        ...(x.onceGreen !== undefined && !this.onceGreenHeads.get(x.head)?.failed ? { onceGreen: x.onceGreen } : {}),
        ...(hist ? { earlyWakes: hist.wakes, ...(hist.lastAt ? { lastEarlyWakeAt: hist.lastAt } : {}) } : {}),
      };
      s.entries = [...s.entries.filter((y) => y.ref.toLowerCase() !== x.ref.toLowerCase()), e];
      forget(x.ref);
      s.cancelled.push({ ref: e.ref, head: e.head, run: e.run, since: e.since, at: iso(now) });
      save();
      if (await cancelRun(gh, c, x.run)) s.counts!.deferred++;
      // Refused, or only its answer lost: the entry stays, for the run may yet read cancelled; the next look tries again, or
      // drops it once the run has started. A wait whose run is not cancelled reads its run as ever.
      else this.log(`${x.ref}: the cancel of run ${x.run} was not confirmed; looked at again next time`);
    }
    // 6. Admit, on today's trunk. w10758: when an admission hits a merge conflict (and scaleMode is 'on'),
    // backfill that freed slot from the next eligible held-back candidate in plan.order so runners never sit idle.
    const triedAdmit = new Set(plan.admit.map((x) => x.ref.toLowerCase()));
    const why = new Map(plan.why);
    const admittedBefore = s.counts!.admitted;
    const admitQueue = [...plan.admit];
    let backfills = 0;
    for (let ai = 0; ai < admitQueue.length; ai++) {
      const x = admitQueue[ai];
      const e = s.entries.find((y) => y.ref.toLowerCase() === x.ref.toLowerCase());
      if (!e) continue;
      // w10624: only a cancelled run is started again (one that finished while the portal was down keeps its result).
      let unread = '';
      // w11474: a wait a cleared hold gave back names no run: the newest gate run of its head is the one held back.
      if (!x.run) {
        const found = await runsOfHead(gh, c, x.head).catch((err: Error) => {
          unread = err.message;
          return [];
        });
        const newest = found.filter((r) => r.event === 'pull_request' && workflowOf(r) === c.gateWorkflow).sort((a, b) => b.id - a.id)[0];
        if (newest) x.run = e.run = newest.id;
      }
      const was = unread || !x.run ? undefined : await runOf(gh, c, x.run).catch((err: Error) => {
        unread = err.message;
        return undefined;
      });
      if (isTemporaryGithubError(unread)) {
        this.retryLater(e, unread, now);
        save();
        continue;
      }
      if (was?.status && (was.status !== 'completed' || (was.conclusion && was.conclusion !== 'cancelled' && !(e.moot && was.conclusion !== 'success')))) {
        // w11438: a hold-cancelled run still tearing down (`in_progress` / `queued`) keeps its entry so the next look restarts it.
        if (isHoldCancel(e.why) && was.status !== 'completed') {
          this.log(`${x.ref}: waiting to restart hold-cancelled run ${x.run} (still ${was.status})`);
          continue;
        }
        s.entries = s.entries.filter((y) => y !== e);
        forget(x.ref);
        this.log(`${x.ref}: not admitted, run ${x.run} is ${was.status === 'completed' ? was.conclusion : was.status}`);
        continue;
      }
      let asked: CiQueueEntry['asked'];
      try {
        const behind = await behindTrunk(gh, c, x.head);
        // w11691: a branch never moves under its worker: the entry keeps its place, and from the next look on takes no turn (inUse, step 3).
        const use = behind === 0 ? undefined : this.d.ledger.branchInUse?.(x.ref, x.head);
        if (use) {
          e.inUseSince = iso(now);
          this.log(`admit ${x.ref}: ${use.why}, so ${c.trunk} is not merged into it now; it keeps its place`);
          save();
          continue;
        }
        delete e.inUseSince;
        // Saved as admitted before GitHub is asked, so a portal stopped in between follows the merged head on its next start;
        // had GitHub not been asked yet, the entry runs out (ADMIT_GRACE_MS, ADMIT_DROP_MS) and `cancelled` re-queues it.
        delete e.passovers;
        Object.assign(e, { admittedAt: iso(now), ...(behind === 0 ? { how: 'rerun' as const } : { how: 'merged' as const, from: x.head }) });
        save();
        asked = e.how;
        if (behind === 0) {
          await rerunRun(gh, c, x.run);
          this.log(`admit ${x.ref} ${x.request} (${x.priority ?? 'normal'}): re-ran run ${x.run}, its branch holds ${c.trunk}'s tip${pickText(why.get(x))}`);
        } else {
          const r = await updateBranch(gh, c, x.pr, x.head);
          if (r === 'conflict') {
            delete e.admittedAt;
            delete e.how;
            delete e.from;
            started(e);
            e.conflict = `${c.trunk} is ${behind} commits ahead and does not merge cleanly`;
            s.counts!.conflicts++;
            const woke = this.d.ledger.wakeCiWait(x.ref, `${x.ref}: FF Factory's CI queue admitted it, but merging ${c.trunk} into it conflicts: merge ${c.trunk} in and resolve${remergeHint(c.repo)}, ff-pr push, and block on CI again (it keeps its place in the queue)`);
            this.logWake('admission', x.ref, x.request, woke);
            this.log(`admit ${x.ref} ${x.request}: merging ${c.trunk} in conflicts; woke ${woke.join(', ') || 'nobody'}${pickText(why.get(x))}`);
            if (!paused && scaleMode === 'on' && backfills < MAX_CONFLICT_BACKFILLS) {
              const next = plan.order.find(
                (y) =>
                  !y.queued &&
                  !y.admitted &&
                  !y.backoff &&
                  !triedAdmit.has(y.ref.toLowerCase()) &&
                  (!cands.some((z) => leads(z) && !z.held && !z.backoff) || leads(y)),
              );
              if (next) {
                triedAdmit.add(next.ref.toLowerCase());
                why.set(next, pickReason(plan.order, next, admittedBefore, { has: (y) => triedAdmit.has(y.ref.toLowerCase()) }));
                admitQueue.push(next);
                backfills++;
                s.counts!.conflictBackfills = (s.counts!.conflictBackfills ?? 0) + 1;
              }
            }
            continue;
          }
          s.counts!.merged++;
          this.log(`admit ${x.ref} ${x.request} (${x.priority ?? 'normal'}): merged ${c.trunk} in (${behind} behind); a fresh run starts${pickText(why.get(x))}`);
        }
        started(e);
        forget(x.ref);
        this.earlyHistory.delete(x.ref.toLowerCase());
        s.counts!.admitted++;
      } catch (err) {
        const said = (err as Error).message;
        // w10856: an error of GitHub's own that passes keeps the hold and its place, and the next tries wait longer each time
        // (ffu#3258's worker was woken by one HTTP 502, 2026-12-24 00:47Z). So does "already moved" or "already running"
        // after such an error: that try had worked, and the next look finds it (settleStart).
        if (isTemporaryGithubError(said) || (e.asked && ALREADY_STARTED.test(said))) {
          delete e.admittedAt;
          delete e.how;
          delete e.from;
          if (asked) e.asked = asked;
          this.retryLater(e, said, now);
        } else this.letGo(s, e, said);
        save();
      }
    }
    // 7. w10750 (a): early conflict detection for held-back PRs after trunk moves (wakes worker while keeping queue place).
    let earlyCaught = 0;
    if (!dry && !paused && conflictsMode !== 'off') {
      earlyCaught = await this.checkEarlyConflicts(gh, c, s, plan.order, now, save);
    }
    if (!dry || plan.cancel.length || prev?.lookedAt === undefined || now - Date.parse(prev.lookedAt) > 5 * 60_000) this.d.ledger.putCiQueue(c.repo, s);
    if (plan.cancel.length || plan.admit.length || earlyCaught > 0) this.log(queueLine(c.repo, s, c.queue.mode));
  }

  /**
   * w10758: marks the candidates whose own content passed its gate before. The answer is kept by head, and on the entry (a
   * merge of the trunk does not change it), so each is read once. One GitHub cannot answer for now is ordered as a first gate.
   * w11660: a "no" that rests on a failed run is kept in memory only, and read again once that run is known to have failed on
   * the trunk's own break (the trunk watch needs a second branch's failure to tell, often minutes later).
   */
  private async readOnceGreen(gh: Runner, c: RepoCi, s: CiQueueState, cands: QueueCand[]): Promise<void> {
    let reads = 0;
    const broke = this.d.ledger.trunkBreakRuns?.(c.repo) ?? new Set<number>();
    for (const x of [...cands].sort((a, b) => a.since - b.since)) {
      if (!x.pr || x.trunkFix || x.recheck || x.admitted) continue;
      const e = s.entries.find((y) => y.ref.toLowerCase() === x.ref.toLowerCase() && sameSha(y.head, x.head));
      let read = e?.onceGreen !== undefined ? { green: e.onceGreen } : this.onceGreenHeads.get(x.head);
      if (read?.failed && broke.has(read.failed)) read = undefined;
      if (!read && reads < ONCE_GREEN_READS_PER_LOOK) {
        reads++;
        read = await onceGreen(gh, c, x.head, broke).catch(() => undefined);
      }
      if (!read) continue;
      if (this.onceGreenHeads.size >= PR_FILES_CACHE_MAX) this.onceGreenHeads.clear();
      this.onceGreenHeads.set(x.head, read);
      if (e && !read.failed) e.onceGreen = read.green;
      x.onceGreen = read.green;
    }
  }

  /** w10856: `e` stays held back at its place after a temporary GitHub error, tried again after admitRetryMs. */
  private retryLater(e: CiQueueEntry, said: string, now: number): void {
    e.tries = (e.tries ?? 0) + 1;
    e.lastError = said.slice(0, 200);
    e.retryAt = iso(now + admitRetryMs(e.tries));
    this.log(`admit ${e.ref}: ${said}; a temporary GitHub error (try ${e.tries}), still held back at its place, tried again from ${e.retryAt.slice(11, 19)}Z`);
  }

  /** An entry GitHub will not start (no rights, the run or the pull request gone): its hold ends and its worker is told why. */
  private letGo(s: CiQueueState, e: CiQueueEntry, why: string): void {
    s.entries = s.entries.filter((y) => y !== e);
    s.cancelled = s.cancelled?.filter((y) => y.ref.toLowerCase() !== e.ref.toLowerCase());
    const woke = this.d.ledger.wakeCiWait(e.ref, `${e.ref}: FF Factory's CI queue could not start its CI and no longer holds it: ${why}. Look at the pull request, ff-pr push, and block on CI again`);
    this.log(`admit ${e.ref}: ${why}; let go, woke ${woke.join(', ') || 'nobody'}`);
  }

  /**
   * w10856: whether the start GitHub answered with an error happened: the run is no longer the cancelled one (a re-run), or the
   * branch has GitHub's merge of the trunk on it (its new `head`). 'other': someone else pushed; 'unknown': GitHub does not
   * say now, so nothing is asked again this look; undefined: it did not happen.
   */
  private async settleStart(gh: Runner, c: RepoCi, e: CiQueueEntry, runs: readonly ActionsRun[]): Promise<{ head?: string } | 'other' | 'unknown' | undefined> {
    if (runs.some((r) => r.event === 'pull_request' && r.head_sha && sameSha(r.head_sha, e.head) && workflowOf(r) === c.gateWorkflow)) return {};
    if (e.asked !== 'merged') return undefined;
    try {
      const { head } = await prHead(gh, c, Number(e.ref.split('#')[1]));
      if (!head || sameSha(head, e.head)) return undefined;
      return (await isTrunkMergeOf(gh, c, head, e.head)) ? { head } : 'other';
    } catch (err) {
      return isTemporaryGithubError((err as Error).message) ? 'unknown' : undefined;
    }
  }

  /** w10750: read and cache changed files for in-flight gate runs and held-back candidates (bounded per look, fail open). */
  private async populateConflictFiles(gh: Runner, c: RepoCi, gate: readonly ActionsRun[], cands: QueueCand[]): Promise<Set<string>> {
    let fetches = 0;
    const getFiles = async (pr: number, head: string): Promise<string[] | undefined> => {
      if (!pr || !head) return undefined;
      const key = `${c.repo.toLowerCase()}#${pr}@${head.toLowerCase()}`;
      const cached = this.prFilesCache.get(key);
      if (cached) return cached;
      if (fetches >= FILE_FETCH_BUDGET_PER_LOOK) return undefined;
      fetches++;
      const files = await prFilePaths(gh, c, pr).catch(() => undefined);
      if (!files) return undefined;
      if (this.prFilesCache.size >= PR_FILES_CACHE_MAX) {
        const first = this.prFilesCache.keys().next().value;
        if (first) this.prFilesCache.delete(first);
      }
      this.prFilesCache.set(key, files);
      return files;
    };
    const inFlightFiles = new Set<string>();
    for (const r of gate) {
      if (r.status !== 'in_progress' || !r.head_sha) continue;
      const pr = prOfRun(r);
      if (!pr) continue;
      const files = await getFiles(pr, r.head_sha);
      if (files) for (const f of files) inFlightFiles.add(f);
    }
    for (const x of cands) {
      const files = await getFiles(x.pr, x.head);
      if (files) x.files = files;
    }
    return inFlightFiles;
  }

  private logWake(route: ConflictWakeRoute, ref: string, request: string, woke: readonly string[]): void {
    const line = conflictWakeLine(route, ref, request, woke);
    if (line) this.log(line);
  }

  /**
   * w10750 (a): re-check held-back PRs against the trunk tip and wake any whose branch now conflicts, so its worker
   * resolves during the wait and keeps its queue place. Rate-limited per PR (EARLY_CONFLICT_COOLDOWN_MS,
   * EARLY_CONFLICT_MAX_WAKES), with at most EARLY_CONFLICT_WAKES_PER_LOOK workers woken a look. Every held-back PR not yet
   * judged on this tip is read each look, in one call, so none is starved by those ahead of it.
   */
  private async checkEarlyConflicts(
    gh: Runner,
    c: RepoCi,
    s: CiQueueState,
    order: readonly QueueCand[],
    now: number,
    save: () => void,
  ): Promise<number> {
    const held = order
      .map((x) => ({ cand: x, entry: s.entries.find((e) => e.ref.toLowerCase() === x.ref.toLowerCase()) }))
      .filter((p): p is { cand: QueueCand; entry: CiQueueEntry } => !!p.entry && !p.entry.admittedAt && !p.entry.conflict);
    if (!held.length) return 0;
    // w10758 (c2): when ciEarlyConflictFront is enabled, only check the front N held-back PRs so deep-queue PRs
    // hours away from admission do not wake workers repeatedly for conflicts that will recur before admission.
    const frontLimit = ciEarlyConflictFrontLimit(this.d.earlyConflictFront?.());
    const candidates = frontLimit > 0 ? held.slice(0, frontLimit) : held;
    const tip = await trunkTip(gh, c).catch(() => undefined);
    if (!tip) return 0;
    s.lastTrunkTip = tip;
    const due = candidates.filter(
      ({ entry }) =>
        !(entry.checkedTrunk && sameSha(entry.checkedTrunk, tip)) &&
        (entry.earlyWakes ?? 0) < EARLY_CONFLICT_MAX_WAKES &&
        !(entry.lastEarlyWakeAt && now - Date.parse(entry.lastEarlyWakeAt) < EARLY_CONFLICT_COOLDOWN_MS),
    );
    if (!due.length) return 0;
    const states = await prsMergeable(gh, c, due.map(({ cand }) => cand.pr)).catch((e: Error) => {
      this.log(`${c.repo}: conflicts of ${due.length} held-back pull requests not read (${e.message.slice(0, 160)}); tried again next look`);
      return undefined;
    });
    if (!states) return 0;
    let caught = 0;
    for (const { cand, entry } of due) {
      if (caught >= EARLY_CONFLICT_WAKES_PER_LOOK) break;
      const m = states.get(cand.pr);
      if (!m || !m.open || !sameSha(m.head, entry.head)) continue;
      // GitHub computes mergeable lazily after a base move; null means retry on the next look.
      if (m.mergeable === null) continue;
      entry.checkedTrunk = tip;
      if (m.mergeable === false) {
        entry.earlyWakes = (entry.earlyWakes ?? 0) + 1;
        entry.lastEarlyWakeAt = iso(now);
        entry.conflict = `conflicts with ${c.trunk} while waiting in the CI queue`;
        this.earlyHistory.set(entry.ref.toLowerCase(), { wakes: entry.earlyWakes, lastAt: entry.lastEarlyWakeAt });
        s.counts!.earlyConflicts = (s.counts!.earlyConflicts ?? 0) + 1;
        save();
        const woke = this.d.ledger.wakeCiWait(
          entry.ref,
          `${entry.ref}: conflicts with ${c.trunk} while waiting in FF Factory's CI queue (caught early, before admission): merge ${c.trunk} in and resolve${remergeHint(c.repo)}, ff-pr push, and block on CI again (it keeps its place in the queue)`,
        );
        this.logWake('early', entry.ref, cand.request, woke);
        this.log(`early conflict ${entry.ref} ${cand.request}: conflicts with ${c.trunk} while waiting (wake ${entry.earlyWakes}/${EARLY_CONFLICT_MAX_WAKES}); woke ${woke.join(', ') || 'nobody'}`);
        caught++;
      }
    }
    return caught;
  }

  /**
   * w10518: the runners no pull request may use (lower-cased names), read from the org's runner groups every
   * RESERVED_READ_MS; when GitHub refuses (some tokens get a 403 there), the last list read, else the repo's configured one.
   */
  private async reservedOf(gh: Runner, c: RepoCi, org: string): Promise<Set<string>> {
    const now = this.now();
    let r = this.reserved.get(c.repo);
    if (!r || now - r.at >= RESERVED_READ_MS) {
      const names = await reservedRunners(gh, org).catch((e: Error) => {
        this.log(`${c.repo}: runner groups not read (${e.message.slice(0, 160)}); reserved runners: ${(r?.names ?? c.queue.reserved ?? []).join(', ') || 'none'}`);
        return undefined;
      });
      r = { at: now, names: names ?? r?.names ?? c.queue.reserved ?? [] };
      this.reserved.set(c.repo, r);
    }
    return new Set(r.names.map((n) => n.toLowerCase()));
  }

  /** Jobs queued for the gate's pool by runs the queue does not order (other PRs, the trunk, releases): their queued jobs read. */
  private async otherQueued(gh: Runner, c: RepoCi, runs: ActionsRun[], runners: readonly ActionsRunner[]): Promise<number> {
    let n = 0;
    // Each run's jobs is one read; past 20 runs the rest count as a whole gate run each (rare: a flood of runs FF Factory does not wait on).
    // A running PR run's jobs have their runners (a gate is one job); a running trunk or release run may still queue more.
    const look = runs.filter((r) => r.status !== 'in_progress' || r.event !== 'pull_request').slice(0, 20);
    runs = runs.filter((r) => r.status !== 'in_progress' || r.event !== 'pull_request');
    n += (runs.length - look.length) * c.queue.jobs;
    for (const r of look) {
      const jobs = await runJobs(gh, c, r.id).catch(() => undefined);
      if (!jobs) {
        if (r.status !== 'in_progress') n += c.queue.jobs;
        continue;
      }
      n += jobs.filter((j) => j.status === 'queued' && needsPool(runners, c.queue.labels, j.labels ?? [])).length;
    }
    return n;
  }
}
