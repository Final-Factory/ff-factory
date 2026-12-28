// CI runners take jobs only while their machine has room (w3305; Ben, 2026-11-06: "Keep LothDesktop's runners, but have
// them take ffu jobs only while the machine is under about 70% load"). Turned off for every machine by w7010 (lothsahn,
// 2026-11-29: "Get rid of that rule. They should only be paused when the exclusive lock is held."): on 2026-11-29 the gate
// held LothDesktop's ffu-lothdesktop-1 suspended about 9.2 h and -2 about 6.7 h of the day's first 16.6 h (daemon log),
// GitHub showed both offline, and CI-first (machine/ciFirstWin.ts, w6110) now gives a running job the machine's CPU over
// agents' tools. LOAD_GATES is empty, so a runner is paused only by the exclusive bench turn (machine/benchRunners.ts)
// or a person's hold (w5916, below) or pause (w9235); the CPU code stays for a machine a person gates again by name.
//
// How a gate works where one is set: a job is offered to a runner only while its listener polls GitHub, so a listener that
// does not run takes no job and the job goes to another runner with the label. So while the machine's CPU stays high the daemon suspends
// every idle, settled listener of a gated runner (NtSuspendProcess on Windows, SIGSTOP elsewhere), and resumes it once
// the CPU has stayed low for a while: two thresholds and two windows, so it does not flap. It reuses the exclusive turn's
// checks (machine/benchRunners.ts, w3112, w3195): a listener with a worker (a job) is never touched and is suspended
// only after its job ends; a listener whose own log says it is taking a job, or has not been idle for SETTLE_MS, waits;
// and one whose log moved on to a job between the look and the suspend is resumed at once. Nothing is ended, and nothing
// on GitHub (labels, registration) changes. What is suspended is kept in <root>/tmp-daemon/ci-load-gate.json (w8348), so a daemon
// restarted while they are suspended resumes them.
import os from 'node:os';
import { daemonStateFile, readDaemonState, writeDaemonState, writeDaemonStateLater } from './daemonState.ts';
import { holdsJob, listenerLog, runnerCensus, type ListenerLog, type RunnerCensus } from './benchRunners.ts';
import { startedText } from './hostGuard.ts';
import type { Proc } from './unity.ts';
import type { RunnerHoldReport } from '../shared/runnerHold.ts';
import type { LogFollow } from './runnerDrain.ts';

export interface LoadGateSettings {
  /** Suspend once the mean CPU over pauseOverMs is at or over this (percent, all cores). */
  pauseAtPct: number;
  /** Resume once the mean CPU over resumeOverMs is under this. */
  resumeBelowPct: number;
  pauseOverMs: number;
  resumeOverMs: number;
  /** The runners gated: their root folder's last part matches. */
  runners: RegExp;
}

/**
 * The gate LothDesktop had from w3305 to w7010, kept as the settings a gate would take: Ben's "about 70%"; a pause needs
 * a minute's mean over it (a compile spike of a few seconds is not load), a resume two minutes under 55%. No machine uses it.
 */
export const LOTHDESKTOP_GATE: LoadGateSettings = { pauseAtPct: 70, resumeBelowPct: 55, pauseOverMs: 60_000, resumeOverMs: 120_000, runners: /^ffu-/i };

/**
 * The machines whose runners are gated, by daemon id: none (w7010, lothsahn, 2026-11-29: "Get rid of that rule. They
 * should only be paused when the exclusive lock is held."). No gate set for a machine: the daemon resumes every listener
 * a gate left suspended (its ci-load-gate.json), at its first look after the deploy. w3305's history: on 2026-11-06 an ffu
 * `test (ffu-windows)` job took a median of 9.2 min on LothDesktop against 4.5 min on BEAST, and the gate was on from
 * 2026-11-07 to 2026-11-29.
 */
export const LOAD_GATES: Record<string, LoadGateSettings> = {};

/**
 * w10285: memory admission gate for shared low-RAM CI hosts (e.g. biscuit, 26.5 GB RAM + 8 GB swap).
 * Suspends idle runner listeners while available RAM or swap free is below the CI job's headroom (never touches a
 * running CI job, never changes runner count), and resumes them automatically once memory recovers.
 */
export interface MemGateSettings {
  /** Suspend idle runners when available RAM falls below this (GB). */
  pauseBelowAvailGB: number;
  /** Resume idle runners once available RAM reaches at least this (GB). */
  resumeAtAvailGB: number;
  /** Suspend idle runners when swap free (with SwapTotal > 0) falls below this (GB). */
  pauseBelowSwapGB: number;
  /** Resume idle runners once swap free reaches at least this (GB). */
  resumeAtSwapGB: number;
  /** The runners gated: their root folder's last part matches. */
  runners: RegExp;
}

export interface MemSnapshot {
  availGB: number;
  totalGB: number;
  swapFreeGB?: number;
  swapTotalGB?: number;
}

/** biscuit (26.5 GB RAM + 8 GB swap): pause idle ffu-* runners when free RAM < 13 GB (10 GB CI + 3 GB reserve) or swap free < 1 GB. */
export const BISCUIT_MEM_GATE: MemGateSettings = {
  pauseBelowAvailGB: 13,
  resumeAtAvailGB: 15,
  pauseBelowSwapGB: 1.0,
  resumeAtSwapGB: 1.5,
  runners: /^ffu-/i,
};

export const MEM_GATES: Record<string, MemGateSettings> = { biscuit: BISCUIT_MEM_GATE };

