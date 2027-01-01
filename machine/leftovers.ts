// What a worker leaves running after it stops (w1196, w1197). On 2026-10-13 biscuit ran its fans at 100% around the clock:
// two headless game players that workers had started were still up 27 h and 34 h after those workers stopped and their
// requests (w1072, w1025) closed, about 6 cores between them, with 17 Xvfb displays of earlier workers beside them.
// Nothing reaped them: the Unity slots listed them as "game players (not counted)", the batch reaper (unityReaper.ts)
// looks only at Unity, and the agent host's end (hostWatch.ts) takes only its own tree, which a detached player, an
// Xvfb started with setsid or anything reparented to init has left. Ben (w1197): "please update the fff harness to
// ensure everything is properly cleaned up so we arent wasting system resources on our machines after work is done".
//
// Who started a process: every process a worker starts inherits its environment, FF_SESSION_ID and FF_MACHINE_ID
// included (server/agents.ts), wherever it went since: a new session or process group, a detached launch, a parent that
// exited. So that is the owner, read from the process itself (Linux /proc/<pid>/environ, a Mac's `ps -E`, Windows the
// process's own environment block), not from its parent or its process group, which a detached player has left, and not
// from a job object, which only a native helper holding a handle across daemon restarts could keep. A game player started
// through the player slots (players/slotK-P) also names its session in its lease (player_slots.py, w1196); a program run
// from a worker's temp folder (<install>/tmp/ffa-<session>/...) names it in its path. On Windows a Git Bash program a
// worker's shell started (tail, sleep, a script's bash) shows no environment to the reader (measured on beast, w1575:
// the shell itself does, its msys children do not), so there one that names a single worker's temp folder among its
// arguments, in Windows or Git Bash form (`tail -f /f/ffw/tmp/ffa-<session>/run.log`), is that worker's, and ends only
// once its starter is gone too: 16 such tails held stopped workers' folders on LothDesktop for up to four days.
// A Unity AssetImportWorker whose editor is gone is an orphan like a slot-less player (two of slot2's ran a day on
// LothDesktop after its editor stopped, w1575); one under a running editor is spared with that editor's tree.
//
// When its owner is gone (the session's agent process is not running here), the daemon ends what it left, a grace after:
//   - DONE_GRACE_MS after the process stopped when no request waits for the session (its work is over);
//   - STOPPED_GRACE_MS after, when a request still waits for it (CI, a person, a pause): it comes back to its files, not
//     to a process left running unattended;
//   - and never before its pending wake_me check-in is due plus WAKE_GRACE_MS: a worker that set one is coming back to
//     look at a job (a soak run, a long test) and says so.
// A game player under a player slot that names no session (no environment, no lease) and whose starter is gone, whose
// slot nobody else holds and whose sandbox has no live worker, is an orphan: it ends ORPHAN_GRACE_MS after it was first
// seen so.
//
// Never touched: a program a worker started for a person with `ff-leftovers launch` and what it starts (FF_FOR_PERSON in its
// environment and no FF_SESSION_ID: a launcher Ben used was ended on his m5, w4046/w4047); what serves a timed run the
// daemon still runs (FF_TIMED_RUN in its environment: the run's bench_queue.py helper, its legs' players; w4588), whoever
// asked for the run; anything while its worker's
// process runs (between turns too); an interactive Unity editor, and what it
// started (the sandbox pool stops idle editors; a person's editor is never ours); a process that names the machine's main
// clone or the daemon's own folder (the agent hosts, which hostWatch.ts owns; not a worker's own `unity-slot`, w2410); a
// process carrying another machine's id or a session this machine never ran (the portal's own orchestrators where a daemon shares its host),
// or another daemon's worker install folder in FF_WORKER_ROOT (a second FF Factory's daemon on the same computer has the
// same machine id: on BEAST, 2026-11-08, this sweep ended Ben's Light Tree workers' claude four times in 8 min, w3714); a shared build server
// (VBCSCompiler, MSBuild nodes, bee) while it still uses CPU, since another worker's build may be using it; anything
// before the portal's welcome since the daemon started (until then who is live or waited for is not known). Every end is
// logged with what, why and whose, and told to the portal.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLAYER_CACHE_ENTRY } from './playerCache.ts';
import { run } from '../server/proc.ts';
import { factsProblem, finishedRows, finishedSession, judgePath, judgeWithGit, planFolders, renderFolders, runningIn, StepWatch, type CleanupFacts, type FolderRow, type PlanClock, type SlotContext } from '../server/cleanupFolders.ts';
import { procPlaces, type ProcPlace } from '../server/procPlaces.ts';
import { isAlive } from '../server/proc.ts';
import { freeableBytes, norm, within, type Freeable } from '../server/cleanup.ts';
import { apfsPrivateBytes } from '../server/apfsPrivate.ts';
import { runnerWorkRoute } from '../server/installLeftovers.ts';
import { OWN_LEFTOVER_DEFAULTS } from '../server/ownLeftovers.ts';
import { publishedFile, readPublished } from '../server/published.ts';
import { parsePsJson } from '../server/watchdog.ts';
import { driveLabel, inNeverGames, installDrive, onInstallDrive } from '../server/rootFence.ts';
import type { BusyJob } from '../shared/types.ts';
import type { Proc, UnityPlatform } from './unity.ts';
import { mountsIn, unmountOwnFuse, type Mount } from '../server/deadMounts.ts';
import { above, CI_RUNNER_CMD, DAEMON_CMD, hostWatchTestKind, isAgentNodeCmd, testAgentHostOwner, treesOf, withoutDaemonNode, cgroupOf, withOwner, type CiMarks, type NodeOrphanMode } from './nodeOrphans.ts';
import {
  formatOpenConsoleProbe,
  inspectOpenConsoleHandles,
  isOpenConsoleEmbedding,
  isProvenOrphanedOpenConsole,
  openConsoleCandidates,
  OpenConsoleTracker,
  type OpenConsoleMode,
  type OpenConsoleProbeResult,
} from './openConsoleOrphans.ts';
import { daemonTempDir } from './daemonTemp.ts';
import { gamePlayers, isUnityBinary, slotsDir, splitArgs, unityProcesses } from './unitySlots.ts';
import { inspectProcs, type ProcFacts } from './unityReaper.ts';
import { askDaemon, orDaemon, procsMailbox, type ProcsAsk, type ProcsWho } from './procsBroker.ts';
import { ShellGroupTracker, readShellGroups, shellGroupsDir, withShellGroups, type KnownSessionHost, type ShellGroup } from './shellGroups.ts';
import { isLink } from '../server/fsLink.ts';
import { removeLinksInTree } from '../server/renameAway.ts';
import { isMainModule } from './isMain.ts';

const MIN = 60_000;

/**
 * The limits. Where each comes from:
 * - CLOSED_GRACE_MS (w11174): a guess: how long a worker must have been closed before nodePass ends its programs. It is
 *   long because CPU time does not show an upload or a remote wait.
 * - LOOK_GAP_MS (w11174): looks are a minute apart, a slow one a few; a longer gap is a computer that slept.
 * - DONE_GRACE_MS: a guess with a margin. The portal stops a worker whose requests are all closed at once (Agents.reapIdle,
 *   every 5 min); nothing comes back for what it left. Two looks a minute apart fit inside it.
 * - STOPPED_GRACE_MS: sourced. The session sweep empties a stopped worker's temp folder after the same 10 min
 *   (server/sessionSweep.ts graceMin): a resume within it finds both, after it neither.
 * - WAKE_GRACE_MS: a guess. A check-in that came due resumes the worker within a minute or two (server/wake.ts fires at its
 *   time; a held Claude pool queues it); 10 min more covers a slow start. Once resumed the worker is live again.
 * - ORPHAN_GRACE_MS: a guess, as STOPPED_GRACE_MS: an orphan has no owner to come back for it.
 * - LOOKS: a process ends only once two looks (a minute apart) have seen it, so one odd listing never ends it.
 * - SERVER_IDLE_CPU_MS: as unityReaper.ts did with its 2 s CPU_ADVANCE_MS (now CPU_BUSY_SHARE): a compiler server serving a build uses seconds of CPU a minute.
 * - BUSY_CPU_MS: as SERVER_IDLE_CPU_MS (w4589): a worker's own job using 2 s of CPU a minute (3% of a core) is at work; a hung
 *   one, or a wait loop that only sleeps, uses a few ms. A scenario batch's player or a build uses tens of seconds a minute.
 * - BUSY_HOLD_MS: a guess (w4589): a job stays at work this long after its last busy look, so one low reading ends nothing
 *   (Linux `ps time=` counts whole seconds, so a job's CPU between two looks reads a second off; GitHub's Linux runner
 *   read a spinning fixture as 0 s at some looks). A hung job is never busy, so this keeps none.
 * - TERM_WAIT_MS: a guess: a player or an Xvfb ends within a second of SIGTERM; what still runs 5 s later is killed.
 * - STUCK_RETRY_MS: a guess (w1983): a process SIGKILL did not end (taskkill /F failed: LothDesktop's gh pid 24280 of worker
 *   5322f111 was "ended" again every minute from 04:44Z on 2026-10-24) is tried once an hour, not at every look.
 */
export const LEFTOVER = {
  DONE_GRACE_MS: 2 * MIN,
  CLOSED_GRACE_MS: 20 * MIN,
  /** w11355: minimum age before an unowned pre-#2645 hostWatch.test.ts stand-in process (parent gone) is eligible. */
  UNOWNED_TEST_AGE_MS: 4 * 60 * MIN,
  LOOK_GAP_MS: 5 * MIN,
  STOPPED_GRACE_MS: 10 * MIN,
  WAKE_GRACE_MS: 10 * MIN,
  ORPHAN_GRACE_MS: 10 * MIN,
  LOOKS: 2,
  SERVER_IDLE_CPU_MS: 2_000,
  BUSY_CPU_MS: 2_000,
  BUSY_HOLD_MS: 5 * MIN,
  TERM_WAIT_MS: 5_000,
  STUCK_RETRY_MS: 60 * MIN,
  LOOK_EVERY_MS: MIN,
  /** w11355: how often nodePass logs a one-line heartbeat summary so silence does not hide whether the check ran. */
  NODE_SUMMARY_EVERY_MS: 60 * MIN,
  /**
   * w6737: on how many looks in a row a game must be no worker's before it counts as a person's (machine/personPlay.ts).
   * One look is not enough: a dying game (Windows shows an exiting process's name with no command line) and the first
   * look after a daemon start (nothing remembered yet) cannot be told from a person's. A real game runs for minutes; the
   * second look, a minute on, still sees it.
   */
  PERSON_LOOKS: 2,
  /** w6737: the same for a game whose program path cannot be read (no command line): a person's only if it stays so this long. */
  PERSON_PATHLESS_LOOKS: 3,
} as const;

/** What a process is, for what may end it. */
export type LeftoverKind = 'player' | 'display' | 'unity-batch' | 'unity-worker' | 'editor' | 'server' | 'process';

/** The FF Factory variables of a process's environment that say who started it. */
/** w8946: daemon ownership scope in worker environments ('hub' for parent, '<project>' for child daemons). */
export const DAEMON_SCOPE_ENV = 'FF_DAEMON_SCOPE';

export interface ProcEnv {
  session?: string;
  sandbox?: string;
  machine?: string;
  /** FF_WORKER_ROOT: the worker install folder of the daemon whose worker started it (w3714). */
  root?: string;
  /** FF_DAEMON_SCOPE: which daemon on a shared root spawned this worker ('hub' or project id, w8946). */
  scope?: string;
  /** FF_FOR_PERSON: the session that started it for a person with `ff-leftovers launch` (w4047); never a leftover. */
  person?: string;
  /**
   * FF_TIMED_RUN: the daemon's timed run it serves (w4588): the run's bench_queue.py helper (and the conhost Windows gives
   * it) and its legs' players. The daemon owns them, not the worker that asked for the run, so they are kept while the run
   * is live (queued, waiting for its ticket or running), whatever became of that worker or its request.
   */
  run?: string;
  /** FF_DAEMON_GIT: a git a daemon started itself, and that daemon's install folder (w11147, server/gitTree.ts). Read only when asked (`readEnvs` git). */
  git?: string;
  /** FF_UNITY_MCP: the Unity MCP server an agent's claude runs, and its uvx and python (w5766, machine/unityMcp.ts). */
  mcp?: string;
  /**
   * w6217: GITHUB_ACTIONS or RUNNER_TRACKING_ID is set: a CI runner's or a CI job's process, whatever FF variables it also
   * carries (a runner started from a worker's shell inherits its FF_SESSION_ID). Read only when asked (`readEnvs` ci).
   */
  ci?: boolean;
  /** w11174: FF_TEST_OWNER as it stands: whose test run it is part of (machine/nodeOrphans.ts testOwner). */
  owner?: string;
  /** w11174: how `session` was found when its own FF_SESSION_ID did not say it; only in a read with `owner`. */
  by?: 'test' | 'scope';
  /** w11174: the session its agent scope names (Linux), when it is another than `session`. */
  inScope?: string;
}

/** w4047: a program a worker started for a person (`ff-leftovers launch`): the marker, and no session of its own. */
export const forPerson = (e: ProcEnv | undefined): boolean => !!e?.person && !e.session;

/** One lease file of a player slot (scripts/nightly/player_slots.py `_lease`), with the slot it is in. */
export interface PlayerLease {
  /** The slot's folder name: "slot1-1", "slotnightly-0", "slot3". */
  slot: string;
  pid?: number;
  host?: string;
  /** The worker session that took it (FF_SESSION_ID; player_slots.py since w1196). */
  session?: string;
  /** The folder it was taken from (a sandbox's path) or its label. */
  sandbox?: string;
  /** Seconds since the epoch, as player_slots.py writes it. */
  time?: number;
}

export interface LeftoverDeps {
  platform: UnityPlatform;
  /** This machine's id (FF_MACHINE_ID of its workers' processes). */
  machineId: string;
  /**
   * w3714: this daemon's worker install folder (FF_WORKER_ROOT of its workers' processes). A second FF Factory's daemon on
   * the same computer has the same machine id and another root: its workers' processes are never this one's.
   */
  root?: string;
  /** w8946: this daemon's ownership scope ('hub' for parent, project id for child) so shared-root daemons never reap each other. */
  scope?: string;
  /** w8946: sessions owned by a sibling/parent daemon on a shared root to spare even when env-less (path/arg match). */
  sparedSessions?: () => ReadonlySet<string>;
  procs(): Promise<Proc[]>;
  /** FF_SESSION_ID, FF_SANDBOX_ID and FF_MACHINE_ID of the given processes, where the machine lets them be read. */
  envOf(pids: number[]): Promise<Map<number, ProcEnv>>;
  inspect(pids: number[]): Promise<ProcFacts[]>;
  /** w5401: macOS worker shells' records (machine/shellGroups.ts), for processes whose environment shows no session. */
  shellGroups?(): ShellGroup[] | Promise<ShellGroup[]>;
  /**
   * w9136: live known agent hosts on this daemon, for verifying that a shell-group record's leader descends
   * from its session's own agent host before it is trusted.
   */
  shellHosts?(): KnownSessionHost[] | Promise<KnownSessionHost[]>;
  /** w9136: shared tracker of verified shell-group leaders (defaults to a per-reaper tracker when `shellHosts` is set). */
  shellGroupTracker?: ShellGroupTracker;
  /** The session's agent process runs here (the daemon's entry, or its agent host still up). */
  sessionLive(id: string): boolean;
  /** w11820: runs `f`, one synchronous step, after what `sessionLive` and `strangerAt` (of `sandboxes`) ask the disk was read off the event loop. */
  judged?<T>(sandboxes: string[], f: () => T): Promise<T>;
  /** A session this machine runs or ran (the daemon's entries, the portal's list in its welcome). */
  sessionKnown(id: string): boolean;
  /**
   * w11545: why the stopped session `id` is not this portal's to judge (server/knownWorker.ts), or undefined. The daemon may have run it
   * itself: its worker may have moved to a project's own portal, where its request is still open, so what it left running stays.
   */
  stranger?(id: string): string | undefined;
  /** w11563: the same for a program that names no session, by the sandbox it was started from, where that is recorded. */
  strangerAt?(sandbox: string | undefined): string | undefined;
  /** A request still waits for the session (the portal's `resumable`, w1097). */
  resumable(id: string): boolean;
  /**
   * w4588: the open requests the session was on that are now with another worker (a w2046 room move, a resume elsewhere):
   * server/resumable.ts ownersOf's requests with `with` false. Such a request still waits for what the old worker left
   * that serves it, so its leftovers get the grace of a waited-for worker, not the 2 min of one whose work is over.
   */
  movedRequests?(id: string): string[];
  /** w4588: the daemon's timed run `id` is live here (queued or current, machine/timedRunner.ts active()). */
  timedRunLive?(id: string): boolean;
  /** When the session's pending wake_me check-in comes due (ms), as the portal last said. */
  wakeAt(id: string): number | undefined;
  /** w3715: the session holds a granted bench ticket of its own (a harness ticket is not its own). */
  holdsTicket?(session: string): boolean;
  /** When the session's current agent host started (ms, its host.json), for a wait loop an earlier one left (w3673). */
  hostSince?(id: string): number | undefined;
  /** The sandboxes with a live worker. */
  liveSandboxes(): Set<string>;
  /**
   * w2443: why this machine's pause ends everything FF Factory started here now (its deadline passed, machine/pauseStop.ts),
   * or undefined. While set, a worker's process running keeps nothing, an orphan has no grace and a build server no idle wait.
   */
  pauseEnds?(): string | undefined;
  /** The portal's welcome came since the daemon started. */
  ready(): boolean;
  /** The player slot roots (server/ownLeftovers.ts playerSlotRoots). */
  slotRoots(): string[] | Promise<string[]>;
  /** The workers' temp root, <install>/tmp. */
  tempRoot(): string | undefined;
  /** Medium agents' own temp root (w5862, machine/mediumFolders.ts), once daemon.json `mediumAgentFolders` is "on". */
  mediumTempRoot?(): string | undefined;
  leases(): PlayerLease[] | Promise<PlayerLease[]>;
  /** A process that names one of these is never touched: the main clone, the daemon's own folder. */
  protectedPaths(): string[];
  /** The sandboxes, for a killed batch Unity's stale Temp/UnityLockfile. */
  places(): { id: string; path: string }[];
  /** Never touched: the daemon and its parents. */
  self(): number[];
  host: string;
  /** Why the signal could not be sent, when the platform says (taskkill's own words); nothing when sent or already gone. */
  /** w5973: may answer later (Windows' taskkill, off the daemon's loop); awaited. */
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): string | void | Promise<string | void>;
  exists(p: string): boolean;
  remove(p: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  /** Something the orchestrators should hear: what was ended, why and whose. */
  onEvent(text: string): void;
  /** After an end: the Unity slots look again (a killed batch build frees one). */
  afterKill?(): Promise<unknown>;
  /**
   * w1894: a person's game is looked for here (machines.personPlay): a slot player with no lease and no worker in its
   * environment is then a person's (a game started by hand from a slot folder), not an orphan to end. Absent: off.
   */
  personPlay?(): boolean;
  /** w11174: what to do with a stopped worker's process spared only for the daemon's node it runs (machine/nodeOrphans.ts). Absent: off. */
  nodeOrphans?(): NodeOrphanMode;
  /** w11174: which of these a CI runner or job started, and which cannot be read. Absent: none can be read, so all are kept. */
  ciMarks?(pids: number[]): Promise<CiMarks>;
  /** w11174: envOf that throws when the read fails and fills `unread`; mode end rests on what it does not find. Absent: envOf. */
  strictEnvOf?(pids: number[], unread: Set<number>): Promise<Map<number, ProcEnv>>;
  /** w11174: a process listing taken now, never a shared or kept one, just before ending. Absent: procs. */
  freshProcs?(): Promise<Proc[]>;
  /** w11174: the daemon's own FF_SESSION_ID (started from a worker's shell): its helpers inherit it, so it attributes nothing. */
  ownSession?(): string | undefined;
  /**
   * w11174: why worker `id`'s work may still go on (a request, a check-in, a queued message, a standing agent, no link to
   * the portal), or undefined once it is closed for good. nodePass ends nothing of a worker that is only stopped, and
   * without this nothing at all.
   */
  notClosed?(id: string): string | undefined;
  /** w11174: for tests; default LEFTOVER.CLOSED_GRACE_MS. */
  closedGraceMs?: number;
  /** w11355: for tests; default LEFTOVER.UNOWNED_TEST_AGE_MS. */
  unownedTestAgeMs?: number;
  /** w11317: inspect Windows `OpenConsole.exe -Embedding` candidates for visible windows and ConDrv handles. */
  inspectOpenConsole?(pids: number[], opts?: { tempDir?: string }): Promise<Map<number, OpenConsoleProbeResult>>;
  /** w11317: whether the OpenConsole pass is 'off', 'log' (log-only dry run, default), or 'end'. */
  openConsoleMode?(): OpenConsoleMode;
  /** w11484: the Windows Terminal windows a CI runner left open (machine/terminalWindows.ts). */
  terminalWindows?: { look(names: string[]): Promise<void> };
  /** w11317: for tests; override open-console idle/age thresholds. */
  openConsoleOpts?: { minAgeMs?: number; minIdleSpanMs?: number; maxPerPass?: number };
}

// ---------------------------------------------------------------- the pure decisions

