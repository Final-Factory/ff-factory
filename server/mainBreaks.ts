// Main-line breaks (w10240, reworked in w10304): which breaks a repo's main had in a window, who made each, and what each cost.
//
// A break is a test that went red on main and stayed red until a batch ran it green, not a red batch: a batch can carry
// several breaks and a break lasts over several batches. So the unit here is an episode: one test (or a compile error, or a
// run that failed with no test named) from the first red run of its workflow to the run that shows it repaired. Episodes that
// begin in the same run are one break unless a merged fix blames different pull requests for them.
import type { MainBreakCause, MainBreakSummary } from '../shared/ciMetrics.ts';
import { isNonBlockingFlake, readBlames, readEnvironment, readReruns, readStepTimeout, type EnvironmentEvidence, type PrBlames, type RerunVerdicts, type StepTimeoutEvidence } from './breakEvidence.ts';
import { isFfu, LINUX_GPU_JOB, linuxGpuOf, type JobSeen } from './linuxGpuRun.ts';
import { MAIN_MOVED, type ReadRows, type Row, type TestHistory } from './testHistory.ts';

const HOUR_MS = 3_600_000;
/** How far past the window a repairing run is looked for. */
const LOOKAHEAD_MS = 12 * HOUR_MS;
/** How far before the window a break still red in it may have begun. */
const LOOKBACK_MS = 72 * HOUR_MS;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const CULPRIT_PR_RE = /PR #(\d+)/;
/** How far around a red batch the same test's other failures tell whether it was already unreliable. */
const FLAKY_HISTORY_MS = 14 * 24 * HOUR_MS;

/** Classify a main-line break incident into w10154's 4 classes. */
export function classifyBreakCause(opts: {
  verdict?: string | null;
  failedTests: readonly { name: string; label: string | null }[];
  failedSteps: readonly { category: string; name: string }[];
  jobConclusions: readonly string[];
  culpritPrGateRanTest: boolean | null;
  culpritPrHadGreenGate: boolean;
  culpritPrGateStale: boolean;
  /** A job log of the red run shows a compile error (ci_runs.compile_error). */
  compileError?: boolean;
  /** The red run compiled on another OS than the one its compile error is on (w11782). */
  compilesElsewhere?: boolean;
  /** A job log of the red run shows a machine/OOM kill with no real test/compile failure (ci_runs.machine_kill), or every red run failed only because of its graphics card (ci_runs.environment, w11629). */
  machineKill?: boolean;
  /** A job log of the red run shows a step/suite time-limit hit with no real failure before the limit and no repeated cut-off hang (ci_runs.step_timeout, w11419). */
  stepTimeout?: boolean;
  /** The red run's own runner ran a failing test again alone and it failed again (ci_runs.reruns). */
  failedAlone?: boolean;
  /** The tests left files behind and ffu's temp leak check failed the job for it (ci_runs.temp_leak, w11744): a failure of the code. */
  tempLeak?: boolean;
}): MainBreakCause {
  // w10304: main that does not compile is two merges that do not fit together, whatever else the run or its verdict says:
  // a gate builds everything, so no choice of tests could have missed it.
  // w11782: unless it compiled on the other OS: then a gate that builds on one OS only let it through.
  if (opts.compileError) return opts.compilesElsewhere ? 'other-os' : 'merge-clash';
  const v = (opts.verdict ?? '').toLowerCase();
  // 0. Explicit infrastructure / machine-kill / step-timeout verdict or log evidence (w10285, w10546, w11419)
  if (v === 'infrastructure' || v === 'machine failure') return 'infrastructure';
  if (opts.machineKill && opts.failedTests.length === 0) return 'infrastructure';
  if (opts.stepTimeout && opts.failedTests.length === 0) return 'timed-out';
  // 1. Flaky: culprit job couldn't reproduce it, or every failing test was labelled fp
  // A test that failed again alone where it was red is no flake because it passes on the culprit job's runner (w11155).
  if (v === 'not reproduced' && !opts.failedAlone) {
    const infraOnly = opts.failedTests.length === 0 && (opts.jobConclusions.includes('timed_out') || opts.failedSteps.some((s) => s.category === 'setup' || s.category === 'checkout' || s.category === 'cache'));
    return infraOnly ? 'infrastructure' : 'flaky';
  }
  if (opts.failedTests.length > 0 && opts.failedTests.every((t) => t.label === 'fp')) return 'flaky';

  // 2. Infrastructure: no test failures and failed in setup/checkout/cache/upload/cleanup or timed_out/cancelled
  const hasCompileFail = opts.failedSteps.some((s) => s.category === 'compile');
  const hasTestFail = opts.failedTests.length > 0 || !!opts.tempLeak || opts.failedSteps.some((s) => s.category === 'test');
  if (!hasTestFail && !hasCompileFail) return 'infrastructure';
  if (opts.failedTests.length === 0 && !opts.tempLeak && !hasCompileFail && opts.jobConclusions.some((c) => c === 'timed_out' || c === 'cancelled')) return 'infrastructure';

  // A failed build step with no test to name is main not compiling, as compileError is: no gate's choice of tests missed it (w11155).
  if (hasCompileFail && opts.failedTests.length === 0 && !opts.jobConclusions.includes('timed_out')) return 'merge-clash';

  // 3. Merge clash: culprit PR had a green gate against an older base and broke compile or a test that WAS in its gate
  if (opts.culpritPrHadGreenGate && (hasCompileFail || opts.culpritPrGateRanTest === true || opts.culpritPrGateStale)) {
    if (hasCompileFail || opts.culpritPrGateRanTest === true) return 'merge-clash';
  }

  // 4. Gate did not run the test: main-only checks (.ffs, ui_drive, check-oracle, crosscompare, PlayMode) or gate skipped the test
  if (opts.culpritPrGateRanTest === false) return 'gate-missed';
  if (opts.failedTests.some((t) => /\.ffs|ui_drive|crosscompare|oracle|playmode/i.test(t.name))) return 'gate-missed';
  if (opts.culpritPrGateStale && opts.culpritPrHadGreenGate) return 'merge-clash';
  return 'gate-missed';
}

