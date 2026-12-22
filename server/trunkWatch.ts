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
import type { CiHold } from '../shared/types.ts';
import { REPO_CI, builtIn, cancelRun, changedFiles, commitContains, dispatch, jobLog, latestFileCommit, listRuns, NOT_DONE, prFacts, prHead, prOfRun, runCreatedAt, runJobs, trunkTip, unfinishedRuns, workflowOf, type ActionsRun, type RepoCi } from './repoCi.ts';
import { addToBreak, cancelPlan, detectBreak, detectTestBreak, firstBuildError, isFix, testPassesAtTrunk, trunkHoldClears, trunkHoldLine, trunkWhy, TRUNK_DETECT_WINDOW_MS, type BuildFailure, type TestFailure, type TestPass } from './trunkHold.ts';

/** How often a repo is read (the blocker watch looks every minute; CI is read every two). */
export const TRUNK_LOOK_MS = 2 * 60_000;
/** Logs read in one look of one repo, at most (a log is a few hundred kB): the rest wait for the next look. */
const LOGS_A_LOOK = 8;

/** What the trunk watch needs of the ledger (Orchestrators). */
export interface TrunkHoldsLedger {
  /** Every CI hold, cleared ones too, each with whether the request it is kept on is open (true for the portal's own). */
  allCiHolds(): { h: CiHold; holderOpen: boolean }[];
  /** Keep a portal hold (trunk-red), new or changed. */
  putRepoCiHold(h: CiHold): void;
  /** Persist a change to a hold kept on a request (a mass merge's phase, its counts). */
  saveCiHold(h: CiHold): void;
  /** Clear a hold (either kind), with why: its held requests are then woken, paced (ciHoldsPass). */
  clearCiHold(h: CiHold, why: string): void;
  /** The pull requests (numbers in its repo) whose runs a hold lets through: its own, and its request's own CI waits'. */
  ciHoldThrough(h: CiHold): number[];
  /** w10234: file or raise one frantic fix request for a newly detected trunk-red hold (returns its id and action). */
  ensureTrunkFix?: (h: CiHold, c: RepoCi) => { id: string; action: 'filed' | 'raised' | 'existing' } | undefined;
  /** w10234: PR numbers currently linked to any open red-main fix in h.repo (never cancelled or held). */
  trunkFixPrs?: (h: CiHold) => number[];
  /** w10234: PR numbers linked specifically to this hold's own fixRequest/fixPr (watched for merge to clear this hold). */
  holdFixPrs?: (h: CiHold) => number[];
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
}