/** init, a user's systemd, launchd: what orphans are reparented to, never a tree to spare. */
const INIT = /^\S*(\/|^)(systemd|init|launchd)(\s|$)/;
const DISPLAY = /^(xvfb|xvnc|xephyr|xdummy|x11vnc|xvfb-run|openbox|fluxbox|icewm|twm|xfwm4|metacity|matchbox-window-manager)$/i;
const SERVER = /VBCSCompiler|MSBuild(\.dll|\.exe)?["']?\s.*node(mode|reuse)|dotnet[^\n]*build-server|bee_backend/i;

const posix = (p: string) => p.replace(/\\/g, '/');
/**
 * w2410: a worker's own `unity-slot` command (the shim runs `node <daemon folder>/machine/unitySlots.ts run ...`, so its
 * command line names the daemon's folder) is no part of the daemon: it is judged as the worker's like any other process,
 * not spared with the agent hosts. On BEAST, 2026-10-27, worker d2d9c644's `unity-slot run` waited for a bench ticket
 * (t00002471) from 12:23 UTC, holding a Unity slot meanwhile (a run takes its slot before its ticket), and outlived its
 * worker by hours: the reaper ended only the bash and sh around it, at 14:03 UTC.
 */
const WORKER_CLI = /\/machine\/unitySlots\.ts(?=$|[\s"'])/i;
const key = (p: string, platform: UnityPlatform) => (platform === 'win32' ? posix(p).replace(/\/+$/, '').toLowerCase() : p.replace(/\/+$/, ''));

/** A path as a whole word of a command line: not a longer path that starts with it (~/FinalFactory-sandboxes for ~/FinalFactory). */
const names = (k: string) => new RegExp(`${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s/"'])`);

/** The program of a command line (Windows: its image name). */
export function programOf(p: Pick<Proc, 'cmd' | 'name'>, platform: UnityPlatform): string {
  if (platform === 'win32' && p.name) return p.name.replace(/\.exe$/i, '');
  const first = platform === 'win32' ? (splitArgs(p.cmd)[0] ?? '') : (p.cmd.trim().split(/\s+/)[0] ?? '');
  return path.posix.basename(posix(first)).replace(/\.exe$/i, '');
}

/** What a process is. `topBatch`: the pids of top-level batch-mode Unity processes (unitySlots.ts unityProcesses). */
export function kindOf(p: Proc, platform: UnityPlatform, topBatch: Set<number>): LeftoverKind {
  if (gamePlayers([p], platform).length) return 'player';
  if (isUnityBinary(p, platform)) return topBatch.has(p.pid) ? 'unity-batch' : 'editor';
  if (DISPLAY.test(programOf(p, platform))) return 'display';
  if (SERVER.test(p.cmd)) return 'server';
  return 'process';
}

/** The player slot (its folder name) a player runs from, or undefined when it is not under one of `roots`. */
export function slotOf(cmd: string, roots: string[], platform: UnityPlatform): string | undefined {
  const c = key(platform === 'win32' ? (splitArgs(cmd)[0] ?? cmd) : cmd, platform);
  for (const r of roots) {
    const k = key(r, platform) + '/';
    const at = c.indexOf(k);
    if (at < 0 || (at > 0 && !/["'\s]/.test(c[at - 1]))) continue;
    const slot = c.slice(at + k.length).split('/')[0];
    if (/^slot[\w-]*$/i.test(slot)) return slot;
  }
  return undefined;
}

/** The session whose temp folder (<tempRoot>/ffa-<session>/) a command line's program runs from. */
export function tempSessionOf(cmd: string, tempRoot: string | undefined, platform: UnityPlatform): string | undefined {
  if (!tempRoot) return undefined;
  const prog = key(platform === 'win32' ? (splitArgs(cmd)[0] ?? '') : (cmd.trim().split(/\s+/)[0] ?? ''), platform);
  const k = key(tempRoot, platform) + '/ffa-';
  if (!prog.startsWith(k)) return undefined;
  return /^([\w-]+)\//.exec(prog.slice(k.length))?.[1];
}

/**
 * The session whose temp folder a Windows command line names among its arguments (`<tempRoot>/ffa-<session>/...`, or Git
 * Bash's `/f/ffw/tmp/ffa-<session>/...`), when it names exactly one; undefined elsewhere. For the Git Bash programs whose
 * environment Windows does not show (the module header, w1575).
 */
export function tempSessionInArgs(cmd: string, tempRoot: string | undefined, platform: UnityPlatform): string | undefined {
  if (!tempRoot || platform !== 'win32') return undefined;
  const k = key(tempRoot, platform);
  const drive = /^([a-z]):\//.exec(k);
  const forms = [k, ...(drive ? [`/${drive[1]}/${k.slice(3)}`, `/cygdrive/${drive[1]}/${k.slice(3)}`] : [])];
  const c = posix(cmd).toLowerCase();
  const found = new Set<string>();
  for (const f of forms) {
    const esc = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const m of c.matchAll(new RegExp(`(?:^|[\\s"'=:])${esc}/ffa-([\\w-]+)(?=[/\\s"']|$)`, 'g'))) found.add(m[1]!);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/** The sandbox of a player slot: "slot3-1" -> "slot3" (the sandbox-pairs layout, w576); a pool slot has none. */
export const slotSandbox = (slot: string | undefined) => /^(slot\d+)-[01]$/i.exec(slot ?? '')?.[1];

/** The sandbox id of a lease's folder: <root>/sandboxes/<id>/... -> id. */
/**
 * The game players no worker started (w1894, machine/personPlay.ts): not one of the look's candidates (a worker's by its
 * environment, lease, temp folder or arguments, or any slot player), no FF_SESSION_ID in its environment (a worker of
 * another machine's), not the daemon, and no sandbox or worker temp folder in its command line (an agent's build, a
 * sandbox editor's Build And Run, whose environment is the editor's). What is left is a person's game: Steam's launch, or
 * one started by hand.
 *
 * w2994 (LothDesktop, 2026-11-03 19:37Z): pid 37072, the client peer of an ffnightly lab pair run from
 * V:/ffw/players/slot1-1/player/finalfactory.exe, counted as lothsahn playing: lab.py's local-win launch leaves the slot
 * lease on ffnightly's own pid (player_slots.py _lease: holder_pid or os.getpid()), so the lease named no game pid, the
 * game's own environment was not read, and a lease-less slot player was then taken for a person's. The yield made every
 * lab player quit. So two more signals, on every OS: a game under a player slot root is never a person's (slotOf: the
 * exe's path, which the command line names on Windows, macOS and Linux alike), and neither is one with a worker in its
 * ancestry: a parent, grandparent ... with FF_SESSION_ID in its environment, or the holder pid of a lease on this host
 * (ffnightly.py, lab.py, a worker's shell). The walk stops at init/systemd/launchd and the daemon's own parents (what
 * orphans are reparented to), and trusts a link only when the parent started before the child (`born`, where known: a
 * dead parent's pid reused on Windows names an unrelated process).
 */
export function personGames(procs: Proc[], cands: { p: Proc }[], env: Map<number, ProcEnv>, o: { platform: UnityPlatform; self: Set<number>; places: string[]; tempRoot?: string; slotRoots?: string[]; leasePids?: Set<number>; born?: Map<number, number>; known?: Set<number> }): number[] {
  const taken = new Set(cands.map((c) => c.p.pid));
  const folders = [...o.places, ...(o.tempRoot ? [o.tempRoot] : [])].filter(Boolean).map((f) => names(key(f, o.platform)));
  return gamePlayers(procs, o.platform)
    .filter((p) => p.pid > 0 && !taken.has(p.pid) && !o.self.has(p.pid) && !env.get(p.pid)?.session)
    // w6737: a game listed with no readable path (an exiting one on Windows) that a lease on this host names by its own pid
    // (the players broker's and player_slots.py launch's leases do), or that an earlier look knew as a worker's, is never a
    // person's. Only then: a game whose path reads is judged by it, so a lease left behind by a dead player, or a remembered
    // pid that Windows gave to a person's game, never hides that game (w6745's review).
    .filter((p) => !pathlessGame(p, o.platform) || (!o.leasePids?.has(p.pid) && !o.known?.has(p.pid)))
    .filter((p) => {
      const c = o.platform === 'win32' ? posix(p.cmd).toLowerCase() : p.cmd;
      return !folders.some((re) => re.test(c));
    })
    .filter((p) => !slotOf(p.cmd, o.slotRoots ?? [], o.platform))
    .filter((p) => !workerAncestor(p, procs, env, { platform: o.platform, self: o.self, leasePids: o.leasePids, born: o.born }))
    .map((p) => p.pid);
}

/**
 * w6737: a game whose program path the listing does not show: Windows' Win32_Process gives an exiting process (and one it
 * may not read) its name and no command line, so neither its slot folder nor its lease can be matched by path.
 */
export function pathlessGame(p: Proc, platform: UnityPlatform): boolean {
  const prog = platform === 'win32' ? (splitArgs(p.cmd)[0] ?? '') : (p.cmd.trim().split(/\s+/)[0] ?? '');
  return !/[\\/]/.test(prog);
}

/**
 * w6737: the person's games of this look, from its candidates (`raw`, personGames) and how many looks in a row each was one
 * before (`looks`): a game counts once it has been one on LEFTOVER.PERSON_LOOKS looks in a row (PERSON_PATHLESS_LOOKS for
 * one with no readable path). Answers the counts to keep for the next look; a game missing from a look starts again at one.
 */
export function confirmPersons(raw: number[], looks: Map<number, number>, pathless: Set<number>): { persons: number[]; looks: Map<number, number> } {
  const next = new Map<number, number>();
  for (const pid of raw) next.set(pid, (looks.get(pid) ?? 0) + 1);
  const persons = raw.filter((pid) => next.get(pid)! >= (pathless.has(pid) ? LEFTOVER.PERSON_PATHLESS_LOOKS : LEFTOVER.PERSON_LOOKS));
  return { persons, looks: next };
}

/** w2994: the first ancestor of `p` a worker runs (FF_SESSION_ID in its environment, or a local lease's holder pid), or undefined. */
export function workerAncestor(p: Proc, procs: Proc[], env: Map<number, ProcEnv>, o: { platform: UnityPlatform; self: Set<number>; leasePids?: Set<number>; born?: Map<number, number> }): number | undefined {
  const byPid = new Map(procs.map((x) => [x.pid, x]));
  const seen = new Set<number>([p.pid]);
  let child = p;
  for (let i = 0; i < 64; i++) {
    const parent = byPid.get(child.ppid);
    if (!parent || parent.pid <= 0 || seen.has(parent.pid) || o.self.has(parent.pid)) return undefined;
    if (o.platform !== 'win32' && (parent.pid <= 1 || INIT.test(parent.cmd))) return undefined;
    const cb = o.born?.get(child.pid);
    const pb = o.born?.get(parent.pid);
    if (cb !== undefined && pb !== undefined && pb > cb + 1_000) return undefined;
    if (env.get(parent.pid)?.session || o.leasePids?.has(parent.pid)) return parent.pid;
    seen.add(parent.pid);
    child = parent;
  }
  return undefined;
}

export const leaseSandbox = (folder: string | undefined) => /[/\\]sandboxes[/\\]([^/\\]+)/.exec(folder ?? '')?.[1];

/** Whether a lease still holds its slot (player_slots.py Pool._live): a remote holder only by its age. */
export function leaseHeld(l: PlayerLease, o: { host: string; now: number; alive: (pid: number) => boolean; maxAgeHours?: number }): boolean {
  const t = Number(l.time) * 1000;
  if (!Number.isFinite(t) || o.now - t > (o.maxAgeHours ?? 12) * 60 * MIN) return false;
  if (String(l.host ?? '').toLowerCase() !== o.host.toLowerCase()) return true;
  return o.alive(Number(l.pid));
}

export interface SessionFacts {
  live: boolean;
  resumable: boolean;
  /** w4588: open requests of its that moved to another worker (LeftoverDeps.movedRequests). */
  moved?: string[];
  wakeAt?: number;
  /** w3715: it holds a granted bench ticket of its own (not an editor boot's or a timed run's). */
  holdsTicket?: boolean;
  /** w4589: it or what it runs is one of its worker's own jobs still at work ("2 process(es), 41 s of CPU a minute: python3"). */
  busy?: string;
  /** When this daemon first saw the session not live (its first sight of it, when it never saw it live). */
  stoppedSince: number;
  now: number;
}

const mins = (ms: number) => `${Math.max(0, Math.round(ms / MIN))} min`;
const ago = (ms: number) => (ms >= 2 * 60 * MIN ? `${(ms / (60 * MIN)).toFixed(1)} h` : mins(ms));
const clock = (t: number) => new Date(t).toISOString().slice(11, 16) + ' UTC';

/**
 * Whether what a session left may end now: `until` is when it may, while it is kept. The worker's process running keeps
 * everything; a stopped one's leftovers end a grace after it stopped, and never before its pending check-in plus a grace.
 */
export function sessionVerdict(s: SessionFacts): { end: boolean; until?: number; why: string } {
  if (s.live) return { end: false, why: 'its worker is running' };
  // w3715: a stopped worker's detached bench script holds the machine's one bench lock for as long as we keep it; its
  // far check-in or waiting request is no reason to make every other worker wait, so neither grace applies.
  const holds = s.holdsTicket === true;
  // w4588: a request that moved on to another worker still waits (lothdesktop, 2026-11-17: w4554 moved to biscuit at
  // 15:41:31Z and the sweep said "no request waits for it" of worker 974429a3 at 15:42:26Z).
  const moved = !s.resumable && s.moved?.length ? s.moved : undefined;
  const waited = s.resumable || !!moved;
  const waits = moved ? `its request ${moved.join(', ')} moved to another worker and still waits` : 'a request still waits for it';
  const grace = holds ? LEFTOVER.DONE_GRACE_MS : waited ? LEFTOVER.STOPPED_GRACE_MS : LEFTOVER.DONE_GRACE_MS;
  const after = s.stoppedSince + grace;
  const wake = s.wakeAt !== undefined && !holds ? s.wakeAt + LEFTOVER.WAKE_GRACE_MS : 0;
  const until = Math.max(after, wake);
  const state = `its worker stopped ${ago(s.now - s.stoppedSince)} ago`;
  // w4589: a job of its own still at work while its request waits is the work, not a leftover (biscuit, 2026-11-17: w4568's
  // worker 202bc503 was stopped as "idle for 61 min" and the sweep then ended its scenario batches; 58 scenarios were lost).
  // A hung one uses no CPU and ends as before, and so does a busy one once no request waits for it.
  if (s.busy && waited && !holds) return { end: false, why: `${state}; ${waits}, and its own job is still at work (${s.busy}): kept while it works (w4589)` };
  if (s.now < until) {
    const why = wake > after ? `its check-in comes due at ${clock(s.wakeAt!)}` : holds ? 'it holds bench ticket(s), so its check-in does not keep them' : waited ? waits : 'its work is over';
    return { end: false, until, why: `${state}; ${why}: kept until ${clock(until)}` };
  }
  if (holds) return { end: true, why: `${state} and holds bench ticket(s), which its check-in or request does not keep` };
  return { end: true, why: `${state}${waited ? ` (${waits}, with no check-in pending)` : ' and no request waits for it'}` };
}

export interface OrphanFacts {
  /** Its starter, when that still runs: "python3 (pid 12)". */
  parent?: string;
  /** A remote run's live lease holds its slot. */
  heldBy?: string;
  /** Its slot's sandbox has a live worker. */
  sandboxLive?: string;
  firstSeen: number;
  now: number;
}

const WAIT_CHILD = /^(sleep|grep|egrep|tail|head|cat|test|\[|ls|stat|wc|find|date|timeout)$/i;

/**
 * A shell that only waits (w3673): its command line is an `until`/`while` loop that sleeps, and all it runs is what such
 * a loop runs (sleep, grep, tail ...). On lothdesktop on 2026-11-07, two Git Bash `until grep -q "^exit" $TMPDIR/build.log;
 * do sleep 30; done` loops outlived the claude whose Bash calls they were; nothing could read them any more.
 */
export function waitLoop(p: Proc, procs: Proc[], platform: UnityPlatform): boolean {
  if (!SHELL.test(programOf(p, platform)) || !/\b(until|while)\b/.test(p.cmd) || !/\bsleep\b/.test(p.cmd)) return false;
  return procs.every((c) => c.ppid !== p.pid || c.pid === p.pid || WAIT_CHILD.test(programOf(c, platform)));
}

/** A game player under a player slot that names no session: kept while anything may still own it. */
export function orphanVerdict(o: OrphanFacts): { end: boolean; until?: number; why: string } {
  if (o.parent) return { end: false, why: `no session named, but its starter ${o.parent} still runs` };
  if (o.heldBy) return { end: false, why: `no session named, but its slot is held by ${o.heldBy}` };
  if (o.sandboxLive) return { end: false, why: `no session named, and its sandbox ${o.sandboxLive} has a live worker that may own it` };
  const until = o.firstSeen + LEFTOVER.ORPHAN_GRACE_MS;
  if (o.now < until) return { end: false, until, why: `an orphan (no session, its starter gone, nobody holds its slot): ends at ${clock(until)}` };
  return { end: true, why: `an orphan: it names no session, its starter is gone and nobody holds its slot, seen so for ${ago(o.now - o.firstSeen)}` };
}

/** The parent that still owns a process (as unityReaper.ts ownerOf), or undefined when it is gone, init or reused. */
export function liveParent(p: Proc, procs: Proc[], facts: Map<number, ProcFacts>, platform: UnityPlatform): string | undefined {
  if (platform !== 'win32' && p.ppid <= 1) return undefined;
  const parent = procs.find((x) => x.pid === p.ppid);
  if (!parent) return undefined;
  if (platform !== 'win32' && /(^|\/)(systemd|init|launchd)(\s|$)/.test(parent.cmd)) return undefined;
  const born = facts.get(p.pid)?.startedAt;
  const parentBorn = facts.get(parent.pid)?.startedAt;
  if (born === undefined || parentBorn === undefined || parentBorn > born + 1_000) return undefined;
  return `${programOf(parent, platform) || 'process'} (pid ${parent.pid})`;
}

// ---------------------------------------------------------------- the reaper

/** One game player as list_sandboxes and the dashboard show it (shared/types.ts PlayerSeen). */
export interface PlayerLine {
  pid: number;
  slot?: string;
  session?: string;
  sandbox?: string;
  ageMin?: number;
  owner: 'live' | 'stopped' | 'orphan' | 'held';
  /** Minutes until it ends, while it is kept for now. */
  endsInMin?: number;
}

interface Candidate {
  p: Proc;
  kind: LeftoverKind;
  session?: string;
  sandbox?: string;
  via?: 'env' | 'lease' | 'path' | 'arg';
  slot?: string;
}

export interface Ended {
  session?: string;
  /** The ones that ended. */
  pids: number[];
  /** w1983: the ones still running after SIGKILL, or let be after SIGTERM (w11174), tried again after LEFTOVER.STUCK_RETRY_MS. */
  stuck?: number[];
  line: string;
}

export class LeftoverReaper {
  private readonly d: LeftoverDeps;
  /** When each session was first seen not live. */
  private readonly stopped = new Map<string, number>();
  /** Looks that saw a process (by pid and command line), and when it was first seen an orphan. */
  private readonly looks = new Map<string, { n: number; orphanSince?: number; cpuMs?: number }>();
  /** w1983: processes (by pid and command line) SIGKILL did not end, and when: not tried again before LEFTOVER.STUCK_RETRY_MS. */
  private readonly stuck = new Map<string, number>();
  /** w4047: the programs started for a person already logged as spared (by pid and command line). */
  private readonly forPersonSeen = new Set<string>();
  /** Programs already said to be left running for a worker this portal does not know (w11545). */
  private readonly strangersSaid = new Set<string>();
  /** w11174: what was already said of a process judged by machine/nodeOrphans.ts (pid, command line and what was said). */
  private readonly nodeOrphanSaid = new Set<string>();
  /** w11174: nodePass's own clocks, apart from the look's: when each session was first seen closed, each process's looks and CPU time, and what SIGKILL did not end. */
  private readonly nodeClosed = new Map<string, number>();
  private nodeLooks = new Map<string, { n: number; cpuMs?: number; at: number; busyAt?: number }>();
  /** When nodePass last looked: after a gap (the computer slept, its clock was set) its clocks start again. */
  private nodeLookAt?: number;
  private readonly nodeStuck = new Map<string, number>();
  /** w11174: the ones of the last look that no worker of this daemon started, and the last failure said. */
  private nodeForeign = new Set<string>();
  private nodeFailure?: string;
  /** w11355: when nodePass last logged its hourly summary line. */
  private nodeSummaryAt?: number;
  private busy?: Promise<Ended[]>;
  private lastLook = 0;
  private players: PlayerLine[] = [];
  /** w1894: the game players of the last look that no worker started (a person's: machine/personPlay.ts). */
  private persons: number[] = [];
  /** w6737: the game pids a look knew as a worker's (candidate, slot path, FF_SESSION_ID, own lease), kept while they run. */
  private agentGames = new Set<number>();
  /** w6737: how many looks in a row each game was no worker's (confirmPersons). */
  private personLooks = new Map<number, number>();
  private others = 0;
  private lastAt?: number;
  /** w4589: the CPU time of each worker's own job at the last look (by pid and command line), and the busy ones of the last look. */
  private jobCpu = new Map<string, { cpuMs: number; at: number; busyAt?: number; perMin?: number }>();
  private busyJobs: BusyJob[] = [];
  private readonly groupTracker: ShellGroupTracker;
  /** w11317: tracks idle `OpenConsole.exe -Embedding` DCOM orphans across looks on Windows. */
  private readonly openConsoleTracker = new OpenConsoleTracker();
  private openConsoleFailure?: string;
  private terminalFailure?: string;

  constructor(d: LeftoverDeps) {
    this.d = d;
    this.groupTracker = d.shellGroupTracker ?? new ShellGroupTracker();
  }

  async tick(): Promise<void> {
    if (this.d.now() - this.lastLook < LEFTOVER.LOOK_EVERY_MS) return;
    await this.look().catch((e) => this.d.log(`leftovers: look failed: ${(e as Error).message}`));
  }

  look(): Promise<Ended[]> {
    this.busy ??= this.run().finally(() => (this.busy = undefined));
    return this.busy;
  }

  /** w1894/w2994: the person's games of a look, with the start times of their ancestors (personGames, workerAncestor). */
  private async personsOf(procs: Proc[], cands: Candidate[], env: Map<number, ProcEnv>, self: Set<number>, roots: string[], leases: PlayerLease[]): Promise<number[]> {
    const d = this.d;
    const leasePids = new Set(leases.filter((l) => String(l.host ?? '').toLowerCase() === d.host.toLowerCase()).map((l) => Number(l.pid)).filter((pid) => pid > 0));
    // w6737: remember the games this look knows as a worker's, so a later look that cannot read one (it is exiting) still knows.
    const games = gamePlayers(procs, d.platform);
    const live = new Set(games.map((p) => p.pid));
    for (const pid of [...this.agentGames]) if (!live.has(pid)) this.agentGames.delete(pid);
    const taken = new Set(cands.map((c) => c.p.pid));
    // A game whose path reads is (re)judged on every look, so a pid reused by a person's game is dropped from the memory.
    for (const p of games) {
      if (pathlessGame(p, d.platform)) continue;
      if (taken.has(p.pid) || env.get(p.pid)?.session || slotOf(p.cmd, roots, d.platform)) this.agentGames.add(p.pid);
      else this.agentGames.delete(p.pid);
    }
    const o = { platform: d.platform, self, places: d.places().map((x) => x.path), tempRoot: d.tempRoot(), slotRoots: roots, leasePids, known: this.agentGames };
    const raw = await this.rawPersons(procs, cands, env, o);
    const pathless = new Set(games.filter((p) => pathlessGame(p, d.platform)).map((p) => p.pid));
    const c = confirmPersons(raw, this.personLooks, pathless);
    this.personLooks = c.looks;
    return c.persons;
  }

  private async rawPersons(procs: Proc[], cands: Candidate[], env: Map<number, ProcEnv>, o: Parameters<typeof personGames>[3]): Promise<number[]> {
    const d = this.d;
    const first = personGames(procs, cands, env, o);
    if (!first.length) return first;
    // Start times only for the few games left and their ancestors, so a reused pid is no worker's ancestor.
    const byPid = new Map(procs.map((x) => [x.pid, x]));
    const chain = new Set<number>();
    for (const pid of first) for (let x = byPid.get(pid), i = 0; x && i < 64 && !chain.has(x.pid); x = byPid.get(x.ppid), i++) chain.add(x.pid);
    const born = new Map<number, number>();
    for (const f of await d.inspect([...chain]).catch(() => [] as ProcFacts[])) if (f.startedAt !== undefined) born.set(f.pid, f.startedAt);
    return personGames(procs, cands, env, { ...o, born });
  }

  /** The game players of the last look, with their owner and age (list_sandboxes, the dashboard). */
  report(): { players: PlayerLine[]; others: number; persons: number[]; busyJobs: BusyJob[]; at?: string } {
    return { players: this.players, others: this.others, persons: this.persons, busyJobs: this.busyJobs, ...(this.lastAt ? { at: new Date(this.lastAt).toISOString() } : {}) };
  }

  /**
   * w4589: each worker's own jobs that used at least LEFTOVER.BUSY_CPU_MS of CPU a minute at a look within the last
   * LEFTOVER.BUSY_HOLD_MS (with that look's rate), and the
   * processes at work (those, and the ones of the same worker that started them: a batch script waiting on its busy player).
   * A worker's job is what it started outside its agent host's tree (detached, or left when its worker stopped: its
   * FF_SESSION_ID), or inside it through a shell (a Bash call, run_in_background); never the claude process itself or an
   * MCP server it runs, and never a timed run's, a person's, a shared build server, a display or an editor.
   */
  private async jobsOf(procs: Proc[], env: Map<number, ProcEnv>, self: Set<number>, topBatch: Set<number>, now: number): Promise<{ jobs: BusyJob[]; atWork: Map<number, string> }> {
    const d = this.d;
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const prog = (p: Proc) => programOf(p, d.platform);
    const cli = procs.filter((p) => p.pid > 0 && !self.has(p.pid) && prog(p) === 'claude');
    const unread = cli.map((p) => p.pid).filter((pid) => !env.has(pid));
    const cliEnv = unread.length ? await d.envOf(unread).catch(() => new Map<number, ProcEnv>()) : new Map<number, ProcEnv>();
    const owner = new Map<number, string>();
    for (const p of procs) {
      if (p.pid <= 0 || self.has(p.pid) || prog(p) === 'claude') continue;
      const e = env.get(p.pid);
      if (e?.run || forPerson(e)) continue;
      const kind = kindOf(p, d.platform, topBatch);
      if (kind === 'server' || kind === 'display' || kind === 'editor') continue;
      let shell = SHELL.test(prog(p));
      let host: Proc | undefined;
      const seen = new Set<number>([p.pid]);
      for (let x = byPid.get(p.ppid); x && !seen.has(x.pid); x = byPid.get(x.ppid)) {
        seen.add(x.pid);
        if (prog(x) === 'claude') {
          host = x;
          break;
        }
        if (SHELL.test(prog(x))) shell = true;
      }
      const session = host ? (shell ? (env.get(host.pid) ?? cliEnv.get(host.pid))?.session : undefined) : e?.session;
      if (session) owner.set(p.pid, session);
    }
    const next = new Map<string, { cpuMs: number; at: number; busyAt?: number; perMin?: number }>();
    const busy = new Map<number, number>();
    const facts = owner.size ? await d.inspect([...owner.keys()]).catch(() => [] as ProcFacts[]) : [];
    for (const f of facts) {
      const p = byPid.get(f.pid);
      if (!p || f.cpuMs === undefined) continue;
      const id = `${p.pid}|${p.cmd}`;
      const was = this.jobCpu.get(id);
      const entry: { cpuMs: number; at: number; busyAt?: number; perMin?: number } = { cpuMs: f.cpuMs, at: now, busyAt: was?.busyAt, perMin: was?.perMin };
      next.set(id, entry);
      if (was && now > was.at) {
        const perMin = ((f.cpuMs - was.cpuMs) * MIN) / (now - was.at);
        if (perMin >= LEFTOVER.BUSY_CPU_MS) Object.assign(entry, { busyAt: now, perMin });
      }
      if (entry.busyAt !== undefined && now - entry.busyAt < LEFTOVER.BUSY_HOLD_MS) busy.set(p.pid, entry.perMin!);
    }
    this.jobCpu = next;
    const bySession = new Map<string, number[]>();
    for (const pid of busy.keys()) {
      const s = owner.get(pid)!;
      if (!bySession.has(s)) bySession.set(s, []);
      bySession.get(s)!.push(pid);
    }
    const jobs: BusyJob[] = [];
    const atWork = new Map<number, string>();
    for (const [session, pids] of [...bySession].sort(([a], [b]) => a.localeCompare(b))) {
      pids.sort((a, b) => a - b);
      const cpuSec = Math.round(pids.reduce((n, pid) => n + busy.get(pid)!, 0) / 1000);
      const what = [...new Set(pids.map((pid) => prog(byPid.get(pid)!) || 'process'))].join(', ');
      jobs.push({ session, pids, cpuSec, what });
      const line = `${pids.length} process(es), ${cpuSec} s of CPU a minute: ${what}`;
      // The busy ones and the ones of the same worker above them, so the script that drives a busy player is not ended under it.
      for (const pid of pids) {
        const seen = new Set<number>();
        for (let x = byPid.get(pid); x && !seen.has(x.pid) && (x.pid === pid || owner.get(x.pid) === session || env.get(x.pid)?.session === session); x = byPid.get(x.ppid)) {
          seen.add(x.pid);
          atWork.set(x.pid, line);
        }
      }
    }
    return { jobs, atWork };
  }

  private async run(): Promise<Ended[]> {
    const d = this.d;
    this.lastLook = d.now();
    const procs = await d.procs();
    const self = new Set(d.self());
    const protKeys = d.protectedPaths().filter(Boolean).map((p) => key(p, d.platform));
    const prot = protKeys.map(names);
    const roots = await d.slotRoots();
    const top = unityProcesses(procs, d.platform);
    const topBatch = new Set(top.filter((u) => u.kind === 'batch').map((u) => u.pid));
    const topPids = new Set(top.map((u) => u.pid));
    // Interactive editors (and what they started) and processes that name a protected folder are spared, trees and all.
    const spared = new Set<number>();
    const spare = (pid: number) => {
      const q = [pid];
      while (q.length) {
        const x = q.pop()!;
        if (spared.has(x)) continue;
        spared.add(x);
        for (const c of procs) if (c.ppid === x && c.pid !== x) q.push(c.pid);
      }
    };
    for (const u of top) if (u.kind === 'interactive') spare(u.pid);
    // The daemon and its parents alone, never their trees (w1196, after the deploy): under systemd the daemon's parent is
    // `systemd --user`, under launchd pid 1, the very process every detached player and orphan is reparented to; sparing
    // its tree spared everything, and the deployed reaper on biscuit ended nothing. The daemon's own tree is spared by
    // the protected-path rule below (its command line names its folder).
    for (const pid of self) spared.add(pid);
    const byNode: Proc[] = [];
    const byProtNode: Proc[] = [];
    const rootKey = d.root ? key(d.root, d.platform) : undefined;
    for (const p of procs) {
      const c = d.platform === 'win32' ? posix(p.cmd).toLowerCase() : p.cmd;
      if (INIT.test(c) || WORKER_CLI.test(c)) continue;
      if (prot.some((re) => re.test(c))) {
        // w11174: named only by the daemon's node it runs, which workers run too: spared here as well, and judged by nodePass.
        if (prot.some((re) => re.test(withoutDaemonNode(c, protKeys)))) spare(p.pid);
        else {
          byNode.push(p);
          byProtNode.push(p);
        }
      } else if (d.platform === 'win32' && isAgentNodeCmd(c, rootKey)) {
        // w11355: Windows Low-integrity workers run `<root>/tools/node/node.exe` (outside protectedPaths).
        // Keep it in the ordinary sweep (which already ends normal FF_SESSION_ID processes), and also judge it in
        // nodePass so `scripts/testEnv.ts` (FF_TEST_OWNER, no FF_SESSION_ID) and pre-#2645 orphans are caught.
        byNode.push(p);
      }
    }
    const hard = new Set(spared);
    for (const p of byProtNode) spare(p.pid);
    // w5401: on a Mac an Apple program's environment reads empty; the worker shells' records name its session.
    // w9136: verify each record's leader against the full process list (including spared agent hosts) before accepting it.
    const env = await withShellGroups(
      procs.filter((p) => p.pid > 0 && !spared.has(p.pid)),
      await d.envOf(procs.map((p) => p.pid).filter((pid) => pid > 0 && !spared.has(pid))),
      (await d.shellGroups?.()) ?? [],
      (pids) => d.inspect(pids),
      d.shellHosts ? { verify: { tracker: this.groupTracker, hosts: await d.shellHosts(), allProcs: procs, now: d.now() } } : undefined,
    );
    // w4047: a program a worker started for a person (`ff-leftovers launch`) is the person's, and so is what it runs, whatever
    // its path or arguments name (an installer in the worker's temp folder): said once in the log, never ended.
    for (const p of procs) {
      const e = env.get(p.pid);
      if (!forPerson(e) || spared.has(p.pid)) continue;
      spare(p.pid);
      const id = `${p.pid}|${p.cmd}`;
      if (!this.forPersonSeen.has(id)) d.log(`leftovers: spared pid ${p.pid}, started for a person by worker ${e!.person} (ff-leftovers launch): ${p.cmd.slice(0, 160)}`);
      this.forPersonSeen.add(id);
    }
    // w4588: what serves a live timed run of the daemon's (its bench_queue.py helper and that one's conhost, its legs'
    // players) is the run's, trees and all, whoever asked for the run: on lothdesktop, 2026-11-17 15:42:26Z, this sweep
    // ended tr_6b6935944b's helper (python pid 26508, conhost 28400) as worker 974429a3's while the run waited for its
    // ticket, and the run failed. Once the run is over (or the daemon that ran it restarted) they are judged as before.
    for (const p of procs) {
      const e = env.get(p.pid);
      if (!e?.run || spared.has(p.pid) || !d.timedRunLive?.(e.run)) continue;
      spare(p.pid);
      const id = `${p.pid}|${p.cmd}`;
      if (!this.forPersonSeen.has(id)) d.log(`leftovers: spared pid ${p.pid}, serving the live timed run ${e.run}${e.session ? ` (asked for by worker ${e.session})` : ''}: ${p.cmd.slice(0, 160)}`);
      this.forPersonSeen.add(id);
    }
    const leases = await d.leases();
    const now = d.now();
    const { jobs, atWork } = await this.jobsOf(procs, env, self, topBatch, now);
    this.busyJobs = jobs;
    const personOn = !!d.personPlay?.();
    const cands: Candidate[] = [];
    for (const p of procs) {
      if (spared.has(p.pid) || p.pid <= 0) continue;
      let kind = kindOf(p, d.platform, topBatch);
      if (kind === 'editor') {
        // A top-level editor is never ours; a Unity an editor started (an AssetImportWorker) is judged as an orphan: kept
        // while its starter runs (a running editor's are spared with its tree above), ended once that is gone (w1575).
        if (topPids.has(p.pid)) continue;
        kind = 'unity-worker';
      }
      const e = env.get(p.pid);
      const slot = kind === 'player' ? slotOf(p.cmd, roots, d.platform) : undefined;
      let c: Candidate | undefined;
      if (e?.session) {
        // Ours: a process of this machine's workers, or of a session this machine runs or ran.
        // w3714: a process another daemon's worker started (another FF Factory on this computer, same machine id) is not.
        // w8946: on a shared root, only processes matching our daemon scope (or untagged legacy ones) are ours.
        const scopeOk = !e.scope || !d.scope || e.scope === d.scope;
        const ours = sameRoot(e.root, d.root, d.platform) && scopeOk && (e.machine ? e.machine.toLowerCase() === d.machineId.toLowerCase() : d.sessionKnown(e.session));
        if (!ours) continue;
        c = { p, kind, session: e.session, sandbox: e.sandbox, via: 'env', slot };
      } else {
        const lease = slot ? leases.find((l) => l.slot === slot && Number(l.pid) === p.pid && String(l.host ?? '').toLowerCase() === d.host.toLowerCase()) : undefined;
        const mediumTemp = d.mediumTempRoot?.();
        const fromPath = tempSessionOf(p.cmd, d.tempRoot(), d.platform) ?? tempSessionOf(p.cmd, mediumTemp, d.platform);
        const fromArg = fromPath || kind === 'unity-worker' ? undefined : (tempSessionInArgs(p.cmd, d.tempRoot(), d.platform) ?? tempSessionInArgs(p.cmd, mediumTemp, d.platform));
        if (lease?.session) c = { p, kind, session: lease.session, sandbox: leaseSandbox(lease.sandbox) ?? slotSandbox(slot), via: 'lease', slot };
        else if (fromPath) c = { p, kind, session: fromPath, via: 'path', slot };
        else if (fromArg) c = { p, kind, session: fromArg, via: 'arg', slot };
        else if (kind === 'unity-worker') c = { p, kind };
        // w2994: every slot player is the pool's, never a person's (personGames), so one with no lease of its own is judged
        // as an orphan whether or not a person's game is looked for (w1196: kept while its starter runs).
        else if (kind === 'player' && slot) c = { p, kind, slot, sandbox: leaseSandbox(lease?.sandbox) ?? slotSandbox(slot) };
        if (c?.session && d.sparedSessions?.().has(c.session)) c = undefined;
      }
      if (c) cands.push(c);
    }
    // The session clocks: a session not live starts (or keeps) its clock; a live one clears it.
    const sessions = new Set(cands.map((c) => c.session).filter((s): s is string => !!s));
    const judged = <T>(f: () => T, sandboxes: string[] = []): T | Promise<T> => (d.judged ? d.judged(sandboxes, f) : f());
    await judged(() => {
      for (const s of sessions) {
        if (d.sessionLive(s)) this.stopped.delete(s);
        else if (!this.stopped.has(s)) this.stopped.set(s, now);
      }
      for (const s of [...this.stopped.keys()]) if (!sessions.has(s) && d.sessionLive(s)) this.stopped.delete(s);
    });
    const facts = new Map((await d.inspect(cands.map((c) => c.p.pid).concat(cands.map((c) => c.p.ppid))).catch(() => [] as ProcFacts[])).map((f) => [f.pid, f]));
    // w4336: a process that only names a worker's temp folder (its program or an argument) is a person's when a person
    // started it: Notepad opened on a worker's log from Explorer. Sparing errs safe, so a parent of unknown age is trusted.
    if (d.platform === 'win32') {
      const byPid = new Map(procs.map((p) => [p.pid, p]));
      const parentOf = (pid: number) => {
        const c = byPid.get(pid);
        const parent = c && c.ppid !== c.pid ? byPid.get(c.ppid) : undefined;
        const b = facts.get(pid)?.startedAt;
        const pb = parent && facts.get(parent.pid)?.startedAt;
        return parent && (b === undefined || pb === undefined || pb <= b + 2_000) ? parent : undefined;
      };
      for (let i = cands.length - 1; i >= 0; i--) {
        const c = cands[i]!;
        if ((c.via !== 'path' && c.via !== 'arg') || !personStarted(c.p.pid, procs, env, parentOf)) continue;
        cands.splice(i, 1);
        const id = `${c.p.pid}|${c.p.cmd}`;
        if (!this.forPersonSeen.has(id)) d.log(`leftovers: spared pid ${c.p.pid}, started by a person (its starter is the desktop or a program launched for one), though it names worker ${c.session}'s temp folder: ${c.p.cmd.slice(0, 160)}`);
        this.forPersonSeen.add(id);
      }
    }
    const ready = d.ready();
    const liveSb = d.liveSandboxes();
    const toEnd = new Map<string, { c: Candidate; why: string }[]>();
    // A process ends only once two looks have seen it, so one odd listing never ends anything.
    const players: PlayerLine[] = [];
    let others = 0;
    const seen = new Set<string>();
    const judge = () => {
      for (const c of cands) {
        const born = facts.get(c.p.pid)?.startedAt;
        // By pid and command line: a start time read from ps's elapsed seconds moves by a second between looks.
        const id = `${c.p.pid}|${c.p.cmd}`;
        seen.add(id);
        const look = this.looks.get(id) ?? { n: 0 };
        this.looks.set(id, look);
        const age = born !== undefined ? now - born : undefined;
        let v: { end: boolean; until?: number; why: string };
        let owner: PlayerLine['owner'];
        let stranger: string | undefined;
        if (c.session) {
          v = sessionVerdict({ live: d.sessionLive(c.session), resumable: d.resumable(c.session), moved: d.movedRequests?.(c.session), wakeAt: d.wakeAt(c.session), holdsTicket: d.holdsTicket?.(c.session), busy: atWork.get(c.p.pid), stoppedSince: this.stopped.get(c.session) ?? now, now });
          owner = d.sessionLive(c.session) ? 'live' : 'stopped';
          stranger = d.stranger?.(c.session);
          // Named by an argument only: another worker's shell may be reading that folder, so it ends once its starter is gone too.
          const starter = c.via === 'arg' && v.end ? liveParent(c.p, procs, facts, d.platform) : undefined;
          if (starter) v = { end: false, why: `it names the temp folder of ${c.session}, but its starter ${starter} still runs` };
          // A wait loop from before its session's current agent host (w3673): it waited for an agent that is gone (a host
          // ended or replaced, the session resumed under the same id), so nothing reads it; a build or a run is no wait loop.
          const since = !v.end && born !== undefined ? d.hostSince?.(c.session) : undefined;
          if (since !== undefined && born! < since - 5_000 && waitLoop(c.p, procs, d.platform)) v = { end: true, why: `a wait loop started ${clock(born!)}, before its worker's current agent host (${clock(since)}): the agent it waited for is gone (w3673)` };
        } else {
          // A remote run's lease (lab.py acquires a peer's slot over ssh, the player has none of its own here). A local lease
          // of another pid is another player's: runs of one build share a slot, so it says nothing about this one.
          const held = leases.find((l) => l.slot === c.slot && String(l.host ?? '').toLowerCase() !== d.host.toLowerCase() && leaseHeld(l, { host: d.host, now, alive: () => true }));
          const sb = c.sandbox && liveSb.has(c.sandbox) ? c.sandbox : undefined;
          const parent = liveParent(c.p, procs, facts, d.platform);
          if (parent || held || sb) look.orphanSince = undefined;
          else look.orphanSince ??= now;
          v = orphanVerdict({ parent, heldBy: held ? `${held.host === d.host ? '' : `${held.host} `}pid ${held.pid}${held.session ? ` (session ${held.session})` : ''}` : undefined, sandboxLive: sb, firstSeen: look.orphanSince ?? now, now });
          owner = parent || held || sb ? 'held' : 'orphan';
          stranger = d.strangerAt?.(c.sandbox);
        }
        // A shared build server ends only once it is idle: another worker's build may be compiling through it.
        const cpu = facts.get(c.p.pid)?.cpuMs;
        if (v.end && c.kind === 'server' && (look.cpuMs === undefined || cpu === undefined || cpu - look.cpuMs >= LEFTOVER.SERVER_IDLE_CPU_MS)) v = { end: false, why: `${v.why}; a shared build server still at work, ended once idle` };
        look.cpuMs = cpu;
        const paused = d.pauseEnds?.();
        if (paused) v = { end: true, why: `${paused} (w2443): ${v.why}` };
        // Last, so nothing above ends it: not its grace, a bench ticket, a wait loop or a pause (each daemon ends its own workers' then).
        if (stranger && v.end) {
          v = { end: false, why: stranger };
          if (!this.strangersSaid.has(id)) d.log(`leftovers: pid ${c.p.pid} is left running: ${stranger}: ${c.p.cmd.slice(0, 160)} (w11545)`);
          this.strangersSaid.add(id);
        }
        if (!paused && !ready && v.end) v = { end: false, why: `${v.why}; waiting for the portal's welcome before ending anything` };
        look.n++;
        if (c.kind === 'player') players.push({ pid: c.p.pid, ...(c.slot ? { slot: c.slot } : {}), ...(c.session ? { session: c.session } : {}), ...(c.sandbox ? { sandbox: c.sandbox } : {}), ...(age !== undefined ? { ageMin: Math.round(age / MIN) } : {}), owner, ...(v.until !== undefined ? { endsInMin: Math.max(0, Math.ceil((v.until - now) / MIN)) } : {}) });
        else if (owner === 'stopped') others++;
        if (!v.end || look.n < LEFTOVER.LOOKS || born === undefined) continue;
        const stuckAt = this.stuck.get(id);
        if (stuckAt !== undefined && now - stuckAt < LEFTOVER.STUCK_RETRY_MS) continue;
        const group = c.session ?? `orphan:${c.p.pid}`;
        if (!toEnd.has(group)) toEnd.set(group, []);
        toEnd.get(group)!.push({ c, why: v.why });
      }
    };
    await judged(judge, cands.flatMap((c) => (!c.session && c.sandbox ? [c.sandbox] : [])));
    for (const id of [...this.looks.keys()]) if (!seen.has(id)) this.looks.delete(id);
    for (const id of [...this.stuck.keys()]) if (!seen.has(id)) this.stuck.delete(id);
    for (const id of [...this.strangersSaid]) if (!seen.has(id)) this.strangersSaid.delete(id);
    for (const id of [...this.forPersonSeen]) if (!procs.some((p) => `${p.pid}|${p.cmd}` === id)) this.forPersonSeen.delete(id);
    for (const s of [...this.stopped.keys()]) if (!sessions.has(s)) this.stopped.delete(s);
    this.players = players;
    this.others = others;
    if (!personOn) this.personLooks.clear();
    this.persons = personOn ? await this.personsOf(procs, cands, env, self, roots, leases) : [];
    this.lastAt = now;
    const out: Ended[] = [];
    for (const [group, items] of toEnd) out.push(await this.end(group, items, procs));
    // After everything above, with clocks of its own, so what it judges changes nothing the look itself decides.
    const mode = d.nodeOrphans?.() ?? 'off';
    if (mode !== 'off') {
      try {
        out.push(...(await this.nodePass(mode, byNode, hard, topBatch, protKeys)));
        this.nodeFailure = undefined;
      } catch (e) {
        // Said once until it works again or fails otherwise: a read that keeps failing would say it every minute.
        const why = (e as Error).message;
        if (why !== this.nodeFailure) d.log(`leftovers: daemon's node (FF_NODE_ORPHANS=${mode}): look failed, nothing judged: ${why} (w11174)`);
        this.nodeFailure = why;
      }
    }
    if (d.platform === 'win32') {
      try {
        out.push(...(await this.openConsolePass(procs, now)));
        this.openConsoleFailure = undefined;
      } catch (e) {
        const why = (e as Error).message;
        if (why !== this.openConsoleFailure) d.log(`leftovers: OpenConsole.exe -Embedding pass failed, nothing ended: ${why} (w11317)`);
        this.openConsoleFailure = why;
      }
      try {
        await d.terminalWindows?.look(procs.map((p) => p.name ?? ''));
        this.terminalFailure = undefined;
      } catch (e) {
        const why = (e as Error).message;
        if (why !== this.terminalFailure) d.log(`leftovers: terminal windows: look failed, nothing closed: ${why} (w11484)`);
        this.terminalFailure = why;
      }
    }
    return out;
  }

  /**
   * w11317: end orphaned Windows `OpenConsole.exe -Embedding` DCOM handoff servers proven to hold
   * 0 visible windows and 0 `\Device\ConDrv` console server handles after >= 5 min age and >= 60 s idle.
   * Never touches Windows Terminal tabs (`--headless`/`--server`) or live delegated consoles.
   */
  private async openConsolePass(procs: Proc[], now: number): Promise<Ended[]> {
    const d = this.d;
    const mode: OpenConsoleMode = d.openConsoleMode ? d.openConsoleMode() : 'end';
    if (mode === 'off') return [];
    const cands = openConsoleCandidates(procs);
    if (!cands.length) {
      this.openConsoleTracker.eligible([], new Map(), now, d.openConsoleOpts);
      return [];
    }
    const factsList = await d.inspect(cands.map((p) => p.pid)).catch(() => [] as ProcFacts[]);
    const facts = new Map(factsList.map((f) => [f.pid, f]));
    const ready = this.openConsoleTracker.eligible(cands, facts, now, d.openConsoleOpts);
    if (!ready.length) return [];

    const tempDir = d.root ? daemonTempDir(d.root) : undefined;
    const probe = d.inspectOpenConsole ?? inspectOpenConsoleHandles;
    const inspected = await probe(ready.map((p) => p.pid), tempDir ? { tempDir } : undefined);
    const toKill = ready.filter((p) => isProvenOrphanedOpenConsole(inspected.get(p.pid)));

    let withConDrv = 0;
    let withVis = 0;
    let unreadable = 0;
    let missing = 0;
    for (const p of ready) {
      const r = inspected.get(p.pid);
      if (!r) missing++;
      else if (!r.ok) unreadable++;
      else if (r.conDrvHandles > 0) withConDrv++;
      else if (r.visibleWindows > 0) withVis++;
    }
    const verb = mode === 'log' ? 'would end' : 'ending';
    d.log(
      `leftovers: OpenConsole.exe -Embedding (${mode}, w11317): probed ${ready.length}, ${verb} ${toKill.length}, spared ${ready.length - toKill.length} (condrv=${withConDrv}, vis=${withVis}, unreadable=${unreadable}, missing=${missing})`,
    );
    const entries = ready.map((p) => formatOpenConsoleProbe(p.pid, inspected.get(p.pid)));
    for (let i = 0; i < entries.length; i += 10) {
      d.log(`leftovers: OpenConsole.exe -Embedding probe (w11317): ${entries.slice(i, i + 10).join('; ')}`);
    }

    if (mode === 'log') {
      for (const p of ready) this.openConsoleTracker.markStuck(p, now);
      return [];
    }
    if (!toKill.length) return [];

    // Re-read process list right before ending to avoid acting on a reused PID.
    const latest = d.freshProcs ? await d.freshProcs().catch(() => undefined) : undefined;
    const latestByPid = latest ? new Map(latest.map((p) => [p.pid, p])) : undefined;

    const ended: Proc[] = [];
    for (const p of toKill) {
      if (latestByPid) {
        const cur = latestByPid.get(p.pid);
        if (!cur || !isOpenConsoleEmbedding(cur) || cur.cmd !== p.cmd) continue;
      }
      const err = await d.kill(p.pid, 'SIGKILL');
      if (err) {
        this.openConsoleTracker.markStuck(p, now);
      } else {
        ended.push(p);
      }
    }
    if (!ended.length) return [];
    const why = 'orphaned OpenConsole.exe -Embedding (0 ConDrv handles, 0 visible windows, idle >= 5m, w11317)';
    const line = `ended ${ended.length} ${why}`;
    d.log(`leftovers: ${line}`);
    return [{ pids: ended.map((p) => p.pid), line }];
  }

  /**
   * w11174: judge what the look spared only for the daemon's node it runs, and what runs below it (machine/nodeOrphans.ts has
   * the rule). `hard`: what the look spares for any other reason. Mode log says what mode end would end.
   */
  private async nodePass(mode: NodeOrphanMode, byNode: Proc[], hard: Set<number>, topBatch: Set<number>, protKeys: string[]): Promise<Ended[]> {
    const d = this.d;
    const maybeSummarize = (at: number, candidates: number, stoppedCount: number, dueCount: number) => {
      if (this.nodeSummaryAt !== undefined && at >= this.nodeSummaryAt && at - this.nodeSummaryAt < LEFTOVER.NODE_SUMMARY_EVERY_MS) return;
      this.nodeSummaryAt = at;
      d.log(`leftovers: daemon's node (FF_NODE_ORPHANS=${mode}): summary: ${candidates} candidate(s), ${stoppedCount} stopped-worker, ${dueCount} due (w11174)`);
    };
    if (!byNode.length) {
      this.nodeClosed.clear();
      this.nodeLooks.clear();
      this.nodeForeign.clear();
      this.nodeStuck.clear();
      this.nodeOrphanSaid.clear();
      maybeSummarize(d.now(), 0, 0, 0);
      return [];
    }
    const procs = await d.procs();
    const now = d.now();
    // Hours asleep are neither time closed nor time idle, and what the portal said before them may be old.
    const gap = this.nodeLookAt === undefined ? 0 : now - this.nodeLookAt;
    if (gap < 0 || gap > LEFTOVER.LOOK_GAP_MS) {
      this.nodeClosed.clear();
      this.nodeLooks.clear();
    }
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const isInit = (c: string) => INIT.test(c);
    // Closed, not only stopped: a worker that waits (CI, a person, a check-in, a queued message) comes back to its programs.
    const notClosed = (id: string) => (d.sessionLive(id) ? 'it runs' : d.notClosed ? d.notClosed(id) : 'nothing here says so');
    const daemonPid = d.self()[0]!;
    const say = (p: Proc, tag: string, why: string) => this.sayNodeOrphan(mode, p, tag, why);
    const roots = new Set(byNode.filter((p) => byPid.get(p.pid)?.cmd === p.cmd).map((p) => p.pid));
    const judged = [...treesOf(roots, procs)].filter((pid) => byPid.has(pid) && !hard.has(pid) && !above(pid, procs, isInit).includes(daemonPid));
    const unread = new Set<number>();
    const envs = async (pids: number[]) => (!pids.length ? new Map<number, ProcEnv>() : d.strictEnvOf ? d.strictEnvOf(pids, unread) : d.envOf(pids));
    const env = await envs(judged);
    const foreignNow = new Set<string>();
    // Stricter than the look's own test: a process that does not say which root and daemon scope it is of is not ours.
    const foreign = (e: ProcEnv): string | undefined => {
      if (!e.session) return 'no worker session';
      if (e.session === d.ownSession?.()) return `the daemon's own session ${e.session}`;
      if (d.sparedSessions?.().has(e.session)) return `session ${e.session}, which is spared`;
      // The portal must count that worker as this daemon's. An agent scope names the worker alone, not the root or the daemon.
      if (!d.sessionKnown(e.session)) return `session ${e.session}, which this daemon does not know`;
      // What it does say must not name another.
      const elsewhere = (!!e.root && !!d.root && !sameRoot(e.root, d.root, d.platform)) || (!!e.scope && !!d.scope && e.scope !== d.scope) || (!!e.machine && e.machine.toLowerCase() !== d.machineId.toLowerCase());
      if (e.by === 'scope') return elsewhere ? `the agent scope of ${e.session}, but another daemon` : undefined;
      if (e.inScope && e.inScope !== e.session) return `session ${e.session}, but it runs in the agent scope of ${e.inScope}`;
      const ours = (!d.root || !!e.root) && sameRoot(e.root, d.root, d.platform) && (!d.scope || e.scope === d.scope) && (!e.machine || e.machine.toLowerCase() === d.machineId.toLowerCase());
      return ours ? undefined : `session ${e.session} of another daemon`;
    };
    const stopped: Candidate[] = [];
    const found = new Map<number, string>();
    const sessions = new Set<string>();
    const UNOWNED_GROUP = 'orphan:hostWatch.test.ts';
    // w11355: pre-#2645 unattributed leftovers: (1) exact hostWatch.test.ts stand-in scripts whose parent is gone (and
    // their exact setInterval child only through them), gated by UNOWNED_TEST_AGE_MS; (2) test agentHost.ts processes
    // whose host folder lies inside a known closed worker's temp folder (<root>/tmp/ffa-<owner>/.../hosts/<id>) with
    // parent gone and no live session using it.
    const hostWatchTop = new Map<number, 'parent' | 'child'>();
    const hostWatchChild = new Map<number, number>();
    const testAgentHosts = new Map<number, { owner: string; hostSession: string }>();
    const rootKey = d.root ? key(d.root, d.platform) : undefined;
    for (const pid of roots) {
      if (!judged.includes(pid)) continue;
      const p = byPid.get(pid)!;
      const e = env.get(pid);
      if (unread.has(pid) || e?.person || e?.session) continue;
      const hw = hostWatchTestKind(p.cmd, protKeys, d.platform, rootKey);
      if (hw && above(pid, procs, isInit).length === 0) hostWatchTop.set(pid, hw);
    }
    for (const pid of roots) {
      if (!judged.includes(pid) || hostWatchTop.has(pid)) continue;
      const p = byPid.get(pid)!;
      const e = env.get(pid);
      if (unread.has(pid) || e?.person || e?.session) continue;
      if (hostWatchTestKind(p.cmd, protKeys, d.platform, rootKey) !== 'child') continue;
      const up = above(pid, procs, isInit);
      if (up.length === 1 && hostWatchTop.get(up[0]!) === 'parent') hostWatchChild.set(pid, up[0]!);
    }
    const hostWatchAll = new Set<number>([...hostWatchTop.keys(), ...hostWatchChild.keys()]);
    const hostSessionBusy = (id: string) =>
      d.sessionLive(id) || id === d.ownSession?.() || !!d.sparedSessions?.().has(id) || (d.sessionKnown(id) && !!notClosed(id));
    for (const pid of judged) {
      const p = byPid.get(pid)!;
      const e = env.get(pid);
      if (hostWatchAll.has(pid)) {
        const kind = kindOf(p, d.platform, topBatch);
        if (kind === 'server' || kind === 'editor' || kind === 'unity-worker') continue;
        stopped.push({ p, kind, via: 'env' });
        continue;
      }
      const th = roots.has(pid) && !unread.has(pid) && !e?.person && above(pid, procs, isInit).length === 0 ? testAgentHostOwner(p.cmd, d.root, d.platform) : undefined;
      if (
        th &&
        (!e?.session || (!foreign(e) && e.session === th.owner)) &&
        d.sessionKnown(th.owner) &&
        th.owner !== d.ownSession?.() &&
        !d.sparedSessions?.().has(th.owner) &&
        !hostSessionBusy(th.hostSession)
      ) {
        sessions.add(th.owner);
        if (d.sessionLive(th.owner)) continue;
        const kind = kindOf(p, d.platform, topBatch);
        if (kind === 'server' || kind === 'editor' || kind === 'unity-worker') continue;
        testAgentHosts.set(pid, th);
        stopped.push({ p, kind, session: th.owner, sandbox: e?.sandbox, via: 'env' });
        found.set(pid, `, test agentHost.ts in worker ${th.owner}'s temp folder`);
        continue;
      }
      const not = e ? foreign(e) : 'no worker session, or it cannot be read';
      if (not || !e?.session) {
        // What runs below a judged process is only said when it is a candidate itself.
        // Said from its second look on, so programs that come and go leave no line each.
        const id = `${pid}|${p.cmd}`;
        if (roots.has(pid) && this.nodeForeign.has(id)) say(p, 'foreign', `its environment names ${not}`);
        foreignNow.add(id);
        continue;
      }
      sessions.add(e.session);
      if (d.sessionLive(e.session)) continue;
      const kind = kindOf(p, d.platform, topBatch);
      if (kind === 'server' || kind === 'editor' || kind === 'unity-worker') continue;
      stopped.push({ p, kind, session: e.session, sandbox: e.sandbox, via: 'env' });
      if (e.by) found.set(pid, e.by === 'test' ? ', named by its test run' : ', named by its agent scope');
    }
    this.nodeForeign = foreignNow;
    for (const s of sessions) {
      if (notClosed(s)) this.nodeClosed.delete(s);
      else if (!this.nodeClosed.has(s)) this.nodeClosed.set(s, now);
    }
    for (const s of [...this.nodeClosed.keys()]) if (!sessions.has(s)) this.nodeClosed.delete(s);
    // Only now: a look that failed before this asked nobody whether the workers are closed.
    this.nodeLookAt = now;

    // What is above and below each one (and any sibling under a closed worker's ancestor): any of it can keep it.
    const stoppedPids = new Set(stopped.map((c) => c.p.pid));
    const treeOf = (pid: number, rows: Proc[], f?: Map<number, ProcFacts>) => {
      const up = above(pid, rows, isInit, f);
      let top = pid;
      for (const u of up) {
        if (stoppedPids.has(u)) top = u;
        else break;
      }
      return { up, all: new Set([...up, ...treesOf([top], rows)]) };
    };
    const wide = new Set(stopped.flatMap((c) => [...treeOf(c.p.pid, procs).all]));
    const facts = new Map((wide.size ? await d.inspect([...wide]) : []).map((f) => [f.pid, f]));
    const looks = new Map<string, { n: number; cpuMs?: number; at: number; busyAt?: number }>();
    for (const pid of wide) {
      const id = `${pid}|${byPid.get(pid)?.cmd}`;
      const was = this.nodeLooks.get(id);
      const cpuMs = facts.get(pid)?.cpuMs;
      const read = was?.cpuMs !== undefined && cpuMs !== undefined && now > was.at;
      const busy = read && ((cpuMs - was.cpuMs!) * MIN) / (now - was.at) >= LEFTOVER.BUSY_CPU_MS;
      // A new process is work too: a script that waits between short children uses no CPU of its own.
      looks.set(id, { n: (was?.n ?? 0) + 1, cpuMs, at: now, busyAt: busy || !was ? now : was.busyAt });
    }
    this.nodeLooks = looks;
    const lookOf = (pid: number) => looks.get(`${pid}|${byPid.get(pid)?.cmd}`);
    // w11355: if any process of a closed worker is still at work, keep its other programs (e.g. a detached idle helper it
    // restarts) rather than ending them every 20 minutes while it works.
    const busySessions = new Map<string, number>();
    for (const c of stopped) {
      if (!c.session || busySessions.has(c.session)) continue;
      for (const pid of treesOf([c.p.pid], procs)) {
        const l = lookOf(pid);
        if (l?.busyAt !== undefined && now - l.busyAt < LEFTOVER.BUSY_HOLD_MS) {
          busySessions.set(c.session, pid);
          break;
        }
      }
    }
    const gone = (id: string) => !procs.some((p) => id.startsWith(`${p.pid}|${p.cmd}`));
    for (const id of [...this.nodeOrphanSaid]) if (gone(id)) this.nodeOrphanSaid.delete(id);
    for (const id of [...this.nodeStuck.keys()]) if (gone(id)) this.nodeStuck.delete(id);

    const unownedAgeMs = d.unownedTestAgeMs ?? LEFTOVER.UNOWNED_TEST_AGE_MS;
    const due: { c: Candidate; why: string }[] = [];
    for (const c of stopped) {
      const born = facts.get(c.p.pid)?.startedAt;
      if (born === undefined || !d.ready() || (lookOf(c.p.pid)?.n ?? 0) < LEFTOVER.LOOKS) continue;
      if (hostWatchAll.has(c.p.pid)) {
        if (mode === 'log' && this.nodeOrphanSaid.has(`${c.p.pid}|${c.p.cmd}|end`)) continue;
        const up = above(c.p.pid, procs, isInit, facts);
        const parentPid = hostWatchChild.get(c.p.pid);
        if (parentPid !== undefined) {
          const pBorn = facts.get(parentPid)?.startedAt;
          if (up.length !== 1 || up[0] !== parentPid || pBorn === undefined || now - pBorn < unownedAgeMs) continue;
        } else if (up.length !== 0) {
          continue;
        }
        if (now - born < unownedAgeMs) continue;
        const stuckAt = this.nodeStuck.get(`${c.p.pid}|${c.p.cmd}`);
        if (stuckAt === undefined || now - stuckAt >= LEFTOVER.STUCK_RETRY_MS) {
          const why =
            parentPid !== undefined
              ? `pre-attribution hostWatch.test.ts child of orphaned pid ${parentPid} (age ${ago(now - born)})`
              : `pre-attribution hostWatch.test.ts leftover (parent gone, age ${ago(now - born)})`;
          due.push({ c, why });
        }
        continue;
      }
      const s = c.session!;
      // Not before the process itself is as old as the grace: its worker may have run again between two looks and started it.
      const open = notClosed(s);
      if (open) {
        this.nodeClosed.delete(s);
        // Said again should it close after all: a "would end" line stands only while nothing after it takes it back.
        if (this.nodeOrphanSaid.delete(`${c.p.pid}|${c.p.cmd}|end`)) this.nodeOrphanSaid.delete(`${c.p.pid}|${c.p.cmd}|open`);
        say(c.p, 'open', `its worker ${s} is stopped, not closed: ${open}`);
        continue;
      }
      const th = testAgentHosts.get(c.p.pid);
      if (th && (above(c.p.pid, procs, isInit, facts).length !== 0 || hostSessionBusy(th.hostSession))) continue;
      if (mode === 'log' && this.nodeOrphanSaid.has(`${c.p.pid}|${c.p.cmd}|end`)) continue;
      const closedAt = this.nodeClosed.get(s) ?? now;
      if (now - Math.max(closedAt, Math.min(born, now)) < (d.closedGraceMs ?? LEFTOVER.CLOSED_GRACE_MS)) continue;
      const stuckAt = this.nodeStuck.get(`${c.p.pid}|${c.p.cmd}`);
      if (stuckAt === undefined || now - stuckAt >= LEFTOVER.STUCK_RETRY_MS) due.push({ c, why: `its worker was seen closed ${ago(now - closedAt)} ago and nothing waits for it` });
    }
    maybeSummarize(now, byNode.length, stopped.length, due.length);
    if (!due.length) return [];

    const trees = new Map(due.map(({ c }) => [c.p.pid, treeOf(c.p.pid, procs, facts)]));
    const ups = new Map(due.map(({ c }) => [c.p.pid, trees.get(c.p.pid)!.up]));
    const kin = new Map(due.map(({ c }) => [c.p.pid, trees.get(c.p.pid)!.all]));
    const all = [...new Set([...kin.values()].flatMap((k) => [...k]))];
    const none: CiMarks = { ci: new Set(), unread: new Set(all) };
    const marks = d.ciMarks ? await d.ciMarks(all).catch(() => none) : none;
    const kinEnv = await envs(all);
    /** Why process `pid` keeps what is above or below it: a tag for the log's once-only rule, and the words. */
    const keeps = (pid: number, isAbove: boolean): [string, string] | undefined => {
      const cmd = posix(byPid.get(pid)?.cmd ?? '');
      const e = kinEnv.get(pid);
      if (hard.has(pid)) return ['spared', 'is spared by the look itself'];
      if (marks.ci.has(pid) || CI_RUNNER_CMD.test(cmd)) return ['ci', `is a CI runner's or job's`];
      if (DAEMON_CMD.test(cmd) && !testAgentHosts.has(pid)) return ['daemon', 'is a daemon or an agent host'];
      // One whose environment was read a moment ago and now gives nothing is unread as well.
      if (marks.unread.has(pid) || unread.has(pid) || (env.has(pid) && !e)) return ['unread', 'has an environment that cannot be read'];
      if (e?.person) return ['person', 'was started for a person'];
      if (e?.run && d.timedRunLive?.(e.run)) return ['run', `serves the live timed run ${e.run}`];
      if (e?.session) {
        const not = foreign(e);
        if (not) return ['foreign', `is of ${not}`];
        if (d.sessionLive(e.session)) return ['live', `is of the running worker ${e.session}`];
        const open = notClosed(e.session);
        if (open) return ['waits', `is of worker ${e.session}, stopped, not closed: ${open}`];
      } else if (!hostWatchAll.has(pid) && !testAgentHosts.has(pid)) {
        return ['unowned', isAbove ? 'started it and is of no worker' : 'was started by it and names no worker'];
      }
      const l = lookOf(pid);
      if (!l || l.cpuMs === undefined || l.n < LEFTOVER.LOOKS) return ['new', 'was not yet measured'];
      if (l.busyAt !== undefined && now - l.busyAt < LEFTOVER.BUSY_HOLD_MS) return ['busy', 'is still at work'];
      return undefined;
    };
    const toEnd = new Map<string, { c: Candidate; why: string }[]>();
    for (const x of due) {
      const { p, session } = x.c;
      let kept: [string, string] | undefined;
      let by = 0;
      // Work, and not measured yet, pass by themselves: said only when nothing else keeps it.
      for (const pid of kin.get(p.pid)!) {
        const k = keeps(pid, ups.get(p.pid)!.includes(pid));
        if (!k) continue;
        const passes = k[0] === 'busy' || k[0] === 'new';
        if (kept && passes) continue;
        kept = k;
        by = pid;
        if (!passes) break;
      }
      if (kept) {
        const where = by === p.pid ? 'it' : `pid ${by} (${ups.get(p.pid)!.includes(by) ? 'above it' : treesOf([p.pid], procs).has(by) ? 'below it' : 'in its tree'})`;
        say(p, kept[0], `${where} ${kept[1]}`);
      } else if (session && busySessions.has(session)) {
        say(p, 'busy', `pid ${busySessions.get(session)!} (of the same worker ${session}) is still at work`);
      } else {
        const group = session ?? UNOWNED_GROUP;
        toEnd.set(group, [...(toEnd.get(group) ?? []), x]);
      }
    }
    const out: Ended[] = [];
    for (const [session, items] of toEnd) {
      // The listing again just before each signal: a pid may have gone to another program, and a worker may have come back
      // or have been given work.
      const same = async (list: typeof items) => {
        const rows = await (d.freshProcs ?? d.procs)();
        const born = new Map((await d.inspect(list.map(({ c }) => c.p.pid))).map((f) => [f.pid, f.startedAt]));
        const left = list.filter(({ c }) => {
          const { pid, cmd } = c.p;
          const at = born.get(pid);
          // Start times read from ps's elapsed seconds move by a second or two.
          if (!rows.some((p) => p.pid === pid && p.cmd === cmd) || at === undefined || Math.abs(at - facts.get(pid)!.startedAt!) > 3_000) return false;
          const th = testAgentHosts.get(pid);
          if (th && hostSessionBusy(th.hostSession)) return false;
          return true;
        });
        if (session === UNOWNED_GROUP) return { rows, left: d.ready() ? left : [] };
        const open = notClosed(session);
        // Closed without a break: even a moment open between two looks starts the clock again.
        if (open) this.nodeClosed.delete(session);
        return { rows, left: open ? [] : left };
      };
      const { rows: fresh, left } = await same(items);
      const cmdNow = new Map(fresh.map((p) => [p.pid, p.cmd]));
      // Whatever runs above, below or beside it in its tree now must be what was judged, and of no worker that runs.
      const still = left.filter(
        ({ c: { p } }) =>
          fresh.some((x) => x.pid === p.pid && x.ppid === p.ppid) &&
          [...treeOf(p.pid, fresh, facts).all].every((x) => {
            const s = kinEnv.get(x)?.session;
            return kin.get(p.pid)!.has(x) && cmdNow.get(x) === byPid.get(x)?.cmd && !(s && notClosed(s));
          }),
      );
      // Mode log runs this check too and says what it found, so its lines tell what mode end would do.
      if (mode !== 'end') {
        for (const x of items) {
          const { p, sandbox } = x.c;
          if (still.includes(x)) {
            const msg =
              session === UNOWNED_GROUP
                ? x.why
                : `left by worker ${session}${sandbox ? ` (sandbox ${sandbox})` : ''}${found.get(p.pid) ?? ''}: ${x.why}`;
            say(p, 'end', msg);
          } else say(p, 'changed', 'it, its worker or what runs around it changed while it was looked at');
        }
        continue;
      }
      for (const { c } of items.filter((x) => !still.includes(x))) say(c.p, 'changed', 'it, its worker or what runs around it changed while it was looked at');
      if (!still.length) continue;
      const e = await this.end(session, still, fresh, async (l) => (await same(l)).left);
      for (const pid of e.stuck ?? []) this.nodeStuck.set(`${pid}|${byPid.get(pid)?.cmd}`, d.now());
      out.push(e);
    }
    return out;
  }

  /** Once per process and reason (`tag`; "end": it would end), however often a look finds it. */
  private sayNodeOrphan(mode: NodeOrphanMode, p: Proc, tag: string, why: string): void {
    const id = `${p.pid}|${p.cmd}|${tag}`;
    if (this.nodeOrphanSaid.has(id)) return;
    this.nodeOrphanSaid.add(id);
    this.d.log(`leftovers: daemon's node (FF_NODE_ORPHANS=${mode}): ${tag === 'end' ? 'would end' : 'kept'} pid ${p.pid} (parent ${p.ppid}): ${why}. Command line: ${p.cmd.slice(0, 300)} (w11174)`);
  }

  /** End one session's leftovers (or one orphan): SIGTERM, then SIGKILL what still runs (and what `recheck` leaves of it, w11174); log and tell the portal. */
  private async end(group: string, items: { c: Candidate; why: string }[], procs: Proc[], recheck?: (left: { c: Candidate; why: string }[]) => Promise<{ c: Candidate; why: string }[]>): Promise<Ended> {
    const d = this.d;
    // Children before their parents, so a supervisor (xvfb-run, a script) does not start them again.
    const depth = (pid: number) => {
      let n = 0;
      const seen = new Set<number>();
      for (let x = procs.find((p) => p.pid === pid); x && !seen.has(x.pid); x = procs.find((p) => p.pid === x!.ppid)) {
        seen.add(x.pid);
        n++;
      }
      return n;
    };
    const order = [...items].sort((a, b) => depth(b.c.p.pid) - depth(a.c.p.pid));
    // One at a time with `recheck`: ending a child can end its parent, whose pid Windows may give to another program while
    // the next kill waits its turn. The caller looked just before the first.
    const mine = async (x: (typeof order)[number]) => !recheck || (await recheck([x]).catch(() => [] as typeof order)).includes(x);
    // What `recheck` no longer left: no signal from then on, and a later look judges it anew.
    const letBe = new Set<(typeof order)[number]>();
    for (const [i, x] of order.entries()) {
      if (i === 0 || (await mine(x))) await d.kill(x.c.p.pid, 'SIGTERM');
      else letBe.add(x);
    }
    await d.sleep(LEFTOVER.TERM_WAIT_MS);
    const after = await d.procs().catch(() => undefined);
    const runsIn = (rows: Proc[]) => (x: (typeof order)[number]) => rows.some((p) => p.pid === x.c.p.pid && p.cmd === x.c.p.cmd);
    // One that is gone went with its child, or by itself.
    if (after) for (const x of [...letBe]) if (!runsIn(after)(x)) letBe.delete(x);
    const left = order.filter((x) => !letBe.has(x) && runsIn(after ?? [])(x));
    // Signalled once, then let be: it waits as long as a stuck one, so a check that keeps failing sends no signal each look.
    const paused = new Set<(typeof order)[number]>();
    const killed = new Set<(typeof order)[number]>();
    const refused = new Map<number, string>();
    for (const x of left) {
      const { c } = x;
      if (!(await mine(x))) {
        letBe.add(x);
        paused.add(x);
        continue;
      }
      killed.add(x);
      const why = await d.kill(c.p.pid, 'SIGKILL');
      if (why) refused.set(c.p.pid, why);
    }
    // w1983: what SIGKILL did not end is said so, once, and left for an hour: LothDesktop's watch said "ended" gh pid 24280
    // every minute while taskkill /F failed and said nothing.
    let stuck: typeof left = [];
    if (left.length) {
      await d.sleep(LEFTOVER.TERM_WAIT_MS);
      const last = await d.procs().catch(() => after ?? []);
      // Gone since its last look: ended after all.
      for (const x of [...letBe]) if (!runsIn(last)(x)) letBe.delete(x);
      stuck = left.filter((x) => !letBe.has(x) && runsIn(last)(x));
      for (const { c } of stuck) this.stuck.set(`${c.p.pid}|${c.p.cmd}`, d.now());
    }
    // A killed batch build's stale lock, once no Unity has its project open (as unityReaper.ts does).
    const projects = new Set<string>();
    for (const { c } of order) {
      if (c.kind !== 'unity-batch') continue;
      const proj = unityProcesses([c.p], d.platform)[0]?.project;
      const place = proj && d.places().find((pl) => key(pl.path, d.platform) === key(proj, d.platform));
      if (place) projects.add(place.path);
    }
    if (projects.size) {
      const still = unityProcesses(await d.procs().catch(() => [] as Proc[]), d.platform);
      for (const proj of projects) {
        if (still.some((u) => u.project && key(u.project, d.platform) === key(proj, d.platform))) continue;
        const lock = (d.platform === 'win32' ? path.win32 : path.posix).join(proj, 'Temp', 'UnityLockfile');
        if (d.exists(lock)) d.remove(lock);
      }
    }
    const what = (c: Candidate) => `${c.kind === 'player' ? `game player${c.slot ? ` ${c.slot}` : ''}` : c.kind === 'display' ? programOf(c.p, d.platform) : c.kind === 'unity-batch' ? 'batch Unity' : c.kind === 'unity-worker' ? 'Unity import worker' : programOf(c.p, d.platform) || 'process'} pid ${c.p.pid}`;
    const first = order[0].c;
    const whose = first.session ? `worker ${first.session}${first.sandbox ? ` (sandbox ${first.sandbox})` : ''}` : 'no worker';
    const gone = order.filter((x) => !stuck.includes(x) && !letBe.has(x));
    const forced = gone.filter((x) => killed.has(x)).length;
    const list = gone.map(({ c }) => what(c));
    const notEnded = stuck.map(({ c }) => `${what(c)}${refused.get(c.p.pid) ? ` (${refused.get(c.p.pid)!.slice(0, 160)})` : ''}`);
    const endedText = gone.length ? `ended ${gone.length} process(es) left by ${whose}: ${list.slice(0, 8).join(', ')}${list.length > 8 ? `, and ${list.length - 8} more` : ''}` : '';
    const stuckText = stuck.length ? `could not end ${stuck.length} process(es) left by ${whose}, still running after SIGKILL: ${notEnded.slice(0, 8).join(', ')}; tried again in ${LEFTOVER.STUCK_RETRY_MS / MIN} min` : '';
    const letText = letBe.size ? `let be ${letBe.size} process(es) of ${whose}, still running: ${[...letBe].map(({ c }) => what(c)).slice(0, 8).join(', ')}; it or its worker changed, or could not be looked at again, so a later look judges it` : '';
    const text = `${[endedText, stuckText, letText].filter(Boolean).join('; ')}. Why: ${order[0].why}${forced ? `; ${forced} needed SIGKILL` : ''}.`;
    d.log(`leftovers: ${text} Command lines: ${order.map(({ c }) => `[${c.p.pid}] ${c.p.cmd.slice(0, 160)}`).join(' | ')}`);
    d.onEvent(text);
    await d.afterKill?.().catch(() => undefined);
    return { session: group.startsWith('orphan:') ? undefined : group, pids: gone.map(({ c }) => c.p.pid), ...(stuck.length + paused.size ? { stuck: [...stuck, ...[...paused].filter((x) => letBe.has(x))].map(({ c }) => c.p.pid) } : {}), line: text };
  }
}

// ---------------------------------------------------------------- the real machine

const WANT = /^(FF_SESSION_ID|FF_SANDBOX_ID|FF_MACHINE_ID|FF_WORKER_ROOT|FF_DAEMON_SCOPE|FF_FOR_PERSON|FF_TIMED_RUN|FF_UNITY_MCP|FF_DAEMON_GIT|FF_TEST_OWNER)=(.*)$/;

/**
 * w3714: whether a process's FF_WORKER_ROOT is this daemon's root. Either unknown (a process of a worker from before
 * w3714, a daemon with no root) counts as the same, as before; Windows compares without case and either slash.
 */
export function sameRoot(theirs: string | undefined, mine: string | undefined, platform: UnityPlatform): boolean {
  if (!theirs || !mine) return true;
  const k = (p: string) => {
    const x = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? x.toLowerCase() : x;
  };
  return k(theirs) === k(mine);
}

/** The FF variables of an environment's "NAME=value" entries. */
export function envFrom(entries: Iterable<string>): ProcEnv {
  const o: ProcEnv = {};
  for (const kv of entries) {
    const m = WANT.exec(kv);
    if (!m) continue;
    if (m[1] === 'FF_SESSION_ID') o.session = m[2];
    else if (m[1] === 'FF_SANDBOX_ID') o.sandbox = m[2];
    else if (m[1] === 'FF_MACHINE_ID') o.machine = m[2];
    else if (m[1] === 'FF_FOR_PERSON') {
      if (m[2]) o.person = m[2];
    } else if (m[1] === 'FF_TIMED_RUN') {
      if (m[2]) o.run = m[2];
    } else if (m[1] === 'FF_TEST_OWNER') {
      if (m[2]) o.owner = m[2];
    } else if (m[1] === 'FF_UNITY_MCP') {
      if (m[2]) o.mcp = m[2];
    } else if (m[1] === 'FF_DAEMON_GIT') {
      if (m[2]) o.git = m[2];
    } else if (m[1] === 'FF_DAEMON_SCOPE') {
      if (m[2]) o.scope = m[2];
    } else if (m[2]) o.root = m[2];
  }
  return o;
}

/**
 * A Mac's `ps -E -ww -o pid=,command=` line: the command line, then the environment, space-separated, so a value is a
 * run of non-space characters and the last mention wins (an argument that says FF_SESSION_ID=... comes before the
 * environment).
 */
export function macEnvLine(line: string): { pid: number; env: ProcEnv } | undefined {
  const m = /^\s*(\d+)\s+(.*)$/.exec(line);
  if (!m) return undefined;
  const env: ProcEnv = {};
  for (const x of m[2].matchAll(/(?:^|\s)(FF_SESSION_ID|FF_SANDBOX_ID|FF_MACHINE_ID|FF_WORKER_ROOT|FF_DAEMON_SCOPE|FF_FOR_PERSON|FF_TIMED_RUN|FF_UNITY_MCP|FF_DAEMON_GIT|FF_TEST_OWNER)=(\S+)/g)) Object.assign(env, envFrom([`${x[1]}=${x[2]}`]));
  return { pid: Number(m[1]), env };
}

/**
 * Windows: the environment block of other processes of this user, from their PEB (NtQueryInformationProcess, then
 * ReadProcessMemory of RTL_USER_PROCESS_PARAMETERS.Environment, x64 offsets 0x20, 0x80 and EnvironmentSize 0x3F0). A
 * 32-bit process, one of another user or one that refuses the read is skipped: nothing of it is ever ended for its owner.
 */
export const WIN_ENV_CS = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FFProcEnv {
  [StructLayout(LayoutKind.Sequential)]
  struct PBI { public IntPtr R1; public IntPtr Peb; public IntPtr R2a; public IntPtr R2b; public IntPtr Pid; public IntPtr R3; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref PBI p, int l, out int r);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int a, bool i, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr a, byte[] b, IntPtr s, out IntPtr r);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool IsWow64Process(IntPtr h, out bool w);
  static long Read8(IntPtr h, long a) { byte[] b = new byte[8]; IntPtr n; if (!ReadProcessMemory(h, new IntPtr(a), b, new IntPtr(8), out n)) return 0; return BitConverter.ToInt64(b, 0); }
  public static string Block(int pid) {
    if (IntPtr.Size != 8) return null;
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      bool wow;
      if (IsWow64Process(h, out wow) && wow) return null;
      PBI p = new PBI(); int r;
      if (NtQueryInformationProcess(h, 0, ref p, Marshal.SizeOf(typeof(PBI)), out r) != 0) return null;
      long pp = Read8(h, p.Peb.ToInt64() + 0x20);
      if (pp == 0) return null;
      long env = Read8(h, pp + 0x80);
      if (env == 0) return null;
      long size = Read8(h, pp + 0x3F0);
      if (size <= 0 || size > (1 << 22)) size = 65536;
      for (; size >= 4096; size /= 2) {
        byte[] buf = new byte[size]; IntPtr n;
        bool ok = ReadProcessMemory(h, new IntPtr(env), buf, new IntPtr(size), out n); if (ok || n.ToInt64() >= 4096) return Encoding.Unicode.GetString(buf, 0, (int)(n.ToInt64() & ~1L));
      }
      return null;
    } finally { CloseHandle(h); }
  }
}`;

export function winEnvScript(pids: number[], ci = false, unread = false, git = false): string {
  const list = pids.filter((p) => Number.isInteger(p) && p > 4).join(',');
  const ciTest = ci ? " -or $b.Contains('GITHUB_ACTIONS=') -or $b.Contains('RUNNER_TRACKING_ID=')" : '';
  const ciField = ci ? "; ci = ($b.Contains('GITHUB_ACTIONS=') -or $b.Contains('RUNNER_TRACKING_ID='))" : '';
  const gitTest = git ? " -or $b.Contains('FF_DAEMON_GIT=')" : '';
  const gitField = git ? "; git = $m['FF_DAEMON_GIT']" : '';
  // w5768: a block that could not be read, of a process that still runs, is named so a caller that ends processes spares it
  const unreadArm = unread ? " elseif (-not $b -and (Get-Process -Id $id -ErrorAction SilentlyContinue)) { [pscustomobject]@{ pid = [int]$id; unread = $true } }" : '';
  return [
    `Add-Type -TypeDefinition @'\n${WIN_ENV_CS}\n'@`,
    `$out = foreach ($id in @(${list || '0'})) { $b = $null; try { $b = [FFProcEnv]::Block([int]$id) } catch { }; if ($b -and ($b.Contains('FF_SESSION_ID=') -or $b.Contains('FF_FOR_PERSON=') -or $b.Contains('FF_TEST_OWNER=')${ciTest}${gitTest})) { $m = @{}; foreach ($kv in $b.Split([char]0)) { if ($kv -match '^(FF_SESSION_ID|FF_SANDBOX_ID|FF_MACHINE_ID|FF_WORKER_ROOT|FF_DAEMON_SCOPE|FF_FOR_PERSON|FF_TIMED_RUN|FF_UNITY_MCP|FF_DAEMON_GIT|FF_TEST_OWNER)=(.*)$') { $m[$matches[1]] = $matches[2] } }; [pscustomobject]@{ pid = [int]$id; session = $m['FF_SESSION_ID']; sandbox = $m['FF_SANDBOX_ID']; machine = $m['FF_MACHINE_ID']; root = $m['FF_WORKER_ROOT']; scope = $m['FF_DAEMON_SCOPE']; person = $m['FF_FOR_PERSON']; run = $m['FF_TIMED_RUN']; mcp = $m['FF_UNITY_MCP']; owner = $m['FF_TEST_OWNER']${ciField}${gitField} } }${unreadArm} }`,
    `@($out) | ConvertTo-Json -Compress`,
  ].join('\n');
}

/**
 * The FF variables of each process, as this platform lets them be read. `ci` (Windows only, w6217): also each process
 * whose environment holds GITHUB_ACTIONS or RUNNER_TRACKING_ID, marked `ci`, with or without FF variables.
 * `unread` (w5768): filled with each pid that still runs but whose environment could not be read (Linux: an error other
 * than the process being gone, such as EACCES; a Mac: a `ps -E` line with no environment; Windows: a live process whose
 * block was refused), and with it a failed `ps -E` throws. `owner` (w11174): a process that names no session but whose test
 * run or agent scope does is given that one, marked `by`; only the pass over the daemon's node asks for it. A caller that ends processes spares those (machine/workerCaps.ts).
 */
export async function readEnvs(platform: UnityPlatform, pids: number[], opts: { ci?: boolean; unread?: Set<number>; owner?: boolean; git?: boolean } = {}): Promise<Map<number, ProcEnv>> {
  const whose = (e: ProcEnv, pid: number): ProcEnv => {
    if (opts.owner) return withOwner(e, platform === 'linux' ? () => cgroupOf(pid) : undefined);
    delete e.owner;
    return e;
  };
  const out = new Map<number, ProcEnv>();
  if (!pids.length) return out;
  if (platform === 'linux') {
    for (const pid of pids) {
      try {
        const e = whose(envFrom(fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0')), pid);
        if (e.session || e.person || (opts.git && e.git)) out.set(pid, e);
      } catch (err) {
        // gone, or another user's: only a process that is gone (ENOENT, ESRCH) was read as having nothing
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ESRCH') opts.unread?.add(pid);
      }
    }
    return out;
  }
  if (platform === 'darwin') {
    const want = new Set(pids);
    const r = await run('ps', ['-x', '-E', '-ww', '-o', 'pid=,command='], { timeoutMs: 30_000 });
    if (opts.unread && r.code !== 0) throw new Error(`ps -E failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
    for (const line of r.stdout.split('\n')) {
      const x = macEnvLine(line);
      if (x) x.env = whose(x.env, x.pid);
      if (x && want.has(x.pid) && (x.env.session || x.env.person || (opts.git && x.env.git))) out.set(x.pid, x.env);
      // ps shows no environment for a process it may not read: every tool of a worker carries HOME or PATH
      else if (x && want.has(x.pid) && !/\s(HOME|PATH)=/.test(line)) opts.unread?.add(x.pid);
    }
    return out;
  }
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', winEnvScript(pids, !!opts.ci, !!opts.unread, !!opts.git)], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`reading process environments failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
  for (const x of parsePsJson<{ pid: number; session?: string; sandbox?: string; machine?: string; root?: string; scope?: string; person?: string; run?: string; mcp?: string; git?: string; owner?: string; ci?: boolean; unread?: boolean }>(r.stdout, 'the Windows process environments')) {
    if (x.unread) opts.unread?.add(Number(x.pid));
    else if (opts.ci && x.ci) out.set(Number(x.pid), { ...(x.session ? { session: x.session } : {}), ...(x.root ? { root: x.root } : {}), ci: true });
    else if (x.session || x.person || (opts.git && x.git)) out.set(Number(x.pid), { ...(x.session ? { session: x.session } : {}), ...(x.sandbox ? { sandbox: x.sandbox } : {}), ...(x.machine ? { machine: x.machine } : {}), ...(x.root ? { root: x.root } : {}), ...(x.scope ? { scope: x.scope } : {}), ...(x.person ? { person: x.person } : {}), ...(x.run ? { run: x.run } : {}), ...(x.mcp ? { mcp: x.mcp } : {}), ...(x.git ? { git: x.git } : {}) });
    else if (opts.owner && x.owner) {
      const e = whose({ owner: x.owner }, Number(x.pid));
      if (e.session) out.set(Number(x.pid), e);
    }
  }
  return out;
}

/** Windows (w11487): RUNNER_TEMP of those of `pids` whose environment holds one: a CI job's process, and which runner's. */
export function winRunnerTempsScript(pids: number[]): string {
  const list = pids.filter((p) => Number.isInteger(p) && p > 4).join(',');
  return [
    `Add-Type -TypeDefinition @'\n${WIN_ENV_CS}\n'@`,
    `foreach ($id in @(${list || '0'})) { $b = $null; try { $b = [FFProcEnv]::Block([int]$id) } catch { }; if ($b) { foreach ($kv in $b.Split([char]0)) { if ($kv -match '^RUNNER_TEMP=(.+)$') { "$id $($matches[1])"; break } } } }`,
    `'read'`,
  ].join('\n');
}

/** What winRunnerTempsScript printed; it throws when the script did not get to its end. */
export function parseRunnerTemps(stdout: string): Map<number, string> {
  if (!/^read\s*$/m.test(stdout)) throw new Error('the reading of the environments did not finish');
  return new Map([...stdout.matchAll(/^(\d+) (.+?)\s*$/gm)].map((m) => [Number(m[1]), m[2]]));
}

export async function readRunnerTemps(pids: number[]): Promise<Map<number, string>> {
  if (!pids.length) return new Map();
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', winRunnerTempsScript(pids)], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`exit ${r.code}: ${r.stderr.trim().slice(0, 200)}`);
  return parseRunnerTemps(r.stdout);
}

/** A session's shell records, and the live hosts they are verified against; the daemon reads both off its event loop. */
type ShellGroupsOf = (session: string) => ShellGroup[] | Promise<ShellGroup[]>;
type ShellHosts = { tracker: ShellGroupTracker; hosts: KnownSessionHost[] };
type ShellHostsOf = () => ShellHosts | Promise<ShellHosts>;

/** Every lease file under the slot roots. */
export function readLeases(roots: string[]): PlayerLease[] {
  const out: PlayerLease[] = [];
  for (const root of roots) {
    let slots: string[] = [];
    try {
      slots = fs.readdirSync(root).filter((n) => /^slot[\w-]*$/i.test(n));
    } catch {
      continue;
    }
    for (const slot of slots) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(path.join(root, slot, 'leases')).filter((n) => n.endsWith('.json'));
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          const l = JSON.parse(fs.readFileSync(path.join(root, slot, 'leases', f), 'utf8'));
          out.push({ slot, pid: Number(l.pid), host: l.host, time: Number(l.time), ...(l.session ? { session: String(l.session) } : {}), ...(l.sandbox ? { sandbox: String(l.sandbox) } : {}) });
        } catch {
          // being written, or unreadable: player_slots.py drops it too
        }
      }
    }
  }
  return out;
}

/** The facts the reaper reads on the real machine (start times and CPU as unityReaper.ts reads them). */
export const realInspect = (platform: UnityPlatform) => (pids: number[]) => inspectProcs(platform, [...new Set(pids)].filter((p) => p > 0));

/** The three process reads a worker's ff-leftovers makes: the process list, the FF_* variables, start time and CPU. */
export interface ProcReaders {
  procs: () => Promise<Proc[]>;
  envs: (pids: number[]) => Promise<Map<number, ProcEnv>>;
  inspect: (pids: number[]) => Promise<ProcFacts[]>;
}

/** The reads run here, with this machine's own `ps` (Linux /proc, Windows CIM). */
export const localReaders = (platform: UnityPlatform): ProcReaders => ({ procs: async () => (await import('./unity.ts')).realDeps(platform).procs(), envs: (pids) => readEnvs(platform, pids), inspect: realInspect(platform) });

/**
 * This machine's readers for a worker (w5397): its own `ps` first, and when the worker fence refuses that setuid program,
 * the daemon's answers through the mailbox (machine/procsBroker.ts). Unfenced, nothing changes. `local` and `ask` are
 * for tests.
 */
export function workerReaders(platform: UnityPlatform, mailbox: string, local: ProcReaders = localReaders(platform), ask: typeof askDaemon = askDaemon, who: ProcsWho | undefined = whoAsks()): ProcReaders {
  const by = who ? { who } : {};
  return {
    procs: () => orDaemon(local.procs, () => ask<Proc[]>(mailbox, { op: 'procs', ...by })),
    envs: (pids) => orDaemon(() => local.envs(pids), async () => new Map(await ask<[number, ProcEnv][]>(mailbox, { op: 'env', pids, ...by }))),
    inspect: (pids) => orDaemon(() => local.inspect(pids), () => ask<ProcFacts[]>(mailbox, { op: 'inspect', pids, ...by })),
  };
}

/** This process as the daemon's asker (w5558): its session (FF_SESSION_ID) and pid; none outside a worker. */
export function whoAsks(e: NodeJS.ProcessEnv = process.env, pid = process.pid): ProcsWho | undefined {
  const session = e.FF_SESSION_ID;
  return session ? { session, pid } : undefined;
}

/**
 * The machine's processes for the clean-up's KEEP checks (slotContext: does anyone build in, play from or run in this
 * slot, sandbox or runner folder?), the one worker read that needs more than the worker's own processes (w5558).
 * Unfenced: this machine's whole list, as before. Fenced: the daemon's census, the command lines that name the install
 * folder or an agent's host, with no environment.
 */
export function workerCensus(platform: UnityPlatform, mailbox: string, local: ProcReaders = localReaders(platform), ask: typeof askDaemon = askDaemon, who: ProcsWho | undefined = whoAsks()): () => Promise<Proc[]> {
  return () => orDaemon(local.procs, () => ask<Proc[]>(mailbox, { op: 'census', ...(who ? { who } : {}) }));
}

/** What one fenced worker may see (w5558). */
export interface ProcsScope {
  /** The session's processes, what they run (no other session's), and the parents of those. */
  procs: Proc[];
  /** The environments of the session's processes and what they run, its shells' process groups filled in; no other. */
  env: Map<number, ProcEnv>;
  /** The whole machine's list, for the census; never answered as it is. */
  all: Proc[];
}

/**
 * The asking worker's view of the machine (w5558; procsBroker.ts's header): refused unless `who.pid` runs and the nearest
 * process on its parent chain that carries a session carries `who.session`. Then the processes with that session (by
 * FF_SESSION_ID, or by the session's shell records for an Apple program whose environment reads empty, w5401), everything
 * under them that carries no other session, and the parents of those (the agent's host; launchd for an orphan) without
 * their environment, unless one carries another session.
 */
export async function sessionScope(
  who: ProcsWho,
  readers: ProcReaders,
  groups: ShellGroupsOf = () => [],
  verify?: ShellHostsOf,
): Promise<ProcsScope> {
  const all = await readers.procs();
  const byPid = new Map(all.map((p) => [p.pid, p]));
  if (!byPid.has(who.pid)) throw new Error(`process ${who.pid} is not running: the daemon answers a worker only about its own processes`);
  const env = await withShellGroups(
    all,
    await readers.envs(all.map((p) => p.pid)),
    await groups(who.session),
    (pids) => readers.inspect(pids),
    verify ? { verify: { ...(await verify()), allProcs: all } } : undefined,
  );
  let claimed: string | undefined;
  const seen = new Set<number>();
  for (let x = byPid.get(who.pid); x && !seen.has(x.pid) && !claimed; x = byPid.get(x.ppid)) {
    seen.add(x.pid);
    claimed = env.get(x.pid)?.session;
  }
  if (claimed !== who.session) throw new Error(`process ${who.pid} is not of session ${who.session}: the daemon answers a worker only about its own processes`);
  const kids = new Map<number, number[]>();
  for (const p of all) if (p.ppid !== p.pid) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid]);
  const theirs = (pid: number) => {
    const s = env.get(pid)?.session;
    return s !== undefined && s !== who.session;
  };
  const own = new Set<number>();
  const q = all.filter((p) => env.get(p.pid)?.session === who.session).map((p) => p.pid);
  while (q.length) {
    const x = q.pop()!;
    if (own.has(x)) continue;
    own.add(x);
    for (const k of kids.get(x) ?? []) if (!own.has(k) && !theirs(k)) q.push(k);
  }
  const shown = new Set(own);
  for (const pid of own) {
    const pp = byPid.get(pid)!.ppid;
    if (byPid.has(pp) && !theirs(pp)) shown.add(pp);
  }
  return { procs: all.filter((p) => shown.has(p.pid)), env: new Map([...env].filter(([pid]) => own.has(pid))), all };
}

