/**
 * w6484: the daemon frees stale ffu slots by itself (lothsahn: "fix why auto-release still misses them"). Before this, w5885's
 * rule (machine/ffuSlots.ts slotFree) only marked such a slot free: the next worker's `take` or a hand-run `ffu-slot sweep`
 * freed it, and nothing ran either on a timer. So a slot whose holder finished or stopped stayed "held" on the page for hours
 * whenever no worker needed one (BEAST slot3 and slot4, m5 slot1 on 2026-11-27; BEAST slot3 on 2026-11-26, w6179), and a
 * person filed a request to free each by hand.
 *
 * Now every slot report the daemon reads (FFU_REPORT_MS, `ffu-slot list --json`) that names a stale slot (stale: free, and
 * held by another session) is acted on by the staleOutput setting `ffuSlotSweep`:
 *   on (the default since w6484's enforce step, after the warn-only #1500; lothsahn: "Turn it on everywhere: free stale
 *       slots by themselves."): run `ffu-slot sweep` as its own process (the same rule, lock and rescue a worker's sweep runs: unpushed work is saved
 *       on a rescue branch first, the target stays warm), and log what it printed;
 *   warn: log what a sweep would free, once per slot and holder, and free nothing (w11648: a released slot above the
 *       computer's count, a person's own choice, goes on warn too, when its work is saved);
 *   off: nothing.
 * Only holders that no longer run are freed (sweepSlots skips running ones when it has no session); a running holder's stale
 * slot is left to the next take. w8597: except one free on the contended limits (another worker with no slot asks and none is
 * free), which the sweep frees for the line, and (w10898) one whose holder waits on CI with everything pushed. The sweep runs in a child process, so a failure is a log line and never stops the daemon; the portal's
 * machines.cleanup.staleOutput.ffuSlotSweep turns it off again with nobody at the machine.
 *
 * w6803: a report that names a rescue not on origin yet (unpushedRescues, due RESCUE_RETRY_MS after its last try) runs a
 * sweep too, which tries its push again; a rescue push that fails is logged as `ffu slots: auto sweep failed: rescue push
 * of ...`, the failure line the health and review checks read.
 */
import type { FfuSlotsReport } from '../shared/types.ts';

export type FfuSlotSweepMode = 'off' | 'warn' | 'on';

export interface FfuSlotAutoSweepDeps {
  mode: () => FfuSlotSweepMode;
  /** `ffu-slot sweep`, run as its own process: what it printed, and whether it exited 0. */
  sweep: () => Promise<{ ok: boolean; out: string }>;
  /** w11648: `ffu-slot sweep --over-count`, for warn: only the released, saved slots above the count go. Absent: they are only said. */
  retire?: () => Promise<{ ok: boolean; out: string }>;
  log: (s: string) => void;
  now?: () => number;
}

/** w11648: how long a slot above the count that could not go on warn is left before it is tried again: each try holds the slots' lock. */
export const RETIRE_AGAIN_MS = 30 * 60_000;

/** The slots a sweep would free now: free by w5885's rule, and held by a session (a released slot needs nothing). */
export function staleSlotsOf(r: FfuSlotsReport | undefined): FfuSlotsReport['slots'] {
  // Review of #1500: holders that no longer run (stopped or gone), and since w8597 a running one's only on the contended limits. A running holder's slot freed with no take behind it
  // would lose what that holder writes next to the next take's reset; a take frees and hands it over in one locked step.
  // w8597: and a running holder's slot free on the shorter limits while another worker asks and none is free (contended): the
  // report and the sweep run as the daemon, which sees every process, and the waiter's next take (every 30 s) gets it
  // w10898: and one whose holder waits on CI with everything pushed and no build there, whether or not another worker asks
  // w10899: and a stale one the computer's count leaves to nobody (free: false there), so a lowered count is reached
  return (r?.slots ?? []).filter((s) => s.stale && !!s.holder && (s.holderIs === 'stopped' || s.holderIs === 'gone' || (s.holderIs === 'live' && (!!s.contended || !!s.ciWait))));
}

/** w10899: the released slots above the computer's count, which a sweep saves the work of and removes. */
export const retiringSlotsOf = (r: FfuSlotsReport | undefined): FfuSlotsReport['slots'] => (r?.slots ?? []).filter((s) => s.over && !s.holder);

/**
 * w11648: whether a slot that `r` shows held is held by nobody now (`slots`: slots.json as it is). The daemon reads the slots every
 * 2 minutes, so a slot given back was offered to the next worker in line up to that long after: m3's one slot stood empty for 3
 * minutes on 2026-12-27. A slot that only changed hands says nothing new to the line.
 */
export const slotGivenBack = (r: FfuSlotsReport | undefined, slots: readonly { id: string; holder?: string }[]): boolean =>
  !!r?.slots.some((s) => s.holder && slots.some((x) => x.id === s.id && !x.holder));

export class FfuSlotAutoSweep {
  /** What warn mode said already (slot, holder), so a slot that stays stale is logged once, not every report. */
  private warned = new Set<string>();
  /** w6803: unpushed rescue branches warn mode named already. */
  private warnedRescues = new Set<string>();
  /** The last failure on mode on, so a sweep that keeps failing is logged once until it changes. */
  private lastFail = '';
  private running = false;
  /** w10899: why each slot above the count stays, as last logged, so one that stays for the same reason is logged once. */
  private keptWhy = new Map<string, string>();

