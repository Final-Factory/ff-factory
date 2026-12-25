// w11487: what the CI jobs running here may still take. A running job's memory is already missing from the free figure, so
// counting a flat 10 GB for it (w10285) counted it twice: beside BEAST's two or three jobs an editor needed 42 to 52 GB free
// of 64, and one waited over 3 hours on 2026-12-25 while up to 29 GB lay free. So each job counts what its kind has been
// measured to peak at, less what its processes hold now.

import fs from 'node:fs';
import path from 'node:path';

import { CI_JOB_MEM_GB } from '../shared/unityMemory.ts';
import { readListenerLog, runnerCensus } from './benchRunners.ts';
import type { Proc } from './unity.ts';
import { parseRunnerJobFromLogs } from './usageHistory.ts';

/** The peaks kept of each kind of job: the largest counts, so a run that found everything cached does not lower it. */
export const PEAKS_KEPT = 20;
/** Until a kind has this many measured runs it counts at least CI_JOB_MEM_GB. */
export const PEAKS_TRUSTED = 3;
/** A job read fewer times than this ended before its memory was seen: no peak. */
const LEAST_LOOKS = 3;
/** A runner writes its job's name about when the worker starts: a look sooner than this may still find the last job's. */
const NAME_SETTLES_MS = 30_000;
/** What jobs hold is read this often while nothing waits for memory (a PowerShell on Windows), and this often while something does. */
const READ_EVERY_MS = 60_000;
const READ_WAITED_MS = 15_000;

interface Live {
  kind: string;
  since: number;
  peak: number;
  held: number;
  looks: number;
}

interface Kept {
  peaks: Record<string, number[]>;
  live: Record<string, Live>;
}

/** GB, over the CI jobs here. */
export interface CiJobsMem {
  jobs: number;
  /** What the running ones may still grow by, and what they hold. */
  growGB: number;
  heldGB: number;
  /** The whole peak of those held at their first step (w10901): they have taken nothing yet. */
  parkedGB: number;
}

export interface CiJobMemoryDeps {
  stateFile: string;
  now(): number;
  memOf(pids: number[]): Promise<Map<number, number>>;
  /** The name of the job a runner runs; its listener's log by default. */
  jobName?(root: string): string | undefined;
  log?(line: string): void;
}

const round = (n: number) => Math.round(n * 100) / 100;
const isLive = (l: Live | undefined): l is Live => !!l && typeof l.kind === 'string' && [l.since, l.peak, l.held, l.looks].every(Number.isFinite);

export class CiJobMemory {
  private readonly d: CiJobMemoryDeps;
  private kept?: Kept;
  private readAt = -Infinity;

  constructor(d: CiJobMemoryDeps) {
    this.d = d;
  }

  /** What a job of `kind` is expected to peak at (GB). */
  peakOf(kind: string): number {
    const seen = this.state().peaks[kind] ?? [];
    const most = Math.max(0, ...seen);
    return seen.length >= PEAKS_TRUSTED ? most : Math.max(CI_JOB_MEM_GB, most);
  }

  /** One look at the process list; `tree` answers a process and all below it. */
  async look(procs: Proc[], tree: (pid: number) => number[], waited: boolean): Promise<CiJobsMem> {
    const now = this.d.now();
    const s = this.state();
    const { workers } = runnerCensus(procs);
    const running = workers.filter((w) => !w.parked);
    const keys = new Set(running.map((w) => `${w.pid} ${w.root}`));
    let changed = this.finish(keys);
    let fresh = false;
    for (const w of running) {
      const key = `${w.pid} ${w.root}`;
      const l = (s.live[key] ??= ((fresh = true), { kind: '', since: now, peak: 0, held: 0, looks: 0 }));
      if (!l.kind || now - l.since < NAME_SETTLES_MS) l.kind = this.nameOf(w.root);
    }
    if (running.length && (fresh || now - this.readAt >= (waited ? READ_WAITED_MS : READ_EVERY_MS))) {
      const trees = running.map((w) => ({ l: s.live[`${w.pid} ${w.root}`], pids: tree(w.pid) }));
      try {
        const mem = await this.d.memOf(trees.flatMap((t) => t.pids));
        this.readAt = now;
        // an empty answer is a failed read, not a job that holds nothing
        if (mem.size) {
          for (const { l, pids } of trees) {
            l.held = round(pids.reduce((n, pid) => n + (mem.get(pid) ?? 0), 0));
            l.peak = Math.max(l.peak, l.held);
            l.looks++;
          }
          changed = true;
        }
      } catch (e) {
        this.d.log?.(`ci job memory: could not read what the CI jobs hold: ${(e as Error).message}`);
      }
    }
    if (changed) this.save();
    const out: CiJobsMem = { jobs: workers.length, growGB: 0, heldGB: 0, parkedGB: 0 };
    for (const w of workers) {
      if (w.parked) {
        out.parkedGB += this.peakOf(this.nameOf(w.root));
        continue;
      }
      const l = s.live[`${w.pid} ${w.root}`];
      out.growGB += Math.max(0, this.peakOf(l.kind) - l.held);
      out.heldGB += l.held;
    }
    return out;
  }

  private nameOf(root: string): string {
    const name = this.d.jobName ? this.d.jobName(root) : parseRunnerJobFromLogs(readListenerLog(root), undefined).jobName;
    return name || path.posix.basename(root);
  }

  /** Keep the peaks of the jobs that ended. */
  private finish(running: Set<string>): boolean {
    const s = this.state();
    let changed = false;
    for (const [key, l] of Object.entries(s.live)) {
      if (running.has(key)) continue;
      delete s.live[key];
      changed = true;
      if (l.looks < LEAST_LOOKS) continue;
      s.peaks[l.kind] = [...(s.peaks[l.kind] ?? []), l.peak].slice(-PEAKS_KEPT);
      this.d.log?.(`ci job memory: ${l.kind} peaked at ${l.peak.toFixed(1)} GB; one counts ${this.peakOf(l.kind).toFixed(1)} GB now (w11487)`);
    }
    return changed;
  }

  private state(): Kept {
    if (this.kept) return this.kept;
    const kept: Kept = { peaks: {}, live: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.d.stateFile, 'utf8')) as Partial<Kept>;
      for (const [kind, v] of Object.entries(raw.peaks ?? {})) if (Array.isArray(v)) kept.peaks[kind] = v.filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0).slice(-PEAKS_KEPT);
      for (const [key, l] of Object.entries(raw.live ?? {})) if (isLive(l)) kept.live[key] = l;
    } catch {
      // none kept yet, or a broken file: measured again
    }
    return (this.kept = kept);
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.d.stateFile), { recursive: true });
      fs.writeFileSync(`${this.d.stateFile}.new`, JSON.stringify(this.kept));
      fs.renameSync(`${this.d.stateFile}.new`, this.d.stateFile);
    } catch {
      // only a restart reads it
    }
  }
}
