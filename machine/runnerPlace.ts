// w7019 (lothsahn, on BEAST's ffu runner in C:\Users\rydin\ffu-runner: "Yes move it and cleanup the c:"): every ffu CI
// runner, on every machine and OS, is installed and run from <worker root>/ffu-runners/<name>. This is stage 1 of the
// lockout rule (lothsahn): it only looks and says. Each daemon finds the ffu runners it owns (machine/runnerOwner.ts) as
// the other runner modules do (Linux: its systemd user units, machine/runnerUnits.ts; macOS: its LaunchAgents; Windows:
// the running listeners and <root>/ffu-runners, machine/runnerEnv.ts), and says once in its log, as a "runner units:" line,
// each one whose folder is not <root>/ffu-runners/<folder>, with the folder a re-place would make it in. It changes
// nothing: the runner keeps running where it is. A later stage (its own pull request, switched on only with lothsahn's go)
// re-makes such a runner inside the root while it is idle, never mid-job.
//
// Stage 2 (lothsahn, 2026-11-29: "1. Yes move it. 2. Yes can delete one file 3. Go on BEAST"): daemon.json runnerPlace
// "move", read at every look, re-makes it there (machine/runnerMove.ts: copied with its registration, what starts it
// pointed at the copy, the old listener ended and the copy started, all while idle, one runner per look). Unset, unknown or
// an unreadable daemon.json is "warn" (stage 1); "off" neither looks nor says. Recovery needs nobody (lothsahn's lockout
// rule): each step is kept in <root>/tmp-daemon/runner-place.json (w7241) before it is taken, and a move under way is carried on at every
// look whatever the mode; a copy that is not listening 2 x VERIFY_MS after its start, a step that fails, or a daemon that
// died in a move whose copy is not running, puts it back (a step per look, a listener ended only while idle): the start
// pointed back at the old folder and started there, and that runner is not moved again by this (said once). The move
// writes nothing in the old folder.
//
// An ffu runner is one whose .runner (the runner's own registration file, written by config.cmd / config.sh) names the
// organisation runner group ffu-machines or the Final-Factory/ffu repository (w6824); the game repo's runners and any
// other repository's are left out.
import { offLoop } from '../server/fsChecks.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from './benchRunners.ts';
import { JobRunning, checkFolder, type MoveOps } from './runnerMove.ts';
import { busySince } from './runnerUnits.ts';
import { readRegularFile } from '../server/fsLink.ts';

export type PlacePlatform = 'linux' | 'darwin' | 'win32';

export interface PlacedRunner {
  /** The unit, launchd label or folder name it is known by on this machine. */
  name: string;
  /** Its folder (Windows: with backslashes). */
  root: string;
  /** Linux: its systemd user unit file; macOS: its LaunchAgent plist (what a re-place points at the new folder). */
  unitFile?: string;
}

export interface RunnerRegistration {
  agentName?: string;
  poolName?: string;
  gitHubUrl?: string;
}

/**
 * `.runner` as a regular file (w8106, review 16): a job can write the runner's folder, and the daemon reads `.runner` on its
 * event loop, so a FIFO or a link planted there is refused (thrown: no registration) and never waited on (readRegularFile).
 */
function readRunnerFile(p: string): string {
  const r = readRegularFile(p);
  if ('text' in r) return r.text;
  throw new Error('missing' in r ? `${p} is not there` : r.refused);
}

