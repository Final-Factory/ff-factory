// The thread of startChecks.ts (w11127): the daemon's start-up steps that ask where a path really is, as they are.
import { bridgeInfo, bridgeUpSince } from './unityHang.ts';
import { notesLook, workerNotes } from '../machine/sandboxWorkers.ts';
import fs from 'node:fs';
import path from 'node:path';
import { saveCellSecret } from '../machine/cellSecrets.ts';
import { writeCiMemory } from '../machine/ciMemory.ts';
import { liveFfuSlotMax, writeFfuSlotCount } from '../machine/ffuSlots.ts';
import { hostLookNow } from '../machine/hostLook.ts';
import { installLook, probeTools } from '../machine/baseline.ts';
import { saveGhAppTokens } from '../machine/ghApp.ts';
import { quietOrphansOf } from '../machine/benchQuiet.ts';
import { readActiveHook } from '../machine/benchRunners.ts';
import { runnerAgentName, runnerFolders } from '../machine/ciRunnerScale.ts';
import { readStartIn, startupEntryOf } from '../machine/runnerStart.ts';
import { writeClosedFile } from '../machine/benchTurn.ts';
import { folderLastWrite, hostsLooked, unsentBytes } from '../machine/hostWatch.ts';
import { keptCapsLines } from '../machine/workerCaps.ts';
import { readLeases } from '../machine/leftovers.ts';
import { shellGroupsLook } from '../machine/shellGroups.ts';
import { playerSlotRoots } from './ownLeftovers.ts';
import { voiceSetupLook } from './voiceSetup.ts';
import { benchTickets, readPassedMarks, writeBenchPriorities } from '../machine/benchLock.ts';
import { toolDirsLook } from '../machine/projectTools.ts';
import { unixHelpersNow, winHelperFlags, winHelperPrograms } from '../machine/helperBaseline.ts';
import { insideRoot, readText } from '../machine/hookRefresh.ts';
import { hashLoose, looseState } from '../machine/looseCopy.ts';
import { lastUsed, sameFolder, trulyWithin, withoutGit, workerFolders } from '../machine/pausedClones.ts';
import { loginLabelLook, readBackLook } from '../machine/readLabelLook.ts';
import { readFenceMode } from '../machine/readFence.ts';
import { nightsLook, statsReads } from '../machine/statsReads.ts';
import { runnerLogs, suppressedUsageSample } from '../machine/usageHistory.ts';
import { listRealFolder, renameInRealFolder } from '../machine/lfsUnlink.ts';
import { linkBetween, lowFileWork } from '../machine/lowIntegrity.ts';
import { dropLease, holdsLeases, leaseFiles, playerSlots } from '../machine/playersBroker.ts';
import { pinnedAgy, pinnedGh, pinnedGitleaks, pinnedRust, pinnedShellcheck, pinnedUv, type PinnedToolParents } from '../machine/sharedCaches.ts';
import { runLinks } from '../machine/runLinks.ts';
import { writeRescueRefusals } from '../machine/rescueRefusal.ts';
import { hasSlotMarker, lastTouched, madeSlotCacheDir, plainFolderLook, seedEntriesLook, slotCacheNames, slotFoldersLook } from '../machine/slotCaches.ts';
import { readMachineConfigReport } from '../machine/machineConfig.ts';
import { auditFolders, auditNames, readOwnRuns } from '../machine/auditLooks.ts';
import { asideStands, leavingLook, leavingNames } from '../machine/slotLeavings.ts';
import { pinnedAgentPython } from './agentPython.ts';
import { daemonSccacheReady } from './agentSccache.ts';
import { serveChecks } from './checkLane.ts';
import { mendShimModes } from '../machine/pathFence.ts';
import { keptTicketOf } from '../machine/benchProxy.ts';
import { goneSandboxes } from '../machine/goneSandboxes.ts';
import { fenceThread } from './fenceGuard.ts';
import { appendCleanupLog, passMarkerFile, staleAtFile, type PassMarker } from './cleanup.ts';
import { writeCheckoutPinFile } from './checkoutPin.ts';
import { prepareSlotHome, projectHomesDue, slotHomeReady } from './claudeHome.ts';
import { isLink } from './fsLink.ts';
import { giveBack, takeToClean } from './mediaLock.ts';

const TOOLS = { uv: pinnedUv, gh: pinnedGh, agy: pinnedAgy, shellcheck: pinnedShellcheck, gitleaks: pinnedGitleaks, python: pinnedAgentPython, rust: pinnedRust };

/** Where a pinned tool is, or why there is none: the daemon's own look, with its stamp check. */
function pinnedTool<K extends keyof typeof TOOLS>(tool: K, root: string | undefined, appDir: string, parents: PinnedToolParents): { found: ReturnType<(typeof TOOLS)[K]>; why: string } {
  let why = 'not found';
  const found = TOOLS[tool](root, appDir, process.platform, { ...parents, why: (w) => (why = w) }) as ReturnType<(typeof TOOLS)[K]>;
  return { found, why };
}

