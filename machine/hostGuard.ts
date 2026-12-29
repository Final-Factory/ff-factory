// The host guard on a machine's daemon (w466, docs/portal-on-ffbox-host.md change 4, decided as D11): BEAST's sandbox
// Dev Drive watch, its remount through the ffsb-helper-mount task with retries (at once, then 2, 5, 10 and 30 minutes),
// then that machine's editors restarted and its interrupted agents resumed; the disk guard over the volumes that hold
// the drive, and the headless-browser reaper. They ran in the portal while it lived on BEAST; when it moves to its VM
// they stay with BEAST, in its daemon. The decisions are server/hostHealth.ts's HostHealthMonitor, unchanged: this
// gives it the daemon's pool, agents and link instead of the portal's. docs/self-recovery.md, "On BEAST's daemon".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config, HostGuardConfig } from '../server/config.ts';
import { DEFAULT_CLEANUP } from '../server/config.ts';
import { DISK_RESUME_MARGIN_GB } from '../shared/blockers.ts';
import { HostHealthMonitor } from '../server/hostHealth.ts';
import type { HelperAction, HelperResult } from '../server/privileged.ts';
import { DISK_CRITICAL_GB_DEFAULT, type HostHealth, type MachineGuardSettings, type Sandbox, type SessionInfo } from '../shared/types.ts';
import { runnerCensus } from './benchRunners.ts';
import { isThere } from './goneSandboxes.ts';
import { TASK_IS_HEADLESS } from './runnerStart.ts';
import type { Proc } from './unity.ts';

export type { MachineGuardSettings };

/** A CI runner as the guard sees it; no pid: a job (Runner.Worker) whose listener is gone. */
export interface GuardRunner {
  root: string;
  busy: boolean;
  pid?: number;
}

/** What the guard does on the machine: the daemon's own effects (tests give fakes). */
export interface MachineGuardEffects {
  exists(p: string): boolean;
  /** `exists` off the event loop, for each poll's looks (w11816); left out: `exists`. */
  isThere?(p: string): Promise<boolean>;
  statfs(p: string): Promise<{ free: number; total: number } | undefined>;
  /** A file's size in bytes (the VHDX's, w1070), undefined when it cannot be read. */
  fileBytes?(p: string): number | undefined | Promise<number | undefined>;
  mem(): { free: number; total: number };
  runHelper(action: HelperAction): Promise<HelperResult>;
  reap?(maxAgeHours: number): Promise<string[]>;
  now?(): number;
  /** A JSON file (the Dev Drive's devdrive.json beside its VHDX, w1918), undefined when it cannot be read; a promise of either will do (w11816). */
  readJson?(p: string): unknown;
  /** The GitHub Actions runners running here (root: the runner's folder; busy: a job runs on it; pid: its listener), w3721. */
  runners?(): Promise<GuardRunner[]>;
  /** End an idle runner's listener for good (w11541): answers undefined once told to end, or why not when it has a job; throws on another failure. */
  stopRunner?(r: GuardRunner): Promise<string | undefined>;
  /** Start a runner's listener again (its scheduled task, else its run.cmd); answers how, or throws (w3721). */
  restartRunner?(root: string): Promise<string>;
}

/** Sessions that hold a sandbox (hostHealth.ts's BUSY plus an agent between turns, whose process still runs there). */
const HOLDS_SANDBOX = new Set(['starting', 'running', 'waiting_permission', 'idle']);
const EDITOR_HELD = new Set(['running', 'starting', 'blocked']);
/** A grow that failed is tried again after this long, not on every look. */
export const GROW_RETRY_MS = 30 * 60_000;
/** w11541: a grow a runner's new job stopped at the last moment looks again after this long, so its idle runners are not stopped and started at every look. */
export const GROW_RUNNER_RETRY_MS = 2 * 60_000;
/** w11541: how long a stopped runner listener may take to leave the process list, looked at every half second. */
export const RUNNER_GONE_LOOKS = 40;
export const RUNNER_GONE_LOOK_MS = 500;
/** w5906: a pending grow's reason is said again when what holds it changes, at most this often (logged; the portal's report less often). */
export const GROW_NOTE_LOG_MS = 2 * 60_000;
export const GROW_NOTE_REPORT_MS = 15 * 60_000;

