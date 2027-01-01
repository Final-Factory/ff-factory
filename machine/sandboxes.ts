// Machine sandboxes (docs/machines.md, "Machine sandboxes"): the daemon's pool of git worktrees of its machine's main
// clone, each on its own branch in the configured sandbox root, with its own Library (seeded warm) and at most one
// Unity editor. The portal keeps the labels and agents; this keeps the folders, git and the editors, and reports every
// change as a snapshot. State survives daemon restarts in <app_dir>/sandboxes.json.
import { NO_STEAM_ENV } from '../shared/noSteam.ts';
import { startCheck } from '../server/startChecks.ts';
import { mcpStatusDirs } from '../server/unityHang.ts';
import { isGone, isThere, nonEmpty } from './goneSandboxes.ts';
import { slotCacheEnv, type SharedLockSetting } from './slotCaches.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { branchProblem, pickEditorLog, pruneEditorLogs, slugify, withBaseRepoLock } from '../server/sandboxes.ts';
import { switchBranch } from '../server/switchBranch.ts';
import { restoreCommittedBytes } from '../server/committedBytes.ts';
import type { CheckoutPinMode } from '../server/checkoutPin.ts';
import { recordForeign, SAVE_SKIPS, saveWork, someFiles, type SaveLayout, type SaveResult } from '../server/saveWork.ts';
import { readGitStatus } from '../server/gitStatus.ts';
import { diskLevel } from '../server/hostHealth.ts';
import { sandboxGameDataEnv } from './gameData.ts';
import { ensureOwnDir } from './ownDir.ts';
import { TEST_HISTORY_DIR_VARIABLE, testHistoryEnv } from './testHistorySpool.ts';
import { editorTmpdirEnv, sandboxUvEnv } from './sharedCaches.ts';
import { editorSystemTempEnv } from './daemonTemp.ts';
import { copyTree, lowerPriority, removeTree, run, type RunResult } from '../server/proc.ts';
import { LIBRARY_CACHES, staleUnityLibraries } from '../server/cleanup.ts';
import { TRIM_DEFAULTS, projectOpen, trimLibraryCaches, type TrimPolicy, type TrimResult } from '../server/cacheTrim.ts';
import { writeJsonDurable, UnreadableNow } from '../server/durable.ts';
import { readSandboxList } from './sandboxList.ts';
import { armScriptReimport, REIMPORT_FOLDER } from './scriptReimport.ts';
import { daemonGit } from './storeLock.ts';
import { fetchStoreOrigin, storeNet, StoreFetcher, type StoreNet } from './storeFetch.ts';
import type { RawGit } from '../server/isolatedFetch.ts';
import { lfsUnlinkWords, unlinkLfsObjects } from './lfsUnlink.ts';
import { borrowsFrom, convertToSlotRepo, finishConversion, guardStorePrune, isSlotRepo, isSlotRepoLater, isWorktree, keepSlotBranches, makeSlotRepo, storeGitDir, takeStoreBranch } from './slotRepo.ts';
import { lowFenceWanted, MacUnity, MacUnityWatch, realDeps, type EditorFence, type Proc, type UnityDeps, type UnityLocation } from './unity.ts';
import { GitPackages, type GitPackagesMode } from './gitPackages.ts';
import type { DaemonSandbox } from '../server/machineProtocol.ts';
import { linkedProblem, placeProblem } from './portalValues.ts';
import { lastCommits } from './deleteLog.ts';
import type { GitRun } from './lightFolders.ts';
import { ignoredIn, unsavedIn } from './sandboxWorkers.ts';
import type { BenchTicket } from './benchQueue.ts';
import type { IdleCloseResult } from './liveIdle.ts';
import { isPersonTicket, priorityOf, setPriorityOf, treeOf } from './personPlay.ts';
import type { DiskLevel, GitStatus, MachineSandboxIdleClosed, MachineSandboxUnity, SandboxPoolSettings, SandboxStatus } from '../shared/types.ts';
import { describeCounted, type CensusAgent } from '../server/agentCensus.ts';
import { liveRunWarning, type LiveRunAction } from './liveRunGuard.ts';

/** w8365: how long a slot repo whose LFS link sweep left something waits before the tick sweeps it again. */
export const LFS_SWEEP_RETRY_MS = 6 * 60 * 60_000;

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const GB = 1024 ** 3;
/** What a sandbox's Library re-import writes, about (w3482: 18 GB for slot1 on LothDesktop, 2026-11-07, measured there). */
export const LIBRARY_REIMPORT_GB = 18;
/**
 * A sandbox nobody has used for this many days gets its Library cloned from the seed again (w1576, docs/sandbox-disk.md option E):
 * its own Library had grown to 17-21 GB on LothDesktop (measured 2026-10-19), a fresh clone of the seed costs the drive almost
 * nothing, and the next editor start imports what changed since the seed.
 */
export const RESEED_IDLE_DAYS = 3;
const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });

/**
 * A sandbox whose editor a timed run's turn closed (w1829, machine/benchTurn.ts), kept in sandboxes.json so a daemon restart
 * still reopens it. Marked before the save and quit is sent, so a restart in the middle of one does not lose it; it goes
 * when the editor runs again (a pid not among `pids`), whoever started it.
 */
export interface MachineSandboxBenchClosed {
  at: string;
  by: string;
  /** The bench ticket whose turn closed it: another ticket's turn (or none) reopens it. */
  ticket: string;
  /** The editor processes it was closed in: one still running is not "open again". */
  pids: number[];
  saved?: string[];
  /** When its start was asked for after the turn (the mark stays until the editor runs, so a start not made is tried again). */
  reopenAt?: string;
}

/** A sandbox as sandboxes.json keeps it; the editor's state is found again at every look. */
/** keepSlotBranches could not put a slot repo's branches into the clone: the delete stops before it deletes anything. */
class KeepFailed extends Error {}
/** w11600: it holds work saved nowhere else, or that could not be looked at: the delete stops before it deletes anything. */
class UnsavedWork extends Error {}

/** How long one git call of the look before a delete may take: a cold checkout of the game takes minutes on Windows. */
const LOOK_GIT_MS = 10 * 60_000;

export interface RemoveOptions {
  /** A person's own word (w11600): delete it with what it holds, saved or not. */
  lose?: boolean;
  /** For the push of what is saved first, as saveWork's. */
  env?: NodeJS.ProcessEnv;
  holdPush?: string;
  /** Told, once it is gone, what was checked and found, and its last commit with where that is held (w11600). */
  report?: (r: { checked: string; last: string }) => void;
}

interface Rec {
  id: string;
  branch: string;
  base: string;
  path: string;
  createdAt: string;
  status: SandboxStatus;
  statusDetail?: string;
  logPath?: string;
  /** Its editor was closed because its Live view sat idle (w1746); kept across daemon restarts so the next turn reopens it. */
  idleClosed?: MachineSandboxIdleClosed;
  /** Its editor was closed for another worker's timed run (w1829, machine/benchTurn.ts); kept so a restart reopens it. */
  benchClosed?: MachineSandboxBenchClosed;
  /** What its next worker message hears about that close, once the editor starts again (w1829). */
  benchNote?: string;
  /** w10901: its editor's start waits for the machine's memory since then, holding no slot; kept so a daemon restart keeps its place. */
  memWait?: { since: string };
  /** remakeGone is making it again: kept so a daemon restart that cuts the remake off (an update) makes it again (w1918). */
  remaking?: boolean;
  /** w11600: its creation has not ended yet, so no worker was ever in it. */
  unmade?: boolean;
  /** w11600: a delete that began: what it was before, and `cleared` once every check passed, so that one cut short goes on without them. */
  removal?: { from: SandboxStatus; cleared?: boolean };
  /** w11567: whose list it is in ('hub' or the project), written at every save: a list handed on is its new daemon's (machine/scopeLabel.ts). */
  scope?: string;
}

/** The editor side of one sandbox: its MacUnity and hang/crash watch (a fake in tests). */
export interface SandboxEditor {
  unity: Pick<MacUnity, 'start' | 'stop' | 'status' | 'editors' | 'logFile'> & Partial<Pick<MacUnity, 'burstNote' | 'release'>>;
  watch?: Pick<MacUnityWatch, 'tick' | 'expectExit' | 'describe'>;
}

export interface PoolDeps {
  git(args: string[], opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RunResult>;
  /** w7790: the daemon's git with no repository bound, for the store's own fetch (default: daemonRawGit). */
  rawGit?: RawGit;
  /** w6412: after a switch, what to say about git packages the cache lacks (and, editorGitPackages on, their mirrors begun). */
  gitPackagesAfterSwitch?(dir: string): string | undefined;
  copyTree(src: string, dst: string, signal?: AbortSignal, mode?: 'robocopy' | 'clone', exclude?: string[]): Promise<void>;
  /**
   * Bytes a Library copy writes up front: the source's size when it is a full copy (robocopy on Windows), undefined
   * when it block-clones (APFS `cp -c`, Copy-Item on a ReFS Dev Drive), where librarySeedGB stands (w628).
   */
  libraryCopyBytes?(src: string, mode?: 'robocopy' | 'clone'): Promise<number | undefined>;
  removeTree(dir: string): Promise<RunResult>;
  /** Free bytes on the volume holding `p`, or undefined when unknown. */
  freeBytes(p: string): Promise<number | undefined>;
  procs(): Promise<Proc[]>;
  editor(sb: { id: string; path: string }, logFile: string, report: (text: string, restarted: boolean) => void): SandboxEditor;
  /**
   * The Unity MCP bridge of a project: up once it has a port and, given `since`, a status file written at or after it (the
   * editor that runs now, not one before it: server/unityHang.ts bridgeUpSince, w1829).
   */
  bridgeUp(project: string, since?: number): boolean | Promise<boolean>;
  gitStatus(dir: string): Promise<GitStatus | undefined>;
  now(): number;
  /** Below-normal priority for an editor (pool setting belowNormal: a game the user plays on this computer wins). */
  lowerPriority?(pid: number): void;
  /** w10397: an editor an earlier setting left BelowNormal goes back to Normal, with what it started (Windows; a process may not raise itself elsewhere). */
  restorePriority?(pid: number): Promise<void>;
}

export interface PoolOptions {
  repoPath: string;
  stateFile: string;
  /** w11567: whose sandboxes these are ('hub' or the project). */
  scope?: string;
  settings?: SandboxPoolSettings | null;
  /**
   * w3518: `settings` are daemon.json's, which can be stale (disk_warn_gb 50 or 80 where the portal's pool says 15): the disk
   * guard waits for the portal's (configure, or settle when its welcome carries none). Until then nothing starts here anyway.
   */
  awaitConfigure?: boolean;
  /** Per sandbox, from the daemon's own sessions: an agent mid-turn, and when one there last did anything (ms). */
  activity(id: string): Activity | Promise<Activity>;
  /** Something changed: send the portal a snapshot. */
  onChange(): void;
  /** w11820: onChange for what the pool's own repeated look found: it may read the disk off the event loop first. */
  onLook?(): unknown;
  /** w5614: the store lock holds (machine/storeLock.ts): new sandboxes are slot repos even with slot_repos off. */
  storeLocked?: () => boolean;
  /** w11600: where the files git ignores go before a delete. Unset: `backups/sandbox-files` beside the sandboxes' root. */
  keepFiles?: () => string;
  /**
   * w7744: how often the main clone fetches origin by itself (machine/storeFetch.ts), ms; unset or 0: never (tests). Slot
   * repos' fetches no longer move the store's refs, so without it the store is fetched only when a sandbox is made.
   */
  storeFetchMs?: number;
  /** w7100: what a save's or a record's pin warning does here (server/checkoutPin.ts), from the portal's checkoutPin setting; unset "warn". */
  checkoutPin?: () => CheckoutPinMode;
  /** For the orchestrator: an editor restarted or given up on, the disk guard, an idle editor stopped. */
  onEvent(e: { text: string; sandbox?: string; restarted?: boolean; unity?: boolean; checkpoint?: boolean }): void;
  idleStopMinutes?: number;
  /**
   * Live agents in a sandbox now (the daemon's own sessions). With it, the pool trims a sandbox's Library caches the moment its last
   * live agent is gone (w898): status 'cleanup' while it runs, 'ready' after. Unset: no trim on release.
   */
  liveAgents?(id: string): number;
  /** The trim's limits (server/cacheTrim.ts TRIM_DEFAULTS), or false to switch it off. */
  trim?: Partial<TrimPolicy> | false;
  /**
   * Sandboxes whose Library caches stay warm (w1668: slot1 on a build computer, where urgent releases build): never
   * trimmed when released and never cloned from the seed again. lothsahn: "urgent builds always get scheduled in slot1 on
   * whatever machine they run in so that it uses caches as warm as possible". Measured on biscuit (Linux release build,
   * main): 81 s warm, 244 s once the caches the trim drops were gone (Burst 82 s again, the player 172 s against 39 s).
   */
  warm?: readonly string[];
  /** The trim itself (tests put a hung or failing one here). */
  trimmer?: typeof trimLibraryCaches;
  /** w11563: why the sandbox may hold work of a worker this portal does not know: its caches are not trimmed, nor its editor restarted. */
  keptFor?(id: string): string | undefined | Promise<string | undefined>;
  /** w11563: run `op` on the sandbox while no other daemon on this computer changes it or has a worker there; rejects otherwise. */
  alone?<T>(id: string, op: () => Promise<T>): Promise<T>;
  /**
   * What else leaves with the Library trim when a sandbox is released (w913): the build and capture output its last worker made
   * (server/installLeftovers.ts RELEASE_SETTINGS). Runs in the same 'cleanup' state, under the same timeout, only while no agent
   * is live there and no editor or build has the project open.
   */
  releaseSweep?(sandboxPath: string): Promise<{ files: number; bytes: number }>;
  /**
   * w6378: the runs of a sandbox's worker that still live there though no agent does (a night it started, a unity-slot
   * run, a batchmode Unity), each in words; empty when none. With it, a trim, a release or a delete of a sandbox with such
   * a run logs a WARNING and goes ahead as before (liveRunGuard warn, machine/liveRunGuard.ts). Unset or failing: no line.
   */
  liveRun?(id: string, sandboxPath: string): Promise<string[]>;
  /** w6902: a look just before an editor of this sandbox starts (the orphaned licensing client check); a failure is ignored. */
  beforeLaunch?(id: string): Promise<void>;
  /** A line for the daemon's log. */
  log?(line: string): void;
  /** Why a sandbox editor may not start now (the machine's host guard, w466: the drive is gone, disk space is low), or undefined. */
  startGate?: () => string | undefined;
  /** Room a warm Library copy needs, in GB, on top of the warning threshold (a clone on APFS costs far less up front). */
  librarySeedGB?: number;
  /** Days a sandbox lies unused before its Library is cloned from the seed again (w1576, RESEED_IDLE_DAYS); 0: never. */
  reseedIdleDays?: number;
  /**
   * Whether an editor of this sandbox may start now, by the machine's Unity slots (w469, machine/unitySlots.ts: every
   * Unity process on the machine counts, and waiting launches go first): undefined yes, else why not. Unset: only the
   * pool's own editors count against max_unity, as before. `taken` is called on a yes, before anything else is decided.
   * w10901: `{ wait }` when only memory is short: the start is queued (Rec.memWait) and the slots call editorTurn at its turn.
   */
  editorSlot?(id: string, taken: () => void): Promise<string | { wait: string } | undefined>;
  /** w10901: why the editor of a sandbox that has its slot does not fit in the machine's memory now (editorMemShort), or undefined. */
  editorMemory?(id: string): Promise<string | undefined>;
  /** Every Unity editor of the machine, counted now, for `unity status`. */
  slotsStatus?(): Promise<string>;
  /**
   * A shared ticket in the machine's bench queue for an editor (w1615, machine/benchQueue.ts): an editor never boots or
   * runs beside a timed bench leg. Taken after the Unity slot check and held for as long as the editor runs (w1860; a
   * running editor without one takes one). A ticket that is not granted at once queues the start, which the pool makes
   * itself at its turn. Unset, or { why }: the editor starts without one.
   */
  bootTicket?(sb: { id: string; path: string }): { ticket?: BenchTicket; why?: string };
}

/** How long `unity start` waits for a boot's bench ticket before it answers "queued" (python's start-up is under 1 s). */
export const BOOT_TICKET_ANSWER_MS = 5_000;
/** w1860: a running editor with no live bench ticket asks for one again after this long (a lost ticket, a failed take). */
export const EDITOR_TICKET_RETRY_MS = 60_000;

/** Why `branch` cannot be a sandbox branch (the host's rules, plus git's), or undefined. Exported for tests. */
export async function sandboxBranchProblem(branch: string, git: PoolDeps['git']): Promise<string | undefined> {
  const p = branchProblem(branch);
  if (p) return p;
  if (branch.includes('@{')) return `branch "${branch}" is not a valid branch name`;
  const r = await git(['check-ref-format', '--branch', branch]);
  return r.code === 0 && r.stdout.trim() === branch ? undefined : `branch "${branch}" is not a valid branch name`;
}

/**
 * Whether `dir` is a folder the pool may delete: a direct child of `root` named `id`, and neither the main clone nor
 * inside it (either way round). Case-insensitive with either slash on Windows. Exported for tests.
 */
export function deletable(dir: string, id: string, root: string, repoPath: string, platform: NodeJS.Platform = process.platform): boolean {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const k = (p: string) => (platform === 'win32' ? P.resolve(p).toLowerCase() : P.resolve(p)).replace(/[\\/]+$/, '');
  const d = k(dir);
  const repo = k(repoPath);
  const sep = platform === 'win32' ? '\\' : '/';
  if (d === repo || d.startsWith(repo + sep) || repo.startsWith(d + sep)) return false;
  return k(P.dirname(P.resolve(dir))) === k(root) && P.basename(P.resolve(dir)) === id;
}

/**
 * The Library to seed a new sandbox from: the pool's librarySeed (a Library folder itself) when it has something in it,
 * else the main clone's, else a sandbox's whose editor is stopped, else any sandbox's. Exported for tests.
 */
export function librarySource(
  repoPath: string,
  sandboxes: { path: string; status: SandboxStatus; editorUp: boolean }[],
  hasLibrary: (dir: string) => boolean,
  seed?: string,
  seedHasFiles: (dir: string) => boolean = nonEmpty,
): string | undefined {
  if (seed && seedHasFiles(seed)) return seed;
  if (hasLibrary(repoPath)) return path.join(repoPath, 'Library');
  const ready = sandboxes.filter((s) => s.status === 'ready' && hasLibrary(s.path));
  const pick = ready.find((s) => !s.editorUp) ?? ready[0];
  return pick ? path.join(pick.path, 'Library') : undefined;
}

/** What `git lfs dedup` did in a worktree: the bytes it made clones of the LFS store, or why it did nothing. */
export type LfsDedup = { bytes: number } | { skipped: string };

/**
 * Re-create a worktree's Git LFS files as copy-on-write clones of the clone's LFS store (`git lfs dedup`, w1576). A checkout
 * smudges every LFS file into a full copy: 9.1 GB of each game worktree on lothdesktop, its proof videos, art and FMOD audio
 * (5,026 files; the dedup took 9 s there, measured 2026-10-19). git-lfs does nothing where the file system cannot clone (NTFS,
 * ext4) and refuses a worktree with any uncommitted or untracked change. Never throws.
 *
 * w6432: git-lfs's dedup puts back only each file's mode, not its times, so every cloned file's mtime is new and the
 * index's stat data no longer matches: the next `git status` re-reads every LFS file through the clean filter (17.2 s for
 * 200 files of 400 MB on lothdesktop at 100% CPU, measured; slot1's 8.5 GB ran past switchBranch's 120 s timeout, and
 * w6431's start failed). The content is the same bytes, so the times taken before the dedup are put back after it, and the
 * index stays clean (0 stale entries after, 57 ms for the next status, measured). Without the list of files, no dedup.
 */
export async function lfsDedup(git: PoolDeps['git'], dir: string, signal?: AbortSignal): Promise<LfsDedup> {
  const failed = (e: Error) => ({ code: -1, stdout: '', stderr: e.message });
  const ls = await git(['-C', dir, 'lfs', 'ls-files', '--name-only'], { timeoutMs: 5 * 60_000, signal }).catch(failed);
  if (ls.code !== 0) return { skipped: `could not list the LFS files: ${tail(ls.stderr || ls.stdout) || `exit ${ls.code}`}` };
  const times = await lfsTimes(dir, ls.stdout);
  const res = await git(['-C', dir, 'lfs', 'dedup'], { timeoutMs: 10 * 60_000, signal }).catch(failed);
  // An aborted dedup (the trim's timeout won, and the sandbox may already be back in use) gets no times back: a checkout's
  // new bytes of the same size would be stamped with the old mtime and hidden from git status (w6453's review).
  if (!signal?.aborted) await restoreLfsTimes(dir, times, signal);
  if (res.code !== 0) return { skipped: tail(res.stderr || res.stdout) || `exit ${res.code}` };
  const m = /De-duplicated\s+size:\s*(\d+)\s*bytes/i.exec(res.stdout + res.stderr);
  return { bytes: m ? Number(m[1]) : 0 };
}

/** Each listed LFS file's size and times before a dedup (w6432); a file that cannot be read is left out. Exported for tests. */
export async function lfsTimes(dir: string, names: string): Promise<Map<string, fs.Stats>> {
  const out = new Map<string, fs.Stats>();
  for (const name of names.split(/\r?\n/).filter(Boolean)) {
    const st = await fs.promises.stat(path.join(dir, name)).catch(() => undefined);
    if (st?.isFile()) out.set(name, st);
  }
  return out;
}

/** Put back the times lfsTimes took, on every file whose size is still the same (the dedup's clone is the same bytes); it stops once `signal` aborts. Never throws. */
export async function restoreLfsTimes(dir: string, times: Map<string, fs.Stats>, signal?: AbortSignal): Promise<void> {
  for (const [name, was] of times) {
    if (signal?.aborted) return;
    const p = path.join(dir, name);
    const now = await fs.promises.stat(p).catch(() => undefined);
    if (!now || now.size !== was.size || now.mtimeMs === was.mtimeMs) continue;
    await fs.promises.utimes(p, was.atime, was.mtime).catch(() => undefined);
  }
}

/** The log's words for an lfsDedup result. */
export const lfsDedupWords = (r: LfsDedup) => ('bytes' in r ? `LFS files shared with the store: ${(r.bytes / 1024 ** 3).toFixed(1)} GB` : `LFS dedup skipped (${r.skipped})`);

/** A Library folder with something in it (a clone that never opened Unity has none, or an empty one). */
export function hasLibrary(dir: string): boolean {
  return nonEmpty(path.join(dir, 'Library'));
}

const hasLibraryFiles = (dir: string) => nonEmpty(dir);

/** Whether two paths name the same folder: case-insensitive with either slash on Windows. Exported for tests. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const k = (p: string) => (platform === 'win32' ? P.resolve(p).toLowerCase() : P.resolve(p)).replace(/[\\/]+$/, '');
  return k(a) === k(b);
}

/**
 * Why no more agents may start on a machine, or undefined: it is at its agent limit, every agent mid-turn there taking one
 * slot (w10894). It names those it counted (w5972: beast's refusal of 06:37:34Z on 2026-11-26 named none, while the portal
 * counted 2). Its words are a capacity wait to the portal (server/machines.ts AGENT_CAP_REFUSAL), older ones included.
 */
export function agentLimitRefusal(counted: readonly CensusAgent[], limit: number): string | undefined {
  return counted.length >= limit ? `already ${counted.length} agents mid-turn on this machine, in its sandboxes and standing agents together (its agent cap ${limit}); counted: ${describeCounted(counted)}` : undefined;
}

export type Activity = { busy: boolean; lastActivityMs: number };

/** Running editors to stop for being idle: up, no agent mid-turn there, nothing done there for `idleMinutes`. Exported for tests. */
export function idleSandboxEditors(sbs: { id: string; up: boolean; startedAt?: number }[], activity: (id: string) => Activity, now: number, idleMinutes: number): string[] {
  if (idleMinutes <= 0) return [];
  return sbs
    .filter((s) => s.up)
    .filter((s) => {
      const a = activity(s.id);
      return !a.busy && now - Math.max(s.startedAt ?? 0, a.lastActivityMs) > idleMinutes * 60_000;
    })
    .map((s) => s.id);
}

/** Bytes of the files under `dir` (links not followed); undefined when it cannot be read. Exported for tests. */
export async function treeBytes(dir: string): Promise<number | undefined> {
  let total = 0;
  const walk = async (d: string): Promise<void> => {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) total += (await fs.promises.lstat(p).catch(() => undefined))?.size ?? 0;
    }
  };
  try {
    await walk(dir);
    return total;
  } catch {
    return undefined;
  }
}

