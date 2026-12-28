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
// process resumed by the cap is not paused again in that turn.
//
// w11514: 15 minutes was shorter than a turn (30, and its 5-minute warning), so on biscuit on 2026-12-24 the second half of
// every longer turn timed beside the builds the first half had held back, and each compiler a resumed cargo started was
// paused anew for its own 15. For a timed turn the cap is now TURN_PAUSE_CAP_MS, which outlasts a turn, counted per
// session from its first pause and only once the turn's clock runs (while CI jobs still drain, builds run): a session's
// build stands still once per turn, whole, and runs on whole. Turns back to back hold a session back TURN_PAUSE_CHAIN_MS in
// all. The bench queue ends a turn at its limit for what it holds back (benchOverlap.ts), and what still runs beside it is
// in the ticket's result. The other holders (nightly, CI memory, an editor's start) keep the 15 minutes. What it paused is kept in
// <root>/daemon/bench.queue/quiet.json, so a daemon restarted mid-turn still resumes it.
//
// w8095's review found ways a process could stay suspended for good; so: each process is checked to be the one listed right
// before it is signalled (quietSignal.ts: image and start time, through one handle on Windows); an entry is written before
// its suspend and kept when the suspend did not answer; it leaves the list only once resumed or once no process with its
// identity runs; quiet.json is read and resumed in every mode ("warn" and "off" too); and the daemon resumes everything when
// it stops (release).

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { descendsFrom } from './benchTurn.ts';
import { runnerCensus } from './benchRunners.ts';
import type { ProcEnv } from './leftovers.ts';
import type { QuietResult, QuietSignal } from './quietSignal.ts';
import type { Proc } from './unity.ts';
import { startCheck } from '../server/startChecks.ts';
import { throttleProcs, type ProcessThrottleEvent } from '../shared/processThrottle.ts';

export type BenchQuietMode = 'off' | 'warn' | 'enforce';

/** lothsahn (w7737): a process paused this long is resumed even while the turn goes on. */
export const PAUSE_CAP_MS = 15 * 60_000;

/** w11514: a timed turn's cap, per session: its 30 minutes and 5-minute warning (bench_queue.py QUIET_MAX_MIN). */
export const TURN_PAUSE_CAP_MS = 35 * 60_000;
/** w11514: the most a session is held back by turns that follow each other with less than CHAIN_BREAK_MS to run between. */
export const TURN_PAUSE_CHAIN_MS = 90 * 60_000;
export const CHAIN_BREAK_MS = 10 * 60_000;

const TURN_ENDED = 'the turn ended';

/** The build tools an exclusive turn holds back, by image name (no extension, lower case). */
export const BUILD_TOOL_RE =
  /^(cargo|cargo-clippy|cargo-fmt|rustc|clippy-driver|rustdoc|rustfmt|link|lld|ld|ld\.lld|ld64\.lld|rust-lld|lld-link|cc|cargo-nextest|build-script-[\w-]+|ffu[\w-]*)$/;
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
  return path
    .basename(first.replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/\.exe$/, '');
}

/**
 * w7749 F2: a test binary cargo built (target/<profile>/deps/<crate>-<hash>, an integration test such as
 * failover-61b5f9b5559a661a, which no name rule catches), and cargo-nextest (in BUILD_TOOL_RE).
 */
export const TARGET_DEPS_RE = /(^|[\\/])target[\\/](?:[^\\/]+[\\/])*deps[\\/][^\\/]+-[0-9a-f]{16}(\.exe)?$/i;

export const isBuildTool = (p: Pick<Proc, 'cmd' | 'name'>, exists?: (p: string) => boolean) => {
  const prog = programOf(p.cmd, exists);
  const img = path
    .basename((p.name || prog).replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/\.exe$/, '');
  if (NEVER_IMAGES.has(img)) return false;
  return BUILD_TOOL_RE.test(img) || TARGET_DEPS_RE.test(prog);
};

export interface QuietHolder {
  ticket: string;
  session?: string;
  ownerPid?: number;
  /** w11662: the holder's own sandboxes, whose player slots its players run from (nightlyPlayers.ts). */
  sandboxes?: string[];
  /** w10817: pause only these images (ciMemory.ts); unset, every build tool. */
  only?: RegExp;
  /** Why it pauses, and why it stops, for the log and the paused session's note; unset, a timed run's. */
  why?: string;
  over?: string;
  /** w10898: of these builds, the sessions that wait now and why; the others run. Unset, every one waits to the ticket's end. */
  hold?: (builds: QuietBuild[]) => Map<string, string>;
  /** With hold: memory is back, so a build that runs may be paused again for the whole cap (as a new ticket would allow). */
  fresh?: boolean;
  /** w11514: a timed turn: TURN_PAUSE_CAP_MS per session, and each look at it goes to onLook. */
  timed?: boolean;
  /** w11514: this machine's CI jobs still drain, so the turn's clock has not started: nothing is paused yet. */
  draining?: boolean;
}

/** w11514: the build tools beside a timed turn at one look, once it paused what it could. */
export interface QuietLook {
  holder: QuietHolder;
  procs: Proc[];
  /** Still running: who (a session, or someone outside FF Factory), and why it was not held back. */
  running: { who: string; image: string; why?: string }[];
  /** The sessions whose builds stand still for the turn. */
  paused: string[];
  /** Deployed servers of no session (standingServer), by program: no build, and beside every turn here alike. */
  standing?: string[];
}

export const OUTSIDE = 'someone outside FF Factory';

/**
 * w11514: the program of an installed FFU server (biscuit's ffu-world services run <world>/bin/ffu-server all day), else
 * undefined. BUILD_TOOL_RE takes every ffu* image, so on 2026-12-26 a turn there (t00000801) was called NOT QUIET for a
 * server that ran beside every turn before it. One from a cargo target or inside a worker install is somebody's test run,
 * except the shared worlds' own folders right under the install, where ffu's tools/world/deploy.sh puts them
 * (<root>/ffu-world, <root>/ffu-world-ff1): the first rule left those out too, so t00000814 was still NOT QUIET for them.
 */
