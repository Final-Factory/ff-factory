// The per-test history (w4922, docs/test-history.md): every game-repo test run FF Factory can see, test by test, in one
// SQLite database, <dataDir>/test-history.db. The CI runs come from their artifacts (server/testHistoryCi.ts): the merge gate
// and the release's "Test results for editmode", the master batch's "Master batch results" with its verdict. A worker's runs in
// its sandbox's editor come from the game repo's Assets/Editor/TestHistoryRecorder.cs, whose files the machine daemon sends
// (machine/testHistorySpool.ts). Nobody records anything by hand.
//
// Since w7904 FFU's Rust tests too (Final-Factory/ffu; lothsahn: "record FFU's tests in the ledger too: every PR, main and
// local run, with times and flaky labels"): ffu's tools/run_tests_parallel.py and FF Factory's cargo runner in every ffu slot
// (machine/ffuTestRunner.ts) write the same local record, CI uploads it as `ffu-test-results-*` artifacts, and every test
// row carries its repository (tests.repo). An FFU test's name is `<package>/<target>::<module path>::<test>`.
//
// Every failure gets a label once what happened next shows it (labelFailures):
// - fp (false positive): it passed again with nothing changed (a re-run, the master batch's confirm), or after only the
//   test or files outside the game changed, and no other change (main moving under a pull request) could be what fixed it;
// - detect (correct failure detection): the master batch's bisect named the merge that broke it, or it passed again after
//   only game code changed;
// - unknown: the evidence cannot say (both changed, the base moved, it never ran again). Never a guess.
// The ready-made queries and a read-only SQL route (queryTestHistory) answer which tests are slow, which are noisy and which
// ever catch anything. The database only suggests: removing or changing a test is a person's call.
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { failureNames, osOfMode, testsOfFailure, type TestFailure, type TestPass } from './trunkHold.ts';
import { DatabaseSync } from 'node:sqlite';
import type { GateTuning } from './gateTuning.ts';
import type { SpendStore } from './spend.ts';
import { readEnvironment, readReruns, type RerunVerdicts } from './breakEvidence.ts';
import { buildScoreboard, deriveMainBreaks, formatScoreboardText } from './ciMetrics.ts';
import type { MainCommit } from './mergeCoverage.ts';
import { readMainRun } from './linuxGpuRun.ts';
import { MAIN_BREAK_CAUSE_LABEL, mainRunText, MERGE_BREAK_CAUSES, NO_CULPRIT_LABEL } from '../shared/ciMetrics.ts';

export const TEST_HISTORY_FILE = 'test-history.db';
/** Per-test results are kept this long (a failing run's until its failures are labelled); the failures and their labels for good. */
export const KEEP_RESULTS_DAYS = 60;
/** The per-test, per-day rollup: what the queries count; a year of it. */
export const KEEP_DAYS_DAYS = 365;
/** w10240: CI step rows are kept this long (~1.5 MB/day across both repos); jobs 180 d, runs & PRs 365 d. */
export const KEEP_CI_STEPS_DAYS = 60;
export const KEEP_CI_JOBS_DAYS = 180;
export const KEEP_CI_RUNS_DAYS = 365;
/** w10994: main's commits; the scoreboard looks 8 days back. */
export const KEEP_MAIN_COMMITS_DAYS = 30;
/** A failure that nothing has decided after this long is labelled unknown. */
export const DECIDE_WITHIN_DAYS = 7;
const DAY = 86_400_000;
const MAX_MESSAGE = 600;

/** Who set a label, ranked: 0 the labeller ("auto"), 1 a worker ("worker:<session>"), 2 a person ("person:<name>"). */
export function labelRank(by: string | null | undefined): number {
  if (!by || by === 'auto') return 0;
  return by.startsWith('worker:') ? 1 : 2;
}

/** The game repo, every test's repository before w7904 and the default of a run that names none. */
export const GAME_REPO = 'Final-Factory/FinalFactory';
/** FFU, the Rust engine (w7904). */
export const FFU_REPO = 'Final-Factory/ffu';
const REPO_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** A repository as a person names it: "ffu", "FinalFactory" or "owner/name"; undefined when it is none. */
export function repoNamed(r: string | undefined): string | undefined {
  const t = r?.trim();
  if (!t) return undefined;
  const full = t.includes('/') ? t : `Final-Factory/${t}`;
  if (!REPO_NAME.test(full)) return undefined;
  return full.toLowerCase() === FFU_REPO.toLowerCase() ? FFU_REPO : full.toLowerCase() === GAME_REPO.toLowerCase() ? GAME_REPO : full;
}

/** A repository's main line: ffu's is main, the game repo's master. */
export function mainBranchOf(repo: string | null | undefined): string {
  return repo === FFU_REPO ? 'main' : 'master';
}

export type Source = 'pr-gate' | 'master-batch' | 'release' | 'ci-other' | 'local';
export const SOURCES = ['pr-gate', 'master-batch', 'release', 'ci-other', 'local'] as const satisfies readonly Source[];
export type Outcome = 'pass' | 'fail' | 'skip' | 'inconclusive';
export type Label = 'fp' | 'detect' | 'unknown';

export interface TestCase {
  name: string;
  outcome: Outcome;
  ms: number;
  categories?: string[];
  message?: string;
}

export interface RunInfo {
  source: Source;
  /** Unique per run: "gh:<run id>:<artifact>" for CI, "local:<machine>/<sandbox>/<file>" for a worker's. */
  key: string;
  repo?: string;
  ciRun?: number;
  attempt?: number;
  sha?: string;
  base?: string;
  pr?: number;
  branch?: string;
  machine?: string;
  sandbox?: string;
  requests?: string[];
  sessions?: string[];
  /**
   * A local run's tagging (tagFor in index.ts): "session" (the worker session that ran it, from its own environment),
   * "sandbox" (the one worker in the editor's sandbox), "shared" (several workers there: all named), "none" (no worker
   * known: untagged). Unset for CI.
   */
  tagged?: 'session' | 'sandbox' | 'shared' | 'none';
  started?: string;
  finished: string;
  mode?: string;
  verdict?: string;
  /** A local run's fingerprint: each path that differs from its base, with its blob hash or "deleted". */
  changes?: Record<string, string> | null;
  url?: string;
  /**
   * w8158: an ffu record file read from a CI artifact. A file is one run wherever it is found: a Windows runner kept earlier
   * jobs' records in its upload folder, and later artifacts carried them again. The artifact that wrote it (the oldest that
   * holds it) is the one kept.
   */
  ciFile?: { file: string; artifact: number };
}

/** w8158: what dedupeCiFiles removed: runs counted again from a record file already counted, and their failures. */
export interface CiFileDedupe {
  files: number;
  dropped: number;
  failures: number;
  /** Dropped runs whose passes could not be taken out of test_days (every copy a master batch's, which keeps only failures). */
  inexact: number;
}

/**
 * The test's class: its full name without the method and its arguments ("Ns.Class.Method(1)" → "Ns.Class"); an FFU test's
 * module path ("ffu-sim/ffu_sim::belt::tests::moves" → "ffu-sim/ffu_sim::belt::tests").
 */
export function classOf(name: string): string {
  // only the name before its arguments: a game test's case can hold `::` ("Ns.Class.Method(\"a::b\")")
  const bare = name.includes('(') ? name.slice(0, name.indexOf('(')) : name;
  if (bare.includes('::')) return bare.slice(0, bare.lastIndexOf('::'));
  const i = bare.lastIndexOf('.');
  return i > 0 ? bare.slice(0, i) : bare;
}

// ---------------------------------------------------------------- what a change touched

export type PathKind = 'test' | 'game' | 'other';

/**
 * A changed path's kind: the tests' own folders, the rest of the game (Assets, Packages, ProjectSettings), or neither. FFU's
 * (w7904): a crate's tests/ folder, a tests.rs or *_test(s).rs file, fuzz/ and the expected outputs (golden/ hashes and
 * traces, a crate's golden/ images, lavapipe-captures/ images) are tests; the rest of crates/, the data the engine loads (art/, looks/: the part of
 * ffu's tools/ci-runners/gate_select.py DATA_DIRS the engine loads), Cargo.toml, Cargo.lock and the toolchain are the game; tools/, .github/ and
 * docs/ are neither.
 */
export function pathKind(p: string): PathKind {
  const f = p.replace(/\\/g, '/');
  if (/^crates\/[^/]+\/(tests|benches)\//.test(f) || /(^|\/)(tests|[\w-]+_tests?)\.rs$/.test(f) || /(^|\/)tests\/[^/]*\.rs$/.test(f) || /^(fuzz|golden|lavapipe-captures)\//.test(f) || /^crates\/[^/]+\/golden\//.test(f)) return 'test';
  if (/^(crates|art|looks)\//.test(f) || /^(Cargo\.(toml|lock)|rust-toolchain(\.toml)?|\.cargo\/config\.toml)$/.test(f)) return 'game';
  if (/^Assets\/(Tests|TestsSlow|Scripts\/PlayModeTests)\//.test(f) || /^Assets\/.*\/(Tests|Editor\/Tests)\//.test(f)) return 'test';
  if (/^(Assets|Packages|ProjectSettings)\//.test(f)) return 'game';
  return 'other';
}

const LINT = 'ffu-lint/';

/**
 * The label a failure earns from the files that changed between it and the next run where the test passed. No change: the
 * same code passed, so the failure was the run's (flaky, environment, timing). Only the tests (and files outside the game):
 * the test was what got fixed. Only game code: the test caught a real problem in it. Both: nobody can say which. `test`: an
 * ffu-lint test reads the repository's own files (tests, workflows, tools, docs), so a change there may be what fixed it (w11789).
 */
export function labelFromChange(paths: readonly string[] | undefined, again: string, test?: string): { label: Label; reason: string } {
  if (!paths) return { label: 'unknown', reason: `passed ${again}, but what changed in between could not be read` };
  const kinds = new Set(paths.map(pathKind));
  const shown = (k: PathKind) => paths.filter((p) => pathKind(p) === k).slice(0, 3).join(', ');
  if (!paths.length) return { label: 'fp', reason: `passed ${again} with nothing changed (flaky, timing or environment)` };
  if (kinds.has('test') && kinds.has('game')) return { label: 'unknown', reason: `passed ${again} after both tests and game code changed (${shown('test')}; ${shown('game')})` };
  if (kinds.has('game')) return { label: 'detect', reason: `passed ${again} after only game code changed (${shown('game')})` };
  if (test?.startsWith(LINT)) return { label: 'unknown', reason: `passed ${again} after files this lint test may read changed (${paths.slice(0, 3).join(', ')})` };
  if (kinds.has('test')) return { label: 'fp', reason: `passed ${again} after only the tests changed (${shown('test')}): the test was fixed, not the game` };
  return { label: 'fp', reason: `passed ${again} after only files outside the game changed (${shown('other')})` };
}

/**
 * The dirty paths of a local run's fingerprint that are the failing test's own source file (w5457): the class name is the file
 * name ("Ns.PanelsHiddenHintTest.Case(1)" → ".../PanelsHiddenHintTest.cs"; a nested class's outer class names the file), or
 * the first part of a partial class's file name (w5480: "BlueprintProjectorTests.W5254.cs", "DockingGlideTest.W5370.cs", the
 * game repo's way to add a request's cases to a class; w5254 wrote its cases there and the failures stayed fp).
 */
export function ownSourceIn(test: string, paths: Iterable<string>): string[] {
  if (test.split('(')[0]!.includes('::')) return ownRustSourceIn(test, paths);
  const cls = classOf(test);
  const name = (cls.slice(cls.lastIndexOf('.') + 1).split('+')[0] ?? '').toLowerCase();
  if (!name) return [];
  return [...paths].filter((p) => {
    if (!/\.cs$/i.test(p)) return false;
    const file = p.slice(p.lastIndexOf('/') + 1, -3).toLowerCase();
    return file === name || file.startsWith(`${name}.`);
  });
}

/**
 * An FFU test's own source files among paths (w7904): `pkg/target::a::b::tests::name` is in a file named after its innermost
 * module that is not a tests module (`b.rs`, `b/mod.rs`, `b/tests.rs`), or, with no module, the target's own file
 * (`tests/<target>.rs` of an integration test).
 */
export function ownRustSourceIn(test: string, paths: Iterable<string>): string[] {
  const parts = test.split('::');
  const target = (parts[0] ?? '').slice((parts[0] ?? '').indexOf('/') + 1);
  const mods = parts.slice(1, -1).filter((m) => !/^tests?$/.test(m));
  const name = (mods.at(-1) ?? target).toLowerCase();
  if (!name) return [];
  const inTests = parts.slice(1, -1).some((m) => /^tests?$/.test(m));
  return [...paths].filter((p) => {
    const f = p.replace(/\\/g, '/').toLowerCase();
    if (!f.endsWith('.rs')) return false;
    const file = f.slice(f.lastIndexOf('/') + 1, -3);
    const dir = f.slice(0, f.lastIndexOf('/'));
    const up = dir.slice(dir.lastIndexOf('/') + 1);
    return file === name || ((file === 'mod' || (inTests && /^tests?$/.test(file))) && up === name);
  });
}

/**
 * w5457: a local failure the test's own author earned. The run was a worker's while it wrote or edited that test (its source is
 * dirty in the failing run, or differs from the passing run), so the pass that followed says nothing about flakiness. Answers
 * the label to give, or undefined when the test's source was not in play. Gap: a stale import or compile (a reverted asset not
 * re-imported, a probe built before recompiling) changes no file, so it still reads as "nothing changed" and stays fp; nothing
 * the runs record tells it apart, so the byRate list can still carry such a test until a worker relabels it by hand.
 */
export function beingWritten(test: string, failing: Record<string, string> | null | undefined, between: readonly string[] | undefined): { label: Label; reason: string } | undefined {
  const own = ownSourceIn(test, [...Object.keys(failing ?? {}), ...(between ?? [])]);
  if (!own.length) return undefined;
  return { label: 'unknown', reason: `the test was being written or edited (${own.slice(0, 2).join(', ')} was changed in the local run or before the next pass), so the pass says nothing about flakiness` };
}

/** The paths whose content differs between two local fingerprints of the same base. */
export function changedBetween(a: Record<string, string>, b: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const [p, h] of Object.entries(a)) if (b[p] !== h) out.add(p);
  for (const p of Object.keys(b)) if (!(p in a)) out.add(p);
  return [...out].sort();
}

// ---------------------------------------------------------------- reading results

const ATTR = /([\w-]+)="([^"]*)"/g;
const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, '&');

function nunitOutcome(result: string): Outcome {
  if (result === 'Passed') return 'pass';
  if (result === 'Failed') return 'fail';
  if (result === 'Skipped') return 'skip';
  return 'inconclusive';
}

/** The test cases of an NUnit 3 results file (Unity's -testResults, the merge gate's and the master batch's XML). */
export function parseNunit(xml: string): TestCase[] {
  const out: TestCase[] = [];
  const open = /<test-case\s([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = open.exec(xml))) {
    const attrs: Record<string, string> = {};
    for (const a of m[1]!.matchAll(ATTR)) attrs[a[1]!] = unxml(a[2]!);
    const name = attrs.fullname;
    if (!name) continue;
    const tc: TestCase = { name, outcome: nunitOutcome(attrs.result ?? ''), ms: Math.round(Number(attrs.duration ?? 0) * 1000) || 0 };
    if (!m[2]) {
      const end = xml.indexOf('</test-case>', open.lastIndex);
      const body = end < 0 ? '' : xml.slice(open.lastIndex, end);
      const cats = [...body.matchAll(/<property\s+name="Category"\s+value="([^"]*)"/g)].map((c) => unxml(c[1]!));
      if (cats.length) tc.categories = cats;
      if (tc.outcome === 'fail') {
        const msg = /<message>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))\s*<\/message>/.exec(body);
        const text = (msg?.[1] ?? (msg?.[2] ? unxml(msg[2]) : '')).trim();
        if (text) tc.message = text.slice(0, MAX_MESSAGE);
      }
      if (end >= 0) open.lastIndex = end;
    }
    out.push(tc);
  }
  return out;
}

const OUTCOMES = new Set<Outcome>(['pass', 'fail', 'skip', 'inconclusive']);
const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.slice(0, max) : undefined);

/** A local record as TestHistoryRecorder.cs writes it; undefined when it is not one. */
export interface LocalRecord {
  info: Omit<RunInfo, 'source' | 'key'>;
  tests: TestCase[];
  machineName?: string;
  project?: string;
  /** The worker session whose shell started the run (FF_SESSION_ID; a batch run), or its temp folder's ffa-<id>. */
  session?: string;
  /** The run never finished: its recorder's running file, sent once it went stale (the editor crashed or was killed). */
  running: boolean;
  /** How many tests the run set out to run (0: not known). */
  planned: number;
}

/** The session id in a worker temp folder's name (`.../ffa-<id>`, server/cleanup.ts sessionTempDir). */
export function sessionOfTemp(tmp: string | undefined): string | undefined {
  const m = tmp ? /(?:^|[\\/])ffa-([\w-]{4,40})[\\/]*$/.exec(tmp) : null;
  return m?.[1];
}

export function parseLocalRecord(text: string): LocalRecord | undefined {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!j || typeof j !== 'object' || j.version !== 1 || !Array.isArray(j.tests)) return undefined;
  const tests: TestCase[] = [];
  for (const t of j.tests as Record<string, unknown>[]) {
    const name = str(t?.name, 1000);
    const outcome = t?.outcome as Outcome;
    if (!name || !OUTCOMES.has(outcome)) continue;
    const tc: TestCase = { name, outcome, ms: typeof t.ms === 'number' && Number.isFinite(t.ms) ? Math.max(0, Math.round(t.ms)) : 0 };
    if (Array.isArray(t.categories)) tc.categories = t.categories.filter((c): c is string => typeof c === 'string').slice(0, 20);
    const msg = str(t.message, MAX_MESSAGE);
    if (msg) tc.message = msg;
    tests.push(tc);
  }
  const finished = str(j.finished, 40);
  if (!finished || !Number.isFinite(Date.parse(finished))) return undefined;
  let changes: Record<string, string> | null = null;
  if (j.changes && typeof j.changes === 'object' && !j.changesTruncated) {
    changes = {};
    for (const [p, h] of Object.entries(j.changes as Record<string, unknown>)) if (typeof h === 'string') changes[p.slice(0, 400)] = h.slice(0, 64);
  }
  const running = j.status === 'running';
  const planned = typeof j.planned === 'number' && Number.isFinite(j.planned) ? Math.max(0, Math.round(j.planned)) : 0;
  const session = (str(j.session, 40) || undefined) ?? sessionOfTemp(str(j.tmp, 400));
  // w7904: ffu's records name their repository; the game's recorder names none.
  const repo = repoNamed(str(j.repo, 140));
  return {
    info: {
      ...(repo ? { repo } : {}),
      finished: new Date(finished).toISOString(),
      started: str(j.started, 40),
      sha: str(j.head, 40),
      base: str(j.base, 40),
      branch: str(j.branch, 200),
      mode: str(j.mode, 20),
      changes,
      ...(running ? { verdict: `incomplete: ${tests.length} of ${planned || '?'} tests finished before the run stopped` } : {}),
    },
    tests,
    machineName: str(j.machine, 100),
    project: str(j.project, 400),
    ...(session && /^[\w-]+$/.test(session) ? { session } : {}),
    running,
    planned,
  };
}