/**
 * A sandbox editor's own environment: its game data folder, and (w5745) the workers' uv folders its agent has
 * (sharedCaches.ts sandboxUvEnv), not the daemon's Medium ones, which a Low or fenced editor cannot write. An editor
 * already runs its sandbox's code, which workers write, so a worker's uv folder adds no new reach. w5833: and with `tmpdir`
 * (daemon.json `editorTmpdir` "on"), its own TMPDIR inside the root on macOS and Linux (sharedCaches.ts editorTmpdirEnv).
 * w5616: and its own test-history spool folder (FF_TEST_HISTORY_DIR, testHistorySpool.ts), which editorLaunchEnv makes. No root: none.
 */
export function sandboxEditorEnv(env: NodeJS.ProcessEnv, sandbox: string, root: string | undefined, tmpdir = false, platform: NodeJS.Platform = process.platform, sharedLock: SharedLockSetting = 'off'): Record<string, string> {
  // w6000: without its own TMPDIR the editor gets the system temp folder back, not the daemon's (<root>/tmp-daemon).
  const own = editorTmpdirEnv(root, sandbox, tmpdir, platform);
  // w5615: with the shared lock, the sandbox's own clones of the tool caches and its own determinism-audit folder.
  // w9328: and silent: FF1's AudioController mutes every sound under FF_MUTE, as it does a worker's players (server/agents.ts).
  // w11878: and off Steam (shared/noSteam.ts).
  return { FF_MUTE: '1', ...NO_STEAM_ENV, ...sandboxGameDataEnv(env, sandbox), ...testHistoryEnv(root, sandbox), ...sandboxUvEnv(env, root), ...slotCacheEnv(root, sandbox, sharedLock, platform), ...(own.TMPDIR ? own : editorSystemTempEnv(env, platform)) };
}

/**
 * w5833 (review F1): the environment an editor launches with, worked out at each start. Its TMPDIR folder is made then
 * (a folder deleted since the last start comes back); when it cannot be made or written, the editor starts without
 * TMPDIR (the system temp folder, as with the switch off) and the reason is logged, so a bad folder never stops an editor.
 */
export function editorLaunchEnv(env: Record<string, string>, f: { mkdirSync: typeof fs.mkdirSync; accessSync: typeof fs.accessSync }, log: (line: string) => void): Record<string, string> {
  // w5616: the sandbox's own spool folder, made at each start (a link planted there is replaced: ownDir.ts); the recorder falls back to the shared folder without it.
  if (env[TEST_HISTORY_DIR_VARIABLE]) {
    try {
      ensureOwnDir(env[TEST_HISTORY_DIR_VARIABLE]);
    } catch (e) {
      log(`editor ${TEST_HISTORY_DIR_VARIABLE} ${env[TEST_HISTORY_DIR_VARIABLE]} could not be made (${(e as Error).message}): the recorder keeps to the shared test-history folder`);
      const { [TEST_HISTORY_DIR_VARIABLE]: _, ...rest } = env;
      env = rest;
    }
  }
  if (!env.TMPDIR) return env;
  try {
    f.mkdirSync(env.TMPDIR, { recursive: true });
    f.accessSync(env.TMPDIR, fs.constants.W_OK);
    return env;
  } catch (e) {
    log(`editor TMPDIR ${env.TMPDIR} is not usable (${(e as Error).message}): it starts with the system temp folder`);
    const { TMPDIR: _, ...rest } = env;
    // w6000: the system temp folder named again, not the daemon's own (<root>/tmp-daemon) inherited from its environment.
    return { ...rest, ...editorSystemTempEnv(process.env) };
  }
}

/** w7790: the daemon's git, no repository bound (every call names its folder): the store's fetch runs in a folder of its own. */
export const daemonRawGit: RawGit = (args, opts = {}) => daemonGit(run('git', args, { timeoutMs: opts.timeoutMs ?? 120_000, signal: opts.signal, env: { ...gitEnv(), ...opts.env } }));

/** The real machine: git in the main clone, robocopy/cp for the Library, the daemon's Unity code. */
export function realPoolDeps(platform: 'darwin' | 'win32' | 'linux', repoPath: string, where: UnityLocation = {}, log: (line: string) => void = () => undefined, fence?: (sandbox?: string) => EditorFence | undefined, root?: string, editorTmpdir = false, sharedLock: () => SharedLockSetting = () => 'off', gitPackagesMode: () => GitPackagesMode = () => 'warn'): PoolDeps {
  // w6412: one mirror set for every sandbox, fetched with the daemon's own git and credential (outside the worker fence).
  const gitPackages = new GitPackages({
    mode: gitPackagesMode,
    root,
    platform,
    log,
    git: (args, opts = {}) => daemonGit(run('git', args, { timeoutMs: opts.timeoutMs ?? 120_000, env: gitEnv() })),
  });
  const lowFenced = () => platform === 'win32' && lowFenceWanted(fence);
  // One process listing serves every sandbox's watch in a look (a CIM query costs seconds on Windows).
  // w10826: coalesce concurrent callers while a listing is in flight, stamp expiry on resolve (not start), and never cache rejections.
  const base = realDeps(platform, log);
  let cached: { at: number; p: Promise<Proc[]>; settled: boolean } | undefined;
  const procs = () => {
    if (!cached || (cached.settled && Date.now() - cached.at > 5000)) {
      const entry = { at: Date.now(), settled: false, p: undefined as unknown as Promise<Proc[]> };
      entry.p = base.procs().then(
        (res) => {
          entry.at = Date.now();
          entry.settled = true;
          return res;
        },
        (err) => {
          if (cached === entry) cached = undefined;
          throw err;
        },
      );
      cached = entry;
    }
    return cached.p;
  };
  const shared: UnityDeps = { ...base, procs };
  return {
    // w5614: daemonGit marks the daemon's own git calls, which the store lock's warning leaves out (machine/storeLock.ts).
    git: (args, opts = {}) => daemonGit(run('git', ['-C', repoPath, ...args], { timeoutMs: opts.timeoutMs ?? 120_000, signal: opts.signal, env: gitEnv() })),
    rawGit: daemonRawGit,
    gitPackagesAfterSwitch: (dir) => gitPackages.afterSwitch(dir, lowFenced()),
    copyTree: (src, dst, signal, mode, exclude) => copyTree(src, dst, { signal, mode, exclude }),
    libraryCopyBytes: async (src, mode) => (platform === 'win32' && mode !== 'clone' ? treeBytes(src) : undefined),
    removeTree,
    freeBytes: async (p) => {
      try {
        const st = await fs.promises.statfs(p);
        return st.bavail * st.bsize;
      } catch {
        return undefined;
      }
    },
    procs,
    editor: (sb, logFile, report) => {
      const env = sandboxEditorEnv(process.env, sb.id, root, editorTmpdir, platform, sharedLock());
      if (editorTmpdir && platform !== 'win32' && !editorTmpdirEnv(root, sb.id, true, platform).TMPDIR) log(`sandbox ${sb.id}: editorTmpdir is on but ${root ?? 'no root'} is too long for it (or unset): the editor keeps the system temp folder`);
      const unity = new MacUnity(sb.path, shared, undefined, platform, where, { logFile, fence: fence && (() => fence(sb.id)), env: () => editorLaunchEnv(env, fs, (line) => log(`sandbox ${sb.id}: ${line}`)), gitPackages });
      return { unity, watch: new MacUnityWatch(unity, report, { log }) };
    },
    bridgeUp: (project, since) => startCheck('notes', 'bridgeUpSince', project, since, mcpStatusDirs()),
    gitStatus: readGitStatus,
    now: () => Date.now(),
    lowerPriority,
    restorePriority: platform === 'win32' ? async (pid) => void raiseEditorTree(pid, await procs()) : undefined,
  };
}

/**
 * w10397: raises an editor at BelowNormal, and what it started at BelowNormal, to Normal; the pids raised. One at another
 * priority is left alone with its children: Normal needs nothing, and Idle is a person's turn's (machine/personPlay.ts).
 */
export function raiseEditorTree(
  pid: number,
  procs: { pid: number; ppid: number }[],
  d: { priorityOf: (pid: number) => number | undefined; setPriorityOf: (pid: number, priority: number) => boolean } = { priorityOf, setPriorityOf },
): number[] {
  const { PRIORITY_BELOW_NORMAL, PRIORITY_NORMAL } = os.constants.priority;
  if (d.priorityOf(pid) !== PRIORITY_BELOW_NORMAL) return [];
  return treeOf(pid, procs).filter((p) => d.priorityOf(p) === PRIORITY_BELOW_NORMAL && d.setPriorityOf(p, PRIORITY_NORMAL));
}

/** How long an aborted slot-repo conversion gets to end its git call before the pool tidies up (w5614). */
const CONVERT_SETTLE_MS = 10_000;
/** After a conversion at a placement fails, placements in that sandbox skip it this long; convertIdle still tries (w5614). */
const CONVERT_BACKOFF_MS = 6 * 60 * 60_000;

export class SandboxPool {
  private readonly o: PoolOptions;
  private readonly d: PoolDeps;
  private settings?: SandboxPoolSettings;
  private settled: boolean;
  private recs = new Map<string, Rec>();
  private readonly unityState = new Map<string, MachineSandboxUnity & { startedAt?: number }>();
  /**
   * w1829: per sandbox, the editor process its bridge check is for and since when its bridge counts: its launch here, else
   * when a look first saw it (a restart by its watch); none for an editor already running at the pool's first look.
   */
  private readonly bridgeSince = new Map<string, { pid: number; since?: number }>();
  /** w1829: when launch() last started each sandbox's editor, until a look sees its process. */
  private readonly launchedAt = new Map<string, number>();
  /** A look has run (w1829: an editor seen at the first one was running before this daemon). */
  private looked = false;
  private readonly editors = new Map<string, SandboxEditor>();
  private readonly git = new Map<string, GitStatus | undefined>();
  private readonly provisioning = new Map<string, AbortController>();
  private readonly busy = new Set<string>();
  /** Sandboxes remakeGone made again in this daemon run (once each). */
  private readonly remade = new Set<string>();
  /** Sandboxes whose Library caches are being trimmed now (w898). */
  private readonly trimming = new Map<string, Promise<TrimResult>>();
  /** w6378: the last live-run look of each sandbox (tests wait on it); it never holds up what it looks for. */
  readonly liveRunLooks = new Map<string, Promise<string | undefined>>();
  /** Per sandbox: whether it had a live agent at the last look, so the moment the last one goes is seen. */
  private readonly occupied = new Map<string, boolean>();
  /** w1615: editor starts queued in the bench queue; w1860: the tickets of editors booting or running (held while they run). */
  private readonly queuedBoots = new Map<string, BenchTicket>();
  private readonly bootTickets = new Map<string, { ticket: BenchTicket; at: number }>();
  /** w1860: when a running editor with no live ticket may ask for one again (after a failed take or a lost ticket). */
  private readonly ticketRetryAt = new Map<string, number>();
  /** Released sandboxes still to trim (the editor was up when the last agent left). */
  private readonly pendingTrim = new Set<string>();
  private disk: { level: DiskLevel; freeBytes?: number } = { level: 'ok' };
  /** The free space when a look last asked for a report (diskGuard, w10898). */
  private diskTold?: number;
  /** When each sandbox's editor was last stopped with the tool (its launches keep a holder's priority a while, w469). */
  private readonly stoppedAt = new Map<string, number>();
  /**
   * w4775: editor starts take their Unity slot one at a time, and a slot taken counts as an editor up until the start sets
   * 'starting' or fails. Before, the check and the 'starting' mark were seconds apart (a boot ticket's answer, a git look):
   * at 11:50Z on 2026-11-19 three workers on lothdesktop started editors in the same minute with two slots free and all
   * three went through ("Unity editors 4 of 3: 4 interactive").
   */
  private slotLock: Promise<void> = Promise.resolve();
  private readonly slotTaken = new Set<string>();
  /** The pids of each editor closed idle (w1746): a look that still lists one is not a new start. */
  private readonly idleClosedPids = new Map<string, number[]>();
  private lastGitAt = 0;
  private lastReseedLookAt = 0;
  private reseeding = false;
  /** w8391: copies from the Library seed in flight (a new sandbox's, a reseed's): the daemon's seed trim waits for them. */
  private seedCopies = 0;
  /** w8391: the daemon is trimming the Library seed: no copy from it starts until it ends (beginSeedTrim, endSeedTrim). */
  private seedTrimming = false;
  private lastConvertLookAt = 0;
  private converting = false;
  /** convertIdle's last reason to pass each worktree sandbox by (w5614): logged when it changes, not every look. */
  private readonly convertSkip = new Map<string, string>();
  /**
   * The longest a conversion at a placement (switch) may wait for the main clone's lock, and then take once it holds it,
   * before the switch goes on with the worktree (w5614). 90 s each: the portal gives a whole switch 10 min
   * (server/machines.ts) and switchBranch's own locked fetch 5 min of it (w6086's review, finding 2).
   */
  private convertAtPlacementMs = 90_000;
  /** When a conversion at a placement last failed or timed out, per sandbox: placements skip it for CONVERT_BACKOFF_MS (w6086, finding 1). */
  private readonly convertFailedAt = new Map<string, number>();
  private ticking = false;
  /**
   * w8365: when each slot repo's LFS objects were last swept, and whether that sweep left nothing; whether a sweep runs.
   * A sweep that left something is tried again only after LFS_SWEEP_RETRY_MS (w8387's review, point 1: an object that keeps
   * failing, which a worker can plant cheaply, must not be copied and hashed again at every 30 s tick).
   */
  private readonly lfsSwept = new Map<string, { at: number; clean: boolean }>();
  private lfsSweeping = false;
  /** w7744: the main clone's own fetch of origin (machine/storeFetch.ts); made at the first tick of a pool with settings. */
  private storeFetcher?: StoreFetcher;

