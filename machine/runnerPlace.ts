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
// rule): each step is kept in <root>/tmp/runner-place.json before it is taken; a copy that is not up and listening for
// VERIFY_MS after its start, or a daemon that died in a move whose copy is not running, points the start back at the old
// folder and starts it there, and that runner is not moved again by this (said once). The old folder is never written.
//
// An ffu runner is one whose .runner (the runner's own registration file, written by config.cmd / config.sh) names the
// organisation runner group ffu-machines or the Final-Factory/ffu repository (w6824); the game repo's runners and any
// other repository's are left out.
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from './benchRunners.ts';
import type { MoveOps } from './runnerMove.ts';
import { busySince } from './runnerUnits.ts';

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

/** The registration in <root>/.runner (UTF-8, often with a byte order mark), undefined when it cannot be read. */
export function readRegistration(root: string, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): RunnerRegistration | undefined {
  try {
    const j = JSON.parse(read(path.join(root, '.runner')).replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const s = (k: string) => (typeof j[k] === 'string' ? (j[k] as string) : undefined);
    return { agentName: s('agentName'), poolName: s('poolName'), gitHubUrl: s('gitHubUrl') };
  } catch {
    return undefined;
  }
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
   * copied: the copy is made; repointed: its start is being pointed at it; stopped: the old listener is being ended;
   * started: the copy is started; done: it stayed up; failed: put back (never tried again by this).
   */
  phase: 'copied' | 'repointed' | 'stopped' | 'started' | 'done' | 'failed';
  at: number;
  why?: string;
}

export interface PlaceState {
  moves: MoveEntry[];
}

/** How long a started copy has to be up and listening (past a session conflict's 4 minutes) before it counts as moved. */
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
  readState(): PlaceState | undefined;
  writeState(s: PlaceState): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface RunnerPlaceDeps {
  platform: PlacePlatform;
  /** The worker root; without one nothing is looked at. */
  workerRoot: string | undefined;
  /** The runners on this machine (every OS's own way of finding them). */
  runners(): Promise<PlacedRunner[]>;
  /** Whether this instance owns the runner (machine/runnerOwner.ts); another instance's is not its to judge. */
  owns(root: string): boolean;
  registration(root: string): RunnerRegistration | undefined;
  /** Whether a path exists (a re-place target already taken). */
  exists?(p: string): boolean;
  log(text: string): void;
  /** Stage 2: daemon.json runnerPlace, read at every look; unset: "warn". */
  mode?(): PlaceMode;
  /** Stage 2's operations and what it judges idleness by; without them nothing is moved. */
  move?: PlaceMove;
}

export interface PlaceFinding {
  name: string;
  root: string;
  agentName?: string;
  target?: string;
}

const same = (a: string, b: string, p: PlacePlatform) => (p === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b));

