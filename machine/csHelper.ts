/**
 * Building a C# helper with PowerShell's Add-Type (w6599). Its own module, importing only Node builtins, so the elevated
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
 * w7075), else this process's. Undefined, after a line to `log` naming `what`, when it cannot be built.
 */
export function csHelper(appDir: string, source: string, prefix: string, what: string, log: (s: string) => void = () => undefined, powershell = 'powershell.exe', env?: NodeJS.ProcessEnv): string | undefined {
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
    // Built under a name of its own, then renamed: two hosts starting at once do not see a half-written exe. It ends in .exe:
    // Add-Type writes a DLL, whatever -OutputType says, to a name that does not (w5554, measured).
    const part = `${exe.slice(0, -4)}.${process.pid}.part.exe`;
    const cs = `${part}.cs`;
    fs.writeFileSync(cs, src);
    const ps = `Add-Type -TypeDefinition ([IO.File]::ReadAllText('${cs.replace(/'/g, "''")}')) -OutputAssembly '${part.replace(/'/g, "''")}' -OutputType ConsoleApplication -Language CSharp`;
    const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 120_000, ...(env ? { env } : {}) });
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
