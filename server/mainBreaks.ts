// Main-line breaks (w10240, reworked in w10304): which breaks a repo's main had in a window, who made each, and what each cost.
//
// A break is a test that went red on main and stayed red until a batch ran it green, not a red batch: a batch can carry
// several breaks and a break lasts over several batches. So the unit here is an episode: one test (or a compile error, or a
// run that failed with no test named) from the first red run of its workflow to the run that shows it repaired. Episodes that
// begin in the same run are one break unless a merged fix blames different pull requests for them.
import type { MainBreakCause, MainBreakSummary } from '../shared/ciMetrics.ts';
import { readBlames, type PrBlames } from './breakEvidence.ts';
import type { ReadRows, Row, TestHistory } from './testHistory.ts';

const HOUR_MS = 3_600_000;
/** How far past the window a repairing run is looked for. */
const LOOKAHEAD_MS = 12 * HOUR_MS;
/** How far before the window a break still red in it may have begun. */
const LOOKBACK_MS = 72 * HOUR_MS;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const CULPRIT_PR_RE = /PR #(\d+)/;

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
  /** A job log of the red run shows a machine/OOM kill with no real test/compile failure (ci_runs.machine_kill). */
  machineKill?: boolean;
}): MainBreakCause {
  // w10304: main that does not compile is two merges that do not fit together, whatever else the run or its verdict says:
  // a gate builds everything, so no choice of tests could have missed it.
  if (opts.compileError) return 'merge-clash';
  const v = (opts.verdict ?? '').toLowerCase();
  // 0. Explicit infrastructure / machine-kill verdict or log evidence (w10285, w10546: OOM kill, exit 137 / SIGKILL with no failed test, runner lost)
  if (v === 'infrastructure' || v === 'machine failure') return 'infrastructure';
  if (opts.machineKill && opts.failedTests.length === 0) return 'infrastructure';
  // 1. Flaky: culprit job couldn't reproduce it, or every failing test was labelled fp
  if (v === 'not reproduced') {
    const infraOnly = opts.failedTests.length === 0 && (opts.jobConclusions.includes('timed_out') || opts.failedSteps.some((s) => s.category === 'setup' || s.category === 'checkout' || s.category === 'cache'));
    return infraOnly ? 'infrastructure' : 'flaky';
  }
  if (opts.failedTests.length > 0 && opts.failedTests.every((t) => t.label === 'fp')) return 'flaky';

  // 2. Infrastructure: no test failures and failed in setup/checkout/cache/upload/cleanup or timed_out/cancelled
  const hasCompileFail = opts.failedSteps.some((s) => s.category === 'compile');
  const hasTestFail = opts.failedTests.length > 0 || opts.failedSteps.some((s) => s.category === 'test');
  if (!hasTestFail && !hasCompileFail) return 'infrastructure';
  if (opts.failedTests.length === 0 && !hasCompileFail && opts.jobConclusions.some((c) => c === 'timed_out' || c === 'cancelled')) return 'infrastructure';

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
}

interface FailedTest {
  name: string;
  label: string | null;
  reason: string;
  /** How many tests the leg it failed on ran. */
  legTests: number;
}

/** What a red run says is wrong. */
interface RedSigns {
  tests: Map<string, FailedTest>;
  compile: boolean;
  /** Failed with neither a test nor a compile error to name. */
  other: boolean;
}

/** One thing that went red (a test's name, or COMPILE / OTHER) and the red runs that showed it. */
interface Episode {
  key: string;
  reds: MainRunRow[];
  /** The last failure of the test. */
  last: FailedTest | null;
  /** How many legs of that size the red run had. */
  legs: number;
  fixed: MainRunRow | null;
  /** The batch of the same workflow before the first red one: what broke it merged after that batch began. */
  before: MainRunRow | null;
}

interface Break {
  episodes: Episode[];
  pr: number | null;
  verdict: string | null;
}

const COMPILE = '\0compile';
const OTHER = '\0other';