/**
 * w5916: a person's hold on this machine (config placement.hold, or a drain set by hold_machine), as the portal last said
 * it. While it is on, every runner but an operations runner (isOpsRunner) drains: a listener with a job keeps it and is
 * suspended once the job ends, an idle settled one at once. `confirmedAt` is the portal's last word on it: past
 * HOLD_LAPSE_MS without one (the portal gone for good) the hold lapses here, so no runner stays off for ever.
 */
export interface RunnerHold {
  why: string;
  since: string;
  confirmedAt: string;
}

export interface LoadGateState {
  /** The CPU gate (w3305) is closed. */
  closed: boolean;
  /** w10285: the memory admission gate is closed (idle runners paused while worker builds hold memory). */
  memClosed?: boolean;
  /** When the gate last closed or opened. */
  since?: string;
  /** Suspended listeners. Written before each suspend (w5916), so a daemon that dies mid-suspend still resumes it. */
  suspended: { pid: number; root: string; at: string; mustResume?: boolean; /** w8348: taken from the old <root>/tmp file, which a worker can write. */ old?: true; /** w9551: suspended because the ci_runners setting scaled its kind down. */ scaled?: true }[];
  hold?: RunnerHold;
  /** w5916: runners whose listener ended while held (a Dev Drive grow ends every process on the drive): started on the lift. */
  startOnLift?: string[];
}

/** w5916: a hold the portal has not repeated for this long lapses on the daemon (the portal re-sends it every few minutes). */
export const HOLD_LAPSE_MS = 12 * 3_600_000;
/**
 * w5916: GitHub removes a non-ephemeral self-hosted runner it has not seen connect for 14 days (changelog 2022-08-03,
 * docs "Removing self-hosted runners"), and a suspended listener does not connect. So a listener suspended this long is
 * resumed for RECONNECT_FOR_MS to reconnect (w11667: a runner the ci_runners setting keeps off too, for losing its
 * registration would be worse; it may take a job then, and is suspended again once it ends): a hold of weeks
 * never costs a runner its registration.
 */
export const RECONNECT_AFTER_MS = 7 * 24 * 3_600_000;
export const RECONNECT_FOR_MS = 10 * 60_000;
/**
 * w7060: a resume that failed (PowerShell did not start, its 60 s ran out, OpenProcess failed) keeps the listener's entry
 * and is tried again, first after RESUME_RETRY_MS, then twice as long each time up to RESUME_RETRY_MAX_MS: never at every
 * 5 s look, and only on the recorded pid while it is still that runner's listener.
 */
export const RESUME_RETRY_MS = 30_000;
export const RESUME_RETRY_MAX_MS = 10 * 60_000;

/** w9235: how often a runner that is to stop is looked at while its job runs, to stop it before its next job (one fstat each). */
export const DRAIN_LOOK_MS = 50;
/** w9235: on a paused machine whose runners are all stopped (or watched until their job ends) the process list is read this often. */
export const PAUSED_LOOK_MS = 60_000;

export interface LoadGateDeps {
  /**
   * w9235: this machine's pause (tray, schedule, activity), read at every look: it drains the runners as a hold does, for
   * as long as it lasts. It comes from the daemon's own pause.json, so it needs no portal and survives a restart.
   */
  pause?(): { why: string; since: string } | undefined;
  /** w9235: follow a runner's listener log while its job drains (machine/runnerDrain.ts). */
  follow?(root: string): LogFollow | undefined;
  /** w9235: calls `look` every DRAIN_LOOK_MS until the answer is called. Absent: nobody looks between two ticks. */
  every?(look: () => void): () => void;
  /** w9235: a drain waits on a busy runner (true) or no longer (false): Windows keeps its suspend helper ready meanwhile. */
  draining?(on: boolean): void;
  settings: LoadGateSettings | undefined;
  /** w10285: memory admission gate for idle CI runners on low-RAM shared hosts. */
  memGate?: MemGateSettings;
  /** w10285: current available RAM and swap snapshot, for memGate. */
  mem?(): MemSnapshot | undefined;
  procs(): Promise<Proc[]>;
  /** An uncached listing for the look after a suspend (procs may answer with the listing taken before it). */
  freshProcs?(): Promise<Proc[]>;
  /** The machine's CPU percent since the last call (cpuSampler). */
  cpu(): number;
  /** Suspend or resume a process; answers why it could not, nothing when done. */
  suspend(pid: number, resume: boolean): Promise<string | void>;
  diag(root: string): string | undefined;
  /** An operations runner (isOpsRunner, w3424): a hold never drains it (a deploy still lands on a held machine). */
  opsRunner?(root: string): boolean;
  /** Listener pids a timed run paused (machine/benchRunners.ts): left to it, and counted as taking no job. */
  othersPaused?(): Set<number>;
  /** Start a runner's listener again (Windows: its scheduled task or run.cmd, machine/hostGuard.ts runnerRestartScript). */
  start?(root: string): Promise<string>;
  /**
   * w9551: the ci_runners setting scaled this runner down (machine/ciRunnerScale.ts): it drains like a held one (its job
   * finishes, then its listener is suspended) and is resumed when the setting scales it up again. Never an operations runner.
   */
  scaledOff?(root: string): boolean;
  /** w9551: whether the setting scales any runner here down now (the look then suspends idle ones even with no hold). */
  scaledAny?(): boolean;
  /** w11667: whether scaledOff can be relied on yet (a restarted daemon must find the runners first). Until then nothing is resumed or started. */
  scaleReady?(): Promise<boolean>;
  /** w11667: whether this daemon holds a ci_runners plan. False (its kept file is gone or unreadable): a runner suspended as scaled down stays so until the portal's plan. */
  scalePlanned?(): boolean;
  read(): LoadGateState | undefined;
  /** Written in the order asked for. A suspend waits for the promise; it never rejects (writeLoadGateFileLater logs). */
  write(s: LoadGateState): unknown;
  log(text: string): void;
  now(): number;
}

