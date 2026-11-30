// w6549, w7143: when processes started, by pid. The query and its parsing are shared by the daemon (machine/playersBroker.ts,
// through its spawn thread) and the update lock (scripts/worker/updateLock.ts). This file imports node builtins only: the
// portal's ssh deploy ships it to a machine with the lock's code, before any daemon code is there (server/updateLockRemote.ts).
import { execFile } from 'node:child_process';

/** The program, arguments and environment that print one "<pid> <start>" line per live pid. */
export function startTimesQuery(pids: number[], platform: NodeJS.Platform = process.platform): { cmd: string; args: string[]; env: NodeJS.ProcessEnv } {
  return platform === 'win32'
    ? {
        cmd: 'powershell.exe',
        args: [
          '-NoProfile',
          '-Command',
          `@(Get-CimInstance Win32_Process -Filter "${pids.map((p) => `ProcessId=${p}`).join(' OR ')}" -Property ProcessId,CreationDate) | ` +
            `Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`,
        ],
        env: process.env,
      }
    : { cmd: 'ps', args: ['-o', 'pid=,lstart=', '-p', pids.join(',')], env: { ...process.env, LC_ALL: 'C' } };
}

/** The pids worth asking about: integers above 0, once each. */
export const startTimePids = (pids: number[]) => [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0);

/** startTimesQuery's output as pid -> start (ms since the epoch); a line that does not parse is left out. */
export function parseStartTimes(stdout: string, platform: NodeJS.Platform = process.platform): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const t = platform === 'win32' ? Number(m[2]) : Date.parse(m[2]);
    if (Number.isFinite(t) && t > 0) out.set(Number(m[1]), t);
  }
  return out;
}

/** When the processes with these pids started, from one query run with execFile. A pid that is gone is left out. */
export function processStartTimes(pids: number[], platform: NodeJS.Platform = process.platform): Promise<Map<number, number>> {
  const ok = startTimePids(pids);
  if (!ok.length) return Promise.resolve(new Map());
  const q = startTimesQuery(ok, platform);
  return new Promise((resolve) => {
    execFile(q.cmd, q.args, { env: q.env, timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (_err, stdout) => resolve(parseStartTimes(String(stdout ?? ''), platform)));
  });
}
