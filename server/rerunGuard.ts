import { ghOffThread } from './guardGh.ts';
import { simpleCommands } from './waitGuard.ts';
import { causeLines, tempLeakIn, tempLeakText, type LogStep, type TempLeak } from '../shared/ciLog.ts';
import { bareLine } from '../shared/ciVerdict.ts';

/**
 * The rerun guard of a worker's shell (w3784, ben). Ben's standing rule: "a flaky test gets its cause fixed. Never rerun it
 * to get green, and never lengthen a timeout on its own." It was written in the evidence-gate merge checklist and in
 * ffu-build-test, and workers that had not loaded those skills broke it twice on 2026-11-08: w3676 re-ran a flaky Windows
 * job, and w3738 re-ran ffu PR #510's failed `test (ffu-windows)` job (run 42538461342, attempt 3) past owner_term timeouts.
 *
 * checkFlakyRerun reads the jobs a rerun would start again from GitHub and refuses when one of them failed in a step
 * (`gh run rerun <id>`, `--failed`, `--job <id>`, and the API's `.../rerun`, `.../rerun-failed-jobs`, `.../jobs/<id>/rerun`).
 * A failed job may be rerun only when its runner died: zero steps, or the check run's annotation "The self-hosted runner
 * lost communication with the server" (run 42538461342's attempt 1, ffu-beast-2, had both). A run gh cannot read is refused
 * (fail closed). Like the rest of the guard it is a SEATBELT: a script file that reruns is the instructions' job.
 *
 * w3836 (ben): a job that failed in a step because its runner ran out of a resource may be rerun once, at attempt 1. ffu run
 * 42608839428's "clippy (ffu-windows)" on ffu-beast-3 failed writing an .rmeta with "Insufficient quota to complete the
 * requested service. (os error 1453)" while the same code passed clippy on macOS and the Windows test job beside it. The
 * job's log is read (`gh api .../actions/jobs/<id>/logs`): an out-of-resource error (RESOURCE_FAULT) with no real failure
 * beside it (REAL_FAILURE: a rustc error[E....], a failed test) passes; a second attempt, or a log that cannot be read, does not.
 *
 * w4136 (ben): a runner whose machine went down leaves a third shape. ffu run 43583298384's "test (ffu-windows)" (job
 * 132412690815, ffu-beast-2, attempt 1) died with BEAST: its cargo test step still reads status in_progress, conclusion null,
 * its log blob answers 404 BlobNotFound, it has no lost-communication annotation, and the portal journal has "machine beast
 * disconnected" at 10:14:14Z, its completed_at. So a failed job with no failed step also passes when a step never finished
 * (status not completed, or no conclusion), when its log is missing (404), or when its runner's machine disconnected within
 * a minute of its completed_at by the portal's own journal (machineDrop, read through portal_logs). A job that has a step
 * that concluded failure is still refused, whatever else it shows. A timed-out job passes only on the annotation or the drop:
 * a hung test leaves its step unfinished too.
 *
 * w5271 (lothsahn): a runner whose service was stopped mid-step leaves a fourth shape. ffu run 45155653650's "check" (job
 * 137627783371, ffu-biscuit-4, attempt 1) has a step that concluded failure, and its log ends with "##[error]Process completed
 * with exit code 143." and then "##[error]The runner has received a shutdown signal. ...": a global OOM kill on biscuit hit
 * the test binary and systemd's OOMPolicy=stop stopped the runner's unit. A failed step passes when its log shows that pair
 * (exit 143, SIGTERM, then the runner's own annotation within a few lines) and no real failure (REAL_FAILURE) anywhere in it.
 * The annotation is read from the log, since a fine-grained token cannot read check-run annotations.
 *
 * w6140 (ben): the Linux OOM killer's SIGKILL leaves a fifth shape, an out-of-memory fault like w3836's but with no message.
 * ffu run 45857906682's "check" (job 140043729184, ffu-biscuit-2, attempt 1) failed in its lavapipe step with
 * "./tools/run_built_tests.sh: line 51: 344007 Killed", and the same job's runner-health step then printed "swap free 5 MB of
 * 8191 MB" and "##[warning]swap is 100 % full". A kill (bash's "<pid> Killed", exit code 137, cargo's "signal: 9, SIGKILL", or sccache's "terminated by signal 9")
 * inside a step that failed counts as out of memory only beside that evidence in the same job's log (oomKill): swap under 1 %
 * free, or available memory under 5 % of RAM. A kill without it stays a real failure: a SIGKILL can also be a test's own doing.
 *
 * w9894 (lothsahn): a Unity editor that timed out waiting for its license on a loaded runner host exits 198 before any test.
 * A step that failed so (exit 198, "No valid Unity Editor license found", no test result: unityLicenseFault) is rerun once,
 * at attempt 1, like w3836's resource fault.
 *
 * w11417 (lothsahn): a job whose only failed step is actions/checkout because git could not reach github.com ran no code
 * or test of ours. ff-factory PR #2735's "Worker update (windows-latest)" (job 160092186635, run 51784748639, attempt 1,
 * 2026-12-25) failed three tries in actions/checkout with "fatal: unable to access 'https://github.com/Final-Factory/ff-factory/':
 * Failed to connect to github.com:443 after 21044 ms: Could not connect to server". A job whose sole failed step is
 * actions/checkout and whose log shows a network failure reaching github.com (could not connect, could not resolve host,
 * connection reset or timed out, HTTP 5xx) with no non-network checkout error or real failure (checkoutNetworkFault) is
 * rerun once, at attempt 1, like w3836 and w9894.
 */