/** A job runs on that runner: a worker under its listener, or any worker run from its folder (one whose parent link is lost). */
const busy = (c: RunnerCensus, l: RunnerCensus['listeners'][number]) => l.busy || c.workers.some((w) => w.root.toLowerCase() === l.root.toLowerCase());

/**
 * w9235: the line that says the listener's last job is done, when that is the log's last word on jobs and the job came
 * through GitHub's run service (its acknowledge is in the log). Such a job's worker reports the result itself; an older
 * kind of job the listener completes after this line, so it is left to the ordinary look.
 */
export function jobEnded(tail: string): string | undefined {
  const log = listenerLog(tail);
  if (log.state !== 'idle' || !log.line || !/: Job .* completed with result: /.test(log.line)) return undefined;
  const before = tail.slice(0, tail.lastIndexOf(log.line));
  return before.lastIndexOf("Acknowledging runner request '") > before.lastIndexOf(' completed with result: ') ? log.line : undefined;
}

const base = (root: string) => root.replace(/\/+$/, '').split('/').pop() ?? root;
const sameRoot = (a: string, b: string) => a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === b.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

export class LoadGate {
  private readonly d: LoadGateDeps;
  private st: LoadGateState;
  private ticking = false;
  private samples: { at: number; pct: number }[] = [];
  private heldSaid = new Map<number, string>();
  private report?: RunnerHoldReport;
  /** w5916: listeners resumed to reconnect to GitHub after a long suspension (pid: until when), left alone meanwhile. */
  private reconnect = new Map<number, number>();
  /** w5916: the hold was lifted (or lapsed) since the last look: what a resume then says. */
  private lifted = false;
  /** w7060: listeners whose resume failed (pid: when to try again, and the wait after that). */
  private retry = new Map<number, { at: number; wait: number }>();
  /** w9235: the runners that are to stop once their job ends, their listener's log followed (by listener pid). */
  private readonly watched = new Map<number, { root: string; log: LogFollow }>();
  private stopLooking?: () => void;
  /** w9235: the pause as the last look saw it, to tell its start and its end. */
  private wasPaused = false;
  private unpaused = false;
  /** w9235: no full look before this while nothing changed on a paused machine (PAUSED_LOOK_MS). */
  private nextLook = 0;
  /** w11667: the last look knew which runners the ci_runners setting scales down. */
  private scaleKnown = false;
  private scaleSaid = false;

  constructor(d: LoadGateDeps) {
    this.d = d;
    const s = d.read();
    const h = s?.hold;
    this.st = {
      closed: !!s?.closed,
      ...(s?.memClosed ? { memClosed: true } : {}),
      since: s?.since,
      suspended: Array.isArray(s?.suspended) ? s.suspended : [],
      ...(h && typeof h.why === 'string' && typeof h.since === 'string' && typeof h.confirmedAt === 'string' ? { hold: h } : {}),
      ...(Array.isArray(s?.startOnLift) && s.startOnLift.length ? { startOnLift: s.startOnLift.filter((r) => typeof r === 'string') } : {}),
    };
  }

  state(): LoadGateState {
    return this.st;
  }

  /** What stops this machine's runners now: the portal's hold (w5916), else the machine's own pause (w9235). */
  hold(): { why: string; since: string; pause?: true } | undefined {
    if (this.st.hold) return this.st.hold;
    const p = this.d.pause?.();
    return p ? { why: p.why.slice(0, 300), since: p.since, pause: true } : undefined;
  }

  /** w5916: the hold's effect on the runners, or undefined when no hold is on (set by each look). */
  holdReport(): RunnerHoldReport | undefined {
    return this.hold() ? this.report : undefined;
  }

  /**
   * w5916: the portal's word on this machine's hold: its reason, or undefined when there is none. Kept in the gate's file,
   * so a restarted daemon keeps the runners suspended until the portal says the hold is lifted.
   */
  async setHold(why: string | undefined): Promise<void> {
    const now = new Date(this.d.now()).toISOString();
    const was = this.st.hold;
    if (why) {
      this.st = { ...this.st, hold: { why: why.slice(0, 300), since: was?.since ?? now, confirmedAt: now } };
      if (!was) this.d.log(`ci hold: this machine is held (${why.slice(0, 200)}): each CI runner takes no new job; one running a job finishes it first (w5916)`);
      this.d.write(this.st);
    } else if (was) {
      this.st = { ...this.st, hold: undefined };
      this.lifted = true;
      this.d.log(`ci hold: the hold on this machine was lifted, or is for agents only now (w11510): ${this.hold() ? 'its CI runners stay stopped while it is paused' : 'its CI runners take jobs again'} (w5916)`);
      this.d.write(this.st);
    } else return;
    await this.tick();
  }