export function standingServer(p: Pick<Proc, 'cmd' | 'name'>, workerRoot?: string, exists?: (p: string) => boolean): string | undefined {
  if (!/^ffu-server(-\w+)?$/.test(imageOf(p, exists))) return undefined;
  const flat = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '');
  const prog = flat(programOf(p.cmd, exists));
  if (!/\/bin\/[^/]+$/.test(prog) || /\/target\//.test(prog)) return undefined;
  const root = workerRoot && `${flat(workerRoot).toLowerCase()}/`;
  if (root && prog.toLowerCase().startsWith(root) && !/^ffu-world(-\w+)?\/bin\/[^/]+$/i.test(prog.slice(root.length))) return undefined;
  return prog;
}

/** One session's compile tools (w10898): what they hold in memory, and whether a compiler or linker runs (not cargo alone). */
export interface QuietBuild {
  session: string;
  heldGB: number;
  compiling: boolean;
}

/** The picks by session, in the order of their lowest pid. */
export function quietBuilds(picks: QuietPick[], memGB: Map<number, number>): QuietBuild[] {
  const out = new Map<string, QuietBuild>();
  for (const p of picks) {
    const b = out.get(p.session) ?? { session: p.session, heldGB: 0, compiling: false };
    b.heldGB += memGB.get(p.pid) ?? 0;
    b.compiling ||= !p.image.startsWith('cargo');
    out.set(p.session, b);
  }
  return [...out.values()];
}

export interface QuietPick {
  pid: number;
  image: string;
  session: string;
}

/**
 * w11425: while a nightly e2e battery holds its shared bench ticket ("nightly battery ..."), return a QuietHolder so
 * BenchQuiet pauses other agents' heavy build tools (cargo/rustc/clippy/ffu*, subject to PAUSE_CAP_MS) during play tests.
 */
export function nightlyQuietHolder(
  tickets: readonly { ticket: string; what?: string; pid?: number; ownerPid?: number; session?: string; sandbox?: string; granted?: unknown; revoked?: unknown }[],
  alive: (pid: number) => boolean = () => true,
): QuietHolder | undefined {
  const active = tickets.find((t) => !!t.granted && !t.revoked && /^nightly battery\b/i.test(t.what ?? '') && (!t.pid || alive(t.pid)));
  if (!active) return undefined;
  return {
    ticket: active.ticket,
    session: active.session,
    ownerPid: active.ownerPid ?? active.pid,
    ...(active.sandbox ? { sandboxes: [active.sandbox] } : {}),
    why: `nightly e2e play tests (${active.what})`,
    over: 'nightly e2e play tests finished',
  };
}

/**
 * The build tools whose environment is worth reading: neither below the holder's process nor below a CI job (w7749 F1: a
 * turn whose only build tools are the holder's own reads no environment).
 */
export function quietCandidates(procs: Proc[], h: QuietHolder): Proc[] {
  const jobs = runnerCensus(procs).workers.map((w) => w.pid);
  return procs.filter((p) => isBuildTool(p) && (!h.only || h.only.test(imageOf(p))) && !descendsFrom(p.pid, h.ownerPid, procs) && !jobs.some((w) => descendsFrom(p.pid, w, procs)));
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

/**
 * One process the turn paused, or set out to: an entry is written before its suspend (w8095 finding 3), and one whose suspend
 * did not answer is kept as if it took (finding 4). It leaves the list only once resumed, or once quietSignal says no
 * process with its identity runs (finding 1: never because the listing shows its pid running something else).
 */
export interface QuietPaused {
  pid: number;
  cmd: string;
  image: string;
  session: string;
  /** when its pause began: the cap counts from it */
  at: number;
  /** the listing that picked it was taken before this (ms): a process at its pid that started later is another one */
  before: number;
  /** its own start as the system gives it, once a suspend answered (quietSignal) */
  id?: string;
}

/** <root>/daemon/bench.queue/quiet.json: what the turn paused, so a restarted daemon resumes it in any mode. */
export interface QuietState {
  ticket: string;
  paused: QuietPaused[];
  /** "pid cmd": when this ticket first paused it, so the cap holds across a daemon restart that resumed it */
  first?: Record<string, number>;
  /** w11514: by session, how long the turns before this one held it back in a row, and when it last ran again */
  spent?: Record<string, { ms: number; at: number }>;
}

export const quietFile = (root: string) => path.join(root, 'daemon', 'bench.queue', 'quiet.json');

/**
 * w8122 finding G: during a Windows update two daemons run side by side (unitySlots.ts onNewerTwin). Only the one that holds
 * this lock pauses, resumes or writes quiet.json; the other does nothing until the first releases it (or dies).
 */
export interface QuietLock {
  /** Take the lock, or keep it (refreshes it): false while another live daemon holds it. */
  take(): boolean;
  /** Whether this one holds it now, without taking it. */
  held(): boolean;
  drop(): void;
}

/** A lock older than this, untouched, is taken over: its daemon stopped ticking (a tick touches it; a signal waits 120 s at most). */
export const QUIET_LOCK_STALE_MS = 5 * 60_000;

/** A lock this daemon holds is touched again once its time is this old (w10397), well inside QUIET_LOCK_STALE_MS. */
export const QUIET_LOCK_TOUCH_MS = 60_000;

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** <root>/daemon/bench.queue/quiet.lock: "<pid> <token>", made with O_EXCL; a dead pid's, or a stale one, is taken over. */
export function fileQuietLock(root: string, pid = process.pid, alive: (pid: number) => boolean = pidAlive, now: () => number = Date.now): QuietLock {
  const file = path.join(path.dirname(quietFile(root)), 'quiet.lock');
  const token = `${pid} ${Math.random().toString(36).slice(2)}${now().toString(36)}`;
  const read = () => {
    try {
      return { text: fs.readFileSync(file, 'utf8').trim(), mtime: fs.statSync(file).mtimeMs };
    } catch {
      return undefined;
    }
  };
  const held = () => read()?.text === token;
  let touching = false;
  return {
    held,
    take() {
      const cur = read();
      if (cur?.text === token) {
        // w10397: off the event loop, once a minute and one at a time: done here at every 5 s tick, it held LothDesktop's
        // daemon for 11 to 20 s five times in six minutes (2026-12-23 14:42Z). One that fails is tried again at the next tick.
        // One that lands after the lock changed hands only makes the new holder's lock look fresh.
        if (!touching && Math.abs(now() - cur.mtime) >= QUIET_LOCK_TOUCH_MS) {
          touching = true;
          const t = new Date(now());
          fs.utimes(file, t, t, () => void (touching = false));
        }
        return true;
      }
      if (cur) {
        const other = Number(cur.text.split(' ')[0]);
        if (now() - cur.mtime < QUIET_LOCK_STALE_MS && Number.isFinite(other) && alive(other)) return false;
        try {
          fs.unlinkSync(file);
        } catch {
          // another took it over first: O_EXCL below decides
        }
      }
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const fd = fs.openSync(file, 'wx');
        fs.writeSync(fd, token);
        fs.closeSync(fd);
      } catch {
        return false;
      }
      // two that took over a stale lock at once: the file says which one won
      return held();
    },
    drop() {
      if (!held()) return;
      try {
        fs.unlinkSync(file);
      } catch {
        // gone already
      }
    },
  };
}

