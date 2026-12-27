// w11691: what a red run's log says failed, for the message that wakes its worker (server/blockerWatch.ts) and for
// `ff-pr merge` on red (machine/prFlow.ts). Both named only the run, so every worker read the log again to find the lines
// ffu's gate already prints (tools/ci-runners/inherited.py there: whether the pull request broke the test, or main did).
//
// GitHub's log shows `::error title=X::message` as `##[error]message` (the title is lost), so the verdicts are told by their
// messages. Nothing here reads GitHub.

import { causeLines, tempLeakIn, tempLeakText, withoutPassedTests } from './ciLog.ts';

/** At most this many lines in one message, each clipped to LINE_MAX. */
export const VERDICT_LINES_MAX = 8;
const LINE_MAX = 300;

/** The gate's verdict on one failing test. `inherited`, `runner` and `flake` are not the pull request's; the rest may be. */
export type VerdictKind = 'inherited' | 'runner' | 'flake' | 'own' | 'unknown' | 'slow' | 'intermittent';
export interface TestVerdict {
  test: string;
  kind: VerdictKind;
}
const EXCUSED: ReadonlySet<VerdictKind> = new Set(['inherited', 'runner', 'flake']);

const VERDICTS: readonly [VerdictKind, RegExp][] = [
  ['inherited', /^(\S+) fails at main's tip \w+ too: main is red on it, not this pull request/],
  ['own', /^(\S+) passes at main's tip \w+: this pull request breaks it/],
  ['unknown', /^(\S+) could not be run at main's tip \w+: counted as this pull request's/],
  ['runner', /^(\S+) ran out of time here and passes at main's tip \w+ in the same program: this pull request changes neither/],
  ['slow', /^(\S+) ran out of time here and passes at main's tip \w+: this pull request made it slow or hang/],
  ['flake', /^(\S+) failed in the parallel run \(solo rerun was skipped\) but passes when run alone at HEAD/],
  ['intermittent', /^(\S+) failed in this run, then passed alone on the same commit, and passes at main's tip \w+/],
];

/** Lines that name no failure of their own: the shell's exit code, cargo's summary, and the hash check's planted fault. */
const NOISE = /^##\[error\]Process completed with exit code \d+|^##\[error\]fp-math .*de13466e|^error: (test failed, to rerun|\d+ targets? failed)/;
const FAILED_LINE = /^##\[error\]|^error(\[[^\]]*\]|\([^)]*\))?:|^test (?!result:).* FAILED|^temp leak check: the command left/;

/** One log line without what `gh run view --log-failed` ("job<TAB>step<TAB>") and GitHub (its timestamp) put before it, and without colours. */
export function bareLine(line: string): string {
  return line
    .replace(/^[^\t]*\t[^\t]*\t(?=\uFEFF?\d{4}-\d\d-\d\dT)/, '')
    .replace(/^\uFEFF/, '')
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trimEnd();
}

const verdictOf = (line: string): TestVerdict | undefined => {
  const said = line.replace(/^##\[(?:error|warning)\]/, '');
  if (said === line) return undefined;
  for (const [kind, re] of VERDICTS) {
    const m = re.exec(said);
    if (m) return { test: m[1], kind };
  }
  return undefined;
};

/** The lines of a log worth a closer look: a log is tens of thousands of lines, and this runs in the portal's process. */
const toldLines = (log: string): string[] => told(withoutPassedTests(log.split('\n')));
const told = (lines: readonly string[]): string[] => lines.filter((l) => /##\[|error|FAILED|inherited:|temp leak check:/.test(l)).map(bareLine);

/** The failure lines among a log's told lines, each once, in order (a test's running time does not make it another line). */
function failureLines(lines: readonly string[]): string[] {
  const out = new Map<string, string>();
  for (const l of lines) {
    if (NOISE.test(l) || !(FAILED_LINE.test(l) || verdictOf(l))) continue;
    const said = l.replace(/ <[\d.]+s>$/, '');
    if (!out.has(said)) out.set(said, said);
  }
  return [...out.values()];
}

/** The lines of a failed run's log that say what failed, the gate's verdicts first; none when it prints none we know. */
export function verdictLines(log: string): string[] {
  // The gate may give its verdicts in a step after the one that failed; every other line counts only in the failed step (w11744).
  const verdicts = failureLines(toldLines(log)).filter((l) => verdictOf(l));
  const cause = causeLines(log);
  const leak = log.includes('temp leak check: the command left') ? tempLeakIn(cause.map(bareLine)) : undefined;
  const rest = failureLines(told(cause)).filter((l) => !verdicts.includes(l));
  return [...verdicts, ...rest.map((l) => (leak && l.startsWith('temp leak check: the command left') ? tempLeakText(leak) : l))].map((l) => l.replace(/^##\[(?:error|warning)\]/, '')).map((l) => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX - 1)}…` : l));
}

/** `lines` cut to VERDICT_LINES_MAX, the last saying how many were left out. */
export function capLines(lines: readonly string[]): string[] {
  const each = [...new Set(lines)];
  return each.length <= VERDICT_LINES_MAX ? each : [...each.slice(0, VERDICT_LINES_MAX), `(${each.length - VERDICT_LINES_MAX} more in the log)`];
}

/** A test's own path, without its crate and program: "ffu-client/ffu::near::tests::x" → "near::tests::x". */
const pathOf = (test: string) => test.replace(/^[^:]*\/[^:]*::/, '');
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whether `text` names the test, by its last name alone or with modules before it, which must then be the test's own. */
export function namesTestIn(text: string, test: string): boolean {
  const short = test.split('::').pop()!;
  const path = `::${test.replace(/^.*\//, '')}`.toLowerCase();
  return [...text.matchAll(new RegExp(`(?<![A-Za-z0-9_])((?:\\w+::)*)${escape(short)}(?![A-Za-z0-9_])`, 'gi'))].some((m) => path.endsWith(`::${m[0].toLowerCase()}`));
}
/** Whether `text` names `name` as a whole word. */
export const namesWord = (text: string, name: string): boolean => !!name && new RegExp(`(?<![A-Za-z0-9_])${escape(name)}(?![A-Za-z0-9_])`, 'i').test(text);

/**
 * The failing tests of a failed job when its log shows EVERY failure is not the pull request's; undefined otherwise, and
 * whenever that is not plain: a test with no verdict or one that may be the pull request's, a test program that failed as a
 * whole, tests the gate stopped before checking, a suite that ran out of time, or an error line that names none of those tests.
 * A job whose failures are all main's own (`inherited`) is let pass by the gate, so when it is red all the same, something
 * the gate gave no verdict on failed: one `runner` or `flake` verdict must be there to be why it is red. So must one exit code.
 */
export function notThisPrs(log: string): string[] | undefined {
  const lines = toldLines(log);
  if (lines.some((l) => /^inherited: (?:stopping early|the suite timed out|the check at main's tip failed|.*the red stays)/.test(l))) return undefined;
  const verdicts = lines.map(verdictOf).filter((v): v is TestVerdict => !!v);
  const tests = [...new Set(verdicts.map((v) => v.test))];
  if (!tests.length || verdicts.some((v) => !EXCUSED.has(v.kind)) || tests.some((t) => !/::\w+$/.test(t))) return undefined;
  if (!verdicts.some((v) => v.kind !== 'inherited') || lines.filter((l) => /^##\[error\]Process completed with exit code/.test(l)).length > 1) return undefined;
  const said = lines.map((l) => /^inherited: (\d+) failing tests; each runs at main's tip/.exec(l)?.[1]).filter(Boolean);
  if (said.length !== 1 || Number(said[0]) !== tests.length) return undefined;
  return failureLines(lines).every((l) => tests.some((t) => namesWord(l, pathOf(t)))) ? tests : undefined;
}
