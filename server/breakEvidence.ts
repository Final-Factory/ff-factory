// Evidence about a main-line break read from text (w10304): which pull request a merged fix or revert blames, which tests it
// names, and the compile error in a failed job's log. Pure functions; server/ciMetricsCollect.ts stores what they find and
// server/mainBreaks.ts reads it.

/** What a pull request's own words say it repairs, kept as JSON in ci_prs.blames. */
export interface PrBlames {
  /** Pull requests it names as the cause, in the order named. */
  prs: number[];
  /** Test-like names (snake_case) anywhere in it. */
  tests: string[];
  /** Its first lines say it repairs a build that does not compile. */
  compile: boolean;
}

/** A cause is stated up front (title, first lines) or under a cause heading; a "since #N" deep in the text is an aside. */
const LEAD_CHARS = 450;
const REF = String.raw`(?:[\w.-]+\/)?(?:[\w.-]+ ?)?#(\d{1,6})\b`;
const CUE_RE = new RegExp(
  String.raw`\b(?:since|after|reverts?|caused by|broken (?:by|in|since)|broke (?:in|with)|introduced (?:by|in)|regress(?:ed|ion) (?:by|in|from|since)|from merging)[\s*\`"(]*(?:PR |pull request )?${REF}`,
  'gi',
);
/** The text under "### Cause" or "## Root Cause", up to the next heading. */
const SECTION_RE = /^#{1,6} *(?:root )?cause[^\n]*\n([\s\S]*?)(?=\n#{1,6} |$(?![\s\S]))/gim;
/** In such a section: the pull request named first thing, and each that a list item begins with (two that clash). */
const SECTION_FIRST_RE = new RegExp(String.raw`^[^#]{0,80}?${REF}`);
const SECTION_ITEM_RE = /^\s*(?:[-*]|\d+\.) (?:\*\*)?(?:PR |pull request )?#(\d{1,6})\b/gim;
const TEST_NAME_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+){2,}\b/g;
const COMPILE_RE = /\b(?:compil(?:e|es|ed|ing|ation)|E0\d{3}|CS\d{4})\b/i;
const REVERT_BRANCH_RE = /^revert-(\d{1,6})-/;

export function blamesOf(title: string | null, body: string | null, branch: string | null): PrBlames {
  const text = `${title ?? ''}\n${body ?? ''}`.replaceAll('\r', '');
  const prs: number[] = [];
  const add = (n: string | undefined) => {
    const v = Number(n);
    if (v > 0 && !prs.includes(v)) prs.push(v);
  };
  add(REVERT_BRANCH_RE.exec(branch ?? '')?.[1]);
  for (const m of text.slice(0, LEAD_CHARS).matchAll(CUE_RE)) add(m[1]);
  for (const [, section] of text.matchAll(SECTION_RE)) {
    add(SECTION_FIRST_RE.exec(section!)?.[1]);
    for (const m of section!.matchAll(SECTION_ITEM_RE)) add(m[1]);
  }
  const tests = [...new Set([...text.matchAll(TEST_NAME_RE)].map((m) => m[0]).filter((t) => t.length >= 12))];
  return { prs: prs.slice(0, 8), tests: tests.slice(0, 40), compile: COMPILE_RE.test(text.slice(0, LEAD_CHARS)) };
}

/** ci_prs.blames back from its JSON; empty for null or anything unreadable. */
export function readBlames(json: unknown): PrBlames {
  if (typeof json === 'string' && json) {
    try {
      const v = JSON.parse(json) as Partial<PrBlames>;
      return { prs: (v.prs ?? []).map(Number).filter((n) => n > 0), tests: (v.tests ?? []).map(String), compile: !!v.compile };
    } catch {
      /* unreadable: no evidence */
    }
  }
  return { prs: [], tests: [], compile: false };
}