const CHECKS = {
  prepareSlotHome,
  slotHomeReady: (dir: string, workerDir: string) => slotHomeReady(dir, workerDir),
  projectHomesDue: (root: string, medium: string) => projectHomesDue(root, medium),
  playerSlots,
  holdsLeases,
  leavingNames,
  leavingLook,
  asideStands,
  probeTools,
  installLook,
  toolDirsLook,
  unixHelpersNow: (o: Parameters<typeof unixHelpersNow>[0], listens: boolean | undefined) => unixHelpersNow(o, listens),
  sameFolder,
  trulyWithin,
  workerFolders,
  pinnedTool,
  listRealFolder,
  renameInRealFolder,
  linkBetween: (p: string, top: string) => linkBetween(p, top),
  daemonSccacheReady: (dir: string) => daemonSccacheReady(dir),
  hostLookNow,
  benchTickets,
  readPassedMarks,
  writeBenchPriorities,
  writeCheckoutPinFile,
  writeRescueRefusals,
  /** w11842: small portal-driven persistence files, kept off the event loop so fenceGuard realpaths never stall it. */
  writeSmallFile: (file: string, data: string, mode?: number) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, mode !== undefined ? { mode } : undefined);
  },
  removeSmallPath: (target: string, recursive = false) => {
    fs.rmSync(target, { recursive, force: true });
  },
  writeCiMemory,
  keepFfuSlotCount: (root: string, count: number) => {
    const was = liveFfuSlotMax(root);
    writeFfuSlotCount(root, count);
    return was;
  },
  saveCellSecret,
  isLink: (p: string) => isLink(p),
  insideRoot: (dir: string, root: string | undefined) => insideRoot(dir, root),
  readText: (file: string) => readText(file),
  looseState,
  hashLoose,
  saveGhAppTokens,
  winHelperPrograms,
  winHelperFlags,
  savePassMarker: (dir: string, m: PassMarker) => void (fs.existsSync(dir) && passMarkerFile(dir).save(m)),
  clearPassMarker: (dir: string) => passMarkerFile(dir).clear(),
  saveStaleAt: (dir: string, at: number) => void (fs.existsSync(dir) && staleAtFile(dir).save(at)),
  appendCleanupLog: (dir: string, entry: object, make: boolean) => void ((make || fs.existsSync(dir)) && appendCleanupLog(dir, entry)),
  madeSlotCacheDir,
  slotCacheNames,
  hasSlotMarker,
  plainFolderLook,
  slotFoldersLook,
  seedEntriesLook,
  lastTouched: (dir: string) => lastTouched(dir),
  lastUsed,
  withoutGit,
  runLinks: (input: Parameters<typeof runLinks>[0]) => runLinks(input),
  readActiveHook,
  runnerFolders,
  runnerAgentName,
  exists: (file: string) => fs.existsSync(file),
  loginLabelLook,
  readBackLook,
  mendShimModes,
  keptTicketOf,
  goneSandboxes,
  // The status folders come with the ask: the daemon learns of them (addMcpStatusDir), this thread does not.
  bridgeInfo: (project: string, dirs: string[]) => bridgeInfo(project, dirs),
  bridgeUpSince: (project: string, since: number | undefined, dirs: string[]) => bridgeUpSince(project, since, dirs),
  workerNotes: (dir: string) => workerNotes(dir),
  notesLook: (dir: string) => notesLook(dir),
  hostsLooked,
  statsReads,
  nightsLook,
  runnerLogs: (root: string) => runnerLogs(root),
  suppressedUsageSample: (root: string | undefined, busy: boolean) => suppressedUsageSample(root, busy),
  /** What it could not write, or undefined. */
  writeClosedFile: (root: string, own: Record<string, string>, keep: string[]) => {
    let said: string | undefined;
    writeClosedFile(root, own, (l) => (said = l), new Set(keep));
    return said;
  },
  voiceSetupLook,
  shellGroupsLook,
  playerSlotRoots: (o: { platform: string; home: string; workerRoot?: string; env: Record<string, string | undefined> }) => playerSlotRoots(o),
  readLeases,
  leaseFiles,
  dropLease,
  folderLastWrite,
  unsentBytes,
  keptCapsLines,
  readFenceMode: (appDir: string) => readFenceMode(appDir),
  readStartIn,
  startupEntryOf,
  quietOrphansOf,
  readMachineConfigReport,
  takeToClean,
  giveBack,
  auditFolders,
  auditNames,
  readOwnRuns,
  lowFileWork: (s: Parameters<typeof lowFileWork>[0]) => lowFileWork(s),
};

export type StartChecks = typeof CHECKS;

serveChecks(CHECKS, fenceThread);