interface MainRunRow {
  runId: number;
  attempt: number;
  workflow: string;
  reason: string;
  sha: string | null;
  conclusion: string | null;
  createdAt: string;
  completedAt: string | null;
  runnerS: number;
  compileError: string | null;
  machineKill: string | null;
  reruns: RerunVerdicts | null;
  stepTimeout: StepTimeoutEvidence | null;
  /** What the temp leak check found left behind, when it failed a job (w11744). */
  tempLeak: string | null;
  environment: EnvironmentEvidence | null;
  /** w11824: cancelled main-batch run that already had at least one failed or timed-out job. */
  hasRedJob: boolean;
}

interface FailedTest {
  name: string;
  label: string | null;
  reason: string;
  /** How many tests the leg it failed on ran. */
  legTests: number;
  /** On how many legs of the run it failed. */
  legsFailed: number;
}

/** What a red run says is wrong. */
interface RedSigns {
  tests: Map<string, FailedTest>;
  /** Tests whose failure the runner said was flaky and blocked nothing (w11782): not in `tests`, and not why the run is red. */
  flakes: Map<string, FailedTest>;
  compile: boolean;
  /** Failed with neither a test nor a compile error to name: keyed by cause-kind and failed step name so consecutive identical runs collapse (w11419). */
  other: string | null;
  /** Failed here only because of the machine's graphics card (w11629), or as a flake that blocked nothing (w11782): says neither that the test is broken nor that it is repaired. */
  unjudged: ReadonlySet<string>;
}

/** One thing that went red (a test's name, or COMPILE / OTHER) and the red runs that showed it. */
interface Episode {
  key: string;
  reds: MainRunRow[];
  /** The last failure of the test. */
  last: FailedTest | null;
  /** How many legs of that size the red run had. */
  legs: number;
  /** w11800: red only on ffu's Linux graphics card job when that job last ran: a run without it says nothing of it. */
  linuxGpuOnly: boolean;
  fixed: MainRunRow | null;
  /** The batch of the same workflow before the first red one: what broke it merged after that batch began. */
  before: MainRunRow | null;
}

interface Break {
  episodes: Episode[];
  pr: number | null;
  /** `pr` is only the merge at the head of the first red batch: it joins batches and finds a gate, and is never shown as the culprit. */
  headOnly: boolean;
  verdict: string | null;
}

const COMPILE = '\0compile';
const isOtherKey = (key: string) => key.startsWith('\0timeout:') || key.startsWith('\0infra:') || key.startsWith('\0other:');

/** True when two consecutive red runs cut off the same test program or test name (a likely hang, not a slow suite; w11419). */
function hasConsecutiveCutOffOverlap(runs: readonly MainRunRow[]): boolean {
  for (let i = 1; i < runs.length; i++) {
    const prev = runs[i - 1]!.stepTimeout;
    const cur = runs[i]!.stepTimeout;
    if (!prev || !cur) continue;
    if (prev.cutOffPrograms.some((p) => cur.cutOffPrograms.includes(p))) return true;
    if (prev.cutOffTests.some((t) => cur.cutOffTests.includes(t))) return true;
  }
  return false;
}

const isRed = (r: MainRunRow) =>
  r.conclusion === 'failure' || r.conclusion === 'timed_out' || (r.conclusion === 'cancelled' && r.hasRedJob);
/** The OS a leg ran on: ffu names its legs `<job>-<OS>` (`gate-linux-Linux`). Null: the leg does not say. */
const osOf = (mode: unknown) => /-(Windows|Linux|macOS)$/.exec(String(mode ?? ''))?.[1] ?? null;
const isBinary = (e: Episode) => e.key.endsWith('::(binary)');
/** `ffu-client/ui_drive::j_toggles` -> `j_toggles`, the form a pull request writes. */
const shortName = (name: string) => name.split('::').at(-1)!;
/**
 * Legs of one kind run about the same number of tests on every machine (ffu's window tests about 200, its suite about 8,700),
 * and one cut short runs fewer. Results name no leg, so size tells them apart.
 */
const legsLike = (legs: readonly number[], tests: number) => legs.filter((n) => n >= tests * 0.8 && n <= tests * 5).length;

/** Whether a later red run that does not list the episode shows it repaired: it must have run what was red. */
function repairedIn(e: Episode, signs: RedSigns, legs: readonly number[]): boolean {
  if (isOtherKey(e.key)) return !signs.compile;
  if (e.key === COMPILE) return legs.length > 0 || signs.tests.size > 0;
  return !!e.last && e.legs > 0 && legsLike(legs, e.last.legTests) >= e.legs;
}

/** What the runs say of ffu's Linux graphics card job, `check (Linux)`, which a run leaves out while its computer is offline (w11800). */
interface LinuxGpuRuns {
  /** The run is known to have no result of the job. */
  skipped: (r: MainRunRow) => boolean;
  /** `key` was red in `r` on that job and on no other. */
  onlyThere: (r: MainRunRow, key: string) => boolean;
}

