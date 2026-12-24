// w10898: what given processes hold in memory now, on every OS, for the choice of which builds run beside a CI job.

import fs from 'node:fs';
import { execFileOffThread } from '../server/spawnThread.ts';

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
  const opts = { timeout: 20_000, windowsHide: true };
  return new Promise((done) => {
    if (platform === 'win32') {
      execFileOffThread('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsQuery(pids)], opts, (_e, out) => done(parseByteLines(String(out ?? ''))));
    } else {
      // `ps` exits 1 when one of the pids is gone and still prints the others
      execFileOffThread('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')], opts, (_e, out) => done(parsePsMem(String(out ?? ''))));
    }
  });
}