/** The registration in <root>/.runner (UTF-8, often with a byte order mark), undefined when it cannot be read. */
export function readRegistration(root: string, read: (p: string) => string = readRunnerFile): RunnerRegistration | undefined {
  try {
    const j = JSON.parse(read(path.join(root, '.runner')).replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const s = (k: string) => (typeof j[k] === 'string' ? (j[k] as string) : undefined);
    return { agentName: s('agentName'), poolName: s('poolName'), gitHubUrl: s('gitHubUrl') };
  } catch {
    return undefined;
  }
}

/** readRegistration, with the file read off the event loop (w10397: this read held LothDesktop's daemon for 61.5 s). */
export async function readRegistrationOffLoop(root: string): Promise<RunnerRegistration | undefined> {
  const text = await offLoop('readRegularText', path.join(root, '.runner')).catch(() => undefined);
  return text === undefined ? undefined : readRegistration(root, () => text);
}

/** Whether a listener outside `root` (`elsewhere`) runs under the registration `name`: its twin, so `root` is not started. */
export async function twinRuns<L extends { root: string }>(listeners: L[], elsewhere: (l: L) => boolean, name: string, agentName?: (root: string) => string | undefined | Promise<string | undefined>): Promise<boolean> {
  for (const l of listeners) if (elsewhere(l) && (await agentName?.(l.root)) === name) return true;
  return false;
}

/** Whether a registration is an ffu runner's: the org group ffu-machines, or the Final-Factory/ffu repository. */
export function isFfuRunner(r: RunnerRegistration | undefined): boolean {
  if (!r) return false;
  if ((r.poolName ?? '').toLowerCase() === 'ffu-machines') return true;
  return /^https:\/\/github\.com\/final-factory\/ffu\/?$/i.test(r.gitHubUrl ?? '');
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');

/** The ffu-runners folder of a worker root. */
export function runnersHome(workerRoot: string, platform: PlacePlatform): string {
  const out = `${norm(workerRoot)}/ffu-runners`;
  return platform === 'win32' ? out.replace(/\//g, '\\') : out;
}

/** Whether a runner folder is <worker root>/ffu-runners/<one folder> (Windows: not case sensitive). */
export function placedInside(root: string, workerRoot: string, platform: PlacePlatform): boolean {
  const home = norm(runnersHome(workerRoot, platform));
  const x = norm(root);
  const [h, r] = platform === 'win32' ? [home.toLowerCase(), x.toLowerCase()] : [home, x];
  if (!r.startsWith(`${h}/`)) return false;
  const rest = r.slice(h.length + 1);
  return rest.length > 0 && !rest.includes('/');
}

/**
 * Where a runner outside the root would be re-made: <root>/ffu-runners/<its registered name>, else its folder's name. A
 * name that is not a plain folder name (or ffu-runners' shared cargo, rustup and cmake folders) gives none.
 */
export function placeTarget(r: PlacedRunner, reg: RunnerRegistration | undefined, workerRoot: string, platform: PlacePlatform): string | undefined {
  const name = reg?.agentName || path.posix.basename(norm(r.root));
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || /^(cargo|rustup|cmake.*|tmp|_.*)$/i.test(name)) return undefined;
  const home = runnersHome(workerRoot, platform);
  return platform === 'win32' ? `${home}\\${name}` : `${home}/${name}`;
}

export type PlaceMode = 'warn' | 'move' | 'off';

/** daemon.json runnerPlace: "move" and "off" as written, anything else "warn" (stage 1). */
export function runnerPlaceMode(v: unknown): PlaceMode {
  return v === 'move' || v === 'off' ? v : 'warn';
}

export interface MoveEntry {
  name: string;
  from: string;
  to: string;
  unitFile?: string;
  /**
   * copying: the copy is being made; repointed: its start is being pointed at it; stopping: the old listener is being
   * ended; started: the copy is started and checked; verified: it stayed up, its Startup file is next (Windows); done;
   * putback: being put back, a step per look; failed: put back (never tried again by this).
   */
  phase: 'copying' | 'repointed' | 'stopping' | 'started' | 'verified' | 'done' | 'putback' | 'failed';
  at: number;
  why?: string;
  /** w7203: a move tried again once after it failed only because its start could not be changed (see retriable). */
  retried?: boolean;
  /** What starts it, as the last step said ("scheduled task ffu-runner"). */
  how?: string;
  /** done: looks in a row at which neither folder listened (two start the copy again). */
  down?: number;
}

export interface PlaceState {
  moves: MoveEntry[];
  /** w7203: the folders (lower case, normalised) whose failed move was tried once more: never again, however it ended. */
  retried?: string[];
}

/** How long a started copy has to be up and listening (past a session conflict's 4 minutes) before it counts as moved. */
/** How long a runner whose move was undone for a job, or whose copy failed, is left before it is tried again. */
export const RETRY_MS = 30 * 60_000;
export const VERIFY_MS = 6 * 60_000;
/** How long the old listener has to end in after it was told to. */
export const STOP_MS = 90_000;

export interface PlaceMove {
  ops: MoveOps;
  census(): Promise<RunnerCensus>;
  /** The tail of the listener's log (busySince reads it). */
  diag(root: string): string | undefined;
  /** Listener pids a bench turn or the load gate has suspended. */
  paused(): Set<number>;
  /** A load-gate hold has this machine's runners. */
  held(root: string): boolean;
  /** An operations runner (ff-ops-runner): never moved. */
  opsRunner(root: string): boolean;
  /** A restart of the folder by runner env (machine/runnerEnv.ts) is under way: it would start the old folder again. */
  restarting(root: string): boolean;
  /** Whether the runner runs as a Windows service (its .service file); unset: read on disk. Tests stub it (w7343: they named a real profile folder). */
  service?(root: string): boolean;
  /** The work folder its .runner names; unset: read on disk. */
  workFolder?(root: string): string | undefined;
  readState(): PlaceState | undefined;
  writeState(s: PlaceState): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/**
 * The idle listener of a runner folder: there, no job, no worker under it, not suspended, its log not mid-job (a log that
 * cannot be read is not idle). RunnerPlace moves only such a runner, runnerStart.ts rewrites only its logon entry.
 */
export function idleListener(c: RunnerCensus, root: string, p: PlacePlatform, paused: Set<number>, diag: (root: string) => string | undefined): { pid: number } | undefined {
  const l = c.listeners.find((x) => same(x.root, root, p));
  if (!l || l.busy || c.workers.some((w) => same(w.root, root, p)) || paused.has(l.pid)) return undefined;
  const tail = diag(root);
  return tail !== undefined && busySince(tail) === undefined ? { pid: l.pid } : undefined;
}

/**
 * RunnerStart's test before it rewrites a runner's logon entry: its listener runs idle, or no listener and no worker of it
 * runs at all (nothing of it to disturb; a runner whose start failed at boot needs the pointer most, review of #1743).
 * That second case only on Windows, whose process listing throws when it fails: Linux and macOS list with ps, whose
 * failure or timeout gives an empty or partial list that would make a runner mid-job look absent (second review of
 * #1743). Their units and LaunchAgents keep the listener running anyway (runnerUnits.ts restarts a failed unit).
 */
export function quietRunner(c: RunnerCensus, root: string, p: PlacePlatform, paused: Set<number>, diag: (root: string) => string | undefined): boolean {
  if (idleListener(c, root, p, paused, diag)) return true;
  if (p !== 'win32') return false;
  return !c.listeners.some((x) => same(x.root, root, p)) && !c.workers.some((w) => same(w.root, root, p));
}

export interface RunnerPlaceDeps {
  platform: PlacePlatform;
  /** The worker root; without one nothing is looked at. */
  workerRoot: string | undefined;
  /** The runners on this machine (every OS's own way of finding them). */
  runners(): Promise<PlacedRunner[]>;
  /** Whether this instance owns the runner (machine/runnerOwner.ts); another instance's is not its to judge. */
  owns(root: string): boolean;
  registration(root: string): RunnerRegistration | undefined | Promise<RunnerRegistration | undefined>;
  /** Whether a path exists (a re-place target already taken). */
  exists?(p: string): boolean | Promise<boolean>;
  log(text: string): void;
  /** Stage 2: daemon.json runnerPlace, read at every look; unset: "warn". */
  mode?(): PlaceMode | Promise<PlaceMode>;
  /** w8413: why this machine runs no CI runner (machine/noCiRunners.ts): then no look at all, not even a move under way. */
  never?(): string | undefined;
  /** Stage 2's operations and what it judges idleness by; without them nothing is moved. */
  move?: PlaceMove;
}

export interface PlaceFinding {
  name: string;
  root: string;
  agentName?: string;
  target?: string;
}

/**
 * w7203: a failed move is tried once more (never twice) when it failed only because its Windows scheduled task could not be
 * changed (Set-ScheduledTask denied: nothing was ended, the put-back was a no-op on the task) and the check before a move
 * now passes, which it does once the task lets this daemon's user change it. Any other failure stays failed. `done` is the
 * state's `retried` list: a copy that failed, an undo for a job or a restart mid-copy drops the entry, never that mark.
 */
export function retriable(e: MoveEntry, p: PlacePlatform, done: readonly string[] = []): boolean {
  return p === 'win32' && !e.retried && !done.includes(norm(e.from).toLowerCase()) && /^pointing its start at /.test(e.why ?? '') && /Access is denied|0x80070005/i.test(e.why ?? '');
}

const same = (a: string, b: string, p: PlacePlatform) => (p === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b));

/** Finds the owned ffu runners outside <root>/ffu-runners and says each once; under runnerPlace "move" re-makes one inside. */
export class RunnerPlace {
  private readonly d: RunnerPlaceDeps;
  private ticking = false;
  private said = new Set<string>();
  private last: PlaceFinding[] = [];
  /** Runner folders (lower case) not tried again before this time: a move undone for a job, a copy that failed. */
  private retryAt = new Map<string, number>();

  constructor(d: RunnerPlaceDeps) {
    this.d = d;
  }

  /** The runners found outside the root at the last look. */
  outside(): PlaceFinding[] {
    return this.last;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.step();
    } catch (e) {
      this.sayOnce(`error/${(e as Error).message}`, `runner units: runner placement could not look: ${(e as Error).message} (w7019)`);
    } finally {
      this.ticking = false;
    }
  }

  private sayOnce(key: string, text: string) {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.d.log(text);
  }

  private async step() {
    const wr = this.d.workerRoot;
    if (!wr) return;
    // w8413: a machine that runs no CI runner carries on no move either (a move's keep-up or put-back starts a runner)
    if (this.d.never?.()) return;
    // a move under way (a daemon that died in one, a put-back not over) is carried on first, whatever the mode says now;
    // no new move starts while one is
    const open = this.d.move ? await this.advance(this.d.move) : false;
    const mode = (await this.d.mode?.()) ?? 'warn';
    if (mode === 'off') return;
    const p = this.d.platform;
    const mv = mode === 'move' ? this.d.move : undefined;
    const found: PlaceFinding[] = [];
    let moved = false;
    for (const r of await this.d.runners()) {
      const reg = await this.d.registration(r.root);
      if (!isFfuRunner(reg) || !this.d.owns(r.root)) continue;
      if (placedInside(r.root, wr, p)) continue;
      const target = placeTarget(r, reg, wr, p);
      found.push({ name: r.name, root: r.root, ...(reg?.agentName ? { agentName: reg.agentName } : {}), ...(target ? { target } : {}) });
      const taken = !!target && (await this.there(target));
      const takenText = taken ? ` (${target} already exists: a re-place would need another name)` : '';
      this.sayOnce(
        `out/${mv ? 'move' : 'warn'}/${norm(r.root).toLowerCase()}`,
        `runner units: ${r.name} (${r.root}${reg?.agentName && reg.agentName !== r.name ? `, registered as ${reg.agentName}` : ''}) is installed outside ${runnersHome(wr, p)}: ${mv ? 'runnerPlace "move": it is re-made' : 'left where it is and running (warn only); a re-place would re-make it'} ${target ? `in ${target}${takenText}` : '(its name is not a folder name a re-place could use)'} while it is idle (w7019)`,
      );
      if (mv && target && !taken && !moved && !open) moved = await this.moveOne(mv, r, target);
    }
    this.last = found;
  }

  private state(mv: PlaceMove): PlaceState {
    const s = mv.readState();
    return { moves: Array.isArray(s?.moves) ? s.moves : [], ...(Array.isArray(s?.retried) ? { retried: s.retried.filter((x) => typeof x === 'string') } : {}) };
  }

  private save(mv: PlaceMove, s: PlaceState, e: MoveEntry, phase: MoveEntry['phase'], why?: string) {
    e.phase = phase;
    e.at = mv.now();
    if (why) e.why = why;
    else delete e.why;
    if (!s.moves.includes(e)) s.moves.push(e);
    mv.writeState(s);
  }

  /** The idle listener of a runner folder: there, no job, no worker under it, not suspended, its log not mid-job. */
  private idle(mv: PlaceMove, c: RunnerCensus, root: string): { pid: number } | undefined {
    return idleListener(c, root, this.d.platform, mv.paused(), (r) => mv.diag(r));
  }

  private listening(c: RunnerCensus, root: string) {
    return c.listeners.find((x) => same(x.root, root, this.d.platform));
  }

  private async there(p: string): Promise<boolean> {
    return this.d.exists ? this.d.exists(p) : fs.promises.access(p).then(() => true, () => false);
  }

  private skip(r: PlacedRunner, kind: string, text: string): false {
    this.sayOnce(`${kind}/${r.root}`, `runner units: ${r.name} (${r.root}): ${text} (w7019)`);
    return false;
  }

  private say(e: MoveEntry, text: string) {
    this.d.log(`runner units: ${e.name} (${e.from}): ${text} (w7019)`);
  }

  private oldRunner(e: MoveEntry): PlacedRunner {
    return { name: e.name, root: e.from, ...(e.unitFile ? { unitFile: e.unitFile } : {}) };
  }

  private newRunner(e: MoveEntry): PlacedRunner {
    return { ...this.oldRunner(e), root: e.to };
  }

  /** Re-makes one runner in `to` while idle. Answers whether it took a step (one move per look). */
  private async moveOne(mv: PlaceMove, r: PlacedRunner, to: string): Promise<boolean> {
    const p = this.d.platform;
    const s = this.state(mv);
    const had = s.moves.find((e) => same(e.from, r.root, p));
    const retry = had?.phase === 'failed' && retriable(had, p, s.retried);
    if (had?.phase === 'failed' && !retry) {
      return this.skip(r, 'failed', `its re-place in ${had.to} failed before (${had.why ?? 'see the earlier line'}): not tried again by this; it runs where it is`);
    }
    if (had?.phase === 'done') {
      if (this.listening(await mv.census(), r.root)) {
        return this.skip(r, 'again', `was re-made in ${had.to}, and a listener runs in the old folder again, on the same registration: left as it is; something still starts the old folder`);
      }
      return false;
    }
    if (had && !retry) return false;
    const later = this.retryAt.get(norm(r.root).toLowerCase());
    if (later !== undefined && mv.now() < later) return false;
    if (mv.opsRunner(r.root)) return this.skip(r, 'ops', 'an operations runner: not moved');
    if (p === 'win32' && (mv.service ? mv.service(r.root) : await this.there(path.join(r.root, '.service')))) return this.skip(r, 'service', 'runs as a Windows service: not moved by this');
    try {
      checkFolder(r.root, p);
      checkFolder(to, p);
    } catch (err) {
      return this.skip(r, 'path', `${(err as Error).message}: not moved by this`);
    }
    if ((p === 'linux' || p === 'darwin') && !r.unitFile) return this.skip(r, 'unit', 'no unit file or plist found that starts it: not moved by this');
    const work = mv.workFolder ? mv.workFolder(r.root) : workFolderOf(r.root);
    if (work && path.isAbsolute(work)) return this.skip(r, 'work', `its .runner names an absolute work folder (${work}): not moved by this`);
    if (mv.held(r.root)) return this.skip(r, 'held', "a load-gate hold has this machine's runners: moved once it lifts");
    if (mv.restarting(r.root)) return this.skip(r, 'restarting', 'a restart of its own is under way (runner env): moved once it is over');
    const c = await mv.census();
    const l = this.idle(mv, c, r.root);
    if (!l) return this.skip(r, 'busy', this.listening(c, r.root) ? 'busy: moved once it is idle, never mid-job' : 'its listener is not running: moved once it runs idle');
    try {
      // what its put-back would need, checked before anything is made
      await mv.ops.check(r, r.root, to);
    } catch (err) {
      return this.skip(r, 'check', `its start cannot be pointed at ${to} and back (${(err as Error).message}): not moved by this`);
    }
    const e: MoveEntry = { name: r.name, from: r.root, to, ...(r.unitFile ? { unitFile: r.unitFile } : {}), phase: 'copying', at: mv.now(), ...(retry ? { retried: true } : {}) };
    if (retry) {
      // w7203: the check passed, so what failed it before is gone (its task can be changed now): tried this once more
      s.moves = s.moves.filter((x) => x !== had);
      s.retried = [...(s.retried ?? []), norm(r.root).toLowerCase()];
      this.say(e, `its re-place in ${had!.to} failed before (${had!.why}); its start can be changed now, so it is tried once more`);
    }
    this.save(mv, s, e, 'copying');
    try {
      await mv.ops.copy(r, to);
    } catch (err) {
      // nothing was changed but the copy, which the copy removes itself: tried again later
      await mv.ops.discard(to).catch(() => undefined);
      s.moves = s.moves.filter((x) => x !== e);
      mv.writeState(s);
      this.retryAt.set(norm(r.root).toLowerCase(), mv.now() + RETRY_MS);
      this.say(e, `copying it to ${to} failed: ${(err as Error).message}; left running where it is, tried again in ${RETRY_MS / 60_000} min`);
      return true;
    }
    this.save(mv, s, e, 'repointed');
    try {
      e.how = await mv.ops.repoint(r, r.root, to);
      mv.writeState(s);
    } catch (err) {
      await this.putBack(mv, s, e, `pointing its start at ${to} failed: ${(err as Error).message}`);
      return true;
    }
    // a fresh look just before the stop: the copy took a while, and a job, a hold or a restart of its own may have come
    if (mv.held(r.root) || mv.restarting(r.root)) return this.undo(mv, s, e, 'a load-gate hold or a restart of its own came while it was copied');
    const again = this.idle(mv, await mv.census(), r.root);
    if (!again || again.pid !== l.pid) return this.undo(mv, s, e, 'it took a job while it was copied');
    this.save(mv, s, e, 'stopping');
    this.say(e, `idle: copied to ${to}, ${e.how} now starts it there; ending idle listener pid ${l.pid}`);
    try {
      // the stop itself checks again that no job runs under the listener, just before it ends it
      await mv.ops.stop(r, l.pid);
    } catch (err) {
      if (err instanceof JobRunning) return this.undo(mv, s, e, 'a job came just before its listener was ended');
      await this.putBack(mv, s, e, `ending its old listener failed: ${(err as Error).message}`);
      return true;
    }
    if (!(await this.until(mv, STOP_MS, (c2) => !this.listening(c2, r.root)))) {
      await this.putBack(mv, s, e, `its listener was still running ${STOP_MS / 1000} s after it was ended`);
      return true;
    }
    this.save(mv, s, e, 'started');
    try {
      e.how = await mv.ops.start(this.newRunner(e), to);
      mv.writeState(s);
    } catch (err) {
      await this.putBack(mv, s, e, `starting it in ${to} failed: ${(err as Error).message}`);
      return true;
    }
    await this.verify(mv, s, e);
    return true;
  }

  /** Nothing was ended yet: its start points back at the old folder and the copy goes; moved at a later idle look. */
  private async undo(mv: PlaceMove, s: PlaceState, e: MoveEntry, why: string): Promise<true> {
    if (this.listening(await mv.census(), e.to)) {
      // something started the copy after its start was pointed at it (a unit restart): it is never deleted under a listener
      this.say(e, `${why}, but its copy in ${e.to} is listening: checking it stays up instead of undoing it`);
      this.save(mv, s, e, 'started');
      await this.verify(mv, s, e);
      return true;
    }
    this.retryAt.set(norm(e.from).toLowerCase(), mv.now() + RETRY_MS);
    try {
      await mv.ops.repoint(this.oldRunner(e), e.to, e.from);
    } catch (err) {
      await this.putBack(mv, s, e, `${why}, and pointing its start back failed: ${(err as Error).message}`);
      return true;
    }
    const gone = await mv.ops.discard(e.to).then(
      () => 'the copy is gone',
      (err: Error) => `removing the copy failed (${err.message})`,
    );
    s.moves = s.moves.filter((x) => x !== e);
    mv.writeState(s);
    this.say(e, `${why}: its start points at ${e.from} again and ${gone}; tried again in ${RETRY_MS / 60_000} min, moved once it is idle (never mid-job)`);
    return true;
  }

  /** Polls the census until `ok` holds (true), or `ms` passes (false). */
  private async until(mv: PlaceMove, ms: number, ok: (c: RunnerCensus) => boolean): Promise<boolean> {
    const end = mv.now() + ms;
    for (;;) {
      if (ok(await mv.census())) return true;
      if (mv.now() >= end) return false;
      await mv.sleep(5_000);
    }
  }

  /**
   * The copy up and listening for VERIFY_MS without a break, and the old folder not running. Put back only when the copy is
   * not listening 2 x VERIFY_MS after its start (a copy that is listening may be running a job), or the old folder runs again.
   */
  private async verify(mv: PlaceMove, s: PlaceState, e: MoveEntry) {
    let upFrom: number | undefined;
    for (;;) {
      const c = await mv.census();
      const up = !!this.listening(c, e.to);
      if (this.listening(c, e.from)) {
        await this.putBack(mv, s, e, `a listener runs in ${e.from} again beside the copy`);
        return;
      }
      if (!up) upFrom = undefined;
      else upFrom ??= mv.now();
      if (upFrom !== undefined && mv.now() - upFrom >= VERIFY_MS) break;
      if (!up && mv.now() - e.at >= 2 * VERIFY_MS) {
        await this.putBack(mv, s, e, `the copy in ${e.to} was not up and listening for ${VERIFY_MS / 60_000} min after its start (${e.how ?? 'started'})`);
        return;
      }
      await mv.sleep(15_000);
    }
    this.save(mv, s, e, 'verified');
    await this.finish(mv, s, e);
  }

  /** A verified copy: its Startup file (Windows) pointed at it, then done. A failure is tried again at the next look. */
  private async finish(mv: PlaceMove, s: PlaceState, e: MoveEntry) {
    // a reboot between the check and this (the Startup file still starting the old folder): looked at again first
    const c = await mv.census();
    if (this.listening(c, e.from)) return this.putBack(mv, s, e, `a listener runs in ${e.from} again`);
    if (!this.listening(c, e.to)) {
      this.save(mv, s, e, 'started');
      return this.verify(mv, s, e);
    }
    let swapped: string | undefined;
    try {
      swapped = await mv.ops.swapOldStart?.(this.newRunner(e), e.from, e.to);
    } catch (err) {
      this.sayOnce(`swap/${e.from}/${(err as Error).message}`, `runner units: ${e.name} (${e.from}): re-made in ${e.to} and listening, but pointing its Startup file at it failed: ${(err as Error).message}; tried again at the next look (w7019)`);
      return;
    }
    this.save(mv, s, e, 'done');
    const logon = swapped
      ? `; ${swapped} now starts it there at logon (the original kept in ${path.join(this.d.workerRoot!, 'tmp-daemon', 'runner-place')})`
      : mv.ops.swapOldStart
        ? '; no Startup file of this account starts the old folder, so nothing was changed for logon'
        : '';
    this.say(e, `is re-made in ${e.to} and has listened there for ${VERIFY_MS / 60_000} min (${e.how ?? 'started'})${logon}; the old folder is left for its own delete`);
  }

  /**
   * Puts a move back, a step per look until it is: the copy's listener ended only while idle, the start pointed back at the
   * old folder, the old folder started and seen listening, the copy moved out of ffu-runners with its registration files
   * removed. Then failed: never moved again by this.
   */
  private async putBack(mv: PlaceMove, s: PlaceState, e: MoveEntry, why?: string) {
    if (e.phase !== 'putback') {
      this.save(mv, s, e, 'putback', why ?? `a move was under way (${e.phase})`);
      this.say(e, `${e.why}: putting it back in ${e.from}`);
    }
    const wait = (t: string) => this.sayOnce(`putback/${e.from}/${t}`, `runner units: ${e.name} (${e.from}): being put back: ${t}; tried again at the next look (w7019)`);
    const r = this.oldRunner(e);
    try {
      let c = await mv.census();
      const n = this.listening(c, e.to);
      if (n) {
        if (!this.idle(mv, c, e.to)) return wait(`its copy in ${e.to} runs a job: ended once it is idle, never mid-job`);
        try {
          await mv.ops.stop(this.newRunner(e), n.pid);
        } catch (err) {
          if (err instanceof JobRunning) return wait(`its copy in ${e.to} runs a job: ended once it is idle, never mid-job`);
          throw err;
        }
        if (!(await this.until(mv, STOP_MS, (c2) => !this.listening(c2, e.to)))) return wait(`the listener in ${e.to} was still running ${STOP_MS / 1000} s after it was ended`);
      }
      await mv.ops.repoint(r, e.to, e.from);
      c = await mv.census();
      if (!this.listening(c, e.from)) {
        await mv.ops.start(r, e.from);
        if (!(await this.until(mv, STOP_MS, (c2) => !!this.listening(c2, e.from)))) return wait(`started in ${e.from} and not listening yet`);
      }
    } catch (err) {
      return wait(`a step failed: ${(err as Error).message}`);
    }
    const kept = (await this.there(e.to))
      ? await mv.ops.keepFailed(e.to).then(
          (k) => `; the copy is kept in ${k}, its registration files removed`,
          (err: Error) => `; moving the copy out of ${path.dirname(e.to)} failed (${err.message})`,
        )
      : '';
    this.save(mv, s, e, 'failed', e.why);
    this.say(e, `${e.why}: put back, listening in ${e.from} again${kept}; not moved again by this`);
  }

  /**
   * A moved runner whose listener runs in neither folder at two looks in a row (its logon start ran before its drive was
   * there, say) is started again from its copy; one listening, or a copy gone, resets the count.
   */
  private async keepUp(mv: PlaceMove, s: PlaceState, e: MoveEntry) {
    const c = await mv.census();
    if (this.listening(c, e.to) || this.listening(c, e.from) || !(await this.there(e.to))) {
      if (e.down) {
        delete e.down;
        mv.writeState(s);
      }
      return;
    }
    e.down = (e.down ?? 0) + 1;
    mv.writeState(s);
    if (e.down < 2) return;
    delete e.down;
    mv.writeState(s);
    try {
      const how = await mv.ops.start(this.newRunner(e), e.to);
      this.say(e, `re-made in ${e.to}, and no listener ran for it at two looks in a row: started there (${how})`);
    } catch (err) {
      this.sayOnce(`keepup/${e.from}/${(err as Error).message}`, `runner units: ${e.name} (${e.from}): re-made in ${e.to}, no listener runs for it, and starting it failed: ${(err as Error).message}; tried again at later looks (w7019)`);
    }
  }

  /** At every look, whatever the mode: a move under way (a daemon that died in one, a put-back not over) is carried on. */
  private async advance(mv: PlaceMove): Promise<boolean> {
    const s = this.state(mv);
    let open = false;
    for (const e of [...s.moves]) {
      if (e.phase === 'done') {
        await this.keepUp(mv, s, e);
        continue;
      }
      if (e.phase === 'failed') continue;
      open = true;
      if (e.phase === 'putback') {
        await this.putBack(mv, s, e);
        continue;
      }
      if (e.phase === 'verified') {
        await this.finish(mv, s, e);
        continue;
      }
      const c = await mv.census();
      const up = this.listening(c, e.to);
      const old = this.listening(c, e.from);
      if (e.phase === 'copying') {
        // a copy that was being made: removed, so a later look starts over (one listening is put back, never deleted)
        if (up) {
          await this.putBack(mv, s, e, `a copy was being made when the daemon stopped, and it is listening`);
          continue;
        }
        await mv.ops.discard(e.to).catch(() => undefined);
        s.moves = s.moves.filter((x) => x !== e);
        mv.writeState(s);
        this.say(e, `a copy was being made when the daemon stopped: removed; moved at a later idle look`);
      } else if (up && !old) {
        // stopped or started (a reboot after the repoint starts the copy on Linux and macOS too): checked it stays up, its
        // check counted from now (the daemon was down meanwhile)
        this.say(e, `a move was under way (${e.phase}) when the daemon stopped and its copy in ${e.to} is listening: checking it stays up`);
        this.save(mv, s, e, 'started');
        await this.verify(mv, s, e);
      } else if (old && !up && e.phase === 'repointed') await this.undo(mv, s, e, 'a move was under way when the daemon stopped, before its listener was ended');
      else await this.putBack(mv, s, e, `a move was under way (${e.phase}) when the daemon stopped`);
    }
    return open || this.state(mv).moves.some((e) => e.phase !== 'done' && e.phase !== 'failed');
  }
}

/** The work folder a runner's .runner names (relative to its folder unless absolute), or undefined. */
function workFolderOf(root: string): string | undefined {
  try {
    // w8106 review 3: a job can plant a FIFO or a link at .runner; read as a regular file only (readRunnerFile)
    const j = JSON.parse(readRunnerFile(path.join(root, '.runner')).replace(/^\uFEFF/, '')) as { workFolder?: unknown };
    return typeof j.workFolder === 'string' ? j.workFolder : undefined;
  } catch {
    return undefined;
  }
}
