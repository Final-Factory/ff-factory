// w7737: an exclusive timing turn holds other agents' build tools back.
//
// An exclusive bench turn already closes editors, asks players to quit, ends batch Unity (benchTurn.ts) and pauses idle CI
// runner listeners (benchRunners.ts). Nothing held back the Rust tool chain other agents run themselves: during w7664's
// turn on LothDesktop (ticket t00001293, 2026-12-02 14:35:53-14:38:09Z) other sessions ran cargo fmt, clippy and tests, a
// cargo build.sh and a release ffu-server beside the timing (w7719). A guard on commands cannot catch them (a build inside
// `bash build.sh` passes any guard), so this looks at the processes themselves.
//
// While a timed exclusive ticket is granted here, it lists the build tools (cargo, rustc, clippy-driver, rustdoc, rustfmt,
// the linkers, build scripts, every ffu* binary) that another agent session started: FF_SESSION_ID set and not the holder's.
// It never picks:
// - the holder's own session, or anything below the holder's process (ownerPid);
// - a process with no FF session (a person's own work), or one started for a person (FF_FOR_PERSON);
// - a CI job's process (below a Runner.Worker on every OS; also GITHUB_ACTIONS / RUNNER_TRACKING_ID, read on Windows only):
//   runners have their own pause;
// - the daemon's timed run (FF_TIMED_RUN) or a Unity MCP server (FF_UNITY_MCP);
// - the agent host, claude, node, the daemon, Unity, shells, python or git, whose names are not build tools;
// - ffu-mcp and ffu-slot, an agent's own tool bridge and slot tool.
//
// Stage 1 (#1862, daemon.json benchQuiet "warn") only logged what it would suspend, once per change of the set. Stage 2
// (lothsahn's go on 2026-12-04: "Yes, pause them, but resume any process that has been paused for 15 minutes even if
// the…", the default now, "enforce") suspends them (SIGSTOP; NtSuspendProcess on Windows, as benchRunners.ts does to runner
// listeners) and resumes them when the turn ends, or once one has been paused PAUSE_CAP_MS even while the turn goes on; a
// process resumed by the cap is not paused again in that turn. What it paused is kept in
// <root>/daemon/bench.queue/quiet.json, so a daemon restarted mid-turn still resumes it.

import fs from 'node:fs';
import path from 'node:path';
import { descendsFrom } from './benchTurn.ts';
import { runnerCensus } from './benchRunners.ts';
import type { ProcEnv } from './leftovers.ts';
import type { Proc } from './unity.ts';

export type BenchQuietMode = 'off' | 'warn' | 'enforce';

/** lothsahn (w7737): a process paused this long is resumed even while the turn goes on. */
export const PAUSE_CAP_MS = 15 * 60_000;

/** The build tools an exclusive turn holds back, by image name (no extension, lower case). */
export const BUILD_TOOL_RE = /^(cargo|cargo-clippy|cargo-fmt|rustc|clippy-driver|rustdoc|rustfmt|link|lld|ld|ld\.lld|ld64\.lld|rust-lld|lld-link|cc|cargo-nextest|build-script-[\w-]+|ffu[\w-]*)$/;
/** ffu* binaries that are an agent's own tooling, not a build or a run. */
export const NEVER_IMAGES = new Set(['ffu-mcp', 'ffu-slot']);

/**
 * The path of the program a process runs, as its command line gives it. w7749 F3: macOS and Linux command lines (ps) leave a
 * path with spaces unquoted, so an absolute first word that is no file is joined with the next words until the joined path
 * is one (`exists`, the disk by default); a first word that is a file (/bin/bash) is never extended.
 */
