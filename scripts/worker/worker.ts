// FF Factory worker install (w513; docs/worker-install.md, docs/worker-root.md): everything a worker machine's daemon
// and its agents use lives under one root folder, installed, checked and removed by this one tool. The OS wrappers
// (install.ps1 / install.sh, uninstall.ps1 / uninstall.sh) ask the questions, find node and pass the machine's
// credential on stdin; this file does the work, the same way on Windows, on a Mac and on Linux (a systemd user service,
// server/machineDeployLinux.ts).
//
//   install     check every prerequisite first and change nothing if one is missing; then create the root, clone the
//               game repo into it (bare), install the daemon from this checkout with its folders in the root, add the
//               firewall rules for the fixed player slots (Windows, one UAC prompt) and wait for the portal to see it.
//               Safe to run again: it updates what is there.
//   uninstall   refuse (naming them) while agents are mid-turn or sandboxes hold unpushed commits or uncommitted work;
//               then unenroll from the portal, remove the service, stop what still runs from the root, remove the
//               firewall rules and the slot config, delete the root, and check that nothing is left.
//   check       list what of an install exists on this computer (the leaves-nothing-behind checklist reads it).
//   tools       publish the latest agent tools (final-factory-agents' plugins) on this computer: FF Factory's own checkout in
//               <root>/tools brought to origin/master, then its registerAgents.sh (w1476, server/agentTools.ts).
//
// The machine credential (the `ffm_<id>_…` token the portal issued for this machine) is read from stdin, kept only in
// <root>/secrets/machine-token (owner-only) and never printed or put on a command line.

import type { ChildRecord } from '../../machine/childDaemons.ts';
import { childrenFile, readChildren } from '../../machine/childrenList.ts';
import { handoverProblem } from '../../machine/handoverCode.ts';
import { PROJECT_RULES_FORM, applyProjectRules, parseProjectRules, projectRulesReadBack } from '../../shared/projectRules.ts';
import { UNRECORDED, workersNoted } from '../../machine/sandboxWorkers.ts';
import type { CleanupFacts } from '../../server/cleanupFolders.ts';
import { ISOLATION_VALUES, type IsolationValue } from '../../server/workerIsolation.ts';
import { carrySettings, mediumClaudeDir, movesClaudeHome, SLOT_HOMES_CHILD, slotHomeMode, slotHomesIn, workerClaudeDir } from '../../server/claudeHome.ts';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkMode, MAX_STEPS_BYTES, SUFFIX_RE, type CheckMode, type ElevatedStep } from './elevatedCheck.ts';
import { newLinuxCode, swapInLinuxCode } from './linuxCode.ts';
import { daemonLogWatch, daemonStarted, healable, healBrokenCode } from './codeHeal.ts';
import { awakeClock, deferredNote, powerState, waitForDaemon } from './sleepAware.ts';
import { updateLockModeOf, withUpdateLock, type UpdateLock } from './updateLock.ts';
import { LABEL, MIN_NODE, agentPath, bundle, macControlScript, macProbeScript, macReloadLines, nodeSupport, parseMacProbe, parseWinProbe, plist } from '../../server/machineDeploy.ts';
import { linuxControlScript, linuxReloadLines, parseUnitShow, systemdUnit, unitFile, unitName, unitPathOf, withUnitPath } from '../../server/machineDeployLinux.ts';
import * as win from '../../server/machineDeployWin.ts';
import { DISK_CRITICAL_GB_DEFAULT, DISK_WARN_GB_DEFAULT, type SandboxPoolSettings } from '../../shared/types.ts';
import { slotsPointer } from '../../machine/unitySlots.ts';
import { FFU_SERVER_GROUP, ffuServerExes, FFU_SLOTS_DIR, readSlotsOrNone } from '../../machine/ffuSlots.ts';
import { rootBackupOf } from '../../machine/selfUpdate.ts';
import { RUST_BUILD_JOBS_MAX } from '../../machine/rustBuildJobs.ts';
import { pinnedClaude } from '../../machine/baseline.ts';
import { LIGHT_DIR, isLightId, scanRepos } from '../../machine/lightFolders.ts';
import { cancelledGrow, carryDevDrive, claudeSlug, decideDevDrive, defaultMaxGB, devDriveDirs, devDriveGuard, gbOf, hostDirOf, linkRootFolders, liveDumpRetireDecision, moveSandboxes, ourLiveDumpPath, parseDevDriveOutput, realMoveDeps, unlinkRootFolder, type DevDriveRecord, type DevDriveState } from './devdrive.ts';
import { devDriveReportLines, devDriveSettingLine, type DevDriveOutcome, type DevDriveReading } from '../../server/devDriveReport.ts';
import { REINSTALL_KEEPS, driveRootOf, isHostFile, moveMap, readMoved, rebaseJson, rebasePath, rebaseText, writeMoved } from './driveRoot.ts';
import { readJsonDurable as readJsonFile } from '../../server/durable.ts';
import { publishAgentTools } from '../../server/agentTools.ts';
import { agentGitDir, ensureAgentGit } from '../../server/agentGit.ts';
import { ensureAgentRust } from '../../server/agentRust.ts';
import { ensureAgentSccache, sccacheCacheDir } from '../../server/agentSccache.ts';
import { ensureAgentAgy, ensureAgentGh, ensureAgentGitleaks, ensureAgentShellcheck, ensureAgentUv } from '../../server/agentUvGh.ts';
import { ensureAgentPython } from '../../server/agentPython.ts';
import { type Fenced, gitFence, gitFenceEnv, gitStart, isGit, NO_GIT_REWRITES, REFUSED_EXIT, refusedStderr } from '../../server/safeGit.ts';
import { NOT_FROM_HUB, cellRefusalNote } from '../../server/machineProtocol.ts';
import { daemonNodePinLine, featureFlags } from '../../shared/machineBaseline.ts';
import { HEAL, healFlag, healKeep, healPortalToStandard, healToStandard, healTurnsConfigOn, machineStandardMode, withKeep, standardGaps, standardLine, type HealResult, type MachineStandardMode } from '../../shared/machineStandard.ts';
import { mainCloneWorktrees } from '../../machine/storeLock.ts';
import type { MachinePlatform } from '../../shared/types.ts';
import { pathWithFirst, pinnedLfsDir, pinnedNode, placePinnedTools, toolsOnlyRoot, withoutGonePinned } from './unixTools.ts';
import { leftoverAside, processesNaming, putOldInstallBack, setOldInstallAside } from './reinstallPosix.ts';
import { editorWhere, helperDrift, helperDriftLine, helperHealSetting, promptRulesReport, readHealRecord, readHelperBaseline, readUnixHelpers, unityEditors, type DevDriveDefenderRecord, type EditorWhere, type HelperHealSetting } from '../../machine/helperBaseline.ts';
import { machineConfigWriters, repairMachineConfigWriters } from '../../machine/machineConfigWriters.ts';
import { dropDaemonJsonBefore, keepDaemonJsonBefore, MachineConfigRaced, machineConfigOwnerProblem, readMachineConfigFile, readMachineConfigReport, writeMachineConfigFile } from '../../machine/machineConfig.ts';
import { convergeDaemonConfig, machineConfigAfter, machineConfigMode, machineConfigWritersMode, writersWords, WRITERS_UNREAD, parseMachineConfig, machineConfigPath, machineConfigUpdateLine, workerFenceOf, type MachineConfigConverge, type MachineConfigMode } from '../../shared/machineConfig.ts';
import { NODE_GROUP, agentNodeDir, agentNodeExe, ensureAgentNode, ensureDaemonNode, firewallCheckScript, parseFirewallCheck, parsePromptRules } from '../../server/agentNode.ts';
import { ensureDaemonPython } from '../../server/daemonPython.ts';
import { ADMIN_PROBE_PS, aclArgs, adminFromProbe, authorizeIn, authorizedKeysFile, fetchPortalKey, hostnameFallback, keyBlob, parseKeyscan, registerSsh, revokeIn, strictIn, strictSaid, tailnetNameOf, tailscaleCandidates } from './portalSsh.ts';
import { isLink, removeLink } from '../../server/fsLink.ts';
import { ownerWalk } from './ownerWalk.ts';
import { ELEVATE_PS, ELEVATE_STRICT_PS } from './elevate.ts';
import { elevatedFromFile, runElevatedSteps, BASELINE_FAILED_LINE, READ_LOG_FAILED_EXIT, READ_LOG_FAILED_LINE } from './elevatedRun.ts';
import { GAME_PORTS_FIRST, GAME_PORTS_LAST, LINUX_GAME_PORTS_DIR, LINUX_GAME_PORTS_TABLE, MAC_GAME_PORTS_ANCHOR, MAC_GAME_PORTS_DIR, MAC_GAME_PORTS_LABEL, TAILNET, gamePortsOutsideName, gamePortsRemover, gamePortsState, readGamePorts, runGamePortsStep } from './gamePorts.ts';
import { BASELINE_TASK, LINUX_BASELINE_TIMER, MAC_BASELINE_LABEL, MACHINE_RE, BaselineUnreadable, baselineDir, baselineDirWin, baselineFolderPs, baselineReadPresent, baselineFolderVerdict, baselineLine, baselineOldStatusWait, baselineRunnerDrift, baselineRunnerState, localRunnerMode, readBaselineStatus, readOldStatusSeen, runBaselineStep, runnerFile, writeOldStatusSeen } from './baselineRunner.ts';
import { elevatedPlan, readElevatedLogs, REFUSED_EXIT as ELEVATED_REFUSED, routeMode, sidFromWhoami } from './elevatedRoute.ts';
import { clearHealRecord, clearHelperAsk, healNote, helperAskDecision, helperHealDecision, helperReadFlags, noteHealDeclined, reportClearsHealRecord, noteHelperDeclined, readHelperAsks, warnHoldsFirewall } from './helperAsks.ts';
import { LINUX_READ_LOG_HELPER_DIR, readLogInstance, type ReadLogInstance } from '../../machine/readLogNames.ts';
import { readLogHelper, readLogUnitState, runReadLogUnit } from './readLogUnit.ts';
import { MAC_READ_LOG_DIR, READ_LOG_TASK } from '../../machine/readLog.ts';
import { MAC_FDA_NOTE, haveTty, macReadLogCommand, macReadLogThere, runMacReadLogStep } from './readLogDaemon.ts';
import { READ_LOG_RESOLVE_PS, elevatedTools, readLogTaskReadPs, readLogTaskVerdict, stepEnv, systemDirectory, type ReadLogVerdict } from './readLogTask.ts';

/**
 * w7646: how long an update waits for the portal to see the new daemon. A daemon whose log grows is starting and is waited
 * for up to maxMs, never restarted (26 min on LothDesktop at a full CPU, 2026-12-02); one whose log stays still for quietMs
 * is restarted once and given quietMs again. Before: a restart at once, then 2 minutes.
 */
export const UPDATE_WAIT = { quietMs: 5 * 60_000, maxMs: 40 * 60_000 };

/**
 * w8201: the wait an update gives this root. A test install (isTestInstall) may shorten quietMs with daemon.json's
 * `testUpdateQuietMs` (a number of ms, at least TEST_QUIET_FLOOR_MS). link-e2e's update to C, a daemon that exits at its
 * start, is not seen by the install's own wait, is restarted at once and then waits quietMs before its job puts B back:
 * 5 min of each leg's 11 on windows-latest, both legs, which put the Windows job at its 30-min limit. Any other root keeps
 * UPDATE_WAIT whatever its daemon.json says; the value never lengthens the wait. Exported for tests.
 */
export const TEST_QUIET_FLOOR_MS = 10_000;
export function updateWaitFor(m: Pick<Manifest, 'testInstall'> | undefined, config: Record<string, unknown>): { quietMs: number; maxMs: number } {
  const q = config.testUpdateQuietMs;
  return isTestInstall(m, config) && typeof q === 'number' && Number.isFinite(q) && q > 0
    ? { ...UPDATE_WAIT, quietMs: Math.min(Math.max(q, TEST_QUIET_FLOOR_MS), UPDATE_WAIT.quietMs) }
    : { ...UPDATE_WAIT };
}

export const LAYOUT_VERSION = 1;
export const DEFAULT_REPO = 'https://github.com/Final-Factory/FinalFactory.git';
export const MIN_GIT: [number, number] = [2, 48];
/** The firewall rule groups the install owns (the slot group is the one scripts/nightly/setup_player_slot_firewall.ps1 uses too). */
export const SLOT_GROUP = 'Final Factory player slots';
export const UNITY_GROUP = 'Final Factory Unity editors';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..', '..');

// ---------------------------------------------------------------- the layout (docs/worker-root.md 2.1)

export interface Layout {
  root: string;
  manifest: string;
  daemon: string;
  src: string;
  secrets: string;
  token: string;
  repo: string;
  sandboxes: string;
  seed: string;
  players: string;
  nightly: string;
  scratch: string;
  tmp: string;
  logs: string;
}

/**
 * Every folder of a worker root. `anchor`: a root on its Dev Drive (w1070) keeps the daemon's folder and the credential in the
 * host folder, off the drive, as BEAST keeps them in C:\ffw-anchor (docs/worker-root.md 2.2): the daemon is what remounts the
 * drive (its host guard), so it must not run from it. Exported for tests.
 */
export function layoutOf(root: string, anchor?: string): Layout {
  const j = (...p: string[]) => path.join(root, ...p);
  const a = (...p: string[]) => path.join(anchor ?? root, ...p);
  return {
    root,
    manifest: j('root.json'),
    daemon: a('daemon'),
    src: a('daemon', 'src'),
    secrets: a('secrets'),
    token: a('secrets', 'machine-token'),
    repo: j('repo'),
    sandboxes: j('sandboxes'),
    seed: j('seed'),
    players: j('players'),
    nightly: j('nightly'),
    scratch: j('scratch'),
    tmp: j('tmp'),
    logs: a('daemon', 'logs'),
  };
}

/** The anchor of an install whose root is on its Dev Drive: the host folder (w1070); undefined otherwise. */
export const anchorOf = (m: Pick<Manifest, 'devDrive'> | undefined) => (m?.devDrive?.rootOnDrive && m.devDrive.host ? m.devDrive.host : undefined);

/** What the uninstall removes besides the root, recorded as the install makes it. */
export interface OutsideItem {
  kind: 'task' | 'launchagent' | 'systemd-unit' | 'firewall-group' | 'file' | 'authorized-key' | 'dev-drive' | 'defender-devdrive' | 'read-log-task' | 'read-log-daemon' | 'read-log-unit' | 'baseline-runner' | 'game-ports';
  name: string;
  /** authorized-key: the key's base64 (the lines the uninstall removes). */
  note?: string;
  /** authorized-key: the line was there before this install, so the uninstall leaves it (w568). */
  existed?: boolean;
}

/** <root>/root.json. */
export interface Manifest {
  installId: string;
  layout: number;
  machineId: string;
  portalUrl: string;
  platform: 'win32' | 'darwin' | 'linux';
  /** The scheduled task (Windows), LaunchAgent label (Mac) or systemd user unit (Linux, without .service) that runs the daemon. */
  service: string;
  /** Player-folder pairs: one per sandbox (players/slotK-0 and slotK-1, K = 1..slots; w576). */
  slots: number;
  repoUrl: string;
  /** A test install's firewall group suffix (firewall.ps1 -GroupSuffix). */
  firewallSuffix?: string;
  /** A second instance's install beside the computer's main one (install --instance, w14, docs/instances.md). */
  instance?: string;
  createdAt: string;
  updatedAt: string;
  outside: OutsideItem[];
  /** Windows: the Dev Drive this install made in its root (w900, docs/worker-install.md "The Dev Drive"). */
  devDrive?: DevDriveRecord;
  /** Windows: verified Dev Drive Defender performance mode / exclusion status (w9743). */
  devDriveDefender?: DevDriveDefenderRecord;
  /** A play-only computer (w1946, w2004): no game repo clone and no Dev Drive, now and at every update; the tray app stays. */
  playOnly?: boolean;
  /** Its portal's project is no Unity game (install --no-unity, w57): it may run no Unity editor, now and at every update. */
  noUnity?: boolean;
  /**
   * w7042: whether this root is a test install (install --no-cleanup), as the install and every update since wrote it. It is
   * the installer's own marker: daemon.json's `leftovers: false` may also come from the machine config file (w7001), so it
   * no longer tells by itself. False rules a root out (isTestInstall); absent on a root installed before w7042.
   */
  testInstall?: boolean;
  /**
   * w6919: the portal's ssh key was wanted but could not be fetched (the portal down, a refused credential): the next install
   * or update tries again (planUpdate counts it as wanted), and the entry goes once the key is in or --no-ssh is given.
   */
  portalKeyPending?: { at: string; error: string };
}

export function readManifest(root: string): Manifest | undefined {
  try {
    // A UTF-8 byte order mark (a hand-written file, PowerShell 5.1's Set-Content) is not JSON (w1918).
    return JSON.parse(fs.readFileSync(layoutOf(root).manifest, 'utf8').replace(/^\uFEFF/, '')) as Manifest;
  } catch {
    return undefined;
  }
}

/**
 * w8518: why readManifest answered nothing, in words: "holds no worker install" when root.json is missing, "cannot read
 * root.json (access denied)" when its ACL refuses this account (BEAST's agent account), else the read or parse error.
 */
export function manifestProblem(root: string): string {
  try {
    JSON.parse(fs.readFileSync(layoutOf(root).manifest, 'utf8').replace(/^\uFEFF/, ''));
    return 'reads';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'holds no worker install';
    if (code === 'EACCES' || code === 'EPERM') return 'cannot read root.json (access denied): have the daemon run it, the worker tool firewall_remove_gone (w8518)';
    return `cannot read root.json (${(e as Error).message})`;
  }
}

/** renameOver's hands, for its tests. */
export interface RenameHands {
  platform: NodeJS.Platform;
  rename: (from: string, to: string) => void;
  sleep: (ms: number) => void;
}

/**
 * Rename a finished file over the one it replaces. Windows refuses that while any process has the old one open (the daemon,
 * just started again, reads root.json; a virus scanner reads what was just written), for a moment: EPERM, EACCES or EBUSY. On
 * 2026-12-23 one such moment failed a whole worker update in CI ("EPERM ... rename root.json.tmp", w10337). So on Windows it is
 * tried again for up to 5.5 s in all, then the last error is thrown; any other error, and any other platform, throws at once.
 */
export function renameOver(from: string, to: string, h: RenameHands = { platform: process.platform, rename: fs.renameSync, sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }): void {
  for (let i = 1; ; i++) {
    try {
      h.rename(from, to);
      return;
    } catch (e) {
      if (h.platform !== 'win32' || i > 10 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      h.sleep(100 * i);
    }
  }
}

function writeManifest(root: string, m: Manifest) {
  const l = layoutOf(root, anchorOf(m));
  const text = JSON.stringify(m, null, 2) + '\n';
  fs.writeFileSync(l.manifest + '.tmp', text);
  renameOver(l.manifest + '.tmp', l.manifest);
  // Its spare copy in the daemon's folder (w1918), off the Dev Drive for a root on it: the daemon puts root.json back from it
  // when a reset drive took it (machine/selfUpdate.ts keepRootJson). Once the daemon's folder is made.
  if (!fs.existsSync(l.daemon)) return;
  const spare = rootBackupOf(l.daemon);
  fs.writeFileSync(spare + '.tmp', text);
  renameOver(spare + '.tmp', spare);
}

/**
 * Add an outside item once (by kind and name). One already there takes the new note, so a re-run with another
 * --max-sandboxes rewrites the firewall group's slot count (w600: LothDesktop's root.json still said "8 slots" at 5).
 * Exported for tests.
 */
export function noteOutside(m: Manifest, item: OutsideItem): Manifest {
  const had = m.outside.find((o) => o.kind === item.kind && o.name.toLowerCase() === item.name.toLowerCase());
  if (!had) m.outside.push(item);
  else if (item.note !== undefined) had.note = item.note;
  return m;
}

// ---------------------------------------------------------------- inputs

/** The machine id a credential carries (`ffm_<id>_<secret>`, server/machines.ts authenticate), or undefined. Exported for tests. */
export function credentialId(token: string): string | undefined {
  return /^ffm_([a-z0-9-]+)_[A-Za-z0-9_-]{40,}$/.exec(token.trim())?.[1];
}

/** "2.48.1.windows.1" → [2, 48]; undefined when it is not git's version line. Exported for tests. */
export function gitVersion(out: string): [number, number] | undefined {
  const m = /git version (\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

export const versionAtLeast = (v: [number, number], min: [number, number]) => v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);

export interface InstallOptions {
  root: string;
  portalUrl: string;
  token: string;
  /**
   * A play-only computer (w1946, w2004; lothsahn: "The play only version should still get a tray icon so I can check for
   * mouse activity and pause on a schedule"): it plays timed runs other computers build, so no game repo clone, no
   * sandboxes and no Dev Drive; the daemon, its tray app, the player-slot pair and their firewall rules as on any computer.
   */
  playOnly?: boolean;
  /** The portal's project is no Unity game (w57, join.ps1 and join.sh pass it): maxUnity may be 0, and root.json keeps it. */
  noUnity?: boolean;
  maxSandboxes: number;
  maxAgentsPerSandbox: number;
  maxUnity: number;
  repoUrl: string;
  /** Windows task name or Mac LaunchAgent label; a second install on one computer (a test root) uses its own. */
  service: string;
  firewall: boolean;
  /** Windows: configure Dev Drive Defender trust, performance mode, and scoped Dev Drive exclusion (w9743; default true, --no-defender turns off). */
  defender?: boolean;
  /** w8274, Linux and macOS: put in the game ports' tailnet-only rules (gamePorts.ts); once a machine has them, every install or update keeps them current without it. */
  gamePorts?: boolean;
  /** No clean-up passes of its own (a test install on a computer that holds other work). */
  noCleanup?: boolean;
  /** Its own Unity slots mailbox: only a test install beside another daemon (the default is the one every script finds). */
  unitySlotsDir?: string;
  /**
   * Windows: run elevated (an administrator's ssh session, as the portal's own deploy does) and give everything this run
   * makes to this user (`icacls /setowner`), so the daemon's non-elevated git does not refuse the clone as owned by
   * Administrators. Without it, an elevated run is refused.
   */
  owner?: string;
  /** A test install beside a live one: its own firewall rule groups and no slot config. */
  firewallSuffix?: string;
  /** A second instance beside the computer's main install (w14): `instanceOptions` fills in the rest from its name. */
  instance?: string;
  /** daemon.json `env`: what the daemon sets on itself at start (an instance's own CLAUDE_CONFIG_DIR). */
  env?: Record<string, string>;
  /** A local clone of the game repo to seed the root's clone from (a migration's old clone, or install --seed-from): no download, no credential. */
  seedFrom?: string;
  /** daemon.json settings the old daemon had (a migration: its host guard, protected paths, MCP server, limits). */
  carry?: Record<string, unknown>;
  /** w7001, a fresh install's own --worker-fence (the update's is UpdateFlags.workerFence): "on" sets this platform's fence key. */
  workerFence?: 'on' | 'off';
  /** w7001, a fresh install's own --machine-config: written as daemon.json's `machineConfig`; enforce takes the machine config file's chosen keys. */
  machineConfig?: MachineConfigMode;
  /** w7076, a fresh install's own --machine-config-writers: written as daemon.json's `machineConfigWriters`. */
  machineConfigWriters?: MachineConfigMode;
  /** w7745, a fresh install's own --machine-standard: written as daemon.json's `machineStandard`; warn keeps the heal off. */
  machineStandard?: MachineStandardMode;
  /** w7001: the machine config file a test install reads and writes instead of the OS's (machineConfigPath); never a real worker's. */
  machineConfigFile?: string;
  /** A migration replaces the old daemon's service on purpose (worker.ts migrate). */
  replacesService?: boolean;
  /**
   * Worktrees with absolute paths (git's default) instead of relative ones. Relative paths let the root move, but git
   * then marks the clone extensions.relativeWorktrees, which every git older than 2.48 refuses to open: a computer
   * whose daemon or tools still use an older git needs this (a test install beside a live daemon, say).
   */
  absoluteWorktrees?: boolean;
  unityEditorRoot?: string;
  unityPath?: string;
  /** The portal's ssh (w568, scripts/worker/portalSsh.ts): false skips it (--no-ssh). */
  ssh?: boolean;
  /** The name the portal reaches this machine by (default: its tailnet name, else its computer name). */
  sshHost?: string;
  /** The ssh user the portal's key is authorized for (default: the account running the install). */
  sshUser?: string;
  /**
   * An update of this machine's own install (worker.ts update, w613): no fetch of the game repo (the root's clone is
   * reused; over ssh a Mac's keychain and a Windows user's credential manager are out of reach), the old LaunchAgent's
   * PATH kept in its order, the old Library seed kept, and no administrator prompt that nobody can answer.
   */
  update?: boolean;
  /**
   * The GPU Whisper for the portal's mic (w615, docs/voice.md "Whisper on a worker's GPU"): a faster-whisper model name
   * turns it on (daemon.json `voice`), "off" turns it off; unset keeps what daemon.json has (off on a new install).
   */
  voiceWhisper?: string;
  /**
   * Windows, the Dev Drive (w900): "on" makes one in the root (a re-run reuses it), "off" makes none. Unset: a new install
   * makes one, an update keeps the one it has and makes none (decideDevDrive).
   */
  devDrive?: 'on' | 'off';
  /** The VHDX's maximum size in GB (default: defaultMaxGB of the root's volume). */
  devDriveMaxGB?: number;
  /** Letters the drive never takes, e.g. "U,T". */
  devDriveSkip?: string;
  /**
   * Windows (w1070, `worker.ts reinstall`): make an install whose root is not on its Dev Drive again with the whole root on a
   * new drive. The old install's sandboxes must hold nothing unpushed; its clone seeds the new one, and its nightly lab, temp
   * and scratch folders and its Library seed are carried over; the rest, the old VHDX included, is deleted.
   */
  reinstall?: boolean;
  /**
   * Mac and Linux (w6919, `worker.ts reinstall`): the install made again in place, the old one aside in .reinstall until
   * this finishes (reinstallPosix.ts). As an update: the service's PATH is kept in its order and the clone is not fetched.
   */
  inPlaceReinstall?: boolean;
  /** An update that sets the drive up also moves the sandboxes and the seed onto it (needs no agent and no editor in them). */
  moveToDevDrive?: boolean;
  /** A root on its Dev Drive: the host folder that holds the daemon's folder and the credential (layoutOf, w1070). */
  anchor?: string;
  /**
   * A new root on a Dev Drive: the folder that will hold the VHDX, the daemon and the credential (lothsahn, w1070: "The daemon
   * and support files from the installer should go in d:\ffw. But all the players, slots, everything else should go to V:").
   * Default: the root given. A reinstall passes it (--anchor) to leave the old root's folder behind.
   */
  driveHome?: string;
  /**
   * Set during install(): the drive's folders, which daemon.json then points at. `onRoot`: the whole root is on the drive
   * (w1070) and `host` the folder that holds the VHDX; `vhdx` and `maxGB` give the host guard the file's room to grow.
   */
  devDriveDirs?: { sandboxes: string; seed: string; seedReady: boolean; blockClone: boolean; onRoot?: boolean; host?: string; vhdx?: string; maxGB?: number };
}

/**
 * daemon.json `voice` after an install (w615): `flag` a model name turns it on with that model, "off" turns it off (its
 * other settings kept), unset keeps `had`. Undefined: no `voice` key (off). Exported for tests.
 */
export function voiceSetting(flag: string | undefined, had: unknown): Record<string, unknown> | undefined {
  const before = had && typeof had === 'object' && !Array.isArray(had) ? (had as Record<string, unknown>) : undefined;
  if (flag === undefined || flag === '') return before;
  if (flag === 'off') return before ? { ...before, enabled: false } : undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(flag)) throw new Error(`--voice-whisper is a faster-whisper model name (large-v3-turbo, small.en, ...) or off, not "${flag}"`);
  return { ...before, enabled: true, model: flag };
}

/** The `voice` of the daemon.json already in the root, if any: a re-run keeps it (w615). */
function existingVoice(l: Layout): unknown {
  try {
    return (JSON.parse(fs.readFileSync(path.join(l.daemon, 'daemon.json'), 'utf8')) as Record<string, unknown>).voice;
  } catch {
    return undefined;
  }
}

/** A parsed command line: `--key value` options and `--flag`s. Exported for tests. */
export function parseArgs(argv: string[]): { cmd: string; opts: Record<string, string>; flags: Set<string> } {
  const [cmd = 'help', ...rest] = argv;
  const opts: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument "${a}"`);
    const key = a.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) flags.add(key);
    else {
      opts[key] = next;
      i++;
    }
  }
  return { cmd, opts, flags };
}

// ---------------------------------------------------------------- running things

const isWin = process.platform === 'win32';
const isLinux = process.platform === 'linux';
const isMac = process.platform === 'darwin';
/** What runs the daemon here, for sentences: "the X task", "the X LaunchAgent", "the X systemd user service". */
const serviceNoun = (service: string) => (isWin ? `the ${service} task` : isLinux ? `the ${service} systemd user service` : `the ${service} LaunchAgent`);
const say = (line: string) => console.log(line);

/** One line rewritten in place on a terminal (\r + ESC[K, no indent: w508), a plain line every 10 s otherwise. */
export class Progress {
  private last = 0;
  private readonly tty: boolean;
  constructor(tty = !!process.stderr.isTTY) {
    this.tty = tty;
  }
  update(line: string) {
    if (this.tty) process.stderr.write(`\r${line}\x1b[K`);
    else if (Date.now() - this.last > 10_000) {
      this.last = Date.now();
      process.stderr.write(line + '\n');
    }
  }
  done(line?: string) {
    if (this.tty) process.stderr.write(`\r\x1b[K`);
    if (line) say(line);
  }
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a program, its output captured; `live` streams its stderr (git's own progress) instead. */
export async function exec(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; live?: boolean; timeoutMs?: number; onLine?: (line: string) => void } = {}): Promise<Ran> {
  // w5541: git runs no program the checkout's own config names (server/safeGit.ts).
  const f: Pick<Fenced, 'args' | 'env' | 'refused' | 'launch'> = isGit(cmd) ? await gitFence(args, { cwd: o.cwd, env: o.env }) : { args, env: o.env ?? process.env };
  if (f.refused !== undefined) return { code: REFUSED_EXIT, stdout: '', stderr: refusedStderr(f.refused) };
  return new Promise((resolve) => {
    const g = isGit(cmd) ? gitStart(f, f.args, cmd) : { cmd, args: f.args };
    const child = spawn(g.cmd, g.args, { cwd: o.cwd, env: f.env, windowsHide: true, stdio: ['pipe', 'pipe', o.live ? 'inherit' : 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let late = '';
    const settle = (r: Ran) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    // Killed at its time limit, it is answered within 5 s even when a process it started still holds its output open, which
    // keeps 'close' from ever coming (w1993: a PowerShell job inherits the pipe).
    const timer = o.timeoutMs
      ? setTimeout(() => {
          late = `\n(stopped after ${Math.round(o.timeoutMs! / 1000)} s)`;
          child.kill();
          setTimeout(() => settle({ code: -1, stdout, stderr: stderr + late }), 5000).unref();
        }, o.timeoutMs)
      : undefined;
    let partial = '';
    child.stdout?.on('data', (d) => {
      stdout += d;
      if (!o.onLine) return;
      const lines = (partial + String(d)).split(/\r?\n/);
      partial = lines.pop() ?? '';
      for (const line of lines) o.onLine(line);
    });
    child.stderr?.on('data', (d) => (stderr += d));
    child.on('error', (e) => settle({ code: -1, stdout, stderr: stderr || e.message }));
    child.on('close', (code) => {
      if (partial && o.onLine) o.onLine(partial);
      // One ended at its limit says so here too: its output usually closes at once, and the caller saw a bare -1 (w11165).
      settle({ code: code ?? -1, stdout, stderr: code === 0 ? stderr : stderr + late });
    });
    // A program that exits without reading its input closes the pipe first (EPIPE): its exit code says how it went.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(o.input ?? '');
  });
}

async function must(what: string, cmd: string, args: string[], o: Parameters<typeof exec>[2] = {}): Promise<string> {
  const r = await exec(cmd, args, o);
  if (r.code !== 0) throw new Error(`${what} failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(-600)}`);
  return r.stdout;
}

/**
 * The daemon's code from `src`'s HEAD, unpacked into `dir`: `git archive` piped to tar under the fence's environment. git runs
 * inside bash here, past exec's own refusal check, so gitFenceEnv fails this step with the fence's reason, starting
 * neither bash nor git, (w6848; git archive runs a repository's filter smudge command, measured on git 2.56.1).
 */
export async function copyDaemonCode(src: string, dir: string): Promise<void> {
  const what = 'copying the daemon code';
  await must(what, 'bash', ['-c', `git -C "$1" archive --format=tar HEAD server shared machine scripts/unity-windows.ps1 'scripts/eval*.ts' 'scripts/*Eval*.ts' package.json package-lock.json | tar -xf - -C "$2"`, 'x', src, dir], { env: await gitFenceEnv(['-C', src, 'archive'], what) });
}

async function ps(what: string, script: string, timeoutMs = 5 * 60_000): Promise<string> {
  const r = await win.psScript(win.LOCAL, script, { timeoutMs });
  if (r.code !== 0) throw new Error(`${what} failed: ${win.failureDetail(r)}`);
  return r.stdout;
}

const bash = (what: string, script: string, timeoutMs = 5 * 60_000) => must(what, 'bash', ['-s'], { input: script, timeoutMs });

// ---------------------------------------------------------------- the portal, asked with the machine's own credential

export interface WhoAmI {
  id: string;
  online: boolean;
  /** The commit the connected daemon runs, and why it is outdated (w613); absent from an older portal. */
  daemon?: string;
  outdated?: string;
  root?: string;
  agents: { id: string; title: string; sandbox?: string; midTurn: boolean }[];
  /** The game sandboxes (w5924: a portal from #1323 until this fix listed the light agent folders here too). */
  sandboxes: string[];
  /** The light agent folders (w5924, `<sandbox root>/agent-work/agentN`): they count against no --max-sandboxes. */
  lights?: string[];
}

/**
 * POST /machine/stopping (server/index.ts, w513): the daemon stops on purpose now (a migration), so the portal's offline
 * redeploy leaves the machine alone until a daemon says hello again. A portal without the route (404) is fine only if it
 * was told another way: the daemon was stopped with machine_daemon stop, and none runs (the caller checks). Exported for tests.
 */
export async function holdRedeploys(portalUrl: string, token: string, fetcher: typeof fetch = fetch): Promise<{ ok: true } | { ok: false; error: string; tooOld?: boolean }> {
  try {
    const r = await fetcher(`${portalUrl}/machine/stopping`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (r.ok) return { ok: true };
    if (r.status === 404) return { ok: false, tooOld: true, error: 'the portal is too old to hold its redeploys during a migration (no /machine/stopping)' };
    return { ok: false, error: `the portal refused to hold its redeploys (HTTP ${r.status})` };
  } catch (e) {
    return { ok: false, error: `the portal did not answer (${(e as Error).message})` };
  }
}

/**
 * GET /machine/whoami (server/index.ts, w513). `cell`: the portal at portalUrl is a project's cell, which answers only the
 * hub (w8913): this daemon's portalUrl is wrong, and no wait or other code changes that. Exported for tests.
 */
export async function whoami(portalUrl: string, token: string, fetcher: typeof fetch = fetch): Promise<{ ok: true; me: WhoAmI } | { ok: false; error: string; cell?: true }> {
  try {
    const r = await fetcher(`${portalUrl}/machine/whoami`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (r.status === 401) return { ok: false, error: 'the portal does not accept this credential (no machine record has it: ask for a new one)' };
    if (r.status === 403 && (await r.text().catch(() => '')).includes(NOT_FROM_HUB)) return { ok: false, error: cellRefusalNote(portalUrl), cell: true };
    if (r.status === 404) return { ok: false, error: 'the portal at that URL is too old to enroll a worker install (no /machine/whoami)' };
    if (!r.ok) return { ok: false, error: `the portal answered ${r.status}` };
    return { ok: true, me: (await r.json()) as WhoAmI };
  } catch (e) {
    return { ok: false, error: `the portal at ${portalUrl} did not answer (${(e as Error).message})` };
  }
}

// ---------------------------------------------------------------- prerequisites (abort before changing anything)

export interface Facts {
  platform: NodeJS.Platform;
  elevated: boolean;
  nodeVersion: string;
  git?: [number, number];
  gitLfs: boolean;
  claude?: string;
  /** Windows: Claude Code only as an npm shim (claude.cmd): the Agent SDK cannot start it and uses its own bundled one. */
  claudeShim?: string;
  rootState: 'missing' | 'empty' | 'ours' | 'other';
  rootParentExists: boolean;
  freeGB?: number;
  /** The root's bare clone of the game repo is there (<repo>/HEAD): an update keeps it and fetches nothing into it (w613). */
  cloneThere?: boolean;
  /** Free GB where the daemon's code goes (<root>/daemon): all an update writes besides small files (w6936). */
  daemonFreeGB?: number;
  portal: { ok: true; me: WhoAmI } | { ok: false; error: string };
  credentialId?: string;
  /** The service name is taken by a daemon that runs from somewhere else (today's layout: migrate instead). */
  serviceElsewhere?: string;
  loggedOn?: boolean;
  /** Linux: the user's systemd manager has a desktop session's DISPLAY or WAYLAND_DISPLAY (Unity editors need one). */
  display?: boolean;
  /** Windows: the file system of the volume the root is on (NTFS, ReFS), and that volume's free GB, which caps the Dev Drive's maximum (w1910). */
  rootFileSystem?: string;
  rootFreeGB?: number;
  /** Only looked at for --move-to-dev-drive: the agents that are in a sandbox now (the portal's view), and the Unity editors running from the root's sandboxes. */
  sandboxAgents?: string[];
  sandboxEditors?: number;
}

/** An update of a root whose clone is there: it keeps the clone and fetches nothing into it (cloneRepo, w613). */
function keepsClone(f: Facts, o: { update?: boolean }): boolean {
  return !!o.update && !!f.cloneThere;
}

/**
 * What the install or update should say but not refuse (w6936): warn-only, so a full disk never locks a machine's
 * daemon out of its updates. An update that does run out of space mid-way still puts the old daemon back by itself
 * (linkJob.ts). Exported for tests.
 */
export function preflightWarnings(f: Facts, o: { update?: boolean }): string[] {
  const w: string[] = [];
  if (keepsClone(f, o) && f.freeGB !== undefined && f.freeGB < 20) w.push(`only ${f.freeGB} GB free where the root goes: the update goes ahead (it keeps the clone and only replaces the daemon's code), but a new sandbox needs 15-125 GB, so free space there`);
  if (keepsClone(f, o) && f.daemonFreeGB !== undefined && f.daemonFreeGB < 2) w.push(`only ${f.daemonFreeGB} GB free where the daemon's code goes: the update needs about 1 GB there; if it runs out mid-way it puts the old daemon back`);
  return w;
}

/** Every reason the install cannot go ahead, from facts gathered without changing anything. Exported for tests. */
export function preflightProblems(f: Facts, o: Pick<InstallOptions, 'root' | 'portalUrl' | 'maxSandboxes' | 'maxAgentsPerSandbox' | 'maxUnity'> & { instance?: string; noUnity?: boolean; owner?: string; devDrive?: 'on' | 'off'; devDriveMaxGB?: number; moveToDevDrive?: boolean; update?: boolean }): string[] {
  const p: string[] = [];
  // The Dev Drive (w900): its flags must make sense, and a move starts only when nothing works in the sandboxes.
  if (o.devDrive === 'on' && f.platform !== 'win32') p.push('--dev-drive: a Dev Drive is a Windows feature (this is not Windows)');
  if (o.devDriveMaxGB !== undefined && (!Number.isInteger(o.devDriveMaxGB) || o.devDriveMaxGB < 50 || o.devDriveMaxGB > 64 * 1024)) p.push(`--dev-drive-max-gb must be a whole number from 50 (Windows' own minimum for a Dev Drive) to 65536 (got ${o.devDriveMaxGB})`);
  if (o.moveToDevDrive) {
    if (f.platform !== 'win32') p.push('--move-to-dev-drive: a Dev Drive is a Windows feature (this is not Windows)');
    if (o.devDrive === 'off') p.push('--move-to-dev-drive and --no-dev-drive contradict each other');
    if (f.sandboxAgents?.length) p.push(`--move-to-dev-drive needs every sandbox free of workers, and ${f.sandboxAgents.length} agent(s) are in one: ${f.sandboxAgents.join(', ')} (let them finish or stop them, then run it again)`);
    if (f.sandboxEditors) p.push(`--move-to-dev-drive needs every sandbox's Unity editor stopped, and ${f.sandboxEditors} run(s) from ${o.root}\\sandboxes (stop them first: unity stop in each sandbox, or wait until they are idle-stopped)`);
  }
  if (f.platform !== 'win32' && f.platform !== 'darwin' && f.platform !== 'linux') p.push(`this tool installs on Windows, macOS and Linux, not ${f.platform}`);
  if (f.platform === 'win32' && f.elevated && !o.owner) p.push('run it from a normal (not administrator) PowerShell: files an elevated shell makes belong to Administrators, and git then refuses the clone; the one step that needs admin rights (the firewall rules) asks for them itself');
  if (!nodeSupport(f.nodeVersion.replace(/^v/, '')).ok) p.push(`node ${MIN_NODE.join('.')} or newer is needed (this is ${f.nodeVersion})`);
  const linux = f.platform === 'linux';
  if (!f.git) p.push(`git is missing: install git ${MIN_GIT.join('.')} or newer (${f.platform === 'win32' ? 'winget install --id Git.Git -e' : linux ? 'sudo apt install git' : 'brew install git'})`);
  else if (!versionAtLeast(f.git, MIN_GIT)) p.push(`git ${f.git.join('.')} is too old: ${MIN_GIT.join('.')} or newer is needed for relative worktree paths (${f.platform === 'win32' ? 'winget upgrade --id Git.Git -e' : linux ? 'sudo add-apt-repository ppa:git-core/ppa && sudo apt install git' : 'brew upgrade git'})`);
  if (!f.gitLfs) p.push(`git-lfs is missing (${f.platform === 'win32' ? 'it comes with Git for Windows: reinstall git' : linux ? 'sudo apt install git-lfs && git lfs install' : 'brew install git-lfs && git lfs install'})`);
  if (!f.claude && !f.claudeShim) p.push(`Claude Code is missing (${f.platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash'})`);
  // The path rules of the computer the root is for (a test judges a Windows path anywhere).
  const pp = f.platform === 'win32' ? path.win32 : path.posix;
  if (!pp.isAbsolute(o.root)) p.push(`the root must be an absolute path (got "${o.root}")`);
  if (!f.rootParentExists) p.push(`the folder the root goes in does not exist: ${pp.dirname(o.root)}`);
  if (f.rootState === 'other') p.push(`${o.root} already holds other files; pick an empty or new folder (or the root of an earlier install of this machine)`);
  // The 20 GB floor is for a new install, which clones about 11 GB. An update of a root that has its clone fetches
  // nothing into it and only replaces the daemon's code (w6936: LothDesktop refused with 17 GB free, twice), so there
  // it is a warning (preflightWarnings), never a refusal.
  if (f.freeGB !== undefined && f.freeGB < 20 && !keepsClone(f, o)) p.push(`only ${f.freeGB} GB free where the root goes; the clone alone needs about 11 GB and each sandbox 15-125 GB`);
  if (!/^https?:\/\/[^/\s]+$/.test(o.portalUrl) && !CELL_URL.test(o.portalUrl)) p.push(`the portal URL must look like https://<host> with no path, or https://<hub>/p/<project> for a project behind the hub (got "${o.portalUrl}")`);
  else if (!f.portal.ok) p.push(f.portal.error);
  else if (f.credentialId && f.portal.me.id !== f.credentialId) p.push(`the portal says this credential is machine ${f.portal.me.id}, not ${f.credentialId}`);
  if (!f.credentialId) p.push('the credential is not a machine credential (it starts ffm_<machine id>_)');
  // The count sets the player-folder pairs (w576): lowering it below the sandboxes there would leave one without its pair.
  // w5924: light agent folders are no game sandboxes and have no player folders, so they never count here.
  // A portal from before this fix has no `lights` and lists them as sandboxes: their ids (agentN) tell them apart then.
  const lights = new Set(f.portal.ok ? (f.portal.me.lights ?? f.portal.me.sandboxes.filter(isLightId)) : []);
  const there = f.portal.ok ? f.portal.me.sandboxes.filter((id) => !lights.has(id)) : [];
  if (there.length > o.maxSandboxes) {
    p.push(`--max-sandboxes ${o.maxSandboxes} is below the ${there.length} sandboxes there (${there.join(', ')}): delete ${there.length - o.maxSandboxes} first (delete_sandbox)`);
  }
  if (f.serviceElsewhere) p.push(`a daemon is already installed here (${f.serviceElsewhere}); move it into a root with migrate, or pick another --service for a second install`);
  if (f.platform === 'win32' && f.loggedOn === false) p.push('nobody is logged on to this PC\'s desktop: the daemon runs in the interactive session (the Claude login, the GPU Unity needs)');
  for (const [k, v, lo, hi] of [
    ['max-sandboxes', o.maxSandboxes, 1, 20],
    ['max-agents-per-sandbox', o.maxAgentsPerSandbox, 1, 6],
    // An instance may run no Unity editor at all (w14: a second portal's daemon beside the main one's editors), nor may
    // the PC of a portal whose project is no Unity game (w57: Lens Scout's join codes give 0).
    ['max-unity', o.maxUnity, o.instance || o.noUnity ? 0 : 1, 8],
  ] as const) {
    if (!Number.isInteger(v) || v < lo || v > hi) p.push(`--${k} must be a whole number from ${lo} to ${hi} (got ${v})`);
  }
  return p;
}

/** What is in the root folder now. Exported for tests. */
export function rootState(root: string, machineId?: string): Facts['rootState'] {
  if (!fs.existsSync(root)) return 'missing';
  const entries = fs.readdirSync(root);
  if (!entries.length) return 'empty';
  // Only what a Dev Drive install keeps in its host folder (driveRoot.ts HOST_FILES), from an install that stopped before its
  // daemon was set up (w58, cassidy-pc: "E:fw already holds other files"): nothing to keep apart, so an install goes there.
  if (entries.every(isHostFile) && !fs.existsSync(path.join(root, 'daemon', 'daemon.json'))) return 'empty';
  // Only the pinned node tools.sh placed ahead of this first install (w6919): nothing to keep apart either.
  if (!isWin && toolsOnlyRoot(root, entries)) return 'empty';
  const m = readManifest(root);
  if (m) return !machineId || m.machineId === machineId ? 'ours' : 'other';
  if (inPlaceRoot(root)) return 'ours';
  // A migration in progress made the root before the install (scripts/worker/migrate.ts).
  return entries.every((e) => ['migration.json', 'migration', 'daemon', 'sandboxes', 'seed', 'nightly', 'scratch'].includes(e)) && entries.includes('migration.json') ? 'ours' : 'other';
}

/**
 * Whether an in-place migration (migrate --config, w14) is under way in the root: a hand-made instance's own folder,
 * which holds its clone and sandboxes. Only its journal marks it, naming that daemon's daemon.json, which names this root.
 */
function inPlaceRoot(root: string): boolean {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, 'migration.json'), 'utf8')) as { config?: string; state?: string };
    if (!j.config || j.state === 'rolled-back') return false;
    const text = fs.readFileSync(j.config, 'utf8');
    const cfg = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as { root?: string };
    const same = (a: string) => (isWin ? a.toLowerCase() : a);
    return typeof cfg.root === 'string' && same(path.resolve(cfg.root)) === same(path.resolve(root));
  } catch {
    return false;
  }
}

function freeGB(dir: string): number | undefined {
  try {
    let d = dir;
    while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
    const s = fs.statfsSync(d);
    return Math.floor((s.bavail * s.bsize) / 1e9);
  } catch {
    return undefined;
  }
}

function elevated(): boolean {
  if (!isWin) return process.getuid?.() === 0;
  return spawnSync('net', ['session'], { windowsHide: true, stdio: 'ignore' }).status === 0;
}

/** Where the service's daemon runs from today, if it is installed and not in `appDir`. */
async function serviceElsewhere(service: string, appDir: string): Promise<string | undefined> {
  if (isWin) {
    const out = await ps('looking for the daemon task', `$t = Get-ScheduledTask -TaskName ${win.psq(win.taskName({ task: service }))} -ErrorAction SilentlyContinue\nif ($t) { [string]$t.Actions[0].WorkingDirectory }\n`).catch(() => '');
    const dir = out.trim();
    return dir && path.resolve(dir).toLowerCase() !== path.resolve(appDir).toLowerCase() ? `the ${service} task runs ${dir}` : undefined;
  }
  const file = isLinux ? unitFile(os.homedir(), service) : path.join(os.homedir(), 'Library', 'LaunchAgents', `${service}.plist`);
  if (!fs.existsSync(file)) return undefined;
  return fs.readFileSync(file, 'utf8').includes(`${appDir}/app/`) ? undefined : `${serviceNoun(service)} runs from elsewhere`;
}

/** Linux: whether the user's systemd manager has a desktop session's display (it imports DISPLAY / WAYLAND_DISPLAY). */
async function managerHasDisplay(): Promise<boolean | undefined> {
  const r = await exec('systemctl', ['--user', 'show-environment'], { timeoutMs: 15_000 });
  return r.code === 0 ? /^(DISPLAY|WAYLAND_DISPLAY)=./m.test(r.stdout) : undefined;
}

async function gatherFacts(o: InstallOptions): Promise<Facts & { probe: { node?: string; claude?: string; sid?: string; home: string; user?: string; uid?: string; path?: string } }> {
  // w6924: the root's pinned git-lfs first on this run's PATH, so the check and the clone's `git lfs` find it.
  if (!isWin) process.env.PATH = pathWithFirst(process.env.PATH ?? '', pinnedLfsDir(o.root));
  const git = gitVersion((await exec('git', ['--version'])).stdout);
  const lfs = (await exec('git', ['lfs', 'version'])).code === 0;
  let probe: { node?: string; claude?: string; claudeShim?: string; sid?: string; home: string; user?: string; uid?: string; path?: string; loggedOn?: boolean };
  if (isWin) {
    const p = parseWinProbe(await ps('probing this PC', win.probeScript('')));
    probe = { node: p.node, claude: p.claude, claudeShim: p.claudeShim, sid: p.sid, home: p.home, user: p.user, loggedOn: p.loggedOn };
  } else {
    const p = parseMacProbe(await bash(isLinux ? 'probing this PC' : 'probing this Mac', macProbeScript('')));
    probe = { node: p.node, claude: p.claude, home: p.home, uid: p.uid, path: p.path };
    // w6919: the daemon runs on the root's pinned node (tools.sh put it there) when it is right, else on this computer's.
    const pin = pinnedNode(o.root);
    if (pin.node) probe.node = pin.node;
    else if (probe.node) say(`WARNING: the daemon runs on ${probe.node} for now (${pin.why}); the next install or update places the pinned node.`);
  }
  const id = credentialId(o.token);
  const portal = await whoami(o.portalUrl, o.token);
  const vol = isWin ? await rootVolume(o.root) : {};
  const mv = o.moveToDevDrive ? await sandboxActivity(o.root, portal) : {};
  return {
    platform: process.platform,
    elevated: elevated(),
    nodeVersion: process.version,
    git,
    gitLfs: lfs,
    claude: probe.claude,
    claudeShim: probe.claudeShim,
    rootState: rootState(o.root, id),
    rootParentExists: fs.existsSync(path.dirname(o.root)),
    freeGB: freeGB(o.root),
    cloneThere: fs.existsSync(path.join(layoutOf(o.root, o.anchor).repo, 'HEAD')),
    daemonFreeGB: freeGB(layoutOf(o.root, o.anchor).daemon),
    portal,
    credentialId: id,
    serviceElsewhere: o.replacesService ? undefined : await serviceElsewhere(o.service, layoutOf(o.root, o.anchor).daemon),
    loggedOn: probe.loggedOn,
    ...(isLinux ? { display: await managerHasDisplay() } : {}),
    ...vol,
    ...mv,
    probe,
  };
}

/** Agents in a sandbox (the portal's view of this machine) and Unity editors running from the root's sandboxes, for a move onto the Dev Drive. */
async function sandboxActivity(root: string, portal: Awaited<ReturnType<typeof whoami>>): Promise<{ sandboxAgents: string[]; sandboxEditors: number }> {
  const agents = portal.ok ? portal.me.agents.filter((a) => a.sandbox).map((a) => `${a.title} (${a.id}, in ${a.sandbox})`) : [];
  let editors = 0;
  if (isWin) {
    const dir = path.join(path.resolve(root), 'sandboxes');
    const out = await ps('looking for Unity editors in the sandboxes', `$d = ${win.psq(dir)}
$n = @(Get-CimInstance Win32_Process -Filter "Name='Unity.exe'" | Where-Object { $c = [string]$_.CommandLine; $c.IndexOf($d, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $c.Replace('/', '\\').IndexOf($d, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count
"editors=$n"
`).catch(() => 'editors=0');
    editors = Number(/^editors=(\d+)/m.exec(out)?.[1] ?? 0);
  }
  return { sandboxAgents: agents, sandboxEditors: editors };
}

/** Windows: the file system and free space of the volume the root is on (the Dev Drive is not needed on ReFS, and its maximum is capped by this, w1910). */
async function rootVolume(root: string): Promise<{ rootFileSystem?: string; rootFreeGB?: number }> {
  try {
    const out = await ps('looking at the root\'s volume', `$q = ([IO.Path]::GetPathRoot(${win.psq(path.resolve(root))})).Substring(0, 1)
$v = Get-Volume -DriveLetter $q -ErrorAction SilentlyContinue
"fs=$($v.FileSystem)"
"freeGB=$([math]::Floor($v.SizeRemaining / 1GB))"
`);
    const fsys = /^fs=(.*)$/m.exec(out)?.[1]?.trim();
    const gb = Number(/^freeGB=(\d+)/m.exec(out)?.[1]);
    return { ...(fsys ? { rootFileSystem: fsys } : {}), ...(gb > 0 ? { rootFreeGB: gb } : {}) };
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- install

/** daemon.json of a worker root install: its folders in the root, the credential in a file, sandboxes only. Exported for tests. */
export function daemonJson(o: InstallOptions, l: Layout, id: string, claude: string | undefined): Record<string, unknown> {
  // On the Dev Drive (w900) the daemon is given the drive's own paths, never the root's junctions: git and Unity record
  // the canonical path (docs/worker-root.md 2.2), and a seed beside the sandboxes is what makes the copies block clones.
  const dd = o.devDriveDirs;
  const sandboxes: SandboxPoolSettings = {
    root: dd ? dd.sandboxes : l.sandboxes,
    maxSandboxes: o.maxSandboxes,
    maxAgentsPerSandbox: o.maxAgentsPerSandbox,
    maxUnity: o.maxUnity,
    diskWarnGB: DISK_WARN_GB_DEFAULT,
    diskCriticalGB: DISK_CRITICAL_GB_DEFAULT,
    ...(dd ? (dd.seedReady ? { librarySeed: path.win32.join(dd.seed, 'Library') } : {}) : fs.existsSync(path.join(l.seed, 'Library')) ? { librarySeed: path.join(l.seed, 'Library') } : {}),
    // Copy-Item block-clones only where the volume can (Dev Drive: Windows 11 24H2 and Server 2025, Microsoft Learn "Set up a Dev Drive");
    // elsewhere it is a full copy that the pool's free-space check would count as 30 GB, so robocopy's honest accounting stays.
    ...(dd?.blockClone ? { librarySeedCopy: 'clone' as const } : {}),
  };
  // A migration keeps the old daemon's settings (its host guard, protected paths, MCP server, idle stop); the root's
  // folders and the credential file replace its own, the token never goes into daemon.json, and max_agents is gone (w536).
  const { token: _t, appDir: _a, tempDir: _d, repoPath: _r, sandboxes: oldPool, unitySlotsDir: _u, maxEventsFile: _m, configFile: _c, maxSessions: _ms, ...carried } = (o.carry ?? {}) as Record<string, unknown>;
  if (oldPool && typeof oldPool === 'object') {
    const { root: _pr, librarySeed: oldSeed, ...poolRest } = oldPool as Record<string, unknown>;
    Object.assign(sandboxes, { ...poolRest, root: sandboxes.root, ...(sandboxes.librarySeed ? { librarySeed: sandboxes.librarySeed } : {}), ...(dd?.blockClone ? { librarySeedCopy: 'clone' as const } : {}) });
    // An update keeps the seed the daemon had (w613: BEAST's block-cloned Library) when the root holds none of its own.
    if (o.update && !sandboxes.librarySeed && !dd && typeof oldSeed === 'string' && oldSeed) sandboxes.librarySeed = oldSeed;
  }
  const voice = voiceSetting(o.voiceWhisper, 'voice' in carried ? carried.voice : existingVoice(l));
  delete carried.voice;
  // The host guard watches the volume the VHDX grows on (the host folder's, w1070), and with the file and its maximum it judges
  // that volume by the file's room to grow, so the space reported and gated on is the drive's own.
  const room = dd?.vhdx && dd.maxGB ? { path: dd.vhdx, maxGB: dd.maxGB } : undefined;
  const guard = dd ? (carried.hostGuard && typeof carried.hostGuard === 'object' ? { ...(carried.hostGuard as Record<string, unknown>), ...(room ? { devDriveVhdx: room.path, devDriveMaxGB: room.maxGB } : {}) } : devDriveGuard(path.win32.parse(dd.host ?? l.root).root, sandboxes, room)) : undefined;
  if (dd?.onRoot) delete carried.extraRoots;
  return {
    ...carried,
    ...(guard ? { hostGuard: guard } : {}),
    // The drive's folders are part of the install though they are not under the root: clean-up may delete in them (w896's fence).
    // A root on the drive holds them itself, and its daemon's folder is the part of the install outside it (w1070).
    ...(dd && !dd.onRoot ? { extraRoots: [dd.sandboxes, dd.seed] } : path.dirname(l.daemon) !== l.root ? { extraRoots: [l.daemon] } : {}),
    ...(voice ? { voice } : {}),
    portalUrl: o.portalUrl,
    id,
    root: l.root,
    tokenFile: l.token,
    repoPath: l.repo,
    claude,
    appDir: l.daemon,
    tempDir: l.tmp,
    // The Unity slots mailbox and the Max events file are left to the daemon's root defaults (machine/daemon.ts
    // withRootDefaults): the mailbox inside the root, `<root>/unity-slots` (w5377), so no fence needs an exception for it;
    // the events file in the daemon's own folder, `<daemon>/max/max-events.jsonl`, which no fence lets a worker write (w5552).
    ...(o.unitySlotsDir ? { unitySlotsDir: o.unitySlotsDir } : {}),
    ...(o.unityEditorRoot ? { unityEditorRoot: o.unityEditorRoot } : {}),
    ...(o.unityPath ? { unityPath: o.unityPath } : {}),
    // A test install beside a computer's real one (--no-cleanup, w1596): it cleans nothing, runs no leftover reaper
    // (which reads every process here and the shared player slots) and starts no tray. The git programs its own daemon left behind it
    // does end (machine/abandonedGit.ts, w11147): the 23.5 GB of them on BEAST were such an install's.
    ...(o.noCleanup ? { cleanup: { everyMinutes: 0, softFreeGB: 0 }, leftovers: false, tray: false } : {}),
    ...(o.env ? { env: { ...(carried.env && typeof carried.env === 'object' ? (carried.env as Record<string, string>) : {}), ...o.env } } : {}),
    sandboxes,
  };
}

/** Owner-only: the secrets folder and the credential in it. */
async function lockDown(dir: string, sid?: string) {
  if (isWin) {
    if (!sid) throw new Error('no SID to give the secrets folder to');
    // The folder only (inheritable grants mean nothing on a file), then each file back to inheriting from it.
    await must('restricting the secrets folder', 'icacls', [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '/Q']);
    for (const f of fs.readdirSync(dir)) await must('restricting a secret file', 'icacls', [path.join(dir, f), '/reset', '/Q']);
  } else {
    fs.chmodSync(dir, 0o700);
    for (const f of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, f), 0o600);
  }
}

/**
 * The root's own bare clone. `seedFrom`, a local clone of the same repo (a migration's old clone): its origin branches
 * are copied locally instead of downloaded, so no credential is needed. An ssh session on Windows cannot reach the
 * user's GitHub credential (LothDesktop, measured 2026-10-06), while the daemon in the user's session can; the
 * clone's remote is still `url`, and the fetch from it below is then only tried. Exported for tests.
 */
/**
 * The clone's environment when the join brought the person's vault GitHub token (w2004, FF_INSTALL_GH_TOKEN, set by
 * join.ps1 for the installer only): git asks a helper that answers it for github.com, nothing is written to a config, and
 * a prompt never waits. Undefined without one: the computer's own login. Exported for tests.
 */
export function cloneEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  const token = env.FF_INSTALL_GH_TOKEN?.trim();
  if (!token) return undefined;
  const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  return {
    ...env,
    GH_TOKEN: token,
    GIT_TERMINAL_PROMPT: '0',
    [`GIT_CONFIG_KEY_${n}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${n}`]: '',
    [`GIT_CONFIG_KEY_${n + 1}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${n + 1}`]: '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f',
    GIT_CONFIG_COUNT: String(n + 2),
  };
}

/** A stalled GitHub transfer gives up instead of hanging until the command timeout (w11376; matches storeFetch/gitPackages). */
const lowSpeedGit = ['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=60'];

export async function cloneRepo(l: Pick<Layout, 'repo'>, url: string, relative = true, seedFrom?: string, fetchOrigin = true) {
  if (!fs.existsSync(path.join(l.repo, 'HEAD'))) {
    if (seedFrom) {
      say(`Seeding ${l.repo} from ${seedFrom}'s origin branches (local, no download)...`);
      await must('git init', 'git', ['init', '--bare', '--quiet', l.repo]);
      await must('git remote add', 'git', ['-C', l.repo, 'remote', 'add', 'origin', url]);
      await must('git fetch (seed)', 'git', ['-C', l.repo, 'fetch', '--no-tags', '--progress', seedFrom, '+refs/remotes/origin/*:refs/remotes/origin/*'], { live: true });
    } else {
      const env = cloneEnv(process.env);
      say(`Cloning ${url} into ${l.repo} (bare; about 1.3 GB of history, git's progress below${env ? ", with the GitHub token the portal sent for this install" : ''})...`);
      const r = await exec('git', [...lowSpeedGit, 'clone', '--bare', '--progress', url, l.repo], { live: true, env: env ?? { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      if (r.code !== 0) {
        const tail = (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ');
        throw new Error(
          /could not read Username|Authentication failed|terminal prompts disabled|Repository not found/i.test(tail) && !env
            ? `git clone failed (${r.code}): the portal sent no GitHub token with the join, and ${url} is private (its person has no usable GitHub token in the vault, or machines.githubFromVault is off for this machine: add one on the Token vault page, then join again): ${tail}`
            : `git clone failed (${r.code}): ${tail}`,
        );
      }
    }
  }
  // A bare clone has no fetch refspec: sandboxes' branches stay local, origin's go to refs/remotes/origin (docs/worker-root.md 2.3).
  await must('git config', 'git', ['-C', l.repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
  // Worktrees record relative paths (git 2.48+), so the root can be moved or renamed (absoluteWorktrees: git's default).
  await must('git config', 'git', ['-C', l.repo, 'config', 'worktree.useRelativePaths', relative ? 'true' : 'false']);
  // The daemon runs non-elevated, where Windows refuses to make symlinks (no Developer Mode), so a checkout of the repo's
  // symlinks (AGENTS.md) fails and the sandbox ends in error. Git for Windows' installer may set core.symlinks true for
  // the whole system, and a clone made elevated (--owner, over ssh) does not get the local false a non-elevated one does
  // (BEAST, w596): set it here, so symlinks check out as plain files the way a person's clone has them.
  if (isWin) await must('git config', 'git', ['-C', l.repo, 'config', 'core.symlinks', 'false']);
  await must('git lfs install', 'git', ['-C', l.repo, 'lfs', 'install', '--local']);
  // An update (w613) fetches nothing: the clone is there, and the daemon fetches with the portal's vault token when it
  // next makes a sandbox (w11633). Over ssh a Mac's keychain is out of reach and git fetch fails there (m5, 2026-10-07).
  if (!fetchOrigin) return void say(`Kept the root's clone of the game repo as it is (no fetch: the daemon fetches with the vault's GitHub token when it next makes a sandbox).`);
  say('Fetching origin...');
  // With the join's GitHub token too (w58): a private repo's fetch fails without it, as the clone would have.
  if (!seedFrom) return void (await must('git fetch', 'git', [...lowSpeedGit, '-C', l.repo, 'fetch', '--prune', '--progress', 'origin'], { live: true, ...(cloneEnv(process.env) ? { env: cloneEnv(process.env) } : {}) }));
  const r = await exec('git', ['-c', 'credential.interactive=never', ...lowSpeedGit, '-C', l.repo, 'fetch', '--prune', 'origin'], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, timeoutMs: 10 * 60_000 });
  if (r.code !== 0) say(`(Could not fetch origin here: ${(r.stderr || r.stdout).trim().split('\n').pop()}. The seed is enough; the daemon fetches with the vault's GitHub token when it next makes a sandbox.)`);
}

/**
 * Whether `url` needs a login to read: git ls-remote with no credential helper, no prompt and no askpass (w58: Lens Scout's
 * bryding/lens-scout is private, Final Factory's repo is public). One it cannot reach counts as private too. Exported for tests.
 */
export async function repoIsPrivate(url: string): Promise<boolean> {
  const r = await exec('git', [...anonymousGit, 'ls-remote', url, 'HEAD'], { env: anonymousEnv(), timeoutMs: 60_000 });
  return r.code !== 0;
}

/**
 * The clone of a private repo is fetched again after the install (w58): by the daemon when it makes a sandbox
 * (machine/sandboxes.ts) and by git in the sandboxes. With no login that can read it (cassidy-pc), each
 * of those failed "could not read Username", so the token the join brought (FF_INSTALL_GH_TOKEN) is kept owner-only in
 * <secrets>/github-token, and the clone's own config, which its worktrees share, names a helper that answers it for
 * github.com. A public repo keeps none (it asks for no login), and an earlier helper is taken away. A
 * session's own token (the daemon's githubNetEnv) comes after the clone's config in git's order and still wins. With no
 * token (an update) it changes nothing. Answers whether a helper is kept. Exported for tests.
 */
export async function keepRepoAuth(l: Pick<Layout, 'repo' | 'secrets'>, token: string | undefined, isPrivate: boolean): Promise<boolean | undefined> {
  token = token?.trim();
  if (!token) return undefined;
  const file = path.join(l.secrets, 'github-token');
  const key = 'credential.https://github.com.helper';
  await exec('git', ['-C', l.repo, 'config', '--unset-all', key]);
  if (!isPrivate) {
    fs.rmSync(file, { force: true });
    return false;
  }
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  // Git runs a "!" helper through its shell (Git for Windows' sh too), which reads E:/x/secrets as a path.
  const sh = file.replace(/\\/g, '/').replace(/'/g, `'\\''`);
  // The empty one first: it drops the helpers named before (a credential manager that might ask), as cloneEnv's does.
  await must('git config', 'git', ['-C', l.repo, 'config', '--add', key, '']);
  await must('git config', 'git', ['-C', l.repo, 'config', '--add', key, `!f() { test "$1" = get && echo username=x-access-token && printf 'password=%s\\n' "$(cat '${sh}')"; }; f`]);
  return true;
}

/** The ff-factory checkout the daemon is installed from: a clone of `from` in <root>/daemon/src, updated on a re-run. */
async function syncSource(l: Layout, from: string) {
  if (path.resolve(from).toLowerCase() === path.resolve(l.src).toLowerCase()) return;
  if (!fs.existsSync(path.join(l.src, '.git'))) await must('copying the installer checkout', 'git', ['clone', '--quiet', from, l.src]);
  else await must('updating the installer checkout', 'git', ['-C', l.src, 'fetch', '--quiet', from, '+HEAD:refs/remotes/installer/HEAD']);
  const head = (await must('git rev-parse', 'git', ['-C', from, 'rev-parse', 'HEAD'])).trim();
  await must('checking out the installer revision', 'git', ['-C', l.src, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', head]);
}

/**
 * w10802: Lightweight pinned-binary sync for Windows installs and updates (matching macOS/Linux `placePinnedTools`),
 * ensuring `uv`, `gh`, and `agy` stay in sync across `PINNED_*` bumps without waiting for a separate `tools` run.
 * Failures log a WARNING and never block the daemon update.
 */
export async function syncWindowsPinnedTools(
  root: string,
  d: {
    exec?: typeof exec;
    say?: (s: string) => void;
    owner?: string;
    giveTo?: (owner: string, paths: string[]) => Promise<void>;
    platform?: NodeJS.Platform;
  } = {},
): Promise<void> {
  const runExec = d.exec ?? exec;
  const logSay = d.say ?? say;
  const platform = d.platform ?? process.platform;
  const give = d.giveTo ?? giveTo;
  for (const fn of [ensureAgentUv, ensureAgentGh, ensureAgentAgy]) {
    try {
      const placed = await fn(root, { exec: runExec, say: logSay, platform });
      if (placed?.status === 'installed' && d.owner) {
        await give(d.owner, [placed.dir]).catch((e) => logSay(`WARNING: could not give ${placed.dir} to ${d.owner}: ${(e as Error).message}`));
      }
    } catch (e) {
      logSay(`WARNING: pinned tool sync failed (${(e as Error).message}); continuing daemon update`);
    }
  }
}

async function installDaemonWin(o: InstallOptions, l: Layout, id: string, probe: { node?: string; claude?: string; sid?: string; home: string }) {
  // w6603: the daemon runs on the agents' pinned node, its own copy in the daemon's folder; when that cannot be placed, on
  // the node it had (never no node), and the line says so.
  const node = (await ensureDaemonNode(l.root, { exec, say, platform: process.platform })) ?? probe.node!;
  const nodeVersion = (await must('node --version', node, ['-p', 'process.versions.node'])).trim();
  const support = nodeSupport(nodeVersion);
  const pin = daemonNodePinLine('win32', { tools: { daemonNode: nodeVersion }, flags: {} });
  if (pin) say(`WARNING: Daemon node (w6603): ${node} is ${pin}; the next update tries again.`);
  // w6899: the daemon's own pinned Python, which it runs bench_queue.py and pr_evidence.py with (evidenceGate.ts
  // trustedPython). When it cannot be placed the line says so and the daemon finds a python on its PATH as before.
  await ensureDaemonPython(l.daemon, { exec, say, platform: process.platform });
  // w10802: lightweight pinned-binary sync (uv, gh, agy) matching macOS/Linux placePinnedTools so a Windows update past a
  // PINNED_AGY/GH/UV bump never strands the daemon with a mismatched stamp.
  await syncWindowsPinnedTools(l.root, { owner: o.owner });
  const config = JSON.stringify(daemonJson(o, l, id, probe.claude), null, 2);
  const service = { task: o.service, only: true };
  const tgz = path.join(os.tmpdir(), `ff-worker-${process.pid}.tgz`);
  fs.writeFileSync(tgz, Buffer.from(await bundle(l.src), 'base64'));
  await ps('unpacking the daemon', win.uploadScript(l.daemon, tgz));
  const version = (await must('git rev-parse', 'git', ['-C', l.src, 'rev-parse', '--short', 'HEAD'])).trim();
  say('npm ci for the daemon...');
  await ps('npm ci', win.npmScript(node, version, l.daemon), 10 * 60_000);
  const out = await ps('registering the daemon task', win.installScript({ sid: probe.sid!, home: probe.home, config, node, flag: support.flag, appDir: l.daemon, service }));
  return { version, started: /started=True/.test(out) };
}

async function installDaemonMac(o: InstallOptions, l: Layout, id: string, probe: { node?: string; claude?: string; home: string; uid?: string; path?: string }) {
  // w6923: the pinned node and Python into the root (tools.sh), on every install and update, the one over the daemon's link
  // included; the daemon then runs on the pinned node when it is right, else on the node it had.
  await placePinnedTools(l.src, l.root, say);
  const pin = pinnedNode(l.root);
  if (pin.node) probe.node = pin.node;
  const lfsDir = pinnedLfsDir(l.root);
  if (lfsDir) process.env.PATH = pathWithFirst(process.env.PATH ?? '', lfsDir);
  const support = nodeSupport((await must('node --version', probe.node!, ['-p', 'process.versions.node'])).trim());
  const newDir = path.join(l.daemon, 'app.new');
  fs.rmSync(newDir, { recursive: true, force: true });
  fs.mkdirSync(newDir, { recursive: true });
  await copyDaemonCode(l.src, newDir);
  const version = (await must('git rev-parse', 'git', ['-C', l.src, 'rev-parse', '--short', 'HEAD'])).trim();
  fs.writeFileSync(path.join(newDir, 'machine', 'VERSION'), version + '\n');
  say('npm ci for the daemon...');
  await must('npm ci', 'npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: newDir, env: { ...process.env, PATH: `${path.dirname(probe.node!)}:${process.env.PATH}` }, timeoutMs: 10 * 60_000 });
  const app = path.join(l.daemon, 'app');
  const old = path.join(l.daemon, 'app.old');
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(app)) fs.renameSync(app, old);
  fs.renameSync(newDir, app);
  fs.mkdirSync(l.logs, { recursive: true });
  fs.mkdirSync(path.join(l.daemon, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(l.daemon, 'daemon.json'), JSON.stringify(daemonJson(o, l, id, probe.claude), null, 2), { mode: 0o600 });
  const agents = path.join(probe.home, 'Library', 'LaunchAgents');
  fs.mkdirSync(agents, { recursive: true });
  const plistFile = path.join(agents, `${o.service}.plist`);
  // An update keeps the PATH the daemon had, in its order (w613: m5's ~/.unity/bin moved to the end), and adds what is new.
  const oldPath = (o.update || o.inPlaceReinstall) && fs.existsSync(plistFile) ? plistPathOf(fs.readFileSync(plistFile, 'utf8')) : undefined;
  const text = plist(probe.home, probe.node!, support.flag, probe.path ?? '', l.daemon, o.service);
  // w6924: the pinned git-lfs first, on a fresh install and on every update, so the daemon and its agents run it; w6937: a
  // pinned folder tools.sh removed (another version) leaves the PATH.
  const now = plistPathOf(text);
  fs.writeFileSync(plistFile, now === undefined ? text : withPlistPath(text, pathWithFirst(withoutGonePinned(oldPath ? mergePath(oldPath, now) : now, l.daemon), lfsDir)));
  await bash('loading the LaunchAgent', `set -e\n${macReloadLines(`gui/${probe.uid}`, o.service)}`, 2 * 60_000);
  return { version, started: true };
}

/**
 * The daemon's code, npm ci and daemon.json, as on a Mac (installDaemonMac), with its own copy of that part. Then the
 * systemd user unit (server/machineDeployLinux.ts), and lingering, so the user's manager keeps the daemon running
 * after a logout and `systemctl --user` works over ssh.
 */
async function installDaemonLinux(o: InstallOptions, l: Layout, id: string, probe: { node?: string; claude?: string; home: string; path?: string }) {
  // w6923: the pinned node and Python into the root (tools.sh), on every install and update, the one over the daemon's link
  // included; the daemon then runs on the pinned node when it is right, else on the node it had.
  await placePinnedTools(l.src, l.root, say);
  const pin = pinnedNode(l.root);
  if (pin.node) probe.node = pin.node;
  const lfsDir = pinnedLfsDir(l.root);
  if (lfsDir) process.env.PATH = pathWithFirst(process.env.PATH ?? '', lfsDir);
  const support = nodeSupport((await must('node --version', probe.node!, ['-p', 'process.versions.node'])).trim());
  // w6434: the code goes to code/app.new and is swapped in inside code/ (scripts/worker/linuxCode.ts).
  const newDir = newLinuxCode(l.daemon);
  await copyDaemonCode(l.src, newDir);
  const version = (await must('git rev-parse', 'git', ['-C', l.src, 'rev-parse', '--short', 'HEAD'])).trim();
  fs.writeFileSync(path.join(newDir, 'machine', 'VERSION'), version + '\n');
  say('npm ci for the daemon...');
  await must('npm ci', 'npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: newDir, env: { ...process.env, PATH: `${path.dirname(probe.node!)}:${process.env.PATH}` }, timeoutMs: 10 * 60_000 });
  swapInLinuxCode(l.daemon);
  fs.mkdirSync(l.logs, { recursive: true });
  fs.mkdirSync(path.join(l.daemon, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(l.daemon, 'daemon.json'), JSON.stringify(daemonJson(o, l, id, probe.claude), null, 2), { mode: 0o600 });
  const file = unitFile(probe.home, o.service);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // An update keeps the PATH the daemon had, in its order (w613), and adds what is new.
  const oldPath = (o.update || o.inPlaceReinstall) && fs.existsSync(file) ? unitPathOf(fs.readFileSync(file, 'utf8')) : undefined;
  const text = systemdUnit({ home: probe.home, node: probe.node!, flag: support.flag, path: agentPath(probe.home, probe.node!, probe.path ?? ''), appDir: l.daemon, label: o.service });
  // w6924: the pinned git-lfs first, on a fresh install and on every update, so the daemon and its agents run it; w6937: a
  // pinned folder tools.sh removed (another version) leaves the PATH.
  const now = unitPathOf(text);
  fs.writeFileSync(file, now === undefined ? text : withUnitPath(text, pathWithFirst(withoutGonePinned(oldPath ? mergePath(oldPath, now) : now, l.daemon), lfsDir)));
  const linger = await exec('loginctl', ['enable-linger'], { timeoutMs: 30_000 });
  if (linger.code !== 0) say(`Lingering is off (loginctl enable-linger: ${(linger.stderr || linger.stdout).trim() || linger.code}): the daemon stops when you log out. Run \`sudo loginctl enable-linger ${os.userInfo().username}\` to keep it running.`);
  await bash('starting the systemd user service', `set -e\n${linuxReloadLines(o.service)}`, 2 * 60_000);
  return { version, started: true };
}

/**
 * The supervisor, as this computer has it (w576, lothsahn: "every worker should have a restart daemon--it should be the
 * standard part of the install"). Windows: the task runs this root's run-daemon.ps1 (machineDeployWin supervisorScript),
 * which starts the daemon again whenever it exits, and Task Scheduler restarts the supervisor itself if it fails.
 * A Mac: launchd is the supervisor, by the LaunchAgent's KeepAlive. Linux: the user's systemd manager, by the unit's
 * Restart=always.
 */
export interface SupervisorFacts {
  /** The task, or the LaunchAgent plist. */
  installed: boolean;
  /** The task's action runs this root's run-daemon.ps1; the plist runs this root's daemon. */
  here: boolean;
  /** Task Scheduler's restart on failure; the plist's KeepAlive. */
  restarts: boolean;
  /** run-daemon.ps1 is in the daemon's folder (always true on a Mac). */
  script: boolean;
  /** Supervisors running from this root (Windows), or launchd running the daemon (a Mac). */
  running: number;
  /**
   * Windows (w6662): what the count rests on, so "none running" reads apart from "could not read". `unreadable` counts the
   * other powershell.exe processes whose command line came back empty (one at a higher integrity level than this session);
   * `taskProcs` the powershell.exe processes the task's running instance started (`enginePids`, Task Scheduler's own
   * answer, no command line needed); `level` is this session's integrity RID (8192 Medium, 12288 High); `seen` the
   * powershell.exe the query saw when none matched (a command line only in a supervisor's own form); `cimError` and `taskError` what a failed query said.
   */
  unreadable?: number;
  taskState?: string;
  enginePids?: number[];
  taskProcs?: number;
  level?: string;
  seen?: string[];
  cimError?: string;
  taskError?: string;
}

/** The lines supervisorFacts' Windows script prints, read into facts. Exported for tests. */
export function parseWinSupervisorFacts(out: string): SupervisorFacts {
  const get = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(out)?.[1]?.trim() ?? '';
  const num = (k: string) => (get(k) === '' ? undefined : Number(get(k)) || 0);
  return {
    installed: get('installed') === 'True',
    here: get('here') === 'True',
    restarts: get('restarts') === 'True',
    script: get('script') === 'True',
    running: Number(get('running')) || 0,
    unreadable: num('unreadable'),
    taskState: get('taskState') || undefined,
    enginePids: get('enginePids') ? get('enginePids').split(',').map(Number).filter((n) => n > 0) : [],
    taskProcs: num('taskProcs'),
    level: get('level') || undefined,
    seen: [...out.matchAll(/^seen=(.*)$/gm)].map((m) => m[1].trim()),
    cimError: get('cimError') || undefined,
    taskError: get('taskError') || undefined,
  };
}

const LEVELS: Record<string, string> = { '4096': 'Low', '8192': 'Medium', '8448': 'Medium Plus', '12288': 'High', '16384': 'System' };

/** What a Windows supervisor count saw, for a refusal (w6662). Exported for tests. */
export function supervisorSeen(f: SupervisorFacts): string {
  const parts = [
    `this session runs at ${f.level ? (LEVELS[f.level] ?? `integrity ${f.level}`) : 'an unknown integrity level'}`,
    f.cimError ? `the process query failed: ${f.cimError}` : `${f.running} powershell.exe ran it by command line, ${f.unreadable ?? '?'} other powershell.exe had a command line this session could not read`,
    `the task is ${f.taskState || 'in an unknown state'}${f.enginePids?.length ? `, its running instance is pid ${f.enginePids.join(', ')} with ${f.taskProcs ?? 0} powershell.exe under it` : ', with no running instance'}${f.taskError ? ` (${f.taskError})` : ''}`,
  ];
  if (f.seen?.length) parts.push(`the powershell.exe it saw: ${f.seen.slice(0, 20).join(' | ')}${f.seen.length > 20 ? ` | and ${f.seen.length - 20} more` : ''}`);
  return parts.join('; ');
}

/** What is wrong with the supervisor; `started` is whether it should run now (someone is logged on). Exported for tests. */
export function supervisorProblems(f: SupervisorFacts, l: Pick<Layout, 'daemon'>, service: string, started: boolean, platform: 'win32' | 'darwin' | 'linux' = isWin ? 'win32' : isLinux ? 'linux' : 'darwin'): string[] {
  const out: string[] = [];
  if (platform === 'win32') {
    const script = path.win32.join(win.winDir(l.daemon), 'run-daemon.ps1');
    if (!f.installed) return [`no ${service} task`];
    if (!f.here) out.push(`the ${service} task does not run ${script} (a task registered for another folder was kept: registering it needs an administrator)`);
    if (!f.restarts) out.push(`the ${service} task is not restarted on failure`);
    if (!f.script) out.push(`${script} is missing`);
    // w6662: the task's own running instance counts too. A session below the supervisor's integrity level reads its
    // command line as empty (an update job on the daemon's Medium-labelled node, under a supervisor a UAC-off machine runs
    // High), and Task Scheduler names the instance's process with no command line needed.
    if (started && f.here && f.script && !f.running && !f.taskProcs) out.push(`no supervisor runs from ${script}`);
  } else if (platform === 'linux') {
    if (!f.installed) return [`no ${unitName(service)} systemd user unit`];
    if (!f.here) out.push(`the ${service} systemd user service does not run the daemon in ${l.daemon}`);
    if (!f.restarts) out.push(`the ${service} systemd user service is not Restart=always with KillMode=process, so systemd does not start the daemon again (or ends its agents with it)`);
    if (started && f.here && !f.running) out.push(`systemd does not run ${service}`);
  } else {
    if (!f.installed) return [`no ${service} LaunchAgent plist`];
    if (!f.here) out.push(`the ${service} LaunchAgent does not run the daemon in ${l.daemon}`);
    if (!f.restarts) out.push(`the ${service} LaunchAgent has no KeepAlive, so launchd does not start the daemon again`);
    if (started && f.here && !f.running) out.push(`launchd does not run ${service}`);
  }
  return out;
}

/** The Windows supervisor check's script (supervisorFacts), read-only. Exported for tests. */
export function winSupervisorScript(daemonDir: string, service: string): string {
  return `$ErrorActionPreference = 'Continue'
$s = Join-Path ${win.psq(win.winDir(daemonDir))} 'run-daemon.ps1'
$t = Get-ScheduledTask -TaskName ${win.psq(service)} -ErrorAction SilentlyContinue
"installed=$([bool]$t)"
"here=$([bool]($t -and ([string]$t.Actions[0].Arguments).IndexOf($s, [StringComparison]::OrdinalIgnoreCase) -ge 0))"
"restarts=$([bool]($t -and $t.Settings.RestartCount -gt 0))"
"script=$(Test-Path -LiteralPath $s)"
"taskState=$(if ($t) { [string]$t.State })"
$engine = @()
try {
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  $engine = @($svc.GetRunningTasks(1) | Where-Object { $_.Name -eq ${win.psq(service)} } | ForEach-Object { [int]$_.EnginePID })
} catch { "taskError=$($_.Exception.Message -replace '\\s+', ' ')" }
"enginePids=$($engine -join ',')"
"level=$([regex]::Match(((& (Join-Path $env:SystemRoot 'System32\\whoami.exe') /groups) -join ' '), 'S-1-16-(\\d+)').Groups[1].Value)"
try {
  $all = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -Property ProcessId, ParentProcessId, CommandLine -ErrorAction Stop | Where-Object { $_.ProcessId -ne $PID })
  $mine = @($all | Where-Object { ([string]$_.CommandLine).IndexOf($s, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
  "running=$($mine.Count)"
  "unreadable=$(@($all | Where-Object { -not $_.CommandLine }).Count)"
  "taskProcs=$(@($all | Where-Object { $engine -contains [int]$_.ParentProcessId }).Count)"
  # w7695: every powershell.exe it saw, also when one named the supervisor: its form and parent say whether it is the
  # task's own instance or another (a supervisor started by hand, a script that names the path).
  foreach ($p in $all) {
    # Only a supervisor's own form is shown (w6669's review): any other command line may carry a person's secret.
    $c = ([string]$p.CommandLine) -replace '\\s+', ' '
    $at = $c.IndexOf($s, [StringComparison]::OrdinalIgnoreCase)
    $shown = if (-not $c) { '(command line not readable)' } elseif ($c -match '(?i)-File "([A-Za-z]:\\\\[^"]*\\\\run-daemon\\.ps1)"\\s*$') { "a supervisor running $($Matches[1])" } elseif ($at -ge 0 -and $c.TrimEnd().TrimEnd('"').EndsWith($s, [StringComparison]::OrdinalIgnoreCase)) { "a supervisor running $s" } elseif ($at -ge 0) {
      # w7695: only its shape, never its text: whether -File names it and how many characters follow the path.
      "(a command line naming the supervisor $(if ($c.Substring(0, $at) -match '(?i)-File\\s+"?$') { 'after -File' } else { 'not after -File' }), $($c.Length - $at - $s.Length) characters after it, not shown)"
    } else { '(another command line, not shown)' }
    "seen=pid $($p.ProcessId) (parent $($p.ParentProcessId)): $shown"
  }
} catch { "running=0"; "cimError=$($_.Exception.Message -replace '\\s+', ' ')" }
`;
}

async function supervisorFacts(l: Layout, service: string): Promise<SupervisorFacts> {
  if (isWin) return parseWinSupervisorFacts(await ps('checking the supervisor', winSupervisorScript(l.daemon, service)));
  if (isLinux) {
    const file = unitFile(os.homedir(), service);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const u = parseUnitShow((await exec('systemctl', ['--user', 'show', unitName(service), '-p', 'ActiveState,UnitFileState,Restart,KillMode'])).stdout);
    return {
      installed: !!text,
      here: text.includes(`${l.daemon}/app/machine/daemon.ts`),
      restarts: u.restart === 'always' && u.killMode === 'process',
      script: true,
      running: u.active ? 1 : 0,
    };
  }
  const file = path.join(os.homedir(), 'Library', 'LaunchAgents', `${service}.plist`);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const state = (await exec('launchctl', ['print', `gui/${process.getuid?.()}/${service}`])).stdout;
  return {
    installed: !!text,
    here: text.includes(`${l.daemon}/app/machine/daemon.ts`),
    restarts: /<key>KeepAlive<\/key>\s*<true\/>/.test(text),
    script: true,
    running: /^\s*state = running$/m.test(state) ? 1 : 0,
  };
}

/** The supervisor is not optional: the install fails until it is in place, and re-running the installer repairs it. */
async function requireSupervisor(l: Layout, service: string, started: boolean): Promise<void> {
  let problems: string[] = [];
  let facts: SupervisorFacts | undefined;
  // Start-ScheduledTask and launchctl bootstrap return before the supervisor runs.
  for (let i = 0; i < 30; i++) {
    facts = await supervisorFacts(l, service);
    problems = supervisorProblems(facts, l, service, started);
    if (!problems.length) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  // w7695: also when it read one by command line, so a run that counted one that way says which.
  if (isWin && facts && (problems.length || started)) say(`The supervisor check saw (w6662): ${supervisorSeen(facts)}.`);
  if (problems.length) throw new Error(`the daemon's supervisor is not in place: ${problems.join('; ')}. Re-run the installer${isWin ? ' from an administrator PowerShell' : ''} to repair it`);
  say(`Supervisor: ${isWin ? `the ${service} task runs ${path.win32.join(win.winDir(l.daemon), 'run-daemon.ps1')}, which starts the daemon again whenever it exits` : isLinux ? 'systemd starts the daemon again whenever it exits (Restart=always)' : `launchd starts the daemon again whenever it exits (KeepAlive)`}${started ? ', running' : ''}.`);
}

/** The Unity editors this computer has, whose play mode the firewall rules name (machine/helperBaseline.ts since w6913). */
export { unityEditors };

/** w8386: the Unity locations an install's rules cover: this run's --unity-editor-root and --unity-path over daemon.json's. */
export function editorWhereOf(o: { unityEditorRoot?: string; unityPath?: string }, daemonDir: string, read?: (f: string) => string): EditorWhere {
  return { ...editorWhere(daemonDir, read), ...(o.unityEditorRoot ? { editorRoot: o.unityEditorRoot } : {}), ...(o.unityPath ? { unityPath: o.unityPath } : {}) };
}

/** Give paths made by an elevated run to `owner` (Windows; `recursive`: every file under them). Exported for migrate.ts. */
export async function giveTo(owner: string, paths: string[], recursive = true) {
  if (!isWin) return;
  for (const p of paths) for (const g of givePlan(p, recursive)) await must(`giving ${g.path} to ${owner}`, 'icacls', giveArgs(g, owner));
}

/** w8015: the icacls arguments for one step of givePlan (/T only on a folder the plan found free of links). Exported for its test. */
export const giveArgs = (g: { path: string; recursive: boolean }, owner: string) => [g.path, '/setowner', owner, ...(g.recursive ? ['/T'] : []), '/C', '/Q'];

/**
 * w8015: what to run icacls on to give `p` (and, `recursive`, everything under it) without its /T ever walking more than that.
 * Measured on BEAST (icacls of Windows 11 26200): `icacls <file> /setowner X /T` gives every file of that name in the whole
 * tree under the file's folder (each loose file in the root cost a walk of the root, hours on LothDesktop), through
 * junctions too, and so does a missing file's name (exit 0); a folder's /T goes through a junction, /L or not. So a file is
 * given alone, a link is not given (nor walked), and a folder is walked here first: a folder with no link anywhere under it
 * is one /T; one with a link is given alone and its entries one by one, the links left out. Nothing when `p` is gone.
 * Exported for its test.
 */
export function givePlan(p: string, recursive = true): { path: string; recursive: boolean }[] {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return []; // gone (or a link lstat cannot read, review w7023): nothing to give
  }
  if (st.isSymbolicLink() || isLink(p)) return [];
  if (!st.isDirectory() || !recursive) return [{ path: p, recursive: false }];
  return giveTree(p);
}

function giveTree(dir: string): { path: string; recursive: boolean }[] {
  let es: fs.Dirent[];
  try {
    es = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [{ path: dir, recursive: true }]; // not readable here: given as before w8015
  }
  // A Dirent is a link for every reparse point (junctions, symlinks), read from the listing itself: no lstat per file.
  let split = false;
  const files: string[] = [];
  const subs: { path: string; recursive: boolean }[][] = [];
  for (const e of es) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) split = true;
    else if (e.isDirectory()) {
      const s = giveTree(p);
      if (s.length !== 1 || !s[0].recursive) split = true;
      subs.push(s);
    } else files.push(p);
  }
  if (!split) return [{ path: dir, recursive: true }];
  return [{ path: dir, recursive: false }, ...files.map((f) => ({ path: f, recursive: false })), ...subs.flat()];
}

/** Everything in the root to `owner`, but the sandboxes' own trees: a sandbox moved in by a rename keeps its owner. */
async function giveRoot(l: Layout, owner: string) {
  if (!isWin) return; // giveTo gives only on Windows: an install elsewhere runs as the user (w513)
  const t0 = Date.now();
  const secs = (t: number) => `${Math.round((Date.now() - t) / 1000)} s`;
  say(`Ownership: giving ${l.root} to ${owner}...`);
  const list = giveRootList(l);
  // w8082: the daemon-only trees' sampled folders are given (a whole tree) only where one is not the owner's already.
  const asked = list.filter((g) => g.ifNotOwned).map((g) => g.path);
  const wrong = new Set(asked.length ? await notOwnedBy(owner, asked) : asked);
  if (asked.length) say(`Ownership (w8082): ${asked.length - wrong.size} of ${asked.length} folders of ${DAEMON_ONLY_TREES.join(', ')} are ${owner}'s already and are not walked${wrong.size ? `; ${wrong.size} given whole: ${[...wrong].slice(0, 5).map((p) => path.relative(l.root, p)).join(', ')}${wrong.size > 5 ? ', ...' : ''}` : ''} (${secs(t0)}).`);
  const walk = giveRootSteps(l, list.filter((g) => !g.ifNotOwned || wrong.has(g.path)));
  const t1 = Date.now();
  // Every tree of the root in one process and one time limit, tmp's millions of small files included.
  const r = await ownerWalk(owner, walk, (line) => say(`  ownership: ${line}`), { timeoutMs: 3 * 60 * 60_000 });
  if (r.ok) {
    say(`Ownership (w8156): ${r.checked.toLocaleString('en-US')} entries read in one walk, ${r.given} given${r.failed.length ? `, ${r.failed.length} it could not read or give, given by icacls: ${r.failed.slice(0, 3).map((f) => f.path).join(', ')}${r.failed.length > 3 ? ', ...' : ''}` : ''} (${secs(t1)}).`);
    // Review w8163: an entry it could not read or give alone, a folder it could not list whole (givePlan: never through a link).
    for (const f of r.failed) await giveTo(owner, [f.path], f.recursive);
  } else {
    say(`Ownership (w8156): the one-process walk did not finish (${r.detail ?? 'no detail'}); giving its ${walk.length} steps by icacls, as before w8156. Private temp folders in them may be locked to their owner by it (w11194).`);
    for (const g of walk) await giveTo(owner, [g.path], g.recursive);
  }
  say(`Ownership: done in ${secs(t0)}.`);
}

/**
 * giveRoot's steps, all for the one-process owner walk (ownerWalk.ts), which goes through no link: the list as it is, but the worker
 * Claude folder (the slot homes) once, as one whole tree (w8156). w11194: none is an `icacls /setowner /T` any more. Windows makes
 * the entry for OWNER RIGHTS in a list of rights count no longer whenever an owner is written, the same owner too, and that entry
 * is all the owner has on the private temp folders Python makes: each elevated run locked every one of them there was under `tmp`
 * to its own account, so nothing could look in or delete it (LothDesktop, BEAST). Exported for its test.
 */
export function giveRootSteps(l: Pick<Layout, 'root'>, list: { path: string; recursive: boolean }[]): { path: string; recursive: boolean }[] {
  const claude = workerClaudeDir(l.root);
  const inClaude = (p: string) => {
    const r = path.relative(claude, p);
    return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
  };
  const out = list.filter((g) => !inClaude(g.path)).map((g) => ({ path: g.path, recursive: g.recursive }));
  if (out.length < list.length) out.push({ path: claude, recursive: true });
  return out;
}

/**
 * w8082: the root's trees that only the daemon's task (RunLevel LeastPrivilege, machineDeployWin.ts) and its workers write,
 * as the account giveRoot gives to, so nothing in them is ever Administrators' by an elevated run: `cache` (the shared seeds
 * and `cache/slots/<sandbox>/<tool>`, slotCaches.ts SlotCaches.make, mediumFolders.ts) and `cache-medium`. The install and
 * update never write there (no reinstall carry, REINSTALL_KEEPS; no root move copies them elevated: migrate.ts renames).
 * On LothDesktop `icacls V:\ffw\cache /setowner /T` walked 7.2 million entries, every sampled one already owned right.
 */
export const DAEMON_ONLY_TREES = ['cache', 'cache-medium'];

/** w8082: `p` is one of the root's daemon-only trees (a child of `root` by that name, any case). `pp`: path.win32 in its test. */
export const isDaemonOnlyTree = (root: string, p: string, pp: typeof path = path) =>
  pp.resolve(pp.dirname(p)).toLowerCase() === pp.resolve(root).toLowerCase() && DAEMON_ONLY_TREES.includes(pp.basename(p).toLowerCase());

/**
 * w8082: in a daemon-only tree, the folders whose owner giveRoot reads before it gives anything: the tree's own children,
 * and for `slots` each sandbox's folder and each of its tool folders (no link, never through one). A folder there that is
 * not the owner's (made by hand in an elevated shell, or left by an install from before w513) is given whole, as before.
 * Exported for its test.
 */
export function daemonOnlySample(tree: string): string[] {
  const kids = (d: string) => {
    try {
      return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => path.join(d, e.name));
    } catch {
      return [];
    }
  };
  const out: string[] = [];
  for (const c of kids(tree)) {
    out.push(c);
    if (path.basename(c).toLowerCase() === 'slots') for (const sb of kids(c)) out.push(sb, ...kids(sb));
  }
  return out;
}

/** w8082: of `paths`, those whose owner is not `owner` (by SID, Get-Acl in one PowerShell); a path it cannot read counts as not owned, and so do all of them if the read fails. Exported for its test. */
export async function notOwnedBy(owner: string, paths: string[]): Promise<string[]> {
  const list = path.join(os.tmpdir(), `ffw-owners-${process.pid}.txt`);
  try {
    fs.writeFileSync(list, paths.join('\n'), 'utf8');
    const script = [
      `$sid = (New-Object System.Security.Principal.NTAccount(${win.psq(owner)})).Translate([System.Security.Principal.SecurityIdentifier])`,
      `$ps = [System.IO.File]::ReadAllLines(${win.psq(list)})`,
      `for ($i = 0; $i -lt $ps.Length; $i++) {`,
      `  try { $o = (Get-Acl -LiteralPath $ps[$i] -ErrorAction Stop).GetOwner([System.Security.Principal.SecurityIdentifier]) } catch { $o = $null }`,
      `  if ($o -ne $sid) { 'NOT ' + $i }`,
      `}`,
      `'DONE ' + $ps.Length`,
    ].join('\n');
    const out = await ps('reading the owners of the daemon-only folders (w8082)', script, 10 * 60_000);
    // Answered by index, not by echoed path (w8100 review): a path that came back changed can never be skipped.
    if (!new RegExp(`^DONE ${paths.length}\\s*$`, 'm').test(out)) return paths;
    return out.split(/\r?\n/).filter((x) => /^NOT \d+\s*$/.test(x)).map((x) => paths[Number(x.slice(4))]);
  } catch {
    return paths;
  } finally {
    fs.rmSync(list, { force: true });
  }
}

/**
 * What giveRoot hands to giveTo, in order (each then goes through givePlan). Exported for its test (w8045 review w8048:
 * both layouts, the daemon's folder in the root or in a Dev Drive root's host folder, never walk a retired app copy).
 */
export function giveRootList(l: Pick<Layout, 'root' | 'sandboxes' | 'daemon' | 'secrets'>): { path: string; recursive: boolean; ifNotOwned?: boolean }[] {
  const out: { path: string; recursive: boolean; ifNotOwned?: boolean }[] = [{ path: l.root, recursive: false }, { path: l.sandboxes, recursive: false }];
  // A root on its Dev Drive keeps the daemon's folder and the credential in the host folder (w1070): those too.
  const daemonInRoot = path.resolve(path.dirname(l.daemon)) === path.resolve(l.root);
  if (!daemonInRoot) out.push({ path: l.secrets, recursive: true }, ...daemonGiveList(l.daemon));
  // Not through the Dev Drive's junctions (w900: that is the sandboxes' and the seed's whole trees), nor the attached VHDX.
  const skip = (e: string) => e === 'sandboxes' || e === 'devdrive.vhdx' || isLink(path.join(l.root, e));
  const entries = fs.readdirSync(l.root).filter((e) => !skip(e));
  // w8045: the daemon's folder without its retired app copies (daemonGiveList).
  const daemonName = daemonInRoot ? path.basename(l.daemon) : undefined;
  const claudeName = path.basename(workerClaudeDir(l.root));
  for (const e of entries) {
    if (e === claudeName || e === daemonName) continue;
    const p = path.join(l.root, e);
    // w8082: a daemon-only tree: the folder alone, then its sampled folders only where one is not the owner's.
    if (isDaemonOnlyTree(l.root, p) && fs.lstatSync(p).isDirectory()) out.push({ path: p, recursive: false }, ...daemonOnlySample(p).map((s) => ({ path: s, recursive: true, ifNotOwned: true })));
    else out.push({ path: p, recursive: true });
  }
  if (daemonName && entries.includes(daemonName)) out.push(...daemonGiveList(l.daemon));
  if (entries.includes(claudeName)) out.push(...giveList(workerClaudeDir(l.root), [SLOT_HOMES_CHILD, '*']));
  return out;
}

/**
 * w8045: a daemon app copy no daemon runs: `app.old-<stamp>` (installScript's aside when app.old could not be removed, a
 * file still open), `app.failed` (a rolled-back update's code), `app.broken*` (one set aside by hand). `app.old` itself is
 * the rollback's code. Every app copy was given to the owner while it was `app`, so none is given again: on LothDesktop
 * 160 `app.old-*` copies (about 1.3 million files) made giveRoot's icacls walk of the daemon folder take hours.
 */
export const RETIRED_APP = /^app\.(?:old|failed|broken)(?:[-.].*)?$/i;

/** w8045: what giveRoot gives in the daemon's folder: the folder itself (no /T), then each entry but the retired app copies, a whole tree. Exported for its test. */
export function daemonGiveList(daemon: string): { path: string; recursive: boolean }[] {
  let es: string[];
  try {
    es = fs.readdirSync(daemon);
  } catch {
    // Not listable here: the folder alone, never its /T (that walks every retired copy again; review w8048).
    return fs.existsSync(daemon) ? [{ path: daemon, recursive: false }] : [];
  }
  return [{ path: daemon, recursive: false }, ...es.filter((e) => !RETIRED_APP.test(e)).map((e) => ({ path: path.join(daemon, e), recursive: true }))];
}

/**
 * w8045: the retired app copies an update keeps, newest first (2): installScript sets `app.old` aside as `app.old-<stamp>`
 * when a file in it is still open, and nothing removed those, 160 on LothDesktop. Nothing reads them (a rollback uses
 * app.old and app.failed only, codeHeal.ts, linkJob.ts, machineDeployWin.ts rollbackScript), so they are kept only to
 * look at what was left open; app.old and app.failed are never pruned.
 */
export const KEEP_RETIRED_APPS = 2;

/**
 * w8045: the prunable copies in `daemon` past the newest `keep`, oldest first: `app.old-*` and `app.broken*`, no link.
 * Newest by the `yyyyMMddHHmmss` stamp installScript puts in the name (review w8048: a copy a prune left half-removed has
 * a new modified time, so mtime would keep it as one of the newest); a copy with no stamp (app.broken*, a hand-made one)
 * counts as older than every stamped one, its modified time only ordering those among themselves. Exported for its test.
 */
export function retiredAppsToPrune(daemon: string, keep = KEEP_RETIRED_APPS): string[] {
  let es: fs.Dirent[];
  try {
    es = fs.readdirSync(daemon, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: { p: string; s: string; t: number }[] = [];
  for (const e of es) {
    if (!e.isDirectory() || e.isSymbolicLink() || !/^app\.(?:old-.+|broken.*)$/i.test(e.name)) continue;
    const p = path.join(daemon, e.name);
    try {
      found.push({ p, s: /^app\.old-(\d{14})$/i.exec(e.name)?.[1] ?? '', t: fs.lstatSync(p).mtimeMs });
    } catch {
      /* gone meanwhile */
    }
  }
  const newest = (a: (typeof found)[0], b: (typeof found)[0]) => (a.s !== b.s ? (a.s < b.s ? 1 : -1) : b.t - a.t || (a.p < b.p ? 1 : -1));
  return found.sort(newest).slice(keep).reverse().map((x) => x.p);
}

/**
 * w8045: how long one update prunes (review w8048): it runs inside the portal's ssh install run (machineRollout.ts installMs,
 * 15 minutes) before the daemon is seen online, and a first prune of LothDesktop's 160 copies may take longer than that
 * on its disk. Oldest first; what is left goes at the next update.
 */
export const PRUNE_BUDGET_MS = 90_000;

/** w8045: remove the retired app copies past the newest KEEP_RETIRED_APPS, oldest first, for at most `budgetMs`; one that cannot go (a file open) is left and named. */
export function pruneRetiredApps(daemon: string, out: (s: string) => void = say, budgetMs = PRUNE_BUDGET_MS, now: () => number = Date.now): void {
  const drop = retiredAppsToPrune(daemon);
  if (!drop.length) return;
  const end = now() + budgetMs;
  const left: string[] = [];
  let removed = 0;
  let i = 0;
  for (; i < drop.length && now() < end; i++) {
    try {
      fs.rmSync(drop[i], { recursive: true, force: true, maxRetries: 2 });
      removed++;
    } catch {
      left.push(path.basename(drop[i]));
    }
  }
  const later = drop.length - i;
  out(
    `Removed ${removed} retired daemon app copies (app.old-*, app.broken*), keeping the newest ${KEEP_RETIRED_APPS} (w8045)` +
      (left.length ? `; ${left.length} could not go yet (a file still open): ${left.slice(0, 5).join(', ')}${left.length > 5 ? ', ...' : ''}` : '') +
      (later ? `; ${later} left for the next update (this one prunes for ${Math.round(budgetMs / 1000)} s)` : '') +
      '.',
  );
}

/**
 * Review w7005 (w5616): what to give in `dir` without icacls /T ever walking through a link a worker may have made there
 * (/T follows a junction): `dir` itself, then each entry that is no link, a whole tree; `deeper` names the entries ('*':
 * every one) to go into a level further instead, as `claude`'s ff-slots and each slot home in it, whose `projects` is a
 * junction to the shared transcripts. Exported for its test.
 */
export function giveList(dir: string, deeper: string[] = []): { path: string; recursive: boolean }[] {
  const out = [{ path: dir, recursive: false }];
  for (const e of fs.readdirSync(dir)) {
    const p = path.join(dir, e);
    if (isLink(p)) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue; // gone, or nothing stat can read (review w7023: a name a worker made must never fail the install): given nothing
    }
    if (deeper.length && (deeper[0] === '*' || deeper[0] === e) && st.isDirectory()) out.push(...giveList(p, deeper.slice(1)));
    else out.push({ path: p, recursive: true });
  }
  return out;
}

// ---------------------------------------------------------------- the Dev Drive (w900)

const devDriveScript = () => path.join(SRC, 'scripts', 'worker', 'devdrive.ps1');
export const devDrivePsArgs = (a: string[]) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', devDriveScript(), ...a];
export const devDriveFile = (root: string) => path.join(root, 'devdrive.json');

/** What devdrive.ps1 says about the drive without changing it (no administrator needed): attached? which letter? `host`: the folder that holds the VHDX. */
type DevDriveStatus = { exists: boolean; attached: boolean; letter: string; maxGB: number; vhdx: string; volume?: { totalGB: number; freeGB: number }; hostVolume?: { totalGB: number; freeGB: number } };

const volOf = (v: unknown) => {
  const o = v as { totalGB?: unknown; freeGB?: unknown } | null | undefined;
  return o && Number.isFinite(Number(o.totalGB)) && Number.isFinite(Number(o.freeGB)) ? { totalGB: Number(o.totalGB), freeGB: Number(o.freeGB) } : undefined;
};

async function devDriveStatus(host: string): Promise<DevDriveStatus> {
  const r = await exec('powershell.exe', devDrivePsArgs(['-Action', 'status', '-Root', host]), { timeoutMs: 2 * 60_000 });
  const out = parseDevDriveOutput(r.stdout);
  return { exists: !!out?.exists, attached: !!out?.attached, letter: String(out?.letter ?? ''), maxGB: Number(out?.maxGB) || 0, vhdx: String(out?.vhdx ?? path.join(host, 'devdrive.vhdx')), volume: volOf(out?.volume), hostVolume: volOf(out?.hostVolume) };
}

/** The drive as the update's Dev Drive report reads it (w9543); undefined when it cannot be read (no report then fails the update). */
async function devDriveReading(host: string): Promise<DevDriveStatus | undefined> {
  try {
    return await devDriveStatus(host);
  } catch {
    return undefined;
  }
}

const readingOf = (s: DevDriveStatus | undefined): DevDriveReading | undefined => (s?.exists ? { maxGB: s.maxGB, volumeGB: s.volume?.totalGB, freeGB: s.volume?.freeGB } : undefined);

/** w9543: a larger maximum written for the daemon, said in the update's "Settings changed" lines (devdrive.json is not daemon.json). */
let devDriveSetting: string | undefined;

/** Run devdrive.ps1 (-Action ensure by default): in this process when it is elevated, else in an elevated copy (one UAC prompt). `host`: the folder that holds the VHDX. */
async function devDriveEnsure(host: string, args: string[], action = 'ensure', stateName = 'devdrive', promptTimeoutMs?: number, strict = false): Promise<DevDriveState> {
  const psArgs = devDrivePsArgs(['-Action', action, ...args]);
  let text: string;
  if (elevated()) {
    // Each line as it comes, and a line a minute while none does (w1993: desktop-coosego's install sat silent here, its
    // output held until the script ended); devdrive.ps1 stops a storage step that overruns its own limit.
    const t0 = Date.now();
    let lastLine = t0;
    const beat = setInterval(() => {
      if (Date.now() - lastLine >= 60_000) say(`  (Dev Drive: still working, ${Math.round((Date.now() - t0) / 60_000)} min in; it is stopped at 30)`);
    }, 60_000);
    const r = await exec('powershell.exe', psArgs, {
      timeoutMs: 30 * 60_000,
      onLine: (line) => {
        lastLine = Date.now();
        if (line.trim() && !line.startsWith('FFW-DEVDRIVE')) say(`  ${line.trim()}`);
      },
    }).finally(() => clearInterval(beat));
    text = r.stdout;
    if (r.code !== 0) throw new Error(`the Dev Drive could not be set up: ${devDriveFailure(r)}`);
  } else {
    text = await elevatedSteps([{ kind: 'dev-drive', args: psArgs }], { ...(promptTimeoutMs ? { timeoutMs: promptTimeoutMs } : {}), strict });
    for (const line of text.split('\n')) if (line.trim() && !line.startsWith('FFW-DEVDRIVE')) say(`  ${line.trim()}`);
  }
  const out = parseDevDriveOutput(text);
  if (out?.letter) return out as DevDriveState;
  if (action !== 'ensure') return (out ?? {}) as DevDriveState;
  // The elevated copy's log may be cut short: the state file is what the script wrote last.
  return JSON.parse(fs.readFileSync(path.join(host, `${stateName}.json`), 'utf8')) as DevDriveState;
}

/**
 * Why devdrive.ps1 failed, never blank (w2004: desktop-coosego's install said "the Dev Drive could not be set up:" and
 * nothing more, since an empty stderr is not undefined to `??`): its FAILED line when it has a reason, else its error
 * output, else its last lines, else its exit code alone. Exported for tests.
 */
export function devDriveFailure(r: Pick<Ran, 'code' | 'stdout' | 'stderr'>): string {
  const lines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('FFW-DEVDRIVE'));
  const failed = lines(r.stdout).find((x) => /^FAILED:\s*\S/.test(x));
  const why = failed ?? (lines(r.stderr).slice(-4).join(' | ') || lines(r.stdout).slice(-4).join(' | '));
  return `${why ? why.slice(-600) : 'devdrive.ps1 printed no reason'} (exit ${r.code}; its log: ${path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'ffsb-helpers', 'results', 'mount.log')})`;
}

/** This process has a desktop to show an administrator prompt on (an ssh session runs in session 0, which has none). */
async function hasDesktop(): Promise<boolean> {
  const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${process.pid}).SessionId`], { timeoutMs: 30_000 });
  return r.code === 0 && Number(r.stdout.trim()) > 0;
}

/**
 * A larger maximum asked of an existing drive (dev_drive_max_gb, w1918): devdrive.json's wantGB, which the daemon's host guard
 * grows the drive to through ffsb-helper-grow once no agent or editor is in a sandbox (machine/hostGuard.ts growIfIdle). A drive
 * made before that task existed gets it from the one administrator step (devdrive.ps1 ensure registers the helpers again): a
 * prompt on the PC's desktop, waited for 5 minutes; a session without a desktop (ssh) says so instead. The want is written after
 * that step, which writes the state file again.
 */
/**
 * A helper task a drive made before it existed lacks (ffsb-helper-grow, w1918; ffsb-helper-dedup, w4517) comes from the one
 * administrator step (devdrive.ps1 ensure registers every helper task again and copies the current helper script): a prompt on
 * the PC's desktop, waited for 5 minutes; a session without a desktop (ssh) says so instead. An elevated update ran that step
 * already, so the task is there and this does nothing.
 */
async function ensureHelperTask(task: string, what: string, host: string, ensureArgs: string[], personRan: boolean): Promise<boolean> {
  const installed = async () => (await exec('schtasks', ['/query', '/tn', task], { timeoutMs: 30_000 })).code === 0;
  if (await installed()) return (clearHelperAsk(host, task), true);
  if (!elevated() && !(await hasDesktop())) return (say(`Dev Drive: ${what} (${task}) is not installed, and this session has no desktop for the administrator prompt that installs it: it waits until an update from the PC, an administrator's ssh session or the installer installs it.`), false);
  // w6906: an update over the daemon's link asked on every update while the task was missing (LothLaptop: eight prompts in eight
  // updates); a declined or failed ask is written down, and only an update a person runs asks again.
  const d = helperAskDecision(readHelperAsks(host), task, personRan || elevated());
  if (!d.ask) return (say(`Dev Drive: ${what} (${task}) is not installed: its administrator prompt was declined or failed on ${d.declined.at.slice(0, 10)}, so an update over the daemon's link does not ask again (w6906). An update run at the PC or the installer asks once more.`), false);
  say(`Dev Drive: installing ${what} (${task}): one administrator prompt on this PC (waited for 5 minutes)...`);
  let why = '';
  try {
    // strict (w6665): a declined prompt counts as declined; the plain launch exits 0 on one (LothLaptop 2026-11-19..21: five
    // prompts, each logged as nothing at all).
    await devDriveEnsure(host, ensureArgs, 'ensure', 'devdrive', 5 * 60_000, true);
  } catch (e) {
    why = (e as Error).message;
  }
  if (await installed()) return (clearHelperAsk(host, task), true);
  why ||= 'the administrator step ended and the task is still not registered';
  noteHelperDeclined(host, task, why);
  say(`Dev Drive: ${what} was not installed (${why}). Updates over the daemon's link will not ask for it again (w6906); an update run at the PC or the installer asks once more.`);
  return false;
}

/**
 * w9528 (lothsahn: "Please put it back to the default folder", "Remove the daily cleanup task"): a machine w9489 set up still has
 * the ffsb-helper-livedumps task and LiveKernelReportsPath pointing at <host>\livedumps. Both need an administrator; an elevated
 * ensure (devdrive.ps1: Set-LiveDumpRetention, Remove-LiveDumpLeftovers) takes them away, asked for the way a missing helper is.
 */
async function retireLiveDumpFolder(host: string, ensureArgs: string[], personRan: boolean) {
  const task = 'ffsb-helper-livedumps';
  const left = async () => {
    const t = (await exec('schtasks', ['/query', '/tn', task], { timeoutMs: 30_000 })).code === 0;
    const q = await exec('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CrashControl\\LiveKernelReports', '/v', 'LiveKernelReportsPath'], { timeoutMs: 30_000 });
    const p = q.code === 0 ? ourLiveDumpPath(q.stdout, host) : '';
    return [t ? `the task ${task}` : '', p ? `LiveKernelReportsPath ${p}` : ''].filter(Boolean);
  };
  let have = await left();
  if (!have.length) return void clearHelperAsk(host, `${task} (removal)`);
  const what = have.join(' and ');
  // Second review: the update each computer runs by itself after a deploy (the daemon's link: not elevated, no console) only
  // reports; it raises no administrator prompt. An elevated update (an administrator's ssh session) removed them already in
  // its own ensure above; an update run at the PC asks once here.
  const d = liveDumpRetireDecision({ elevated: elevated(), personRan });
  if (d === 'report') return void say(`Dev Drive: ${what} (w9489) is still there; w9528 takes it away only in an update a person asks for: an administrator's ssh session (no prompt) or the update run at the PC (one administrator prompt). This update changes nothing.`);
  if (d === 'prompt') {
    say(`Dev Drive: removing ${what} (w9528, back to Windows' own live dump folder): one administrator prompt on this PC (waited for 5 minutes)...`);
    try {
      await devDriveEnsure(host, ensureArgs, 'ensure', 'devdrive', 5 * 60_000, true);
    } catch (e) {
      say(`Dev Drive: the administrator step did not finish (${(e as Error).message}).`);
    }
    have = await left();
  }
  if (!have.length) return void (clearHelperAsk(host, `${task} (removal)`), say('Dev Drive: live kernel dumps are back in Windows\' own folder and the prune task is gone (w9528).'));
  say(`Dev Drive: ${have.join(' and ')} was not removed; the update carries on.`);
}

/**
 * w9543: the grow's outcome for the update's report. pending: the daemon grows it (its own event says when); admin: the grow
 * task is not installed, so it waits on the administrator prompt; refused: more than the host volume that holds the VHDX
 * (ffsb-helper.ps1 grow refuses it too, and would only fail every few minutes), and nothing is written.
 */
async function wantDevDriveGrow(host: string, wantGB: number, haveGB: number, ensureArgs: string[], personRan: boolean, hostVolume?: { totalGB: number; freeGB: number }): Promise<{ outcome: DevDriveOutcome; detail: string }> {
  if (hostVolume && wantGB > Math.floor(hostVolume.totalGB)) {
    const detail = `${wantGB} GB is more than the ${hostVolume.totalGB.toFixed(1)} GB volume that holds the VHDX (${hostVolume.freeGB.toFixed(1)} GB free there); the maximum stays ${haveGB} GB`;
    say(`Dev Drive: the grow is refused: ${detail}.`);
    return { outcome: 'refused', detail };
  }
  const task = await ensureHelperTask('ffsb-helper-grow', 'the grow task', host, ensureArgs, personRan);
  const file = devDriveFile(host);
  const st = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
  // maxGB too: the update's own reading of the VHDX (haveGB), where the file could say more (LothLaptop's said 1024 for an 80 GB
  // drive, w1918) and the daemon's guard, which grows only to a want above the file's maxGB, would then never grow it (w1947).
  fs.writeFileSync(file, JSON.stringify({ ...st, maxGB: haveGB, wantGB }, null, 2));
  say(`Dev Drive: ${haveGB} GB now, ${wantGB} GB asked: the daemon grows it in place (ffsb-helper-grow) once no agent or editor is in a sandbox, holding new ones for the minute or two it takes.`);
  devDriveSetting = devDriveSettingLine(haveGB, wantGB);
  return task
    ? { outcome: 'pending', detail: `devdrive.json asks for ${wantGB} GB; the daemon grows the drive from ${haveGB} GB once no agent or editor is in a sandbox and no CI job runs on it` }
    : { outcome: 'admin', detail: `the grow task (ffsb-helper-grow) is not installed; devdrive.json asks for ${wantGB} GB` };
}

/** An ask at or below the drive's maximum takes back a grow an earlier update asked for and the daemon has not done (w2748). */
function cancelDevDriveGrow(host: string, askedGB: number, haveGB: number) {
  const file = devDriveFile(host);
  const st = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) as Record<string, unknown>;
  // maxGB: the update's own reading of the VHDX, as wantDevDriveGrow writes it (w1947).
  const next = cancelledGrow({ ...st, maxGB: haveGB }, askedGB);
  if (!next) return '';
  fs.writeFileSync(file, JSON.stringify(next, null, 2));
  say(`Dev Drive: the grow to ${st.wantGB} GB is taken back: ${askedGB} GB asked, and the drive is already ${haveGB} GB.`);
  return `; the grow to ${st.wantGB} GB an earlier update asked for is taken back`;
}

/**
 * A new drive's maximum: the flag's, else what the pool's sandboxes and agents need, capped by the host volume's free space
 * (w1910, devdrive.ts defaultMaxGB), said in the install's log. Throws when the host cannot hold even Windows' 50 GB minimum.
 */
function newDriveMaxGB(o: Pick<InstallOptions, 'devDriveMaxGB' | 'maxSandboxes' | 'maxAgentsPerSandbox'>, f: Pick<Facts, 'rootFreeGB'>): number {
  if (o.devDriveMaxGB !== undefined) return o.devDriveMaxGB;
  const d = defaultMaxGB(o, f.rootFreeGB);
  if (!d.gb) throw new Error(`no room for a Dev Drive: ${d.why}`);
  say(`Dev Drive: its maximum is ${d.why}.${d.short ? ' (Less than the pool needs: its sandboxes fill the drive before they all run.)' : ''}`);
  return d.gb;
}

/** Whether a folder is a real one (not a junction) with something in it. */
const realAndUsed = (dir: string) => {
  try {
    return !isLink(dir) && fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
};

/**
 * The Dev Drive step of an install or update (w900): decide, make or reuse the drive, point the root's two junctions at it
 * and set `o.devDriveDirs`, which daemon.json is written from. An existing install's sandboxes move only with
 * --move-to-dev-drive; without it the drive is made and kept ready, and everything stays where it was.
 */
async function setupDevDrive(o: InstallOptions, l: Layout, f: Facts & { probe: { sid?: string; user?: string } }, m: Manifest): Promise<void> {
  // w9543: an update that asks something of the drive reports what happened to it, read on the machine before and after.
  const asked = process.platform === 'win32' && (o.devDriveMaxGB !== undefined || o.devDrive === 'on' || !!o.moveToDevDrive);
  if (!asked) return setupDevDriveSteps(o, l, f, m);
  const host = hostDirOf(m.devDrive, l.root);
  const before = await devDriveReading(host);
  const r: { outcome?: DevDriveOutcome; detail?: string } = {};
  try {
    await setupDevDriveSteps(o, l, f, m, r);
  } catch (e) {
    Object.assign(r, { outcome: 'failed', detail: (e as Error).message });
    throw e;
  } finally {
    const after = await devDriveReading(host);
    const outcome = r.outcome ?? (!before?.exists && after?.exists ? 'made' : 'already');
    const detail = r.detail ?? (outcome === 'made' ? `a new drive of ${after?.maxGB} GB` : `its maximum is ${after?.maxGB ?? before?.maxGB ?? '?'} GB`);
    for (const line of devDriveReportLines({ vhdx: after?.vhdx || before?.vhdx || path.join(host, 'devdrive.vhdx'), letter: after?.letter || before?.letter || m.devDrive?.letter, askedGB: o.devDriveMaxGB, before: readingOf(before), after: readingOf(after), outcome, detail })) say(line);
  }
}

async function setupDevDriveSteps(o: InstallOptions, l: Layout, f: Facts & { probe: { sid?: string; user?: string } }, m: Manifest, report: { outcome?: DevDriveOutcome; detail?: string } = {}): Promise<void> {
  const dec = decideDevDrive({ platform: process.platform, update: !!o.update, flag: o.devDrive, hasOne: !!m.devDrive, rootFileSystem: f.rootFileSystem });
  if (dec.action === 'none') {
    Object.assign(report, { outcome: 'refused', detail: `no Dev Drive step: ${dec.why}` });
    return void say(`Dev Drive: none (${dec.why}).${m.devDrive ? ` The existing one (${m.devDrive.letter}:) is left as it is.` : ''}`);
  }
  say(`Dev Drive: ${dec.why}.`);
  const had = m.devDrive;
  const host = hostDirOf(had, l.root);
  // w6906: a person started this update (not one the portal asked for over the daemon's link): it may ask for a declined helper again.
  const personRan = !o.update || !!process.stdin.isTTY;
  const ensureArgs = (maxGB: number) => {
    const args = ['-Root', host, ...(host !== l.root ? ['-WorkerRoot', l.root, '-DaemonConfig', path.join(l.daemon, 'daemon.json')] : []), '-MaxGB', String(maxGB)];
    if (f.probe.user) args.push('-User', f.probe.user);
    if (f.probe.sid) args.push('-UserSid', f.probe.sid);
    if (had?.letter) args.push('-Letter', had.letter);
    if (o.devDriveSkip) args.push('-Skip', o.devDriveSkip);
    return args;
  };
  let state: DevDriveState;
  if (!elevated() && !process.stdin.isTTY && o.update) {
    // Nobody can answer an administrator prompt here (an ssh session that is not elevated): only an existing, attached drive can be used.
    const st = await devDriveStatus(host);
    if (!st.exists) {
      Object.assign(report, { outcome: 'admin', detail: 'no drive was made: this session is not elevated and nobody can answer the administrator prompt; run the update from an administrator\'s ssh session, or the installer at the PC' });
      return void say('Dev Drive: not made: this session is not elevated and nobody can answer a prompt. Run the update from an administrator\'s ssh session, or the installer at the PC.');
    }
    if (!st.attached) {
      say('Dev Drive: not attached; starting its boot-mount task (ffsb-helper-mount)...');
      await exec('schtasks', ['/run', '/tn', 'ffsb-helper-mount'], { timeoutMs: 30_000 });
      for (let i = 0; i < 30 && !(await devDriveStatus(host)).attached; i++) await new Promise((r) => setTimeout(r, 2000));
    }
    const now = await devDriveStatus(host);
    if (!now.attached || !now.letter) throw new Error('the Dev Drive is not attached and this session cannot attach it (not elevated): run the update from an administrator\'s ssh session, or start the task by hand: schtasks /run /tn ffsb-helper-mount');
    state = JSON.parse(fs.readFileSync(devDriveFile(host), 'utf8')) as DevDriveState;
    state.letter = now.letter;
    // The VHDX's own maximum where Windows reads it (w1918): LothLaptop's guard judged an 80 GB drive by a 1024 GB record.
    if (now.maxGB >= 50 && now.maxGB !== state.maxGB) {
      say(`Dev Drive: the VHDX's maximum is ${now.maxGB} GB (devdrive.json said ${state.maxGB} GB); recorded as ${now.maxGB} GB.`);
      state.maxGB = now.maxGB;
    }
  } else {
    // An existing drive keeps its maximum here: a larger one is grown by the daemon (below), a smaller one cannot be (ReFS does
    // not shrink), and only a root move makes the drive again at a new one (w1070).
    const maxGB = had?.maxGB || newDriveMaxGB(o, f);
    if (had && o.devDriveMaxGB !== undefined && o.devDriveMaxGB < had.maxGB) {
      say(`Dev Drive: its maximum stays ${had.maxGB} GB: ReFS cannot shrink, so a smaller maximum (${o.devDriveMaxGB} GB) means making the drive again, which --move-to-dev-drive does while the root moves onto it (w1070).`);
      Object.assign(report, { outcome: 'refused', detail: `${o.devDriveMaxGB} GB is smaller than its ${had.maxGB} GB maximum, and ReFS cannot shrink` });
    }
    state = await devDriveEnsure(host, ensureArgs(maxGB));
  }
  if (had && o.devDriveMaxGB !== undefined && o.devDriveMaxGB > state.maxGB) Object.assign(report, await wantDevDriveGrow(host, o.devDriveMaxGB, state.maxGB, ensureArgs(state.maxGB), personRan, (await devDriveReading(host))?.hostVolume));
  else if (had && o.devDriveMaxGB !== undefined) {
    const back = cancelDevDriveGrow(host, o.devDriveMaxGB, state.maxGB);
    if (o.devDriveMaxGB < state.maxGB) report.outcome ??= 'refused';
    if (report.outcome === 'refused') report.detail ??= `${o.devDriveMaxGB} GB is smaller than its ${state.maxGB} GB maximum, and ReFS cannot shrink`;
    else Object.assign(report, { outcome: 'already', detail: `its maximum is already ${state.maxGB} GB${back}` });
    if (report.outcome === 'refused' && back) report.detail += back;
  }
  // The weekly full ReFS dedup pass (w4517): a drive made before it gets it here; on a volume without ReFS dedup it runs nothing.
  if (had) await ensureHelperTask('ffsb-helper-dedup', 'the weekly full dedup task', host, ensureArgs(state.maxGB), personRan);
  // The nightly dedup repair (w6597): ends a dedup service left not watching the drive after a remount, before the night's job.
  if (had) await ensureHelperTask('ffsb-helper-deduprepair', 'the nightly dedup repair task', host, ensureArgs(state.maxGB), personRan);
  // w9528: w9489's live-dump folder and prune task are taken back out (lothsahn: "Please put it back to the default folder").
  if (had) await retireLiveDumpFolder(host, ensureArgs(state.maxGB), personRan);
  say(`Dev Drive: ${state.created ? 'created' : 'reused'} ${state.vhdx} as ${state.letter}: (${state.fileSystem || 'ReFS'}${state.devDrive ? ', Dev Drive' : ', not a Dev Drive format'}, block clone ${state.blockClone ? 'yes' : 'not reported'}, up to ${state.maxGB} GB).`);
  if (state.letterChangedFrom) say(`Dev Drive: its letter was ${state.letterChangedFrom}: and is taken, so it is ${state.letter}: now.`);
  const room = { vhdx: state.vhdx || path.join(host, 'devdrive.vhdx'), maxGB: state.maxGB || had?.maxGB || 0 };
  if (had?.rootOnDrive) {
    // The whole root is on the drive (w1070): no junctions, the root's own folders are the drive's.
    m.devDrive = { ...had, letter: state.letter, maxGB: room.maxGB };
    writeManifest(l.root, m);
    if (state.letterChangedFrom) say(`Dev Drive: the root is on ${state.letter}: now; the boot mount repointed daemon.json, and the next update runs from ${driveRootOf(state.letter)}.`);
    o.devDriveDirs = { sandboxes: l.sandboxes, seed: l.seed, seedReady: fs.existsSync(path.join(l.seed, 'Library')) && fs.readdirSync(path.join(l.seed, 'Library')).length > 0, blockClone: !!state.blockClone, onRoot: true, host, ...room };
    return;
  }
  const dirs = devDriveDirs(state.letter);
  const inUse0 = had?.inUse ?? false;

  // Where the sandboxes are: already on the drive, or empty folders to point at it, or an install's own to move.
  let use = inUse0 || !(realAndUsed(l.sandboxes) || realAndUsed(l.seed));
  if (!use && o.moveToDevDrive) {
    say('Moving the sandboxes and the seed onto the Dev Drive (the daemon is stopped for it)...');
    const hold = await holdRedeploys(o.portalUrl, o.token);
    if (!hold.ok) say(`(${hold.error}; carrying on: no agent is in a sandbox)`);
    // Not a `stop` (which also ends the agent hosts, win.controlScript): an idle agent's host carries on, as in any update (w605).
    if (isWin) await ps('stopping the daemon', win.stopScript(false, l.daemon, { task: o.service, only: true }));
    const rep = await moveSandboxes(
      { repo: l.repo, stateFile: path.join(l.daemon, 'sandboxes.json'), oldSandboxes: l.sandboxes, oldSeed: l.seed, newSandboxes: dirs.sandboxes, newSeed: dirs.seed },
      realMoveDeps((cmd, args, opts) => exec(cmd, args, opts ?? {}), say),
    );
    say(`Moved ${rep.moved.length} sandbox(es) onto ${state.letter}:${rep.seedFrom ? `; the seed came from ${rep.seedFrom}` : ''}.`);
    for (const dir of [l.sandboxes, l.seed]) {
      // Whatever is left in an old folder is not the pool's: it is set aside, whole, never deleted.
      if (realAndUsed(dir)) {
        const aside = `${dir}.before-dev-drive`;
        fs.renameSync(dir, aside);
        say(`Set aside ${aside}: it held ${fs.readdirSync(aside).join(', ')}, which the pool does not know. Delete it when you have looked.`);
      }
    }
    use = true;
  }
  m.devDrive = { vhdx: state.vhdx, letter: state.letter, maxGB: state.maxGB, inUse: use };
  if (!m.outside.some((x) => x.kind === 'dev-drive')) noteOutside(m, { kind: 'dev-drive', name: state.vhdx, note: 'the Dev Drive: a VHDX in the root, mounted at a drive letter, and the SYSTEM tasks ffsb-helper-mount, -trim, -compact, -grow and -dedup' });
  writeManifest(l.root, m);
  if (!use) {
    return void say(`Dev Drive: ready as ${state.letter}:, but ${l.sandboxes} still holds this install's sandboxes, so they stay where they are and daemon.json keeps its paths. Move them with --move-to-dev-drive (-MoveToDevDrive) when no worker is in them.`);
  }
  const links = linkRootFolders(l.root, dirs);
  for (const k of links) say(`Dev Drive: ${k.name}: ${k.action} (${k.detail}).`);
  if (links.some((k) => k.action === 'blocked')) throw new Error(`the root's ${links.filter((k) => k.action === 'blocked').map((k) => k.detail).join('; ')}: it cannot become a junction to the Dev Drive`);
  if (!state.blockClone) say(`Dev Drive: ${state.letter}: does not report block cloning (Microsoft: Dev Drive supports it from Windows 11 24H2 and Windows Server 2025), so each sandbox's Library is a full copy of the seed and the pool counts it so. The drive still keeps the sandboxes together and fast.`);
  o.devDriveDirs = { ...dirs, seedReady: fs.existsSync(path.join(dirs.seed, 'Library')) && fs.readdirSync(path.join(dirs.seed, 'Library')).length > 0, blockClone: !!state.blockClone, ...room };
}

// ---------------------------------------------------------------- the whole root onto the Dev Drive (w1070)

/** Bytes under a folder, not through junctions or symlinks. */
function bytesUnder(p: string, skipTop: string[] = []): number {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let n = 0;
  for (const e of fs.readdirSync(p)) if (!skipTop.some((s) => s.toLowerCase() === e.toLowerCase())) n += bytesUnder(path.join(p, e));
  return n;
}

async function volumeFree(p: string): Promise<number> {
  try {
    const s = await fs.promises.statfs(p);
    return s.bavail * s.bsize;
  } catch {
    return 0;
  }
}

/** Processes other than this run and its parents that use the root or the old drive's folders (Windows): `pid name: command`. */
async function processesUsing(paths: string[], except: string[]): Promise<string[]> {
  const out = await ps(
    'looking for processes that use the root or the drive',
    `$paths = @(${paths.map((a) => win.psq(a)).join(', ')})
$except = @(${except.map((a) => win.psq(a)).join(', ')})
$all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, CommandLine, ExecutablePath)
$mine = New-Object System.Collections.Generic.HashSet[int]
$id = $PID
while ($id -and $mine.Add([int]$id)) { $id = ($all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1).ParentProcessId }
foreach ($p in $all) {
  if ($mine.Contains([int]$p.ProcessId) -or [string]$p.Name -match '^Unity Hub\\.exe$') { continue }
  $c = ([string]$p.CommandLine + ' ' + [string]$p.ExecutablePath).Replace('/', '\\')
  if (@($except | Where-Object { $c.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count) { continue }
  if (@($paths | Where-Object { $c.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count) {
    $s = [string]$p.CommandLine; if ($s.Length -gt 160) { $s = $s.Substring(0, 160) + '...' }
    "proc=$($p.ProcessId) $($p.Name): $s"
  }
}
`,
  );
  return out.split('\n').filter((x) => x.startsWith('proc=')).map((x) => x.slice(5).trim());
}

/** Point the nightly lab's task at the moved root (w577: its command line names the root). */
async function repointNightlyTask(map: [string, string][]) {
  const r = await exec('schtasks', ['/query', '/tn', NIGHTLY_TASK, '/xml'], { timeoutMs: 30_000 });
  if (r.code !== 0) return; // no nightly lab here
  const next = rebaseText(r.stdout, map);
  if (next === r.stdout) return void say(`The nightly lab's task ${NIGHTLY_TASK} names nothing that moved.`);
  const file = path.join(os.tmpdir(), `ff-nightly-task-${process.pid}.xml`);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(next.replace(/encoding="UTF-8"/i, 'encoding="UTF-16"'), 'utf16le')]));
  const c = await exec('schtasks', ['/create', '/tn', NIGHTLY_TASK, '/xml', file, '/f'], { timeoutMs: 60_000 });
  fs.rmSync(file, { force: true });
  say(c.code === 0 ? `The nightly lab's task ${NIGHTLY_TASK} now runs from the moved root.` : `WARNING: could not repoint the nightly lab's task ${NIGHTLY_TASK} (${(c.stderr || c.stdout).trim().slice(-300)}); the update's check below says how.`);
}

/** What `--reinstall` keeps of the old install while it is made again: the folder in the host it put them in, and where they were. */
interface ReinstallCarry {
  keep: string;
  oldRoot: string;
  oldDrive?: { sandboxes: string; seed: string };
  /** The old sandboxes' folders: their Claude conversations follow them to the same names in the new root. */
  sandboxes: string[];
  /** The old drive's letter, which the new one takes (Windows keeps it reserved for the old volume, so it must be asked for). */
  letter?: string;
}

/**
 * The old install's half of `--reinstall` (w1070): check, then take it away. Refuses, changing nothing, while an agent or a
 * process uses the install, or a sandbox holds work that is not on origin (commit and push it first; the sandboxes are not
 * carried over). Then: stops the daemon, copies the Library seed off the old drive (so new sandboxes still block-clone one
 * instead of importing for an hour), deletes the old drive and its tasks, puts the clone, the nightly lab, tmp and scratch
 * aside in <root>\.reinstall, and deletes everything else of the old install. Everything it deletes is inside the root.
 */
/**
 * w11563: the projects whose own daemon this install runs (machine/childDaemons.ts): this portal knows none of their workers, and a stop
 * of the install ends them all. Exported for tests.
 */
export function otherPortals(daemonDir: string): string[] {
  const file = path.join(daemonDir, 'children.json');
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as ChildRecord[]).map((r) => r.project);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [`${file} could not be read: ${(e as Error).message}`];
  }
}

/**
 * w11563: the sandboxes, light folders and ffu slots that hold something of a worker this portal has no record of, its project gone from
 * this computer or not. What cannot be read counts. Exported for tests.
 */
export function strangersLeft(root: string, sandboxes: string, daemonDir: string): string[] {
  let known: string[] = [];
  try {
    const facts = JSON.parse(fs.readFileSync(path.join(daemonDir, 'cleanup-facts.json'), 'utf8')) as Pick<CleanupFacts, 'known' | 'lastKnown'>;
    known = [...(facts.known ?? []), ...(facts.lastKnown?.ids ?? [])];
  } catch {}
  const mine = new Set([UNRECORDED, ...known].map((w) => w.toLowerCase()));
  const strange = (w: string) => !mine.has(w.toLowerCase());
  const inside = (dir: string) => {
    try {
      return fs.readdirSync(dir);
    } catch (e) {
      return ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '') ? [] : undefined;
    }
  };
  const folders = [sandboxes, path.join(sandboxes, 'agent-work')].flatMap((dir) =>
    (inside(dir) ?? []).flatMap((n) => {
      const at = path.join(dir, n);
      const theirs = n.startsWith('.') || inside(at)?.length === 0 ? [] : (workersNoted(at) ?? []).filter(strange);
      if (!inside(path.join(dir, '.ff-workers', n))) return [`${at} (who used it could not be read)`];
      return theirs.length ? [`${at} (worker ${theirs.join(', ')})`] : [];
    }),
  );
  try {
    const { slots, rescues = [] } = readSlotsOrNone(root);
    return [
      ...folders,
      ...slots.flatMap((s) => [s.holder ?? s.freedFrom].flatMap((w) => (w && strange(w) ? [`ffu ${s.id} (worker ${w})`] : []))),
      ...rescues.flatMap((r) => ((!r.pushed || r.leftOut?.some((f) => !f.build)) && strange(r.holder) ? [`branch ${r.branch} in ${path.join(root, FFU_SLOTS_DIR, 'repo')}, not all of it on a remote (worker ${r.holder})`] : [])),
    ];
  } catch (e) {
    return [...folders, `the ffu slots (slots.json could not be read: ${(e as Error).message})`];
  }
}

/** What stops a reinstall (nothing changes then), and whether the Library seed fits beside the new drive meanwhile. Exported for tests. */
export function reinstallProblems(i: { root: string; windows: boolean; elevated: boolean; manifest?: Manifest; agents?: { id: string; sandbox?: string; midTurn?: boolean }[]; processes: string[]; risks: SandboxRisk[]; seedBytes: number; freeBytes: number; home?: { path: string; entries: string[] }; leftover?: string[]; underDaemon?: boolean; others?: string[]; strangers?: string[] }): { problems: string[]; keepSeed: boolean } {
  const problems: string[] = [];
  if (i.home && i.home.entries.length) problems.push(`${i.home.path}, where the drive, the daemon and the credential go, already holds ${i.home.entries.slice(0, 5).join(', ')}: give an empty or new folder`);
  // w6919: a Mac or Linux install is made again in place (reinstallPosix.ts); only Windows' Dev Drive needs an elevated session.
  if (i.windows && !i.elevated) problems.push("--reinstall needs an elevated session (an administrator's ssh session): it deletes a VHDX and its SYSTEM tasks");
  if (!i.manifest) problems.push(`${i.root} holds no install to make again (no root.json)`);
  if (i.windows && i.manifest?.devDrive?.rootOnDrive) problems.push(`${i.root}'s root is on its Dev Drive already`);
  if (!i.agents) problems.push('the portal could not be asked which agents run here: it must say none do');
  else if (i.agents.length) problems.push(`${i.agents.length} agent(s) run here: ${i.agents.map((a) => `${a.id}${a.sandbox ? ` in ${a.sandbox}` : ''}${a.midTurn ? ' (mid-turn)' : ''}`).join(', ')}; let them finish their turns`);
  if (i.others?.length) problems.push(`workers of another portal run on this install (${i.others.join(', ')}), and a reinstall would end them: take the project off this computer first`);
  if (i.strangers?.length) problems.push(`these folders were used by workers this portal does not know, and a reinstall would delete them: ${i.strangers.join('; ')}. Move what is worth keeping out of them, then empty them; for an ffu slot or branch, push it, then take its entry out of ffu-sandboxes/slots.json. If the workers are this portal's own, let the daemon connect once first; where it cannot, and nothing there is worth keeping, delete the folder's notes in .ff-workers beside it`);
  if (i.processes.length) problems.push(`${i.processes.length} process(es) use the install or its drive (Unity, a player, a build, the nightly lab?): ${i.processes.slice(0, 6).join('; ')}`);
  if (i.underDaemon) problems.push("this runs under the install's own daemon (an agent's shell or the daemon's update link), which the reinstall stops: run it over ssh or from a terminal");
  for (const l of i.leftover ?? []) problems.push(`${l} holds an earlier reinstall's old install, which never finished or went back: look at it (move it back or delete it) first`);
  for (const r of i.risks) problems.push(`sandbox ${r.sandbox} holds work that is not on origin (${r.unpushed.length} unpushed commit(s), ${r.dirty.length} uncommitted file(s)): commit it on its branch and push, then run this again`);
  // The seed (without its rebuilt caches) is copied to the host volume while the old drive goes, with 5 GB to spare there: by then
  // nothing writes to that volume (no agent, no process, the daemon stopped), so the reserve is only for the copy's own slack.
  return { problems, keepSeed: i.seedBytes > 0 && i.freeBytes > i.seedBytes + 5 * 1024 ** 3 };
}

async function reinstallPrepare(o: InstallOptions, l: Layout): Promise<ReinstallCarry | undefined> {
  const old = readManifest(l.root);
  const rec = old?.devDrive;
  const oldDrive = rec?.inUse ? { sandboxes: `${rec.letter}:\\sandboxes`, seed: `${rec.letter}:\\seed` } : undefined;
  const view = await portalView(o.portalUrl, o.token);
  const daemonMarks = [path.join(l.daemon, 'app', 'machine', 'daemon.ts'), path.join(l.daemon, 'run-daemon.ps1'), path.join(l.daemon, 'app', 'machine', 'agentHost.ts')];
  const procs = isWin ? await processesUsing([l.root, ...(oldDrive ? [oldDrive.sandboxes, oldDrive.seed] : [])], daemonMarks) : [];
  const risks = await sandboxRisks(oldDrive?.sandboxes ?? l.sandboxes);
  const seedLib = oldDrive ? path.join(oldDrive.seed, 'Library') : path.join(l.seed, 'Library');
  const seedBytes = fs.existsSync(seedLib) ? bytesUnder(seedLib, SEED_REBUILT) : 0;
  const home = o.driveHome && path.resolve(o.driveHome) !== path.resolve(l.root) ? { path: path.resolve(o.driveHome), entries: fs.existsSync(o.driveHome) ? fs.readdirSync(o.driveHome) : [] } : undefined;
  const { problems, keepSeed } = reinstallProblems({ root: l.root, windows: isWin, elevated: elevated(), ...(old ? { manifest: old } : {}), ...(view ? { agents: view.agents } : {}), processes: procs, risks, others: otherPortals(l.daemon), strangers: strangersLeft(l.root, l.sandboxes, l.daemon), seedBytes, freeBytes: await volumeFree(l.root), ...(home ? { home } : {}) });
  if (problems.length) {
    say(`\nNot reinstalling: ${problems.length} problem(s); nothing was changed:`);
    for (const p of problems) say(`- ${p}`);
    process.exitCode = 2;
    return undefined;
  }
  say(`\nReinstalling ${l.root} with its whole root on a new Dev Drive (w1070). The old install goes: its daemon, its sandboxes (their work is on origin), its players' copies${rec ? `, its drive ${rec.vhdx} (${rec.maxGB} GB at most)` : ''}. Carried over: ${REINSTALL_KEEPS.join(', ')}${keepSeed ? `, the Library seed (${gbOf(seedBytes)} GB)` : seedBytes ? ` (not the Library seed: ${gbOf(seedBytes)} GB does not fit beside the drive on this volume, so the first sandbox imports its Library)` : ''}.`);
  const hold = await holdRedeploys(o.portalUrl, o.token);
  if (!hold.ok) say(`(${hold.error}; carrying on: no agent runs here)`);
  say('Stopping the old daemon...');
  await ps('stopping the daemon', win.stopScript(true, l.daemon, { task: o.service, only: true })).catch((e) => say(`(stopping it: ${(e as Error).message})`));
  const pool = (readJsonFile<{ path: string }[]>(path.join(l.daemon, 'sandboxes.json')) ?? []).map((r) => r.path).filter((p): p is string => typeof p === 'string');
  const keep = path.join(l.root, '.reinstall');
  // What is carried goes aside first, before anything is deleted: a folder that will not move (a process holds a file in it;
  // LothDesktop's first run, 2026-10-12: find.exe and head.exe left by an agent's pipeline held tmp after the old drive was
  // gone) stops the reinstall with everything put back.
  setAside(l.root, keep, REINSTALL_KEEPS);
  // Looked at again now that the daemon is stopped: its clean-up may have removed an unused seed since it was measured (w10337).
  if (keepSeed && fs.existsSync(seedLib)) {
    say(`Copying the Library seed ${seedLib} -> ${path.join(keep, 'seed', 'Library')}...`);
    await robocopy(seedLib, path.join(keep, 'seed', 'Library'), false, SEED_REBUILT);
  }
  for (const n of ['sandboxes', 'seed']) if (unlinkRootFolder(path.join(l.root, n))) say(`Removed the junction ${path.join(l.root, n)}.`);
  if (rec) {
    say(`Deleting the old drive ${rec.vhdx} and its tasks...`);
    await devDriveEnsure(l.root, ['-Root', l.root], 'remove');
  }
  for (const n of fs.readdirSync(l.root)) {
    // Everything of the old install goes, its daemon folder and credential included (the token is in hand): only what it carries stays.
    if (n === '.reinstall') continue;
    const p = path.join(l.root, n);
    if (isLink(p)) removeLink(p);
    else await exec('cmd.exe', ['/d', '/c', fs.lstatSync(p).isDirectory() ? 'rd' : 'del', ...(fs.lstatSync(p).isDirectory() ? ['/s', '/q'] : ['/f', '/q']), p], { timeoutMs: 60 * 60_000 });
    if (fs.existsSync(p)) throw new Error(`could not delete ${p} (a process holds a file in it?); run the reinstall again once it is free`);
    say(`Deleted ${p}.`);
  }
  return { keep, oldRoot: l.root, ...(oldDrive ? { oldDrive } : {}), sandboxes: pool, ...(rec?.letter ? { letter: rec.letter } : {}) };
}

/**
 * Rename `names` of `root` into `keep` (one volume: instant). If one cannot be (a process holds a file in it), the ones moved
 * already go back and it throws, naming the folder: nothing is left half done. One already in `keep` (a run after a stop) is
 * kept there. Exported for tests.
 */
export function setAside(root: string, keep: string, names: string[], rename: (from: string, to: string) => void = fs.renameSync) {
  fs.mkdirSync(keep, { recursive: true });
  const done: string[] = [];
  for (const n of names) {
    const from = path.join(root, n);
    if (!fs.existsSync(from) || fs.existsSync(path.join(keep, n))) continue;
    try {
      rename(from, path.join(keep, n));
      done.push(n);
    } catch (e) {
      for (const d of done.reverse()) rename(path.join(keep, d), path.join(root, d));
      throw new Error(`could not set ${from} aside (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): a process holds a file in it (an editor, a build, a leftover shell's find or head: Resource Monitor's "Associated Handles" names it). Nothing was deleted; end it and run the reinstall again`);
    }
  }
}

/** The caches in a Library that Unity rebuilds on demand (the daemon's clean-up trims them in sandboxes too): not carried in a seed. */
const SEED_REBUILT = ['BurstCache', 'BuildCache'];

/** robocopy a folder (`move`: file by file, the source freeing as the target fills; `skip`: folder names left out). Windows; elsewhere a plain copy (tests). */
async function robocopy(src: string, dst: string, move: boolean, skip: string[] = []) {
  if (!isWin) {
    fs.cpSync(src, dst, { recursive: true, force: true });
    if (move) fs.rmSync(src, { recursive: true, force: true });
    return;
  }
  const r = await exec('robocopy.exe', [src, dst, '/E', '/XJ', ...(skip.length ? ['/XD', ...skip] : []), ...(move ? ['/MOVE'] : []), '/MT:8', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { timeoutMs: 6 * 60 * 60_000 });
  if (r.code >= 8) throw new Error(`robocopy ${src} -> ${dst} failed (${r.code}): ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
}

/** The new root's half of `--reinstall`: what the old install carried, moved into the new root on the drive (the clone only seeds the new one). */
async function reinstallCarryIn(c: ReinstallCarry, l: Layout) {
  for (const n of [...REINSTALL_KEEPS.filter((x) => x !== 'repo'), 'seed']) {
    const from = path.join(c.keep, n);
    if (!fs.existsSync(from)) continue;
    say(`Moving ${from} -> ${path.join(l.root, n)} (file by file)...`);
    await robocopy(from, path.join(l.root, n), true);
  }
  const map = moveMap(c.oldRoot, l.root, c.oldDrive);
  await repointNightlyTask(map);
  // A sandbox's agents keep their conversations under its path's slug (~/.claude/projects): the new sandbox of the same name
  // is where FF Factory places them again, so the conversations go there, and the agents resume with their context.
  const projects = path.join(os.homedir(), '.claude', 'projects');
  for (const p of c.sandboxes) {
    const from = path.join(projects, claudeSlug(p));
    const to = path.join(projects, claudeSlug(rebasePath(p, map)));
    if (from !== to && fs.existsSync(from) && !fs.existsSync(to)) {
      fs.renameSync(from, to);
      say(`The Claude conversations of ${p} now belong to ${rebasePath(p, map)}.`);
    }
  }
}

/** Run scripts/worker/firewall.ps1 elevated (one UAC prompt): the slot rules, the editors' rules, the slot config. */
/** firewall.ps1's arguments (the elevated step adds -LogFile). */
/**
 * The player folders of a worker root install: each sandbox slotK (K = 1..sandboxes) owns players/slotK-0 (peer 0,
 * the host) and slotK-1 (peer 1, the client), and runs its built players only from those (lothsahn, w576; the firewall
 * rules name exactly these paths; scripts/nightly/player_slots.py picks them from the sandbox it runs in). Exported for tests.
 */
export function playerFolders(sandboxes: number): string[] {
  const out: string[] = [];
  for (let k = 1; k <= sandboxes; k++) out.push(`slot${k}-0`, `slot${k}-1`);
  // No nightly pair since w1099: the nightly run is a job in a sandbox and plays from that sandbox's pair, so
  // syncPlayerFolders removes the old slotnightly-0 and -1 (lothsahn: "get rid of ffw\nightly").
  return out;
}

/**
 * Make the player folders `keep` and remove the other slot folders (slotN, slotN-P) under `players`: a smaller sandbox
 * count, or the old slot0..7 pool. One a player still runs from cannot be moved aside and stays, said. Exported for tests.
 */
export function syncPlayerFolders(players: string, keep: string[], log: (line: string) => void = say): { made: string[]; removed: string[]; kept: string[] } {
  const out = { made: [] as string[], removed: [] as string[], kept: [] as string[] };
  fs.mkdirSync(players, { recursive: true });
  for (const name of keep) {
    if (!fs.existsSync(path.join(players, name))) out.made.push(name);
    fs.mkdirSync(path.join(players, name), { recursive: true });
  }
  const want = new Set(keep.map((k) => k.toLowerCase()));
  for (const e of fs.readdirSync(players, { withFileTypes: true })) {
    if (!e.isDirectory() || !/^slot(\d+|nightly)(-\d+)?$/i.test(e.name) || want.has(e.name.toLowerCase())) continue;
    const from = path.join(players, e.name);
    const trash = path.join(players, `${e.name}.removed-${Date.now()}`);
    try {
      fs.renameSync(from, trash); // fails on Windows while a player runs from it, before anything is deleted
    } catch (err) {
      out.kept.push(e.name);
      log(`Kept ${from}: ${(err as NodeJS.ErrnoException).code ?? 'in use'} (a player may still run from it); run the installer again once it ends.`);
      continue;
    }
    fs.rmSync(trash, { recursive: true, force: true });
    out.removed.push(e.name);
  }
  return out;
}

/** A Windows path in the one form the elevated half's field check takes: backslashes, normalized (the Hub's list may hold C:/Program Files/...). Anything else is left as it is. */
export function windowsPathForm(p: string): string {
  return /^[A-Za-z]:[\\/]/.test(p) ? path.win32.normalize(p) : p;
}

/** firewall.ps1 -RemoveGone's arguments (w8483): delete only the Windows-prompt rules on programs that are gone. */
export function removeGoneArgs(l: Layout): string[] {
  return ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(SRC, 'scripts', 'worker', 'firewall.ps1'), '-Root', l.players, '-RemoveGone'];
}

export function firewallArgs(action: 'add' | 'remove', l: Layout, slots: number, editors: string[], suffix?: string): string[] {
  const script = path.join(SRC, 'scripts', 'worker', 'firewall.ps1');
  // The agents' node (w1742, server/agentNode.ts): its path gets its rule before the rollout first puts node there.
  // From the tailnet only, always (w6913): no install, update or repair makes it wider.
  const node = action === 'add' ? ['-AgentNode', agentNodeExe(l.root), '-StaleUnder', l.tmp] : [];
  // ffu-server in every ffu slot, from Tailscale only (w5442, machine/ffuSlots.ts ffuServerExes).
  const ffu = action === 'add' ? ['-FfuServer', ffuServerExes(l.root).join(';')] : [];
  return ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Root', l.players, '-Pairs', String(slots), ...node, ...ffu, ...(action === 'remove' ? ['-Remove'] : []), ...(editors.length ? ['-UnityExe', editors.map(windowsPathForm).join(';')] : []), ...(suffix ? ['-GroupSuffix', suffix] : [])];
}

/**
 * What needs administrator rights on Windows, done in ONE elevated step (one UAC prompt): the firewall rules, and the
 * portal's key in C:\ProgramData\ssh\administrators_authorized_keys for an admin account (w568), which a non-elevated
 * admin cannot even read.
 */
export type { ElevatedStep } from './elevatedCheck.ts';

/** defender.ps1's arguments (w9743): Dev Drive trust, performance mode, and scoped Dev Drive exclusion (never C:). */
export function defenderArgs(action: 'ensure' | 'status' | 'remove', letter: string, workerRoot?: string, rootOnly = false): string[] {
  const script = path.join(SRC, 'scripts', 'worker', 'defender.ps1');
  const l = letter.toUpperCase();
  if (rootOnly && workerRoot) return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action, '-Letter', l, '-WorkerRoot', windowsPathForm(workerRoot), '-RootOnly'];
  const wr = workerRoot && !windowsPathForm(workerRoot).toUpperCase().startsWith(`${l}:\\`) ? ['-WorkerRoot', windowsPathForm(workerRoot)] : [];
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action, '-Letter', l, ...wr];
}

/**
 * w9743/w9801: which drive defender.ps1 configures, and whether it excludes only the worker root. The installer's own Dev
 * Drive (root.json devDrive) is excluded whole; a root that sits on its own ReFS volume the installer did not make
 * (BEAST's F:\\ffw) gets the drive's trust and performance mode but an exclusion of the worker root only, since that
 * drive may hold other things. Never C: or the system drive. undefined: no Dev Drive to configure.
 */
export function defenderTarget(devDriveLetter: string | undefined, root: string, rootFileSystem: string | undefined, systemDrive = 'C'): { letter: string; rootOnly: boolean } | undefined {
  const sys = (systemDrive || 'C').slice(0, 1).toUpperCase();
  const ok = (l: string | undefined): l is string => !!l && /^[A-Za-z]$/.test(l) && l.toUpperCase() !== 'C' && l.toUpperCase() !== sys;
  if (ok(devDriveLetter)) return { letter: devDriveLetter.toUpperCase(), rootOnly: false };
  const rootLetter = /^([A-Za-z]):[\\/]/.exec(windowsPathForm(root))?.[1];
  if (/^refs$/i.test(rootFileSystem ?? '') && ok(rootLetter)) return { letter: rootLetter.toUpperCase(), rootOnly: true };
  return undefined;
}

/** Parse defender.ps1's trailing `FFW-DEFENDER {json}` line into a DevDriveDefenderRecord (w9743). */
export function parseDefenderOutput(text: string, now = new Date()): DevDriveDefenderRecord | undefined {
  const lines = text.replace(/\r/g, '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('FFW-DEFENDER ')) continue;
    try {
      const j = JSON.parse(line.slice('FFW-DEFENDER '.length)) as Record<string, unknown>;
      if (typeof j.letter !== 'string' || !/^[A-Za-z]$/.test(j.letter)) return undefined;
      return {
        letter: j.letter.toUpperCase(),
        paths: Array.isArray(j.paths) ? j.paths.filter((x): x is string => typeof x === 'string') : [],
        devDrive: !!j.devDrive,
        trusted: !!j.trusted,
        performanceMode: !!j.performanceMode,
        excluded: !!j.excluded,
        ...(typeof j.defenderAvailable === 'boolean' ? { defenderAvailable: j.defenderAvailable } : {}),
        checkedAt: now.toISOString(),
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** What an administrator step does, in the install's words (w6599 added the read log's task). */
function stepWhat(s: ElevatedStep, doing = false): string {
  if (s.kind === 'firewall') return doing ? 'Windows Firewall: making the rules' : 'the firewall rules';
  if (s.kind === 'defender') return doing ? 'Windows Defender: configuring Dev Drive performance mode and exclusions (w9743)' : 'the Dev Drive Defender settings';
  if (s.kind === 'read-log-task') return "the read log's elevated helper (the FFFactoryReadLog task)";
  if (s.kind === 'baseline-runner') return `the baseline runner (the ${BASELINE_TASK} task, w7248, warn only)`;
  return doing ? "the portal's ssh key into administrators_authorized_keys" : "the portal's ssh key in administrators_authorized_keys";
}

/** Run the steps in this process when it is elevated, else in an elevated copy of this script (one prompt). Returns its log. */
async function elevatedSteps(steps: ElevatedStep[], o: { root?: string; timeoutMs?: number; strict?: boolean } = {}): Promise<string> {
  if (!steps.length) return '';
  const { root, timeoutMs, strict = false } = o;
  // w7032: only Windows launches an elevated half (Start-Process -Verb RunAs). macOS and Linux have no step that needs
  // root: say so rather than start powershell.exe there.
  if (!isWin && !elevated()) throw new Error(`the administrator steps (${steps.map((s) => s.kind).join(', ')}) run only on Windows; this installer never elevates on ${process.platform}`);
  const tag = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  if (elevated()) {
    // Already elevated (an administrator's ssh update, an elevated PowerShell): this process runs them, from its own code.
    const log = path.join(os.tmpdir(), `ff-worker-elevated-${tag}.log`);
    try {
      const code = await runElevatedSteps(steps, log, { ...(root ? { root } : {}), check: callerCheckMode() });
      const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
      // w7218: READ_LOG_FAILED_EXIT is every step done but the read log's helper, which is warn only: the caller says it failed
      if (code !== 0 && code !== READ_LOG_FAILED_EXIT) throw new Error(`the administrator step failed (${code}): ${text.trim().slice(-600)}`);
      return text.trim();
    } finally {
      fs.rmSync(log, { force: true });
    }
  }
  return launchElevated(steps, { tag, ...(root ? { root } : {}), ...(timeoutMs ? { timeoutMs } : {}), strict });
}

/**
 * The elevated launch from a process that is not elevated (one UAC prompt). w7036: by default the protected route
 * (elevatedRoute.ts): Windows PowerShell from System32 with its program on its command line copies node.exe and the code
 * into an Administrators-only folder, checks their hashes, and runs them from there. Enforce is the default (w7049): a
 * folder or copy that fails its check is refused and nothing runs. FFW_ELEVATED_ROUTE=warn falls back with a WARNING;
 * =old is the launch before w7036. Both are recoveries for a launch that is not elevated; an elevated caller never comes
 * here (elevatedSteps runs the steps itself).
 * Exported for the Windows job's end-to-end test (elevate.test.ts).
 */
export async function launchElevated(steps: ElevatedStep[], o: { tag?: string; root?: string; timeoutMs?: number; strict?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const env = o.env ?? process.env;
  const tag = o.tag ?? `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const mode = routeMode(env.FFW_ELEVATED_ROUTE);
  const windowsDir = env.SystemRoot || env.windir || 'C:\\Windows';
  const userSid = mode === 'old' ? undefined : sidFromWhoami((await exec(path.win32.join(windowsDir, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']).catch(() => ({ stdout: '' }))).stdout);
  // w7032: %TEMP% is writable by every process of this account, so the elevated half takes a steps file only with the
  // SHA-256 of these exact bytes, passed on its command line (elevatedCheck.ts).
  const programFiles = env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files';
  const plan = elevatedPlan({ src: SRC, windowsDir, tag, programFiles, tempDir: os.tmpdir(), steps, nodeExe: process.execPath, execArgv: process.execArgv, ...(userSid ? { userSid } : {}), ...(o.root ? { root: o.root } : {}), hashWarn: checkMode(env.FFW_ELEVATED_HASH, 'enforce') === 'warn', check: callerCheckMode(env), mode });
  for (const w of plan.writes) {
    if (w.bytes.length > MAX_STEPS_BYTES) throw new Error(`the administrator steps are ${w.bytes.length} bytes, over the ${MAX_STEPS_BYTES} the elevated half reads`);
    fs.writeFileSync(w.file, w.bytes, { flag: 'wx' });
  }
  try {
    // w6665: strict (an install_helpers update) counts a declined prompt as declined: without -ErrorAction Stop a failed
    // Start-Process leaves $p null and `exit $p.ExitCode` exits 0 (measured, a missing exe: exit 0), so it looked done.
    const launch = o.strict ? ELEVATE_STRICT_PS : ELEVATE_PS;
    const r = await exec(path.win32.join(windowsDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', launch], { env: { ...env, FFW_NODE: plan.exe, FFW_ARGS: plan.argLine }, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
    const code = r.code ?? 1;
    const out = `${r.stderr}${r.stdout}`;
    // Every log that holds text, the protected folder's first (the account may read it there, not write it).
    const logs = readElevatedLogs(plan.logs);
    const text = [...plan.warnings, logs.text].join('\n');
    if (code === ELEVATED_REFUSED) throw new Error(`the protected elevated launch refused (w7036, enforce by default since w7049; FFW_ELEVATED_ROUTE=old or warn is the recovery): ${(text || out).trim().slice(-600)}`);
    if (code !== 0 && code !== READ_LOG_FAILED_EXIT) throw new Error(`the administrator step failed or was declined (${code}): ${(text || out).trim().slice(-600)}`);
    // w6665: every step writes its log; an empty one under strict means the elevated half never ran.
    if (o.strict && !logs.found) throw new Error(`the administrator step did not run (no log): ${out.trim().slice(-600)}`);
    return text.trim();
  } finally {
    for (const w of plan.writes) fs.rmSync(w.file, { force: true });
    // The old route's log is the account's; the protected one goes with its folder (elevate-bootstrap.ps1, after a day).
    for (const f of plan.logs) if (!plan.dir || !f.startsWith(plan.dir)) fs.rmSync(f, { force: true });
  }
}

export { elevatedCheckContext, elevatedFromFile, runElevatedSteps } from './elevatedRun.ts';

/**
 * w7035: the field check's mode the installer asks of its elevated half: enforce, unless FFW_ELEVATED_CHECK=warn is in
 * its environment (the recovery with nobody at the PC, set over the portal's ssh for an install or an update). Both
 * routes (w7036's protected one and the old one) pass it as --check (elevatedPlan).
 */
export const callerCheckMode = (env: NodeJS.ProcessEnv = process.env): CheckMode => checkMode(env.FFW_ELEVATED_CHECK, 'enforce');

/** The portal's key line for this machine and where it goes (w568), or why not (the step is skipped, never fatal). */
async function portalKeyPlan(o: InstallOptions, home: string): Promise<{ file: string; line: string; admin: boolean; mode: 'warn' | 'enforce'; unused?: true; userFile: string } | { skip: string; failed?: true; noSshd?: true }> {
  if (o.ssh === false) return { skip: 'skipped (--no-ssh)' };
  // lothsahn (w6913): "put the portal's key on Macs and Linux where Remote Login or sshd is already on"; never turned on here.
  if (!(await sshdAnswers())) return { skip: `no sshd answers on this computer (${isWin ? 'the OpenSSH Server service' : isLinux ? 'sshd' : 'Remote Login'} is off), so no key; the next install or update adds it once one runs`, noSshd: true };
  const k = await fetchPortalKey(o.portalUrl, o.token);
  if (!k.ok) return { skip: k.error, failed: true };
  const admin = isWin && !o.sshUser && adminFromProbe(await ps('checking whether this account is an administrator', ADMIN_PROBE_PS));
  // w7957: the mode and unused come from the portal (app config portalSsh); userFile is the account's own file, which sshd
  // ignores for a Windows administrator (Microsoft's OpenSSH key management guide), so enforce removes the key there.
  return { file: authorizedKeysFile(process.platform, home, admin), line: k.key.authorizedKey, admin, mode: k.key.mode, ...(k.key.unused ? { unused: true as const } : {}), userFile: authorizedKeysFile(process.platform, home, false) };
}

/** This computer's tailnet name (Tailscale's CLI), or undefined. */
async function tailnetName(): Promise<string | undefined> {
  for (const bin of tailscaleCandidates()) {
    const r = await exec(bin, ['status', '--json'], { timeoutMs: 15_000 }).catch(() => undefined);
    const name = r?.code === 0 ? tailnetNameOf(r.stdout) : undefined;
    if (name) return name;
  }
  return undefined;
}

/**
 * The portal's ssh, its second half (w568): this machine's host keys from its own sshd (loopback, no network in
 * between), with its ssh user and the name the portal reaches it by, to POST /machine/ssh; the portal pins them and
 * answers whether its ssh gets in. Never fatal: ssh is the portal's way to start, stop or unload this daemon from afar.
 */
/** This computer's own sshd's host keys, read over loopback (none: no sshd answers). */
async function localHostKeys() {
  const scan = await exec(isWin ? 'ssh-keyscan.exe' : 'ssh-keyscan', ['-T', '5', '-t', 'ed25519,ecdsa,rsa', '127.0.0.1'], { timeoutMs: 30_000 }).catch(() => undefined);
  return parseKeyscan(scan?.stdout ?? '');
}

/** An sshd answers on this computer (Remote Login on a Mac, sshd on Linux, the OpenSSH Server service on Windows). */
async function sshdAnswers(): Promise<boolean> {
  return (await localHostKeys()).length > 0;
}

async function registerPortalSsh(o: InstallOptions) {
  const hostKeys = await localHostKeys();
  if (!hostKeys.length) {
    say(`The portal's ssh: no sshd answers on this computer (${isWin ? 'the OpenSSH Server service' : isLinux ? 'sudo apt install openssh-server' : 'Remote Login, in System Settings > General > Sharing'}), so the portal cannot start, stop or unload this daemon from afar. Turn it on and run this installer again.`);
    return;
  }
  const host = (o.sshHost ?? (await tailnetName()) ?? hostnameFallback()).toLowerCase();
  const user = o.sshUser ?? os.userInfo().username;
  const r = await registerSsh(o.portalUrl, o.token, { user, host, hostKeys });
  if (!r.ok) say(`The portal's ssh: could not register this machine's host keys (${r.error}).`);
  else if (r.reachable) say(`The portal's ssh: it reaches this machine as ${r.host}, its host key pinned there.`);
  else say(`The portal's ssh: registered as ${r.host} (host key pinned), but its ssh does not get in yet: ${r.detail}`);
}

/** The root.json keys manifestFor decides (sets, carries by its own rule, or drops); every other key is carried over (w9963). */
const MANIFEST_OWNED = new Set(['installId', 'layout', 'machineId', 'portalUrl', 'platform', 'service', 'slots', 'repoUrl', 'firewallSuffix', 'instance', 'createdAt', 'updatedAt', 'outside', 'devDrive', 'playOnly', 'noUnity', 'testInstall', 'portalKeyPending', 'devDriveDefender']);

/**
 * The root.json an install or update writes: what is new from the options, and what the root already had (its id, creation time,
 * the list of things outside it, its Dev Drive: w1038). Exported for tests.
 */
export function manifestFor(prev: Manifest | undefined, o: Pick<InstallOptions, 'portalUrl' | 'service' | 'maxSandboxes' | 'repoUrl' | 'firewallSuffix' | 'playOnly' | 'noUnity' | 'instance' | 'noCleanup'>, machineId: string, root: string, now: string, platform: NodeJS.Platform = process.platform): Manifest {
  const drive = carryDevDrive(prev, root);
  // w9963: every key this function does not decide is carried over as it was (the Defender record, w9743, and whatever a
  // later step or a newer daemon writes), so an install or update never drops a record it does not know about.
  const kept = Object.fromEntries(Object.entries(prev ?? {}).filter(([k]) => !MANIFEST_OWNED.has(k)));
  return {
    ...kept,
    installId: prev?.installId ?? crypto.randomUUID(),
    layout: LAYOUT_VERSION,
    machineId,
    portalUrl: o.portalUrl,
    platform: platform === 'win32' ? 'win32' : platform === 'linux' ? 'linux' : 'darwin',
    service: o.service,
    slots: o.maxSandboxes,
    repoUrl: o.repoUrl,
    ...(o.firewallSuffix ? { firewallSuffix: o.firewallSuffix } : {}),
    ...((o.instance ?? prev?.instance) ? { instance: o.instance ?? prev?.instance } : {}),
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
    outside: prev?.outside ?? [],
    // The Dev Drive stays on the record: without it the next update takes no drive and resets daemon.json's root and seed.
    ...(drive ? { devDrive: drive } : {}),
    ...(o.playOnly || prev?.playOnly ? { playOnly: true } : {}),
    ...(o.noUnity || prev?.noUnity ? { noUnity: true } : {}),
    // w7042: false rules this root out as a test install whatever daemon.json's leftovers says (isTestInstall).
    testInstall: !!o.noCleanup,
    ...(prev?.portalKeyPending ? { portalKeyPending: prev.portalKeyPending } : {}),
    // w9852: the elevated Defender record (w9743) stays too. Without it an update dropped it, and the unelevated helper
    // baseline (which cannot see ExclusionPath) then read lothdesktop "missing" and BEAST "ok (no Dev Drive)".
    ...(prev?.devDriveDefender ? { devDriveDefender: prev.devDriveDefender } : {}),
  };
}

/**
 * root.json's portalKeyPending after the key step (w6919): set when the key was wanted and its fetch failed, dropped with
 * an explicit --no-ssh, kept otherwise (a key placed drops it after the step). Exported for tests.
 */
export function keyPending(prev: Manifest['portalKeyPending'], key: { skip: string; failed?: true; noSshd?: true } | { file: string }, noSsh: boolean, now: string): Manifest['portalKeyPending'] {
  // w6913: no sshd runs, so no key is wanted until one does (every update looks again).
  if (noSsh || ('skip' in key && key.noSshd)) return undefined;
  if ('skip' in key && key.failed) return { at: now, error: key.skip };
  return prev;
}

/**
 * root.json's outside list without a Unity slots mailbox outside the root that this install does not name: the mailbox is
 * `<root>/unity-slots` since w5377, and installs before c0fe6df recorded the home folder's. Exported for tests.
 */
export function dropStaleSlotsNote(outside: OutsideItem[], root: string, named?: string): OutsideItem[] {
  const rootKey = pathKey(path.resolve(root));
  const namedKey = named ? pathKey(path.resolve(named)) : undefined;
  return outside.filter((x) => {
    if (x.kind !== 'file' || !/unity-slots$/.test(x.name)) return true;
    const k = pathKey(path.resolve(x.name));
    return k.startsWith(rootKey) || k === namedKey;
  });
}

/** root.json's record of a drive that holds the whole root (w1070), and what its host folder keeps, for the uninstall. */
function notePinnedDrive(m: Manifest, rec: DevDriveRecord) {
  m.devDrive = rec;
  const host = rec.host!;
  m.outside = m.outside.filter((x) => x.kind !== 'dev-drive');
  noteOutside(m, { kind: 'dev-drive', name: rec.vhdx, note: `the Dev Drive that holds this root: a VHDX in ${host}, mounted at ${rec.letter}:, and the SYSTEM tasks ffsb-helper-mount, -trim, -compact, -grow and -dedup` });
  noteOutside(m, { kind: 'file', name: path.join(host, 'daemon'), note: 'the daemon\'s folder, off the drive it remounts (w1070, as BEAST\'s C:\\ffw-anchor)' });
  noteOutside(m, { kind: 'file', name: path.join(host, 'secrets'), note: 'the machine credential, with the daemon' });
  noteOutside(m, { kind: 'file', name: path.join(host, 'moved.json'), note: 'where the root is, for anyone given the folder it was installed into' });
}

/** Ask a yes/no question on the terminal; `yes` answers it. */
async function confirm(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) return false;
  process.stdout.write(`${question} [y/N] `);
  const answer = await new Promise<string>((resolve) => process.stdin.once('data', (d) => resolve(String(d).trim().toLowerCase())));
  return answer === 'y' || answer === 'yes';
}

export async function install(o: InstallOptions, from = SRC, phase: 'all' | 'prepare' | 'finish' = 'all', facts?: Awaited<ReturnType<typeof gatherFacts>>): Promise<boolean> {
  // w7121: an install over a daemon that is there takes its update lock (an update's own install holds it already); a
  // fresh root has no daemon folder yet, and none to overlap with: it is not made early, so the root's checks see it as given.
  const d = layoutOf(path.resolve(o.root), o.anchor).daemon;
  return fs.existsSync(d) ? underLock(d, 'install', () => installLocked(o, from, phase, facts)) : installLocked(o, from, phase, facts);
}

async function installLocked(o: InstallOptions, from = SRC, phase: 'all' | 'prepare' | 'finish' = 'all', facts?: Awaited<ReturnType<typeof gatherFacts>>): Promise<boolean> {
  let l = layoutOf(path.resolve(o.root), o.anchor);
  o.root = l.root;
  say(`FF Factory worker install into ${l.root}`);
  // Play-only (w2004): asked for now, or recorded by the install an update updates. No clone and no Dev Drive; the tray stays.
  if (readManifest(l.root)?.playOnly) o.playOnly = true;
  // No Unity (w57): asked for now (the portal's project is no Unity game), or recorded by the install an update updates.
  if (readManifest(l.root)?.noUnity) o.noUnity = true;
  if (o.playOnly) {
    o.devDrive = 'off';
    say('Play-only: this computer plays the timed runs other computers build. No game repo clone, no sandboxes, no Dev Drive; the daemon, its tray app (it pauses on your mouse and keyboard and on its schedule) and one player-slot pair, as on any computer.');
  }
  say('Checking prerequisites (nothing changes until they all pass)...');
  // An update gathered them already, before it changed anything (w629).
  const f = facts ?? (await gatherFacts(o));
  const problems = preflightProblems(f, o);
  for (const w of preflightWarnings(f, o)) say(`WARNING: ${w}`);
  if (problems.length) {
    say(`\nNot installing: ${problems.length} problem(s):`);
    for (const p of problems) say(`- ${p}`);
    process.exitCode = 2;
    return false;
  }
  const id = f.credentialId!;
  say(`OK: machine ${id}, node ${f.nodeVersion}, git ${f.git!.join('.')}, Claude Code ${f.claude ?? `${f.claudeShim} (an npm shim: agents use the Agent SDK's own Claude Code)`}, ${f.freeGB ?? '?'} GB free.`);

  // The old install's half of a reinstall (w1070): checked, then taken away; it leaves only what it carries over.
  let carry: ReinstallCarry | undefined;
  if (o.reinstall) {
    carry = await reinstallPrepare(o, l);
    if (!carry) return false;
  }

  // 0. A new Windows install with a Dev Drive puts the whole root on it (w1070, lothsahn: "If using a dev drive, the entire
  //    folder structure should be under V:"): the folder given becomes the host folder, which keeps the VHDX and what starts
  //    before the drive is attached (driveRoot.ts HOST_FILES), and the root is <letter>:\ffw.
  let fresh: DevDriveRecord | undefined;
  const home = path.resolve(o.driveHome ?? l.root);
  // A host folder whose install stopped before its daemon was set up (w58) gets its drive again: devdrive.ps1 ensure attaches
  // the VHDX there rather than making another.
  const movedInstall = (d: string) => !!readMoved(d) && fs.existsSync(path.join(d, 'daemon', 'daemon.json'));
  if (isWin && !o.update && !readManifest(l.root) && !movedInstall(l.root) && !readManifest(home) && !movedInstall(home)) {
    const dec = decideDevDrive({ platform: process.platform, update: false, flag: o.devDrive, hasOne: false, rootFileSystem: f.rootFileSystem });
    if (dec.action === 'ensure') {
      try {
        const host = home;
        fs.mkdirSync(host, { recursive: true });
        const maxGB = newDriveMaxGB(o, f);
        const st = await devDriveEnsure(host, ['-Root', host, '-MaxGB', String(maxGB), '-NoTasks', ...(carry?.letter ? ['-Letter', carry.letter] : []), ...(f.probe.user ? ['-User', f.probe.user] : []), ...(f.probe.sid ? ['-UserSid', f.probe.sid] : []), ...(o.devDriveSkip ? ['-Skip', o.devDriveSkip] : [])]);
        const root = driveRootOf(st.letter);
        fs.mkdirSync(root, { recursive: true });
        writeMoved(host, root);
        fresh = { vhdx: st.vhdx || path.join(host, 'devdrive.vhdx'), letter: st.letter, maxGB: st.maxGB || maxGB, inUse: true, rootOnDrive: true, host };
        say(`Dev Drive: ${fresh.vhdx} as ${st.letter}: (up to ${fresh.maxGB} GB). The root goes on it, ${root}; ${host} keeps only the drive's file and the daemon's start.`);
        l = layoutOf(root, host);
        o.root = root;
        o.anchor = host;
        if (carry) {
          // What the old daemon.json named in the old root names the same place in the new one; the clone seeds the new clone.
          o.carry = rebaseJson(o.carry ?? {}, moveMap(carry.oldRoot, root, carry.oldDrive)).value;
          if (fs.existsSync(path.join(carry.keep, 'repo', 'HEAD'))) o.seedFrom = path.join(carry.keep, 'repo');
          await reinstallCarryIn(carry, l);
        }
      } catch (e) {
        if (o.devDrive === 'on' || carry) throw e;
        o.devDrive = 'off';
        say(`Dev Drive: not made, and the install carries on without it in ${l.root}: ${(e as Error).message}\nRun the update with -DevDrive once that is fixed, or install with -NoDevDrive to stop this message.`);
      }
    }
  }
  // A half-finished host installed in place, with no drive (-NoDevDrive): its moved.json would send every later run to a root
  // that holds no install (w58).
  if (!fresh && !o.reinstall && readMoved(l.root) && !movedInstall(l.root)) {
    fs.rmSync(path.join(l.root, 'moved.json'), { force: true });
    say(`Removed ${path.join(l.root, 'moved.json')}: it named the root of an install that never finished, and this one is here.`);
  }

  // 1. The root and its manifest.
  // A junction to a Dev Drive that is detached right now dangles (mkdir would refuse it): setupDevDrive attaches the drive and looks after those two.
  for (const d of [l.root, l.daemon, l.secrets, l.sandboxes, l.seed, l.players, l.nightly, l.scratch, l.tmp, l.logs]) if (!isLink(d)) fs.mkdirSync(d, { recursive: true });
  const now = new Date().toISOString();
  const prev = readManifest(l.root);
  const m = manifestFor(prev, o, id, l.root, now);
  if (fresh) notePinnedDrive(m, fresh);
  writeManifest(l.root, m);
  const pf = syncPlayerFolders(l.players, playerFolders(o.maxSandboxes));
  say(`Player folders: ${playerFolders(o.maxSandboxes).length} (slot1-0..slot${o.maxSandboxes}-1)${pf.made.length ? `, ${pf.made.length} made` : ''}${pf.removed.length ? `; removed ${pf.removed.join(', ')}` : ''}${pf.kept.length ? `; still in use: ${pf.kept.join(', ')}` : ''}.`);

  // 2. The credential, owner-only.
  // The folder first: a file written after inherits its owner-only rights (and one from an earlier run gets them back).
  await lockDown(l.secrets, f.probe.sid);
  fs.writeFileSync(l.token, o.token.trim() + '\n', { mode: 0o600 });
  await lockDown(l.secrets, f.probe.sid);

  // 3. The game repo, bare, and the installer's own checkout. A play-only computer needs no game repo (w2004).
  if (o.playOnly) say('Game repo: none (play-only).');
  else await cloneRepo(l, o.repoUrl, !o.absoluteWorktrees, o.seedFrom, !o.update && !o.inPlaceReinstall);
  if (!o.playOnly && process.env.FF_INSTALL_GH_TOKEN?.trim()) {
    const kept = await keepRepoAuth(l, process.env.FF_INSTALL_GH_TOKEN, await repoIsPrivate(o.repoUrl));
    if (kept) say(`${o.repoUrl} is private: the GitHub token the portal sent is kept owner-only in ${path.join(l.secrets, 'github-token')}, for the daemon's and the sandboxes' fetches (not printed).`);
  }
  if (carry && o.seedFrom && !o.playOnly) {
    // Every local branch of the old clone as well (the seed brings origin's only): a branch whose newest commits never reached
    // origin is kept.
    const heads = await exec('git', ['-C', l.repo, 'fetch', '--no-tags', '--update-head-ok', o.seedFrom, '+refs/heads/*:refs/heads/*'], { timeoutMs: 30 * 60_000 });
    if (heads.code !== 0) throw new Error(`could not carry the old clone's branches: ${(heads.stderr || heads.stdout).trim().split('\n').slice(-2).join(' ')}; ${o.seedFrom} is left as it was`);
    // The old clone's Git LFS objects too (a fetch from it copies none): the new sandboxes check out without downloading them again.
    const lfs = path.join(o.seedFrom, 'lfs', 'objects');
    if (fs.existsSync(lfs)) await robocopy(lfs, path.join(l.repo, 'lfs', 'objects'), true);
    await exec('cmd.exe', ['/d', '/c', 'rd', '/s', '/q', o.seedFrom], { timeoutMs: 30 * 60_000 });
    try {
      fs.rmdirSync(carry.keep);
    } catch {
      say(`(${carry.keep} still holds ${fs.existsSync(carry.keep) ? fs.readdirSync(carry.keep).join(', ') : 'nothing'}: left there)`);
    }
    // The old root's folder, when the new install's home is elsewhere (D:\ffw for D:\work\ffw): empty now, so it goes.
    if (path.resolve(carry.oldRoot) !== path.resolve(o.anchor ?? '')) {
      try {
        fs.rmdirSync(carry.oldRoot);
        say(`Removed the old root's folder ${carry.oldRoot} (empty).`);
      } catch {
        if (fs.existsSync(carry.oldRoot)) say(`(${carry.oldRoot} still holds ${fs.readdirSync(carry.oldRoot).join(', ')}: left there)`);
      }
    }
  }
  await syncSource(l, from);
  if (o.owner) await giveRoot(l, o.owner);

  if (phase === 'prepare') return true;

  // The Dev Drive (w900), before the daemon's config is written: it decides where the sandboxes and the seed are.
  try {
    await setupDevDrive(o, l, f, m);
  } catch (e) {
    // A drive nobody asked for by name (the default of a new install) must not cost the install: carry on without it. One asked for
    // (--dev-drive), or one this install already has, whose paths daemon.json holds, is an error.
    if (o.devDrive === 'on' || m.devDrive) throw e;
    o.devDriveDirs = undefined;
    say(`Dev Drive: not made, and the install carries on without it (sandboxes stay on ${path.win32.parse(l.root).root}): ${(e as Error).message}\nRun the update with -DevDrive once that is fixed, or install with -NoDevDrive to stop this message.`);
  }

  // w7001: a fresh install or a reinstall takes this machine's config file as an update does (an update converged it
  // already), after the Dev Drive and before anything reads the options the file may set (unitySlotsDir, below).
  const mc = o.update ? undefined : await installMachineConfig(o, id, { l });

  // The Unity slots mailbox is the root's own, <root>/unity-slots (machine/daemon.ts withRootDefaults, w5377): nothing
  // outside the root to note, unless the install names one there. An entry an older install left (the home folder's
  // ~/.ff-factory/unity-slots) is dropped, or every update report goes on listing it (BEAST, w5402).
  m.outside = dropStaleSlotsNote(m.outside, l.root, o.unitySlotsDir);
  if (o.unitySlotsDir && !pathKey(path.resolve(o.unitySlotsDir)).startsWith(pathKey(path.resolve(l.root)))) {
    noteOutside(m, { kind: 'file', name: o.unitySlotsDir, note: 'the Unity slots mailbox this install names (w469)' });
  }
  writeManifest(l.root, m);

  // 4. The daemon and its service. A test install cleans nothing: its settings are in place before it first starts.
  if (o.noCleanup) fs.writeFileSync(path.join(l.daemon, 'cleanup.json'), JSON.stringify({ everyMinutes: 0, softFreeGB: 0, staleOutput: { mode: 'off' } }));
  noteOutside(
    m,
    isWin ? { kind: 'task', name: o.service, note: 'runs the daemon at logon' } : isLinux ? { kind: 'systemd-unit', name: o.service, note: '~/.config/systemd/user' } : { kind: 'launchagent', name: o.service, note: '~/Library/LaunchAgents' },
  );
  writeManifest(l.root, m);
  const d = isWin ? await installDaemonWin(o, l, id, f.probe) : isLinux ? await installDaemonLinux(o, l, id, f.probe) : await installDaemonMac(o, l, id, f.probe);
  say(`Daemon ${d.version} installed as ${serviceNoun(o.service)}${d.started ? ' and started' : ' (it starts at the next logon)'}.`);
  // w7001: a daemon that starts only at the next logon cannot be seen through with the file's values, so it starts on the
  // daemon.json the install writes without them, with warn; the next update with enforce takes them, seen through.
  if (!d.started && mc?.converge.changed.length) {
    for (const line of installMachineConfigPutBack(o, l, id, f.probe.claude, mc, 'it starts only at the next logon, so the install cannot see it through')) say(line);
    mc.converge = { ...mc.converge, held: 'put back: the daemon was not started' };
  }
  if (isLinux && f.display === false) say("Note: no desktop session's display reaches the user's systemd manager yet, so Unity editors cannot open here. Log in to the desktop (the daemon also starts with each desktop login); turn on automatic login for an unattended PC.");
  await requireSupervisor(l, o.service, d.started);
  // No Unity slots pointer: the mailbox stays at its standard place in the home folder (daemonJson), where the daemon,
  // its agents and scripts outside it (the nightly harness, a build by hand) all find it with no config (w469,
  // machine/unitySlots.ts slotsDir). One mailbox, so they can never disagree. The uninstall still removes a pointer
  // into its root (an install from before this), and slotsDir still honours one a person writes.

  // 5. The portal's key (w568): fetched with this machine's credential; on Windows an admin account's goes in the shared
  //    administrators_authorized_keys, in the one administrator step below, any other account's in its own file now.
  //    Only where an sshd already answers (lothsahn, w6913: "put the portal's key on Macs and Linux where Remote Login or
  //    sshd is already on"); nothing here turns one on. An install or update never fails on the key: a failed probe is a
  //    warning and no key (w6665).
  const key = await portalKeyPlan(o, f.probe.home).catch((e: Error) => ({ skip: `WARNING: ${e.message}`, failed: true as const }));
  const steps: ElevatedStep[] = [];
  let keyExisted: boolean | undefined;
  // w6919: a key that was wanted and could not be fetched is recorded, so the next install or update tries again.
  const pending = keyPending(m.portalKeyPending, key, o.ssh === false, now);
  if (pending !== m.portalKeyPending) {
    if (pending) m.portalKeyPending = pending;
    else delete m.portalKeyPending;
    writeManifest(l.root, m);
  }
  if ('skip' in key) say(`The portal's ssh key: not added (${key.skip})${'failed' in key ? '; root.json records it, and the next install or update tries again' : ''}.`);
  else if (key.mode === 'enforce' && key.unused) {
    // w7957, enforce on a machine whose ssh the portal never uses: the key comes out, nothing is added.
    const blob = keyBlob(key.line)!;
    try {
      say(`The portal's ssh key: removed ${revokeIn(key.userFile, blob)} line(s) from ${key.userFile}; the portal does not use this machine's ssh (w7957, enforce).`);
    } catch (e) {
      say(`WARNING: The portal's ssh key: could not remove it from ${key.userFile} (${(e as Error).message}); the next update tries again.`);
    }
    if (isWin && key.admin) steps.push({ kind: 'revoke-key', file: key.file, blob });
    m.outside = m.outside.filter((x) => !(x.kind === 'authorized-key' && x.note === blob));
    delete m.portalKeyPending;
    writeManifest(l.root, m);
  } else if (isWin && key.admin) {
    steps.push({ kind: 'authorize-key', file: key.file, line: key.line, ...(key.mode === 'enforce' ? { strict: true as const } : {}) });
    if (key.mode === 'enforce') {
      // w7957: the account's own file is dead for an administrator (sshd reads only the admin file), so a key there is a
      // line nothing checks and nothing would tighten: it comes out. The admin file's line is written in the step above.
      try {
        const n = revokeIn(key.userFile, keyBlob(key.line)!);
        if (n) say(`The portal's ssh key: removed ${n} line(s) from ${key.userFile}, which sshd ignores for an administrator (w7957, enforce).`);
      } catch (e) {
        say(`WARNING: The portal's ssh key: could not remove it from ${key.userFile} (${(e as Error).message}); the next update tries again.`);
      }
    }
  } else if (key.mode === 'enforce') {
    try {
      const r = strictIn(key.file, key.line);
      if (isWin) await must('setting the rights of authorized_keys', 'icacls', aclArgs(key.file, false, f.probe.sid ? `*${f.probe.sid}` : undefined));
      keyExisted = r.existed;
      say(`The portal's ssh key: ${strictSaid(key.file, r)}.`);
    } catch (e) {
      m.portalKeyPending = { at: now, error: (e as Error).message.slice(0, 300) };
      writeManifest(l.root, m);
      say(`WARNING: The portal's ssh key: not written to ${key.file} (${(e as Error).message}); root.json records it, and the next install or update tries again.`);
    }
  } else {
    // Never fails the install or update (w6913 fifth review: every update now writes it where an sshd answers): a write
    // that throws is a warning, and root.json records the key as pending, so the next one tries again.
    try {
      const r = authorizeIn(key.file, key.line);
      if (isWin) await must('setting the rights of authorized_keys', 'icacls', aclArgs(key.file, false, f.probe.sid ? `*${f.probe.sid}` : undefined));
      keyExisted = r.existed;
      say(`The portal's ssh key: ${r.changed ? (r.existed ? 'updated in' : 'added to') : 'already in'} ${key.file}.`);
    } catch (e) {
      m.portalKeyPending = { at: now, error: (e as Error).message.slice(0, 300) };
      writeManifest(l.root, m);
      say(`WARNING: The portal's ssh key: not added to ${key.file} (${(e as Error).message}); root.json records it, and the next install or update tries again.`);
    }
  }

  // Windows Firewall: the fixed slot paths, the Unity editors, the agents' node (always from the tailnet only: lothsahn,
  // w6913, "Close it to tailscale on all workers now") and ffu-server; with the admin key, in the same one prompt. Every
  // install and every update takes this step (w6913: updating is running the installer again); root.json lists the
  // groups only once the step has made them, so a declined prompt never leaves a record of rules that are not there.
  // w8386: with the machine's own unity_editor_root and unity_path when daemon.json sets them (an editor no Hub list
  // names), as the daemon's check reads them (helperBaseline.ts readHelperBaseline).
  const editors = isWin && o.firewall ? unityEditors(f.probe.home, undefined, undefined, editorWhereOf(o, l.daemon)) : [];
  const recordFirewall = () => recordFirewallGroups(l, m, o.maxSandboxes, editors, o.firewallSuffix);
  // Groups made but never listed (w6913 fifth review: a prompt accepted as its wait ran out, a read-back that failed) are
  // read and listed here, before anything else, so the uninstall removes them: only rules in installOnlyGroups count.
  if (isWin && o.firewall && !m.outside.some((x) => x.kind === 'firewall-group') && ((await firewallGroupsPresent(o.firewallSuffix)) ?? 0) > 0) {
    recordFirewall();
    say("Windows Firewall: the install's groups were there but not listed in root.json; listed now, so the uninstall removes them.");
  }
  // helper_heal warn or off (w6913 fourth review): an update, elevated or not, never rebuilds the rules while the node's,
  // ffu-server's, a slot's or an editor's rule reads open or unread, since firewall.ps1 would narrow it.
  const healSet = helperHealSetting(o.carry?.helperHeal);
  const hold = isWin && o.firewall && o.update && healSet !== 'on' ? warnHoldsFirewall(true, healSet, await helperDriftNow(l, m)) : undefined;
  if (hold) say(`Skipped the firewall rules (w6913): ${hold}. machine_update helper_heal on makes them.`);
  else if (isWin && o.firewall) steps.unshift({ kind: 'firewall', args: firewallArgs('add', l, o.maxSandboxes, editors, o.firewallSuffix) });
  else if (isWin) say('Skipped the firewall rules (--no-firewall): players will prompt on first start.');
  // w9743: Windows Dev Drive Defender performance mode, trust, and scoped Dev Drive path exclusion, in the same one prompt.
  // w9801: a root on its own ReFS volume (BEAST's F:\\ffw) is configured too, its exclusion the worker root only.
  const defTarget = defenderTarget(m.devDrive?.letter, l.root, f.rootFileSystem, process.env.SystemDrive);
  const wantDefender = isWin && o.defender !== false && !o.firewallSuffix && !!defTarget;
  if (wantDefender) steps.push({ kind: 'defender', args: defenderArgs('ensure', defTarget!.letter, l.root, defTarget!.rootOnly) });
  else if (isWin && o.defender === false) say('Skipped Dev Drive Defender configuration (--no-defender).');
  // w8275 (warn only): the Windows-prompt rules on finalfactory.exe and Unity.exe copies, listed for lothsahn's review.
  if (isWin && o.firewall) {
    await sayPromptRules(path.join(l.root, 'tmp'));
    // Review of #2016: the firewall step (queued above, run below) still does its clean-up from before w8275.
    if (!hold) say("  (This list removes nothing. The firewall step below still removes, as before, Windows-prompt rules on the install's own slot and editor programs and under its tmp folder.)");
  }
  // w6599: the read log's elevated helper (lothsahn: "Run only the read-log helper elevated, as its own task, from a folder
  // only admins can write"), in the same one prompt, on every Windows PC: every install and update makes it (a new helper
  // beside the old one, nothing deleted), and an unattended update heals it when the task is missing. One per PC: its pipe
  // and task names are fixed, so a second instance (a firewall suffix) leaves it to the main one. root.json lists it once made.
  const reads = helperReadFlags(isWin, o.firewallSuffix, MACHINE_RE.test(m.machineId), !!f.probe.sid);
  const readLog = reads.readLog;
  if (readLog) steps.push({ kind: 'read-log-task', action: 'add', sid: f.probe.sid });
  // w7248: the baseline runner (lothsahn: "a small root/SYSTEM baseline runner on every OS, installed once, that fetches
  // ff-factory main itself and takes no input from workers"), warn only, in the same one prompt, on every Windows PC but a
  // second instance. A runner that is not this install's counts as drift (`baselineRunner ...`, w7327) unless runner.conf
  // caps it at enforce (it replaces itself) or off, so an unattended update asks for it as for the other helpers. `baselineAsks`: what this run needs an
  // administrator for, which the runner would make itself once enforce is on (the update's baseline line says so).
  const baselineAsks = isWin && steps.length && !elevated() ? steps.map((s) => stepWhat(s)).join(' and ') : undefined;
  const baseline = reads.baseline;
  if (baseline) steps.push({ kind: 'baseline-runner', action: 'add', machine: m.machineId });
  const recordBaseline = () => {
    noteOutside(m, { kind: 'baseline-runner', name: BASELINE_TASK, note: 'the baseline runner (w7248, warn only): a SYSTEM task running %ProgramData%\\FFFactoryBaseline\\runner-*.ps1 at boot and every hour (a folder only administrators can write); it fetches ff-factory main and records what it would run' });
    writeManifest(l.root, m);
  };
  const recordReadLog = () => {
    noteOutside(m, { kind: 'read-log-task', name: READ_LOG_TASK, note: "the read log's helper (w6599, warn only): a SYSTEM task running %ProgramData%\\FFFactoryReadLog\\bin\\ffreadlog-*.exe (the machine's ProgramData, never the environment's) for this account's daemon; that folder only administrators can write" });
    writeManifest(l.root, m);
  };
  if (steps.length) {
    // The heal (w6913): an unattended update (the daemon's link) asks only when the machine is off the helper baseline,
    // on this PC's desktop, once; a declined or failed prompt is not asked again until something new is missing.
    const unattended = !!o.update && !elevated() && !process.stdin.isTTY;
    const heal = helperHealSetting(o.carry?.helperHeal);
    // Only what this run's steps can put right counts (w6913 review): the key only with a key step (the installer writes it
    // only where an sshd answers its keyscan, which a Running service on another port does not), the rules only with the
    // firewall step. Else an accepted prompt that fixes nothing would be asked again at every update.
    const addressed = (d: string) => (/^portalSsh /.test(d) ? steps.some((s) => s.kind === 'authorize-key') : /^devDriveDefender /.test(d) ? steps.some((s) => s.kind === 'defender') : /^readLogTask /.test(d) ? readLog : /^baselineRunner /.test(d) ? baseline : steps.some((s) => s.kind === 'firewall'));
    const read = unattended ? await helperDriftNow(l, m, keyExisted !== undefined, readLog, baseline) : undefined;
    const drift = read?.filter(addressed);
    const decision = helperHealDecision({ update: !!o.update, elevated: elevated(), console: !!process.stdin.isTTY, desktop: unattended && (await hasDesktop()), heal, drift, declined: readHealRecord(l.root) });
    const what = steps.map((s) => stepWhat(s, true)).join(', and ');
    const skipped = steps.map((s) => stepWhat(s)).join(' and ');
    if (!decision.run) say(`Helper heal (w6913): skipped ${skipped}: ${decision.why}.`);
    else {
      say(`${what} (one administrator prompt${decision.onDesktop ? " on this PC's desktop, waited for 5 minutes" : ''}; ${decision.why})...`);
      try {
        // Strict (w6665): a declined prompt counts as declined, never as done.
        const text = await elevatedSteps(steps, { root: l.root, ...(decision.onDesktop ? { timeoutMs: 5 * 60_000 } : {}), strict: true });
        if (steps.some((s) => s.kind === 'firewall')) {
          recordFirewall();
          say("The agent node's rule: from the tailnet only (100.64.0.0/10, fd7a:115c:a1e0::/48), on every Windows worker (w6913).");
        }
        if (steps.some((s) => s.kind === 'defender')) {
          const defRec = parseDefenderOutput(text);
          if (defRec) {
            m.devDriveDefender = defRec;
            noteOutside(m, { kind: 'defender-devdrive', name: `${defRec.letter}:\\`, note: `Windows Defender Dev Drive performance mode and scoped exclusion for ${defRec.paths.join(', ') || `${defRec.letter}:\\`} (w9743)` });
            writeManifest(l.root, m);
          }
        }
        // Read again: what the step could not put right is noted as asked, so the next update does not ask for it again
        // (only something new missing does); all of it put right clears the note.
        // A read that fails or reads nothing for sure notes what was asked for, so it is not asked again blind; the
        // report at the update's end clears the note once a sure read finds nothing off.
        // Only what this run's steps addressed is noted (w6913 fifth review): a helper left out on purpose was never asked for.
        if (readLog && readLogTaskThere().drift !== 'missing') recordReadLog();
        const after = (await helperDriftNow(l, m, true, readLog, baseline))?.filter(addressed);
        if (after && !after.length) clearHealRecord(l.root);
        else {
          const note = healNote(drift, after);
          // review w7356: a step that set the runner up started its task, whose status comes a moment later, so not-running
          // alone says started. Review w7364: it is still noted, or a runner that never writes its status (one stopped on
          // purpose) would be asked for at every update; the update's report clears the note once a sure read finds it running.
          const runnerSet = baseline && !new RegExp(`^${BASELINE_FAILED_LINE}$`, 'm').test(text);
          const started = runnerSet && !!after?.length && after.every((d) => /^baselineRunner (not-running|unread old-status) /.test(d));
          noteHealDeclined(l.root, note.length ? note : ['unread'], started ? "the administrator step ran and started the baseline runner, whose first status comes after it" : after ? 'the administrator step ran, and these are still off after it' : 'the administrator step ran, and the machine could not be read after it');
        }
        const existed = /^key-existed=(true|false)$/m.exec(text)?.[1];
        if (existed) keyExisted = existed === 'true';
        // w7218: a read log helper that was not set up says so as failed (warn only: the other steps are done)
        if (new RegExp(`^${READ_LOG_FAILED_LINE}$`, 'm').test(text)) say("WARNING: the read log's elevated helper (the FFFactoryReadLog task) FAILED to set up (warn only; the reason is above). The next update asks again only when something new is off.");
        // w7248: the baseline runner, warn only: listed once set up; a failure is said and changes nothing else
        if (baseline && new RegExp(`^${BASELINE_FAILED_LINE}$`, 'm').test(text)) say(`WARNING: the baseline runner (the ${BASELINE_TASK} task, w7248, warn only) FAILED to set up (the reason is above); the next elevated update tries again.`);
        else if (baseline) recordBaseline();
        say(text.replace(/^key-existed=.*\n?/m, '').replace(new RegExp(`^${READ_LOG_FAILED_LINE}\\n?`, 'm'), '').replace(new RegExp(`^${BASELINE_FAILED_LINE}\\n?`, 'm'), '').trim());
      } catch (e) {
        const why = (e as Error).message;
        if (readLog && readLogTaskThere().drift !== 'missing') recordReadLog();
        const now = (await helperDriftNow(l, m, keyExisted !== undefined, readLog, baseline))?.filter(addressed);
        // w6913 review: firewall.ps1 runs first, so a later step's failure (the key), or a run stopped midway, can leave
        // rules made. The groups only it makes are read back (installOnlyGroups: never the slot group the lab script shares,
        // nor a rule an "allow access" prompt made, which is in no group): any rule there and root.json lists them all.
        if (steps.some((s) => s.kind === 'firewall')) {
          const groups = await firewallGroupsPresent(o.firewallSuffix);
          if (groups === undefined) say("WARNING: helper heal (w6913): could not read whether the install's firewall groups were made, so root.json does not list them yet; the next install or update reads them again and lists any it finds.");
          else if (groups > 0) recordFirewall();
        }
        // lothsahn: "if declined, don't ask again until something new is missing": the drift it would have fixed is noted,
        // the read before the prompt standing in wherever the read after it says unread.
        const note = healNote(drift, now);
        noteHealDeclined(l.root, note.length ? note : ['unread'], why);
        say(`WARNING: helper heal (w6913): the administrator step was not done (${why}); the ${o.update ? 'update' : 'install'} carries on without it. Updates (over the daemon's link, or install.ps1 -Update from a PowerShell that is not elevated) ask again only when something new is missing; an update from an administrator PowerShell or an elevated tools run makes them now. Silence: machine_update helper_heal off.`);
      }
    }
  }
  // w7025: Linux's read log takes a root unit (scripts/worker/readLogUnit.ts), added in this run's one sudo prompt; w7367: each daemon's own
  if (isLinux) await linuxReadLogUnit(l, m, o.service, !!o.update);
  // w7248: where the baseline runner is and what it would have run (warn only)
  if (isWin && !o.firewallSuffix) sayBaseline(baselineAsks);
  if (!('skip' in key) && keyExisted !== undefined) {
    const blob = keyBlob(key.line)!;
    if (!m.outside.some((x) => x.kind === 'authorized-key' && x.name.toLowerCase() === key.file.toLowerCase())) m.outside.push({ kind: 'authorized-key', name: key.file, note: blob, ...(keyExisted ? { existed: true } : {}) });
    delete m.portalKeyPending;
    writeManifest(l.root, m);
  }
  if (!isWin && !o.noCleanup) {
    // A Mac (or Linux PC) has no firewall rules to make; scripts outside the daemon (the nightly lab's LaunchAgent) find the slots here.
    // Its own block: as the else of the key step above it never ran on a Mac whose ssh key was set (m3, w596). A test install
    // (--no-cleanup) leaves the computer's own pointer alone (w1596).
    const cfg = writeMacSlotConfig(l.players, o.maxSandboxes);
    noteOutside(m, { kind: 'file', name: cfg, note: 'the slot root for scripts outside the daemon' });
    writeManifest(l.root, m);
  }
  // w7024: the read log's root helper, the Mac's one administrator step (sudo), the same on every Mac. One per Mac (its label
  // and socket are fixed): a second instance or a test install leaves it to the main one.
  if (isMac && !o.firewallSuffix && !o.noCleanup) macReadLogStep(l, m);
  // w7248: the baseline runner, root's, once per Linux PC or Mac (the main instance's), in its own sudo step at a terminal
  if ((isLinux && o.service === LABEL) || (isMac && !o.firewallSuffix && !o.noCleanup)) {
    await posixBaselineRunner(l, m, !!o.update);
    sayBaseline(process.getuid?.() === 0 ? undefined : isMac ? "the read log's root helper" : "the read log's root unit");
  }
  // w8274: the game ports, tailnet only, once per Linux PC or Mac (the main instance's), in its own sudo step at a terminal
  if ((isLinux && o.service === LABEL) || (isMac && !o.firewallSuffix && !o.noCleanup)) await posixGamePorts(l, m, !!o.update, !!o.gamePorts);

  if (o.owner) await giveRoot(l, o.owner);

  // The portal's ssh, its second half (w568): this machine's host keys pinned there, and its ssh tried.
  if (o.ssh !== false) await registerPortalSsh(o);
  // w8045: after the ssh key step; at most PRUNE_BUDGET_MS of the portal's 15-minute ssh run (review w8048), oldest
  // first: what a long pile leaves goes at the next update.
  pruneRetiredApps(l.daemon);
  // w6913: a fresh install or join says at once when its elevated step left the machine off the helper baseline (a
  // declined prompt still exits 0); an update says it at its end, after the restart.
  if (!o.update) await helperBaselineReport(l, m, 'warn');
  // A test install's own --machine-config-file is not the file the report reads (this OS's path), so it says nothing then.
  if (!o.update && !o.machineConfigFile) machineConfigSay(l);

  // 6. The portal sees it.
  let online = await portalSeesIt(o, id);
  // w7001's recovery, with nobody at the machine: a daemon that does not connect with values it took from the file gets the
  // daemon.json the install writes without them, with machineConfig warn, and starts again; the file is left as it was.
  if (!online && d.started && mc && !mc.converge.held && mc.converge.changed.length) {
    mc.converge = { ...mc.converge, held: 'put back after the daemon did not connect' };
    try {
      for (const line of installMachineConfigPutBack(o, l, id, f.probe.claude, mc, 'the daemon did not connect with them')) say(line);
      if (isWin) await ps('restarting the daemon', win.controlScript('restart', l.daemon, { task: o.service, only: true }));
      else if (isLinux) await bash('restarting the daemon', linuxControlScript('restart', o.service));
      else await bash('restarting the daemon', macControlScript('restart', o.service));
      online = await portalSeesIt(o, id);
    } catch (e) {
      // The put-back is written before the restart: a failed restart leaves it for the daemon's next start.
      say(`WARNING: machine config (w7001): the put-back's restart failed (${(e as Error).message.split(/\r?\n/)[0]}); daemon.json is the one without the file's values, for the daemon's next start.`);
    }
  }
  if (online) {
    // Only an install seen through writes the file (seeding one where there was none), as an update does.
    if (mc) {
      const written = JSON.parse(fs.readFileSync(path.join(l.daemon, 'daemon.json'), 'utf8')) as Record<string, unknown>;
      const heal = machineStandardMode(written.machineStandard) === 'heal' && !o.noCleanup;
      for (const line of await machineConfigWrite(mc.file, mc.converge, written, { ...(o.owner ? { owner: o.owner, trustedSids: await machineConfigTrustedSids(undefined, o.owner) } : {}), heal })) say(line);
    }
    await nightlyTaskCheck(l);
    summary(l, m);
    return true;
  }
  say(`The daemon has not connected yet. Its log: ${path.join(l.logs, 'daemon.log')}`);
  process.exitCode = 1;
  await nightlyTaskCheck(l);
  summary(l, m);
  return false;
}

/** The nightly e2e lab's scheduled task on a Windows lab PC, made by the game repo's scripts/nightly/install_schedule.sh. */
// ---------------------------------------------------------------- update (w613)

/** What `worker.ts update` takes on its command line; every setting it does not name comes from the install there. */
export interface UpdateFlags {
  /** w9199, not a flag: the link job's hook, called when the wait for the new daemon saw the machine sleep and ended deferred (the code stays). */
  onDeferred?: (note: string) => void;
  /** reinstall (w1070): the folder for the new drive, the daemon and the credential (default: the old root's). */
  anchor?: string;
  maxSandboxes?: number;
  maxAgentsPerSandbox?: number;
  maxUnity?: number;
  /** Windows, elevated: who gets what the update makes (default: the user the daemon's task runs as). */
  owner?: string;
  /** The daemon code: "portal" (the commit the portal runs, the default), a branch or a commit of ff-factory. */
  ref?: string;
  /** A local ff-factory checkout to install from instead, with no download at all. */
  source?: string;
  /** Override what the install did: firewall rules (Windows), Dev Drive Defender (Windows, w9743) and the portal's ssh (--no-firewall, --no-defender, --no-ssh). */
  firewall?: boolean;
  defender?: boolean;
  ssh?: boolean;
  /** w8274: put in the game ports' tailnet-only rules on Linux or macOS (--game-ports). */
  gamePorts?: boolean;
  /** The GPU Whisper for the portal's mic (w615): a model name turns it on, "off" turns it off; unset carries daemon.json's. */
  voiceWhisper?: string;
  /** The worker write fence (w5377): "on" sets this platform's daemon.json key, "off" removes it; unset carries daemon.json's. */
  workerFence?: 'on' | 'off';
  /** The worker caps' mode (w5554, docs/worker-caps.md): written as daemon.json's `workerCaps`; unset carries daemon.json's (absent: warn). */
  workerCaps?: 'off' | 'warn' | 'enforce';
  /** The transcript lock (w5702, docs/transcript-seal.md), Linux only: written as daemon.json's `transcriptLock`; unset carries daemon.json's. */
  transcriptLock?: 'on' | 'off';
  /** The store lock (w5614, docs/machines.md "Slot repos"), every OS: written as daemon.json's `storeLock`; unset carries daemon.json's. */
  storeLock?: 'off' | 'warn' | 'on';
  /** w7121: the update lock's mode (scripts/worker/updateLock.ts), every OS: written as daemon.json's `updateLock`; unset carries daemon.json's (warn when it has none). Read by the updates after this one. */
  updateLock?: 'warn' | 'enforce';
  /** The editor temp folder (w5833), macOS and Linux only: written as daemon.json's `editorTmpdir`; unset carries daemon.json's (absent: off). */
  editorTmpdir?: 'on' | 'off';
  /** The path fence (w5863), macOS and Linux only: written as daemon.json's `pathFence`; unset carries daemon.json's (absent: on). */
  pathFence?: 'off' | 'warn' | 'on';
  /** Medium agents' own temp root and cargo home (w5862, w5869; docs/worker-root.md), every OS: written as daemon.json's `mediumAgentFolders`; unset carries daemon.json's. */
  mediumAgentFolders?: 'warn' | 'on';
  /** The daemon's own temp folder (w6000, machine/daemonTemp.ts), every OS: written as daemon.json's `daemonTmpdir`; unset carries daemon.json's (absent: on). */
  daemonTmpdir?: 'on' | 'off';
  /** A virtual disk in a Low tools child (w5959, machine/lowIntegrity.ts toolsDiskPlan), Windows only: written as daemon.json's `toolsDiskLock`; unset carries daemon.json's (absent: warn). */
  toolsDiskLock?: 'warn' | 'on';
  /** CI jobs first on a Windows CI-first machine (w6110, machine/ciFirstWin.ts), Windows only: written as daemon.json's `winCiFirst`; unset carries daemon.json's (absent: warn). */
  winCiFirst?: 'off' | 'warn' | 'enforce';
  /** The shared-cache lock (w5615, docs/worker-root.md "Per-slot caches and the players broker"), every OS: written as daemon.json's `sharedLock`; unset carries daemon.json's. */
  sharedLock?: 'off' | 'warn' | 'on';
  /** The ffu CI runners' scheduled tasks and listeners at Normal priority (w6163, machine/runnerPriority.ts), Windows only: written as daemon.json's `runnerPriority`; unset carries daemon.json's (absent: the daemon's default). */
  runnerPriority?: 'off' | 'warn' | 'enforce';
  /** What an idle agent adopted across a sharedLock switch gets (w6305, w6287, docs/worker-root.md "After a sharedLock switch"), every OS: written as daemon.json's `hostRestage`; unset carries daemon.json's (absent: warn). */
  hostRestage?: 'warn' | 'on';
  /** The long-run route (w6367, machine/longRuns.ts): starts a sanctioned long run (the nightly) outside its worker's agent host; warn (default) logs and refuses so the caller starts it as before, on starts it, off refuses; every OS: written as daemon.json's `longRuns`; unset carries daemon.json's (absent: warn). */
  longRuns?: 'off' | 'warn' | 'on';
  /** w7013: daemon.json runnerEnvHeal (machine/runnerHeal.ts): restart an idle runner whose live temp environment differs from what the daemon wrote, once per value; warn (default) only logs it, off looks at nothing; every OS. Unset carries daemon.json's. */
  runnerEnvHeal?: 'off' | 'warn' | 'enforce';
  /** w9597: daemon.json runnerListenerHeal (machine/runnerListenerHeal.ts): restart an idle dead or stalled CI runner listener, rate-limited 3/day; warn (default) only logs and reports health, off does neither; every OS. Unset carries daemon.json's. */
  runnerListenerHeal?: 'off' | 'warn' | 'enforce';
  /** w7344: daemon.json workerSsh (server/workerSsh.ts): refuse has this machine's worker sessions refused ssh, scp, sftp and ssh git remotes, and their git's ssh program refuses; off (default) is the way back; every OS. Unset carries daemon.json's. */
  workerSsh?: 'off' | 'refuse';
  /** w6378: daemon.json liveRunGuard: warn (the default) logs a WARNING when a sandbox trim, release or delete would hit a sandbox where a run of its worker still lives; off looks at nothing (the way back). Unset carries daemon.json's. */
  liveRunGuard?: 'off' | 'warn';
  /** w7343: daemon.json workerIsolation (server/workerIsolation.ts): off, configs, home, path, configs+path or home+path. */
  workerIsolation?: string;
  /** w6599: daemon.json readLog: warn (the default) logs what workers open outside the work folder, Windows only; off stops it (machine/readLog.ts). */
  readLog?: 'off' | 'warn';
  /** w6412: daemon.json editorGitPackages: how a sandbox editor gets a git package its Packages/manifest.json names that Library/PackageCache lacks (machine/gitPackages.ts). warn (the default) only names the missing packages in the start note, unity status and the Package Manager dialog notice; on also fetches each into a mirror under <root>/cache-medium/git-packages with the daemon's own git and credential, and gives a Windows Low-integrity editor the workers' Git on PATH and a url.insteadOf to that mirror, so its Package Manager fetches without a credential; off looks at nothing (the way back). Takes effect at the editor's next start. Unset carries daemon.json's. */
  editorGitPackages?: 'off' | 'warn' | 'on';
  /** w5616 (stage 3 of w5544): daemon.json slotFence: warn logs each change in the root folders the per-slot fence would close to every sandbox worker, whoever made it, refusing nothing; on is the enforcing fence (not built yet: the daemon runs it as warn); off (the default) stops the watch. macOS and Linux take effect, any OS writes it (docs/worker-fence.md "Per-slot fence"). */
  slotFence?: 'off' | 'warn' | 'on';
  /** w11505: daemon.json ownTemp: each worker writes temp files only in its own folder <root>/tmp/ffa-<id> (docs/worker-fence.md "Own temp folder only"). warn logs what on would refuse and the hourly temp audit counts it, refusing nothing; on refuses it: on Windows the temp root takes no new file or folder from a worker, on macOS its per-user /var/folders temp folder is closed, on every OS a shell write to another folder in the temp root is refused with the right folder named; off (the default) is the way back. It applies to workers started after it. */
  ownTemp?: 'off' | 'warn' | 'on';
  /** w11556: one project's rules, merged into daemon.json childRuleModes (shared/projectRules.ts); every OS. Unset: carried. */
  projectRules?: string;
  /** w11589, Windows: daemon.json sandboxRootLock: whether a worker may make files and folders right in <root>/sandboxes and its agent-work, beside the other workers' folders (machine/sandboxRootLock.ts). warn (the default) changes no label and the sandbox root audit counts what on would refuse; on labels those two folders so that only the daemon makes things in them, and puts the old label back if its own check fails; off is the way back and stops the audit. Left out: daemon.json as it is. */
  sandboxRootLock?: 'off' | 'warn' | 'on';
  /** w11592, Windows: daemon.json ffuSlotsLock: whether a worker may make files and folders right in <root>/ffu-sandboxes, beside the ffu slots (machine/ffuSlotsLock.ts). warn (the default) changes no label and the ffu slots audit counts what on would refuse; on (needs ffuSlotLease; warn without it) labels that folder so that only the daemon makes things in it, and puts the old label back if its own check fails; off is the way back and stops the audit. Left out: daemon.json as it is. */
  ffuSlotsLock?: 'off' | 'warn' | 'on';
  /** w5616 (stage 3 of w5544): daemon.json slotClaudeHome: warn makes each sandbox slot's own Claude Code home and has the tools publish fill it, moving no agent; on starts each sandbox agent in its slot's home once it is ready; off (the default) keeps every agent in the shared home. Every OS (docs/worker-fence.md "Per-slot Claude Code home"). */
  slotClaudeHome?: 'off' | 'warn' | 'on';
  /** w5616 (lothsahn's answer on r406: lease one ffu slot to an FFU worker when it starts, writable by that worker only): daemon.json `ffuSlotLease`, every OS. on: ffu-slot take and release run in the daemon for the caller's session (the daemon writes the slot table, lock and shared clone), and each slot builds with its own cargo home; start: as on, and the daemon also takes an ffu slot for an ffu request's worker as its agent starts (lease stage 3); off or unset: the worker's ffu-slot writes them itself, as before. Takes effect at the daemon's next start. */
  ffuSlotLease?: 'off' | 'on' | 'start';
  /** w8814/w9593: daemon.json `ffuCacheShare`, every OS. cargo (w9593): ffu slots share one cargo home (`<root>/cache/ffu-shared/cargo`) while keeping each slot's target warm on release and the existing sccache store. on (w8814): shared cargo home plus one sccache store (`<root>/cache/ffu-shared/sccache`, capped, no SCCACHE_BASEDIRS), and a released slot's target folder is deleted. Off or unset: as before. Takes effect at the daemon's next start. */
  ffuCacheShare?: 'off' | 'cargo' | 'on';
  /** w5768: daemon.json `rustBuildJobs`, every OS: 1 to 256 caps the parallel rustc and linker jobs of every worker the daemon starts (CARGO_BUILD_JOBS, FF_RUST_BUILD_JOBS); 0 deletes the key (the default: unset, cargo's own default); unset carries daemon.json's. Takes effect for each worker started after the update. */
  rustBuildJobs?: number;
  /** w8623: daemon.json `ffuTakeSweepMode` (w8544, ffu-slot take's stale-unit sweep), every OS: off, warn (the daemon's default) or on, which deletes. Takes effect at the daemon's next start. */
  ffuTakeSweep?: 'off' | 'warn' | 'on';
  /** w8623: daemon.json `ffuFirstSweepMode` (w8522, the cleanup first step's stale-unit sweep of the ffu slots), every OS: off, warn (the daemon's default) or on, which deletes. Takes effect at the daemon's next start. */
  ffuFirstSweep?: 'off' | 'warn' | 'on';
  /** w8623: daemon.json `deadSlotCacheMode` (w8594, the slot caches' removal of a dead slot cache), every OS: off, warn (the daemon's default) or on, which deletes. Takes effect at the daemon's next start. */
  deadSlotCache?: 'off' | 'warn' | 'on';
  /** w8726: daemon.json `ffuTakeAdmissionMode` (ffu-slot take's admission by projected disk need, every OS): off, warn or on; the default is on (w10363); warn only logs "would wait"; on makes a take wait (exit 4) when the disk cannot hold the slot's cold build. Takes effect at the daemon's next start. */
  ffuTakeAdmission?: 'off' | 'warn' | 'on';
  /** w8741: daemon.json `runnerTargetMode` (w6291, rule ffu-runner-target: an idle FFU CI runner's cargo target, its stale units then the 24 GB cap), every OS: off (the daemon's default), warn (lists what on would take, ffu-runner-sweep-warn.json counts misses) or on, which deletes. Takes effect at the daemon's next start. */
  runnerTargetCap?: 'off' | 'warn' | 'on';
  /** w11366: daemon.json `smallLeavingsMode` (w11175, server/smallLeavings.ts: lock files, replaced tool copies, old timed-run entries, homes of removed sandboxes, light-folder player slots), every OS: off, warn (the daemon's default) or on, which deletes. Takes effect at the daemon's next start. */
  smallLeavings?: 'off' | 'warn' | 'on';
  /** w11366: daemon.json `playerCacheMode` (w11176, server/playerCacheRule.ts: shared player cache entries by the rule ff-leftovers shares), every OS: off, warn (the daemon's default) or on, which deletes. Takes effect at the daemon's next start. */
  playerCache?: 'off' | 'warn' | 'on';
  /** w6913: daemon.json helperHeal: on (unset) is the heal, an unattended update that finds the machine off the installer's helper baseline (firewall rules, slot config, the portal's key) makes them again in one administrator prompt, asked again after a decline only when something new is missing; warn only reports, on every update and tools run; off says nothing. */
  helperHeal?: 'off' | 'warn' | 'on';
  /** w6949: daemon.json machineConfig: warn (unset) reports where daemon.json is off the machine config; enforce has every update take the file's chosen keys (docs/machine-config.md). */
  machineConfig?: MachineConfigMode;
  /** w7076: daemon.json machineConfigWriters: warn (unset) says who else can write the file; enforce has them hold it under machineConfig enforce, the update repairing first. */
  machineConfigWriters?: MachineConfigMode;
  /** w7745: daemon.json machineStandard: heal (unset) raises the machine to the switches lothsahn approved (shared/machineStandard.ts HEAL); warn only reports (the way back). */
  machineStandard?: MachineStandardMode;
  /** w7019, w7745: daemon.json runnerPlace (machine/runnerPlace.ts), every OS: move re-makes an idle ffu runner found outside <root>/ffu-runners there; warn (default) only says it; off neither. Its own flag so machineStandardKeep can remember a lowering. */
  runnerPlace?: 'warn' | 'move' | 'off';
  /** w5557, w7745: daemon.json workerIntegrityLockGameData, Windows only (accepted and written on every OS, read on Windows): keeps the owner's own Final Factory game-data folder Medium under the fence. Its own flag so machineStandardKeep can remember a lowering. */
  workerIntegrityLockGameData?: boolean;
  /** w5703, w7745: Windows only (accepted and written on every OS, read on Windows): daemon.json workerTranscriptLabels: on labels projects Medium so a Low worker cannot plant a file there; lothsahn's heal (2026-12-03) turns it on, off is the way back. Its own flag so machineStandardKeep can remember a lowering. */
  workerTranscriptLabels?: boolean;
  /** w6340: the sandbox editors' fence, every OS: written as daemon.json's `editorFence` (true enforces, false is off); unset carries daemon.json's (absent: Windows on, macOS warn, Linux off). Turning it on needs lothsahn's go. */
  editorFence?: boolean;
  /** w6340 (w5659): macOS only: written as daemon.json's `workerPrefFence`; true refuses fenced workers' and sandbox editors' preference writes (cfprefsd), false is the recovery; unset carries daemon.json's (absent: off). */
  workerPrefFence?: boolean;
  /** The Dev Drive (w900): "on" makes one if the install has none; unset keeps the one it has (an update never makes one on its own). */
  devDrive?: 'on' | 'off';
  devDriveMaxGB?: number;
  devDriveSkip?: string;
  /** Also move the existing sandboxes and the seed onto the drive (needs every sandbox free of workers and editors). */
  moveToDevDrive?: boolean;
}

/**
 * The daemon.json key that turns the worker write fence on, per platform (docs/worker-fence.md): Seatbelt on macOS, the
 * Landlock write lock on Linux, Low integrity on Windows. `writeLockExtra` is the lock's list of extra folders, not a switch:
 * it stays when the fence goes off. Exported for tests.
 */
export function workerFenceSetting(platform: NodeJS.Platform): { key: string; value: unknown } {
  if (platform === 'darwin') return { key: 'workerFence', value: 'seatbelt' };
  if (platform === 'linux') return { key: 'writeLock', value: true };
  if (platform === 'win32') return { key: 'workerIntegrity', value: 'low' };
  throw new Error(`worker_fence: no worker write fence on ${platform}`);
}

/** `--worker-fence on|off` (w5377): anything else is refused, never guessed at. Exported for tests. */
export function workerFenceFlag(v: string | undefined): 'on' | 'off' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'on' && v !== 'off') throw new Error(`--worker-fence is on or off, not "${v}"`);
  return v;
}

/** The line an update prints for what it set the worker fence to (w5377). Exported for tests. */
export function workerFenceLine(setting: 'on' | 'off', platform: NodeJS.Platform = process.platform): string {
  return setting === 'on' ? `worker fence: on (${workerFenceSetting(platform).key})` : 'worker fence: off';
}

/** daemon.json with the worker fence set on or off for this platform (w5377); undefined: the config as it is. Exported for tests. */
export function applyWorkerFence(config: Record<string, unknown>, setting: 'on' | 'off' | undefined, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (!setting) return config;
  const { key, value } = workerFenceSetting(platform);
  if (setting === 'on') return { ...config, [key]: value };
  const { [key]: _gone, ...rest } = config;
  return rest;
}

/** `--worker-caps off|warn|enforce` (w5554): anything else is refused, never guessed at. Exported for tests. */
export function workerCapsFlag(v: string | undefined): 'off' | 'warn' | 'enforce' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'enforce') throw new Error(`--worker-caps is off, warn or enforce, not "${v}"`);
  return v;
}

/** `--rust-build-jobs N` (w5768): a whole number from 1 to 256, or 0 to clear; anything else is refused, never guessed at. Exported for tests. */
export function rustBuildJobsFlag(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = /^\d{1,3}$/.test(v) ? Number(v) : NaN;
  if (!(n >= 0 && n <= RUST_BUILD_JOBS_MAX)) throw new Error(`--rust-build-jobs is a whole number from 1 to ${RUST_BUILD_JOBS_MAX}, or 0 to clear, not "${v}"`);
  return n;
}

/** daemon.json with the cap on parallel rustc and linker jobs set (w5768): n > 0 writes the key, 0 deletes it, undefined carries it. Exported for tests. */
export function applyRustBuildJobs(config: Record<string, unknown>, n: number | undefined): Record<string, unknown> {
  if (n === undefined) return config;
  const { rustBuildJobs: _was, ...rest } = config;
  return n > 0 ? { ...rest, rustBuildJobs: n } : rest;
}

/** daemon.json with the worker caps' mode set (w5554); undefined: the config as it is. The same key on every platform. Exported for tests. */
export function applyWorkerCaps(config: Record<string, unknown>, mode: 'off' | 'warn' | 'enforce' | undefined): Record<string, unknown> {
  return mode ? { ...config, workerCaps: mode } : config;
}

/** `--transcript-lock on|off` (w5702): anything else is refused, never guessed at. Exported for tests. */
export function transcriptLockFlag(v: string | undefined): 'on' | 'off' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'on' && v !== 'off') throw new Error(`--transcript-lock is on or off, not "${v}"`);
  return v;
}

/** daemon.json with the transcript lock set, "off" written as "off" like the caps' modes (w5702); Linux only: macOS' fence seals transcripts itself. Exported for tests. */
export function applyTranscriptLock(config: Record<string, unknown>, setting: 'on' | 'off' | undefined, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (!setting) return config;
  if (platform !== 'linux') throw new Error(`--transcript-lock: Linux only (the macOS fence already does this; docs/transcript-seal.md), not ${platform}`);
  return { ...config, transcriptLock: setting };
}

/** `--store-lock off|warn|on` (w5614): anything else is refused, never guessed at. Exported for tests. */
export function storeLockFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--store-lock is off, warn or on, not "${v}"`);
  return v;
}

/** daemon.json with the store lock set, "off" written as "off" like the caps' modes (w5614); every platform. Exported for tests. */
export function applyStoreLock(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, storeLock: setting } : config;
}

/** `--update-lock warn|enforce` (w7121): anything else is refused, never guessed at. Exported for tests. */
export function updateLockFlag(v: string | undefined): 'warn' | 'enforce' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'warn' && v !== 'enforce') throw new Error(`--update-lock is warn or enforce, not "${v}"`);
  return v;
}

/** daemon.json with the update lock's mode set (w7121); every platform. Exported for tests. */
export function applyUpdateLock(config: Record<string, unknown>, setting: 'warn' | 'enforce' | undefined): Record<string, unknown> {
  return setting ? { ...config, updateLock: setting } : config;
}

/** `--editor-tmpdir on|off` (w5833): anything else is refused, never guessed at. Exported for tests. */
export function editorTmpdirFlag(v: string | undefined): 'on' | 'off' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'on' && v !== 'off') throw new Error(`--editor-tmpdir is on or off, not "${v}"`);
  return v;
}

/** daemon.json with the editor temp folder set, "off" written as "off" (w5833); macOS and Linux only: Unity on Windows has no TMPDIR to move. Exported for tests. */
export function applyEditorTmpdir(config: Record<string, unknown>, setting: 'on' | 'off' | undefined, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (!setting) return config;
  if (platform === 'win32') throw new Error(`--editor-tmpdir: macOS and Linux only, not ${platform}`);
  return { ...config, editorTmpdir: setting };
}

/** `--path-fence on|warn|off` (w5863, w5899): anything else is refused, never guessed at. Exported for tests. */
export function pathFenceFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--path-fence is on, warn or off, not "${v}"`);
  return v;
}

/** daemon.json with the path fence's mode set, "warn" written as "warn" (w5863); macOS and Linux only: the shims folder is on their PATH. Exported for tests. */
export function applyPathFence(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (!setting) return config;
  if (platform === 'win32') throw new Error(`--path-fence: macOS and Linux only, not ${platform}`);
  return { ...config, pathFence: setting };
}

/** `--medium-agent-folders warn|on` (w5862, w5869): anything else is refused, never guessed at. Exported for tests. */
export function mediumAgentFoldersFlag(v: string | undefined): 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'warn' && v !== 'on') throw new Error(`--medium-agent-folders is warn or on, not "${v}"`);
  return v;
}

/** `--daemon-tmpdir on|off` (w6000): anything else is refused, never guessed at. Exported for tests. */
export function daemonTmpdirFlag(v: string | undefined): 'on' | 'off' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'on' && v !== 'off') throw new Error(`--daemon-tmpdir is on or off, not "${v}"`);
  return v;
}

/** `--tools-disk-lock warn|on` (w5959): anything else is refused, never guessed at. Exported for tests. */
export function toolsDiskLockFlag(v: string | undefined): 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'warn' && v !== 'on') throw new Error(`--tools-disk-lock is warn or on, not "${v}"`);
  return v;
}

/** daemon.json with toolsDiskLock set (w5959), Windows only: the Low label it acts on is Windows'. Exported for tests. */
export function applyToolsDiskLock(config: Record<string, unknown>, setting: 'warn' | 'on' | undefined, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (!setting) return config;
  if (platform !== 'win32') throw new Error(`--tools-disk-lock: Windows only, not ${platform}`);
  return { ...config, toolsDiskLock: setting };
}

/** `--win-ci-first off|warn|enforce` (w6110): anything else is refused, never guessed at. Exported for tests. */
export function winCiFirstFlag(v: string | undefined): 'off' | 'warn' | 'enforce' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'enforce') throw new Error(`--win-ci-first is off, warn or enforce, not "${v}"`);
  return v;
}

/** daemon.json with winCiFirst set (w6110), Windows only: the process priorities it sets are Windows'. Exported for tests. */
export function applyWinCiFirst(config: Record<string, unknown>, setting: 'off' | 'warn' | 'enforce' | undefined, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (!setting) return config;
  if (platform !== 'win32') throw new Error(`--win-ci-first: Windows only, not ${platform}`);
  return { ...config, winCiFirst: setting };
}

/** `--shared-lock off|warn|on` (w5615): anything else is refused, never guessed at. Exported for tests. */
export function sharedLockFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--shared-lock is off, warn or on, not "${v}"`);
  return v;
}

/** daemon.json with the shared-cache lock set, "off" written as "off" like the caps' modes (w5615); every platform. Exported for tests. */
export function applySharedLock(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, sharedLock: setting } : config;
}

/** `--host-restage warn|on` (w6305): anything else is refused, never guessed at. Exported for tests. */
export function hostRestageFlag(v: string | undefined): 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'warn' && v !== 'on') throw new Error(`--host-restage is warn or on, not "${v}"`);
  return v;
}

/** daemon.json with hostRestage set (w6305, w6287); every platform. Exported for tests. */
export function applyHostRestage(config: Record<string, unknown>, setting: 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, hostRestage: setting } : config;
}

/** `--long-runs off|warn|on` (w6367): anything else is refused, never guessed at. Exported for tests. */
export function longRunsFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--long-runs is off, warn or on, not "${v}"`);
  return v;
}

/** `--runner-env-heal off|warn|enforce` (w7013): anything else is refused, never guessed at. Exported for tests. */
export function runnerEnvHealFlag(v: string | undefined): 'off' | 'warn' | 'enforce' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'enforce') throw new Error(`--runner-env-heal is off, warn or enforce, not "${v}"`);
  return v;
}

/** daemon.json with runnerEnvHeal set (w7013); every platform. Exported for tests. */
export function applyRunnerEnvHeal(config: Record<string, unknown>, setting: 'off' | 'warn' | 'enforce' | undefined): Record<string, unknown> {
  return setting ? { ...config, runnerEnvHeal: setting } : config;
}

/** `--runner-listener-heal off|warn|enforce` (w9597): anything else is refused, never guessed at. Exported for tests. */
export function runnerListenerHealFlag(v: string | undefined): 'off' | 'warn' | 'enforce' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'enforce') throw new Error(`--runner-listener-heal is off, warn or enforce, not "${v}"`);
  return v;
}

/** daemon.json with runnerListenerHeal set (w9597); every platform. Exported for tests. */
export function applyRunnerListenerHeal(config: Record<string, unknown>, setting: 'off' | 'warn' | 'enforce' | undefined): Record<string, unknown> {
  return setting ? { ...config, runnerListenerHeal: setting } : config;
}

/** `--worker-ssh off|refuse` (w7344): anything else is refused, never guessed at. Exported for tests. */
export function workerSshFlag(v: string | undefined): 'off' | 'refuse' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'refuse') throw new Error(`--worker-ssh is off or refuse, not "${v}"`);
  return v;
}

/** daemon.json with workerSsh set (w7344); every platform. Exported for tests. */
export function applyWorkerSsh(config: Record<string, unknown>, setting: 'off' | 'refuse' | undefined): Record<string, unknown> {
  return setting ? { ...config, workerSsh: setting } : config;
}

/** daemon.json with longRuns set (w6367); every platform. Exported for tests. */
export function applyLongRuns(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, longRuns: setting } : config;
}

/** `--live-run-guard off|warn` (w6378): anything else is refused, never guessed at. Exported for tests. */
export function liveRunGuardFlag(v: string | undefined): 'off' | 'warn' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn') throw new Error(`--live-run-guard is off or warn, not "${v}"`);
  return v;
}

/** `--worker-isolation <value>` (w7343): one of ISOLATION_VALUES (server/workerIsolation.ts); anything else is refused. Exported for tests. */
export function workerIsolationFlag(v: string | undefined): IsolationValue | undefined {
  if (v === undefined) return undefined;
  if (!(ISOLATION_VALUES as readonly string[]).includes(v)) throw new Error(`--worker-isolation is one of ${ISOLATION_VALUES.join(', ')}, not "${v}"`);
  return v as IsolationValue;
}

/** `--read-log off|warn` (w6599): anything else is refused, never guessed at. Exported for tests. */
export function readLogFlag(v: string | undefined): 'off' | 'warn' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn') throw new Error(`--read-log is off or warn, not "${v}"`);
  return v;
}

/** `--editor-git-packages off|warn|on` (w6412): anything else is refused, never guessed at. Exported for tests. */
export function editorGitPackagesFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--editor-git-packages is off, warn or on, not "${v}"`);
  return v;
}
/** daemon.json with editorGitPackages set (w6412); every platform. Exported for tests. */
export function applyEditorGitPackages(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, editorGitPackages: setting } : config;
}
/** daemon.json with workerIsolation set (w7343); every platform. Exported for tests. */
export function applyWorkerIsolation(config: Record<string, unknown>, setting: string | undefined): Record<string, unknown> {
  return setting ? { ...config, workerIsolation: setting } : config;
}
/** daemon.json with liveRunGuard set (w6378); every platform. Exported for tests. */
export function applyLiveRunGuard(config: Record<string, unknown>, setting: 'off' | 'warn' | undefined): Record<string, unknown> {
  return setting ? { ...config, liveRunGuard: setting } : config;
}
/** daemon.json with readLog set (w6599); every platform. Exported for tests. */
export function applyReadLog(config: Record<string, unknown>, setting: 'off' | 'warn' | undefined): Record<string, unknown> {
  return setting ? { ...config, readLog: setting } : config;
}

/** `--slot-fence off|warn|on` (w5616): anything else is refused, never guessed at. Exported for tests. */
export function slotFenceFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--slot-fence is off, warn or on, not "${v}"`);
  return v;
}

/** `--project-rules <project>:fence=on+github=warn` (w11556): anything else is refused, never guessed at. Exported for tests. */
export function projectRulesFlag(v: string | undefined): string | undefined {
  if (v !== undefined && !parseProjectRules(v)) throw new Error(`--project-rules is ${PROJECT_RULES_FORM}, not "${v}"`);
  return v;
}

/** The projects connected to this computer, for the report; undefined when the list cannot be read. */
function connectedProjects(daemonDir: string): string[] | undefined {
  try {
    return readChildren(childrenFile(daemonDir)).map((r) => r.project);
  } catch {
    return undefined;
  }
}

/** `--own-temp off|warn|on` (w11505): anything else is refused, never guessed at. Exported for tests. */
export function ownTempFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--own-temp is off, warn or on, not "${v}"`);
  return v;
}

/** `--slot-claude-home off|warn|on` (w5616): anything else is refused, never guessed at. Exported for tests. */
export function slotClaudeHomeFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--slot-claude-home is off, warn or on, not "${v}"`);
  return v;
}

/** `--ffu-slot-lease off|on|start` (w5616; start: lease stage 3): anything else is refused, never guessed at. Exported for tests. */
export function ffuSlotLeaseFlag(v: string | undefined): 'off' | 'on' | 'start' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'on' && v !== 'start') throw new Error(`--ffu-slot-lease is off, on or start, not "${v}"`);
  return v;
}

/** `--ffu-cache-share off|cargo|on` (w8814/w9593): anything else is refused, never guessed at. Exported for tests. */
export function ffuCacheShareFlag(v: string | undefined): 'off' | 'cargo' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'cargo' && v !== 'on') throw new Error(`--ffu-cache-share is off, cargo or on, not "${v}"`);
  return v;
}

/** `--ffu-take-sweep off|warn|on`, `--ffu-first-sweep`, `--dead-slot-cache` (w8623), `--ffu-take-admission` (w8726), `--runner-target-cap` (w8741), `--small-leavings` and `--player-cache` (w11366): anything else is refused, never guessed at. Exported for tests. */
export function sweepModeFlag(flag: 'ffu-take-sweep' | 'ffu-first-sweep' | 'dead-slot-cache' | 'ffu-take-admission' | 'runner-target-cap' | 'small-leavings' | 'player-cache', v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--${flag} is off, warn or on, not "${v}"`);
  return v;
}

/** `--helper-heal off|warn|on` (w6913): anything else is refused, never guessed at. Exported for tests. */
export function helperHealFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--helper-heal is off, warn or on, not "${v}"`);
  return v;
}

/** `--machine-standard warn|heal` (w7745): anything else is refused, never guessed at. Exported for tests. */
export function machineStandardFlag(v: string | undefined): MachineStandardMode | undefined {
  if (v === undefined) return undefined;
  if (v !== 'warn' && v !== 'heal') throw new Error(`--machine-standard is warn or heal, not "${v}"`);
  return v;
}

/** `--runner-place warn|move|off` (w7019): anything else is refused, never guessed at. Exported for tests. */
export function runnerPlaceFlag(v: string | undefined): 'warn' | 'move' | 'off' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'warn' && v !== 'move' && v !== 'off') throw new Error(`--runner-place is warn, move or off, not "${v}"`);
  return v;
}

/** daemon.json with runnerPlace set; every platform. Exported for tests. */
export function applyRunnerPlace(config: Record<string, unknown>, setting: 'warn' | 'move' | 'off' | undefined): Record<string, unknown> {
  return setting ? { ...config, runnerPlace: setting } : config;
}

/** `--integrity-lock-game-data on|off` (w5557): on is true, off is false in daemon.json; anything else is refused. Exported for tests. */
export function integrityLockGameDataFlag(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (v !== 'on' && v !== 'off') throw new Error(`--integrity-lock-game-data is on or off, not "${v}"`);
  return v === 'on';
}

/** daemon.json with workerIntegrityLockGameData set (false is written too, the way back); written on every platform, read on Windows. Exported for tests. */
export function applyWorkerIntegrityLockGameData(config: Record<string, unknown>, setting: boolean | undefined): Record<string, unknown> {
  return setting === undefined ? config : { ...config, workerIntegrityLockGameData: setting };
}

/** `--transcript-labels on|off` (w5703, w7745): on is true, off is false in daemon.json; anything else is refused. Exported for tests. */
export function transcriptLabelsFlag(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (v !== 'on' && v !== 'off') throw new Error(`--transcript-labels is on or off, not "${v}"`);
  return v === 'on';
}

/** daemon.json with workerTranscriptLabels set (false is written too, the way back); written on every platform, read on Windows. Exported for tests. */
export function applyWorkerTranscriptLabels(config: Record<string, unknown>, setting: boolean | undefined): Record<string, unknown> {
  return setting === undefined ? config : { ...config, workerTranscriptLabels: setting };
}

/** `--editor-fence true|false` (w6340): daemon.json's `editorFence` boolean; anything else is refused, never guessed at. Exported for tests. */
export function editorFenceFlag(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (v !== 'true' && v !== 'false') throw new Error(`--editor-fence is true or false, not "${v}"`);
  return v === 'true';
}

/** daemon.json with editorFence set (false is written too: it turns the fence off, where unset is the OS's default); every platform. Exported for tests. */
export function applyEditorFence(config: Record<string, unknown>, setting: boolean | undefined): Record<string, unknown> {
  return setting === undefined ? config : { ...config, editorFence: setting };
}

/** `--worker-pref-fence true|false` (w6340): daemon.json's `workerPrefFence` boolean; anything else is refused, never guessed at. Exported for tests. */
export function workerPrefFenceFlag(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (v !== 'true' && v !== 'false') throw new Error(`--worker-pref-fence is true or false, not "${v}"`);
  return v === 'true';
}

/** daemon.json with workerPrefFence set (false is written too, the recovery); macOS only: cfprefsd is macOS'. Exported for tests. */
export function applyWorkerPrefFence(config: Record<string, unknown>, setting: boolean | undefined, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (setting === undefined) return config;
  if (platform !== 'darwin') throw new Error(`--worker-pref-fence: macOS only, not ${platform}`);
  return { ...config, workerPrefFence: setting };
}

/** The switches this run's own flags set among the ones the heal raises: left to the flags (an update's flag wins). */
export function healExplicit(f: object): string[] {
  return Object.keys(HEAL).filter((k) => healFlag(f, k) !== undefined);
}

/** What an install or update says about the heal (w7745). Exported for tests. */
export function healLines(h: HealResult, turnedConfigOn: boolean): string[] {
  const out: string[] = [];
  if (turnedConfigOn) out.push('Machine standard (w7745, heal): turns the machine config to enforce (lothsahn\'s go, 2026-12-02).');
  if (h.raised.length) out.push(`Machine standard (w7745, heal): raised ${h.raised.length} switch(es) to the standard lothsahn approved (2026-12-02):`, ...h.raised.map((x) => `  ${x}`));
  if (h.kept.length) out.push(`Machine standard (w7745, heal): left below the standard by an earlier flag (machineStandardKeep): ${h.kept.join(', ')}; that switch's own flag at its standard value gives it back to the heal.`);
  if (h.waiting.length) out.push(`Machine standard (w7745, heal): waits for slot repos before it turns on ${h.waiting.join(', ')}; with slot_repos all, idle worktrees become slot repos within minutes, and a later update turns them on.`);
  return out;
}

/** `--machine-config warn|enforce` (w6949): anything else is refused, never guessed at. Exported for tests. */
export function machineConfigFlag(v: string | undefined): MachineConfigMode | undefined {
  if (v === undefined) return undefined;
  if (v !== 'warn' && v !== 'enforce') throw new Error(`--machine-config is warn or enforce, not "${v}"`);
  return v;
}

/** `--machine-config-writers warn|enforce` (w7076): anything else is refused, never guessed at. Exported for tests. */
export function machineConfigWritersFlag(v: string | undefined): MachineConfigMode | undefined {
  if (v === undefined) return undefined;
  if (v !== 'warn' && v !== 'enforce') throw new Error(`--machine-config-writers is warn or enforce, not "${v}"`);
  return v;
}

/** daemon.json with helperHeal set (w6913); every platform writes it, Windows reads it. Exported for tests. */
export function applyHelperHeal(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, helperHeal: setting } : config;
}

/** daemon.json with slotFence set (w5616); every platform. Exported for tests. */
export function applySlotFence(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, slotFence: setting } : config;
}

/** daemon.json with ownTemp set (w11505); every platform. Exported for tests. */
export function applyOwnTemp(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, ownTemp: setting } : config;
}

/** `--sandbox-root-lock off|warn|on` (w11589): anything else is refused, never guessed at. Exported for tests. */
export function sandboxRootLockFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--sandbox-root-lock is off, warn or on, not "${v}"`);
  return v;
}

/** `--ffu-slots-lock off|warn|on` (w11592): anything else is refused, never guessed at. Exported for tests. */
export function ffuSlotsLockFlag(v: string | undefined): 'off' | 'warn' | 'on' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'on') throw new Error(`--ffu-slots-lock is off, warn or on, not "${v}"`);
  return v;
}

/** daemon.json with sandboxRootLock set (w11589); every platform. Exported for tests. */
export function applySandboxRootLock(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, sandboxRootLock: setting } : config;
}

/** daemon.json with ffuSlotsLock set (w11592); every platform. Exported for tests. */
export function applyFfuSlotsLock(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, ffuSlotsLock: setting } : config;
}

/** daemon.json with slotClaudeHome set (w5616); every platform. Exported for tests. */
export function applySlotClaudeHome(config: Record<string, unknown>, setting: 'off' | 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, slotClaudeHome: setting } : config;
}

/**
 * daemon.json with the delete rules' switches set (w8623: ffuTakeSweepMode, ffuFirstSweepMode, deadSlotCacheMode; w8726: ffuTakeAdmissionMode; w8741: runnerTargetMode; w11366: smallLeavingsMode, playerCacheMode), every
 * platform; one named stays as daemon.json has it otherwise. Exported for tests.
 */
export function applySweepModes(config: Record<string, unknown>, f: Pick<UpdateFlags, 'ffuTakeSweep' | 'ffuFirstSweep' | 'deadSlotCache' | 'ffuTakeAdmission' | 'runnerTargetCap' | 'smallLeavings' | 'playerCache'>): Record<string, unknown> {
  return {
    ...config,
    ...(f.ffuTakeSweep ? { ffuTakeSweepMode: f.ffuTakeSweep } : {}),
    ...(f.ffuFirstSweep ? { ffuFirstSweepMode: f.ffuFirstSweep } : {}),
    ...(f.deadSlotCache ? { deadSlotCacheMode: f.deadSlotCache } : {}),
    ...(f.ffuTakeAdmission ? { ffuTakeAdmissionMode: f.ffuTakeAdmission } : {}),
    ...(f.runnerTargetCap ? { runnerTargetMode: f.runnerTargetCap } : {}),
    ...(f.smallLeavings ? { smallLeavingsMode: f.smallLeavings } : {}),
    ...(f.playerCache ? { playerCacheMode: f.playerCache } : {}),
  };
}

/** daemon.json with ffuSlotLease set (w5616); every platform. Exported for tests. */
export function applyFfuSlotLease(config: Record<string, unknown>, setting: 'off' | 'on' | 'start' | undefined): Record<string, unknown> {
  return setting ? { ...config, ffuSlotLease: setting } : config;
}

/** daemon.json with ffuCacheShare set (w8814/w9593); every platform. Exported for tests. */
export function applyFfuCacheShare(config: Record<string, unknown>, setting: 'off' | 'cargo' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, ffuCacheShare: setting } : config;
}

/** `--runner-priority off|warn|enforce` (w6163): anything else is refused, never guessed at. Exported for tests. */
export function runnerPriorityFlag(v: string | undefined): 'off' | 'warn' | 'enforce' | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'warn' && v !== 'enforce') throw new Error(`--runner-priority is off, warn or enforce, not "${v}"`);
  return v;
}

/** daemon.json with runnerPriority set (w6163), Windows only: the process and task priorities it sets are Windows'. Exported for tests. */
export function applyRunnerPriority(config: Record<string, unknown>, setting: 'off' | 'warn' | 'enforce' | undefined, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (!setting) return config;
  if (platform !== 'win32') throw new Error(`--runner-priority: Windows only, not ${platform}`);
  return { ...config, runnerPriority: setting };
}

/** daemon.json with the daemon's own temp folder set, "off" written as "off" (w6000); every platform. Exported for tests. */
export function applyDaemonTmpdirSetting(config: Record<string, unknown>, setting: 'on' | 'off' | undefined): Record<string, unknown> {
  return setting ? { ...config, daemonTmpdir: setting } : config;
}

/** daemon.json with Medium agents' folder mode set (w5862, w5869); every platform. Exported for tests. */
export function applyMediumAgentFolders(config: Record<string, unknown>, setting: 'warn' | 'on' | undefined): Record<string, unknown> {
  return setting ? { ...config, mediumAgentFolders: setting } : config;
}

/**
 * Whether a root is a test install (install --no-cleanup, w1596): daemon.json's `leftovers: false`, as daemonJson writes it
 * for --no-cleanup, on a root whose root.json does not rule it out (w7042: `testInstall: false`, a root installed as an
 * ordinary one, whose `leftovers: false` came from the machine config file). The marker only rules out: dropping
 * `leftovers` from a test root's daemon.json still makes it an ordinary one (update-e2e step 7). Exported for tests.
 */
export function isTestInstall(m: Pick<Manifest, 'testInstall'> | undefined, config: { leftovers?: unknown }): boolean {
  return m?.testInstall !== false && config.leftovers === false;
}

/**
 * The install options an update runs with (w613): the root's own root.json and daemon.json, every setting carried
 * (beast's agent total, protected paths, the Library seed, the editors' priority, the disk guard, cleanup, the Unity
 * paths), the limits from the flags only when given, and the machine's own credential. Exported for tests.
 */
export function planUpdate(root: string, m: Manifest, config: Record<string, unknown>, token: string, f: UpdateFlags & { absoluteWorktrees?: boolean }, platform: NodeJS.Platform = process.platform): InstallOptions {
  const pool = (config.sandboxes && typeof config.sandboxes === 'object' ? config.sandboxes : {}) as Record<string, unknown>;
  const pick = (flag: number | undefined, key: string, fallback: number) => (flag !== undefined ? flag : typeof pool[key] === 'number' ? (pool[key] as number) : fallback);
  const maxSandboxes = pick(f.maxSandboxes, 'maxSandboxes', m.slots || 3);
  const maxAgentsPerSandbox = pick(f.maxAgentsPerSandbox, 'maxAgentsPerSandbox', 2);
  const maxUnity = pick(f.maxUnity, 'maxUnity', 2);
  const anchor = anchorOf(m);
  const healOn = helperHealSetting(f.helperHeal ?? config.helperHeal) === 'on';
  const testInstall = isTestInstall(m, config);
  return {
    root,
    ...(anchor ? { anchor } : {}),
    portalUrl: String(config.portalUrl || m.portalUrl).replace(/\/+$/, ''),
    token,
    maxSandboxes,
    maxAgentsPerSandbox,
    maxUnity,
    repoUrl: m.repoUrl || DEFAULT_REPO,
    service: m.service,
    // w6913 (lothsahn: "updating the worker should be as simple as running that installer"): an update takes every step
    // an install takes, the firewall rules and the portal's key (where an sshd runs) included, whatever root.json
    // remembers; a machine that joined without them gets them here (the heal, one prompt). An explicit --no-firewall or
    // --no-ssh still wins, and a test install (isTestInstall, w7042) keeps only what it made. helper_heal warn or
    // off (this update's flag, else daemon.json) is the way back: an update then keeps to what root.json remembers, as
    // before w6913, so a machine on warn (BEAST under Ben's hold) gains nothing new from any update, elevated or not.
    firewall: f.firewall ?? ((!testInstall && healOn) || m.outside.some((x) => x.kind === 'firewall-group')),
    defender: f.defender ?? ((!testInstall && healOn) || !!m.devDriveDefender || m.outside.some((x) => x.kind === 'defender-devdrive')),
    // w6919: a key whose fetch failed (root.json portalKeyPending) is still wanted, so this update tries it again.
    ssh: f.ssh ?? ((!testInstall && healOn) || m.outside.some((x) => x.kind === 'authorized-key') || !!m.portalKeyPending),
    ...(m.firewallSuffix ? { firewallSuffix: m.firewallSuffix } : {}),
    ...(f.gamePorts ? { gamePorts: true } : {}),
    ...(m.instance ? { instance: m.instance } : {}),
    ...(m.noUnity ? { noUnity: true } : {}),
    ...(typeof config.unitySlotsDir === 'string' ? { unitySlotsDir: config.unitySlotsDir } : {}),
    ...(f.absoluteWorktrees ? { absoluteWorktrees: true } : {}),
    ...(f.owner ? { owner: f.owner } : {}),
    ...(f.voiceWhisper !== undefined ? { voiceWhisper: f.voiceWhisper } : {}),
    ...(f.devDrive ? { devDrive: f.devDrive } : {}),
    ...(f.devDriveMaxGB !== undefined ? { devDriveMaxGB: f.devDriveMaxGB } : {}),
    ...(f.devDriveSkip ? { devDriveSkip: f.devDriveSkip } : {}),
    ...(f.moveToDevDrive ? { moveToDevDrive: true, devDrive: 'on' as const } : {}),
    carry: { ...applyProjectRules(applyRustBuildJobs(applySweepModes(applyWorkerPrefFence(applyEditorFence(applyFfuCacheShare(applyFfuSlotLease(applyWorkerTranscriptLabels(applyWorkerIntegrityLockGameData(applyRunnerPlace(applyWorkerSsh(applyWorkerIsolation(applyRunnerListenerHeal(applyRunnerEnvHeal(applyHelperHeal(applySlotClaudeHome(applyFfuSlotsLock(applySandboxRootLock(applyOwnTemp(applySlotFence(applyReadLog(applyEditorGitPackages(applyLiveRunGuard(applyLongRuns(applyHostRestage(applySharedLock(applyRunnerPriority(applyWinCiFirst(applyToolsDiskLock(applyDaemonTmpdirSetting(applyMediumAgentFolders(applyPathFence(applyEditorTmpdir(applyUpdateLock(applyStoreLock(applyTranscriptLock(applyWorkerCaps(applyWorkerFence(config, f.workerFence, platform), f.workerCaps), f.transcriptLock, platform), f.storeLock), f.updateLock), f.editorTmpdir, platform), f.pathFence, platform), f.mediumAgentFolders), f.daemonTmpdir), f.toolsDiskLock, platform), f.winCiFirst, platform), f.runnerPriority, platform), f.sharedLock), f.hostRestage), f.longRuns), f.liveRunGuard), f.editorGitPackages), f.readLog), f.slotFence), f.ownTemp), f.sandboxRootLock), f.ffuSlotsLock), f.slotClaudeHome), f.helperHeal), f.runnerEnvHeal), f.runnerListenerHeal), f.workerIsolation), f.workerSsh), f.runnerPlace), f.workerIntegrityLockGameData), f.workerTranscriptLabels), f.ffuSlotLease), f.ffuCacheShare), f.editorFence), f.workerPrefFence, platform), f), f.rustBuildJobs), f.projectRules), sandboxes: { ...pool, maxSandboxes, maxAgentsPerSandbox, maxUnity } },
    // A test install stays one through its updates (w1596), by root.json's marker (w7042): a `leftovers: false` the machine
    // config file put in daemon.json is that machine's choice, carried as it is, and turns no clean-up off.
    ...(testInstall ? { noCleanup: true } : {}),
    update: true,
  };
}

/** Every setting as a dotted path and its value (JSON), for the diff an update prints. */
function flatten(v: unknown, at = '', out: Record<string, string> = {}): Record<string, string> {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) flatten(x, at ? `${at}.${k}` : k, out);
  } else if (at) out[at] = JSON.stringify(v);
  return out;
}

/** What an update changed in daemon.json, one line a setting (never a token: daemon.json holds only its file's path). Exported for tests. */
export function settingsDiff(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const a = flatten(before);
  const b = flatten(after);
  const lines: string[] = [];
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if (/token/i.test(k) && !/file/i.test(k)) continue;
    if (a[k] === b[k]) continue;
    lines.push(a[k] === undefined ? `+ ${k}: ${b[k]}` : b[k] === undefined ? `- ${k}: ${a[k]}` : `~ ${k}: ${a[k]} -> ${b[k]}`);
  }
  return lines;
}

/** The PATH a LaunchAgent plist gives the daemon, or undefined. Exported for tests. */
export function plistPathOf(text: string): string | undefined {
  const m = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
  return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : undefined;
}

/** The plist with its PATH replaced. */
export function withPlistPath(text: string, value: string): string {
  const x = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return text.replace(/(<key>PATH<\/key>\s*<string>)[^<]*(<\/string>)/, (_m, a: string, b: string) => `${a}${x}${b}`);
}

/** The old PATH's folders in their order, then the new one's that it lacks. Exported for tests. */
export function mergePath(old: string, now: string): string {
  const a = old.split(':').filter(Boolean);
  return [...a, ...now.split(':').filter((d) => d && !a.includes(d))].join(':');
}

/** The daemon code a root runs (its app's machine/VERSION), or undefined. */
function daemonVersionIn(l: Layout): string | undefined {
  try {
    return fs.readFileSync(path.join(l.daemon, 'app', 'machine', 'VERSION'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** ff-factory, public: fetched with no credential helper and no prompt, so no keychain or credential manager is asked. */
const FF_FACTORY = 'https://github.com/Final-Factory/ff-factory.git';
const anonymousGit = ['-c', 'credential.helper=', '-c', 'core.askPass=', '-c', 'credential.interactive=never', '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=30'];
const anonymousEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' });

/**
 * A project's portal behind the hub (w8913): `<hub>/p/<project>`, the address its daemons dial once its instance is a
 * cell. `/p/<project>/machine/*` reaches the cell; `/p/<project>/api/*` needs a person's login at the hub, so a daemon's
 * update reads the commit from the hub's own `/api/health`: the cells run the hub's release (docs/multi-project.md §10).
 */
export const CELL_URL = /^(https?:\/\/[^/\s]+)\/p\/[a-z0-9][a-z0-9-]{1,31}$/;

/** The commit the portal runs (GET /api/health), or undefined. A project behind the hub answers with the hub's. Exported for tests. */
export async function portalSha(portalUrl: string, fetcher: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const r = await fetcher(`${CELL_URL.exec(portalUrl)?.[1] ?? portalUrl}/api/health`, { signal: AbortSignal.timeout(15_000) });
    const j = r.ok ? ((await r.json()) as { sha?: string; commit?: string }) : undefined;
    // w5516: the full commit when the portal says it (a portal from w5516 on), else its short sha.
    if (j?.commit && /^[0-9a-f]{40}$/i.test(j.commit)) return j.commit;
    const sha = j?.sha;
    return sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The daemon code for an update, in the root's installer checkout (<root>/daemon/src): `--source`, a local checkout, as
 * it is; else ff-factory's public repo, fetched anonymously (no keychain, no credential manager, no prompt), at the
 * portal's own commit by default, so the daemon is never newer or older than its portal. Returns the checkout and its commit.
 * w11573: refused while a full-profile project is connected here and the code is from before two portals could share a computer.
 * Exported for tests.
 */
export async function updateSource(l: Layout, f: UpdateFlags, portalUrl: string): Promise<{ from: string; commit: string }> {
  if (f.source) {
    if (!fs.existsSync(path.join(f.source, 'machine', 'daemon.ts'))) throw new Error(`--source ${f.source} is not an ff-factory checkout (no machine/daemon.ts)`);
    const old = await handoverProblem(l.daemon, `--source ${f.source}`, (file) => fs.existsSync(path.join(f.source!, file)));
    if (old) throw new Error(old);
    return { from: f.source, commit: (await must('git rev-parse', 'git', ['-C', f.source, 'rev-parse', 'HEAD'])).trim() };
  }
  let want = f.ref ?? 'portal';
  if (want === 'portal') {
    const sha = await portalSha(portalUrl);
    if (!sha) throw new Error(`the portal at ${portalUrl} does not say which commit it runs (GET /api/health names it to the tailnet and to signed-in people only): pass --ref main (or a commit), or --source <checkout>`);
    want = sha;
  }
  if (!fs.existsSync(path.join(l.src, '.git'))) {
    fs.mkdirSync(l.src, { recursive: true });
    await must('git init (the installer checkout)', 'git', ['init', '--quiet', l.src]);
  }
  const env = anonymousEnv();
  const fetched = await exec('git', [...anonymousGit, '-C', l.src, 'fetch', '--quiet', '--no-tags', FF_FACTORY, '+refs/heads/main:refs/remotes/github/main', ...(/^[0-9a-f]{40}$/i.test(want) || /^[0-9a-f]{7,39}$/i.test(want) ? [] : [`+refs/heads/${want}:refs/remotes/github/${want}`])], { env, timeoutMs: 10 * 60_000 });
  if (fetched.code !== 0) throw new Error(`could not fetch ff-factory anonymously from ${FF_FACTORY} (${(fetched.stderr || fetched.stdout).trim().split('\n').pop()}): check this computer's network, or pass --source <a local ff-factory checkout>`);
  const name = /^[0-9a-f]{7,40}$/i.test(want) ? want : `refs/remotes/github/${want}`;
  const r = await exec('git', ['-C', l.src, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`]);
  const commit = r.stdout.trim();
  if (r.code !== 0 || !commit) throw new Error(`${f.ref ?? `the portal's commit ${want}`} is not on ff-factory's main (fetched from ${FF_FACTORY}): pass --ref main or --source <checkout>`);
  // w5516: a commit id names code only when it is on ff-factory's main as GitHub has it (the portal deploys nothing else,
  // deploy/vm/guest/fff-update `prepare --on-branch`); one the checkout holds from an earlier bundle but main does not is refused.
  if (name === want) {
    const onMain = await exec('git', ['-C', l.src, 'merge-base', '--is-ancestor', commit, 'refs/remotes/github/main']);
    if (onMain.code !== 0) throw new Error(`ff-factory ${commit.slice(0, 12)} is not on ff-factory's main (fetched from ${FF_FACTORY}): refusing to install it, nothing was changed`);
  }
  const old = await handoverProblem(l.daemon, `ff-factory ${commit.slice(0, 12)}`, async (file) => (await must('git ls-tree', 'git', ['-C', l.src, 'ls-tree', '--name-only', commit, '--', file])).trim() !== '');
  if (old) throw new Error(old);
  await must('checking out the daemon code', 'git', ['-C', l.src, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--force', '--detach', commit]);
  return { from: l.src, commit };
}

/** Windows: the user the daemon's task runs as (its principal), as icacls takes it (a SID as *S-1-...), or undefined. */
/**
 * w7080: the SID of an --owner account (`*S-1-…`, a bare SID, or an account name translated on Windows), so the machine
 * config's owner check trusts the file the run gives that account (w7002 re-review P1-A); [] when there is none or it
 * does not translate (the check then names that owner, which is what it did before). Exported for tests.
 */
export async function ownerSids(owner: string | undefined, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  if (!owner) return [];
  const bare = owner.replace(/^\*/, '');
  if (/^S-1-[\d-]+$/.test(bare)) return [bare];
  if (platform !== 'win32') return [];
  const out = (await ps('reading the owner\'s SID', `(New-Object System.Security.Principal.NTAccount(${win.psq(owner)})).Translate([System.Security.Principal.SecurityIdentifier]).Value`).catch(() => '')).trim();
  return /^S-1-[\d-]+$/.test(out) ? [out] : [];
}

/**
 * w7080: the SIDs the machine config's owner check trusts besides Administrators and SYSTEM: the task's user an elevated
 * update gives its files to, else the --owner account's (ownerSids). Exported for tests.
 */
export async function machineConfigTrustedSids(taskSid: string | undefined, owner: string | undefined, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  return taskSid ? [taskSid] : ownerSids(owner, platform);
}

async function taskUser(service: string): Promise<{ owner: string; sid?: string } | undefined> {
  const out = (await ps('reading the daemon task\'s user', `$t = Get-ScheduledTask -TaskName ${win.psq(win.taskName({ task: service }))} -ErrorAction SilentlyContinue\nif ($t) { [string]$t.Principal.UserId }\n`).catch(() => '')).trim();
  if (!out) return undefined;
  return /^S-1-[\d-]+$/.test(out) ? { owner: `*${out}`, sid: out } : { owner: out };
}

/** The portal's view of the daemon now: online, and the code it runs (a portal from before w613 does not say). */
async function portalView(portalUrl: string, token: string) {
  return (await portalLook(portalUrl, token)).view;
}

/** portalView, and why a cell refuses this daemon outright (w8913: whoami's `cell`), which no wait gets past. */
async function portalLook(portalUrl: string, token: string): Promise<{ view?: WhoAmI; refused?: string }> {
  const w = await whoami(portalUrl, token);
  return w.ok ? { view: w.me } : w.cell ? { refused: w.error } : {};
}

/**
 * The folders the tools live in on this platform, which a non-interactive ssh session's PATH may lack (w629: m5's
 * `ssh benryding@m5` PATH had no /opt/homebrew/bin, so git-lfs 3.7.1 there was "missing"). A Mac's Homebrew and
 * /usr/local go first, as a person's shell has them (brew shellenv prepends); Windows' Git for Windows and Node.js
 * folders go last. Only folders that exist and are not on PATH yet are added. For the installer's own process only:
 * the daemon's PATH (a Mac's LaunchAgent plist, from the user's login shell) is not this. Exported for tests.
 */
export function withStandardPaths(current: string, platform: NodeJS.Platform = process.platform, exists: (d: string) => boolean = (d) => fs.existsSync(d), env: NodeJS.ProcessEnv = process.env): string {
  const sep = platform === 'win32' ? ';' : ':';
  const have = current.split(sep).filter(Boolean);
  const key = (d: string) => (platform === 'win32' ? d.replace(/[\\/]+$/, '').toLowerCase() : d.replace(/\/+$/, ''));
  const known = new Set(have.map(key));
  const missing = (dirs: string[]) => dirs.filter((d) => d && !known.has(key(d)) && exists(d));
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const local = env.LOCALAPPDATA ? [`${env.LOCALAPPDATA}\\Programs\\Git\\cmd`, `${env.LOCALAPPDATA}\\Programs\\Git\\mingw64\\bin`] : [];
    // Claude Code too: its native install (~\.local\bin) and npm's global shims (%APPDATA%\npm).
    const claude = [...(env.USERPROFILE ? [`${env.USERPROFILE}\\.local\\bin`] : []), ...(env.APPDATA ? [`${env.APPDATA}\\npm`] : [])];
    const add = missing([`${pf}\\Git\\cmd`, `${pf}\\Git\\mingw64\\bin`, `${pf}\\Git LFS`, `${pf}\\nodejs`, ...local, ...claude]);
    return [...have, ...add].join(sep);
  }
  // Linux: node from nodejs.org unpacked in ~/.local/node (Ubuntu's own nodejs runs no TypeScript) and snaps' folder.
  const add = missing(platform === 'linux' ? ['/usr/local/bin', ...(env.HOME ? [`${env.HOME}/.local/node/bin`] : []), '/snap/bin'] : ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin']);
  // Claude Code's native install, after what is there.
  const after = missing(env.HOME ? [`${env.HOME}/.local/bin`] : []).filter((d) => !add.includes(d));
  return [...add, ...have, ...after].join(sep);
}

/** Whether `a` and `b` name the same commit (one may be short). */
export const sameCommit = (a: string | undefined, b: string | undefined) => !!a && !!b && a.length >= 7 && b.length >= 7 && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));

/**
 * Whether an update succeeded (w629): only when the portal sees the daemon online, running the commit the update
 * installed, and not outdated. Anything else is a failure that says what the daemon runs. Exported for tests.
 */
export function updateVerdict(target: string, installed: string | undefined, view: Pick<WhoAmI, 'online' | 'daemon' | 'outdated'> | undefined, machine: string, refused?: string): { ok: boolean; line: string } {
  const t = target.slice(0, 12);
  if (!sameCommit(installed, target)) return { ok: false, line: `FAILED: the daemon's code on disk is ${installed ?? 'unknown'}, not ${t}: the new code was not installed` };
  if (!view && refused) return { ok: false, line: `FAILED: nothing confirms ${machine} runs ${t}: ${refused}` };
  if (!view) return { ok: false, line: `FAILED: the portal did not answer, so nothing confirms ${machine} runs ${t}` };
  if (!view.online) return { ok: false, line: `FAILED: the portal does not see ${machine} online` };
  if (!view.daemon) return { ok: false, line: `FAILED: the portal does not say which commit ${machine}'s daemon runs (a portal from w613 on does), so nothing confirms it runs ${t}` };
  if (!sameCommit(view.daemon, target)) return { ok: false, line: `FAILED: ${machine}'s daemon still runs ${view.daemon}, not ${t}` };
  if (view.outdated) return { ok: false, line: `FAILED: ${machine} runs ${t}, but the portal says it is OUTDATED: ${view.outdated}` };
  return { ok: true, line: `The portal sees ${machine} online running ${view.daemon}, the commit installed, not outdated` };
}

/**
 * `worker.ts update --root <root>` (w613): update this machine's install in place, as safe to re-run as the install.
 * Everything comes from what is there: root.json, daemon.json (every setting carried unless a flag changes it), the
 * machine's own credential (secrets/machine-token: nothing is issued, asked for or printed), the LaunchAgent's PATH, the
 * task's user. It fetches no game repo, takes ff-factory anonymously, restarts the daemon and checks the portal sees the
 * new code online. Prints the commit and settings before and after. Returns whether the portal sees it.
 */
/**
 * `worker.ts reinstall` (w1070, lothsahn: "Instead of doing a move, can we just do a fresh reinstall on LothDesktop instead?"):
 * make this machine's install again with its whole root on a new Dev Drive. Every setting and the credential come from the
 * install there, as for an update; --dev-drive-max-gb sizes the new drive. Asks nothing (an ssh session has no console).
 */
export async function reinstall(root: string, f: UpdateFlags): Promise<boolean> {
  // w7121: the daemon folder's update lock, while that folder is there to make again.
  const d = layoutOf(path.resolve(root)).daemon;
  return fs.existsSync(d) ? underLock(d, 'reinstall', () => reinstallLocked(root, f)) : reinstallLocked(root, f);
}

async function reinstallLocked(root: string, f: UpdateFlags): Promise<boolean> {
  const l = layoutOf(path.resolve(root));
  const m = readManifest(l.root);
  if (!m) throw new Error(`no worker install at ${l.root} (no root.json)${readMoved(l.root) ? `: its root is ${readMoved(l.root)} already` : ''}`);
  const configFile = path.join(l.daemon, 'daemon.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  if (!fs.existsSync(l.token)) throw new Error(`no credential at ${l.token}: a reinstall reuses the machine's own`);
  const token = fs.readFileSync(l.token, 'utf8').trim();
  if (credentialId(token) !== m.machineId) throw new Error(`${l.token} does not hold machine ${m.machineId}'s credential`);
  let owner = f.owner;
  // w6919: a Mac or Linux install is made again in place, the old one aside until the new one runs.
  if (!isWin) return reinstallInPlace(l, m, config, token, f);
  if (isWin && elevated() && !owner) {
    const who = await taskUser(m.service);
    if (!who) throw new Error(`this session is elevated and the ${m.service} task is missing, so there is no user to give the files to: pass --owner <user>`);
    owner = who.owner;
    say(`Elevated session: what the reinstall makes goes to ${owner}, the user the ${m.service} task runs as.`);
  }
  const { moveToDevDrive: _m, update: _u, ...o } = planUpdate(l.root, m, config, token, { ...f, ...(owner ? { owner } : {}) });
  return install({ ...o, reinstall: true, devDrive: 'on', ...(f.anchor ? { driveHome: path.resolve(f.anchor) } : {}) });
}

/**
 * `reinstall` on a Mac or Linux PC (w6919, docs/worker-install.md "Reinstalling"): checked as on Windows (no agent, no
 * process using the root, no unpushed sandbox work), then the daemon stops, the old install goes aside in .reinstall
 * (setOldInstallAside), and a fresh install runs in the same root with the same settings, credential, clone and pinned node.
 * Finished: the old install is deleted. Failed (it returns false or throws): the old install comes back and its daemon starts.
 */
async function reinstallInPlace(l: Layout, m: Manifest, config: Record<string, unknown>, token: string, f: UpdateFlags): Promise<boolean> {
  if (f.anchor) throw new Error('--anchor is for a Windows reinstall onto a Dev Drive; a Mac or Linux install is made again in its own root');
  const { moveToDevDrive: _m, update: _u, ...o } = planUpdate(l.root, m, config, token, f);
  const service = o.service;
  const view = await portalView(o.portalUrl, token);
  const isDaemon = (c: string) => c.includes(`${l.daemon}/`) && /machine\/(daemon|agentHost)\.ts/.test(c);
  const ps = await exec('ps', ['-axww', '-o', 'pid=,ppid=,command='], { timeoutMs: 30_000 });
  const procs = processesNaming(ps.stdout, [l.root], process.pid, isDaemon);
  const underDaemon = ancestorsRun(ps.stdout, process.pid, isDaemon);
  const risks = await sandboxRisks(l.sandboxes);
  const { problems } = reinstallProblems({ root: l.root, windows: false, elevated: false, manifest: m, ...(view ? { agents: view.agents } : {}), processes: procs, risks, others: otherPortals(l.daemon), strangers: strangersLeft(l.root, l.sandboxes, l.daemon), seedBytes: 0, freeBytes: 0, leftover: leftoverAside(l.root), underDaemon });
  if (problems.length) {
    say(`\nNot reinstalling: ${problems.length} problem(s); nothing was changed:`);
    for (const p of problems) say(`- ${p}`);
    process.exitCode = 2;
    return false;
  }
  // secrets stays too (review r401 finding 4): the credential and any token in it are not made again by every install.
  const kept = [...REINSTALL_KEEPS, 'secrets', '.reinstall'];
  say(`\nReinstalling ${l.root} in place (w6919). The old install goes aside in ${path.join(l.root, '.reinstall')} while the new one is made, and is deleted once it runs (it comes back if the new one fails): its daemon, its sandboxes (their work is on origin), its players' copies and caches. Kept: the settings in daemon.json, the credential, ${[...REINSTALL_KEEPS, 'secrets'].join(', ')}, root.json and the pinned node.`);
  const hold = await holdRedeploys(o.portalUrl, token);
  if (!hold.ok) say(`(${hold.error}; carrying on: no agent runs here)`);
  const home = os.homedir();
  const serviceFile = isLinux ? unitFile(home, service) : path.join(home, 'Library', 'LaunchAgents', `${service}.plist`);
  const serviceText = fs.existsSync(serviceFile) ? fs.readFileSync(serviceFile, 'utf8') : undefined;
  const start = () => bash('starting the old daemon again', `set -e\n${isLinux ? linuxReloadLines(service) : macReloadLines(`gui/${process.getuid?.()}`, service)}`, 2 * 60_000);
  // Review r401 finding 1: from the stop to the end, a dropped ssh session (SIGHUP, then EPIPE on the next line said), a
  // Ctrl-C or a TERM must not kill this process with the old install aside and the daemon stopped: the signals are only
  // said, output errors are dropped, and the run goes on to finish or to put the old install back (a child it was running
  // when the signal came fails, which puts it back).
  const onSignal = (sig: NodeJS.Signals) => say(`(${sig}: a reinstall is not stopped halfway; it finishes, or puts the old install back and starts its daemon)`);
  const signals: NodeJS.Signals[] = ['SIGHUP', 'SIGINT', 'SIGTERM'];
  const dropped = () => {};
  for (const sig of signals) process.on(sig, onSignal);
  process.stdout.on('error', dropped);
  process.stderr.on('error', dropped);
  try {
    say('Stopping the old daemon...');
    try {
      await bash(
        'stopping the daemon',
        isLinux ? linuxControlScript('stop', service, l.daemon) : `${macControlScript('stop', service, l.daemon)}i=0\nwhile launchctl print gui/$(id -u)/${service} >/dev/null 2>&1 && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done\n`,
        2 * 60_000,
      );
    } catch (e) {
      // Review r401 finding 2: nothing has moved yet; the daemon is started again (it may be half stopped) and nothing changes.
      await start().catch((x: Error) => say(`WARNING: could not start the old daemon again: ${x.message}`));
      throw new Error(`the old daemon did not stop (${(e as Error).message}); nothing was moved, and the daemon was started again`);
    }
    let aside: ReturnType<typeof setOldInstallAside>;
    try {
      aside = setOldInstallAside(l.root, kept, new Date().toISOString().replace(/[:.]/g, '-'));
    } catch (e) {
      await start().catch((x: Error) => say(`WARNING: could not start the old daemon again: ${x.message}`));
      throw e;
    }
    say(`The old install is aside in ${aside.old} (${aside.moved.join(', ')}).`);
    let ok = false;
    let err: unknown;
    try {
      ok = await install({ ...o, inPlaceReinstall: true });
    } catch (e) {
      err = e;
    }
    if (ok) {
      say(`The new install runs: deleting the old one (${aside.old})...`);
      fs.rmSync(aside.old, { recursive: true, force: true });
      try {
        fs.rmdirSync(aside.keep);
      } catch {
        /* something else there: left */
      }
      if (fs.existsSync(path.join(l.repo, 'HEAD'))) await exec('git', ['-C', l.repo, 'worktree', 'prune'], { timeoutMs: 5 * 60_000 });
      return true;
    }
    say(`\nThe new install did not finish${err ? ` (${(err as Error).message})` : ''}: putting the old one back...`);
    await bash('stopping the new daemon', isLinux ? linuxControlScript('stop', service, l.daemon) : macControlScript('stop', service, l.daemon), 2 * 60_000).catch(() => '');
    const back = putOldInstallBack(aside);
    if (serviceText !== undefined) fs.writeFileSync(serviceFile, serviceText);
    if (back.errors.length) say(`WARNING: these would not move back (the rest did): ${back.errors.join('; ')}`);
    else fs.rmSync(back.failed, { recursive: true, force: true });
    await start().then(
      () => say(`The old install is back in ${l.root} and its daemon started.`),
      (x: Error) => say(`WARNING: the old install is back in ${l.root}, but its daemon did not start: ${x.message}`),
    );
    process.exitCode = 2;
    if (err) throw err;
    return false;
  } finally {
    for (const sig of signals) process.off(sig, onSignal);
    process.stdout.off('error', dropped);
    process.stderr.off('error', dropped);
  }
}

/** Whether one of `pid`'s ancestors' command lines matches (this runs under the install's daemon). Exported for tests. */
export function ancestorsRun(psOut: string, pid: number, match: (command: string) => boolean): boolean {
  const rows = new Map<number, { ppid: number; command: string }>();
  for (const l of psOut.split('\n')) {
    const x = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    if (x) rows.set(Number(x[1]), { ppid: Number(x[2]), command: x[3]! });
  }
  const seen = new Set<number>();
  for (let id = rows.get(pid)?.ppid; id && !seen.has(id); id = rows.get(id)?.ppid) {
    seen.add(id);
    const r = rows.get(id);
    if (r && match(r.command)) return true;
  }
  return false;
}

/** This process's line in the update lock: which installer form, and what started it. */
const lockWhat = (form: string) => `the installer's ${form} (worker.ts ${form}${process.env.FF_LINK_JOB_LOG ? ', in a link job' : ''}, node pid ${process.pid})`;

/**
 * Run `fn` holding the daemon folder's update lock (w7121): every updater of this machine's daemon takes it, in the mode
 * daemon.json's `updateLock` names (warn when unset). That is the daemon.json as it is before this update writes its own
 * flags, so a switch takes effect from the update after the one that sets it.
 */
const underLock = <T>(daemonDir: string, form: string, fn: (lock: UpdateLock) => Promise<T>) => withUpdateLock(daemonDir, lockWhat(form), { say, mode: updateLockModeOf(daemonDir) }, fn);

export async function update(root: string, f: UpdateFlags): Promise<boolean> {
  // w7121: the lock first, before anything is read to act on; where the daemon is, as updateLocked finds it.
  const given = path.resolve(root);
  const moved = !fs.existsSync(path.join(given, 'root.json')) ? readMoved(given) : undefined;
  const m = readManifest(moved ?? given);
  if (!m) return updateLocked(root, f, false);
  // A heal moves the daemon's code: only the updater that holds the lock does it, never one that went on past a warn.
  return underLock(layoutOf(moved ?? given, anchorOf(m)).daemon, 'update', (lock) => updateLocked(root, f, lock.held));
}

async function updateLocked(root: string, f: UpdateFlags, mayHeal: boolean): Promise<boolean> {
  // The root moved onto its Dev Drive (w1070): the folder it was installed into says where.
  const given = path.resolve(root);
  const moved = !fs.existsSync(path.join(given, 'root.json')) ? readMoved(given) : undefined;
  if (moved) say(`${given} holds the Dev Drive of this install; its root is ${moved} (moved.json): updating it there.`);
  const m = readManifest(moved ?? given);
  if (!m) throw new Error(`no worker install at ${moved ?? given} (no root.json): install it first (docs/worker-install.md, "Install")`);
  const l = layoutOf(moved ?? given, anchorOf(m));
  const configFile = path.join(l.daemon, 'daemon.json');
  if (!fs.existsSync(configFile)) throw new Error(`no ${configFile}: this root's daemon was never installed; run the install instead`);
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  if (!fs.existsSync(l.token)) throw new Error(`no credential at ${l.token}: an update reuses the machine's own; without it, install again with a new one (sudo fffctl machine-credential issue ${m.machineId})`);
  const token = fs.readFileSync(l.token, 'utf8').trim();
  if (credentialId(token) !== m.machineId) throw new Error(`${l.token} does not hold machine ${m.machineId}'s credential`);
  const portalUrl = String(config.portalUrl || m.portalUrl).replace(/\/+$/, '');
  const before = { version: daemonVersionIn(l), view: await portalView(portalUrl, token) };
  say(`FF Factory worker update of ${l.root} (machine ${m.machineId})`);
  say(`Before: daemon ${before.version ?? 'unknown'}; the portal sees it ${before.view?.online ? 'online' : 'offline'}${before.view?.agents.length ? `, ${before.view.agents.length} live agent(s): ${before.view.agents.map((a) => `${a.id}${a.sandbox ? ` in ${a.sandbox}` : ''}${a.midTurn ? ' (mid-turn)' : ''}`).join(', ')}` : ''}.`);
  // w7121: an app folder an earlier update left without code, with good code in app.old, is put right first, so the daemon
  // runs again whatever this update meets, and the swap below keeps good code as app.old.
  if (!mayHeal) {
    if (healable(l.daemon)) say(`WARNING: app has no code and app.old holds ff-factory ${healable(l.daemon)}, but this update does not hold the update lock (w7121), so it leaves the put-back to the update that does.`);
  }
  else if ((await healBrokenCode(l.daemon, m.service, say)) === 'healed') before.version = daemonVersionIn(l);
  let owner = f.owner;
  let taskSid: string | undefined;
  if (isWin && elevated() && !owner) {
    // Elevated (an administrator's ssh session, w613: BEAST's): what the update makes goes to the task's own user, as
    // --owner does for the portal's ssh deploy, so the daemon's non-elevated git does not find Administrators' files.
    const who = await taskUser(m.service);
    if (!who) throw new Error(`this session is elevated and the ${m.service} task is missing, so there is no user to give the files to: pass --owner <user>, or run the install from that user's own session`);
    const me = (await ps('reading this session\'s user', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')).trim();
    if (who.sid && who.sid !== me) throw new Error(`the ${m.service} task runs as ${who.sid}, not this session's user ${me}: update from that user's session (ssh in as them), or pass --owner`);
    owner = who.owner;
    taskSid = who.sid;
    say(`Elevated session: what the update makes goes to ${owner}, the user the ${m.service} task runs as.`);
  }
  const rel = (await exec('git', ['-C', l.repo, 'config', '--get', 'worktree.useRelativePaths'])).stdout.trim();
  // w6949's enforce stage: the machine config's chosen keys over daemon.json's before the flags (so a flag still wins), or
  // held with daemon.json as it was when the file cannot be trusted. A kept copy is only ever this update's.
  dropDaemonJsonBefore(configFile);
  // w7080: an --owner account is trusted like the task's user it stands for.
  const trusted = await machineConfigTrustedSids(taskSid, owner);
  // w7745 (lothsahn: "We need the installer to handle all of this so that we can just install and every machine
  // updates"): the machine standard's heal turns the machine config to enforce (the w7003 turn-on, so daemon.json is kept
  // and the file takes it), and after the converge raises each switch he approved (shared/machineStandard.ts HEAL) where
  // this machine runs a weaker stage. This run's own flags still win; machineStandard warn and a test install heal nothing.
  const ms = await machineStandardBefore(config, f, f, m.machineId, { testInstall: isTestInstall(m, config), platform: process.platform, worktrees: () => mainCloneWorktrees(l.repo).length, before: { trustedSids: trusted }, ...(owner ? { owner } : {}) });
  const mc = ms.mc;
  const fc: UpdateFlags = { ...f, ...ms.mcFlags };
  // w7785 review: a held turn-on drops the run's --machine-config enforce, so it is not printed as set either.
  if (!('machineConfig' in ms.mcFlags)) delete fc.machineConfig;
  for (const line of machineConfigBeforeLines(mc)) say(line);
  if (machineConfigKeepsBefore(mc.converge)) keepDaemonJsonBefore(configFile);
  for (const line of ms.lines) say(line);
  if (f.machineStandard) say(`machine standard: ${f.machineStandard}`);
  const o = planUpdate(l.root, m, mc.converge.daemon, token, { ...fc, absoluteWorktrees: rel === 'false', ...(owner ? { owner } : {}) });
  if (f.workerFence) say(workerFenceLine(f.workerFence));
  if (f.workerCaps) say(`worker caps: ${f.workerCaps}`);
  if (f.transcriptLock) say(`transcript lock: ${f.transcriptLock}`);
  if (f.storeLock) say(`store lock: ${f.storeLock}`);
  if (f.updateLock) say(`update lock: ${f.updateLock} (takes effect from the next update)`);
  if (f.editorTmpdir) say(`editor tmpdir: ${f.editorTmpdir}`);
  if (f.pathFence) say(`path fence: ${f.pathFence}`);
  if (f.mediumAgentFolders) say(`medium agent folders: ${f.mediumAgentFolders}`);
  if (f.daemonTmpdir) say(`daemon tmpdir: ${f.daemonTmpdir}`);
  if (f.toolsDiskLock) say(`tools disk lock: ${f.toolsDiskLock}`);
  if (f.winCiFirst) say(`win ci first: ${f.winCiFirst}`);
  if (f.sharedLock) say(`shared lock: ${f.sharedLock}`);
  if (f.runnerPriority) say(`runner priority: ${f.runnerPriority}`);
  if (f.hostRestage) say(`host restage: ${f.hostRestage}`);
  if (f.longRuns) say(`long runs: ${f.longRuns}`);
  if (f.runnerEnvHeal) say(`runner env heal: ${f.runnerEnvHeal}`);
  if (f.runnerListenerHeal) say(`runner listener heal: ${f.runnerListenerHeal}`);
  if (f.workerSsh) say(`worker ssh: ${f.workerSsh}`);
  if (f.runnerPlace) say(`runner place: ${f.runnerPlace}`);
  if (f.workerIntegrityLockGameData !== undefined) say(`worker integrity lock game data: ${f.workerIntegrityLockGameData ? 'on' : 'off'} (Windows only)`);
  if (f.workerTranscriptLabels !== undefined) say(`worker transcript labels: ${f.workerTranscriptLabels ? 'on' : 'off'} (Windows only)`);
  if (f.editorFence !== undefined) say(`editor fence: ${f.editorFence}`);
  if (f.workerPrefFence !== undefined) say(`worker pref fence: ${f.workerPrefFence} (macOS only)`);
  if (f.liveRunGuard) say(`live-run guard: ${f.liveRunGuard}`);
  if (f.workerIsolation) say(`worker isolation: ${f.workerIsolation}`);
  if (f.readLog) say(`read log: ${f.readLog}`);
  if (f.editorGitPackages) say(`editor git packages: ${f.editorGitPackages}`);
  if (f.slotFence) say(`slot fence: ${f.slotFence}`);
  if (f.ownTemp) say(`own temp: ${f.ownTemp}`);
  if (f.projectRules) say(`project rules: ${f.projectRules}`);
  if (f.sandboxRootLock) say(`sandbox root lock: ${f.sandboxRootLock}`);
  if (f.ffuSlotsLock) say(`ffu slots lock: ${f.ffuSlotsLock}`);
  if (f.slotClaudeHome) say(`slot Claude home: ${f.slotClaudeHome}`);
  if (f.ffuSlotLease) say(`ffu slot lease: ${f.ffuSlotLease}`);
  if (f.ffuCacheShare) say(`ffu cache share: ${f.ffuCacheShare}`);
  if (f.rustBuildJobs !== undefined) say(`rust build jobs: ${f.rustBuildJobs || 'unset'}`);
  if (f.ffuTakeSweep) say(`ffu take sweep: ${f.ffuTakeSweep}`);
  if (f.ffuFirstSweep) say(`ffu first sweep: ${f.ffuFirstSweep}`);
  if (f.deadSlotCache) say(`dead slot cache: ${f.deadSlotCache}`);
  if (f.ffuTakeAdmission) say(`ffu take admission: ${f.ffuTakeAdmission}`);
  if (f.runnerTargetCap) say(`runner target cap: ${f.runnerTargetCap}`);
  if (f.smallLeavings) say(`small leavings: ${f.smallLeavings}`);
  if (f.playerCache) say(`player cache: ${f.playerCache}`);
  if (f.helperHeal) say(`helper heal: ${f.helperHeal}`);
  if (f.machineConfig) say(`machine config: ${f.machineConfig}`);
  if (f.machineConfigWriters) say(`machine config writers: ${f.machineConfigWriters}`);
  // Every prerequisite first (w629), before anything is fetched, stopped or restarted: m5's update over ssh found no
  // git-lfs, and its refused run still restarted the daemon and then reported the old one as current.
  say('Checking prerequisites (nothing changes until they all pass)...');
  const facts = await gatherFacts(o);
  const problems = preflightProblems(facts, o);
  for (const w of preflightWarnings(facts, o)) say(`WARNING: ${w}`);
  if (problems.length) {
    say(`\nNot updating: ${problems.length} problem(s); the daemon was not touched and still runs ${before.version ?? 'what it ran'}:`);
    for (const p of problems) say(`- ${p}`);
    process.exitCode = 2;
    return false;
  }
  const code = await updateSource(l, f, portalUrl);
  say(`The daemon code: ff-factory ${code.commit.slice(0, 12)}${f.source ? ` from ${f.source}` : f.ref && f.ref !== 'portal' ? ` (${f.ref})` : ' (the commit the portal runs)'}.`);
  const installStart = Date.now();
  const installed = await install(o, code.from, 'all', facts);
  const onDisk = daemonVersionIn(l);
  if (!sameCommit(onDisk, code.commit)) {
    // The install stopped before it swapped the code: the daemon was not restarted for it, and is not restarted now.
    say(`\nFAILED: the install did not put ff-factory ${code.commit.slice(0, 12)} in place (the daemon's code is ${onDisk ?? 'unknown'}); nothing was restarted for it.`);
    // w7121: a swap cut off part way (app without code, app.old good) is put right before the update ends.
    if (mayHeal) await healBrokenCode(l.daemon, m.service, say);
    process.exitCode = 1;
    return false;
  }
  const verdict = (v: Awaited<ReturnType<typeof portalLook>>) => updateVerdict(code.commit, onDisk, v.view, m.machineId, v.refused);
  const restart = async () => {
    if (isWin) await ps('restarting the daemon', win.controlScript('restart', l.daemon, { task: o.service, only: true }));
    else if (isLinux) await bash('restarting the daemon', linuxControlScript('restart', o.service));
    else await bash('restarting the daemon', macControlScript('restart', o.service));
  };
  // w7646: a new daemon the portal does not see yet is waited for, never restarted, while its log grows (it is starting: on
  // LothDesktop, 2026-12-02, its slot homes took 26 min at a full CPU, and this restart, three times, began them again).
  // One that writes nothing for wait.quietMs is restarted once, and given that long again.
  const wait = updateWaitFor(m, config);
  const busy = daemonLogWatch(path.join(l.logs, 'daemon.log'), Date.now, installStart);
  // w9199: the wait counts awake time only (a Mac on battery in Maintenance Sleep slept 15 min at a time through it).
  const clock = awakeClock();
  if (!installed) {
    say(`The install did not end cleanly: restarting the daemon once (${serviceNoun(o.service)})...`);
    await restart();
  }
  const p = new Progress();
  const waited = await waitForDaemon({
    look: () => portalLook(portalUrl, token),
    ok: (v) => verdict(v).ok,
    refused: (v) => !!v.refused,
    busy,
    started: () => daemonStarted(path.join(l.logs, 'daemon.log'), installStart),
    restart,
    restartWhat: serviceNoun(o.service),
    restarted: !installed,
    quietMs: wait.quietMs,
    maxMs: wait.maxMs,
    clock,
    say: (line) => {
      p.done();
      say(line);
    },
    progress: (ms) => p.update(`waiting for the portal to see daemon ${code.commit.slice(0, 12)} online (${Math.round(ms / 1000)}s awake)`),
  });
  clock.stop();
  const view = waited.view;
  if (waited.deferred !== undefined) {
    p.done();
    const note = deferredNote(waited.deferred, powerState());
    say(`\nDEFERRED: ${note}.`);
    f.onDeferred?.(note);
    process.exitCode = 1;
    return false;
  }
  p.done();
  const v = verdict(view);
  const ok = v.ok;
  const want = onDisk;
  const after = JSON.parse(fs.readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  const diff = settingsDiff(config, after);
  if (devDriveSetting) diff.push(devDriveSetting);
  say(`\nAfter: daemon ${want ?? 'unknown'} (was ${before.version ?? 'unknown'}).`);
  say(diff.length ? `Settings changed (daemon.json; everything else carried):\n${diff.map((d) => `  ${d}`).join('\n')}` : 'Settings: none changed (every setting carried).');
  say(`Credential: the machine's own (${path.basename(l.token)}), reused; nothing issued or printed.`);
  await helperBaselineReport(l, readManifest(l.root) ?? m, helperHealSetting(after.helperHeal));
  // Only an update seen through writes the file: one the put-back undoes leaves it as it was, with the daemon.json kept.
  if (ok) {
    const heal = machineStandardMode(after.machineStandard) === 'heal' && !isTestInstall(m, config);
    for (const line of await machineConfigWrite(mc.file, mc.converge, after, { trustedSids: trusted, ...(owner ? { owner } : {}), heal })) say(line);
    dropDaemonJsonBefore(configFile);
  }
  machineConfigSay(l);
  if (ok && f.projectRules) for (const line of projectRulesReadBack(after, f.projectRules, connectedProjects(l.daemon))) say(line);
  say(`${v.line}${view.view?.agents.length ? `; ${view.view.agents.length} live agent(s)` : ''}.`);
  if (!ok) say(`Its log: ${path.join(l.logs, 'daemon.log')}`);
  process.exitCode = ok ? 0 : 1;
  return ok;
}

/**
 * w7004 step 7: the claude `tools` runs the plugin calls with, the one the daemon's agents run (daemon.ts agentClaude): the
 * pinned one unless daemon.json pinnedClaude is 'off', else daemon.json `claude` (configured), else undefined (the PATH's).
 */
export function toolsClaude(configured: string | undefined, pinnedOff: boolean, pinned: () => string | undefined = () => pinnedClaude()): string | undefined {
  return (pinnedOff ? undefined : pinned()) ?? configured;
}

/**
 * Publish the latest agent tools on this machine (w1476, server/agentTools.ts). Run by the machine rollout after every
 * verified portal deploy, through the installer's -Tools / --tools form; stops nothing, so running agents carry on.
 */
export async function tools(root: string, ownerFlag?: string): Promise<number> {
  const given = path.resolve(root);
  const moved = !fs.existsSync(path.join(given, 'root.json')) ? readMoved(given) : undefined;
  const m = readManifest(moved ?? given);
  if (!m) throw new Error(`no worker install at ${moved ?? given} (no root.json): install it first (docs/worker-install.md, "Install")`);
  const l = layoutOf(moved ?? given, anchorOf(m));
  let claude: string | undefined;
  let pinnedOff = false;
  // No readable daemon.json: warn, and treated as a test install, so an unsuffixed root never makes or narrows rules blind.
  let heal: HelperHealSetting = 'warn';
  let slotHomes: 'off' | 'warn' | 'on' = 'off';
  let testInstall = true;
  // An instance's own Claude Code folder (daemon.json env, w14): its plugins go where its agents look.
  let env: NodeJS.ProcessEnv = process.env;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(l.daemon, 'daemon.json'), 'utf8')) as { claude?: unknown; env?: unknown; helperHeal?: unknown; leftovers?: unknown; slotClaudeHome?: unknown; pinnedClaude?: unknown };
    if (typeof j.claude === 'string') claude = j.claude;
    pinnedOff = j.pinnedClaude === 'off';
    slotHomes = slotHomeMode(j.slotClaudeHome);
    heal = helperHealSetting(j.helperHeal);
    testInstall = isTestInstall(m, j);
    if (j.env && typeof j.env === 'object') env = { ...process.env, ...(j.env as Record<string, string>) };
  } catch {
    // no daemon.json: Claude Code from PATH
  }
  claude = toolsClaude(claude, pinnedOff);
  // w5305: a main install's agents use <root>/claude, as its daemon sets at start (server/claudeHome.ts): the plugins go there,
  // after the legacy settings.json is carried across (once). The person's ~/.claude keeps its own plugins as they are.
  // w5543: and the Medium agents' own folder (<root>/claude-medium, which no worker fence lets a worker write) gets the same
  // plugins in the same run.
  let medium: string | undefined;
  let slots: string[] = [];
  if (movesClaudeHome(env)) {
    const dir = workerClaudeDir(l.root);
    fs.mkdirSync(dir, { recursive: true });
    say(`Claude Code's folder for this install's agents: ${dir} (settings.json from ~/.claude: ${carrySettings(path.join(os.homedir(), '.claude'), dir)}).`);
    env = { ...env, CLAUDE_CONFIG_DIR: dir };
    medium = mediumClaudeDir(l.root);
    fs.mkdirSync(medium, { recursive: true });
    say(`Claude Code's folder for this install's Medium agents: ${medium} (settings.json from ~/.claude: ${carrySettings(path.join(os.homedir(), '.claude'), medium)}).`);
    // w5616: each sandbox slot's own home the daemon made at its start (daemon.json slotClaudeHome warn or on), filled too.
    if (slotHomes !== 'off') {
      slots = slotHomesIn(dir);
      say(`Sandbox slots' own Claude Code homes (slotClaudeHome ${slotHomes}): ${slots.length ? slots.join(', ') : 'none made yet (the daemon makes them at its start)'}.`);
    }
  }
  let owner = ownerFlag;
  if (isWin && elevated() && !owner) owner = (await taskUser(m.service))?.owner;
  say(`FF Factory agent tools on ${m.machineId} (${l.root})`);
  const code = await publishAgentTools(l.root, { exec, say, env, home: os.homedir(), platform: process.platform, ...(owner ? { owner, giveTo: (paths: string[]) => giveTo(owner, paths) } : {}) }, { claude, ...(medium ? { medium } : {}), ...(slots.length ? { slots } : {}) });
  // The agents' node at one fixed path (w1742): a WARNING when it cannot be placed, never a failed publish of the plugins.
  if ((await ensureAgentNode(l.root, { exec, say, platform: process.platform })) === 'installed' && owner) {
    await giveTo(owner, [agentNodeDir(l.root)]).catch((e) => say(`WARNING: could not give ${agentNodeDir(l.root)} to ${owner}: ${(e as Error).message}`));
  }
  // The Git for Low-integrity workers (w5377, server/agentGit.ts): Windows only, a WARNING when it cannot be placed.
  if ((await ensureAgentGit(l.root, { exec, say, platform: process.platform })) === 'installed' && owner) {
    await giveTo(owner, [agentGitDir(l.root)]).catch((e) => say(`WARNING: could not give ${agentGitDir(l.root)} to ${owner}: ${(e as Error).message}`));
  }
  // w7004 step 2: the pinned uv and gh (server/agentUvGh.ts), w8014: Google's Antigravity CLI (agy) the same way, w8987: ShellCheck and gitleaks (`npm run prepush`'s two checks), and the pinned rustup with its Rust toolchain (server/agentRust.ts, only the baseline reports it); a WARNING when one cannot be placed.
  for (const placed of [await ensureAgentUv(l.root, { exec, say, platform: process.platform }), await ensureAgentGh(l.root, { exec, say, platform: process.platform }), await ensureAgentAgy(l.root, { exec, say, platform: process.platform }), await ensureAgentShellcheck(l.root, { exec, say, platform: process.platform }), await ensureAgentGitleaks(l.root, { exec, say, platform: process.platform }), await ensureAgentRust(l.root, { exec, say, platform: process.platform })]) {
    if (placed?.status === 'installed' && owner) await giveTo(owner, [placed.dir]).catch((e) => say(`WARNING: could not give ${placed.dir} to ${owner}: ${(e as Error).message}`));
  }
  // w7864: the pinned sccache (server/agentSccache.ts, every OS) and its local cache folder, for the ffu builds' shared compile cache; a WARNING when it cannot be placed, and builds run without the cache.
  const scc = await ensureAgentSccache(l.root, { exec, say, platform: process.platform, daemonDir: l.daemon });
  if (owner) {
    // The folder only (never /T: its files are the CI runners', up to the cache's cap).
    const own = [...(scc?.status === 'installed' ? [scc.dir] : [])];
    await giveTo(owner, own).catch((e) => say(`WARNING: could not give ${own.join(', ')} to ${owner}: ${(e as Error).message}`));
    await giveTo(owner, [sccacheCacheDir(l.root)], false).catch((e) => say(`WARNING: could not give ${sccacheCacheDir(l.root)} to ${owner}: ${(e as Error).message}`));
  }
  // w7004 step 6: the agents' python (server/agentPython.ts), through the pinned uv just placed; a WARNING when it cannot be.
  const py = await ensureAgentPython(l.root, { exec, say, platform: process.platform });
  if (py?.status === 'installed' && owner) await giveTo(owner, [py.dir]).catch((e) => say(`WARNING: could not give ${py.dir} to ${owner}: ${(e as Error).message}`));
  // w6913: every Windows worker's rules are checked, whatever root.json remembers; a test install (isTestInstall, as
  // planUpdate keeps it) only the groups it made, so a test root never makes a person's PC's live groups.
  if (isWin && (m.outside.some((x) => x.kind === 'firewall-group') || (!m.firewallSuffix && !testInstall && heal === 'on'))) await firewallRepair(l, m, heal);
  await helperBaselineReport(l, readManifest(l.root) ?? m, heal);
  machineConfigSay(l);
  return code;
}

/**
 * w6913: where this computer is off the helper baseline the installer gives every worker of its OS
 * (machine/helperBaseline.ts), read from the machine itself, unelevated, whatever root.json remembers: a join whose
 * prompt was declined or skipped, or an update nobody could answer, leaves root.json and the machine apart. Changes
 * nothing; helperHeal off says nothing.
 */
async function helperBaselineReport(l: Layout, m: Manifest, heal: HelperHealSetting) {
  if (heal === 'off') return;
  // A report, never a verdict: whatever it meets, the update, tools run or install goes on as it would without it (a
  // throw here would fail a link update and put the old daemon back, w6913 review).
  // w7327 (review w7348): read what the install's heal reads (the read log's task, the baseline runner), else a prompt
  // declined for one of them reads as nothing off here, its record is cleared, and the next update asks again.
  const f = helperReadFlags(isWin, m.firewallSuffix, MACHINE_RE.test(m.machineId));
  const drift = await helperDriftNow(l, m, false, f.readLog, f.baseline);
  if (!drift) return say('Helper baseline (w6913): not read; nothing was changed.');
  const declined = readHealRecord(l.root);
  // Nothing off any more: a declined heal's record goes, so a later loss asks again.
  if (reportClearsHealRecord(drift, declined)) clearHealRecord(l.root);
  const after = declined && drift.length ? `The heal's administrator prompt on ${declined.at.slice(0, 10)} was declined, failed or left these off (${declined.why.slice(0, 160)}); updates (over the daemon's link, or install.ps1 -Update not elevated) ask again only when something new is missing; one from an administrator PowerShell makes them now.` : undefined;
  say(helperDriftLine(drift, heal, after) ?? `Helper baseline (w6913): ${isWin ? 'the firewall rules (the agent node tailnet only), ' : ''}the slot config and the portal key where an sshd runs are as the installer gives them.`);
}

/**
 * w8275 (warn only): reads, as the account running the install (unelevated is enough where helperDriftNow reads; a refused read is said unread), the inbound Allow rules outside the install's groups on a finalfactory.exe or
 * Unity.exe at any path (Windows' allow-access prompt's) and says each one. Removes and changes nothing; a failed read
 * is said and never fails the install.
 */
export async function sayPromptRules(tmp: string, run: (script: string) => Promise<string> = (s) => ps('reading the Windows-prompt firewall rules', s, 120_000), out: (line: string) => void = say): Promise<void> {
  try {
    out(promptRulesReport(parsePromptRules(await run(firewallCheckScript([], tmp, [], [], [], true)))));
  } catch (e) {
    out(`Windows-prompt firewall rules (w8275): could not read them: ${(e as Error).message}`);
  }
}

/**
 * helperDrift of this computer as it is now (machine/helperBaseline.ts), read unelevated (a Mac or Linux PC: readUnixHelpers), and
 * undefined when the read itself threw. `keyPlaced`: the portal's key was just written to the account's own file, which
 * root.json lists only after the step. Never throws.
 */
async function helperDriftNow(l: Layout, m: Manifest, keyPlaced = false, readLog = false, baseline = false): Promise<string[] | undefined> {
  try {
    // A Mac or Linux PC: its slot config and the portal's key where an sshd runs (no firewall rules are made there).
    if (!isWin) {
      const drift = helperDrift(await readUnixHelpers({ root: l.root, pairs: m.slots, platform: process.platform }));
      // w7025: the read log's root unit, read unprivileged (its file and folder are world-readable)
      // (w7367: this daemon's own instance; a service with none has no unit to be missing)
      if (isLinux && readLogInstanceOf(m.service) && readLogUnitState(process.getuid!(), unitName(m.service), readLogHelper().sha) !== 'current') drift.push('readLogUnit missing');
      return drift;
    }
    const flags = await readHelperBaseline({ root: l.root, where: editorWhere(l.daemon), pairs: m.slots, key: keyPlaced || m.outside.some((x) => x.kind === 'authorized-key'), ps: (script) => ps('reading the helper baseline', script, 60_000), ...(m.firewallSuffix ? { suffix: m.firewallSuffix } : {}) });
    const drift = helperDrift(flags);
    // w6599: the read log's task, readable unelevated (its rights give Authenticated Users read)
    // w7218: and its folder admin-only, else `readLogTask folder-not-admin-only`, a drift of its own, so it is asked for again
    const v = readLog ? readLogTaskThere() : undefined;
    if (v && !v.ok) drift.push(`readLogTask ${v.drift ?? 'missing'}`);
    // w7327: the baseline runner, read unelevated (its folder and runner.conf are readable): not this install's is drift.
    // Review w7353: its folder is checked admin-only first, so runner.conf and status are believed only from administrators
    // or SYSTEM (any user may make that folder in ProgramData and write mode=off into it).
    if (baseline) {
      const pd = machineProgramDataHere();
      const dir = pd ? baselineDirWin(pd) : undefined;
      const folder = dir ? baselineFolderHere(dir) : undefined;
      if (!dir || !folder || folder.v === 'unread') drift.push('baselineRunner unread');
      // review w7356: no folder: nothing is read from that path (one made a moment later is not believed)
      else if (folder.v === 'nodir') drift.push(baselineRunnerDrift('missing', undefined, runnerFile('win32').name)!);
      else {
        const foreign = folder.v === 'foreign' ? folder.why : undefined;
        const name = runnerFile('win32').name;
        // review w7364: a runner.conf or status that is there but cannot be read (any user may hold one open) is a sure entry;
        // review w7373: named locked, as no sure entry may hold " unread" (helperHealDecision and healNote take that for unread)
        try {
          const st = foreign ? undefined : readBaselineStatus(dir, baselineReadPresent);
          // w8941: an old status waits for the runner's next hour (a PC just back from days off), so it raises no prompt alone
          const old = baselineOldStatusWait(st, readOldStatusSeen(l.root), Date.now());
          writeOldStatusSeen(l.root, old.seen);
          const b = baselineRunnerDrift(baselineRunnerState('win32', dir), foreign ? undefined : localRunnerMode(dir, baselineReadPresent), name, st, Date.now(), foreign, old.wait);
          if (b) drift.push(b);
        } catch (e) {
          if (!(e instanceof BaselineUnreadable)) throw e;
          drift.push(`baselineRunner locked ${name}`);
        }
      }
    }
    return drift;
  } catch {
    return undefined;
  }
}

/** w7367: the read log helper instance of a daemon's service (label or unit), or undefined when it has none (readLogInstance throws). */
function readLogInstanceOf(service: string): ReadLogInstance | undefined {
  try {
    return readLogInstance(service);
  } catch {
    return undefined;
  }
}

/** The note root.json keeps for the Mac's read-log helper (w7024; w7367: this daemon's instance). */
const macReadLogNote = (inst: ReadLogInstance) => `the read log's root helper (w7024, warn only): the LaunchDaemon ${inst.macLabel}, ${inst.macPlist}, running ${MAC_READ_LOG_DIR}/bin/ffreadlog-* (a folder only root can write) for this account's daemon`;

/**
 * w7024: the Mac's read-log helper. Built and registered when this code's build of it is not there yet (an install, or an
 * update with a new helper), by sudo on this terminal; an update with no terminal (over the daemon's link) says the command
 * that does it instead, and changes nothing. Never throws: the install goes on without it.
 */
function macReadLogStep(l: Layout, m: Manifest): void {
  const inst = readLogInstanceOf(m.service);
  if (!inst) return say(`The read log's root helper (w7024, warn only) is not installed: ${m.service} has no instance of it (w7367: the daemon's service is com.fffactory.daemon or com.fffactory.daemon.<name>, lower-case letters, digits and hyphens); the install carries on without it.`);
  const record = () => {
    noteOutside(m, { kind: 'read-log-daemon', name: inst.macLabel, note: macReadLogNote(inst) });
    writeManifest(l.root, m);
  };
  if (macReadLogThere(m.service)) return record();
  const cmd = macReadLogCommand(process.execPath, path.join(l.src, 'scripts', 'worker', 'worker.ts'), l.root);
  if (!haveTty()) return say(`The read log's root helper (w7024, warn only) is not installed or not current; it needs this Mac's administrator password, so run in Terminal: ${cmd}`);
  say("The read log's root helper (w7024, warn only: it records what workers open outside the root and blocks nothing): building it as root (sudo asks for this Mac's password)...");
  let why: string | undefined;
  try {
    why = runMacReadLogStep('install', m.service);
  } catch (e) {
    why = (e as Error).message;
  }
  if (why || !macReadLogThere(m.service)) return say(`WARNING: the read log's root helper was not installed (${why ?? 'it is not there after the step'}); the install carries on without it. Run later: ${cmd}`);
  record();
  say(`The read log's root helper runs. Once on this Mac, ${MAC_FDA_NOTE}.`);
}

/**
 * w7248: the baseline runner on Linux and macOS: root's, put in once by sudo at a terminal (baselineStep.sh, the runner on
 * its stdin, checked by its SHA-256); an update with no terminal (the daemon's link) says the command and changes nothing.
 * Listed in root.json once it is current. Never throws: the install goes on without it.
 */
async function posixBaselineRunner(l: Layout, m: Manifest, update: boolean): Promise<void> {
  if (!MACHINE_RE.test(m.machineId)) return say(`Baseline runner (w7248): not installed: the machine id ${m.machineId} is not a name it takes.`);
  const dir = baselineDir(process.platform);
  const record = () => {
    noteOutside(m, { kind: 'baseline-runner', name: isMac ? MAC_BASELINE_LABEL : LINUX_BASELINE_TIMER, note: `the baseline runner (w7248, warn only): root runs ${dir}/runner-*.sh at boot and every hour (a folder only root writes); it fetches ff-factory main and records what it would run` });
    writeManifest(l.root, m);
  };
  const state = baselineRunnerState(process.platform, dir);
  if (state === 'current') return record();
  const cmd = `"${process.execPath}" "${path.join(l.src, 'scripts', 'worker', 'worker.ts')}" baseline-runner --root "${l.root}"`;
  if (process.getuid?.() !== 0 && !sudoAtTerminal()) return say(`Baseline runner (w7248, warn only) is ${state === 'missing' ? 'not installed' : "not this install's"}: this ${update ? 'update' : 'install'} has no terminal and runs no sudo. Once, at a terminal on this computer: ${cmd}`);
  say('Baseline runner (w7248, warn only: root fetches ff-factory main every hour and records what it would run; nothing else changes), in one sudo prompt...');
  let code = -1;
  try {
    code = await runBaselineStep('add', { machine: m.machineId });
  } catch (e) {
    say(`WARNING: the baseline runner's step: ${(e as Error).message}`);
  }
  if (code === 0 && baselineRunnerState(process.platform, dir) === 'current') return record();
  say(`WARNING: the baseline runner was not installed (sudo exit ${code}); the ${update ? 'update' : 'install'} carries on without it. Run later: ${cmd}`);
}

const gamePortsNote = () => `the game ports, tailnet only (w8274): inbound UDP ${GAME_PORTS_FIRST}-${GAME_PORTS_LAST} dropped unless from ${TAILNET.join(' or ')} or loopback; ${isMac ? `root's LaunchDaemon ${MAC_GAME_PORTS_LABEL} loads ${MAC_GAME_PORTS_DIR}/rules.pf into the pf anchor ${MAC_GAME_PORTS_ANCHOR} at boot and every hour` : `root's ffw-gameports.timer loads ${LINUX_GAME_PORTS_DIR}/rules.nft (the nftables table ${LINUX_GAME_PORTS_TABLE}) at boot and every hour`}`;

/**
 * w8274: the game ports' tailnet-only rules on Linux or macOS (gamePorts.ts). Put in when asked (--game-ports) and kept
 * current on every install or update once a machine has them; root's step through sudo at a terminal (or as root), the
 * command said otherwise. Never throws: the install goes on without it.
 */
async function posixGamePorts(l: Layout, m: Manifest, update: boolean, asked: boolean): Promise<void> {
  const record = () => {
    noteOutside(m, { kind: 'game-ports', name: gamePortsOutsideName(), note: gamePortsNote() });
    writeManifest(l.root, m);
  };
  const state = gamePortsState();
  if (state === 'current') return record();
  if (state === 'missing' && !asked) return;
  const cmd = `"${process.execPath}" "${path.join(l.src, 'scripts', 'worker', 'worker.ts')}" game-ports --root "${l.root}"`;
  if (process.getuid?.() !== 0 && !sudoAtTerminal()) return say(`Game ports (w8274) are ${state === 'missing' ? 'not tailnet only yet' : "not this install's rules"}: this ${update ? 'update' : 'install'} has no terminal and runs no sudo. Once, at a terminal on this computer: ${cmd}`);
  say(`Game ports, tailnet only (w8274: inbound UDP ${GAME_PORTS_FIRST}-${GAME_PORTS_LAST} from outside the tailnet dropped; ssh and every other port untouched), in one sudo prompt...`);
  let code = -1;
  try {
    code = await runGamePortsStep('add');
  } catch (e) {
    say(`WARNING: the game ports' step: ${(e as Error).message}`);
  }
  if (code === 0 && gamePortsState() === 'current') {
    say(`Game ports: ${readGamePorts() ?? 'unread'}.`);
    return record();
  }
  say(`WARNING: the game ports' rules were not put in (sudo exit ${code}); the ${update ? 'update' : 'install'} carries on without them. Run later: ${cmd}`);
}

/** w7327 (review w7353): whether the baseline runner's folder is admin-only, read unelevated by System32's PowerShell (baselineFolderPs). */
function baselineFolderHere(dir: string): ReturnType<typeof baselineFolderVerdict> {
  const sys = systemDirectory();
  if (!sys) return { v: 'unread' };
  const r = spawnSync(elevatedTools(sys).powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', baselineFolderPs(dir)], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: stepEnv(sys) });
  return baselineFolderVerdict(r.stdout ?? '');
}

/** w7248: the machine's ProgramData folder, read unelevated from HKLM by System32's PowerShell (READ_LOG_RESOLVE_PS). */
function machineProgramDataHere(): string | undefined {
  const sys = systemDirectory();
  if (!sys) return undefined;
  const r = spawnSync(elevatedTools(sys).powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', READ_LOG_RESOLVE_PS], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: stepEnv(sys) });
  return /^FFW-DIR (.+)$/m.exec(r.stdout ?? '')?.[1]?.trim();
}

/** w7248: the update's baseline runner line (warn only): where it is, what it last did, what it would have run. Never throws. */
function sayBaseline(asks: string | undefined): void {
  try {
    let dir: string | undefined;
    if (isWin) {
      const pd = machineProgramDataHere();
      dir = pd ? baselineDirWin(pd) : undefined;
    } else dir = baselineDir(process.platform);
    say(baselineLine(baselineRunnerState(process.platform, dir), readBaselineStatus(dir), asks));
  } catch (e) {
    say(`Baseline runner (w7248, warn only): could not be read (${(e as Error).message}).`);
  }
}

/**
 * w7025: whether this run can ask for sudo: a terminal of its own (install.sh runs node with no stdin, so the controlling
 * terminal is what sudo would prompt on) and not a worker's shell (an agent elevates nothing). The daemon's link and an ssh
 * update without -t have none.
 */
function sudoAtTerminal(): boolean {
  if (process.env.FF_SESSION_ID || process.env.CLAUDECODE) return false;
  try {
    fs.closeSync(fs.openSync('/dev/tty', 'r'));
    return true;
  } catch {
    return false;
  }
}

/** w7025: the read log's root unit on Linux: listed in root.json once it is current, added in one sudo prompt at a terminal. */
async function linuxReadLogUnit(l: Layout, m: Manifest, service: string, update: boolean): Promise<void> {
  const uid = process.getuid!();
  const unit = unitName(service);
  // w7367: this daemon's own instance (ffw-readlog[-<x>].service); a service with none gets no unit
  const inst = readLogInstanceOf(service);
  if (!inst) return say(`The read log's root unit (w7025, warn only) is not added: ${service} has no instance of it (w7367: the daemon's service is com.fffactory.daemon or com.fffactory.daemon.<name>, lower-case letters, digits and hyphens); the ${update ? 'update' : 'install'} carries on without it.`);
  const helper = readLogHelper();
  const record = () => {
    noteOutside(m, { kind: 'read-log-unit', name: inst.linuxUnit, note: `the read log's helper (w7025, warn only): a root systemd unit running ${LINUX_READ_LOG_HELPER_DIR}/ffreadlog-*.py (a folder only root writes) for this account's daemon (${unit})` });
    writeManifest(l.root, m);
  };
  const state = readLogUnitState(uid, unit, helper.sha);
  if (state === 'current') return record();
  if (!sudoAtTerminal()) {
    say(`The read log's root unit (${inst.linuxUnit}) is ${state === 'missing' ? 'not installed' : 'not this install\'s'}: this ${update ? 'update' : 'install'} has no terminal, and runs no sudo. The read log is off until an update is run at a terminal on this PC (install.sh -- --update --root ${l.root}), which adds it in one sudo prompt.`);
    return;
  }
  say(`The read log's root unit (${inst.linuxUnit}, warn only: it records what workers open outside their folders and refuses nothing), in one sudo prompt...`);
  const code = await runReadLogUnit('add', { uid, unit, helper });
  if (code === 0 && readLogUnitState(uid, unit, helper.sha) === 'current') return record();
  if (m.outside.some((x) => x.kind === 'read-log-unit')) writeManifest(l.root, m);
  say(`WARNING: the read log's root unit was not added (sudo exit ${code}); the ${update ? 'update' : 'install'} carries on without it, and the read log stays off and says why in daemon.log. An update at a terminal asks again.`);
}

/**
 * w6599: whether the installer's FFFactoryReadLog task is registered. w7091 (w7085 L3): not by its name alone, which any
 * account may register a task of: it must run as SYSTEM from the admin-only folder (readLogTaskVerdict). Read unelevated
 * by System32's PowerShell with stepEnv's environment; a read that fails counts as not there (the heal asks again).
 * w7218: and its folder must be admin-only (LothDesktop's inherited ProgramData's rights): drift says which is off.
 */
function readLogTaskThere(): ReadLogVerdict {
  if (!isWin) return { ok: false, why: 'not Windows', drift: 'missing' };
  const sys = systemDirectory();
  if (!sys) return { ok: false, why: 'no System32 folder found', drift: 'missing' };
  const r = spawnSync(elevatedTools(sys).powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', readLogTaskReadPs(READ_LOG_TASK)], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: stepEnv(sys) });
  return readLogTaskVerdict(r.stdout ?? '');
}

/** w7003: the update turns enforce on (its flag, over a daemon.json not on enforce): daemon.json is kept and the file takes it. */
export function machineConfigTurnsOn(config: Record<string, unknown>, f: { machineConfig?: MachineConfigMode }): boolean {
  return f.machineConfig === 'enforce' && machineConfigMode(config.machineConfig) !== 'enforce';
}

/**
 * w6949's enforce stage, before the update writes daemon.json: the file read, its owner checked (only when it would be
 * acted on) and the converge step (shared/machineConfig.ts convergeDaemonConfig). The run's own --machine-config counts.
 * Exported for tests.
 */
export async function machineConfigBefore(
  config: Record<string, unknown>,
  f: { machineConfig?: MachineConfigMode; machineConfigWriters?: MachineConfigMode },
  id: string,
  o: {
    file?: string;
    platform?: NodeJS.Platform;
    trustedSids?: string[];
    /** Tests: the owner check, the writers check and the writers repair (machineConfigOwnerProblem, machineConfigWriters, repairMachineConfigWriters). */
    ownerCheck?: (file: string) => Promise<string | undefined>;
    writersCheck?: (file: string) => Promise<string | undefined>;
    repair?: (file: string) => Promise<string[]>;
  } = {},
): Promise<{ file: string; converge: MachineConfigConverge; writers?: string; repaired?: string[] }> {
  const platform = o.platform ?? process.platform;
  const file = o.file ?? machineConfigPath(platform, process.env, os.homedir());
  const flags = { ...(f.machineConfig ? { machineConfig: f.machineConfig } : {}), ...(f.machineConfigWriters ? { machineConfigWriters: f.machineConfigWriters } : {}) };
  const daemon = Object.keys(flags).length ? { ...config, ...flags } : config;
  const read = readMachineConfigFile(file);
  const fence = workerFenceOf(platform);
  const acted = machineConfigMode(daemon.machineConfig) === 'enforce' && read.state === 'read' && daemon[fence.key] === fence.want;
  const writersCheck = o.writersCheck ?? ((p: string) => machineConfigWriters(p, { platform, trustedSids: o.trustedSids }));
  // w7076, either mode: who else may write the file is said; under machineConfigWriters enforce it holds the file.
  let writers = read.state === 'read' ? await writersCheck(file) : undefined;
  // w7076 enforce: the repair runs before the hold, so a hold never blocks its own fix; held only if still open after it.
  let repaired: string[] | undefined;
  if (acted && machineConfigWritersMode(daemon.machineConfigWriters) === 'enforce' && writers && !writers.startsWith(WRITERS_UNREAD)) {
    repaired = await (o.repair ?? ((p: string) => repairMachineConfigWriters(p, { platform, trustedSids: o.trustedSids })))(file);
    writers = await writersCheck(file);
  }
  const ownerProblem = acted ? await (o.ownerCheck ?? ((p: string) => machineConfigOwnerProblem(p, { platform, trustedSids: o.trustedSids })))(file) : undefined;
  const turnedOn = machineConfigTurnsOn(config, f);
  return { file, converge: convergeDaemonConfig({ daemon, id, platform, read, ownerProblem, writersProblem: writers, turnedOn }), ...(writers ? { writers } : {}), ...(repaired ? { repaired } : {}) };
}

/**
 * w7745 (lothsahn: "We need the installer to handle all of this so that we can just install and every machine updates"), for
 * an update and an install alike: the machine standard's heal turns the machine config to enforce (the w7003 turn-on, so
 * daemon.json is kept and the file takes it, its portal section refilled from the portal), and after the converge raises
 * each switch he approved (shared/machineStandard.ts HEAL) where this machine runs a weaker stage.
 * - This run's own flags win, and a flag that lowers a healed switch is remembered (machineStandardKeep), so the next plain
 *   update leaves it there (w7780 review F1); a flag back to the standard gives it back to the heal.
 * - A turn-on the file holds (its owner, its writers, a Low label, the fence off) writes no enforce: daemon.json keeps its
 *   mode, so the next update turns it on again through the same refill (w7780 review F3).
 * - machineStandard warn (its flag, kept in daemon.json and the file) and a test install heal nothing.
 * `mcFlags`: the run's --machine-config and --machine-config-writers as machineConfigBefore takes them; the answer's mcFlags
 * replace them for planUpdate. `flags`: every switch flag of the run. Exported for tests.
 */
export async function machineStandardBefore(
  given0: Record<string, unknown>,
  mcFlags: { machineConfig?: MachineConfigMode; machineConfigWriters?: MachineConfigMode },
  given: object,
  id: string,
  o: { testInstall: boolean; platform: NodeJS.Platform; worktrees: () => number; before?: Parameters<typeof machineConfigBefore>[3]; fresh?: boolean; owner?: string; install?: { mode: unknown } },
): Promise<{ mc: Awaited<ReturnType<typeof machineConfigBefore>>; mcFlags: { machineConfig?: MachineConfigMode; machineConfigWriters?: MachineConfigMode }; turnedOn: boolean; lines: string[] }> {
  const flags = given as Record<string, unknown>;
  const flag = flags.machineStandard as MachineStandardMode | undefined;
  // w7785 review 1: a fresh install decides the turn-on with the way back a file this machine already has holds
  // (machineStandard warn, a remembered machineConfig), so it never turns enforce on over a file that said no.
  // w7788 review 2: and the daemon.json it writes carries that way back, so the next plain update keeps it too.
  // w7800 review 1: only from a file this machine trusts (freshFileStandard runs the owner and writers checks).
  // w7841 review 1: under machineConfigWriters enforce its writers are repaired first and checked again, as the rebuild
  // does (machineConfigBefore), so a file the rebuild would repair and take keeps its way back too.
  const writersEnforce = machineConfigWritersMode({ ...given0, ...mcFlags }.machineConfigWriters) === 'enforce';
  const config = o.fresh ? { ...(await freshFileStandard(o.before?.file ?? machineConfigPath(o.platform, process.env, os.homedir()), id, { platform: o.platform, ...(o.before ?? {}), writers: writersEnforce, ...(writersEnforce ? { repair: o.before?.repair ?? ((p: string) => repairMachineConfigWriters(p, { platform: o.platform, trustedSids: o.before?.trustedSids })) } : { repair: undefined }) })), ...given0 } : given0;
  const keepBefore = healKeep(config, flags);
  const healPre = machineStandardMode(flag ?? config.machineStandard) === 'heal' && !o.testInstall;
  const turnsOn = healTurnsConfigOn(withKeep(config, keepBefore), { heal: healPre, flag: mcFlags.machineConfig });
  // w7785 review 1: a fresh install (no daemon.json carried) has no settings of its own to keep, so the heal's enforce is
  // the w7001 rebuild, never the w7003 turn-on: a file this machine already has is taken (its machineStandard warn, its
  // remembered lowerings, its choices), not overwritten by the new daemon.json; no file: seeded, as before.
  const rebuild = turnsOn && !!o.fresh;
  const mc = await machineConfigBefore(rebuild ? { ...config, machineConfig: 'enforce' } : config, turnsOn ? { ...mcFlags, machineConfig: 'enforce' } : mcFlags, id, { platform: o.platform, ...(o.before ?? {}) });
  const lines: string[] = [];
  // w7783 review 1: any turn-on (the heal's or --machine-config enforce) empties the file's stale portal section NOW, before
  // the daemon restarts in enforce: that daemon reports the file to the portal, which takes a key it has no agreement on
  // from the file (portalConfigSync), so an old disk guard left there would come back. Not emptied: the turn-on is held.
  // w7788 review 1: a fresh install's rebuild turns enforce on too, over a file warn left stale, so it is emptied the same way.
  // w7795 review 2: and so does an install's explicit --machine-config enforce over no enforce before (a fresh install, or
  // a reinstall whose carried daemon.json is off enforce, w7800 review 3): the flag is in the install's config already, so
  // it is no w7003 turn-on, and it takes the file as the rebuild does.
  const freshTakes = !!o.install && machineConfigMode(o.install.mode) !== 'enforce' && !rebuild && mc.converge.mode === 'enforce' && mc.converge.adopted === undefined && !mc.converge.seeded && !mc.converge.held;
  const turning = (mc.converge.adopted !== undefined || rebuild || freshTakes) && !mc.converge.held;
  const refill = turning ? await refillTurnOnPortal(mc.file, { owner: o.owner, platform: o.platform }) : undefined;
  if (refill?.failed) {
    // Held as convergeDaemonConfig holds: the daemon.json it was given, nothing from the file.
    mc.converge = rebuild || freshTakes
      ? { mode: mc.converge.mode, daemon: { ...config, machineConfig: 'enforce' }, changed: [], held: refill.failed }
      : { ...mc.converge, held: refill.failed, adopted: undefined, base: undefined };
  } else if (refill?.line) lines.push(refill.line);
  let daemon = mc.converge.daemon;
  let out = mcFlags;
  if (refill?.failed && !turnsOn) {
    // An explicit --machine-config enforce: the mode stays as it was too.
    out = { ...mcFlags };
    delete out.machineConfig;
    daemon = { ...daemon };
    // A fresh install has no mode of its own before the flag (its config carries the flag): it stays off enforce.
    // An install's config carries the flag: the mode goes back to the one it had before it (its carried daemon.json's).
    const was = freshTakes ? o.install?.mode : config.machineConfig;
    if (was === undefined) delete daemon.machineConfig;
    else daemon.machineConfig = was;
    lines.push(`Machine config (w7745): the machine config stays ${machineConfigMode(daemon.machineConfig)}: the turn-on to enforce is held (${refill.failed}); the next update tries again.`);
  }
  const heldOn = turnsOn && !!mc.converge.held;
  if (heldOn) {
    // The file is not trusted, so enforce would act on it at the next update with no refill: the mode stays as it was.
    daemon = { ...daemon };
    if (config.machineConfig === undefined) delete daemon.machineConfig;
    else daemon.machineConfig = config.machineConfig;
    lines.push(`Machine standard (w7745, heal): the machine config stays ${machineConfigMode(daemon.machineConfig)}: the turn-on to enforce is held (${mc.converge.held}); the next update tries again.`);
  } else if (turnsOn) out = { ...mcFlags, machineConfig: 'enforce' };
  // Under enforce the file's keep list came in through the converge: this run's flags change it again.
  const keep = healKeep(daemon, flags);
  daemon = withKeep(daemon, keep);
  const heal = machineStandardMode(flag ?? daemon.machineStandard) === 'heal' && !o.testInstall;
  const healed = healToStandard(o.platform as MachinePlatform, daemon, { heal, worktrees: heal ? o.worktrees() : 0, explicit: healExplicit(flags) });
  mc.converge = { ...mc.converge, daemon: { ...healed.daemon, ...(flag ? { machineStandard: flag } : {}) } };
  lines.push(...healLines(healed, turnsOn && !heldOn));
  if (flag) lines.push(`machine standard: ${flag}`);
  // w7788 review 2: a run that ends off enforce writes nothing to the file (machineConfigWrite), so the way back it holds
  // (machineStandard, machineStandardKeep: a --machine-config warn lowering) is recorded in the file now, where a later
  // fresh install reads it (freshFileStandard) instead of turning enforce on again.
  const ends = machineConfigMode(out.machineConfig ?? mc.converge.daemon.machineConfig);
  if (ends !== 'enforce' && !mc.converge.held && !o.testInstall) {
    // w7795 review 1: only into a file this machine trusts (its owner, who else may write it), as every other write of it.
    const way = await recordWayBack(mc.file, id, mc.converge.daemon, { owner: o.owner, platform: o.platform, trustedSids: o.before?.trustedSids, ownerCheck: o.before?.ownerCheck, writersCheck: o.before?.writersCheck });
    if (way) lines.push(way);
  }
  return { mc, mcFlags: out, turnedOn: turnsOn && !heldOn, lines };
}

/**
 * w7788 review 2: the way back daemon.json holds (machineStandard, machineStandardKeep) written into this machine's file's
 * daemon section when it differs there, the rest of the file as it is; no file, another machine's or one that does not read:
 * nothing. The line to say, if any. Exported for tests.
 */
export async function recordWayBack(
  file: string,
  id: string,
  daemon: Record<string, unknown>,
  o: { owner?: string; platform?: NodeJS.Platform; give?: typeof giveMachineConfigFile; trustedSids?: string[]; ownerCheck?: (file: string) => Promise<string | undefined>; writersCheck?: (file: string) => Promise<string | undefined> } = {},
): Promise<string | undefined> {
  const platform = o.platform ?? process.platform;
  const now = readMachineConfigFile(file);
  if (now.state !== 'read') return undefined;
  const p = parseMachineConfig(now.text);
  if (!('config' in p) || p.config.id.toLowerCase() !== id.toLowerCase()) return undefined;
  const d = { ...(p.config.daemon as Record<string, unknown>) };
  const keys = ['machineStandard', 'machineStandardKeep'];
  if (keys.every((k) => JSON.stringify(d[k]) === JSON.stringify(daemon[k]))) return undefined;
  for (const k of keys) {
    if (daemon[k] === undefined) delete d[k];
    else d[k] = daemon[k];
  }
  // w7795 review 1: warn checks neither the owner nor the writers, and this write (then the give-back) would make a file
  // another account planted look trusted to the next enforce run. Not trusted (or not known to be): not written.
  const untrusted = await machineConfigUntrusted(file, { ...o, platform });
  if (untrusted) return `WARNING: machine standard (w7745): ${file} is not trusted (${untrusted}), so the way back is not recorded in it; a later fresh install may turn enforce on again.`;
  try {
    writeMachineConfigFile(file, { ...p.config, daemon: d }, { expect: now.text });
  } catch (e) {
    return `WARNING: machine standard (w7745): ${file} could not record the way back (${(e as Error).message.split(/\r?\n/)[0]}), so a later fresh install may turn enforce on again.`;
  }
  const gave = await (o.give ?? giveMachineConfigFile)(file, o.owner, platform);
  const said = keys.map((k) => `${k} ${daemon[k] === undefined ? 'unset' : JSON.stringify(daemon[k])}`).join(', ');
  return `Machine standard (w7745): ${file} records the way back (${said}), so a later fresh install keeps it${gave.length ? `; WARNING: ${gave.join('; ')}` : ''}.`;
}

/**
 * w7795 review 1, w7800 review 1: why a machine config file is not trusted (its owner, who else may write it), checked in
 * warn too; nothing when it is. `writers: false` leaves the writers check out (w7826 review 1: freshFileStandard under
 * machineConfigWriters warn, where the converge acts on such a file too). `repair`: a writers problem is repaired and
 * checked again before it counts, as machineConfigBefore does under enforce (w7841 review 1: freshFileStandard); without it
 * (recordWayBack) a writers problem is refused as found.
 */
async function machineConfigUntrusted(file: string, o: { platform: NodeJS.Platform; trustedSids?: string[]; ownerCheck?: (file: string) => Promise<string | undefined>; writersCheck?: (file: string) => Promise<string | undefined>; writers?: boolean; repair?: (file: string) => Promise<string[]> }): Promise<string | undefined> {
  const owner = await (o.ownerCheck ?? ((f: string) => machineConfigOwnerProblem(f, { platform: o.platform, trustedSids: o.trustedSids })))(file);
  if (owner || o.writers === false) return owner;
  const check = o.writersCheck ?? ((f: string) => machineConfigWriters(f, { platform: o.platform, trustedSids: o.trustedSids }));
  const writers = await check(file);
  if (!writers || !o.repair || writers.startsWith(WRITERS_UNREAD)) return writers;
  await o.repair(file);
  return await check(file);
}

/**
 * w7785 review 1: the way back a machine config file for this machine holds (machineStandard, machineStandardKeep), for a
 * fresh install; nothing when there is no such file. Only these two keys are read. They decide whether the heal turns
 * enforce on and which switches it raises, and they go into daemon.json, so a file this machine does not trust is not read
 * at all (w7800 review 1). Trusted means what the converge acts on (w7826 review 1): its owner always, who else may write
 * it only under machineConfigWriters enforce. Under warn the rebuild takes such a file whole (w7076: said, not held), so
 * refusing only its way back would drop a recorded warn and still take the same keys from it.
 */
async function freshFileStandard(file: string, id: string, o: Parameters<typeof machineConfigUntrusted>[1]): Promise<Record<string, unknown>> {
  const r = readMachineConfigFile(file);
  if (r.state !== 'read') return {};
  if (await machineConfigUntrusted(file, o)) return {};
  const p = parseMachineConfig(r.text);
  if (!('config' in p) || p.config.id.toLowerCase() !== id.toLowerCase()) return {};
  const d = p.config.daemon as Record<string, unknown>;
  return { ...(d.machineStandard !== undefined ? { machineStandard: d.machineStandard } : {}), ...(d.machineStandardKeep !== undefined ? { machineStandardKeep: d.machineStandardKeep } : {}) };
}

/** w7002 re-review P1-A: the machine config file given to the daemon's task user (owner and Modify), Windows with an owner only; the problems, none when it was given. Exported for tests. */
export async function giveMachineConfigFile(file: string, owner: string | undefined, platform: NodeJS.Platform): Promise<string[]> {
  if (!owner || platform !== 'win32') return [];
  const r = await exec('icacls', [file, '/setowner', owner, '/C', '/Q']);
  const g = r.code === 0 ? await exec('icacls', [file, '/grant', `${owner}:(M)`, '/C', '/Q']) : r;
  return g.code === 0 ? [] : [`${file} could not be given to ${owner} (${(g.stderr || g.stdout).trim().split(/\r?\n/)[0]}), so its daemon cannot write the portal's values into it`];
}

/**
 * w7783 review 1: the turn-on's refill, written before the daemon restarts. The file (already checked: its owner, writers and
 * id, or the converge would hold it) keeps its daemon section and loses its portal section, so the restarted daemon reports no
 * stale portal value and the portal's values of today fill it (portalConfigSync toFile). A file whose portal section is already
 * empty is left alone. `failed`: the file was not emptied, so the turn-on must be held. Exported for tests.
 */
export async function refillTurnOnPortal(file: string, o: { owner?: string; platform?: NodeJS.Platform; give?: typeof giveMachineConfigFile } = {}): Promise<{ line?: string; failed?: string; gave?: string[] }> {
  const now = readMachineConfigFile(file);
  if (now.state === 'missing') return {};
  if (now.state === 'unreadable') return { failed: `its stale portal section could not be emptied: the file could not be read again (${now.reason.split(/\r?\n/)[0]})` };
  const p = parseMachineConfig(now.text);
  if (!('config' in p)) return { failed: `its stale portal section could not be emptied: the file does not read now (${p.error})` };
  const stale = Object.keys(p.config.portal ?? {});
  if (!stale.length) return {};
  try {
    writeMachineConfigFile(file, { ...p.config, portal: {} }, { expect: now.text });
  } catch (e) {
    return { failed: `its stale portal section could not be emptied (${(e as Error).message.split(/\r?\n/)[0]})` };
  }
  // w7785 review 2: an elevated Windows run made the file Administrators'; it goes back to the daemon's user at once, as the
  // final write does, so a turn-on that is not seen through never leaves a file its daemon and the next update cannot write.
  const gave = await (o.give ?? giveMachineConfigFile)(file, o.owner, o.platform ?? process.platform);
  if (gave.length) return { failed: `its stale portal section was emptied, but ${gave.join('; ')}`, gave };
  return { line: `Machine config (w7745): turning enforce on, so ${file}'s old portal section (${stale.sort().join(', ')}) is emptied before the daemon restarts; the portal's values of today fill it.` };
}

/**
 * w7001, a fresh install or a reinstall (docs/machine-config.md): the settings it writes daemon.json from (a reinstall's
 * carried daemon.json, else none), with this run's --machine-config and --worker-fence, go through the same step and checks
 * an update makes (machineConfigBefore). Enforce, the file acted on: the install writes its chosen keys. The fence comes only
 * from the flag or the carried daemon.json, never the file; warn changes nothing (machineConfigSay reports the drift after).
 * `plain` is what the install writes without the file, for the put-back. Exported for tests.
 */
export async function installMachineConfig(o: InstallOptions, id: string, x: { platform?: NodeJS.Platform; l: Layout }): Promise<{ file: string; converge: MachineConfigConverge; plain: Record<string, unknown>; plainUnitySlotsDir?: string }> {
  const platform = x.platform ?? process.platform;
  const plain = applyWorkerFence({ ...(o.carry ?? {}), ...(o.machineConfig ? { machineConfig: o.machineConfig } : {}), ...(o.machineConfigWriters ? { machineConfigWriters: o.machineConfigWriters } : {}) }, o.workerFence, platform);
  // w7745: an install heals as an update does (machineStandardBefore), so a plain install brings a machine to the standard.
  const ms = await machineStandardBefore(plain, o.machineConfig ? { machineConfig: o.machineConfig } : {}, o, id, { testInstall: !!o.noCleanup, platform, worktrees: () => mainCloneWorktrees(x.l.repo).length, before: { trustedSids: await machineConfigTrustedSids(undefined, o.owner, platform), ...(o.machineConfigFile ? { file: o.machineConfigFile } : {}) }, fresh: !o.carry, install: { mode: o.carry?.machineConfig }, ...(o.owner ? { owner: o.owner } : {}) });
  const mc = ms.mc;
  for (const line of machineConfigBeforeLines(mc)) say(line.replace('the daemon.json before is kept until the update is seen through', 'the daemon.json without them comes back if the daemon does not connect'));
  for (const line of ms.lines) say(line);
  // daemonJson reads voice from the daemon.json in place when the carry has none (existingVoice): the put-back's voice is
  // the one from before the file, so it is kept here, before the install writes daemon.json.
  const back = 'voice' in plain ? plain : { ...plain, voice: existingVoice(x.l) };
  const plainUnitySlotsDir = o.unitySlotsDir;
  o.carry = mc.converge.daemon;
  // daemonJson writes unitySlotsDir from the options, never the carry (planUpdate lifts it from a converged daemon.json
  // the same way): the run's own --unity-slots-dir wins over the file, as an update's flags do.
  if (!o.unitySlotsDir && typeof mc.converge.daemon.unitySlotsDir === 'string') o.unitySlotsDir = mc.converge.daemon.unitySlotsDir;
  return { ...mc, plain: back, plainUnitySlotsDir };
}

/** w7001's put-back: daemon.json as the install writes it without the file's values, with machineConfig warn. Exported for tests. */
export function installMachineConfigPutBack(o: InstallOptions, l: Layout, id: string, claude: string | undefined, mc: { file: string; plain: Record<string, unknown>; plainUnitySlotsDir?: string }, why: string): string[] {
  const text = JSON.stringify(daemonJson({ ...o, unitySlotsDir: mc.plainUnitySlotsDir, carry: { ...mc.plain, machineConfig: 'warn' } }, l, id, claude), null, 2);
  // In place: writeFileSync keeps an existing file's ACL on Windows and its mode on Unix (0o600 applies to a new file only).
  fs.writeFileSync(path.join(l.daemon, 'daemon.json'), text, { mode: 0o600 });
  return [`WARNING: machine config (w7001, enforce): the values taken from ${mc.file} are put back out of daemon.json (${why}): it is as the install writes it without them, with machineConfig warn. The file is left as it was: fix it if needed, then set machine_update machine_config enforce again.`];
}

/** Waits up to 90 s for the portal to see this machine online, as the install's last step. */
async function portalSeesIt(o: InstallOptions, id: string): Promise<boolean> {
  const p = new Progress();
  for (let i = 0; i < 45; i++) {
    const w = await whoami(o.portalUrl, o.token);
    if (w.ok && w.me.online) {
      p.done(`The portal sees ${id} online${w.me.root ? ` with root ${w.me.root}` : ''}.`);
      return true;
    }
    p.update(`waiting for the daemon to connect to ${o.portalUrl} (${i * 2}s)`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  p.done('The daemon has not connected yet.');
  return false;
}

/**
 * Whether the update keeps daemon.json.machine-config-before, the put-back of an update not seen through: when it took
 * values from the file, and when it turns enforce on (w7003 review P2: a failed turn-on goes back to warn, or the next
 * update, already on enforce, would take the stale file it never wrote). Exported for tests.
 */
export function machineConfigKeepsBefore(c: MachineConfigConverge): boolean {
  return c.changed.length > 0 || c.adopted !== undefined;
}

/** What the update says before it installs: what the file changed, or why it was held. Exported for tests. */
export function machineConfigBeforeLines(mc: { file: string; converge: MachineConfigConverge; writers?: string; repaired?: string[] }): string[] {
  const c = mc.converge;
  const enforced = c.mode === 'enforce' && machineConfigWritersMode(c.daemon.machineConfigWriters) === 'enforce';
  const unread = mc.writers?.startsWith(WRITERS_UNREAD);
  // w7076: warn says them and takes the values; enforce says the repair it ran, then the hold (which names them) or the act.
  const warnLine = unread
    ? `WARNING: machine config (w7076, warn only): who else can write ${mc.file} could not be read${mc.writers!.slice(WRITERS_UNREAD.length)}. Its values are taken as before.`
    : `WARNING: machine config (w7076, warn only): others can write ${mc.file}: ${mc.writers}. Its values are taken as before; an enforcing update closes it to them when it writes the file.`;
  const writers = !mc.writers ? [] : !enforced ? [warnLine] : c.held === writersWords(mc.writers) ? [] : [`WARNING: machine config (w7076, enforce): ${writersWords(mc.writers).replace('the file', mc.file)}.`];
  if (c.mode !== 'enforce') return writers;
  return [...(mc.repaired ?? []), ...writers, ...machineConfigActLines(mc)];
}

function machineConfigActLines(mc: { file: string; converge: MachineConfigConverge; writers?: string }): string[] {
  const c = mc.converge;
  // w7076: a hold for the file's writers names its own way back, machine_config_writers warn (its values then taken as in warn).
  const forWriters = !!mc.writers && c.held === writersWords(mc.writers);
  if (c.held && forWriters) return [`WARNING: machine config (w7076, enforce): ${mc.file} held for its writers, not acted on: ${c.held}${mc.writers!.startsWith(WRITERS_UNREAD) ? '' : ', still after its repair'}. daemon.json is kept as it was; fix the file's permissions, or set machine_update machine_config_writers warn (its values are then taken, the writers only said).`];
  if (c.held) return [`WARNING: machine config (w6949, enforce): ${mc.file} not acted on: ${c.held}. daemon.json is kept as it was; fix or remove the file, or set machine_update machine_config warn.`];
  if (c.adopted) {
    if (!c.adopted.length) return [`Machine config (w6949, enforce): turned on; daemon.json already matches ${mc.file}, and its portal values are taken afresh from the portal (w7745).`];
    return [`Machine config (w6949, enforce): turned on, so daemon.json is kept and ${mc.file} takes its ${c.adopted.length} value(s) the file differs on (w7003), and its portal values are taken afresh from the portal (w7745):`, ...c.adopted.map((x) => `  ${x}`)];
  }
  const kept = (c.kept ?? []).map((x) => `Machine config (w6949, enforce): ${x}.`);
  if (!c.changed.length) return [`Machine config (w6949, enforce): daemon.json already matches ${mc.file}${kept.length ? ' but for its fence' : ''}.`, ...kept];
  return [`Machine config (w6949, enforce): daemon.json takes ${c.changed.length} value(s) from ${mc.file} (the daemon.json before is kept until the update is seen through):`, ...c.changed.map((x) => `  ${x}`), ...kept];
}

/**
 * After the update wrote daemon.json, an enforcing run writes the file from it (seeding one where there was none), so a
 * flag this run set is in the file and the next update keeps it. Held or warn: nothing is written. The portal section is
 * the daemon's to write (w7002 enforce): it is read again just before the write, so a person's portal change the restarted
 * daemon wrote meanwhile is kept, never the one read before the restart (w7002 review P1-1). A file changed since is
 * checked again first (another account may have written it); one that fails the check is not written. Exported for tests.
 */
export async function machineConfigWrite(file: string, c: MachineConfigConverge, after: Record<string, unknown>, o: { platform?: NodeJS.Platform; trustedSids?: string[]; ownerCheck?: (file: string) => Promise<string | undefined>; owner?: string; repair?: (file: string) => Promise<string[]>; beforeRename?: () => void; heal?: boolean } = {}): Promise<string[]> {
  if (c.mode !== 'enforce' || c.held || !c.base) return [];
  // w7080: a portal write the daemon makes between this read and the rename is never lost: the write is refused then
  // (writeMachineConfigFile `expect`) and made again from the file as it is, up to three times.
  for (let attempt = 1; ; attempt++) {
    const out = await machineConfigWriteOnce(file, c, after, o);
    if (out !== 'raced') return turnOnUnwritten(c, file, out);
    if (attempt >= 3) return turnOnUnwritten(c, file, [`WARNING: machine config (w6949, enforce): ${file} was not written: it kept changing while the update wrote it (3 tries); daemon.json stays as the update wrote it.`]);
  }
}

/** w7003 review P3: a turn-on whose file was not written leaves enforce on over the stale file, which the next update takes. */
function turnOnUnwritten(c: MachineConfigConverge, file: string, out: string[]): string[] {
  if (!c.adopted?.length || !out[0]?.startsWith('WARNING')) return out;
  return [...out, `WARNING: machine config (w7003): enforce is on, but ${file} still differs from daemon.json on ${c.adopted.length} value(s); the next update takes the file as it is and would undo them. Fix the file, or set machine_update machine_config warn and turn enforce on again.`];
}

async function machineConfigWriteOnce(file: string, c: MachineConfigConverge, after: Record<string, unknown>, o: { platform?: NodeJS.Platform; trustedSids?: string[]; ownerCheck?: (file: string) => Promise<string | undefined>; owner?: string; repair?: (file: string) => Promise<string[]>; beforeRename?: () => void; heal?: boolean }): Promise<string[] | 'raced'> {
  let base = c.base!;
  const now = readMachineConfigFile(file);
  if (now.state === 'unreadable') return [`WARNING: machine config (w6949, enforce): ${file} was not written: it could not be read again before the write (${now.reason.split(/\r?\n/)[0]}).`];
  if (now.state === 'read') {
    const p = parseMachineConfig(now.text);
    if (!('config' in p)) return [`WARNING: machine config (w6949, enforce): ${file} was not written: it changed during the update and does not read now (${p.error}).`];
    if (JSON.stringify(p.config.portal ?? {}) !== JSON.stringify(base.portal ?? {})) {
      const problem = await (o.ownerCheck ?? ((f: string) => machineConfigOwnerProblem(f, { platform: o.platform, trustedSids: o.trustedSids })))(file);
      if (problem) return [`WARNING: machine config (w6949, enforce): ${file} was not written: it changed during the update and is not trusted now (${problem}).`];
      base = { ...base, portal: p.config.portal };
    }
  }
  // w7745 (lothsahn, 2026-12-03: "Yes, turn both on everywhere through the installer."): the portal settings the heal
  // raises go into the file's portal section, which the portal takes (portalConfigSync); unset ones only, so a value the
  // portal wrote there stays. On the file as it is now, so a race retries with the heal again.
  const portalHeal = o.heal ? healPortalToStandard((o.platform ?? process.platform) as MachinePlatform, base.portal, { heal: true }) : undefined;
  if (portalHeal?.raised.length) base = { ...base, portal: portalHeal.portal ?? {} };
  const { config, secretOnly } = machineConfigAfter(base, after);
  let wrote: boolean;
  try {
    o.beforeRename?.();
    wrote = writeMachineConfigFile(file, config, { always: c.seeded, expect: now.state === 'read' ? now.text : null });
  } catch (e) {
    if (e instanceof MachineConfigRaced) return 'raced';
    return [`WARNING: machine config (w6949, enforce): ${file} was not written (${(e as Error).message.split(/\r?\n/)[0]}); daemon.json stays as the update wrote it.`];
  }
  const out = [wrote ? `Machine config (w6949, enforce): ${file} written from daemon.json as the update left it.` : `Machine config (w6949, enforce): ${file} already holds daemon.json as the update left it; not rewritten.`];
  if (wrote && portalHeal?.raised.length) out.push(`Machine standard (w7745, heal): raised ${portalHeal.raised.length} portal setting(s) in the file to the machine standard (lothsahn's go of 2026-12-03; slot repos: the w7745 brief), which the portal takes from it: ${portalHeal.raised.join('; ')}.`);
  // w7076: nobody but its owner, administrators and SYSTEM (root) may write it or its folder; the give below comes after.
  out.push(...(await (o.repair ?? ((f: string) => repairMachineConfigWriters(f, { platform: o.platform, trustedSids: o.trustedSids })))(file)));
  // w7002 re-review P1-A: a file an elevated run writes is Administrators' and %ProgramData%'s Users have read and add-file
  // there, no delete-child (measured on BEAST), so the daemon could never replace it with a person's portal change: the
  // task's user gets it, and Modify on it, as giveTo does for the rest of what an elevated run makes.
  for (const w of await giveMachineConfigFile(file, o.owner, o.platform ?? process.platform)) out.push(`WARNING: machine config (w7002): ${w}.`);
  if (secretOnly.length) out.push(`Machine config (w6949): ${secretOnly.join(', ')} hold(s) a secret-looking key, so they stay in daemon.json only (secrets never go in the file).`);
  return out;
}

/**
 * Where daemon.json is off this machine's config (w6949, warn stage; docs/machine-config.md): said after an install,
 * update or tools run, and nothing is changed. A report, never a verdict: whatever it meets, the run goes on.
 */
function machineConfigSay(l: Layout) {
  try {
    say(machineConfigUpdateLine(readMachineConfigReport({ configFile: path.join(l.daemon, 'daemon.json'), root: l.root, home: os.homedir() })));
  } catch (e) {
    say(`Machine config (w6949): not read (${(e as Error).message}); nothing was changed.`);
  }
  standardSay(l);
}

/**
 * Where this machine's daemon.json is off its OS's standard (w7745, warn only; docs/machine-config.md "The standard
 * (w7745)"): said after an install, update or tools run. Nothing is changed; a stronger stage it never ran says
 * "needs a go" (lothsahn's lockout rule). The portal's own settings are judged by list_machines, not here.
 */
function standardSay(l: Layout) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(l.daemon, 'daemon.json'), 'utf8')) as Record<string, unknown>;
    const os_ = process.platform as MachinePlatform;
    const line = standardLine(standardGaps(os_, featureFlags(cfg, { root: l.root, home: os.homedir() }), undefined, typeof cfg.id === 'string' ? cfg.id : undefined));
    say(line ? `WARNING: machine standard (w7745): off the ${os_} standard: ${line}. Only the switches lothsahn approved are healed (machineStandard heal); the rest are reported.` : 'Machine standard (w7745): daemon.json is on the standard.');
  } catch (e) {
    say(`Machine standard (w7745): not read (${(e as Error).message}); nothing was changed.`);
  }
}

/**
 * The install's firewall rules, checked on every tools rollout and made again when one is missing (w1742). A daemon update
 * runs without administrator rights and skips firewall.ps1, so the agent node's rule (new in #517) never reached
 * lothdesktop or BEAST, and a slot rule lost after a root move stays lost while root.json still lists its group. The
 * tools run comes over the portal's ssh, elevated on an administrator's computer (administrators_authorized_keys,
 * w568), so it can run the step itself; otherwise it says what is missing, never a prompt nobody answers.
 */
export async function firewallRepair(l: Layout, m: Manifest, heal: HelperHealSetting = helperHealSetting(undefined)) {
  const slots = Array.from({ length: m.slots }, (_, i) => [0, 1].map((p) => path.join(l.players, `slot${i + 1}-${p}`, 'player', 'finalfactory.exe'))).flat();
  const node = agentNodeExe(l.root);
  const ffu = ffuServerExes(l.root);
  const exes = [...slots, ...(fs.existsSync(node) ? [node] : []), ...ffu];
  const raw = await ps('reading the firewall rules', firewallCheckScript(exes, l.tmp, [...(fs.existsSync(node) ? [node] : []), ...ffu]), 2 * 60_000).catch((e) => `${(e as Error).message}`);
  const seen = parseFirewallCheck(raw);
  // w5581: the reason goes with it (the error, or the last lines it printed), so a failed read can be put right from the log.
  if (!seen) return say(`WARNING: Windows Firewall: could not read the rules, so they were not checked (${raw.trim().split('\n').slice(-4).join(' | ').slice(0, 400) || 'no output'}).`);
  // w6913 (lothsahn: "Close it to tailscale on all workers now"): a rule that lets the agent node or ffu-server in from
  // outside the tailnet is off the baseline like a missing one, and is made again tailnet only (its warning says
  // "Windows Firewall", so the rollout's elevated rerun, machineRollout.publishTools, makes it). A rule whose addresses
  // could not be read is not counted as wide. The connections from outside the tailnet it cuts off are named.
  const wideRead = seen.wide.filter((w) => !seen.from.some((x) => x.toLowerCase().startsWith(`${w.toLowerCase()} unread`)));
  // warn or off (w6913 fourth review): a rule whose addresses could not be read may be open, so it holds the rebuild too.
  const wideOrUnread = seen.wide;
  // helper_heal warn or off (BEAST under Ben's hold): a wide rule is only reported, in words that do not say "Windows
  // Firewall", so the rollout's elevated rerun does not narrow it; on (the default) makes it again tailnet only.
  // A rebuild (firewall.ps1) always makes the node's rule tailnet only, so with a wide rule on such a machine nothing is
  // rebuilt, even for a missing or stale rule beside it (w6913 third review): the whole finding is reported, not acted on.
  if (heal !== 'on' && wideOrUnread.length) {
    if (heal === 'off') return;
    const rest = [...(seen.missing.length ? [`no allow rule for ${seen.missing.join(', ')}`] : []), ...(seen.stale ? [`${seen.stale} rule(s) earlier prompts left under ${l.tmp}`] : [])];
    return say(`WARNING: tailnet-only rule (w6913, helper_heal ${heal}, nothing changed): ${wideOrUnread.join(', ')} reachable from outside the tailnet or not read${rest.length ? `; also ${rest.join('; ')}` : ''}. A rebuild would narrow it, so none is made while helper_heal is ${heal}.`);
  }
  // The slot and editor rules (w6948): firewall.ps1 makes them from the tailnet and the home network, so a rebuild narrows
  // any of them still open to any address. This read does not check their addresses; the helper baseline's read does,
  // and its hold is the update's (warnHoldsFirewall), so a warn or off tools run rebuilds nothing while one is open.
  const held = heal !== 'on' ? warnHoldsFirewall(true, heal, await helperDriftNow(l, m)) : undefined;
  if (held) {
    if (heal === 'off') return;
    return say(`WARNING: player or editor rule (w6948, nothing changed): ${held}. machine_update helper_heal on makes them.`);
  }
  const wide = wideRead;
  if (!seen.missing.length && !seen.stale && !wide.length) return say(`Windows Firewall: the rules for the ${slots.length} player folders${exes.includes(node) ? ', the agent node (tailnet only)' : ''} and ffu-server in the ${ffu.length / 3} ffu slots are there.`);
  const outsiders = [...seen.peers, ...seen.peersUnknown.filter((p) => wide.some((w) => p.endsWith(` ${w}`))).map((p) => `could not see (${p})`)];
  const what = [
    ...(seen.missing.length ? [`no allow rule for ${seen.missing.join(', ')}`] : []),
    ...(wide.length ? [`${wide.join(', ')} reachable from outside the tailnet (connections from outside it now: ${outsiders.join(', ') || 'none'})`] : []),
    ...(seen.stale ? [`${seen.stale} rule(s) earlier prompts left under ${l.tmp}`] : []),
  ].join('; ');
  if (!elevated()) return say(`WARNING: Windows Firewall: ${what}. This session is not elevated; an elevated tools run or update (the portal's ssh, ops_worker machine_update) makes them.`);
  try {
    say(`Windows Firewall: ${what}; making the install's rules again.`);
    const editors = unityEditors(undefined, undefined, undefined, editorWhere(l.daemon));
    say((await elevatedSteps([{ kind: 'firewall', args: firewallArgs('add', l, m.slots, editors, m.firewallSuffix) }], { root: l.root, strict: true })).trim());
    // Everything firewall.ps1 makes is listed, as the install lists it (w6913 fourth review), so the uninstall removes it all.
    recordFirewallGroups(l, m, m.slots, editors, m.firewallSuffix);
  } catch (e) {
    say(`WARNING: Windows Firewall: ${what}, and making them failed: ${(e as Error).message}`);
  }
}

/** Lists in root.json the groups (and the slot config) firewall.ps1 add makes, as the install and the tools repair both make them. */
function recordFirewallGroups(l: Layout, m: Manifest, slots: number, editors: string[], suffix: string | undefined) {
  const sfx = suffix ? ` ${suffix}` : '';
  noteOutside(m, { kind: 'firewall-group', name: SLOT_GROUP + sfx, note: `${slots} sandboxes' player folders (slot1-0..slot${slots}-1) under ${l.players}` });
  if (editors.length) noteOutside(m, { kind: 'firewall-group', name: UNITY_GROUP + sfx, note: editors.join('; ') });
  noteOutside(m, { kind: 'firewall-group', name: NODE_GROUP + sfx, note: agentNodeExe(l.root) });
  noteOutside(m, { kind: 'firewall-group', name: FFU_SERVER_GROUP + sfx, note: ffuNote(l.root) });
  if (!suffix) noteOutside(m, { kind: 'file', name: path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'FinalFactory', 'player-slots.json'), note: 'the slot root for scripts outside the daemon' });
  writeManifest(l.root, m);
}

/**
 * The groups whose rules only firewall.ps1 makes (w6913 sixth review): the agent node's and ffu-server's. The slot and Unity
 * groups share their names with the game repo's lab script (scripts/nightly/setup_player_slot_firewall.ps1), so their
 * rules alone never show that this install made anything. firewall.ps1 empties all four groups first and makes the slot
 * rules before the node's, so a rule in either of these means its run got that far and the others are its own. Exported for tests.
 */
export function installOnlyGroups(suffix: string | undefined): string[] {
  const sfx = suffix ? ` ${suffix}` : '';
  return [NODE_GROUP + sfx, FFU_SERVER_GROUP + sfx];
}

/** How many rules installOnlyGroups hold, read unelevated; undefined when the read fails. */
async function firewallGroupsPresent(suffix: string | undefined): Promise<number | undefined> {
  const names = installOnlyGroups(suffix).map((g) => `'${g.replace(/'/g, "''")}'`).join(', ');
  const out = await ps('reading the install\'s firewall groups', `$n = 0; foreach ($g in @(${names})) { $n += @(Get-NetFirewallRule -Group $g -ErrorAction SilentlyContinue).Count }; "groups=$n"`, 60_000).catch(() => '');
  const n = /groups=(\d+)/.exec(out)?.[1];
  return n === undefined ? undefined : Number(n);
}

/** root.json's note for the ffu-server group (w5442). */
const ffuNote = (root: string) => `ffu-server in ${ffuServerExes(root).length / 3} ffu slots' targets and bin folders under ${path.join(root, 'ffu-sandboxes')}, from Tailscale only`;

export const NIGHTLY_TASK = 'ff-nightly-e2e';

/**
 * w577: the nightly lab's schedule names its root on its command line (FF_NIGHTLY_ROOT=... bash <root>/FinalFactory/...),
 * so a root move leaves it where it was: after w513, lothdesktop's task still ran its old root, which had been deleted.
 * The line to say when the task's definition (schtasks /xml) does not name this root's nightly/, in either path form;
 * undefined when it does or there is no task. Exported for tests.
 */
export function nightlyTaskProblem(definition: string | undefined, nightly: string): string | undefined {
  if (!definition?.trim()) return undefined;
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const want = norm(nightly);
  const drive = /^([a-z]):\/(.*)$/.exec(want);
  const forms = drive ? [want, `/${drive[1]}/${drive[2]}`] : [want];
  const d = norm(definition);
  if (forms.some((f) => d.includes(f))) return undefined;
  const ran = /<Arguments>([^<]*)<\/Arguments>/.exec(definition)?.[1]?.replace(/&quot;/g, '"').trim();
  return `The nightly lab's task ${NIGHTLY_TASK} does not run from ${nightly}${ran ? ` (it runs: ${ran})` : ''}. Re-point it from any game checkout: FF_NIGHTLY_ROOT="${nightly}" bash scripts/nightly/install_schedule.sh (it makes the nightly checkout there and replaces the task).`;
}

/** Say whether the nightly lab's task follows this root (Windows; the M3's LaunchAgent moves with its own runbook). */
async function nightlyTaskCheck(l: Layout) {
  if (!isWin) return;
  const r = await exec('schtasks', ['/query', '/tn', NIGHTLY_TASK, '/xml'], { timeoutMs: 30_000 });
  if (r.code !== 0) return; // no nightly lab on this machine
  const problem = nightlyTaskProblem(r.stdout, l.nightly);
  say(problem ? `\nWARNING: ${problem}` : `The nightly lab's task ${NIGHTLY_TASK} runs from ${l.nightly}.`);
}

function summary(l: Layout, m: Manifest) {
  say(`\nInstalled. Root ${l.root} (root.json lists what lives outside it):`);
  for (const o of m.outside) say(`- ${o.kind} ${o.name}${o.note ? ` (${o.note})` : ''}`);
  say(`Check it any time: node scripts/worker/worker.ts check --root "${l.root}"`);
}

// ---------------------------------------------------------------- uninstall

export interface SandboxRisk {
  sandbox: string;
  unpushed: string[];
  dirty: string[];
}

/** Commits on a sandbox's branch that no remote has, and its uncommitted files. Exported for tests. */
export async function sandboxRisks(sandboxesDir: string): Promise<SandboxRisk[]> {
  const out: SandboxRisk[] = [];
  if (!fs.existsSync(sandboxesDir)) return out;
  // w5924: the clones a worker made in a light agent folder (agent-work/agentN): the folder itself or up to 3 levels down,
  // found by the same scan the daemon runs before it deletes one (scanRepos). A folder it could not search to the end is a
  // risk too (w6031): a clone may sit in it.
  const lightDir = path.join(sandboxesDir, LIGHT_DIR);
  const repos: [string, string][] = fs.readdirSync(sandboxesDir).filter((n) => n !== LIGHT_DIR).map((n) => [n, path.join(sandboxesDir, n)]);
  const scan = scanRepos(lightDir, 4);
  const rel = (p: string) => path.relative(sandboxesDir, p).split(path.sep).join('/');
  for (const repo of scan.repos) repos.push([rel(repo), repo]);
  for (const d of scan.unsure) out.push({ sandbox: rel(d), unpushed: ['(not searched to the end for clones: too deep or unreadable; check it by hand)'], dirty: [] });
  for (const [name, dir] of repos) {
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    // A slot repo (w5614, its .git a folder) holds its other branches and its stash itself, not in the kept clone.
    const slot = fs.statSync(path.join(dir, '.git')).isDirectory();
    const riskEnv = { ...process.env, ...NO_GIT_REWRITES };
    const log = await exec('git', ['-C', dir, 'log', '--oneline', '--no-decorate', ...(slot ? ['HEAD', '--branches'] : ['HEAD']), '--not', '--remotes', '--'], { env: riskEnv });
    const status = await exec('git', ['-C', dir, 'status', '--porcelain=v1', '--untracked-files=normal'], { env: riskEnv });
    const unpushed = log.code === 0 ? log.stdout.split('\n').filter(Boolean) : [`(git log failed: ${log.stderr.trim().slice(0, 200)})`];
    if (slot) {
      const stash = await exec('git', ['-C', dir, 'stash', 'list'], { env: riskEnv });
      if (stash.code === 0) unpushed.push(...stash.stdout.split('\n').filter(Boolean).map((l) => `(stash, in this sandbox only) ${l}`));
    }
    const dirty = status.code === 0 ? status.stdout.split('\n').filter(Boolean).filter((l) => !/\s(Library|Logs|Temp|obj|Builds|UserSettings)\/?$/.test(l)) : [];
    if (unpushed.length || dirty.length) out.push({ sandbox: name, unpushed, dirty });
  }
  return out;
}

/** This process and every one above it (Mac): the uninstall's own command lines name the root too. */
async function ancestors(): Promise<Set<number>> {
  const out = new Set<number>([process.pid]);
  let pid = process.ppid;
  while (pid > 1 && !out.has(pid)) {
    out.add(pid);
    pid = Number((await exec('ps', ['-o', 'ppid=', '-p', String(pid)])).stdout.trim()) || 0;
  }
  return out;
}

/** Stop every process started from the root (editors of its sandboxes, players in its slots, agents' shells), never Unity Hub. */
async function stopRootProcesses(root: string, also: string[] = []): Promise<number> {
  if (isWin) {
    const out = await ps(
      'stopping what runs from the root',
      `$root = ${win.psq(root)}
$also = @(${also.map((a) => win.psq(a)).join(', ')})
$n = 0
$all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, CommandLine, ExecutablePath)
# This uninstall itself (its command line names the root too): this script and every process above it.
$mine = New-Object System.Collections.Generic.HashSet[int]
$id = $PID
while ($id -and $mine.Add([int]$id)) { $id = ($all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1).ParentProcessId }
foreach ($p in $all) {
  if ($mine.Contains([int]$p.ProcessId) -or [string]$p.Name -match '^Unity Hub\\.exe$') { continue }
  $c = [string]$p.CommandLine + ' ' + [string]$p.ExecutablePath
  $hit = $c.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0
  foreach ($a in $also) { if ($c.IndexOf($a, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $hit = $true } }
  if ($hit) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }
}
"stopped=$n"
`,
    );
    return Number(/stopped=(\d+)/.exec(out)?.[1] ?? 0);
  }
  const r = await exec('pgrep', ['-f', root]);
  const mine = await ancestors();
  const pids = r.stdout.split('\n').map(Number).filter((p) => p && !mine.has(p));
  for (const p of pids) {
    try {
      process.kill(p, 'SIGTERM');
    } catch {
      // gone already
    }
  }
  return pids.length;
}

export interface UninstallOptions {
  root: string;
  yes: boolean;
  force: boolean;
  /** Leave the portal's record (the portal is gone, or it is a test against no portal). */
  keepRegistration: boolean;
}

/**
 * The uninstall's administrator steps (w7035). The elevated half now refuses a batch whose field is out of range, or the
 * prompt is declined; the uninstall goes on with the rest (the root, the service, the portal's registration) and ends
 * non-zero (it sets exit code 5 here), with the reason in a WARNING line. Exported for tests (`run` stands in for elevatedSteps).
 */
export async function uninstallElevated(steps: ElevatedStep[], root: string, run: (steps: ElevatedStep[], o: { root: string }) => Promise<string> = elevatedSteps): Promise<{ text: string; failed: boolean }> {
  if (!steps.length) return { text: '', failed: false };
  try {
    return { text: await run(steps, { root }), failed: false };
  } catch (e) {
    // The uninstall fails at the end (exit 5), whatever else it removes.
    process.exitCode = 5;
    return { text: `WARNING: the administrator steps (${steps.map((s) => s.kind).join(', ')}) did not run, and the uninstall goes on without them: ${(e as Error).message}`, failed: true };
  }
}

export async function uninstall(o: UninstallOptions): Promise<void> {
  const given = path.resolve(o.root);
  const at = !fs.existsSync(path.join(given, 'root.json')) ? (readMoved(given) ?? given) : given;
  const m = readManifest(at);
  if (!m) throw new Error(`${at} is not a worker root (no root.json); nothing removed`);
  const l = layoutOf(at, anchorOf(m));
  say(`FF Factory worker uninstall of ${l.root} (machine ${m.machineId})`);
  const token = fs.existsSync(l.token) ? fs.readFileSync(l.token, 'utf8').trim() : '';

  // 1. What would be lost: agents mid-turn (the portal knows), unpushed commits and uncommitted work (git knows).
  const w = token ? await whoami(m.portalUrl, token) : ({ ok: false, error: 'no credential in the root' } as const);
  const busy = w.ok ? w.me.agents.filter((a) => a.midTurn) : [];
  // The sandboxes on a Dev Drive can only be read while it is attached (w900): attach it first, or refuse.
  if (isWin && m.devDrive?.inUse) {
    let st = await devDriveStatus(hostDirOf(m.devDrive, l.root));
    if (!st.attached) {
      say(`The Dev Drive (${m.devDrive.letter}:) is not attached; starting ffsb-helper-mount...`);
      await exec('schtasks', ['/run', '/tn', 'ffsb-helper-mount'], { timeoutMs: 30_000 });
      for (let i = 0; i < 30 && !st.attached; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        st = await devDriveStatus(hostDirOf(m.devDrive, l.root));
      }
    }
    if (!st.attached && !o.force) {
      say(`\nNot uninstalling: the Dev Drive ${m.devDrive.vhdx} is not attached, so its sandboxes cannot be checked for unpushed work. Attach it (schtasks /run /tn ffsb-helper-mount, or from an elevated PowerShell: Mount-DiskImage ${m.devDrive.vhdx}), or pass --force to discard them.`);
      process.exitCode = 3;
      return;
    }
  }
  const risks = await sandboxRisks(l.sandboxes);
  if (busy.length) {
    say(`\n${busy.length} agent(s) are mid-turn on ${m.machineId}:`);
    for (const a of busy) say(`- ${a.title} (${a.id}${a.sandbox ? `, sandbox ${a.sandbox}` : ''})`);
  }
  for (const r of risks) {
    say(`\nSandbox ${r.sandbox}:`);
    for (const c of r.unpushed) say(`- unpushed commit ${c}`);
    if (r.dirty.length) say(`- ${r.dirty.length} uncommitted file(s): ${r.dirty.slice(0, 8).join(', ')}${r.dirty.length > 8 ? ', …' : ''}`);
  }
  const others = otherPortals(l.daemon);
  if (others.length) say(`
Workers of another portal run on this install (${others.join(', ')}): they would be ended.`);
  const strangers = strangersLeft(l.root, l.sandboxes, l.daemon);
  if (strangers.length) say(`
These folders were used by workers this portal does not know, and would be deleted: ${strangers.join('; ')}.`);
  if ((busy.length || risks.length || others.length || strangers.length) && !o.force) {
    say('\nNot uninstalling: the work above would be lost. Push it or let the agents finish, then run this again, or pass --force to discard it.');
    process.exitCode = 3;
    return;
  }
  if (!w.ok && !o.keepRegistration) {
    say(`\nNot uninstalling: ${w.error}. The portal must forget this machine too; pass --keep-registration to remove it here only (then remove_machine ${m.machineId} on the portal).`);
    process.exitCode = 4;
    return;
  }
  if (!(await confirm(`Remove the ${m.machineId} worker install and everything in ${l.root}?`, o.yes))) {
    say('Nothing removed.');
    process.exitCode = 1;
    return;
  }

  // 2. The portal forgets it (its agents are stopped there on purpose first).
  if (w.ok && !o.keepRegistration) {
    const r = await fetch(`${m.portalUrl}/machine/unenroll${o.force ? '?force=1' : ''}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`the portal refused to unenroll ${m.machineId} (${r.status}): ${(await r.text()).slice(0, 400)}; nothing removed here`);
    say(`The portal forgot ${m.machineId}.`);
  }

  // 3. The service, then whatever still runs from the root.
  if (isWin) await ps('removing the daemon task', win.uninstallScript(l.daemon, { task: m.service, only: true }));
  else if (isLinux) await bash('removing the systemd user service', linuxControlScript('uninstall', m.service, l.daemon), 2 * 60_000);
  else {
    // bootout returns before the daemon has gone (it stops its agents first): wait until launchd no longer has it.
    await bash('unloading the LaunchAgent', `${macControlScript('uninstall', m.service)}i=0\nwhile launchctl print gui/$(id -u)/${m.service} >/dev/null 2>&1 && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done\n`, 2 * 60_000);
  }
  say(`Removed ${serviceNoun(m.service)}.`);
  say(`Stopped ${await stopRootProcesses(l.root, [...(m.devDrive ? [`${m.devDrive.letter}:\\`] : []), ...(anchorOf(m) ? [l.daemon] : [])])} process(es) still running from the root${m.devDrive ? ` or the Dev Drive ${m.devDrive.letter}:` : ''}.`);

  // 4. Firewall rules, the portal's ssh key (w568: exactly its lines, unless they were there before) and the slot config.
  const steps: ElevatedStep[] = [];
  if (isWin && m.outside.some((x) => x.kind === 'firewall-group')) steps.push({ kind: 'firewall', args: firewallArgs('remove', l, m.slots, [], m.firewallSuffix) });
  if (isWin && (m.devDriveDefender || m.outside.some((x) => x.kind === 'defender-devdrive'))) {
    const defLetter = m.devDriveDefender?.letter ?? m.devDrive?.letter;
    if (defLetter && /^[A-Za-z]$/.test(defLetter) && defLetter.toUpperCase() !== 'C') {
      // w9801: no installer Dev Drive means the exclusion was the worker root only (defenderTarget's rootOnly).
      steps.push({ kind: 'defender', args: defenderArgs('remove', defLetter, l.root, !m.devDrive?.letter) });
    }
  }
  for (const k of m.outside.filter((x) => x.kind === 'authorized-key' && !x.existed && x.note)) {
    if (isWin && /administrators_authorized_keys$/i.test(k.name)) steps.push({ kind: 'revoke-key', file: k.name, blob: k.note! });
    else say(`The portal's ssh key: removed ${revokeIn(k.name, k.note!)} line(s) from ${k.name}.`);
  }
  if (isWin && m.devDrive) {
    // The root's two junctions first (a recursive delete must never meet them), then the drive: its tasks, the attachment and the VHDX.
    for (const dir of [l.sandboxes, l.seed]) if (unlinkRootFolder(dir)) say(`Removed the junction ${dir}.`);
    steps.push({ kind: 'dev-drive', args: devDrivePsArgs(['-Action', 'remove', '-Root', hostDirOf(m.devDrive, l.root)]) });
  }
  if (isWin && m.outside.some((x) => x.kind === 'read-log-task')) steps.push({ kind: 'read-log-task', action: 'remove' });
  if (isWin && m.outside.some((x) => x.kind === 'baseline-runner')) steps.push({ kind: 'baseline-runner', action: 'remove' });
  const stepsRun = await uninstallElevated(steps, l.root);
  if (stepsRun.text) say(stepsRun.text);
  // w7025: the read log's root unit, in the uninstall's one sudo prompt (at a terminal; without one, the command to run)
  // (w7367: this daemon's instance alone; the helper's folder goes with the last one)
  const unitInst = readLogInstanceOf(m.service);
  if (isLinux && unitInst && m.outside.some((x) => x.kind === 'read-log-unit')) {
    const code = sudoAtTerminal() ? await runReadLogUnit('remove', { unit: unitName(m.service) }) : -1;
    if (code === 0) say(`Removed ${unitInst.linuxUnit} (and ${LINUX_READ_LOG_HELPER_DIR}, when no other daemon's read log unit remains).`);
    else say(`WARNING: ${unitInst.linuxUnit} was not removed (${code < 0 ? 'no terminal for sudo' : `sudo exit ${code}`}): with nobody's workers left it watches nothing; remove it with: sudo systemctl disable --now ${unitInst.linuxUnit} && sudo rm -f /etc/systemd/system/${unitInst.linuxUnit} && sudo systemctl daemon-reload (and, when no other /etc/systemd/system/ffw-readlog*.service remains, sudo rm -rf ${LINUX_READ_LOG_HELPER_DIR})`);
  }
  // w7248: the baseline runner, in its own sudo step at a terminal (without one, the command to run)
  if (!isWin && m.outside.some((x) => x.kind === 'baseline-runner')) {
    const code = process.getuid?.() === 0 || sudoAtTerminal() ? await runBaselineStep('remove') : -1;
    if (code === 0) say('Removed the baseline runner.');
    else say(`WARNING: the baseline runner was not removed (${code < 0 ? 'no terminal for sudo' : `sudo exit ${code}`}); remove it with: "${process.execPath}" "${path.join(l.src, 'scripts', 'worker', 'worker.ts')}" baseline-runner --remove --root "${l.root}"`);
  }
  // w8274: the game ports' rules, in their own sudo step at a terminal (without one, the command to run)
  if (!isWin && m.outside.some((x) => x.kind === 'game-ports')) {
    const code = process.getuid?.() === 0 || sudoAtTerminal() ? await runGamePortsStep('remove') : -1;
    if (code === 0) say("Removed the game ports' rules.");
    else say(`WARNING: the game ports' rules were not removed (${code < 0 ? 'no terminal for sudo' : `sudo exit ${code}`}); remove them at a terminal on this computer with: sudo /bin/sh "${gamePortsRemover()}" (root's own file, which outlives this root)`);
  }
  const macInst = readLogInstanceOf(m.service);
  if (isMac && macInst && m.outside.some((x) => x.kind === 'read-log-daemon')) {
    const why = haveTty() ? runMacReadLogStep('remove', m.service) : 'no terminal for sudo';
    say(why ? `WARNING: the read log's root helper is still there (${why}); remove it in Terminal with: sudo launchctl bootout system/${macInst.macLabel}; sudo rm -f "${macInst.macPlist}" "${macInst.macSocket}" (and, when no other com.finalfactory.readlog*.plist is left in /Library/LaunchDaemons, sudo rm -rf "${MAC_READ_LOG_DIR}")` : "Removed the read log's root helper.");
  }
  if (!isWin && slotConfigRoot(macSlotConfig())?.startsWith(l.root)) {
    fs.rmSync(macSlotConfig(), { force: true });
    say(`Removed ${macSlotConfig()}.`);
  }
  if (removeSlotsPointer(l.root)) say(`Removed ${slotsPointer()}.`);

  // The Unity slots mailbox (only when this install recorded it), and its folder when nothing else is left in it.
  for (const o2 of m.outside.filter((x) => x.kind === 'file' && /unity-slots$/.test(x.name))) {
    fs.rmSync(o2.name, { recursive: true, force: true });
    const parent = path.dirname(o2.name);
    if (path.basename(parent) === '.ff-factory' && fs.existsSync(parent) && !fs.readdirSync(parent).length) fs.rmdirSync(parent);
    say(`Removed the Unity slots mailbox ${o2.name}.`);
  }

  // 5. The root itself: rmdir /s and rm -rf unlink junctions and symlinks, they never follow them. A root on its Dev Drive
  //    (w1070) went with the drive; what its host folder kept goes now, and the folder when that was all.
  process.chdir(os.tmpdir());
  if (fs.existsSync(l.root)) {
    const rm = isWin ? await exec('cmd.exe', ['/d', '/c', 'rmdir', '/s', '/q', l.root]) : await exec('rm', ['-rf', l.root]);
    if (fs.existsSync(l.root)) throw new Error(`could not delete ${l.root} (${rm.code}): ${(rm.stderr || rm.stdout).trim().slice(-400)}; a process may still hold a file there`);
  }
  say(`Deleted ${l.root}.`);
  if (m.devDrive?.rootOnDrive && m.devDrive.host && fs.existsSync(m.devDrive.host)) {
    const host = m.devDrive.host;
    for (const n of fs.readdirSync(host).filter(isHostFile)) fs.rmSync(path.join(host, n), { force: true, recursive: true });
    if (!fs.readdirSync(host).length) fs.rmdirSync(host);
    say(`Removed what ${host} kept for the drive${fs.existsSync(host) ? ` (the folder stays: it holds ${fs.readdirSync(host).join(', ')})` : ', and the folder'}.`);
  }

  // 6. Prove it.
  const left = await check(l.root, m);
  report(left, m);
  // A refused administrator step set exit code 5 already (uninstallElevated); nothing here clears it.
  if (left.some((c) => c.present)) process.exitCode = 5;
}

// ---------------------------------------------------------------- check: what of an install exists here

export interface CheckItem {
  what: string;
  present: boolean;
  detail?: string;
}

/** Every trace an install leaves, present or not (the leaves-nothing-behind checklist, docs/worker-install.md). */
export async function check(root: string, m?: Manifest): Promise<CheckItem[]> {
  const l = layoutOf(root, anchorOf(m));
  const service = m?.service ?? (isWin ? win.TASK_NAME : LABEL);
  const items: CheckItem[] = [{ what: `root folder ${l.root}`, present: fs.existsSync(l.root) }];
  if (isWin) {
    const out = await ps(
      'checking the install',
      `$ErrorActionPreference = 'Continue'
$t = Get-ScheduledTask -TaskName ${win.psq(service)} -ErrorAction SilentlyContinue
"task=$([bool]$t)"
"slotRules=$(@(Get-NetFirewallRule -Group ${win.psq(SLOT_GROUP + (m?.firewallSuffix ? ` ${m.firewallSuffix}` : ''))} -ErrorAction SilentlyContinue).Count)"
"unityRules=$(@(Get-NetFirewallRule -Group ${win.psq(UNITY_GROUP + (m?.firewallSuffix ? ` ${m.firewallSuffix}` : ''))} -ErrorAction SilentlyContinue).Count)"
$root = ${win.psq(l.root)}
"rootRules=$(@(Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { [string]$_.Program -like ($root + '*') }).Count)"
$cfg = Join-Path $env:ProgramData 'FinalFactory\\player-slots.json'
"slotConfig=$(if (Test-Path -LiteralPath $cfg) { (Get-Content -Raw -LiteralPath $cfg | ConvertFrom-Json).root } else { '' })"
$all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CommandLine)
$mine = New-Object System.Collections.Generic.HashSet[int]
$id = $PID
while ($id -and $mine.Add([int]$id)) { $id = ($all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1).ParentProcessId }
"procs=$(@($all | Where-Object { ([string]$_.CommandLine).IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and -not $mine.Contains([int]$_.ProcessId) }).Count)"
"runKeys=$(@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue | ForEach-Object { $_.PSObject.Properties } | Where-Object { ([string]$_.Value).IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count)"
"helperTasks=$(@(Get-ScheduledTask -TaskName 'ffsb-helper-*' -ErrorAction SilentlyContinue | Where-Object { ([string]($_.Actions | Select-Object -First 1).Arguments).IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count)"
`,
    );
    const get = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(out)?.[1]?.trim() ?? '';
    const cfgRoot = get('slotConfig');
    // A rule group counts only when this install made it: the slot group's name is shared with the game repo's own script.
    const sfx = m?.firewallSuffix ? ` ${m.firewallSuffix}` : '';
    const ours = (g: string) => !!m?.outside.some((o) => o.kind === 'firewall-group' && o.name === g + sfx);
    const group = (g: string, n: string) => ({ what: `firewall group "${g}${sfx}"${ours(g) ? '' : ' (not made by this install)'}`, present: ours(g) && Number(n) > 0, detail: `${n} rule(s)` });
    const sup = await supervisorFacts(l, service);
    items.push(
      { what: `scheduled task ${service}`, present: get('task') === 'True' },
      { what: `the supervisor ${path.win32.join(win.winDir(l.daemon), 'run-daemon.ps1')}`, present: sup.script || sup.running > 0 || (sup.taskProcs ?? 0) > 0, detail: `${sup.running} running${sup.unreadable ? `; ${sup.unreadable} powershell.exe whose command line this session cannot read` : ''}${sup.cimError ? `; the process query failed: ${sup.cimError}` : ''}` },
      group(SLOT_GROUP, get('slotRules')),
      group(UNITY_GROUP, get('unityRules')),
      { what: `firewall rules naming a path in the root`, present: Number(get('rootRules')) > 0, detail: `${get('rootRules')} rule(s)` },
      { what: 'slot config %ProgramData%\\FinalFactory\\player-slots.json pointing into the root', present: !!cfgRoot && cfgRoot.toLowerCase().startsWith(l.root.toLowerCase()), detail: cfgRoot || 'none' },
      slotsPointerItem(l.root),
      { what: 'processes whose command line names the root', present: Number(get('procs')) > 0, detail: get('procs') },
      { what: 'HKCU Run entries naming the root', present: Number(get('runKeys')) > 0, detail: get('runKeys') },
      { what: 'the Dev Drive helper tasks (ffsb-helper-*) naming the root', present: Number(get('helperTasks')) > 0, detail: get('helperTasks') },
      { what: `the Dev Drive ${path.join(l.root, 'devdrive.vhdx')}`, present: fs.existsSync(path.join(l.root, 'devdrive.vhdx')), detail: m?.devDrive ? `${m.devDrive.letter}:` : undefined },
    );
  } else if (isLinux) {
    const file = unitFile(os.homedir(), service);
    const u = parseUnitShow((await exec('systemctl', ['--user', 'show', unitName(service), '-p', 'ActiveState,UnitFileState'])).stdout);
    const mine = await ancestors();
    const procs = (await exec('pgrep', ['-f', l.root])).stdout.split('\n').filter((p) => p && !mine.has(Number(p))).length;
    items.push(
      { what: `systemd user unit ${file}`, present: fs.existsSync(file) },
      { what: `systemd user service ${service} enabled or running`, present: u.enabled || u.active },
      { what: 'processes whose command line names the root', present: procs > 0, detail: String(procs) },
      { what: `slot config ${macSlotConfig()} pointing into the root`, present: !!slotConfigRoot(macSlotConfig())?.startsWith(l.root), detail: slotConfigRoot(macSlotConfig()) ?? 'none' },
      slotsPointerItem(l.root),
    );
  } else {
    const plistFile = path.join(os.homedir(), 'Library', 'LaunchAgents', `${service}.plist`);
    const loaded = (await exec('launchctl', ['print', `gui/${process.getuid?.()}/${service}`])).code === 0;
    const mine = await ancestors();
    const procs = (await exec('pgrep', ['-f', l.root])).stdout.split('\n').filter((p) => p && !mine.has(Number(p))).length;
    items.push(
      { what: `LaunchAgent plist ${plistFile}`, present: fs.existsSync(plistFile) },
      { what: `LaunchAgent ${service} loaded`, present: loaded },
      { what: 'processes whose command line names the root', present: procs > 0, detail: String(procs) },
      { what: `slot config ${macSlotConfig()} pointing into the root`, present: !!slotConfigRoot(macSlotConfig())?.startsWith(l.root), detail: slotConfigRoot(macSlotConfig()) ?? 'none' },
      slotsPointerItem(l.root),
    );
    // w7024: the read log's root helper, when this install made it
    const readLogPlist = readLogInstanceOf(service)?.macPlist;
    if (readLogPlist && m?.outside.some((x) => x.kind === 'read-log-daemon')) items.push({ what: `the read log's root helper ${readLogPlist}`, present: fs.existsSync(readLogPlist) });
  }
  // The portal's ssh key (w568): its lines, unless they were there before the install. Windows' admin file cannot be
  // read without administrator rights: the uninstall's elevated step said what it removed.
  for (const k of m?.outside.filter((x) => x.kind === 'authorized-key' && !x.existed && x.note) ?? []) {
    if (isWin && /administrators_authorized_keys$/i.test(k.name) && !elevated()) continue;
    let text = '';
    try {
      text = fs.readFileSync(k.name, 'utf8');
    } catch {
      // gone with its folder
    }
    items.push({ what: `the portal's ssh key in ${k.name}`, present: text.split(/\r?\n/).some((line) => keyBlob(line) === k.note) });
  }
  return items;
}

/** The Unity slots pointer for scripts outside the daemon (machine/unitySlots.ts slotsPointer): `{ "dir": <root>/unity-slots }` (w5377). Exported for tests. */
export function writeSlotsPointer(l: Pick<Layout, 'root'>, home = os.homedir()): string {
  const file = slotsPointer(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ dir: path.join(l.root, 'unity-slots') }, null, 2) + '\n');
  return file;
}

/** Remove the Unity slots pointer when it points into `root` (another install's is left). Returns whether it did. Exported for tests. */
export function removeSlotsPointer(root: string, home = os.homedir()): boolean {
  const dir = slotsPointerDir(home);
  if (!dir || !pathKey(dir).startsWith(pathKey(root))) return false;
  fs.rmSync(slotsPointer(home), { force: true });
  return true;
}

/** The folder the Unity slots pointer names, if there is one. */
function slotsPointerDir(home = os.homedir()): string | undefined {
  try {
    const dir = (JSON.parse(fs.readFileSync(slotsPointer(home), 'utf8')) as { dir?: unknown }).dir;
    return typeof dir === 'string' ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** The leftover check's line for the Unity slots pointer (w469). */
function slotsPointerItem(root: string) {
  const dir = slotsPointerDir();
  return { what: `Unity slots pointer ${slotsPointer()} pointing into the root`, present: !!dir && pathKey(dir).startsWith(pathKey(root)), detail: dir ?? 'none' };
}

/** A path as compared on this OS: case and either slash on Windows. */
const pathKey = (p: string) => (process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p);

/** A Mac's slot config for player_slots.py: the root's players, the sandbox-pairs layout, the sandbox count (w576). Exported for tests. */
export function writeMacSlotConfig(players: string, sandboxes: number, file = macSlotConfig()): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ root: players, layout: 'sandbox-pairs', count: sandboxes }, null, 2) + '\n');
  return file;
}

/** Where scripts/nightly/player_slots.py reads a Mac's slot root (its config_path()). */
export const macSlotConfig = (home = os.homedir()) => path.join(home, '.config', 'finalfactory', 'player-slots.json');

function slotConfigRoot(file: string): string | undefined {
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { root?: string }).root;
  } catch {
    return undefined;
  }
}

/** What the uninstall leaves on purpose (docs/worker-install.md, "What stays"). */
export const LEFT_ON_PURPOSE = [
  'Unity Hub, its editors and Unity\'s licence: shared with the people who use this computer',
  'Git, node, Claude Code and gh, and their own files in the home folder (~/.claude, ~/.gitconfig, gh\'s login): tool dependencies, lothsahn 2026-10-06',
  'Claude Code\'s conversation files of this install\'s agents, under ~/.claude/projects/ (named after the sandbox folders): delete them by hand if wanted',
  'The game\'s save and data folder (%USERPROFILE%\\AppData\\LocalLow\\Never Games\\finalfactory, ~/Library/Application Support/Never Games/finalfactory, ~/.config/unity3d/Never Games/finalfactory)',
  'Lingering for this user (loginctl enable-linger, Linux): `loginctl disable-linger` turns it off if nothing else needs it',
  'People\'s own game clones',
];

function report(items: CheckItem[], m?: Manifest) {
  say('\nLeaves-nothing-behind check:');
  for (const c of items) say(`${c.present ? 'LEFT' : 'gone'}  ${c.what}${c.detail ? ` (${c.detail})` : ''}`);
  say('\nLeft on purpose:');
  for (const x of LEFT_ON_PURPOSE) say(`- ${x}`);
  const left = items.filter((c) => c.present);
  say(left.length ? `\n${left.length} item(s) remain: see above.` : `\nNothing of the ${m?.machineId ?? ''} install remains.`);
}

// ---------------------------------------------------------------- the command line

async function readCredential(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0].trim();
}

const USAGE = `node scripts/worker/worker.ts <install|update|reinstall|uninstall|check|tools|read-log-helper|baseline-runner|game-ports|prompt-rules> --root <folder> [options]
  install   --portal-url <url> --credential-stdin [--max-sandboxes 3] [--max-agents-per-sandbox 2] [--max-unity 2]
            [--repo-url ${DEFAULT_REPO}] [--service <task or label>] [--no-firewall] [--no-defender] [--game-ports (w8274, Linux and macOS: UDP 7777-9999 from the tailnet only)] [--no-cleanup] [--absolute-worktrees] [--unity-slots-dir <dir> (a test install)]
            [--instance <name> [--claude-config-dir <dir>] (a second instance's daemon beside the main one: docs/instances.md)]
            [--owner <user> (Windows: run elevated, e.g. over ssh, and give what it makes to that user)]
            [--seed-from <a local clone of the game repo> (its origin branches seed the root's clone: no download, and no
             GitHub credential, which an ssh session does not have)]
            [--unity-editor-root <dir>] [--unity-path <exe>]
            [--no-ssh] [--ssh-host <name the portal reaches it by>] [--ssh-user <user>] (the portal's ssh, w568)
            [--no-dev-drive] [--dev-drive-max-gb N] [--dev-drive-skip U,T] (Windows: a new install makes a Dev Drive in the root, w900)
            [--play-only] (w2004: no game repo clone, no sandboxes, no Dev Drive; the tray stays)
            [--no-unity] (w57: the portal's project is no Unity game; --max-unity may be 0)
            [--worker-fence on|off] [--machine-config warn|enforce] [--machine-config-file <test file>] (w7001, docs/machine-config.md:
             enforce with the fence on takes this machine's config file's chosen keys into the new daemon.json)
            [--machine-config-writers warn|enforce] (w7076: daemon.json machineConfigWriters, as on the update)
            [--machine-standard warn|heal] (w7745: daemon.json machineStandard, as on the update)
  update    [--max-sandboxes N] [--max-agents-per-sandbox N] [--max-unity N] (only to change them)
            [--ref portal|main|<commit> (the daemon code; default: the commit the portal runs)] [--source <checkout>]
            [--owner <user> (Windows, elevated: default the user the daemon's task runs as)] [--no-firewall] [--no-defender] [--no-ssh] [--game-ports (w8274)]
            (this machine's own install, in place: every setting, the credential and the PATH carried; no game-repo
             fetch; restarts the daemon and checks the portal sees it; docs/worker-install.md, "Updating")
            [--voice-whisper <model>|off] (the GPU Whisper for the portal's mic, w615; default: as daemon.json has it)
            [--worker-fence on|off] (w5377: this platform's worker write fence in daemon.json: the Landlock write lock on Linux,
             Seatbelt on macOS, Low integrity on Windows; default: as daemon.json has it)
            [--worker-caps off|warn|enforce] (w5554: the per-worker memory, process and temp caps' mode, daemon.json workerCaps;
             absent means warn; docs/worker-caps.md)
            [--transcript-lock on|off] (w5702, Linux: each locked worker writes only its own conversation's transcript, daemon.json
             transcriptLock; default: as daemon.json has it; docs/transcript-seal.md)
            [--store-lock off|warn|on] (w5614, every OS: the main clone read-only to fenced workers once every sandbox is a slot
             repo, daemon.json storeLock; default: as daemon.json has it; docs/machines.md "Slot repos")
            [--update-lock warn|enforce] (w7121, every OS: enforce refuses an update while another live updater holds the daemon's
             update lock after its 15 min wait, changing nothing; warn goes on past the wait; daemon.json updateLock; takes effect
             from the update after this one; default: as daemon.json has it, warn if it has none; docs/worker-install.md)
            [--editor-tmpdir on|off] (w5833, macOS and Linux: each sandbox's Unity editor gets its own TMPDIR under <root>/tmp, daemon.json
             editorTmpdir; default: as daemon.json has it, off if it has none)
            [--path-fence on|warn|off] (w5863, w5899, macOS and Linux: on moves the unity-slot shims folder on every agent's PATH to <root>/tools-medium/shims, which fenced workers cannot write; warn leaves it in the mailbox and logs each write the daemon did not make; off leaves it unwatched, the recovery; daemon.json pathFence; default: as daemon.json has it, on if it has none)
            [--medium-agent-folders warn|on] (w5862, w5869, every OS: on moves Medium agents' temp root and cargo home to <root>/tmp-medium
             and <root>/cache-medium/cargo, warn only logs the exposure, daemon.json mediumAgentFolders; default: as daemon.json has it, on if it has none;
             docs/worker-root.md)
            [--daemon-tmpdir on|off] (w6000, every OS: on points the daemon's own TMPDIR, TEMP and TMP at <root>/tmp-daemon, off keeps
             the system temp folder, the recovery; daemon.json daemonTmpdir; default: as daemon.json has it, on if it has none)
            [--tools-disk-lock warn|on] (w5959, Windows: on keeps a <root>/tools child that holds a virtual disk (.vhd, .vhdx) Medium,
             so workers cannot write there; warn only logs it, the recovery; daemon.json toolsDiskLock; default: as daemon.json has it,
             warn if it has none; docs/worker-root.md)
            [--win-ci-first off|warn|enforce] (w6110, Windows: enforce lowers agents' FFU servers, bots and windowless runs, never a build, to BelowNormal while a CI
             job runs on a CI-first machine, warn only logs what they take, the recovery, off stops it; daemon.json winCiFirst;
             default: as daemon.json has it, warn if it has none)
            [--shared-lock off|warn|on] (w5615, every OS: per-slot copy-on-write tool caches, players installed and launched by the daemon;
             warn logs worker writes to the shared caches, players, seed and tools, on makes them read-only to workers; daemon.json
             sharedLock; default: as daemon.json has it; docs/worker-root.md "Per-slot caches and the players broker")
            [--host-restage warn|on] (w6305, every OS: on ends an idle agent adopted across a sharedLock switch between turns, so its
             next message starts a host on the new mode; warn only logs it, the default and the recovery; daemon.json hostRestage;
             default: as daemon.json has it, warn if it has none; docs/worker-root.md "After a sharedLock switch")
            [--long-runs off|warn|on] (w6367, every OS: the long-run route, machine/longRuns.ts, that starts a sanctioned long run (the nightly) outside its
             worker's agent host; warn logs and refuses so the caller starts it as before, on starts it, off refuses; warn or off is the way back;
             daemon.json longRuns; default: as daemon.json has it, warn if it has none)
            [--runner-env-heal off|warn|enforce] (w7013, every OS: enforce restarts an idle runner whose live temp environment differs
             from what the daemon wrote, once per value, never mid-job; warn only logs it, the way back; off looks at nothing;
             daemon.json runnerEnvHeal; default: as daemon.json has it, warn if it has none; docs/self-recovery.md)
            [--worker-ssh off|refuse] (w7344, every OS: refuse has this machine's worker sessions refused ssh, scp, sftp and ssh git remotes,
             and their git's ssh program refuses, GitHub ssh URLs going over https; off, the default, is the way back;
             daemon.json workerSsh; default: as daemon.json has it, off if it has none; docs/worker-fence.md)
            [--runner-place warn|move|off] (w7019, every OS: move re-makes an idle ffu runner this daemon owns, found outside <root>/ffu-runners,
             there; warn, the default, only says it; off neither; daemon.json runnerPlace; default: as daemon.json has it, warn if it has none)
            [--integrity-lock-game-data on|off] (w5557, Windows only; accepted and written on every OS, in effect on Windows: on keeps the owner's own
             Final Factory game-data folder Medium under the worker fence, so a Low worker cannot write there; off, the default, the way back;
             daemon.json workerIntegrityLockGameData; default: as daemon.json has it, off if it has none)
            [--transcript-labels on|off] (w5703, w7745, Windows only; accepted and written on every OS, in effect on Windows: on labels projects Medium
             so a Low worker cannot plant a file there; off, the way back; daemon.json workerTranscriptLabels; default: as daemon.json has it, off if it has none)
            [--editor-fence true|false] (w6340, every OS: true enforces the sandbox editors' fence (macOS Seatbelt, Linux Landlock, Windows Low), false
             turns it off; daemon.json editorFence; default: as daemon.json has it, else the OS's own: on Windows, warn on macOS, off on Linux; turning it on needs lothsahn's go)
            [--worker-pref-fence true|false] (w6340, w5659, macOS only: true refuses fenced workers' and sandbox editors' preference writes (cfprefsd), false is the
             recovery; daemon.json workerPrefFence; default: as daemon.json has it, off if it has none)
            [--live-run-guard off|warn] (w6378, every OS: warn, the default, logs a WARNING when a sandbox trim, release or delete would hit
             a sandbox where a run of its worker still lives; off looks at nothing, the way back; daemon.json liveRunGuard;
             default: as daemon.json has it, warn if it has none)
            [--worker-isolation off|configs|home|path|configs+path|home+path] (w7343, every OS: each sandbox worker's own gitconfig, gh, npm and temp
             (configs), its own HOME and USERPROFILE (home), the profile's PATH entries last (path); off, the default, the way back;
             daemon.json workerIsolation; default: as daemon.json has it)
            [--read-log off|warn] (w6599, Windows and macOS (w7024): warn, the default, logs what workers open outside the work folder and not on its
             allowlist, refusing nothing; off runs no ETW session or Endpoint Security client, the way back; daemon.json readLog;
             default: as daemon.json has it, warn if it has none)
            [--editor-git-packages off|warn|on] (w6412, every OS: how a sandbox editor gets a git package its Packages/manifest.json names that
             Library/PackageCache lacks, machine/gitPackages.ts; warn, the default, only names the missing packages in the start note, unity status
             and the Package Manager dialog notice; on also fetches each into a mirror under <root>/cache-medium/git-packages with the daemon's own
             git and credential, and gives a Windows Low-integrity editor the workers' Git on PATH and a url.insteadOf to that mirror; off looks at
             nothing, the way back; takes effect at the editor's next start; daemon.json editorGitPackages;
             default: as daemon.json has it, warn if it has none)
            [--slot-fence off|warn|on] (w5616, written on every OS, in effect on macOS and Linux: warn logs each change in the root folders
             the per-slot fence would close to every sandbox worker, whoever made it, and refuses nothing; on is the enforcing fence, not built yet, so the daemon runs it as warn; off,
             the default and the way back, stops the watch; daemon.json slotFence; send on only with a person's go;
             default: as daemon.json has it, off if it has none)
            [--own-temp off|warn|on] (w11505, every OS: each worker writes temp files only in its own folder <root>/tmp/ffa-<id>;
             warn logs what on would refuse and the hourly temp audit counts it, refusing nothing; on refuses it: on Windows the temp root
             takes no new file or folder from a worker, on macOS its per-user /var/folders temp folder is closed, on every OS a shell write
             to another folder in the temp root is refused with the right folder named; off, the default, is the way back; applies to
             workers started after it; daemon.json ownTemp; default: as daemon.json has it, off if it has none)
            [--project-rules <project>:fence=<off|warn|on>+github=<off|warn|on>+program=<own|main>] (w11556, every OS: one connected project's own rules on
             this computer, one or more: fence, every run of it inside the worker fence or refused; github, never lend it this
             computer's GitHub login; on enforces, warn only logs, off does neither; merged into daemon.json childRuleModes, the other
             projects and childFenceMode and childGithubMode untouched; default: as daemon.json has it)
            [--sandbox-root-lock off|warn|on] (w11589, acts on Windows: whether a worker may make files and folders right in <root>/sandboxes
             and its agent-work; warn, the default, changes no label and counts what on would refuse; on refuses it; off is the way
             back; applies at the daemon's start; daemon.json sandboxRootLock; default: as daemon.json has it, warn if it has none)
            [--ffu-slots-lock off|warn|on] (w11592, acts on Windows: whether a worker may make files and folders right in
             <root>/ffu-sandboxes; warn, the default, changes no label and counts what on would refuse; on (needs ffuSlotLease) refuses it; off is the way
             back; applies at the daemon's start; daemon.json ffuSlotsLock; default: as daemon.json has it, warn if it has none)
            [--slot-claude-home off|warn|on] (w5616, every OS: warn makes each sandbox slot's own Claude
             Code home (<root>/claude/ff-slots/<slot>, its projects a link to the shared transcripts) and has the agent tools publish install the
             plugins into it, moving no agent; on starts each sandbox agent in its slot's home once that home's plugins match the shared home's,
             else in the shared home as before; off, the default and the way back, starts every sandbox agent in the shared home; daemon.json
             slotClaudeHome; send on only after warn shows each slot ready;
             default: as daemon.json has it, off if it has none)
            [--ffu-slot-lease off|on|start] (w5616, every OS: on has the daemon run ffu-slot take and release for the caller's
             session (the daemon writes the slot table, lock and shared clone) and each slot build with its own cargo home; start
             does that and also takes an ffu slot for an ffu request's worker as it starts (lease stage 3); off, the
             default and the way back, has the worker's ffu-slot write them itself; daemon.json ffuSlotLease; takes effect at the daemon's
             next start; default: as daemon.json has it, off if it has none)
            [--ffu-cache-share off|cargo|on] (w8814/w9593, every OS: cargo shares one cargo home (<root>/cache/ffu-shared/cargo) while
             keeping each slot's target warm on release and the existing sccache store; on also shares one sccache store
             (<root>/cache/ffu-shared/sccache, capped, no SCCACHE_BASEDIRS) and deletes a released slot's target folder; off, the
             default and the way back, leaves each slot its own; daemon.json ffuCacheShare; takes effect at the daemon's next
             start; default: as daemon.json has it, off if it has none)
            [--rust-build-jobs N] (w5768, every OS: 1 to 256 caps the parallel rustc and linker jobs of every worker the daemon starts, as
             CARGO_BUILD_JOBS and FF_RUST_BUILD_JOBS; 0 clears it; daemon.json rustBuildJobs; takes effect for each worker started after
             the update; default: as daemon.json has it, unset if it has none)
            [--ffu-take-sweep off|warn|on] [--ffu-first-sweep off|warn|on] [--dead-slot-cache off|warn|on] (w8623, every OS: the
             delete rules' switches, daemon.json ffuTakeSweepMode (w8544, ffu-slot take's stale-unit sweep), ffuFirstSweepMode (w8522,
             the cleanup first step's sweep of the ffu slots) and deadSlotCacheMode (w8594, a dead slot cache); warn only logs what
             would go, on deletes, off is the way back; takes effect at the daemon's next start; default: as daemon.json has it, warn
             if it has none)
            [--ffu-take-admission off|warn|on] (w8726, every OS: daemon.json ffuTakeAdmissionMode, ffu-slot take's admission by projected
             disk need; warn only logs "would wait", on makes a take wait (exit 4) when the disk cannot hold the slot's cold build, off
             is the way back; takes effect at the daemon's next start; default: as daemon.json has it, on if it has none)
            [--runner-target-cap off|warn|on] (w8741, every OS: daemon.json runnerTargetMode (w6291, an idle FFU CI runner's cargo
             target: stale units, then the 24 GB cap); warn only logs what would go, on deletes, off is the way back; takes effect at
             the daemon's next start; default: as daemon.json has it, off if it has none)
            [--small-leavings off|warn|on] [--player-cache off|warn|on] (w11366, every OS: daemon.json smallLeavingsMode (w11175,
             small leavings of gone sandboxes, tools and runs) and playerCacheMode (w11176, shared player cache entries by the rule
             ff-leftovers shares); warn only logs what would go, on deletes, off is the way back; takes effect at the daemon's next
             start; default: as daemon.json has it, warn if it has none)
            [--helper-heal off|warn|on] (w6913, Windows: warn reports where the machine is off the installer's helper baseline
             (firewall rules with the agent node tailnet only, the slot config, the portal's key where an sshd runs) and changes nothing;
             on (the default) is the heal: an unattended update that finds it off makes them again in one administrator prompt on
             the PC's desktop, asked again after a decline only when something new is missing; off says nothing; daemon.json helperHeal;
             default: as daemon.json has it, on if it has none)
            [--machine-config warn|enforce] (w6949: warn reports where daemon.json is off this machine's config file and changes
             nothing; enforce has the update take the file's chosen keys first (a flag in the same run still wins) and write the
             file back from daemon.json, only with the worker fence on and the file owned by an administrator, SYSTEM or the
             task's user; a held file leaves daemon.json as it was; daemon.json machineConfig; send enforce only with a person's go;
             default: as daemon.json has it, warn if it has none; docs/machine-config.md)
            [--machine-config-writers warn|enforce] (w7076: warn says who else can write this machine's config file; enforce,
             under --machine-config enforce, repairs its permissions and holds the file if others can still write it; warn is
             the way back; daemon.json machineConfigWriters; send enforce only with lothsahn's go; default: as daemon.json has it)
            [--machine-standard warn|heal] (w7745, every OS: heal (unset) raises this machine to the switches lothsahn approved
             wherever it runs a weaker stage, turns the machine config to enforce, and turns storeLock and runnerPlace on once
             the main clone has no worktrees left; warn only reports, the way back; daemon.json machineStandard;
             docs/machine-config.md "The heal (w7745)")
            [--runner-priority off|warn|enforce] (w6163, Windows: enforce sets the ffu CI runners' scheduled tasks to priority 4 and raises
             their listeners to Normal, warn only logs what it reads, the recovery, off stops it; daemon.json runnerPriority;
             default: as daemon.json has it, the daemon's own default if it has none)
            [--dev-drive] [--dev-drive-max-gb N] [--dev-drive-skip U,T] [--move-to-dev-drive] (Windows, w900: make the Dev Drive if the
             install has none; --move-to-dev-drive also moves its sandboxes and seed onto it, which needs every sandbox free of
             workers and editors. An update without these keeps the drive it has and makes none.)
            [--voice-whisper <model>|off] (Whisper on this machine's GPU for the portal's mic, w615; kept on a re-run)
  reinstall [--anchor <folder for the drive, the daemon and the credential, e.g. D:\\ffw; default the root given>]
            [--dev-drive-max-gb N] [--dev-drive-skip U,T] [--owner <user>] [--max-sandboxes N] [--max-agents-per-sandbox N] [--max-unity N]
            (Windows, w1070: this machine's install made again with its whole root on a new Dev Drive, <letter>:\\ffw; the root
             given keeps only the VHDX and the daemon's start. Every setting and the credential carried. Refuses while an agent
             or a process uses it, or a sandbox holds work not on origin. Keeps the clone (as the new one's seed), the nightly
             lab, tmp, scratch and the Library seed; deletes the rest, the old VHDX included)
            (Mac and Linux, w6919: made again in place, with the same checks; the old install goes aside in <root>/.reinstall
             while the new one is made, and is deleted once it runs or put back, its daemon started, if it fails. Keeps
             daemon.json's settings, the credential, the clone, the nightly lab, tmp, scratch, root.json and the pinned node.
             --anchor, --owner and the Dev Drive flags are Windows only)
  uninstall [--yes] [--force] [--keep-registration]
  check     [--service <task or label>] (lists what of the install exists on this computer)
  prompt-rules (w8275, Windows: lists every inbound Allow rule outside the install's groups on a finalfactory.exe or
            Unity.exe, what Windows' allow-access prompt makes, with its profile, addresses and whether the program is
            still there; read only, as the account running it (one Windows refuses the read is said unread); nothing is removed)
            [--remove-gone] (w8483: deletes only the listed rules whose program is gone, through the administrator step
            (one UAC prompt), by firewall.ps1 -RemoveGone; lists before and after)
  game-ports [--remove] (w8274, Linux and macOS: inbound UDP 7777-9999 from the tailnet only, as install or update
            --game-ports does: a pf anchor (macOS) or an nftables table (Linux) of its own; sudo asks for this computer's
            password; --remove takes them away)
  baseline-runner [--remove] (w7248, Linux and macOS: puts in the baseline runner, root's, as the install's sudo step does;
            sudo asks for this computer's password; --remove takes it away)
  read-log-helper [--remove] (w7024, macOS: builds and registers the read log's root helper, this daemon's LaunchDaemon
            com.finalfactory.readlog[.<name>] (w7367), as the install's administrator step does; sudo asks for this Mac's password; --remove takes it away)
  tools     [--owner <user> (Windows, elevated: default the user the daemon's task runs as)]
            (w1476: the latest ff-agents, ff-speckit and ff-discord plugins for Claude Code: <root>/tools/final-factory-agents
             fast-forwarded to origin/master, then its registerAgents.sh; a person's checkout is never touched. Exit 0
             published, 1 failed, 3 not published because that checkout has changes of its own)
  migrate   [--from <old daemon folder>] [--from-service <its task or label>] [--old-slots <dir>]
            [--nightly <dir;dir>] [--dry-run] | --rollback | --cleanup [--legacy]
            (today's layout into the root; the credential comes from the old daemon.json)
            --config <daemon.json> --instance <name> --from-service <old> [--claude-config-dir <dir>]
            (in place: a hand-made instance whose daemon.json names the root as its own; docs/worker-install.md)
The OS wrappers (scripts/worker/install.ps1, install.sh) ask for these and pipe the credential.`;

/** --dev-drive / --no-dev-drive, --dev-drive-max-gb N, --dev-drive-skip U,T and --move-to-dev-drive, from the command line (w900). Exported for tests. */
export function devDriveFlags(opts: Record<string, string>, flags: Set<string>): Pick<InstallOptions, 'devDrive' | 'devDriveMaxGB' | 'devDriveSkip' | 'moveToDevDrive'> {
  if (flags.has('dev-drive') && flags.has('no-dev-drive')) throw new Error('--dev-drive and --no-dev-drive contradict each other');
  const gb = opts['dev-drive-max-gb'];
  if (gb !== undefined && !/^\d+$/.test(gb)) throw new Error(`--dev-drive-max-gb is a whole number of GB (got "${gb}")`);
  const skip = opts['dev-drive-skip'];
  if (skip !== undefined && !/^[A-Za-z](?:[,;]?[A-Za-z])*$/.test(skip)) throw new Error(`--dev-drive-skip is drive letters, like U,T (got "${skip}")`);
  // w7035: UT, U;T and u,t all mean U,T. The one form every later step takes is upper case letters joined by commas: the
  // elevated half's field check allows only that (elevatedCheck.ts), and devdrive-lib.ps1 ConvertTo-Letters reads it.
  const skipLetters = skip === undefined ? '' : skip.replace(/[,;]/g, '').toUpperCase().split('').join(',');
  return {
    ...(flags.has('no-dev-drive') ? { devDrive: 'off' as const } : flags.has('dev-drive') || flags.has('move-to-dev-drive') ? { devDrive: 'on' as const } : {}),
    ...(gb !== undefined ? { devDriveMaxGB: Number(gb) } : {}),
    ...(skipLetters ? { devDriveSkip: skipLetters } : {}),
    ...(flags.has('move-to-dev-drive') ? { moveToDevDrive: true } : {}),
  };
}

/**
 * `--instance <name>` (w14, docs/instances.md): a second FF Factory instance's daemon beside the computer's main one, for
 * another portal. It takes its own service, firewall groups and Unity slots mailbox, cleans nothing outside itself (no
 * clean-up passes, leftover reaper or tray: the main install's), leaves ssh to the main install, and gives its agents their
 * own Claude Code folder. Only what the command line leaves unset is filled in. Exported for tests.
 */
export function instanceOptions(name: string, root: string, opts: Record<string, string>, platform: NodeJS.Platform = process.platform): Pick<InstallOptions, 'instance' | 'service' | 'firewallSuffix' | 'unitySlotsDir' | 'noCleanup' | 'ssh' | 'env'> {
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new Error(`--instance is a short name: lower case letters, digits and - (got "${name}")`);
  const p = platform === 'win32' ? path.win32 : path.posix;
  return {
    instance: name,
    service: opts.service ?? (platform === 'win32' ? `${win.TASK_NAME}-${name}` : `${LABEL}.${name}`),
    firewallSuffix: firewallSuffixFlag(opts['firewall-suffix']) ?? name,
    unitySlotsDir: opts['unity-slots-dir'] ?? p.join(root, 'unity-slots'),
    noCleanup: true,
    ssh: false,
    env: { CLAUDE_CONFIG_DIR: opts['claude-config-dir'] ?? p.join(root, 'claude') },
  };
}

/** `--firewall-suffix <text>` (w7035): a short group suffix, as the elevated half's field check allows. Refused here, before anything changes. Exported for tests. */
export function firewallSuffixFlag(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (!SUFFIX_RE.test(v)) throw new Error(`--firewall-suffix is 1 to 64 letters, digits, spaces and . _ ( ) - (got "${v}")`);
  return v;
}

export async function main(argv = process.argv.slice(2)) {
  // An ssh session's PATH may lack where git, git-lfs and node live (w629); this process's PATH only.
  process.env.PATH = withStandardPaths(process.env.PATH ?? '');
  const { cmd, opts, flags } = parseArgs(argv);
  const num = (k: string, d: number) => (opts[k] === undefined ? d : Number(opts[k]));
  if (cmd === 'install') {
    // The options' own checks come first, ahead of the usage check and the credential read (w7035).
    // w7001: a fresh install's own fence and machine config switch (a bare flag is refused, as on the update).
    const workerFence = flags.has('worker-fence') ? workerFenceFlag('') : workerFenceFlag(opts['worker-fence']);
    const machineConfig = flags.has('machine-config') ? machineConfigFlag('') : machineConfigFlag(opts['machine-config']);
    const machineConfigWriters = flags.has('machine-config-writers') ? machineConfigWritersFlag('') : machineConfigWritersFlag(opts['machine-config-writers']);
    const machineStandard = flags.has('machine-standard') ? machineStandardFlag('') : machineStandardFlag(opts['machine-standard']);
    const firewallSuffix = firewallSuffixFlag(opts['firewall-suffix']);
    if (!opts.root || !opts['portal-url'] || !flags.has('credential-stdin')) throw new Error(USAGE);
    await install({
      root: opts.root,
      portalUrl: opts['portal-url'].replace(/\/+$/, ''),
      token: await readCredential(),
      maxSandboxes: num('max-sandboxes', 3),
      maxAgentsPerSandbox: num('max-agents-per-sandbox', 2),
      maxUnity: num('max-unity', 2),
      repoUrl: opts['repo-url'] ?? DEFAULT_REPO,
      service: opts.service ?? (isWin ? win.TASK_NAME : LABEL),
      firewall: !flags.has('no-firewall'),
      defender: !flags.has('no-defender'),
      noCleanup: flags.has('no-cleanup'),
      absoluteWorktrees: flags.has('absolute-worktrees'),
      unitySlotsDir: opts['unity-slots-dir'],
      owner: opts.owner,
      firewallSuffix,
      unityEditorRoot: opts['unity-editor-root'],
      unityPath: opts['unity-path'],
      ssh: !flags.has('no-ssh'),
      sshHost: opts['ssh-host'],
      sshUser: opts['ssh-user'],
      ...(opts['seed-from'] ? { seedFrom: opts['seed-from'] } : {}),
      ...(opts['voice-whisper'] !== undefined ? { voiceWhisper: opts['voice-whisper'] } : {}),
      ...devDriveFlags(opts, flags),
      ...(flags.has('game-ports') ? { gamePorts: true } : {}),
      ...(flags.has('play-only') ? { playOnly: true } : {}),
      ...(flags.has('no-unity') ? { noUnity: true } : {}),
      ...(opts.instance ? instanceOptions(opts.instance, path.resolve(opts.root), opts) : {}),
      ...(workerFence ? { workerFence } : {}),
      ...(machineConfig ? { machineConfig } : {}),
      ...(machineConfigWriters ? { machineConfigWriters } : {}),
      ...(machineStandard ? { machineStandard } : {}),
      ...(opts['machine-config-file'] ? { machineConfigFile: path.resolve(opts['machine-config-file']) } : {}),
    });
  } else if (cmd === 'update') {
    if (!opts.root) throw new Error(USAGE);
    const opt = (k: string) => (opts[k] === undefined ? undefined : Number(opts[k]));
    // A bare `--worker-fence` parses as a flag with no value: refused like any other value that is not on or off.
    const workerFence = flags.has('worker-fence') ? workerFenceFlag('') : workerFenceFlag(opts['worker-fence']);
    const workerCaps = flags.has('worker-caps') ? workerCapsFlag('') : workerCapsFlag(opts['worker-caps']);
    const transcriptLock = flags.has('transcript-lock') ? transcriptLockFlag('') : transcriptLockFlag(opts['transcript-lock']);
    const storeLock = flags.has('store-lock') ? storeLockFlag('') : storeLockFlag(opts['store-lock']);
    const updateLock = flags.has('update-lock') ? updateLockFlag('') : updateLockFlag(opts['update-lock']);
    const editorTmpdir = flags.has('editor-tmpdir') ? editorTmpdirFlag('') : editorTmpdirFlag(opts['editor-tmpdir']);
    const pathFence = flags.has('path-fence') ? pathFenceFlag('') : pathFenceFlag(opts['path-fence']);
    const mediumAgentFolders = flags.has('medium-agent-folders') ? mediumAgentFoldersFlag('') : mediumAgentFoldersFlag(opts['medium-agent-folders']);
    const daemonTmpdir = flags.has('daemon-tmpdir') ? daemonTmpdirFlag('') : daemonTmpdirFlag(opts['daemon-tmpdir']);
    const toolsDiskLock = flags.has('tools-disk-lock') ? toolsDiskLockFlag('') : toolsDiskLockFlag(opts['tools-disk-lock']);
    const winCiFirst = flags.has('win-ci-first') ? winCiFirstFlag('') : winCiFirstFlag(opts['win-ci-first']);
    const sharedLock = flags.has('shared-lock') ? sharedLockFlag('') : sharedLockFlag(opts['shared-lock']);
    const runnerPriority = flags.has('runner-priority') ? runnerPriorityFlag('') : runnerPriorityFlag(opts['runner-priority']);
    const hostRestage = flags.has('host-restage') ? hostRestageFlag('') : hostRestageFlag(opts['host-restage']);
    const longRuns = flags.has('long-runs') ? longRunsFlag('') : longRunsFlag(opts['long-runs']);
    const runnerEnvHeal = flags.has('runner-env-heal') ? runnerEnvHealFlag('') : runnerEnvHealFlag(opts['runner-env-heal']);
    const runnerListenerHeal = flags.has('runner-listener-heal') ? runnerListenerHealFlag('') : runnerListenerHealFlag(opts['runner-listener-heal']);
    const workerSsh = flags.has('worker-ssh') ? workerSshFlag('') : workerSshFlag(opts['worker-ssh']);
    const runnerPlace = flags.has('runner-place') ? runnerPlaceFlag('') : runnerPlaceFlag(opts['runner-place']);
    const workerIntegrityLockGameData = flags.has('integrity-lock-game-data') ? integrityLockGameDataFlag('') : integrityLockGameDataFlag(opts['integrity-lock-game-data']);
    const workerTranscriptLabels = flags.has('transcript-labels') ? transcriptLabelsFlag('') : transcriptLabelsFlag(opts['transcript-labels']);
    const editorFence = flags.has('editor-fence') ? editorFenceFlag('') : editorFenceFlag(opts['editor-fence']);
    const workerPrefFence = flags.has('worker-pref-fence') ? workerPrefFenceFlag('') : workerPrefFenceFlag(opts['worker-pref-fence']);
    const liveRunGuard = flags.has('live-run-guard') ? liveRunGuardFlag('') : liveRunGuardFlag(opts['live-run-guard']);
    const workerIsolation = flags.has('worker-isolation') ? workerIsolationFlag('') : workerIsolationFlag(opts['worker-isolation']);
    const readLog = flags.has('read-log') ? readLogFlag('') : readLogFlag(opts['read-log']);
    const editorGitPackages = flags.has('editor-git-packages') ? editorGitPackagesFlag('') : editorGitPackagesFlag(opts['editor-git-packages']);
    const slotFence = flags.has('slot-fence') ? slotFenceFlag('') : slotFenceFlag(opts['slot-fence']);
    const ownTemp = flags.has('own-temp') ? ownTempFlag('') : ownTempFlag(opts['own-temp']);
    const projectRules = flags.has('project-rules') ? projectRulesFlag('') : projectRulesFlag(opts['project-rules']);
    const sandboxRootLock = flags.has('sandbox-root-lock') ? sandboxRootLockFlag('') : sandboxRootLockFlag(opts['sandbox-root-lock']);
    const ffuSlotsLock = flags.has('ffu-slots-lock') ? ffuSlotsLockFlag('') : ffuSlotsLockFlag(opts['ffu-slots-lock']);
    const slotClaudeHome = flags.has('slot-claude-home') ? slotClaudeHomeFlag('') : slotClaudeHomeFlag(opts['slot-claude-home']);
    const ffuSlotLease = flags.has('ffu-slot-lease') ? ffuSlotLeaseFlag('') : ffuSlotLeaseFlag(opts['ffu-slot-lease']);
    const rustBuildJobs = flags.has('rust-build-jobs') ? rustBuildJobsFlag('') : rustBuildJobsFlag(opts['rust-build-jobs']);
    const ffuCacheShare = flags.has('ffu-cache-share') ? ffuCacheShareFlag('') : ffuCacheShareFlag(opts['ffu-cache-share']);
    const ffuTakeSweep = flags.has('ffu-take-sweep') ? sweepModeFlag('ffu-take-sweep', '') : sweepModeFlag('ffu-take-sweep', opts['ffu-take-sweep']);
    const ffuFirstSweep = flags.has('ffu-first-sweep') ? sweepModeFlag('ffu-first-sweep', '') : sweepModeFlag('ffu-first-sweep', opts['ffu-first-sweep']);
    const deadSlotCache = flags.has('dead-slot-cache') ? sweepModeFlag('dead-slot-cache', '') : sweepModeFlag('dead-slot-cache', opts['dead-slot-cache']);
    const ffuTakeAdmission = flags.has('ffu-take-admission') ? sweepModeFlag('ffu-take-admission', '') : sweepModeFlag('ffu-take-admission', opts['ffu-take-admission']);
    const runnerTargetCap = flags.has('runner-target-cap') ? sweepModeFlag('runner-target-cap', '') : sweepModeFlag('runner-target-cap', opts['runner-target-cap']);
    const smallLeavings = flags.has('small-leavings') ? sweepModeFlag('small-leavings', '') : sweepModeFlag('small-leavings', opts['small-leavings']);
    const playerCache = flags.has('player-cache') ? sweepModeFlag('player-cache', '') : sweepModeFlag('player-cache', opts['player-cache']);
    const helperHeal = flags.has('helper-heal') ? helperHealFlag('') : helperHealFlag(opts['helper-heal']);
    const machineConfig = flags.has('machine-config') ? machineConfigFlag('') : machineConfigFlag(opts['machine-config']);
    const machineConfigWriters = flags.has('machine-config-writers') ? machineConfigWritersFlag('') : machineConfigWritersFlag(opts['machine-config-writers']);
    const machineStandard = flags.has('machine-standard') ? machineStandardFlag('') : machineStandardFlag(opts['machine-standard']);
    // w6665: the helpers it adds are Windows' (firewall groups, player-slot file, administrators_authorized_keys).
    await update(opts.root, {
      maxSandboxes: opt('max-sandboxes'),
      maxAgentsPerSandbox: opt('max-agents-per-sandbox'),
      maxUnity: opt('max-unity'),
      ...(opts.owner ? { owner: opts.owner } : {}),
      ...(opts.ref ? { ref: opts.ref } : {}),
      ...(opts.source ? { source: opts.source } : {}),
      ...(flags.has('no-firewall') ? { firewall: false } : {}),
      ...(flags.has('no-defender') ? { defender: false } : {}),
      ...(flags.has('no-ssh') ? { ssh: false } : {}),
      ...(opts['voice-whisper'] !== undefined ? { voiceWhisper: opts['voice-whisper'] } : {}),
      ...(workerFence ? { workerFence } : {}),
      ...(workerCaps ? { workerCaps } : {}),
      ...(transcriptLock ? { transcriptLock } : {}),
      ...(storeLock ? { storeLock } : {}),
      ...(updateLock ? { updateLock } : {}),
      ...(editorTmpdir ? { editorTmpdir } : {}),
      ...(pathFence ? { pathFence } : {}),
      ...(mediumAgentFolders ? { mediumAgentFolders } : {}),
      ...(daemonTmpdir ? { daemonTmpdir } : {}),
      ...(toolsDiskLock ? { toolsDiskLock } : {}),
      ...(winCiFirst ? { winCiFirst } : {}),
      ...(sharedLock ? { sharedLock } : {}),
      ...(runnerPriority ? { runnerPriority } : {}),
      ...(hostRestage ? { hostRestage } : {}),
      ...(longRuns ? { longRuns } : {}),
      ...(runnerEnvHeal ? { runnerEnvHeal } : {}),
      ...(runnerListenerHeal ? { runnerListenerHeal } : {}),
      ...(workerSsh ? { workerSsh } : {}),
      ...(runnerPlace ? { runnerPlace } : {}),
      ...(workerIntegrityLockGameData !== undefined ? { workerIntegrityLockGameData } : {}),
      ...(workerTranscriptLabels !== undefined ? { workerTranscriptLabels } : {}),
      ...(editorFence !== undefined ? { editorFence } : {}),
      ...(workerPrefFence !== undefined ? { workerPrefFence } : {}),
      ...(liveRunGuard ? { liveRunGuard } : {}),
      ...(workerIsolation ? { workerIsolation } : {}),
      ...(readLog ? { readLog } : {}),
      ...(editorGitPackages ? { editorGitPackages } : {}),
      ...(slotFence ? { slotFence } : {}),
      ...(ownTemp ? { ownTemp } : {}),
      ...(projectRules ? { projectRules } : {}),
      ...(sandboxRootLock ? { sandboxRootLock } : {}),
      ...(ffuSlotsLock ? { ffuSlotsLock } : {}),
      ...(slotClaudeHome ? { slotClaudeHome } : {}),
      ...(ffuSlotLease ? { ffuSlotLease } : {}),
      ...(ffuCacheShare ? { ffuCacheShare } : {}),
      ...(rustBuildJobs !== undefined ? { rustBuildJobs } : {}),
      ...(ffuTakeSweep ? { ffuTakeSweep } : {}),
      ...(ffuFirstSweep ? { ffuFirstSweep } : {}),
      ...(deadSlotCache ? { deadSlotCache } : {}),
      ...(ffuTakeAdmission ? { ffuTakeAdmission } : {}),
      ...(runnerTargetCap ? { runnerTargetCap } : {}),
      ...(smallLeavings ? { smallLeavings } : {}),
      ...(playerCache ? { playerCache } : {}),
      ...(helperHeal ? { helperHeal } : {}),
      ...(machineConfig ? { machineConfig } : {}),
      ...(machineConfigWriters ? { machineConfigWriters } : {}),
      ...(machineStandard ? { machineStandard } : {}),
      ...devDriveFlags(opts, flags),
      ...(flags.has('game-ports') ? { gamePorts: true } : {}),
    });
  } else if (cmd === 'reinstall') {
    if (!opts.root) throw new Error(USAGE);
    const opt = (k: string) => (opts[k] === undefined ? undefined : Number(opts[k]));
    const ok = await reinstall(opts.root, {
      ...(opts.anchor ? { anchor: opts.anchor } : {}),
      maxSandboxes: opt('max-sandboxes'),
      maxAgentsPerSandbox: opt('max-agents-per-sandbox'),
      maxUnity: opt('max-unity'),
      ...(opts.owner ? { owner: opts.owner } : {}),
      ...(flags.has('no-firewall') ? { firewall: false } : {}),
      ...(flags.has('no-defender') ? { defender: false } : {}),
      ...(flags.has('no-ssh') ? { ssh: false } : {}),
      ...devDriveFlags(opts, flags),
      ...(flags.has('game-ports') ? { gamePorts: true } : {}),
    });
    if (!ok && !process.exitCode) process.exitCode = 1;
  } else if (cmd === 'elevated') {
    // The install's one administrator step (elevatedSteps): run by an elevated copy of this script.
    if (!opts.steps || !opts.log) throw new Error(USAGE);
    process.exitCode = await elevatedFromFile(opts);
  } else if (cmd === 'uninstall') {
    if (!opts.root) throw new Error(USAGE);
    await uninstall({ root: opts.root, yes: flags.has('yes'), force: flags.has('force'), keepRegistration: flags.has('keep-registration') });
  } else if (cmd === 'migrate') {
    // The suffix is checked first, before anything else is read or moved (w7035).
    const firewallSuffix = firewallSuffixFlag(opts['firewall-suffix']);
    // There is no layout from before worker roots on Linux to move (Linux PCs started with the root install).
    if (isLinux) throw new Error('migrate moves a Mac or a Windows PC into a root; a Linux PC is installed straight into one (install)');
    if (!opts.root) throw new Error(USAGE);
    const mig = await import('./migrate.ts');
    if (flags.has('rollback')) await mig.rollback(opts.root);
    else if (flags.has('cleanup')) await mig.cleanup({ root: opts.root, legacy: flags.has('legacy') });
    else
      await mig.migrate({
        from: opts.from,
        fromService: opts['from-service'],
        config: opts.config,
        claudeConfigDir: opts['claude-config-dir'],
        oldSlots: opts['old-slots'],
        nightly: opts.nightly ? opts.nightly.split(';').filter(Boolean) : [],
        dryRun: flags.has('dry-run'),
        install: {
          root: opts.root,
          portalUrl: opts['portal-url']?.replace(/\/+$/, ''),
          maxSandboxes: num('max-sandboxes', 3),
          maxAgentsPerSandbox: num('max-agents-per-sandbox', 2),
          maxUnity: num('max-unity', 2),
              repoUrl: opts['repo-url'] ?? (opts.config ? '' : DEFAULT_REPO),
          service: opts.service ?? (isWin ? win.TASK_NAME : LABEL),
          firewall: !flags.has('no-firewall'),
          defender: !flags.has('no-defender'),
          noCleanup: flags.has('no-cleanup'),
          absoluteWorktrees: flags.has('absolute-worktrees'),
          owner: opts.owner,
          firewallSuffix,
          unitySlotsDir: opts['unity-slots-dir'],
          ssh: !flags.has('no-ssh'),
          sshHost: opts['ssh-host'],
          sshUser: opts['ssh-user'],
          // A migration moves what a machine already has into a root; a Dev Drive is a separate, later step (--dev-drive on an update).
          devDrive: 'off',
          ...(opts.instance ? instanceOptions(opts.instance, path.resolve(opts.root), opts) : {}),
        },
      });
  } else if (cmd === 'tools') {
    if (!opts.root) throw new Error(USAGE);
    process.exitCode = await tools(opts.root, opts.owner);
  } else if (cmd === 'baseline-runner') {
    // w7248: the baseline runner alone on Linux or macOS: what the install's sudo step does, run by a person at a terminal
    // when an update could not ask for the password. --remove takes it away. Windows: the install's administrator step.
    if (isWin) throw new Error("baseline-runner: Linux and macOS only (Windows: the FFFactoryBaseline task, made by the install's administrator step)");
    if (!opts.root) throw new Error(USAGE);
    const root = path.resolve(opts.root);
    const m = readManifest(root);
    const remove = flags.has('remove');
    if (!m && !remove) throw new Error(`${root} holds no worker install (no root.json)`);
    if (m && !remove && !MACHINE_RE.test(m.machineId)) throw new Error(`the machine id ${m.machineId} is not a name the baseline runner takes`);
    const code = await runBaselineStep(remove ? 'remove' : 'add', m && !remove ? { machine: m.machineId } : {});
    if (code !== 0) throw new Error(`the baseline runner's step: sudo exit ${code}`);
    const dir = baselineDir(process.platform);
    if (m && remove) m.outside = m.outside.filter((x) => x.kind !== 'baseline-runner');
    else if (m && baselineRunnerState(process.platform, dir) === 'current') noteOutside(m, { kind: 'baseline-runner', name: isMac ? MAC_BASELINE_LABEL : LINUX_BASELINE_TIMER, note: `the baseline runner (w7248, warn only): root runs ${dir}/runner-*.sh at boot and every hour (a folder only root writes); it fetches ff-factory main and records what it would run` });
    else if (m) throw new Error('the baseline runner is not there after the step');
    if (m) writeManifest(root, m);
    say(remove ? 'Removed the baseline runner.' : 'The baseline runner is in (warn only): it runs as root at boot and every hour.');
  } else if (cmd === 'game-ports') {
    // w8274: the game ports' tailnet-only rules alone on Linux or macOS: what the install's sudo step does (install or update
    // --game-ports), run at a terminal when an update could not ask for the password. --remove takes them away.
    if (isWin) throw new Error("game-ports: Linux and macOS only (Windows: firewall.ps1's rules, made by the install's administrator step)");
    if (!opts.root) throw new Error(USAGE);
    const root = path.resolve(opts.root);
    const m = readManifest(root);
    const remove = flags.has('remove');
    if (!m && !remove) throw new Error(`${root} holds no worker install (no root.json)`);
    const code = await runGamePortsStep(remove ? 'remove' : 'add');
    if (code !== 0) throw new Error(`the game ports' step: sudo exit ${code}`);
    if (m && remove) m.outside = m.outside.filter((x) => x.kind !== 'game-ports');
    else if (m && gamePortsState() === 'current') noteOutside(m, { kind: 'game-ports', name: gamePortsOutsideName(), note: gamePortsNote() });
    else if (m) throw new Error("the game ports' rules are not there after the step");
    if (m) writeManifest(root, m);
    say(remove ? "Removed the game ports' rules." : `Game ports: ${readGamePorts() ?? 'unread'}.`);
  } else if (cmd === 'prompt-rules') {
    // w8275 (warn only): every Windows-prompt rule on a finalfactory.exe or Unity.exe, read unelevated; nothing removed.
    if (!isWin) throw new Error('prompt-rules: Windows only (Mac and Linux firewall rules are w8274\'s)');
    if (!flags.has('remove-gone')) await sayPromptRules(os.tmpdir());
    else {
      // w8483 (lothsahn, w8482): the rules on programs that are gone, and only those, deleted by firewall.ps1 -RemoveGone
      // through the installer's administrator step (one UAC prompt, none in an elevated session); the list before and after.
      if (!opts.root) throw new Error(USAGE);
      const root = path.resolve(opts.root);
      const m = readManifest(root);
      if (!m) throw new Error(`prompt-rules --remove-gone: ${root} ${manifestProblem(root)}`);
      const l = layoutOf(root, anchorOf(m));
      say('Before:');
      await sayPromptRules(os.tmpdir());
      try {
        say((await elevatedSteps([{ kind: 'firewall', args: removeGoneArgs(l) }], { root: l.root, strict: true })).trim());
      } finally {
        // A failed or declined step still says what is left (w8483 review: the error keeps only the log's tail).
        say('After:');
        await sayPromptRules(os.tmpdir());
      }
    }
  } else if (cmd === 'read-log-helper') {
    // w7024: the Mac's read-log helper alone (install_helpers' equivalent): what the install's administrator step does, run
    // by the person in Terminal when the install or an update could not ask for the password. --remove takes it away.
    if (!isMac) throw new Error('read-log-helper: macOS only (Windows: the FFFactoryReadLog task, made by the install\'s administrator step)');
    if (!opts.root) throw new Error(USAGE);
    const root = path.resolve(opts.root);
    const m = readManifest(root);
    const remove = flags.has('remove');
    if (!m && !remove) throw new Error(`${root} holds no worker install (no root.json)`);
    const why = runMacReadLogStep(remove ? 'remove' : 'install', m?.service ?? LABEL);
    if (why) throw new Error(`the read log's root helper: ${why}`);
    if (m && remove) m.outside = m.outside.filter((x) => x.kind !== 'read-log-daemon');
    else if (m && macReadLogThere(m.service)) noteOutside(m, { kind: 'read-log-daemon', name: readLogInstance(m.service).macLabel, note: macReadLogNote(readLogInstance(m.service)) });
    else if (m) throw new Error("the read log's root helper is not there after the step");
    if (m) writeManifest(root, m);
    say(remove ? "Removed the read log's root helper." : `The read log's root helper runs. Once on this Mac, ${MAC_FDA_NOTE}.`);
  } else if (cmd === 'check') {
    if (!opts.root) throw new Error(USAGE);
    const root = path.resolve(opts.root);
    // After an uninstall the manifest is gone: --service names what to look for.
    const m = readManifest(root) ?? (opts.service ? ({ service: opts.service, outside: [] } as unknown as Manifest) : undefined);
    report(await check(root, m), m);
  } else {
    say(USAGE);
  }
}

// Real paths: a Mac's temp folder (/var -> /private/var), where the uninstall runs its copy, is a symlink.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exitCode = 1;
  });
}
