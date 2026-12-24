// w10898: what given processes hold in memory now, on every OS, for the choice of which builds run beside a CI job.

import { execFile } from 'node:child_process';
import fs from 'node:fs';

const KB_PER_GB = 1024 ** 2;

/** `ps -o pid=,rss=` (KiB) as GB by pid. */
export function parsePsMem(out: string): Map<number, number> {
  const mem = new Map<number, number>();
  for (const m of out.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm)) mem.set(+m[1], +m[2] / KB_PER_GB);
  return mem;
}

/** "pid bytes" lines, which the Windows query prints, as GB by pid. */
export function parseByteLines(out: string): Map<number, number> {
  const mem = new Map<number, number>();
  for (const m of out.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm)) mem.set(+m[1], +m[2] / 1024 ** 3);
  return mem;
}

/** Only the pids asked for: `tasklist` lists every process and took over 20 s on a PC at full CPU (LothDesktop, 2026-12-24). */
const windowsQuery = (pids: number[]) =>
  `foreach ($i in ${pids.map((p) => Math.trunc(p)).join(',')}) { try { "$i $([Diagnostics.Process]::GetProcessById($i).WorkingSet64)" } catch {} }`;

/** The resident memory of `pids`, GB; one that ended or cannot be read is left out, and nothing is thrown. */
export async function memOfPids(platform: NodeJS.Platform, pids: number[]): Promise<Map<number, number>> {
  if (!pids.length) return new Map();
  if (platform === 'linux') {
    const mem = new Map<number, number>();
    for (const pid of pids) {
      try {
        const m = /^VmRSS:\s+(\d+) kB$/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
        if (m) mem.set(pid, +m[1] / KB_PER_GB);
      } catch {
        // it ended
      }
    }
    return mem;
  }
  const win = platform === 'win32';
  const [cmd, args] = win ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsQuery(pids)]] : ['ps', ['-o', 'pid=,rss=', '-p', pids.join(',')]];
  // `ps` exits 1 when one of the pids is gone and still prints the others
  const out = await new Promise<string>((done) => execFile(cmd as string, args as string[], { timeout: 20_000, windowsHide: true }, (_e, stdout) => done(String(stdout ?? ''))));
  return win ? parseByteLines(out) : parsePsMem(out);
}
