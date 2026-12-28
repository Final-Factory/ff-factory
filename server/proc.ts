import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { type Fenced, gitFence, gitStart, isGit, launchedProgram, REFUSED_EXIT, refusedStderr, splitGlobal } from './safeGit.ts';
import { wayReachedLater } from './fenceWay.ts';
import { startProgram } from './pipedChild.ts';
import { limitDownload } from './gitLimits.ts';
import { mayPrune, PRUNE_ASK, pruneFloor } from './gitRetention.ts';
import { execFileOffThread } from './spawnThread.ts';
import { daemonGitOwner, DAEMON_GIT_ENV } from './gitTree.ts';
import { hasTrickName, presentAt } from './fsLink.ts';

export const isWindows = process.platform === 'win32';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The signal that ended the program (code is then -1): SIGTERM from timeoutMs, or one sent from outside (w5072). */
  signal?: string;
  /** timeoutMs ran out and run() killed the program (w5072). */
  timedOut?: boolean;
}

/** Run a program (no shell) and collect its output. Never throws on a non-zero exit. */
export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Aborting kills the child; the result then has a non-zero code. */
  signal?: AbortSignal;
  /** w6784: the probe guard's kind for a timed run (server/probeGuard.ts); default: its program, arguments and folder. */
  probe?: string;
}

export async function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  if (isGit(cmd)) {
    // w11739: a gc this git may start keeps unfinished downloads for the minimum days, whatever a git config says.
    const { sub } = splitGlobal(args);
    if (mayPrune(args[sub], args)) args = [...pruneFloor(await run(cmd, [...args.slice(0, sub), ...PRUNE_ASK], { cwd: opts.cwd, env: opts.env, signal: opts.signal, timeoutMs: 30_000 }), Date.now()), ...args];
  }
  // w5541: git runs no program the checkout's own config names (server/safeGit.ts).
  const f: Pick<Fenced, 'args' | 'env' | 'refused' | 'launch'> = isGit(cmd) ? await gitFence(args, { cwd: opts.cwd, env: opts.env }) : { args, env: opts.env ?? process.env };
  // w6834: a refused call is answered as git's fatal error, the reason its whole stderr, and git never starts.
  if (f.refused !== undefined) return { code: REFUSED_EXIT, stdout: '', stderr: refusedStderr(f.refused) };
  // w11147: git started here is marked as the daemon's, so that what its timeout leaves can be told (server/gitTree.ts).
  const mark = isGit(cmd) ? daemonGitOwner() : undefined;
  const env = mark ? { ...f.env, [DAEMON_GIT_ENV]: mark } : f.env;
  const start = isGit(cmd) ? gitStart(f, limitDownload(f.args), cmd) : { cmd, args: f.args };
  return new Promise((resolve) => {
    // w6077, w10867: the daemon starts programs from its spawn thread, the portal on Linux from its helper process
    // (server/spawnThread.ts); elsewhere this is execFile itself.
    execFileOffThread(
      start.cmd,
      start.args,
      { cwd: opts.cwd, timeout: opts.timeoutMs ?? 0, maxBuffer: 64 * 1024 * 1024, env, windowsHide: true, signal: opts.signal, ...(opts.probe ? { probe: opts.probe } : {}) },
      (err, stdout, stderr) => {
        // err.code is the exit status for a program that ran, or a string like ENOENT when it could not start.
        const raw = (err as { code?: unknown } | null)?.code;
        const code = !err ? 0 : typeof raw === 'number' ? raw : -1;
        const e = err as { signal?: string | null; killed?: boolean } | null;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err ? err.message : ''), ...(e?.signal ? { signal: e.signal } : {}), ...(e?.killed && raw == null && opts.timeoutMs && !opts.signal?.aborted ? { timedOut: true } : {}) });
      },
    );
  });
}

/** Like run(), but throws with the tail of stderr when the exit code is not in okCodes. */
export async function must(cmd: string, args: string[], opts: RunOptions & { okCodes?: number[] } = {}) {
  const r = await run(cmd, args, opts);
  if (!(opts.okCodes ?? [0]).includes(r.code)) {
    const tail = (r.stderr || r.stdout).trim().split('\n').slice(-6).join('\n');
    throw new Error(`${cmd} ${args.join(' ')} failed (${r.code}): ${tail}`);
  }
  return r;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The full command line of a process, or undefined if it is gone. Used to prove a pid is ours before killing it. */
/** Drop a process to below-normal CPU priority so it cannot starve the live game on this machine. Best effort. */
export function lowerPriority(pid: number) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // not fatal: the process runs at normal priority
  }
}

