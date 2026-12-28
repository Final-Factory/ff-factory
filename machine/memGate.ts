// When this computer's idle CI runners wait for memory (w10285, w11788). Pure: the numbers in, open or closed out.
//
// Free swap alone says nothing about memory now: Linux leaves pages in swap long after memory is free again. On biscuit
// (26.5 GB RAM, 8 GB swap) the old rule (closed under 1 GB of free swap, open only from 1.5 GB) could hold the runners with
// 17 to 21 GB available and 0.4 GB of swap free (2026-12-28 09:13Z to 10:33Z), and with 16.1 and 0.9 GB (2026-12-25 15:22Z).
// So free swap counts only while available memory is under `plentyAvailGB`, and swap FILLING counts at any amount of memory.
//
// Why the fill is read as the fall of free swap, and not from pswpin, pswpout or /proc/pressure/memory: pswpin also runs
// high while a computer recovers (old pages come back), pswpout also counts one capped job turning its own pages over, and
// neither has a recorded history to set a limit from. The gate's lines log pswpout and the pressure so that one exists.
import fs from 'node:fs';
import { readLinuxPsi } from '../server/loopWatch.ts';

/** The numbers of a gate, in GB of available RAM and free swap. */
export interface MemGateNumbers {
  /** Close when available RAM falls below this. */
  pauseBelowAvailGB: number;
  /** Open once available RAM reaches this. Low free swap closes the gate below it. */
  resumeAtAvailGB: number;
  /** Free swap below this is low: it closes the gate while available RAM is under resumeAtAvailGB. */
  pauseBelowSwapGB: number;
  /** Free swap below this keeps a closed gate closed while available RAM is under plentyAvailGB. */
  resumeAtSwapGB: number;
  /** Available RAM from which free swap is ignored, here and for Unity starts (machine/unitySlots.ts). */
  plentyAvailGB: number;
  /** Free swap falling by this much within swapFillMs closes the gate, whatever RAM is available. */
  swapFillGB: number;
  swapFillMs: number;
}

export interface MemGateSettings extends MemGateNumbers {
  /** The runners gated: their root folder's last part matches. */
  runners: RegExp;
}

export interface MemSnapshot {
  availGB: number;
  totalGB: number;
  swapFreeGB?: number;
  swapTotalGB?: number;
}

/** Counters since boot, only written into the gate's lines. */
export interface MemTraffic {
  /** Pages swapped out (/proc/vmstat pswpout). */
  swapOutPages?: number;
  /** Time some task waited for memory (/proc/pressure/memory, some, µs). */
  stallUs?: number;
}

/**
 * pauseBelowAvailGB: a CI job's 10 GB and 3 GB to spare (w10285). plentyAvailGB: under the 16.1 GB measured above, over the
 * 15.7 GB biscuit had a minute before two memory kills (2026-12-24 12:36Z). swapFillGB: under the 3.0 GB that went in 2
 * minutes before the kill of 2026-12-23 (03:42Z to 03:44Z); the minute's window is a guess.
 */
export const MEM_GATE_DEFAULTS: MemGateNumbers = {
  pauseBelowAvailGB: 13,
  resumeAtAvailGB: 15,
  pauseBelowSwapGB: 1.0,
  resumeAtSwapGB: 1.5,
  plentyAvailGB: 16,
  swapFillGB: 1,
  swapFillMs: 60_000,
};

export const BISCUIT_MEM_GATE: MemGateSettings = { ...MEM_GATE_DEFAULTS, runners: /^ffu-/i };

/** The computers gated with no setting of their own. */
export const MEM_GATES: Record<string, MemGateSettings> = { biscuit: BISCUIT_MEM_GATE };

/**
 * daemon.json `memGate` over the defaults. A value that is no positive number, or a set that contradicts itself (opening
 * below where it closes), is left out whole with `bad` saying so: a typing error never opens the gate.
 */