  constructor(o: PoolOptions, d: PoolDeps) {
    this.o = o;
    this.d = d;
    this.settings = o.settings ?? undefined;
    this.settled = !o.awaitConfigure;
    this.load();
  }

  /** w5614: new sandboxes are slot repos: the pool setting, or the store lock holding (a worktree could not commit then). */
  private slotMode(): 'new' | 'all' | undefined {
    return this.settings?.slotRepos ?? (this.o.storeLocked?.() ? 'new' : undefined);
  }

  /** The pool settings (the portal's welcome, or daemon.json until then); null: this machine has no sandboxes. */
  configure(settings: SandboxPoolSettings | null | undefined) {
    this.settings = settings ?? undefined;
    this.settled = true;
  }

  /**
   * w3518: the portal's welcome came, with or without pool settings: the settings in force are current, so the disk guard
   * runs. Before it, after a daemon restart, daemon.json's stale disk_warn_gb sent "disk space low ... (below disk_warn_gb 50)"
   * and "fine again" 27 s later at the same free space (lothdesktop, 2026-11-07 17:42:22 and 17:42:49 -07:00).
   */
  settle() {
    this.settled = true;
  }

  /** Whether the settings in force are the portal's (its welcome came), not daemon.json's from before it. */
  get isSettled() {
    return this.settled;
  }

  get configured() {
    return !!this.settings;
  }

  /** w11545: why this pool holds no sandbox (another daemon on this root manages them all), or undefined. */
  private yielded?: string;

  /** w11545: why its list could not be read yet: it holds none, writes none and says none until a look (tick) has read it. */
  private unread?: string;
  private unreadSaid = 0;
  /** w11545: a save failed: the file is older than what this pool knows, so it is tried again and its sandboxes do not change hands. */
  private unsaved = false;

  /** Why what list() says is not to be taken for all there is, or undefined. */
  get listUnread(): string | undefined {
    return this.unread;
  }

  /** w11545: what of this pool still runs, so its sandboxes cannot change hands yet; undefined: nothing. */
  inFlight(): string | undefined {
    if (this.unread !== undefined) return this.unread;
    if (this.unsaved) this.save();
    if (this.unsaved) return 'the list of sandboxes could not be saved yet';
    const ids = [...new Set([...this.provisioning.keys(), ...this.busy, ...this.trimming.keys(), ...this.queuedBoots.keys(), ...this.slotTaken])];
    if (ids.length) return `sandbox ${ids.join(', ')} is being made, changed or started`;
    if (this.ticking || this.reseeding || this.converting || this.lfsSweeping || this.seedCopies > 0) return 'the sandboxes are being looked over';
    return undefined;
  }

  /** w11545: the list as this pool knows it, on disk now, just before it is read for the hand-over; else why not. */
  saveForHandover(): string | undefined {
    this.save();
    return this.inFlight();
  }

  /**
   * w11545: another daemon on this root takes every sandbox here over. This one forgets them, its file untouched, so whatever
   * asks it for one (a start, a delete, an editor, a live view, a bench turn) finds none; the folders and editors stay as they are.
   */
  yieldAll(why: string): void {
    if (this.unsaved) this.save();
    this.yielded = why;
    this.unread = undefined;
    this.unsaved = false;
    this.forget();
    this.o.onChange();
  }

  /** w11545: the sandboxes are this daemon's again, as the file now says (the other daemon's last word). */
  takeBack(): void {
    if (this.yielded === undefined) return;
    this.forget();
    this.yielded = undefined;
    this.load();
    this.o.onChange();
  }

  private forget() {
    for (const e of this.editors.values()) e.unity.release?.();
    for (const t of [...this.queuedBoots.values(), ...[...this.bootTickets.values()].map((b) => b.ticket)]) t.release();
    for (const m of [this.recs, this.unityState, this.bridgeSince, this.launchedAt, this.editors, this.git, this.occupied, this.queuedBoots, this.bootTickets, this.ticketRetryAt, this.stoppedAt, this.idleClosedPids, this.convertSkip, this.convertFailedAt, this.lfsSwept]) m.clear();
    this.remade.clear();
    this.pendingTrim.clear();
    this.looked = false;
    this.lastGitAt = 0;
  }

  /** A list that is there and cannot be read now is not taken for damaged: the pool waits for it (w11545). */
  private load() {
    const was = this.unread;
    // A damaged file (a hard reset, BEAST's WHEA errors) falls back to its newest good version: read as empty, the pool
    // would forget its sandboxes, and the portal their labels and agents with them (w424).
    let rows: Rec[] | undefined;
    try {
      const read = readSandboxList(this.o.stateFile);
      rows = read.rows as Rec[] | undefined;
      if (read.said) this.o.onEvent({ text: `this computer's ${read.said}` });
      this.unread = undefined;
    } catch (e) {
      if (e instanceof UnreadableNow) {
        this.unread = `the list of sandboxes cannot be read yet: ${e.message}`;
        // Again every 10 minutes: the first may come before the portal is linked, and nothing starts here until a person helps.
        if (was === undefined || Date.now() - this.unreadSaid >= 10 * 60_000) {
          this.unreadSaid = was === undefined ? Date.now() - 9 * 60_000 : Date.now();
          this.o.onEvent({ text: `${this.unread}; tried again at each look, and no sandbox is used until then` });
        }
        return;
      }
      this.unread = undefined;
      this.o.onEvent({ text: `could not read ${this.o.stateFile}: ${(e as Error).message}` });
    }
    for (const r of rows ?? []) {
      // A remake a daemon restart cut off (LothLaptop's slot1, w1918: the update that followed the fix landed mid-checkout):
      // ready again, so remakeGone makes it again in this run, picking up the worktree it had added.
      if (r.status === 'creating' && r.remaking) Object.assign(r, { status: 'ready', statusDetail: undefined });
      // w11600: a delete cut off while it still looked for unsaved work deleted nothing.
      else if (r.status === 'deleting' && r.removal?.from === 'ready' && !r.removal.cleared) Object.assign(r, { status: 'ready', statusDetail: undefined, removal: undefined });
      // A create or delete a daemon restart cut off: say so; delete_sandbox finishes it.
      else if (r.status === 'creating' || r.status === 'deleting') Object.assign(r, { status: 'error', statusDetail: `interrupted while ${r.status} (the daemon restarted); delete it and create it again` });
      // A trim a restart cut off: the caches are intact or partly trimmed, both fine; the sandbox is free again.
      else if (r.status === 'cleanup') Object.assign(r, { status: 'ready', statusDetail: undefined });
      // A slot repo conversion (w5614) a restart cut between its two renames: finish it.
      try {
        if (finishConversion(r.path)) this.o.onEvent({ text: `sandbox ${r.id}: finished its conversion to a slot repo, which a restart had cut off` });
      } catch (e) {
        this.o.onEvent({ text: `sandbox ${r.id}: could not finish its conversion to a slot repo: ${(e as Error).message}` });
      }
      this.recs.set(r.id, r);
    }
  }

  private save() {
    // The file is the other daemon's now, or its last word waits to be read back (w11545).
    if (this.yielded !== undefined || this.unread !== undefined) return;
    try {
      fs.mkdirSync(path.dirname(this.o.stateFile), { recursive: true });
      if (this.o.scope) for (const r of this.recs.values()) r.scope = this.o.scope;
      // Fsynced, with the last good versions kept beside it (server/durable.ts). In place (w5957): workers' fences give
      // sandboxes.json back (server/daemonReads.ts FENCE_FILE_WRITERS), and a rename would make a file they cannot read.
      writeJsonDurable(this.o.stateFile, [...this.recs.values()], { indent: 2, inPlace: true });
      this.unsaved = false;
    } catch (e) {
      if (this.unsaved) return; // said already
      this.unsaved = true;
      this.o.onEvent({ text: `could not save ${this.o.stateFile}: ${(e as Error).message}` });
    }
  }

  private changed(r?: Rec, patch?: Partial<Rec>) {
    if (r && patch) Object.assign(r, patch);
    if (r && this.recs.get(r.id) !== r) return; // removed meanwhile
    this.save();
    this.o.onChange();
  }

  /** w8391: whether a sandbox's Library is being copied from the seed now; the daemon trims the seed only when not. */
  copyingFromSeed(): boolean {
    return this.seedCopies > 0 || this.reseeding;
  }

  /**
   * w8391: the daemon's seed trim starts only when no copy from the seed runs, and no copy starts while it runs (a copy reading
   * an entry the trim removes brings half an entry over, the w1211 build failure). False: a copy runs, trim later.
   */
  beginSeedTrim(): boolean {
    if (this.copyingFromSeed() || this.seedTrimming) return false;
    this.seedTrimming = true;
    return true;
  }

  endSeedTrim(): void {
    this.seedTrimming = false;
  }

  /** Every sandbox, for the portal (small: at most maxSandboxes). */
  list(): DaemonSandbox[] {
    return [...this.recs.values()].map((r) => {
      const u = this.unityState.get(r.id) ?? { state: 'stopped' as const };
      const { startedAt: _s, ...unity } = u;
      return { id: r.id, branch: r.branch, base: r.base, path: r.path, createdAt: r.createdAt, status: r.status, statusDetail: r.statusDetail, unity: { ...unity, logPath: unity.logPath ?? r.logPath }, git: this.git.get(r.id), ...(r.idleClosed ? { idleClosed: r.idleClosed } : {}) };
    });
  }

  /** The pids of a sandbox's editor processes now (w1746). */
  async editorPids(id: string): Promise<number[]> {
    return this.editorFor(this.require(id)).unity.editors(await this.d.procs()).map((e) => e.pid);
  }

  /** Whether its editor was closed idle (w1746), and how; undefined when not. */
  idleClosedOf(id: string): MachineSandboxIdleClosed | undefined {
    return this.recs.get(id)?.idleClosed;
  }

  /**
   * Close a sandbox's running editor because its Live view sat idle (w1746): `close` saves and quits it through the editor
   * (machine/liveIdle.ts idleCloseEditor). Closed: the sandbox is marked (list_sandboxes shows it, the next turn reopens
   * it). The crash watch is told first, so the quit is not taken for a crash and restarted.
   */
  async idleClose(id: string, minutes: number, close: () => Promise<IdleCloseResult>): Promise<IdleCloseResult> {
    const r = this.require(id);
    if (r.status !== 'ready') return { closed: false, saved: [], text: `skipped: the sandbox is ${r.status}` };
    if (this.unityState.get(id)?.state !== 'running' || this.queuedBoots.has(id)) return { closed: false, saved: [], text: 'skipped: its editor is not up and running' };
    const pids = await this.editorPids(id);
    const watch = this.editorFor(r).watch;
    watch?.expectExit(10 * 60_000);
    const res = await close();
    if (!res.closed) {
      if (!res.quitting) watch?.expectExit(0); // still in use: watched for hangs again (w1829)
      return res;
    }
    this.idleClosedPids.set(id, pids);
    this.stoppedAt.set(id, this.d.now());
    this.unityState.set(id, { state: 'stopped', detail: `closed: Live view idle ${minutes} min; reopens on resume`, logPath: this.unityState.get(id)?.logPath });
    this.changed(r, { idleClosed: { at: new Date(this.d.now()).toISOString(), minutes, ...(res.saved.length ? { saved: res.saved } : {}) } });
    return res;
  }

  /**
   * Close a sandbox's running editor for another worker's timed run (w1829, machine/benchTurn.ts): `close` saves and quits
   * it through the editor (machine/liveIdle.ts idleCloseEditor). Closed: the sandbox is marked, the panel and list_sandboxes
   * say why, and the turn's end starts it again. The crash watch is told first, so the quit is not restarted, and the mark
   * is written before the quit is sent: a daemon restart while it quits still reopens it.
   */
  async benchClose(id: string, by: string, ticket: string, detail: string, close: () => Promise<IdleCloseResult>): Promise<IdleCloseResult> {
    const r = this.require(id);
    if (r.status !== 'ready') return { closed: false, saved: [], text: `skipped: the sandbox is ${r.status}` };
    if (this.unityState.get(id)?.state !== 'running' || this.queuedBoots.has(id)) return { closed: false, saved: [], text: 'skipped: its editor is not up and running' };
    const pids = await this.editorPids(id);
    const watch = this.editorFor(r).watch;
    watch?.expectExit(10 * 60_000);
    const mark: MachineSandboxBenchClosed = { at: new Date(this.d.now()).toISOString(), by, ticket, pids };
    this.changed(r, { benchClosed: mark });
    let res: IdleCloseResult;
    try {
      res = await close();
    } catch (e) {
      res = { closed: false, saved: [], text: `skipped: ${(e as Error).message}` };
    }
    if (!res.closed) {
      // Still running: no close happened (a quit it took and is still on keeps its mark, and the editor's pid with it).
      if (!res.quitting) {
        watch?.expectExit(0);
        if (this.recs.get(id)?.benchClosed === mark) this.changed(r, { benchClosed: undefined });
      }
      return res;
    }
    this.stoppedAt.set(id, this.d.now());
    this.unityState.set(id, { state: 'stopped', detail, logPath: this.unityState.get(id)?.logPath });
    this.changed(r, { benchClosed: { ...mark, ...(res.saved.length ? { saved: res.saved } : {}) } });
    return res;
  }

  /**
   * w2116: force-stop an editor a timed run's turn is closing, after a modal dialog held its quit up and its scenes were
   * backed up (machine/liveIdle.ts idleCloseEditor's rescue). Unlike a stop asked for, its close mark stays, so the turn's
   * end starts it again.
   */
  async benchForceStop(id: string): Promise<string> {
    const ed = this.editorFor(this.require(id));
    ed.watch?.expectExit(10 * 60_000);
    return ed.unity.stop({ force: true });
  }

  /** The sandboxes a timed run's turn closed that are not open again yet (w1829): when, by which ticket, and their start. */
  benchClosedList(): { id: string; at: number; ticket: string; reopenAt?: number; starting: boolean }[] {
    return [...this.recs.values()]
      .filter((r) => r.benchClosed)
      .map((r) => {
        const c = r.benchClosed!;
        const starting = this.queuedBoots.has(r.id) || this.bootTickets.has(r.id) || this.unityState.get(r.id)?.state === 'starting';
        return { id: r.id, at: Date.parse(c.at), ticket: c.ticket ?? '', ...(c.reopenAt ? { reopenAt: Date.parse(c.reopenAt) } : {}), starting };
      });
  }

  /**
   * The turn that closed it ended (w1829): start its editor again (a shared ticket: it comes back in the next shared turn,
   * or queues) and keep the note its worker's next message starts with. The mark stays until the editor runs (look()), so
   * a start refused or not made at its turn is asked for again. Throws when it cannot start.
   */
  async benchReopen(id: string): Promise<string> {
    const r = this.require(id);
    const c = r.benchClosed;
    if (!c) return 'not closed';
    const text = await this.unity(id, 'start');
    const first = !c.reopenAt;
    const saved = c.saved?.length ? ` It saved ${c.saved.join(', ')} first.` : '';
    this.changed(r, {
      benchClosed: { ...c, pids: [], reopenAt: new Date(this.d.now()).toISOString() },
      ...(first ? { benchNote: `[bench turn] Your sandbox's Unity editor was closed at ${c.at.slice(11, 16)}Z for ${c.by} (${isPersonTicket(c.ticket) ? 'w1894: while a person plays the game on this machine, the agents\' editors, players and builds yield to it' : c.ticket?.startsWith('slot:') ? 'w5324: a higher-priority run took its Unity slot; it was closed only while idle (no play mode, compile, import, test run or build), and it stayed closed while that run waited or ran' : "w1829: while another worker's exclusive bench ticket times a run, nothing else runs on this machine"}).${saved} Its assets were saved too: check git status.${c.ticket?.startsWith('slot:') ? '' : ' Anything in play mode then is gone.'} It is starting again now (${text.slice(0, 200)}); mcp__machine__unity status says when it is up.` } : {}),
    });
    return text;
  }

  /** Its editor was asked to start again after a turn and still does not run (w1829): the mark goes, its worker is told. */
  benchGiveUp(id: string, tries: number) {
    const r = this.recs.get(id);
    const c = r?.benchClosed;
    if (!r || !c) return;
    this.changed(r, { benchClosed: undefined, benchNote: `[bench turn] Your sandbox's Unity editor was closed at ${c.at.slice(11, 16)}Z for ${c.by} (w1829) and did not come back after ${tries} starts; FF Factory stopped trying. Start it with mcp__machine__unity start when you need it (its status and log say why it did not run).` });
    this.o.onEvent({ text: `sandbox ${id}: its editor, closed for ${c.by}, did not run again after ${tries} starts; left stopped (w1829)`, sandbox: id, unity: true });
  }

  /** The note about a timed run's close for the next message to a worker in this sandbox, once (w1829). */
  takeBenchNote(id: string | undefined): string | undefined {
    const r = id ? this.recs.get(id) : undefined;
    const n = r?.benchNote;
    if (r && n) this.changed(r, { benchNote: undefined });
    return n;
  }

