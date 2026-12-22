// w9701: hold PR CI while a repo's trunk does not build, and an operator's mass merge (docs/orchestrators.md "Trunk-red
// holds and mass merge mode"). The pure half: reading a gate's build log, deciding the trunk is broken and that it is
// fixed, which runs to cancel and which pull requests go through. server/trunkWatch.ts reads GitHub and acts on it.
//
// On 2026-12-17/18 Final-Factory/ffu's main broke twice: a clippy error at crates/ffu-sim/tests/it/waypoints.rs:1458
// (22:49Z to the fix merged 00:31Z) and a compile error at crates/ffu-client/src/sound.rs:1085 (#2627 changed a
// function's arguments, #2675 added calls the old way; 02:47Z to the fix merged 03:49Z). Every pull request gate that ran
// meanwhile merged the broken main and failed in its build step on the same error (41 runs on 41 branches, then 11 on 11:
// measured from the Actions logs), and each worker merged main and pushed again once it was fixed. A test that fails on
// main too is already only a line in the summary (ffu tools/ci-runners/inherited.py, w8152); a build break is not, since
// nothing gets as far as the tests.
//
// Detected: the first error of the gate's build step is the same in the runs of two different branches (in two hours,
// since the last such hold cleared): their own changes differ, so the error is the trunk's. On FF1, whose gate workflow
// runs the same job on every push to master, a master run that fails on a compile error is a break by itself.
// Cleared: a later trunk commit changed the broken file (the fix merged, or a revert), the trunk's own CI passed after the
// hold began, an owner lifted it, or TRUNK_HOLD_MAX_MS passed. If the change did not fix it, two new failures at the new
// trunk hold again.
import type { CiHold, TrunkBreak } from '../shared/types.ts';
import { NOT_DONE, prOfRun, workflowOf, type ActionsRun, type RepoCi } from './repoCi.ts';

/** Two branches' build failures this far apart or closer make a break (a judgment: tonight's two came 29 and 21 min apart). */
export const TRUNK_DETECT_WINDOW_MS = 2 * 3600_000;
/** A trunk-red hold lapses after this long whatever it reads, so a wrong reading never holds a repo's PRs for a night. */
export const TRUNK_HOLD_MAX_MS = 6 * 3600_000;
/** A mass merge lapses after this long (the operator lifts it sooner; a batch of 44 took about 3 h on 2026-12-17). */
export const MASS_MERGE_MAX_MS = 24 * 3600_000;
/** The label or title mark that says a pull request is the trunk's fix: it runs while a trunk-red hold holds. */
export const FIX_MARK = 'fixes-trunk';
/** w10234: distinct branches failing the same test in PR gates within TRUNK_DETECT_WINDOW_MS to treat trunk as broken. */
export const TRUNK_TEST_BRANCHES = 3;

/** w10234: one PR gate test failure (from test_history), for detecting a test broken on the trunk. */
export interface TestFailure {
  run: number;
  branch: string;
  pr?: number;
  /** When the run finished (ISO). */
  at: string;
  /** When the run started (ISO), if recorded. */
  started?: string;
  /** Full test name, e.g. "ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone". */
  test: string;
  /** Optional repo-relative source file named in the failure message (forward slashes). */
  file?: string;
  /** Clipped failure message. */
  error: string;
  /** Trunk base sha if recorded. */
  base?: string;
  /** PR head sha if recorded. */
  head?: string;
}

/** w10234: one passing test run (master-batch or pr-gate) from test_history. */
export interface TestPass {
  run: number;
  source: 'pr-gate' | 'master-batch';
  branch: string;
  pr?: number;
  /** When the run finished (ISO). */
  at: string;
  /** When the run started (ISO), if recorded. */
  started?: string;
  test: string;
  base?: string;
  head?: string;
}

/** One gate build failure, as read from its run and job log. */
export interface BuildFailure {
  run: number;
  branch: string;
  pr?: number;
  /** The run's created_at (ISO). */
  at: string;
  key: string;
  file: string;
  error: string;
  /** The trunk commit the pull request's merge commit was made onto ("Merge <head> into <base>"), when the log says. */
  base?: string;
  /** A run on the trunk itself (FF1's master gate), not a pull request's. */
  trunk?: boolean;
  /** The run's head commit (a pull request's head). */
  head?: string;
}

