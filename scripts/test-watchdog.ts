/**
 * Run a test command with a deadline. Past it, print the tests still running (scripts/test-inflight-reporter.ts) and
 * every process under the command with its command line, then end them all and exit 124. So a hung CI job fails inside
 * its step, names what hung and keeps its log, where before GitHub cancelled the job at its timeout and the log was lost
 * (w906: runs 38042238048 and 38074120280, "Typecheck, unit tests, build (windows-latest, 1/2)").
 *
 *   node scripts/test-watchdog.ts --minutes 9 -- node --test ... <files>
 *
 * It sets FF_TEST_INFLIGHT for the reporter when the caller has not.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InflightTest } from './test-inflight-reporter.ts';

export interface Proc {
  pid: number;
  ppid: number;
  cmd: string;
}

/** `root` and every process below it, parents before children. */
export function descendants(procs: Proc[], root: number): Proc[] {
  const out: Proc[] = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length) {
    const id = queue.shift()!;
    for (const p of procs) {
      if (p.ppid === id && !seen.has(p.pid)) {
        seen.add(p.pid);
        out.push(p);
        queue.push(p.pid);
      }
    }
  }
  return out;
}

/** A test file's own entry: node names it by the path it was given (relative on CI), its `file` is the absolute path. */
export function isFileEntry(t: InflightTest): boolean {
  if (t.file === undefined) return true;
  if (t.nesting !== 0) return false;
  const slash = (s: string) => s.replace(/\\/g, '/');
  return t.name === t.file || slash(t.file).endsWith(`/${slash(t.name)}`);
}