export async function commandLine(pid: number): Promise<string | undefined> {
  if (isWindows) {
    const r = await run('powershell.exe', [
      '-NoProfile',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    ]);
    const s = r.stdout.trim();
    return s || undefined;
  }
  const r = await run('ps', ['-o', 'command=', '-p', String(pid)]);
  const s = r.stdout.trim();
  return s || undefined;
}

/** Terminate a process tree: politely first, then by force after graceMs. */
export async function killTree(pid: number, graceMs = 15000) {
  if (isWindows) {
    await run('taskkill.exe', ['/PID', String(pid), '/T']);
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    await sleep(500);
  }
  if (isWindows) await run('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** Start a long-lived program that outlives nothing of ours: detached, no stdio. */
export function launchDetached(cmd: string, args: string[], cwd: string): number {
  const child = spawn(cmd, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  if (!child.pid) throw new Error(`failed to launch ${cmd}`);
  return child.pid;
}

/**
 * Start a console program that must outlive this server (Windows). spawn({ detached: true }) does not
 * work for powershell.exe: without a console it exits at once without running anything (measured on
 * this host). So a short-lived PowerShell starts it with Start-Process; a grandchild is outside node's job
 * object and survives our exit. Arguments travel as JSON in an environment variable. Returns its pid.
 */
export async function launchIndependent(cmd: string, args: string[]): Promise<number> {
  const relay = [
    '$a = $env:FFSB_LAUNCH_ARGS | ConvertFrom-Json',
    // CreateProcess quoting: quote what needs it, backslash-escape embedded double quotes.
    // w9686: launch through conhost.exe --headless so Windows Terminal as default terminal never opens a visible window.
    String.raw`$q = (@('--headless', $env:FFSB_LAUNCH_CMD) + @($a) | ForEach-Object { if ($_ -match '[\s"]' -or $_ -eq '') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '`,
    '(Start-Process conhost.exe -ArgumentList $q -PassThru).Id',
  ].join('; ');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(relay, 'utf16le').toString('base64')], {
    timeoutMs: 60_000,
    env: { ...process.env, FFSB_LAUNCH_CMD: cmd, FFSB_LAUNCH_ARGS: JSON.stringify(args) },
  });
  const pid = Number(/^\d+/m.exec(r.stdout)?.[0]);
  if (r.code !== 0 || !pid) throw new Error(`could not start ${cmd} (${r.code}): ${r.stderr.trim().slice(-300)}`);
  return pid;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run a program at below-normal priority and wait for it. Unlike run(), the pid is known as soon as
 * it starts, so the priority applies to the whole run. Output is kept only as a short tail.
 */
function runLowPriority(cmd: string, args: string[], opts: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const keep = (acc: string, chunk: Buffer) => (acc + chunk.toString()).slice(-16 * 1024);
    const child = startProgram(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal: opts.signal, env: opts.env ?? process.env });
    child.once('spawn', () => lowerPriority(child.pid!));
    child.stdout!.on('data', (c: Buffer) => (out = keep(out, c)));
    child.stderr!.on('data', (c: Buffer) => (err = keep(err, c)));
    let done = false;
    const finish = (code: number, why?: string) => {
      if (done) return;
      done = true;
      resolve({ code, stdout: out, stderr: err || why || '' });
    };
    child.on('error', (e) => finish(-1, e.message));
    child.on('close', (code) => finish(code ?? -1));
  });
}

/**
 * Copy a large directory tree, using copy-on-write clones where the OS offers them. Runs at below-normal priority.
 * `exclude`: top-level folder names that do not come along (robocopy skips them; the other copies drop them afterwards, w898).
 */