/** The commits of the cached players in the install folder: a build names its player by commit alone (w11176). */
export function cachedCommits(root: string | undefined): string[] {
  try {
    return root ? [...new Set(fs.readdirSync(path.join(root, 'player-cache')).filter((n) => PLAYER_CACHE_ENTRY.test(n)).map((n) => n.slice(0, 40).toLowerCase()))] : [];
  } catch {
    return [];
  }
}

/** A command line the census shows (w5558): one that names the install folder `root` (either slash, any case), one of its cached players' `commits`, or an agent's host. */
export function censusLine(cmd: string, root: string | undefined, commits: readonly string[] = []): boolean {
  if (AGENT_HOST.test(cmd)) return true;
  if (commits.length) {
    const low = cmd.toLowerCase();
    if (commits.some((c) => low.includes(c))) return true;
  }
  const n = (s: string) => s.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
  const r = root ? n(root).replace(/\/+$/, '') : '';
  return r.length > 1 && n(cmd).includes(`${r}/`);
}

/**
 * The daemon's answer to a fenced worker's ask (machine/procsBroker.ts): the same reads, run outside the fence, each
 * limited to the asking worker's own processes (w5558, sessionScope); the census for the clean-up's KEEP checks.
 * `root`: the install folder the census lines must name; `groups`: a session's shell records (machine/shellGroups.ts).
 */
