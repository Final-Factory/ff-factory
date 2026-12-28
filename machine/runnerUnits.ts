// CI runner units recover by themselves (w5263, w5264). On biscuit on 2026-11-23 the disk filled at about 08:36Z and two of
// its five Final-Factory/ffu runners took no job for four hours (08:37Z-12:28Z, w5262):
// - ffu-biscuit (user unit ffu-runner.service, ~/ffu-runner): its Runner.Listener aborted on "No space left on device"
//   writing its _diag log (journal 08:37:05Z). run.sh's `cp -f run-helper.sh.template run-helper.sh` then left an empty
//   run-helper.sh, so each restart exited at once; Restart=always with no RestartSec reached systemd's start limit at restart
//   16 (08:37:08Z, "start-limit-hit") and systemd stopped trying, with the disk free again an hour later.
// - ffu-biscuit-2: its Runner.Worker died (exit 134) on the same full disk at 08:37:16Z, and the listener's dispatch of that
//   job faulted on ENOSPC writing its own log ("Worker Dispatch failed ... No space left on device", logged only when the
//   unit stopped at 12:28:50Z). It never finished the job, so it polled GitHub with status=Busy and took nothing. The bench
//   pause (machine/benchRunners.ts) stopped it at 08:37:25Z, 9 s after that fault: not the cause, and continuing it did not
//   clear it either.
// So, on Linux, once a minute for each systemd user unit that runs a registered runner (<dir>/run.sh beside <dir>/.runner):
// (a) a failed unit (start-limit-hit or any other result) is reset and started while its volume is above the disk floor;
// (b) a listener whose _diag log stays busy (a job handed, a worker that finished without the job completing, a poll with
//     status=Busy) for STUCK_MS with no Runner.Worker under it is restarted: never while a worker runs, never while a bench
//     turn or the load gate holds it paused; a Busy poll after a completed job, or one cancelled, is idle (w6001);
// (c) every runner unit gets a drop-in (DROPIN_NAME): RestartSec=30s and StartLimitIntervalSec=0, so a short ENOSPC never
//     ends it for good, and OOMPolicy=continue (w5264): at 11:41:27Z the same day a global OOM killed one test binary of
//     ffu-biscuit-4's job, and systemd's default OOMPolicy=stop ended the whole unit, cancelling ffu PR #998's check job.
// (d) w5834 (lothsahn: "under no circumstances should workers write outside of ffw", "And not just Windows, Mac and Linux
//     too."): every runner unit also gets TMPDIR_DROPIN_NAME, a temp folder inside the worker root (runnerTempDir) and
//     DOTNET_EnableDiagnostics=0. Without them each Runner.Listener and Runner.Worker start left clr-debug-pipe-<pid>-*-in/out
//     and dotnet-diagnostic-<pid>-*-socket in /tmp (biscuit, 2026-11-25: 44 pairs), which .NET puts in TMPDIR or /tmp.
//     A listener started before it (its /proc environ lacks that TMPDIR) is restarted once it is idle: no worker, not busy,
//     not paused, not cooling down.
// (e) w11602: every runner unit gets CPU_DROPIN, the same CPU share as a worker build; nothing is restarted for it
//     (machine/runnerCpu.ts).
// The units' names, labels and count are untouched: only the drop-ins are written, and only systemctl --user is run.
import fs from 'node:fs';
import path from 'node:path';
import { daemonStateFile, readDaemonState, writeDaemonState, writeDaemonStateLater } from './daemonState.ts';
import type { RunnerCensus } from './benchRunners.ts';
import { CPU_DROPIN, CPU_DROPIN_NAME, NORMAL_CPU_WEIGHT, type RunnerCpuDeps, applyWeight } from './runnerCpu.ts';
import { execItems, pointedRoot } from './runnerPointer.ts';
import { type HookEnv, type HookRestartMode, hookSeenText, startedBeforeEnv } from './hookRestart.ts';
import { HEALS_PER_DAY, HEAL_WARN_TAIL, type HealMark, type RunnerHealMode, addMark, healKey, healVerdict } from './runnerHeal.ts';

/** The drop-in every runner unit gets (c). */
export const DROPIN_NAME = 'ff-runner-recovery.conf';
export const DROPIN = [
  '# Written by FF Factory (w5263, w5264, w9597): a runner unit restarts on exit for ever, 30 s apart, and outlives one job\'s OOM kill.',
  '[Unit]',
  'StartLimitIntervalSec=0',
  '[Service]',
  'Restart=always',
  'RestartSec=30s',
  'OOMPolicy=continue',
  '',
].join('\n');