/** Whether a process's command line runs this test file: one of its words is the file's path, as given or absolute. */
export function runsFile(cmd: string, f: InflightTest): boolean {
  const slash = (s: string) => s.replace(/\\/g, '/');
  const want = [f.name, f.file].filter((s): s is string => !!s).map(slash);
  return cmd.split(/\s+/).some((w) => want.includes(slash(w.replace(/^["']|["']$/g, ''))));
}

/**
 * Each test file still running, and under it its tests still running; a file with none has a process that does not exit.
 * `coverage`: the run has --experimental-test-coverage, so its runner merges coverage after its last file (w8173).
 * With `live` (the processes under the run were listed), a file whose process has ended is no longer running: node reports
 * each file's results only after every file before it in its sorted list, so a long file holds the ones after it as
 * "running" (w7031: run 46284224327 listed 1214 tests, and one file, server/supervisorWin.test.ts, was running). Those are
 * counted on one line, after the files that run.
 */
export function inflightLines(tests: InflightTest[], now: number, live?: (f: InflightTest) => boolean, coverage = false): string[] {
  const RUNNER_TAIL = runnerTail(coverage);
  if (!tests.length)
    return [
      live
        ? `no test is running and every test file has ended: node's runner itself is past its last file. ${RUNNER_TAIL}`
        : 'no test is running (the runner itself, or a test file that never started, holds the run)',
    ];
  const age = (t: InflightTest) => `running for ${Math.round((now - t.since) / 1000)} s`;
  const files = tests.filter(isFileEntry).sort((a, b) => a.since - b.since);
  const fileOf = (t: InflightTest) => files.find((f) => f.file === t.file);
  const inside = tests.filter((t) => !files.includes(t)).sort((a, b) => a.since - b.since);
  const ended = live ? files.filter((f) => !live(f)) : [];
  const out: string[] = [];
  for (const f of files.filter((f) => !ended.includes(f))) {
    const mine = inside.filter((t) => fileOf(t) === f);
    const note = live ? ' (its process is running)' : '';
    out.push(`${f.name}: ${age(f)}${note}${mine.length ? '' : '; its tests are done and its process has not exited (an open handle: a socket, a timer, a child process)'}`);
    for (const t of mine) out.push(`  ${'  '.repeat(t.nesting)}${t.name}: ${age(t)}`);
  }
  if (live && !out.length) out.push(`no test file has a process left: node's runner itself is past its last file. ${RUNNER_TAIL}`);
  if (ended.length) {
    const held = inside.filter((t) => ended.includes(fileOf(t)!)).length;
    out.push(
      `${ended.length} more file(s) and ${held} test(s) in them are listed as running but their processes have ended: node reports a file's results only after the files before it, so they wait behind the ones above (w7031)`,
    );
  }
  for (const t of inside.filter((t) => !fileOf(t))) out.push(`${t.name}${t.file ? ` (${t.file})` : ''}: ${age(t)}`);
  return out;
}

/**
 * What node's runner does after its last test file (w8173). Four CI runs (2026-12-02 to 12-04) stopped this way 5-6 s
 * after their last test line, with no test process left; the run was slow, not hung: with --experimental-test-coverage the
 * runner merges every file's coverage after the last file ends, 20 s alone on 4 CPUs (measured), against 4 s without.
 */
export function runnerTail(coverage: boolean): string {
  return coverage
    ? "It merges every file's coverage and prints the results it held back, then exits: a run cut off here was still finishing (too slow for its deadline), not hung (w8173)."
    : 'It prints the results it held back and exits, in seconds (no coverage to merge in this run): a run cut off here was most likely still finishing, too slow for its deadline (w8173).';
}

/**
 * How long the process list may take at the deadline (w7716). Windows lists through WMI, which on a loaded runner once did
 * not answer for over 40 s (run 46894100435, shard 4/4): the same stall timed out machine/playersBroker.test.ts's
 * start-time query at 30 s, and held this list, then bounded at 60 s, past the hung-run test's own time for the run. Each
 * second spent waiting for it keeps a hung run going.
 */
export const LIST_TIMEOUT_MS = 10_000;
/**
 * From the deadline, how long the watchdog may take to name what hung and end the run: the list, then taskkill, which may
 * walk the tree through WMI too. Past it the run is ended without them and the watchdog exits 124 all the same. A program
 * stuck in a WMI call can outlive its kill by minutes (server/probeGuard.ts), so its answer is not waited for.
 */
export const GRACE_MS = 20_000;

/** On Windows, past GRACE_MS: how long the tree's taskkill gets before the runner itself is killed. */
export const GRACE_KILL_MS = 2_000;

/**
 * The command that lists every process. For the stall test only: FF_WATCHDOG_LIST_CMD (a JSON array) replaces it, and
 * FF_WATCHDOG_LIST_TIMEOUT_MS its time, so a list can still be unanswered at GRACE_MS on Windows too, where a timeout
 * ends a plain program at once but not a PowerShell stuck in WMI.
 */
function listCommand(): string[] {
  const own = process.env.FF_WATCHDOG_LIST_CMD;
  if (own) {
    const cmd: unknown = JSON.parse(own);
    if (!Array.isArray(cmd) || !cmd.length || !cmd.every((a) => typeof a === 'string')) throw new Error('FF_WATCHDOG_LIST_CMD is not a JSON array of strings');
    return cmd as string[];
  }
  return process.platform === 'win32'
    ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object @{n="pid";e={$_.ProcessId}},@{n="ppid";e={$_.ParentProcessId}},@{n="cmd";e={if ($_.CommandLine) { $_.CommandLine } else { $_.Name }}} | ConvertTo-Json -Compress']
    : ['ps', '-A', '-o', 'pid=,ppid=,args='];
}

/** listCommand()'s answer: ConvertTo-Json's array (or one object) on Windows, ps lines elsewhere. */
export function parseProcs(out: string, platform: NodeJS.Platform = process.platform): Proc[] {
  if (platform === 'win32') return ([] as Proc[]).concat(JSON.parse(out));
  return out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m) => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
}

/** Every process, asynchronously so the grace timer still runs while the list waits. */
function listProcs([cmd, ...args]: string[]): Promise<Proc[]> {
  const timeout = Number(process.env.FF_WATCHDOG_LIST_TIMEOUT_MS) || LIST_TIMEOUT_MS;
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout, windowsHide: true }, (err, stdout) => {
      if (err) return reject(err.killed ? new Error(`it did not answer in ${timeout / 1000} s`) : err);
      try {
        resolve(parseProcs(stdout));
      } catch (e) {
        reject(e as Error);
      }
    }),
  );
}

function readInflight(file: string): InflightTest[] {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as InflightTest[];
  } catch {
    return [];
  }
}

