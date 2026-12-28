// w5999: the macOS and Windows CI runners keep their temp files inside the worker root, as machine/runnerUnits.ts (d) does
// for Linux's systemd units (w5834, lothsahn: "under no circumstances should workers write outside of ffw", "And not just
// Windows, Mac and Linux too."). Measured before it: a .NET Runner.Listener or Runner.Worker start leaves
// clr-debug-pipe-<pid>-*-in/out and dotnet-diagnostic-<pid>-*-socket in TMPDIR, on a Mac the per-user /var/folders/.../T/,
// and a Windows job's tools write in %TEMP% (%LOCALAPPDATA%\Temp on C:). ffu #1162 fixed new installs only.
//
// How the runners run (listed read-only, 2026-11-26):
// - macOS (m3: ~/actions-runner, ~/ffu-runner, ~/ffw/ffu-runners/ffu-m3-2): a LaunchAgent each,
//   ~/Library/LaunchAgents/actions.runner.<owner-repo>.<name>.plist (the runner's svc.sh), running <dir>/runsvc.sh, whose
//   node RunnerService.js keeps Runner.Listener alive. The listener's environment is the plist's EnvironmentVariables, read
//   when launchd loads the job: .NET opens its pipes at start, before the listener reads its .env, so only the plist reaches
//   them. Each runner's plist gets TMPDIR (runnerEnvTempDir) and DOTNET_EnableDiagnostics=0 (plutil -replace; the original is
//   kept once under <root>/tmp-daemon/runner-env/, w8340), and a job launchd loaded without them is reloaded once while its listener is
//   idle: launchctl bootout, then bootstrap. The plist is outside ffw (it is the runner service's own configuration).
// - Windows (LothDesktop: V:\ffw\ffu-runners\ffu-lothdesktop-1, -2; BEAST: its ffu runners): a scheduled task each,
//   `conhost --headless cmd /c cd /d <dir> && run.cmd` (ffu tools/ci-runners/install-ffu-runner.ps1). Runner.Listener reads
//   <dir>\.env into its own environment at start (src/Runner.Listener/Program.cs LoadAndSetEnv, runner 2.338.2: every line in
//   order, so the last one of a key wins), and its workers and their jobs inherit it. So .env gets TEMP, TMP, TMPDIR and
//   DOTNET_EnableDiagnostics=0, and a listener started before .env last changed is relaunched once while idle: it is ended
//   with exit code 2, which run-helper.cmd answers with "retryable error, re-launch runner in 5 seconds" and run.cmd with a
//   new listener in the same task, which reads the new .env. A listener ended that way leaves its GitHub session behind: the
//   new one is refused "A session for this runner already exists" and retries every 30 s for up to 4 minutes, then exits 5
//   and run.cmd stops (MessageListener.cs _sessionConflictRetryLimit). On LothDesktop on 2026-11-02 two such conflicts
//   cleared in 1.5 and 2.5 minutes (ffu-lothdesktop-1/_diag/Runner_20261102-214855-utc.log, -2's Runner_20261102-214156).
//
// Recovery needs nobody (lothsahn's lockout rule): every runner restarted is kept in <root>/tmp-daemon/runner-env.json (w8340) before its
// restart, and until it is seen back for RESTART_SETTLE_MS (past those 4 minutes) the daemon looks each pass: one gone for
// two looks (an unloaded launchd job; no listener for that folder) is started again (launchctl bootstrap; its scheduled task
// or run.cmd, machine/hostGuard.ts runnerRestartScript), every START_EVERY_MS, never while a hold has the machine's runners,
// for up to GIVE_UP_MS. A runner is restarted at most once for a temp folder, also across daemon restarts (the state file);
// never while a worker runs under it, its log says busy, a bench turn or the load gate holds it suspended, or it cooled
// less than COOLDOWN_MS. An operations runner (ff-ops-runner, the deploy route) gets its configuration but is never
// restarted: it takes it at its next start. Every failure is said once and changes nothing else: no agent waits on this.
import { twinRuns } from './runnerPlace.ts';
import { offLoop } from '../server/fsChecks.ts';
import { writeOwnFileLater } from './daemonState.ts';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from './benchRunners.ts';
import { runnerRestartScript, startedText } from './hostGuard.ts';
import { pointedRoot } from './runnerPointer.ts';
import { REGULAR_READ_CAP, isLink, openRegular, ownFolderUnder, presentAt, writeFresh } from '../server/fsLink.ts';
import { HOOK_ENV_VAR, type HookEnv, type HookRestartMode, hookSeenText, startedBeforeEnv } from './hookRestart.ts';
import { HEALS_PER_DAY, HEAL_WARN_TAIL, type HealMark, type RunnerHealMode, addMark, healKey, healVerdict } from './runnerHeal.ts';
import { COOLDOWN_MS, busySince } from './runnerUnits.ts';

export type EnvPlatform = 'darwin' | 'win32';

export interface EnvRunner {
  /** macOS: the launchd job's label; Windows: the runner folder's name. */
  name: string;
  /** The runner folder (Windows: with backslashes). */
  root: string;
  /** macOS: the LaunchAgent plist that runs it. */
  plist?: string;
}

/** A runner restarted for its temp folder, kept until it is seen back (recovery). */
export interface RestartEntry {
  name: string;
  root: string;
  plist?: string;
  at: number;
  pid: number;
  /** The last time recovery started it again: the settle and first-look clocks count from it (a second exit 5). */
  startedAt?: number;
  /** w8340: read from the old state file in <root>/tmp, which a worker can write: started only for a runner runners() reports. */
  old?: boolean;
}

export interface RunnerEnvState {
  /** Runners restarted and not yet seen back for RESTART_SETTLE_MS. */
  restarting: RestartEntry[];
  /** The temp folder each runner was restarted once for: a later restart for it is a heal (w7013). */
  done: Record<string, string>;
  /** w7013: the heals of each runner (machine/runnerHeal.ts): never twice for one key, at most HEALS_PER_DAY in 24 h. */
  healed?: Record<string, HealMark[]>;
  /** w8040: when each runner with no listener was started again by revive(), ms: at most REVIVES_PER_DAY in 24 h. */
  revived?: Record<string, number[]>;
}

/** Wait this long after a restart before a runner that is not there counts as gone (run-helper.cmd waits 5 s). */
export const FIRST_LOOK_MS = 60_000;
/** A restarted runner seen back this long after its restart is back for good (a session conflict ends it at 4 min). */
export const RESTART_SETTLE_MS = 6 * 60_000;
/** A gone runner is started again at most this often. */
export const START_EVERY_MS = 10 * 60_000;
/** After this the daemon stops starting a runner it restarted, and says so. */
export const GIVE_UP_MS = 24 * 3_600_000;
/**
 * w8040: a registered runner found with no listener (that this daemon did not stop) is started again at most this many
 * times in 24 h: one that dies at every start (a removed registration, a broken folder) is left for a person after that.
 */
export const REVIVES_PER_DAY = 4;

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
export const sameRoot = (a: string, b: string, platform: EnvPlatform) =>
  platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);