/**
 * w8140 finding K: processes a daemon suspended after it lost quiet.lock, kept on disk until a resume is confirmed. Any daemon
 * writes and retries them, with or without the lock: a resume is always the safe direction (a spare one does nothing, or ends
 * another daemon's pause early). Never merged into quiet.json, where one key could hide a second, stacked suspend.
 */
export interface QuietOrphans {
  /** False when it could not be written. */
  put(q: QuietPaused): boolean;
  list(): QuietPaused[];
  /** list(), read off the event loop (w10397: it held LothDesktop's daemon for 11.7 s); release() uses list(). */
  listSoon?(): Promise<QuietPaused[]>;
  remove(q: QuietPaused): void;
}

/** <root>/daemon/bench.queue/quiet.orphans/<pid>-<hash of pid and command line>.json, one per process. */
export function fileQuietOrphans(root: string, log: (t: string) => void = () => undefined): QuietOrphans {
  const dir = path.join(path.dirname(quietFile(root)), 'quiet.orphans');
  const fileOf = (q: QuietPaused) => path.join(dir, `${q.pid}-${createHash('sha1').update(`${q.pid} ${q.cmd}`).digest('hex').slice(0, 12)}.json`);
  return {
    put(q) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const tmp = `${fileOf(q)}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(q));
        fs.renameSync(tmp, fileOf(q));
        return true;
      } catch (e) {
        log(`bench quiet: could not write ${fileOf(q)}: ${(e as Error).message}`);
        return false;
      }
    },
    list() {
      let names: string[];
      try {
        names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
      } catch {
        return [];
      }
      const out: QuietPaused[] = [];
      for (const n of names) {
        try {
          out.push(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as QuietPaused);
        } catch {
          // being written, or unreadable now: kept on disk and read again next tick
        }
      }
      return out;
    },
    listSoon: () => startCheck('notes', 'quietOrphansOf', root),
    remove(q) {
      try {
        fs.unlinkSync(fileOf(q));
      } catch {
        // removed by another daemon that resumed it too
      }
    },
  };
}

/** The orphans on disk, for the thread (server/startChecksThread.ts). */
export const quietOrphansOf = (root: string): QuietPaused[] => fileQuietOrphans(root).list();

/** Resolves once `released` does, or after capMs: a daemon that cannot resume leaves the rest in quiet.json. */
export function quietResumedOrCap(released: Promise<void>, capMs = 60_000): Promise<void> {
  return new Promise<void>((r) => {
    const t = setTimeout(r, capMs);
    t.unref?.();
    void released.finally(() => (clearTimeout(t), r()));
  });
}

/** w8140 finding K: how long release() keeps retrying orphans (inside the 60 s exit wait), and how often. */
export const ORPHAN_RETRY_MS = 45_000;
export const ORPHAN_RETRY_STEP_MS = 5_000;

/** A Windows suspend's PowerShell is killed at 120 s (quietSignal.ts): a wait for it to settle gives up later than that. */
export const SUSPEND_SETTLE_CAP_MS = 180_000;

/**
 * w8112 finding D: a daemon yielding to a newer one exits after minMs and once what it paused is resumed (capped at capMs).
 * w8129 finding I: and only once no suspend of its own is in flight (settled; capped at SUSPEND_SETTLE_CAP_MS), so none can
 * land after the next daemon took the lock and resumed what quiet.json lists.
 */
export function exitAfterQuiet(
  released: Promise<void>,
  exit: () => void,
  minMs = 500,
  capMs = 60_000,
  settled: () => Promise<void> = () => Promise.resolve(),
  settleCapMs = SUSPEND_SETTLE_CAP_MS,
): Promise<void> {
  return Promise.all([new Promise((r) => setTimeout(r, minMs)), quietResumedOrCap(released, capMs)])
    .then(() => quietResumedOrCap(settled(), settleCapMs))
    .then(() => exit());
}

/**
 * quiet.json, or undefined when there is none. w8129 finding J: only ENOENT means "nothing paused"; any other error (EBUSY,
 * EPERM, a file that does not parse) throws, and the tick that read it changes nothing.
 */
export function readQuietFile(root: string): QuietState | undefined {
  let text: string;
  try {
    text = fs.readFileSync(quietFile(root), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  return JSON.parse(text) as QuietState;
}

/** Written whole (rename); errors are logged, never thrown. False when it could not be written (w8112 finding C). */
export function writeQuietFile(root: string, s: QuietState, log: (t: string) => void = () => undefined): boolean {
  const file = quietFile(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    log(`bench quiet: could not write ${file}: ${(e as Error).message}`);
    return false;
  }
}

export interface BenchQuietDeps {
  mode: BenchQuietMode;
  /** The granted exclusive timing ticket here, if any (daemon.timedHolderHere: a person's play hold is no timing). */
  holder(): QuietHolder | undefined;
  procs(): Promise<Proc[]>;
  /** The worker install folder: a server run from inside it is no standing one, but for the shared worlds (standingServer). */
  workerRoot?: string;
  /** An uncached listing, taken right before a suspend: a pid whose command line changed since procs() is not paused. */
  freshProcs?(): Promise<Proc[]>;
  /** FF_SESSION_ID and the other FF variables of these pids, with the CI flag (leftovers.ts readEnvs). */
  envOf(pids: number[]): Promise<Map<number, ProcEnv>>;
  /** w10898: the resident memory of these pids, GB, for a holder that lets some builds run; one it cannot read is left out. */
  memOf?(pids: number[]): Promise<Map<number, number>>;
  log(line: string): void;
  /** Suspend (resume false) or resume these processes, each checked to be the one meant (quietSignal.ts); any mode resumes. */
  signal?: QuietSignal;
  /** quiet.json, read on every tick in every mode (merged by key) and written on every change. */
  /** w8140 finding K: suspended after a lost lock, until a resume is confirmed; none: kept in memory only (tests). */
  orphans?: QuietOrphans;
  /** release()'s orphan retries: for how long and how often (tests shorten them) */
  orphanRetryMs?: number;
  orphanRetryStepMs?: number;
  /** quiet.json; undefined when there is none, and throws when it could not be read (w8129 finding J). */
  read?(): QuietState | undefined;
  /** Only the daemon holding it quiets this machine (w8122 finding G); none: this daemon always does (tests). */
  lock?: QuietLock;
  /** False when quiet.json could not be written: then nothing new is paused (w8112 finding C). */
  write?(s: QuietState): boolean;
  now?(): number;
  /** w9269: called when a session's processes are suspended or resumed, so the session and portal_logs record it. */
  onEvent?(e: ProcessThrottleEvent): void;
  /** w11514: every look at a timed turn whose clock runs. */
  onLook?(l: QuietLook): void | Promise<void>;
  /** w11514: this daemon looks at the turns here (each tick it is the one that may pause). */
  onWatch?(): void;
}

const keyOf = (p: { pid: number; cmd: string }) => `${p.pid} ${p.cmd}`;
const sessionKey = (session: string) => `session ${session}`;
const sessionOf = (key: string) => (key.startsWith('session ') ? key.slice('session '.length) : undefined);
const listOf = (ps: { pid: number; image: string; session: string }[]) => ps.map((p) => `${p.image} ${p.pid} (session ${p.session.slice(0, 8)})`).join(', ');

export class BenchQuiet {
  private said = '';
  private busy: Promise<void> | undefined;
  private stopped = false;
  /** w7749 F1: environments read this ticket, by pid and command line (a process's environment does not change). */
  private envs = new Map<string, ProcEnv | null>();
  private envTicket = '';
  /** What this turn paused (by key) and the ticket it paused them for. */
  private paused = new Map<string, QuietPaused>();
  private pausedTicket = '';
  private pausedOver = TURN_ENDED;
  /** When this ticket first paused each process (by key): one paused PAUSE_CAP_MS since is never paused again in it. */
  private first = new Map<string, number>();
  /** Set while the holder is a timed turn: `first` then goes by session. */
  private timed = false;
  private spent = new Map<string, { ms: number; at: number }>();
  /** When "could not resume" was last said for each entry (w8112 finding E). */
  private resumeSaid = new Map<string, number>();
  private loaded = false;
  /** whether "another daemon quiets this machine" was said since this one last held the lock */
  private lockSaid = false;
  /** w8129 finding J: the last read of quiet.json failed, so nothing is written or paused until one works */
  private readFailed = false;
  private readSaid = -Infinity;
  /** w8129 finding I: suspended after this daemon lost the lock and not yet confirmed resumed; tried again every tick */
  private orphans = new Map<string, QuietPaused>();
  private orphanSaid = -Infinity;
  /** w8143 finding 2: orphans (by key) whose quiet.orphans write has not yet worked */
  private unwritten = new Set<string>();
  /** The suspend in flight, if any: a daemon exits only once it settled (its PowerShell is killed at 120 s). */
  private suspending: Promise<void> | undefined;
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

  /** Resolves once no suspend is in flight (w8129 finding I: a daemon never exits with one that could still land). */
  suspendsSettled(): Promise<void> {
    return this.suspending ?? Promise.resolve();
  }

  private save(): boolean {
    // w8122 finding G: a daemon that lost the lock never overwrites the holder's quiet.json
    if (this.d.lock && !this.d.lock.held()) return false;
    // w8129 finding J: one that could not read it would drop what another daemon wrote there
    if (this.readFailed) return false;
    return (
      this.d.write?.({
        ticket: this.pausedTicket,
        paused: [...this.paused.values()],
        first: Object.fromEntries(this.first),
        ...(this.spent.size ? { spent: Object.fromEntries(this.spent) } : {}),
      }) ?? true
    );
  }

  /**
   * w8095 finding 2: quiet.json is read in every mode, so a switch to "warn" or "off" still resumes what it lists.
   * w8122 finding G: only with the lock, and on every tick, merged by key: an entry another daemon wrote is never lost. False
   * while another daemon holds the lock: this one then holds nothing (what it had is in quiet.json for the holder).
   */
  private sync(): 'ok' | 'nolock' | 'unread' {
    if (this.d.lock && !this.d.lock.take()) {
      if (!this.lockSaid) this.d.log('bench quiet: another daemon of this machine holds quiet.lock; this one pauses nothing (w8122)');
      this.lockSaid = true;
      this.paused.clear();
      this.first.clear();
      this.loaded = false;
      return 'nolock';
    }
    this.lockSaid = false;
    let st: QuietState | undefined;
    try {
      st = this.d.read?.();
      this.readFailed = false;
    } catch (e) {
      // w8129 finding J: an unreadable quiet.json is not an empty one; this tick keeps what it knows and changes nothing
      this.readFailed = true;
      if (this.now() - this.readSaid >= 60_000) {
        this.readSaid = this.now();
        this.d.log(`bench quiet: quiet.json could not be read: ${(e as Error).message} (nothing paused or written until it can; said once a minute)`);
      }
      return 'unread';
    }
    if (!st) {
      this.loaded = true;
      return 'ok';
    }
    let added = 0;
    if (!this.paused.size) this.pausedTicket = st.ticket;
    for (const p of st.paused ?? []) {
      if (this.paused.has(keyOf(p))) continue;
      this.paused.set(keyOf(p), { ...p, before: p.before ?? p.at });
      added++;
    }
    if (!this.loaded) {
      for (const [k, v] of Object.entries(st.first ?? {})) this.first.set(k, v);
      for (const [k, v] of Object.entries(st.spent ?? {})) this.spent.set(k, v);
    }
    if (added)
      this.d.log(
        `bench quiet: ${st.ticket}: ${added} process(es) ${this.loaded ? 'listed in quiet.json by another daemon' : 'paused before the daemon started'}`,
      );
    this.loaded = true;
    return 'ok';
  }

  /** What `first` counts from: the session in a timed turn (w11514), else the one process. */
  private firstKey(p: { pid: number; cmd: string; session: string }): string {
    return this.timed ? sessionKey(p.session) : keyOf(p);
  }

  /** How long this session's builds may stand still for the ticket now. */
  private capOf(session: string): number {
    if (!this.timed) return PAUSE_CAP_MS;
    const before = this.spent.get(session);
    return Math.min(TURN_PAUSE_CAP_MS, Math.max(0, TURN_PAUSE_CHAIN_MS - (before?.ms ?? 0)));
  }

  private capWhy(session: string): string {
    const cap = this.capOf(session);
    return this.timed && cap < TURN_PAUSE_CAP_MS
      ? `held back ${TURN_PAUSE_CHAIN_MS / 60_000} min by turns back to back, the cap`
      : `paused ${cap / 60_000} min, the cap`;
  }

  private async resumeOver(t: number): Promise<void> {
    const over = [...this.paused.entries()].filter(([, p]) => t - p.at >= this.capOf(p.session));
    const byWhy = new Map<string, string[]>();
    for (const [k, p] of over) byWhy.set(this.capWhy(p.session), [...(byWhy.get(this.capWhy(p.session)) ?? []), k]);
    for (const [why, keys] of byWhy) await this.resume(keys, why);
  }

  /** The ticket is over: what it held each session back is counted, and the next one starts fresh. */
  private endTicket(): void {
    const now = this.now();
    for (const [k, from] of this.first) {
      const session = sessionOf(k);
      if (session === undefined) continue;
      const ms = Math.min(now - from, TURN_PAUSE_CAP_MS, Math.max(0, TURN_PAUSE_CHAIN_MS - (this.spent.get(session)?.ms ?? 0)));
      this.spent.set(session, { ms: (this.spent.get(session)?.ms ?? 0) + ms, at: from + ms });
    }
    this.first.clear();
    this.forgetSpent();
  }

  /** A session that ran CHAIN_BREAK_MS since it was last held back starts a new chain. */
  private forgetSpent(): void {
    for (const [k, v] of this.spent) if (!this.first.has(sessionKey(k)) && this.now() - v.at >= CHAIN_BREAK_MS) this.spent.delete(k);
  }

  /** quietSignal for these entries; a call that threw answers "failed" for each (it may have signalled some). */
  private async signal(list: QuietPaused[], resume: boolean): Promise<Map<number, QuietResult>> {
    let res: QuietResult[];
    try {
      if (!this.d.signal) throw new Error('no way to signal a process here');
      res = await this.d.signal(
        list.map((p) => ({
          pid: p.pid,
          image: p.image,
          before: p.before,
          ...(p.id ? { id: p.id } : {}),
        })),
        resume,
      );
    } catch (e) {
      res = list.map((p) => ({
        pid: p.pid,
        status: 'failed' as const,
        err: (e as Error).message,
      }));
    }
    return new Map(res.map((r) => [r.pid, r]));
  }

  /** Resume these entries; one that failed stays listed and is tried again on the next tick. */
  private async resume(keys: string[], why: string): Promise<void> {
    const list = keys.map((k) => this.paused.get(k)).filter((p): p is QuietPaused => !!p);
    if (!list.length) return;
    const res = await this.signal(list, true);
    const done: QuietPaused[] = [];
    const gone: QuietPaused[] = [];
    for (const p of list) {
      const r = res.get(p.pid);
      if (r?.status === 'done' || r?.status === 'gone') {
        (r.status === 'done' ? done : gone).push(p);
        this.paused.delete(keyOf(p));
      } else {
        // w8112 finding E: said once a minute per process, not on every 5 s tick
        const k = keyOf(p);
        const last = this.resumeSaid.get(k);
        if (last === undefined || this.now() - last >= 60_000) {
          this.resumeSaid.set(k, this.now());
          this.d.log(
            `bench quiet: ${this.pausedTicket}: could not resume ${p.image} ${p.pid}: ${r?.err ?? 'no answer'} (kept; tried again every tick, said once a minute)`,
          );
        }
      }
    }
    for (const k of this.resumeSaid.keys()) if (!this.paused.has(k)) this.resumeSaid.delete(k);
    this.save();
    if (done.length) {
      this.d.log(`bench quiet: ${this.pausedTicket}: resumed ${done.length} process(es) (${why}, w7737): ${listOf(done)}`);
      this.emitBySession(done, 'resumed', this.pausedTicket || undefined, why);
    }
    if (gone.length) this.d.log(`bench quiet: ${this.pausedTicket}: ${gone.length} paused process(es) ended meanwhile: ${listOf(gone)}`);
  }

  private emitBySession(list: QuietPaused[], action: 'suspended' | 'resumed', ticket: string | undefined, why: string | ((session: string) => string)) {
    if (!this.d.onEvent || !list.length) return;
    const bySession = new Map<string, QuietPaused[]>();
    for (const q of list) if (q.session) bySession.set(q.session, [...(bySession.get(q.session) ?? []), q]);
    const now = this.now();
    for (const [session, qs] of bySession) {
      this.d.onEvent({
        at: new Date(now).toISOString(),
        source: 'bench_quiet',
        action,
        session,
        ...throttleProcs(qs.map((q) => ({ pid: q.pid, image: q.image }))),
        // w10355: how long they stood still, so a soak's worker can take it out of its numbers
        ...(action === 'resumed' ? { ms: Math.max(0, now - Math.min(...qs.map((q) => q.at))) } : {}),
        ...(ticket ? { ticket } : {}),
        why: typeof why === 'string' ? why : why(session),
      });
    }
  }

  /**
   * The daemon stops (w8095 finding 2): no tick starts after this, and everything paused is resumed. The cap's start times
   * stay in quiet.json, so a daemon started again in the same turn pauses them only for what is left of their 15 minutes.
   */
  async release(why = 'the daemon stopped'): Promise<void> {
    this.stopped = true;
    await this.busy;
    // w8140 finding K, w8190 finding C: quiet.json and the orphans are tried again until read and resumed, for up to
    // ORPHAN_RETRY_MS (inside the exit's 60 s wait): after a stop or an uninstall (quietRelease.ts) nothing follows, and a
    // scanner or backup holding quiet.json for a few seconds must not leave what it lists suspended
    const until = Date.now() + (this.d.orphanRetryMs ?? ORPHAN_RETRY_MS);
    const step = () => new Promise((r) => setTimeout(r, this.d.orphanRetryStepMs ?? ORPHAN_RETRY_STEP_MS));
    // an unreadable quiet.json: what this daemon knows is resumed first (resume() then writes nothing), the rest once it reads
    let s = this.sync();
    if (s !== 'nolock' && this.paused.size) await this.resume([...this.paused.keys()], why);
    while (s === 'unread' && Date.now() < until) {
      await step();
      s = this.sync();
      if (s === 'ok' && this.paused.size) await this.resume([...this.paused.keys()], why);
    }
    await this.resumeOrphans();
    while (this.orphanCount() && Date.now() < until) {
      await step();
      await this.resumeOrphans();
    }
    // w8143 finding 2: one still known only here is lost with this daemon: named, so a person can resume it
    if (this.unwritten.size) {
      const left = [...this.unwritten].map((k) => this.orphans.get(k)).filter((q): q is QuietPaused => !!q);
      this.d.log(
        `bench quiet: exits with ${left.length} process(es) still suspended that could not be resumed or written to quiet.orphans: ${listOf(left)}; no daemon will resume them (w8143)`,
      );
    }
    // the next daemon takes the lock, and with it whatever could not be resumed
    if (s !== 'nolock') this.d.lock?.drop();
  }

  /** Orphans known only in memory: their quiet.orphans write has not worked yet (w8143 finding 2). */
  unwrittenCount(): number {
    return this.unwritten.size;
  }

  /** Orphans not yet confirmed resumed, in memory and on disk. */
  orphanCount(): number {
    const keys = new Set([...this.orphans.keys(), ...(this.d.orphans?.list() ?? []).map(keyOf)]);
    return keys.size;
  }

  async tick(): Promise<void> {
    if (this.stopped || this.busy) return;
    const run = this.stepAndLook();
    this.busy = run;
    try {
      await run;
    } finally {
      this.busy = undefined;
    }
  }

  private seen: { h: QuietHolder; procs: Proc[]; cands: Proc[]; envs: Map<number, ProcEnv>; picks: QuietPick[] } | undefined;

  private takeSeen() {
    return this.seen;
  }

  private async stepAndLook(): Promise<void> {
    this.seen = undefined;
    await this.step();
    const seen = this.takeSeen();
    if (!seen || !this.d.onLook) return;
    const { h, procs, cands, envs, picks } = seen;
    const paused = new Set([...this.paused.values()].map((p) => p.pid));
    const running: QuietLook['running'] = picks
      .filter((p) => !paused.has(p.pid))
      .map((p) => {
        const first = this.first.get(sessionKey(p.session));
        const over = this.capOf(p.session) === 0 || (first !== undefined && this.now() - first >= this.capOf(p.session));
        const why = this.d.mode === 'enforce' ? (over ? this.capWhy(p.session) : undefined) : 'benchQuiet only logs here';
        return { who: `session ${p.session.slice(0, 8)}`, image: p.image, ...(why ? { why } : {}) };
      });
    // a person's build, or one whose environment cannot be read, is never paused, and still loads the machine
    const standing = new Set<string>();
    for (const p of cands) {
      const e = envs.get(p.pid);
      if (e && (e.ci || e.run || e.mcp || (e.session && !e.person))) continue;
      const server = e ? undefined : standingServer(p, this.d.workerRoot);
      if (server) standing.add(server);
      else running.push({ who: OUTSIDE, image: imageOf(p), why: e ? "a person's work is never paused" : 'no FF Factory session could be read for it' });
    }
    try {
      await this.d.onLook({ holder: h, procs, running, paused: [...new Set([...this.paused.values()].map((p) => p.session))], standing: [...standing] });
    } catch (e) {
      this.d.log(`bench quiet: ${h.ticket}: the look was not recorded: ${(e as Error).message}`);
    }
  }

  /** The keys resumed while a read of quiet.orphans is under way: that read may still name them. */
  private orphansGone = new Set<string>();
  private async orphansOnDisk(): Promise<QuietPaused[]> {
    const o = this.d.orphans;
    // a stopping daemon has only the exit wait: it reads them itself, never behind another step on the thread
    if (!o?.listSoon || this.stopped) return o?.list() ?? [];
    this.orphansGone.clear();
    const list = await o.listSoon().catch(() => []); // read again next tick
    return list.filter((q) => !this.orphansGone.has(keyOf(q)));
  }

  /**
   * w8129 finding I: resume what was suspended after its daemon lost the lock; what fails is tried again next tick.
   * w8140 finding K: each is written to quiet.orphans first, and leaves it only on a confirmed resume, so a daemon that exits
   * first leaves it to the next one. Every daemon retries every orphan on disk, its own or another's.
   */
  private async resumeOrphans(add: QuietPaused[] = []): Promise<void> {
    for (const q of add) {
      this.orphans.set(keyOf(q), q);
      this.unwritten.add(keyOf(q));
    }
    // w8143 finding 2: one whose write failed is written again on every try, so it never lives in memory alone for long
    if (this.d.orphans) {
      for (const k of [...this.unwritten]) {
        const q = this.orphans.get(k);
        if (!q || this.d.orphans.put(q)) this.unwritten.delete(k);
      }
    } else {
      this.unwritten.clear();
    }
    for (const q of await this.orphansOnDisk()) if (!this.orphans.has(keyOf(q))) this.orphans.set(keyOf(q), q);
    if (!this.orphans.size) return;
    const list = [...this.orphans.values()];
    const res = await this.signal(list, true);
    const back: QuietPaused[] = [];
    for (const q of list) {
      const r = res.get(q.pid);
      if (r?.status === 'done' || r?.status === 'gone') {
        this.orphans.delete(keyOf(q));
        this.unwritten.delete(keyOf(q));
        this.d.orphans?.remove(q);
        this.orphansGone.add(keyOf(q));
        if (r.status === 'done') back.push(q);
      }
    }
    if (back.length) {
      this.d.log(`bench quiet: resumed ${back.length} process(es) suspended after a daemon lost quiet.lock (w8129): ${listOf(back)}`);
      this.emitBySession(back, 'resumed', undefined, 'daemon lost quiet.lock');
    }
    if (this.orphans.size && (add.length || this.now() - this.orphanSaid >= 60_000)) {
      this.orphanSaid = this.now();
      const kept = this.d.orphans
        ? this.unwritten.size
          ? `${this.unwritten.size} of them could not be written to quiet.orphans, so only this daemon knows them; written again every tick`
          : 'kept in quiet.orphans'
        : 'kept in memory';
      this.d.log(
        `bench quiet: could not yet resume ${this.orphans.size} process(es) suspended after quiet.lock was lost (${kept}; tried again every tick, said once a minute; w8140, w8143)`,
      );
    }
  }

  /**
   * w8140 finding L: with quiet.json unreadable nothing new is paused, but what this daemon paused is still resumed when the
   * turn ends, the mode changes, another ticket takes the machine or the cap runs out.
   */
  private async resumeDue(): Promise<void> {
    if (!this.paused.size) return;
    const enforce = this.d.mode === 'enforce' && !!this.d.signal;
    const h = this.d.mode === 'off' ? undefined : this.d.holder();
    if (!enforce || !h || this.pausedTicket !== h.ticket) {
      await this.resume([...this.paused.keys()], !enforce ? `benchQuiet is "${this.d.mode}" now` : h ? 'another ticket holds the machine' : this.pausedOver);
      return;
    }
    this.timed = !!h.timed;
    await this.resumeOver(this.now());
  }

  private async step(): Promise<void> {
    try {
      await this.resumeOrphans();
      const s = this.sync();
      if (s === 'unread') await this.resumeDue();
      if (s !== 'ok') return;
      if (this.d.mode === 'off' && !this.paused.size) return;
      if (this.d.mode !== 'off') this.d.onWatch?.();
      const enforce = this.d.mode === 'enforce' && !!this.d.signal;
      const h = this.d.mode === 'off' ? undefined : this.d.holder();
      if (this.paused.size && (!enforce || !h || this.pausedTicket !== h.ticket)) {
        const why = !enforce ? `benchQuiet is "${this.d.mode}" now` : h ? 'another ticket holds the machine' : this.pausedOver;
        await this.resume([...this.paused.keys()], why);
      }
      if (!h) {
        if (this.first.size && !this.paused.size) {
          this.endTicket();
          this.save();
        }
        this.said = '';
        this.envs.clear();
        this.envTicket = '';
        return;
      }
      // the last turn's could not all be resumed: nothing new is paused until they are (each tick tries again)
      if (enforce && this.paused.size && this.pausedTicket !== h.ticket) return;
      if (enforce && this.pausedTicket !== h.ticket) {
        this.pausedTicket = h.ticket;
        this.pausedOver = h.over ?? TURN_ENDED;
        this.endTicket();
      }
      this.timed = !!h.timed;
      if (h.draining) {
        // a build paused in the moment between the grant and the wait for CI jobs runs until the turn's clock starts
        if (this.paused.size) await this.resume([...this.paused.keys()], "this machine's CI jobs end first");
        if (this.first.size && !this.paused.size) {
          this.first.clear();
          this.save();
        }
        return;
      }
      this.forgetSpent();
      const procs = await this.d.procs();
      if (this.envTicket !== h.ticket) {
        this.envTicket = h.ticket;
        this.envs.clear();
      }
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
      let picks = cands.length ? quietPicks(procs, envs, h) : [];
      if (h.timed && this.d.onLook) this.seen = { h, procs, cands, envs, picks };
      let held: Map<string, string> | undefined;
      if (h.hold) {
        // a cargo with no compiler below it holds little, and may hold the package lock the CI job's cargo waits for
        const compilers = picks.filter((p) => !p.image.startsWith('cargo'));
        picks = picks.filter((p) => !p.image.startsWith('cargo') || compilers.some((c) => descendsFrom(c.pid, p.pid, procs)));
        const mem = picks.length ? await this.d.memOf?.(picks.map((p) => p.pid)) : undefined;
        held = h.hold(quietBuilds(picks, mem ?? new Map()));
        if (h.fresh && enforce) {
          const runs = new Set(picks.filter((p) => !held!.has(p.session)).map((p) => p.pid));
          for (const p of procs) if (runs.has(p.pid) && !this.paused.has(keyOf(p))) this.first.delete(keyOf(p));
        }
        picks = picks.filter((p) => held!.has(p.session));
      }
      if (!enforce) {
        this.warn(h, picks);
        return;
      }
      // the cap: one paused that long runs again, and stays running this turn
      const t = this.now();
      await this.resumeOver(t);
      if (held) {
        const go = [...this.paused.entries()].filter(([, p]) => !held!.has(p.session)).map(([k]) => k);
        if (go.length) {
          await this.resume(go, 'its turn: there is memory for it, or it waited long enough');
          // paused again later, it gets its whole 15 minutes, as after a ticket's end
          for (const k of go) if (!this.paused.has(k)) this.first.delete(k);
          this.save();
        }
      }
      const cmdOf = new Map(procs.map((p) => [p.pid, p.cmd]));
      const pausedPids = new Set([...this.paused.values()].map((p) => p.pid));
      let fresh = picks.filter((p) => {
        const f = this.first.get(this.firstKey({ ...p, cmd: cmdOf.get(p.pid) ?? '' }));
        const cap = this.capOf(p.session);
        return !pausedPids.has(p.pid) && cap > 0 && !(f !== undefined && t - f >= cap);
      });
      if (!fresh.length) return;
      // w8095 finding 1: procs() can be seconds old. Only a pid an uncached listing taken after `before` still shows with the
      // same command line is paused, and quietSignal refuses a process at it that started after `before`.
      const before = Date.now();
      if (this.d.freshProcs) {
        const now = new Map((await this.d.freshProcs()).map((p) => [p.pid, p.cmd]));
        fresh = fresh.filter((p) => now.get(p.pid) === cmdOf.get(p.pid));
        if (!fresh.length) return;
      }
      const list: QuietPaused[] = fresh.map((p) => {
        const cmd = cmdOf.get(p.pid) ?? '';
        return {
          pid: p.pid,
          cmd,
          image: p.image,
          session: p.session,
          at: this.first.get(this.firstKey({ ...p, cmd })) ?? t,
          before,
        };
      });
      // w8095 finding 3: listed before the suspend, so a daemon that dies during it still resumes them
      for (const q of list) this.paused.set(keyOf(q), q);
      if (!this.save()) {
        // w8112 finding C: not on disk, so a daemon that dies would forget them: none is paused
        for (const q of list) this.paused.delete(keyOf(q));
        this.d.log(`bench quiet: ${h.ticket}: quiet.json could not be written, so nothing is paused (w8112)`);
        return;
      }
      const pending = this.signal(list, false);
      this.suspending = pending.then(
        () => undefined,
        () => undefined,
      );
      let res: Map<number, QuietResult>;
      try {
        res = await pending;
      } finally {
        this.suspending = undefined;
      }
      if (this.d.lock && !this.d.lock.held()) {
        // w8129 finding I: another daemon took the lock while the suspend ran, and may have resumed and dropped these
        // already: this one resumes them at once and keeps trying until that is confirmed
        for (const q of list) this.paused.delete(keyOf(q));
        const back = list.filter((q) => res.get(q.pid)?.status !== 'gone').map((q) => ({ ...q, ...(res.get(q.pid)?.id ? { id: res.get(q.pid)!.id } : {}) }));
        this.d.log(`bench quiet: ${h.ticket}: quiet.lock was taken over during a suspend; resuming ${back.length} process(es) at once (w8129)`);
        await this.resumeOrphans(back);
        return;
      }
      const done: QuietPaused[] = [];
      for (const q of list) {
        const r = res.get(q.pid);
        if (r?.status === 'gone') {
          this.paused.delete(keyOf(q));
          continue;
        }
        if (r?.id) q.id = r.id;
        if (!this.first.has(this.firstKey(q))) this.first.set(this.firstKey(q), q.at);
        if (r?.status === 'done') done.push(q);
        // w8095 finding 4: a suspend that failed or timed out may have taken: kept, and resumed with the rest
        else this.d.log(`bench quiet: ${h.ticket}: could not pause ${q.image} ${q.pid}: ${r?.err ?? 'no answer'} (kept, to be resumed with the rest)`);
      }
      this.save();
      if (done.length) {
        this.d.log(
          `bench quiet: ${h.ticket}: paused ${done.length} build tool process(es) of other sessions ${h.why ? `while ${h.why}, up to` : "to the turn's end or"} ${(h.timed ? TURN_PAUSE_CAP_MS : PAUSE_CAP_MS) / 60_000} min (w7737): ${listOf(done)}`,
        );
        this.emitBySession(done, 'suspended', h.ticket, (session) => `${held?.get(session) ?? h.why ?? 'timed run'}, up to ${Math.round(this.capOf(session) / 60_000)} min`);
      }
    } catch (e) {
      this.d.log(`bench quiet: ${this.d.holder()?.ticket ?? '-'}: ${(e as Error).message}`);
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