export function programOf(cmd: string, exists: (p: string) => boolean = fileExists): string {
  const c = cmd.trim();
  if (c.startsWith('"')) {
    const end = c.indexOf('"', 1);
    return c.slice(1, end > 0 ? end : undefined);
  }
  const words = c.split(/\s+/);
  const first = words[0] ?? '';
  if (!first.startsWith('/') || words.length < 2 || exists(first)) return first;
  for (let i = 2; i <= words.length && i <= 12; i++) {
    if (words[i - 1].startsWith('-')) break;
    const joined = words.slice(0, i).join(' ');
    if (exists(joined)) return joined;
  }
  return first;
}

/** Cached: every absolute command line is looked at each tick, and a program's path stays a file or not. */
const existsCache = new Map<string, boolean>();
function fileExists(p: string): boolean {
  let v = existsCache.get(p);
  if (v === undefined) {
    try {
      v = fs.statSync(p).isFile();
    } catch {
      v = false;
    }
    if (existsCache.size > 5000) existsCache.clear();
    existsCache.set(p, v);
  }
  return v;
}

/** The program a process runs, lower case and without .exe: Windows' image name, else the last part of programOf. */
export function imageOf(p: Pick<Proc, 'cmd' | 'name'>, exists?: (p: string) => boolean): string {
  const first = p.name || programOf(p.cmd, exists);
  return path.basename(first.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
}

/**
 * w7749 F2: a test binary cargo built (target/<profile>/deps/<crate>-<hash>, an integration test such as
 * failover-61b5f9b5559a661a, which no name rule catches), and cargo-nextest (in BUILD_TOOL_RE).
 */
export const TARGET_DEPS_RE = /(^|[\\/])target[\\/](?:[^\\/]+[\\/])*deps[\\/][^\\/]+-[0-9a-f]{16}(\.exe)?$/i;

export const isBuildTool = (p: Pick<Proc, 'cmd' | 'name'>, exists?: (p: string) => boolean) => {
  const prog = programOf(p.cmd, exists);
  const img = path.basename((p.name || prog).replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (NEVER_IMAGES.has(img)) return false;
  return BUILD_TOOL_RE.test(img) || TARGET_DEPS_RE.test(prog);
};

export interface QuietHolder {
  ticket: string;
  session?: string;
  ownerPid?: number;
}

export interface QuietPick {
  pid: number;
  image: string;
  session: string;
}

/** The build-tool processes `tick` would hold under holder `h`: other agent sessions' only (see the file's head). */
/**
 * The build tools whose environment is worth reading: neither below the holder's process nor below a CI job (w7749 F1: a
 * turn whose only build tools are the holder's own reads no environment).
 */
export function quietCandidates(procs: Proc[], h: QuietHolder): Proc[] {
  const jobs = runnerCensus(procs).workers.map((w) => w.pid);
  return procs.filter((p) => isBuildTool(p) && !descendsFrom(p.pid, h.ownerPid, procs) && !jobs.some((w) => descendsFrom(p.pid, w, procs)));
}

export function quietPicks(procs: Proc[], envs: Map<number, ProcEnv>, h: QuietHolder): QuietPick[] {
  const out: QuietPick[] = [];
  for (const p of quietCandidates(procs, h)) {
    const e = envs.get(p.pid);
    if (!e?.session || e.person || e.ci || e.run || e.mcp) continue;
    if (h.session && e.session === h.session) continue;
    out.push({ pid: p.pid, image: imageOf(p), session: e.session });
  }
  return out.sort((a, b) => a.pid - b.pid);
}

/** One process the turn paused: pid and command line (a reused pid with another command line is not it), and when. */
export interface QuietPaused {
  pid: number;
  cmd: string;
  image: string;
  session: string;
  at: number;
}

/** <root>/daemon/bench.queue/quiet.json: what the turn paused, so a restarted daemon resumes it. */
export interface QuietState {
  ticket: string;
  paused: QuietPaused[];
}

export const quietFile = (root: string) => path.join(root, 'daemon', 'bench.queue', 'quiet.json');

export function readQuietFile(root: string): QuietState | undefined {
  try {
    return JSON.parse(fs.readFileSync(quietFile(root), 'utf8')) as QuietState;
  } catch {
    return undefined;
  }
}

/** Written whole (rename); errors are logged, never thrown. */
export function writeQuietFile(root: string, s: QuietState, log: (t: string) => void = () => undefined) {
  const file = quietFile(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s));
    fs.renameSync(tmp, file);
  } catch (e) {
    log(`bench quiet: could not write ${file}: ${(e as Error).message}`);
  }
}