/**
 * A runner's temp folder: <runner folder>/_tmp inside the worker root, else <root>/runner-tmp/<folder name> (m3's
 * ~/actions-runner and ~/ffu-runner sit outside ffw). The folder name, not the launchd label, keeps a Unix socket path in
 * it under macOS's 104 bytes. Undefined with no worker root.
 */
export function runnerEnvTempDir(root: string, workerRoot: string | undefined, platform: EnvPlatform): string | undefined {
  if (!workerRoot) return undefined;
  const r = norm(workerRoot);
  const x = norm(root);
  const inside = platform === 'win32' ? x.toLowerCase().startsWith(`${r.toLowerCase()}/`) : x.startsWith(`${r}/`);
  const out = inside ? `${x}/_tmp` : `${r}/runner-tmp/${path.posix.basename(x)}`;
  return platform === 'win32' ? out.replace(/\//g, '\\') : out;
}

/**
 * w9116: how long a listener waits for a new Runner.Worker to take its job message (runner 2.338.2 JobDispatcher.cs: 30 s
 * by default, GITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT clamped to 30..300). Past it the listener kills the worker and tells
 * GitHub nothing ("not finish the job request since the job haven't run on worker at all"), so the job fails when its
 * 10-minute lock lapses, with no steps and a BlobNotFound log. Measured on BEAST's ffu-beast-2: 47 such kills from
 * 2026-11-23 to 12-13 (Runner_*.log "Job request message sending for job ... been cancelled, kill running worker"), the
 * worker's own log stopping after 4 HostContext lines while the loaded machine took 6 s to start the process.
 */
export const CHANNEL_TIMEOUT_S = '300';

/** The environment a runner gets: Windows' .NET and tools read TMP and TEMP, macOS's TMPDIR; every one the channel timeout. */
export function wantedEnv(tmp: string, platform: EnvPlatform): [string, string][] {
  const tail: [string, string][] = [['DOTNET_EnableDiagnostics', '0'], ['GITHUB_ACTIONS_RUNNER_CHANNEL_TIMEOUT', CHANNEL_TIMEOUT_S]];
  return platform === 'win32' ? [['TEMP', tmp], ['TMP', tmp], ['TMPDIR', tmp], ...tail] : [['TMPDIR', tmp], ...tail];
}

const keyOf = (k: string, platform: EnvPlatform) => (platform === 'win32' ? k.toUpperCase() : k);

/** Whether `have` holds every wanted value (Windows' variable names are not case sensitive). */
export function hasEnv(have: Map<string, string>, want: [string, string][], platform: EnvPlatform): boolean {
  const h = new Map([...have].map(([k, v]) => [keyOf(k, platform), v]));
  return want.every(([k, v]) => h.get(keyOf(k, platform)) === v);
}

/** The values a .env sets, as LoadAndSetEnv reads it: KEY=VALUE lines in order, the last one of a key winning. */
export function envFileValues(text: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of (text ?? '').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) m.set(line.slice(0, i), line.slice(i + 1));
  }
  return m;
}

/** A .env with the wanted values: the first line of each wanted key rewritten, its later ones dropped, a missing one added. */
export function withEnv(text: string | undefined, want: [string, string][], platform: EnvPlatform): string {
  const eol = text === undefined ? (platform === 'win32' ? '\r\n' : '\n') : text.includes('\r\n') ? '\r\n' : '\n';
  const lines = (text ?? '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const wanted = new Map(want.map(([k, v]) => [keyOf(k, platform), `${k}=${v}`]));
  const placed = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const i = line.indexOf('=');
    const k = i > 0 ? keyOf(line.slice(0, i), platform) : undefined;
    if (k === undefined || !wanted.has(k)) out.push(line);
    else if (!placed.has(k)) {
      out.push(wanted.get(k)!);
      placed.add(k);
    }
  }
  for (const [k, line] of wanted) if (!placed.has(k)) out.push(line);
  return out.join(eol) + eol;
}

/**
 * The runner a LaunchAgent runs (its plist as `plutil -convert json`): ProgramArguments[0] is <dir>/runsvc.sh, or the
 * standard start file pointed at <dir> (w7181: [<host>/runner-start/start-runner.sh, <dir>, runsvc.sh], machine/
 * runnerStart.ts), and <dir> holds .runner.
 */
export function plistRunner(json: unknown, file: string, exists: (p: string) => boolean = fs.existsSync): EnvRunner | undefined {
  const j = json as { Label?: unknown; ProgramArguments?: unknown };
  const args: unknown[] = Array.isArray(j?.ProgramArguments) ? j.ProgramArguments : [];
  const exe = args[0];
  if (typeof j?.Label !== 'string' || typeof exe !== 'string') return undefined;
  const root = path.posix.basename(exe) === 'runsvc.sh' ? path.posix.dirname(exe) : pointedRoot(args, 'runsvc.sh');
  return root && exists(path.posix.join(root, '.runner')) ? { name: j.Label, root, plist: file } : undefined;
}

/** The plist's EnvironmentVariables (string values only). */
export function plistEnv(json: unknown): Map<string, string> {
  const e = (json as { EnvironmentVariables?: unknown })?.EnvironmentVariables;
  const m = new Map<string, string>();
  if (e && typeof e === 'object') for (const [k, v] of Object.entries(e)) if (typeof v === 'string') m.set(k, v);
  return m;
}

/**
 * The environment launchd loaded for a job: the `environment = {` block of `launchctl print gui/<uid>/<label>` (not its
 * "default" or "inherited" ones). Undefined when there is no such block: a runner's plist always sets ACTIONS_RUNNER_SVC,
 * so that is output this cannot read, and nothing is restarted on it.
 */
export function launchctlEnv(print: string | undefined): Map<string, string> | undefined {
  const lines = (print ?? '').split('\n');
  const start = lines.findIndex((l) => /^\tenvironment = \{\s*$/.test(l));
  if (start < 0) return undefined;
  const m = new Map<string, string>();
  for (const l of lines.slice(start + 1)) {
    if (/^\t\}/.test(l)) return m;
    const x = /^\t\t(\S+) => (.*)$/.exec(l);
    if (x) m.set(x[1], x[2]);
  }
  return undefined;
}