const isRed = (r: MainRunRow) => r.conclusion === 'failure' || r.conclusion === 'timed_out';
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
  if (e.key === OTHER) return true;
  if (e.key === COMPILE) return legs.length > 0 || signs.tests.size > 0;
  return !!e.last && e.legs > 0 && legsLike(legs, e.last.legTests) >= e.legs;
}

/** The episodes of one workflow's concluded runs, oldest run first. */
function episodesOf(runs: readonly MainRunRow[], signsOf: (r: MainRunRow) => RedSigns, legsOf: (r: MainRunRow) => readonly number[]): Episode[] {
  const all: Episode[] = [];
  const open = new Map<string, Episode>();
  let before: MainRunRow | null = null;
  for (const run of runs) {
    if (!isRed(run)) {
      for (const e of open.values()) e.fixed = run;
      open.clear();
      before = run;
      continue;
    }
    const signs = signsOf(run);
    const legs = legsOf(run);
    const now = new Set(signs.tests.keys());
    if (signs.compile) now.add(COMPILE);
    if (signs.other) now.add(OTHER);
    for (const [key, e] of open) {
      if (now.has(key) || !repairedIn(e, signs, legs)) continue;
      e.fixed = run;
      open.delete(key);
    }
    for (const key of now) {
      let e = open.get(key);
      if (!e) {
        e = { key, reds: [], last: null, legs: 0, fixed: null, before };
        open.set(key, e);
        all.push(e);
      }
      e.reds.push(run);
      const t = signs.tests.get(key);
      if (t) {
        e.last = t;
        e.legs = legsLike(legs, t.legTests);
      }
    }
    before = run;
  }
  return all;
}