const flat = (p: string) => p.replace(/\/+$/, '');

/** The second drop-in (d): the runner's temp folder inside the worker root, and no .NET diagnostic pipes. */
export const TMPDIR_DROPIN_NAME = 'ff-runner-tmpdir.conf';

/** systemd's double-quoted form of one word (a path with a space stays one word). */
const sdQuote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function tmpdirDropin(tmp: string): string {
  return [
    '# Written by FF Factory (w5834): the runner\'s temp folder is inside the worker root, and .NET opens no diagnostic pipes',
    '# (clr-debug-pipe-*, dotnet-diagnostic-*), which it would put in TMPDIR or /tmp.',
    '[Service]',
    `Environment=${sdQuote(`TMPDIR=${tmp}`)}`,
    'Environment=DOTNET_EnableDiagnostics=0',
    `ExecStartPre=-/bin/mkdir -p ${sdQuote(tmp)}`,
    '',
  ].join('\n');
}

/**
 * The temp folder of a runner (d): <runner folder>/_tmp for one inside the worker root, else <root>/runner-tmp/<unit name>
 * (biscuit's ~/ffu-runner, w2784, sits outside ffw: only its environment changes). Undefined with no worker root.
 */
export function runnerTempDir(u: RunnerUnit, workerRoot: string | undefined): string | undefined {
  if (!workerRoot) return undefined;
  const r = flat(workerRoot);
  const root = flat(u.root);
  if (root.startsWith(`${r}/`)) return path.posix.join(root, '_tmp');
  return path.posix.join(r, 'runner-tmp', u.unit.replace(/\.service$/, ''));
}

/** A listener busy with no worker for this long is stuck (b): past GitHub's 10-minute job lock, the job is no longer its. */
export const STUCK_MS = 10 * 60_000;
/** A unit this recovery started or restarted is left alone this long, so a unit that keeps failing is not churned. */
export const COOLDOWN_MS = 15 * 60_000;

export interface RunnerUnit {
  unit: string;
  root: string;
}

