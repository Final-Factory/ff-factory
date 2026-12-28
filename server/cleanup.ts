import { execFileOffThread } from './spawnThread.ts';
import { unknownWorkerWhy } from './knownWorker.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownGhEnv } from './ownGh.ts';
import { gitExecFile, isScanTimeout, NO_GIT_REWRITES, workersReach } from './safeGit.ts';
import type { CleanupPolicy } from './config.ts';
import { CLEANUP_SOFT_GB_DEFAULT, type CleanupSummary, type MediaSummary } from '../shared/types.ts';
import type { StaleOutputSettings } from './staleOutput.ts';
import { keptByHold, type RebuildableCachesMode } from './rebuildableCaches.ts';
import { inNeverGames, installDrive, onInstallDrive } from './rootFence.ts';
import { archiveHeld, idleJitEntries, JIT_IDLE_DAYS, LIBRARY_CACHES, projectOpen, SCENE_ARCHIVES, staleCacheEntries, supersededArchives } from './cacheTrim.ts';
import { fencedFiles, safeRename, safeUnlink } from './fencedFiles.ts';
import { PACK_MARK, namedGitDir, packUnchecked, removeTree, renameAway, type Unlock, withoutCleanSuffix } from './renameAway.ts';
import { lockVerdict, openWithoutLock } from './staleLock.ts';
import { clearDeadMounts } from './deadMounts.ts';
import { isLink, removeLink } from './fsLink.ts';
import { PLAYER_BUILD_RULES, savedWithPlayersWhy } from './savedInBuild.ts';
import { startCheck } from './startChecks.ts';
import { AFTER_BORROWERS, borrowersFirst, type Borrowers } from './borrowers.ts';
import { boundedDeletes, journaled, passJournal, type DeleteJournal, type JournalItem } from './cleanupJournal.ts';
import { boundedSizes, guardedMediaFolder, homeWalkEntries } from './homeWalk.ts';
import type { ClosedPacks } from '../shared/types.ts';
import { packsLine, packsRows } from './closedPacks.ts';
import { daemonTempDir, systemTempDir, systemTempEnv } from '../machine/daemonTemp.ts';

export { DEFAULT_CLEANUP, type CleanupPolicy } from './config.ts';

/**
 * The continuous disk clean-up (docs/self-recovery.md "Continuous clean-up"), shared by the host guard
 * (server/hostHealth.ts) and every machine daemon (machine/daemon.ts). Three layers:
 *
 * - rules (cleanupRules): per platform, an allowlist of folders whose entries are scratch, caches or logs, each
 *   with an age: an entry goes only when nothing inside it changed for that long;
 * - the never-delete guard (neverDelete): repos, sandboxes, this app, secrets, backups, installs, virtual
 *   disks and anything a running agent uses are refused whatever a rule says, checked again right before
 *   each removal;
 * - the runner (CleanupRunner): a pass every `everyMinutes`, and sooner while free space is below the soft
 *   threshold; every pass is logged, and only a pass that cannot get back above the soft threshold tells
 *   anyone (with the biggest remaining consumers).
 */

export type CleanupPlatform = 'win32' | 'darwin' | 'linux';

/** Where a computer keeps its scratch: the inputs of cleanupRules. */
export interface CleanupEnv {
  platform: CleanupPlatform;
  home: string;
  /** The system temp folder (os.tmpdir() before the daemon moved its own, machine/daemonTemp.ts systemTempDir). */
  tmp: string;
  /** The daemon's own temp folder, <root>/tmp-daemon (w6000), whenever there is a root: aged as a temp root of its own. */
  daemonTemp?: string;
  /** Windows: %LOCALAPPDATA%. */
  localAppData?: string;
  /** The agents' own temp root when it is not `tmp` (a machine's temp_dir). */
  agentTemp?: string;
  /** Medium agents' own temp root (<root>/tmp-medium) once daemon.json mediumAgentFolders is on (w5862, w5869). */
  mediumTemp?: string;
  /** Folders of sandboxes (the host's sandbox root): their Builds folders' old entries go, though sandboxes are kept. */
  sandboxRoots?: string[];
  /** Folders of sandboxes whose Unity Library caches (BuildCache, BurstCache) are capped and aged out (w898). */
  cacheRoots?: string[];
  /** What a low pass does with those sandboxes' superseded scene archives (staleOutput.ts sceneArchives, w10378); absent: warn. */
  sceneArchives?: 'off' | 'warn' | 'on';
  /** The game's data roots a worker install gives its editors and players (FF_GAME_DATA_DIR, w5306): their playtest sessions age out. */
  gameDataRoots?: string[];
}

export function hostCleanupEnv(agentTemp?: string, root?: string): CleanupEnv {
  const platform: CleanupPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
  const home = os.homedir();
  // w6000: the daemon's own temp folder (<root>/tmp-daemon) is a temp root of its own whenever there is a root, on or off,
  // wherever the agents' temp folder is (N3 of the #1345 review): a folder that is not there is skipped.
  const daemonTemp = root ? daemonTempDir(root) : undefined;
  return { platform, home, tmp: systemTempDir(), localAppData: platform === 'win32' ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local') : undefined, agentTemp, ...(daemonTemp ? { daemonTemp } : {}) };
}

/** One allowlisted folder: its entries (files or folders) that match `names` go once untouched for `olderThanHours`. */
export interface CleanupRule {
  id: string;
  /** The folder; `*` in a segment matches any folder there, as in C:/actions-runner-star/_work (expandDir). */
  dir: string;
  /** Entry name globs (* and ?); absent: every entry. */
  names?: string[];
  /** Entry name globs never taken by this rule (another rule handles them). */
  except?: string[];
  olderThanHours: number;
  /**
   * 'low': only in a pass while free space is below the soft threshold (whole caches that are re-downloaded). 'critical': only
   * while it is below the critical line (a live Unity cache, w2752).
   */
  when?: 'always' | 'low' | 'critical';
  /** What it is, for the log. */
  what: string;
  /**
   * An entry that is or holds a git repo: skipped (default), removed only when nothing in it is unpushed, or
   * 'any' for this app's own test scratch (its fixture repos have local commits by design).
   */
  repos?: 'skip' | 'pushed' | 'any';
  /** Keep the newest version of each `<name>-<number>` family (Playwright's browsers) whatever its age. */
  supersededOnly?: boolean;
  /** The folder is inside a kept path (a sandbox's Builds): that keep does not cover its entries. */
  insideKept?: boolean;
  /** `dir` is a Unity project's Library: skipped while that project's Temp/UnityLockfile exists (an editor or batchmode build has it open). */
  unityIdle?: boolean;
  /** Only an entry larger than this many bytes (a cap, not an age). */
  overBytes?: number;
  /** With overBytes: the cap is on the entries `names` matches in the folder together, not each (w2752). */
  overBytesTogether?: boolean;
  /** `dir` is a Unity project's Library: what of its caches nothing current uses goes, entry by entry (cacheTrim.ts staleCacheEntries). */
  staleCacheEntries?: boolean;
  /**
   * `dir` is a Unity project's Library: its Burst JIT libraries nobody loaded for JIT_IDLE_DAYS go (cacheTrim.ts idleJitEntries,
   * w9081), as one item for the JIT folder with the idle files as its members (one log line, with the bytes freed).
   */
  idleJitEntries?: boolean;
  /** `dir` is a Unity project's Library: packed scene archives its last player build does not name go (cacheTrim.ts supersededArchives, w10378). */
  supersededArchives?: boolean;
  /** Warn-first: what the rule picks is measured and logged as planned, never removed. */
  warnOnly?: boolean;
  /** Of all the folders `dir` expands to, only the one whose project was opened longest ago (staleUnityLibraries' measure). */
  idlestOnly?: boolean;
}

/** What never goes: known paths (and whatever holds them), paths agents use now, and the home folder itself. */
export interface CleanupGuard {
  /** w11600: told of each item right before its delete; what it answers is called once the item is gone. */
  deleting?: (it: CleanupItem) => Promise<(() => void) | undefined>;
  keep: string[];
  inUse: string[];
  home: string;
  /**
   * Temp folders of stopped sessions that a request still waits for (server/resumable.ts, w1097): kept like a live one's,
   * since the worker comes back to them (a wait for CI, a person, a pause).
   */
  resumable?: string[];
  /** The portal has not yet said which stopped workers a request waits for (w10337): any slot's holder counts as one of them. */
  waitersUnknown?: boolean;
  /**
   * w11545: the workers' temp folders, for two rules that no pass, step or relaxed guard may go around: one whose worker
   * this portal does not know is kept, and all are kept while stale output is on dry-run. Absent: neither rule (tests, scripts).
   */
  workerTemps?: WorkerTemps;
  /** w11563: the sandboxes that may hold work of a worker this portal does not know: no rule or relaxed guard deletes anything in one. */
  keptSandboxes?: { path: string; why: string }[];
  /** Who borrows git objects from whom in the install folder (w11049): a folder that a clone staying behind borrows from is kept. */
  borrowers?: Borrowers;
  /** Windows: opens the locked folders of what is being deleted (w11194, machine/shutFolders.ts unlockDoomed). */
  unlock?: Unlock;
  /** Gives this account the right to read what is locked in a closed worker's temp folder, so that it can be judged (w11194, machine/shutFolders.ts openShut); whether it may be worth another look. */
  openWhole?: (dir: string) => Promise<boolean>;
  /**
   * w11763: only tests set it: the folder their made-up install lies in. A worker runs the tests inside its own `ffa-<session>`
   * folder, so whether an item lies in a worker's temp folder is read from its path below this one (inWorkerTemp).
   */
  testRoot?: string;
}

export interface WorkerTemps {
  /** The folders that hold them (<root>/tmp, <root>/tmp-medium). */
  roots: string[];
  /** Whether this daemon's own portal knows the worker, running or finished. */
  known: (id: string) => boolean;
  /** Stale output is on dry-run: no worker's folder, nor anything in one, is deleted. */
  keepAll?: boolean;
}

/**
 * w11545: why the worker's temp folder that `p` is, lies in or holds is kept, or undefined. After Final Factory moved to its own
 * portal, the old portal knew nothing of the moved workers, and their folders were judged those of finished workers and deleted.
 */
export function workerTempWhy(p: string, w: WorkerTemps | undefined): string | undefined {
  if (!w) return undefined;
  const n = norm(p);
  for (const root of w.roots) {
    const r = norm(root);
    if (r === n || r.startsWith(n + '/')) return "the workers' temp folders are in it";
    if (!n.startsWith(r + '/')) continue;
    // A removal under way or stuck renamed it: ffa-<id>.ffclean-<ms> (server/renameAway.ts).
    const id = /^ffa-(.+?)(?:\.ffclean-\d+)*$/i.exec(n.slice(r.length + 1).split('/')[0]!)?.[1];
    if (!id) continue;
    if (!w.known(id)) return unknownWorkerWhy(id);
    if (w.keepAll) return "a worker's temp folder, and stale output is on dry-run: no pass deletes one";
  }
  return undefined;
}

export interface CleanupItem {
  path: string;
  why: string;
  rule: string;
  /** Set for an insideKept rule: its folder, whose enclosing keeps do not apply. */
  base?: string;
  /**
   * A rebuildable item inside a live or resumed session's temp folder (an old player build, w1575): the guard's inUse and
   * resumable entries for that folder cover the folder itself and what holds it, not this item inside it.
   */
  inSession?: string;
  /** w11175: `path` is a link, and only the link goes (fsLink.ts removeLink); one that is a folder by then stays. */
  link?: true;
  /**
   * Remove these entries inside `path` instead of `path` itself (w4258: a cargo target's stale units, server/cargoGraphSweep.ts):
   * one item and one log line for thousands of files, each removed on its own, and one in use skipped alone.
   */
  members?: string[];
  /** Set only for the look after the rename of a released ffu slot's target (w10337) or a nested one (w10356): the name it has until it is deleted or put back. */
  movedTo?: string;
  /** Those of `members` that are asked about again, each by itself, right before their rename (w10356: a busy slot's nested targets). */
  recheck?: string[];
  /** An ffu-runner-work item: its runner's folder, so a job started since the plan is found again right before the rename (w5502). */
  runner?: string;
  /**
   * An ffu slot target taken in a pass's first step (w6044): the slot's holder and take time when it was planned, so a worker
   * that took the slot since, or a cargo build started in it, keeps it right before the rename (ffuSlotBusyNow).
   */
  /** `strict` (w10337): judged by the last step's stricter rules (InstallLeftoverInput.floor). */
  ffuSlot?: { id: string; mark: string; strict?: true };
  /** w11194: of a worker that said DONE itself: no check for unsaved work, so who it is and who uses it is asked again around the rename. */
  saidDone?: true;
  /** Of a warn-first rule (w10378): said as planned, never removed. */
  warnOnly?: boolean;
  /** w11762: the setting that keeps this planned item (server/rebuildableCaches.ts holdOf). */
  hold?: string;
  /** A superseded scene archive's write time: they go last, oldest first, whichever sandbox they are in. */
  archiveAt?: number;
}

export interface CleanupRun {
  removed: { path: string; bytes: number; rule: string; why?: string }[];
  failed: { path: string; why: string }[];
  bytes: number;
  /** A dry run (or stale output in dry-run mode): what would go, measured, nothing removed. */
  planned?: { path: string; bytes: number; rule: string; why: string; hold?: string }[];
  /** Stale output it could not attribute: kept, for a person to look at (w459). */
  listed?: { path: string; bytes: number; why: string }[];
  /** Rebuildable caches a low pass saw in a worker's temp folder and kept, with the check that kept them (w1813). */
  held?: { path: string; bytes: number; why: string }[];
  /** The portal host's media retention (w2268, mediaRetention.ts withMedia). */
  media?: MediaSummary;
  /** How long each step took, in ms (staleOutput.ts cleanupPass, w5795). */
  phasesMs?: Record<string, number>;
}

// Windows paths ("C:/x", "\\\\server\\x") are judged as Windows paths and "/x" as POSIX paths on any OS (CI runs
// on Linux and Windows).
const P = (p: string) => (/^[a-zA-Z]:[\\/]|^\\\\/.test(p) ? path.win32 : p.startsWith('/') ? path.posix : path);
const normOf = (p: string) => P(p).resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
/**
 * norm's answers for the absolute paths, which no working folder changes: a drive path, a POSIX path, and a UNC path
 * with its server and share. w6508: a UNC path with no share (`\\`, `\\server`, `\\\x`) resolves against the working
 * folder's drive, so it is worked out each time, as a relative one is. w6486: BEAST's daemon spent 13 s of one block in
 * norm and within, called pairwise by planInstallLeftovers. Emptied when it grows past NORM_CACHE_MAX.
 */
const ABSOLUTE = /^[a-zA-Z]:[\\/]|^\\\\[^\\/]+[\\/]+[^\\/]|^\//;
/** Whether norm keeps its answer for `p` (for the tests). */
export const normKept = (p: string) => ABSOLUTE.test(p);
const normCache = new Map<string, string>();
const NORM_CACHE_MAX = 50_000;
/** A path as compared: resolved, forward slashes, no trailing slash, lower case. */
export const norm = (p: string) => {
  if (!ABSOLUTE.test(p)) return normOf(p);
  let n = normCache.get(p);
  if (n === undefined) {
    if (normCache.size >= NORM_CACHE_MAX) normCache.clear();
    normCache.set(p, (n = normOf(p)));
  }
  return n;
};
/** Whether `p` is `root` or inside it. */
export const within = (p: string, root: string) => {
  const n = norm(p);
  const r = norm(root);
  return n === r || n.startsWith(r + '/');
};

/**
 * Drops each key that is within another key still there, in the map's order: the keys
 * `for (const p of [...m.keys()]) if ([...m.keys()].some((q) => q !== p && within(p, q))) m.delete(p)` drops (of two keys
 * that name one path, the first), without comparing every pair (w6486).
 */
export function dropNested<T>(m: Map<string, T>): void {
  const keys = [...m.keys()];
  const normed = keys.map((k) => norm(k));
  const alive = new Map<string, number>();
  for (const n of normed) alive.set(n, (alive.get(n) ?? 0) + 1);
  keys.forEach((k, i) => {
    const n = normed[i];
    let inside = alive.get(n)! > 1;
    // within(p, q) for another q: q's form is p's cut at one of p's '/' (the empty form, a POSIX root's, included)
    for (let at = n.indexOf('/'); !inside && at !== -1; at = n.indexOf('/', at + 1)) inside = (alive.get(n.slice(0, at)) ?? 0) > 0;
    if (!inside) return;
    m.delete(k);
    alive.set(n, alive.get(n)! - 1);
  });
}
const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

/** Folder names that mark what is never removed, wherever they are. */
const PROTECTED_SEGMENTS: [RegExp, string][] = [
  [/^\.claude$/, "Claude Code's settings and transcripts"],
  [/^\.(ssh|gnupg|aws|azure|kube|docker|password-store|config)$|^keychains$/, 'credentials or settings'],
  [/^ff-local-backups$/, 'a backup of local work'],
  [/audit|^labs?$|^ff-?lab/, 'lab or audit artifacts'],
  [/^(steam|steamapps|steamlibrary)$/, 'a Steam install'],
  [/^(unity ?hub(\.app)?|unity\.app)$|^\d{4}\.\d+\.\d+[abfp]\d+$/, 'a Unity install'],
];
/** Whether a file or folder's name says that it holds a secret. */
export const looksSecret = (name: string) => SECRET_NAME.test(name.toLowerCase());
const SECRET_NAME = /secret|credential|password|\.pem$|\.key$|\.p12$|\.pfx$|^id_(rsa|dsa|ecdsa|ed25519)|^\.env(\.|$)|\.keychain/;
const SYSTEM_TOP_WIN = new Set(['windows', 'program files', 'program files (x86)', 'programdata', 'recovery', 'system volume information', '$recycle.bin']);
const SYSTEM_TOP_POSIX = new Set(['applications', 'system', 'library', 'usr', 'bin', 'sbin', 'etc', 'opt', 'cores', 'volumes']);

function protectedSegment(parts: string[], claudeWorktrees = false): string | undefined {
  for (let i = 0; i < parts.length; i++) {
    // Claude Code's own worktrees (<repo>/.claude/worktrees/<name>) are git worktrees, not its settings (w626).
    if (claudeWorktrees && parts[i] === '.claude' && parts[i + 1] === 'worktrees' && i + 2 < parts.length) continue;
    for (const [re, why] of PROTECTED_SEGMENTS) if (re.test(parts[i])) return why;
  }
  return undefined;
}

/**
 * Whether a rule may look into `dir` at all: not inside anything kept or in use, nor under a protected name.
 * (Unlike neverDelete, a folder that merely holds such paths is fine: the temp folder holds agents' own.)
 */
export function ruleDirAllowed(dir: string, g: CleanupGuard): boolean {
  if ([...g.keep, ...g.inUse].some((k) => k && within(dir, k))) return false;
  return !protectedSegment(norm(dir).split('/').filter(Boolean)) && !within(dir, `${g.home}/torque`);
}

/**
 * Why `p` must never be removed, or undefined. Pure (paths only), so it is the same on every computer and
 * testable with Windows paths anywhere; the file-system checks (a Unity install inside, a repo inside) are
 * in planCleanup. `opts.claudeWorktrees`: an entry of `.claude/worktrees` is not Claude Code's settings (the
 * worktree rule of server/ownLeftovers.ts, w626).
 */
export function neverDelete(p: string, g: CleanupGuard, opts: { claudeWorktrees?: boolean } = {}): string | undefined {
  const Pp = P(p);
  const n = norm(p);
  const parts = n.split('/').filter(Boolean);
  const win = Pp === path.win32 || (Pp === path && process.platform === 'win32');
  if (parts.length <= (win ? 1 : 0)) return 'a drive root';
  const home = norm(g.home);
  if (n === home || home.startsWith(n + '/')) return 'the home folder or a folder holding it';
  if (norm(Pp.dirname(Pp.resolve(p))) === home) return 'a top-level folder of the home folder';
  if ((win ? SYSTEM_TOP_WIN : SYSTEM_TOP_POSIX).has(parts[win ? 1 : 0])) return 'a system folder';
  const worker = workerTempWhy(p, g.workerTemps);
  if (worker) return worker;
  for (const k of g.keptSandboxes ?? []) if (within(p, k.path) || within(k.path, p)) return `${k.path}: ${k.why}`;
  for (const k of g.keep) if (k && (within(p, k) || within(k, p))) return `kept (${k})`;
  for (const k of g.inUse) if (k && (within(p, k) || within(k, p))) return `in use by a running agent (${k})`;
  for (const k of g.resumable ?? []) if (k && (within(p, k) || within(k, p))) return `a stopped session's folder that its open request will resume, or that may be started again (${k})`;
  if (within(p, `${g.home}/torque`)) return 'torque';
  const seg = protectedSegment(parts, opts.claudeWorktrees);
  if (seg) return seg;
  const base = parts[parts.length - 1];
  if (/\.(vhdx?|avhdx)$/.test(base)) return 'a virtual disk';
  if (looksSecret(base)) return 'looks like a secret';
  return undefined;
}

/** Whether `p` is strictly inside `root` (the root itself is not); a list of roots: inside any of them. */
export const strictlyWithin = (p: string, root: string | string[]) => [root].flat().some((r) => norm(p).startsWith(norm(r) + '/'));

/**
 * w10985: what a pass kept inside the install folder first, else in the given order. Its first 50 are shown, and on m3 folders
 * outside the install folder, which no pass may remove, filled all 50, so nothing said why a closed worker's folder stayed.
 */
export function listedFirst<T extends { path: string }>(listed: T[], root: string | undefined): T[] {
  if (!root) return listed;
  return [...listed.filter((l) => within(l.path, root)), ...listed.filter((l) => !within(l.path, root))];
}

/** Why a pass only lists an item outside the worker install folder (w896). */
export const OUTSIDE_ROOT_WHY = 'outside the worker install folder: clean-up deletes only inside it, so this is measured and listed, not removed';

/**
 * The install-folder fence (w896, lothsahn: "in general we should only be clearing data in the install folder for the worker"):
 * the items strictly inside `root` stay, the rest come back with the reason they are only listed. A pass on a machine with a
 * worker root removes nothing else, whatever its rules pick.
 */
export function fenceToRoot<T extends { path: string }>(items: T[], root: string | string[]): { inside: T[]; outside: { path: string; why: string }[] } {
  const inside: T[] = [];
  const outside: { path: string; why: string }[] = [];
  for (const it of items) {
    if (strictlyWithin(it.path, root)) inside.push(it);
    else outside.push({ path: it.path, why: `${OUTSIDE_ROOT_WHY} (${[root].flat().join(', ')})` });
  }
  return { inside, outside };
}

// ---------------------------------------------------------------- the rules

const H = 1;
const D = 24;
export { LIBRARY_CACHES };

/** w7241, w8348, w11561 (closed-temp: the archives of closed workers' folders, each the only copy): what the daemon keeps in its own temp folder (<root>/tmp-daemon) that temp-old never ages out. */
export const DAEMON_TEMP_KEEP = ['runner-place.json', 'runner-units.json', 'ci-load-gate.json', 'ci-first-lowered.json', 'runner-env.json', 'runner-env', 'abandoned-git-looks*.json', '*.migrated', 'closed-temp', 'sandbox-files'];

/**
 * The built-in rules for a platform plus the policy's own (temp scratch, agent clones, age rules). Folders that
 * do not exist are fine: they are skipped. Ages are from the last change anywhere inside an entry.
 */
export function cleanupRules(env: CleanupEnv, policy: CleanupPolicy): CleanupRule[] {
  const j = (...a: string[]) => P(a[0]).join(...a);
  const temps = [...new Set([env.tmp, env.agentTemp, env.mediumTemp, env.daemonTemp].filter((x): x is string => !!x))];
  const rules: CleanupRule[] = [];
  for (const t of temps) {
    rules.push(
      { id: 'temp-scratch', dir: t, names: policy.tempPatterns, olderThanHours: policy.tempOlderThanHours, repos: 'any', what: 'headless-browser profiles and test scratch' },
      { id: 'agent-temp', dir: t, names: ['ffa-*'], olderThanHours: policy.sessionTempHours, what: "a finished agent session's own temp folder" },
      ...(policy.cloneOlderThanDays > 0 ? [{ id: 'temp-clones', dir: t, names: policy.clonePatterns, olderThanHours: policy.cloneOlderThanDays * D, repos: 'pushed' as const, what: 'an agent temp clone with nothing unpushed' }] : []),
      // Anything else in temp nobody touched for a week, clones included when fully pushed.
      // w7241: the runner move's state (its failed entries and retried marks) and its migration marker are never aged out;
      // w8348: nor the daemon's other state files there (machine/daemonState.ts: runner-units.json, ci-load-gate.json,
      // ci-first-lowered.json), runnerEnv's (w8340: runner-env.json and the kept originals in runner-env) or any marker that
      // closes an old place in <root>/tmp (*.migrated: aged out, the old place would be read once more)
      { id: 'temp-old', dir: t, except: t === env.daemonTemp ? ['claude', 'claude-*', ...DAEMON_TEMP_KEEP] : ['claude', 'claude-*'], olderThanHours: policy.tempAnyOlderThanDays * D, repos: 'pushed', what: 'temp entry untouched for a long time' },
    );
  }
  // Claude Code's task files (background task and subagent output) per project and session: the transcripts
  // themselves are in ~/.claude, which is never touched.
  for (const t of [...temps, ...(env.platform === 'win32' ? [] : ['/tmp'])]) {
    rules.push(
      // Snapshots Claude Code takes to diff a Bash command's edits: about 0.75 GB each, useless once the command is over.
      { id: 'claude-edit-diff', dir: j(t, 'claude*', 'bash-edit-diff'), olderThanHours: 12 * H, what: "Claude Code's snapshot for diffing a finished command's edits" },
      { id: 'claude-temp', dir: j(t, 'claude*', '*'), except: ['bash-edit-diff'], olderThanHours: policy.claudeTempDays * D, what: 'Claude Code task output of a session idle for days' },
    );
  }
  // Build outputs: a sandbox's Builds folder (sandboxes themselves are kept) and build archives in ff-worker.
  for (const r of env.sandboxRoots ?? []) {
    rules.push({ id: 'sandbox-builds', dir: j(r, '*', 'Builds'), olderThanHours: policy.buildsOlderThanDays * D, insideKept: true, repos: 'skip', what: 'a build in a sandbox untouched for days' });
  }
  // A sandbox's Unity Library caches (w898, w2752): BuildCache and BurstCache only grow (87 GB across lothdesktop's six sandboxes,
  // 2026-10-10). Routine clean-up takes only what nothing current uses (cacheTrim.ts staleCacheEntries: superseded Burst player
  // builds, build-cache entries older than the newest build), never a live cache whole: a cold one costs the next player build
  // about 7 minutes of a busy machine's CPU (docs/self-recovery.md, "Measured"). Lothsahn, 2026-11-01: "A cold unity station is
  // quite slow so we should make sure to not do it often." Only while no editor or build has the project open and nothing in
  // its caches was written for an hour. Below the critical line, and only then, the two caches of the one sandbox opened longest
  // ago go whole.
  for (const r of env.cacheRoots ?? []) {
    const common = { dir: j(r, '*', 'Library'), insideKept: true, unityIdle: true, olderThanHours: H };
    rules.push({ ...common, id: 'sandbox-lib-cache-stale', staleCacheEntries: true, what: "a sandbox's Unity cache entry nothing current uses" });
    // w9081: the editor's Burst JIT libraries (BurstCache/JIT) nobody loaded for 14 days. Before this only `ff-leftovers` took
    // them; biscuit's slot1 kept 20.7 GB of 14-28-day-idle Linux .so files through every hourly and low pass (2026-12-12).
    rules.push({ ...common, id: 'sandbox-lib-jit-idle', idleJitEntries: true, what: "a sandbox's Burst JIT libraries nobody loaded for days" });
    // w10378: scene archives of earlier player builds (120-165 MB each; biscuit's slot1 held 19.1 GB). Only while space is low.
    const archives = env.sceneArchives ?? 'warn';
    if (archives !== 'off') rules.push({ ...common, id: 'sandbox-lib-scene-archives', supersededArchives: true, when: 'low', ...(archives === 'warn' ? { warnOnly: true } : {}), what: "a sandbox's scene archive of an earlier player build" });
    rules.push({ ...common, id: 'sandbox-lib-cache-last-resort', names: [...LIBRARY_CACHES], when: 'critical', idlestOnly: true, what: "the Unity build caches of the sandbox opened longest ago (the disk is critically low; rebuilt on demand)" });
  }
  rules.push({ id: 'worker-archives', dir: j(env.home, 'ff-worker'), names: ['*.tar', '*.tgz', '*.tar.gz', '*.zip', '*.bundle'], olderThanHours: policy.buildsOlderThanDays * D, what: 'a build or bundle archive' });
  // A GitHub Actions runner's job folders: checkouts and scratch it recreates for the next job.
  for (const base of [env.home, ...(env.platform === 'win32' ? [P(env.home).parse(env.home).root] : [])]) {
    rules.push({ id: 'actions-work', dir: j(base, 'actions-runner*', '_work'), except: ['_tool', '_actions'], olderThanHours: policy.runnerWorkDays * D, repos: 'any', what: 'an Actions runner job folder' });
  }
  if (env.platform === 'win32') {
    const la = env.localAppData ?? j(env.home, 'AppData', 'Local');
    const low = j(env.home, 'AppData', 'LocalLow');
    rules.push(
      { id: 'unity-crashes', dir: j(env.tmp, 'Unity', 'Editor', 'Crashes'), olderThanHours: 2 * D, what: 'Unity crash report' },
      { id: 'crash-dumps', dir: j(la, 'CrashDumps'), olderThanHours: 2 * D, what: 'Windows crash dump' },
      { id: 'unity-logs', dir: j(la, 'Unity', 'Editor'), names: ['*.log', 'upm*.log'], olderThanHours: 7 * D, what: 'old Unity editor log' },
      { id: 'unity-gi-cache', dir: j(low, 'Unity', 'Caches', 'GiCache'), olderThanHours: 7 * D, what: 'Unity GI cache' },
      { id: 'unity-cache', dir: j(la, 'Unity', 'cache', 'packages'), olderThanHours: 30 * D, what: 'Unity package cache' },
      { id: 'unity-cache-low', dir: j(la, 'Unity', 'cache'), names: ['npm', 'packages'], olderThanHours: 1 * D, when: 'low', what: 'Unity package cache (re-downloaded)' },
      { id: 'npx', dir: j(la, 'npm-cache', '_npx'), olderThanHours: 7 * D, what: 'npx package cache' },
      { id: 'npm-cache', dir: j(la, 'npm-cache'), names: ['_cacache', '_logs'], olderThanHours: 1 * D, when: 'low', what: 'npm cache (re-downloaded)' },
      { id: 'nuget-http', dir: j(la, 'NuGet'), names: ['v3-cache', 'http-cache', 'plugins-cache'], olderThanHours: 1 * D, when: 'low', what: 'NuGet HTTP cache' },
      { id: 'pip-cache', dir: j(la, 'pip'), names: ['cache'], olderThanHours: 1 * D, when: 'low', what: 'pip cache' },
      { id: 'uv-cache', dir: j(la, 'uv'), names: ['cache'], olderThanHours: 1 * D, when: 'low', what: 'uv cache' },
      { id: 'playtest-sessions', dir: j(env.home, 'AppData', 'LocalLow', 'Never Games', 'finalfactory*', 'PlaytestSessions'), olderThanHours: policy.playtestDays * D, what: 'playtest screenshots and recordings' },
      { id: 'playwright', dir: j(la, 'ms-playwright'), olderThanHours: 7 * D, supersededOnly: true, what: 'an older Playwright browser' },
      { id: 'edge-webview', dir: la, names: ['*.WebView2'], olderThanHours: 30 * D, what: 'a WebView2 cache' },
    );
  } else if (env.platform === 'darwin') {
    const lib = j(env.home, 'Library');
    rules.push(
      { id: 'xcode-derived', dir: j(lib, 'Developer', 'Xcode', 'DerivedData'), olderThanHours: 3 * D, what: 'Xcode DerivedData' },
      { id: 'xcode-derived-low', dir: j(lib, 'Developer', 'Xcode', 'DerivedData'), olderThanHours: 6 * H, when: 'low', what: 'Xcode DerivedData' },
      { id: 'unity-crashes', dir: j(lib, 'Logs', 'Unity'), names: ['Crash*', '*.dmp'], olderThanHours: 2 * D, what: 'Unity crash report' },
      { id: 'unity-logs', dir: j(lib, 'Logs', 'Unity'), names: ['*.log'], olderThanHours: 7 * D, what: 'old Unity editor log' },
      { id: 'diagnostic-reports', dir: j(lib, 'Logs', 'DiagnosticReports'), olderThanHours: 14 * D, what: 'macOS crash report' },
      { id: 'unity-gi-cache', dir: j(lib, 'Caches', 'com.unity3d.UnityEditor', 'GiCache'), olderThanHours: 7 * D, what: 'Unity GI cache' },
      { id: 'unity-gi-cache2', dir: j(lib, 'Unity', 'Caches', 'GiCache'), olderThanHours: 7 * D, what: 'Unity GI cache' },
      { id: 'unity-cache', dir: j(lib, 'Unity', 'cache', 'packages'), olderThanHours: 30 * D, what: 'Unity package cache' },
      { id: 'unity-cache-low', dir: j(lib, 'Unity', 'cache'), names: ['npm', 'packages'], olderThanHours: 1 * D, when: 'low', what: 'Unity package cache (re-downloaded)' },
      { id: 'npx', dir: j(env.home, '.npm', '_npx'), olderThanHours: 7 * D, what: 'npx package cache' },
      { id: 'npm-cache', dir: j(env.home, '.npm'), names: ['_cacache', '_logs'], olderThanHours: 1 * D, when: 'low', what: 'npm cache (re-downloaded)' },
      { id: 'pip-cache', dir: j(lib, 'Caches'), names: ['pip', 'pip-tools'], olderThanHours: 1 * D, when: 'low', what: 'pip cache' },
      { id: 'uv-cache', dir: j(env.home, '.cache'), names: ['uv', 'pip'], olderThanHours: 1 * D, when: 'low', what: 'uv or pip cache' },
      { id: 'go-build-cache', dir: j(lib, 'Caches'), names: ['go-build'], olderThanHours: 1 * D, when: 'low', what: 'Go build cache' },
      { id: 'playtest-sessions', dir: j(lib, 'Application Support', 'Never Games', 'finalfactory*', 'PlaytestSessions'), olderThanHours: policy.playtestDays * D, what: 'playtest screenshots and recordings' },
      { id: 'homebrew-cache', dir: j(lib, 'Caches', 'Homebrew'), olderThanHours: 14 * D, what: 'Homebrew download cache' },
      { id: 'playwright', dir: j(lib, 'Caches', 'ms-playwright'), olderThanHours: 7 * D, supersededOnly: true, what: 'an older Playwright browser' },
    );
  }
  for (const g of env.gameDataRoots ?? []) rules.push({ id: 'playtest-sessions', dir: j(g, 'PlaytestSessions'), olderThanHours: policy.playtestDays * D, what: 'playtest screenshots and recordings' });
  for (const r of policy.ageRules) rules.push({ id: 'age-rule', dir: r.path, olderThanHours: r.olderThanDays * D, what: `older than ${r.olderThanDays} days (age rule)` });
  return rules;
}

// ---------------------------------------------------------------- planning

/** Whether a clone has work that exists nowhere else: uncommitted changes or commits no remote has. Unknown counts as yes. */
export async function hasLocalWork(dir: string, timeoutMs = 15_000, gone?: string): Promise<boolean> {
  return (await localWorkWhy(dir, timeoutMs, 0, gone)) !== undefined;
}

/** What git leaves in its folder while a rebase, merge, cherry-pick, revert or bisect is half-way: status can read clean beside them. */
export const UNFINISHED = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'sequencer'];

