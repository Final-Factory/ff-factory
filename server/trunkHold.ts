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
//
// w10270: a broken test holds only while the evidence says the trunk is broken. ffu-trunk-3 held on failures from before the
// fix, and ffu-trunk-4 held 36 minutes for a test that hangs now and then, 33 of them after its fix had merged. So: a killed
// test program counts under the test that hung (testsOfFailure); passes on the same trunk outweigh older failures
// (passEvidence); a green, mergeable fix means no hold; one other run goes through as a probe (pickProbe); and a hold with no
// new failure lapses after TRUNK_QUIET_MS.
import type { CiHold, MassMergeFailure, TrunkBreak } from '../shared/types.ts';
import { branchCarriesRequest } from '../shared/blockers.ts';
import { requestIdsIn, titleIdsIn } from './ledgerRules.ts';
import { NOT_DONE, prOfRun, workflowOf, type ActionsRun, type RepoCi } from './repoCi.ts';

/** Two branches' build failures this far apart or closer make a break (a judgment: tonight's two came 29 and 21 min apart). */
export const TRUNK_DETECT_WINDOW_MS = 2 * 3600_000;
/** A trunk-red hold lapses after this long whatever it reads, so a wrong reading never holds a repo's PRs for a night. */
export const TRUNK_HOLD_MAX_MS = 6 * 3600_000;
/**
 * w10270: a trunk-red hold lapses this long after its last evidence (it was set, or a run failed on its break). A probe run
 * goes through while it holds and takes 17 to 28 minutes (measured on ffu, 2026-12-22/23), so a trunk still broken renews it.
 */
export const TRUNK_QUIET_MS = 45 * 60_000;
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
  /** w10855: the OS of the job that failed it (osOfMode), if its mode names one. */
  os?: string;
  /** w10855: what the whole message names (failureNames). */
  names?: string[];
  /** Trunk base sha if recorded. */
  base?: string;
  /** PR head sha if recorded. */
  head?: string;
  /** w11841: PR target branch (`base.ref`), when read from GitHub (another PR's branch when stacked). */
  baseRef?: string;
  /** w11841: worker session id(s) owning this PR in the ledger, when known. */
  sessions?: string[];
  /** w11841: unmerged commit SHAs on this PR (not on trunk), when read from GitHub. */
  commits?: string[];
}