export function answerProcsAsk(
  platform: UnityPlatform,
  readers: ProcReaders = localReaders(platform),
  o: { root?: string; groups?: ShellGroupsOf; verify?: ShellHostsOf } = {},
) {
  return async (a: ProcsAsk): Promise<unknown> => {
    if (!a.who) throw new Error('the ask names no session: the daemon answers a worker only about its own processes');
    const scope = await sessionScope(a.who, readers, o.groups, o.verify);
    // Without the install folder the census would miss what uses it, and the clean-up would take that for idle: no answer.
    if (a.op === 'census' && !o.root) throw new Error('the daemon knows no install folder to take a census of');
    const commits = a.op === 'census' ? cachedCommits(o.root) : [];
    if (a.op === 'census') return scope.all.filter((p) => censusLine(p.cmd, o.root, commits)).map((p) => ({ pid: p.pid, ppid: p.ppid, cmd: p.cmd, ...(p.pgid !== undefined ? { pgid: p.pgid } : {}) }));
    if (a.op === 'procs') return scope.procs;
    if (a.op === 'env') return (a.pids ?? []).filter((pid) => scope.env.has(pid)).map((pid) => [pid, scope.env.get(pid)!]);
    const shown = new Set(scope.procs.map((p) => p.pid));
    const asked = (a.pids ?? []).filter((pid) => shown.has(pid));
    return asked.length ? readers.inspect(asked) : [];
  };
}