  /**
   * w5916: these runners' listeners ended while the hold is on (a Dev Drive grow): they are not started now, but when it
   * lifts. Answers false when no hold is on (the caller starts them itself).
   */
  deferStart(roots: string[]): boolean {
    if (!this.hold()) return false;
    const list = [...(this.st.startOnLift ?? [])];
    for (const r of roots) if (!list.some((x) => sameRoot(x, r))) list.push(r);
    this.st = { ...this.st, startOnLift: list };
    this.d.log(`ci hold: ${roots.map(base).join(', ')} ended while held: started again when the hold lifts`);
    this.d.write(this.st);
    return true;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.step();
    } catch (e) {
      this.d.log(`ci load gate: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /** The mean of the samples over the last `ms`, or undefined while fewer than `ms` of samples are held. */
  private mean(ms: number): number | undefined {
    const now = this.d.now();
    const first = this.samples[0];
    if (!first || now - first.at < ms) return undefined;
    const xs = this.samples.filter((x) => now - x.at <= ms);
    return xs.length ? xs.reduce((a, x) => a + x.pct, 0) / xs.length : undefined;
  }

  private async step() {
    // w11667: asked first, for a listener an earlier daemon left suspended is resumed below unless something wants it off
    this.scaleKnown = await this.askScale();
    const g = this.d.settings;
    const now = this.d.now();
    const h = this.st.hold;
    this.lookAtPause();
    if (h && now - Date.parse(h.confirmedAt) > HOLD_LAPSE_MS) {
      this.st = { ...this.st, hold: undefined };
      this.lifted = true;
      this.d.log(`ci hold: the portal has not repeated this machine's hold (${h.why.slice(0, 120)}) since ${h.confirmedAt}: it lapses here and the CI runners take jobs again (w5916, HOLD_LAPSE_MS)`);
      this.d.write(this.st);
    }
    let why = this.unpaused ? 'this machine was unpaused' : 'the hold on this machine was lifted';
    if (!g) {
      if (this.st.closed) {
        this.st = { ...this.st, closed: false };
        this.d.write(this.st);
      }
      if (!this.hold() && !this.lifted) why = 'no load gate is set for this machine';
    } else {
      this.samples.push({ at: now, pct: this.d.cpu() });
      // A slack past the longest window: ticks land a little over 5 s apart, so trimming at the window itself left the
      // oldest sample always under resumeOverMs old and the gate never reopened (LothDesktop, 2026-11-07 09:08..10:03Z).
      const keep = Math.max(g.pauseOverMs, g.resumeOverMs) + 30_000;
      while (this.samples.length && now - this.samples[0].at > keep) this.samples.shift();
      const hi = this.mean(g.pauseOverMs);
      const lo = this.mean(g.resumeOverMs);
      if (!this.st.closed && hi !== undefined && hi >= g.pauseAtPct) {
        this.st = { ...this.st, closed: true, since: new Date(now).toISOString() };
        this.d.log(`ci load gate: CPU ${hi.toFixed(0)}% over the last ${g.pauseOverMs / 1000} s (at or over ${g.pauseAtPct}%): this machine's idle CI runners take no job until it stays under ${g.resumeBelowPct}% for ${g.resumeOverMs / 1000} s (w3305)`);
        this.d.write(this.st);
      } else if (this.st.closed && lo !== undefined && lo < g.resumeBelowPct) {
        this.st = { ...this.st, closed: false, since: new Date(now).toISOString() };
        this.d.write(this.st);
        why = `CPU ${lo.toFixed(0)}% over the last ${g.resumeOverMs / 1000} s (under ${g.resumeBelowPct}%)`;
      }
    }
    const mg = this.d.memGate;
    if (!mg) {
      if (this.st.memClosed) {
        this.st = { ...this.st, memClosed: false };
        this.d.write(this.st);
      }
    } else {
      const m = this.d.mem?.();
      if (m) {
        const swapLow = !!(m.swapTotalGB && m.swapTotalGB > 0 && m.swapFreeGB !== undefined && m.swapFreeGB < mg.pauseBelowSwapGB);
        const swapOk = !m.swapTotalGB || m.swapFreeGB === undefined || m.swapFreeGB >= mg.resumeAtSwapGB;
        if (!this.st.memClosed && (m.availGB < mg.pauseBelowAvailGB || swapLow)) {
          this.st = { ...this.st, memClosed: true, since: new Date(now).toISOString() };
          const swapNote = m.swapTotalGB ? `, swap ${m.swapFreeGB?.toFixed(1) ?? '?'} of ${m.swapTotalGB.toFixed(1)} GB free` : '';
          this.d.log(`ci mem gate: ${m.availGB.toFixed(1)} of ${m.totalGB.toFixed(1)} GB RAM available${swapNote}: idle CI runners wait until >= ${mg.resumeAtAvailGB} GB RAM and >= ${mg.resumeAtSwapGB} GB swap free (w10285)`);
          this.d.write(this.st);
        } else if (this.st.memClosed && m.availGB >= mg.resumeAtAvailGB && swapOk) {
          this.st = { ...this.st, memClosed: false, since: new Date(now).toISOString() };
          this.d.write(this.st);
          why = `memory recovered (${m.availGB.toFixed(1)} GB available${m.swapTotalGB && m.swapFreeGB !== undefined ? `, swap ${m.swapFreeGB.toFixed(1)} GB free` : ''})`;
        }
      }
    }
    const held = !!this.hold();
    const cpuClosed = !!g && this.st.closed;
    const memClosed = !!mg && !!this.st.memClosed;
    const scaled = (root: string) => !!this.d.scaledOff?.(root) && !this.d.opsRunner?.(root);
    // The hold drains every runner but an operations runner; the CPU/mem gates only their own (w3305, w10285); the ci_runners setting the
    // runners it scaled down (w9551).
    const wants = (root: string) => (held && !this.d.opsRunner?.(root)) || (cpuClosed && !!g && g.runners.test(base(root))) || (memClosed && !!mg && mg.runners.test(base(root))) || scaled(root);
    // w7060: mustResume is a listener that took a job as it was suspended and whose resume failed: resumed whatever the gate says.
    // w8348: an entry from the old <root>/tmp file (old) is resumed whatever the gate says, and suspended again by this look if
    // the gate or a hold wants it: a forged one never stands for a listener that is in fact running (review of w8348)
    // w11667: nothing else is resumed before it is known which runners are scaled down, nor one the lost plan scaled down
    const planLost = this.d.scalePlanned?.() === false;
    const off = this.st.suspended.filter((p) => p.mustResume || (this.scaleKnown && (p.old || (!wants(p.root) && !(p.scaled && planLost)))));
    const stale = this.st.suspended.filter((p) => now - Date.parse(p.at) > RECONNECT_AFTER_MS);
    if (this.hold()?.pause && !off.length && !stale.length && !this.reconnect.size && now < this.nextLook) return;
    if (off.length) await this.resume(off, why);
    if (this.scaleKnown) {
      this.lifted = false;
      this.unpaused = false;
    }
    if (stale.length) {
      for (const p of stale) this.reconnect.set(p.pid, now + RECONNECT_FOR_MS);
      await this.resume(stale, `suspended over ${RECONNECT_AFTER_MS / 86_400_000} days: it reconnects to GitHub for ${RECONNECT_FOR_MS / 60_000} minutes, so GitHub never removes it (14 days offline; w5916)`);
    }
    for (const [pid, until] of this.reconnect) if (until <= now) this.reconnect.delete(pid);
    if (!held && this.scaleKnown && this.st.startOnLift?.length) await this.startLifted();
    if (held || cpuClosed || memClosed || this.d.scaledAny?.()) await this.suspendIdle(wants, scaled);
    else {
      this.report = undefined;
      this.watch([]);
    }
  }