export async function copyTree(src: string, dst: string, opts: { signal?: AbortSignal; mode?: 'robocopy' | 'clone'; exclude?: string[] } = {}) {
  let cmd: string;
  let args: string[];
  let okCodes = [0];
  let env: NodeJS.ProcessEnv | undefined;
  if (isWindows && opts.mode === 'clone') {
    // The Windows copy engine block-clones on ReFS (Dev Drive) when source and target share a volume;
    // robocopy does not. Paths go in as arguments, never spliced into the script text.
    // (powershell -Command joins trailing arguments into the script text, so paths travel in env vars.)
    cmd = 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference="Stop"; Copy-Item -LiteralPath $env:FFSB_COPY_SRC -Destination $env:FFSB_COPY_DST -Recurse -Force'];
    env = { ...process.env, FFSB_COPY_SRC: src, FFSB_COPY_DST: dst };
  } else if (isWindows) {
    // robocopy exit codes below 8 are success. On a ReFS Dev Drive, Windows 11 block-clones.
    // /MT:8, not more: this machine is also a live game peer, and 32 copy threads saturate the disk.
    cmd = 'robocopy.exe';
    args = [src, dst, '/E', '/MT:8', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', ...(opts.exclude?.length ? ['/XD', ...opts.exclude.map((n) => path.join(src, n))] : [])];
    okCodes = [0, 1, 2, 3, 4, 5, 6, 7];
  } else if (process.platform === 'darwin') {
    cmd = 'cp';
    args = ['-cR', src, dst]; // APFS clonefile
  } else {
    cmd = 'cp';
    args = ['-a', '--reflink=auto', src, dst];
  }
  const r = await runLowPriority(cmd, args, { ...opts, env });
  if (!okCodes.includes(r.code)) {
    const tail = (r.stderr || r.stdout).trim().split('\n').slice(-6).join('\n');
    throw new Error(`${cmd} ${args.join(' ')} failed (${r.code}): ${tail}`);
  }
  if (!(isWindows && opts.mode !== 'clone')) for (const n of opts.exclude ?? []) fs.rmSync(path.join(dst, n), { recursive: true, force: true });
}

/**
 * Recursively delete a directory. Returns the command's result: a failure (code 1 at least, with a line on stderr) when the
 * directory is still there afterwards, whatever the command answered.
 *
 * Windows (w6462, from w6437): `rd /s /q <dir>` answers 0 and leaves entries named `x.`, `y ` or `NUL` (fsLink.ts
 * isTrickName) with all that is in them, since Windows drops a trailing dot or space and opens a device name as the device;
 * by its `\\?\` path rd removes them too, and a junction in them without its target (both measured on LothDesktop). So an
 * absolute drive path still there after rd goes again by its `\\?\` path; a path holding such a name goes by it at once, since
 * the plain path would name another folder (`x.` is `x`). A Low worker can make these names. `o` is for tests.
 */
export async function removeTree(dir: string, o: { run?: typeof run; platform?: NodeJS.Platform } = {}): Promise<RunResult> {
  const plain = o.run ?? run;
  // w11555: a run can put a link into a tree while it is deleted, and a delete outside the fence may follow it.
  const fenced = await wayReachedLater(dir);
  const exec: typeof run = fenced
    ? async (cmd, args, opts) => {
        try {
          const p = launchedProgram(cmd, args, opts?.env)!;
          return await plain(p.cmd, p.args, { ...opts, env: p.env });
        } catch (e) {
          return { code: 1, stdout: '', stderr: (e as Error).message }; // the launcher refuses: nothing is deleted
        }
      }
    : plain;
  if ((o.platform ?? process.platform) !== 'win32') {
    let r = await exec('rm', ['-rf', dir]);
    if (fenced && presentAt(dir)) {
      // A read-only folder in it (renameAway.ts makeTreeWritable), then the folder's own entry, where the fence keeps its parent shut.
      await exec('chmod', ['-R', 'u+rwX', dir]);
      r = await exec('rm', ['-rf', dir]);
      await fs.promises.rmdir(dir).catch(() => undefined);
    }
    return goneOr(dir, r);
  }
  // rd copes with long paths and read-only files far better than a recursive unlink of Library/.
  // w11147: cmd reads some characters of a path as its own (a folder may be named `a&b`); such a path goes in by a variable,
  // whose value cmd puts in after it has read the line.
  const rd = (p: string) => (/[&|<>^%!,;=()]/.test(p) ? exec('cmd.exe', ['/d', '/v:on', '/c', 'rd', '/s', '/q', '!FF_RD_PATH!'], { env: { ...process.env, FF_RD_PATH: `"${p}"` } }) : exec('cmd.exe', ['/c', 'rd', '/s', '/q', p]));
  const exact = path.isAbsolute(dir) && !dir.startsWith('\\\\') ? `\\\\?\\${path.resolve(dir)}` : undefined;
  if (exact && hasTrickName(dir)) return goneOr(dir, await rd(exact), 'by its \\\\?\\ path');
  const r = await rd(dir);
  if (!exact || !presentAt(dir)) return goneOr(dir, r);
  return goneOr(dir, await rd(exact), 'by its plain path and by its \\\\?\\ path');
}

function goneOr(dir: string, r: RunResult, how = ''): RunResult {
  if (!presentAt(dir)) return r;
  const line = `${dir} is still there after removing it${how ? ` ${how}` : ''} (w6462)`;
  return { ...r, code: r.code || 1, stderr: r.stderr ? `${r.stderr.trimEnd()}\n${line}` : line };
}
