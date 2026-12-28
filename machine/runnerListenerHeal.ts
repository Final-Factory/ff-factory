// w9597: daemon self-healing for dead or stalled FFU CI runner listeners (Windows, macOS, Linux).
//
// Measured on BEAST on 2026-12-17: ffu-beast's Runner.Listener.exe (PID 10384) stayed alive, but its last _diag log line
// was at 15:08:56Z (the routine OAuth token renewal every ~51 minutes; the next renewal due ~15:59Z never came) and its
// only GitHub socket (20.85.130.105:443) had been half-closed since 03:30Z. GitHub saw the runner as offline while the
// portal showed it running.
//
// Measured on LothDesktop across 38+ hours of local Runner_*.log files (ffu-lothdesktop-1, ffu-lothdesktop-2):
// - Healthy idle listeners renew their OAuth token every 51.0 minutes (normal idle range 50.4–58.8 min) and actively log
//   retry warnings every ~10–60 s during a network outage.
// - Therefore, an idle unpaused listener whose latest Runner_*.log timestamp is >= STALL_LOG_MS (75 min, 1.47x the 51-min
//   renewal cadence) old AND which holds no ESTABLISHED TCP connection on remote port 443 (while at least one unpaused
//   sibling listener on the same machine does, when siblings exist) for STALL_CONFIRM_LOOKS (2) consecutive looks is stalled.
//
// Safety rules:
// - Never touch a runner executing a job (Runner.Worker present, listener.busy, or busySince(diag) defined).
// - Never touch a runner that is paused/suspended (bench turn, load gate, hold, scaled off), moving, already restarting,
//   or an operations runner (ff-ops-runner).
// - Fresh census + diag recheck immediately before any restart or start.
// - Rate-limited to LISTENER_HEALS_PER_DAY (3) restarts per runner in 24 h (persisted in <root>/tmp-daemon/), with at least
//   LISTENER_HEAL_COOLDOWN_MS (10 min) between attempts.
// - Obeys daemon.json runnerListenerHeal ("off" | "warn" | "enforce", default "warn", read at every look, following
//   machine/runnerHeal.ts). Reports per-runner health on machine status (shared/ciRunnerCounts.ts CiRunnerHealth).
import { twinRuns } from './runnerPlace.ts';
import path from 'node:path';
import type { CiRunnerHealth } from '../shared/ciRunnerCounts.ts';
import type { RunnerCensus } from './benchRunners.ts';
import { LaneLost } from '../server/checkLane.ts';
import { offLoop } from '../server/fsChecks.ts';
import { writeDaemonStateLater } from './daemonState.ts';
import { startedText } from './hostGuard.ts';
import { HEAL_WINDOW_MS, LISTENER_HEAL_WARN_TAIL, type RunnerHealMode } from './runnerHeal.ts';
import { scriptableRoot } from './runnerPriority.ts';
import { busySince } from './runnerUnits.ts';

/** 75 min: 1.47x the 51-min token renewal interval; well above the 58.8-min max healthy idle gap measured on LothDesktop. */
export const STALL_LOG_MS = 75 * 60_000;
/** Grace period after a listener is unpaused by a bench turn or hold before stall detection applies. */
export const STALL_RESUME_GRACE_MS = 5 * 60_000;
/** Consecutive looks a listener must appear stalled before acting (rules out transient long-poll reconnects). */
export const STALL_CONFIRM_LOOKS = 2;
/** Consecutive looks a registered runner must have no listener before acting (rules out normal self-update/relaunch gaps). */
export const DEAD_CONFIRM_LOOKS = 2;
/** At most this many listener self-heal restarts per runner in HEAL_WINDOW_MS (24 h). */
export const LISTENER_HEALS_PER_DAY = 3;
/** Minimum time between listener self-heal attempts on one runner. */
export const LISTENER_HEAL_COOLDOWN_MS = 10 * 60_000;
/** How often Windows scheduled task restart-on-exit settings are checked. */
export const TASK_RESTART_CHECK_MS = 60 * 60_000;
/** State file kept in <root>/tmp-daemon/ so 24 h rate limits survive daemon restarts. */
export const LISTENER_HEAL_STATE_FILE = 'runner-listener-heal.json';

