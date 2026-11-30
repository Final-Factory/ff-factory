/**
 * Building a C# helper with the .NET Framework's own C# compiler, csc.exe (w6599 used PowerShell's Add-Type; w7218: Add-Type
 * makes its temp folder with a High mandatory label when the process is an administrator, which an elevated OpenSSH session
 * may not set, "A required privilege is not held by the client"; csc.exe writes the exe itself and makes no such folder). Its own module, importing only Node builtins, so the elevated
 * step's admin-owned copy of the code (w7036, scripts/worker/elevatedRun.ts's ELEVATED_CODE) can take it alone; the daemon
 * reaches it through machine/workerCaps.ts.
 */
import { spawnSync } from 'node:child_process';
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
  try {
    fs.mkdirSync(bin, { recursive: true });
    // Built under a name of its own, then renamed: two hosts starting at once do not see a half-written exe.
    const part = `${exe.slice(0, -4)}.${process.pid}.part.exe`;
    const cs = `${part}.cs`;
    fs.writeFileSync(cs, src);
    // The references Add-Type gave these sources (System, System.Core), no csc.rsp (/noconfig), optimized as Add-Type's
    const r = spawnSync(csc, ['/nologo', '/noconfig', '/target:exe', '/optimize+', '/r:System.dll', '/r:System.Core.dll', `/out:${part}`, cs], { encoding: 'utf8', windowsHide: true, timeout: 120_000, cwd: bin, ...(env ? { env } : {}) });
    fs.rmSync(cs, { force: true });
    if (r.status !== 0 || !fs.existsSync(part)) {
      log(`${what}: could not build: ${(r.stderr || r.stdout || String(r.error ?? '')).trim().slice(0, 400)}`);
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
  } catch (e) {
    log(`${what}: could not build: ${(e as Error).message}`);
    return undefined;
  }
}

/** The .NET Framework 4's csc.exe under %SystemRoot%: Framework64's on a 64-bit Windows, else Framework's. */
export function defaultCsc(windows = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', exists: (f: string) => boolean = fs.existsSync): string {
  const at = (fw: string) => path.win32.join(windows, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
  return exists(at('Framework64')) ? at('Framework64') : at('Framework');
}