// Escape sequences, and the timestamp GitHub puts before each log line.
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z /;

/**
 * The first compiler error of a build log, or undefined when it has none (a test failure, a runner fault). Rust: an
 * `error…:` line (not cargo's "could not compile" or "aborting") and the `--> file:line:col` under it. C#: Unity's
 * `Assets/Foo.cs(12,34): error CS0103: …`. The base is the trunk commit of actions/checkout's "HEAD is now at <sha>
 * Merge <head> into <base>".
 */
export function firstBuildError(log: string, lang: RepoCi['lang']): Omit<BuildFailure, 'run' | 'branch' | 'at' | 'pr' | 'trunk' | 'head'> | undefined {
  const lines = log.split(/\r?\n/).map((l) => l.replace(ANSI, '').replace(STAMP, ''));
  let base: string | undefined;
  for (const l of lines) {
    const m = /HEAD is now at [0-9a-f]{7,40} Merge [0-9a-f]{7,40} into ([0-9a-f]{7,40})/.exec(l);
    if (m) {
      base = m[1];
      break;
    }
  }
  const at = base ? { base } : {};
  if (lang === 'csharp') {
    for (const l of lines) {
      const m = /([^\s:()]+\.cs)\((\d+),(\d+)\): error (CS\d+): (.*)$/.exec(l);
      if (m) {
        const file = m[1].replace(/\\/g, '/');
        return { key: `${file}:${m[2]}:${m[3]} ${m[4]}`, file, error: clip(l.trim(), 300), ...at };
      }
    }
    return undefined;
  }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!/^error(\[E\d+\])?: /.test(l) || /could not compile|aborting due to/.test(l)) continue;
    for (const k of lines.slice(i + 1, i + 8)) {
      const m = /-->\s+(\S+?):(\d+):(\d+)/.exec(k);
      if (m) {
        const file = m[1].replace(/\\/g, '/');
        return { key: `${file}:${m[2]}:${m[3]} ${l.replace(/^error(\[E\d+\])?: /, '$1 ').trim()}`, file, error: clip(l, 300), ...at };
      }
    }
  }
  return undefined;
}

/**
 * The break `fails` show, or undefined: the newest key that two different branches failed on within TRUNK_DETECT_WINDOW_MS,
 * among failures created after `since` (the last trunk-red hold of the repo cleared then: failures from before its fix do
 * not hold again); or, with `trunkGate`, the newest trunk run's own build error when the newest finished trunk run failed so.
 */
export function detectBreak(fails: readonly BuildFailure[], o: { since?: string; now: number; newestTrunk?: { run: number; failed: boolean } }): TrunkBreak | undefined {
  const since = Date.parse(o.since ?? '') || 0;
  const fresh = fails.filter((f) => (Date.parse(f.at) || 0) > since && o.now - (Date.parse(f.at) || 0) <= TRUNK_DETECT_WINDOW_MS);
  // A trunk run's own failure: only while it is the newest finished trunk run (a later green trunk run means it was fixed).
  const own = fresh.filter((f) => f.trunk && o.newestTrunk?.failed && o.newestTrunk.run === f.run);
  if (own.length) return breakOf(own);
  const byKey = new Map<string, BuildFailure[]>();
  for (const f of fresh.filter((x) => !x.trunk)) byKey.set(f.key, [...(byKey.get(f.key) ?? []), f]);
  const hits = [...byKey.values()].filter((fs) => new Set(fs.map((f) => f.branch)).size >= 2);
  if (!hits.length) return undefined;
  hits.sort((a, b) => newest(b) - newest(a));
  return breakOf(hits[0]);
}

const newest = (fs: readonly BuildFailure[]) => Math.max(...fs.map((f) => Date.parse(f.at) || 0));

function breakOf(fs: readonly BuildFailure[]): TrunkBreak {
  const s = [...fs].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  return {
    key: s[0].key,
    file: s[0].file,
    since: s[0].at,
    error: s[0].error,
    bases: [...new Set(s.map((f) => f.base).filter((b): b is string => !!b))],
    runs: s.map((f) => f.run),
    branches: [...new Set(s.map((f) => f.branch))],
    heads: [...new Set(s.map((f) => f.head).filter((h): h is string => !!h))],
  };
}

