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
//   kept once under <root>/tmp/runner-env/), and a job launchd loaded without them is reloaded once while its listener is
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
// Recovery needs nobody (lothsahn's lockout rule): every runner restarted is kept in <root>/tmp/runner-env.json before its
// restart, and until it is seen back for RESTART_SETTLE_MS (past those 4 minutes) the daemon looks each pass: one gone for
// two looks (an unloaded launchd job; no listener for that folder) is started again (launchctl bootstrap; its scheduled task
// or run.cmd, machine/hostGuard.ts runnerRestartScript), every START_EVERY_MS, never while a hold has the machine's runners,
// for up to GIVE_UP_MS. A runner is restarted at most once for a temp folder, also across daemon restarts (the state file);
// never while a worker runs under it, its log says busy, a bench turn or the load gate holds it suspended, or it cooled
// less than COOLDOWN_MS. An operations runner (ff-ops-runner, the deploy route) gets its configuration but is never
// restarted: it takes it at its next start. Every failure is said once and changes nothing else: no agent waits on this.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from './benchRunners.ts';
import { runnerRestartScript, startedText } from './hostGuard.ts';
import { pointedRoot } from './runnerPointer.ts';
import { COMPILE_CACHE_ENV } from './compileCache.ts';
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
}

export interface RunnerEnvState {
  /** Runners restarted and not yet seen back for RESTART_SETTLE_MS. */
  restarting: RestartEntry[];
  /** The temp folder each runner was restarted once for: a later restart for it is a heal (w7013). */
  done: Record<string, string>;
  /** w7013: the heals of each runner (machine/runnerHeal.ts): never twice for one key, at most HEALS_PER_DAY in 24 h. */
  healed?: Record<string, HealMark[]>;
  /**
   * w7864 (Windows): when each runner's temp-folder lines (TEMP, TMP, TMPDIR, DOTNET_EnableDiagnostics) in .env last CHANGED, ms.
   * A listener that started after it has them. .env's own mtime says nothing of that: the compile cache's FF_* lines move it too.
   */
  tempAt?: Record<string, number>;
}