/** The episodes of one workflow's concluded runs, oldest run first. */
function episodesOf(runs: readonly MainRunRow[], signsOf: (r: MainRunRow) => RedSigns, legsOf: (r: MainRunRow) => readonly number[], gpu: LinuxGpuRuns): Episode[] {
  const all: Episode[] = [];
  const open = new Map<string, Episode>();
  let before: MainRunRow | null = null;
  /** The last run before this one with a result of the Linux graphics card job: what broke it may have merged since. */
  let beforeGpu: MainRunRow | null = null;
  for (const run of runs) {
    const skipped = gpu.skipped(run);
    if (!isRed(run)) {
      for (const [key, e] of open) {
        if (skipped && e.linuxGpuOnly) continue;
        e.fixed = run;
        open.delete(key);
      }
      before = run;
      if (!skipped) beforeGpu = run;
      continue;
    }
    const signs = signsOf(run);
    const legs = legsOf(run);
    const now = new Set(signs.tests.keys());
    if (signs.compile) now.add(COMPILE);
    if (signs.other) now.add(signs.other);
    for (const [key, e] of open) {
      if (now.has(key) || signs.unjudged.has(key) || (skipped && e.linuxGpuOnly) || !repairedIn(e, signs, legs)) continue;
      e.fixed = run;
      open.delete(key);
    }
    for (const key of now) {
      let e = open.get(key);
      const linuxGpuOnly = !skipped && gpu.onlyThere(run, key);
      if (!e) {
        e = { key, reds: [], last: null, legs: 0, linuxGpuOnly, fixed: null, before: linuxGpuOnly ? beforeGpu : before };
        open.set(key, e);
        all.push(e);
      }
      if (!skipped) e.linuxGpuOnly = linuxGpuOnly;
      e.reds.push(run);
      const t = signs.tests.get(key);
      if (t) {
        e.last = t;
        e.legs = legsLike(legs, t.legTests);
      }
    }
    before = run;
    if (!skipped) beforeGpu = run;
  }
  return all;
}

const firstOf = (b: Break) => b.episodes.map((e) => e.reds[0]!).reduce((m, r) => (r.createdAt < m.createdAt ? r : m));
const fixedOf = (b: Pick<Break, 'episodes'>): MainRunRow | null =>
  b.episodes.some((e) => !e.fixed) ? null : b.episodes.map((e) => e.fixed!).reduce((m, r) => (r.createdAt > m.createdAt ? r : m));
const redRunsOf = (b: Break) => [...new Set(b.episodes.flatMap((e) => e.reds))];
const isCompile = (b: Break) => b.episodes.some((e) => e.key === COMPILE);
/** A test binary that died in one batch with no test named, and not in the next. */
const isHiccup = (b: Break) => b.episodes.every((e) => isBinary(e) && e.reds.length === 1 && !!e.fixed);

/**
 * Derive the distinct main-line breaks of `repo` that were red in [sinceIso, untilIso). One that began before the window is
 * marked `carriedIn`. `redIntervals` are the hours main was red, merged, so overlapping breaks never count an hour twice.
 */