  private async askScale(): Promise<boolean> {
    try {
      const known = (await this.d.scaleReady?.()) ?? true;
      if (known) this.scaleSaid = false;
      return known;
    } catch (e) {
      if (!this.scaleSaid) this.d.log(`ci load gate: which CI runners are scaled down is not known yet (${(e as Error).message}): no suspended runner is resumed until it is (w11667)`);
      this.scaleSaid = true;
      return false;
    }
  }

  /**
   * w11667: a timed run that paused this listener has ended (machine/benchRunners.ts). One that a hold, a pause or the
   * ci_runners setting keeps off (or may: not known yet) is not continued: it becomes this gate's, suspended as it is, and
   * is resumed when that ends. Answers whether the gate took it.
   */
  takeOver(pid: number, root: string): boolean {
    if (this.d.opsRunner?.(root) || (this.scaleKnown && !this.drains(root))) return false;
    if (!this.st.suspended.some((p) => p.pid === pid)) {
      const scaled = !this.hold() && !!this.d.scaledOff?.(root);
      this.st.suspended.push({ pid, root, at: new Date(this.d.now()).toISOString(), ...(scaled ? { scaled: true as const } : {}) });
      this.d.write(this.st);
    }
    return true;
  }

  /** w9235: say when a pause starts and ends, and look at once then. */
  private lookAtPause() {
    const p = this.d.pause?.();
    if (!!p === this.wasPaused) return;
    this.wasPaused = !!p;
    this.nextLook = 0;
    if (p) this.d.log(`ci pause: this machine is paused (${p.why.slice(0, 200)}): each CI runner takes no new job until it is unpaused; one running a job finishes it first (w9235)`);
    else {
      this.lifted = true;
      this.unpaused = true;
      this.d.log(`ci pause: this machine was unpaused: ${this.st.hold ? 'its CI runners stay stopped by the hold on it' : 'its CI runners take jobs again'} (w9235)`);
    }
  }

  /** w9235: watch exactly these busy runners until their job ends. Answers the roots that can be watched. */
  private watch(list: { pid: number; root: string }[]): Set<string> {
    for (const [pid, w] of this.watched)
      if (!list.some((l) => l.pid === pid && l.root === w.root)) {
        w.log.close();
        this.watched.delete(pid);
      }
    for (const l of list) {
      if (this.watched.has(l.pid)) continue;
      const log = this.d.every && this.d.follow?.(l.root);
      if (log) this.watched.set(l.pid, { root: l.root, log });
    }
    if (this.watched.size && !this.stopLooking) {
      this.d.draining?.(true);
      this.stopLooking = this.d.every!(() => void this.lookAtEnds());
    } else if (!this.watched.size && this.stopLooking) {
      this.stopLooking();
      this.stopLooking = undefined;
      this.d.draining?.(false);
    }
    return new Set([...this.watched.values()].map((w) => w.root));
  }

  /** Stop watching (the daemon stops). What is suspended stays so, and the next daemon takes it up from the state file. */
  stop() {
    this.watch([]);
  }

  /** w9235: whether this runner is to take no further job now: a hold, a pause, or the ci_runners setting. */
  private drains(root: string): boolean {
    return !this.d.opsRunner?.(root) && (!!this.hold() || !!this.d.scaledOff?.(root));
  }