/** Wait this long after a restart before a runner that is not there counts as gone (run-helper.cmd waits 5 s). */
export const FIRST_LOOK_MS = 60_000;
/** A restarted runner seen back this long after its restart is back for good (a session conflict ends it at 4 min). */
export const RESTART_SETTLE_MS = 6 * 60_000;
/** A gone runner is started again at most this often. */
export const START_EVERY_MS = 10 * 60_000;
/** After this the daemon stops starting a runner it restarted, and says so. */
export const GIVE_UP_MS = 24 * 3_600_000;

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
 * The environment a runner gets: Windows' .NET and tools read TMP and TEMP, macOS's TMPDIR. `extra` (w7864: the compile
 * cache's FF_SCCACHE and FF_COMPILE_CACHE_*, machine/compileCache.ts compileCacheEnv) follows: a pair with an empty value
 * means the name is to be unset or empty, and a runner that has none of it already has it.
 */
export function wantedEnv(tmp: string, platform: EnvPlatform, extra: readonly (readonly [string, string])[] = []): [string, string][] {
  const tail: [string, string][] = [['DOTNET_EnableDiagnostics', '0']];
  const more = extra.map(([k, v]) => [k, v] as [string, string]);
  return platform === 'win32' ? [['TEMP', tmp], ['TMP', tmp], ['TMPDIR', tmp], ...tail, ...more] : [['TMPDIR', tmp], ...tail, ...more];
}

const keyOf = (k: string, platform: EnvPlatform) => (platform === 'win32' ? k.toUpperCase() : k);

/** Whether `have` holds every wanted value (Windows' variable names are not case sensitive); an empty wanted value is also had by a name that is not there. */
export function hasEnv(have: Map<string, string>, want: [string, string][], platform: EnvPlatform): boolean {
  const h = new Map([...have].map(([k, v]) => [keyOf(k, platform), v]));
  return want.every(([k, v]) => (h.get(keyOf(k, platform)) ?? '') === v);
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
  /** Writes the wanted values into that configuration (the original kept once). */
  configure(r: EnvRunner, want: [string, string][]): Promise<void>;
  /** Windows: whether the listener started after `at` (ms); undefined when that cannot be read. Without it a stamp (state.tempAt) is not used. */
  startedAfter?(r: EnvRunner, pid: number, at: number): Promise<boolean | undefined>;
  /** Windows: when the runner's configuration (.env) last changed, ms; undefined when that cannot be read. With startedAfter, the stamp of a runner that has none is taken from it. */
  envChangedAt?(r: EnvRunner): Promise<number | undefined>;
  /** Whether the running listener has the configured environment; undefined when that cannot be read. */
  current(r: EnvRunner, pid: number, want: [string, string][]): Promise<boolean | undefined>;
  /**
   * w7013: what the running listener has instead, as a stable text (macOS: the loaded values of the wanted keys that differ;
   * Windows: when .env last changed after the listener started); undefined when that cannot be read. A heal is keyed by it.
   */
  seen?(r: EnvRunner, pid: number, want: [string, string][]): Promise<string | undefined>;
  /** w7013: daemon.json runnerEnvHeal (machine/runnerHeal.ts runnerHealMode), read at every look; unset: "warn". */
  healMode?(): RunnerHealMode;
  /** w7864: the compile cache's pairs for a runner (machine/compileCache.ts compileCacheEnv, withRunnerPort), read at every look; none: no pair. A change reaches a listener as any other value does: written at once, a restart only while it is idle. */
  extraEnv?(r: EnvRunner): [string, string][];
  /** w7320, macOS: daemon.json ciHookRestart (machine/hookRestart.ts hookRestartMode), read at every look; no dep: "off". */
  hookRestartMode?(): HookRestartMode;
  /** w7320: the job-started hook a runner's .env names and when .env last changed (hookRestart.ts readHookEnv). */
  hookEnv?(root: string): HookEnv | undefined;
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
  census(): Promise<RunnerCensus>;
  diag(root: string): string | undefined;
  paused(): Set<number>;
  readState(): RunnerEnvState | undefined;
  writeState(s: RunnerEnvState): void;
  log(text: string): void;
  now(): number;
}

export class RunnerEnv {
  private readonly d: RunnerEnvDeps;
  private ticking = false;
  private said = new Set<string>();
  private last = new Map<string, number>();
  private waited = new Map<string, number>();
  /** Roots whose .env another stage changed (recheck): their win32 stamp and what is known of their listener are dropped at the next pass. */
  private rechecked = new Set<string>();
  /** Listeners (pids) known to have the temp folder's lines: not asked again for them. */
  private tempKnown = new Set<number>();
  /** Listeners whose environment differs only by a heal that runnerEnvHeal "warn" does not act on: not asked again while it stays "warn". */
  private warned = new Set<number>();
  /** Looks in a row a restarted runner was not there. */
  private misses = new Map<string, number>();
  /** Listener pids already seen with the wanted environment: not asked again. */
  private ok = new Set<number>();

  constructor(d: RunnerEnvDeps) {
    this.d = d;
  }

  /**
   * w7315: another stage changed a runner's .env (the ci-park hook install): every listener is asked again. With the root, that
   * runner's win32 stamp (state.tempAt) and what is known of its listener go too, so its changed .env is judged by its mtime as on
   * main; other runners' .env were not touched, their mtime moved only by this daemon's own FF_* write, and keep theirs. Without a
   * root nothing says which .env changed: the stamps stay (a first restart there would be for the daemon's own write).
   */
  recheck(root?: string): void {
    this.ok.clear();
    if (root === undefined) {
      this.warned.clear();
      this.tempKnown.clear();
    } else this.rechecked.add(root);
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
    const tempAt = s?.tempAt && typeof s.tempAt === 'object' ? s.tempAt : undefined;
    return { restarting: Array.isArray(s?.restarting) ? s.restarting : [], done: s?.done && typeof s.done === 'object' ? s.done : {}, ...(healed ? { healed } : {}), ...(tempAt ? { tempAt } : {}) };
  }

  private save(s: RunnerEnvState): boolean {
    try {
      this.d.writeState(s);
      return true;
    } catch (e) {
      this.sayOnce('state', `could not write its state (${(e as Error).message})`);
      return false;
    }
  }

  /** The runners it restarted that are gone are started again (recovery); one back past RESTART_SETTLE_MS is done. */
  private async recover(s: RunnerEnvState, census: RunnerCensus): Promise<boolean> {
    let changed = false;
    const now = this.d.now();
    for (const e of [...s.restarting]) {
      const r: EnvRunner = { name: e.name, root: e.root, ...(e.plist ? { plist: e.plist } : {}) };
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
      this.warned.add(pid);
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
    const env = this.d.hookEnv?.(r.root);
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
    this.save(s); // before the restart: a daemon that dies in it still starts the runner again
    this.last.set(r.name, this.d.now());
    try {
      await this.d.restart(r, pid);
      this.d.log(`runner env: ${r.name} (${r.root}): idle listener pid ${pid}: ${seen}: restarted once so it reads its ci-park hook (w7320)`);
    } catch (e) {
      this.d.log(`runner env: ${r.name} (${r.root}): restarting idle listener pid ${pid} for its ci-park hook failed: ${(e as Error).message}; started again if it is gone (w7320)`);
    }
    return true;
  }

  /**
   * w7864: whether the listener has the temp folder's lines. Windows with a stamp of when they last changed (state.tempAt, which
   * only a change of those lines writes, or .env's mtime of before the first FF_* write): it started after it; undefined when the
   * start time cannot be read, which the mtime rule is NOT asked instead (the FF_* write moves it). Otherwise (macOS reads the
   * listener's own environment; a Windows runner whose program cannot read start times) current(), which there is .env's mtime.
   */
  private async tempOnce(r: EnvRunner, pid: number, s: RunnerEnvState, temp: [string, string][]): Promise<boolean | undefined> {
    const at = this.d.platform === 'win32' ? s.tempAt?.[r.name] : undefined;
    if (at !== undefined && this.d.startedAfter) return this.d.startedAfter(r, pid, at);
    return this.d.current(r, pid, temp);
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
    const all = await this.d.runners(census);
    // another stage changed these runners' .env (recheck): what a stamp says of when their temp lines changed no longer holds, and the
    // mtime is asked again, as on main (a listener older than that .env has its first restart, whatever the compile cache wrote
    // before). Kept until the state without the stamp is saved, else the next pass reads the old one back.
    if (this.rechecked.size > 0 && all.length > 0) {
      let dropped = false;
      for (const r of all) {
        if (![...this.rechecked].some((x) => sameRoot(x, r.root, this.d.platform))) continue;
        const l = census.listeners.find((x) => sameRoot(x.root, r.root, this.d.platform));
        if (l) {
          this.warned.delete(l.pid);
          this.tempKnown.delete(l.pid);
        }
        if (s.tempAt?.[r.name] !== undefined) {
          delete s.tempAt[r.name];
          dropped = true;
        }
      }
      if (dropped) {
        if (s.tempAt && Object.keys(s.tempAt).length === 0) delete s.tempAt;
        if (this.save(s)) this.rechecked.clear();
      } else this.rechecked.clear();
    }
    // a runner that is gone keeps no stamp (a transient empty list prunes nothing)
    if (s.tempAt && all.length > 0) {
      for (const k of Object.keys(s.tempAt)) {
        if (!all.some((x) => x.name === k)) {
          delete s.tempAt[k];
          changed = true;
        }
      }
      if (Object.keys(s.tempAt).length === 0) delete s.tempAt;
    }
    const runners = all.filter((r) => this.d.owns?.(r.root) ?? true);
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
      const extra = this.d.extraEnv?.(r) ?? []; // read once a pass: it asks the port registry
      const want = wantedEnv(tmp, this.d.platform, extra);
      let have: Map<string, string> | undefined;
      try {
        have = await this.d.configured(r);
      } catch (e) {
        this.sayOnce(`${r.name}/read`, `${r.name} (${r.root}): could not read its configuration (${(e as Error).message})`);
        continue;
      }
      if (!have) continue;
      // w7864 (Windows): the compile cache's FF_* writes move .env's mtime, which current() takes for the time of the temp lines. A
      // runner whose .env already holds the temp lines and has no stamp of when they changed is stamped with .env's mtime NOW, before
      // any FF_* write, so what the mtime says today (its listener started after it, or not) is what is decided for good, as on
      // main, and a later FF_* write changes nothing.
      const tempWant = wantedEnv(tmp, this.d.platform);
      const cache = this.d.platform === 'win32' && extra.length > 0 && s.done[r.name] !== tmp && hasEnv(have, tempWant, this.d.platform);
      let mine = false; // this pass changed what must be on disk before the FF_* write
      if (cache && s.tempAt?.[r.name] === undefined && this.d.startedAfter && this.d.envChangedAt) {
        try {
          const at = await this.d.envChangedAt(r);
          if (at !== undefined) {
            (s.tempAt ??= {})[r.name] = at;
            changed = mine = true;
          }
        } catch {
          // no stamp: the pre-write check below decides, or waits
        }
      }
      if (!hasEnv(have, want, this.d.platform)) {
        // The names added since (the compile cache's FF_*) on a configuration that already held the temp folder's: it is past its
        // first restart for the temp folder when its listener started after the temp folder was written; what is left is a heal,
        // which runnerEnvHeal "warn" (the default) does not restart. Asked here, before the write moves .env's mtime, of the
        // listener whatever it is doing (nothing is restarted here). A listener that started before the temp folder's write leaves
        // the first restart pending, as without the compile cache. When it cannot be decided (the start time cannot be read, or
        // there is no listener and no stamp to decide a later one by) nothing is written this pass: a write would decide it by the
        // mtime. macOS reads the listener's own environment later (below), so nothing is decided here.
        if (cache) {
          const l = census.listeners.find((x) => sameRoot(x.root, r.root, this.d.platform));
          let v: boolean | undefined;
          let known = false;
          if (l) {
            try {
              v = await this.tempOnce(r, l.pid, s, tempWant);
              known = true;
            } catch {
              // not told
            }
          } else if (s.tempAt?.[r.name] !== undefined || !this.d.startedAfter) {
            known = true; // nobody to ask: a listener that starts later started after the stamp
          }
          if (v === true) {
            this.tempKnown.add(l!.pid); // `done` stays as it is: it means this daemon restarted the runner
          } else if (v === undefined && !(known && !l) && this.d.startedAfter) {
            const t = this.waited.get(r.name);
            if (t === undefined || this.d.now() - t >= 3_600_000) {
              this.waited.set(r.name, this.d.now());
              this.d.log(`runner env: ${r.name} (${r.root}): could not tell whether its listener has the temp folder: the compile cache's names are not written until it can (w7864)`);
            }
            continue;
          }
        }
        // the stamp (and done) are on disk before the write moves .env's mtime: were the write to happen with them only in memory,
        // a lost state would have the next pass stamp the moved mtime and restart a listener that has the temp lines
        if (mine) {
          if (!this.save(s)) continue;
          changed = false;
        }
        try {
          await this.d.configure(r, want);
          if (!hasEnv(have, tempWant, this.d.platform)) {
            this.tempKnown.clear(); // what a listener was known to have of the temp lines is no longer what is written
            if (this.d.platform === 'win32') {
              (s.tempAt ??= {})[r.name] = this.d.now(); // the temp lines changed now, and only they count
              changed = true;
            }
          }
          this.said.delete(`${r.name}/write`);
          this.ok.clear(); // a listener seen with the old values is asked again (w7013)
          this.warned.clear();
          this.d.log(`runner env: ${r.name} (${r.root}): wrote ${want.map(([k, v]) => `${k}=${v}`).join(', ')} into ${r.plist ?? '.env'} (w5999)`);
        } catch (e) {
          this.sayOnce(`${r.name}/write`, `${r.name} (${r.root}): could not write its configuration (${(e as Error).message})`);
        }
        continue; // the restart, if one is needed, is the next pass's
      }
      // an idle listener started without it: restarted once; a later mismatch is a heal (w7013)
      if (s.restarting.some((e) => e.name === r.name)) continue;
      let once = s.done[r.name] === tmp;
      const t = this.last.get(r.name);
      if (t !== undefined && this.d.now() - t < COOLDOWN_MS) continue;
      const l = this.idle(r, census);
      if (!l) continue;
      // w7864 (Windows): no compile-cache names this pass (the sccache is not placed for a moment: a reinstall, a stamp or sha check
      // that fails) on a .env that holds this daemon's FF_* lines and has no stamp of its temp lines: current() would answer by an
      // mtime that its own FF_* write moved, which is a first restart. Not decided until the names are back.
      const ownLines = this.d.platform === 'win32' && [...have.keys()].some((k) => (COMPILE_CACHE_ENV as readonly string[]).includes(keyOf(k, 'win32')));
      if (ownLines && extra.length === 0 && s.tempAt?.[r.name] === undefined) {
        this.sayOnce(`${r.name}/nocache`, `${r.name}: the compile cache's names are not offered now and its .env holds them: its temp folder is not judged by .env's mtime meanwhile (w7864)`);
        continue;
      }
      // w7320: macOS reads .env only at a listener's start too, and its check above is the plist's: an idle listener started
      // before .env named the ci-park hook (the w7315 install) is restarted once for it (Windows' current() already covers it)
      if (this.d.platform === 'darwin' && (await this.hookRestart(r, l.pid, s))) continue;
      if (this.ok.has(l.pid)) continue;
      if (this.warned.has(l.pid) && (this.d.healMode?.() ?? 'warn') === 'warn') continue;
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
      // w7864: the one restart for the temp folder is for the temp folder's names; a listener that has them and lacks only the
      // names added since (the compile cache's FF_*) is a heal, which runnerEnvHeal "warn" (the default) does not restart
      if (!once && (extra.length > 0 || (ownLines && s.tempAt?.[r.name] !== undefined))) {
        if (this.tempKnown.has(l.pid)) once = true;
        else {
          let v: boolean | undefined;
          try {
            v = await this.tempOnce(r, l.pid, s, wantedEnv(tmp, this.d.platform));
          } catch {
            // not told
          }
          // an answer that could not be read is "unknown", never a reason to restart: asked again next pass
          if (v === undefined) {
            this.sayOnce(`${r.name}/temp`, `${r.name}: could not tell whether listener pid ${l.pid} has its temp folder: not restarted for it`);
            continue;
          }
          if (v) {
            once = true;
            this.tempKnown.add(l.pid); // `done` stays as it is: it means this daemon restarted the runner
          }
        }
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
      this.save(s); // before the restart: a daemon that dies in it still starts the runner again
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
    if (changed) this.save(s);
  }
}

const wantText = (want: [string, string][]) => want.map(([k, v]) => `${k}=${v}`).join(', ');

/** What a loaded environment has instead of the wanted values (the differing keys, "(unset)" for a missing one), or "". */
export function seenText(have: Map<string, string>, want: [string, string][], platform: EnvPlatform): string {
  const h = new Map([...have].map(([k, v]) => [keyOf(k, platform), v]));
  return want
    .filter(([k, v]) => (h.get(keyOf(k, platform)) ?? '') !== v)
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

export type RunnerEnvOps = Pick<RunnerEnvDeps, 'runners' | 'tempDir' | 'configured' | 'configure' | 'current' | 'startedAfter' | 'envChangedAt' | 'seen' | 'unrestartable' | 'restart' | 'alive' | 'start' | 'readState' | 'writeState'>;

export const runnerEnvStateFile = (workerRoot: string) => path.join(workerRoot, 'tmp', 'runner-env.json');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The file a .env is written to before it is renamed over the real one. Named for the writer (its worker root and pid): two
 * daemons on one computer (an instance beside the main install, w6853) once shared `<file>.ff-tmp`, and a shorter write
 * landing on a longer one left the longer one's tail after the last line, a line with no "=" (w6945).
 */
export function envTempFile(file: string, workerRoot: string, pid: number = process.pid): string {
  return `${file}.ff-tmp-${createHash('sha1').update(workerRoot.toLowerCase()).digest('hex').slice(0, 8)}-${pid}`;
}

/** The original, kept once: <worker root>/tmp/runner-env/<name><ext>.orig. */
export function keepOriginal(workerRoot: string, name: string, file: string, ext: string) {
  const dir = path.join(workerRoot, 'tmp', 'runner-env');
  const keep = path.join(dir, `${name.replace(/[^\w.-]/g, '_')}${ext}.orig`);
  if (fs.existsSync(keep) || !fs.existsSync(file)) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(file, keep);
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
      try {
        return JSON.parse(fs.readFileSync(runnerEnvStateFile(workerRoot), 'utf8')) as RunnerEnvState;
      } catch {
        return undefined;
      }
    },
    writeState: (s: RunnerEnvState) => {
      if (!workerRoot) return;
      const file = runnerEnvStateFile(workerRoot);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(s));
      fs.renameSync(`${file}.tmp`, file);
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
        const j = (await readPlist(plist)) as { EnvironmentVariables?: unknown };
        if (!j.EnvironmentVariables || typeof j.EnvironmentVariables !== 'object') await o.exec('plutil', ['-insert', 'EnvironmentVariables', '-xml', '<dict/>', plist]);
        for (const [k, v] of want) await o.exec('plutil', ['-replace', `EnvironmentVariables.${k}`, '-string', v, plist]);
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
        for (const d of fs.readdirSync(base)) if (fs.existsSync(path.join(base, d, '.runner'))) roots.push(path.join(base, d));
      } catch {
        // no ffu-runners folder here
      }
      const out: EnvRunner[] = [];
      for (const root of roots) if (!out.some((x) => sameRoot(x.root, root, platform))) out.push({ name: path.basename(root), root });
      return out;
    },
    configured: async (r) => {
      try {
        return envFileValues(fs.readFileSync(envFile(r), 'utf8'));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
        throw e;
      }
    },
    configure: async (r, want) => {
      const file = envFile(r);
      keepOriginal(workerRoot!, r.name, file, '.env');
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
      const tmp = envTempFile(file, workerRoot!);
      try {
        fs.writeFileSync(tmp, withEnv(text, want, platform));
        fs.renameSync(tmp, file);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
    },
    envChangedAt: async (r) => fs.statSync(envFile(r)).mtimeMs,
    startedAfter: async (_r, pid, at) => {
      const started = Date.parse((await ps(winStartTimeScript(pid))).trim());
      return Number.isFinite(started) ? started > at : undefined;
    },
    // the listener read .env at its start: one started before .env last changed has the old values
    current: async (r, pid) => {
      const started = Date.parse((await ps(winStartTimeScript(pid))).trim());
      if (!Number.isFinite(started)) return undefined;
      return started > fs.statSync(envFile(r)).mtimeMs;
    },
    // Windows shows no other process's environment: the .env it has not read is named by when it last changed
    seen: async (r) => `.env changed at ${new Date(fs.statSync(envFile(r)).mtimeMs).toISOString()} after it started`,
    // config.cmd --runasservice leaves .service: RunnerService.exe runs that listener, not run.cmd's loop
    unrestartable: async (r) => (fs.existsSync(path.join(r.root, '.service')) ? 'it runs as a Windows service, which takes .env at its next start' : undefined),
    restart: async (_r, pid) => {
      await ps(winRelaunchScript(pid));
    },
    alive: async (r, c) => listens(r, c),
    start: async (r) => (await ps(runnerRestartScript(r.root))).trim() || 'started',
  };
}