/** What the guard sees of the daemon and asks of it. */
export interface MachineGuardPorts {
  /** The pool's sandboxes, as the host guard reads them (id, editor state). */
  sandboxes(): Sandbox[];
  /** The daemon's agents, those in sandboxes with sandboxId set to their sandbox. */
  sessions(): SessionInfo[];
  startEditor(id: string): Promise<void>;
  stopEditor(id: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  /** A system message to an agent of this machine (the resume after the drive is back). */
  tell(sessionId: string, text: string): void;
  /** To the portal: its orchestrator and a push, as the portal's own guard reports. Queued while the link is down. */
  report(title: string, body: string): void;
  changed(h: HostHealth): void;
  log(line: string): void;
  /**
   * The pool's disk guard (disk_warn_gb / disk_critical_gb, the portal's welcome) the sandbox volume is judged by (w1581,
   * lothsahn: "Let's reduce the buffer on v: drives to 25GB"): daemon.json's hostGuard.warnFreeGB, which an install
   * wrote from the pool's values and every update carried, then held a Dev Drive at a floor nobody could change.
   */
  poolFloor?(): { warnGB: number; criticalGB: number } | undefined;
  /**
   * w5906: why an agent between turns must still hold its sandbox through a grow (a timed run of its own), or undefined
   * when nothing of it would lose work. A pending check-in is not such a reason (w7656): it outlives the stop. Without
   * stopIdle every idle agent holds, as before.
   */
  idleHold?(sessionId: string): string | undefined;
  /**
   * w5906: stop an idle agent's host through the daemon's own stop op (as a pause does), so a grow need not wait for the
   * portal's idle release; it resumes at its next message as any stopped worker does. Resolves true once its host is gone.
   */
  stopIdle?(sessionId: string): Promise<boolean>;
  /** w11545: what another project's daemon on this drive has open there, or undefined once it has nothing and starts nothing until the grow is over. */
  otherHolds?(): string | undefined;
  /**
   * w5916: these runners' listeners ended in a grow while a person's hold is on (machine/loadRunners.ts): answers true when
   * the hold takes them, to start when it lifts; false (or absent) and the guard starts them again at once.
   */
  deferRunners?(roots: string[]): boolean | string;
}

/**
 * The config the host guard reads, made from the machine's settings: its sandbox root is the drive, the clean-up is
 * the daemon's own (its CleanupRunner, with the portal's machines.cleanup settings), not this guard's, and the idle
 * editor stop is its pool's (sandboxIdleStopMinutes). Exported for tests.
 */
export function machineGuardConfig(s: MachineGuardSettings, sandboxRoot: string): Config {
  const hostGuard: HostGuardConfig = {
    pollSeconds: s.pollSeconds,
    warnFreeGB: s.warnFreeGB,
    criticalFreeGB: s.criticalFreeGB,
    hysteresisGB: s.hysteresisGB,
    remountMinFreeGB: s.remountMinFreeGB,
    devDriveVhdx: s.devDriveVhdx ?? '',
    ...(s.devDriveMaxGB ? { devDriveMaxGB: s.devDriveMaxGB } : {}),
    reapBrowsersAfterHours: s.reapBrowsersAfterHours,
    reapEveryMinutes: s.reapEveryMinutes,
    cleanup: { ...DEFAULT_CLEANUP, everyMinutes: 0, softFreeGB: 0 },
  };
  return { sandboxRoot, hostDiskPaths: s.hostDiskPaths, hostGuard, limits: { minFreeRamGB: s.minFreeRamGB ?? 0 }, unity: { idleStopMinutes: 0 } } as unknown as Config;
}

const EMPTY_RUN = { removed: [], failed: [], bytes: 0 };

const flatLower = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
/** Two paths on one Windows drive letter. */
export const sameDrive = (a: string, b: string) => {
  const da = /^([a-z]):/i.exec(a)?.[1]?.toLowerCase();
  const db = /^([a-z]):/i.exec(b)?.[1]?.toLowerCase();
  return !!da && da === db;
};
const runnerName = (root: string) => flatLower(root).split('/').pop() ?? root;

/** w7269: how runnerRestartScript's answer begins when the runner already runs and it started nothing. */
export const RUNNER_ALREADY_RUNS = 'not started: its runner already runs';

/** w7269: a start's answer as a log line's verb: "started (how)", or what runnerRestartScript said when it started nothing
 * (any answer that begins "not started", as RUNNER_ALREADY_RUNS and a machine that runs no CI runner's, w8413). */
export const startedText = (how: string, verb = 'started') => (/^not started\b/.test(how) ? how : `${verb} (${how})`);

/**
 * Start a runner's listener again, as a PowerShell script (w3721): the scheduled task whose action names the runner's
 * folder, when that task opens no window (w11484, TASK_IS_HEADLESS), else its run.cmd, hidden and detached. Prints how.
 */
export function runnerRestartScript(root: string): string {
  const win = root.replace(/\//g, '\\').replace(/\\+$/, '');
  // a whitelist, not a quote check (w6163's review): PowerShell ends a single-quoted string at U+2018..U+201B as well as at '
  if (!/^[a-z]:\\[A-Za-z0-9 _.\\-]+$/i.test(win)) throw new Error(`${root} is not a runner folder to start`);
  return [
    `$root = '${win}'`,
    // w7269: never a second listener beside one that runs (it may be running a job): a Runner.Listener or Runner.Worker
    // whose program is inside the folder ends the script here, started nothing, and says so (RUNNER_ALREADY_RUNS)
    `$busy = @(Get-Process -Name Runner.Listener,Runner.Worker -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($root + '\\', [StringComparison]::OrdinalIgnoreCase) })`,
    `if ($busy.Count) { [Console]::Out.Write("${RUNNER_ALREADY_RUNS} (pid $(($busy | ForEach-Object { $_.Id }) -join ', ')), not started again (w7269)"); exit 0 }`,
    `$re = [regex]::Escape($root) + '(?![\\w.-])'`,
    `$t = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }) -join ' ') -match $re } | Select-Object -First 1`,
    // w11484: a task that opens a console window is not used while run.cmd is there to start hidden
    `$run = Test-Path -LiteralPath (Join-Path $root 'run.cmd')`,
    `if ($t -and (${TASK_IS_HEADLESS} -or -not $run)) { Start-ScheduledTask -InputObject $t; [Console]::Out.Write("scheduled task $($t.TaskName)") }`,
    `elseif ($run) { Start-Process -FilePath 'conhost.exe' -ArgumentList ('--headless cmd.exe /c "' + (Join-Path $root 'run.cmd') + '"') -WorkingDirectory $root; [Console]::Out.Write('run.cmd') }`,
    `else { [Console]::Error.Write("no scheduled task and no run.cmd for $root"); exit 3 }`,
  ].join('\n');
}

/** w11541: winStopScript's exit as stopRunner's answer: undefined (ended), why it was refused for a job, or a throw. */
export function stopAnswer(x: { code: number | null; stdout: string; stderr: string }): string | undefined {
  if (x.code === 0) return undefined;
  const job = /FFW-JOB-RUNNING:? ?([^\r\n]*)/.exec(x.stderr);
  if (job) return job[1] || 'a job runs under it';
  throw new Error((x.stderr || x.stdout || `exit ${x.code}`).trim());
}

/** The guard on this machine: tick() on a timer, blockReason() before an agent or editor starts in a sandbox. */
export class MachineGuard {
  readonly monitor: HostHealthMonitor;
  readonly settings: MachineGuardSettings;
  private timer?: NodeJS.Timeout;
  private readonly fx: MachineGuardEffects;
  private readonly ports: MachineGuardPorts;
  /** The Dev Drive's maximum being grown to (w1918): new agents and editors wait meanwhile. */
  private growing?: number;
  /** w11541: from before the first runner on the drive is stopped until the last is started again: no one else starts one. */
  private runnersTaken = false;
  /**
   * The last grow that waited or failed: said at once for each wanted size and outcome, and again (rate-limited, w5906)
   * when what holds it changes, so the line never names agents that left long ago. And when a failed one is tried again.
   */
  private growNote?: { key: string; text: string; loggedAt: number; reportedAt: number; reported: string };
  private growRetryAt = 0;
  private growReading = false;
  /** The config the monitor judges by: a grow raises its devDriveMaxGB, so the VHDX's room is the new maximum's (w1947). */
  private readonly cfg: Config;

  constructor(settings: MachineGuardSettings, sandboxRoot: string, fx: MachineGuardEffects, ports: MachineGuardPorts) {
    this.settings = settings;
    this.fx = fx;
    this.ports = ports;
    this.cfg = machineGuardConfig(settings, sandboxRoot);
    this.monitor = new HostHealthMonitor({
      cfg: this.cfg,
      statfs: (p) => fx.statfs(p),
      ...(fx.fileBytes ? { fileBytes: (p: string) => fx.fileBytes!(p) } : {}),
      exists: (p) => fx.exists(p),
      ...(fx.isThere ? { isThere: (p: string) => fx.isThere!(p) } : {}),
      mem: () => fx.mem(),
      sandboxes: () => ports.sandboxes(),
      sessions: () => ports.sessions(),
      startEditor: (id) => ports.startEditor(id),
      stopEditor: (id) => ports.stopEditor(id),
      interrupt: (id) => ports.interrupt(id),
      tell: (id, text) => ports.tell(id, text),
      report: (title, body) => ports.report(title, body),
      runHelper: (a) => fx.runHelper(a),
      // The daemon's own clean-up runs alongside (Daemon.cleaner); this guard's never does.
      cleanup: { pass: async () => EMPTY_RUN, consumers: async () => [], log: () => undefined, diskPaths: () => [] },
      ...(fx.reap ? { reap: (h: number) => fx.reap!(h) } : {}),
      changed: (h) => ports.changed(h),
      ...(ports.poolFloor
        ? {
            sandboxFloor: () => {
              const f = ports.poolFloor!();
              // w5167: and the portal's disk gate's margin, so a level lifts at the very reading that clears a disk gate
              // (diskAboveLine): with the Dev Drive install's hysteresisGB 10, lothdesktop's guard still refused new agents
              // at 24 GB free (2026-11-23 03:49Z) after the gate had resumed them at 15 + 5 GB.
              return f && f.warnGB > 0 ? { warnFreeGB: f.warnGB, criticalFreeGB: Math.min(f.criticalGB > 0 ? f.criticalGB : DISK_CRITICAL_GB_DEFAULT, f.warnGB), hysteresisGB: DISK_RESUME_MARGIN_GB } : undefined;
            },
          }
        : {}),
      ...(fx.now ? { now: () => fx.now!() } : {}),
      log: (line) => ports.log(line),
    });
  }

  /** Why a new agent or editor in a sandbox must wait (the drive is gone or growing, disk space is low), or undefined. */
  blockReason(kind: 'editor' | 'agent', o: { diskCleanup?: boolean; commit?: string; ram?: boolean } = {}): string | undefined {
    if (this.growing) return `the Dev Drive is being grown to ${this.growing} GB (detached for a minute or two, w1918); try again in a few minutes`;
    return this.monitor.blockReason(kind, o);
  }

  /** w11541: why nothing else may start the runner in this folder now (a grow has stopped it and starts it again), or undefined. */
  runnerTaken(root: string): string | undefined {
    return this.runnersTaken && sameDrive(root, this.cfg.sandboxRoot) ? 'the Dev Drive it runs from is being grown, which starts it again (w11541)' : undefined;
  }

  get health(): HostHealth {
    return this.monitor.status;
  }

  async tick(): Promise<void> {
    // While it grows the drive is detached on purpose: the helper attaches it again, so no look (and no remount) meanwhile.
    if (this.growing) return;
    await this.monitor.tick();
    await this.growIfIdle();
  }

  /** The Dev Drive's wanted maximum (devdrive.json wantGB, which an update writes from dev_drive_max_gb) above its own, or undefined. */
  async pendingGrow(): Promise<{ wantGB: number; maxGB: number } | undefined> {
    const vhdx = this.settings.devDriveVhdx;
    if (!vhdx || !this.fx.readJson) return undefined;
    const st = (await this.fx.readJson(path.join(path.dirname(vhdx), 'devdrive.json'))) as { wantGB?: unknown; maxGB?: unknown } | undefined;
    const wantGB = Number(st?.wantGB);
    const maxGB = Number(st?.maxGB) || 0;
    return Number.isInteger(wantGB) && wantGB > maxGB ? { wantGB, maxGB } : undefined;
  }

  /**
   * Grow the Dev Drive to its wanted maximum through ffsb-helper-grow (w1918, lothsahn: "having the daemon drop and recreate
   * the drive when the setting changes and there's no active workers also seems fine"): only when nothing in a sandbox
   * would lose work and the drive is there; new ones wait (blockReason) until it is back. An agent mid-turn, waiting on a
   * permission, mid-tool or with a timed run, or an editor up, holds it. An agent between turns with none of those does
   * not (w5906, lothsahn: "An agent host pid was blocking the grow"), nor does its pending check-in or blocked_on wait
   * (w7656): once nothing else holds the grow, its host is stopped through the daemon's stop op and the grow runs in the
   * same look; the check-in is the portal's and resumes it afterwards. Until then it is pending, and says
   * why, again whenever that changes. ReFS cannot shrink, so a smaller maximum is not done here: making the drive again is a
   * reinstall.
   */
  private async growIfIdle() {
    // A read that hangs is asked once, not again at every poll (w11816); a grow begun meanwhile is another look's.
    if (this.growReading) return;
    this.growReading = true;
    const p = await this.pendingGrow().finally(() => (this.growReading = false));
    if (this.growing) return;
    if (!p) return void (this.growNote = undefined);
    const now = this.fx.now?.() ?? Date.now();
    // At once for each wanted size and outcome; again when the reason changes, rate-limited (w5906: the one line named
    // slot2 and slot5 long after they had cleared).
    const say = (title: string, text: string) => {
      const key = `${title} ${p.wantGB}`;
      const n = this.growNote;
      if (n?.key !== key) {
        this.ports.log(`host guard: ${text}`);
        this.ports.report(title, text);
        this.growNote = { key, text, loggedAt: now, reportedAt: now, reported: text };
        return;
      }
      if (n.text !== text && now - n.loggedAt >= GROW_NOTE_LOG_MS) {
        this.ports.log(`host guard: ${text}`);
        Object.assign(n, { text, loggedAt: now });
      }
      if (n.reported !== text && now - n.reportedAt >= GROW_NOTE_REPORT_MS) {
        this.ports.report(title, text);
        Object.assign(n, { reported: text, reportedAt: now });
      }
    };
    const sessions = this.ports.sessions().filter((s) => s.sandboxId && HOLDS_SANDBOX.has(s.status));
    // An agent between turns that nothing of its own keeps (w5906); without the daemon's stop, every agent holds.
    const holdOf = (s: SessionInfo) => (s.status !== 'idle' ? s.status : s.activeTool ? `mid-tool, ${s.activeTool.name}` : this.ports.idleHold?.(s.id));
    const idle = this.ports.stopIdle ? sessions.filter((s) => !holdOf(s)) : [];
    const agents = sessions.filter((s) => !idle.includes(s));
    const editors = this.ports.sandboxes().filter((s) => EDITOR_HELD.has(s.unity.state));
    if (agents.length || editors.length) {
      const what = [agents.length ? `${agents.length} agent(s) (${agents.map((s) => `${s.sandboxId}: ${holdOf(s) ?? s.status}`).join(', ')})` : '', editors.length ? `${editors.length} editor(s) (${editors.map((s) => s.id).join(', ')})` : ''].filter(Boolean).join(' and ');
      return say('Dev Drive: grow pending', `the Dev Drive grows from ${p.maxGB} to ${p.wantGB} GB once no agent that would lose work and no editor is in a sandbox; ${what} there now`);
    }
    if (this.monitor.status.sandboxRoot !== 'ok' || this.monitor.looking || now < this.growRetryAt) return;
    // w3721, w11541: the grow detaches the drive (ffsb-helper.ps1 grow: Dismount-DiskImage) and ends no process itself. A CI
    // runner's listener run from it either ends there, or lives on over a file mapping that is gone and crashes later
    // (LothDesktop 2026-12-25: detached 23:12:33Z, Runner.Listener.exe c0000006 / STATUS_VOLUME_DISMOUNTED at 23:23Z and
    // 23:47Z). So it waits for a job on such a runner to end, stops every idle one, and starts each again afterwards.
    let runners: GuardRunner[];
    try {
      runners = (await this.fx.runners?.()) ?? [];
    } catch (e) {
      return say('Dev Drive: grow pending', `the Dev Drive grows from ${p.maxGB} to ${p.wantGB} GB once the CI runners on the drive can be read (${(e as Error).message.slice(0, 200)})`);
    }
    const onDrive = runners.filter((r) => sameDrive(r.root, this.cfg.sandboxRoot));
    const jobs = onDrive.filter((r) => r.busy);
    if (jobs.length) return say('Dev Drive: grow pending', `the Dev Drive grows from ${p.maxGB} to ${p.wantGB} GB once no CI job runs on a runner on the drive; ${jobs.length} runner(s) (${jobs.map((r) => runnerName(r.root)).join(', ')}) run one now`);
    const other = this.ports.otherHolds?.();
    if (other) return say('Dev Drive: grow pending', `the Dev Drive grows from ${p.maxGB} to ${p.wantGB} GB once ${other}`);
    // w5906: only now, with nothing else in the way, are the idle agents' hosts stopped; one still up waits for the next look.
    if (idle.length) {
      this.ports.log(`host guard: stopping ${idle.length} idle agent(s) (${idle.map((s) => `${s.id.slice(0, 8)} in ${s.sandboxId}`).join(', ')}) for the Dev Drive grow; each resumes at its next message`);
      const gone = await Promise.all(idle.map((s) => this.ports.stopIdle!(s.id).catch(() => false)));
      const up = idle.filter((_, i) => !gone[i]);
      if (up.length) return say('Dev Drive: grow pending', `the Dev Drive grows from ${p.maxGB} to ${p.wantGB} GB once the idle agent(s) it stopped have ended; ${up.length} (${up.map((s) => s.sandboxId).join(', ')}) still up`);
      // One that started a turn meanwhile holds it again.
      const back = this.ports.sessions().filter((s) => s.sandboxId && HOLDS_SANDBOX.has(s.status) && !idle.some((x) => x.id === s.id));
      if (back.length) return;
    }
    // Another poll's look still waits for the disk (w11816): it would find the drive gone in the middle of the grow.
    if (this.monitor.looking) return;
    this.growing = p.wantGB;
    this.runnersTaken = true;
    const stopped: string[] = [];
    try {
      const no = await this.stopRunners(onDrive, stopped);
      if (no) {
        this.growRetryAt = now + (no.job ? GROW_RUNNER_RETRY_MS : GROW_RETRY_MS);
        return say('Dev Drive: grow pending', `the Dev Drive grows from ${p.maxGB} to ${p.wantGB} GB once every CI runner on the drive is stopped; ${no.why}; looked at again in ${(this.growRetryAt - now) / 60_000} min`);
      }
      await this.grow(p, now, say);
    } finally {
      this.growing = undefined;
      try {
        if (stopped.length) await this.restartRunners(stopped);
      } finally {
        this.runnersTaken = false;
      }
    }
    await this.monitor.tick();
  }

  /**
   * w11541: stop every idle runner on the drive and see each gone, before the drive is taken away. `stopped` gets each folder
   * whose listener ended (they are started again whatever follows). Answers why the grow may not go on: one took a job since
   * the look (job), or one could not be stopped.
   */
  private async stopRunners(onDrive: GuardRunner[], stopped: string[]): Promise<{ job: boolean; why: string } | undefined> {
    if (!onDrive.length) return undefined;
    if (!this.fx.stopRunner) return { job: false, why: 'this daemon cannot stop a runner here' };
    this.ports.log(`host guard: stopping ${onDrive.length} idle CI runner(s) on the drive (${onDrive.map((r) => runnerName(r.root)).join(', ')}) for the Dev Drive grow; each is started again after it (w11541)`);
    const failed = new Map<string, string>();
    let job: string | undefined;
    for (const r of onDrive) {
      try {
        const busy = await this.fx.stopRunner(r);
        if (busy) {
          job = `${runnerName(r.root)} has a job (${busy})`;
          break;
        }
        stopped.push(r.root);
      } catch (e) {
        failed.set(flatLower(r.root), (e as Error).message.slice(0, 200));
      }
    }
    if (job) return { job: true, why: job };
    // The process list decides, not the stop's word: one that failed to be told but is gone counts as stopped, and one still
    // there (or started meanwhile) keeps the drive.
    let left: GuardRunner[] = [];
    for (let i = 0; i < RUNNER_GONE_LOOKS; i++) {
      if (i) await new Promise((r) => setTimeout(r, RUNNER_GONE_LOOK_MS));
      try {
        left = (await this.fx.runners!()).filter((r) => sameDrive(r.root, this.cfg.sandboxRoot));
      } catch (e) {
        return { job: false, why: `the runners could not be read after the stop (${(e as Error).message.slice(0, 200)})` };
      }
      // waited for only while one that was told to end is still there
      if (!left.some((l) => stopped.some((s) => flatLower(s) === flatLower(l.root)))) break;
    }
    for (const r of onDrive) if (failed.has(flatLower(r.root)) && !left.some((l) => flatLower(l.root) === flatLower(r.root))) stopped.push(r.root);
    if (!left.length) return undefined;
    return { job: left.some((l) => l.busy), why: `still running: ${left.map((l) => `${runnerName(l.root)}${failed.has(flatLower(l.root)) ? ` (${failed.get(flatLower(l.root))})` : ''}`).join(', ')}` };
  }

  /** The grow itself, with nothing of ours left on the drive. */
  private async grow(p: { wantGB: number; maxGB: number }, now: number, say: (title: string, text: string) => void) {
    this.ports.log(`host guard: growing the Dev Drive from ${p.maxGB} to ${p.wantGB} GB (ffsb-helper-grow); new agents and editors wait`);
    const r = await this.fx.runHelper('grow');
    if (r.ok) {
      this.growNote = undefined;
      this.growRetryAt = 0;
      // daemon.json still says the old maximum until the next update writes it: judge the host's room by the new one now.
      this.cfg.hostGuard.devDriveMaxGB = p.wantGB;
      // w9543: the grown volume as this daemon reads it, and the VHDX, so the requester gets a measured size, not only the helper's word.
      const detail = `${r.detail}; measured now: ${await this.volumeText()}; VHDX ${this.settings.devDriveVhdx}`;
      this.ports.log(`host guard: ${detail}`);
      this.ports.report('Dev Drive: grown', detail);
    } else {
      this.growRetryAt = now + GROW_RETRY_MS;
      say('Dev Drive: grow failed', `growing the Dev Drive from ${p.maxGB} to ${p.wantGB} GB failed (${r.detail}); tried again in ${GROW_RETRY_MS / 60_000} min`);
    }
  }

  /** "V: 280.0 GB total, 169.3 GB free": the sandbox drive's volume as statfs reads it (w9543). */
  private async volumeText(): Promise<string> {
    const s = await this.fx.statfs(this.cfg.sandboxRoot).catch(() => undefined);
    const where = /^[a-z]:/i.test(this.cfg.sandboxRoot) ? this.cfg.sandboxRoot.slice(0, 2).toUpperCase() : 'the sandbox volume';
    return s ? `${where} ${(s.total / 1024 ** 3).toFixed(1)} GB total, ${(s.free / 1024 ** 3).toFixed(1)} GB free` : `${where}: its size could not be read`;
  }

  /**
   * Start again each runner listener the grow stopped (w3721), and say what came back. Every one of them: it once skipped
   * those the process list still showed, which were the ones left on the old mount (w11541). One that already runs again is
   * refused by the start itself (RUNNER_ALREADY_RUNS).
   */
  private async restartRunners(gone: string[]) {
    // w5916: a held machine's runners stay off: the hold starts them when it lifts.
    const defer = this.ports.deferRunners?.(gone);
    // w8413: a string is why they never start here (a machine that runs no CI runner), not a hold
    if (typeof defer === 'string') {
      this.ports.log(`host guard: the grow ended ${gone.length} CI runner listener(s) on the drive (${gone.map(runnerName).join(', ')}); not started: ${defer}`);
      return;
    }
    if (defer) {
      const text = `the grow ended ${gone.length} CI runner listener(s) on the drive (${gone.map(runnerName).join(', ')}); this machine is held, so they start again when the hold lifts`;
      this.ports.log(`host guard: ${text}`);
      this.ports.report('Dev Drive: CI runners wait for the hold', text);
      return;
    }
    if (!this.fx.restartRunner) return;
    const lines: string[] = [];
    let failed = 0;
    for (const root of gone) {
      try {
        lines.push(`${runnerName(root)}: ${startedText(await this.fx.restartRunner(root), 'started again')}`);
      } catch (e) {
        failed++;
        lines.push(`${runnerName(root)}: could not start it again (${(e as Error).message.slice(0, 200)})`);
      }
    }
    const text = `the grow ended ${gone.length} CI runner listener(s) on the drive: ${lines.join('; ')}`;
    this.ports.log(`host guard: ${text}`);
    this.ports.report(failed ? 'Dev Drive: CI runners still down' : 'Dev Drive: CI runners started again', text);
  }

  start() {
    if (this.settings.pollSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.settings.pollSeconds * 1000);
    this.timer.unref?.();
    setTimeout(() => void this.tick(), 5000).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** The real effects on this machine (Windows: the privileged helpers and the reaper are Windows-only). */
export async function realGuardEffects(procs?: () => Promise<Proc[]>): Promise<MachineGuardEffects> {
  const { runHelper } = await import('../server/privileged.ts');
  const { reapBrowsers } = await import('../server/reaper.ts');
  const { run } = await import('../server/proc.ts');
  return {
    ...(procs && process.platform === 'win32'
      ? {
          runners: async () => {
            const c = runnerCensus(await procs());
            const same = (a: string, b: string) => flatLower(a) === flatLower(b);
            return [
              ...c.listeners.map((l) => ({ root: l.root, pid: l.pid, busy: l.busy || c.workers.some((w) => same(w.root, l.root)) })),
              // w11541: a job whose listener is gone still runs from the drive
              ...c.workers.filter((w) => !c.listeners.some((l) => same(l.root, w.root))).map((w) => ({ root: w.root, busy: true })),
            ];
          },
          // w7019's stop: exit code 0, so run.cmd ends too, and refused while a job runs or the listener's log says it took one
          stopRunner: async (r: GuardRunner) => {
            if (r.pid === undefined) return 'a Runner.Worker runs without its listener';
            const { winStopScript } = await import('./runnerMove.ts');
            const x = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', winStopScript(r.pid, r.root)], { timeoutMs: 60_000 });
            return stopAnswer(x);
          },
          restartRunner: async (root: string) => {
            const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', runnerRestartScript(root)], { timeoutMs: 60_000 });
            if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim());
            return r.stdout.trim() || 'started';
          },
        }
      : {}),
    exists: (p) => fs.existsSync(p),
    isThere,
    statfs: async (p) => {
      try {
        const s = await fs.promises.statfs(p);
        return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
      } catch {
        return undefined;
      }
    },
    fileBytes: async (p) => {
      try {
        return (await fs.promises.stat(p)).size;
      } catch {
        return undefined;
      }
    },
    mem: () => ({ free: os.freemem(), total: os.totalmem() }),
    // A grow detaches, expands and reattaches the drive: a few minutes on a busy disk.
    runHelper: (a) => runHelper(a, a === 'grow' ? 20 * 60_000 : undefined),
    reap: (h) => reapBrowsers(h),
    readJson: async (p) => {
      try {
        return JSON.parse((await fs.promises.readFile(p, 'utf8')).replace(/^\uFEFF/, ''));
      } catch {
        return undefined;
      }
    },
  };
}