export interface RerunStep {
  /** w11744: when it ran, to find its lines in the job's log. */
  startedAt?: string | null;
  completedAt?: string | null;
  name: string;
  /** queued, in_progress, completed, pending (w4136: a step not completed when its job ended died with its runner). */
  status?: string;
  conclusion: string | null;
}

export interface RerunJob {
  id: number;
  name: string;
  conclusion: string | null;
  steps: RerunStep[];
  /** The run attempt the job belongs to (1 before any rerun). Absent: unknown, so no resource-fault rerun. */
  run_attempt?: number;
  /** w4136: the runner it ran on ("ffu-beast-2") and when it ended, for the portal's machine drop records. */
  runner_name?: string | null;
  completed_at?: string | null;
}

/**
 * w4136: the portal's record of the machine a runner runs on disconnecting near a time: a line saying so, undefined when
 * none, `{ error }` when the records cannot be read.
 */
export type MachineDropReader = (runner: string, at: string) => Promise<string | undefined | { error: string }>;

/** What a rerun names: the run, or one job; `repo` is gh's OWNER/REPO, absent for the cwd's own repository. */
export interface RerunTarget {
  repo?: string;
  run?: string;
  job?: string;
}

/**
 * Reads the jobs a rerun would start again (the run's latest attempt, or the one job) and a job's check-run annotation
 * messages and log. A failure answers `{ error }`.
 */
export interface RerunReader {
  jobs(t: RerunTarget, cwd: string | undefined, env?: Record<string, string | undefined>): Maybe<RerunJob[] | { error: string }>;
  annotations(repo: string | undefined, job: number, cwd: string | undefined, env?: Record<string, string | undefined>): Maybe<string[] | { error: string }>;
  log(repo: string | undefined, job: number, cwd: string | undefined, env?: Record<string, string | undefined>): Maybe<string | { error: string }>;
  /**
   * w7298: a newer run of the same workflow on the same branch at another head commit ("run 47242988306 at 7f8992d4f"),
   * undefined when there is none, `{ error }` when it cannot be read (the check then lets the rerun through).
   */
  newer?(t: RerunTarget, cwd: string | undefined, env?: Record<string, string | undefined>): Maybe<string | undefined | { error: string }>;
}

export const RULE = '"a flaky test gets its cause fixed. Never rerun it to get green, and never lengthen a timeout on its own."';
const ROUTE =
  'Fix the flake\'s cause instead; or, when that fix already has its own request, merge past the unrelated red and name that ' +
  'request (wNNN) in the PR. Only a job whose runner died may be rerun: zero steps, or the annotation "The self-hosted runner ' +
  'lost communication with the server", or a step that ended with exit code 143 and "The runner has received a shutdown signal" ' +
  'and no failed test, or (with no step that failed) a step that never finished, a missing log (404), or its ' +
  'runner\'s machine disconnecting from the portal within a minute of the job\'s end; or, once (attempt 1), a step that failed because the runner ran out of memory, disk, ' +
  'page file or commit quota (os error 1453, 1455, 112, 28, or Rust\'s "memory allocation of N bytes failed" abort, exit 0xC0000409, with any failed test inside the binary that aborted; a rustc E0786 whose own note says the page file refused its mmap, with an E0463 after it; a linker\'s "LLVM ERROR: out of memory"), or a process SIGKILLed ("Killed", exit code 137) while the ' +
  'job\'s runner-health step shows swap full or available memory under 5 % of RAM; or, once (attempt 1), a Unity editor that exited 198 with ' +
  '"No valid Unity Editor license found" and no test result; or, once (attempt 1), a job whose only failed step is actions/checkout and whose ' +
  'log shows a network failure reaching github.com (could not connect, could not resolve host, connection reset or timed out, HTTP 5xx).';
const LOST = /self-hosted runner lost communication with the server/i;

/**
 * w3836: the runner ran out of a resource. Windows: 1453 "Insufficient quota to complete the requested service" (commit
 * memory, ffu run 42608839428), 1455 "The paging file is too small" (LNK1171 cites it), 112 "There is not enough space on
 * the disk"; POSIX: 28 "No space left on device"; and a process out of memory.
 */
export const RESOURCE_FAULT =
  /\(os error (?:1453|1455|112|28)\)|Insufficient quota to complete the requested service|paging file is too small|LNK1171.*\b1455\b|No space left on device|not enough space on the disk|\bout of memory\b|memory allocation of \d+ bytes failed/i;
/** w3836: a real failure in the same log keeps the rerun refused: a rustc error code, a failed test, a panic (w6409: outside a binary that ran out of memory). */
export const REAL_FAILURE = /error\[E\d{4}\]|test result: FAILED|^\s*failures:\s*$|panicked at/im;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** w3836: the out-of-resource line of a job's log, when that and no real failure is why it failed. Exported for tests. */
export function resourceFault(log: string, steps?: readonly LogStep[]): string | undefined {
  const lines = log.replace(ANSI, '').split(/\r?\n/);
  if (!rustcErrorsAreMemory(lines)) return undefined;
  if (segments(lines).some((seg) => seg.some((l) => REAL_FAILURE.test(l)) && !seg.some((l) => ALLOC_FAULT.test(l)))) return undefined;
  // w11744: the line must stand in the step that failed, and not be what a passing test printed.
  const said = causeLines(log.replace(ANSI, ''), steps);
  if (tempLeakOf(log, steps) && !said.some((l) => COMMAND_FAILED.test(l))) return undefined;
  return said.find((l) => RESOURCE_FAULT.test(l))?.replace(/^\S+Z\s+/, '').trim().slice(0, 240);
}

