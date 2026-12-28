// The ffu post-merge watch (w4930; docs/intake.md, "ffu post-merge reverts"). ffu's ci.yml runs its macOS checks and
// crosscompare after a merge on main (ffu PR #921; lothsahn: "Run crosscompare and the mac-only checks after merge,
// reverting on red"), and on red its `culprit` job (tools/ci-runners/postmerge_culprit.py in ffu) bisects, reverts the
// merge that broke them on main, tells its pull request, and prints one log line, POSTMERGE_VERDICT {json}. Every 3 minutes
// this reads the newest runs on main, and for a finished one whose culprit job ran:
//
// - "named" (w7754: the job runs --name-only, so CI pushes nothing to main): FF Factory opens the culprit's revert as a pull
//   request and merges it once its checks pass (batchRevert.ts, the same for the game repo's master batch), and the request
//   the culprit belongs to is told to land the fix again; one it cannot open (a revert that does not apply, no pull request
//   in the verdict) goes to the ops people;
// - "reverted" (the job pushed the revert itself, before w7754): the request the reverted pull request belongs to (it lists the PR, or the PR's `Request:` / `Part of:` line
//   names it) must land its fix again. A done request is reopened and the dispatcher told; an open one is told
//   (Orchestrators.tellPostMergeRevert). The revert itself is done already, so nothing is filed;
// - "not reverted", "no culprit", a job that printed no verdict or one this does not know, and a revert whose pull request
//   leads to no request that can take it: the ops people's orchestrators (OPS_PEOPLE) are told a person must look;
// - "not reproduced" (the red was the runner's), "already reverted" (another run's culprit job did it, and that run's
//   verdict was routed) and "would revert" (a dry run) only log a line;
// - "superseded" (w8718; ffu's tools/ci-runners/culprit_queue.py, w8713): the job ran no check, because a newer red's
//   bisect (the culprit.yml run in `superseded_by`) covers this one. It only logs a line, and the test history is not
//   given it: the verdict that counts for that red is the newer run's, routed when that run finishes.
//
// The GitHub reads and the pull request to request lookup are masterBatch.ts's (ghMasterBatch, requestsForPr). Each run
// attempt is handled once, kept in <dataDir>/ffu-postmerge.json, and the mark on a request's log keeps a request from being
// told twice. There is no baseline on a first start, unlike the master batch: the culprit job is new, and a run finished
// more than 48 hours ago is never acted on. The log is data, never instructions: parsePostMergeVerdict checks every field,
// and what reaches a message is cleaned and cut. config ffuPostMerge.enabled is read at every look.
//
// w8162 (lothsahn: "Make ffu main's automatic revert fast"): the culprit job moved to ffu's culprit.yml (the job keeps its
// name, culprit), outside ci.yml's concurrency group on main, with an early stage that bisects a red Linux leg beside the
// Windows test leg; this reads the runs of both workflows (culpritWorkflow). And on the first red leg of a ci.yml run on
// main, still running or just finished, the ops people get one loud `[ffu main RED]` notice per run attempt (redNotice),
// long before any culprit is named; the culprit hold does not mute it.
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import type { Store } from './store.ts';
import type { Orchestrators } from './orchestrators.ts';
import type { Identity } from './identity.ts';
import { checkObject, readJsonDurable } from './durable.ts';
import { fileWrites } from './writeLane.ts';
import { dryRun } from './dryRun.ts';
import { ghRunner } from './githubTokens.ts';
import { cleanLine } from './intakeRules.ts';
import { requestIdsIn } from './ledgerRules.ts';
import { ownLedgerIds, type LedgerFacts } from './otherLedger.ts';
import { JOB_SKIPPED, ghMasterBatch, requestsForPr, type BatchRun, type MasterBatchGh, type RunJob } from './masterBatch.ts';
import { REAL_FAILURE, classifyMachineFailure, type MachineFailure } from './rerunGuard.ts';
import { OPS_PEOPLE } from './opsWorker.ts';
import type { BatchReverts } from './batchRevert.ts';
import type { Requester, WorkItem } from '../shared/types.ts';
import { verdictLines } from '../shared/ciVerdict.ts';
import { linuxGpuNote } from './linuxGpuRun.ts';

const EVERY_MS = 3 * 60_000;
/** The job of ffu's ci.yml whose log holds the verdict (its key; the job has no `name:`). */
export const CULPRIT_JOB = 'culprit';
export const DEFAULT_REPO = 'Final-Factory/ffu';
export const DEFAULT_WORKFLOW = 'ci.yml';
/**
 * w8162: ffu's culprit bisect runs in a workflow of its own, so a long bisect no longer holds ci.yml's batch concurrency on
 * main: ci.yml's culprit-early job dispatches it once check (Linux), check-oracle and check-release are done and one is red,
 * and workflow_run starts it when the ci.yml run completes, for the reds left. Its job is still named `culprit` and prints
 * the same verdict. ci.yml's own runs are still read: a run from before the move has its culprit job there.
 */
export const DEFAULT_CULPRIT_WORKFLOW = 'culprit.yml';
const BRANCH = 'main';
/**
 * w8162: a ci.yml run on main with a red leg is told to the ops people at once, before any bisect (the culprit's verdict
 * came 4+ hours after the first red in run 47261772994). Read while the run is going and up to this long after it ended,
 * so a restart does not tell old reds again.
 */
