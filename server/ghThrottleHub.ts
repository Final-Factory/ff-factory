// w9813: the portal's one GitHub throttle (shared/ghThrottle.ts) for every gh command on a GitHub account, the portal's and the
// workers', and the cached run history workers read instead of fanning out (docs/github-throttle.md).
//
// - throttledRun: the portal's own gh calls (server/githubTokens.ts runner) take a lease first, in the merge lane for a merge,
//   else the portal lane (bulk for a big list), and give it back with what GitHub answered. A read or a merge GitHub refused
//   for a rate limit is made again once the wait is over (a refused merge did not happen, so a second try is safe).
// - ghRpc: what a machine's daemon forwards for its workers' gh shim and ff-pr (machine/ghThrottleClient.ts): gh_permit,
//   gh_done, and gh_runs / gh_jobs, the run history read here once, page by page in the bulk lane, and kept: a list for
//   RUNS_TTL_MS, a finished run's jobs for good. Six workers asking for FinalFactory's last 400 runs make one read.
import type { RunOptions, RunResult } from './proc.ts';
import { GITHUB_ORG } from '../shared/githubRequirements.ts';
import { classifyGh, GhThrottle, isGhLane, outcomeOf, throttleLine, type GhBucket, type GhCall, type GhLane, type GhOutcome } from '../shared/ghThrottle.ts';

type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

let hub = new GhThrottle();
export const ghThrottle = () => hub;
/** For tests: a fresh throttle (with its own limits). */
export const resetGhThrottle = (t = new GhThrottle()) => {
  hub = t;
  runsCache.clear();
  jobsCache.clear();
};

export interface ThrottleClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}
const realClock: ThrottleClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref?.()) };

/** The longest a portal call waits for its lease before it runs anyway (outside a refusal's wait): merges longer. */
export const PORTAL_MAX_WAIT_MS: Record<GhLane, number> = { merge: 10 * 60_000, portal: 2 * 60_000, worker: 2 * 60_000, bulk: 10 * 60_000 };
/** Tries of a read or a merge GitHub refused for a rate limit. */
export const PORTAL_TRIES = 3;
/** A portal call that waited this long for its lease is logged with who it was (the 15-minute line has only counts). */
export const LONG_WAIT_MS = 60_000;
let waitLog: (line: string) => void = (l) => console.log(l);
/** For tests: where the long-wait lines go. */
export const setThrottleWaitLog = (f: (line: string) => void) => {
  waitLog = f;
};

/** The lane a portal call takes: a merge is a merge, a big list is bulk, every other read of the portal's goes ahead of the workers'. */
export function portalLane(c: GhCall): GhLane {
  return c.lane === 'merge' ? 'merge' : c.lane === 'bulk' ? 'bulk' : 'portal';
}

/**
 * Run one gh command of the portal's on `account` through the throttle. `exec` runs it; `who` names it for the wait count.
 * The answer is gh's; while GitHub's refusal wait holds past the call's patience, a refusal in GitHub's own words, so the
 * callers pause as they do for GitHub's (blockerWatch).
 */
export async function throttledRun(account: string, args: readonly string[], who: string, exec: () => Promise<RunResult>, o: { lane?: GhLane; clock?: ThrottleClock; tries?: number } = {}): Promise<RunResult> {
  const c = classifyGh(args);
  if (c.free) return exec();
  const lane = o.lane ?? portalLane(c);
  const clock = o.clock ?? realClock;
  const tries = c.read || lane === 'merge' ? (o.tries ?? PORTAL_TRIES) : 1;
  let last: RunResult | undefined;
  for (let i = 0; i < tries; i++) {
    const start = clock.now();
    let lease: string | undefined;
    for (;;) {
      const g = hub.acquire(account, lane, c.cost, clock.now(), `portal: ${who}`, c.bucket);
      if (g.waitMs === undefined) {
        lease = g.lease;
        break;
      }
      const cooling = hub.load(account, clock.now()).coolMs > 0;
      if (clock.now() - start + g.waitMs > PORTAL_MAX_WAIT_MS[lane]) {
        if (cooling) return last ?? { code: 1, stdout: '', stderr: `gh: API rate limit exceeded (held by FF Factory's GitHub throttle, w9813): ${g.why}\n` };
        break;
      }
      await clock.sleep(g.waitMs);
    }
    const waited = clock.now() - start;
    if (waited >= LONG_WAIT_MS) waitLog(`github throttle (w9813): ${who} waited ${Math.round(waited / 1000)} s in the ${lane} lane of ${account}${lease ? '' : ', then ran past its patience'}`);
    // A long command (a download, a watch) gives its slot back as it starts; what GitHub answers is still noted.
    if (lease && c.long) {
      hub.release(account, lease, undefined, clock.now());
      lease = undefined;
    }
    const r = await exec();
    const out = outcomeOf(r.code, r.stderr, r.stdout.slice(0, 4000));
    if (lease) hub.release(account, lease, out, clock.now());
    else hub.note(account, out, clock.now(), lane);
    last = r;
    if (out.kind !== 'limited') return r;
  }
  return last!;
}

