import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { childProgram, childRuleMode, childRulesFor } from './childRuns.ts';
import { childFenceFile, type ChildFence } from './childFence.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { FromDaemon, ProjectOccupancy } from '../server/machineProtocol.ts';
import { Admission, newChildToken, sameToken, startAdmissionServer, type ChildReport, type ChildReportReply, type LeavingRun, type MachineHolds, type SlotHolder } from './childAdmission.ts';
import type { DaemonConfig } from './daemon.ts';
import { readFenceMode, secretsDirs, writeReadFenceMode } from './readFence.ts';
import { generationPath, writeJsonDurable } from '../server/durable.ts';
import { INSIDE_SAID, ownDaemonToo, runsInside } from './childInside.ts';
import { InsideStarts, insideProc, type StartInside } from './insideProject.ts';
import { CHILD_PROJECT, childrenCopy, childrenFile, HUB_PROJECT, readChildren, type ChildRecord } from './childrenList.ts';
import { readSandboxList } from './sandboxList.ts';
import { addSecretValues } from '../server/secrets.ts';
import { readSharedRootFacts, sharedRootFactsFile, type SharedRootFacts, type SharedRootPeer } from './sharedRoot.ts';
import { Turns } from '../shared/turns.ts';
import { endLeftover, lastLine, readRunning, realLeftoverProcs, runningFile, writeRunning, type LeftoverProcs, type RunningChild } from './childRunning.ts';

/**
 * w8913 S3 (docs/multi-project.md §3, §4.4, §5; review F12, F13): the child daemons a worker's own daemon (the parent) runs for
 * the other projects this machine is assigned to. One child per project, a daemon like any other started from the parent's
 * own app folder, with a root of its own beside the parent's (never inside it), so nothing of the parent walks it:
 * - root `<parent of root>/ff-<project>`; its folder, temp, token file and Unity mailbox are its root's defaults;
 * - it dials `<hub>/p/<project>` with the credential its cell issued (`<root>/secrets/machine-token`);
 * - it asks the parent before each worker start (machine/childAdmission.ts), which owns the machine's total and holds.
 *
 * A machine with no project assigned has no children.json: start() makes nothing, listens on nothing and starts nothing.
 */

export { CHILD_PROJECT, childrenCopy, childrenFile, readChildren, type ChildRecord } from './childrenList.ts';

/** How the parent keeps its children. Tests shorten them. */
export const CHILDREN = {
  /** A child that said no hello on the parent's commit in this long is that project's failed rollout. */
  ROLLOUT_MS: 10 * 60_000,
  /** Restart backoff: BACKOFF_MS * 2^n, at most BACKOFF_MAX_MS; n starts again after a child ran UP_RESET_MS. */
  BACKOFF_MS: 2_000,
  BACKOFF_MAX_MS: 5 * 60_000,
  UP_RESET_MS: 10 * 60_000,
  /** w11648: the places kept for a child stay kept this long after its process ended, while the next one starts. */
  KEEP_PLACES_MS: 5 * 60_000,
  /** A child asked to stop (its stdin ended) that is still running after this long is killed. */
  STOP_KILL_MS: 30_000,
  /** w11545: how often a wait for the game sandboxes to change hands, either way, is looked at again. */
  HANDOVER_LOOK_MS: 5_000,
  /** And one that ignored that is killed outright after this much more: its project's next change waits for its end (w11546). */
  STOP_FORCE_MS: 10_000,
  /** w11614: how often the portal is told of a leftover project daemon that cannot be ended. */
  LEFTOVER_SAY_MS: 60 * 60_000,
  /** A child's log past this size is moved to daemon.log.1 at its next start. */
  LOG_ROTATE_BYTES: 50 * 1024 * 1024,
};

/** The platform's own path rules: a Windows path is resolved as one on any host (the tests check Windows cases on Linux). */
const pathOf = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);
const key = (p: string, platform: NodeJS.Platform) => {
  const x = pathOf(platform).resolve(p).replace(/[\\/]+$/, '');
  return platform === 'win32' ? x.toLowerCase() : x;
};

/** Whether `p` is `root` or inside it (exact, by whole folder names, case-insensitive on Windows). Exported for tests. */
export function inside(p: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = key(p, platform);
  const r = key(root, platform);
  return a === r || a.startsWith(r + pathOf(platform).sep) || (platform === 'win32' && a.startsWith(r + '/'));
}

/**
 * A child's root: `<parent of root>/ff-<project>`, a sibling of the parent's (review F12: never nested, so no sweep, scan or
 * reaper of the parent's ever walks it). Throws for a bad project id, Final Factory's, or a parent root at a drive's root.
 */
export function childRootOf(parentRoot: string, project: string, platform: NodeJS.Platform = process.platform, opts?: { allowFinalFactory?: boolean }): string {
  if (!CHILD_PROJECT.test(project) || (project === HUB_PROJECT && !opts?.allowFinalFactory)) throw new Error(`no child daemon for project "${project}"`);
  const root = path.resolve(parentRoot);
  const up = path.dirname(root);
  if (up === root) throw new Error(`the worker root ${root} is a drive's root: a child's root beside it has no place`);
  const child = path.join(up, `ff-${project}`);
  if (inside(child, root, platform) || inside(root, child, platform)) throw new Error(`a child's root ${child} would be inside the worker root ${root}, or hold it`);
  return child;
}

/**
 * The files of a child: its daemon.json, credential, admission channel and log. The log is the parent's to open, so it lies in
 * the child's daemon folder, never in `<root>/logs`: the child's runs write there, and could put a link at its name (w11555).
 */
export function childFiles(root: string) {
  return {
    appDir: path.join(root, 'daemon'),
    config: path.join(root, 'daemon', 'daemon.json'),
    secrets: path.join(root, 'secrets'),
    token: path.join(root, 'secrets', 'machine-token'),
    channel: path.join(root, 'secrets', 'parent-admission.json'),
    logs: path.join(root, 'daemon', 'logs'),
    log: path.join(root, 'daemon', 'logs', 'daemon.log'),
    tmp: path.join(root, 'tmp'),
  };
}

/** What the child takes from its parent's config as it is: the worker fence and the agents' settings, which are the machine's.
 * `ffuTakeSweepMode` is here because the take itself does that sweep: with it off, no slot was swept when a project's worker took it (w11648). */
const COPIED = ['projectsWithoutSocketFence', 'closedCloneRepos', 'ffuTakeAdmissionMode', 'ffuTakeSweepMode', 'workerFence', 'ownTemp', 'sandboxRootLock', 'ffuSlotsLock', 'workerPrefFence', 'workerIntegrity', 'writeLock', 'workerCaps', 'rustBuildJobs', 'memGate', 'hangWatch', 'pathFence', 'mediumAgentFolders', 'mediumAgentCaches', 'sessionGitBash', 'agentHosts', 'claude', 'pinnedClaude', 'pinnedPortalHosts', 'updateOrigin'] as const;

/**
 * w11579: what a full-profile child takes besides, since its workers are the computer's own kind: they share the main
 * daemon's folders, caches, sandboxes, players and FFU slots, so they need its locks, its fence's extras and its limits.
 */
const FULL_COPIED = [
  'projectsWithoutWorkerFence', 'sharedLock', 'storeLock', 'transcriptLock', 'workerTranscriptLabels', 'editorFence', 'slotFence', 'writeLockExtra',
  'workerIntegrityAllow', 'workerIsolation', 'readLog', 'workerSsh', 'slotClaudeHome', 'editorTmpdir', 'editorGitPackages', 'compileCache',
  'slotCacheLinks', 'ffuSlotLease', 'ffuCacheShare', 'uvWarmGuard', 'unityMcpServer', 'unityMcpScopedHome', 'hostRestage', 'longRuns', 'evalRuns',
  'sandboxIdleStopMinutes', 'sandboxCacheTrim', 'sessionSweep', 'freezeWatch', 'openConsoleMode', 'terminalWindowsMode',
] as const;

/** The main daemon's settings a full-profile child goes without, and why (a test keeps this and the lists above whole). */
export const FULL_LEFT_OUT: Partial<Record<keyof DaemonConfig, string>> = {
  childProgram: 'read by the main daemon, which starts the projects',
  childRuleModes: 'read by the main daemon, which writes each project its own childFenceMode and childGithubMode',
  ownRunners: 'CI runners are the main daemon\'s',
  runnerOwnership: 'CI runners are the main daemon\'s',
  runnerTempMode: 'CI runners are the main daemon\'s',
  ffuSlotLowMode: 'only the main daemon frees the shared disk',
  ffuFloorMode: 'only the main daemon frees the shared disk',
  ffuNestedTargetMode: 'only the main daemon frees the shared disk',
  ffuUntaggedTargetMode: 'only the main daemon frees the shared disk',
  deadLeftoversMode: 'only the main daemon frees the shared disk',
  oldToolsMode: 'only the main daemon frees the shared disk',
  pausedClonesMode: 'only the main daemon frees the shared disk',
  closedCloneRescueMode: 'only the main daemon frees the shared disk',
  testReposAsideMode: 'only the main daemon frees the shared disk',
  closedTempPackMode: 'only the main daemon frees the shared disk',
  unusedSeedMode: 'only the main daemon frees the shared disk',
  idleSlotCacheFloorMode: 'the main daemon keeps every worker\'s caches',
  workerIntegrityLockGameData: 'only the main daemon labels folders',
  toolsDiskLock: 'only the main daemon labels folders',
  updateLock: 'only the main daemon updates the shared repository',
  hostGuard: 'only the main daemon watches the computer',
  voice: 'only the main daemon runs it',
  daemonTmpdir: 'each daemon has its own temp folder',
  maxSessions: 'its share is its cap',
  maxEventsFile: 'its own, in its own folder',
  env: 'inherited (childEnv)',
  machineConfig: 'only the main daemon sets up the computer',
  machineConfigWriters: 'only the main daemon sets up the computer',
  machineStandard: 'only the main daemon sets up the computer',
  machineStandardKeep: 'only the main daemon sets up the computer',
  previousPortalUrl: 'the main daemon\'s own link',
  relocatedAt: 'the main daemon\'s own link',
  configFile: 'its own',
  parentRoot: 'a light child\'s',
  parentAppDir: 'a light child\'s; this one reads fence.json',
};