// ---------------------------------------------------------------- ff-leftovers: a worker's own teardown

const SHELL = /^(bash|sh|zsh|dash|fish|cmd|powershell|pwsh)$/i;

/**
 * What a worker started that still runs (the `ff-leftovers` command, w1197): the processes carrying its own session id,
 * not its own chain (this command, its shell, claude, the agent host), not the agent process itself, not what claude runs
 * for itself (its MCP servers: the non-shell children of that chain and of the agent) and not an interactive editor or
 * what it started. Background jobs (a shell claude keeps for a background task, or one reparented to init) are in it.
 *
 * The chain alone is not enough on Windows (w1219: three workers' `ff-leftovers end` ended their own claude.exe, exit
 * code 1): Git Bash's fork+exec leaves each MSYS program a Windows parent that has already exited, so the walk up from
 * this command stopped at the shim's sh.exe and claude, its shells and its MCP servers all looked like leftovers. So the
 * agent process is also found from the environment: the session's root, a process carrying the session whose live
 * parent (its agent host) does not. `callers`: more pids the chain is walked up from (the shim's MSYS parents, by their
 * Windows pids); `born`: start times, so a parent pid Windows reused for a newer process is no parent.
 */
export function ownLeftovers(session: string, procs: Proc[], env: Map<number, ProcEnv>, selfPid: number, platform: UnityPlatform, o: { callers?: number[]; born?: (pid: number) => number | undefined; tempRoot?: string; msys?: Map<number, number> } = {}): Proc[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  // A process's children: by its Windows parent, and on Windows also by its MSYS parent (the shim's map), since a Git Bash
  // program's Windows parent is a fork that has exited. A child older than its parent is a reused pid's, no child.
  const kids = new Map<number, number[]>();
  const link = (parent: number, child: number) => {
    if (parent === child) return;
    const b = o.born?.(child);
    const pb = o.born?.(parent);
    if (b !== undefined && pb !== undefined && pb > b + 2_000) return;
    kids.set(parent, [...(kids.get(parent) ?? []), child]);
  };
  for (const p of procs) link(p.ppid, p.pid);
  // The links what this session started is found by (the Windows block below), which must be real ancestry (w4336): by
  // Windows parent only when the parent is no younger than the child, and by MSYS parent only when the child has no live
  // Windows parent of its own. The shim's MSYS map gives each MSYS program's Windows pid as Git Bash's /proc remembers
  // it; a program that has exited (or a stale /proc entry) leaves a pid Windows may give to anything since, and with no
  // start time to tell (only the session's own processes were timed) that link took a person's process for the session's
  // child: on BEAST, 2026-11-15, four `firefox.exe -contentproc` tabs of Ben's own Firefox were listed and ended this way,
  // while their live parent, his main firefox.exe, was not.
  const realKids = new Map<number, number[]>();
  const older = (parent: number, child: number) => {
    const b = o.born?.(child);
    const pb = o.born?.(parent);
    // Where start times were read (the command reads them for every process), one missing is no proof of a link.
    if (o.born && (b === undefined || pb === undefined)) return false;
    return b === undefined || pb === undefined || pb <= b + 2_000;
  };
  const liveParent = (child: number) => {
    const c = byPid.get(child);
    const parent = c && c.ppid !== c.pid ? byPid.get(c.ppid) : undefined;
    return parent && older(parent.pid, child) ? parent : undefined;
  };
  const realLink = (parent: number, child: number) => {
    if (parent === child || !byPid.has(parent) || !older(parent, child)) return;
    realKids.set(parent, [...(realKids.get(parent) ?? []), child]);
  };
  for (const p of procs) realLink(p.ppid, p.pid);
  for (const [child, parent] of o.msys ?? []) if (byPid.has(child) && byPid.get(child)!.ppid !== parent && !liveParent(child)) realLink(parent, child);
  const chain = new Set<number>();
  for (const from of [selfPid, ...(o.callers ?? [])]) {
    for (let x = byPid.get(from); x && !chain.has(x.pid); x = byPid.get(x.ppid)) chain.add(x.pid);
    chain.add(from);
  }
  const ours = (pid: number) => env.get(pid)?.session === session;
  for (const p of procs) {
    const parent = byPid.get(p.ppid);
    if (!ours(p.pid) || !parent || parent.pid === p.pid || ours(parent.pid)) continue;
    // Orphans are reparented to init, launchd or a user's systemd: that is no agent host.
    if (platform !== 'win32' && (p.ppid <= 1 || INIT.test(parent.cmd))) continue;
    // Nor is a shell (w3637): on Windows a Git Bash script that started a native program in the background (`python
    // bench_queue.py timed ... &`) lives on as that program's parent with no environment the reader sees, so the program
    // looked like the agent itself and was never listed (BEAST, 2026-11-08: pid 52636 kept waiting after "None is left").
    if (SHELL.test(programOf(parent, platform))) continue;
    const born = o.born?.(p.pid);
    const parentBorn = o.born?.(parent.pid);
    if (born !== undefined && parentBorn !== undefined && parentBorn > born + 2_000) continue;
    chain.add(p.pid);
  }
  const out = new Set<number>();
  const skip = new Set<number>();
  const sub = (root: number, into: Set<number>) => {
    const q = [root];
    while (q.length) {
      const x = q.pop()!;
      if (into.has(x) || chain.has(x)) continue;
      into.add(x);
      q.push(...(kids.get(x) ?? []));
    }
  };
  // What the worker's own chain (claude, its host: the members carrying its session, not init or a terminal) runs that is
  // not a shell: its MCP servers.
  const own = new Set([...chain].filter(ours));
  for (const p of procs) if (own.has(p.ppid) && !chain.has(p.pid) && !SHELL.test(programOf(p, platform))) sub(p.pid, skip);
  // What this command's own shells run beside it (the shells from it up to the agent): a pipeline's `tail` or `while read`
  // subshell, never a background job. A pipeline element bash has forked and not yet exec'd still reads as a shell with
  // the session, so without this a loaded machine's `ff-leftovers end | tail` ended its own tail (w1758: CI's
  // "status=0 Terminated", the list lost with it).
  const command = new Set<number>();
  for (const from of [selfPid, ...(o.callers ?? [])]) {
    command.add(from);
    for (let x = byPid.get(byPid.get(from)?.ppid ?? -1); x && !command.has(x.pid) && SHELL.test(programOf(x, platform)); x = byPid.get(x.ppid)) command.add(x.pid);
  }
  for (const c of command) for (const k of kids.get(c) ?? []) if (!chain.has(k)) sub(k, skip);
  for (const u of unityProcesses(procs, platform)) if (u.kind === 'interactive') sub(u.pid, skip);
  // w4047: what the worker started for a person (`ff-leftovers launch`) and what that runs.
  for (const p of procs) if (forPerson(env.get(p.pid))) sub(p.pid, skip);
  for (const p of procs) if (!chain.has(p.pid) && !skip.has(p.pid) && ours(p.pid)) out.add(p.pid);
  // On Windows a Git Bash program shows no environment, and a background task stopped with TaskStop leaves its script's
  // bash and what that runs with parents that have exited (w4000: lothdesktop, 2026-11-12, `bash $TMPDIR/checks.sh` and its
  // `cargo run` kept running after "None is left", w3998 and w3980). So there a process whose command line names this
  // session's temp folder (and no other's) is the session's, and so is everything under one of the session's processes,
  // by Windows or MSYS parent, that carries no other session.
  if (platform === 'win32') {
    const theirs = (pid: number) => env.get(pid)?.session !== undefined && !ours(pid);
    const named = (p: Proc) => (tempSessionOf(p.cmd, o.tempRoot, platform) ?? tempSessionInArgs(p.cmd, o.tempRoot, platform)) === session;
    const q = procs.filter((p) => !chain.has(p.pid) && !skip.has(p.pid) && !theirs(p.pid) && named(p)).map((p) => p.pid);
    q.push(...out);
    while (q.length) {
      const x = q.pop()!;
      out.add(x);
      for (const c of realKids.get(x) ?? []) if (!out.has(c) && !chain.has(c) && !skip.has(c) && !theirs(c) && byPid.has(c)) q.push(c);
    }
    // w4336: never a process a person started, nor what it runs: one whose live ancestry reaches the desktop shell
    // (explorer.exe: the taskbar, the Start menu, a double-click) or a program started for a person (FF_FOR_PERSON)
    // before it reaches any worker's process (FF_SESSION_ID). A file of the worker's opened by hand (Notepad on a log in
    // its temp folder) names the folder but is the person's; so is a tab of a browser they started.
    for (const pid of [...out]) if (personStarted(pid, procs, env, liveParent)) out.delete(pid);
  }
  return procs.filter((p) => out.has(p.pid));
}

