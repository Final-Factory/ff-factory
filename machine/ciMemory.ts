// w10817: a running CI job comes first for memory too, on a machine whose CI shares little RAM with workers' builds.
//
// biscuit, 2026-12-23: `ci first` (ciFirst.ts) gives a CI job the CPU and the disk before the workers, but nothing gave it
// the memory. A bench ticket ended at 23:22:57Z and three sessions' paused builds went on; 11 s later ffu's build gate
// admitted main's `check (Linux)` with 16 jobs at 15.4 GB available; at 23:32:31Z 3.5 GB was left and at 23:34:17Z the
// kernel killed a 3.6 GB compile. Slot builds do not go through that gate, so the daemon holds them: while a CI job runs
// and little memory is left, this stands in as BenchQuiet's holder, which pauses the other sessions' compiles with all its
// safeguards (the 15-minute cap, quiet.json, resume on a daemon's stop).

import type { QuietHolder } from './benchQuiet.ts';

export interface CiMemorySettings {
  /** Pause workers' compiles while a CI job runs and less than this is available (GB). */
  pauseBelowAvailGB: number;
  /** Let them go on once this much is available again (GB). */
  resumeAtAvailGB: number;
}

/** biscuit (26.5 GB): above the 6 GB at which ffu's build gate starts to hold the CI build itself back (build_gate.py). */
export const CI_MEMORY: Record<string, CiMemorySettings> = { biscuit: { pauseBelowAvailGB: 8, resumeAtAvailGB: 12 } };

/** Compiles and links only: a live ffu server, a client or a running test keeps going. */
export const COMPILE_TOOL_RE = /^(cargo|cargo-clippy|rustc|clippy-driver|rustdoc|link|lld|ld|ld\.lld|ld64\.lld|rust-lld|lld-link|cc)$/;

export interface CiMemoryDeps {
  settings?: CiMemorySettings;
  /** CI jobs running here; undefined: not known, which pauses nothing. */
  ciJobs: () => number | undefined;
  availGB: () => number | undefined;
  now: () => number;
}

/** BenchQuiet's holder while a CI job is short of memory: one ticket from the low mark to the high one. */
export class CiMemory {
  private readonly d: CiMemoryDeps;
  private ticket?: string;

  constructor(d: CiMemoryDeps) {
    this.d = d;
  }

  holder(): QuietHolder | undefined {
    const s = this.d.settings;
    const avail = s && this.d.ciJobs() ? this.d.availGB() : undefined;
    if (!s || avail === undefined || avail >= s.resumeAtAvailGB) this.ticket = undefined;
    else if (!this.ticket && avail < s.pauseBelowAvailGB) this.ticket = `ci-memory-${new Date(this.d.now()).toISOString().slice(11, 19)}Z`;
    if (!this.ticket) return undefined;
    return { ticket: this.ticket, only: COMPILE_TOOL_RE, why: 'a CI job is short of memory', over: 'the CI job ended or has memory again' };
  }
}