/** The machine-wide managers a parent runs for the whole machine (runners, CI hooks, bench quiet): off in a child. */
export const MACHINE_WIDE_OFF = {
  runnerPlace: 'off',
  runnerStart: 'off',
  runnerPriority: 'off',
  winCiFirst: 'off',
  ciHookRefresh: 'off',
  ciHookInstall: 'off',
  ciHookRestart: 'off',
  runnerCpuEqual: 'off',
  licenseClientHeal: 'off',
  runnerEnvHeal: 'off',
  runnerListenerHeal: 'off',
  benchQuiet: 'off',
  runnerFirstMode: 'off',
  runnerTargetMode: 'off',
  ffuFirstSweepMode: 'off',
  helperHeal: 'off',
  liveRunGuard: 'off',
  slotGrowthStopMode: 'off',
  slotGrowthHandMode: 'off', // w11819: it follows what the main daemon hands it, which says the mode
  deadSlotCacheMode: 'off',
  idleSlotCacheFloorMode: 'off',
  playerCacheMode: 'off',
  smallLeavingsMode: 'off',
} as const;

/**
 * A child's daemon.json (review F12): its own root, folder and repository path, never the parent's; the cell's portal; the
 * fence of the machine; no tray, no clean-up and no leftover reaper (as a test install beside a computer's main one, w1596:
 * they read the whole machine, which is the parent's; its own abandoned git it does end, machine/abandonedGit.ts); light folders only (no game sandbox, no Unity editor). Exported for tests.
 */
export function childConfig(parent: DaemonConfig, project: string, cap: number, root: string, parentAppDir?: string): DaemonConfig {
  const f = childFiles(root);
  const copied: Record<string, unknown> = {};
  for (const k of COPIED) if (parent[k] !== undefined) copied[k] = parent[k];
  Object.assign(copied, childRulesFor(parent, project).rules);
  const resolvedParentAppDir = parentAppDir ?? parent.appDir ?? (parent.root ? path.join(parent.root, 'daemon') : undefined);
  return {
    ...copied,
    ...MACHINE_WIDE_OFF,
    portalUrl: `${parent.portalUrl.replace(/\/+$/, '')}/p/${project}`,
    id: parent.id,
    token: '',
    root,
    ...(parent.root ? { parentRoot: parent.root } : {}),
    ...(resolvedParentAppDir ? { parentAppDir: resolvedParentAppDir } : {}),
    repoPath: path.join(root, 'repo'),
    parentAdmission: f.channel,
    rpcKeyFile: path.join(f.secrets, 'daemon-rpc.key'),
    project,
    tray: false,
    foregroundLockGuard: false,
    leftovers: false,
    cleanup: { everyMinutes: 0, softFreeGB: 0 },
    sandboxes: {
      root: path.join(root, 'sandboxes'),
      maxSandboxes: 0,
      maxAgentsPerSandbox: 1,
      maxAgents: cap,
      maxUnity: 0,
      diskWarnGB: parent.sandboxes?.diskWarnGB ?? 30,
      diskCriticalGB: parent.sandboxes?.diskCriticalGB ?? 15,
    },
  } as DaemonConfig;
}

/**
 * w11880: whether a full-profile child shares the parent's worker root in place (Final Factory only).
 * Other full-profile projects run in their own isolated sibling root (`ff-<project>`) with `fullProfile: true`.
 */
export const sharesParentRoot = (project: string, profile?: 'light' | 'full'): boolean => profile === 'full' && project === HUB_PROJECT;

/**
 * w8946 (H4 PR 6): a full-profile child daemon's daemon.json: private daemon/secrets/logs in `<childDir>`, while
 * sharing the parent's game root, sandboxes, repo, Unity, and player caches in place (zero re-clone, zero Library
 * rebuild). Still keeps machine-wide managers, tray, hostGuard, voice, and outsideWatch OFF.
 */
export function fullChildConfig(parent: DaemonConfig, project: string, cap: number, childDir: string): DaemonConfig {
  const f = childFiles(childDir);
  const copied: Record<string, unknown> = {};
  for (const k of [...COPIED, ...FULL_COPIED]) if (parent[k] !== undefined) copied[k] = parent[k];
  Object.assign(copied, childRulesFor(parent, project).rules);
  return {
    ...copied,
    ...MACHINE_WIDE_OFF,
    portalUrl: `${parent.portalUrl.replace(/\/+$/, '')}/p/${project}`,
    id: parent.id,
    token: '',
    tokenFile: f.token,
    appDir: f.appDir,
    root: parent.root,
    sharedRoot: true,
    fullProfile: true,
    repoPath: parent.repoPath,
    tempDir: parent.tempDir,
    extraRoots: parent.extraRoots,
    unityEditorRoot: parent.unityEditorRoot,
    unityPath: parent.unityPath,
    unitySlotsDir: parent.unitySlotsDir,
    slotQueueDir: path.join(f.appDir, 'slot-queue'),
    parentAdmission: f.channel,
    rpcKeyFile: path.join(f.secrets, 'daemon-rpc.key'),
    project,
    tray: false,
    foregroundLockGuard: false,
    // Its own workers' programs only; the shared disk is the parent's to clean (w11545, Daemon.cleansRoot).
    leftovers: true,
    cleanup: { everyMinutes: 0, softFreeGB: 0 },
    sandboxes: {
      ...(parent.sandboxes ?? { root: path.join(parent.root ?? childDir, 'sandboxes'), maxSandboxes: 0, maxAgentsPerSandbox: 2 }),
      maxAgents: cap,
    },
  } as DaemonConfig;
}

/**
 * w11880: a full-profile child daemon for a non-hub project (e.g. `lens-scout`): private sibling root `<parent of root>/ff-<project>`
 * with its own `repo/`, `sandboxes/`, `tmp/`, `daemon/`, and `secrets/`, while allowing game sandboxes and editors (`fullProfile: true`,
 * `sharedRoot` unset) and reading pinned tools from `parentRoot`/`parentAppDir`.
 */
export function ownRootFullChildConfig(parent: DaemonConfig, project: string, cap: number, root: string, parentAppDir?: string): DaemonConfig {
  const f = childFiles(root);
  const copied: Record<string, unknown> = {};
  for (const k of [...COPIED, ...FULL_COPIED]) if (parent[k] !== undefined) copied[k] = parent[k];
  Object.assign(copied, childRulesFor(parent, project).rules);
  const resolvedParentAppDir = parentAppDir ?? parent.appDir ?? (parent.root ? path.join(parent.root, 'daemon') : undefined);
  return {
    ...copied,
    ...MACHINE_WIDE_OFF,
    portalUrl: `${parent.portalUrl.replace(/\/+$/, '')}/p/${project}`,
    id: parent.id,
    token: '',
    root,
    ...(parent.root ? { parentRoot: parent.root } : {}),
    ...(resolvedParentAppDir ? { parentAppDir: resolvedParentAppDir } : {}),
    fullProfile: true,
    repoPath: path.join(root, 'repo'),
    ...(parent.unityEditorRoot ? { unityEditorRoot: parent.unityEditorRoot } : {}),
    ...(parent.unityPath ? { unityPath: parent.unityPath } : {}),
    slotQueueDir: path.join(f.appDir, 'slot-queue'),
    parentAdmission: f.channel,
    rpcKeyFile: path.join(f.secrets, 'daemon-rpc.key'),
    project,
    tray: false,
    foregroundLockGuard: false,
    leftovers: true,
    cleanup: { everyMinutes: 0, softFreeGB: 0 },
    sandboxes: {
      root: path.join(root, 'sandboxes'),
      maxSandboxes: parent.sandboxes?.maxSandboxes ?? 4,
      maxAgentsPerSandbox: parent.sandboxes?.maxAgentsPerSandbox ?? 2,
      maxAgents: cap,
      maxUnity: parent.sandboxes?.maxUnity ?? 2,
      diskWarnGB: parent.sandboxes?.diskWarnGB ?? 30,
      diskCriticalGB: parent.sandboxes?.diskCriticalGB ?? 15,
    },
  } as DaemonConfig;
}

const PATH_KEY = /^path$/i;
/** The computer's own GitHub login as gh reads it from the environment: never a project's (w11548). */
const GITHUB_TOKEN_VAR = /^(GH|GITHUB)(_ENTERPRISE)?_TOKEN$/i;
/** The computer's own switches, which its project daemons follow too: `off` in the parent's daemon.json must hold for all (w11147). */
const MACHINE_SWITCH = /^FF_ABANDONED_GIT(_FILES|_DAYS)?$/i;
const SHARED_ROOT_STRIP = /^(FF_APP_DIR|FF_DAEMON_RPC|FF_DAEMON_TOKEN|FF_SESSION_ID|FF_TEST_OWNER|FF_SANDBOX_ID|FF_CLEANUP_FACTS|FF_DAEMON_SCOPE|TMP|TEMP|TMPDIR)$/i;

/**
 * A child's environment from its parent's (review F12; w8946 sharedRoot):
 * - Light child: nothing that names the parent's root or its own settings (no FF_* but MACHINE_SWITCH, no CLAUDE_CONFIG_DIR, PATH without parent root).
 * - `noLogin` (childGithubMode "on", w11548): no GitHub token of the computer's either.
 * - Full-profile sharedRoot child: strips per-daemon/per-session FF_* and TMP/TEMP/TMPDIR while keeping PATH and tool env vars intact.
 */
