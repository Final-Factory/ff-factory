/**
 * A `node --test` reporter that prints nothing and keeps one file up to date: the tests that have started and not yet
 * finished, with when each started. scripts/test-watchdog.ts reads it when a run outlives its deadline, so a hung run
 * names its test instead of being cancelled at the job's timeout with no log (w906: two Windows CI jobs hung that way).
 *
 *   node --test --test-reporter=spec --test-reporter-destination=stdout \
 *     --test-reporter=./scripts/test-inflight-reporter.ts --test-reporter-destination=stdout <files>
 *
 * The file is $FF_TEST_INFLIGHT; without it the reporter writes no file. Each test file is also a test of its own here
 * (named by its path): one still listed with nothing under it means its tests are done and its process does not exit
 * (an open handle: a socket, a timer, a child process).
 *
 * On GitHub Actions it also prints an `::error` annotation for each failing test (w7063): CI's unit-test jobs print the
 * failing tests' summary above a coverage table thousands of lines long, so the job page said only "Process completed
 * with exit code 1", and a day of failed runs (a flaky test, a red main, a PR's own lint failure) read as runners that
 * crashed with no failing test. The annotation names the test, its file and line, and the first line of its error.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface InflightTest {
  file?: string;
  name: string;
  nesting: number;
  since: number;
}

interface TestEventData {
  file?: string;
  line?: number;
  column?: number;
  name: string;
  nesting: number;
}

interface TestFailData extends TestEventData {
  details?: { error?: { message?: string; failureType?: string; cause?: unknown; exitCode?: number | null; signal?: string | null } };
}

/**
 * How a test file's process ended, for a file that failed with no failing test of its own (w11658): node says only 'test
 * failed' there, and childFenceStart.test.ts died in CI (run 52074762128) with nothing to tell a crash from an early exit.
 */
export function endedHow(err: { exitCode?: number | null; signal?: string | null } | undefined): string {
  if (err?.signal) return ` (its process was ended by ${err.signal}, with no failing test: a crash, or a kill from outside)`;
  if (typeof err?.exitCode === 'number') return ` (its process exited with code ${err.exitCode}, with no failing test)`;
  return '';
}

/** GitHub stops showing a step's error annotations after 10; a few past that still say how many there were. */
export const MAX_ANNOTATIONS = 20;

const escData = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s: string) => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/**
 * The `::error` workflow command for a failed test, or undefined for a parent whose own code passed (its failing
 * subtest has its own line). The file is relative to cwd, as GitHub links it to the repository.
 */
export function failAnnotation(d: TestFailData, cwd: string): string | undefined {
  const err = d.details?.error;
  if (err?.failureType === 'subtestsFailed') return undefined;
  const cause = err?.cause;
  const raw = (cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined) ?? err?.message ?? '';
  const first = raw.split('\n').find((l) => l.trim()) ?? 'failed';
  const message = `${d.name}: ${first.trim().slice(0, 300)}${endedHow(err)}`;
  const file = d.file ? path.relative(cwd, d.file.startsWith('file:') ? new URL(d.file).pathname : d.file).split(path.sep).join('/') : '';
  const props = [file && `file=${escProp(file)}`, file && d.line ? `line=${d.line}` : '', `title=${escProp('Test failed')}`].filter(Boolean);
  return `::error ${props.join(',')}::${escData(message)}\n`;
}

const keyOf = (d: TestEventData) => `${d.file ?? ''}:${d.line ?? ''}:${d.column ?? ''}:${d.nesting}:${d.name}`;

export function track(running: Map<string, InflightTest>, type: string, d: TestEventData, now: number): boolean {
  if (type === 'test:dequeue') running.set(keyOf(d), { file: d.file, name: d.name, nesting: d.nesting, since: now });
  // test:complete, not only pass and fail (w8173): node 24 sends a file's own entry no test:pass, so every file stayed
  // listed as running from its start to the end of the run (388 of 391 at the end of a run that passed, measured), and
  // the watchdog named hundreds of "running" files after the last one had ended. test:complete comes when a test ends,
  // in the order they end; pass and fail come in file order, behind every file before it.
  else if (type === 'test:pass' || type === 'test:fail' || type === 'test:complete') running.delete(keyOf(d));
  else return false;
  return true;
}

export default async function* inflightReporter(source: AsyncIterable<{ type: string; data?: unknown }>): AsyncGenerator<string> {
  const out = process.env.FF_TEST_INFLIGHT;
  const running = new Map<string, InflightTest>();
  const annotate = !!process.env.GITHUB_ACTIONS;
  let failed = 0;
  for await (const e of source) {
    if (annotate && e.type === 'test:fail' && e.data) {
      const line = failAnnotation(e.data as TestFailData, process.cwd());
      if (line && ++failed <= MAX_ANNOTATIONS) yield line;
    }
    if (!out || !e.data || !track(running, e.type, e.data as TestEventData, Date.now())) continue;
    try {
      fs.writeFileSync(out, JSON.stringify([...running.values()]));
    } catch {
      // the watchdog only reads it; a failed write leaves the last one
    }
  }
  if (failed > MAX_ANNOTATIONS) yield `::error title=Test failed::${failed} tests failed; the first ${MAX_ANNOTATIONS} are annotated, the rest are in the log's failing tests list\n`;
  yield '';
}
