// CI jobs go first on a Windows CI-first machine (w6110). LothDesktop runs two of Final-Factory/ffu's self-hosted runners
// (ffu-lothdesktop-1 and -2: hashcheck, clippy and the test suite) beside FF Factory's agents and their cargo builds, test
// loops and players. On 2026-11-26 from 12:54 to 14:53 UTC one worker (w6066) ran CPU hogs of 64, 96, 16 and 48 busy loops
// on this 16-thread machine to load a failover test, and the runners' steps ran 10 to 25 times slower: a crosscheck step
// of 1-4 min took 56 min (13:14-14:10) and was cancelled at its timeout, clippy's build of 6.5 min took 50 min (13:29-14:19),
// a checkout 13 min. The runners run at Normal priority, and so did the hog: Windows shared the CPU by thread count, 96 to
// the job's handful.
//
// machine/ciFirst.ts does the same for biscuit on Linux (w5322) with systemd scopes and nice. Windows has neither; it has
// priority classes, and a process started by one at BelowNormal or Idle inherits it. So while a CI job runs, once a minute
// (WinCiFirst.tick), each agent host's processes (its claude, and the shells, builds and players claude starts) are found
// by walking down from the host's own process: the walk never enters the host itself (its heartbeat keeps its priority),
// another host, the daemon or a runner's tree, and it keeps a child only when its parent started before it (Windows reuses
// pids and never reparents an orphan, so a parent pid alone can name an unrelated process; leftovers.ts does the same).
// Editors the daemon starts are not under a host (Start-Process) and count as the rest (the pool's belowNormal setting,
// machine/sandboxes.ts, runs them BelowNormal where it is on); batch builds go to Idle (lowerBuild).
//
// daemon.json `winCiFirst` picks what it does (read at the daemon's start; `ops_worker machine_update win_ci_first`):
// - "warn" (unset): nothing is set. While a CI job runs the tick logs how many cores the machine, the jobs and each
//   agent's processes used over the last tick, and how many of the agents' tools' processes run above `priority`.
// - "enforce": while a CI job runs, those processes go to `priority` (Idle), and what they start inherits it. Only
//   an agent's tools are lowered (what its claude starts: shells, cargo, python): the host and its direct children
//   (claude) keep their priority, so the agent's loop, its heartbeat and the hang watch's CPU reading are not starved
//   (and Windows' balance-set manager still boosts a starved thread now and then). No Unity editor, or what one started,
//   is lowered. Nothing is lowered while a bench or a person's turn holds the machine, and what was lowered is raised
//   back then, so a timed run measures what it always did; it is raised back too once no CI job runs. Each lowered
//   process is kept with its old priority in <root>/tmp-daemon/ci-first-lowered.json (w8348), so a daemon started with "warn" or "off"
//   raises what is still running (and what it started since, still at the lowered priority) back: that is the recovery,
//   and it needs nobody at the machine.
// - "off": nothing is read or logged, beyond raising back what that record holds.
import os from 'node:os';
import { offLoop } from '../server/fsChecks.ts';
import { daemonStateFile, readDaemonState, removeDaemonState, writeDaemonState } from './daemonState.ts';
import type { RunnerCensus } from './benchRunners.ts';
import type { Proc } from './unity.ts';
import { sameRoot as sameRootOn } from './leftovers.ts';
import { throttleProcs, type ProcessThrottleEvent, type ProcessThrottleProc } from '../shared/processThrottle.ts';

/** Windows ProcessIoPriority values (NtSetInformationProcess class 33): 0 very low, 1 low, 2 normal. */
export const IO_PRIORITY_LOW = 1;
export const IO_PRIORITY_NORMAL = 2;

export interface WinCiFirstSettings {
  /** The os.setPriority value general agents' tools go to (os.constants.priority: BELOW_NORMAL 10, LOW 19 is the idle class). */
  priority: number;
  /** w11403: CPU priority for heavy worker build/compiler/Burst processes beside a CI job (Idle = PRIORITY_LOW). */
  buildPriority?: number;
  /** w11403: Windows I/O priority (0 very low, 1 low, 2 normal) for heavy builds and sandbox Unity/Burst beside a CI job. */
  buildIoPriority?: number;
  /** While a CI job runs, the CPU is logged when the agents' processes used at least this many cores over a tick. */
  warnCores: number;
  /** ...at most once per this many ms (a job start or end is always logged). */
  warnEveryMs: number;
  /**
   * w10355: the cores the agents' live FFU client processes (isLiveFfu) may use together at their own priority beside a CI job.
   * Over it, the heaviest go to `priority` until the rest fit, so the jobs keep their share.
   */
  liveCores: number;
}

// BelowNormal CPU for both general tools and heavy builds (w9269, w11403): at Idle beside a Normal busy loop,
// w9252 measured 0.1 s CPU in 150 s (starvation when CI runs all day, hurting total dev time). Pairing BelowNormal CPU
// with Low Windows I/O priority (IoPriorityLow = 1) on heavy compilers/linkers/Burst stops 100% disk V: saturation
// without starving worker builds. One rule for every Windows computer, controlled by daemon.json `winCiFirst` (off/warn/enforce;
// unset defaults to "warn", so no computer is switched from warn to enforce by code).
export const WIN_CI_FIRST_DEFAULT: WinCiFirstSettings = {
  priority: os.constants.priority.PRIORITY_BELOW_NORMAL,
  buildPriority: os.constants.priority.PRIORITY_BELOW_NORMAL,
  buildIoPriority: IO_PRIORITY_LOW,
  warnCores: 4,
  warnEveryMs: 5 * 60_000,
  liveCores: 6,
};

/** Backwards-compatible alias for WIN_CI_FIRST_DEFAULT (w11403: one rule for every Windows computer). */
export const LOTHDESKTOP_CI_FIRST: WinCiFirstSettings = WIN_CI_FIRST_DEFAULT;

/** @deprecated w11403: use winCiFirstSettings(platform, real); kept for existing callers/tests. */
export const WIN_CI_FIRST: Record<string, WinCiFirstSettings> = { lothdesktop: WIN_CI_FIRST_DEFAULT };

/** w11403: one rule for every Windows computer, controlled by daemon.json `winCiFirst` (off/warn/enforce). */
export function winCiFirstSettings(platform: NodeJS.Platform, real: boolean): WinCiFirstSettings | undefined {
  return real && platform === 'win32' ? WIN_CI_FIRST_DEFAULT : undefined;
}

export type WinProc = Proc;

export type WinCiFirstMode = 'off' | 'warn' | 'enforce';

/**
 * What enforcing lowered, by `pid@start`: the priority it had, when it was lowered, its host's pid, and when it was raised
 * back (kept one more raise, for what it started in the seconds before that, which the listing could not show yet).
 */
export type Lowered = Record<string, { prev: number; at: number; host?: number; session?: string; image?: string; raisedAt?: number; /** w11403: I/O priority was lowered to Low and should be restored to Normal on raise. */ io?: true; /** w8348: taken from the old <root>/tmp record, which a worker can write. */ old?: true }>;

export interface ProcFact {
  pid: number;
  startedAt?: number;
  cpuMs?: number;
}

export interface WinCiFirstDeps {
  settings?: WinCiFirstSettings;
  procs: () => Promise<WinProc[]>;
  /** The runners and their jobs in that listing. */
  census: (procs: WinProc[]) => RunnerCensus;
  /** The agent hosts running now: their session, the host process's pid and when the host said it started. */
  hosts: () => { session: string; pid: number; startedAt?: number }[];
  /** How old a process listing can be when it is answered (LIST_MAX_AGE_MS). */
  listMaxAgeMs?: number;
  priorityOf: (pid: number) => number | undefined;
  /** Start time and CPU so far of these processes (machine/unityReaper.ts inspectProcs); a process gone is left out. */
  facts: (pids: number[]) => Promise<ProcFact[]>;
  /** The whole machine's busy CPU so far, all cores (machineBusyMs). */
  machineBusyMs: () => number;
  /** The daemon's own pid. */
  self: number;
  /** daemon.json `winCiFirst`; unset is "warn". */
  mode?: WinCiFirstMode;
  /** A bench or a person's turn holds this machine now (machine/benchTurn.ts's holder). */
  held?: () => boolean;
  /** os.setPriority; false when it could not. Without it, or without `record`, nothing is lowered. */
  setPriority?: (pid: number, priority: number) => boolean;
  /** w11403: set Windows ProcessIoPriority (0 very low, 1 low, 2 normal) on these pids; returns the pids set. */
  setIoPriority?: (pids: number[], ioPriority: number) => Promise<number[]>;
  /** w11403: FF Factory's sandbox root folder; sandbox Unity.exe editors under it (and their Burst compilers) yield to CI. */
  sandboxRoot?: string | (() => string | undefined);
  /** The record of what was lowered (<root>/tmp-daemon/ci-first-lowered.json, w8348). */
  record?: { read: () => Lowered; write: (l: Lowered) => void | Promise<void> };
  /**
   * w6217: FF_SESSION_ID and FF_WORKER_ROOT of these processes, where Windows lets them be read (machine/leftovers.ts
   * readEnvs; a process that shows none is left out), and `ci` for one whose environment holds GITHUB_ACTIONS or
   * RUNNER_TRACKING_ID (a CI runner's or job's, whatever FF variables it also carries). Without it no orphaned tool is
   * looked for.
   */
  envOf?: (pids: number[]) => Promise<Map<number, { session?: string; root?: string; ci?: boolean }>>;
  /** This daemon's worker root (FF_WORKER_ROOT of its workers' processes): an orphan of another root's worker is not ours. */
  root?: string;
  now: () => number;
  log: (line: string) => void;
  /** w9269: called when a session's processes are lowered or raised back, so the session and portal_logs record it. */
  onEvent?: (e: ProcessThrottleEvent) => void;
}