export interface RunnerEnvDeps {
  platform: EnvPlatform;
  /** The runners: macOS from ~/Library/LaunchAgents; Windows from the census and <root>/ffu-runners (owns picks this instance's). */
  runners(census: RunnerCensus): Promise<EnvRunner[]>;
  /** The runner's temp folder (runnerEnvTempDir), made; undefined with no worker root. */
  tempDir(r: EnvRunner): string | undefined;
  /** Its configured environment: macOS the plist's EnvironmentVariables, Windows its .env (empty with none); undefined: unreadable. */
  configured(r: EnvRunner): Promise<Map<string, string> | undefined>;
  /** w11484: more wanted values for this runner, given what it has (Windows: runnerConsoleHook.ts). */
  extraEnv?(r: EnvRunner, have: Map<string, string>): Promise<[string, string][]>;
  /** Writes the wanted values into that configuration (the original kept once). */
  configure(r: EnvRunner, want: [string, string][]): Promise<void>;
  /** Whether the running listener has the configured environment; undefined when that cannot be read. */
  current(r: EnvRunner, pid: number, want: [string, string][]): Promise<boolean | undefined>;
  /**
   * w7013: what the running listener has instead, as a stable text (macOS: the loaded values of the wanted keys that differ;
   * Windows: when .env last changed after the listener started); undefined when that cannot be read. A heal is keyed by it.
   */
  seen?(r: EnvRunner, pid: number, want: [string, string][]): Promise<string | undefined>;
  /** w7013: daemon.json runnerEnvHeal (machine/runnerHeal.ts runnerHealMode), read at every look; unset: "warn". */
  healMode?(): RunnerHealMode;
  /** w7320, macOS: daemon.json ciHookRestart (machine/hookRestart.ts hookRestartMode), read at every look; no dep: "off". */
  hookRestartMode?(): HookRestartMode;
  /** w7320: the job-started hook a runner's .env names and when .env last changed (hookRestart.ts readHookEnv). */
  hookEnv?(root: string): HookEnv | undefined | Promise<HookEnv | undefined>;
  /** w7320: when a process started, ms (hookRestart.ts darwinStartedAt); undefined when unreadable. */
  startedAt?(pid: number): Promise<number | undefined>;
  /** Why the runner must not be restarted here (a Windows service), or undefined. */
  unrestartable?(r: EnvRunner, pid: number): Promise<string | undefined>;
  /** Restarts it with its configuration: macOS bootout and bootstrap; Windows its listener ended with exit code 2. */
  restart(r: EnvRunner, pid: number): Promise<void>;
  /** Whether it is there: macOS its job loaded; Windows a listener for its folder in the census. */
  alive(r: EnvRunner, census: RunnerCensus): Promise<boolean>;
  /** Starts a runner that is gone: macOS launchctl bootstrap; Windows its scheduled task or run.cmd. Answers what it did. */
  start(r: EnvRunner): Promise<string>;
  /** A hold has this machine's runners now (machine/loadRunners.ts), or it stopped this one: it is not started. */
  held(r: EnvRunner): boolean;
  /** An operations runner (ff-ops-runner): configured, never restarted. */
  opsRunner(root: string): boolean;
  /** w6853: whether this instance owns the runner (machine/runnerOwner.ts; true for every runner under daemon.json runnerOwnership "warn"); one it does not is neither configured nor restarted (a restart it made is still recovered). */
  owns?(root: string): boolean;
  /**
   * w8040: whether a registered runner with no listener is started again (revive()): "enforce" starts it, "warn" says it
   * would, "off" or absent does nothing (Windows wires daemon.json runnerEnvHeal; macOS has launchd's KeepAlive, Linux
   * runnerUnits.ts).
   */
  reviveMode?(): RunnerHealMode;
  /** w8040: the GitHub runner name in the folder's .runner (runnerPlace.ts readRegistration); undefined when unreadable. */
  agentName?(root: string): string | undefined | Promise<string | undefined>;
  /** w8040: whether a runner move (runnerPlace.ts, runnerMove.ts) under way names this folder: revive() leaves it to the move. */
  moving?(root: string): boolean | Promise<boolean>;
  census(): Promise<RunnerCensus>;
  diag(root: string): string | undefined;
  paused(): Set<number>;
  readState(): RunnerEnvState | undefined;
  writeState(s: RunnerEnvState): unknown;
  log(text: string): void;
  now(): number;
}

export class RunnerEnv {
  private readonly d: RunnerEnvDeps;
  private ticking = false;
  private said = new Set<string>();
  private last = new Map<string, number>();
  /** Looks in a row a restarted runner was not there. */
  private misses = new Map<string, number>();
  /** Listener pids already seen with the wanted environment: not asked again. */
  private ok = new Set<number>();

  constructor(d: RunnerEnvDeps) {
    this.d = d;
  }

