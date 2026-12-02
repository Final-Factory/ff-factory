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
import { execFileSync, spawn } from 'node:child_process';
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
 * With `live` (the processes under the run were listed), a file whose process has ended is no longer running: node reports
 * each file's results only after every file before it in its sorted list, so a long file holds the ones after it as
 * "running" (w7031: run 46284224327 listed 1214 tests, and one file, server/supervisorWin.test.ts, was running). Those are
 * counted on one line, after the files that run.
 */
export function inflightLines(tests: InflightTest[], now: number, live?: (f: InflightTest) => boolean): string[] {
  if (!tests.length) return ['no test is running (the runner itself, or a test file that never started, holds the run)'];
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
  if (live && !out.length) out.push('no test file has a process left (the runner itself holds the run)');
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
 * How long the process list may take at the deadline before the run is ended without it. Windows lists through WMI, which
 * on a loaded runner once did not answer for over 40 s (w7716: run 46894100435, shard 4/4; the same stall timed out
 * machine/playersBroker.test.ts's start-time query at 30 s). Every second spent waiting for it keeps the hung run going,
 * so the list is bounded well below that and the run is ended either way, its in-flight tests named.
 */
export const LIST_TIMEOUT_MS = 20_000;
/** How long taskkill may take to end the run's tree. */
export const KILL_TIMEOUT_MS = 60_000;

function listProcs(): Proc[] {
  if (process.platform === 'win32') {
    const json = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object @{n="pid";e={$_.ProcessId}},@{n="ppid";e={$_.ParentProcessId}},@{n="cmd";e={if ($_.CommandLine) { $_.CommandLine } else { $_.Name }}} | ConvertTo-Json -Compress'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: LIST_TIMEOUT_MS, windowsHide: true });
    return ([] as Proc[]).concat(JSON.parse(json));
  }
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m) => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
}

function readInflight(file: string): InflightTest[] {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as InflightTest[];
  } catch {
    return [];
  }
}

function endTree(pid: number) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: KILL_TIMEOUT_MS, windowsHide: true });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // gone already
  }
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
  // w6476: a folder made here for the reporter's file goes when the run ends (one was left in the temp folder per run).
  const own = process.env.FF_TEST_INFLIGHT ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'ff-inflight-'));
  const inflight = process.env.FF_TEST_INFLIGHT || path.join(own!, 'inflight.json');
  const started = Date.now();
  // Its own process group on a Mac or Linux, so the whole tree can be ended; Windows ends a tree by its parent links.
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env: { ...process.env, FF_TEST_INFLIGHT: inflight }, detached: process.platform !== 'win32' });
  let hung = false;
  const timer = setTimeout(() => {
    hung = true;
    const now = Date.now();
    let procs: Proc[] | undefined;
    let noList = '';
    try {
      procs = descendants(listProcs(), child.pid!);
    } catch (e) {
      noList = `(no process list: ${(e as Error).message})`;
    }
    const live = procs && ((f: InflightTest) => procs.some((p) => runsFile(p.cmd, f)));
    const lines = [`WATCHDOG: the run is still going after ${Math.round((now - started) / 60_000)} min (deadline ${minutes} min). Tests still running:`, ...inflightLines(readInflight(inflight), now, live).map((l) => `  ${l}`)];
    if (procs) lines.push('Processes under it:', ...procs.map((p) => `  ${p.pid} (parent ${p.ppid}) ${p.cmd.length > 400 ? `${p.cmd.slice(0, 200)} … ${p.cmd.slice(-200)}` : p.cmd}`));
    else lines.push(noList);
    console.error(lines.join('\n'));
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=Test run hung::${lines.slice(0, 12).join('%0A')}`);
    endTree(child.pid!);
  }, minutes * 60_000);
  const code = await new Promise<number>((resolve) => {
    child.on('error', (e) => {
      console.error(`could not start ${cmd[0]}: ${e.message}`);
      resolve(127);
    });
    child.on('exit', (c, sig) => resolve(c ?? (sig ? 128 : 1)));
  });
  clearTimeout(timer);
  if (own) fs.rmSync(own, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  return hung ? 124 : code;
}

if (import.meta.filename === process.argv[1] || path.resolve(process.argv[1] ?? '') === import.meta.filename) {
  process.exitCode = await main(process.argv.slice(2));
}