export interface WinCiFirstResult {
  jobs: number;
  /** Agents' tools' processes above the setting's priority (before this tick lowered any). */
  above: number;
  /** w6217: of `above`, agents' tools whose tree lost its link to the host (lowered with the rest when enforcing). */
  orphans?: number;
  /** w6596: game players (finalfactory.exe) and what they started above the setting's priority: kept, not in `above`. */
  players?: number;
  /** Processes this tick lowered, and raised back. */
  lowered?: number;
  raised?: number;
  /** Cores over the last tick, while the same jobs ran and both ticks were read. */
  machineCores?: number;
  jobCores?: number;
  agentCores?: Record<string, number>;
  windowMs?: number;
}

/** Busy CPU ms of every core so far (os.cpus: user, nice, sys; idle left out; on Windows sys already holds irq). */
export function machineBusyMs(platform: NodeJS.Platform = process.platform): number {
  return os.cpus().reduce((a, c) => a + c.times.user + c.times.nice + c.times.sys + (platform === 'win32' ? 0 : c.times.irq), 0);
}

/** os.getPriority's Windows values (libuv maps the priority classes to these). */
export function priorityName(p: number | undefined): string {
  const P = os.constants.priority;
  if (p === undefined) return '?';
  if (p >= P.PRIORITY_LOW) return 'Idle';
  if (p >= P.PRIORITY_BELOW_NORMAL) return 'BelowNormal';
  if (p >= P.PRIORITY_NORMAL) return 'Normal';
  if (p >= P.PRIORITY_ABOVE_NORMAL) return 'AboveNormal';
  if (p >= P.PRIORITY_HIGH) return 'High';
  return 'Realtime';
}

/** w6217: what envSeen holds for a CI runner's or job's process. */
const CI_ENV = '\0ci';
/** w6217: ticks a failed environment read waits before it is tried again. */
export const ENV_RETRY_TICKS = 5;

const keyOf = (f: ProcFact) => `${f.pid}@${f.startedAt ?? ''}`;

/**
 * Whether a process's FF_WORKER_ROOT is this daemon's root (as machine/leftovers.ts sameRoot on Windows: no case, either
 * slash; either unknown counts as the same).
 */
export function sameRoot(theirs: string | undefined, mine: string | undefined): boolean {
  return sameRootOn(theirs, mine, 'win32');
}

/**
 * CPU ms used between two readings by these processes: one read both times counts its difference, one new since the first
 * reading (started after `since`) counts in full; one that ended in between is lost (the machine's total still has it).
 */
export function cpuBetween(before: Map<string, number>, after: ProcFact[], since: number): number {
  let d = 0;
  for (const f of after) {
    if (f.cpuMs === undefined) continue;
    const b = before.get(keyOf(f));
    if (b !== undefined) d += Math.max(0, f.cpuMs - b);
    else if (f.startedAt !== undefined && f.startedAt >= since) d += f.cpuMs;
  }
  return d;
}

/**
 * Each root's processes, walking down by parent pid: never into a pid in `stop` (other hosts, the daemon, runners), and a
 * child only when the parent started no later than it (1 s slack, as leftovers.ts); a pid without a start time is not
 * walked into. The roots themselves are left out.
 */
export function agentTrees(roots: number[], procs: Pick<Proc, 'pid' | 'ppid'>[], stop: Set<number>, started: Map<number, number>): Map<number, number[]> {
  const kids = new Map<number, number[]>();
  for (const p of procs) if (p.pid !== p.ppid) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid]);
  const seen = new Set<number>(roots);
  const out = new Map<number, number[]>();
  for (const root of roots) {
    const mine: number[] = [];
    const queue = [root];
    while (queue.length) {
      const parent = queue.shift()!;
      const ps = started.get(parent);
      for (const c of kids.get(parent) ?? []) {
        const cs = started.get(c);
        if (seen.has(c) || stop.has(c) || ps === undefined || cs === undefined || ps > cs + 1_000) continue;
        seen.add(c);
        mine.push(c);
        queue.push(c);
      }
    }
    out.set(root, mine);
  }
  return out;
}

/** w8348: the record's name, in the daemon's own temp folder (machine/daemonState.ts). */
export const LOWERED_STATE = 'ci-first-lowered.json';

/** w8348: in <worker root>/tmp-daemon, which no worker writes; it was <worker root>/tmp, which a worker can write. */
export const loweredFile = (root: string) => daemonStateFile(root, LOWERED_STATE);

/** os.setPriority's Normal: what a process of an old-file entry is put back to, whatever the entry says (w8348). */
const NORMAL = 0;

/**
 * The record of what enforcing lowered under this worker root ({} when there is none or it does not parse). w8348: read once
 * from <worker root>/tmp when tmp-daemon has none (machine/daemonState.ts); a worker may have written that file, so each of
 * its entries is marked old and put back to Normal, whatever priority it names. raise() acts on an old entry only while
 * that process still runs with the start time recorded and is an agent's tool of this root (its environment says so, or it
 * is in a live agent host's tree, never a Unity or a CI job's), and only from Idle to Normal; any other old entry is
 * dropped, nothing raised for it or what it started.
 */