// ---------------------------------------------------------------- the workers' calls, through their daemon

/** What a session's daemon asks for it (machine/ghThrottleClient.ts). `fp` is the token's fingerprint (server/vault.ts fingerprintOf), never the token. */
export interface GhRpcDeps {
  /** The account a token fingerprint is on (its GitHub login once probed). */
  accountOf: (fingerprint: string) => string;
  /** A runner for the run history reads, on the token of the person the session works for. */
  runner: (what: string) => Runner;
  /** w10758: why this merge by hand must not run now (server/groupedRecheck.ts mergeRefusal); undefined lets it run. */
  mergeRefusal?: (q: { repo?: string; pr?: number; head?: string; graphql?: boolean }) => string | undefined;
  now?: () => number;
}

export const GH_RPC_METHODS = ['gh_permit', 'gh_done', 'gh_merge', 'gh_runs', 'gh_jobs'] as const;
export type GhRpcMethod = (typeof GH_RPC_METHODS)[number];
export const isGhRpcMethod = (m: string): m is GhRpcMethod => (GH_RPC_METHODS as readonly string[]).includes(m);

const str = (x: unknown, max = 200) => (typeof x === 'string' && x.length <= max ? x : undefined);

/** One call a daemon forwarded for session `session`; the answer is JSON text (the rpc_result's text). */
export async function ghRpc(method: GhRpcMethod, session: string, args: Record<string, unknown>, d: GhRpcDeps): Promise<string> {
  const now = d.now ?? Date.now;
  if (method === 'gh_permit') {
    const fp = str(args.fp, 64);
    if (!fp || !/^[0-9a-f]{6,64}$/.test(fp)) throw new Error('gh_permit: fp, the token fingerprint, is required');
    // A worker's own reads never take the portal's lane; a merge (ff-pr merge, gh pr merge) keeps the merge lane.
    const asked = isGhLane(args.lane) ? args.lane : 'worker';
    const lane: GhLane = asked === 'portal' ? 'worker' : asked;
    const cost = Math.max(0, Math.min(Number(args.cost) || 1, 50));
    const bucket = args.bucket === 'code_search' || args.bucket === 'search' ? (args.bucket as GhBucket) : undefined;
    const account = d.accountOf(fp);
    const g = hub.acquire(account, lane, cost, now(), session, bucket);
    return JSON.stringify(g.waitMs === undefined ? { lease: g.lease, account } : { waitMs: g.waitMs, why: g.why, account });
  }
  if (method === 'gh_done') {
    const account = str(args.account);
    const lease = str(args.lease, 40);
    if (!account || !lease) throw new Error('gh_done: account and lease are required');
    const o = args.outcome as Partial<GhOutcome> | undefined;
    const outcome: GhOutcome | undefined =
      o && (o.kind === 'ok' || o.kind === 'limited' || o.kind === 'error')
        ? {
            kind: o.kind,
            ...(Number.isFinite(o.retryAfterS) ? { retryAfterS: Math.min(Number(o.retryAfterS), 3600) } : {}),
            ...(Number.isFinite(o.remaining) ? { remaining: Number(o.remaining) } : {}),
            ...(Number.isFinite(o.resetS) ? { resetS: Number(o.resetS) } : {}),
            ...(typeof o.resource === 'string' ? { resource: o.resource.slice(0, 40) } : {}),
          }
        : undefined;
    hub.release(account, lease, outcome, now());
    return '{}';
  }
  if (method === 'gh_merge') {
    const pr = Number(args.pr);
    const refuse = d.mergeRefusal?.({ repo: str(args.repo, 140), ...(Number.isInteger(pr) && pr > 0 ? { pr } : {}), head: str(args.head, 64), graphql: args.graphql === true });
    if (refuse) console.log(`pair merge block (w10758): refused session ${session}'s merge of ${str(args.repo, 140) ?? 'a pull request'}${pr ? `#${pr}` : ''}`);
    return JSON.stringify(refuse ? { refuse } : {});
  }
  const repo = str(args.repo, 140);
  if (!repo || !new RegExp(`^${GITHUB_ORG}/[\\w.-]+$`, 'i').test(repo)) throw new Error(`${method}: repo must be ${GITHUB_ORG}/<name>`);
  if (method === 'gh_runs') return JSON.stringify(await runsOf(repo, runsQuery(args), d.runner('w9813 run history (ff-runs)'), now, args.fresh === true));
  const ids = Array.isArray(args.runs) ? args.runs.filter((x): x is number => Number.isInteger(x) && x > 0).slice(0, JOBS_MAX_RUNS) : [];
  if (!ids.length) throw new Error('gh_jobs: runs, a list of run ids, is required');
  return JSON.stringify(await jobsOf(repo, ids, d.runner('w9813 job history (ff-runs --jobs)')));
}

// ---------------------------------------------------------------- run history, read once and kept

export interface RunsQuery {
  workflow?: string;
  branch?: string;
  event?: string;
  status?: string;
  headSha?: string;
  created?: string;
  limit: number;
}

/** The most runs one read gives (GitHub's runs list stops at 1,000 for a filtered list). */
export const RUNS_MAX = 1000;
/** How long a list is kept: CI waits read their own PR's runs; history readers can take a few minutes' age. */
export const RUNS_TTL_MS = 5 * 60_000;
export const JOBS_MAX_RUNS = 200;

const q = (x: unknown) => (typeof x === 'string' && /^[\w.:<>=*/@ -]{1,120}$/.test(x) ? x : undefined);

export function runsQuery(a: Record<string, unknown>): RunsQuery {
  return {
    ...(q(a.workflow) ? { workflow: q(a.workflow) } : {}),
    ...(q(a.branch) ? { branch: q(a.branch) } : {}),
    ...(q(a.event) ? { event: q(a.event) } : {}),
    ...(q(a.status) ? { status: q(a.status) } : {}),
    ...(typeof a.headSha === 'string' && /^[0-9a-f]{7,40}$/.test(a.headSha) ? { headSha: a.headSha } : {}),
    ...(q(a.created) ? { created: q(a.created) } : {}),
    limit: Math.max(1, Math.min(Number(a.limit) || 100, RUNS_MAX)),
  };
}

/** The fields of a run ff-runs gives (a run's whole answer is about 6 KB; these are about 400 bytes). */
export interface RunRow {
  id: number;
  name: string;
  workflow_id: number;
  path: string;
  head_branch: string;
  head_sha: string;
  event: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  run_started_at: string;
  created_at: string;
  updated_at: string;
  display_title: string;
  html_url: string;
}

const row = (r: Record<string, unknown>): RunRow => ({
  id: r.id as number,
  name: r.name as string,
  workflow_id: r.workflow_id as number,
  path: r.path as string,
  head_branch: r.head_branch as string,
  head_sha: r.head_sha as string,
  event: r.event as string,
  status: r.status as string,
  conclusion: (r.conclusion as string | null) ?? null,
  run_attempt: r.run_attempt as number,
  run_started_at: r.run_started_at as string,
  created_at: r.created_at as string,
  updated_at: r.updated_at as string,
  display_title: String(r.display_title ?? '').slice(0, 200),
  html_url: r.html_url as string,
});

const runsCache = new Map<string, { at: number; limit: number; runs: Promise<RunRow[]> }>();

/** The runs path for one page of a query. */
export function runsPath(repo: string, x: RunsQuery, page: number): string {
  const p = new URLSearchParams({ per_page: '100', page: String(page) });
  if (x.branch) p.set('branch', x.branch);
  if (x.event) p.set('event', x.event);
  if (x.status) p.set('status', x.status);
  if (x.headSha) p.set('head_sha', x.headSha);
  if (x.created) p.set('created', x.created);
  const base = x.workflow ? `repos/${repo}/actions/workflows/${encodeURIComponent(x.workflow)}/runs` : `repos/${repo}/actions/runs`;
  return `${base}?${p.toString()}`;
}

/** A query's runs: from the cache while it is fresh (or being read), else read now, one page after another. */
export function runsOf(repo: string, x: RunsQuery, run: Runner, now: () => number = Date.now, fresh = false): Promise<{ runs: RunRow[]; cachedAt: number }> {
  const key = `${repo.toLowerCase()} ${JSON.stringify({ ...x, limit: undefined })}`;
  const hit = runsCache.get(key);
  // A cached read of as many runs or more serves a smaller limit too (and so does one that found fewer than it asked for: that is all there are).
  if (hit && !fresh && now() - hit.at < RUNS_TTL_MS && hit.limit >= x.limit) return hit.runs.then((runs) => ({ runs: runs.slice(0, x.limit), cachedAt: hit.at }));
  return readNow();
  async function readNow() {
    const at = now();
    const p = (async () => {
      const out: RunRow[] = [];
      for (let page = 1; out.length < x.limit && page <= Math.ceil(RUNS_MAX / 100); page++) {
        const r = await run('gh', ['api', runsPath(repo, x, page)], { timeoutMs: 60_000 });
        if (r.code !== 0) throw new Error(`reading ${repo}'s runs failed: ${(r.stderr || r.stdout).trim().split('\n')[0].slice(0, 200)}`);
        const runs = ((JSON.parse(r.stdout) as { workflow_runs?: Record<string, unknown>[] }).workflow_runs ?? []).map(row);
        out.push(...runs);
        if (runs.length < 100) break;
      }
      return out.slice(0, x.limit);
    })();
    const entry = { at, runs: p, limit: x.limit };
    runsCache.set(key, entry);
    while (runsCache.size > 200) runsCache.delete(runsCache.keys().next().value!);
    p.catch(() => runsCache.get(key) === entry && runsCache.delete(key));
    return { runs: await p, cachedAt: at };
  }
}

export interface JobRow {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  runner_name: string | null;
  labels: string[];
  steps?: { name: string; conclusion: string | null; number: number; started_at: string | null; completed_at: string | null }[];
}

/** A finished run's jobs never change: kept by run id (a run still going is read again each time). */
const jobsCache = new Map<string, JobRow[]>();

export async function jobsOf(repo: string, ids: readonly number[], run: Runner): Promise<{ jobs: Record<string, JobRow[]>; read: number; cached: number }> {
  const jobs: Record<string, JobRow[]> = {};
  let read = 0;
  let cached = 0;
  // One run after another, never in parallel: the throttle's bulk lane paces them.
  for (const id of ids) {
    const key = `${repo.toLowerCase()}#${id}`;
    const hit = jobsCache.get(key);
    if (hit) {
      jobs[id] = hit;
      cached++;
      continue;
    }
    const rows: JobRow[] = [];
    for (let page = 1; page <= 5; page++) {
      const r = await run('gh', ['api', `repos/${repo}/actions/runs/${id}/jobs?per_page=100&page=${page}`], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(`reading the jobs of ${repo} run ${id} failed: ${(r.stderr || r.stdout).trim().split('\n')[0].slice(0, 200)}`);
      const page_ = ((JSON.parse(r.stdout) as { jobs?: Record<string, unknown>[] }).jobs ?? []).map(
        (j): JobRow => ({
          id: j.id as number,
          run_id: j.run_id as number,
          name: j.name as string,
          status: j.status as string,
          conclusion: (j.conclusion as string | null) ?? null,
          started_at: (j.started_at as string | null) ?? null,
          completed_at: (j.completed_at as string | null) ?? null,
          runner_name: (j.runner_name as string | null) ?? null,
          labels: (j.labels as string[]) ?? [],
          steps: ((j.steps as Record<string, unknown>[]) ?? []).map((s) => ({ name: s.name as string, conclusion: (s.conclusion as string | null) ?? null, number: s.number as number, started_at: (s.started_at as string | null) ?? null, completed_at: (s.completed_at as string | null) ?? null })),
        }),
      );
      rows.push(...page_);
      read++;
      if (page_.length < 100) break;
    }
    jobs[id] = rows;
    if (rows.length && rows.every((j) => j.status === 'completed')) {
      jobsCache.set(key, rows);
      while (jobsCache.size > 20_000) jobsCache.delete(jobsCache.keys().next().value!);
    }
  }
  return { jobs, read, cached };
}

// ---------------------------------------------------------------- the log line

/** How often the lanes' counts are logged, beside w3758's "github calls" line. */
export const THROTTLE_LOG_MS = 15 * 60_000;

export function startThrottleLog(log: (line: string) => void = console.log): () => void {
  const t = setInterval(() => {
    const line = throttleLine(hub.takeStats());
    if (line) log(`github throttle, last 15 min (w9813): ${line}`);
  }, THROTTLE_LOG_MS);
  t.unref?.();
  return () => clearInterval(t);
}