export function childEnv(env: NodeJS.ProcessEnv, parentRoot: string, childRoot: string, platform: NodeJS.Platform = process.platform, sharedRoot = false, noLogin = true): Record<string, string> {
  const out: Record<string, string> = {};
  if (sharedRoot) {
    for (const [k, v] of Object.entries(env)) {
      if (typeof v !== 'string' || (noLogin && GITHUB_TOKEN_VAR.test(k))) continue;
      if (SHARED_ROOT_STRIP.test(k)) continue;
      out[k] = v;
    }
    return out;
  }
  const delim = platform === 'win32' ? ';' : ':';
  const inParent = (v: string) => v.length > 0 && (path.isAbsolute(v) || /^[A-Za-z]:[\\/]/.test(v)) && inside(v, parentRoot, platform);
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || (noLogin && GITHUB_TOKEN_VAR.test(k))) continue;
    if ((/^FF_/i.test(k) && !MACHINE_SWITCH.test(k)) || /^CLAUDE_CONFIG_DIR$/i.test(k)) continue;
    const parts = v.split(delim);
    if (PATH_KEY.test(k)) {
      out[k] = parts.filter((p) => !inParent(p)).join(delim);
      continue;
    }
    if (parts.some(inParent)) continue;
    out[k] = v;
  }
  const tmp = childFiles(childRoot).tmp;
  for (const k of ['TMP', 'TEMP', 'TMPDIR']) if (k in env && !(k in out)) out[k] = tmp;
  return out;
}

/** w11573: one agent host that runs (or may), by its own record; no pid: the record cannot be read. */
export interface HostRun {
  id: string;
  pid?: number;
  startedAt?: string;
  sandbox?: string;
}

/** The process a child runs in (a ChildProcess; tests give a fake). */
export type ChildProc = Pick<ChildProcess, 'pid' | 'stdin' | 'kill' | 'once'>;
export type SpawnChild = (cmd: string, args: string[], opts: SpawnOptions) => ChildProc;