/**
 * w11706: that a git operation in one of the git folders `dirs` stopped half-way, or undefined. A halted `git rebase --autostash` keeps
 * the edits it set aside in rebase-merge/autostash alone: no status, stash or ref names them.
 */
export async function unfinishedWhy(...dirs: string[]): Promise<string | undefined> {
  for (const d of dirs) {
    const half = (await fs.promises.readdir(d)).filter((n) => UNFINISHED.includes(n));
    if (half.length) return `an unfinished git operation (${half.join(', ')})`;
  }
  return undefined;
}

/** The git folders that a clone keeps for its linked worktrees. */
async function worktreeGitDirs(common: string): Promise<string[]> {
  const at = path.join(common, 'worktrees');
  const names = await fs.promises.readdir(at, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  return names.filter((n) => n.isDirectory()).map((n) => path.join(at, n.name));
}

/**
 * What work a clone holds that exists nowhere else, in words ("3 uncommitted changes, 2 commits on no remote, 1 stash"), or
 * undefined when it holds none. Unknown counts as work. A stash counts (w1387): it is work set aside, and no remote has it.
 * A linked worktree's stashes are its main clone's (refs/stash is shared), so they keep the main clone, not the worktree.
 * `gone`: the folder that is to be removed with it (default: the repository alone), whose own repositories prove nothing.
 */
export async function localWorkWhy(dir: string, timeoutMs = 15_000, depth = 0, gone?: string): Promise<string | undefined> {
  const git = askGit(dir, timeoutMs);
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  // No files to be uncommitted, and `status` refuses one (w11008).
  if (isBareRepo(dir)) return unpushedWorkWhy(dir, timeoutMs, depth, gone);
  try {
    const work: string[] = [];
    const status = await git('status', '--porcelain', '--untracked-files=normal'); // a clone may be set to say nothing of new files (w11706)
    const changes = status ? await realChanges(dir, status.split('\n'), Math.max(timeoutMs, 60_000)) : 0;
    if (changes) work.push(n(changes, 'uncommitted change'));
    const proof = await remoteProof(dir, git, timeoutMs, gone ?? dir);
    let ahead = Number(await git('rev-list', '--count', 'HEAD', '--not', ...proof.not));
    // The clone's own remote refs are a snapshot from its last fetch, and a clone of a sandbox only sees the sandbox's
    // heads: pushed commits counted as "on no remote" (w3180). Recount against what each remote holds now, read without
    // fetching (a fetch writes into the clone, which then never ages out).
    if (ahead > 0) ahead = await aheadOfRemotesNow(dir, ahead, git, timeoutMs, proof);
    if (ahead > 0) work.push(n(ahead, 'commit', 'commits') + ' on no remote');
    const [gitDir, common] = (await git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir')).split('\n');
    const half = await unfinishedWhy(gitDir!, ...(gitDir === common ? await worktreeGitDirs(gitDir!) : []));
    if (half) work.push(half);
    if (gitDir === common) {
      const stashes = await git('stash', 'list');
      if (stashes) work.push(n(stashes.split('\n').length, 'stash', 'stashes'));
      for (const look of [otherRefWork, worktreeWork]) {
        const other = await look(dir, git, timeoutMs, proof);
        if (other) work.push(other);
      }
    }
    work.push(...(await submoduleWorkWhy(dir, localWorkWhy, timeoutMs, depth, false, gone)));
    if (work.length && proof.cut) work.push(GIT_NOT_RUN);
    return work.length ? work.join(', ') : undefined;
  } catch (e) {
    if (gitDidNotRun(e)) return GIT_NOT_RUN;
    return `its git state could not be read (${String((e as Error).message ?? e).split('\n')[0]!.slice(0, 120)})`;
  }
}

/**
 * What work a clone of a worker whose requests all closed holds that exists nowhere else (w3656): commits on no remote (of
 * HEAD, or of any other branch or tag: w10337) and stashes only. Uncommitted changes are closedWorkWhy's to find (w11545), which decides what goes. They did not count until then: the request closed, so what it meant to keep was pushed or dropped,
 * and LothDesktop kept 13.3 GB for "1 uncommitted change" (ffa-6b25d859/clone-3286) and 8.5 GB for 43,754 of them. A git
 * that cannot read the clone counts as no work either (a dozen red/green checkout copies on LothDesktop were kept forever
 * as "its git state could not be read"); only a count git gives keeps it.
 */
/**
 * w9544: synthetic unit-test git fixture repos left inside a closed worker's `ffa-<session>` temp folder (e.g. `w2255-XXXXXX`,
 * `w6998-XXXXXX/clone`, `ff-w3764-XXXXXX/src`, `ff-finished-XXXXXX`, `ffsb-link-XXXXXX`). When a test run is killed before
 * `process.on('exit')`, these 0-MB fixture repos sit in `tmp/ffa-*` forever because `unpushedWorkWhy` sees their 1 local commit
 * on no remote — and on Windows running `git.exe` on hundreds of them stretches every clean-up pass past deploy restarts.
 * Returns true ONLY when:
 * 1) `dir` is strictly inside an `ffa-<session>` temp folder;
 * 2) `.git/config` exists as a regular file and every `[remote "..."]` URL (if any) stays inside that same `ffa-<session>` folder
 *    (so any real clone of GitHub or a repo outside `ffa-*` is NEVER matched); AND
 * 3) `.git/config` explicitly sets `email = test@example.com` (test fixture marker), OR a path segment between `ffa-<session>`
 *    and `dir` matches a known unit-test `mkdtempSync` prefix (`w2255-`, `w6998-`, `ff-w3764-`, `ff-finished-`, `ffsb-link-`,
 *    `ffsb-gpu-hang-`, `fff-repo-heal-`, `ffw-seed-`, `ff-w8726-`, `ff-w6038-`, `ff-w5616-`, `prepush-sc-`) with its 6-char suffix.
 */
const TEST_FIXTURE_DIR = /^(?:w2255|w6998|ff-w3764|ff-finished|ffsb-link|ffsb-gpu-hang|fff-repo-heal|ffw-seed|ff-w8726|ff-w6038|ff-w5616|prepush-sc)-[A-Za-z0-9]{6}$/;

const inSession = (dir: string) => /(.*\/ffa-[\w-]{1,40})\/(.+)$/.exec(norm(dir));

/** A path with every link on its way followed, as far as it exists. */
function realAsFar(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(realAsFar(up), path.basename(p));
  }
}

/** Whether a remote's URL is a path inside `top`, links followed. A scheme but file:, `host:path` and a git helper (`ext::`) never are. */
async function remoteInside(dir: string, url: string, top: string): Promise<boolean> {
  let p = url;
  if (/^file:\/\//i.test(url)) {
    try {
      p = fileURLToPath(url);
    } catch {
      return false;
    }
  } else if (/^[^\\/]{2,}:/.test(url)) return false;
  return norm(await realAsFarLater(path.resolve(dir, p))).startsWith(`${norm(await realAsFarLater(top))}/`);
}

/**
 * Who our tests commit as: names at domains no mail goes to (t@t, the reserved example.com and .invalid), and two of their own at
 * GitHub's (`prepush-sc-` commits as CI). A worker's own commits carry a person's real noreply address.
 */
const TEST_WHO = /^(?:[^<>]*<[^<>@\s]+@(?:t|e|(?:[\w-]+\.)*example\.(?:com|org|net)|(?:[\w-]+\.)*(?:invalid|example|test))>|t <t@users\.noreply\.github\.com>|CI <1\+ci@users\.noreply\.github\.com>|E2E <e2e@users\.noreply\.github\.com>)$/i;
/** More commits than this are no fixture's. */
const TEST_COMMITS = 2000;

/**
 * Claude Code's own copy of a work tree, for the edits a command made: a bare repository at `claude*\/bash-edit-diff/<id>`, one
 * commit by its own identity and no remote (w11008: 5 of 57 temp folders on biscuit held one, and each would have stayed for good).
 */
const SNAPSHOT_DIR = /(?:^|[\\/])claude[^\\/]*[\\/]bash-edit-diff[\\/][^\\/]+$/i;
const SNAPSHOT_WHO = /^bash-edit-diff <bash-edit-diff@localhost>$/;

/**
 * Whether a repository has commits and each one git knows (all refs, stashes and reflogs, author and committer) is by a test's
 * identity, or by `by`. The commits of its worktrees are named: git's `--all` passes over a worktree whose `gitdir` is lost (w11008).
 */
async function byTestsOnly(dir: string, git: (...a: string[]) => Promise<string>, timeoutMs: number, by = TEST_WHO): Promise<boolean> {
  const trees = await worktreeHeads(await git('rev-parse', '--path-format=absolute', '--git-common-dir'), objectTypes(dir, timeoutMs));
  if (trees.unread) return false;
  const who = (await git('log', '--all', '--reflog', ...trees.heads.map((h) => h.sha), `--max-count=${TEST_COMMITS + 1}`, '--no-show-signature', '--format=%an <%ae>%n%cn <%ce>')).split(/\r?\n/).filter(Boolean);
  return who.length > 0 && who.length <= 2 * TEST_COMMITS && who.every((w) => by.test(w));
}

/**
 * Whether a commit in the repository `dir` is by someone who is no test. A repository git cannot read shows none: on Windows a
 * test leaves its own half deleted. A git stopped at its time limit, or a file this account may not read, may have hidden one.
 */
export const hasRealCommits = (dir: string, timeoutMs = 15_000): Promise<boolean> => {
  const git = askGit(dir, timeoutMs);
  return git('rev-parse', '--path-format=absolute', '--git-common-dir').then(async (common) => {
    const trees = await worktreeHeads(common, objectTypes(dir, timeoutMs));
    if (!trees.unread && !trees.heads.length && !(await git('log', '--all', '--reflog', '--max-count=1', '--format=%H'))) return false;
    return !(await byTestsOnly(dir, git, timeoutMs));
  }).catch(gitWasStopped).then(async (real) => real || (await lockedGitFile(dir)));
};

/**
 * w10985: a throwaway repository a test left in a worker's `ffa-<session>` folder, whatever its folder is called: it has a remote,
 * every remote is a path inside that same folder, and every commit it holds, stashes and reflogs included, was written and
 * committed by a test's identity. One real commit, or one remote elsewhere, and it is a real clone. Throws when git cannot say.
 * One that isTestFixtureRepo knows by its config or its name needs no remote, but the same commits (w10991): a prototype with
 * `user.email = test@example.com` in its config held a worker's real commits, which nothing else had.
 * A test that plants a worker's folder of its own (`ffa-A/ff-finished-x/tmp/ffa-B/clone`, its origin at `ffa-A/ff-finished-x/origin`)
 * leaves a remote outside the inner one: inside `gone`, the folder being removed, it counts the same (w11022: 8 on LothDesktop).
 */
async function isTestsOwnClone(dir: string, git: (...a: string[]) => Promise<string>, timeoutMs: number, gone?: string): Promise<boolean> {
  if (SNAPSHOT_DIR.test(dir) && isBareRepo(dir)) return byTestsOnly(dir, git, timeoutMs, SNAPSHOT_WHO);
  const top = inSession(dir)?.[1];
  if (!top) return false;
  const lines = (s: string) => s.split(/\r?\n/).filter(Boolean);
  if (!(await isTestFixtureRepo(dir))) {
    const bare = isBareRepo(dir); // the remote a test made for its clone: it has none itself
    const urls = lines(await git('remote', '-v')).map((l) => l.slice(l.indexOf('\t') + 1).replace(/ \((?:fetch|push)\)(?: \[.*\])?$/, ''));
    if (!urls.length && !bare) return false;
    for (const u of urls) if (!(await remoteInside(dir, u, top)) && (gone === undefined || !(await remoteInside(dir, u, gone)))) return false;
  }
  return byTestsOnly(dir, git, timeoutMs);
}

/**
 * Whether a repo's config or folder name is a test fixture's (above). Its commits say whether it is one: isTestsOwnClone. No
 * read of it holds the event loop (w11127: its config's held BEAST's daemon for 5.8 s), and none takes the background-check
 * thread: `ff-leftovers` asks this too, and that thread is only for a process that stays.
 */
export async function isTestFixtureRepo(dir: string): Promise<boolean> {
  const m = inSession(dir);
  if (!m) return false;
  const sessionRoot = m[1]!;
  const relSegments = m[2]!.split('/');
  const cfgPath = path.join(dir, '.git', 'config');
  let cfg: string;
  try {
    if (!(await fs.promises.stat(cfgPath)).isFile()) return false;
    cfg = await fs.promises.readFile(cfgPath, 'utf8');
  } catch {
    return false;
  }
  // Check every remote URL: if ANY remote points outside this ffa-<session> folder (e.g. github.com or another repo), NOT a fixture.
  let inRemote = false;
  for (const raw of cfg.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inRemote = /^\[remote\s+"[^"]+"\]/i.test(line);
      continue;
    }
    if (inRemote) {
      const um = /^url\s*=\s*(.+)$/i.exec(line);
      if (um) {
        if (!(await remoteInside(dir, um[1]!.trim(), sessionRoot))) return false;
      }
    }
  }
  if (/^\s*email\s*=\s*test@example\.com\s*$/im.test(cfg)) return true;
  return relSegments.some((seg) => TEST_FIXTURE_DIR.test(seg));
}

/**
 * w10337: in a clone's git folder from before its rescue's push until the clone goes. The push puts its commits on the remote, so
 * without it a clone kept for what was written meanwhile would look like one with nothing to keep.
 */
export const RESCUE_BEGUN = 'ff-rescue-begun';
/** What unpushedWorkWhy says of a repository when that mark is all it finds. */
export const RESCUE_UNFINISHED = 'a rescue of its work that did not finish';

/**
 * w11194: the git folders whose RESCUE_BEGUN keeps the checkout at `dir`: its own, and for a linked worktree its repository's too, as
 * a rescue of that one, or of another worktree, pushes commits this one shares.
 */
export function rescueMarkDirs(dir: string): string[] {
  const g = namedGitDir(dir);
  return path.basename(path.dirname(g)) === 'worktrees' ? [g, path.dirname(path.dirname(g))] : [g];
}

export async function unpushedWorkWhy(dir: string, timeoutMs = 15_000, depth = 0, gone?: string): Promise<string | undefined> {
  const git = askGit(dir, timeoutMs);
  // w11008: a bare repository git cannot read may be the only copy of a worker's commits. A clone's own case is w3656's, above.
  if (isBareRepo(dir) && !(await noObjects(dir))) {
    // It has no HEAD of a work tree to fall back on: a history git cannot walk says nothing about what is in it.
    // Its worktrees' commits are worktreeWork's to judge. A broken remote ref alone (a rescue's scratch copy whose clone is gone) is no work: nothing of its own names a commit.
    const own = await git('rev-list', '--count', '--single-worktree', '--all')
      .catch(async (e: unknown) => {
        if (Number(await git('rev-list', '--count', '--single-worktree', '--exclude=refs/remotes/*', '--all'))) throw e;
      })
      .then(() => git('rev-parse', '--path-format=absolute', '--git-dir'))
      .catch((e: unknown) => (gitDidNotRun(e) ? GIT_NOT_RUN : ''));
    if (own === GIT_NOT_RUN) return own;
    if (!own || !samePath(realAsFar(own), realAsFar(dir))) return 'its git state could not be read';
  }
  // One git call says it of a known fixture, not the eight below: hundreds of them held up a pass on Windows (w9544).
  const fixture = (await isTestFixtureRepo(dir)) && (await isTestsOwnClone(dir, git, timeoutMs, gone).catch(() => false));
  const work = fixture ? [] : await ownUnpushedWork(dir, git, timeoutMs, gone);
  // What a submodule or a clone inside it holds is judged by itself, below.
  if (work.length && (await isTestsOwnClone(dir, git, timeoutMs, gone).catch(() => false))) work.length = 0;
  try {
    work.push(...(await submoduleWorkWhy(dir, unpushedWorkWhy, timeoutMs, depth, true, gone)));
  } catch (e) {
    if (gitWasStopped(e)) work.push(stoppedWhy(e)); // else as above
  }
  if (!work.length && rescueMarkDirs(dir).some((x) => fs.existsSync(path.join(x, RESCUE_BEGUN)))) work.push(RESCUE_UNFINISHED);
  if (!work.length && (await lockedGitFile(dir))) work.push(GIT_REFUSED);
  return work.length ? work.join(', ') : undefined;
}

/**
 * What a clone of a finished worker holds that exists nowhere else (w11545): all that unpushedWorkWhy and localWorkWhy find, so
 * uncommitted changes and untracked files that git does not ignore keep it, and so does a git that fails or runs out of time.
 * Until then w3656 let them go unsaid: on 2026-12-25 it removed a clone on biscuit and ten folders on m3 whose edits nobody can
 * prove were saved. A unit test's own fixture repository holds nobody's work (w9544).
 */
export async function closedWorkWhy(dir: string, timeoutMs = 15_000, depth = 0, gone?: string): Promise<string | undefined> {
  const unpushed = await unpushedWorkWhy(dir, timeoutMs, depth, gone);
  if (unpushed) return unpushed;
  if ((await isTestFixtureRepo(dir)) && (await isTestsOwnClone(dir, askGit(dir, timeoutMs), timeoutMs, gone).catch(() => false))) return undefined;
  const work = await localWorkWhy(dir, timeoutMs, depth, gone);
  // Commits of a branch whose pull request was squash-merged are on no remote by name, but nothing of them is lost (w9684). Only
  // when that is all, and GitHub says it once more: a question that fails keeps the clone.
  if (!work || !/^\d+ commits? on no remote$/.test(work)) return work;
  try {
    const git = askGit(dir, timeoutMs);
    return (await unpushedBranchesMergedOrThrowaway(dir, git, timeoutMs, await remoteProof(dir, git, timeoutMs, gone ?? dir))) ? undefined : work;
  } catch {
    return work;
  }
}

/**
 * w11194: whether a pack, or a file that names commits, in the git folder of `dir`, or a pack it borrows, may not be read by this account.
 * Git calls a commit in such a pack missing, and passes over such a branch, so "nothing unpushed" would only mean "nothing seen".
 * Loose objects are left to git, which says so of each it may not read (objectTypes, NOT_ALLOWED). Asked last, only of a
 * repository that would go.
 */
async function lockedGitFile(dir: string): Promise<boolean> {
  // In use (EBUSY) or a disk fault hides it as well as a right does.
  const shut = (e: unknown) => !/^(?:ENOENT|ENOTDIR)$/.test((e as NodeJS.ErrnoException).code ?? '');
  const stack = isBareRepo(dir) ? [dir] : [...rescueMarkDirs(dir)];
  const seen = new Set<string>();
  while (stack.length) {
    const d = stack.pop()!;
    try {
      const real = await fs.promises.realpath(d);
      if (seen.has(real)) continue;
      seen.add(real);
      for (const n of await fs.promises.readdir(d, { withFileTypes: true })) {
        const p = path.join(d, n.name);
        const linked = n.isSymbolicLink() && (await fs.promises.stat(p).catch((e: unknown) => (shut(e) ? Promise.reject(e) : undefined)));
        if (n.isDirectory() || (linked && linked.isDirectory() && /^(?:objects|pack|info|refs|logs|reftable)$/.test(n.name))) {
          if (path.basename(d) !== 'objects' || !/^[0-9a-f]{2}$/.test(n.name)) stack.push(p);
        } else if (n.isFile() || (linked && linked.isFile())) {
          await fs.promises.open(p, 'r').then((f) => f.close());
          if (n.name !== 'alternates' || path.basename(d) !== 'info') continue;
          for (const l of (await fs.promises.readFile(p, 'utf8')).split(/\r?\n/)) {
            if (l.startsWith('"')) return true; // a quoted path: not read here, so not known
            if (l && !l.startsWith('#')) stack.push(...['pack', 'info'].map((x) => path.join(path.resolve(path.dirname(d), l), x)));
          }
        }
      }
    } catch (e) {
      if (shut(e)) return true;
    }
  }
  return false;
}

const GIT_LATE = 'git did not answer in time';
/** w11039: git gave no answer about the repository, so nothing is known of it: it stays, and the next pass asks again (never cached). */
export const GIT_NOT_RUN = 'git could not be run';
/** w11039: git ran and refused a question about a repository that has commits: what it holds is unknown (never cached either). */
export const GIT_REFUSED = 'git refused to say what it holds';
/** Whether git was ended before it answered (its time limit, or more output than is read), or never ran: not refused. */
const gitWasStopped = (e: unknown): boolean => {
  const x = e as { killed?: boolean; signal?: string | null; code?: unknown };
  return isScanTimeout(e) || !!x.killed || !!x.signal || x.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || gitDidNotRun(e);
};
const stoppedWhy = (e: unknown): string => (gitDidNotRun(e) ? GIT_NOT_RUN : GIT_LATE);

/** What git prints when the computer, not the repository, is why it failed. */
const NO_ROOM = /too many open files|cannot allocate memory|out of memory|resource temporarily unavailable|cannot (?:fork|create thread)|unable to create (?:threaded|thread)|insufficient system resources/i;

/**
 * w11039: whether a failed call says nothing about the repository. A program that could not be started has a string code (EAGAIN,
 * EMFILE, ENOENT) and no exit status; one ended from outside, not at its time limit, has a signal; Windows ends one it could not load with a status git never uses (0xC0000142); a git that ran
 * exits 1, 128 or 129. The fence's scan of the config fails the same ways before git starts (`scanCut`).
 */
function gitDidNotRun(e: unknown): boolean {
  const x = e as { killed?: boolean; signal?: string | null; code?: unknown; stderr?: unknown; scanCut?: boolean; noAnswer?: boolean };
  if (isScanTimeout(e) || x.killed || x.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return false;
  if (x.scanCut || x.noAnswer || x.signal || typeof x.code === 'string') return true;
  return typeof x.code === 'number' && (x.code < 0 || x.code > 129 || NO_ROOM.test(String(x.stderr ?? '')));
}

let gitFault: ((args: string[]) => Error | undefined) | undefined;
/** Tests only (w11039): `f` says of each git call of the clean-up's repository checks whether it fails, and how, without running. */
export function failGitForTests(f?: (args: string[]) => Error | undefined): void {
  gitFault = f;
}
const callGit: typeof gitExecFile = (args, opts, cb) => {
  const e = gitFault?.(args);
  if (e) setImmediate(() => cb(e, '', String((e as { stderr?: unknown }).stderr ?? '')));
  // In English whatever the machine speaks: what git refuses is told by its words (heldBack).
  // w11424: ignore grafts and replace refs when judging saved work.
  else gitExecFile(args, { ...opts, env: { ...(opts.env ?? process.env), ...NO_GIT_REWRITES, LANGUAGE: 'en' } }, cb);
};

const RETRY_MS = 100;
/** Marks exit 1 with nothing on stderr: an answer from a question asked with --quiet, else how Windows shows a process ended from outside. */
const marked = <T>(e: T, args: string[], stderr: string): T => {
  if ((e as { code?: unknown }).code === 1 && !stderr.trim() && !args.includes('--quiet')) Object.assign(e as object, { noAnswer: true });
  return e;
};
/**
 * The git calls about one repository (`at`: its folder, or a `--git-dir`). One that fails is asked once more before it is believed
 * (w11039): on a busy computer a call can fail once, and here a failure can read as "no work". Exit 1 with nothing on stderr is an
 * answer to a --quiet question (no such ref). Once git has said twice that it cannot read the repository, its later calls are not repeated.
 * --no-optional-locks: status must not rewrite .git/index, or the clone looks touched and never ages out.
 */
function askGit(at: string | string[], timeoutMs: number, maxBuffer = 64 * 1024 * 1024): (...a: string[]) => Promise<string> {
  const loc = typeof at === 'string' ? ['-C', at] : at;
  let unreadable = false;
  const once = (a: string[]) =>
    new Promise<string>((resolve, reject) =>
      callGit(['--no-optional-locks', ...loc, ...a], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer }, (e, out, err) =>
        e ? reject(marked(Object.assign(e, { stderr: err }), a, err)) : resolve(String(out).trim()),
      ),
    );
  return async (...a) => {
    try {
      return await once(a);
    } catch (e) {
      const x = e as { code?: unknown; stderr?: string };
      const ran = !gitDidNotRun(e);
      if (ran && (gitWasStopped(e) || unreadable || (x.code === 1 && !x.stderr?.trim()))) throw e;
      await new Promise((r) => setTimeout(r, RETRY_MS));
      try {
        return await once(a);
      } catch (again) {
        // A call that did not run says nothing, whichever of the two it was.
        if (!ran && !gitWasStopped(again)) throw e;
        if (ran && !gitWasStopped(again) && a[0] === 'rev-parse') unreadable = true;
        throw again;
      }
    }
  };
}