/** w10234: the method and the module or class of a Rust (`crate/mod::fn`) or NUnit (`Tests.Ns.Class.Method(...)`) test name. */
export function testNameNeedles(test: string | undefined): { shortName: string; modName: string } {
  const clean = (test ?? '').replace(/\(.*$/, '').trim();
  if (clean.includes('::')) {
    const shortName = clean.split('::').pop()!.toLowerCase();
    const [crate, bin = ''] = clean.split('::')[0].toLowerCase().split('/');
    // w10270: a crate's own test program (ffu-server/ffu_server) names no module: every request about the crate has it.
    return { shortName, modName: bin === crate.replace(/-/g, '_') ? '' : bin || crate };
  }
  const parts = clean.split('.').filter(Boolean);
  return { shortName: parts.at(-1)?.toLowerCase() ?? '', modName: parts.length >= 2 ? parts.at(-2)!.toLowerCase() : '' };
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
  /** w10855: the OS of the job that passed it (osOfMode), if its mode names one. */
  os?: string;
  base?: string;
  head?: string;
}

/** w10855: the OS a recorded job ran on, from its mode ("gate-Linux", "test-Windows"). Undefined for FF1's, which name none. */
export function osOfMode(mode: string | null | undefined): string | undefined {
  return /-(Linux|Windows|macOS)$/.exec(mode ?? '')?.[1];
}

/**
 * w10855: what a failure message names: source files (by base name), snake_case and PascalCase identifiers. What differs
 * between two failures of one cause is left out: numbers, times, thread ids, and the folders of an absolute path (a runner's
 * own, random temp folders), so any word with a digit too. `cut`: the message was cut there, and its last word may be half of one.
 */
export function failureNames(message: string, cut = false): string[] {
  const text = (cut ? message.replace(/[\w.]+$/, '') : message).replace(/(?:\b[A-Za-z]:|(?<![\w.)\]]))(?:[\\/]+[^\\/\s"',:()[\]]+)+/g, (p) => ` ${p.split(/[\\/]+/).pop()} `);
  const out = new Set<string>();
  for (const m of text.matchAll(/\w+(?:\.(?:rs|cs)\b)?/g)) {
    const w = m[0];
    if (/\.(?:rs|cs)$/.test(w)) out.add(w);
    else if (!/\d/.test(w) && w.length >= 8 && (/[A-Za-z]_[A-Za-z]/.test(w) || /^(?:[A-Z][a-z]+){2,}$/.test(w))) out.add(w);
  }
  return [...out];
}

/**
 * w10855: whether each branch fails the test for a reason of its own: every one's messages name something no other branch's
 * do. A test that checks a list (tick_census::every_station_tick_reader_is_classified) fails so on each pull request that
 * forgot its own entry: nothing is wrong with the test or the trunk. Two branches that name the same things fail alike.
 */
export function failForOwnReasons(fails: readonly TestFailure[]): boolean {
  const byBranch = new Map<string, Set<string>>();
  for (const f of fails) byBranch.set(f.branch, new Set([...(byBranch.get(f.branch) ?? []), ...(f.names ?? [])]));
  const all = [...byBranch.values()];
  return all.length >= 2 && all.every((mine) => [...mine].some((n) => all.every((other) => other === mine || !other.has(n))));
}

/** w10270: a test harness's name for a whole test program that was killed or crashed ("ffu-server/ffu_server::(binary)"). */
const WHOLE_BINARY = /::\(binary\)$/;

/**
 * w10270: the tests a failure is about, under the names their passes are recorded with. A Rust test program that was killed
 * is recorded as "<crate>/<bin>::(binary)" whichever of its tests hung, so three unrelated hangs read as one broken test and
 * no pass ever matched it (ffu-trunk-4). Its message names the tests in flight: "timed out: a::b after 240s, c::d after
 * 242s" or "(in flight: a::b, c::d)". Empty when it names none: nothing then says which test broke. Every other name (all of
 * FF1's: NUnit records a timeout under the test itself) is itself.
 */
export function testsOfFailure(name: string, message: string): string[] {
  if (!WHOLE_BINARY.test(name)) return [name];
  const program = name.replace(WHOLE_BINARY, '');
  const bin = program.split('/').pop() ?? '';
  const out = new Set<string>();
  const add = (t: string) => out.add(`${program}::${t.startsWith(`${bin}::`) ? t.slice(bin.length + 2) : t}`);
  const timed = /\btimed out: (.*)$/s.exec(message);
  if (timed) for (const m of timed[1].matchAll(/(?:^|, )(\w+(?:::\w+)*) after \d+/g)) add(m[1]);
  // Only names a comma or the bracket ends: the recorded message is cut at a length, and its last name may be half of one.
  const flight = /\(in flight: (.*)$/s.exec(message);
  if (flight) for (const m of flight[1].split(')')[0].matchAll(/(\w+(?:::\w+)*)(?=,)/g)) add(m[1]);
  const last = flight && flight[1].includes(')') ? /(\w+(?:::\w+)*)$/.exec(flight[1].split(')')[0]) : null;
  if (last) add(last[1]);
  return [...out];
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
  /** w11841: PR target branch (`base.ref`), when read from GitHub (another PR's branch when stacked). */
  baseRef?: string;
  /** w11841: worker session id(s) owning this PR in the ledger, when known. */
  sessions?: string[];
  /** w11841: unmerged commit SHAs on this PR (not on trunk), when read from GitHub. */
  commits?: string[];
}

// Escape sequences, and the timestamp GitHub puts before each log line.
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z /;
const MERGE_BASE_RE = /HEAD is now at [0-9a-f]{7,40} Merge [0-9a-f]{7,40} into ([0-9a-f]{7,40})/;
const CSHARP_ERR_RE = /([^\s:()]+\.cs)\((\d+),(\d+)\): error (CS\d+): (.*)$/;
const RUST_ERR_RE = /^error(\[E\d+\])?: /;
const RUST_SKIP_RE = /could not compile|aborting due to/;
const RUST_LOC_RE = /-->\s+(\S+?):(\d+):(\d+)/;

/** w11384: strip CR, ANSI escapes (only when ESC present), and leading GitHub ISO timestamp (only when shaped like one). */
function cleanLogLine(raw: string): string {
  let l = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (l.includes('\x1b')) l = l.replace(ANSI, '');
  if (l.length > 20 && l.charCodeAt(4) === 45 && l.charCodeAt(10) === 84) l = l.replace(STAMP, '');
  return l;
}

/**
 * The first compiler error of a build log, or undefined when it has none (a test failure, a runner fault). Rust: an
 * `error…:` line (not cargo's "could not compile" or "aborting") and the `--> file:line:col` under it. C#: Unity's
 * `Assets/Foo.cs(12,34): error CS0103: …`. The base is the trunk commit of actions/checkout's "HEAD is now at <sha>
 * Merge <head> into <base>".
 */
export function firstBuildError(log: string, lang: RepoCi['lang']): Omit<BuildFailure, 'run' | 'branch' | 'at' | 'pr' | 'trunk' | 'head'> | undefined {
  // w11384: pre-filter with native substring scans before cleaning or running regexes (an unguarded per-line regex over a
  // multi-MB Unity/Cargo log held the portal event loop for 1.4 s on 2026-12-25 10:30:48Z).
  let base: string | undefined;
  for (let pos = log.indexOf('HEAD is now at '); pos !== -1; pos = log.indexOf('HEAD is now at ', pos + 15)) {
    const start = log.lastIndexOf('\n', pos) + 1;
    const end = log.indexOf('\n', pos);
    const l = cleanLogLine(end === -1 ? log.slice(start) : log.slice(start, end));
    const m = MERGE_BASE_RE.exec(l);
    if (m) {
      base = m[1];
      break;
    }
  }
  const at = base ? { base } : {};
  const lines = log.split('\n');
  if (lang === 'csharp') {
    for (const raw of lines) {
      if (!raw.includes('CS') || !raw.includes('error') || !raw.includes('.cs')) continue;
      const l = cleanLogLine(raw);
      const m = CSHARP_ERR_RE.exec(l);
      if (m) {
        const file = m[1].replace(/\\/g, '/');
        return { key: `${file}:${m[2]}:${m[3]} ${m[4]}`, file, error: clip(l.trim(), 300), ...at };
      }
    }
    return undefined;
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.includes('error')) continue;
    const l = cleanLogLine(raw).trim();
    if (!RUST_ERR_RE.test(l) || RUST_SKIP_RE.test(l)) continue;
    const stop = Math.min(lines.length, i + 8);
    for (let j = i + 1; j < stop; j++) {
      const k = lines[j];
      if (!k.includes('-->')) continue;
      const m = RUST_LOC_RE.exec(cleanLogLine(k));
      if (m) {
        const file = m[1].replace(/\\/g, '/');
        return { key: `${file}:${m[2]}:${m[3]} ${l.replace(RUST_ERR_RE, '$1 ').trim()}`, file, error: clip(l, 300), ...at };
      }
    }
  }
  return undefined;
}

/** w11841: fields used to group stacked or same-worker PR failures into one failing source. */
export interface FailureOrigin {
  branch: string;
  head?: string;
  baseRef?: string;
  sessions?: readonly string[];
  commits?: readonly string[];
}

/**
 * w11841: count how many genuinely independent failing sources `fs` represent on `trunk`.
 * Excludes PRs known to target a non-default base branch (`baseRef !== trunk`), then unions failures that belong to the
 * same stack or worker:
 * - same head branch, or one PR's `baseRef` is another's head `branch` (or both share the same non-trunk `baseRef`),
 * - same head commit SHA,
 * - any shared unmerged non-trunk commit SHA (including one head appearing in another's unmerged commits),
 * - any shared ledger worker session id.
 */
export function independentSourceCount(fs: readonly FailureOrigin[], trunk?: string, opts?: { excludeNonTrunkBase?: boolean }): number {
  const excludeNonTrunk = opts?.excludeNonTrunkBase ?? true;
  const eligible = trunk && excludeNonTrunk ? fs.filter((f) => !f.baseRef || f.baseRef === trunk) : fs;
  const n = eligible.length;
  if (n <= 1) return n;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  // Precompute normalized commit sets (unmerged commits + head) and session sets per failure.
  const commitsOf = eligible.map((f) => {
    const set = new Set<string>();
    for (const c of f.commits ?? []) if (c) set.add(c.toLowerCase());
    if (f.head) set.add(f.head.toLowerCase());
    return set;
  });
  const sessionsOf = eligible.map((f) => new Set((f.sessions ?? []).filter(Boolean)));

  const shareCommit = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
    if (!a.size || !b.size) return false;
    for (const x of a) {
      if (b.has(x)) return true;
    }
    // Fallback for abbreviated SHAs (e.g., 10-char vs 40-char).
    for (const x of a) {
      for (const y of b) {
        if (sameSha(x, y)) return true;
      }
    }
    return false;
  };

  for (let i = 0; i < n; i++) {
    const a = eligible[i];
    for (let j = i + 1; j < n; j++) {
      if (find(i) === find(j)) continue;
      const b = eligible[j];
      const sameBranch = a.branch === b.branch;
      const stackedBranch =
        (!!a.baseRef && a.baseRef === b.branch) ||
        (!!b.baseRef && b.baseRef === a.branch) ||
        (!!trunk && !!a.baseRef && a.baseRef === b.baseRef && a.baseRef !== trunk);
      const sameHead = sameSha(a.head, b.head);
      const sharedSession = [...sessionsOf[i]].some((s) => sessionsOf[j].has(s));
      if (sameBranch || stackedBranch || sameHead || sharedSession || shareCommit(commitsOf[i], commitsOf[j])) {
        unite(i, j);
      }
    }
  }

  const roots = new Set<number>();
  for (let i = 0; i < n; i++) roots.add(find(i));
  return roots.size;
}

/**
 * The break `fails` show, or undefined: the newest key that two independent branches/PR stacks failed on within
 * TRUNK_DETECT_WINDOW_MS, among failures created after `since` (the last trunk-red hold of the repo cleared then:
 * failures from before its fix do not hold again); or, with `trunkGate`, the newest trunk run's own build error when
 * the newest finished trunk run failed so.
 */
export function detectBreak(fails: readonly BuildFailure[], o: { since?: string; now: number; trunk?: string; newestTrunk?: { run: number; failed: boolean } }): TrunkBreak | undefined {
  const since = Date.parse(o.since ?? '') || 0;
  const fresh = fails.filter((f) => (Date.parse(f.at) || 0) > since && o.now - (Date.parse(f.at) || 0) <= TRUNK_DETECT_WINDOW_MS);
  // A trunk run's own failure: only while it is the newest finished trunk run (a later green trunk run means it was fixed).
  const own = fresh.filter((f) => f.trunk && o.newestTrunk?.failed && o.newestTrunk.run === f.run);
  if (own.length) return breakOf(own);
  const byKey = new Map<string, BuildFailure[]>();
  for (const f of fresh.filter((x) => !x.trunk && (!o.trunk || !x.baseRef || x.baseRef === o.trunk))) {
    byKey.set(f.key, [...(byKey.get(f.key) ?? []), f]);
  }
  const hits = [...byKey.values()].filter((fs) => independentSourceCount(fs, o.trunk) >= 2);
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
    latestFailAt: s[s.length - 1].at,
    error: s[0].error,
    bases: [...new Set(s.map((f) => f.base).filter((b): b is string => !!b))],
    runs: s.map((f) => f.run),
    branches: [...new Set(s.map((f) => f.branch))],
    heads: [...new Set(s.map((f) => f.head).filter((h): h is string => !!h))],
  };
}