/** End the run's whole tree: taskkill /T on Windows (it answers when done, or never: GRACE_MS covers that), its process group elsewhere. */
function endTree(pid: number) {
  if (process.platform === 'win32') {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: GRACE_MS, windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // gone already
  }
}

/**
 * Windows PowerShell 5.1's AppLocker/WDAC probe (`SystemPolicy.GetSystemLockdownPolicy`) writes
 * `__PSScriptPolicyTest_<8>.<3>.ps1`/`.psm1` in `%TEMP%` on startup and silently ignores `IOException` on delete when
 * Defender scans the file or a child `powershell.exe` is killed mid-startup (w11832: run 52513388465 shard 1/10).
 * Called only after the test command exits, so no child PowerShell is probing them.
 */
const PS_POLICY_PROBE = /^__PSScriptPolicyTest_[a-z0-9]{8}\.[a-z0-9]{3}\.psm?1$/i;

export function cleanPsPolicyProbes(dir: string): number {
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (!e.isFile() || !PS_POLICY_PROBE.test(e.name)) continue;
    try {
      fs.rmSync(path.join(dir, e.name), { force: true, maxRetries: 5, retryDelay: 50 });
      removed++;
    } catch {
      // If still held, the caller's leftover check will report it.
    }
  }
  return removed;
}