/** w11744: the command under the temp leak check failed too; the check's own exit code 1 hides the command's. */
const COMMAND_FAILED = /^(?:\S+Z\s+)?(?:##\[error\])?(?:error(?:\[E\d+\])?: |run_tests_parallel: FAILED\b|memory allocation of \d+ bytes failed|LLVM ERROR)|\bexit (?:code )?(?:-9|137|3221226505)\b/;

/** w11744: what the temp leak check of the step that failed found left behind; undefined when it found nothing or did not run. */
export function tempLeakOf(log: string, steps?: readonly LogStep[]): TempLeak | undefined {
  return log.includes('temp leak check: the command left') ? tempLeakIn(causeLines(log, steps).map(bareLine)) : undefined;
}

/** w6409: a rustc error code refuses wherever it is; a failed test only outside a binary that itself ran out of memory. */
const RUSTC_ERROR = /error\[E(\d{4})\]/;
/**
 * w9942: rustc could not map a dependency's metadata because the page file or commit quota ran out. ffu run 50483266482
 * (PR #2824, ffu-beast-2, 2026-12-19): every rustc error was `error[E0786]: found invalid metadata files for crate ...`
 * with the note "failed to mmap file '...rlib': The paging file is too small for this operation to complete. (os error
 * 1455)", then a knock-on `error[E0463]: can't find crate`, and rust-lld's "LLVM ERROR: out of memory" (RESOURCE_FAULT).
 */
const MMAP_FAULT = /\(os error (?:1453|1455)\)|paging file is too small/i;
const TIMESTAMP = /^\S+Z\s/;
const STEP_RUN = /##\[group\]Run /;
/**
 * w9942: every rustc error in the log is out of memory: an E0786 whose own lines (up to the next blank line or the next
 * error or warning) carry MMAP_FAULT, or an E0463 after such an E0786 in the same step (the same cargo run). Any other
 * rustc error code, or an E0786 without the note, refuses as before.
 */
function rustcErrorsAreMemory(lines: string[]): boolean {
  let memoryE0786 = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (STEP_RUN.test(l)) memoryE0786 = false;
    const code = RUSTC_ERROR.exec(l)?.[1];
    if (code === undefined) continue;
    if (code === '0463' && memoryE0786) continue;
    if (code !== '0786') return false;
    let mmap = false;
    for (let j = i + 1; j < lines.length; j++) {
      const body = lines[j]!.replace(TIMESTAMP, '');
      if (!body.trim() || /^(?:error|warning)\b/.test(body)) break;
      if (MMAP_FAULT.test(body)) mmap = true;
    }
    if (!mmap) return false;
    memoryE0786 = true;
  }
  return true;
}
/**
 * w6409: a test binary that ran out of commit memory: Rust's allocation abort ("memory allocation of N bytes failed", exit
 * 0xC0000409 = 3221226505 on Windows) or the page file refusing it (os error 1455). ffu run 46000116814 (PR #1251, BEAST,
 * 2026-11-27): ffu-server's directory test got 1455 and the abort, so its test failed with "replica 0 did not start" and a
 * panic; two other binaries aborted outright. A failure in a binary's own output beside one of these lines is that fault's.
 */
const ALLOC_FAULT = /memory allocation of \d+ bytes failed|\(os error 1455\)|paging file is too small/i;
/** w6409: cargo test prints "running N tests" at each test binary's start; the log splits into one segment per binary. */
const BINARY_START = /^(?:\S+Z\s+)?\s*running \d+ tests?\s*$/;
function segments(lines: string[]): string[][] {
  const out: string[][] = [[]];
  for (const l of lines) {
    if (BINARY_START.test(l)) out.push([]);
    out[out.length - 1]!.push(l);
  }
  return out;
}

/** w6140, w10546: a SIGKILLed process: bash's job report ("<script>: line 51: 344007 Killed"), exit 137, cargo's signal 9, or Python subprocess's negative return code (run_tests_parallel.py: "(exit -9)", w6229; warp_tests.py: "(exit -9, SIGKILL: ...)", w10546; only -9), or sccache's report of a compiler it wrapped ("sccache: Compile terminated by signal 9", w10816; cargo's own error then names no signal). */
const KILLED = /\bline \d+:\s+\d+ Killed\b|##\[error\]Process completed with exit code 137\.|signal: 9, SIGKILL|\(exit -9(?:,|\))|sccache: Compile terminated by signal 9\b/;
const STEP_START = /##\[group\]Run /;
const STEP_FAILED = /##\[error\]Process completed with exit code \d+\./;
/** w6140: ffu's tools/ci-runners/runner_health.sh line, and its warning when swap is over 90 % full. */
const HEALTH = /runner health \(([^)]*)\): available (\d+) MB of (\d+) MB, swap free (\d+) MB of (\d+) MB/;
const SWAP_FULL = /##\[warning\]swap is 100 % full/;
/** w10285: ffu's run_tests_parallel.py / build_gate.py swap line (e.g. "swap 0.0 of 8.0 GB free" right before an OOM kill that frees swap before runner_health.sh runs). */
const GATE_SWAP = /\bswap (\d+(?:\.\d+)?) of (\d+(?:\.\d+)?) GB free\b/i;
/** w10285, w10546: a step or warp_tests process killed by SIGKILL (exit code 137 or `(exit -9, SIGKILL...`) with no real failure anywhere in the log (does not match `exit -9: timed out:`). */
const EXIT_137 = /##\[error\]Process completed with exit code 137\.|\(exit -9,\s*SIGKILL\b/;
/**
 * w6140: available memory under this share of RAM at the health step counts as memory pressure. The step runs after the
 * kill freed the killed process's memory (biscuit-2 read 5611 of 27186 MB then, 21 %), so a low reading there means the
 * machine stayed near exhaustion even without it; w5213's thrash on biscuit read 0.7 GB of 26 GB (2.7 %). 5 % is about
 * 1.3 GB on a 27 GB runner: below a normal job's footprint, so a healthy runner does not read under it.
 */
