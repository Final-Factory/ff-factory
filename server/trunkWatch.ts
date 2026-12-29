// w9701: the GitHub half of a trunk-red hold and a mass merge (the pure half, and why, is server/trunkHold.ts). Each look of
// the blocker watch, at most once every TRUNK_LOOK_MS a repo, for every repo of REPO_CI (Final-Factory/ffu and FF1):
//   1. reads the pull request gate runs that failed in the last two hours, and the build error of each one's log (once a run);
//   2. with no trunk-red hold on the repo, holds PR CI when two branches failed on the same error (detectBreak); with one,
//      adds new failures on its break to it and clears it once the trunk changed the broken file or went green;
//   3. under any hold of the repo (trunk-red, or an operator's mass merge), cancels the pull request gate runs that have not
//      finished but a fix's, the hold's own pull requests and its batch request's, counting them on the hold; while a mass
//      merge merges, also the trunk's own runs it would start, then dispatches one trunk check once it has merged, again
//      for each new trunk commit while that check fails, and clears it once one passes.
// It never merges, closes or blocks a pull request, never cancels a tag's or a release branch's run, and never re-runs one.
// Holding the requests whose CI waits there, and waking them paced when a hold clears, is Orchestrators' (ciHoldCatch,
// ciHoldsPass), as for an owner's hold (w7945).
import type { Runner } from './githubTokens.ts';
import type { CiHold, MassMergeFailure, TrunkBreak } from '../shared/types.ts';
import { isFfu, linuxGpuNote } from './linuxGpuRun.ts';
import { joinReruns, rerunVerdictsIn, tipVerdictsIn } from './breakEvidence.ts';
import { REPO_CI, builtIn, cancelRun, changedFiles, commitContains, commitTouchesFile, dispatch, commitNames, jobLog, latestFileCommit, listRuns, NOT_DONE, prBaseBranch, prFacts, prMerge, prNames, prOfRun, runCreatedAt, runJobs, runOf, trunkCommits, trunkTip, unfinishedRuns, unmergedCommits, workflowOf, type ActionsRun, type RepoCi } from './repoCi.ts';
import { addToBreak, blameMergedPr, cancelPlan, detectBreak, detectTestBreak, failForOwnReasons, firstBuildError, FIX_MARK, greenSince, hasFixMark, isFix, isRevertBranch, massMergeRedText, parseTrunkFailureLog, passEvidence, pickProbe, prMatchesFixRequest, testNameNeedles, TRUNK_TEST_BRANCHES, trunkHoldClears, trunkHoldLine, trunkWhy, TRUNK_DETECT_WINDOW_MS, type BuildFailure, type PassEvidence, type TestFailure, type TestPass } from './trunkHold.ts';

/** How often a repo is read (the blocker watch looks every minute; CI is read every two). */
export const TRUNK_LOOK_MS = 2 * 60_000;
/** Logs read in one look of one repo, at most (a log is a few hundred kB): the rest wait for the next look. */
const LOGS_A_LOOK = 8;
/** w11144: looks a failure waits for CI's own verdict on it (its log not written or not readable yet) before it counts without one. */
const VERDICT_TRIES = 5;

/** What the trunk watch needs of the ledger (Orchestrators). */
export interface TrunkHoldsLedger {
  /** Every CI hold, cleared ones too, each with whether the request it is kept on is open (true for the portal's own). */
  allCiHolds(): { h: CiHold; holderOpen: boolean }[];
  /** Keep a portal hold (trunk-red), new or changed. */
  putRepoCiHold(h: CiHold): void;
  /** Persist a change to a hold kept on a request (a mass merge's phase, its counts). */
  saveCiHold(h: CiHold): void;
  /** Clear a hold (either kind), with why: its held requests are then woken, paced (ciHoldsPass). */
  clearCiHold(h: CiHold, why: string, opts?: { builtOnly?: true }): void;
  /** w11362: requests whose PR merged in mass-merge hold `holdId` and are waiting on its full trunk check. */
  massMergedWaiters?: (holdId: string) => { id: string; ref: string; pr: number; title: string; brief: string; hadMergeOnGreen: boolean }[];
  /** w11362: wake one merged-in-batch request blamed by a failed mass-merge trunk check (leaving the rest waiting). */
  wakeMassMergeBlamed?: (holdId: string, requestId: string, why: string) => void;
  /** The pull requests (numbers in its repo) whose runs a hold lets through: its own, and its request's own CI waits'. */
  ciHoldThrough(h: CiHold): number[];
  /** w10234: file or raise one frantic fix request for a newly detected trunk-red hold (returns its id and action). */
  ensureTrunkFix?: (h: CiHold, c: RepoCi) => { id: string; action: 'filed' | 'raised' | 'existing' } | undefined;
  /** w10234: PR numbers currently linked to any open red-main fix in h.repo (never cancelled or held). */
  trunkFixPrs?: (h: CiHold) => number[];
  /** w11438: open request ids fixing a red trunk in h.repo (ties `[fixes-trunk]` PRs to an open red-main request before they are linked). */
  trunkFixRequests?: (h: CiHold) => string[];
  /** w10234: PR numbers linked to this hold's own fixRequest/fixPr, or to a request naming its test (w10270): their merge clears it. */
  holdFixPrs?: (h: Pick<CiHold, 'repo' | 'trunk'>) => number[];
  /** w10270: raise or file one fix request for a test that fails now and then (no hold is set for it). */
  ensureFlakyFix?: (c: RepoCi, brk: TrunkBreak) => { id: string; action: 'filed' | 'raised' | 'existing' } | undefined;
  /** w10855: raise or file one frantic fix request for a test broken on the trunk on one OS only (no hold is set for it). */
  ensureOneOsFix?: (c: RepoCi, brk: TrunkBreak, os: string) => { id: string; action: 'filed' | 'raised' | 'existing' } | undefined;
  /** w11352 / w11371: record a PR gate run cancelled by a trunk-red or mass-merge hold so its CI wait stays open and re-queues in normal order. */
  recordCiCancel?: (repo: string, cancel: { ref: string; head: string; run: number; attempt?: number; since: string; why?: string }) => void;
  /** w11841: worker session id(s) owning PR `pr` in `repo`, for deduplicating stacked PRs from one worker. */
  prSessions?: (repo: string, pr: number) => string[];
}

export interface TrunkWatchDeps {
  ledger: TrunkHoldsLedger;
  /** The gh runner for a repo's reads and cancels (the portal's token for it). */
  gh: (repo: string) => Runner;
  now?: () => number;
  repos?: readonly RepoCi[];
  log?: (line: string) => void;
  /** w10234: recent PR gate test failures from test_history (catches inherited-from-main failures too). */
  testFailures?: (repo: string, sinceIso: string) => Promise<TestFailure[]> | TestFailure[];
  /** w10234: recent passing runs of a test from test_history (master-batch + pr-gate), to reject stale breaks and clear holds. */
  testPasses?: (repo: string, test: string, sinceIso: string) => Promise<TestPass[]> | TestPass[];
  /** w10234: ISO floor (when the rule was deployed) — test failures from before this time are never counted. */
  testBreakSince?: string;
  /** w11362: failing tests recorded in test_history for a specific trunk CI run (used to blame merged PRs on red mass-merge check). */
  trunkTestFailures?: (repo: string, runId: number) => Promise<{ test: string; file?: string }[]> | { test: string; file?: string }[];
  /** w11800: when ffu main's Linux graphics card tests last finished. */
  linuxGpuSince?: () => Promise<string | null>;
}