  /** w7315: another stage changed a runner's .env (the ci-park hook install): every listener is asked again. */
  recheck(): void {
    this.ok.clear();
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.step();
    } catch (e) {
      this.d.log(`runner env: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  private sayOnce(key: string, text: string) {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.d.log(`runner env: ${text} (w5999)`);
  }

  /** Whether a restart of this folder is under way (w7019's move leaves the runner alone meanwhile). */
  restarting(root: string): boolean {
    return this.state().restarting.some((e) => sameRoot(e.root, root, this.d.platform));
  }

  private state(): RunnerEnvState {
    const s = this.d.readState();
    const healed = s?.healed && typeof s.healed === 'object' ? s.healed : undefined;
    const revived = s?.revived && typeof s.revived === 'object' ? s.revived : undefined;
    return {
      restarting: Array.isArray(s?.restarting) ? s.restarting : [],
      done: s?.done && typeof s.done === 'object' ? s.done : {},
      ...(healed ? { healed } : {}),
      ...(revived ? { revived } : {}),
    };
  }

  private async save(s: RunnerEnvState) {
    try {
      await this.d.writeState(s);
    } catch (e) {
      this.sayOnce('state', `could not write its state (${(e as Error).message})`);
    }
  }

  /** The runners it restarted that are gone are started again (recovery); one back past RESTART_SETTLE_MS is done. */
  private async recover(s: RunnerEnvState, census: RunnerCensus): Promise<boolean> {
    let changed = false;
    const now = this.d.now();
    // w8340 review: an entry carried over from the old state file in <root>/tmp (old), a folder a worker can write, is acted
    // on only for a runner runners() reports (the LaunchAgents plists on macOS, the registered runner folders on Windows)
    // with the same name, root and plist: a forged entry is never a way to start what it names. Entries written to
    // tmp-daemon, which no worker writes, keep w6853's rule (a runner of another instance this one restarted is started).
    // One that names no runner it knows is dropped at once (it would otherwise hold off the move, revive and step for that
    // root); runners() throwing leaves them for the next look (their times are clamped to the migration's, migrateOldState,
    // so GIVE_UP_MS still ends them). Neither runners() throws for a folder it cannot read or a plist plutil fails on: it
    // leaves that runner out, so a real restart moved over in that look is dropped, not started (named in
    // docs/self-recovery.md).
    let known: EnvRunner[] | undefined;
    if (s.restarting.some((e) => e.old)) {
      try {
        known = await this.d.runners(census);
      } catch (err) {
        this.sayOnce('recover/runners', `could not list its runners to recover (${(err as Error).message})`);
      }
    }
    const p = this.d.platform;
    for (const e of [...s.restarting]) {
      if (e.old && !known) {
        if (now - e.at > GIVE_UP_MS) {
          s.restarting = s.restarting.filter((x) => x !== e);
          changed = true;
        }
        continue;
      }
      const r: EnvRunner | undefined = !e.old
        ? { name: e.name, root: e.root, ...(e.plist ? { plist: e.plist } : {}) }
        : known?.find((k) => k.name === e.name && sameRoot(k.root, e.root, p) && (k.plist ?? '') === (e.plist ?? ''));
      if (!r) {
        this.d.log(`runner env: ${e.name} (${e.root}) was in the old state file's restart list but is no runner it knows: dropped, not started (w8340)`);
        s.restarting = s.restarting.filter((x) => x !== e);
        changed = true;
        continue;
      }
      // w6853: a runner this daemon restarted is brought back by it even if it is not its own: it is the one that stopped it
      let alive = false;
      try {
        alive = await this.d.alive(r, census);
      } catch (err) {
        this.sayOnce(`${e.name}/alive`, `${e.name}: could not tell whether it runs (${(err as Error).message})`);
        continue;
      }
      const last = Math.max(e.at, e.startedAt ?? 0);
      if (alive) {
        this.misses.delete(e.name);
        if (now - last >= RESTART_SETTLE_MS) {
          s.restarting = s.restarting.filter((x) => x !== e);
          changed = true;
          this.d.log(`runner env: ${e.name} (${e.root}) is back after its restart for its temp folder (w5999)`);
        }
        continue;
      }
      if (now - last < FIRST_LOOK_MS) continue;
      const n = (this.misses.get(e.name) ?? 0) + 1;
      this.misses.set(e.name, n);
      if (n < 2 || this.d.held(r)) continue;
      if (now - e.at > GIVE_UP_MS) {
        s.restarting = s.restarting.filter((x) => x !== e);
        changed = true;
        this.d.log(`runner env: ${e.name} (${e.root}) is still not running ${Math.round((now - e.at) / 3_600_000)} h after its restart for its temp folder: no longer started by this (w5999)`);
        continue;
      }
      if (e.startedAt !== undefined && now - e.startedAt < START_EVERY_MS) continue;
      e.startedAt = now;
      this.misses.delete(e.name);
      changed = true;
      try {
        const how = await this.d.start(r);
        this.d.log(`runner env: ${e.name} (${e.root}) was not running after its restart for its temp folder: ${startedText(how)} (w5999)`);
      } catch (err) {
        this.d.log(`runner env: ${e.name} (${e.root}) was not running after its restart for its temp folder; starting it failed: ${(err as Error).message} (w5999)`);
      }
    }
    return changed;
  }

  /**
   * w8040: a runner registered in a folder this daemon looks after (runners(): on Windows every <root>/ffu-runners/<dir>
   * with .runner) that has no listener for two looks in a row is started again with its scheduled task or run.cmd
   * (hostGuard.ts runnerRestartScript, which refuses when a listener or job already runs from it), every START_EVERY_MS,
   * at most REVIVES_PER_DAY in 24 h. On 2026-12-03 ffu-beast-2's listener and job were ended together at 19:36Z after a
   * cancelled job's hook, and the runner stayed offline 5.6 h through two daemon restarts: recover() starts only the runners
   * this daemon restarted itself, and nothing else on Windows starts a dead one before the next logon. Never a runner a
   * restart of this daemon's is under way for (recover()'s), one a hold has, a Windows service, one a move names, one whose
   * job still runs, or one whose registration (its .runner name) has a listener in another folder.
   */
  private async revive(s: RunnerEnvState, census: RunnerCensus, runners: EnvRunner[]): Promise<boolean> {
    const mode = this.d.reviveMode?.() ?? 'off';
    if (mode === 'off') return false;
    const p = this.d.platform;
    const now = this.d.now();
    let changed = false;
    for (const r of runners) {
      const key = `revive:${r.name}`;
      const miss = () => this.misses.delete(key);
      if (census.listeners.some((l) => sameRoot(l.root, r.root, p))) {
        miss();
        this.said.delete(`${r.name}/revive-capped`);
        continue;
      }
      if (s.restarting.some((e) => sameRoot(e.root, r.root, p))) { miss(); continue; }
      if (census.workers.some((w) => sameRoot(w.root, r.root, p))) { miss(); continue; }
      if (this.d.held(r) || (await this.d.moving?.(r.root)) || this.d.held(r)) { miss(); continue; }
      const name = await this.d.agentName?.(r.root);
      if (name && (await twinRuns(census.listeners, (l) => !sameRoot(l.root, r.root, p), name, (root) => this.d.agentName?.(root)))) {
        miss();
        this.sayOnce(`${r.name}/revive-twin`, `${r.name} (${r.root}) has no listener, but its registration ${name} runs from another folder: not started (w8040)`);
        continue;
      }
      const n = (this.misses.get(key) ?? 0) + 1;
      this.misses.set(key, n);
      if (n < 2) continue;
      const why = await this.d.unrestartable?.(r, 0);
      if (why) {
        this.sayOnce(`${r.name}/revive-unrestartable`, `${r.name} (${r.root}) has no listener: ${why}: not started by this (w8040)`);
        continue;
      }
      const marks = (s.revived?.[r.name] ?? []).filter((t) => typeof t === 'number' && now - t < 24 * 3_600_000);
      if (marks.length && now - Math.max(...marks) < START_EVERY_MS) continue;
      if (marks.length >= REVIVES_PER_DAY) {
        this.sayOnce(`${r.name}/revive-capped`, `${r.name} (${r.root}) has no listener, but it was started again ${REVIVES_PER_DAY} times in 24 h: left for a person (w8040)`);
        continue;
      }
      if (mode === 'warn') {
        this.sayOnce(`${r.name}/revive-warn`, `${r.name} (${r.root}) has no listener for ${n} looks: would start it again (daemon.json runnerEnvHeal "warn") (w8040)`);
        continue;
      }
      (s.revived ??= {})[r.name] = [...marks, now];
      changed = true;
      miss();
      try {
        const how = await this.d.start(r);
        this.d.log(`runner env: ${r.name} (${r.root}) had no listener for ${n} looks: ${startedText(how, 'started again')} (w8040)`);
      } catch (err) {
        this.d.log(`runner env: ${r.name} (${r.root}) had no listener for ${n} looks; starting it again failed: ${(err as Error).message} (w8040)`);
      }
    }
    return changed;
  }

  /**
   * w7013: whether a listener whose one restart for this temp folder is used may be healed: what it has instead read (seen),
   * not already restarted for, under HEALS_PER_DAY, and daemon.json runnerEnvHeal "enforce" ("warn" says so once per key).
   */
  private async healable(r: EnvRunner, pid: number, want: [string, string][], s: RunnerEnvState): Promise<{ key: string; seen: string } | undefined> {
    const heal = (key: string, text: string) => {
      if (this.said.has(key)) return;
      this.said.add(key);
      this.d.log(`runner units: ${r.name} (${r.root}): ${text}`);
    };
    let seen: string | undefined;
    try {
      seen = await this.d.seen?.(r, pid, want);
    } catch {
      seen = undefined;
    }
    if (seen === undefined) {
      heal(`${r.name}/seen`, `could not read what listener pid ${pid} has instead of ${wantText(want)}: not restarted for it (w7013)`);
      return undefined;
    }
    const key = healKey(want, seen);
    const v = healVerdict(s.healed?.[r.name], key, this.d.now());
    if (v === 'again') {
      heal(`${r.name}/again/${key}`, `listener pid ${pid} still has ${seen} after its restart for it: left running (w7013)`);
      return undefined;
    }
    if (v === 'capped') {
      heal(`${r.name}/capped/${key}`, `listener pid ${pid} has ${seen}, but it was restarted ${HEALS_PER_DAY} times in 24 h for its environment: left running (w7013)`);
      return undefined;
    }
    const mode = this.d.healMode?.() ?? 'warn';
    if (mode === 'off') return undefined;
    if (mode === 'warn') {
      heal(`${r.name}/warn/${key}`, `idle listener pid ${pid} has ${seen}, not what this daemon wrote (${wantText(want)}): would restart it once (${HEAL_WARN_TAIL})`);
      return undefined;
    }
    return { key, seen };
  }

  /**
   * w7320: restarts an idle macOS listener (the caller's look) once that started before its .env last changed while .env names
   * a job-started hook: as the temp folder restart (never an operations runner, a service or under a hold; a fresh look first;
   * kept in the state for recovery), never twice for one .env change and under HEALS_PER_DAY, only under daemon.json
   * ciHookRestart "enforce" ("warn" says it would, once). Answers whether it restarted it.
   */
  private async hookRestart(r: EnvRunner, pid: number, s: RunnerEnvState): Promise<boolean> {
    const mode = this.d.hookRestartMode?.() ?? 'off';
    if (mode === 'off') return false;
    const env = await this.d.hookEnv?.(r.root);
    if (!env) return false;
    const say = (k: string, text: string) => {
      if (this.said.has(k)) return;
      this.said.add(k);
      this.d.log(`runner env: ${r.name} (${r.root}): ${text} (w7320)`);
    };
    let started: number | undefined;
    try {
      started = await this.d.startedAt?.(pid);
    } catch {
      started = undefined;
    }
    if (started === undefined) {
      say(`${r.name}/hook-started/${pid}`, `could not read when listener pid ${pid} started: not restarted for its ci-park hook`);
      return false;
    }
    if (!startedBeforeEnv(started, env)) return false;
    const seen = hookSeenText(env);
    if (this.d.opsRunner(r.root)) {
      say(`${r.name}/hook-ops`, `an operations runner: not restarted, it takes its ci-park hook at its next start`);
      return false;
    }
    const why = await this.d.unrestartable?.(r, pid);
    if (why) {
      say(`${r.name}/hook-unrestartable`, `${why}: not restarted for its ci-park hook`);
      return false;
    }
    if (this.d.held(r)) {
      say(`${r.name}/hook-held`, `a load-gate hold has this machine's runners: not restarted for its ci-park hook while it lasts`);
      return false;
    }
    const key = healKey([[HOOK_ENV_VAR, env.value]], seen);
    const v = healVerdict(s.healed?.[r.name], key, this.d.now());
    if (v === 'again') {
      say(`${r.name}/hook-again/${key}`, `listener pid ${pid} started before ${seen} after its restart for it: left running`);
      return false;
    }
    if (v === 'capped') {
      say(`${r.name}/hook-capped/${key}`, `listener pid ${pid}: ${seen}, but it was restarted ${HEALS_PER_DAY} times in 24 h for its environment: left running`);
      return false;
    }
    if (mode === 'warn') {
      say(`${r.name}/hook-warn/${key}`, `idle listener pid ${pid}: ${seen}: would restart it once so it reads its ci-park hook (warn-only: daemon.json ciHookRestart)`);
      return false;
    }
    // a fresh look just before it (w5884 N1): a bench turn may have paused it, or a job started, since the pass's census
    const again = this.idle(r, await this.d.census());
    if (!again || again.pid !== pid) return false;
    (s.healed ??= {})[r.name] = addMark(s.healed[r.name], key, this.d.now());
    s.restarting.push({ name: r.name, root: r.root, ...(r.plist ? { plist: r.plist } : {}), at: this.d.now(), pid });
    await this.save(s); // before the restart: a daemon that dies in it still starts the runner again
    this.last.set(r.name, this.d.now());
    try {
      await this.d.restart(r, pid);
      this.d.log(`runner env: ${r.name} (${r.root}): idle listener pid ${pid}: ${seen}: restarted once so it reads its ci-park hook (w7320)`);
    } catch (e) {
      this.d.log(`runner env: ${r.name} (${r.root}): restarting idle listener pid ${pid} for its ci-park hook failed: ${(e as Error).message}; started again if it is gone (w7320)`);
    }
    return true;
  }

  private idle(r: EnvRunner, c: RunnerCensus): { pid: number } | undefined {
    const p = this.d.platform;
    const l = c.listeners.find((x) => sameRoot(x.root, r.root, p));
    if (!l || l.busy || c.workers.some((w) => sameRoot(w.root, r.root, p)) || this.d.paused().has(l.pid)) return undefined;
    return busySince(this.d.diag(r.root)) === undefined ? { pid: l.pid } : undefined;
  }

  private async step() {
    const census = await this.d.census();
    const s = this.state();
    let changed = await this.recover(s, census);
    const runners = (await this.d.runners(census)).filter((r) => this.d.owns?.(r.root) ?? true);
    if (await this.revive(s, census, runners)) {
      await this.save(s);
      changed = false;
    }
    for (const r of runners) {
      const tmp = (() => {
        try {
          return this.d.tempDir(r);
        } catch (e) {
          this.sayOnce(`${r.name}/tmp`, `${r.name}: could not make its temp folder (${(e as Error).message})`);
          return undefined;
        }
      })();
      if (!tmp) continue;
      let have: Map<string, string> | undefined;
      try {
        have = await this.d.configured(r);
      } catch (e) {
        this.sayOnce(`${r.name}/read`, `${r.name} (${r.root}): could not read its configuration (${(e as Error).message})`);
        continue;
      }
      if (!have) continue;
      const want = [...wantedEnv(tmp, this.d.platform), ...((await this.d.extraEnv?.(r, have)) ?? [])];
      if (!hasEnv(have, want, this.d.platform)) {
        try {
          await this.d.configure(r, want);
          this.said.delete(`${r.name}/write`);
          this.ok.clear(); // a listener seen with the old values is asked again (w7013)
          this.d.log(`runner env: ${r.name} (${r.root}): wrote ${want.map(([k, v]) => `${k}=${v}`).join(', ')} into ${r.plist ?? '.env'} (w5999)`);
        } catch (e) {
          this.sayOnce(`${r.name}/write`, `${r.name} (${r.root}): could not write its configuration (${(e as Error).message})`);
        }
        continue; // the restart, if one is needed, is the next pass's
      }
      // an idle listener started without it: restarted once; a later mismatch is a heal (w7013)
      if (s.restarting.some((e) => e.name === r.name)) continue;
      const once = s.done[r.name] === tmp;
      const t = this.last.get(r.name);
      if (t !== undefined && this.d.now() - t < COOLDOWN_MS) continue;
      const l = this.idle(r, census);
      if (!l) continue;
      // w7320: macOS reads .env only at a listener's start too, and its check above is the plist's: an idle listener started
      // before .env named the ci-park hook (the w7315 install) is restarted once for it (Windows' current() already covers it)
      if (this.d.platform === 'darwin' && (await this.hookRestart(r, l.pid, s))) continue;
      if (this.ok.has(l.pid)) continue;
      let cur: boolean | undefined;
      try {
        cur = await this.d.current(r, l.pid, want);
      } catch (e) {
        cur = undefined;
        this.sayOnce(`${r.name}/current`, `${r.name}: could not read its listener's environment (${(e as Error).message}): not restarted for it`);
      }
      if (cur === true) this.ok.add(l.pid);
      if (cur !== false) {
        if (cur === undefined) this.sayOnce(`${r.name}/current`, `${r.name}: could not tell whether listener pid ${l.pid} has its temp folder: not restarted for it`);
        continue;
      }
      if (this.d.opsRunner(r.root)) {
        this.sayOnce(`${r.name}/ops`, `${r.name} (${r.root}) is an operations runner: not restarted, it takes TMPDIR=${tmp} at its next start`);
        continue;
      }
      const why = await this.d.unrestartable?.(r, l.pid);
      if (why) {
        this.sayOnce(`${r.name}/unrestartable`, `${r.name} (${r.root}): ${why}: not restarted for its temp folder`);
        continue;
      }
      // w7046: a just-started listener, or one resumed for its reconnect, is neither paused nor busy: a hold still keeps it
      if (this.d.held(r)) {
        this.sayOnce(`${r.name}/held`, `${r.name} (${r.root}): a load-gate hold has this machine's runners: not restarted for its environment while it lasts (w7013)`);
        continue;
      }
      const heal = once ? await this.healable(r, l.pid, want, s) : undefined;
      if (once && !heal) continue;
      // a fresh look just before it: the pass's census can be seconds old (w5884 N1), a bench turn may have paused it
      const fresh = await this.d.census();
      const again = this.idle(r, fresh);
      if (!again || again.pid !== l.pid) continue;
      // every restart for its environment counts toward HEALS_PER_DAY, the first too (as on Linux)
      (s.healed ??= {})[r.name] = addMark(s.healed[r.name], heal ? heal.key : healKey(want, 'first restart'), this.d.now());
      if (!heal) s.done[r.name] = tmp;
      s.restarting.push({ name: r.name, root: r.root, ...(r.plist ? { plist: r.plist } : {}), at: this.d.now(), pid: l.pid });
      await this.save(s); // before the restart: a daemon that dies in it still starts the runner again
      changed = false;
      this.last.set(r.name, this.d.now());
      try {
        await this.d.restart(r, l.pid);
        if (heal) this.d.log(`runner units: ${r.name} (${r.root}): idle listener pid ${l.pid} has ${heal.seen}, not what this daemon wrote (${wantText(want)}): restarted once for it (w7013)`);
        else this.d.log(`runner env: ${r.name} (${r.root}): idle listener pid ${l.pid} started without TMPDIR=${tmp}: restarted once for it (w5999)`);
      } catch (e) {
        this.d.log(`runner ${heal ? 'units' : 'env'}: ${r.name} (${r.root}): restarting idle listener pid ${l.pid} for its ${heal ? 'environment' : 'temp folder'} failed: ${(e as Error).message}; started again if it is gone (${heal ? 'w7013' : 'w5999'})`);
      }
    }
    if (changed) await this.save(s);
  }
}