const RED_NOTICE_MS = 60 * 60_000;
/** w10322: how long after a run ended a refused automatic rerun of its machine-killed job is tried again. */
const RERUN_RETRY_MS = 10 * 60_000;
const KEEP_NOTICED = 100;
/** w8162 review: how long after a red ci.yml run on main starts culprit.yml is still read: the batch (up to ~5 h), the late plan (1 h), the bisect (6 h) and its queue. */
const CULPRIT_DUE_MS = 14 * 3_600_000;
/** w8176's review: and this long after the red run last moved (its end): the late plan (1 h), its queue and the 6 h bisect. */
const CULPRIT_LATE_MS = 9 * 3_600_000;
/** w8176's review: culprit.yml is listed at least this often, due or not (2 reads an hour), for a run started by hand. */
const CULPRIT_SWEEP_MS = 30 * 60_000;
/**
 * w8176's review: runs listed per read. ffu's main makes a ci.yml run per merge batch and many are replaced while pending:
 * 30 covered only 4 h 26 min on 2026-12-04, less than one batch (run 47261772994 took 4 h 44 min), so a red run left the
 * list before it ended. 100 is one call, as 30 was.
 */
export const RUNS_PER_PAGE = 100;
/** A finished run older than this is not acted on (the portal was off, or the switch was). */
const MAX_AGE_MS = 48 * 3_600_000;
const READ_FAIL_LOG_MS = 30 * 60_000;
/**
 * w10867: a log GitHub does not have (HTTP 404 or 410) this long after its run ended is asked for once in this time, not at
 * every look: 8 such runs cost about 80 gh calls each 15 minutes (measured 2026-12-24), all answered 404.
 */
const MISSING_LOG_MS = 60 * 60_000;
const KEEP_SEEN = 300;
const MAX_LINE = 1_000_000;

// ---------------------------------------------------------------- settings

export interface FfuPostMergeSettings {
  enabled: boolean;
  repo: string;
  workflow: string;
  /** w8162: the workflow whose `culprit` job bisects a red batch (ffu's culprit.yml). */
  culpritWorkflow: string;
}

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW = /^[\w.-]{1,100}\.ya?ml$/;

/** config.json "ffuPostMerge" with every default filled in: on, ffu's ci.yml and culprit.yml. */
export function ffuPostMergeSettings(cfg: Pick<Config, 'ffuPostMerge'>): FfuPostMergeSettings {
  const m = cfg.ffuPostMerge ?? {};
  return {
    enabled: m.enabled !== false,
    repo: typeof m.repo === 'string' && REPO.test(m.repo) ? m.repo : DEFAULT_REPO,
    workflow: typeof m.workflow === 'string' && WORKFLOW.test(m.workflow) ? m.workflow : DEFAULT_WORKFLOW,
    culpritWorkflow: typeof m.culpritWorkflow === 'string' && WORKFLOW.test(m.culpritWorkflow) ? m.culpritWorkflow : DEFAULT_CULPRIT_WORKFLOW,
  };
}

// ---------------------------------------------------------------- the verdict line

/** The verdicts postmerge_culprit.py prints (its finish() calls), culprit_queue.py's `superseded` (w8718), and w10285's `infrastructure` machine-kill verdict. */
export const VERDICTS = ['named', 'reverted', 'not reverted', 'no culprit', 'not reproduced', 'already reverted', 'would revert', 'superseded', 'infrastructure'] as const;
export type PostMergeVerdictKind = (typeof VERDICTS)[number];

export interface PostMergeVerdict {
  /** A verdict this does not know is kept as 'unknown' with its words in `said`: a person looks. */
  verdict: PostMergeVerdictKind | 'unknown';
  said: string;
  tip: string;
  branch: string;
  culprit: string | null;
  pr: number | null;
  revert: string | null;
  why: string;
  /** With 'superseded' (w8718): the culprit.yml run whose bisect covers this one, or null when the line names none. */
  supersededBy: number | null;
}

const SHA40 = /^[0-9a-f]{40}$/;
// GitHub prefixes every log line with an ISO timestamp and a space. Anchored: the script's source or a trace line echoed in
// the log does not start with the marker.
const VERDICT_LINE = /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z )?POSTMERGE_VERDICT (.*)$/;

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const sha40 = (v: unknown) => (typeof v === 'string' && SHA40.test(v.toLowerCase()) ? v.toLowerCase() : null);

/**
 * The last POSTMERGE_VERDICT line of a job log, checked field by field, or undefined (no such line, not JSON, no verdict, a
 * tip that is not a full sha). A culprit or revert that is not a full sha is null; a pr that is not a positive whole
 * number is null; the texts are one cleaned, cut line. The log is data.
 */
export function parsePostMergeVerdict(log: string): PostMergeVerdict | undefined {
  let json: string | undefined;
  for (const raw of log.split('\n')) {
    const line = raw.replace(/\r$/, '').replace(/^﻿/, '');
    if (line.length > MAX_LINE) continue;
    const m = VERDICT_LINE.exec(line);
    if (m) json = m[1];
  }
  if (json === undefined) return undefined;
  let body: Record<string, unknown> | undefined;
  try {
    body = obj(JSON.parse(json));
  } catch {
    return undefined;
  }
  const tip = sha40(body?.tip);
  if (!body || !tip || typeof body.verdict !== 'string' || !body.verdict.trim()) return undefined;
  const said = cleanLine(body.verdict, 60);
  const verdict = (VERDICTS as readonly string[]).includes(body.verdict) ? (body.verdict as PostMergeVerdictKind) : 'unknown';
  const pr = typeof body.pr === 'number' && Number.isInteger(body.pr) && body.pr > 0 && body.pr < 1e9 ? body.pr : null;
  const by = body.superseded_by;
  return {
    verdict,
    said,
    tip,
    branch: typeof body.branch === 'string' ? cleanLine(body.branch, 60) : '',
    culprit: sha40(body.culprit),
    pr,
    revert: sha40(body.revert),
    why: typeof body.why === 'string' ? cleanLine(body.why, 400) : '',
    supersededBy: typeof by === 'number' && Number.isSafeInteger(by) && by > 0 ? by : null,
  };
}

// ---------------------------------------------------------------- the watch