export class TrunkWatch {
  private lastLook = new Map<string, number>();
  /** run id → its first build error, or null: not a build break (read once a run). */
  private read = new Map<number, BuildFailure | null>();
  /** `${repo}#${pr}@${head}` → whether that pull request is the trunk's fix (it changes the broken file or is marked). */
  private fixes = new Map<string, boolean>();
  /** w10234: run id → GitHub Actions created_at ISO (cached so each run is fetched at most once). */
  private runCreated = new Map<number, string>();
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
          if (addToBreak(red.trunk, { key: `test:${f.test}`, run: f.run, branch: f.branch, ...(f.base ? { base: f.base } : {}), ...(f.head ? { head: f.head } : {}) })) grew = true;
        }
      } else {
        for (const f of fails) if (!f.trunk && addToBreak(red.trunk, f)) grew = true;
      }
      if (!red.trunk.fixRequest && this.d.ledger.ensureTrunkFix) {
        const fix = this.d.ledger.ensureTrunkFix(red, c);
        if (fix) {
          red.trunk.fixRequest = fix.id;
          grew = true;
          this.log(`${red.id}: ${fix.action} frantic fix ${fix.id}`);
        }
      }
      if (grew) this.d.ledger.putRepoCiHold(red);
      const why = trunkHoldClears(red, await this.trunkFacts(gh, c, red, now));
      if (why) {
        this.d.ledger.clearCiHold(red, why);
        this.log(`cleared ${red.id}: ${why}`);
        red = undefined;
      }
    } else if (!mass) {
      // A mass merge holds every PR run already, and its merges break and fix the trunk on the way: no trunk-red hold beside it.
      const newestTrunk = c.trunkGate ? await this.newestTrunkRun(gh, c) : undefined;
      let brk = detectBreak(fails, { now, ...(last ? { since: last } : {}), ...(newestTrunk ? { newestTrunk } : {}) });
      if (!brk) {
        const cand = detectTestBreak(testFails, { now, ...(minTestAtMs ? { since: new Date(minTestAtMs).toISOString() } : {}) });
        if (cand) brk = await this.verifyTestBreak(gh, c, cand, testFails, minTestAtMs, now);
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
      }
    }
    // 3. Mass merge: its trunk check, and its clearing.
    if (mass) await this.massMerge(gh, c, mass.h, mass.holderOpen, now);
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

  /**
   * w10234: verify a candidate broken-test hold against trunk before setting it:
   * 1. drop runs created before `minTestAtMs` (rule deploy time or last cleared hold);
   * 2. drop runs whose merge base / creation time predates `c.trunk`'s newest commit to `cand.file` (merged fix);
   * 3. re-check that >= TRUNK_TEST_BRANCHES distinct branches still fail;
   * 4. drop the candidate if `c.trunk`'s tip already passes `cand.test` (trunk run or >= 2 newer PR gates).
   */
  private async verifyTestBreak(
    gh: Runner,
    c: RepoCi,
    cand: NonNullable<ReturnType<typeof detectTestBreak>>,
    allTestFails: readonly TestFailure[],
    minTestAtMs: number,
    now: number,
  ): Promise<ReturnType<typeof detectTestBreak>> {
    const mine = allTestFails.filter((f) => f.test === cand.test);
    const tip = await trunkTip(gh, c).catch(() => undefined);
    const latest = cand.file ? await latestFileCommit(gh, c, cand.file).catch(() => undefined) : undefined;
    const latestDateMs = latest ? Date.parse(latest.date) || 0 : 0;
    const surviving: TestFailure[] = [];
    const createdByRun = new Map<number, number>();
    for (const f of mine) {
      const createdIso = await this.createdAtOf(gh, c, f.run);
      const effMs = Date.parse(createdIso ?? f.started ?? f.at) || 0;
      if (minTestAtMs && effMs <= minTestAtMs) continue;
      if (latest) {
        if (f.base) {
          const hasFix = await commitContains(gh, c, latest.sha, f.base).catch(() => true);
          if (!hasFix) continue;
        } else if (latestDateMs && effMs < latestDateMs) {
          continue;
        }
      }
      surviving.push(f);
      createdByRun.set(f.run, effMs);
    }
    const verified = detectTestBreak(surviving, { now, ...(minTestAtMs ? { since: new Date(minTestAtMs).toISOString() } : {}) });
    if (!verified) {
      this.log(`${c.repo}: ignoring stale test break on ${cand.test} (${mine.length} -> ${surviving.length} current failure(s))`);
      return undefined;
    }
    const times = surviving.map((f) => createdByRun.get(f.run) ?? (Date.parse(f.started ?? f.at) || 0)).filter((t) => t > 0);
    const newestFailMs = times.length ? Math.max(...times) : Date.parse(verified.latestFailAt ?? verified.since ?? '') || now;
    const oldestFailMs = times.length ? Math.min(...times) : Date.parse(verified.since ?? '') || now;
    verified.since = new Date(oldestFailMs).toISOString();
    verified.latestFailAt = new Date(newestFailMs).toISOString();
    if (this.d.testPasses && verified.test) {
      const passSince = new Date(Math.min(oldestFailMs, now - TRUNK_DETECT_WINDOW_MS)).toISOString();
      const passes = await Promise.resolve(this.d.testPasses(c.repo, verified.test, passSince)).catch(() => [] as TestPass[]);
      for (const p of passes.slice(0, 10)) if (p.source === 'pr-gate' && p.run > 0) await this.createdAtOf(gh, c, p.run);
      const passed = testPassesAtTrunk(passes, { trunk: c.trunk, tip, afterMs: newestFailMs, runCreated: this.runCreated });
      if (passed) {
        this.log(`${c.repo}: ignoring ${verified.test}: already passes on ${c.trunk} (${passed.branches ? `${passed.branches} PR gates` : `${passed.source} run ${passed.run}`})`);
        return undefined;
      }
    }
    if (verified.bases.length === 0 && tip) verified.bases = [tip];
    return verified;
  }

  private async trunkFacts(gh: Runner, c: RepoCi, h: CiHold, now: number) {
    const tip = await trunkTip(gh, c);
    const base = h.trunk?.bases[h.trunk.bases.length - 1];
    const changedSinceBase = base && base !== tip ? await changedFiles(gh, c, base, tip) : [];
    // w10234: check whether any PR linked specifically to this hold's fix request merged onto trunk (clears test-break holds immediately).
    let fixMerged: { pr: number; sha?: string } | undefined;
    const fixPrs = [...new Set([...(h.trunk?.fixPr ? [h.trunk.fixPr] : []), ...(this.d.ledger.holdFixPrs?.(h) ?? [])])];
    for (const pr of fixPrs) {
      const st = await prHead(gh, c, pr).catch(() => undefined);
      if (st?.state?.toLowerCase() === 'merged') {
        fixMerged = { pr, ...(st.head ? { sha: st.head } : {}) };
        break;
      }
    }
    // w10234: for test-break holds, also clear if trunk's tip passes the test or changed the broken file after the failing runs
    // (covers fixes that merged before the hold was set as well as after).
    let testPassedOnTrunk: ReturnType<typeof testPassesAtTrunk>;
    let fileFixedOnTrunk: { file: string; sha: string; date: string } | undefined;
    if (h.trunk?.kind === 'test' && h.trunk.test) {
      const failAfterMs = Date.parse(h.trunk.latestFailAt ?? h.trunk.since ?? h.at) || 0;
      if (h.trunk.file) {
        const latest = await latestFileCommit(gh, c, h.trunk.file).catch(() => undefined);
        if (latest && (Date.parse(latest.date) || 0) > failAfterMs) {
          fileFixedOnTrunk = { file: h.trunk.file, sha: latest.sha, date: latest.date };
        }
      }
      if (this.d.testPasses) {
        const passSince = h.trunk.since ?? h.at;
        const passes = await Promise.resolve(this.d.testPasses(c.repo, h.trunk.test, passSince)).catch(() => [] as TestPass[]);
        for (const p of passes.slice(0, 10)) if (p.source === 'pr-gate' && p.run > 0) await this.createdAtOf(gh, c, p.run);
        testPassedOnTrunk = testPassesAtTrunk(passes, { trunk: c.trunk, tip, afterMs: failAfterMs, runCreated: this.runCreated });
      }
    }
    return {
      now,
      tip,
      changedSinceBase,
      trunkRuns: await this.trunkRuns(gh, c, c.trunkGreen, h.at),
      built: h.trunk?.kind === 'test' ? undefined : await this.built(gh, c, h.at),
      ...(fixMerged ? { fixMerged } : {}),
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
      if (builtIn(c, await runJobs(gh, c, r.id))) return r;
    }
    return undefined;
  }

  private async massMerge(gh: Runner, c: RepoCi, h: CiHold, holderOpen: boolean, now: number) {
    if (h.phase !== 'checking') {
      const why = trunkHoldClears(h, { now }, holderOpen);
      if (why) this.d.ledger.clearCiHold(h, why);
      return;
    }
    const checks = await this.trunkRuns(gh, c, [c.trunkCheck.workflow], h.mergedAt ?? h.at);
    const why = trunkHoldClears(h, { now, trunkRuns: checks, built: await this.built(gh, c, h.mergedAt ?? h.at) }, holderOpen);
    if (why) {
      this.d.ledger.clearCiHold(h, why);
      this.log(`cleared ${h.id}: ${why}`);
      return;
    }
    // One trunk check a trunk commit: the first once merged, then another each time clean-up lands a new commit on a red one.
    const running = (await listRuns(gh, c, c.trunkCheck.workflow, { branch: c.trunk, per_page: 10 })).some((r) => r.event !== 'pull_request' && NOT_DONE.includes(r.status ?? '') && (Date.parse(r.created_at ?? '') || 0) >= (Date.parse(h.mergedAt ?? '') || 0));
    if (running) return;
    const tip = await trunkTip(gh, c);
    if (h.checkSha === tip) return;
    await dispatch(gh, c, c.trunkCheck.workflow, c.trunk, c.trunkCheck.fields);
    h.checkSha = tip;
    h.checkAt = new Date(now).toISOString();
    this.d.ledger.saveCiHold(h);
    this.log(`${h.id}: dispatched ${c.trunkCheck.workflow} on ${c.trunk} at ${tip.slice(0, 10)}`);
  }

  private async through(gh: Runner, c: RepoCi, h: CiHold, r: ActionsRun, own: ReadonlySet<number>): Promise<boolean> {
    const n = prOfRun(r);
    if (n === undefined) return false;
    if (own.has(n)) return true;
    if (h.kind !== 'trunk-red' || !h.trunk) return false;
    const key = `${c.repo}#${n}@${r.head_sha ?? ''}`;
    if (!this.fixes.has(key)) {
      // Unreadable: let it run (a fix held by a failed read would keep the trunk broken).
      const fix = await prFacts(gh, c, n).then((p) => isFix(h.trunk!, p), () => true);
      this.fixes.set(key, fix);
      if (this.fixes.size > 2000) this.fixes = new Map([...this.fixes].slice(-1000));
    }
    return this.fixes.get(key)!;
  }

  private async cancel(gh: Runner, c: RepoCi, holds: CiHold[]) {
    const runs = await unfinishedRuns(gh, c);
    const done = new Set<number>();
    for (const h of holds) {
      const own = new Set([...h.prs, ...this.d.ledger.ciHoldThrough(h), ...(this.d.ledger.trunkFixPrs?.(h) ?? [])]);
      const pass = new Set<number>();
      for (const r of runs) if (r.event === 'pull_request' && workflowOf(r) === c.gateWorkflow && (await this.through(gh, c, h, r, own))) pass.add(r.id);
      const plan = cancelPlan(h, c, runs, () => false);
      let pr = 0;
      let trunk = 0;
      for (const r of plan.pr) {
        if (pass.has(r.id) || done.has(r.id)) continue;
        done.add(r.id);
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