/** The commits on no remote and the stashes of a clone itself, not of the ones inside it. */
export async function ownUnpushedWork(dir: string, git: (...a: string[]) => Promise<string>, timeoutMs: number, gone?: string): Promise<string[]> {
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const work: string[] = [];
  // w10991: a git that was stopped at its time limit has not said there is no work.
  let refused: unknown;
  const late = (e: unknown) => {
    if (gitWasStopped(e)) work.push(stoppedWhy(e));
    else refused ??= e;
  };
  let proof: RemoteProof = { not: [], urls: [], hubs: [], ask: [], tips: [] };
  try {
    proof = await remoteProof(dir, git, timeoutMs, gone ?? dir);
  } catch (e) {
    late(e); // else git reads nothing else of it either
  }
  let stashWhy: string | undefined;
  let ownRefs = false;
  try {
    const [gitDir, common] = (await git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir')).split('\n');
    if (gitDir === common) {
      ownRefs = true;
      // `stash list` needs a working tree, which a bare repository lacks; a mirror's refs/stash has no list of them.
      const stashes = isBareRepo(dir) ? await git('for-each-ref', '--format=%(refname)', 'refs/stash') : await git('stash', 'list');
      if (stashes) stashWhy = n(stashes.split('\n').length, 'stash', 'stashes');
    }
  } catch (e) {
    late(e);
  }
  try {
    let ahead = Number(await git('rev-list', '--count', 'HEAD', '--not', ...proof.not));
    if (ahead > 0) ahead = await aheadOfRemotesNow(dir, ahead, git, timeoutMs, proof);
    if (ahead > 0 && !stashWhy && (await unpushedBranchesMergedOrThrowaway(dir, git, timeoutMs, proof))) ahead = 0;
    if (ahead > 0) work.push(n(ahead, 'commit', 'commits') + ' on no remote');
  } catch (e) {
    if (!(await unborn(dir, git))) late(e);
  }
  if (stashWhy) work.push(stashWhy);
  // One by one: a worktree's commit git cannot follow must not hide a branch's work (review of w11008).
  for (const look of ownRefs ? [otherRefWork, worktreeWork] : []) {
    try {
      const other = await look(dir, git, timeoutMs, proof);
      if (other) work.push(other);
    } catch (e) {
      late(e);
    }
  }
  // Not cached: some of it rests on a call that did not run.
  if (work.length && proof.cut) work.push(GIT_NOT_RUN);
  if (!work.length && refused && (await heldBack(dir, git, refused, timeoutMs, undefined, proof))) work.push(GIT_REFUSED);
  return [...new Set(work)];
}

/** Whether HEAD names a branch with no commit yet: then git's refusal to count from it says nothing is there. */
async function unborn(dir: string, git: (...a: string[]) => Promise<string>): Promise<boolean> {
  try {
    const ref = await git('symbolic-ref', '--quiet', 'HEAD');
    const common = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
    if (!ref || fs.existsSync(path.join(common, ref))) return false;
    return !(await git('for-each-ref', '--format=%(objectname)', ref));
  } catch {
    return false;
  }
}

/** A refusal about who may read what (rights, another account's folder, the fence, a config line), not about what is in it. */
const NOT_ALLOWED = /permission denied|access is denied|operation not permitted|dubious ownership|FF Factory|bad (?:boolean |numeric )?config|unable to access|invalid argument/i;

/**
 * w11039: whether a repository git refused a question about still holds commits, so that the refusal is no "nothing there": one
 * broken ref, a folder of another account, a config the fence refuses. `git` answers for `dir`, or for a git folder `gitDir`.
 * One without objects, or whose HEAD, branches, tags and last reflog entry name no commit that is there, is the unreadable
 * leftover that goes (w3656); so is one whose HEAD is lost or zeroed.
 */
async function heldBack(dir: string, git: (...a: string[]) => Promise<string>, refused: unknown, timeoutMs: number, gitDir?: string, proof?: RemoteProof): Promise<boolean> {
  if (await noObjects(gitDir ?? dir)) return false;
  if (NOT_ALLOWED.test(String((refused as { stderr?: unknown }).stderr ?? ''))) return true;
  try {
    const all = (await git('for-each-ref', '--format=%(refname) %(objectname)')).split(/\r?\n/).filter(Boolean);
    // What a network remote was seen to hold is there. Any other tracking ref may be the last that names a commit (w11050).
    const told = (await remoteRows(gitDir ?? dir, git).catch(() => [])).some((r) => r.network);
    let refs = all.filter((l) => !told || !l.startsWith('refs/remotes/'));
    // Nor is one that a folder remote holds now.
    if (proof && refs.some((l) => l.startsWith('refs/remotes/'))) {
      const has = new Set((await remoteTipsNow(dir, proof, timeoutMs, { localOnly: true, ...(gitDir ? { gitDir } : {}) })).have);
      refs = refs.filter((l) => !l.startsWith('refs/remotes/') || !has.has(l.split(' ')[1]!));
    }
    const head = await git('rev-parse', '--verify', '--quiet', 'HEAD').catch(() => '');
    const names = [...new Set([...refs.map((l) => l.split(' ')[1]!), head, lastHead(gitDir ?? gitFolder(dir))].filter(Boolean))];
    return !!names.length && / (?:commit|tag)$/m.test(await objectTypes(dir, timeoutMs, gitDir)(`${names.join('\n')}\n`));
  } catch (e) {
    return gitWasStopped(e) || NOT_ALLOWED.test(String((e as { stderr?: unknown }).stderr ?? '')) || looksWhole(gitDir ?? gitFolder(dir));
  }
}

const gitFolder = (dir: string) => (isBareRepo(dir) ? dir : path.join(dir, '.git'));

/** The commit HEAD was last moved to, by its reflog: the only name left of a commit whose branch file a crash emptied. */
function lastHead(gitDir: string): string {
  try {
    return /^[0-9a-f]+ ([0-9a-f]{40,64}) .*$/.exec(fs.readFileSync(path.join(gitDir, 'logs', 'HEAD'), 'utf8').trimEnd().split('\n').at(-1)!)?.[1] ?? '';
  } catch {
    return '';
  }
}

/** Whether a folder git calls "not a git repository" has a proper HEAD and refs, or ones we may not read: then git was kept from it. */
function looksWhole(gitDir: string): boolean {
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    fs.readdirSync(path.join(gitDir, 'refs'));
    return /^(?:ref: refs\/|[0-9a-f]{40,64}$)/.test(head);
  } catch (e) {
    return !['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
  }
}

/** How many entries clonesInside reads in one clone: a Unity Library or a cargo target is some 100,000. */
const INNER_ENTRIES = 1_000_000;

/**
 * w10991: the clones and bare repositories in the folders of `dir`, at any depth: in ignored folders (`target/`, `Library/`,
 * `node_modules/`), where a real clone was deleted with a clone that was pushed whole, and in folders git tracks, whose inner
 * `.git` no git listing shows. `skip`: the submodules, judged by themselves. A clone found is not searched further. Links are
 * not followed. `unread`: why the search did not see all, which keeps the clone.
 */
export async function clonesInside(dir: string, skip: string[] = [], entries = INNER_ENTRIES): Promise<{ repos: { repo: string; bare: boolean }[]; unread?: string }> {
  const repos: { repo: string; bare: boolean }[] = [];
  const limit = entries;
  let unread: string | undefined;
  const todo = [dir];
  while (todo.length) {
    const d = todo.pop()!;
    let names: fs.Dirent[];
    try {
      names = await fs.promises.readdir(d, { withFileTypes: true });
    } catch (e) {
      if (d === dir && (e as NodeJS.ErrnoException).code === 'ENOENT') break; // it went meanwhile
      // ENOENT too: a name Node cannot pass back to the system.
      unread ??= `${path.relative(dir, d).replace(/\\/g, '/') || '.'}: ${(e as NodeJS.ErrnoException).code ?? 'unreadable'}`;
      continue;
    }
    const has = (n: string) => names.some((e) => e.name === n);
    if (d !== dir) {
      const bare = !has('.git');
      if (!bare && skip.some((s) => samePath(s, d))) continue;
      if (!bare || looksBare(has)) {
        repos.push({ repo: d, bare });
        continue;
      }
    }
    if ((entries -= names.length) < 0) return { repos, unread: `it holds more than ${limit.toLocaleString('en-US')} files and folders` };
    for (const e of names) if (e.isDirectory() && e.name !== '.git') todo.push(path.join(d, e.name));
  }
  return { repos, unread };
}

const samePath = (a: string, b: string) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

/** What git itself puts in a repository's folder; anything else in a bare one may be somebody's work. */
const GIT_OWN = /^(HEAD|config|config\.worktree|description|hooks|info|objects|refs|packed-refs|branches|logs|index|shallow|[A-Z_]+_HEAD|gc\.(log|pid)|(HEAD|config|index|packed-refs|shallow)\.lock)$/;

/**
 * w10337: a repository without an object, and nothing of anybody's beside its git files: what a delete cut short leaves. Files
 * beside them may be somebody's work, and the git folders of submodules (`modules`) hold commits of their own.
 */
export async function emptyRepo(repo: string): Promise<boolean> {
  const names = await fs.promises.readdir(repo).catch(() => undefined);
  if (!names) return false;
  if (isBareRepo(repo)) return names.every((n) => GIT_OWN.test(n)) && noObjects(repo);
  return names.every((n) => n === '.git') && !fs.existsSync(path.join(repo, '.git', 'modules')) && noObjects(repo);
}

/** Whether `repo` holds no object, so no commit: an empty `.git` file, or a repository a test on Windows left half deleted. Stops at the first object. */
async function noObjects(repo: string): Promise<boolean> {
  try {
    const dotGit = isBareRepo(repo) ? repo : path.join(repo, '.git');
    const st = await fs.promises.lstat(dotGit);
    if (st.isFile()) return st.size === 0;
    if (!st.isDirectory()) return false;
    const objects = path.join(dotGit, 'objects');
    try {
      await fs.promises.stat(objects);
    } catch (e) {
      return ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? ''); // one we may not look into is not none
    }
    const todo = [objects];
    while (todo.length) {
      const d = todo.pop()!;
      for await (const e of await fs.promises.opendir(d)) {
        if (!e.isDirectory()) return false;
        todo.push(path.join(d, e.name));
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether `repo` is a worktree or submodule whose git folder is gone: it holds no commit. */
function linkedToNothing(repo: string): boolean {
  try {
    const dotGit = path.join(repo, '.git');
    if (!fs.statSync(dotGit).isFile()) return false;
    const to = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1];
    return !!to && !fs.existsSync(path.resolve(repo, to));
  } catch {
    return false;
  }
}

/** Whether the repository `dir` keeps git folders of submodules (`modules`), its own or a worktree's. Unknown counts as yes. */
async function hasModules(dir: string, git: (...a: string[]) => Promise<string>): Promise<boolean> {
  try {
    const at = [...new Set((await git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir')).trim().split('\n'))];
    const list = async (p: string) =>
      fs.promises.readdir(p).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return [];
        throw e;
      });
    const common = at.at(-1)!;
    for (const w of await list(path.join(common, 'worktrees'))) at.push(path.join(common, 'worktrees', w));
    for (const d of at) if ((await list(path.join(d, 'modules'))).length) return true;
    return false;
  } catch {
    return true;
  }
}

/** How deep submoduleWorkWhy follows submodules of submodules. */
const SUBMODULE_DEPTH = 4;

/**
 * The work a clone's submodules hold, one entry per submodule with any (w6630). The fence runs every scanned git call with
 * SUBMODULE_GIT_CONFIG (safeGit.ts), so the superproject's `status` no longer shows a submodule's uncommitted or untracked
 * changes, and its `rev-list --not --remotes` and `stash list` never showed a submodule's commits or stashes (w6648). So each
 * submodule is checked as its own repository, through the fence, which then scans that submodule's own config:
 * - each populated gitlink in the index (`ls-files -s`, mode 160000) with `which` (localWorkWhy or unpushedWorkWhy), whose
 *   own submodules are checked in turn;
 * - each git folder under the common git folder's `modules`, this checkout's own git folder's, and (from a main clone) each
 *   linked worktree's, that no populated gitlink uses (a deinit'ed submodule keeps its commits and stashes there, with no
 *   working tree), for commits on no remote and stashes;
 * - each other clone or bare repository in any of its folders (w10991). One that git cannot read, a git stopped at its time
 *   limit and a search that could not finish count as work for both.
 * Found without `git submodule`, which the fence refuses. A part that cannot be read counts as work for localWorkWhy and as
 * none for unpushedWorkWhy (`untracked`), as each counts its own clone; it never hides what the other parts found. For
 * localWorkWhy that takes in (w6691) a git folder whose HEAD git cannot count. A folder under `modules` that cannot be listed or lies
 * more than 8 folders down, and submodules more than SUBMODULE_DEPTH levels down, count for both (w11008).
 */
async function submoduleWorkWhy(dir: string, which: (d: string, timeoutMs: number, depth: number, gone?: string) => Promise<string | undefined>, timeoutMs: number, depth: number, untracked: boolean, gone?: string): Promise<string[]> {
  const root = gone ?? dir;
  const run = (loc: string[], ...a: string[]) => askGit(loc, timeoutMs, 256 * 1024 * 1024)(...a);
  if (depth >= SUBMODULE_DEPTH) {
    // Not followed further: what a repository this deep holds is unknown, which counts as work, for unpushedWorkWhy too (w11008).
    const bare = isBareRepo(dir);
    const links = (bare ? '' : await run(['-C', dir], 'ls-files', '-s', '-z').catch(() => '160000 ')).split('\0').filter((e) => e.startsWith('160000 ')).map((e) => path.join(dir, e.slice(e.indexOf('\t') + 1)));
    const inner = await clonesInside(dir, links);
    if (inner.repos.length || inner.unread) return [`clones more than ${SUBMODULE_DEPTH} levels down were not checked`];
    // A submodule never checked out holds nothing: no `.git` of its own, and no git folder under `modules`.
    const holds = links.some((l) => !untracked || l === dir || fs.existsSync(path.join(l, '.git'))) || (await hasModules(dir, (...a) => run(['-C', dir], ...a)));
    return holds ? [`its submodules more than ${SUBMODULE_DEPTH} levels down were not checked`] : [];
  }
  const same = samePath;
  const work: string[] = [];
  const part = async (what: string, f: () => Promise<void>, gd?: string) => {
    try {
      await f();
    } catch (e) {
      if (gitWasStopped(e)) work.push(`${what}: ${stoppedWhy(e)}`);
      else if (!untracked) work.push(`${what}: its git state could not be read (${String((e as Error).message ?? e).split('\n')[0]!.slice(0, 120)})`);
      else if (gd ? await heldBack(dir, askGit(['--git-dir', gd], timeoutMs), e, timeoutMs, gd) : NOT_ALLOWED.test(String((e as { stderr?: unknown }).stderr ?? '')) && !(await noObjects(dir))) work.push(`${what}: ${GIT_REFUSED}`);
    }
  };
  const used: string[] = [];
  const subs: string[] = [];
  let common = '';
  let gitDir = '';
  await part('its git folder', async () => {
    [gitDir = '', common = ''] = (await run(['-C', dir], 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir')).trim().split('\n');
  });
  /** Why a repository inside this one cannot be judged: git passes over a broken `.git` and answers for the clone around it. */
  const unreadInside = async (repo: string): Promise<string | undefined> => {
    if (untracked && (await noObjects(repo))) return undefined;
    const own = await run(['-C', repo], 'rev-parse', '--path-format=absolute', '--git-dir').then((o) => o.trim(), () => '');
    return !own || same(own, gitDir) ? 'its git state could not be read' : undefined;
  };
  const absent = (e: NodeJS.ErrnoException): undefined => {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
  };
  await part('its submodules', async () => {
    for (const e of (await run(['-C', dir], 'ls-files', '-s', '-z')).split('\0')) {
      if (!e.startsWith('160000 ')) continue;
      const sub = path.join(dir, e.slice(e.indexOf('\t') + 1));
      const dotGit = path.join(sub, '.git');
      const st = await fs.promises.stat(dotGit).catch(absent);
      if (!st) continue;
      subs.push(sub);
      used.push(st.isFile() ? path.resolve(sub, /^gitdir:\s*(.+?)\s*$/m.exec(await fs.promises.readFile(dotGit, 'utf8'))?.[1] ?? '.git') : dotGit);
      const why = (await unreadInside(sub)) ?? (await which(sub, timeoutMs, depth + 1, root));
      if (why) work.push(`submodule ${path.relative(dir, sub).replace(/\\/g, '/')}: ${why}`);
    }
  });
  const gitDirs: string[] = [];
  const unread: string[] = [];
  const there = (p: string) => fs.promises.access(p).then(() => true, () => false);
  const findGitDirs = async (d: string, level: number): Promise<void> => {
    if (level > 8) {
      unread.push(`${path.relative(dir, d).replace(/\\/g, '/')} (more than 8 folders down)`);
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unread.push(`${path.relative(dir, d).replace(/\\/g, '/')} (${(e as NodeJS.ErrnoException).code ?? 'unreadable'})`);
      return;
    }
    for (const x of entries) {
      if (!x.isDirectory()) continue;
      const p = path.join(d, x.name);
      if ((await there(path.join(p, 'HEAD'))) && (await there(path.join(p, 'objects')))) {
        // A populated submodule's own submodules are checked through it (`which` above).
        if (!used.some((u) => same(u, p))) {
          gitDirs.push(p);
          await findGitDirs(path.join(p, 'modules'), level + 1);
        }
      } else await findGitDirs(p, level + 1);
    }
  };
  // A linked worktree keeps the submodules it checked out in its own git folder (`<common>/worktrees/<name>/modules`), which
  // goes with the main clone (w6691: a deinit'ed submodule's commits there were missed).
  const roots = new Set<string>();
  if (common) roots.add(path.join(common, 'modules'));
  if (gitDir) roots.add(path.join(gitDir, 'modules'));
  if (common && gitDir && same(common, gitDir)) {
    let wts: string[] = [];
    try {
      wts = await fs.promises.readdir(path.join(common, 'worktrees'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unread.push(`its worktrees' git folders (${(e as NodeJS.ErrnoException).code ?? 'unreadable'})`);
    }
    for (const w of wts) roots.add(path.join(common, 'worktrees', w, 'modules'));
  }
  for (const r of roots) await findGitDirs(r, 0);
  if (unread.length) work.push(`submodule git folders could not be read: ${unread.join(', ')}`);
  for (const gd of gitDirs) {
    const name = `submodule git folder ${path.relative(dir, gd).replace(/\\/g, '/')}`;
    await part(name, async () => {
      const n: string[] = [];
      const proof = await remoteProof(dir, askGit(['--git-dir', gd], timeoutMs), timeoutMs, root, gd);
      const count = async (...revs: string[]) => Number((await run(['--git-dir', gd], 'rev-list', '--count', ...revs, '--not', ...proof.not)).trim());
      // What the remotes that are folders hold now (w11050); a network remote's tracking refs are in proof.not.
      const now = async (revs: string[], all = false) => {
        const { have } = await remoteTipsNow(dir, proof, timeoutMs, { gitDir: gd, localOnly: !all, allRefs: all });
        return Number(await gitWithInput(dir, ['--git-dir', gd, 'rev-list', '--count', ...revs, '--not', ...proof.not, '--stdin'], have.map((h) => `^${h}\n`).join(''), timeoutMs));
      };
      const folders = proof.ask.some((u) => localRemotePath(u, gd));
      const first = await count('HEAD', '--branches').then((k) => (k && folders ? now(['HEAD', '--branches']) : k)).catch((e) => {
        // A git folder whose HEAD has no commit yet fails here; unpushedWorkWhy counts its branches, localWorkWhy calls it unknown.
        if (untracked && !gitWasStopped(e)) return count('--branches').then((k) => (k && folders ? now(['--branches']) : k)).catch((e2: unknown) => {
            if (gitWasStopped(e2)) throw e2;
            return 0;
          });
        throw e;
      });
      const rest = ['--single-worktree', '--exclude=refs/stash', '--all'];
      const known = async (): Promise<boolean> => {
        const refs = (await run(['--git-dir', gd], 'for-each-ref', '--format=%(refname) %(objectname) %(*objectname)')).split(/\r?\n/).filter((l) => l && !l.startsWith('refs/stash '));
        const { have } = await remoteTipsNow(dir, proof, timeoutMs, { gitDir: gd, allRefs: true });
        const lacking = new Set((await gitWithInput(dir, ['--git-dir', gd, 'rev-list', ...rest, '--not', ...proof.not, '--stdin'], have.map((h) => `^${h}\n`).join(''), timeoutMs)).split('\n'));
        for (const l of refs) {
          const [, own, peeled] = l.trim().split(' ');
          if (lacking.has(peeled || own!) && !(await tipVerified(gd, proof.urls, proof.hubs, undefined, peeled || own!, timeoutMs))) return false;
        }
        return true;
      };
      const more = first || !(await count(...rest)) ? 0 : await now(rest, true);
      // Asked by name too, as a clone's own refs are: a host that did not answer is no proof that it lacks them.
      const ahead = first || (more && !(await known()) ? more : 0);
      if (ahead > 0) n.push(`${ahead} ${ahead === 1 ? 'commit' : 'commits'} on no remote`);
      const trees = await worktreeHeads(gd, objectTypes(dir, timeoutMs, gd));
      if (trees.unread) n.push(trees.unread);
      for (const t of trees.heads) {
        let cut = '';
        const k = await count(t.sha).then((c) => (c && folders ? now([t.sha]) : c)).catch((e: unknown) => ((cut = gitDidNotRun(e) ? ` (${GIT_NOT_RUN})` : ''), undefined));
        if (k !== 0) n.push(k === undefined ? `the commits of worktree ${t.name} could not be read${cut}` : `${k} commit${k === 1 ? '' : 's'} of worktree ${t.name} on no remote`);
      }
      // `stash list` would look for the submodule's working tree (core.worktree), which a deinit'ed one lacks; log does not.
      const stash = (await run(['--git-dir', gd], 'for-each-ref', '--format=%(refname)', 'refs/stash')).trim();
      const stashes = stash ? (await run(['--git-dir', gd], 'log', '-g', '--format=%H', 'refs/stash')).trim().split('\n').length : 0;
      if (stashes) n.push(`${stashes} ${stashes === 1 ? 'stash' : 'stashes'}`);
      // w11424: a local replace ref in a submodule git folder (including deinit'ed ones under .git/modules) is work only this clone has.
      const replaces = (await run(['--git-dir', gd], 'for-each-ref', '--format=%(refname)', 'refs/replace')).split(/\r?\n/).filter(Boolean);
      if (replaces.length) n.push(`${replaces.length} replace ref${replaces.length === 1 ? '' : 's'} (${replaces[0]}) on no remote`);
      const half = await unfinishedWhy(gd, ...(await worktreeGitDirs(gd)));
      if (half) n.push(half);
      if (n.length && proof.cut) n.push(GIT_NOT_RUN);
      if (n.length) work.push(`${name}: ${n.join(', ')}`);
    }, gd);
  }
  await part('the clones inside it', async () => {
    const inner = await clonesInside(dir, subs);
    for (const { repo, bare } of inner.repos) {
      const name = `clone ${path.relative(dir, repo).replace(/\\/g, '/')}`;
      if (!bare && linkedToNothing(repo) && untracked) continue;
      // A bare repository has no files to be uncommitted.
      const why = (await unreadInside(repo)) ?? (await (bare ? unpushedWorkWhy : which)(repo, timeoutMs, depth + 1, root));
      if (why) work.push(`${name}: ${why}`);
    }
    if (inner.unread) work.push(`not every folder in it could be searched for clones (${inner.unread})`);
  });
  return work;
}

/**
 * How many of `git status --porcelain`'s lines are real changes (w3330). Status flags a tracked file whose size differs
 * from the index's without reading it, and an index can record another size than the file holds: a Git LFS checkout whose
 * files were linked in after the index was written (its pointers' 132 bytes against the real file), or a file rewritten
 * with CRLF endings. Two temp clones on LothDesktop showed 2,889 and 4,965 "uncommitted changes" that way, 14 and 18 GB
 * kept for good, while `git diff` found one real change in each (measured, 2026-11-07). So a tracked line counts only when
 * `git diff HEAD` compares its content (through the clean filters) and finds it changed, with CR-only line ends ignored;
 * untracked files always count. Unknown counts as every line, as before. `--name-only` ignores --ignore-cr-at-eol (it lists
 * a CRLF-only file, measured with git 2.50); `--numstat` leaves such a file out, and shows 0/0 for an empty file added or
 * deleted, which `--summary` names.
 */
async function realChanges(dir: string, lines: string[], timeoutMs: number): Promise<number> {
  const untracked = lines.filter((l) => l.startsWith('??')).length;
  if (untracked === lines.length) return untracked;
  try {
    // w11545: `diff` rewrites the index whatever --no-optional-locks says, and the clone then read as "changed recently": kept, but not listed.
    const out = await new Promise<string>((resolve, reject) =>
      callGit(['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false', '-C', dir, 'diff', 'HEAD', '--no-renames', '--ignore-cr-at-eol', '--numstat', '--summary'], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (e, o) => (e ? reject(e) : resolve(String(o)))),
    );
    const changed = new Set<string>();
    for (const l of out.split('\n')) {
      const num = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(l);
      if (num) {
        if (num[1] !== '0' || num[2] !== '0') changed.add(num[3]!);
        continue;
      }
      const sum = /^ (?:(?:create|delete) mode \d+|mode change \d+ => \d+) (.*)$/.exec(l);
      if (sum) changed.add(sum[1]!);
    }
    return untracked + changed.size;
  } catch {
    return lines.length;
  }
}

/**
 * Runs git in `dir` with `input` on stdin (rev lists too long for a command line), off the event loop (w9564). It fetches
 * nothing: a partial clone asked about 2,773 remote tips fetched each one it lacked, past any timeout (w10337).
 */
const failedHow = (e: unknown) => {
  const { code, killed, signal, scanCut } = e as { code?: unknown; killed?: boolean; signal?: string | null; scanCut?: boolean };
  return { code, killed, signal, scanCut };
};
/** `heed`: a git that ends well but says it may not read something fails: `cat-file --batch-check` calls such an object "missing" (w11194). */
function gitWithInput(dir: string, args: string[], input: string, timeoutMs: number, heed = false): Promise<string> {
  const once = () => new Promise<string>((resolve, reject) =>
    callGit(
      ['--no-optional-locks', '-C', dir, ...args],
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }, input },
      (e, out, err) => (!e && heed && err.split('\n').some((l) => !l.startsWith('warning:') && NOT_ALLOWED.test(l)) ? reject(Object.assign(new Error(err.trim()), { stderr: err })) : e ? reject(marked(Object.assign(new Error(err.trim() || e.message || `git ${args[0]} failed`), { ...failedHow(e), stderr: err }), args, err)) : resolve(String(out).trim())),
    ),
  );
  // Asked once more like askGit's, but for a remote on the network: its refusal costs a wait, and reads as no proof.
  return once().catch(async (e: unknown) => {
    if (!gitDidNotRun(e) && (gitWasStopped(e) || args.includes('ls-remote'))) throw e;
    await new Promise((r) => setTimeout(r, RETRY_MS));
    return once();
  });
}

/** w9564: how long a cached "has work" verdict for an unchanged repo stands before re-checking remotes. */
export const REPO_VERDICT_TTL_MS = 6 * 3_600_000;

/**
 * w10985: names the rules a kept verdict was judged by, this file's own text, read once when the daemon starts (an update writes
 * the file under the old process). With a fixed mark a folder the new rules let go stayed for up to 6 h more, under a reason the
 * new rules no longer give.
 */
export const JUDGED_BY = (() => {
  try {
    return createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12);
  } catch {
    return `start-${process.pid}-${Date.now()}`; // unknown rules: nothing an earlier start remembered counts
  }
})();
/** w11194: the same for the files that remove a folder: a leftover that failed under other ones is tried again at once. */
const REMOVED_BY = (() => {
  try {
    const h = createHash('sha256').update(JUDGED_BY);
    for (const f of ['./renameAway.ts', '../machine/shutFolders.ts', '../machine/winShutFolder.cs']) h.update(fs.readFileSync(new URL(f, import.meta.url)));
    return h.digest('hex').slice(0, 12);
  } catch {
    return `start-${process.pid}-${Date.now()}`;
  }
})();
/** w9564: how long a `.ffclean-*` leftover that failed with ENOTEMPTY is skipped while unchanged. */
export const FAILED_LEFTOVER_TTL_MS = 24 * 3_600_000;

/**
 * w9564: a fast filesystem stamp for a git repo (HEAD + ref target + key .git and dir mtimes), with zero git spawns.
 * Returns undefined if `dir` does not look like a git repo/worktree.
 */
export async function repoStamp(dir: string): Promise<string | undefined> {
  const dotGit = isBareRepo(dir) ? dir : path.join(dir, '.git');
  const dotSt = await fs.promises.lstat(dotGit).catch(() => undefined);
  if (!dotSt) return undefined;
  let gitDir = dotGit;
  if (dotSt.isFile()) {
    const raw = await fs.promises.readFile(dotGit, 'utf8').catch(() => '');
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(raw);
    if (!m) return undefined;
    gitDir = path.resolve(dir, m[1]!);
  } else if (!dotSt.isDirectory()) return undefined;
  const headPath = path.join(gitDir, 'HEAD');
  const head = (await fs.promises.readFile(headPath, 'utf8').catch(() => '')).trim();
  if (!head) return undefined;
  let refPath = '';
  let refVal = '';
  if (head.startsWith('ref:')) {
    const rel = head.slice(4).trim();
    refPath = path.join(gitDir, rel);
    refVal = (await fs.promises.readFile(refPath, 'utf8').catch(() => '')).trim();
  }
  const mtime = async (p: string) => {
    if (!p) return '0';
    const st = await fs.promises.lstat(p).catch(() => undefined);
    return st ? String(Math.trunc(st.mtimeMs)) : '0';
  };
  const mtimes = await Promise.all([
    mtime(dir),
    mtime(gitDir),
    mtime(headPath),
    mtime(refPath),
    mtime(path.join(gitDir, 'packed-refs')),
    mtime(path.join(gitDir, 'index')),
    mtime(path.join(gitDir, 'refs', 'stash')),
    mtime(path.join(gitDir, 'logs', 'refs', 'stash')),
    mtime(path.join(gitDir, 'modules')),
  ]);
  return `${head}|${refVal}|${mtimes.join(',')}`;
}

let keeps = 0;
/** Writes `file` whole beside it and puts it in place; false when it could not. */
async function keepWhole(file: string, text: string): Promise<boolean> {
  const tmp = `${file}.tmp-${process.pid}-${++keeps}`; // two passes may keep one file at once
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(tmp, text);
    await fs.promises.rename(tmp, file);
    return true;
  } catch {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    return false;
  }
}

/**
 * w9564: remembers "has work" verdicts for unchanged repos across clean-up passes so ~150 static tmp repos are not
 * re-checked with git on every pass. Only non-undefined (kept) verdicts are cached, so a repo that gains work is never
 * deleted by a stale entry, and a TTL ensures commits pushed remotely are still noticed.
 */
export class RepoVerdictCache {
  private entries = new Map<string, { stamp: string; why: string; at: number }>();
  private loaded = false;
  private dirty = false;
  private dirtyCount = 0;
  private readonly file?: string;
  private readonly ttlMs: number;
  private readonly judgedBy: string;

  constructor(file?: string, ttlMs = REPO_VERDICT_TTL_MS, judgedBy = JUDGED_BY) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.judgedBy = judgedBy;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, { stamp?: unknown; why?: unknown; at?: unknown }>;
      if (!raw || typeof raw !== 'object') return;
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v.stamp === 'string' && typeof v.why === 'string' && typeof v.at === 'number') {
          this.entries.set(k, { stamp: v.stamp, why: v.why, at: v.at });
        }
      }
    } catch {
      // missing or unreadable: start fresh
    }
  }

  /**
   * `repos` with those last found to hold work first: a folder one of them keeps is then answered by it, and its other
   * repositories, hundreds in a test run's folder at some 25 git calls each, are not judged again on every pass (w11008).
   */
  keptFirst<T extends { repo: string }>(kind: 'local' | 'unpushed', repos: T[]): T[] {
    this.load();
    const kept = (r: T) => this.entries.has(`${kind}:${norm(r.repo)}`);
    return [...repos.filter(kept), ...repos.filter((r) => !kept(r))];
  }

  async check(kind: 'local' | 'unpushed', dir: string, compute: () => Promise<string | undefined>, now = Date.now()): Promise<string | undefined> {
    this.load();
    const rawStamp = await repoStamp(dir);
    // Judged again when an update changes the rules, not only when the repository changes (w9684, w10985).
    const stamp = rawStamp ? `${this.judgedBy}:${rawStamp}` : undefined;
    const key = `${kind}:${norm(dir)}`;
    if (stamp) {
      const hit = this.entries.get(key);
      if (hit && hit.stamp === stamp && now >= hit.at && now - hit.at < this.ttlMs) return hit.why;
    }
    const why = await compute();
    if (why !== undefined && stamp && !why.includes(GIT_NOT_RUN) && !why.includes(GIT_REFUSED)) {
      this.entries.set(key, { stamp, why, at: now });
      this.dirty = true;
      this.dirtyCount++;
    } else if (this.entries.delete(key)) {
      this.dirty = true;
      this.dirtyCount++;
    }
    if (this.dirtyCount >= 50) await this.save(now);
    return why;
  }

  /** Off the event loop (w11778). Never fails a pass. */
  async save(now = Date.now()): Promise<void> {
    if (!this.file || !this.dirty) return;
    for (const [k, v] of this.entries) if (now - v.at >= this.ttlMs) this.entries.delete(k);
    const text = JSON.stringify(Object.fromEntries(this.entries));
    this.dirty = false;
    this.dirtyCount = 0;
    if (!(await keepWhole(this.file, text))) this.dirty = true;
  }

  get size(): number {
    this.load();
    return this.entries.size;
  }
}

/**
 * w9564: skips `.ffclean-*` leftover folders that failed removal with ENOTEMPTY, EPERM or EACCES while their mtime is unchanged (up to
 * FAILED_LEFTOVER_TTL_MS), so a pass does not burn minutes retrying hundreds of stuck leftovers every hour.
 */
export class FailedLeftoverCache {
  private entries = new Map<string, { mtimeMs: number; at: number; refused?: boolean }>();
  private loaded = false;
  private dirty = false;
  private readonly file?: string;
  private readonly ttlMs: number;
  private readonly rules: string;