const DIAG_TS = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)Z [A-Z]+ +\w+\] /;

const normRoot = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
const rootKey = (p: string, platform: NodeJS.Platform) => (platform === 'win32' ? normRoot(p).toLowerCase() : normRoot(p));

/**
 * The UTC timestamp (ms) of the newest timestamped line in a Runner_*.log tail, or undefined when unreadable or empty.
 * Healthy idle listeners log token renewals every ~51 min and network retries every ~10–60 s; a stalled listener stops
 * logging altogether.
 */
export function lastLogTimestamp(tail: string | undefined): number | undefined {
  if (!tail) return undefined;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = DIAG_TS.exec(lines[i].trimEnd());
    if (m) {
      const ts = Date.parse(`${m[1].replace(' ', 'T')}Z`);
      if (Number.isFinite(ts)) return ts;
    }
  }
  return undefined;
}

/** Parse Windows `netstat -ano` output for PIDs with an ESTABLISHED TCP connection to remote port 443 (IPv4 or IPv6). */
export function parseWinNetstatHttps(out: string): Set<number> {
  const pids = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S+\s+\S+:443\s+ESTABLISHED\s+(\d+)\s*$/i.exec(line);
    if (m) pids.add(Number(m[1]));
  }
  return pids;
}

/** Parse Linux `ss -Htnp state established` output for PIDs with a remote port 443 connection. */
export function parseLinuxSsHttps(out: string): Set<number> {
  const pids = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // Format: Recv-Q Send-Q LocalAddress:Port PeerAddress:Port [users:(("...",pid=123,fd=4))]
    if (parts.length < 5) continue;
    if (!/:443$/.test(parts[3])) continue;
    for (const m of line.matchAll(/\bpid=(\d+)\b/g)) pids.add(Number(m[1]));
  }
  return pids;
}

/** Parse macOS `lsof -nP -iTCP:443 -sTCP:ESTABLISHED -a -p <pids> -Fp` output for PIDs with an ESTABLISHED :443 socket. */
export function parseDarwinLsofHttps(out: string): Set<number> {
  const pids = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const m = /^p(\d+)$/.exec(line.trim());
    if (m) pids.add(Number(m[1]));
  }
  return pids;
}

/**
 * Query PIDs holding an ESTABLISHED TCP connection to remote port 443 on this OS.
 * Returns undefined when the OS tool fails so callers fail safe (never falsely treat unknown socket state as stalled).
 */