/**
 * w10234: detect a test broken on the trunk when at least TRUNK_TEST_BRANCHES independent branches/PR stacks fail the
 * exact same test in PR gates within TRUNK_DETECT_WINDOW_MS (after `since`, when the last trunk-red hold cleared).
 */
export function detectTestBreak(fails: readonly TestFailure[], o: { since?: string; now: number; trunk?: string; minBranches?: number }): TrunkBreak | undefined {
  const since = Date.parse(o.since ?? '') || 0;
  const minBranches = o.minBranches ?? TRUNK_TEST_BRANCHES;
  const fresh = fails.filter((f) => !!f.branch && (Date.parse(f.at) || 0) > since && o.now - (Date.parse(f.at) || 0) <= TRUNK_DETECT_WINDOW_MS);
  const byTest = new Map<string, TestFailure[]>();
  for (const f of fresh) byTest.set(f.test, [...(byTest.get(f.test) ?? []), f]);
  const count = (fs: readonly TestFailure[]) => independentSourceCount(fs, o.trunk, { excludeNonTrunkBase: false });
  const hits = [...byTest.values()].filter((fs) => count(fs) >= minBranches);
  if (!hits.length) return undefined;
  hits.sort(
    (a, b) =>
      count(b) - count(a) ||
      Math.max(...b.map((f) => Date.parse(f.at) || 0)) - Math.max(...a.map((f) => Date.parse(f.at) || 0)),
  );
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

/** w10270: a test's passes that say the trunk was good: no failure of a run created at or before `afterMs` counts as the trunk's. */
export interface PassEvidence {
  /** Infinity: the trunk's own run passes it at its tip. */
  afterMs: number;
  source: string;
  run?: number;
  sha?: string;
  branches?: number;
}

/**
 * w10234, w10270: up to when the trunk passed a test. A run tests the trunk as it was when the run was created, so passes and
 * failures are ordered by creation (they finish up to half an hour out of order). The trunk was good:
 * - at its tip, when a run of the trunk passed there; at any other trunk run's creation; or
 * - at the second newest pass among distinct pull request branches (two, so one fix passing on its own branch never excuses
 *   a real break; `isFix` leaves the known ones out altogether).
 * A test broken on the trunk fails every run created after it broke, so a pass clears every failure before it, not only when
 * it is newer than the newest one: a test that fails now and then never keeps three branches after its passes. A run whose
 * creation is not known proves nothing.
 */
export function passEvidence(
  passes: readonly TestPass[],
  o: { trunk: string; tip?: string; runCreated: ReadonlyMap<number, string>; isFix?: (p: TestPass) => boolean },
): PassEvidence | undefined {
  let best: PassEvidence | undefined;
  const byBranch = new Map<string, { ms: number; run: number }>();
  for (const p of passes) {
    const ms = Date.parse(o.runCreated.get(p.run) ?? '') || 0;
    if (p.source === 'master-batch' || p.branch === o.trunk) {
      const it = { source: p.source, run: p.run, ...(p.head ? { sha: p.head } : {}) };
      if (o.tip && sameSha(p.head, o.tip)) return { afterMs: Infinity, ...it };
      if (ms > (best?.afterMs ?? 0)) best = { afterMs: ms, ...it };
      continue;
    }
    if (!ms || !p.branch || o.isFix?.(p)) continue;
    if (ms > (byBranch.get(p.branch)?.ms ?? 0)) byBranch.set(p.branch, { ms, run: p.run });
  }
  const second = [...byBranch.values()].sort((a, b) => b.ms - a.ms)[1];
  if (second && second.ms > (best?.afterMs ?? 0)) {
    return { afterMs: second.ms, source: 'pr-gate', run: second.run, branches: [...byBranch.values()].filter((v) => v.ms >= second.ms).length };
  }
  return best;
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

/** w11438: whether a pull request carries the `fixes-trunk` label or `[fixes-trunk]` title mark. */
export function hasFixMark(pr: { labels?: readonly string[]; title?: string }): boolean {
  if ((pr.labels ?? []).some((l) => l.toLowerCase() === FIX_MARK)) return true;
  return (pr.title ?? '').toLowerCase().includes(`[${FIX_MARK}]`);
}

/**
 * w11438: whether a pull request is tied to one of `fixRequests` (lower-cased open red-main request ids):
 * by its `Request:` / `Part of:` line in the PR body (authoritative when present, so an ordinary PR naming its own
 * request cannot match by mentioning another in its title or branch), else by its title id or branch name.
 */
export function prMatchesFixRequest(
  pr: { body?: string; title?: string; branch?: string },
  fixRequests: ReadonlySet<string>,
): boolean {
  if (!fixRequests.size) return false;
  const bodyIds = requestIdsIn(pr.body ?? '');
  if (bodyIds.length) return bodyIds.some((id) => fixRequests.has(id.toLowerCase()));
  if (titleIdsIn(pr.title ?? '').ids.some((id) => fixRequests.has(id.toLowerCase()))) return true;
  if (pr.branch) {
    for (const id of fixRequests) if (branchCarriesRequest(pr.branch, id)) return true;
  }
  return false;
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
  return hasFixMark(pr);
}

/** Facts about the trunk since a hold began, for its clearing. */
export interface TrunkFacts {
  now: number;
  /** Files changed on the trunk from the break's newest base to its tip (undefined: not read). */
  changedSinceBase?: readonly string[];
  /** The trunk's tip (when read). */
  tip?: string;
  /** Trunk runs of the repo's trunkGreen workflows that finished after the hold began, newest first. */
  trunkRuns?: readonly Pick<ActionsRun, 'id' | 'conclusion' | 'created_at' | 'head_sha' | 'path' | 'gpuNote'>[];
  /** The newest trunk run that built and linted the trunk (RepoCi.trunkBuild), whatever its tests did. */
  built?: Pick<ActionsRun, 'id' | 'created_at' | 'head_sha' | 'path' | 'gpuNote'>;
  /** w10234: the fix PR for a trunk-red hold merged onto the trunk. */
  fixMerged?: { pr?: number; sha?: string };
  /** w10270: the one pull request run let through under the hold passed the test (or, for a build break, built). */
  probePassed?: { run: number; pr?: number };
  /** w10234: the broken test passes on the trunk (passEvidence), and fewer than TRUNK_TEST_BRANCHES branches fail it since. */
  testPassedOnTrunk?: { source: string; run?: number; sha?: string; branches?: number };
  /** w10234: trunk changed the broken file after the failing runs (even if merged before the hold was set). */
  fileFixedOnTrunk?: { file: string; sha: string; date: string };
}

/** The newest green run created since `since`. */
export const greenSince = <R extends Pick<ActionsRun, 'created_at' | 'conclusion'>>(runs: readonly R[] | undefined, since: number): R | undefined => (runs ?? []).find((r) => (Date.parse(r.created_at ?? '') || 0) >= since && r.conclusion === 'success');
/** w11800: what the run a line names left out, said right after it. */
const beside = (gpuNote: string | undefined) => (gpuNote ? `, but ${gpuNote}` : '');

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
    const green = greenSince(f.trunkRuns, since);
    if (green) return `${c}'s check after the mass merge passed (run ${green.id}${green.head_sha ? ` at ${green.head_sha.slice(0, 10)}` : ''})${beside(green.gpuNote)}`;
    if (f.built && (Date.parse(f.built.created_at ?? '') || 0) >= since) return `${c} builds and lints after the mass merge (run ${f.built.id}${f.built.head_sha ? ` at ${f.built.head_sha.slice(0, 10)}` : ''}; its tests are not held for)${beside(f.built.gpuNote)}`;
    return undefined;
  }
  if (h.kind !== 'trunk-red' || !h.trunk) return undefined;
  if (age >= TRUNK_HOLD_MAX_MS) return `it lapsed after ${Math.round(age / 3600_000)} h (FF Factory never holds a repo's PR checks longer on its own reading)`;
  const quiet = f.now - Math.max(Date.parse(h.at) || f.now, Date.parse(h.trunk.evidenceAt ?? '') || 0);
  if (f.fixMerged) return `the fix ${f.fixMerged.pr ? `pull request #${f.fixMerged.pr} ` : ''}merged into ${c}${f.fixMerged.sha ? ` (${f.fixMerged.sha.slice(0, 10)})` : ''}`;
  if (f.probePassed) return `the probe run ${f.probePassed.run}${f.probePassed.pr ? ` of #${f.probePassed.pr}` : ''}, created after the newest failure, ${h.trunk.kind === 'test' ? 'passes the test' : 'builds'} on ${c}`;
  if (f.testPassedOnTrunk) {
    const how = f.testPassedOnTrunk.branches
      ? `${f.testPassedOnTrunk.branches} PR gates since; too few failures are newer`
      : `${f.testPassedOnTrunk.source} run ${f.testPassedOnTrunk.run ?? '?'}${f.testPassedOnTrunk.sha ? ` at ${f.testPassedOnTrunk.sha.slice(0, 10)}` : ''}`;
    return `${c} passes ${h.trunk.test ?? h.trunk.key} (${how})`;
  }
  if (f.fileFixedOnTrunk) return `${c} changed ${f.fileFixedOnTrunk.file} at ${f.fileFixedOnTrunk.sha.slice(0, 10)} (${f.fileFixedOnTrunk.date}) after the failing runs: the fix is already on ${c}`;
  if (h.trunk.file && f.changedSinceBase?.includes(h.trunk.file)) return `${c} changed ${h.trunk.file} since the break${f.tip ? ` (now at ${f.tip.slice(0, 10)})` : ''}: the fix is in, or a revert`;
  const since = Date.parse(h.at) || 0;
  const green = greenSince(f.trunkRuns, since);
  if (green) return `${c}'s own CI passed after the break (${workflowOf(green)} run ${green.id})${beside(green.gpuNote)}`;
  // w10234: a build-only check clears a build break, never a test break (the trunk already compiles when a test is broken).
  if (h.trunk.kind !== 'test' && f.built && (Date.parse(f.built.created_at ?? '') || 0) >= since) return `${c} builds and lints again (${workflowOf(f.built)} run ${f.built.id})${beside(f.built.gpuNote)}`;
  if (quiet >= TRUNK_QUIET_MS) return `it lapsed: no run has failed on it for ${Math.round(quiet / 60_000)} min (new failures hold again)`;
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

/**
 * w10270: the one run a trunk-red hold lets through as a probe, of the pull request runs it would cancel: created after the
 * newest failure (so what it finds is news), one already running first, then the newest.
 */
export function pickProbe(b: TrunkBreak, runs: readonly ActionsRun[]): ActionsRun | undefined {
  const after = Date.parse(b.latestFailAt ?? b.since ?? '') || 0;
  const ms = (r: ActionsRun) => Date.parse(r.created_at ?? '') || 0;
  const live = (r: ActionsRun) => (r.status === 'in_progress' ? 1 : 0);
  return runs.filter((r) => ms(r) > after).sort((x, y) => live(y) - live(x) || ms(y) - ms(x))[0];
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
  const after =
    h.kind === 'mass-merge'
      ? `If the batch merges your PR without its own CI, you stay waiting on ${trunk}'s full check instead of waking at merge time — do not take a build slot to re-test ${trunk} alone; FF Factory wakes you (or closes merge-on-green) once ${trunk}'s full check passes, or wakes only blamed PRs if it fails. If your PR stays open, its CI wait goes back into FF Factory's CI queue at its old place when ${trunk} is ready: the queue merges ${trunk} in and starts one fresh run, and you are woken by its result, or if ${trunk} conflicts.`
      : `When ${trunk} is green again the wait goes back into FF Factory's CI queue at its old place: the queue merges ${trunk} in and starts one fresh run, and you are woken by its result, or if ${trunk} conflicts.`;
  return (
    `[CI hold] ${what} ${request}'s wait on CI on ${refs.join(', ')} now waits for that. ` +
    `Do not re-run, re-push, merge ${trunk} again or dispatch its CI: nothing you push can pass meanwhile. Finish what you are doing and end your turn with your still-open line. ` +
    `${after} ` +
    `Merging is never held: a pull request that is already green may still be merged.`
  );
}

/** w11362: what a merged-in-batch PR's worker is woken with once the mass merge's full trunk check passes. */
export function massMergeGreenText(h: CiHold, trunk: string, refs: readonly string[]): string {
  const tc = h.trunkCheck;
  const where = tc?.sha ? ` at ${tc.sha.slice(0, 10)}` : '';
  const run = tc?.run ? ` (run ${tc.run})` : '';
  return (
    `${refs.join(', ')} merged in the mass merge of ${h.repo} (${h.id}, ${h.by}), and the full check on merged ${trunk} passed${where}${run}${beside(tc?.gpuNote)}. ` +
    `This is your CI evidence — do not take a build slot or re-test ${trunk} yourself. Complete any after-merge steps and report DONE.`
  );
}

/** w11362: what a blamed merged-in-batch PR's worker is woken with when the mass merge's trunk check fails. */
export function massMergeRedText(h: CiHold, trunk: string, ref: string, failed: MassMergeFailure, reasons: readonly string[], hadMergeOnGreen = false): string {
  const where = failed.sha ? ` at ${failed.sha.slice(0, 10)}` : '';
  const holder = h.id.replace(/\.h\d+$/, '');
  const mog = hadMergeOnGreen ? ' The after-merge report you left with merge_on_green was not filed.' : '';
  return (
    `${ref} merged in the mass merge of ${h.repo} (${h.id}, ${h.by}), and ${trunk}'s check failed${where} (run ${failed.run}: ${clip(failed.summary, 240)})${beside(h.trunkCheck?.gpuNote)}. ` +
    `The failure points to your pull request (${reasons.slice(0, 3).join('; ')}). ` +
    `Check the failure, coordinate with ${holder} or fix forward / revert on ${trunk}, and report what you find.${mog}`
  );
}

/** w11362: what a merged-in-batch PR's worker is woken with if the mass merge hold ended (lifted/lapsed/closed) before the full trunk check passed. */
export function massMergeEndedText(h: CiHold | undefined, trunk: string, refs: readonly string[]): string {
  if (!h) return `${refs.join(', ')} merged during a mass merge whose hold record is gone. Check ${trunk}'s CI status before taking any build slot, complete any after-merge steps, and report DONE once ${trunk} is green.`;
  return (
    `${refs.join(', ')} merged in the mass merge of ${h.repo} (${h.id}, ${h.by}), and the hold ended before ${trunk}'s full check finished (${h.cleared?.why ?? 'it was lifted'}). ` +
    `Check ${trunk}'s CI status (do not take a build slot to re-test ${trunk} if a trunk check is already running or green), complete any after-merge steps, and report DONE once ${trunk} is green.`
  );
}

/**
 * w11362: parse a failed trunk check job log for blame signals: build error files, failing test names, and any explicit PR
 * numbers (e.g. culprit lines). Pure, no network.
 */
export function parseTrunkFailureLog(log: string, lang: RepoCi['lang']): { files: string[]; tests: string[]; prs: number[] } {
  const lines = log.split(/\r?\n/).map((l) => l.replace(ANSI, '').replace(STAMP, ''));
  const files = new Set<string>();
  const tests = new Set<string>();
  const prs = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue;
    // Explicit culprit / PR blame mentions (e.g. "culprit: #3452", "blamed PR #3452").
    for (const m of l.matchAll(/\b(?:culprit|blamed(?:\s+pr)?|reverted?)\b[^#\n]{0,24}#(\d+)\b/gi)) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) prs.add(n);
    }
    if (lang === 'csharp') {
      const ce = /([^\s:()]+\.cs)\((\d+),(\d+)\): error CS\d+:/.exec(l);
      if (ce) files.add(ce[1].replace(/\\/g, '/'));
      const nf = /^(?:\d+\)\s+)?Failed(?:\s*:)?\s+([A-Za-z_][\w.+(, )]+)/.exec(l);
      if (nf) tests.add(nf[1].trim());
    } else {
      if (/^error(\[E\d+\])?: /.test(l) && !/could not compile|aborting due to/.test(l)) {
        for (const k of lines.slice(i + 1, i + 8)) {
          const loc = /-->\s+(\S+?):(\d+):(\d+)/.exec(k);
          if (loc) {
            files.add(loc[1].replace(/\\/g, '/'));
            break;
          }
        }
      }
      // Rust cargo test: "test foo::bar ... FAILED"
      const ct = /^test\s+([A-Za-z_][\w:/-]+)\s+\.\.\.\s+FAILED\b/.exec(l);
      if (ct) tests.add(ct[1]);
      // Parallel / nextest runner: "FAIL [ 1.2s] ffu-sim/it::waypoints::case" or "FAIL ffu-sim/it::case"
      const nt = /^FAIL\s+(?:\[[^\]]*\]\s+)?([A-Za-z_][\w-]*\/[\w:/-]+)/.exec(l);
      if (nt) tests.add(nt[1]);
      // Panic line: "thread 'foo::bar' panicked at crates/ffu-sim/src/foo.rs:42:9:"
      const pan = /thread '([^']+)' panicked at ([^\s:]+\.rs):\d+:\d+/.exec(l);
      if (pan) {
        if (pan[1] !== 'main' && !/\s/.test(pan[1])) tests.add(pan[1]);
        files.add(pan[2].replace(/\\/g, '/'));
      }
    }
  }
  return { files: [...files], tests: [...tests], prs: [...prs] };
}