/** The value of `key=` in a unit file's text (the last one wins, as systemd reads it), or undefined. */
function unitValue(text: string, key: string): string | undefined {
  let v: string | undefined;
  for (const line of text.split('\n')) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*?)\\s*$`).exec(line);
    if (m) v = m[1];
  }
  return v;
}

/**
 * The unit's runner folder: ExecStart is <dir>/run.sh, or the standard start file pointed at <dir> (w7181:
 * <host>/runner-start/start-runner.sh <dir> run.sh, machine/runnerStart.ts), systemd's -, @, + prefixes and quotes allowed,
 * and <dir> holds .runner.
 */
export function runnerRootOf(text: string, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  const value = unitValue(text, 'ExecStart')?.replace(/^[-@+!:]+/, '');
  if (!value) return undefined;
  const items = execItems(value);
  const root = items[0] && path.posix.basename(items[0]) === 'run.sh' ? path.posix.dirname(items[0]) : pointedRoot(items, 'run.sh');
  return root && exists(path.posix.join(root, '.runner')) ? root : undefined;
}

/** The CPUWeight a unit file sets, undefined when it sets none (w11602). */
export function unitCpuWeight(text: string): number | undefined {
  const v = unitValue(text, 'CPUWeight');
  return v && /^\d+$/.test(v) ? Number(v) : undefined;
}

/** The runner units among the user unit files in `dir` (~/.config/systemd/user). */
export function findRunnerUnits(dir: string, exists: (p: string) => boolean = fs.existsSync): RunnerUnit[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.service')).sort();
  } catch {
    return [];
  }
  const out: RunnerUnit[] = [];
  for (const unit of names) {
    try {
      const root = runnerRootOf(fs.readFileSync(path.join(dir, unit), 'utf8'), exists);
      if (root) out.push({ unit, root });
    } catch {
      /* unreadable: not ours to judge */
    }
  }
  return out;
}

const DIAG_LINE = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)Z [A-Z]+ +\w+\] (.*)$/;
const IDLE = /^(WRITE LINE: .*: Job .* completed with result: |WRITE LINE: .*: Listening for Jobs|Skipping message Job\.|finish job request for job )/;
const BUSY = /^(Acknowledging runner request '|Job request .* received\.|WRITE LINE: .*: Running job: |Worker finished for job )/;
const BUSY_POLL = /[?&]status=Busy\b/;
const POLL_CANCELLED = /^Get messages has been cancelled using local token source/;

/**
 * When a listener's log says it went busy and has not been idle since (the oldest busy line after its newest idle one), or
 * undefined when its newest word is idle or it says neither. A 64 KB tail that is all busy lines counts from its oldest.
 * w6001: a status=Busy poll alone never outweighs an idle word: after "Job ... completed with result: " the listener logs
 * one more Busy poll, cancelled as it goes back to status=Online, and an idle listener read as busy (biscuit, 2026-11-26:
 * the (d) restart skipped, (b) restarting idle listeners 10 minutes after each job). So a cancelled Busy poll is not busy,
 * and Busy polls after the newest idle word count only behind a job line (a job handed, Running job, Worker finished).
 */
export function busySince(tail: string | undefined): number | undefined {
  if (tail === undefined) return undefined;
  const lines = tail.split('\n');
  let since: number | undefined;
  let pollSince: number | undefined;
  let cancelled = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = DIAG_LINE.exec(lines[i].trimEnd());
    if (!m) continue;
    if (IDLE.test(m[2])) return since;
    const t = Date.parse(`${m[1].replace(' ', 'T')}Z`);
    if (POLL_CANCELLED.test(m[2])) {
      cancelled = true;
    } else if (BUSY.test(m[2])) {
      since = t;
      cancelled = false;
    } else if (BUSY_POLL.test(m[2])) {
      // the cancel line belongs to the newest poll before it
      if (!cancelled) pollSince = t;
      cancelled = false;
    }
  }
  return since === undefined || pollSince === undefined ? (since ?? pollSince) : Math.min(since, pollSince);
}

export interface UnitShow {
  activeState: string;
  result: string;
  /** Only when asked for (w11602). */
  controlGroup?: string;
}

/** `systemctl --user show -p ActiveState -p Result [-p ControlGroup] <unit>`. */
export function parseShow(out: string): UnitShow {
  const controlGroup = unitValue(out, 'ControlGroup');
  return { activeState: unitValue(out, 'ActiveState') ?? '', result: unitValue(out, 'Result') ?? '', ...(controlGroup ? { controlGroup } : {}) };
}

export interface RunnerUnitsDeps {
  units(): RunnerUnit[];
  /** The drop-in's text now (`name`, default DROPIN_NAME), undefined when there is none. */
  readDropin(unit: string, name?: string): string | undefined;
  writeDropin(unit: string, text: string, name?: string): void;
  /** The runner's temp folder (runnerTempDir), undefined to leave its environment alone (d). */
  tempDir?(u: RunnerUnit): string | undefined;
  /** A process's TMPDIR as it started (/proc/<pid>/environ); undefined when unreadable (d). */
  startedTmpdir?(pid: number): string | null | undefined;
  /** w7013: DOTNET_EnableDiagnostics as the process started (/proc/<pid>/environ; null unset); undefined when unreadable. */
  startedDiag?(pid: number): string | null | undefined;
  /** w7013: an operations runner (machine/benchRunners.ts isOpsRunner, w3424): never healed. */
  opsRunner?(root: string): boolean;
  /** w7013: daemon.json runnerEnvHeal (machine/runnerHeal.ts), read at every look; unset: "warn". */
  healMode?(): RunnerHealMode;
  /** w7046: a load-gate hold has this machine's runners now (machine/loadRunners.ts): no restart for their environment. */
  held?(): boolean;
  /** w7320: daemon.json ciHookRestart (machine/hookRestart.ts hookRestartMode), read at every look; no dep: "off". */
  hookRestartMode?(): HookRestartMode;
  /** w7320: the job-started hook a runner's .env names and when .env last changed (hookRestart.ts readHookEnv). */
  hookEnv?(root: string): HookEnv | undefined | Promise<HookEnv | undefined>;
  /** w7320: when a process started, ms (hookRestart.ts linuxStartedAt); undefined when unreadable. */
  startedAt?(pid: number): number | undefined;
  /**
   * w7046: the restarts for each unit's environment, kept across daemon restarts (runnerUnitsStateFile), so the never-twice
   * memory and HEALS_PER_DAY hold over them as on macOS and Windows. Unset: in memory only.
   */
  readHeals?(): Record<string, HealMark[]> | undefined;
  writeHeals?(h: Record<string, HealMark[]>): void | Promise<void>;
  /** w11602: the runners' CPU share (machine/runnerCpu.ts); unset: left alone. */
  cpu?: RunnerCpuDeps;
  /** Runs `systemctl --user <args>`; answers its stdout, or throws. */
  systemctl(args: string[]): Promise<string>;
  /** Free bytes on the volume holding `p`, undefined when it cannot be read. */
  freeBytes(p: string): Promise<number | undefined>;
  /** The disk floor (GB): below it a failed unit is not started (it would fail again). */
  floorGB(): number;
  census(): Promise<RunnerCensus>;
  /** The listener's _diag log tail (readListenerLog). */
  diag(root: string): string | undefined;
  /** Listener pids a bench turn or the load gate holds paused now: never restarted. */
  paused(): Set<number>;
  log(text: string): void;
  now(): number;
}


/** Whether `systemctl show -p Environment` output ends with TMPDIR=want as a whole value (systemd quotes one with spaces). */
export function loadedHasTmpdir(show: string | undefined, want: string): boolean {
  const line = (show ?? '').split(/\r?\n/).find((x) => x.startsWith('Environment='));
  if (!line) return false;
  const v = line.slice('Environment='.length);
  // every assignment is listed in order and the last one wins, so an override.conf after ours counts against it
  const last = v.split(/\s+(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((e) => e.replace(/^"|"$/g, '')).filter((e) => e.startsWith('TMPDIR=')).at(-1);
  return last === `TMPDIR=${want}`;
}

export class RunnerUnits {
  private readonly d: RunnerUnitsDeps;
  private ticking = false;
  private last = new Map<string, number>();
  /** When each listener (by pid) was first seen busy with no worker, in looks since; any other look clears it. */
  private workerless = new Map<number, number>();
  /** Units whose drop-in could not be written, said once. */
  private said = new Set<string>();
  /** A daemon-reload this daemon owes systemd: a drop-in written by a pass whose reload failed (w5834 F1), retried each pass. */
  private reloadOwed = false;
  /** Units whose unloaded TMPDIR owed one reload already (w5890 F2): an override that wins asks no reload each pass after. */
  private tmpReloadAsked = new Set<string>();
  /**
   * Units restarted for their environment (w5834, w7013), with what each restart was for (runnerHeal.ts healKey): the first
   * is as before; a later one for something else seen is a heal, never twice for one key while this daemon runs.
   */
  private tmpRestarted = new Map<string, HealMark[]>();
  /** Units given their w5834 first restart by this daemon run (that one may come once per run; its mark is kept). */
  private firstDone = new Set<string>();
  private healsLoaded = false;

  private loadHeals() {
    if (this.healsLoaded) return;
    this.healsLoaded = true;
    try {
      for (const [k, v] of Object.entries(this.d.readHeals?.() ?? {})) if (Array.isArray(v)) this.tmpRestarted.set(k, v);
    } catch (e) {
      this.d.log(`runner units: could not read the kept restarts for runner environments (${(e as Error).message}): starting with none (w7013)`);
    }
  }

  private async saveHeals() {
    try {
      await this.d.writeHeals?.(Object.fromEntries(this.tmpRestarted));
    } catch (e) {
      this.d.log(`runner units: could not keep the restarts for runner environments (${(e as Error).message}) (w7013)`);
    }
  }

  constructor(d: RunnerUnitsDeps) {
    this.d = d;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.loadHeals();
      await this.step();
    } catch (e) {
      this.d.log(`runner units: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  private cooling(unit: string): boolean {
    const t = this.last.get(unit);
    return t !== undefined && this.d.now() - t < COOLDOWN_MS;
  }

  /**
   * Whether an idle listener without its temp folder may be restarted for it (w5834 F1, the w5884 review): once per unit, only
   * when systemd has loaded TMPDIR=want for it (else a restart comes back without it, every cooldown), and only when a fresh
   * census still shows it idle with no job worker (N1: the pass's census can be several restarts old). Anything else is said
   * once and the unit is left running as it is.
   */
  private sayOnce(key: string, text: string, request = 'w5834') {
    if (!this.said.has(key)) this.d.log(`runner units: ${text} (${request})`);
    this.said.add(key);
  }

  /**
   * w7013: whether a unit already restarted for its environment may be healed for what its listener has now (`seen`): not
   * restarted for that before, under HEALS_PER_DAY, and daemon.json runnerEnvHeal "enforce" ("warn" says so once per key).
   */
  private healable(unit: string, root: string, want: string, pid: number, seen: string, key: string): boolean {
    const v = healVerdict(this.tmpRestarted.get(unit), key, this.d.now());
    const said = (k: string, text: string) => {
      if (!this.said.has(k)) this.d.log(`runner units: ${unit} (${root}): ${text}`);
      this.said.add(k);
    };
    if (v === 'again') {
      said(`${unit}/tmp-again/${key}`, `listener pid ${pid} still started with ${seen} after its one restart for it (want TMPDIR=${want}, DOTNET_EnableDiagnostics=0): left running; check \`systemctl --user show -p Environment ${unit}\` for an override (w5834, w7013)`);
      return false;
    }
    if (v === 'capped') {
      said(`${unit}/capped/${key}`, `listener pid ${pid} started with ${seen}, but it was restarted ${HEALS_PER_DAY} times in 24 h for its environment: left running (w7013)`);
      return false;
    }
    const mode = this.d.healMode?.() ?? 'warn';
    if (mode === 'off') return false;
    if (mode === 'warn') {
      said(`${unit}/warn/${key}`, `idle listener pid ${pid} started with ${seen}, not what this daemon wrote (TMPDIR=${want}, DOTNET_EnableDiagnostics=0): would restart it once (${HEAL_WARN_TAIL})`);
      return false;
    }
    return true;
  }

  private async tmpRestartable(unit: string, root: string, want: string, pid: number): Promise<boolean> {
    const sayOnce = (key: string, text: string) => this.sayOnce(`${unit}/${key}`, `${unit} (${root}): ${text}`);
    let loaded: string | undefined;
    try {
      loaded = await this.d.systemctl(['show', '-p', 'Environment', unit]);
    } catch (e) {
      // w5890 F1: a failing show only skips this restart; the rest of the pass goes on
      sayOnce('tmp-show', `could not read its loaded environment (${(e as Error).message}): not restarted for TMPDIR`);
      return false;
    }
    if (!loadedHasTmpdir(loaded, want)) {
      // one reload owed per unit: a pending reload loads it; an override that wins would otherwise ask one every pass (w5890 F2)
      if (!this.tmpReloadAsked.has(unit)) this.reloadOwed = true;
      this.tmpReloadAsked.add(unit);
      sayOnce('tmp-unloaded', `systemd has not loaded TMPDIR=${want} (a daemon-reload pending, or another drop-in overrides it): not restarted for it`);
      return false;
    }
    const fresh = await this.d.census();
    const r = flat(root);
    const l = fresh.listeners.find((x) => x.pid === pid);
    // w5890 F3: a bench turn may have paused it since the pass's first look
    return !!l && !l.busy && !fresh.workers.some((w) => flat(w.root) === r) && !this.d.paused().has(pid);
  }

  /**
   * w7320: restarts an idle listener (the caller's look) once that started before its .env last changed while .env names a
   * job-started hook, so it reads the hook the w7315 install wrote: never an operations runner, never under a load-gate hold,
   * never twice for one .env change and under HEALS_PER_DAY (the kept restarts, shared with its environment's), only under
   * daemon.json ciHookRestart "enforce" ("warn" says it would, once), and only when a fresh look still finds it idle.
   */
  private async hookRestart(u: RunnerUnit, pid: number): Promise<boolean> {
    const mode = this.d.hookRestartMode?.() ?? 'off';
    if (mode === 'off') return false;
    const env = await this.d.hookEnv?.(u.root);
    if (!env) return false;
    const said = (k: string, text: string) => {
      if (!this.said.has(k)) this.d.log(`runner units: ${u.unit} (${u.root}): ${text} (w7320)`);
      this.said.add(k);
    };
    const started = this.d.startedAt?.(pid);
    if (started === undefined) {
      said(`${u.unit}/hook-started/${pid}`, `could not read when listener pid ${pid} started: not restarted for its ci-park hook`);
      return false;
    }
    if (!startedBeforeEnv(started, env)) return false;
    const seen = hookSeenText(env);
    if (this.d.opsRunner?.(u.root)) {
      said(`${u.unit}/hook-ops`, `an operations runner: not restarted, it takes its ci-park hook at its next start`);
      return false;
    }
    if (this.d.held?.()) {
      said(`${u.unit}/hook-held`, `a load-gate hold has this machine's runners: not restarted for its ci-park hook while it lasts`);
      return false;
    }
    const key = healKey([['ACTIONS_RUNNER_HOOK_JOB_STARTED', env.value]], seen);
    const v = healVerdict(this.tmpRestarted.get(u.unit), key, this.d.now());
    if (v === 'again') {
      said(`${u.unit}/hook-again/${key}`, `listener pid ${pid} started before ${seen} after its restart for it: left running`);
      return false;
    }
    if (v === 'capped') {
      said(`${u.unit}/hook-capped/${key}`, `listener pid ${pid}: ${seen}, but it was restarted ${HEALS_PER_DAY} times in 24 h for its environment: left running`);
      return false;
    }
    if (mode === 'warn') {
      said(`${u.unit}/hook-warn/${key}`, `idle listener pid ${pid}: ${seen}: would restart it once so it reads its ci-park hook (warn-only: daemon.json ciHookRestart)`);
      return false;
    }
    // a fresh look just before it (w5884 N1): a bench turn may have paused it, or a job started, since the pass's census
    const fresh = await this.d.census();
    const r = flat(u.root);
    const l = fresh.listeners.find((x) => x.pid === pid);
    if (!l || l.busy || fresh.workers.some((w) => flat(w.root) === r) || this.d.paused().has(pid) || busySince(this.d.diag(u.root)) !== undefined) return false;
    this.tmpRestarted.set(u.unit, addMark(this.tmpRestarted.get(u.unit), key, this.d.now()));
    await this.saveHeals(); // before the restart: a daemon that dies in it does not restart it again for this change
    this.last.set(u.unit, this.d.now());
    try {
      await this.d.systemctl(['restart', u.unit]);
      this.d.log(`runner units: ${u.unit} (${u.root}): idle listener pid ${pid}: ${seen}: restarted once so it reads its ci-park hook (w7320)`);
    } catch (e) {
      this.d.log(`runner units: ${u.unit} (${u.root}): restarting idle listener pid ${pid} for its ci-park hook failed: ${(e as Error).message} (w7320)`);
    }
    return true;
  }

  /** (e) w11602: whether the unit's CPU drop-in was written or removed, so systemd needs a reload. */
  private cpuDropin(unit: string): boolean {
    const cpu = this.d.cpu;
    if (!cpu || cpu.mode() !== 'enforce' || this.d.readDropin(unit, CPU_DROPIN_NAME) === CPU_DROPIN) return false;
    try {
      this.d.writeDropin(unit, CPU_DROPIN, CPU_DROPIN_NAME);
      this.d.log(`runner units: ${unit}: wrote ${CPU_DROPIN_NAME} (Nice=0, CPUWeight=${NORMAL_CPU_WEIGHT}: the same CPU share as a worker build; its nice from its next start) (w11602)`);
      return true;
    } catch (e) {
      this.sayOnce(`${unit}/cpu-write`, `${unit}: could not write ${CPU_DROPIN_NAME}: ${(e as Error).message}`, 'w11602');
      return false;
    }
  }

  /** (e) w11602: a running unit's weight, set without a restart; "off" gives back the unit file's own once, then drops the drop-in. */
  private async cpuWeight(unit: string): Promise<void> {
    const cpu = this.d.cpu;
    if (!cpu) return;
    const mode = cpu.mode();
    const has = this.d.readDropin(unit, CPU_DROPIN_NAME) !== undefined;
    if (mode === 'warn') {
      if (!has) this.sayOnce(`${unit}/cpu-warn`, `${unit}: would set Nice=0 and CPUWeight=${NORMAL_CPU_WEIGHT} (warn-only: daemon.json runnerCpuEqual)`, 'w11602');
      return;
    }
    if (mode === 'off' && !has) return;
    try {
      const done = await applyWeight(
        cpu,
        {
          unit,
          systemctl: (a) => this.d.systemctl(a),
          show: parseShow,
          log: (t) => this.d.log(`runner units: ${unit}: ${t} (w11602)`),
          sayOnce: (k, t) => this.sayOnce(`${unit}/${k}`, `${unit}: ${t}`, 'w11602'),
        },
        mode === 'off' ? (cpu.ownWeight(unit) ?? NORMAL_CPU_WEIGHT) : NORMAL_CPU_WEIGHT,
      );
      if (mode === 'off' && done) {
        cpu.removeDropin(unit, CPU_DROPIN_NAME);
        this.reloadOwed = true;
        this.d.log(`runner units: ${unit}: removed ${CPU_DROPIN_NAME} (daemon.json runnerCpuEqual "off"): the unit's own CPU values again (w11602)`);
      }
    } catch (e) {
      this.sayOnce(`${unit}/cpu-set`, `${unit}: could not set its CPU share (${(e as Error).message}): tried again each pass`, 'w11602');
    }
  }

  private async step() {
    const units = this.d.units();
    if (!units.length) return;
    // (c) the drop-in, then one daemon-reload for all of them
    let wrote = 0;
    const tmp = new Map<string, string>();
    for (const u of units) {
      // (d) the temp folder drop-in; a failure here is said once and changes nothing else
      let t: string | undefined;
      if (this.d.tempDir) {
        try {
          t = this.d.tempDir(u);
          if (!t) throw new Error('no worker root');
          const text = tmpdirDropin(t);
          if (this.d.readDropin(u.unit, TMPDIR_DROPIN_NAME) !== text) {
            this.d.writeDropin(u.unit, text, TMPDIR_DROPIN_NAME);
            wrote++;
            this.d.log(`runner units: ${u.unit} (${u.root}): wrote ${TMPDIR_DROPIN_NAME} (TMPDIR=${t}, DOTNET_EnableDiagnostics=0)`);
          }
          tmp.set(u.unit, t);
        } catch (e) {
          if (!this.said.has(`${u.unit}/tmp`)) this.d.log(`runner units: ${u.unit}: could not write ${TMPDIR_DROPIN_NAME}: ${(e as Error).message}`);
          this.said.add(`${u.unit}/tmp`);
        }
      }
      if (this.cpuDropin(u.unit)) wrote++;
      if (this.d.readDropin(u.unit) === DROPIN) continue;
      try {
        this.d.writeDropin(u.unit, DROPIN);
        wrote++;
        this.d.log(`runner units: ${u.unit} (${u.root}): wrote ${DROPIN_NAME} (RestartSec=30s, StartLimitIntervalSec=0, OOMPolicy=continue)`);
      } catch (e) {
        if (!this.said.has(u.unit)) this.d.log(`runner units: ${u.unit}: could not write ${DROPIN_NAME}: ${(e as Error).message}`);
        this.said.add(u.unit);
      }
    }
    if (wrote || this.reloadOwed) {
      // owed until it succeeds: a failed reload leaves the drop-ins on disk but not loaded, and the next pass writes nothing
      // and a failing one is said once and lets the rest of the pass run: failed units and stuck listeners still recover (w5890 F1)
      this.reloadOwed = true;
      try {
        await this.d.systemctl(['daemon-reload']);
        this.reloadOwed = false;
        this.said.delete('daemon-reload');
      } catch (e) {
        this.sayOnce('daemon-reload', `daemon-reload failed (${(e as Error).message}): retried each pass, the rest of this pass goes on`);
      }
    }
    for (const u of units) await this.cpuWeight(u.unit);
    let census: RunnerCensus | undefined;
    for (const u of units) {
      if (this.cooling(u.unit)) continue;
      const show = parseShow(await this.d.systemctl(['show', '-p', 'ActiveState', '-p', 'Result', u.unit]));
      if (show.activeState === 'failed') {
        // (a) a failed unit, started again once its disk has room
        const free = await this.d.freeBytes(u.root);
        const floor = this.d.floorGB() * 1024 ** 3;
        if (free === undefined || free < floor) continue;
        await this.d.systemctl(['reset-failed', u.unit]);
        await this.d.systemctl(['start', u.unit]);
        this.last.set(u.unit, this.d.now());
        this.d.log(`runner units: ${u.unit} (${u.root}) had failed (${show.result || 'no result'}): reset and started, ${(free / 1024 ** 3).toFixed(1)} GB free`);
        continue;
      }
      if (show.activeState !== 'active') continue;
      // (b) a listener stuck busy with no worker. One look is not enough: a job that ends well has no worker for the instant
      // between "Worker finished" and its "completed" line, so the state must hold in every look for STUCK_MS.
      census ??= await this.d.census();
      const root = flat(u.root);
      const l = census.listeners.find((x) => flat(x.root) === root);
      if (!l) continue;
      const since = busySince(this.d.diag(u.root));
      const idle = !l.busy && !census.workers.some((w) => flat(w.root) === root) && !this.d.paused().has(l.pid);
      // (d) an idle listener started before its temp folder drop-in: restarted once, so it and its jobs leave /tmp alone
      const want = tmp.get(u.unit);
      if (want && idle && since === undefined) {
        const had = this.d.startedTmpdir?.(l.pid);
        // w7013: DOTNET_EnableDiagnostics too, when it can be read (unreadable: TMPDIR alone decides, as before)
        const diag = this.d.startedDiag?.(l.pid);
        const diagOff = diag === undefined || diag === '0';
        if (had !== undefined && (had !== want || !diagOff)) {
          const seen = [had !== want ? `TMPDIR=${had ?? '(unset)'}` : '', diagOff ? '' : `DOTNET_EnableDiagnostics=${diag ?? '(unset)'}`].filter(Boolean).join(', ');
          const key = healKey([['TMPDIR', want], ['DOTNET_EnableDiagnostics', '0']], seen);
          // the w5834 restart is for TMPDIR alone, as before; anything after it, or diagnostics alone, is a heal (w7013)
          // once per daemon run, and never for a value a kept restart was already for (w7046)
          const first = !this.firstDone.has(u.unit) && had !== want && healVerdict(this.tmpRestarted.get(u.unit), key, this.d.now()) === 'new';
          const ops = !first && (this.d.opsRunner?.(u.root) ?? false);
          const held = this.d.held?.() ?? false;
          if (held) this.sayOnce(`${u.unit}/held`, `${u.unit} (${u.root}): a load-gate hold has this machine's runners: not restarted for its environment while it lasts`);
          if (!held && !ops && (first || this.healable(u.unit, u.root, want, l.pid, seen, key)) && (await this.tmpRestartable(u.unit, u.root, want, l.pid))) {
            this.firstDone.add(u.unit);
            this.tmpRestarted.set(u.unit, addMark(this.tmpRestarted.get(u.unit), key, this.d.now()));
            await this.saveHeals();
            await this.d.systemctl(['restart', u.unit]);
            this.last.set(u.unit, this.d.now());
            if (first) this.d.log(`runner units: ${u.unit} (${u.root}): idle listener pid ${l.pid} started with ${seen}: restarted for TMPDIR=${want} (w5834)`);
            else this.d.log(`runner units: ${u.unit} (${u.root}): idle listener pid ${l.pid} started with ${seen}, not what this daemon wrote (TMPDIR=${want}, DOTNET_EnableDiagnostics=0): restarted once for it (w7013)`);
            continue;
          }
        }
      }
      // w7320: an idle listener started before its .env named the ci-park hook (the w7315 install): restarted once for it
      if (idle && since === undefined && (await this.hookRestart(u, l.pid))) continue;
      if (!idle || since === undefined) {
        this.workerless.delete(l.pid);
        continue;
      }
      const first = this.workerless.get(l.pid) ?? this.d.now();
      this.workerless.set(l.pid, first);
      if (this.d.now() - first < STUCK_MS || this.d.now() - since < STUCK_MS) continue;
      this.workerless.delete(l.pid);
      await this.d.systemctl(['restart', u.unit]);
      this.last.set(u.unit, this.d.now());
      this.d.log(`runner units: ${u.unit} (${u.root}): listener pid ${l.pid} busy since ${new Date(since).toISOString()} (its log) with no job worker for ${Math.round((this.d.now() - first) / 60_000)} min: restarted`);
    }
  }
}

