/**
 * Windows' process list and commit charge from a small helper of our own (machine/winProcs.cs, w10912): it reads the
 * kernel's process table in a few milliseconds, where the PowerShell and WMI query it replaces cost WmiPrvSE up to 0.6
 * CPU-seconds and passed its 60 s limit three times in three hours on BEAST. The caller asks WMI whenever `ask` answers
 * undefined: before the helper is built, when it fails, and for ten minutes after three failures in a row.
 */
import path from 'node:path';
import { run, type RunResult } from '../server/proc.ts';
import { csHelperAsync } from './csHelper.ts';
import { cscOffThread } from './cscOffThread.ts';

export type WinProcsAsk = 'procs' | 'commit';
type Ran = Pick<RunResult, 'code' | 'stdout' | 'stderr' | 'timedOut'>;

export interface WinProcsDeps {
  /** The helper's exe, built if it is not there yet; undefined when it cannot be built. */
  build: () => Promise<string | undefined>;
  run: (exe: string, args: string[], timeoutMs: number) => Promise<Ran>;
  log: (line: string) => void;
  now?: () => number;
}

/**
 * w10397: on LothDesktop (2026-12-24, 1.9 GB of memory free and its disk at 100%) the listing passed 15 s 58 times in 90
 * minutes, and each time the far heavier PowerShell and WMI query was started on the same swamped computer.
 */
const TIMEOUT_MS: Record<WinProcsAsk, number> = { procs: 40_000, commit: 15_000 };
/** An answer slower than this is told, at most once per OFF_MS: it shows whether the longer limit is used. */
const SLOW_MS = 15_000;
const MAX_FAILS = 3;
const OFF_MS = 10 * 60_000;

export class WinProcsHelper {
  private d: WinProcsDeps;
  private exe: string | undefined;
  private building = false;
  private fails = 0;
  private offUntil = 0;
  private slow = { count: 0, longest: 0, toldAt: -Infinity };

  constructor(d: WinProcsDeps) {
    this.d = d;
    void this.build();
  }

  /** The helper's answer as `parse` reads it (undefined or a throw: not usable), or undefined: ask WMI. */
  async ask<T>(what: WinProcsAsk, parse: (out: string) => T | undefined, runIt = this.d.run): Promise<T | undefined> {
    const now = this.d.now ?? Date.now;
    if (now() < this.offUntil) return undefined;
    if (!this.exe) {
      void this.build();
      return undefined;
    }
    let why: string;
    try {
      const t0 = now();
      const r = await runIt(this.exe, [what], TIMEOUT_MS[what]);
      const value = r.code === 0 ? parse(r.stdout) : undefined;
      if (value !== undefined) {
        this.fails = 0;
        this.tellSlow(now() - t0, now());
        return value;
      }
      why = r.timedOut ? `no answer in ${TIMEOUT_MS[what] / 1000} s` : r.code === 0 ? 'its answer was not usable' : `exit ${r.code}: ${r.stderr.trim().slice(0, 200)}`;
    } catch (e) {
      why = (e as Error).message;
    }
    this.fails++;
    const off = this.fails >= MAX_FAILS;
    if (off) {
      this.fails = 0;
      this.offUntil = now() + OFF_MS;
    }
    this.d.log(`process helper: ${what} failed (${why}); asking WMI instead${off ? ` for ${OFF_MS / 60_000} minutes` : ''}`);
    return undefined;
  }

  /**
   * w11403: set ProcessIoPriority (0 very low, 1 low, 2 normal) on these pids via ffprocs. Best-effort: returns the
   * pids that succeeded (or [] when the helper is not ready or fails), without disabling WMI fallback for procs/commit.
   */
  async setIoPriority(pids: number[], ioPriority: number, runIt = this.d.run): Promise<number[]> {
    const clean = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 4))];
    if (!clean.length || !Number.isInteger(ioPriority) || ioPriority < 0 || ioPriority > 2) return [];
    const now = this.d.now ?? Date.now;
    if (now() < this.offUntil) return [];
    if (!this.exe) {
      void this.build();
      return [];
    }
    try {
      const r = await runIt(this.exe, ['ioprio', String(ioPriority), ...clean.map(String)], TIMEOUT_MS.commit);
      if (r.code !== 0) return [];
      return r.stdout
        .trim()
        .split(/\s+/)
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 4);
    } catch {
      return [];
    }
  }

  private tellSlow(ms: number, now: number): void {
    if (ms < SLOW_MS) return;
    this.slow.count++;
    this.slow.longest = Math.max(this.slow.longest, ms);
    if (now - this.slow.toldAt < OFF_MS) return;
    this.d.log(`process helper: ${this.slow.count} answer(s) took over ${SLOW_MS / 1000} s since the last such line, the longest ${(this.slow.longest / 1000).toFixed(1)} s (w10397)`);
    this.slow = { count: 0, longest: 0, toldAt: now };
  }

  /** Built beside the daemon's work, not waited for (csc may take minutes on a busy computer); a failed build is tried again after OFF_MS. */
  private async build(): Promise<void> {
    if (this.building) return;
    this.building = true;
    this.exe = await this.d.build().catch(() => undefined);
    this.building = false;
    if (!this.exe) this.offUntil = (this.d.now ?? Date.now)() + OFF_MS;
  }
}

let helper: WinProcsHelper | undefined;

/** Turned on at the daemon's start (Windows only); FF_WIN_PROCS=wmi in daemon.json's "env" leaves every read to WMI. */
export function useWinProcs(appDir: string, log: (line: string) => void, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): WinProcsHelper | undefined {
  helper = platform === 'win32' && env.FF_WIN_PROCS !== 'wmi' ? new WinProcsHelper(realWinProcsDeps(appDir, log)) : undefined;
  return helper;
}

export const winProcs = (): WinProcsHelper | undefined => helper;

export function realWinProcsDeps(appDir: string, log: (line: string) => void): WinProcsDeps {
  return {
    build: () => csHelperAsync(appDir, path.join(import.meta.dirname, 'winProcs.cs'), 'ffprocs', 'process helper', log, undefined, undefined, cscOffThread),
    run: (exe, args, timeoutMs) => run(exe, args, { timeoutMs }),
    log,
  };
}