  /**
   * w9235: one look at the watched runners. One whose log says its job is done is suspended at once: its worker has ended,
   * and nothing of the job is left for the listener (only for a job GitHub's run service handed over, which the worker
   * itself completes: jobEnded). If its log then shows a next job after all, it is resumed at once, runs that job, and is
   * watched until it ends.
   */
  async lookAtEnds(): Promise<void> {
    await Promise.all(
      [...this.watched].map(async ([pid, w]) => {
        const tail = w.log.grown();
        if (tail === undefined || !this.drains(w.root) || this.st.suspended.some((p) => p.pid === pid) || this.d.othersPaused?.().has(pid)) return;
        const ended = jobEnded(tail);
        if (!ended) {
          if (listenerLog(tail).state === 'idle') this.nextLook = 0;
          return;
        }
        const scaled = !this.hold();
        this.st.suspended.push({ pid, root: w.root, at: new Date(this.d.now()).toISOString(), ...(scaled ? { scaled: true as const } : {}) });
        await this.d.write(this.st); // on disk before the suspend, as in suspendIdle
        const err = await this.d.suspend(pid, false);
        this.nextLook = 0;
        if (err) {
          this.st.suspended = this.st.suspended.filter((p) => p.pid !== pid);
          this.d.write(this.st);
          this.d.log(`ci drain: runner ${w.root} (listener pid ${pid}) could not be suspended as its job ended: ${err}`);
          return;
        }
        const after = listenerLog(w.log.tail());
        const lifted = !this.st.suspended.some((p) => p.pid === pid);
        if (!lifted && after.state === 'idle' && after.line === ended) {
          this.d.log(`ci drain: runner ${w.root} (listener pid ${pid}) suspended as its job ended: it takes no further CI job until ${scaled ? 'the ci_runners setting scales its kind up' : this.st.hold ? 'the hold is lifted' : 'this machine is unpaused'} (w9235)`);
          return;
        }
        await this.undo(pid, w.root, lifted ? 'was to run again as it was suspended' : 'took its next job as it was suspended');
      }),
    );
  }

  /** Resume a listener that should not have been suspended; one that cannot be is kept and tried again (w7060). */
  private async undo(pid: number, root: string, what: string): Promise<void> {
    const err = await this.d.suspend(pid, true);
    const rest = this.st.suspended.filter((p) => p.pid !== pid);
    if (err) {
      const was = this.st.suspended.find((p) => p.pid === pid) ?? { pid, root, at: new Date(this.d.now()).toISOString() };
      this.st.suspended = [...rest, { ...was, mustResume: true }];
      this.retry.set(pid, { at: this.d.now() + RESUME_RETRY_MS, wait: RESUME_RETRY_MS });
      this.d.log(`ci load gate: runner ${root} (listener pid ${pid}) ${what} and could not be resumed: ${err}; tried again in ${RESUME_RETRY_MS / 1000} s (w7060)`);
    } else {
      this.st.suspended = rest;
      this.d.log(`ci load gate: runner ${root} (listener pid ${pid}) ${what}: resumed; suspended once the job ends`);
    }
    this.d.write(this.st);
  }

  /**
   * Resume these suspended listeners (each still a listener of its runner) and drop them from the list. One whose resume
   * failed stays on the list and is tried again after a growing wait (w7060); one that is gone, or whose pid is no longer
   * that runner's listener, is dropped without a call.
   */
  private async resume(list: LoadGateState['suspended'], why: string) {
    const procs = await this.d.procs();
    const listening = new Set(runnerCensus(procs).listeners.map((l) => `${l.pid} ${l.root}`));
    const keep = new Set<number>();
    let tried = false;
    for (const p of list) {
      // the pid may be another program's after a reboot: only a listener of that runner is resumed
      // w8348: an entry from the old <root>/tmp file (a worker can write it) never resumes a listener a timed run paused
      if (!listening.has(`${p.pid} ${p.root}`) || (p.old && this.d.othersPaused?.().has(p.pid))) {
        this.retry.delete(p.pid);
        continue;
      }
      const r = this.retry.get(p.pid);
      if (r && this.d.now() < r.at) {
        keep.add(p.pid);
        continue;
      }
      tried = true;
      const err = await this.d.suspend(p.pid, true);
      if (err) {
        const wait = r ? Math.min(r.wait * 2, RESUME_RETRY_MAX_MS) : RESUME_RETRY_MS;
        this.retry.set(p.pid, { at: this.d.now() + wait, wait });
        keep.add(p.pid);
        this.d.log(`ci load gate: ${why}: runner ${p.root} (listener pid ${p.pid}) could not be resumed: ${err}; it stays on the list and is tried again in ${wait / 1000} s (w7060)`);
        continue;
      }
      this.retry.delete(p.pid);
      this.d.log(`ci load gate: ${why}: runner ${p.root} (listener pid ${p.pid}) resumed: it takes CI jobs again${r ? ' (after a failed resume, w7060)' : ''}`);
    }
    const gone = new Set(list.filter((p) => !keep.has(p.pid)).map((p) => p.pid));
    // a look that only waits out a retry changes nothing: no write, and the said-once notes stay said
    if (!gone.size && !tried) return;
    this.st = { ...this.st, suspended: this.st.suspended.filter((p) => !gone.has(p.pid)) };
    this.heldSaid.clear();
    this.d.write(this.st);
  }

  /** w5916: start each runner that ended while held and has no listener now; one that cannot start is tried at the next look. */
  private async startLifted() {
    const up = runnerCensus(await this.d.procs()).listeners;
    const left: string[] = [];
    for (const root of this.st.startOnLift ?? []) {
      if (up.some((l) => sameRoot(l.root, root))) {
        this.d.log(`ci hold: runner ${root} is up again`);
        continue;
      }
      if (!this.d.start) {
        this.d.log(`ci hold: runner ${root} ended while held and this daemon cannot start a runner here: start it by its own service`);
        continue;
      }
      try {
        this.d.log(`ci hold: runner ${root}: ${startedText(await this.d.start(root), 'started again after the hold')}`);
      } catch (e) {
        left.push(root);
        this.d.log(`ci hold: runner ${root} could not be started again: ${(e as Error).message.slice(0, 200)}; tried again at the next look`);
      }
    }
    this.st = { ...this.st, ...(left.length ? { startOnLift: left } : { startOnLift: undefined }) };
    this.d.write(this.st);
  }

