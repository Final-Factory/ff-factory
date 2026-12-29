/**
 * Building a C# helper with the .NET Framework's own C# compiler, csc.exe (w6599 used PowerShell's Add-Type; w7218: Add-Type
 * makes its temp folder with a High mandatory label when the process is an administrator, which an elevated OpenSSH session
 * may not set, "A required privilege is not held by the client"; csc.exe writes the exe itself and makes no such folder). Its own module, importing only Node builtins, so the elevated
 * step's admin-owned copy of the code (w7036, scripts/worker/elevatedRun.ts's ELEVATED_CODE) can take it alone; the daemon
 * reaches it through machine/workerCaps.ts.
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A C# helper's exe (`<prefix>-<source hash>.exe`), built from `source` into `<appDir>/bin` as workerCaps.ts's jobHelper says (w6599: the read
 * log's helper too, machine/readLog.ts). `env`: the whole environment PowerShell gets (the elevated read log step's stepEnv,
 * w7075), else this process's. `csc`: the compiler (the elevated step's, from System32's Windows folder), else the one
 * under %SystemRoot%. Undefined, after a line to `log` naming `what`, when it cannot be built.
 */
export function csHelper(appDir: string, source: string, prefix: string, what: string, log: (s: string) => void = () => undefined, csc = defaultCsc(), env?: NodeJS.ProcessEnv): string | undefined {
  const job = buildJob(appDir, source, prefix, what, log);
  if (typeof job !== 'object') return job;
  try {
    const r = spawnSync(csc, job.args, { encoding: 'utf8', windowsHide: true, timeout: 120_000, cwd: job.bin, ...(env ? { env } : {}) });
    return job.settle({ status: r.status, out: r.stderr || r.stdout || String(r.error ?? '') });
  } catch (e) {
    return job.fail(e);
  }
}

/** What csc answered: its exit code (null when it was killed or could not start) and the text to log when it failed. */
export interface CscRan {
  status: number | null;
  out: string;
}
export type CscRun = (csc: string, args: string[], o: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }) => Promise<CscRan>;

/** execFile, awaited: csc runs as a child and the caller's event loop goes on meanwhile (w7768 item 1). */
const runCscAsync: CscRun = (csc, args, o) =>
  new Promise((resolve) => {
    execFile(csc, args, { encoding: 'utf8', windowsHide: true, timeout: o.timeoutMs, cwd: o.cwd, maxBuffer: 4 * 1024 * 1024, ...(o.env ? { env: o.env } : {}) }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((err as unknown as { code: number }).code) : null) : 0;
      resolve({ status: code, out: stderr || stdout || (err ? err.message : '') });
    });
  });

/**
 * csHelper with csc run as a child process the caller awaits, not spawnSync (w7768 item 1: the daemon's event loop is not
 * held for up to csc's 120 s). File checks, source reads and exe renames use fs.promises so disk stalls never block the
 * event loop either (w11567). The same exe, name and checks as csHelper; `run` is csc's runner (tests give a fake).
 */
export async function csHelperAsync(
  appDir: string,
  source: string,
  prefix: string,
  what: string,
  log: (s: string) => void = () => undefined,
  csc?: string,
  env?: NodeJS.ProcessEnv,
  run: CscRun = runCscAsync,
): Promise<string | undefined> {
  const exists = (f: string) => fs.promises.access(f).then(() => true, () => false);
  let src: string;
  try {
    src = await fs.promises.readFile(source, 'utf8');
  } catch (e) {
    log(`${what}: no source: ${(e as Error).message}`);
    return undefined;
  }
  const bin = path.join(appDir, 'bin');
  const exe = path.join(bin, `${prefix}-${createHash('sha256').update(src).digest('hex').slice(0, 12)}.exe`);
  if (await exists(exe)) return exe;
  const part = `${exe.slice(0, -4)}.${process.pid}.part.exe`;
  const cs = `${part}.cs`;
  const fail = async (e: unknown): Promise<undefined> => {
    log(`${what}: could not build: ${(e as Error).message}`);
    for (const f of [cs, part]) {
      try {
        await fs.promises.rm(f, { force: true });
      } catch (x) {
        log(`${what}: could not remove ${f}: ${(x as Error).message}`);
      }
    }
    return undefined;
  };
  try {
    await fs.promises.mkdir(bin, { recursive: true });
    await fs.promises.writeFile(cs, src);
  } catch (e) {
    return fail(e);
  }
  const args = ['/nologo', '/noconfig', '/target:exe', '/optimize+', '/r:System.dll', '/r:System.Core.dll', `/out:${part}`, cs];
  try {
    const r = await run(csc ?? (await defaultCscAsync()), args, { cwd: bin, timeoutMs: 120_000, env });
    await fs.promises.rm(cs, { force: true });
    if (r.status !== 0 || !(await exists(part))) {
      log(`${what}: could not build: ${r.out.trim().slice(0, 400)}`);
      await fs.promises.rm(part, { force: true });
      return undefined;
    }
    try {
      await fs.promises.rename(part, exe);
    } catch {
      // another host renamed its own first
      await fs.promises.rm(part, { force: true });
    }
    return (await exists(exe)) ? exe : undefined;
  } catch (e) {
    return fail(e);
  }
}