export const AVAILABLE_FLOOR = 0.05;
/** w10285: swap free under 5 % of swap total in build_gate/run_tests_parallel (e.g. 0.0–0.2 of 8.0 GB free) counts as swap exhaustion. */
export const SWAP_GATE_FLOOR = 0.05;

/**
 * w6140, w10285: the kill line and the memory evidence when a step that failed had a process SIGKILLed and the job's
 * runner-health or build_gate/run_tests_parallel lines show memory/swap pressure, with no real failure in the log;
 * undefined otherwise. Exported for tests.
 */
export function oomKill(log: string): string | undefined {
  const lines = log.replace(ANSI, '').split(/\r?\n/);
  if (lines.some((l) => REAL_FAILURE.test(l))) return undefined;
  const k = lines.findIndex((l, i) => {
    if (!KILLED.test(l)) return false;
    if (STEP_FAILED.test(l)) return true;
    for (const n of lines.slice(i + 1)) {
      if (STEP_START.test(n)) return false;
      if (STEP_FAILED.test(n)) return true;
    }
    return false;
  });
  if (k < 0) return undefined;
  let pressure: string | undefined;
  for (const l of lines) {
    const h = HEALTH.exec(l);
    if (h) {
      const [avail, total, swapFree, swap] = [h[2], h[3], h[4], h[5]].map(Number);
      if (swap > 0 && swapFree * 100 < swap) pressure = `swap free ${swapFree} MB of ${swap} MB`;
      else if (total > 0 && avail < total * AVAILABLE_FLOOR) pressure = `available ${avail} MB of ${total} MB`;
    } else if (SWAP_FULL.test(l)) {
      pressure ??= 'swap is 100 % full';
    } else {
      const g = GATE_SWAP.exec(l);
      if (g) {
        const [swapFree, swap] = [Number(g[1]), Number(g[2])];
        if (swap > 0 && swapFree / swap < SWAP_GATE_FLOOR) pressure = `swap ${g[1]} of ${g[2]} GB free`;
      }
    }
    if (pressure) break;
  }
  if (!pressure) return undefined;
  const clean = (l: string) => l.replace(/^\S+Z\s+/, '').replace(/\s+/g, ' ').trim();
  return `${clean(lines[k]).slice(0, 160)}; runner health: ${pressure}`;
}

/**
 * w10285: a step killed by SIGKILL (`Process completed with exit code 137.`) with no real failure anywhere in the log.
 * Used as a fallback after oomKill when the kill freed swap before runner_health.sh ran and no gate line logged swap.
 */
