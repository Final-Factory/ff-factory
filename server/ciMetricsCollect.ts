// Automated CI run, job, step and PR collector (w10240): records every completed workflow run's jobs and steps
// (queued, started, finished, runner, computer, result, reason, PR and request) for Final-Factory/ffu and
// Final-Factory/FinalFactory into the existing test-history.db (tables ci_runs, ci_jobs, ci_steps, ci_prs).
// Plain code, no model turns, off-loop writes through testHistoryWriter.ts, conditional ETag reads via ghGet,
// and day-sliced backfill (avoiding GitHub's 1,000-result pagination cap on actions/runs).
import { openPrAdjusts, READINGS_EVERY_MS, readOpenPrReadings, type OpenPrAdjustState, type OpenPrReadings } from './openPrAdjust.ts';
import { openPrLimits, openPrNames, type OpenPrCount } from './openPrLimit.ts';
import { blamesOf, compileErrorIn, jobEnvironmentIn, joinEnvironment, joinReruns, joinStepTimeouts, rerunVerdictsIn, stepTimeoutIn, type JobEnvironment, type RerunVerdicts, type StepTimeoutEvidence } from './breakEvidence.ts';
import { classifyMachineFailure, REAL_FAILURE, tempLeakOf } from './rerunGuard.ts';
import { causeLines, tempLeakText, type TempLeak } from '../shared/ciLog.ts';
import type { Config } from './config.ts';
import type { Identity } from './identity.ts';
import type { RunOptions, RunResult } from './proc.ts';
import type { Store } from './store.ts';
import { dryRun } from './dryRun.ts';
import { budgetOf, EtagCache, GH_LOW_REMAINING, ghGet } from './ghBudget.ts';
import { ghRunner } from './githubTokens.ts';
import { requestsForPr } from './masterBatch.ts';
import { fullRunArgs, FULL_RUNS_WHERE, readMainCommits, type MainCommit } from './mergeCoverage.ts';
import { testHistorySettings } from './testHistoryCi.ts';
import {
  FFU_REPO,
  type CiJobRecord,
  type CiPrRecord,
  type CiRunReason,
  type CiRunRecord,
  type CiStepCategory,
  type CiStepRecord,
  type RecheckRelabel,
  type RunCursor,
  type TestHistory,
} from './testHistory.ts';

type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

const EVERY_MS = 5 * 60_000;
const BACKFILL_FAST_EVERY_MS = 45_000;
const INITIAL_DELAY_MS = 45_000;
const DAY_MS = 86_400_000;
/** Max job-detail API calls per repo per tick: scales with GitHub REST budget headroom while staying well below 5,000/hr. */
const LIVE_JOBS_PER_LOOK = 25;
const BACKFILL_JOBS_FAST = 120;
const BACKFILL_JOBS_MEDIUM = 40;
const BACKFILL_JOBS_LOW = 20;
const BACKFILL_FAST_REMAINING = 2000;
const BACKFILL_MEDIUM_REMAINING = 1000;
const JOB_FETCH_CONCURRENCY = 4;
/**
 * w10272: a run that completes, or is run again, after 100 newer ones is on no first page. Each look therefore also reads
 * slices of the past by creation time: the last two days about every 20 minutes, everything older in the backfill window
 * about every 10 hours. A slice is far below GitHub's 1,000 results per search.
 */
