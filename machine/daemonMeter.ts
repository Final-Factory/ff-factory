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
  /** Windows process listings since the last call, by the code that asked (machine/procListings.ts). */
  listings?: () => Map<string, number>;
  /** The main loop's share since the last call (server/stallProfile.ts LoopTally). */
  loop?: () => UsageDaemon['loop'];
}

export function realDaemonMeterDeps(spawns: DaemonMeterDeps['spawns'], pause: DaemonMeterDeps['pause'], listings?: DaemonMeterDeps['listings'], loop?: DaemonMeterDeps['loop']): DaemonMeterDeps {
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
    listings,
    loop,
  };
}

const most = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, USAGE_HISTORY_TOP_N).map(([name, count]) => ({ name, count }));
const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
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
    const listings = this.d.listings?.() ?? new Map<string, number>();
    const loop = this.d.loop?.();
    this.last = now;
    if (!(secs >= 1)) return undefined;
    const per = (a: number, b: number) => round1(Math.max(0, b - a) / secs);
    const p = this.d.pause();
    const since = p.since ? Date.parse(p.since) : NaN;
    return {
      secs: Math.round(secs),
      cpuPct: round1((Math.max(0, now.cpuUs - was.cpuUs) / 1e6 / secs) * 100),
      readsPerSec: per(was.reads, now.reads),
      writesPerSec: per(was.writes, now.writes),
      ...(was.other !== undefined && other !== undefined ? { otherPerSec: per(was.other, other) } : {}),
      started: total(spawns),
      ...(spawns.size ? { top: most(spawns) } : {}),
      ...(listings.size ? { listings: total(listings), listedBy: most(listings) } : {}),
      ...(loop ? { loop } : {}),
      ...(p.paused ? { paused: since <= was.at ? ('whole' as const) : ('part' as const) } : {}),
    };
  }
}