  /** Its Live view ended while its editor was closed idle (w1746): nothing is to reopen for it any more. */
  forgetIdleClosed(id: string) {
    const r = this.recs.get(id);
    if (r) this.clearIdleClosed(r);
  }

  /** The editor of a sandbox closed idle starts again (w1746): the mark goes, whoever starts it. */
  private clearIdleClosed(r: Rec) {
    this.idleClosedPids.delete(r.id);
    if (r.idleClosed) this.changed(r, { idleClosed: undefined });
  }

  diskState() {
    return this.disk;
  }

  /** The path of a sandbox (the daemon's guard and image roots). */
  pathOf(id: string): string | undefined {
    return this.recs.get(id)?.path;
  }

  /** w11567: whose sandbox `id` is, by its label. */
  scopeOf(id: string): string | undefined {
    return this.recs.get(id)?.scope;
  }

  /** The same for the sandbox a path lies in. */
  scopeAt(file: string): string | undefined {
    const at = path.resolve(file);
    return [...this.recs.values()].find((r) => !path.relative(r.path, at).startsWith('..') && !path.isAbsolute(path.relative(r.path, at)))?.scope;
  }

  paths(): string[] {
    return [...this.recs.values()].map((r) => r.path);
  }

  /** The editor is known to be stopped or crashed (polled at least once): only then may its Temp and logs go (w459). */
  editorKnownStopped(id: string): boolean {
    const s = this.unityState.get(id)?.state;
    return s === 'stopped' || s === 'crashed';
  }

  /** Its editor was stopped with the tool within `ms`: a worker stopping it to build its own project keeps its turn. */
  stoppedWithin(id: string, ms: number): boolean {
    return this.d.now() - (this.stoppedAt.get(id) ?? -Infinity) < ms;
  }

  editorUp(id: string): boolean {
    const s = this.unityState.get(id)?.state;
    return s === 'starting' || s === 'running' || this.slotTaken.has(id);
  }

  private require(id: string): Rec {
    const r = this.recs.get(id);
    if (!r && this.unread !== undefined) throw new Error(this.unread);
    if (!r) throw new Error(`no sandbox "${id}" on this machine (have: ${[...this.recs.keys()].join(', ') || 'none'})`);
    return r;
  }

  private need(): SandboxPoolSettings {
    const none = this.yielded ?? this.unread;
    if (none !== undefined) throw new Error(none);
    if (!this.settings) throw new Error('this machine has no sandboxes: give add_machine a sandbox_root (and redeploy)');
    return this.settings;
  }

  /**
   * A warning before an editor starts on a cold Library near the disk's line, or undefined (w3502): Unity re-imports the whole
   * project then, and on LothDesktop 2026-11-07 slot1's re-import took V: from 37.8 to 14.2 GB free and blocked workers (w3482).
   * The start goes ahead (the disk check refuses it once the line is crossed); the warning tells the worker and the portal why
   * the disk may fall. Cold: no Library/ArtifactDB, the database a warm Library always has.
   */
  async coldLibraryWarning(sb: { path: string }): Promise<string | undefined> {
    if (fs.existsSync(path.join(sb.path, 'Library', 'ArtifactDB'))) return undefined;
    const s = this.need();
    const free = await this.d.freeBytes(fs.existsSync(s.root) ? s.root : path.dirname(s.root));
    if (free === undefined || free >= (s.diskWarnGB + LIBRARY_REIMPORT_GB) * GB) return undefined;
    return `Warning (w3502): its Unity Library is cold (no Library/ArtifactDB), so this start re-imports the project, which writes about ${LIBRARY_REIMPORT_GB} GB; with ${(free / GB).toFixed(0)} GB free on ${s.root} that may cross disk_warn_gb ${s.diskWarnGB}, and then no new editor starts until space is freed.`;
  }

  /** Throws unless the sandbox volume keeps `diskWarnGB` + `extraGB` free. Unknown free space is not an error. */
  private async requireFreeSpace(extraGB: number, what: string) {
    const s = this.need();
    const free = await this.d.freeBytes(fs.existsSync(s.root) ? s.root : path.dirname(s.root));
    if (free === undefined) return;
    const need = s.diskWarnGB + extraGB;
    if (free < need * GB) throw new Error(`not enough disk for ${what}: ${(free / GB).toFixed(0)} GB free on ${s.root}, need ${need} GB (disk_warn_gb ${s.diskWarnGB}${extraGB ? ` + ${extraGB}` : ''}); delete a sandbox first`);
  }

  /** Validate and record the sandbox; the fetch, checkout and Library copy continue in the background. */
  async create(req: { id: string; branch: string; base: string; seedLibrary: boolean; startUnity: boolean }): Promise<DaemonSandbox> {
    const s = this.need();
    const id = slugify(req.id);
    if (!SLUG.test(id) || id !== req.id) throw new Error(`"${req.id}" is not a usable sandbox name (lower-case letters, digits and dashes)`);
    if (this.recs.has(id)) throw new Error(`sandbox "${id}" already exists on this machine`);
    if (this.recs.size >= s.maxSandboxes) throw new Error(`already ${this.recs.size} sandboxes on this machine (max_sandboxes ${s.maxSandboxes}); delete one first`);
    if (id === path.basename(this.o.repoPath).toLowerCase()) throw new Error(`"${id}" is the main clone's folder name: its Unity instance would collide with the main clone's`);
    if ((s.protectedPaths ?? []).some((p) => slugify(path.win32.basename(p)) === id || path.win32.basename(p).toLowerCase() === id)) throw new Error(`"${id}" is the folder name of a protected checkout: its Unity instance would collide with that editor's`);
    const dir = path.join(s.root, id);
    if (fs.existsSync(dir)) throw new Error(`${dir} already exists on disk; delete it or pick another name`);
    if (!deletable(dir, id, s.root, this.o.repoPath)) throw new Error(`${dir} overlaps the main clone ${this.o.repoPath}; pick another sandbox_root`);
    const linked = await linkedProblem(dir, s.root); // w11566: git would make the worktree wherever a link leads
    if (linked) throw new Error(linked);
    const problem = await sandboxBranchProblem(req.branch, this.d.git);
    if (problem) throw new Error(problem);
    if (req.base.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(req.base)) throw new Error(`base "${req.base}" is not a usable ref`);
    if (this.disk.level !== 'ok') throw new Error(`disk space is ${this.disk.level} on ${s.root} (${((this.disk.freeBytes ?? 0) / GB).toFixed(0)} GB free); new sandboxes wait until space is freed`);
    const holder = this.slotMode() ? this.slotBranchHolder(id, req.branch, true) : undefined;
    if (holder) throw new Error(`branch ${req.branch} is checked out in sandbox ${holder}: one sandbox holds a branch at a time`);
    if (this.recs.has(id)) throw new Error(`sandbox "${id}" already exists on this machine`); // raced another create
    const r: Rec = { id, branch: req.branch, base: req.base, path: dir, createdAt: new Date(this.d.now()).toISOString(), status: 'creating', statusDetail: 'queued', unmade: true };
    this.recs.set(id, r);
    this.changed();
    const abort = new AbortController();
    this.provisioning.set(id, abort);
    this.busy.add(id);
    void this.provision(r, req.seedLibrary, req.startUnity, abort.signal).finally(() => {
      this.provisioning.delete(id);
      this.busy.delete(id);
    });
    return this.list().find((x) => x.id === id)!;
  }

  private async provision(r: Rec, seedLibrary: boolean, startUnity: boolean, signal: AbortSignal, remake = false) {
    const step = (detail?: string) => {
      if (signal.aborted) throw new Error('cancelled');
      if (detail) this.changed(r, { statusDetail: detail });
    };
    const must = async (args: string[], timeoutMs: number) => {
      const res = await this.d.git(args, { timeoutMs, signal });
      if (res.code !== 0) throw new Error(`git ${args.filter((a) => !a.includes(path.sep) && !a.includes('/')).slice(0, 3).join(' ')} failed (${res.code}): ${tail(res.stderr || res.stdout)}`);
      return res;
    };
    try {
      fs.mkdirSync(this.need().root, { recursive: true });
      step('checking disk space');
      await this.requireFreeSpace(0, 'a new worktree');
      step('waiting for the main clone');
      await withBaseRepoLock(async () => {
        step('fetching origin');
        // w7773: the main clone's origin must be a GitHub repository before the daemon fetches it (w6099), and w7790: the
        // fetch takes the URL that was checked, in the daemon's own git folder, reading none of the store's config.
        const net = this.storeNet();
        if (!net) throw new Error(`no git folder in the main clone ${this.o.repoPath}; the sandbox was not made`);
        const failed = await fetchStoreOrigin(this.d.git, net, `sandbox ${r.id}'s fetch of origin in the main clone`, signal);
        if (failed) throw new Error(`${failed}; the sandbox was not made`);
        // git-lfs writes lfs.repositoryformatversion into the clone's shared .git/config the first time it runs there (the
        // checkout's smudge and the dedup below, both outside this lock). A worktree add of another sandbox reading that
        // config meanwhile failed on Windows: "unable to access '.git/config': Permission denied" (w3337: CI's w1918 run on
        // 2026-11-07). Written here, under the lock, git-lfs finds it and never writes the file again (measured).
        if ((await this.d.git(['config', '--get', 'lfs.repositoryformatversion'], { signal })).code !== 0) await must(['config', 'lfs.repositoryformatversion', '0'], 60_000);
        // A remake a daemon restart cut off: the worktree it added is there (repaired, in case the cut came before the repair),
        // so only the checkout below is left to do. A .git that no longer leads to the clone is dropped and added again.
        let added = false;
        if (remake && fs.existsSync(path.join(r.path, '.git'))) {
          await this.d.git(['worktree', 'repair', r.path], { signal });
          added = (await this.d.git(['-C', r.path, 'rev-parse', '--verify', '--quiet', 'HEAD'], { signal })).code === 0;
          if (!added) fs.rmSync(path.join(r.path, '.git'), { recursive: true, force: true });
          fs.rmSync(`${r.path}.remake`, { recursive: true, force: true });
        }
        // A remade sandbox (remakeGone): the clone may still list the old folder as a worktree, which would refuse the add.
        if (remake) await this.d.git(['worktree', 'prune'], { signal });
        // An agent's folder (remakeGone): git adds a worktree only into a missing or empty folder, and a folder an agent
        // runs in cannot be moved on Windows. The worktree is added beside it and its .git moved in (git worktree repair);
        // what the agent put there stays. A folder holding a checkout's own files is left as it is.
        let into = r.path;
        if (remake && !added && fs.existsSync(r.path) && fs.readdirSync(r.path).length) {
          const tracked = new Set((await must(['ls-tree', '--name-only', 'HEAD'], 60_000)).stdout.split('\n').map((x) => x.trim().toLowerCase()).filter(Boolean));
          const clash = fs.readdirSync(r.path).filter((n) => tracked.has(n.toLowerCase()));
          if (clash.length) throw new Error(`${r.path} has no .git but holds a checkout's files (${clash.slice(0, 5).join(', ')}): left as it is; delete_sandbox, then create_sandbox`);
          into = `${r.path}.remake`;
          fs.rmSync(into, { recursive: true, force: true });
        }
        if (added) return;
        if (this.slotMode()) {
          // w5614: its own repo, borrowing the clone's objects (machine/slotRepo.ts); the checkout below is the same.
          step(`making a slot repo on ${r.branch}`);
          const note = await guardStorePrune(this.d.git, signal);
          if (note) this.o.log?.(`sandbox ${r.id}: ${note}`);
          r.base = (await makeSlotRepo(this.d.git, into, r.branch, r.base, signal)).base;
          if (into !== r.path) {
            fs.renameSync(path.join(into, '.git'), path.join(r.path, '.git'));
            fs.rmSync(into, { recursive: true, force: true });
          }
          return;
        }
        step(`creating worktree on ${r.branch}`);
        const local = await this.d.git(['rev-parse', '--verify', '--quiet', `refs/heads/${r.branch}`], { signal });
        const remote = await this.d.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${r.branch}`], { signal });
        // Its base may have been its own branch on origin (a create that tracked it), never pushed again: the default branch then.
        if (remake && local.code !== 0 && remote.code !== 0 && (await this.d.git(['rev-parse', '--verify', '--quiet', `${r.base}^{commit}`], { signal })).code !== 0) r.base = 'HEAD';
        step();
        const linked = await linkedProblem(into, this.need().root); // w11566: looked at again, the fetch took a while
        if (linked) throw new Error(linked);
        // --no-checkout keeps the lock short; the checkout below touches only this worktree.
        if (local.code === 0) await must(['worktree', 'add', '--no-checkout', into, r.branch], 10 * 60_000);
        else if (remote.code === 0) {
          await must(['worktree', 'add', '--no-checkout', '--track', '-b', r.branch, into, `origin/${r.branch}`], 10 * 60_000);
          r.base = `origin/${r.branch}`;
        } else await must(['worktree', 'add', '--no-checkout', '--no-track', '-b', r.branch, into, r.base], 10 * 60_000);
        if (into !== r.path) {
          fs.renameSync(path.join(into, '.git'), path.join(r.path, '.git'));
          await must(['worktree', 'repair', r.path], 60_000);
          fs.rmSync(into, { recursive: true, force: true });
        }
      });
      step(`checking out ${r.branch}`);
      const co = await this.d.git(['-C', r.path, 'reset', '--hard', '--quiet'], { timeoutMs: 60 * 60_000, signal });
      if (co.code !== 0) throw new Error(`checkout failed (${co.code}): ${tail(co.stderr || co.stdout)}`);
      // w8365: git-lfs hard-linked the main clone's objects into a slot repo's .git; give each its own copy.
      if (isSlotRepo(r.path)) await this.unlinkLfs(r, signal);
      step('sharing the LFS files with the clone (git lfs dedup)');
      this.o.log?.(`sandbox ${r.id}: ${lfsDedupWords(await lfsDedup(this.d.git, r.path, signal))}`);
      if (seedLibrary && !fs.existsSync(path.join(r.path, 'Library'))) {
        const others = [...this.recs.values()].filter((x) => x.id !== r.id).map((x) => ({ path: x.path, status: x.status, editorUp: this.editorUp(x.id) }));
        const settings = this.need();
        let src = librarySource(this.o.repoPath, others, hasLibrary, settings.librarySeed);
        if (src) {
          // A full copy (robocopy onto NTFS) writes the whole Library, about 100 GB for a seed that has built players
          // for a while (w628): with the guard at 20 GB, the flat 30 GB allowance would let it fill the disk.
          step('measuring the Library to copy');
          const full = await this.d.libraryCopyBytes?.(src, settings.librarySeedCopy);
          const gb = Math.max(settings.librarySeedGB ?? this.o.librarySeedGB ?? 30, full === undefined ? 0 : Math.ceil(full / GB));
          step('checking disk space for the Library copy');
          await this.requireFreeSpace(gb, `the Library copy (~${gb} GB)`);
          step(`copying the warm Library from ${src} (a few minutes)`);
          // The configured seed is cleaned on purpose and keeps its caches (a warm start); any other source (the main clone's, a sandbox's)
          // may carry the BuildCache and BurstCache it grew over days: those stay behind (w898, 4.8-12.7 GB each on lothdesktop).
          // w8391: never while the daemon trims the seed (its trim gives up after TRIM_DEFAULTS.timeoutMs); no await between the
          // look and the count, so a trim cannot start in between.
          if (this.seedTrimming) step('waiting for the daemon to finish trimming the Library seed (at most 10 min)');
          while (this.seedTrimming && !signal.aborted) await new Promise((res) => setTimeout(res, 2_000));
          signal.throwIfAborted();
          // w10337: an unused seed may have been removed during the wait.
          if (!fs.existsSync(src)) src = librarySource(this.o.repoPath, others, hasLibrary, this.need().librarySeed) ?? src;
          step(`copying the warm Library from ${src} (a few minutes)`);
          this.seedCopies++;
          try {
            await this.d.copyTree(src, path.join(r.path, 'Library'), signal, settings.librarySeedCopy, src === settings.librarySeed ? undefined : LIBRARY_CACHES);
          } finally {
            this.seedCopies--;
          }
          // The copy keeps the other project's script-to-class mappings: the first editor start reimports the scripts.
          const common = await this.d.git(['-C', r.path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { signal });
          if (common.code !== 0) throw new Error(`could not find the repo's git folder (${common.code}): ${tail(common.stderr)}`);
          armScriptReimport(r.path, common.stdout.trim());
        }
      }
      step();
      this.git.set(r.id, await this.d.gitStatus(r.path));
      this.changed(r, { status: 'ready', statusDetail: undefined, remaking: undefined, unmade: undefined });
      if (startUnity) await this.unity(r.id, 'start').catch((e) => this.changed(r, { statusDetail: `ready, but Unity did not start: ${(e as Error).message}` }));
    } catch (e) {
      if (signal.aborted) return; // remove() owns it now
      this.changed(r, { status: 'error', statusDetail: (e as Error).message, remaking: undefined });
    }
  }

  private alone<T>(id: string, op: () => Promise<T>): Promise<T> {
    return this.o.alone ? this.o.alone(id, op) : op();
  }