async function main(argv: string[]) {
  const sep = argv.indexOf('--');
  const mi = argv.indexOf('--minutes');
  const minutes = mi >= 0 && mi < sep ? Number(argv[mi + 1]) : NaN;
  const cmd = sep >= 0 ? argv.slice(sep + 1) : [];
  if (!cmd.length || !(minutes > 0)) {
    console.error('usage: node scripts/test-watchdog.ts --minutes <n> -- <command> [args...]');
    return 2;
  }
  // Read before the run starts: a bad FF_WATCHDOG_LIST_CMD fails here, not at the deadline with the run still going.
  let listCmd: string[];
  try {
    listCmd = listCommand();
  } catch (e) {
    console.error(`test-watchdog: ${(e as Error).message}`);
    return 2;
  }
  // w6476: a folder made here for the reporter's file goes when the run ends (one was left in the temp folder per run).
  const own = process.env.FF_TEST_INFLIGHT ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'ff-inflight-'));
  const inflight = process.env.FF_TEST_INFLIGHT || path.join(own!, 'inflight.json');
  const started = Date.now();
  // Its own process group on a Mac or Linux, so the whole tree can be ended; Windows ends a tree by its parent links.
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env: { ...process.env, FF_TEST_INFLIGHT: inflight }, detached: process.platform !== 'win32' });
  let hung = false;
  let hungAt = 0;
  let atDeadline: InflightTest[] = [];
  let said = false;
  let grace: NodeJS.Timeout | undefined;
  let ended: (code: number) => void = () => {};
  // What hung, said once: the tests in flight at the deadline (read then, so their ages are as of it), with the processes
  // under the run when the list answered in time, else with why not.
  const say = (at: number, procs: Proc[] | undefined, noList: string, head?: string) => {
    if (said) return;
    said = true;
    const live = procs && ((f: InflightTest) => procs.some((p) => runsFile(p.cmd, f)));
    const lines = [head ?? `WATCHDOG: the run is still going after ${Math.round((at - started) / 60_000)} min (deadline ${minutes} min). Tests still running:`, ...inflightLines(atDeadline, at, live, cmd.includes('--experimental-test-coverage')).map((l) => `  ${l}`)];
    if (procs) lines.push('Processes under it:', ...procs.map((p) => `  ${p.pid} (parent ${p.ppid}) ${p.cmd.length > 400 ? `${p.cmd.slice(0, 200)} … ${p.cmd.slice(-200)}` : p.cmd}`));
    else lines.push(noList);
    console.error(lines.join('\n'));
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=Test run hung::${lines.slice(0, 12).join('%0A')}`);
  };
  const timer = setTimeout(() => {
    hung = true;
    const at = (hungAt = Date.now());
    atDeadline = readInflight(inflight);
    // w7716: the list and taskkill can each wait on a stalled WMI. Past GRACE_MS the run is ended without them.
    grace = setTimeout(() => {
      say(at, undefined, `(no process list: it did not answer in ${GRACE_MS / 1000} s)`);
      console.error(`WATCHDOG: the run was not ended ${GRACE_MS / 1000} s after its deadline; it is ended now, without waiting on the process list (w7716)`);
      const end = () => {
        try {
          if (process.platform === 'win32') child.kill('SIGKILL');
          else process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // gone already
        }
        ended(124);
      };
      if (process.platform !== 'win32') return end();
      // taskkill /T for the rest of the tree (a grandchild started through cmd or PowerShell is in no job of ours),
      // detached so it outlives this exit and is not waited for: it may itself wait on WMI. The runner is killed only
      // GRACE_KILL_MS later, as taskkill finds the tree by its root and a dead root would leave it nothing to walk.
      try {
        spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } catch {
        // could not start: the runner is still ended below
      }
      setTimeout(end, GRACE_KILL_MS);
    }, GRACE_MS);
    void listProcs(listCmd).then(
      (all) => {
        say(at, descendants(all, child.pid!), '');
        endTree(child.pid!);
      },
      (e: Error) => {
        say(at, undefined, `(no process list: ${e.message.split('\n')[0]})`);
        endTree(child.pid!);
      },
    ).catch((e: Error) => {
      console.error(`test-watchdog: ${e.message}`);
      endTree(child.pid!);
    });
  }, minutes * 60_000);
  const code = await new Promise<number>((resolve) => {
    ended = resolve;
    child.on('error', (e) => {
      console.error(`could not start ${cmd[0]}: ${e.message}`);
      resolve(127);
    });
    child.on('exit', (c, sig) => resolve(c ?? (sig ? 128 : 1)));
  });
  clearTimeout(timer);
  clearTimeout(grace);
  // The run ended by itself after its deadline but before the list answered: still say what was running (w7716).
  if (hung)
    say(
      hungAt,
      undefined,
      '(no process list: the run ended before it answered)',
      `WATCHDOG: the run outlived its deadline (${minutes} min) and ended by itself ${Math.round((Date.now() - hungAt) / 1000)} s later, before the process list answered. Tests running at the deadline:`,
    );
  try {
    if (own) fs.rmSync(own, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (e) {
    console.error(`test-watchdog: could not remove ${own}: ${(e as Error).message}`);
  }
  if (process.platform === 'win32') cleanPsPolicyProbes(os.tmpdir());
  return hung ? 124 : code;
}

if (import.meta.filename === process.argv[1] || path.resolve(process.argv[1] ?? '') === import.meta.filename) {
  const code = await main(process.argv.slice(2));
  // A list or taskkill still stuck in WMI would keep the event loop alive: the run is over, so exit now (w7716).
  // stderr is written asynchronously to a pipe on a Mac or Linux: exit once it has drained, or after 2 s at most.
  process.exitCode = code;
  if (code === 124) {
    let left = 2;
    const done = () => --left === 0 && process.exit(code);
    process.stderr.write('', done);
    process.stdout.write('', done);
    setTimeout(() => process.exit(code), 2000).unref();
  }
}