export interface BenchQuietDeps {
  mode: BenchQuietMode;
  /** The granted exclusive timing ticket here, if any (daemon.timedHolderHere: a person's play hold is no timing). */
  holder(): QuietHolder | undefined;
  procs(): Promise<Proc[]>;
  /** FF_SESSION_ID and the other FF variables of these pids, with the CI flag (leftovers.ts readEnvs). */
  envOf(pids: number[]): Promise<Map<number, ProcEnv>>;
  log(line: string): void;
  /** enforce: suspend (resume false) or resume a process; answers why it could not, nothing when done. */
  suspend?(pid: number, resume: boolean): string | void | Promise<string | void>;
  /** enforce: quiet.json, read once at the start and written on every change. */
  read?(): QuietState | undefined;
  write?(s: QuietState): void;
  now?(): number;
}

const keyOf = (p: { pid: number; cmd: string }) => `${p.pid} ${p.cmd}`;
const listOf = (ps: { pid: number; image: string; session: string }[]) =>
  ps.map((p) => `${p.image} ${p.pid} (session ${p.session.slice(0, 8)})`).join(', ');

export class BenchQuiet {
  private said = '';
  private busy = false;
  /** w7749 F1: environments read this ticket, by pid and command line (a process's environment does not change). */
  private envs = new Map<string, ProcEnv | null>();
  private envTicket = '';
  /** enforce: what this turn paused (by key) and the ticket it paused them for. */
  private paused = new Map<string, QuietPaused>();
  private pausedTicket = '';
  /** enforce: processes the cap resumed this ticket; never paused again in it. */
  private capped = new Set<string>();
  private loaded = false;
  private readonly d: BenchQuietDeps;
  constructor(d: BenchQuietDeps) {
    this.d = d;
  }

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }

  /** What is paused now (the dashboard and tests). */
  pausedNow(): QuietPaused[] {
    return [...this.paused.values()];
  }

  private save() {
    this.d.write?.({ ticket: this.pausedTicket, paused: [...this.paused.values()] });
  }

  /** Resume these paused processes that still run (procs: the live listing; a gone or reused pid is only forgotten). */
  private async resume(keys: string[], procs: Proc[] | undefined, why: string): Promise<void> {
    const live = procs ? new Set(procs.map(keyOf)) : undefined;
    const done: QuietPaused[] = [];
    for (const k of keys) {
      const p = this.paused.get(k);
      if (!p) continue;
      if (!live || live.has(k)) {
        const err = await this.d.suspend?.(p.pid, true);
        if (err) {
          this.d.log(`bench quiet: ${this.pausedTicket}: could not resume ${p.image} ${p.pid}: ${err}`);
          continue;
        }
        done.push(p);
      }
      this.paused.delete(k);
    }
    if (done.length) this.d.log(`bench quiet: ${this.pausedTicket}: resumed ${done.length} process(es) (${why}, w7737): ${listOf(done)}`);
    if (keys.length) this.save();
  }

  async tick(): Promise<void> {
    if (this.d.mode === 'off' || this.busy) return;
    const enforce = this.d.mode === 'enforce' && !!this.d.suspend;
    this.busy = true;
    try {
      if (enforce && !this.loaded) {
        this.loaded = true;
        const st = this.d.read?.();
        if (st?.paused?.length) {
          this.pausedTicket = st.ticket;
          for (const p of st.paused) this.paused.set(keyOf(p), p);
          this.d.log(`bench quiet: ${st.ticket}: ${st.paused.length} process(es) paused before the daemon started: kept to the turn's end or the cap`);
        }
      }
      const h = this.d.holder();
      if (!h || (this.paused.size && this.pausedTicket !== h.ticket)) {
        if (this.paused.size) await this.resume([...this.paused.keys()], await this.d.procs(), h ? 'another ticket holds the machine' : 'the turn ended');
        this.capped.clear();
        if (!h) {
          this.said = '';
          this.envs.clear();
          this.envTicket = '';
          return;
        }
      }
      const procs = await this.d.procs();
      if (this.envTicket !== h.ticket) {
        this.envTicket = h.ticket;
        this.envs.clear();
        this.capped.clear();
      }
      this.pausedTicket = h.ticket;
      const cands = quietCandidates(procs, h);
      const unread = cands.filter((p) => !this.envs.has(keyOf(p)));
      if (unread.length) {
        const got = await this.d.envOf(unread.map((p) => p.pid));
        for (const p of unread) this.envs.set(keyOf(p), got.get(p.pid) ?? null);
      }
      const live = new Set(cands.map(keyOf));
      for (const k of this.envs.keys()) if (!live.has(k)) this.envs.delete(k);
      const envs = new Map<number, ProcEnv>();
      for (const p of cands) {
        const e = this.envs.get(keyOf(p));
        if (e) envs.set(p.pid, e);
      }
      const picks = cands.length ? quietPicks(procs, envs, h) : [];
      if (!enforce) {
        this.warn(h, picks);
        return;
      }
      // the cap: one paused PAUSE_CAP_MS runs again, and stays running this turn; a process that ended is forgotten
      const all = new Set(procs.map(keyOf));
      const t = this.now();
      const over = [...this.paused.entries()].filter(([k, p]) => all.has(k) && t - p.at >= PAUSE_CAP_MS).map(([k]) => k);
      for (const k of over) this.capped.add(k);
      if (over.length) await this.resume(over, procs, `paused ${PAUSE_CAP_MS / 60_000} min, the cap`);
      const gone = [...this.paused.keys()].filter((k) => !all.has(k));
      if (gone.length) {
        for (const k of gone) this.paused.delete(k);
        this.save();
      }
      const cmdOf = new Map(procs.map((p) => [p.pid, p.cmd]));
      const fresh = picks.filter((p) => {
        const k = `${p.pid} ${cmdOf.get(p.pid)}`;
        return !this.paused.has(k) && !this.capped.has(k);
      });
      const done: QuietPaused[] = [];
      for (const p of fresh) {
        const err = await this.d.suspend!(p.pid, false);
        if (err) {
          this.d.log(`bench quiet: ${h.ticket}: could not pause ${p.image} ${p.pid}: ${err}`);
          continue;
        }
        const q = { pid: p.pid, cmd: cmdOf.get(p.pid) ?? '', image: p.image, session: p.session, at: t };
        this.paused.set(keyOf(q), q);
        done.push(q);
      }
      if (done.length) {
        this.save();
        this.d.log(`bench quiet: ${h.ticket}: paused ${done.length} build tool process(es) of other sessions to the turn's end or ${PAUSE_CAP_MS / 60_000} min (w7737): ${listOf(done)}`);
      }
    } catch (e) {
      this.d.log(`bench quiet: ${this.d.holder()?.ticket ?? '-'}: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  /** Stage 1's log: what it would suspend, once per change of the set. */
  private warn(h: QuietHolder, picks: QuietPick[]) {
    const key = `${h.ticket}:${picks.map((p) => p.pid).join(',')}`;
    if (key === this.said) return;
    const first = !this.said.startsWith(`${h.ticket}:`);
    this.said = key;
    if (!picks.length) {
      if (!first) this.d.log(`bench quiet: ${h.ticket}: no other session's build tool runs now (warn-only, w7737)`);
      return;
    }
    this.d.log(`bench quiet: ${h.ticket}: would suspend ${picks.length} build tool process(es) of other sessions (warn-only, w7737): ${listOf(picks)}`);
  }
}