  /**
   * A free sandbox whose folder is gone while the sandbox root and the main clone are there: its worktree is made again, on its
   * branch, as a create makes it (w1918: LothLaptop's V: was reset to an empty drive; the pool's records stayed on D:, the update
   * cloned the repo again, and slot1 stayed "ready" with git "unknown", so no worker could start there). A drive that is not
   * attached has no sandbox root, so nothing is remade then. The branch comes from the clone (a bare clone of origin has every
   * pushed branch), else origin's, else its base, else the clone's default branch: work never pushed went with the drive.
   * Once per sandbox per daemon run: a remake that fails shows the error, and delete_sandbox then create_sandbox takes over.
   * An empty folder counts as gone (w1915: LothLaptop's slot1 came back as an empty folder, the worker's own directory, so
   * nothing remade it); git makes a worktree in an empty folder. A remake a daemon restart cut off is made again in the next run
   * (Rec.remaking), from the worktree it had added.
   */
  private async remakeGone() {
    // Off the event loop (w11807); only when one looks gone is it looked at again here, right before it is made again.
    const at = this.settings?.root;
    const ready = [...this.recs.values()].filter((r) => r.status === 'ready' && !this.busy.has(r.id) && !this.remade.has(r.id));
    if (!at || !ready.length) return;
    const gone = await startCheck('notes', 'goneSandboxes', at, this.o.repoPath, ready.map((r) => r.path));
    if (!gone.length && !ready.some((r) => r.remaking)) return;
    const s = this.settings;
    if (!s || !fs.existsSync(s.root)) return;
    if (!fs.existsSync(path.join(this.o.repoPath, 'HEAD')) && !fs.existsSync(path.join(this.o.repoPath, '.git'))) return;
    for (const r of [...gone.map((i) => ready[i]), ...ready.filter((x, i) => x.remaking && !gone.includes(i))]) {
      if (this.recs.get(r.id) !== r || r.status !== 'ready' || this.busy.has(r.id) || this.remade.has(r.id) || (!isGone(r.path) && !r.remaking)) continue;
      if (!deletable(r.path, r.id, s.root, this.o.repoPath) || (await linkedProblem(r.path, s.root))) continue;
      this.remade.add(r.id);
      const live = this.o.liveAgents?.(r.id) ?? 0;
      const what = fs.existsSync(r.path) ? `its folder ${r.path} has no checkout (the drive was reset or emptied; an agent start made the folder again)` : `its folder ${r.path} is gone (the drive was reset or emptied)`;
      const text = `sandbox ${r.id}: ${what}; making its worktree again on ${r.branch}${live ? ` (${live} agent(s) there now: they run on in it once it is ready)` : ''}`;
      this.o.log?.(text);
      this.o.onEvent({ text, sandbox: r.id });
      this.git.delete(r.id);
      this.changed(r, { status: 'creating', statusDetail: 'its folder was gone: making it again', remaking: true });
      const abort = new AbortController();
      this.provisioning.set(r.id, abort);
      this.busy.add(r.id);
      const make = this.alone(r.id, () => this.provision(r, true, false, abort.signal, true)).catch((e: Error) => {
        this.remade.delete(r.id);
        this.changed(r, { status: 'ready', statusDetail: `its folder was not made again: ${e.message}` });
      });
      void make.finally(() => {
        this.provisioning.delete(r.id);
        this.busy.delete(r.id);
      });
    }
  }

