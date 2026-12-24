// The thread of startChecks.ts (w11127): the daemon's start-up steps that ask where a path really is, as they are.
import { probeTools } from '../machine/baseline.ts';
import { dependents } from '../machine/closedCloneRescue.ts';
import { sameFolder, trulyWithin, workerFolders } from '../machine/pausedClones.ts';
import { holdsLeases, playerSlots } from '../machine/playersBroker.ts';
import { pinnedRust } from '../machine/sharedCaches.ts';
import { asideStands, leavingLook, leavingNames } from '../machine/slotLeavings.ts';
import { serveChecks } from './checkLane.ts';
import { prepareSlotHome, slotHomeReady } from './claudeHome.ts';

const CHECKS = {
  prepareSlotHome,
  slotHomeReady: (dir: string, workerDir: string) => slotHomeReady(dir, workerDir),
  playerSlots,
  holdsLeases,
  leavingNames,
  leavingLook,
  asideStands,
  probeTools,
  dependents,
  sameFolder,
  trulyWithin,
  workerFolders,
  pinnedRust: (root: string | undefined, appDir: string) => {
    let why = 'not found';
    const found = pinnedRust(root, appDir, process.platform, { why: (w) => (why = w) });
    return { found, why };
  },
};

export type StartChecks = typeof CHECKS;

serveChecks(CHECKS);