// ---------------------------------------------------------------- the database

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS tests(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, class TEXT NOT NULL, categories TEXT,
  performance INTEGER NOT NULL DEFAULT 0, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, repo TEXT);
CREATE INDEX IF NOT EXISTS tests_class ON tests(class);
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, key TEXT NOT NULL UNIQUE, repo TEXT, ci_run INTEGER, attempt INTEGER,
  sha TEXT, base TEXT, pr INTEGER, branch TEXT, machine TEXT, sandbox TEXT, requests TEXT, sessions TEXT, tagged TEXT,
  started TEXT, finished TEXT NOT NULL, mode TEXT, tests INTEGER NOT NULL, passed INTEGER NOT NULL, failed INTEGER NOT NULL,
  skipped INTEGER NOT NULL, total_ms INTEGER NOT NULL, verdict TEXT, changes TEXT, url TEXT, recorded TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runs_line ON runs(source, branch, finished);
CREATE INDEX IF NOT EXISTS runs_finished ON runs(finished);
CREATE INDEX IF NOT EXISTS runs_ci_run ON runs(ci_run);
CREATE TABLE IF NOT EXISTS results(
  run_id INTEGER NOT NULL, test_id INTEGER NOT NULL, outcome TEXT NOT NULL, ms INTEGER NOT NULL,
  PRIMARY KEY(run_id, test_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS results_test ON results(test_id, run_id);
CREATE TABLE IF NOT EXISTS test_days(
  day TEXT NOT NULL, source TEXT NOT NULL, test_id INTEGER NOT NULL, runs INTEGER NOT NULL, passes INTEGER NOT NULL,
  fails INTEGER NOT NULL, total_ms INTEGER NOT NULL, max_ms INTEGER NOT NULL,
  PRIMARY KEY(day, source, test_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS test_days_test ON test_days(test_id, day);
CREATE TABLE IF NOT EXISTS failures(
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, test_id INTEGER NOT NULL, message TEXT,
  label TEXT, reason TEXT, labelled_by TEXT, labelled_at TEXT, UNIQUE(run_id, test_id));
CREATE INDEX IF NOT EXISTS failures_test ON failures(test_id);
CREATE INDEX IF NOT EXISTS failures_pending ON failures(label);
CREATE TABLE IF NOT EXISTS coverage(class TEXT NOT NULL, type TEXT NOT NULL, PRIMARY KEY(class, type)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS coverage_type ON coverage(type);
CREATE TABLE IF NOT EXISTS run_starts(key TEXT PRIMARY KEY, sessions TEXT, requests TEXT, tagged TEXT NOT NULL, at TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ci_seen(artifact_id INTEGER PRIMARY KEY, status TEXT, tries INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ci_files(file TEXT PRIMARY KEY, run_id INTEGER NOT NULL, artifact INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS relabel_log(
  batch TEXT NOT NULL, failure_id INTEGER NOT NULL, test TEXT NOT NULL, old_label TEXT, old_reason TEXT, old_by TEXT, old_at TEXT,
  new_label TEXT NOT NULL, new_reason TEXT NOT NULL, at TEXT NOT NULL, reverted_at TEXT, PRIMARY KEY(batch, failure_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS main_verdicts(
  repo TEXT NOT NULL, sha TEXT NOT NULL, verdict TEXT NOT NULL, culprit TEXT, pr INTEGER, why TEXT, at TEXT NOT NULL, PRIMARY KEY(repo, sha)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS gate_tuning(day TEXT PRIMARY KEY, at TEXT NOT NULL, summary TEXT NOT NULL, json TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ci_runs(
  repo TEXT NOT NULL, run_id INTEGER NOT NULL, attempt INTEGER NOT NULL, workflow TEXT NOT NULL, name TEXT,
  event TEXT NOT NULL, reason TEXT NOT NULL, branch TEXT, sha TEXT, pr INTEGER, request TEXT,
  status TEXT NOT NULL, conclusion TEXT, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT,
  queue_s INTEGER, run_s INTEGER, runner_s INTEGER, green_key TEXT, url TEXT, recorded TEXT NOT NULL, compile_error TEXT, machine_kill TEXT, reruns TEXT, step_timeout TEXT, environment TEXT, temp_leak TEXT,
  PRIMARY KEY(repo, run_id, attempt)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ci_runs_created ON ci_runs(repo, created_at);
CREATE INDEX IF NOT EXISTS ci_runs_pr ON ci_runs(repo, pr);
CREATE INDEX IF NOT EXISTS ci_runs_reason ON ci_runs(repo, reason, created_at);
CREATE TABLE IF NOT EXISTS ci_reason_changes(
  repo TEXT NOT NULL, run_id INTEGER NOT NULL, attempt INTEGER NOT NULL, old_reason TEXT NOT NULL, new_reason TEXT NOT NULL,
  why TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(repo, run_id, attempt)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ci_jobs(
  repo TEXT NOT NULL, job_id INTEGER NOT NULL, run_id INTEGER NOT NULL, attempt INTEGER NOT NULL,
  name TEXT NOT NULL, status TEXT NOT NULL, conclusion TEXT, runner TEXT, computer TEXT,
  created_at TEXT, started_at TEXT, completed_at TEXT, queue_s INTEGER, run_s INTEGER, cache_hit INTEGER,
  PRIMARY KEY(repo, job_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ci_jobs_run ON ci_jobs(repo, run_id, attempt);
CREATE INDEX IF NOT EXISTS ci_jobs_started ON ci_jobs(repo, started_at);
CREATE TABLE IF NOT EXISTS ci_steps(
  repo TEXT NOT NULL, job_id INTEGER NOT NULL, run_id INTEGER NOT NULL, attempt INTEGER NOT NULL,
  step_num INTEGER NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL, conclusion TEXT,
  started_at TEXT, completed_at TEXT, run_s INTEGER,
  PRIMARY KEY(repo, job_id, step_num)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ci_steps_run ON ci_steps(repo, run_id, attempt);
CREATE INDEX IF NOT EXISTS ci_steps_cat ON ci_steps(repo, category);
CREATE TABLE IF NOT EXISTS ci_prs(
  repo TEXT NOT NULL, pr INTEGER NOT NULL, title TEXT, branch TEXT, base TEXT, head_sha TEXT, merge_sha TEXT,
  request TEXT, author TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL, merged_at TEXT, closed_at TEXT, updated_at TEXT NOT NULL, blames TEXT,
  PRIMARY KEY(repo, pr)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ci_prs_merged ON ci_prs(repo, merged_at);
CREATE INDEX IF NOT EXISTS ci_prs_branch ON ci_prs(repo, branch);
CREATE INDEX IF NOT EXISTS ci_prs_request ON ci_prs(request, merged_at);
CREATE TABLE IF NOT EXISTS ci_main_commits(
  repo TEXT NOT NULL, sha TEXT NOT NULL, parents TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY(repo, sha)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ci_main_commits_at ON ci_main_commits(repo, at);
CREATE TABLE IF NOT EXISTS ci_markers(
  id INTEGER PRIMARY KEY, repo TEXT NOT NULL, at TEXT NOT NULL, pr INTEGER, request TEXT,
  label TEXT NOT NULL, by TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ci_markers_repo ON ci_markers(repo, at);
CREATE TABLE IF NOT EXISTS ci_metric_history(
  day TEXT NOT NULL, repo TEXT NOT NULL, metric_id TEXT NOT NULL, value REAL NOT NULL,
  sample_n INTEGER NOT NULL DEFAULT 0, recorded TEXT NOT NULL,
  PRIMARY KEY(day, repo, metric_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ci_metric_history_metric ON ci_metric_history(repo, metric_id, day);
`;

export type Row = Record<string, string | number | null>;

const PENDING_FROM = `SELECT f.id, f.run_id AS runId, t.name AS test, t.id AS testId, r.source, r.repo, r.sha, r.base, r.branch, r.machine, r.sandbox, r.finished, r.changes, r.ci_run AS ciRun, r.mode
  FROM failures f JOIN runs r ON r.id = f.run_id JOIN tests t ON t.id = f.test_id WHERE f.label IS NULL`;
const PENDING_SQL = `${PENDING_FROM} ORDER BY r.finished LIMIT ?`;
const PENDING_BY_ID_SQL = `${PENDING_FROM} AND f.id IN (SELECT value FROM json_each(?))`;

/** A later pass of the failed test on its line, as nextOnLine finds it. The join order is fixed: a line's later runs are few, a test's results are many. */
const passedLater = (line: string) => `EXISTS (SELECT 1 FROM runs n INDEXED BY runs_line CROSS JOIN results x ON x.run_id = n.id AND x.test_id = p.test_id
    WHERE ${line} AND n.branch IS p.branch AND n.finished > p.finished AND x.outcome = 'pass')`;
/**
 * w11790: the ids of the pending failures a pass may be able to label, oldest first: the test passed later on the line, the
 * wait is over (finished before ?1), or a main batch's verdict decides it. The rest only wait for a run.
 */
const DECIDABLE_SQL = `WITH p AS MATERIALIZED (
    SELECT f.id, f.test_id, r.source, r.branch, r.machine, r.sandbox, r.finished,
      CASE WHEN r.mode LIKE '%-Linux' THEN '%-Linux' WHEN r.mode LIKE '%-Windows' THEN '%-Windows' WHEN r.mode LIKE '%-macOS' THEN '%-macOS' END AS os
    FROM failures f JOIN runs r ON r.id = f.run_id WHERE f.label IS NULL)
  SELECT p.id FROM p WHERE p.finished < ?1 OR p.source = 'master-batch' OR CASE WHEN p.source = 'local'
    THEN ${passedLater("n.source = 'local' AND n.machine IS p.machine AND n.sandbox IS p.sandbox")}
    ELSE ${passedLater("n.source IN ('pr-gate', 'release', 'ci-other') AND (p.os IS NULL OR n.mode LIKE p.os)")} END
  ORDER BY p.finished, p.id`;

/** The longest the labeller works on the loop before it lets the loop run (w6415: 0.6 to 0.8 s blocks on 2026-11-27). */
const SLICE_MS = 40;

/** A pause for the labeller: the loop runs once the slice is used up, and no label is written while the writer thread writes. */
function breather(h: TestHistory): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since > SLICE_MS) {
      await new Promise<void>((r) => setImmediate(r));
      since = performance.now();
    }
    await h.idle();
  };
}

export interface PendingFailure {
  id: number;
  runId: number;
  test: string;
  testId: number;
  source: Source;
  repo: string | null;
  sha: string | null;
  base: string | null;
  branch: string | null;
  machine: string | null;
  sandbox: string | null;
  finished: string;
  changes: string | null;
  ciRun: number | null;
  mode: string | null;
}

/** What the next run of a failed test on its line shows: the first later pass, and whether any later run exists. */
export interface NextPass {
  runId: number;
  ciRun: number | null;
  source: Source;
  sha: string | null;
  base: string | null;
  finished: string;
  changes: string | null;
}

/** w10240: normalized reason a CI run executed. */
export type CiRunReason = 'pr-gate' | 'recheck' | 'main-batch' | 'culprit' | 'schedule' | 'release' | 'other';
export const CI_RUN_REASONS = ['pr-gate', 'recheck', 'main-batch', 'culprit', 'schedule', 'release', 'other'] as const satisfies readonly CiRunReason[];

/** w10240: normalized step category for cross-repo cost and speed rollups. */
export type CiStepCategory = 'setup' | 'checkout' | 'cache' | 'compile' | 'test' | 'inherited' | 'upload' | 'cleanup' | 'other';

export interface CiStepRecord {
  stepNum: number;
  name: string;
  category: CiStepCategory;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  runS: number | null;
}

export interface CiJobRecord {
  jobId: number;
  name: string;
  status: string;
  conclusion: string | null;
  runner: string | null;
  computer: string | null;
  createdAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  queueS: number | null;
  runS: number | null;
  cacheHit: number | null;
  steps: CiStepRecord[];
}

export interface CiRunRecord {
  repo: string;
  runId: number;
  attempt: number;
  workflow: string;
  name: string | null;
  event: string;
  reason: CiRunReason;
  branch: string | null;
  sha: string | null;
  pr: number | null;
  request: string | null;
  status: string;
  conclusion: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  queueS: number | null;
  runS: number | null;
  runnerS: number | null;
  greenKey: string | null;
  url: string | null;
  jobs: CiJobRecord[];
}

export interface CiPrRecord {
  repo: string;
  pr: number;
  title: string | null;
  branch: string | null;
  base: string | null;
  headSha: string | null;
  mergeSha: string | null;
  request: string | null;
  author: string | null;
  state: string;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  updatedAt: string;
  /** What its text blames, as JSON (server/breakEvidence.ts PrBlames, w10304). */
  blames?: string | null;
}

/** A place in ci_runs by its key: the rows after it are still to read. */
export type RunCursor = { runId: number; attempt: number };

/** w10868: one batch of relabelRechecks: rows changed per day created, the rows it could not decide, and where the next batch starts (null: none left). */
export interface RecheckRelabel {
  changed: Record<string, number>;
  undecided: { runId: number; attempt: number; why: string }[];
  next: RunCursor | null;
}

/** What the writer thread is asked (server/testHistoryWriter.ts): one run to record, or a prune, at the caller's time. */
export type WriterJob =
  | { op: 'addRun'; run: RunInfo; tests: readonly TestCase[] }
  | { op: 'addNunit'; run: RunInfo; xmlFile: string }
  | { op: 'prune'; keepDays: number }
  | { op: 'backupOnce'; to: string; mark: string }
  | { op: 'dedupeCiFiles' }
  | { op: 'addCiRuns'; runs: readonly CiRunRecord[] }
  | { op: 'relabelRechecks'; repo: string; after: RunCursor; limit: number }
  | { op: 'addCiPrs'; prs: readonly CiPrRecord[] }
  | { op: 'addMainCommits'; repo: string; commits: readonly MainCommit[] }
  | { op: 'noteCompileError'; repo: string; runId: number; attempt: number; error: string }
  | { op: 'noteMachineKill'; repo: string; runId: number; attempt: number; reason: string }
  | { op: 'noteReruns'; repo: string; runId: number; attempt: number; reruns: string }
  | { op: 'noteTempLeak'; repo: string; runId: number; attempt: number; leak: string }
  | { op: 'noteStepTimeout'; repo: string; runId: number; attempt: number; timeout: string }
  | { op: 'noteEnvironment'; repo: string; runId: number; attempt: number; environment: string };
export type WriterAsk = { id: number; now: number } & WriterJob;
export type WriterAnswer = { id: number; result?: unknown; error?: string };

/** A read of rows by SQL and arguments: the portal's own reads run apart (allApart), a test's may run inline. */
export type ReadRows = (sql: string, ...args: (string | number | null)[]) => Promise<Row[]>;

export class TestHistory {
  readonly file: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private writer?: Worker;
  private nextAsk = 1;
  private readonly asked = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private quiet: (() => void)[] = [];
  /** The labeller's passes since the start, and the last one that took each failure still pending. */
  private labelPass = 0;
  private readonly tried = new Map<number, number>();

  /** busyMs: how long a statement waits for another connection's write lock (the writer thread waits longer than the loop). */
  constructor(o: { dataDir: string; now?: () => number; file?: string; busyMs?: number }) {
    this.file = o.file ?? path.join(o.dataDir, TEST_HISTORY_FILE);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.now = o.now ?? Date.now;
    this.db = new DatabaseSync(this.file);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = ${Math.round(o.busyMs ?? 5000)};`);
    this.db.exec(SCHEMA);
    // A database made before runs.tagged (#1050's first deploy).
    if (!(this.db.prepare('PRAGMA table_info(runs)').all() as Row[]).some((c) => c.name === 'tagged')) this.db.exec('ALTER TABLE runs ADD COLUMN tagged TEXT');
    // w7904: a database made before tests.repo: every test in it is the game repo's.
    if (!(this.db.prepare('PRAGMA table_info(tests)').all() as Row[]).some((c) => c.name === 'repo')) this.db.exec('ALTER TABLE tests ADD COLUMN repo TEXT');
    // w10304: a database made before a red main run's compile error and a fix's blamed pull requests were kept.
    if (!(this.db.prepare('PRAGMA table_info(ci_runs)').all() as Row[]).some((c) => c.name === 'compile_error')) this.db.exec('ALTER TABLE ci_runs ADD COLUMN compile_error TEXT');
    // w11455: a killed compiler's last line was once kept as a compile error; compileErrorIn never answers it now, so forget it and the run's logs are read again.
    this.db.exec("UPDATE ci_runs SET compile_error = NULL WHERE compile_error LIKE 'error: could not compile %'");
    // w10546: a database made before a red main run's machine/OOM kill was kept.
    if (!(this.db.prepare('PRAGMA table_info(ci_runs)').all() as Row[]).some((c) => c.name === 'machine_kill')) this.db.exec('ALTER TABLE ci_runs ADD COLUMN machine_kill TEXT');
    // w10822: a database made before the runner's rerun-alone verdicts of a red main run were kept.
    if (!(this.db.prepare('PRAGMA table_info(ci_runs)').all() as Row[]).some((c) => c.name === 'reruns')) this.db.exec('ALTER TABLE ci_runs ADD COLUMN reruns TEXT');
    // w11744: a database made before the temp leak check's finding was kept. A machine kill read from the line a passing test
    // prints ("the GPU is out of memory") is forgotten once with it, and those runs' logs are read again.
    if (!(this.db.prepare('PRAGMA table_info(ci_runs)').all() as Row[]).some((c) => c.name === 'temp_leak')) {
      this.db.exec('ALTER TABLE ci_runs ADD COLUMN temp_leak TEXT');
      this.db.exec("UPDATE ci_runs SET machine_kill = NULL WHERE machine_kill LIKE 'resource: %GPU is out of memory%'");
    }
    // w11419: a database made before a red main run's step time-limit hit was kept.
    if (!(this.db.prepare('PRAGMA table_info(ci_runs)').all() as Row[]).some((c) => c.name === 'step_timeout')) this.db.exec('ALTER TABLE ci_runs ADD COLUMN step_timeout TEXT');
    if (!(this.db.prepare('PRAGMA table_info(ci_runs)').all() as Row[]).some((c) => c.name === 'environment')) this.db.exec('ALTER TABLE ci_runs ADD COLUMN environment TEXT');
    if (!(this.db.prepare('PRAGMA table_info(ci_prs)').all() as Row[]).some((c) => c.name === 'blames')) this.db.exec('ALTER TABLE ci_prs ADD COLUMN blames TEXT');
    this.db.prepare('UPDATE tests SET repo = ? WHERE repo IS NULL').run(GAME_REPO);
    this.db.exec('CREATE INDEX IF NOT EXISTS tests_repo ON tests(repo)');
    if (!this.meta('recorded_since')) this.setMeta('recorded_since', new Date(this.now()).toISOString());
  }

  close(): Promise<void> {
    const w = this.writer;
    this.writer = undefined;
    const done = w ? w.terminate().then(() => undefined) : Promise.resolve();
    this.failAsked(new Error('test history closed'));
    this.db.close();
    return done;
  }

  // ------------------------------------------------------------ the writer thread (w6415)
  // A run's inserts (a full suite is about 22,000 cases) took 1 to 13 s on the portal's loop on 2026-11-27. They run in one
  // worker thread on its own connection instead, in one transaction as before (addRun, the same code), one ask at a time in
  // the order asked. The loop's own small writes wait for it (idle) so they never wait on its lock synchronously.

  private writerThread(): Worker {
    if (this.writer) return this.writer;
    const w = new Worker(new URL('./testHistoryWriter.ts', import.meta.url), { workerData: { file: this.file } });
    w.on('message', (m: WriterAnswer) => {
      const p = this.asked.get(m.id);
      if (!p) return;
      this.asked.delete(m.id);
      if (m.error !== undefined) p.reject(new Error(m.error));
      else p.resolve(m.result);
      this.settle();
    });
    const gone = (e: Error) => {
      if (this.writer !== w) return;
      this.writer = undefined;
      this.failAsked(e);
    };
    w.on('error', (e: unknown) => gone(e instanceof Error ? e : new Error(String(e))));
    w.on('exit', (code) => gone(new Error(`test history writer stopped (exit ${code})`)));
    w.unref();
    this.writer = w;
    return w;
  }

  private failAsked(e: Error) {
    const all = [...this.asked.values()];
    this.asked.clear();
    for (const p of all) p.reject(e);
    this.settle();
  }

  private settle() {
    if (this.asked.size) {
      this.writer?.ref();
      return;
    }
    this.writer?.unref();
    const q = this.quiet;
    this.quiet = [];
    for (const f of q) f();
  }

  private ask<T>(a: WriterJob): Promise<T> {
    const id = this.nextAsk++;
    const w = this.writerThread();
    return new Promise<T>((resolve, reject) => {
      this.asked.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.settle();
      w.postMessage({ ...a, id, now: this.now() } as WriterAsk);
    });
  }

  /** Resolves once the writer thread has nothing left to do: then a write on the loop cannot wait for its lock. */
  idle(): Promise<void> {
    if (!this.asked.size) return Promise.resolve();
    return new Promise((r) => this.quiet.push(r));
  }

  /** addRun in the writer thread: the same run, the same rows, one transaction; answers once it is committed. */
  addRunApart(run: RunInfo, tests: readonly TestCase[]): Promise<{ runId: number; added: boolean }> {
    return this.ask({ op: 'addRun', run, tests });
  }

  /**
   * An NUnit results file (CI's artifacts) read, parsed and recorded in the writer thread (its parse held the loop up to
   * 0.9 s on 2026-11-27): answers the run as addRun does and how many cases it held; a missing file records nothing (tests 0).
   */
  addNunitApart(run: RunInfo, xmlFile: string): Promise<{ runId?: number; added: boolean; tests: number }> {
    return this.ask({ op: 'addNunit', run, xmlFile });
  }

  /** prune in the writer thread (a day of old results is hundreds of thousands of rows). */
  pruneApart(keepDays = KEEP_RESULTS_DAYS): Promise<number> {
    return this.ask({ op: 'prune', keepDays });
  }

  /** backupOnce in the writer thread: it reads the whole database. */
  backupOnceApart(to: string, mark: string): Promise<boolean> {
    return this.ask({ op: 'backupOnce', to, mark });
  }

  /**
   * w11632: copy the whole database to `to`, once: `mark` in meta says when it was made. False: it was made before. The copy
   * is whole or not there (written beside it, then renamed), and it is not started without room for it.
   */
  backupOnce(to: string, mark: string): boolean {
    if (this.meta(mark)) return false;
    const tmp = `${to}.tmp`;
    fs.rmSync(tmp, { force: true }); // sync-ok: the writer thread
    const page = this.db.prepare('SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS bytes').get() as Row;
    const disk = fs.statfsSync(path.dirname(to)); // sync-ok: the writer thread
    const [need, free] = [Number(page.bytes) + 2 * 1024 ** 3, disk.bavail * disk.bsize];
    if (free < need) throw new Error(`no room to back up ${this.file}: ${Math.round(free / 1024 ** 2)} MB free, ${Math.round(need / 1024 ** 2)} MB needed`);
    this.db.prepare('VACUUM INTO ?').run(tmp);
    fs.chmodSync(tmp, 0o600); // sync-ok: the writer thread
    fs.renameSync(tmp, to); // sync-ok: the writer thread
    this.setMeta(mark, new Date(this.now()).toISOString());
    return true;
  }

  /** w10240: batch-insert CI runs, jobs and steps in the writer thread so the portal loop never blocks. */
  addCiRunsApart(runs: readonly CiRunRecord[]): Promise<{ runs: number; jobs: number; steps: number }> {
    return this.ask({ op: 'addCiRuns', runs });
  }

  /** w10240: batch-upsert PR metadata in the writer thread. */
  addCiPrsApart(prs: readonly CiPrRecord[]): Promise<number> {
    return this.ask({ op: 'addCiPrs', prs });
  }

  /** addMainCommits in the writer thread. */
  addMainCommitsApart(repo: string, commits: readonly MainCommit[]): Promise<number> {
    return this.ask({ op: 'addMainCommits', repo, commits });
  }

  /** noteCompileError in the writer thread. */
  noteCompileErrorApart(repo: string, runId: number, attempt: number, error: string): Promise<void> {
    return this.ask({ op: 'noteCompileError', repo, runId, attempt, error });
  }

  /** w10304: keep what a red main run's logs say of a compile error; '' = read, none there (null = not read yet). A later read that finds none (the log is gone) keeps what an earlier one found. */
  noteCompileError(repo: string, runId: number, attempt: number, error: string) {
    this.db.prepare("UPDATE ci_runs SET compile_error = coalesce(nullif(?, ''), compile_error, '') WHERE repo = ? AND run_id = ? AND attempt = ?").run(error.slice(0, 200), repo, runId, attempt);
  }

  /** noteMachineKill in the writer thread. */
  noteMachineKillApart(repo: string, runId: number, attempt: number, reason: string): Promise<void> {
    return this.ask({ op: 'noteMachineKill', repo, runId, attempt, reason });
  }

  /** w10546: keep what a red main run's logs say of a machine/OOM kill; '' = read, none there (null = not read yet). */
  noteMachineKill(repo: string, runId: number, attempt: number, reason: string) {
    this.db.prepare("UPDATE ci_runs SET machine_kill = coalesce(nullif(?, ''), machine_kill, '') WHERE repo = ? AND run_id = ? AND attempt = ?").run(reason.slice(0, 200), repo, runId, attempt);
  }

  /** noteReruns in the writer thread. */
  noteRerunsApart(repo: string, runId: number, attempt: number, reruns: string): Promise<void> {
    return this.ask({ op: 'noteReruns', repo, runId, attempt, reruns });
  }

  /** w10822: keep what a red main run's logs say of the tests its runner ran again alone (breakEvidence.ts RerunVerdicts as JSON); '' = read, none there (null = not read yet). A later read that finds none (the log is gone) keeps what an earlier one found. */
  noteReruns(repo: string, runId: number, attempt: number, reruns: string) {
    const isEmpty = (v: RerunVerdicts | null) => !v || (!v.failed.length && !Object.keys(v.passed).length);
    const had = readReruns((this.db.prepare('SELECT reruns FROM ci_runs WHERE repo = ? AND run_id = ? AND attempt = ?').get(repo, runId, attempt) as Row | undefined)?.reruns);
    // Kept from before w11782, and marked as read since, so the run is not read again on every look.
    const keep = reruns && had && !isEmpty(had) && isEmpty(readReruns(reruns)) ? JSON.stringify({ ...had, nonBlocking: had.nonBlocking ?? had.passed }) : reruns;
    this.db.prepare("UPDATE ci_runs SET reruns = coalesce(nullif(?, ''), reruns, '') WHERE repo = ? AND run_id = ? AND attempt = ?").run(keep, repo, runId, attempt);
  }

  /** noteTempLeak in the writer thread. */
  noteTempLeakApart(repo: string, runId: number, attempt: number, leak: string): Promise<void> {
    return this.ask({ op: 'noteTempLeak', repo, runId, attempt, leak });
  }

  /** w11744: keep what the temp leak check of a red main run's failed step found left behind; '' = read, none there (null = not read yet). */
  noteTempLeak(repo: string, runId: number, attempt: number, leak: string) {
    this.db.prepare("UPDATE ci_runs SET temp_leak = coalesce(nullif(?, ''), temp_leak, '') WHERE repo = ? AND run_id = ? AND attempt = ?").run(leak.slice(0, 400), repo, runId, attempt);
  }

  /** noteStepTimeout in the writer thread. */
  noteStepTimeoutApart(repo: string, runId: number, attempt: number, timeout: string): Promise<void> {
    return this.ask({ op: 'noteStepTimeout', repo, runId, attempt, timeout });
  }

  /** w11419: keep what a red main run's logs say of a step time-limit hit (breakEvidence.ts StepTimeoutEvidence as JSON); '' = read, none there (null = not read yet). */
  noteStepTimeout(repo: string, runId: number, attempt: number, timeout: string) {
    this.db.prepare("UPDATE ci_runs SET step_timeout = coalesce(nullif(?, ''), step_timeout, '') WHERE repo = ? AND run_id = ? AND attempt = ?").run(timeout, repo, runId, attempt);
  }

  /** noteEnvironment in the writer thread. */
  noteEnvironmentApart(repo: string, runId: number, attempt: number, environment: string): Promise<void> {
    return this.ask({ op: 'noteEnvironment', repo, runId, attempt, environment });
  }

  /**
   * w11629: keep what a red main run's logs say of failures the graphics card caused, and which logs could not be read
   * (breakEvidence.ts EnvironmentEvidence as JSON); '' = read, none there (null = not read yet). A later read of a log that is
   * gone keeps what an earlier one found.
   */
  noteEnvironment(repo: string, runId: number, attempt: number, environment: string) {
    const had = this.db.prepare('SELECT environment FROM ci_runs WHERE repo = ? AND run_id = ? AND attempt = ?').get(repo, runId, attempt) as Row | undefined;
    const isRead = typeof had?.environment === 'string' && !readEnvironment(had.environment)?.unreadable.length;
    if (isRead && (!environment || readEnvironment(environment)?.unreadable.length)) return;
    this.db.prepare('UPDATE ci_runs SET environment = ? WHERE repo = ? AND run_id = ? AND attempt = ?').run(environment, repo, runId, attempt);
  }

  /**
   * w10304, w10546, w10822, w11419: red main batches since `sinceIso` whose logs no one has read for a compile error, a machine
   * kill, the runner's rerun verdicts, or a step time-limit hit, newest first, with their failed/timed-out jobs and their green
   * ones (a test that failed and then passed alone leaves its job green). w11629: or ffu's for a graphics card's failure, unless
   * main did not compile, which decides the cause by itself. w11782: and ffu's that did not compile, once more, when they were
   * read before the reruns beside a compile error were. w11824: includes cancelled main-batch runs that had at least one failed
   * or timed-out job; cancelled jobs themselves are never read as red.
   */
  unreadRedMainRuns(repo: string, sinceIso: string, limit: number): { runId: number; attempt: number; jobs: number[]; greenJobs: { id: number; name: string }[] }[] {
    const rows = this.db
      .prepare(
        `SELECT r.run_id, r.attempt FROM ci_runs r
          WHERE r.repo = ? AND r.reason = 'main-batch'
            AND (r.conclusion IN ('failure', 'timed_out') OR (r.conclusion = 'cancelled' AND EXISTS (
              SELECT 1 FROM ci_jobs j INDEXED BY ci_jobs_run
               WHERE j.repo = r.repo AND j.run_id = r.run_id AND j.attempt = r.attempt
                 AND j.conclusion IN ('failure', 'timed_out')
            )))
            AND (r.compile_error IS NULL OR r.machine_kill IS NULL OR r.reruns IS NULL OR r.step_timeout IS NULL OR r.temp_leak IS NULL OR (r.environment IS NULL AND r.repo = ? AND r.compile_error = '') OR (r.repo = ? AND r.compile_error <> '' AND instr(r.reruns, '"nonBlocking"') = 0))
            AND r.created_at >= ?
          ORDER BY r.created_at DESC LIMIT ?`,
      )
      .all(repo, FFU_REPO, FFU_REPO, sinceIso, limit) as Row[];
    const jobsOf = this.db.prepare("SELECT job_id, name, conclusion FROM ci_jobs INDEXED BY ci_jobs_run WHERE repo = ? AND run_id = ? AND attempt = ? AND conclusion IN ('failure', 'timed_out', 'success') ORDER BY job_id");
    return rows.map((r) => {
      const jobs = jobsOf.all(repo, Number(r.run_id), Number(r.attempt)) as Row[];
      return {
        runId: Number(r.run_id),
        attempt: Number(r.attempt),
        jobs: jobs.filter((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out').map((j) => Number(j.job_id)),
        greenJobs: jobs.filter((j) => j.conclusion === 'success').map((j) => ({ id: Number(j.job_id), name: String(j.name) })),
      };
    });
  }

  /** w10240: whether a completed (repo, run_id, attempt) is already recorded in ci_runs. */
  hasCiRun(repo: string, runId: number, attempt: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM ci_runs WHERE repo = ? AND run_id = ? AND attempt = ?').get(repo, runId, attempt);
  }

  /**
   * w10240: whether an earlier completed success run on this PR recorded the same green_key (identifies recheck runs). w10983:
   * by the pull request's own runs: left to choose, SQLite reads every run of the repository before `beforeIso` (created_at's index).
   */
  hasPriorGreenKey(repo: string, pr: number, greenKey: string, beforeIso: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM ci_runs INDEXED BY ci_runs_pr WHERE repo = ? AND pr = ? AND green_key = ? AND conclusion = 'success' AND created_at < ? LIMIT 1")
      .get(repo, pr, greenKey, beforeIso);
  }

  /** relabelRechecks in the writer thread. */
  relabelRechecksApart(repo: string, after: RunCursor, limit: number): Promise<RecheckRelabel> {
    return this.ask({ op: 'relabelRechecks', repo, after, limit });
  }

  /**
   * w10868: up to `limit` stored ffu pull request rechecks after `after`, held to classifyRunReason's rule since w10400: a
   * recheck found an earlier green's mark or has an earlier green on the same key; any other is a pr-gate. (Before w10400 a
   * "Merge branch 'main'" head commit alone made one.) The old reason is kept in ci_reason_changes. Any cache_hit value is a
   * mark found (0 in rows from before w10400). A run where no job ran has nothing to show, and the rule calls it a pr-gate.
   */
  relabelRechecks(repo: string, after: RunCursor, limit: number): RecheckRelabel {
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT r.run_id, r.attempt, substr(r.created_at, 1, 10) AS day, r.pr, r.green_key, coalesce(r.runner_s, 0) AS runner_s,
                  EXISTS (SELECT 1 FROM ci_jobs j WHERE j.repo = r.repo AND j.run_id = r.run_id AND j.attempt = r.attempt AND j.cache_hit IS NOT NULL) AS hit,
                  EXISTS (SELECT 1 FROM ci_runs p INDEXED BY ci_runs_pr WHERE p.repo = r.repo AND p.pr = r.pr AND p.green_key = r.green_key
                           AND p.conclusion = 'success' AND p.created_at < r.created_at) AS prior,
                  EXISTS (SELECT 1 FROM ci_steps s WHERE s.repo = r.repo AND s.run_id = r.run_id AND s.attempt = r.attempt) AS steps
             FROM ci_runs r
            WHERE r.repo = ? AND r.reason = 'recheck' AND r.workflow = 'ci.yml' AND r.event = 'pull_request' AND (r.run_id, r.attempt) > (?, ?)
            ORDER BY r.run_id, r.attempt LIMIT ?`,
        )
        .all(repo, after.runId, after.attempt, limit) as Row[];
      const at = new Date(this.now()).toISOString();
      const keep = this.db.prepare(
        "INSERT OR IGNORE INTO ci_reason_changes(repo, run_id, attempt, old_reason, new_reason, why, at) VALUES(?, ?, ?, 'recheck', 'pr-gate', ?, ?)",
      );
      const set = this.db.prepare("UPDATE ci_runs SET reason = 'pr-gate' WHERE repo = ? AND run_id = ? AND attempt = ?");
      const out: RecheckRelabel = { changed: {}, undecided: [], next: null };
      for (const r of rows) {
        if (r.hit || r.prior) continue;
        const runId = Number(r.run_id);
        const attempt = Number(r.attempt);
        const unknown =
          Number(r.runner_s) > 0 && !r.steps ? 'it ran, but none of its steps are stored' : r.green_key && r.pr === null ? 'it has a green key but no pull request' : undefined;
        if (unknown) {
          out.undecided.push({ runId, attempt, why: unknown });
          continue;
        }
        keep.run(repo, runId, attempt, 'w10868: no mark found and no earlier green on its key', at);
        set.run(repo, runId, attempt);
        const day = String(r.day);
        out.changed[day] = (out.changed[day] ?? 0) + 1;
      }
      const last = rows.at(-1);
      if (last && rows.length === limit) out.next = { runId: Number(last.run_id), attempt: Number(last.attempt) };
      return out;
    });
  }

  /** w10240: look up PR metadata by head_sha or branch when GitHub omits pull_requests on a workflow_run. */
  findCiPr(repo: string, sha: string | null, branch: string | null): { pr: number; request: string | null } | undefined {
    if (sha) {
      const r = this.db.prepare('SELECT pr, request FROM ci_prs WHERE repo = ? AND head_sha = ? ORDER BY updated_at DESC LIMIT 1').get(repo, sha) as Row | undefined;
      if (r) return { pr: Number(r.pr), request: (r.request as string | null) ?? null };
    }
    if (branch) {
      const r = this.db.prepare('SELECT pr, request FROM ci_prs WHERE repo = ? AND branch = ? ORDER BY updated_at DESC LIMIT 1').get(repo, branch) as Row | undefined;
      if (r) return { pr: Number(r.pr), request: (r.request as string | null) ?? null };
    }
    return undefined;
  }

  /** w10240: record a batch of CI runs, jobs, and steps in one transaction. */
  addCiRuns(runs: readonly CiRunRecord[]): { runs: number; jobs: number; steps: number } {
    if (!runs.length) return { runs: 0, jobs: 0, steps: 0 };
    return this.tx(() => {
      const recorded = new Date(this.now()).toISOString();
      const upRun = this.db.prepare(
        `INSERT INTO ci_runs(repo, run_id, attempt, workflow, name, event, reason, branch, sha, pr, request, status, conclusion,
          created_at, started_at, completed_at, queue_s, run_s, runner_s, green_key, url, recorded)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(repo, run_id, attempt) DO UPDATE SET
          reason = excluded.reason, pr = coalesce(excluded.pr, ci_runs.pr), request = coalesce(excluded.request, ci_runs.request),
          status = excluded.status, conclusion = excluded.conclusion, started_at = excluded.started_at, completed_at = excluded.completed_at,
          queue_s = excluded.queue_s, run_s = excluded.run_s, runner_s = excluded.runner_s, green_key = coalesce(excluded.green_key, ci_runs.green_key),
          url = coalesce(excluded.url, ci_runs.url), recorded = excluded.recorded`,
      );
      const upJob = this.db.prepare(
        `INSERT INTO ci_jobs(repo, job_id, run_id, attempt, name, status, conclusion, runner, computer, created_at, started_at, completed_at, queue_s, run_s, cache_hit)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(repo, job_id) DO UPDATE SET
          status = excluded.status, conclusion = excluded.conclusion, runner = excluded.runner, computer = excluded.computer,
          started_at = excluded.started_at, completed_at = excluded.completed_at, queue_s = excluded.queue_s, run_s = excluded.run_s,
          cache_hit = coalesce(excluded.cache_hit, ci_jobs.cache_hit)`,
      );
      const upStep = this.db.prepare(
        `INSERT INTO ci_steps(repo, job_id, run_id, attempt, step_num, name, category, conclusion, started_at, completed_at, run_s)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(repo, job_id, step_num) DO UPDATE SET
          name = excluded.name, category = excluded.category, conclusion = excluded.conclusion,
          started_at = excluded.started_at, completed_at = excluded.completed_at, run_s = excluded.run_s`,
      );
      let nRuns = 0;
      let nJobs = 0;
      let nSteps = 0;
      for (const r of runs) {
        upRun.run(
          r.repo, r.runId, r.attempt, r.workflow, r.name, r.event, r.reason, r.branch, r.sha, r.pr, r.request,
          r.status, r.conclusion, r.createdAt, r.startedAt, r.completedAt, r.queueS, r.runS, r.runnerS, r.greenKey, r.url, recorded,
        );
        nRuns++;
        for (const j of r.jobs) {
          upJob.run(
            r.repo, j.jobId, r.runId, r.attempt, j.name, j.status, j.conclusion, j.runner, j.computer,
            j.createdAt, j.startedAt, j.completedAt, j.queueS, j.runS, j.cacheHit,
          );
          nJobs++;
          for (const s of j.steps) {
            upStep.run(r.repo, j.jobId, r.runId, r.attempt, s.stepNum, s.name, s.category, s.conclusion, s.startedAt, s.completedAt, s.runS);
            nSteps++;
          }
        }
      }
      return { runs: nRuns, jobs: nJobs, steps: nSteps };
    });
  }

  /** w10994: main's commits with their parents, in one transaction: a commit kept has main's line behind it. */
  addMainCommits(repo: string, commits: readonly MainCommit[]): number {
    return this.tx(() => {
      const add = this.db.prepare('INSERT OR IGNORE INTO ci_main_commits(repo, sha, parents, at) VALUES(?,?,?,?)');
      let n = 0;
      for (const c of commits) n += Number(add.run(repo, c.sha, c.parents.join(' '), c.at).changes);
      return n;
    });
  }

  /** w10240: batch-upsert PR metadata in one transaction. */
  addCiPrs(prs: readonly CiPrRecord[]): number {
    if (!prs.length) return 0;
    return this.tx(() => {
      const up = this.db.prepare(
        `INSERT INTO ci_prs(repo, pr, title, branch, base, head_sha, merge_sha, request, author, state, created_at, merged_at, closed_at, updated_at, blames)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(repo, pr) DO UPDATE SET
          title = excluded.title, branch = excluded.branch, base = excluded.base, head_sha = excluded.head_sha,
          merge_sha = coalesce(excluded.merge_sha, ci_prs.merge_sha), request = coalesce(excluded.request, ci_prs.request),
          author = excluded.author, state = excluded.state, merged_at = coalesce(excluded.merged_at, ci_prs.merged_at),
          closed_at = coalesce(excluded.closed_at, ci_prs.closed_at), updated_at = excluded.updated_at,
          blames = coalesce(excluded.blames, ci_prs.blames)`,
      );
      let n = 0;
      for (const p of prs) {
        up.run(p.repo, p.pr, p.title, p.branch, p.base, p.headSha, p.mergeSha, p.request, p.author, p.state, p.createdAt, p.mergedAt, p.closedAt, p.updatedAt, p.blames ?? null);
        n++;
      }
      return n;
    });
  }

  meta(k: string): string | undefined {
    const r = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as Row | undefined;
    return typeof r?.v === 'string' ? r.v : undefined;
  }

  setMeta(k: string, v: string) {
    this.db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  hasRun(key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM runs WHERE key = ?').get(key);
  }

  /** Whether a CI artifact is done with: read, or given up on after its tries. */
  ciSeen(artifactId: number): boolean {
    const r = this.db.prepare('SELECT status FROM ci_seen WHERE artifact_id = ?').get(artifactId) as Row | undefined;
    return !!r && r.status !== null;
  }

  ciTries(artifactId: number): number {
    const r = this.db.prepare('SELECT tries FROM ci_seen WHERE artifact_id = ?').get(artifactId) as Row | undefined;
    return r ? Number(r.tries) : 0;
  }

  /** Mark a CI artifact read (status), or count a failed try (status undefined: it is tried again on a later look). */
  markCiSeen(artifactId: number, status: string | undefined, tries = 0) {
    this.db
      .prepare('INSERT INTO ci_seen(artifact_id, status, tries, at) VALUES(?,?,?,?) ON CONFLICT(artifact_id) DO UPDATE SET status = excluded.status, tries = excluded.tries, at = excluded.at')
      .run(artifactId, status ?? null, tries, new Date(this.now()).toISOString());
  }

  private tx<T>(fn: () => T): T {
    // IMMEDIATE: the write lock is taken at the start (two connections write: the loop's and the writer thread's).
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Record one run and its test cases, once per key (a second call with the same key does nothing and answers its id). Skipped
   * and inconclusive cases are kept in the run's results but count in no rollup; a master batch keeps only its failures there. A Performance-tagged test is flagged, so the
   * ready-made queries leave it out (it runs in no CI; its local runs stay apart).
   */
  addRun(run: RunInfo, tests: readonly TestCase[]): { runId: number; added: boolean } {
    const had = this.db.prepare('SELECT id FROM runs WHERE key = ?').get(run.key) as Row | undefined;
    if (had) return { runId: Number(had.id), added: false };
    return this.tx(() => {
      // Again inside the lock: another connection may have recorded it since.
      const again = this.db.prepare('SELECT id FROM runs WHERE key = ?').get(run.key) as Row | undefined;
      if (again) return { runId: Number(again.id), added: false };
      if (run.ciFile) {
        const had = this.db.prepare('SELECT run_id, artifact FROM ci_files WHERE file = ?').get(run.ciFile.file) as Row | undefined;
        if (had && Number(had.artifact) <= run.ciFile.artifact) return { runId: Number(had.run_id), added: false };
        if (had) this.dropRun(Number(had.run_id), this.resultsOf(tests));
      }
      const passed = tests.filter((t) => t.outcome === 'pass').length;
      const failed = tests.filter((t) => t.outcome === 'fail').length;
      const skipped = tests.length - passed - failed;
      const totalMs = tests.reduce((s, t) => s + (t.outcome === 'skip' ? 0 : t.ms), 0);
      const recorded = new Date(this.now()).toISOString();
      const res = this.db
        .prepare(
          `INSERT INTO runs(source, key, repo, ci_run, attempt, sha, base, pr, branch, machine, sandbox, requests, sessions, tagged, started, finished, mode,
            tests, passed, failed, skipped, total_ms, verdict, changes, url, recorded) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          run.source, run.key, run.repo ?? null, run.ciRun ?? null, run.attempt ?? null, run.sha ?? null, run.base ?? null, run.pr ?? null,
          run.branch ?? null, run.machine ?? null, run.sandbox ?? null, run.requests?.length ? run.requests.join(',') : null,
          run.sessions?.length ? run.sessions.join(',') : null, run.tagged ?? null, run.started ?? null, run.finished, run.mode ?? null, tests.length,
          passed, failed, skipped, totalMs, run.verdict ?? null, run.changes ? JSON.stringify(run.changes) : null, run.url ?? null, recorded,
        );
      const runId = Number(res.lastInsertRowid);
      const day = run.finished.slice(0, 10);
      const upsertTest = this.db.prepare(
        `INSERT INTO tests(name, class, categories, performance, first_seen, last_seen, repo) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET last_seen = max(last_seen, excluded.last_seen), first_seen = min(first_seen, excluded.first_seen),
           categories = coalesce(excluded.categories, categories), performance = max(performance, excluded.performance) RETURNING id`,
      );
      const addResult = this.db.prepare('INSERT OR REPLACE INTO results(run_id, test_id, outcome, ms) VALUES(?,?,?,?)');
      const addDay = this.db.prepare(
        `INSERT INTO test_days(day, source, test_id, runs, passes, fails, total_ms, max_ms) VALUES(?,?,?,1,?,?,?,?)
         ON CONFLICT(day, source, test_id) DO UPDATE SET runs = runs + 1, passes = passes + excluded.passes, fails = fails + excluded.fails,
           total_ms = total_ms + excluded.total_ms, max_ms = max(max_ms, excluded.max_ms)`,
      );
      const addFailure = this.db.prepare('INSERT OR IGNORE INTO failures(run_id, test_id, message) VALUES(?,?,?)');
      for (const t of tests) {
        const cats = t.categories?.length ? t.categories.join(',') : null;
        const perf = t.categories?.includes('Performance') ? 1 : 0;
        const id = Number((upsertTest.get(t.name, classOf(t.name), cats, perf, run.finished, run.finished, run.repo ?? GAME_REPO) as Row).id);
        // A master batch runs the whole suite (about 22,000 cases) some 30 times a day: its passes live in the day rollup only.
        if (run.source !== 'master-batch' || t.outcome === 'fail') addResult.run(runId, id, t.outcome, t.ms);
        if (t.outcome === 'pass' || t.outcome === 'fail') addDay.run(day, run.source, id, t.outcome === 'pass' ? 1 : 0, t.outcome === 'fail' ? 1 : 0, t.ms, t.ms);
        if (t.outcome === 'fail') addFailure.run(runId, id, t.message ?? null);
      }
      if (run.ciFile) this.db.prepare('INSERT OR REPLACE INTO ci_files(file, run_id, artifact) VALUES(?,?,?)').run(run.ciFile.file, runId, run.ciFile.artifact);
      return { runId, added: true };
    });
  }

  /** A record's cases as stored rows (test ids of tests already known; the rest were never counted). */
  private resultsOf(tests: readonly TestCase[]): { test_id: number; outcome: string; ms: number }[] {
    const idOf = this.db.prepare('SELECT id FROM tests WHERE name = ?');
    return tests.flatMap((t) => {
      const r = idOf.get(t.name) as Row | undefined;
      return r ? [{ test_id: Number(r.id), outcome: t.outcome, ms: t.ms }] : [];
    });
  }

  /**
   * w8158: take one run out again, inside a transaction: its counts out of test_days (by the cases given: the same record's
   * every case), its failures, results and row. Answers how many failures went with it.
   */
  private dropRun(runId: number, cases: readonly { test_id: number; outcome: string; ms: number }[]): number {
    const run = this.db.prepare('SELECT source, finished FROM runs WHERE id = ?').get(runId) as Row | undefined;
    if (!run) return 0;
    const day = String(run.finished).slice(0, 10);
    const source = String(run.source);
    const sub = this.db.prepare(
      `UPDATE test_days SET runs = runs - 1, passes = passes - ?, fails = fails - ?, total_ms = max(0, total_ms - ?)
       WHERE day = ? AND source = ? AND test_id = ?`,
    );
    for (const c of cases) {
      if (c.outcome !== 'pass' && c.outcome !== 'fail') continue;
      sub.run(c.outcome === 'pass' ? 1 : 0, c.outcome === 'fail' ? 1 : 0, c.ms, day, source, c.test_id);
    }
    this.db.prepare('DELETE FROM test_days WHERE day = ? AND source = ? AND runs <= 0').run(day, source);
    const failures = Number(this.db.prepare('DELETE FROM failures WHERE run_id = ?').run(runId).changes);
    this.db.prepare('DELETE FROM results WHERE run_id = ?').run(runId);
    this.db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
    this.db.prepare('DELETE FROM ci_files WHERE run_id = ?').run(runId);
    return failures;
  }

  /**
   * w8158, once per database: the ffu CI runs recorded before ci_files, grouped by record file. The oldest artifact's copy is
   * kept and noted in ci_files; every later copy is dropped, its counts taken out of test_days by the whole record, read
   * from a copy that kept every case (a master batch keeps only its failures in results).
   */
  dedupeCiFiles(): CiFileDedupe | undefined {
    if (this.meta('ci_files_deduped')) return undefined;
    return this.tx(() => {
      const out: CiFileDedupe = { files: 0, dropped: 0, failures: 0, inexact: 0 };
      const groups = new Map<string, { id: number; artifact: number; source: string }[]>();
      for (const r of this.db.prepare("SELECT id, key, source FROM runs WHERE key LIKE 'gh:%:%.json'").all() as Row[]) {
        const m = /^gh:(\d+):(.+\.json)$/.exec(String(r.key));
        if (!m) continue;
        const g = groups.get(m[2]!) ?? [];
        g.push({ id: Number(r.id), artifact: Number(m[1]), source: String(r.source) });
        groups.set(m[2]!, g);
      }
      const rows = this.db.prepare('SELECT test_id, outcome, ms FROM results WHERE run_id = ?');
      const note = this.db.prepare('INSERT OR REPLACE INTO ci_files(file, run_id, artifact) VALUES(?,?,?)');
      for (const [file, g] of groups) {
        g.sort((a, b) => a.artifact - b.artifact);
        const keep = g[0]!;
        if (g.length > 1) {
          out.files++;
          const whole = g.find((c) => c.source !== 'master-batch');
          const cases = whole ? (rows.all(whole.id) as Row[]).map((c) => ({ test_id: Number(c.test_id), outcome: String(c.outcome), ms: Number(c.ms) })) : undefined;
          for (const d of g.slice(1)) {
            const own = cases ?? (rows.all(d.id) as Row[]).map((c) => ({ test_id: Number(c.test_id), outcome: String(c.outcome), ms: Number(c.ms) }));
            if (!cases && d.source === 'master-batch') out.inexact++;
            out.failures += this.dropRun(d.id, own);
            out.dropped++;
          }
        }
        note.run(file, keep.id, keep.artifact);
      }
      this.setMeta('ci_files_deduped', new Date(this.now()).toISOString());
      return out;
    });
  }

  /** dedupeCiFiles in the writer thread (it rewrites about a million results rows' rollups once). */
  dedupeCiFilesApart(): Promise<CiFileDedupe | undefined> {
    return this.ask<CiFileDedupe | undefined>({ op: 'dedupeCiFiles' });
  }

  /**
   * Label one failure. `by` says who: "auto" (the labeller), "worker:<session>" (a worker, through test_history set_label),
   * or "person:<name>" (an orchestrator for its person, or the dispatcher as "person:dispatcher"). A label replaces only one
   * of the same or a lower rank: auto < worker < person. Answers whether it was written.
   */
  label(failureId: number, label: Label, reason: string, by: string): boolean {
    const rank = labelRank(by);
    const guard = rank === 0 ? " AND (labelled_by IS NULL OR labelled_by = 'auto')" : rank === 1 ? " AND (labelled_by IS NULL OR labelled_by = 'auto' OR labelled_by LIKE 'worker:%')" : '';
    const r = this.db
      .prepare(`UPDATE failures SET label = ?, reason = ?, labelled_by = ?, labelled_at = ? WHERE id = ?${guard}`)
      .run(label, reason.slice(0, 500), by.slice(0, 80), new Date(this.now()).toISOString(), failureId);
    return Number(r.changes) > 0;
  }

  /** One failure's label and who set it, or undefined when there is no such failure. */
  failure(failureId: number): { label: string | null; labelledBy: string | null; test: string } | undefined {
    const r = this.db.prepare('SELECT f.label, f.labelled_by, t.name FROM failures f JOIN tests t ON t.id = f.test_id WHERE f.id = ?').get(failureId) as Row | undefined;
    return r ? { label: (r.label as string | null) ?? null, labelledBy: (r.labelled_by as string | null) ?? null, test: String(r.name) } : undefined;
  }

  /** The failure of a test in a run, by the test's full name. */
  failureId(runId: number, test: string): number | undefined {
    const r = this.db.prepare('SELECT f.id FROM failures f JOIN tests t ON t.id = f.test_id WHERE f.run_id = ? AND t.name = ?').get(runId, test) as Row | undefined;
    return r ? Number(r.id) : undefined;
  }

  /**
   * A master batch's own verdict on its failures (master-batch.py): a test that passed on the re-run at the same commit is
   * flaky (fp); one the bisect pinned on a merge is a detection, with that merge named; one it could not pin is unknown.
   */
  applyBatchVerdict(runId: number, verdict: { verdict?: unknown; flaky?: unknown; unresolved?: unknown; culprits?: unknown }) {
    // hung and unresolved (w5413): no run confirmed these failures, so the bisect never ran (w5415).
    const unconfirmed = verdict.verdict === 'hung' || verdict.verdict === 'unresolved';
    const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    for (const t of names(verdict.flaky)) {
      const id = this.failureId(runId, t);
      if (id) this.label(id, 'fp', 'master batch: failed, then passed on the re-run at the same commit', 'auto');
    }
    for (const c of Array.isArray(verdict.culprits) ? verdict.culprits : []) {
      const pr = typeof c?.pr === 'number' ? ` PR #${c.pr}` : '';
      const sha = typeof c?.sha === 'string' ? ` (${c.sha.slice(0, 9)})` : '';
      for (const t of names(c?.tests)) {
        const id = this.failureId(runId, t);
        if (id) this.label(id, 'detect', `master batch: the bisect named the merge that broke it:${pr}${sha}`, 'auto');
      }
    }
    for (const t of names(verdict.unresolved)) {
      const id = this.failureId(runId, t);
      if (id) this.label(id, 'unknown', unconfirmed ? 'master batch: an editor hung or gave no results, so no run confirmed it and no merge was blamed' : 'master batch: confirmed at the tip, but the bisect could not pin it on one merge', 'auto');
    }
  }

  /**
   * w7904: ffu's culprit job's verdict on a red run of its main line (tools/ci-runners/postmerge_culprit.py, read by
   * server/ffuPostMerge.ts), kept by the run's commit until the run's own results arrive; labelFailures reads it.
   */
  noteMainVerdict(repo: string, v: { tip: string; verdict: string; culprit?: string | null; pr?: number | null; why?: string }) {
    if (!/^[0-9a-f]{40}$/.test(v.tip)) return;
    this.db
      .prepare('INSERT OR REPLACE INTO main_verdicts(repo, sha, verdict, culprit, pr, why, at) VALUES(?,?,?,?,?,?,?)')
      .run(repo, v.tip, v.verdict.slice(0, 40), v.culprit ?? null, v.pr ?? null, (v.why ?? '').slice(0, 300), new Date(this.now()).toISOString());
  }

  /** The kept culprit verdict at a main-line commit, or undefined. */
  mainVerdict(repo: string | null, sha: string | null): { verdict: string; culprit: string | null; pr: number | null; why: string } | undefined {
    if (!repo || !sha) return undefined;
    const r = this.db.prepare('SELECT verdict, culprit, pr, why FROM main_verdicts WHERE repo = ? AND sha = ?').get(repo, sha) as Row | undefined;
    return r ? { verdict: String(r.verdict), culprit: (r.culprit as string | null) ?? null, pr: r.pr === null ? null : Number(r.pr), why: String(r.why ?? '') } : undefined;
  }

  /** The failures no label has reached yet, oldest first. */
  pending(limit = 500): PendingFailure[] {
    return this.db.prepare(PENDING_SQL).all(limit) as unknown as PendingFailure[];
  }

  /**
   * The labeller's next `limit` failures (DECIDABLE_SQL), read apart. Those an earlier pass took and could not label (GitHub
   * did not answer, main's commits are not stored that far) come last, the longest untried first, so they hold up no other.
   */
  async decidableApart(now: number, limit = 500): Promise<PendingFailure[]> {
    const ids = (await this.allApart(DECIDABLE_SQL, new Date(now - DECIDE_WITHIN_DAYS * DAY).toISOString())).map((r) => Number(r.id));
    const tried = (id: number) => this.tried.get(id) ?? 0;
    const take = [...ids].sort((a, b) => tried(a) - tried(b)).slice(0, limit);
    const waiting = new Set(ids);
    for (const id of this.tried.keys()) if (!waiting.has(id)) this.tried.delete(id);
    this.labelPass++;
    for (const id of take) this.tried.set(id, this.labelPass);
    const rows = new Map(((await this.allApart(PENDING_BY_ID_SQL, JSON.stringify(take))) as unknown as PendingFailure[]).map((f) => [f.id, f]));
    // In that order: once GitHub does not answer, the pass asks it no more, so an untried one must come first.
    return take.flatMap((id) => rows.get(id) ?? []);
  }

  /**
   * The later runs of a failed test on its line: CI runs of the same branch (a pull request's head branch, master), or a
   * worker's runs in the same sandbox on the same branch. Answers the first later pass and how many later runs there were.
   */
  nextOnLine(f: PendingFailure): { pass?: NextPass; later: number } {
    const q = this.nextOnLineQuery(f);
    return this.nextOf(this.db.prepare(q.sql).all(...q.args) as Row[]);
  }

  /**
   * nextOnLine by `read`: the labeller's, in a reader thread (w10772). Up to 500 of them ran on the portal's loop in one pass,
   * and one pass held it 7.2 s on 2026-12-23 (6.5 s of it in this query).
   */
  async nextOnLineApart(f: PendingFailure, read: ReadRows): Promise<{ pass?: NextPass; later: number }> {
    const q = this.nextOnLineQuery(f);
    return this.nextOf(await read(q.sql, ...q.args));
  }

  private nextOnLineQuery(f: PendingFailure): { sql: string; args: (string | number | null)[] } {
    const local = f.source === 'local';
    const where = local ? "r.source = 'local' AND r.machine IS ? AND r.sandbox IS ? AND r.branch IS ?" : "r.source <> 'local' AND r.source <> 'master-batch' AND r.branch IS ?";
    const args = local ? [f.machine, f.sandbox, f.branch] : [f.branch];
    // w11789: a pass on Linux says nothing about a failure on Windows, in the same CI run too.
    const os = local ? undefined : osOfMode(f.mode);
    return {
      sql: `SELECT r.id AS runId, r.source, r.ci_run, r.sha, r.base, r.finished, r.changes, x.outcome FROM results x JOIN runs r ON r.id = x.run_id
         WHERE x.test_id = ? AND r.finished > ? AND ${where}${os ? ' AND r.mode LIKE ?' : ''} AND x.outcome IN ('pass', 'fail') ORDER BY r.finished LIMIT 50`,
      args: [f.testId, f.finished, ...args, ...(os ? [`%-${os}`] : [])],
    };
  }

  private nextOf(rows: Row[]): { pass?: NextPass; later: number } {
    const pass = rows.find((r) => r.outcome === 'pass');
    return { later: rows.length, ...(pass ? { pass: { runId: Number(pass.runId), ciRun: pass.ci_run === null ? null : Number(pass.ci_run), source: pass.source as Source, sha: pass.sha as string | null, base: pass.base as string | null, finished: String(pass.finished), changes: pass.changes as string | null } } : {}) };
  }

  /** Coverage from the game repo's test_select.py (master batch artifact coverage.json): each test class → the types it names. */
  setCoverage(sha: string, classes: Record<string, unknown>) {
    this.tx(() => {
      this.db.exec('DELETE FROM coverage');
      const add = this.db.prepare('INSERT OR IGNORE INTO coverage(class, type) VALUES(?, ?)');
      for (const [cls, types] of Object.entries(classes)) if (Array.isArray(types)) for (const t of types) if (typeof t === 'string') add.run(cls.slice(0, 300), t.slice(0, 200));
      this.setMeta('coverage_sha', sha);
      this.setMeta('coverage_at', new Date(this.now()).toISOString());
    });
  }

  /** A local run's tags when it started (the daemon saw its running file), kept until its record comes; the first one stays. */
  noteStart(key: string, tags: Pick<RunInfo, 'sessions' | 'requests' | 'tagged'>) {
    this.db
      .prepare('INSERT OR IGNORE INTO run_starts(key, sessions, requests, tagged, at) VALUES(?,?,?,?,?)')
      .run(key, tags.sessions?.join(',') ?? '', tags.requests?.join(',') ?? '', tags.tagged ?? 'none', new Date(this.now()).toISOString());
  }

  startTags(key: string): Pick<RunInfo, 'sessions' | 'requests' | 'tagged'> | undefined {
    const r = this.db.prepare('SELECT sessions, requests, tagged FROM run_starts WHERE key = ?').get(key) as Row | undefined;
    if (!r) return undefined;
    const list = (v: unknown) => (typeof v === 'string' && v ? v.split(',') : []);
    return { sessions: list(r.sessions), requests: list(r.requests), tagged: r.tagged as RunInfo['tagged'] };
  }

  /** Drop per-test results older than KEEP_RESULTS_DAYS of runs whose failures are all labelled; the rollup and failures stay. */
  prune(keepDays = KEEP_RESULTS_DAYS): number {
    const cutoff = new Date(this.now() - keepDays * DAY).toISOString();
    const r = this.db.prepare('DELETE FROM results WHERE run_id IN (SELECT id FROM runs WHERE finished < ? AND id NOT IN (SELECT run_id FROM failures WHERE label IS NULL))').run(cutoff);
    // The day rollup (about 22,000 rows a day for each source that runs the whole suite) is kept KEEP_DAYS_DAYS.
    this.db.prepare('DELETE FROM test_days WHERE day < ?').run(new Date(this.now() - KEEP_DAYS_DAYS * DAY).toISOString().slice(0, 10));
    // A start whose record never came within a week (its file was lost): a running file is sent within STALE_MS of its end.
    this.db.prepare('DELETE FROM run_starts WHERE at < ?').run(new Date(this.now() - 7 * DAY).toISOString());
    // w10240: keep CI steps bounded to 60 d, jobs to 180 d, runs and PRs to 365 d.
    const stepsCutoff = new Date(this.now() - KEEP_CI_STEPS_DAYS * DAY).toISOString();
    const jobsCutoff = new Date(this.now() - KEEP_CI_JOBS_DAYS * DAY).toISOString();
    const runsCutoff = new Date(this.now() - KEEP_CI_RUNS_DAYS * DAY).toISOString();
    this.db.prepare('DELETE FROM ci_steps WHERE EXISTS (SELECT 1 FROM ci_runs r WHERE r.repo = ci_steps.repo AND r.run_id = ci_steps.run_id AND r.attempt = ci_steps.attempt AND r.created_at < ?)').run(stepsCutoff);
    this.db.prepare('DELETE FROM ci_jobs WHERE EXISTS (SELECT 1 FROM ci_runs r WHERE r.repo = ci_jobs.repo AND r.run_id = ci_jobs.run_id AND r.attempt = ci_jobs.attempt AND r.created_at < ?)').run(jobsCutoff);
    this.db.prepare('DELETE FROM ci_reason_changes WHERE EXISTS (SELECT 1 FROM ci_runs r WHERE r.repo = ci_reason_changes.repo AND r.run_id = ci_reason_changes.run_id AND r.attempt = ci_reason_changes.attempt AND r.created_at < ?)').run(runsCutoff);
    this.db.prepare('DELETE FROM ci_runs WHERE created_at < ?').run(runsCutoff);
    this.db.prepare('DELETE FROM ci_prs WHERE coalesce(merged_at, closed_at, updated_at) < ?').run(runsCutoff);
    this.db.prepare('DELETE FROM ci_main_commits WHERE at < ?').run(new Date(this.now() - KEEP_MAIN_COMMITS_DAYS * DAY).toISOString());
    this.db.prepare('DELETE FROM ci_markers WHERE at < ?').run(runsCutoff);
    this.db.prepare('DELETE FROM ci_metric_history WHERE day < ?').run(runsCutoff.slice(0, 10));
    return Number(r.changes);
  }

  /** The labeller's own fp labels on local failures finished since `sinceIso`, oldest first (w5467). */
  autoLocalFp(sinceIso: string): (PendingFailure & { oldReason: string | null; oldAt: string | null })[] {
    return this.db
      .prepare(
        `SELECT f.id, f.run_id AS runId, t.name AS test, t.id AS testId, r.source, r.repo, r.sha, r.base, r.branch, r.machine, r.sandbox, r.finished, r.changes, r.ci_run AS ciRun, f.reason AS oldReason, f.labelled_at AS oldAt
         FROM failures f JOIN runs r ON r.id = f.run_id JOIN tests t ON t.id = f.test_id
         WHERE r.source = 'local' AND f.label = 'fp' AND f.labelled_by = 'auto' AND r.finished >= ? ORDER BY r.finished`,
      )
      .all(sinceIso) as unknown as (PendingFailure & { oldReason: string | null; oldAt: string | null })[];
  }

  /** Write one relabel (the labeller's rank) and its log row together. */
  relabelLogged(batch: string, f: { id: number; test: string; oldLabel?: Label; oldReason?: string | null; oldAt?: string | null }, label: Label, reason: string) {
    this.tx(() => {
      if (!this.label(f.id, label, reason, 'auto')) return;
      this.db
        .prepare('INSERT OR REPLACE INTO relabel_log(batch, failure_id, test, old_label, old_reason, old_by, old_at, new_label, new_reason, at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(batch, f.id, f.test, f.oldLabel ?? 'fp', f.oldReason ?? null, 'auto', f.oldAt ?? null, label, reason.slice(0, 500), new Date(this.now()).toISOString());
    });
  }

  /** Restore a batch's old labels (only where the row still holds the batch's own auto label); answers how many. */
  revertBatch(batch: string): number {
    return this.tx(() => {
      let n = 0;
      const at = new Date(this.now()).toISOString();
      for (const r of this.all('SELECT failure_id, old_label, old_reason, old_by, old_at, new_label, new_reason FROM relabel_log WHERE batch = ? AND reverted_at IS NULL', batch)) {
        const u = this.db
          .prepare("UPDATE failures SET label = ?, reason = ?, labelled_by = ?, labelled_at = ? WHERE id = ? AND label = ? AND labelled_by = 'auto' AND reason = ?")
          .run(r.old_label, r.old_reason, r.old_by, r.old_at, r.failure_id, r.new_label, String(r.new_reason).slice(0, 500));
        if (Number(u.changes) > 0) {
          n++;
          this.db.prepare('UPDATE relabel_log SET reverted_at = ? WHERE batch = ? AND failure_id = ?').run(at, batch, r.failure_id);
        }
      }
      return n;
    });
  }

  /** Read-only SELECTs for the queries (the ad-hoc SQL route runs apart, in a worker, on its own read-only connection). */
  all(sql: string, ...args: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }

  /**
   * A read-only SELECT run apart, in a worker thread on its own read-only connection (allApart below), so a long one never
   * holds the portal's loop: the gate tuning's (server/gateTuning.ts, w6370) held it 22.9 s on 2026-11-27.
   */
  allApart(sql: string, ...args: (string | number | null)[]): Promise<Row[]> {
    return allApart(this.file, sql, args);
  }

  /** One thread and connection for many reads, in turn, where a thread for each (allApart) would cost more than the reads. */
  reader(timeoutMs = APART_TIMEOUT_MS): { read: ReadRows; close: () => Promise<void> } {
    return rowReader(this.file, timeoutMs);
  }

  /** The daily merge-gate tuning's own row (server/gateTuning.ts, w4928): one per day, the newest replacing that day's. */
  saveGateTuning(day: string, at: string, summary: string, json: string) {
    this.db.prepare('INSERT INTO gate_tuning(day, at, summary, json) VALUES(?,?,?,?) ON CONFLICT(day) DO UPDATE SET at = excluded.at, summary = excluded.summary, json = excluded.json').run(day, at, summary, json);
  }

  /** w10240: record a merged-change marker on the CI metrics trend for before/after checks. */
  addCiMarker(m: { repo: string; at: string; pr?: number | null; request?: string | null; label: string; by: string }): number {
    const r = this.db
      .prepare('INSERT INTO ci_markers(repo, at, pr, request, label, by, created_at) VALUES(?,?,?,?,?,?,?)')
      .run(m.repo, m.at, m.pr ?? null, m.request ?? null, m.label.slice(0, 200), m.by.slice(0, 80), new Date(this.now()).toISOString());
    return Number(r.lastInsertRowid);
  }

  /** w10240: record daily snapshots of active CI metrics (retired metrics stop being written here while history stays readable). */
  recordCiMetricHistory(day: string, repo: string, entries: readonly { metricId: string; value: number; sampleN: number }[], recordedAt?: string) {
    if (!entries.length) return;
    this.tx(() => {
      const recorded = recordedAt ?? new Date(this.now()).toISOString();
      const up = this.db.prepare(
        `INSERT INTO ci_metric_history(day, repo, metric_id, value, sample_n, recorded) VALUES(?,?,?,?,?,?)
         ON CONFLICT(day, repo, metric_id) DO UPDATE SET value = excluded.value, sample_n = excluded.sample_n, recorded = excluded.recorded`,
      );
      for (const e of entries) up.run(day, repo, e.metricId, e.value, e.sampleN, recorded);
    });
  }
}

/** One key for a local run's running and finished files, so a run is recorded once. */
export const localRunKey = (machineId: string, sandbox: string, file: string) => `local:${machineId}/${sandbox}/${file.replace(/\.running\.json$/, '.json')}`;

// ---------------------------------------------------------------- labelling

/**
 * What changed between two commits (CI): `files`, and `mainMoved` when the later one also took in other commits (main merged
 * in, a rebase) that `files` leaves out. Undefined when it cannot be told. Throws when GitHub could not be asked: try again later.
 */
export type Between = { files: string[]; mainMoved: boolean };
export type PrDiff = (repo: string, a: string, b: string, o?: { mainLine?: boolean; exactOnly?: boolean }) => Promise<Between | undefined>;

/** Failed asks in a row after which a pass asks GitHub no more; what is left keeps its label (or stays pending). */
const ASKS_FAILED = 3;

/** `prDiff` for one pass: `unread` instead of a throw, and no more asks once GitHub does not answer. */
function asker(prDiff: PrDiff): (...a: Parameters<PrDiff>) => Promise<Between | undefined | 'unread'> {
  let failed = 0;
  return async (...a) => {
    if (failed >= ASKS_FAILED) return 'unread';
    try {
      const got = await prDiff(...a);
      failed = 0;
      return got;
    } catch {
      failed++;
      return 'unread';
    }
  };
}

/**
 * Whether main moved between the starts of two CI runs, from the stored main commits and runs (no GitHub call); undefined when
 * they do not cover it. A pull request's run tests GitHub's merge of its head into main at the run's start. Only main's own
 * line counts (first parents): the commits a merge brought in are older than the moment main got them.
 */
async function mainMovedBetween(read: ReadRows, repo: string, a: number | null, b: number | null): Promise<boolean | undefined> {
  if (a === null || b === null) return undefined;
  const r = (
    await read(
      `WITH RECURSIVE
         s AS MATERIALIZED (SELECT (SELECT min(created_at) FROM ci_runs WHERE repo = ?1 AND run_id = ?2) AS a, (SELECT min(created_at) FROM ci_runs WHERE repo = ?1 AND run_id = ?3) AS b),
         line(parents, at) AS (
           SELECT parents, at FROM (SELECT parents, at FROM ci_main_commits WHERE repo = ?1 ORDER BY at DESC LIMIT 1)
           UNION ALL
           SELECT c.parents, c.at FROM line JOIN ci_main_commits c ON c.repo = ?1 AND c.sha = substr(line.parents, 1, instr(line.parents || ' ', ' ') - 1)
            WHERE line.at > (SELECT a FROM s))
       SELECT min(line.at) <= s.a AND max(line.at) > s.b AS covered, sum(line.at > s.a AND line.at <= s.b) AS moved FROM line, s`,
      repo, a, b,
    )
  )[0];
  if (Number(r?.moved ?? 0) > 0) return true;
  return Number(r?.covered ?? 0) > 0 ? false : undefined;
}

/** In the reason of a failure that may have passed again only because main moved; mainBreaks.ts finds them by it. */
export const MAIN_MOVED = 'but main moved in between';

/** How long a failure waits for the stored main commits to reach its passing run: they come with main's next full run. */
const MAIN_WAIT_DAYS = 3;

/**
 * The label of a CI failure that passed again in the CI run `p` (w11789), or 'unread' when GitHub did not answer or
 * (`mayWait`) the stored main commits do not reach that far yet. fp needs
 * proof that nothing else can have fixed it: the same CI run run again, or a change of only tests or outside files with main
 * standing still. A Rust source file that changed and holds the failing test says neither (its test module is in it).
 */
export async function ciVerdict(
  f: Pick<PendingFailure, 'test' | 'source' | 'repo' | 'sha' | 'ciRun'>,
  p: Pick<NextPass, 'sha' | 'ciRun' | 'source'>,
  ask: ReturnType<typeof asker>,
  read: ReadRows,
  o: { exactOnly?: boolean; mayWait?: boolean } = {},
): Promise<{ label: Label; reason: string } | 'unread'> {
  if (!f.repo || !f.sha || !p.sha) return { label: 'unknown', reason: 'passed again, but the commits are not recorded' };
  const same = f.sha === p.sha;
  if (same && f.ciRun !== null && f.ciRun === p.ciRun) return labelFromChange([], 'on a re-run at the same commit');
  const between = same ? { files: [], mainMoved: false } : await ask(f.repo, f.sha, p.sha, { mainLine: f.source === 'release', exactOnly: o.exactOnly });
  if (between === 'unread') return between;
  const again = same ? 'on a re-run at the same commit' : `in CI at ${p.sha.slice(0, 9)}`;
  const v = labelFromChange(between?.files, again, f.test);
  const own = f.test.includes('::') ? ownRustSourceIn(f.test, between?.files ?? []).filter((x) => pathKind(x) === 'game') : [];
  if (v.label === 'detect' && own.length) return { label: 'unknown', reason: `passed ${again} after the file that holds both the test and the code it tests changed (${own.slice(0, 2).join(', ')})` };
  if (v.label !== 'fp') return v;
  const pr = f.source === 'pr-gate' || p.source === 'pr-gate';
  const moved = between?.mainMoved || (pr ? await mainMovedBetween(read, f.repo, f.ciRun, p.ciRun) : false);
  if (moved === undefined && o.mayWait) return 'unread';
  if (moved !== false) {
    return { label: 'unknown', reason: `passed ${again}, ${MAIN_MOVED} (or may have), so another commit may have fixed it` };
  }
  return v;
}

/**
 * The reasons a local failure is not counted: a run without its commit (a folder whose git could not be read) shows no change
 * whatever was edited (w11789), and (w5457; lothsahn, w5467: "Flaky tests in local runs still matter! We want the
 * gents to go faster"): the worker was writing or editing that very test. Every other local failure stays as the change rules
 * label it, a stall (a test minutes slower than its median) included. `p` is the next pass; undefined when it is no local run.
 */
export function notTheGame(f: PendingFailure, p: NextPass): { label: Label; reason: string } | undefined {
  if (f.source !== 'local' || p.source !== 'local') return undefined;
  if (!f.base || !p.base) return { label: 'unknown', reason: 'passed again, but a run kept no record of its commit, so what changed cannot be told' };
  const fc = f.changes ? (JSON.parse(f.changes) as Record<string, string>) : undefined;
  const pc = p.changes ? (JSON.parse(p.changes) as Record<string, string>) : undefined;
  return beingWritten(f.test, fc, fc && pc && f.base === p.base ? changedBetween(fc, pc) : undefined);
}

/**
 * w5467: recompute the labeller's own fp labels on local failures of the last `days` days with today's rules (notTheGame, and
 * a lint test's reason that names changed files),
 * changing only those the rules now call unknown. A hand label (worker or person) is never touched. Every change is logged in
 * relabel_log with the old label, so `revertRelabel` can undo the batch. dryRun reports without writing.
 */
export function relabelLocalFp(h: TestHistory, o: { days?: number; dryRun: boolean; now?: number; batch?: string }): { batch: string; scanned: number; changed: { id: number; test: string; finished: string; reason: string }[] } {
  const now = o.now ?? Date.now();
  const batch = o.batch ?? new Date(now).toISOString();
  const changed: { id: number; test: string; finished: string; reason: string }[] = [];
  const rows = h.autoLocalFp(new Date(now - (o.days ?? 30) * DAY).toISOString());
  for (const f of rows) {
    const p = h.nextOnLine(f).pass;
    const read = f.test.startsWith(LINT) && /after only (?:the tests|files outside the game) changed (\([^)]*\))/.exec(f.oldReason ?? '');
    const v = (p && notTheGame(f, p)) ?? (read ? { label: 'unknown' as const, reason: `passed again after files this lint test may read changed ${read[1]}` } : undefined);
    if (!v || v.label === 'fp') continue;
    changed.push({ id: f.id, test: f.test, finished: f.finished, reason: v.reason });
    if (!o.dryRun) h.relabelLogged(batch, f, v.label, v.reason);
  }
  return { batch, scanned: rows.length, changed };
}

type CiRelabelRow = { id: number; test: string; source: Source; repo: string; sha: string; ciRun: number | null; mode: string | null; finished: string; oldLabel: Label; oldReason: string; oldAt: string | null };

/** GitHub asks a relabel has open at once. */
const RELABEL_ASKS = 6;

/**
 * w11789: recompute the labeller's own CI labels that a comparison with today's main decided. Once both commits were in main
 * it read every pair as "nothing changed": fp on a pull request's line, "only tests or other files" on a master-line streak.
 * Rows are grouped by the two commits, so each pair is asked for once. A hand label is never touched; a pair GitHub did not
 * answer for stays as it is (`unread`). Every change is in relabel_log.
 */
export async function relabelCi(
  h: TestHistory,
  prDiff: PrDiff,
  o: { days: number; dryRun: boolean; now: number; batch: string },
): Promise<{ scanned: number; unread: number; changed: { id: number; test: string; repo: string; source: Source; finished: string; from: Label; to: Label }[] }> {
  const since = new Date(o.now - o.days * DAY).toISOString();
  const rows = (await h.allApart(
    `SELECT f.id, t.name AS test, r.source, r.repo, r.sha, r.ci_run AS ciRun, r.mode, r.finished, f.label AS oldLabel, f.reason AS oldReason, f.labelled_at AS oldAt
     FROM failures f JOIN runs r ON r.id = f.run_id JOIN tests t ON t.id = f.test_id
     WHERE f.labelled_by = 'auto' AND r.source <> 'local' AND r.finished >= ? AND r.repo IS NOT NULL AND r.sha IS NOT NULL
       AND ((f.label = 'fp' AND (f.reason LIKE 'passed in CI at %' OR f.reason LIKE 'passed on a re-run at the same commit%'))
         OR (f.label = 'unknown' AND f.reason LIKE 'master line: %, then ran clean from % on, ${STREAK_NO_GAME}%'))
     ORDER BY r.finished, f.id`,
    since,
  )) as unknown as CiRelabelRow[];
  const groups = new Map<string, { next: string; rows: CiRelabelRow[] }>();
  for (const f of rows) {
    const streak = f.oldLabel === 'unknown';
    const next = /(?:passed in CI at|ran clean from) ([0-9a-f]+)/.exec(f.oldReason)?.[1] ?? f.sha;
    // A streak's batches share one clean commit; the change that counts starts at the last of them, the newest row.
    const key = streak ? `${f.repo} streak ${f.test} ${next}` : `${f.repo} ${f.sha} ${next} ${f.ciRun} ${f.source}`;
    const g = groups.get(key) ?? { next, rows: [] };
    g.rows.push(f);
    groups.set(key, g);
  }
  const ask = asker(prDiff);
  const reader = h.reader(LABEL_READER_MS);
  const breathe = breather(h);
  const changed: Awaited<ReturnType<typeof relabelCi>>['changed'] = [];
  let unread = 0;
  const one = async ({ next, rows: g }: { next: string; rows: CiRelabelRow[] }) => {
    const last = g.at(-1)!;
    const streak = last.oldLabel === 'unknown';
    let streakFiles: string[] | undefined;
    let passes: Row[] = [];
    if (streak) {
      const got = await ask(last.repo, last.sha, next, { mainLine: true });
      if (got === 'unread') return void (unread += g.length);
      streakFiles = got?.files;
    } else {
      passes = await reader.read('SELECT sha, ci_run, source, mode FROM runs WHERE repo = ? AND sha >= ? AND sha < ? AND finished > ? ORDER BY finished LIMIT 50', last.repo, next, `${next}g`, last.finished);
    }
    for (const f of g) {
      let v: { label: Label; reason: string } | 'unread';
      if (streak) v = streakVerdict(Number(/failed in (\d+)/.exec(f.oldReason)?.[1] ?? STREAK), next, streakFiles);
      else {
        // The run that passed is not stored with the label: at the same commit, the same CI run where it ran again.
        const onOs = passes.filter((x) => osOfMode(x.mode as string | null) === osOfMode(f.mode));
        const p = (next === f.sha && onOs.find((x) => x.ci_run === f.ciRun)) || onOs[0];
        if (!p && next === f.sha) v = { label: 'unknown', reason: 'passed again at the same commit, but no later run of it on this OS is stored' };
        else v = await ciVerdict(f, { sha: next === f.sha ? f.sha : String(p?.sha ?? next), ciRun: p?.ci_run === undefined || p.ci_run === null ? null : Number(p.ci_run), source: (p?.source as Source | undefined) ?? f.source }, ask, reader.read, { exactOnly: true });
      }
      if (v === 'unread') {
        unread++;
        continue;
      }
      if (v.label === f.oldLabel) continue;
      if (!o.dryRun) {
        await breathe();
        h.relabelLogged(o.batch, f, v.label, v.reason);
      }
      changed.push({ id: f.id, test: f.test, repo: f.repo, source: f.source, finished: f.finished, from: f.oldLabel, to: v.label });
    }
  };
  try {
    const left = [...groups.values()];
    await Promise.all(Array.from({ length: RELABEL_ASKS }, async () => {
      for (let g = left.shift(); g; g = left.shift()) await one(g);
    }));
  } finally {
    reader.close();
  }
  return { scanned: rows.length, unread, changed };
}

/** Undo one relabel batch: put back each logged row's old label if it still carries the batch's. Answers how many it restored. */
export function revertRelabel(h: TestHistory, batch: string): number {
  return h.revertBatch(batch);
}

const ageDays = (iso: string, now: number) => (now - Date.parse(iso)) / DAY;

/**
 * Give every pending failure the label what happened next shows, where it shows one (labelFromChange). A failure on a line
 * that never ran the test again, or never passed it, waits DECIDE_WITHIN_DAYS and is then unknown. Answers how many it labelled.
 */
/** A label written once the writer thread is idle, so it never waits for that thread's lock on the loop. */
async function labelWhenIdle(h: TestHistory, ...a: Parameters<TestHistory['label']>): Promise<boolean> {
  await h.idle();
  return h.label(...a);
}

/** The labeller's reader thread lives through a pass's GitHub compares too, so its limit is longer than one query's. */
const LABEL_READER_MS = 30 * 60_000;

export async function labelFailures(h: TestHistory, prDiff: PrDiff, now = Date.now(), limit = 500): Promise<number> {
  // w10772: every line read of the pass in one thread, started by the first failure that needs it.
  let reader: ReturnType<TestHistory['reader']> | undefined;
  try {
    return await labelPending(h, prDiff, now, limit, (sql, ...args) => (reader ??= h.reader(LABEL_READER_MS)).read(sql, ...args));
  } finally {
    reader?.close();
  }
}

async function labelPending(h: TestHistory, prDiff: PrDiff, now: number, limit: number, read: ReadRows): Promise<number> {
  let n = 0;
  const breathe = breather(h);
  const ask = asker(prDiff);
  for (const f of await h.decidableApart(now, limit)) {
    await breathe();
    const old = ageDays(f.finished, now) > DECIDE_WITHIN_DAYS;
    if (f.source === 'master-batch' && f.repo === FFU_REPO) {
      const got = ffuMainLabel(h.mainVerdict(f.repo, f.sha));
      if (got) n += +(await labelWhenIdle(h, f.id, got.label, got.reason, 'auto'));
      else if (ageDays(f.finished, now) > 1) n += +(await labelWhenIdle(h, f.id, 'unknown', "ffu main: no culprit job verdict at this commit within a day (a run the culprit job skipped or did not finish, or the hold was on)", 'auto'));
      continue;
    }
    if (f.source === 'master-batch') {
      // Its own verdict labels it (applyBatchVerdict); a failure no list named (a run cut short) is unknown after a day.
      if (ageDays(f.finished, now) > 1) n += +(await labelWhenIdle(h, f.id, 'unknown', 'master batch: named in none of its verdict lists', 'auto'));
      continue;
    }
    const next = await h.nextOnLineApart(f, read);
    if (!next.pass) {
      if (old) n += +(await labelWhenIdle(h, f.id, 'unknown', next.later ? `never passed again on its ${f.source === 'local' ? 'sandbox' : 'branch'} within ${DECIDE_WITHIN_DAYS} days` : `never ran again on its ${f.source === 'local' ? 'sandbox' : 'branch'} within ${DECIDE_WITHIN_DAYS} days`, 'auto'));
      continue;
    }
    const p = next.pass;
    const notGame = notTheGame(f, p);
    if (notGame) {
      n += +(await labelWhenIdle(h, f.id, notGame.label, notGame.reason, 'auto'));
      continue;
    }
    const again = 'in the next local run that passed';
    let verdict: { label: Label; reason: string };
    if (f.source === 'local' && p.source === 'local') {
      if (f.sha && f.sha === p.sha && (f.changes ?? '') === (p.changes ?? '')) verdict = labelFromChange([], 'on a re-run');
      else if (!f.changes || !p.changes) verdict = { label: 'unknown', reason: 'passed again, but a run kept no record of its changes (too many changed files)' };
      else if (f.base !== p.base) verdict = { label: 'unknown', reason: "passed again after the branch's base moved (origin/master merged in), so the change cannot be told apart" };
      else verdict = labelFromChange(changedBetween(JSON.parse(f.changes), JSON.parse(p.changes)), again, f.test);
    } else {
      const got = await ciVerdict(f, p, ask, read, { mayWait: ageDays(p.finished, now) < MAIN_WAIT_DAYS });
      if (got === 'unread') continue;
      verdict = got;
    }
    n += +(await labelWhenIdle(h, f.id, verdict.label, verdict.reason, 'auto'));
  }
  return n + (await labelStreaks(h, ask));
}

/**
 * The label ffu's culprit job's verdict gives a failure of the red main run it judged (w7904; w4923, w7728): "not reproduced"
 * (the failed checks passed when run again at the same commit) is fp; a culprit named (named, reverted, already reverted,
 * would revert) is detect, naming its pull request; any other (no culprit, not reverted, one this does not know) is unknown.
 * The job judges the run, not each test: a flake beside the culprit's failure in the same red run is labelled detect too.
 */
export function ffuMainLabel(v: { verdict: string; culprit: string | null; pr: number | null; why: string } | undefined): { label: Label; reason: string } | undefined {
  if (!v) return undefined;
  const why = v.why ? `: ${v.why.slice(0, 200)}` : '';
  if (v.verdict === 'not reproduced') return { label: 'fp', reason: 'ffu main: the culprit job ran the failed checks again at the same commit and they passed' };
  if (v.culprit && ['named', 'reverted', 'already reverted', 'would revert'].includes(v.verdict)) {
    return { label: 'detect', reason: `ffu main: the culprit job bisected the red to ${v.pr ? `ffu PR #${v.pr} ` : ''}(${v.culprit.slice(0, 9)}), ${v.verdict}` };
  }
  return { label: 'unknown', reason: `ffu main: the culprit job said "${v.verdict}"${why}` };
}

/** A streak's label from the files that changed between its last failing batch and the clean one (undefined: unreadable). */
function streakVerdict(batches: number, next: string, files: readonly string[] | undefined): { label: Label; reason: string } {
  const game = files?.some((p) => pathKind(p) === 'game');
  const why = game ? 'after a change to game code: a real failure a merge fixed' : files ? STREAK_NO_GAME : 'and the change between them could not be read';
  return { label: game ? 'detect' : 'unknown', reason: `master line: failed in ${batches} batches in a row, then ran clean from ${next.slice(0, 9)} on, ${why}; not a flake (w5465)` };
}
const STREAK_NO_GAME = 'after only tests or other files changed';

/** Master-line batches a test fails in a row before its failures stop counting as flakes (w5465). */
const STREAK = 3;
/** The master line: the batches and release runs on master (ffu's main since w7904), each running the whole suite. */
const MASTER_LINE = "r.branch IN ('master', 'main') AND r.source IN ('master-batch', 'release')";
/**
 * One batch: ffu's CI run (its check, check-oracle and test legs side by side), or the game repo's run at one time, as before
 * w7904 (a re-run attempt of the master batch is a batch of its own).
 */
const BATCH = `r.sha || '|' || CASE WHEN r.repo = '${FFU_REPO}' THEN coalesce(r.ci_run, r.finished) ELSE r.finished END`;

/**
 * A test that fails in STREAK or more master-line batches in a row is no flake, whatever each batch's confirm said (w5465:
 * 13 tests another class broke passed alone, so each of 15 batches called them flaky, 195 fp rows, until #3130 fixed the
 * polluter). Its automatic fp labels become detect when game code changed between its last failing batch and the next
 * batch that ran without the failure, else unknown (still failing, only tests changed, or the diff unreadable). A batch
 * is one run's sha and finish time: the master batch keeps an EditMode and a smoke run side by side, and only failures.
 */
export async function labelStreaks(h: TestHistory, ask: ReturnType<typeof asker>): Promise<number> {
  // Read apart, in two reads (w6415): the master line's failures of every test with an auto fp there, and its batches.
  const all = await h.allApart(
    `SELECT f.id, f.test_id, f.label, f.labelled_by, r.sha, r.repo, ${BATCH} AS batch FROM failures f JOIN runs r ON r.id = f.run_id WHERE ${MASTER_LINE}
       AND f.test_id IN (SELECT f.test_id FROM failures f JOIN runs r ON r.id = f.run_id WHERE ${MASTER_LINE} AND f.label = 'fp' AND f.labelled_by = 'auto')
     ORDER BY f.test_id, f.id`,
  );
  if (!all.length) return 0;
  const byTest = new Map<number, Row[]>();
  for (const f of all) byTest.set(Number(f.test_id), [...(byTest.get(Number(f.test_id)) ?? []), f]);
  // Each repository's own line (w7904): the game's batches never end an ffu test's streak.
  const batches = await h.allApart(`SELECT ${BATCH} AS batch, r.sha, r.repo, min(r.finished) AS finished FROM runs r WHERE ${MASTER_LINE} GROUP BY batch, r.repo ORDER BY finished, r.sha`);
  const diffs = new Map<string, ReturnType<typeof ask>>();
  const breathe = breather(h);
  let n = 0;
  for (const fails of byTest.values()) {
    await breathe();
    const at = new Map<string, Row[]>();
    for (const f of fails) at.set(String(f.batch), [...(at.get(String(f.batch)) ?? []), f]);
    const repo = fails[0]?.repo ?? null;
    let run: Row[] = [];
    let last: Row | undefined;
    const settle = async (next: Row | undefined) => {
      const batchesInRun = new Set(run.map((f) => String(f.batch))).size;
      const flakes = run.filter((f) => f.label === 'fp' && f.labelled_by === 'auto');
      if (batchesInRun >= STREAK && flakes.length) {
        let label: Label = 'unknown';
        let reason = `master line: failed in ${batchesInRun} batches in a row and has not passed since, so not a flake (w5465)`;
        if (next && last) {
          const key = `${last.sha}..${next.sha}`;
          if (!diffs.has(key)) diffs.set(key, last.repo ? ask(String(last.repo), String(last.sha), String(next.sha), { mainLine: true }) : Promise.resolve(undefined));
          const got = await diffs.get(key)!;
          if (got === 'unread') {
            run = [];
            return;
          }
          ({ label, reason } = streakVerdict(batchesInRun, String(next.sha), got?.files));
        }
        await h.idle();
        for (const f of flakes) n += +h.label(Number(f.id), label, reason, 'auto');
      }
      run = [];
    };
    for (const b of batches) {
      if ((b.repo ?? null) !== repo) continue;
      const hit = at.get(String(b.batch));
      if (hit) {
        run.push(...hit);
        last = b;
      } else if (run.length) await settle(b);
    }
    if (run.length) await settle(undefined);
  }
  return n;
}

// ---------------------------------------------------------------- the queries

export const QUERIES = [
  'summary', 'slowest', 'false_positives', 'detections', 'never_caught', 'failures', 'test', 'local_runs', 'gate_tuning',
  'ci_scoreboard', 'ci_breaks', 'ci_markers', 'ci_mark',
  'sql', 'set_label', 'relabel',
] as const;
export type QueryName = (typeof QUERIES)[number];

export interface QueryArgs {
  query: QueryName;
  /** Only runs of these sources (default: every CI source and local). */
  sources?: Source[];
  /** The window in days (default 30; never_caught's "never in N days"). */
  days?: number;
  limit?: number;
  /** A substring of the test's full name. */
  test?: string;
  /** w7904: only this repository's tests ("ffu", "FinalFactory" or owner/name; default every repository). */
  repo?: string;
  /** Rank false_positives by rate (with at least minRuns runs) instead of count. */
  byRate?: boolean;
  minRuns?: number;
  /** Include Performance-tagged tests (left out by default: they run in no CI). */
  performance?: boolean;
  /** failures: only this label ('pending' for none yet). */
  label?: Label | 'pending';
  sql?: string;
  /** local_runs: only the runs no worker could be named for (tagged "none"). */
  untagged?: boolean;
  /** local_runs: only a request's runs ("w4922"). */
  request?: string;
  /** set_label: the failure (failures' failure_id) and why. */
  failureId?: number;
  reason?: string;
  /** relabel: report only (the default); false writes. */
  dryRun?: boolean;
  /** relabel: undo this batch (its id as the log shows it) instead of running one. */
  batch?: string;
  /** w10240 ci_scoreboard / ci_mark: compare before/after a date ("YYYY-MM-DD" or ISO) or mark a date on the trend. */
  compareDate?: string;
  /** w10240 ci_scoreboard / ci_mark: compare before/after a PR number or mark a PR on the trend. */
  comparePr?: number;
  /** w10240 ci_scoreboard: include retired metrics' retained history. */
  includeRetired?: boolean;
}

const esc = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Text table: a header row, then one line per row, cells cut to 120 characters. */
export function table(rows: Row[], empty = '(no rows)'): string {
  if (!rows.length) return empty;
  const cols = Object.keys(rows[0]!);
  const cell = (v: unknown) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').slice(0, 120));
  return [cols.join(' | '), ...rows.map((r) => cols.map((c) => cell(r[c])).join(' | '))].join('\n');
}

/** A ready-made query's rows (not sql: that is runSql). */
export async function readyQuery(h: TestHistory, a: QueryArgs, now = Date.now(), read: ReadRows = (sql, ...args) => h.allApart(sql, ...args)): Promise<{ title: string; rows: Row[] }> {
  const days = Math.min(3650, Math.max(1, Math.round(a.days ?? 30)));
  const limit = Math.min(200, Math.max(1, Math.round(a.limit ?? 20)));
  const since = new Date(now - days * DAY).toISOString().slice(0, 10);
  const sources = (a.sources?.length ? a.sources : SOURCES).filter((s) => SOURCES.includes(s));
  const inSources = `(${sources.map((s) => `'${s}'`).join(',')})`;
  const perf = a.performance ? '' : 'AND t.performance = 0';
  const repo = repoNamed(a.repo);
  if (a.repo && !repo) throw new Error(`repo ${JSON.stringify(a.repo)} is no repository: "ffu", "FinalFactory" or owner/name`);
  // w7904: the repository narrows the tests (tests.repo), so a filter joins it beside like; its argument follows like's.
  const like = `${a.test ? `AND t.name LIKE '%' || ? || '%' ESCAPE '\\'` : ''} ${repo ? 'AND t.repo = ?' : ''}`;
  const likeArg = [...(a.test ? [esc(a.test)] : []), ...(repo ? [repo] : [])];
  const scope = `last ${days} days, sources ${sources.join(', ')}${repo ? `, ${repo} only` : ''}${a.performance ? ', Performance tests included' : ''}`;
  const fpCounts = `SELECT f.test_id, sum(f.label = 'fp') AS fp, sum(f.label = 'detect') AS detect, sum(f.label = 'unknown') AS unknown, sum(f.label IS NULL) AS pending, count(*) AS failures,
      sum(f.labelled_by LIKE 'worker:%') AS by_worker, sum(f.labelled_by LIKE 'person:%') AS by_person
    FROM failures f JOIN runs r ON r.id = f.run_id WHERE r.finished >= ? AND r.source IN ${inSources} GROUP BY f.test_id`;
  const runCounts = `SELECT test_id, sum(runs) AS runs, sum(total_ms) AS total_ms, max(max_ms) AS max_ms FROM test_days WHERE day >= ? AND source IN ${inSources} GROUP BY test_id`;
  switch (a.query) {
    case 'summary': {
      const rows = await read(
        `SELECT coalesce(repo, ?) AS repo, source, count(*) AS runs, sum(tests) AS results, sum(failed) AS failures, min(finished) AS first_run, max(finished) AS last_run
         FROM runs ${repo ? 'WHERE coalesce(repo, ?) = ?' : ''} GROUP BY 1, source ORDER BY 1, source`,
        GAME_REPO, ...(repo ? [GAME_REPO, repo] : []),
      );
      const labels = await read(
        `SELECT coalesce(f.label, 'pending') AS label, count(*) AS failures FROM failures f JOIN tests t ON t.id = f.test_id ${repo ? 'WHERE t.repo = ?' : ''} GROUP BY 1 ORDER BY failures DESC`,
        ...(repo ? [repo] : []),
      );
      const tests = (await read(`SELECT count(*) AS tests, sum(performance) AS performance_tests FROM tests ${repo ? 'WHERE repo = ?' : ''}`, ...(repo ? [repo] : [])))[0]!;
      return {
        title: `Recorded since ${h.meta('recorded_since') ?? '?'}; ${tests.tests} tests (${tests.performance_tests ?? 0} Performance-tagged); coverage from ${h.meta('coverage_sha')?.slice(0, 9) ?? 'none yet'}; CI backfilled to ${h.meta('ci_oldest') ?? 'not yet'}.\nLabels: ${labels.map((l) => `${l.label} ${l.failures}`).join(', ') || 'none yet'}`,
        rows,
      };
    }
    case 'slowest':
      return {
        title: `Slowest tests by average time (${scope})`,
        rows: await read(
          `SELECT t.name AS test, c.runs, round(1.0 * c.total_ms / c.runs) AS avg_ms, c.max_ms, round(c.total_ms / 1000.0) AS total_s
           FROM (${runCounts}) c JOIN tests t ON t.id = c.test_id WHERE c.runs > 0 ${perf} ${like} ORDER BY avg_ms DESC LIMIT ?`,
          since, ...likeArg, limit,
        ),
      };
    case 'false_positives': {
      const minRuns = Math.max(1, Math.round(a.minRuns ?? 5));
      return {
        title: `Most false positives ${a.byRate ? `by rate (at least ${minRuns} runs)` : 'by count'} (${scope}); fp_rate = fp / runs`,
        rows: await read(
          `SELECT t.name AS test, f.fp, coalesce(c.runs, 0) AS runs, round(100.0 * f.fp / max(coalesce(c.runs, 0), 1), 2) AS fp_rate_pct, f.detect, f.unknown, f.pending, f.by_worker, f.by_person
           FROM (${fpCounts}) f JOIN tests t ON t.id = f.test_id LEFT JOIN (${runCounts}) c ON c.test_id = f.test_id
           WHERE f.fp > 0 ${perf} ${like} ${a.byRate ? 'AND coalesce(c.runs, 0) >= ?' : ''} ORDER BY ${a.byRate ? 'fp_rate_pct DESC, f.fp DESC' : 'f.fp DESC, fp_rate_pct DESC'} LIMIT ?`,
          since, since, ...likeArg, ...(a.byRate ? [minRuns] : []), limit,
        ),
      };
    }
    case 'detections':
      return {
        title: `Most correct failure detections (${scope})`,
        rows: await read(
          `SELECT t.name AS test, f.detect, f.fp, f.unknown, coalesce(c.runs, 0) AS runs, f.by_worker, f.by_person,
             (SELECT x.reason FROM failures x JOIN runs r ON r.id = x.run_id WHERE x.test_id = t.id AND x.label = 'detect' ORDER BY r.finished DESC LIMIT 1) AS last_detection
           FROM (${fpCounts}) f JOIN tests t ON t.id = f.test_id LEFT JOIN (${runCounts}) c ON c.test_id = f.test_id
           WHERE f.detect > 0 ${perf} ${like} ORDER BY f.detect DESC, runs DESC LIMIT ?`,
          since, since, ...likeArg, limit,
        ),
      };
    case 'never_caught':
      return {
        title: `Tests that caught no real bug (no detect label) in the ${scope}, by total run time; a suggestion to review, never a removal. Recorded since ${h.meta('recorded_since') ?? '?'}.`,
        rows: await read(
          `SELECT t.name AS test, c.runs, round(c.total_ms / 1000.0) AS total_s, round(1.0 * c.total_ms / c.runs) AS avg_ms, coalesce(f.fp, 0) AS fp, t.first_seen,
             (SELECT count(*) FROM coverage v WHERE v.class = t.class) AS covers_types,
             (SELECT group_concat(type, ' ') FROM (SELECT type FROM coverage v WHERE v.class = t.class ORDER BY type LIMIT 8)) AS covers
           FROM (${runCounts}) c JOIN tests t ON t.id = c.test_id LEFT JOIN (${fpCounts}) f ON f.test_id = c.test_id
           WHERE coalesce(f.detect, 0) = 0 AND c.runs > 0 ${perf} ${like} ORDER BY c.total_ms DESC LIMIT ?`,
          since, since, ...likeArg, limit,
        ),
      };
    case 'failures': {
      const lab = a.label === 'pending' ? 'AND f.label IS NULL' : a.label ? 'AND f.label = ?' : '';
      return {
        title: `Failures, newest first (${scope})`,
        rows: await read(
          `SELECT r.finished, r.source, coalesce('#' || r.pr, r.branch) AS line, substr(r.sha, 1, 9) AS sha, r.machine, r.sandbox, r.requests, t.name AS test,
             coalesce(f.label, 'pending') AS label, f.reason, f.labelled_by, f.id AS failure_id
           FROM failures f JOIN runs r ON r.id = f.run_id JOIN tests t ON t.id = f.test_id
           WHERE r.finished >= ? AND r.source IN ${inSources} ${perf} ${like} ${lab} ORDER BY r.finished DESC LIMIT ?`,
          since, ...likeArg, ...(a.label && a.label !== 'pending' ? [a.label] : []), limit,
        ),
      };
    }
    case 'test': {
      if (!a.test) throw new Error('query "test" needs test: a part of the test\'s full name');
      return {
        title: `Runs of tests matching "${a.test}" (${scope}), per day and source`,
        rows: await read(
          `SELECT t.name AS test, d.day, d.source, d.runs, d.passes, d.fails, round(1.0 * d.total_ms / d.runs) AS avg_ms, d.max_ms
           FROM test_days d JOIN tests t ON t.id = d.test_id WHERE d.day >= ? AND d.source IN ${inSources} ${like} ORDER BY d.day DESC, t.name LIMIT ?`,
          since, ...likeArg, limit,
        ),
      };
    }
    case 'local_runs': {
      const req = a.request ? `AND ',' || r.requests || ',' LIKE '%,' || ? || ',%' ESCAPE '\\'` : '';
      return {
        title: `Local runs, newest first (last ${days} days${repo ? `, ${repo} only` : ''}${a.untagged ? ', untagged only' : ''}${a.request ? `, request ${a.request}` : ''}); tagged: session (the worker that ran it), sandbox (the one worker in that sandbox), shared (several there), none (untagged)`,
        rows: await read(
          `SELECT r.finished, r.machine, r.sandbox, r.tagged, r.requests, r.sessions, r.branch, substr(r.sha, 1, 9) AS sha, r.mode, r.tests, r.passed, r.failed,
             round(r.total_ms / 1000.0) AS total_s, r.verdict
           FROM runs r WHERE r.source = 'local' AND r.finished >= ? ${a.untagged ? "AND r.tagged = 'none'" : ''} ${req} ${repo ? 'AND coalesce(r.repo, ?) = ?' : ''} ORDER BY r.finished DESC LIMIT ?`,
          since, ...(a.request ? [esc(a.request)] : []), ...(repo ? [GAME_REPO, repo] : []), limit,
        ),
      };
    }
    case 'gate_tuning': {
      // The daily merge-gate tuning (w4928, server/gateTuning.ts, docs/gate-tuning.md): the newest day's summary, its
      // move-out proposals as rows.
      const r = (await read('SELECT summary, json FROM gate_tuning ORDER BY day DESC LIMIT 1'))[0];
      if (!r) return { title: 'Merge-gate tuning (w4928): no run yet; it runs once a day (docs/gate-tuning.md).', rows: [] };
      const t = JSON.parse(String(r.json)) as GateTuning;
      return {
        title: `${r.summary}\nProposed to move out of the gate, most gate time first (crown_jewel: a determinism or save guard, never moved without a person's explicit yes):`,
        rows: t.proposals.slice(0, limit).map((p) => ({ test: p.test, gate_runs: p.gateRuns, share_pct: p.sharePct, since: p.firstDay, span_days: p.spanDays, per_run_s: p.perRunS, total_s: p.totalS, bound_95_pct: p.boundPct, crown_jewel: p.crownJewel ? 'yes' : '' })),
      };
    }
    default:
      throw new Error(`unknown query ${a.query}; one of ${QUERIES.join(', ')}`);
  }
}

// ---------------------------------------------------------------- ad-hoc SQL

export const SQL_MAX_ROWS = 200;
export const SQL_TIMEOUT_MS = 10_000;

/** Why a statement is not one read-only SELECT, or undefined when it is. */
export function sqlProblem(sql: string): string | undefined {
  const s = sql.trim().replace(/;\s*$/, '');
  if (!s) return 'empty';
  if (s.length > 4000) return 'longer than 4000 characters';
  if (s.includes(';')) return 'one statement only (no ";" inside)';
  if (!/^(select|with)\b/i.test(s)) return 'only SELECT (or WITH ... SELECT) is allowed';
  if (/\b(attach|detach|pragma|vacuum|insert|update|delete|replace|create|drop|alter|reindex|load_extension)\b/i.test(s.replace(/'[^']*'/g, "''"))) return 'read-only: no ATTACH, PRAGMA, writes or schema changes';
  return undefined;
}

const SQL_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
let db;
try {
  db = new DatabaseSync(workerData.file, { readOnly: true });
  const rows = [];
  let more = false;
  for (const r of db.prepare(workerData.sql).iterate()) {
    if (rows.length >= workerData.max) { more = true; break; }
    rows.push(r);
  }
  parentPort.postMessage({ rows, more });
} catch (e) {
  parentPort.postMessage({ error: String(e && e.message || e) });
} finally {
  try { db && db.close(); } catch {}
}`;

/**
 * One read-only SELECT on the database, in a worker thread on its own read-only connection, stopped after SQL_TIMEOUT_MS
 * so a runaway query never holds the portal. At most `max` rows.
 */
export function runSql(file: string, sql: string, max = SQL_MAX_ROWS, timeoutMs = SQL_TIMEOUT_MS): Promise<{ rows: Row[]; more: boolean }> {
  const problem = sqlProblem(sql);
  if (problem) return Promise.reject(new Error(`sql refused: ${problem}`));
  return new Promise((resolve, reject) => {
    const w = new Worker(SQL_WORKER, { eval: true, workerData: { file, sql: sql.trim().replace(/;\s*$/, ''), max: Math.min(SQL_MAX_ROWS, Math.max(1, max)) } });
    const timer = setTimeout(() => {
      void w.terminate();
      reject(new Error(`sql stopped after ${timeoutMs / 1000} s: narrow it (a WHERE on runs.finished or test_days.day, a LIMIT)`));
    }, timeoutMs);
    w.once('message', (m: { rows?: Row[]; more?: boolean; error?: string }) => {
      clearTimeout(timer);
      void w.terminate();
      if (m.error) reject(new Error(`sql: ${m.error}`));
      else resolve({ rows: m.rows ?? [], more: !!m.more });
    });
    w.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

const ALL_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
let db;
try {
  db = new DatabaseSync(workerData.file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  parentPort.postMessage({ rows: db.prepare(workerData.sql).all(...workerData.args) });
} catch (e) {
  parentPort.postMessage({ error: String(e && e.message || e) });
} finally {
  try { db && db.close(); } catch {}
}`;

/** Each allApart query's limit: a runaway one is stopped, never left running in its thread. */
export const APART_TIMEOUT_MS = 5 * 60_000;

/**
 * One read-only statement on the database `file`, with its arguments, every row: in a worker thread on its own read-only
 * connection, like runSql (the portal's own queries, not a caller's SQL: no row cap and no statement check).
 */
export function allApart(file: string, sql: string, args: readonly (string | number | null)[] = [], timeoutMs = APART_TIMEOUT_MS): Promise<Row[]> {
  return new Promise((resolve, reject) => {
    const w = new Worker(ALL_WORKER, { eval: true, workerData: { file, sql, args } });
    const timer = setTimeout(() => {
      void w.terminate();
      reject(new Error(`query stopped after ${timeoutMs / 1000} s`));
    }, timeoutMs);
    w.once('message', (m: { rows?: Row[]; error?: string }) => {
      clearTimeout(timer);
      void w.terminate();
      if (m.error) reject(new Error(`sql: ${m.error}`));
      else resolve(m.rows ?? []);
    });
    w.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

const READER_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.file, { readOnly: true });
db.exec('PRAGMA busy_timeout = 5000');
parentPort.on('message', ({ id, sql, args }) => {
  try {
    parentPort.postMessage({ id, rows: db.prepare(sql).all(...args) });
  } catch (e) {
    parentPort.postMessage({ id, error: String(e && e.message || e) });
  }
});`;

/** Like allApart, with one thread and connection for every read until `close`. `timeoutMs` is the limit for all of them together. */
export function rowReader(file: string, timeoutMs = APART_TIMEOUT_MS): { read: ReadRows; close: () => Promise<void> } {
  const w = new Worker(READER_WORKER, { eval: true, workerData: { file } });
  const asked = new Map<number, { resolve: (rows: Row[]) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  let ended: Error | undefined;
  let terminated: Promise<void> | undefined;
  const end = (why: Error): Promise<void> => {
    if (ended) return terminated ?? Promise.resolve();
    ended = why;
    clearTimeout(timer);
    terminated = w.terminate().then(() => undefined);
    for (const a of asked.values()) a.reject(why);
    asked.clear();
    return terminated;
  };
  const timer = setTimeout(() => end(new Error(`queries stopped after ${timeoutMs / 1000} s`)), timeoutMs);
  w.on('message', (m: { id: number; rows?: Row[]; error?: string }) => {
    const a = asked.get(m.id);
    asked.delete(m.id);
    if (m.error) a?.reject(new Error(`sql: ${m.error}`));
    else a?.resolve(m.rows ?? []);
  });
  w.on('error', (e) => end(e instanceof Error ? e : new Error(String(e))));
  w.on('exit', (code) => end(new Error(`the reader thread stopped (exit ${code})`)));
  return {
    read: (sql, ...args) =>
      new Promise((resolve, reject) => {
        if (ended) return reject(ended);
        const id = nextId++;
        asked.set(id, { resolve, reject });
        w.postMessage({ id, sql, args });
      }),
    close: () => end(new Error('the reader is closed')),
  };
}

/** w10234: extract a repo-relative source file path (crates/... or Assets/...) from a test failure message. */
export function extractRepoFileFromFailure(message: string | null | undefined): string | undefined {
  if (!message) return undefined;
  const m = /(?:^|[\s"'(/\\])((?:crates\/[A-Za-z0-9_-]+\/(?:src|tests)\/[^\s:)"']+?\.rs|Assets\/[^\s:)"']+?\.cs))(?:[:\s)"']|$)/.exec(message.replace(/\\/g, '/'));
  return m?.[1];
}

/**
 * w10234: recent PR gate test failures in `repo` since `sinceIso` (ISO), read off-loop via allApart.
 * Includes failures from runs that passed via inherited.py on ffu so TrunkWatch sees broken-main tests immediately.
 * The newest 500, oldest first; a killed test program's failure is given under each test it was running (testsOfFailure).
 */
export async function recentPrGateTestFailures(h: TestHistory, repo: string, sinceIso: string): Promise<TestFailure[]> {
  const rows = await allApart(
    h.file,
    `SELECT r.id AS run_id, r.ci_run, r.pr, r.branch, r.sha, r.base, r.mode, r.started, r.finished, t.name AS test_name, f.message
       FROM failures f
       JOIN runs r ON f.run_id = r.id
       JOIN tests t ON f.test_id = t.id
      WHERE r.repo = ? AND r.source = 'pr-gate' AND r.finished >= ? AND COALESCE(r.branch, '') != ''
      ORDER BY r.finished DESC
      LIMIT 500`,
    [repo, sinceIso],
  );
  return rows.reverse().flatMap((row) => {
    const msg = String(row.message ?? '');
    const file = extractRepoFileFromFailure(msg);
    const pr = typeof row.pr === 'number' && row.pr > 0 ? row.pr : undefined;
    const base = typeof row.base === 'string' && row.base ? row.base : undefined;
    const head = typeof row.sha === 'string' && row.sha ? row.sha : undefined;
    const started = typeof row.started === 'string' && row.started ? row.started : undefined;
    const os = osOfMode(row.mode as string | null);
    const name = String(row.test_name ?? '');
    const tests = testsOfFailure(name, msg);
    // A killed program's message names whatever else was running, not why this test failed.
    const names = tests[0] === name ? failureNames(msg, msg.length >= MAX_MESSAGE) : [];
    return tests.map((test) => ({
      run: Number(row.ci_run || row.run_id),
      branch: String(row.branch ?? ''),
      ...(pr ? { pr } : {}),
      at: String(row.finished ?? sinceIso),
      ...(started ? { started } : {}),
      test,
      ...(file ? { file } : {}),
      error: msg.slice(0, 300),
      ...(os ? { os } : {}),
      ...(names.length ? { names } : {}),
      ...(base ? { base } : {}),
      ...(head ? { head } : {}),
    }));
  });
}

/**
 * w11362: failing tests recorded in test_history for a specific trunk CI run (`ci_run`), read off-loop via allApart.
 * Used by TrunkWatch when a mass-merge trunk check fails to wake only the merged PRs pointed to by the failure.
 */
export async function trunkRunTestFailures(h: TestHistory, repo: string, ciRun: number): Promise<{ test: string; file?: string }[]> {
  const rows = await allApart(
    h.file,
    `SELECT t.name AS test_name, f.message
       FROM failures f
       JOIN runs r ON f.run_id = r.id
       JOIN tests t ON f.test_id = t.id
      WHERE r.repo = ? AND r.ci_run = ?
      LIMIT 200`,
    [repo, ciRun],
  );
  const out: { test: string; file?: string }[] = [];
  for (const row of rows) {
    const msg = String(row.message ?? '');
    const file = extractRepoFileFromFailure(msg);
    const name = String(row.test_name ?? '');
    for (const test of testsOfFailure(name, msg)) out.push({ test, ...(file ? { file } : {}) });
  }
  return out;
}

/**
 * w10234: recent passing runs of `test` in `repo` since `sinceIso` (master-batch and pr-gate), read off-loop via allApart.
 * Used by TrunkWatch to avoid false holds when main already passes the test and to clear holds once main passes it.
 */
export async function recentTestPasses(h: TestHistory, repo: string, test: string, sinceIso: string): Promise<TestPass[]> {
  const rows = await allApart(
    h.file,
    `SELECT r.id AS run_id, r.source, r.ci_run, r.pr, r.branch, r.sha, r.base, r.mode, r.started, r.finished, t.name AS test_name
       FROM results res
       JOIN runs r ON res.run_id = r.id
       JOIN tests t ON res.test_id = t.id
      WHERE r.repo = ? AND t.name = ? AND res.outcome = 'pass' AND r.source IN ('master-batch', 'pr-gate') AND r.finished >= ?
      ORDER BY r.finished DESC
      LIMIT 200`,
    [repo, test, sinceIso],
  );
  return rows.map((row) => {
    const pr = typeof row.pr === 'number' && row.pr > 0 ? row.pr : undefined;
    const base = typeof row.base === 'string' && row.base ? row.base : undefined;
    const head = typeof row.sha === 'string' && row.sha ? row.sha : undefined;
    const started = typeof row.started === 'string' && row.started ? row.started : undefined;
    const os = osOfMode(row.mode as string | null);
    return {
      run: Number(row.ci_run || row.run_id),
      source: row.source === 'master-batch' ? 'master-batch' : 'pr-gate',
      branch: String(row.branch ?? ''),
      ...(pr ? { pr } : {}),
      at: String(row.finished ?? sinceIso),
      ...(started ? { started } : {}),
      test: String(row.test_name ?? test),
      ...(os ? { os } : {}),
      ...(base ? { base } : {}),
      ...(head ? { head } : {}),
    };
  });
}

/** The answer of the test_history tool: a ready-made query or ad-hoc SQL, as text. */
export async function queryTestHistory(
  h: TestHistory,
  a: QueryArgs,
  now = Date.now(),
  by?: string,
  spend?: Pick<SpendStore, 'request'>,
  refreshPr?: (repo: string, pr: number) => Promise<CiPrRecord | undefined>,
  prDiff?: PrDiff,
): Promise<string> {
  // A hand write waits for the writer thread's runs, so it never waits on their lock on the portal's loop.
  if (a.query === 'set_label' || a.query === 'relabel') {
    await h.idle();
    return a.query === 'set_label' ? setLabelByHand(h, a, by) : relabelByHand(h, a, now, by, prDiff);
  }
  if (a.query === 'ci_mark') {
    await h.idle();
    const repo = repoNamed(a.repo) ?? FFU_REPO;
    const label = a.reason?.trim();
    if (!label) throw new Error('ci_mark needs reason: short description of the merged change');
    let at = a.compareDate ? new Date(a.compareDate.length === 10 ? `${a.compareDate}T00:00:00Z` : a.compareDate).toISOString() : new Date(now).toISOString();
    let req = a.request ?? null;
    if (a.comparePr) {
      const prRow = h.all('SELECT merged_at, request FROM ci_prs WHERE repo = ? AND pr = ?', repo, a.comparePr)[0];
      let mergedAt = prRow?.merged_at ? String(prRow.merged_at) : null;
      let prReq = prRow?.request ? String(prRow.request) : null;
      if (!mergedAt && refreshPr) {
        const live = await refreshPr(repo, a.comparePr);
        if (live) {
          mergedAt = live.mergedAt;
          prReq = prReq ?? live.request;
        }
      }
      if (mergedAt) at = mergedAt;
      else if (!a.compareDate) throw new Error(`PR #${a.comparePr} is not merged yet (pass compareDate to mark a specific time)`);
      if (!req && prReq) req = prReq;
    }
    const id = h.addCiMarker({ repo, at, pr: a.comparePr ?? null, request: req, label, by: by ?? 'auto' });
    return `Marked change #${id} on ${repo} at ${at.slice(0, 16)}Z${a.comparePr ? ` (PR #${a.comparePr})` : ''}: ${label}`;
  }
  if (a.query === 'ci_scoreboard') {
    const repo = repoNamed(a.repo) ?? FFU_REPO;
    const sb = await buildScoreboard(h, {
      repo,
      nowMs: now,
      trendDays: Math.min(30, Math.max(1, a.days ?? 14)),
      compareDate: a.compareDate,
      comparePr: a.comparePr,
      compareDays: a.days ? Math.min(30, Math.max(1, a.days)) : 3,
      includeRetired: !!a.includeRetired,
      spend,
      refreshPr,
    });
    return formatScoreboardText(sb);
  }
  if (a.query === 'ci_breaks') {
    const repo = repoNamed(a.repo) ?? FFU_REPO;
    const days = Math.min(365, Math.max(1, Math.round(a.days ?? 7)));
    const untilIso = new Date(now).toISOString();
    const sinceIso = new Date(now - days * DAY).toISOString();
    const [{ breaks }, mainRun] = await Promise.all([deriveMainBreaks(h, repo, sinceIso, untilIso), readMainRun((sql, ...args) => h.allApart(sql, ...args), repo, now)]);
    const limit = Math.min(200, Math.max(1, Math.round(a.limit ?? 30)));
    const counted = breaks.filter((b) => !b.nonBlocking);
    const rows: Row[] = breaks
      .slice(-limit)
      .reverse()
      .map((b) => ({
        started: `${b.startedAt.slice(0, 16)}${b.carriedIn ? ' (before the window)' : ''}`,
        cause: b.nonBlocking ? `${MAIN_BREAK_CAUSE_LABEL[b.cause]} (blocked nothing)` : MAIN_BREAK_CAUSE_LABEL[b.cause],
        pr: b.pr ? `#${b.pr}` : NO_CULPRIT_LABEL,
        test: b.test ?? '',
        detect_m: b.breakToDetectMin,
        fix_m: b.breakToFixMin,
        red_h: b.redHours,
        runner_h: b.runnerHours,
        red_runs: b.redRuns,
        log: b.logUnreadable ? 'not readable' : '',
      }));
    return `${mainRun ? `Now: ${mainRunText(mainRun)}\n` : ''}Main breaks for ${repo} (last ${days} days, ${counted.length} distinct breaks, ${counted.filter((b) => MERGE_BREAK_CAUSES.some((c) => c === b.cause)).length} of them caused by a merge${breaks.length > counted.length ? `; and ${breaks.length - counted.length} flaky, blocked nothing, not counted as breaks` : ''}):\n${table(rows, '(no main breaks in window)')}`;
  }
  if (a.query === 'ci_markers') {
    const repo = repoNamed(a.repo) ?? FFU_REPO;
    const limit = Math.min(200, Math.max(1, Math.round(a.limit ?? 30)));
    const rows = await h.allApart(
      'SELECT id, at, pr, request, label, by FROM ci_markers WHERE repo = ? ORDER BY at DESC LIMIT ?',
      repo,
      limit,
    );
    return `CI trend markers for ${repo}:\n${table(rows, '(no markers yet; use query "ci_mark" to mark a merged change)')}`;
  }
  if (a.query === 'sql') {
    if (!a.sql) throw new Error('query "sql" needs sql: one SELECT (tables: docs/test-history.md)');
    const r = await runSql(h.file, a.sql, a.limit ?? SQL_MAX_ROWS);
    return `${table(r.rows)}${r.more ? `\n(first ${r.rows.length} rows; add a LIMIT or narrow it)` : ''}`;
  }
  const r = await readyQuery(h, a, now);
  return `${r.title}\n${table(r.rows)}`;
}

/**
 * test_history set_label: a worker's or a person's label on one failure, recorded as theirs (`by`, which the portal sets from
 * the caller, never from the arguments). It replaces the labeller's, and a person's replaces a worker's; a worker's never
 * replaces a person's.
 */
export function setLabelByHand(h: TestHistory, a: QueryArgs, by: string | undefined): string {
  if (!by || labelRank(by) === 0) throw new Error('set_label: the caller is not known');
  if (a.failureId === undefined) throw new Error('set_label needs failureId (the failure_id column of query failures)');
  if (a.label !== 'fp' && a.label !== 'detect' && a.label !== 'unknown') throw new Error('set_label needs label: fp, detect or unknown');
  const reason = a.reason?.trim();
  if (!reason) throw new Error('set_label needs reason: what shows it (a re-run, the commit that fixed it)');
  const f = h.failure(a.failureId);
  if (!f) throw new Error(`set_label: no failure ${a.failureId}`);
  if (!h.label(a.failureId, a.label, reason, by)) return `Not changed: failure ${a.failureId} (${f.test}) is labelled ${f.label} by ${f.labelledBy}, which a worker's label does not replace.`;
  return `Failure ${a.failureId} (${f.test}) is now ${a.label}, set by ${by}${f.label ? ` (was ${f.label} by ${f.labelledBy})` : ''}.`;
}

/** Where a local run's workers and requests come from (Agents in index.ts). */
export interface RunTagSource {
  /** The live workers in a machine's sandbox and their requests. */
  workInSandbox(machineId: string, sandbox: string): { sessions: string[]; requests: string[] };
  /** A worker session's requests, or undefined when there is no such worker session. */
  sessionWork(sessionId: string): string[] | undefined;
}

/**
 * A local run's tags: the worker session named in its record (a run its shell started) with that session's requests; else
 * the live workers in its sandbox when the run started (`atStart`, TestHistory.noteStart: the daemon sees a running file
 * within a minute), or, without that, when its record came (the editor's runs: one worker "sandbox", several "shared");
 * else "none", untagged, so query local_runs untagged finds it. w4922: an editor run whose record came after its worker
 * had left the sandbox (stopped on a wait for CI, moved to other work) was untagged when only the record's time counted.
 */
export function localRunTags(src: RunTagSource, machineId: string, sandbox: string, session?: string, atStart?: Pick<RunInfo, 'sessions' | 'requests' | 'tagged'>): Pick<RunInfo, 'sessions' | 'requests' | 'tagged'> {
  const own = session ? src.sessionWork(session) : undefined;
  if (session && own) return { sessions: [session], requests: [...new Set(own)].sort(), tagged: 'session' };
  if (atStart && atStart.tagged !== 'none' && atStart.sessions?.length) return atStart;
  const here = sandbox ? src.workInSandbox(machineId, sandbox) : { sessions: [], requests: [] };
  if (here.sessions.length) return { sessions: here.sessions, requests: here.requests, tagged: here.sessions.length === 1 ? 'sandbox' : 'shared' };
  return { sessions: session ? [session] : [], requests: [], tagged: 'none' };
}

/**
 * test_history relabel (w5467; CI failures since w11789): recompute the labeller's own labels with today's rules, a dry run unless
 * dryRun is false (writing needs a known caller). batch + dryRun false undoes one batch. Every change is in relabel_log.
 */
export async function relabelByHand(h: TestHistory, a: QueryArgs, now: number, by: string | undefined, prDiff?: PrDiff): Promise<string> {
  const dry = a.dryRun !== false;
  if (a.batch) {
    if (dry) {
      const r = h.all("SELECT count(*) AS n FROM relabel_log WHERE batch = ? AND reverted_at IS NULL", a.batch)[0];
      return `Batch ${a.batch}: ${r?.n ?? 0} change(s) could be reverted (dry run; pass dryRun: false to revert).`;
    }
    if (!by || labelRank(by) === 0) throw new Error('relabel: the caller is not known');
    return `Batch ${a.batch}: reverted ${revertRelabel(h, a.batch)} row(s), by ${by}.`;
  }
  if (!dry && (!by || labelRank(by) === 0)) throw new Error('relabel: the caller is not known');
  const days = a.days ?? 30;
  const local = relabelLocalFp(h, { days, dryRun: dry, now });
  const ci = prDiff ? await relabelCi(h, prDiff, { days, dryRun: dry, now, batch: local.batch }) : undefined;
  const count = (keys: string[]) => {
    const by = new Map<string, number>();
    for (const k of keys) by.set(k, (by.get(k) ?? 0) + 1);
    return [...by].sort((x, y) => y[1] - x[1]);
  };
  const list = (rows: [string, number][]) => rows.map(([k, n]) => `${k}: ${n}`).join('; ') || 'none';
  const week = new Date(now - 7 * DAY).toISOString();
  const fp7 = Number((await h.allApart("SELECT count(*) AS n FROM failures f JOIN runs r ON r.id = f.run_id WHERE f.label = 'fp' AND r.finished >= ?", week))[0]?.n ?? 0);
  const from7 = [...(ci?.changed ?? []).filter((c) => c.from === 'fp'), ...local.changed].filter((c) => c.finished >= week).length;
  const after = dry ? fp7 - from7 : fp7;
  return [
    `${dry ? 'DRY RUN, nothing written' : `Written as batch ${local.batch} by ${by}`}: scanned ${local.scanned} auto fp local failure(s) of the last ${days} days, ${local.changed.length} now unknown.`,
    ci
      ? `CI: scanned ${ci.scanned}, ${ci.changed.length} change: ${list(count(ci.changed.map((c) => `${c.repo.split('/').at(-1)} ${c.source} ${c.from} to ${c.to}`)))}.${ci.unread ? ` ${ci.unread} left as they are: GitHub did not answer; run it again.` : ''}`
      : 'CI: not looked at (this process has no GitHub reader).',
    `False failures (fp) of the last 7 days: ${after + from7} before, ${after} after.`,
    `By class: ${list(count([...local.changed, ...(ci?.changed ?? [])].map((c) => classOf(c.test))).slice(0, 15))}`,
  ].join('\n');
}