/**
 * w10234: detect a test broken on the trunk when at least TRUNK_TEST_BRANCHES distinct branches fail the exact same test
 * in PR gates within TRUNK_DETECT_WINDOW_MS (after `since`, when the last trunk-red hold cleared).
 */
export function detectTestBreak(fails: readonly TestFailure[], o: { since?: string; now: number; minBranches?: number }): TrunkBreak | undefined {
  const since = Date.parse(o.since ?? '') || 0;
  const minBranches = o.minBranches ?? TRUNK_TEST_BRANCHES;
  const fresh = fails.filter((f) => !!f.branch && (Date.parse(f.at) || 0) > since && o.now - (Date.parse(f.at) || 0) <= TRUNK_DETECT_WINDOW_MS);
  const byTest = new Map<string, TestFailure[]>();
  for (const f of fresh) byTest.set(f.test, [...(byTest.get(f.test) ?? []), f]);
  const hits = [...byTest.values()].filter((fs) => new Set(fs.map((f) => f.branch)).size >= minBranches);
  if (!hits.length) return undefined;
  hits.sort((a, b) => new Set(b.map((f) => f.branch)).size - new Set(a.map((f) => f.branch)).size || Math.max(...b.map((f) => Date.parse(f.at) || 0)) - Math.max(...a.map((f) => Date.parse(f.at) || 0)));
  const s = [...hits[0]].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  const file = s.find((f) => f.file)?.file ?? '';
  return {
    kind: 'test',
    test: s[0].test,
    key: `test:${s[0].test}`,
    file,
    since: s[0].at,
    latestFailAt: s[s.length - 1].at,
    error: clip(s[0].error || s[0].test, 300),
    bases: [...new Set(s.map((f) => f.base).filter((b): b is string => !!b))],
    runs: [...new Set(s.map((f) => f.run))],
    branches: [...new Set(s.map((f) => f.branch))],
    heads: [...new Set(s.map((f) => f.head).filter((h): h is string => !!h))],
  };
}

function sameSha(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
}

/**
 * w10234: whether `passes` prove the test passes at the trunk's tip (after `afterMs`):
 * - a trunk run (`master-batch` or `branch === trunk`) at `tip` or after `afterMs`, OR
 * - at least 2 distinct unrelated PR branches passing in `pr-gate` runs created/started after `afterMs`
 *   (requiring 2 distinct branches ensures a single unmerged fix PR passing on its own branch does not suppress a real hold).
 */
export function testPassesAtTrunk(
  passes: readonly TestPass[],
  o: { trunk: string; tip?: string; afterMs: number; runCreated?: ReadonlyMap<number, string> },
): { source: string; run?: number; sha?: string; branches?: number } | undefined {
  const passMs = (p: TestPass) => Date.parse(o.runCreated?.get(p.run) ?? p.started ?? p.at) || 0;
  for (const p of passes) {
    const isTrunk = p.source === 'master-batch' || p.branch === o.trunk;
    if (!isTrunk) continue;
    if ((o.tip && sameSha(p.head, o.tip)) || passMs(p) > o.afterMs) {
      return { source: p.source, run: p.run, ...(p.head ? { sha: p.head } : {}) };
    }
  }
  const prBranches = new Set<string>();
  let newestRun: number | undefined;
  for (const p of passes) {
    if (p.source !== 'pr-gate' || !p.branch || p.branch === o.trunk) continue;
    if (passMs(p) > o.afterMs) {
      prBranches.add(p.branch);
      if (newestRun === undefined) newestRun = p.run;
    }
  }
  if (prBranches.size >= 2) {
    return { source: 'pr-gate', ...(newestRun !== undefined ? { run: newestRun } : {}), branches: prBranches.size };
  }
  return undefined;
}

/** A failure on the hold's break read while it holds, added to its record (its head then never wakes a worker). */
export function addToBreak(b: TrunkBreak, f: Pick<BuildFailure, 'key' | 'run' | 'branch' | 'base' | 'head'>): boolean {
  if (b.key !== f.key || b.runs.includes(f.run)) return false;
  b.runs = [...b.runs, f.run].slice(-200);
  if (!b.branches.includes(f.branch)) b.branches = [...b.branches, f.branch].slice(-200);
  if (f.base && !b.bases.includes(f.base)) b.bases = [...b.bases, f.base].slice(-20);
  if (f.head && !(b.heads ?? []).includes(f.head)) b.heads = [...(b.heads ?? []), f.head].slice(-200);
  return true;
}