export async function establishedHttpsPids(
  platform: NodeJS.Platform,
  listenerPids: readonly number[],
  exec: (cmd: string, args: string[]) => Promise<string>,
): Promise<Set<number> | undefined> {
  if (!listenerPids.length) return new Set();
  try {
    if (platform === 'win32') {
      const out = await exec('netstat.exe', ['-ano']);
      return parseWinNetstatHttps(out);
    }
    if (platform === 'linux') {
      const out = await exec('ss', ['-Htnp', 'state', 'established']);
      return parseLinuxSsHttps(out);
    }
    if (platform === 'darwin') {
      const pidList = listenerPids.filter((p) => Number.isInteger(p) && p > 0).join(',');
      if (!pidList) return new Set();
      // lsof exits 1 when no matching open files exist; treat that as an empty set unless exec rejects with ENOENT/timeout
      try {
        const out = await exec('lsof', ['-nP', '-iTCP:443', '-sTCP:ESTABLISHED', '-a', '-p', pidList, '-Fp']);
        return parseDarwinLsofHttps(out);
      } catch (e) {
        const msg = (e as Error).message ?? '';
        // lsof returns exit code 1 with empty stderr when no matching sockets exist
        if (/\bexit(?:ed)?(?: with)?(?: code)? 1\b/i.test(msg) && !/ENOENT|not found|timed out/i.test(msg)) return new Set();
        return undefined;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export interface TaskRestartRow {
  root: string;
  task?: string;
  restartCount?: number;
  updated?: boolean;
  error?: string;
}

/**
 * PowerShell script that inspects (and with fix=true, updates) Windows scheduled tasks for FFU runner folders so they
 * restart on non-zero exit (RestartCount=999, RestartInterval=PT1M, MultipleInstances=IgnoreNew). Same safe pattern as
 * machine/runnerPriority.ts runnerTaskScript.
 */
export function winTaskRestartScript(roots: string[], fix: boolean): string {
  const wins = roots.map((r) => r.replace(/\//g, '\\').replace(/\\+$/, ''));
  for (const w of wins) if (!scriptableRoot(w)) throw new Error(`${w} is not a runner folder`);
  return [
    `$fix = $${fix ? 'true' : 'false'}`,
    `$all = @(Get-ScheduledTask -ErrorAction SilentlyContinue -ErrorVariable listErr)`,
    `$roots = @(${wins.map((w) => `'${w}'`).join(', ')})`,
    `$out = foreach ($r in $roots) {`,
    `  $re = [regex]::Escape($r) + '(?=[\\\\\\s"''&]|$)'`,
    `  $t = $all | Where-Object { (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }) -join ' ') -match $re } | Select-Object -First 1`,
    `  if (-not $t) { [pscustomobject]@{ root = $r }; continue }`,
    `  $rc = [int]$t.Settings.RestartCount`,
    `  $row = [pscustomobject]@{ root = $r; task = ($t.TaskPath + $t.TaskName); restartCount = $rc; updated = $false; error = $null }`,
    `  if ($fix -and $rc -le 0) {`,
    `    try {`,
    `      $t.Settings.RestartCount = 999`,
    `      $t.Settings.RestartInterval = 'PT1M'`,
    `      $t.Settings.ExecutionTimeLimit = 'PT0S'`,
    `      $t.Settings.MultipleInstances = 'IgnoreNew'`,
    `      Set-ScheduledTask -InputObject $t -ErrorAction Stop | Out-Null`,
    `      $row.restartCount = 999`,
    `      $row.updated = $true`,
    `    } catch { $row.error = $_.Exception.Message }`,
    `  }`,
    `  $row`,
    `}`,
    `if (-not $all.Count -and $listErr) { Write-Error ($listErr[0].Exception.Message); exit 2 }`,
    `ConvertTo-Json -InputObject @($out) -Compress`,
  ].join('\n');
}

/**
 * PowerShell script for machine/runnerAdopt.ts: sets RestartCount=999, RestartInterval=PT1M, MultipleInstances=IgnoreNew
 * on a newly registered runner scheduled task by its exact task name (whitelist-checked).
 */
export function winSetTaskRestartByNameScript(taskName: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(taskName)) throw new Error(`invalid task name: ${taskName}`);
  return [
    `$t = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction Stop`,
    `if ([int]$t.Settings.RestartCount -le 0) {`,
    `  $t.Settings.RestartCount = 999`,
    `  $t.Settings.RestartInterval = 'PT1M'`,
    `  $t.Settings.ExecutionTimeLimit = 'PT0S'`,
    `  $t.Settings.MultipleInstances = 'IgnoreNew'`,
    `  Set-ScheduledTask -InputObject $t -ErrorAction Stop | Out-Null`,
    `  Write-Output 'updated'`,
    `} else { Write-Output 'ok' }`,
  ].join('\n');
}

export interface ListenerHealRunner {
  name: string;
  root: string;
  /** macOS LaunchAgent plist path, or Linux systemd unit name. */
  unit?: string;
}

export interface ListenerHealState {
  /** Restart timestamps (ms) per runner name within the last 24 h (kept across daemon restarts). */
  restarts: Record<string, number[]>;
}

export interface RunnerListenerHealDeps {
  platform: NodeJS.Platform;
  /** daemon.json runnerListenerHeal, read at every look; default "warn". */
  mode(): RunnerHealMode;
  /** Owned registered runners on this machine. */
  runners(census: RunnerCensus): Promise<ListenerHealRunner[]>;
  census(): Promise<RunnerCensus>;
  /** Listener _diag log tail (readListenerLog). */
  diag(root: string): string | undefined;
  /** PIDs currently holding an ESTABLISHED TCP connection to remote port 443; undefined on read failure. */
  httpsPids(listenerPids: number[]): Promise<Set<number> | undefined>;
  /** Listener PIDs currently paused/suspended by benchRunners or loadGate. */
  paused(): Set<number>;
  /** Whether a hold, no-CI ban, or scale-down covers this runner. */
  held(r: ListenerHealRunner): boolean;
  /** Whether the runner is scaled off by ci_runners. */
  scaledOff?(root: string): boolean;
  /** Whether a runner move is under way for this folder. */
  moving?(root: string): boolean | Promise<boolean>;
  /** Whether runnerEnv is already restarting/recovering this folder. */
  restarting?(root: string): boolean;
  /** Operations runner (ff-ops-runner): never restarted. */
  opsRunner(root: string): boolean;
  /** GitHub runner agentName from .runner, to avoid starting a duplicate when registered elsewhere. */
  agentName?(root: string): string | undefined | Promise<string | undefined>;
  /** Why this runner cannot be restarted (e.g. Windows service `.service`), or undefined. */
  unrestartable?(r: ListenerHealRunner, pid: number): Promise<string | undefined>;
  /** Start a dead runner (returns description of how it was started). */
  start(r: ListenerHealRunner): Promise<string>;
  /** Restart a stalled alive runner (stop + relaunch/restart). */
  restart(r: ListenerHealRunner, pid: number): Promise<void>;
  /** Optional Windows scheduled task restart-on-exit check/fix (for existing tasks). */
  checkTaskRestart?(roots: string[], fix: boolean): Promise<TaskRestartRow[]>;
  readState(): ListenerHealState | undefined | Promise<ListenerHealState | undefined>;
  writeState(s: ListenerHealState): void | Promise<void>;
  log(line: string): void;
  now(): number;
}

export class RunnerListenerHeal {
  private readonly d: RunnerListenerHealDeps;
  private ticking = false;
  private deadLooks = new Map<string, number>();
  private stallLooks = new Map<string, number>();
  private lastPausedAt = new Map<number, number>();
  private said = new Set<string>();
  private health = new Map<string, CiRunnerHealth>();
  private lastSummaryKey = '';
  private lastTaskCheckAt = 0;

  constructor(d: RunnerListenerHealDeps) {
    this.d = d;
  }

  /** Latest health status for a runner root (for machine status / CiRunnerLocal). */
  healthOf(root: string): CiRunnerHealth | undefined {
    return this.health.get(rootKey(root, this.d.platform));
  }

  /** Snapshot of all checked runners' health (keyed by normalized root). */
  snapshot(): Map<string, CiRunnerHealth> {
    return new Map(this.health);
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.step();
    } catch (e) {
      this.d.log(`runner listener heal: ${(e as Error).message} (w9597)`);
    } finally {
      this.ticking = false;
    }
  }

  private sayOnce(key: string, line: string) {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.d.log(line);
  }

  private async state(): Promise<ListenerHealState> {
    const s = await this.d.readState();
    return { restarts: s?.restarts && typeof s.restarts === 'object' ? s.restarts : {} };
  }

  private async save(s: ListenerHealState) {
    try {
      await this.d.writeState(s);
    } catch (e) {
      this.sayOnce('state', `runner listener heal: could not write state (${(e as Error).message}) (w9597)`);
    }
  }

  private recentRestarts(s: ListenerHealState, name: string, now: number): number[] {
    return (s.restarts[name] ?? []).filter((t) => typeof t === 'number' && Number.isFinite(t) && now - t < HEAL_WINDOW_MS);
  }

  private isIdle(r: ListenerHealRunner, census: RunnerCensus, paused: Set<number>): { pid: number } | undefined {
    const rk = rootKey(r.root, this.d.platform);
    const l = census.listeners.find((x) => rootKey(x.root, this.d.platform) === rk);
    if (!l || l.busy) return undefined;
    if (census.workers.some((w) => rootKey(w.root, this.d.platform) === rk)) return undefined;
    if (paused.has(l.pid)) return undefined;
    if (busySince(this.d.diag(r.root)) !== undefined) return undefined;
    return { pid: l.pid };
  }

  private async step(): Promise<void> {
    const mode = this.d.mode();
    if (mode === 'off') {
      this.health.clear();
      this.deadLooks.clear();
      this.stallLooks.clear();
      return;
    }
    const now = this.d.now();
    const census = await this.d.census();
    const runners = await this.d.runners(census);
    const paused = this.d.paused();
    const s = await this.state();
    let stateChanged = false;

    // Track paused listeners so we apply STALL_RESUME_GRACE_MS right after unpause
    for (const pid of paused) this.lastPausedAt.set(pid, now);
    const livePids = new Set(census.listeners.map((l) => l.pid));
    for (const pid of [...this.lastPausedAt.keys()]) {
      if (!livePids.has(pid)) this.lastPausedAt.delete(pid);
    }

    const listenerPids = census.listeners.map((l) => l.pid);
    const httpsPids = listenerPids.length ? await this.d.httpsPids(listenerPids) : new Set<number>();

    const nextHealth = new Map<string, CiRunnerHealth>();
    const summaryParts: string[] = [];
    const idleTaskRoots: string[] = [];

    for (const r of runners) {
      const rk = rootKey(r.root, this.d.platform);
      const l = census.listeners.find((x) => rootKey(x.root, this.d.platform) === rk);
      const hasWorker = census.workers.some((w) => rootKey(w.root, this.d.platform) === rk);
      const marks = this.recentRestarts(s, r.name, now);
      const restarts24h = marks.length;
      const lastRestartAt = marks.length ? new Date(Math.max(...marks)).toISOString() : undefined;
      const restartMeta = restarts24h ? { restarts24h, lastRestartAt } : {};

      // Hard rule: never touch a runner executing a job
      if (hasWorker || l?.busy) {
        this.deadLooks.delete(r.name);
        this.stallLooks.delete(r.name);
        nextHealth.set(rk, { status: 'healthy', mode, ...(l && httpsPids !== undefined ? { githubSocket: httpsPids.has(l.pid) } : {}), ...restartMeta });
        summaryParts.push(`${r.name} healthy (busy)`);
        continue;
      }

      // Skip held, scaled-off, moving, ops, or already restarting runners
      const moving = await this.d.moving?.(r.root);
      if (moving || this.d.held(r) || this.d.scaledOff?.(r.root) || this.d.restarting?.(r.root) || this.d.opsRunner(r.root)) {
        this.deadLooks.delete(r.name);
        this.stallLooks.delete(r.name);
        if (l) {
          nextHealth.set(rk, { status: 'healthy', mode, ...(httpsPids !== undefined ? { githubSocket: httpsPids.has(l.pid) } : {}), ...restartMeta });
          summaryParts.push(`${r.name} healthy`);
        }
        continue;
      }

      // Case 1: Dead listener (no Runner.Listener process for this registered folder)
      if (!l) {
        this.stallLooks.delete(r.name);
        const agent = await this.d.agentName?.(r.root);
        if (agent && (await twinRuns(census.listeners, (x) => rootKey(x.root, this.d.platform) !== rk, agent, (root) => this.d.agentName?.(root)))) {
          this.deadLooks.delete(r.name);
          this.sayOnce(`${r.name}/twin`, `runner listener heal: ${r.name} (${r.root}) has no listener, but registration ${agent} runs from another folder: not started (w9597)`);
          continue;
        }
        const n = (this.deadLooks.get(r.name) ?? 0) + 1;
        this.deadLooks.set(r.name, n);
        if (n < DEAD_CONFIRM_LOOKS) {
          summaryParts.push(`${r.name} dead (look ${n}/${DEAD_CONFIRM_LOOKS})`);
          continue;
        }
        const detail = `no listener for ${n} looks`;
        nextHealth.set(rk, { status: 'dead', mode, githubSocket: false, detail, ...restartMeta });
        summaryParts.push(`${r.name} dead`);

        const why = await this.d.unrestartable?.(r, 0);
        if (why) {
          this.sayOnce(`${r.name}/dead-unrestartable`, `runner listener heal: ${r.name} (${r.root}): ${detail}: ${why}: not started (w9597)`);
          continue;
        }
        if (mode === 'warn') {
          this.sayOnce(`${r.name}/dead-warn`, `runner listener heal: ${r.name} (${r.root}): ${detail}: would start it (${LISTENER_HEAL_WARN_TAIL})`);
          continue;
        }
        if (marks.length && now - Math.max(...marks) < LISTENER_HEAL_COOLDOWN_MS) continue;
        if (marks.length >= LISTENER_HEALS_PER_DAY) {
          this.sayOnce(`${r.name}/capped`, `runner listener heal: ${r.name} (${r.root}): ${detail}, but it was restarted ${LISTENER_HEALS_PER_DAY} times in 24 h: left for a person (w9597)`);
          continue;
        }
        // Fresh census recheck right before starting
        const fresh = await this.d.census();
        if (fresh.listeners.some((x) => rootKey(x.root, this.d.platform) === rk) || fresh.workers.some((w) => rootKey(w.root, this.d.platform) === rk)) {
          this.deadLooks.delete(r.name);
          continue;
        }
        const nextMarks = [...marks, now];
        s.restarts[r.name] = nextMarks;
        await this.save(s);
        stateChanged = false;
        this.deadLooks.delete(r.name);
        this.said.delete(`${r.name}/dead-warn`);
        try {
          const how = await this.d.start(r);
          this.d.log(`runner listener heal: ${r.name} (${r.root}) had ${detail}: ${startedText(how, 'started')} (${nextMarks.length}/${LISTENER_HEALS_PER_DAY} in 24 h) (w9597)`);
        } catch (err) {
          this.d.log(`runner listener heal: ${r.name} (${r.root}) had ${detail}; starting it failed: ${(err as Error).message} (w9597)`);
        }
        continue;
      }

      // Listener is alive
      this.deadLooks.delete(r.name);
      this.said.delete(`${r.name}/dead-warn`);
      this.said.delete(`${r.name}/capped`);

      // Paused by benchRunners or loadGate: never judge stalled
      if (paused.has(l.pid)) {
        this.stallLooks.delete(r.name);
        nextHealth.set(rk, { status: 'healthy', mode, ...(httpsPids !== undefined ? { githubSocket: httpsPids.has(l.pid) } : {}), ...restartMeta });
        summaryParts.push(`${r.name} healthy (paused)`);
        continue;
      }

      // Recently unpaused: allow grace period to reconnect and log
      const pausedAt = this.lastPausedAt.get(l.pid);
      if (pausedAt !== undefined && now - pausedAt < STALL_RESUME_GRACE_MS) {
        this.stallLooks.delete(r.name);
        nextHealth.set(rk, { status: 'healthy', mode, ...(httpsPids !== undefined ? { githubSocket: httpsPids.has(l.pid) } : {}), ...restartMeta });
        summaryParts.push(`${r.name} healthy`);
        continue;
      }

      // Check _diag log for job handoff (busySince) and latest timestamp
      const tail = this.d.diag(r.root);
      if (busySince(tail) !== undefined) {
        this.stallLooks.delete(r.name);
        nextHealth.set(rk, { status: 'healthy', mode, ...(httpsPids !== undefined ? { githubSocket: httpsPids.has(l.pid) } : {}), ...restartMeta });
        summaryParts.push(`${r.name} healthy (busy)`);
        continue;
      }

      idleTaskRoots.push(r.root);

      const lastAt = lastLogTimestamp(tail);
      const logAgeMs = lastAt !== undefined ? Math.max(0, now - lastAt) : undefined;
      const logAgeMin = logAgeMs !== undefined ? Math.round(logAgeMs / 60_000) : undefined;
      const hasSocket = httpsPids !== undefined ? httpsPids.has(l.pid) : undefined;

      const siblings = census.listeners.filter((x) => rootKey(x.root, this.d.platform) !== rk && !paused.has(x.pid));
      const hasSiblings = siblings.length > 0;
      const siblingHasSocket = httpsPids !== undefined && siblings.some((x) => httpsPids.has(x.pid));

      const isStalled =
        logAgeMs !== undefined &&
        logAgeMs >= STALL_LOG_MS &&
        hasSocket === false &&
        (!hasSiblings || siblingHasSocket);

      if (!isStalled) {
        this.stallLooks.delete(r.name);
        this.said.delete(`${r.name}/stall-warn/${l.pid}`);
        nextHealth.set(rk, { status: 'healthy', mode, ...(hasSocket !== undefined ? { githubSocket: hasSocket } : {}), ...restartMeta });
        summaryParts.push(`${r.name} healthy`);
        continue;
      }

      // Case 2: Alive but stalled listener
      const n = (this.stallLooks.get(r.name) ?? 0) + 1;
      this.stallLooks.set(r.name, n);
      const detail = `no log for ${logAgeMin} min (threshold ${Math.round(STALL_LOG_MS / 60_000)} min), no established :443 socket${hasSiblings ? ' while sibling has one' : ''}`;
      if (n < STALL_CONFIRM_LOOKS) {
        nextHealth.set(rk, { status: 'healthy', mode, githubSocket: false, ...restartMeta });
        summaryParts.push(`${r.name} stall-suspect (${n}/${STALL_CONFIRM_LOOKS})`);
        continue;
      }

      nextHealth.set(rk, { status: 'stalled', mode, logAgeMin, githubSocket: false, detail, ...restartMeta });
      summaryParts.push(`${r.name} stalled`);

      const why = await this.d.unrestartable?.(r, l.pid);
      if (why) {
        this.sayOnce(`${r.name}/stall-unrestartable/${l.pid}`, `runner listener heal: ${r.name} (${r.root}): idle listener pid ${l.pid} stalled (${detail}): ${why}: not restarted (w9597)`);
        continue;
      }
      if (mode === 'warn') {
        this.sayOnce(`${r.name}/stall-warn/${l.pid}`, `runner listener heal: ${r.name} (${r.root}): idle listener pid ${l.pid} stalled (${detail}): would restart it (${LISTENER_HEAL_WARN_TAIL})`);
        continue;
      }
      if (marks.length && now - Math.max(...marks) < LISTENER_HEAL_COOLDOWN_MS) continue;
      if (marks.length >= LISTENER_HEALS_PER_DAY) {
        this.sayOnce(`${r.name}/stall-capped/${l.pid}`, `runner listener heal: ${r.name} (${r.root}): idle listener pid ${l.pid} stalled (${detail}), but it was restarted ${LISTENER_HEALS_PER_DAY} times in 24 h: left running (w9597)`);
        continue;
      }

      // Fresh census + diag recheck right before restarting
      const fresh = await this.d.census();
      const again = this.isIdle(r, fresh, this.d.paused());
      if (!again || again.pid !== l.pid) {
        this.stallLooks.delete(r.name);
        continue;
      }

      const nextMarks = [...marks, now];
      s.restarts[r.name] = nextMarks;
      await this.save(s);
      stateChanged = false;
      this.stallLooks.delete(r.name);
      try {
        await this.d.restart(r, l.pid);
        this.d.log(`runner listener heal: ${r.name} (${r.root}): idle listener pid ${l.pid} stalled (${detail}): restarted (${nextMarks.length}/${LISTENER_HEALS_PER_DAY} in 24 h) (w9597)`);
      } catch (err) {
        this.d.log(`runner listener heal: ${r.name} (${r.root}): restarting stalled listener pid ${l.pid} failed: ${(err as Error).message} (w9597)`);
      }
    }

    this.health = nextHealth;
    if (stateChanged) await this.save(s);

    // Log a concise summary when the runner health picture changes (so warn mode on BEAST clearly logs all healthy)
    if (summaryParts.length) {
      const summaryKey = `${mode}:${summaryParts.join('|')}`;
      if (summaryKey !== this.lastSummaryKey) {
        this.lastSummaryKey = summaryKey;
        this.d.log(`runner listener heal: checked ${summaryParts.length} runner(s) (${mode}): ${summaryParts.join(', ')} (w9597)`);
      }
    }

    // Periodically check Windows scheduled task restart-on-exit settings for idle runners
    if (this.d.platform === 'win32' && this.d.checkTaskRestart && idleTaskRoots.length && (this.lastTaskCheckAt === 0 || now - this.lastTaskCheckAt >= TASK_RESTART_CHECK_MS)) {
      this.lastTaskCheckAt = now;
      try {
        const rows = await this.d.checkTaskRestart(idleTaskRoots, mode === 'enforce');
        for (const row of rows) {
          if (!row.task) continue;
          const name = path.win32.basename(row.root);
          if (row.error) {
            this.sayOnce(`task-err/${row.task}`, `runner listener heal: ${name} scheduled task ${row.task}: setting RestartCount failed: ${row.error} (w9597)`);
          } else if (row.updated) {
            this.d.log(`runner listener heal: ${name} scheduled task ${row.task}: set RestartCount=999, RestartInterval=PT1M, MultipleInstances=IgnoreNew (w9597)`);
          } else if (row.restartCount !== undefined && row.restartCount <= 0 && mode === 'warn') {
            this.sayOnce(`task-warn/${row.task}`, `runner listener heal: ${name} scheduled task ${row.task} has RestartCount=0 (does not restart on exit): would set RestartCount=999 (${LISTENER_HEAL_WARN_TAIL})`);
          }
        }
      } catch (err) {
        this.sayOnce('task-check-err', `runner listener heal: checking scheduled task restart settings failed: ${(err as Error).message} (w9597)`);
      }
    }
  }
}

/** Off the event loop, as each look asks for it (w11748). A lost thread is no empty state (the restarts' cap would start again): it rejects. */
export async function readListenerHealState(root: string, log: (line: string) => void): Promise<ListenerHealState | undefined> {
  try {
    const r = await offLoop('readDaemonState', root, LISTENER_HEAL_STATE_FILE);
    for (const l of r.lines) log(l);
    if (!r.text || r.old) return undefined;
    const j = JSON.parse(r.text) as { restarts?: unknown };
    if (!j || typeof j !== 'object' || !j.restarts || typeof j.restarts !== 'object') return undefined;
    return { restarts: j.restarts as Record<string, number[]> };
  } catch (e) {
    if (e instanceof LaneLost) throw e;
    return undefined;
  }
}

/** Off the event loop (w11748). */
export function writeListenerHealState(root: string, s: ListenerHealState): Promise<void> {
  return writeDaemonStateLater(root, LISTENER_HEAL_STATE_FILE, JSON.stringify(s));
}