/** The desktop shell, which starts what a person starts by hand (w4336). */
const DESKTOP_SHELL = /^explorer(\.exe)?$/i;

/**
 * w4336: whether a Windows process is a person's: its live ancestry (each parent no younger than its child) reaches
 * explorer.exe or a program started for a person (`ff-leftovers launch`) before any process carrying FF_SESSION_ID.
 */
export function personStarted(pid: number, procs: Proc[], env: Map<number, ProcEnv>, parentOf: (pid: number) => Proc | undefined): boolean {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const seen = new Set<number>();
  for (let x = byPid.get(pid); x && !seen.has(x.pid) && seen.size < 64; x = parentOf(x.pid)) {
    seen.add(x.pid);
    const e = env.get(x.pid);
    if (forPerson(e)) return true;
    if (e?.session) return false;
    if (DESKTOP_SHELL.test(programOf(x, 'win32'))) return true;
  }
  return false;
}

/** The Windows pids the shim found for its MSYS parents (FF_LEFTOVERS_CALLERS, space-separated). */
export const callerPids = (v: string | undefined) => (v ?? '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);

/** The facts the daemon wrote for `folders` and `check` (FF_CLEANUP_FACTS, set by the shim); undefined when missing or unreadable. */
export function readCleanupFacts(file: string | undefined): CleanupFacts | undefined {
  if (!file) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as CleanupFacts;
  } catch {
    return undefined;
  }
}

/** One path for `check`: by the ledger, and inside a finished worker's kept folder by its rebuildable bulk (w2223). */
async function checkPath(p: string, facts: CleanupFacts, now: number, published: ReturnType<typeof readPublished>, slots?: SlotContext): Promise<Pick<FolderRow, 'verdict' | 'why'>> {
  const r = await judgeWithGit(p, facts, now, slots);
  if (r.kind === 'slot-cache' && process.platform === 'darwin' && fs.existsSync(p)) {
    try {
      const [priv, sz] = await Promise.all([apfsPrivateBytes([p]), freeableBytes([p])]);
      const pBytes = priv?.[0];
      const logical = sz.together.bytes;
      if (typeof pBytes === 'number' && logical > 0) {
        const shared = Math.max(0, logical - pBytes);
        const fmt = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);
        return { verdict: r.verdict, why: `${r.why} [measured APFS: ${fmt(pBytes)} private, ${fmt(shared)} shared with clones, ${fmt(logical)} logical]` };
      }
    } catch {
      // best-effort annotation only
    }
  }
  if (r.verdict === 'keep' && slots) {
    // w11174: whatever else keeps it, say which program runs in it: that is what a clean-up has to wait for.
    const runs = r.why.includes('a program runs in it now') ? undefined : await runningIn(p, slots);
    if (runs?.startsWith('a program')) return { ...r, why: `${r.why}; ${runs}` };
  }
  if (r.verdict === 'delete' || r.kind !== 'session-temp' || !facts.tempRoot) return r;
  const name = norm(p).slice(norm(facts.tempRoot).length + 1).split('/')[0]!;
  const dir = path.join(facts.tempRoot, name);
  const sid = /^ffa-([\w-]+)$/i.exec(name)?.[1];
  if (!sid || norm(dir) === norm(p) || !finishedSession(sid, facts)) return r;
  const bulk = (await finishedRows(dir, facts, { now, published, slots })).filter((b) => b.verdict === 'delete' && within(p, b.path));
  return bulk[0] ?? r;
}

/**
 * `ff-leftovers folders` and `ff-leftovers check <path>...` (w1379): a clean-up worker's deletes judged by the ledger. `folders`
 * lists every folder a clean-up could take under the install folder with its owner, KEEP or DELETE and why; `check` judges
 * given paths and exits 1 when any is to be kept. Whatever is not provably closed or ownerless is kept, and so is a folder
 * holding a git repo with uncommitted changes, commits on no remote or a stash (w1387), as the portal's own clean-up keeps it.
 */
/**
 * The processes a slot verdict may look at: all of them but this `ff-leftovers` and the chain that ran it (w3204). On
 * LothDesktop, 2026-11-06, `ff-leftovers check V:/ffw/players/slot1-1` answered KEEP "a running process plays from it" for
 * every slot, one that did not exist included: the process naming the slot was the check itself (node ... leftovers.ts
 * check <slot>) and the shells that ran it, while `folders`, whose command line names no slot, said DELETE. The chain is
 * this pid's parents by ppid, and the MSYS parents the shim found (FF_LEFTOVERS_CALLERS), whose Windows ppid can be lost.
 */
/**
 * Processes other than the check itself and its ancestor shells (w5235): an FFU runner's job is found by its
 * Runner.Worker's pid and parent. The chain is this pid's parents by ppid, and the MSYS parents the shim found
 * (FF_LEFTOVERS_CALLERS), whose Windows ppid can be lost.
 */
export function slotProcList(procs: Proc[], self: number, callers: number[] = []): Proc[] {
  const by = new Map(procs.map((p) => [p.pid, p]));
  const skip = new Set<number>(callers);
  for (let pid: number | undefined = self, n = 0; pid && pid > 1 && !skip.has(pid) && n < 64; n++) {
    skip.add(pid);
    pid = by.get(pid)?.ppid;
  }
  for (const c of callers) for (let pid: number | undefined = by.get(c)?.ppid, n = 0; pid && pid > 1 && !skip.has(pid) && n < 64; n++) {
    skip.add(pid);
    pid = by.get(pid)?.ppid;
  }
  // w11174: a pipeline's other subshells (`ff-leftovers check <path> | head`) carry their shell's own command line, path included.
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) {
      if (skip.has(p.pid) || !skip.has(p.ppid)) continue;
      // Or the filter its output goes to (`| grep <path>`), which only reads. Not tee: that one writes where it says.
      const filter = p.ppid !== self && /^(\S*\/)?(grep|egrep|fgrep|rg|head|tail|less|more|cat|wc|sort|uniq|cut|jq|sed|awk|gawk|mawk)(\s|$)/.test(p.cmd) && SHELL.test(path.posix.basename((by.get(p.ppid)?.cmd ?? '').split(/\s/)[0]!));
      if (p.cmd !== by.get(p.ppid)?.cmd && !filter) continue;
      skip.add(p.pid);
      grew = true;
    }
  }
  return procs.filter((p) => !skip.has(p.pid));
}

/** The player slots' context for `folders`, `check` and `remove-slot` (w2796): this host, live pids and the running processes' command lines. */
export async function slotContext(o: { procs?: () => Promise<Proc[]>; places?: () => Promise<ProcPlace[] | undefined>; self?: number; callers?: number[]; session?: string } = {}): Promise<SlotContext> {
  const platform: UnityPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin';
  const list = o.procs ?? workerCensus(platform, procsMailbox(slotsDir(), process.env.FF_SANDBOX_ID));
  const all = await list().catch(() => undefined);
  const procList = all && slotProcList(all, o.self ?? process.pid, o.callers ?? callerPids(process.env.FF_LEFTOVERS_CALLERS));
  const procs = procList?.map((p) => p.cmd);
  const self = o.session ?? process.env.FF_SESSION_ID;
  // w9081: where the processes work, read once when a sandbox's Library entry asks (projectHolder), the caller's own left out.
  let placesRead: Promise<ProcPlace[] | undefined> | undefined;
  const pids = procList && new Set(procList.map((p) => p.pid));
  const readPlaces = () => (placesRead ??= (o.places ?? procPlaces)());
  const places = () => readPlaces().then((p) => (p && pids ? p.filter((x) => pids.has(x.pid)) : p));
  const own = new Set([o.self ?? process.pid, ...(o.self === undefined ? [process.ppid] : []), ...(o.callers ?? callerPids(process.env.FF_LEFTOVERS_CALLERS)), ...(all ?? []).filter((p) => !pids?.has(p.pid)).map((p) => p.pid)]);
  const allPlaces = () => readPlaces().then((p) => p?.filter((x) => !own.has(x.pid)));
  return { host: os.hostname().toLowerCase(), alive: isAlive, procs, ...(procList ? { procList, places, allPlaces } : {}), ...(self ? { self } : {}), ...(all ? { hosts: hostSessionsIn(all.map((p) => p.cmd)) } : {}) };
}

/** An agent's host command line, with its session (hostSessionsIn, censusLine). */
const AGENT_HOST = /agentHost\.ts["']?\s+["']?.*?[\\/]hosts[\\/]([\w-]+)["']?\s*$/i;

/** The sessions whose agent host runs, from command lines: `node ... agentHost.ts <app>/hosts/<session>` (machine/daemon.ts hostedSession, w3217). */
export function hostSessionsIn(cmds: string[]): string[] {
  const out = new Set<string>();
  for (const c of cmds) {
    const m = AGENT_HOST.exec(c);
    if (m) out.add(m[1]!);
  }
  return [...out];
}