/** w10234: whether a branch name is an automatic or manual revert branch (`revert-<n>-<head>` or `revert-<n>`). */
export function isRevertBranch(branch: string | undefined): boolean {
  return !!branch && /^revert-\d+(?:-|$)/i.test(branch.trim());
}

/** Whether a pull request is the trunk's fix and runs through a trunk-red hold: it changes the broken file, is its fix request/PR, is a revert branch, or is marked. */
export function isFix(
  b: Pick<TrunkBreak, 'file' | 'fixRequest' | 'fixPr'>,
  pr: { number?: number; request?: string; branch?: string; files?: readonly string[]; labels?: readonly string[]; title?: string },
): boolean {
  if (b.fixRequest && pr.request && pr.request === b.fixRequest) return true;
  if (b.fixPr && pr.number && pr.number === b.fixPr) return true;
  if (isRevertBranch(pr.branch)) return true;
  if (b.file && (pr.files ?? []).some((f) => f.replace(/\\/g, '/') === b.file)) return true;
  if ((pr.labels ?? []).some((l) => l.toLowerCase() === FIX_MARK)) return true;
  return (pr.title ?? '').toLowerCase().includes(`[${FIX_MARK}]`);
}

/** Facts about the trunk since a hold began, for its clearing. */
export interface TrunkFacts {
  now: number;
  /** Files changed on the trunk from the break's newest base to its tip (undefined: not read). */
  changedSinceBase?: readonly string[];
  /** The trunk's tip (when read). */
  tip?: string;
  /** Trunk runs of the repo's trunkGreen workflows that finished after the hold began, newest first. */
  trunkRuns?: readonly Pick<ActionsRun, 'id' | 'conclusion' | 'created_at' | 'head_sha' | 'path'>[];
  /** The newest trunk run that built and linted the trunk (RepoCi.trunkBuild), whatever its tests did. */
  built?: Pick<ActionsRun, 'id' | 'created_at' | 'head_sha' | 'path'>;
  /** w10234: the fix PR for a trunk-red hold merged onto the trunk. */
  fixMerged?: { pr: number; sha?: string };
  /** w10234: the broken test now passes at trunk's tip (trunk run or >= 2 newer PR gates). */
  testPassedOnTrunk?: { source: string; run?: number; sha?: string; branches?: number };
  /** w10234: trunk changed the broken file after the failing runs (even if merged before the hold was set). */
  fileFixedOnTrunk?: { file: string; sha: string; date: string };
}