export class TrunkWatch {
  private lastLook = new Map<string, number>();
  /** run id → its first build error, or null: not a build break (read once a run). */
  private read = new Map<number, BuildFailure | null>();
  /** `${repo}#${pr}@${head}` → cached PR facts read for hold-bypass checks (`through`). */
  private prFixFacts = new Map<string, { files: string[]; labels: string[]; title: string; body?: string; head?: string; branch?: string }>();
  /** w10234: run id → GitHub Actions created_at ISO (cached so each run is fetched at most once). */
  private runCreated = new Map<number, string>();
  /** w10270: whether a trunk commit's or a pull request head's diff names a test, by `<commit or pr@head> <test>` (read once). */
  private named = new Map<string, boolean>();
  /** w10270: what was last said of a test no hold was set for (said once, not every look). */
  private said = new Map<string, string>();
  /** w11144: `<run> <test>` → whether that failure is its pull request's own (ownFailure), or how many looks could not tell yet. */
  private own = new Map<string, boolean | number>();
  /** w11362: `${repo}#${pr}` → cached PR files and title for blaming a failed mass-merge trunk check. */
  private prInfo = new Map<string, { files: string[]; title: string }>();
  /** w11841: `${repo}#${pr}@${head}` → cached PR base branch (`base.ref`) for stacked-PR deduplication. */
  private prBase = new Map<string, string>();
  /** w11841: `${repo}@${head}` → cached unmerged non-trunk commit SHAs for stacked-PR deduplication. */
  private headCommits = new Map<string, string[]>();
  private busy = false;

  private d: TrunkWatchDeps;