/**
 * `ff-leftovers remove-slot <slot>...` (w3204): empty an idle player slot, the supported way. Before it a clean-up that
 * `folders` told to delete a slot had only rm (w3201). Each path must be a slot folder itself (<root>/players/slotK-P),
 * judged DELETE as `check` judges it: refused while a lease lives, a fill runs or a process names the slot. Then, as
 * player_slots.py prune empties a slot: its player/ is renamed aside (on Windows a running player's open files refuse the
 * rename), the verdict is taken again (a launch that leased it meanwhile puts the folder back), and the renamed copy,
 * slot.json and the dead lease files go. The folder and leases/ stay, so the slot's path, and its firewall rule, are
 * kept. Not under the pool's lock (player_slots.py pool_mutex is an msvcrt/flock byte lock Node cannot take): the
 * second look is the guard, a guess that a launch's lease or "filling" marker lands before it copies into player/.
 */
/**
 * The slot folder an argument names (w3217): a bare name as `check` and player_slots.py print it (`slot3-0`, or
 * `players/slot3-0`) is the install's own slot; a path, forward or backslash, is taken as given. In w3213 a clean-up's
 * `remove-slot slot3-0` resolved against its working folder and every slot was refused.
 */
export function slotPathOf(a: string, root: string | undefined): string {
  const bare = /^(?:players[\\/])?(slot[\w-]+)[\\/]?$/i.exec(a.trim());
  if (bare && root) return path.join(root, 'players', bare[1]!);
  return path.resolve(a.trim());
}

/**
 * w11176: why a player slot's player/ could not be moved aside. "A running player may hold its files" was said for every EPERM;
 * measured on LothDesktop (2026-12-24): `players/` carries Windows' Medium integrity label with no-write-up and an agent runs at
 * Low integrity (whoami /groups S-1-16-4096), so Windows refuses it with nothing running, while the daemon (Medium) may. So: a
 * program that runs from or works in the slot is named; else a slot this process cannot write says so (`fence`, the code of
 * fenceRefusesRemove); else only the code is said.
 */
export function slotMoveWhy(code: string, slotDir: string, o: { fence?: string; places?: readonly ProcPlace[] }): string {
  const roots = [slotDir, realOf(slotDir)];
  const holder = o.places?.find((x) => [x.exe, x.cwd].some((q) => !!q && roots.some((r) => within(q, r))));
  if (holder) return `its player/ could not be moved aside (${code}): process ${holder.pid} ${holder.exe && roots.some((r) => within(holder.exe!, r)) ? `runs from it (${holder.exe})` : `works in it (${holder.cwd})`}`;
  if (o.fence) return slotFenceWhy(o.fence);
  return `its player/ could not be moved aside (${code}): no running program was found that uses the slot; the FF Factory daemon's own pass tries it again by the same rules (rule player-slot)`;
}

/** w11176: fenceRefusedWhy for a player slot, with the reason as measured and the wait of the daemon's rule. */
export function slotFenceWhy(code: string, platform: NodeJS.Platform = process.platform): string {
  const why = platform === 'win32'
    ? 'Windows lets an agent, which runs at Low integrity, neither rename nor delete a folder labelled Medium, as the player slots are'
    : "this agent's write fence, or the folder's own rights, refuse it";
  return `this process cannot write in the slot (${code}: ${why}), so nothing was touched; no program needs to be holding it. The FF Factory daemon can, and its own pass empties the slot once nothing in it changed for ${OWN_LEFTOVER_DEFAULTS.slotUntouchedHours} h, sooner when the disk is low (rule player-slot, w11176)`;
}

const realOf = (p: string): string => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
};

export async function removeSlots(args: string[], facts: CleanupFacts | undefined, now: number, out: (s: string) => void, slots: () => Promise<SlotContext>, o: { home?: string; log?: string; fence?: (p: string) => string | undefined } = {}): Promise<number> {
  if (!args.length) {
    out('usage: ff-leftovers remove-slot <player slot folder>...\n');
    return 2;
  }
  const bad = factsProblem(facts, now);
  let refused = 0;
  const no = (a: string, why: string) => {
    refused++;
    out(`KEEP    ${a}\n        not removed: ${why}\n`);
  };
  for (const a of args) {
    const p = slotPathOf(a, facts?.root);
    if (bad) {
      no(a, bad);
      continue;
    }
    const home = o.home ?? (process.env.USERPROFILE || os.homedir());
    if (!onInstallDrive(p, facts!.root!) || inNeverGames(p, home)) {
      no(a, `not a player slot: off this computer's install drive ${driveLabel(facts!.root!)}, or the game's AppData folder (w1755)`);
      continue;
    }
    const first = judgePath(p, facts!, now, await slots());
    const slotDir = path.join(facts!.root!, 'players', path.basename(p));
    if (first.kind !== 'player-slot' || norm(slotDir) !== norm(p)) {
      // A backslash path a shell ate (V:ffwplayersslot3-0, or V:\ffw\players$s from "\$s"): say what reached the tool.
      const lost = /^[a-z]:[^\\/]/i.test(a) || a.includes('$') ? ` (it reached the tool as "${a}": a shell ate its backslashes or a variable; quote the path, use forward slashes, or give the slot name as check prints it, slot3-0)` : '';
      no(a, `not a player slot folder (<install>/players/slot<K>-<P>, or its name slot<K>-<P>); remove-slot takes the slot itself, nothing else${lost}`);
      continue;
    }
    if (!fs.existsSync(p)) {
      no(a, 'no such slot');
      continue;
    }
    if (first.verdict !== 'delete') {
      no(a, first.why);
      continue;
    }
    const player = path.join(p, 'player');
    const trash = path.join(p, `trash-${Math.floor(now / 1000)}-${process.pid}`);
    let moved = false;
    // w11176: asked before anything moves, as `remove` asks for every other folder (w9768).
    const fence = (o.fence ?? fenceRefusesRemove)(p);
    if (fence) {
      no(a, slotMoveWhy(fence, p, { fence, places: await (await slots()).places?.().catch(() => undefined) }));
      continue;
    }
    if (fs.existsSync(player)) {
      try {
        fs.renameSync(player, trash);
        moved = true;
      } catch (e) {
        no(a, slotMoveWhy((e as NodeJS.ErrnoException).code ?? (e as Error).message, p, { places: await (await slots()).places?.().catch(() => undefined) }));
        continue;
      }
    }
    const again = judgePath(p, facts!, now, await slots());
    if (again.verdict !== 'delete') {
      if (moved) fs.renameSync(trash, player);
      no(a, `${again.why} (seen after its player/ was moved aside; put back)`);
      continue;
    }
    const trashes = fs.readdirSync(p).filter((n) => n.startsWith('trash-')).map((n) => path.join(p, n));
    // w5168: what the delete frees, not each link's size (a slot's files are hard links to a build that still exists).
    const { together: size } = await freeableBytes(trashes).catch(() => ({ together: { bytes: 0, freed: 0 } }));
    for (const t of trashes) fs.rmSync(t, { recursive: true, force: true });
    fs.rmSync(path.join(p, 'slot.json'), { force: true });
    const leases = path.join(p, 'leases');
    for (const n of fs.existsSync(leases) ? fs.readdirSync(leases).filter((x) => x.endsWith('.json')) : []) fs.rmSync(path.join(leases, n), { force: true });
    out(`REMOVED ${a}\n        ${freedText(size)}; the folder stays empty, the next launch fills it again\n`);
    if (o.log) logRemoval(o.log, now, p, size.freed, first.why, out);
  }
  return refused ? 1 : 0;
}

/**
 * `ff-leftovers remove <path>...` (w4394): delete a folder (or file) that `check` judges DELETE, the supported way. On the m3,
 * 2026-11-16, w4391's clean-up found tmp/ffa-0fed07fc (18 GB) and tmp/ffa-5a411a7b (18 MB) both DELETE and had no route to
 * delete them: ff-leftovers had only remove-slot, and the harness denied a plain `rm -rf`, as it should (a raw rm judges no
 * ledger). Each path is judged exactly as `check` judges it (checkPath), and refused whatever the verdict when it is:
 * - off this computer's install drive (C: on Windows, w1755) or in the game's AppData folders;
 * - outside the worker install folder (w896), the folder itself, a top folder of it (REMOVE_TOP), the main clone (`repo`),
 *   `seed` (but for stale entries of its Library caches, w5280), `secrets`, or the daemon's folder;
 * - a symbolic link or junction, or a path through one: the real place must be the name the verdict judged;
 * - the folder the command runs in, or a path inside a player slot.
 * A player slot itself goes to removeSlots (w5168): emptied and kept, its folder and firewall rule stay. Before w5168 remove
 * refused every slot and pointed at remove-slot, while `folders` listed the slots as DELETE rows like any other (w5165).
 * The verdict is taken twice, the second time just before the delete, so a worker that starts or resumes meanwhile keeps
 * it. Each removal is printed and appended with its size to <root>/logs/ff-leftovers-removed.jsonl (FF_LEFTOVERS_REMOVE_LOG
 * overrides it, for tests). w6000 (w5894 review N2): runner-tmp too, the parent of the CI runners' TMPDIR folders outside a
 * runner folder (machine/runnerUnits.ts runnerTempDir, w5834): removed whole, every running runner's job loses its temp folder.
 */
export const REMOVE_TOP = new Set(['repo', 'seed', 'secrets', 'backups', 'tools', 'steam', 'logs', 'sandboxes', 'players', 'tmp', 'scratch', 'timing', 'nightly', 'nightly-history', 'ffu-runners', 'ffu-sandboxes', 'player-cache', 'daemon', 'cache', 'runner-tmp', 'tmp-daemon']);

/** Why `p` (resolved) may never go through `remove`, before any verdict; undefined when it may be judged. */
export function removeFenceProblem(p: string, root: string, o: { home: string; daemonDir?: string; cwd?: string }): string | undefined {
  if (!onInstallDrive(p, root) || inNeverGames(p, o.home)) return `off this computer's install drive ${driveLabel(root)}, or the game's AppData folder: disk work never touches C: (w1755)`;
  if (!within(p, root) || norm(p) === norm(root)) return 'outside the worker install folder: a clean-up deletes only inside it (w896)';
  const rel = norm(p).slice(norm(root).length + 1).split('/');
  if (rel[0] === 'repo') return "the machine's main clone, a person's own project folder: never removed";
  // w5280: inside the seed only an entry of its Library caches (seed/Library/BurstCache|BuildCache/<entry>...), which the verdict judges.
  const seedCacheEntry = rel[0] === 'seed' && rel.length >= 4 && rel[1] === 'library' && ['burstcache', 'buildcache'].includes(rel[2]!);
  if ((rel[0] === 'seed' && !seedCacheEntry) || rel[0] === 'secrets') return `the install's ${rel[0]} folder: never removed by a clean-up${rel[0] === 'seed' ? ' (only stale entries of its Library/BurstCache and BuildCache, w5280)' : ''}`;
  if (o.daemonDir && norm(o.daemonDir) !== norm(root) && (within(p, o.daemonDir) || within(o.daemonDir, p))) return "the FF Factory daemon's folder: never removed";
  if (rel.length === 1 && REMOVE_TOP.has(rel[0]!)) return `a top folder of the install folder (${rel[0]}): never removed whole; remove the DELETE rows inside it`;
  if (o.cwd && within(o.cwd, p)) return 'the folder this command runs in, or one holding it: cd out of it first';
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 'no such file or folder';
  }
  if (st.isSymbolicLink() || isLink(p)) return 'a symbolic link or junction: remove deletes real folders only, never a link (its target could be anywhere)';
  let real: string;
  try {
    real = fs.realpathSync.native(p);
  } catch (e) {
    return `its real place could not be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
  }
  let realRoot = root;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch {
    /* judged by name */
  }
  if (!within(real, realRoot) || norm(real) === norm(realRoot)) return `a path through a link to ${real}, outside the worker install folder: never removed (w896)`;
  // A link part-way down (<root>/tmp/x -> <root>/repo): the verdict judged the name, so the real place must be the name.
  if (norm(real).slice(norm(realRoot).length) !== norm(p).slice(norm(root).length)) return `a path through a link: its real place is ${real}; judge and remove that path itself`;
  return undefined;
}

/**
 * w9768: why this process cannot delete `p` itself, or undefined. A sandbox worker's write fence (Seatbelt, w5333) refuses
 * writes to other workers' folders and to a sibling ParrelSync clone, which `folders` judges DELETE all the same: on m5 a
 * worker's `remove` of sandboxes/slot2_clone_0/Library (25.3 GB) and seven dead tmp/ffa-* folders failed EPERM on each
 * (w3133, 2026-12-18). access(W_OK) does not ask the fence, so a real write answers: a probe folder made and removed in
 * the folder to delete (its entries are unlinked from it), or in its parent for a file. The probe changes nothing a verdict
 * reads when it is refused, and the folder goes next when it is not.
 */
export function fenceRefusesRemove(p: string): string | undefined {
  let dir = p;
  try {
    if (!fs.lstatSync(p).isDirectory()) dir = path.dirname(p);
  } catch {
    return undefined;
  }
  try {
    fs.rmdirSync(fs.mkdtempSync(path.join(dir, '.ff-leftovers-probe-')));
    return undefined;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'EPERM' || code === 'EACCES' ? code : undefined;
  }
}

/** w9768: the KEEP line for a DELETE row this worker's fence cannot write: the daemon's pass takes it, not this worker. */
export function fenceRefusedWhy(code: string): string {
  return `this worker cannot write here (${code}: the worker write fence, or a folder made read-only), so nothing was touched; the FF Factory daemon runs outside the fence and its own clean-up pass removes such a leftover by the same rules (hourly; on a disk clean-up request of this machine, mcp__machine__machine_cleanup runs that pass now) (w9768)`;
}

export async function removeFolders(
  args: string[],
  facts: CleanupFacts | undefined,
  now: number,
  out: (s: string) => void,
  slots: () => Promise<SlotContext>,
  published: ReturnType<typeof readPublished>,
  o: { home?: string; daemonDir?: string; log?: string; cwd?: string; volumeFree?: (p: string) => Promise<number | undefined>; platform?: NodeJS.Platform } = {},
): Promise<number> {
  const volume = o.volumeFree ?? volumeFree;
  const apfs = (o.platform ?? process.platform) === 'darwin';
  if (!args.length) {
    out('usage: ff-leftovers remove <path>...\n');
    return 2;
  }
  const bad = factsProblem(facts, now);
  let refused = 0;
  const no = (a: string, why: string) => {
    refused++;
    out(`KEEP    ${a}\n        not removed: ${why}\n`);
  };
  const home = o.home ?? (process.env.USERPROFILE || os.homedir());
  const cwd = o.cwd ?? process.cwd();
  // w5300: the first look of every path shares one read of the running processes (on Windows each read took seconds, and a
  // call with five paths read them ten times); the second look, just before each delete, still reads them fresh.
  let firstCtx: Promise<SlotContext> | undefined;
  for (const a of args) {
    if (bad) {
      no(a, bad);
      continue;
    }
    const root = facts!.root!;
    // w1755: the argument as given is judged first, so a C: path never reaches path.resolve or the disk.
    if (!onInstallDrive(a, root) || inNeverGames(a, home)) {
      no(a, `off this computer's install drive ${driveLabel(root)}, or the game's AppData folder: disk work never touches C: (w1755)`);
      continue;
    }
    const p = path.resolve(a.trim());
    const fence = removeFenceProblem(p, root, { home, daemonDir: o.daemonDir, cwd });
    if (fence) {
      no(a, fence);
      continue;
    }
    if (judgePath(p, facts!, now).kind === 'player-slot') {
      // w5168: a slot's DELETE row goes with the same command as every other row; it is emptied and kept, as remove-slot does.
      const slotDir = path.join(root, 'players', path.basename(p));
      if (norm(slotDir) !== norm(p)) {
        no(a, `inside a player slot: remove the slot itself (\`ff-leftovers remove ${slotDir}\`), which empties it and keeps its folder and firewall rule (w3204)`);
        continue;
      }
      if ((await removeSlots([a], facts, now, out, slots, { home, log: o.log ?? path.join(root, 'logs', 'ff-leftovers-removed.jsonl') })) !== 0) refused++;
      continue;
    }
    const first = await checkPath(p, facts!, now, published, await (firstCtx ??= slots()));
    if (first.verdict !== 'delete') {
      no(a, first.why);
      continue;
    }
    const { together: size } = await freeableBytes([p]).catch(() => ({ together: { bytes: 0, freed: 0 } }));
    const again = await checkPath(p, facts!, now, published, await slots());
    const fenceAgain = removeFenceProblem(p, root, { home, daemonDir: o.daemonDir, cwd });
    if (again.verdict !== 'delete' || fenceAgain) {
      no(a, `${fenceAgain ?? again.why} (seen on the second look, just before the delete)`);
      continue;
    }
    const denied = fenceRefusesRemove(p);
    if (denied) {
      no(a, fenceRefusedWhy(denied));
      continue;
    }
    const freeBefore = apfs ? await volume(path.dirname(p)) : undefined;
    try {
      try {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 });
      } catch (firstErr) {
        const firstCode = (firstErr as NodeJS.ErrnoException).code;
        if ((o.platform ?? process.platform) === 'win32' && (firstCode === 'EPERM' || firstCode === 'EACCES' || firstCode === 'ENOTEMPTY') && (await removeLinksInTree(p)) > 0) {
          fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 });
        } else {
          throw firstErr;
        }
      }
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      const code = err.code;
      // w5499: an FFU runner's folders carry Windows' Medium integrity label with no-write-up (icacls on BEAST's ffu-runners:
      // "Mandatory Label\Medium Mandatory Level:(OI)(CI)(NW)"), so a fenced worker at Low integrity gets EPERM on every file
      // in them, whether a job runs or not. The daemon runs at Medium: its rule ffu-runner-work takes the same folder on its
      // own pass once no job runs (renamed aside first, so a job that holds a file keeps it), as it took LothDesktop's 9.9 GB
      // _work\ffu at 2026-11-25 03:24 UTC.
      const runnerWork = /^ffu-runners\/[^/]+\/_work\/./i.test(path.relative(root, p).split(path.sep).join('/'));
      if (runnerWork && (code === 'EPERM' || code === 'EACCES')) {
        no(a, `a fenced worker cannot delete an FFU runner's folders (${code}: they carry a Medium integrity label a Low integrity process cannot write); ${runnerWorkRoute()}`);
        continue;
      }
      const at = err.path && norm(err.path) !== norm(p) ? ` at ${err.path}` : '';
      const winFence = (o.platform ?? process.platform) === 'win32' && (code === 'EPERM' || code === 'EACCES')
        ? '; a file or subfolder inside may carry a Medium integrity label or open handle that a fenced worker cannot remove (the daemon runs outside the fence and removes it on its next clean-up pass, or mcp__machine__machine_cleanup on a disk clean-up request) (w10361)'
        : '';
      no(a, `the delete failed part-way (${code ?? (e as Error).message}${at})${winFence}${fs.existsSync(p) ? '; what is left stays: run it again, or report it' : ''}`);
      continue;
    }
    const freeAfter = freeBefore === undefined ? undefined : await volume(path.dirname(p));
    const v = onVolume(size, freeBefore, freeAfter);
    out(`REMOVED ${a}\n        ${v.text}; ${first.why}\n`);
    logRemoval(o.log ?? path.join(root, 'logs', 'ff-leftovers-removed.jsonl'), now, p, v.freed, first.why, out, v.fileBytes);
  }
  return refused ? 1 : 0;
}

/** "N MB freed", with the bytes that were hard links to files kept elsewhere apart (w5168). */
export function freedText(s: Freeable): string {
  const mb = (n: number) => `${Math.round(n / 1_048_576)} MB`;
  return s.bytes > s.freed ? `${mb(s.freed)} freed (${mb(s.bytes - s.freed)} more were hard links to files kept elsewhere, a build, so not freed)` : `${mb(s.freed)} freed`;
}

/** The volume's free bytes where `dir` lies (statfs), or undefined where it cannot be read. */
export async function volumeFree(dir: string): Promise<number | undefined> {
  const s = await fs.promises.statfs(dir).catch(() => undefined);
  return s ? Number(s.bavail) * Number(s.bsize) : undefined;
}

/**
 * What a delete freed on macOS, from the volume's free space before and after it (w5310). APFS clones share blocks and stat
 * cannot see it: a sandbox Library cloned from the seed (`cp -c`) shares the seed's blocks, so deleting the seed's copy frees
 * nothing while the files' sizes say it frees all (m5, 2026-11-23: 10,049 MB logged freed over 296 seed BurstCache entries,
 * df free space 1 GB lower, 197 of them held in slot3's Library too). Measured on m5: deleting a 1 GB clone moved statfs's
 * free space by 0 MB, deleting the last copy by 1,024 MB, at once. The figure is clamped to [0, the files' freeable bytes]:
 * another writer meanwhile can only make it read lower, never higher than the files. Elsewhere, or where statfs fails: the
 * files' count (freeableBytes) as before.
 */
export function onVolume(size: Freeable, before: number | undefined, after: number | undefined): { text: string; freed: number; fileBytes?: number } {
  if (before === undefined || after === undefined) return { text: freedText(size), freed: size.freed };
  const freed = Math.max(0, Math.min(size.freed, after - before));
  const mb = (n: number) => `${Math.round(n / 1_048_576)} MB`;
  if (size.freed - freed < 1_048_576) return { text: freedText(size), freed, fileBytes: size.freed };
  return { text: `${mb(freed)} freed by the volume's free space, of ${mb(size.freed)} in its files: the rest is still held by an APFS clone (a sandbox Library cloned from the seed) or a snapshot, or another writer used it meanwhile (w5310)`, freed, fileBytes: size.freed };
}

/** One line of <root>/logs/ff-leftovers-removed.jsonl (w4394); `bytes` is what the delete freed (w5168), measured on the volume on macOS (w5310, `fileBytes` the files' count). */
function logRemoval(log: string, now: number, p: string, bytes: number, why: string, out: (s: string) => void, fileBytes?: number): void {
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.appendFileSync(log, JSON.stringify({ at: new Date(now).toISOString(), path: p, bytes, ...(fileBytes !== undefined && fileBytes !== bytes ? { fileBytes } : {}), why, session: process.env.FF_SESSION_ID ?? null }) + '\n');
  } catch (e) {
    out(`        (its log line could not be written to ${log}: ${(e as Error).message})\n`);
  }
}

