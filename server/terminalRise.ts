/**
 * Leftover terminal windows piling up on a Windows machine (w11484). On 2026-12-25 LothLaptop went from 0 to 204 visible
 * Windows Terminal windows in under three hours, each left by a cancelled CI job, and nobody heard of it until its owner
 * could not open a terminal. Every machine's 10-minute usage sample already counts them; this reads each sample as it comes
 * and says when a count has risen, so FF Factory files the bug itself (orchestrators.ts terminalRise).
 *
 * Measured the same day: a healthy machine shows 0 or 1 window, 0 or 1 console, and 1 OpenConsole.exe with single samples of
 * 4 to 9. conhost.exe runs 70 to 140 with normal work, so it is no sign and is not read.
 */
import type { UsageSample } from '../shared/usageHistory.ts';

/** Rises are measured from the lowest count of this long. */
export const TERMINAL_WINDOW_MS = 24 * 3_600_000;
/** This many more than the lowest, in two samples in a row, is a rise; this many more again is worth another line. */
export const TERMINAL_RISE = 10;

const KINDS = [
  ['visibleTerminals', 'visible Windows Terminal windows'],
  ['visibleConsoles', 'visible console windows'],
  ['openConsoleProcs', 'OpenConsole.exe processes'],
] as const;
type Kind = (typeof KINDS)[number][0];

export interface TerminalRiseHit {
  machine: string;
  /** What rose, in words: "visible Windows Terminal windows". */
  what: string;
  count: number;
  lowest: number;
  lowestAt: string;
  at: string;
}

export class TerminalRise {
  private readonly samples = new Map<string, UsageSample[]>();
  /** The count last told of, per machine and kind, while it stays up. */
  private readonly told = new Map<string, number>();
  private readonly history: (machine: string, sinceMs: number) => UsageSample[];

  /** history: the stored samples of a machine, oldest first, read once per machine so a portal restart forgets no rise. */
  constructor(history: (machine: string, sinceMs: number) => UsageSample[]) {
    this.history = history;
  }

  /** Take a machine's new sample; answers what has risen, once per step of TERMINAL_RISE. */
  seen(machine: string, sample: UsageSample): TerminalRiseHit[] {
    if (KINDS.every(([k]) => sample[k] === undefined)) return [];
    if (!this.samples.has(machine)) {
      this.samples.set(machine, []);
      // What the portal already told of before it restarted is replayed in silence, not told again.
      for (const s of this.history(machine, Date.parse(sample.at) - TERMINAL_WINDOW_MS)) if (s.at < sample.at) this.take(machine, s);
    }
    return this.take(machine, sample);
  }

  private take(machine: string, sample: UsageSample): TerminalRiseHit[] {
    const before = this.samples.get(machine) ?? [];
    // A daemon sends its last day again when it reconnects: only a sample newer than all read so far is news.
    const newest = before.at(-1);
    if (newest && sample.at <= newest.at) return [];
    const since = Date.parse(sample.at) - TERMINAL_WINDOW_MS;
    const kept = [...before.filter((s) => Date.parse(s.at) >= since), sample];
    this.samples.set(machine, kept);
    return KINDS.flatMap(([kind, what]) => this.rise(machine, kind, what, kept) ?? []);
  }

  private rise(machine: string, kind: Kind, what: string, kept: UsageSample[]): TerminalRiseHit | undefined {
    const counts = kept.flatMap((s) => (s[kind] === undefined ? [] : [{ at: s.at, n: s[kind] }]));
    const last = counts.at(-1);
    const previous = counts.at(-2);
    if (!last || !previous || last.at !== kept.at(-1)?.at) return undefined;
    const low = counts.reduce((a, b) => (b.n < a.n ? b : a));
    const key = `${machine} ${kind}`;
    // Two in a row: a build that opens a handful of consoles for one sample is no leak.
    const count = Math.min(last.n, previous.n);
    if (count < low.n + TERMINAL_RISE) {
      if (last.n < low.n + TERMINAL_RISE) this.told.delete(key);
      return undefined;
    }
    const told = this.told.get(key);
    if (told !== undefined && last.n < told + TERMINAL_RISE) return undefined;
    this.told.set(key, last.n);
    return { machine, what, count: last.n, lowest: low.n, lowestAt: low.at, at: last.at };
  }
}