  private async suspendIdle(wants: (root: string) => boolean, scaled: (root: string) => boolean = () => false) {
    let c = runnerCensus(await this.d.procs());
    const live = new Set(c.listeners.map((l) => `${l.pid} ${l.root}`));
    const kept = this.st.suspended.filter((p) => live.has(`${p.pid} ${p.root}`));
    let changed = kept.length !== this.st.suspended.length;
    for (const pid of this.retry.keys()) if (!kept.some((p) => p.pid === pid)) this.retry.delete(pid);
    this.st.suspended = kept;
    const done = new Set(kept.map((p) => p.pid));
    const others = this.d.othersPaused?.() ?? new Set<number>();
    const stopped: (RunnerCensus['listeners'][number] & { log: ListenerLog })[] = [];
    const waits: string[] = [];
    const heldBy = this.hold();
    const hold = heldBy ? (root: string) => !this.d.opsRunner?.(root) : () => false;
    const at = () => new Date(this.d.now()).toISOString();
    const drop = (pid: number) => {
      this.st.suspended = this.st.suspended.filter((p) => p.pid !== pid);
      this.d.write(this.st);
    };
    // w9235: busy runners to stop at their job's end, and whether a runner needs the next look sooner than a paused machine's
    const running: { pid: number; root: string }[] = [];
    let soon = false;
    for (const l of c.listeners) {
      if (done.has(l.pid) || others.has(l.pid) || !wants(l.root) || this.st.suspended.some((p) => p.pid === l.pid)) continue;
      if (this.reconnect.has(l.pid)) {
        if (hold(l.root)) waits.push(l.root);
        continue;
      }
      if (busy(c, l)) {
        if (hold(l.root)) waits.push(l.root);
        if (hold(l.root) || scaled(l.root)) running.push({ pid: l.pid, root: l.root });
        continue;
      }
      const log = listenerLog(this.d.diag(l.root));
      const why = holdsJob(log, this.d.now());
      if (why) {
        soon = true;
        if (hold(l.root)) waits.push(l.root);
        // handed a job, its worker not up yet: watched already, for a short job ends between two looks
        if (log.state === 'job' && (hold(l.root) || scaled(l.root))) running.push({ pid: l.pid, root: l.root });
        if (this.heldSaid.get(l.pid) !== why) this.d.log(`ci load gate: runner ${l.root} (listener pid ${l.pid}) not suspended yet: ${why}`);
        this.heldSaid.set(l.pid, why);
        continue;
      }
      this.heldSaid.delete(l.pid);
      // w5916: written first, so a daemon that dies between the suspend and the write still resumes it on the lift
      // (resuming a listener that was never suspended does nothing).
      this.st.suspended.push({ pid: l.pid, root: l.root, at: at(), ...(scaled(l.root) ? { scaled: true as const } : {}) });
      await this.d.write(this.st);
      const err = await this.d.suspend(l.pid, false);
      if (err) {
        drop(l.pid);
        if (hold(l.root)) waits.push(l.root);
        if (this.heldSaid.get(l.pid) !== err) this.d.log(`ci load gate: runner ${l.root} (listener pid ${l.pid}) could not be suspended: ${err}`);
        this.heldSaid.set(l.pid, err);
        continue;
      }
      stopped.push({ ...l, log });
    }
    if (stopped.length) {
      // A listener that took a job in the instant it was suspended would hold that job unrenewed: resume it.
      c = runnerCensus(await (this.d.freshProcs ?? this.d.procs)());
      for (const l of stopped) {
        const after = listenerLog(this.d.diag(l.root));
        const seen = c.listeners.find((x) => x.pid === l.pid);
        if (!seen || busy(c, seen) || after.state !== 'idle' || after.line !== l.log.line) {
          if (hold(l.root)) waits.push(l.root);
          soon = true;
          await this.undo(l.pid, l.root, 'took a job as it was suspended');
          continue;
        }
        this.d.log(
          hold(l.root)
            ? `ci hold: runner ${l.root} (listener pid ${l.pid}) suspended: it takes no CI job until ${heldBy?.pause ? 'this machine is unpaused' : 'the hold on this machine is lifted'}`
            : scaled(l.root)
              ? `ci runners: runner ${l.root} (listener pid ${l.pid}) suspended: the ci_runners setting scaled its kind down; it takes no CI job until scaled up again (w9551)`
              : `ci load gate: runner ${l.root} (listener pid ${l.pid}) suspended: it takes no CI job while this machine is loaded`,
        );
        changed = true;
      }
    }
    if (changed) this.d.write(this.st);
    const seenAll = this.watch(running);
    if (running.some((l) => !seenAll.has(l.root))) soon = true;
    this.nextLook = soon ? 0 : this.d.now() + PAUSED_LOOK_MS;
    if (heldBy) {
      const mine = new Set(this.st.suspended.map((p) => p.pid));
      const stoppedRoots = c.listeners.filter((l) => hold(l.root) && (mine.has(l.pid) || others.has(l.pid))).map((l) => base(l.root));
      this.report = { why: heldBy.why, since: heldBy.since, ...(heldBy.pause ? { pause: true as const } : {}), stopped: [...new Set(stoppedRoots)].sort(), busy: [...new Set(waits.map(base))].sort(), startOnLift: (this.st.startOnLift ?? []).map(base) };
    } else this.report = undefined;
  }
}