export async function foldersMain(cmd: 'folders' | 'check' | 'remove-slot' | 'remove', args: string[], e: NodeJS.ProcessEnv = process.env, now = Date.now(), out: (s: string) => void = (s) => void process.stdout.write(s), slots: () => Promise<SlotContext> = slotContext, startedAt = Date.now(), limits?: PlanClock): Promise<number> {
  const facts = readCleanupFacts(e.FF_CLEANUP_FACTS);
  // What this machine's workers published, beside the facts in the daemon's folder (w2223): a finished worker's evidence published there may go.
  const published = readPublished(e.FF_CLEANUP_FACTS ? publishedFile(path.dirname(e.FF_CLEANUP_FACTS)) : undefined);
  if (cmd === 'remove-slot') return removeSlots(args, facts, now, out, slots, facts?.root ? { log: e.FF_LEFTOVERS_REMOVE_LOG ?? path.join(facts.root, 'logs', 'ff-leftovers-removed.jsonl') } : {});
  if (cmd === 'remove') {
    const daemonDir = e.FF_CLEANUP_FACTS ? path.dirname(e.FF_CLEANUP_FACTS) : undefined;
    return removeFolders(args, facts, now, out, slots, published, { daemonDir, ...(e.USERPROFILE ? { home: e.USERPROFILE } : {}), ...(e.FF_LEFTOVERS_REMOVE_LOG ? { log: e.FF_LEFTOVERS_REMOVE_LOG } : {}) });
  }
  if (cmd === 'check') {
    if (!args.length) {
      out('usage: ff-leftovers check <path>...\n');
      return 2;
    }
    const bad = factsProblem(facts, now);
    const ctx = bad ? undefined : await slots();
    let kept = 0;
    for (const a of args) {
      // w1755: on Windows a path off the install drive (C:) is not looked at, not even for its git state.
      const offDrive = !!facts?.root && (!onInstallDrive(a, facts.root) || !onInstallDrive(path.resolve(a), facts.root));
      // w1755: the game's data folders under AppData may be looked at, never deleted.
      const home = e.USERPROFILE || os.homedir();
      const neverGames = !!installDrive(facts?.root) && (inNeverGames(a, home) || inNeverGames(path.resolve(a), home));
      const r = bad
        ? { verdict: 'keep' as const, why: bad }
        : neverGames
          ? { verdict: 'keep' as const, why: "the game's data folder under AppData (Never Games): read-only, never deleted, moved or written by a clean-up (w1755)" }
        : offDrive
          ? { verdict: 'keep' as const, why: `not looked at: off this Windows computer's install drive ${driveLabel(facts!.root!)}; disk work never reads, measures or touches C: (w1755)` }
          : await checkPath(path.resolve(a), facts!, now, published, ctx);
      if (r.verdict === 'keep') kept++;
      out(`${r.verdict === 'keep' ? 'KEEP  ' : 'DELETE'}  ${a}\n        ${r.why}\n`);
    }
    return kept ? 1 : 0;
  }
  if (factsProblem(facts, now)) {
    out(renderFolders([], facts, now));
    return 1;
  }
  // w9542: --cache-cost also measures the per-agent slot caches' apparent and real (APFS-private) size: minutes on a big machine.
  const cacheCost = args.includes('--cache-cost');
  const given = args.includes('--seconds') ? Number(args[args.indexOf('--seconds') + 1]) : undefined;
  if (given !== undefined && !(Number.isFinite(given) && given >= 0)) {
    out('usage: ff-leftovers folders [--cache-cost] [--seconds <n>]   (0: no limit)\n');
    return 2;
  }
  // w10362: every step is limited, and what is judged is printed at once: a busy machine starts a process in seconds, and this starts hundreds.
  const seconds = given ?? (cacheCost ? 0 : FOLDERS_LIMIT_S);
  const clock: PlanClock | undefined = limits ?? (seconds ? { endAt: startedAt + seconds * 1000, stepMs: Math.max(60, seconds / 10) * 1000 } : undefined);
  const onStall = (what: string) => out(`STALLED ${what}\n`);
  out(`Judging the folders under ${facts!.root}${seconds ? `, for at most ${seconds} s` : ''}. Each row is printed once judged; the DELETE rows come again at the end, with their sizes.\n`);
  const watch = new StepWatch(clock, onStall);
  const read = await watch.run("reading this machine's process list", () => slots());
  // Unread within its limit counts as unreadable: whatever needs the list is kept.
  const ctx = 'value' in read ? read.value : await slotContext({ procs: () => Promise.reject(new Error(read.stalled)) });
  const rows = await planFolders(facts!, { now, published, slots: ctx, cacheCost, clock, jobs: FOLDERS_JOBS, onStall, onRow: (r) => out(`${r.verdict === 'keep' ? 'KEEP  ' : 'DELETE'}  ${r.path}\n        ${r.why}\n`) });
  if (watch.stalled.length) rows.stalled = [...watch.stalled, ...(rows.stalled ?? [])];
  out(`\n${renderFolders(rows, facts, now, { keepPrinted: true })}`);
  return rows.stalled || rows.unjudged ? 3 : 0;
}

/** How long `folders` may take from its process's start, in seconds, unless --seconds says otherwise (w10362). */
const FOLDERS_LIMIT_S = 90;
/** How many folders `folders` judges at once (w10362): their gits mostly wait to be started. */
const FOLDERS_JOBS = 4;

/** What a worker is told of its temp folder right before its DONE (w11194, server/saidDone.ts). */
export const BEFORE_DONE = 'Before DONE: push what must be kept to your branch, and publish_attachment what belongs in no repo. Your temp folder is erased about 30 minutes after your DONE, unpushed work in it too.';

/** `ff-leftovers [list|end]`: what this worker's session started that still runs, and ending it. */
/** `t`: a test's hands (the readers, the signal sender, the waits, the platform); the real ones otherwise. */
export async function leftoversMain(argv: string[], e: NodeJS.ProcessEnv = process.env, t: { read?: ProcReaders; signal?: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => unknown; wait?: (ms: number) => Promise<void>; platform?: UnityPlatform } = {}): Promise<number> {
  // w11619: help wherever it stands (`end --help` ended what it asked about); after `launch <program>` it is the program's.
  const help = (argv[0] === 'launch' ? argv.slice(0, 2) : argv).some((a) => a === '--help' || a === '-h');
  const cmd = help ? 'help' : (argv[0] ?? 'list');
  if (cmd === 'folders' || cmd === 'check' || cmd === 'remove-slot' || cmd === 'remove') return foldersMain(cmd, argv.slice(1), e, undefined, undefined, undefined, performance.timeOrigin);
  const session = e.FF_SESSION_ID;
  const platform: UnityPlatform = t.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin');
  if (session && cmd === 'launch' && argv.length > 1) return (await launchForPerson(argv.slice(1), session, e, platform)).code;
  if (!session || !['list', 'end'].includes(cmd)) {
    process.stdout.write(`usage: ff-leftovers [list|end [<pid>...]|launch <program> [args]...|folders [--cache-cost] [--seconds <n>]|check <path>...|remove <path>...|remove-slot <slot>...]\n  list: what this worker's session (FF_SESSION_ID) started that still runs: players, Xvfb, builds, servers, background jobs\n  end: end them (SIGTERM, then SIGKILL after 5 s), before DONE or a stop; with process ids from \`list\`, only those (w11653)\n  launch <program> [args]...: start a program a person goes on using (a launcher, an installer's window, a desktop app) so that neither \`end\` nor FF Factory's sweep ever ends it or what it starts (w4047): without your session's FF_* variables and credentials, marked FF_FOR_PERSON, detached, from your home folder. A Mac: \`ff-leftovers launch open -a "<app>"\`; Windows: a Windows path to an .exe, or \`cmd /c start "" "<file>"\`. Never for a game player or a run of your own\n  folders: a clean-up's candidates under the install folder, each KEEP or DELETE by the ledger (a request not closed keeps its worker's folders); --cache-cost also measures the per-agent slot caches' apparent and real (APFS clone) size, a few minutes (w9542). Rows are printed as they are judged; it stops after 90 s (--seconds <n>, 0 for no limit), names each step that stalled and each folder not judged, and exits 3 (w10362)\n  check <path>...: the same verdict for paths you mean to delete; exit 1 if any is to be kept. Only paths in the install folder: on Windows never one on C: or another drive, apart from the game's AppData Never Games folders, which are always KEEP (w1755)\n  remove <path>...: delete what check judges DELETE, only inside the install folder: judged again just before the delete; refuses a link, the main clone and a running or resumable worker's folder; a player slot it empties and keeps, as remove-slot does (w5168); logs each removal and the bytes it freed: hard links to files kept elsewhere (a slot's build) do not count (w4394)\n  remove-slot <slot>...: empty idle player slots (<install>/players/slot<K>-<P>); refused while a lease lives, a fill runs or a process plays from it (w3204)\n${session ? '' : 'FF_SESSION_ID is not set: run it from a worker of FF Factory.\n'}`);
    return help || cmd === 'help' ? 0 : session ? 2 : 1;
  }
  // w11653: `end <pid>...` ends only those, and only this session's own.
  const picked = cmd === 'end' ? argv.slice(1) : [];
  const badPid = picked.find((a) => !/^[1-9]\d{0,9}$/.test(a));
  if (badPid !== undefined) {
    process.stdout.write(`ff-leftovers end: ${badPid} is not a process id, so nothing was ended. \`ff-leftovers list\` shows the ids; \`ff-leftovers end <pid>...\` ends those, \`ff-leftovers end\` all of them.\n`);
    return 2;
  }
  // w11194: every worker runs this before its DONE, so it is told here again.
  process.stdout.write(`${BEFORE_DONE}\n`);
  const { realDeps } = await import('./unity.ts');
  const hands = realDeps(platform);
  // w5397: under the worker fence `ps` is refused, and the daemon reads for this worker.
  const read = t.read ?? workerReaders(platform, procsMailbox(slotsDir(e), e.FF_SANDBOX_ID), undefined, undefined, whoAsks(e));
  const send = t.signal ?? ((pid: number, sig: 'SIGTERM' | 'SIGKILL') => hands.kill(pid, sig));
  const wait = t.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tempRoot = sessionTempRoot(session, e);
  const msys = msysParents(e.FF_LEFTOVERS_MSYS);
  const facts = new Map<number, ProcFacts>();
  let topBatch = new Set<number>();
  const scan = async () => {
    const procs = await read.procs();
    // w5401: on a Mac an Apple program's environment reads empty (`nohup sleep 600 &`); this session's shells' records
    // name the process groups it started.
    const groups = platform === 'darwin' ? readShellGroups(shellGroupsDir(slotsDir(e)), { session }) : [];
    const env = await withShellGroups(procs, await read.envs(procs.map((p) => p.pid)), groups, (pids) => read.inspect(pids));
    // The session's processes and their parents, and what names its temp folder: start times, so a reused parent pid is
    // told from the agent's host.
    const named = procs.filter((p) => tempSessionInArgs(p.cmd, tempRoot, platform) === session || tempSessionOf(p.cmd, tempRoot, platform) === session);
    const sessionPids = [...procs.filter((p) => env.get(p.pid)?.session === session), ...named].flatMap((p) => [p.pid, p.ppid, ...(msys.has(p.pid) ? [msys.get(p.pid)!] : [])]);
    // On Windows every process is timed, afresh each scan (w4336): a link from the session to a process is real only when
    // the parent is no younger, and a pid Windows reused since names an unrelated process.
    if (platform === 'win32') facts.clear();
    const timed = platform === 'win32' ? procs.map((p) => p.pid) : sessionPids;
    for (const f of await read.inspect(timed.filter((p) => !facts.has(p))).catch(() => [] as ProcFacts[])) facts.set(f.pid, f);
    topBatch = new Set(unityProcesses(procs, platform).filter((u) => u.kind === 'batch').map((u) => u.pid));
    return ownLeftovers(session, procs, env, process.pid, platform, { callers: callerPids(e.FF_LEFTOVERS_CALLERS), born: (pid) => facts.get(pid)?.startedAt, tempRoot, msys });
  };
  let mine = await scan();
  if (picked.length) {
    const other = picked.filter((a) => !mine.some((p) => p.pid === Number(a)));
    if (other.length) {
      process.stdout.write(`ff-leftovers end: refused, and nothing was ended: pid ${other.join(', ')} is not running from your session (${session}). \`ff-leftovers list\` shows what is.\n`);
      return 2;
    }
    mine = mine.filter((p) => picked.includes(String(p.pid)));
  }
  const line = (p: Proc) => {
    const born = facts.get(p.pid)?.startedAt;
    const age = born === undefined ? '' : ` up ${ago(Date.now() - born)}`;
    return `  pid ${p.pid} ${kindOf(p, platform, topBatch)}${age}: ${p.cmd.slice(0, 160)}`;
  };
  // w5285: mounts a desktop session left in this session's own temp folder (Linux only; none elsewhere).
  const tempDir = sessionTempDir(session, e);
  const mounts = await mountsIn(tempDir);
  if (!mine.length) {
    process.stdout.write(`Nothing your session (${session}) started is still running.\n`);
    if (cmd === 'end' && mounts.length) return unmountText(await unmountOwnFuse(tempDir));
    process.stdout.write(mountsText(mounts));
    return 0;
  }
  if (cmd === 'list') {
    process.stdout.write(`Still running from your session (${session}): ${mine.length}\n${mine.map(line).join('\n')}\n\`ff-leftovers end\` ends them; FF Factory ends them anyway a few minutes after your process stops. A program a person goes on using: start it again with \`ff-leftovers launch\`.\n${mountsText(mounts)}`);
    return 0;
  }
  // Ended, then looked for again: a loop can start its next child between the list and the kill, so "None is left" is said
  // only when a fresh scan finds nothing (w4000).
  const ended: Proc[] = [];
  let killed = 0;
  let todo = mine;
  for (let round = 0; todo.length && round < 3; round++) {
    for (const p of todo) await send(p.pid, 'SIGTERM');
    await wait(LEFTOVER.TERM_WAIT_MS);
    const after = await read.procs();
    const left = todo.filter((p) => after.some((x) => x.pid === p.pid && x.cmd === p.cmd));
    for (const p of left) await send(p.pid, 'SIGKILL');
    killed += left.length;
    await wait(500);
    for (const p of todo) if (!ended.some((x) => x.pid === p.pid && x.cmd === p.cmd)) ended.push(p);
    // w11653: with ids named, only those same processes: a pid may be another's by now, and the rest of the session's run on.
    todo = (await scan()).filter((p) => !picked.length || mine.some((x) => x.pid === p.pid && x.cmd === p.cmd));
  }
  const done = ended.filter((p) => !todo.some((x) => x.pid === p.pid && x.cmd === p.cmd));
  process.stdout.write(`Ended ${done.length} of ${ended.length} process(es) your session (${session}) started${killed ? ` (${killed} needed SIGKILL)` : ''}:\n${ended.map(line).join('\n')}\n${todo.length ? `Still running:\n${todo.map(line).join('\n')}\n` : picked.length ? 'The rest of what your session started runs on.\n' : 'None is left.\n'}`);
  // Once their daemons are gone the mounts answer "not connected": take them off, so clean-up can delete the folder.
  const mountsLeft = !picked.length && (await mountsIn(tempDir)).length ? unmountText(await unmountOwnFuse(tempDir)) : 0;
  return todo.length || mountsLeft ? 1 : 0;
}

/** w5285: what `list` says of the mounts in the session's own temp folder. */
export function mountsText(ms: Mount[]): string {
  if (!ms.length) return '';
  const what = ms.map((m) => `${m.point} (${m.fstype})`).join(', ');
  return `Mounted in your temp folder (${ms.length}): ${what}. A desktop session whose XDG_RUNTIME_DIR was inside it (gvfsd-fuse, the document portal) leaves these; \`ff-leftovers end\` unmounts the FUSE ones, and clean-up refuses the folder while one lives.\n`;
}

/** w5285: what `end` says of the unmount, and its exit code (1 while a mount stays). */
export function unmountText(r: { cleared: string[]; left: Mount[] }, out: (s: string) => void = (s) => void process.stdout.write(s)): number {
  if (r.cleared.length) out(`Unmounted ${r.cleared.length} FUSE mount(s) from your temp folder: ${r.cleared.join(', ')}\n`);
  if (r.left.length) out(`Still mounted in your temp folder: ${r.left.map((m) => `${m.point} (${m.fstype})`).join(', ')}\n`);
  return r.left.length ? 1 : 0;
}

/** A worker's variables that say it owns a process, or hold its credentials: never handed to a person's program (w4047). Nor what keeps an agent's games off Steam (w11878). */
const NOT_FOR_PERSON = /^(FF_SESSION_ID|FF_TEST_OWNER|FF_SANDBOX_ID|FF_MACHINE_ID|FF_WORKER_ROOT|FF_DAEMON_SCOPE|FF_LEFTOVERS_\w+|FF_CLEANUP_FACTS|FFU?_NO_STEAM|CLAUDECODE|(CLAUDE|ANTHROPIC)_\w+|GH_TOKEN|GITHUB_TOKEN)$/i;

/**
 * w4047: the environment of a program a worker starts for a person. On Ben's m5 (w4046) the Epic Games Launcher a worker
 * opened with `open -a` carried the worker's FF_SESSION_ID (the app gets the caller's environment), so the sweep ended it
 * 2 min after the worker's turn while Ben used it. Here: none of the worker's ownership variables or credentials,
 * FF_FOR_PERSON=<session> instead (what it starts inherits that too, so it is kept as well, and the log says who started
 * it), and the machine's temp folder rather than the worker's own, which is deleted after the worker.
 */
export function personEnv(e: NodeJS.ProcessEnv, session: string, platform: UnityPlatform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const own = `ffa-${session}`.toLowerCase();
  const inOwnTemp = (v: string) => v.replace(/\\/g, '/').toLowerCase().split('/').includes(own);
  for (const [k, v] of Object.entries(e)) {
    if (v === undefined || NOT_FOR_PERSON.test(k)) continue;
    if (/^(TEMP|TMP|TMPDIR)$/i.test(k) && inOwnTemp(v)) {
      if (platform === 'win32' && e.LOCALAPPDATA) out[k] = path.win32.join(e.LOCALAPPDATA, 'Temp');
      continue;
    }
    out[k] = v;
  }
  out.FF_FOR_PERSON = session;
  return out;
}

/** `ff-leftovers launch <program> [args]...` (w4047): start it detached with personEnv, and say its pid. */
export async function launchForPerson(args: string[], session: string, e: NodeJS.ProcessEnv, platform: UnityPlatform, out: (s: string) => void = (s) => void process.stdout.write(s)): Promise<{ code: number; pid?: number }> {
  const [prog, ...rest] = args[0] === '--' ? args.slice(1) : args;
  if (!prog) {
    out('ff-leftovers launch: name the program to start\n');
    return { code: 2 };
  }
  const child = spawn(prog, rest, { detached: true, stdio: 'ignore', env: personEnv(e, session, platform), cwd: os.homedir() });
  const failed = await new Promise<Error | undefined>((r) => {
    child.once('spawn', () => r(undefined));
    child.once('error', r);
  });
  if (failed) {
    out(`ff-leftovers launch: could not start ${prog}: ${failed.message}\n`);
    return { code: 1 };
  }
  child.unref();
  out(`Started ${prog} (pid ${child.pid}) for a person: FF Factory's sweep and \`ff-leftovers end\` never end it or what it starts.\n`);
  return { code: 0, pid: child.pid };
}

/** w5285: the session's own temp folder (TMPDIR, TEMP or TMP named ffa-<session>), as the variable spells it. */
export function sessionTempDir(session: string, e: NodeJS.ProcessEnv): string | undefined {
  for (const t of [e.TMPDIR, e.TEMP, e.TMP]) {
    const d = t?.replace(/[/\\]+$/, '');
    if (d && path.win32.basename(d).toLowerCase() === `ffa-${session}`.toLowerCase()) return d;
  }
  return undefined;
}

/** The session's own temp folder's parent (TEMP or TMP is <root>/ffa-<session> in a worker), for the command-line rule. */
export function sessionTempRoot(session: string, e: NodeJS.ProcessEnv): string | undefined {
  for (const t of [e.TEMP, e.TMP]) if (t && path.win32.basename(t.replace(/[/\\]+$/, '')).toLowerCase() === `ffa-${session}`.toLowerCase()) return path.win32.dirname(t.replace(/[/\\]+$/, ''));
  return undefined;
}

/** The shim's MSYS parents (FF_LEFTOVERS_MSYS, "<winpid>:<parent winpid>" pairs): child -> parent, by Windows pids. */
export function msysParents(v: string | undefined): Map<number, number> {
  const m = new Map<number, number>();
  for (const pair of (v ?? '').split(/\s+/)) {
    const [c, p] = pair.split(':').map(Number);
    if (Number.isInteger(c) && Number.isInteger(p) && c! > 0 && p! > 0 && c !== p) m.set(c!, p!);
  }
  return m;
}

/**
 * The shim's part for Git Bash on Windows (w1219): MSYS's fork+exec leaves each MSYS program a Windows parent that has
 * exited, so the Windows chain of this command stops at the shim. Its MSYS parents (/proc/<pid>/ppid) are still known, and
 * their Windows pids (/proc/<pid>/winpid) go to node in FF_LEFTOVERS_CALLERS, so the shell that runs ff-leftovers, and
 * through it claude, is never taken for a leftover. FF_LEFTOVERS_MSYS carries every MSYS program's parent the same way
 * (w4000: the `sleep` of a stopped task's loop has only its MSYS parent left), so what such a script runs is found under it.
 * Elsewhere /proc/<pid>/winpid does not exist and nothing is set.
 */
const MSYS_CALLERS = `if [ -r "/proc/$$/winpid" ]; then
  p=$$ n=0 w=
  while [ "$n" -lt 64 ] && [ "$p" -gt 1 ] && [ -r "/proc/$p/winpid" ] && read -r x < "/proc/$p/winpid"; do
    w="$w $x"
    read -r p < "/proc/$p/ppid" || break
    n=$((n + 1))
  done
  FF_LEFTOVERS_CALLERS=$w
  m= n=0
  for d in /proc/[0-9]*; do
    [ "$n" -lt 4000 ] && read -r x < "$d/winpid" && read -r p < "$d/ppid" && [ "$p" -gt 1 ] && read -r y < "/proc/$p/winpid" && m="$m $x:$y" && n=$((n + 1))
  done 2>/dev/null
  FF_LEFTOVERS_MSYS=$m
  export FF_LEFTOVERS_CALLERS FF_LEFTOVERS_MSYS
fi
`;

/** Write the `ff-leftovers` command beside `unity-slot` (<bin>, first on the agents' PATH). */
export function installLeftoversShim(bin: string, node = process.execPath, nodeArgs = process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), script = import.meta.filename, factsFile?: string): void {
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const q = (s: string) => `"${s.replace(/(["$`\\])/g, '\\$1')}"`;
  fs.mkdirSync(bin, { recursive: true });
  const sh = path.join(bin, 'ff-leftovers');
  fs.writeFileSync(`${sh}.tmp`, `#!/bin/sh\n# FF Factory: what this worker started that still runs (machine/leftovers.ts). Written by the machine daemon at start.\n${MSYS_CALLERS}${factsFile ? `FF_CLEANUP_FACTS="\${FF_CLEANUP_FACTS:-${fwd(factsFile).replace(/(["$`\\])/g, '\\$1')}}"\nexport FF_CLEANUP_FACTS\n` : ''}exec ${[fwd(node), ...nodeArgs, fwd(script)].map(q).join(' ')} "$@"\n`);
  fs.chmodSync(`${sh}.tmp`, 0o755);
  fs.renameSync(`${sh}.tmp`, sh);
  fs.writeFileSync(`${sh}.cmd`, `@echo off\r\nrem FF Factory: what this worker started that still runs (machine/leftovers.ts).\r\n${factsFile ? `if not defined FF_CLEANUP_FACTS set "FF_CLEANUP_FACTS=${factsFile}"\r\n` : ''}${[node, ...nodeArgs, script].map((s) => `"${s}"`).join(' ')} %*\r\n`);
}

// Run when started directly (the ff-leftovers shim).
if (isMainModule(import.meta.filename)) {
  leftoversMain(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`ff-leftovers: ${(e as Error).message}\n`);
      process.exit(2);
    },
  );
}