/** GitHub's timestamp in front of a log line, and terminal colours anywhere in it. */
// eslint-disable-next-line no-control-regex
const LOG_NOISE_RE = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z |\x1b\[[0-9;]*m/g;
/** A rustc run that ended for the machine's reasons, not the code's; a "metadata stub" is what a killed compiler leaves its dependents (w11455). */
const MACHINE_RE = /linking with|No space left|os error|out of memory|memory allocation|signal: \d|only metadata stub found/i;

/**
 * The compile error that failed a job, or null: rustc's "could not compile X due to N previous errors" (a compiler killed by
 * the machine says no "due to"), or Unity's failed script compilation. Answers the first error's line.
 */
export function compileErrorIn(log: string): string | null {
  const rust = log.includes('could not compile');
  const unity = /Scripts have compiler errors|compilationhadfailure: True/i.test(log);
  if (!rust && !unity) return null;
  let first: string | null = null;
  for (const raw of log.split('\n')) {
    if (!raw.includes('error')) continue;
    const line = raw.replace(LOG_NOISE_RE, '').trim();
    if (unity) {
      const cs = /error CS\d{4}: .*/.exec(line);
      if (cs) return cs[0].slice(0, 200);
    }
    if (!rust) continue;
    if (line.startsWith('error: could not compile ')) {
      if (!/ due to (?:\d+|one) previous error/.test(line)) continue;
      if (first && !MACHINE_RE.test(first)) return first.slice(0, 200);
      first = null;
    } else if (/^error\[E\d{4}\]: /.test(line) ? !first || MACHINE_RE.test(first) : !first && line.startsWith('error: ')) {
      // Crates build side by side: a coded error replaces a machine's line another crate printed before it.
      first = line;
    }
  }
  return null;
}

/** How a red main run's tests did when its runner ran each failed one once more, alone (ffu's run_tests_parallel.py, w8151). */
export interface RerunVerdicts {
  /** Test name -> on how many jobs' legs it failed and then passed alone. */
  passed: Record<string, number>;
  /** Tests that failed again alone on any leg. */
  failed: string[];
}

const RERUN_ALONE_RE = /run_tests_parallel: rerun alone: (.+): (passed|FAILED) \(/;
const FLAKY_ITEM_RE = /\bFFU-FLAKY (\{.*\})/;

/**
 * The runner's verdicts in one job log: its "rerun alone" lines and the FFU-FLAKY items it prints for the same reruns. A test it
 * could not run again, or a binary with too many failures to rerun, has no line of these forms and so no verdict.
 */
export function rerunVerdictsIn(log: string): RerunVerdicts {
  const lines: Record<string, number> = {};
  const items: Record<string, number> = {};
  const failed = new Set<string>();
  if (!log.includes('rerun alone: ') && !log.includes('FFU-FLAKY ')) return { passed: {}, failed: [] };
  const add = (to: Record<string, number>, test: string, passed: boolean) => {
    if (passed) to[test] = (to[test] ?? 0) + 1;
    else failed.add(test);
  };
  for (const raw of log.split('\n')) {
    const line = RERUN_ALONE_RE.exec(raw);
    if (line) add(lines, line[1]!, line[2] === 'passed');
    const json = FLAKY_ITEM_RE.exec(raw)?.[1];
    if (!json) continue;
    try {
      const item = JSON.parse(json) as { test?: unknown; verdict?: unknown };
      if (typeof item.test === 'string' && typeof item.verdict === 'string') add(items, item.test, item.verdict !== 'broken');
    } catch {
      /* a cut line says nothing */
    }
  }
  const passed: Record<string, number> = {};
  for (const test of new Set([...Object.keys(lines), ...Object.keys(items)])) passed[test] = Math.max(lines[test] ?? 0, items[test] ?? 0);
  return { passed, failed: [...failed] };
}

/** ffu's inherited.py ran a failed test again at the first parent of the pull request's merge, which it always calls "main's tip". */
const TIP_RE = /(?:^|[\s\]])(\S+) (passes|fails) at main's tip ([0-9a-f]{7,40})\b(?! \()/;

/** What one job log says of a pull request's failed tests at its base (w11144). The base may be another pull request's branch. */
export function tipVerdictsIn(log: string): { test: string; passes: boolean; base: string }[] {
  if (!log.includes(" at main's tip ")) return [];
  return log.split('\n').flatMap((raw) => {
    const m = TIP_RE.exec(raw);
    return m ? [{ test: m[1]!.replace(/^##\[\w+\]/, ''), passes: m[2] === 'passes', base: m[3]! }] : [];
  });
}

/** The verdicts of a run's jobs together. */
export function joinReruns(all: readonly RerunVerdicts[]): RerunVerdicts {
  const passed: Record<string, number> = {};
  for (const v of all) for (const [test, n] of Object.entries(v.passed)) passed[test] = (passed[test] ?? 0) + n;
  return { passed, failed: [...new Set(all.flatMap((v) => v.failed))] };
}

/** ci_runs.reruns as noted, or null when the run's logs have not been read or named no rerun. */
export function readReruns(json: unknown): RerunVerdicts | null {
  if (typeof json !== 'string' || !json) return null;
  try {
    const v = JSON.parse(json) as RerunVerdicts;
    return v && typeof v.passed === 'object' && Array.isArray(v.failed) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Evidence that a job hit a step or suite time limit, read from the runner's or GitHub Actions' own limit message
 * (never from duration alone; w11419). Kept as JSON in ci_runs.step_timeout.
 */
export interface StepTimeoutEvidence {
  /** The runner's or GitHub Actions' own time-limit message. */
  reason: string;
  /** Test binaries/programs still running when cut off (e.g. "ffu-ui/test/bounds"). */
  cutOffPrograms: string[];
  /** Individual tests still running when cut off (e.g. "bounds::the_rendered_build_menu_stays_in_its_bounds"). */
  cutOffTests: string[];
  /** True when a named test failed in the job before the time limit (not merely killed IN FLIGHT by the timeout). */
  failedBeforeLimit: boolean;
}

// eslint-disable-next-line no-control-regex
const SCRIPT_ECHO_RE = /^\x1b\[36;1m/;
const SUITE_TIMEOUT_RE = /run_tests_parallel: (?:whole suite|FAILED: suite) timed out after \d+(?:\.\d+)?s \(limit \d+(?:\.\d+)?s\)/;
const GH_STEP_TIMEOUT_RE = /##\[error\](?:The action '.*?' has timed out after \d+ minutes?\.|The job running on runner .*? has exceeded the maximum execution time of \d+ minutes?\.)/;
const STILL_RUNNING_HEADER_RE = /run_tests_parallel: still running when suite timed out/;
const STILL_RUNNING_ITEM_RE = /^\s*-\s+([^:]+?)(?::\s*(.+))?$/;
const TRAILING_SECS_RE = /\s*\(\d+(?:\.\d+)?s\)$/;
const RUST_FAILED_TEST_RE = /^test (\S+) \.\.\. FAILED\b/;
const STDOUT_HEADER_RE = /^---- (\S+) stdout ----$/;
const IN_FLIGHT_TIMEOUT_RE = /IN FLIGHT\b.*\bwhen binary was killed by run_tests_parallel timeout/;
const UNITY_NAMED_FAIL_RE = /^\s*FAIL: |result="Failed"/;

/**
 * Detect a step/suite time-limit hit in one job log from the runner's or GitHub Actions' own limit message (w11419).
 * Returns null if no time-limit message appears (a single test hitting its per-test timeout is not a suite/step limit).
 */
export function stepTimeoutIn(log: string): StepTimeoutEvidence | null {
  if (!log.includes('timed out') && !log.includes('maximum execution time')) return null;
  let reason: string | null = null;
  const cutOffPrograms = new Set<string>();
  const cutOffTests = new Set<string>();
  const inFlightTests = new Set<string>();
  const failedTests: string[] = [];
  let inStillRunning = false;
  let curStdoutTest: string | null = null;
  let unityNamedFail = false;

  for (const raw of log.split(/\r?\n/)) {
    const withoutTs = raw.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, '');
    if (SCRIPT_ECHO_RE.test(withoutTs)) continue;
    const line = withoutTs.replace(LOG_NOISE_RE, '');
    const trimmed = line.trim();

    if (!reason) {
      const m = SUITE_TIMEOUT_RE.exec(trimmed) ?? GH_STEP_TIMEOUT_RE.exec(trimmed);
      if (m) reason = m[0].replace(/^##\[error\]/, '').slice(0, 200);
    }

    if (STILL_RUNNING_HEADER_RE.test(trimmed)) {
      inStillRunning = true;
      continue;
    }
    if (inStillRunning) {
      const item = STILL_RUNNING_ITEM_RE.exec(line);
      if (item && /^\s+-\s+/.test(line)) {
        const prog = item[1]!.replace(TRAILING_SECS_RE, '').trim();
        if (prog) cutOffPrograms.add(prog);
        if (item[2]) {
          for (const part of item[2].split(',')) {
            const t = part.replace(TRAILING_SECS_RE, '').trim();
            if (t) cutOffTests.add(t);
          }
        }
        continue;
      }
      inStillRunning = false;
    }

    const sh = STDOUT_HEADER_RE.exec(trimmed);
    if (sh) {
      curStdoutTest = sh[1]!;
      continue;
    }
    if (curStdoutTest) {
      if (IN_FLIGHT_TIMEOUT_RE.test(trimmed)) {
        inFlightTests.add(curStdoutTest);
        curStdoutTest = null;
        continue;
      }
      if (trimmed === 'failures:' || trimmed.startsWith('test result:')) curStdoutTest = null;
    }

    const rf = RUST_FAILED_TEST_RE.exec(trimmed);
    if (rf) failedTests.push(rf[1]!);
    if (UNITY_NAMED_FAIL_RE.test(trimmed)) unityNamedFail = true;
  }

  if (!reason) return null;

  const reruns = rerunVerdictsIn(log);
  const passedAlone = new Set(Object.keys(reruns.passed));
  const wasPassedAlone = (name: string) => passedAlone.has(name) || [...passedAlone].some((p) => p.endsWith(`::${name}`));
  const failedBeforeLimit =
    unityNamedFail ||
    reruns.failed.length > 0 ||
    failedTests.some((t) => !inFlightTests.has(t) && !cutOffTests.has(t) && !wasPassedAlone(t));

  return {
    reason,
    cutOffPrograms: [...cutOffPrograms],
    cutOffTests: [...cutOffTests],
    failedBeforeLimit,
  };
}

/** Combine step-timeout evidence from multiple jobs of the same run. */
export function joinStepTimeouts(a: StepTimeoutEvidence, b: StepTimeoutEvidence): StepTimeoutEvidence {
  return {
    reason: a.reason || b.reason,
    cutOffPrograms: [...new Set([...a.cutOffPrograms, ...b.cutOffPrograms])],
    cutOffTests: [...new Set([...a.cutOffTests, ...b.cutOffTests])],
    failedBeforeLimit: a.failedBeforeLimit || b.failedBeforeLimit,
  };
}

/** ci_runs.step_timeout back from JSON, or null when not read or no step time limit was hit. */
export function readStepTimeout(json: unknown): StepTimeoutEvidence | null {
  if (typeof json !== 'string' || !json) return null;
  try {
    const v = JSON.parse(json) as Partial<StepTimeoutEvidence>;
    if (!v || typeof v.reason !== 'string' || !v.reason) return null;
    return {
      reason: v.reason,
      cutOffPrograms: Array.isArray(v.cutOffPrograms) ? v.cutOffPrograms.map(String) : [],
      cutOffTests: Array.isArray(v.cutOffTests) ? v.cutOffTests.map(String) : [],
      failedBeforeLimit: !!v.failedBeforeLimit,
    };
  } catch {
    return null;
  }
}