/**
 * The steps csHelper and csHelperAsync share: the exe's path from the source's hash (an exe there already is the answer, a
 * string; no source is undefined after a log line), else a `.part.exe` to build under a name of its own and csc's arguments
 * for it, then `settle` to rename it into place once csc answered (two hosts starting at once do not see a half-written exe).
 */
function buildJob(
  appDir: string,
  source: string,
  prefix: string,
  what: string,
  log: (s: string) => void,
): string | undefined | { bin: string; args: string[]; settle(r: CscRan): string | undefined; fail(e: unknown): undefined } {
  let src: string;
  try {
    src = fs.readFileSync(source, 'utf8');
  } catch (e) {
    log(`${what}: no source: ${(e as Error).message}`);
    return undefined;
  }
  const bin = path.join(appDir, 'bin');
  const exe = path.join(bin, `${prefix}-${createHash('sha256').update(src).digest('hex').slice(0, 12)}.exe`);
  if (fs.existsSync(exe)) return exe;
  const part = `${exe.slice(0, -4)}.${process.pid}.part.exe`;
  const cs = `${part}.cs`;
  // review of #1874: a remove that fails here (a scanner holding the .part.exe) is logged, never thrown: csHelper answered
  // undefined for every failure before buildJob, and its callers rely on that
  const fail = (e: unknown): undefined => {
    log(`${what}: could not build: ${(e as Error).message}`);
    for (const f of [cs, part]) {
      try {
        fs.rmSync(f, { force: true });
      } catch (x) {
        log(`${what}: could not remove ${f}: ${(x as Error).message}`);
      }
    }
    return undefined;
  };
  try {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(cs, src);
  } catch (e) {
    return fail(e);
  }
  return {
    bin,
    // The references Add-Type gave these sources (System, System.Core), no csc.rsp (/noconfig), optimized as Add-Type's
    args: ['/nologo', '/noconfig', '/target:exe', '/optimize+', '/r:System.dll', '/r:System.Core.dll', `/out:${part}`, cs],
    settle(r: CscRan) {
      fs.rmSync(cs, { force: true });
      if (r.status !== 0 || !fs.existsSync(part)) {
        log(`${what}: could not build: ${r.out.trim().slice(0, 400)}`);
        fs.rmSync(part, { force: true });
        return undefined;
      }
      try {
        fs.renameSync(part, exe);
      } catch {
        // another host renamed its own first
        fs.rmSync(part, { force: true });
      }
      return fs.existsSync(exe) ? exe : undefined;
    },
    fail,
  };
}

/** The .NET Framework 4's csc.exe under %SystemRoot%: Framework64's on a 64-bit Windows, else Framework's. */
export function defaultCsc(windows = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', exists: (f: string) => boolean = fs.existsSync): string {
  const at = (fw: string) => path.win32.join(windows, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
  return exists(at('Framework64')) ? at('Framework64') : at('Framework');
}

async function defaultCscAsync(windows = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'): Promise<string> {
  const at = (fw: string) => path.win32.join(windows, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
  const fw64 = at('Framework64');
  return (await fs.promises.access(fw64).then(() => true, () => false)) ? fw64 : at('Framework');
}
