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
  /**
   * Test name -> on how many jobs' legs the runner's own FFU-FLAKY item says the failure did not block (`blocks: false`, w11782).
   * A leg that only has the "rerun alone" line, or an item that cannot be read, is not counted. Absent: noted before w11782.
   */
  nonBlocking?: Record<string, number>;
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
  const nonBlocking: Record<string, number> = {};
  const failed = new Set<string>();
  if (!log.includes('rerun alone: ') && !log.includes('FFU-FLAKY ')) return { passed: {}, nonBlocking, failed: [] };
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
      const item = JSON.parse(json) as { test?: unknown; verdict?: unknown; blocks?: unknown };
      if (typeof item.test !== 'string' || typeof item.verdict !== 'string') continue;
      add(items, item.test, item.verdict !== 'broken');
      if (item.blocks === false && item.verdict !== 'broken') nonBlocking[item.test] = (nonBlocking[item.test] ?? 0) + 1;
    } catch {
      /* a cut line says nothing */
    }
  }
  const passed: Record<string, number> = {};
  for (const test of new Set([...Object.keys(lines), ...Object.keys(items)])) passed[test] = Math.max(lines[test] ?? 0, items[test] ?? 0);
  return { passed, nonBlocking, failed: [...failed] };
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
  const sum = (of: (v: RerunVerdicts) => Record<string, number>) => {
    const total: Record<string, number> = {};
    for (const v of all) for (const [test, n] of Object.entries(of(v))) total[test] = (total[test] ?? 0) + n;
    return total;
  };
  return { passed: sum((v) => v.passed), nonBlocking: sum((v) => v.nonBlocking ?? {}), failed: [...new Set(all.flatMap((v) => v.failed))] };
}

/**
 * Whether the run's own runner says `test`, failed on `legsFailed` legs, was flaky and blocked nothing on every one of them (w11782).
 * A verdict missing on one leg leaves it a real failure. Verdicts noted before w11782 kept no `blocks`: on main every test that
 * passed alone is non-blocking (ffu tools/ci-runners/flaky.py), so for those the pass alone stands in for it.
 */