/** w8348: the state file's name, in the daemon's own temp folder (machine/daemonState.ts). */
export const RUNNER_UNITS_STATE = 'runner-units.json';

/**
 * w7046: where a daemon keeps the restarts for its Linux runners' environments (RunnerUnitsDeps.readHeals). w8348: in
 * <worker root>/tmp-daemon, which no worker writes; it was <worker root>/tmp, which a worker can write (a forged mark there
 * kept a unit from its heal).
 */
export const runnerUnitsStateFile = (workerRoot: string) => daemonStateFile(workerRoot, RUNNER_UNITS_STATE);

/**
 * The kept restarts, by unit. w8348: read once from <worker root>/tmp when tmp-daemon has none (machine/daemonState.ts),
 * and nothing of that old file is taken: a worker may have written it, and a forged mark for one of this daemon's own units
 * (its key can be predicted) kept that unit from its heal (review of w8348). The cost: each unit's heal cap (3 in 24 hours)
 * starts again at the update. Throws on a file that does not parse (loadHeals says so).
 */
export function readUnitHeals(workerRoot: string, log?: (line: string) => void): Record<string, HealMark[]> | undefined {
  const { text, old } = readDaemonState(workerRoot, RUNNER_UNITS_STATE, log);
  if (text === undefined) return undefined; // none kept yet
  if (old) {
    log?.(`runner units: the kept restarts in the old <root>/tmp/${RUNNER_UNITS_STATE} are not taken (a worker can write that file); starting with none (w8348)`);
    writeUnitHeals(workerRoot, {}); // the new place is there now, so the old one is never looked at again
    return {};
  }
  const v = JSON.parse(text) as unknown;
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, HealMark[]>) : undefined;
}

export function writeUnitHeals(workerRoot: string, h: Record<string, HealMark[]>): void {
  // w8340: never through a link planted in the folder; w8348: in tmp-daemon (machine/daemonState.ts writeDaemonState)
  writeDaemonState(workerRoot, RUNNER_UNITS_STATE, JSON.stringify(h));
}

/** writeUnitHeals off the event loop (w11748): for the running daemon. */
export const writeUnitHealsLater = (workerRoot: string, h: Record<string, HealMark[]>): Promise<void> => writeDaemonStateLater(workerRoot, RUNNER_UNITS_STATE, JSON.stringify(h));