const wantText = (want: [string, string][]) => want.map(([k, v]) => `${k}=${v}`).join(', ');

/** What a loaded environment has instead of the wanted values (the differing keys, "(unset)" for a missing one), or "". */
export function seenText(have: Map<string, string>, want: [string, string][], platform: EnvPlatform): string {
  const h = new Map([...have].map(([k, v]) => [keyOf(k, platform), v]));
  return want
    .filter(([k, v]) => h.get(keyOf(k, platform)) !== v)
    .map(([k]) => `${k}=${h.get(keyOf(k, platform)) ?? '(unset)'}`)
    .join(', ');
}

/**
 * TerminateProcess(pid, code) of one process of this user's, as a PowerShell script (exit code 2: run-helper.cmd relaunches;
 * 0: it stops for good, w7019's move).
 */
export function winRelaunchScript(pid: number, code: 0 | 2 = 2): string {
  if (!Number.isInteger(pid) || pid <= 4) throw new Error(`pid ${pid} is not a listener to relaunch`);
  return [
    `Add-Type -TypeDefinition @'`,
    `using System; using System.Runtime.InteropServices;`,
    `public static class FFRelaunch {`,
    `  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, int p);`,
    `  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);`,
    `  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);`,
    `  public static string Run(int pid) {`,
    `    IntPtr h = OpenProcess(0x0001, false, pid);`,
    `    if (h == IntPtr.Zero) return "OpenProcess failed: error " + Marshal.GetLastWin32Error();`,
    `    try { return TerminateProcess(h, ${code}) ? "" : "TerminateProcess failed: error " + Marshal.GetLastWin32Error(); }`,
    `    finally { CloseHandle(h); }`,
    `  }`,
    `}`,
    `'@`,
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    `if (-not $p -or $p.ProcessName -ne 'Runner.Listener') { [Console]::Error.Write('pid ${pid} is not a Runner.Listener now'); exit 3 }`,
    `$r = [FFRelaunch]::Run(${pid}); if ($r) { [Console]::Error.Write($r); exit 4 }`,
  ].join('\n');
}

