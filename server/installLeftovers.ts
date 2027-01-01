import fs from 'node:fs';
import { hasCleanSuffix, packUnchecked, withoutCleanSuffix } from './renameAway.ts';
import os from 'node:os';
import path from 'node:path';
import type { FfuFloorMode } from './ffuFloor.ts';
import { CLOSED_LATELY, GIT_NOT_RUN, GIT_REFUSED, dropNested, hasRealCommits, localWorkWhy, isRepoAt, neverDelete, emptyRepo, reposUnder, unpushedWorkWhy, closedWorkWhy, norm, sessionRelaxed, sizeOf, touchedSince, touchedWhy, within, type CleanupGuard, type CleanupItem, type RepoVerdictCache } from './cleanup.ts';
import { CONTEXT_MAX_AGE_HOURS, requestIdsIn, type StaleContext, type StalePlan } from './staleOutput.ts';
import { expandShortNamesAsync, mentionsKnown, real, realAsync } from './ownLeftovers.ts';
import { procPlaces, type ProcPlace } from './procPlaces.ts';
import { isLink, isLinkAsync } from './fsLink.ts';
import { gitIgnores, strayCargoOutput } from './cleanupFolders.ts';
import { isPublished, type PublishedRecord } from './published.ts';
import { gitExecFile } from './safeGit.ts';
import { benchQueueDir } from '../machine/benchQueue.ts';
import { benchLockDir, pidAlive } from '../machine/benchLock.ts';
import { bootFor, lockDeadSinceBoot, oursFor } from '../machine/pids.ts';
import { holdsJob, listenerLog, readListenerLog, runnerCensus } from '../machine/benchRunners.ts';
import { FFU_SLOTS_DIR, readSlotState, readSlotStateAsync, readSlotStateStrict, readSlotStateStrictAsync } from '../machine/ffuSlots.ts';
import { cargoUnitHashes, idleLeafDirs, planCargoSweep, sweptUnits, type CargoSweep } from './cargoGraphSweep.ts';
import { daemonPlayerCacheAsk, judgePlayerCache, PLAYER_CACHE_RULE_NAME } from './playerCacheRule.ts';
import { SMALL_LEAVING_RULE, smallLeavings } from './smallLeavings.ts';
import { PLAYER_CACHE_ENTRY } from '../machine/playerCache.ts';
import { redactTokenShapes } from '../shared/secretShapes.ts';
import { unsavedFiles } from '../machine/closedTempUnsaved.ts';
import { cargoParts, PLAYER_BUILD_RULES, savedInBuildWhy, savedWithPlayersWhy } from './savedInBuild.ts';

/**
 * Leftovers inside the install folder (w899, docs/self-recovery.md "Install-folder leftovers"): what w876 had to remove
 * by hand on LothDesktop on 2026-10-10 (D: fell from 104 GB to 60 GB free while the daemon's clean-up kept most of it
 * as "not attributable"):
 *
 * - per-commit player builds beyond the newest few, in each sandbox's `.nightly-builds/cache` and `Builds/cache`, old
 *   `Builds/bench*` folders and capture output (`.nightly-builds/clips`, `shots`);
 * - the nightly lab's (`<install>/nightly`, and `<install>/nightly-history` since w1099) builds beyond the newest few, runs,
 *   rehearsals and logs past their age;
 * - folders of sessions that stopped: `<install>/tmp/ffa-<session>` (also those holding fixture repos) and stale `scratch/`;
 *   one that cannot go whole (a clone with work on no remote, something changed lately, too many entries to judge) is taken
 *   entry by entry instead, so only that clone or entry stays (w1575: one 1-commit clone kept 48.7 GB on beast);
 * - per-commit player builds in every session's folder, live and resumed ones too, beyond the newest few (w1575: 24 builds,
 *   about 46 GB, in the folders of LothDesktop's open requests on 2026-10-19);
 * - the rebuildable caches in a session's folder that had no activity for a day, resumed sessions' too (w1719): player
 *   builds and the tars a release packs them into, a Unity project's Library/Temp/obj/Logs, node_modules, digested Profiler
 *   captures, frames beside their clip; while disk is below the soft threshold all but a whole Library go after 15 minutes
 *   with no write (w1813);
 * - a Claude task `.output` file past a cap (a runaway writer reached 99.6 GB; the space came back only when its
 *   process ended): the file goes and, when its session has stopped, so does the process still writing it.
 *
 * Lothsahn's rule (2026-10-10): clean-up deletes only inside the install folder. Every item is checked to lie
 * inside `root`, and Library, Assets, .git, Inbox and the other folders of a sandbox are never looked into: only the named
 * children below are. A live session's folder (the guard's inUse), a repo with local work, and anything touched
 * recently stay.
 */

export interface InstallLeftoverSettings {
  /** Per-commit builds (and bench/cache entries) of one folder: the newest this many are kept whatever their age. */
  keepBuilds: number;
  /** The others go once nothing inside changed for this many hours (a worker still building into one keeps it). */
  buildUntouchedHours: number;
  /** A `Builds/bench*` folder goes once untouched this many days. */
  benchDays: number;
  /** Capture output (`.nightly-builds/clips`, `shots`) goes once untouched this many days. */
  captureDays: number;
  /** The nightly lab's runs and logs past this many days (the newest run stays). */
  nightlyRunDays: number;
  /** The nightly lab's rehearsals past this many days. */
  rehearsalDays: number;
  /** A stopped session's folder in the agent temp root goes once untouched this many hours. */
  sessionTempHours: number;
  /**
   * The folder of a stopped worker whose requests all closed goes once untouched this many minutes, on every pass (w3656);
   * only its clones with commits on no remote or a stash stay. 0: 15.
   */
  closedSessionMinutes: number;
  /** `scratch/` entries go once untouched this many days (and when no open request is named in them). */
  scratchDays: number;
  /** A Claude task `.output` file past this many GB is removed, and its writer ended when its session has stopped. */
  outputCapGB: number;
  /** A session's folder with nothing written for this many hours, and no worker or process on it, loses its rebuildable caches (w1719); 0: never. */
  idleCacheHours: number;
  /**
   * While free space is below the soft threshold, a stopped session's folder with nothing written for this many minutes loses
   * its rebuildable caches at once, a whole Library apart (only its build caches go: w1813); 0: never.
   */
  lowCacheSettleMinutes: number;
  /**
   * A running or blocked worker's cargo target over this many GB goes once cargo is done with it (no cargo-like process in the
   * worker's tree, no write for lowCacheSettleMinutes, or 15 min when that is 0), whatever the drive's free space (w3426):
   * cargo never deletes what an older build left, so one worker's target grew to 23.6 GB. 8 GB is about 1.4 times a fresh
   * target (5.8 GB, measured), so three workers stay near 20 GB; 0: never.
   */
  cargoTargetCapGB: number;
  /**
   * The Unity `Library` folders in one worker's temp folder (a `scratch_clone.sh --library` copy of the source's Library, each
   * a whole copy) together over this many GB lose the oldest idle ones, on every pass and for running, blocked and stopped
   * workers alike (w3674): one running worker made four such copies in 50 minutes (14:18 to 15:08 UTC, 2026-11-08), each the
   * size of the source's Library (slot3's: 33.9 GB), used only the newest, and F: went from about 99 GB free to 0, while the
   * low pass never takes a running worker's Library. 40 lets one warm copy (about 34 GB) stay and not a second; 0: never.
   */
  libraryCopyCapGB: number;
  /**
   * A timed run's laid-out build (`<install>/timing/builds/b<i>`, machine/timedRunner.ts) goes once untouched this many hours
   * while no timing ticket is held or waiting and no timed run is in flight: the next run lays it out again from timing/cache
   * (w3502: 3.6 GB on LothDesktop's V:).
   */
  timingBuildHours: number;
  /** An FFU runner's job folder (`<install>/ffu-runners/<runner>/_work/<entry>`) goes once untouched this many days while that runner runs no job (w3502). */
  runnerWorkDays: number;
  /**
   * An ffu slot's cargo target (`<install>/ffu-sandboxes/slot<N>/target`, machine/ffuSlots.ts, w3764) over this many GB loses
   * its debug/incremental, then the whole target, once cargo is done with it, on every pass. It is kept warm on purpose
   * between workers, so the cap sits above the per-worker cargoTargetCapGB: on BEAST (w3764, measured) a fresh target was
   * 6.8 GB and the same target after three branch switches 21.4 GB; 16 GB keeps about two branches warm. docs/ffu-sandboxes.md.
   * 0: never.
   */
  ffuSlotTargetCapGB: number;
  /** An ffu slot's cargo target goes whole once untouched this many days while no running or resumable worker holds the slot (w3764). */
  ffuSlotIdleDays: number;
  /**
   * An ffu slot's cargo target keeps what its workspace built within this many hours of its newest build, and everything
   * that build used (server/cargoGraphSweep.ts, w4258); older units nothing current uses go on every pass. Over the cap, the
   * window narrows to 24, 6 and 1 h. 0: no sweep (the w3764 rule: incremental cache, then the whole target).
   */
  ffuSlotKeepHours: number;
  /**
   * A released slot (no running or resumable worker holds it, nothing runs from it) is swept to what its last worker built
   * within this many hours of its newest build per profile, under the cap or not (w5503): the next worker on another branch
   * keeps the dependencies that build used warm, and the variants an earlier build left stop riding along for a week
   * (LothDesktop slot2, 2026-11-25: 8.8 of 12.8 GB was units no build of its last hour used). 0: the held-slot window.
   */
  ffuSlotReleasedKeepHours: number;
  /**
   * What the rule ffu-runner-target does with an idle FFU runner's cargo target (`_work/<entry>/target` and
   * `_work/<entry>/<child>/target`, w6291): 'off' (the default) touches nothing, 'warn' plans nothing and lists what 'on' would
   * take, with the units it would have swept that a later build used again counted (`runnerWarnFile`), 'on' takes it.
   * lothsahn's lockout rule (docs/worker-fence.md "Modes, off by default"): warn-only first, enforcement flips the default in
   * a separate PR after measured zero misses. 'off' is meant as the recovery route that needs no person; a value that is not
   * one of the three falls back to the default. Off by default since w6291's decision (lothsahn, 2026-11-28: "Drop FF Factory's
   * sweep; the CI's own cap is enough."): ffu's tools/ci-runners/keep_target.sh trims the runner's target/ at every job's end
   * (units unused 3 days, a 20 GB cap, cargo clean under 30 GB free), and in warn this rule listed nothing on LothDesktop: CI
   * makes target/ before cargo does, so it has no CACHEDIR.TAG and isCargoTarget skips it (2026-11-28; w8741 re-measures it).
   * w8741: daemon.json `runnerTargetMode` sets it (runnerFirstSettings, the daemon's start line says it), switched per machine
   * by `ops_worker machine_update runner_target_cap off|warn|on`.
   */
  runnerTargetMode: 'off' | 'warn' | 'on';
  /**
   * The rule ffu-runner-work in the first step of a LOW pass (scope 'ffu-slots', w6524): an idle FFU runner's job folders,
   * untouched lowCacheSettleMinutes, taken before the slow steps, and so also by the low or asked step that runs alone while
   * a pass that is not low is in flight (server/cleanup.ts midPassLow). On LothDesktop, 2026-11-27, runner 2's 13.8 GB job
   * folder stayed while an hourly pass ran 45+ min and four low or asked steps each planned 0 items. 'on' (the default) takes
   * it, 'warn' lists what 'on' would take ("warn-only (runnerFirstMode warn, w6524)"), 'off' leaves the step as it was; a value
   * that is not one of the three falls back to the default. lothsahn's lockout rule: warn-only first (#1506), then 'on' in its
   * own PR (w6547) once the warn listings were clean: on LothDesktop, 2026-11-29 00:13Z to 02:00Z, seven low or asked steps
   * listed 4 job folders 19 times, each of a runner its own _diag Worker logs show idle then (runner 1 idle 23:24Z to 01:21Z,
   * runner 2 01:47Z to 02:08Z), and no runner running a job was ever listed. Each removal re-checks the runner first
   * (runnerBusyNow). daemon.json `runnerFirstMode` ("warn" or "off") switches back with no code change at the next daemon start (runnerFirstSettings).
   */
  runnerFirstMode: 'off' | 'warn' | 'on';
  /**
   * w8522: the ffu slots' stale-unit sweep and over-cap trims of a HELD slot in the first step of every pass (scope 'ffu-slots'),
   * by the same verdicts the later cap or stale step gives (no slot is taken whole for being held, nothing is swept while a
   * cargo process builds in it or a program runs from it). Until now the first step took only released slots' targets whole,
   * and the sweep of a held slot waited for the cap step, which runs after the regular step. On m3, 2026-12-05 22:36Z to
   * 2026-12-06 00:42Z, three passes in a row were cut off in their regular or own step by daemon updates (29, 36 and 59 min in)
   * having removed nothing, while all three slots were held: their targets grew to 10, 25 and 15 GB, and the disk fell from 30
   * to 10 GB free in about an hour (w8520). 'on' takes what the sweep plans, 'warn' (the default) lists it in the log
   * ("warn-only (ffuFirstSweepMode warn, w8522)"), 'off' leaves the step as it was; a value that is not one of the three falls
   * back to the default. daemon.json `ffuFirstSweepMode` switches it at the next daemon start (runnerFirstSettings).
   */
  ffuFirstSweepMode: 'off' | 'warn' | 'on';
  /**
   * An idle FFU runner's cargo target keeps what its workspace built within this many hours of its newest build, and everything
   * that build used (server/cargoGraphSweep.ts, w6291); the window narrows to 24, 6, 1 h and 15 min only while the target is over
   * runnerTargetCapGB. Measured on ffu-lothdesktop-1 (2026-11-27, 2049 units): a 48 h window kept all of them (frees 0), 24 h freed
   * 0.01 GB, 6 h 0.51 GB, 1 h 4.5 GB. The warm target is almost all live, so 48 h (the ffu slots' ffuSlotKeepHours) only drops the
   * variants no build of two days uses. 0: no sweep.
   */
  runnerTargetKeepHours: number;
  /**
   * An idle FFU runner's cargo target over this many GB, after its stale units, goes whole once nothing in it was written for the
   * settle time (w6291): an active runner is never runnerWorkDays untouched, so its target had no cap until a low pass took the
   * whole job folder (a cold CI build). The warm target measured 19.8 GB physical on ffu-lothdesktop-1 (debug 16.5 GB, 8.4 GB of
   * it PDBs; release 2.7 GB), the ffu slots' targets 14.5 to 20.7 GB; 24 GB leaves about 20% over a warm target and bounds a
   * runner near 24 GB instead of letting it grow until a low pass. 0: no cap.
   */
  runnerTargetCapGB: number;
  /**
   * w8507: what a low pass that is not critical does to an idle FFU runner's job folder. 'prune' (the default): its cargo
   * targets lose their stale units (the runnerTargets sweep at runnerLowKeepHours, narrowing to 15 min only while over
   * runnerTargetCapGB), and the whole job folder goes only below the critical line or once untouched runnerWorkDays. 'whole':
   * the rule before w8507, the whole job folder after the settle time. On LothDesktop the low passes took a runner's whole
   * job folder (10 to 12.6 GB) about 16 times in 29 h (2026-12-05/06, cleanup-log.jsonl), and each next job checked out
   * afresh (115 to 140 s) and built cold (503 sccache misses, 1815 s on check (Windows), run 47619320025), while runners that
   * kept theirs missed 12 or 13. lothsahn, 2026-12-06: "Prune only stale build parts; delete the whole workspace only when
   * critical." daemon.json `runnerLowMode` ("whole") switches back with no code change at the next daemon start.
   * w8825: the prune reached no real runner, whose targets have no CACHEDIR.TAG (keep_target.sh), so a low pass above the
   * critical line freed nothing from an idle runner; an untagged target (isRunnerCargoTarget) is pruned by runnerTargetMode
   * ('warn' lists, 'on' takes, 'off' skips).
   */
  runnerLowMode: 'prune' | 'whole';
  /**
   * w8507: a low pass's window for a runner target's stale units: what no build within this many hours of its newest build
   * used. 1 h freed 4.5 GB of 2049 units on ffu-lothdesktop-1 (w6291's measure, 2026-11-27), 6 h 0.51 GB.
   */
  runnerLowKeepHours: number;
  /**
   * w8942: what a pass above the critical line does to an ffu slot's target that no running or resumable worker holds. 'trim'
   * (the default): a low pass sweeps its stale units with the window narrowing only until it fits ffuSlotTargetCapGB, and
   * takes its idle debug/incremental, never the whole target; a target still over the cap after that goes whole unless it is
   * the machine's most recently written ffu slot target, which stays (one warm target per machine). 'whole': the rule before
   * w8942, the whole target on every low pass once settled, and whole over the cap. Below the critical line the whole target
   * goes as before. Why: on m3 every low pass took a released target whole (15.0, 12.8 and 9.7 GB on 2026-12-07, daemon.log),
   * so each next take built cold and wrote 12 to 22 GB within an hour, the disk falling about 10 GB in 8 to 16 min (w8725),
   * while the same graph sweep keeps a 13.7 GB live set of a 15.7 GB target (m3 slot2, 2026-12-10). daemon.json
   * `ffuSlotLowMode` ("whole") switches back with no code change at the next daemon start.
   */
  ffuSlotLowMode: 'trim' | 'whole';
  /**
   * w10337 (server/ffuFloor.ts): keep the free space a new FFU worker needs. 'on': passes start above that floor, and a pass still
   * under it at its end takes released slots' whole targets, the longest unwritten first, until it is met. 'warn': the same, but
   * that last step only says what it would take. 'off': neither, as before w10337.
   * A daemon runs 'on' unless daemon.json says otherwise (runnerFirstSettings); the default here, for a caller that says nothing, is 'warn'.
   */
  ffuFloorMode: FfuFloorMode;
  /**
   * w9544 (building on w9542): dead-leftover rules for strictly unreusable leftovers that never touch warm caches:
   * stale ParrelSync clones (`<slot>_clone_<N>`), stray sibling cargo targets inside an ffu slot (`target-*` with
   * CACHEDIR.TAG), and old git-ignored `cicd/builds` in a sandbox.
   * 'off': disabled (instant way back via daemon.json `deadLeftoversMode: "off"`).
   * 'warn': logs what 'on' would remove in `listed`, deletes nothing.
   * 'on': deletes verified dead leftovers.
   */
  deadLeftoversMode: 'off' | 'warn' | 'on';
  /**
   * w10356: on a low pass, a nested cargo target of an ffu slot (NESTED_TARGETS, made by ffu's own check scripts) goes whole once
   * nothing uses it and nothing wrote it for `ffuNestedSettleMinutes`, though the slot is held and a build or a test runs from the
   * rest of its target. 'off': never (the way back, daemon.json `ffuNestedTargetMode`). 'warn': listed only. 'on': removed.
   * A daemon runs 'on' unless daemon.json says otherwise (runnerFirstSettings); the default here, for a caller that says nothing, is 'warn'.
   */
  ffuNestedTargetMode: 'off' | 'warn' | 'on';
  /**
   * w10337: an ffu slot's own target/ that cargo never tagged (isSlotCargoTarget), judged by the slot rules like a tagged one.
   * 'on' (the default): removed. 'warn': what would go is listed. 'off': never looked at, as before (the way back, daemon.json
   * `ffuUntaggedTargetMode`).
   */
  ffuUntaggedTargetMode: 'off' | 'warn' | 'on';
  /** How long nothing may have written a nested target: longer than the head build a check script runs between its base build and its use. */
  ffuNestedSettleMinutes: number;
  /**
   * w10361: individual entries inside an FFU runner's `_work/_temp/` that predate the current job (with a safety margin) and
   * that no running process uses go even while Runner.Worker runs a job. 'off': disabled (daemon.json `runnerTempMode`).
   * 'warn': listed only (default for warn-first rollout). 'on': removed.
   */
  runnerTempMode: 'off' | 'warn' | 'on';
  /**
   * w10361: replaced tool copies (`<root>/tools/<tool>.old-<ts>` with the live `<tool>` beside it, and `<root>/cache/uv-old-<ts>`)
   * at least an hour old once nothing runs from them. 'off': disabled (daemon.json `oldToolsMode`).
   * 'warn': listed only (default for warn-first rollout). 'on': removed.
   */
  oldToolsMode: 'off' | 'warn' | 'on';
  /** Stale ParrelSync clones (`<slot>_clone_<N>`) untouched this many days with no running editor go (w9542/w9544). */
  parrelSyncCloneDays: number;
  /** Stray sibling cargo targets inside an ffu slot (`slot<N>/<name>` with CACHEDIR.TAG, not `target/`) untouched this many hours go (w9542/w9544). */
  strayTargetHours: number;
  /** Git-ignored `cicd/builds/*` entries inside a sandbox untouched this many days go (w9542/w9544). */
  cicdBuildDays: number;
  /** w9594: per-CARGO_HOME cap in GB (shared cache/ffu-shared/cargo gets 2x); oldest registry/cache, registry/src & git/checkouts > cargoHomeKeepDays pruned down to 75% of cap. 0: off. */
  cargoHomeCapGB: number;
  /** w9594: minimum untouched age in days before a CARGO_HOME crate/checkout entry may be pruned under cargoHomeCapGB. */
  cargoHomeKeepDays: number;
  /** w9594: newest entries kept in <root>/player-cache/ (matching player_cache.py default 8); older untouched entries go. 0: off. */
  playerCacheKeep: number;
  /** w9594: hours an excess <root>/player-cache/ entry must be untouched before removal (low pass uses lowCacheSettleMinutes). */
  playerCacheUntouchedHours: number;
  /**
   * w11176, w11366: the shared rule for cached players (playerCacheRule.ts), which `ff-leftovers` asks too. 'on' (the daemon
   * default everywhere except m5): it alone decides, in place of playerCacheKeep and playerCacheUntouchedHours. 'warn' (the
   * default for callers that say nothing and on m5 under Ben's hold): those two decide and the pass lists what the shared rule
   * would take. 'off': those two alone (daemon.json `playerCacheMode`).
   */
  playerCacheMode: 'off' | 'warn' | 'on';
  /** w11175, w11366: the small leavings (smallLeavings.ts). 'on' (the daemon default everywhere except m5): they go; 'warn' (the default for callers that say nothing and on m5 under Ben's hold): listed, nothing goes; 'off': not looked at (daemon.json `smallLeavingsMode`). */
  smallLeavingsMode: 'off' | 'warn' | 'on';
}

export const INSTALL_LEFTOVER_DEFAULTS: InstallLeftoverSettings = {
  keepBuilds: 2,
  buildUntouchedHours: 6,
  benchDays: 2,
  captureDays: 3,
  nightlyRunDays: 3,
  rehearsalDays: 2,
  sessionTempHours: 2,
  closedSessionMinutes: 30,
  scratchDays: 3,
  outputCapGB: 2,
  idleCacheHours: 24,
  lowCacheSettleMinutes: 15,
  cargoTargetCapGB: 8,
  libraryCopyCapGB: 40,
  timingBuildHours: 24,
  runnerWorkDays: 14,
  ffuSlotTargetCapGB: 16,
  ffuSlotIdleDays: 7,
  ffuSlotKeepHours: 48,
  ffuSlotReleasedKeepHours: 1,
  runnerTargetMode: 'on',
  runnerFirstMode: 'on',
  ffuFirstSweepMode: 'on',
  runnerTargetKeepHours: 48,
  runnerTargetCapGB: 24,
  runnerLowMode: 'prune',
  runnerLowKeepHours: 1,
  ffuSlotLowMode: 'trim',
  ffuFloorMode: 'warn',
  deadLeftoversMode: 'on',
  ffuNestedTargetMode: 'warn',
  ffuUntaggedTargetMode: 'on',
  ffuNestedSettleMinutes: 60,
  runnerTempMode: 'warn',
  oldToolsMode: 'warn',
  parrelSyncCloneDays: 7,
  strayTargetHours: 24,
  cicdBuildDays: 7,
  cargoHomeCapGB: 4,
  cargoHomeKeepDays: 14,
  playerCacheKeep: 8,
  playerCacheUntouchedHours: 24,
  playerCacheMode: 'warn',
  smallLeavingsMode: 'warn',
};

/**
 * The settings the daemon's low first step plans with (w6547): the defaults, with daemon.json's `runnerFirstMode` ("on", "warn"
 * or "off"; any other value is ignored) over them, so a machine switches the step back to warn or off with no code change.
 */
export function runnerFirstSettings(cfg: { id?: string; runnerFirstMode?: unknown; ffuFirstSweepMode?: unknown; runnerLowMode?: unknown; runnerTargetMode?: unknown; ffuSlotLowMode?: unknown; ffuFloorMode?: unknown; deadLeftoversMode?: unknown; ffuNestedTargetMode?: unknown; ffuUntaggedTargetMode?: unknown; runnerTempMode?: unknown; oldToolsMode?: unknown; playerCacheMode?: unknown; smallLeavingsMode?: unknown }, platform: NodeJS.Platform = process.platform): InstallLeftoverSettings {
  const m5 = typeof cfg.id === 'string' && cfg.id.trim().toLowerCase() === 'm5';
  const defaultOnExceptM5 = (v: unknown): 'off' | 'warn' | 'on' =>
    v === undefined ? (m5 ? 'warn' : 'on') : v === 'off' || v === 'warn' || v === 'on' ? v : 'warn';
  return installLeftoverSettings({
    ...(cfg.runnerFirstMode === undefined ? {} : { runnerFirstMode: cfg.runnerFirstMode }),
    ...(cfg.ffuFirstSweepMode === undefined ? {} : { ffuFirstSweepMode: cfg.ffuFirstSweepMode }),
    ...(cfg.runnerLowMode === undefined ? {} : { runnerLowMode: cfg.runnerLowMode }),
    ...(cfg.runnerTargetMode === undefined ? {} : { runnerTargetMode: cfg.runnerTargetMode }),
    ...(cfg.ffuSlotLowMode === undefined ? {} : { ffuSlotLowMode: cfg.ffuSlotLowMode }),
    // w10337: a daemon enforces the floor step unless daemon.json says otherwise; a mistyped value only warns.
    ffuFloorMode: cfg.ffuFloorMode === undefined ? 'on' : ['off', 'warn', 'on'].includes(cfg.ffuFloorMode as string) ? cfg.ffuFloorMode : 'warn',
    ...(cfg.deadLeftoversMode === undefined ? {} : { deadLeftoversMode: cfg.deadLeftoversMode }),
    // On unless daemon.json says otherwise (m5's warn pass of 2026-12-23 12:16Z listed eight, 12.7 GB, none written since); a mistyped value lists only.
    ffuNestedTargetMode: cfg.ffuNestedTargetMode === undefined ? 'on' : ['off', 'warn', 'on'].includes(cfg.ffuNestedTargetMode as string) ? cfg.ffuNestedTargetMode : 'warn',
    // On unless daemon.json says otherwise; a mistyped value lists only.
    ffuUntaggedTargetMode: cfg.ffuUntaggedTargetMode === undefined ? 'on' : ['off', 'warn', 'on'].includes(cfg.ffuUntaggedTargetMode as string) ? cfg.ffuUntaggedTargetMode : 'warn',
    // w10361: on unless daemon.json says otherwise (LothDesktop's warn passes on 2026-12-23 17:55Z and 18:01Z listed 7 stale _work/_temp entries (~3.7 GB, untouched 17–23 days) and 3 replaced uv.old-* copies (96 MB, 2–12 h old), zero false positives); a mistyped value lists only.
    runnerTempMode: cfg.runnerTempMode === undefined ? 'on' : ['off', 'warn', 'on'].includes(cfg.runnerTempMode as string) ? cfg.runnerTempMode : 'warn',
    oldToolsMode: cfg.oldToolsMode === undefined ? 'on' : ['off', 'warn', 'on'].includes(cfg.oldToolsMode as string) ? cfg.oldToolsMode : 'warn',
    // w11176, w11366: on by default everywhere except m5 (Ben's hold stays warn) after LothDesktop's verified 2026-12-25 passes; a mistyped value warns.
    playerCacheMode: defaultOnExceptM5(cfg.playerCacheMode),
    // w11175, w11366: on by default everywhere except m5 (Ben's hold stays warn) after LothDesktop's verified 2026-12-25 passes; a mistyped value warns.
    smallLeavingsMode: defaultOnExceptM5(cfg.smallLeavingsMode),
  });
}

/** The daemon's start line for runnerTempMode (w10361), so a person sees a daemon.json switch took. */
export function runnerTempModeLine(cfg: { runnerTempMode?: unknown }, platform: NodeJS.Platform = process.platform): string {
  const v = cfg.runnerTempMode;
  const mode = runnerFirstSettings(cfg, platform).runnerTempMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json runnerTempMode)' : ` (daemon.json runnerTempMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `FFU runners' old _work/_temp entries predating the current job: ${mode}${said} (w10361)`;
}

/** What `ff-leftovers` is told of playerCacheMode: 'on' only while the stale step, which runs the rule, is on itself (as workerSceneArchives). */
export const playerCacheModeSaid = (mode: InstallLeftoverSettings['playerCacheMode'], stale: 'off' | 'dry-run' | 'on'): InstallLeftoverSettings['playerCacheMode'] => (mode === 'on' && stale !== 'on' ? 'warn' : mode);

/** The daemon's start line for playerCacheMode (w11176, w11366), so a person sees a daemon.json switch took. */
export function playerCacheModeLine(cfg: { id?: string; playerCacheMode?: unknown }, platform: NodeJS.Platform = process.platform): string {
  const v = cfg.playerCacheMode;
  const mode = runnerFirstSettings(cfg, platform).playerCacheMode;
  const m5 = typeof cfg.id === 'string' && cfg.id.trim().toLowerCase() === 'm5';
  const said = v === undefined ? (m5 ? " (the default on m5: Ben's hold)" : ' (the default)') : v === mode ? ' (daemon.json playerCacheMode)' : ` (daemon.json playerCacheMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `cached players by the rule ff-leftovers shares: ${mode}${said} (w11176)`;
}