const SWEEP_SLICE_MS = 6 * 3_600_000;
const SWEEP_RECENT_SLICES = 8;
const SWEEP_RECENT_PER_LOOK = 2;
const SWEEP_OLD_PER_LOOK = 1;
/** w10868: rows per write of the one-time relabel. */
const RELABEL_BATCH = 50;
const BACKFILL_MAX_DAYS = 90;
const BACKFILL_DEFAULT_DAYS = 30;
const PR_BACKFILL_PAGES_PER_LOOK = 2;
const HARD_LOW_REMAINING = 150;
/** Red main runs whose job logs one look reads for a compile error, machine kill, reruns, or step timeout (w10304, w11419). */
const COMPILE_READS_PER_LOOK = 12;
const COMPILE_READ_DAYS = 14;
const COMPILE_READ_TRIES = 3;
/** w10994: the scoreboard looks 8 days back. */
const MAIN_LINE_DAYS = 10;
const MAIN_LINE_TRIES = 3;
/** ffu's jobs that run tests through its rerunning runner: `test (Windows)`, `check (Linux)`, `check-oracle`. */
const FFU_TEST_JOB_RE = /^(?:test|check)(?: \(|-oracle)/;

/** Choose how many backfill runs to fetch per repo in one look based on remaining GitHub REST budget. */
export function backfillBudgetFor(remaining: number | undefined): number {
  if (remaining === undefined || remaining >= BACKFILL_FAST_REMAINING) return BACKFILL_JOBS_FAST;
  if (remaining >= BACKFILL_MEDIUM_REMAINING) return BACKFILL_JOBS_MEDIUM;
  if (remaining >= GH_LOW_REMAINING) return BACKFILL_JOBS_LOW;
  return 0;
}

// ---------------------------------------------------------------- pure classification & parsing

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Seconds between two ISO timestamps, clamped >= 0, or null if either is missing/unparseable. */
export function diffSec(a: string | null | undefined, b: string | null | undefined): number | null {
  if (!a || !b) return null;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return null;
  return Math.max(0, Math.round((tb - ta) / 1000));
}

/**
 * Derive the physical computer name from a GitHub Actions runner name.
 * Examples:
 * - "ffghr-loth2400-ffu2-eecf989f" -> "loth2400"
 * - "ffghr-loth2400-2-bd3a897a" -> "loth2400"
 * - "ffu-biscuit" -> "biscuit"
 * - "ffu-lothdesktop-2" -> "lothdesktop"
 * - "ff-m3-1" -> "m3"
 * - "GitHub Actions 14" / "Hosted Agent" -> "github-hosted"
 */
export function computerOfRunner(runner: string | null | undefined): string | null {
  const r = runner?.trim();
  if (!r) return null;
  if (/^(?:github actions|hosted agent|azure pipelines)/i.test(r)) return 'github-hosted';
  const ffbox = /^ffghr-([a-z0-9]+)-/i.exec(r);
  if (ffbox) return ffbox[1]!.toLowerCase();
  const named = /^(?:ffu|ff|unity|game|runner)-([a-z0-9]+?)(?:-\d+)?$/i.exec(r);
  if (named) return named[1]!.toLowerCase();
  const plain = /^([a-z0-9]+?)(?:-\d+)?$/i.exec(r);
  if (plain) return plain[1]!.toLowerCase();
  return r.toLowerCase().slice(0, 40);
}

/** Normalize a step name into a cross-repo category for cost and speed breakdowns. */
export function stepCategoryOf(name: string): CiStepCategory {
  const s = name.toLowerCase();
  if (/inherited\.py|re-run at main/.test(s)) return 'inherited';
  if (/crosscheck|renderer golden images|world-wide sim switch|fuzz\.sh/.test(s)) return 'test';
  if (/^(?:complete job|complete runner|post run |post )/.test(s) || /keep target\/|runner health|rm -rf|clean ?up/.test(s)) return 'cleanup';
  if (/upload-artifact|hand the test results|post test-results|dump unity editor log|print test result/.test(s)) return 'upload';
  if (/actions\/cache|rust-cache|compile cache|cargo home|mark this change green|refresh the branch entry|offer the workspace to the host's cache/.test(s)) return 'cache';
  if (/actions\/checkout|host mirrors|warm workspace|restore the workspace|wait for the host git mirror|materialize git lfs/.test(s)) return 'checkout';
  if (/^(?:set up job|set up runner)/.test(s) || /toolchain|ffu-runner|empty test results|what the drive|fuzz\/cargo\.lock|sanitize branch|does this change|which ffbox|gate_select\.py|green_reuse\.py/.test(s)) return 'setup';
  if (/test build|clippy|cargo build|cargo check|'s builds|builds without|\bcompile\b|\bbuild\b/.test(s) && !/run tests|fast suite/.test(s)) return 'compile';
  if (/fast suite|activate unity and run tests|run_tests_parallel|cargo test|crosscompare|crosscheck|playmode|editmode|master batch|culprit|ui_drive|\btest\b|\btests\b/.test(s)) return 'test';
  return 'other';
}

/** Extract green_reuse's change key, and whether an earlier green's mark was found, from ffu gate step names (zero log
 *  downloads). cacheHit is 1 when it was, else null (no earlier green, or not found). w10400: actions/cache's cache-hit
 *  is `true` only on an exact key and ffu restores by prefix, so `--hit "false"` means restored too. A mark the API
 *  recovered shows only in the `mark=` step name. */
export function extractGreenReuseInfo(steps: readonly { name: string }[]): { greenKey: string | null; cacheHit: 0 | 1 | null } {
  let greenKey: string | null = null;
  let cacheHit: 0 | 1 | null = null;
  for (const s of steps) {
    if (!s.name.includes('green_reuse.py')) continue;
    const km = /--key\s+"?([0-9a-f]{12,64})"?/i.exec(s.name);
    if (km) greenKey = km[1]!.toLowerCase();
    if (/--hit\s+"?(?:true|false)"?/i.test(s.name) || /\bmark=(?:cache|api)\b/.test(s.name)) cacheHit = 1;
  }
  return { greenKey, cacheHit };
}

/** Extract a request id (wNNN) from PR body (`Request: wNNN` / `Part of: wNNN`) or branch name. */
export function extractRequestFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const tagged = /(?:^|\n)\s*(?:Request|Part of)\s*:\s*(w\d{3,6})\b/i.exec(text);
  if (tagged) return tagged[1]!.toLowerCase();
  const bare = /(?:^|[^a-z0-9])(w\d{3,6})(?:[^0-9]|$)/i.exec(text);
  return bare ? bare[1]!.toLowerCase() : null;
}

/** Workflow file basename from GitHub's `path` (e.g. ".github/workflows/ci.yml" -> "ci.yml"). */
export function workflowFileOf(workflowPath: string | null | undefined, fallbackName: string | null | undefined): string {
  const p = workflowPath?.trim();
  if (p) {
    const slash = p.lastIndexOf('/');
    return slash >= 0 ? p.slice(slash + 1) : p;
  }
  return fallbackName?.trim() || 'unknown';
}

export interface RawGhRun {
  id: number;
  runAttempt: number;
  workflow: string;
  name: string | null;
  event: string;
  branch: string | null;
  sha: string | null;
  pr: number | null;
  status: string;
  conclusion: string | null;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string | null;
  commitMessage: string | null;
  url: string | null;
}

export interface RawGhStep {
  number: number;
  name: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface RawGhJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  runnerName: string | null;
  createdAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  steps: RawGhStep[];
}

/** Classify why a CI run executed across both Final-Factory/ffu and Final-Factory/FinalFactory. */
export function classifyRunReason(
  run: Pick<RawGhRun, 'workflow' | 'event' | 'branch' | 'commitMessage'>,
  jobs: readonly Pick<CiJobRecord, 'name' | 'conclusion' | 'cacheHit'>[],
  hasPriorGreen: boolean,
): CiRunReason {
  const wf = run.workflow.toLowerCase();
  const ev = run.event.toLowerCase();
  const br = (run.branch ?? '').toLowerCase();
  if (wf === 'culprit.yml' || (ev === 'workflow_run' && wf.includes('culprit'))) return 'culprit';
  if (wf === 'master-batch.yml') return 'main-batch';
  if (ev === 'push' && /^v\d/.test(br)) return 'release';
  if (ev === 'push' && wf === 'main.yml' && (br === 'master' || br === 'pre-1.0')) return 'release';
  if ((ev === 'push' || ev === 'workflow_dispatch') && (br === 'main' || br === 'master' || br === 'pre-1.0')) {
    if (wf === 'ci.yml' || wf === 'mainhash.yml') return 'main-batch';
  }
  if (ev === 'schedule') return 'schedule';
  if (ev === 'pull_request' || ev === 'pull_request_target') {
    const greenHit = jobs.some((j) => j.cacheHit === 1);
    // Not on a "Merge branch 'main'" head commit alone (w10400): 83 of 238 such runs were the pull request's first gate.
    if (greenHit || hasPriorGreen) return 'recheck';
    return 'pr-gate';
  }
  return 'other';
}

/** Convert raw GitHub run + jobs into a normalized CiRunRecord ready for test-history.db. */
export function buildCiRunRecord(
  repo: string,
  raw: RawGhRun,
  rawJobs: readonly RawGhJob[],
  opts: { pr: number | null; request: string | null; hasPriorGreen: boolean },
): CiRunRecord {
  let runGreenKey: string | null = null;
  const jobs: CiJobRecord[] = rawJobs.map((j) => {
    const steps: CiStepRecord[] = j.steps.map((s) => ({
      stepNum: s.number,
      name: s.name.slice(0, 300),
      category: stepCategoryOf(s.name),
      conclusion: s.conclusion,
      startedAt: s.startedAt,
      completedAt: s.completedAt,
      runS: diffSec(s.startedAt, s.completedAt),
    }));
    const green = extractGreenReuseInfo(j.steps);
    if (green.greenKey && !runGreenKey) runGreenKey = green.greenKey;
    const ranOnRunner = !!j.runnerName && j.conclusion !== 'skipped';
    return {
      jobId: j.id,
      name: j.name.slice(0, 200),
      status: j.status,
      conclusion: j.conclusion,
      runner: j.runnerName,
      computer: computerOfRunner(j.runnerName),
      createdAt: j.createdAt,
      startedAt: j.startedAt,
      completedAt: j.completedAt,
      queueS: ranOnRunner ? diffSec(j.createdAt, j.startedAt) : null,
      runS: ranOnRunner ? diffSec(j.startedAt, j.completedAt) : 0,
      cacheHit: green.cacheHit,
      steps,
    };
  });

  const startedJobs = jobs.filter((j) => j.runner && j.conclusion !== 'skipped' && j.queueS !== null);
  const queueS = startedJobs.length
    ? Math.min(...startedJobs.map((j) => j.queueS!))
    : diffSec(raw.createdAt, raw.startedAt);
  const completedTimes = jobs.map((j) => j.completedAt).filter((t): t is string => !!t).sort();
  const completedAt = completedTimes.at(-1) ?? raw.updatedAt;
  const startedTimes = jobs.map((j) => j.startedAt).filter((t): t is string => !!t).sort();
  const startedAt = startedTimes[0] ?? raw.startedAt;
  const runS = diffSec(startedAt, completedAt);
  const runnerS = jobs.reduce((sum, j) => sum + (j.runS ?? 0), 0);
  const reason = classifyRunReason(raw, jobs, opts.hasPriorGreen);

  return {
    repo,
    runId: raw.id,
    attempt: raw.runAttempt,
    workflow: raw.workflow,
    name: raw.name,
    event: raw.event,
    reason,
    branch: raw.branch,
    sha: raw.sha,
    pr: opts.pr,
    request: opts.request,
    status: raw.status,
    conclusion: raw.conclusion,
    createdAt: raw.createdAt,
    startedAt,
    completedAt,
    queueS,
    runS,
    runnerS,
    greenKey: runGreenKey,
    url: raw.url,
    jobs,
  };
}

// ---------------------------------------------------------------- GitHub REST adapter

export interface CiMetricsGh {
  /**
   * Completed workflow runs for a repo, newest first, each at its latest attempt; optional `created` filter ("2026-12-20", or a
   * "from..to" range) and head `branch`. `uncached`: the answer is too rarely asked for to keep.
   */
  runs(repo: string, opts: { page: number; created?: string; branch?: string; uncached?: boolean }): Promise<RawGhRun[]>;
  /** One earlier attempt of a run that was run again. */
  attempt?(repo: string, runId: number, attempt: number): Promise<RawGhRun | undefined>;
  /** All jobs (and steps) for one run attempt. */
  jobs(repo: string, runId: number, attempt: number): Promise<RawGhJob[]>;
  /** Pull requests sorted by updated_at desc. */
  prs(repo: string, page: number): Promise<CiPrRecord[]>;
  /** The open pull requests, drafts included, 100 a page (w11690), each with the requests it names (w11769). */
  openPrs?(repo: string, page: number): Promise<{ number: number; names: string[] }[]>;
  /** Fetch a single pull request by number (for on-demand merge-time refresh). */
  pr?(repo: string, pr: number): Promise<CiPrRecord | undefined>;
  /** Commits reachable from `head`, newest first, 100 a page. */
  commits?(repo: string, head: string, page: number): Promise<MainCommit[]>;
  /** One job's log text; undefined when GitHub no longer has it. */
  jobLog?(repo: string, jobId: number): Promise<string | undefined>;
}

const said = (r: RunResult) => (r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n')[0]!.slice(0, 200);

export function parseGhCommits(body: unknown): MainCommit[] {
  const out: MainCommit[] = [];
  for (const item of Array.isArray(body) ? body : []) {
    const c = obj(item);
    const at = obj(obj(c?.commit)?.committer)?.date;
    if (typeof c?.sha !== 'string' || typeof at !== 'string') continue;
    const parents = (Array.isArray(c.parents) ? c.parents : []).map((p) => obj(p)?.sha).filter((s): s is string => typeof s === 'string');
    out.push({ sha: c.sha, parents, at });
  }
  return out;
}

export function parseGhRuns(body: unknown): RawGhRun[] {
  const j = obj(body);
  const list = Array.isArray(j?.workflow_runs) ? j.workflow_runs : [];
  const out: RawGhRun[] = [];
  for (const item of list) {
    const r = obj(item);
    if (!r || typeof r.id !== 'number') continue;
    const prs = Array.isArray(r.pull_requests) ? r.pull_requests.map(obj).map((p) => p?.number).filter((n): n is number => typeof n === 'number') : [];
    const headCommit = obj(r.head_commit);
    out.push({
      id: r.id,
      runAttempt: typeof r.run_attempt === 'number' && r.run_attempt > 0 ? r.run_attempt : 1,
      workflow: workflowFileOf(str(r.path), str(r.name)),
      name: str(r.name),
      event: str(r.event) ?? 'unknown',
      branch: str(r.head_branch),
      sha: str(r.head_sha),
      pr: prs[0] ?? null,
      status: str(r.status) ?? 'unknown',
      conclusion: str(r.conclusion),
      createdAt: str(r.created_at) ?? new Date().toISOString(),
      startedAt: str(r.run_started_at),
      updatedAt: str(r.updated_at),
      commitMessage: str(headCommit?.message)?.slice(0, 200) ?? null,
      url: str(r.html_url),
    });
  }
  return out;
}

export function parseGhJobs(body: unknown): RawGhJob[] {
  const j = obj(body);
  const list = Array.isArray(j?.jobs) ? j.jobs : [];
  const out: RawGhJob[] = [];
  for (const item of list) {
    const job = obj(item);
    if (!job || typeof job.id !== 'number') continue;
    const rawSteps = Array.isArray(job.steps) ? job.steps : [];
    const steps: RawGhStep[] = [];
    for (const sItem of rawSteps) {
      const s = obj(sItem);
      if (!s || typeof s.number !== 'number' || typeof s.name !== 'string') continue;
      steps.push({
        number: s.number,
        name: s.name,
        conclusion: str(s.conclusion),
        startedAt: str(s.started_at),
        completedAt: str(s.completed_at),
      });
    }
    out.push({
      id: job.id,
      name: str(job.name) ?? `job-${job.id}`,
      status: str(job.status) ?? 'unknown',
      conclusion: str(job.conclusion),
      runnerName: str(job.runner_name),
      createdAt: str(job.created_at),
      startedAt: str(job.started_at),
      completedAt: str(job.completed_at),
      steps,
    });
  }
  return out;
}

export function parseGhPrs(repo: string, body: unknown): CiPrRecord[] {
  const list = Array.isArray(body) ? body : [];
  const out: CiPrRecord[] = [];
  for (const item of list) {
    const p = obj(item);
    if (!p || typeof p.number !== 'number') continue;
    const head = obj(p.head);
    const base = obj(p.base);
    const user = obj(p.user);
    const mergedAt = str(p.merged_at);
    const branch = str(head?.ref);
    const title = str(p.title)?.slice(0, 200) ?? null;
    const bodyText = typeof p.body === 'string' ? p.body : '';
    const request = extractRequestFromText(bodyText) ?? extractRequestFromText(branch) ?? extractRequestFromText(title);
    out.push({
      repo,
      pr: p.number,
      title,
      branch,
      base: str(base?.ref),
      headSha: str(head?.sha),
      mergeSha: str(p.merge_commit_sha),
      request,
      author: str(user?.login),
      state: mergedAt ? 'merged' : (str(p.state) ?? 'open'),
      createdAt: str(p.created_at) ?? new Date().toISOString(),
      mergedAt,
      closedAt: str(p.closed_at),
      updatedAt: str(p.updated_at) ?? str(p.created_at) ?? new Date().toISOString(),
      blames: JSON.stringify(blamesOf(title, bodyText, branch)),
    });
  }
  return out;
}

export function ghCiMetrics(runnerFor: (what: string) => Runner, who?: () => string | undefined): CiMetricsGh {
  const get = async (what: string, p: string, timeoutMs = 30_000, cache?: EtagCache): Promise<unknown> => {
    const opts: RunOptions = { timeoutMs, env: { ...process.env, GH_PROMPT_DISABLED: '1' } };
    const r = await ghGet(runnerFor(what), p, opts, who?.(), cache);
    if (r.code !== 0) throw new Error(`gh api ${p}: ${said(r)}`);
    return JSON.parse(r.stdout) as unknown;
  };
  return {
    runs: async (repo, { page, created, branch, uncached }) => {
      const q = `repos/${repo}/actions/runs?status=completed&per_page=100&page=${page}${created ? `&created=${encodeURIComponent(created)}` : ''}${branch ? `&branch=${encodeURIComponent(branch)}` : ''}`;
      return parseGhRuns(await get(`CI runs of ${repo}`, q, undefined, uncached ? new EtagCache() : undefined));
    },
    attempt: async (repo, runId, attempt) => {
      const q = `repos/${repo}/actions/runs/${runId}/attempts/${attempt}`;
      return parseGhRuns({ workflow_runs: [await get(`CI runs of ${repo}`, q)] })[0];
    },
    jobs: async (repo, runId, attempt) => {
      const all: RawGhJob[] = [];
      for (let page = 1; page <= 5; page++) {
        const q = `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`;
        const got = parseGhJobs(await get(`CI jobs of ${repo} run ${runId}`, q));
        all.push(...got);
        if (got.length < 100) break;
      }
      return all;
    },
    prs: async (repo, page) => {
      const q = `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`;
      return parseGhPrs(repo, await get(`PRs of ${repo}`, q));
    },
    openPrs: async (repo, page) => {
      const got = await get(`open PRs of ${repo}`, `repos/${repo}/pulls?state=open&per_page=100&page=${page}`);
      if (!Array.isArray(got)) throw new Error(`open PRs of ${repo}: not a list`);
      return got.map((p: { number?: unknown; title?: unknown; body?: unknown; head?: { ref?: unknown } }) => ({ number: Number(p.number), names: openPrNames({ title: p.title, body: p.body, branch: p.head?.ref }) }));
    },
    pr: async (repo, pr) => {
      const q = `repos/${repo}/pulls/${pr}`;
      return parseGhPrs(repo, [await get(`PR #${pr} of ${repo}`, q)])[0];
    },
    commits: async (repo, head, page) => {
      const q = `repos/${repo}/commits?sha=${head}&per_page=100&page=${page}`;
      return parseGhCommits(await get(`commits of ${repo}`, q, undefined, new EtagCache()));
    },
    jobLog: async (repo, jobId) => {
      const run = runnerFor(`the log of job ${jobId} of ${repo}`);
      const logs = `repos/${repo}/actions/jobs/${jobId}/logs`;
      const opts: RunOptions = { timeoutMs: 120_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } };
      // gh 2.102 refuses a log with terminal colours unless asked; an older gh knows no such flag (masterBatch.ts jobLogById).
      let r = await run('gh', ['api', '--allow-escape-sequences', logs], opts);
      if (r.code !== 0 && /unknown flag/i.test(r.stderr)) r = await run('gh', ['api', logs], opts);
      if (r.code === 0) return r.stdout;
      if (/\b(?:404|410)\b|BlobNotFound|Not Found/i.test(r.stderr)) return undefined;
      throw new Error(`gh api ${logs}: ${said(r)}`);
    },
  };
}

// ---------------------------------------------------------------- the collector

export interface CiMetricsCollectorDeps {
  cfg: Pick<Config, 'dataDir' | 'testHistory' | 'placement'>;
  history: TestHistory;
  store?: Pick<Store, 'work'>;
  identity?: Pick<Identity, 'systemPayer'>;
  gh?: CiMetricsGh;
  now?: () => number;
  log?: (line: string) => void;
  /** Override backfill depth in days (default: max(testHistory.backfillDays, 30), capped at 90). */
  backfillDays?: number;
}

function dayMinus(isoDay: string, days: number): string {
  const t = Date.parse(`${isoDay}T00:00:00Z`);
  return new Date(t - days * DAY_MS).toISOString().slice(0, 10);
}

/** More open pull requests than this many pages hold are over any limit already. */
const OPEN_PR_PAGES = 10;
const openPrMeta = (repo: string) => `open_prs:${repo.toLowerCase()}`;
const readingsMeta = (repo: string) => `open_pr_readings:${repo.toLowerCase()}`;
const adjustMeta = (repo: string) => `open_pr_adjust:${repo.toLowerCase()}`;

export class CiMetricsCollector {
  private timer?: NodeJS.Timeout;
  private startTimer?: NodeJS.Timeout;
  private backfillTimer?: NodeJS.Timeout;
  private closed = false;
  private busy = false;
  private lastError = '';
  /** Failed reads of a red main run's logs, by repo#run#attempt. */
  private readonly logTries = new Map<string, number>();
  /** Failed reads of main's commits, by repo#head. */
  private readonly lineTries = new Map<string, number>();
  private readonly d: CiMetricsCollectorDeps;
  private readonly gh: CiMetricsGh;

  constructor(d: CiMetricsCollectorDeps) {
    this.d = d;
    this.gh =
      d.gh ??
      ghCiMetrics(
        (what) => ghRunner(d.identity?.systemPayer().userId, what) as Runner,
        () => d.identity?.systemPayer().userId,
      );
  }

  start() {
    if (dryRun()) return this;
    this.closed = false;
    this.timer = setInterval(() => void this.look(), EVERY_MS);
    this.timer.unref?.();
    this.startTimer = setTimeout(() => void this.look(), INITIAL_DELAY_MS);
    this.startTimer.unref?.();
    return this;
  }

  close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.backfillTimer) clearTimeout(this.backfillTimer);
  }

  /** Fetch one PR live from GitHub and upsert into `ci_prs` (used when `comparePr` or `ci_mark` needs a fresh `merged_at`). */
  async fetchPr(repo: string, pr: number): Promise<CiPrRecord | undefined> {
    if (!this.gh.pr) return undefined;
    try {
      const rec = await this.gh.pr(repo, pr);
      if (!rec) return undefined;
      const enriched = this.enrichPrRequests(repo, [rec]);
      await this.d.history.addCiPrsApart(enriched);
      return enriched[0];
    } catch {
      return undefined;
    }
  }

  /**
   * w11690: counts the open pull requests of each repository with a limit on them (placement.openPrLimit): a call or two per
   * repository a look, kept across a restart. A failed read keeps the last count, whose age says so.
   */
  private async countOpenPrs() {
    if (!this.gh.openPrs) return;
    for (const { repo } of openPrLimits(this.d.cfg.placement?.openPrLimit).values()) {
      try {
        const prs: { number: number; names: string[] }[] = [];
        for (let page = 1; page <= OPEN_PR_PAGES; page++) {
          const got = await this.gh.openPrs(repo, page);
          prs.push(...got);
          if (got.length < 100) break;
        }
        const numbers = prs.map((p) => p.number);
        const names = [...new Set(prs.flatMap((p) => p.names))].sort();
        const count: OpenPrCount = { at: new Date((this.d.now ?? Date.now)()).toISOString(), open: new Set(numbers).size, newest: Math.max(0, ...numbers), names };
        await this.d.history.idle();
        this.d.history.setMeta(openPrMeta(repo), JSON.stringify(count));
      } catch (e) {
        this.d.log?.(`open pull request limit: could not count ${repo}'s: ${(e as Error).message}`);
      }
    }
  }

  /**
   * w11769: reads what a limit adjusts itself by, from the test history database alone, once this look has read the
   * repository's pull requests and runs. A look that failed leaves the last readings, whose age says so.
   */
  private async takeOpenPrReadings(repos: readonly string[]) {
    const limits = openPrLimits(this.d.cfg.placement?.openPrLimit);
    const read = new Set(repos.map((r) => r.toLowerCase()));
    for (const key of openPrAdjusts(this.d.cfg.placement?.openPrAdjust).keys()) {
      const repo = limits.get(key)?.repo;
      if (!repo || !read.has(key)) continue;
      const now = (this.d.now ?? Date.now)();
      const last = Date.parse(this.openPrReadings(repo)?.at ?? '');
      if (now >= last && now - last < READINGS_EVERY_MS) continue;
      try {
        const r = await readOpenPrReadings(this.d.history, repo, now, (id) => this.d.store?.work.get(id)?.firstStartAt);
        await this.d.history.idle();
        this.d.history.setMeta(readingsMeta(repo), JSON.stringify(r));
      } catch (e) {
        this.d.log?.(`open pull request limit: could not take ${repo}'s merge readings: ${(e as Error).message}`);
      }
    }
  }

  private metaJson<T>(key: string): T | undefined {
    try {
      return (JSON.parse(this.d.history.meta(key) ?? 'null') as T | null) ?? undefined;
    } catch {
      return undefined;
    }
  }

  openPrReadings(repo: string): OpenPrReadings | undefined {
    const r = this.metaJson<OpenPrReadings>(readingsMeta(repo));
    return r && Number.isFinite(Date.parse(r.at)) && [r.merged, r.breaks, r.mergedDay].every(Number.isFinite) && (r.waitMin === null || Number.isFinite(r.waitMin)) ? r : undefined;
  }

  openPrAdjustState(repo: string): OpenPrAdjustState | undefined {
    const s = this.metaJson<OpenPrAdjustState>(adjustMeta(repo));
    return s && Number.isInteger(s.value) && Number.isFinite(Date.parse(s.at)) && typeof s.under === 'string' && Array.isArray(s.moves) ? s : undefined;
  }

  /** Kept once the writer thread is idle; the minute look that calls this goes on with the state it holds. */
  async saveOpenPrAdjustState(repo: string, state: OpenPrAdjustState): Promise<void> {
    const kept = JSON.stringify(state);
    try {
      await this.d.history.idle();
      this.d.history.setMeta(adjustMeta(repo), kept);
    } catch (e) {
      this.d.log?.(`open pull request limit of ${repo}: its state could not be kept for a restart: ${(e as Error).message}`);
    }
  }

  /** The last count of a repository's open pull requests, whatever its age (w11690); 'off' with test history off, when none is taken. */
  openPrs(repo: string): OpenPrCount | 'off' | undefined {
    if (!testHistorySettings(this.d.cfg).enabled) return 'off';
    try {
      const c = JSON.parse(this.d.history.meta(openPrMeta(repo)) ?? 'null') as OpenPrCount | null;
      return c && Number.isFinite(Date.parse(c.at)) && Number.isInteger(c.open) && Number.isInteger(c.newest) && (c.names === undefined || Array.isArray(c.names)) ? c : undefined;
    } catch {
      return undefined;
    }
  }

  /** One collection pass: recent PRs, live completed runs, and bounded day-sliced backfill per repo. */
  async look(): Promise<{ runs: number; jobs: number; steps: number; prs: number } | undefined> {
    const s = testHistorySettings(this.d.cfg);
    if (!s.enabled || this.busy) return undefined;
    this.busy = true;
    const now = (this.d.now ?? Date.now)();
    const totals = { runs: 0, jobs: 0, steps: 0, prs: 0 };
    try {
      const who = this.d.identity?.systemPayer().userId;
      const b = budgetOf(who, now);
      if (b && b.remaining < HARD_LOW_REMAINING) {
        this.d.log?.(`ci metrics: skipped look (GitHub REST remaining ${b.remaining} < ${HARD_LOW_REMAINING})`);
        return totals;
      }
      await this.countOpenPrs();
      const backfillLimit = backfillBudgetFor(b?.remaining);
      const backfillDays = Math.min(BACKFILL_MAX_DAYS, Math.max(1, this.d.backfillDays ?? Math.max(s.backfillDays, BACKFILL_DEFAULT_DAYS)));
      // Final-Factory/ffu first, then Final-Factory/FinalFactory with the same code.
      const repos = [...new Set([...(s.ffuRepo ? [s.ffuRepo] : []), s.repo].filter(Boolean))];
      for (const repo of repos) {
        const curBudget = budgetOf(who, (this.d.now ?? Date.now)());
        const repoBackfill = backfillBudgetFor(curBudget?.remaining ?? b?.remaining);
        const r = await this.collectRepo(repo, now, backfillDays, Math.min(backfillLimit, repoBackfill), who);
        totals.runs += r.runs;
        totals.jobs += r.jobs;
        totals.steps += r.steps;
        totals.prs += r.prs;
      }
      await this.takeOpenPrReadings(repos);
      if (totals.runs || totals.prs) {
        this.d.log?.(`ci metrics: recorded ${totals.runs} runs (${totals.jobs} jobs, ${totals.steps} steps), ${totals.prs} PRs`);
      }
      // While backfill is still catching up and GitHub REST budget is plentiful, run again in 45s instead of waiting 5 min.
      const afterBudget = budgetOf(who, (this.d.now ?? Date.now)());
      const needsBackfill = repos.some((repo) => !this.d.history.meta(`ci_metrics_backfill_done:${repo}`));
      if (!this.closed && this.timer && needsBackfill && totals.runs > 0 && (!afterBudget || afterBudget.remaining >= BACKFILL_FAST_REMAINING)) {
        if (this.backfillTimer) clearTimeout(this.backfillTimer);
        this.backfillTimer = setTimeout(() => void this.look(), BACKFILL_FAST_EVERY_MS);
        this.backfillTimer.unref?.();
      }
      if (s.ffuRepo) await this.relabelRechecksOnce(s.ffuRepo);
      this.lastError = '';
      return totals;
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== this.lastError) this.d.log?.(`ci metrics: read failed: ${msg}`);
      this.lastError = msg;
      return totals;
    } finally {
      this.busy = false;
    }
  }

  /** w10868, once per database: the rechecks stored under the rule from before w10400, relabelled a small batch at a time so other writes go in between. */
  private async relabelRechecksOnce(repo: string) {
    const h = this.d.history;
    const done = `ci_rechecks_relabelled:${repo}`;
    if (h.meta(done)) return;
    const perDay: Record<string, number> = {};
    const undecided: string[] = [];
    let after: RunCursor | null = { runId: 0, attempt: 0 };
    while (after && !this.closed) {
      const r: RecheckRelabel = await h.relabelRechecksApart(repo, after, RELABEL_BATCH);
      for (const [day, n] of Object.entries(r.changed)) perDay[day] = (perDay[day] ?? 0) + n;
      undecided.push(...r.undecided.map((u) => `${u.runId}#${u.attempt} (${u.why})`));
      after = r.next;
    }
    if (after) return;
    await h.idle();
    h.setMeta(done, new Date((this.d.now ?? Date.now)()).toISOString());
    const days = Object.entries(perDay).sort(([a], [b]) => a.localeCompare(b));
    const total = days.reduce((n, [, k]) => n + k, 0);
    this.d.log?.(`ci metrics: relabelled ${total} recheck runs of ${repo} as pr-gate (w10868)${total ? `: ${days.map(([d, n]) => `${d} ${n}`).join(', ')}` : ''}`);
    if (undecided.length) this.d.log?.(`ci metrics: ${undecided.length} recheck runs of ${repo} left as they are (w10868): ${undecided.join(', ')}`);
  }

  private async collectRepo(
    repo: string,
    now: number,
    backfillDays: number,
    backfillLimit: number,
    who: string | undefined,
  ): Promise<{ runs: number; jobs: number; steps: number; prs: number }> {
    const h = this.d.history;
    let prsRecorded = 0;
    const cutoffIso = new Date(now - backfillDays * DAY_MS).toISOString();
    const allowBackfill = backfillLimit > 0;

    // 1. Live PR sync (page 1, ETag-cached) + incremental PR backfill
    const livePrs = await this.gh.prs(repo, 1);
    const enrichedLivePrs = this.enrichPrRequests(repo, livePrs);
    if (enrichedLivePrs.length) prsRecorded += await h.addCiPrsApart(enrichedLivePrs);

    // w10304: pull requests recorded before `blames` was kept are read once more.
    if (allowBackfill && !h.meta(`ci_metrics_pr_blames:${repo}`)) {
      await h.idle();
      h.setMeta(`ci_metrics_pr_backfill_done:${repo}`, '');
      h.setMeta(`ci_metrics_pr_backfill_page:${repo}`, '2');
      h.setMeta(`ci_metrics_pr_blames:${repo}`, new Date(now).toISOString());
    }
    if (allowBackfill && !h.meta(`ci_metrics_pr_backfill_done:${repo}`)) {
      let prPage = Number(h.meta(`ci_metrics_pr_backfill_page:${repo}`) ?? '2') || 2;
      for (let i = 0; i < PR_BACKFILL_PAGES_PER_LOOK; i++) {
        const pagePrs = await this.gh.prs(repo, prPage);
        if (!pagePrs.length) {
          await h.idle();
          h.setMeta(`ci_metrics_pr_backfill_done:${repo}`, new Date(now).toISOString());
          break;
        }
        prsRecorded += await h.addCiPrsApart(this.enrichPrRequests(repo, pagePrs));
        const oldest = pagePrs.at(-1)!.updatedAt;
        prPage++;
        await h.idle();
        if (oldest < cutoffIso || pagePrs.length < 100) {
          h.setMeta(`ci_metrics_pr_backfill_done:${repo}`, new Date(now).toISOString());
          break;
        }
        h.setMeta(`ci_metrics_pr_backfill_page:${repo}`, String(prPage));
      }
    }

    // 2. Live completed runs (page 1, ETag-cached). The trunk's own page first: GitHub lists by creation time, so on a busy day a
    // main batch of two hours is past the newest 100 runs of the repository before it completes (w10822).
    const pending: RawGhRun[] = [];
    const isNew = (id: number, attempt: number) => !h.hasCiRun(repo, id, attempt) && !pending.some((p) => p.id === id && p.runAttempt === attempt);
    /** Progress marks, saved only once the runs they pass are written: a restart in between lost those runs for good (w10272). */
    const marks = new Map<string, string>();
    const trunkRuns = await this.gh.runs(repo, { page: 1, branch: repo === FFU_REPO ? 'main' : 'master' });
    const liveRuns = await this.gh.runs(repo, { page: 1 });
    for (const r of [...trunkRuns, ...liveRuns]) {
      if (r.status !== 'completed') continue;
      if (!isNew(r.id, r.runAttempt)) continue;
      pending.push(r);
      if (pending.length >= LIVE_JOBS_PER_LOOK) break;
    }
    if (allowBackfill) {
      const slices = Math.ceil((backfillDays * DAY_MS) / SWEEP_SLICE_MS);
      const recent = Math.min(SWEEP_RECENT_SLICES, slices);
      await this.sweep(repo, now, 'recent', { from: 0, to: recent - 1, count: SWEEP_RECENT_PER_LOOK }, pending, isNew, marks);
      if (h.meta(`ci_metrics_backfill_done:${repo}`) && slices > recent)
        await this.sweep(repo, now, 'old', { from: slices, to: recent, count: SWEEP_OLD_PER_LOOK }, pending, isNew, marks);
    }

    // 3. Day-sliced backfill (avoids GitHub's 1,000-result pagination cap on actions/runs)
    let backfillBudget = backfillLimit;
    if (backfillBudget > 0 && !h.meta(`ci_metrics_backfill_done:${repo}`)) {
      const today = new Date(now).toISOString().slice(0, 10);
      const minDay = dayMinus(today, backfillDays);
      let day = h.meta(`ci_metrics_backfill_day:${repo}`) ?? today;
      let emptyStreak = Number(h.meta(`ci_metrics_backfill_empty:${repo}`) ?? '0') || 0;
      let daysChecked = 0;

      while (backfillBudget > 0 && day >= minDay && daysChecked < 3) {
        daysChecked++;
        let dayComplete = true;
        let sawAny = false;
        for (let page = 1; page <= 10; page++) {
          const list = await this.gh.runs(repo, { page, created: day });
          if (!list.length) break;
          sawAny = true;
          for (const r of list) {
            if (r.status !== 'completed') continue;
            if (!isNew(r.id, r.runAttempt)) continue;
            if (backfillBudget <= 0) {
              dayComplete = false;
              break;
            }
            pending.push(r);
            backfillBudget--;
          }
          if (!dayComplete || list.length < 100) break;
        }
        if (!dayComplete) break;
        emptyStreak = sawAny ? 0 : emptyStreak + 1;
        day = dayMinus(day, 1);
        marks.set(`ci_metrics_backfill_day:${repo}`, day);
        marks.set(`ci_metrics_backfill_empty:${repo}`, String(emptyStreak));
        if (day < minDay || emptyStreak >= 3) {
          marks.set(`ci_metrics_backfill_done:${repo}`, new Date(now).toISOString());
          break;
        }
      }
    }

    // 4. Fetch jobs/steps for pending runs in small parallel chunks (oldest first so green_key recheck detection sees prior green runs first)
    pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const built: CiRunRecord[] = [];
    const seenGreen = new Set<string>();
    for (let i = 0; i < pending.length; i += JOB_FETCH_CONCURRENCY) {
      const b = budgetOf(who, (this.d.now ?? Date.now)());
      if (b && b.remaining < GH_LOW_REMAINING && built.length > 0) break;
      const chunk = pending.slice(i, i + JOB_FETCH_CONCURRENCY);
      const jobLists = await Promise.all(chunk.map((raw) => this.gh.jobs(repo, raw.id, raw.runAttempt)));
      for (let j = 0; j < chunk.length; j++) {
        const raw = chunk[j]!;
        const rawJobs = jobLists[j]!;
        const matched = raw.pr ? undefined : h.findCiPr(repo, raw.sha, raw.branch);
        const pr = raw.pr ?? matched?.pr ?? null;
        const storeReqs = pr && this.d.store ? requestsForPr(this.d.store.work.values(), repo, pr) : [];
        const request = storeReqs[0]?.id ?? matched?.request ?? extractRequestFromText(raw.branch);
        const greenKey = rawJobs.map((job) => extractGreenReuseInfo(job.steps).greenKey).find((k): k is string => !!k) ?? null;
        const priorKey = pr && greenKey ? `${pr}:${greenKey}` : null;
        const hasPriorGreen =
          !!(priorKey && seenGreen.has(priorKey)) ||
          !!(pr && greenKey && h.hasPriorGreenKey(repo, pr, greenKey, raw.createdAt));
        const rec = buildCiRunRecord(repo, raw, rawJobs, { pr, request, hasPriorGreen });
        built.push(rec);
        if (priorKey && rec.conclusion === 'success') seenGreen.add(priorKey);
      }
    }

    const written = built.length ? await h.addCiRunsApart(built) : { runs: 0, jobs: 0, steps: 0 };
    if (built.length === pending.length && marks.size) {
      await h.idle();
      for (const [k, v] of marks) h.setMeta(k, v);
    }
    await this.readMainLine(repo, now, who);
    await this.readCompileErrors(repo, now, who);
    return { ...written, prs: prsRecorded };
  }

  /**
   * w10272: read the next slices of the past into `pending`: every completed run not recorded yet, and the earlier attempts of
   * one that was run again (GitHub lists only a run's latest). `from` and `to` count slices back from now; the
   * place reached is kept across restarts, and a slice with more than one look may fetch is read again by the next.
   */
  private async sweep(
    repo: string,
    now: number,
    name: 'recent' | 'old',
    range: { from: number; to: number; count: number },
    pending: RawGhRun[],
    isNew: (id: number, attempt: number) => boolean,
    marks: Map<string, string>,
  ) {
    const key = `ci_metrics_sweep_${name}:${repo}`;
    const step = range.from < range.to ? 1 : -1;
    const lo = Math.min(range.from, range.to);
    const hi = Math.max(range.from, range.to);
    const saved = this.d.history.meta(key);
    let at = saved === undefined || saved === '' ? range.from : Number(saved);
    for (let n = 0; n < range.count; n++) {
      if (!(at >= lo && at <= hi)) at = range.from;
      const start = (Math.floor(now / SWEEP_SLICE_MS) - at) * SWEEP_SLICE_MS;
      const iso = (t: number) => `${new Date(t).toISOString().slice(0, 19)}Z`;
      const created = `${iso(start)}..${iso(start + SWEEP_SLICE_MS - 1000)}`;
      for (let page = 1; page <= 10; page++) {
        const list = await this.gh.runs(repo, { page, created, uncached: name === 'old' });
        for (const r of list) {
          if (r.status !== 'completed') continue;
          for (let attempt = 1; attempt <= r.runAttempt; attempt++) {
            if (!isNew(r.id, attempt)) continue;
            if (pending.length >= LIVE_JOBS_PER_LOOK) return;
            const run = attempt === r.runAttempt ? r : await this.earlierAttempt(repo, r.id, attempt);
            if (run?.status === 'completed') pending.push(run);
          }
        }
        if (list.length < 100) break;
      }
      at += step;
      marks.set(key, String(at));
    }
  }

  /** An attempt GitHub will not give is left to the next pass, so that it cannot hold up the other runs. */
  private async earlierAttempt(repo: string, runId: number, attempt: number): Promise<RawGhRun | undefined> {
    try {
      return await this.gh.attempt?.(repo, runId, attempt);
    } catch (e) {
      this.d.log?.(`ci metrics: could not read attempt ${attempt} of run ${runId}: ${(e as Error).message}`);
      return undefined;
    }
  }

  /**
   * w10994: main's commits up to the head of each finished full run, so the scoreboard can tell which merges it held. GitHub
   * is asked only when such a run is new (about 12 a day in ffu, a page or two each); the first look reads the last days once.
   */
  private async readMainLine(repo: string, now: number, who: string | undefined) {
    const commits = this.gh.commits?.bind(this.gh);
    if (!commits) return;
    const h = this.d.history;
    const kept = (sha: string) => h.all('SELECT 1 FROM ci_main_commits WHERE repo = ? AND sha = ?', repo, sha).length > 0;
    const since = new Date(now - MAIN_LINE_DAYS * DAY_MS).toISOString();
    // The newest first: its line holds the older heads.
    const heads = h.all(`SELECT DISTINCT r.sha FROM ci_runs r WHERE ${FULL_RUNS_WHERE} ORDER BY r.created_at DESC`, ...fullRunArgs(repo, since));
    for (const { sha } of heads) {
      const head = String(sha);
      const key = `${repo}#${head}`;
      if (kept(head) || (this.lineTries.get(key) ?? 0) >= MAIN_LINE_TRIES) continue;
      const b = budgetOf(who, (this.d.now ?? Date.now)());
      if (this.closed || (b && b.remaining < GH_LOW_REMAINING)) return;
      try {
        const got = await readMainCommits(head, since, (page) => commits(repo, head, page), kept);
        await h.addMainCommitsApart(repo, got.commits);
        if (!got.complete) this.d.log?.(`ci metrics: the commits of ${repo} before ${got.commits.at(-1)?.at} were not read: too many`);
        // An answer without the head itself would be asked for again at every look.
        if (!got.commits.some((c) => c.sha === head)) this.lineTries.set(key, MAIN_LINE_TRIES);
      } catch (e) {
        this.lineTries.set(key, (this.lineTries.get(key) ?? 0) + 1);
        this.d.log?.(`ci metrics: could not read the commits of ${repo} up to ${head.slice(0, 9)}: ${(e as Error).message}`);
        return;
      }
    }
  }

  /**
   * w10304, w10546, w10822: whether a red main batch failed to compile, died to a machine/OOM kill, or failed a test that then
   * passed alone is only in its jobs' logs
   * (ffu builds inside its test steps, and OOM kills happen before/outside culprit verdicts), so each is read once, one at
   * a time. A log that cannot be read is tried again on later looks, then counted as saying nothing.
   */
  private async readCompileErrors(repo: string, now: number, who: string | undefined) {
    const jobLog = this.gh.jobLog?.bind(this.gh);
    if (!jobLog) return;
    const h = this.d.history;
    const since = new Date(now - COMPILE_READ_DAYS * DAY_MS).toISOString();
    for (const run of h.unreadRedMainRuns(repo, since, COMPILE_READS_PER_LOOK)) {
      const b = budgetOf(who, (this.d.now ?? Date.now)());
      if (this.closed || (b && b.remaining < GH_LOW_REMAINING)) return;
      const key = `${repo}#${run.runId}#${run.attempt}`;
      let error: string | null = null;
      let machineKill: string | null = null;
      let stepTimeout: StepTimeoutEvidence | null = null;
      let leak: TempLeak | undefined;
      let sawRealFailure = false;
      let sawOtherJobRealFailure = false;
      const reruns: RerunVerdicts[] = [];
      const envs: { env: JobEnvironment; excused?: boolean; green?: boolean }[] = [];
      const unread = new Set(run.jobs);
      try {
        for (const id of run.jobs) {
          const log = (await jobLog(repo, id)) ?? '';
          if (log.trim()) unread.delete(id);
          if (!error) error = compileErrorIn(causeLines(log).join('\n'));
          // A compile error decides the run's cause, but not whether a test that failed beside it was a flake that blocked nothing (w11782).
          if (error && repo !== FFU_REPO) break;
          reruns.push(rerunVerdictsIn(log));
          if (error) continue;
          leak ??= tempLeakOf(log);
          const env = jobEnvironmentIn(log);
          const mf = classifyMachineFailure({ conclusion: 'failure' }, log);
          envs.push({ env, excused: !!mf && !REAL_FAILURE.test(log) });
          const st = stepTimeoutIn(log);
          if (env.only) {
            // w11629: the graphics card failed these tests, so they are no real failure beside another job's machine kill.
            if (st) stepTimeout = stepTimeout ? joinStepTimeouts(stepTimeout, st) : st;
          } else if (st) {
            stepTimeout = stepTimeout ? joinStepTimeouts(stepTimeout, st) : st;
            if (st.failedBeforeLimit) sawRealFailure = true;
          } else if (REAL_FAILURE.test(log)) {
            sawRealFailure = true;
            sawOtherJobRealFailure = true;
          }
          if (!machineKill && mf && !env.only) machineKill = `${mf.kind}: ${mf.reason}`;
        }
        // w10822: on main a test that passes alone does not fail its job, so its verdict is in a green job's log.
        const green = repo === FFU_REPO ? run.greenJobs.filter((j) => FFU_TEST_JOB_RE.test(j.name)) : [];
        const marked = envs.some((e) => e.env.reason);
        if (marked) for (const j of green) unread.add(j.id);
        for (const j of green) {
          const log = (await jobLog(repo, j.id)) ?? '';
          reruns.push(rerunVerdictsIn(log));
          if (!log.trim()) continue;
          unread.delete(j.id);
          envs.push({ env: jobEnvironmentIn(log), green: true });
        }
      } catch (e) {
        const tries = (this.logTries.get(key) ?? 0) + 1;
        this.logTries.set(key, tries);
        if (tries < COMPILE_READ_TRIES) continue;
        this.d.log?.(`ci metrics: gave up on the logs of run ${run.runId} of ${repo}: ${(e as Error).message}`);
      }
      this.logTries.delete(key);
      if (stepTimeout && sawOtherJobRealFailure) stepTimeout = { ...stepTimeout, failedBeforeLimit: true };
      await h.noteCompileErrorApart(repo, run.runId, run.attempt, error ?? '');
      await h.noteMachineKillApart(repo, run.runId, run.attempt, !error && !sawRealFailure && machineKill ? machineKill : '');
      await h.noteStepTimeoutApart(repo, run.runId, run.attempt, !error && stepTimeout ? JSON.stringify(stepTimeout) : '');
      await h.noteTempLeakApart(repo, run.runId, run.attempt, !error && leak ? tempLeakText(leak) : '');
      const environment = error ? null : joinEnvironment(envs, [...unread]);
      await h.noteEnvironmentApart(repo, run.runId, run.attempt, environment ? JSON.stringify(environment) : '');
      const joined = joinReruns(reruns);
      // ffu's are noted even when empty: that tells unreadRedMainRuns they were read beside a compile error too (w11782).
      await h.noteRerunsApart(repo, run.runId, run.attempt, repo === FFU_REPO || joined.failed.length || Object.keys(joined.passed).length ? JSON.stringify(joined) : '');
    }
  }

  private enrichPrRequests(repo: string, prs: readonly CiPrRecord[]): CiPrRecord[] {
    if (!this.d.store) return [...prs];
    return prs.map((p) => {
      if (p.request) return p;
      const reqs = requestsForPr(this.d.store!.work.values(), repo, p.pr);
      return reqs.length ? { ...p, request: reqs[0]!.id } : p;
    });
  }
}

export { FFU_REPO };
