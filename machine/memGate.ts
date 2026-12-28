// When this computer's idle CI runners wait for memory (w10285, w11788). Pure: the numbers in, open or closed out.
//
// Free swap alone says nothing about memory now: Linux leaves pages in swap long after memory is free again. On biscuit
// (26.5 GB RAM, 8 GB swap) the old rule (closed under 1 GB of free swap, open only from 1.5 GB) could hold the runners with
// 17 to 22 GB available and 0.4 GB of swap free (2026-12-28 09:13Z to 10:33Z), and with 16.1 and 0.9 GB (2026-12-25 15:22Z).
// So free swap counts only while available memory is under `plentyAvailGB`, and swap FILLING counts at any amount of memory.
//
// Why the fill is read as the fall of free swap, and not from pswpin, pswpout or /proc/pressure/memory: pswpin also runs
// high while a computer recovers (old pages come back), pswpout also counts one capped job turning its own pages over, and
// neither has a recorded history to set a limit from. The gate's lines log pswpout and the pressure so that one exists.
import fs from 'node:fs';
import { readLinuxPsi } from '../server/loopWatch.ts';
import { unityMemNeed } from '../shared/unityMemory.ts';

/** The numbers of a gate, in GB of available RAM and free swap. */
export interface MemGateNumbers {
  /** Close when available RAM falls below this. */
  pauseBelowAvailGB: number;
  /** Open once available RAM reaches this. */
  resumeAtAvailGB: number;
  /** Free swap below this closes the gate while available RAM is under plentyAvailGB. */
  pauseBelowSwapGB: number;
  /** Free swap below this keeps a closed gate closed while available RAM is under plentyAvailGB. */
  resumeAtSwapGB: number;
  /** Available RAM from which free swap is ignored, here and for Unity starts (machine/unitySlots.ts). */
  plentyAvailGB: number;
  /** Free swap falling by this much within windowSeconds closes the gate, whatever RAM is available. */
  swapFillGB: number;
  /** The fill's window, and how long every look must be good before a closed gate opens. */
  windowSeconds: number;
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
 * minutes before the kill of 2026-12-23 (03:42Z to 03:44Z). windowSeconds is a guess.
 */
export const MEM_GATE_DEFAULTS: MemGateNumbers = {
  pauseBelowAvailGB: 13,
  resumeAtAvailGB: 15,
  pauseBelowSwapGB: 1.0,
  resumeAtSwapGB: 1.5,
  plentyAvailGB: 16,
  swapFillGB: 1,
  windowSeconds: 60,
};

export const BISCUIT_MEM_GATE: MemGateSettings = { ...MEM_GATE_DEFAULTS, runners: /^ffu-/i };

/** The computers gated with no setting of their own. */
export const MEM_GATES: Record<string, MemGateSettings> = { biscuit: BISCUIT_MEM_GATE };

/**
 * daemon.json `memGate` over the defaults. A value of the wrong kind, or a set that contradicts itself (opening below where
 * it closes, or at more RAM than there is), is left out whole for the defaults, with `bad` saying why.
 */
export function memGateNumbers(cfg: unknown, totalGB = Infinity): { numbers: MemGateNumbers; bad?: string } {
  const numbers = { ...MEM_GATE_DEFAULTS };
  if (cfg === undefined) return { numbers };
  const refuse = (why: string) => ({ numbers: { ...MEM_GATE_DEFAULTS }, bad: `daemon.json memGate: the defaults are used: ${why}` });
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return refuse('not an object');
  for (const [k, v] of Object.entries(cfg)) {
    if (!Object.hasOwn(MEM_GATE_DEFAULTS, k)) return refuse(`unknown key ${k}`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return refuse(`${k} is not a number over 0`);
    numbers[k as keyof MemGateNumbers] = v;
  }
  if (numbers.windowSeconds < 10 || numbers.windowSeconds > 600) return refuse('windowSeconds is not between 10 and 600');
  if (numbers.resumeAtAvailGB < numbers.pauseBelowAvailGB) return refuse('resumeAtAvailGB is under pauseBelowAvailGB');
  if (numbers.plentyAvailGB < numbers.resumeAtAvailGB) return refuse('plentyAvailGB is under resumeAtAvailGB');
  if (numbers.resumeAtSwapGB < numbers.pauseBelowSwapGB) return refuse('resumeAtSwapGB is under pauseBelowSwapGB');
  if (numbers.plentyAvailGB >= totalGB) return refuse(`plentyAvailGB is no less than this computer's ${totalGB.toFixed(1)} GB`);
  return { numbers };
}

/**
 * This computer's gate: MEM_GATES' computers, and any whose daemon.json names a `memGate`. A bad one gates by the defaults,
 * except on another computer too small for them: there they could stay shut for good, so it has no gate.
 */
export function memGateOf(id: string, cfg: unknown, totalGB?: number): MemGateSettings | undefined {
  const base = MEM_GATES[id.toLowerCase()];
  if (!base && cfg === undefined) return undefined;
  const { numbers, bad } = memGateNumbers(cfg, totalGB);
  if (!base && bad && totalGB !== undefined && numbers.plentyAvailGB >= totalGB) return undefined;
  return { runners: (base ?? BISCUIT_MEM_GATE).runners, ...numbers };
}

/**
 * Available RAM from which a Unity start ignores free swap: the setting's, else the default, and no less than one editor
 * and the reserve need on this computer (shared/unityMemory.ts), since the default was measured on 26.5 GB.
 */
export function unityPlentyGB(cfg: unknown, totalGB: number): number {
  const { numbers, bad } = memGateNumbers(cfg, totalGB);
  const set = !bad && (cfg as Partial<MemGateNumbers> | undefined)?.plentyAvailGB;
  return set || Math.max(numbers.plentyAvailGB, unityMemNeed({ totalGB }).needGB);
}

interface Look extends MemTraffic {
  at: number;
  swapFreeGB?: number;
}

/** The looks at memory of the last window, and the one before it: a late look still has something to compare with. */
export class MemLooks {
  private looks: Look[] = [];
  private readonly fillGB: number;
  readonly windowMs: number;
  constructor(n: Pick<MemGateNumbers, 'swapFillGB' | 'windowSeconds'>) {
    this.fillGB = n.swapFillGB;
    this.windowMs = n.windowSeconds * 1000;
  }

  add(m: MemSnapshot, now: number, traffic?: MemTraffic): void {
    const kept = this.looks.filter((l) => l.at <= now && now - l.at <= 2 * this.windowMs);
    const older = kept.findLastIndex((l) => now - l.at >= this.windowMs);
    this.looks = [...kept.slice(Math.max(0, older)), { at: now, swapFreeGB: m.swapTotalGB ? m.swapFreeGB : undefined, ...traffic }];
  }

  /** How far free swap has fallen from its highest in the held looks. */
  filledGB(): number {
    const last = this.looks.at(-1)?.swapFreeGB;
    return last === undefined ? 0 : Math.max(...this.looks.flatMap((l) => l.swapFreeGB ?? [])) - last;
  }

  /** Whether swap fills quickly; undefined while the looks do not span a window, or are old. */
  filling(now?: number): boolean | undefined {
    if (this.filledGB() >= this.fillGB) return true;
    const last = this.looks.at(-1);
    if (now === undefined) return false;
    return last && now - last.at <= this.windowMs / 2 && last.at - this.looks[0]!.at >= this.windowMs ? false : undefined;
  }

  /** Swap-out and memory pressure over the held looks, for the log. */
  traffic(): string {
    const a = this.looks[0];
    const b = this.looks.at(-1);
    if (!a || !b || b.at <= a.at) return '';
    const ms = b.at - a.at;
    const parts: string[] = [];
    if (a.swapOutPages !== undefined && b.swapOutPages !== undefined) parts.push(`${b.swapOutPages - a.swapOutPages} pages swapped out`);
    if (a.stallUs !== undefined && b.stallUs !== undefined) parts.push(`tasks waited for memory ${((b.stallUs - a.stallUs) / ms / 10).toFixed(1)}% of the time`);
    return parts.length ? ` (last ${Math.round(ms / 1000)} s: ${parts.join(', ')})` : '';
  }
}

export interface MemGateLook {
  closed: boolean;
  /** Why it closed or opened at this look; undefined when nothing changed. */
  changed?: string;
}

export class MemGate {
  readonly settings: MemGateSettings;
  /** Every look since then was good. Not kept over a restart: a gate found closed waits a whole window again. */
  private good?: { since: number; last: number };
  constructor(settings: MemGateSettings) {
    this.settings = settings;
  }

  /** `looks` holds this look already. */
  look(m: MemSnapshot, closed: boolean, now: number, looks: MemLooks): MemGateLook {
    const g = this.settings;
    const swapFreeGB = m.swapTotalGB ? m.swapFreeGB : undefined;
    const lowSwap = (gb: number) => swapFreeGB !== undefined && swapFreeGB < gb && m.availGB < g.plentyAvailGB;
    const filling = !!looks.filling();

    if (closed) {
      if (m.availGB < g.resumeAtAvailGB || lowSwap(g.resumeAtSwapGB) || filling) {
        this.good = undefined;
        return { closed: true };
      }
      const unbroken = this.good && now >= this.good.last && now - this.good.last <= looks.windowMs;
      this.good = { since: unbroken ? this.good!.since : now, last: now };
      if (now - this.good.since < looks.windowMs) return { closed: true };
      return { closed: false, changed: `memory good for ${g.windowSeconds} s${looks.traffic()}` };
    }
    this.good = undefined;
    let why: string | undefined;
    if (m.availGB < g.pauseBelowAvailGB) why = `under ${g.pauseBelowAvailGB} GB available`;
    else if (lowSwap(g.pauseBelowSwapGB)) why = `swap under ${g.pauseBelowSwapGB} GB free with under ${g.plentyAvailGB} GB available`;
    else if (filling) why = `swap filled by ${looks.filledGB().toFixed(1)} GB in about ${g.windowSeconds} s`;
    return why ? { closed: true, changed: `${why}${looks.traffic()}` } : { closed: false };
  }
}

/** Linux's counters; nothing on another OS or a kernel without them. */
export function readMemTraffic(readFile?: (p: string) => string): MemTraffic | undefined {
  if (!readFile && process.platform !== 'linux') return undefined;
  const out: MemTraffic = {};
  try {
    // sync-ok: the kernel answers /proc from memory, never from a disk (as readLinuxPsi and memSnapshot)
    const m = /^pswpout (\d+)$/m.exec(readFile ? readFile('/proc/vmstat') : fs.readFileSync('/proc/vmstat', 'utf8'));
    if (m) out.swapOutPages = Number(m[1]);
  } catch {
    // only for the log
  }
  const stallUs = readLinuxPsi(readFile)?.memory?.someUs;
  if (stallUs !== undefined) out.stallUs = stallUs;
  return out;
}