/** The daemon's start line for smallLeavingsMode (w11175, w11366), so a person sees a daemon.json switch took. */
export function smallLeavingsModeLine(cfg: { id?: string; smallLeavingsMode?: unknown }, platform: NodeJS.Platform = process.platform): string {
  const v = cfg.smallLeavingsMode;
  const mode = runnerFirstSettings(cfg, platform).smallLeavingsMode;
  const m5 = typeof cfg.id === 'string' && cfg.id.trim().toLowerCase() === 'm5';
  const said = v === undefined ? (m5 ? " (the default on m5: Ben's hold)" : ' (the default)') : v === mode ? ' (daemon.json smallLeavingsMode)' : ` (daemon.json smallLeavingsMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `small leavings of gone sandboxes, tools and runs: ${mode}${said} (w11175)`;
}

/** The daemon's start line for oldToolsMode (w10361), so a person sees a daemon.json switch took. */
export function oldToolsModeLine(cfg: { oldToolsMode?: unknown }, platform: NodeJS.Platform = process.platform): string {
  const v = cfg.oldToolsMode;
  const mode = runnerFirstSettings(cfg, platform).oldToolsMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json oldToolsMode)' : ` (daemon.json oldToolsMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `replaced tool copies (tools/*.old-*, cache/uv-old-*) once idle: ${mode}${said} (w10361)`;
}

/** The daemon's start line for ffuNestedTargetMode (w10356), so a person sees a daemon.json switch took. */
export function ffuNestedTargetModeLine(cfg: { ffuNestedTargetMode?: unknown }, platform: NodeJS.Platform = process.platform): string {
  const v = cfg.ffuNestedTargetMode;
  const mode = runnerFirstSettings(cfg, platform).ffuNestedTargetMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json ffuNestedTargetMode)' : ` (daemon.json ffuNestedTargetMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `ffu slots' unused nested targets (${NESTED_TARGETS.join(', ')}) on a low pass, busy slots included: ${mode}${said} (w10356)`;
}

/** The daemon's start line for ffuUntaggedTargetMode (w10337), so a person sees a daemon.json switch took. */
export function ffuUntaggedTargetModeLine(cfg: { ffuUntaggedTargetMode?: unknown }, platform: NodeJS.Platform = process.platform): string {
  const v = cfg.ffuUntaggedTargetMode;
  const mode = runnerFirstSettings(cfg, platform).ffuUntaggedTargetMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json ffuUntaggedTargetMode)' : ` (daemon.json ffuUntaggedTargetMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `ffu slots' own targets without cargo's tag, judged like tagged ones: ${mode}${said} (w10337)`;
}

/** The daemon's start line for deadLeftoversMode (w9544), so a person sees a daemon.json switch took. */
export function deadLeftoversModeLine(cfg: { deadLeftoversMode?: unknown }): string {
  const v = cfg.deadLeftoversMode;
  const mode = runnerFirstSettings(cfg).deadLeftoversMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json deadLeftoversMode)' : ` (daemon.json deadLeftoversMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `dead leftovers (ParrelSync clones, stray slot cargo targets, old cicd/builds): ${mode}${said} (w9544)`;
}

/** The daemon's start line for ffuFirstSweepMode (w8522), so a person sees a daemon.json switch took. */
export function ffuFirstSweepModeLine(cfg: { ffuFirstSweepMode?: unknown }): string {
  const v = cfg.ffuFirstSweepMode;
  const mode = runnerFirstSettings(cfg).ffuFirstSweepMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json ffuFirstSweepMode)' : ` (daemon.json ffuFirstSweepMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `ffu slots' stale units and over-cap trims in the first step's second part: ${mode}${said} (w8522)`;
}

/** The daemon's start line for ffuSlotLowMode (w8942), so a person sees a daemon.json switch took. */
export function ffuSlotLowModeLine(cfg: { ffuSlotLowMode?: unknown }): string {
  const v = cfg.ffuSlotLowMode;
  const mode = runnerFirstSettings(cfg).ffuSlotLowMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json ffuSlotLowMode)' : ` (daemon.json ffuSlotLowMode ${JSON.stringify(v)} is not "trim" or "whole")`;
  return `released ffu slot targets above the critical line: ${mode === 'trim' ? 'trimmed to the cap, the newest kept warm' : 'taken whole'}: ${mode}${said} (w8942)`;
}

/** The daemon's start line for ffuFloorMode (w10337), so a person sees a daemon.json switch took. */
export function ffuFloorModeLine(cfg: { ffuFloorMode?: unknown }): string {
  const v = cfg.ffuFloorMode;
  const mode = runnerFirstSettings(cfg).ffuFloorMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json ffuFloorMode)' : ` (daemon.json ffuFloorMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `the free space a new FFU worker needs, kept by the clean-up (released slot targets last): ${mode}${said} (w10337)`;
}

/** The daemon's start line for runnerTargetMode (w8741, rule ffu-runner-target of w6291), so a person sees a daemon.json switch took. */
export function runnerTargetModeLine(cfg: { runnerTargetMode?: unknown }): string {
  const v = cfg.runnerTargetMode;
  const mode = runnerFirstSettings(cfg).runnerTargetMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json runnerTargetMode)' : ` (daemon.json runnerTargetMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `idle FFU runners' cargo targets between jobs (stale units, then the runner cap): ${mode}${said} (w6291, w8741); a low pass's prune of a target without CACHEDIR.TAG goes by it too (w8825)`;
}

/** The daemon's start line for runnerFirstMode (w6547), so a person sees a daemon.json switch took. */
export function runnerFirstModeLine(cfg: { runnerFirstMode?: unknown }): string {
  const v = cfg.runnerFirstMode;
  const mode = runnerFirstSettings(cfg).runnerFirstMode;
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json runnerFirstMode)' : ` (daemon.json runnerFirstMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `runner job folders in the low first step: ${mode}${said} (w6547)`;
}

/** The settings in force: the defaults under whatever config gave (unknown or ill-typed values ignored). */
export function installLeftoverSettings(raw: unknown): InstallLeftoverSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const d = INSTALL_LEFTOVER_DEFAULTS;
  const n = (k: Exclude<keyof InstallLeftoverSettings, 'runnerTargetMode' | 'runnerFirstMode' | 'ffuFirstSweepMode' | 'runnerLowMode' | 'ffuSlotLowMode' | 'deadLeftoversMode' | 'ffuNestedTargetMode' | 'ffuUntaggedTargetMode' | 'ffuFloorMode' | 'runnerTempMode' | 'oldToolsMode' | 'playerCacheMode' | 'smallLeavingsMode'>, min: number, max: number) => (typeof r[k] === 'number' && Number.isFinite(r[k]) && (r[k] as number) >= min && (r[k] as number) <= max ? (r[k] as number) : d[k]);
  return {
    keepBuilds: n('keepBuilds', 1, 20),
    buildUntouchedHours: n('buildUntouchedHours', 1, 24 * 30),
    benchDays: n('benchDays', 1, 365),
    captureDays: n('captureDays', 1, 365),
    nightlyRunDays: n('nightlyRunDays', 1, 365),
    rehearsalDays: n('rehearsalDays', 1, 365),
    sessionTempHours: n('sessionTempHours', 1, 24 * 30),
    closedSessionMinutes: n('closedSessionMinutes', 0, 24 * 60),
    scratchDays: n('scratchDays', 1, 365),
    outputCapGB: n('outputCapGB', 0.1, 1000),
    idleCacheHours: n('idleCacheHours', 0, 24 * 30),
    lowCacheSettleMinutes: n('lowCacheSettleMinutes', 0, 24 * 60),
    cargoTargetCapGB: n('cargoTargetCapGB', 0, 10_000),
    libraryCopyCapGB: n('libraryCopyCapGB', 0, 10_000),
    timingBuildHours: n('timingBuildHours', 1, 24 * 30),
    runnerWorkDays: n('runnerWorkDays', 1, 365),
    ffuSlotTargetCapGB: n('ffuSlotTargetCapGB', 0, 10_000),
    ffuSlotIdleDays: n('ffuSlotIdleDays', 1, 365),
    ffuSlotKeepHours: n('ffuSlotKeepHours', 0, 24 * 365),
    ffuSlotReleasedKeepHours: n('ffuSlotReleasedKeepHours', 0, 24 * 365),
    runnerTargetMode: r.runnerTargetMode === 'off' || r.runnerTargetMode === 'warn' || r.runnerTargetMode === 'on' ? r.runnerTargetMode : d.runnerTargetMode,
    runnerFirstMode: r.runnerFirstMode === 'off' || r.runnerFirstMode === 'warn' || r.runnerFirstMode === 'on' ? r.runnerFirstMode : d.runnerFirstMode,
    ffuFirstSweepMode: r.ffuFirstSweepMode === 'off' || r.ffuFirstSweepMode === 'warn' || r.ffuFirstSweepMode === 'on' ? r.ffuFirstSweepMode : d.ffuFirstSweepMode,
    runnerTargetKeepHours: n('runnerTargetKeepHours', 0, 24 * 365),
    runnerTargetCapGB: n('runnerTargetCapGB', 0, 10_000),
    runnerLowMode: r.runnerLowMode === 'prune' || r.runnerLowMode === 'whole' ? r.runnerLowMode : d.runnerLowMode,
    runnerLowKeepHours: n('runnerLowKeepHours', 0, 24 * 365),
    ffuSlotLowMode: r.ffuSlotLowMode === 'trim' || r.ffuSlotLowMode === 'whole' ? r.ffuSlotLowMode : d.ffuSlotLowMode,
    ffuFloorMode: r.ffuFloorMode === 'off' || r.ffuFloorMode === 'warn' || r.ffuFloorMode === 'on' ? r.ffuFloorMode : d.ffuFloorMode,
    ffuNestedTargetMode: r.ffuNestedTargetMode === 'off' || r.ffuNestedTargetMode === 'warn' || r.ffuNestedTargetMode === 'on' ? r.ffuNestedTargetMode : d.ffuNestedTargetMode,
    ffuUntaggedTargetMode: r.ffuUntaggedTargetMode === 'off' || r.ffuUntaggedTargetMode === 'warn' || r.ffuUntaggedTargetMode === 'on' ? r.ffuUntaggedTargetMode : d.ffuUntaggedTargetMode,
    ffuNestedSettleMinutes: n('ffuNestedSettleMinutes', 15, 7 * 24 * 60),
    runnerTempMode: r.runnerTempMode === 'off' || r.runnerTempMode === 'warn' || r.runnerTempMode === 'on' ? r.runnerTempMode : d.runnerTempMode,
    oldToolsMode: r.oldToolsMode === 'off' || r.oldToolsMode === 'warn' || r.oldToolsMode === 'on' ? r.oldToolsMode : d.oldToolsMode,
    deadLeftoversMode: r.deadLeftoversMode === 'off' || r.deadLeftoversMode === 'warn' || r.deadLeftoversMode === 'on' ? r.deadLeftoversMode : d.deadLeftoversMode,
    parrelSyncCloneDays: n('parrelSyncCloneDays', 1, 365),
    strayTargetHours: n('strayTargetHours', 1, 24 * 365),
    cicdBuildDays: n('cicdBuildDays', 1, 365),
    cargoHomeCapGB: n('cargoHomeCapGB', 0, 1000),
    cargoHomeKeepDays: n('cargoHomeKeepDays', 1, 365),
    playerCacheKeep: n('playerCacheKeep', 0, 100),
    playerCacheUntouchedHours: n('playerCacheUntouchedHours', 1, 24 * 30),
    playerCacheMode: r.playerCacheMode === 'off' || r.playerCacheMode === 'warn' || r.playerCacheMode === 'on' ? r.playerCacheMode : d.playerCacheMode,
    smallLeavingsMode: r.smallLeavingsMode === 'off' || r.smallLeavingsMode === 'warn' || r.smallLeavingsMode === 'on' ? r.smallLeavingsMode : d.smallLeavingsMode,
  };
}

/** w9542/w9544: ParrelSync clone folder name (`<slot>_clone_<N>`) and marker check (`.clone` or `.parrelsyncarg`). */
export const PARRELSYNC_CLONE_NAME = /^.+_clone_\d+$/i;

export function isParrelSyncClone(dir: string): boolean {
  if (!PARRELSYNC_CLONE_NAME.test(path.basename(dir))) return false;
  try {
    if (isLink(dir)) return false;
    return fs.existsSync(path.join(dir, '.clone')) || fs.existsSync(path.join(dir, '.parrelsyncarg'));
  } catch {
    return false;
  }
}

/** Async twin of isParrelSyncClone: keeps isLink (lstat/realpath) and marker checks off the main event loop (w11879). */
export async function isParrelSyncCloneAsync(dir: string): Promise<boolean> {
  if (!PARRELSYNC_CLONE_NAME.test(path.basename(dir))) return false;
  try {
    if (await isLinkAsync(dir)) return false;
    const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);
    return (await exists(path.join(dir, '.clone'))) || (await exists(path.join(dir, '.parrelsyncarg')));
  } catch {
    return false;
  }
}

/** Reserved direct children of an ffu slot (`ffu-sandboxes/slot<N>/*`) that are never treated as a stray sibling cargo target. */
export const FFU_SLOT_RESERVED_CHILDREN = new Set(['target', 'ffu', 'cargo', 'sccache-tmp', 'holder']);

/**
 * w10361: a slot target already renamed aside for deletion by `setTargetAside` (`machine/ffuSlots.ts`, GONE_TARGET_PREFIX), or
 * (w10337) by the clean-up's own delete (`target.ffclean-<ms>`, server/renameAway.ts) when that failed half way.
 */
export const GONE_SLOT_TARGET = /^target\.gone-\d+$|^target(?:\.ffclean-\d+)+$/i;

/** w10337: when a GONE_SLOT_TARGET was renamed, from its name: the rename leaves the old write times, so they do not show it. */
const goneSlotTargetAt = (dir: string): number => Number(/-(\d+)$/.exec(path.basename(dir))?.[1] ?? 0);

/** w10337: renamed within the settle time, so its delete may still run or give it its name back. A stamp just ahead of `now` counts: a pass's `now` is its start. */
export const goneSlotTargetFresh = (dir: string, now: number, settleMs: number): boolean => Math.abs(now - goneSlotTargetAt(dir)) < settleMs;