/** Pure test-to-file matcher (mirrors testHistory.ts ownSourceIn without creating a circular import). */
function testMatchesFiles(test: string, files: readonly string[]): string[] {
  const norm = files.map((f) => f.replace(/\\/g, '/'));
  const clean = test.split('(')[0]!.trim();
  if (clean.includes('::')) {
    const parts = clean.split('::');
    const target = (parts[0] ?? '').slice((parts[0] ?? '').indexOf('/') + 1);
    const mods = parts.slice(1, -1).filter((m) => !/^tests?$/.test(m));
    const name = (mods.at(-1) ?? target).toLowerCase();
    if (!name) return [];
    const inTests = parts.slice(1, -1).some((m) => /^tests?$/.test(m));
    return norm.filter((p) => {
      const f = p.toLowerCase();
      if (!f.endsWith('.rs')) return false;
      const file = f.slice(f.lastIndexOf('/') + 1, -3);
      const dir = f.slice(0, f.lastIndexOf('/'));
      const up = dir.slice(dir.lastIndexOf('/') + 1);
      return file === name || ((file === 'mod' || (inTests && /^tests?$/.test(file))) && up === name);
    });
  }
  const dots = clean.split('.').filter(Boolean);
  const cls = (dots.length >= 2 ? dots[dots.length - 2]! : dots[0] ?? '').split('+')[0]!.toLowerCase();
  if (!cls) return [];
  return norm.filter((p) => {
    if (!/\.cs$/i.test(p)) return false;
    const file = p.slice(p.lastIndexOf('/') + 1, -3).toLowerCase();
    return file === cls || file.startsWith(`${cls}.`);
  });
}

