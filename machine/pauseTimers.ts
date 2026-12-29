/**
 * Pause-aware gating for the machine daemon's recurring timers (w9235).
 *
 * When a machine is paused, the daemon must keep only what pause, the portal link, the tray, self-update and
 * supervisor health need, the gate that holds the CI runners, and the look at free disk space (low-space clean-up passes
 * only); background maintenance (slot caches, disk usage, runner watches) skips immediately while paused, and
 * worker-support timers (Unity slot mailbox, bench turns, MCP scopes, leftovers, session sweep, sandbox pool) skip once paused and no agent or sandbox editor is still winding
 * down. Leaving the intervals armed and gating their callbacks means unpause resumes every timer cleanly on its
 * next tick without re-registration races.
 */

export type PauseTimerPolicy = 'keep' | 'skip-when-paused' | 'skip-when-paused-quiet';

export interface PauseTimerState {
  /** Machine is currently paused (manual, schedule, or activity). */
  paused: boolean;
  /** Machine is paused AND no live agent session or sandbox editor is still running. */
  quiet: boolean;
}

/**
 * Every recurring `loopLabel('timer <name>')` timer in `machine/daemon.ts`, classified by whether it runs while the
 * machine is paused. Tested against `machine/daemon.ts` so new timers are classified too.
 */
export const DAEMON_TIMER_POLICIES: Record<string, PauseTimerPolicy> = {
  // ---- Keep while paused: portal link, tray, pause/unpause, supervisor health, self-update ----
  parentReport: 'keep',
  // What the other daemon on this root keeps its hands off; once it is old, that one stops judging at all (w11545).
  writeSharedRootFacts: 'keep',
  sharedLook: 'keep',
  trayState: 'keep',
  bootAnchor: 'keep',
  offerSelfUpdate: 'keep',
  machineConfig: 'keep',
  'outsideWatch.tick': 'keep',
  heartbeat: 'keep',
  selfReboot: 'keep',
  'selfUpdate.tick': 'keep',
  reportStats: 'keep',
  keepLogs: 'keep',
  recordUsageSample: 'keep',
  // Holds the CI runners while paused: without it they go on taking jobs.
  'loadGate.tick': 'keep',
  // Starts low-space passes only while paused (CleanupRunnerDeps.paused), so the disk cannot fill unwatched.
  'cleaner.tick': 'keep',

  // ---- Skip immediately while paused: background maintenance, disk walks, CI/runner watches ----
  'steamClient.tick': 'skip-when-paused',
  resendBaseline: 'skip-when-paused',
  readToolsAgain: 'skip-when-paused',
  recheckProjectTools: 'skip-when-paused',
  fillProjectPlugins: 'skip-when-paused',
  tempAudit: 'skip-when-paused',
  ownTempRemake: 'skip-when-paused-quiet', // a worker may still run while the machine is paused
  sandboxRootAudit: 'skip-when-paused',
  ffuSlotsAudit: 'skip-when-paused',
  'runnerCache.tick': 'skip-when-paused',
  'compileBreaker.tick': 'skip-when-paused',
  'runnerUnits.tick': 'skip-when-paused',
  'runnerEnv.tick': 'skip-when-paused',
  'noCiRunners.first': 'skip-when-paused',
  'noCiRunners.tick': 'skip-when-paused',
  'runnerPlace.first': 'skip-when-paused',
  'runnerPlace.tick': 'skip-when-paused',
  'runnerStart.first': 'skip-when-paused',
  'runnerStart.tick': 'skip-when-paused',
  'hookRefresh.tick': 'skip-when-paused',
  runLinks: 'skip-when-paused',
  'licenseHeal.first': 'skip-when-paused',
  'licenseHeal.tick': 'skip-when-paused',
  'ciFirst.tick': 'skip-when-paused',
  'runnerPriority.tick': 'skip-when-paused',
  benchPriorities: 'skip-when-paused',
  'slotCaches.tick': 'skip-when-paused',
  sweepLeavings: 'skip-when-paused',
  warmScopeProbes: 'skip-when-paused',
  reportBenchHours: 'skip-when-paused',
  'diskUsage.tick': 'skip-when-paused',
  ensureBashTmp: 'skip-when-paused',
  loginRelabel: 'skip-when-paused',
  'runnerListenerHeal.first': 'skip-when-paused',
  'runnerListenerHeal.tick': 'skip-when-paused',
  'portalSshAudit.first': 'skip-when-paused',
  portalSshAudit: 'skip-when-paused',

  // ---- Skip once paused and drained (0 live agents and 0 running sandbox editors) ----
  // Workers still winding down read the files it gives back (w11582).
  readBackWatch: 'skip-when-paused-quiet',
  'pool.tick': 'skip-when-paused-quiet',
  sandboxWorkers: 'skip-when-paused-quiet',
  'ticketLook.refresh': 'skip-when-paused-quiet',
  slotTick: 'skip-when-paused-quiet',
  'benchTurn.tick': 'skip-when-paused-quiet',
  'benchRunners.tick': 'skip-when-paused-quiet',
  'benchQuiet.tick': 'skip-when-paused-quiet',
  'nightlyPlayers.tick': 'skip-when-paused-quiet',
  'readLog.tick': 'skip-when-paused-quiet',
  'winCiFirst.tick': 'skip-when-paused-quiet',
  'winCiFirst.held': 'skip-when-paused-quiet',
  'reaper.tick': 'skip-when-paused-quiet',
  'procsBroker.tick': 'skip-when-paused-quiet',
  'leftovers.tick': 'skip-when-paused-quiet',
  'abandonedGit.tick': 'skip-when-paused-quiet',
  'hostWatch.tick': 'skip-when-paused-quiet',
  refreshMcpScopes: 'skip-when-paused-quiet',
  syncHostEditors: 'skip-when-paused-quiet',
  'testHistory.tick': 'skip-when-paused-quiet',
  'maxTail.poll': 'skip-when-paused-quiet',
  strayServerWatch: 'skip-when-paused-quiet',
  strayLowServers: 'skip-when-paused-quiet',
  'benchProxy.restoreAll': 'skip-when-paused-quiet',
  'playersLeaseSweep.first': 'skip-when-paused-quiet',
  playersLeaseSweep: 'skip-when-paused-quiet',
  'sweeper.tick': 'skip-when-paused-quiet',
  writeCleanupFacts: 'skip-when-paused-quiet',
  'ffuRetry.tick': 'skip-when-paused-quiet',
  'ffuFloorRetry.tick': 'skip-when-paused-quiet',
  'steadySlotTrim.tick': 'skip-when-paused-quiet',
  'slotGrowthStop.tick': 'skip-when-paused-quiet',
  // A ci_runners change (setPlan) and the gate's changes look at the runners by themselves while this is skipped.
  'ciRunnerScale.tick': 'skip-when-paused-quiet',
};

/** Whether a timer with `policy` should run in `state`. */
export function shouldRunTimer(policy: PauseTimerPolicy, state: PauseTimerState): boolean {
  if (policy === 'keep') return true;
  if (policy === 'skip-when-paused') return !state.paused;
  return !state.quiet;
}

/** Wrap a timer callback so it becomes a no-op whenever `policy` skips in the current pause state. */
export function pauseGated(policy: PauseTimerPolicy, state: () => PauseTimerState, fn: () => void): () => void {
  if (policy === 'keep') return fn;
  return () => {
    if (!shouldRunTimer(policy, state())) return;
    fn();
  };
}