/** w10361: true when `dir` is a non-link GONE_SLOT_TARGET folder inside an ffu slot (with or without CACHEDIR.TAG). */
export function isGoneSlotTarget(dir: string): boolean {
  if (!GONE_SLOT_TARGET.test(path.basename(dir))) return false;
  try {
    if (isLink(dir)) return false;
    return fs.lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Async twin of isGoneSlotTarget: keeps isLink (lstat/realpath) and lstat off the main event loop (w11879). */
export async function isGoneSlotTargetAsync(dir: string): Promise<boolean> {
  if (!GONE_SLOT_TARGET.test(path.basename(dir))) return false;
  try {
    if (await isLinkAsync(dir)) return false;
    return (await fs.promises.lstat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/** w9542/w9544: a sibling cargo target inside an ffu slot (`slot<N>/<name>`, e.g. `target-mine`), verified by CACHEDIR.TAG. */
export function isStraySlotCargoTarget(dir: string): boolean {
  const name = path.basename(dir).toLowerCase();
  if (FFU_SLOT_RESERVED_CHILDREN.has(name) || GONE_SLOT_TARGET.test(name)) return false;
  try {
    if (isLink(dir)) return false;
  } catch {
    return false;
  }
  return isCargoTarget(dir);
}

/** Async twin of isStraySlotCargoTarget: keeps isLink (lstat/realpath) and CACHEDIR.TAG read off the main event loop (w11879). */
export async function isStraySlotCargoTargetAsync(dir: string): Promise<boolean> {
  const name = path.basename(dir).toLowerCase();
  if (FFU_SLOT_RESERVED_CHILDREN.has(name) || GONE_SLOT_TARGET.test(name)) return false;
  try {
    if (await isLinkAsync(dir)) return false;
  } catch {
    return false;
  }
  return isCargoTargetAsync(dir);
}

/** w10361: replaced tool copies in `<root>/tools/` (agentGit, agentNode, agentPython, agentRust, agentSccache, agentUvGh). */
export const OLD_TOOL_COPY = /^(git|node|python|rust|sccache|uv|gh|agy|shellcheck|gitleaks)\.old-(\d+)$/i;
/** w10361: replaced uv cache copy in `<root>/cache/` (machine/sharedCaches.ts UV_OLD_NAME). */
export const OLD_CACHE_COPY = /^uv-old-(\d+)$/i;
/** w10361: minimum age (by timestamp in the folder name) before a replaced tool copy may be removed (matches LEFTOVER_MS in agent*.ts). */
export const OLD_TOOL_MIN_AGE_MS = 60 * 60_000;
/** w10361: safety margin before the current CI job's start time when pruning old `_work/_temp/*` entries on a busy runner. */
export const RUNNER_TEMP_JOB_MARGIN_MS = 15 * 60_000;
/** w10361: minimum untouched age for `_work/_temp/*` entries on a normal pass (low pass uses lowCacheSettleMinutes). */
export const RUNNER_TEMP_IDLE_AGE_MS = 60 * 60_000;
/** Runner internal `_work/_temp` folders skipped while a job is running. */
export const RUNNER_TEMP_INTERNAL = /^_(github|runner)_/i;

/**
 * The limits when a sandbox is released (w913): its last worker is gone and its editor is down, so what that worker built is
 * not wanted again: the newest build per cache stays (the next worker's first run), the rest, benchmark builds and capture
 * output go once nothing changed in them for 15 minutes (a detached build still writing keeps its folder).
 */
export const RELEASE_SETTINGS: InstallLeftoverSettings = { ...INSTALL_LEFTOVER_DEFAULTS, keepBuilds: 1, buildUntouchedHours: 0.25, benchDays: 0.25 / 24, captureDays: 0.25 / 24 };

/** A process as the plan needs it. */
export interface ProcLite {
  pid: number;
  ppid: number;
  cmd: string;
}

/**
 * Why the timed runner's folders (`<install>/timing/cache` and `builds`) must stay now, or undefined when they may go (w3502):
 * a timed run in flight (`inFlight`, the daemon's TimedRunner.busy()), or a bench ticket with reason timing held or waiting in
 * this install's queue (`<install>/daemon/bench.queue/t*`, w5545, its helper alive): every timing measurement takes one, the timed
 * runner's own (timedRunner.ts takeTicket) and bench_queue.py's `timed` alike.
 */
export function timingHeld(root: string, inFlight?: string, alive: (pid: number) => boolean = pidAlive, boot = bootFor(alive)): string | undefined {
  if (inFlight) return inFlight;
  const dir = benchQueueDir(benchLockDir(root));
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => /^t\d{8}$/.test(n)).sort();
  } catch {
    return undefined;
  }
  for (const n of names) {
    let info: Record<string, unknown> | undefined;
    try {
      info = JSON.parse(fs.readFileSync(path.join(dir, n, 'info.json'), 'utf8'));
    } catch {
      continue; // as queueTickets: a ticket with no readable info.json is not a live one
    }
    if (!info || (info.reason !== 'timing' && info.timed_run !== true)) continue;
    if (Number.isInteger(info.pid) && !alive(info.pid as number)) continue;
    if (Number.isInteger(info.pid) && lockDeadSinceBoot(Date.parse(String(info.created ?? '')), info.pid as number, boot, oursFor(alive))) continue; // w7132
    return `bench ticket ${n} (reason timing${info.what ? `: ${String(info.what).slice(0, 80)}` : ''}) is held or waiting`;
  }
  return undefined;
}

/**
 * How an idle FFU runner's job folder goes when a worker cannot delete it (w5929): on Windows the runners' Medium integrity
 * label refuses a fenced worker (w5499), and the daemon's own hourly pass takes it only after runnerWorkDays, so on a disk that
 * is not low a clean-up worker was told "the daemon removes it" with no way to make that happen (w5911, LothDesktop's 15.1 GB
 * _work\ffu). machine_cleanup (the dispatcher's tool, and a disk clean-up worker's on its own machine: Agents.workerCleanup)
 * runs an 'asked' pass, which counts as low (server/cleanup.ts run), so ffu-runner-work takes the folder after the settle
 * time, with its job check and its rename-aside unchanged.
 */
export function runnerWorkRoute(s: Pick<InstallLeftoverSettings, 'runnerWorkDays' | 'lowCacheSettleMinutes'> = INSTALL_LEFTOVER_DEFAULTS): string {
  return `the daemon's rule ffu-runner-work takes it while no job runs: by itself only after ${s.runnerWorkDays} days untouched, or ${s.lowCacheSettleMinutes} min when the disk is critically low (below the pool's disk_critical_gb); a low or machine_cleanup pass above that line prunes the stale units of its cargo target and keeps the job folder warm (w8507). On a disk clean-up request of this machine run mcp__machine__machine_cleanup yourself; on any other request it stays until then: name it in your report for the dispatcher's machine_cleanup on this machine`;
}

/**
 * Why an Actions runner's `_work` must stay now, or undefined when the runner holds no job (w3502): unknown processes, a
 * Runner.Worker of this runner, any process run from its _work folder, or a listener whose _diag log says it was just handed a
 * job (machine/benchRunners.ts holdsJob, the check that pauses LothDesktop's FFU runners safely). A runner whose listener is
 * not running takes no job.
 */
export function runnerJobWhy(runner: string, procs: ProcLite[] | undefined, now: number, readLog: (runner: string) => string | undefined = readListenerLog): string | undefined {
  if (!procs) return 'the process list could not be read, so a running job cannot be ruled out';
  const mine = (r: string) => norm(r) === norm(runner);
  const census = runnerCensus(procs);
  const worker = census.workers.find((w) => mine(w.root));
  if (worker) return `its Runner.Worker (pid ${worker.pid}) runs a job`;
  const work = `${norm(runner)}/_work/`;
  const user = procs.find((p) => p.cmd.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase().includes(work));
  if (user) return `process ${user.pid} runs from its _work folder`;
  const listener = census.listeners.find((l) => mine(l.root));
  if (listener) {
    const why = holdsJob(listenerLog(readLog(runner)), now);
    if (why) return `its listener (pid ${listener.pid}): ${why}`;
  }
  return undefined;
}

/**
 * w10361: the newest write time an entry inside `<runner>/_work/_temp/` may have to be pruned safely. When the runner is
 * busy, entries must predate the current job's start time (from the listener _diag log) minus RUNNER_TEMP_JOB_MARGIN_MS; if
 * the job start time cannot be read while busy, `skip` is returned so nothing in `_temp` is touched.
 */
export function runnerTempCutoff(
  runner: string,
  procs: ProcLite[] | undefined,
  now: number,
  minAgeMs: number,
  readLog: (runner: string) => string | undefined = readListenerLog,
): { cutoff: number; busy: boolean; jobStart?: number } | { skip: string } {
  if (!procs) return { skip: 'the process list could not be read, so a running job cannot be ruled out' };
  const busy = runnerJobWhy(runner, procs, now, readLog);
  if (!busy) return { cutoff: now - minAgeMs, busy: false };
  const log = listenerLog(readLog(runner));
  if (log.state !== 'job' || log.at === undefined) {
    return { skip: `${busy}, and the current job start time could not be read from the runner listener log` };
  }
  return { cutoff: Math.min(log.at - RUNNER_TEMP_JOB_MARGIN_MS, now - minAgeMs), busy: true, jobStart: log.at };
}

/**
 * w10361: newest write or metadata change of a `_work/_temp/*` entry. Includes top-level `ctimeMs` (when not in the future
 * relative to `now`) so an archive extracted during the current job with preserved old mtimes is never pruned.
 * Pass `includeCtime = false` after `renameAway` (when `it.movedTo` is set): the rename itself updates `ctimeMs` to `now`
 * on both Windows and POSIX, whereas `mtimeMs` (`newestTopWrite`) still reflects writes inside the entry.
 */
async function runnerTempActivity(p: string, now: number, includeCtime = true): Promise<number> {
  const newest = await newestTopWrite(p);
  if (!newest) return 0;
  if (!includeCtime) return newest;
  const st = await fs.promises.lstat(p).catch(() => undefined);
  const ctime = st && st.ctimeMs <= now + 60_000 ? st.ctimeMs : 0;
  return Math.max(newest, ctime);
}

/**
 * The re-check for runCleanup (w5502): for an ffu-runner-work item (and since w6291 an ffu-runner-target one, a sweep of its
 * cargo target or the whole target), runnerJobWhy again with a fresh process list right before the rename, since a job may have
 * been handed out after the plan. For ffu-runner-temp (w10361), re-checks that the entry still predates the current job and
 * that nothing uses it. Any other item passes. An unreadable list keeps the item.
 */
export function runnerBusyNow(
  procs: () => Promise<ProcLite[] | undefined>,
  now: () => number = Date.now,
  readLog?: (runner: string) => string | undefined,
  places: () => Promise<ProcPlace[] | undefined> = () => procPlaces(),
  settleMs = INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes * 60_000,
): (it: { rule: string; path?: string; movedTo?: string; runner?: string }) => Promise<string | undefined> {
  return async (it) => {
    if (it.rule === 'ffu-runner-temp' && it.runner && it.path) {
      const t = now();
      if (RUNNER_TEMP_INTERNAL.test(path.basename(it.path))) return 'since the plan: runner internal _temp folder is never pruned by ffu-runner-temp';
      const pList = await procs().catch(() => undefined);
      const cut = runnerTempCutoff(it.runner, pList, t, settleMs, readLog);
      if ('skip' in cut) return `since the plan: ${cut.skip}`;
      const where = await places().catch(() => undefined);
      const runs = (await runsFromDir(it.path, it.path, pList, where)) ?? (it.movedTo ? await runsFromDir(it.movedTo, it.movedTo, pList, where) : undefined);
      if (runs) return `since the plan: ${runs}`;
      const newest = await runnerTempActivity(it.movedTo ?? it.path, t, !it.movedTo);
      if (!newest) return 'since the plan: its last write could not be read';
      if (newest > cut.cutoff) return `since the plan: written ${agoText(t - newest)} ago, no longer predating the current job or settle time`;
      return undefined;
    }
    if ((it.rule !== 'ffu-runner-work' && it.rule !== 'ffu-runner-target') || !it.runner) return undefined;
    const why = runnerJobWhy(it.runner, await procs(), now(), readLog);
    return why ? `a job may have started on the FFU runner since the plan: ${why}` : undefined;
  };
}

/** The first reason any of the re-checks gives to keep an item now (runCleanup's busyNow). */
export function anyBusyNow(...checks: ((it: CleanupItem) => Promise<string | undefined>)[]): (it: CleanupItem) => Promise<string | undefined> {
  return async (it) => {
    for (const c of checks) {
      const why = await c(it);
      if (why) return why;
    }
    return undefined;
  };
}

/**
 * An ffu slot's holder, take time and last use, as slots.json says them: what ffuSlotBusyNow compares (w6044). usedAt moves on
 * every take, a same session's re-take included (machine/ffuSlots.ts takeSlot keeps takenAt then; review of #1358).
 */
export const ffuSlotMark = (s: { holder?: string; takenAt?: string; usedAt?: string } | undefined) => `${s?.holder ?? ''}@${s?.takenAt ?? ''}@${s?.usedAt ?? ''}`;

/** Whether an ffu slot's holder runs or can resume, by the guard's in-use and resumable session folders (ffa-<holder>); one this portal does not know counts as up (w11545). */
export const ffuHolderUp = (holder: string | undefined, guard: CleanupGuard) =>
  !!holder && (guard.waitersUnknown || (guard.workerTemps && !guard.workerTemps.known(holder)) || [...guard.inUse, ...(guard.resumable ?? [])].some((k) => !!k && path.basename(k).toLowerCase() === `ffa-${holder}`.toLowerCase()));

/**
 * Whose build output a slot's target is, for the floor step (w10337): its holder, else the worker a sweep freed it from. A worker
 * whose slot was given back (by its `ffu-slot release`, which refuses while the checkout holds work, or by the daemon for a take cut
 * off or a start refused) owns nothing there: the next taker builds over it. So its open request does not keep the target. m3, 2026-12-23: two released slots kept 21 GB that way at 13 GB free.
 */
const floorOwner = (slot: { holder?: string; freedFrom?: string } | undefined) => slot?.holder ?? slot?.freedFrom;

/** The floor step's slot state (w10337): one that cannot be read names no slot, and a slot it does not name is kept. */
async function slotsOrNoneAsync(root: string): Promise<ReturnType<typeof readSlotState>> {
  try {
    return await readSlotStateStrictAsync(root);
  } catch {
    return { slots: [] };
  }
}

/** How long nothing may have written a target before the floor step takes it (w10337): the plan's settle time, asked again at the delete. */
const FLOOR_SETTLE_MS = 15 * 60_000;
/** The same for a slot its worker gave back (floorSettleMs). */
const FLOOR_GIVEN_BACK_SETTLE_MS = 5 * 60_000;

/**
 * The floor step's settle time for a slot (w10337). The 15 min stand in for not knowing whether a worker is between two builds. A
 * slot given back (no holder, nobody it was freed from, its use time set by the release) has no such worker, so 5 min are enough:
 * m3 sat at 15 GB free on 2026-12-23 while two released slots held 20 GB "written 3 min ago" and "5 min ago" at one pass after the
 * other. Windows keeps the 15: it does not say which folder a program works in, so a test run left behind could go unseen.
 */
export const floorSettleMs = (slot: { holder?: string; freedFrom?: string; usedAt?: string } | undefined, platform: string = process.platform) =>
  slot?.usedAt && !slot.holder && !slot.freedFrom && platform !== 'win32' ? FLOOR_GIVEN_BACK_SETTLE_MS : FLOOR_SETTLE_MS;

/** When a slot's target was last in use for the floor step: its last write, or the release when that came later. */
const floorLastUse = (newest: number, slot: { usedAt?: string } | undefined) => Math.max(newest, Date.parse(slot?.usedAt ?? '') || 0);

/**
 * The re-check for runCleanup (w6044): for an ffu slot target planned in a pass's first step, right before the rename, slots.json
 * again (a worker that took the slot since the plan keeps it: its holder or take time moved) and a fresh process list (a cargo
 * build or a program in it keeps it). Any other item passes. An unreadable slot state or process list keeps the item.
 */
export function ffuSlotBusyNow(
  root: string | undefined,
  procs: () => Promise<ProcLite[] | undefined>,
  guard?: () => CleanupGuard,
  now: () => number = Date.now,
  places: () => Promise<ProcPlace[] | undefined> = () => procPlaces(),
  freshProcs: () => Promise<ProcLite[] | undefined> = procs,
): (it: CleanupItem) => Promise<string | undefined> {
  return async (it) => {
    // w10356: a nested target is judged by itself (its slot is usually busy), with the same checks as the plan's, on a
    // process list read now (`procs` may be some seconds old) and read last: a script that just started is found by its name in it.
    if (it.rule === 'ffu-slot-nested-target') {
      const newest = await newestTopWrite(it.movedTo ?? it.path);
      const where = await places().catch(() => undefined);
      const procsNow = await freshProcs().catch(() => undefined);
      // After the rename (movedTo) a program that runs from it shows the new name, and one that was given its path the old one.
      const moved = it.movedTo ? await runsFromDir(it.movedTo, it.movedTo, procsNow, where) : undefined;
      const why = moved ?? (await nestedTargetBusy(it.path, procsNow, where, INSTALL_LEFTOVER_DEFAULTS.ffuNestedSettleMinutes * 60_000, now(), newest));
      return why ? `since the plan: ${why}` : undefined;
    }
    // w6240: every ffu slot target item (a sweep, a trim, a whole target, a stray ffu/target) is checked again right before its
    // removal for a program running from the slot, which may have started since the plan.
    if ((it.rule === 'ffu-slot-target' || it.rule === 'ffu-slot-stray-target') && root) {
      const base = path.join(root, FFU_SLOTS_DIR);
      const id = within(it.path, base) ? path.relative(base, it.path).split(/[\\/]/)[0] : '';
      if (/^slot\d+$/.test(id)) {
        const slot = path.join(base, id);
        const stray = path.join(slot, 'ffu', 'target');
        const [t, cwdRoot] = it.rule === 'ffu-slot-stray-target' ? [it.path, it.path] : within(it.path, stray) ? [stray, stray] : [path.join(slot, 'target'), slot];
        // w10337: the floor step's items by a list read now, and after their rename (movedTo) under the new name too: a program
        // that runs from the folder shows that one, one that was given its path the old one. A sweep's members are asked about
        // again while they go (removeMembers): a build of the last seconds is only in a list read now.
        const where = await places().catch(() => undefined);
        const pList = await (it.ffuSlot?.strict || it.movedTo || it.members ? freshProcs() : procs()).catch(() => undefined);
        const why = (await runsFromDir(t, cwdRoot, pList, where)) ?? (it.movedTo ? await runsFromDir(it.movedTo, it.movedTo, pList, where) : undefined);
        if (why) return `since the plan: ${why}`;
        if (it.rule === 'ffu-slot-stray-target') {
          const runners = await cargoTargetRunners(it.path, pList);
          if (runners.length || (await cargoTargetBusy(it.path, slot, pList, Infinity, now(), runners))) return 'since the plan: a cargo build is running in the stray target';
        }
      }
    }
    // w10361: target.gone-* is judged by processes using that folder itself, never by processes using the live slot/target.
    if (it.rule === 'ffu-slot-gone-target') {
      const where = await places().catch(() => undefined);
      const pList = await freshProcs().catch(() => undefined);
      const why = (await runsFromDir(it.path, it.path, pList, where)) ?? (it.movedTo ? await runsFromDir(it.movedTo, it.movedTo, pList, where) : undefined);
      if (why) return `since the plan: ${why}`;
      const settleMs = INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes * 60_000;
      if (goneSlotTargetFresh(it.path, now(), settleMs)) return 'renamed for its delete within the settle time';
      const newest = await newestTopWrite(it.movedTo ?? it.path);
      if (newest > now() - settleMs) return `since the plan: written ${agoText(now() - newest)} ago, within the settle time`;
      return undefined;
    }
    // w10361: replaced tool copy (tools/*.old-*, cache/uv-old-*) checked again right before removal.
    if (it.rule === 'old-tool-copy') {
      const where = await places().catch(() => undefined);
      const pList = await freshProcs().catch(() => undefined);
      const why = (await runsFromDir(it.path, it.path, pList, where)) ?? (it.movedTo ? await runsFromDir(it.movedTo, it.movedTo, pList, where) : undefined);
      if (why) return `since the plan: ${why}`;
      return undefined;
    }
    if (it.rule === 'parrelsync-clone') {
      const cloneRoot = path.basename(it.path).toLowerCase() === 'library' ? path.dirname(it.path) : it.path;
      const lock = path.join(cloneRoot, 'Temp', 'UnityLockfile');
      const lockSt = fs.statSync(lock, { throwIfNoEntry: false });
      if (lockSt && lockSt.mtimeMs > now() - 24 * HOUR) return 'since the plan: UnityLockfile is present and recent';
      const why = await runsFromDir(cloneRoot, cloneRoot, await procs().catch(() => undefined), await places().catch(() => undefined));
      if (why) return `since the plan: ${why}`;
    }
    if (it.rule === 'sandbox-cicd-builds') {
      const why = await runsFromDir(it.path, it.path, await procs().catch(() => undefined), await places().catch(() => undefined));
      if (why) return `since the plan: ${why}`;
    }
    if (!it.ffuSlot) return undefined;
    if (!root) return 'no install root to read the slot state again';
    let slot: { holder?: string; freedFrom?: string; takenAt?: string; usedAt?: string } | undefined;
    try {
      // w10337: an unreadable state never reads as "nobody holds a slot"; only one that was never written does.
      const none = !it.ffuSlot.strict && !fs.existsSync(path.join(root, FFU_SLOTS_DIR, 'slots.json'));
      slot = (none ? readSlotState : readSlotStateStrict)(root).slots.find((x) => x.id === it.ffuSlot!.id);
    } catch (e) {
      return `the slot state could not be read again (${(e as Error).message})`;
    }
    if (it.ffuSlot.strict) {
      if (!slot) return `the slot state has no ${it.ffuSlot.id}`;
      const link = await linkOnPath(root, it.movedTo ?? it.path, false);
      if (link) return link;
      const newest = floorLastUse(await newestTopWrite(it.movedTo ?? it.path), slot);
      if (newest > now() - floorSettleMs(slot)) return `written or released ${agoText(now() - newest)} ago, within the settle time`;
    }
    const mark = ffuSlotMark(slot);
    if (mark !== it.ffuSlot.mark) return `ffu ${it.ffuSlot.id} was taken since the plan (holder@takenAt@usedAt ${it.ffuSlot.mark} → ${mark})`;
    // A holder that was down at the plan and runs or can resume now (a fresh guard, not the pass's).
    const holder = it.ffuSlot.strict ? floorOwner(slot) : slot?.holder;
    if (it.ffuSlot.strict && !guard) return 'no sessions to judge its worker by';
    if (guard && (holder || it.ffuSlot.strict)) {
      let g: CleanupGuard;
      try {
        g = guard();
      } catch (e) {
        return `the sessions could not be read again (${(e as Error).message})`;
      }
      if (it.ffuSlot.strict && g.waitersUnknown) return 'the portal has not said yet which workers a request waits for';
      if (ffuHolderUp(holder, g)) return `ffu ${it.ffuSlot.id}'s holder ${holder} runs or can resume again`;
    }
    const list = await (it.ffuSlot.strict ? freshProcs() : procs());
    if (!list || (it.ffuSlot.strict && !list.length)) return 'the process list could not be read again';
    const runners = await cargoTargetRunners(it.path, list);
    if (runners.length) return `a program runs from it since the plan (pid ${runners[0].pid})`;
    const busy = await cargoTargetBusy(it.path, path.join(path.dirname(it.path), 'ffu'), list, Infinity, now(), runners);
    return busy ? `a build started in it since the plan: ${busy}` : undefined;
  };
}

/** An Actions runner's tool cache and action downloads: kept, as the actions-work rule keeps them (server/cleanup.ts). */
export const RUNNER_KEPT = /^_(tool|actions)$/i;

/** A process still writing into a stopped session's folder. */
export interface Stray {
  pid: number;
  cmd: string;
  /** The session folder it belongs to. */
  dir: string;
  /** Why it is named: the oversize output file it holds. */
  why: string;
}

export interface InstallPlan extends StalePlan {
  strays: Stray[];
  /** w10985: every folder of a closed worker the plan keeps, with why, for the daemon's log; absent when it looked at none. */
  closedKept?: { path: string; why: string }[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;
/** Names that are never looked into, under any place. */
export const NEVER_SEGMENT = /^(library|assets|projectsettings|packages|usersettings|inbox|\.git|\.claude|node_modules)$/i;
/**
 * Fixture repos of tests (ffbox-test-*; ff-factory's e2e/server.ts ffsb-e2e-<port>/base; agentTools.test.ts agent-tools-*;
 * cleanupFolders.test.ts ffw-w1379-*; the game repo's scripts/tests mkdtemp repos, which Windows leaves half deleted since
 * rmtree(ignore_errors=True) skips git's read-only objects): scratch though they hold commits by design. Any folder on the
 * way to the repo may carry the name (w9785).
 */
const FIXTURE_REPO = /^(ffbox-test-|ffsb-e2e-|build-player-restore-|w\d+-lostlines-|w\d+-lines-|agent-tools-|ffw-w1379-)/i;
/** Whether `repo` is such a test's: a folder below `base` has the name, and no commit git can show is by anyone else (w10991). */
const isFixture = async (repo: string, base: string): Promise<boolean> =>
  norm(repo).slice(norm(base).length).split('/').some((seg) => FIXTURE_REPO.test(seg)) && !(await hasRealCommits(repo));
/** How deep a stopped session's folder is taken apart when it cannot go whole. */
const SPLIT_DEPTH = 3;
/**
 * How deep a session's folder is searched for player builds: six levels, since a Mac player of an urgent release sits at
 * `urgent-<v>/workers/osx-main/release/player/finalfactory.app` (w1813: at five, LothDesktop's ffa-409f9363 lost its
 * Windows and Linux players to the clean-up and kept both Mac ones, which nothing saw).
 */
const BUILD_DEPTH = 6;
/** How deep an idle session's folder is searched for rebuildable caches (w1719): as deep as for player builds. */
const CACHE_DEPTH = BUILD_DEPTH;
/** A Unity project's folders the editor rebuilds on open (beside its ProjectSettings/ProjectVersion.txt); Logs since w1813. */
const UNITY_CACHE = /^(library|temp|obj|logs)$/i;
/**
 * The folders of a Unity project's Library that a build or a compile rebuilds by itself (w1813): what goes from a stopped
 * session's project while disk is low, before its folder is idle long enough for the whole Library (Artifacts, the costly
 * import, stays until then).
 */
const LIBRARY_BUILD_CACHES = /^(bee|buildcache|burstcache|shadercache|playerdatacache|il2cpp_cache)$/i;
/** How many entries a session's folder is walked for its last write (w1813): 12 game clones (~630,000 entries) fit. */
const ACTIVITY_BUDGET = 1_000_000;
/** The first bytes of a Unity Profiler capture (`.raw`, -profiler-log-file); all 155 on biscuit on 2026-10-22 had them. */
const PROFILER_MAGIC = 'PD3U';
const IMAGE = /\.(png|jpe?g|bmp|webp|tga)$/i;
const VIDEO = /\.(mp4|mkv|webm|mov|avi)$/i;

/** A player build: a folder holding UnityPlayer.dll or .so, or an .app holding UnityPlayer.dylib. */
function isPlayerBuild(p: string, name: string): boolean {
  return fs.existsSync(path.join(p, 'UnityPlayer.dll')) || fs.existsSync(path.join(p, 'UnityPlayer.so')) || (/\.app$/i.test(name) && fs.existsSync(path.join(p, 'Contents', 'Frameworks', 'UnityPlayer.dylib')));
}

/**
 * A Rust build folder (w3330): cargo writes this CACHEDIR.TAG at the top of every target directory it builds into, whatever
 * its name (an FFU worker's `$TMPDIR/ffu-target`, a clone's `target`). One FFU worker's held 15.4 GB on LothDesktop
 * (measured, 2026-11-07: debug/deps 10.4 GB, 6.5 GB of it .pdb debug info; debug/incremental 3.9 GB); a cold build
 * of what it holds takes minutes (ffu-build-test: ffu-client release 1 min 40 s, ffu-headless 31 s, measured).
 */
const CARGO_TAG = 'Signature: 8a477f597d28d172789f06886806bc55';
export function isCargoTarget(p: string): boolean {
  try {
    const tag = fs.readFileSync(path.join(p, 'CACHEDIR.TAG'), 'utf8');
    return tag.startsWith(CARGO_TAG) && /created by cargo/i.test(tag);
  } catch {
    return false;
  }
}

/** Async twin of isCargoTarget: keeps CACHEDIR.TAG read off the main event loop (w11879). */
export async function isCargoTargetAsync(p: string): Promise<boolean> {
  try {
    const tag = await fs.promises.readFile(path.join(p, 'CACHEDIR.TAG'), 'utf8');
    return tag.startsWith(CARGO_TAG) && /created by cargo/i.test(tag);
  } catch {
    return false;
  }
}

/**
 * An FFU CI runner's cargo target (w8741): cargo's CACHEDIR.TAG, or else cargo's own `.rustc_info.json` file at its top.
 * Cargo writes the tag only when it makes target/ itself, and ffu's keep_target.sh runs `mkdir -p target` after a `cargo clean`
 * to leave its mark, so a runner's target loses the tag for good after its first clean (the 2026-11-28 warn listed nothing on
 * LothDesktop for that reason). Used only for `_work/<entry>/target` and `_work/<entry>/<child>/target` of a runner. In a low
 * pass a target known only by this mark goes by runnerTargetMode (w8825), a tagged one as before.
 */
export function isRunnerCargoTarget(p: string): boolean {
  if (isCargoTarget(p)) return true;
  try {
    return fs.lstatSync(path.join(p, '.rustc_info.json')).isFile() && fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * An ffu slot's own `target/` (w10337): cargo's tag, or else what cargo leaves at the top of a folder it did not make itself. ffu's
 * check_snapshot_compat.sh builds into `target/compat-base` first; in a slot whose target had been removed that made `target/` a
 * plain parent folder, which no later build tags. m3's slot1 kept 18 GB that way on 2026-12-25, skipped without a word by every
 * pass while takes were refused for disk. The signs: `.rustc_info.json`, a profile folder with cargo's own lock, or a tagged
 * target right inside. Only for `ffu-sandboxes/slot<N>/target`, the folder FF Factory points CARGO_TARGET_DIR at.
 */
export function isSlotCargoTarget(p: string): boolean {
  if (isRunnerCargoTarget(p)) return true;
  try {
    if (!fs.lstatSync(p).isDirectory()) return false;
    return fs.readdirSync(p, { withFileTypes: true }).some((e) => {
      if (!e.isDirectory()) return false;
      const lock = fs.lstatSync(path.join(p, e.name, '.cargo-lock'), { throwIfNoEntry: false });
      return !!lock?.isFile() || isCargoTarget(path.join(p, e.name));
    });
  } catch {
    return false;
  }
}

/** A process that builds into, or runs from, a cargo target: cargo, the compiler and linkers, a build script (w3396). */
const CARGO_PROC = /(^|[\\/\s"'])(cargo|rustc|rustdoc|clippy-driver|rust-lld|lld-link|link|ld|cc|build-script-[\w-]+)(\.exe)?(["'\s]|$)/i;

/**
 * Why a live or blocked worker's cargo target `target` must stay on a low pass, or undefined once cargo is done with it
 * (w3396): a process names the target (rustc's --out-dir, a test binary running from it), a cargo-like process runs in the
 * worker's process tree (a shell naming its folder `session`, and what it started: cargo's own command line names neither),
 * or something in the target was written after `since` (a build adds files to deps/, .fingerprint/ and incremental/, which
 * moves those folders' times: the top three levels are read, not the tens of thousands of artifacts). No process list: kept.
 */
export async function cargoTargetBusy(target: string, session: string, procs: (ProcLite & { expanded?: string })[] | undefined, since: number, now = Date.now(), runners: ProcLite[] = []): Promise<string | undefined> {
  if (!procs) return 'the process list could not be read, so a build in it cannot be ruled out';
  const ran = new Set(runners.map((r) => r.pid));
  // A runner's ancestors (the `cargo test` that started it, the shell that ran that) are past their build: cargo builds
  // every test binary before it runs the first.
  const above = new Set<number>();
  for (const r of runners) for (let p = procs.find((x) => x.pid === r.ppid); p && !above.has(p.pid); p = procs.find((x) => x.pid === p!.ppid)) above.add(p.pid);
  const [realTarget, realSession] = await Promise.all([realAsync(target), realAsync(session)]);
  const expanded = await Promise.all(procs.map((p) => (p.expanded !== undefined ? Promise.resolve(p.expanded) : expandShortNamesAsync(p.cmd))));
  let user: ProcLite | undefined;
  for (let i = 0; i < procs.length; i++) {
    const p = procs[i]!;
    if (!ran.has(p.pid) && mentionsKnown(expanded[i]!, target, realTarget)) {
      user = p;
      break;
    }
  }
  if (user) return `a running process uses it (pid ${user.pid}: ${user.cmd.slice(0, 160)})`;
  const tree = new Map<number, ProcLite>();
  for (let i = 0; i < procs.length; i++) {
    const p = procs[i]!;
    if (mentionsKnown(expanded[i]!, session, realSession)) for (const d of [p, ...descendants(procs, p.pid)]) tree.set(d.pid, d);
  }
  const builder = [...tree.values()].find((p) => !ran.has(p.pid) && !above.has(p.pid) && CARGO_PROC.test(p.cmd));
  if (builder) return `its worker runs a build (pid ${builder.pid}: ${builder.cmd.slice(0, 160)})`;
  const stack: { p: string; depth: number }[] = [{ p: target, depth: 0 }];
  while (stack.length) {
    const { p, depth } = stack.pop()!;
    const st = await fs.promises.lstat(p).catch(() => undefined);
    if (!st) continue;
    if (st.mtimeMs > since) return `written ${agoText(now - st.mtimeMs)} ago (${p}), within the settle time while disk is low`;
    if (!st.isDirectory() || depth >= 3) continue;
    for (const e of await children(p)) if (e.isDirectory() || depth < 2) stack.push({ p: path.join(p, e.name), depth: depth + 1 });
  }
  return undefined;
}

/**
 * The processes that run a program built in `target` without building in it (w4258): a test binary or a tool started from
 * its deps/ or a profile folder. A long test run kept LothDesktop's ffu slot targets whole for hours (29.8 and 29.3 GB,
 * 2026-11-15) though cargo was done with them; the stale-unit sweep runs beside them, sparing the units they run.
 */
export async function cargoTargetRunners(target: string, procs: (ProcLite & { expanded?: string })[] | undefined): Promise<ProcLite[]> {
  if (!procs?.length) return [];
  const realTarget = await realAsync(target);
  const lines = await expandedLines(procs);
  return procs.filter((p, i) => mentionsKnown(lines[i]!, target, realTarget) && !CARGO_PROC.test(p.cmd) && !/(^|[\\/\s"'])(cargo|rustc)[\w-]*(\.exe)?(["'\s]|$)/i.test(p.cmd));
}

/** Each process's command line in long names, worked out off the event loop unless the caller has it already (w10397). */
const expandedLines = (procs: (ProcLite & { expanded?: string })[]): Promise<string[]> =>
  Promise.all(procs.map((p) => (p.expanded !== undefined ? p.expanded : expandShortNamesAsync(p.cmd))));

/**
 * Why a cargo target must stay whole now because something runs from it, or undefined (w6240). Checked for an ffu slot's
 * target (`cwdRoot` the slot, its checkout included) and a stray `ffu/target` (`cwdRoot` the stray itself), on the plan and
 * again right before the removal (ffuSlotBusyNow): a command line naming the target or `cwdRoot`, an executable inside the
 * target, or a working folder inside `cwdRoot` (server/procPlaces.ts reads both; Windows gives no working folder). biscuit,
 * 2026-11-27: the sweep took 62 of 257 test executables from slot4's target while `python3 tools/run_tests_parallel.py`, its
 * working folder the slot's checkout, ran them. A process list or places that cannot be read keep it.
 */
export async function runsFromDir(target: string, cwdRoot: string, procs: (ProcLite & { expanded?: string })[] | undefined, places: readonly ProcPlace[] | undefined): Promise<string | undefined> {
  if (!procs) return 'the process list could not be read, so a program running from it cannot be ruled out';
  const [realTarget, realCwdRoot] = await Promise.all([realAsync(target), realAsync(cwdRoot)]);
  const lines = await expandedLines(procs);
  const named = procs.find((_, i) => mentionsKnown(lines[i]!, target, realTarget) || mentionsKnown(lines[i]!, cwdRoot, realCwdRoot));
  if (named) return `a running process names it (pid ${named.pid}: ${named.cmd.slice(0, 120)})`;
  if (!places) return "the processes' executables and working folders could not be read, so a program running from it cannot be ruled out";
  const targetRoots = [...new Set([target, realTarget])];
  const cwdRoots = [...new Set([cwdRoot, realCwdRoot])];
  // Each place resolved off the event loop, once: many processes run one program (w10397).
  const reals = new Map<string, string>();
  const firstInside = async (of: (x: ProcPlace) => string | undefined, roots: string[]): Promise<ProcPlace | undefined> => {
    for (const x of places) {
      const p = of(x);
      if (!p) continue;
      if (roots.some((r) => within(p, r))) return x;
      let rp = reals.get(p);
      if (rp === undefined) reals.set(p, (rp = await realAsync(p)));
      if (roots.some((r) => within(rp!, r))) return x;
    }
    return undefined;
  };
  const exe = await firstInside((x) => x.exe, targetRoots);
  if (exe) return `a program runs from it (pid ${exe.pid}: ${exe.exe})`;
  const cwd = await firstInside((x) => x.cwd, cwdRoots);
  if (cwd) return `a process works in it (pid ${cwd.pid}, working folder ${cwd.cwd}${procs.find((p) => p.pid === cwd.pid) ? `: ${procs.find((p) => p.pid === cwd.pid)!.cmd.slice(0, 120)}` : ''})`;
  return undefined;
}

/**
 * The cargo targets ffu's own check scripts keep inside a slot's target (w10356): tools/check_snapshot_compat.sh builds the base
 * commit's ffu-headless into compat-base, tools/rolling_deploy.sh and tools/sim_switch.sh its ffu-server into deploy-base, and
 * sim_switch.sh a planted copy into sim-switch-b. Each held 1.7 to 1.8 GB on m5 (2026-12-23). No other build reads
 * them, and of the tests only ffu's sim_switch and rolling_deploy, which take the server built there from the script that runs them;
 * so a run elsewhere in the slot's target cannot miss them, and the next run of the script builds its own again.
 */
export const NESTED_TARGETS = ['compat-base', 'deploy-base', 'sim-switch-b'] as const;
/**
 * Who uses which folder. `script`: the scripts, and the tests of the same names (`cargo test --test sim_switch`,
 * `sim_switch-<hash>`), which may run without their script. `name`: a path to one of the folders in a form runsFromDir does not
 * match: relative, or Git Bash's `/d/...`. The two server folders share their users; compat-base has only its own script, so a
 * workspace test run, which compiles and runs sim_switch and rolling_deploy, does not keep it.
 */
const COMPAT_USERS = { script: /check_snapshot_compat/i, name: /[\\/]compat-base(?![\w.-])/i, crateTest: false };
const SERVER_USERS = { script: /(rolling_deploy|sim_switch)/i, name: /[\\/](deploy-base|sim-switch-b)(?![\w.-])/i, crateTest: true };
/** The users of the folder at `nested`, under its own name or a removal's; every folder's for a name not known here. */
const nestedUsers = (nested: string) => {
  const name = path.basename(withoutCleanSuffix(nested)).toLowerCase();
  return name === 'compat-base' ? [COMPAT_USERS] : name === 'deploy-base' || name === 'sim-switch-b' ? [SERVER_USERS] : [COMPAT_USERS, SERVER_USERS];
};
/** The crate those tests are in, tested by hand: they take the folder's path from the environment, which no process list shows. */
const NESTED_CRATE_TEST = /\bcargo(\.exe)?\b.*\b(t|test|nextest)\b.*\bffu-server\b/i;
/** Windows gives only a program's name when it may not read its command line (machine/unity.ts parseWinProcs): what it runs is unknown. */
const NESTED_UNREADABLE = /^(bash|sh|cargo|ffu[\w-]*)\.exe$/i;

/**
 * Why a nested target must stay now, or undefined: a process that names it, runs from it or works in it; one of its
 * scripts running anywhere (between its base build and its use of it, no process names the folder); a write within the settle time; or a
 * process list or places that cannot be read.
 */
export async function nestedTargetBusy(nested: string, procs: (ProcLite & { expanded?: string })[] | undefined, places: ProcPlace[] | undefined, settleMs: number, now: number, lastWrite?: number): Promise<string | undefined> {
  // No process at all is a list that could not be read, never an idle computer: the scripts are looked for in it by name.
  if (procs && !procs.length) return 'the process list came back empty, so a build or a script that uses it cannot be ruled out';
  const runs = await runsFromDir(nested, nested, procs, places);
  if (runs) return runs;
  const users = nestedUsers(nested);
  const script = procs!.find((p) => users.some((u) => u.script.test(p.cmd)));
  if (script) return `a script or test that uses it runs (pid ${script.pid}: ${script.cmd.slice(0, 120)})`;
  const other = procs!.find((p) => users.some((u) => u.name.test(p.cmd) || (u.crateTest && NESTED_CRATE_TEST.test(p.cmd))));
  if (other) return `a process names such a folder, or tests the crate that uses it (pid ${other.pid}: ${other.cmd.slice(0, 120)})`;
  const unread = procs!.find((p) => NESTED_UNREADABLE.test(p.cmd.trim()));
  if (unread) return `the command line of ${unread.cmd.trim()} (pid ${unread.pid}) could not be read, so a script that uses it cannot be ruled out`;
  const newest = lastWrite ?? (await newestTopWrite(nested));
  if (!newest) return 'its last write could not be read';
  return newest > now - settleMs ? `written ${agoText(now - newest)} ago, within its settle time of ${settleMs / 60_000} min` : undefined;
}

/** The newest write in a cargo target's top three levels (cargoTargetBusy reads the same): what a build touches, without its artifacts. */
export async function newestTopWrite(target: string): Promise<number> {
  let newest = 0;
  const stack: { p: string; depth: number }[] = [{ p: target, depth: 0 }];
  while (stack.length) {
    const { p, depth } = stack.pop()!;
    const st = await fs.promises.lstat(p).catch(() => undefined);
    if (!st) continue;
    newest = Math.max(newest, st.mtimeMs);
    if (!st.isDirectory() || depth >= 3) continue;
    for (const e of await children(p)) if (e.isDirectory() || depth < 2) stack.push({ p: path.join(p, e.name), depth: depth + 1 });
  }
  return newest;
}

/**
 * The Library folders of the Unity projects at or under `dir` (w3674), found as idleCachesIn finds a project (a folder with
 * ProjectSettings/ProjectVersion.txt), down to CACHE_DEPTH; a project is not searched for nested ones.
 */
async function libraryCopiesIn(dir: string, depth = 1, out: { project: string; library: string }[] = []): Promise<{ project: string; library: string }[]> {
  if (fs.existsSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'))) {
    for (const e of await children(dir)) if (e.isDirectory() && /^library$/i.test(e.name)) out.push({ project: dir, library: path.join(dir, e.name) });
    return out;
  }
  for (const e of await children(dir)) {
    if (!e.isDirectory() || /^\.git$/i.test(e.name) || (depth === 1 && /^claude/i.test(e.name)) || NEVER_SEGMENT.test(e.name)) continue;
    if (depth < CACHE_DEPTH) await libraryCopiesIn(path.join(dir, e.name), depth + 1, out);
  }
  return out;
}

/**
 * w9569: lean finder for cargo targets (CACHEDIR.TAG) under `dir` up to CACHE_DEPTH, used by `capCargo` so the hourly
 * `cargo-cap` pass never opens `.tar`/`.raw` files, scans `frames/`, or runs `mentions()` on every process per folder.
 */
async function cargoTargetsIn(dir: string, depth = 1, out: string[] = []): Promise<string[]> {
  for (const e of await children(dir)) {
    if (!e.isDirectory() || /^\.git$/i.test(e.name) || e.name === 'node_modules' || (depth === 1 && /^claude/i.test(e.name)) || NEVER_SEGMENT.test(e.name)) continue;
    const p = path.join(dir, e.name);
    if (isCargoTarget(p)) out.push(p);
    else if (depth < CACHE_DEPTH) await cargoTargetsIn(p, depth + 1, out);
  }
  return out;
}

/** A Unity Profiler capture whose digest is done: a `.csv` or `.txt` beside it written after it (bench/cpu_budget_run.sh's budget.txt, the per-frame CSVs). */
async function digestedCapture(file: string, siblings: fs.Dirent[]): Promise<boolean> {
  const st = await fs.promises.lstat(file).catch(() => undefined);
  if (!st?.isFile() || st.size < 1024 ** 2) return false;
  const head = Buffer.alloc(4);
  const fd = await fs.promises.open(file, 'r').catch(() => undefined);
  if (!fd) return false;
  try {
    await fd.read(head, 0, 4, 0);
  } finally {
    await fd.close();
  }
  if (head.toString('latin1') !== PROFILER_MAGIC) return false;
  const dir = path.dirname(file);
  for (const s of siblings) if (s.isFile() && /\.(csv|txt)$/i.test(s.name) && (await mtimeOf(path.join(dir, s.name))) >= st.mtimeMs) return true;
  return false;
}

/**
 * A tar holding a player build (w1813): urgent_release.py packs each player into <run>/stage/<target>/release.<edition>.tar
 * (about 2 GB each, six of them a release) and uploads it; the player it packs is rebuildable from its commit. Read by its
 * headers (ustar, GNU long names and pax paths), up to `maxEntries`, looking for UnityPlayer.dll, .so or .dylib.
 */
export async function tarOfPlayer(file: string, maxEntries = 20_000): Promise<boolean> {
  const fd = await fs.promises.open(file, 'r').catch(() => undefined);
  if (!fd) return false;
  const block = Buffer.alloc(512);
  const field = (b: Buffer, at: number, len: number) => {
    const s = b.toString('utf8', at, at + len);
    const z = s.indexOf('\0');
    return z < 0 ? s : s.slice(0, z);
  };
  try {
    const size = (await fd.stat()).size;
    let longName: string | undefined;
    for (let pos = 0, n = 0; pos + 512 <= size && n < maxEntries; n++) {
      if ((await fd.read(block, 0, 512, pos)).bytesRead < 512 || block.every((x) => x === 0)) return false;
      const len = parseInt(field(block, 124, 12).trim() || '0', 8);
      if (!Number.isFinite(len) || len < 0) return false;
      const type = String.fromCharCode(block[156]!);
      const name = longName ?? [field(block, 345, 155), field(block, 0, 100)].filter(Boolean).join('/');
      longName = undefined;
      if ((type === 'L' || type === 'x') && len <= 65_536) {
        const data = Buffer.alloc(len);
        await fd.read(data, 0, len, pos + 512);
        const text = field(data, 0, len);
        longName = type === 'L' ? text : text.split('\n').map((l) => / path=(.*)$/.exec(l)?.[1]).find((x) => x !== undefined);
      } else if (PLAYER_IN_TAR.test(name)) return true;
      pos += 512 + Math.ceil(len / 512) * 512;
    }
    return false;
  } finally {
    await fd.close();
  }
}
const PLAYER_IN_TAR = /(^|\/)UnityPlayer\.(dll|so|dylib)$/;

/** A folder of nothing but images: frames taken from a clip, or the clip encoded from them. */
async function onlyImages(dir: string): Promise<boolean> {
  const es = await children(dir);
  return es.length > 0 && es.every((e) => e.isFile() && IMAGE.test(e.name));
}

export interface IdleCache {
  path: string;
  what: string;
}

export interface IdleCacheOptions {
  /**
   * Whether a Unity project whose Temp/UnityLockfile exists is open in an editor or a batchmode build. Default: yes. The
   * planner answers by the processes (w1813): a lockfile a crashed editor left behind holds nothing.
   */
  projectOpen?: (project: string) => boolean;
  /** Only what a build or a compile rebuilds by itself: a project's Library build caches, not its whole Library (w1813, low disk). */
  quick?: boolean;
}

/**
 * The rebuildable caches in `dir` (w1719), found by what they hold, so the same on every OS: player builds (a worker builds
 * one per commit), a Unity project's Library, Temp and obj, npm's node_modules beside a package.json, Unity Profiler captures
 * whose digest sits beside them (the game repo's bench/capture_raw.sh deletes its own once digested), and a `frames` folder of
 * images beside the clip they came from or went into, and a Rust build folder cargo tagged (w3330). Never a `.git`, the session's Claude task folders, nor anything else:
 * clips, stills, logs, reports, saves and clones stay.
 */
export async function idleCachesIn(dir: string, depth = 1, out: IdleCache[] = [], o: IdleCacheOptions = {}): Promise<IdleCache[]> {
  const es = await children(dir);
  const unity = fs.existsSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'));
  // An editor or a batchmode build has the project open while Temp/UnityLockfile exists: its caches are not ours.
  const unityOpen = unity && fs.existsSync(path.join(dir, 'Temp', 'UnityLockfile')) && (o.projectOpen?.(dir) ?? true);
  for (const e of es) {
    const p = path.join(dir, e.name);
    if (e.isFile()) {
      if (/\.raw$/i.test(e.name) && (await digestedCapture(p, es))) out.push({ path: p, what: 'a Unity Profiler capture with its digest beside it' });
      else if (/\.tar$/i.test(e.name) && (await sizeIs(p)) >= 1024 ** 2 && (await tarOfPlayer(p))) out.push({ path: p, what: 'a player build packed into a tar (a release stage)' });
      continue;
    }
    if (!e.isDirectory() || /^\.git$/i.test(e.name) || (depth === 1 && /^claude/i.test(e.name))) continue;
    if (isPlayerBuild(p, e.name)) out.push({ path: p, what: 'a player build' });
    else if (isCargoTarget(p)) out.push({ path: p, what: 'a Rust build folder (cargo target)' });
    else if (unity && UNITY_CACHE.test(e.name)) {
      if (unityOpen) continue;
      if (o.quick && /^library$/i.test(e.name)) {
        for (const c of await children(p)) if (c.isDirectory() && LIBRARY_BUILD_CACHES.test(c.name)) out.push({ path: path.join(p, c.name), what: `a Unity project's Library/${c.name} (a build cache)` });
      } else out.push({ path: p, what: `a Unity project's ${e.name}` });
    } else if (e.name === 'node_modules') {
      if (fs.existsSync(path.join(dir, 'package.json'))) out.push({ path: p, what: 'npm packages (node_modules)' });
    } else if (/^frames$/i.test(e.name) && es.some((x) => x.isFile() && VIDEO.test(x.name)) && (await onlyImages(p))) out.push({ path: p, what: 'frames beside the clip they belong to' });
    else if (depth < CACHE_DEPTH && !NEVER_SEGMENT.test(e.name)) await idleCachesIn(p, depth + 1, out, o);
  }
  return out;
}

/**
 * What may go of the cache `c` (w11706): all of it, or, when somebody saved a file in it, nothing but a cargo target's debug/ and
 * release/. `why`: what keeps the rest. Asked by every rule that takes a cache whole.
 */
async function cacheToTake(c: IdleCache): Promise<{ take: IdleCache[]; why?: string }> {
  const why = await savedInBuildWhy(c.path);
  if (!why) return { take: [c] };
  return { take: isCargoTarget(c.path) ? (await cargoParts(c.path)).map((p) => ({ path: p, what: `${path.basename(p)}/ of ${c.what}` })) : [], why };
}

/** "12 min", "5.2 h" or "3.1 days". */
const agoText = (ms: number) => (ms < 2 * HOUR ? `${Math.max(0, Math.round(ms / 60_000))} min` : ms < 2 * DAY ? `${(ms / HOUR).toFixed(1)} h` : `${(ms / DAY).toFixed(1)} days`);

/**
 * Review evidence (w2223): what a person looks at or a worker handed over, kept in a finished worker's folder unless it was
 * published (server/published.ts). Logs, JSON and XML reports are test output: a rerun makes them again.
 */
const EVIDENCE = /\.(png|jpe?g|gif|bmp|webp|tga|svg|mp4|mkv|webm|mov|avi|md|pdf|html?|zip)$/i;
/** An image a capture writes frame by frame (w2796). */
const FRAME_IMAGE = /\.(png|jpe?g|bmp|tga|webp)$/i;
/**
 * A folder of at least this many images and nothing else that is evidence is a capture's frames (w2796), not stills a
 * person looks at. Measured on LothDesktop 2026-11-01: the per-run folders the reopen hold kept (tour*, audit-*, before-/
 * after-*) held 416 to 5,450 JPGs per frame folder (about 40 GB in all), and a set of stills beside them 7 PNGs.
 */
export const FRAME_MIN_IMAGES = 100;

/**
 * The number of frames in `dir` when it is a capture's frame folder (w2796): only files, at least FRAME_MIN_IMAGES images
 * and no other evidence (a clip, a note, a page) beside them; sidecars such as an ffmpeg list or a CSV do not count.
 * What a person reviews is the clip or the stills taken from them; a reopened worker records again.
 */
export async function frameFolder(dir: string): Promise<number | undefined> {
  let images = 0;
  for (const e of await children(dir)) {
    if (!e.isFile()) return undefined;
    if (FRAME_IMAGE.test(e.name)) images++;
    else if (EVIDENCE.test(e.name)) return undefined;
  }
  return images >= FRAME_MIN_IMAGES ? images : undefined;
}
/** What only a Unity Library holds: a folder with two of these is a copy of one, whatever its name (w2223). */
const LIBRARY_MARK = /^(artifactdb|sourceassetdb|artifacts|bee|scriptassemblies|packagecache|burstcache|buildcache|shadercache|playerdatacache|il2cpp_cache)$/i;
/** How deep a finished worker's folder is taken apart around what it keeps. */
const BULK_DEPTH = 4;
/** A loose file of test output smaller than this stays: a worker's scripts and notes are not where the space is. */
const LOOSE_MIN_BYTES = 1024 ** 2;
/** Entries a folder is searched for what keeps it before it counts as too big to take whole (then it is taken apart). */
const BULK_SCAN_BUDGET = 200_000;

export interface FinishedBulkOptions {
  /** The machine's published files (server/published.ts): evidence published elsewhere may go. */
  published?: Map<string, PublishedRecord[]>;
  /** Why a repo holds work (uncommitted changes, commits on no remote, a stash), or undefined (cleanup.ts localWorkWhy). */
  localWork?: (repo: string, gone?: string) => Promise<string | undefined>;
  /** The evidence files git ignores in a repo's work tree (they go with the clone); undefined when git could not say. */
  ignoredEvidence?: (repo: string) => Promise<string[] | undefined>;
  projectOpen?: (project: string) => boolean;
  /** w11679: files in no repository, and files git ignores, stay unless they were published: its worker did not say DONE itself. */
  keepFiles?: boolean;
}

export interface FinishedBulk {
  take: IdleCache[];
  /** What stays and why: a repo with work on no remote, evidence published nowhere else. */
  keep: { path: string; why: string }[];
}

/**
 * Ignored folders a build downloads into a game checkout, each with the file that marks the download: what is in them is
 * fetched again on demand, never a worker's review evidence (w3434: the pinned AgentKit release, which
 * Assets/Editor/AgentKitFetch.cs unpacks into Tools/AgentKit/{win,mac} with a VERSION file before every player build; its
 * 28 SKILL.md, CLAUDE.md and HowToPlay.md files kept about nine finished workers' 18 GB clones on BEAST for a person).
 */
const FETCHED_FOLDERS: { dir: string; marker: string }[] = [{ dir: 'Tools/AgentKit', marker: 'VERSION' }];

/** The evidence files git ignores in `repo`, Unity's and npm's caches and fetched folders apart; undefined when git fails or times out. */
export function gitIgnoredEvidence(repo: string, timeoutMs = 60_000): Promise<string[] | undefined> {
  const skip = ['Library', 'Temp', 'obj', 'Logs', 'node_modules'].map((d) => `:(exclude,glob)**/${d}/**`);
  for (const f of FETCHED_FOLDERS) if (fs.existsSync(path.join(repo, ...f.dir.split('/'), f.marker))) skip.push(`:(exclude,glob)${f.dir}/**`);
  return new Promise((resolve) =>
    gitExecFile(['--no-optional-locks', '-C', repo, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', '.', ...skip], { timeout: timeoutMs, maxBuffer: 256 * 1024 ** 2, windowsHide: true }, (e, out) =>
      resolve(e ? undefined : String(out).split('\0').filter((f) => f && EVIDENCE.test(f)).map((f) => path.join(repo, f))),
    ),
  );
}

/**
 * Why a rebuildable cache stays for a git repo in it, at any depth (w11008), or undefined. A bare repository there is as a rule a
 * tool's download (cargo's git/db), so only what no remote has keeps it.
 */
export async function repoInCache(p: string, unpushedWork: (dir: string, gone?: string) => Promise<unknown>): Promise<string | undefined> {
  const { repos, unread } = await reposUnder(p);
  for (const { repo, bare } of repos) if (!bare || (await unpushedWork(repo, p))) return `holds a git repo (${repo})`;
  return unread && `not every folder in it could be searched for git repos (${unread})`;
}

/**
 * The rebuildable bulk of a finished worker's temp folder (w2223): every request it was on is closed, and only the reopen
 * hold (server/resumable.ts, w1575) keeps the folder. Beyond the caches idleCachesIn finds (its whole Library included):
 * a git clone, checkout or worktree with nothing on no remote (cloned again on demand) unless git ignores evidence in it
 * that was published nowhere else; a copy of a Unity Library outside its project; and test output, a folder holding no
 * repo, no Unity project and no unpublished evidence, or a loose file of 1 MiB or more that is not evidence; and a
 * capture's frames (frameFolder, w2796), so a per-run folder (a tour, an audit, a before/after leg) loses its frames while
 * its stills, clips and notes published nowhere else stay. What stays:
 * evidence published nowhere else, a repo with work on no remote, a Unity project's own files, the Claude task folders and
 * the Inbox, and with `keepFiles` (w11679) every other file in no repository or ignored by git. A cache inside a repo that stays goes only when git ignores it, as idle caches do.
 */
export async function finishedBulkIn(session: string, o: FinishedBulkOptions = {}): Promise<FinishedBulk> {
  const take: IdleCache[] = [];
  const keep: FinishedBulk['keep'] = [];
  const published = o.published ?? new Map<string, PublishedRecord[]>();
  const localWork = o.localWork ?? ((d: string, gone?: string) => localWorkWhy(d, 60_000, 0, gone));
  const ignoredEvidence = o.ignoredEvidence ?? ((d: string) => gitIgnoredEvidence(d));
  const caches = await idleCachesIn(session, 1, [], { projectOpen: o.projectOpen });
  const cacheAt = new Set(caches.map((c) => norm(c.path)));
  const unpublished = (f: string) => EVIDENCE.test(f) && !isPublished(published, f);
  let evidence = 0;
  let loose = 0;
  const isRepo = isRepoAt;
  const cacheRepos = new Map<string, Promise<string | undefined>>();
  /** repoInCache, asked once for each cache. */
  const inCache = (p: string) => {
    const key = norm(p);
    if (!cacheRepos.has(key)) cacheRepos.set(key, repoInCache(p, (d, gone) => unpushedWorkWhy(d, 60_000, 0, gone)));
    return cacheRepos.get(key)!;
  };
  /** Why `dir` cannot go whole, or undefined: a repo, a Unity project or unpublished evidence in it, or too many entries. */
  const holds = async (dir: string): Promise<string | undefined> => {
    const stack = [dir];
    let seen = 0;
    while (stack.length) {
      const d = stack.pop()!;
      if (isRepo(d)) return 'repo';
      if (fs.existsSync(path.join(d, 'ProjectSettings', 'ProjectVersion.txt'))) return 'unity';
      for (const e of await children(d)) {
        if (++seen > BULK_SCAN_BUDGET) return 'too-big';
        const p = path.join(d, e.name);
        if (e.isSymbolicLink()) continue;
        if (cacheAt.has(norm(p))) {
          if (await inCache(p)) return 'repo'; // it would go with the folder around the cache (review of w11008)
          if (await savedInBuildWhy(p)) return 'saved';
          continue;
        }
        if (e.isFile() && unpublished(p)) return 'evidence';
        if (e.isDirectory() && !(await frameFolder(p))) stack.push(p);
      }
    }
    return undefined;
  };
  const repos: { repo: string; taken: boolean }[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const e of await children(dir)) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink() || cacheAt.has(norm(p))) continue;
      if (depth === 1 && (/^claude/i.test(e.name) || /^inbox$/i.test(e.name))) continue;
      if (e.isFile()) {
        if (unpublished(p)) evidence++;
        else if (o.keepFiles && !EVIDENCE.test(p)) loose++;
        else if ((await sizeIs(p)) >= LOOSE_MIN_BYTES) take.push({ path: p, what: EVIDENCE.test(p) ? 'a file published to the portal' : 'test output (a file)' });
        continue;
      }
      if (!e.isDirectory() || NEVER_SEGMENT.test(e.name)) continue;
      if (isRepo(p)) {
        const fixture = await isFixture(p, session);
        const work = fixture ? undefined : await localWork(p, session);
        if (work) {
          keep.push({ path: p, why: `a git repo with work on no remote: ${work}` });
          repos.push({ repo: p, taken: false });
          continue;
        }
        const ignored = fs.existsSync(path.join(p, '.git')) ? await ignoredEvidence(p) : []; // a bare one ignores no files
        const un = ignored?.filter(unpublished) ?? [];
        if (!ignored || un.length) {
          keep.push({ path: p, why: ignored ? `git ignores ${un.length} review file(s) in it that were published nowhere else (${path.relative(p, un[0]!)})` : 'git could not list the files it ignores, so its evidence cannot be judged' });
          repos.push({ repo: p, taken: false });
          continue;
        }
        const files = o.keepFiles ? await unsavedFiles(p, path.relative(session, p)) : {};
        const lost = files.why ?? files.unread;
        if (lost) {
          keep.push({ path: p, why: lost });
          repos.push({ repo: p, taken: false });
          continue;
        }
        take.push({ path: p, what: 'a git clone or checkout with nothing on no remote (cloned again on demand)' });
        repos.push({ repo: p, taken: true });
        continue;
      }
      if ((await children(p)).filter((c) => LIBRARY_MARK.test(c.name)).length >= 2) {
        const inside = (await inCache(p)) ?? (await savedInBuildWhy(p, 'Library'));
        if (inside) {
          keep.push({ path: p, why: `a copy of a Unity project's Library caches kept: ${inside}` });
          continue;
        }
        take.push({ path: p, what: "a copy of a Unity project's Library caches" });
        continue;
      }
      const frames = await frameFolder(p);
      if (frames) {
        take.push({ path: p, what: `a capture's frames (${frames} images and no clip, note or other evidence beside them; what a person reviews is the clip or stills made from them)` });
        continue;
      }
      if (isPlayerBuild(p, e.name)) continue; // idleCachesIn has it, or it lies past its depth: a build is never test output here
      const why = await holds(p);
      const files = !why && o.keepFiles ? await unsavedFiles(p, path.relative(session, p)) : {};
      if (files.why ?? files.unread) {
        if (depth < BULK_DEPTH) await walk(p, depth + 1);
        else loose++;
      } else if (!why) take.push({ path: p, what: 'test output (no repo, Unity project or unpublished evidence in it)' });
      else if (depth < BULK_DEPTH) await walk(p, depth + 1);
      else if (why === 'evidence') evidence++;
    }
  };
  await walk(session, 1);
  // The caches: one in a repo that goes whole goes with it; one in a repo that stays only when git ignores it; never one holding a repo.
  for (const c of caches) {
    const around = repos.find((r) => within(c.path, r.repo) && norm(c.path) !== norm(r.repo));
    if (around?.taken) continue;
    if (around && !(await gitIgnores(around.repo, c.path))) continue;
    if (repos.some((r) => within(r.repo, c.path))) continue;
    const inside = await inCache(c.path);
    if (inside) {
      keep.push({ path: c.path, why: `${c.what} kept: ${inside}` });
      continue;
    }
    const part = await cacheToTake(c);
    take.push(...part.take);
    if (part.why) keep.push({ path: c.path, why: `${c.what} kept${part.take.length ? ', but for debug/ and release/' : ''}: ${part.why}` });
  }
  if (evidence) keep.push({ path: session, why: `${evidence} review file(s) or folder(s) of them published nowhere else (images, clips, notes, saves): kept until the folder's hold ends` });
  if (loose) keep.push({ path: session, why: `${loose} file(s) or folder(s) of them in no repository, of a worker that did not say DONE itself (w11679)` });
  // What lies inside an item taken whole is not listed again.
  const out = take.filter((t) => !take.some((u) => u !== t && within(t.path, u.path) && norm(t.path) !== norm(u.path)));
  return { take: out, keep };
}

const sizeIs = async (p: string) => (await fs.promises.lstat(p).catch(() => undefined))?.size ?? 0;

/**
 * The newest write in a session's folder (w1813), or 'too-big' past `budget` entries; it stops at the first write after
 * `stopAfter`. What lies inside a cache, a Library or node_modules is seen only at its top (the folder and its direct entries,
 * which a build or an editor touches), and a repo's object store not at all: w1719 walked every entry up to 200,000, so a
 * folder holding a few game clones always looked active and kept its caches for good.
 */
export async function newestWrite(dir: string, stopAfter: number, caches: Set<string>, budget = ACTIVITY_BUDGET, found: { path?: string; unreadable?: boolean } = {}): Promise<number | 'too-big'> {
  const stack: { p: string; shallow: boolean }[] = [{ p: dir, shallow: false }];
  let newest = 0;
  let seen = 0;
  while (stack.length) {
    const { p, shallow } = stack.pop()!;
    const st = await fs.promises.lstat(p).catch(() => undefined);
    if (!st) continue;
    if (st.mtimeMs > newest) [newest, found.path] = [st.mtimeMs, p];
    if (newest > stopAfter) return newest;
    if (++seen > budget) return 'too-big';
    if (!st.isDirectory() || shallow) continue;
    const name = path.basename(p);
    // A repo's object store says nothing a commit does not also write to its index and refs.
    if (/^objects$/i.test(name) && /^\.git$/i.test(path.basename(path.dirname(p)))) continue;
    const top = caches.has(norm(p)) || /^(library|node_modules)$/i.test(name);
    let names: string[];
    try {
      names = await fs.promises.readdir(p);
    } catch {
      [found.path, found.unreadable] = [p, true];
      return Number.POSITIVE_INFINITY; // unreadable inside: not ours to judge
    }
    for (const n of names) stack.push({ p: path.join(p, n), shallow: top });
  }
  return newest;
}

async function children(dir: string): Promise<fs.Dirent[]> {
  return fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
}

const mtimeOf = async (p: string) => (await fs.promises.lstat(p).catch(() => undefined))?.mtimeMs ?? 0;

/** A build folder's last activity: the folder itself and the files a build writes at its top. */
async function lastActivity(dir: string): Promise<number> {
  return Math.max(await mtimeOf(dir), await mtimeOf(path.join(dir, 'build.log')), await mtimeOf(path.join(dir, 'build-manifest.json')));
}

/** The entries of `dir` (its folders, or what `only` lets through), newest first by last activity: what keepNewest keeps the first of. */
export async function newestFirst(dir: string, only?: (e: fs.Dirent) => boolean): Promise<fs.Dirent[]> {
  const es = (await children(dir)).filter((e) => (only ? only(e) : e.isDirectory()));
  const dated = await Promise.all(es.map(async (e) => ({ e, at: await lastActivity(path.join(dir, e.name)) })));
  return dated.sort((a, b) => b.at - a.at).map((x) => x.e);
}

/** The processes that are `pid` or below it. */
export function descendants(procs: ProcLite[], pid: number): ProcLite[] {
  const out: ProcLite[] = [];
  const seen = new Set<number>([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) if (!seen.has(p.pid) && seen.has(p.ppid)) (seen.add(p.pid), out.push(p), (grew = true));
  }
  return out;
}

/** Task output files of a session folder (`<ffa>/claude…/<project>/<session>/tasks/<id>.output`) over `capBytes`. */
async function oversizeOutputs(session: string, capBytes: number): Promise<{ file: string; bytes: number }[]> {
  const out: { file: string; bytes: number }[] = [];
  for (const c of await children(session)) {
    if (!c.isDirectory() || !/^claude/i.test(c.name)) continue;
    for (const proj of await children(path.join(session, c.name))) {
      if (!proj.isDirectory()) continue;
      for (const sess of await children(path.join(session, c.name, proj.name))) {
        const tasks = path.join(session, c.name, proj.name, sess.name, 'tasks');
        for (const f of await children(tasks)) {
          if (!f.isFile() || !f.name.endsWith('.output')) continue;
          const file = path.join(tasks, f.name);
          const st = await fs.promises.stat(file).catch(() => undefined);
          if (st && st.size > capBytes) out.push({ file, bytes: st.size });
        }
      }
    }
  }
  return out;
}

/** What the warn period of rule ffu-runner-target remembers of one runner's cargo target (w6291). */
export interface RunnerWarnRecord {
  at: string;
  /** The window the units below were found stale at; the next check plans at it again. */
  keepHours: number;
  /** The unit keys (`<crate>-<16 hex>`) the warn plan would have swept. */
  units: string[];
  checks: number;
  misses: number;
  /** The last 20 units counted as misses. */
  missedUnits: string[];
}

const MISSED_KEPT = 20;

/** The warn file's records by target path; a missing, torn or ill-typed file or record is skipped (the counts start fresh). */
export function readRunnerWarn(file: string | undefined): Record<string, RunnerWarnRecord> {
  const out: Record<string, RunnerWarnRecord> = {};
  if (!file) return out;
  let targets: unknown;
  try {
    targets = (JSON.parse(fs.readFileSync(file, 'utf8')) as { targets?: unknown } | null)?.targets;
  } catch {
    return out;
  }
  if (!targets || typeof targets !== 'object') return out;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  for (const [t, v] of Object.entries(targets)) {
    const r = v as Partial<RunnerWarnRecord> | null;
    if (!r || typeof r !== 'object' || typeof r.keepHours !== 'number' || !Array.isArray(r.units)) continue;
    out[t] = { at: typeof r.at === 'string' ? r.at : '', keepHours: r.keepHours, units: strings(r.units), checks: count(r.checks), misses: count(r.misses), missedUnits: strings(r.missedUnits).slice(-MISSED_KEPT) };
  }
  return out;
}

/** The warn file, written in place (a torn write is read as no record). A failed write loses the counts, nothing else. */
function writeRunnerWarn(file: string, targets: Record<string, RunnerWarnRecord>): void {
  // Written beside it, then renamed over it (review w6301): a daemon stopped mid-write leaves the last whole file, not a torn one.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ targets }, null, 1));
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, { force: true });
    // the next pass starts its counts again
  }
}

const samePath = (a: string, b: string) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

/**
 * w6291 (review w6301 of #1427): why `p` may not be removed as a path of the install folder `root`: it is outside it, a link or
 * junction on the way leads elsewhere (its real path is not the root's real path plus the same relative path), or, with `walk`,
 * a link or junction lies anywhere under it. A junction a Low-integrity process made reads as a plain folder to lstat (w5915), so
 * each folder's real path is compared, not only its entry type. Undefined: none, or `p` is gone. Anything unreadable refuses.
 */
export async function linkOnPath(root: string, p: string, walk: boolean, realRoot?: string): Promise<string | undefined> {
  if (!within(p, root) || norm(p) === norm(root)) return `${p} is not inside the install folder ${root}`;
  let rr: string;
  try {
    rr = realRoot ?? (await fs.promises.realpath(root));
  } catch (e) {
    return `the install folder's real path is unreadable (${errCode(e)})`;
  }
  const want = (q: string) => path.join(rr, path.relative(root, q));
  try {
    const rp = await fs.promises.realpath(p);
    if (!samePath(rp, want(p))) return `${p} leads through a link or junction to ${rp}`;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : `${p}: its real path is unreadable (${errCode(e)})`;
  }
  if (!walk || !(await fs.promises.lstat(p).catch(() => undefined))?.isDirectory()) return undefined;
  const stack = [p];
  while (stack.length) {
    const d = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = await fs.promises.readdir(d, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return `${d} is unreadable (${errCode(e)})`;
    }
    for (const e of ents) {
      const c = path.join(d, e.name);
      // review of #2045: a slot target holds harmless links of its own (sdl3-sys's CMake install: out/lib/libSDL3.dylib ->
      // libSDL3.0.dylib); a link whose real path stays inside the item is allowed and not followed, as is a dangling one off
      // Windows (rm unlinks a link there). Anything else, or unreadable, refuses.
      if (e.isSymbolicLink()) {
        let rl: string | null;
        try {
          rl = await fs.promises.realpath(c);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return `${c}: a link whose real path is unreadable (${errCode(err)})`;
          rl = null;
        }
        if (rl === null ? process.platform !== 'win32' : within(rl, want(p))) continue;
        return `${c} is a link or junction${rl ? ` to ${rl}` : ''}`;
      }
      if (!e.isDirectory()) continue;
      try {
        const rc = await fs.promises.realpath(c);
        if (!samePath(rc, want(c))) return `${c} is a link or junction to ${rc}`;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return `${c}: its real path is unreadable (${errCode(err)})`;
      }
      stack.push(c);
    }
  }
  return undefined;
}

/**
 * The re-check for runCleanup (w6291, review w6301): an ffu-runner-target item (and since w8623 an ffu-slot-target one) again right before its removal, by linkOnPath: the
 * whole target walked, or each member (a folder member walked). A link or junction made since the plan keeps the item whole.
 */
export function runnerTargetLinksNow(root: string | undefined, o: { playerCache?: boolean; platform?: NodeJS.Platform } = {}): (it: { rule: string; path: string; members?: string[] }) => Promise<string | undefined> {
  return async (it) => {
    // w11176: a cached player under playerCacheMode on. On Windows whatever is under it too; elsewhere only the way to it: a Mac
    // player may ship links of its own, and rm removes a link without following it.
    if (o.playerCache && it.rule === PLAYER_CACHE_RULE_NAME) {
      if (!root) return 'no install folder to check the cached player against';
      const why = await linkOnPath(root, it.path, (o.platform ?? process.platform) === 'win32');
      return why && `a link or junction is on the cached player's path (w11176): ${why}`;
    }
    // w8623 (review of the ffuFirstSweepMode enforce): an ffu slot's target too. Node's lstat calls a junction a folder on
    // Windows and ReFS (diskUsageWalk.ts), so a recursive removal could follow one out of the install folder (LothDesktop's V:
    // to C:); the slot sweeps run on every pass once ffuFirstSweepMode is on.
    if (it.rule !== 'ffu-runner-target' && it.rule !== 'ffu-runner-temp' && it.rule !== 'ffu-slot-target' && it.rule !== 'ffu-slot-stray-target' && it.rule !== 'ffu-slot-gone-target' && it.rule !== 'ffu-slot-nested-target' && it.rule !== 'old-tool-copy' && it.rule !== 'parrelsync-clone' && it.rule !== 'sandbox-cicd-builds') return undefined;
    if (!root) return 'no install folder to check the target against';
    let rr: string;
    try {
      rr = await fs.promises.realpath(root);
    } catch (e) {
      return `the install folder's real path is unreadable (${errCode(e)})`;
    }
    const why = await linkOnPath(root, it.path, !it.members, rr);
    if (why) return `a link or junction is on the target's path (w6291): ${why}`;
    for (const m of it.members ?? []) {
      if (!within(m, it.path)) return `a member is outside the target: ${m}`;
      const st = await fs.promises.lstat(m).catch(() => undefined);
      const w = await linkOnPath(root, m, !!st?.isDirectory(), rr);
      if (w) return `a link or junction is in the target (w6291): ${w}`;
    }
    return undefined;
  };
}

/**
 * The plan: reads only. `root` is the install folder (nothing outside it is ever planned); `sandboxes` are the pool's
 * folders; `tempRoots` the agent temp roots; `procs` the process list (absent: no process is named). `guard` is the
 * clean-up's: its inUse covers live sessions' temp folders, and each item is checked again right before its removal.
 */
export async function planInstallLeftovers(o: {
  root?: string;
  sandboxes: string[];
  tempRoots: string[];
  guard: CleanupGuard;
  ctx?: StaleContext;
  /** w11563: another portal's workers use this folder too, so scratch with no request's name may be theirs, and is listed, not taken. */
  shared?: boolean;
  procs?: ProcLite[];
  /**
   * Masks secrets in a command line before it is cut for a log line: the daemon gives its own, which knows its environment's
   * values too. Not imported here: server/secrets.ts brings the agent SDK, and scripts CI runs with no packages import this file.
   */
  mask?: (text: string) => string;
  /**
   * Each process's executable and working folder (w6240, server/procPlaces.ts; tests pass a list). Read once, only when an ffu
   * slot's target is judged; undefined from the reader keeps the slots' targets.
   */
  places?: ProcPlace[] | (() => Promise<ProcPlace[] | undefined>);
  settings?: InstallLeftoverSettings;
  now?: number;
  /** Pids never named a stray (this daemon and its parents). */
  self?: number[];
  localWork?: (dir: string, gone?: string) => Promise<boolean | string | undefined>;
  /** Whether a repo holds commits on no remote or a stash (tests; default cleanup.ts unpushedWorkWhy). */
  unpushedWork?: (dir: string, gone?: string) => Promise<boolean | string | undefined>;
  /** Tests: what of a finished worker's clone is nowhere else (default cleanup.ts closedWorkWhy; unpushedWork when only that is given). */
  closedWork?: (dir: string, gone?: string) => Promise<boolean | string | undefined>;
  /**
   * Session folders of stopped workers whose requests all closed (w3656: no open, stalled or paused request is on them and
   * none waits for them; the daemon's closedSessionDirs). Absent: the portal has not said, and none is judged closed.
   */
  closed?: string[];
  /** w11194: those of `closed` whose worker counts as closed for less than closedSessionMinutes: they wait, however long nothing was written. */
  closedLately?: string[];
  /**
   * w11194: those of `closed` whose worker was told that its temp folder is erased after its DONE and said DONE itself on every
   * request (server/saidDone.ts): they go with no check for unsaved work. Absent: none, and every folder keeps the check.
   */
  saidDone?: string[];
  /** w11679: the same of `finished`: their test output goes as w2223 has it, and that of every other one stays. */
  finishedTold?: string[];
  /** 'sandboxes': only each sandbox's own build and capture output (the sandbox release sweep, w913). 'cargo-cap': only the
   * cargo-target-cap rule over the sessions' temp folders, for the passes the stale-output rules skip (w3471); since w3674 it
   * covers the Unity Library copy cap (library-copy-cap) too. 'ffu-slots': only the released ffu slots' cargo targets, the
   * first step of every pass (w6044: BEAST's released targets held 190.6 GB while every pass was cut off before the rule ran).
   * 'ffu-slots-sweep' (w8522): right after it, the same slots' later-step verdicts (stale-unit sweeps, trims, whole over the
   * cap) for every slot the first part did not take whole, by ffuFirstSweepMode; nothing with 'off', a list with 'warn'.
   * 'ffu-busy-retry': only the ffu slots in `slots`, with the same rule a pass runs on them (w6290: the re-check, minutes after a
   * pass, of a slot target that pass kept over ffuSlotTargetCapGB because a build or a test ran from it). */
  scope?: 'all' | 'sandboxes' | 'cargo-cap' | 'ffu-slots' | 'ffu-slots-sweep' | 'ffu-busy-retry';
  /** With scope 'ffu-busy-retry': the slots (slot1, slot2, ...) to judge; the rest are not read. */
  slots?: string[];
  /** w9569: with scope 'cargo-cap', skip ffuSlotTargets when firstSweep already ran in 'on' mode in the same pass. */
  skipFfuSlots?: boolean;
  /** Free space is below the soft threshold (or a person asked for a pass): stopped sessions' caches go after lowCacheSettleMinutes (w1813). */
  low?: boolean;
  /**
   * Free space is below the critical line (the pool's disk_critical_gb, or a 'critical' trigger; server/cleanup.ts). w8507: only
   * then does a low pass take an idle FFU runner's whole job folder (runnerLowMode 'prune'); above it a low pass prunes the
   * runner's cargo target's stale units instead.
   */
  critical?: boolean;
  /**
   * w10337: the pass is low only by the line raised for FFU room, and the drive is still above the floor: a held slot's stale
   * units narrow only until it fits the cap, as a released one's do, and its warm units stay.
   */
  aboveFfuFloor?: boolean;
  /**
   * w10337: the plan of a pass's last step (server/ffuFloor.ts), with scope 'ffu-slots': a slot freed from a worker that can still
   * resume is kept as held, contended or not, and an empty process list counts as unread (a Mac where `ps` may not run gives one).
   */
  floor?: boolean;
  /** A low pass says which check kept a temp folder's rebuildable caches once they reach this size (plan.held; default 256 MiB). */
  heldMinBytes?: number;
  /** Session folders of finished workers: stopped, every request they were on closed, held only by the reopen window (w2223). */
  finished?: string[];
  /** The machine's published files (server/published.ts): a finished worker's evidence published there may go. */
  published?: Map<string, PublishedRecord[]>;
  /** Why a repo holds work, or undefined (tests; default cleanup.ts localWorkWhy). */
  localWhy?: (repo: string) => Promise<string | undefined>;
  /** The evidence files git ignores in a repo (tests; default gitIgnoredEvidence). */
  ignoredEvidence?: (repo: string) => Promise<string[] | undefined>;
  /** Why a timed run is in flight here now (the daemon's TimedRunner.busy()), or undefined: the timing folders stay while it is (w3502). */
  timedBusy?: () => string | undefined;
  /** Whether a pid lives (tests; default benchLock.ts pidAlive): a bench ticket's helper. */
  alive?: (pid: number) => boolean;
  /** A runner's listener log tail (tests; default benchRunners.ts readListenerLog). */
  runnerLog?: (runner: string) => string | undefined;
  /** w11176: the sessions that run or have a request not closed, undefined when the portal has not said (then no cached player goes by the shared rule). */
  sessions?: () => readonly string[] | undefined;
  /** w11175: every sandbox and light folder here, and those a session not finished names; undefined: not known (then nothing of a gone one is named). */
  slotIds?: () => readonly string[] | undefined;
  /** w11175: the timed runs whose results the portal holds; undefined: it has not said, and none of them goes by age. */
  timedSent?: ReadonlySet<string>;
  /** w11175: a child daemon of another project runs on this root (its requests are not in ctx), and one that owns the sandboxes here. */
  childProjects?: boolean;
  childSlots?: boolean;
  /** w11175: why the timed runs' results stay for another daemon's sake (it plays a timed run, or has not said), asked where childSlots is set. */
  peerTimed?: () => string | undefined;
  /** Each ffu slot's target size this pass measured (w5912): the daemon caches it for its status, so a report never runs a du. */
  ffuSized?: (slot: string, bytes: number) => void;
  /**
   * A JSON file the warn period of rule ffu-runner-target keeps (w6291, runnerTargetMode 'warn' only; the one place this plan
   * writes): per runner target the units the warn plan would have swept, so the next pass can count the ones a build used
   * again (a miss: still on disk, no longer stale at the recorded window). Absent: nothing is counted or written.
   */
  runnerWarnFile?: string;
  /** w9564: remember kept repo verdicts across passes while HEAD and mtime are unchanged. */
  repoCache?: RepoVerdictCache;
}): Promise<InstallPlan> {
  const plan: InstallPlan = { items: [], listed: [], strays: [] };
  if (!o.root) return plan; // not a worker-root install: nothing here is the install folder
  const root = o.root;
  const s = o.settings ?? INSTALL_LEFTOVER_DEFAULTS;
  const now = o.now ?? Date.now();
  const localWork = o.localWork ?? (o.repoCache ? (d: string, gone?: string) => o.repoCache!.check('local', d, () => localWorkWhy(d, 60_000, 0, gone), now) : (d: string, gone?: string) => localWorkWhy(d, 60_000, 0, gone));
  const unpushedWork = o.unpushedWork ?? (o.repoCache ? (d: string, gone?: string) => o.repoCache!.check('unpushed', d, () => unpushedWorkWhy(d, 60_000, 0, gone), now) : (d: string, gone?: string) => unpushedWorkWhy(d, 60_000, 0, gone));
  /** What keeps a finished worker's clone (w11545): uncommitted and untracked files too, not only commits and stashes. */
  const closedWorkOf = o.closedWork ?? o.unpushedWork ?? (o.repoCache ? (d: string, gone?: string) => o.repoCache!.check('unpushed', d, () => closedWorkWhy(d, 60_000, 0, gone), now) : (d: string, gone?: string) => closedWorkWhy(d, 60_000, 0, gone));
  const closed = new Set((o.closed ?? []).map(norm));
  const closedLately = new Set((o.closedLately ?? []).map(norm));
  const saidDone = new Set((o.saidDone ?? []).map(norm));
  const items = new Map<string, CleanupItem>();
  const listed = new Map<string, string>();
  const held: NonNullable<InstallPlan['held']> = [];
  const ctx = o.ctx && now - Date.parse(o.ctx.at) < CONTEXT_MAX_AGE_HOURS * HOUR ? o.ctx : undefined;
  const open = new Set(ctx?.open ?? []);
  const finished = new Set((o.finished ?? []).map(norm));
  const finishedTold = new Set((o.finishedTold ?? []).map(norm));
  // w6240/w9544: read process working folders once per pass and share across ffuSlotTargets and dead-leftover rules.
  let placesRead: Promise<ProcPlace[] | undefined> | undefined;
  const places = () => (placesRead ??= Array.isArray(o.places) ? Promise.resolve(o.places) : (o.places ?? (() => procPlaces()))().catch(() => undefined));

  // w9564: expand Windows short names in o.procs ONCE per pass off the event loop (ownLeftovers.ts expandShortNamesAsync)
  // and memoize realAsync(path). Calling synchronous mentions() inside o.procs.some/find across ~176 ffa-* folders ran
  // hundreds of thousands of fs.realpathSync.native calls, blocking BEAST's event loop 9-13 s per folder and stalling
  // cap/stale passes for 30-144 min.
  type ExpandedProc = ProcLite & { expanded: string };
  let expandedProcsRead: Promise<ExpandedProc[] | undefined> | undefined;
  const expandedProcs = (): Promise<ExpandedProc[] | undefined> =>
    (expandedProcsRead ??= o.procs
      ? Promise.all(o.procs.map(async (p) => ({ ...p, expanded: await expandShortNamesAsync(p.cmd) })))
      : Promise.resolve(undefined));
  const realCache = new Map<string, Promise<string>>();
  const cachedReal = (p: string): Promise<string> => {
    let hit = realCache.get(p);
    if (!hit) {
      hit = realAsync(p);
      realCache.set(p, hit);
    }
    return hit;
  };
  const procMentioning = async (p: string): Promise<ProcLite | undefined> => {
    const ps = await expandedProcs();
    if (!ps?.length) return undefined;
    const rp = await cachedReal(p);
    return ps.find((x) => mentionsKnown(x.expanded, p, rp));
  };
  const procsMentioning = async (p: string, exclude?: Set<number>): Promise<ProcLite[]> => {
    const ps = await expandedProcs();
    if (!ps?.length) return [];
    const rp = await cachedReal(p);
    return ps.filter((x) => (!exclude || !exclude.has(x.pid)) && mentionsKnown(x.expanded, p, rp));
  };
  const makeProjectOpen = (ps: ExpandedProc[] | undefined) => {
    if (!ps) return () => true;
    const syncReal = new Map<string, string>();
    return (d: string) => {
      let rp = syncReal.get(d);
      if (rp === undefined) {
        rp = real(d);
        syncReal.set(d, rp);
      }
      return ps.some((p) => mentionsKnown(p.expanded, d, rp));
    };
  };

  const relaxed = (base: string): CleanupGuard => ({ ...o.guard, keep: o.guard.keep.filter((k) => !(norm(base) === norm(k) || norm(base).startsWith(norm(k) + '/'))) });
  const live = (p: string) => o.guard.inUse.some((k) => k && (within(p, k) || within(k, p)));

  /** w10985: every folder of a closed worker this plan keeps, with why (InstallPlan.closedKept). */
  const closedKept = new Map<string, string>();
  const noteClosedKept = () => {
    // Each path's parents looked up, not every item compared: thousands of both held the event loop for 2 s (review).
    const going = new Set([...items.keys()].map((i) => norm(i)));
    const goes = (p: string) => {
      for (let at = norm(p); at; at = at.slice(0, Math.max(0, at.lastIndexOf('/')))) if (going.has(at)) return true;
      return false;
    };
    const kept = [...closedKept].filter(([p]) => !goes(p));
    plan.closedKept = kept.map(([p, why]) => ({ path: p, why }));
  };

  /** w11194: whether takeApart can judge the entries of `p` one by one: a folder, no repo, above SPLIT_DEPTH, with entries that can be listed. */
  const splits = async (p: string, base: string): Promise<boolean> => {
    if (norm(p).slice(norm(base).length).split('/').filter(Boolean).length > SPLIT_DEPTH || isRepoAt(p)) return false;
    return !!(await fs.promises.lstat(p).catch(() => undefined))?.isDirectory() && (await children(p)).length > 0;
  };
  /** w11194: whether `p`, an entry at its top or one in its .git was written since `at`: the age of a folder too big, or locked, to read whole. */
  const topTouched = async (p: string, at: number): Promise<boolean> => {
    const tops = [p, ...(await children(p)).map((e) => path.join(p, e.name)), ...(await children(path.join(p, '.git'))).map((e) => path.join(p, '.git', e.name))];
    for (const x of tops) if ((await mtimeOf(x)) >= at) return true;
    return false;
  };
  /** w11194: whether nothing in `p` was written since `at`: a folder too big, or locked, to read whole is asked part by part, and at last by its top. */
  const agedWhole = async (p: string, base: string, at: number): Promise<boolean> => {
    const touched = await touchedWhy(p, at);
    if (!touched) return true;
    if (touched === 'changed') return false;
    if (!(await splits(p, base))) return !(await topTouched(p, at));
    for (const e of await children(p)) if (!(await agedWhole(path.join(p, e.name), base, at))) return false;
    return true;
  };
  /** Why `p` must stay, or undefined; `list`: worth showing a person; `split`: the rest of what is in it may still go. */
  const blocked = async (p: string, base: string, untouchedMs: number | undefined, anyRepo = false, closedWork = false, erase = false): Promise<{ why: string; list: boolean; split?: boolean } | undefined> => {
    if (!within(p, root)) return { why: 'outside the install folder', list: false };
    if (norm(p) === norm(root) || norm(p) === norm(base)) return { why: 'the install folder or a place itself', list: false };
    const rel = norm(p).slice(norm(base).length).split('/').filter(Boolean);
    if (rel.some((seg) => NEVER_SEGMENT.test(seg))) return { why: 'a Library, Assets, .git or similar folder', list: false };
    const no = neverDelete(p, relaxed(base));
    if (no) return { why: no, list: false };
    // w11194: its worker said DONE. The folder goes whole or not at all: taken apart, a clone would go beside a program that
    // still writes its log in the next folder.
    if (erase) return (await agedWhole(p, base, now - (untouchedMs ?? 0))) ? undefined : { why: 'changed recently', list: false };
    let touched = untouchedMs === undefined ? undefined : await touchedWhy(p, now - untouchedMs);
    if (touched === 'unreadable' && closedWork && (await o.guard.openWhole?.(p))) touched = await touchedWhy(p, now - untouchedMs!);
    if (touched === 'changed') return { why: 'changed recently', list: false, split: true };
    if (touched === 'unreadable') return { why: 'a folder in it could not be read', list: closedWork, split: true };
    if (touched === 'too-big') return { why: 'too many entries to judge its age (over 200,000)', list: true, split: true };
    if (anyRepo) return undefined; // a CI job's checkout: the job recreates it, and its commits are on the remote
    const { repos, unread } = await reposUnder(p);
    for (const { repo: r } of o.repoCache?.keptFirst(closedWork ? 'unpushed' : 'local', repos) ?? repos) {
      if (await isFixture(r, base)) continue;
      const work = await (closedWork ? closedWorkOf : localWork)(r, p);
      if (typeof work === 'string' && (work.includes(GIT_NOT_RUN) || work.includes(GIT_REFUSED))) return { why: `holds a git repo that could not be judged on this pass (${work.includes(GIT_NOT_RUN) ? GIT_NOT_RUN : GIT_REFUSED}: ${r})`, list: true, split: true };
      if (work) return { why: closedWork ? `holds a git repo with work that may be nowhere else (${typeof work === 'string' ? `${work}: ` : ''}${r})` : `holds a git repo with uncommitted or unpushed work (${r})`, list: true, split: true };
    }
    if (unread) return { why: `not every folder in it could be searched for git repos (${unread})`, list: true, split: true };
    return undefined;
  };
  const take = async (p: string, base: string, rule: string, why: string, untouchedMs: number | undefined, anyRepo = false) => {
    if (items.has(p)) return;
    let b: { why: string; list: boolean } | undefined = await blocked(p, base, untouchedMs, anyRepo);
    const saved = !b && PLAYER_BUILD_RULES.has(rule) ? await savedWithPlayersWhy(p) : undefined;
    if (saved) b = { why: saved, list: true };
    if (!b) items.set(p, { path: p, rule, why, base, ...(rule === 'ffu-runner-work' ? { runner: base } : {}) });
    else if (b.list) listed.set(p, b.why);
  };
  /**
   * A stopped session's folder, or (when it cannot go whole) its entries one by one, down to SPLIT_DEPTH (w1575): a clone with
   * work on no remote stays and is listed, what changed lately stays, the rest goes. A repo is never taken apart.
   */
  const takeApart = async (p: string, base: string, why: string, untouchedMs: number, depth: number, closedWork = false, erase = false): Promise<void> => {
    if (items.has(p)) return;
    const b = await blocked(p, base, untouchedMs, false, closedWork, erase);
    if (!b) return void items.set(p, { path: p, rule: closedWork ? 'closed-session-temp' : 'stopped-session-temp', why, base, ...(erase ? { saidDone: true as const } : {}) });
    const st = await fs.promises.lstat(p).catch(() => undefined);
    if (!b.split || depth >= SPLIT_DEPTH || !st?.isDirectory() || isRepoAt(p)) {
      if (closedWork) closedKept.set(p, b.why);
      if (b.list) listed.set(p, b.why);
      return;
    }
    const kids = await children(p);
    // Unreadable, or empty: nothing below it will say why it stays (w10985).
    if (closedWork && !kids.length) {
      closedKept.set(p, b.why);
      if (b.list) listed.set(p, b.why);
    }
    for (const e of kids) await takeApart(path.join(p, e.name), base, why, untouchedMs, depth + 1, closedWork, erase);
  };
  /**
   * The folder of a stopped worker whose requests all closed (w3656, lothsahn, 2026-11-08: "once a request closes, why
   * doesn't its temp directory get cleaned up?"): it goes whole once nothing in it was written for closedSessionMinutes,
   * and its worker counts as closed for as long (o.closedLately, w11194), on every pass, hourly ones included. A clone with commits on no remote, a stash, uncommitted or untracked files (w11545),
   * or one git cannot judge stays, listed (cleanup.ts closedWorkWhy). Files in no repository and files git ignores keep the whole folder
   * for machine/closedTempPack.ts (w11679), unless its worker said DONE itself. A live session, a process naming the folder,
   * or an unknown process list keeps it all; Windows' rename before the delete skips a folder with a file open in it.
   * True when the folder was judged here.
   */
  const closedSession = async (dir: string, t: string): Promise<boolean> => {
    if (!closed.has(norm(dir))) return false;
    if (closedLately.has(norm(dir))) {
      closedKept.set(dir, `${CLOSED_LATELY} ${s.closedSessionMinutes || 15} min`);
      return true;
    }
    if (live(dir)) {
      closedKept.set(dir, 'in use: a live session or sandbox holds it');
      return false;
    }
    if (!o.procs) {
      closedKept.set(dir, 'the running processes could not be listed');
      return true;
    }
    const user = await procMentioning(dir);
    if (user) {
      closedKept.set(dir, `process ${user.pid} names it: ${(o.mask ?? redactTokenShapes)(user.cmd).slice(0, 160)}`);
      return true;
    }
    const mins = s.closedSessionMinutes || 15;
    // w11194: it was told that its folder is erased, and said DONE itself: nothing in it is asked about unsaved work.
    const erase = saidDone.has(norm(dir));
    // w11194: the wait counts from the last write anywhere in it, so nothing older in it goes before that.
    if (!erase) {
      const cut = now - mins * 60_000;
      let touched = await touchedWhy(dir, cut);
      if (touched === 'unreadable' && (await o.guard.openWhole?.(dir))) touched = await touchedWhy(dir, cut);
      if (touched === 'changed') {
        closedKept.set(dir, 'changed recently');
        return true;
      }
      // w11679: nothing in it goes then, what lies beside those files neither: the pack saves the folder whole.
      const { why } = await unsavedFiles(dir);
      if (why) {
        closedKept.set(dir, why);
        return true;
      }
    }
    await takeApart(dir, t, erase ? `the temp folder of a worker that said DONE itself, erased as it was told, untouched for ${mins} min (w11194)` : `the temp folder of a stopped worker whose requests all closed, untouched for ${mins} min (w3656)`, mins * 60_000, 0, true, erase);
    return true;
  };
  /** The player builds under `dir`: a folder holding UnityPlayer.dll or .so, or an .app holding UnityPlayer.dylib. */
  const buildsIn = async (dir: string, depth: number, out: string[]): Promise<string[]> => {
    for (const e of await children(dir)) {
      if (!e.isDirectory() || NEVER_SEGMENT.test(e.name) || /^claude/i.test(e.name)) continue;
      const p = path.join(dir, e.name);
      if (isPlayerBuild(p, e.name)) out.push(p);
      else if (depth < BUILD_DEPTH && !fs.existsSync(path.join(p, '.git'))) await buildsIn(p, depth + 1, out);
    }
    return out;
  };
  /** A build's last activity: the folder and the folders at its top (its _Data folder). */
  const buildAt = async (b: string) => Math.max(await mtimeOf(b), ...(await Promise.all((await children(b)).filter((e) => e.isDirectory()).map((e) => mtimeOf(path.join(b, e.name))))));
  /**
   * Old player builds of one session's folder, live or not (w1575: every worker builds a ~2 GB player per commit into its
   * temp folder, and nothing removed the older ones while its request stayed open): the newest keepBuilds stay; the others
   * go once untouched for buildUntouchedHours and while no process names them (a player still running from one keeps it).
   */
  const oldBuilds = async (session: string, t: string) => {
    const builds = await buildsIn(session, 1, []);
    if (builds.length <= s.keepBuilds) return;
    const dated = await Promise.all(builds.map(async (b) => ({ b, at: await buildAt(b) })));
    dated.sort((a, b) => b.at - a.at);
    for (const { b } of dated.slice(s.keepBuilds)) {
      if (items.has(b) || !within(b, root)) continue;
      if (neverDelete(b, sessionRelaxed(session, relaxed(t)))) continue;
      if (await procMentioning(b)) continue;
      if (await touchedSince(b, now - s.buildUntouchedHours * HOUR)) continue;
      if (await repoInCache(b, unpushedWork)) continue;
      if (await savedInBuildWhy(b)) continue; // as the last look asks (w11712): a list-only pass names no build that would stay
      items.set(b, { path: b, rule: 'session-old-build', why: `a player build beyond its session's newest ${s.keepBuilds}, untouched for ${s.buildUntouchedHours} h (rebuildable)`, base: t, inSession: session });
    }
  };
  /** Why git holds `p`, or undefined: a repo inside it, or the repo around it (below the session's folder) does not ignore it. */
  const gitHolds = async (p: string, session: string): Promise<string | undefined> => {
    const inside = await repoInCache(p, unpushedWork);
    if (inside) return inside;
    for (let d = path.dirname(p); within(d, session); d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, '.git'))) return (await gitIgnores(d, p)) ? undefined : `in the work tree of ${d}, which does not ignore it`;
      if (norm(d) === norm(session)) break;
    }
    return undefined;
  };
  /**
   * The rebuildable caches of a session's folder with no activity for idleCacheHours (w1719, lothsahn: "delete caches after 24
   * hours of inactivity for that test folder"). Its request may still resume the worker, so the folder stays (judgeSession,
   * resumable), but what a resumed worker rebuilds by itself goes. Activity: the session runs (the guard's inUse), a process
   * names its folder, or something in the folder was written within the window (newestWrite: a cache, a Library or a repo's
   * objects only by its top, so a folder of game clones can be judged; one past ACTIVITY_BUDGET entries counts as active).
   * While disk is low (w1813, ben: "This applies on low disk at once"), all but a whole Library goes once the folder had no
   * write for lowCacheSettleMinutes (a detached writer's grace); a Library loses only its build caches then, and the rest
   * once the folder is idle for idleCacheHours. A Unity lockfile no process names was left by a crashed editor: it holds nothing.
   * Nothing git holds goes: an item inside a repo's work tree only when git ignores it, never one holding a repo.
   */
  /**
   * A worker's cargo targets over cargoTargetCapGB together go once cargo is done with them, on any pass (w3426): cargo never
   * deletes the artifacts an older build left, so a worker that rebuilt all day held 23.6 GB (13.8 GB in debug/deps, 34 copies
   * of one crate) while a fresh target is 3.3-5.5 GB, and a drive with room never reached the low pass that prunes it (w3396).
   * The cap is on the sum of the worker's targets (w3617): one on biscuit held 12 targets, one per leg (ffu-target,
   * ffu-target-m13, ...), 22 GB together and each under the cap (measured, 2026-11-08). Oldest first (by the newest write in
   * a target's top three levels): first each idle target's debug/incremental, then, while still over, whole idle targets.
   * The same checks as the low pass (cargoTargetBusy): no process names it, no cargo-like process in the worker's tree,
   * nothing written in its top three levels within the settle time. Running, blocked and stopped workers alike; the worker's
   * next build rebuilds it.
   */
  const slotHolders = () =>
    (slotHeld ??= new Set(fs.existsSync(path.join(root, FFU_SLOTS_DIR)) ? readSlotState(root).slots.flatMap((x) => (x.holder ? [`ffa-${x.holder}`.toLowerCase()] : [])) : []));
  let slotHeld: Set<string> | undefined;
  const capCargo = async (session: string, t: string) => {
    if (!o.procs) return;
    // A worker that holds an ffu slot builds in the slot's warm target (w4258, lothsahn: "A worker that holds an ffu slot
    // builds in that slot's target and never in a private $TMPDIR/ffu-target"): its temp folder's targets have a cap of 0,
    // so each goes once cargo is done with it (LothDesktop, 2026-11-15: a 4.9 GB ffu-target beside a held slot).
    const holdsSlot = slotHolders().has(path.basename(session).toLowerCase());
    if (!s.cargoTargetCapGB && !holdsSlot) return;
    const capBytes = holdsSlot ? 0 : s.cargoTargetCapGB * 1024 ** 3;
    const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;
    const settle = s.lowCacheSettleMinutes || 15;
    const targets: { path: string; what: string; bytes: number; newest: number }[] = [];
    for (const targetPath of await cargoTargetsIn(session)) {
      if (items.has(targetPath) || !within(targetPath, root)) continue;
      targets.push({ path: targetPath, what: 'a Rust build folder (cargo target)', bytes: await sizeOf(targetPath, 300_000), newest: await newestTopWrite(targetPath) });
    }
    let total = targets.reduce((a, c) => a + c.bytes, 0);
    if (total <= capBytes) return;
    const over = holdsSlot
      ? `a private target of a worker that holds an ffu slot, whose builds belong in the slot's target`
      : targets.length > 1
        ? `${gb(total)} in this worker's ${targets.length} cargo targets, over the ${s.cargoTargetCapGB} GB cap`
        : `over the ${s.cargoTargetCapGB} GB cap`;
    const sizeOfTarget = (c: { bytes: number }) => `${gb(c.bytes)}, ${over}`;
    targets.sort((a, b) => a.newest - b.newest || a.path.localeCompare(b.path));
    const why = `with no cargo process and no write for ${settle} min (rebuildable)`;
    const idle: { path: string; what: string; bytes: number; inc: number; saved?: string }[] = [];
    for (const c of targets) {
      const busy = await cargoTargetBusy(c.path, session, await expandedProcs(), now - settle * 60_000, now);
      const no = busy ?? neverDelete(c.path, sessionRelaxed(session, relaxed(t))) ?? (await gitHolds(c.path, session));
      // On every pass, not only a low one (w3471): an hourly pass lists no kept item, so a target over the cap that stays
      // could not be told from a rule that never looked at it.
      if (no) held.push({ path: c.path, bytes: c.bytes, why: `1 rebuildable cache(s) kept: ${sizeOfTarget(c)}, but ${no}` });
      else idle.push({ ...c, saved: await savedInBuildWhy(c.path), inc: await sizeOf(path.join(c.path, 'debug', 'incremental')) });
    }
    // Measured on BEAST (w3426, ffu main, a rebuild after an edit to ffu-sim): 30 s with the target whole, 52 s without
    // debug/incremental, 173 s without debug/deps and incremental, 215 s without debug (a clean build: 213 s). So incremental
    // goes first; a whole target goes only when the incremental caches cannot bring the worker under the cap, since losing
    // deps costs about a clean build, which also drops release/ and the stale build-script output.
    const trimmed = new Set<string>();
    const all = idle.reduce((a, c) => a + c.inc, 0);
    for (const c of idle) {
      if (total <= capBytes || total - all > capBytes) break;
      if (c.inc <= 0) continue;
      const incremental = path.join(c.path, 'debug', 'incremental');
      items.set(incremental, { path: incremental, rule: 'cargo-target-cap', why: `the incremental cache of ${c.what} (${gb(c.inc)} of its ${sizeOfTarget(c)}), ${why}`, base: t, inSession: session });
      trimmed.add(c.path);
      total -= c.inc;
    }
    for (const c of idle) {
      if (total <= capBytes) break;
      if (trimmed.has(c.path)) continue;
      if (c.saved) {
        const parts = await cargoParts(c.path);
        held.push({ path: c.path, bytes: c.bytes, why: `1 rebuildable cache(s) kept${parts.length ? ', but for debug/ and release/' : ''}: ${sizeOfTarget(c)}, but ${c.saved}` });
        for (const p of parts) {
          items.set(p, { path: p, rule: 'cargo-target-cap', why: `${path.basename(p)}/ of ${c.what}, ${sizeOfTarget(c)}, ${why}`, base: t, inSession: session });
          total -= await sizeOf(p, 300_000);
        }
        continue;
      }
      items.set(c.path, { path: c.path, rule: 'cargo-target-cap', why: `${c.what}, ${sizeOfTarget(c)}, ${why}`, base: t, inSession: session });
      total -= c.bytes;
    }
  };
  /**
   * A worker's Unity Library copies over libraryCopyCapGB together lose the oldest idle ones, whole, on every pass whatever the
   * free space (w3674): a worker that ran `scratch_clone.sh --library` four times in 50 minutes held four copies of a 33.9 GB
   * Library, used the newest, and drove F: from 99 GB free to 0; the low pass never takes a running worker's Library. Oldest
   * first, by the newest write in a Library's top levels. A project stays when any process names its folder (an open editor or
   * a batchmode build, build_player.sh, -projectPath: that covers an open lockfile), when anything in its Library's top levels
   * was written within the settle time, or when the guard or git holds it. Those count toward the sum and are reported kept.
   * Running, blocked and stopped workers alike; the next build or editor start reimports what goes.
   */
  const capLibraries = async (session: string, t: string) => {
    if (!s.libraryCopyCapGB || !o.procs) return;
    const capBytes = s.libraryCopyCapGB * 1024 ** 3;
    const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;
    const settle = s.lowCacheSettleMinutes || 15;
    const copies: { project: string; library: string; bytes: number; newest: number }[] = [];
    for (const c of await libraryCopiesIn(session)) {
      const st = await fs.promises.lstat(c.library).catch(() => undefined);
      if (!st?.isDirectory() || items.has(c.library) || !within(c.library, root) || o.sandboxes.some((sb) => within(c.library, sb) || within(sb, c.library))) continue;
      copies.push({ ...c, bytes: await sizeOf(c.library, 300_000), newest: await newestTopWrite(c.library) });
    }
    let total = copies.reduce((a, c) => a + c.bytes, 0);
    if (total <= capBytes) return;
    const over = `${gb(total)} in this worker's ${copies.length} Library cop${copies.length === 1 ? 'y' : 'ies'}, over the ${s.libraryCopyCapGB} GB cap`;
    copies.sort((a, b) => a.newest - b.newest || a.library.localeCompare(b.library));
    for (const c of copies) {
      if (total <= capBytes) break;
      const user = await procMentioning(c.project);
      const busy = user
        ? `a running process names the project (pid ${user.pid}: ${user.cmd.slice(0, 160)})`
        : c.newest > now - settle * 60_000
          ? `its Library was written ${agoText(now - c.newest)} ago, within ${settle} min`
          : undefined;
      const no = busy ?? neverDelete(c.library, sessionRelaxed(session, relaxed(t))) ?? (await gitHolds(c.library, session)) ?? (await savedInBuildWhy(c.library));
      if (no) {
        held.push({ path: c.library, bytes: c.bytes, why: `1 rebuildable cache(s) kept: ${gb(c.bytes)}, ${over}, but ${no}` });
        continue;
      }
      items.set(c.library, { path: c.library, rule: 'library-copy-cap', why: `a Unity project's Library in a worker's scratch clone, ${gb(c.bytes)}, ${over}, with no process naming the project and no write for ${settle} min (rebuildable: the next build or editor start reimports it)`, base: t, inSession: session });
      total -= c.bytes;
    }
  };
  const idleCaches = async (session: string, t: string) => {
    if (!within(session, root)) return;
    await capLibraries(session, t);
    if (!o.low) await capCargo(session, t);
    const quickOn = !!o.low && s.lowCacheSettleMinutes > 0;
    if (!s.idleCacheHours && !quickOn) return;
    // A live session's caches are its worker's: only a low pass looks at them, to say so (w1813).
    const isLive = live(session);
    if (isLive && !o.low) return;
    const named = await procMentioning(session);
    if (named && !o.low) return;
    const projectOpen = makeProjectOpen(await expandedProcs());
    const full = s.idleCacheHours ? await idleCachesIn(session, 1, [], { projectOpen }) : [];
    const quick = quickOn ? await idleCachesIn(session, 1, [], { projectOpen, quick: true }) : [];
    if (!full.length && !quick.length) return;
    const keep = (why: string) => hold(session, quickOn ? quick : full, why);
    if (quickOn && (isLive || named)) {
      // w3396: a running or blocked FFU worker's cargo target refilled LothDesktop's V: (four of them, 9-20 GB each, r133).
      // While disk is low it goes once cargo is done with it; the worker's next build rebuilds it. Everything else stays.
      const rest: IdleCache[] = [];
      for (const c of quick) {
        if (!/cargo target/.test(c.what)) {
          rest.push(c);
          continue;
        }
        const why = await cargoTargetBusy(c.path, session, await expandedProcs(), now - s.lowCacheSettleMinutes * 60_000, now);
        if (why) {
          await hold(c.path, [c], why);
          continue;
        }
        const g = sessionRelaxed(session, relaxed(t));
        const no = neverDelete(c.path, g) ?? (await gitHolds(c.path, session));
        if (no) {
          await hold(c.path, [c], no);
          continue;
        }
        const part = await cacheToTake(c);
        if (part.why) await hold(c.path, [c], part.why);
        for (const x of part.take) if (!items.has(x.path)) items.set(x.path, { path: x.path, rule: 'live-session-cargo-target', why: `${x.what}, in a running or blocked worker's temp folder, with no cargo process and no write for ${s.lowCacheSettleMinutes} min while disk is low (rebuildable)`, base: t, inSession: session });
      }
      if (!rest.length) return;
      return hold(session, rest, isLive ? 'its worker runs: a live session (a stopped one whose request resumed it counts too)' : `a running process names it (pid ${named!.pid}: ${named!.cmd.slice(0, 160)})`);
    }
    if (isLive) return keep('its worker runs: a live session (a stopped one whose request resumed it counts too)');
    if (named) return keep(`a running process names it (pid ${named.pid}: ${named.cmd.slice(0, 160)})`);
    const ageCut = now - s.idleCacheHours * HOUR;
    const settleCut = now - s.lowCacheSettleMinutes * 60_000;
    const found: { path?: string; unreadable?: boolean } = {};
    const last = await newestWrite(session, quickOn ? Math.max(settleCut, ageCut) : ageCut, new Set([...full, ...quick].map((c) => norm(c.path))), ACTIVITY_BUDGET, found);
    if (last === 'too-big') return keep(`its last write cannot be judged: more than ${ACTIVITY_BUDGET.toLocaleString('en-US')} entries outside its caches`);
    let caches: IdleCache[];
    let after: string;
    if (s.idleCacheHours && last <= ageCut) [caches, after] = [full, `with no activity for ${s.idleCacheHours} h`];
    else if (quickOn && last <= settleCut) [caches, after] = [quick, `with no activity for ${s.lowCacheSettleMinutes} min while disk is low`];
    else if (found.unreadable) return keep(`a folder in it cannot be read (${found.path}), so its last write cannot be judged`);
    else return keep(`written ${agoText(now - last)} ago (${found.path}), within the ${quickOn ? `${s.lowCacheSettleMinutes} min` : `${s.idleCacheHours} h`} it must stay unwritten`);
    const g = sessionRelaxed(session, relaxed(t));
    for (const c of caches) {
      if (items.has(c.path) || !within(c.path, root)) continue;
      const no = neverDelete(c.path, g) ?? (await gitHolds(c.path, session));
      if (no) {
        await hold(c.path, [c], no);
        continue;
      }
      const part = await cacheToTake(c);
      if (part.why) await hold(c.path, [c], part.why);
      for (const x of part.take) if (!items.has(x.path)) items.set(x.path, { path: x.path, rule: 'session-idle-cache', why: `${x.what}, in a worker's temp folder ${after} (rebuildable)`, base: t, inSession: session });
    }
  };
  /**
   * The rebuildable bulk of a finished worker's folder (w2223: LothDesktop's clean-up freed 0 GB of 60 while 55 GB sat in four
   * finished workers' folders): every request it was on closed, so only the reopen hold keeps the folder (o.finished). Its clones
   * with nothing on no remote, Library copies and test output go too (finishedBulkIn), on the idle caches' clock: no write
   * for idleCacheHours, or for lowCacheSettleMinutes while disk is low (then a whole Library goes too: a finished worker
   * rebuilds nothing until a reopen). Unpushed work and evidence published nowhere else stay, and a repo with work is listed.
   */
  const finishedBulk = async (session: string, t: string) => {
    if (!within(session, root) || !finished.has(norm(session)) || live(session)) return;
    const quickOn = !!o.low && s.lowCacheSettleMinutes > 0;
    if (!s.idleCacheHours && !quickOn) return;
    if (await procMentioning(session)) return;
    const projectOpen = makeProjectOpen(await expandedProcs());
    const bulkLocalWork = o.localWhy ?? (o.repoCache ? (d: string, gone?: string) => o.repoCache!.check('local', d, () => localWorkWhy(d, 60_000, 0, gone), now) : undefined);
    const bulk = await finishedBulkIn(session, { published: o.published, localWork: bulkLocalWork, ignoredEvidence: o.ignoredEvidence, projectOpen, keepFiles: !finishedTold.has(norm(session)) });
    for (const k of bulk.keep) if (k.path !== session) listed.set(k.path, `in a finished worker's folder: ${k.why}`);
    if (!bulk.take.length) return;
    const ageCut = now - s.idleCacheHours * HOUR;
    const settleCut = now - s.lowCacheSettleMinutes * 60_000;
    const found: { path?: string; unreadable?: boolean } = {};
    const last = await newestWrite(session, quickOn ? Math.max(settleCut, ageCut) : ageCut, new Set(bulk.take.map((c) => norm(c.path))), ACTIVITY_BUDGET, found);
    let after: string;
    if (last === 'too-big') return hold(session, bulk.take, `its last write cannot be judged: more than ${ACTIVITY_BUDGET.toLocaleString('en-US')} entries outside its bulk`);
    if (s.idleCacheHours && last <= ageCut) after = `with no write for ${s.idleCacheHours} h`;
    else if (quickOn && last <= settleCut) after = `with no write for ${s.lowCacheSettleMinutes} min while disk is low`;
    else return hold(session, bulk.take, found.unreadable ? `a folder in it cannot be read (${found.path})` : `written ${agoText(now - last)} ago (${found.path})`);
    const g = sessionRelaxed(session, relaxed(t));
    for (const c of bulk.take) {
      if (items.has(c.path) || !within(c.path, root)) continue;
      const no = neverDelete(c.path, g);
      if (no) await hold(c.path, [c], no);
      else items.set(c.path, { path: c.path, rule: 'finished-session-bulk', why: `${c.what}, in a finished worker's temp folder (its requests closed) ${after} (rebuildable)`, base: t, inSession: session });
    }
  };
  /**
   * What a low pass kept and why (w1813: LothDesktop's ffa-409f9363 kept 15.6 GB with nothing in the log to say which check
   * held it): the caches of `at` (a session's folder, or one cache the guard or git holds), measured, once past heldMinBytes.
   */
  const hold = async (at: string, caches: IdleCache[], why: string) => {
    if (!o.low) return;
    let bytes = 0;
    for (const c of caches) bytes += await sizeOf(c.path, 300_000);
    if (bytes >= (o.heldMinBytes ?? 256 * 1024 ** 2)) held.push({ path: at, bytes, why: `${caches.length} rebuildable cache(s) kept: ${why}` });
  };
  /** Keep the newest `keepBuilds` entries of `dir`; the others go once idle for buildUntouchedHours. */
  const keepNewest = async (dir: string, base: string, rule: string, what: string) => {
    for (const e of (await newestFirst(dir)).slice(s.keepBuilds)) {
      await take(path.join(dir, e.name), base, rule, `${what} ${e.name.slice(0, 12)}, beyond the newest ${s.keepBuilds}, untouched for ${s.buildUntouchedHours} h (rebuildable)`, s.buildUntouchedHours * HOUR);
    }
  };

  const settleMs = o.floor ? FLOOR_SETTLE_MS : (s.lowCacheSettleMinutes || 15) * 60_000;
  const keptBig = async (p: string, why: string) => {
    if (!o.low || !fs.existsSync(p)) return;
    const bytes = await sizeOf(p, 300_000);
    if (bytes >= (o.heldMinBytes ?? 256 * 1024 ** 2)) held.push({ path: p, bytes, why });
  };
  // w5503: the ffu slots' targets are capped on the hourly pass too (the 'cargo-cap' scope), not only on the daily stale
  // pass or a low one: after #1148 deployed, LothDesktop's 05:34 UTC hourly pass on 2026-11-25 never looked at slot2-4
  // (25-35 GB each, 11-21 GB of it an idle incremental cache) because the rule ran only in the full plan.
  // w6044: the 'ffu-slots' scope, the first step of a pass, takes released slots' targets whole only (no running or resumable
  // holder, nothing running from the target): on a low pass once settled, without the cargo-graph sweep (up to five plans of
  // the whole target) or a size walk that the whole removal made moot; on any other pass once idle ffuSlotIdleDays. w8522: with
  // ffuFirstSweepMode warn or on, every other slot then gets the later step's verdicts here too (the stale-unit sweep, the trims
  // over the cap), so a restart that cuts the pass off in a slow step no longer leaves held slots growing; warn lists them.
  const firstOnly = o.scope === 'ffu-slots' || o.scope === 'ffu-slots-sweep';
  const firstSweep = o.scope === 'ffu-slots-sweep' && s.ffuFirstSweepMode !== 'off';
  // w8522: what the first step planned past its released-whole verdicts, the part warn mode only lists.
  const sweptFirst = new Set<string>();
  const ffuSlotTargets = async () => {
    // ---- ffu slots' cargo targets (w3764, machine/ffuSlots.ts): <install>/ffu-sandboxes/slot<N>/target, kept warm between
    // workers on purpose (a cold workspace test build costs minutes, a warm one seconds: docs/ffu-sandboxes.md). Only the target
    // is ever taken, never a slot's checkout (it may hold a worker's work) nor the shared clone. Nothing goes while cargo builds
    // in it (cargoTargetBusy: a cargo process, or a write within the settle time), nor while anything runs from the slot
    // (runsFromDir, w6240: a command line naming the target or the slot, an executable in the target, a working folder in the
    // slot, its checkout included; unreadable processes keep it). w4258 let the sweep run beside a long test binary; biscuit
    // slot4 lost 62 of 257 test binaries that way to a test runner whose argv named neither. The sweep's roots keep the newest
    // test binary and bin of each name in deps/ (cargoGraphSweep.ts), whatever the window. Then:
    // - a slot no running or resumable worker holds, nothing running from it, untouched ffuSlotIdleDays: the whole target;
    // - on every pass, the stale units: what no workspace unit built within ffuSlotKeepHours of the newest one uses, and
    //   superseded object files (server/cargoGraphSweep.ts, w4258); over ffuSlotTargetCapGB or on a low pass the window narrows to
    //   24, 6, 1 h and 15 min, weighed without an idle incremental cache the w5499 trim takes anyway (w5503); a released slot (no
    //   running or resumable holder, nothing running from it) starts at ffuSlotReleasedKeepHours (w5503);
    // - still over the cap: its debug/incremental (a rebuild after an edit: 30 s whole, 52 s without it, w3426), and the whole
    //   target only when no worker holds the slot and nothing runs from it;
    // - a low pass: debug/incremental of a held target, the whole target of one no running or resumable worker holds.
    const ffuBase = path.join(root, FFU_SLOTS_DIR);
    const ffuState = o.floor ? await slotsOrNoneAsync(root) : (await fs.promises.access(ffuBase).then(() => true, () => false)) ? await readSlotStateAsync(root) : { slots: [] };
    const holderUp = (holder: string | undefined) => ffuHolderUp(holder, o.guard);
    // w10337: a clone or worktree someone made inside a target is not build output: work in it that no remote has keeps the folder.
    const workSeen = new Map<string, Promise<{ repos: string[]; unread?: string; why?: string }>>();
    const workOf = (dir: string) => {
      const look = async () => {
        const { repos, unread } = await reposUnder(dir);
        const mine: string[] = [];
        let why: string | undefined;
        for (const { repo } of repos) {
          if (await emptyRepo(repo)) continue;
          const work = await localWork(repo, dir);
          if (!work) continue;
          mine.push(repo);
          why ??= `a git repo in it holds work no remote has, or could not be judged (${repo}${typeof work === 'string' ? `: ${work}` : ''})`;
        }
        if (unread) why ??= `a git repo in it may hold work: not every folder in it could be searched (${unread})`;
        return { repos: mine, unread, why };
      };
      if (!workSeen.has(dir)) workSeen.set(dir, look());
      return workSeen.get(dir)!;
    };
    const workInside = async (dir: string) => (await workOf(dir)).why;
    // Every other thing the slot rules take of a target (stray ones whole, a sweep's members, an incremental cache, a nested
    // target) goes without the folders such a repo lies in.
    const keepSlotWork = async () => {
      for (const [p, it] of [...items]) {
        if (!it.rule.startsWith('ffu-slot-') || !within(p, ffuBase)) continue;
        const [id, a] = path.relative(ffuBase, p).split(path.sep);
        if (!id || !a) continue;
        const top = a.toLowerCase() === 'ffu' ? path.join(ffuBase, id, 'ffu', 'target') : path.join(ffuBase, id, a);
        const work = await workOf(top);
        if (!work.why) continue;
        const stays = async (q: string) => work.repos.some((r) => within(r, q) || within(q, r)) || (!!work.unread && !!(await workInside(q)));
        if (it.members) {
          const go: string[] = [];
          for (const m of it.members) if (!(await stays(m))) go.push(m);
          if (go.length) {
            it.members = go;
            if (it.recheck) it.recheck = it.recheck.filter((m) => go.includes(m));
            it.why += `; ${work.why}: that stays`;
            continue;
          }
        } else if (!(await stays(p))) continue;
        items.delete(p);
        sweptFirst.delete(p);
        if (o.heldMinBytes !== Infinity && !held.some((h) => h.path === top)) held.push({ path: p, bytes: await sizeOf(p), why: `an ffu slot's cargo output kept: ${work.why}` });
      }
    };
    // w8942: above the critical line a released target is trimmed, not taken whole; one still over the cap after its trims stays
    // whole only if it is the machine's most recently written slot target (read once, when first asked).
    const trimMode = s.ffuSlotLowMode === 'trim' && !o.critical;
    // An untagged one (w10337) counts when it is removed too, and for its own verdict in warn mode, so that says what `on` would do.
    const warmestRead = new Map<boolean, Promise<string | undefined>>();
    const warmest = (untagged: boolean) => {
      const read = warmestRead.get(untagged) ?? (async () => {
        let best: string | undefined;
        let at = -Infinity;
        for (const d of await children(ffuBase)) {
          const t = path.join(ffuBase, d.name, 'target');
          if (!d.isDirectory() || !/^slot\d+$/.test(d.name) || !(isCargoTarget(t) || (untagged && isSlotCargoTarget(t)))) continue;
          const w = await newestTopWrite(t);
          if (w > at) [best, at] = [d.name, w];
        }
        return best;
      })();
      warmestRead.set(untagged, read);
      return read;
    };
    // w5796: a cargo target inside a slot's checkout (ffu/target) is a build that missed the slot's own target: a build run with
    // its working folder outside the slot (cargo reads .cargo/config.toml from the working folder up, not from the manifest's),
    // or a script that named $repo/target/<dir> itself (ffu's check_snapshot_compat.sh, rolling_deploy.sh and sim_switch.sh
    // before ffu PR #1154). LothDesktop, 2026-11-25: 828 MB to 1.9 GB in three held slots, two of them untouched for 9 days,
    // which no rule took (ff-leftovers check judged it, the daemon never looked). It goes whole once no build runs in it and
    // nothing in it was written for ffuSlotKeepHours, held slot or not (the next such build rebuilds it), or after the settle
    // time in a slot no running or resumable worker holds.
    const strayInTreeTarget = async (slot: string, id: string) => {
      const stray = path.join(slot, 'ffu', 'target');
      if (items.has(stray) || !fs.existsSync(stray) || !(isCargoTarget(stray) || strayCargoOutput(slot))) return;
      const eps = await expandedProcs();
      const runners = await cargoTargetRunners(stray, eps);
      if (runners.length || (await cargoTargetBusy(stray, path.join(slot, 'ffu'), eps, Infinity, now, runners)) || neverDelete(stray, o.guard)) return;
      if (await runsFromDir(stray, stray, eps, await places())) return;
      const newest = await newestTopWrite(stray);
      const held = holderUp(ffuState.slots.find((x) => x.id === id)?.holder);
      const keepMs = held ? s.ffuSlotKeepHours * HOUR : settleMs;
      if (!s.ffuSlotKeepHours || newest > now - keepMs) return;
      const bytes = await sizeOf(stray);
      items.set(stray, {
        path: stray,
        rule: 'ffu-slot-target',
        why: `a cargo target inside ffu ${id}'s checkout (ffu/target, ${(bytes / GB).toFixed(1)} GB), a build that missed the slot's own target; no build runs in it and nothing in it was written for ${agoText(now - newest)}${held ? ` (over ffuSlotKeepHours, ${s.ffuSlotKeepHours} h, in a held slot)` : ', in a slot no running or resumable worker holds'}; rebuildable (w5796)`,
        base: slot,
      });
    };
    // w10356: the nested targets something uses, said below: a pass that left them in silence read as one that had none.
    const nestedKept: { target: string; path: string; why: string }[] = [];
    // w10356: the unused nested targets of one slot's target, by path with their size and why.
    const nestedOf = async (target: string, id: string) => {
      const out = new Map<string, { bytes: number; why: string }>();
      if (!o.low || s.ffuNestedTargetMode === 'off' || (firstOnly && !firstSweep)) return out;
      // A renamed copy whose delete was cut short, or that could not be put back, goes too, with or without its tag.
      const copies = (await children(target)).filter((e) => e.isDirectory() && hasCleanSuffix(e.name) && (NESTED_TARGETS as readonly string[]).includes(withoutCleanSuffix(e.name))).map((e) => e.name);
      for (const name of [...NESTED_TARGETS, ...copies]) {
        const p = path.join(target, name);
        if (items.has(p) || (!isCargoTarget(p) && !copies.includes(name)) || neverDelete(p, o.guard) || (await linkOnPath(root, p, true))) continue;
        const busy = await nestedTargetBusy(p, await expandedProcs(), await places(), s.ffuNestedSettleMinutes * 60_000, now);
        if (busy) {
          nestedKept.push({ target, path: p, why: `an ffu slot's nested cargo target ${name} kept: ${busy}` });
          continue;
        }
        const bytes = await sizeOf(p);
        out.set(p, { bytes, why: `ffu ${id}'s nested cargo target ${name} (${(bytes / GB).toFixed(1)} GB), the disk is low, no process uses it and nothing in it was written for ${agoText(now - (await newestTopWrite(p)))}; ffu's check script rebuilds it at its next run (w10356)` });
      }
      return out;
    };
    const nested = new Map<string, Map<string, { bytes: number; why: string }>>();
    const untaggedWarn = new Set<string>();
    for (const e of await children(ffuBase)) {
      if (!e.isDirectory() || !/^slot\d+$/.test(e.name)) continue;
      if (o.scope === 'ffu-busy-retry' && !(o.slots ?? []).includes(e.name)) continue;
      const slot = path.join(ffuBase, e.name);
      // The first step takes the slots' own targets only: a stray ffu/target or sibling target-* may be in a held slot (review of #1358).
      if (!firstOnly) {
        await strayInTreeTarget(slot, e.name);
        // w10361: target.gone-* folders (already renamed aside for deletion by setTargetAside) are judged by processes
        // using that target.gone-* folder itself, never by processes using the live slot or slot/target.
        for (const ch of await children(slot)) {
          if (!ch.isDirectory() || ch.isSymbolicLink()) continue;
          const gone = path.join(slot, ch.name);
          if (items.has(gone) || !(await isGoneSlotTargetAsync(gone))) continue;
          const eps = await expandedProcs();
          if (neverDelete(gone, o.guard)) continue;
          if (await runsFromDir(gone, gone, eps, await places())) continue;
          if (await linkOnPath(root, gone, true)) continue;
          const newest = await newestTopWrite(gone);
          if (!newest || newest > now - settleMs || goneSlotTargetFresh(gone, now, settleMs)) continue;
          const work = await workInside(gone);
          if (work) {
            if (o.heldMinBytes !== Infinity) held.push({ path: gone, bytes: await sizeOf(gone), why: `an ffu slot's set-aside target kept: ${work}` });
            continue;
          }
          const bytes = await sizeOf(gone);
          items.set(gone, {
            path: gone,
            rule: 'ffu-slot-gone-target',
            why: `a renamed-for-deletion target inside ffu ${e.name} (${ch.name}, ${(bytes / GB).toFixed(1)} GB); no process uses ${ch.name} itself and nothing written for ${agoText(now - newest)} (w10361)`,
            base: slot,
          });
        }
        // w9542/w9544: stray sibling cargo targets inside an ffu slot (e.g. slot4/target-mine with CACHEDIR.TAG).
        if (s.deadLeftoversMode !== 'off') {
          for (const ch of await children(slot)) {
            if (!ch.isDirectory() || ch.isSymbolicLink()) continue;
            const stray = path.join(slot, ch.name);
            if (items.has(stray) || !(await isStraySlotCargoTargetAsync(stray))) continue;
            const eps = await expandedProcs();
            const runners = await cargoTargetRunners(stray, eps);
            if (runners.length || (await cargoTargetBusy(stray, slot, eps, Infinity, now, runners)) || neverDelete(stray, o.guard)) continue;
            if (await runsFromDir(stray, stray, eps, await places())) continue;
            if (await linkOnPath(root, stray, true)) continue;
            const newest = await newestTopWrite(stray);
            const holder = ffuState.slots.find((x) => x.id === e.name)?.holder;
            if (holder && o.guard.workerTemps && !o.guard.workerTemps.known(holder)) continue;
            const isHeld = holderUp(holder);
            const keepMs = isHeld ? s.strayTargetHours * HOUR : settleMs;
            if (!newest || newest > now - keepMs) continue;
            const bytes = await sizeOf(stray);
            const why = `a stray cargo target inside ffu ${e.name} (${ch.name}, ${(bytes / GB).toFixed(1)} GB, CACHEDIR.TAG, not target/); no build runs in it and nothing written for ${agoText(now - newest)} (w9542/w9544)`;
            if (s.deadLeftoversMode === 'warn') listed.set(stray, `warn-only (deadLeftoversMode warn, w9544): would take ${why}`);
            else items.set(stray, { path: stray, rule: 'ffu-slot-stray-target', why, base: slot });
          }
        }
      }
      const target = path.join(slot, 'target');
      if (items.has(target)) continue;
      if (!isCargoTarget(target)) {
        if (s.ffuUntaggedTargetMode === 'off' || !isSlotCargoTarget(target)) {
          // w10337: said, so a big folder no rule may judge is not missing from the log (m3 slot1, 2026-12-25).
          if (o.low && (!firstOnly || firstSweep || o.floor) && o.heldMinBytes !== Infinity && fs.existsSync(target)) {
            const bytes = await sizeOf(target, 300_000);
            if (bytes >= (o.heldMinBytes ?? 256 * 1024 ** 2)) held.push({ path: target, bytes, why: `an ffu slot's target kept: it has no CACHEDIR.TAG written by cargo${s.ffuUntaggedTargetMode === 'off' ? ' (ffuUntaggedTargetMode off, w10337)' : ' and nothing else cargo leaves at its top'}` });
          }
          continue;
        }
        if (s.ffuUntaggedTargetMode === 'warn') untaggedWarn.add(target);
      }
      const countUntagged = s.ffuUntaggedTargetMode === 'on' || untaggedWarn.has(target);
      const own = await nestedOf(target, e.name);
      if (s.ffuNestedTargetMode === 'on') nested.set(target, own);
      else for (const [p, n] of own) listed.set(p, `warn-only (ffuNestedTargetMode warn, w10356): would take ${n.why}`);
      const gbs = (b: number) => `${(b / GB).toFixed(1)} GB`;
      const eps = await expandedProcs();
      const runners = await cargoTargetRunners(target, eps);
      const cap = s.ffuSlotTargetCapGB * GB;
      // Kept whole: said on every pass once over the cap, not only on a low one (w4258: LothDesktop's 03:29 pass on 2026-11-15
      // kept all four slot targets, 71 GB, without a line saying why).
      const keptSlot = async (why: string) => {
        if (!o.low && !cap) return;
        const b = await sizeOf(target, 300_000);
        o.ffuSized?.(e.name, b);
        if (o.low ? b >= (o.heldMinBytes ?? 256 * 1024 ** 2) : b > cap) held.push({ path: target, bytes: b, why: `an ffu slot's cargo target kept: ${why}` });
      };
      // Only a build in it stops the sweep (since: Infinity reads processes only). A recent write does not: a slot in steady use
      // is written every few minutes, which kept the sweep off every used slot (w4258); the sweep spares units written within
      // the settle time, and the trims and whole removals below still wait for it.
      const busy = await cargoTargetBusy(target, path.join(slot, 'ffu'), eps, Infinity, now, runners);
      const no = busy ?? neverDelete(target, o.guard);
      if (no) {
        if (!firstOnly || firstSweep) await keptSlot(no);
        continue;
      }
      // w6240: anything running from the slot keeps its whole target (no sweep, no trim): the test executables a run is about
      // to start are files no unit graph can see in use.
      const runs = await runsFromDir(target, slot, eps, await places());
      if (runs) {
        if (!firstOnly || firstSweep) await keptSlot(runs);
        continue;
      }
      // w8597 (seventh review): a slot freed while others waited and not yet taken counts as its old holder's: a trim there would
      // change the target times the slot rules read as its use, and its warm target waits for the next taker
      const rec = ffuState.slots.find((x) => x.id === e.name);
      const holder = o.floor ? floorOwner(rec) : rec?.holder ?? (rec?.freedContended ? rec?.freedFrom : undefined);
      const holding = holderUp(holder) ? `held by running or resumable worker ${holder}` : undefined;
      const running = runners.length ? `${runners.length === 1 ? 'a program runs' : `${runners.length} programs run`} from it (pid ${runners[0].pid}: ${runners[0].cmd.slice(0, 120)})` : undefined;
      if (firstOnly && !firstSweep && (holding || running)) continue;
      // w10337: what cannot be read or is not said yet is no proof that a slot is free.
      if (o.floor && (!eps?.length || !rec || o.guard.waitersUnknown || (await linkOnPath(root, target, false)))) continue;
      const slotSettleMs = o.floor ? floorSettleMs(rec) : settleMs;
      const newest = o.floor ? floorLastUse(await newestTopWrite(target), rec) : await newestTopWrite(target);
      const recent = newest > now - slotSettleMs ? `${o.floor ? 'written or released' : 'written'} ${agoText(now - newest)} ago, within the settle time` : undefined;
      const kept = holding ?? running ?? recent;
      // w6044: the first step takes a released target whole only, on a low pass once settled, on any other pass once idle
      // ffuSlotIdleDays (the rule below's first verdict). Its sweeps and over-cap verdicts stay with the later cap or stale step,
      // which would plan them again in the same pass (review of #1353). The slot's mark rides the item for ffuSlotBusyNow.
      // w8522: in the second part (scope 'ffu-slots-sweep', firstSweep), planned after the first part's removal, these whole
      // verdicts are dropped (they are the first part's) and a slot not taken whole goes on to the sweep below; its items carry no mark (ffuSlotBusyNow
      // refuses a marked item whose holder runs), only the re-check every ffu slot item gets (a program running from it).
      const keptForWork = async (work: string) => {
        const why = `an ffu slot's cargo target kept: ${work}`;
        if (o.heldMinBytes !== Infinity && !held.some((h) => h.path === target && h.why === why)) held.push({ path: target, bytes: await sizeOf(target), why });
      };
      if (firstOnly) {
        const ffuSlot = { id: e.name, mark: ffuSlotMark(ffuState.slots.find((x) => x.id === e.name)), ...(o.floor ? { strict: true as const } : {}) };
        const whose = holder ? `its holder ${holder} neither runs nor can resume` : 'no worker holds the slot';
        if (kept) {
          // w10337: said in the pass's log: a released slot under the cap was kept without a word (m3 slot3, 2026-12-23).
          if (o.floor && kept === recent && o.heldMinBytes !== Infinity) await keptSlot(kept);
          if (!firstSweep) continue;
        } else if (o.low && !trimMode && !(o.aboveFfuFloor && !o.critical)) items.set(target, { path: target, rule: 'ffu-slot-target', why: `ffu ${e.name}'s cargo target, the disk is ${o.critical ? 'critically low' : 'low'}, ${whose}, nothing runs from it and nothing in it was written for ${slotSettleMs / 60_000} min; taken first in the pass (w6044); the next build in the slot rebuilds it`, base: slot, ffuSlot });
        else if (now - newest > s.ffuSlotIdleDays * DAY) items.set(target, { path: target, rule: 'ffu-slot-target', why: `ffu ${e.name}'s cargo target, ${whose}, nothing runs from it and nothing in it was written for ${s.ffuSlotIdleDays} days; taken first in the pass (w6044); the next build in the slot rebuilds it`, base: slot, ffuSlot });
        if (items.has(target)) {
          const work = await workInside(target);
          if (!work) continue;
          items.delete(target); // the sweep below still takes its stale units
          await keptForWork(work);
        }
        if (!firstSweep) continue;
      }
      // Without the nested targets that go in this pass, so they never cost a released slot its warm target at the cap.
      const bytes = (await sizeOf(target)) - [...(nested.get(target)?.values() ?? [])].reduce((sum, n) => sum + n.bytes, 0);
      o.ffuSized?.(e.name, bytes);
      const incremental = path.join(target, 'debug', 'incremental');
      const inc = await sizeOf(incremental);
      // w8522: a whole target carries the slot's mark, so one taken between the plan and its delete stays (w10337: in every pass,
      // not only the first step).
      const whole = async (why: string): Promise<boolean> => {
        const work = await workInside(target);
        if (work) {
          await keptForWork(work);
          return false;
        }
        items.set(target, { path: target, rule: 'ffu-slot-target', why: `ffu ${e.name}'s cargo target (${gbs(bytes)}), ${why}; the next build in the slot rebuilds it`, base: slot, ffuSlot: { id: e.name, mark: ffuSlotMark(ffuState.slots.find((x) => x.id === e.name)) } });
        if (firstOnly) sweptFirst.add(target);
        return true;
      };
      let trimmed = false;
      const trim = (why: string) => {
        if (inc <= 0 || trimmed) return;
        trimmed = true;
        const text = `the incremental cache of ffu ${e.name}'s cargo target (${gbs(inc)} of ${gbs(bytes)}), ${why} (rebuildable)`;
        // w5503: beside a sweep of the same target the cache joins the sweep's members: an item inside another is dropped from
        // the plan (the within() pass at its end), which kept a swept slot's incremental cache on every pass.
        const sweep = items.get(target);
        if (sweep?.members) {
          sweep.members = [...sweep.members.filter((m) => !within(m, incremental)), incremental];
          sweep.why += `; and ${text}`;
        } else items.set(incremental, { path: incremental, rule: 'ffu-slot-target', why: text, base: slot });
        if (firstOnly) sweptFirst.add(sweep?.members ? target : incremental);
      };
      const idleFor = now - newest;
      if (!kept && idleFor > s.ffuSlotIdleDays * DAY) {
        if (await whole(`no running or resumable worker holds the slot and nothing in it was written for ${s.ffuSlotIdleDays} days`)) continue;
      }
      let swept = { bytes: 0, incrementalBytes: 0 };
      // w5503: an incremental cache no build wrote for the settle time goes on this pass anyway (the w5499 trim below), so
      // the cap is weighed without it: a slot whose 14 GB of incremental took it over no longer loses warm units to a 1 h window.
      const incIdle = inc > 0 && (await newestTopWrite(incremental)) <= now - settleMs ? inc : 0;
      const leaf = await idleLeafDirs(target, settleMs, now);
      const released = !holding && !running;
      if (s.ffuSlotKeepHours > 0) {
        const first = released && s.ffuSlotReleasedKeepHours > 0 ? Math.min(s.ffuSlotKeepHours, s.ffuSlotReleasedKeepHours) : s.ffuSlotKeepHours;
        const windows = [...new Set([first, 24, 6, 1, 0.25].filter((h) => h <= first))];
        let plan: CargoSweep | undefined;
        let hours = windows[0];
        for (const h of windows) {
          plan = await planCargoSweep(target, { keepHours: h, pinned: runners.map((r) => r.cmd), settleMs, now });
          hours = h;
          const after = bytes - plan.bytes - Math.max(0, incIdle - plan.incrementalBytes) - leaf.bytes;
          // w8942: a released target on a low pass above the critical line narrows only until it fits the cap.
          if ((!o.low || (trimMode && (released || o.aboveFfuFloor))) && !(cap && after > cap)) break;
        }
        const rawMembers = plan?.paths ?? [];
        const deduped = leaf.paths.length ? [...rawMembers.filter((p) => !leaf.paths.some((d) => within(p, d))), ...leaf.paths] : rawMembers;
        const leafExtraBytes = leaf.paths.length ? leaf.bytes : 0;
        const totalPlanBytes = (plan?.bytes ?? 0) + leafExtraBytes;
        if (deduped.length) {
          swept = { bytes: totalPlanBytes, incrementalBytes: plan?.incrementalBytes ?? 0 };
          const units = rawMembers.length - (plan?.objects ?? 0);
          const leafNote = leaf.paths.length ? `, ${leaf.paths.length} idle examples/hot-reload dir(s) (${gbs(leaf.bytes)})` : '';
          items.set(target, {
            path: target,
            rule: 'ffu-slot-target',
            why: `stale build output in ffu ${e.name}'s cargo target (${gbs(totalPlanBytes)} of ${gbs(bytes)}): ${units} entries of units no workspace build of the last ${hours < 1 ? `${hours * 60} min` : `${hours} h`}${released && hours === first && first < s.ffuSlotKeepHours ? ' before its last worker released it' : ''} uses${plan?.objects ? `, ${plan.objects} superseded object files` : ''}${leafNote}; ${plan?.live ?? 0} of ${plan?.units ?? 0} units stay${kept ? ` (${kept})` : ''}`,
            base: slot,
            members: deduped,
          });
          if (firstOnly) sweptFirst.add(target);
        }
      }
      const left = bytes - swept.bytes;
      const incLeft = Math.max(0, inc - swept.incrementalBytes);
      if (recent) {
        if (cap && left - Math.max(0, incIdle - swept.incrementalBytes) > cap) await keptSlot(`over the ${s.ffuSlotTargetCapGB} GB cap after its stale units, ${[holding, running, recent].filter(Boolean).join(', ')}`);
      } else if (cap && left > cap) {
        if (left - incLeft <= cap || kept) trim(`over the ${s.ffuSlotTargetCapGB} GB slot cap after its stale units, with no cargo process and no write for ${settleMs / 60_000} min${kept ? ` (${kept})` : ''}`);
        else if (trimMode && (await warmest(countUntagged)) === e.name) {
          trim(`over the ${s.ffuSlotTargetCapGB} GB slot cap after its stale units; the rest is kept as the machine's one warm ffu target, its most recently written (w8942)`);
          await keptSlot(`over the ${s.ffuSlotTargetCapGB} GB cap after its stale units and incremental cache, kept as the machine's one warm ffu target (w8942)`);
        } else await whole(`over the ${s.ffuSlotTargetCapGB} GB slot cap even without its stale units and incremental cache, no worker holds the slot, and nothing was written for ${settleMs / 60_000} min${trimMode ? `; another slot's target (${await warmest(countUntagged)}) is the machine's warm one (w8942)` : ''}`);
        if (kept && left - incLeft > cap) await keptBig(target, `an ffu slot's cargo target over the ${s.ffuSlotTargetCapGB} GB cap kept whole: ${kept}`);
      } else if (o.low) {
        if (!kept && trimMode) trim(`the disk is low, no running or resumable worker holds the slot, and nothing in it was written for ${settleMs / 60_000} min; the rest, under the ${s.ffuSlotTargetCapGB} GB cap, stays warm (w8942)`);
        else if (!kept) await whole(`the disk is ${o.critical ? 'critically low' : 'low'}, no running or resumable worker holds the slot, and nothing in it was written for ${settleMs / 60_000} min`);
        else trim(`the disk is low and nothing in it was written for ${settleMs / 60_000} min (${kept})`);
      }
      // w11872 (superseding w5499's held-slot trim): slots now build non-sim dev/test crates incrementally
      // (machine/ffuSlots.ts writeSlotCargoConfig), so a held slot under the cap keeps its live debug/incremental
      // while stale units inside it are still swept by planCargoSweep. An unheld slot's idle debug/incremental
      // still goes after the settle time (the next holder builds on another branch and takeSweep drops it anyway),
      // and held slots still shed debug/incremental when over ffuSlotTargetCapGB or on a low-disk pass (above).
      const wholeTaken = items.has(target) && !items.get(target)!.members;
      if (incLeft > 0 && !wholeTaken && !trimmed && incIdle > 0 && !kept) {
        trim(`no worker holds the slot and no build has written it for ${settleMs / 60_000} min (w11872)`);
      }
    }
    for (const k of nestedKept) {
      // Beside its slot's own kept line it joins that line, so its size is not counted twice.
      const slotLine = held.find((h) => h.path === k.target);
      if (slotLine) slotLine.why += `; ${k.why}`;
      else {
        const bytes = await sizeOf(k.path);
        if (bytes >= (o.heldMinBytes ?? 256 * 1024 ** 2)) held.push({ path: k.path, bytes, why: k.why });
      }
    }
    // w10356: each nested target as an item of its own, so it goes though the rest of a busy slot stays. Beside a sweep of the
    // same target it joins the sweep's members (an item inside another is dropped from the plan); a target taken whole has it.
    for (const [target, own] of nested) {
      if (!own.size) continue;
      const it = items.get(target);
      if (it && !it.members) continue;
      if (it?.members) {
        it.members = [...it.members.filter((m) => ![...own.keys()].some((p) => within(m, p))), ...own.keys()];
        it.recheck = [...own.keys()];
        it.why += `; and ${[...own.values()].map((n) => n.why).join('; and ')}`;
        continue;
      }
      for (const [p, n] of own) {
        items.set(p, { path: p, rule: 'ffu-slot-nested-target', why: n.why, base: path.dirname(target) });
        if (firstOnly) sweptFirst.add(p);
      }
    }
    await keepSlotWork();
    // w10337: in warn mode nothing of an untagged target goes: what the rules above planned there is listed.
    for (const target of untaggedWarn) {
      // What the rules kept of it says so too: the low-disk notice counts no unjudged target as a warm cache (describeShortfall).
      for (const h of held) if (within(h.path, target)) h.why += '; warn-only (ffuUntaggedTargetMode warn, w10337)';
      for (const [p, it] of [...items]) {
        if (!within(p, target)) continue;
        items.delete(p);
        sweptFirst.delete(p);
        const would = `warn-only (ffuUntaggedTargetMode warn, w10337): cargo wrote no CACHEDIR.TAG at its top; would take ${it.why}`;
        listed.set(p, would);
        // The floor step's log names only what was kept.
        if (o.floor && o.heldMinBytes !== Infinity) held.push({ path: p, bytes: await sizeOf(p, 300_000), why: `an ffu slot's cargo target kept: ${would}` });
      }
    }
  };

  // ---- FFU runners' job folders (w3502): <install>/ffu-runners/<runner>/_work, which the actions-work rule (server/cleanup.ts,
  // actions-runner* under home or a drive root) never matched. A job recreates them (a cold cargo build costs minutes), so they
  // go only while that runner runs no job: once untouched runnerWorkDays, or lowCacheSettleMinutes in a low pass. _tool and
  // _actions stay, as in actions-work.
  // w6291: an active runner is never runnerWorkDays untouched, so its cargo target (`_work/ffu/ffu/target`, 19.8 GB on
  // ffu-lothdesktop-1, measured 2026-11-27) had no cap until a low pass took the whole job folder. While no job runs and the disk
  // is not low, its targets (`_work/<entry>/target`, `_work/<entry>/<child>/target`) get the ffu slots' rule: the stale units
  // (cargoGraphSweep.ts) at runnerTargetKeepHours, the window narrowing only while over runnerTargetCapGB, then the whole target
  // over the cap once settled. Mode 'warn' (the default) plans nothing: it lists what 'on' would take and counts the units a later
  // pass found live again (runnerWarnFile), the measure of "zero misses" before enforcement flips the default.
  // w8507: a low pass that is not critical runs the same sweep on an idle runner (`low`, runnerLowMode 'prune') at
  // runnerLowKeepHours instead of taking the whole job folder, whatever runnerTargetMode says for a tagged target (an untagged one goes by it, w8825); `listOnly` is the low first
  // step in runnerFirstMode 'warn'. Defined before runnerJobs, which the first step's scope runs before the rest of the plan.
  const warn = s.runnerTargetMode === 'warn';
  const runnerWarn = warn ? readRunnerWarn(o.runnerWarnFile) : {};
  let warnDirty = false;
  const runnerTargets = async (runner: string, name: string, work: string, entries: fs.Dirent[], low = false, listOnly = false) => {
    const found: string[] = [];
    for (const e of entries) {
      const entry = path.join(work, e.name);
      // The runner's own folders (_temp, _PipelineMapping) hold no job's target; an entry planned whole goes with its target.
      if (!e.isDirectory() || e.name.startsWith('_') || items.has(entry)) continue;
      found.push(path.join(entry, 'target'));
      for (const c of await children(entry)) if (c.isDirectory()) found.push(path.join(entry, c.name, 'target'));
    }
    const gbs = (b: number) => `${(b / GB).toFixed(1)} GB`;
    const cap = s.runnerTargetCapGB * GB;
    const keep = low ? s.runnerLowKeepHours : s.runnerTargetKeepHours;
    const warnHere = low ? listOnly : warn;
    for (const target of found) {
      // w8741: a runner's target also counts by cargo's .rustc_info.json (isRunnerCargoTarget): no real runner's target has the
      // tag (w8822 biscuit, w8823 LothDesktop, 2026-12-07). w8825: so the low prune (w8507) saw none of them. It takes a tagged
      // target as before; one known only by .rustc_info.json goes by runnerTargetMode, the per-machine switch of the same
      // recognition between jobs: 'off' skips it (the rule before w8825), 'warn' lists what the low prune would take, 'on' takes it.
      if (items.has(target) || !isRunnerCargoTarget(target) || neverDelete(target, relaxed(runner))) continue;
      const untagged = low && !isCargoTarget(target);
      if (untagged && s.runnerTargetMode === 'off') continue;
      const untaggedWarn = untagged && s.runnerTargetMode === 'warn';
      // Review w6301 of #1427: a junction on the way to the target, or inside it, led the removal outside the install folder.
      const link = await linkOnPath(root, target, true);
      if (link) {
        listed.set(target, `refused (w6291): FFU runner ${name}'s cargo target is never swept through a link or junction: ${link}`);
        continue;
      }
      const bytes = await sizeOf(target);
      const leaf = await idleLeafDirs(target, settleMs, now);
      let sweep: CargoSweep | undefined;
      let hours = 0;
      if (keep > 0) {
        for (const h of [...new Set([keep, 24, 6, 1, 0.25].filter((x) => x <= keep))]) {
          sweep = await planCargoSweep(target, { keepHours: h, settleMs, now });
          hours = h;
          if (!(cap && bytes - sweep.bytes - leaf.bytes > cap)) break;
        }
      }
      // The warn period's count: a unit the last warn plan would have swept that is still on disk and no longer stale at that
      // plan's window was used by a build since (or written within the settle time): a miss.
      let tail = '';
      if (warn && !low && o.runnerWarnFile) {
        const rec = runnerWarn[target];
        let { checks, misses, missedUnits } = rec ?? { checks: 0, misses: 0, missedUnits: [] as string[] };
        if (rec?.units.length) {
          const again = sweep && rec.keepHours === hours ? sweep : await planCargoSweep(target, { keepHours: rec.keepHours, settleMs, now });
          const staleNow = new Set(sweptUnits(again).map((k) => k.slice(-16)));
          const onDisk = await cargoUnitHashes(target);
          const missed = rec.units.filter((k) => onDisk.has(k.slice(-16)) && !staleNow.has(k.slice(-16)));
          checks++;
          misses += missed.length;
          missedUnits = [...missedUnits, ...missed].slice(-MISSED_KEPT);
        }
        runnerWarn[target] = { at: new Date(now).toISOString(), keepHours: hours, units: sweep ? sweptUnits(sweep) : [], checks, misses, missedUnits };
        warnDirty = true;
        tail = `; misses so far: ${misses} in ${checks} checks`;
      }
      const rawStale = sweep?.paths ?? [];
      const dedupedRunner = leaf.paths.length ? [...rawStale.filter((p) => !leaf.paths.some((d) => within(p, d))), ...leaf.paths] : rawStale;
      const staleBytes = (sweep?.bytes ?? 0) + leaf.bytes;
      const left = bytes - staleBytes;
      let why: string | undefined;
      let members: string[] | undefined;
      if (dedupedRunner.length) {
        members = dedupedRunner;
        const leafNote = leaf.paths.length ? `, ${leaf.paths.length} idle examples/hot-reload dir(s) (${gbs(leaf.bytes)})` : '';
        why = `stale build output in FFU runner ${name}'s cargo target (${gbs(staleBytes)} of ${gbs(bytes)}): ${rawStale.length - (sweep?.objects ?? 0)} entries of units no workspace build of the last ${hours < 1 ? `${hours * 60} min` : `${hours} h`} uses${sweep?.objects ? `, ${sweep.objects} superseded object files` : ''}${leafNote}; ${sweep?.live ?? 0} of ${sweep?.units ?? 0} units stay; the next job rebuilds only those (w6291)`;
      }
      if (cap && left > cap && (await newestTopWrite(target)) <= now - settleMs) {
        members = undefined;
        why = `FFU runner ${name}'s cargo target (${gbs(bytes)}) is over the ${s.runnerTargetCapGB} GB runner cap${dedupedRunner.length ? ` even without its ${gbs(staleBytes)} of stale units` : ''}, no job runs and nothing in it was written for ${settleMs / 60_000} min; the next job rebuilds it cold (w6291)`;
      }
      if (!why) continue;
      if (untaggedWarn) listed.set(target, `warn-only (runnerTargetMode warn, w8825): the low prune would take ${why}`);
      else if (warnHere) listed.set(target, low ? `warn-only (runnerFirstMode warn, w8507): the low first step would take ${why}` : `warn-only (runnerTargetMode warn, w6291): would take ${why}${tail}`);
      else items.set(target, { path: target, rule: 'ffu-runner-target', why, base: runner, runner, ...(members ? { members } : {}) });
    }
  };
  /**
   * w10361: individual entries inside `<runner>/_work/_temp/` that predate the current job (with a safety margin) and that
   * nothing uses, even while Runner.Worker runs a job. Controlled by `runnerTempMode` ('off' | 'warn' | 'on').
   */
  const runnerTempEntries = async (runner: string, name: string, work: string) => {
    if (s.runnerTempMode === 'off') return;
    const tempDir = path.join(work, '_temp');
    if (items.has(tempDir) || !fs.existsSync(tempDir) || (await isLinkAsync(tempDir))) return;
    const minAge = o.low ? settleMs : RUNNER_TEMP_IDLE_AGE_MS;
    const cut = runnerTempCutoff(runner, o.procs, now, minAge, o.runnerLog);
    if ('skip' in cut) return;
    const eps = await expandedProcs();
    const where = await places();
    for (const e of await children(tempDir)) {
      if (e.isSymbolicLink() || RUNNER_TEMP_INTERNAL.test(e.name)) continue;
      const p = path.join(tempDir, e.name);
      if (items.has(p) || (await isLinkAsync(p)) || neverDelete(p, relaxed(runner))) continue;
      if (await runsFromDir(p, p, eps, where)) continue;
      if (await linkOnPath(root, p, e.isDirectory())) continue;
      const newest = await runnerTempActivity(p, now);
      if (!newest || newest > cut.cutoff) continue;
      const why = `old FFU runner ${name} _work/_temp entry (${e.name}), untouched for ${agoText(now - newest)}${cut.busy && cut.jobStart !== undefined ? ` (predates current job started ${new Date(cut.jobStart).toISOString()})` : ', no job running'}, and no process uses it (w10361)`;
      if (s.runnerTempMode === 'warn') listed.set(p, `warn-only (runnerTempMode warn, w10361): would take ${why}`);
      else items.set(p, { path: p, rule: 'ffu-runner-temp', why, base: runner, runner });
    }
  };

  /**
   * The FFU runners' job folders (rule ffu-runner-work) and their cargo targets (ffu-runner-target): outside a low pass by
   * runnerTargetMode, in a low pass that is not critical by runnerLowMode 'prune' (w8507: stale units, not the job folder).
   * firstStep (w6524): the low first step's run, by runnerFirstMode ('warn' lists, 'on' takes).
   */
  const runnerJobs = async (firstStep: boolean) => {
    const runners = path.join(root, 'ffu-runners');
    for (const r of await children(runners)) {
      if (!r.isDirectory()) continue;
      const runner = path.join(runners, r.name);
      const work = path.join(runner, '_work');
      const entries = (await children(work)).filter((e) => !RUNNER_KEPT.test(e.name));
      if (!entries.length) continue;
      const busy = runnerJobWhy(runner, o.procs, now, o.runnerLog);
      if (busy) {
        if (!firstStep) {
          await keptBig(work, `an FFU runner's job folders kept: ${busy}`);
          await runnerTempEntries(runner, r.name, work);
        }
        continue;
      }
      // w8507: whole after the settle time only below the critical line (or runnerLowMode 'whole'); else as when not low.
      const prune = !!o.low && !o.critical && s.runnerLowMode === 'prune';
      const age = o.low && !prune ? settleMs : s.runnerWorkDays * DAY;
      for (const e of entries) {
        const p = path.join(work, e.name);
        const why = `FFU runner ${r.name}'s job folder (${e.name}), no job running, untouched for ${o.low && !prune ? `${age / 60_000} min (the disk is ${o.critical ? 'critically low' : 'low'})` : `${s.runnerWorkDays} days`}; the next job recreates it`;
        if (firstStep && s.runnerFirstMode === 'warn') {
          await take(p, runner, 'ffu-runner-work', why, age, true);
          const it = items.get(p);
          if (it) {
            items.delete(p);
            listed.set(p, `warn-only (runnerFirstMode warn, w6524): the low first step would take ${why}`);
          }
        } else await take(p, runner, 'ffu-runner-work', why, age, true);
      }
      if (!firstStep) await runnerTempEntries(runner, r.name, work);
      // A critical low pass (or runnerLowMode 'whole') keeps the rule before w8507: the whole job folder goes after the settle
      // time, target and all. A low pass that is not critical prunes the targets' stale units (w8507).
      if (prune) await runnerTargets(runner, r.name, work, entries, true, firstStep && s.runnerFirstMode === 'warn');
      else if (!firstStep && !o.low && s.runnerTargetMode !== 'off') await runnerTargets(runner, r.name, work, entries);
    }
  };

  if (o.scope === 'ffu-slots') {
    if (o.low && s.runnerFirstMode !== 'off') await runnerJobs(true);
    await ffuSlotTargets();
    dropNested(items);
    plan.items = [...items.values()];
    if (listed.size) plan.listed = [...listed].map(([p, why]) => ({ path: p, why }));
    if (o.floor && held.length) plan.held = held;
    return plan;
  }

  // w8522: the second part of the first step, planned after the first part's removals: only what it plans past the released-whole
  // verdicts (those are the first part's), taken with 'on', listed with 'warn'; and the slots a build kept, for the busy re-check.
  if (o.scope === 'ffu-slots-sweep') {
    if (!firstSweep) return plan;
    await ffuSlotTargets();
    dropNested(items);
    for (const [p, it] of [...items]) {
      if (sweptFirst.has(p)) {
        if (s.ffuFirstSweepMode !== 'warn') continue;
        listed.set(p, `warn-only (ffuFirstSweepMode warn, w8522): the first step would take ${it.why}`);
      }
      items.delete(p);
    }
    plan.items = [...items.values()];
    const kept = held.filter((h) => !plan.items.some((i) => within(h.path, i.path)));
    if (kept.length) plan.held = kept;
    if (listed.size) plan.listed = [...listed].map(([p, why]) => ({ path: p, why }));
    return plan;
  }

  // w6290: the busy-slot re-check (machine/ffuBusyRetry.ts): the named slots' targets only, by the rule above, with what it
  // kept (plan.held) so the re-check knows a slot is still busy.
  if (o.scope === 'ffu-busy-retry') {
    await ffuSlotTargets();
    dropNested(items);
    plan.items = [...items.values()];
    const kept = held.filter((h) => !plan.items.some((i) => within(h.path, i.path)));
    if (kept.length) plan.held = kept;
    await o.repoCache?.save(now);
    return plan;
  }

  if (o.scope === 'cargo-cap') {
    for (const t of [...new Set(o.tempRoots)]) {
      if (!within(t, root)) continue;
      for (const e of await children(t)) {
        if (!e.isDirectory() || !/^ffa-/i.test(e.name)) continue;
        const sessionDir = path.join(t, e.name);
        if (!within(sessionDir, root) || packUnchecked(sessionDir)) continue;
        // w9569: run closedSession first so a closed/orphan session planned whole skips capLibraries & capCargo walks.
        await closedSession(sessionDir, t);
        if (items.has(sessionDir)) continue;
        await capLibraries(sessionDir, t);
        await capCargo(sessionDir, t);
      }
    }
    if (!o.skipFfuSlots) await ffuSlotTargets();
    dropNested(items);
    plan.items = [...items.values()];
    for (const l of [...listed.keys()]) if (plan.items.some((i) => within(l, i.path))) listed.delete(l);
    if (listed.size) plan.listed = [...listed].map(([p, why]) => ({ path: p, why }));
    const kept = held.filter((h) => !plan.items.some((i) => within(h.path, i.path)));
    if (kept.length) plan.held = kept;
    noteClosedKept();
    await o.repoCache?.save(now);
    return plan;
  }

  // ---- each sandbox: per-commit builds, bench builds, capture output
  for (const sb of o.sandboxes) {
    await keepNewest(path.join(sb, '.nightly-builds', 'cache'), sb, 'build-cache', 'a cached player build');
    await keepNewest(path.join(sb, 'Builds', 'cache'), sb, 'build-cache', 'a cached build');
    for (const e of await children(path.join(sb, 'Builds'))) {
      if (e.isDirectory() && /^bench/i.test(e.name)) await take(path.join(sb, 'Builds', e.name), sb, 'bench-build', `a benchmark build untouched for ${s.benchDays} days`, s.benchDays * DAY);
    }
    for (const e of await children(path.join(sb, '.nightly-builds'))) {
      if (e.isDirectory() && /^(clips|shots)$/i.test(e.name)) await take(path.join(sb, '.nightly-builds', e.name), sb, 'capture-output', `capture output (${e.name}) untouched for ${s.captureDays} days`, s.captureDays * DAY);
    }
    // w9542/w9544: old git-ignored cicd/builds entries inside a sandbox (local release lane output).
    // Skipped in releaseSweep (scope 'sandboxes') so daemon.json deadLeftoversMode is always honored.
    if (s.deadLeftoversMode !== 'off' && o.scope !== 'sandboxes') {
      const cicdBuilds = path.join(sb, 'cicd', 'builds');
      const cicdIgnored = fs.existsSync(cicdBuilds) && !(await isLinkAsync(cicdBuilds)) ? await gitIgnores(sb, cicdBuilds) : false;
      for (const e of await children(cicdBuilds)) {
        if (e.isSymbolicLink()) continue;
        const p = path.join(cicdBuilds, e.name);
        if (items.has(p) || (await isLinkAsync(p)) || neverDelete(p, relaxed(sb))) continue;
        if (!(cicdIgnored || (await gitIgnores(sb, p)))) continue;
        if (!o.procs || await runsFromDir(p, p, await expandedProcs(), await places())) continue;
        if (await linkOnPath(root, p, e.isDirectory())) continue;
        const newest = await newestTopWrite(p);
        if (!newest || newest > now - s.cicdBuildDays * DAY) continue;
        if (await touchedSince(p, now - s.cicdBuildDays * DAY)) continue;
        const saved = await savedWithPlayersWhy(p);
        if (saved) {
          listed.set(p, saved);
          continue;
        }
        const why = `an old git-ignored cicd/builds entry (${e.name}) untouched for ${s.cicdBuildDays} days (w9542/w9544)`;
        if (s.deadLeftoversMode === 'warn') listed.set(p, `warn-only (deadLeftoversMode warn, w9544): would take ${why}`);
        else items.set(p, { path: p, rule: 'sandbox-cicd-builds', why, base: sb });
      }
    }
  }

  // w9542/w9544: stale ParrelSync clones (<slot>_clone_<N>/Library) beside managed sandboxes.
  // Targets Library/ specifically (99.5% of disk space; zero junctions to parent sandbox) and verifies linkOnPath.
  // w9768: measured as `ff-leftovers folders` measures it (judgeParrelClonePath): the Library's own writes and Temp's, not the
  // clone's top (its Assets, Packages, ProjectSettings and FMODProject links into the live sandbox). Every clone it keeps is
  // listed with the reason: m5's slot2_clone_0/Library (25.3 GB, 22 days unwritten) was DELETE in `ff-leftovers folders`
  // and absent from every daemon pass, with no line saying why.
  if (s.deadLeftoversMode !== 'off' && o.scope !== 'sandboxes') {
    const managed = new Set(o.sandboxes.map((sb) => norm(sb)));
    const parents = [...new Set(o.sandboxes.map((sb) => path.dirname(sb)))];
    const idleMs = s.parrelSyncCloneDays * DAY;
    for (const parent of parents) {
      if (!within(parent, root)) continue;
      for (const e of await children(parent)) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const p = path.join(parent, e.name);
        if (managed.has(norm(p)) || !within(p, root) || !(await isParrelSyncCloneAsync(p))) continue;
        const lib = path.join(p, 'Library');
        if (!fs.existsSync(lib) || (await isLinkAsync(lib)) || items.has(lib)) continue;
        const keep = (why: string) => listed.set(lib, `a ParrelSync clone's Library (${e.name}/Library) kept: ${why} (w9768)`);
        if (fs.existsSync(path.join(p, '.git'))) { keep('the clone holds a .git (a checkout of its own, not a ParrelSync link set)'); continue; }
        // w9785: relax the sandboxes parent directory itself (cleanupGuard puts it in guard.keep) while keeping every
        // managed sandbox (e.g. slot2) and any explicit guard entry inside parent intact.
        const no = neverDelete(lib, relaxed(parent));
        if (no) { keep(`the guard keeps it (${no})`); continue; }
        if (!o.procs) { keep('the running processes could not be read'); continue; }
        const runs = await runsFromDir(p, p, await expandedProcs(), await places());
        if (runs) { keep(runs); continue; }
        const held = await procMentioning(p);
        if (held) { keep(`a running process names it (pid ${held.pid}: ${held.cmd.slice(0, 120)})`); continue; }
        // POSIX: rm unlinks a link inside without following it, so only the Library's own path is checked; Windows walks it.
        const link = await linkOnPath(root, lib, process.platform === 'win32');
        if (link) { keep(link); continue; }
        // An editor killed or crashed leaves Temp/UnityLockfile behind: a lock whose Temp was not written for the idle days is
        // not an open editor (judgeParrelClonePath reads it the same way).
        const tempLast = fs.existsSync(path.join(p, 'Temp', 'UnityLockfile')) ? await newestTopWrite(path.join(p, 'Temp')) : 0;
        if (tempLast > now - idleMs) { keep(`an editor or batchmode build has it open (Temp/UnityLockfile, Temp written ${agoText(now - tempLast)} ago)`); continue; }
        const newest = await newestTopWrite(lib);
        if (!newest) { keep('its write times could not be read'); continue; }
        if (newest > now - idleMs) { keep(`its Library was written ${agoText(now - newest)} ago, within ${s.parrelSyncCloneDays} days`); continue; }
        const why = `a stale ParrelSync clone's Library (${e.name}/Library) untouched for ${agoText(now - newest)} with no running editor (w9542/w9544)`;
        if (s.deadLeftoversMode === 'warn') listed.set(lib, `warn-only (deadLeftoversMode warn, w9544): would take ${why}`);
        else items.set(lib, { path: lib, rule: 'parrelsync-clone', why, base: parent });
      }
    }
  }

  if (o.scope === 'sandboxes') {
    plan.items = [...items.values()];
    plan.listed = [...listed].map(([p, why]) => ({ path: p, why }));
    return plan;
  }

  // ---- the nightly lab inside the install folder, and since w1099 the history a sandbox night keeps (nightly-history:
  // state, logs, runs, reports, fixtures; no builds). Its state, reports and fixtures (a player's save) are never looked at.
  for (const nightly of [path.join(root, 'nightly'), path.join(root, 'nightly-history')]) {
    await keepNewest(path.join(nightly, 'builds'), nightly, 'nightly-build', 'a nightly player build');
    const runs = await newestFirst(path.join(nightly, 'runs'));
    for (const e of runs.slice(1)) await take(path.join(nightly, 'runs', e.name), nightly, 'nightly-run', `a nightly run (not the newest) untouched for ${s.nightlyRunDays} days`, s.nightlyRunDays * DAY);
    for (const e of await children(path.join(nightly, 'rehearsals'))) await take(path.join(nightly, 'rehearsals', e.name), nightly, 'nightly-rehearsal', `a nightly rehearsal untouched for ${s.rehearsalDays} days`, s.rehearsalDays * DAY);
    for (const e of await children(path.join(nightly, 'logs'))) {
      if (e.isFile()) await take(path.join(nightly, 'logs', e.name), nightly, 'nightly-log', `a nightly log untouched for ${s.nightlyRunDays} days`, s.nightlyRunDays * DAY);
    }
  }

  // ---- the Steam lobby gate (w3087, <root>/steam-lobby-gate): per-commit player builds in builds/ and old runs in runs/.
  // w9563: BEAST accumulated 28 builds (44.6 GiB) with no automatic pruning; project/, state/, queue/ and gate.log stay.
  const lobbyGate = path.join(root, 'steam-lobby-gate');
  await keepNewest(path.join(lobbyGate, 'builds'), lobbyGate, 'steam-lobby-gate-build', 'a Steam lobby gate player build');
  const lobbyRuns = await newestFirst(path.join(lobbyGate, 'runs'));
  for (const e of lobbyRuns.slice(1)) await take(path.join(lobbyGate, 'runs', e.name), lobbyGate, 'steam-lobby-gate-run', `a Steam lobby gate run (not the newest) untouched for ${s.nightlyRunDays} days`, s.nightlyRunDays * DAY);

  // ---- the timed runner's own folders (w3502, machine/timedRunner.ts): its build pieces in timing/cache (it trims them to 8 GB
  // itself after a run) and the builds it lays out of them in timing/builds/b<i>. Nothing else trimmed them: on LothDesktop
  // 2026-11-07 they held 8.9 + 3.6 GB of a V: at 14.2 GB free, freed by hand (w3482). Both are fetched or laid out again by the
  // next run, so they go only while no timing ticket is held or waiting and no timed run is in flight: the builds once untouched
  // timingBuildHours, the cache only below the soft threshold; both after lowCacheSettleMinutes with no write in a low pass.
  // timing/runs (the results) is the runner's own: it keeps 10.
  const timing = path.join(root, 'timing');
  const timingWhy = timingHeld(root, o.timedBusy?.(), o.alive);
  // w11576: a project's daemon keeps its runs in timing/projects/<project> (timedRunner.ts timingDirOf). It trims its own
  // cache and runs; whether it plays one now holds only timing/runs (o.peerTimed).
  await keptBig(path.join(timing, 'projects'), "the timed runs' cache, builds and results of this computer's projects kept: each project's own daemon trims them");
  if (timingWhy) {
    await keptBig(path.join(timing, 'cache'), `the timed runs' build cache kept: ${timingWhy}`);
    await keptBig(path.join(timing, 'builds'), `the timed runs' laid-out builds kept: ${timingWhy}`);
  } else {
    for (const e of await children(path.join(timing, 'builds'))) {
      const age = o.low ? settleMs : s.timingBuildHours * HOUR;
      await take(path.join(timing, 'builds', e.name), timing, 'timing-build', `a timed run's laid-out build (${e.name}), no timed run in flight or queued, untouched for ${o.low ? `${age / 60_000} min (the disk is low)` : `${s.timingBuildHours} h`}; the next run lays it out again`, age);
    }
    if (o.low) {
      for (const e of await children(path.join(timing, 'cache'))) {
        await take(path.join(timing, 'cache', e.name), timing, 'timing-cache', `a timed run's cached build piece, no timed run in flight or queued, untouched for ${settleMs / 60_000} min (the disk is low); the next run fetches it again`, settleMs);
      }
    }
  }

  await runnerJobs(false);
  if (warnDirty && o.runnerWarnFile) {
    for (const t of Object.keys(runnerWarn)) if (!fs.existsSync(t)) delete runnerWarn[t]; // a target a job folder's removal took
    writeRunnerWarn(o.runnerWarnFile, runnerWarn);
  }

  // ---- w10361: replaced tool copies (`<root>/tools/<tool>.old-<ts>` and `<root>/cache/uv-old-<ts>`) once at least an
  // hour old by the timestamp in their name, with the live tool beside them (for tools/), and nothing running from them.
  if (s.oldToolsMode !== 'off') {
    const eps = await expandedProcs();
    const where = await places();
    const checkOldCopy = async (parent: string, name: string, ts: number, label: string) => {
      if (Math.abs(now - ts) < OLD_TOOL_MIN_AGE_MS) return;
      const p = path.join(parent, name);
      if (items.has(p) || (await isLinkAsync(p)) || neverDelete(p, relaxed(parent))) return;
      if (await runsFromDir(p, p, eps, where)) return;
      if (await linkOnPath(root, p, true)) return;
      const newest = await newestTopWrite(p);
      if (!newest || newest > now - settleMs) return;
      const why = `replaced ${label} (${name}), put aside ${agoText(Math.abs(now - ts))} ago and nothing runs from it (w10361)`;
      if (s.oldToolsMode === 'warn') listed.set(p, `warn-only (oldToolsMode warn, w10361): would take ${why}`);
      else items.set(p, { path: p, rule: 'old-tool-copy', why, base: parent });
    };
    const toolsDir = path.join(root, 'tools');
    for (const e of await children(toolsDir)) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const m = OLD_TOOL_COPY.exec(e.name);
      if (!m) continue;
      if (!fs.existsSync(path.join(toolsDir, m[1]!))) continue; // keep if live replacement is missing
      await checkOldCopy(toolsDir, e.name, Number(m[2]), `tool copy tools/${m[1]}`);
    }
    const cacheDir = path.join(root, 'cache');
    for (const e of await children(cacheDir)) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const m = OLD_CACHE_COPY.exec(e.name);
      if (!m) continue;
      await checkOldCopy(cacheDir, e.name, Number(m[1]), 'uv cache copy cache/uv');
    }
  }

  await ffuSlotTargets();

  // ---- w9594: <root>/player-cache/ retention (keeps newest playerCacheKeep entries, matching player_cache.py default 8;
  // skips hidden/staging entries like .fetch-* and .building-*). w11176: under playerCacheMode 'on' the shared rule decides alone.
  const sharedWould = new Map<string, string>();
  if (s.playerCacheMode !== 'off') {
    const playerCache = path.join(root, 'player-cache');
    const ask = await daemonPlayerCacheAsk({ root, now, low: !!o.low, cmds: o.procs?.map((p) => p.cmd), sessions: o.sessions?.(), places, host: os.hostname().toLowerCase(), alive: o.alive ?? pidAlive });
    for (const v of ask ? await judgePlayerCache(ask) : []) {
      if (v.verdict !== 'delete') continue;
      const why = `cached player ${v.key}: ${v.why} (w11176)`;
      if (s.playerCacheMode === 'warn') sharedWould.set(v.path, `warn-only (playerCacheMode warn, w11176): would take ${why}`);
      else await take(v.path, playerCache, PLAYER_CACHE_RULE_NAME, why, undefined);
    }
    // A removal cut short leaves the player renamed; the older rule below, off under 'on', took such a name by its age.
    if (ask && s.playerCacheMode === 'on') {
      for (const e of await children(playerCache)) {
        const key = e.name.replace(/\.ffclean-\d+$/, '');
        if (key !== e.name && e.isDirectory() && PLAYER_CACHE_ENTRY.test(key)) await take(path.join(playerCache, e.name), playerCache, 'leftover', `cached player ${key}, left over from an interrupted removal (w11176)`, settleMs);
      }
    }
  }
  if (s.playerCacheMode !== 'on' && s.playerCacheKeep > 0) {
    const playerCache = path.join(root, 'player-cache');
    const entries = (await newestFirst(playerCache)).filter((e) => !e.name.startsWith('.'));
    const pcAge = o.low ? settleMs : s.playerCacheUntouchedHours * HOUR;
    for (const e of entries.slice(s.playerCacheKeep)) {
      const p = path.join(playerCache, e.name);
      await take(p, playerCache, 'player-cache-old', `a cached player build beyond the newest ${s.playerCacheKeep}, untouched for ${o.low ? `${pcAge / 60_000} min (the disk is low)` : `${s.playerCacheUntouchedHours} h`} (w9594)`, pcAge);
    }
  }
  // What the older rule takes in this pass is no warn line: it goes.
  for (const [p, why] of sharedWould) if (!items.has(p)) listed.set(p, why);

  // ---- w9594: bound CARGO_HOME (registry/cache, registry/src, git/checkouts) across shared caches, ffu slots and runners.
  // Never touches .package-cache, bin/, config.toml, registry/index or git/db; skips busy slots/runners and links.
  if (s.cargoHomeCapGB > 0) {
    const cargoHomes: { dir: string; capBytes: number; base: string; busy?: boolean }[] = [
      { dir: path.join(root, 'cache', 'cargo'), capBytes: s.cargoHomeCapGB * GB, base: path.join(root, 'cache') },
      { dir: path.join(root, 'cache', 'ffu-shared', 'cargo'), capBytes: s.cargoHomeCapGB * 2 * GB, base: path.join(root, 'cache') },
      { dir: path.join(root, 'cache-medium', 'cargo'), capBytes: s.cargoHomeCapGB * GB, base: path.join(root, 'cache-medium') },
    ];
    const ffuRunnersDir = path.join(root, 'ffu-runners');
    const runnerCargo = path.join(ffuRunnersDir, 'cargo');
    if (fs.existsSync(runnerCargo)) {
      let anyRunnerBusy = false;
      for (const r of await children(ffuRunnersDir)) {
        if (!r.isDirectory() || r.name === 'cargo') continue;
        if (runnerJobWhy(path.join(ffuRunnersDir, r.name), o.procs, now, o.runnerLog)) {
          anyRunnerBusy = true;
          break;
        }
      }
      cargoHomes.push({ dir: runnerCargo, capBytes: s.cargoHomeCapGB * 2 * GB, base: ffuRunnersDir, busy: anyRunnerBusy });
    }
    const ffuSandboxesDir = path.join(root, 'ffu-sandboxes');
    for (const sb of await children(ffuSandboxesDir)) {
      if (!sb.isDirectory() || !/^slot\d+$/i.test(sb.name)) continue;
      const slotDir = path.join(ffuSandboxesDir, sb.name);
      const slotCargo = path.join(slotDir, 'cargo');
      if (!fs.existsSync(slotCargo)) continue;
      const busy = !!(o.procs && await runsFromDir(slotDir, slotDir, await expandedProcs(), await places())) || (await newestTopWrite(slotCargo)) > now - settleMs;
      cargoHomes.push({ dir: slotCargo, capBytes: s.cargoHomeCapGB * GB, base: slotDir, busy });
    }
    const keepCutoff = now - s.cargoHomeKeepDays * DAY;
    const gbs = (b: number) => `${(b / GB).toFixed(2)} GB`;
    for (const home of cargoHomes) {
      if (home.busy || !fs.existsSync(home.dir) || (await isLinkAsync(home.dir)) || !within(home.dir, root)) continue;
      if (neverDelete(home.dir, relaxed(home.base)) || (await linkOnPath(root, home.dir, true))) continue;
      const candidates: { p: string; mtime: number; bytes: number }[] = [];
      for (const sub of ['registry/cache', 'registry/src', 'git/checkouts']) {
        const subDir = path.join(home.dir, ...sub.split('/'));
        if (!fs.existsSync(subDir) || (await isLinkAsync(subDir))) continue;
        for (const idx of await children(subDir)) {
          if (!idx.isDirectory() || idx.isSymbolicLink()) continue;
          const idxDir = path.join(subDir, idx.name);
          for (const e of await children(idxDir)) {
            if (e.isSymbolicLink()) continue;
            const p = path.join(idxDir, e.name);
            if ((await isLinkAsync(p)) || neverDelete(p, relaxed(home.base))) continue;
            const st = fs.statSync(p, { throwIfNoEntry: false });
            if (!st) continue;
            const bytes = e.isDirectory() ? await sizeOf(p, 50_000) : st.size;
            candidates.push({ p, mtime: st.mtimeMs, bytes });
          }
        }
      }
      let total = candidates.reduce((a, c) => a + c.bytes, 0);
      if (total <= home.capBytes) continue;
      const targetBytes = home.capBytes * 0.75;
      for (const c of candidates.sort((a, b) => a.mtime - b.mtime)) {
        if (total <= targetBytes) break;
        if (c.mtime > keepCutoff) continue;
        items.set(c.p, {
          path: c.p,
          rule: 'cargo-home-cap',
          why: `CARGO_HOME ${path.relative(root, home.dir)} over ${gbs(home.capBytes)} cap (${gbs(total)}): removing cached crate/checkout untouched > ${s.cargoHomeKeepDays} d (w9594)`,
          base: home.base,
        });
        total -= c.bytes;
      }
    }
  }

  // ---- w11175: the small leavings no other rule judges (smallLeavings.ts)
  if (s.smallLeavingsMode !== 'off') {
    // Another daemon's timed runs count too: by their bench ticket, which is one queue per computer, and by its own word.
    const peerTimed = () => (o.peerTimed ? o.peerTimed() : o.childSlots ? 'another daemon uses this root and has not said whether it plays a timed run' : undefined);
    const timedBusy = o.timedBusy && (() => timingHeld(root, o.timedBusy!(), o.alive) ?? peerTimed());
    const ask = { root, now, slots: o.slotIds?.(), closed: o.childProjects ? undefined : ctx && new Set(ctx.closed.filter((id) => !open.has(id))), sessions: o.childSlots ? undefined : o.sessions?.(), procs: o.procs, places, timedBusy, timedSent: o.timedSent };
    for (const l of await smallLeavings(ask)) {
      if (items.has(l.path)) continue;
      // A link has nothing of its own to judge; what it leads to is not looked at.
      const no = l.link ? neverDelete(l.path, relaxed(l.base)) : undefined;
      const b = l.held ? { why: l.held, list: true } : l.link ? (no ? { why: no, list: false } : undefined) : await blocked(l.path, l.base, l.untouchedMs);
      if (b) {
        if (b.list) listed.set(l.path, `${l.why}, kept: ${b.why} (w11175)`);
      } else if (s.smallLeavingsMode === 'warn') listed.set(l.path, `warn-only (smallLeavingsMode warn, w11175): would take ${l.why}`);
      else items.set(l.path, { path: l.path, rule: SMALL_LEAVING_RULE, why: `${l.why} (w11175)`, base: l.base, ...(l.link ? { link: true as const } : {}) });
    }
  }

  // ---- stale scratch: named after a request it goes by age only once the portal said that one closed (w11545: an id it does not
  // know may be another portal's open request); the rest goes by age
  const closedHere = new Set(ctx?.closed ?? []);
  const scratch = path.join(root, 'scratch');
  for (const e of await children(scratch)) {
    const p = path.join(scratch, e.name);
    const ids = requestIdsIn(e.name);
    // w11545: nor while the ledger's word is missing, as when another daemon on this root has not given its portal's
    if (ids.some((id) => open.has(id) || !ctx)) continue;
    const unsure = ids.filter((id) => !closedHere.has(id));
    if (unsure.length) {
      if (!(await touchedWhy(p, now - s.scratchDays * DAY))) listed.set(p, `scratch of ${unsure.join(', ')}, kept: this computer's portal has not said ${unsure.length > 1 ? 'they' : 'it'} closed (w11545)`);
      continue;
    }
    if (o.shared && !ids.length) {
      if (!(await touchedWhy(p, now - s.scratchDays * DAY))) listed.set(p, "scratch that names no request, kept: it may be the work of another portal's worker on this computer (w11563)");
      continue;
    }
    await take(p, scratch, 'stale-scratch', `scratch untouched for ${s.scratchDays} days${ids.length ? `, ${ids.join(', ')} closed` : ''}`, s.scratchDays * DAY);
  }

  // ---- sessions' temp folders: stopped ones go; an oversize task output goes with the process still writing it
  const cap = s.outputCapGB * GB;
  const procs = o.procs;
  const self = new Set(o.self ?? []);
  for (const t of [...new Set(o.tempRoots)]) {
    if (!within(t, root)) continue;
    for (const e of await children(t)) {
      if (!e.isDirectory() || !/^ffa-/i.test(e.name)) continue;
      const dir = path.join(t, e.name);
      if (packUnchecked(dir)) continue; // w11194: the clean-up puts it back first
      const big = await oversizeOutputs(dir, cap);
      await oldBuilds(dir, t);
      if (live(dir)) {
        await closedSession(dir, t);
        for (const b of big) listed.set(b.file, `a task output of a LIVE session past ${s.outputCapGB} GB (${(b.bytes / GB).toFixed(1)} GB): kept, someone should look`);
        await idleCaches(dir, t);
        continue;
      }
      await finishedBulk(dir, t);
      await idleCaches(dir, t);
      for (const b of big) {
        const no = (await blocked(b.file, t, undefined))?.why;
        if (no) continue;
        items.set(b.file, { path: b.file, rule: 'oversize-output', why: `a task output of a stopped session past ${s.outputCapGB} GB (${(b.bytes / GB).toFixed(1)} GB)`, base: t });
        const holders = await procsMentioning(dir, self);
        const all = new Map<number, ProcLite>();
        for (const h of holders) for (const p of [h, ...descendants(procs ?? [], h.pid)]) if (!self.has(p.pid)) all.set(p.pid, p);
        for (const p of all.values()) if (!plan.strays.some((x) => x.pid === p.pid)) plan.strays.push({ pid: p.pid, cmd: p.cmd.slice(0, 300), dir, why: `holds ${b.file} (${(b.bytes / GB).toFixed(1)} GB)` });
        if (!all.size) listed.set(`${b.file} (writer unknown)`, 'no process names this stopped session; if space does not come back, its writer still runs');
      }
      if (await closedSession(dir, t)) continue;
      await takeApart(dir, t, `the temp folder of a session that stopped, untouched for ${s.sessionTempHours} h`, s.sessionTempHours * HOUR, 0);
    }
  }

  for (const p of items.keys()) for (const l of [...listed.keys()]) if (within(l, p)) listed.delete(l);
  // An old build inside a folder that goes whole goes with it.
  dropNested(items);
  plan.items = [...items.values()];
  plan.listed = [...listed].map(([p, why]) => ({ path: p, why }));
  // A folder that goes whole (its session stopped long enough) is not also said to be kept.
  const kept = held.filter((h) => !plan.items.some((i) => within(h.path, i.path)));
  if (kept.length) plan.held = kept;
  noteClosedKept();
  await o.repoCache?.save(now);
  return plan;
}

/** `a` and `b` as one plan: what `b` takes is no longer listed by `a`. */
export function mergePlans(a: StalePlan, b: InstallPlan): InstallPlan {
  const items = new Map<string, CleanupItem>();
  for (const it of [...a.items, ...b.items]) items.set(it.path, it);
  const listed = new Map<string, string>();
  for (const l of [...a.listed, ...b.listed]) if (![...items.keys()].some((p) => within(l.path, p))) listed.set(l.path, l.why);
  return { items: [...items.values()], listed: [...listed].map(([path, why]) => ({ path, why })), strays: b.strays, ...(b.held ? { held: b.held } : {}), ...(b.closedKept ? { closedKept: b.closedKept } : {}) };
}
