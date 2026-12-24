import { USAGE_HISTORY_TOP_N, type UsageDaemon } from '../shared/usageHistory.ts';

/**
 * w9235: what the daemon itself costs, for each 10-minute usage sample, so that every pause measures itself: the CPU of
 * all its threads as a share of one core, its file operations, and the programs it started. Counters the process keeps
 * anyway, read once a sample; the programs' own CPU is not in it.
 */
export interface DaemonMeterDeps {
  now: () => number;
  /** CPU time used so far, all threads, in microseconds. */
  cpuUs: () => number;
  /** Read and write operations so far (Windows: the process's I/O counters; Mac and Linux: block reads and writes). */
  io: () => { reads: number; writes: number };
  /** Programs started since the last call. */
  spawns: () => Map<string, number>;
  pause: () => { paused: boolean; since?: string };
}

export function realDaemonMeterDeps(spawns: DaemonMeterDeps['spawns'], pause: DaemonMeterDeps['pause']): DaemonMeterDeps {
  return {
    now: Date.now,
    cpuUs: () => {
      const u = process.cpuUsage();
      return u.user + u.system;
    },
    io: () => {
      const u = process.resourceUsage();
      return { reads: u.fsRead, writes: u.fsWrite };
    },
    spawns,
    pause,
  };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export class DaemonMeter {
  private d: DaemonMeterDeps;
  private last: { at: number; cpuUs: number; reads: number; writes: number; other?: number };

  constructor(d: DaemonMeterDeps) {
    this.d = d;
    this.last = { at: d.now(), cpuUs: d.cpuUs(), ...d.io() };
  }

  /** The cost since the last call. `other`: the process's count of I/O operations that are neither read nor write (Windows). */
  take(other?: number): UsageDaemon | undefined {
    const was = this.last;
    const now = { at: this.d.now(), cpuUs: this.d.cpuUs(), ...this.d.io(), ...(other !== undefined ? { other } : {}) };
    const secs = (now.at - was.at) / 1000;
    const spawns = this.d.spawns();
    this.last = now;
    if (!(secs >= 1)) return undefined;
    const per = (a: number, b: number) => round1(Math.max(0, b - a) / secs);
    const p = this.d.pause();
    const since = p.since ? Date.parse(p.since) : NaN;
    const started = [...spawns].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return {
      secs: Math.round(secs),
      cpuPct: round1((Math.max(0, now.cpuUs - was.cpuUs) / 1e6 / secs) * 100),
      readsPerSec: per(was.reads, now.reads),
      writesPerSec: per(was.writes, now.writes),
      ...(was.other !== undefined && other !== undefined ? { otherPerSec: per(was.other, other) } : {}),
      started: started.reduce((n, [, c]) => n + c, 0),
      ...(started.length ? { top: started.slice(0, USAGE_HISTORY_TOP_N).map(([name, count]) => ({ name, count })) } : {}),
      ...(p.paused ? { paused: since <= was.at ? ('whole' as const) : ('part' as const) } : {}),
    };
  }
}
