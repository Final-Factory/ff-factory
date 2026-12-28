// The thread of startChecks.ts (w11127): the daemon's start-up steps that ask where a path really is, as they are.
import fs from 'node:fs';
import { hostLookNow } from '../machine/hostLook.ts';
import { probeTools } from '../machine/baseline.ts';
import { saveGhAppTokens } from '../machine/ghApp.ts';
import { quietOrphansOf } from '../machine/benchQuiet.ts';
import { readActiveHook } from '../machine/benchRunners.ts';
import { runnerAgentName, runnerFolders } from '../machine/ciRunnerScale.ts';
import { readStartIn, startupEntryOf } from '../machine/runnerStart.ts';
import { benchTickets, readPassedMarks, writeBenchPriorities } from '../machine/benchLock.ts';
import { winHelperFlags, winHelperPrograms } from '../machine/helperBaseline.ts';
import { insideRoot, readText } from '../machine/hookRefresh.ts';
import { hashLoose, looseState } from '../machine/looseCopy.ts';
import { lastUsed, sameFolder, trulyWithin, withoutGit, workerFolders } from '../machine/pausedClones.ts';
import { listRealFolder, renameInRealFolder } from '../machine/lfsUnlink.ts';
import { linkBetween, lowFileWork } from '../machine/lowIntegrity.ts';
import { holdsLeases, playerSlots } from '../machine/playersBroker.ts';
import { pinnedAgy, pinnedGh, pinnedGitleaks, pinnedRust, pinnedShellcheck, pinnedUv, type PinnedToolParents } from '../machine/sharedCaches.ts';
import { runLinks } from '../machine/runLinks.ts';
import { writeRescueRefusals } from '../machine/rescueRefusal.ts';
import { hasSlotMarker, lastTouched, madeSlotCacheDir, plainFolderLook, seedEntriesLook, slotCacheNames, slotFoldersLook } from '../machine/slotCaches.ts';
import { readMachineConfigReport } from '../machine/machineConfig.ts';
import { asideStands, leavingLook, leavingNames } from '../machine/slotLeavings.ts';
import { pinnedAgentPython } from './agentPython.ts';
import { daemonSccacheReady } from './agentSccache.ts';
import { serveChecks } from './checkLane.ts';
import { fenceThread } from './fenceGuard.ts';
import { appendCleanupLog, passMarkerFile, staleAtFile, type PassMarker } from './cleanup.ts';
import { writeCheckoutPinFile } from './checkoutPin.ts';
import { prepareSlotHome, slotHomeReady } from './claudeHome.ts';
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
  playerSlots,
  holdsLeases,
  leavingNames,
  leavingLook,
  asideStands,
  probeTools,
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
  readStartIn,
  startupEntryOf,
  quietOrphansOf,
  readMachineConfigReport,
  takeToClean,
  giveBack,
  lowFileWork: (s: Parameters<typeof lowFileWork>[0]) => lowFileWork(s),
};

export type StartChecks = typeof CHECKS;

serveChecks(CHECKS, fenceThread);