/** The UTC start time of one process, as a PowerShell script (Windows' census carries none). */
export function winStartTimeScript(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 4) throw new Error(`pid ${pid} is not a process`);
  return `$p = Get-Process -Id ${pid} -ErrorAction Stop; [Console]::Out.Write($p.StartTime.ToUniversalTime().ToString('o'))`;
}

export interface RunnerEnvOpsInput {
  platform: EnvPlatform;
  /** The worker root (ffw); without one nothing is done. */
  workerRoot: string | undefined;
  home: string;
  uid: number;
  /** Runs a program; rejects with its stderr on a non-zero exit. */
  exec(cmd: string, args: string[]): Promise<string>;
}

export type RunnerEnvOps = Pick<RunnerEnvDeps, 'runners' | 'tempDir' | 'configured' | 'configure' | 'current' | 'seen' | 'unrestartable' | 'restart' | 'alive' | 'start' | 'readState' | 'writeState'>;

/**
 * w8340: the state file, in the daemon's own temp folder (tmp-daemon, w6000), which no worker writes (writeLock.ts,
 * workerFence.ts). It was <root>/tmp/runner-env.json, which a worker can write: recovery would start the runner a forged
 * entry named (on macOS `launchctl bootstrap` of its plist). The old file is read once when the new one is missing, moved
 * to the new place and removed (oldRunnerEnvStateFile), its restart entries marked old: recover() starts one of those only
 * for a runner runners() reports.
 */
export const runnerEnvStateFile = (workerRoot: string) => path.join(workerRoot, 'tmp-daemon', 'runner-env.json');
/** w8340: where the state file was before; read once, when the new one is missing, then removed. */
export const oldRunnerEnvStateFile = (workerRoot: string) => path.join(workerRoot, 'tmp', 'runner-env.json');
/**
 * w8340 review: once there, the old state file is never read again, whatever the first look found (w7241's pattern,
 * runnerMove.ts placeStateMarkerOf). Kept out of the clean-up's temp-old rule with the state file (server/cleanup.ts).
 */
export const runnerEnvMarkerFile = (workerRoot: string) => path.join(workerRoot, 'tmp-daemon', 'runner-env.migrated');

/**
 * w8340 review: the old state file's text as state a worker may have written: restart entries need a name, a root and a
 * finite time, their times are clamped to `now` (a time in the future never ran out, GIVE_UP_MS), each is marked old
 * (recover() starts it only for a runner runners() reports, and drops it at once otherwise); `done` keeps text values only;
 * the heal and revive marks are not carried (their day's limits start again). Undefined for text that is not such state.
 */