/** Finds the owned ffu runners outside <root>/ffu-runners and says each once; under runnerPlace "move" re-makes one inside. */
export class RunnerPlace {
  private readonly d: RunnerPlaceDeps;
  private ticking = false;
  private said = new Set<string>();
  private last: PlaceFinding[] = [];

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
    // a move a daemon died in is finished or put back first, whatever the mode says now
    if (this.d.move) await this.resume(this.d.move);
    const mode = this.d.mode?.() ?? 'warn';
    if (mode === 'off') return;
    const p = this.d.platform;
    const mv = mode === 'move' ? this.d.move : undefined;
    const found: PlaceFinding[] = [];
    let moved = false;
    for (const r of await this.d.runners()) {
      const reg = this.d.registration(r.root);
      if (!isFfuRunner(reg) || !this.d.owns(r.root)) continue;
      if (placedInside(r.root, wr, p)) continue;
      const target = placeTarget(r, reg, wr, p);
      found.push({ name: r.name, root: r.root, ...(reg?.agentName ? { agentName: reg.agentName } : {}), ...(target ? { target } : {}) });
      const taken = !!target && (this.d.exists ?? fs.existsSync)(target);
      const takenText = taken ? ` (${target} already exists: a re-place would need another name)` : '';
      this.sayOnce(
        `out/${mv ? 'move' : 'warn'}/${norm(r.root).toLowerCase()}`,
        `runner units: ${r.name} (${r.root}${reg?.agentName && reg.agentName !== r.name ? `, registered as ${reg.agentName}` : ''}) is installed outside ${runnersHome(wr, p)}: ${mv ? 'runnerPlace "move": it is re-made' : 'left where it is and running (warn only); a re-place would re-make it'} ${target ? `in ${target}${takenText}` : '(its name is not a folder name a re-place could use)'} while it is idle (w7019)`,
      );
      if (mv && target && !taken && !moved) moved = await this.moveOne(mv, r, target);
    }
    this.last = found;
  }

  private state(mv: PlaceMove): PlaceState {
    const s = mv.readState();
    return { moves: Array.isArray(s?.moves) ? s.moves : [] };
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
    const p = this.d.platform;
    const l = c.listeners.find((x) => same(x.root, root, p));
    if (!l || l.busy || c.workers.some((w) => same(w.root, root, p)) || mv.paused().has(l.pid)) return undefined;
    return busySince(mv.diag(root)) === undefined ? { pid: l.pid } : undefined;
  }

  private listening(c: RunnerCensus, root: string) {
    return c.listeners.find((x) => same(x.root, root, this.d.platform));
  }

  private skip(r: PlacedRunner, kind: string, text: string): false {
    this.sayOnce(`${kind}/${r.root}`, `runner units: ${r.name} (${r.root}): ${text} (w7019)`);
    return false;
  }

  /** Re-makes one runner in `to` while idle. Answers whether it took a step (one move per look). */
  private async moveOne(mv: PlaceMove, r: PlacedRunner, to: string): Promise<boolean> {
    const p = this.d.platform;
    const s = this.state(mv);
    const had = s.moves.find((e) => same(e.from, r.root, p));
    if (had?.phase === 'failed') {
      return this.skip(r, 'failed', `its re-place in ${had.to} failed before (${had.why ?? 'see the earlier line'}): not tried again by this; it runs where it is`);
    }
    if (had) return false;
    if (mv.opsRunner(r.root)) return this.skip(r, 'ops', 'an operations runner: not moved');
    if (p === 'win32' && fs.existsSync(path.join(r.root, '.service'))) return this.skip(r, 'service', 'runs as a Windows service: not moved by this');
    if (mv.held(r.root)) return this.skip(r, 'held', "a load-gate hold has this machine's runners: moved once it lifts");
    const c = await mv.census();
    const l = this.idle(mv, c, r.root);
    if (!l) return this.skip(r, 'busy', this.listening(c, r.root) ? 'busy: moved once it is idle, never mid-job' : 'its listener is not running: moved once it runs idle');
    const e: MoveEntry = { name: r.name, from: r.root, to, ...(r.unitFile ? { unitFile: r.unitFile } : {}), phase: 'copied', at: mv.now() };
    const say = (t: string) => this.d.log(`runner units: ${r.name} (${r.root}): ${t} (w7019)`);
    try {
      await mv.ops.copy(r, to);
    } catch (err) {
      this.save(mv, s, e, 'failed', `copying it failed: ${(err as Error).message}`);
      say(`copying it to ${to} failed: ${(err as Error).message}; left running where it is, not tried again by this`);
      return true;
    }
    this.save(mv, s, e, 'repointed');
    let what: string;
    try {
      what = await mv.ops.repoint(r, r.root, to);
    } catch (err) {
      await this.putBack(mv, s, e, `pointing its start at ${to} failed: ${(err as Error).message}`, false);
      return true;
    }
    // a fresh look just before the stop: the copy took a while, and a job may have come
    const again = this.idle(mv, await mv.census(), r.root);
    if (!again || again.pid !== l.pid) {
      try {
        await mv.ops.repoint(r, to, r.root);
      } catch (err) {
        await this.putBack(mv, s, e, `it took a job while it was copied, and pointing its start back failed: ${(err as Error).message}`, false);
        return true;
      }
      const gone = await fs.promises.rm(to, { recursive: true, force: true }).then(
        () => 'the copy is gone',
        (err: Error) => `removing the copy failed (${err.message})`,
      );
      s.moves = s.moves.filter((x) => x !== e);
      mv.writeState(s);
      say(`took a job while it was copied: its start points at ${r.root} again and ${gone}; moved once it is idle (never mid-job)`);
      return true;
    }
    this.save(mv, s, e, 'stopped');
    say(`idle: copied to ${to}, ${what} now starts it there; ending idle listener pid ${l.pid}`);
    try {
      await mv.ops.stop(r, l.pid);
      if (!(await this.until(mv, STOP_MS, (c2) => !this.listening(c2, r.root)))) throw new Error(`its listener was still running ${STOP_MS / 1000} s later`);
    } catch (err) {
      await this.putBack(mv, s, e, `ending its old listener failed: ${(err as Error).message}`, true);
      return true;
    }
    this.save(mv, s, e, 'started');
    let how: string;
    try {
      how = await mv.ops.start({ ...r, root: to }, to);
    } catch (err) {
      await this.putBack(mv, s, e, `starting it in ${to} failed: ${(err as Error).message}`, true);
      return true;
    }
    await this.verify(mv, s, e, r, how);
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

  /** The copy up and listening for VERIFY_MS without a break, and the old folder not running; else put back. */
  private async verify(mv: PlaceMove, s: PlaceState, e: MoveEntry, r: PlacedRunner, how: string) {
    const since = mv.now();
    let upFrom: number | undefined;
    for (;;) {
      const c = await mv.census();
      const up = !!this.listening(c, e.to) && !this.listening(c, e.from);
      if (!up) upFrom = undefined;
      else upFrom ??= mv.now();
      if (upFrom !== undefined && mv.now() - upFrom >= VERIFY_MS) break;
      if (mv.now() - since >= 2 * VERIFY_MS) {
        await this.putBack(mv, s, e, `the copy in ${e.to} was not up and listening for ${VERIFY_MS / 60_000} min after its start (${how})`, true);
        return;
      }
      await mv.sleep(15_000);
    }
    this.save(mv, s, e, 'done');
    let removed: string | undefined;
    let note = '';
    try {
      removed = await mv.ops.removeOldStart?.({ ...r, root: e.to }, e.from, e.to);
    } catch (err) {
      note = `; deleting its old Startup file failed: ${(err as Error).message}`;
    }
    this.d.log(`runner units: ${e.name} (${e.from}) is re-made in ${e.to} and has listened there for ${VERIFY_MS / 60_000} min (${how})${removed ? `; deleted ${removed}, which started the old folder` : ''}${note}; the old folder is left for its own delete (w7019)`);
  }

  /** Points the start back at the old folder and starts it there if it is not running; never moved again by this. */
  private async putBack(mv: PlaceMove, s: PlaceState, e: MoveEntry, why: string, stopNew: boolean) {
    const r: PlacedRunner = { name: e.name, root: e.from, ...(e.unitFile ? { unitFile: e.unitFile } : {}) };
    const steps: string[] = [];
    try {
      if (stopNew) {
        const n = this.listening(await mv.census(), e.to);
        if (n || this.d.platform !== 'win32') await mv.ops.stop({ ...r, root: e.to }, n?.pid);
      }
      await mv.ops.repoint(r, e.to, e.from).then(
        (w) => steps.push(`${w} starts ${e.from} again`),
        (err: Error) => steps.push(`pointing its start back: ${err.message}`),
      );
      if (!this.listening(await mv.census(), e.from)) steps.push(`started (${await mv.ops.start(r, e.from)})`);
      // kept for a look, out of ffu-runners: a second folder with its registration there would be listed as a runner
      if (fs.existsSync(e.to)) {
        const keep = path.join(this.d.workerRoot!, 'tmp', 'runner-place', `${path.basename(e.to)}.failed-${mv.now()}`);
        fs.mkdirSync(path.dirname(keep), { recursive: true });
        fs.renameSync(e.to, keep);
        steps.push(`the copy kept in ${keep}`);
      }
    } catch (err) {
      steps.push(`putting it back failed: ${(err as Error).message}`);
    }
    this.save(mv, s, e, 'failed', why);
    this.d.log(`runner units: ${e.name} (${e.from}): ${why}: put back (${steps.join('; ') || 'nothing to undo'}); not moved again by this (w7019)`);
  }

  /** A move a daemon died in: verified if its copy is listening and the old folder is not, else put back. */
  private async resume(mv: PlaceMove) {
    const s = this.state(mv);
    for (const e of [...s.moves]) {
      if (e.phase === 'done' || e.phase === 'failed') continue;
      const c = await mv.census();
      const r: PlacedRunner = { name: e.name, root: e.from, ...(e.unitFile ? { unitFile: e.unitFile } : {}) };
      if (e.phase === 'copied') {
        // the copy was made and nothing else: removed, so the next look starts over
        await fs.promises.rm(e.to, { recursive: true, force: true }).catch(() => undefined);
        s.moves = s.moves.filter((x) => x !== e);
        mv.writeState(s);
      } else if ((e.phase === 'started' || e.phase === 'stopped') && this.listening(c, e.to) && !this.listening(c, e.from)) {
        this.d.log(`runner units: ${e.name} (${e.from}): a move was under way when the daemon stopped and its copy in ${e.to} is listening: checking it stays up (w7019)`);
        await this.verify(mv, s, e, r, 'started before the daemon stopped');
      } else await this.putBack(mv, s, e, `a move was under way (${e.phase}) when the daemon stopped`, e.phase !== 'repointed');
    }
  }
}