export function readLowered(root: string, log?: (line: string) => void): Lowered {
  try {
    const { text, old } = readDaemonState(root, LOWERED_STATE, log);
    if (text === undefined) return {};
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Lowered = {};
    for (const [k, l] of Object.entries(v as Record<string, unknown>)) {
        const r = l as { prev?: unknown; at?: unknown };
      const { host: h, session: sess, image: img, raisedAt: ra, io, old: o } = l as { host?: unknown; session?: unknown; image?: unknown; raisedAt?: unknown; io?: unknown; old?: unknown };
      if (/^\d+@\d+$/.test(k) && typeof r?.prev === 'number' && typeof r?.at === 'number')
        out[k] = {
          prev: old ? NORMAL : r.prev,
          at: r.at,
          ...(typeof h === 'number' ? { host: h } : {}),
          ...(typeof sess === 'string' && sess ? { session: sess } : {}),
          ...(typeof img === 'string' && img ? { image: img } : {}),
          ...(typeof ra === 'number' ? { raisedAt: ra } : {}),
          ...(io === true ? { io: true as const } : {}),
          ...(old || o === true ? { old: true as const } : {}),
        };
    }
    if (old) {
      try {
        writeLowered(root, out); // kept marked old in the new place, so it is never read from the old one again
      } catch (e) {
        // not written: kept in memory (the old file is gone), written again with the next change (review of w8348)
        log?.(`ci first: could not keep the old record in ${loweredFile(root)}: ${(e as Error).message.slice(0, 200)}`);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeLowered(root: string, l: Lowered) {
  // w8340: never through a link planted in the folder; w8348: in tmp-daemon (machine/daemonState.ts)
  if (!Object.keys(l).length) removeDaemonState(root, LOWERED_STATE);
  else writeDaemonState(root, LOWERED_STATE, JSON.stringify(l));
}

/** writeLowered on the file-check thread (w10397: on the event loop one write held LothDesktop's daemon 22.6 s, 2026-12-23 14:45Z). */
export function writeLoweredOffLoop(root: string, l: Lowered): Promise<void> {
  return Object.keys(l).length ? offLoop('writeDaemonState', root, LOWERED_STATE, JSON.stringify(l)) : offLoop('removeDaemonState', root, LOWERED_STATE);
}

const isUnity = (p: WinProc) => /^unity(\.exe)?$/i.test(p.name ?? '') || /(^|[\\/"])unity\.exe"?(\s|$)/i.test(p.cmd);
/** w11403: Unity shared services that must never be lowered (every editor on the machine talks to them). */
const isUnityProtected = (p: WinProc) => {
  const c = p.cmd.replace(/\//g, '\\');
  return /^unity\.licensing\.client(\.exe)?$|^unity hub(\.exe)?$/i.test(p.name ?? '') || /unity\.licensing\.client\.exe|\\unity hub\\|\\unity hub\.exe/i.test(c);
};
/**
 * w6225 review: never an orphaned agent tool, whatever session its environment carries.
 * - Unity's helpers: its licensing client (a batch Unity leaves it running, and every editor on the machine asks it),
 *   Unity Hub, and anything run from a Unity Editor install.
 * - A runner's shell: a cmd.exe or conhost.exe whose command line names run.cmd, run-helper.cmd or a runner's folder.
 *   Between two listeners (a self-update or a relaunch, exit 2 to 4) run.cmd has no listener below it to fence it, and
 *   the next listener and its jobs would start at its priority.
 */
const isUnityAux = (p: WinProc) => isUnityProtected(p) || /\\editor\\data\\/i.test(p.cmd.replace(/\//g, '\\'));

/** w11403: shared services that other workers or CI may wait on (never lowered, avoiding priority inversion). */
export const isSharedService = (p: WinProc | undefined): boolean => !!p && /^sccache(\.exe)?$/i.test(imageOf(p));

/**
 * w11403: heavy worker build, compiler, linker and Unity Burst processes that saturate disk I/O at Normal I/O priority.
 * Lowered to BelowNormal CPU + Low I/O beside a CI job so CI builds and test suites are not starved while worker builds
 * still make progress. Excludes shared-lock holders (cargo, cargo-clippy, sccache, Unity.exe, git, ffu-slot) so no
 * priority inversion stalls another worker or CI job.
 */
const HEAVY_BUILD_RE =
  /^(rustc|clippy-driver|rustdoc|rust-lld|lld-link|link|lld|cl|clang|clang\+\+|msbuild|tsc|esbuild|bcl|bee_backend|unityshadercompiler|unity\.ilpp\.runner|il2cpp|cmake|ninja|dotnet|build-script-[\w-]+)(\.exe)?$/i;
export const isHeavyBuild = (p: WinProc | undefined): boolean => !!p && HEAVY_BUILD_RE.test(imageOf(p));

/** Normalize a Windows path for prefix comparison (case-insensitive, backslashes, no trailing slash). */
const normWinPath = (s: string) => s.trim().replace(/^"|"$/g, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/** Extract the -projectPath argument from a Unity command line, if present. */
function unityProjectPath(cmd: string): string | undefined {
  const m = /(?:^|\s)-projectpath\s+(?:"([^"]+)"|(\S+))/i.exec(cmd);
  return m?.[1] ?? m?.[2];
}

/** w11403: true when `p` is a Unity.exe whose -projectPath lies inside FF Factory's sandboxRoot (never an owner's own editor). */
export function isSandboxUnity(p: WinProc | undefined, sandboxRoot: string | undefined): boolean {
  if (!p || !sandboxRoot || !isUnity(p)) return false;
  const proj = unityProjectPath(p.cmd);
  if (!proj) return false;
  const root = normWinPath(sandboxRoot);
  const target = normWinPath(proj);
  return !!root && (target === root || target.startsWith(`${root}\\`));
}
const isRunnerShell = (p: WinProc, runnerRoots: string[]) => {
  if (!/^(cmd|conhost)(\.exe)?$/i.test(imageOf(p))) return false;
  const c = p.cmd.replace(/\//g, '\\').toLowerCase();
  return (
    /(^|[\\"\s])run(-helper)?\.cmd\b/.test(c) ||
    /\\ffu-runners\\/.test(c) ||
    runnerRoots.some((r) => r && c.includes(r.replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '')))
  );
};
const imageOf = (p: WinProc | undefined) => {
  if (p?.name) return p.name;
  const c = (p?.cmd ?? '').trim();
  const end = c.startsWith('"') ? c.indexOf('"', 1) : -1;
  const exe = c.startsWith('"') ? c.slice(1, end > 0 ? end : undefined) : c.split(/\s/)[0];
  return exe.split(/[\\/]/).pop() || '?';
};
/**
 * w6596: a Final Factory game player, by its image (finalfactory.exe; FinalFactory, FinalFactory.app's binary, on a Mac),
 * never a command that only names it. At Idle beside a CI job its main loop starves and its HangWatchdog reports HANG
 * (LothDesktop, 2026-11-26 20:26-20:39Z, a broker pair's host), so a player and what it starts are no tools: they keep
 * their own priority, as Unity editors do.
 */
export const isGamePlayer = (p: WinProc | undefined) => !!p && /^finalfactory(\.exe)?$/i.test(imageOf(p));
/** The arguments of a process's command line, its executable left out. */
const argsOf = (p: WinProc) =>
  p.cmd
    .trim()
    .replace(/^("[^"]*"|\S+)\s*/, '')
    .split(/\s+/)
    .filter(Boolean);
/** w10355: an FFU sector or world server (`ffu-server`, its variants such as ffu-server-fi, or `ffu --server`). */
export const isFfuServer = (p: WinProc | undefined) =>
  !!p && (/^ffu-server(-\w+)?(\.exe)?$/i.test(imageOf(p)) || (/^ffu(\.exe)?$/i.test(imageOf(p)) && argsOf(p)[0] === '--server'));
/** w11403: an FFU bot fleet process (`ffu-bots` and variants). */
export const isFfuBots = (p: WinProc | undefined) => !!p && /^ffu-bots(-\w+)?(\.exe)?$/i.test(imageOf(p));
/**
 * w10355 / w11403: an interactive FFU client window (`ffu` as a window or a connected client).
 * Worker test servers (`ffu-server*`, `ffu --server`) and bot fleets (`ffu-bots*`) are NOT live-exempt: beside CI jobs
 * they stay agent tools and are never raised back to Normal (w11403: raising worker ffu-server/ffu-bots to Normal
 * starved check (Windows) on LothDesktop to a 2,700 s timeout). Owners' own game processes are outside agent trees and
 * never touched. Offline renders (`--still`, `--clip`, `--offscreen` with no `--connect` or `--gateway`), `ffu --headless`
 * and `ffu --audio` also stay tools.
 */
export const isLiveFfu = (p: WinProc | undefined): boolean => {
  if (!p) return false;
  if (isFfuServer(p) || isFfuBots(p)) return false;
  if (!/^ffu(\.exe)?$/i.test(imageOf(p)) || !p.cmd.trim()) return false;
  const args = argsOf(p);
  if (args[0] === '--headless' || args[0] === '--audio') return false;
  const has = (...names: string[]) => args.some((a) => names.includes(a.split('=')[0]));
  return has('--connect', '--gateway') || !has('--still', '--clip', '--offscreen');
};
/** A cargo test binary (target/<...>/deps/<name>-<16 hex>): the FFU processes it starts are its tests', and stay tools. */
const isCargoTest = (p: WinProc | undefined) => !!p && /^("[^"]*|\S*)[\\/]deps[\\/][\w-]+-[0-9a-f]{16}(\.exe)?("|\s|$)/i.test(p.cmd.trim());
/** `p` or a process above it is a cargo test binary, by parent pids (a parent started after its child is another process's pid). */
const underCargoTest = (p: WinProc | undefined, procOf: Map<number, WinProc>, started: Map<number, number>): boolean => {
  for (let x = p, i = 0; x && i < 64; i++) {
    if (isCargoTest(x)) return true;
    const [up, own] = [started.get(x.ppid), started.get(x.pid)];
    if (up !== undefined && own !== undefined && up > own + 1_000) return false;
    x = procOf.get(x.ppid);
  }
  return false;
};
/** w10355: live FFU CPU is judged over at least this long, so a start's burst (loading a world) lowers nothing. */
export const LIVE_WINDOW_MS = 30_000;
/** A process listing can be this old when it is answered (machine/sandboxes.ts realPoolDeps caches it for 5 s). */
export const LIST_MAX_AGE_MS = 5_000;
/** A raise that fails is tried again this many ticks, then dropped from the record with a line in the log. */
const RAISE_TRIES = 3;

export class WinCiFirst {
  private readonly d: WinCiFirstDeps;
  private jobKey = '';
  private last?: { at: number; since: number; busy: number; cpu: Map<string, number> };
  private warnedAt = 0;
  private listFailing = false;
  private factsFailing = false;
  private recordFailing = false;
  private ticking = false;
  /** A tick was asked for while one ran (a turn began or ended meanwhile): run once more when it ends. */
  private again = false;
  private heldSaid = false;
  private lowered: Lowered = {};
  private raiseFails = new Map<string, number>();
  /** Hosts with a tool at the lowered priority at the last enforcing tick beside a job. */
  private lowHosts = new Set<number>();
  /**
   * w6217: what each process's environment showed, by pid@start (it never changes): its FF_SESSION_ID ('' for none or
   * another root's), or CI_ENV for a runner's or a job's.
   */
  private envSeen = new Map<string, string>();
  private envFailing = false;
  /** w6217: ticks to skip the environment read after one failed (each read can hold a tick up to its 120 s timeout). */
  private envSkip = 0;
  /** w6217: orphaned tools already named in the log, by pid@start. */
  private orphansSaid = new Set<string>();
  /** w6596: the game players (pid@start) already named in the log, so each is named once. */
  private playersSaid = new Set<string>();
  /** w10355: live FFU processes' CPU (pid@start -> ms) at the start of the window liveCores is judged over. */
  private live?: { at: number; cpu: Map<string, number> };
  /** w10355: live FFU processes over liveCores: tools until no CI job runs, so none goes up and down. */
  private overLive = new Set<string>();
  /** w10355: live FFU processes sawNewLive has seen, pid -> when first (undefined once a tick was asked for it). */
  private liveSeen = new Map<number, number | undefined>();

  constructor(d: WinCiFirstDeps) {
    this.d = d;
    try {
      this.lowered = d.record?.read() ?? {};
    } catch {
      this.lowered = {};
    }
  }

  get enabled(): boolean {
    return !!this.d.settings;
  }

  get mode(): WinCiFirstMode {
    return this.d.mode ?? 'warn';
  }

  /** What enforcing lowered and has not raised back yet. */
  loweredNow(): Lowered {
    return { ...this.lowered };
  }

  /**
   * Enforcing lowered some of this host's tools: their CPU then says little about whether its agent is hung (the hang
   * watch, machine/agentHost.ts watchProgress, keeps it and looks again).
   */
  toolsLowered(hostPid: number): boolean {
    return this.lowHosts.has(hostPid);
  }

  async tick(): Promise<WinCiFirstResult | undefined> {
    const s = this.d.settings;
    if (!s) return undefined;
    if (this.ticking) {
      this.again = true;
      return undefined;
    }
    this.ticking = true;
    try {
      let res = await this.step(s);
      while (this.again) {
        this.again = false;
        res = await this.step(s);
      }
      return res;
    } finally {
      this.ticking = false;
    }
  }

  /**
   * w10355: an FFU server started from a lowered shell inherits its class, and the next minute's tick is long in a
   * playtest. True once for each live FFU process that appeared beside a CI job, when it is old enough for a tick to act
   * on (step's cutoff). Asked every 5 s (machine/daemon.ts); reads only the process listing, and only while a job runs.
   */
  async sawNewLive(): Promise<boolean> {
    if (!this.d.settings || this.mode !== 'enforce' || !this.jobKey) {
      this.liveSeen.clear();
      return false;
    }
    let procs: WinProc[];
    try {
      procs = await this.d.procs();
    } catch {
      return false; // the tick says it
    }
    const now = this.d.now();
    const procOf = new Map(procs.map((p) => [p.pid, p]));
    // a test's servers come and go: they stay tools, so they ask for no tick
    const live = new Set(procs.filter((p) => isLiveFfu(p) && !underCargoTest(p, procOf, new Map())).map((p) => p.pid));
    for (const pid of [...this.liveSeen.keys()]) if (!live.has(pid)) this.liveSeen.delete(pid);
    let due = false;
    for (const pid of live) {
      if (!this.liveSeen.has(pid)) this.liveSeen.set(pid, now);
      const at = this.liveSeen.get(pid);
      if (at === undefined || now - at <= (this.d.listMaxAgeMs ?? LIST_MAX_AGE_MS) + 1_000) continue;
      this.liveSeen.set(pid, undefined);
      due = true;
    }
    return due;
  }

  /**
   * w10355: of these live FFU processes, the ones over liveCores, by the CPU each used since the last window's start:
   * the heaviest first, servers after everything else (a stalled server stalls every player), until the rest fit.
   */
  private judgeLive(s: WinCiFirstSettings, live: { k: string; pid: number; cpuMs?: number; server: boolean }[], now: number): void {
    const cpu = () => new Map(live.flatMap((l) => (l.cpuMs === undefined ? [] : [[l.k, l.cpuMs] as const])));
    if (!this.live) {
      this.live = { at: now, cpu: cpu() };
      return;
    }
    const ms = now - this.live.at;
    if (ms < LIVE_WINDOW_MS) return;
    const was = this.live.cpu;
    // one that was not there at the window's start is judged in the next window (its load is no steady use)
    const used = live
      .filter((l) => !this.overLive.has(l.k) && l.cpuMs !== undefined && was.has(l.k))
      .map((l) => ({ ...l, cores: Math.max(0, l.cpuMs! - was.get(l.k)!) / ms }))
      .sort((a, b) => Number(a.server) - Number(b.server) || b.cores - a.cores);
    this.live = { at: now, cpu: cpu() };
    let sum = used.reduce((a, u) => a + u.cores, 0);
    const total = sum;
    const over: string[] = [];
    for (const u of used) {
      if (sum <= s.liveCores) break;
      this.overLive.add(u.k);
      over.push(`${u.pid} (${u.cores.toFixed(1)} cores)`);
      sum -= u.cores;
    }
    if (over.length)
      this.d.log(
        `ci first: the agents' live FFU processes used ${total.toFixed(1)} cores beside the CI job(s), over their ${s.liveCores}: ${over.length} go below the jobs until no CI job runs (w10355): ${over.slice(0, 8).join(', ')}${over.length > 8 ? ', ...' : ''}`,
      );
  }

  private async save(): Promise<boolean> {
    try {
      await this.d.record!.write(this.lowered);
      if (this.recordFailing) this.d.log('ci first: the record of lowered processes is written again');
      this.recordFailing = false;
      return true;
    } catch (e) {
      if (!this.recordFailing) this.d.log(`ci first: could not write the record of lowered processes: ${(e as Error).message.slice(0, 200)}`);
      this.recordFailing = true;
      return false;
    }
  }

  /**
   * Raise back each recorded process still running (the same pid and start time) to the priority it had, and what it
   * started since it was lowered that still runs at the lowered priority (it inherited it) to that same priority, whether
   * the recorded process still runs or not (Windows never gives an orphan a new parent). `cutoff`: a process started later
   * may not be the one the listing showed under that pid, and is left alone: so a raised entry is kept (raisedAt, the time
   * its raise was done) until a raise whose cutoff is past it has looked again, for what it started before raisedAt only
   * (after that the parent was back at its priority, and what it started then is not ours to raise).
   * What could not be raised stays recorded and is tried again, RAISE_TRIES ticks.
   */
  /**
   * w8348: of these recorded entries, the ones to act on: every entry this daemon wrote, and an entry taken from the old
   * <root>/tmp record (old) only while its process runs with the start time recorded and is an agent's tool of this root:
   * its environment shows this root and a session, or it is in a live agent host's tree (walked wider than the lowering's
   * walk: harmless, since a raise only moves a process at the lowered priority to Normal), never a Unity or what one started,
   * nor one whose environment says CI. Any other old entry is dropped here, so
   * nothing is raised for it or for what it started (a worker could have named any process there, with any priority).
   */
  private async ownOld<R extends { k: string; pid: number; start: number; old?: true }>(all: R[], procs: WinProc[]): Promise<R[]> {
    const olds = all.filter((r) => r.old);
    if (!olds.length) return all;
    const pids = [...new Set(olds.map((r) => r.pid))];
    let ok = new Set<string>();
    try {
      // a process in a live agent host's tree is an agent's tool too, read environment or not (Git Bash's children show
      // none, machine/leftovers.ts): walked by parent pid, then again by start time, as the lowering walks it
      const hosts = this.d.hosts().map((h) => h.pid);
      const loose = agentTrees(hosts, procs, new Set([this.d.self]), new Map(procs.map((p) => [p.pid, 0])));
      const [facts, envs] = await Promise.all([
        this.d.facts([...new Set([...pids, ...hosts, ...[...loose.values()].flat()])]),
        this.d.envOf ? this.d.envOf(pids).catch(() => new Map()) : Promise.resolve(new Map()), // no environment: the host tree still counts
      ]);
      const startOf = new Map(facts.map((f) => [f.pid, f.startedAt]));
      const started = new Map(facts.filter((f) => f.startedAt !== undefined).map((f) => [f.pid, f.startedAt!]));
      const inHost = new Set([...agentTrees(hosts, procs, new Set([this.d.self]), started).values()].flat());
      const root = this.d.root;
      const procOf = new Map(procs.map((p) => [p.pid, p]));
      // a Unity editor or batch run, or what one started, is never raised from the old record (the bench's lowerBuild may hold it at Idle)
      const unity = (pid: number) => {
        for (let p = procOf.get(pid), i = 0; p && i < 64; p = procOf.get(p.ppid), i++) if (isUnity(p)) return true;
        return false;
      };
      ok = new Set(
        olds
          .filter((r) => {
            if (startOf.get(r.pid) !== r.start || unity(r.pid)) return false;
            const e = envs.get(r.pid) as { session?: string; root?: string; ci?: boolean } | undefined;
            if (e?.ci) return false;
            if (inHost.has(r.pid)) return true;
            return !!root && !!e?.session && !e.ci && !!e.root && sameRoot(e.root, root);
          })
          .map((r) => r.k),
      );
    } catch (e) {
      this.d.log(`ci first: could not check the entries of the old record: ${(e as Error).message.slice(0, 200)}; they are dropped (w8348)`);
    }
    const drop = olds.filter((r) => !ok.has(r.k));
    if (drop.length) {
      for (const r of drop) delete this.lowered[r.k];
      this.d.log(`ci first: ${drop.length} entr${drop.length === 1 ? 'y' : 'ies'} of the old <root>/tmp record name no agent's tool of this root still running (by its environment or a live agent host's tree): dropped, nothing raised for ${drop.length === 1 ? 'it' : 'them'} (w8348)`);
    }
    return all.filter((r) => !r.old || ok.has(r.k));
  }

  private async raise(procs: WinProc[], why: string, s: WinCiFirstSettings, cutoff: number): Promise<number> {
    const all = Object.entries(this.lowered).map(([k, l]) => ({ k, pid: Number(k.split('@')[0]), start: Number(k.split('@')[1]), ...l }));
    if (!all.length || !this.d.setPriority) return 0;
    const rec = await this.ownOld(all, procs);
    const pids = [...new Set(rec.map((r) => r.pid))];
    const stop = new Set<number>([this.d.self, ...this.d.hosts().map((h) => h.pid)]);
    // by parent pid alone, from recorded pids that ended too (what they started runs on with their pid as its parent)
    const loose = agentTrees(pids, procs, stop, new Map([...procs.map((p) => p.pid), ...pids].map((p) => [p, 0])));
    const facts = await this.d.facts([...new Set([...pids, ...[...loose.values()].flat()])]);
    const byPid = new Map(facts.map((f) => [f.pid, f]));
    const started = new Map(facts.filter((f) => f.startedAt !== undefined).map((f) => [f.pid, f.startedAt!]));
    const kids = new Map<number, number[]>();
    for (const p of procs) if (p.pid !== p.ppid) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid]);
    const recorded = new Set(rec.map((r) => r.k));
    const procOf = new Map(procs.map((p) => [p.pid, p]));
    const underUnity = (pid: number, top: number): boolean => {
      for (let p = procOf.get(pid), i = 0; p && p.pid !== top && i < 64; p = procOf.get(p.ppid), i++) if (isUnity(p)) return true;
      return false;
    };
    const done = new Set<number>();
    let n = 0;
    let failed = 0;
    let alive = 0;
    const keep: Lowered = {};
    const hostSession = new Map(this.d.hosts().map((h) => [h.pid, h.session]));
    const raisedBySession = new Map<string, ProcessThrottleProc[]>();
    const loweredAt = new Map<string, number>(); // session -> when the first of what is raised now was lowered
    const noteRaised = (session: string | undefined, pid: number, img?: string, at?: number) => {
      if (!session) return;
      const list = raisedBySession.get(session) ?? [];
      list.push({ pid, image: img || imageOf(procOf.get(pid)) });
      raisedBySession.set(session, list);
      if (at !== undefined) loweredAt.set(session, Math.min(at, loweredAt.get(session) ?? at));
    };
    // true: raised or nothing to raise; false: setPriority failed
    // w9269: raise anything at or below s.priority (so processes lowered to Idle before the switch to BelowNormal are also raised back)
    const up = (pid: number, to: number, session?: string, img?: string, at?: number): boolean => {
      done.add(pid);
      const cur = this.d.priorityOf(pid);
      if (cur === undefined || cur < s.priority || cur <= to) return true;
      if (this.d.setPriority!(pid, to)) {
        n++;
        noteRaised(session, pid, img, at);
        return true;
      }
      failed++;
      return false;
    };
    const entry = (r: (typeof rec)[number], raisedAt?: number) => ({
      prev: r.prev,
      at: r.at,
      ...(r.host !== undefined ? { host: r.host } : {}),
      ...(r.session ? { session: r.session } : {}),
      ...(r.image ? { image: r.image } : {}),
      ...(raisedAt !== undefined ? { raisedAt } : {}),
      ...(r.io ? { io: true as const } : {}),
      ...(r.old ? { old: true as const } : {}),
    });
    const stamp: string[] = []; // raised here: raisedAt is the time the raise is done, set below
    const ioRestore = new Set<number>();
    for (const r of rec) {
      const sess = r.session ?? (r.host !== undefined ? hostSession.get(r.host) : undefined);
      const now = byPid.get(r.pid)?.startedAt;
      const same = now === r.start;
      let failedHere = false;
      if (same) {
        alive++;
        if (r.raisedAt === undefined && r.io) ioRestore.add(r.pid);
        if (r.raisedAt === undefined && !done.has(r.pid) && !up(r.pid, r.prev, sess, r.image, r.at)) {
          failedHere = true;
          const tries = (this.raiseFails.get(r.k) ?? 0) + 1;
          this.raiseFails.set(r.k, tries);
          if (tries < RAISE_TRIES) keep[r.k] = entry(r);
          else this.d.log(`ci first: gave up raising process ${r.pid} back after ${tries} tries; it stays at ${priorityName(s.priority)} until it ends`);
        }
      }
      // raised now (or ended): looked at once more by a raise whose cutoff is past this one
      if (!failedHere && r.raisedAt === undefined) stamp.push(r.k);
      else if (!failedHere && cutoff <= r.raisedAt!) keep[r.k] = entry(r, r.raisedAt);
      const until = Math.min(cutoff, r.raisedAt ?? Infinity);
      // What it started since it was lowered: started after r.at and before its pid's new holder (when another has it).
      const firsts = (kids.get(r.pid) ?? []).filter((c) => {
        const cs = started.get(c);
        if (cs === undefined || done.has(c) || stop.has(c) || cs > until || cs + 1_000 < Math.max(r.at, r.start)) return false;
        return same || now === undefined || cs < now;
      });
      const below = agentTrees(firsts, procs, stop, started);
      for (const c of [...firsts, ...firsts.flatMap((x) => below.get(x) ?? [])]) {
        const f = byPid.get(c);
        if (done.has(c) || !f || recorded.has(keyOf(f)) || (f.startedAt ?? Infinity) > cutoff) continue;
        // An unrecorded Unity batch run below a tool is never ours (benchTurn's lowerBuild may hold it at Idle);
        // recorded sandbox Unity/Burst entries are raised directly in the outer loop above.
        if (underUnity(c, r.pid)) continue;
        if (r.io) ioRestore.add(c);
        up(c, r.prev, sess);
      }
    }
    if (ioRestore.size && this.d.setIoPriority) {
      await this.d.setIoPriority([...ioRestore], IO_PRIORITY_NORMAL).catch(() => []);
    }
    const raisedAt = this.d.now();
    for (const r of rec) if (stamp.includes(r.k)) keep[r.k] = entry(r, raisedAt);
    for (const k of [...this.raiseFails.keys()]) if (!keep[k] || keep[k].raisedAt !== undefined) this.raiseFails.delete(k);
    this.lowered = keep;
    await this.save();
    const fresh = rec.filter((r) => r.raisedAt === undefined).length;
    if (n || failed || fresh)
      this.d.log(
        `ci first: raised ${n} process(es) back to the priority they had (${why}; ${fresh} were recorded as lowered, ${alive} of the recorded still run${failed ? `, ${failed} could not be raised` : ''})`,
      );
    if (this.d.onEvent) {
      const at = new Date(raisedAt).toISOString();
      for (const [session, list] of raisedBySession) {
        const from = loweredAt.get(session);
        this.d.onEvent({ at, source: 'ci_first', action: 'raised', session, ...throttleProcs(list), ...(from !== undefined ? { ms: Math.max(0, raisedAt - from) } : {}), why });
      }
    }
    return n;
  }

  /**
   * w6217: agents' tools that the walk from the hosts cannot reach, because a process between them and their host ended
   * before a tick saw it (Windows never gives an orphan a new parent). On 2026-11-26 from 21:54 UTC a `cargo test` under
   * a `bash /tmp/bugchecks.sh` whose starter had ended stayed at Normal beside two CI jobs for at least 9 minutes.
   * An orphan root is a listed process outside every known tree (`fence`: the agents', the jobs', hosts, the daemon, the
   * listeners) whose parent is gone or started after it. Each orphan tree is walked as the hosts' are; a process in it
   * whose environment holds FF_SESSION_ID of a host running now, under this daemon's root, is that host's tool, and so is
   * what is below it (a Git Bash shell shows no environment to the reader, the cargo it starts does). Never a tool:
   * - a Unity process, or what one started;
   * - a CI runner's or job's process (GITHUB_ACTIONS or RUNNER_TRACKING_ID in its environment: a job step's orphan carries
   *   the runner's environment, and so whatever FF_SESSION_ID a runner started from a worker's shell inherited), what it
   *   started, or what is above it;
   * - a process above a fenced one (a listener, a job, a host): the `cmd.exe /c run.cmd` an agent's shell left, which
   *   starts the listener again after a runner update, would hand it the lowered priority (w6222 review);
   * - a runner's shell (a cmd.exe or conhost.exe naming run.cmd or a runner's folder), even between two listeners, and
   *   Unity's helpers (its licensing client, Unity Hub, anything from an Editor install) (w6225 review).
   * Each process's environment is read once (cached by pid@start); a failed read is tried again after ENV_RETRY_TICKS
   * ticks, and a tree with a member not read is left alone meanwhile.
   * Returns pid -> its host, and how many roots and processes the orphan trees held.
   */
  private async orphanTools(
    procs: WinProc[],
    fence: Set<number>,
    started: Map<number, number>,
    hosts: { session: string; pid: number }[],
    runnerRoots: string[] = [],
  ): Promise<{ tools: Map<number, number>; roots: number; members: number }> {
    const out = new Map<number, number>();
    if (!this.d.envOf || !hosts.length) return { tools: out, roots: 0, members: 0 };
    const hostOf = new Map(hosts.map((h) => [h.session, h.pid]));
    const procOf = new Map(procs.map((p) => [p.pid, p]));
    const roots = procs
      .filter((p) => {
        const st = started.get(p.pid);
        if (p.pid <= 4 || p.pid === p.ppid || fence.has(p.pid) || st === undefined) return false;
        if (!procOf.has(p.ppid)) return true;
        const ps = started.get(p.ppid);
        return ps !== undefined && ps > st + 1_000;
      })
      .map((p) => p.pid);
    const trees = agentTrees(roots, procs, fence, started);
    const key = (pid: number) => `${pid}@${started.get(pid)}`;
    const members = roots.flatMap((r) => [r, ...(trees.get(r) ?? [])]);
    const unread = members.filter((pid) => !this.envSeen.has(key(pid)));
    if (unread.length && this.envSkip > 0) this.envSkip--;
    else if (unread.length) {
      try {
        const env = await this.d.envOf(unread);
        for (const pid of unread) {
          const e = env.get(pid);
          this.envSeen.set(key(pid), e?.ci ? CI_ENV : e?.session && sameRoot(e.root, this.d.root) ? e.session : '');
        }
        if (this.envFailing) this.d.log("ci first: the processes' environments read again");
        this.envFailing = false;
      } catch (e) {
        if (!this.envFailing) this.d.log(`ci first: could not read the processes' environments (tried again every ${ENV_RETRY_TICKS + 1} ticks): ${(e as Error).message.slice(0, 200)}`);
        this.envFailing = true;
        this.envSkip = ENV_RETRY_TICKS;
      }
    }
    // what is no longer listed is forgotten
    const live = new Set(procs.filter((p) => started.has(p.pid)).map((p) => key(p.pid)));
    for (const k of [...this.envSeen.keys()]) if (!live.has(k)) this.envSeen.delete(k);
    // A member with a fenced process (a listener, a job, a host) or a CI process below it is never a tool, nor is what is
    // above it in its tree.
    const memberSet = new Set(members);
    const blocked = new Set<number>();
    const block = (pid: number) => {
      for (let x: number | undefined = pid; x !== undefined && memberSet.has(x) && !blocked.has(x); x = procOf.get(x)?.ppid) blocked.add(x);
    };
    for (const p of procs) {
      const ps = started.get(p.ppid);
      const st = started.get(p.pid);
      if (fence.has(p.pid) && memberSet.has(p.ppid) && ps !== undefined && st !== undefined && ps <= st + 1_000) block(p.ppid);
    }
    for (const pid of members) if (this.envSeen.get(key(pid)) === CI_ENV || isRunnerShell(procOf.get(pid)!, runnerRoots)) block(pid);
    for (const root of roots) {
      const tree = [root, ...(trees.get(root) ?? [])];
      if (tree.some((pid) => !this.envSeen.has(key(pid)))) continue;
      // each member after its parent (agentTrees walks breadth first): it is a host's when it or a process above it is
      const mark = new Map<number, number | 'no' | undefined>();
      for (const pid of tree) {
        const p = procOf.get(pid)!;
        const above = pid === root ? undefined : mark.get(p.ppid);
        if (above === 'no' || isUnity(p) || isUnityAux(p) || isRunnerShell(p, runnerRoots) || this.envSeen.get(key(pid)) === CI_ENV) {
          mark.set(pid, 'no');
          continue;
        }
        const own = hostOf.get(this.envSeen.get(key(pid)) || '\0');
        const host = own ?? above;
        mark.set(pid, host);
        if (host !== undefined && !blocked.has(pid)) out.set(pid, host);
      }
    }
    return { tools: out, roots: roots.length, members: members.length };
  }

  private async step(s: WinCiFirstSettings): Promise<WinCiFirstResult | undefined> {
    const asked = this.d.now();
    // A process started after this cannot be the one the listing showed under its pid (Windows reuses pids).
    const cutoff = asked - (this.d.listMaxAgeMs ?? LIST_MAX_AGE_MS) - 1_000;
    let procs: WinProc[];
    try {
      procs = await this.d.procs();
      if (this.listFailing) this.d.log('ci first: the process listing answers again');
      this.listFailing = false;
    } catch (e) {
      // Under the load this is for, the listing itself can fail (2026-11-26 13:00-14:30Z): said once per streak.
      if (!this.listFailing) this.d.log(`ci first: could not list processes: ${(e as Error).message.slice(0, 200)}`);
      this.listFailing = true;
      this.last = undefined;
      return undefined;
    }
    // Enforce only with a record to undo it from.
    const enforcing = this.mode === 'enforce' && !!this.d.setPriority && !!this.d.record;
    const isHeld = () => enforcing && (this.d.held?.() ?? false);
    const held = isHeld();
    if (enforcing && held !== this.heldSaid) {
      this.d.log(
        held
          ? "ci first: a bench or a person's turn holds this machine: what was lowered is raised back, and nothing is lowered until the turn ends"
          : "ci first: the turn holding this machine ended: the agents' tools go below CI jobs again",
      );
      this.heldSaid = held;
    }
    const census = this.d.census(procs);
    const raiseIf = async (why: string) => {
      if (!Object.keys(this.lowered).length) return 0;
      try {
        return await this.raise(procs, why, s, cutoff);
      } catch (e) {
        this.d.log(`ci first: could not raise the lowered processes back yet (${why}): ${(e as Error).message.slice(0, 200)}`);
        return 0;
      }
    };
    let raised = 0;
    if (!enforcing) raised = await raiseIf(`winCiFirst is ${this.mode}`);
    else if (held) raised = await raiseIf("a bench or a person's turn holds this machine");
    else if (!census.workers.length) raised = await raiseIf('no CI job runs now');
    // nothing lowered now beside a job (kept as it was while a read is slow or fails: the hang watch reads it meanwhile)
    if (!enforcing || held || !census.workers.length) this.lowHosts = new Set();
    if (this.mode === 'off') return { jobs: 0, above: 0, raised };

    const key = census.workers
      .map((w) => w.pid)
      .sort((a, b) => a - b)
      .join(',');
    const changed = key !== this.jobKey;
    if (!census.workers.length) {
      if (changed) this.d.log('ci first: no CI job running now');
      this.live = undefined;
      this.overLive.clear();
      this.jobKey = key;
      this.last = undefined;
      return { jobs: 0, above: 0, raised };
    }
    // A CI job runs. Read the start time and CPU of everything that could be the jobs' or an agent's (by parent pid alone),
    // then walk both again by start time: a child only when its parent started no later than it.
    const hosts = this.d.hosts();
    const listeners = census.listeners.map((l) => l.pid);
    const workers = census.workers.map((w) => w.pid);
    const looseJob = agentTrees(workers, procs, new Set([this.d.self]), new Map(procs.map((p) => [p.pid, 0])));
    const looseAgents = agentTrees(
      hosts.map((h) => h.pid),
      procs,
      new Set([this.d.self, ...listeners, ...workers]),
      new Map(procs.map((p) => [p.pid, 0])),
    );
    const sbRoot = typeof this.d.sandboxRoot === 'function' ? this.d.sandboxRoot() : this.d.sandboxRoot;
    const sbUnityPids = sbRoot ? procs.filter((p) => isSandboxUnity(p, sbRoot)).map((p) => p.pid) : [];
    const looseSbUnity = sbUnityPids.length ? agentTrees(sbUnityPids, procs, new Set([this.d.self, ...listeners, ...workers]), new Map(procs.map((p) => [p.pid, 0]))) : new Map<number, number[]>();
    const recordedPids = Object.keys(this.lowered).map((k) => Number(k.split('@')[0]));
    // w6217: with an environment reader, every listed process (an orphan is found by its start; above 64 pids the facts
    // read is one unfiltered query either way, machine/unityReaper.ts inspectProcs)
    const want = [
      ...new Set([
        ...hosts.map((h) => h.pid),
        ...workers,
        ...sbUnityPids,
        ...[...looseJob.values(), ...looseAgents.values(), ...looseSbUnity.values()].flat(),
        ...recordedPids,
        ...(this.d.envOf ? procs.map((p) => p.pid) : []),
      ]),
    ];
    let facts: ProcFact[];
    const readAt = this.d.now();
    try {
      facts = await this.d.facts(want);
      if (this.factsFailing) this.d.log("ci first: the processes' start times and CPU read again");
      this.factsFailing = false;
    } catch (e) {
      if (!this.factsFailing) this.d.log(`ci first: could not read the processes' start times and CPU: ${(e as Error).message.slice(0, 200)}`);
      this.factsFailing = true;
      this.last = undefined;
      return { jobs: census.workers.length, above: 0, raised };
    }
    const now = this.d.now();
    const busy = this.d.machineBusyMs();
    const byPid = new Map(facts.map((f) => [f.pid, f]));
    const started = new Map(facts.filter((f) => f.startedAt !== undefined).map((f) => [f.pid, f.startedAt!]));
    // The jobs: each worker and what it started (an adopted host, whose old parent pid a job's process got again, started
    // before that process and is not walked into).
    // A host's pid that Windows gave to another process (one that started after the host said it did, or a runner's) is
    // no host: the job walk goes into it, and nothing below it is lowered as an agent's.
    const hostOk = (h: { pid: number; startedAt?: number }) => {
      const st = started.get(h.pid);
      return h.startedAt === undefined || st === undefined || st <= h.startedAt + 5_000;
    };
    const likely = hosts.filter(hostOk).map((h) => h.pid);
    const jobPids = new Set<number>([...workers, ...[...agentTrees(workers, procs, new Set([this.d.self, ...likely]), started).values()].flat()]);
    const real = hosts.filter((h) => hostOk(h) && !jobPids.has(h.pid) && !listeners.includes(h.pid));
    const roots = real.map((h) => h.pid);
    const stop = new Set<number>([...hosts.map((h) => h.pid), this.d.self, ...jobPids, ...listeners]);
    const trees = agentTrees(roots, procs, stop, started);
    const procOf = new Map(procs.map((p) => [p.pid, p]));
    // What enforcing lowers: an agent's tools (what its claude starts), not the host or its own direct children (claude
    // keeps its priority, so its loop and heartbeat are not starved). Unity editors under an agent host stay at their
    // own priority (batch builds may be lowered by benchTurn's lowerBuild), while sandbox Unity editors under sandboxRoot
    // and their Burst/build children (bcl.exe, etc.) yield beside CI jobs (w11403); Unity.Licensing.Client and Unity Hub
    // are never lowered.
    const tools = new Map<number, number | undefined>(); // pid -> its host (undefined for daemon-managed sandbox Unity)
    for (const [root, pids] of trees) {
      const unity = new Set<number>();
      for (const pid of pids) {
        const p = procOf.get(pid);
        if (unity.has(p?.ppid ?? -1) || (p && isUnity(p))) unity.add(pid);
        else if (p && p.ppid !== root && !isSharedService(p)) tools.set(pid, root);
      }
    }
    // w11403: daemon-managed sandbox Unity editors (-projectPath under sandboxRoot) and their heavy build/Burst children
    // (bcl.exe, bee_backend.exe, UnityShaderCompiler.exe, Unity.ILPP.Runner.exe, il2cpp.exe) yield beside CI jobs;
    // owners' own Unity editors (outside sandboxRoot) and Unity.Licensing.Client / Unity Hub are never touched.
    const sbLiveUnity = sbUnityPids.filter((pid) => !stop.has(pid));
    if (sbLiveUnity.length) {
      const sbTrees = agentTrees(sbLiveUnity, procs, stop, started);
      for (const upid of sbLiveUnity) {
        const up = procOf.get(upid);
        if (up && !isUnityProtected(up)) tools.set(upid, undefined);
        for (const cpid of sbTrees.get(upid) ?? []) {
          const cp = procOf.get(cpid);
          if (cp && !isUnityProtected(cp) && isHeavyBuild(cp)) tools.set(cpid, undefined);
        }
      }
    }
    // w6217: orphaned tools (their starter gone) are found by their session's environment and go with the rest
    const orphanFind = await this.orphanTools(procs, new Set([...stop, ...roots, ...[...trees.values()].flat()]), started, real, [
      ...census.listeners.map((l) => l.root),
      ...census.workers.map((w) => w.root),
    ]);
    const orphaned = orphanFind.tools;
    // w6596: a game player, or a process below one, is no tool: it keeps its own priority, as a Unity editor does (at Idle
    // beside a job a player's main loop starves and its HangWatchdog says HANG). The walk up goes only to a parent that
    // started no later than its child (w6600 review: a parent's pid reused by a player must not make a tool a player's).
    // w10355: an FFU process that keeps real time is one too, unless a cargo test started it.
    const playerOf = (pid: number): number | undefined => {
      // w11403: worker ffu-server/ffu-bots stay tools even if spawned under an interactive ffu.exe
      const selfProc = procOf.get(pid);
      if (isFfuServer(selfProc) || isFfuBots(selfProc)) return undefined;
      const seen = new Set<number>();
      for (let x: number | undefined = pid; x !== undefined && procOf.has(x) && !seen.has(x); ) {
        seen.add(x);
        if (isGamePlayer(procOf.get(x)) || (isLiveFfu(procOf.get(x)) && !underCargoTest(procOf.get(x), procOf, started))) return x;
        const pp: number = procOf.get(x)!.ppid;
        const ps = started.get(pp);
        const st = started.get(x);
        if (ps !== undefined && st !== undefined && ps > st + 1_000) return undefined;
        x = pp;
      }
      return undefined;
    };
    const kept = new Map<number, number | undefined>(); // game players and what they started, out of the tools: pid -> its host
    for (const m of [tools, orphaned])
      for (const [pid, host] of [...m]) {
        if (playerOf(pid) === undefined) continue;
        kept.set(pid, host);
        m.delete(pid);
      }
    const liveFfu = [...kept.keys()].flatMap((pid) => {
      const f = byPid.get(pid);
      const p = procOf.get(pid);
      return f?.startedAt !== undefined && isLiveFfu(p) ? [{ k: keyOf(f), pid, cpuMs: f.cpuMs, server: isFfuServer(p) }] : [];
    });
    if (enforcing && !held) this.judgeLive(s, liveFfu, now);
    else this.live = undefined; // a turn's window says nothing of the time beside a job
    const liveKeyNow = new Set(liveFfu.map((l) => l.k));
    for (const k of [...this.overLive]) if (!liveKeyNow.has(k)) this.overLive.delete(k);
    for (const l of liveFfu)
      if (this.overLive.has(l.k)) {
        tools.set(l.pid, kept.get(l.pid)!);
        kept.delete(l.pid);
      }
    const orphanAbove = [...orphaned.keys()].filter((pid) => {
      const p = this.d.priorityOf(pid);
      return p !== undefined && p < s.priority;
    });
    for (const [pid, host] of orphaned) if (!isSharedService(procOf.get(pid))) tools.set(pid, host);
    const playerTools = [...kept.keys()].filter((pid) => {
      const p = this.d.priorityOf(pid);
      return p !== undefined && p < s.priority;
    });
    const sessionOf = new Map(real.map((h) => [h.pid, h.session]));
    let above = 0;
    const targetPrioOf = (p: WinProc | undefined) => (isHeavyBuild(p) ? (s.buildPriority ?? s.priority) : s.priority);
    // Only pure compute/disk-heavy compilers & Burst (isHeavyBuild) get Low I/O; Unity.exe, cargo and sccache keep Normal I/O
    // so they never stall shared locks (sandbox Temp/UnityLockfile, cargo cache locks, sccache server) (w11403).
    const wantIoOf = (p: WinProc | undefined) => isHeavyBuild(p) && s.buildIoPriority !== undefined && !!this.d.setIoPriority;
    const loweredNow: { k: string; pid: number; prev: number; target: number; host?: number; io?: boolean }[] = [];
    let lowerFailed = 0;
    const low = new Set<number>(); // hosts with a tool at the lowered priority now
    const lowering = enforcing && !held && !isHeld(); // a turn that began during the read is honoured now
    const cands: { k: string; pid: number; prev: number; target: number; host?: number; needCpu: boolean; needIo: boolean }[] = [];
    for (const [pid, host] of tools) {
      const proc = procOf.get(pid);
      const target = targetPrioOf(proc);
      const p = this.d.priorityOf(pid);
      if (p !== undefined && p >= s.priority && lowering && host !== undefined) low.add(host);
      const f = byPid.get(pid);
      const k = f ? keyOf(f) : undefined;
      const needCpu = p !== undefined && p < target;
      const needIo = wantIoOf(proc) && (!k || !this.lowered[k]?.io);
      if (needCpu) above++;
      if (!needCpu && !needIo) continue;
      if (!lowering || f?.startedAt === undefined || f.startedAt > cutoff || p === undefined) continue;
      cands.push({ k: k!, pid, prev: p, target, host, needCpu, needIo });
    }
    // No record, no undo after a restart: what is to be lowered is written first, and nothing is lowered if it cannot be.
    let unwritten = false;
    const wasFailing = this.recordFailing;
    if (cands.length) {
      const before = this.lowered;
      this.lowered = { ...before };
      for (const c of cands) {
        const was = before[c.k];
        // w8348: an entry of the old <root>/tmp record is not taken as this daemon's: the priority seen now is kept instead
        const mine = was && !was.old ? was : undefined;
        const sess = c.host !== undefined ? sessionOf.get(c.host) : undefined;
        const img = imageOf(procOf.get(c.pid));
        this.lowered[c.k] = {
          prev: mine?.prev ?? c.prev,
          at: mine?.at ?? now,
          ...(c.host !== undefined ? { host: c.host } : {}),
          ...(sess ? { session: sess } : {}),
          ...(img ? { image: img } : {}),
          ...(mine?.io || c.needIo ? { io: true as const } : {}),
        };
      }
      if (!(await this.save())) {
        this.lowered = before;
        unwritten = true;
      } else if (isHeld()) {
        // w10397: a turn that began while the record was written is honoured: nothing is lowered
        this.lowered = before;
        await this.save();
      } else {
        const ioWant = cands.filter((c) => c.needIo).map((c) => c.pid);
        const ioDone = ioWant.length && this.d.setIoPriority ? new Set(await this.d.setIoPriority(ioWant, s.buildIoPriority!).catch(() => [])) : new Set<number>();
        let recDirty = false;
        for (const c of cands) {
          const cpuOk = !c.needCpu || this.d.setPriority!(c.pid, c.target);
          const ioOk = c.needIo && ioDone.has(c.pid);
          if (c.needCpu && !cpuOk) {
            lowerFailed++;
            if (!ioOk) {
              if (!before[c.k]) delete this.lowered[c.k];
              else this.lowered[c.k] = before[c.k];
              recDirty = true;
            } else if (!before[c.k]?.io) {
              this.lowered[c.k] = { ...this.lowered[c.k], prev: c.prev };
              recDirty = true;
            }
          } else if (c.needCpu || ioOk) {
            loweredNow.push({ k: c.k, pid: c.pid, prev: c.prev, target: c.target, host: c.host, io: ioOk });
            if (c.host !== undefined) low.add(c.host);
            if (c.needIo && !ioOk && !before[c.k]?.io) {
              delete this.lowered[c.k].io;
              recDirty = true;
            }
          } else {
            // I/O-only candidate that failed: drop record entry if it wasn't there before
            if (!before[c.k]) delete this.lowered[c.k];
            else this.lowered[c.k] = before[c.k];
            recDirty = true;
          }
        }
        if (recDirty) await this.save();
      }
    }
    if (enforcing) this.lowHosts = low;
    // w6596 (w6608 review): a game player below Normal goes back up beside the job: one this rule lowered before (step 1)
    // to what its record says it was, and one that inherited a lowered tool's class (Windows starts a child at its
    // parent's Idle or BelowNormal) to Normal. Only the player itself; the record entry goes once it is raised.
    const normal = os.constants.priority.PRIORITY_NORMAL;
    const raisedPlayers: string[] = [];
    const raisedLive = new Map<string, ProcessThrottleProc[]>(); // by session, for its worker's notice (w10355)
    if (lowering && !unwritten && !isHeld()) {
      let recChanged = false;
      for (const pid of kept.keys()) {
        const f = byPid.get(pid);
        if (!(isGamePlayer(procOf.get(pid)) || isLiveFfu(procOf.get(pid))) || f?.startedAt === undefined || f.startedAt > cutoff) continue;
        const p = this.d.priorityOf(pid);
        if (p === undefined || p <= normal) continue;
        const k = keyOf(f);
        const to = this.lowered[k]?.prev ?? normal;
        if (p <= to || !this.d.setPriority!(pid, to)) continue;
        const keptHost = kept.get(pid);
        const sess = keptHost !== undefined ? sessionOf.get(keptHost) : undefined;
        if (sess) raisedLive.set(sess, [...(raisedLive.get(sess) ?? []), { pid, image: imageOf(procOf.get(pid)) }]);
        raisedPlayers.push(`${pid} ${imageOf(procOf.get(pid))} ${priorityName(p)} to ${priorityName(to)}${this.lowered[k] ? ' (lowered here before)' : ' (inherited)'}`);
        if (this.lowered[k]) {
          delete this.lowered[k];
          recChanged = true;
        }
      }
      if (recChanged) await this.save();
      for (const [session, list] of raisedLive)
        this.d.onEvent?.({ at: new Date(now).toISOString(), source: 'ci_first', action: 'raised', session, ...throttleProcs(list), priority: 'Normal', why: 'game processes keep Normal beside CI jobs' });
      if (raisedPlayers.length)
        this.d.log(`ci first: raised ${raisedPlayers.length} game player(s) beside the CI job(s), so their main loop is not starved (w6596): ${raisedPlayers.slice(0, 8).join(', ')}${raisedPlayers.length > 8 ? ', ...' : ''}`);
    }
    if (unwritten) {
      if (!wasFailing) this.d.log(`ci first: lowered none of ${cands.length} process(es), since the record of what would be lowered could not be written`);
    } else if (loweredNow.length || lowerFailed) {
      const names = loweredNow.map((l) => `${l.pid} ${imageOf(procOf.get(l.pid))}`);
      this.d.log(
        `ci first: lowered ${loweredNow.length} of the agents' tools' process(es) to ${priorityName(s.priority)} beside the CI job(s), so the jobs go first (w6110)${lowerFailed ? `; ${lowerFailed} could not be lowered` : ''}${names.length ? `: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', ...' : ''}` : ''}`,
      );
      if (this.d.onEvent && loweredNow.length) {
        const why = (l: { k: string }) =>
          this.overLive.has(l.k) ? `CI job(s) running, and live FFU processes used over ${s.liveCores} cores together` : 'CI job(s) running';
        const groups = new Map<string, { session: string; prio: string; why: string; list: ProcessThrottleProc[] }>();
        for (const l of loweredNow) {
          if (l.host === undefined) continue;
          const session = sessionOf.get(l.host);
          if (!session) continue;
          const prio = `${priorityName(l.target)}${l.io ? '+LowIO' : ''}`;
          const key = `${session} ${prio} ${why(l)}`;
          const g = groups.get(key) ?? { session, prio, why: why(l), list: [] };
          g.list.push({ pid: l.pid, image: imageOf(procOf.get(l.pid)) });
          groups.set(key, g);
        }
        const at = new Date(now).toISOString();
        for (const g of groups.values()) this.d.onEvent({ at, source: 'ci_first', action: 'lowered', session: g.session, ...throttleProcs(g.list), priority: g.prio, why: g.why });
      }
    }
    // An entry whose process had ended by the listing (not in it, nor running now) and left nothing it started (no listed
    // process has its pid as parent) is done: what it started after the listing, it started before the listing.
    if (enforcing) {
      const parents = new Set(procs.map((p) => p.ppid));
      let pruned = false;
      for (const k of Object.keys(this.lowered)) {
        const [pid, st] = k.split('@').map(Number);
        if (byPid.get(pid)?.startedAt !== st && !procOf.has(pid) && !parents.has(pid)) {
          delete this.lowered[k];
          pruned = true;
        }
      }
      if (pruned) await this.save();
    }
    const newly = orphanAbove.filter((pid) => !this.orphansSaid.has(keyOf(byPid.get(pid)!)));
    const liveKeys = new Set(facts.map(keyOf));
    for (const k of [...this.orphansSaid]) if (!liveKeys.has(k)) this.orphansSaid.delete(k);
    for (const pid of newly) this.orphansSaid.add(keyOf(byPid.get(pid)!));
    if (newly.length) {
      const lowSet = new Set(loweredNow.map((l) => l.pid));
      const names = newly.map((pid) => `${pid} ${imageOf(procOf.get(pid))} (${sessionOf.get(orphaned.get(pid)!) ?? '?'})${lowSet.has(pid) ? ' lowered' : ''}`);
      const what = !enforcing ? 'enforcing would lower them (warn only)' : held ? "not lowered while a bench or a person's turn holds this machine" : 'lowered with the rest';
      this.d.log(
        `ci first: ${newly.length} more of the agents' tools' process(es) run above ${priorityName(s.priority)} beside the CI job(s) with the process that started them gone, found by their session's environment (w6217; ${orphanFind.roots} orphan tree(s) of ${orphanFind.members} process(es) looked at); ${what}: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', ...' : ''}`,
      );
    }
    const newPlayers = playerTools.filter((pid) => byPid.get(pid) && !this.playersSaid.has(keyOf(byPid.get(pid)!)));
    for (const k of [...this.playersSaid]) if (!liveKeys.has(k)) this.playersSaid.delete(k);
    for (const pid of newPlayers) this.playersSaid.add(keyOf(byPid.get(pid)!));
    if (newPlayers.length) {
      const names = newPlayers.map((pid) => {
        const pl = playerOf(pid)!;
        const kh = kept.get(pid);
        return `${pid} ${imageOf(procOf.get(pid))}${pl !== pid ? ` (under player ${pl})` : ''} (${(kh !== undefined ? sessionOf.get(kh) : undefined) ?? '?'})`;
      });
      this.d.log(
        `ci first: kept ${newPlayers.length} game player process(es) at their own priority beside the CI job(s), as Unity editors are, not lowered to ${priorityName(s.priority)} with the agents' tools (w6596): ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', ...' : ''}`,
      );
    }
    const res: WinCiFirstResult = { jobs: census.workers.length, above, orphans: orphanAbove.length, players: playerTools.length, lowered: loweredNow.length, raised };
    const jobFacts = [...jobPids].flatMap((p) => byPid.get(p) ?? []);
    const agentFacts = (root: number) => (trees.get(root) ?? []).flatMap((p) => byPid.get(p) ?? []);
    if (this.last && !changed && now > this.last.at) {
      const ms = now - this.last.at;
      res.windowMs = ms;
      res.machineCores = Math.max(0, busy - this.last.busy) / ms;
      res.jobCores = cpuBetween(this.last.cpu, jobFacts, this.last.since) / ms;
      res.agentCores = {};
      for (const h of real) res.agentCores[h.session] = cpuBetween(this.last.cpu, agentFacts(h.pid), this.last.since) / ms;
    }
    const cpu = new Map<string, number>();
    for (const f of [...jobFacts, ...roots.flatMap(agentFacts)]) if (f.cpuMs !== undefined) cpu.set(keyOf(f), f.cpuMs);
    // A process started after readAt is new to the next tick's window (counted in full there); readAt..now is in both.
    this.last = { at: now, since: readAt, busy, cpu };

    const sides = census.workers.map((w) => `${w.root.split('/').pop()} (worker ${w.pid} at ${priorityName(this.d.priorityOf(w.pid))})`).join(', ');
    const would =
      this.mode === 'enforce'
        ? held
          ? `none of their tools lowered while a bench or a person's turn holds this machine`
          : `${Object.keys(this.lowered).length} of their tools' process(es) lowered to ${priorityName(s.priority)} so far`
        : `${above} of their tools' process(es) run above ${priorityName(s.priority)}, which enforcing would lower (warn only, w6110)`;
    const orphanNote = orphanAbove.length ? `; ${orphanAbove.length} of them with the process that started them gone (w6217)` : '';
    if (changed) {
      this.d.log(`ci first: CI job(s) running: ${sides}; ${real.length} agent(s) beside them; ${would}${orphanNote}`);
      this.warnedAt = 0;
    }
    this.jobKey = key;
    const agents = res.agentCores ? Object.values(res.agentCores).reduce((a, b) => a + b, 0) : 0;
    if (res.agentCores && res.windowMs && agents >= s.warnCores && now - this.warnedAt >= s.warnEveryMs) {
      this.warnedAt = now;
      const top = Object.entries(res.agentCores)
        .filter(([, c]) => c >= 0.05)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([sess, c]) => `${sess} ${c.toFixed(1)}`)
        .join(', ');
      const rest = Math.max(0, (res.machineCores ?? 0) - (res.jobCores ?? 0) - agents);
      this.d.log(
        `ci first: over the last ${Math.round(res.windowMs / 1000)} s the machine used ${(res.machineCores ?? 0).toFixed(1)} of ${os.availableParallelism()} cores: the CI job(s) on ${sides} ${(res.jobCores ?? 0).toFixed(1)}, FF Factory's agents ${agents.toFixed(1)} (${top}), the rest ${rest.toFixed(1)}; ${would}${orphanNote}`,
      );
    }
    return res;
  }
}