export function migrateOldState(text: string, now: number): RunnerEnvState | undefined {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
  const o = j as { restarting?: unknown; done?: unknown };
  const restarting: RestartEntry[] = [];
  for (const e of Array.isArray(o.restarting) ? (o.restarting as Record<string, unknown>[]) : []) {
    if (!e || typeof e !== 'object' || typeof e.name !== 'string' || typeof e.root !== 'string') continue;
    if (typeof e.at !== 'number' || !Number.isFinite(e.at)) continue;
    restarting.push({
      name: e.name,
      root: e.root,
      ...(typeof e.plist === 'string' ? { plist: e.plist } : {}),
      at: Math.min(e.at, now),
      pid: typeof e.pid === 'number' && Number.isFinite(e.pid) ? e.pid : 0,
      ...(typeof e.startedAt === 'number' && Number.isFinite(e.startedAt) ? { startedAt: Math.min(e.startedAt, now) } : {}),
      old: true,
    });
  }
  const done: Record<string, string> = {};
  if (o.done && typeof o.done === 'object' && !Array.isArray(o.done)) {
    for (const [k, v] of Object.entries(o.done as Record<string, unknown>)) if (typeof v === 'string') done[k] = v;
  }
  return { restarting, done };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The file a .env is written to before it is renamed over the real one. Named for the writer (its worker root and pid): two
 * daemons on one computer (an instance beside the main install, w6853) once shared `<file>.ff-tmp`, and a shorter write
 * landing on a longer one left the longer one's tail after the last line, a line with no "=" (w6945).
 */
export function envTempFile(file: string, workerRoot: string, pid: number = process.pid): string {
  return `${file}.ff-tmp-${createHash('sha1').update(workerRoot.toLowerCase()).digest('hex').slice(0, 8)}-${pid}`;
}

/**
 * The original, kept once: <worker root>/tmp-daemon/runner-env/<name><ext>.orig (w8340: in <root>/tmp before, which a worker
 * can write; one there could change the copy a person restores by hand). The runner-env folder is still checked as a real
 * folder of its own under the root (a junction or a link at it would take the copy elsewhere), and without `text` the file
 * (a plist) is opened, checked as a regular file and read through that handle, then kept by the same route as a read text:
 * a copy by path to the keep name followed a dangling link there and made its target.
 */
export function keepOriginal(workerRoot: string, name: string, file: string, ext: string, text?: string | Buffer) {
  const dir = path.join(workerRoot, 'tmp-daemon', 'runner-env');
  const keep = path.join(dir, `${name.replace(/[^\w.-]/g, '_')}${ext}.orig`);
  if (text === undefined) {
    const read = readRegular(file);
    if (read === undefined) return; // no file to keep, or not a regular file
    text = read;
  }
  // w8300: `text` is the file as already read (as a regular file only): kept as it is, never copied again by path, which
  // would follow a link swapped in since the read. Written under an own random name and hard-linked into place: a link at
  // the keep name, dangling or not, answers EEXIST and is never followed (Windows' 'wx' follows a dangling file symlink,
  // measured on windows.yml for #1988; the pattern of compileCachePorts.ts, w8234), and anything there counts as kept.
  if (presentAt(keep)) return;
  try {
    ownFolderUnder(workerRoot, dir, { make: true });
  } catch {
    return; // a link or a junction at runner-env (or under it): no .orig this time, never a failed configure
  }
  const own = `${keep}.new-${randomBytes(12).toString('hex')}`;
  let made = false;
  try {
    const fd = fs.openSync(own, 'wx');
    made = true;
    try {
      fs.writeFileSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(own, keep);
  } catch {
    // EEXIST: kept already; a file system with no hard links or a full disk: no .orig this time, never a failed configure
  } finally {
    if (made) fs.rmSync(own, { force: true }); // w8312: only our own, never a file at a name taken by chance
  }
}

/**
 * w8340 review: `file`'s bytes if it is a regular file, read through one handle (O_NOFOLLOW where the OS has it, then fstat):
 * a link swapped in between a look and a read by path is never followed into what it leads to. Undefined for a link, a
 * folder or nothing there.
 */
export function readRegular(file: string, cap: number = REGULAR_READ_CAP): Buffer | undefined {
  try {
    return readRegularOrThrow(file, cap);
  } catch {
    return undefined;
  }
}

/**
 * As readRegular, but a system error (EACCES, EBUSY, a failed read) is thrown, not read as nothing there: the state
 * move writes its once-per-machine marker only when the old file was read, missing or refused (w8340 review).
 */
export function readRegularOrThrow(file: string, cap: number = REGULAR_READ_CAP): Buffer | undefined {
  // w8340 review: fsLink's openRegular (w8106): O_NONBLOCK too, so a FIFO swapped in never holds the daemon, and a size cap
  const o = openRegular(file, cap);
  if (!('fd' in o)) return undefined;
  try {
    const b = Buffer.alloc(o.size);
    let got = 0;
    while (got < o.size) {
      const n = fs.readSync(o.fd, b, got, o.size - got, null);
      if (n === 0) break;
      got += n;
    }
    return b.subarray(0, got);
  } finally {
    fs.closeSync(o.fd);
  }
}

/** The real operations on this machine: launchd plists on macOS, .env files and scheduled tasks on Windows. */
export function runnerEnvOps(o: RunnerEnvOpsInput): RunnerEnvOps {
  const { platform, workerRoot } = o;
  const common = {
    tempDir: (r: EnvRunner) => {
      const t = runnerEnvTempDir(r.root, workerRoot, platform);
      if (t) fs.mkdirSync(t, { recursive: true });
      return t;
    },
    readState: () => {
      if (!workerRoot) return undefined;
      const file = runnerEnvStateFile(workerRoot);
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) as RunnerEnvState;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      }
      // w8340: read from <root>/tmp where it was before (a restart under way while the daemon updates is still
      // recovered), once per machine: a marker beside the new file closes the old place for good, whatever this look found
      // (w7241's pattern). What it held is read as a worker may have written it (migrateOldState): recover() starts one of
      // its restart entries only for a runner runners() reports.
      const marker = runnerEnvMarkerFile(workerRoot);
      if (presentAt(marker) || isLink(marker)) return undefined;
      const old = oldRunnerEnvStateFile(workerRoot);
      let bytes: Buffer | undefined;
      try {
        bytes = readRegularOrThrow(old);
      } catch {
        return undefined; // could not be read now (EACCES, EBUSY): no marker, looked at again next time
      }
      const s = bytes === undefined ? undefined : migrateOldState(bytes.toString('utf8'), Date.now());
      try {
        ownFolderUnder(workerRoot, path.dirname(file), { make: true });
        if (s) writeFresh(file, JSON.stringify(s), true);
        writeFresh(marker, 'the old <root>/tmp/runner-env.json is never read again (w8340)\n', true);
      } catch {
        return s; // not written: the old file is left and looked at again next time
      }
      if (bytes !== undefined) {
        try {
          fs.unlinkSync(old);
        } catch {
          // held a moment: never read again, the marker is there
        }
      }
      return s;
    },
    writeState: async (s: RunnerEnvState) => {
      if (!workerRoot) return;
      const file = runnerEnvStateFile(workerRoot);
      // w8340: its fixed `${file}.tmp` was written with a plain 'w' in <root>/tmp, which a worker can write, and followed a
      // link planted there. Now in tmp-daemon, and still written as if a link could be there: the folder checked as a real
      // folder of its own under the root, the file made under a random name ('wx') and renamed in (writeOwnFile). w11748: off
      // the event loop.
      await writeOwnFileLater(workerRoot, file, JSON.stringify(s));
    },
  };
  const listens = (r: EnvRunner, c: RunnerCensus) => c.listeners.some((l) => sameRoot(l.root, r.root, platform));
  if (platform === 'darwin') {
    const agents = path.join(o.home, 'Library', 'LaunchAgents');
    const job = (r: EnvRunner) => `gui/${o.uid}/${r.name}`;
    const readPlist = async (file: string) => JSON.parse(await o.exec('plutil', ['-convert', 'json', '-o', '-', file])) as unknown;
    return {
      ...common,
      runners: async () => {
        if (!workerRoot) return [];
        let files: string[] = [];
        try {
          files = fs.readdirSync(agents).filter((f) => f.startsWith('actions.runner.') && f.endsWith('.plist'));
        } catch {
          return [];
        }
        const out: EnvRunner[] = [];
        for (const f of files) {
          const file = path.join(agents, f);
          try {
            const r = plistRunner(await readPlist(file), file);
            if (r) out.push(r);
          } catch {
            // a plist plutil cannot read is not a runner this changes
          }
        }
        return out;
      },
      configured: async (r) => plistEnv(await readPlist(r.plist!)),
      configure: async (r, want) => {
        const plist = r.plist!;
        keepOriginal(workerRoot!, r.name, plist, '.plist');
        const j = (await readPlist(plist)) as { EnvironmentVariables?: unknown; KeepAlive?: unknown };
        if (!j.EnvironmentVariables || typeof j.EnvironmentVariables !== 'object') await o.exec('plutil', ['-insert', 'EnvironmentVariables', '-xml', '<dict/>', plist]);
        for (const [k, v] of want) await o.exec('plutil', ['-replace', `EnvironmentVariables.${k}`, '-string', v, plist]);
        // w9597: ensure launchd restarts the runner listener on exit (keep any existing KeepAlive dictionary as-is)
        if (j.KeepAlive !== true && !(j.KeepAlive && typeof j.KeepAlive === 'object')) {
          await o.exec('plutil', ['-replace', 'KeepAlive', '-bool', 'true', plist]);
        }
      },
      current: async (r, _pid, want) => {
        const env = launchctlEnv(await o.exec('launchctl', ['print', job(r)]).catch(() => undefined));
        return env === undefined ? undefined : hasEnv(env, want, platform);
      },
      seen: async (r, _pid, want) => {
        const env = launchctlEnv(await o.exec('launchctl', ['print', job(r)]).catch(() => undefined));
        return env === undefined ? undefined : seenText(env, want, platform) || undefined;
      },
      // runsvc.sh answers SIGTERM by stopping its listener for good: launchd unloads the job, then loads it from its plist
      restart: async (r) => {
        await o.exec('launchctl', ['bootout', job(r)]);
        let last: unknown;
        for (let i = 0; i < 5; i++) {
          try {
            await o.exec('launchctl', ['bootstrap', `gui/${o.uid}`, r.plist!]);
            return;
          } catch (e) {
            last = e;
            await sleep(3_000);
          }
        }
        throw last as Error;
      },
      alive: async (r, c) => listens(r, c),
      start: async (r) => {
        const loaded = await o.exec('launchctl', ['print', job(r)]).then(
          () => true,
          () => false,
        );
        if (loaded) {
          await o.exec('launchctl', ['kickstart', job(r)]);
          return `launchctl kickstart ${job(r)}`;
        }
        await o.exec('launchctl', ['bootstrap', `gui/${o.uid}`, r.plist!]);
        return `launchctl bootstrap ${r.plist}`;
      },
    };
  }
  // the native path module: these run only in a Windows daemon (and its tests run on every OS)
  const envFile = (r: EnvRunner) => path.join(r.root, '.env');
  const ps = (script: string) => o.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  return {
    ...common,
    runners: async (c) => {
      if (!workerRoot) return [];
      const roots = c.listeners.map((l) => path.normalize(l.root));
      const base = path.join(workerRoot, 'ffu-runners');
      try {
        for (const d of await fs.promises.readdir(base)) if (await fs.promises.access(path.join(base, d, '.runner')).then(() => true, () => false)) roots.push(path.join(base, d));
      } catch {
        // no ffu-runners folder here
      }
      const out: EnvRunner[] = [];
      for (const root of roots) if (!out.some((x) => sameRoot(x.root, root, platform))) out.push({ name: path.basename(root), root });
      return out;
    },
    configured: async (r) => {
      // w8300: as a regular file only (readRunnerEnv): a link or a junction there is refused, not followed
      const env = await offLoop('readRunnerEnv', envFile(r));
      return env ? envFileValues(env.text) : new Map();
    },
    configure: async (r, want) => {
      const file = envFile(r);
      // w8300: read as a regular file only (a link or a junction at .env is refused), and the original kept from that text
      const text = (await offLoop('readRunnerEnv', file))?.text;
      if (text !== undefined) keepOriginal(workerRoot!, r.name, file, '.env', text);
      // w8300: the temp sits in the job-writable runner folder: a random part, so no job can plant a link at its name first
      // (a name a job can guess could be a dangling link, which Windows' 'wx' follows), and made fresh ('wx')
      // w8312: 24 random hex characters (12 bytes), as every such temp (w8299); removed on failure only if this call made it
      const tmp = `${envTempFile(file, workerRoot!)}-${randomBytes(12).toString('hex')}`;
      let made = false;
      try {
        const fd = fs.openSync(tmp, 'wx');
        made = true;
        try {
          fs.writeFileSync(fd, withEnv(text, want, platform));
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
      } catch (e) {
        if (made) fs.rmSync(tmp, { force: true });
        throw e;
      }
    },
    // the listener read .env at its start: one started before .env last changed has the old values
    current: async (r, pid) => {
      const started = Date.parse((await ps(winStartTimeScript(pid))).trim());
      if (!Number.isFinite(started)) return undefined;
      const env = await offLoop('readRunnerEnv', envFile(r));
      return env ? started > env.mtime : undefined;
    },
    // Windows shows no other process's environment: the .env it has not read is named by when it last changed
    seen: async (r) => {
      const env = await offLoop('readRunnerEnv', envFile(r));
      return env ? `.env changed at ${new Date(env.mtime).toISOString()} after it started` : undefined;
    },
    // config.cmd --runasservice leaves .service: RunnerService.exe runs that listener, not run.cmd's loop
    unrestartable: async (r) => (fs.existsSync(path.join(r.root, '.service')) ? 'it runs as a Windows service, which takes .env at its next start' : undefined),
    restart: async (_r, pid) => {
      await ps(winRelaunchScript(pid));
    },
    alive: async (r, c) => listens(r, c),
    start: async (r) => (await ps(runnerRestartScript(r.root))).trim() || 'started',
  };
}