  /** `rules`: the code the removals failed under. Other code tries them all again: it may be the fix (w11194). */
  constructor(file?: string, ttlMs = FAILED_LEFTOVER_TTL_MS, rules = REMOVED_BY) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.rules = rules;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, { mtimeMs?: unknown; at?: unknown; refused?: unknown; rules?: unknown }>;
      if (!raw || typeof raw !== 'object') return;
      for (const [k, v] of Object.entries(raw)) {
        if (v && v.rules === this.rules && typeof v.mtimeMs === 'number' && typeof v.at === 'number') this.entries.set(k, { mtimeMs: v.mtimeMs, at: v.at, ...(v.refused === true ? { refused: true } : {}) });
      }
    } catch {
      // missing or unreadable: start fresh
    }
  }

  /** When a leftover that shouldSkip passes over is tried again. */
  retryAt(p: string): number {
    return (this.entries.get(norm(p))?.at ?? 0) + this.ttlMs;
  }

  /** `short`: disk space is short, so one that may only have been in use is tried again (w11194). */
  async shouldSkip(p: string, now = Date.now(), short = false): Promise<boolean> {
    this.load();
    const key = norm(p);
    const hit = this.entries.get(key);
    if (!hit || (short && hit.refused)) return false;
    if (now < hit.at || now - hit.at >= this.ttlMs) {
      this.entries.delete(key);
      this.dirty = true;
      return false;
    }
    const st = await fs.promises.lstat(p).catch(() => undefined);
    if (!st) {
      this.entries.delete(key);
      this.dirty = true;
      return false;
    }
    return Math.trunc(st.mtimeMs) === hit.mtimeMs;
  }

  async noteFailure(p: string, code: string | undefined, now = Date.now()): Promise<void> {
    // w11194: a folder this account may read and not delete in answers EPERM or EACCES on every pass.
    if (!/^(?:ENOTEMPTY|EPERM|EACCES)$/.test(code ?? '')) return;
    this.load();
    const st = await fs.promises.lstat(p).catch(() => undefined);
    if (!st) return;
    this.entries.set(norm(p), { mtimeMs: Math.trunc(st.mtimeMs), at: now, ...(code === 'ENOTEMPTY' ? {} : { refused: true }) });
    this.dirty = true;
  }

  /** Off the event loop (w11778). Never fails a pass. */
  async save(now = Date.now()): Promise<void> {
    if (!this.file || !this.dirty) return;
    for (const [k, v] of this.entries) if (now - v.at >= this.ttlMs) this.entries.delete(k);
    const text = JSON.stringify(Object.fromEntries([...this.entries].map(([k, v]) => [k, { ...v, rules: this.rules }])));
    this.dirty = false;
    if (!(await keepWhole(this.file, text))) this.dirty = true;
  }

  get size(): number {
    this.load();
    return this.entries.size;
  }
}