/** Why a trunk-red or mass-merge hold clears now, or undefined while it holds. (A 'prs' hold clears by ciHoldClears.) */
export function trunkHoldClears(h: CiHold, f: TrunkFacts, holderOpen = true): string | undefined {
  const age = f.now - (Date.parse(h.at) || f.now);
  const c = repoTrunkName(h);
  if (h.kind === 'mass-merge') {
    if (!holderOpen) return 'the batch request it was set on closed';
    if (age >= MASS_MERGE_MAX_MS) return `it lapsed after ${Math.round(age / 3600_000)} h`;
    if (h.phase !== 'checking') return undefined;
    // Green only from a run that started after the batch was marked merged: one from the half-merged trunk says nothing.
    const since = Date.parse(h.mergedAt ?? '') || 0;
    const green = (f.trunkRuns ?? []).find((r) => (Date.parse(r.created_at ?? '') || 0) >= since && r.conclusion === 'success');
    if (green) return `${c}'s check after the mass merge passed (run ${green.id}${green.head_sha ? ` at ${green.head_sha.slice(0, 10)}` : ''})`;
    if (f.built && (Date.parse(f.built.created_at ?? '') || 0) >= since) return `${c} builds and lints after the mass merge (run ${f.built.id}${f.built.head_sha ? ` at ${f.built.head_sha.slice(0, 10)}` : ''}; its tests are not held for)`;
    return undefined;
  }
  if (h.kind !== 'trunk-red' || !h.trunk) return undefined;
  if (age >= TRUNK_HOLD_MAX_MS) return `it lapsed after ${Math.round(age / 3600_000)} h (FF Factory never holds a repo's PR checks longer on its own reading)`;
  if (f.fixMerged) return `the fix pull request #${f.fixMerged.pr} merged into ${c}${f.fixMerged.sha ? ` (${f.fixMerged.sha.slice(0, 10)})` : ''}`;
  if (f.testPassedOnTrunk) {
    const how = f.testPassedOnTrunk.branches
      ? `${f.testPassedOnTrunk.branches} PR gates after the break`
      : `${f.testPassedOnTrunk.source} run ${f.testPassedOnTrunk.run ?? '?'}${f.testPassedOnTrunk.sha ? ` at ${f.testPassedOnTrunk.sha.slice(0, 10)}` : ''}`;
    return `${c} passes ${h.trunk.test ?? h.trunk.key} (${how})`;
  }
  if (f.fileFixedOnTrunk) return `${c} changed ${f.fileFixedOnTrunk.file} at ${f.fileFixedOnTrunk.sha.slice(0, 10)} (${f.fileFixedOnTrunk.date}) after the failing runs: the fix is already on ${c}`;
  if (h.trunk.file && f.changedSinceBase?.includes(h.trunk.file)) return `${c} changed ${h.trunk.file} since the break${f.tip ? ` (now at ${f.tip.slice(0, 10)})` : ''}: the fix is in, or a revert`;
  const since = Date.parse(h.at) || 0;
  const green = (f.trunkRuns ?? []).find((r) => (Date.parse(r.created_at ?? '') || 0) >= since && r.conclusion === 'success');
  if (green) return `${c}'s own CI passed after the break (${workflowOf(green)} run ${green.id})`;
  // w10234: a build-only check clears a build break, never a test break (the trunk already compiles when a test is broken).
  if (h.trunk.kind !== 'test' && f.built && (Date.parse(f.built.created_at ?? '') || 0) >= since) return `${c} builds and lints again (${workflowOf(f.built)} run ${f.built.id})`;
  return undefined;
}

/** "main" of a hold, from its repo's CI ("the trunk" for a repo FF Factory does not know). */
export function repoTrunkName(h: Pick<CiHold, 'repo'>, trunk?: string): string {
  return trunk ?? (h.repo.toLowerCase() === 'final-factory/finalfactory' ? 'master' : h.repo.toLowerCase() === 'final-factory/ffu' ? 'main' : 'the trunk');
}

/**
 * The runs to cancel under a hold, from the repo's unfinished runs: every pull request run of the gate workflow (queued, or
 * in progress: a trunk-red gate run fails on the break anyway, a mass merge clears them all) but the ones that go through
 * (`through`: a fix's PR, the hold's own PRs and the batch request's); and, while a mass merge merges, the trunk's own runs
 * of its trunkRuns workflows created after it began (never a tag's or a release branch's run: those are not the trunk).
 */
export function cancelPlan(h: CiHold, c: RepoCi, runs: readonly ActionsRun[], through: (pr: number) => boolean): { pr: ActionsRun[]; trunk: ActionsRun[] } {
  const open = runs.filter((r) => NOT_DONE.includes((r.status ?? '').toLowerCase()));
  const pr = open.filter((r) => r.event === 'pull_request' && workflowOf(r) === c.gateWorkflow).filter((r) => {
    const n = prOfRun(r);
    if (n !== undefined && through(n)) return false;
    // A trunk-red hold spares a run created before the first one seen failing on the break: it may predate the break (on
    // 2026-12-18, 12 of the PR runs queued when the sound.rs break was read passed; replay in w9701).
    return !(h.kind === 'trunk-red' && h.trunk?.since && (Date.parse(r.created_at ?? '') || 0) < (Date.parse(h.trunk.since) || 0));
  });
  // A fork's run names no PR: it is held like any other (it cannot be the batch's own).
  const since = Date.parse(h.at) || 0;
  const trunk =
    h.kind === 'mass-merge' && h.phase !== 'checking'
      ? open.filter((r) => r.head_branch === c.trunk && r.event !== 'pull_request' && c.trunkRuns.includes(workflowOf(r)) && (Date.parse(r.created_at ?? '') || 0) >= since)
      : [];
  return { pr, trunk };
}