export async function deriveMainBreaks(
  h: TestHistory,
  repo: string,
  sinceIso: string,
  untilIso: string,
  read?: ReadRows,
): Promise<{ breaks: MainBreakSummary[]; redIntervals: { startMs: number; endMs: number }[]; redMainRunnerHours: number; cancelledRedMainRunnerS: number }> {
  if (!read) {
    const reader = h.reader();
    try {
      return await deriveMainBreaks(h, repo, sinceIso, untilIso, reader.read);
    } finally {
      await reader.close();
    }
  }
  const sinceMs = Date.parse(sinceIso);
  const untilMs = Date.parse(untilIso);
  const lookbackIso = new Date(sinceMs - LOOKBACK_MS).toISOString();
  const lookaheadIso = new Date(untilMs + LOOKAHEAD_MS).toISOString();
  const runRows = await read(
    `SELECT r.run_id, r.attempt, r.workflow, r.reason, r.sha, r.conclusion, r.created_at, r.completed_at,
            coalesce(r.runner_s, 0) AS runner_s, r.compile_error, r.machine_kill, r.reruns, r.step_timeout, r.environment, r.temp_leak,
            (r.reason = 'main-batch' AND r.conclusion = 'cancelled' AND EXISTS (
              SELECT 1 FROM ci_jobs j INDEXED BY ci_jobs_run
               WHERE j.repo = r.repo AND j.run_id = r.run_id AND j.attempt = r.attempt
                 AND j.conclusion IN ('failure', 'timed_out')
            )) AS has_red_job
       FROM ci_runs r
      WHERE r.repo = ? AND r.reason IN ('main-batch', 'culprit') AND r.created_at >= ? AND r.created_at < ?
      ORDER BY r.created_at ASC, r.run_id ASC, r.attempt ASC`,
    repo,
    lookbackIso,
    lookaheadIso,
  );
  const runs: MainRunRow[] = runRows.map((r) => ({
    runId: Number(r.run_id),
    attempt: Number(r.attempt),
    workflow: String(r.workflow ?? ''),
    reason: String(r.reason ?? ''),
    sha: (r.sha as string | null) ?? null,
    conclusion: (r.conclusion as string | null) ?? null,
    createdAt: String(r.created_at),
    completedAt: (r.completed_at as string | null) ?? null,
    runnerS: Number(r.runner_s ?? 0),
    compileError: (r.compile_error as string | null) || null,
    machineKill: (r.machine_kill as string | null) || null,
    reruns: readReruns(r.reruns),
    stepTimeout: readStepTimeout(r.step_timeout),
    environment: readEnvironment(r.environment),
    tempLeak: (r.temp_leak as string | null) || null,
    hasRedJob: Boolean(r.has_red_job),
  }));
  const inWindow = (r: MainRunRow) => r.createdAt >= sinceIso && r.createdAt < untilIso;
  const redMainRunnerS = runs.filter((r) => inWindow(r) && (r.reason === 'culprit' || isRed(r))).reduce((s, r) => s + r.runnerS, 0);
  const cancelledRedMainRunnerS = runs.filter((r) => inWindow(r) && r.conclusion === 'cancelled' && isRed(r)).reduce((s, r) => s + r.runnerS, 0);
  const redMainRunnerHours = round2(redMainRunnerS / 3600);
  const mainRuns = runs.filter((r) => r.reason === 'main-batch' && (r.conclusion === 'success' || isRed(r)));
  const reds = mainRuns.filter(isRed);
  if (!reds.length) return { breaks: [], redIntervals: [], redMainRunnerHours, cancelledRedMainRunnerS };

  // ------------------------------------------------ what each red run recorded
  const ids = [...new Set(reds.map((r) => r.runId))].join(',');
  /** The rows of `sql` by the CI run they belong to; one recorded without an attempt counts for any. */
  const perRun = async (sql: string, ...args: string[]) => {
    const byId = new Map<number, Row[]>();
    for (const row of await read(sql, ...args)) {
      const id = Number(row.run_id);
      const rows = byId.get(id);
      if (rows) rows.push(row);
      else byId.set(id, [row]);
    }
    return (run: MainRunRow) => (byId.get(run.runId) ?? []).filter((r) => r.attempt === null || Number(r.attempt) === run.attempt);
  };
  const failsOf = await perRun(
    `SELECT r.ci_run AS run_id, r.attempt, r.tests, r.mode, t.name, f.label, f.labelled_by, f.reason
       FROM failures f JOIN runs r ON r.id = f.run_id JOIN tests t ON t.id = f.test_id
      WHERE coalesce(r.repo, ?) = ? AND r.ci_run IN (${ids}) ORDER BY r.id, t.name`,
    repo,
    repo,
  );
  const legRowsOf = await perRun(`SELECT ci_run AS run_id, attempt, tests, mode FROM runs WHERE coalesce(repo, ?) = ? AND ci_run IN (${ids}) AND tests > 0`, repo, repo);
  const jobsOf = await perRun(`SELECT run_id, attempt, conclusion, name FROM ci_jobs INDEXED BY ci_jobs_run WHERE repo = ? AND run_id IN (${ids}) ORDER BY job_id`, repo);
  const stepsOf = await perRun(
    `SELECT run_id, attempt, category, name FROM ci_steps INDEXED BY ci_steps_run
      WHERE repo = ? AND run_id IN (${ids}) AND conclusion IN ('failure', 'timed_out') ORDER BY job_id, step_num`,
    repo,
  );
  const legsOf = (r: MainRunRow) => legRowsOf(r).map((l) => Number(l.tests));
  /**
   * The label of a failure of `r`. The automatic `fp` only repeats the culprit job's "not reproduced" (testHistory.ts, ffuMainLabel),
   * so it says nothing against a test the run's own runner saw fail again alone (w11155). A label a person or worker set stands.
   */
  const labelOf = (r: MainRunRow, f: Row) => {
    const label = (f.label as string | null) ?? null;
    return label === 'fp' && f.labelled_by === 'auto' && r.reruns?.failed.includes(String(f.name)) ? null : label;
  };
  const signsOf = (r: MainRunRow): RedSigns => {
    const tests = new Map<string, FailedTest>();
    for (const f of failsOf(r)) {
      const name = String(f.name);
      const was = tests.get(name);
      // One leg's false positive does not excuse the same test's failure on another.
      const label = was && was.label !== 'fp' ? was.label : labelOf(r, f);
      tests.set(name, { name, label, reason: String(f.reason ?? '') || (was?.reason ?? ''), legTests: Math.max(was?.legTests ?? 0, Number(f.tests)), legsFailed: (was?.legsFailed ?? 0) + 1 });
    }
    // w11629: tests that failed only in programs whose graphics card was full or hung are not the code's. With an unreadable log
    // nothing is taken out; nor when no other failure has a name and some job failed for a reason of its own.
    const env = r.environment && r.environment.reason && !r.environment.unreadable.length ? r.environment : null;
    const byCard = new Set(env ? env.tests.filter((t) => tests.has(t)) : []);
    const unjudged = env && (env.only || byCard.size < tests.size) ? byCard : new Set<string>();
    for (const t of unjudged) tests.delete(t);
    const isCardOnly = !!env?.only;
    const flakes = new Map([...tests].filter(([name, t]) => isNonBlockingFlake(r.reruns, name, t.legsFailed)));
    for (const name of flakes.keys()) tests.delete(name);
    const notJudged = new Set([...unjudged, ...flakes.keys()]);
    const compile = !!r.compileError || (tests.size === 0 && !isCardOnly && stepsOf(r).some((s) => s.category === 'compile'));
    // With no test left to blame, the step that failed is what made the run red: consecutive red runs on the same step are one
    // break (w11419).
    if (!compile && tests.size === 0) {
      const stepName = stepsOf(r)[0] ? String(stepsOf(r)[0]!.name) : '';
      const other = isCardOnly
        ? `\0infra:${stepName}`
        : r.stepTimeout && !r.stepTimeout.failedBeforeLimit
          ? `\0timeout:${stepName}`
          : r.machineKill
            ? `\0infra:${stepName}`
            : `\0other:${stepName}`;
      return { tests, flakes, compile, other, unjudged: notJudged };
    }
    return { tests, flakes, compile, other: null, unjudged: notJudged };
  };
  /** A job that failed to compile has a twin on another OS (`check (Linux)`, `check (Windows)`) that ran its tests, so compiled. */
  const compilesElsewhere = (r: MainRunRow) => {
    const ran = new Set(legRowsOf(r).map((l) => String(l.mode ?? '')));
    return jobsOf(r).some((j) => {
      const m = /^(.+) \((Windows|Linux|macOS)\)$/.exec(String(j.name));
      if (!m || j.conclusion !== 'failure' || ran.has(`${m[1]}-${m[2]}`)) return false;
      return ['Windows', 'Linux', 'macOS'].some((o) => o !== m[2] && ran.has(`${m[1]}-${o}`));
    });
  };

  // ------------------------------------------------ ffu's Linux graphics card job (w11800)
  const isJobRed = (j: Row) => j.conclusion === 'failure' || j.conclusion === 'timed_out';
  /** Every main run's jobs, read only when one of the reds was red on that job. */
  const allJobsOf =
    isFfu(repo) && reds.some((r) => jobsOf(r).some((j) => j.name === LINUX_GPU_JOB && isJobRed(j)))
      ? await perRun(`SELECT run_id, attempt, conclusion, name FROM ci_jobs INDEXED BY ci_jobs_run WHERE repo = ? AND run_id IN (${[...new Set(mainRuns.map((r) => r.runId))].join(',')})`, repo)
      : null;
  const gpu: LinuxGpuRuns = {
    skipped: (r) => r.workflow === 'ci.yml' && !!allJobsOf && typeof linuxGpuOf(allJobsOf(r) as JobSeen[]) !== 'string',
    onlyThere: (r, key) => {
      if (!allJobsOf) return false;
      const legs = failsOf(r).filter((f) => f.name === key);
      if (legs.length) return legs.every((f) => f.mode === 'check-Linux');
      const red = jobsOf(r).filter(isJobRed);
      return red.length > 0 && red.every((j) => j.name === LINUX_GPU_JOB);
    },
  };

  // ------------------------------------------------ episodes
  // Each workflow on its own (w10304): ffu's hash check goes green on every merge while the full batch stays red.
  const episodesBy = (signs: (r: MainRunRow) => RedSigns) =>
    [...new Set(mainRuns.map((r) => r.workflow))]
      .flatMap((w) => episodesOf(mainRuns.filter((r) => r.workflow === w), signs, legsOf, gpu))
      .filter((e) => e.reds[0]!.createdAt < untilIso && (!e.fixed || (e.fixed.completedAt ?? e.fixed.createdAt) > sinceIso));
  const episodes = episodesBy(signsOf);
  /** The flakes that blocked nothing, apart from the breaks: a real failure of the same test neither starts nor ends one (w11782). */
  const flakeEpisodes = episodesBy((r) => {
    const { tests, flakes } = signsOf(r);
    return { tests: flakes, flakes, compile: false, other: null, unjudged: new Set(tests.keys()) };
  });

  // ------------------------------------------------ whose they are
  const verdictBySha = new Map<string, { verdict: string; pr: number | null }>();
  for (const v of await read('SELECT sha, verdict, pr FROM main_verdicts WHERE repo = ?', repo)) {
    verdictBySha.set(String(v.sha), { verdict: String(v.verdict), pr: v.pr === null ? null : Number(v.pr) });
  }
  const mergedAt = new Map<number, string>();
  const prByMergeSha = new Map<string, number>();
  const fixes: { pr: number; mergedAt: string; blames: PrBlames }[] = [];
  for (const p of await read(
    'SELECT pr, merge_sha, merged_at, blames FROM ci_prs WHERE repo = ? AND merged_at >= ? AND merged_at < ? ORDER BY merged_at',
    repo,
    lookbackIso,
    lookaheadIso,
  )) {
    const at = String(p.merged_at);
    mergedAt.set(Number(p.pr), at);
    if (p.merge_sha) prByMergeSha.set(String(p.merge_sha), Number(p.pr));
    const blames = readBlames(p.blames);
    if (blames.prs.length) fixes.push({ pr: Number(p.pr), mergedAt: at, blames });
  }
  const mergedBefore = (e: Episode, pr: number) => (mergedAt.get(pr) ?? '~') <= e.reds[0]!.createdAt;
  /** New in the first red batch: merged by then, and after the batch before it began. */
  const newIn = (e: Episode, pr: number) => mergedBefore(e, pr) && (!e.before || mergedAt.get(pr)! > e.before.createdAt);

  /** Of the pull requests a fix names, the last merged: two that clash broke main when the second landed. */
  const lastMerged = (prs: number[]) => prs.reduce<number | null>((m, n) => (m === null || mergedAt.get(n)! > mergedAt.get(m)! ? n : m), null);
  /** The pull request a merged fix or revert of this episode blames. */
  const blamedByFix = (e: Episode): number | null => {
    const later = fixes.filter((f) => f.mergedAt > e.reds[0]!.createdAt);
    const test = shortName(e.key);
    // A fix that names the test may come after a lucky green: a flaky test goes red again until it is fixed.
    for (const f of later) {
      const pr = f.blames.tests.includes(test) ? lastMerged(f.blames.prs.filter((n) => mergedBefore(e, n))) : null;
      if (pr !== null) return pr;
    }
    // One that does not name it still tells, merged while the episode was red and when it leaves one pull request that was
    // new in the first red batch.
    const live = later.filter((f) => f.mergedAt <= (e.fixed?.createdAt ?? untilIso));
    const fitting = e.key === COMPILE ? live.filter((f) => f.blames.compile) : live;
    const could = new Set(fitting.flatMap((f) => lastMerged(f.blames.prs.filter((n) => newIn(e, n))) ?? []));
    return could.size === 1 ? [...could][0]! : null;
  };

  // ------------------------------------------------ which are flaky (w10822)
  /**
   * No merge broke this test though it failed alone too: it was red in one batch only, and another main batch it failed in went
   * green, which takes a pass alone. (One that passed alone and blocked nothing is no break at all: RedSigns.flakes.)
   */
  const isFlaky = async (e: Episode): Promise<boolean> => {
    const first = e.reds[0]!;
    if (!e.last || e.reds.length > 1 || !e.fixed || !first.reruns?.failed.includes(e.key)) return false;
    const at = Date.parse(first.createdAt);
    const greens = await read(
      `SELECT 1 FROM tests t JOIN failures f ON f.test_id = t.id JOIN runs r ON r.id = f.run_id
         JOIN ci_runs c ON c.repo = ? AND c.run_id = r.ci_run AND c.attempt = coalesce(r.attempt, 1)
        WHERE t.name = ? AND coalesce(r.repo, ?) = ? AND coalesce(r.started, r.finished) >= ? AND coalesce(r.started, r.finished) < ?
          AND c.reason = 'main-batch' AND c.conclusion = 'success' LIMIT 1`,
      repo,
      e.key,
      repo,
      repo,
      new Date(at - FLAKY_HISTORY_MS).toISOString(),
      new Date(at + FLAKY_HISTORY_MS).toISOString(),
    );
    return greens.length > 0;
  };
  const flakyOrNot = await Promise.all(episodes.map(isFlaky));
  const flakyEpisodes = new Set(episodes.filter((_, i) => flakyOrNot[i]));

  const groups = new Map<string, Episode[]>();
  for (const e of episodes) {
    const first = e.reds[0]!;
    const key = `${first.runId}#${first.attempt}#${e.key === COMPILE}#${blamedByFix(e) ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  const found: Break[] = [];
  for (const eps of groups.values()) {
    const e = eps[0]!;
    const fixPr = blamedByFix(e);
    if (fixPr !== null) {
      found.push({ episodes: eps, pr: fixPr, headOnly: false, verdict: null });
      continue;
    }
    const first = e.reds[0]!;
    // Only the first red batch's verdict is about this break: a later one may have bisected another.
    const v = first.sha ? verdictBySha.get(first.sha) : undefined;
    // A verdict on a pull request that was already in the batch before is about a break that began there.
    let pr = v?.pr && (!mergedAt.has(v.pr) || newIn(e, v.pr)) ? v.pr : null;
    pr ??= Number(eps.map((x) => CULPRIT_PR_RE.exec(x.last?.reason ?? '')?.[1]).find(Boolean) ?? 0) || null;
    const headOnly = pr === null;
    if (pr === null && v?.verdict !== 'no culprit' && first.sha) pr = prByMergeSha.get(first.sha) ?? null;
    found.push({ episodes: eps, pr, headOnly, verdict: v && (v.pr === null || v.pr === pr) ? v.verdict : null });
  }

  // One pull request's break, seen first by two batches or two workflows while it lasted, is one break.
  found.sort((a, b) => firstOf(a).createdAt.localeCompare(firstOf(b).createdAt));
  const joined: Break[] = [];
  for (const b of found) {
    const same = joined.find((m) => {
      const end = fixedOf(m);
      return b.pr !== null && m.pr === b.pr && isCompile(m) === isCompile(b) && (!end || firstOf(b).createdAt < end.createdAt);
    });
    if (same) {
      same.episodes.push(...b.episodes);
      same.headOnly &&= b.headOnly;
    } else joined.push(b);
  }
  // A batch that is red for another reason needs no row for a test binary that also died in it once.
  const explained = new Set(joined.filter((b) => !isHiccup(b)).flatMap(redRunsOf));
  const kept = joined.filter((b) => !isHiccup(b) || redRunsOf(b).some((r) => !explained.has(r)));

  // ------------------------------------------------ what they cost, shared by the breaks red at the time
  const lasted = (b: Break) => {
    const first = firstOf(b);
    const fixed = fixedOf(b);
    const prAt = b.pr === null ? undefined : mergedAt.get(b.pr);
    return { first, startedAt: prAt && prAt <= first.createdAt ? prAt : first.createdAt, fixedAt: fixed ? (fixed.completedAt ?? fixed.createdAt) : null };
  };
  const cost = new Map<Break, number>(kept.map((b) => [b, 0]));
  for (const r of runs) {
    if (!inWindow(r) || (r.reason !== 'culprit' && !isRed(r))) continue;
    const among = kept.filter((b) =>
      r.reason === 'culprit' ? r.createdAt >= firstOf(b).createdAt && r.createdAt <= (lasted(b).fixedAt ?? untilIso) : redRunsOf(b).includes(r),
    );
    for (const b of among) cost.set(b, cost.get(b)! + r.runnerS / among.length);
  }

  const isAllFlaky = (b: Break) => b.episodes.some((e) => flakyEpisodes.has(e)) && b.episodes.every((e) => flakyEpisodes.has(e) || (isBinary(e) && e.reds.length === 1 && !!e.fixed));

  /** The test red in the most batches speaks for the break; flakes and whole-binary deaths come last. */
  const failedTestsOf = (b: Break) =>
    [...b.episodes]
      .sort(
        (x, y) =>
          Number(flakyEpisodes.has(x)) - Number(flakyEpisodes.has(y)) ||
          Number(x.last?.label === 'fp') - Number(y.last?.label === 'fp') ||
          Number(isBinary(x)) - Number(isBinary(y)) ||
          y.reds.length - x.reds.length ||
          (x.key < y.key ? -1 : 1),
      )
      .flatMap((e) => (e.last ? [e.last] : []));
  /** Where the test was red on main while the break lasted, false positives aside if it was red otherwise too; a null in it: on a leg that names no OS. */
  const redOsesOf = (b: Break, test: string) => {
    const reds = b.episodes.filter((e) => e.key === test).flatMap((e) => e.reds.flatMap((r) => failsOf(r).filter((f) => f.name === test).map((f) => ({ os: osOf(f.mode), fp: labelOf(r, f) === 'fp' }))));
    const real = reds.filter((f) => !f.fp);
    return new Set((real.length ? real : reds).map((f) => f.os));
  };
  /** One of the break's tests, not a flaky one, failed again alone in a red run of it. */
  const failedAlone = (b: Break) => b.episodes.some((e) => !flakyEpisodes.has(e) && e.reds.some((r) => r.reruns?.failed.includes(e.key)));
  /**
   * The merge that repaired main: a fix that blames the culprit, merged by the green batch. Without one, main was still broken when
   * the test's last red batch began;
   * the green batch starts too late to tell, an hour or more after the merge.
   */
  const repairOf = (b: Break, test: string): { pr: number | null; at: string } => {
    const fix = fixes.find((f) => b.pr !== null && f.blames.prs.includes(b.pr) && f.mergedAt > firstOf(b).createdAt && f.mergedAt <= (fixedOf(b)?.createdAt ?? untilIso));
    const reds = b.episodes.filter((e) => e.key === test).flatMap((e) => e.reds);
    return { pr: fix?.pr ?? null, at: fix?.mergedAt ?? reds.reduce((m, r) => (r.createdAt > m ? r.createdAt : m), firstOf(b).createdAt) };
  };
  const breaks: MainBreakSummary[] = [];
  const spans: { startMs: number; endMs: number }[] = [];
  // Asked for all breaks at once: one after another, each answer waited for its own turn of the portal's busy loop (w10318).
  const causes = await Promise.all(
    kept.map(async (b) => {
      const failedTests = failedTestsOf(b);
      const test = failedTests[0]?.name ?? null;
      // The merge at the head of the batch is nobody's culprit, so its gate says nothing about the break (w11155).
      const gate = await gateOf(read, repo, b.headOnly ? null : b.pr, lasted(b).first.createdAt, test === null ? null : { name: test, redOn: redOsesOf(b, test), until: fixedOf(b)?.createdAt ?? untilIso, repair: repairOf(b, test) });
      return { b, failedTests, flaky: isAllFlaky(b), gate };
    }),
  );
  for (const { b, failedTests, flaky, gate } of causes) {
    const { first, startedAt, fixedAt } = lasted(b);
    const redRuns = redRunsOf(b);
    const steps = redRuns.flatMap(stepsOf);
    const jobs = redRuns.flatMap(jobsOf);
    const compileError = isCompile(b) ? (redRuns.map((r) => r.compileError).find(Boolean) ?? null) : null;
    const isCardOnly = redRuns.some((r) => signsOf(r).other?.startsWith('\0infra:') && r.environment?.only) && redRuns.every((r) => r.environment?.only || r.machineKill);
    const machineKill = !compileError && failedTests.length === 0 && (redRuns.some((r) => !!r.machineKill) || isCardOnly);
    const sortedReds = [...redRuns].sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.runId - y.runId || x.attempt - y.attempt);
    const stepTimeout =
      !compileError &&
      failedTests.length === 0 &&
      sortedReds.some((r) => !!r.stepTimeout) &&
      sortedReds.every((r) => !r.stepTimeout?.failedBeforeLimit) &&
      !hasConsecutiveCutOffOverlap(sortedReds);
    const pr = b.headOnly ? null : b.pr;
    const cause = isHiccup(b)
      ? 'infrastructure'
      : flaky
        ? 'flaky'
        : classifyBreakCause({
          verdict: b.verdict,
          failedTests,
          failedSteps: steps.map((s) => ({ category: String(s.category), name: String(s.name) })),
          // The job that failed speaks for the run, not those cancelled because of it (or when a red run is later cancelled, w11824).
          jobConclusions: jobs.map((j) => String(j.conclusion ?? '')).filter((c) => c !== 'cancelled'),
          culpritPrGateRanTest: gate.ranTest,
          culpritPrHadGreenGate: gate.green,
          culpritPrGateStale: gate.stale,
          compileError: !!compileError,
          compilesElsewhere: redRuns.filter((r) => r.compileError).every(compilesElsewhere),
          machineKill,
          stepTimeout,
          failedAlone: failedAlone(b),
          tempLeak: redRuns.some((r) => !!r.tempLeak),
        });

    const detectedAt = first.completedAt ?? first.createdAt;
    const startMs = Date.parse(startedAt);
    const detectMs = Date.parse(detectedAt);
    const endMs = fixedAt ? Date.parse(fixedAt) : untilMs;
    const span = { startMs: Math.max(startMs, sinceMs), endMs: Math.min(endMs, untilMs) };
    const isInside = span.endMs > span.startMs;
    if (isInside) spans.push(span);
    breaks.push({
      id: `${repo}#${first.runId}${pr === null ? '' : `-${pr}`}${isCompile(b) ? '-compile' : ''}`,
      repo,
      cause,
      pr,
      test:
        compileError ??
        failedTests[0]?.name ??
        redRuns.map((r) => r.tempLeak).find(Boolean) ??
        (steps[0] ? String(steps[0].name).slice(0, 80) : null) ??
        (jobs.find((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out')?.name as string | undefined) ??
        null,
      startedAt,
      detectedAt,
      fixedAt,
      breakToDetectMin: Number.isFinite(detectMs - startMs) ? round1(Math.max(0, (detectMs - startMs) / 60_000)) : null,
      breakToFixMin: fixedAt && Number.isFinite(endMs - startMs) ? round1(Math.max(0, (endMs - startMs) / 60_000)) : null,
      redHours: isInside ? round2((span.endMs - span.startMs) / HOUR_MS) : 0,
      runnerHours: round2(cost.get(b)! / 3600),
      redRuns: redRuns.filter(inWindow).length,
      carriedIn: first.createdAt < sinceIso,
      ...(redRuns.some((r) => r.environment?.unreadable.length) ? { logUnreadable: true } : {}),
    });
  }
  // One row for the flakes that began in the same batch. They cost main nothing: no red hours, no runner time.
  const flakesByRun = new Map<MainRunRow, Episode[]>();
  for (const e of flakeEpisodes) flakesByRun.set(e.reds[0]!, [...(flakesByRun.get(e.reds[0]!) ?? []), e]);
  for (const [first, eps] of flakesByRun) {
    const lead = [...eps].sort((x, y) => Number(isBinary(x)) - Number(isBinary(y)) || y.reds.length - x.reds.length || (x.key < y.key ? -1 : 1))[0]!;
    const fixed = fixedOf({ episodes: eps });
    breaks.push({
      id: `${repo}#${first.runId}-flaky`,
      repo,
      cause: 'flaky',
      nonBlocking: true,
      pr: null,
      test: lead.key,
      startedAt: first.createdAt,
      detectedAt: first.completedAt ?? first.createdAt,
      fixedAt: fixed ? (fixed.completedAt ?? fixed.createdAt) : null,
      breakToDetectMin: null,
      breakToFixMin: null,
      redHours: 0,
      runnerHours: 0,
      redRuns: new Set(eps.flatMap((e) => e.reds).filter(inWindow)).size,
      carriedIn: first.createdAt < sinceIso,
    });
  }
  breaks.sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  const redIntervals: { startMs: number; endMs: number }[] = [];
  for (const s of spans.sort((a, b) => a.startMs - b.startMs)) {
    const last = redIntervals.at(-1);
    if (last && s.startMs <= last.endMs) last.endMs = Math.max(last.endMs, s.endMs);
    else redIntervals.push({ ...s });
  }
  return { breaks, redIntervals, redMainRunnerHours, cancelledRedMainRunnerS };
}

/**
 * The culprit's own merge gate: whether it was green, stale by the merge, and ran the test (null: not known). A gate that ran it
 * only on an OS main is not red on did not run it (w11155), unless the test has failed on that OS too since the merge.
 */
async function gateOf(
  read: ReadRows,
  repo: string,
  pr: number | null,
  beforeIso: string,
  test: { name: string; redOn: ReadonlySet<string | null>; until: string; repair: { pr: number | null; at: string } } | null,
): Promise<{ green: boolean; stale: boolean; ranTest: boolean | null }> {
  const none = { green: false, stale: false, ranTest: null };
  if (pr === null) return none;
  const one = async (sql: string, ...args: (string | number)[]) => (await read(sql, ...args))[0];
  const gate = await one(
    `SELECT run_id, completed_at FROM ci_runs
      WHERE repo = ? AND pr = ? AND reason IN ('pr-gate', 'recheck') AND conclusion = 'success' AND created_at <= ?
      ORDER BY created_at DESC LIMIT 1`,
    repo,
    pr,
    beforeIso,
  );
  if (!gate) return none;
  const mergedAt = (await one('SELECT merged_at FROM ci_prs WHERE repo = ? AND pr = ?', repo, pr))?.merged_at;
  let stale = false;
  if (typeof mergedAt === 'string' && typeof gate.completed_at === 'string') {
    // If another PR merged between the gate's completion and this PR's merge, the gate was stale.
    const n = (await one('SELECT count(*) AS n FROM ci_prs WHERE repo = ? AND merged_at > ? AND merged_at < ? AND pr <> ?', repo, gate.completed_at, mergedAt, pr))?.n;
    stale = Number(n ?? 0) > 0;
  }
  let ranTest: boolean | null = null;
  const ciRun = Number(gate.run_id);
  if (test && Number((await one('SELECT count(*) AS n FROM runs WHERE ci_run = ? AND tests > 0', ciRun))?.n ?? 0) > 0) {
    const legs = await read('SELECT r.mode FROM results x JOIN runs r ON r.id = x.run_id JOIN tests t ON t.id = x.test_id WHERE r.ci_run = ? AND t.name = ? AND x.outcome <> \'skip\'', ciRun, test.name);
    const ranOn = new Set(legs.map((l) => osOf(l.mode)));
    ranTest = legs.length > 0;
    if (ranTest && test.redOn.size > 0 && ![...ranOn, ...test.redOn].includes(null) && ![...ranOn].some((o) => test.redOn.has(o))) {
      // A pull request's gate gets an automatic `fp` when the test passes later with no game code changed. So does every innocent one
      // that was red only until main was fixed (since w11789 labelled `unknown`, MAIN_MOVED): no flake, unless it passed on that branch while main was still broken. The fix's own
      // branch passes before it merges and proves nothing.
      const since = await read(
        `SELECT r.mode FROM tests t JOIN failures f ON f.test_id = t.id JOIN runs r ON r.id = f.run_id
          WHERE t.name = ? AND coalesce(r.repo, ?) = ? AND coalesce(r.started, r.finished) >= ? AND coalesce(r.started, r.finished) < ?
            AND ((coalesce(f.label, '') <> 'fp' AND coalesce(f.reason, '') NOT LIKE '%${MAIN_MOVED}%') OR (f.labelled_by = 'auto' AND r.source = 'pr-gate' AND NOT EXISTS (
              SELECT 1 FROM results x JOIN runs p ON p.id = x.run_id
               WHERE x.test_id = t.id AND x.outcome = 'pass' AND p.branch = r.branch AND p.source = 'pr-gate' AND p.finished > r.finished AND p.finished < ?
                 AND p.branch IS NOT (SELECT branch FROM ci_prs WHERE repo = ? AND pr = ?))))`,
        test.name,
        repo,
        repo,
        typeof mergedAt === 'string' ? mergedAt : beforeIso,
        test.until,
        test.repair.at,
        repo,
        test.repair.pr,
      );
      ranTest = since.some((f) => ranOn.has(osOf(f.mode)));
    }
  }
  return { green: true, stale, ranTest };
}