  constructor(d: TrunkWatchDeps) {
    this.d = d;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  private log(line: string) {
    (this.d.log ?? console.log)(`trunk hold: ${line}`);
  }

  /** One look of every repo that is due. Never throws: a repo whose reads fail is looked at again next time. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const c of this.d.repos ?? REPO_CI) {
        const now = this.now();
        if (now - (this.lastLook.get(c.repo) ?? 0) < TRUNK_LOOK_MS) continue;
        this.lastLook.set(c.repo, now);
        try {
          await this.look(c);
        } catch (e) {
          this.log(`${c.repo}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private holds(c: RepoCi) {
    return this.d.ledger.allCiHolds().filter(({ h }) => h.repo.toLowerCase() === c.repo.toLowerCase());
  }

  /** One repo's look (public for tests). */
  async look(c: RepoCi): Promise<void> {
    const gh = this.d.gh(c.repo);
    const now = this.now();
    const all = await this.failures(gh, c, now);
    // Only failures after the last trunk-red hold cleared: an older one's base is the trunk before its fix, and would clear the new hold at once.
    const last = this.holds(c).filter(({ h }) => h.kind === 'trunk-red' && h.cleared).map(({ h }) => h.cleared!.at).sort().pop();
    const fails = last ? all.filter((f) => (Date.parse(f.at) || 0) > (Date.parse(last) || 0)) : all;
    const deployFloorMs = Date.parse(this.d.testBreakSince ?? '') || 0;
    const testFloorMs = Math.max(now - TRUNK_DETECT_WINDOW_MS, Date.parse(last ?? '') || 0, deployFloorMs);
    const testSince = new Date(testFloorMs).toISOString();
    const allTestFails = this.d.testFailures ? await Promise.resolve(this.d.testFailures(c.repo, testSince)).catch(() => [] as TestFailure[]) : [];
    const minTestAtMs = Math.max(Date.parse(last ?? '') || 0, deployFloorMs);
    const testFails = minTestAtMs ? allTestFails.filter((f) => (Date.parse(f.at) || 0) > minTestAtMs) : allTestFails;
    // 2. A trunk-red hold: detected, grown, cleared.
    const mass = this.holds(c).find(({ h }) => h.kind === 'mass-merge' && !h.cleared);
    let red = this.holds(c).find(({ h }) => h.kind === 'trunk-red' && !h.cleared)?.h;
    if (red?.trunk) {
      let grew = false;
      if (red.trunk.kind === 'test') {
        for (const f of testFails) {
          const isNew = `test:${f.test}` === red.trunk.key && !red.trunk.runs.includes(f.run);
          const created = isNew ? ((await this.createdAtOf(gh, c, f.run)) ?? f.started ?? f.at) : '';
          // A run from before the break's first failure says nothing new about it.
          if (isNew && (Date.parse(created) || 0) < (Date.parse(red.trunk.since ?? '') || 0)) continue;
          if (isNew && (Date.parse(created) || 0) > (Date.parse(red.trunk.latestFailAt ?? '') || 0)) red.trunk.latestFailAt = new Date(created).toISOString();
          if (addToBreak(red.trunk, { key: `test:${f.test}`, run: f.run, branch: f.branch, ...(f.base ? { base: f.base } : {}), ...(f.head ? { head: f.head } : {}) })) grew = true;
        }
      } else {
        for (const f of fails) {
          if (f.trunk || !addToBreak(red.trunk, f)) continue;
          grew = true;
          if ((Date.parse(f.at) || 0) > (Date.parse(red.trunk.latestFailAt ?? '') || 0)) red.trunk.latestFailAt = f.at;
        }
      }
      if (grew) red.trunk.evidenceAt = new Date(now).toISOString();
      if (!red.trunk.fixRequest && this.d.ledger.ensureTrunkFix) {
        const fix = this.d.ledger.ensureTrunkFix(red, c);
        if (fix) {
          red.trunk.fixRequest = fix.id;
          grew = true;
          this.log(`${red.id}: ${fix.action} frantic fix ${fix.id}`);
        }
      }
      if (grew) this.d.ledger.putRepoCiHold(red);
      const why = trunkHoldClears(red, await this.trunkFacts(gh, c, red, testFails, now));
      if (why) {
        this.d.ledger.clearCiHold(red, why);
        this.log(`cleared ${red.id}: ${why}`);
        red = undefined;
      }
    } else if (!mass) {
      // A mass merge holds every PR run already, and its merges break and fix the trunk on the way: no trunk-red hold beside it.
      const newestTrunk = c.trunkGate ? await this.newestTrunkRun(gh, c) : undefined;
      let brk: TrunkBreak | undefined;
      // w11841: verify each candidate build break against PR base branches, shared unmerged commits, and worker sessions
      // so stacked PRs from one worker/branch stack do not double-count as 2 independent PRs failing on the trunk.
      let leftBuild = fails;
      for (let i = 0; !brk && i < 5; i++) {
        const cand = detectBreak(leftBuild, { now, trunk: c.trunk, ...(last ? { since: last } : {}), ...(newestTrunk ? { newestTrunk } : {}) });
        if (!cand) break;
        if (leftBuild.some((f) => f.trunk && cand.runs.includes(f.run))) {
          brk = cand;
          break;
        }
        const enriched = await this.enrichFailureOrigins(gh, c, leftBuild.filter((f) => !f.trunk && f.key === cand.key));
        const verified = detectBreak(enriched, { now, trunk: c.trunk, ...(last ? { since: last } : {}) });
        if (verified) {
          brk = verified;
          break;
        }
        this.sayOnce(
          `${c.repo} build:${cand.key}`,
          `${c.repo}: ignoring stacked/same-worker build failures on ${cand.key} (${cand.branches.join(', ')}): fewer than 2 independent PRs targeting ${c.trunk}`,
        );
        leftBuild = leftBuild.filter((f) => f.key !== cand.key);
      }
      if (!brk) {
        // One test turned down (fixed, or failing now and then) must not hide another that is broken: the next is looked at.
        let left = testFails;
        for (let i = 0; !brk && i < 5; i++) {
          const cand = detectTestBreak(left, { now, trunk: c.trunk, ...(minTestAtMs ? { since: new Date(minTestAtMs).toISOString() } : {}) });
          if (!cand) break;
          brk = await this.verifyTestBreak(gh, c, cand, left, minTestAtMs, now);
          left = left.filter((f) => f.test !== cand.test);
        }
      }
      if (brk) {
        const seq = Math.max(0, ...this.holds(c).filter(({ h }) => h.kind === 'trunk-red').map(({ h }) => Number(/-(\d+)$/.exec(h.id)?.[1] ?? 0))) + 1;
        red = { id: `${c.repo.split('/')[1].toLowerCase()}-trunk-${seq}`, repo: c.repo, prs: [], by: 'FF Factory', why: trunkWhy(brk, c.trunk), at: new Date(now).toISOString(), kind: 'trunk-red', trunk: brk };
        const fix = this.d.ledger.ensureTrunkFix?.(red, c);
        if (fix) {
          red.trunk!.fixRequest = fix.id;
          this.log(`${red.id}: ${fix.action} frantic fix ${fix.id}`);
        }
        this.d.ledger.putRepoCiHold(red);
        this.log(trunkHoldLine(red));
        // w11447: check once more against the trunk's tip right after setting a hold; clear at once if the fix is already in.
        const alreadyWhy = await this.clearIfFixedOnTip(gh, c, red, now);
        if (alreadyWhy) {
          this.d.ledger.clearCiHold(red, alreadyWhy);
          this.log(`cleared ${red.id}: ${alreadyWhy}`);
          red = undefined;
        }
      }
    }
    // w11660: a gate that merged the broken trunk can fail on it after the hold cleared: noted on the break, so the CI queue
    // does not take it for a failure of the pull request's own (onceGreen). It holds and wakes nobody.
    for (const { h } of this.holds(c)) {
      if (h.kind !== 'trunk-red' || !h.cleared || !h.trunk || h.trunk.kind === 'test') continue;
      const { key, runs, lateRuns = [] } = h.trunk;
      const late = all.filter((f) => !f.trunk && f.key === key && !runs.includes(f.run) && !lateRuns.includes(f.run)).map((f) => f.run);
      if (!late.length) continue;
      h.trunk.lateRuns = [...lateRuns, ...late].slice(-200);
      this.d.ledger.putRepoCiHold(h);
    }
    // 3. Mass merge: its trunk check, and its clearing (also keeps watching a built-only cleared hold until a full green run or hold end, even if 0 merged PRs remain).
    const massChecking = this.holds(c).filter(({ h }) => h.kind === 'mass-merge' && (!h.cleared || (h.cleared.builtOnly && h.trunkCheck?.state !== 'green')));
    for (const m of massChecking) await this.massMerge(gh, c, m.h, m.holderOpen, now);
    // Cancels under every hold still holding.
    const live = this.holds(c).filter(({ h }) => !h.cleared && (h.kind === 'trunk-red' || h.kind === 'mass-merge')).map(({ h }) => h);
    if (live.length) await this.cancel(gh, c, live);
  }

  /** The gate build failures of the last TRUNK_DETECT_WINDOW_MS (each run's log read once), and FF1's trunk runs'. */
  private async failures(gh: Runner, c: RepoCi, now: number): Promise<BuildFailure[]> {
    const since = new Date(now - TRUNK_DETECT_WINDOW_MS).toISOString().slice(0, 19) + 'Z';
    const runs = (await listRuns(gh, c, c.gateWorkflow, { status: 'failure', created: `>=${since}` })).filter((r) => r.event === 'pull_request' || (c.trunkGate && r.head_branch === c.trunk && r.event === 'push'));
    let logs = 0;
    for (const r of runs.sort((a, b) => (Date.parse(a.created_at ?? '') || 0) - (Date.parse(b.created_at ?? '') || 0))) {
      if (this.read.has(r.id)) continue;
      if (logs >= LOGS_A_LOOK) break;
      const job = (await runJobs(gh, c, r.id)).find((j) => c.gateJob.test(j.name ?? '') && j.conclusion === 'failure');
      const step = job?.steps?.find((s) => s.conclusion === 'failure');
      if (!job || !step || !c.buildStep.test(step.name ?? '')) {
        this.read.set(r.id, null);
        continue;
      }
      logs++;
      const e = firstBuildError(await jobLog(gh, c, job.id), c.lang);
      const pr = prOfRun(r);
      this.read.set(r.id, e ? { ...e, run: r.id, branch: r.head_branch ?? String(r.id), at: r.created_at ?? new Date(now).toISOString(), ...(pr ? { pr } : {}), ...(r.event === 'push' ? { trunk: true } : {}), ...(r.head_sha ? { head: r.head_sha } : {}) } : null);
    }
    // Forget runs past the window (the map would grow for ever).
    for (const [id, f] of this.read) if (f && now - (Date.parse(f.at) || 0) > 2 * TRUNK_DETECT_WINDOW_MS) this.read.delete(id);
    if (this.read.size > 5000) this.read = new Map([...this.read].slice(-2000));
    return runs.map((r) => this.read.get(r.id)).filter((f): f is BuildFailure => !!f);
  }

  /** FF1: the newest finished trunk run of the gate workflow, and whether it failed. */
  private async newestTrunkRun(gh: Runner, c: RepoCi): Promise<{ run: number; failed: boolean } | undefined> {
    const r = (await listRuns(gh, c, c.gateWorkflow, { branch: c.trunk, event: 'push', status: 'completed', per_page: 5 }))[0];
    return r ? { run: r.id, failed: r.conclusion === 'failure' } : undefined;
  }

  /** The trunk's runs of `workflows` that finished after `since`, newest first (a pull request's never). */
  private async trunkRuns(gh: Runner, c: RepoCi, workflows: readonly string[], since: string): Promise<ActionsRun[]> {
    const out: ActionsRun[] = [];
    for (const wf of workflows) out.push(...(await listRuns(gh, c, wf, { branch: c.trunk, status: 'completed', created: `>=${since.slice(0, 19)}Z`, per_page: 20 })).filter((r) => r.event !== 'pull_request'));
    return out.sort((a, b) => (Date.parse(b.created_at ?? '') || 0) - (Date.parse(a.created_at ?? '') || 0));
  }

  /** w10234: cached GitHub Actions created_at ISO for `run` (returns undefined if unreadable). */
  private async createdAtOf(gh: Runner, c: RepoCi, run: number): Promise<string | undefined> {
    if (run <= 0) return undefined;
    if (this.runCreated.has(run)) return this.runCreated.get(run);
    const iso = await runCreatedAt(gh, c, run).catch(() => undefined);
    if (iso) {
      this.runCreated.set(run, iso);
      if (this.runCreated.size > 2000) this.runCreated = new Map([...this.runCreated].slice(-1000));
    }
    return iso;
  }

  /** Say a line about a test once, until something else is said of it. */
  private sayOnce(key: string, line: string) {
    if (this.said.get(key) === line) return;
    this.said.set(key, line);
    if (this.said.size > 500) this.said = new Map([...this.said].slice(-200));
    this.log(line);
  }

  /**
   * w11841: enrich candidate failing runs with PR target branch (`baseRef`), unmerged non-trunk commits (`commits`),
   * and ledger worker sessions (`sessions`) so stacked or same-worker PRs are counted as one failing source rather than
   * independent failures on `c.trunk`. Unreadable GitHub fields are left undefined (fail open).
   */
  private async enrichFailureOrigins<T extends { pr?: number; head?: string; baseRef?: string; sessions?: string[]; commits?: string[] }>(
    gh: Runner,
    c: RepoCi,
    fs: readonly T[],
  ): Promise<T[]> {
    const out: T[] = [];
    for (const f of fs) {
      let baseRef = f.baseRef;
      if (baseRef === undefined && f.pr) {
        const bKey = `${c.repo}#${f.pr}@${f.head ?? ''}`;
        if (this.prBase.has(bKey)) baseRef = this.prBase.get(bKey);
        else {
          const got = await prBaseBranch(gh, c, f.pr).catch(() => undefined);
          if (got) {
            this.prBase.set(bKey, got);
            if (this.prBase.size > 2000) this.prBase = new Map([...this.prBase].slice(-1000));
            baseRef = got;
          }
        }
      }
      let commits = f.commits;
      if (commits === undefined && f.head) {
        const cKey = `${c.repo}@${f.head}`;
        if (this.headCommits.has(cKey)) commits = this.headCommits.get(cKey);
        else {
          const got = await unmergedCommits(gh, c, f.head).catch(() => undefined);
          if (got !== undefined) {
            this.headCommits.set(cKey, got);
            if (this.headCommits.size > 2000) this.headCommits = new Map([...this.headCommits].slice(-1000));
            commits = got;
          }
        }
      }
      const sessions = f.sessions ?? (f.pr ? this.d.ledger.prSessions?.(c.repo, f.pr) : undefined);
      out.push({
        ...f,
        ...(baseRef ? { baseRef } : {}),
        ...(commits?.length ? { commits } : {}),
        ...(sessions?.length ? { sessions } : {}),
      });
    }
    return out;
  }

  /** w10270: whether a diff names a test, read once a commit or a pull request's head (a failed read is tried again). */
  private async diffNames(at: string, word: string, read: () => Promise<boolean>): Promise<boolean | undefined> {
    const key = `${at} ${word}`;
    if (!this.named.has(key)) {
      const got = await read().catch(() => undefined);
      if (got === undefined) return undefined;
      this.named.set(key, got);
      if (this.named.size > 2000) this.named = new Map([...this.named].slice(-1000));
    }
    return this.named.get(key);
  }

  /**
   * w11447: whether failure `f` ran on a trunk that already contains `commit` (a newer change to the failing test's file or
   * a merged `[fixes-trunk]` fix for it). Uses git ancestry when `f.base` and `commit.sha` are known, else compares the
   * run's creation time (`failMs`) against when `commit` landed on the trunk (`commit.ms`).
   */
  private async failureContains(gh: Runner, c: RepoCi, f: TestFailure, failMs: number, commit: { sha?: string; ms: number }): Promise<boolean> {
    if (f.base && commit.sha) {
      const has = await commitContains(gh, c, commit.sha, f.base).catch(() => undefined);
      if (has !== undefined) return has;
    }
    return failMs > commit.ms;
  }

  /**
   * w10270, w11447: the newest fix of a break that is on the trunk since it began: a merged pull request linked to it
   * (holdFixPrs), a trunk commit whose diff names the test, or a merged `[fixes-trunk]` commit on the trunk whose message or
   * changed files match the break. By when it landed on the trunk, so older merged pull requests never read as this break's fix.
   */
  private async landedFix(gh: Runner, c: RepoCi, brk: TrunkBreak, fixPrs: readonly number[]): Promise<{ ms: number; sha?: string; pr?: number } | undefined> {
    const since = Date.parse(brk.since ?? '') || 0;
    let best: { ms: number; sha?: string; pr?: number } | undefined;
    for (const pr of fixPrs.slice(-10)) {
      const m = await prMerge(gh, c, pr).catch(() => undefined);
      const ms = Date.parse(m?.mergedAt ?? '') || 0;
      if (m?.merged && ms > since && ms > (best?.ms ?? 0)) best = { ms, pr, ...(m.sha ? { sha: m.sha } : {}) };
    }
    const { shortName: word, modName } = testNameNeedles(brk.test);
    const fileNorm = brk.file ? brk.file.replace(/\\/g, '/') : '';
    if (!since || (word.length < 6 && !fileNorm)) return best;
    for (const k of (await trunkCommits(gh, c, new Date(since).toISOString()).catch(() => [])).slice(0, 40)) {
      const ms = Date.parse(k.date) || 0;
      if (ms <= Math.max(since, best?.ms ?? 0)) break;
      const msg = (k.message ?? '').toLowerCase();
      const isMarked = msg.includes(`[${FIX_MARK}]`);
      const prNum = isMarked ? Number(/merge pull request #(\d+)/i.exec(k.message ?? '')?.[1] ?? 0) || undefined : undefined;
      if (isMarked) {
        if ((word.length >= 6 && msg.includes(word)) || (modName.length >= 6 && msg.includes(modName)) || (fileNorm && msg.includes(fileNorm.toLowerCase()))) {
          return { ms, sha: k.sha, ...(prNum ? { pr: prNum } : {}) };
        }
        if (fileNorm && (await this.diffNames(k.sha, `file:${fileNorm}`, () => commitTouchesFile(gh, c, k.sha, fileNorm)))) {
          return { ms, sha: k.sha, ...(prNum ? { pr: prNum } : {}) };
        }
      }
      if (word.length >= 6 && (await this.diffNames(k.sha, word, () => commitNames(gh, c, k.sha, word)))) {
        return { ms, sha: k.sha, ...(prNum ? { pr: prNum } : {}) };
      }
    }
    return best;
  }

  /**
   * w11447: check a trunk-red hold against the trunk's tip for a fix already landed (file change or merged `[fixes-trunk]`
   * fix after the failing runs) and return the clearing reason if so. Used both right when a hold is set and inside trunkFacts.
   */
  private async tipFixFacts(gh: Runner, c: RepoCi, h: CiHold, tip: string | undefined, fixPrs: readonly number[]): Promise<{ fixMerged?: { pr?: number; sha?: string }; fileFixedOnTrunk?: { file: string; sha: string; date: string } }> {
    const brk = h.trunk;
    if (!brk) return {};
    const base = brk.bases[brk.bases.length - 1];
    const failAfterMs = Date.parse(brk.latestFailAt ?? brk.since ?? h.at) || 0;
    const landed = await this.landedFix(gh, c, brk, fixPrs);
    const baseLacksFix = !!(landed?.sha && base && base !== tip && !(await commitContains(gh, c, landed.sha, base).catch(() => true)));
    const fixMerged = landed && (landed.ms > failAfterMs || baseLacksFix) ? { ...(landed.pr ? { pr: landed.pr } : {}), ...(landed.sha ? { sha: landed.sha } : {}) } : undefined;
    let fileFixedOnTrunk: { file: string; sha: string; date: string } | undefined;
    if (brk.file) {
      const latest = await latestFileCommit(gh, c, brk.file).catch(() => undefined);
      const latestMs = latest ? (Date.parse(latest.date) || 0) : 0;
      const baseLacksLatest = !!(latest && base && base !== tip && !(await commitContains(gh, c, latest.sha, base).catch(() => true)));
      if (latest && (latestMs > failAfterMs || baseLacksLatest)) {
        fileFixedOnTrunk = { file: brk.file, sha: latest.sha, date: latest.date };
      }
    }
    return { ...(fixMerged ? { fixMerged } : {}), ...(fileFixedOnTrunk ? { fileFixedOnTrunk } : {}) };
  }

  private async clearIfFixedOnTip(gh: Runner, c: RepoCi, h: CiHold, now: number): Promise<string | undefined> {
    if (!h.trunk) return undefined;
    const tip = await trunkTip(gh, c).catch(() => undefined);
    const fixPrs = [...new Set([...(h.trunk.fixPr ? [h.trunk.fixPr] : []), ...(this.d.ledger.holdFixPrs?.(h) ?? [])])];
    const tipFix = await this.tipFixFacts(gh, c, h, tip, fixPrs);
    if (!tipFix.fixMerged && !tipFix.fileFixedOnTrunk) return undefined;
    return trunkHoldClears(h, { now, ...(tip ? { tip } : {}), ...tipFix });
  }

  /**
   * w10270: a test's recorded passes, each with its run's creation read, and which are of pull requests that fix the break
   * (by its branch too: a run recorded as its pull request merges names no number).
   */
  private async passesOf(gh: Runner, c: RepoCi, brk: TrunkBreak, since: string, fixPrs: readonly number[]): Promise<{ passes: TestPass[]; fixers: Set<number>; ofFix: (p: TestPass) => boolean }> {
    if (!this.d.testPasses || !brk.test) return { passes: [], fixers: new Set(), ofFix: () => false };
    const found = (await Promise.resolve(this.d.testPasses(c.repo, brk.test, since)).catch(() => [] as TestPass[]));
    // w10855: the newest 30 of each OS: the busier OS's never push the other's out.
    const seen = new Map<string | undefined, number>();
    const passes = found.filter((p) => {
      const n = (seen.get(p.os) ?? 0) + 1;
      seen.set(p.os, n);
      return n <= 30;
    });
    for (const p of passes) await this.createdAtOf(gh, c, p.run);
    const fixers = new Set<number>(fixPrs);
    const word = testNameNeedles(brk.test).shortName;
    for (const p of new Map(passes.filter((x) => x.pr && x.source === 'pr-gate').map((x) => [x.pr!, x])).values()) {
      const at = `${c.repo}#${p.pr}@${p.head ?? ''}`;
      const fixes = await this.diffNames(at, `${word} ${brk.file}`, async () => (word.length >= 6 && (await prNames(gh, c, p.pr!, word))) || isFix(brk, await prFacts(gh, c, p.pr!)));
      if (fixes) fixers.add(p.pr!);
    }
    const branches = new Set(passes.filter((p) => p.pr && fixers.has(p.pr)).map((p) => p.branch));
    return { passes, fixers, ofFix: (p) => (!!p.pr && fixers.has(p.pr)) || branches.has(p.branch) };
  }

  /** w10270: an open pull request that passed the test since it broke, whose gate is green and which can merge now. */
  private async greenFix(gh: Runner, c: RepoCi, brk: TrunkBreak, passes: readonly TestPass[], fixers: ReadonlySet<number>): Promise<number | undefined> {
    const since = Date.parse(brk.since ?? '') || 0;
    for (const pr of new Set(passes.filter((p) => p.pr && fixers.has(p.pr) && (Date.parse(this.runCreated.get(p.run) ?? '') || 0) >= since).map((p) => p.pr!))) {
      const m = await prMerge(gh, c, pr).catch(() => undefined);
      if (!m?.open || m.draft || !m.mergeable) continue;
      const run = (await listRuns(gh, c, c.gateWorkflow, { branch: m.branch, event: 'pull_request', per_page: 10 }).catch(() => [])).find((r) => r.head_sha === m.head);
      if (run?.conclusion === 'success') return pr;
    }
    return undefined;
  }

  /**
   * w10234, w10270: whether a test that TRUNK_TEST_BRANCHES branches failed is broken on the trunk now. Undefined, so no
   * hold, when fewer branches than that fail it once these are left out:
   * 1. runs created before `minTestAtMs` (the rule's deploy, or the last hold's clearing);
   * 2. runs of a trunk without its fix (the broken file's newest commit, or landedFix);
   * 3. failures the trunk's passes outweigh (passEvidence). Passes between the failures mean it fails now and then: it gets
   *    a fix request instead of a hold, unless each branch fails it for a reason of its own (failForOwnReasons, w10855).
   *    A test that one OS passes and three branches fail on another, with no pass there, is broken there: oneOsBreak.
   * And when a green, mergeable fix is open already: merging it is all that is left to do.
   */
  private async verifyTestBreak(gh: Runner, c: RepoCi, cand: TrunkBreak, allTestFails: readonly TestFailure[], minTestAtMs: number, now: number): Promise<TrunkBreak | undefined> {
    const test = cand.test!;
    const tip = await trunkTip(gh, c).catch(() => undefined);
    const latest = cand.file ? await latestFileCommit(gh, c, cand.file).catch(() => undefined) : undefined;
    const createdMs = new Map<number, number>();
    const mine = allTestFails.filter((f) => f.test === test);
    for (const f of mine) createdMs.set(f.run, Date.parse((await this.createdAtOf(gh, c, f.run)) ?? f.started ?? f.at) || 0);
    const ms = (f: TestFailure) => createdMs.get(f.run) ?? 0;
    const detect = (fs: readonly TestFailure[]) => {
      const b = detectTestBreak(fs, { now, trunk: c.trunk, ...(minTestAtMs ? { since: new Date(minTestAtMs).toISOString() } : {}) });
      if (!b) return undefined;
      const times = fs.map(ms).filter((t) => t > 0);
      if (times.length) Object.assign(b, { since: new Date(Math.min(...times)).toISOString(), latestFailAt: new Date(Math.max(...times)).toISOString() });
      return b;
    };
    const latestMs = latest ? (Date.parse(latest.date) || 0) : 0;
    let current: TestFailure[] = [];
    for (const f of mine) {
      if (minTestAtMs && ms(f) <= minTestAtMs) continue;
      if (latest && !(await this.failureContains(gh, c, f, ms(f), { sha: latest.sha, ms: latestMs }))) continue;
      current.push(f);
    }
    if (detect(current)) current = await this.enrichFailureOrigins(gh, c, current);
    let brk = detect(current);
    const fixPrs = brk ? (this.d.ledger.holdFixPrs?.({ repo: c.repo, trunk: brk }) ?? []) : [];
    const fix = brk ? await this.landedFix(gh, c, brk, fixPrs) : undefined;
    if (fix) {
      const kept: TestFailure[] = [];
      for (const f of current) if (await this.failureContains(gh, c, f, ms(f), fix)) kept.push(f);
      current = kept;
      brk = detect(current);
    }
    if (!brk) {
      this.sayOnce(`${c.repo} ${test}`, `${c.repo}: ignoring stale test break on ${test}: fewer than ${TRUNK_TEST_BRANCHES} branches fail it on today's ${c.trunk}${fix ? `, fixed there by ${fix.pr ? `#${fix.pr}` : fix.sha?.slice(0, 10)}` : ''}`);
      return undefined;
    }
    const passSince = new Date(Math.min(Date.parse(brk.since ?? '') || now, now - TRUNK_DETECT_WINDOW_MS)).toISOString();
    const { passes, fixers, ofFix } = await this.passesOf(gh, c, brk, passSince, fixPrs);
    const good = passEvidence(passes, { trunk: c.trunk, tip, runCreated: this.runCreated, isFix: ofFix });
    const after = good ? detect(current.filter((f) => ms(f) > good.afterMs)) : brk;
    if (!after) {
      // w10855: a pass on one OS says nothing of a failure on another (session_end, broken on Windows only for 163 minutes).
      for (const os of new Set(current.map((f) => f.os))) {
        if (!os) continue;
        const there = passes.filter((p) => p.os === os);
        const goodThere = passEvidence(there, { trunk: c.trunk, tip, runCreated: this.runCreated, isFix: ofFix });
        const bad = current.filter((f) => f.os === os && ms(f) > (goodThere?.afterMs ?? 0));
        const broken = detect(bad);
        if (!broken) continue;
        if (failForOwnReasons(bad)) continue;
        const green = await this.greenFix(gh, c, broken, there, fixers);
        if (green) this.sayOnce(`${c.repo} ${test}`, `${c.repo}: ${test} is broken on ${c.trunk} on ${os} only; its fix #${green} is green and can merge`);
        else this.oneOsBreak(c, broken, os);
        return undefined;
      }
      if (failForOwnReasons(current)) {
        this.sayOnce(`${c.repo} ${test}`, `${c.repo}: ignoring ${test}: it passes on ${c.trunk}, and each branch that fails it names something of its own: theirs to fix`);
        return undefined;
      }
      // Passed between its failures on the same OS: it fails now and then. Only passed after them all: it was fixed.
      const passedBetween = (fs: readonly TestFailure[]) => passes.some((p) => {
        const at = Date.parse(this.runCreated.get(p.run) ?? '') || 0;
        const times = fs.filter((f) => f.os === p.os).map(ms);
        return !ofFix(p) && at > Math.min(...times) && at < Math.max(...times);
      });
      const between = passedBetween(current);
      let flaky = brk;
      if (between) {
        const { counted, own, unknown } = await this.notOwnFailures(gh, c, current, (fs) => !!detect(fs) && passedBetween(fs));
        const left = detect(counted);
        if (!left || !passedBetween(counted)) {
          this.sayOnce(`${c.repo} ${test}`, `${c.repo}: ignoring ${test}: it passes on ${c.trunk}, and by CI's own reruns ${own} of its ${current.length} failures are their pull requests' to fix${unknown ? `; CI's verdict on ${unknown} more is not read yet` : ''}`);
          return undefined;
        }
        flaky = left;
      }
      const req = between ? this.d.ledger.ensureFlakyFix?.(c, flaky) : undefined;
      this.sayOnce(`${c.repo} ${test}`, `${c.repo}: ignoring ${test}: already passes on ${c.trunk} (${good!.branches ? `${good!.branches} PR gates` : `${good!.source} run ${good!.run}`})${between ? `; it fails now and then${req ? `, fix request ${req.id} (${req.action})` : ''}` : ''}`);
      return undefined;
    }
    const green = await this.greenFix(gh, c, after, passes, fixers);
    if (green) {
      this.sayOnce(`${c.repo} ${test}`, `${c.repo}: no hold for ${test}: its fix #${green} is green and can merge`);
      return undefined;
    }
    if (after.bases.length === 0 && tip) after.bases = [tip];
    return after;
  }

  /**
   * w11144: `fails` (of one test) without those CI's own reruns lay on their pull request (ownFailure), read until `enough`
   * says the rest make a filing: a test that really fails now and then costs a few logs. A failure whose verdict cannot be
   * read yet is left out for this look, and counts after VERDICT_TRIES of them.
   */
  private async notOwnFailures(gh: Runner, c: RepoCi, fails: readonly TestFailure[], enough: (counted: readonly TestFailure[]) => boolean): Promise<{ counted: TestFailure[]; own: number; unknown: number }> {
    const counted: TestFailure[] = [];
    let own = 0;
    let unknown = 0;
    let reads = 0;
    for (const f of fails) {
      const key = `${f.run} ${f.test}`;
      let known = this.own.get(key);
      if (typeof known !== 'boolean' && reads < LOGS_A_LOOK) {
        reads++;
        const tries = (known ?? 0) + 1;
        known = (await this.ownFailure(gh, c, f).catch(() => undefined)) ?? (tries >= VERDICT_TRIES ? false : tries);
        this.own.set(key, known);
        if (this.own.size > 2000) this.own = new Map([...this.own].slice(-1000));
      }
      if (known === true) own++;
      else if (known !== false) unknown++;
      else {
        counted.push(f);
        if (enough(counted)) break;
      }
    }
    return { counted, own, unknown };
  }

  /**
   * w11144: whether CI showed that a gate's failure is the pull request's own, or its stacked base's: it failed again when it
   * ran alone, and either passes at the base or fails at a base that is not the trunk. CI calls every base "main's tip"
   * (ffu #3439 on #3230), so the pull request and the commit say which it is. Read from the gate jobs' logs, green ones too
   * (a run that only inherits its failures is green): the recorded message holds the panic, never the verdict. False
   * without a verdict, or when a leg passed it alone; undefined while a gate job still runs.
   */
  private async ownFailure(gh: Runner, c: RepoCi, f: TestFailure): Promise<boolean | undefined> {
    // Only ffu's runner reruns a failed test alone and says so.
    if (c.lang !== 'rust') return false;
    // ffu's gate is one job or one an OS ("gate-linux").
    const jobs = (await runJobs(gh, c, f.run)).filter((j) => /^gate\b/.test(j.name ?? '') && j.conclusion !== 'skipped');
    if (jobs.some((j) => j.status !== 'completed')) return undefined;
    const logs: string[] = [];
    for (const j of jobs) logs.push(await jobLog(gh, c, j.id));
    const reruns = joinReruns(logs.map(rerunVerdictsIn));
    if (reruns.passed[f.test] || !reruns.failed.includes(f.test)) return false;
    const tips = logs.flatMap(tipVerdictsIn).filter((v) => v.test === f.test);
    const red = tips.find((v) => !v.passes);
    if (!red) return tips.length > 0;
    if (f.pr && (await prBaseBranch(gh, c, f.pr)) !== c.trunk) return true;
    return !(await commitContains(gh, c, red.base, c.trunk));
  }

  /**
   * w10855: what a test broken on the trunk on one OS only gets: a frantic fix request and no hold. A hold stops every pull
   * request's CI, and most of it runs on the other OS: of the 17 gate runs that finished while session_end was broken on
   * Windows (2026-12-23, 16:08Z to 17:36Z), 13 ran on Linux, where it passed. To change that, change this method:
   * - hold all PR CI, as for any break: have it answer `brk`, and verifyTestBreak return that;
   * - hold that OS's jobs only: ffu's gate must first be split by OS. It is one job on `runs-on: ffu`, any runner, so
   *   which OS a run gets is not known until a runner has taken it, and there is nothing to cancel by.
   */
  private oneOsBreak(c: RepoCi, brk: TrunkBreak, os: string): void {
    const req = this.d.ledger.ensureOneOsFix?.(c, brk, os);
    this.sayOnce(`${c.repo} ${brk.test}`, `${c.repo}: no hold for ${brk.test}: broken on ${c.trunk} on ${os} only${req ? `, frantic fix request ${req.id} (${req.action})` : ''}`);
  }

  /**
   * w10270: what became of the hold's probe run: true when it passed the test (or built, for a build break). A probe that
   * failed on the break is already among its failures; it, and one that says nothing within ten minutes of finishing
   * (cancelled, or the test not in its selection), makes room for the next. So does a pass on a pull request that fixes the
   * break (`ofFix`): it says the fix works, not that the trunk is good.
   */
  private async probePassed(gh: Runner, c: RepoCi, h: CiHold, passes: readonly TestPass[], ofFix: (p: TestPass) => boolean, now: number): Promise<boolean> {
    const b = h.trunk!;
    const probe = b.probe;
    if (!probe) return false;
    const passed = b.kind === 'test' ? passes.find((p) => p.run === probe.run) : undefined;
    if (passed && !ofFix(passed)) return true;
    let over = !!passed || b.runs.includes(probe.run);
    if (!over) {
      const r = await runOf(gh, c, probe.run).catch(() => undefined);
      if (r?.status !== 'completed') return false;
      if (b.kind !== 'test') {
        if (r.conclusion === 'success') return true;
        const step = (await runJobs(gh, c, probe.run).catch(() => [])).find((j) => c.gateJob.test(j.name ?? ''))?.steps?.find((s) => c.buildStep.test(s.name ?? ''));
        if (step?.conclusion === 'success') return true;
      }
      if (!probe.doneAt) probe.doneAt = new Date(now).toISOString();
      over = now - (Date.parse(probe.doneAt) || 0) >= 10 * 60_000;
    }
    if (over) delete b.probe;
    this.d.ledger.putRepoCiHold(h);
    return false;
  }

  private async trunkFacts(gh: Runner, c: RepoCi, h: CiHold, testFails: readonly TestFailure[], now: number) {
    const tip = await trunkTip(gh, c);
    const base = h.trunk?.bases[h.trunk.bases.length - 1];
    const changedSinceBase = base && base !== tip ? await changedFiles(gh, c, base, tip) : [];
    const fixPrs = [...new Set([...(h.trunk?.fixPr ? [h.trunk.fixPr] : []), ...(this.d.ledger.holdFixPrs?.(h) ?? [])])];
    // w10234, w11447: check against trunk's tip for a newer file change or merged `[fixes-trunk]` fix after the failing runs
    // (covers fixes that merged before the hold was set as well as after).
    const { fixMerged: fixLanded, fileFixedOnTrunk } = await this.tipFixFacts(gh, c, h, tip, fixPrs);
    let testPassedOnTrunk: PassEvidence | undefined;
    let passes: TestPass[] = [];
    let ofFix: (p: TestPass) => boolean = () => false;
    if (h.trunk?.kind === 'test' && h.trunk.test) {
      const got = await this.passesOf(gh, c, h.trunk, h.trunk.since ?? h.at, fixPrs);
      passes = got.passes;
      ofFix = got.ofFix;
      const good = passEvidence(passes, { trunk: c.trunk, tip, runCreated: this.runCreated, isFix: got.ofFix });
      // Passes from before the break say nothing of it. Later ones clear it unless enough branches failed the test after them.
      if (good && good.afterMs > (Date.parse(h.trunk.since ?? h.at) || 0)) {
        const newer = new Set<string>();
        for (const f of testFails) if (f.test === h.trunk.test && (Date.parse((await this.createdAtOf(gh, c, f.run)) ?? f.started ?? f.at) || 0) > good.afterMs) newer.add(f.branch);
        if (newer.size < TRUNK_TEST_BRANCHES) testPassedOnTrunk = good;
      }
    }
    const probe = h.trunk?.probe;
    const probePassed = await this.probePassed(gh, c, h, passes, ofFix, now);
    const trunkRuns = await this.trunkRuns(gh, c, c.trunkGreen, h.at);
    const green = greenSince(trunkRuns, Date.parse(h.at) || 0);
    if (green) trunkRuns[trunkRuns.indexOf(green)] = await this.withGpuNote(gh, c, green);
    return {
      now,
      tip,
      changedSinceBase,
      trunkRuns,
      built: h.trunk?.kind === 'test' ? undefined : await this.built(gh, c, h.at),
      ...(fixLanded ? { fixMerged: fixLanded } : {}),
      ...(probe && probePassed ? { probePassed: { run: probe.run, ...(probe.pr ? { pr: probe.pr } : {}) } } : {}),
      ...(testPassedOnTrunk ? { testPassedOnTrunk } : {}),
      ...(fileFixedOnTrunk ? { fileFixedOnTrunk } : {}),
    };
  }

  /**
   * The newest trunk run of trunkBuild's workflow since `since` that built and linted the trunk (its newest 3 read), finished
   * or not: ffu's batch builds in about 15 minutes and then tests for an hour, and the hold need not wait for its tests.
   */
  private async built(gh: Runner, c: RepoCi, since: string): Promise<ActionsRun | undefined> {
    const runs = (await listRuns(gh, c, c.trunkBuild.workflow, { branch: c.trunk, created: `>=${since.slice(0, 19)}Z`, per_page: 10 }))
      .filter((r) => r.event !== 'pull_request')
      .sort((a, b) => (Date.parse(b.created_at ?? '') || 0) - (Date.parse(a.created_at ?? '') || 0));
    for (const r of runs.slice(0, 3)) {
      if (r.conclusion === 'cancelled' || r.conclusion === 'skipped') continue;
      const jobs = await runJobs(gh, c, r.id);
      if (!builtIn(c, jobs)) continue;
      const gpuNote = await linuxGpuNote(c.repo, jobs, r.status === 'completed', this.d.linuxGpuSince);
      return gpuNote ? { ...r, gpuNote } : r;
    }
    return undefined;
  }

  /**
   * w11800: `run` with what it left out of ffu's Linux graphics card tests, for the line that shows its green or red: one read of its
   * jobs, only once a run decides something. Jobs that cannot be read are said, never taken for a pass.
   */
  private async withGpuNote(gh: Runner, c: RepoCi, run: ActionsRun): Promise<ActionsRun> {
    if (!isFfu(c.repo)) return run;
    const gpuNote = await runJobs(gh, c, run.id).then(
      (jobs) => linuxGpuNote(c.repo, jobs, true, this.d.linuxGpuSince),
      () => 'whether its Linux graphics card tests ran could not be read',
    );
    return gpuNote ? { ...run, gpuNote } : run;
  }

  private async massMerge(gh: Runner, c: RepoCi, h: CiHold, holderOpen: boolean, now: number) {
    if (h.phase !== 'checking') {
      const why = trunkHoldClears(h, { now }, holderOpen);
      if (why && !h.cleared) this.d.ledger.clearCiHold(h, why);
      return;
    }
    // Holder closed or hold lapsed ends both unmerged and merged waits.
    const endedWhy = trunkHoldClears({ ...h, phase: 'merging' }, { now }, holderOpen);
    if (endedWhy) {
      if (!h.cleared) this.d.ledger.clearCiHold(h, endedWhy);
      else if (h.cleared.builtOnly) {
        h.cleared = { at: new Date(now).toISOString(), why: endedWhy };
        this.d.ledger.saveCiHold(h);
      }
      this.log(`cleared ${h.id}: ${endedWhy}`);
      return;
    }
    const since = Date.parse(h.mergedAt ?? '') || 0;
    const checks = await this.trunkRuns(gh, c, [c.trunkCheck.workflow], h.mergedAt ?? h.at);
    const afterMerge = checks.filter((r) => (Date.parse(r.created_at ?? '') || 0) >= since);
    const passed = afterMerge.find((r) => r.conclusion === 'success');
    if (passed) {
      const green = await this.withGpuNote(gh, c, passed);
      const { gpuNote: _n, ...was } = h.trunkCheck ?? {};
      h.trunkCheck = { ...was, state: 'green', run: green.id, ...(green.gpuNote ? { gpuNote: green.gpuNote } : {}), ...(green.head_sha ? { sha: green.head_sha } : {}), at: new Date(now).toISOString() };
      if (h.cleared?.builtOnly) {
        const { builtOnly: _b, ...rest } = h.cleared;
        h.cleared = rest;
      }
      this.d.ledger.saveCiHold(h);
      if (!h.cleared) {
        const why = trunkHoldClears(h, { now, trunkRuns: [green] }, holderOpen) ?? `${c.trunk}'s check after the mass merge passed (run ${green.id})`;
        this.d.ledger.clearCiHold(h, why);
        this.log(`cleared ${h.id}: ${why}`);
      } else {
        this.log(`${h.id}: full ${c.trunk} check passed (run ${green.id}${green.head_sha ? ` at ${green.head_sha.slice(0, 10)}` : ''})`);
      }
      return;
    }
    // If unmerged PRs already cleared (builtOnly) and no merged PRs are waiting on this hold, don't read failure logs or dispatch new trunk runs; just wait for a later green run to finish clearing the hold.
    if (h.cleared?.builtOnly && (this.d.ledger.massMergedWaiters?.(h.id).length ?? 0) === 0) return;
    // w11362: a failed trunk check wakes only the merged PRs the failure points to; the rest keep waiting until trunk is green.
    const failedRun = afterMerge.find((r) => r.conclusion === 'failure' && !(h.trunkCheck?.blamedRuns ?? []).includes(r.id));
    if (failedRun) {
      const failed = await this.inspectFailedMassMergeRun(gh, c, failedRun);
      const { gpuNote } = await this.withGpuNote(gh, c, failedRun);
      h.trunkCheck = {
        state: 'red',
        run: failedRun.id,
        ...(gpuNote ? { gpuNote } : {}),
        ...(failedRun.head_sha ? { sha: failedRun.head_sha } : {}),
        at: new Date(now).toISOString(),
        blamedRuns: [...(h.trunkCheck?.blamedRuns ?? []), failedRun.id].slice(-20),
        failed,
      };
      this.d.ledger.saveCiHold(h);
      await this.wakeBlamedForMassMerge(gh, c, h, failed);
    }
    // Unmerged PRs may resume once the trunk builds and lints; merged PRs keep waiting on h.trunkCheck until a full green run.
    if (!h.cleared) {
      const built = await this.built(gh, c, h.mergedAt ?? h.at);
      if (built && (Date.parse(built.created_at ?? '') || 0) >= since) {
        const why = trunkHoldClears(h, { now, trunkRuns: checks, built }, holderOpen);
        if (why) {
          h.trunkCheck = h.trunkCheck ?? { state: 'pending' };
          this.d.ledger.clearCiHold(h, why, { builtOnly: true });
          this.log(`cleared ${h.id} (unmerged PRs): ${why}`);
        }
      }
    }
    // One trunk check a trunk commit: the first once merged, then another each time clean-up lands a new commit on a red one.
    const running = (await listRuns(gh, c, c.trunkCheck.workflow, { branch: c.trunk, per_page: 10 })).some((r) => r.event !== 'pull_request' && NOT_DONE.includes(r.status ?? '') && (Date.parse(r.created_at ?? '') || 0) >= since);
    if (running) return;
    const tip = await trunkTip(gh, c);
    if (h.checkSha === tip) return;
    await dispatch(gh, c, c.trunkCheck.workflow, c.trunk, c.trunkCheck.fields);
    h.checkSha = tip;
    h.checkAt = new Date(now).toISOString();
    h.trunkCheck = h.trunkCheck ?? { state: 'pending' };
    this.d.ledger.saveCiHold(h);
    this.log(`${h.id}: dispatched ${c.trunkCheck.workflow} on ${c.trunk} at ${tip.slice(0, 10)}`);
  }

  /** w11362: gather failing tests, files and explicit PRs from a failed mass-merge trunk check (test_history + failed job logs). */
  private async inspectFailedMassMergeRun(gh: Runner, c: RepoCi, run: ActionsRun): Promise<MassMergeFailure> {
    const tests = new Set<string>();
    const files = new Set<string>();
    const prs = new Set<number>();
    const hist = this.d.trunkTestFailures ? await Promise.resolve(this.d.trunkTestFailures(c.repo, run.id)).catch(() => []) : [];
    for (const h of hist) {
      if (h.test) tests.add(h.test);
      if (h.file) files.add(h.file);
    }
    const jobs = (await runJobs(gh, c, run.id).catch(() => [])).filter((j) => j.conclusion === 'failure');
    for (const j of jobs.slice(0, LOGS_A_LOOK)) {
      const log = await jobLog(gh, c, j.id).catch(() => '');
      if (!log) continue;
      const parsed = parseTrunkFailureLog(log, c.lang);
      for (const f of parsed.files) files.add(f);
      for (const t of parsed.tests) tests.add(t);
      for (const p of parsed.prs) prs.add(p);
    }
    const tList = [...tests];
    const fList = [...files];
    const pList = [...prs];
    const parts: string[] = [];
    if (tList.length) parts.push(`tests: ${tList.slice(0, 3).join(', ')}${tList.length > 3 ? ` (+${tList.length - 3})` : ''}`);
    if (fList.length) parts.push(`files: ${fList.slice(0, 3).join(', ')}${fList.length > 3 ? ` (+${fList.length - 3})` : ''}`);
    if (pList.length) parts.push(`PRs: ${pList.map((n) => `#${n}`).join(', ')}`);
    const jobNames = jobs.map((j) => j.name).filter((n): n is string => !!n);
    const summary = parts.length ? parts.join('; ') : jobNames.length ? `failed jobs: ${jobNames.slice(0, 3).join(', ')}` : 'trunk check failed';
    return { run: run.id, ...(run.head_sha ? { sha: run.head_sha } : {}), tests: tList, files: fList, prs: pList, summary };
  }

  /** w11362: wake only the merged-in-batch requests that `failed` points to; the others keep waiting until trunk is green. */
  private async wakeBlamedForMassMerge(gh: Runner, c: RepoCi, h: CiHold, failed: MassMergeFailure) {
    const waiters = this.d.ledger.massMergedWaiters?.(h.id) ?? [];
    if (!waiters.length) return;
    let woke = 0;
    for (const w of waiters) {
      const key = `${c.repo.toLowerCase()}#${w.pr}`;
      let info = this.prInfo.get(key);
      if (!info) {
        const fetched = await prFacts(gh, c, w.pr).catch(() => undefined);
        if (fetched) {
          info = { files: fetched.files, title: fetched.title };
          this.prInfo.set(key, info);
          if (this.prInfo.size > 2000) this.prInfo = new Map([...this.prInfo].slice(-1000));
        }
      }
      const reasons = blameMergedPr(failed, { number: w.pr, files: info?.files ?? [], title: info?.title ?? '' }, { title: w.title, brief: w.brief });
      if (!reasons.length) continue;
      if (h.trunkCheck) {
        const prev = h.trunkCheck.blamedRequests ?? [];
        if (!prev.includes(w.id)) {
          h.trunkCheck.blamedRequests = [...prev, w.id].slice(-50);
          this.d.ledger.saveCiHold(h);
        }
      }
      this.d.ledger.wakeMassMergeBlamed?.(h.id, w.id, massMergeRedText(h, c.trunk, w.ref, failed, reasons, w.hadMergeOnGreen));
      woke++;
      this.log(`${h.id}: ${c.trunk} check run ${failed.run} failed; woke blamed ${w.id} (${w.ref}: ${reasons[0]})`);
    }
    if (!woke) this.log(`${h.id}: ${c.trunk} check run ${failed.run} failed (${failed.summary}); 0 of ${waiters.length} merged PRs matched, all keep waiting`);
  }

  private async through(gh: Runner, c: RepoCi, h: CiHold, r: ActionsRun, own: ReadonlySet<number>, fixReqs: ReadonlySet<string> | undefined): Promise<boolean> {
    const n = prOfRun(r);
    if (n === undefined) return false;
    if (own.has(n)) return true;
    if (isRevertBranch(r.head_branch)) return true;
    if (h.kind !== 'trunk-red' && h.kind !== 'mass-merge') return false;
    if (h.kind === 'trunk-red' && !h.trunk) return false;
    // w11438: a `[fixes-trunk]` PR passes through a mass-merge hold on the same terms as a trunk-red hold, tied to an
    // open red-main request so an ordinary PR cannot bypass a hold just by putting `[fixes-trunk]` in its title. When
    // no open red-main request exists during a mass-merge hold, skip the PR read altogether.
    if (h.kind === 'mass-merge' && fixReqs && fixReqs.size === 0) return false;
    const key = `${c.repo}#${n}@${r.head_sha ?? ''}`;
    if (!this.prFixFacts.has(key)) {
      // Unreadable: let it run (a fix held by a failed read would keep the trunk broken).
      const facts = await prFacts(gh, c, n).catch(() => null);
      if (facts === null) return true;
      this.prFixFacts.set(key, facts);
      if (this.prFixFacts.size > 2000) this.prFixFacts = new Map([...this.prFixFacts].slice(-1000));
    }
    const p = this.prFixFacts.get(key)!;
    const branch = p.branch ?? r.head_branch;
    if (isRevertBranch(branch)) return true;
    if (h.kind === 'trunk-red' && h.trunk) {
      if (h.trunk.fixPr && n === h.trunk.fixPr) return true;
      if (h.trunk.file && p.files.some((f) => f.replace(/\\/g, '/') === h.trunk!.file)) return true;
      if (!hasFixMark(p)) return false;
      return fixReqs ? prMatchesFixRequest({ body: p.body, title: p.title, branch }, fixReqs) : true;
    }
    if (!hasFixMark(p)) return false;
    return fixReqs ? prMatchesFixRequest({ body: p.body, title: p.title, branch }, fixReqs) : true;
  }

  private async cancel(gh: Runner, c: RepoCi, holds: CiHold[]) {
    const runs = await unfinishedRuns(gh, c);
    const done = new Set<number>();
    for (const h of holds) {
      const own = new Set([...h.prs, ...this.d.ledger.ciHoldThrough(h), ...(this.d.ledger.trunkFixPrs?.(h) ?? [])]);
      const fixReqs = this.d.ledger.trunkFixRequests ? new Set(this.d.ledger.trunkFixRequests(h).map((id) => id.toLowerCase())) : undefined;
      const pass = new Set<number>();
      for (const r of runs) if (r.event === 'pull_request' && workflowOf(r) === c.gateWorkflow && (await this.through(gh, c, h, r, own, fixReqs))) pass.add(r.id);
      const plan = cancelPlan(h, c, runs, () => false);
      // w10270: a trunk-red hold lets one other run through, to see whether the trunk is still broken. Never beside a mass merge.
      if (h.kind === 'trunk-red' && h.trunk && holds.length === 1) {
        if (!h.trunk.probe) {
          const p = pickProbe(h.trunk, plan.pr.filter((r) => !pass.has(r.id)));
          if (p) {
            const n = prOfRun(p);
            h.trunk.probe = { run: p.id, ...(n ? { pr: n } : {}), at: new Date(this.now()).toISOString() };
            this.d.ledger.putRepoCiHold(h);
            this.log(`${h.id}: run ${p.id}${n ? ` of #${n}` : ''} goes through as a probe`);
          }
        }
        if (h.trunk.probe) pass.add(h.trunk.probe.run);
      }
      let pr = 0;
      let trunk = 0;
      for (const r of plan.pr) {
        if (pass.has(r.id) || done.has(r.id)) continue;
        done.add(r.id);
        // w11352 / w11371: record before asking GitHub to cancel, so the CI wait stays open (keeping merge_on_green and queue place)
        // during the hold (even for in-progress runs that ran >= 5 min, waits set after cancel, or runs with empty pull_requests[])
        // and after the hold ends until the queue starts a fresh run.
        const n = prOfRun(r);
        if (r.head_sha) {
          this.d.ledger.recordCiCancel?.(c.repo, {
            ref: n !== undefined ? `${c.repo}#${n}` : '',
            head: r.head_sha,
            run: r.id,
            attempt: r.run_attempt ?? 1,
            since: r.created_at ?? new Date(this.now()).toISOString(),
            why: h.id,
          });
        }
        if (await cancelRun(gh, c, r.id)) pr++;
      }
      for (const r of plan.trunk) {
        if (done.has(r.id)) continue;
        done.add(r.id);
        if (await cancelRun(gh, c, r.id)) trunk++;
      }
      if (!pr && !trunk) continue;
      h.cancelled = { pr: (h.cancelled?.pr ?? 0) + pr, trunk: (h.cancelled?.trunk ?? 0) + trunk };
      if (h.kind === 'trunk-red') this.d.ledger.putRepoCiHold(h);
      else this.d.ledger.saveCiHold(h);
      this.log(`${h.id}: cancelled ${pr} PR run${pr === 1 ? '' : 's'}${trunk ? ` and ${trunk} ${c.trunk} run${trunk === 1 ? '' : 's'}` : ''}`);
    }
  }
}