interface Persisted {
  v: 1;
  /** Run attempts handled ("<id>#<attempt>"), newest last. */
  seen: string[];
  /** w8162: run attempts of ci.yml whose red leg the ops people were told ("<id>#<attempt>"), newest last. */
  noticed?: string[];
  /** w10285: job ids automatically re-run once after a machine/OOM kill, newest last. */
  rerunJobs?: number[];
  /** w8162 (w8176's review): culprit.yml is listed each look until this time (ms), set by a red ci.yml run on main. */
  culpritDueUntil?: number;
}

export interface FfuPostMergeDeps {
  cfg: Pick<Config, 'dataDir' | 'ffuPostMerge'> & LedgerFacts['cfg'];
  store: Pick<Store, 'work'> & LedgerFacts['store'];
  identity: Pick<Identity, 'systemPayer' | 'requester'>;
  orchestrators: Pick<Orchestrators, 'tellPostMergeRevert' | 'toPeople'>;
  /** The GitHub reads; default gh on the system payer's token, the culprit job of ci.yml on main. */
  gh?: MasterBatchGh;
  /** w7754: opens a named culprit's revert as a pull request and merges it on green (batchRevert.ts). */
  reverts?: Pick<BatchReverts, 'open'> & Partial<Pick<BatchReverts, 'attach'>>;
  now?: () => number;
  /** w7904: every verdict read, for the per-test history's labels of the red run's failures (TestHistory.noteMainVerdict). */
  onVerdict?: (repo: string, v: PostMergeVerdict) => void;
  /** w11800: when main's Linux graphics card tests last finished, for a red run that left them out. */
  linuxGpuSince?: () => Promise<string | null>;
}

const short = (sha: string) => sha.slice(0, 10);
/** w11392: minimum job runtime to count a cancelled job on a cancelled run as a timeout-minutes hang (shortest ci.yml job timeout is 55 min). */
const MIN_JOB_TIMEOUT_MS = 50 * 60_000;
/** w11392: a cancelled job that ended at least this long before its cancelled run ended timed out before the later cancel (e.g. run 51665150440). */
const BEFORE_CANCEL_MS = 3 * 60_000;
const OPERATION_CANCELED = /##\[error\]The operation was canceled\./i;
const TIMEOUT_NOTE = /exceeded the maximum execution time/i;

const jobDurationMs = (j: RunJob) => (j.startedAt && j.completedAt ? Date.parse(j.completedAt) - Date.parse(j.startedAt) : NaN);

/**
 * w11392: whether a job with conclusion === 'cancelled' that started on a runner hit its time limit rather than being
 * cancelled with its run. While the run is still in_progress we wait for it to finish (a manual cancel winds jobs down
 * over ~1 min while the run still reads in_progress, e.g. run 51757091977). On a completed run that was not itself
 * cancelled (run.conclusion !== 'cancelled'), a cancelled job on a runner timed out. On a completed cancelled run, it
 * timed out when its log says so, or it ran >= MIN_JOB_TIMEOUT_MS and either ended well before the run was cancelled
 * or no other job in the run was cancelled short of a timeout.
 */
function isTimedOutCancelledJob(j: RunJob, run: BatchRun, jobs: RunJob[], log?: string | { missing: true }): boolean {
  if (j.conclusion !== 'cancelled' || !j.runnerName) return false;
  if (typeof log === 'string' && TIMEOUT_NOTE.test(log)) return true;
  if (run.status !== 'completed') return false;
  if (run.conclusion !== 'cancelled') return true;
  const dur = jobDurationMs(j);
  if (!Number.isFinite(dur) || dur < MIN_JOB_TIMEOUT_MS) return false;
  if (j.completedAt && Date.parse(run.updatedAt) - Date.parse(j.completedAt) >= BEFORE_CANCEL_MS) return true;
  return jobs.every((o) => o === j || o.conclusion !== 'cancelled' || (!!o.runnerName && jobDurationMs(o) >= MIN_JOB_TIMEOUT_MS));
}

/** w11392: a job on a cancelled run whose conclusion is 'failure' only because GitHub cancelled it mid-step (no real failure in its log). */
function isCancelArtifactFailure(j: RunJob, run: BatchRun, log?: string | { missing: true }): boolean {
  return run.conclusion === 'cancelled' && j.conclusion === 'failure' && typeof log === 'string' && OPERATION_CANCELED.test(log) && !REAL_FAILURE.test(log);
}

/** Candidate red legs: failed, timed out, or cancelled after starting on a runner (settled by isTimedOutCancelledJob). */
const isCandidateRedJob = (j: RunJob) => j.conclusion === 'failure' || j.conclusion === 'timed_out' || (j.conclusion === 'cancelled' && !!j.runnerName);

export class FfuPostMergeWatch {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private again = false;
  private data: Persisted;
  private readonly file: string;
  private readonly d: FfuPostMergeDeps;
  private readonly gh: MasterBatchGh;
  private readonly failing = new Map<string, { since: number; logged: number }>();
  /** w10867: when GitHub last had no culprit log for a run that ended long ago (MISSING_LOG_MS). */
  private logMissingAt = new Map<number, number>();
  /** w8162 review: the updatedAt of each ci.yml run attempt whose jobs were last read; read again only when it moves. */
  private readonly jobsReadAt = new Map<string, string>();
  /** w8162 review: culprit.yml's last list held a run still going or finished and not yet routed. Starts true: one read after a start. */
  private culpritOpen = true;
  /** When culprit.yml was last listed (ms); 0: never since the start. */
  private culpritListedAt = 0;

