// w11744: which lines of a failed CI job's log may name why it failed. A log holds every step of its job and the output of
// every test, and tests print faults on purpose: ffu run 52169923389's "test (Windows)" failed in its temp leak check, and was
// blamed on "ffu: the GPU is out of memory", which a passing test printed in a later step that passed. Two rules, no test names:
//  1. only the failed step's lines count, when the job or the log says which step failed;
//  2. what a test program printed counts for nothing when all its tests passed ("test result: ok").
// Nothing here reads GitHub.

/** A job's step as GitHub's jobs API gives it, its times in either spelling the callers keep. */
export interface LogStep {
  conclusion: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

/** What may stand before a line: `gh run view --log-failed`'s "job<TAB>step<TAB>", a byte order mark, GitHub's timestamp. */
const PREFIX = String.raw`^(?:[^\t]*\t[^\t]*\t)?\uFEFF?(?:(\d{4}-\d\d-\d\dT[\d:.]+Z) ?)?`;
const STEP_START = new RegExp(String.raw`${PREFIX}(?:##\[group\]Run |Post job cleanup\.)`);
const STEP_FAILED = new RegExp(String.raw`${PREFIX}##\[error\]Process completed with exit code \d+`);
const BINARY_START = new RegExp(String.raw`${PREFIX}\s*running \d+ tests?\s*$`);
const TEST_RESULT = new RegExp(String.raw`${PREFIX}\s*test result: (ok|FAILED)\.`);
const TEST_OK = new RegExp(String.raw`${PREFIX}test \S+ \.\.\. ok\b`);
/** A process that says this dies of it, so it may stand by chance before another test's line in a program that never finished. */
const FATAL = /memory allocation of \d+ bytes failed|\(os error 145[35]\)|paging file is too small/i;

/**
 * `lines` without what a passing test printed (rule 2), and, in a program that failed or died, without the line right before a passing test's own
 * (not an `##[error]` line, which in such a program may be the failing test's). */
export function withoutPassedTests(lines: readonly string[]): string[] {
  const out: string[] = [];
  /** Where in `out` the open test program began, or -1. */
  let from = -1;
  for (const l of lines) {
    if (l.includes('running ') && BINARY_START.test(l)) from = out.length;
    else if (from >= 0 && l.includes('test result: ')) {
      const said = TEST_RESULT.exec(l)?.[2];
      if (said === 'ok') out.length = from;
      if (said) from = -1;
    } else if (from >= 0 && l.includes(' ... ok') && TEST_OK.test(l)) {
      const before = out[out.length - 1];
      if (out.length > from + 1 && !FATAL.test(before!) && !before!.includes('##[error]') && !/\btest \S+ \.\.\. /.test(before!)) out.pop();
    }
    out.push(l);
  }
  return out;
}

/**
 * The lines of the steps that failed (rule 1): those the job says failed, by their times, else those that end in the runner's
 * "Process completed with exit code N". The whole log when neither tells (an action that failed, a runner that died).
 */
function failedStepLines(lines: readonly string[], steps: readonly LogStep[] | undefined): readonly string[] {
  const sections: { from: number; to: number; at: number; marked: boolean }[] = [];
  let cur = { from: 0, to: lines.length, at: NaN, marked: false };
  lines.forEach((l, i) => {
    const start = l.includes('##[group]Run ') || l.includes('Post job cleanup.') ? STEP_START.exec(l) : null;
    if (start) {
      cur.to = i;
      sections.push(cur);
      cur = { from: i, to: lines.length, at: Date.parse(start[1] ?? ''), marked: false };
    } else if (l.includes('##[error]Process completed') && STEP_FAILED.test(l)) cur.marked = true;
  });
  sections.push(cur);
  // GitHub gives a step's times in whole seconds, so the next step's start may read as inside this one: the marker decides there.
  const spans = (steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => [Date.parse(s.startedAt ?? ''), Date.parse(s.completedAt ?? '') + 1000] as const);
  const known = spans.length > 0 && spans.every(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
  const inFailed = known ? sections.filter((s) => spans.some(([a, b]) => s.at >= a && s.at < b)) : [];
  const pool = inFailed.length ? inFailed : sections;
  const marked = pool.filter((s) => s.marked);
  const failed = marked.length ? marked : inFailed;
  return failed.length ? failed.flatMap((s) => lines.slice(s.from, s.to)) : lines;
}

/** The lines of a failed job's log that may name its cause, as they stand in it. */
export function causeLines(log: string, steps?: readonly LogStep[]): string[] {
  return withoutPassedTests(failedStepLines(log.split(/\r?\n/), steps));
}

/** What ffu's tools/check_temp_leaks.sh found left in the temp folder of the command it ran. */
export interface TempLeak {
  count: number;
  /** The names of what was left, without the folder they were in; the script prints 50 at most. */
  entries: string[];
}
const LEAK = /^temp leak check: the command left (\d+) entries in its temp folder (.*?):?$/;

/** The temp leak check's finding among bare lines (no timestamp, no colours), or undefined. */
export function tempLeakIn(bare: readonly string[]): TempLeak | undefined {
  const i = bare.findIndex((l) => LEAK.test(l));
  if (i < 0) return undefined;
  const count = Number(LEAK.exec(bare[i]!)![1]);
  const entries: string[] = [];
  for (const l of bare.slice(i + 1, i + 1 + Math.min(count, 50))) {
    if (!l.trim() || /^(?:Make each scratch|##\[)/.test(l)) break;
    entries.push(l.trim().split(/[\\/]/).filter(Boolean).pop() ?? l.trim());
  }
  return { count, entries };
}

/** "temp leak check: 1 entry left behind: ffu-save-unreadable-KPoVyM" */
export function tempLeakText(k: TempLeak): string {
  const shown = k.entries.slice(0, 5);
  const more = k.count - shown.length;
  return `temp leak check: ${k.count} ${k.count === 1 ? 'entry' : 'entries'} left behind${shown.length ? `: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}` : ''}`;
}