/** The secrets folder owner-only, before the credential is written: owner and SYSTEM on Windows (as the installer's lockDown), 0700 elsewhere. */
export async function lockSecrets(dir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    fs.chmodSync(dir, 0o700);
    return;
  }
  const exec = (cmd: string, args: string[]) => new Promise<string>((resolve, reject) => execFile(cmd, args, { windowsHide: true, timeout: 60_000 }, (e, out) => (e ? reject(e) : resolve(String(out)))));
  // System32's own tools by path: a PATH with Git's bin first has a GNU whoami that knows no /user.
  const sys32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const who = await exec(path.win32.join(sys32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(who.trim())?.[1];
  if (!sid) throw new Error('whoami named no SID to give the secrets folder to');
  await exec(path.win32.join(sys32, 'icacls.exe'), [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '/Q']);
}

export interface ChildDaemonsDeps {
  /** The parent's config, with its root's defaults. */
  cfg: DaemonConfig;
  /** The parent's own folder (children.json). */
  appDir: string;
  /** machine/daemon.ts of the parent's app folder, and the node flags it runs with. */
  script: string;
  nodeArgs: string[];
  /** The parent's daemon version (a child on another one is not on the parent's commit). */
  version: string;
  holds(): MachineHolds;
  /** w11648: whether this computer keeps each running child's reserve at all times (the pool's steadyFfu). */
  steady?(): boolean;
  /** w11648: who holds this computer's ffu build slots. */
  slotHolders?(): SlotHolder[];
  /** w11579: the locks on the shared folders as the parent decided them for this run, which a full-profile child takes over. */
  locks?(): Pick<DaemonConfig, 'sharedLock' | 'storeLock'>;
  /** w8946: parent control state piggybacked onto /report responses. */
  reportReply?(project: string, knowsWorkers?: boolean): Omit<ChildReportReply, 'ok'>;
  /** w11545: why the parent's game sandboxes cannot change hands yet (a worker holds one, one is being made), or undefined. */
  handoverBlock?(): string | undefined;
  /** w11545: "<session> <sandbox>" of each of the parent's workers that keeps a game sandbox now; undefined: not known yet. */
  handoverHolders?(): string[] | undefined;
  /** w11545: a wait for the sandboxes began or ended: the parent reports them again (none is free while it lasts). */
  onHandoverWait?(): void;
  /** w11545: an agent host of the child whose appDir this is still runs; w11573: which ones. */
  hostsRun?(childAppDir: string): boolean | HostRun[] | Promise<boolean | HostRun[]>;
  /** w11573: end that one, once it is known to be it (a forced disconnect). */
  endHost?(h: { id: string; pid: number; startedAt: string }): Promise<{ stopped: boolean; what: string }>;
  /** w8946: called whenever a full-profile child becomes active or inactive (parent yields/resumes game subsystems). */
  onFullProfileChange?(active: boolean): void;
  send(msg: FromDaemon): void;
  log(line: string): void;
  spawn?: SpawnChild;
  /** w11567: how a light project whose `childProgram` is "main" runs in this process, and how this process starts again. Absent: none can. */
  inside?: { start: StartInside; restartMain(why: string): void };
  lockSecrets?(dir: string): Promise<void>;
  /** w11614: the computer's processes, for a project daemon the last main daemon left behind. */
  procs?: LeftoverProcs;
  /** w11614: the portal hears what is sent now. */
  linked?(): boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?(): number;
}

interface Child {
  rec: ChildRecord;
  root: string;
  token?: string;
  proc?: ChildProc;
  startedAt?: number;
  /** w11648: when its process last ended after a good run (UP_RESET_MS), or the parent took it on: its places are kept a while for its next one (keepsPlaces). */
  endedAt: number;
  attempts: number;
  /** Stopped on purpose (unassign, shutdown): no restart. */
  stopping?: boolean;
  /** Stopped to start again at once (a new credential). */
  restart?: boolean;
  backoff?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  rollout?: NodeJS.Timeout;
  /** w11567: until its start in this process counts as one that lasted. */
  lasted?: NodeJS.Timeout;
  /** w11567: its daemon runs in this process. */
  inside?: boolean;
  /** A failed rollout was told: its recovery is told too. */
  failed?: boolean;
  /** w8946: last idleForGrow reported by a full-profile child. */
  idleForGrow?: boolean;
  /** w11545: its last report said it starts nothing in a sandbox (devDriveHold), and that nothing of it runs (leaving). */
  holding?: boolean;
  drained?: boolean;
  /** w11573: what it still runs, as it said last, and that as the portal was told. */
  runs?: LeavingRun[];
  runsSaid?: string;
  /** w11573: one look at whether it is over is going on; `lookAgain`: another was asked for meanwhile. */
  looking?: boolean;
  lookAgain?: boolean;
  /** w11573: why a forced disconnect could not go on, as the portal was told. */
  forceSaid?: string;
  /** w11545: the wait for a handover, either way. */
  wait?: NodeJS.Timeout;
  waitSaid?: string;
  exited?: Promise<void>;
  /** w11545: its config or channel could not be written at the parent's start: written before it is launched. */
  unwritten?: boolean;
  /** w11614: its start waits for the end of the one before it. */
  clearing?: boolean;
}

/**
 * w11545: the list of game sandboxes, from one daemon's file to the other's, on disk before anything says that it changed
 * hands: a plain copy could be read back as zeros after a power cut. False: there is no list to copy. In place, as the pool
 * writes it (machine/sandboxes.ts save).
 */
function moveSandboxList(from: string, to: string, fresh: boolean): { moved: boolean; said?: string } {
  // One that cannot be read now (a lock on Windows) throws, and is tried again: only a damaged one falls back to an older.
  const { rows, said } = readSandboxList(from);
  // What an earlier assignment left is as old as that: never what a damaged file falls back to.
  if (fresh) for (const file of [to, ...[1, 2, 3].map((k) => generationPath(to, k))]) fs.rmSync(file, { force: true });
  if (!rows) return { moved: false };
  writeJsonDurable(to, rows, { indent: 2, inPlace: true });
  return { moved: true, ...(said ? { said } : {}) };
}

/** The parent's children: assign, unassign, keep running, and admission over them. */
export class ChildDaemons {
  readonly admission = new Admission(
    (project) => !!this.d.steady?.() && this.keepsPlaces(project),
    // w11648: a holder whose child is leaving or gone starts nothing, so no place waits for it
    () => (this.d.steady?.() && !this.d.holds().pressure ? (this.d.slotHolders?.() ?? []).filter((h) => !h.project || this.keepsPlaces(h.project)) : []),
  );
  private readonly children = new Map<string, Child>();
  private server?: { url: string; close(): Promise<void> };
  private serving?: Promise<void>;
  private stopped = false;
  /** One project's changes, one at a time (w11546). */
  private readonly turns = new Turns();
  private readonly platform: NodeJS.Platform;
  private readonly spawn: SpawnChild;
  private readonly now: () => number;
  private readonly procs: LeftoverProcs;
  /** w11614: every project daemon started and not seen to end, by this main daemon or the one before it, as on the disk. */
  private running?: RunningChild[];
  /** w11614: the end of a leftover one, by project: whether nothing of it runs any more. */
  private readonly clearing = new Map<string, Promise<boolean>>();
  /** w11614: when the portal was told that one could not be ended. */
  private readonly told = new Map<string, number>();

  /** w11567: the projects whose daemon ran in this process: none runs in it twice (insideProject.ts). */
  private readonly ranInside = new Set<string>();
  private readonly insideStarts: InsideStarts;

  private readonly d: ChildDaemonsDeps;

  constructor(d: ChildDaemonsDeps) {
    this.d = d;
    this.platform = d.platform ?? process.platform;
    this.spawn = d.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts));
    this.now = d.now ?? Date.now;
    this.procs = d.procs ?? realLeftoverProcs(this.platform);
    this.insideStarts = new InsideStarts(d.appDir, d.version);
  }

  private get file() {
    return childrenFile(this.d.appDir);
  }

  /** Whether any project is assigned here (only then does the parent's own start count its children). */
  active(): boolean {
    return this.children.size > 0;
  }

  /** w8946: true when a full-profile child daemon owns the machine's game sandboxes and Unity editors in place. */
  hasFullProfile(): boolean {
    // Not known: then they may be another daemon's.
    if (this.unreadable) return true;
    for (const c of this.children.values()) if (sharesParentRoot(c.rec.project, c.rec.profile) && c.rec.handedOver) return true;
    return false;
  }

  /** w11545: the project whose shared-root full-profile child waits for this machine's game sandboxes: no new worker of the parent goes in one. */
  waitingForSandboxes(): string | undefined {
    for (const c of this.children.values()) if (sharesParentRoot(c.rec.project, c.rec.profile) && !c.rec.handedOver) return c.rec.project;
    return undefined;
  }

  /** w11545: who held a game sandbox when the wait for them began; undefined: no wait, or not known yet. */
  handoverHolders(): string[] | undefined {
    for (const c of this.children.values()) if (sharesParentRoot(c.rec.project, c.rec.profile) && !c.rec.handedOver) return c.rec.holders;
    return undefined;
  }

  /** w11545: the project the parent's game sandboxes are handed over to. */
  sandboxOwner(): string | undefined {
    for (const c of this.children.values()) if (sharesParentRoot(c.rec.project, c.rec.profile) && c.rec.handedOver) return c.rec.project;
    return undefined;
  }

  /** w11573: whether process `pid` is one of its projects' daemons. */
  ownsPid(pid: number): boolean {
    return [...this.children.values()].some((c) => c.proc?.pid === pid) || this.left().some((r) => r.pid === pid);
  }

  isFull(project: string): boolean {
    return this.children.get(project)?.rec.profile === 'full';
  }

  /** w11819: the projects whose workers may build on this computer: their install folder when it is their own (light or own-root full), and whether their daemon runs. */
  growthProjects(): { project: string; root?: string; runs: boolean }[] {
    return [...this.children.values()].map((c) => ({ project: c.rec.project, ...(sharesParentRoot(c.rec.project, c.rec.profile) ? {} : { root: c.root }), runs: !!c.proc }));
  }

  leaving(project: string): { leaving: boolean; leavingSince?: string } {
    const rec = this.children.get(project)?.rec;
    return { leaving: !!rec?.leaving, ...(rec?.leavingSince ? { leavingSince: rec.leavingSince } : {}) };
  }

  /**
   * w11545: who else says what holds work on this root: the full-profile child that runs, and each one that ran here before
   * (its folder stays, and so do its workers' folders: nobody says any more which of them are finished).
   */
  sharedRootPeers(): SharedRootPeer[] {
    // No facts are read from that file: who else holds what here is not known, so nothing is judged free (w11545).
    if (this.unreadable) return [{ file: this.file }];
    const now = [...this.children.values()].filter((c) => sharesParentRoot(c.rec.project, c.rec.profile) && c.rec.handedOver).map((c) => ({ file: sharedRootFactsFile(childFiles(c.root).appDir) }));
    // One that runs here again says itself what it holds.
    const again = [...this.children.values()].filter((c) => sharesParentRoot(c.rec.project, c.rec.profile) && c.rec.handedOver).map((c) => this.retiredCopy(c.rec.project));
    return [...now, ...this.retired().filter((file) => !again.includes(file)).map((file) => ({ file, retired: true }))];
  }

  private retiredMemo?: string[];
  private get retiredFile() {
    return path.join(this.d.appDir, 'shared-root-retired.json');
  }
  private retired(): string[] {
    if (this.retiredMemo) return this.retiredMemo;
    try {
      const l = JSON.parse(fs.readFileSync(this.retiredFile, 'utf8')) as unknown;
      this.retiredMemo = Array.isArray(l) ? l.filter((x): x is string => typeof x === 'string') : [];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.d.log(`child daemons: ${this.retiredFile} cannot be read (${(e as Error).message}): nothing on this root is judged finished until it can`);
        return [this.retiredFile];
      }
      this.retiredMemo = [];
    }
    return this.retiredMemo;
  }
  private retiredCopy(project: string) {
    return path.join(this.d.appDir, 'shared-root-retired', `${project}.json`);
  }
  /**
   * Kept before the child is dropped: a restart in between must still know whose folders these are. Its last facts are
   * copied here, so they outlive its own folder. A child that never ran a worker leaves nothing to keep.
   */
  private retire(project: string, appDir: string) {
    const file = this.retiredCopy(project);
    let last: string | undefined;
    try {
      last = fs.readFileSync(sharedRootFactsFile(appDir), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      const ran = this.hostIds(path.join(appDir, 'hosts'));
      if (ran.length) {
        // Its word is gone, its workers' records are not: each keeps its folders.
        const facts: SharedRootFacts = { at: new Date(this.now()).toISOString(), project, pid: 0, connected: false, live: [], sessions: ran, folders: [], resumable: ran, wakes: [] };
        last = JSON.stringify(facts);
      }
    }
    if (last === undefined) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, last, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    if (!readSharedRootFacts(file)) this.d.log(`child daemons: what project ${project}'s daemon said last cannot be read (${file}): nothing on this root is judged finished while it is there`);
    const all = [...new Set([...this.retired(), file])];
    const tmp = `${this.retiredFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
    fs.renameSync(tmp, this.retiredFile);
    this.retiredMemo = all;
  }

  private hostIds(dir: string): string[] {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  }

  /** w8946: true when there is no full-profile child or it reported idleForGrow (0 live editors & 0 live sandbox workers). */
  isFullProfileIdleForGrow(): boolean {
    for (const c of this.children.values()) if (sharesParentRoot(c.rec.project, c.rec.profile) && c.rec.handedOver) return c.idleForGrow === true;
    return true;
  }

  /** w11545: idle, and it said it starts nothing there until the hold ends (its last report is up to 15 s old). */
  isFullProfileHoldingForGrow(): boolean {
    for (const c of this.children.values()) if (sharesParentRoot(c.rec.project, c.rec.profile) && c.rec.handedOver) return c.idleForGrow === true && c.holding === true;
    return true;
  }

  projects(): ChildRecord[] {
    return [...this.children.values()].map((c) => c.rec);
  }

  /**
   * w8913 S4 (docs/multi-project.md §6): each child's occupancy for the census, by project: its workers mid-turn (counted,
   * and admitted starts not yet counted), its share, and whether its child daemon runs. Counts only: nothing of what the
   * work is. Empty with no project assigned.
   */
  occupancy(): ProjectOccupancy[] {
    const now = this.now();
    return [...this.children.values()].map((c) => {
      const total = this.d.holds().total;
      const kept = Math.max(this.admission.kept(c.rec.project, now, total), this.admission.slotSeats(now, total, c.rec.project)); // w11648
      return {
        project: c.rec.project,
        workers: this.admission.used(c.rec.project, now),
        cap: c.rec.cap,
        reserve: c.rec.reserve,
        running: this.runs(c.rec.project),
        ...(kept ? { kept } : {}), // w11648
      };
    });
  }

  /** w11648: a child that runs, or is on its way back; not one that leaves, which starts nothing more. */
  private keepsPlaces(project: string): boolean {
    const c = this.children.get(project);
    return !!c && !c.rec.leaving && !c.stopping && (!!c.proc || this.now() - c.endedAt < CHILDREN.KEEP_PLACES_MS);
  }

  private runs(project: string): boolean {
    const c = this.children.get(project);
    return !!c?.proc && !c.stopping;
  }

  /** w11545: why the list of the children cannot be read; the game sandboxes are left alone until it can. */
  private unreadable?: string;
  /** w11573: when the portal was told so (this.now()), once it could hear it. */
  private unreadableSaid?: number;
  private readTimer?: ReturnType<typeof setTimeout>;
  private readAgain(e: Error | undefined): void {
    const was = this.unreadable;
    this.unreadable = e?.message;
    if (this.stopped) return;
    if (e) this.sayUnreadable(e.message);
    else if (this.unreadableSaid !== undefined) {
      this.unreadableSaid = undefined;
      this.d.send({ type: 'sandbox_event', text: 'the damaged list of the projects assigned here is gone: no project is assigned to this computer' });
    }
    if (!e) {
      // The file is gone (a person removed the damaged one): no children.
      if (was) this.d.onFullProfileChange?.(false);
      return;
    }
    if (was !== e.message) this.d.log(`child daemons: ${e.message}: this computer's game sandboxes are left alone until it can be read (tried again every ${CHILDREN.HANDOVER_LOOK_MS / 1000} s)`);
    if (!was) this.d.onFullProfileChange?.(true);
    this.readTimer = setTimeout(() => void this.start().catch((x: Error) => this.d.log(`child daemons: could not start them: ${x.message}`)), CHILDREN.HANDOVER_LOOK_MS);
    this.readTimer.unref?.();
  }

  /** w11573: nothing on this computer is cleaned and no project can be assigned until a person mends it, so the portal hears it. */
  private sayUnreadable(why: string) {
    if (this.d.linked?.() !== true) return;
    if (this.unreadableSaid !== undefined && this.now() - this.unreadableSaid < CHILDREN.LEFTOVER_SAY_MS) return;
    this.unreadableSaid = this.now();
    this.d.send({ type: 'sandbox_event', text: `${why}. Until it can, this computer cleans nothing, uses no game sandbox, starts no project's daemon and takes no project. Put a good ${this.file} back, or, where no project is connected, remove it and ${path.basename(childrenCopy(this.file))}` });
  }

  private sayReadable() {
    if (this.unreadableSaid === undefined) return;
    this.unreadableSaid = undefined;
    this.d.send({ type: 'sandbox_event', text: 'the list of the projects assigned here can be read again' });
  }

  /** At the parent's start: its children again, on its own (possibly new) code. No children.json: nothing at all. */
  async start(): Promise<void> {
    this.clearUnassigned();
    if (this.stopped || !fs.existsSync(this.file)) return this.readAgain(undefined);
    let list: ChildRecord[];
    try {
      list = readChildren(this.file);
    } catch (e) {
      return this.readAgain(e as Error);
    }
    const were = this.unreadable !== undefined;
    this.unreadable = undefined;
    this.sayReadable();
    if (were && !list.some((c) => sharesParentRoot(c.project, c.profile) && c.handedOver)) this.d.onFullProfileChange?.(false);
    for (const rec of list) {
      try {
        const root = childRootOf(this.d.cfg.root ?? '', rec.project, this.platform, { allowFinalFactory: rec.profile === 'full' });
        this.children.set(rec.project, { rec, root, attempts: 0, endedAt: this.now() });
        this.admission.set(rec.project, { cap: rec.cap, reserve: rec.reserve });
      } catch (e) {
        this.d.log(`child daemons: ${rec.project}: ${(e as Error).message}`);
      }
    }
    if (!this.children.size) return;
    if (this.hasFullProfile()) this.d.onFullProfileChange?.(true);
    try {
      this.writeFences();
    } catch (e) {
      this.d.log(`child daemons: could not write their fences: ${(e as Error).message}`);
    }
    await this.ensureServer().catch((e: Error) => this.d.log(`child daemons: the machine's admission could not listen: ${e.message}`));
    for (const c of this.children.values()) {
      if (runsInside(c.rec)) {
        this.d.log(`child daemons: project ${c.rec.project}: ${INSIDE_SAID}`);
        // One the last main daemon left running is a second one too. Its agents run on.
        void this.clearLeftover(c.rec.project);
        continue;
      }
      if (ownDaemonToo(c.rec)) this.d.log(`child daemons: project ${c.rec.project} is marked to run inside this computer's main program, which this release cannot do: its own program does its work, in the same folders`);
      c.unwritten = true;
      if (sharesParentRoot(c.rec.project, c.rec.profile) && !c.rec.handedOver) this.takeSandboxes(c);
      else if (!(c.rec.leaving && c.rec.forced)) this.launchOrAgain(c);
      // Whatever became of its start: one being unassigned is seen to its end.
      if (c.rec.leaving) this.drain(c);
    }
  }

  /**
   * project_assign: its root, config and credential, then its daemon (again, on a new credential).
   * w11546: one project's assign, unassign and sync run one after another, in the order they came. An unassign that came
   * while an assign was still making its folders found no child, did nothing, and the child then ran unrecorded.
   */
  assign(project: string, cap: number, reserve: number, token: string, profile: 'light' | 'full' = 'light'): Promise<void> {
    return this.turns.run(String(project), () => this.assignNow(project, cap, reserve, token, profile));
  }

  private async assignNow(project: string, cap: number, reserve: number, token: string, profile: 'light' | 'full'): Promise<void> {
    let taken: Child | undefined;
    try {
      if (!this.d.cfg.root) throw new Error('this daemon has no worker root: a child daemon needs a root install');
      if (this.unreadable) throw new Error(this.unreadable);
      if (!Number.isInteger(cap) || cap < 1 || cap > 64 || !Number.isInteger(reserve) || reserve < 0 || reserve > cap) throw new Error(`cap ${cap} and reserve ${reserve}: a cap from 1 to 64 and a reserve from 0 to the cap`);
      if (typeof token !== 'string' || !token.trim() || /\s/.test(token.trim())) throw new Error('no credential came with it');
      if (sharesParentRoot(project, profile)) {
        const other = [...this.children.values()].find((x) => x.rec.project !== project && sharesParentRoot(x.rec.project, x.rec.profile));
        if (other) throw new Error(`project ${other.rec.project} already holds the shared-root full-profile assignment on this machine`);
      }
      let was = this.children.get(project)?.rec;
      if (was && runsInside(was)) throw new Error(INSIDE_SAID);
      if (was && sharesParentRoot(project, was.profile) !== sharesParentRoot(project, profile)) throw new Error(`it is assigned with the ${was.profile ?? 'light'} profile here: unassign it first`);
      const root = childRootOf(this.d.cfg.root, project, this.platform, { allowFinalFactory: profile === 'full' });
      const f = childFiles(root);
      for (const dir of [root, f.appDir, f.logs, f.tmp]) fs.mkdirSync(dir, { recursive: true });
      // Owner-only before the credential is in it.
      await (this.d.lockSecrets ?? ((dir) => lockSecrets(dir, this.platform)))(f.secrets);
      fs.writeFileSync(f.token, `${token.trim()}\n`, { mode: 0o600 });
      // Read again: while that ran, its sandboxes may have gone back to the parent (giveBack), and two daemons would have them.
      was = this.children.get(project)?.rec;
      const rec: ChildRecord = {
        project,
        cap,
        reserve,
        ...(profile === 'full' ? { profile: 'full' as const } : {}),
        ...(was?.handedOver ? { handedOver: true as const } : {}),
        ...(was?.holders && !was.handedOver ? { holders: was.holders } : {}),
        assignedAt: was?.assignedAt ?? new Date(this.now()).toISOString(),
        ...(was && ownDaemonToo(was) ? { inside: was.inside } : {}),
      };
      let c = this.children.get(project);
      if (c) {
        this.commit(c, rec);
        clearTimeout(c.wait);
        c.waitSaid = undefined;
      } else {
        this.save([...this.projects(), rec]);
        c = { rec, root, attempts: 0, endedAt: this.now() };
        this.children.set(project, c);
      }
      taken = c;
      // Never in the parent's log, whatever line names it (review of S3, item 7).
      addSecretValues([token.trim()]);
      this.admission.set(project, { cap, reserve });
      this.writeConfig(c);
      this.writeFences();
      await this.ensureServer();
      this.writeChannel(c);
      c.unwritten = false;
      this.d.log(`child daemons: assigned to project ${project} (cap ${cap}, reserve ${reserve}${profile === 'full' ? ', profile full' : ''}); its root ${root}`);
      if (c.proc) {
        c.restart = true;
        this.stopProc(c);
      } else if (sharesParentRoot(project, profile) && !rec.handedOver) this.takeSandboxes(c);
      else this.launch(c);
    } catch (e) {
      this.d.log(`child daemons: could not take project ${project}: ${(e as Error).message}`);
      this.d.send({ type: 'project_rollout', project, ok: false, why: `the machine could not take the assignment: ${(e as Error).message}` });
      // Written down as assigned: its start is tried again, as at the main daemon's start.
      if (!taken) return;
      taken.failed = true;
      taken.unwritten = true;
      if (taken.proc) {
        taken.restart = true;
        this.stopProc(taken);
      } else if (sharesParentRoot(project, profile) && !taken.rec.handedOver) this.again(taken, () => this.takeSandboxes(taken!));
      else this.exited(taken);
    }
  }

  /** project_unassign: its daemon stops; its folder stays (its workers' work in it is the person's to keep or delete). */
  unassign(project: string, force = false): Promise<void> {
    return this.turns.run(String(project), () => this.unassignNow(project, force));
  }

  private async unassignNow(project: string, force: boolean): Promise<void> {
    if (this.unreadable) throw new Error(this.unreadable);
    const c = this.children.get(project);
    if (!c) return this.d.send({ type: 'project_unassigned', project });
    if (runsInside(c.rec)) return this.tellList(project, `project ${project} is not unassigned: ${INSIDE_SAID}`);
    if (c.rec.handedOver) {
      // w11545: the sandboxes are its until nothing of it runs; only then do they come back and does it go.
      const { leaving, forced } = c.rec;
      if (leaving && (forced || !force)) {
        // The portal may have started again since: it hears once more what this waits for.
        c.runsSaid = undefined;
        this.sayRuns(c);
        return this.drain(c);
      }
      try {
        this.commit(c, { ...c.rec, leaving: true, leavingSince: c.rec.leavingSince ?? new Date(this.now()).toISOString(), ...(force ? { forced: true as const } : {}) });
      } catch (e) {
        return this.unassignLater(c, e as Error, force);
      }
      if (force) this.d.log(`child daemons: project ${project} is unassigned by force: its daemon stops, and its workers that still run here are ended`);
      if (leaving) return this.drain(c);
      c.drained = false;
      c.runs = undefined;
      c.runsSaid = undefined;
      this.d.log(`child daemons: project ${project} is being unassigned: its daemon starts nothing more, and goes once its workers' turns have ended`);
      this.drain(c);
      return;
    }
    try {
      this.drop(c);
    } catch (e) {
      return this.unassignLater(c, e as Error);
    }
    this.d.log(`child daemons: unassigned from project ${project}; its daemon stops and its folder ${c.root} stays`);
    c.stopping = true;
    clearTimeout(c.rollout);
    clearTimeout(c.backoff);
    this.stopProc(c);
    await c.exited;
    // One left behind by the last main daemon goes too. What cannot be ended was said, and is tried again at the next start.
    await this.clearLeftover(project);
    this.d.send({ type: 'project_unassigned', project });
  }

  /** It could not be written down (a full disk): asked again here, unless it is assigned again first (assignNow ends the wait). */
  private unassignLater(c: Child, e: Error, force = false) {
    this.sayWait(c, `could not be unassigned: ${e.message}; tried again`);
    this.again(c, () => void this.unassign(c.rec.project, force));
  }

  private drop(c: Child) {
    // First: with the child gone from here and not from the disk, nobody would try again (w11545).
    this.save(this.projects().filter((r) => r.project !== c.rec.project));
    clearTimeout(c.wait);
    this.children.delete(c.rec.project);
    this.admission.drop(c.rec.project);
    this.writeFences();
    if (sharesParentRoot(c.rec.project, c.rec.profile) && !c.rec.handedOver) this.d.onHandoverWait?.();
  }

  private again(c: Child, next: () => void) {
    clearTimeout(c.wait);
    if (this.stopped) return;
    c.wait = setTimeout(next, CHILDREN.HANDOVER_LOOK_MS);
    c.wait.unref?.();
  }

  private sayWait(c: Child, why: string) {
    if (c.waitSaid === why) return;
    c.waitSaid = why;
    this.d.log(`child daemons: project ${c.rec.project}: ${why}`);
  }

  /**
   * w11545: the game sandboxes change hands only when no worker of the parent holds one (its uncommitted files are there, its
   * editor is in use) and nothing of the pool is under way. Until then the child is not started, and the hub is told why.
   */
  private takeSandboxes(c: Child) {
    if (this.stopped || c.stopping || this.children.get(c.rec.project) !== c || c.rec.handedOver) return;
    if (!c.rec.holders) {
      const holders = this.d.handoverHolders?.();
      try {
        if (holders) this.commit(c, { ...c.rec, holders });
      } catch (e) {
        this.sayWait(c, `could not write down who holds the game sandboxes: ${(e as Error).message}; tried again`);
        return this.again(c, () => this.takeSandboxes(c));
      }
    }
    const block = this.d.handoverBlock?.();
    if (block) {
      if (!c.waitSaid) this.d.onHandoverWait?.();
      const why = `waits for this computer's game sandboxes: ${block}`;
      if (c.waitSaid !== why) this.d.send({ type: 'project_rollout', project: c.rec.project, ok: false, why });
      c.failed = true;
      this.sayWait(c, why);
      return this.again(c, () => this.takeSandboxes(c));
    }
    try {
      const parentSb = path.join(this.d.appDir, 'sandboxes.json');
      const childSb = path.join(childFiles(c.root).appDir, 'sandboxes.json');
      fs.mkdirSync(path.dirname(childSb), { recursive: true });
      const { said } = moveSandboxList(parentSb, childSb, true);
      if (said) this.tellList(c.rec.project, `this computer's ${said}`);
      const { holders: _waited, ...rec } = c.rec;
      this.commit(c, { ...rec, handedOver: true });
    } catch (e) {
      this.sayWait(c, `could not hand the game sandboxes over: ${(e as Error).message}; tried again`);
      return this.again(c, () => this.takeSandboxes(c));
    }
    c.waitSaid = undefined;
    this.d.log(`child daemons: the game sandboxes are project ${c.rec.project}'s now`);
    // The parent's pool is empty before the child starts: never two daemons with them.
    this.d.onFullProfileChange?.(true);
    this.launchOrAgain(c);
  }

  /** Whether `c` is being unassigned, and nothing took over from that while something else was awaited. */
  private isLeaving(c: Child): boolean {
    return !this.stopped && !c.stopping && this.children.get(c.rec.project) === c && !!c.rec.leaving;
  }

  /** w11573: what of a child runs, by its agent hosts' own records; none: nothing. */
  private async hosts(appDir: string): Promise<HostRun[]> {
    const r = (await this.d.hostsRun?.(appDir)) ?? false;
    return Array.isArray(r) ? r : r ? [{ id: '?' }] : [];
  }

  /** w11573: the portal hears which workers a disconnect waits for: when that changes, and when it asks again. */
  private sayRuns(c: Child) {
    if (!c.rec.leaving || !c.runs) return;
    const said = JSON.stringify(c.runs);
    if (said === c.runsSaid) return;
    c.runsSaid = said;
    this.d.send({ type: 'project_leaving', project: c.rec.project, ...(c.rec.leavingSince ? { since: c.rec.leavingSince } : {}), running: c.runs });
  }

  /** w11545: until nothing of a leaving child runs; then its daemon stops, and the parent has the sandboxes as it left them. */
  private drain(c: Child) {
    if (!this.isLeaving(c)) return;
    if (c.looking) {
      c.lookAgain = true;
      return;
    }
    c.looking = true;
    void this.drainLook(c)
      .catch((e: Error) => {
        this.sayWait(c, `could not see whether its workers still run: ${e.message}; tried again`);
        if (this.isLeaving(c)) this.again(c, () => this.drain(c));
      })
      .finally(() => {
        c.looking = false;
        if (!c.lookAgain) return;
        c.lookAgain = false;
        this.drain(c);
      });
  }

  private async drainLook(c: Child): Promise<void> {
    const appDir = childFiles(c.root).appDir;
    let over = c.rec.forced === true || (!!c.proc && c.drained === true);
    if (!over && !c.proc) {
      // A child that cannot run says nothing: then its agent hosts alone tell.
      const run = await this.hosts(appDir);
      if (!this.isLeaving(c)) return;
      over = c.rec.forced === true || (!c.proc && !run.length);
      if (!over && !c.proc) {
        c.runs = run.map((h) => ({ id: h.id, ...(h.sandbox ? { sandbox: h.sandbox } : {}), what: 'its agent runs; its project\'s daemon does not' }));
        this.sayRuns(c);
      }
    }
    if (!over) {
      this.sayWait(c, 'being unassigned; its workers still run here');
      return this.again(c, () => this.drain(c));
    }
    await this.giveBack(c, appDir).catch((e: Error) => {
      this.sayWait(c, `could not give the game sandboxes back: ${e.message}; tried again`);
      c.stopping = false;
      // Assigned again meanwhile: it goes on.
      if (!c.rec.leaving) return this.launchOrAgain(c);
      this.again(c, () => this.drain(c));
    });
  }

  /** w11573: a forced disconnect, once the project's daemon has ended: its workers' hosts, each only once it is known to be one. */
  private async endHosts(c: Child, run: HostRun[]): Promise<void> {
    const left: string[] = [];
    await Promise.all(
      run.map(async (h) => {
        const end = this.d.endHost;
        const r = !end ? { stopped: false, what: 'this daemon cannot end it' } : h.pid === undefined || !h.startedAt ? { stopped: false, what: 'its record cannot be read' } : await end({ id: h.id, pid: h.pid, startedAt: h.startedAt }).catch((e: Error) => ({ stopped: false, what: e.message }));
        this.d.log(`child daemons: project ${c.rec.project}: forced: worker ${h.id}${h.sandbox ? ` in ${h.sandbox}` : ''}: ${r.what}`);
        if (!r.stopped) left.push(`worker ${h.id} could not be ended: ${r.what}`);
      }),
    );
    if (!left.length) return;
    const why = left.sort().join('; ');
    if (c.forceSaid !== why) this.d.send({ type: 'project_rollout', project: c.rec.project, ok: false, why: `the forced disconnect goes on being tried: ${why}` });
    c.forceSaid = why;
    throw new Error(why);
  }

  private async giveBack(c: Child, appDir: string): Promise<void> {
    const project = c.rec.project;
    c.stopping = true;
    clearTimeout(c.rollout);
    clearTimeout(c.backoff);
    if (c.proc) {
      this.stopProc(c);
      await c.exited;
    }
    // w11614: never while one the last main daemon left behind may still work in them.
    if (!(await this.clearLeftover(project))) throw new Error('its old daemon still runs');
    if (this.stopped) return;
    // Assigned again while it stopped: it goes on, the sandboxes still its.
    const stays = () => {
      if (c.rec.leaving) return false;
      c.stopping = false;
      this.launchOrAgain(c);
      return true;
    };
    if (stays()) return;
    let run = await this.hosts(appDir);
    if (this.stopped || stays()) return;
    if (run.length && c.rec.forced) {
      await this.endHosts(c, run);
      run = await this.hosts(appDir);
      if (this.stopped || stays()) return;
      if (run.length) throw new Error(`worker ${run.map((h) => h.id).join(', ')} still runs`);
    }
    if (run.length) {
      // It started one after its last word (it may have come back from a crash): it goes on until that one has ended too.
      c.stopping = false;
      c.drained = false;
      this.launchOrAgain(c);
      return this.again(c, () => this.drain(c));
    }
    const own = path.join(this.d.appDir, 'sandboxes.json');
    const list = moveSandboxList(path.join(appDir, 'sandboxes.json'), own, false);
    if (list.said) this.tellList(project, `project ${project}'s ${list.said}`);
    if (!list.moved && fs.existsSync(own)) {
      // It was handed one, so every version of it is damaged or gone. No retry brings it back: the older list serves, and a person is told.
      const why = `project ${project}'s list of game sandboxes is lost: the one from before it was assigned is used again. A sandbox made since is not in it; its folder and files stay on this computer`;
      this.tellList(project, why);
    }
    this.retire(project, appDir);
    this.drop(c);
    this.d.log(`child daemons: unassigned from project ${project}; its folder ${c.root} stays, and the game sandboxes are the hub's again`);
    this.d.onFullProfileChange?.(false);
    this.d.send({ type: 'project_unassigned', project });
  }

  private tellList(project: string, why: string) {
    this.d.log(`child daemons: ${why}`);
    this.d.send({ type: 'project_rollout', project, ok: false, why });
  }

  /**
   * project_sync at each welcome: a cap or reserve changed is taken; a project the portal names as `gone` stops. One it names in
   * neither list goes on (w11567): a list cut short, or from a portal that lost its records, never ends a project's workers.
   */
  async sync(list: { project: string; cap: number; reserve: number }[], goneList?: string[]): Promise<void> {
    const want = new Map(list.filter((p) => p && typeof p.project === 'string').map((p) => [p.project, p]));
    // All asked at once, in each project's own turn: an assign that comes after this sync is not undone by it.
    const named = new Set(Array.isArray(goneList) ? goneList : []);
    const missing = [...new Set([...this.children.keys(), ...this.turns.keys()])].filter((project) => !want.has(project));
    const gone = missing.filter((project) => named.has(project));
    for (const project of missing) if (!named.has(project)) this.d.log(`child daemons: the portal's list leaves out project ${project} without saying it was unassigned: it goes on (w11567)`);
    await Promise.all([...gone.map((project) => this.unassign(project)), ...[...want].map(([project, p]) => this.turns.run(project, async () => this.syncOne(project, p)))]);
  }

  private syncOne(project: string, p: { cap: number; reserve: number }): void {
    const c = this.children.get(project);
    if (!c) {
      this.d.send({ type: 'project_rollout', project, ok: false, why: 'the hub lists this machine for the project but its daemon has no child for it: assign it again' });
      return;
    }
    if (runsInside(c.rec)) {
      // Once: a sync comes at each welcome.
      if (!c.failed) this.d.send({ type: 'project_rollout', project, ok: false, why: INSIDE_SAID });
      c.failed = true;
      return;
    }
    if (Number.isInteger(p.cap) && Number.isInteger(p.reserve) && p.cap >= 1 && p.reserve >= 0 && p.reserve <= p.cap && (c.rec.cap !== p.cap || c.rec.reserve !== p.reserve)) {
      this.commit(c, { ...c.rec, cap: p.cap, reserve: p.reserve });
      this.admission.set(project, { cap: p.cap, reserve: p.reserve });
      this.writeConfig(c);
    }
  }

  /** A child's report over the admission channel: linked on the parent's version ends its rollout wait. */
  reported(project: string, r: ChildReport): void {
    const c = this.children.get(project);
    if (!c) return;
    if (r.idleForGrow !== undefined) c.idleForGrow = r.idleForGrow;
    c.holding = r.holding === true;
    c.drained = !!c.rec.leaving && r.drained === true;
    // Of a child that is not leaving it says nothing the portal asked for.
    if (c.rec.leaving && r.running) {
      c.runs = r.running;
      this.sayRuns(c);
    }
    if (!r.linked) return;
    if (r.version !== undefined && r.version !== this.d.version) {
      this.failRollout(c, `its child daemon says hello on ${r.version}, not the parent's ${this.d.version}`);
      return;
    }
    clearTimeout(c.rollout);
    c.rollout = undefined;
    if (c.failed) {
      c.failed = false;
      this.d.send({ type: 'project_rollout', project, ok: true });
    }
  }

  /** With the parent: each child is asked to stop (its stdin ends), then killed if it has not. */
  async stopAll(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.readTimer);
    const all = [...this.children.values()];
    for (const c of all) {
      c.stopping = true;
      clearTimeout(c.wait);
      clearTimeout(c.rollout);
      clearTimeout(c.backoff);
      this.stopProc(c);
    }
    await Promise.all(all.map((c) => c.exited));
    await this.server?.close();
  }

  /** w11567: after stopAll(): the daemons in this process are shut down (or were given up on, STOP_KILL_MS). They end with it, so it waits. */
  async insideEnded(): Promise<void> {
    await Promise.all([...this.children.values()].filter((c) => c.inside).map((c) => c.exited));
  }

  /** Every child's secrets folder: the parent's runs may never read one (review of S3, item 1; daemon.ts secretsDirs). */
  secretsDirs(): string[] {
    return [...this.children.values()].map((c) => childFiles(c.root).secrets);
  }

  /** w8946: every child's appDir, so the parent's Windows read-fence labeller covers child daemon folders and read-backs. */
  appDirs(): string[] {
    return [...this.children.values()].map((c) => childFiles(c.root).appDir);
  }

  /**
   * Each child's fence (review of S3, item 1): its read-fence mode is the parent's, and its runs are fenced from the parent's
   * secrets and every other child's (fence.json, read by the child at each run's start). Called at start, at every change of
   * the children, and when the hub switches the parent's read fence (daemon.ts setReadFence). A child it cannot write is logged.
   */
  writeFences(): void {
    const mode = readFenceMode(this.d.appDir);
    const parent = this.d.cfg.root ? secretsDirs(this.d.cfg.root, this.d.cfg.tokenFile) : [];
    for (const c of this.children.values()) {
      try {
        const f = childFiles(c.root);
        fs.mkdirSync(f.appDir, { recursive: true });
        const others = [...this.children.values()].filter((o) => o !== c).map((o) => childFiles(o.root).secrets);
        const fence: ChildFence = { secrets: [...parent, ...others], codeAppDir: path.resolve(this.d.appDir) };
        fs.writeFileSync(childFenceFile(f.appDir), JSON.stringify(fence, null, 2), { mode: 0o600 });
        writeReadFenceMode(f.appDir, mode);
      } catch (e) {
        this.d.log(`child daemons: could not write project ${c.rec.project}'s fence: ${(e as Error).message}`);
      }
    }
  }

  /** On the disk whole before it counts (a full disk or a locked file throws, and nothing has changed). */
  private save(list: ChildRecord[] = this.projects()) {
    fs.mkdirSync(this.d.appDir, { recursive: true });
    const text = JSON.stringify(list, null, 2);
    for (const file of [childrenCopy(this.file), this.file]) {
      const tmp = `${file}.tmp`;
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
    }
  }

  /** w11545: a child's record changes here only once it has on the disk: a restart must find the owner that this process acts on. */
  private commit(c: Child, rec: ChildRecord) {
    this.save(this.projects().map((r) => (r.project === rec.project ? rec : r)));
    c.rec = rec;
  }

  private writeConfig(c: Child) {
    const f = childFiles(c.root);
    fs.mkdirSync(f.appDir, { recursive: true });
    const cfg = sharesParentRoot(c.rec.project, c.rec.profile)
      ? fullChildConfig({ ...this.d.cfg, ...this.d.locks?.() }, c.rec.project, c.rec.cap, c.root)
      : c.rec.profile === 'full'
        ? ownRootFullChildConfig(this.d.cfg, c.rec.project, c.rec.cap, c.root, path.resolve(this.d.appDir))
        : childConfig(this.d.cfg, c.rec.project, c.rec.cap, c.root, path.resolve(this.d.appDir));
    fs.writeFileSync(f.config, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }

  /** A new token for the child at each parent start (only in memory here and in the child's secrets folder). */
  private writeChannel(c: Child) {
    if (!this.server) throw new Error('the admission channel is not listening');
    c.token = newChildToken();
    const f = childFiles(c.root);
    fs.writeFileSync(f.channel, JSON.stringify({ url: this.server.url, token: c.token }), { mode: 0o600 });
  }

  private ensureServer(): Promise<void> {
    this.serving ??= startAdmissionServer({
      admission: this.admission,
      projectOf: (token) => [...this.children.values()].find((c) => c.token && sameToken(c.token, token))?.rec.project,
      holds: () => this.d.holds(),
      reported: (project, r) => this.reported(project, r),
      ...(this.d.reportReply ? { reportReply: (project, knowsWorkers) => this.d.reportReply!(project, knowsWorkers) } : {}),
      log: (line) => this.d.log(line),
      now: this.now,
    }).then(
      (s) => {
        this.server = s;
        this.d.log(`child daemons: the machine's admission listens at ${s.url}`);
      },
      (e: Error) => {
        this.serving = undefined;
        throw e;
      },
    );
    return this.serving;
  }

  /** w11614: the list as it is on the disk. One that cannot be read says nothing of what runs: the daemons start as before it was kept. */
  private left(): RunningChild[] {
    if (this.running) return this.running;
    try {
      this.running = readRunning(runningFile(this.d.appDir));
    } catch (e) {
      this.d.log(`child daemons: the list of the project daemons that ran cannot be read, so one left behind would not be found: ${(e as Error).message}`);
      this.running = [];
    }
    return this.running;
  }

  private keepRunning(rows: RunningChild[]) {
    writeRunning(runningFile(this.d.appDir), rows);
    this.running = rows;
  }

  /** One that is gone. Left in the list by a full disk, it is found gone at the next start. */
  private forget(rec: RunningChild) {
    const rows = this.left().filter((r) => r !== rec);
    try {
      this.keepRunning(rows);
    } catch (e) {
      this.running = rows;
      this.d.log(`child daemons: could not write down that project ${rec.project}'s daemon (pid ${rec.pid}) is gone: ${(e as Error).message}`);
    }
  }

  /** w11614: whether the last main daemon's daemon of this project may still run. */
  private leftover(project: string): RunningChild | undefined {
    const c = this.children.get(project);
    for (const rec of this.left().filter((r) => r.project === project && r.pid !== c?.proc?.pid)) {
      if (this.procs.alive(rec.pid)) return rec;
      this.forget(rec);
    }
    return undefined;
  }

  /** w11614: ends it. True: none runs any more. Asked twice, it is ended once. */
  private clearLeftover(project: string): Promise<boolean> {
    const going = this.clearing.get(project);
    if (going) return going;
    const rec = this.leftover(project);
    if (!rec) return Promise.resolve(true);
    const which = `project ${project}'s daemon of before this main daemon's start (pid ${rec.pid}, started ${new Date(rec.from).toISOString()})`;
    this.d.log(`child daemons: ${which} still runs: it is ended before another starts`);
    const end = endLeftover(rec, this.procs, () => this.stopped)
      .catch((e: Error) => ({ ok: false, what: e.message }))
      .then((r) => {
        this.clearing.delete(project);
        if (r.ok) {
          this.d.log(`child daemons: ${which}: ${r.what}`);
          this.forget(rec);
          this.told.delete(project);
          return this.clearLeftover(project);
        }
        if (this.stopped) return false;
        const c = this.children.get(project);
        this.d.log(`child daemons: ${which} still runs and could not be ended: ${r.what}. No second one is started beside it; tried again ${c ? 'soon' : 'at the next start'}`);
        if (c) c.failed = true;
        // Said once an hour, not at every try, and only counted as said when the portal can hear it.
        if ((this.d.linked?.() ?? true) && this.now() - (this.told.get(project) ?? -Infinity) >= CHILDREN.LEFTOVER_SAY_MS) {
          this.told.set(project, this.now());
          this.d.send({ type: 'project_rollout', project, ok: false, why: `its old daemon (pid ${rec.pid}, started ${new Date(rec.from).toISOString()}) still runs and could not be ended: ${r.what}. No second one is started beside it, as both would take the same workers. The workers run on` });
        }
        return false;
      });
    this.clearing.set(project, end);
    return end;
  }

  /** w11614: one of a project that is not assigned here any more. */
  private clearUnassigned() {
    let list: ChildRecord[];
    try {
      list = readChildren(this.file);
    } catch {
      return; // start() says so, and looks again
    }
    for (const project of new Set(this.left().map((r) => r.project))) if (!list.some((r) => r.project === project)) void this.clearLeftover(project);
  }

  private launch(c: Child) {
    if (this.stopped || c.stopping || c.proc || runsInside(c.rec)) return;
    // w11614: two daemons of one project would both take its agent hosts, and both tell its portal of them.
    if (this.clearing.has(c.rec.project) || this.leftover(c.rec.project)) {
      if (c.clearing) return;
      c.clearing = true;
      void this.clearLeftover(c.rec.project).then((ok) => {
        c.clearing = false;
        if (ok) this.launchOrAgain(c);
        else this.exited(c);
      });
      return;
    }
    if (this.ranInside.has(c.rec.project)) {
      // Its last one may have left something running here, and a second one beside that would be two on the same folders.
      this.d.inside?.restartMain(`project ${c.rec.project}'s daemon ran in this program and is to start again`);
      return;
    }
    const f = childFiles(c.root);
    fs.mkdirSync(f.logs, { recursive: true });
    fs.mkdirSync(f.tmp, { recursive: true });
    try {
      if (fs.statSync(f.log).size > CHILDREN.LOG_ROTATE_BYTES) fs.renameSync(f.log, `${f.log}.1`);
    } catch {
      // no log yet
    }
    const rules = childRulesFor(this.d.cfg, c.rec.project);
    if (rules.own.length) this.d.log(`project ${c.rec.project}: its own rules on this computer (childRuleModes): ${rules.own.join(', ')} (w11556)`);
    for (const odd of rules.odd) this.d.log(`project ${c.rec.project}: ${odd}: not used (w11556)`);
    const env = childEnv(this.d.env ?? process.env, this.d.cfg.root ?? '', c.root, this.platform, sharesParentRoot(c.rec.project, c.rec.profile), childRuleMode(rules.rules.childGithubMode) === 'on');
    const inside = this.startsInside(c);
    const fd = inside ? undefined : fs.openSync(f.log, 'a');
    let proc: ChildProc;
    const from = Date.now();
    try {
      proc = inside ? this.launchInside(c, inside, f.config, env) : this.spawn(process.execPath, [...this.d.nodeArgs, this.d.script, f.config], {
        cwd: path.dirname(path.dirname(this.d.script)),
        env,
        stdio: ['pipe', fd, fd],
        windowsHide: true,
      });
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    c.proc = proc;
    c.inside = !!inside;
    c.startedAt = this.now();
    let run: RunningChild | undefined;
    let unkept: Error | undefined;
    if (proc.pid !== undefined) {
      const mark = this.procs.mark(proc.pid);
      run = { project: c.rec.project, pid: proc.pid, from, to: Date.now(), ...(mark ? { mark } : {}), script: this.d.script, config: f.config };
      try {
        this.keepRunning([...this.left(), run]);
      } catch (e) {
        unkept = e as Error;
      }
    }
    this.d.log(`child daemons: started project ${c.rec.project}'s daemon (${inside ? 'in this program' : `pid ${proc.pid ?? '?'}`})`);
    clearTimeout(c.rollout);
    c.rollout = setTimeout(() => this.failRollout(c, `its child daemon said no hello on the parent's version ${this.d.version} within ${Math.round(CHILDREN.ROLLOUT_MS / 60_000)} min; the last line of its log: ${lastLine(f.log) ?? 'none'}`), CHILDREN.ROLLOUT_MS);
    c.rollout.unref?.();
    c.exited = new Promise<void>((resolve) => {
      let over = false;
      const ended = (how: string) => {
        if (over) return;
        over = true;
        clearTimeout(c.killTimer);
        if (c.proc === proc) c.proc = undefined;
        // w11648: one that keeps crashing renews nothing, so its places are given up in the end
        if (this.now() - (c.startedAt ?? 0) >= CHILDREN.UP_RESET_MS) c.endedAt = this.now();
        clearTimeout(c.lasted);
        if (inside && (this.stopped || c.stopping || c.restart)) this.insideStarts.lasted(c.rec.project);
        if (run && !unkept) this.forget(run);
        // What it said of its workers was that process's: the next one says it anew.
        c.drained = false;
        this.d.log(`child daemons: project ${c.rec.project}'s daemon ${how}`);
        resolve();
        this.exited(c);
      };
      proc.once('exit', (code, signal) => ended(`exited (${signal ?? `code ${code}`})`));
      // A process that never started fires only 'error' (review of S3, item 6): it ends here, so it is started again.
      proc.once('error', (e: Error) => (proc.pid === undefined ? ended(`could not start: ${e.message}`) : this.d.log(`child daemons: project ${c.rec.project}'s daemon: ${e.message}`)));
    });
    if (unkept) {
      // Unknown to the next main daemon, it could be left beside another for good: it goes now, and is started again.
      this.failRollout(c, `its child daemon could not be written down as started, so it is stopped and started again: ${unkept.message}`);
      proc.kill('SIGKILL');
    }
  }

  /** w11567: how the project's daemon is started in this process, or undefined: it gets a process of its own. */
  private startsInside(c: Child): StartInside | undefined {
    const { project, profile } = c.rec;
    if (!this.d.inside || profile === 'full' || childProgram(this.d.cfg, project) !== 'main') return undefined;
    if (this.insideStarts.begin(project)) return this.d.inside.start;
    const text = `project ${project}'s daemon gets a process of its own on ${this.d.cfg.id}, not this program as childProgram says: ${InsideStarts.MAX_STARTS} starts in this program did not last on version ${this.d.version}, or they could not be counted (w11567)`;
    this.d.log(`child daemons: ${text}`);
    this.d.send({ type: 'sandbox_event', text });
    return undefined;
  }

  private launchInside(c: Child, start: StartInside, config: string, env: NodeJS.ProcessEnv): ChildProc {
    const { project } = c.rec;
    this.ranInside.add(project);
    clearTimeout(c.lasted);
    c.lasted = setTimeout(() => this.insideStarts.lasted(project), CHILDREN.UP_RESET_MS);
    c.lasted.unref?.();
    return insideProc(start, config, env, {
      failed: (e) => this.d.log(`child daemons: project ${project}'s daemon did not start in this program: ${e.stack ?? e.message}`),
      stuck: () => this.stopped || this.d.inside?.restartMain(`project ${project}'s daemon runs in this program and did not stop when asked`),
    });
  }

  /** w11545: a start that fails at once (no log file, no more processes) is tried again as after any exit, never thrown from a timer. */
  private launchOrAgain(c: Child) {
    if (this.stopped || c.stopping || c.proc) return;
    try {
      if (c.unwritten) {
        // Listened for again, for the next try.
        if (!this.server) void this.ensureServer().catch(() => {});
        this.writeConfig(c);
        this.writeChannel(c);
        c.unwritten = false;
      }
      this.launch(c);
    } catch (e) {
      const why = `could not start its child daemon: ${(e as Error).message}`;
      if (c.failed) this.d.log(`child daemons: project ${c.rec.project}: ${why}`);
      else this.failRollout(c, why);
      this.exited(c);
    }
  }

  private exited(c: Child) {
    if (this.stopped || c.stopping || this.children.get(c.rec.project) !== c) return;
    if (c.restart) {
      c.restart = false;
      c.attempts = 0;
      this.launchOrAgain(c);
      return;
    }
    if (c.startedAt !== undefined && this.now() - c.startedAt >= CHILDREN.UP_RESET_MS) c.attempts = 0;
    const wait = Math.min(CHILDREN.BACKOFF_MAX_MS, CHILDREN.BACKOFF_MS * 2 ** c.attempts);
    c.attempts++;
    this.d.log(`child daemons: project ${c.rec.project}'s daemon starts again in ${Math.round(wait / 1000)} s`);
    c.backoff = setTimeout(() => this.launchOrAgain(c), wait);
    c.backoff.unref?.();
  }

  private stopProc(c: Child) {
    const proc = c.proc;
    if (!proc) return;
    try {
      proc.stdin?.end();
    } catch {
      // already closed
    }
    clearTimeout(c.killTimer);
    c.killTimer = setTimeout(() => {
      if (c.proc !== proc) return;
      proc.kill();
      c.killTimer = setTimeout(() => {
        if (c.proc !== proc) return;
        this.d.log(`child daemons: project ${c.rec.project}'s daemon did not stop when asked: killed outright`);
        proc.kill('SIGKILL');
      }, CHILDREN.STOP_FORCE_MS);
      c.killTimer.unref?.();
    }, CHILDREN.STOP_KILL_MS);
    c.killTimer.unref?.();
  }

  private failRollout(c: Child, why: string) {
    clearTimeout(c.rollout);
    c.rollout = undefined;
    if (this.children.get(c.rec.project) !== c) return;
    c.failed = true;
    this.d.log(`child daemons: project ${c.rec.project}: ${why}`);
    this.d.send({ type: 'project_rollout', project: c.rec.project, ok: false, why });
  }
}