const firstOf = (b: Break) => b.episodes.map((e) => e.reds[0]!).reduce((m, r) => (r.createdAt < m.createdAt ? r : m));
const fixedOf = (b: Break): MainRunRow | null =>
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
): Promise<{ breaks: MainBreakSummary[]; redIntervals: { startMs: number; endMs: number }[]; redMainRunnerHours: number }> {
  if (!read) {
    const reader = h.reader();
    try {
      return await deriveMainBreaks(h, repo, sinceIso, untilIso, reader.read);
    } finally {
      reader.close();
    }
  }
  const sinceMs = Date.parse(sinceIso);
  const untilMs = Date.parse(untilIso);
  const lookbackIso = new Date(sinceMs - LOOKBACK_MS).toISOString();
  const lookaheadIso = new Date(untilMs + LOOKAHEAD_MS).toISOString();
  const runRows = await read(
    `SELECT run_id, attempt, workflow, reason, sha, conclusion, created_at, completed_at, coalesce(runner_s, 0) AS runner_s, compile_error, machine_kill
       FROM ci_runs
      WHERE repo = ? AND reason IN ('main-batch', 'culprit') AND created_at >= ? AND created_at < ?
      ORDER BY created_at ASC, run_id ASC, attempt ASC`,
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
  }));
  const inWindow = (r: MainRunRow) => r.createdAt >= sinceIso && r.createdAt < untilIso;
  const redMainRunnerS = runs.filter((r) => inWindow(r) && (r.reason === 'culprit' || isRed(r))).reduce((s, r) => s + r.runnerS, 0);
  const redMainRunnerHours = round2(redMainRunnerS / 3600);
  const mainRuns = runs.filter((r) => r.reason === 'main-batch' && (r.conclusion === 'success' || isRed(r)));
  const reds = mainRuns.filter(isRed);
  if (!reds.length) return { breaks: [], redIntervals: [], redMainRunnerHours };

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
    `SELECT r.ci_run AS run_id, r.attempt, r.tests, t.name, f.label, f.reason
       FROM failures f JOIN runs r ON r.id = f.run_id JOIN tests t ON t.id = f.test_id
      WHERE coalesce(r.repo, ?) = ? AND r.ci_run IN (${ids}) ORDER BY r.id, t.name`,
    repo,
    repo,
  );
  const legRowsOf = await perRun(`SELECT ci_run AS run_id, attempt, tests FROM runs WHERE coalesce(repo, ?) = ? AND ci_run IN (${ids}) AND tests > 0`, repo, repo);
  const jobsOf = await perRun(`SELECT run_id, attempt, conclusion, name FROM ci_jobs INDEXED BY ci_jobs_run WHERE repo = ? AND run_id IN (${ids}) ORDER BY job_id`, repo);
  const stepsOf = await perRun(
    `SELECT run_id, attempt, category, name FROM ci_steps INDEXED BY ci_steps_run
      WHERE repo = ? AND run_id IN (${ids}) AND conclusion IN ('failure', 'timed_out') ORDER BY job_id, step_num`,
    repo,
  );
  const legsOf = (r: MainRunRow) => legRowsOf(r).map((l) => Number(l.tests));
  const signsOf = (r: MainRunRow): RedSigns => {
    const tests = new Map<string, FailedTest>();
    for (const f of failsOf(r)) {
      const name = String(f.name);
      const was = tests.get(name);
      // One leg's false positive does not excuse the same test's failure on another.
      const label = was && was.label !== 'fp' ? was.label : ((f.label as string | null) ?? null);
      tests.set(name, { name, label, reason: String(f.reason ?? '') || (was?.reason ?? ''), legTests: Math.max(was?.legTests ?? 0, Number(f.tests)) });
    }
    const compile = !!r.compileError || (tests.size === 0 && stepsOf(r).some((s) => s.category === 'compile'));
    return { tests, compile, other: !compile && tests.size === 0 };
  };

  // ------------------------------------------------ episodes
  // Each workflow on its own (w10304): ffu's hash check goes green on every merge while the full batch stays red.
  const episodes = [...new Set(mainRuns.map((r) => r.workflow))]
    .flatMap((w) => episodesOf(mainRuns.filter((r) => r.workflow === w), signsOf, legsOf))
    .filter((e) => e.reds[0]!.createdAt < untilIso && (!e.fixed || (e.fixed.completedAt ?? e.fixed.createdAt) > sinceIso));

  // ------------------------------------------------ whose they are
  const verdictBySha = new Map<string, { verdict: string; pr: number | null }>();
  for (const v of await read('SELECT sha, verdict, pr FROM main_verdicts WHERE repo = ?', repo)) {
    verdictBySha.set(String(v.sha), { verdict: String(v.verdict), pr: v.pr === null ? null : Number(v.pr) });
  }
  const mergedAt = new Map<number, string>();
  const prByMergeSha = new Map<string, number>();
  const fixes: { mergedAt: string; blames: PrBlames }[] = [];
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
    if (blames.prs.length) fixes.push({ mergedAt: at, blames });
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
      found.push({ episodes: eps, pr: fixPr, verdict: null });
      continue;
    }
    const first = e.reds[0]!;
    // Only the first red batch's verdict is about this break: a later one may have bisected another.
    const v = first.sha ? verdictBySha.get(first.sha) : undefined;
    // A verdict on a pull request that was already in the batch before is about a break that began there.
    let pr = v?.pr && (!mergedAt.has(v.pr) || newIn(e, v.pr)) ? v.pr : null;
    pr ??= Number(eps.map((x) => CULPRIT_PR_RE.exec(x.last?.reason ?? '')?.[1]).find(Boolean) ?? 0) || null;
    if (pr === null && v?.verdict !== 'no culprit' && first.sha) pr = prByMergeSha.get(first.sha) ?? null;
    found.push({ episodes: eps, pr, verdict: v && (v.pr === null || v.pr === pr) ? v.verdict : null });
  }

  // One pull request's break, seen first by two batches or two workflows while it lasted, is one break.
  found.sort((a, b) => firstOf(a).createdAt.localeCompare(firstOf(b).createdAt));
  const joined: Break[] = [];
  for (const b of found) {
    const same = joined.find((m) => {
      const end = fixedOf(m);
      return b.pr !== null && m.pr === b.pr && isCompile(m) === isCompile(b) && (!end || firstOf(b).createdAt < end.createdAt);
    });
    if (same) same.episodes.push(...b.episodes);
    else joined.push(b);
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

  /** The test red in the most batches speaks for the break; fp-labelled flakes and whole-binary deaths come last. */
  const failedTestsOf = (b: Break) =>
    [...b.episodes]
      .sort(
        (x, y) =>
          Number(x.last?.label === 'fp') - Number(y.last?.label === 'fp') ||
          Number(isBinary(x)) - Number(isBinary(y)) ||
          y.reds.length - x.reds.length ||
          (x.key < y.key ? -1 : 1),
      )
      .flatMap((e) => (e.last ? [e.last] : []));
  const breaks: MainBreakSummary[] = [];
  const spans: { startMs: number; endMs: number }[] = [];
  // Asked for all breaks at once: one after another, each answer waited for its own turn of the portal's busy loop (w10318).
  const causes = await Promise.all(
    kept.map(async (b) => {
      const failedTests = failedTestsOf(b);
      return { b, failedTests, gate: await gateOf(read, repo, b.pr, lasted(b).first.createdAt, failedTests[0]?.name ?? null) };
    }),
  );
  for (const { b, failedTests, gate } of causes) {
    const { first, startedAt, fixedAt } = lasted(b);
    const redRuns = redRunsOf(b);
    const steps = redRuns.flatMap(stepsOf);
    const jobs = redRuns.flatMap(jobsOf);
    const compileError = isCompile(b) ? (redRuns.map((r) => r.compileError).find(Boolean) ?? null) : null;
    const machineKill = !compileError && failedTests.length === 0 && redRuns.some((r) => !!r.machineKill);
    const cause = isHiccup(b)
      ? 'infrastructure'
      : classifyBreakCause({
          verdict: b.verdict,
          failedTests,
          failedSteps: steps.map((s) => ({ category: String(s.category), name: String(s.name) })),
          jobConclusions: jobs.map((j) => String(j.conclusion ?? '')),
          culpritPrGateRanTest: gate.ranTest,
          culpritPrHadGreenGate: gate.green,
          culpritPrGateStale: gate.stale,
          compileError: !!compileError,
          machineKill,
        });

    const detectedAt = first.completedAt ?? first.createdAt;
    const startMs = Date.parse(startedAt);
    const detectMs = Date.parse(detectedAt);
    const endMs = fixedAt ? Date.parse(fixedAt) : untilMs;
    const span = { startMs: Math.max(startMs, sinceMs), endMs: Math.min(endMs, untilMs) };
    const isInside = span.endMs > span.startMs;
    if (isInside) spans.push(span);
    breaks.push({
      id: `${repo}#${first.runId}${b.pr === null ? '' : `-${b.pr}`}${isCompile(b) ? '-compile' : ''}`,
      repo,
      cause,
      pr: b.pr,
      test:
        compileError ??
        failedTests[0]?.name ??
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
    });
  }
  breaks.sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  const redIntervals: { startMs: number; endMs: number }[] = [];
  for (const s of spans.sort((a, b) => a.startMs - b.startMs)) {
    const last = redIntervals.at(-1);
    if (last && s.startMs <= last.endMs) last.endMs = Math.max(last.endMs, s.endMs);
    else redIntervals.push({ ...s });
  }
  return { breaks, redIntervals, redMainRunnerHours };
}

/** The culprit's own merge gate: whether it was green, stale by the merge, and ran the test (null: not known). */
async function gateOf(
  read: ReadRows,
  repo: string,
  pr: number | null,
  beforeIso: string,
  test: string | null,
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
    const n = (await one('SELECT count(*) AS n FROM results x JOIN runs r ON r.id = x.run_id JOIN tests t ON t.id = x.test_id WHERE r.ci_run = ? AND t.name = ?', ciRun, test))?.n;
    ranTest = Number(n ?? 0) > 0;
  }
  return { green: true, stale, ranTest };
}