export function memGateNumbers(cfg: unknown): { numbers: MemGateNumbers; bad?: string } {
  const numbers = { ...MEM_GATE_DEFAULTS };
  if (cfg === undefined) return { numbers };
  const refuse = (why: string) => ({ numbers: { ...MEM_GATE_DEFAULTS }, bad: `daemon.json memGate is ignored: ${why}` });
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return refuse('not an object');
  for (const [k, v] of Object.entries(cfg)) {
    if (!Object.hasOwn(MEM_GATE_DEFAULTS, k)) return refuse(`unknown key ${k}`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return refuse(`${k} is not a number over 0`);
    numbers[k as keyof MemGateNumbers] = v;
  }
  if (numbers.resumeAtAvailGB < numbers.pauseBelowAvailGB) return refuse('resumeAtAvailGB is under pauseBelowAvailGB');
  if (numbers.plentyAvailGB < numbers.resumeAtAvailGB) return refuse('plentyAvailGB is under resumeAtAvailGB');
  if (numbers.resumeAtSwapGB < numbers.pauseBelowSwapGB) return refuse('resumeAtSwapGB is under pauseBelowSwapGB');
  return { numbers };
}

/** This computer's gate: MEM_GATES' computers, and any whose daemon.json names a `memGate`. */
export function memGateOf(id: string, cfg: unknown): MemGateSettings | undefined {
  const base = MEM_GATES[id.toLowerCase()];
  const { numbers, bad } = memGateNumbers(cfg);
  if (!base && (cfg === undefined || bad)) return undefined;
  return { runners: (base ?? BISCUIT_MEM_GATE).runners, ...numbers };
}

/** Whether free swap may be ignored: enough RAM is available. No reading is not enough. */
export function memPlenty(availGB: number | undefined, plentyAvailGB = MEM_GATE_DEFAULTS.plentyAvailGB): boolean {
  return availGB !== undefined && availGB >= plentyAvailGB;
}

interface Sample extends MemTraffic {
  at: number;
  swapFreeGB?: number;
}

export interface MemGateLook {
  closed: boolean;
  /** Why it closed or opened at this look; undefined when nothing changed. */
  changed?: string;
}

/** Holds the looks of the last swapFillMs. */
export class MemGate {
  private samples: Sample[] = [];
  readonly settings: MemGateSettings;
  constructor(settings: MemGateSettings) {
    this.settings = settings;
  }

  look(m: MemSnapshot, closed: boolean, now: number, traffic?: MemTraffic): MemGateLook {
    const g = this.settings;
    const swapFreeGB = m.swapTotalGB ? m.swapFreeGB : undefined;
    this.samples = this.samples.filter((s) => now - s.at <= g.swapFillMs && s.at <= now);
    this.samples.push({ at: now, swapFreeGB, ...traffic });
    const frees = this.samples.flatMap((s) => (s.swapFreeGB === undefined ? [] : [s.swapFreeGB]));
    const filledGB = swapFreeGB === undefined ? 0 : Math.max(...frees) - swapFreeGB;
    const filling = filledGB >= g.swapFillGB;
    const under = (gb: number) => swapFreeGB !== undefined && swapFreeGB < gb;

    if (closed) {
      const swapHolds = under(g.resumeAtSwapGB) && !memPlenty(m.availGB, g.plentyAvailGB);
      if (m.availGB < g.resumeAtAvailGB || swapHolds || filling) return { closed: true };
      return { closed: false, changed: `memory recovered${this.traffic()}` };
    }
    let why: string | undefined;
    if (m.availGB < g.pauseBelowAvailGB) why = `under ${g.pauseBelowAvailGB} GB available`;
    else if (under(g.pauseBelowSwapGB) && m.availGB < g.resumeAtAvailGB) why = `swap under ${g.pauseBelowSwapGB} GB free with under ${g.resumeAtAvailGB} GB available`;
    else if (filling) why = `swap filled by ${filledGB.toFixed(1)} GB within ${g.swapFillMs / 1000} s`;
    return why ? { closed: true, changed: `${why}${this.traffic()}` } : { closed: false };
  }

  /** What the held looks saw of swap-out and memory pressure, for the log. */
  private traffic(): string {
    const a = this.samples[0]!;
    const b = this.samples.at(-1)!;
    const ms = b.at - a.at;
    if (ms <= 0) return '';
    const parts: string[] = [];
    if (a.swapOutPages !== undefined && b.swapOutPages !== undefined) parts.push(`${b.swapOutPages - a.swapOutPages} pages swapped out`);
    if (a.stallUs !== undefined && b.stallUs !== undefined) parts.push(`tasks waited for memory ${((b.stallUs - a.stallUs) / ms / 10).toFixed(1)}% of the time`);
    return parts.length ? ` (last ${Math.round(ms / 1000)} s: ${parts.join(', ')})` : '';
  }
}

/** Linux's counters; nothing on another OS or a kernel without them. */
export function readMemTraffic(readFile?: (p: string) => string): MemTraffic | undefined {
  if (!readFile && process.platform !== 'linux') return undefined;
  const out: MemTraffic = {};
  try {
    const m = /^pswpout (\d+)$/m.exec(readFile ? readFile('/proc/vmstat') : fs.readFileSync('/proc/vmstat', 'utf8'));
    if (m) out.swapOutPages = Number(m[1]);
  } catch {
    // only for the log
  }
  const stallUs = readLinuxPsi(readFile)?.memory?.someUs;
  if (stallUs !== undefined) out.stallUs = stallUs;
  return out;
}