/** The hold's reason line for a trunk-red hold. */
export function trunkWhy(b: TrunkBreak, trunk: string): string {
  if (b.kind === 'test') {
    return `${trunk} has a broken test: ${b.branches.length} pull requests' gates failed on ${b.test ?? b.key}${b.bases.length ? ` (${trunk} at ${b.bases[b.bases.length - 1].slice(0, 10)})` : ''}`;
  }
  return `${trunk} does not build: ${b.branches.length} pull requests' gates failed on the same error, ${b.key}${b.bases.length ? ` (${trunk} at ${b.bases[b.bases.length - 1].slice(0, 10)})` : ''}`;
}

/** What a held worker in a turn is told once (trunk-red or mass merge). */
export function trunkHoldTold(h: CiHold, request: string, refs: readonly string[], trunk: string): string {
  const what =
    h.kind === 'mass-merge'
      ? `${h.by} started a mass merge of ${h.repo} (${h.id}: "${clip(h.why, 160)}"): PR checks there are held and their runs cancelled while the batch merges, and until ${trunk} is green again after it.`
      : h.trunk?.kind === 'test'
        ? `${trunk} of ${h.repo} has a broken test (${h.id}: ${clip(h.trunk.test ?? h.why, 200)}): pull request gates there hit it until fixed, so FF Factory holds PR checks and cancels their runs until the fix merges.`
        : `${trunk} of ${h.repo} does not build (${h.id}: ${clip(h.trunk?.key ?? h.why, 200)}): every pull request gate there would fail on it, so FF Factory holds PR checks and cancels their runs until ${trunk} is fixed.`;
  return (
    `[CI hold] ${what} ${request}'s wait on CI on ${refs.join(', ')} now waits for that. ` +
    `Do not re-run, re-push, merge ${trunk} again or dispatch its CI: nothing you push can pass meanwhile. Finish what you are doing and end your turn with your still-open line. ` +
    `When ${trunk} is green again FF Factory wakes you once (one worker a minute) to merge ${trunk} and push (\`ff-pr push --merge-base\`), then block on its CI again. ` +
    `Merging is never held: a pull request that is already green may still be merged.`
  );
}

/** What a held worker is woken with when the hold clears: merge the trunk and push, once. */
export function trunkLiftText(h: CiHold, trunk: string): string {
  const what =
    h.kind === 'mass-merge'
      ? `the mass merge of ${h.repo} (${h.id}, ${h.by})`
      : h.trunk?.kind === 'test'
        ? `a broken test on ${trunk} of ${h.repo} (${h.id}: ${clip(h.trunk.test ?? h.why, 160)})`
        : `${trunk} of ${h.repo} not building (${h.id}: ${clip(h.trunk?.key ?? h.why, 160)})`;
  return (
    `PR CI was held for ${what}, and the hold cleared: ${h.cleared?.why ?? 'it was lifted'}. ` +
    `Its old runs tested the old ${trunk}: do not re-run them. Merge ${trunk} into your branch and push (\`ff-pr push --merge-base\`), then block on its CI with the new head (one run).`
  );
}

/** The one line of a hold for the ci_hold list and the ledger. */
export function trunkHoldLine(h: CiHold): string {
  const at = (s: string) => `${s.slice(0, 16).replace('T', ' ')}Z`;
  const state = h.cleared ? `cleared ${at(h.cleared.at)}: ${h.cleared.why}` : h.kind === 'mass-merge' ? (h.phase === 'checking' ? `holding: merged ${at(h.mergedAt ?? h.at)}, ${repoTrunkName(h)}'s check runs` : 'holding: merging') : 'holding';
  const n = h.cancelled ? `; cancelled ${h.cancelled.pr} PR run${h.cancelled.pr === 1 ? '' : 's'}${h.cancelled.trunk ? ` and ${h.cancelled.trunk} ${repoTrunkName(h)} run${h.cancelled.trunk === 1 ? '' : 's'}` : ''}` : '';
  const what = h.kind === 'mass-merge' ? `mass merge of ${h.repo}, set by ${h.by} at ${at(h.at)} ("${clip(h.why, 160)}")` : `PR CI on ${h.repo} held: ${clip(h.why, 200)}; set by ${h.by} at ${at(h.at)}`;
  return `${h.id}: ${what}; ${state}${n}`;
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