/** A remote URL as a local folder, or undefined for a network URL (https, ssh, git@host:path). */
export function localRemotePath(url: string, base: string): string | undefined {
  // This computer by its own name is a folder too (w11022), but a server may also listen there, for which the path means another
  // place: only a path that is there counts, or was (its parent folder stands). `file://server/share` is a folder only on Windows.
  const own = /^(?:(file|ssh|git\+ssh):\/\/(?:[^@/]*@)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?=\/)|(?:[^@/:]*@)?(?:localhost|127\.0\.0\.1|\[::1\]):(?=\/|[a-z]:))/i.exec(url);
  if (/^file:\/\//i.test(url) || own) {
    let p = own ? url.slice(own[0].length) : url.replace(/^file:\/\//i, '');
    try {
      p = decodeURIComponent(p);
    } catch {
      // a bare % in it: taken as written
    }
    if (/^\/?[a-z]:[\\/]/i.test(p)) p = p.replace(/^\//, '');
    else if (!p.startsWith('/')) p = process.platform === 'win32' ? `\\\\${p.replace(/\//g, '\\')}` : `/${p}`;
    p = asGitFinds(p);
    return !own || own[1]?.toLowerCase() === 'file' || fs.existsSync(p) || (path.dirname(path.dirname(p)) !== path.dirname(p) && fs.existsSync(path.dirname(p))) ? p : undefined;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return undefined;
  if (!/^[a-z]:[\\/]/i.test(url) && /^[^/\\]+:/.test(url)) return undefined; // scp-like git@host:path
  return asGitFinds(path.resolve(base, url));
}

/** The folder git opens for a path: `b` finds `b.git`, also beside a plain folder `b`. */
function asGitFinds(p: string): string {
  return !isRepoAt(p) && fs.existsSync(`${p}.git`) && !isFile(p) ? `${p}.git` : p;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readIf(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** w11022: whether a local remote is there to hold anything: a bundle, or a repository with a HEAD and objects that can be read. */
function holdsObjects(p: string): boolean {
  if (isFile(p)) return true;
  if (!isRepoAt(p)) return false;
  try {
    const git = isBareRepo(p) ? p : path.join(p, '.git');
    if (isFile(git)) return !linkedToNothing(p); // a worktree: its repository is asked through it
    if (!fs.readFileSync(path.join(git, 'HEAD'), 'utf8').trim()) return false;
    const objects = path.join(git, 'objects');
    const lent = readIf(path.join(objects, 'info', 'alternates'));
    if (lent !== undefined) return true; // whoever lends them is looked at by lendersStay
    return fs.readdirSync(objects, { withFileTypes: true }).some((e) => e.isDirectory() && e.name !== 'info' && fs.readdirSync(path.join(objects, e.name)).length > 0);
  } catch {
    return false;
  }
}

/**
 * What proves that a repository's commits are saved elsewhere. `not`: the rev-list arguments for its remote-tracking refs that
 * count. `ask`: the remotes whose tips are read now. `urls`: the remotes asked for one commit. `tips`: commits known to be saved,
 * which this repository may lack.
 */
interface RemoteProof {
  not: string[];
  ask: string[];
  urls: string[];
  tips: string[];
  /** GitHub repositories of a remote that is a folder: asked about a commit only, since a branch of the same name there may be another. */
  hubs: string[];
  /** A remote was not asked because git did not run: what is held as unproven may be proven on the next pass. */
  cut?: boolean;
}

interface RemoteRow {
  name: string;
  /** Its URLs as configured, and as git rewrites them (url.<base>.insteadOf), to fetch from and to push to. */
  configured: string[];
  all: string[];
  /** Whether its tracking refs are where they are looked for: under refs/remotes/<name>/, and no other remote's. */
  plain: boolean;
  /** Whether it has an address, and none is a folder of this computer. */
  network: boolean;
  /** Where git writes its tracking refs, as rev-list globs. */
  tracking: string[];
}

/** The remotes in a repository's config. Relative paths are resolved from `base`. */
async function remoteRows(base: string, git: (...a: string[]) => Promise<string>): Promise<RemoteRow[]> {
  // Listed whole: a search answers "none" with the exit code of a process that was ended.
  const out = await git('config', '-z', '--list');
  const by = new Map<string, { url: string[]; pushurl: string[]; fetch: string[] }>();
  const rules: { from: string; to: string; push: boolean }[] = [];
  for (const row of out.split('\0')) {
    const at = row.indexOf('\n');
    const m = /^(remote|url)\.([\s\S]*)\.(\w+)$/.exec(at < 0 ? row : row.slice(0, at));
    const value = at < 0 ? '' : row.slice(at + 1);
    if (!m || !value || !/^(?:url|pushurl|fetch|insteadof|pushinsteadof)$/.test(m[3]!)) continue;
    if ((m[1] === 'url') !== m[3]!.endsWith('insteadof')) continue;
    if (m[1] === 'url') rules.push({ from: value, to: m[2]!, push: m[3] === 'pushinsteadof' });
    else {
      const r = by.get(m[2]!) ?? { url: [], pushurl: [], fetch: [] };
      by.set(m[2]!, r);
      r[m[3] as 'url' | 'pushurl' | 'fetch'].push(value);
    }
  }
  const rewrite = (url: string, push: boolean): string => {
    const best = rules.filter((r) => r.push === push && url.startsWith(r.from)).sort((x, y) => y.from.length - x.from.length)[0];
    return best ? best.to + url.slice(best.from.length) : url;
  };
  const whole = (url: string): string => localRemotePath(url, base) ?? url;
  // A path a rule rewrites is judged too while there is a repository at it.
  const asWritten = (u: string): string[] => {
    const p = localRemotePath(u, base);
    return p && isRepoAt(p) ? [u] : [];
  };
  const names = [...by.keys()];
  return [...by].map(([name, r]) => {
    // `no_push` as the address to push to is how a push is turned off: no folder, unless there is one.
    const push = r.pushurl.filter((u) => /[\\/:]/.test(u) || fs.existsSync(path.resolve(base, u)));
    const all = [...new Set([...r.url, ...push].flatMap((u) => [...asWritten(u), rewrite(u, false), ...(rewrite(u, true) === u ? [] : [rewrite(u, true)])]).map(whole))];
    const into = r.fetch.filter((f) => f.includes(':')).map((f) => f.slice(f.indexOf(':') + 1)).filter((d) => d.startsWith('refs/remotes/'));
    return {
    name,
    configured: r.url,
    all,
    network: all.length > 0 && !all.some((u) => path.isAbsolute(u)),
    // A glob without a wildcard gets one appended: the last letter in brackets makes it that one ref.
    tracking: [...(/[*?[\\]/.test(name) ? [] : [`refs/remotes/${name}/*`, `refs/prefetch/remotes/${name}/*`]), ...into.map((d) => (d.includes('*') ? d : `${d.slice(0, -1)}[${d.at(-1)}]`))].map((g) => `--glob=${g}`),
    plain:
      !/[*?[\\]/.test(name) &&
      !names.some((n) => n !== name && n.startsWith(`${name}/`)) &&
      r.fetch.every((f) => !f.includes(':') || f.slice(f.indexOf(':') + 1).startsWith(`refs/remotes/${name}/`) || !f.slice(f.indexOf(':') + 1).startsWith('refs/remotes/')),
    };
  });
}

const ROWS_MS = 60_000;
const sharedRows = new Map<string, { sig: string; at: number; rows: Promise<RemoteRow[]> }>();
/**
 * remoteRows, shared for a minute while the repository's config file is the same (w11050): one with 40 clones as its remotes had
 * each of them read again for each of them. Only the addresses are shared: what a remote holds is asked every time. A worktree,
 * or a config that includes another file, is read every time.
 */
async function rowsNow(repo: string, git: (...a: string[]) => Promise<string>, gitDir = gitFolder(repo)): Promise<RemoteRow[]> {
  const file = path.join(gitDir, 'config');
  let sig: string;
  try {
    // Off the event loop: this read held BEAST's daemon for 29 s (w11127).
    const st = await fs.promises.stat(file, { bigint: true });
    if (/^\s*\[include|worktreeconfig/im.test(await fs.promises.readFile(file, 'utf8'))) return await remoteRows(repo, git);
    sig = `${st.ino} ${st.size} ${st.mtimeNs} ${st.ctimeNs}`;
  } catch {
    return remoteRows(repo, git);
  }
  const key = path.resolve(gitDir);
  const now = Date.now();
  const hit = sharedRows.get(key);
  if (hit && hit.sig === sig && now >= hit.at && now - hit.at < ROWS_MS) return hit.rows;
  for (const [k, v] of sharedRows) if (now - v.at >= ROWS_MS || now < v.at) sharedRows.delete(k);
  const rows = remoteRows(repo, git);
  sharedRows.set(key, { sig, at: now, rows });
  rows.catch(() => sharedRows.delete(key));
  return rows;
}

/** realAsFar, off the event loop. */
async function realAsFarLater(p: string): Promise<string> {
  try {
    return await fs.promises.realpath(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(await realAsFarLater(up), path.basename(p));
  }
}

/**
 * w11022: what counts as proof for the repository at `dir` when `gone` is removed. A remote that is a folder in `gone` goes with
 * it: a clone and a bare copy of it in one temp folder vouched for each other, and both went with the only copy of a commit. So
 * does a folder that is no longer a repository with objects, and one outside `gone` that leads back into it, since each would be taken on the other's word. Such a remote proves only what
 * its own remotes hold: a clone of a clone of GitHub still goes once GitHub has its commits.
 *
 * w11050: tracking refs say what a remote held at the last fetch or push. For a network remote they count; a remote that is a folder
 * is asked what it holds now (`ask`), since it may have dropped the branch, or `origin` may name another folder by now. Tracking
 * refs of no remote in the config prove nothing: they are the repository's own (otherRefWork).
 */
async function remoteProof(dir: string, git: (...a: string[]) => Promise<string>, timeoutMs: number, gone: string, gitDir?: string): Promise<RemoteProof> {
  const keys = new Map<string, Promise<string>>();
  /** A folder's name, links followed. */
  const keyOf = (p: string): Promise<string> => {
    let k = keys.get(p);
    if (!k) keys.set(p, (k = realAsFarLater(p).then(norm)));
    return k;
  };
  const rowsOf = new Map<string, Promise<RemoteRow[]>>();
  const rows = async (repo: string): Promise<RemoteRow[]> => {
    const key = await keyOf(repo);
    let r = rowsOf.get(key);
    // One git cannot read, or that is gone, leads nowhere and proves nothing. One git could not be asked about may lead back.
    if (!r) rowsOf.set(key, (r = fs.existsSync(repo) ? rowsNow(repo, askGit(repo, timeoutMs)).catch(unlessStopped) : Promise.resolve([])));
    return r;
  };
  const unlessStopped = (e: unknown): RemoteRow[] => {
    if (gitWasStopped(e)) throw e;
    return [];
  };
  const leadsBack = async (repo: string, seen = new Set<string>()): Promise<boolean> => {
    const [key, top] = [await keyOf(repo), await keyOf(gone)];
    if (key === top || key.startsWith(`${top}/`)) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    for (const r of await rows(repo)) for (const u of r.all) if (path.isAbsolute(u) && (await leadsBack(u, seen))) return true;
    return false;
  };
  /** Whether every folder a repository borrows objects from is there and stays when `gone` goes: without one it lacks them too (w11050). */
  const lendersStay = async (objects: string, seen = new Set<string>()): Promise<boolean> => {
    const [key, top] = [await keyOf(objects), await keyOf(gone)];
    if (key === top || key.startsWith(`${top}/`)) return false;
    if (seen.has(key)) return true;
    seen.add(key);
    try {
      await fs.promises.access(objects);
      const lent = await fs.promises.readFile(path.join(objects, 'info', 'alternates'), 'utf8').catch((e) => {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw e;
      });
      for (const l of lent.split(/\r?\n/)) if (l.trim() && !l.startsWith('#') && !(await lendersStay(path.resolve(objects, l.trim()), seen))) return false;
      return true;
    } catch {
      return false;
    }
  };
  /** Whether a folder or bundle can vouch for a commit once `gone` is removed. */
  const stays = async (p: string): Promise<boolean> => {
    if (!holdsObjects(p) || (await leadsBack(p))) return false;
    if (isFile(p)) return true;
    const git = isBareRepo(p) ? p : path.join(p, '.git');
    return isFile(git) || lendersStay(path.join(git, 'objects'));
  };
  const goes = async (r: RemoteRow): Promise<string[]> => {
    const back: string[] = [];
    for (const u of r.all) if (path.isAbsolute(u) && !(await stays(u))) back.push(u);
    return back;
  };
  // One cloned from a folder and pointed at a network address since: git kept the tracking refs of the folder, so they count as a
  // folder's, and both are asked now.
  const proof: RemoteProof = { not: [], ask: [], urls: [], hubs: [], tips: [] };
  const asCloned = async (r: RemoteRow, repo: string, at?: string): Promise<RemoteRow> => {
    // The `.git` of a submodule or a worktree is a file: its reflogs are where that leads.
    const kept = async () => (isFile(gitFolder(repo)) ? path.resolve(repo, await askGit(repo, timeoutMs)('rev-parse', '--git-common-dir')) : gitFolder(repo));
    const from = r.network ? clonedFrom(at ?? (await kept()), r.name) : undefined;
    const folder = from && localRemotePath(from, repo);
    if (!folder) return r;
    return { ...r, network: false, all: (await stays(folder)) ? [...r.all, folder] : r.all };
  };
  const own = await Promise.all((await rowsNow(dir, git, gitDir)).map((r) => asCloned(r, dir, gitDir)));
  const todo: string[] = [];
  const stay: RemoteRow[] = [];
  for (const r of own) {
    const back = await goes(r);
    todo.push(...back);
    if (!back.length) {
      stay.push(r);
      proof.ask.push(...(r.network ? r.configured : r.all));
      proof.urls.push(...r.configured);
      // A folder that dropped a merged branch may have had it on GitHub: that is asked for the commit.
      for (const u of r.all) if (path.isAbsolute(u)) for (const x of await rows(u)) proof.hubs.push(...x.configured.filter((c) => githubSlug(c)));
    } else proof.urls.push(...r.configured.filter((u) => githubSlug(u))); // GitHub itself is asked by its name
  }
  // Tracking refs are told apart by their names, so beside a remote whose refs do not count only the ones sure to be another's do.
  const said = stay.filter((r) => r.network);
  if (said.length === own.length || own.every((r) => r.plain)) proof.not = [...new Set(said.flatMap((r) => r.tracking))];
  // cargo's own copy of a dependency: bare, with no remote in its config, and nothing but what cargo fetched under refs/remotes.
  if (!own.length && isBareRepo(dir) && /[\\/]git[\\/]db[\\/][^\\/]+$/.test(path.resolve(dir))) proof.not = ['--remotes'];
  const seen = new Set<string>();
  while (todo.length) {
    const repo = todo.pop()!;
    const key = await keyOf(repo);
    if (seen.has(key)) continue;
    seen.add(key);
    const theirs = await Promise.all((await rows(repo)).map((r) => asCloned(r, repo)));
    const kept: RemoteRow[] = [];
    for (const r of theirs) {
      const back = await goes(r);
      todo.push(...back);
      if (back.length) continue;
      kept.push(r);
      proof.ask.push(...r.all);
      proof.urls.push(...r.configured.map((u) => localRemotePath(u, repo) ?? u), ...r.all);
    }
    const told = kept.filter((r) => r.network);
    const refs = told.length === theirs.length || theirs.every((r) => r.plain) ? told.map((r) => `refs/remotes/${r.name}/`) : [];
    if (refs.length) proof.tips.push(...(await askGit(repo, timeoutMs)('for-each-ref', '--format=%(objectname)', ...refs).catch((e: unknown) => ((proof.cut ||= gitDidNotRun(e)), ''))).split('\n').filter(Boolean));
  }
  for (const k of ['ask', 'urls', 'tips'] as const) proof[k] = [...new Set(proof[k])];
  return proof;
}

/** For a rescue (w11050): counts the commits `revs` of `dir` reach that are saved nowhere else once `gone` is removed, by its network remotes' tracking refs and what its folder remotes hold now. */
export async function unsavedCounter(dir: string, timeoutMs: number, gone: string): Promise<(...revs: string[]) => Promise<number>> {
  const proof = await remoteProof(dir, askGit(dir, timeoutMs), timeoutMs, gone);
  const { have } = await remoteTipsNow(dir, proof, timeoutMs, { localOnly: true });
  const known = have.map((h) => `^${h}\n`).join('');
  // Commits to leave out (`^<commit>`) go in by stdin: a clone may have hundreds, and Windows takes 32,767 characters of command line (w11496).
  const out = (r: string) => /^\^[0-9a-f]{40,64}$/.test(r);
  return async (...revs) => Number(await gitWithInput(dir, ['rev-list', '--count', ...revs.filter((r) => !out(r)), '--not', ...proof.not, '--stdin'], known + revs.filter(out).map((r) => `${r}\n`).join(''), timeoutMs));
}

/** The address a remote's tracking refs were cloned from, by the reflog of its HEAD, which goes when the remote is removed. */
function clonedFrom(gitDir: string, name: string): string | undefined {
  try {
    return /^[^\n]*\tclone: from ([^\n]+)/.exec(fs.readFileSync(path.join(gitDir, 'logs', 'refs', 'remotes', name, 'HEAD'), 'utf8'))?.[1]!.trim();
  } catch {
    return undefined; // no reflog says
  }
}

const isShallow = (repo: string, timeoutMs: number): Promise<boolean> => {
  const at = gitFolder(repo);
  return isFile(at) ? askGit(repo, timeoutMs)('rev-parse', '--is-shallow-repository').then((x) => x === 'true') : Promise.resolve(fs.existsSync(path.join(at, 'shallow')));
};

/** Of `shas` and their history in `dir`, the commits a shallow repository at `local` has with all of their history: it holds a tip without what came before. */
async function wholeIn(local: string, dir: string, at: string[], shas: string, timeoutMs: number): Promise<string[]> {
  if (!shas.trim()) return [];
  const theirs = new Set((await gitWithInput(local, ['rev-list', '--glob=refs/*'], '', timeoutMs)).split('\n'));
  const whole = new Set<string>();
  for (const line of (await gitWithInput(dir, [...at, 'rev-list', '--topo-order', '--reverse', '--parents', '--ignore-missing', '--stdin'], `${shas.trim()}\n`, timeoutMs)).split('\n')) {
    const [sha, ...parents] = line.split(' ') as [string, ...string[]];
    if (theirs.has(sha) && parents.every((p) => whole.has(p))) whole.add(sha);
  }
  return [...whole];
}

/** The commits a repository's tracking refs name, a line each. */
const toldTips = (dir: string, at: string[], timeoutMs: number) => gitWithInput(dir, [...at, 'for-each-ref', '--format=%(objectname)', 'refs/remotes'], '', timeoutMs);

/**
 * Which of `shas` the repository at `local` has under a ref now, a line each. Its own tips are no help once it moved on: a clone
 * that has not fetched lacks them, and all of its history counted as unsaved (w11050).
 */
async function heldOf(local: string, shas: string, timeoutMs: number): Promise<string> {
  if (!shas) return '';
  const there = (await gitWithInput(local, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], `${shas}\n`, timeoutMs)).split('\n').filter((l) => l.endsWith(' commit')).map((l) => l.split(' ')[0]!);
  if (!there.length) return '';
  const lost = new Set((await gitWithInput(local, ['rev-list', '--stdin', '--not', '--glob=refs/*'], `${there.join('\n')}\n`, timeoutMs)).split('\n'));
  return there.filter((s) => !lost.has(s)).join('\n');
}

/**
 * The commits a git bundle holds whole, by its header, a line each. One that builds on commits it lacks, leaves objects out, or
 * whose pack does not match the checksum at its end (cut short, damaged) vouches for none.
 */
async function bundleTips(file: string): Promise<{ tips: string; objects: number }> {
  const none = { tips: '', objects: 0 };
  try {
    const fd = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(4 * 1024 * 1024);
      const text = buf.toString('latin1', 0, (await fd.read(buf, 0, buf.length, 0)).bytesRead);
      const end = text.indexOf('\n\n');
      if (end < 0 || !/^# v[23] git bundle\n/.test(text)) return none;
      const lines = text.slice(0, end).split('\n').slice(1);
      if (lines.some((l) => l.startsWith('-') || l.startsWith('@filter'))) return none;
      const kind = lines.includes('@object-format=sha256') ? 'sha256' : 'sha1';
      const sum = createHash(kind);
      const stop = (await fd.stat()).size - (kind === 'sha1' ? 20 : 32);
      const objects = buf.readUInt32BE(end + 2 + 8); // the pack's header: PACK, its version, its number of objects
      let pos = end + 2;
      while (pos < stop) {
        const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, stop - pos), pos);
        if (!bytesRead) return none;
        sum.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      const last = Buffer.alloc(kind === 'sha1' ? 20 : 32);
      if (pos !== stop || (await fd.read(last, 0, last.length, stop)).bytesRead !== last.length || !sum.digest().equals(last)) return none;
      return { tips: lines.filter((l) => !l.startsWith('@')).join('\n'), objects };
    } finally {
      await fd.close();
    }
  } catch {
    return none;
  }
}

/** A clone's remotes, and the tips each has at this moment, or is known to have (`proof`), that this clone has the objects of. */
async function remoteTipsNow(dir: string, proof: RemoteProof, timeoutMs: number, how: { allRefs?: boolean; localOnly?: boolean; gitDir?: string } = {}): Promise<{ urls: string[]; have: string[] }> {
  const at = how.gitDir ? ['--git-dir', how.gitDir] : [];
  const NL = '\n';
  const tips = new Set(proof.tips);
  const silent = (e: unknown): string => {
    proof.cut ||= gitDidNotRun(e);
    return '';
  };
  const { urls } = proof;
  let told: string | undefined;
  for (const url of proof.ask) {
    const local = localRemotePath(url, dir);
    if (!local && how.localOnly) continue;
    let refs: string;
    if (!local) refs = await gitWithInput(dir, [...at, 'ls-remote', ...(how.allRefs || isBareRepo(dir) ? [] : ['--heads', '--tags']), url], '', timeoutMs).catch(silent);
    else if (isFile(local)) {
      const { tips: b, objects } = await bundleTips(local);
      // One made in a shallow repository names no commit it lacks: it holds fewer objects than its tips reach here.
      const reached = b && Number(await gitWithInput(dir, [...at, 'rev-list', '--objects', '--count', '--stdin'], `${b.replace(/ .*/gm, '')}\n`, timeoutMs).catch(silent));
      refs = reached && reached <= objects ? b : '';
    } else if (!fs.existsSync(local)) refs = '';
    else {
      refs = await gitWithInput(local, ['for-each-ref', '--format=%(objectname)'], '', timeoutMs).catch(silent);
      if (refs) refs += NL + (await heldOf(local, (told ??= await toldTips(dir, at, timeoutMs).catch(silent)), timeoutMs).catch(silent));
      if (refs && (await isShallow(local, timeoutMs).catch(() => true))) refs = (await wholeIn(local, dir, at, refs, timeoutMs).catch((e: unknown) => (silent(e), []))).join(NL);
    }
    for (const line of refs.split(NL)) {
      const sha = line.split(/\s/)[0];
      if (sha && /^[0-9a-f]{40,64}$/.test(sha)) tips.add(sha);
    }
  }
  const have = tips.size
    ? (await gitWithInput(dir, [...at, 'cat-file', '--batch-check=%(objectname) %(objecttype)'], [...tips].join(NL) + NL, timeoutMs))
        .split(NL)
        .filter((l) => / (commit|tag)$/.test(l))
        .map((l) => l.split(' ')[0]!)
    : [];
  return { urls, have };
}

/**
 * w11008: the commits the detached HEADs of a repository's linked worktrees name (`worktrees/<name>/HEAD`). Often no ref has them,
 * and they are in this repository: they go with it, whether the worktree is still there, was moved or is gone. A HEAD on a branch
 * is counted as that branch. One whose commit the repository no longer has names nothing to save. `unread`: a HEAD that could not
 * be read, or that a crash left empty. `types` answers `git cat-file --batch-check` (objectTypes).
 */
async function worktreeHeads(common: string, types: (shas: string) => Promise<string>, lostOnly = false): Promise<{ heads: { name: string; sha: string }[]; unread?: string }> {
  const none = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
  const found: { name: string; ask: string; must: boolean }[] = [];
  let names: string[];
  try {
    names = await fs.promises.readdir(path.join(common, 'worktrees'));
  } catch (e) {
    return { heads: [], ...(none(e) ? {} : { unread: 'its worktrees could not be listed' }) };
  }
  for (const name of names) {
    if (lostOnly && !(await worktreeLost(path.join(common, 'worktrees', name)))) continue;
    const unread = { heads: [], unread: `the commit of its worktree ${name} could not be read` };
    try {
      const head = (await fs.promises.readFile(path.join(common, 'worktrees', name, 'HEAD'), 'utf8')).trim();
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) found.push({ name, ask: head, must: false });
      else if (!/^ref: *\S/.test(head) || name.includes('\n')) return unread;
      // A repository with reftables names no commit in the file: git is asked for it.
      else if (head.endsWith('refs/heads/.invalid')) found.push({ name, ask: `worktrees/${name}/HEAD`, must: true });
    } catch (e) {
      if (!none(e)) return unread;
    }
  }
  if (!found.length) return { heads: [] };
  // A failed call is no empty answer: with one worktree it read as "its commit is gone" (w11039).
  let failed: unknown;
  const listed = (await types(`${found.map((f) => f.ask).join('\n')}\n`).catch((e: unknown) => ((failed = e), ''))).split('\n');
  if (failed || listed.length !== found.length) return { heads: [], unread: `the commits of its worktrees could not be looked up${failed && gitDidNotRun(failed) ? ` (${GIT_NOT_RUN})` : ''}` };
  const heads: { name: string; sha: string }[] = [];
  for (const [i, f] of found.entries()) {
    const sha = /^([0-9a-f]{40,64}) commit$/.exec(listed[i]!.trim())?.[1];
    if (sha) heads.push({ name: f.name, sha });
    else if (f.must) return { heads: [], unread: `the commit of its worktree ${f.name} could not be read` };
  }
  return { heads };
}

/** Whether the folder of a worktree is gone, by its record: `gitdir` names its .git file, from the record when relative. */
async function worktreeLost(record: string): Promise<boolean> {
  const at = (await fs.promises.readFile(path.join(record, 'gitdir'), 'utf8').catch(() => '')).trim();
  return !at || !fs.existsSync(path.resolve(record, at));
}

/** For worktreeHeads: what git says each object name or revision is, a line each, in the repository at `dir` (or with git folder `gitDir`). */
const objectTypes = (dir: string, timeoutMs: number, gitDir?: string) => (names: string): Promise<string> =>
  gitWithInput(dir, [...(gitDir ? ['--git-dir', gitDir] : []), 'cat-file', '--batch-check=%(objectname) %(objecttype)'], names, timeoutMs, true);

/**
 * w11008: what the detached HEADs of a repository's worktrees hold that neither HEAD nor any remote does, in words, or undefined.
 * A commit whose history git cannot walk counts as work. `lostOnly`: only the worktrees whose folder is gone.
 */
export async function worktreeWork(dir: string, git: (...a: string[]) => Promise<string>, timeoutMs: number, known?: RemoteProof, lostOnly = false): Promise<string | undefined> {
  const trees = await worktreeHeads((await git('rev-parse', '--path-format=absolute', '--git-common-dir')).trim(), objectTypes(dir, timeoutMs), lostOnly);
  if (trees.unread) return trees.unread;
  if (!trees.heads.length) return undefined;
  const head = (await git('rev-parse', '--verify', '--quiet', 'HEAD^{commit}').catch(() => '')).trim();
  const proof = known ?? (await remoteProof(dir, git, timeoutMs, dir));
  const pushed = ['--not', ...proof.not, ...(head ? ['HEAD'] : [])];
  let remotes: Awaited<ReturnType<typeof remoteTipsNow>> | undefined;
  for (const { name, sha } of trees.heads) {
    try {
      if (!Number(await git('rev-list', '--count', sha, ...pushed))) continue;
      remotes ??= await remoteTipsNow(dir, proof, timeoutMs);
      const k = Number(await gitWithInput(dir, ['rev-list', '--count', sha, ...pushed, '--stdin'], `${remotes.have.map((h) => `^${h}`).join('\n')}\n`, timeoutMs));
      if (!k || (await tipVerified(dir, remotes.urls, proof.hubs, undefined, sha, timeoutMs))) continue;
      return `${k} commit${k === 1 ? '' : 's'} of worktree ${name} on no remote`;
    } catch (e) {
      return `the commits of worktree ${name} could not be read${gitDidNotRun(e) ? `: ${GIT_NOT_RUN}` : ''}`;
    }
  }
  return undefined;
}

/** Whether refs/remotes holds a commit no counted tracking ref does. */
const strayTracking = async (git: (...a: string[]) => Promise<string>, proof: RemoteProof): Promise<boolean> => !!Number(await git('rev-list', '--count', '--remotes', '--not', ...proof.not));

/**
 * w10337: what a clone's other branches and its tags hold that neither HEAD nor any remote does, in words ("2 commits of
 * branch side on no remote"), or undefined. Only HEAD was counted, so a clone whose HEAD was pushed went with the commits of
 * a branch its worker had switched away from. A branch whose pull request merged, or whose tip GitHub has, holds none
 * (tipVerified, as for HEAD). Every other ref but the stash counts too: in a bare repository (w11008), and in a clone, where a commit pushed
 * to refs/wip/x went (w11050), tracking refs that prove nothing (remoteProof) among them. Stops at the first ref that holds work: one is enough to keep the clone. Once a first count
 * found such commits, a git error counts as work. For a clone with refs of its own, not a linked worktree.
 */
async function otherRefWork(dir: string, git: (...a: string[]) => Promise<string>, timeoutMs: number, proof: RemoteProof): Promise<string | undefined> {
  const NL = '\n';
  const head = (await git('rev-parse', '--verify', '--quiet', 'HEAD^{commit}').catch(() => '')).trim();
  const notHead = head ? [`^${head}`] : [];
  const refsOf = ['--single-worktree', '--exclude=refs/stash', '--all'];
  const hasCommits = Number(await git('rev-list', '--count', ...refsOf, '--not', ...proof.not, ...(head ? ['HEAD'] : [])));
  // w11424: a local replace ref (`refs/replace/*`) is work only this clone has, even when its target is already on a remote or other commits are verified below.
  const localReplaces = (await git('for-each-ref', '--format=%(refname)', 'refs/replace')).split(/\r?\n/).filter(Boolean);
  const replaceWhy = localReplaces.length ? `${localReplaces.length} replace ref${localReplaces.length === 1 ? '' : 's'} (${localReplaces[0]}) on no remote` : undefined;
  if (!hasCommits) return replaceWhy;
  try {
    const refs = (await git('for-each-ref', '--format=%(refname) %(objectname) %(*objectname)')).split(/\r?\n/).filter(Boolean);
    const { urls, have } = await remoteTipsNow(dir, proof, timeoutMs, {
      // `refs/pull/*` fetched to a name of its own is told by the remote's whole list, not one question per ref.
      allRefs: refs.some((l) => !/^refs\/(?:heads|tags|remotes|stash)\b/.test(l)) || (await strayTracking(git, proof)),
    });
    const known = [...notHead, ...have.map((s) => `^${s}`)].join(NL) + NL;
    const lacking = new Set((await gitWithInput(dir, ['rev-list', ...refsOf, '--not', ...proof.not, '--stdin'], known, timeoutMs)).split(NL).filter(Boolean));
    if (!lacking.size) return replaceWhy;
    for (const line of refs) {
      const [ref, own, peeled] = line.trim().split(' ') as [string, string, string?];
      const sha = peeled || own;
      // `refs/commit/<sha>` naming that very commit is how uv and cargo keep a dependency they fetched: a download, no work.
      if (ref === 'refs/stash' || ref === `refs/commit/${own}` || !lacking.has(sha)) continue;
      const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined;
      if (await tipVerified(dir, urls, proof.hubs, branch, sha, timeoutMs)) continue;
      const k = Number(await gitWithInput(dir, ['rev-list', '--count', sha, '--not', ...proof.not, '--stdin'], known, timeoutMs));
      return `${k} commit${k === 1 ? '' : 's'} of ${branch ? `branch ${branch}` : ref.startsWith('refs/tags/') ? `tag ${ref.slice('refs/tags/'.length)}` : ref} on no remote`;
    }
    return replaceWhy;
  } catch (e) {
    return `commits of another branch or a tag on no known remote${gitDidNotRun(e) ? ` (${GIT_NOT_RUN})` : ''}`;
  }
}

/**
 * How many of HEAD's commits no remote holds now: the clone's remote refs plus every tip each remote has at this moment
 * (a local remote's refs read in place, a network remote's heads and tags by ls-remote), counting only tips this clone
 * has the objects of, then asks each remote whether it contains HEAD (w3616). Any failure keeps `fallback` (unknown counts
 * as work).
 */
async function aheadOfRemotesNow(dir: string, fallback: number, git: (...a: string[]) => Promise<string>, timeoutMs: number, proof: RemoteProof): Promise<number> {
  const NL = '\n';
  try {
    const { urls, have } = await remoteTipsNow(dir, proof, timeoutMs);
    let ahead = fallback;
    if (have.length) {
      const count = Number(await gitWithInput(dir, ['rev-list', '--count', 'HEAD', '--not', ...proof.not, '--stdin'], have.map((s) => `^${s}`).join(NL) + NL, timeoutMs));
      if (Number.isFinite(count)) ahead = Math.min(count, fallback);
    }
    // A single-branch clone whose PR branch was merged and then deleted (w3616): the remote's tips are commits this clone
    // never fetched, so the count above cannot see that HEAD is in the remote's history, and the clone was kept for good
    // (two on biscuit, 38.7 GB). Ask the remote itself, still without fetching: a local remote by --contains in place, a
    // GitHub one by its compare API against the default branch. Any failure leaves the count (unknown counts as work).
    if (ahead > 0) {
      const head = await git('rev-parse', 'HEAD');
      for (const url of [...urls, ...proof.hubs]) if (await remoteContains(url, dir, head, timeoutMs)) return 0;
    }
    return ahead;
  } catch (e) {
    proof.cut ||= gitDidNotRun(e);
    return fallback;
  }
}

/** The owner/repo of a GitHub remote URL (https, ssh or git@github.com:), or undefined for any other. */
export function githubSlug(url: string): string | undefined {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/**
 * Whether GitHub's `slug` has commit `sha` in its default branch's history: true, false, or undefined when unknown (gh
 * missing or logged out, the repo or the commit unknown to GitHub, a timeout). `compare/<sha>...<default>` answers
 * "ahead" or "identical" when the default branch contains sha (ledgerSweep.ts gitContains reads it the same way).
 */
export type GithubContains = (slug: string, sha: string, timeoutMs: number) => Promise<boolean | undefined>;

const gh = (args: string[], timeoutMs: number) =>
  new Promise<string>((resolve, reject) =>
    // w10397: started off the loop: this start held LothDesktop's daemon 31.1 s (2026-12-23 07:05Z)
    execFileOffThread('gh', args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', ...ownGhEnv(`gh ${args[0]} (is work on GitHub)`) } }, (e, out) => (e ? reject(e) : resolve(String(out).trim()))),
  );

const defaultBranches = new Map<string, string>();
/** A commit found on a default branch stays there: each pass asks GitHub only about commits it has not found yet. */
const onDefault = new Set<string>();

const ghContains: GithubContains = async (slug, sha, timeoutMs) => {
  if (onDefault.has(`${slug} ${sha}`)) return true;
  try {
    let branch = defaultBranches.get(slug);
    if (!branch) {
      branch = await gh(['api', `repos/${slug}`, '--jq', '.default_branch'], timeoutMs);
      if (!branch) return undefined;
      defaultBranches.set(slug, branch);
    }
    const status = await gh(['api', `repos/${slug}/compare/${sha}...${encodeURIComponent(branch)}`, '--jq', '.status'], timeoutMs);
    const yes = status === 'ahead' || status === 'identical';
    if (yes) onDefault.add(`${slug} ${sha}`);
    return yes ? true : status === 'behind' || status === 'diverged' ? false : undefined;
  } catch {
    return undefined;
  }
};

let githubContains: GithubContains = ghContains;
/** Tests swap GitHub's answer; undefined puts gh back. */
export function setGithubContains(f: GithubContains | undefined): void {
  githubContains = f ?? ghContains;
}

/**
 * w9684: recognised throwaway proof branch names (e.g. `w7343-proof-m3-165740`, `proof-m3-165736`,
 * `proof/w7343-m3`, `throwaway/smoke-test`, `w7343-throwaway-proof`). Kept narrow so real feature branches
 * like `w1234-proof-of-concept` or `fix-proof-ui` are never matched.
 */
const THROWAWAY_PROOF_BRANCH = /^(?:(?:w\d+-)?proof-[a-z0-9-]+-\d{6,}|(?:proof|throwaway)\/.+|(?:w\d+-)?throwaway-proof(?:-[a-z0-9-]+)?)$/i;

export function isThrowawayProofBranch(branch: string): boolean {
  return THROWAWAY_PROOF_BRANCH.test(branch.trim());
}

const PROTECTED_PR_BRANCH = /^(?:main|master|develop|release)$/i;

/**
 * w9684: whether GitHub's `slug` has a merged pull request whose head branch is `branch`: true, false, or undefined
 * when unknown (gh missing or logged out, API error, timeout). Refuses default/protected branch names so unpushed
 * commits on main/master are never excused by branch name.
 */
export type GithubMergedPr = (slug: string, branch: string, timeoutMs: number) => Promise<boolean | undefined>;

const mergedPrBranches = new Set<string>();

const ghMergedPr: GithubMergedPr = async (slug, branch, timeoutMs) => {
  if (!branch || PROTECTED_PR_BRANCH.test(branch) || branch === defaultBranches.get(slug)) return false;
  const key = `${slug} ${branch}`;
  if (mergedPrBranches.has(key)) return true;
  try {
    const out = await gh(['pr', 'list', '--repo', slug, '--state', 'merged', '--head', branch, '--limit', '5', '--json', 'number,headRefName'], timeoutMs);
    const list = JSON.parse(out) as unknown;
    if (!Array.isArray(list)) return undefined;
    const yes = list.some((pr) => pr && typeof pr === 'object' && (pr as { headRefName?: unknown }).headRefName === branch);
    if (yes) mergedPrBranches.add(key);
    return yes;
  } catch {
    return undefined;
  }
};

let githubMergedPr: GithubMergedPr = ghMergedPr;
/** Tests swap GitHub's merged-PR answer; undefined puts gh back. */
export function setGithubMergedPr(f: GithubMergedPr | undefined): void {
  githubMergedPr = f ?? ghMergedPr;
}

/**
 * w9684: whether commit `sha` exists in GitHub repo `slug` (e.g. a pre-squash commit from a merged PR or a grafted
 * shallow clone whose tip is on GitHub): true, false, or undefined when unknown (gh missing or logged out, API error,
 * timeout).
 */
export type GithubCommitExists = (slug: string, sha: string, timeoutMs: number) => Promise<boolean | undefined>;

const existingCommits = new Set<string>();

const ghCommitExists: GithubCommitExists = async (slug, sha, timeoutMs) => {
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) return false;
  const key = `${slug} ${sha.toLowerCase()}`;
  if (existingCommits.has(key)) return true;
  try {
    const out = await gh(['api', `repos/${slug}/commits/${sha}`, '--jq', '.sha'], timeoutMs);
    const yes = out.trim().toLowerCase() === sha.toLowerCase();
    if (yes) existingCommits.add(key);
    return yes;
  } catch {
    return undefined;
  }
};

let githubCommitExists: GithubCommitExists = ghCommitExists;
/** Tests swap GitHub's commit-exists answer; undefined puts gh back. */
export function setGithubCommitExists(f: GithubCommitExists | undefined): void {
  githubCommitExists = f ?? ghCommitExists;
}

/** Whether a tip's work is safe elsewhere: a throwaway proof branch, a branch whose pull request merged, or a commit a remote has. */
async function tipVerified(dir: string, urls: string[], hubs: string[], branch: string | undefined, sha: string, timeoutMs: number): Promise<boolean> {
  if (branch && isThrowawayProofBranch(branch)) return true;
  for (const slug of new Set(urls.map(githubSlug).filter((s): s is string => Boolean(s)))) {
    if (branch && !PROTECTED_PR_BRANCH.test(branch) && (await githubMergedPr(slug, branch, timeoutMs)) === true) return true;
    if ((await githubCommitExists(slug, sha, timeoutMs)) === true) return true;
  }
  if (hubs.length && (await tipVerified(dir, hubs, [], undefined, sha, timeoutMs))) return true;
  for (const url of urls) if (await remoteContains(url, dir, sha, timeoutMs)) return true;
  return false;
}

/**
 * w9684: for a closed-request clone with no stash and no uncommitted changes, returns true when EVERY local branch
 * with unpushed commits (and detached HEAD, if detached) is verified safe to delete:
 *   (a) has a merged PR on GitHub for that branch name (`gh pr list --state merged --head <branch>`),
 *   (b) has its tip SHA reachable on GitHub (the commit exists in the repo, or a remote contains it), or
 *   (c) is a recognised throwaway proof branch.
 * Conservative: dirty working tree, any git/gh error, unknown branch, or non-verifiable tip returns false (KEEP).
 * Works cleanly on grafted shallow clones because each branch tip is checked by name/SHA without requiring ancestry.
 */
async function unpushedBranchesMergedOrThrowaway(dir: string, git: (...a: string[]) => Promise<string>, timeoutMs: number, proof: RemoteProof): Promise<boolean> {
  try {
    const status = isBareRepo(dir) ? '' : await git('status', '--porcelain');
    if (status) {
      const changes = await realChanges(dir, status.split(/\r?\n/).filter(Boolean), Math.max(timeoutMs, 60_000));
      if (changes > 0) return false;
    }
    const { urls } = proof;
    const branchLines = (await git('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'))
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const { have } = await remoteTipsNow(dir, proof, timeoutMs, { localOnly: true });
    const known = have.map((h) => `^${h}\n`).join('');
    let checkedAny = false;
    for (const line of branchLines) {
      const sp = line.lastIndexOf(' ');
      if (sp <= 0) return false;
      const branch = line.slice(0, sp);
      const sha = line.slice(sp + 1);
      const count = Number(await gitWithInput(dir, ['rev-list', '--count', `refs/heads/${branch}`, '--not', ...proof.not, '--stdin'], known, timeoutMs));
      if (!Number.isFinite(count)) return false;
      if (count === 0) continue;
      checkedAny = true;
      if (!(await tipVerified(dir, urls, proof.hubs, branch, sha, timeoutMs))) return false;
    }

    const symHead = await git('symbolic-ref', '-q', 'HEAD').catch(() => '');
    if (!symHead) {
      const headSha = await git('rev-parse', 'HEAD');
      checkedAny = true;
      if (!(await tipVerified(dir, urls, proof.hubs, undefined, headSha, timeoutMs))) return false;
    }

    return checkedAny;
  } catch (e) {
    proof.cut ||= gitDidNotRun(e);
    return false;
  }
}

/** Whether the remote at `url` holds `sha` now: a ref of a local remote contains it, or a GitHub remote's default branch does. */
async function remoteContains(url: string, dir: string, sha: string, timeoutMs: number): Promise<boolean> {
  const local = localRemotePath(url, dir);
  if (local) {
    if (!fs.existsSync(local)) return false;
    if (!isFile(local) && (await isShallow(local, timeoutMs).catch(() => true))) return (await wholeIn(local, dir, [], sha, timeoutMs).catch((): string[] => [])).includes(sha);
    const refs = await gitWithInput(local, ['for-each-ref', '--count=1', '--contains', sha, '--format=%(refname)'], '', timeoutMs).catch((e: unknown) => {
      if (gitDidNotRun(e)) throw e;
      return '';
    });
    return refs.length > 0;
  }
  const slug = githubSlug(url);
  return slug ? (await githubContains(slug, sha, timeoutMs)) === true : false;
}

/** A bare repository by its entries. One that lost its `HEAD` still has its `config`; one a test on Windows left half deleted has neither. */
const looksBare = (has: (name: string) => boolean): boolean => has('objects') && has('refs') && (has('HEAD') || has('config'));

/** Whether `dir` is a repository without a working tree: what `git init --bare` and `git clone --bare` make. */
export const isBareRepo = (dir: string): boolean => !fs.existsSync(path.join(dir, '.git')) && looksBare((n) => fs.existsSync(path.join(dir, n)));

/** Whether `dir` is a clone, a worktree (its .git is a file) or a bare repository. */
export const isRepoAt = (dir: string): boolean => fs.existsSync(path.join(dir, '.git')) || isBareRepo(dir);

/**
 * w11008: the repositories at or under `p`, a folder that is to go whole: clones, worktrees and bare ones, at any depth and in
 * folders of any name (clonesInside). What lies in one is judged with it. The searches before it stopped 4 levels down and passed
 * over node_modules, Library and bare repositories, so work there went with the folder around it: one level (w5284) and then four
 * had each been too few. `unread`: why the search did not see all, which keeps the folder.
 */
export async function reposUnder(p: string): Promise<{ repos: { repo: string; bare: boolean }[]; unread?: string }> {
  const st = await fs.promises.stat(p).catch((e: NodeJS.ErrnoException) => e);
  if (st instanceof Error) return { repos: [], ...(st.code === 'ENOENT' ? {} : { unread: `.: ${st.code ?? 'unreadable'}` }) };
  if (!st.isDirectory()) return { repos: [] };
  if (isRepoAt(p)) return { repos: [{ repo: p, bare: isBareRepo(p) }] };
  return clonesInside(p);
}

/**
 * Whether anything at or under `p` changed after `cutoffMs`: the "in use" test for ages. Symlinks are not
 * followed. Past `budget` entries it answers yes (unknown: keep).
 */
export async function touchedSince(p: string, cutoffMs: number, budget = 200_000): Promise<boolean> {
  return (await touchedWhy(p, cutoffMs, budget)) !== undefined;
}

/**
 * A folder's entries, less its links: a walk never goes through one into what it leads to. Their own folder entry says so:
 * lstat calls a junction a Low-integrity process made (each BEAST worker's) a plain folder (w5915, measured).
 */
async function childrenNotLinks(dir: string): Promise<string[]> {
  return (await fs.promises.readdir(dir, { withFileTypes: true })).filter((d) => !d.isSymbolicLink()).map((d) => path.join(dir, d.name));
}

/**
 * w11194: whether `dir` is an object folder (`objects/ab`) of a repository of which nothing else is left: no HEAD, no ref, no log, so
 * nothing names a commit in it, and no file beside its `.git`. What a removal left behind that could not list these: 83 on BEAST,
 * 2026-12-25.
 */
async function lostRepoObjects(dir: string): Promise<boolean> {
  const objects = path.dirname(dir);
  const git = path.dirname(objects);
  if (!/^[0-9a-f]{2}$/.test(path.basename(dir)) || path.basename(objects) !== 'objects' || path.basename(git) !== '.git') return false;
  const only = async (d: string) => (await fs.promises.readdir(d).catch(() => [] as string[])).join();
  return (await only(git)) === 'objects' && (await only(path.dirname(git))) === '.git';
}

/**
 * touchedSince with its reason: 'changed' (something changed after the cutoff), 'unreadable' (a folder in it could not be read, w10985), 'too-big' (more than
 * `budget` entries and none of those changed: unknown), or undefined (nothing changed). w1575: a stopped session's folder of
 * 12 game clones (about 630,000 entries, 139 GB on beast) answered "changed recently" this way and was kept, unlisted, for good.
 * `anyChange` (w11679) also counts a file whose content or name changed while its modified time was set back (its ctime). Not of a
 * folder: a rename and an opened lock change that one's, and what is made or removed in it changes its modified time.
 */
export async function touchedWhy(p: string, cutoffMs: number, budget = 200_000, anyChange = false): Promise<'changed' | 'unreadable' | 'too-big' | undefined> {
  const stack = [p];
  let seen = 0;
  while (stack.length) {
    const cur = stack.pop()!;
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(cur);
    } catch (e) {
      if (/^(?:ENOENT|ENOTDIR)$/.test((e as NodeJS.ErrnoException).code ?? '')) continue; // gone since it was listed
      return 'unreadable'; // w11194: a folder that may be listed and not passed through, off Windows
    }
    if (st.mtimeMs > cutoffMs || (anyChange && !st.isDirectory() && st.ctimeMs > cutoffMs)) return 'changed';
    if (++seen > budget) return 'too-big';
    if (!st.isDirectory()) continue;
    try {
      for (const n of await childrenNotLinks(cur)) stack.push(n);
    } catch {
      if (await lostRepoObjects(cur)) continue; // its own time said it: a commit written into it changes that
      return 'unreadable'; // not ours to judge
    }
  }
  return undefined;
}

/**
 * Bytes at or under `p` (symlinks not followed), up to `budget` entries. With `links` (w5766), a file with more than one hard
 * link counts once per set: its device and inode (bigint: NTFS file ids pass 2^53, as freeableBytes) go in `links`, and a
 * later link to it adds nothing. One whose inode is unknown (0) counts every time, as without `links`. `o.skip` names folders
 * never opened (w8623: the guarded macOS media libraries), `o.stop` ends the walk early (a caller past its deadline).
 */
export async function sizeOf(p: string, budget = 2_000_000, links?: Set<string>, o?: { skip?: (dir: string) => boolean; stop?: () => boolean }): Promise<number> {
  const stack = [p];
  let bytes = 0;
  let seen = 0;
  while (stack.length && seen++ < budget && !o?.stop?.()) {
    const cur = stack.pop()!;
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isDirectory() && o?.skip?.(cur)) continue;
      if (st.isDirectory()) for (const n of await childrenNotLinks(cur)) stack.push(n);
      else if (links && st.nlink > 1) {
        const big = await fs.promises.lstat(cur, { bigint: true });
        const key = `${big.dev}:${big.ino}`;
        if (big.ino === 0n || !links.has(key)) bytes += st.size;
        if (big.ino !== 0n) links.add(key);
      } else bytes += st.size;
    } catch {
      // gone or unreadable
    }
  }
  return bytes;
}

/** What deleting a folder would free (w5168): `freed` counts only files with no hard link left outside what is deleted. */
export interface Freeable {
  /** Every file's size, as sizeOf counts it. */
  bytes: number;
  /** The bytes a delete frees: a file whose other hard links live outside (a player slot's links to a build still kept) frees nothing. */
  freed: number;
}

/**
 * What deleting each of `roots` alone would free, and what deleting all of them together would (w5168). On LothDesktop,
 * 2026-11-23, w5165's clean-up saw 12 player slots at 1.3 GB each (15.7 GB) as DELETE rows, emptied them and freed almost
 * nothing: every file was a hard link to a build that still exists (scripts/nightly/player_slots.py fills a slot with links).
 * sizeOf counts each link's whole size. Here a file with more than one link frees its bytes only when every link (its nlink)
 * is inside what is deleted; links are matched by device and inode (bigint: NTFS file ids pass 2^53), which Node reads on
 * Windows, macOS and Linux. A file whose inode is unknown (0) and has more than one link counts as not freed.
 */
export async function freeableBytes(roots: string[], o: { inTotal?: boolean[]; budget?: number; onRoot?: (root: string) => void } = {}): Promise<{ each: Freeable[]; together: Freeable }> {
  const budget = o.budget ?? 2_000_000;
  const links = new Map<string, { size: number; nlink: number; per: number[] }>();
  const each: Freeable[] = roots.map(() => ({ bytes: 0, freed: 0 }));
  // `together` counts the roots inTotal marks (all by default); one inside another counted root is counted with that one, not twice.
  const counted = roots.map((_, i) => o.inTotal?.[i] ?? true);
  const nested = roots.map((r, i) => !counted[i] || roots.some((x, j) => j !== i && counted[j] && within(r, x) && (norm(r) !== norm(x) || j < i)));
  const together: Freeable = { bytes: 0, freed: 0 };
  for (let i = 0; i < roots.length; i++) {
    o.onRoot?.(roots[i]!);
    const stack = [roots[i]!];
    let seen = 0;
    while (stack.length && seen++ < budget) {
      const cur = stack.pop()!;
      try {
        const st = await fs.promises.lstat(cur, { bigint: true });
        if (st.isDirectory()) {
          for (const n of await childrenNotLinks(cur)) stack.push(n);
          continue;
        }
        const size = Number(st.size);
        each[i]!.bytes += size;
        if (!nested[i]) together.bytes += size;
        if (st.nlink <= 1n) {
          each[i]!.freed += size;
          if (!nested[i]) together.freed += size;
        } else if (st.ino !== 0n) {
          const key = `${st.dev}:${st.ino}`;
          const l = links.get(key) ?? { size, nlink: Number(st.nlink), per: roots.map(() => 0) };
          l.per[i]!++;
          links.set(key, l);
        }
      } catch {
        // gone or unreadable
      }
    }
  }
  for (const l of links.values()) {
    l.per.forEach((n, i) => {
      if (n >= l.nlink) each[i]!.freed += l.size;
    });
    if (l.per.reduce((s, n, i) => s + (nested[i] ? 0 : n), 0) >= l.nlink) together.freed += l.size;
  }
  return { each, together };
}

/** Entries of a `<family>-<number>` folder (Playwright: chromium-1181, chromium_headless_shell-1181) that a newer one replaced. */
export function superseded(names: string[]): string[] {
  const newest = new Map<string, number>();
  const parse = (n: string) => /^(.+)-(\d+)$/.exec(n);
  for (const n of names) {
    const m = parse(n);
    if (m) newest.set(m[1], Math.max(newest.get(m[1]) ?? -1, Number(m[2])));
  }
  return names.filter((n) => {
    const m = parse(n);
    return !!m && Number(m[2]) < newest.get(m[1])!;
  });
}

/** Local hours (from, to) in which a daily stale pass prefers to run: the nightly sweep (w1575). */
export const NIGHT_HOURS = [1, 6] as const;

/**
 * Whether the stale pass is due: `everyHours` after the last one, as before, or for a daily one (everyHours 24 or more)
 * already at night (NIGHT_HOURS, the daemon machine's local time) once half that has passed, so it moves to the night and
 * stays there (lothsahn, w1575: "have the daemon do a nightly cleanup for anything the worker missed").
 */
export function staleDue(now: number, last: number, everyHours: number, hour = new Date(now).getHours()): boolean {
  const since = now - last;
  if (since >= everyHours * 3_600_000) return true;
  return everyHours >= 24 && since >= (everyHours / 2) * 3_600_000 && hour >= NIGHT_HOURS[0] && hour < NIGHT_HOURS[1];
}

/** The guard for an item inside session folder `dir` (CleanupItem.inSession): that folder's inUse and resumable entries do not cover it. */
export function sessionRelaxed(dir: string, g: CleanupGuard): CleanupGuard {
  const other = (k: string) => norm(k) !== norm(dir);
  return { ...g, inUse: g.inUse.filter(other), ...(g.resumable ? { resumable: g.resumable.filter(other) } : {}) };
}

/** The guard for a rule inside a kept folder: the keeps holding `dir` (the sandbox root) do not cover its entries. */
function relaxFor(dir: string, g: CleanupGuard): CleanupGuard {
  return { ...g, keep: g.keep.filter((k) => !within(dir, k)) };
}

/** `dir` with each `*` segment matched against the folders there (every actions-runner-N for "actions-runner-star"). */
export async function expandDir(dir: string): Promise<string[]> {
  if (!dir.includes('*')) return [dir];
  const Pp = P(dir);
  const abs = Pp.resolve(dir);
  const root = Pp.parse(abs).root;
  let out = [root];
  for (const seg of abs.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
    const next: string[] = [];
    for (const base of out) {
      if (!seg.includes('*')) {
        next.push(Pp.join(base, seg));
        continue;
      }
      const re = glob(seg);
      try {
        for (const e of await fs.promises.readdir(base, { withFileTypes: true })) if (e.isDirectory() && re.test(e.name)) next.push(Pp.join(base, e.name));
      } catch {
        // not there
      }
    }
    out = next;
  }
  return out;
}

/**
 * Unity projects (ProjectSettings/ProjectVersion.txt beside a real Library folder) up to `depth` folders below
 * each root, with how many days since the project was last opened: the newest change to Library's own
 * entries, Temp, Logs or UserSettings. An editor has it open while Temp/UnityLockfile exists: never listed.
 * A Library that is a link (a ParrelSync clone sharing another's) is never listed either.
 */
export async function staleUnityLibraries(roots: string[], minDays: number, now = Date.now(), depth = 3, stop?: () => boolean): Promise<{ path: string; days: number }[]> {
  const out: { path: string; days: number }[] = [];
  const skip = /^(\.|node_modules$|appdata$|library$|temp$|logs$|packages$|assets$)/i;
  const mtime = async (p: string) => (await fs.promises.lstat(p).catch(() => undefined))?.mtimeMs ?? 0;
  const there = (p: string) => fs.promises.access(p).then(() => true, () => false);
  const visit = async (dir: string, left: number) => {
    if (stop?.() || guardedMediaFolder(dir, roots)) return;
    const lib = path.join(dir, 'Library');
    if (await there(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'))) {
      const st = await fs.promises.lstat(lib).catch(() => undefined);
      if (!st?.isDirectory() || (await startCheck('sweep', 'isLink', lib)) || (await there(path.join(dir, 'Temp', 'UnityLockfile')))) return;
      let newest = Math.max(st.mtimeMs, await mtime(path.join(dir, 'Temp')), await mtime(path.join(dir, 'Logs')), await mtime(path.join(dir, 'UserSettings')));
      for (const n of await fs.promises.readdir(lib).catch(() => [] as string[])) {
        if (stop?.()) return;
        newest = Math.max(newest, await mtime(path.join(lib, n)));
      }
      const days = Math.floor((now - newest) / 86_400_000);
      if (days >= minDays) out.push({ path: lib, days });
      return;
    }
    if (left <= 0) return;
    for (const e of await homeWalkEntries(dir, { roots })) {
      if (stop?.()) return;
      if (e.isDirectory() && !skip.test(e.name)) await visit(path.join(dir, e.name), left - 1);
    }
  };
  for (const r of [...new Set(roots)]) {
    if (stop?.()) break;
    await visit(r, depth);
  }
  return out;
}

/** Left behind by a removal that failed halfway (runCleanup renames first): always removed. */
/**
 * The rules a pass on a Windows computer with a worker install folder may read (w1755, lothsahn, 2026-10-22: "Let's let it
 * scan the never games folder, but not the rest of C.  And it shouldn't modify it."): those whose folder is on the drive of one
 * of `roots` (the install folder, the Dev Drive's folders), never C:'s AppData caches, temp or an Actions runner on C:\, and
 * never the game's data folders (the PlaytestSessions rule), which nothing modifies. Before w1755 the plan read those folders
 * and the w896 fence then only listed what it found; now they are not read at all. Every rule stays for macOS, Linux and a
 * computer without a worker root.
 */
export function rulesOnInstallDrive(rules: CleanupRule[], roots: string | string[] | undefined, home?: string): CleanupRule[] {
  const win = [roots ?? []].flat().filter((r) => installDrive(r));
  if (!win.length) return rules;
  return rules.filter((r) => win.some((root) => onInstallDrive(r.dir, root)) && !inNeverGames(r.dir, home));
}

const LEFTOVER = /\.ffclean-\d+$/;
/**
 * w11194: the worker's temp folder a leftover is the renamed copy of. A said-DONE one that was called off after its rename and
 * could not be put back (a file open in it, the daemon stopped just then) still holds what somebody needs, so it is judged by
 * that name too. Undefined for any other leftover: it was judged before its rename.
 */
const leftoverOf = (p: string): string | undefined => (LEFTOVER.test(p) && /^ffa-/i.test(path.basename(p)) ? withoutCleanSuffix(p) : undefined);

async function anyTouchedSince(paths: string[], cutoff: number): Promise<boolean> {
  for (const p of paths) if (fs.existsSync(p) && (await touchedSince(p, cutoff))) return true;
  return false;
}

/**
 * Of the Library folders `dirs`, the one whose project was opened longest ago (the newest change to Library's own entries, Temp,
 * Logs or UserSettings, as staleUnityLibraries measures it), skipping one an editor or build has open: [] when there is none.
 */
async function idlestProject(dirs: string[], rule: CleanupRule): Promise<string[]> {
  const mtime = async (p: string) => (await fs.promises.lstat(p).catch(() => undefined))?.mtimeMs ?? 0;
  let best: { dir: string; at: number } | undefined;
  for (const dir of dirs) {
    const project = path.dirname(dir);
    if (rule.unityIdle && fs.existsSync(path.join(project, 'Temp', 'UnityLockfile'))) continue;
    if (!rule.names?.some((n) => fs.existsSync(path.join(dir, n)))) continue;
    let at = Math.max(await mtime(dir), await mtime(path.join(project, 'Temp')), await mtime(path.join(project, 'Logs')), await mtime(path.join(project, 'UserSettings')));
    for (const n of await fs.promises.readdir(dir).catch(() => [] as string[])) at = Math.max(at, await mtime(path.join(dir, n)));
    if (!best || at < best.at) best = { dir, at };
  }
  return best ? [best.dir] : [];
}

/** The rules for a temp folder's old entries: one with a locked folder in it may be opened to be judged (CleanupGuard.openWhole). */
const OLD_TEMP = new Set(['temp-old', 'temp-clones', 'temp-scratch']);
const said = new Set<string>();
/** One line for each reason, not one for each pass. */
const sayOnce = (log: (line: string) => void, key: string, line: string) => {
  if (said.has(key)) return;
  if (said.size > 5000) said.clear();
  said.add(key);
  log(line);
};

/**
 * What a pass would remove now. Reads only, so it can be shown before anything goes. `low`: free space is
 * below the soft threshold, so the 'low' rules count too.
 */
export async function planCleanup(opts: {
  rules: CleanupRule[];
  guard: CleanupGuard;
  low?: boolean;
  /** Free space is below the critical line: the 'critical' rules count too (a live Unity cache, the last resort). */
  critical?: boolean;
  now?: number;
  /** Unity projects under `roots` whose Library goes once the project was not opened for `deleteDays`. */
  libraries?: { roots: string[]; deleteDays: number };
  /** w9564: remember kept repo verdicts across passes while HEAD and mtime are unchanged. */
  repoCache?: RepoVerdictCache;
  /** w9564: skip `.ffclean-*` folders that failed with ENOTEMPTY while unchanged. */
  failedLeftovers?: FailedLeftoverCache;
  /** Told of a folder that stays because the search of it did not finish (w11008). */
  log?: (line: string) => void;
  /**
   * w10337: judge a Unity project's lock by the running processes' command lines too, for its stale cache entries (never for
   * the last-resort rule that takes the caches whole). `on` acts on a stale lock, `warn` says so and leaves it as before.
   * The scene archives (w10378) go by the verdict in either mode: they have their own setting (`sceneArchives`).
   */
  staleLock?: { mode: 'warn' | 'on'; cmds: () => Promise<string[] | undefined>; log: (line: string) => void };
}): Promise<CleanupItem[]> {
  const now = opts.now ?? Date.now();
  const items = new Map<string, CleanupItem>();
  for (const r0 of opts.rules) {
   if (r0.when === 'low' && !opts.low) continue;
   if (r0.when === 'critical' && !opts.critical) continue;
   let dirs = await expandDir(r0.dir);
   if (r0.idlestOnly) dirs = await idlestProject(dirs, r0);
   for (const dir of dirs) {
    const rule = { ...r0, dir };
    const guard = rule.insideKept ? relaxFor(dir, opts.guard) : opts.guard;
    if (!ruleDirAllowed(rule.dir, guard)) continue;
    let names: string[];
    try {
      names = await fs.promises.readdir(rule.dir);
    } catch {
      continue;
    }
    // An editor or a batchmode build has the project open while Temp/UnityLockfile exists: its caches are not ours.
    if (rule.unityIdle && fs.existsSync(path.join(path.dirname(rule.dir), 'Temp', 'UnityLockfile'))) {
      if (!opts.staleLock || !(rule.staleCacheEntries || rule.idleJitEntries || rule.supersededArchives)) continue;
      const v = await lockVerdict(path.dirname(rule.dir), await opts.staleLock.cmds().catch(() => undefined), now);
      if (v && !v.stale) continue;
      if (v && opts.staleLock.mode === 'warn' && !rule.supersededArchives) {
        opts.staleLock.log(`clean-up: ${path.dirname(rule.dir)}'s Unity lock looks stale (${v.why}); its stale caches stay under "warn" (w10337)`);
        continue;
      }
    }
    if (rule.supersededArchives) {
      const archives = path.join(rule.dir, SCENE_ARCHIVES);
      if (await anyTouchedSince([...LIBRARY_CACHES.map((c) => path.join(rule.dir, c)), archives], now - rule.olderThanHours * 3_600_000)) continue;
      for (const e of await supersededArchives(path.dirname(rule.dir))) {
        if (!items.has(e.path) && !neverDelete(e.path, guard)) items.set(e.path, { path: e.path, rule: rule.id, why: `${rule.what}: ${e.why}`, base: dir, archiveAt: e.at, ...(rule.warnOnly ? { warnOnly: true } : {}) });
      }
      continue;
    }
    if (rule.staleCacheEntries || rule.idleJitEntries) {
      // Not while a build or an editor wrote its caches in the last olderThanHours (one between two of its passes).
      if (await anyTouchedSince(LIBRARY_CACHES.map((c) => path.join(rule.dir, c)), now - rule.olderThanHours * 3_600_000)) continue;
      if (rule.staleCacheEntries) {
        for (const e of (await staleCacheEntries(path.dirname(rule.dir))).stale) {
          if (!items.has(e.path) && !neverDelete(e.path, guard)) items.set(e.path, { path: e.path, rule: rule.id, why: `${rule.what}: ${e.why}`, base: dir });
        }
      }
      if (rule.idleJitEntries) {
        const jit = path.join(rule.dir, 'BurstCache', 'JIT');
        const idle = (await idleJitEntries(path.dirname(rule.dir), JIT_IDLE_DAYS, now)).filter((e) => !items.has(e.path) && !neverDelete(e.path, guard));
        if (idle.length && !items.has(jit)) {
          const libs = new Set(idle.map((e) => path.basename(e.path).split('.')[0].toLowerCase())).size;
          const bytes = idle.reduce((n, e) => n + e.bytes, 0);
          items.set(jit, { path: jit, rule: rule.id, why: `${rule.what}: ${libs} Burst JIT librar${libs === 1 ? 'y' : 'ies'} with their debug files (${idle.length} entries, ${(bytes / 1024 ** 3).toFixed(2)} GB) nobody loaded for ${JIT_IDLE_DAYS} days (w5280, w9081); Burst compiles one again on its next load`, base: dir, members: idle.map((e) => e.path) });
        }
      }
      continue;
    }
    const match = rule.names?.map(glob);
    const except = rule.except?.map(glob);
    const old = rule.supersededOnly ? new Set(superseded(names)) : undefined;
    const cutoff = now - rule.olderThanHours * 3_600_000;
    let togetherBytes: number | undefined;
    if (rule.overBytes !== undefined && rule.overBytesTogether) {
      togetherBytes = 0;
      for (const n of names) if (!match || match.some((r) => r.test(n))) togetherBytes += await sizeOf(path.join(rule.dir, n));
      if (togetherBytes <= rule.overBytes) continue;
    }
    for (const n of names) {
      const p = path.join(rule.dir, n);
      if (items.has(p)) continue;
      if (LEFTOVER.test(n)) {
        // One whose worker's folder may not go (leftoverOf) is planned too: the run puts it back.
        if (neverDelete(p, guard)) continue;
        if (await opts.failedLeftovers?.shouldSkip(p, now, opts.low || opts.critical)) {
          const at = opts.failedLeftovers!.retryAt(p);
          if (opts.log) sayOnce(opts.log, `${p} ${at}`, `clean-up: the half removed folder ${p} stays for now: its removal failed and nothing in it changed since; tried again after ${new Date(at).toISOString()} (w11194)`);
        } else {
          items.set(p, { path: p, why: 'left over from an interrupted removal', rule: 'leftover', ...(rule.insideKept ? { base: dir } : {}) });
        }
        continue;
      }
      if (match && !match.some((r) => r.test(n))) continue;
      if (except?.some((r) => r.test(n))) continue;
      if (old && !old.has(n)) continue;
      if (neverDelete(p, guard)) continue;
      if (fs.existsSync(path.join(p, 'Editor', 'Unity.exe')) || fs.existsSync(path.join(p, 'Unity.app'))) continue;
      if (rule.overBytes !== undefined && togetherBytes === undefined && (await sizeOf(p)) <= rule.overBytes) continue;
      let touched = await touchedWhy(p, cutoff);
      // w11194: one locked folder kept the whole entry for good, with no word (LothDesktop's tmp/p5, for three weeks).
      if (touched === 'unreadable' && OLD_TEMP.has(rule.id)) {
        if (await guard.openWhole?.(p)) touched = await touchedWhy(p, cutoff);
        if (touched === 'unreadable' && opts.log) sayOnce(opts.log, `${p} unreadable`, `clean-up: kept ${p}: a folder in it could not be read, so its age is unknown (w11194)`);
      }
      if (touched) continue;
      if (rule.repos !== 'any') {
        const { repos, unread } = await reposUnder(p);
        if (unread) {
          opts.log?.(`clean-up: kept ${p}: not every folder in it could be searched for git repos (${unread})`);
          continue;
        }
        // A tool's download cache holds bare repositories (uv's git-v0/db): those are judged by what they hold.
        if (rule.repos !== 'pushed' && repos.some((r) => !r.bare)) continue;
        let dirty = false;
        for (const { repo: r } of opts.repoCache?.keptFirst('local', repos) ?? repos) {
          const judge = () => localWorkWhy(r, undefined, 0, p);
          // One repository that cannot be judged keeps its own folder, and the pass goes on (w11039).
          const why = await (opts.repoCache ? opts.repoCache.check('local', r, judge, now) : judge()).catch((e: unknown) => `it could not be judged (${String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 120)})`);
          if (why?.includes(GIT_NOT_RUN) || why?.includes(GIT_REFUSED) || why?.startsWith('it could not be judged')) opts.log?.(`clean-up: kept ${p} for this pass: ${r}: ${why}`);
          if ((dirty = why !== undefined)) break;
        }
        if (dirty) continue;
      }
      const hours = rule.olderThanHours;
      items.set(p, { path: p, rule: rule.id, why: `${rule.what}, untouched for over ${hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} h`}`, ...(rule.insideKept ? { base: dir } : {}) });
    }
   }
  }
  for (const lib of opts.libraries ? await staleUnityLibraries(opts.libraries.roots, opts.libraries.deleteDays, now) : []) {
    if (!neverDelete(lib.path, opts.guard)) items.set(lib.path, { path: lib.path, rule: 'stale-library', why: `Unity Library of a project not opened for ${lib.days} days (Unity rebuilds it on open)` });
  }
  await opts.repoCache?.save(now);
  await opts.failedLeftovers?.save(now);
  const all = [...items.values()];
  return [...all.filter((i) => i.archiveAt === undefined), ...all.filter((i) => i.archiveAt !== undefined).sort((a, b) => a.archiveAt! - b.archiveAt!)];
}

/**
 * runCleanup's re-check for superseded scene archives (w10378), right before each one goes: kept once `short` says free space is
 * back, or when an editor, a build or a new build record needs it since the plan. Unreadable free space keeps it. `cmds` reads
 * the running processes' command lines now, so a lock a dead editor left does not count as an open project; without it the lock
 * file alone keeps the archive. One listing serves the archives looked at in the next LISTING_MS: on a busy Windows computer one can
 * take a minute. An editor that starts meanwhile writes its Temp, which is read each time (lockVerdict). With no
 * lock file, a Unity process that names the project keeps it too (w10337). `on` reads the setting now: turned to warn or off, the
 * way back stops a pass that is already removing.
 */
const SPACE_BACK = 'free space is no longer short';
const TURNED_OFF = 'the setting no longer removes scene archives';
const LISTING_MS = 15_000;
export function sceneArchiveBusyNow(short: () => Promise<boolean | undefined>, cmds?: () => Promise<string[] | undefined>, on: () => boolean = () => true): (it: CleanupItem) => Promise<string | undefined> {
  let listing: { at: number; cmds: string[] | undefined } | undefined;
  const listed = async () => {
    if (!listing || Date.now() - listing.at > LISTING_MS) {
      const c = await cmds!().catch(() => undefined);
      listing = { at: Date.now(), cmds: c };
    }
    return listing.cmds;
  };
  return async (it) => {
    if (it.archiveAt === undefined) return undefined;
    if (!on()) return TURNED_OFF;
    const s = await short();
    if (s !== true) return s === false ? SPACE_BACK : 'free space could not be read';
    if (!cmds) return archiveHeld(it.path);
    const held = await archiveHeld(it.path, async (project) => {
      const c = await listed();
      if (projectOpen(project)) return lockVerdict(project, c);
      const why = openWithoutLock(project, c);
      return why ? { stale: false, why } : undefined;
    });
    // The process list can take a minute: the setting may have changed meanwhile.
    return held ?? (on() ? undefined : TURNED_OFF);
  };
}

/**
 * Remove what planCleanup chose. Each entry is checked against the guard again, measured, then renamed
 * before it is deleted: on Windows a folder with a file open inside cannot be renamed, so an entry in use is
 * skipped whole instead of half deleted. A removal that fails after the rename leaves `<name>.ffclean-<n>`,
 * which the next pass removes.
 */
export async function runCleanup(items: CleanupItem[], guard: CleanupGuard, inUseNow?: (it: CleanupItem) => Promise<string | undefined>, failedLeftovers?: FailedLeftoverCache): Promise<CleanupRun> {
  // w11741: a file saved in a player build after the plan keeps it too, and no caller has to remember to ask.
  const savedNow: BusyNow = async (it) => (PLAYER_BUILD_RULES.has(it.rule) ? await savedWithPlayersWhy(it.movedTo ?? it.path, path.basename(it.path)) : undefined) ?? (await inUseNow?.(it));
  const out: CleanupRun = { removed: [], failed: [], bytes: 0 };
  await borrowersFirst(items, guard.borrowers, async (it, borrowed) => {
    const g = it.base ? relaxFor(it.base, guard) : guard;
    const was = it.rule === 'leftover' ? leftoverOf(it.path) : undefined;
    const busyNow = PLAYER_BUILD_RULES.has(it.rule) ? savedNow : inUseNow;
    const no = it.rule === 'leftover' ? was && neverDelete(was, g) : neverDelete(it.path, it.inSession ? sessionRelaxed(it.inSession, g) : g);
    // Under the copy's name nobody sees that it is needed once its worker is gone again, nor that it borrows: put back now.
    const putBack = async () => (was ? await putBackInto(was, it.path).then((b) => (b ? ` (${b})` : '')) : '');
    if (no) {
      out.failed.push({ path: it.path, why: `refused: ${no}${await putBack()}` });
      return;
    }
    // w11194: renamed for its delete, and the pass ended before the last look: what is in it may be in no archive.
    if (packUnchecked(it.path)) {
      const back = await putBackInto(was ?? withoutCleanSuffix(it.path), it.path);
      out.failed.push({ path: it.path, why: `kept: its last look before the delete never came (${back ?? 'it could not be put back yet'})` });
      return;
    }
    // w11194: such a folder goes unchecked, so nothing is taken on trust when nobody can be asked whether its worker is back.
    if (it.saidDone && !busyNow) {
      out.failed.push({ path: it.path, why: 'kept: it cannot be asked whether its worker is back' });
      return;
    }
    // A job handed out since the plan (endStrays and the awaits before it take time) must not lose its checkout (w5502).
    const busy = busyNow ? await busyNow(it).catch((e) => `the re-check failed (${(e as Error).message})`) : undefined;
    if (busy === SPACE_BACK || busy === TURNED_OFF) return; // enough went, or the rule was turned off: the rest stay by design, no failure
    if (busy) {
      // w11194: a worker's whole folder, cut off in its delete or not put back then: its worker finds it under its name.
      out.failed.push({ path: it.path, why: `kept: ${busy}${was && /^ffa-/i.test(path.basename(was)) ? await putBack() : ''}` });
      return;
    }
    // Half removed already, or a cargo target's units and a scene archive: none of them lends anything, but for leftoverOf's.
    const lent = was ? await guard.borrowers?.of(it.path, was) : undefined;
    if (lent?.by.length) {
      out.failed.push({ path: it.path, why: `kept: ${lent.why}${await putBack()}` });
      return;
    }
    const kept = was ? lent?.why : it.rule === 'leftover' || it.members || it.archiveAt !== undefined ? undefined : await borrowed();
    if (kept === AFTER_BORROWERS) return;
    if (kept) {
      out.failed.push({ path: it.path, why: `kept: ${kept}` });
      return;
    }
    // w11194: asked again once it is renamed, when no new clone can borrow from it under its name any more; the size walk took time.
    const ask: BusyNow | undefined = !it.saidDone ? busyNow : async (x) => (x.movedTo ? (await guard.borrowers?.of(x.movedTo, x.path))?.why : undefined) ?? (await busyNow?.(x));
    const gone = await guard.deleting?.(it).catch(() => undefined);
    if (await removeRenamed(it, out, failedLeftovers, ask, guard.unlock, guard.testRoot)) gone?.();
  });
  await failedLeftovers?.save();
  return out;
}

/** The removals in flight in this process, by normalized path (w6166). */
const removing = new Map<string, Promise<boolean>>();
const removalKey = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const atOrInside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/**
 * Measure `it.path`, rename it to `<name>.ffclean-<n>` (renameAway: one suffix at most) and delete that, adding the outcome to `out`. The rename
 * fails on Windows while a file inside is open, so an entry in use is skipped whole. Returns whether it went.
 *
 * One removal of a path at a time in this process (w6166): on Windows, two fs.promises.rename calls of one directory at the same
 * moment both return ok (measured on BEAST, w6161: 10 of 10 trials), so the w6044 alone step and a pass's later step removing one
 * released ffu target at once both counted it removed, with its full bytes. A removal of a path that is, or is inside, one in
 * flight waits for that one and counts nothing (neither removed nor failed); a removal of a folder that holds one in flight waits
 * for it first. The check and the claim are one synchronous step, so a third removal at the same moment sees the first.
 */
export async function removeRenamed(it: CleanupItem, out: CleanupRun, failedLeftovers?: FailedLeftoverCache, busyNow?: BusyNow, unlock?: Unlock, testRoot?: string): Promise<boolean> {
  const key = removalKey(it.path);
  for (const [k, p] of removing) {
    if (!atOrInside(key, k)) continue;
    await p.catch(() => false);
    return true;
  }
  const below = [...removing].filter(([k]) => atOrInside(k, key)).map(([, p]) => p);
  const run = (async () => {
    await Promise.allSettled(below);
    return removeRenamedNow(it, out, failedLeftovers, busyNow, unlock, testRoot);
  })();
  removing.set(key, run);
  try {
    return await run;
  } finally {
    if (removing.get(key) === run) removing.delete(key);
  }
}

type BusyNow = (it: CleanupItem) => Promise<string | undefined>;
/** An item inside a slot or runner that may be busy: the check before the size walk is too old by the rename, so it is asked again (w10356, w10361), as a slot's whole target is (w10337). */
const NESTED_RULE = 'ffu-slot-nested-target';
const RECHECK_RULES = new Set([NESTED_RULE, 'ffu-runner-temp', 'ffu-slot-gone-target', 'old-tool-copy', 'small-leaving', 'leftover', ...PLAYER_BUILD_RULES]);
/**
 * w11194: in the temp folder of a worker that may come back while a pass works through its list, whatever the rule. Not what a rule
 * takes from a running or waiting worker by design (inSession), but for the bulk of a finished one. An ffu slot lies in none: it has its own checks.
 */
const inWorkerTemp = (it: CleanupItem, testRoot?: string) => !it.ffuSlot && (!it.inSession || it.rule === 'finished-session-bulk') && /(^|[\\/])ffa-[^\\/]/i.test(belowTestRoot(it.path, testRoot));
/** `p` below the tests' folder (CleanupGuard.testRoot); whole without one, or outside it. */
function belowTestRoot(p: string, testRoot?: string): string {
  if (testRoot === undefined) return p;
  const [n, r] = [norm(p), norm(testRoot)];
  return n.startsWith(r + '/') ? n.slice(r.length + 1) : p;
}
/** What the clean-up says of a worker that has not counted as closed for long enough (w11194), before the minutes. */
export const CLOSED_LATELY = 'its worker counts as closed for less than';
const askAgain = async (it: CleanupItem, busyNow?: BusyNow) => (busyNow ? await busyNow(it).catch((e) => `the re-check failed (${(e as Error).message})`) : undefined);

const PUT_BACK_TRIES = 4;
const PUT_BACK_MS = 300;

/**
 * w11194: `doomed` back under its name `p`. When its worker's start made that folder again, each entry goes back to its old place,
 * where the worker and the clones that borrow from it look for it; one whose place is taken goes into `before-clean-up-<n>` beside
 * it. What was done, or undefined when something is still under the renamed copy's name; PACK_MARK then stays with it, for nothing else
 * keeps that copy from its delete.
 */
export async function putBackInto(p: string, doomed: string): Promise<string | undefined> {
  const there = (x: string) => fs.promises.lstat(x).then(() => true, (e) => (e as NodeJS.ErrnoException).code !== 'ENOENT');
  const move = (from: string, to: string) => safeRename(from, to).then(() => true, () => false);
  await fs.promises.rmdir(p).catch(() => {});
  const unmark = (dir: string) => fs.promises.rm(path.join(dir, PACK_MARK), { force: true }).catch(() => {});
  if (!(await there(p))) {
    if (!(await move(doomed, p))) return undefined;
    await unmark(p);
    return 'put back after its rename';
  }
  for (const n of await fs.promises.readdir(doomed).catch(() => [])) if (n !== PACK_MARK && !(await there(path.join(p, n)))) await move(path.join(doomed, n), path.join(p, n));
  if ((await fs.promises.readdir(doomed).catch(() => [''])).every((n) => n === PACK_MARK)) await unmark(doomed);
  await fs.promises.rmdir(doomed).catch(() => {});
  if (!(await there(doomed))) return 'its folder was made again, and what was in it is put back there';
  const into = path.join(p, `before-clean-up-${Date.now()}`);
  if (!(await move(doomed, into))) return undefined;
  await unmark(into);
  return `its folder was made again, and what was in it is put back there, or in ${into} where the name was taken`;
}

/**
 * w10337, w10356: a released ffu slot's target, or a busy slot's nested one, is asked about once more after its rename, while the
 * delete can still be called off: a worker that took the slot, or a program that started from the folder, after the last look gets
 * it back under its name. One that starts later finds no folder and builds its own. Why it was kept, or undefined when the renamed
 * copy may go.
 */
async function putBackIfUsed(it: CleanupItem, doomed: string, busyNow?: BusyNow, testRoot?: string): Promise<string | undefined> {
  if (doomed === it.path) return undefined;
  const mayHoldFiles = inWorkerTemp(it, testRoot) || PLAYER_BUILD_RULES.has(it.rule);
  const busy = await askAgain({ ...it, movedTo: doomed }, busyNow);
  if (!busy) return undefined;
  // w11194: a scanner may hold a file in it for a moment, so it is tried a few times.
  for (let i = 0; (it.saidDone || mayHoldFiles) && i < PUT_BACK_TRIES; i++) {
    if (i) await new Promise((r) => setTimeout(r, PUT_BACK_MS));
    const back = await putBackInto(it.path, doomed);
    if (back) return `kept: ${busy} (${back})`;
  }
  // w11679: what keeps it now (a file no repository has, an edit) is not asked of a leftover, so no later pass may take it for one.
  if (mayHoldFiles) await fs.promises.writeFile(path.join(doomed, PACK_MARK), '', { flag: 'wx' }).catch(() => {});
  // Made again in this moment: the copy may still be what the program runs from, so it stays for a later pass to judge.
  if (await fs.promises.lstat(it.path).catch(() => undefined)) return `renamed, not deleted: ${busy}, and its folder was made again`;
  try {
    await safeRename(doomed, it.path);
    if (mayHoldFiles) await fs.promises.rm(path.join(it.path, PACK_MARK), { force: true }).catch(() => {});
    return `kept: ${busy} (put back after its rename)`;
  } catch (e) {
    // Never deleted here: made again in this moment, or refused. The renamed copy goes as a leftover on a later pass.
    return `renamed, not deleted: ${busy}, and it could not be put back (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
  }
}

async function removeRenamedNow(it: CleanupItem, out: CleanupRun, failedLeftovers?: FailedLeftoverCache, busyNow?: BusyNow, unlock?: Unlock, testRoot?: string): Promise<boolean> {
  if (it.members) return removeMembers(it, out, busyNow, MEMBERS_RECHECK_MS, testRoot);
  // A dead FUSE mount inside comes off first (EBUSY otherwise); a live one refuses the entry whole (w5276).
  const mounts = await clearDeadMounts(it.path);
  if (mounts.live) {
    out.failed.push({ path: it.path, why: `refused: a live mount inside (${mounts.live}); clean-up never deletes through a mount` });
    return false;
  }
  const bytes = await sizeOf(it.path);
  const nested = it.rule === NESTED_RULE;
  const recheck = RECHECK_RULES.has(it.rule) || inWorkerTemp(it, testRoot) || !!it.ffuSlot || !!it.saidDone;
  const busy = recheck ? await askAgain(it, busyNow) : undefined;
  if (busy) {
    out.failed.push({ path: it.path, why: `kept: ${busy}` });
    return false;
  }
  // Its removal must not read as a build's write to the slot's target (w8623).
  const times: FolderTimes = new Map();
  if (nested) await rememberFolderTime(it.path, times);
  let doomed = it.path;
  try {
    if (it.link) {
      if (!isLink(it.path)) {
        out.failed.push({ path: it.path, why: 'kept: it is no link any more' });
        return false;
      }
      await journaled({ path: it.path, bytes: 0, rule: it.rule, why: it.why }, async () => {
        if (workersReach(it.path)) await fencedFiles([{ op: 'remove', path: it.path }]);
        else removeLink(it.path);
      }, true);
      out.removed.push({ path: it.path, bytes: 0, rule: it.rule, why: it.why });
      return true;
    }
    // A scene archive is one file: unlinked where it is, so it either goes whole or stays whole, never a renamed half (w10378).
    if (it.archiveAt !== undefined) {
      await journaled({ path: it.path, bytes, rule: it.rule, why: it.why }, () => safeUnlink(it.path), true);
      out.removed.push({ path: it.path, bytes, rule: it.rule, why: it.why });
      out.bytes += bytes;
      return true;
    }
    // One `.ffclean-<n>` suffix at most: a leftover, or a name that already carries one, goes where it is (w5268).
    if (it.rule !== 'leftover') doomed = await renameAway(it.path, Date.now(), unlock);
  } catch (e) {
    // Already gone (an item inside one removed earlier in the pass, or planned twice): neither failed nor freed (w5284).
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true;
    out.failed.push({ path: it.path, why: `in use${/^(?:EPERM|EACCES)$/.test((e as NodeJS.ErrnoException).code ?? '') ? ', or its rights refuse it' : ''} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` });
    return false;
  }
  const used = recheck ? await putBackIfUsed(it, doomed, busyNow, testRoot) : undefined;
  if (used) {
    if (nested) {
      await noteOurDelete(it.path, times);
      await restoreFolderTimes(times);
    }
    out.failed.push({ path: it.path, why: used });
    return false;
  }
  try {
    await journaled({ path: it.path, bytes, rule: it.rule, why: it.why }, () => removeTree(doomed, process.platform, unlock));
    if (nested) await noteOurDelete(it.path, times);
    await restoreFolderTimes(times);
    out.removed.push({ path: it.path, bytes, rule: it.rule, why: it.why });
    out.bytes += bytes;
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (failedLeftovers && (it.rule === 'leftover' || LEFTOVER.test(path.basename(doomed)))) {
      await failedLeftovers.noteFailure(doomed, code);
    }
    out.failed.push({ path: it.path, why: `partly removed (${code ?? (e as Error).message}); the rest next pass` });
    return false;
  }
}

/**
 * w8623: a member's folder's write time, read before the member is deleted, so removeMembers can put it back. Deleting an
 * entry moves its folder's write time, and the slot rules read those times as the last build (newestTopWrite): a sweep that
 * removed a few MB each low pass kept a released 23 GB target "written within the settle time" for good (measured, m3 slot2,
 * 2026-12-07 03:54Z to 04:17Z). `ours` is the time our own last delete left there: a folder that moved past it was written
 * by someone else (a build), and keeps that time.
 */
type FolderTimes = Map<string, { atime: Date; mtime: Date; ours?: number }>;
async function rememberFolderTime(member: string, times: FolderTimes): Promise<void> {
  const dir = path.dirname(member);
  if (times.has(dir)) return;
  const st = await fs.promises.lstat(dir).catch(() => undefined);
  if (st?.isDirectory()) times.set(dir, { atime: st.atime, mtime: st.mtime });
}
async function noteOurDelete(member: string, times: FolderTimes): Promise<void> {
  const t = times.get(path.dirname(member));
  if (t) t.ours = (await fs.promises.lstat(path.dirname(member)).catch(() => undefined))?.mtimeMs;
}
async function restoreFolderTimes(times: FolderTimes): Promise<void> {
  for (const [dir, t] of times) {
    if (t.ours === undefined) continue;
    const now = (await fs.promises.lstat(dir).catch(() => undefined))?.mtimeMs;
    if (now === t.ours) await fs.promises.utimes(dir, t.atime, t.mtime).catch(() => {});
  }
}

/**
 * w10337: a target's stale units are tens of thousands of entries and take many seconds to delete (measured: 40,000, 14 s), and a
 * worker may start a build in between. So the item is asked about again this long after the last answer, or RECHECK_REST times
 * what that answer took (a process list can take seconds on Windows): once in use, the rest stays.
 */
export const MEMBERS_RECHECK_MS = 1_000;
const RECHECK_REST = 5;

/** removeRenamed for an item with members: each member inside `it.path` goes on its own; one entry for the lot. */
export async function removeMembers(it: CleanupItem, out: CleanupRun, busyNow?: BusyNow, recheckMs = MEMBERS_RECHECK_MS, testRoot?: string): Promise<boolean> {
  let bytes = 0;
  let skipped = 0;
  let first = '';
  const keptNested: string[] = [];
  const times: FolderTimes = new Map();
  let nextAsk = Date.now() + recheckMs;
  let stopped: string | undefined;
  // One line for the lot (a target's stale units are tens of thousands), and one for each whole target nested in it.
  const journal = passJournal();
  let lot: number | undefined;
  let lotSaid = Date.now();
  const begins = async () => {
    if (journal) lot ??= await journal.begins({ path: it.path, bytes: 0, rule: it.rule, why: `${it.why}; ${it.members!.length} entries in it` });
  };
  for (const m of it.members ?? []) {
    if (!within(m, it.path) || norm(m) === norm(it.path)) continue;
    if (busyNow && Date.now() >= nextAsk) {
      const from = Date.now();
      stopped = await askAgain(it, busyNow);
      if (stopped) break;
      nextAsk = Date.now() + (recheckMs && Math.max(recheckMs, RECHECK_REST * (Date.now() - from)));
    }
    const st = await fs.promises.lstat(m).catch(() => undefined);
    if (!st) continue;
    await rememberFolderTime(m, times);
    const size = st.isDirectory() ? await sizeOf(m) : st.size;
    try {
      if (st.isDirectory()) {
        const live = (await clearDeadMounts(m)).live;
        if (live) throw new Error(`a live mount inside (${live})`);
        const busy = it.recheck?.includes(m) ? await askAgain({ path: m, rule: NESTED_RULE, why: it.why }, busyNow) : undefined;
        if (busy) throw new Error(`kept: ${busy}`);
        const doomed = await renameAway(m);
        const used = it.recheck?.includes(m) ? await putBackIfUsed({ path: m, rule: NESTED_RULE, why: it.why }, doomed, busyNow, testRoot) : undefined;
        if (used) {
          await noteOurDelete(m, times);
          throw new Error(used);
        }
        await begins();
        if (it.recheck?.includes(m)) await journaled({ path: m, bytes: size, rule: NESTED_RULE, why: it.why, inside: true }, () => removeTree(doomed));
        else await removeTree(doomed);
      } else {
        await begins();
        await safeUnlink(m);
      }
      bytes += size;
      if (lot !== undefined && Date.now() - lotSaid >= 1_000) {
        lotSaid = Date.now();
        journal!.ends(lot, 'part', bytes);
      }
      await noteOurDelete(m, times);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // gone meanwhile (w5284)
      skipped++;
      if (it.recheck?.includes(m)) keptNested.push(path.basename(m));
      first ||= `${m}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`;
    }
  }
  await restoreFolderTimes(times);
  if (lot !== undefined) journal!.ends(lot, bytes ? 'gone' : skipped ? 'part' : 'stayed', bytes);
  if (bytes) {
    // The plan's line names the nested targets it meant to take: say which ones stayed (w10356).
    out.removed.push({ path: it.path, bytes, rule: it.rule, why: keptNested.length ? `${it.why}; kept after all: ${keptNested.join(', ')}` : it.why });
    out.bytes += bytes;
  }
  // Enough went, or the rule was turned off: the rest stays by design, no failure (runCleanup).
  if (stopped && stopped !== SPACE_BACK && stopped !== TURNED_OFF) out.failed.push({ path: it.path, why: `kept the rest: ${stopped}` });
  if (skipped) out.failed.push({ path: it.path, why: `${skipped} of ${it.members!.length} entries in use or not removable (first: ${first}); the next pass tries again` });
  return bytes > 0;
}

/** w8623: one entry's size walk in biggestConsumers has this long: it then answers with what it counted, or, stuck in a read, is left out. */
export const CONSUMER_SIZE_MS = 30_000;
/**
 * The biggest folders and files where scratch collects (the home folder's and LocalAppData's children, the
 * temp folders, files at the drive roots such as a VHDX), for a notice that clean-up could not free enough.
 * Stops measuring after `budgetMs`; unmeasured entries are left out. w8623: the walks are bounded (homeWalk.ts): a root's
 * entries by homeWalkEntries, each entry's size by boundedSizes (CONSUMER_SIZE_MS each, the budget in all; a slow walk
 * stops itself 2 s before and answers with what it counted, so only a walk stuck in one read is left out), and the macOS
 * privacy-guarded media libraries are never opened. The files at the drive roots are read as before. On m3 on 2026-12-06 the low pass of 18:06Z stood 145 min after its
 * last step, until a restart: this walk of ~ and ~/Library awaited each entry's unbounded sizeOf, and every later pass
 * answered "already running". With a Windows install folder (`root`), only its
 * drive is measured: the install folder's children, the agents' temp and files at that drive's root, never C: or the home
 * folder on it (w1755, lothsahn, 2026-10-22: "You need to only look at v:.  Stop messing with my c:").
 */
export async function biggestConsumers(env: CleanupEnv, extra: string[] = [], opts: { top?: number; budgetMs?: number; root?: string } = {}): Promise<{ path: string; bytes: number }[]> {
  const deadline = Date.now() + (opts.budgetMs ?? 120_000);
  const j = (...a: string[]) => P(a[0]).join(...a);
  const win = env.platform === 'win32' && !!installDrive(opts.root);
  const keep = (p: string) => !win || onInstallDrive(p, opts.root);
  const roots = [env.home, env.tmp, env.agentTemp, env.localAppData, env.platform === 'darwin' ? j(env.home, 'Library') : undefined, env.platform === 'darwin' ? j(env.home, 'Library', 'Caches') : undefined, win ? opts.root : undefined]
    .filter((x): x is string => !!x)
    .filter(keep);
  extra = extra.filter(keep);
  const rootFiles = [...new Set([win ? opts.root! : env.home, ...extra].map((p) => P(p).parse(P(p).resolve(p)).root))];
  const seen = new Set(roots.map(norm));
  const out: { path: string; bytes: number }[] = [];
  for (const r of rootFiles) {
    try {
      for (const e of await fs.promises.readdir(r, { withFileTypes: true })) if (e.isFile()) out.push({ path: path.join(r, e.name), bytes: (await fs.promises.stat(path.join(r, e.name))).size });
    } catch {
      // unreadable root
    }
  }
  const homes = [env.home];
  const guarded = (d: string) => guardedMediaFolder(d, homes, env.platform);
  const whole = new Set(extra);
  const todo = extra.map((x) => ({ path: x, why: '' }));
  for (const r of [...new Set(roots)]) {
    if (Date.now() > deadline) break;
    for (const e of await homeWalkEntries(r, { roots: homes, platform: env.platform })) {
      const p = path.join(r, e.name);
      // A root measured on its own is not counted again inside its parent.
      if (seen.has(norm(p)) || guarded(p)) continue;
      todo.push({ path: p, why: '' });
    }
  }
  const sized = await boundedSizes(
    todo,
    (p, stop) => {
      const until = Math.min(Date.now() + CONSUMER_SIZE_MS - 2_000, deadline);
      return sizeOf(p, whole.has(p) ? undefined : 500_000, undefined, { skip: guarded, stop: () => stop() || Date.now() > until });
    },
    {
    ms: CONSUMER_SIZE_MS,
    stepMs: Math.max(1, deadline - Date.now()),
      what: 'the biggest-consumers scan',
    },
  );
  for (const x of sized) if (!x.why) out.push({ path: x.path, bytes: x.bytes });
  return out.sort((a, b) => b.bytes - a.bytes).slice(0, opts.top ?? 8);
}

/** What a plan would remove, measured, removing nothing: a dry run's answer. */
export async function sizePlan(items: CleanupItem[]): Promise<NonNullable<CleanupRun['planned']>> {
  const out: NonNullable<CleanupRun['planned']> = [];
  for (const it of items) {
    let bytes = 0;
    if (it.members) for (const m of it.members) bytes += await sizeOf(m);
    else bytes = await sizeOf(it.path);
    out.push({ path: it.members ? `${it.path} (${it.members.length} entries inside)` : it.path, bytes, rule: it.rule, why: it.why, ...(it.hold ? { hold: it.hold } : {}) });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

// ---------------------------------------------------------------- the log

/**
 * Append one pass to `<dir>/cleanup-log.jsonl` (kept under ~5 MB: past it the log is copied to .1 and emptied). The roll
 * keeps the file itself (w5957): workers' fences give it back (server/daemonReads.ts FENCE_FILE_WRITERS), and a
 * renamed-away log would leave a new file they cannot read.
 */
export function appendCleanupLog(dir: string, entry: object) {
  try {
    const file = path.join(dir, 'cleanup-log.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024) {
      fs.copyFileSync(file, `${file}.1`);
      fs.truncateSync(file, 0);
    }
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch {
    // the log is best-effort; the summary still reaches system_status
  }
}

/** The stale-output rules' last turn, kept in `<dir>/cleanup-state.json` (CleanupRunnerDeps.staleAt). */
export function staleAtFile(dir: string): { load(): number | undefined; save(at: number): void } {
  const file = path.join(dir, 'cleanup-state.json');
  return {
    load: () => {
      try {
        const at = Date.parse(JSON.parse(fs.readFileSync(file, 'utf8')).staleAt);
        return Number.isFinite(at) ? at : undefined;
      } catch {
        return undefined;
      }
    },
    save: (at) => {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ staleAt: new Date(at).toISOString() }));
      } catch {
        // best-effort: the turn is then counted from this start
      }
    },
  };
}

/**
 * The pass in flight, kept in `<dir>/cleanup-pass.json` (w5795): written when a pass starts and removed when it ends, so a
 * daemon start that finds it knows the last pass was cut off (a restart, a crash, an update) before it removed anything.
 */
export function passMarkerFile(dir: string): NonNullable<CleanupRunnerDeps['marker']> {
  const file = path.join(dir, 'cleanup-pass.json');
  return {
    load: () => {
      try {
        const m = JSON.parse(fs.readFileSync(file, 'utf8'));
        const at = Date.parse(m.startedAt);
        if (!Number.isFinite(at) || typeof m.trigger !== 'string') return undefined;
        const stepAt = Date.parse(m.stepAt);
        const done = m.done && typeof m.done === 'object' ? Object.fromEntries(Object.entries(m.done).filter(([, v]) => typeof v === 'number')) as Record<string, number> : undefined;
        const soFar = m.soFar && typeof m.soFar.removed === 'number' && typeof m.soFar.bytes === 'number' ? { removed: m.soFar.removed, bytes: m.soFar.bytes } : undefined;
        return {
          startedAt: at,
          trigger: m.trigger,
          ...(typeof m.step === 'string' && Number.isFinite(stepAt) ? { step: m.step, stepAt } : {}),
          ...(done && Object.keys(done).length ? { done } : {}),
          ...(soFar ? { soFar } : {}),
          ...(m.stale === true ? { stale: true } : {}),
          ...(m.low === true ? { low: true } : {}),
          ...(m.critical === true ? { critical: true } : {}),
          ...(typeof m.ownAt === 'number' && Number.isFinite(m.ownAt) ? { ownAt: m.ownAt } : {}),
        };
      } catch {
        return undefined;
      }
    },
    save: (m) => {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          file,
          JSON.stringify({
            startedAt: new Date(m.startedAt).toISOString(),
            trigger: m.trigger,
            pid: process.pid,
            ...(m.step && m.stepAt !== undefined ? { step: m.step, stepAt: new Date(m.stepAt).toISOString() } : {}),
            ...(m.done ? { done: m.done } : {}),
            ...(m.soFar ? { soFar: m.soFar } : {}),
            ...(m.stale ? { stale: true } : {}),
            ...(m.low ? { low: true } : {}),
            ...(m.critical ? { critical: true } : {}),
            ...(m.ownAt !== undefined ? { ownAt: m.ownAt } : {}),
          }),
        );
      } catch {
        // best-effort: a cut-off pass then goes unreported
      }
    },
    clear: () => {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // best-effort
      }
    },
  };
}

type LogOff = (line: string) => void;
const unkept = (log: LogOff, what: string) => (e: Error) => log(`clean-up: ${what} could not be kept: ${e.message} (w11127)`);

/** passMarkerFile for the daemon: written and cleared on the small-file thread, in order (w11127: one write held BEAST's daemon for 6.8 s).
 * The thread never makes `dir`: a late write must not bring back a removed one. */
export function passMarkerOffLoop(dir: string, log: LogOff): NonNullable<CleanupRunnerDeps['marker']> {
  return {
    load: passMarkerFile(dir).load,
    save: (m) => void startCheck('notes', 'savePassMarker', dir, m).catch(unkept(log, 'the pass in flight')),
    clear: () => void startCheck('notes', 'clearPassMarker', dir).catch(unkept(log, 'the end of the pass')),
  };
}

/**
 * staleAtFile for the daemon, written on the small-file thread. The first one of a new install is written at once, with its
 * folder: the read fence's label pass goes by which of the daemon's files are there.
 */
export function staleAtOffLoop(dir: string, log: LogOff): ReturnType<typeof staleAtFile> {
  const file = staleAtFile(dir);
  let first = false;
  return {
    load: () => {
      const at = file.load();
      first = at === undefined;
      return at;
    },
    save: (at) => {
      if (first) file.save(at);
      else void startCheck('notes', 'saveStaleAt', dir, at).catch(unkept(log, "the stale rules' last turn"));
      first = false;
    },
  };
}

/** appendCleanupLog on the small-file thread, one entry after the other (w11127: one append took 7.6 s). `make`: a missing folder is
 * made (the portal's, one per machine); else nothing is written there (the daemon's own folder, gone). */
export function appendCleanupLogOffLoop(dir: string, entry: object, log: LogOff, make = false): void {
  void startCheck('notes', 'appendCleanupLog', dir, JSON.parse(JSON.stringify(entry)) as object, make).catch(unkept(log, "a pass's log entry"));
}

/** A pass in flight as passMarkerFile keeps it: when and why it started, the step it is in, and the steps it has done. */
export interface PassMarker {
  startedAt: number;
  trigger: string;
  /** The step in flight (cleanupPass's phase names, or the daemon's own) and when it began. */
  step?: string;
  stepAt?: number;
  /** The steps done so far, in ms. */
  done?: Record<string, number>;
  /** What the pass had removed by then (w5795: each step's plan goes as soon as it is planned). */
  soFar?: PassSoFar;
  /** w9569: pass flags preserved so a resumed pass after a restart finishes the same low/stale/critical scope. */
  stale?: boolean;
  low?: boolean;
  critical?: boolean;
  /** When the daemon's own steps, before cleanupPass's, last began (w11194). */
  ownAt?: number;
  /** What it deleted, and what the passes it resumed did (w11635, cleanupJournal.ts); set when a start finds the pass cut off, not kept in the marker. */
  deleted?: JournalItem[];
}

/** w11635: a cut-off pass's log entry names this many deletes, the biggest first. */
export const CUT_OFF_NAMES = 1_000;

/** w9569: a cut-off pass marker newer than this is resumed on the next pass after a daemon restart. */
export const RESUME_MAX_AGE_MS = 2 * 60 * 60_000;

/** w11194: a resumed pass does the daemon's own steps again once they are this old: on BEAST updates cut every pass off in one long later step, and no clone had its turn. */
export const OWN_STEPS_MS = 30 * 60_000;

/** What a resumed pass carries forward from a cut-off marker (w9569). */
export interface PassResume {
  done: Record<string, number>;
  soFar?: PassSoFar;
  /** The daemon's own steps are due again (OWN_STEPS_MS). */
  own?: true;
}

/** What a pass has removed so far: items and bytes. */
export interface PassSoFar {
  removed: number;
  bytes: number;
}

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/** The words for a pass a daemon start found cut off (passMarkerFile): with the step it was in, and the steps it had done. */
export function describeCutOff(m: PassMarker, now: number): string {
  const min = minutes(now - m.startedAt);
  const step = m.step && m.stepAt !== undefined ? `, in its ${m.step} step (${minutes(now - m.stepAt)} min in it)` : '';
  const done = m.done && Object.keys(m.done).length ? `; steps done before: ${Object.entries(m.done).map(([k, v]) => `${k} ${minutes(v)} min`).join(', ')}` : '';
  const gone = m.soFar?.removed
    ? `it had removed ${m.soFar.removed} item${m.soFar.removed === 1 ? '' : 's'} (${(m.soFar.bytes / 2 ** 30).toFixed(1)} GB) by then`
    : 'it had removed nothing by then';
  return `clean-up: the previous ${m.trigger} pass, started ${new Date(m.startedAt).toISOString().slice(0, 16).replace('T', ' ')}Z, was cut off ${min} min later${step}, before it finished: ${gone}${done} (w5795)`;
}

/**
 * w8603: the clean-up history entry for a pass a restart cut off, for the machine's cleanup-log.jsonl and the portal's
 * (portal_logs cleanup). Before w8603 only the machine's own log had it, with removed 0 whatever the pass had removed, so
 * from the portal a machine whose passes a deploy restart cut off showed no pass at all (m5 and m3, 2026-12-06). It
 * carries the step the pass was in, how long it ran, the steps it had finished and what it had removed by then,
 * and (w11635) names each item, at most CUT_OFF_NAMES, with `removedMore` for those it leaves out.
 */
export function cutOffEntry(m: PassMarker, now: number): Record<string, unknown> {
  const named = boundedDeletes(m.deleted ?? [], CUT_OFF_NAMES);
  // Counted in the marker and in no journal (its disk took no line).
  const more = named.more + Math.max(0, (m.soFar?.removed ?? 0) - endedOf(m.deleted ?? []).removed);
  return {
    at: new Date(now).toISOString(),
    trigger: m.trigger,
    cutOff: true,
    startedAt: new Date(m.startedAt).toISOString(),
    passMs: Math.max(0, now - m.startedAt),
    ...(m.step ? { cutOffStep: m.step } : {}),
    ...(m.step && m.stepAt !== undefined ? { cutOffStepMs: Math.max(0, now - m.stepAt) } : {}),
    ...(m.done && Object.keys(m.done).length ? { phasesMs: m.done } : {}),
    removed: m.soFar?.removed ?? 0,
    freedBytes: m.soFar?.bytes ?? 0,
    ...(named.items.length ? { removedAll: named.items } : {}),
    ...(more ? { removedMore: more } : {}),
    text: describeCutOff(m, now),
  };
}

/** For the log entry of a pass that resumed one: what that one had deleted (w11635). */
function earlierDeletes(resume: PassMarker | undefined): Record<string, unknown> {
  const { items, more } = boundedDeletes(resume?.deleted ?? [], CUT_OFF_NAMES);
  return { ...(items.length ? { earlierAll: items } : {}), ...(more ? { earlierMore: more } : {}) };
}

/** The deletes that ended, as a pass counts them. */
function endedOf(items: readonly JournalItem[]): PassSoFar {
  const ended = items.filter((x) => !x.part && !x.inside);
  return { removed: ended.length, bytes: ended.reduce((n, x) => n + x.bytes, 0) };
}

// ---------------------------------------------------------------- the runner

const GB = 1024 ** 3;
/** While below the soft threshold, a pass at most this often (a pass that cannot help should not hammer the disk). */
export const LOW_PASS_MINUTES = 15;
/** w10337: after a pass ends, a refusal starts no other for this long. */
export const ROOM_PASS_GAP_MINUTES = 5;

/**
 * The soft threshold a volume is judged by (w1918): the setting, but at most a quarter of the volume's size and never below the
 * clean-up line (CLEANUP_SOFT_GB_DEFAULT, 20 GB: w1951 kept the floor there, above the guard's 15 GB warn, so clean-up still
 * starts before the guard refuses work). LothLaptop's empty 80 GB Dev Drive had 76.9 GB free, under the 80 GB
 * default, and its clean-up said every 15 minutes that it could not free enough, with nothing there to free. A Dev Drive sized
 * by the installer (scripts/worker/devdrive.ts defaultMaxGB, w1910) keeps 20 GB free at its fullest, so a quarter of it is a
 * line it crosses only once it is mostly full. Unknown size: the setting.
 */
export function softFreeBytes(softFreeGB: number, totalBytes: number | undefined): number {
  const set = softFreeGB * GB;
  if (!totalBytes || totalBytes <= 0) return set;
  return Math.min(set, Math.max(CLEANUP_SOFT_GB_DEFAULT * GB, Math.floor(totalBytes / 4)));
}
/** w10337: a small drive's FFU line stays this far above the floor, however little a quarter of the drive is. */
export const ROOM_LINE_MARGIN_GB = 5;
/** w10337: between the soft threshold and the FFU line, a pass that freed less than this is repeated only this often. */
export const ROOM_PASS_WORTH_BYTES = GB;
export const ROOM_IDLE_PASS_MINUTES = 60;
/** w9235: on a paused machine a low-space pass is repeated only this often, or sooner once free space fell by PAUSED_FALL_BYTES. */
export const PAUSED_LOW_PASS_MINUTES = 60;
export const PAUSED_FALL_BYTES = GB;
/** The free space under which a pass runs early and by the low rules: the soft threshold, or the FFU line above it (w10337). */
export function passLineBytes(s: { softFreeGB: number; room?: { lineGB: number; floorGB: number } }, totalBytes: number | undefined): number {
  const soft = softFreeBytes(s.softFreeGB, totalBytes);
  if (!s.room) return soft;
  const line = s.room.lineGB * GB;
  const fit = totalBytes && totalBytes > 0 ? Math.min(line, Math.max((s.room.floorGB + ROOM_LINE_MARGIN_GB) * GB, Math.floor(totalBytes / 4))) : line;
  return Math.max(soft, fit);
}
/**
 * The free space below which a timed run no longer defers a clean-up pass (w3700): the pool's disk_warn_gb, where the host
 * guard stops new editors and agents, plus 5 GB, so the pass starts before the guard trips. Unknown warn line: 20 GB.
 */
export function cleanupHoldFloorGB(diskWarnGB: number | undefined): number {
  return (diskWarnGB ?? 15) + 5;
}

/** A notice that clean-up cannot get above the soft threshold repeats at most this often while it stays so. */
export const NOTICE_REPEAT_HOURS = 24;
/** w8623: each measurement the runner makes after the pass (stale libraries, biggest consumers) has this long. */
export const AFTER_PASS_MS = 5 * 60_000;

export interface CleanupSettings {
  /** A pass this often (0: only when free space is low). */
  everyMinutes: number;
  /** Below this much free space on any watched volume: a pass every LOW_PASS_MINUTES, and the 'low' rules. */
  softFreeGB: number;
  /**
   * w10337: a computer with ffu slots starts low passes under `lineGB` already, so placement never refuses FFU work (under
   * `floorGB`) for what they hold. Only passes go by it: people, the disk meter and other steps are told of the soft threshold alone.
   */
  room?: { lineGB: number; floorGB: number };
  /**
   * Below this much free space a pass is critical (its 'critical' rules count: a live Unity cache, the last resort), as a
   * 'critical' trigger is. Absent: only that trigger (the portal's host, hostHealth.ts criticalFreeGB).
   */
  criticalFreeGB?: number;
  /** Stale build and run output (server/staleOutput.ts, w459): its own schedule; absent: never looked at. */
  staleOutput?: StaleOutputSettings;
  /** w11762: `on` lets a low pass run the stale rules for rebuildable caches though staleOutput is off (server/rebuildableCaches.ts). */
  rebuildableCaches?: RebuildableCachesMode;
}

/** What one pass covers: the stale-output rules too (their daily turn, low space, asked), and whether it only plans. */
export interface PassOptions {
  stale: boolean;
  dryRun: boolean;
  /** Below the critical line (CleanupSettings.criticalFreeGB, or a 'critical' trigger): the last-resort rules too. */
  critical?: boolean;
  /**
   * A step of the pass begins (w5795): its name and the steps done so far, in ms. The runner keeps them in the pass marker,
   * so a pass a restart cuts off says which step held it.
   */
  step?(name: string, done: Record<string, number>, soFar?: PassSoFar): void;
  /** w9569: steps already completed before a restart cut off the previous pass, so the resumed pass skips them. */
  resume?: PassResume;
  /** The daemon's own steps begin: a pass that resumes this one soon goes on with the later steps, so that neither keeps the other from its turn (OWN_STEPS_MS). */
  ownBegun?(): void;
}

/**
 * Linux filesystem types (statfs's f_type, linux/magic.h) that live in RAM: tmpfs and ramfs. Ubuntu 26.04 mounts /tmp as
 * a tmpfs of half the RAM (its release notes): 1.9 GiB in the portal's 4 GiB VM, which the clean-up took for its disk and
 * reported "only 1.9 GB free" while the disk had 101 GB (w566).
 */
export const RAM_FS_TYPES: ReadonlySet<number> = new Set([0x01021994, 0x858458f6]);

/** One volume as the clean-up and the host guard read it. */
export interface VolumeStat {
  /** Bytes an unprivileged process may still write (bavail). */
  free: number;
  total: number;
  /** The filesystem type (statfs f_type); RAM_FS_TYPES are RAM, not disk. */
  type?: number;
  /** The device (stat's dev): two paths with the same one are on the same volume. */
  dev?: number;
}

export const isRamVolume = (s: Pick<VolumeStat, 'type'>) => s.type !== undefined && RAM_FS_TYPES.has(s.type);

/** statfs and stat of `p`, or undefined when it cannot be read. */
export async function volumeStat(p: string): Promise<VolumeStat | undefined> {
  try {
    const [s, st] = await Promise.all([fs.promises.statfs(p), fs.promises.stat(p)]);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize, type: s.type, dev: st.dev };
  } catch {
    return undefined;
  }
}

export interface CleanupRunnerDeps {
  settings(): CleanupSettings;
  /**
   * Judge each pass by softFreeBytes (w1918): the soft threshold at most a quarter of the fullest volume's size. A machine's
   * daemon sets it (its threshold is the portal's one default for every machine, whatever its drive); the portal's own host
   * keeps the number set for it.
   */
  fitSoftToVolume?: boolean;
  /**
   * The disk clean-up keys off: the volumes that hold the home folder, the data and whatever else is watched. The fullest
   * one is its free space, the soft threshold's and the low-space mode's measure; a RAM-backed one never counts (w566).
   */
  diskPaths(): string[];
  /**
   * Temp folders (the system's, the agents'): reported apart, labelled RAM or disk, and never taken for the disk: a tmpfs
   * there is RAM, and a temp volume of its own says nothing about the disk the data is on (w566). One on a disk volume
   * is not listed again.
   */
  tempPaths?(): string[];
  statfs(p: string): Promise<VolumeStat | undefined>;
  /** One pass: plan and remove (`low`: below the soft threshold); `opts.dryRun`: plan only. */
  pass(low: boolean, opts: PassOptions): Promise<CleanupRun>;
  consumers(): Promise<{ path: string; bytes: number }[]>;
  /** What the pass found of closed workers' folders that can never be archived (w11707). */
  packs?(): ClosedPacks | undefined;
  /** For tests: AFTER_PASS_MS. */
  afterPassMs?: number;
  /**
   * When the stale-output rules last had their turn, kept on disk (readStaleAt/writeStaleAt): a computer whose app or
   * daemon restarts more often than once a day still gets its daily turn. Absent: in memory only.
   */
  staleAt?: { load(): number | undefined; save(at: number): void };
  /** The hour of day (0-23) at `ms` on this machine, for the nightly stale pass (tests pin it). Default: local time. */
  localHour?: (ms: number) => number;
  /** Unity Libraries worth reporting (staleUnityLibraries past the report age). */
  stale?(stop?: () => boolean): Promise<{ path: string; days: number }[]>;
  /** The pass's full record, for the log file. */
  log(entry: object): void;
  /**
   * Something on this machine that disk work would disturb (a timed run, whose legs measure the disk), in words, or undefined
   * (w3700). While it holds, a due pass waits, but only while the disk keeps `holdFloorGB` free: LothDesktop's V: fell from
   * 58.6 to 14 GB free with no pass from 16:23 to 18:18 UTC (2026-11-08), every one deferred behind a timed run that sat
   * queued and fetching for 96 minutes, and the host guard stopped every new editor and agent at 15 GB.
   */
  hold?(): string | undefined;
  /** Below this much free space a hold no longer defers a pass (the pool's disk_warn_gb + 5 GB). Absent: a hold always defers. */
  holdFloorGB?(): number | undefined;
  /**
   * w9235: the machine is paused. Only low space starts a pass then, at most every PAUSED_LOW_PASS_MINUTES while free space
   * holds; the hourly pass waits for the unpause.
   */
  paused?(): boolean;
  /** A pass a hold deferred, said once per held stretch (the clean-up log shows why no pass ran). */
  deferred?(why: string): void;
  /** The machine's worker install folder (w896): clean-up deletes only inside it; the notice says so. Absent: none (the portal's host). */
  root?(): string | undefined;
  /** The summary after every pass; `notice` only when clean-up could not get back above the soft threshold. */
  done(summary: CleanupSummary, notice?: string): void;
  now?(): number;
  /**
   * The pass in flight, kept on disk (passMarkerFile, w5795): a start that finds one says the last pass was cut off. Absent:
   * not tracked.
   */
  marker?: { load(): PassMarker | undefined; save(m: PassMarker): void; clear(): void };
  /** What the pass in flight deletes, named as it goes (w11635), so that the next start can say it of a pass cut off. Read only with `marker`. */
  journal?: DeleteJournal;
  /** A pass starts (not a dry run): said, so a pass a restart cuts off still shows in the log (w5795). */
  started?(trigger: CleanupSummary['trigger'], low: boolean): void;
  /** The words for a pass this start found cut off (describeCutOff), said once at construction. */
  cutOff?(text: string, m: PassMarker): void;
  /**
   * The released ffu slots' first step alone, at low (w6044 stage 3): run when a low trigger (a low-space tick, an asked or a
   * critical pass) meets a pass in flight that is not low, or (w8603, `duringLow`) a low one past its own first step. That pass's own first step ran at its start with the 7-day idle
   * rule, and it runs on for an hour or more (BEAST, 2026-11-26: hourly passes of 59 to 72 min back to back, so a low tick
   * and six asked passes were all dropped, while free space can swing 40 GB in minutes). `trigger` says which. Absent: none.
   */
  firstAlone?(trigger: CleanupSummary['trigger'], duringLow?: boolean, why?: string): Promise<unknown>;
  /** w11194: the second pass after the start comes this soon at the latest, where hourly passes are on. */
  secondPassMinutes?(): number;
}

/**
 * w8603: the steps a pass runs before and in its released ffu slots' first step (the daemon's own two, then cleanupPass's
 * first and firstSweep, each with its removal). A low pass in flight runs the first step alone beside it only once it is past them.
 */
export function beforeOrInFirstStep(name: string): boolean {
  return name === 'stray temp' || name === 'library seed' || /^ffu first/.test(name);
}

/** When to run a pass, and what to say about it. Shared by the host guard and the machine daemons. */
export class CleanupRunner {
  private lastPassAt = 0;
  /** Passes since the start (w11194: the second one may come sooner). */
  private passes = 0;
  /** When the last pass ended (w10337, forRoom). */
  private lastEndAt = -Infinity;
  /** The stale-output rules' last turn: their first comes a full interval after start, never right at a deploy. */
  private lastStaleAt: number;
  private noticeAt = 0;
  private running = false;
  /** The pass in flight is low (its first step took the released ffu slot targets at low already). */
  private runningLow = false;
  /** The last firstAlone, and whether one is in flight (w6044): at most one per LOW_PASS_MINUTES from a tick. */
  private aloneAt = 0;
  private aloneRunning = false;
  /** The first step alone in flight, which a new pass waits for before its own first step (w6142 review). */
  private aloneDone: Promise<void> | undefined;
  /** The pass in flight has decided whether it is low: before that, nothing runs alone beside it (w6142 review). */
  private lowDecided = false;
  /**
   * w8603: the pass in flight is past its own first step (its step callback named a later step). A low pass's first step
   * runs once, at its start; m3's low and asked passes then sat 51 and 62 min in their own step until a deploy restart cut
   * them off (2026-12-06 02:49-04:44Z), and nothing took a target released meanwhile. Past it, the first step runs alone
   * beside a low pass too, at most every LOW_PASS_MINUTES from a tick, counted from the pass's start.
   */
  private pastFirst = false;
  /** What deferred the last due pass, while it still does (said once). */
  private heldBy?: string;
  /** w9544: recent free-space samples (last 60 min) to trigger a low-space pass early when a disk fills fast. */
  private freeSamples: { at: number; freeBytes: number }[] = [];
  /** w9569: progress from a recent pass cut off by a daemon restart, consumed on the next non-dry pass. */
  private resumeFrom?: PassMarker;
  last?: CleanupSummary;

  private readonly d: CleanupRunnerDeps;

  constructor(deps: CleanupRunnerDeps) {
    this.d = deps;
    // Never right at a first start or a deploy: the first turn comes a full interval after the first start.
    const kept = deps.staleAt?.load();
    this.lastStaleAt = kept ?? this.now();
    if (kept === undefined) deps.staleAt?.save(this.lastStaleAt);
    const cut = deps.marker?.load();
    if (cut) {
      const deleted = deps.journal?.load(cut.startedAt) ?? [];
      if (deleted.length) {
        // The marker's count is of the last step's start.
        const ended = endedOf(deleted);
        cut.deleted = deleted;
        if (ended.removed) cut.soFar = { removed: Math.max(ended.removed, cut.soFar?.removed ?? 0), bytes: Math.max(ended.bytes, cut.soFar?.bytes ?? 0) };
      }
      deps.cutOff?.(describeCutOff(cut, this.now()), cut);
      deps.marker?.clear();
      const age = this.now() - cut.startedAt;
      if (age >= 0 && age <= RESUME_MAX_AGE_MS && (cut.stale || (cut.done && Object.keys(cut.done).length > 0))) {
        this.resumeFrom = cut;
      }
    }
  }

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }

  /** The disk's free space (its fullest volume, RAM never), and the temp volumes apart from it. */
  private async volumes(): Promise<{ free?: number; total?: number; path?: string; temp: NonNullable<CleanupSummary['temp']> }> {
    const disk: (VolumeStat & { path: string })[] = [];
    const temp: NonNullable<CleanupSummary['temp']> = [];
    const read = (p: string) => this.d.statfs(p).catch(() => undefined);
    for (const p of [...new Set(this.d.diskPaths())]) {
      const s = await read(p);
      if (!s) continue;
      if (isRamVolume(s)) temp.push({ path: p, freeBytes: s.free, totalBytes: s.total, ram: true });
      else disk.push({ ...s, path: p });
    }
    for (const p of [...new Set(this.d.tempPaths?.() ?? [])]) {
      const s = await read(p);
      if (!s) continue;
      const ram = isRamVolume(s);
      // On a disk volume already counted (the same device; without one, the same size and free space): not listed again.
      if (!ram && disk.some((d) => (s.dev !== undefined && d.dev !== undefined ? d.dev === s.dev : d.total === s.total && d.free === s.free))) continue;
      if (!temp.some((t) => t.path === p)) temp.push({ path: p, freeBytes: s.free, totalBytes: s.total, ram });
    }
    const fullest = disk.length ? disk.reduce((a, b) => (b.free < a.free ? b : a)) : undefined;
    return { free: fullest?.free, total: fullest?.total, ...(fullest ? { path: fullest.path } : {}), temp };
  }


  /** Record a free-space sample and trim samples older than 60 min (w9544). */
  private recordFree(freeBytes: number | undefined) {
    if (freeBytes === undefined) return;
    const now = this.now();
    this.freeSamples.push({ at: now, freeBytes });
    const cut = now - 60 * 60_000;
    while (this.freeSamples.length > 1 && this.freeSamples[0]!.at < cut) this.freeSamples.shift();
  }

  /**
   * w9544: true when recent free-space samples (at least 5 min apart, >= 2 GB drop) project that the disk will breach
   * `softBytes` within the next 60 minutes at the current fill rate.
   */
  projectedLow(freeBytes: number | undefined, softBytes: number): boolean {
    if (freeBytes === undefined || freeBytes < softBytes || this.freeSamples.length < 2) return false;
    const prev = this.freeSamples[this.freeSamples.length - 2]!;
    if (freeBytes >= prev.freeBytes) return false; // flat or rising: burst ended
    const now = this.now();
    const oldest = this.freeSamples[0]!;
    const dtMin = (now - oldest.at) / 60_000;
    if (dtMin < 5) return false;
    const drop = oldest.freeBytes - freeBytes;
    if (drop < 2 * GB) return false;
    const ratePerMin = drop / dtMin;
    return freeBytes - ratePerMin * 60 < softBytes;
  }

  /** Whether a pass is due now: `everyMinutes` since the last one, or LOW_PASS_MINUTES while below the soft threshold or filling fast toward it (w9544). */
  due(freeBytes: number | undefined, s = this.d.settings(), totalBytes?: number): 'hourly' | 'low-space' | undefined {
    const since = (this.now() - this.lastPassAt) / 60_000;
    const soft = softFreeBytes(s.softFreeGB, totalBytes);
    if (freeBytes !== undefined && (freeBytes < soft || this.projectedLow(freeBytes, soft)) && since >= LOW_PASS_MINUTES) return 'low-space';
    // w10337: under the FFU line alone, a pass that freed little is not repeated every 15 min while the floor itself holds.
    const idle = this.last !== undefined && (this.last.freedBytes ?? 0) < ROOM_PASS_WORTH_BYTES && !(s.room && freeBytes !== undefined && freeBytes < s.room.floorGB * GB);
    if (freeBytes !== undefined && freeBytes < passLineBytes(s, totalBytes) && since >= (idle ? ROOM_IDLE_PASS_MINUTES : LOW_PASS_MINUTES)) return 'low-space';
    // w11194: a closed worker's wait starts at the daemon's start, so the first pass finds none that is over.
    const every = this.passes === 1 ? Math.min(s.everyMinutes, this.d.secondPassMinutes?.() ?? Infinity) : s.everyMinutes;
    if (s.everyMinutes > 0 && since >= every) return 'hourly';
    return undefined;
  }

  private dueWhilePaused(trigger: 'hourly' | 'low-space', freeBytes: number | undefined): boolean {
    if (trigger !== 'low-space') return false;
    if (this.last?.freeBytes === undefined || freeBytes === undefined) return true;
    return freeBytes <= this.last.freeBytes - PAUSED_FALL_BYTES || this.now() - this.lastPassAt >= PAUSED_LOW_PASS_MINUTES * 60_000;
  }

  /** The periodic look (the host guard's tick, the daemon's timer). */
  /** A pass is running now (w6290: the busy ffu slots' re-check waits for it). */
  get inPass() {
    return this.running;
  }

  /**
   * w10337: FFU work was refused here for disk space: a low-space pass now rather than at the next tick that finds one due. Beside
   * a pass in flight only the first step may run (midPassLow's rules), a pass that ended minutes ago is not repeated, and a
   * timed run holds this one as it holds a tick's. Answers what it did, for the log.
   */
  async forRoom(): Promise<'ran' | 'running' | 'recent' | 'held'> {
    if (this.running) {
      await this.midPassLow();
      return 'running';
    }
    if (this.now() - this.lastEndAt < ROOM_PASS_GAP_MINUTES * 60_000) return 'recent';
    if (this.d.hold?.()) {
      const floor = this.d.holdFloorGB?.();
      const v = await this.volumes();
      if (!(floor !== undefined && v.free !== undefined && v.free < floor * GB)) return 'held';
      if (this.running) return 'running';
    }
    await this.run('low-space');
    return 'ran';
  }

  async tick(): Promise<CleanupSummary | undefined> {
    if (this.running) {
      await this.midPassLow();
      return undefined;
    }
    const v = await this.volumes();
    this.recordFree(v.free);
    const trigger = this.due(v.free, undefined, this.d.fitSoftToVolume ? v.total : undefined);
    if (!trigger || (this.d.paused?.() && !this.dueWhilePaused(trigger, v.free))) return undefined;
    const hold = this.d.hold?.();
    const floor = this.d.holdFloorGB?.();
    if (hold && !(floor !== undefined && v.free !== undefined && v.free < floor * GB)) {
      if (this.heldBy !== hold) {
        this.heldBy = hold;
        this.d.deferred?.(`a ${trigger} pass waits: ${hold}${floor !== undefined ? `; it runs anyway once free space falls below ${floor} GB` : ''}`);
      }
      return undefined;
    }
    this.heldBy = undefined;
    return this.run(trigger);
  }

  /**
   * A pass now, whatever the timers say (critical disk, asked for). `dryRun`: plan everything, stale output
   * included, remove nothing; its summary is returned and logged, and not reported as the last pass.
   */
  async run(trigger: CleanupSummary['trigger'], opts: { dryRun?: boolean } = {}): Promise<CleanupSummary | undefined> {
    if (this.running) {
      // w6044: an asked or critical pass that meets a pass in flight still has the released targets taken (w8603: a low one too,
      // once past its first step: m5's asked pass at 06:50Z on 2026-12-06 was refused beside one, 8.9 GB free).
      if (!opts.dryRun && (trigger === 'asked' || trigger === 'critical')) await this.alone(trigger);
      return undefined;
    }
    this.running = true;
    this.lowDecided = false;
    this.pastFirst = false;
    try {
      // w6142 review: a first step alone still in flight ends before this pass plans its own.
      if (this.aloneDone) await this.aloneDone;
      const s = this.d.settings();
      const dryRun = !!opts.dryRun;
      const first = await this.volumes();
      const before = first.free;
      const resume = !dryRun ? this.resumeFrom : undefined;
      if (!dryRun) this.resumeFrom = undefined;
      const low = trigger === 'critical' || trigger === 'asked' || trigger === 'low-space' || !!resume?.low || (before !== undefined && before < passLineBytes(s, this.d.fitSoftToVolume ? first.total : undefined));
      if (!dryRun) this.runningLow = low;
      // w8603: a low pass's own first step counts as the last first step: the first alone beside it comes LOW_PASS_MINUTES on.
      if (!dryRun && low) this.aloneAt = this.now();
      this.lowDecided = true;
      const st = s.staleOutput;
      // w11762: with staleOutput off, a low pass plans them for the rebuildable caches alone; that is no daily turn.
      const cachesOnly = !!st && st.mode === 'off' && s.rebuildableCaches === 'on' && low;
      const withStale = cachesOnly || !!st && st.mode !== 'off' && (dryRun || low || !!resume?.stale || staleDue(this.now(), this.lastStaleAt, st.everyHours, this.d.localHour?.(this.now())));
      if (!dryRun) {
        this.passes++;
        this.lastPassAt = this.now();
        if (withStale && !cachesOnly) {
          this.lastStaleAt = this.now();
          this.d.staleAt?.save(this.lastStaleAt);
        }
      }
      const critical = trigger === 'critical' || !!resume?.critical || (before !== undefined && s.criticalFreeGB !== undefined && before < s.criticalFreeGB * GB);
      const t0 = this.now();
      const startedAt = this.now();
      if (!dryRun) {
        this.d.started?.(trigger, low);
        await this.d.journal?.begin(startedAt, !!resume);
        this.d.marker?.save({ startedAt, trigger });
      }
      // Each step said in the marker, with the steps done (w5795): a pass cut off mid-plan then names the step that held it.
      // w8603: and whether the pass is past its first step, for the first step alone (firstAlone), marker or not.
      // w9569: also persist stale/low/critical flags so a restart mid-pass resumes with the same scope.
      let ownAt = resume?.ownAt;
      const step =
        dryRun || (!this.d.marker && !this.d.firstAlone)
        ? undefined
        : (name: string, done: Record<string, number>, soFar?: PassSoFar) => {
            if (!beforeOrInFirstStep(name)) this.pastFirst = true;
            this.d.marker?.save({
              startedAt,
              trigger,
              step: name,
              stepAt: this.now(),
              done,
              ...(soFar?.removed ? { soFar } : {}),
              ...(withStale ? { stale: true } : {}),
              ...(low ? { low: true } : {}),
              ...(critical ? { critical: true } : {}),
              ...(ownAt !== undefined ? { ownAt } : {}),
            });
          };
      const passResume: PassResume | undefined = resume ? { done: resume.done ?? {}, ...(resume.soFar ? { soFar: resume.soFar } : {}), ...(ownAt === undefined || this.now() - ownAt >= OWN_STEPS_MS ? { own: true } : {}) } : undefined;
      // No report-only quick plan first any more (w5795): on LothDesktop it took 21 min of a low pass before anything was
      // removed, and no pass that ran it ever finished to report it. Each step of the pass removes its own plan at once.
      const pass = () => this.d.pass(low, { stale: withStale, dryRun, ...(critical ? { critical } : {}), ...(step ? { step, ownBegun: () => void (ownAt = this.now()) } : {}), ...(passResume ? { resume: passResume } : {}) });
      const r = await (this.d.journal && !dryRun ? this.d.journal.run(pass) : pass());
      const passMs = this.now() - t0;
      const vols = await this.volumes();
      let after = vols.free;
      const soft = softFreeBytes(s.softFreeGB, this.d.fitSoftToVolume ? vols.total : undefined);
      const belowSoft = after !== undefined && after < soft;
      const packs = this.d.packs?.();
      const summary: CleanupSummary = {
        at: new Date(this.now()).toISOString(),
        trigger,
        removed: r.removed.length,
        freedBytes: r.bytes,
        failed: r.failed.length,
        freeBytes: after,
        ...(vols.path ? { freePath: vols.path } : {}),
        softFreeGB: Math.round(soft / GB),
        ...(this.d.root?.() ? { root: this.d.root() } : {}),
        belowSoft,
        ...(vols.temp.length ? { temp: vols.temp } : {}),
        top: [...r.removed].sort((a, b) => b.bytes - a.bytes).slice(0, 5),
        ...(withStale ? { stale: true } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        ...(r.planned?.length ? { planned: r.planned.slice(0, 200), plannedBytes: r.planned.reduce((n, x) => n + x.bytes, 0), ...(r.planned.some((x) => x.hold) ? { keptBy: keptByHold(r.planned) } : {}) } : {}),
        ...(r.listed?.length ? { listed: listedFirst(r.listed, this.d.root?.()).slice(0, 50) } : {}),
        ...(r.held?.length ? { held: r.held.slice(0, 50) } : {}),
        ...(packs ? { packs } : {}),
        ...(r.media ? { media: r.media } : {}),
        ...(r.phasesMs ? { phasesMs: r.phasesMs } : {}),
        passMs,
        freeReadAt: new Date(this.now()).toISOString(),
        ...(s.everyMinutes > 0 && passMs > s.everyMinutes * 60_000 ? { overranMinutes: s.everyMinutes } : {}),
      };
      if (dryRun) {
        this.d.log({ ...summary, freeBeforeBytes: before, plannedAll: r.planned, listedAll: r.listed, heldAll: r.held });
        return summary;
      }
      // w8623: what follows the pass only measures, and a pass is not over (nor the next one started) until it ends: each
      // part is named in the marker and has AFTER_PASS_MS; one still out then is dropped (its late answer is not read).
      const soFar = { removed: r.removed.length, bytes: r.bytes };
      const after1 = async <T>(name: string, run: ((stop: () => boolean) => Promise<T[]>) | undefined): Promise<T[] | undefined> => {
        if (!run) return undefined;
        step?.(name, r.phasesMs ?? {}, soFar);
        let stopped = false;
        const p = run(() => stopped);
        let timer: NodeJS.Timeout | undefined;
        const late = Symbol('late');
        const got = await Promise.race([p.catch(() => [] as T[]), new Promise<typeof late>((res) => (timer = setTimeout(() => res(late), this.d.afterPassMs ?? AFTER_PASS_MS)))]);
        clearTimeout(timer);
        if (got !== late) return got;
        stopped = true;
        (summary.cutShort ??= []).push(name);
        return [];
      };
      const stale = await after1('stale libraries', this.d.stale && ((stop) => this.d.stale!(stop)));
      if (stale?.length) summary.staleLibraries = stale.sort((a, b) => b.days - a.days).slice(0, 10);
      let notice: string | undefined;
      // w6551: free space is read again when the pass ends, after the slow steps (stale scan, consumers), so a pass of
      // 52 min never reports the figure it started with.
      let softNow = softFreeBytes(s.softFreeGB, undefined);
      const reread = async () => {
        const again = await this.volumes();
        if (again.free === undefined) return;
        summary.freeBytes = again.free;
        if (again.path) summary.freePath = again.path;
        softNow = softFreeBytes(s.softFreeGB, this.d.fitSoftToVolume ? again.total : undefined);
        summary.belowSoft = again.free < softNow;
        summary.freeReadAt = new Date(this.now()).toISOString();
      };
      await reread();
      if (!summary.belowSoft) this.noticeAt = 0;
      else if (!this.noticeAt || this.now() - this.noticeAt > NOTICE_REPEAT_HOURS * 3_600_000) {
        summary.consumers = await after1('consumers', () => this.d.consumers());
        await reread(); // the consumer scan can be slow too
        if (summary.belowSoft && (summary.freeBytes ?? 0) + settlingBytes(summary) >= softNow) {
          // w10337: a released slot's target goes within minutes: no notice yet. Should it stay, the next pass sends it.
        } else if (summary.belowSoft) {
          this.noticeAt = this.now();
          notice = describeShortfall(summary);
        } else this.noticeAt = 0;
      }
      this.d.log({ ...summary, freeBeforeBytes: before, removedAll: r.removed, ...earlierDeletes(resume), failedAll: r.failed.slice(0, 50), plannedAll: r.planned, listedAll: r.listed, heldAll: r.held });
      this.last = summary;
      this.freeSamples = summary.freeBytes !== undefined ? [{ at: this.now(), freeBytes: summary.freeBytes }] : [];
      this.d.done(summary, notice);
      return summary;
    } finally {
      if (!opts.dryRun) {
        // w9235: enforce LOW_PASS_MINUTES / everyMinutes as a cooldown after the pass finishes, not only from its start,
        // so a pass that ran longer than LOW_PASS_MINUTES on a low disk never triggers back-to-back passes with zero gap.
        this.lastPassAt = this.now();
        this.d.marker?.clear();
        await this.d.journal?.end();
        this.lastEndAt = this.now();
      }
      this.running = false;
      this.runningLow = false;
      this.lowDecided = false;
      this.pastFirst = false;
    }
  }

  /**
   * A tick during a pass (w6044): below the soft threshold, no hold: the first step alone. w8603: beside a low pass too, once
   * it is past its own first step.
   */
  private async midPassLow() {
    if (!this.mayRunAlone()) return;
    if (this.now() - this.aloneAt < LOW_PASS_MINUTES * 60_000) return;
    const v = await this.volumes();
    const s = this.d.settings();
    if (v.free === undefined || v.free >= passLineBytes(s, this.d.fitSoftToVolume ? v.total : undefined)) return;
    const floor = this.d.holdFloorGB?.();
    if (this.d.hold?.() && !(floor !== undefined && v.free < floor * GB)) return;
    // w8507: below the critical line the step alone is critical too, so it may still take a runner's whole job folder.
    await this.alone(s.criticalFreeGB !== undefined && v.free < s.criticalFreeGB * GB ? 'critical' : 'low-space');
  }

  /** Whether the first step may run alone beside the pass in flight now (w6044; w8603: a low one once past its first step). */
  private mayRunAlone() {
    return !!this.d.firstAlone && this.lowDecided && !this.aloneRunning && (!this.runningLow || this.pastFirst);
  }

  private async alone(trigger: CleanupSummary['trigger']) {
    if (!this.mayRunAlone()) return;
    await this.startAlone(trigger, this.runningLow);
  }

  private async startAlone(trigger: CleanupSummary['trigger'], duringLow: boolean, why?: string): Promise<unknown> {
    this.aloneRunning = true;
    this.aloneAt = this.now();
    let answer: unknown;
    const done = (async () => {
      try {
        const step = () => this.d.firstAlone!(trigger, duringLow, why);
        // Beside a pass, a cut names what it took too.
        answer = await (this.d.journal && this.running ? this.d.journal.run(step) : step());
      } catch {
        // its own log line says it; the pass in flight goes on
      } finally {
        this.aloneRunning = false;
        this.aloneDone = undefined;
      }
    })();
    this.aloneDone = done;
    await done;
    return answer;
  }

  /**
   * w8726: the first step alone (the released ffu slots' targets, at low) because an `ffu-slot take` found the disk cannot
   * hold its cold build (machine/ffuSlotAdmission.ts). Unlike a tick's, it runs with no pass in flight too, and whatever the
   * free space: the take's own sum said the disk is short. Not while one is in flight already, nor beside a pass that has not
   * decided whether it is low or is still in its own first step (that step takes the same targets), nor during a hold above
   * its floor (`held`). Answers whether it ran,
   * and what `firstAlone` answered. The caller limits how often it asks.
   */
  async firstForTake(why: string): Promise<{ ran: boolean; held?: boolean; answer?: unknown }> {
    if (!this.d.firstAlone || this.aloneRunning) return { ran: false };
    if (this.running && !this.mayRunAlone()) return { ran: false };
    // Second review: a hold (a timed run) defers it as it defers a tick, unless the disk is under the hold's floor.
    if (this.d.hold?.()) {
      const floor = this.d.holdFloorGB?.();
      const v = await this.volumes();
      if (!(floor !== undefined && v.free !== undefined && v.free < floor * GB)) return { ran: false, held: true };
      // Third review: a tick or a pass may have started during that look at the disk.
      if (this.aloneRunning || (this.running && !this.mayRunAlone())) return { ran: false };
    }
    return { ran: true, answer: await this.startAlone('asked', this.running && this.runningLow, why) };
  }
}

const gb = (b: number) => `${(b / GB).toFixed(1)} GB`;
/**
 * w9602: which volume "free on disk" is. It is the fullest of the watched paths (home, repo, sandbox root), so on a Windows
 * machine with its install folder on F: it is often C: (the home folder): BEAST's "179.1 GB free" was read as F: for w9594.
 */
const volumeOf = (s: CleanupSummary) => (s.freePath ? ` (the volume of ${s.freePath}, the fullest one watched)` : '');

/**
 * w10337: an ffu slot's target kept only for its settle time, by the floor step or by the cap rule (which names the slot's holder or
 * a running program before "written" when it has one). On m3 (2026-12-25 18:57Z) the cap rule's wording was read as a warm cache "that
 * must NOT be trimmed", and the notice asked for a person 78 s before clean-up took the 24.3 GB. A nested target's words do not count.
 */
const SETTLING = /cargo target kept: (?:written or released |over the [\d.]+ GB cap after its stale units, written )/;
const settlingBytes = (s: CleanupSummary) => (s.held ?? []).filter((h) => SETTLING.test(h.why)).reduce((n, h) => n + h.bytes, 0);

/** The notice text: what the pass freed, how far below the soft threshold it still is, and what holds the space. */
export function describeShortfall(s: CleanupSummary): string {
  const free = s.freeBytes === undefined ? '?' : gb(s.freeBytes);
  const readAt = s.freeReadAt ? ` (read at ${s.freeReadAt.slice(11, 19)}Z, when the pass ended)` : '';
  const overran = s.overranMinutes !== undefined && s.passMs !== undefined ? ` This pass ran ${(s.passMs / 60_000).toFixed(1)} min, longer than its ${s.overranMinutes} min interval.` : '';
  const root = s.root;
  const tag = (p: string) => (root ? (strictlyWithin(p, root) ? ' [inside the install folder]' : ' [outside it: measure only]') : '');
  // On Windows nothing off the install drive is named (w1755): a C: folder in the notice is a worker's cue to measure it.
  const consumers = (s.consumers ?? []).filter((c) => !root || onInstallDrive(c.path, root));
  const short = s.cutShort?.includes('consumers') ? ' The scan for the biggest remaining folders did not answer in time and was dropped (w8623).' : '';
  const biggest = (consumers.length ? ` Biggest remaining: ${consumers.map((c) => `${c.path} ${gb(c.bytes)}${tag(c.path)}`).join(', ')}.` : '') + short;
  // The rule (w896, lothsahn: "in general we should only be clearing data in the install folder for the worker"). Without a root
  // (the portal's own host) there is no folder to name, and the notice says nothing about one.
  const rule = !root
    ? ''
    : installDrive(root)
      ? ` Clean-up work on this computer deletes only inside its worker install folder ${root} (w896), and on Windows it reads, measures and deletes only on the install drive ${root.slice(0, 2).toUpperCase()}, never on C: (lothsahn, 2026-10-22, w1755: "Fix the instructions for Windows boxes to only look at v:"): nothing on C: is measured or named here, and a worker never looks there; it reports what it freed in the folder and what is still short.`
      : ` Clean-up work on this computer deletes only inside its worker install folder ${root} (w896). What is outside it (the home folder, AppData, system temp, caches, the game's data folder) a worker only measures and reports, with sizes, and it lists any setting or script that makes FF Factory write there so it can be moved inside the folder; it deletes nothing outside, whatever the sizes below suggest.`;
  // w10337: a released build slot kept only for its settle time is no warm cache: clean-up takes it within minutes.
  // Nor is a slot target without cargo's tag, which the rules do not judge or only list, or one kept for git work in it.
  const warm = (s.held ?? []).filter((h) => !SETTLING.test(h.why) && !/kept: it has no CACHEDIR\.TAG|kept: a git repo in it |warn-only \(ffuUntaggedTargetMode/.test(h.why));
  const heldBytes = warm.reduce((n, h) => n + h.bytes, 0);
  const listedBytes = (s.listed ?? []).reduce((n, l) => n + l.bytes, 0);
  const warmOnly = heldBytes >= 20 * GB && listedBytes < 10 * GB && (s.freedBytes ?? 0) < GB && !(s.planned?.length);
  const settling = settlingBytes(s);
  const soon = settling ? ` ${gb(settling)} of it is the cargo target of released FFU build slots, which clean-up takes by itself minutes after their last use: file nothing for that.` : '';
  const action = warmOnly
    ? ` What is left is dominated by ${gb(heldBytes)} of warm in-use caches (${warm.length} place(s)) that must NOT be trimmed (cold rebuilds cost CPU; lothsahn, w9544). A hand clean-up worker working under the same rules cannot free warm caches: do NOT file a routine hand clean-up worker unless disk_usage shows dead leftovers outside the daemon's rules; instead report the warm-vs-dead breakdown and ask the machine's owner about adding disk space or lowering concurrent slots.`
    : ` What is left is not on the clean-up's lists: file clean-up work for a worker on that computer to remove FF Factory's own leftovers among it and report what it freed; never ask its owner to free space (w626).`;
  return `Clean-up freed ${gb(s.freedBytes ?? 0)} (${s.removed} item(s)) but only ${free} is free on disk${volumeOf(s)}${readAt}, below the soft threshold of ${s.softFreeGB} GB.${soon}${action}${overran}${rule}${biggest}${staleLine(s)}`;
}

/** The stale Unity Libraries, as a sentence (empty without any). */
function staleLine(s: CleanupSummary): string {
  if (!s.staleLibraries?.length) return '';
  return ` Unity Libraries of projects not opened for a long time (Unity rebuilds them on open; removed automatically only past the delete age): ${s.staleLibraries.map((l) => `${l.path} (${l.days} days)`).join(', ')}.`;
}

/** One line about a summary, for system_status and the dashboard. */
export function describeCleanup(s: CleanupSummary): string {
  // w8603: a cut-off pass and a first step run alone say so, or the portal's clean-up log shows them as finished passes.
  if (s.cutOff) return `${s.at.slice(0, 16).replace('T', ' ')} (${s.trigger}, cut off by a restart): ${s.text ?? 'the pass was cut off before it ended (w5795).'} Removed before then: ${s.removed} item(s), ${gb(s.freedBytes ?? 0)}.`;
  const free = s.freeBytes === undefined ? '' : `, ${gb(s.freeBytes)} free on disk${volumeOf(s)}${s.belowSoft ? ` (below the soft ${s.softFreeGB} GB)` : ''}`;
  const temp = s.temp?.length ? ` Temp, apart from the disk: ${s.temp.map((t) => `${t.path} ${t.freeBytes === undefined ? '?' : gb(t.freeBytes)} free of ${t.totalBytes === undefined ? '?' : gb(t.totalBytes)} (${t.ram ? 'RAM, tmpfs' : 'a disk volume of its own'})`).join(', ')}.` : '';
  // w11762: which setting kept how much; an older daemon's summary names none.
  const keptBy = s.keptBy?.length ? ` Kept by a setting: ${s.keptBy.map((k) => `${k.hold}, ${gb(k.bytes)} in ${k.items} item(s)`).join('; ')}.` : '';
  const planned = keptBy && !s.dryRun ? keptBy : !s.planned?.length ? '' : ` ${s.dryRun ? 'Would remove' : 'Warn-first or dry-run rules, would remove'} ${s.planned.length} item(s), ${gb(s.plannedBytes ?? 0)}.${keptBy}`;
  const listed = s.listed?.length ? ` ${s.listed.length} stale-looking item(s) it kept for a person: not attributable to a request, or outside the worker install folder.` : '';
  const held = s.held?.length ? ` Rebuildable caches it kept in worker folders: ${s.held.length} place(s), ${gb(s.held.reduce((n, h) => n + h.bytes, 0))}, each with the check that kept it.` : '';
  const alone = s.ffuFirstAlone ? `, the released ffu slots' first step alone beside a ${s.duringLow ? 'low pass' : 'pass that is not low'}` : '';
  return `${s.at.slice(0, 16).replace('T', ' ')} (${s.trigger}${alone}${s.dryRun ? ', dry run' : ''}${s.stale ? ', with stale output' : ''}): ${s.removed} item(s), ${gb(s.freedBytes ?? 0)}${s.failed ? `, ${s.failed} skipped` : ''}${free}.${temp}${planned}${listed}${held}${packsLine(s.packs)}${staleLine(s)}`;
}

/** The newest passes of a cleanup-log.jsonl (appendCleanupLog), in full, for the cleanup_log tool. */
export function describeCleanupLog(file: string, o: { passes: number; onlyRemovals?: boolean }): string {
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return `No clean-up log yet (${file}).`;
  }
  const out: string[] = [];
  for (const l of lines.reverse()) {
    if (out.length >= o.passes) break;
    let e: CleanupSummary & { removedAll?: { path: string; bytes: number; rule: string; why?: string }[] };
    try {
      e = JSON.parse(l);
    } catch {
      continue;
    }
    if (typeof e?.at !== 'string' || (o.onlyRemovals && !e.removed)) continue;
    out.push(describeCleanupItems(e, [...(e.removedAll ?? e.top ?? [])].sort((a, b) => b.bytes - a.bytes)));
  }
  return out.length ? out.join('\n\n') : 'No matching clean-up pass in the log.';
}

/** A pass in full: every item it removed (or would remove) and every item it listed, with sizes and why. */
export function describeCleanupItems(s: CleanupSummary, removed: { path: string; bytes: number; why?: string; rule: string }[] = s.top ?? []): string {
  const line = (x: { path: string; bytes: number; why?: string; rule?: string; hold?: string }) => `- ${x.path}  ${gb(x.bytes)}  (${x.why ?? x.rule})${x.hold ? ` [kept by ${x.hold}]` : ''}`;
  const parts = [describeCleanup(s)];
  if (!s.dryRun && removed.length) parts.push(`Removed (biggest first):`, ...removed.map(line));
  if (s.planned?.length) parts.push(`${s.dryRun ? 'Would remove' : 'Would remove (warn-first or dry-run rules)'} (biggest first):`, ...s.planned.map(line));
  if (s.listed?.length) parts.push('Kept, for a person (not attributable to a request, or outside the worker install folder; look at these):', ...s.listed.map((x) => `- ${x.path}  ${gb(x.bytes)}  (${x.why})`));
  if (s.held?.length) parts.push('Kept, rebuildable caches in worker folders (with the check that kept them, w1813):', ...s.held.map((x) => `- ${x.path}  ${gb(x.bytes)}  (${x.why})`));
  parts.push(...packsRows(s.packs));
  return parts.join('\n');
}

/** The per-session temp folder: TMP, TEMP and TMPDIR of one agent's process, removed after its session ends. */
export const sessionTempDir = (root: string, sessionId: string) => path.join(root, `ffa-${sessionId.replace(/[^\w-]/g, '').slice(0, 40)}`);

/** The session whose temp folder (`ffa-<id>`, sessionTempDir) holds a file, from its path alone; undefined outside one. */
export const tempFolderSession = (file: string): string | undefined => /[\\/]ffa-([\w-]{1,40})[\\/]/.exec(file)?.[1];

/**
 * The per-session temp folder as TMP, TEMP and TMPDIR, made if missing (called as the process starts). zsh's here-document
 * files (TMPPREFIX, default /tmp/zsh) and Claude Code's own temp (CLAUDE_CODE_TMPDIR: its task output and its cc-socks
 * messaging socket) go there too, on every OS (w5616): set only by the macOS fence before, at <root>/tmp/zsh and
 * <root>/tmp/claude-code, they were one folder for every slot (m5's warn day, 2026-11-29: 278 of its 640 lines). Claude Code
 * falls back to /tmp/cc-socks-<uid> for a socket path over 103 bytes; `<root>/tmp/ffa-<36-char id>/cc-socks/<pid>.sock`
 * under /Users/<name>/ffw is about 90.
 */
export function sessionTempEnv(root: string, sessionId: string): Record<string, string> {
  const d = sessionTempDir(root, sessionId);
  try {
    fs.mkdirSync(d, { recursive: true });
  } catch {
    // The system temp folder then, named outright (w6000): inherited, it would be the daemon's own <root>/tmp-daemon,
    // which a fenced agent can neither write nor read.
    return systemTempEnv();
  }
  return { TMP: d, TEMP: d, TMPDIR: d, TMPPREFIX: path.join(d, 'zsh'), CLAUDE_CODE_TMPDIR: d };
}