/** The machine's CPU percent, all cores, since the previous call (the first call: since boot). */
export function cpuSampler(cpus: () => os.CpuInfo[] = os.cpus): () => number {
  const snap = () => cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + c.times.idle + c.times.user + c.times.sys + c.times.irq + c.times.nice }), { idle: 0, all: 0 });
  let last = snap();
  return () => {
    const b = snap();
    const all = b.all - last.all;
    const pct = all > 0 ? 100 * (1 - (b.idle - last.idle) / all) : 0;
    last = b;
    return Math.max(0, Math.min(100, pct));
  };
}

/**
 * The PowerShell type that suspends and resumes: [FFSuspend]::Run(pid, resume), '' when done. Windows counts suspends, so a
 * resume is given three times (w9235: a suspend whose answer was lost is given again); a running thread ignores the extra ones.
 */
export const WIN_SUSPEND_TYPE = [
  `Add-Type -TypeDefinition @'`,
  `using System; using System.Runtime.InteropServices;`,
  `public static class FFSuspend {`,
  `  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, int p);`,
  `  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);`,
  `  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr h);`,
  `  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr h);`,
  `  public static string Run(int pid, bool resume) {`,
  `    IntPtr h = OpenProcess(0x0800, false, pid);`,
  `    if (h == IntPtr.Zero) return "OpenProcess failed: error " + Marshal.GetLastWin32Error();`,
  `    try { int s = resume ? NtResumeProcess(h) : NtSuspendProcess(h); if (resume) { NtResumeProcess(h); NtResumeProcess(h); } return s == 0 ? "" : "NTSTATUS 0x" + s.ToString("X8"); }`,
  `    finally { CloseHandle(h); }`,
  `  }`,
  `}`,
  `'@`,
].join('\n');

/** NtSuspendProcess / NtResumeProcess of one process of this user's (no admin, no window), as a PowerShell script. */
export function winSuspendScript(pid: number, resume: boolean): string {
  if (!Number.isInteger(pid) || pid <= 4) throw new Error(`pid ${pid} is not a process to suspend`);
  return [WIN_SUSPEND_TYPE, `[Console]::Out.Write([FFSuspend]::Run(${pid}, $${resume ? 'true' : 'false'}))`].join('\n');
}

/** w8348: the state file's name, in the daemon's own temp folder (machine/daemonState.ts). */
export const LOAD_GATE_STATE = 'ci-load-gate.json';

/** w8348: in <worker root>/tmp-daemon, which no worker writes; it was <worker root>/tmp, which a worker can write. */
export const loadGateFile = (root: string) => daemonStateFile(root, LOAD_GATE_STATE);

/**
 * The gate's kept state. w8348: read once from <worker root>/tmp when tmp-daemon has none (machine/daemonState.ts); a worker
 * may have written that file, so of it only the suspended listeners are taken (an `at` that parses and is not in the
 * future), each marked old; the gate starts open (a forged `closed` would drain the gated runners): the first look resumes it, only while its pid is that runner's listener and no timed
 * run paused it, and suspends it again if the gate or a hold wants it. Its hold is not
 * taken (the portal repeats its word within minutes) and its startOnLift is not (start() runs a runner folder's run.cmd: a
 * forged folder would be run as the daemon); each dropped runner is named in the log, to start by its own service.
 */
export function readLoadGateFile(root: string, log: (t: string) => void = () => undefined): LoadGateState | undefined {
  try {
    const { text, old } = readDaemonState(root, LOAD_GATE_STATE, log);
    if (text === undefined) return undefined;
    const s = JSON.parse(text) as LoadGateState;
    if (!old) return s;
    const suspended = (Array.isArray(s?.suspended) ? s.suspended : [])
      .filter((p) => Number.isInteger(p?.pid) && p.pid > 0 && typeof p?.root === 'string' && typeof p?.at === 'string' && Date.parse(p.at) <= Date.now())
      .map((p) => ({ pid: p.pid, root: p.root, at: p.at, ...(p.mustResume === true ? { mustResume: true } : {}), old: true as const }));
    const lift = Array.isArray(s?.startOnLift) ? s.startOnLift.filter((r) => typeof r === 'string') : [];
    if (lift.length) log(`ci load gate: the old <root>/tmp/${LOAD_GATE_STATE} named ${lift.length} runner(s) to start when the hold lifts (${lift.join(', ').slice(0, 300)}): not taken from a file a worker can write; start each by its own service if it is down (w8348)`);
    const out: LoadGateState = { closed: false, suspended }; // the gate closes again by itself under load
    writeLoadGateFile(root, out, log);
    return out;
  } catch {
    return undefined;
  }
}

export function writeLoadGateFile(root: string, s: LoadGateState, log: (t: string) => void = () => undefined) {
  const file = loadGateFile(root);
  try {
    // w8340: never through a link planted in the folder; w8348: in tmp-daemon (machine/daemonState.ts writeDaemonState)
    writeDaemonState(root, LOAD_GATE_STATE, JSON.stringify(s));
  } catch (e) {
    log(`ci load gate: could not write ${file}: ${(e as Error).message}`);
  }
}

/** writeLoadGateFile off the event loop (w11748): for the running gate. Never rejects. */
export function writeLoadGateFileLater(root: string, s: LoadGateState, log: (t: string) => void = () => undefined): Promise<void> {
  return writeDaemonStateLater(root, LOAD_GATE_STATE, JSON.stringify(s)).catch((e) => log(`ci load gate: could not write ${loadGateFile(root)}: ${(e as Error).message}`));
}