  /**
   * w11600: what a delete of the checkout at `dir` would lose, in words. Commits on branches and stashes are not in it: the
   * main clone has them, or takes them before the delete (keepSlotBranches). Build output is left out, as the save leaves it.
   */
  private async wouldLose(r: Rec, git: GitRun, deleteBranch: boolean): Promise<{ work: string[]; ignored: string[] }> {
    const dir = r.path;
    if (!fs.existsSync(dir)) return { work: [], ignored: [] };
    if (!fs.existsSync(path.join(dir, '.git'))) return { work: fs.readdirSync(dir).length ? ['it has no git folder, so nobody can say what in it is saved'] : [], ignored: [] };
    const built = (f: string) => SAVE_SKIPS.some((s) => f.replace(/\\/g, '/').toLowerCase().startsWith(s));
    const ours = (f: string) => f.startsWith(REIMPORT_FOLDER) || (f.endsWith('/') && fs.readdirSync(path.join(dir, f)).every((n) => `${f}${n}`.startsWith(REIMPORT_FOLDER)));
    const found = (await unsavedIn(dir, git)).filter((f) => !built(f));
    const ignored: string[] = [];
    for (const f of (await ignoredIn(dir, git)).filter((x) => !built(x))) {
      // What is no path (a failed look, a checkout inside Library) cannot be moved.
      if (!fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })) found.push(f);
      else if (!ours(f)) ignored.push(f);
    }
    for (const at of ['rebase-merge/autostash', 'rebase-apply/autostash']) {
      const p = await git(dir, ['rev-parse', '--git-path', at]);
      if (p.code !== 0) found.push('whether a rebase is unfinished could not be read');
      else if (fs.existsSync(path.resolve(dir, p.stdout.trim()))) found.push('the changes an unfinished rebase set aside');
    }
    if (deleteBranch) {
      const only = await git(dir, ['rev-list', '--max-count=50', r.branch, '--not', '--remotes']);
      const n = only.stdout.split('\n').filter(Boolean).length;
      if (only.code !== 0 || n) found.push(only.code !== 0 ? `the commits of ${r.branch} could not be listed` : `${n} commit(s) of ${r.branch} on no remote, and the branch goes too`);
    }
    return { work: found, ignored };
  }

  /**
   * w11600: the files git ignores and nothing makes again (screenshots, captures, local settings; every used game sandbox has some, and no
   * commit takes them) are moved out of the sandbox before its delete. A move on one disk copies nothing. All of them, or none and a throw.
   */
  private async moveAside(r: Rec, files: string[]): Promise<string> {
    const to = path.join(this.o.keepFiles?.() ?? path.join(path.dirname(this.need().root), 'backups', 'sandbox-files'), `${r.id}-${new Date(this.d.now()).toISOString().replace(/[:.]/g, '-')}`);
    const real = fs.realpathSync(r.path);
    const done: [string, string][] = [];
    try {
      for (const f of files) {
        const from = path.join(r.path, f);
        // Behind a link: the delete takes the link and leaves what it leads to.
        const place = path.relative(real, fs.realpathSync(path.dirname(from)));
        if (place.split(path.sep)[0] === '..' || path.isAbsolute(place)) continue;
        const at = path.join(to, f);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        try {
          fs.renameSync(from, at);
          done.push([from, at]);
        } catch (e) {
          // Another disk: a copy, and the delete takes the first one.
          if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
          await fs.promises.cp(from, at, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        }
      }
    } catch (e) {
      const stuck: string[] = [];
      for (const [from, at] of done.reverse()) {
        try {
          fs.renameSync(at, from);
        } catch {
          stuck.push(at);
        }
      }
      if (!stuck.length && fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true });
      throw new UnsavedWork(`its files that git ignores (${someFiles(files)}) could not be moved to ${to}: ${(e as Error).message}${stuck.length ? `; still there: ${someFiles(stuck)}` : ''}`);
    }
    return to;
  }

  /**
   * w11600: before anything of a sandbox is deleted: what it holds that is saved nowhere else is saved by the portal's own save
   * route (saveWork), and looked at again. Throws UnsavedWork while something is left. Returns what was checked, in words.
   */
  private async savedBeforeDelete(r: Rec, from: SandboxStatus, deleteBranch: boolean, o: RemoveOptions): Promise<{ checked: string; ignored: string[] }> {
    const only = (checked: string, ignored: string[] = []) => ({ checked, ignored });
    if (!fs.existsSync(r.path)) return only('its folder was gone already');
    if (r.unmade) return only('nothing: its creation never ended, so no worker was in it');
    if (from === 'error' && r.removal?.cleared) return only('nothing now: an earlier delete passed every check and was cut short');
    const git: GitRun = (cwd, args) => this.d.git(['-C', cwd, ...args], { timeoutMs: LOOK_GIT_MS });
    const words = (l: string[]) => `${someFiles(l)}`;
    const look = () => this.wouldLose(r, git, deleteBranch).catch((e: Error) => ({ work: [`the look for unsaved work failed (${e.message})`], ignored: [] as string[] }));
    let { work: found, ignored } = await look();
    const stashes = await git(r.path, ['stash', 'list', '--format=%gd']);
    const kept = `its branches${stashes.code !== 0 ? '' : ` and ${stashes.stdout.split('\n').filter(Boolean).length} stash(es)`} stay in the main clone`;
    if (o.lose && found.length + ignored.length) return only(`a person said to delete it and lose what it holds: ${words([...found, ...ignored.map((f) => `${f} (git ignores it)`)])}; ${kept}`);
    if (!found.length) return only(`nothing unsaved in it; ${kept}`, ignored);
    let saved = '';
    const why = await (async () => {
      // A checkout that is not whole would be saved as if a worker had deleted the rest of it.
      if (from !== 'ready') return `it was not saved: the sandbox was ${from}, not ready`;
      // Added to a commit, a repository inside is only a pointer to its commit: what it holds would not be saved.
      const inside = await git(r.path, ['ls-files', '--others', '--exclude-standard', '-z']);
      const repos = inside.stdout.split('\0').filter((f) => f.endsWith('/'));
      if (inside.code !== 0 || repos.length) return inside.code !== 0 ? 'it was not saved: git could not list its new files' : `it was not saved: there are git repositories inside it: ${words(repos)}`;
      const head = await git(r.path, ['symbolic-ref', '--short', '-q', 'HEAD']);
      if (head.code !== 0) return 'it was not saved: it is on no branch';
      const branch = head.stdout.trim();
      this.changed(r, { statusDetail: 'saving its unsaved work' });
      try {
        const res = await saveWork({ dir: r.path, branch, message: `Unsaved work of sandbox ${r.id}, saved before its delete (w11600)`, env: o.env, holdPush: o.holdPush, ...(await this.saveLayout()) });
        saved = res.notes.join('; ');
      } catch (e) {
        return `it could not be saved: ${(e as Error).message}`;
      }
      const left = await look();
      ignored = left.ignored;
      return left.work.length ? `the save (${saved}) could not take all of it, and this is left: ${words(left.work)}` : undefined;
    })();
    if (why) throw new UnsavedWork(`it holds work saved nowhere else: ${words(found)}; ${kept}; ${why}`);
    return only(`unsaved work was found (${words(found)}) and saved first: ${saved}; ${kept}`, ignored);
  }

  /** Stop its editor, remove the Library, the worktree and the folder; the branch stays unless deleteBranch. What is unsaved in it is saved first, or it stays (w11600). */
  async remove(id: string, deleteBranch = false, o: RemoveOptions = {}): Promise<string> {
    const r = this.require(id);
    if (r.status === 'deleting') throw new Error(`sandbox ${id} is already being deleted`);
    const s = this.need();
    if (!deletable(r.path, r.id, s.root, this.o.repoPath)) {
      this.changed(r, { status: 'error', statusDetail: `delete refused: ${r.path} is not a sandbox folder under ${s.root}` });
      throw new Error(`refusing to delete ${r.path}`);
    }
    // w11566: a link in its place would have the folder it leads to emptied. Looked at again before each removal below.
    const inPlace = async () => {
      const linked = await linkedProblem(r.path, s.root);
      if (linked) throw new Error(linked);
    };
    const linked = await linkedProblem(r.path, s.root);
    if (linked) throw new Error(`refusing to delete ${r.path}: ${linked}`); // its status stays: a drive that is away comes back
    this.warnLiveRun(id, r.path, 'delete');
    const prov = this.provisioning.get(id);
    // A trim leaves it ready.
    const from: SandboxStatus = r.status === 'cleanup' ? 'ready' : r.status;
    this.changed(r, { removal: { from, ...(from === 'error' && r.removal?.cleared ? { cleared: true } : {}) }, status: 'deleting', statusDetail: prov ? 'cancelling creation' : 'stopping' });
    if (prov) {
      prov.abort();
      for (let i = 0; i < 600 && this.busy.has(id); i++) await new Promise((res) => setTimeout(res, 100));
    }
    const problems: string[] = [];
    let checked = '';
    let last = '';
    try {
      const ed = this.editors.get(id);
      if (ed && ed.unity.editors(await this.d.procs()).length) {
        this.changed(r, { statusDetail: 'stopping Unity' });
        ed.watch?.expectExit();
        await ed.unity.stop({ force: false }).catch((e) => problems.push(`Unity: ${(e as Error).message}`));
      }
      this.changed(r, { statusDetail: 'looking for unsaved work' });
      await inPlace();
      const look = await this.savedBeforeDelete(r, from, deleteBranch, o);
      checked = look.checked;
      last = fs.existsSync(path.join(r.path, '.git')) ? await lastCommits(r.path, (cwd, args) => this.d.git(['-C', cwd, ...args], { timeoutMs: 60_000 })) : 'no git folder in it';
      // A slot repo's branches exist only in its own .git (w5614): they go into the clone first, or nothing is deleted.
      const slot = isSlotRepo(r.path);
      if (slot) {
        this.changed(r, { statusDetail: 'keeping its branches in the main clone' });
        const lost = await withBaseRepoLock(() => keepSlotBranches(this.d.git, r.id, r.path, r.branch));
        if (lost && !o.lose) throw new KeepFailed(lost);
        if (lost) checked += `; ${lost}`;
      }
      if (look.ignored.length) {
        await inPlace();
        const to = await this.moveAside(r, look.ignored);
        checked += `; ${look.ignored.length} file(s) or folder(s) git ignores (${someFiles(look.ignored)}) moved to ${to}`;
      }
      this.changed(r, { removal: { from, cleared: true } });
      this.changed(r, { statusDetail: 'removing Library' });
      const lib = path.join(r.path, 'Library');
      if (fs.existsSync(lib)) {
        await inPlace();
        const res = await this.d.removeTree(lib);
        if (fs.existsSync(lib)) problems.push(`Library removal failed (${res.code}): ${tail(res.stderr || res.stdout)}`);
      }
      if (!slot) {
        this.changed(r, { statusDetail: 'removing worktree' });
        await withBaseRepoLock(async () => {
          await inPlace();
          const res = await this.d.git(['worktree', 'remove', '--force', '--force', r.path], { timeoutMs: 30 * 60_000 });
          if (res.code !== 0 && fs.existsSync(r.path)) problems.push(`git worktree remove failed (${res.code}): ${tail(res.stderr)}`);
        });
      }
      if (fs.existsSync(r.path)) {
        await inPlace();
        const res = await this.d.removeTree(r.path);
        if (fs.existsSync(r.path)) problems.push(`folder removal failed (${res.code}): ${tail(res.stderr || res.stdout)}`);
      }
      await withBaseRepoLock(() => this.d.git(['worktree', 'prune']));
    } catch (e) {
      if (e instanceof UnsavedWork) {
        const detail = `delete refused: ${e.message}; nothing was deleted`;
        this.changed(r, { status: from === 'creating' ? 'error' : from, statusDetail: detail, removal: undefined });
        throw new Error(detail);
      }
      if (e instanceof KeepFailed) {
        const detail = `delete refused: ${e.message}; nothing was deleted`;
        this.changed(r, { status: 'error', statusDetail: detail });
        throw new Error(detail);
      }
      problems.push((e as Error).message);
    }
    if (fs.existsSync(r.path)) {
      const detail = `delete incomplete: ${r.path} still exists (a process may hold files in it). ${problems.join('; ')}`.trim();
      this.changed(r, { status: 'error', statusDetail: detail });
      throw new Error(detail);
    }
    let note = '';
    if (deleteBranch) {
      const res = await withBaseRepoLock(() => this.d.git(['branch', '-D', r.branch]));
      note = res.code === 0 ? ` and branch ${r.branch}` : `; deleting branch ${r.branch} failed: ${tail(res.stderr)}`;
    }
    this.recs.delete(id);
    this.editors.get(id)?.unity.release?.(); // w6991: a boot check still running ends with it
    this.editors.delete(id);
    this.unityState.delete(id);
    this.git.delete(id);
    this.endBoot(id);
    this.changed();
    o.report?.({ checked, last });
    return `Deleted sandbox ${id} (${r.path})${note}. Checked first: ${checked}.${problems.length ? ` Warnings: ${problems.join('; ')}` : ''}`;
  }

  /**
   * Take a worktree that already exists into the pool, as it is (the host migration, docs/beast-machine.md): it must be
   * a direct child of the sandbox root named `id` and a worktree of the main clone. Nothing on disk changes; an editor
   * already running on it is found by the next look (and keeps running).
   */
  async adopt(req: { id: string; path: string; branch: string; base: string; createdAt: string; logPath?: string }): Promise<string> {
    const s = this.need();
    const id = req.id;
    if (!SLUG.test(id)) throw new Error(`"${id}" is not a usable sandbox name`);
    if (this.recs.has(id)) throw new Error(`sandbox "${id}" already exists on this machine`);
    if (this.recs.size >= s.maxSandboxes) throw new Error(`already ${this.recs.size} sandboxes on this machine (max_sandboxes ${s.maxSandboxes})`);
    if (!deletable(req.path, id, s.root, this.o.repoPath)) throw new Error(`${req.path} is not a folder named ${id} directly in the sandbox root ${s.root}`);
    if (!fs.existsSync(req.path)) throw new Error(`${req.path} does not exist`);
    // w11566: a link of that name would have the pool empty and delete the folder it leads to; its log is read out to the portal.
    const led = await linkedProblem(req.path, s.root);
    if (led) throw new Error(led);
    if (req.logPath && (await placeProblem(req.logPath, req.path))) throw new Error(`the log ${req.logPath} is not in sandbox ${id}'s own folder`);
    const common = await this.d.git(['-C', req.path, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (common.code !== 0) throw new Error(`${req.path} is not a git worktree: ${tail(common.stderr || common.stdout)}`);
    // A slot repo (w5614) is its own repo: it must borrow this machine's clone's objects instead.
    const slot = isSlotRepo(req.path);
    if (slot && !borrowsFrom(req.path, await storeGitDir(this.d.git))) throw new Error(`${req.path} is a slot repo that does not borrow from this machine's main clone ${this.o.repoPath}`);
    // Real paths: git names the folder as the file system resolves it (a symlinked temp folder on a Mac, a junction on Windows).
    const real = (p: string) => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return p;
      }
    };
    // A worker root's clone is bare (w513): its git folder is the clone itself.
    const own = [path.join(this.o.repoPath, '.git'), this.o.repoPath].map(real);
    if (!slot && !own.some((p) => samePath(real(common.stdout.trim()), p))) throw new Error(`${req.path} is a worktree of ${common.stdout.trim()}, not of this machine's main clone ${this.o.repoPath}`);
    const head = await this.d.git(['-C', req.path, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branch = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : req.branch;
    if (this.recs.has(id)) throw new Error(`sandbox "${id}" already exists on this machine`); // raced another adopt
    const r: Rec = { id, branch, base: req.base, path: req.path, createdAt: req.createdAt, status: 'ready', logPath: req.logPath };
    this.recs.set(id, r);
    this.git.set(id, await this.d.gitStatus(r.path).catch(() => undefined));
    this.changed();
    void this.tick();
    return `Adopted sandbox ${id} (${r.path}, branch ${branch}).`;
  }

  /** Drop a sandbox from the pool without touching its folder, branch or editor (the migration back). */
  release(id: string): string {
    const r = this.require(id);
    if (this.busy.has(id) || r.status === 'creating' || r.status === 'deleting') throw new Error(`sandbox ${id} is ${r.status}; wait until it is done`);
    this.warnLiveRun(id, r.path, 'release');
    this.recs.delete(id);
    this.editors.get(id)?.unity.release?.(); // w6991: a boot check still running ends with it
    this.editors.delete(id);
    this.unityState.delete(id);
    this.git.delete(id);
    this.endBoot(id);
    this.changed();
    return `Released sandbox ${id}; ${r.path} and its editor are left as they are.`;
  }

  /**
   * w9596: rename a game sandbox in place (`fromId` -> `toId`) on the same volume, never copying (so ReFS block clones,
   * APFS clones and hard links stay intact). Refuses while busy, creating, deleting, trimming, or while an editor, build
   * or live run holds the folder. Updates git worktree metadata (or renames a slot repo directly) and sandboxes.json.
   */
  async rename(fromId: string, toId: string): Promise<{ from: string; to: string; oldPath: string; newPath: string; kind: 'slot-repo' | 'worktree' | 'plain' }> {
    const r = this.require(fromId);
    if (fromId === toId) throw new Error(`sandbox "${fromId}" already has that name`);
    if (!SLUG.test(toId)) throw new Error(`"${toId}" is not a usable sandbox name`);
    if (this.recs.has(toId)) throw new Error(`sandbox "${toId}" already exists on this machine`);
    if (this.busy.has(fromId) || this.provisioning.has(fromId) || r.status === 'creating' || r.status === 'deleting' || r.status === 'cleanup') {
      throw new Error(`sandbox ${fromId} is ${r.status}; wait until it is done`);
    }
    const s = this.need();
    if (!deletable(r.path, r.id, s.root, this.o.repoPath)) {
      throw new Error(`refusing to rename ${r.path}: not a direct child of ${s.root}`);
    }
    const newPath = path.join(s.root, toId);
    if (!deletable(newPath, toId, s.root, this.o.repoPath)) {
      throw new Error(`refusing to rename into ${newPath}: not a direct child of ${s.root}`);
    }
    const linked = (await linkedProblem(r.path, s.root)) ?? (await linkedProblem(newPath, s.root));
    if (linked) throw new Error(`refusing to rename ${fromId}: ${linked}`);
    if (!fs.existsSync(r.path)) throw new Error(`${r.path} does not exist`);
    if (fs.existsSync(newPath)) throw new Error(`${newPath} already exists on disk`);
    const ed = this.editors.get(fromId);
    if (ed && ed.unity.editors(await this.d.procs()).length) {
      throw new Error(`sandbox ${fromId}'s Unity editor is running; stop it first`);
    }
    if (projectOpen(r.path)) {
      throw new Error(`sandbox ${fromId} has an open Unity lockfile (${path.join(r.path, 'Temp', 'UnityLockfile')}); stop its editor or build first`);
    }
    const runs = await this.o.liveRun?.(fromId, r.path).catch(() => []);
    if (runs?.length) {
      throw new Error(`sandbox ${fromId} still has running process(es): ${runs.join('; ')}; stop them first`);
    }

    const oldPath = r.path;
    let kind: 'slot-repo' | 'worktree' | 'plain' = 'plain';
    this.busy.add(fromId);
    try {
      if (isSlotRepo(oldPath)) {
        kind = 'slot-repo';
        fs.renameSync(oldPath, newPath);
      } else if (isWorktree(oldPath)) {
        kind = 'worktree';
        await withBaseRepoLock(async () => {
          const res = await this.d.git(['worktree', 'move', oldPath, newPath], { timeoutMs: 10 * 60_000 });
          if (res.code !== 0) throw new Error(`git worktree move ${oldPath} -> ${newPath} failed (${res.code}): ${tail(res.stderr || res.stdout)}`);
        });
      } else {
        fs.renameSync(oldPath, newPath);
      }
    } finally {
      this.busy.delete(fromId);
    }

    r.id = toId;
    r.path = newPath;
    if (r.logPath) {
      const rel = path.relative(oldPath, r.logPath);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) r.logPath = path.join(newPath, rel);
    }
    this.recs.delete(fromId);
    this.recs.set(toId, r);
    this.editors.get(fromId)?.unity.release?.();
    this.editors.delete(fromId);
    this.unityState.delete(fromId);
    this.git.delete(fromId);
    this.endBoot(fromId);
    this.git.set(toId, await this.d.gitStatus(newPath).catch(() => undefined));
    this.changed();
    void this.tick();
    return { from: fromId, to: toId, oldPath, newPath, kind };
  }

  /**
   * Trim a sandbox's Library caches before it goes to the next worker (w898). The sandbox is 'cleanup' meanwhile: not free, no
   * agent and no editor start there (the daemon and the portal refuse a sandbox that is not 'ready'), and 'ready' again when the
   * trim ends, fails or `timeoutMs` passes (the timeout also stops the trim between two files). Skipped, saying why, while an agent
   * lives there or an editor or build has the project open. A second call while one runs returns that run.
   */
  trim(id: string, why = 'released'): Promise<TrimResult> {
    const r = this.recs.get(id);
    const none = (skipped: string): Promise<TrimResult> => Promise.resolve({ skipped, files: 0, removedBytes: 0, keptBytes: 0 });
    if (!r) return none('no such sandbox');
    const running = this.trimming.get(id);
    if (running) return running;
    if (this.o.trim === false) return none('trim is off');
    if (r.status !== 'ready') return none(`the sandbox is ${r.status}`);
    if (this.busy.has(id)) return none('the sandbox is busy');
    if ((this.o.liveAgents?.(id) ?? 0) > 0) return none('an agent is live there');
    if (this.editorUp(id)) return none('its editor is up');
    if (projectOpen(r.path)) return none('an editor or build has the project open');
    const policy = { ...TRIM_DEFAULTS, ...(this.o.trim || {}) };
    this.warnLiveRun(id, r.path, `Library cache trim (${why})`);
    this.changed(r, { status: 'cleanup', statusDetail: `trimming the Library caches (${why})` });
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<TrimResult>((resolve) => {
      timer = setTimeout(() => {
        ac.abort();
        resolve({ stopped: `timed out after ${Math.round(policy.timeoutMs / 1000)} s`, files: 0, removedBytes: 0, keptBytes: 0 });
      }, policy.timeoutMs);
    });
    const run = (async (): Promise<TrimResult> => {
      let res: TrimResult;
      try {
        res = await Promise.race([
          this.alone(id, async () => {
            // A warm sandbox keeps its caches (w1668); its LFS dedup and build-output sweep still run.
            let t: TrimResult = this.o.warm?.includes(id) || (await this.o.keptFor?.(id)) ? { files: 0, removedBytes: 0, keptBytes: 0 } : await (this.o.trimmer ?? trimLibraryCaches)(r.path, policy, { signal: ac.signal });
            if (t.skipped || t.stopped || ac.signal.aborted) return t;
            // The LFS files a branch switch or merge smudged into full copies since, shared again (w1576); a clean worktree only.
            if (!projectOpen(r.path)) t = { ...t, lfs: await lfsDedup(this.d.git, r.path, ac.signal) };
            if (ac.signal.aborted || !this.o.releaseSweep) return t;
            // The released sandbox's own build and capture output (w913); a failure here must not fail the trim.
            const swept = await this.o.releaseSweep(r.path).catch((e: Error) => {
              this.o.log?.(`sandbox ${id}: release sweep failed: ${e.message}`);
              return undefined;
            });
            return swept ? { ...t, swept } : t;
          }),
          timedOut,
        ]);
      } catch (e) {
        res = { stopped: `failed: ${(e as Error).message}`, files: 0, removedBytes: 0, keptBytes: 0 };
      } finally {
        clearTimeout(timer);
        ac.abort(); // a trim that lost the race to the timeout stops at its next file
        this.trimming.delete(id);
        // Back to free, whatever happened: a failed or hung trim must not leave the sandbox stuck (w898).
        if (this.recs.get(id) === r && r.status === 'cleanup') this.changed(r, { status: 'ready', statusDetail: undefined });
      }
      const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;
      const line = `sandbox ${id}: Library cache trim (${why}): removed ${res.files} files, ${gb(res.removedBytes)}, kept ${gb(res.keptBytes)}${res.lfs ? `; ${lfsDedupWords(res.lfs)}` : ''}${res.swept ? `; build and capture output: ${res.swept.files} entries, ${gb(res.swept.bytes)}` : ''}${res.stopped ? `; stopped early (${res.stopped}), handed back as it is` : ''}${res.skipped ? `; skipped (${res.skipped})` : ''}`;
      this.o.log?.(line);
      if (res.stopped) this.o.onEvent({ text: line, sandbox: id });
      return res;
    })();
    this.trimming.set(id, run);
    return run;
  }

  /**
   * w6378, warn only: say in the log when `action` hits a sandbox where a run of its worker still lives (liveRun). Not
   * awaited and never thrown: the trim, release or delete goes ahead exactly as before, whatever the look answers or how
   * long it takes (at most 30 s, then it gives up and says so).
   */
  private warnLiveRun(id: string, sandboxPath: string, action: LiveRunAction): void {
    const look = this.o.liveRun;
    if (!look) return;
    const said = (async (): Promise<string | undefined> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const holders = await Promise.race([
          look(id, sandboxPath),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('no answer in 30 s')), 30_000);
            timer.unref?.();
          }),
        ]);
        const line = liveRunWarning(id, action, holders);
        if (line) this.o.log?.(line);
        return line;
      } catch (e) {
        this.o.log?.(`sandbox ${id}: the live-run look before its ${action} failed (${(e as Error).message}); it goes ahead as before (w6378)`);
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    })();
    this.liveRunLooks.set(id, said);
  }

  /**
   * The sandbox other than `id` that holds `branch` where git would no longer refuse it (w5614): a slot repo does not
   * share refs with the clone, so git's "already checked out" never comes. Only when one of the two is a slot repo (or
   * `slotNew`, a sandbox about to be made as one); between worktrees git still refuses, in its own words.
   */
  private slotBranchHolder(id: string, branch: string, slotNew = false): string | undefined {
    const me = this.recs.get(id);
    const mine = slotNew || (!!me && isSlotRepo(me.path));
    for (const x of this.recs.values()) {
      if (x.id === id) continue;
      const on = this.git.get(x.id)?.branch ?? x.branch;
      if ((on === branch || x.branch === branch) && (mine || isSlotRepo(x.path))) return x.id;
    }
    return undefined;
  }

  /**
   * Pool setting slotRepos 'all' (w5614): turn one free, idle worktree sandbox into a slot repo, at most one every 2 minutes.
   * Free means what reseedIdle means (no live agent, no editor or build with the project open, no activity going on); its
   * files, index and branch are kept, so the next editor start imports nothing (measured on slot4, r384). The sandbox is
   * 'cleanup' meanwhile, so nobody is handed it half done.
   */
  private async convertIdle() {
    const s = this.settings;
    const now = this.d.now();
    if (s?.slotRepos !== 'all' || this.converting || now - this.lastConvertLookAt < 2 * 60_000) return;
    this.lastConvertLookAt = now;
    for (const r of this.recs.values()) {
      if (!isWorktree(r.path)) {
        this.convertSkip.delete(r.id);
        continue;
      }
      const early = this.convertBlocker(r);
      const kept = early ?? (await this.o.keptFor?.(r.id));
      const busy = !kept && (await this.o.activity(r.id)).busy;
      // Asked last, after the reads: what blocks it may have begun meanwhile.
      const why = early ?? this.convertBlocker(r) ?? kept ?? ((this.o.liveAgents?.(r.id) ?? 0) > 0 ? 'an agent is live there' : busy ? 'an agent is mid-turn there' : undefined);
      if (why) {
        // Why a worktree is passed by (w5614: BEAST's slot3 never converted and its log never said why).
        if (this.convertSkip.get(r.id) !== why) this.o.log?.(`sandbox ${r.id}: not becoming a slot repo yet: ${why}; it converts when it is free, or when a worker is placed there`);
        this.convertSkip.set(r.id, why);
        continue;
      }
      this.convertSkip.delete(r.id);
      await this.alone(r.id, () => this.convert(r)).catch((e: Error) => this.o.log?.(`sandbox ${r.id}: not becoming a slot repo yet: ${e.message}`));
      return;
    }
  }

  /** What stops a conversion of this sandbox now, whoever asks, live agents aside; undefined: nothing. */
  private convertBlocker(r: Rec): string | undefined {
    if (r.status !== 'ready') return `it is ${r.status}`;
    if (this.busy.has(r.id)) return 'the pool is working on it';
    if (this.trimming.has(r.id)) return 'its Library caches are being trimmed';
    if (this.editorUp(r.id)) return 'its editor runs';
    if (projectOpen(r.path)) return 'an editor or build has the project open (Temp/UnityLockfile)';
    return undefined;
  }

  /**
   * Turn one worktree sandbox into a slot repo (w5614). Never throws: a failure leaves a whole worktree and is reported.
   * With timeoutMs (the conversion at a placement): past it the conversion is aborted (its git calls take the signal, and
   * one still waiting for the main clone's lock does nothing once it gets it), the sandbox is left a whole worktree or a
   * whole slot repo (finishConversion), and the caller goes on.
   */
  private async convert(r: Rec, timeoutMs?: number): Promise<boolean> {
    this.converting = true;
    this.busy.add(r.id);
    this.changed(r, { status: 'cleanup', statusDetail: 'becoming a slot repo (its own git folder; files untouched)' });
    const ac = new AbortController();
    const signal = ac.signal;
    const gone = () => {
      if (signal.aborted) throw new Error('aborted: it took too long');
    };
    let held: () => void = () => undefined;
    const lockHeld = new Promise<void>((res) => (held = res));
    let tookLock = false;
    const work = withBaseRepoLock(async () => {
      gone();
      tookLock = true;
      held();
      const note = await guardStorePrune(this.d.git, signal);
      gone();
      return `${await convertToSlotRepo(this.d.git, r.path, signal)}${note ? `; ${note}` : ''}`;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The time limit counts from when the conversion holds the main clone's lock; a wait for the lock past the same limit
      // gives up before anything is done (w6086, finding 2: another sandbox's locked fetch could use up the limit).
      const line = timeoutMs
        ? await Promise.race([
            work,
            new Promise<never>((_, reject) => {
              const cut = (why: string) => {
                ac.abort();
                reject(new Error(why));
              };
              timer = setTimeout(() => cut(`the main clone stayed busy for ${Math.round(timeoutMs / 1000)} s; it stays a worktree for now`), timeoutMs);
              void lockHeld.then(() => {
                if (signal.aborted) return;
                clearTimeout(timer);
                timer = setTimeout(() => cut(`timed out after ${Math.round(timeoutMs / 1000)} s; it stays a worktree for now`), timeoutMs);
              });
            }),
          ])
        : await work;
      this.o.log?.(`sandbox ${r.id}: ${line}`);
      this.convertFailedAt.delete(r.id);
      if (!timeoutMs) this.git.set(r.id, await this.d.gitStatus(r.path).catch(() => undefined));
      return true;
    } catch (e) {
      work.catch(() => undefined);
      if (signal.aborted && tookLock) {
        // Let an aborted git call end (its process is killed on the signal), at most a few seconds: the swap itself has
        // no await in it, so the work is then either before the swap or past it. A call still waiting for the lock does
        // nothing when it runs (gone()), so a cut before the lock waits for nothing.
        await Promise.race([work.catch(() => undefined), new Promise((res) => setTimeout(res, CONVERT_SETTLE_MS))]);
      }
      // A worktree it never swapped is still a whole worktree; one it did is a whole slot repo (finishConversion).
      try {
        finishConversion(r.path);
      } catch {
        // reported below
      }
      // The abort can land after the swap (a git call past it was cut): then it did become one (w6086, finding 3).
      if (isSlotRepo(r.path)) {
        this.o.log?.(`sandbox ${r.id}: became a slot repo (a step after the swap was cut: ${(e as Error).message.replace(/; it stays a worktree for now$/, '')})`);
        return true;
      }
      if (timeoutMs && tookLock) this.convertFailedAt.set(r.id, Date.now());
      this.o.onEvent({ text: `sandbox ${r.id}: could not become a slot repo: ${(e as Error).message}${timeoutMs && tookLock ? `; placements skip the conversion for ${CONVERT_BACKOFF_MS / 3_600_000} h, and the idle look still tries` : ''}` });
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      this.busy.delete(r.id);
      this.converting = false;
      this.changed(r, { status: 'ready', statusDetail: undefined });
    }
  }

  /**
   * Clone the Library of a sandbox nobody has used for reseedIdleDays from the seed again (w1576), one at a time, every 10 minutes
   * at most. Only where the copy is a block clone (the pool's librarySeedCopy 'clone', or a Mac's `cp -c`): a full copy would
   * spend the space it frees. Unused means no live agent, no editor or build with the project open, no agent activity, and no
   * change to Library's own entries, Temp, Logs or UserSettings (cleanup.ts staleUnityLibraries) for that many days. The sandbox is
   * 'cleanup' meanwhile, so nobody is handed it half done.
   */
  private async reseedIdle() {
    const days = this.o.reseedIdleDays ?? RESEED_IDLE_DAYS;
    const s = this.settings;
    const now = this.d.now();
    if (days <= 0 || !s?.librarySeed || !(s.librarySeedCopy === 'clone' || process.platform === 'darwin')) return;
    if (this.reseeding || this.seedTrimming || now - this.lastReseedLookAt < 10 * 60_000) return;
    this.lastReseedLookAt = now;
    if (!hasLibraryFiles(s.librarySeed)) return;
    for (const r of this.recs.values()) {
      const inUse = () => r.status !== 'ready' || this.busy.has(r.id) || this.trimming.has(r.id) || this.editorUp(r.id) || projectOpen(r.path) || (this.o.liveAgents?.(r.id) ?? 0) > 0;
      if (inUse()) continue;
      // The urgent release lane builds there (w1668, `warm`): its Library keeps the shaders every target compiled, which
      // the seed's does not (1.0.0.3: a Library that never built Mac and Linux cost about an hour more), however long it lies idle.
      if (this.o.warm?.includes(r.id) || (await this.o.keptFor?.(r.id))) continue;
      const a = await this.o.activity(r.id);
      if (inUse() || a.busy || now - a.lastActivityMs < days * 86_400_000) continue;
      const stale = await staleUnityLibraries([r.path], days, now, 0);
      if (!stale.length) continue;
      if (this.seedTrimming) return; // w8391: the daemon began trimming the seed during the look above
      this.reseeding = true;
      const { librarySeed, librarySeedCopy } = s;
      const reseeded = this.alone(r.id, () => this.reseed(r, librarySeed, librarySeedCopy, stale[0]!.days)).catch((e: Error) => this.o.log?.(`its Library was not cloned from the seed again: ${e.message}`));
      void reseeded.finally(() => (this.reseeding = false));
      return;
    }
  }

  private async reseed(r: Rec, seed: string, mode: SandboxPoolSettings['librarySeedCopy'], idleDays: number) {
    const lib = path.join(r.path, 'Library');
    this.busy.add(r.id);
    this.changed(r, { status: 'cleanup', statusDetail: `cloning the Library from the seed again (unused for ${idleDays} days)` });
    let line: string;
    try {
      const before = await treeBytes(lib);
      const res = await this.d.removeTree(lib);
      if (fs.existsSync(lib)) throw new Error(`the old Library would not go (${res.code}): ${tail(res.stderr || res.stdout)}`);
      await this.d.copyTree(seed, lib, undefined, mode);
      const common = await this.d.git(['-C', r.path, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (common.code === 0) armScriptReimport(r.path, common.stdout.trim());
      line = `sandbox ${r.id}: unused for ${idleDays} days: its Library (${((before ?? 0) / GB).toFixed(1)} GB) cloned from the seed again`;
    } catch (e) {
      line = `sandbox ${r.id}: cloning the Library from the seed again failed: ${(e as Error).message}`;
      this.o.onEvent({ text: line, sandbox: r.id });
    } finally {
      this.busy.delete(r.id);
      if (r.status === 'cleanup') this.changed(r, { status: 'ready', statusDetail: undefined });
    }
    this.o.log?.(line);
  }

  /**
   * Trim each sandbox whose last live agent just went (a request closed, a wait for CI or a person, a stop, the idle reaper: every
   * way a worker leaves ends its session here), and each one still to trim once its editor is down. One look per tick; the trims
   * run on, not awaited.
   */
  private trimReleased() {
    if (!this.o.liveAgents || this.o.trim === false) return;
    for (const r of this.recs.values()) {
      const occupied = this.o.liveAgents(r.id) > 0;
      const was = this.occupied.get(r.id);
      this.occupied.set(r.id, occupied);
      if (occupied) {
        this.pendingTrim.delete(r.id);
        continue;
      }
      if (was === true) this.pendingTrim.add(r.id);
      if (!this.pendingTrim.has(r.id) || r.status !== 'ready') continue;
      void this.trim(r.id).then((res) => {
        // Waiting only for the editor or build to end: keep it for a later look. Any other answer is final.
        if (!res.skipped || !/editor|build/.test(res.skipped)) this.pendingTrim.delete(r.id);
      });
    }
    for (const id of [...this.pendingTrim]) if (!this.recs.has(id)) this.pendingTrim.delete(id);
  }

  /** The editor object of a sandbox for this log file, made anew when the log moves (a locked old log gets a fresh name). */
  private editorFor(r: Rec, logFile = r.logPath ?? path.join(r.path, 'Logs', 'sandbox-editor.log')): SandboxEditor {
    const had = this.editors.get(r.id);
    if (had && had.unity.logFile === logFile) return had;
    const ed = this.d.editor({ id: r.id, path: r.path }, logFile, (text, restarted) => this.o.onEvent({ text: `sandbox ${r.id}: ${text}`, sandbox: r.id, restarted, unity: true }));
    this.editors.set(r.id, ed);
    return ed;
  }

  private runningEditors() {
    return [...this.recs.keys()].filter((id) => this.editorUp(id) && !this.queuedBoots.has(id));
  }

  /** status | start | stop | restart of a sandbox's editor. */
  async unity(id: string, action: 'status' | 'start' | 'stop' | 'restart', force = false): Promise<string> {
    const r = this.require(id);
    if (action === 'status') {
      const ed = this.editorFor(r);
      const u = this.unityState.get(id) ?? { state: 'stopped' };
      return [`sandbox ${id}: unity ${u.state}${u.detail ? ` (${u.detail})` : ''}`, await ed.unity.status(), ed.watch?.describe(), `log ${ed.unity.logFile}`, await this.o.slotsStatus?.()].filter(Boolean).join('\n');
    }
    if (r.status !== 'ready') throw new Error(`sandbox ${id} is ${r.status}${r.statusDetail ? ` (${r.statusDetail})` : ''}, not ready`);
    // A restart keeps the slot its editor had: it is not queued behind others (a hung editor must come back).
    const hadEditor = action === 'restart' && this.editorUp(id);
    const out: string[] = [];
    if (action === 'stop') this.stoppedAt.set(id, this.d.now());
    // w1829: a stop asked for is the last word: a timed run's turn does not start this editor again after it.
    if (action === 'stop' && r.benchClosed) this.changed(r, { benchClosed: undefined });
    if (action === 'stop' || action === 'restart') {
      if (this.endBoot(id)) out.push('Its queued start is cancelled (w1615).');
      const ed = this.editorFor(r);
      ed.watch?.expectExit();
      out.push(await ed.unity.stop({ force }));
      this.unityState.set(id, { state: 'stopped', logPath: ed.unity.logFile });
      this.changed();
      if (action === 'stop') return out.join(' ');
    }
    const s = this.need();
    const gate = this.o.startGate?.();
    if (gate) throw new Error(`not started: ${gate}`);
    if (this.disk.level !== 'ok') throw new Error(`not started: disk space is ${this.disk.level} on ${s.root}; new editors wait until space is freed`);
    const cold = await this.coldLibraryWarning(r);
    if (cold) {
      out.push(cold);
      this.o.log?.(`sandbox ${id}: ${cold}`);
      this.o.onEvent({ text: `sandbox ${id}: ${cold}` });
    }
    const current = this.editorFor(r);
    if (current.unity.editors(await this.d.procs()).length) return [...out, `Already running (${await current.unity.status()}).`].join(' ');
    if (this.queuedBoots.has(id)) return [...out, `Already queued in the bench queue (w1615): ${this.unityState.get(id)?.detail ?? 'waiting'}.`].join(' ');
    if (r.memWait) return [...out, `Already queued (w10901): it waits for memory on this machine since ${r.memWait.since.slice(11, 16)} UTC and starts by itself.`].join(' ');
    if (!hadEditor) {
      const wait = await this.takeSlot(id);
      if (wait) {
        this.queueForMemory(r, wait, this.d.now());
        return [...out, `Queued (w10901): this machine's memory does not hold an editor beside what runs here now (${wait}). The editor starts by itself once it fits, in the usual order (priority, then oldest); \`unity status\` shows its place, \`unity stop\` cancels it. Do what needs no editor meanwhile, then wake_me in 10 minutes and look.`].join(' ');
      }
    }
    try {
      return await this.startWithSlot(r, out);
    } finally {
      this.slotTaken.delete(id);
      this.changed();
    }
  }

  /** After the slot (w4775): the bench ticket, then the launch; the lines to say. */
  private async startWithSlot(r: Rec, out: string[]): Promise<string> {
    const id = r.id;
    // w1615: the Unity slot first (above), then a shared ticket in the bench queue, never the other way round.
    const boot = this.o.bootTicket?.(r);
    if (boot?.why) this.o.log?.(`sandbox ${id}: editor start without a bench ticket: ${boot.why}`);
    if (boot?.ticket) {
      const st = await boot.ticket.wait(BOOT_TICKET_ANSWER_MS);
      if (st.kind === 'waiting') {
        this.queueBoot(r, boot.ticket, st.line);
        return [...out, `Queued (w1615): this machine's bench queue has a timed run holding the lock or ahead of this start (${st.line}). The editor starts by itself at its turn, never beside a timed run; \`unity status\` shows its place. Do what needs no editor meanwhile, then wake_me in 10 minutes and look.`].join(' ');
      }
      if (st.kind === 'granted') this.bootTickets.set(id, { ticket: boot.ticket, at: this.d.now() });
      else {
        this.o.log?.(`sandbox ${id}: editor start without a bench ticket: ${st.line}`);
        boot.ticket.release();
      }
    }
    try {
      out.push(...(await this.launch(r)));
    } catch (e) {
      this.endBoot(id);
      throw e;
    }
    return out.join(' ');
  }

  /** w4775: checkSlot under slotLock, the slot then held (editorUp) until the start marks 'starting' or ends. */
  private async takeSlot(id: string): Promise<string | undefined> {
    const run = this.slotLock.then(async () => {
      const wait = await this.checkSlot(id);
      if (!wait) this.slotTaken.add(id);
      return wait;
    });
    this.slotLock = run.then(() => undefined, () => undefined);
    return run;
  }

  /** w10901: a start that waits for memory: no slot, no 'starting'; the slots' queue starts it (editorTurn). */
  private queueForMemory(r: Rec, why: string, since: number) {
    this.unityState.set(r.id, { state: 'stopped', detail: `queued for memory: ${why}`, ...(r.logPath ? { logPath: r.logPath } : {}) });
    this.changed(r, { memWait: { since: new Date(since).toISOString() } });
    this.o.log?.(`sandbox ${r.id}: editor start queued for memory (w10901): ${why}`);
  }

  /** Since when a sandbox's editor start waits for memory (w10901), or undefined. */
  memWaitSince(id: string): number | undefined {
    const w = this.recs.get(id)?.memWait;
    return w ? Date.parse(w.since) : undefined;
  }

  /** Whether its start is queued in the bench queue: it has a slot and no Unity yet. */
  bootQueued(id: string): boolean {
    return this.queuedBoots.has(id);
  }

  /**
   * w10901: the memory holds this sandbox's editor now (UnitySlots.onEditorTurn): the slot is taken before anything is
   * awaited, then the gates are checked again. A gate that closes for a while (a person's game, low disk) keeps its place.
   */
  editorTurn(id: string): void {
    const r = this.recs.get(id);
    const w = r?.memWait;
    if (!r || !w || this.editorUp(id)) return;
    this.slotTaken.add(id);
    void (async () => {
      try {
        const gate = r.status !== 'ready' ? `the sandbox is ${r.status}` : (this.o.startGate?.() ?? (this.disk.level !== 'ok' ? `disk space is ${this.disk.level}` : undefined));
        if (gate) {
          const detail = `queued for memory: it fits now, but ${gate}`;
          if (this.unityState.get(id)?.detail !== detail) {
            this.unityState.set(id, { ...(this.unityState.get(id) ?? {}), state: 'stopped', detail });
            this.o.log?.(`sandbox ${id}: ${detail}`);
          }
          return;
        }
        const running = this.editorFor(r).unity.editors(await this.d.procs()).length > 0;
        if (r.memWait !== w) return; // stopped, restarted or released meanwhile
        this.changed(r, { memWait: undefined });
        if (running) return;
        const said = await this.startWithSlot(r, []);
        this.o.onEvent({ text: `sandbox ${id}: its editor start, queued for memory since ${w.since.slice(11, 16)} UTC, has its turn (w10901). ${said}`, sandbox: id, unity: true });
      } catch (e) {
        this.unityState.set(id, { state: 'stopped', detail: `queued start not made: ${(e as Error).message}` });
        this.o.onEvent({ text: `sandbox ${id}: its editor start, queued for memory, was not made at its turn: ${(e as Error).message}. Start it again.`, sandbox: id, unity: true });
      } finally {
        this.slotTaken.delete(id);
        this.changed();
      }
    })();
  }

  /** Whether the machine's Unity slots let this sandbox's editor start now; throws why not, and answers why it waits for memory. */
  private async checkSlot(id: string): Promise<string | undefined> {
    const s = this.need();
    if (this.o.editorSlot) {
      const why = await this.o.editorSlot(id, () => this.slotTaken.add(id));
      if (typeof why === 'object') return why.wait;
      if (why) throw new Error(why);
    } else {
      // A start queued in the bench queue holds its slot while it waits (w1962), as the daemon's count does.
      const up = [...this.recs.keys()].filter((x) => x !== id && this.editorUp(x));
      if (up.length >= s.maxUnity) throw new Error(`already ${up.length} sandbox editors running or starting on this machine (${up.join(', ')}; max_unity ${s.maxUnity}); stop one first`);
    }
    return undefined;
  }

  /** Let go of a sandbox's queued start or boot ticket; true when a start was queued. */
  private endBoot(id: string): boolean {
    const q = this.queuedBoots.get(id);
    this.queuedBoots.delete(id);
    q?.release();
    this.bootTickets.get(id)?.ticket.release();
    this.bootTickets.delete(id);
    const r = this.recs.get(id);
    const waited = !!r?.memWait;
    if (waited) this.changed(r!, { memWait: undefined });
    return !!q || waited;
  }

  /** A start queued in the bench queue (w1615): made at its turn, after the gates are checked again (none is waited for). */
  private queueBoot(r: Rec, t: BenchTicket, line: string) {
    const id = r.id;
    const since = this.d.now();
    this.queuedBoots.set(id, t);
    this.unityState.set(id, { state: 'starting', detail: `queued in the bench queue: ${line}`, startedAt: this.d.now() });
    this.changed();
    void (async () => {
      const st = await t.wait(Infinity, (l) => {
        if (this.queuedBoots.get(id) !== t) return;
        this.unityState.set(id, { ...(this.unityState.get(id) ?? { state: 'starting' }), state: 'starting', detail: `queued in the bench queue: ${l}` });
        this.changed();
      });
      if (this.queuedBoots.get(id) !== t) return; // stopped, restarted or released meanwhile: endBoot let it go
      this.queuedBoots.delete(id);
      if (st.kind === 'granted') this.bootTickets.set(id, { ticket: t, at: this.d.now() });
      else {
        this.o.log?.(`sandbox ${id}: queued editor start goes on without a bench ticket: ${st.line}`);
        t.release();
      }
      try {
        const rec = this.require(id);
        if (rec.status !== 'ready') throw new Error(`sandbox ${id} is ${rec.status}`);
        const gate = this.o.startGate?.();
        if (gate) throw new Error(gate);
        if (this.disk.level !== 'ok') throw new Error(`disk space is ${this.disk.level}`);
        if (this.editorFor(rec).unity.editors(await this.d.procs()).length) throw new Error('an editor already runs there');
        // w1962: no slot check here. The start took its slot before its ticket (w1615's order) and has held it since: a
        // queued start is 'starting', which the machine's count (the places' editorUp) counts as an editor. Checking again
        // counted it twice ("needs 1, 0 free (3 of 3 in use) ... 3 granted not started yet"), so every turn it reached on a
        // full LothDesktop was refused, its ticket let go, and the start asked again at the back of the queue: hours.
        // w10901: but the memory is: a CI job or a build may have come while it waited. Short: it waits on for memory.
        const short = await this.o.editorMemory?.(id);
        if (this.recs.get(id) !== rec || this.unityState.get(id)?.state !== 'starting') return void this.endBoot(id); // stopped or released meanwhile
        if (short) {
          this.endBoot(id);
          this.queueForMemory(rec, short, since);
          return;
        }
        const said = await this.launch(rec);
        this.o.onEvent({ text: `sandbox ${id}: its queued editor start ran at its turn in the bench queue. ${said.join(' ')}`, sandbox: id, unity: true });
      } catch (e) {
        this.endBoot(id);
        this.unityState.set(id, { state: 'stopped', detail: `queued start not made: ${(e as Error).message}` });
        this.changed();
        this.o.onEvent({ text: `sandbox ${id}: its queued editor start was not made at its turn in the bench queue: ${(e as Error).message}. Start it again.`, sandbox: id, unity: true });
      }
    })();
  }

  /** Launch the editor (the gates are checked); the lines to say. */
  private async launch(r: Rec): Promise<string[]> {
    const id = r.id;
    const out: string[] = [];
    // A checkout written under core.autocrlf=true keeps CRLF copies of files a later .gitattributes rule made -text (a pull
    // rewrites only changed blobs): FMOD's mac bundle plists showed its "Repair FMOD Libraries" dialog at every start (w1275).
    try {
      const restored = await restoreCommittedBytes(r.path, (a) => this.d.git(['-C', r.path, ...a]));
      if (restored.length) out.push(`Put back the committed bytes of ${restored.length} file(s) checked out with CRLF.`);
    } catch (e) {
      this.o.onEvent({ text: `sandbox ${id}: could not check its -text files for CRLF copies: ${(e as Error).message}`, sandbox: id });
    }
    const logsDir = path.join(r.path, 'Logs');
    const logFile = pickEditorLog(logsDir, new Date(this.d.now()));
    pruneEditorLogs(logsDir, logFile);
    const ed = this.editorFor(r, logFile);
    this.changed(r, { logPath: logFile });
    this.clearIdleClosed(r);
    this.unityState.set(id, { state: 'starting', detail: 'launching', logPath: logFile, startedAt: this.d.now() });
    this.launchedAt.set(id, this.d.now());
    this.changed();
    await this.o.beforeLaunch?.(id).catch((e: Error) => this.o.log?.(`sandbox ${id}: the look before the editor start failed, ignored: ${e.message}`));
    try {
      out.push(await ed.unity.start());
      if (ed.unity.burstNote) this.o.onEvent({ text: `sandbox ${id}: ${ed.unity.burstNote}`, sandbox: id });
    } catch (e) {
      this.launchedAt.delete(id);
      this.unityState.set(id, { state: 'stopped', detail: `start failed: ${(e as Error).message}`, logPath: logFile });
      this.changed();
      throw e;
    }
    return out;
  }

  /** The tail of a sandbox's editor log. */
  log(id: string, lines: number): string {
    const r = this.require(id);
    const p = this.unityState.get(id)?.logPath ?? r.logPath;
    if (!p || !fs.existsSync(p)) return '(no log yet)';
    const fd = fs.openSync(p, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const want = Math.min(size, Math.max(64 * 1024, lines * 400));
      const buf = Buffer.alloc(want);
      fs.readSync(fd, buf, 0, want, size - want);
      return buf.toString('utf8').split(/\r?\n/).slice(-lines).join('\n');
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Switch a sandbox's worktree to another branch (server/switchBranch.ts); refused while its editor runs. */
  async switch(id: string, branch: string, createFrom?: string, env?: NodeJS.ProcessEnv, holdPush?: string): Promise<{ from: string; to: string; notes: string[] }> {
    const r = this.require(id);
    if (r.status !== 'ready') throw new Error(`sandbox ${id} is ${r.status}`);
    const problem = await sandboxBranchProblem(branch, this.d.git);
    if (problem) throw new Error(problem);
    const holder = this.slotBranchHolder(id, branch);
    if (holder) throw new Error(`branch ${branch} is checked out in sandbox ${holder}: one sandbox holds a branch at a time`);
    if (this.editorUp(id)) throw new Error(`the editor of sandbox ${id} is running: stop it first (unity stop), switch, then start it again. A switch under a running editor stops Unity on "The open scene(s) have been modified externally".`);
    // Slot repos 'all' (w5614): a worktree becomes a slot repo as a worker is placed in it. On a busy machine a sandbox is
    // free only between a release and the next placement, so convertIdle alone may never see it free (BEAST's slot3,
    // 2026-11-26). The agent placed waits on this switch; a failure leaves the worktree whole and the switch goes on.
    // A hang is cut at convertAtPlacementMs and anything thrown is caught: a placement never fails on the conversion.
    // After a failed one, placements there skip it for CONVERT_BACKOFF_MS, so a worker is not held up at every placement.
    const failedAt = this.convertFailedAt.get(r.id);
    if (this.settings?.slotRepos === 'all' && isWorktree(r.path) && !this.converting && !this.convertBlocker(r) && !(failedAt !== undefined && Date.now() - failedAt < CONVERT_BACKOFF_MS)) await this.alone(r.id, () => this.convert(r, this.convertAtPlacementMs)).catch(() => false);
    const slot = isSlotRepo(r.path);
    const took = slot ? await withBaseRepoLock(() => takeStoreBranch(this.d.git, r.path, branch)) : undefined;
    const res = await switchBranch({
      dir: r.path,
      branch,
      createFrom,
      lock: withBaseRepoLock,
      env,
      holdPush,
      nameOf: (p) => [...this.recs.values()].find((x) => path.resolve(x.path).toLowerCase() === path.resolve(p).toLowerCase())?.id ?? (path.resolve(p).toLowerCase() === path.resolve(this.o.repoPath).toLowerCase() ? 'the main clone' : undefined),
    });
    // What was untracked before this branch's worker came is not its work: a save of this branch leaves it (w2988).
    if (res.from !== res.to) {
      const foreign = await recordForeign(r.path, res.to, await this.saveLayout(), (l) => this.o.log?.(`sandbox ${id}: ${l}`)).catch((e: Error) => {
        // w7100: a record refused under enforce (or that failed) is said; the switch itself is done.
        this.o.log?.(`sandbox ${id}: ${e.message}`);
        return [] as string[];
      });
      if (foreign.length) res.notes.push(`${foreign.length} untracked file(s) were already here from before, not yours, and a save of ${res.to} leaves them uncommitted (w2988): ${someFiles(foreign)}`);
    }
    if (took) res.notes.unshift(took);
    if (slot) await this.unlinkLfs(r);
    const gp = this.d.gitPackagesAfterSwitch?.(r.path);
    if (gp) res.notes.push(gp);
    if (slot && res.from && res.from !== res.to) await this.keepInStore(r, res.from);
    this.git.set(id, await this.d.gitStatus(r.path));
    this.changed(r, { branch: res.to });
    return res;
  }

  /** w8365: replace a slot repo's LFS objects that are second names of the main clone's with copies (machine/lfsUnlink.ts). Never throws. */
  private async unlinkLfs(r: Rec, signal?: AbortSignal): Promise<void> {
    try {
      const res = await unlinkLfsObjects(r.path, signal);
      if (res.linked || res.skipped.length) this.o.log?.(`sandbox ${r.id}: ${lfsUnlinkWords(res)}`);
      this.lfsSwept.set(r.id, { at: this.d.now(), clean: !res.skipped.length });
    } catch (e) {
      this.lfsSwept.set(r.id, { at: this.d.now(), clean: false });
      this.o.log?.(`sandbox ${r.id}: the LFS link sweep failed: ${(e as Error).message}`);
    }
  }

  /**
   * w8365: once per daemon start, each ready slot repo's LFS objects get their own copies, one sandbox at a time behind the
   * tick (slot repos made before w8365 hold the links already). A sweep that left some is tried again after
   * LFS_SWEEP_RETRY_MS; provision and a switch sweep their sandbox whenever they run.
   */
  private sweepLfsLinks() {
    if (this.lfsSweeping) return;
    const now = this.d.now();
    const due = (id: string) => {
      const l = this.lfsSwept.get(id);
      return !l || (!l.clean && now - l.at >= LFS_SWEEP_RETRY_MS);
    };
    const todo = [...this.recs.values()].filter((r) => r.status === 'ready' && due(r.id));
    if (!todo.length) return;
    this.lfsSweeping = true;
    void (async () => {
      // Not a slot repo (yet): it holds no links, and is asked again at a later look.
      for (const r of todo) if (await isSlotRepoLater(r.path)) await this.unlinkLfs(r);
    })()
      .catch((e: Error) => this.o.log?.(`sandboxes: the LFS look failed: ${e.message}; tried again at a later look`))
      .finally(() => {
        this.lfsSweeping = false;
      });
  }

  /**
   * A slot repo's branches into the main clone (w5614), so a worker placed again elsewhere on this machine finds commits
   * no push carried (a failed or held push): what worktrees of one repository gave for free. Never throws; logs a failure.
   */
  private async keepInStore(r: Rec, branch: string) {
    const lost = await withBaseRepoLock(() => keepSlotBranches(this.d.git, r.id, r.path, branch)).catch((e: Error) => e.message);
    if (lost) this.o.log?.(`sandbox ${r.id}: ${lost}`);
  }

  /**
   * w7089: the repository a sandbox's checkout must be a worktree of (the main clone, which no worker writes the location of),
   * and the object folder a slot repo may borrow from, for the save's pin (server/checkoutPin.ts). Nothing when the main
   * clone's git folder cannot be read: the save then pins the work tree alone and says why the git folder was not.
   */
  private async saveLayout(): Promise<SaveLayout> {
    const store = await storeGitDir(this.d.git).catch(() => undefined);
    const pinMode = this.o.checkoutPin?.() ?? 'warn';
    return store ? { commonDir: store, stores: [path.join(store, 'objects')], pinMode } : { pinMode };
  }

  /**
   * Commit and push a sandbox's uncommitted work on `branch` before the portal releases it (w656, server/saveWork.ts).
   * The editor may run: git reads the files, it does not rewrite them.
   */
  async saveWork(id: string, branch: string, message: string, env?: NodeJS.ProcessEnv, holdPush?: string): Promise<SaveResult> {
    const r = this.require(id);
    if (r.status !== 'ready') throw new Error(`sandbox ${id} is ${r.status}`);
    const res = await saveWork({ dir: r.path, branch, message, env, holdPush, ...(await this.saveLayout()) });
    if (isSlotRepo(r.path)) await this.keepInStore(r, branch);
    this.git.set(id, await this.d.gitStatus(r.path));
    this.changed(r);
    return res;
  }

  /**
   * One look (the daemon's timer, every 30 s): each editor's state, its hang/crash watch, git status every few
   * minutes, the disk guard and the idle-editor stop. Never throws; overlapping calls are dropped.
   */
  async tick(): Promise<void> {
    if (this.ticking || this.yielded !== undefined) return;
    if (this.unread !== undefined) {
      this.load();
      if (this.unread !== undefined) return;
      this.o.onChange();
    }
    if (this.unsaved) this.save();
    this.ticking = true;
    // w7744 (w7748's review): first and on its own, so a step below that throws never skips or starves the store's fetch.
    try {
      await this.fetchStore();
    } catch (e) {
      this.o.onEvent({ text: `main clone: the store fetch could not start: ${(e as Error).message}` });
    }
    try {
      await this.look();
      await this.remakeGone();
      this.trimReleased();
      await this.reseedIdle();
      await this.convertIdle();
      this.sweepLfsLinks();
    } catch (e) {
      this.o.onEvent({ text: `sandbox pool look failed: ${(e as Error).message}` });
    } finally {
      this.ticking = false;
    }
  }

  /**
   * w7744: start the main clone's fetch of origin when it is due (every storeFetchMs); it runs on behind the tick, under the
   * main clone's lock, and warns when it fails. Only a machine with a sandbox pool and a main clone on disk.
   */
  private async fetchStore() {
    const every = this.o.storeFetchMs ?? 0;
    if (!(every > 0) || !this.settings || this.storeFetcher?.due() === false || !(await isThere(this.o.repoPath))) return;
    this.storeFetcher ??= new StoreFetcher({
      git: (args, opts) => this.d.git(args, opts),
      net: () => this.storeNet(),
      lock: withBaseRepoLock,
      now: () => this.d.now(),
      everyMs: every,
      log: (line) => this.o.log?.(line),
      warn: (text) => this.o.onEvent({ text }),
    });
    // maybeRun never rejects (its log and warn are guarded); the catch keeps any slip from being an unhandled rejection.
    void this.storeFetcher.maybeRun()?.catch(() => undefined);
  }

  /** w7790: the store's fetch: the daemon's raw git, the store's git folder, and a git folder of its own beside the state file. */
  private storeNet(): StoreNet | undefined {
    return storeNet(this.d.rawGit ?? daemonRawGit, this.o.repoPath, path.dirname(this.o.stateFile));
  }

  /** w7744: the store fetch's timer, for tests. */
  get storeFetch(): StoreFetcher | undefined {
    return this.storeFetcher;
  }

  private async look() {
    const s = this.settings;
    let dirty = false;
    const procs = this.recs.size ? await this.d.procs() : [];
    const now = this.d.now();
    for (const r of this.recs.values()) {
      if (r.status !== 'ready') continue;
      const ed = this.editorFor(r);
      const pid = ed.unity.editors(procs)[0]?.pid;
      const was = this.unityState.get(r.id);
      const prev = was ?? { state: 'stopped' as const };
      // w11807: a stop, a start or a removal during one of this look's waits made its process list old: the next look sees it.
      const moved = () => this.recs.get(r.id) !== r || r.status !== 'ready' || this.unityState.get(r.id) !== was;
      // w1829: the bridge counts only once this editor's own bridge wrote its status (bridgeUpSince); a port file left by
      // an earlier editor marked a booting editor running 12 s into its 199 s first import, beside a timed run.
      let bs = pid ? this.bridgeSince.get(r.id) : undefined;
      if (pid && bs?.pid !== pid) {
        const launched = this.launchedAt.get(r.id);
        this.launchedAt.delete(r.id);
        bs = { pid, since: launched ?? (this.looked ? now : undefined) };
        this.bridgeSince.set(r.id, bs);
      }
      if (!pid) this.bridgeSince.delete(r.id);
      const up = !!pid && (await this.d.bridgeUp(r.path, bs?.since));
      if (moved()) continue;
      // w1860 (lothsahn, 2026-10-23: "running editors and game players hold a shared ticket while they run"): an editor's
      // shared ticket is held for as long as it runs, no longer only while it boots (w1615), and goes once it is gone (a
      // boot gets 2 minutes to show its process).
      const boot = this.bootTickets.get(r.id);
      if (boot && !pid && now - boot.at > 2 * 60_000) {
        boot.ticket.release();
        this.bootTickets.delete(r.id);
      }
      // A running editor whose ticket was lost (revoked at the shared group's limit, its helper gone) or that never had one
      // (adopted, started by hand, or the queue was not reachable at its start) takes a new one; the editor runs on
      // meanwhile, and the w1829 turn closes it if a timed run is granted first.
      if (pid && !this.queuedBoots.has(r.id) && this.o.bootTicket) {
        const seen = this.bootTickets.get(r.id);
        const said = seen && (await (seen.ticket.stateLater?.() ?? seen.ticket.state()));
        if (moved()) continue;
        const cur = this.bootTickets.get(r.id);
        if (cur !== seen || this.queuedBoots.has(r.id)) {
          // A boot, a stop or a release changed its ticket meanwhile: the next look sees it.
        } else if (cur && said?.kind === 'failed') {
          this.o.log?.(`sandbox ${r.id}: its running editor's bench ticket ended (${said.line}); it takes a new one (w1860)`);
          cur.ticket.release();
          this.bootTickets.delete(r.id);
          this.ticketRetryAt.set(r.id, now + EDITOR_TICKET_RETRY_MS);
        } else if (!cur && now >= (this.ticketRetryAt.get(r.id) ?? 0)) {
          const t = this.o.bootTicket(r);
          if (t.ticket) this.bootTickets.set(r.id, { ticket: t.ticket, at: now });
          else {
            this.ticketRetryAt.set(r.id, now + EDITOR_TICKET_RETRY_MS);
            this.o.log?.(`sandbox ${r.id}: its running editor holds no bench ticket: ${t.why ?? 'none could be taken'}; asked again in ${EDITOR_TICKET_RETRY_MS / 60_000} min`);
          }
        }
      }
      if (!pid && (this.queuedBoots.has(r.id) || (r.memWait && prev.detail))) continue; // its state says where it is in the queue
      if (pid && r.memWait) this.changed(r, { memWait: undefined }); // started another way
      // w1746: an editor closed idle that runs again (started by hand, or adopted) is no longer closed.
      if (pid && r.idleClosed && !this.idleClosedPids.get(r.id)?.includes(pid)) this.clearIdleClosed(r);
      // w1829: likewise an editor a timed run's turn closed (a later turn closes it again if it is still on).
      if (pid && r.benchClosed && !(r.benchClosed.pids ?? []).includes(pid)) this.changed(r, { benchClosed: undefined });
      let next: MachineSandboxUnity & { startedAt?: number };
      if (pid) next = { ...prev, pid, state: up ? 'running' : 'starting', detail: up ? 'MCP bridge up' : (prev.detail ?? 'loading'), startedAt: prev.startedAt ?? now };
      else next = { state: prev.state === 'crashed' ? 'crashed' : 'stopped', detail: prev.state === 'crashed' ? prev.detail : r.benchClosed ? (r.benchClosed.reopenAt ? `closed for ${r.benchClosed.by}, which ended; starting again` : `closed for ${r.benchClosed.by}; reopens when it ends`) : undefined, logPath: prev.logPath };
      if (JSON.stringify(next) !== JSON.stringify(prev)) {
        this.unityState.set(r.id, next);
        dirty = true;
      }
      // A new editor process (started here, restarted by its watch, or already running when adopted).
      if (pid && pid !== prev.pid) {
        if (s?.belowNormal) this.d.lowerPriority?.(pid);
        else await this.d.restorePriority?.(pid).catch((e: Error) => this.o.log?.(`sandbox ${r.id}: could not read its editor's priority: ${e.message}`));
      }
      // The watch restarts a hung or crashed editor (within its budget) and reports through onEvent.
      const verdict = (await this.o.keptFor?.(r.id)) ? undefined : await ed.watch?.tick();
      if (verdict === 'gave-up') {
        this.unityState.set(r.id, { ...(this.unityState.get(r.id) ?? { state: 'stopped' }), state: pid ? 'running' : 'crashed', detail: 'automatic restarts stopped; see the log' });
        dirty = true;
      }
    }
    this.looked = true;
    if (now - this.lastGitAt > 2 * 60_000) {
      this.lastGitAt = now;
      for (const r of this.recs.values()) {
        if (r.status !== 'ready') continue;
        const g = await this.d.gitStatus(r.path).catch(() => undefined);
        if (JSON.stringify(g) !== JSON.stringify(this.git.get(r.id))) {
          this.git.set(r.id, g);
          dirty = true;
        }
      }
    }
    // w3518: the settings in force now, not this look's copy: a welcome that landed during the awaits above settled the pool
    // with the portal's line, and the copy still held daemon.json's (beast, 2026-11-08 01:44:00Z: 75 GB "below disk_warn_gb 80").
    const current = this.settings;
    if (current && this.settled) dirty = (await this.diskGuard(current)) || dirty;
    if (s) dirty = (await this.idleStop()) || dirty;
    if (dirty) await (this.o.onLook ?? this.o.onChange)();
  }

  private async diskGuard(s: SandboxPoolSettings): Promise<boolean> {
    const free = await this.d.freeBytes((await isThere(s.root)) ? s.root : path.dirname(s.root));
    const was = this.disk.level;
    const level = diskLevel(free === undefined ? undefined : free / GB, was, { warnFreeGB: s.diskWarnGB, criticalFreeGB: s.diskCriticalGB, hysteresisGB: 5 });
    // w10898: against the figure last told, not the last look's: a build that wrote under 1 GB between two looks was never told,
    // so the portal kept m3's 39 GB while its builds filled the drive, and offered it for more.
    const changed = level !== was || (free !== undefined && Math.abs((this.diskTold ?? 0) - free) > GB);
    if (changed) this.diskTold = free;
    this.disk = { level, freeBytes: free };
    const gb = `${((free ?? 0) / GB).toFixed(0)} GB free on ${s.root}`;
    if (level !== was) {
      if (level === 'ok') this.o.onEvent({ text: `disk space is fine again (${gb}); sandboxes and sandbox editors can start again` });
      else if (level === 'warn') this.o.onEvent({ text: `disk space low: ${gb} (below disk_warn_gb ${s.diskWarnGB}); no new sandboxes or sandbox editors until space is freed` });
    }
    if (level === 'critical') {
      if (was !== 'critical') this.o.onEvent({ text: `disk space critical: ${gb} (below disk_critical_gb ${s.diskCriticalGB}); idle sandbox editors are stopped, and agents in sandboxes are asked to commit, push and end their turn`, checkpoint: true });
      for (const id of this.runningEditors()) {
        // Asked right before its own stop: an agent may begin a turn while the ones before it stop.
        if ((await this.o.activity(id)).busy) continue;
        await this.unity(id, 'stop').catch(() => undefined);
        this.o.onEvent({ text: `stopped the idle editor of sandbox ${id} (disk critical)`, sandbox: id });
      }
    }
    return changed;
  }

  private async activities(ids: string[]): Promise<Map<string, Activity>> {
    return new Map(await Promise.all(ids.map(async (id) => [id, await this.o.activity(id)] as const)));
  }

  private async idleStop(): Promise<boolean> {
    const minutes = this.o.idleStopMinutes ?? 120;
    const sbs = [...this.recs.values()].map((r) => ({ id: r.id, up: this.unityState.get(r.id)?.state === 'running', startedAt: this.unityState.get(r.id)?.startedAt }));
    const acts = await this.activities(minutes > 0 ? sbs.filter((s) => s.up).map((s) => s.id) : []);
    const idle = idleSandboxEditors(sbs.filter((s) => acts.has(s.id)), (id) => acts.get(id)!, this.d.now(), minutes);
    let stopped = false;
    for (const id of idle) {
      // Asked again right before its own stop: an agent may have begun a turn since.
      const a = await this.o.activity(id);
      if (!idleSandboxEditors(sbs.filter((s) => s.id === id), () => a, this.d.now(), minutes).length) continue;
      stopped = true;
      await this.unity(id, 'stop').catch(() => undefined);
      this.o.onEvent({ text: `stopped the editor of sandbox ${id}: no agent activity there for ${minutes} min`, sandbox: id });
    }
    return stopped;
  }
}

function tail(text: string) {
  return text.trim().split('\n').slice(-3).join(' | ');
}