/**
 * w11362: reasons why a failed mass-merge trunk check points to merged PR `pr` (and its request `work`).
 * Empty array means the failure does NOT point to this PR, so its worker keeps waiting until the trunk is green.
 */
export function blameMergedPr(
  failed: Pick<MassMergeFailure, 'prs' | 'files' | 'tests'>,
  pr: { number: number; files?: readonly string[]; title?: string },
  work?: { title?: string; brief?: string },
): string[] {
  const reasons: string[] = [];
  if (failed.prs.includes(pr.number)) reasons.push(`the failure names PR #${pr.number}`);
  const prFiles = (pr.files ?? []).map((f) => f.replace(/\\/g, '/'));
  const prFilesLower = new Map(prFiles.map((f) => [f.toLowerCase(), f]));
  for (const ff of failed.files) {
    const fl = ff.replace(/\\/g, '/').toLowerCase();
    const hit = prFilesLower.get(fl) ?? prFiles.find((p) => p.toLowerCase().endsWith(`/${fl}`) || fl.endsWith(`/${p.toLowerCase()}`));
    if (hit) reasons.push(`PR #${pr.number} changed ${hit}`);
  }
  const textBlob = `${pr.title ?? ''}\n${work?.title ?? ''}\n${work?.brief ?? ''}`.toLowerCase();
  for (const test of failed.tests) {
    const matchedFiles = testMatchesFiles(test, prFiles);
    if (matchedFiles.length) {
      reasons.push(`failing test ${test} maps to ${matchedFiles[0]}`);
      continue;
    }
    const { shortName, modName } = testNameNeedles(test);
    if (shortName.length >= 6 && textBlob.includes(shortName)) {
      reasons.push(`failing test ${test} matches this request`);
      continue;
    }
    if (modName.length >= 6 && prFiles.some((f) => f.toLowerCase().includes(`/${modName}.`) || f.toLowerCase().includes(`/${modName}/`))) {
      reasons.push(`failing test ${test} matches module ${modName} changed by PR #${pr.number}`);
    }
  }
  return [...new Set(reasons)];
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
  const trunk = repoTrunkName(h);
  const state = h.cleared
    ? h.kind === 'mass-merge' && h.cleared.builtOnly && h.trunkCheck?.state !== 'green'
      ? `cleared for unmerged PRs ${at(h.cleared.at)} (built); merged PRs waiting on full ${trunk} check${h.trunkCheck?.state === 'red' ? ` (run ${h.trunkCheck.run} failed${beside(h.trunkCheck.gpuNote)}; waiting for green)` : ''}`
      : `cleared ${at(h.cleared.at)}: ${h.cleared.why}${h.kind === 'mass-merge' && h.trunkCheck?.state === 'green' && h.trunkCheck.run && !h.cleared.why.includes(String(h.trunkCheck.run)) ? `; full ${trunk} check passed (run ${h.trunkCheck.run}${h.trunkCheck.sha ? ` at ${h.trunkCheck.sha.slice(0, 10)}` : ''})${beside(h.trunkCheck.gpuNote)}` : ''}`
    : h.kind === 'mass-merge'
      ? h.phase === 'checking'
        ? `holding: merged ${at(h.mergedAt ?? h.at)}, ${trunk}'s check ${h.trunkCheck?.state === 'red' ? `failed (run ${h.trunkCheck.run})${beside(h.trunkCheck.gpuNote)}; waiting for green` : 'runs'}`
        : 'holding: merging'
      : 'holding';
  const n = h.cancelled ? `; cancelled ${h.cancelled.pr} PR run${h.cancelled.pr === 1 ? '' : 's'}${h.cancelled.trunk ? ` and ${h.cancelled.trunk} ${trunk} run${h.cancelled.trunk === 1 ? '' : 's'}` : ''}` : '';
  const what = h.kind === 'mass-merge' ? `mass merge of ${h.repo}, set by ${h.by} at ${at(h.at)} ("${clip(h.why, 160)}")` : `PR CI on ${h.repo} held: ${clip(h.why, 200)}; set by ${h.by} at ${at(h.at)}`;
  return `${h.id}: ${what}; ${state}${n}`;
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