  /** w11648: the count and slots of the last try on warn, and when. */
  private retireTried?: { key: string; at: number };

  private readonly d: FfuSlotAutoSweepDeps;

  constructor(d: FfuSlotAutoSweepDeps) {
    this.d = d;
  }

  /** Act on one slot report; the slots it freed (on), or would free (warn). Never throws. */
  async onReport(r: FfuSlotsReport | undefined): Promise<string[]> {
    const stale = staleSlotsOf(r);
    const retiring = retiringSlotsOf(r);
    for (const id of this.keptWhy.keys()) if (!retiring.some((s) => s.id === id)) this.keptWhy.delete(id);
    const keys = new Set([...stale, ...retiring].map((s) => `${s.id}:${s.holder}`));
    for (const k of this.warned) if (!keys.has(k)) this.warned.delete(k);
    const mode = this.d.mode();
    // w6803: a rescue GitHub refused is tried again by a sweep, so one is due even when no slot is stale.
    const unpushed = r?.unpushedRescues ?? [];
    const due = unpushed.filter((x) => x.due);
    for (const b of this.warnedRescues) if (!unpushed.some((x) => x.branch === b)) this.warnedRescues.delete(b);
    // w8597 (fourth review): a slot freed on the contended limits and still unused is checked again by a sweep (on only)
    const recheck = (r?.slots ?? []).some((s) => s.recheck) && mode === 'on';
    if ((!stale.length && !retiring.length && !due.length && !recheck) || mode === 'off' || this.running) return [];
    if (mode === 'warn') {
      for (const x of due.filter((x) => !this.warnedRescues.has(x.branch))) {
        this.warnedRescues.add(x.branch);
        this.d.log(`ffu slots: auto sweep failed: rescue push of ${x.branch} (${x.holder}'s work from ${x.slot}) is not settled, and warn-only (ffuSlotSweep warn) does not take it up${x.error ? `: ${x.error}` : ''}`);
      }
      const fresh = stale.filter((s) => !this.warned.has(`${s.id}:${s.holder}`));
      for (const s of fresh) {
        this.warned.add(`${s.id}:${s.holder}`);
        this.d.log(`ffu slots: auto sweep (warn-only, ffuSlotSweep warn): would free ${s.id}${s.branch ? ` on ${s.branch}` : ''}: ${s.why ?? 'stale'}`);
      }
      if (this.d.retire) {
        const now = this.d.now?.() ?? Date.now();
        const key = `${r!.max}:${retiring.map((s) => s.id).join()}`;
        if (!retiring.length || (this.retireTried?.key === key && now - this.retireTried.at < RETIRE_AGAIN_MS)) return [];
        this.retireTried = { key, at: now };
        return this.run(this.d.retire);
      }
      for (const s of retiring.filter((s) => !this.warned.has(`${s.id}:${s.holder}`))) {
        this.warned.add(`${s.id}:${s.holder}`);
        this.d.log(`ffu slots: auto sweep (warn-only, ffuSlotSweep warn): would remove ${s.id}, released and above this computer's count of ${r!.max} (w10899)`);
      }
      return [...stale, ...retiring].map((s) => s.id);
    }
    return this.run(this.d.sweep);
  }

  private async run(sweep: () => Promise<{ ok: boolean; out: string }>): Promise<string[]> {
    this.running = true;
    try {
      const { ok, out } = await sweep();
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('ffu-slot'));
      if (!ok) {
        const msg = (lines.join(' | ') || out.trim()).slice(0, 400);
        if (msg !== this.lastFail) this.d.log(`ffu slots: auto sweep failed: ${msg}`);
        this.lastFail = msg;
        // w11177: a rescue's outcome is said once, so it is not lost in a cut-short failure line.
        for (const l of lines.filter((l) => /^ffu-slot: rescue (?:push failed|left out)/.test(l) && !msg.includes(l))) this.d.log(`ffu slots: auto sweep: ${l.replace(/^ffu-slot:\s*/, '')}`);
        return [];
      }
      this.lastFail = '';
      // w6803: a rescue push that failed is a failure line (the health and review checks read "auto sweep failed").
      for (const l of lines) {
        const kept = /^ffu-slot: not retired yet (slot\d+): (.*)$/.exec(l);
        if (kept) {
          if (this.keptWhy.get(kept[1]!) === kept[2]) continue;
          this.keptWhy.set(kept[1]!, kept[2]!);
        }
        const failed = /^ffu-slot: rescue push failed: /.exec(l);
        this.d.log(failed ? `ffu slots: auto sweep failed: rescue push of ${l.slice(failed[0].length)}` : `ffu slots: auto sweep: ${l.replace(/^ffu-slot:\s*/, '')}`);
      }
      return [...new Set(lines.flatMap((l) => /^ffu-slot: (?:freed|retired) (slot\d+):/.exec(l)?.[1] ?? []))];
    } catch (e) {
      this.d.log(`ffu slots: auto sweep failed: ${(e as Error).message}`);
      return [];
    } finally {
      this.running = false;
    }
  }
}