export function exit137NoFailure(log: string, steps?: readonly LogStep[]): string | undefined {
  const lines = log.replace(ANSI, '').split(/\r?\n/);
  if (lines.some((l) => REAL_FAILURE.test(l))) return undefined;
  const line = causeLines(log.replace(ANSI, ''), steps).find((l) => EXIT_137.test(l));
  if (!line) return undefined;
  return line.replace(/^\S+Z\s+/, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** w10285: the job shape classifyMachineFailure needs (satisfied by both RerunJob and masterBatch.ts RunJob). */
export interface MachineFailureJob {
  conclusion?: string | null;
  steps?: readonly { name?: string; status?: string; conclusion: string | null; startedAt?: string | null; completedAt?: string | null }[];
}

export interface MachineFailure {
  kind: 'oom' | 'resource' | 'runner-stopped' | 'runner-lost' | 'unity-license' | 'checkout-network' | 'exit-137';
  reason: string;
  /** True when the runner itself died (may rerun on any attempt); false for a one-time attempt-1 resource/OOM fault. */
  runnerDied: boolean;
}

/**
 * w10285: the single shared machine-kill / infrastructure-failure classifier used by BOTH the rerun guard (checkFlakyRerun)
 * and FFU's main-red detection (server/ffuPostMerge.ts). Mirrors Final-Factory/ffu tools/ci-runners/machine_kill.py.
 * Returns undefined when the failure is (or may be) a real code/test failure.
 */
export function classifyMachineFailure(
  job: MachineFailureJob,
  log?: string | { missing?: boolean } | null,
  annotations?: readonly string[],
): MachineFailure | undefined {
  if (typeof log === 'string') {
    if (runnerStopped(log)) return { kind: 'runner-stopped', reason: 'runner stopped (exit 143 / shutdown signal)', runnerDied: true };
    if (LOST.test(log) && causeLines(log, job.steps).some((l) => LOST.test(l))) return { kind: 'runner-lost', reason: 'self-hosted runner lost communication with the server', runnerDied: true };
    const oom = oomKill(log);
    if (oom) return { kind: 'oom', reason: oom, runnerDied: false };
    const res = resourceFault(log, job.steps);
    if (res) return { kind: 'resource', reason: res, runnerDied: false };
    const lic = unityLicenseFault(log);
    if (lic) return { kind: 'unity-license', reason: lic, runnerDied: false };
    const net = isOnlyCheckoutFailed(job) ? checkoutNetworkFault(log) : undefined;
    if (net) return { kind: 'checkout-network', reason: net, runnerDied: false };
    const e137 = exit137NoFailure(log, job.steps);
    if (e137) return { kind: 'exit-137', reason: e137, runnerDied: false };
  }
  const hasFailedStep = (job.steps ?? []).some((s) => s.conclusion === 'failure');
  if (!hasFailedStep) {
    if (job.steps && job.steps.length === 0) return { kind: 'runner-lost', reason: 'runner died (zero steps)', runnerDied: true };
    if (job.conclusion === 'failure' && job.steps?.some((s) => (s.status !== undefined && s.status !== 'completed') || s.conclusion === null || s.conclusion === undefined)) {
      return { kind: 'runner-lost', reason: 'runner died (step never finished)', runnerDied: true };
    }
    if (annotations?.some((n) => LOST.test(n))) return { kind: 'runner-lost', reason: 'self-hosted runner lost communication with the server', runnerDied: true };
    if (job.conclusion === 'failure' && log && typeof log === 'object' && log.missing) {
      return { kind: 'runner-lost', reason: 'runner died (job log missing / 404)', runnerDied: true };
    }
  }
  return undefined;
}

/**
 * w9894 (lothsahn): the Unity editor that never got its license. FinalFactory run 50454387840's "Test in editmode" (job
 * 155679572825, ffghr-loth2400-3, attempt 1, PR #4820) loaded the project for 335 s on a host at load1 84-198 on 40 CPUs,
 * then logged "[Licensing::Client] Error: Timed-out after 30.00s, waiting for EntitlementDetailsResponse" and "No valid Unity
 * Editor license found. Please activate your license." and exited 198, Unity's license failure, before its first test. A step
 * that failed with exit 198 beside that line and no test result (the runner's summary or exit line, the results step's totals,
 * a failed test case) or real failure anywhere in the log is the runner host's, not the change's.
 */
// eslint-disable-next-line no-control-regex
const SCRIPT_ECHO = /^\x1b\[36;1m/;
const UNITY_NO_LICENSE = /No valid Unity Editor license found/;
const EXIT_198 = /##\[error\]Process completed with exit code 198\./;
const UNITY_TEST_RESULT = /^\[MergeGateTestRunner\] (?:\w+: \d+ passed|exiting with)|^Total: \d+ \| Passed: \d+|^\s*FAIL: |result="Failed"/;

/** w9894: the license line of a job whose editor exited 198 for want of a license before any test result. Exported for tests. */
export function unityLicenseFault(log: string): string | undefined {
  // A step's own script is echoed into the log in cyan (ESC[36;1m), and FinalFactory's prints `result="Failed"` and
  // "FAIL:" as code: those lines are the workflow, not its output (run 50454387840's attempt 1 was refused on them).
  const lines = log
    .split(/\r?\n/)
    .map((l) => l.replace(/^\S+Z /, ''))
    .filter((l) => !SCRIPT_ECHO.test(l))
    .map((l) => l.replace(ANSI, ''));
  if (!lines.some((l) => EXIT_198.test(l))) return undefined;
  if (lines.some((l) => REAL_FAILURE.test(l) || UNITY_TEST_RESULT.test(l))) return undefined;
  return lines.find((l) => UNITY_NO_LICENSE.test(l))?.trim().slice(0, 240);
}

/**
 * w11417 (lothsahn): a job whose only failed step is actions/checkout because git could not reach github.com.
 * ff-factory PR #2735's "Worker update (windows-latest)" (job 160092186635, run 51784748639, attempt 1, 2026-12-25)
 * failed three tries in actions/checkout with "fatal: unable to access 'https://github.com/Final-Factory/ff-factory/':
 * Failed to connect to github.com:443 after 21044 ms: Could not connect to server". No code of ours was checked out
 * and no test ran. Matches only when actions/checkout is the sole failed step (never Post Run actions/checkout or
 * another step) and the checkout log shows a network error reaching github.com with no non-network checkout error
 * (auth/4xx, missing ref, merge conflict) or real failure.
 */
const CHECKOUT_STEP = /^Run actions\/checkout@/i;
const CHECKOUT_GROUP = /^##\[group\]Run actions\/checkout@/i;
const NEXT_GROUP_OR_POST = /^##\[group\]Run |^Post job cleanup\./;
const COMMAND_ECHO = /^\[command\]/;
const GITHUB_HOST = /(?:https?:\/\/(?:[^/\s@]+@)?|\b(?:to|host:?)\s+)github\.com(?=$|[:/'"\s,)])/i;
const GITHUB_NETWORK_ERR =
  /could not connect|failed to connect|could not resolve host|connection (?:was )?reset|connection refused|network is unreachable|\btimed? ?out\b|empty reply from server|returned error:\s*5\d\d\b|\bHTTP\s+5\d\d\b|\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/i;
const RPC_HTTP_5XX = /\bRPC failed;\s*HTTP\s+5\d\d\b/i;
const CHECKOUT_NON_NETWORK =
  /returned error:\s*4\d\d\b|authentication failed|repository\s+'[^']*'\s+not found|remote:\s*Repository not found|couldn't find remote ref|not our ref|permission denied|merge conflict|CONFLICT \(|invalid refspec|reference is not a tree|could not read Username|invalid reference:/i;

/** w11417: true when the job's only failed step is actions/checkout (never Post Run actions/checkout or another step). */
export function isOnlyCheckoutFailed(job: MachineFailureJob): boolean {
  const failed = (job.steps ?? []).filter((s) => s.conclusion === 'failure');
  return failed.length === 1 && CHECKOUT_STEP.test(failed[0]!.name ?? '');
}

/** w11417: the github.com network-failure line of an actions/checkout log, when no non-network or real failure is present. Exported for tests. */
export function checkoutNetworkFault(log: string): string | undefined {
  const lines = log
    .split(/\r?\n/)
    .map((l) => l.replace(/^\S+Z /, ''))
    .filter((l) => !SCRIPT_ECHO.test(l))
    .map((l) => l.replace(ANSI, ''));
  if (lines.some((l) => REAL_FAILURE.test(l))) return undefined;

  // When the full job log has step groups, inspect only actions/checkout step sections so a later if: failure() step cannot spoof it.
  const hasCheckoutGroup = lines.some((l) => CHECKOUT_GROUP.test(l));
  const scope: string[] = [];
  if (hasCheckoutGroup) {
    let inCheckout = false;
    for (const l of lines) {
      if (CHECKOUT_GROUP.test(l)) {
        inCheckout = true;
        scope.push(l);
      } else if (inCheckout && NEXT_GROUP_OR_POST.test(l)) {
        inCheckout = false;
      } else if (inCheckout) {
        scope.push(l);
      }
    }
  } else {
    scope.push(...lines);
  }

  if (scope.some((l) => CHECKOUT_NON_NETWORK.test(l))) return undefined;
  const hasGithubRemote = scope.some((l) => GITHUB_HOST.test(l));
  const hit = scope.find(
    (l) => !COMMAND_ECHO.test(l) && ((GITHUB_HOST.test(l) && GITHUB_NETWORK_ERR.test(l)) || (hasGithubRemote && RPC_HTTP_5XX.test(l))),
  );
  return hit?.trim().slice(0, 240);
}

const EXIT_143 = /##\[error\]Process completed with exit code 143\./;
const RUNNER_STOPPED = /##\[error\]The runner has received a shutdown signal/;

/**
 * w5271: the runner's service was stopped under the step: its log has an exit 143 line with the runner's stop annotation
 * within the next three lines, and no real failure. Exported for tests.
 */
export function runnerStopped(log: string): boolean {
  const lines = log.replace(ANSI, '').split(/\r?\n/);
  if (lines.some((l) => REAL_FAILURE.test(l))) return false;
  return lines.some((l, i) => EXIT_143.test(l) && lines.slice(i + 1, i + 4).some((n) => RUNNER_STOPPED.test(n)));
}

/** A job the rerun starts again because it failed (a cancelled or skipped job is not a red test). */
const FAILED = new Set(['failure', 'timed_out']);

type Maybe<T> = T | Promise<T>;

/**
 * w6237: the trusted gh on the probe thread (server/hostProbe.ts): this check runs in the portal on every `gh run rerun`.
 * Its output, or a throw carrying gh's stderr (what readJobLog and why() read).
 */
async function gh(args: string[], cwd: string | undefined, env?: Record<string, string | undefined>, timeoutMs = 20_000, maxBuffer?: number): Promise<string> {
  const r = await ghOffThread(args, timeoutMs, { ...(cwd ? { cwd } : {}), env: { ...process.env, ...env } as NodeJS.ProcessEnv, ...(maxBuffer ? { maxBuffer } : {}) });
  if (r.code !== 0) throw Object.assign(new Error(r.stderr.trim() || `gh exited ${r.code}`), { stderr: r.stderr });
  return r.stdout;
}

const why = (e: unknown) => {
  const err = e as { stderr?: string; message?: string };
  return (String(err.stderr ?? '').trim().split('\n').pop() || err.message || String(e)).slice(0, 300);
};

/** RerunReader through gh api; `{owner}/{repo}` is gh's own placeholder for the cwd's repository. */
export const ghRerunReader: RerunReader = {
  async jobs(t, cwd, env) {
    const repo = t.repo ?? '{owner}/{repo}';
    try {
      if (t.job) {
        const j = JSON.parse(await gh(['api', `repos/${repo}/actions/jobs/${t.job}`], cwd, env)) as RerunJob;
        return [{ id: j.id, name: j.name, conclusion: j.conclusion, steps: ((j.steps ?? []) as (RerunStep & { started_at?: string; completed_at?: string })[]).map((s) => ({ name: s.name, status: s.status, conclusion: s.conclusion, startedAt: s.started_at, completedAt: s.completed_at })), run_attempt: j.run_attempt, runner_name: j.runner_name, completed_at: j.completed_at }];
      }
      const out = await gh(['api', '--paginate', `repos/${repo}/actions/runs/${t.run}/jobs?per_page=100`, '--jq', '.jobs[] | {id, name, conclusion, run_attempt, runner_name, completed_at, steps: [(.steps // [])[] | {name, status, conclusion, startedAt: .started_at, completedAt: .completed_at}]}'], cwd, env);
      return out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as RerunJob);
    } catch (e) {
      return { error: why(e) };
    }
  },
  async annotations(repo, job, cwd, env) {
    try {
      const out = await gh(['api', '--paginate', `repos/${repo ?? '{owner}/{repo}'}/check-runs/${job}/annotations`, '--jq', '.[].message'], cwd, env);
      return out.split('\n').filter((l) => l.trim());
    } catch (e) {
      return { error: why(e) };
    }
  },
  log(repo, job, cwd, env) {
    return readJobLog(repo, job, (args) => gh(args, cwd, env, 30_000, 256 * 1024 * 1024));
  },
  async newer(t, cwd, env) {
    const repo = t.repo ?? '{owner}/{repo}';
    try {
      const runId = t.run ?? (await gh(['api', `repos/${repo}/actions/jobs/${t.job}`, '--jq', '.run_id'], cwd, env)).trim();
      const run = JSON.parse(await gh(['api', `repos/${repo}/actions/runs/${runId}`, '--jq', '{head_sha, head_branch, workflow_id}'], cwd, env)) as { head_sha: string; head_branch: string | null; workflow_id: number };
      if (!run.head_branch) return undefined;
      const out = await gh(['api', `repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(run.head_branch)}&per_page=10`, '--jq', '.workflow_runs[] | {id, head_sha}'], cwd, env);
      const runs = out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as { id: number; head_sha: string });
      return newerRun(Number(runId), run.head_sha, runs);
    } catch (e) {
      return { error: why(e) };
    }
  },
};

/** w7298: the newest run after `run` at another head commit among `runs`, as "run <id> at <sha9>", or undefined. Exported for tests. */
export function newerRun(run: number, head: string, runs: { id: number; head_sha: string }[]): string | undefined {
  const n = runs.filter((r) => r.id > run && r.head_sha !== head).sort((a, b) => b.id - a.id)[0];
  return n ? `run ${n.id} at ${n.head_sha.slice(0, 9)}` : undefined;
}

/**
 * w5271: a job's log through `gh api`. A newer gh (beast's, 2026-11-23) refuses a body with terminal escape sequences, as
 * every cargo log has: "the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway".
 * An older gh (biscuit's 2.46) has no such flag, so it is passed only when gh asks for it. Exported for tests.
 */
export async function readJobLog(repo: string | undefined, job: number, run: (args: string[]) => Maybe<string>): Promise<string | { error: string }> {
  const url = `repos/${repo ?? '{owner}/{repo}'}/actions/jobs/${job}/logs`;
  try {
    return await run(['api', url]);
  } catch (e) {
    if (!/allow-escape-sequences/.test(why(e))) return { error: why(e) };
  }
  try {
    return await run(['api', '--allow-escape-sequences', url]);
  } catch (e) {
    return { error: why(e) };
  }
}

/** w4136: how near a job's end its machine's disconnect counts as the runner dying with it. */
export const DROP_WINDOW_MS = 60_000;

/**
 * w4136: MachineDropReader over the portal_logs tool (source portal, the window around the time): a line
 * "machine <id> disconnected" whose id is one dash-separated part of the runner's name ("beast" of "ffu-beast-2").
 */
export function portalDropReader(portalLogs: (args: Record<string, unknown>) => Promise<string>): MachineDropReader {
  return async (runner, at) => {
    const t = Date.parse(at);
    if (!Number.isFinite(t)) return { error: `no end time (${at})` };
    const parts = new Set(runner.toLowerCase().split(/[-_\s]+/).filter(Boolean));
    let text: string;
    try {
      text = await portalLogs({ source: 'portal', regex: 'machine [a-z0-9_.-]+ disconnected', since: new Date(t - DROP_WINDOW_MS).toISOString(), until: new Date(t + DROP_WINDOW_MS).toISOString(), limit: 50 });
    } catch (e) {
      return { error: why(e) };
    }
    for (const line of text.split('\n')) {
      const m = /^(\S+)\s.*\bmachine (\S+) disconnected\b/.exec(line.trim());
      if (!m || !parts.has(m[2].toLowerCase())) continue;
      const when = Date.parse(m[1]);
      if (Number.isFinite(when) && Math.abs(when - t) <= DROP_WINDOW_MS) return `machine ${m[2]} disconnected at ${new Date(when).toISOString()}`;
    }
    return undefined;
  };
}

/** w4136: the step that never finished (not completed, or no conclusion) of a job with steps. */
const unfinished = (j: RerunJob) => j.steps.find((s) => (s.status !== undefined && s.status !== 'completed') || s.conclusion === null || s.conclusion === undefined);
const LOG_MISSING = /\b404\b|BlobNotFound|Not Found/i;

const REPO_FLAG = /^(?:--repo|-R)$/;

/** The reruns a shell command asks for. Exported for tests. */
export function rerunTargets(cmd: string): RerunTarget[] {
  const out: RerunTarget[] = [];
  for (const c of simpleCommands(cmd)) {
    if (c.verb !== 'gh') continue;
    let repo: string | undefined;
    const a: string[] = [];
    for (let k = 0; k < c.args.length; k++) {
      const x = c.args[k];
      if (REPO_FLAG.test(x)) repo = c.args[++k];
      else if (/^--repo=/.test(x)) repo = x.slice(7);
      else if (/^-R./.test(x)) repo = x.slice(2).replace(/^=/, '');
      else a.push(x);
    }
    if (a[0] === 'run' && a[1] === 'rerun') {
      let run: string | undefined;
      let job: string | undefined;
      for (let k = 2; k < a.length; k++) {
        const x = a[k];
        if (x === '--job' || x === '-j') job = a[++k];
        else if (/^--job=/.test(x)) job = x.slice(6);
        else if (/^-j\d/.test(x)) job = x.slice(2);
        else if (/^\d+$/.test(x) && !run) run = x;
      }
      // `gh run rerun` with neither asks interactively, which a worker's shell cannot answer: nothing reruns.
      if (run || job) out.push({ repo, run, job });
      continue;
    }
    if (a[0] === 'api') {
      for (const x of a.slice(1)) {
        const m = /^\/?repos\/([^/\s]+\/[^/\s]+)\/actions\/(runs|jobs)\/(\d+)\/(rerun|rerun-failed-jobs)\/?(?:\?.*)?$/.exec(x);
        if (!m) continue;
        const r = m[1] === '{owner}/{repo}' || m[1] === ':owner/:repo' ? repo : m[1];
        out.push(m[2] === 'jobs' ? { repo: r, job: m[3] } : { repo: r, run: m[3] });
      }
    }
  }
  return out;
}

/**
 * The reason a shell command reruns a CI job whose steps really failed, or undefined. Exported for tests.
 */
export async function checkFlakyRerun(cmd: string, ctx: { cwd?: string; env?: Record<string, string | undefined>; reader?: RerunReader; drops?: MachineDropReader } = {}): Promise<string | undefined> {
  const targets = rerunTargets(cmd);
  if (!targets.length) return undefined;
  const read = ctx.reader ?? ghRerunReader;
  for (const t of targets) {
    const what = t.job ? `job ${t.job}` : `run ${t.run}`;
    const where = t.repo ? ` in ${t.repo}` : '';
    // w7298: a rerun of an older head's run re-enters the branch's concurrency group and cancels the newer run's jobs
    // (ffu #1650: rerunning 47212471198 cancelled 47242988306). A read that fails lets the rerun through to the checks below.
    const newer = read.newer ? await read.newer(t, ctx.cwd, ctx.env) : undefined;
    if (typeof newer === 'string')
      return `Refused (w7298): ${what}${where} is for an older head commit; ${newer} is newer on the same branch and workflow. Rerunning the old one re-enters the branch's concurrency group and cancels the newer run's jobs. Check the PR's head first (\`gh pr view <n> --json headRefOid\`) and rerun or wait on the newest run only.`;
    const jobs = await read.jobs(t, ctx.cwd, ctx.env);
    if (!Array.isArray(jobs))
      return `Refused (w3784): ${what}${where} could not be read (${jobs.error}), so this rerun cannot be checked against Ben's rule ${RULE} ${ROUTE} Read the jobs with \`gh api repos/<owner>/<repo>/actions/runs/<id>/jobs\` and \`gh run view <id> --log-failed\`.`;
    const failed = jobs.filter((j) => FAILED.has(String(j.conclusion)));
    for (const j of failed) {
      const step = j.steps.find((s) => s.conclusion === 'failure');
      if (!step) continue;
      const of = `"${j.name}" (job ${j.id})${t.job ? '' : ` of run ${t.run}`}${where}`;
      // w3836: once, a runner that ran out of a resource; a second attempt means the fault is the job's, or the machine's.
      const log = await read.log(t.repo, j.id, ctx.cwd, ctx.env);
      // w5271, w6140, w3836, w9894, w10285, w11417: shared machine-failure classifier
      const mf = typeof log === 'string' ? classifyMachineFailure(j, log) : undefined;
      if (mf?.runnerDied) continue;
      if (mf && j.run_attempt === 1) continue;
      if (mf?.kind === 'unity-license')
        return `Refused (w9894): ${of} failed in its step "${step.name}" because the Unity editor got no license ("${mf.reason}", exit 198), but it is attempt ${j.run_attempt ?? 'unknown'}: a license failure is rerun once, at attempt 1. A second one is the runner host's to fix (its load, or the workflow's license wait). Ben's rule: ${RULE} ${ROUTE}`;
      if (mf?.kind === 'checkout-network')
        return `Refused (w11417): ${of} failed in its step "${step.name}" because actions/checkout could not reach github.com ("${mf.reason}"), but it is attempt ${j.run_attempt ?? 'unknown'}: a checkout network failure is rerun once, at attempt 1. A second one may be a wider GitHub outage or the runner's network. Ben's rule: ${RULE} ${ROUTE}`;
      if (mf)
        return `Refused (w3836): ${of} failed in its step "${step.name}" on a runner out of resources ("${mf.reason}"), but it is attempt ${j.run_attempt ?? 'unknown'}: an out-of-resource fault is rerun once, at attempt 1. A second one is the machine's to fix (its page file, disk or runner count) or the job's. Ben's rule: ${RULE} ${ROUTE}`;
      if (typeof log !== 'string')
        return `Refused (w3784): ${of} failed in its step "${step.name}", and its log could not be read (${log.error}) to show its runner ran out of resources. Ben's rule: ${RULE} ${ROUTE}`;
      const leak = tempLeakOf(log, j.steps);
      return `Refused (w3784): ${of} failed in its step "${step.name}"${leak ? ` (${tempLeakText(leak)})` : ''}: that is a real failure, not a runner that died. Ben's rule: ${RULE} ${ROUTE}`;
    }
    for (const j of failed) {
      // Zero steps: the runner died. A failed step was settled above (w3836: a resource fault at attempt 1 passes).
      if (!j.steps.length || j.steps.some((s) => s.conclusion === 'failure')) continue;
      const of = `"${j.name}" (job ${j.id})${t.job ? '' : ` of run ${t.run}`}${where}`;
      // w4136: a failed (not timed-out) job whose step never finished, or whose log is gone, died with its runner.
      if (j.conclusion === 'failure' && unfinished(j)) continue;
      const notes = await read.annotations(t.repo, j.id, ctx.cwd, ctx.env);
      if (Array.isArray(notes) && notes.some((n) => LOST.test(n))) continue;
      if (j.conclusion === 'failure') {
        const log = await read.log(t.repo, j.id, ctx.cwd, ctx.env);
        if (typeof log !== 'string' && LOG_MISSING.test(log.error)) continue;
      }
      let drop: string | undefined | { error: string } = undefined;
      if (ctx.drops && j.runner_name && j.completed_at) drop = await ctx.drops(j.runner_name, j.completed_at);
      if (typeof drop === 'string') continue;
      const dropNote = !ctx.drops || !j.runner_name || !j.completed_at ? '' : drop ? ` (the portal's machine records could not be read: ${drop.error})` : `, and no machine of runner ${j.runner_name} disconnected within a minute of its end (${j.completed_at})`;
      if (!Array.isArray(notes))
        return `Refused (w3784): ${of} ran steps, and its annotations could not be read (${notes.error}) to show its runner died${dropNote}. Ben's rule: ${RULE} ${ROUTE}`;
      return `Refused (w3784): ${of} ${j.conclusion === 'timed_out' ? 'timed out' : 'failed'} with steps and no runner-loss annotation${dropNote}. Ben's rule: ${RULE} ${ROUTE}`;
    }
  }
  return undefined;
}