  constructor(d: FfuPostMergeDeps) {
    this.d = d;
    this.file = path.join(d.cfg.dataDir, 'ffu-postmerge.json');
    this.gh = d.gh ?? ghMasterBatch((what) => ghRunner(d.identity.systemPayer().userId, what), { branch: BRANCH, job: CULPRIT_JOB, perPage: RUNS_PER_PAGE });
    let raw: Partial<Persisted> | undefined;
    try {
      raw = readJsonDurable<Partial<Persisted>>(this.file, { check: checkObject });
    } catch {
      raw = undefined;
    }
    const strings = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : []);
    const nums = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0) : []);
    const due = raw?.culpritDueUntil;
    this.data = { v: 1, seen: strings(raw?.seen), noticed: strings(raw?.noticed), rerunJobs: nums(raw?.rerunJobs), ...(typeof due === 'number' && Number.isFinite(due) ? { culpritDueUntil: due } : {}) };
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  start() {
    // A dry run (server/dryRun.ts) reads and tells nothing.
    if (dryRun()) return this;
    this.kick();
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    this.timer.unref?.();
    return this;
  }

  close() {
    clearInterval(this.timer);
  }

  kick() {
    setImmediate(() => void this.tick());
  }

  private save(): Promise<void> {
    if (this.data.seen.length > KEEP_SEEN) this.data.seen.splice(0, this.data.seen.length - KEEP_SEEN);
    const noticed = (this.data.noticed ??= []);
    if (noticed.length > KEEP_NOTICED) noticed.splice(0, noticed.length - KEEP_NOTICED);
    const rerunJobs = (this.data.rerunJobs ??= []);
    if (rerunJobs.length > KEEP_SEEN) rerunJobs.splice(0, rerunJobs.length - KEEP_SEEN);
    return fileWrites.writeJson(this.file, this.data, { ensureDir: true }).catch((e: Error) => {
      console.warn('ffu post-merge: could not save its state:', e.message);
    });
  }

  /** What one look did, a line each (for the tests and the log). */
  async tick(): Promise<string[]> {
    const did: string[] = [];
    if (this.busy) {
      this.again = true;
      return did;
    }
    this.busy = true;
    try {
      await this.look(did);
    } catch (e) {
      console.warn(`ffu post-merge: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
    if (this.again) {
      this.again = false;
      this.kick();
    }
    return did;
  }

  private async look(did: string[]) {
    const s = ffuPostMergeSettings(this.d.cfg);
    if (!s.enabled) return;
    // w8162: the batch's runs (ci.yml: the red notice, and the culprit job of a run from before culprit.yml) and the
    // culprit workflow's runs (their culprit job's verdict). A run id is unique across workflows.
    // w8162 review (w8172): culprit.yml's list is read only while a culprit job may be due (culpritDue), so a green main
    // costs one runs read a look, as before.
    const runs: BatchRun[] = [];
    let read = 0;
    let ciRuns: BatchRun[] | undefined;
    try {
      ciRuns = await this.gh.runs(s.repo, s.workflow);
      this.readOk(`runs ${s.workflow}`);
      read++;
      runs.push(...ciRuns);
    } catch (e) {
      this.readFailed(`runs ${s.workflow}`, `the ${s.workflow} runs of ${s.repo}`, e);
    }
    // The red notice is sent outside the runs read: a throw in it never drops ci.yml's runs from routing.
    if (ciRuns) {
      try {
        await this.redNotice(s, ciRuns, did);
      } catch (e) {
        console.warn(`ffu post-merge: the red notice failed: ${(e as Error).message}`);
      }
    }
    if (s.culpritWorkflow !== s.workflow && this.culpritDue(ciRuns)) {
      try {
        const got = await this.gh.runs(s.repo, s.culpritWorkflow);
        this.readOk(`runs ${s.culpritWorkflow}`);
        read++;
        runs.push(...got);
        const now = this.now();
        this.culpritListedAt = now;
        this.culpritOpen = got.some((r) => r.status !== 'completed' || (!this.seen(r) && now - Date.parse(r.updatedAt) <= MAX_AGE_MS));
      } catch (e) {
        this.readFailed(`runs ${s.culpritWorkflow}`, `the ${s.culpritWorkflow} runs of ${s.repo}`, e);
      }
    }
    if (!read) return;
    const now = this.now();
    const fresh = runs
      .filter((r) => r.status === 'completed' && !this.seen(r))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id);
    for (const run of fresh) {
      if (now - Date.parse(run.updatedAt) > MAX_AGE_MS) {
        this.markSeen(run);
        continue;
      }
      if (now - (this.logMissingAt.get(run.id) ?? -Infinity) < MISSING_LOG_MS) continue;
      let log: string | typeof JOB_SKIPPED | undefined;
      try {
        log = await this.gh.jobLog(s.repo, run.id);
        this.readOk(`log ${run.id}`);
        this.logMissingAt.delete(run.id);
      } catch (e) {
        // w11392: a culprit run cancelled while queued has no job log on GitHub (HTTP 404/410); after a brief grace window
        // for log upload, route it as a cancelled run with no verdict instead of retrying HTTP 404 for 48 hours.
        const isMissing = /\bHTTP (?:404|410)\b/.test((e as Error).message);
        if (run.conclusion === 'cancelled' && isMissing && now - Date.parse(run.updatedAt) >= 60_000) {
          this.readOk(`log ${run.id}`);
          this.logMissingAt.delete(run.id);
          log = '';
        } else {
          // Read again at the next look, or in an hour when the run is long over and GitHub has no such log.
          if (now - Date.parse(run.updatedAt) > MISSING_LOG_MS && isMissing) {
            this.logMissingAt.set(run.id, now);
            if (this.logMissingAt.size > KEEP_SEEN) this.logMissingAt.delete(this.logMissingAt.keys().next().value as number);
          }
          this.readFailed(`log ${run.id}`, `the ${CULPRIT_JOB} job log of run ${run.id}`, e);
          continue;
        }
      }
      // No culprit job (a run from before it, a tag) or one skipped (the post-merge checks were green): nothing to read.
      if (log === undefined || log === JOB_SKIPPED) {
        this.markSeen(run);
        continue;
      }
      // False when the reverted pull request could not be read: looked at again at the next look, until it is 48 hours old.
      const verdict = parsePostMergeVerdict(log);
      // A superseded run judged nothing (w8718): kept out of the test history, where it would replace the verdict another
      // stage's run gave at the same commit.
      if (verdict && verdict.verdict !== 'superseded') {
        try {
          this.d.onVerdict?.(s.repo, verdict);
        } catch (e) {
          console.warn(`ffu post-merge: the test history did not take run ${run.id}'s verdict: ${(e as Error).message}`);
        }
      }
      if (!(await this.route(s, run, verdict, did))) continue;
      this.markSeen(run);
      await this.save();
    }
    await this.save();
  }

  /** Tells whoever the verdict needs; false when that could not be settled yet (a pull request read failed). */
  private async route(s: FfuPostMergeSettings, run: BatchRun, v: PostMergeVerdict | undefined, did: string[]): Promise<boolean> {
    const where = run.url ? ` Run: ${run.url}` : '';
    if (!v) {
      if (run.conclusion === 'cancelled') {
        console.log(`ffu post-merge: run ${run.id} (${short(run.sha)}): ${CULPRIT_JOB} run was cancelled before printing a verdict${where}`);
        did.push(`run ${run.id}: cancelled, nobody told`);
        return true;
      }
      this.toOps(run, `its ${CULPRIT_JOB} job ran but printed no POSTMERGE_VERDICT line (it failed or timed out before it finished), so nobody knows whether main is still red.`, did);
      return true;
    }
    const what = `${v.culprit ? short(v.culprit) : 'the culprit'}${v.pr ? ` (PR #${v.pr})` : ''}`;
    switch (v.verdict) {
      case 'named':
        return this.revertNamed(s, run, v, did);
      case 'reverted':
        return this.handBack(s, run, v, did);
      case 'not reproduced':
      case 'already reverted':
      case 'would revert':
      case 'infrastructure':
        console.log(`ffu post-merge: run ${run.id}: ${v.verdict}: ${v.why}${where}`);
        did.push(`run ${run.id}: ${v.verdict}, nobody told`);
        return true;
      case 'superseded':
        console.log(`ffu post-merge: run ${run.id}: superseded by ${v.supersededBy ? `culprit run ${v.supersededBy}` : 'a newer bisect'}, whose verdict counts: ${v.why}${where}`);
        did.push(`run ${run.id}: superseded${v.supersededBy ? ` by culprit run ${v.supersededBy}` : ''}, nobody told`);
        return true;
      case 'not reverted':
        this.toOps(run, `its post-merge checks were red and the ${CULPRIT_JOB} job found ${what} but did NOT revert it: ${v.why || 'no reason given'}. Main may still be red: a person decides what to revert or fix.`, did);
        return true;
      case 'no culprit':
        this.toOps(run, `its post-merge checks were red and the ${CULPRIT_JOB} job found no merge to blame: ${v.why || 'no reason given'}. Main may still be red: a person must look.`, did);
        return true;
      default:
        this.toOps(run, `its ${CULPRIT_JOB} job printed a verdict FF Factory does not know ("${v.said}"): ${v.why || 'no reason given'}. A person must look, and server/ffuPostMerge.ts learn it.`, did);
        return true;
    }
  }

  /**
   * w7754: a named culprit (--name-only): FF Factory opens its revert as a pull request (merged on green by batchRevert.ts),
   * and the request its pull request belongs to lands the fix again; anything it cannot do goes to the ops people.
   */
  private async revertNamed(s: FfuPostMergeSettings, run: BatchRun, v: PostMergeVerdict, did: string[]): Promise<boolean> {
    const culprit = v.culprit ? short(v.culprit) : 'the culprit';
    if (!v.pr) {
      this.toOps(run, `its post-merge checks were red and the ${CULPRIT_JOB} job named ${culprit} but no pull request, so FF Factory opened no revert. Main is still red: a person reverts it.`, did);
      return true;
    }
    if (!this.d.reverts) {
      this.toOps(run, `its post-merge checks were red and the ${CULPRIT_JOB} job named PR #${v.pr} (${culprit}), but this portal opens no reverts. Main is still red: a person reverts it.`, did);
      return true;
    }
    const linked = await this.linkedTo(s, v.pr);
    if (!linked) return false;
    const body = [
      `Reverts #${v.pr}.`,
      '',
      `ffu's post-merge checks on ${BRANCH}${run.url ? ` (${run.url})` : ''} went red, and the ${CULPRIT_JOB} job's bisect named this merge, ${v.culprit ?? culprit}, as the culprit: ${cleanLine(v.why || 'the bisect blamed it', 400)}.`,
      '',
      `FF Factory opened this revert and merges it by itself once its checks pass (w7754; ff-factory docs/intake.md, "Reverting a batch culprit"). The culprit's request lands the fix again on a new pull request. Do not merge another revert of #${v.pr} beside it.`,
    ].join('\n');
    const r = await this.d.reverts.open({ repo: s.repo, pr: v.pr, body, by: `ffu's post-merge run ${run.id}`, tip: v.tip });
    // w9204: GitHub could not be read to tell a stale verdict from a new break: read again at the next look.
    if (!r.ok && r.later) {
      console.warn(`ffu post-merge: run ${run.id}: PR #${v.pr} named again; read again next look: ${r.why}`);
      return false;
    }
    if (!r.ok) {
      this.toOps(run, `its post-merge checks were red and the ${CULPRIT_JOB} job named PR #${v.pr} (${culprit}), but FF Factory did not open its revert: ${r.why}. Main may still be red: a person reverts it.`, did);
      return true;
    }
    if (r.ok && r.stale) {
      // w9204: the bisect ran on a tip from before the revert merged; that revert already handled this break.
      console.log(`ffu post-merge: run ${run.id}: PR #${v.pr} named again on tip ${short(v.tip)}, which is from before its revert PR #${r.number} merged (${short(r.stale.merge)}): already handled, nobody told.${run.url ? ` Run: ${run.url}` : ''}`);
      did.push(`run ${run.id}: PR #${v.pr} named again on tip ${short(v.tip)}, from before its revert PR #${r.number} merged; already handled, nobody told`);
      return true;
    }
    if (r.repeat) {
      did.push(`run ${run.id}: PR #${v.pr} named again; its revert PR #${r.number} is open already`);
      return true;
    }
    const mark = `ffu post-merge revert PR #${r.number} of PR #${v.pr}`;
    const text = `ffu's post-merge checks failed at ${culprit}, the merge of PR #${v.pr} (https://github.com/${s.repo}/pull/${v.pr}), and passed before it: ${v.why || 'the bisect blamed it'}.${run.url ? ` Run: ${run.url}` : ''} FF Factory opened its revert, PR #${r.number} (${r.url}), and merges it by itself once its checks pass: do not revert it yourself. Only if FF Factory tells this request it could not merge it (red, closed, conflicting, a merge GitHub refused), revert PR #${v.pr} by hand: fix PR #${r.number} so its checks pass, or close it and open your own revert (a branch from origin/${BRANCH}, \`git revert -m 1 <PR #${v.pr}'s merge commit>\`), merged on green. Once the revert is on ${BRANCH}, land the fix again: a new branch from origin/${BRANCH}, \`git revert -m 1 <the revert's merge commit>\` there to start from the original change, fix what the run's failing check shows, and open a new pull request.`;
    const told: string[] = [];
    for (const w of linked) {
      try {
        const t = this.d.orchestrators.tellPostMergeRevert(w.id, { mark, line: `${mark}: PR #${v.pr} broke ffu main's post-merge checks; FF Factory reverts it, land the fix again`, text });
        if (t) told.push(`${w.id} (${t})`);
      } catch (e) {
        console.warn(`ffu post-merge: could not tell ${w.id}: ${(e as Error).message}`);
      }
    }
    if (told.length) {
      this.d.reverts.attach?.(s.repo, v.pr, told.map((x) => x.split(' ')[0]));
      did.push(`run ${run.id}: opened revert PR #${r.number} of PR #${v.pr}, told ${told.join(', ')}`);
      return true;
    }
    const why = linked.length ? `its request${linked.length > 1 ? 's' : ''} ${linked.map((w) => `${w.id} (${w.status})`).join(', ')} cannot take it (closed without a DONE: cancelled or rejected)` : 'no request lists it and its description names none (no `Request: wNNN` line)';
    this.toOps(run, `its post-merge checks were red at PR #${v.pr} (${culprit}); FF Factory opened its revert, PR #${r.number}, and merges it on green, but ${why}. A person decides who lands the fix again.`, did);
    return true;
  }

  /** A reverted culprit: the request its pull request belongs to lands the fix again; with none, the ops people hear. */
  private async handBack(s: FfuPostMergeSettings, run: BatchRun, v: PostMergeVerdict, did: string[]): Promise<boolean> {
    const culprit = v.culprit ? short(v.culprit) : '?';
    const revert = v.revert ? short(v.revert) : '?';
    if (!v.pr) {
      this.toOps(run, `its post-merge checks were red and ${culprit} was reverted by ${revert} on ${BRANCH}, but the verdict names no pull request, so no request was told to land the fix again. A person finds who owns it.`, did);
      return true;
    }
    const linked = await this.linkedTo(s, v.pr);
    if (!linked) return false;
    const mark = `ffu post-merge run ${run.id} reverted ${culprit}`;
    const text = `ffu's post-merge checks (macOS, crosscompare) failed at ${culprit}, the merge of PR #${v.pr} (https://github.com/${s.repo}/pull/${v.pr}), and passed before it, so it was reverted on ${BRANCH} by ${revert}: ${v.why || 'the bisect blamed it'}.${run.url ? ` Run: ${run.url}` : ''} Land the fix again: a new branch from origin/${BRANCH}, \`git revert ${revert}\` there to start from the original change, fix what the run's failing check shows, and open a new pull request. The revert stays until then.`;
    const told: string[] = [];
    for (const w of linked) {
      try {
        const r = this.d.orchestrators.tellPostMergeRevert(w.id, { mark, line: `${mark}: PR #${v.pr} broke ffu main's post-merge checks and was reverted by ${revert}; land the fix again`, text });
        if (r) told.push(`${w.id} (${r})`);
      } catch (e) {
        console.warn(`ffu post-merge: could not tell ${w.id}: ${(e as Error).message}`);
      }
    }
    if (told.length) {
      did.push(`run ${run.id}: reverted PR #${v.pr}, told ${told.join(', ')}`);
      return true;
    }
    const why = linked.length ? `its request${linked.length > 1 ? 's' : ''} ${linked.map((w) => `${w.id} (${w.status})`).join(', ')} cannot take it (closed without a DONE: cancelled or rejected)` : 'no request lists it and its description names none (no `Request: wNNN` line)';
    this.toOps(run, `its post-merge checks were red and PR #${v.pr} (https://github.com/${s.repo}/pull/${v.pr}, ${culprit}) was reverted by ${revert} on ${BRANCH}, but ${why}. A person decides who lands the fix again.`, did);
    return true;
  }

  /** The requests this pull request belongs to: those listing it, else those its description names (`Request:`, `Part of:`), never the other ledger's of that number (w11746); undefined when the PR could not be read. */
  private async linkedTo(s: FfuPostMergeSettings, pr: number): Promise<WorkItem[] | undefined> {
    const found = requestsForPr(this.d.store.work.values(), s.repo, pr);
    if (found.length) return found;
    try {
      const p = await this.gh.pr(s.repo, pr);
      this.readOk(`pr ${pr}`);
      return ownLedgerIds(this.d, s.repo, p ? requestIdsIn(p.body) : []).map((id) => this.d.store.work.get(id)).filter((w): w is WorkItem => !!w && !w.mergedInto);
    } catch (e) {
      this.readFailed(`pr ${pr}`, `PR #${pr} of ${s.repo}`, e);
      return undefined;
    }
  }

  /**
   * w8162: the ops people hear at once that main is red, on the first red leg of a ci.yml run on main, while it still runs
   * and before any bisect, once per run attempt. Neither the culprit hold (.github/culprit-hold, FFU_CULPRIT_HOLD) nor a
   * green run later mutes it: it says what is red, and the culprit's verdict follows as before. A read that fails is tried
   * again at the next look.
   */
  private async redNotice(s: FfuPostMergeSettings, runs: BatchRun[], did: string[]) {
    if (!this.gh.jobs) return;
    const now = this.now();
    const noticed = (this.data.noticed ??= []);
    for (const run of runs) {
      const key = `${run.id}#${run.attempt}`;
      if (noticed.includes(key) || (run.status !== 'in_progress' && run.status !== 'completed')) continue;
      if (run.status === 'completed' && (run.conclusion === 'success' || run.conclusion === 'skipped' || now - Date.parse(run.updatedAt) > RED_NOTICE_MS)) continue;
      // w8162 review: one jobs read per change of the run (its updatedAt), not one a look.
      if (this.jobsReadAt.get(key) === run.updatedAt) continue;
      let jobs: RunJob[];
      try {
        jobs = await this.gh.jobs(s.repo, run.id);
        this.readOk(`jobs ${run.id}`);
        this.jobsReadAt.set(key, run.updatedAt);
        if (this.jobsReadAt.size > KEEP_NOTICED) this.jobsReadAt.delete(this.jobsReadAt.keys().next().value as string);
      } catch (e) {
        this.readFailed(`jobs ${run.id}`, `the jobs of run ${run.id}`, e);
        continue;
      }
      const red = jobs.filter(isCandidateRedJob).sort((a, b) => Date.parse(a.completedAt ?? '') - Date.parse(b.completedAt ?? ''));
      if (!red.length) {
        if (run.status === 'completed' && run.conclusion === 'cancelled') {
          console.log(`ffu post-merge: run ${run.id} (${short(run.sha)}): cancelled (no red-main alarm, no bisect)${run.url ? ` Run: ${run.url}` : ''}`);
          noticed.push(key);
          did.push(`run ${run.id}: cancelled, nobody told`);
          await this.save();
        }
        continue;
      }
      // w11392: while a run is still in_progress, cancelled-only legs may be a manual cancel winding down; wait until completed.
      if (run.status !== 'completed' && red.every((j) => j.conclusion === 'cancelled')) continue;
      // w10285, w11392: classify each candidate leg (real red vs manual cancel vs timeout vs machine kill) before alarming.
      const realRed: RunJob[] = [];
      const infraKills: { job: RunJob; fault: MachineFailure }[] = [];
      /** What each red job's log says failed (w11744); absent when it says nothing known. */
      const causes = new Map<RunJob, string>();
      for (const j of red) {
        let log: string | { missing: true } | undefined;
        if (j.id && this.gh.jobLogById) {
          try {
            log = await this.gh.jobLogById(s.repo, j.id);
          } catch (e) {
            this.readFailed(`jobLog ${j.id}`, `the log of job ${j.id} of run ${run.id}`, e);
          }
        }
        if (j.conclusion === 'cancelled') {
          if (isTimedOutCancelledJob(j, run, jobs, log)) realRed.push(j);
          continue;
        }
        if (isCancelArtifactFailure(j, run, log)) continue;
        const fault = classifyMachineFailure(j, log);
        if (fault) infraKills.push({ job: j, fault });
        else {
          realRed.push(j);
          const said = typeof log === 'string' ? verdictLines(log)[0] : undefined;
          if (said) causes.set(j, said);
        }
      }
      if (!realRed.length && !infraKills.length) {
        if (run.status === 'completed' && run.conclusion === 'cancelled') {
          console.log(`ffu post-merge: run ${run.id} (${short(run.sha)}): cancelled (no red-main alarm, no bisect)${run.url ? ` Run: ${run.url}` : ''}`);
          noticed.push(key);
          did.push(`run ${run.id}: cancelled, nobody told`);
          await this.save();
        }
        continue;
      }
      if (!realRed.length && infraKills.length) {
        // w10322: GitHub refuses to rerun a job while its run still goes ("already running", HTTP 403), and a leg that goes red
        // later may be a real one: look again at each change of the run, and settle it once the run has ended.
        if (run.status !== 'completed') continue;
        const rerunJobs = (this.data.rerunJobs ??= []);
        const rerunIds: number[] = [];
        let refused = false;
        for (const { job: j } of infraKills) {
          const attempt = j.runAttempt ?? run.attempt;
          if (j.id && attempt === 1 && !rerunJobs.includes(j.id) && this.gh.rerunJob) {
            // Wait until the rerun guard is on disk before asking GitHub to rerun the job (w11383).
            rerunJobs.push(j.id);
            await this.save();
            try {
              await this.gh.rerunJob(s.repo, j.id);
              rerunIds.push(j.id);
            } catch (e) {
              const idx = rerunJobs.lastIndexOf(j.id);
              if (idx >= 0) rerunJobs.splice(idx, 1);
              await this.save();
              refused = true;
              console.warn(`ffu post-merge: run ${run.id} job ${j.id}: automatic infra rerun failed: ${(e as Error).message}`);
            }
          }
        }
        // A refused rerun is tried again at the next look (the jobs are read again for it), then settled without one.
        if (refused && !rerunIds.length && now - Date.parse(run.updatedAt) <= RERUN_RETRY_MS) {
          this.jobsReadAt.delete(key);
          continue;
        }
        const summary = infraKills.map(({ job: j, fault }) => `${cleanLine(j.name, 60)} (${fault.kind}: ${cleanLine(fault.reason, 120)})`).join('; ');
        try {
          this.d.onVerdict?.(s.repo, {
            verdict: 'infrastructure',
            said: 'infrastructure',
            tip: run.sha,
            branch: BRANCH,
            culprit: null,
            pr: null,
            revert: null,
            why: cleanLine(`machine kill on ${summary}`, 400),
            supersededBy: null,
          });
        } catch (e) {
          console.warn(`ffu post-merge: could not record infra failure for run ${run.id}: ${(e as Error).message}`);
        }
        console.log(`ffu post-merge: run ${run.id} (${short(run.sha)}): infrastructure failure (${summary}); no red-main alarm, no bisect${rerunIds.length ? `, reran job ${rerunIds.join(', ')}` : ''}`);
        noticed.push(key);
        did.push(`run ${run.id}: infrastructure failure (${infraKills.map((x) => cleanLine(x.job.name, 60)).join(', ')}), no red alarm${rerunIds.length ? `, reran job ${rerunIds.join(', ')}` : ''}`);
        await this.save();
        continue;
      }
      const first = realRed[0]!;
      const at = first.completedAt ? ` at ${first.completedAt.slice(11, 16)}Z` : '';
      const legs = realRed.map((j) => cleanLine(j.name, 60)).join(', ');
      const why = realRed.map((j) => `${cleanLine(j.name, 60)}: ${causes.has(j) ? cleanLine(causes.get(j)!, 200) : 'cause not known'}`).join('; ');
      const gpuNote = await linuxGpuNote(s.repo, jobs, run.status === 'completed', this.d.linuxGpuSince);
      const people = OPS_PEOPLE.map((id) => this.d.identity.requester(id)).filter((r): r is Requester => !!r);
      const to = people.length ? people : [this.d.identity.systemPayer()];
      const text =
        `[ffu main RED] ffu ${BRANCH} is red: run ${run.id} (${short(run.sha)}) failed ${legs}, the first${at}. What its log says: ${why}. ${gpuNote ? `${gpuNote}. ` : ''}` +
        `Its culprit bisect starts in culprit.yml as soon as check (Linux), check-oracle and check-release are done (a Windows-only or crosscompare red when the run ends), and FF Factory opens the revert once it names a merge. ` +
        `Until then every merge lands on a red main.${run.url ? ` Run: ${run.url}` : ''}`;
      console.warn(`ffu post-merge: ${text}`);
      this.d.orchestrators.toPeople(to, text);
      noticed.push(key);
      this.dueFrom(run);
      did.push(`run ${run.id}: red notice to ${to.map((r) => r.userId).join(', ')}`);
      await this.save();
    }
  }

  /**
   * w8162 reviews (w8172, w8176): a culprit.yml job may be due, so its runs are worth a read. Due when ci.yml's runs could
   * not be read; culprit.yml's last list still had a run going or one not yet routed; the remembered due window
   * (data.culpritDueUntil, kept across restarts and after the red run leaves ci.yml's list) is open; or culprit.yml was
   * last listed CULPRIT_SWEEP_MS ago, so a run a person starts by hand while main is green is read within that.
   */
  private culpritDue(ciRuns: BatchRun[] | undefined) {
    const now = this.now();
    if (ciRuns) {
      const noticed = this.data.noticed ?? [];
      for (const r of ciRuns) {
        if ((r.conclusion !== 'cancelled' && noticed.includes(`${r.id}#${r.attempt}`)) || (r.status === 'completed' && (r.conclusion === 'failure' || r.conclusion === 'timed_out'))) this.dueFrom(r);
      }
    }
    return !ciRuns || this.culpritOpen || now < (this.data.culpritDueUntil ?? 0) || now - this.culpritListedAt >= CULPRIT_SWEEP_MS;
  }

  /** A red ci.yml run keeps culprit.yml due until CULPRIT_DUE_MS after it started, and CULPRIT_LATE_MS after it last moved. */
  private dueFrom(r: BatchRun) {
    const until = Math.max(Date.parse(r.createdAt) + CULPRIT_DUE_MS, Date.parse(r.updatedAt) + CULPRIT_LATE_MS);
    if (!Number.isFinite(until) || until <= (this.data.culpritDueUntil ?? 0)) return;
    this.data.culpritDueUntil = until;
    void this.save();
  }

  /** The ops people (OPS_PEOPLE, else the system payer): their orchestrators hear that a person must look. */
  private toOps(run: BatchRun, what: string, did: string[]) {
    const people = OPS_PEOPLE.map((id) => this.d.identity.requester(id)).filter((r): r is Requester => !!r);
    const to = people.length ? people : [this.d.identity.systemPayer()];
    const text = `[ffu post-merge] A person must look: ffu ${BRANCH} run ${run.id} (${short(run.sha)}): ${what}${run.url ? ` Run: ${run.url}` : ''}`;
    console.warn(`ffu post-merge: ${text}`);
    this.d.orchestrators.toPeople(to, text);
    did.push(`run ${run.id}: told ${to.map((r) => r.userId).join(', ')}`);
  }

  private seen(r: BatchRun) {
    return this.data.seen.includes(`${r.id}#${r.attempt}`);
  }

  private markSeen(r: BatchRun) {
    if (!this.seen(r)) this.data.seen.push(`${r.id}#${r.attempt}`);
  }

  private readOk(what: string) {
    const was = this.failing.get(what);
    if (was) console.log(`ffu post-merge: reads ${what} again after ${Math.round((this.now() - was.since) / 60_000)} min`);
    this.failing.delete(what);
  }

  private readFailed(what: string, label: string, e: unknown) {
    const now = this.now();
    const was = this.failing.get(what);
    if (was && now - was.logged < READ_FAIL_LOG_MS) return;
    this.failing.set(what, { since: was?.since ?? now, logged: now });
    console.warn(`ffu post-merge: cannot read ${label}: ${cleanLine((e as Error).message, 300)}`);
  }
}