export function isNonBlockingFlake(v: RerunVerdicts | null, test: string, legsFailed: number): boolean {
  return !!v && legsFailed > 0 && !v.failed.includes(test) && ((v.nonBlocking ?? v.passed)[test] ?? 0) >= legsFailed;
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

/** What one job log says of failures the graphics card caused, not the code (w11629). */
export interface JobEnvironment {
  /** The marker's kind and first words, without the process list it ends with; null: no marker. */
  reason: string | null;
  /** Failed tests of the test programs that carry the marker, as test history names them. */
  explained: string[];
  /** Failed tests of test programs without it. */
  unexplained: string[];
  /** The marker accounts for everything the job names as failed. */
  only: boolean;
}

/** The same for a red main run's jobs together, kept as JSON in ci_runs.environment. */
export interface EnvironmentEvidence {
  reason: string;
  /** Tests that failed only in test programs with the marker, in any job. */
  tests: string[];
  /** Every failed job failed for the marker's reason, or for another fault of its machine. */
  only: boolean;
  /** Jobs whose log could not be read: the cause then stays what it would be without this evidence. */
  unreadable: number[];
}

/** ffu's gpu_mem.py prints it behind the failed test program's own output. "programs-did-not-start" is another matter and not read. */
const ENVIRONMENT_RE = /^(?:##\[error\])?FFU_ENVIRONMENT_FAILURE ((?:gpu-out-of-memory|gpu-hung-on-a-full-card): .*)/;
const UNIT_HEADER_RE = /^\s+Running (\S+) (test|lib|bin) (\S+) \(/;
const UNIT_TIMEOUT_RE = /^(?:##\[error\])?run_tests_parallel: (\S+) (test|lib|bin) (\S+): (\S+) timed out after /;
const RUNNER_LINE_RE = /^(?:##\[error\])?run_tests_parallel: /;
const FAILED_LIST_RE = /^(?:##\[error\])?run_tests_parallel: FAILED: (.*)/;
const STEP_FAILED_RE = /^##\[error\]Process completed with exit code \d+/;

/**
 * Which failures of one ffu job the graphics card explains (w11629). run_tests_parallel.py prints each test program's section
 * whole: its "Running" line, its tests, then the marker when the card failed it. So the marker speaks for that program's failed
 * tests and no others, and the closing FAILED list says whether anything else failed.
 */
export function jobEnvironmentIn(log: string): JobEnvironment {
  interface Section {
    /** `<crate>/<target>` */
    unit: string;
    merged: boolean;
    marked: boolean;
    failed: string[];
  }
  const sections: Section[] = [];
  const timedOut: { unit: string; merged: boolean; test: string }[] = [];
  const loose: string[] = [];
  const listed: string[] = [];
  let reason: string | null = null;
  let failedSteps = 0;
  let cur: Section | null = null;
  const unitOf = (crate: string, shown: string) => ({ unit: `${crate}/${shown.replace(/^it::/, '')}`, merged: shown.startsWith('it::') });
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.replace(LOG_NOISE_RE, '');
    const head = UNIT_HEADER_RE.exec(line);
    if (head) {
      cur = { ...unitOf(head[1]!, head[3]!), marked: false, failed: [] };
      sections.push(cur);
      continue;
    }
    const test = RUST_FAILED_TEST_RE.exec(line)?.[1];
    if (test) {
      if (cur) cur.failed.push(test);
      else loose.push(test);
      continue;
    }
    const marker = cur ? ENVIRONMENT_RE.exec(line)?.[1] : undefined;
    if (marker) {
      cur!.marked = true;
      reason ??= marker.replace(/ \(.*/, '').slice(0, 200);
      continue;
    }
    if (STEP_FAILED_RE.test(line)) failedSteps++;
    if (!RUNNER_LINE_RE.test(line)) continue;
    // A line of the runner's own ends the section: what a test run again alone prints after it belongs to no program above.
    cur = null;
    const late = UNIT_TIMEOUT_RE.exec(line);
    if (late) timedOut.push({ ...unitOf(late[1]!, late[3]!), test: late[4]! });
    const list = FAILED_LIST_RE.exec(line)?.[1];
    if (list) listed.push(...failedItems(list));
  }
  const nameOf = (s: { unit: string; merged: boolean }, test: string) => {
    const target = `${s.unit.split('/')[1]}::`;
    return `${s.unit}::${s.merged && test.startsWith(target) ? test.slice(target.length) : test}`;
  };
  const markedUnits = new Set(sections.filter((s) => s.marked).map((s) => s.unit));
  const explained = new Set<string>();
  const unexplained = new Set<string>();
  for (const s of sections) {
    for (const t of s.failed) (s.marked ? explained : unexplained).add(nameOf(s, t));
    if (s.marked) explained.add(`${s.unit}::(binary)`);
  }
  for (const t of timedOut) (markedUnits.has(t.unit) ? explained : unexplained).add(nameOf(t, t.test));
  const known = [...explained, ...unexplained];
  for (const t of loose) if (!known.some((n) => n.endsWith(`/${t}`) || n.endsWith(`::${t}`))) unexplained.add(t);
  let other = false;
  for (const item of listed) {
    const unit = /^(\S+)\/(?:test|lib|bin)\/(\S+)$/.exec(item);
    if (unit) {
      const name = `${unit[1]}/${unit[2]}`;
      if (markedUnits.has(name)) continue;
      other = true;
      if (![...unexplained].some((n) => n.startsWith(`${name}::`))) unexplained.add(`${name}::(binary)`);
    } else if (!item.startsWith('suite timed out')) other = true; // the time limit names no failing test: a program hung on a full card uses it up
  }
  return {
    reason,
    explained: [...explained],
    unexplained: [...unexplained],
    only: reason !== null && listed.length > 0 && !other && unexplained.size === 0 && failedSteps <= 1,
  };
}

/** `a/test/b (exit 1: timed out: x (limit 9s); peak 55 MB); doctests` -> `a/test/b`, `doctests`. */
function failedItems(list: string): string[] {
  let s = list;
  for (let was = ''; was !== s; ) {
    was = s;
    s = s.replace(/\s*\([^()]*\)/g, '');
  }
  return s.split(';').map((x) => x.trim()).filter(Boolean);
}

/**
 * The evidence of a red run (w11629), or null when no log carries the marker and all were read. `excused`: the job failed for
 * another fault of its machine. `green`: the job passed, so only its failed tests count (they passed when run again alone).
 */
export function joinEnvironment(jobs: readonly { env: JobEnvironment; excused?: boolean; green?: boolean }[], unreadable: readonly number[]): EnvironmentEvidence | null {
  const red = jobs.filter((j) => !j.green);
  const reason = red.map((j) => j.env.reason).find(Boolean) ?? '';
  if (!reason && !unreadable.length) return null;
  const elsewhere = jobs.flatMap((j) => j.env.unexplained);
  const isElsewhere = (t: string) => elsewhere.some((u) => u === t || t.endsWith(`/${u}`) || t.endsWith(`::${u}`));
  const explained = [...new Set(red.flatMap((j) => j.env.explained))];
  return {
    reason,
    tests: explained.filter((t) => !isElsewhere(t)),
    only: !!reason && !explained.some(isElsewhere) && red.every((j) => j.env.only || !!j.excused),
    unreadable: [...unreadable],
  };
}

/** ci_runs.environment back from JSON, or null when not read or nothing was noted. */
export function readEnvironment(json: unknown): EnvironmentEvidence | null {
  if (typeof json !== 'string' || !json) return null;
  try {
    const v = JSON.parse(json) as Partial<EnvironmentEvidence>;
    return {
      reason: typeof v.reason === 'string' ? v.reason : '',
      tests: Array.isArray(v.tests) ? v.tests.map(String) : [],
      only: v.only === true,
      unreadable: Array.isArray(v.unreadable) ? v.unreadable.map(Number) : [],
    };
  } catch {
    return null;
  }
}
