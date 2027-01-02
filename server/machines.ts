import { isAgyEnv } from './agyQuery.ts';
import { mayErase, TEMP_ERASED_RULE } from './saidDone.ts';
import { type LeavingRun, leavingRuns } from '../machine/childAdmission.ts';
import { withOutsideText } from '../shared/outsideText.ts';
import type { LongRunHold } from '../machine/longRunHold.ts';
import { NIGHT_MAX_MS } from '../machine/switchHolds.ts';
import { isGhRpcMethod, type GhRpcMethod } from './ghThrottleHub.ts';
import { noteBench, recentPlayers, type DropFacts, type PlayerSeen } from './crashHolds.ts';
import { kindBarOf, setWorkSettingsSource, settingSays, workBarsOf, type HeavyBar, type ShellBars, type WorkSettingEntry } from '../shared/workSettings.ts';
import { heavyEndOf } from './heavyWork.ts';
import { findWork, unreadWork } from './peerLedger.ts';
import { ffuSlotCountOf, limitFfuReport } from '../shared/ffuSlotCount.ts';
import { ciMemoryOf } from '../shared/ciMemorySetting.ts';
import { ciReadingOldMs, ciRunnersReportOf, type CiRunnerPlan } from '../shared/ciRunnerCounts.ts';
import { planFor, type CiRunnersGithub } from './ciRunners.ts';
import type { DiskUsageAnswer } from '../shared/diskUsage.ts';
import type { ComputerFileOrder, ComputerFilesAnswer } from '../shared/computerFiles.ts';
import { sanitizeBaseline } from '../shared/machineBaseline.ts';
import { PLAYER_MAX_FPS_BOUNDS, playerRefusedArgsOf, playerRefusedArgsProblem, PORTAL_KEY_HOMES, portalConfigSync, samePortalValue, SANDBOX_LIMIT_BOUNDS, sanitizeMachineConfigReport, storedMachineDir, type PortalConfigSync } from '../shared/machineConfig.ts';
import { MACHINE_ID, dropStagedToken, enrolledMachines, issueMachineToken, machineTokensFile, promoteStagedToken, matchMachineToken, readMachineTokensCached, replacedKey, revokeMachineToken, stageMachineToken, stagedKey } from './machineTokens.ts';
import { JoinCodes, checkJoinLimits, joinRefusal, machineJoinsFile, type JoinLimits } from './machineJoin.ts';
import fs from 'node:fs';
import { gitExecFileSync } from './safeGit.ts';
import type { SaveResult } from './saveWork.ts';
import type { LocalRunAnswer } from './testHistoryLocal.ts';
import type { MoveRescueReport } from './moveRescue.ts';
import type { CheckoutPinMode } from './checkoutPin.ts';
import path from 'node:path';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { DEFAULT_USAGE_POLL_MINUTES, ROOT, type Config } from './config.ts';
import { emit, type Store } from './store.ts';
import { LET_GO, PLACES_SLICE, runSliced, type Steps } from './slices.ts';
import { COMPACTING, isMidTurn, type AutoCompaction, type SessionHandle, type SessionManager } from './sessions.ts';
import { Occupancy, type MainDaemonFacts } from './machineCensus.ts';
import { CENSUS_FRESH_MS, CensusWatch, censusOf, type PortalCounted, type PortalSeen } from './agentCensus.ts';
import type { CatalogTool, LaunchSpec, ToolHandler } from './launch.ts';
import type { RemoteVoiceStatus } from '../shared/voice.ts';
import type { ProcessThrottleEvent } from '../shared/processThrottle.ts';
import type { UsageSample } from '../shared/usageHistory.ts';
import { AnsweredCalls } from './answeredCalls.ts';
import { ATTACHMENT_PROTOCOL, BATCH_CLEAR_PROTOCOL, MAIN_CLONE_NO_AGENTS, NOT_RUNNING, RELOCATE_FALLBACK_MINUTES, RELOCATE_PROTOCOL, SANDBOX_PROTOCOL, STOPPED_BEFORE_START, protocolProblem, relocateProblem, type DaemonLiveView, type DaemonSandbox, type FromDaemon, type LinkUpdateFlags, type SignalPos, type LinkUpdateReport, type ToDaemon } from './machineProtocol.ts';
import { LINK_ACK_MS, linkControlWaitMs, PendingCalls, CUT_DOWNLOAD, NoAnswer, THIN_REFUSED, UnansweredSends, type UpdateBundle, UpdateBundles, UpdateNotReached, UpdateUnanswered, UpdateScanTimedOut, unwaitedAnswer, updateRefused } from './machineLink.ts';
import type { OutsideWatchConfig } from '../machine/outsideWatch.ts';
import type { PortalPinStatus } from '../machine/portalPin.ts';
import { claudeSmokeBudgetMs, type ClaudeSmokeResult } from './claudeSmoke.ts';
import { branchProblem, normalizePurpose, slugify } from './sandboxes.ts';
import { gameSandboxes, lightFolders } from '../shared/sandboxKind.ts';
import { lightLeftOf } from './folderSaves.ts';
import { isLightId, lightName } from '../machine/lightFolders.ts';
import { queueWaitingSessions } from '../shared/agentBudget.ts';
import type { DaemonExtras, DeployOptions, DeployResult, MachineDirs } from './machineDeploy.ts';
import { openPr } from './gitStatus.ts';
import { unknownWorkerWhy } from './knownWorker.ts';
import { ownersIn, resumableIn, resumableIndex, type ResumableIndex, type SessionOwner } from './resumable.ts';
import { liveLostNote, movedNote, neverRan, savedNote, workerBranch } from './placeAgain.ts';
import { safeImage } from './images.ts';
import { hostStartFailed, offlineDetail } from '../shared/agentState.ts';
import { sanitizeSteamClient, steamLabel } from '../shared/steam.ts';
import { sanitizeSelfReboot, selfRebootEligibility, selfRebootEventLine, type SelfRebootInfo } from '../shared/selfReboot.ts';
import { desktopLabel, sanitizeDesktop } from '../shared/desktop.ts';
import { isFetchingDetail } from '../shared/attachments.ts';
import { HOST_LOGIN, accountKeyOf, machineLogin, type AccountIdentity } from './usage.ts';
import type { AttachmentStore } from './attachments.ts';
import { ffuSlotsAsked, type FfuSlotClearResult } from '../shared/ffuSlotClear.ts';
import type { ComputerCapacity, BenchPriority, BenchWarning, BusyJob, NoTimedRuns, TimedAskMark, DeliveredAttachment, EffortLevel, FfuSlotsReport, ImageInput, Machine, MachineGuardSettings, MachinePause, MachinePlatform, MachineSandbox, MachineStats, PermissionMode, PersonPlayReport, PlanUsage, Requester, SandboxPoolSettings, SessionInfo, CleanupSummary, WorkerFenceReport, AgentIntegrity } from '../shared/types.ts';
import { DISK_CRITICAL_GB_DEFAULT, DISK_WARN_GB_DEFAULT } from '../shared/types.ts';
import { ffuSlotFreeOf, keptFfuReport, steadyFloorGB } from '../shared/capacity.ts';
import { pageStats } from './ffuSlotsView.ts';
import type { StaleContext } from './staleOutput.ts';
import { SEND_AGAIN_MAX, UNREPORTED_MS, UnreportedSends, type UnreportedSend } from './unreportedSends.ts';
import { DRY_RUN_WHY, dryRun, refuseInDryRun } from './dryRun.ts';
import { sshTargetProblem, writeKnownHosts, type MachineSsh } from './machineSsh.ts';
import { decideSshRegistration, heldText, keyFingerprint, sshChangeId, sshDeviceOf, sshHolder, sshResolve, sshUnchanged, type SshDevice, type SshEvidence } from './machineSshOwn.ts';
import { beatWasLate } from './loopWatch.ts';
import type { GhAppToken } from '../shared/githubAppRoute.ts';
import { drainHold, drainOf } from './machineDrain.ts';
import { runnerHoldReportOf } from '../shared/runnerHold.ts';
import { movedAwayMode } from './movedAwayEnforce.ts';
import { DiskRefusals } from './diskRefusals.ts';
import { keptModel } from './workerModel.ts';
import { DAEMON_START_HOLD_MS, daemonStartingSince } from './daemonStartLog.ts';
import { keptBySideBeat, parseSideBeat, type SideBeat } from './sideBeat.ts';

const PING_MS = 20_000;
/** w5916: how often the portal looks whether a machine's hold changed, and how often it repeats a hold that did not. */
const RUNNER_HOLD_CHECK_MS = 60_000;
const RUNNER_HOLD_REPEAT_MS = 10 * 60_000;
const DEAD_MS = 45_000;
/** How far back a machine's CPU use is averaged for placement (w2054): four of its daemon's 15 s reports. */
export const CPU_WINDOW_MS = 60_000;
/** Sessions whose last seq a daemon's connect reads at the same time, off the main thread (w2026, w3855, w11167). */
const ATTACH_SLICE = 8;
/** w1894: a daemon's person-play report older than this holds nothing (its stats come every 15 s). */
export /** w4589: a guess with a margin: a daemon sends stats every few seconds and the sweep looks once a minute; older is a daemon gone quiet. */
const BUSY_JOB_STALE_MS = 5 * 60_000;
const PERSON_PLAY_STALE_MS = 3 * 60_000;
/**
 * A clip goes to a machine's GPU Whisper with a ping ahead of it (w615): no pong or message within this long and the
 * link is taken for dead, so the clip falls back at once instead of waiting out its timeout, and later clips skip that
 * machine until it is heard from again. The heartbeat alone drops a dead link only after DEAD_MS (45-65 s). BEAST to the
 * portal VM measured 31 ms (tailscale ping, 2026-10-07). Tests shorten it.
 */
export const VOICE_PING_MS = { value: 2000 };
/**
 * After a clip to a machine timed out on a live link (its Whisper hung, say), the next clips go straight to the portal's
 * own Whisper for this long, or until the machine re-offers its Whisper (a `voice` status or a new hello); then one clip
 * tries it again (w615, lothsahn: later clips must not wait on it every time). Tests shorten it.
 */
export const VOICE_RETRY_MS = { value: 2 * 60_000 };
/**
 * w8417: how long a daemon's report says which workers a night runs under. Its stats come every 15 s; a guess that rides
 * out a few missed reports. An older one still holds the workers it names, and for the others it is unsure (w11689).
 */
export const LONG_RUN_FRESH_MS = 5 * 60_000;
/**
 * w11689: how long an account move waits while it is not known whether a night runs. A worker on a used-up or refused token
 * cannot work until it moves, so it does not wait without end; new code and another model do.
 */
export const UNSURE_ACCOUNT_MS = 10 * 60_000;
/** Statuses of an agent in the middle of a turn. */
const MID_TURN = new Set(['running', 'starting', 'waiting_permission']);
/** Run-state fields the daemon clears (absent from its JSON report once cleared). */
const CLEARABLE = ['turnOpenSince', 'backgroundTasks', 'backgroundJobs', 'statusDetail', 'lastResultOk'] as const;
/**
 * The fields of a session a machine's report may set (w5515, finding 10 of the w5452 security audit): the run state its
 * agent's process produces (server/sessions.ts AgentSession.update and its hosted copy, machine/agentHost.ts). Everything
 * else in its report is dropped: identity, authorization and attribution (requestedBy, lastRequestedBy, orchestratorRole,
 * permissionMode, ranAs, ranFor, followUpOn, effort, openAsks, personMessages, forYou, peopleMessaged), naming and
 * placement are the portal's own records, so a compromised machine cannot make its sessions pass as another person's or
 * an orchestrator's in mayAct (shared/actAccess.ts) or in the cost ledger (server/spend.ts reads requestedBy and
 * orchestratorRole from the portal's record). The agent's own spend (costUsd, sdkCostUsd, lastTurnCostUsd) is its usage
 * and stays the daemon's; the ledger attributes it by those portal-owned fields. `account` is taken only when it is the
 * one the portal handed that session (sessionAccount). A field a newer daemon adds is dropped until it is listed here.
 * Exported for tests.
 */
export const DAEMON_RUN_FIELDS = [
  'status', 'statusDetail', 'lastActivityAt', 'turns', 'costUsd', 'sdkCostUsd', 'agySdkCostUsd', 'lastTurnCostUsd', 'pendingPermissions',
  'lastResult', 'lastResultOk', 'lastResultAt', 'sdkSessionId', 'model', 'activeModel', 'contextTokens', 'lastCompaction', 'turnOpenSince',
  'backgroundTasks', 'backgroundJobs', 'editorRefused', 'conversationLost',
] as const satisfies readonly (keyof SessionInfo)[];
const DAEMON_RUN_SET: ReadonlySet<string> = new Set(DAEMON_RUN_FIELDS);

/** Only the fields of a daemon's session report it may set (DAEMON_RUN_FIELDS). Exported for tests. */
export function daemonRunState(info: SessionInfo): Partial<SessionInfo> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(info ?? {})) if (DAEMON_RUN_SET.has(k)) out[k] = v;
  return out as Partial<SessionInfo>;
}

/** The account key a process started with this spec's env records on its machine (usage.ts accountKeyOf), as the portal reads it. */
export function sessionAccount(env: Record<string, string | undefined> | undefined, machineId: string, local: boolean): string {
  const key = accountKeyOf(env ?? {});
  return key === HOST_LOGIN && !local ? machineLogin(machineId) : key;
}

/**
 * Whether a machine worker counts as cut off mid-turn when its link drops: its daemon reported its process live on
 * that link (`seenLive`), it is in a turn (status, or the turn mark a daemon going down keeps), it was not stopped
 * on purpose, and it was active within RESUME_WITHIN_MS. The portal's own marks and activity times are not enough:
 * a mark the daemon never cleared (the agent is not in its memory any more) and an error line from a refused
 * resume (which moves lastActivityAt) made 8 agents finished for hours look cut off when M5's outdated daemon was
 * redeployed (2026-09-29). Every daemon version reports `live`. Exported for tests.
 */
export function cutOffMidTurn(i: Pick<SessionInfo, 'kind' | 'status' | 'turnOpenSince' | 'lastActivityAt' | 'stoppedOnPurpose'>, seenLive: boolean, now: number): boolean {
  if (i.kind !== 'worker' || !seenLive || i.stoppedOnPurpose || !(MID_TURN.has(i.status) || i.turnOpenSince)) return false;
  return now - (Date.parse(i.lastActivityAt) || 0) <= RESUME_WITHIN_MS;
}

/** A result can come before the turn ends (a queued message goes on in it): only a later one ends what was cut off. */
const cutOffAt = (i: SessionInfo, turn: string) => (i.lastResultAt && i.lastResultAt > turn ? i.lastResultAt : turn);

/** A worker whose turn is about to lose its mark without having ended: its files stay in use (w11647, SessionInfo.cutOffSince). */
function noteCutOff(i: SessionInfo) {
  if (i.kind === 'worker' && !i.stoppedOnPurpose && (i.turnOpenSince || MID_TURN.has(i.status))) i.cutOffSince = cutOffAt(i, i.turnOpenSince ?? i.lastActivityAt);
}

/** Agents cut off longer ago than this are reported, not resumed. */
const RESUME_WITHIN_MS = 6 * 3_600_000;
/**
 * A machine offline this long with work waiting on it is reported (w1249: the m3 sat at its FileVault unlock screen for
 * 4 to 13 hours after each crash, with workers stranded on it, and nobody heard). Exported for tests.
 */
export const OFFLINE_ALERT_MS = { value: 30 * 60_000 };
/**
 * The offline backstop (w6784): the daemon of a worker root install such as BEAST (never redeployed over ssh), offline
 * afterMs while its computer answers ssh and silent (it has not dialled the portal for dialMs), gets one `machine_daemon
 * restart` at most every everyMs, counted across portal restarts (Machine.backstopAt); on Windows that asks its supervisor
 * for a fresh daemon (docs/machines.md, "A daemon stuck mid-exit"). BEAST on 2026-11-28 stayed offline from 07:41Z until a
 * person acted. w6806: a daemon that still dials (every 30 to 40 s) is running, and its link fails on the portal's side:
 * on 2026-11-30 the portal's stalled event loop dropped every daemon's link for an hour and warned for LothDesktop and
 * Biscuit, which a restart would not have helped. It also holds while an update job over the link is under way, and while
 * the machine's own daemon log (read over ssh) shows a start after the drop that still writes (skewMs allows for the two
 * clocks): on 2026-12-02 LothDesktop's daemon took 26 min to start under a full CPU (w7646). And ssh must have answered
 * without a break for reachMs (answers no more than reachGapMs apart): on 2026-12-03 the m3, asleep for a day, answered ssh
 * when a person woke it, 4 s before its daemon dialled. It was warn-only first ('warn' says what it would do); since w6806's
 * look at the warn lines (2026-11-28 to 12-05) it enforces ('enforce' does it); 'off' turns it off. FF_DAEMON_BACKSTOP
 * overrides (FF_DAEMON_BACKSTOP=off is the off switch). Exported for tests.
 */
export const DAEMON_BACKSTOP = { mode: 'enforce' as 'off' | 'warn' | 'enforce', afterMs: 10 * 60_000, everyMs: 30 * 60_000, dialMs: 5 * 60_000, skewMs: 2 * 60_000, reachMs: 5 * 60_000, reachGapMs: 2 * 60_000 };
export function backstopMode(): 'off' | 'warn' | 'enforce' {
  const env = process.env.FF_DAEMON_BACKSTOP;
  return env === 'off' || env === 'warn' || env === 'enforce' ? env : DAEMON_BACKSTOP.mode;
}
/** A daemon's words for a worker's agent host that died under it (machine/agentHost.ts HostedSession, w2884). Exported for tests. */
export const HOST_DIED = /^its agent host (stopped unexpectedly|is gone|gave no heartbeat|made no progress)/;
/** How long after a host's death its worker's resume goes out (the daemon's teardown of the old host first); tests shorten it. */
export const HOST_DIED_RESUME_MS = { value: 3000 };
/** A worker whose host dies again within this long of its automatic resume is not resumed again. */
const HOST_DIED_AGAIN_MS = 60 * 60_000;
/** How long the portal waits for a daemon's answer to an interrupt (its own wait is 20 s, w3673); tests shorten it. */
export const INTERRUPT_ANSWER_MS = { value: 30_000 };
/**
 * w11801: how long after its link comes up a computer's first hello is waited for by a start. Measured in the portal's journal
 * on 2026-12-28: beast, lothdesktop and lothlaptop said hello 8 to 25 s after they connected.
 */
const HELLO_WAIT_MS = 60_000;
/** How long after a daemon's hello the resume messages go out. */
export const RESUME_DELAY_MS = { value: 3000 };

/**
 * The daemon's refusals of a start at an agent cap (machine/daemon.ts startRefusal, machine/sandboxes.ts agentLimitRefusal, totalAgentsRefusal before w10894):
 * the machine's sandboxes at max_sandbox_agents, a sandbox at max_agents_per_sandbox, the machine at its agent cap. A
 * capacity wait, queued again by the portal (w3597), never a failure. w8913 S3: and any refusal of the machine's admission
 * (machine/childAdmission.ts: its parent daemon's total, a project's cap or reserve, its pause or bench hold), a child's or
 * its parent's, goes back to its dispatcher's queue with the reason.
 */
export const AGENT_CAP_REFUSAL = /agents running in this machine's sandboxes \(max_sandbox_agents \d+\)|agents mid-turn in sandbox \S+ \(max_agents_per_sandbox\)|agents mid-turn on this machine, in its sandboxes and standing agents together \(its agent cap \d+\)|\(the machine's admission\)/;

/**
 * w11668: the admission's refusals for a hold on the whole computer, not for a count of agents (machine/childAdmission.ts
 * refusal: an exclusive bench ticket, a pause, a Dev Drive grow, a hold for agents, its guard, memory pressure), said with
 * the computer's name: "biscuit is held by an exclusive bench ticket (w11514 quiet check, 0055a004)". Each ends by itself.
 * Undefined for any other refusal.
 */
export function machineHoldRefusal(id: string, error: string): string | undefined {
  const m = /^this machine((?:'s memory pressure is| is (?:paused:|growing its Dev Drive|held for agents:|held by an exclusive bench ticket)| starts no agent now:).*?)(?:; send again when [^;]*)? \(the machine's admission\)$/s.exec(error.trim());
  return m ? `${id}${m[1]}` : undefined;
}

/**
 * w7656: the daemon's refusal of a start while its host guard grows the Dev Drive (machine/hostGuard.ts blockReason): a wait
 * of a minute or two for the drive, queued again by the portal like an agent cap, so a check-in or a gate resume that fires
 * during the grow resumes its worker once the drive is back instead of ending it in error.
 */
export const DEV_DRIVE_GROW_REFUSAL = /the Dev Drive is being grown to \d+ GB/;

/**
 * w10691: the daemon's other refusals that pass by themselves (machine/daemon.ts localStartRefusal, machine/hostWatch.ts
 * lingeringRefusal): the worker's old agent host is still stopping, a child's parent grows the drive, its sandbox is still
 * being set up, or another portal of that computer has not said yet whether the worker is its own (machine/portalFacts.ts idTaken,
 * w11567). The message waits in the queue; before, it left the worker in error and a check-in was gone.
 */
export const PASSING_REFUSAL = /is still being stopped; (?:send again|the sandbox is free once)|parent hold\); send again|is not known yet; send again$|^sandbox \S+ is (?:creating|cleanup)\b/;

/**
 * w11587: the daemon's refusals of a folder that a later try there does not cure (machine/daemon.ts sharedStartRefusal,
 * machine/sandboxWorkers.ts startRefusal): it is another portal's, another project's worker is in it, or an unknown worker's
 * files may be. The worker is placed in another one. Not while the other daemon is only silent ("or may be: ..."): every folder
 * is refused then, for a minute or two, and its own is as good as any.
 */
export const PEER_FOLDER_REFUSAL = /belongs to another portal on this machine|in use by another project's worker on this machine(?! or may be)|^sandbox \S+ is not free: /;
/** A light folder's create refused as another portal's. */
const PEER_MADE = /belongs to another portal on this machine|in use by another project's worker on this machine/;

/** What the send queue takes of a kept message. */
const messageOf = (m: Pick<UnreportedSend, 'uuid' | 'text' | 'from' | 'images' | 'requestedBy' | 'attachments'>) => ({ uuid: m.uuid, text: m.text, from: m.from, images: m.images, requestedBy: m.requestedBy, attachments: m.attachments });

/**
 * How long a turn the portal sent counts as mid-turn before its daemon reports it (w3597, MachineManager.starting). A refused
 * or ended one stops counting at once; this is for one never heard of again. w11131: it was 2 minutes, and on 2026-12-24 busy
 * biscuit began cb92520d's process 122 s after it was sent: its seat read free, and six messages went there to be refused.
 */
const START_COUNT_MS = 5 * 60_000;
export { MAIN_CLONE_NO_AGENTS };

/** What a daemon was told of its resumable sessions and their check-ins, so a change is sent once (w1097, w1196). */
const resumableKey = (ids: string[], wakes: Record<string, string>, owners: Record<string, SessionOwner> = {}, ffuQueued: number[] = [], lightLimit?: number, mayReturn: string[] = [], saidDone: string[] = []) => `${ids.join(',')}|${Object.entries(wakes).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}@${v}`).join(',')}|${JSON.stringify(owners)}${ffuQueued.length ? `|${ffuQueued.join(',')}` : ''}${lightLimit === undefined ? '' : `|light ${lightLimit}`}${mayReturn.length ? `|back ${mayReturn.join(',')}` : ''}${saidDone.length ? `|said ${saidDone.join(',')}` : ''}`;


/** Machine ids: short, lower-case, safe in a path and a LaunchAgent label. */
export { MACHINE_ID, enrolledMachines, issueMachineToken, revokeMachineToken };

/** A daemon's bearer token: the whole token, and the machine id in it. */
const BEARER = /^Bearer\s+(ffm_([a-z0-9-]+)_[A-Za-z0-9_-]{40,})$/;

/** w8913: how long a replaced credential is dialled before it is told, how often again, and the pause that starts it over. */
export const REPLACED_DIAL = { afterMs: 15 * 60_000, againMs: 24 * 60 * 60_000, gapMs: 10 * 60_000 };

const SANDBOX_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** A machine's sandbox limits as add_machine takes them (docs/machines.md, "Machine sandboxes"). */
export interface SandboxLimits {
  maxSandboxes?: number;
  maxAgentsPerSandbox?: number;
  maxUnity?: number;
  diskWarnGB?: number;
  diskCriticalGB?: number;
  /** Its agent limit (w10894, Machine.agentLimit): the agents mid-turn on it at once, of every kind. */
  agentLimit?: number;
}

/** A machine's pool extras (docs/beast-machine.md): the Library seed, editor priority and the folders never to touch. */
export type PoolExtras = Pick<Machine, 'librarySeed' | 'librarySeedCopy' | 'librarySeedGB' | 'unityBelowNormal' | 'steadyFfu' | 'unityPriorityChosen' | 'playerMaxFps' | 'playerRefusedArgs' | 'slotRepos' | 'commitCheck' | 'protectedPaths' | 'noTimedRuns' | 'noPlayers' | 'playOnly'>;

/**
 * The machines that take no timed runs unless their record says otherwise (w1861). lothsahn, 2026-10-23, after Ben's
 * speech-to-text ran on m5 inside w1780's timed A/B: "The m5 should not be used for timing runs because Ben runs stuff on
 * it personally". add_machine no_timed_runs "" clears one; any other text replaces its reason.
 */
export const NO_TIMED_RUNS: Readonly<Record<string, string>> = {
  m5: 'lothsahn, 2026-10-23: "The m5 should not be used for timing runs because Ben runs stuff on it personally"',
};

/** Why a machine takes no timed runs (w1861): its record's reason, else NO_TIMED_RUNS's; undefined when it takes them. */
export function noTimedRunsOf(m: Pick<Machine, 'id' | 'noTimedRuns'>): string | undefined {
  return m.noTimedRuns !== undefined ? m.noTimedRuns.trim() || undefined : NO_TIMED_RUNS[m.id];
}

/**
 * The machines that run no game players unless their record says otherwise (w4621): no built player and no FFU client, so
 * no timed leg and no pair-run leg goes there; the Unity editor, play mode included, still runs. The m3: Ben's hold after
 * w3704's crash tests took it down twice on 2026-11-08 (w3740, Ben: "m3 crashed again. you really need to stop crashin
 * git. just got it back up again"), carried since in every brief as "no game players and no crash tests on the m3 without
 * Ben's yes" and enforced only by hand until w4621. add_machine no_players "" clears one; any other text replaces its reason.
 */
export const NO_PLAYERS: Readonly<Record<string, string>> = {
  m3: 'Ben\'s hold (w3740, 2026-11-08, "m3 crashed again. you really need to stop crashin git"): no game players and no crash tests on the m3 without Ben\'s yes; the Unity editor, play mode included, is fine',
};

/** Why a machine runs no game players (w4621): its record's reason, else NO_PLAYERS's; undefined when it runs them. */
export function noPlayersOf(m: Pick<Machine, 'id' | 'noPlayers'>): string | undefined {
  return m.noPlayers !== undefined ? m.noPlayers.trim() || undefined : NO_PLAYERS[m.id];
}

// w8509: the work settings (noBuildWork, noLoadTests, noGpuWork) live in shared/workSettings.ts (no imports), read from each
// machine's record (Machine.workSettings, set with machine_settings) over WORK_SETTING_DEFAULTS.
export { WORK_SETTING_DEFAULTS, noBuildWorkOf, noGpuWorkOf, noLoadTestsOf, workBarsOf } from '../shared/workSettings.ts';

/**
 * Why placement sends no timed work to a machine (w1861, w4621): its own no-timed-runs reason, else its no-players one, since
 * a timed leg runs built players (an A/B of two builds) and timed_place cannot tell an editor-only one apart. Placement only:
 * the machine's own bench queue follows noTimedRunsOf, and MachineManager.noTimedRuns adds the no-build-work rule (w8420), so
 * a computer that takes no build or test work gets no_timed_runs there too.
 */
export function timedPlacementRefusalOf(m: Pick<Machine, 'id' | 'noTimedRuns' | 'noPlayers'>): string | undefined {
  const no = noTimedRunsOf(m);
  if (no) return no;
  // w8420, w8509: timed work is build work, GPU work (built players) and a load test
  const bar = kindBarOf(m, 'timed');
  if (bar) return `it ${settingSays(bar.key)}: ${bar.why}`;
  const np = noPlayersOf(m);
  return np ? `it runs no game players, and a timed leg runs them: ${np}; w4621` : undefined;
}

/** The pool settings of a machine (its sandbox_root and limits, with defaults), or null when it has no sandbox_root. Exported for tests. */
export function poolSettingsOf(m: Pick<Machine, 'sandboxRoot'> & SandboxLimits & PoolExtras): SandboxPoolSettings | null {
  // w1946: a play-only computer has no pool, whatever its installer's daemon.json says: no sandbox, no worker.
  if (!m.sandboxRoot || m.playOnly?.trim()) return null;
  const warn = m.diskWarnGB ?? DISK_WARN_GB_DEFAULT;
  return {
    root: m.sandboxRoot,
    maxSandboxes: m.maxSandboxes ?? 3,
    maxAgentsPerSandbox: m.maxAgentsPerSandbox ?? 2,
    maxUnity: m.maxUnity ?? 2,
    diskWarnGB: warn,
    diskCriticalGB: Math.min(m.diskCriticalGB ?? DISK_CRITICAL_GB_DEFAULT, warn),
    ...(m.agentLimit !== undefined ? { maxAgents: m.agentLimit } : {}),
    ...(m.librarySeed ? { librarySeed: m.librarySeed } : {}),
    ...(m.librarySeedCopy ? { librarySeedCopy: m.librarySeedCopy } : {}),
    ...(m.librarySeedGB !== undefined ? { librarySeedGB: m.librarySeedGB } : {}),
    ...(m.unityBelowNormal ? { belowNormal: true } : {}),
    ...(m.steadyFfu ? { steadyFfu: true } : {}),
    ...(m.playerMaxFps ? { playerMaxFps: m.playerMaxFps } : {}),
    ...(m.playerRefusedArgs?.length ? { playerRefusedArgs: m.playerRefusedArgs } : {}),
    ...(m.slotRepos === 'new' || m.slotRepos === 'all' ? { slotRepos: m.slotRepos } : {}),
    ...(m.commitCheck === 'off' ? { commitCheck: 'off' as const } : {}),
    ...(m.protectedPaths?.length ? { protectedPaths: m.protectedPaths } : {}),
  };
}

/**
 * Standing agents a machine without sandboxes may run at once (w536): it takes no workers, so this caps its standing
 * agents alone, as the old main-clone default did.
 */
export const STANDING_CAP_NO_POOL = 2;

/**
 * A machine's one agent limit (w536, w10894): the agents mid-turn on it, each taking one slot, in a game sandbox, in a light
 * agent folder or standing. Its record's agentLimit, which every machine with sandboxes gets when its pool is first known
 * (pinAgentLimit) and machine_settings changes; until then, defaultAgentLimit.
 */
export function agentCap(m: Pick<Machine, 'sandboxRoot'> & SandboxLimits & PoolExtras): number {
  if (m.playOnly?.trim()) return 0; // w1946: it runs no agent at all, standing ones included
  return m.agentLimit ?? defaultAgentLimit(m);
}

/** w10894: a machine with sandboxes and no agent limit yet gets its own, so its sandbox counts never decide it later. */
export function pinAgentLimit(m: Machine): void {
  if (m.agentLimit === undefined && poolSettingsOf({ ...m, playOnly: undefined })) m.agentLimit = defaultAgentLimit(m);
}

/**
 * w10894: gives `m` its agent limit from the settings before it, once; returns what changed, or undefined. Every machine
 * starts at the cap its game sandbox work had: its max_sandbox_agents, else every sandbox full. Neither its game work nor its
 * total (twice that, with light agents) can then rise before someone sets a limit (lothsahn: BEAST and LothLaptop "have CPU
 * issues, so we don't want to drastically increase their load"); from then on machine_settings agentLimit changes it. A cell's record (`cell`)
 * keeps the cap its hub gave it. maxSandboxAgents stays in the record for a rolled-back portal.
 */
export function migrateAgentLimit(m: Machine, cell: boolean): string | undefined {
  if (m.agentLimit !== undefined) return undefined;
  if (cell) {
    if (m.maxSandboxAgents === undefined) return undefined;
    m.agentLimit = m.maxSandboxAgents;
    return `${m.id} ${m.agentLimit}`;
  }
  const pool = poolSettingsOf({ ...m, playOnly: undefined }); // a play-only computer's too, for when that is cleared
  if (!pool) return undefined; // no sandboxes: STANDING_CAP_NO_POOL, or its installer's hello pins it (adoptLayout)
  const total = m.maxSandboxAgents ?? pool.maxSandboxes * pool.maxAgentsPerSandbox;
  m.agentLimit = Math.min(total, SANDBOX_LIMIT_BOUNDS.agentLimit[1]);
  return `${m.id} ${m.agentLimit}`;
}

/**
 * w10397: sandbox editors run at Normal on every machine (lothsahn, 2026-12-26: "run unity at normal priority.  These are
 * build machines--if we want to use them we'll pause the worker."). Once per record, so an add_machine unity_below_normal
 * true given later stays. A `true` the old standard wrote into the machine's config file is counted as the agreed value, so
 * the portal's false is the newer one and goes into the file (portalConfigSync). True when it was done now.
 */
export function migrateUnityPriority(m: Machine): boolean {
  if (m.unityPriorityChosen) return false;
  m.unityPriorityChosen = true;
  m.unityBelowNormal = false;
  m.machineConfigBase = { ...(m.machineConfigBase ?? {}), unityBelowNormal: true };
  return true;
}

/**
 * w10894: why a changed max_agents_per_sandbox would decide nothing on `prev`, naming the setting that would, or undefined.
 * It is only how many agents may share one game sandbox: raising it was once taken for raising the computer's agent limit.
 * Judged on the record as the same call leaves it (its agent_limit, play_only and sandbox_root count).
 */
export function sandboxSeatsRefusal(prev: Pick<Machine, 'id' | 'sandboxRoot'> & SandboxLimits & PoolExtras, change: { sandboxRoot?: string } & SandboxLimits & PoolExtras): string | undefined {
  const seats = change.maxAgentsPerSandbox;
  if (seats === undefined || seats === prev.maxAgentsPerSandbox) return undefined;
  const m = { ...prev, agentLimit: change.agentLimit ?? prev.agentLimit, playOnly: change.playOnly ?? prev.playOnly, sandboxRoot: change.sandboxRoot === undefined ? prev.sandboxRoot : change.sandboxRoot || undefined };
  const pool = poolSettingsOf(m);
  const cap = agentCap(m);
  const why = !pool ? 'it has no game sandboxes' : m.agentLimit !== undefined && Math.min(seats, cap) === Math.min(pool.maxAgentsPerSandbox, cap) ? `at most ${cap} agent${cap === 1 ? '' : 's'} run on it at once` : undefined;
  return why && `max_agents_per_sandbox ${seats} would change nothing on ${m.id}: ${why}. It is only how many agents may share one game sandbox. How many run on the computer is its agent limit, ${cap} now: machine_settings agentLimit`;
}

/** The limit a machine has when nobody set one (machine_settings agentLimit default): every sandbox full, or STANDING_CAP_NO_POOL. */
export function defaultAgentLimit(m: Pick<Machine, 'sandboxRoot'> & SandboxLimits & PoolExtras): number {
  const pool = poolSettingsOf({ ...m, playOnly: undefined });
  return pool ? pool.maxSandboxes * pool.maxAgentsPerSandbox : STANDING_CAP_NO_POOL;
}

/**
 * What the portal's own host takes from this server's config when it becomes a machine (add_machine local, docs/
 * beast-machine.md): the base clone as its main clone, config sandboxRoot as its sandbox root, protected paths (plus
 * this app and its data) and disk thresholds, editors below normal (the live game wins), and this server's own loopback
 * address. Its limits and Library seed are add_machine's own (max_sandboxes, max_unity, library_seed, …; the portal's
 * own pool's limits went with it, w510). Anything add_machine is given explicitly wins. Exported for tests.
 */
export function localMachineDefaults(cfg: Pick<Config, 'port' | 'repo' | 'sandboxRoot' | 'protectedPaths' | 'dataDir' | 'hostGuard'>, root = ROOT) {
  return {
    host: 'localhost',
    portalUrl: `http://127.0.0.1:${cfg.port}`,
    repoPath: cfg.repo.basePath,
    sandboxRoot: cfg.sandboxRoot,
    diskWarnGB: cfg.hostGuard.warnFreeGB,
    diskCriticalGB: Math.min(cfg.hostGuard.criticalFreeGB, cfg.hostGuard.warnFreeGB),
    protectedPaths: [...new Set([...cfg.protectedPaths, root, cfg.dataDir].filter(Boolean))],
  };
}

/**
 * A machine's record turned from the portal's own host (`local`) into one reached over ssh, or back (convert_machine,
 * w466; docs/portal-on-ffbox-host.md change 3). Only how it is reached changes: its id, token, sandboxes, agents,
 * limits, pool settings and protected paths stay, so nothing on the machine moves. To ssh: `sshHost` and a portal URL
 * it can reach (not a loopback one) are needed, and `extras` (the daemon.json settings a local deploy took from the
 * portal's config) are kept for its redeploys. Back to local: this portal's loopback address unless given. Exported for
 * tests and the migration script, which rewrites a copy of state.json the same way.
 */
export function convertMachineRecord(m: Machine, to: 'ssh' | 'local', o: { sshHost?: string; portalUrl?: string; port: number; publicUrl?: string; extras?: DaemonExtras }): Machine {
  const next: Machine = { ...m };
  if (to === 'ssh') {
    if (!m.local) throw new Error(`${m.id} is reached over ssh already`);
    const host = o.sshHost?.trim();
    if (!host || /\s/.test(host)) throw new Error('ssh_host is required: the ssh host alias this portal reaches the machine by (e.g. "beast")');
    const url = (o.portalUrl ?? o.publicUrl ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/\s?#]+$/.test(url)) throw new Error('portal_url is required: the address the machine reaches this portal at, e.g. https://<host>.<tailnet>.ts.net');
    if (/^https?:\/\/(localhost|127\.[\d.]+|\[::1\])(:\d+)?$/i.test(url)) throw new Error(`${url} is a loopback address: a machine reached over ssh reaches the portal by its network address`);
    delete next.local;
    next.host = host;
    next.portalUrl = url;
    const keep = { ...(o.extras?.unityMcpServer ? { unityMcpServer: o.extras.unityMcpServer } : {}), ...(o.extras?.sandboxIdleStopMinutes !== undefined ? { sandboxIdleStopMinutes: o.extras.sandboxIdleStopMinutes } : {}), ...(o.extras?.hostGuard ? { hostGuard: o.extras.hostGuard } : {}) };
    if (Object.keys(keep).length) next.daemonExtras = keep;
    return next;
  }
  if (m.local) throw new Error(`${m.id} is the portal's own host already`);
  const url = (o.portalUrl ?? `http://127.0.0.1:${o.port}`).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s?#]+$/.test(url)) throw new Error(`portal_url ${url} is not a base URL`);
  next.local = true;
  next.host = 'localhost';
  next.portalUrl = url;
  delete next.daemonExtras;
  return next;
}

/**
 * daemon.json extras for the portal's own host (MachineManager.localExtras), from this server's config: the MCP-for-Unity
 * server its workers had, no Max events file of its own, the idle-editor stop, no clean-up of its own, and the host
 * guard (w466). The migration to the VM (server/vmMigration.ts, w499) keeps the ssh-relevant ones when BEAST stops being
 * the portal's host.
 */
export function localDaemonExtras(cfg: Pick<Config, 'unity' | 'hostGuard' | 'hostDiskPaths' | 'limits'>): DaemonExtras {
  const u = cfg.unity;
  return {
    ...(u.mcpServer ? { unityMcpServer: { command: u.mcpServer.command, args: u.mcpServer.args, ...(u.mcpServer.env ? { env: u.mcpServer.env } : {}) } } : {}),
    maxEventsFile: null,
    sandboxIdleStopMinutes: u.idleStopMinutes,
    // No clean-up of its own even before the portal's first welcome: this host's guard cleans this computer.
    cleanup: { everyMinutes: 0, softFreeGB: 0 },
    // The drive watch and remount, its disks and the reaper run in its daemon (w466, D11): the portal hands them over
    // as soon as the daemon's hello says its guard runs, and they stay with BEAST when the portal moves to its VM.
    ...((cfg.hostGuard?.pollSeconds ?? 0) > 0 ? { hostGuard: guardSettingsOf(cfg) } : {}),
  };
}

/** The host guard settings the portal's own host's daemon gets (w466): this server's own guard's, for the same computer. Exported for tests. */
export function guardSettingsOf(cfg: Pick<Config, 'hostGuard' | 'hostDiskPaths' | 'limits'>): MachineGuardSettings {
  const g = cfg.hostGuard;
  return { pollSeconds: g.pollSeconds, warnFreeGB: g.warnFreeGB, criticalFreeGB: g.criticalFreeGB, hysteresisGB: g.hysteresisGB, remountMinFreeGB: g.remountMinFreeGB, hostDiskPaths: [...cfg.hostDiskPaths], reapBrowsersAfterHours: g.reapBrowsersAfterHours, reapEveryMinutes: g.reapEveryMinutes, minFreeRamGB: cfg.limits.minFreeRamGB };
}

/**
 * w7026: the playerMaxFps a deploy or machine_update stores. Unset keeps `prev`, 0 clears the cap (the same as the
 * machine.json portal section leaving it out), else a whole number of frames per second within PLAYER_MAX_FPS_BOUNDS.
 * Exported for tests.
 */
export function playerMaxFpsOption(v: number | undefined, prev: number | undefined): number | undefined {
  if (v === undefined) return prev;
  if (v === 0) return undefined;
  const [min, max] = PLAYER_MAX_FPS_BOUNDS;
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`player_max_fps must be a whole number from ${min} to ${max} frames per second (or 0 for no cap)`);
  return v;
}

/**
 * w7026: the playerRefusedArgs a deploy or machine_update stores. Unset keeps `prev`, an empty list clears the key, else at
 * most 16 flags (shared/machineConfig.ts PLAYER_REFUSED_ARGS_BOUNDS), trimmed, each once. Exported for tests.
 */
export function playerRefusedArgsOption(v: string[] | undefined, prev: string[] | undefined): string[] | undefined {
  if (v === undefined) return prev;
  const why = playerRefusedArgsProblem(v);
  if (why) throw new Error(`player_refused_args: ${why}`);
  return playerRefusedArgsOf(v);
}

/** The limits a deploy stores: each given one checked, an unset one kept from the previous deploy. Exported for tests. */
export function limitOptions(opts: SandboxLimits, prev: SandboxLimits | undefined): SandboxLimits {
  const pick = (k: keyof SandboxLimits, min: number, max: number) => {
    const v = opts[k] ?? prev?.[k];
    if (v !== undefined && (!Number.isInteger(v) || v < min || v > max)) throw new Error(`${k} must be a whole number from ${min} to ${max}`);
    return v;
  };
  // The bounds are shared with the machine config's (w7002, shared/machineConfig.ts SANDBOX_LIMIT_BOUNDS).
  const b = SANDBOX_LIMIT_BOUNDS;
  const out = { maxSandboxes: pick('maxSandboxes', ...b.maxSandboxes), maxAgentsPerSandbox: pick('maxAgentsPerSandbox', ...b.maxAgentsPerSandbox), maxUnity: pick('maxUnity', ...b.maxUnity), diskWarnGB: pick('diskWarnGB', ...b.diskWarnGB), diskCriticalGB: pick('diskCriticalGB', ...b.diskCriticalGB), agentLimit: pick('agentLimit', ...b.agentLimit) };
  if (out.diskWarnGB !== undefined && out.diskCriticalGB !== undefined && out.diskCriticalGB > out.diskWarnGB) throw new Error('disk_critical_gb must not be above disk_warn_gb');
  return out;
}

/**
 * A machine's sandboxes after a daemon snapshot: the daemon's facts (folder, branch, status, editor, git) with the
 * portal's agents kept by id. The label is the sandbox's name and never changes (w575): slot1..N on a worker root,
 * the old names (agent-mcp, shader-blackhole) elsewhere; what a sandbox is doing shows as its agents' titles. Exported
 * for tests.
 */
export function mergeSandboxes(prev: MachineSandbox[] | undefined, list: DaemonSandbox[]): MachineSandbox[] {
  const old = new Map((prev ?? []).map((s) => [s.id, s]));
  return list.map((d) => {
    const was = old.get(d.id);
    return { ...d, purpose: d.id, sessionIds: was?.sessionIds ?? [], ...(was?.madeHere && was.createdAt === d.createdAt ? { madeHere: true } : {}) };
  });
}

/** Whether `branch`, checked out in `sb`, has nothing there that GitHub does not. */
const wholeOnGitHub = ({ git: g }: Pick<MachineSandbox, 'git'>, branch: string): boolean => !!g && g.branch === branch && !g.dirty && !g.untracked && g.ahead === 0;

/** "lothdesktop/sb1" as a machine sandbox reference, or undefined for a plain (host) sandbox id. */
export function parseSandboxRef(ref: string): { machine: string; sandbox: string } | undefined {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9-]*)\s*[/:]\s*([A-Za-z0-9][A-Za-z0-9 _.-]*?)\s*$/.exec(ref);
  return m ? { machine: m[1].toLowerCase(), sandbox: slugify(m[2]) } : undefined;
}

/**
 * How long the portal waits for an update job's report over a daemon's link (w1596). w7646: 25 min before; the job now waits
 * up to 40 min for a daemon still starting (scripts/worker/worker.ts UPDATE_WAIT) and as long again for one put back
 * (linkJob.ts PUT_BACK.busyMs), so its own report, with its log, comes first.
 */
export const LINK_UPDATE_MS = 90 * 60_000;

/** A session whose process runs on a machine; the daemon there runs the real AgentSession. */
export class RemoteSession implements SessionHandle {
  readonly info: SessionInfo;
  lastFrom: 'human' | 'orchestrator' | 'system' = 'human';
  private _liveFlag = false;
  get liveFlag(): boolean {
    return this._liveFlag;
  }
  set liveFlag(v: boolean) {
    if (this._liveFlag === v) return;
    this._liveFlag = v;
    this.link.noteLiveRemote?.(this.info.id, v);
  }
  /** Its daemon reported its process live on the current link (hello or a session report); reset when the link drops. */
  seenLive = false;
  /** w11146: when the portal last stopped its process on purpose (epoch ms): an update meanwhile did not end it. */
  stoppedAt = 0;
  /** w11745: stopped on purpose while its start was on its way to its daemon, and sent nothing since. */
  stoppedStarting = false;
  private readonly link: MachineManager;

  constructor(info: SessionInfo, link: MachineManager) {
    this.info = info;
    this.link = link;
  }

  get live() {
    return this.liveFlag;
  }

  get starting(): boolean {
    return this.link.isStarting(this);
  }

  send(text: string, from: 'human' | 'orchestrator' | 'system' = 'human', uuid: string = randomUUID(), images: ImageInput[] = [], requestedBy?: Requester, attachments: DeliveredAttachment[] = []): string {
    if (requestedBy && from !== 'system') this.info.lastRequestedBy = requestedBy;
    this.link.dispatchSend(this, text, from, uuid, images, requestedBy, attachments);
    this.stoppedStarting = false;
    if (this.info.startWithdrawn) {
      delete this.info.startWithdrawn;
      this.link.touch(this);
    }
    this.lastFrom = from;
    // A new turn ends what it declared about the last one (w691): it says again if a person is still needed.
    if (this.info.waitingOn) {
      delete this.info.waitingOn;
      this.link.touch(this);
    }
    // A new turn: the stop is over (as AgentSession.send), and so is the hold on its sandbox after its daemon went (w613)
    // or the release due after FF Factory stopped it while idle (w656).
    if (this.info.stoppedOnPurpose || this.info.heldSince || this.info.releaseDue) {
      delete this.info.stoppedOnPurpose;
      delete this.info.heldSince;
      delete this.info.releaseDue;
      this.link.touch(this);
    }
    // w11194: a new turn may make work its DONE did not speak of: only a turn that ends with a DONE says it again.
    if (this.info.saidDone) {
      delete this.info.saidDone;
      this.link.touch(this);
    }
    return uuid;
  }

  /**
   * Compact its conversation (w1469): only FF Factory's automatic compaction, and only on a daemon that offered it
   * (undefined otherwise, so server/autoCompact.ts leaves it alone).
   */
  get compact(): ((instructions?: string, by?: Requester, auto?: AutoCompaction) => string) | undefined {
    if (!this.info.machineId || !this.link.canCompact(this.info.machineId)) return undefined;
    return (instructions = '', _by?: Requester, auto?: AutoCompaction) => {
      if (!auto) throw new Error('a worker is compacted only by FF Factory itself');
      return this.link.compactRemote(this, instructions, auto);
    };
  }

  /** Its /compact is running (its daemon's record says so). */
  get compactingNow() {
    return this.info.statusDetail === COMPACTING;
  }

  async interrupt() {
    // Its callers (the UI, the ops worker) do not wait for the answer; the daemon logs it either way.
    void this.interruptAnswered();
  }

  /** Interrupt it, and what its daemon says became of that (w3673; MachineManager.interruptRemote). */
  interruptAnswered(): Promise<string> {
    this.link.stoppedOnPurpose(this);
    return this.link.interruptRemote(this);
  }

  async setMode(mode: PermissionMode) {
    this.info.permissionMode = mode;
    this.link.touch(this);
    this.link.post(this.info.machineId!, { type: 'mode', sessionId: this.info.id, mode }, false);
  }

  stop(onPurpose = true) {
    // Not one its connected daemon had already lost: that one ended before this stop.
    if (onPurpose && (this.liveFlag || !this.link.isOnline(this.info.machineId!))) this.stoppedAt = Date.now();
    if (onPurpose && this.link.isStarting(this)) this.stoppedStarting = true;
    // w11797: before the stop forgets them (stoppedOnPurpose), and saved with it.
    if (onPurpose && (this.link.isStarting(this) || this.link.undelivered(this).length)) this.info.startWithdrawn = new Date().toISOString();
    if (onPurpose) this.link.stoppedOnPurpose(this);
    // A worker stopped on purpose (stop_agent, the UI) keeps its sandbox only until the release pass saves and releases
    // it (w656): new work never starts on its branch or its files, and it is placed again when it resumes.
    if (onPurpose && this.info.kind === 'worker' && this.info.machineSandbox && !this.info.releaseDue && !this.info.placeReleased) {
      this.info.releaseDue = { at: new Date().toISOString(), why: 'it was stopped on purpose' };
      this.link.touch(this);
    }
    this.link.post(this.info.machineId!, { type: 'stop', sessionId: this.info.id, ...(onPurpose ? { pending: true } : {}) }, false);
  }

  decide(requestId: string, allow: boolean, message?: string) {
    if (!this.info.pendingPermissions.some((p) => p.requestId === requestId)) return false;
    this.link.post(this.info.machineId!, { type: 'decide', sessionId: this.info.id, requestId, allow, message });
    return true;
  }

  dispose(by?: string) {
    this.liveFlag = false;
    this.link.post(this.info.machineId!, { type: 'remove', sessionId: this.info.id, ...(by ? { by } : {}), ...(this.link.isSplit(this.info) ? { split: true } : {}) }, false);
    this.link.forget(this);
  }
}

/** No resume, no message sent again: stopped on purpose, or its requests moved to another computer (w11797). */
const staysStopped = (i: SessionInfo) => !!i.stoppedOnPurpose || !!i.noResume?.move;

/** w11797: how long a withdrawn start is withdrawn again at its computer's hello: a daemon holds one only while it runs. */
const WITHDRAWN_MS = 24 * 3600_000;

/** w11545: how many removed sessions a machine's record names, newest last (`Machine.removedSessions`). */
const REMOVED_KEPT = 200;

export interface MachineHooks {
  /** The launch spec for a session on a machine (worker or standing agent). */
  specFor: (info: SessionInfo, m: Machine) => LaunchSpec;
  /** Answers for the MCP tools a session's spec lists. */
  handlersFor: (info: SessionInfo, m: Machine) => Partial<Record<CatalogTool, ToolHandler>>;
  /** w9813: the GitHub throttle's calls a session's daemon forwards (server/ghThrottleHub.ts ghRpc); the answer is JSON text. */
  ghRpc?: (info: SessionInfo, method: GhRpcMethod, args: Record<string, unknown>) => Promise<string>;
  /** w11479: `ff-pr merge`'s clash check (server/clashCheck.ts clashRpc); the answer is JSON text. */
  clashRpc?: (info: SessionInfo, args: Record<string, unknown>) => string | Promise<string>;
  /** w11759: the Google sign-in for a worker's `ff-eval moveTrial` (server/evalAgy.ts), for its daemon; JSON text, or it throws why not. */
  evalAgy?: (info: SessionInfo, args: Record<string, unknown>) => string;
  /** w6998: a move rescue's publish_attachment for worker `info` (stopped or moved), opened by its move_rescue call (M6). */
  rescuePublish?: (info: SessionInfo, m: Machine, args: Record<string, unknown>) => Promise<string>;
  /** The Claude account the last spec built for a session names, in words safe to show (w1031): kept as SessionInfo.ranAs when a process starts. */
  accountOf?: (sessionId: string) => string | undefined;
  /** Whose own Claude tokens that spec gives (w1076), absent for the machine's account: kept as SessionInfo.ranFor. */
  personOf?: (sessionId: string) => string | undefined;
  /** Whose GitHub token and commit identity that spec gives (w10192): kept as SessionInfo.ranGithubFor. */
  githubPersonOf?: (sessionId: string) => string | undefined;
  /**
   * w8703: the model a worker's NEW process starts on when it is not the one its record names (its person's default
   * model, Agents.modelPlan), with the words for the log; undefined: it starts on its own. Never asked for a live process.
   */
  modelFor?: (info: SessionInfo) => { model: string; auto: boolean; why: string; fresh?: true; handOffOpening?: string } | undefined;
  /** w9491, w9590: the hand-off that opens a NEW conversation when modelFor moves a worker to the other engine (`fresh`). */
  freshHandOff?: (info: SessionInfo, opening?: string) => string;
  /** w8703: a worker's new process was sent its start on another model than its last one ran on (`from`): logged by Agents. */
  modelMoved?: (info: SessionInfo, from: string | undefined, why: string) => void;
}

/** w11573: a project_unassign that waits: since when, and for which workers. */
export interface ProjectLeaving {
  since?: string;
  running: LeavingRun[];
}

/**
 * The machines (docs/machines.md): their records, their token auth, and the /machine WebSocket each
 * daemon keeps open. Sessions on a machine live in the SessionManager as RemoteSessions; everything
 * the daemon's AgentSession records (session updates, transcript events, deltas, turn signals) is
 * replayed here into the Store and the session events, so the rest of the app cannot tell.
 */
export class MachineManager {
  private readonly cfg: Config;
  private readonly store: Store;
  private readonly sessions: SessionManager;
  hooks?: MachineHooks;
  /** w10895: a machine's limit on light agent folders while they are retired there, for its daemon's clean-up. */
  lightLimit?: (m: Machine) => number | undefined;
  /** w11174: those of these sessions that a coming build paused (server/buildPlans.ts). */
  buildPaused?: (ids: string[]) => string[];
  /** The attachment store (docs/attachments.md): what daemons may fetch, granted as files are sent to their agents. */
  attachments?: AttachmentStore;
  /** `hash`: the credential hash the link authenticated with (or the portal re-issued since, register): dropRevoked compares it. */
  private readonly links = new Map<string, { ws: WebSocket; lastPong: number; since: number; hash?: string; side?: SideBeat; sideKept?: boolean }>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private readonly tokensFile: string;
  private readonly failures = new Map<string, number[]>();

  /** w11267: why a setting with an end is over (server/heavyWork.ts), or undefined while it holds. */
  settingEnd(e: WorkSettingEntry): string | undefined {
    return heavyEndOf(e, (id) => findWork(this.store, id), Date.now(), (id) => unreadWork(this.store, id));
  }

  constructor(cfg: Config, store: Store, sessions: SessionManager) {
    this.cfg = cfg;
    this.store = store;
    this.sessions = sessions;
    // w8509: the work settings read each machine's own entries (machine_settings) over the defaults
    setWorkSettingsSource((id) => this.store.machines.get(id)?.workSettings, (e) => this.settingEnd(e));
    sessions.placeFull = (s, queued) => this.placeFull(s, queued);
    this.tokensFile = machineTokensFile(cfg.dataDir);
    this.joins = new JoinCodes(machineJoinsFile(cfg.dataDir));
    this.bundles = new UpdateBundles({ dataDir: cfg.dataDir, root: ROOT });
    // A deploy runs in this process: one still marked at boot was cut short by a restart. Left 'deploying', the
    // offline watch (redeployDue) would never redeploy it; its daemon's hello clears the error if it did start.
    for (const m of store.machines.values()) {
      if (m.status !== 'deploying' || m.awaitingInstall) continue; // a worker_install record waits for its installer, w676
      Object.assign(m, { status: 'error', statusDetail: `a portal restart interrupted its deploy${m.statusDetail ? ` (at: ${m.statusDetail})` : ''}` });
      store.putMachine(m);
    }
    for (const m of store.machines.values()) this.forgetRestored(m);
    // max_agents went with main-clone workers (w536): an old record's is dropped, and said once, after index.ts has
    // wired report.
    const dropped: string[] = [];
    for (const m of store.machines.values() as Iterable<Machine & { maxSessions?: number }>) {
      if (m.maxSessions === undefined) continue;
      delete m.maxSessions;
      store.putMachine(m);
      dropped.push(m.id);
    }
    if (dropped.length) {
      const text = `[machines] max_agents is gone (w536): workers run in sandboxes only and standing agents count against the machine's agent cap; dropped it from ${dropped.join(', ')}`;
      setImmediate(() => (this.report ? this.report(text) : console.log(text)));
    }
    // w10894: one agent limit per machine, from the settings before it.
    const limited: string[] = [];
    for (const m of store.machines.values()) {
      const was = migrateAgentLimit(m, !!cfg.cellMode);
      if (!was) continue;
      store.putMachine(m);
      limited.push(was);
    }
    // w10397: editors at Normal on every machine, from the records before it.
    const normal = [...store.machines.values()].filter(migrateUnityPriority);
    for (const m of normal) store.putMachine(m);
    if (normal.length) {
      const text = `[machines] sandbox editors run at Normal priority (w10397); unity_below_normal is off on ${normal.map((m) => m.id).join(', ')}`;
      setImmediate(() => (this.report ? this.report(text) : console.log(text)));
    }
    if (limited.length) {
      const text = `[machines] one agent limit per computer (w10894), every agent takes one slot: ${limited.join(', ')}`;
      setImmediate(() => (this.report ? this.report(text) : console.log(text)));
    }
    // Labels set before w575 (a worker's set_label, set_sandbox_label) give way to the sandbox's name.
    for (const m of store.machines.values()) {
      if (!m.sandboxes?.some((sb) => sb.purpose !== sb.id)) continue;
      m.sandboxes = m.sandboxes.map((sb) => ({ ...sb, purpose: sb.id }));
      store.putMachine(m);
    }
    this.unreported = new UnreportedSends(cfg.dataDir ? path.join(cfg.dataDir, 'unreported-sends.json') : undefined);
    setInterval(() => this.heartbeat(), PING_MS).unref();
    // w5916: each linked daemon hears its machine's hold when it changes, and again every few minutes
    setInterval(() => this.syncRunnerHolds(), RUNNER_HOLD_CHECK_MS).unref();
    // w9551: and its ci_runners plan, when it changes and every few minutes
    setInterval(() => this.syncCiRunnerPlans(), RUNNER_HOLD_CHECK_MS).unref();
  }

  /** Whose ~/.ssh holds the pinned host keys: the portal account's home (tests point it at a folder of their own). */
  sshHome?: string;

  /**
   * The portal's ~/.ssh/known_hosts2 from its machines' registered host keys (server/machineSsh.ts, w568). The pins
   * live in the records (state.json), so the server writes the file again at start (index.ts): a rebuilt or moved
   * portal keeps them.
   */
  pinHostKeys(home = this.sshHome) {
    try {
      const r = writeKnownHosts(this.list(), home);
      if (r === 'not ours') console.warn("machines: ~/.ssh/known_hosts2 is not the portal's (no FF Factory header); the machines' host keys are not pinned there");
    } catch (e) {
      console.warn(`machines: could not write ~/.ssh/known_hosts2: ${(e as Error).message}`);
    }
  }

  /** How the portal checks it gets in over ssh (tests replace it). */
  sshCheck: (host: string) => Promise<{ reachable: boolean; detail: string }> = sshCheck;
  /** w6806: the machine's own time and its daemon log's tail, over ssh (the offline backstop's "still starting" look); tests replace it. */
  daemonLogTail = async (m: Machine): Promise<{ now: number; text: string }> => (await import('./machineDeploy.ts')).daemonLogTail(m.host, m.platform, m.appDir);

  /**
   * A worker installer's ssh registration (POST /machine/ssh, w568): the user and name the portal reaches the machine
   * by, and its sshd's host keys. Kept on the record, pinned in known_hosts2, and the record's ssh host becomes
   * user@host; then a check that ssh gets in with the key the installer authorized there. Only its own host, seen from the
   * request's address `from`, and never a changed key without an owner (w10946, server/machineSshOwn.ts).
   */
  async registerSsh(id: string, ssh: MachineSsh, from: string): Promise<{ host: string; reachable: boolean; detail: string } | { refused: string }> {
    refuseInDryRun(`registering ${id}'s ssh`);
    // What the portal finds out by itself first; the decision and the write are then one step on the records as they are.
    const evidence: SshEvidence = sshUnchanged(this.require(id), ssh)
      ? { from, resolved: [] }
      : await Promise.all([this.sshDeviceOf(from), this.sshResolve(ssh.host)]).then(([device, resolved]) => ({ from, device, resolved }));
    const m = this.require(id);
    const decision = decideSshRegistration(this.list(), m, ssh, evidence);
    if (decision.kind === 'refused') {
      console.warn(`machine ${m.id}: ssh registration of ${ssh.host} from ${from} refused: ${decision.why}`);
      return { refused: decision.why };
    }
    if (decision.kind === 'confirm') return { refused: this.holdSsh(m, ssh, from) };
    // A scan of its sshd may miss a key type: what is pinned stays pinned. Its pinned key back also settles a waiting change.
    const kept = m.ssh && ssh.hostKeys.every((k) => m.ssh!.hostKeys.includes(k)) ? { ...ssh, hostKeys: m.ssh.hostKeys } : ssh;
    return await this.applySsh(m, kept);
  }

  private async applySsh(m: Machine, ssh: MachineSsh) {
    const host = `${ssh.user}@${ssh.host}`;
    this.update(m.id, { ssh, host, sshPending: undefined });
    this.pinHostKeys();
    const r = await this.sshCheck(host);
    console.log(`machine ${m.id}: ssh registered as ${host} (${ssh.hostKeys.length} host key(s) pinned); ${r.reachable ? 'the portal gets in' : `the portal does not get in yet: ${r.detail}`}`);
    return { host, ...r };
  }

  /** w10946: how the portal learns whose address a registration came from, and where the name it gives leads (tests replace both). */
  sshDeviceOf: (address: string) => Promise<SshDevice | undefined> = sshDeviceOf;
  sshResolve: (host: string) => Promise<string[]> = sshResolve;
  /** Tells the owners a changed ssh host key waits for them; at most once an hour per machine (its page always shows it). */
  sshPendingAlert?: (machineId: string, title: string, text: string) => void;
  private readonly sshPendingToldAt = new Map<string, number>();

  /**
   * A changed host key waits on the record for an owner (decideSsh). The old host and pins stay in force: updates go over the
   * daemon's link as before, and the portal's ssh gets in only where the old key still answers.
   */
  private holdSsh(m: Machine, ssh: MachineSsh, from: string): string {
    const change = sshChangeId(ssh);
    const told = `${m.id}'s ssh host key is not the one FF Factory has pinned: an owner confirms it on ${m.id}'s page in FF Factory, then nothing more is needed here. The daemon and its updates work meanwhile`;
    if (m.sshPending?.id === change) return told;
    const fingerprints = ssh.hostKeys.map(keyFingerprint);
    this.update(m.id, { sshPending: { ...ssh, id: change, from, fingerprints, pinned: (m.ssh?.hostKeys ?? []).map(keyFingerprint) } });
    console.warn(`machine ${m.id}: a changed ssh host key from ${from} waits for an owner: ${fingerprints.join(', ')}`);
    const now = Date.now();
    if (now - (this.sshPendingToldAt.get(m.id) ?? -Infinity) >= 60 * 60_000) {
      this.sshPendingToldAt.set(m.id, now);
      this.sshPendingAlert?.(
        m.id,
        `${m.name ?? m.id}: its ssh host key changed`,
        `[machines] ${m.id} registered an ssh host key other than the pinned one (from ${from}). The pinned key stays in force and its updates go on over the daemon's link. ` +
          `An owner (their own click, never an agent) confirms or rejects it on ${m.id}'s page, after comparing the fingerprint there. Expected after its OS or ssh server was installed again; otherwise reject it and look at that computer.`,
      );
    }
    return told;
  }

  /** An owner's decision on machine `id`'s waiting ssh change `change` (w10946). Throws when that is not what waits now. */
  async decideSsh(id: string, change: string, confirm: boolean, by: string): Promise<Machine> {
    refuseInDryRun(`deciding ${id}'s ssh host key`);
    const m = this.require(id);
    const p = m.sshPending;
    if (!p) throw new Error(`no ssh host key of ${m.id} waits for a decision`);
    if (p.id !== change) throw new Error(`${m.id} has registered another key since this page showed it: look at the new fingerprint first`);
    const holder = confirm ? sshHolder(this.list(), m.id, [p.host]) : undefined;
    if (holder) throw new Error(heldText(p.host, holder.id));
    console.log(`machine ${m.id}: changed ssh host key ${confirm ? 'confirmed' : 'rejected'} by ${by}: ${p.fingerprints.join(', ')}`);
    this.sshPendingToldAt.delete(m.id);
    if (confirm) await this.applySsh(m, { user: p.user, host: p.host, hostKeys: p.hostKeys, at: p.at });
    else this.update(m.id, { sshPending: undefined });
    return this.require(m.id);
  }

  /** Whether the portal's ssh gets into machine `id` now, with what its installer registered (w1592). */
  async checkSsh(id: string): Promise<{ host: string; reachable: boolean; detail: string }> {
    const m = this.require(id);
    if (!m.ssh) return { host: m.host, reachable: false, detail: 'no ssh registered yet: its installer registers it' };
    return { host: m.host, ...(await this.sshCheck(m.host)) };
  }

  /**
   * A new PC that joins by itself (w1592, docs/worker-install.md "Adding a machine with a join code"): its worker_install
   * record, waiting, and a one-use code redeemable only from the tailnet device `tailnetName` (default: the id).
   * add_machine's join_code and the dashboard's Add a machine both come here. Throws the refusal (an installed id, a
   * limit out of range); the code is in the answer only, never stored.
   */
  createJoin(o: { id: string; tailnetName?: string; host?: string; portalUrl?: string; limits: JoinLimits; by: string; byUser?: string; playOnly?: string }) {
    const id = o.id.trim().toLowerCase();
    const refusal = joinRefusal({ get: (x) => this.store.machines.get(x) }, id);
    if (refusal) throw new Error(refusal);
    // w1946: a play-only computer joins with the installer's smallest limits (one player-slot pair for its timed runs, the
    // repo clone, no sandbox is ever made there: poolSettingsOf is null for it).
    const limits = checkJoinLimits(o.playOnly?.trim() ? { maxSandboxes: 1, maxAgentsPerSandbox: 1, maxUnity: 1 } : o.limits);
    const tailnetName = (o.tailnetName?.trim() || id).toLowerCase();
    const m = this.deployMachine({ id, workerInstall: true, host: o.host || tailnetName, portalUrl: o.portalUrl, ...limits, ...(o.playOnly?.trim() ? { playOnly: o.playOnly.trim() } : {}) });
    const join = this.joins.create({ machineId: m.id, tailnetName, limits, by: o.by, ...(o.byUser ? { byUser: o.byUser } : {}) });
    this.update(m.id, { statusDetail: `waiting for its join bootstrap on tailnet device ${tailnetName} (code ...${join.last4}, until ${join.expiresAt}): no daemon yet` });
    return { machine: this.require(m.id), join, limits, tailnetName };
  }

  list() {
    return [...this.store.machines.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  require(id: string) {
    const m = this.store.machines.get(id.toLowerCase());
    if (!m) throw new Error(`no machine "${id}"`);
    return m;
  }

  isOnline(id: string) {
    return this.links.has(id);
  }

  /**
   * Each connected machine and the commit its daemon runs (its hello's machine/VERSION), sha undefined when that is not
   * a commit: the ledger cleanup closes a request whose last step was a machine update once each runs its merge (w631).
   */
  daemonVersions(): { id: string; sha?: string }[] {
    return [...this.links.keys()].sort().map((id) => {
      const d = this.hellos.get(id)?.daemon?.trim().toLowerCase();
      return { id, ...(d && /^[0-9a-f]{7,40}$/.test(d) ? { sha: d } : {}) };
    });
  }

  /** Each online machine's load, as its daemon last reported it (protocol 4); kept in memory only. */
  private readonly stats = new Map<string, MachineStats>();

  /**
   * w8913 S4 (docs/multi-project.md §6): the other projects' agents on each machine. On the hub, from each parent daemon's
   * beat (`projects` on `stats`); in a cell, from the hub's census (server/machineCensus.ts CellCensusStore), and then a
   * beat says nothing of it (`occupancyFromBeats` false).
   */
  readonly occupancy = new Occupancy();
  occupancyFromBeats = true;
  /** Whether placement here counts the other projects' agents against a machine's cap: the hub's, never a cell's (its cap is its project's share). */
  countOthers = true;
  /** w8913 S4, a cell: list_machines' lines on the machines its project is not on (CellCensusStore.elsewhereLines). */
  elsewhere?: () => string[];
  /** w11762, a cell: what the computer's main daemon does there (CellCensusStore.mainOf); undefined when the hub has not said. */
  mainDaemon?: (id: string) => MainDaemonFacts | undefined;

  /** w8417: each machine's last report of its live agents a night runs under (machine/longRunHold.ts), and when it came. */
  private readonly longRuns = new Map<string, { holds: LongRunHold[]; at: number; unknown?: string }>();
  /** w11689: since when it is not known whether nights run on a machine (longRunUnsure). */
  private readonly unsureFrom = new Map<string, number>();

  /**
   * w8417: what machine `id`'s daemon said with its stats, every report (absent from an older daemon: none). Only its own
   * sessions are ever looked up under its id (longRunOf), so a machine can hold no other machine's moves.
   */
  noteLongRuns(id: string, holds: unknown, now = Date.now(), unknown?: unknown) {
    const ok = (h: unknown): h is LongRunHold => !!h && typeof (h as LongRunHold).session === 'string' && typeof (h as LongRunHold).what === 'string';
    this.longRuns.set(id, { holds: Array.isArray(holds) ? holds.filter(ok).map((h) => ({ session: h.session, what: h.what.slice(0, 300) })) : [], at: now, ...(typeof unknown === 'string' && unknown ? { unknown: unknown.slice(0, 300) } : {}) });
    if (!this.longRuns.get(id)!.unknown) this.unsureFrom.delete(id); // known again: a later doubt counts from its own start
  }

  /**
   * w8417: the night that runs under worker `session` on machine `id`, in words, or undefined: its daemon's last stats
   * (every 15 s) named it. w11689: an old report (LONG_RUN_FRESH_MS) that names one still counts, for as long as a night
   * may last: the night does not end because its computer stopped reporting.
   */
  longRunOf(id: string, session: string, now = Date.now()): string | undefined {
    const r = this.longRuns.get(id);
    if (!r || now - r.at > NIGHT_MAX_MS) return undefined;
    return r.holds.find((h) => h.session === session)?.what;
  }

  /**
   * w11689: why it is not known whether a night runs under a worker of online machine `id`: its daemon has not reported yet
   * (this portal just started, or its link dropped), not for LONG_RUN_FRESH_MS, or could not read a night's state.
   * Undefined when it is known. The words stay the same while the reason does (callers log and save them).
   */
  longRunUnsure(id: string, now = Date.now()): string | undefined {
    const r = this.longRuns.get(id);
    const why = !this.isOnline(id)
      ? undefined
      : !r
        ? `${id} has not reported its running nights yet`
        : (r.unknown ?? (now - r.at > LONG_RUN_FRESH_MS ? `${id} last reported its running nights over ${LONG_RUN_FRESH_MS / 60_000} min ago` : undefined));
    if (!why) this.unsureFrom.delete(id);
    else if (!this.unsureFrom.has(id)) this.unsureFrom.set(id, now);
    return why;
  }

  /** How long longRunUnsure has answered so for `id`, ms. */
  longRunUnsureFor(id: string, now = Date.now()): number {
    return now - (this.unsureFrom.get(id) ?? now);
  }

  /**
   * The night under a worker, or "perhaps a night (why)" while it is not known: what keeps its process from an idle stop or a
   * move. The doubt counts for as long as a night may last, so a state folder that never reads does not hold a machine for good.
   */
  nightOrUnsure(id: string, session: string): string | undefined {
    const night = this.longRunOf(id, session);
    if (night) return night;
    const unsure = this.longRunUnsure(id);
    return unsure && this.longRunUnsureFor(id) <= NIGHT_MAX_MS ? `perhaps a night (${unsure.replaceAll(',', ';')})` : undefined;
  }

  statsOf(id: string): MachineStats | undefined {
    return this.stats.get(id);
  }

  /** Each machine's recent CPU reports (w2054): its daemon's loadPct, each the share busy since its last report (STATS_MS, 15 s). */
  private readonly cpuSamples = new Map<string, { at: number; pct: number }[]>();

  /**
   * Its CPU use over the last CPU_WINDOW_MS, %, the mean of its daemon's reports in that window (w2054: placement spills past a
   * computer at placement.spillAtPercent). One report is 15 s, and a compile or a domain reload fills it alone; a minute's mean
   * is what the machine is running. Undefined when it reported none in the window (offline, or a daemon that sends no stats).
   */
  cpuOf(id: string, now = Date.now()): number | undefined {
    const xs = (this.cpuSamples.get(id) ?? []).filter((x) => now - x.at <= CPU_WINDOW_MS);
    return xs.length ? Math.round(xs.reduce((a, x) => a + x.pct, 0) / xs.length) : undefined;
  }

  /** Record a CPU report from a machine's stats message (w2054). */
  noteCpu(id: string, pct: number, now = Date.now()): void {
    if (!Number.isFinite(pct)) return;
    const xs = (this.cpuSamples.get(id) ?? []).filter((x) => now - x.at <= CPU_WINDOW_MS);
    xs.push({ at: now, pct: Math.max(0, Math.min(100, pct)) });
    this.cpuSamples.set(id, xs);
  }

  /**
   * A person playing Final Factory on machine `id` now, or its grace after (w1894, machine/personPlay.ts), as its daemon's
   * stats said within PERSON_PLAY_STALE_MS while it is online; undefined otherwise (a daemon gone holds nothing).
   */
  /**
   * w4589: worker `session`'s own background jobs at work on machine `id`, as its daemon's last stats said (the leftover
   * sweep's busyJobs), or undefined: none, the machine offline, or stats older than BUSY_JOB_STALE_MS.
   */
  busyJobOf(id: string, session: string, now = Date.now()): BusyJob | undefined {
    const s = this.stats.get(id.toLowerCase()) ?? this.stats.get(id);
    if (!s?.unity?.busyJobs || !this.isOnline(id) || now - Date.parse(s.at) > BUSY_JOB_STALE_MS) return undefined;
    return s.unity.busyJobs.find((j) => j.session === session);
  }

  personPlayOf(id: string, now = Date.now()): PersonPlayReport | undefined {
    const s = this.stats.get(id);
    if (!s?.personPlay || !this.isOnline(id) || now - Date.parse(s.at) > PERSON_PLAY_STALE_MS) return undefined;
    return s.personPlay;
  }

  /**
   * w6949: the portal's effective values for machine `m`, as its machine config's portal section (PORTAL_CONFIG_KEYS)
   * holds them: its record, the hard-coded sets' answer (NO_TIMED_RUNS, NO_PLAYERS) and config.json's machines section.
   * Undefined values are left out, as seedMachineConfig leaves them out.
   */
  configValuesOf(m: Machine): Record<string, unknown> {
    const v: Record<string, unknown> = {
      maxSandboxes: m.maxSandboxes,
      maxAgentsPerSandbox: m.maxAgentsPerSandbox,
      maxUnity: m.maxUnity,
      agentLimit: m.agentLimit,
      diskWarnGB: m.diskWarnGB,
      diskCriticalGB: m.diskCriticalGB,
      librarySeed: m.librarySeed,
      librarySeedCopy: m.librarySeedCopy,
      librarySeedGB: m.librarySeedGB,
      unityBelowNormal: m.unityBelowNormal,
      steadyFfu: m.steadyFfu,
      playerMaxFps: m.playerMaxFps,
      playerRefusedArgs: m.playerRefusedArgs,
      slotRepos: m.slotRepos,
      commitCheck: m.commitCheck,
      protectedPaths: m.protectedPaths,
      noTimedRuns: noTimedRunsOf(m),
      noPlayers: noPlayersOf(m),
      playOnly: m.playOnly,
      noSsh: m.noSsh,
      personPlay: this.personPlayFor?.(m.id),
      activityPause: this.activityFor?.(m.id),
      cleanup: this.cleanupFor?.(m.id),
    };
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined));
  }

  /**
   * w7002: sets machine `id`'s config.json machines value `key` (personPlay, activityPause, cleanup) to the file's (set by
   * server/index.ts, through setAppConfig and its bounds); throws as setAppConfig does.
   */
  setMachineAppConfig?: (id: string, key: 'personPlay' | 'activityPause' | 'cleanup', value: Record<string, unknown>) => void;
  /** w7002: each machine's last write sent to its file, so one its daemon did not make is sent again at most every 10 minutes. */
  private mcWrites = new Map<string, { json: string; at: number }>();
  /**
   * w7002 review 3, 4: each machine's writes to its file its daemon is not done with yet (the report's portalSeq is below
   * the last one's seq), for 15 minutes after the last at most. Until it is, those keys are the portal's: the file may show an
   * older write of its own, which a person has changed since. Once it is, a key the file shows as sent is the agreement.
   * A daemon that sends no portalSeq (an older one) is done with a key once its file shows the value.
   */
  private mcSent = new Map<string, { seq: number; at: number; values: Map<string, unknown[]> }>();
  /** w7080: mcSent of machine `m`, from its record after a portal restart (machineConfigSent). */
  private sentOf(m: Machine) {
    const kept = this.mcSent.get(m.id);
    if (kept) return kept;
    const r = m.machineConfigSent;
    if (!r || typeof r.seq !== 'number' || typeof r.at !== 'number' || !r.values || typeof r.values !== 'object') return undefined;
    const v = { seq: r.seq, at: r.at, values: new Map(Object.entries(r.values).filter(([, vs]) => Array.isArray(vs))) };
    this.mcSent.set(m.id, v);
    return v;
  }
  /** w7080: mcSent of machine `m` set (or dropped), and kept on its record so a restarted portal has it. */
  private keepSent(m: Machine, v: { seq: number; at: number; values: Map<string, unknown[]> } | undefined) {
    if (v && v.values.size) {
      this.mcSent.set(m.id, v);
      m.machineConfigSent = { seq: v.seq, at: v.at, values: Object.fromEntries(v.values) };
    } else {
      this.mcSent.delete(m.id);
      delete m.machineConfigSent;
    }
  }
  private mcSeq = 0;
  /** w7002 review P2-1: a write not yet in the file is sent again after its 10 minutes while the machine stays connected. */
  private mcRetry = new Map<string, NodeJS.Timeout>();
  /** w7002: each enforcing machine's last pass (portalConfigSync), for list_machines. */
  readonly mcSyncs = new Map<string, PortalConfigSync>();

  /**
   * w7002, enforce: machine `m`'s portal values and its config file made one, when its daemon trusts the file
   * (portalConfigSync): the portal takes what changed in the file, and its own values a person changed (or the file leaves
   * out) go to the daemon, which writes them into the file (machine_config_portal). Any other machine is left as it is.
   * Returns whether a record value the daemon's pool runs by changed (the caller sends it a welcome).
   */
  syncMachineConfig(m: Machine, again = true): boolean {
    const r = m.info?.machineConfig;
    if (!r || r.mode !== 'enforce' || r.trusted !== true || r.state !== 'ok' || !r.portal) return false;
    // The portal's own writes (mcSent): the ones the daemon is done with and its file shows are the agreement; the rest
    // are still the portal's.
    let base = m.machineConfigBase;
    const sent = this.sentOf(m);
    if (sent) {
      // Any value the portal sent for a key since the last agreement may be the one the file shows: an earlier write can land
      // and a later one fail (w7002 review 5).
      const done = (r.portalSeq !== undefined && r.portalSeq >= sent.seq) || Date.now() - sent.at > 15 * 60_000;
      for (const [k, vs] of sent.values) {
        const fileOf = r.portal ?? {};
        const i = vs.findIndex((v) => (v === null ? fileOf[k] === undefined : samePortalValue(k, fileOf[k], v)));
        if (i < 0 && !done) continue;
        if (i >= 0) {
          base = { ...(base ?? {}) };
          if (vs[i] === null) delete base[k];
          else base[k] = r.portal[k];
        }
        // The values sent after the one shown are still on their way until the daemon is done (w7002 review 5, delta).
        if (done || i === vs.length - 1) sent.values.delete(k);
        else sent.values.set(k, vs.slice(i + 1));
      }
      this.keepSent(m, sent);
    }
    const pending = [...(this.sentOf(m)?.values.keys() ?? [])];
    // A root install's sandbox count is its installer's (adoptLayout, setRootSettings): it goes into the file, never back.
    const s = portalConfigSync(r.portal, this.configValuesOf(m), base, { dropped: r.dropped, installOwned: m.root ? ['maxSandboxes'] : [], pending });
    const rec = m as unknown as Record<string, unknown>;
    let repool = false;
    for (const t of s.plan.take) {
      const home = PORTAL_KEY_HOMES[t.key as keyof typeof PORTAL_KEY_HOMES];
      if (home === 'record') {
        if (t.to === undefined) delete rec[t.key];
        else rec[t.key] = t.to;
        repool = true;
      } else if (home === 'appConfig') {
        try {
          this.setMachineAppConfig?.(m.id, t.key as 'personPlay' | 'activityPause' | 'cleanup', t.to as Record<string, unknown>);
          // The daemon runs by them: sent now, as set_app_config sends them, not at its next connect (w7002 review P1-2).
          // personPlay goes with its bench priorities every minute.
          if (t.key === 'activityPause') this.pushActivityConfig(m.id);
          if (t.key === 'cleanup') {
            const c = this.cleanupFor?.(m.id);
            if (c) this.post(m.id, { type: 'cleanup_config', config: c }, false);
          }
        } catch (e) {
          // Not taken: the agreement stays where it was, so the next report tries again.
          console.log(`machine config (w7002): ${m.id}'s ${t.key} from its file was not set: ${(e as Error).message}`);
          if (m.machineConfigBase && t.key in m.machineConfigBase) s.base[t.key] = m.machineConfigBase[t.key];
          else delete s.base[t.key];
        }
      }
    }
    // A take the portal could not hold as the file has it (personPlay's `who`, filled in by the config's defaults) keeps the
    // file's value as the agreement, so a second pass at once writes what the portal holds into the file, and the two agree
    // from then on (w7002 review 3; making the portal's value the agreement took it again on every report).
    const now = this.configValuesOf(m);
    const unheld = s.plan.take.some((t) => !samePortalValue(t.key, now[t.key], t.to));
    if (s.plan.take.length) console.log(`machine config (w7002): ${m.id} took ${s.plan.take.map((t) => t.key).join(', ')} from its file`);
    m.machineConfigBase = s.base;
    this.store.putMachine(m);
    this.mcSyncs.set(m.id, s);
    const json = JSON.stringify(s.write);
    if (json === '{}') this.mcWrites.delete(m.id);
    const last = this.mcWrites.get(m.id);
    const due = last && last.json === json ? last.at + 10 * 60_000 - Date.now() : 0;
    if (json !== '{}' && due <= 0 && this.links.has(m.id)) {
      this.mcWrites.set(m.id, { json, at: Date.now() });
      // A seq from the clock: a restarted portal's next is still above any its daemon is done with.
      const seq = (this.mcSeq = Math.max(Date.now(), this.mcSeq + 1));
      // Its 15 minutes count from the last new value, not from a resend of the same ones.
      const was = this.sentOf(m);
      const out = was?.values ?? new Map<string, unknown[]>();
      let fresh = !was;
      for (const [k, v] of Object.entries(s.write)) {
        // Every send in order, repeats included ([3, 4, 3]): a report matches its first, and what was sent after it still waits.
        // A resend of the same last value adds nothing (w7002 review 5, delta 2).
        const vs = out.get(k) ?? [];
        if (!vs.length || JSON.stringify(vs[vs.length - 1]) !== JSON.stringify(v)) {
          vs.push(v);
          fresh = true;
        }
        out.set(k, vs.slice(-20));
      }
      this.keepSent(m, { seq, at: fresh || !was ? Date.now() : was.at, values: out });
      this.store.putMachine(m);
      this.post(m.id, { type: 'machine_config_portal', values: s.write, seq }, false);
      console.log(`machine config (w7002): ${m.id}'s file gets the portal's ${Object.keys(s.write).join(', ')}`);
    } else if (json !== '{}' && this.links.has(m.id) && !this.mcRetry.has(m.id)) {
      const timer = setTimeout(() => {
        this.mcRetry.delete(m.id);
        this.machineConfigChanged(m.id);
      }, due + 1000);
      timer.unref?.();
      this.mcRetry.set(m.id, timer);
    }
    if (unheld && again) {
      const second = this.syncMachineConfig(m, false);
      // list_machines still says what the first pass took.
      const s2 = this.mcSyncs.get(m.id);
      if (s2) s2.plan.take = [...s.plan.take, ...s2.plan.take];
      return second || repool;
    }
    return repool;
  }

  /** w7002: after a person changed machine values on the portal (one machine, or every machine), their files get them. */
  machineConfigChanged(id?: string) {
    for (const m of this.list()) {
      if (id !== undefined && m.id !== id) continue;
      if (this.syncMachineConfig(m)) this.links.get(m.id)?.ws.send(JSON.stringify(this.welcomeOf(m) satisfies ToDaemon));
    }
  }

  /** w1894: machine `id`'s config machines.personPlay, sent with its bench priorities (set by server/index.ts). */
  personPlayFor?: (machineId: string) => { enabled: boolean; graceMinutes: number; who?: string };

  allStats(): Record<string, MachineStats> {
    return Object.fromEntries(this.stats);
  }

  /** A daemon reported its Mac's own Claude login's usage (wired by index.ts to the UsageTracker). */
  onUsage?: (machineId: string, account: AccountIdentity, usage: PlanUsage) => void;

  // ---------------------------------------------------------------- the offline watchdog

  /** When each machine was last seen going offline (or this server started without it). */
  private offlineSince = new Map<string, number>();
  private lastAutoDeploy = new Map<string, number>();
  /** w6806: when each machine's daemon last dialled the portal (a link opened, or one the tailnet gate refused). */
  private lastDial = new Map<string, number>();
  /** w6806: why the offline backstop last held for each machine, so the journal says it once. */
  private backstopHeld = new Map<string, string>();
  /** w6806: since when ssh has answered a machine that stays offline, without a gap over reachGapMs, and its last answer. */
  private sshReach = new Map<string, { since: number; last: number }>();
  /** The outside-watch config for a machine (null: it does not watch; wired by index.ts). */
  outsideWatchFor?: (machineId: string) => OutsideWatchConfig | null;

  /** Send every connected daemon its outside-watch config (after it changed). */
  pushOutsideWatch() {
    for (const id of this.links.keys()) {
      const c = this.outsideWatchFor?.(id);
      if (c !== undefined) this.post(id, { type: 'outside_watch', config: c }, false);
    }
  }

  /** Tells the orchestrator (wired by index.ts). */
  report?: (text: string) => void;
  /** The pending join codes (w1592, server/machineJoin.ts). */
  readonly joins: JoinCodes;
  /** A machine has been offline OFFLINE_ALERT_MS with work waiting on it (w1249; wired by index.ts: the orchestrator and a push). */
  offlineAlert?: (machineId: string, title: string, text: string) => void;
  /**
   * w8521 (lothsahn: "if it can't be killed, alert instead"): a daemon its supervisor could not end, or a stuck episode it gave
   * up on without a reboot (wired by index.ts like offlineAlert: the orchestrator and a push). Once per pid, once per episode.
   */
  stuckAlert?: (machineId: string, title: string, text: string) => void;
  /** The machines offlineAlert told about, with when they went offline, until they are back. */
  private offlineAlerted = new Map<string, number>();
  /**
   * A machine's worker fence failed, or is back (w5555; wired by index.ts like offlineAlert: the orchestrator and a push).
   * Called once per failure: on the change to failed, and once more when a failed fence is on or off again.
   */
  fenceAlert?: (machineId: string, title: string, text: string) => void;
  /**
   * A known machine's daemon link was refused by the tailnet-only check (w5575; wired by index.ts like offlineAlert: the
   * orchestrator and a push). Without it a refused machine looks like any offline one, whose alert says to ask nobody.
   */
  linkRefusedAlert?: (machineId: string, title: string, text: string) => void;
  /** w11546: a daemon that runs child daemons said hello, after its project_sync. Wired by index.ts on the hub. */
  onChildDaemonsHello?: (machineId: string) => void;
  /** w11546: a computer's record is gone. Wired by index.ts on the hub. */
  onRemoved?: (machineId: string) => void;
  /** w8913 S3: the projects a machine is assigned to (server/projects.ts assignedTo), sent as project_sync at each hello that offers childDaemons. Wired by index.ts on the hub. */
  projectsFor?: (machineId: string) => { project: string; cap: number; reserve: number; profile?: 'light' | 'full' }[];
  /** w11567: the projects whose own record says this machine is not theirs (project_sync's `gone`). */
  projectsGone?: (machineId: string) => string[];
  /** w8946: called when a machine connects advertising fullProfileChild, so pending full-profile assignments can attach. */
  onFullProfileHello?: (machineId: string) => void;
  /**
   * w8913 S5a: the remote cells a machine runs (server/projects.ts remoteOn) with the hub's secret of each, sent as
   * cell_secret at each hello that offers cellSecrets. Wired by index.ts on the hub.
   */
  cellSecretsFor?: (machineId: string) => { project: string; secret: string }[];
  /** w8913 S5a: what each machine last said of a remote cell's secret (cell_secret_saved), by "<machine>/<project>". */
  readonly cellSecretSaid = new Map<string, { ok: boolean; said: string }>();
  /** w11545: a parent daemon carried out a project_unassign (project_unassigned). Wired by index.ts on the hub. */
  onUnassigned?: (machineId: string, project: string) => void;
  /** w8913 S3: a parent daemon's word on one of its children (project_rollout): told to the admin. Wired by index.ts. */
  childAlert?: (machineId: string, project: string, ok: boolean, why: string | undefined) => void;
  /** When linkRefusedAlert last told about each machine (once an hour per machine). */
  private linkRefusedAt = new Map<string, number>();
  /**
   * w8913: a second daemon on a connected machine keeps dialling with the credential its current one replaced (wired by
   * index.ts like linkRefusedAlert). Told after REPLACED_DIAL.afterMs of it, then once a day.
   */
  replacedDialAlert?: (machineId: string, title: string, text: string) => void;
  /** Refused dials with a machine's replaced credential: since when, the last one, and when replacedDialAlert last told. */
  private replacedDials = new Map<string, { since: number; last: number; told?: number }>();

  /** Its daemon's worker fence report (w5555, machine/fenceGate.ts): stored on the machine, alerted when it fails. */
  takeFence(id: string, raw: unknown): void {
    const f = fenceReportOf(raw);
    if (!f) return;
    const m = this.store.machines.get(id);
    if (!m) return;
    const was = m.fence?.state;
    this.update(id, { fence: f });
    const name = m.name ?? id;
    if (f.state === 'failed' && was !== 'failed') {
      console.log(`machine ${id}: worker fence FAILED (${f.why ?? 'no reason given'}): its sandbox workers are held`);
      this.fenceAlert?.(
        id,
        `${name}: worker fence failed`,
        withOutsideText(
          `[machine ${id}] The worker fence on ${name} failed. Its daemon holds every sandbox worker so none starts unfenced, and placement sends work to other machines. Fix the fence (its daemon log says why; a daemon restart probes again) or switch it off on purpose with ops_worker machine_update worker_fence off (docs/worker-root.md, "When the fence fails").`,
          { kind: 'computer', id },
          f.why ?? 'no reason given',
        ),
      );
    } else if (was === 'failed' && (f.state === 'on' || f.state === 'off')) {
      console.log(`machine ${id}: worker fence ${f.state} again: its sandbox workers start`);
      this.fenceAlert?.(id, `${name}: worker fence ${f.state}`, `[machine ${id}] The worker fence on ${name} is ${f.state === 'on' ? 'on again' : 'switched off'}: its sandbox workers start again.`);
    }
  }

  // ---------------------------------------------------------------- agents cut off by a dropped link

  /** Agents that were mid-turn when a machine's link dropped: resumed if its daemon comes back without them. */
  private readonly cutOff = new Map<string, { at: number; why: string; sessions: string[] }>();
  /** When each machine's link last dropped while this server ran (w2433: the sandbox holds restart from its return). */
  private readonly droppedAt = new Map<string, number>();
  /**
   * Workers cut off mid-turn by a machine's link dropping (w2433, wired by index.ts to the ledger): their requests are
   * marked Blocked on the machine. Returns the workers that got a gate, whose resume the gate's clearing does.
   */
  workersCutOff?: (machineId: string, sessionIds: string[], players?: Record<string, string>, drop?: DropFacts) => string[];
  /**
   * w11611: a machine said hello: its boot time settles the crash holds its drop left unproven (Orchestrators.settleCrashHolds).
   * True when a hold came or went, so its guard hears it at once.
   */
  crashEvidence?: (machineId: string, bootedAt: string | undefined, live: ReadonlySet<string>) => boolean;
  /** w11611: the boot time each machine's last hello said. */
  private readonly bootedAt = new Map<string, string>();
  /** w3740: the last game player or exclusive timing ticket each worker held on each machine (server/crashHolds.ts). */
  private readonly playerSeen = new Map<string, PlayerSeen>();
  /** Workers the daemon's hello reports still running after a drop (w2474): the wait their cut-off gave them goes. */
  workersLived?: (machineId: string, sessionIds: string[]) => void;
  /** w5942: its daemon refused a start at its agent cap (AGENT_CAP_REFUSAL), with the daemon's words. */
  capRefused?: (machineId: string, why: string) => void;
  /** w5942: a start its daemon took went through (its first mid-turn report): its count had room. */
  capStarted?: (machineId: string) => void;
  /** w11745: a worker stopped on purpose, and sent nothing since, begins a turn: its start was on its way. Set by Agents. */
  strayBegan?: (sessionId: string) => void;
  /** Why the next drop of a machine's link is expected (a forced redeploy, a daemon restart); false: do not resume. */
  private readonly dropWhy = new Map<string, string | false>();

  /**
   * Say why a machine's link is about to drop: the resume message names it, and `false` (a daemon stopped on
   * purpose) means its agents stay stopped.
   */
  expectDrop(machineId: string, why: string | false) {
    this.dropWhy.set(machineId, why);
    // Stopped on purpose, also when its link was already down: nothing cut off earlier is resumed later.
    if (why === false) this.cutOff.delete(machineId);
  }

  /**
   * An agent stopped or interrupted on purpose (stop_agent, interrupt_agent, the UI): its turn is over, whatever the
   * daemon still has or reports, so no dropped link resumes it, one that already dropped included, until it is sent
   * a message again (RemoteSession.send). Kept in the store: a portal restart does not forget it.
   */
  stoppedOnPurpose(s: RemoteSession) {
    s.info.stoppedOnPurpose = true;
    delete s.info.heldSince;
    delete s.info.turnOpenSince;
    delete s.info.backgroundTasks;
    delete s.info.backgroundJobs;
    // No process to report back (the daemon lost it, or the link is down): it is not running.
    if (!s.live && MID_TURN.has(s.info.status)) Object.assign(s.info, { status: 'stopped', pendingPermissions: [] });
    for (const c of this.cutOff.values()) c.sessions = c.sessions.filter((sid) => sid !== s.info.id);
    this.unreported.dropAll(s.info.id);
    this.liveOnlySent.delete(s.info.id);
    this.store.putSession(s.info);
  }

  /**
   * The daemon is back (hello): agents that were mid-turn when its link dropped and that it no longer runs (it
   * was redeployed, restarted or crashed; not a network blip, after which they are still live) get a resume
   * message, as after a portal restart. Only an outdated daemon (a protocol this portal no longer drives) cannot start
   * them: that waits for its redeploy. One that merely has an update available resumes them at once (w605).
   */
  /**
   * w5942, warn only: workers on `machineId` whose work moved to another computer (SessionInfo.movedAway) but that its daemon
   * still runs, or that a resume after its drop would wake: each would act on a request a newer worker now carries. Journalled
   * and reported; nothing is stopped or skipped yet (lothsahn's lockout rule: warn first, enforce in its own reviewed change).
   */
  private warnMovedAway(machineId: string, sids: string[], what: string) {
    if (!sids.length) return;
    const line = sids.map((sid) => {
      const m = this.handle(sid)!.info.movedAway!;
      return `${sid} (its work moved to ${m.to} at ${m.at.slice(11, 19)}Z)`;
    });
    console.warn(`machines: ${machineId}: ${what}: ${line.join(', ')}: a newer worker carries its work (w5942, warn only)`);
    this.report?.(`[machines] ${machineId}: ${sids.length} worker(s) whose work moved elsewhere: ${what}: ${line.join(', ')}. A newer worker carries that work, so two may act on one request (w5942, warn only).`);
  }

  /**
   * w5950: what enforcing (config movedAwayWorkers "on") does with moved-away workers (Agents.enforceMovedAway, wired at
   * boot): answers the ones it took off this machine (stopped, or not to be resumed) with each one's new workers; the rest
   * it kept, and journalled why. Unset (a test without Agents): nothing is enforced.
   */
  enforceMovedAway?: (machineId: string, sids: string[], how: 'live' | 'resume') => Map<string, string[]>;

  /** w5950: the moved-away workers of `sids` this hello or resume handles: warned ("warn"), enforced ("on") or neither ("off"). */
  private movedAwayCheck(machineId: string, sids: string[], how: 'live' | 'resume', what: string): Map<string, string[]> {
    const mode = movedAwayMode(this.cfg.movedAwayWorkers);
    const moved = sids.filter((sid) => this.handle(sid)?.info.movedAway);
    if (mode === 'off' || !moved.length) return new Map();
    if (mode === 'warn' || !this.enforceMovedAway) {
      this.warnMovedAway(machineId, moved, what);
      return new Map();
    }
    return this.enforceMovedAway(machineId, moved, how);
  }

  private resumeCutOff(machineId: string, live: Set<string>, now = Date.now()) {
    const c = this.cutOff.get(machineId);
    if (!c || this.outdated(machineId)) return;
    this.cutOff.delete(machineId);
    const all = c.sessions.filter((sid) => !live.has(sid) && this.handle(sid) && !staysStopped(this.handle(sid)!.info));
    if (!all.length) return;
    const tooOld = now - c.at > RESUME_WITHIN_MS;
    // w5942 warns (the default); w5950's "on" takes a worker whose work moved off it while its computer was away out of the
    // resume, when a started new worker holds each of its requests (movedAwayEnforce.ts), and tells that worker instead.
    const taken = this.movedAwayCheck(machineId, all, 'resume', tooOld ? 'cut off too long ago to resume by itself' : 'would not resume (it resumes for now)');
    const gone = all.filter((sid) => !taken.has(sid));
    const when = new Date(c.at).toLocaleTimeString();
    if (tooOld) {
      // w5950 (e): a moved-away worker is not one to message: its new worker carries the work.
      const movedOn = (sid: string) => this.handle(sid)?.info.movedAway;
      const toMessage = gone.filter((sid) => !movedOn(sid));
      const away = gone.filter((sid) => movedOn(sid));
      const awayText = away.length ? ` ${away.map((sid) => `${sid} (its work moved to ${movedOn(sid)!.to} at ${movedOn(sid)!.at.slice(11, 19)}Z: message the worker its request is with now, not this one)`).join(', ')}.` : '';
      if (gone.length) this.report?.(`[machines] ${machineId} is back; ${gone.length} agent(s) were mid-turn when its daemon ${c.why} at ${when}, too long ago to resume by themselves: ${gone.join(', ')}.${toMessage.length ? ` Message ${toMessage.length === gone.length ? 'them' : toMessage.join(', ')} to continue.` : ''}${awayText}`);
      return;
    }
    const resumed: string[] = [];
    for (const sid of gone) {
      // w10691: cut off before it took its message: that message says what to do, the general one would not.
      if (this.redeliver(this.handle(sid)!, `the daemon on ${machineId} ${c.why} before its worker took it`, now)) {
        resumed.push(sid);
        continue;
      }
      try {
        this.sessions.send(
          sid,
          `[machine ${machineId}] The FF Factory daemon on this machine ${c.why} at ${when} while you were mid-turn, which stopped your turn. Your folder is as you left it. Check git status for half-written edits, re-pin your Unity instance if you use one (mcpforunity://instances, then set_active_instance; the editor may have restarted), and continue where you left off.`,
          'system',
        );
        resumed.push(sid);
      } catch (e) {
        this.report?.(`[machines] ${machineId}: could not resume ${sid} after its daemon ${c.why}: ${(e as Error).message}`);
      }
    }
    if (resumed.length) this.report?.(`[machines] ${machineId} is back after its daemon ${c.why}; resumed ${resumed.length} agent(s) that were mid-turn: ${resumed.join(', ')}.`);
  }

  // ---------------------------------------------------------------- agents whose host died under them (w2884)

  /** Workers resumed after their agent host died, and when: one resumed within HOST_DIED_AGAIN_MS is not resumed again. */
  private readonly hostDiedResumed = new Map<string, number>();
  /** A note on the open requests a worker holds (wired by Agents to the ledger, w2884). */
  workerNote?: (sessionId: string, text: string) => void;

  /**
   * Its daemon, still connected, reports a worker's agent host dead mid-turn (machine/agentHost.ts: "its agent host
   * stopped unexpectedly", "is gone", "gave no heartbeat"): nothing else resumes it (resumeCutOff is for a dropped link,
   * and its turn's end never comes), so w2879's worker sat Stalled 40 min and w2872's until a person messaged it. It is
   * resumed once, in its own sandbox (held meanwhile), with a note on its requests; a second death within the hour is
   * only noted, so a host that dies at every start does not loop.
   */
  private hostDied(machineId: string, s: RemoteSession, now = Date.now()) {
    const i = s.info;
    if (i.status !== 'stopped' || !HOST_DIED.test(i.statusDetail ?? '') || !cutOffMidTurn(i, true, now)) return;
    const why = i.statusDetail!;
    const at = new Date(now).toISOString().slice(11, 16) + 'Z';
    const last = this.hostDiedResumed.get(i.id);
    if (last !== undefined && now - last < HOST_DIED_AGAIN_MS) {
      const text = `its worker ${i.id}'s agent host on ${machineId} died again at ${at} (${why}), within an hour of the last automatic resume: not resumed again (w2884); message it to continue`;
      this.workerNote?.(i.id, text);
      this.report?.(`[machines] ${text}.`);
      return;
    }
    this.hostDiedResumed.set(i.id, now);
    // Its sandbox stays its while the resume is on its way (w613's hold); the resume's send ends the hold.
    if (i.machineSandbox && !i.heldSince) {
      i.heldSince = new Date(now).toISOString();
      this.store.putSession(i);
    }
    const timer = setTimeout(() => {
      if (this.handle(i.id) !== s || s.liveFlag || staysStopped(i) || !this.isOnline(machineId)) return;
      try {
        this.sessions.send(
          i.id,
          `[machine ${machineId}] Your agent host (the process that ran your session) died at ${at} while you were mid-turn: ${why}. FF Factory resumed you in your own sandbox (w2884). Your folder is as you left it. Check git status for half-written edits; a build, test run or player you started may have ended with it (check its log and ff-leftovers list); re-pin your Unity instance if you use one; then continue where you left off.`,
          'system',
        );
        this.workerNote?.(i.id, `its worker ${i.id}'s agent host on ${machineId} died mid-turn at ${at} (${why}); FF Factory resumed it in its own sandbox (w2884)`);
        this.report?.(`[machines] ${machineId}: resumed ${i.id} after its agent host died mid-turn at ${at}: ${why}.`);
      } catch (e) {
        this.workerNote?.(i.id, `its worker ${i.id}'s agent host on ${machineId} died mid-turn at ${at} (${why}); resuming it failed: ${(e as Error).message}`);
      }
    }, HOST_DIED_RESUME_MS.value);
    timer.unref?.();
  }

  // ---------------------------------------------------------------- messages a worker never got (w10691)

  /** What starts a turn, from its hand-over to a machine until the worker's transcript shows it: kept over a portal restart. */
  private readonly unreported: UnreportedSends;
  /** A message given up on after SEND_AGAIN_MAX more tries (wired by Agents: a check-in is said lost on its requests). */
  sendLost?: (sessionId: string, text: string, sentAt: number, why: string) => void;

  /**
   * The messages handed to `s`'s machine that its transcript never showed go out again, its sandbox held meanwhile. On
   * 2026-12-23 8de32fbb's check-in was lost so: its new agent host was ended before it took the message, and the only copy
   * left was in the portal's memory. True when one was sent again.
   */
  private redeliver(s: RemoteSession, why: string, now = Date.now(), sends = this.unreported.of(s.info.id)): boolean {
    const i = s.info;
    if (!sends.length || staysStopped(i)) return false;
    const shown = this.shownTo(i.id);
    let any = false;
    // The newest first: each goes ahead of what is queued, so the oldest ends up first.
    for (const e of [...sends].reverse()) {
      if (shown.has(e.uuid)) {
        this.unreported.drop(e.uuid);
        continue;
      }
      if (!this.unreported.again(e.uuid)) {
        const text = `a message to its worker ${i.id} was lost ${SEND_AGAIN_MAX + 1} times (last: ${why}): not sent again (w10691); message it to continue`;
        this.workerNote?.(i.id, text);
        this.report?.(`[machines] ${text}.`);
        this.sendLost?.(i.id, e.text, e.at, why);
        continue;
      }
      const { at: _at, again: _again, queued: _queued, ...m } = e;
      if (this.starting.get(i.id)?.uuid === e.uuid) this.starting.delete(i.id);
      if (i.machineSandbox && !i.heldSince && !s.live) {
        i.heldSince = new Date(now).toISOString();
        this.store.putSession(i);
      }
      if (this.sessions.sendAgain(m, why, now)) this.workerNote?.(i.id, `a message to its worker ${i.id} did not reach it (${why}); FF Factory sends it again (w10691)`);
      any = true;
    }
    return any;
  }

  /** Its host died with a message it never took: sent again, once a later report has had its time to say otherwise. */
  private diedBeforeTaking(machineId: string, s: RemoteSession, now = Date.now()): boolean {
    const i = s.info;
    const dead = () => !s.liveFlag && i.status === 'stopped' && HOST_DIED.test(i.statusDetail ?? '');
    if (!dead() || staysStopped(i) || !this.unreported.of(i.id).length) return false;
    const why = `on ${machineId}: ${i.statusDetail}`;
    if (i.machineSandbox && !i.heldSince) {
      i.heldSince = new Date(now).toISOString();
      this.store.putSession(i);
    }
    setTimeout(() => {
      if (this.handle(i.id) !== s || !dead()) return;
      this.redeliver(s, why, Date.now(), this.unreported.of(i.id).filter((e) => e.at <= now));
    }, HOST_DIED_RESUME_MS.value).unref();
    return true;
  }

  /**
   * Each heartbeat: a message handed over UNREPORTED_MS ago whose worker is not at work and never showed it is lost (its
   * host died unseen, the portal restarted in between, the link dropped with it): sent again.
   */
  private unreportedPass(now: number) {
    this.unreported.prune(now);
    const due = new Map<string, UnreportedSend[]>();
    for (const e of this.unreported.of()) if (now - e.at >= UNREPORTED_MS) due.set(e.id, [...(due.get(e.id) ?? []), e]);
    for (const [sid, sends] of due) {
      const s = this.handle(sid);
      if (!s) {
        if (!this.store.sessions.has(sid)) this.unreported.dropAll(sid);
        continue;
      }
      const machineId = s.info.machineId!;
      const hello = this.helloLive.get(machineId);
      if (!this.isOnline(machineId) || !hello || now - hello.at < 60_000) continue;
      if (isMidTurn(s.info)) {
        // At work (or its start still waits, for files or a build slot): only one nothing runs for that long is lost.
        if (s.live) continue;
        sends.splice(0, sends.length, ...sends.filter((e) => now - e.at >= 3 * UNREPORTED_MS));
      }
      this.redeliver(s, `nothing ran for it on ${machineId} in ${Math.round((now - (sends[0]?.at ?? now)) / 60_000)} min`, now, sends);
    }
  }

  /** A worker's transcript shows message `uuid`: it has it. One handed over before it that never showed is lost. */
  private messageShown(s: RemoteSession, uuid: string) {
    const open = this.unreported.of(s.info.id);
    const mine = open.find((e) => e.uuid === uuid);
    if (!mine) return;
    this.unreported.drop(uuid);
    // One with files may still be fetching them: the heartbeat judges it.
    const before = open.filter((e) => e.at < mine.at && !e.attachments?.length);
    if (before.length) this.redeliver(s, 'a later message reached it first', Date.now(), before);
  }

  /** A machine's clean-up settings (config machines.cleanup; wired by index.ts). */
  cleanupFor?: (machineId: string) => { everyMinutes: number; softFreeGB: number; staleOutput?: unknown; steadySlotTrim?: 'on' | 'off'; rebuildableCaches?: 'on' | 'warn' | 'off'; checkoutPin?: CheckoutPinMode };
  /** w7722: what a machine's daemon audits the portal's ssh key against (ToDaemon portal_ssh), or undefined: no audit. */
  portalSshFor?: (machineId: string) => Promise<Extract<ToDaemon, { type: 'portal_ssh' }> | undefined>;
  /** w7722: each machine's last audit line, so the portal logs a line only when it changes (and every 24 h). */
  private portalSshAudits = new Map<string, { line: string; at: number }>();
  /** The ledger's facts for the stale-output rules (w459; wired by index.ts): sent at connect, every few minutes and before a pass asked for. */
  cleanupContext?: () => StaleContext;
  /** A machine's clean-up pass, in full (what it removed, planned and listed, with why): kept on the portal (wired by index.ts). */
  cleanupLog?: (machineId: string, entry: Record<string, unknown>) => void;
  /** w9269: ci first / bench quiet event from a machine daemon, kept on the portal for portal_logs (wired by index.ts). */
  processThrottle?: (machineId: string, event: ProcessThrottleEvent) => void;
  /** w9691: 10-minute machine usage sample from a daemon, kept on the portal for usage_history (wired by index.ts). */
  usageSample?: (machineId: string, sample: UsageSample) => void;
  private readonly cleanupCalls = new Map<string, { resolve: (s: CleanupSummary) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** w11640: ffu_slots clean-ups waiting for their daemon's ffu_slots_cleared. */
  private readonly ffuSlotClearCalls = new Map<string, { resolve: (r: FfuSlotClearResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** w8518: firewall_remove_gone runs waiting for their daemon's remove_gone_result. */
  private readonly removeGoneCalls = new Map<string, { resolve: (a: { ok: boolean; output: string; error?: string }) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** w8091: disk_usage_now calls waiting for their disk_usage_result. */
  private readonly diskUsageCalls = new Map<string, { resolve: (a: DiskUsageAnswer) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** w11680: computer_files_now calls waiting for their computer_files_result. */
  private readonly computerFilesCalls = new Map<string, { machineId: string; resolve: (a: ComputerFilesAnswer) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** A machine's clean-up could not get above its soft threshold (wired by index.ts: the orchestrator and a push). */
  cleanupNotice?: (machineId: string, text: string) => void;
  /** w11707: what a pass said of folders that can never be archived, as the computer sent it (server/closedPacks.ts). */
  closedPacks?: (machineId: string, packs: unknown) => void;
  /** A machine was paused or unpaused from its tray app, schedule or a person's input (w1532; wired by Agents: the hand-back). */
  onPause?: (machineId: string, pause: MachinePause, was: MachinePause | undefined) => void;
  /** Machine `id`'s activity pause (config machines.activityPause, w1574): sent at connect and when it changes. */
  activityFor?: (machineId: string) => { enabled: boolean; idleMinutes: number };
  /** Its tray turned the activity pause on or off (w1574): kept as its machines.activityPause; true when kept. */
  onActivitySet?: (machineId: string, activity: { enabled: boolean; idleMinutes: number }) => boolean;

  /**
   * A daemon's pause report (w1532, machine/pause.ts), in its hello or a `pause` message: kept on the machine record (the
   * machines view shows it; Agents.placement() holds the machine while paused), and a change between paused and running
   * goes to onPause.
   */
  private takePause(id: string, raw: unknown) {
    const m = this.store.machines.get(id);
    if (!m || !raw || typeof raw !== 'object') return;
    const r = raw as Partial<MachinePause>;
    if (typeof r.paused !== 'boolean') return;
    const pause: MachinePause = {
      paused: r.paused,
      ...(r.reason === 'manual' || r.reason === 'schedule' || r.reason === 'activity' ? { reason: r.reason } : {}),
      detail: String(r.detail ?? '').slice(0, 300),
      ...(typeof r.since === 'string' ? { since: r.since } : {}),
      ...(typeof r.until === 'string' ? { until: r.until } : {}),
      ...(r.settings && typeof r.settings === 'object' ? { settings: r.settings } : {}),
      ...(typeof r.tray === 'string' ? { tray: r.tray.slice(0, 200) } : {}),
      at: new Date().toISOString(),
    };
    // An activity pause on a machine whose machines.activityPause is off (w1574): its daemon is from before the setting (it
    // pauses on input by itself); the portal does not hold it or take its work, and says why.
    if (pause.paused && pause.reason === 'activity' && this.activityFor && !this.activityFor(id).enabled) {
      Object.assign(pause, { paused: false, detail: `input ignored: the activity pause is off for ${id} (config machines.activityPause.enabled); its daemon (${pause.detail}) is from before that setting` });
      delete pause.reason;
      delete pause.until;
    }
    const was = m.pause;
    this.update(id, { pause });
    // What the machine itself has (its pause.json, as its daemon reports it): the read-back for the setting (w1574).
    const act = (s?: MachinePause['settings']) => (s?.activity ? (s.activity.enabled ? `on (${s.activity.idleMinutes} min idle)` : 'off') : undefined);
    if (act(pause.settings) !== act(was?.settings) && act(pause.settings)) console.log(`machine ${id}: activity pause ${act(pause.settings)} on the machine`);
    if (!!was?.paused !== pause.paused || (pause.paused && was?.reason !== pause.reason)) console.log(`machine ${id}: ${pause.paused ? `PAUSED (${pause.reason ?? '?'})` : 'running again'}: ${pause.detail}`);
    if (!!was?.paused !== pause.paused) this.onPause?.(id, pause, was);
  }

  /** Send every connected daemon (or the one named) its activity pause (w1574, after machines.activityPause changed). */
  pushActivityConfig(only?: string) {
    // A machine paused for activity whose setting is now off takes work again at once, whatever its daemon's version.
    for (const m of this.store.machines.values()) {
      if ((!only || m.id === only) && m.pause?.paused && m.pause.reason === 'activity') this.takePause(m.id, m.pause);
    }
    for (const id of this.links.keys()) {
      if (only && id !== only) continue;
      const c = this.activityFor?.(id);
      if (c) this.post(id, { type: 'activity_config', config: c }, false);
    }
  }

  /**
   * w5916: a person's hold on a machine (config placement.hold, or a drain), its words, or undefined. Its daemon drains
   * the machine's CI runners while it is on (machine/loadRunners.ts). Wired by index.ts.
   */
  runnerHoldFor?: (machineId: string) => string | undefined;
  /** What each linked daemon was last told of its hold, and when. */
  private runnerHoldSent = new Map<string, { why: string | null; at: number }>();

  /**
   * w5916: tell each linked daemon (or only `only`) its machine's hold when it changed since the last word, and every
   * RUNNER_HOLD_REPEAT_MS while one is on, so the daemon's lapse (12 h without a word) never fires while the portal runs.
   */
  syncRunnerHolds(only?: string, now = Date.now()) {
    for (const id of this.links.keys()) {
      if (only && id !== only) continue;
      this.syncAgentsHold(id, false, now);
      if (this.runnersElsewhere(id)) continue;
      const why = this.runnerHoldFor?.(id) ?? null;
      const last = this.runnerHoldSent.get(id);
      if (last && last.why === why && (why === null || now - last.at < RUNNER_HOLD_REPEAT_MS)) continue;
      this.runnerHoldSent.set(id, { why, at: now });
      if (last?.why !== why) console.log(`machine ${id}: ${why ? `held: its CI runners drain (${why.slice(0, 120)})` : 'no hold on its CI runners (none, or one of agents only, w11510): they take jobs'} (w5916)`);
      this.post(id, { type: 'runner_hold', why }, false);
    }
  }

  private agentsHoldSent = new Map<string, { key: string; at: number }>();

  /** w11545: tell `id`'s daemon the hold on new agents there, for the other portals' daemons under it. `again`: whatever it was last told. */
  syncAgentsHold(id: string, again = false, now = Date.now()) {
    if (!this.links.has(id)) return;
    const d = drainOf(this.store.machines.get(id), now);
    const why = d ? drainHold(d) : (this.runnerHoldFor?.(id) ?? null);
    const key = JSON.stringify([why, d?.until]);
    const last = this.agentsHoldSent.get(id);
    if (!again && last?.key === key && (why === null || now - last.at < RUNNER_HOLD_REPEAT_MS)) return;
    this.agentsHoldSent.set(id, { key, at: now });
    this.post(id, { type: 'agents_hold', why, ...(d?.until ? { until: d.until } : {}) }, false);
  }

  /** w9551: GitHub's runner lists, read by index.ts every few minutes (server/ciRunners.ts); absent: no plan is sent. */
  ciGithub?: CiRunnersGithub;
  /** What each linked daemon was last sent of its ci_runners plan, and when. */
  private ciPlanSent = new Map<string, { key: string; at: number }>();

  /**
   * w11634: whether `id`'s CI runners are run by the computer's main daemon for the main portal: this portal is a project's,
   * or the daemon linked here is a project's. This portal then only shows them: it sends no plan and no hold for them.
   */
  runnersElsewhere(id: string): boolean {
    return !!this.cfg.cellMode || this.isChildManaged(id);
  }

  /** w11634: how old `id`'s CI runner reading is when it is not the state now (shared/ciRunnerCounts.ts ciReadingOldMs), else undefined. */
  ciReadingOld(id: string, now = Date.now()): number | undefined {
    const r = this.store.machines.get(id)?.ciRunners;
    return r && ciReadingOldMs(r, now, this.isOnline(id) && !this.runnersElsewhere(id));
  }

  /** w9551: machine `id`'s ci_runners plan now, or undefined until its daemon reported its runners and GitHub was read. */
  ciRunnerPlanOf(id: string): CiRunnerPlan | undefined {
    const m = this.store.machines.get(id);
    return this.ciGithub && m && !this.runnersElsewhere(id) ? planFor(id, m.ciRunners, m.ciRunnerCounts, this.ciGithub) : undefined;
  }

  /**
   * w9551: send each linked daemon (or only `only`) its ci_runners plan when it changed, and again every
   * RUNNER_HOLD_REPEAT_MS; `force` sends it now (a change by the tool).
   */
  syncCiRunnerPlans(only?: string, now = Date.now(), force = false) {
    for (const id of this.links.keys()) {
      if (only && id !== only) continue;
      const plan = this.ciRunnerPlanOf(id);
      if (!plan) continue;
      const key = JSON.stringify({ ...plan, why: '' });
      const last = this.ciPlanSent.get(id);
      if (!force && last && last.key === key && now - last.at < RUNNER_HOLD_REPEAT_MS) continue;
      this.ciPlanSent.set(id, { key, at: now });
      if (last?.key !== key) console.log(`[machines] ${id} ci_runners plan: on ${plan.on.join(', ') || 'none'}; off ${plan.off.join(', ') || 'none'} (${plan.why}) (w9551)`);
      this.post(id, { type: 'ci_runner_plan', plan }, false);
    }
  }

  /** Send every connected daemon its clean-up settings (after they changed). */
  pushCleanupConfig() {
    for (const id of this.links.keys()) {
      const c = this.cleanupFor?.(id);
      if (c) this.post(id, { type: 'cleanup_config', config: c }, false);
    }
  }

  /**
   * w10899: machine `id`'s ffu build slot count changed (its record's ffuSlotCount): its daemon hears it now when it is linked,
   * else as it connects, and its last slot report is read under the new count at once, for placement, the lists and the page.
   */
  ffuSlotCountChanged(id: string) {
    this.post(id, { type: 'ffu_slot_count', count: ffuSlotCountOf(this.require(id)) }, false);
    const stats = this.stats.get(id);
    const raw = this.ffuReports.get(id);
    if (!stats || !raw) return;
    const next = { ...stats, ffuSlots: this.limitedFfu(id, raw) };
    this.stats.set(id, next);
    this.emitStats(id);
    this.noteFfuTakes(id);
  }

  /** w10898: machine `id`'s memory marks changed (its record's ciMemory): its daemon hears them now when it is linked, else as it connects. */
  ciMemoryChanged(id: string) {
    this.post(id, { type: 'ci_memory', marks: ciMemoryOf(this.require(id)) }, false);
  }

  /** w10899: each machine's last slot report as its daemon sent it, before its count is applied. */
  private readonly ffuReports = new Map<string, FfuSlotsReport>();
  /** w11318: machines that have sent at least one ffuSlots report in this portal lifetime. */
  private readonly seenFfuReport = new Set<string>();

  /**
   * w11318: whether machine `id` is expected to send ffu build slot reports after linking (worker-root installs,
   * machines with a configured ffu slot count, or any machine that has reported ffuSlots before). Until its first
   * slot report arrives after linking, unknown slots on such a machine count as held.
   */
  expectsFfuSlots(id: string): boolean {
    const m = this.store.machines.get(id);
    return !!m && (!!m.root || !!m.ffuSlotCount || this.seenFfuReport.has(id));
  }
  private limitedFfu(id: string, r: FfuSlotsReport): FfuSlotsReport {
    return limitFfuReport(r, ffuSlotCountOf(this.store.machines.get(id)));
  }

  /** Send every connected daemon the ledger's facts for the stale-output rules (w459). */
  pushCleanupContext() {
    const ctx = this.cleanupContext?.();
    if (!ctx) return;
    for (const id of this.links.keys()) if (!this.store.machines.get(id)?.local) this.post(id, { type: 'cleanup_context', context: ctx }, false);
  }

  /** Each worker's request priority on a machine, for its bench queue (w1628; set by server/index.ts). */
  benchPrioritiesFor?: (machineId: string) => Record<string, BenchPriority>;
  /** w6381: runs pushBenchPriorities' reads in one placement pass (Agents.placementRead; set by server/index.ts). */
  benchPass?: <T>(fn: () => T) => T;
  /** w11267: what a machine's daemon is told while its noNewHeavyWork is on (set by Agents). */
  heavyBarFor?: (machineId: string) => HeavyBar | undefined;
  /** Whether a machine's workers ask timed_place before an exclusive timing ticket (w1969; set by server/index.ts). */
  timedAskFor?: (machineId: string) => TimedAskMark | undefined;

  private benchPushing = false;
  private benchPushAgain = false;

  /**
   * w11384: pushBenchPriorities() one connected machine per event-loop turn (as the 1-minute interval runs it). Each
   * machine reads inside its own benchPass and posts outside it, so no placement memo spans a yield; overlapping asks
   * coalesce into one follow-up pass.
   */
  async pushBenchPrioritiesSliced(): Promise<void> {
    if (this.benchPushing) {
      this.benchPushAgain = true;
      return;
    }
    this.benchPushing = true;
    try {
      const ids = [...this.links.keys()];
      const pass = this.benchPass ?? (<T>(fn: () => T) => fn());
      const self = this;
      await runSliced(
        (function* (): Steps<void> {
          for (const id of ids) {
            if (!self.links.has(id)) continue;
            const msg = pass(() => {
              const sessions = self.benchPrioritiesFor?.(id);
              return sessions ? self.benchPrioritiesMsg(id, sessions) : undefined;
            });
            if (msg && self.links.has(id)) self.post(id, msg, false);
            yield LET_GO;
          }
        })(),
        PLACES_SLICE.ms,
      );
    } finally {
      this.benchPushing = false;
      if (this.benchPushAgain) {
        this.benchPushAgain = false;
        setImmediate(() => void this.pushBenchPrioritiesSliced());
      }
    }
  }

  /** Send every connected daemon its workers' request priorities for its bench queue (w1628): at connect and each minute. */
  pushBenchPriorities() {
    // w6381: every machine's priorities read in one placement pass (benchPass), then sent: one pass per machine held the
    // portal 5.8 s at 10:43Z on 2026-11-27.
    const msgs = (this.benchPass ?? ((fn) => fn()))(() =>
      [...this.links.keys()].flatMap((id) => {
        const sessions = this.benchPrioritiesFor?.(id);
        return sessions ? [{ id, msg: this.benchPrioritiesMsg(id, sessions) }] : [];
      }),
    );
    for (const { id, msg } of msgs) this.post(id, msg, false);
  }

  /**
   * w6966: send one connected machine its workers' request priorities now, not at the next minute. A nightly-run worker's
   * exempt "nightly" mark reaches its daemon only with this message, and its runs/start gate (machine/longRuns.ts) reads
   * that mark: on LothDesktop on 2026-11-29 worker 40b1fdd0 started at 08:01:37Z and called runs/start at 08:01:53Z, before
   * the minute's push, so the night was refused and ran tied to its worker. Nothing is sent to a machine not connected.
   */
  pushBenchPrioritiesTo(id: string) {
    if (!this.links.has(id)) return;
    const sessions = this.benchPrioritiesFor?.(id);
    if (sessions) this.post(id, this.benchPrioritiesMsg(id, sessions), false);
  }

  /** The bench_priorities message for one machine: its workers' priorities, whether it hosts one worker, its timed-run refusal (w1861), its active work settings (w9771) and its no-players hold (w11617). */
  benchPrioritiesMsg(id: string, sessions: Record<string, BenchPriority>): Extract<ToDaemon, { type: 'bench_priorities' }> {
    // w11267: noNewHeavyWork steers this portal's own starts only. The daemon writes this message to a file that the daemons of
    // other projects on that computer read too, so neither the setting nor a timed-run refusal it causes is sent.
    const no = this.noTimedRuns(id, true);
    const play = this.personPlayFor?.(id);
    const ask = this.timedAskFor?.(id);
    const { noNewHeavyWork: _own, ...settings } = workBarsOf(id);
    const noPlayers = noPlayersOf(this.store.machines.get(id) ?? { id });
    const bars: ShellBars = { ...settings, ...(noPlayers ? { noPlayers } : {}) };
    // ...but its daemon alone is told which of this portal's workers take no new build slot there (machine/heavyBar.ts).
    const heavy = this.heavyBarFor?.(id);
    return { type: 'bench_priorities', sessions, singleWorker: this.singleWorker(id), ...(no ? { noTimedRuns: no } : {}), ...(ask ? { timedAsk: ask } : {}), ...(play ? { personPlay: play } : {}), ...(Object.keys(bars).length ? { workBars: bars } : {}), ...(heavy ? { heavyBar: heavy } : {}) };
  }

  /**
   * Why a machine takes no timed runs and where they go instead (w1861, noTimedRunsOf): the other machines with sandboxes
   * that take them, online first. Undefined when it takes them.
   */
  noTimedRuns(id: string, forDaemon = false): NoTimedRuns | undefined {
    const m = this.store.machines.get(id);
    // w1894: no timed leg starts while a person plays there (it would time their game, and its turn would close nothing new)
    const play = this.personPlayOf(id);
    const timedBar = kindBarOf(id, 'timed');
    const bar = forDaemon && timedBar?.key === 'noNewHeavyWork' ? undefined : timedBar;
    const why = (m && noTimedRunsOf(m)) || (bar ? `it ${settingSays(bar.key)}: ${bar.why}` : undefined) || (play ? `${play.who} is playing Final Factory on it (w1894); timed runs go elsewhere until ${play.graceMinutes} min after the game closes` : undefined);
    if (!why) return undefined;
    const others = this.list().filter((o) => o.id !== id && o.sandboxRoot && !o.playOnly?.trim() && !noTimedRunsOf(o) && !kindBarOf(o, 'timed'));
    const elsewhere = [...others.filter((o) => this.isOnline(o.id)), ...others.filter((o) => !this.isOnline(o.id))].map((o) => o.id);
    return { why, elsewhere };
  }

  /**
   * Whether a machine hosts a single worker (w1832; lothsahn: "If a machine has only one worker it always runs in exclusive
   * mode and never gets preempted", "I mean a machine that only hosts a single worker"): its configured agent cap is 1.
   * Its bench queue then applies no turn limit, warning or pre-emption.
   */
  singleWorker(id: string): boolean {
    const m = this.store.machines.get(id);
    // w1996: while it times another worker's timed_run, it serves two workers: its own turn ends at 30 minutes again
    return !!m && agentCap(m) === 1 && !(this.timedRunsOn?.(id) ?? 0);
  }

  /** The timed runs sent or queued to a computer (w1996; set by server/index.ts from TimedRuns.runsOn). */
  timedRunsOn?: (id: string) => number;

  /** A daemon's turn warnings (w1832), for server/benchWarnings.ts to message their workers (set by server/index.ts). */
  onBenchWarnings?: (machineId: string, warnings: BenchWarning[]) => void;

  /** Send every connected daemon the usage poll interval (config usagePollMinutes, after it changed). */
  pushUsageConfig() {
    for (const id of this.links.keys()) this.post(id, { type: 'usage_config', config: { everyMinutes: this.cfg.usagePollMinutes ?? DEFAULT_USAGE_POLL_MINUTES } }, false);
  }

  /** Ask every connected daemon for its login's usage now (the meters' Refresh). Returns how many were asked. */
  requestUsage(): number {
    const ids = [...this.links.keys()];
    for (const id of ids) this.post(id, { type: 'usage_now' }, false);
    return ids.length;
  }

  /** w11680: the attachment copies and lab fixtures a machine holds, or the removal of one (server/computerFiles.ts). */
  computerFiles(machineId: string, req: { fixtures?: boolean; remove?: ComputerFileOrder }, timeoutMs = 120_000): Promise<ComputerFilesAnswer> {
    const m = this.require(machineId);
    if (m.local) return Promise.reject(new Error('this host has no daemon'));
    if (!this.links.has(m.id)) return Promise.reject(new Error('offline'));
    const id = randomUUID();
    return new Promise<ComputerFilesAnswer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.computerFilesCalls.delete(id);
        reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s (its daemon may be from before w11680)`));
      }, timeoutMs);
      this.computerFilesCalls.set(id, { machineId: m.id, resolve, reject, timer });
      try {
        this.post(m.id, { type: 'computer_files_now', id, ...req });
      } catch (e) {
        clearTimeout(timer);
        this.computerFilesCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /**
   * w8091: a machine's last du-style disk breakdown (machine/diskUsage.ts), and with `refresh` a new scan started in the
   * background. The daemon answers at once from its kept file; a daemon from before w8091 never answers.
   */
  diskUsageNow(machineId: string, opts: { refresh?: boolean; timeoutMs?: number } = {}): Promise<DiskUsageAnswer> {
    const m = this.require(machineId);
    if (m.local) return Promise.reject(new Error(`${m.id} is this host: it has no daemon to scan its disk (host_recovery and cleanup_log show this host's disk)`));
    if (!this.links.has(m.id)) return Promise.reject(new Error(`machine ${m.id} is offline`));
    const id = randomUUID();
    return new Promise<DiskUsageAnswer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.diskUsageCalls.delete(id);
        reject(new Error(`${m.id} did not answer within ${Math.round((opts.timeoutMs ?? 30_000) / 1000)} s (its daemon may be from before w8091: it updates with the next daemon update)`));
      }, opts.timeoutMs ?? 30_000);
      this.diskUsageCalls.set(id, { resolve, reject, timer });
      try {
        this.post(m.id, { type: 'disk_usage_now', id, ...(opts.refresh ? { refresh: true } : {}) });
      } catch (e) {
        clearTimeout(timer);
        this.diskUsageCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /**
   * w10337: FFU work was refused on a machine for disk space alone: it is asked for a pass now. Answers whether it was asked: not
   * while it is offline, nor this host, whose disk its own guard cleans.
   */
  private readonly diskRefusals = new DiskRefusals({
    ask: (id, why) => {
      const m = this.store.machines.get(id);
      if (!m || m.local || !this.links.has(m.id)) return false;
      this.post(m.id, { type: 'cleanup_room', why });
      return true;
    },
    log: (line) => console.log(line),
  });

  /** w10337: placement keeps new FFU work off a computer for the builds already started there. */
  ffuDiskHeld(machineId: string, why: string): void {
    this.diskRefusals.held(machineId, why);
  }

  /** One request a computer could not take, with the reason; only a disk-space reason does anything. */
  diskRefused(workId: string, machineId: string, why: string): void {
    try {
      this.diskRefusals.note(workId, machineId, why);
    } catch (e) {
      console.log(`disk refusal of ${workId} on ${machineId} could not be passed on: ${(e as Error).message}`);
    }
  }

  /**
   * A clean-up pass on the machine now, stale output included, and its result in full: what went (or, `dryRun`, what
   * would go: nothing is removed) and what it kept because it could not attribute it. A daemon from before w459 runs
   * a real pass and never answers: then this says so after `timeoutMs`.
   */
  async cleanupNow(machineId: string, opts: { dryRun?: boolean; timeoutMs?: number } = {}): Promise<CleanupSummary> {
    const m = this.require(machineId);
    if (m.local) throw new Error(`${m.id} is this host: its disk is cleaned by this host's guard (host_recovery "cleanup"), not by its daemon`);
    if (!this.links.has(m.id)) throw new Error(`machine ${m.id} is offline`);
    const ctx = this.cleanupContext?.();
    if (ctx) this.post(m.id, { type: 'cleanup_context', context: ctx });
    const id = randomUUID();
    return new Promise<CleanupSummary>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cleanupCalls.delete(id);
        reject(new Error(`${m.id} did not answer within ${Math.round((opts.timeoutMs ?? 15 * 60_000) / 60_000)} min (a daemon from before w459 runs a real pass and does not answer; list_machines shows its last clean-up)`));
      }, opts.timeoutMs ?? 15 * 60_000);
      this.cleanupCalls.set(id, { resolve, reject, timer });
      try {
        this.post(m.id, { type: 'cleanup_now', id, ...(opts.dryRun ? { dryRun: true } : {}) });
      } catch (e) {
        clearTimeout(timer);
        this.cleanupCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /**
   * w11640: remove the build output of the named, released ffu slots on the machine and nothing else (machine/ffuSlotClear.ts). A
   * daemon from before w11640 ignores the message and removes nothing.
   */
  async clearFfuSlots(machineId: string, opts: { slots: string[]; dryRun?: boolean; by: string; timeoutMs?: number }): Promise<FfuSlotClearResult> {
    const m = this.require(machineId);
    const slots = ffuSlotsAsked(opts.slots) ?? ffuSlotsAsked([])!;
    if (m.local) throw new Error(`${m.id} is this host: its disk is cleaned by this host's guard (host_recovery "cleanup"), not by its daemon`);
    if (!this.links.has(m.id)) throw new Error(`machine ${m.id} is offline`);
    const id = randomUUID();
    const ms = opts.timeoutMs ?? 30 * 60_000;
    return new Promise<FfuSlotClearResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ffuSlotClearCalls.delete(id);
        reject(new Error(`${m.id} did not answer within ${Math.round(ms / 60_000)} min: its daemon is from before w11640 (then nothing was removed; it must update first), or the link dropped or the delete goes on (cleanup_log shows each slot it removed)`));
      }, ms);
      this.ffuSlotClearCalls.set(id, { resolve, reject, timer });
      try {
        this.post(m.id, { type: 'ffu_slots_clear', id, slots, ...(opts.dryRun ? { dryRun: true } : {}), by: opts.by });
      } catch (e) {
        clearTimeout(timer);
        this.ffuSlotClearCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /**
   * w8518 (lothsahn, for w8483): ask a Windows worker install's daemon to run `worker.ts prompt-rules --remove-gone` (it reads
   * root.json, which an agent account may not) and answer its whole output. The daemon's own limit is 20 min (one UAC prompt);
   * this waits a little longer. A daemon from before w8518 ignores the message, and the call ends at the limit.
   */
  async removeGoneNow(machineId: string, opts: { timeoutMs?: number } = {}): Promise<{ ok: boolean; output: string; error?: string }> {
    const m = this.require(machineId);
    if (m.local) throw new Error(`${m.id} is this host, not a worker install`);
    if (m.platform !== 'win32') throw new Error(`${m.id} is not a Windows computer: firewall_remove_gone is Windows only`);
    if (!this.links.has(m.id)) throw new Error(`machine ${m.id} is offline`);
    const id = randomUUID();
    const ms = opts.timeoutMs ?? 22 * 60_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeGoneCalls.delete(id);
        reject(new Error(`${m.id} did not answer within ${Math.round(ms / 60_000)} min: the link dropped, or its daemon is from before w8518 and does not know the ask (a run that did happen keeps its output in the daemon's logs folder, remove-gone-*.log)`));
      }, ms);
      this.removeGoneCalls.set(id, { resolve, reject, timer });
      try {
        this.post(m.id, { type: 'remove_gone_now', id });
      } catch (e) {
        clearTimeout(timer);
        this.removeGoneCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /**
   * A machine whose daemon has not come back 2 minutes after this server started or after it dropped, while
   * its host answers ssh, gets redeployed (what add_machine does by hand), at most every 30 minutes.
   */
  async watchOffline(now = Date.now(), reachable: (host: string) => Promise<boolean> = sshReachable): Promise<string[]> {
    const done: string[] = [];
    // A dry run (server/dryRun.ts) probes and redeploys nothing: every machine belongs to the real portal.
    if (dryRun()) return done;
    for (const m of this.list()) {
      if (this.isOnline(m.id)) {
        this.offlineSince.delete(m.id);
        this.sshReach.delete(m.id);
        const since = this.offlineAlerted.get(m.id);
        if (since !== undefined) {
          this.offlineAlerted.delete(m.id);
          this.report?.(`[machines] ${m.id} is back online after ${minutesText(now - since)} offline.`);
        }
        continue;
      }
      if (!this.offlineSince.has(m.id)) this.offlineSince.set(m.id, now);
      this.alertOffline(m, now);
      if (m.daemonStopped) continue; // stopped on purpose (machine_daemon stop): it stays down until started
      if (m.relocatedTo) continue; // sent to another portal (relocate): a redeploy from here would pull it back
      if (m.awaitingInstall) continue; // a record waiting for its worker installer (add_machine worker_install, w676)
      // A worker root install (w513) is started and updated on its computer, never redeployed over ssh: only the backstop
      // restarts it. Every other machine is the redeploy's, even between its tries (w6806, w6801's finding: the backstop
      // there alternated with the redeploy); its live agents do not keep it from the redeploy either, since a dropped link
      // marks them not live.
      if (m.root) {
        await this.backstop(m, now, reachable, done);
        continue;
      }
      // w8913: a project cell installs no daemon of its own (deployMachine refuses): its offline machines wait for the hub's.
      if (this.cellDeployRefusal(m.id)) continue;
      const why = redeployDue({ status: m.status, deploying: this.deploying.has(m.id), liveAgents: this.liveCount(m.id) }, now - this.offlineSince.get(m.id)!, now - (this.lastAutoDeploy.get(m.id) ?? 0));
      if (!why) continue;
      // The portal's own host needs no ssh: it is always there when this code runs.
      if (!m.local && !(await reachable(m.host))) continue;
      this.lastAutoDeploy.set(m.id, now);
      try {
        this.deployMachine({ id: m.id });
        done.push(m.id);
        this.report?.(`[machines] ${m.id} was offline for ${Math.round((now - this.offlineSince.get(m.id)!) / 60_000)} min${m.local ? '' : ' while ssh reached it'}; redeploying its daemon (as add_machine does).`);
      } catch (e) {
        this.report?.(`[machines] ${m.id} is offline and could not be redeployed: ${(e as Error).message}`);
      }
    }
    return done;
  }

  /**
   * The offline backstop (w6784, DAEMON_BACKSTOP): one `machine_daemon restart` for a worker root install's daemon offline
   * afterMs and silent dialMs while ssh answers; at most every everyMs, across portal restarts. Warn-only says what it would
   * run.
   */
  private async backstop(m: Machine, now: number, reachable: (host: string) => Promise<boolean>, done: string[]) {
    const mode = backstopMode();
    if (mode === 'off' || m.local) return;
    // No sshd there by design (w4674): the probe would fail on every tick, up to 20 s each in this one-at-a-time loop.
    if (m.noSsh) return;
    if (this.deploying.has(m.id) || m.status === 'deploying') return;
    // w6806: an update job over its link is under way; the job itself waits for, restarts or rolls back its daemon (w7646).
    if (this.linkReports.pendingFor(m.id)) return this.backstopHold(m.id, 'its update job is still under way');
    const offline = now - this.offlineSince.get(m.id)!;
    if (offline < DAEMON_BACKSTOP.afterMs || now - (Date.parse(m.backstopAt ?? '') || 0) < DAEMON_BACKSTOP.everyMs) return;
    // w6806: a daemon that dialled lately runs; its link fails on this side (a stalled portal, the tailnet gate).
    if (now - (this.lastDial.get(m.id) ?? 0) < DAEMON_BACKSTOP.dialMs) return;
    if (!(await reachable(m.host))) return;
    // w6806: a computer that just woke or booted answers ssh seconds before its daemon dials (the m3 on 2026-12-03, asleep
    // for a day): only ssh that has answered without a break for reachMs says the daemon is stuck. A break is no answer for
    // more than reachGapMs: one probe that fails on a busy computer (its 10 s timeout) does not begin the window again
    // (w8229's review), or a stuck daemon there could be held off for good.
    const seen = this.sshReach.get(m.id);
    const since = seen && now - seen.last <= DAEMON_BACKSTOP.reachGapMs ? seen.since : now;
    this.sshReach.set(m.id, { since, last: now });
    if (now - since < DAEMON_BACKSTOP.reachMs) return this.backstopHold(m.id, 'ssh answers it again only lately: a computer just woken or started dials within seconds');
    // w6806: a daemon that started after the drop and still writes its log is starting, not stuck: LothDesktop on 2026-12-02
    // took 26 min to connect under a full CPU, and each restart began its start again (w7646). A daemon stuck mid-exit
    // (w6784) started before the drop, so it never counts, whatever it still writes. A read that fails leaves the old rule.
    // A start DAEMON_START_HOLD_MS (45 min) old or older holds no more (w7711's review): the slowest seen took 26 min.
    const dropped = Math.min(this.offlineSince.get(m.id)!, Date.parse(m.lastSeen ?? '') || now);
    try {
      const log = await this.daemonLogTail(m);
      if (daemonStartingSince(log.text, dropped - DAEMON_BACKSTOP.skewMs, log.now, DAEMON_START_HOLD_MS)) return this.backstopHold(m.id, 'its daemon started after the drop and still writes its log: it is starting');
    } catch (e) {
      console.warn(`[machines] backstop: ${m.id}: could not read its daemon log (${(e as Error).message}); going by the rest`);
    }
    this.backstopHeld.delete(m.id);
    this.update(m.id, { backstopAt: new Date(now).toISOString() });
    const mins = Math.round(offline / 60_000);
    if (mode === 'warn') {
      this.report?.(`[machines] backstop (w6784, warn-only): ${m.id} has been offline ${mins} min while ssh reaches it; enforced, the portal would run machine_daemon restart on it now (docs/machines.md, "The offline backstop").`);
      return;
    }
    try {
      const said = await this.controlDaemon(m.id, 'restart');
      done.push(m.id);
      this.report?.(`[machines] backstop (w6784): ${m.id} was offline ${mins} min while ssh reached it; ran machine_daemon restart: ${said}`);
    } catch (e) {
      this.report?.(`[machines] backstop (w6784): ${m.id} is offline ${mins} min while ssh reaches it, and machine_daemon restart failed: ${(e as Error).message}`);
    }
  }

  /** w6806: say once per reason in the journal why the backstop holds for a machine. */
  private backstopHold(id: string, why: string) {
    if (this.backstopHeld.get(id) === why) return;
    this.backstopHeld.set(id, why);
    console.log(`[machines] backstop: ${id} is offline; holding: ${why}`);
  }

  /**
   * Work an offline machine strands (w1249): agents cut off mid-turn when it dropped, workers it holds a sandbox for,
   * and messages queued until it is back.
   */
  strandedOn(id: string): string[] {
    const ids = new Set(this.cutOff.get(id)?.sessions ?? []);
    for (const s of this.sessions.sessions.values()) {
      if (s.info.machineId !== id || s.info.stoppedOnPurpose) continue;
      if (s.info.queuedOn === 'machine' || s.info.heldSince) ids.add(s.info.id);
    }
    return [...ids];
  }

  /**
   * Tell once per outage when a machine has been offline OFFLINE_ALERT_MS with work stranded on it (w1249). Its last
   * sighting counts from before a portal restart. One stopped, relocated or not yet installed on purpose is left alone,
   * and so is one with nothing waiting on it (a person's own Mac asleep for the night).
   */
  private alertOffline(m: Machine, now: number) {
    if (m.daemonStopped || m.relocatedTo || m.awaitingInstall || this.offlineAlerted.has(m.id)) return;
    const since = Math.min(this.offlineSince.get(m.id) ?? now, Date.parse(m.lastSeen ?? '') || now);
    if (now - since < OFFLINE_ALERT_MS.value) return;
    const stranded = this.strandedOn(m.id);
    // w8521: one whose daemon was last seen stuck needs a person even with no work on it. A daemon left behind beside a working
    // one (abandoned alone) is told when it happens (alertStuck); offline then is the ordinary case below.
    const stuck = m.selfReboot?.stuckSince ? m.selfReboot : undefined;
    if (!stranded.length && !stuck) return;
    this.offlineAlerted.set(m.id, since);
    if (stuck) {
      const pids = stuck.abandoned?.map((a) => a.pid) ?? [];
      this.offlineAlert?.(
        m.id,
        `${m.name ?? m.id} offline for ${minutesText(now - since)}: its daemon was stuck`,
        `[machines] ${m.id} has been offline for ${minutesText(now - since)} (since ${new Date(since).toISOString().slice(0, 16)}Z), and the last its daemon said was that it was stuck` +
          `${stuck.stuckSince ? ` since ${stuck.stuckSince}` : ''}${pids.length ? `, with daemon process(es) its supervisor could not end still running (pid ${pids.join(', ')})` : ''}. ` +
          `A daemon process would not end: this is not sleep or the network. FF Factory does not reboot a machine that has not opted in (w8513). ` +
          `A person at ${m.id} needs to end the stuck node.exe process (Task Manager, as an administrator) or restart the machine.` +
          (stranded.length ? ` Work waiting on it: ${stranded.join(', ')}; place it on another machine that fits, or leave it Queued.` : ''),
      );
      return;
    }
    const titles = stranded.map((sid) => {
      const t = this.handle(sid)?.info.title;
      return t ? `${sid} "${t.length > 60 ? t.slice(0, 59) + '…' : t}"` : sid;
    });
    this.offlineAlert?.(
      m.id,
      `${m.name ?? m.id} offline for ${minutesText(now - since)}`,
      `[machines] ${m.id} has been offline for ${minutesText(now - since)} (since ${new Date(since).toISOString().slice(0, 16)}Z) with work waiting on it: ${titles.join(', ')}. ` +
        `Nothing runs there until its daemon is back. It may be asleep, off the network, or restarted after a crash and waiting at its login screen (a Mac with FileVault waits for its person to log in). ` +
        `Place the work on another machine that fits, or leave it Queued: it starts there by itself when it is back. Ask nobody to bring it online (w2147, lothsahn: "Use and schedule resources based on what you have. Don't ask for permission").`,
    );
  }

  /**
   * w8521: tell a person, once each, about a daemon its supervisor could not end (a pid in `abandoned` it did not list before,
   * including when a fresh daemon linked beside it) and about a stuck episode the supervisor gave up on without rebooting.
   */
  private alertStuck(id: string, name: string, now: SelfRebootInfo, was: SelfRebootInfo | undefined) {
    const known = new Set((was?.abandoned ?? []).map((a) => `${a.pid}@${a.since}`));
    for (const a of now.abandoned ?? []) {
      if (known.has(`${a.pid}@${a.since}`)) continue;
      this.stuckAlert?.(
        id,
        `${name}: a daemon process would not end (pid ${a.pid})`,
        withOutsideText(
          `[machine ${id}] Its supervisor could not end daemon pid ${a.pid}; left behind at ${a.since}, it still runs, and a fresh daemon was started beside it. ` +
            `Nothing in FF Factory ends it: its supervisor does not try again, and no reboot follows while a daemon works (w8513). ` +
            `A person at ${id} needs to end pid ${a.pid} (Task Manager or taskkill /F /PID ${a.pid}, as an administrator) or restart the machine.`,
          { kind: 'computer', id },
          a.why,
        ),
      );
    }
    if (now.skip && now.stuckSince && !(was?.skip && was.stuckSince === now.stuckSince)) {
      this.stuckAlert?.(
        id,
        `${name}: its daemon was stuck, and its supervisor held back a reboot`,
        withOutsideText(
          `[machine ${id}] Its daemon has been stuck since ${now.stuckSince}, and its supervisor held back a reboot. ` +
            `A daemon has linked again since (it sent this); a daemon process its supervisor could not end is told on its own, with its pid.`,
          { kind: 'computer', id },
          now.skip.why,
        ),
      );
    }
  }

  // ---------------------------------------------------------------- daemon versions

  /** What each connected daemon said in its hello. */
  private readonly hellos = new Map<string, { protocol: number; oldestPortal?: number; daemon?: string; catalog?: string[]; guard?: boolean; ownGithub?: boolean; liveOnly?: boolean; standingAgy?: boolean; agentHosts?: boolean; saveWork?: boolean; moveRescue?: boolean; moveRescueSave?: boolean; liveView?: boolean; liveIdleClose?: boolean; liveRestage?: boolean; liveKeep?: boolean; compact?: boolean; ghApp?: boolean; selfUpdate?: number; timedRuns?: boolean; labFixtures?: boolean; steamUpload?: boolean; steamInstall?: boolean; steamStart?: boolean; runnerAdopt?: boolean; claudeSmoke?: boolean; portalPin?: PortalPinStatus; readFenceSwitch?: boolean; lightFolders?: boolean; renameSandbox?: boolean; lightRetire?: boolean; childDaemons?: boolean; childManaged?: boolean; fullProfileChild?: boolean; fullProfileShared?: boolean; multiFullProfile?: boolean; projectForce?: boolean; cellSecrets?: boolean }>();
  /** w11573: what each project being disconnected still runs on a computer, by computer and project, as its daemon said last. Not kept: it says it again when asked again. */
  private readonly projectLeavings = new Map<string, Map<string, ProjectLeaving>>();

  /** Each connected daemon's GPU Whisper (w615), from its hello and its `voice` messages. */
  private readonly voices = new Map<string, RemoteVoiceStatus>();
  /**
   * Machines whose voice is taken as down (w615), skipped by voiceMachines: `silent`, its ping before a clip went
   * unanswered, until anything is heard from it; `timeout`, a clip timed out on a live link, until it re-offers its
   * Whisper or VOICE_RETRY_MS has passed.
   */
  private readonly voiceDown = new Map<string, { kind: 'silent' | 'timeout'; until: number }>();

  /** Whether a machine's voice is taken as down now (an expired timeout mark is dropped here). */
  private voiceIsDown(id: string): boolean {
    const d = this.voiceDown.get(id);
    if (!d) return false;
    if (Date.now() < d.until) return true;
    this.voiceDown.delete(id);
    return false;
  }
  private readonly transcribeCalls = new Map<string, { machine: string; resolve: (r: Extract<FromDaemon, { type: 'transcribe_result' }>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /** The online machines whose daemon offers its GPU Whisper (w615), with its state; first the ones in `order`. */
  voiceMachines(order: string[] = []): { machine: string; status: RemoteVoiceStatus }[] {
    const rank = (id: string) => {
      const i = order.findIndex((o) => o.toLowerCase() === id.toLowerCase());
      return i < 0 ? order.length : i;
    };
    return [...this.voices]
      .filter(([id]) => this.isOnline(id) && !this.outdated(id) && !this.voiceIsDown(id))
      .map(([machine, status]) => ({ machine, status }))
      .sort((a, b) => rank(a.machine) - rank(b.machine) || a.machine.localeCompare(b.machine));
  }

  /**
   * Transcribe a clip on a machine's GPU Whisper (w615): resolves with its answer, rejects on its error, after
   * `timeoutMs`, at once when its link drops, and after VOICE_PING_MS when the ping sent ahead of the clip is not
   * answered (a machine asleep or cut off whose socket is not closed yet). Neither the audio nor the text is logged.
   */
  transcribeOn(machine: string, req: { audio: string; prompt?: string; language?: string | null }, timeoutMs: number): Promise<Extract<FromDaemon, { type: 'transcribe_result' }>> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.transcribeCalls.delete(id);
        this.voiceDown.set(machine, { kind: 'timeout', until: Date.now() + VOICE_RETRY_MS.value });
        console.warn(`machine ${machine}: a clip timed out after ${(timeoutMs / 1000).toFixed(1)} s; voice goes to the portal's own Whisper for ${Math.round(VOICE_RETRY_MS.value / 60_000)} min or until it offers its Whisper again`);
        reject(new Error(`${machine} did not answer within ${(timeoutMs / 1000).toFixed(1)} s`));
      }, timeoutMs);
      this.transcribeCalls.set(id, { machine, resolve, reject, timer });
      const link = this.links.get(machine);
      const sent = Date.now();
      try {
        // The ping goes first, so its pong does not wait behind the clip's upload.
        link?.ws.ping();
        this.post(machine, { type: 'transcribe', id, ...req });
      } catch (e) {
        clearTimeout(timer);
        this.transcribeCalls.delete(id);
        reject(e as Error);
        return;
      }
      setTimeout(() => {
        const c = this.transcribeCalls.get(id);
        if (!c || !link || link.lastPong >= sent) return;
        clearTimeout(c.timer);
        this.transcribeCalls.delete(id);
        this.voiceDown.set(machine, { kind: 'silent', until: Infinity });
        console.warn(`machine ${machine}: no answer to a ping in ${(VOICE_PING_MS.value / 1000).toFixed(1)} s; voice goes to the portal's own Whisper until it is heard from`);
        c.reject(new Error(`${machine} did not answer a ping within ${(VOICE_PING_MS.value / 1000).toFixed(1)} s (its link looks dead)`));
      }, VOICE_PING_MS.value).unref();
    });
  }

  /** A recording started: have the machine load its model now (w615). */
  warmVoice(machine: string) {
    if (this.voices.has(machine)) this.post(machine, { type: 'voice_warm' }, false);
  }

  /** Whether a connected machine's daemon runs the host guard (w466): its hello said so. */
  guards(id: string): boolean {
    return this.isOnline(id) && !!this.hellos.get(id)?.guard;
  }

  /** A machine's host guard has news for people (wired by index.ts: as the portal's own guard reports). */
  hostReport?: (machineId: string, title: string, body: string) => void;
  /** The commit this portal runs (a deploy stamps the daemon with the same): another one only means an update is available. */
  portalHead: string | undefined = gitHead(ROOT);
  private readonly reportedOutdated = new Map<string, string>();

  /** The agents each daemon said it runs in its last hello, and when (w887: the rollout checks an update adopted them). */
  private readonly helloLive = new Map<string, { at: number; live: Set<string> }>();

  /** The agent processes a daemon reported alive in a hello at or after `since` (epoch ms), or undefined when it has not said hello since. */
  liveAtHello(id: string, since: number): ReadonlySet<string> | undefined {
    const h = this.helloLive.get(id);
    return h && h.at >= since ? h.live : undefined;
  }

  /** Whether a connected daemon has said hello on this connection (w970: a link is up some seconds before its hello). */
  hasHello(id: string): boolean {
    return this.isOnline(id) && this.hellos.has(id);
  }

  /** The starts waiting for a computer's first hello (awaitHello): woken by its hello, or by its link going down. */
  private readonly helloWaits = new Map<string, Set<() => void>>();
  /** How long after a link comes up its first hello is waited for (a field so tests can shorten it). */
  helloWaitMs = HELLO_WAIT_MS;

  /**
   * w11801: wait for the first hello of a computer whose link is up, since what it can do (light folders, say) is unknown until
   * then. Returns at once for one that is offline or has said hello: the start's own checks judge it. Throws when its link goes
   * down meanwhile, or when no hello came within helloWaitMs of the link coming up.
   */
  async awaitHello(id: string): Promise<void> {
    const link = this.links.get(id);
    if (!link || this.hellos.has(id)) return;
    const left = link.since + this.helloWaitMs - Date.now();
    if (left > 0) {
      const waits = this.helloWaits.get(id) ?? new Set();
      this.helloWaits.set(id, waits);
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waits.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        waits.add(done);
      });
    }
    if (this.hasHello(id)) return;
    if (!this.isOnline(id)) throw new Error(`${id} went offline before its daemon said hello: nothing was started`);
    throw new Error(`${id}'s daemon is connected but has not said hello within ${Math.round(this.helloWaitMs / 1000)} s of connecting, so what it can run is unknown: nothing was started`);
  }

  private wakeHelloWaits(id: string) {
    for (const done of [...(this.helloWaits.get(id) ?? [])]) done();
  }

  /** The portal hosts its daemon follows and what pinning would have refused (w5576), from its hello; undefined from an older daemon. */
  portalPinOf(id: string): PortalPinStatus | undefined {
    return this.isOnline(id) ? this.hellos.get(id)?.portalPin : undefined;
  }

  /** The commit a connected daemon says it runs (its hello's machine/VERSION), or undefined. */
  daemonOf(id: string): string | undefined {
    return this.isOnline(id) ? this.hellos.get(id)?.daemon : undefined;
  }

  /** Whether a connected daemon runs its agents in agent hosts that outlive it (w605): its hello said so. */
  agentHostsOf(id: string): boolean {
    return this.isOnline(id) && !!this.hellos.get(id)?.agentHosts;
  }

  /** w10802: whether this machine's connected daemon declared itself a child daemon managed and rolled by its parent daemon. */
  isChildManaged(id: string): boolean {
    return !!this.hellos.get(id)?.childManaged;
  }

  /**
   * Whether the portal updates, restarts and unloads this machine over its daemon's own link (w1596): a worker root install
   * whose connected daemon offered `selfUpdate` in its hello. Otherwise those go over ssh, as before.
   */
  canLink(id: string): boolean {
    return this.isOnline(id) && (this.hellos.get(id)?.selfUpdate ?? 0) >= 1 && !!this.store.machines.get(id)?.root;
  }

  /**
   * Why a connected daemon's machine is not updated over its link, or undefined when it is, or when no daemon is connected (ssh
   * is the way back for a stopped daemon). w1918, lothsahn: "Make sure you can do updates over the machine protocol": LothLaptop's
   * daemon connected while its root.json was gone with its reset V:, offered no update in its hello, and machine_update and the
   * rollout handed out ssh to a PC that joined without it (port 22 timed out, and nothing said why). A connected daemon is never
   * sent to ssh: this says what to fix instead.
   */
  linkProblem(id: string): string | undefined {
    if (!this.isOnline(id) || this.canLink(id)) return undefined;
    const rec = this.store.machines.get(id);
    if (!rec?.root) return `${id} is not a worker root install (its record names no root folder)`;
    // w7159: a daemon's hello can come 15-20 s after it connects (it runs its probes first, machine/daemon.ts), and this held no
    // hello at all yet: LothLaptop's machine_update 9 s after a reconnect was told its root.json was missing, while it was there.
    if (!this.hellos.has(id)) return `${id}'s daemon has connected but not said hello yet; ask again in a minute`;
    const daemon = this.hellos.get(id)?.daemon;
    const file = (rec.platform === 'win32' ? path.win32 : path.posix).join(rec.root, 'root.json');
    return `${id}'s daemon${daemon ? ` (${daemon.slice(0, 9)})` : ''} is connected but did not offer updates over its link when it connected: its install record ${file} was missing or unreadable then (a reset drive takes it). A daemon from w1918 on puts it back from its spare copy (root-backup.json in its daemon folder) and offers them by itself; for an older one, put the file back and restart the daemon. Not sent over ssh: a connected daemon is updated over its link`;
  }

  /**
   * Why the portal's ssh must not be planned for this machine (w4674), or undefined: its worker install has none. LothLaptop
   * joined with -NoSsh (the worker join, w1596), so port 22 there times out by design, yet the ops worker's hourly timer for
   * w4517 ran "ssh lothlaptop" and failed every hour. Names the route that does apply.
   */
  noSshProblem(id: string): string | undefined {
    const rec = this.store.machines.get(id);
    if (!rec?.noSsh) return undefined;
    const link = this.canLink(id)
      ? 'its daemon is connected and updates over its link now'
      : this.isOnline(id)
        ? 'its daemon is connected but does not update over its link yet'
        : 'its daemon is offline now; it updates over its link once it connects again';
    return `${id} has no portal ssh: its worker install joined with -NoSsh (w1596), so no sshd answers on its port 22, by design. Use the route that applies: an update over its daemon's link (ops_worker machine_update, or the rollout after a deploy; ${link}), or a local worker in one of ${id}'s sandboxes (a request placed on ${id}) for anything run on the machine itself. Not sent over ssh`;
  }

  /** Why no ssh is planned for this machine (w1918, w4674): a connected daemon that does not link (linkProblem), or an install with no ssh. */
  sshProblem(id: string): string | undefined {
    return this.linkProblem(id) ?? this.noSshProblem(id);
  }

  /**
   * noSshProblem for an ssh target as the ops worker types it (w4674): a machine id or name, its host alias, or the user@host
   * its record names. Undefined for any other target (deploy/vm/guest/machines.ssh aliases the record does not know).
   */
  sshTargetProblem(target: string): string | undefined {
    const bare = (h: string) => h.replace(/^[^@]*@/, '').toLowerCase();
    const host = bare(target);
    const m = [...this.store.machines.values()].find((x) => x.noSsh && [x.id, x.name, x.host, x.ssh?.host].some((h) => h && bare(h) === host));
    return m ? this.noSshProblem(m.id) : undefined;
  }

  /**
   * Update a worker root machine over its daemon's link (w1596, server/machineLink.ts): the portal's own code, as a bundle the
   * daemon checks, run by its update job, which puts the old code back when the new daemon does not come back. Resolves with
   * the job's report (sent by the daemon that runs afterwards); rejects when the daemon refuses or nothing comes in time.
   * `rollback` (w11146): back to the commit the portal recorded for this machine (previousVerified), which `commit` must name;
   * every other commit but the portal's own is refused (UpdateBundles.prepare, prepareRollback).
   */
  async linkUpdate(id: string, o: { form?: 'update' | 'tools'; flags?: LinkUpdateFlags; commit?: string; rollback?: boolean; timeoutMs?: number } = {}): Promise<LinkUpdateReport> {
    refuseInDryRun(`an update of ${id} over its link`);
    if (!this.canLink(id)) throw new Error(`${id}'s daemon does not update over its link (offline, not a worker root install, or a daemon from before w1596)`);
    if (o.rollback && ((o.form ?? 'update') !== 'update' || Object.keys(o.flags ?? {}).length)) throw new Error('a rollback puts back only the code: no agent tools and no settings');
    const full = o.rollback ? await this.bundles.prepareRollback(id, o.commit, this.previousVerified?.(id)) : await this.bundles.prepare(o.commit);
    // w5593: only what its checkout lacks, from the commit its daemon runs (machineLink.ts thin); the full bundle when there is
    // none, or when its daemon cannot read that one (THIN_REFUSED), so a machine is never left with less than before.
    const thin = await this.bundles.thin(full, this.daemonCommit(id));
    if (thin) {
      try {
        return await this.linkUpdateWith(id, thin, o);
      } catch (e) {
        // w10940: a slow computer's timed-out scan says nothing about the bundle, and the full one (62 MB against a few) only
        // gives it more to do at once: the caller has the reason, and the rollout sends this one again later.
        if (e instanceof UpdateScanTimedOut || !THIN_REFUSED.test((e as Error).message)) throw e;
        console.log(`machine ${id}: its daemon could not read the incremental bundle (${(e as Error).message}); sending the full one`);
      }
    }
    return this.linkUpdateWith(id, full, o);
  }

  /** w11776: the updates sent and not answered, so a link that drops under one is noticed. */
  private readonly unanswered = new UnansweredSends();

  /** linkUpdate with this bundle. */
  private async linkUpdateWith(id: string, b: UpdateBundle, o: { form?: 'update' | 'tools'; flags?: LinkUpdateFlags; timeoutMs?: number }): Promise<LinkUpdateReport> {
    // w11776: the link may have dropped while the bundle was made.
    if (!this.canLink(id)) throw new UpdateNotReached(`${id}'s link dropped before the update was sent, so nothing on it changed`);
    this.bundles.offer(id, b);
    const callId = randomUUID();
    const form = o.form ?? 'update';
    const report = this.linkReports.wait(callId, id, o.timeoutMs ?? (o.flags?.moveToDevDrive ? 4 * 3_600_000 : LINK_UPDATE_MS), `its ${form} job`);
    report.catch(() => undefined);
    // Longer than the daemon's own limits before it answers (the bundle's download, machine/selfUpdate.ts DOWNLOAD.totalMs,
    // then git), so its refusal arrives while this still waits (w1641: beast's came 16 s after a 5-minute wait).
    const ack = this.linkAcks.wait(callId, id, LINK_ACK_MS, `the ${form} over its link`);
    const fetched = () => this.bundles.fetched(id, b.sha256);
    this.unanswered.begin(callId, id, { fetched, giveUp: (e) => void this.linkAcks.settle(callId, e) });
    this.post(id, { type: 'self_update', id: callId, form, commit: b.commit, bundle: { sha256: b.sha256, size: b.size }, ...(o.flags && Object.keys(o.flags).length ? { flags: o.flags } : {}) });
    console.log(`machine ${id}: ${form} over its link to ${b.commit.slice(0, 12)} (${b.from ? `incremental bundle from ${b.from.map((c) => c.slice(0, 12)).join(', ')}` : 'bundle'} ${b.size} bytes, sha256 ${b.sha256.slice(0, 12)}…), job ${callId.slice(0, 8)}`);
    try {
      await ack;
      this.unanswered.end(callId);
      // w2313: its job restarts the daemon: the agents a dropped link cuts off mid-turn are resumed saying why.
      if (form === 'update' && !this.dropWhy.has(id)) this.dropWhy.set(id, 'was updated over its link');
    } catch (e) {
      // w2005: gone quiet before it even asked for the bundle, so nothing on it changed: the update is still due, not failed.
      const dropped = this.unanswered.end(callId) || !this.isOnline(id);
      const text = (e as Error).message;
      let err = e as Error;
      if (e instanceof NoAnswer) {
        if (fetched()) err = new UpdateUnanswered(`${text}; it had asked for the update bundle, so whether its job started is not known`, { dropped, unsure: true });
        else if (!this.isOnline(id)) err = new UpdateNotReached(`${text}; it went offline without fetching the update bundle, so nothing on it changed`);
        else err = new UpdateUnanswered(`${text}; it never asked for the update bundle, so nothing on it changed`, { dropped, unsure: false });
      } else if (dropped && CUT_DOWNLOAD.test(text)) {
        // w11776: a download the sleep cut off is the link's loss too, and uses up none of a slow link's few resends (w5593).
        err = new UpdateUnanswered(`${text}; its link dropped meanwhile, and nothing on it changed`, { dropped, unsure: false });
      }
      this.linkReports.settle(callId, err);
      throw err;
    }
    return report;
  }

  /** Restart a machine's daemon over its link (its agents run on), or unload it as removeMachine does over ssh (w1596). */
  async linkControl(id: string, action: 'restart' | 'uninstall' | 'read-fence-off' | 'read-fence-warn' | 'read-fence-on'): Promise<void> {
    refuseInDryRun(`a daemon ${action} of ${id} over its link`);
    if (!this.canLink(id)) throw new Error(`${id}'s daemon does not take a ${action} over its link`);
    // w5546: an older daemon reads any action but restart as uninstall, so the switch goes only to one that offers it.
    if (action.startsWith('read-fence') && !this.hellos.get(id)?.readFenceSwitch) throw new Error(`${id}'s daemon has no read fence switch (it runs code from before w5546): nothing was sent`);
    const callId = randomUUID();
    const done = this.linkControls.wait(callId, id, linkControlWaitMs(action), `the ${action}`);
    this.post(id, { type: 'daemon_control', id: callId, action });
    await done;
  }

  /** The protocol a connected daemon said hello with, or undefined. */
  protocolOf(id: string): number | undefined {
    return this.isOnline(id) ? this.hellos.get(id)?.protocol : undefined;
  }

  /**
   * Why a connected machine's daemon cannot work with this portal, or undefined: its protocol is outside the range
   * both sides serve (protocolProblem, w605). Only this refuses new agents and resumes; a redeploy or a re-run of its
   * installer fixes it.
   */
  outdated(id: string): string | undefined {
    const h = this.hellos.get(id);
    return h && this.isOnline(id) ? protocolProblem(h) : undefined;
  }

  /**
   * The commit a machine's daemon runs, or ran when last connected (its record's info.daemon): what a deploy gate on its
   * update starts from when it is set while the machine is offline (w4672: the hello is dropped at a disconnect, so a gate
   * set then had no commit to compare with and never cleared).
   */
  lastDaemonCommit(id: string): string | undefined {
    const d = (this.daemonCommit(id) ?? this.store.machines.get(id)?.info?.daemon)?.trim().toLowerCase();
    return d && /^[0-9a-f]{7,40}$/.test(d) ? d : undefined;
  }

  /** The FF Factory commit a connected daemon runs (its hello), or undefined when it is offline or did not say (w1166). */
  daemonCommit(id: string): string | undefined {
    const d = this.hellos.get(id)?.daemon?.trim().toLowerCase();
    return d && this.isOnline(id) && /^[0-9a-f]{7,40}$/.test(d) ? d : undefined;
  }

  /**
   * A connected daemon installed from another commit than this portal's, which speaks a protocol both serve: an update
   * is available, and nothing waits for it (w605: after a portal update every daemon was refused its paused agents).
   */
  updateAvailable(id: string): string | undefined {
    const h = this.hellos.get(id);
    return h && this.isOnline(id) && !protocolProblem(h) ? daemonBehind(h, this.portalHead) : undefined;
  }

  /**
   * Redeploy connected daemons that are outdated (a protocol this portal no longer drives) as soon as no agent runs
   * there: at most every 10 minutes per machine. A daemon that only has an update available keeps working; one this
   * portal deployed over ssh is redeployed the same way once idle, and a worker root install is told about it once.
   * Called on every hello and every 30 s.
   */
  checkOutdated(now = Date.now()): string[] {
    const done: string[] = [];
    if (dryRun()) return done;
    for (const m of this.list()) {
      const why = this.outdated(m.id);
      const behind = why ? undefined : this.updateAvailable(m.id);
      const key = why ?? (behind ? `update: ${behind}` : undefined);
      if (!key) {
        this.reportedOutdated.delete(m.id);
        continue;
      }
      if (this.deploying.has(m.id)) continue;
      const once = (text: string) => {
        if (this.reportedOutdated.get(m.id) === key) return;
        this.reportedOutdated.set(m.id, key);
        this.report?.(text);
      };
      // A worker root install (w513) updates by running its installer again there: say so once, never redeploy over ssh.
      if (m.root) {
        once(
          why
            ? `[machines] ${m.id}'s daemon is outdated (${why}). It is a worker root install (${m.root}): update it there by running its installer again (docs/worker-install.md, "Updating").`
            : `[machines] ${m.id}'s daemon has an update available (${behind}). It keeps taking, starting and resuming agents meanwhile; a verified portal deploy updates it by itself (docs/ops-worker.md, "After a verified deploy"); if it stays behind, ops_worker machine_update does it now. No drain or wait is needed: agents run on through an update (w605).`,
        );
        continue;
      }
      const live = this.liveCount(m.id);
      // Only an update: not while an agent there is mid-turn by its record or waits to be resumed (its daemon just came
      // back), nor while any process runs.
      if (!why && (this.cutOff.has(m.id) || [...this.sessions.sessions.values()].some((s) => s.info.machineId === m.id && (MID_TURN.has(s.info.status) || !!s.info.turnOpenSince)))) continue;
      if (live > 0) {
        if (why) once(`[machines] ${m.id}'s daemon is outdated (${why}); ${live} agent(s) still run there, so it is redeployed once they have stopped. New agents cannot start there until then.`);
        continue;
      }
      if (now - (this.lastAutoDeploy.get(m.id) ?? 0) < 10 * 60_000) continue;
      this.lastAutoDeploy.set(m.id, now);
      const what = why ? `is outdated (${why})` : `has an update available (${behind})`;
      try {
        this.deployMachine({ id: m.id });
        done.push(m.id);
        this.report?.(`[machines] ${m.id}'s daemon ${what}; redeploying it while no agent runs there (as add_machine does).`);
      } catch (e) {
        this.report?.(`[machines] ${m.id}'s daemon ${what} and could not be redeployed: ${(e as Error).message}`);
      }
    }
    return done;
  }

  /**
   * Wait until a machine is connected with a daemon this portal can drive (an update available is fine, w605),
   * redeploying an outdated one on the way. Resolves undefined when it is, else why not (after `timeoutMs`).
   */
  async whenCurrent(id: string, timeoutMs = 12 * 60_000, pollMs = 3000): Promise<string | undefined> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const m = this.store.machines.get(id);
      if (!m) return `no machine "${id}"`;
      const online = this.isOnline(id) && this.hellos.has(id);
      const why = this.outdated(id);
      if (online && !why && !this.deploying.has(id)) return undefined;
      if (this.outdated(id)) this.checkOutdated();
      if (Date.now() >= until) {
        if (this.deploying.has(id)) return `its daemon is still being redeployed (${m.statusDetail ?? 'deploying'})`;
        return why ? `its daemon is outdated (${why})` : `it is offline${m.statusDetail ? ` (${m.statusDetail})` : ''}`;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /** Live agent processes on a machine (its own limit, apart from this host's). */
  liveCount(id: string) {
    return [...this.sessions.sessions.values()].filter((s) => s.info.machineId === id && s.live).length;
  }

  /** Live agents in one place of a machine: a sandbox, or (sandbox undefined) its standing agents. */
  liveIn(id: string, sandbox: string | undefined) {
    return [...this.sessions.sessions.values()].filter((s) => s.info.machineId === id && s.info.machineSandbox === sandbox && s.live).length;
  }

  /**
   * Mid-turn agents in one place of a machine (sandbox undefined: its standing agents), or in all its sandboxes
   * (sandbox '*'): what max_agents_per_sandbox and the machine's agent cap count (w384, w536). Idle agents, their
   * process up or not, take no slot. One waiting its turn in a local queue (ffu-slot, bench, a Unity slot) keeps its slot
   * (w10894): its wait ends without asking the portal, so the slot lent out meanwhile put lothlaptop at 3 of 2.
   */
  runningIn(id: string, sandbox: string | undefined | '*') {
    const c = this.liveCountsOf(id);
    return sandbox === '*' ? c.inSandboxes : (c.bySandbox.get(sandbox) ?? 0);
  }

  /**
   * Sessions this portal sent a message that starts a turn, until their daemon reports them (w3597): when, and the message,
   * kept so a refusal at an agent cap goes back in the queue (requeueRefused). Counted as mid-turn meanwhile, so resumes sent
   * in one pass (one merge clearing several requests' gates) do not each see the same free slot.
   */
  /** w5515: per session, the account keys (sessionAccount) the portal handed it in a send's spec since this portal started. */
  private handedAccounts = new Map<string, Set<string>>();
  /** The last agent host signal taken per session (w7104): a repeat of it from the next daemon is dropped. */
  private readonly signalPos = new Map<string, SignalPos>();
  private starting = new Map<string, { at: number; text: string; from: 'human' | 'orchestrator' | 'system'; uuid: string; images: ImageInput[]; requestedBy?: Requester; attachments: DeliveredAttachment[] }>();
  /** w11384: remote sessions whose daemon currently reports their process live (updated by RemoteSession.liveFlag). */
  private readonly liveRemoteIds = new Set<string>();

  /** w11384: called by RemoteSession.liveFlag setter to keep liveRemoteIds in sync. */
  noteLiveRemote(id: string, live: boolean): void {
    if (live) this.liveRemoteIds.add(id);
    else this.liveRemoteIds.delete(id);
  }

  /** w11384: ids of remote sessions whose process is currently reported live. */
  liveSessionIds(): Iterable<string> {
    return this.liveRemoteIds;
  }

  /** w11384: ids of sessions with a turn sent and not yet reported by their daemon. */
  startingSessionIds(): Iterable<string> {
    return this.starting.keys();
  }

  /**
   * w11384: sliced self-check comparing liveRemoteIds against all handles in sessions.sessions.
   * Logs a WARNING naming any drifted session id and rebuilds liveRemoteIds from a full scan.
   */
  *auditLiveRemoteIdsSteps(chunkSize = 200): Steps<{ index: string; id: string; kind: 'missing' | 'extra' }[]> {
    const diffs: { index: string; id: string; kind: 'missing' | 'extra' }[] = [];
    const ids = [...this.sessions.sessions.keys()];
    for (let i = 0; i < ids.length; i += chunkSize) {
      const end = Math.min(ids.length, i + chunkSize);
      for (let j = i; j < end; j++) {
        const id = ids[j];
        const h = this.sessions.sessions.get(id);
        const want = h instanceof RemoteSession && h.liveFlag;
        const has = this.liveRemoteIds.has(id);
        if (want !== has) diffs.push({ index: 'liveRemoteIds', id, kind: want ? 'missing' : 'extra' });
      }
      if (end < ids.length) yield;
    }
    for (const id of this.liveRemoteIds) {
      const h = this.sessions.sessions.get(id);
      if (!(h instanceof RemoteSession) || !h.liveFlag) {
        if (!diffs.some((d) => d.id === id)) diffs.push({ index: 'liveRemoteIds', id, kind: 'extra' });
      }
    }
    if (diffs.length) {
      for (const d of diffs.slice(0, 20)) console.warn(`WARNING: index drift in MachineManager.liveRemoteIds for ${d.id} (${d.kind}); rebuilding from full scan (w11384)`);
      if (diffs.length > 20) console.warn(`WARNING: MachineManager.liveRemoteIds drift had ${diffs.length} total difference(s) (w11384)`);
      this.liveRemoteIds.clear();
      for (const [id, h] of this.sessions.sessions) if (h instanceof RemoteSession && h.liveFlag) this.liveRemoteIds.add(id);
    }
    return diffs;
  }

  /** w11384: run auditLiveRemoteIdsSteps in short slices (default 20 ms budget per stretch). */
  auditLiveRemoteIdsSliced(ms = 20): Promise<{ index: string; id: string; kind: 'missing' | 'extra' }[]> {
    return runSliced(this.auditLiveRemoteIdsSteps(), ms);
  }

  /** Whether a turn this portal just sent `s` counts as mid-turn before its daemon says so (w3597). */
  /** w11735: the messages handed to a running worker with a spec that may start nothing, until its turn ends: sent again if no process was there. */
  private readonly liveOnlySent = new Map<string, UnreportedSend[]>();

  /** w11735: whether its daemon starts no process from a spec marked `liveOnly`. */
  knowsLiveOnly(id: string): boolean {
    return !!this.hellos.get(id)?.liveOnly;
  }

  /** w11751: whether its daemon holds a standing agent on the Antigravity CLI to the standing agents' rules. */
  standingAgy(id: string): boolean {
    return !!this.hellos.get(id)?.standingAgy;
  }

  /**
   * w11751: a standing agent's conversation for a new process on `spec`'s runtime. Claude's waits in otherRuntimeSession while it
   * runs on agy, whose own ends with each run (its folder is the run's). True: the daemon's own id is not to be resumed.
   */
  private settleStanding(s: RemoteSession, spec: LaunchSpec): boolean {
    const i = s.info;
    const agy = isAgyEnv(spec.env);
    const was = i.runtime === 'agy';
    if (spec.model) i.model = spec.model;
    if (agy !== was) {
      if (agy) {
        i.otherRuntimeSession = i.sdkSessionId;
        i.runtime = 'agy';
      } else delete i.runtime;
      i.sdkSessionId = agy ? undefined : i.otherRuntimeSession;
      if (!agy) delete i.otherRuntimeSession;
      delete i.activeModel;
    } else if (agy) delete i.sdkSessionId;
    this.touch(s);
    return agy || was;
  }

  isStarting(s: SessionHandle) {
    const st = this.starting.get(s.info.id);
    return !!st && Date.now() - st.at < START_COUNT_MS;
  }

  /** w11745: the messages handed to `s`'s daemon with its start, which no report of it has answered yet. */
  startSends(s: SessionHandle): UnreportedSend[] {
    return this.isStarting(s) ? this.unreported.of(s.info.id) : [];
  }

  /**
   * w11797: the messages handed to `s`'s daemon that its transcript never showed, however long ago and over a portal restart
   * (startSends knows only a start of this portal's last START_COUNT_MS), oldest first.
   */
  undelivered(s: SessionHandle): UnreportedSend[] {
    const sends = this.unreported.of(s.info.id);
    if (!sends.length) return sends;
    const shown = this.shownTo(s.info.id);
    return sends.filter((e) => !shown.has(e.uuid));
  }

  /** The messages worker `id`'s transcript shows it took. */
  shownTo(id: string): Set<string> {
    return new Set(this.store.readTranscript(id).flatMap((e) => (e.kind === 'user' && e.uuid ? [e.uuid] : [])));
  }

  /** w11604: whether a turn sent to `id` has no report from its daemon yet: it may still refuse it. */
  startPending(id: string): boolean {
    for (const sid of this.starting.keys()) {
      const s = this.sessions.sessions.get(sid);
      if (s?.info.machineId === id && this.isStarting(s)) return true;
    }
    return false;
  }

  /**
   * w10898: whether `s` is mid-turn or its turn is on its way: sent and not yet reported by its daemon, or a new worker's first
   * message held in the send queue. Its status alone says "stopped" until that report. On 2026-12-24 from 16:12:42 to 16:13:18Z
   * seven FFU workers went to biscuit's 3 build slots, each start reading the ones seconds before it as not there.
   */
  turnComing(s: SessionHandle): boolean {
    return isMidTurn(s.info) || this.isStarting(s) || this.heldStart(s);
  }

  /**
   * w11131: whether `s` is a new worker whose first message waits in the send queue: it was started on its computer, so it has
   * a seat there. The seat goes with the message (sent, dropped, or parked on a Claude pool) or with the worker (stopped on
   * purpose, its sandbox released or due to be, moved to another computer).
   */
  private heldStart(s: SessionHandle): boolean {
    return s.info.kind === 'worker' && !s.info.turns && !s.info.releaseDue && !s.info.placeReleased && !isMidTurn(s.info) && this.sessions.hasQueued(s.info.id);
  }

  /**
   * Why an agent of this kind may never start outside a sandbox on `m`, or undefined: every worker runs in a sandbox
   * (w536, Lothsahn on 2026-10-06: "Can't we get rid of this code so the settings doesn't matter?"), since a main clone
   * is a person's own or the base its sandboxes are worktrees of. Standing agents work in their own folder and are
   * never refused here. Names its sandboxes.
   */
  mainCloneRefusal(m: Machine, kind?: SessionInfo['kind']): string | undefined {
    if (kind === 'standing') return undefined;
    const sbs = (m.sandboxes ?? []).map((s) => `${m.id}/${s.id}`);
    const use = sbs.length ? `one of its sandboxes (${sbs.join(', ')})` : poolSettingsOf(m) ? `a sandbox there (it has none yet: create_sandbox with machine "${m.id}")` : 'a sandbox, on a computer that has a sandbox root (it has none)';
    return `${m.id} runs workers in sandboxes only: start this one in ${use}`;
  }

  /**
   * A worker that released its sandbox while it waited (w640, server/placeAgain.ts): why its message waits to be placed
   * again (another sandbox being switched to its branch, none free), or undefined when it may go. Wired by Agents.
   */
  placeAgain?: (info: SessionInfo) => string | undefined;

  /**
   * Why a message to this machine session must wait for a free running slot, or undefined (SessionManager.placeFull).
   * `queued`: a drain asks for a message already in the send queue (capFull).
   */
  placeFull(s: SessionHandle, queued = false): string | undefined {
    const m = this.store.machines.get(s.info.machineId ?? '');
    if (!m) return undefined;
    // w5924: a stopped agent-only worker in a game sandbox is asked too: it moves to a light agent folder before it resumes.
    if ((s.info.placeReleased || s.info.machineSandbox) && !s.live) {
      const why = this.placeAgain?.(s.info);
      if (why) return why;
    }
    const sbId = s.info.machineSandbox;
    if (sbId) {
      const pool = poolSettingsOf(m);
      const max = pool?.maxAgentsPerSandbox ?? 2;
      const here = this.runningIn(m.id, sbId);
      if (here >= max) return `${here} agents mid-turn in sandbox ${m.id}/${sbId} (max_agents_per_sandbox ${max})`;
    } else if (this.mainCloneRefusal(m, s.info.kind)) return undefined; // refused outright by dispatchSend: no queue for it
    return this.capFull(m, queued);
  }

  /**
   * w11131: per machine, the agents its daemon's last census counts mid-turn and the portal has no such report of (noteCensus),
   * with their sandbox: those it knows nothing of, and those whose sent turn is not reported yet (countLive counts each once).
   */
  private readonly daemonOnly = new Map<string, { at: number; agents: Map<string, string | undefined> }>();

  /** w5972: each machine's daemon's census against the portal's own count, warn only. */
  private readonly census = new CensusWatch();

  /**
   * w5972: compare what `id`'s daemon counts against its agent limits (its stats' census) with what this portal counts there
   * (runningIn: reported mid-turn, or a turn sent and not yet reported), and log a lasting difference by session id. Warn
   * only (lothsahn's lockout rule): nothing is stopped or dropped by it. What only the daemon counts takes a seat in the one
   * count (countLive, w11131), so nothing is sent there past what it accepts. A daemon before w5972 sends none.
   */
  private noteCensus(id: string, raw: unknown) {
    const census = censusOf(raw);
    if (!census) return;
    const portal: PortalCounted[] = [...this.sessions.sessions.values()]
      .filter((s) => s.info.machineId === id && (isMidTurn(s.info) || this.isStarting(s)))
      .map((s) => ({ id: s.info.id, ...(s.info.machineSandbox ? { sandbox: s.info.machineSandbox } : {}), status: s.info.status, live: s.live, starting: !isMidTurn(s.info) }));
    const seen = (sid: string): PortalSeen => {
      const h = this.sessions.sessions.get(sid);
      return h ? { ...(h.info.machineId ? { machine: h.info.machineId } : {}), status: h.info.status, live: h.live } : undefined;
    };
    const line = this.census.note(id, census, portal, seen, Date.now(), { movedAway: movedAwayMode(this.cfg.movedAwayWorkers) });
    // w11131: the ones only the daemon counts take a seat here too (countLive), until its next census or their turn's end. One
    // sent and not reported is kept with them: its mark may run out before the next census.
    const mine = new Set(portal.filter((p) => !p.starting).map((p) => p.id));
    this.daemonOnly.set(id, { at: Date.now(), agents: new Map(census.midTurn.filter((a) => !mine.has(a.id)).map((a) => [a.id, a.sandbox])) });
    this.liveCountsChanged();
    if (line) console.warn(`machine ${id}: ${line}`);
  }

  /** Agents mid-turn on a machine, in its sandboxes and standing agents together: what its agent cap counts (w536). */
  midTurnTotal(id: string) {
    return this.liveCountsOf(id).total;
  }

  /**
   * w11131: the seats taken on `id`, for placement and start_agent: runningOn and the new workers whose first message is
   * held; and per sandbox. The send check compares the same count (capFull).
   */
  seatsOn(id: string): { total: number; held: number; kept: number; inSandbox: ReadonlyMap<string | undefined, number> } {
    const c = this.liveCountsOf(id);
    const inSandbox = new Map(c.bySandbox);
    for (const [sb, n] of c.heldBySandbox) inSandbox.set(sb, (inSandbox.get(sb) ?? 0) + n);
    return { total: c.total + c.held + this.othersCounted(id), held: c.held, kept: this.countOthers ? this.occupancy.keptOn(id, Date.now()) : 0, inSandbox };
  }

  /**
   * w6513: within a drain pass (SessionManager.placementPass, wired by Agents), the mid-turn counts of runningIn and
   * midTurnTotal for every machine, counted in one walk of the sessions the first time a pass asks and kept until what
   * changes placement runs (withoutLiveCounts from placementFree, liveCountsChanged from placementChanged, or a turn sent). After a daemon disconnect at 15:44Z
   * on 2026-11-27 the drain asked them of every held message, each a walk of every session (runningIn, capFull and isLive
   * in lothdesktop's 5.0 s block).
   */
  private liveCounts?: { of?: Map<string, LiveCounts> };

  /** Runs `fn` with the live counts kept (liveCounts); one inside another runs as it is. */
  withLiveCounts<T>(fn: () => T): T {
    if (this.liveCounts) return fn();
    this.liveCounts = {};
    try {
      return fn();
    } finally {
      this.liveCounts = undefined;
    }
  }

  /** Within withLiveCounts, the next ask counts afresh (Agents.placementChanged). */
  liveCountsChanged(): void {
    if (this.liveCounts) this.liveCounts = {};
  }

  /** Runs `fn`, which changes placement, as outside withLiveCounts; within one, the next ask after it counts afresh. */
  withoutLiveCounts<T>(fn: () => T): T {
    const pass = this.liveCounts;
    this.liveCounts = undefined;
    try {
      return fn();
    } finally {
      if (pass) this.liveCounts = {};
    }
  }

  private liveCountsOf(id: string): LiveCounts {
    const pass = this.liveCounts;
    return (pass ? (pass.of ??= this.countLive()) : this.countLive(id)).get(id) ?? NO_LIVE;
  }

  /**
   * w11131: the one count of agents per machine (`only`: that one alone), in one walk of the sessions. Running: reported
   * mid-turn, or a turn sent and not yet reported, sandboxes and standing agents together, and the agents only its daemon
   * counts, while its census is fresh (it refuses a start past its own count). Held apart: new workers whose first message
   * waits in the send queue (heldStart).
   */
  private countLive(only?: string): Map<string, LiveCounts> {
    const of = new Map<string, LiveCounts>();
    const row = (mid: string) => {
      let c = of.get(mid);
      if (!c) of.set(mid, (c = { total: 0, inSandboxes: 0, bySandbox: new Map(), held: 0, heldBySandbox: new Map() }));
      return c;
    };
    const run = (c: LiveCounts, sb: string | undefined) => {
      c.bySandbox.set(sb, (c.bySandbox.get(sb) ?? 0) + 1);
      if (sb) c.inSandboxes++;
      if (sb !== '') c.total++;
    };
    const runs = (s: SessionHandle) => isMidTurn(s.info) || this.isStarting(s);
    const now = Date.now();
    const daemonHas = (mid: string, sid: string) => {
      const d = this.daemonOnly.get(mid);
      return !!d && now - d.at < CENSUS_FRESH_MS && d.agents.has(sid);
    };
    const check = (s: SessionHandle) => {
      const mid = s.info.machineId;
      if (!mid || (only !== undefined && mid !== only)) return;
      const sb = s.info.machineSandbox;
      if (runs(s)) run(row(mid), sb);
      else if (sb !== '' && this.heldStart(s) && !daemonHas(mid, s.info.id)) {
        const c = row(mid);
        c.held++;
        c.heldBySandbox.set(sb, (c.heldBySandbox.get(sb) ?? 0) + 1);
      }
    };
    // w11384: in large stores (~15k sessions), only mid-turn, starting, or queued sessions can be mid-turn, starting, or heldStart.
    if (this.sessions.sessions.size <= 500) {
      for (const s of this.sessions.sessions.values()) check(s);
    } else {
      const seen = new Set<string>();
      const visit = (id: string) => {
        if (seen.has(id)) return;
        seen.add(id);
        const s = this.sessions.sessions.get(id);
        if (s) check(s);
      };
      for (const id of this.store.midTurnSessions.keys()) visit(id);
      for (const id of this.starting.keys()) visit(id);
      for (const id of this.sessions.queuedSessionIds()) visit(id);
    }
    for (const [mid, d] of this.daemonOnly) {
      if ((only !== undefined && mid !== only) || now - d.at >= CENSUS_FRESH_MS) continue;
      for (const [sid, sb] of d.agents) {
        const s = this.sessions.sessions.get(sid);
        if (!s || s.info.machineId !== mid || !runs(s)) run(row(mid), sb);
      }
    }
    return of;
  }

  /** The agents that count against `m`'s agent limit now, other projects' included: what capFull compares (w10894). */
  runningOn(id: string): number {
    return this.midTurnTotal(id) + this.othersCounted(id);
  }

  /**
   * Why `m` is at its agent limit (agentCap), or undefined. A new start and a resume both ask it, whatever folder it runs in.
   * w11131: a message sent now waits behind the new workers whose first message is held (seatsOn, placement's count). For a
   * message already in the send queue (`queued`) they do not count: the queue goes in order and each takes its seat as it is
   * sent, so a held worker never waits for its own seat, nor anyone for one that cannot go. `coming`: more whose light folder is
   * being made for a message (w10897).
   */
  capFull(m: Machine, queued = false, coming = 0): string | undefined {
    const others = this.othersCounted(m.id);
    const held = queued ? 0 : this.seatsOn(m.id).held;
    const all = this.runningOn(m.id) + held + coming;
    const cap = agentCap(m);
    const notes = [others ? `${others} of them other projects', w8913` : '', held ? `${held} of them new, waiting to start, w11131` : '', coming ? `${coming} of them about to start in a new folder, w10897` : ''].filter(Boolean).join('; ');
    return all >= cap ? `${all} agents mid-turn on ${m.id}, in sandboxes and standing agents together${notes ? ` (${notes})` : ''} (its agent cap ${cap})` : undefined;
  }

  /** w8913 S4: the other projects' agents mid-turn on `id` (w11648: and the places its daemon keeps for them) that placement here counts against its cap (none in a cell). */
  othersCounted(id: string, now = Date.now()): number {
    return this.countOthers ? this.occupancy.takenOn(id, now) : 0;
  }

  /** Re-attach a persisted session on boot. */
  restore(info: SessionInfo, now = Date.now()): SessionHandle | undefined {
    if (!info.machineId || !this.store.machines.has(info.machineId)) return undefined;
    // A turn mark left by the JSON-drop bug on an agent idle for hours is stale: kept, the next restart's resume
    // file (collectResume) would resume it as mid-turn.
    if (info.turnOpenSince && now - (Date.parse(info.lastActivityAt) || 0) > RESUME_WITHIN_MS) {
      noteCutOff(info);
      delete info.turnOpenSince;
    }
    return new RemoteSession(info, this);
  }

  // ---------------------------------------------------------------- records and tokens

  /**
   * Add or replace a machine's record and mint its token (returned once; only the hash is kept). The token is staged
   * beside the machine's current one, not in its place (w568): both work until the machine's daemon connects with one
   * of them (attach), so a deploy that fails before the machine has the new token leaves it its old one.
   */
  register(m: Omit<Machine, 'online' | 'sessionIds' | 'createdAt'> & Partial<Pick<Machine, 'sessionIds' | 'createdAt'>>): { machine: Machine; token: string } {
    if (!MACHINE_ID.test(m.id)) throw new Error(`machine id "${m.id}" must be lower-case letters, digits and dashes`);
    const prev = this.store.machines.get(m.id);
    const machine: Machine = { online: this.isOnline(m.id), sessionIds: prev?.sessionIds ?? [], ...(prev?.removedSessions ? { removedSessions: prev.removedSessions } : {}), createdAt: prev?.createdAt ?? new Date().toISOString(), ...(prev?.drain ? { drain: prev.drain } : {}), ...(prev?.ffuSlotCount ? { ffuSlotCount: prev.ffuSlotCount } : {}), ...(prev?.ciMemory ? { ciMemory: prev.ciMemory } : {}), ...(prev?.workSettings ? { workSettings: prev.workSettings } : {}), ...(prev?.ciRunnerCounts ? { ciRunnerCounts: prev.ciRunnerCounts } : {}), ...(prev?.limitSettings ? { limitSettings: prev.limitSettings } : {}), ...m };
    // A new record gets its limit here, so the next start's migrateAgentLimit (for records from before w10894) leaves it.
    if (!this.cfg.cellMode) pinAgentLimit(machine);
    const token = stageMachineToken(this.cfg.dataDir, m.id);
    this.store.putMachine(machine);
    return { machine, token };
  }

  update(id: string, patch: Partial<Machine>) {
    const m = this.require(id);
    Object.assign(m, patch);
    this.store.putMachine(m);
    return m;
  }

  /**
   * w10894: sets machine `id`'s agent limit, `count` or its default, with who and why (machine_settings). Placement and every
   * resume read the record at once; a linked daemon gets it in a welcome (no restart), its config file too (w7002), an offline
   * one when it links. Nobody is ended by it. A later setting of this kind (w10899's FFU build slots) goes beside it.
   */
  setAgentLimit(id: string, count: number | 'default', why: string, by: string, at: string): Machine {
    const m = this.require(id);
    const limit = count === 'default' ? defaultAgentLimit(m) : count;
    const [min, max] = SANDBOX_LIMIT_BOUNDS.agentLimit;
    if (!Number.isInteger(limit) || limit < min || limit > max) throw new Error(`agentLimit must be a whole number from ${min} to ${max}`);
    m.limitSettings = { ...(m.limitSettings ?? {}), agentLimit: { count: limit, why, by, at } };
    m.agentLimit = limit;
    this.store.putMachine(m);
    this.syncMachineConfig(m);
    this.links.get(m.id)?.ws.send(JSON.stringify(this.welcomeOf(m) satisfies ToDaemon));
    this.emitStats(m.id);
    return m;
  }

  setPurpose(id: string, purpose: string) {
    return this.update(id, { purpose: normalizePurpose(purpose) });
  }

  /**
   * w8416: a daemon's side beat (POST /machine/beat, server/sideBeat.ts): its main loop is held, its beat thread says how long.
   * Kept on its live link, which the heartbeat then keeps while the beat is fresh. `linked`: whether it has a link here.
   */
  sideBeat(id: string, body: unknown): { linked: boolean; error?: string } {
    const side = parseSideBeat(body, Date.now());
    if (!side) return { linked: this.links.has(id), error: 'a side beat is { mainAgeMs: <number> }' };
    const link = this.links.get(id);
    if (link) link.side = side;
    return { linked: !!link };
  }

  /**
   * What a machine may know about itself, asked with its own token (GET /machine/whoami, w513): the worker installer
   * checks its credential with it, and the uninstaller which agents still run there before it removes anything.
   * `sandboxes` are the game sandboxes only (w5924: the update's --max-sandboxes check counted lothdesktop's 7 light agent
   * folders and refused); the light agent folders are `lights`.
   */
  selfStatus(id: string) {
    const m = this.require(id);
    const agents = [...this.sessions.sessions.values()]
      .filter((s) => s.info.machineId === id && s.live)
      .map((s) => ({ id: s.info.id, title: s.info.title, sandbox: s.info.machineSandbox, midTurn: isMidTurn(s.info) }));
    // The daemon's code and whether it is outdated (w613): worker.ts update checks the new one is what the portal sees.
    const outdated = this.outdated(id);
    return { id: m.id, online: this.isOnline(id), ...(this.hellos.get(id)?.daemon ? { daemon: this.hellos.get(id)!.daemon } : {}), ...(outdated ? { outdated } : {}), root: m.root, agents, sandboxes: gameSandboxes(m.sandboxes).map((sb) => sb.id), lights: lightFolders(m.sandboxes).map((sb) => sb.id) };
  }

  /**
   * A machine leaving on its own (POST /machine/unenroll, w513: the worker uninstaller): its record and token go, as
   * remove_machine does, without touching the computer (the uninstaller stops its own daemon). Refused while an agent
   * there is mid-turn, unless forced; then the agents are stopped on purpose first, so nothing resumes them.
   */
  unenroll(id: string, force = false): { ok: true } | { ok: false; error: string; agents: { id: string; title: string; sandbox?: string }[] } {
    refuseInDryRun(`unenrolling ${id}`);
    const busy = this.selfStatus(id).agents.filter((a) => a.midTurn);
    if (busy.length && !force) return { ok: false, error: `${busy.length} agent(s) are mid-turn on ${id}`, agents: busy };
    for (const sid of this.require(id).sessionIds) {
      const s = this.handle(sid);
      if (s?.live) s.stop();
    }
    this.expectDrop(id, false);
    this.remove(id);
    this.report?.(`[machines] ${id} unenrolled itself (its worker install was uninstalled there); its record and token are gone.`);
    return { ok: true };
  }

  /** Forget a machine: its token stops working and its sessions are removed. */
  remove(id: string) {
    const m = this.require(id);
    for (const sid of m.sessionIds) if (this.sessions.sessions.has(sid)) this.sessions.remove(sid);
    revokeMachineToken(this.cfg.dataDir, m.id);
    this.joins.revoke(m.id);
    this.links.get(m.id)?.ws.close(4001, 'machine removed');
    this.store.removeMachine(m.id);
    this.onRemoved?.(m.id);
    if (m.ssh) this.pinHostKeys(); // its pinned host keys go with it (w568)
  }

  private tokens(): Record<string, string> {
    return readMachineTokensCached(this.tokensFile);
  }

  /**
   * Drop the link of every machine whose credential was revoked or replaced from outside the portal (`fffctl
   * machine-credential revoke` or `issue`, which edit the tokens file while the portal runs), so a leaked credential
   * stops at once, not at its next reconnect. Checked with each heartbeat, so within PING_MS. Its record and sessions stay.
   */
  dropRevoked() {
    if (!this.links.size) return;
    const t = this.tokens();
    for (const [id, link] of this.links) {
      if (t[id] && (!link.hash || t[id] === link.hash)) continue;
      if (link.hash && t[stagedKey(id)] === link.hash) continue; // connected with a deploy's staged credential (w568)
      console.warn(`machine ${id}: its credential was ${t[id] ? 'replaced' : 'revoked'}, dropping the connection`);
      link.ws.close(4001, 'machine credential revoked');
      this.detach(id);
    }
  }

  /** The machine a bearer token belongs to, or undefined. Constant-time on the secret. */
  authenticate(header: string | undefined): string | undefined {
    return this.credential(header)?.id;
  }

  /**
   * The machine a bearer token belongs to, the hash it matched, and whether that is a deploy's staged credential (w568):
   * the current one and a staged one both open the portal until the machine connects with one of them.
   */
  private credential(header: string | undefined): { id: string; hash: string; staged: boolean } | undefined {
    const m = BEARER.exec(header ?? '');
    if (!m) return undefined;
    const hit = matchMachineToken(this.tokens(), m[2], m[1]);
    return hit && { id: m[2], ...hit };
  }

  /**
   * A daemon connected: the credential it has settles a deploy's two (w568). With the staged one, that becomes its only
   * one. With the current one while a staged one waits and no deploy runs (the deploy failed, and the old daemon is the
   * one running), the staged one goes.
   */
  private settleCredential(id: string, staged: boolean) {
    if (staged) promoteStagedToken(this.cfg.dataDir, id);
    else if (!this.deploying.has(id)) dropStagedToken(this.cfg.dataDir, id);
  }

  // ---------------------------------------------------------------- deploying (server/machineDeploy.ts)

  private readonly deploying = new Set<string>();
  /** How long a deploy lets the old daemon's link close, then how often it looks for the new one (tests shorten them). */
  deployWaitMs = { settle: 3000, poll: 1000 };

  /**
   * w8913: why this portal may not install a daemon on `id` itself: it is a project's cell (config cellMode), and a cell's
   * computers are the hub's, each running the cell's child daemon under the hub's own install (docs/multi-project.md §5).
   * A cell's own deploy installs the default daemon, the FFFactoryDaemon task in %USERPROFILE%\.ff-factory (a Mac's
   * com.fffactory.daemon), which is the hub's task on every computer it has: on 2026-12-10 the Wingman cell's add_machine of
   * its own host BEAST re-pointed BEAST's FFFactoryDaemon task every 30 minutes (its offline redeploy), and BEAST's daemon
   * update refused from then on. Only a record a worker installer fills (worker_install) is still made here.
   */
  cellDeployRefusal(id: string, workerInstall?: boolean): string | undefined {
    const cell = this.cfg.cellMode?.project;
    if (!cell || workerInstall) return undefined;
    return `this portal is the cell of the project "${cell}": it installs no daemon on ${id} itself, since its own would take the place of the hub's (the FFFactoryDaemon task). Give the project the computer from the hub: PUT /api/admin/projects/${cell}/machines/${id} there (w8913, docs/multi-project.md)`;
  }

  /**
   * w10802: Explicit redeploy endpoint (`POST /api/machines/:id/redeploy`). Worker-root installs are never redeployed over ssh;
   * refuse them with an actionable error instead of silently returning HTTP 200 from setRootSettings.
   */
  redeployMachine(id: string, force = false): Machine {
    const key = id.trim().toLowerCase();
    const prev = this.store.machines.get(key);
    if (!prev) throw new Error(`no machine "${key}"`);
    if (prev.root) {
      throw new Error(
        `${prev.id} is a worker root install (${prev.root}): it cannot be redeployed over ssh via /redeploy. Update it over its daemon's link (ops_worker machine_update or automatic rollout after a portal deploy), or run the worker installer's update on the machine itself.`,
      );
    }
    return this.deployMachine({ id: key, force });
  }

  /**
   * Add a machine, or redeploy one (same id): mint a token, install the daemon over ssh and wait for
   * it to connect. Returns at once; progress shows on the record (status/statusDetail).
   */
  deployMachine(opts: { id: string; host?: string; portalUrl?: string; repoPath?: string; purpose?: string; force?: boolean; local?: boolean; workerInstall?: boolean } & MachineDirs & SandboxLimits & PoolExtras) {
    const typed = opts.id.trim();
    const id = typed.toLowerCase();
    // w8916: the host becomes an argument of ssh and scp, so only a host or user@host is taken.
    const hostProblem = opts.host === undefined || opts.host === '' ? undefined : sshTargetProblem(opts.host);
    if (hostProblem) throw new Error(hostProblem);
    refuseInDryRun(`deploying ${id}`);
    if (!MACHINE_ID.test(id)) throw new Error(`machine id "${id}" must be lower-case letters, digits and dashes (e.g. "m5")`);
    if (this.deploying.has(id)) throw new Error(`${id} is already being deployed`);
    const prev = this.store.machines.get(id);
    // A worker root install (w513) is installed and updated on its computer, never over ssh: add_machine changes only
    // its settings (w576: "lower LothDesktop to 5"; a redeploy would have put an old-style daemon into its root).
    if (prev?.root) return this.setRootSettings(prev, opts);
    const cellRefusal = this.cellDeployRefusal(id, opts.workerInstall);
    if (cellRefusal) throw new Error(cellRefusal);
    if (opts.workerInstall || prev?.awaitingInstall) return this.addInstallRecord(typed, prev, opts);
    const local = opts.local ?? prev?.local ?? false;
    if (prev && !!prev.local !== local) throw new Error(`${id} is ${prev.local ? "the portal's own host" : 'a machine reached over ssh'}; remove it first to change that`);
    if (local) {
      const other = this.list().find((m) => m.local && m.id !== id);
      if (other) throw new Error(`${other.id} is already the portal's own host as a machine; there can be only one`);
      if (process.platform !== 'win32' && !this.allowLocalAnywhere) throw new Error("a local machine (the portal's own host) is only supported on a Windows host so far");
    }
    // The portal's own host takes its settings from this server's config where add_machine does not say otherwise.
    const defaults = local && !prev ? localMachineDefaults(this.cfg) : undefined;
    if (defaults) opts = { ...defaults, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)), id: opts.id } as typeof opts;
    const portalUrl = (opts.portalUrl ?? prev?.portalUrl ?? this.cfg.publicUrl ?? '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^/\s]+$/.test(portalUrl)) throw new Error('portal_url is required: the address the machine reaches this portal at, e.g. https://<host>.<tailnet>.ts.net (or set publicUrl in config.json)');
    if (prev && !opts.force && this.liveCount(id) > 0) throw new Error(`${id} has agents running; a redeploy restarts its daemon and stops them. Stop them first or pass force.`);
    const seats = prev && sandboxSeatsRefusal(prev, opts);
    if (seats) throw new Error(seats);
    if (prev && this.liveCount(id) > 0) this.expectDrop(id, 'was redeployed (add_machine with force)');
    const dirs = dirOptions(opts, prev);
    const limits = limitOptions(opts, prev);
    if (prev?.sandboxRoot && dirs.sandboxRoot !== prev.sandboxRoot && prev.sandboxes?.length) {
      throw new Error(`${id} has ${prev.sandboxes.length} sandbox(es) in ${prev.sandboxRoot}; delete them before moving sandbox_root`);
    }
    const extras: PoolExtras = {
      protectedPaths: opts.protectedPaths ?? prev?.protectedPaths,
      librarySeed: opts.librarySeed === '' ? undefined : (opts.librarySeed ?? prev?.librarySeed),
      librarySeedCopy: opts.librarySeedCopy ?? prev?.librarySeedCopy,
      librarySeedGB: opts.librarySeedGB ?? prev?.librarySeedGB,
      unityBelowNormal: opts.unityBelowNormal ?? prev?.unityBelowNormal,
      steadyFfu: opts.steadyFfu ?? prev?.steadyFfu,
      unityPriorityChosen: true, // w10397: this record is past the migration
      playerMaxFps: playerMaxFpsOption(opts.playerMaxFps, prev?.playerMaxFps),
      playerRefusedArgs: playerRefusedArgsOption(opts.playerRefusedArgs, prev?.playerRefusedArgs),
      slotRepos: opts.slotRepos ?? prev?.slotRepos,
      commitCheck: opts.commitCheck ?? prev?.commitCheck,
      noTimedRuns: opts.noTimedRuns ?? prev?.noTimedRuns,
      noPlayers: opts.noPlayers ?? prev?.noPlayers,
      playOnly: opts.playOnly ?? prev?.playOnly,
    };
    const { machine, token } = this.register({
      id,
      ...(local ? { local: true } : {}),
      ...extras,
      host: opts.host?.trim() || prev?.host || id,
      purpose: opts.purpose ?? prev?.purpose ?? 'unused',
      status: 'deploying',
      statusDetail: 'starting',
      repoPath: opts.repoPath ?? prev?.repoPath ?? '',
      home: prev?.home ?? '',
      portalUrl,
      info: prev?.info,
      git: prev?.git,
      lastSeen: prev?.lastSeen,
      platform: prev?.platform,
      name: typed !== id ? typed : prev?.name,
      sandboxes: prev?.sandboxes,
      // Kept from when it was the portal's own host (convert_machine, w466): what its ssh redeploys write.
      ...(!local && prev?.daemonExtras ? { daemonExtras: prev.daemonExtras } : {}),
      ...dirs,
      ...limits,
      ...(prev?.maxSandboxAgents !== undefined ? { maxSandboxAgents: prev.maxSandboxAgents } : {}), // for a rolled-back portal (w10894)
    });
    // The portal's own host keeps its main clone (the base clone): a redeploy's probe would pick the shortest clone it
    // finds, which on BEAST could be the live game's checkout.
    void this.runDeploy(machine, token, opts.repoPath ?? (local ? machine.repoPath : undefined), prev?.appDir);
    return machine;
  }

  /**
   * add_machine for a worker root install: its limits, label, protected paths and Library seed change on the record and
   * reach its daemon in a new welcome (it applies them at once, machine/daemon.ts). Its folders, host, portal and
   * sandbox count come from its installer (the count also sets its player-folder pairs and their firewall rules, w576),
   * so changing one is refused.
   */
  private setRootSettings(m: Machine, opts: Parameters<MachineManager['deployMachine']>[0]): Machine {
    if (opts.maxSandboxes !== undefined && opts.maxSandboxes !== m.maxSandboxes) {
      throw new Error(`${m.id} is a worker root install (${m.root}): its sandbox count comes from its installer, which also makes the matching player folders (slotK-0, slotK-1) and their firewall rules. Never ask a person to run it: the ops worker reruns the installer there with --max-sandboxes ${opts.maxSandboxes} (docs/worker-install.md, "Updating"; the requester's orchestrator sends it: ops_worker machine_update with machine ${m.id}, max_sandboxes ${opts.maxSandboxes} and the work_id of the request that asks for it, from any of its turns); its next hello brings the count here`);
    }
    const fixed = (['host', 'portalUrl', 'repoPath', 'appDir', 'unityEditorRoot', 'unityPath', 'tempDir', 'sandboxRoot', 'local'] as const).filter(
      (k) => opts[k] !== undefined && opts[k] !== (m as unknown as Record<string, unknown>)[k],
    );
    if (fixed.length) throw new Error(`${m.id} is a worker root install (${m.root}): its ${fixed.join(', ')} come from its installer; run it again there with the new value (docs/worker-install.md, "Updating")`);
    const seats = sandboxSeatsRefusal(m, opts);
    if (seats) throw new Error(seats);
    const limits = limitOptions(opts, m);
    Object.assign(m, limits, {
      ...(opts.purpose !== undefined ? { purpose: normalizePurpose(opts.purpose) } : {}),
      ...(opts.protectedPaths !== undefined ? { protectedPaths: opts.protectedPaths } : {}),
      ...(opts.librarySeed !== undefined ? { librarySeed: opts.librarySeed === '' ? undefined : opts.librarySeed } : {}),
      ...(opts.librarySeedCopy !== undefined ? { librarySeedCopy: opts.librarySeedCopy } : {}),
      ...(opts.librarySeedGB !== undefined ? { librarySeedGB: opts.librarySeedGB } : {}),
      ...(opts.unityBelowNormal !== undefined ? { unityBelowNormal: opts.unityBelowNormal, unityPriorityChosen: true as const } : {}),
      ...(opts.steadyFfu !== undefined ? { steadyFfu: opts.steadyFfu } : {}),
      ...(opts.playerMaxFps !== undefined ? { playerMaxFps: playerMaxFpsOption(opts.playerMaxFps, undefined) } : {}),
      ...(opts.playerRefusedArgs !== undefined ? { playerRefusedArgs: playerRefusedArgsOption(opts.playerRefusedArgs, undefined) } : {}),
      ...(opts.slotRepos !== undefined ? { slotRepos: opts.slotRepos } : {}),
      ...(opts.commitCheck !== undefined ? { commitCheck: opts.commitCheck } : {}),
      ...(opts.noTimedRuns !== undefined ? { noTimedRuns: opts.noTimedRuns } : {}),
      ...(opts.noPlayers !== undefined ? { noPlayers: opts.noPlayers } : {}),
      ...(opts.playOnly !== undefined ? { playOnly: opts.playOnly } : {}),
    });
    this.store.putMachine(m);
    // w7002: an enforcing machine's file gets what a person changed here.
    this.syncMachineConfig(m);
    this.links.get(m.id)?.ws.send(JSON.stringify(this.welcomeOf(m) satisfies ToDaemon));
    return m;
  }

  /**
   * add_machine with worker_install (w676): the record alone, for a machine whose worker installer runs on the machine
   * itself (scripts/worker, docs/worker-install.md), a Linux PC or any new machine. No ssh deploy and no credential:
   * the credential is issued into a file on the machine (fffctl credential issue, the orchestration worker's or a
   * person's), and the installer's check (GET /machine/whoami) and the daemon's link need this record. Its folders,
   * host keys and sandbox count come from the installer's hello (adoptLayout). Until then it waits: never redeployed
   * over ssh. Again on a record still waiting: its label, host and limits change.
   */
  private addInstallRecord(typed: string, prev: Machine | undefined, opts: Parameters<MachineManager['deployMachine']>[0]): Machine {
    const id = typed.toLowerCase();
    if (prev && !prev.awaitingInstall) {
      throw new Error(`${id} already has a record (a daemon deployed over ssh): move it into a worker root with its installer's migrate (docs/worker-install.md, "Migrating"), not worker_install`);
    }
    if (opts.local) throw new Error("worker_install is for another computer: the portal's own host is added with local");
    const fixed = (['repoPath', 'appDir', 'unityEditorRoot', 'unityPath', 'tempDir', 'sandboxRoot'] as const).filter((k) => opts[k] !== undefined);
    if (fixed.length) throw new Error(`worker_install: its ${fixed.join(', ')} come from its installer (--root, docs/worker-install.md), not from add_machine`);
    const portalUrl = (opts.portalUrl ?? prev?.portalUrl ?? this.cfg.publicUrl ?? '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^/\s]+$/.test(portalUrl)) throw new Error('portal_url is required: the address the machine reaches this portal at, e.g. https://<host>.<tailnet>.ts.net (or set publicUrl in config.json)');
    const m: Machine = {
      ...(prev ?? { online: false, sessionIds: [], createdAt: new Date().toISOString() }),
      id,
      host: opts.host?.trim() || prev?.host || id,
      purpose: opts.purpose !== undefined ? normalizePurpose(opts.purpose) : (prev?.purpose ?? 'unused'),
      status: 'deploying',
      statusDetail: `waiting for its worker installer to run on ${opts.host?.trim() || prev?.host || id} (docs/worker-install.md): no daemon yet`,
      repoPath: prev?.repoPath ?? '',
      home: prev?.home ?? '',
      portalUrl,
      awaitingInstall: prev?.awaitingInstall ?? new Date().toISOString(),
      ...(typed !== id ? { name: typed } : {}),
      ...limitOptions(opts, prev),
      ...(opts.protectedPaths !== undefined ? { protectedPaths: opts.protectedPaths } : {}),
      ...(opts.librarySeed !== undefined ? { librarySeed: opts.librarySeed === '' ? undefined : opts.librarySeed } : {}),
      ...(opts.librarySeedCopy !== undefined ? { librarySeedCopy: opts.librarySeedCopy } : {}),
      ...(opts.unityBelowNormal !== undefined ? { unityBelowNormal: opts.unityBelowNormal, unityPriorityChosen: true as const } : {}),
      ...(opts.steadyFfu !== undefined ? { steadyFfu: opts.steadyFfu } : {}),
      ...(opts.playerMaxFps !== undefined ? { playerMaxFps: playerMaxFpsOption(opts.playerMaxFps, undefined) } : {}),
      ...(opts.playerRefusedArgs !== undefined ? { playerRefusedArgs: playerRefusedArgsOption(opts.playerRefusedArgs, undefined) } : {}),
      ...(opts.slotRepos !== undefined ? { slotRepos: opts.slotRepos } : {}),
      ...(opts.commitCheck !== undefined ? { commitCheck: opts.commitCheck } : {}),
      ...(opts.noTimedRuns !== undefined ? { noTimedRuns: opts.noTimedRuns } : {}),
      ...(opts.noPlayers !== undefined ? { noPlayers: opts.noPlayers } : {}),
      ...(opts.playOnly !== undefined ? { playOnly: opts.playOnly } : {}),
    };
    m.online = this.isOnline(id);
    this.store.putMachine(m);
    return m;
  }

  /** Tests only: allow a local machine on a host that is not Windows (the deploy itself is a fake there). */
  allowLocalAnywhere = false;

  /** The portal's own host as a machine (docs/beast-machine.md), if one is set up. */
  local(): Machine | undefined {
    return this.list().find((m) => m.local);
  }

  /**
   * Turn the portal's own host as a machine into one reached over ssh, or back (convert_machine, w466): the record only
   * (convertMachineRecord). Its daemon stays connected as it is, its agents run on, its token and sandboxes stay; it is
   * how BEAST stays the same machine when the portal moves to the VM, and comes back when it returns. A redeploy (asked
   * for, refused while agents run there) writes the new way into its daemon.json, with a new token.
   */
  convertMachine(id: string, to: 'ssh' | 'local', o: { sshHost?: string; portalUrl?: string; redeploy?: boolean } = {}): string {
    const m = this.require(id);
    if (o.redeploy) refuseInDryRun(`redeploying ${m.id}`);
    if (this.deploying.has(m.id)) throw new Error(`${m.id} is being deployed right now`);
    // Checked before anything changes: a redeploy restarts its daemon, which stops its agents.
    if (o.redeploy && this.liveCount(m.id) > 0) throw new Error(`${m.id} has ${this.liveCount(m.id)} agent(s) running; a redeploy would stop them. Convert without redeploy (its daemon stays connected), or stop them first`);
    if (to === 'local') {
      const other = this.list().find((x) => x.local && x.id !== m.id);
      if (other) throw new Error(`${other.id} is already the portal's own host as a machine; there can be only one`);
      if (process.platform !== 'win32' && !this.allowLocalAnywhere) throw new Error("a local machine (the portal's own host) is only supported on a Windows host so far");
      // The portal's own computer must hold the machine's clone: a machine that is another computer cannot become it.
      if (!m.repoPath || !fs.existsSync(m.repoPath)) throw new Error(`${m.repoPath || 'its main clone'} is not on this computer: ${m.id} cannot be the portal's own host here`);
    }
    const next = convertMachineRecord(m, to, { ...o, port: this.cfg.port, publicUrl: this.cfg.publicUrl, extras: to === 'ssh' ? this.localExtras() : undefined });
    this.store.putMachine(next);
    const kept = `${(next.sandboxes ?? []).length} sandbox(es), ${next.sessionIds.length} agent record(s), its token and limits kept`;
    const how = to === 'ssh' ? `reached over ssh as "${next.host}", portal_url ${next.portalUrl}` : `the portal's own host again (no ssh), portal_url ${next.portalUrl}`;
    const link = this.isOnline(next.id) ? 'Its daemon stays connected as it is, its agents running on' : 'Its daemon is offline now; it dials the URL in its daemon.json (relocate_machines changes that for a connected one)';
    let text = `${next.id} is ${how}; ${kept}. ${link}.`;
    if (o.redeploy) {
      this.deployMachine({ id: next.id });
      text += ` Redeploying it ${to === 'ssh' ? `over ssh to ${next.host}` : 'here, without ssh'}; list_machines shows progress.`;
    } else text += ` Its daemon.json still has the way it was deployed: a redeploy (add_machine, or convert_machine with redeploy) writes this one.`;
    return text;
  }

  /** The install over ssh (server/machineDeploy.ts); replaced by tests. */
  deployer: (opts: DeployOptions) => Promise<DeployResult> = async (opts) => (await import('./machineDeploy.ts')).deploy(opts);

  /**
   * Whether the daemon a deploy installed has connected: a link opened since its install step began, or one whose
   * hello names the version installed. Not "since the install returned": the new daemon often connects before the
   * ssh session that started it has closed, and was then never counted (m5, 2026-09-29: "installed, but the daemon
   * has not connected" while it was connected).
   */
  private deployedDaemonConnected(id: string, installAt: number, version: string) {
    const link = this.links.get(id);
    const hello = this.hellos.get(id);
    if (!link) return false;
    return link.since >= installAt || (!!hello && version !== 'unknown' && hello.daemon === version);
  }

  private async runDeploy(m: Machine, token: string, repoPath: string | undefined, previousAppDir: string | undefined) {
    this.deploying.add(m.id);
    // Whether the machine may have the new token: only the install step writes it there (daemon.json, w568).
    let reachedInstall = false;
    const { repoSlug } = await import('./machineDeploy.ts');
    const { ROOT } = await import('./config.ts');
    try {
      const dirs = { appDir: m.appDir, unityEditorRoot: m.unityEditorRoot, unityPath: m.unityPath, tempDir: m.tempDir, sandboxRoot: m.sandboxRoot };
      // The old daemon goes, and the new one starts, during the install step.
      let installAt = Date.now();
      const step = (s: string) => {
        if (s === 'installing') {
          installAt = Date.now();
          reachedInstall = true;
        }
        this.update(m.id, { statusDetail: s });
      };
      const r = await this.deployer({ host: m.host, id: m.id, portalUrl: m.portalUrl, token, root: ROOT, repoPath, repoSlug: repoSlug(this.cfg.repo.url), dirs, sandboxes: poolSettingsOf(m), previousAppDir, step, onPlatform: (platform) => this.update(m.id, { platform }), ...(m.local ? { local: true, extra: this.localExtras() } : m.daemonExtras ? { extra: m.daemonExtras } : {}) });
      const connected = () => this.deployedDaemonConnected(m.id, installAt, r.version);
      this.update(m.id, { repoPath: r.repoPath, home: r.home, platform: r.platform, statusDetail: `waiting for the daemon (${r.version}, node ${r.nodeVersion}) to connect` });
      if (r.started === false && !connected()) {
        // Windows: the task runs only in the user's logged-on session (docs/machines.md). The hello clears this.
        this.update(m.id, { status: 'error', statusDetail: `installed, but nobody is logged on to ${m.host}: the daemon starts when its user logs on to the desktop` });
        return;
      }
      // The old daemon's connection (if any) closes when launchd stops it; wait for the new one.
      await new Promise((res) => setTimeout(res, this.deployWaitMs.settle));
      for (let i = 0; i < 90 && !connected(); i++) await new Promise((res) => setTimeout(res, this.deployWaitMs.poll));
      this.update(
        m.id,
        connected()
          ? { status: 'ready', statusDetail: undefined }
          : { status: 'error', statusDetail: `installed, but the daemon has not connected to ${m.portalUrl}; see ${daemonLogPath(r.platform, m.appDir)} on ${m.host}` },
      );
    } catch (e) {
      // Failed before the install step: the machine never got the new token, so it keeps the one it has (w568). Failed
      // during it: it may have either, and both stay good until its daemon connects with one (settleCredential).
      if (!reachedInstall) dropStagedToken(this.cfg.dataDir, m.id);
      // A daemon still connected (the old one kept running, or it came back) works: not an error alongside a live
      // link, but the failed redeploy stays in view.
      const live = this.isOnline(m.id) && this.hellos.has(m.id);
      this.update(m.id, live ? { status: 'ready', statusDetail: `the last redeploy failed, so the previous daemon is still the one running: ${(e as Error).message}` } : { status: 'error', statusDetail: (e as Error).message });
    } finally {
      this.deploying.delete(m.id);
      this.dropWhy.delete(m.id); // the old daemon's link has dropped by now, or the deploy never got that far
    }
  }

  /**
   * daemon.json extras for the portal's own host: the MCP-for-Unity server its workers had (config unity.mcpServer), no
   * Max events file of its own (its agents write this server's, which it reads already: the spec names it), and the
   * host's idle-editor stop (config unity.idleStopMinutes).
   */
  private localExtras(): DaemonExtras {
    return localDaemonExtras(this.cfg);
  }

  /** Stop and unload the daemon on the machine (best effort), then forget the machine here. */
  async removeMachine(id: string) {
    const m = this.require(id);
    refuseInDryRun(`removing ${m.id} (its daemon would be unloaded over ssh)`);
    if (m.local && m.sandboxes?.length) throw new Error(`${m.id} still holds ${m.sandboxes.length} sandbox(es): delete them first, or convert it to an ssh machine with convert_machine`);
    const { undeploy } = await import('./machineDeploy.ts');
    let note = '';
    try {
      // Over the daemon's own link when it takes it (w1596): its unload job stops and unregisters it, as ssh would.
      if (!m.local && this.canLink(m.id)) await this.linkControl(m.id, 'uninstall');
      else await undeploy(m.host, m.platform, m.appDir, !!m.local);
    } catch (e) {
      note = ` (could not unload the daemon: ${(e as Error).message})`;
    }
    this.remove(m.id);
    return `Removed ${m.id}${note}. Its files stay in ${m.appDir ?? 'the .ff-factory folder in its home'} on the machine.`;
  }

  /**
   * The machine's own word that its daemon stops on purpose now (POST /machine/stopping, a worker migration, w513): as
   * after machine_daemon stop, the offline redeploy leaves it alone until a daemon says hello (which clears it).
   */
  stoppingOnPurpose(id: string): { ok: true } {
    this.update(id, { daemonStopped: true });
    return { ok: true };
  }

  /**
   * Start, stop or restart a machine's daemon over ssh. Stopping or restarting ends its agents, so it is refused
   * while any run unless forced (as a redeploy is). A stopped daemon is left alone by the offline redeploy until
   * it is started (or redeployed) again.
   */
  async controlDaemon(id: string, action: 'start' | 'stop' | 'restart' | 'read-fence-off' | 'read-fence-warn' | 'read-fence-on', force = false): Promise<string> {
    const m = this.require(id);
    refuseInDryRun(`a daemon ${action} on ${m.id}`);
    // w5546: the worker read fence's live off switch, over the daemon's link only; no restart, its agents run on.
    if (action === 'read-fence-off' || action === 'read-fence-warn' || action === 'read-fence-on') {
      await this.linkControl(m.id, action);
      const mode = action.slice('read-fence-'.length);
      return `${m.id}: the worker read fence is ${mode} for runs started from now on${mode === 'on' ? ' once its probe passes' : ' (Windows: any No-Read-Up label taken off; macOS and Linux: runs already going keep the read rules they started with until they end)'}; its daemon log says what the probe found.`;
    }
    if (this.deploying.has(m.id)) throw new Error(`${m.id} is being deployed right now`);
    const live = this.liveCount(m.id);
    // A daemon whose agents run in agent hosts (w605) restarts without stopping them; a stop still ends them.
    const keeps = action === 'restart' && this.agentHostsOf(m.id);
    if (action !== 'start' && live > 0 && !force && !keeps) throw new Error(`${m.id} has ${live} agent(s) running; a daemon ${action} stops them. Stop them first or pass force.`);
    // A stop is on purpose: its agents stay stopped. A restart resumes the ones it cut off mid-turn.
    if (action !== 'start') this.expectDrop(m.id, action === 'stop' ? false : 'was restarted (machine_daemon restart)');
    // A restart goes over the daemon's own link when it takes one (w1596): it exits and its supervisor starts it again.
    if (action === 'restart' && this.canLink(m.id)) {
      await this.linkControl(m.id, 'restart');
      this.update(m.id, { daemonStopped: undefined });
      return `${m.id}: restarted over its daemon's link (its supervisor starts it again${keeps ? '; its agents run on and the new daemon takes them back' : ''}).`;
    }
    const { controlDaemon, TASK_ALREADY_RUNNING, SUPERVISOR_HAS_DAEMON } = await import('./machineDeploy.ts');
    const done = await controlDaemon(m.host, m.platform, action, m.appDir, !!m.local);
    this.update(m.id, { daemonStopped: action === 'stop' ? true : undefined });
    // w6784: BEAST's start at 2026-11-28 08:20Z answered "started" while its supervisor waited on a daemon stuck mid-exit.
    if (done.includes(TASK_ALREADY_RUNNING) && !this.isOnline(m.id)) return `${m.id}: ${done}, and no daemon of it is connected: its supervisor or its daemon is stuck (its supervisor recovers a daemon stuck mid-exit by itself and says so in logs\\supervisor.log, unless supervisor-warn-only is set; docs/machines.md, "A daemon stuck mid-exit").`;
    if (done.includes(SUPERVISOR_HAS_DAEMON) && !this.isOnline(m.id)) return `${m.id}: ${done}, and no daemon of it is connected: machine_daemon restart asks that supervisor for a fresh one (docs/machines.md, "A daemon stuck mid-exit").`;
    return `${m.id}: ${done}.`;
  }

  // ---------------------------------------------------------------- sessions

  createSession(machineId: string, opts: { kind: 'worker' | 'standing'; title: string; model?: string; modelPinned?: 'asked' | 'auto'; modelAuto?: string; modelList?: 'small'; effort?: EffortLevel; permissionMode: PermissionMode; standingId?: string; requestedBy?: Requester; sandbox?: string }) {
    const m = this.require(machineId);
    const sb = opts.sandbox ? this.requireSandbox(m.id, opts.sandbox) : undefined;
    const now = new Date().toISOString();
    const info: SessionInfo = {
      id: randomUUID().slice(0, 8),
      kind: opts.kind,
      machineId: m.id,
      ...(sb ? { machineSandbox: sb.id } : {}),
      standingId: opts.standingId,
      title: opts.title,
      status: 'stopped',
      model: opts.model,
      ...(opts.modelPinned ? { modelPinned: opts.modelPinned } : {}),
      ...(opts.modelAuto ? { modelAuto: opts.modelAuto } : {}),
      ...(opts.modelList ? { modelList: opts.modelList } : {}),
      effort: opts.effort,
      permissionMode: opts.permissionMode,
      createdAt: now,
      lastActivityAt: now,
      turns: 0,
      costUsd: 0,
      pendingPermissions: [],
      ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
    };
    const h = this.sessions.adopt(new RemoteSession(info, this));
    m.sessionIds = [...m.sessionIds, info.id];
    if (sb) sb.sessionIds = [...sb.sessionIds, info.id];
    this.store.putMachine(m);
    return h;
  }

  /** RemoteSession.send: checked here so the caller gets the error at once. */
  dispatchSend(s: RemoteSession, text: string, from: 'human' | 'orchestrator' | 'system', uuid: string, images: ImageInput[] = [], requestedBy?: Requester, attachments: DeliveredAttachment[] = []) {
    const m = this.require(s.info.machineId!);
    if (!this.isOnline(m.id)) throw new Error(`machine ${m.id} is offline (asleep, or its daemon is not running)`);
    // Files come with it (docs/attachments.md): only a daemon that fetches them gets them, never one that would drop them.
    const proto = this.hellos.get(m.id)?.protocol ?? 0;
    if (attachments.length && proto < ATTACHMENT_PROTOCOL) {
      this.checkOutdated();
      throw new Error(`${m.id}'s daemon speaks protocol ${proto} and cannot fetch attachments; it is redeployed once no agent runs there. Try again in a few minutes.`);
    }
    const sbId = s.info.machineSandbox;
    if (sbId && !s.live) {
      const sb = this.requireSandbox(m.id, sbId);
      this.requireSandboxDaemon(m.id);
      if (sb.status !== 'ready') throw new Error(`sandbox ${m.id}/${sb.id} is ${sb.status}${sb.statusDetail ? ` (${sb.statusDetail})` : ''}`);
      // The agent limits count mid-turn agents only and are waited for, not refused: SessionManager queues a message
      // until placeFull says a slot is free (w384).
    } else if (!s.live && !sbId) {
      // A worker outside a sandbox is refused (w536); a standing agent waits for the agent cap (placeFull).
      const why = this.mainCloneRefusal(m, s.info.kind);
      if (why) throw new Error(why);
    }
    if (!this.hooks) throw new Error('machines are not wired up');
    // A new agent process is built from the spec by the daemon's own code: a daemon whose protocol this portal no
    // longer drives may not understand it. One from another commit in range does (w605). A live process only gets the
    // text, so it carries on.
    const why = s.live ? undefined : this.outdated(m.id);
    if (why) {
      this.checkOutdated();
      const busy = this.liveCount(m.id);
      throw new Error(`${m.id}'s daemon is outdated (${why}): ${this.deploying.has(m.id) ? 'it is being redeployed now' : busy ? `it is redeployed once its ${busy} running agent(s) stop` : 'redeploying it now'}. Try again in a few minutes.`);
    }
    // Redeployed while idle (an update was available): its daemon is about to stop, so a new process waits for the new one.
    if (!s.live && this.deploying.has(m.id)) throw new Error(`${m.id}'s daemon is being redeployed now. Try again in a few minutes.`);
    // w8703: a new process starts on its person's default model when that is not the model its last one ran on; a live
    // process keeps its model (it is stopped between turns first, SessionManager.moveFor). The record changes only once
    // the spec is made: a start its pool holds (PoolHeldError) changes nothing, and is asked again at the next try.
    // Not while a start is in flight or its daemon has its turn (review of w8703, finding 1): a second message then reaches
    // the process the first one started, on the model that start named, so naming another here would log a switch that
    // never happened and its daemon's next report would put the old model back for good.
    const remodel = s.live || s.info.kind !== 'worker' || isMidTurn(s.info) || this.starting.has(s.info.id) ? undefined : this.hooks.modelFor?.(s.info);
    const hadModel = s.info.model;
    // w9491, w9590: a move to the other engine (weekly Gemini cap, agy quota, or held Claude pool) cannot resume the conversation: a new one, with a hand-off.
    const hadConversation = s.info.sdkSessionId;
    const handOff = remodel?.fresh && hadConversation ? this.hooks.freshHandOff?.(s.info, remodel.handOffOpening) : undefined;
    if (remodel) s.info.model = remodel.model;
    if (handOff) delete s.info.sdkSessionId;
    let spec: LaunchSpec;
    try {
      spec = this.hooks.specFor(s.info, m);
    } catch (e) {
      if (remodel) s.info.model = hadModel;
      if (handOff) s.info.sdkSessionId = hadConversation;
      throw e;
    }
    const otherEngine = !s.live && s.info.kind === 'standing' && !isMidTurn(s.info) && !this.starting.has(s.info.id) && this.settleStanding(s, spec);
    if (remodel) {
      // Back on Auto: nothing forces it any more. Forced: the model Auto gave it is kept for the way back.
      if (remodel.auto) delete s.info.modelAuto;
      else s.info.modelAuto ??= hadModel;
      // The model its last reply came from was the old process's: the new one's first reply sets it again (w1358).
      delete s.info.activeModel;
      this.touch(s);
    }
    // A live process keeps the account it started on; only a new process takes the one this spec names (w1031).
    const ranAs = s.live ? undefined : this.hooks.accountOf?.(s.info.id);
    if (ranAs && s.info.ranAs !== ranAs) {
      s.info.ranAs = ranAs;
      this.touch(s);
    }
    // w11194: only a process started with the rule in its instructions was told that its temp folder is erased after its DONE.
    if (!s.live && !!s.info.eraseTold !== spec.append.includes(TEMP_ERASED_RULE)) {
      if (s.info.eraseTold) delete s.info.eraseTold;
      else s.info.eraseTold = true;
      this.touch(s);
    }
    const ranFor = s.live ? s.info.ranFor : this.hooks.personOf?.(s.info.id);
    if (ranFor !== s.info.ranFor) {
      if (ranFor) s.info.ranFor = ranFor;
      else delete s.info.ranFor;
      this.touch(s);
    }
    const ranGithubFor = s.live ? s.info.ranGithubFor : this.hooks.githubPersonOf?.(s.info.id);
    if (ranGithubFor !== s.info.ranGithubFor) {
      if (ranGithubFor) s.info.ranGithubFor = ranGithubFor;
      else delete s.info.ranGithubFor;
      this.touch(s);
    }
    // The FF Factory code a new process starts on (w1166): its daemon's commit. One that ran other code before hears so
    // first: its system prompt and guard may now say otherwise than what it read earlier in the conversation.
    const code = s.live ? undefined : this.daemonCommit(m.id);
    const updated = code && s.info.turns > 0 && (!s.info.ranOn || !sameCommit(s.info.ranOn, code)) ? updatedNote(s.info.ranOn, code) : undefined;
    if (code && s.info.ranOn !== code) {
      s.info.ranOn = code;
      this.touch(s);
    }
    const catalog = this.hellos.get(m.id)?.catalog;
    if (spec.mcp && catalog) spec.mcp = { ...spec.mcp, tools: spec.mcp.tools.filter((t) => catalog.includes(t.name)) };
    // Stored here first, so the daemon's transcript event can name them without sending them back.
    const withIds = images.map((i) => ({ ...i, id: i.id ?? this.store.saveImage(s.info.id, i.mediaType, i.data) }));
    // The daemon fetches each file into the place's Inbox (GET /machine/attachments/<id>), which this lets it do.
    if (attachments.length) this.attachments?.grant(m.id, attachments.map((a) => a.id));
    const files = attachments.map(({ path: _p, error: _e, ...ref }) => ref);
    // Placed again in another sandbox while it was stopped (w640): its first message there says where it is now.
    const moved = !s.live && s.info.movedFrom && sbId ? this.requireSandbox(m.id, sbId) : undefined;
    // Its uncommitted work was committed before its sandbox was released (w656): it hears so first.
    const saved = !s.live && s.info.savedWork ? savedNote(s.info.savedWork) : undefined;
    // Its Live view ended with its sandbox's release (w1582): it stages the view again before it answers.
    const lost = !s.live && s.info.liveLost ? liveLostNote(s.info.liveLost) : undefined;
    const said = [handOff, updated, moved ? movedNote(m, s.info.movedFrom!, moved) : undefined, saved, lost, text].filter(Boolean).join('\n\n');
    // w5515: the account this send hands it; its daemon's report of the account its process started on is taken only if it is one of these.
    const handed = this.handedAccounts.get(s.info.id) ?? new Set<string>();
    handed.add(sessionAccount(spec.env, m.id, !!m.local));
    this.handedAccounts.set(s.info.id, handed);
    this.post(m.id, { type: 'send', info: s.info, lastSeq: this.store.lastSeq(s.info.id), spec, text: said, from, uuid, images: withIds, ...(requestedBy ? { requestedBy } : {}), ...(files.length ? { attachments: files } : {}), ...(handOff || otherEngine ? { fresh: true as const } : {}) });
    // A fresh start (w9491) still moved a conversation along: logged as a switch, as one that kept it is.
    if (remodel) this.hooks.modelMoved?.(handOff ? { ...s.info, sdkSessionId: hadConversation } : s.info, hadModel, remodel.why);
    // w3597: it takes a slot from now, and its message is kept in case the daemon refuses it at an agent cap.
    // w11735: kept too when it may only go to a running process, in case none runs there.
    if (spec.liveOnly) {
      const kept: UnreportedSend = { id: s.info.id, at: Date.now(), again: 0, text: said, from, uuid, images: withIds, ...(requestedBy ? { requestedBy } : {}), ...(attachments.length ? { attachments } : {}) };
      this.liveOnlySent.set(s.info.id, [...(this.liveOnlySent.get(s.info.id) ?? []), kept].slice(-20));
    } else if (!isMidTurn(s.info)) {
      this.starting.set(s.info.id, { at: Date.now(), text: said, from, uuid, images: withIds, ...(requestedBy ? { requestedBy } : {}), attachments });
      const resumeOf = this.sessions.resumeOfLast(s.info.id);
      this.unreported.sent({ id: s.info.id, at: Date.now(), text: said, from, uuid, images: withIds, ...(requestedBy ? { requestedBy } : {}), ...(attachments.length ? { attachments } : {}), ...(resumeOf ? { resumeOf } : {}) });
      this.liveCountsChanged();
    }
    if (moved || saved || lost) {
      const left = lightLeftOf(s.info);
      if (left) s.info.lightLeft = left;
      delete s.info.movedFrom;
      delete s.info.savedWork;
      delete s.info.liveLost;
      this.touch(s);
    }
  }

  /** Its agent host produced something (w691): it started, so a failed start before is over. */
  private hostStarted(s: RemoteSession) {
    if (!s.info.hostFailure) return;
    delete s.info.hostFailure;
    this.store.putSession(s.info);
  }

  touch(s: RemoteSession) {
    this.store.putSession(s.info);
  }

  /** w11563: some of the worker's requests are in another portal. */
  isSplit(info: SessionInfo): boolean {
    return !!this.store.split?.(info);
  }

  forget(s: RemoteSession) {
    this.liveRemoteIds.delete(s.info.id);
    const m = this.store.machines.get(s.info.machineId ?? '');
    if (m) {
      m.sessionIds = m.sessionIds.filter((x) => x !== s.info.id);
      m.removedSessions = [...(m.removedSessions ?? []).filter((x) => x !== s.info.id), s.info.id].slice(-REMOVED_KEPT);
      for (const sb of m.sandboxes ?? []) sb.sessionIds = sb.sessionIds.filter((x) => x !== s.info.id);
      this.store.putMachine(m);
    }
  }

  /** Send to a machine's daemon. Throws when it is offline unless `must` is false (then a no-op). */
  /**
   * The GitHub App installation tokens a machine's runs may use (w1519, server/githubApps.ts forMachine), set by
   * server/index.ts; undefined or empty: none.
   */
  ghAppTokensFor?: (machineId: string) => GhAppToken[];

  /** Send the current GitHub App tokens to `machineId`, or to every connected daemon that keeps them (on each new token). */
  pushGhAppTokens(machineId?: string) {
    for (const id of machineId ? [machineId] : [...this.links.keys()]) {
      if (!this.hellos.get(id)?.ghApp) continue;
      this.post(id, { type: 'gh_app_tokens', tokens: this.ghAppTokensFor?.(id) ?? [] }, false);
    }
  }

  /** The vault GitHub token of a daemon's own git and gh (w11633, server/githubTokens.ts daemonToken), set by server/index.ts. */
  ownGithubFor?: (machineId: string) => { token?: string; label?: string; missing?: string; vaultOnly?: boolean };
  /** What each connected daemon was last sent, as a hash: a push says nothing where nothing changed. */
  private readonly ownGithubSent = new Map<string, string>();

  /** Send `machineId` (`fresh`: at its hello, whatever it had), or every connected daemon whose answer changed, its vault token. */
  pushOwnGithub(machineId?: string, fresh = false) {
    if (!this.ownGithubFor) return;
    for (const id of machineId ? [machineId] : [...this.links.keys()]) {
      if (!this.hellos.get(id)?.ownGithub) continue;
      const { token, label, missing, vaultOnly } = this.ownGithubFor(id);
      const msg = { type: 'own_github' as const, ...(token ? { token } : {}), ...(label ? { label } : {}), ...(missing ? { missing } : {}), ...(vaultOnly ? { vaultOnly } : {}) };
      const key = createHash('sha256').update(JSON.stringify(msg)).digest('hex');
      if (!fresh && this.ownGithubSent.get(id) === key) continue;
      this.ownGithubSent.set(id, key);
      this.post(id, msg, false);
    }
  }

  post(machineId: string, msg: ToDaemon, must = true) {
    const link = this.links.get(machineId);
    if (!link) {
      if (must) throw new Error(`machine ${machineId} is offline`);
      return;
    }
    if (msg.type === 'project_assign') this.syncAgentsHold(machineId, true); // w11545: before its first agent can start
    link.ws.send(JSON.stringify(msg));
  }

  // ---------------------------------------------------------------- the /machine socket

  /**
   * Take over an HTTP upgrade to /machine. Returns false if the token is bad (the socket is already answered).
   * After 10 failures from an address in 15 minutes it is answered 429, and refusals then are not counted: a
   * daemon retrying every half minute would otherwise keep its own lockout going forever. A good token always
   * gets in and clears the address's record (a daemon fixed by a reinstall must not wait out the lockout).
   * Tokens are 240+ random bits checked with one SHA-256, so the lockout is not what stops guessing.
   */
  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, ip: string) {
    const cred = this.admit(req, socket, ip);
    if (!cred) return false;
    const { id, hash, staged } = cred;
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attach(id, ws, hash);
      // The token file is written (synchronously, fsynced) after this turn, so the daemon's 101 goes out first; the
      // link keeps the hash it presented, which dropRevoked accepts while it is the staged one (w568).
      setImmediate(() => this.settleCredential(id, staged));
    });
    return true;
  }

  /**
   * A live view's frame socket from a daemon (w1398, docs/live-view.md): /machine/live/<liveId>, the same token and lockout
   * as /machine, binary messages (each a JPEG), no compression. `onLiveFrames` takes it; false when refused (answered).
   */
  upgradeLive(req: http.IncomingMessage, socket: Duplex, head: Buffer, ip: string, liveId: string) {
    const cred = this.admit(req, socket, ip);
    if (!cred) return false;
    this.liveWss.handleUpgrade(req, socket, head, (ws) => {
      if (!this.onLiveFrames?.(cred.id, liveId, ws)) ws.close(4404, 'no such live view on this machine');
    });
    return true;
  }

  /** Takes a daemon's live frame socket (server/live.ts); false when the view is not this machine's. */
  onLiveFrames?: (machineId: string, liveId: string, ws: WebSocket) => boolean;
  /** A daemon's live view state (server/live.ts). */
  onLiveState?: (machineId: string, msg: Extract<FromDaemon, { type: 'live_state' }>) => void;
  /** A daemon set a live view up again from its stage recipe (w1839, server/live.ts staged). */
  onLiveStaged?: (machineId: string, msg: Extract<FromDaemon, { type: 'live_staged' }>) => void;
  /** A daemon that streams live views said hello (w1509): the views it runs now, or undefined from an older one. */
  onLiveHello?: (machineId: string, running: DaemonLiveView[] | undefined) => void;
  /** w11776: a daemon said hello, at once (onOnline comes RESUME_DELAY_MS later, long for a laptop awake for seconds). */
  onHello?: (machineId: string) => void;
  /** A daemon's hello has been handled (its resumes started, w1944): the capacity ping hears its room. */
  onOnline?: (machineId: string) => void;
  /** w4468: a person's game there ended, so its play hold lifted: Queued work may be placed there again. */
  onPlayEnded?: (machineId: string) => void;
  /** w10073: an ffu build slot (or disk admission) freed on a previously full computer: Queued FFU work may start. */
  onFfuSlotFreed?: (machineId: string) => void;
  /** w10894: a computer's agents and FFU slots as placement counts them, for the page (Agents.pageCapacity). */
  capacityFor?: (machineId: string) => ComputerCapacity | undefined;
  private readonly pageCaps = new Map<string, ComputerCapacity>();

  /** Sends machine `id`'s stats to the page with its capacity now. */
  private emitStats(id: string) {
    const stats = this.stats.get(id);
    if (!stats) return;
    const capacity = this.capacityFor?.(id);
    if (capacity) this.pageCaps.set(id, capacity);
    else this.pageCaps.delete(id);
    emit({ type: 'machine_stats', id, stats: pageStats({ ...stats, ...(capacity ? { capacity } : {}) }) });
  }

  /** Every machine's stats as a page that loads gets them: with the capacity last sent. */
  allPageStats(): Record<string, MachineStats> {
    return Object.fromEntries(Object.entries(this.allStats()).map(([id, s]) => {
      const capacity = this.pageCaps.get(id);
      return [id, pageStats(capacity ? { ...s, capacity } : s)];
    }));
  }
  /** w10898: whether each computer could take a new FFU build at the last look. */
  private readonly ffuTakes = new Map<string, boolean>();
  /**
   * w10898: tells onFfuSlotFreed when computer `id` begins to take new FFU builds: a slot and the disk for one. Looked at on
   * each slot report and each disk report, which come apart: a drive that climbs back over the floor counts as a freed slot
   * does. The first look says nothing (a portal restart frees no slot).
   */
  private noteFfuTakes(id: string) {
    const r = this.stats.get(id)?.ffuSlots;
    if (!r) return;
    const disk = this.diskRoom(id);
    const now = ffuSlotFreeOf(r, 0, disk?.freeBytes, disk?.warnGB, disk?.floorGB);
    const was = this.ffuTakes.get(id);
    this.ffuTakes.set(id, now);
    if (now && was === false) this.onFfuSlotFreed?.(id);
  }
  private readonly liveWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });

  /** The token check of an upgrade from a daemon (lockout, dry run); the socket is answered when it fails. */
  private admit(req: http.IncomingMessage, socket: Duplex, ip: string): { id: string; hash: string; staged: boolean } | undefined {
    // A dry run (server/dryRun.ts) links no daemon: a daemon that found it (relocated by mistake) keeps dialling and falls
    // back to its own portal (RELOCATE_FALLBACK_MINUTES).
    if (dryRun()) {
      console.warn(`machine: refused a daemon link from ${ip}: ${DRY_RUN_WHY}`);
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return undefined;
    }
    const now = Date.now();
    const recent = (this.failures.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
    const cred = this.credential(req.headers.authorization);
    const id = cred && this.store.machines.has(cred.id) ? cred.id : undefined;
    if (!id) {
      const locked = recent.length >= 10;
      if (!locked) recent.push(now);
      if (recent.length) this.failures.set(ip, recent);
      else this.failures.delete(ip);
      const old = this.replacedCredential(req.headers.authorization);
      console.warn(`machine: refused a connection from ${ip}${locked ? ' (too many failures)' : ''}${old ? `: it presents ${old}'s replaced credential` : ''}`);
      if (old) this.replacedDial(old, ip, now);
      // CRLF as HTTP has it: a bare LF made the daemon's client fail to parse the refusal and log a parse error, not the 401.
      socket.write(`HTTP/1.1 ${locked ? '429 Too Many Requests' : '401 Unauthorized'}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return undefined;
    }
    this.failures.delete(ip);
    // The address each daemon links from (w5575): what the tailnet-only check judges, listed before it is enforced.
    console.log(`machine ${id}: link from ${ip}`);
    return { id, hash: cred!.hash, staged: cred!.staged };
  }

  /** The machine whose replaced credential (server/machineTokens.ts replacedKey) a refused bearer token is, if any (w8913). */
  private replacedCredential(header: string | undefined): string | undefined {
    const m = BEARER.exec(header ?? '');
    const want = m && this.store.machines.has(m[2]) ? this.tokens()[replacedKey(m[2])] : undefined;
    return want && timingSafeEqual(Buffer.from(want, 'hex'), createHash('sha256').update(m![1]).digest()) ? m![2] : undefined;
  }

  /**
   * w8913: a refused dial with machine `id`'s replaced credential. While the machine is connected with its current one, the
   * dialler is another daemon: BEAST's old Wingman daemon dialled so from 2026-12-19 to 12-24, 13,000 refusals that named
   * only an address. The dials of a daemon that is just being given its new credential end before REPLACED_DIAL.afterMs.
   */
  private replacedDial(id: string, ip: string, now: number) {
    const seen = this.replacedDials.get(id);
    const d = seen && now - seen.last < REPLACED_DIAL.gapMs ? seen : { since: now, last: now, told: seen?.told };
    d.last = now;
    this.replacedDials.set(id, d);
    if (!this.links.has(id) || now - d.since < REPLACED_DIAL.afterMs) return;
    if (d.told !== undefined && now - d.told < REPLACED_DIAL.againMs) return;
    d.told = now;
    const name = this.store.machines.get(id)?.name ?? id;
    this.replacedDialAlert?.(
      id,
      `${name}: a second daemon keeps dialling`,
      `[machines] ${id} is connected, and another daemon has dialled this portal from ${ip} for ${Math.round((now - d.since) / 60_000)} min with the credential ` +
        `${id}'s current one replaced. It is refused each time and takes no work. It is most likely an older install for this portal that nobody stopped ` +
        `(on ${id}, or a copy of its folder elsewhere): find its task or service, check that it holds no sandboxes or unpushed work, and retire it. ` +
        `docs/machines.md, "A second daemon with a replaced credential is named".`,
    );
  }

  /**
   * A /machine request or upgrade the tailnet-only check refused (w5575, server/machineLinkGate.ts): the machine its bearer
   * token belongs to, if any, so a lockout of a real machine is seen rather than taken for a machine that is offline. The
   * token only names the machine; the request stays refused and no failure is counted. Logged every time, alerted once an
   * hour per machine.
   */
  linkRefused(req: Pick<http.IncomingMessage, 'headers'>, address: string, why: string, now = Date.now()): string | undefined {
    const cred = this.credential(req.headers.authorization);
    const m = cred ? this.store.machines.get(cred.id) : undefined;
    if (!m) return undefined;
    this.lastDial.set(m.id, now);
    console.warn(`machine ${m.id}: link refused by machineLinkTailnet (enforce) from ${address}: ${why}`);
    const last = this.linkRefusedAt.get(m.id);
    if (last !== undefined && now - last < 60 * 60_000) return m.id;
    this.linkRefusedAt.set(m.id, now);
    this.linkRefusedAlert?.(
      m.id,
      `${m.name ?? m.id}: daemon link refused (machineLinkTailnet)`,
      `[machines] ${m.id}'s daemon reached the portal from ${address}, outside the tailnet (${why}), and machineLinkTailnet "enforce" refused it: ` +
        `it is locked out, not offline, and redials about every 30 to 40 s. To let it back in, set machineLinkTailnet to "warn": the dispatcher calls ` +
        `set_app_config machineLinkTailnet "warn" with the work_id of an open request an owner asked for in their own words; with none open, a worker ` +
        `merges the one-line change of the default to "warn" (server/machineLinkGate.ts machineLinkMode), which deploys by itself (only while some machine still links, since workers run on them). ` +
        `docs/machines.md, "The daemon link is tailnet-only". Nobody needs to go to the machine.`,
    );
    return m.id;
  }

  /** w11563: a removed session the store has again was restored: forgotten as removed, so it is not stopped once it moves to another portal. */
  private forgetRestored(m: Machine) {
    if (!m.removedSessions?.some((id) => this.store.sessions.has(id))) return;
    m.removedSessions = m.removedSessions.filter((id) => !this.store.sessions.has(id));
    this.store.putMachine(m);
  }

  /** The welcome a daemon gets on connecting, and again when its hello moved its pool (w513). */
  private welcomeOf(m: Machine, sessions = m.sessionIds.filter((sid) => this.store.sessions.has(sid)).map((sid) => ({ id: sid, lastSeq: this.store.lastSeq(sid) }))) {
    // w2313: every session the machine has NOW. The daemon stops each one the welcome does not name, and attach's list is
    // taken when the link opens: on beast (over ATTACH_SLICE sessions) the welcome went out 40 s later, after a3d1d9f7 had
    // been created, given its brief on the hello and started there, so the daemon stopped it mid-turn and nothing resumed it.
    const listed = new Set(sessions.map((s) => s.id));
    const late = (this.store.machines.get(m.id) ?? m).sessionIds.filter((sid) => !listed.has(sid) && this.store.sessions.has(sid));
    if (late.length) sessions = [...sessions, ...late.map((sid) => ({ id: sid, lastSeq: this.store.lastSeqNow(sid) ?? 0 }))];
    // A worker root install (w513) whose record has no pool of its own yet keeps daemon.json's until its hello says it.
    const pool = m.sandboxRoot || !m.root ? poolSettingsOf(m) : undefined;
    const { ids: resumable, wakes, owners, mayReturn, saidDone, ffuQueued, lightLimit, key } = this.resumableNow(m, resumableIndex(this.store.work.values()));
    this.sentResumable.set(m.id, key);
    const timedSent = this.timedSent?.(m.id);
    // w11545: whichever computer they are recorded on, so one that is moved needs no new welcome.
    const split = this.store.split;
    const partKnown = split ? [...this.store.sessions.values()].filter((s) => split(s)).map((s) => s.id) : [];
    const named = new Set(sessions.map((s) => s.id));
    this.forgetRestored(this.store.machines.get(m.id) ?? m);
    const removed = ((this.store.machines.get(m.id) ?? m).removedSessions ?? []).filter((id) => !named.has(id) && !this.store.sessions.has(id) && !split?.({ id }));
    return { type: 'welcome' as const, marks: true as const, machineId: m.id, ...(removed.length ? { removed } : {}), ...(partKnown.length ? { partKnown } : {}), ...(timedSent ? { timedSent } : {}), maxSessions: agentCap(m), agentLimit: agentCap(m), sessions, sandboxes: pool, resumable, wakes, owners, mayReturn, ...(saidDone.length ? { saidDone } : {}), ...(ffuQueued.length ? { ffuQueued } : {}), ...(lightLimit === undefined ? {} : { lightLimit }) };
  }

  /** What each daemon was last told of its resumable sessions (joined ids), so a change is sent once. */
  private readonly sentResumable = new Map<string, string>();

  /**
   * What a machine's daemon is told of its sessions: the resumable ones, their check-ins and their owners, with the key that
   * says whether it was told the same before. `index` is one read of the ledger (server/resumable.ts resumableIndex), made by
   * the caller for this call only and shared by every machine it asks for (w8938): nothing here is kept between two calls.
   */
  private resumableNow(m: Machine, index: ResumableIndex) {
    const wakes = this.wakesOf(m, index);
    const ids = this.resumableOf(m, index, wakes);
    const owners = this.ownersOfMachine(m, index);
    const ffuQueued = this.ffuQueuedFor(m.id, index);
    const lightLimit = this.lightLimit?.(m);
    const mayReturn = this.mayReturnOf(m);
    const saidDone = this.saidDoneOf(m, new Set([...ids, ...mayReturn]));
    return { ids, wakes, owners, mayReturn, saidDone, ffuQueued, lightLimit, key: resumableKey(ids, wakes, owners, ffuQueued, lightLimit, mayReturn, saidDone) };
  }

  /**
   * w11194: a machine's workers whose temp folder goes with no check for unsaved work (server/saidDone.ts mayErase), none of
   * them `waited` for or able to start again. Read at every use, as the rest: a reopened request takes its workers off at once.
   */
  private saidDoneOf(m: Machine, waited: ReadonlySet<string>): string[] {
    return m.sessionIds.filter((id) => !waited.has(id) && mayErase(this.store.sessions.get(id), this.store.work)).sort();
  }

  /**
   * w11174: a machine's sessions that may start again though no open request or check-in names them: a standing agent
   * between runs, one with a message queued, parked on its pool or not yet shown to have arrived, one a dropped daemon or
   * a dead host cut off mid-turn, one a build paused. Its daemon ends no program of these (machine/leftovers.ts nodePass).
   */
  private mayReturnOf(m: Machine): string[] {
    return this.mayReturnIn(m.sessionIds, this.cutOff.get(m.id)?.sessions);
  }

  private mayReturnIn(ids: string[], cutOff: string[] = []): string[] {
    const waiting = new Set([...this.sessions.parked().map((q) => q.id), ...this.unreported.of().map((e) => e.id), ...cutOff, ...(this.buildPaused?.(ids) ?? [])]);
    const back = (id: string): boolean => {
      const i = this.store.sessions.get(id);
      return !!i && (i.kind === 'standing' || waiting.has(id) || this.sessions.hasQueued(id) || !!i.heldSince || (!!i.turnOpenSince && !i.stoppedOnPurpose && !['starting', 'running', 'idle'].includes(i.status)));
    };
    return ids.filter(back).sort();
  }

  /**
   * w11686: whether worker `id` said DONE itself, so that its temp folder goes with no check for unsaved work (server/saidDone.ts mayErase),
   * for the portal host's own clean-up. `removed`: what the portal kept of it when it was removed.
   */
  saidDone(id: string, removed?: Pick<SessionInfo, 'saidDone'>): boolean {
    const s = this.store.sessions.get(id) ?? (removed?.saidDone && { id, kind: 'worker' as const, eraseTold: true as const, saidDone: removed.saidDone });
    return mayErase(s, this.store.work);
  }

  /**
   * w11652: which of `ids` do not count as closed, each with why: what a daemon is told of its sessions (resumableNow) and asks
   * before it removes a temp folder (machine/daemon.ts sessionNotClosed), for the portal host's own clean-up. `removed`: those
   * the portal removed, with when each was made and its check-in. Such a one is held by what still names it: a request, a check-in, a message.
   */
  notClosed(ids: string[], removed: ReadonlyMap<string, { createdAt?: string; wakeAt?: string }> = new Map()): Map<string, string> {
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const index = resumableIndex(this.store.work.values());
    const held = new Set(index.held.map((h) => h.session));
    const queued = new Set([...this.sessions.queuedSessionIds(), ...this.sessions.parked().map((q) => q.id)]);
    const back = new Set(this.mayReturnIn(ids, [...this.cutOff.values()].flatMap((c) => c.sessions)));
    const why = (id: string): string | undefined => {
      const info = this.store.sessions.get(id);
      const gone = info ? undefined : removed.get(id);
      if (this.sessions.sessions.get(id)?.live) return 'it runs';
      if (!info && !gone) return unknownWorkerWhy(id);
      if (this.store.split?.(info ?? { id, createdAt: gone?.createdAt })) return 'some of its requests are in another portal';
      if (index.waited.has(id)) return 'it is on a request that is not closed';
      if (held.has(id) || info?.wakeAt || Date.parse(gone?.wakeAt ?? '') > Date.now()) return 'it has a check-in set';
      if (queued.has(id)) return 'a message waits for it';
      if (back.has(id)) return 'it may be started again (a standing agent, a message on its way, a cut-off turn or a build that paused it)';
      return undefined;
    };
    for (const id of ids) {
      const w = why(id);
      if (w) out.set(id, w);
    }
    return out;
  }

  /** w10073: priority ranks of open Queued FFU requests that can run on `machineId` (from the single-pass resumableIndex). */
  private ffuQueuedFor(machineId: string, index: ResumableIndex): number[] {
    if (!index.ffuQueued.length) return [];
    const target = machineId.toLowerCase();
    const ranks: number[] = [];
    for (const q of index.ffuQueued) {
      if (q.needs && !q.needs.includes(target)) continue;
      ranks.push(q.rank);
    }
    return ranks.sort((a, b) => b - a);
  }

  /** A machine's sessions that a request or a pending check-in (`wakes`, wakesOf) still waits for: their temp folders survive a stop (server/resumable.ts, w1097, w2987). */
  private resumableOf(m: Machine, index: ResumableIndex, wakes: Record<string, string>): string[] {
    return resumableIn(index, m.sessionIds.filter((sid) => this.store.sessions.has(sid)), Object.keys(wakes));
  }

  /** The machine's sessions with a request not yet closed, and the requests they are on (w1379): what `ff-leftovers folders` checks a delete against. */
  private ownersOfMachine(m: Machine, index: ResumableIndex): Record<string, SessionOwner> {
    const sessions = m.sessionIds.flatMap((sid) => {
      const info = this.store.sessions.get(sid);
      return info ? [{ id: sid, machineSandbox: info.machineSandbox, status: info.status }] : [];
    });
    return ownersIn(index, sessions);
  }

  /**
   * The pending wake_me check-ins of a machine's sessions (w1196): its daemon keeps what they left running until then. A
   * check-in a block holds on an open request (heldCheckIns, w829) counts too (w3120): it still says when the worker's own
   * job ends, and without it a stopped worker that is not its blocked request's newest counted as one no request waits
   * for, so the sweep ended 738652d6's 24 h soak 2 min after w2895's block cancelled its check-in. The held ones come from
   * the caller's read of the ledger (`index.held`: those of the requests that still wait, in ledger order).
   */
  private wakesOf(m: Machine, index: ResumableIndex): Record<string, string> {
    const out: Record<string, string> = {};
    const mine = new Set(m.sessionIds);
    const later = (sid: string, at: string) => {
      const t = Date.parse(at);
      const had = Date.parse(out[sid] ?? '');
      if (Number.isFinite(t) && !(t <= had)) out[sid] = at;
    };
    for (const sid of m.sessionIds) {
      const at = this.store.sessions.get(sid)?.wakeAt;
      if (at) out[sid] = at;
    }
    for (const h of index.held) if (mine.has(h.session) && this.store.sessions.has(h.session)) later(h.session, h.at);
    return out;
  }

  /**
   * Tell every connected daemon whose resumable set changed (a request closed, a worker linked; each heartbeat). w8938: the
   * ledger is read once for all of them (resumableIndex), not four times for each: nothing in this loop changes a request, a
   * session or a machine's record, so every computer gets what its own read would have said.
   */
  private pushResumable() {
    let index: ResumableIndex | undefined;
    for (const [id, link] of this.links) {
      const m = this.store.machines.get(id);
      if (!m) continue;
      index ??= resumableIndex(this.store.work.values());
      const { ids, wakes, owners, mayReturn, saidDone, ffuQueued, lightLimit, key } = this.resumableNow(m, index);
      if (this.sentResumable.get(id) === key) continue;
      this.sentResumable.set(id, key);
      link.ws.send(JSON.stringify({ type: 'resumable', sessionIds: ids, wakes, owners, mayReturn, ...(saidDone.length ? { saidDone } : {}), ...(ffuQueued.length ? { ffuQueued } : {}), ...(lightLimit === undefined ? {} : { lightLimit }) } satisfies ToDaemon));
    }
  }

  private ownersSoon = false;

  /**
   * w11473: the same once the change under way is written, not at the next heartbeat (up to 20 s): a slot set aside for a resumed
   * worker is nobody else's from when its computer knows of it. Several in one turn of the loop are one message.
   */
  tellOwnersSoon() {
    if (this.ownersSoon) return;
    this.ownersSoon = true;
    setImmediate(() => {
      this.ownersSoon = false;
      this.pushResumable();
    });
  }

  /** Wire a connected daemon (exported for tests: any WebSocket works). */
  attach(id: string, ws: WebSocket, hash?: string) {
    // w7002: a write sent on a link this one replaces may be lost with it (its close skips detach); the hello sends it again.
    this.mcWrites.delete(id);
    const old = this.links.get(id);
    if (old) old.ws.close(4000, 'replaced by a newer connection');
    const link: { ws: WebSocket; lastPong: number; since: number; hash?: string; side?: SideBeat; sideKept?: boolean } = { ws, lastPong: Date.now(), since: Date.now(), ...(hash ? { hash } : {}) };
    this.links.set(id, link);
    this.lastDial.set(id, link.since);
    ws.on('pong', () => {
      link.lastPong = Date.now();
      if (link.sideKept) console.log(`machine ${id}: its link answers again; the side beat kept it through the hold (w8416)`);
      link.sideKept = false;
      if (this.links.get(id) === link && this.voiceDown.get(id)?.kind === 'silent') this.voiceDown.delete(id);
    });
    ws.on('message', (data) => {
      link.lastPong = Date.now();
      if (this.links.get(id) === link && this.voiceDown.get(id)?.kind === 'silent') this.voiceDown.delete(id);
      try {
        this.onMessage(id, JSON.parse(String(data)) as FromDaemon);
      } catch (e) {
        console.warn(`machine ${id}: bad message:`, (e as Error).message);
      }
    });
    ws.on('close', () => {
      if (this.links.get(id) === link) this.detach(id);
    });
    ws.on('error', (e) => console.warn(`machine ${id}: socket error:`, e.message));
    // w11689: what it reported on an earlier link may miss a night begun since; the ones it named still hold. Set here, not in
    // detach: a daemon that redials before its old link is seen dead replaces it, and detach never runs.
    const nights = this.longRuns.get(id);
    if (nights) nights.unknown = `${id} has not reported its running nights since it reconnected`;
    const m = this.require(id);
    Object.assign(m, { online: true, lastSeen: new Date().toISOString() });
    this.store.putMachine(m);
    const ids = m.sessionIds.filter((sid) => this.store.sessions.has(sid));
    // A machine lists every session it ever ran, and after a start no last seq is remembered (w2026: 738ed3ad2's first minute spent
    // 12.8 s in this lookup, so the daemons' 8 s handshakes timed out and each machine reconnected up to 8 times before it stayed).
    // So those not remembered are read off the main thread, ATTACH_SLICE at a time (a compressed transcript without its tail file is
    // unzipped there, one at a time), and the welcome waits for them; the loop answers /api/health and the other daemons meanwhile.
    const known = () => ids.map((sid) => ({ id: sid, lastSeq: this.store.lastSeqKnown(sid) }));
    const all = known();
    if (all.every((s): s is { id: string; lastSeq: number } => s.lastSeq !== undefined)) return this.welcome(id, ws, m, all);
    void (async () => {
      const read = new Map<string, number>();
      const left = all.filter((s) => s.lastSeq === undefined).map((s) => s.id);
      const next = async () => {
        for (let sid = left.shift(); sid && this.links.get(id) === link; sid = left.shift()) read.set(sid, await this.store.lastSeqAsync(sid));
      };
      await Promise.all(Array.from({ length: ATTACH_SLICE }, next));
      // Those that got events meanwhile, as they are now.
      if (this.links.get(id) === link) this.welcome(id, ws, m, known().map((s) => ({ id: s.id, lastSeq: s.lastSeq ?? read.get(s.id) ?? 0 })));
    })().catch((e) => console.warn(`machine ${id}: the welcome failed:`, (e as Error).message));
  }

  /** The rest of attach: the welcome with each session's last seq, then the daemon's configs. */
  private welcome(id: string, ws: WebSocket, m: Machine, sessions: { id: string; lastSeq: number }[]) {
    ws.send(JSON.stringify(this.welcomeOf(m, sessions) satisfies ToDaemon));
    const watch = this.outsideWatchFor?.(id);
    if (watch !== undefined) ws.send(JSON.stringify({ type: 'outside_watch', config: watch } satisfies ToDaemon));
    const cleanup = this.cleanupFor?.(id);
    if (cleanup) ws.send(JSON.stringify({ type: 'cleanup_config', config: cleanup } satisfies ToDaemon));
    ws.send(JSON.stringify({ type: 'ffu_slot_count', count: ffuSlotCountOf(m) } satisfies ToDaemon)); // w10899: one set while it was offline
    ws.send(JSON.stringify({ type: 'ci_memory', marks: ciMemoryOf(m) } satisfies ToDaemon)); // w10898: likewise
    const activity = this.activityFor?.(id);
    if (activity) ws.send(JSON.stringify({ type: 'activity_config', config: activity } satisfies ToDaemon));
    // w7722, warn only: the portal's key and addresses for the daemon's ssh key audit (it reads and reports, nothing more)
    void this.portalSshFor?.(id)
      .then((c) => {
        if (c && this.links.get(id)?.ws === ws) ws.send(JSON.stringify(c satisfies ToDaemon));
      })
      .catch((e: Error) => console.warn(`machine ${id}: portal ssh audit config: ${e.message}`));
    this.syncAgentsHold(id, true); // w11545: before any project's daemon may start an agent there
    // w5916: its hold, at every connect (null too: a hold lifted while the link was down lifts now)
    if (this.runnerHoldFor && !this.runnersElsewhere(id)) {
      const why = this.runnerHoldFor(id) ?? null;
      this.runnerHoldSent.set(id, { why, at: Date.now() });
      ws.send(JSON.stringify({ type: 'runner_hold', why } satisfies ToDaemon));
    }
    const ctx = m.local ? undefined : this.cleanupContext?.();
    if (ctx) ws.send(JSON.stringify({ type: 'cleanup_context', context: ctx } satisfies ToDaemon));
    const prio = this.benchPrioritiesFor?.(id);
    if (prio) ws.send(JSON.stringify(this.benchPrioritiesMsg(id, prio) satisfies ToDaemon));
    ws.send(JSON.stringify({ type: 'usage_config', config: { everyMinutes: this.cfg.usagePollMinutes ?? DEFAULT_USAGE_POLL_MINUTES } } satisfies ToDaemon));
    console.log(`machine ${id} connected`);
  }

  private detach(id: string) {
    const heardAt = this.links.get(id)?.lastPong ?? Date.now();
    this.links.delete(id);
    this.ignored.delete(id);
    // w7002: a write sent on this link may be lost with it; the next hello sends it again.
    this.mcWrites.delete(id);
    clearTimeout(this.mcRetry.get(id));
    this.mcRetry.delete(id);
    this.census.forget(id);
    this.daemonOnly.delete(id);
    this.liveCountsChanged();
    this.hellos.delete(id);
    this.wakeHelloWaits(id);
    this.projectLeavings.delete(id);
    this.voices.delete(id);
    this.voiceDown.delete(id);
    for (const [cid, c] of this.transcribeCalls) {
      if (c.machine !== id) continue;
      clearTimeout(c.timer);
      this.transcribeCalls.delete(cid);
      c.reject(new Error(`${id} went offline`));
    }
    for (const [cid, c] of this.steamStartCalls) {
      if (c.machine !== id) continue;
      clearTimeout(c.timer);
      this.steamStartCalls.delete(cid);
      c.reject(new Error(`${id} went offline before it answered the Steam start; whether Steam started is unknown (list_machines shows its Steam)`));
    }
    for (const [cid, c] of this.runnerAdoptCalls) {
      if (c.machine !== id) continue;
      clearTimeout(c.timer);
      this.runnerAdoptCalls.delete(cid);
      c.reject(new Error(`${id} went offline before it answered the runner adoption; ask again once it is back: a runner adopted already is answered "already"`));
    }
    for (const [cid, c] of this.claudeSmokeCalls) {
      if (c.machine !== id) continue;
      clearTimeout(c.timer);
      this.claudeSmokeCalls.delete(cid);
      c.reject(new Error(`${id} went offline before it answered the Claude smoke check`));
    }
    this.ffuReports.delete(id);
    // w11318: on reconnect its first slot report may show free slots after unknown-counted-as-held; mark false so noteFfuTakes wakes queued FFU work.
    if (this.ffuTakes.has(id)) this.ffuTakes.set(id, false);
    this.pageCaps.delete(id);
    if (this.stats.delete(id)) emit({ type: 'machine_stats', id, stats: null });
    if (this.occupancyFromBeats) this.occupancy.clear(id);
    const m = this.store.machines.get(id);
    if (m) {
      Object.assign(m, { online: false, lastSeen: new Date().toISOString() });
      this.store.putMachine(m);
    }
    // Workers mid-turn now: resumed when the daemon is back without them (resumeCutOff). Standing runs have their own schedule.
    const expected = this.dropWhy.get(id);
    const why = expected ?? 'lost its connection to the portal';
    this.dropWhy.delete(id);
    this.failCallsOf(id, why || 'was stopped on purpose');
    const midTurn = [...this.sessions.sessions.values()]
      .filter((s) => s.info.machineId === id && s instanceof RemoteSession && cutOffMidTurn(s.info, s.seenLive, Date.now()))
      .map((s) => s.info.id);
    // w2433: a worker cut off mid-turn marks the requests it holds Blocked on this machine; the gate's clearing (the blocker
    // watch, once the machine is online) resumes it, so it is not resumed here as well. w3650: not for a drop the portal made
    // itself (an update over its link after every deploy, a forced redeploy): the daemon is back in seconds and its agents
    // run on (w605), so the gate only flashed the machine's requests Blocked and "went offline" in the ledger every deploy;
    // a worker such a drop did stop is resumed by the cutOff path below instead.
    // w3740: and a worker whose game player or timed leg ran there in the last half hour holds its requests off players there,
    // once its next hello's boot time shows the computer went down (w11611)
    const players = expected === undefined ? recentPlayers(this.playerSeen.get(id), midTurn, Date.now()) : {};
    this.playerSeen.delete(id);
    const gated = expected === undefined && midTurn.length ? new Set(this.workersCutOff?.(id, midTurn, players, { heardAt, bootedAt: this.bootedAt.get(id) }) ?? []) : new Set<string>();
    const resume = midTurn.filter((sid) => !gated.has(sid));
    if (why === false) this.cutOff.delete(id);
    else if (resume.length) {
      const had = this.cutOff.get(id);
      this.cutOff.set(id, { at: had?.at ?? Date.now(), why: had?.why ?? why, sessions: [...new Set([...(had?.sessions ?? []), ...resume])] });
    }
    if (why !== false) this.droppedAt.set(id, Date.now());
    // w11250: a restarted daemon answers no call of before; one whose link only blinked still may, so the call waits on.
    for (const c of this.sandboxCalls.values()) if (c.machineId === id) c.cut = true;
    // Its processes may well still be running, but nothing reaches them: show them stopped until it is back.
    for (const s of this.sessions.sessions.values()) {
      if (s.info.machineId !== id || !(s instanceof RemoteSession)) continue;
      const was = s.liveFlag;
      s.liveFlag = false;
      s.seenLive = false;
      // Its process ended because its daemon went away (an update, a restart, a crash), not on purpose (w613): its sandbox
      // stays its, so new work does not take it, until it is messaged, stopped on purpose, or HOLD_PLACE_MS passes.
      let touched = false;
      if (was && why !== false && !s.info.stoppedOnPurpose && s.info.machineSandbox) {
        s.info.heldSince = new Date().toISOString();
        touched = true;
      }
      noteCutOff(s.info);
      if (s.info.status !== 'stopped' && s.info.status !== 'error') {
        Object.assign(s.info, { status: 'stopped', statusDetail: offlineDetail(id), pendingPermissions: [] });
        touched = true;
      }
      // Noted above if it was mid-turn; the mark must not outlive this drop, or every later drop resumes it again.
      if (s.info.turnOpenSince) {
        delete s.info.turnOpenSince;
        touched = true;
      }
      if (touched) this.store.putSession(s.info);
      if (was) this.sessions.events.emit('ended', s);
    }
    this.unanswered.linkDropped(id);
    console.log(`machine ${id} disconnected`);
  }

  /** When the heartbeat last ran: a late beat (the event loop was blocked) judges no link (w1377). */
  private lastBeat = Date.now();

  private heartbeat(now = Date.now()) {
    this.dropRevoked();
    // A late beat runs before the pongs that queued meanwhile are read, so every link would look dead at once: on 2026-10-15
    // that dropped all five machines in one second (09:56:09Z), their reconnects kept the portal busy, and it went on for an
    // hour (w1377). It pings, and the next beat judges them.
    const late = beatWasLate(now, this.lastBeat, PING_MS);
    if (late) console.warn(`machines: the heartbeat ran ${Math.round((now - this.lastBeat - PING_MS) / 1000)} s late (the event loop was blocked); no link is dropped on this beat`);
    this.lastBeat = now;
    for (const [id, link] of this.links) {
      if (!late && now - link.lastPong > DEAD_MS && keptBySideBeat(link.side, now)) {
        // w8416: its main loop is held (one long file call), but its side beat answers: keep the link, say so once per hold.
        if (!link.sideKept) console.warn(`machine ${id}: no answer on its link for ${Math.round((now - link.lastPong) / 1000)} s, but its side beat says its main loop is held ${Math.round(link.side!.mainAgeMs / 1000)} s: the link is kept (w8416)`);
        link.sideKept = true;
        link.ws.ping();
      } else if (!late && now - link.lastPong > DEAD_MS) {
        console.warn(`machine ${id}: no answer for ${Math.round((now - link.lastPong) / 1000)} s${link.side && now - link.side.at < 120_000 ? ` (its last side beat ${Math.round((now - link.side.at) / 1000)} s ago said its main loop was held ${Math.round(link.side.mainAgeMs / 1000)} s)` : ''}, dropping the connection`);
        link.ws.terminate();
        this.detach(id);
      } else link.ws.ping();
    }
    this.unreportedPass(now);
    this.pushResumable();
  }

  /**
   * w11545: this machine's game sandboxes are another project's now. A stopped worker of this portal that was to work in one
   * (its start was refused while they changed hands) is placed on another computer when its message goes: left as it is, each
   * delivery fails on a sandbox that is not listed, and the message is dropped after a day. One whose branch may not be
   * whole on GitHub is left alone: a new sandbox would start that branch without its commits.
   */
  private sandboxesGone(m: Machine, list: DaemonSandbox[], project: string) {
    const gone = new Map((m.sandboxes ?? []).filter((s) => !isLightId(s.id) && !list.some((x) => x.id === s.id)).map((s) => [s.id, s]));
    if (!gone.size) return;
    for (const s of this.store.sessions.values()) {
      const sb = s.machineId === m.id && s.machineSandbox ? gone.get(s.machineSandbox) : undefined;
      if (!sb || s.kind !== 'worker' || s.placeReleased || this.sessions.sessions.get(s.id)?.live) continue;
      const branch = workerBranch(s, sb);
      if (!branch || !(neverRan(s) || wholeOnGitHub(sb, branch))) {
        console.warn(`machine ${m.id}: worker ${s.id} was in ${sb.id}, which is project ${project}'s now; its branch ${branch ?? '(none)'} may not be whole on GitHub, so it is not placed elsewhere by itself (w11545)`);
        continue;
      }
      s.placeReleased = { at: new Date().toISOString(), sandbox: sb.id, branch, why: `the game sandboxes of ${m.id} are project ${project}'s now` };
      this.store.putSession(s);
    }
  }

  /**
   * w11587: worker `s` leaves the folder its daemon refused it (PEER_FOLDER_REFUSAL): it is placed in another one when its
   * message goes (server/placeAgain.ts). False: a game sandbox whose branch may not be whole on GitHub, or a session that is
   * no worker: another sandbox would start that branch without its commits, so it is asked for again.
   */
  private leaveRefused(m: Machine, s: SessionInfo, why: string): boolean {
    if (s.placeReleased) return true;
    const sb = m.sandboxes?.find((x) => x.id === s.machineSandbox);
    const light = isLightId(s.machineSandbox);
    const branch = light ? '' : sb && workerBranch(s, sb);
    if (s.kind !== 'worker' || branch === undefined || (!light && !(branch && (neverRan(s) || wholeOnGitHub(sb!, branch))))) return false;
    s.placeReleased = { at: new Date().toISOString(), sandbox: s.machineSandbox!, branch, why, ...(sb ? { path: sb.path } : {}), refused: true };
    this.store.putSession(s);
    return true;
  }

  private handle(sessionId: string) {
    const s = this.sessions.sessions.get(sessionId);
    return s instanceof RemoteSession ? s : undefined;
  }

  /** w11647: per computer, the sessions whose transcripts got lines since its last answered `mark`. */
  private readonly unsaved = new Map<string, Set<string>>();
  private textUnsaved(id: string, sessionId: string) {
    let s = this.unsaved.get(id);
    if (!s) this.unsaved.set(id, (s = new Set()));
    s.add(sessionId);
  }

  /**
   * w11647: tells a daemon its transcript lines so far are on this disk, which lets that computer remove its own copy, but for the
   * sessions named in `not`: the disk refuses one of their lines, or this portal has no such session on that computer.
   */
  private answerMark(id: string, n: number): Promise<void> {
    const ws = this.links.get(id)?.ws; // the link it came on: another link's lines are counted by themselves
    // one after the other: a second mark must not be answered while the first still waits for its lines
    const next = (this.marking.get(id) ?? Promise.resolve()).then(() => this.answerMarkNow(id, n, ws)).catch((e: Error) => console.warn(`machine ${id}: its mark was not answered: ${e.message}`));
    this.marking.set(id, next);
    return next;
  }
  private readonly marking = new Map<string, Promise<void>>();

  /** Sessions a computer sent text of that this portal does not have there, until its link closes. */
  private readonly ignored = new Map<string, Set<string>>();
  private textIgnored(id: string, sessionId: string) {
    let s = this.ignored.get(id);
    if (!s) this.ignored.set(id, (s = new Set()));
    if (!s.has(sessionId)) console.warn(`machine ${id}: text of ${sessionId} was not stored: no such session there; the computer keeps its files (w11647)`);
    s.add(sessionId);
  }

  private async answerMarkNow(id: string, n: number, ws: WebSocket | undefined) {
    if (!ws || this.links.get(id)?.ws !== ws) return;
    const asked = [...(this.unsaved.get(id) ?? [])];
    this.unsaved.delete(id);
    const saved = await Promise.all(asked.map((s) => this.store.transcriptSaved(s)));
    const left = asked.filter((_, i) => !saved[i]);
    for (const s of left) this.textUnsaved(id, s);
    const not = [...new Set([...left, ...(this.ignored.get(id) ?? [])])];
    if (this.links.get(id)?.ws === ws) ws.send(JSON.stringify({ type: 'marked', n, ...(not.length ? { not } : {}) } satisfies ToDaemon));
  }

  private onMessage(id: string, msg: FromDaemon) {
    const m = this.store.machines.get(id);
    if (!m) return;
    switch (msg.type) {
      case 'hello': {
        this.hellos.set(id, { protocol: msg.protocol, ...(msg.oldestPortal !== undefined ? { oldestPortal: msg.oldestPortal } : {}), daemon: msg.info?.daemon, catalog: msg.catalog, ...(msg.guard ? { guard: true } : {}), ...(msg.ownGithub ? { ownGithub: true } : {}), ...(msg.liveOnly ? { liveOnly: true } : {}), ...(msg.standingAgy ? { standingAgy: true } : {}), ...(msg.agentHosts ? { agentHosts: true } : {}), ...(msg.saveWork ? { saveWork: true } : {}), ...(msg.moveRescue ? { moveRescue: true } : {}), ...(msg.moveRescueSave ? { moveRescueSave: true } : {}), ...(msg.liveView ? { liveView: true } : {}), ...(msg.liveIdleClose ? { liveIdleClose: true } : {}), ...(msg.liveRestage ? { liveRestage: true } : {}), ...(msg.liveKeep ? { liveKeep: true } : {}), ...(msg.compact ? { compact: true } : {}), ...(msg.timedRuns ? { timedRuns: true } : {}), ...(msg.labFixtures ? { labFixtures: true } : {}), ...(msg.steamUpload ? { steamUpload: true } : {}), ...(msg.steamInstall ? { steamInstall: true } : {}), ...(msg.steamStart ? { steamStart: true } : {}), ...(msg.runnerAdopt ? { runnerAdopt: true } : {}), ...(msg.claudeSmoke ? { claudeSmoke: true } : {}), ...(msg.ghApp ? { ghApp: true } : {}), ...(typeof msg.selfUpdate === 'number' ? { selfUpdate: msg.selfUpdate } : {}), ...(msg.portalPin && typeof msg.portalPin === 'object' ? { portalPin: msg.portalPin } : {}), ...(msg.readFenceSwitch ? { readFenceSwitch: true } : {}), ...(msg.lightFolders ? { lightFolders: true } : {}), ...(msg.renameSandbox ? { renameSandbox: true } : {}), ...(msg.lightRetire ? { lightRetire: true } : {}), ...(msg.childDaemons ? { childDaemons: true } : {}), ...(msg.childManaged ? { childManaged: true } : {}), ...(msg.fullProfileChild ? { fullProfileChild: true } : {}), ...(msg.fullProfileShared ? { fullProfileShared: true } : {}), ...(msg.multiFullProfile ? { multiFullProfile: true } : {}), ...(msg.projectForce ? { projectForce: true } : {}), ...(msg.cellSecrets ? { cellSecrets: true } : {}) });
        this.wakeHelloWaits(id); // they go on once this hello is handled whole: a promise's continuation runs after it
        // GitHub App tokens (w1519): a daemon that keeps them gets the current set at once.
        if (msg.ghApp) this.pushGhAppTokens(id);
        // And one that runs its own git and gh on the vault its token (w11633).
        this.pushOwnGithub(id, true);
        // w8913 S3: the projects it is assigned to, to a daemon that runs children (its hello says so), at each link: one
        // unassigned while the link was down stops.
        if (msg.childDaemons && this.projectsFor) this.links.get(id)?.ws.send(JSON.stringify({ type: 'project_sync', projects: this.projectsFor(id), gone: this.projectsGone?.(id) ?? [] } satisfies ToDaemon));
        if (msg.childDaemons) this.onChildDaemonsHello?.(id);
        if (msg.fullProfileChild && this.onFullProfileHello) this.onFullProfileHello(id);
        // w8913 S5a: the hub's secret of each remote cell this machine runs, at each link (its daemon writes it only when changed).
        if (msg.cellSecrets && this.cellSecretsFor) {
          try {
            for (const c of this.cellSecretsFor(id)) this.links.get(id)?.ws.send(JSON.stringify({ type: 'cell_secret', project: c.project, secret: c.secret } satisfies ToDaemon));
          } catch (e) {
            console.warn(`w8913: could not send ${id} its remote cells' secrets: ${(e as Error).message}`);
          }
        }
        // w1946: a play-only machine's timed runs: what it holds now, so the portal sends again what a restart lost.
        if (msg.timedRuns) setImmediate(() => this.timedHello?.(id, Array.isArray(msg.timedActive) ? msg.timedActive.map(String) : [], typeof msg.bootedAt === 'string' ? msg.bootedAt : undefined));
        // w3939: a computer that holds the nightly lab's fixtures: the portal copies the ones it lacks (server/labFixtures.ts).
        if (msg.labFixtures) setImmediate(() => this.onLabHolder?.(id));
        if (!msg.guard) delete m.guard;
        if (msg.voice && typeof msg.voice === 'object') this.voices.set(id, msg.voice);
        else this.voices.delete(id);
        this.voiceDown.delete(id);
        // Its daemon runs and reached us: an install or connection error from before is over (a deploy in progress
        // settles the status itself). A 'deploying' left by a portal restart mid-deploy is over too.
        if (m.status === 'error' || (m.status === 'deploying' && !this.deploying.has(id))) Object.assign(m, { status: 'ready', statusDetail: undefined });
        // Outdated (a protocol out of range) blocks; another commit only offers an update (w605).
        const why = protocolProblem(this.hellos.get(id)!);
        const behind = why ? undefined : daemonBehind(this.hellos.get(id)!, this.portalHead);
        if (why) Object.assign(m, { statusDetail: `daemon outdated: ${why}` });
        else if (behind) Object.assign(m, { statusDetail: `update available: ${behind}` });
        else if (/^(daemon (speaks|outdated)|update available)/.test(m.statusDetail ?? '')) m.statusDetail = undefined;
        // Only a platform this portal knows: a newer daemon's unknown one keeps the record's.
        const platform = msg.info?.platform && ['darwin', 'win32', 'linux'].includes(msg.info.platform) ? msg.info.platform : m.platform;
        // w6603: its baseline kept only as short strings.
        const baseline = sanitizeBaseline((msg.info as { baseline?: unknown } | undefined)?.baseline);
        // w6949: its machine config report, kept within bounds.
        const machineConfig = sanitizeMachineConfigReport((msg.info as { machineConfig?: unknown } | undefined)?.machineConfig);
        // w9686: visible Windows Terminal window count on Windows daemons, logged so portal_logs shows it directly.
        const rawTw = (msg.info as { terminalWindows?: unknown } | undefined)?.terminalWindows;
        const terminalWindows = typeof rawTw === 'number' && Number.isInteger(rawTw) && rawTw >= 0 && rawTw <= 10_000 ? rawTw : undefined;
        if (terminalWindows !== undefined) console.log(`[machines] ${id} hello: ${terminalWindows} visible Windows Terminal window(s) (w9686)`);
        Object.assign(m, { info: msg.info ? { ...msg.info, baseline, machineConfig, ...(terminalWindows !== undefined ? { terminalWindows } : {}) } : msg.info, home: msg.home || m.home, platform, daemonStopped: undefined, relocatedTo: undefined, awaitingInstall: undefined });
        // A worker root install (w513): its folders; a pool folder that changed goes back to it at once.
        const relaid = msg.layout ? adoptLayout(m, msg.layout) : leaveRoot(m);
        // w7002: an enforcing file the daemon already trusts (a reconnect) is taken now, after the install's own values.
        const repool = this.syncMachineConfig(m) || relaid;
        this.store.putMachine(m);
        if (repool) this.links.get(id)?.ws.send(JSON.stringify(this.welcomeOf(m) satisfies ToDaemon));
        // Its owner's pause (w1532): a daemon before it sends none, and its machine is never paused.
        if (msg.pause) this.takePause(id, msg.pause);
        else if (m.pause) this.update(id, { pause: undefined });
        // Its live views (w1509): the portal's views of this machine started again where its daemon lost them, and the
        // daemon's views a restarted portal lost taken back.
        if (msg.liveView) this.onLiveHello?.(id, Array.isArray(msg.liveViews) ? msg.liveViews : undefined);
        const live = new Set(msg.live);
        this.helloLive.set(id, { at: Date.now(), live });
        const dropped = this.droppedAt.get(id);
        this.droppedAt.delete(id);
        for (const sid of m.sessionIds) {
          const s = this.handle(sid);
          if (!s) continue;
          s.liveFlag = live.has(sid);
          if (s.liveFlag) s.seenLive = true;
          // Taken back alive (w605's agent hosts): the hold on its sandbox (w613) is over.
          if (s.liveFlag && s.info.heldSince) {
            delete s.info.heldSince;
            this.store.putSession(s.info);
          } else if (!s.liveFlag && s.info.heldSince && dropped !== undefined) {
            // w2433: the hold counts from its machine's return, not from its drop: a machine back after an hour offline would
            // otherwise have its sandboxes released at the next place-again pass, before their workers resume in them.
            s.info.heldSince = new Date().toISOString();
            this.store.putSession(s.info);
          }
          // w11797: its start was withdrawn, maybe while this computer was away: said again, before anything else goes to it.
          if (!s.liveFlag && s.info.stoppedOnPurpose && s.info.startWithdrawn && Date.now() - Date.parse(s.info.startWithdrawn) < WITHDRAWN_MS) {
            this.post(id, { type: 'stop', sessionId: sid, pending: true }, false);
            console.log(`machine ${id}: ${sid}'s start was withdrawn at ${s.info.startWithdrawn}: its daemon is told again (w11797)`);
          }
        }
        // w11611: before anything resumes a worker, and also when this portal restarted since the drop (no droppedAt then).
        const bootedAt = typeof msg.bootedAt === 'string' ? msg.bootedAt : undefined;
        if (bootedAt) this.bootedAt.set(id, bootedAt);
        else this.bootedAt.delete(id);
        if (this.crashEvidence?.(id, bootedAt, live)) this.pushBenchPrioritiesTo(id);
        // w2474: a worker the drop cut off mid-turn whose process ran on is not Blocked on this machine any more.
        if (dropped !== undefined) {
          const lived = m.sessionIds.filter((sid) => live.has(sid));
          if (lived.length) this.workersLived?.(id, lived);
          // w5942 (warn only): on 2026-11-25 beast came back at 06:20:26Z still running d732483b and 847ebd50, whose w5869
          // and w5891 had moved to biscuit at 06:09:46Z (w2544): two live workers on each request.
          // w5950: "on" stops such a worker, when a started new worker holds each of its requests (movedAwayEnforce.ts).
          this.movedAwayCheck(id, lived, 'live', 'still runs');
        }
        if (why || behind) this.checkOutdated();
        this.unanswered.helloAgain(id);
        this.onHello?.(id);
        // After the daemon's own session reports (sent right after its hello), so a resume starts from its state.
        // Only for this connection: if it drops first, the next hello tries again.
        const link = this.links.get(id);
        setTimeout(() => {
          if (this.links.get(id) !== link) return;
          this.resumeCutOff(id, live);
          // w1135: messages queued while it was offline are placed and delivered now, not at the next half-minute pass.
          this.sessions.drainSliced();
          // w1944: its sandboxes are room again (after a portal restart every daemon says hello): queued work hears of it.
          this.onOnline?.(id);
        }, RESUME_DELAY_MS.value).unref();
        return;
      }
      case 'session': {
        const s = this.handle(msg.info.id);
        if (!s || s.info.machineId !== id) return;
        // Its daemon has its turn now (w3597): counted by its own mark from here.
        // w61: not while its daemon still fetches the message's attachments (fetchingDetail): its turn has not started, and
        // a refusal at the agent cap after the fetch still goes back in the queue.
        if (isMidTurn(msg.info) && !(msg.info.status === 'starting' && isFetchingDetail(msg.info.statusDetail))) {
          if (this.starting.has(msg.info.id)) this.capStarted?.(id);
          this.starting.delete(msg.info.id);
        }
        // The portal owns identity, naming and where it works (a worker placed again in another sandbox, w640: the
        // daemon's copy keeps the sandbox it first ran in); the daemon owns run state.
        // The account its process started on (ranAs, ranFor) is the portal's too: the daemon keeps the copy of the session's
        // first start, which would put a restart on another person's tokens back on the first account (w1076).
        // Its check-in and queued message are the portal's waker's (Agents.syncWaiting): the daemon's copy is the one sent with its
        // first send, so a check-in long past came back on every report and held an idle Live view's editor open (w2255).
        // Its timed_place verdict is the portal's too (w3663): the daemon's copy is the one sent with the turn's message, so
        // a "here" answered mid-turn went back to the older "elsewhere" on the next report, and BEAST parked worker 66b1c43c's
        // exclusive tickets "placed elsewhere (timed_run on lothdesktop)" from 12:46Z to 15:26Z on 2026-11-07, re-asked 8 times.
        const wasLive = s.liveFlag;
        // w5515: an allowlist, not a strip list (DAEMON_RUN_FIELDS): what the agent's process produces, nothing about who
        // it is, who it works for or what it may do. The fields above were each dropped for a reason of their own (the portal
        // owns identity, naming and placement; ranAs/ranFor w1076; the check-in w2255; timedVerdict w3663); none is listed.
        const run = daemonRunState(msg.info);
        // w11694: a daemon from before keptModel reports the id its process runs on, which the next start would pass again.
        if (run.model) run.model = keptModel(s.info.model, run.model);
        // The portal sees the daemon's events as they come (Store.noteActivity): never step activity back.
        if (run.lastActivityAt && s.info.lastActivityAt && run.lastActivityAt < s.info.lastActivityAt) run.lastActivityAt = s.info.lastActivityAt;
        // The account its process started on: "the login of the computer it runs on" is this Mac's login, not this host's
        // (on the portal's own host it is this host's login, which the usage tracker already polls). Taken only when it is the
        // one already recorded or one the portal handed it (w5515): a machine cannot put its spend on another account.
        const reported = typeof msg.info?.account === 'string' ? (msg.info.account === HOST_LOGIN && !m.local ? machineLogin(id) : msg.info.account) : undefined;
        if (reported !== undefined && reported !== s.info.account && this.handedAccounts.get(s.info.id)?.has(reported)) s.info.account = reported;
        // w11194: a turn that began by itself (a background job's notice) after its DONE: that DONE says nothing of it.
        if (s.info.saidDone && run.turnOpenSince && run.turnOpenSince > s.info.saidDone.at) delete s.info.saidDone;
        const wasMid = isMidTurn(s.info);
        const openTurn = s.info.turnOpenSince;
        // By the results before this message: it may bring that turn's own result, and then the turn was not cut off.
        const cutAt = openTurn && cutOffAt(s.info, openTurn);
        Object.assign(s.info, run);
        // It ended before its host came up (w691): the same dead host as a start that threw.
        if (run.status === 'stopped' && hostStartFailed(run.statusDetail)) s.info.hostFailure ??= { at: new Date().toISOString(), error: run.statusDetail! };
        // JSON drops a field the daemon cleared: take the absence as cleared, or a finished turn stays marked mid-turn.
        for (const k of CLEARABLE) if (!(k in run)) delete s.info[k];
        // It ended with its turn open, and its daemon took the mark away in the same message (w11647).
        if (cutAt && !s.info.turnOpenSince && s.info.kind === 'worker' && !s.info.stoppedOnPurpose && (run.status === 'stopped' || run.status === 'error')) s.info.cutOffSince = cutAt;
        // w9304: a conversation its process found lost is never asked for again (JSON dropped the sdkSessionId it cleared).
        if (run.conversationLost && s.info.sdkSessionId === run.conversationLost.id) delete s.info.sdkSessionId;
        s.liveFlag = msg.live;
        if (msg.live) s.seenLive = true;
        if (msg.live) delete s.info.heldSince;
        this.store.putSession(s.info);
        if (!wasMid && isMidTurn(s.info) && s.info.stoppedOnPurpose && s.info.kind === 'worker') this.strayBegan?.(s.info.id);
        // w10691: whether or not it was live to the portal: a new host that dies as it starts never reported live.
        if (!msg.live && !this.diedBeforeTaking(id, s) && wasLive) this.hostDied(id, s);
        return;
      }
      case 'event':
        if (this.handle(msg.sessionId)?.info.machineId === id) {
          this.hostStarted(this.handle(msg.sessionId)!);
          this.store.appendRemote(msg.sessionId, msg.event);
          this.textUnsaved(id, msg.sessionId);
          if (msg.event.kind === 'user' && msg.event.uuid) this.messageShown(this.handle(msg.sessionId)!, msg.event.uuid);
        } else this.textIgnored(id, msg.sessionId);
        return;
      case 'amend':
        if (this.handle(msg.sessionId)?.info.machineId === id) {
          this.store.amendRemote(msg.sessionId, msg.seq, msg.patch);
          this.textUnsaved(id, msg.sessionId);
        } else this.textIgnored(id, msg.sessionId);
        return;
      case 'mark':
        void this.answerMark(id, msg.n);
        return;
      case 'delta':
        if (this.handle(msg.sessionId)?.info.machineId === id) {
          this.hostStarted(this.handle(msg.sessionId)!);
          emit({ type: 'delta', sessionId: msg.sessionId, text: msg.text });
          this.store.noteActivity(msg.sessionId);
        }
        return;
      case 'signal': {
        const s = this.handle(msg.sessionId);
        // w7104: the next daemon read again a signal the one before had sent but not yet marked sent (killed in between):
        // taken once. A new host start has a new key, and its signals are all taken.
        if (s && s.info.machineId === id && msg.pos && typeof msg.pos.host === 'string' && Number.isFinite(msg.pos.at)) {
          const last = this.signalPos.get(s.info.id);
          if (last && last.host === msg.pos.host && msg.pos.at <= last.at) {
            console.log(`machine ${id}: ${s.info.id}'s ${msg.name} signal came again (its daemon was killed before it saved that it sent it): dropped (w7104)`);
            return;
          }
          this.signalPos.set(s.info.id, msg.pos);
        }
        // meta (w1469): a compaction's turn end says so, as an AgentSession's here does; an older daemon sends none.
        if (s && s.info.machineId === id && (msg.name === 'turnEnd' || msg.name === 'ended')) {
          this.starting.delete(s.info.id);
          this.daemonOnly.get(id)?.agents.delete(s.info.id);
        }
        // A turn ran for what it was handed, whether or not its engine names the message in its transcript (w10691).
        if (s && s.info.machineId === id && msg.name === 'turnEnd') this.unreported.dropAll(s.info.id);
        if (s && s.info.machineId === id && msg.name === 'turnEnd') this.liveOnlySent.delete(s.info.id); // w11735: its process runs
        if (s && s.info.machineId === id) this.sessions.events.emit(msg.name, s, msg.arg, ...(msg.meta ? [msg.meta] : []));
        return;
      }
      case 'failed': {
        const s = this.handle(msg.sessionId);
        if (!s || s.info.machineId !== id) return;
        // w11745: a start its stop caught on the way, or one its daemon refused after that stop: it is over, neither queued again
        // nor a failure. A message sent since the stop has its own uuid (and cleared stoppedStarting): it goes on.
        const caught = msg.error === STOPPED_BEFORE_START;
        if (caught || (s instanceof RemoteSession && s.stoppedStarting && !s.live && this.starting.has(msg.sessionId))) {
          const now = this.starting.get(msg.sessionId);
          if (!caught || !msg.uuid || !now || now.uuid === msg.uuid) {
            this.starting.delete(msg.sessionId);
            if (s instanceof RemoteSession) s.stoppedStarting = false;
            if (!s.live && isMidTurn(s.info)) {
              s.info.status = 'stopped';
              delete s.info.statusDetail;
            }
          }
          if (msg.uuid) this.unreported.drop(msg.uuid);
          this.store.append(s.info.id, { kind: 'system', text: `Stopped before its message reached it, so nothing started on ${id}${caught ? '' : ` (which refused it as well: ${msg.error})`} (w11745).` });
          console.log(`machine ${id}: ${s.info.id} was stopped before it started${caught ? '' : `; its daemon refused it: ${msg.error}`} (w11745)`);
          this.store.putSession(s.info);
          return;
        }
        // w11735: its process had ended by the time the message came: the record says so, and the message starts it on an account
        // its person's setting allows (dispatchSend asks modelFor for a stopped worker). Before the rest: a start sent since is
        // not what was refused.
        const live = msg.error.includes(NOT_RUNNING) ? this.liveOnlySent.get(msg.sessionId)?.find((x) => !msg.uuid || x.uuid === msg.uuid) : undefined;
        if (live) {
          const left = this.liveOnlySent.get(msg.sessionId)!.filter((x) => x !== live);
          if (left.length) this.liveOnlySent.set(msg.sessionId, left);
          else this.liveOnlySent.delete(msg.sessionId);
          if (!this.starting.has(msg.sessionId)) {
            if (isMidTurn(s.info)) s.info.status = 'stopped';
            if (s instanceof RemoteSession) s.liveFlag = false;
            this.touch(s);
          }
          this.sessions.requeueRefused(msg.sessionId, messageOf(live), `${id} no longer runs it`, Date.now(), 'gone');
          return;
        }
        const open = this.unreported.of(msg.sessionId)[0];
        const sent = this.starting.get(msg.sessionId) ?? (open && { ...open, images: open.images ?? [], attachments: open.attachments ?? [] });
        this.starting.delete(msg.sessionId);
        // Back in the send queue below, or said to have failed: either way not lost (w10691).
        this.unreported.dropAll(msg.sessionId);
        // w11587: that folder is not for it: its message goes in another one on that computer.
        if (sent && s.info.machineSandbox && PEER_FOLDER_REFUSAL.test(msg.error)) {
          const moves = this.leaveRefused(m, s.info, msg.error);
          this.sessions.requeueRefused(msg.sessionId, messageOf(sent), `${id}/${s.info.machineSandbox} is not free for it (${msg.error})${moves ? '; it is placed in another folder' : '; it waits for that one, as its branch may not be whole on GitHub'}`, Date.now(), 'machine');
          return;
        }
        // w11668: refused for a hold on the whole computer that ends by itself (an exclusive bench ticket, a pause, a grow): the
        // message waits for that, Blocked on it by name, and is tried again every CAP_REFUSED_HOLD_MS.
        const holdOn = sent && machineHoldRefusal(id, msg.error);
        if (holdOn) {
          this.capRefused?.(id, msg.error);
          this.sessions.requeueRefused(msg.sessionId, messageOf(sent), holdOn, Date.now(), 'machine');
          return;
        }
        // w3597: refused at an agent cap (a slot the portal counted free was not): the message waits for a slot in the
        // send queue, Queued, instead of the worker ending in error with nothing to retry it.
        if (sent && AGENT_CAP_REFUSAL.test(msg.error)) {
          const m = messageOf(sent);
          // Worded like the portal's own capacity holds ("N agents mid-turn …"), so a resume may move to a computer with
          // room (resumeMove.ts ROOM_WAIT, w2046) and the ledger reads it as a wait for a slot.
          const n = /already (\d+) agents/.exec(msg.error)?.[1] ?? '?';
          this.capRefused?.(id, msg.error);
          this.sessions.requeueRefused(msg.sessionId, m, `${n} agents mid-turn on ${id} by its daemon's count (it refused the start: ${msg.error})`);
          return;
        }
        // w7656: refused while its machine grows its Dev Drive (an idle worker stopped for the grow, whose check-in fired
        // meanwhile): the message waits for the machine, Blocked on it, and is tried again every CAP_REFUSED_HOLD_MS. Not
        // worded as a room wait, so it does not move to another computer for a wait of a minute or two.
        if (sent && DEV_DRIVE_GROW_REFUSAL.test(msg.error)) {
          const m = messageOf(sent);
          this.sessions.requeueRefused(msg.sessionId, m, `${id} is growing its Dev Drive (it refused the start: ${msg.error})`, Date.now(), 'machine');
          return;
        }
        // w10691: refused for something that passes by itself (its old host still stopping, its sandbox being set up, the disk).
        if (sent && PASSING_REFUSAL.test(msg.error)) {
          this.sessions.requeueRefused(msg.sessionId, messageOf(sent), `${id} could not start it yet (${msg.error})`, Date.now(), 'machine');
          return;
        }
        // A refused start is not the agent doing something: its activity time stays (a refused resume made agents
        // finished for hours look active, 2026-09-29).
        const at = s.info.lastActivityAt;
        this.store.append(s.info.id, { kind: 'error', text: `On ${id}: ${msg.error}` });
        Object.assign(s.info, { status: 'error', statusDetail: msg.error, lastActivityAt: at });
        // No agent host could be started for it (w691): the structured reason, or the words older daemons send.
        // Nothing runs for it, whatever a daemon that went on reporting it mid-turn says (w665: Working for 10 hours).
        if (msg.reason === 'host_start' || hostStartFailed(msg.error)) s.info.hostFailure = { at: new Date().toISOString(), error: msg.error };
        this.store.putSession(s.info);
        this.sessions.events.emit('ended', s);
        return;
      }
      case 'rpc':
        void this.answer(id, msg);
        return;
      case 'image':
        if (this.handle(msg.sessionId)?.info.machineId === id) {
          try {
            this.store.saveImage(msg.sessionId, msg.mediaType, msg.data, msg.id);
          } catch (e) {
            console.warn(`machine ${id}: image not kept:`, (e as Error).message);
          }
        }
        return;
      case 'interrupt_result': {
        const p = this.interruptCalls.get(msg.id);
        if (!p) return;
        this.interruptCalls.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(`${msg.stopped ? 'Interrupted' : msg.delivered ? 'Interrupt delivered, its turn not stopped' : 'Not interrupted'}: ${id}'s daemon says ${msg.text}.`);
        return;
      }
      case 'unity_result': {
        const p = this.unityCalls.get(msg.id);
        if (!p) return;
        this.unityCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.text);
        else p.reject(new Error(msg.text));
        return;
      }
      case 'unity_event': {
        this.unityEvent?.(id, msg.text, msg.restarted, typeof msg.sandbox === 'string' ? msg.sandbox : undefined);
        return;
      }
      case 'sandboxes': {
        if (!Array.isArray(msg.list)) return;
        if (typeof msg.handedOver === 'string') this.sandboxesGone(m, msg.list, msg.handedOver);
        m.sandboxes = mergeSandboxes(m.sandboxes, msg.list);
        if (msg.disk) this.disks.set(id, msg.disk);
        this.noteFfuTakes(id);
        this.leavings.set(id, Array.isArray(msg.leavings) ? msg.leavings.slice(0, 50) : []);
        this.store.putMachine(m);
        return;
      }
      case 'sandbox_result': {
        const p = this.sandboxCalls.get(msg.id);
        if (!p) return;
        this.sandboxCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.text);
        else {
          const err = new Error(msg.text) as Error & { looseFiles?: import('./machineProtocol.ts').LooseFileHash[]; onlyLoose?: boolean };
          if (Array.isArray(msg.looseFiles) && msg.looseFiles.length) err.looseFiles = msg.looseFiles;
          if (msg.onlyLoose === true) err.onlyLoose = true;
          p.reject(err);
        }
        return;
      }
      case 'sandbox_event':
        this.sandboxEvent?.(id, msg.text, { sandbox: msg.sandbox, checkpoint: !!msg.checkpoint });
        return;
      case 'relocate_result': {
        const p = this.relocateCalls.get(msg.id);
        if (!p) return;
        this.relocateCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve();
        else p.reject(new Error(msg.error ?? 'refused'));
        return;
      }
      case 'voice':
        if (msg.status && typeof msg.status === 'object') this.voices.set(id, msg.status);
        // It re-offers its Whisper (a status change: loaded again, say): a timed-out mark is over.
        this.voiceDown.delete(id);
        return;
      case 'transcribe_result': {
        const c = this.transcribeCalls.get(msg.id);
        if (!c || c.machine !== id) return;
        this.transcribeCalls.delete(msg.id);
        clearTimeout(c.timer);
        if (msg.ok) c.resolve(msg);
        else c.reject(new Error(msg.error ?? 'failed'));
        return;
      }
      case 'host_report':
        this.hostReport?.(id, String(msg.title ?? ''), String(msg.body ?? ''));
        return;
      case 'activity_set': {
        const a = msg.activity;
        if (!a || typeof a.enabled !== 'boolean' || !Number.isInteger(a.idleMinutes) || a.idleMinutes < 1 || a.idleMinutes > 1440) return;
        if (this.onActivitySet?.(id, { enabled: a.enabled, idleMinutes: a.idleMinutes })) this.pushActivityConfig(id);
        return;
      }
      case 'pause':
        this.takePause(id, msg.pause);
        return;
      case 'ci_runners': {
        // w9551: its CI runners' live state; a runner new to the plan is planned at once
        const r = ciRunnersReportOf(msg.report);
        if (r) {
          this.update(id, { ciRunners: r });
          this.syncCiRunnerPlans(id);
        }
        return;
      }
      case 'runner_hold': {
        const r = runnerHoldReportOf(msg.report);
        if (r === null) {
          if (this.store.machines.get(id)?.runnerHold) this.update(id, { runnerHold: undefined });
        } else if (r) this.update(id, { runnerHold: r });
        return;
      }
      case 'host_health':
        if (msg.health && typeof msg.health === 'object') this.update(id, { guard: msg.health });
        return;
      case 'worker_fence':
        this.takeFence(id, msg.fence);
        return;
      case 'project_rollout':
        // w8913 S3: a child daemon not linked to its cell in time, or an assignment its parent could not carry out.
        if (typeof msg.project === 'string' && /^[a-z0-9][a-z0-9-]{1,31}$/.test(msg.project)) this.childAlert?.(id, msg.project, msg.ok === true, typeof msg.why === 'string' ? msg.why.slice(0, 500) : undefined);
        return;
      case 'project_leaving': {
        // w11573: what a project_unassign waits for there.
        const running = leavingRuns(msg.running);
        if (typeof msg.project !== 'string' || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(msg.project) || !running) return;
        const of = this.projectLeavings.get(id) ?? new Map<string, ProjectLeaving>();
        this.projectLeavings.set(id, of.set(msg.project, { ...(typeof msg.since === 'string' && Number.isFinite(Date.parse(msg.since)) ? { since: msg.since } : {}), running }));
        return;
      }
      case 'project_unassigned':
        // w11545: nothing of the project runs there any more: its share and its credential can go.
        if (typeof msg.project === 'string' && /^[a-z0-9][a-z0-9-]{1,31}$/.test(msg.project)) {
          this.projectLeavings.get(id)?.delete(msg.project);
          this.onUnassigned?.(id, msg.project);
        }
        return;
      case 'cell_secret_saved':
        // w8913 S5a: whether the machine kept a remote cell's secret.
        if (typeof msg.project === 'string' && /^[a-z0-9][a-z0-9-]{1,31}$/.test(msg.project)) {
          const said = msg.ok === true ? `kept in ${typeof msg.file === 'string' ? msg.file.slice(0, 300) : '?'}` : `not kept: ${typeof msg.why === 'string' ? msg.why.slice(0, 300) : 'no reason given'}`;
          this.cellSecretSaid.set(`${id}/${msg.project}`, { ok: msg.ok === true, said });
          console.log(`w8913: ${id}: the hub's secret for the remote cell ${msg.project}: ${said}`);
        }
        return;
      case 'machine_config': {
        // w7002: its report again, once its daemon checked who may have written the file; kept within bounds as the hello's.
        const machineConfig = sanitizeMachineConfigReport(msg.machineConfig);
        if (!m.info || !machineConfig) return;
        m.info = { ...m.info, machineConfig };
        this.store.putMachine(m);
        if (this.syncMachineConfig(m)) this.links.get(id)?.ws.send(JSON.stringify(this.welcomeOf(m) satisfies ToDaemon));
        return;
      }
      case 'portal_ssh_audit': {
        // w7722, warn only: the daemon's audit of how the portal's ssh key is authorized there. Logged when it changes,
        // and at least once a day, so the journal (portal_logs) is the warn-mode evidence for every machine.
        const line = String(msg.line ?? '').replace(/[\r\n]+/g, ' ').slice(0, 2000);
        const last = this.portalSshAudits.get(id);
        const key = `${msg.mode === 'enforce' ? 'E' : 'W'}${line}`;
        if (!line || (last?.line === key && Date.now() - last.at < 24 * 3600_000)) return;
        this.portalSshAudits.set(id, { line: key, at: Date.now() });
        // w7957: an enforce machine says so (its installer writes the strict line); an older daemon sends no mode: warn.
        console.log(`machine ${id}: portal ssh key (w7722, ${msg.mode === 'enforce' ? 'enforce (w7957)' : 'warn only, nothing refused'}): ${line}`);
        return;
      }
      case 'baseline': {
        // w7093: its baseline read again (a late helper read, or the hourly one), kept as short strings as the hello's.
        const baseline = sanitizeBaseline(msg.baseline);
        if (!m.info || !baseline) return;
        m.info = { ...m.info, baseline };
        this.store.putMachine(m);
        return;
      }
      case 'self_update_offer': {
        // w4672: the hello offered no update over the link (its root.json unreadable then); the daemon offers it now.
        const h = this.hellos.get(id);
        if (!h || typeof msg.selfUpdate !== 'number') return;
        h.selfUpdate = msg.selfUpdate;
        console.log(`machine ${id}: its daemon offers updates over its link now (protocol ${msg.selfUpdate}): its install record is readable again`);
        return;
      }
      case 'ffu_runner_adopt_result': {
        const p = this.runnerAdoptCalls.get(msg.id);
        if (!p) {
          console.log(`machine ${id}: runner adoption answered after the portal stopped waiting: ${msg.state}: ${String(msg.text ?? '').slice(0, 400)}`);
          return;
        }
        this.runnerAdoptCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(`${msg.state}: ${String(msg.text ?? '')}`);
        else p.reject(new Error(`${msg.state}: ${String(msg.text || 'failed')}`));
        return;
      }
      case 'claude_smoke_result': {
        const p = this.claudeSmokeCalls.get(msg.id);
        if (!p) return;
        this.claudeSmokeCalls.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve({
          ok: !!msg.ok,
          ...(msg.cliVersion ? { cliVersion: msg.cliVersion } : {}),
          ...(msg.sdkVersion ? { sdkVersion: msg.sdkVersion } : {}),
          ...(msg.modelId ? { modelId: msg.modelId } : {}),
          ...(msg.error ? { error: msg.error } : {}),
          durationMs: typeof msg.durationMs === 'number' ? msg.durationMs : 0,
        });
        return;
      }
      case 'steam_start_result': {
        const p = this.steamStartCalls.get(msg.id);
        if (!p) return;
        this.steamStartCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(String(msg.text ?? ''));
        else p.reject(new Error(String(msg.text || 'failed')));
        return;
      }
      case 'live_result': {
        const p = this.liveCalls.get(msg.id);
        if (!p) return;
        this.liveCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(String(msg.text ?? ''));
        else p.reject(new Error(String(msg.text || 'failed')));
        return;
      }
      case 'live_state':
        this.onLiveState?.(id, msg);
        return;
      case 'live_staged':
        this.onLiveStaged?.(id, msg);
        return;
      case 'steam_client': {
        // w2459: the account id and display name only (sanitizeSteamClient); placement of a Steam pair run reads it.
        const steam = sanitizeSteamClient(msg.steam);
        if (!steam) return;
        const was = m.steam ? steamLabel(m.steam) : undefined;
        // Its desktop session (w2459, shared/desktop.ts), read beside it: an older daemon sends none, which locks nothing out.
        const desktop = sanitizeDesktop(msg.desktop);
        const wasDesk = desktopLabel(m.desktop);
        this.update(id, desktop ? { steam, desktop } : { steam });
        if (steamLabel(steam) !== was) console.log(`machine ${id}: steam client ${steamLabel(steam)}`);
        if (desktop && desktopLabel(desktop) !== wasDesk) console.log(`machine ${id}: screen ${desktopLabel(desktop)}`);
        return;
      }
      case 'self_reboot': {
        // w6792: the supervisor's self-reboot state, as short strings (sanitizeSelfReboot); the machine's panel shows it.
        const selfReboot = sanitizeSelfReboot(msg.selfReboot);
        if (!selfReboot) return;
        const was = m.selfReboot;
        this.update(id, { selfReboot });
        if (!was || selfRebootEligibility(was) !== selfRebootEligibility(selfReboot)) console.log(`machine ${id}: ${selfRebootEligibility(selfReboot)}`);
        if (selfReboot.last && (!was?.last || selfRebootEventLine(selfReboot.last) !== selfRebootEventLine(was.last))) console.log(`machine ${id}: ${selfRebootEventLine(selfReboot.last)}`);
        if (selfReboot.skip && selfReboot.skip.why !== was?.skip?.why) console.log(`machine ${id}: self-reboot held: ${selfReboot.skip.why}`);
        this.alertStuck(id, m.name ?? id, selfReboot, was);
        return;
      }
      case 'self_update_ack':
        if (!this.linkAcks.settle(msg.id, msg.ok ? true : updateRefused(id, msg)) && !this.linkAcks.repeat(msg.id)) console.log(unwaitedAnswer(id, msg.id, this.linkAcks.late(msg.id), msg.ok ? 'took it' : `refused it: ${msg.error ?? 'no reason given'}`));
        return;
      case 'self_update_report': {
        const r = msg.report;
        if (!r || typeof r.id !== 'string') return;
        console.log(`machine ${id}: its ${r.form} job ${r.id.slice(0, 8)} ${r.ok ? 'finished' : r.deferred ? 'DEFERRED (the machine slept)' : 'FAILED'}${r.rollback ? ` (put back: ${r.rollback})` : ''}${r.note ? `: ${r.note}` : ''}`);
        // The job ran, so the daemon took the call, whether or not its answer made it across the link (w1641).
        this.linkAcks.settle(r.id, true);
        this.linkReports.settle(r.id, r);
        return;
      }
      case 'daemon_control_result':
        if (!this.linkControls.settle(msg.id, msg.ok ? true : new Error(`${id} refused it: ${msg.error ?? 'no reason given'}`)) && !this.linkControls.repeat(msg.id)) console.log(unwaitedAnswer(id, msg.id, this.linkControls.late(msg.id), msg.ok ? 'did it' : `refused it: ${msg.error ?? 'no reason given'}`));
        return;
      case 'move_rescue_result': {
        const p = this.rescueCalls.get(msg.id);
        if (!p) return;
        this.rescueCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok && msg.report) p.resolve(msg.report);
        else p.reject(new Error(msg.error ?? 'failed'));
        return;
      }
      case 'save_result': {
        const p = this.saveCalls.get(msg.id);
        if (!p) return;
        this.saveCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve({ ...(msg.sha ? { sha: msg.sha } : {}), files: msg.files ?? 0, pushed: !!msg.pushed, notes: msg.notes ?? [] });
        else p.reject(new Error(msg.error ?? 'failed'));
        return;
      }
      case 'switch_result': {
        const p = this.switchCalls.get(msg.id);
        if (!p) return;
        this.switchCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve({ from: msg.from ?? '?', to: msg.to ?? '?', notes: msg.notes ?? [] });
        else p.reject(new Error(msg.error ?? 'failed'));
        return;
      }
      case 'fs_result': {
        const p = this.fsCalls.get(msg.id);
        if (!p) return;
        this.fsCalls.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg);
        else p.reject(new Error(msg.error ?? 'failed'));
        return;
      }
      case 'stats': {
        // w10397: a listing that failed (or a daemon that just restarted) sends no slot report. That read as "not known, so not
        // full", and FFU work went to a computer whose slots were all held: the last report stands meanwhile.
        if (msg.ffuSlots) this.seenFfuReport.add(id);
        const raw = keptFfuReport(msg.ffuSlots, this.ffuReports.get(id), Date.now());
        if (raw) this.ffuReports.set(id, raw);
        else if (this.expectsFfuSlots(id)) this.ffuTakes.set(id, false);
        const ffuSlots = raw && this.limitedFfu(id, raw); // w10899: under its count, also from a daemon that does not know it
        const stats: MachineStats = { ...msg.stats, ...(msg.unity ? { unity: msg.unity } : {}), ...(msg.benchLock ? { benchLock: msg.benchLock } : {}), ...(msg.benchQueue ? { benchQueue: msg.benchQueue } : {}), ...(msg.bench ? { bench: msg.bench } : {}), ...(msg.personPlay ? { personPlay: msg.personPlay } : {}), ...(msg.playerCache ? { playerCache: msg.playerCache } : {}), ...(ffuSlots ? { ffuSlots } : {}), ...(msg.ciMemory ? { ciMemory: msg.ciMemory } : {}), at: new Date().toISOString() };
        // w1894: a person's game starting or ending there is logged once (portal_logs shows it)
        const was = this.stats.get(id)?.personPlay;
        if (!!was !== !!msg.personPlay) console.log(`machine ${id}: ${msg.personPlay ? `${msg.personPlay.who} is playing Final Factory there (pid ${(msg.personPlay.pids ?? []).join(', ')}): held, its agents yield (w1894)` : `the person's game there ended and its grace passed: it takes work again (w1894)`}`);
        this.stats.set(id, stats);
        if (was && !msg.personPlay) this.onPlayEnded?.(id);
        this.noteFfuTakes(id);
        if (msg.bench) noteBench(this.playerSeen.get(id) ?? this.playerSeen.set(id, new Map()).get(id)!, msg.bench, Date.now());
        this.noteCpu(id, msg.stats.loadPct);
        if (this.occupancyFromBeats) this.occupancy.note(id, msg.projects, Date.now());
        this.emitStats(id);
        if (Array.isArray(msg.benchWarnings) && msg.benchWarnings.length) this.onBenchWarnings?.(id, msg.benchWarnings);
        this.noteCensus(id, msg.agents);
        // w8417: its live agents a night runs under; a daemon that predates it sends none (nothing held, as before).
        this.noteLongRuns(id, msg.longRuns, Date.now(), msg.longRunsUnknown);
        return;
      }
      case 'long_runs':
        this.noteLongRuns(id, msg.longRuns, Date.now(), msg.longRunsUnknown);
        return;
      case 'usage':
        // The portal's own host: its login is this host's, polled here already (UsageTracker).
        if (!m.local) this.onUsage?.(id, msg.account, msg.usage);
        return;
      case 'cleanup':
        m.lastCleanup = msg.summary;
        this.store.putMachine(m);
        if (msg.notice) this.cleanupNotice?.(id, msg.notice);
        this.closedPacks?.(id, msg.summary?.packs);
        return;
      case 'cleanup_log':
        if (msg.entry && typeof msg.entry === 'object') this.cleanupLog?.(id, msg.entry);
        return;
      case 'process_throttle':
        if (msg.event && typeof msg.event === 'object') this.processThrottle?.(id, msg.event);
        return;
      case 'usage_sample':
        if (msg.sample && typeof msg.sample === 'object') this.usageSample?.(id, msg.sample);
        return;
      case 'usage_history_sync':
        if (Array.isArray(msg.samples)) {
          for (const s of msg.samples.slice(-144)) if (s && typeof s === 'object') this.usageSample?.(id, s);
        }
        return;
      case 'computer_files_result': {
        const call = this.computerFilesCalls.get(msg.id);
        if (!call || call.machineId !== id) return;
        clearTimeout(call.timer);
        this.computerFilesCalls.delete(msg.id);
        if (msg.ok && msg.answer) call.resolve(msg.answer);
        else call.reject(new Error(msg.error ?? `${id}: its files could not be listed`));
        return;
      }
      case 'disk_usage_result': {
        const call = this.diskUsageCalls.get(msg.id);
        if (!call) return;
        clearTimeout(call.timer);
        this.diskUsageCalls.delete(msg.id);
        if (msg.ok && msg.answer) call.resolve(msg.answer);
        else call.reject(new Error(msg.error ?? `${id}: the disk breakdown failed`));
        return;
      }
      case 'cleanup_result': {
        const call = this.cleanupCalls.get(msg.id);
        if (!call) return;
        clearTimeout(call.timer);
        this.cleanupCalls.delete(msg.id);
        if (msg.ok && msg.summary) call.resolve(msg.summary);
        else call.reject(new Error(msg.error ?? `${id}: the clean-up pass failed`));
        return;
      }
      case 'ffu_slots_cleared': {
        const call = this.ffuSlotClearCalls.get(msg.id);
        if (!call) return;
        clearTimeout(call.timer);
        this.ffuSlotClearCalls.delete(msg.id);
        if (msg.ok && msg.result) call.resolve(msg.result);
        else call.reject(new Error(msg.error ?? `${id}: the ffu slots' clean-up failed`));
        return;
      }
      case 'remove_gone_result': {
        const call = this.removeGoneCalls.get(msg.id);
        if (!call) return;
        clearTimeout(call.timer);
        this.removeGoneCalls.delete(msg.id);
        call.resolve({ ok: msg.ok, output: msg.output ?? '', ...(msg.error ? { error: msg.error } : {}) });
        return;
      }
      case 'timed_run_status':
      case 'timed_run_done':
      case 'timed_run_result':
        this.timedReport?.(id, msg);
        return;
      case 'lab_fixture_result':
      case 'lab_fixture_sent':
        this.labFixtureReport?.(id, msg);
        return;
      case 'steam_upload_state':
        this.steamUploadReport?.(id, msg);
        return;
      case 'bench_hours':
        this.benchHours?.(id, msg.rows);
        return;
      case 'eval_cost': {
        // w8920: an ff-eval run's spend, charged to the session's request; only a session of this machine.
        const s = this.handle(String(msg.sessionId ?? ''));
        if (!s || s.info.machineId !== id) return;
        this.evalCost?.(s.info.id, msg);
        return;
      }
      case 'test_history': {
        // w4922: a sandbox's local test run for the per-test history; answered so the daemon deletes the file.
        const file = String(msg.file ?? '').slice(0, 80);
        const sandbox = String(msg.sandbox ?? '').slice(0, 80);
        if (!this.testHistory) return;
        // Answered once the run is stored (w6415: the portal records it in its writer thread), or refused for good. A run that
        // could not be stored now gets no answer (w11632): the daemon deletes the file on any answer, a refusal too, and
        // sends it again after half an hour without one.
        const unstored = (e: unknown) => console.warn(`test history: ${sandbox}/${file} of ${id} was not stored, its daemon sends it again: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
        try {
          void Promise.resolve(this.testHistory(id, sandbox, file, String(msg.record ?? ''))).then((a) => {
            if (a.retry) unstored(a.error);
            else this.post(id, { type: 'test_history_ack', sandbox, file, ok: a.ok, ...(a.error ? { error: a.error } : {}) }, false);
          }, unstored);
        } catch (e) {
          unstored(e);
        }
        return;
      }
      case 'test_history_started':
        // w4922: a test run began; its tags are taken now, while the worker that started it is in its sandbox.
        try {
          this.testHistoryStarted?.(id, String(msg.sandbox ?? '').slice(0, 80), String(msg.file ?? '').slice(0, 80));
        } catch (e) {
          console.warn(`test history start of ${id}: ${(e as Error).message}`);
        }
        return;
      case 'max_event':
        if (typeof msg.line === 'string' && msg.line.length <= 8192) this.maxEvent?.(id, msg.line);
        return;
      case 'status':
        Object.assign(m, { git: msg.git ? { ...msg.git, pr: m.git?.branch === msg.git.branch ? m.git.pr : undefined } : undefined, lastSeen: new Date().toISOString() });
        this.store.putMachine(m);
        // The PR comes from gh here (the Mac's gh may be missing or elsewhere); the repo is the game repo.
        if (msg.git) {
          const branch = msg.git.branch;
          void openPr({ repo: this.cfg.repo.url }, branch).then((pr) => {
            if (m.git?.branch !== branch || JSON.stringify(m.git.pr) === JSON.stringify(pr)) return;
            m.git = { ...m.git, pr };
            this.store.putMachine(m);
          });
        }
        return;
    }
  }

  private readonly fsCalls = new Map<string, { resolve: (m: Extract<FromDaemon, { type: 'fs_result' }>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  private fsCall(machineId: string, msg: { op: 'read'; path: string; sessionId?: string } | { op: 'list'; dirs?: string[] }) {
    return new Promise<Extract<FromDaemon, { type: 'fs_result' }>>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.fsCalls.delete(id);
        reject(new Error(`machine ${machineId} did not answer`));
      }, 20_000);
      this.fsCalls.set(id, { resolve, reject, timer });
      try {
        this.post(machineId, { type: 'fs', id, ...msg } as ToDaemon);
      } catch (e) {
        clearTimeout(timer);
        this.fsCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  private readonly interruptCalls = new Map<string, { resolve: (text: string) => void; timer: NodeJS.Timeout }>();

  /**
   * Send a worker's interrupt to its daemon and say what became of it (w3673). Before this the interrupt went out with no
   * answer and was dropped without a word while its machine was offline, and interrupt_agent said "Interrupted." either
   * way: the dispatcher's interrupt of 316ded29 at about 15:00 UTC 2026-11-08 left no trace on lothdesktop. The daemon
   * answers once its agent's turn stopped, or after its own wait (machine/daemon.ts INTERRUPT_WAIT); a daemon from before
   * w3673 answers nothing, and the reply then says the interrupt was sent but not confirmed.
   */
  interruptRemote(s: RemoteSession): Promise<string> {
    const machineId = s.info.machineId!;
    if (!this.isOnline(machineId)) return Promise.resolve(`Not interrupted: ${machineId} is offline, so its daemon was not told; it is interrupted only if you send it again once ${machineId} is back.`);
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.interruptCalls.delete(id)) resolve(`Interrupt sent to ${machineId}, but its daemon did not answer within ${Math.round(INTERRUPT_ANSWER_MS.value / 1000)} s (its link may have dropped, or its daemon predates w3673): whether its agent stopped is unknown; agent_status shows it.`);
      }, INTERRUPT_ANSWER_MS.value);
      timer.unref?.();
      this.interruptCalls.set(id, { resolve, timer });
      try {
        this.post(machineId, { type: 'interrupt', sessionId: s.info.id, id });
      } catch (e) {
        clearTimeout(timer);
        this.interruptCalls.delete(id);
        resolve(`Not interrupted: ${(e as Error).message}.`);
      }
    });
  }

  private readonly unityCalls = new Map<string, { resolve: (text: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** The daemon's Unity watch reported something (wired by index.ts: orchestrator, notification, the agents there). `sandbox`: a sandbox's editor. */
  unityEvent?: (machineId: string, text: string, restarted: boolean, sandbox?: string) => void;
  /** The sandbox pool reported something: the disk guard (checkpoint: ask its busy agents to commit and stop), an idle editor stopped (wired by index.ts). */
  sandboxEvent?: (machineId: string, text: string, e: { sandbox?: string; checkpoint: boolean }) => void;

  // ---------------------------------------------------------------- machine sandboxes (docs/machines.md, machine/sandboxes.ts)

  private readonly sandboxCalls = new Map<string, { machineId: string; cut?: true; resolve: (text: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** Each machine's sandbox volume, as its daemon last reported it (memory only). */
  private readonly disks = new Map<string, { level: 'ok' | 'warn' | 'critical'; freeBytes?: number }>();

  /** w10895: what deleted light folders left on a machine's disk that is still there, as its daemon last said. */
  private readonly leavings = new Map<string, { path: string; why: string }[]>();

  leavingsOf(id: string) {
    return this.leavings.get(id) ?? [];
  }

  diskOf(id: string) {
    return this.disks.get(id);
  }

  /**
   * A disk gate's facts (w3338): the free space of a machine's sandbox volume as its daemon last reported it, and the warning
   * line it is judged by, its pool's disk_warn_gb from the machine's record here. Not the daemon's own level: a daemon that
   * just started judges by its daemon.json's number (50 GB on lothdesktop, 80 on beast) until the portal's welcome brings the
   * pool's (15), so its level flips low and fine again at the same free space. Undefined when the machine has no pool or
   * its daemon has not reported yet. `floorGB` (w11648, steadyFfu alone, and only while memory pressure reads normal): what a new FFU worker needs there, in place of cargoFloorGB.
   */
  diskRoom(id: string): { freeBytes: number; warnGB: number; floorGB?: number } | undefined {
    const m = this.store.machines.get(id.toLowerCase());
    const pool = m ? poolSettingsOf(m) : undefined;
    const free = this.disks.get(id.toLowerCase())?.freeBytes;
    const stats = this.statsOf(id.toLowerCase());
    return pool && free !== undefined ? { freeBytes: free, warnGB: pool.diskWarnGB, ...(pool.steadyFfu && stats?.memPressure === 'normal' ? { floorGB: steadyFloorGB(pool.diskWarnGB, stats.ffuSlots) } : {}) } : undefined;
  }

  /** A machine's sandbox by id or name. */
  requireSandbox(machineId: string, sandbox: string): MachineSandbox {
    const m = this.require(machineId);
    const want = slugify(sandbox);
    const sb = (m.sandboxes ?? []).find((s) => s.id === sandbox || s.id === want);
    if (!sb) throw new Error(`no sandbox "${sandbox}" on ${m.id} (have: ${(m.sandboxes ?? []).map((s) => s.id).join(', ') || 'none'})`);
    return sb;
  }

  /** Throws unless the machine is online with a daemon that knows sandboxes (protocol 5+). */
  requireSandboxDaemon(machineId: string) {
    const m = this.require(machineId);
    if (!this.isOnline(m.id)) throw new Error(`machine ${m.id} is offline (asleep, or its daemon is not running)`);
    const h = this.hellos.get(m.id);
    if (!h || h.protocol < SANDBOX_PROTOCOL) {
      this.checkOutdated();
      throw new Error(`${m.id}'s daemon ${h ? `speaks protocol ${h.protocol}` : 'has not said hello yet'} and does not know sandboxes; it is redeployed once no agent runs there. Try again in a few minutes.`);
    }
    return m;
  }

  private sandboxCall(machineId: string, msg: Record<string, unknown>, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        const cut = this.sandboxCalls.get(id)?.cut;
        this.sandboxCalls.delete(id);
        const late = `machine ${machineId} did not answer in ${Math.round(timeoutMs / 60_000)} minutes`;
        reject(cut ? Object.assign(new Error(`${late}: its daemon restarted or its link dropped meanwhile`), { cut: true }) : new Error(late));
      }, timeoutMs);
      this.sandboxCalls.set(id, { machineId, resolve, reject, timer });
      try {
        this.post(machineId, { type: 'sandbox', id, ...msg } as ToDaemon);
      } catch (e) {
        clearTimeout(timer);
        this.sandboxCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /** Create a sandbox on a machine: a worktree of its main clone in its sandbox_root (returns once the daemon recorded it). */
  async createSandbox(machineId: string, req: { name: string; branch?: string; base?: string; seedLibrary?: boolean; startUnity?: boolean }): Promise<string> {
    const m = this.requireSandboxDaemon(machineId);
    const pool = poolSettingsOf(m);
    if (!pool) throw new Error(`${m.id} has no sandboxes: redeploy it with add_machine sandbox_root (e.g. "D:\\work\\ffsb")`);
    const asked = slugify(req.name);
    if (!SANDBOX_ID.test(asked)) throw new Error(`"${req.name}" does not make a usable sandbox name`);
    // w5924: light agent folders are no game sandboxes: they count against the agent cap only, never max_sandboxes.
    const games = gameSandboxes(m.sandboxes);
    if (games.length >= pool.maxSandboxes) throw new Error(`already ${games.length} sandboxes on ${m.id} (max_sandboxes ${pool.maxSandboxes}); delete one first`);
    // A worker root install (w513, lothsahn 2026-10-06) names its sandboxes slot1..slotN, N its sandbox limit: the first
    // free one. The name asked for still names the branch, so a slot used again never inherits an old sandbox's branch.
    const id = m.root ? slotName(games.map((s) => s.id), pool.maxSandboxes) : asked;
    if (!id) throw new Error(`no free slot on ${m.id} (max_sandboxes ${pool.maxSandboxes}); delete one first`);
    if ((m.sandboxes ?? []).some((s) => s.id === id)) throw new Error(`sandbox "${id}" already exists on ${m.id}`);
    const branch = req.branch?.trim() || `sandbox/${asked}`;
    const problem = branchProblem(branch);
    if (problem) throw new Error(problem);
    const base = req.base?.trim() || this.cfg.defaultBase;
    return await this.sandboxCall(m.id, { op: 'create', sandbox: id, branch, base, seedLibrary: req.seedLibrary ?? true, startUnity: req.startUnity ?? false }, 2 * 60_000);
  }

  /**
   * Whether `machineId`'s daemon makes light agent folders (w5924, its hello's lightFolders): work that needs only an agent
   * slot starts in one of its own there, not in a game sandbox. An older daemon would make a game worktree for the op.
   */
  offersLight(machineId: string): boolean {
    const m = this.store.machines.get(machineId);
    return !!m && !!poolSettingsOf(m) && this.isOnline(m.id) && this.hellos.get(m.id)?.lightFolders === true;
  }

  /** w10659: whether `machineId`'s daemon checks a folder it retires for all a new clone would lack (`hello.lightRetire`). */
  offersLightRetire(machineId: string): boolean {
    return this.offersLight(machineId) && this.hellos.get(machineId)?.lightRetire === true;
  }

  /** w9530: sessions waiting in a local resource queue on `machineId`: shown beside the count, never taken off it (w10894). */
  queueWaiting(machineId: string, now = Date.now()): Set<string> {
    return queueWaitingSessions(this.statsOf(machineId), now);
  }

  /**
   * Make a new light agent folder on a machine (w5924): `<sandbox_root>/agent-work/agentN`, the first free N. Returns its
   * record once the daemon reported it (its sandboxes message comes before the op's answer on the one link).
   */
  async createLightFolder(machineId: string, why: string): Promise<MachineSandbox> {
    const m = this.requireSandboxDaemon(machineId);
    if (!this.offersLight(m.id)) throw new Error(`${m.id}'s daemon makes no light agent folders yet (w5924): it is updated once no agent runs there`);
    const making = this.lightMaking.get(m.id) ?? new Set<string>();
    this.lightMaking.set(m.id, making);
    const others = new Set<string>();
    for (let attempt = 1; ; attempt++) {
      // w10895: a folder still being deleted is listed until it is gone, so its number is taken until then.
      const live = this.lightSessions(m.id).filter((s) => this.sessions.sessions.get(s.id)?.live);
      const id = lightName([...lightFolders(this.store.machines.get(m.id)?.sandboxes).map((s) => s.id), ...live.map((s) => s.machineSandbox!), ...making, ...others]);
      making.add(id);
      try {
        const text = await this.sandboxCall(m.id, { op: 'create', sandbox: id, branch: '', base: '' }, 60_000);
        const sb = this.store.machines.get(m.id)?.sandboxes?.find((x) => x.id === id);
        if (!sb) throw new Error(`${m.id} answered "${text}" but has not reported light folder ${id}`);
        // The daemon did not list it before (its drive was away, say): it is an earlier worker's, with that worker's files.
        if (/ is there already; kept as it is/.test(text)) {
          if (attempt >= 3) throw new Error(`${m.id} already has light folder ${id}, which it did not list; nothing was made`);
          console.log(`light folder: ${m.id}/${id} was there already though not listed; another number is taken for ${why}`);
          continue;
        }
        this.leaveLightFolder(m.id, sb);
        sb.madeHere = true;
        const now = this.store.machines.get(m.id);
        if (now) this.store.putMachine(now);
        console.log(`light folder: ${m.id}/${id} made for ${why}`);
        return sb;
      } catch (e) {
        // w11587: the other portal on that computer took this number a moment ago, and it is not listed yet.
        if (attempt >= 3 || !PEER_MADE.test((e as Error).message)) throw e;
        others.add(id);
        console.log(`light folder: ${m.id}/${id} is another portal's; another number is taken for ${why}`);
      } finally {
        making.delete(id);
      }
    }
  }

  /** The sessions recorded in a light folder of `machineId` that have not left it. */
  private lightSessions(machineId: string): SessionInfo[] {
    return [...this.store.sessions.values()].filter((s) => s.machineId === machineId && isLightId(s.machineSandbox) && !s.placeReleased);
  }

  /** Light folder ids being made now, by machine (w5924): two starts at once never get one id. */
  private readonly lightMaking = new Map<string, Set<string>>();

  /**
   * w10895: the daemon made folder `sb` anew, so a worker still recorded under that number whose folder is gone (deleted by
   * hand, say) has left it: it resumes in a folder of its own, never in the new one. Only after the daemon's answer: a folder
   * that is merely not listed (its drive is away) still holds its worker's files.
   */
  private leaveLightFolder(machineId: string, sb: MachineSandbox) {
    // Before the new folder was made, so the worker is never read as having left the new one (placeAgain.ts leftLightFolder).
    const at = new Date(Math.min(Date.now(), Date.parse(sb.createdAt) || Infinity) - 1).toISOString();
    for (const s of this.lightSessions(machineId)) {
      if (s.machineSandbox !== sb.id || this.sessions.sessions.get(s.id)?.live) continue;
      s.placeReleased = { at, sandbox: sb.id, branch: '', why: 'its light agent folder is not on its computer any more', retired: 'gone', deleted: true };
      this.store.putSession(s);
    }
  }

  /**
   * Delete a light agent folder (w5924). Its daemon refuses while an agent runs in it, and while a git repository in it holds
   * work its remotes lack (uncommitted or untracked files, unpushed commits, a stash), unless `force` (a person's word). `retire`: its worker still has open work (w10659).
   * `saves` (w10896): its workers are finished, so it refuses everything unsaved, except in the state `cleared` marks.
   * `loose` (w10897): the one waiting worker whose temp folder takes the files outside every repository. `sweep` (w11705): the sweep of finished
   * workers' folders asks, not a person or the folder limit: its daemon asks what it asks before a closed worker's temp folder goes.
   * `placed` (w11526): lightFolderCap.placed as it is now; a person's own delete sends none.
   */
  async deleteLightFolder(machineId: string, id: string, force = false, retire = false, saves?: { over: true | 'warn'; cleared?: string }, loose?: { session: string; mode: 'warn' | 'on' }, savedLoose?: import('./machineProtocol.ts').SavedLooseFile[], sweep?: import('./machineProtocol.ts').LightSweepAsk, placed?: import('./lightCap.ts').LightCapMode): Promise<string> {
    const m = this.requireSandboxDaemon(machineId);
    const sb = this.requireSandbox(m.id, id);
    if (sb.kind !== 'light') throw new Error(`${m.id}/${id} is a game sandbox, not a light folder: delete_sandbox deletes game sandboxes`);
    const text = await this.sandboxCall(m.id, { op: 'delete', sandbox: sb.id, force, ...(retire ? { retire: true, ...(loose ? { looseFor: loose.session, loose: loose.mode } : {}) } : {}), ...(saves ? { over: saves.over, ...(saves.cleared ? { saved: saves.cleared } : {}) } : {}), ...(savedLoose?.length ? { savedLoose } : {}), ...(sweep ? { sweep } : {}), ...(placed ? { placed } : {}) }, 10 * 60_000);
    m.sandboxes = (m.sandboxes ?? []).filter((s) => s.id !== sb.id || s.createdAt !== sb.createdAt);
    this.store.putMachine(m);
    return text;
  }

  /**
   * Delete a machine sandbox (its editor, Library, worktree; the branch stays unless deleteBranch). Returns when it is gone. Its daemon
   * saves unsaved work in it first, or refuses (w11600); `lose`: a person said to delete it with what it holds.
   */
  async deleteSandbox(machineId: string, sandbox: string, deleteBranch = false, o: { lose?: boolean; by?: string; githubToken?: string; holdPush?: string } = {}): Promise<string> {
    const m = this.requireSandboxDaemon(machineId);
    const sb = this.requireSandbox(m.id, sandbox);
    const text = await this.sandboxCall(m.id, { op: 'delete', sandbox: sb.id, deleteBranch, ...o, ...(o.lose && sb.kind === 'light' ? { force: true } : {}) }, 60 * 60_000);
    m.sandboxes = (m.sandboxes ?? []).filter((s) => s.id !== sb.id);
    this.store.putMachine(m);
    return text;
  }

  /**
   * w9596: rename a game sandbox in place (`fromSandbox` -> `toSandbox`) without disturbing its stopped/parked workers.
   * Refuses if any agent in the sandbox is live/mid-turn, if its Unity editor is running, or if `toSandbox` already exists.
   * Moves the folder, git metadata, and per-sandbox sidecars on the same volume (zero copy), then rebinds every portal
   * session record referencing `fromSandbox` to `toSandbox` and pushes updated resumable ownership to the daemon.
   */
  async renameSandbox(machineId: string, fromSandbox: string, toSandbox: string): Promise<string> {
    const m = this.requireSandboxDaemon(machineId);
    if (!this.hellos.get(m.id)?.renameSandbox) {
      throw new Error(`${m.id}'s daemon does not support sandbox rename yet: update its daemon first`);
    }
    const sb = this.requireSandbox(m.id, fromSandbox);
    if (sb.kind === 'light') throw new Error(`${m.id}/${sb.id} is a light agent folder: only game sandboxes can be renamed`);
    const fromId = sb.id;
    const to = slugify(toSandbox);
    if (!to || !SANDBOX_ID.test(to)) throw new Error(`"${toSandbox}" is not a usable sandbox name`);
    if (isLightId(to)) throw new Error(`"${to}" is a light agent folder name; pick a game sandbox name`);
    if (fromId === to) throw new Error(`${m.id}/${fromId} already has that name`);
    if ((m.sandboxes ?? []).some((x) => x.id === to)) throw new Error(`sandbox ${m.id}/${to} already exists`);
    if (sb.unity.state !== 'stopped') throw new Error(`${m.id}/${fromId}'s Unity editor is ${sb.unity.state}; stop it first`);

    // Refuse while any worker tied to this sandbox is live or mid-turn.
    const liveThere = [...this.store.sessions.values()].filter((s) => {
      if (s.machineId !== m.id || s.machineSandbox !== fromId) return false;
      const handle = this.sessions.sessions.get(s.id);
      return !!handle?.live || isMidTurn(s);
    });
    if (liveThere.length) {
      throw new Error(`${liveThere.length} worker(s) are live or mid-turn in ${m.id}/${fromId} (${liveThere.map((s) => s.id).join(', ')}); wait for them to stop first`);
    }

    // Snapshot every session referencing `fromId` before the RPC, because the daemon's snapshot arrives
    // before `sandbox_result` and `mergeSandboxes` initializes the new sandbox's `sessionIds` to [].
    const tied = [...this.store.sessions.values()].filter(
      (s) =>
        s.machineId === m.id &&
        (s.machineSandbox === fromId ||
          s.placeReleased?.sandbox === fromId ||
          (s.editorRefused?.machine === m.id && s.editorRefused.sandbox === fromId) ||
          s.preempted?.sandbox === fromId ||
          (s.releaseSwitch?.machine === m.id && s.releaseSwitch.sandbox === fromId) ||
          (s.rescuePending?.machine === m.id && s.rescuePending.sandbox === fromId)),
    );
    const prevSessionIds = new Set<string>([...sb.sessionIds, ...tied.filter((s) => s.machineSandbox === fromId).map((s) => s.id)]);

    const text = await this.sandboxCall(m.id, { op: 'rename', sandbox: fromId, to }, 10 * 60_000);

    // Ensure the portal's sandbox list carries `to` with the migrated sessionIds and no stale `fromId`.
    m.sandboxes = (m.sandboxes ?? []).filter((x) => x.id !== fromId);
    let targetSb = m.sandboxes.find((x) => x.id === to);
    if (!targetSb) {
      targetSb = { ...sb, id: to, purpose: to, path: path.join(path.dirname(sb.path), to), sessionIds: [] };
      m.sandboxes.push(targetSb);
    }
    targetSb.sessionIds = [...new Set([...targetSb.sessionIds, ...prevSessionIds])];

    for (const s of tied) {
      if (s.machineSandbox === fromId) s.machineSandbox = to;
      if (s.placeReleased?.sandbox === fromId) s.placeReleased = { ...s.placeReleased, sandbox: to };
      if (s.editorRefused?.machine === m.id && s.editorRefused.sandbox === fromId) s.editorRefused = { ...s.editorRefused, sandbox: to };
      if (s.preempted?.sandbox === fromId) s.preempted = { ...s.preempted, sandbox: to };
      if (s.releaseSwitch?.machine === m.id && s.releaseSwitch.sandbox === fromId) s.releaseSwitch = { ...s.releaseSwitch, sandbox: to };
      if (s.rescuePending?.machine === m.id && s.rescuePending.sandbox === fromId) s.rescuePending = { ...s.rescuePending, sandbox: to };
      this.store.putSession(s);
      this.store.append(s.id, { kind: 'system', text: `Sandbox ${m.id}/${fromId} was renamed in place to ${m.id}/${to} (same branch, commits, and Library).` });
    }
    this.store.putMachine(m);
    this.pushResumable();
    return tied.length ? `${text} Rebound ${tied.length} session(s) to ${m.id}/${to}: ${tied.map((s) => s.id).join(', ')}.` : text;
  }

  sandboxLog(machineId: string, sandbox: string, lines: number): Promise<string> {
    this.requireSandboxDaemon(machineId);
    return this.sandboxCall(machineId, { op: 'log', sandbox: this.requireSandbox(machineId, sandbox).id, lines }, 60_000);
  }
  /** A line from the Mac's Max events file (server/max.ts validates it). */
  maxEvent?: (machineId: string, line: string) => void;
  /** w1946: a play-only machine's daemon said hello with its timed runs, and what it reports of one (server/timedRuns.ts). */
  /** w11175: a machine's timed runs whose results are stored here (welcome). */
  timedSent?: (machineId: string) => string[];
  timedHello?: (machineId: string, active: string[], bootedAt?: string) => void;
  /** w1996: a daemon's exclusive-bench hours (server/benchHoursStore.ts validates them). */
  benchHours?: (machineId: string, rows: unknown) => void;
  /** w8920: what an ff-eval run spent (machine/evalRuns.ts), for a session on that machine: charged to its request. */
  evalCost?: (sessionId: string, msg: Extract<FromDaemon, { type: 'eval_cost' }>) => void;
  /** w4922: a sandbox's local test run (server/testHistory.ts); answers what to tell the daemon (ok: keep no more; retry: tell it nothing). */
  testHistory?: (machineId: string, sandbox: string, file: string, record: string) => LocalRunAnswer | Promise<LocalRunAnswer>;
  testHistoryStarted?: (machineId: string, sandbox: string, file: string) => void;
  timedReport?: (machineId: string, msg: Extract<FromDaemon, { type: 'timed_run_status' | 'timed_run_done' | 'timed_run_result' }>) => void;

  /** w3939: a daemon that holds the nightly lab's fixtures said hello, and what it answers of one (server/labFixtures.ts). */
  onLabHolder?: (machineId: string) => void;
  labFixtureReport?: (machineId: string, msg: Extract<FromDaemon, { type: 'lab_fixture_result' | 'lab_fixture_sent' }>) => void;
  /** A steam_upload job's word (w5551, server/steamUpload.ts); `lost` when the daemon's link dropped with jobs running. */
  steamUploadReport?: (machineId: string, msg: Extract<FromDaemon, { type: 'steam_upload_state' }>) => void;
  steamUploadLost?: (machineId: string, why: string) => void;

  /** Whether a machine's daemon is online and holds the nightly lab's fixtures (w3939: its hello offered `labFixtures`). */
  offersLabFixtures(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.labFixtures;
  }

  /** Whether a machine's daemon is online and runs timed runs (w1946: its hello offered `timedRuns`). */
  offersTimedRuns(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.timedRuns;
  }

  /** Post a message to a machine's daemon (w1946's timed runs); false when it is not connected. */
  postTo(machineId: string, msg: ToDaemon): boolean {
    const link = this.links.get(machineId);
    if (!link || link.ws.readyState !== 1) return false;
    link.ws.send(JSON.stringify(msg));
    return true;
  }

  /** Status, start, stop or restart the Unity editor of a machine's sandbox, on the machine (machine/unity.ts). */
  unity(machineId: string, action: 'status' | 'start' | 'stop' | 'restart' | 'clear_batch', force?: boolean, sandbox?: string, session?: string) {
    const m = this.require(machineId);
    if (!sandbox) throw new Error(MAIN_CLONE_NO_AGENTS);
    if (!this.isOnline(m.id)) throw new Error(`machine ${m.id} is offline`);
    // A daemon from before protocol 9 would start the sandbox's editor on an action it does not know.
    const proto = this.hellos.get(m.id)?.protocol ?? 0;
    if (action === 'clear_batch' && proto < BATCH_CLEAR_PROTOCOL) {
      this.checkOutdated();
      return Promise.reject(new Error(`${m.id}'s daemon speaks protocol ${proto} and cannot clear stuck batch builds (needs ${BATCH_CLEAR_PROTOCOL}): it is redeployed once no agent runs there. Ask your orchestrator to have a person end the build through the ops worker meanwhile.`));
    }
    // Never a sandbox field to a daemon that would ignore it and act on the main clone.
    const rec = (this.requireSandboxDaemon(m.id), this.requireSandbox(m.id, sandbox));
    if (rec.kind === 'light') return Promise.reject(new Error(LIGHT_NO_UNITY(`${m.id}/${rec.id}`)));
    const sb = rec.id;
    return new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.unityCalls.delete(id);
        reject(new Error(`machine ${m.id} did not answer the unity ${action} in 3 minutes (an old daemon? redeploy it with add_machine)`));
      }, 3 * 60_000);
      this.unityCalls.set(id, { resolve, reject, timer });
      try {
        this.post(m.id, { type: 'unity', id, action, force, sandbox: sb, ...(action === 'clear_batch' && session ? { session } : {}) });
      } catch (e) {
        clearTimeout(timer);
        this.unityCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  private readonly relocateCalls = new Map<string, { resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /**
   * Send a connected daemon to the portal at `url` (w466, docs/machines.md "Moving the portal"): it keeps the URL in its
   * daemon.json, drops this link and dials the new one, its agents running on (with machines.keepAgentsOnRestart their
   * runs are not this portal's to stop). The drop is on purpose: nothing is resumed here, and the offline watch leaves
   * it alone until it says hello here again (`relocatedTo`). Its record's portal_url stays this portal's address.
   */
  /**
   * relocate() each machine of `ids` (default: every connected one), one after the other; a failure is that machine's
   * outcome, not an error (relocate_machines, and a restart request's relocate at the cut-over, w499).
   */
  async relocateAll(rawUrl: string, ids?: string[]): Promise<{ machine: string; ok: boolean; note: string }[]> {
    const which = ids?.length ? ids.map((x) => x.trim().toLowerCase()) : this.list().filter((m) => this.isOnline(m.id)).map((m) => m.id);
    const out: { machine: string; ok: boolean; note: string }[] = [];
    for (const id of which) {
      try {
        out.push({ machine: id, ok: true, note: await this.relocate(id, rawUrl) });
      } catch (e) {
        out.push({ machine: id, ok: false, note: (e as Error).message });
      }
    }
    return out;
  }

  async relocate(machineId: string, rawUrl: string, timeoutMs = 20_000): Promise<string> {
    const m = this.require(machineId);
    refuseInDryRun(`relocating ${m.id}`);
    const url = rawUrl.trim().replace(/\/+$/, '');
    const bad = relocateProblem(url);
    if (bad) throw new Error(bad);
    if (!this.isOnline(m.id)) throw new Error(`${m.id} is offline: only a connected daemon can be relocated (or redeploy it with portal_url ${url})`);
    const p = this.protocolOf(m.id) ?? 0;
    if (p < RELOCATE_PROTOCOL) throw new Error(`${m.id}'s daemon speaks protocol ${p} and cannot relocate (needs ${RELOCATE_PROTOCOL}): let it be redeployed first`);
    await new Promise<void>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.relocateCalls.delete(id);
        reject(new Error(`${m.id} did not answer the relocate within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.relocateCalls.set(id, { resolve, reject, timer });
      try {
        this.post(m.id, { type: 'relocate', id, url });
      } catch (e) {
        clearTimeout(timer);
        this.relocateCalls.delete(id);
        reject(e as Error);
      }
    });
    // Its link drops in a moment, on purpose: no resume of what it runs, no redeploy while it is away.
    this.expectDrop(m.id, false);
    this.update(m.id, { relocatedTo: { url, at: new Date().toISOString() } });
    return `${m.id} took ${url} and is dialling it now; its agents run on. It falls back to this portal's URL too if ${url} has not answered after ${RELOCATE_FALLBACK_MINUTES} minutes.`;
  }

  /**
   * w4619: a switch or a save waits for its daemon's answer, and a daemon whose link drops cannot give it: its send() drops what
   * it says while the link is down (machine/daemon.ts send), and a restarted daemon (an update over its link) has forgotten
   * the call. On 2026-11-17 the dispatcher's switch_branch of m5/slot2 went out at 11:09:20 MST, m5's daemon was updated at
   * 11:09:28, and the call sat to its 10-minute timeout: the dispatcher's turn, and with it the capacity ping that named the
   * urgent w4609 as fitting biscuit/slot3 at 11:15, waited until 11:19. So the drop answers them at once, as unknown.
   */
  private failCallsOf(machineId: string, why: string) {
    // w5551: a Steam upload's daemon process ends with its daemon, so its job ends too.
    this.steamUploadLost?.(machineId, `the daemon on ${machineId} ${why}`);
    const calls = [
      ...[...this.switchCalls].map(([cid, c]) => ({ cid, c, map: this.switchCalls as Map<string, unknown>, what: 'branch switch' })),
      ...[...this.saveCalls].map(([cid, c]) => ({ cid, c, map: this.saveCalls as Map<string, unknown>, what: 'save of uncommitted work' })),
      ...[...this.rescueCalls].map(([cid, c]) => ({ cid, c, map: this.rescueCalls as Map<string, unknown>, what: 'move rescue' })),
    ].filter((x) => x.c.machine === machineId);
    for (const { cid, c, map, what } of calls) {
      clearTimeout(c.timer);
      map.delete(cid);
      console.warn(`machine ${machineId}: ${why} with a ${what} of ${c.sandbox} unanswered: answered it as unknown (w4619)`);
      c.reject(new Error(`machine ${machineId} ${why} before it answered the ${what} of ${c.sandbox}, so whether it ran is unknown: list_sandboxes shows its branch now; call it again if it did not (w4619).`));
    }
  }

  /** Why a sandbox branch on a machine must not be pushed now (Agents sets it: ciPushHold, w5068), or undefined. */
  pushHoldFor?: (machineId: string, branch: string) => string | undefined;

  private readonly switchCalls = new Map<string, { machine: string; sandbox: string; resolve: (r: { from: string; to: string; notes: string[] }) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /** Switch the branch of a machine sandbox, on the machine (server/switchBranch.ts). callerSessionId: the agent asking, which its daemon does not count as busy. */
  switchBranch(machineId: string, branch: string, createFrom?: string, sandbox?: string, callerSessionId?: string, githubToken?: string, seatSessionIds?: string[]) {
    if (!sandbox) return Promise.reject(new Error(MAIN_CLONE_NO_AGENTS));
    const rec = (this.requireSandboxDaemon(machineId), this.requireSandbox(machineId, sandbox));
    if (rec.kind === 'light') return Promise.reject(new Error(`${machineId}/${rec.id} is a light agent folder (w5924): it has no game checkout, so no branch to switch. Your repository is your own clone (in this folder or in $TMPDIR): switch branches there with git.`));
    const sb = rec.id;
    // w5068: the branch it leaves is not pushed while a worker on it waits on its pull request's CI (server/savePushHold.ts).
    const from = rec.git?.branch;
    const holdPush = from && from !== branch ? this.pushHoldFor?.(machineId, from) : undefined;
    return new Promise<{ from: string; to: string; notes: string[] }>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.switchCalls.delete(id);
        reject(new Error(`machine ${machineId} did not finish the switch in 10 minutes`));
      }, 10 * 60_000);
      this.switchCalls.set(id, { machine: machineId, sandbox: sb, resolve, reject, timer });
      try {
        this.post(machineId, { type: 'switch', id, branch, createFrom, sandbox: sb, ...(callerSessionId ? { callerSessionId } : {}), ...(githubToken ? { githubToken } : {}), ...(seatSessionIds?.length ? { seatSessionIds } : {}), ...(holdPush ? { holdPush } : {}) });
      } catch (e) {
        clearTimeout(timer);
        this.switchCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  private readonly liveCalls = new Map<string, { resolve: (text: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /** Whether a machine's daemon is online and streams its sandboxes' games for a live view (w1398: its hello offered `liveView`). */
  canLive(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.liveView;
  }

  /** Whether a machine's daemon closes a Live view's idle editor on request (w1746: its hello offered `liveIdleClose`). */
  canLiveIdleClose(machineId: string): boolean {
    return this.canLive(machineId) && !!this.hellos.get(machineId)?.liveIdleClose;
  }

  /** Whether a machine's daemon sets a Live view up again from its stage recipe (w1839: its hello offered `liveRestage`). */
  canLiveRestage(machineId: string): boolean {
    return this.canLive(machineId) && !!this.hellos.get(machineId)?.liveRestage;
  }

  /** Whether a machine's daemon writes a kept Live view knob into the sandbox's .mat (w1839: its hello offered `liveKeep`). */
  canLiveKeep(machineId: string): boolean {
    return this.canLive(machineId) && !!this.hellos.get(machineId)?.liveKeep;
  }

  /** A live view operation on a machine (w1398, docs/live-view.md): its answer text, or the daemon's reason as an error. */
  live(machineId: string, op: Omit<Extract<ToDaemon, { type: 'live' }>, 'type' | 'id'>, timeoutMs = 90_000): Promise<string> {
    if (!this.canLive(machineId)) return Promise.reject(new Error(`${machineId}'s daemon has no live view yet (it is offline, or needs a daemon update)`));
    return new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.liveCalls.delete(id);
        reject(new Error(`machine ${machineId} did not answer the live view's ${op.op} in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.liveCalls.set(id, { resolve, reject, timer });
      try {
        this.post(machineId, { type: 'live', id, ...op });
      } catch (e) {
        clearTimeout(timer);
        this.liveCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  private readonly saveCalls = new Map<string, { machine: string; sandbox: string; resolve: (r: SaveResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** Updates over the daemons' links (w1596, server/machineLink.ts): the portal's code as bundles, and the calls waiting. */
  bundles: UpdateBundles;
  /** w11146: a machine's one previous verified commit in the portal's own record (machineRollout.ts verifiedOf, set by agents.ts); unset: no rollback over the link. */
  previousVerified?: (id: string) => string | undefined;
  private readonly linkAcks = new PendingCalls<true>();
  private readonly linkReports = new PendingCalls<LinkUpdateReport>();
  private readonly linkControls = new PendingCalls<true>();

  /** Whether a machine's daemon is online and compacts an idle agent's conversation (w1469: its hello offered `compact`). */
  canCompact(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.compact;
  }

  /** Compact a live agent's conversation on its machine (w1469, the workers' automatic compaction): its daemon runs the /compact. */
  compactRemote(s: RemoteSession, focus: string, auto: AutoCompaction): string {
    if (!this.canCompact(s.info.machineId!)) throw new Error(`${s.info.machineId}'s daemon cannot compact a conversation yet`);
    this.post(s.info.machineId!, { type: 'compact', sessionId: s.info.id, focus, auto }, false);
    return 'Compacting the conversation on its machine.';
  }

  /**
   * w8946: child-daemon capability flags advertised by this machine's last hello, or undefined when offline.
   * Exposed in list_machines so operators and ops workers can verify rollout readiness directly.
   */
  childDaemonCapabilities(machineId: string): { childDaemons: boolean; fullProfileChild: boolean } | undefined {
    if (!this.isOnline(machineId)) return undefined;
    const h = this.hellos.get(machineId);
    return { childDaemons: !!h?.childDaemons, fullProfileChild: !!h?.fullProfileChild };
  }

  /** w11573: whether its daemon, online now, can disconnect a project without waiting for its workers. */
  projectForce(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.projectForce;
  }

  /** w11573: what `project`, being disconnected from the computer, still runs there; undefined while its daemon has not said. */
  projectLeaving(machineId: string, project: string): ProjectLeaving | undefined {
    return this.projectLeavings.get(machineId)?.get(project);
  }

  /** w11545: whether its daemon, online now, keeps a full-profile child's workers and its own apart on the root they share. */
  fullProfileShared(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.fullProfileShared;
  }

  /** w11880: whether its daemon, online now, supports multiple full-profile child daemons on one machine (own-root full children beside Final Factory's shared root). */
  multiFullProfile(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.multiFullProfile;
  }

  /**
   * w8913 S3: why the hub cannot assign this machine to a project now, or undefined: its daemon is online and its hello
   * offered `childDaemons` (a worker root install from S3 on).
   */
  childDaemonsRefusal(machineId: string, profile: 'light' | 'full' = 'light'): string | undefined {
    if (!this.store.machines.has(machineId)) return `no machine "${machineId}"`;
    if (!this.isOnline(machineId)) return `machine ${machineId} is offline: its daemon takes an assignment over its link`;
    if (!this.hellos.get(machineId)?.childDaemons) return `machine ${machineId}'s daemon does not run child daemons (a worker root install updated to S3 does)`;
    if (profile === 'full' && !this.hellos.get(machineId)?.fullProfileChild) return `machine ${machineId}'s daemon does not support full-profile child daemons yet (update it to H4 PR 6)`;
    return undefined;
  }

  /** w8913 S5a: whether a machine is enrolled here. */
  hasMachine(machineId: string): boolean {
    return this.store.machines.has(machineId);
  }

  /**
   * w8913 S5a: send a remote cell's secret to the machine that runs it now; why not, or undefined when sent. At each later
   * hello it is sent again (cellSecretsFor), so an offline machine gets it when it comes back.
   */
  sendCellSecret(machineId: string, project: string, secret: string): string | undefined {
    if (!this.store.machines.has(machineId)) return `no machine "${machineId}"`;
    if (!this.isOnline(machineId)) return `machine ${machineId} is offline: it gets the secret when its daemon links again`;
    if (!this.hellos.get(machineId)?.cellSecrets) return `machine ${machineId}'s daemon does not keep cell secrets (a worker root install updated to S5a does)`;
    this.links.get(machineId)?.ws.send(JSON.stringify({ type: 'cell_secret', project, secret } satisfies ToDaemon));
    return undefined;
  }

  /** Whether a machine's daemon is online and saves a sandbox's uncommitted work (w656: its hello offered `saveWork`). */
  canSaveWork(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.saveWork;
  }

  /** Commit and push a sandbox's uncommitted work on `branch`, on the machine (w656, server/saveWork.ts). */
  saveWork(machineId: string, sandbox: string, branch: string, message: string, githubToken?: string, holdPush?: string): Promise<SaveResult> {
    if (!this.canSaveWork(machineId)) return Promise.reject(new Error(`${machineId}'s daemon does not save uncommitted work yet (it needs a daemon update)`));
    return new Promise<SaveResult>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.saveCalls.delete(id);
        reject(new Error(`machine ${machineId} did not finish the save in 10 minutes`));
      }, 10 * 60_000);
      this.saveCalls.set(id, { machine: machineId, sandbox, resolve, reject, timer });
      try {
        this.post(machineId, { type: 'save_work', id, sandbox, branch, message, ...(githubToken ? { githubToken } : {}), ...(holdPush ? { holdPush } : {}) });
      } catch (e) {
        clearTimeout(timer);
        this.saveCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  private readonly rescueCalls = new Map<string, { machine: string; session: string; sandbox: string; resolve: (r: MoveRescueReport) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /** Whether a machine's daemon is online and runs the move rescue (w6998: its hello offered `moveRescue`). */
  canMoveRescue(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.moveRescue;
  }

  /**
   * Whether its daemon's "on" stage has the w7016 review's fixes (hello `moveRescueSave`; w6998, the second review M2). One
   * that has only the warn stage's code (PR #1661) is read at "warn", so "on" never runs code without them.
   */
  canMoveRescueSave(machineId: string): boolean {
    return this.canMoveRescue(machineId) && !!this.hellos.get(machineId)?.moveRescueSave;
  }

  /** The move rescue of worker `session` on the machine (w6998, machine/moveRescue.ts): what it found, and with `save` kept. */
  moveRescue(machineId: string, a: { session: string; request: string; sandbox?: string; branch?: string; save: boolean; githubToken?: string; maxBytes?: number }, timeoutMs = 5 * 60_000): Promise<MoveRescueReport> {
    if (!this.canMoveRescue(machineId)) return Promise.reject(new Error(`${machineId}'s daemon does not run the move rescue now (offline, or it needs a daemon update)`));
    return new Promise<MoveRescueReport>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.rescueCalls.delete(id);
        reject(new Error(`machine ${machineId} did not finish the move rescue in ${Math.round(timeoutMs / 60_000)} minutes`));
      }, timeoutMs);
      this.rescueCalls.set(id, { machine: machineId, session: a.session, sandbox: `${a.session}'s work`, resolve, reject, timer });
      try {
        this.post(machineId, { type: 'move_rescue', id, session: a.session, request: a.request, ...(a.sandbox ? { sandbox: a.sandbox } : {}), ...(a.branch ? { branch: a.branch } : {}), save: a.save, ...(a.githubToken ? { githubToken: a.githubToken } : {}), ...(a.maxBytes ? { maxBytes: a.maxBytes } : {}) });
      } catch (e) {
        clearTimeout(timer);
        this.rescueCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /** Whether a machine's daemon is online and runs the Steam check and upload (w5551: its hello offered `steamUpload`). */
  canSteamUpload(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.steamUpload;
  }

  /** Whether a machine's daemon installs steamcmd for steam_upload (w5640: its hello offered `steamInstall`). */
  canSteamInstall(machineId: string): boolean {
    return this.canSteamUpload(machineId) && !!this.hellos.get(machineId)?.steamInstall;
  }

  private readonly steamStartCalls = new Map<string, { machine: string; resolve: (text: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /** Whether a machine's daemon is online and starts its Steam client on a person's ask (w6727: its hello offered `steamStart`). */
  canSteamStart(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.steamStart;
  }

  /**
   * Start a Windows machine's installed Steam client in its desktop session (w6727, machine/steamStart.ts): the daemon's
   * answer text (already running, started), or its refusal or failure as an error. The message carries no path and no
   * arguments, only who asked; the daemon finds Steam from Steam's own install record.
   */
  steamStart(machineId: string, why: string, timeoutMs = 4 * 60_000): Promise<string> {
    if (!this.canSteamStart(machineId)) return Promise.reject(new Error(`${machineId}'s daemon cannot start Steam (it is offline, not a Windows machine, or needs a daemon update)`));
    return new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.steamStartCalls.delete(id);
        reject(new Error(`machine ${machineId} did not answer the Steam start in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.steamStartCalls.set(id, { machine: machineId, resolve, reject, timer });
      try {
        this.post(machineId, { type: 'steam_start', id, why: why.slice(0, 300) });
      } catch (e) {
        clearTimeout(timer);
        this.steamStartCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  private readonly runnerAdoptCalls = new Map<string, { machine: string; resolve: (text: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly claudeSmokeCalls = new Map<string, { machine: string; resolve: (r: ClaudeSmokeResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /** Whether a machine's daemon is online and runs a Claude Code smoke session on request (w10137: hello offered `claudeSmoke`). */
  canClaudeSmoke(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.claudeSmoke;
  }

  /**
   * Run a minimal 1-turn Claude Code smoke session on a connected machine daemon (w10137) to verify its active
   * Claude Code binary starts and resolves the requested model alias (default `'sonnet'`).
   */
  smokeClaude(machineId: string, o: { model?: string; token?: string; timeoutMs?: number } = {}): Promise<ClaudeSmokeResult> {
    if (!this.canClaudeSmoke(machineId)) return Promise.reject(new Error(`${machineId}'s daemon does not support claude_smoke (offline or predates w10137)`));
    // w11146: `timeoutMs` is the session's first try; the daemon asks the CLI its version before it, and tries again on a time-out.
    const sessionMs = Math.max(10_000, (o.timeoutMs ?? 75_000) - 5_000);
    const timeoutMs = claudeSmokeBudgetMs(sessionMs) + 5_000;
    return new Promise<ClaudeSmokeResult>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.claudeSmokeCalls.delete(id);
        reject(new Error(`machine ${machineId} did not answer claude_smoke within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.claudeSmokeCalls.set(id, { machine: machineId, resolve, reject, timer });
      try {
        this.post(machineId, {
          type: 'claude_smoke',
          id,
          ...(o.model ? { model: o.model } : {}),
          ...(o.token ? { token: o.token } : {}),
          timeoutMs: sessionMs,
        });
      } catch (e) {
        clearTimeout(timer);
        this.claudeSmokeCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /** Whether a machine's daemon is online and adopts a registered ffu runner on a person's ask (w7650: its hello offered `runnerAdopt`). */
  canRunnerAdopt(machineId: string): boolean {
    return this.isOnline(machineId) && !!this.hellos.get(machineId)?.runnerAdopt;
  }

  /**
   * Finish the install of an ffu runner a worker registered, at the daemon's integrity (w7650, machine/runnerAdopt.ts): the
   * daemon's answer, or its refusal or failure as an error. The message names only the runner; its folder, the installer
   * and the .env are the daemon's own. `githubToken`, the person's vault token, only reads the pinned installer when the
   * machine's gh cannot. A first install downloads the runner and a toolchain, so the wait is long.
   */
  runnerAdopt(machineId: string, name: string, why: string, githubToken?: string, timeoutMs = 35 * 60_000): Promise<string> {
    if (!this.canRunnerAdopt(machineId)) return Promise.reject(new Error(`${machineId}'s daemon does not adopt runners (it is offline, has no runner profile, or needs a daemon update)`));
    return new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.runnerAdoptCalls.delete(id);
        reject(new Error(`machine ${machineId} did not answer the runner adoption in ${Math.round(timeoutMs / 60_000)} min; its daemon log's "runner adopt:" line says how it ended, and asking again answers "already" once it runs`));
      }, timeoutMs);
      this.runnerAdoptCalls.set(id, { machine: machineId, resolve, reject, timer });
      try {
        this.post(machineId, { type: 'ffu_runner_adopt', id, name, why: why.slice(0, 300), ...(githubToken ? { githubToken } : {}) });
      } catch (e) {
        clearTimeout(timer);
        this.runnerAdoptCalls.delete(id);
        reject(e as Error);
      }
    });
  }

  /** Start a Steam check or upload on the machine (w5551); its word comes back through steamUploadReport. */
  steamUpload(machineId: string, msg: Extract<ToDaemon, { type: 'steam_upload' }>) {
    if (!this.canSteamUpload(machineId)) throw new Error(`${machineId}'s daemon does not run Steam uploads yet (it needs a daemon update)`);
    this.post(machineId, msg);
  }

  /** An image file from a machine's clone, sandboxes or standing-agent folders, or from that session's temp folder. */
  async readImage(machineId: string, file: string, sessionId?: string) {
    const r = await this.fsCall(machineId, { op: 'read', path: file, ...(sessionId ? { sessionId } : {}) });
    return safeImage({ mediaType: r.mediaType!, data: Buffer.from(r.data ?? '', 'base64') });
  }

  /** The machine's recent screenshots (see server/images.ts). */
  async listImages(machineId: string, dirs?: string[]) {
    return (await this.fsCall(machineId, { op: 'list', dirs })).files ?? [];
  }

  /** Call ids answered lately (w2422): a held call a daemon sends again after a dropped link is applied once. */
  private readonly answered = new AnsweredCalls<ToDaemon>();

  private async answer(id: string, msg: Extract<FromDaemon, { type: 'rpc' }>) {
    // eval_agy's answer is a sign-in, so it is not kept: the same call sent again is answered afresh (w11759).
    const reply = msg.method === 'eval_agy' ? await this.reply(id, msg) : await this.answered.once(`${id}:${msg.id}`, () => this.reply(id, msg));
    this.post(id, reply, false);
  }

  private async reply(id: string, msg: Extract<FromDaemon, { type: 'rpc' }>): Promise<ToDaemon> {
    let reply: ToDaemon;
    try {
      // w6998, the w7016 review M6: a move rescue's publish is answered on the strength of its own open move_rescue call to
      // this machine for this session, whether or not that session still runs (it has usually stopped, and has moved).
      const rc = msg.rescue && msg.method === 'publish_attachment' ? this.rescueCalls.get(msg.rescue) : undefined;
      const ri = rc && rc.machine === id && rc.session === msg.sessionId ? this.store.sessions.get(msg.sessionId) : undefined;
      if (ri && this.hooks?.rescuePublish) return { type: 'rpc_result', id: msg.id, ok: true, text: await this.hooks.rescuePublish(ri, this.require(id), msg.args) };
      const s = this.handle(msg.sessionId);
      if (!s || s.info.machineId !== id) throw new Error('unknown session');
      // w9813: the GitHub throttle's calls (a worker's gh shim, ff-pr, ff-runs), answered by the portal's one throttle.
      if (isGhRpcMethod(msg.method)) {
        if (!this.hooks?.ghRpc) throw new Error(`${msg.method} is not available on this portal`);
        return { type: 'rpc_result', id: msg.id, ok: true, text: await this.hooks.ghRpc(s.info, msg.method, msg.args) };
      }
      if (msg.method === 'pr_clash') {
        if (!this.hooks?.clashRpc) throw new Error('pr_clash is not available on this portal');
        return { type: 'rpc_result', id: msg.id, ok: true, text: await this.hooks.clashRpc(s.info, msg.args) };
      }
      if (msg.method === 'eval_agy') {
        if (!this.hooks?.evalAgy) throw new Error('eval_agy is not available on this portal');
        return { type: 'rpc_result', id: msg.id, ok: true, text: this.hooks.evalAgy(s.info, msg.args) };
      }
      const h = this.hooks?.handlersFor(s.info, this.require(id))[msg.method];
      if (!h) throw new Error(`${msg.method} is not available to this session`);
      reply = { type: 'rpc_result', id: msg.id, ok: true, text: await h(msg.args) };
    } catch (e) {
      reply = { type: 'rpc_result', id: msg.id, ok: false, text: (e as Error).message };
    }
    return reply;
  }
}

/** "45 min" or "3 h 20 min". */
export function minutesText(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

/** Whether an offline machine should be redeployed now, and why (undefined: not yet, or not at all). */
export function redeployDue(m: { status: string; deploying: boolean; liveAgents: number }, offlineMs: number, sinceLastTryMs: number): string | undefined {
  if (m.deploying || m.status === 'deploying' || m.liveAgents > 0) return undefined;
  if (offlineMs < 2 * 60_000) return undefined; // a daemon reconnects by itself within about a minute
  if (sinceLastTryMs < 30 * 60_000) return undefined;
  return `offline for ${Math.round(offlineMs / 60_000)} min`;
}

/**
 * Whether ssh reaches a host non-interactively (keys only, 10 s). The command is `exit 0`, which every default
 * shell runs (zsh, bash, cmd.exe, PowerShell); `true` is not a command in cmd.exe or PowerShell.
 */
export async function sshReachable(host: string): Promise<boolean> {
  const { run } = await import('./proc.ts');
  const r = await run('ssh', SSH_REACHABLE_ARGS(host), { timeoutMs: 20_000 });
  return r.code === 0;
}

export const SSH_REACHABLE_ARGS = (host: string) => ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, 'exit', '0'];

/** sshReachable with ssh's reason when it does not get in (its last line: host key, permission, timeout). */
export async function sshCheck(host: string): Promise<{ reachable: boolean; detail: string }> {
  const { run } = await import('./proc.ts');
  const r = await run('ssh', SSH_REACHABLE_ARGS(host), { timeoutMs: 20_000 });
  const last = `${r.stderr}`.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  return r.code === 0 ? { reachable: true, detail: 'ok' } : { reachable: false, detail: last || `ssh exited ${r.code}` };
}

/** Where a machine's daemon log is, for messages. */
export function daemonLogPath(platform: MachinePlatform | undefined, appDir?: string): string {
  if (platform === 'win32') return `${appDir ?? '%USERPROFILE%\\.ff-factory'}\\logs\\daemon.log (and daemon.err.log, supervisor.log)`;
  return `${appDir ?? '~/.ff-factory'}/logs/daemon.log`;
}

/**
 * A folder option as stored: trimmed, without a trailing slash, a Windows one (C:\... or C:/...) with backslashes.
 * Throws unless absolute. Exported for tests.
 */
export function machineDir(p: string | undefined, what: string): string | undefined {
  // Shared with the machine config's bounds (w7002), so the file's folders are checked and stored alike.
  return storedMachineDir(p, what);
}

/**
 * The folder options a deploy stores (add_machine): each given one checked and normalised (machineDir), "" back to the
 * default, an unset one kept from the previous deploy. Exported for tests.
 */
/** `p` under `from` put under `to` (either slash, Windows paths in any case); anything else unchanged. Exported for tests. */
export function rebaseUnder(p: string, from: string, to: string): string {
  const win = /^[A-Za-z]:|\\\\/.test(from);
  const k = (x: string) => (win ? x.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : x.replace(/\/+$/, ''));
  const f = k(from);
  const v = k(p);
  if (v !== f && !v.startsWith(f + (win ? '\\' : '/'))) return p;
  return to.replace(/[\\/]+$/, '') + p.replace(/[\\/]+$/, '').slice(f.length);
}

/** Two folder paths as one place (either slash, case-insensitive on Windows paths, no trailing slash). */
const samePoolPath = (a: string, b: string) => {
  const k = (p: string) => (/^[A-Za-z]:|\\\\/.test(p) ? p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : p.replace(/\/+$/, ''));
  return k(a) === k(b);
};

/**
 * What a worker root install's hello says about its folders (w513), onto its record. A root the record does not know
 * yet (a new install, or a migration from today's layout into a root) is the daemon's to say: its daemon folder, clone,
 * temp folder and sandbox folder replace the record's, and the record's limits stay. The same root again only fills
 * what the record lacks: add_machine and set_app_config stay in charge. Returns whether the pool's folder changed (the
 * portal then sends the daemon its pool settings again). Exported for tests.
 */
export function adoptLayout(m: Machine, layout: NonNullable<Extract<FromDaemon, { type: 'hello' }>['layout']>): boolean {
  const moved = m.root !== layout.root;
  const before = m.sandboxRoot;
  const oldRoot = m.root;
  // Moving from today's layout into a root (a migration): keep where it was, for a rollback.
  if (moved && !m.root) m.preRoot = { appDir: m.appDir, repoPath: m.repoPath, tempDir: m.tempDir, sandboxRoot: m.sandboxRoot, librarySeed: m.librarySeed };
  m.root = layout.root;
  // Whether its install has the portal's ssh (w4674): a daemon that does not say leaves what the record knew.
  if (layout.ssh === false) m.noSsh = true;
  else if (layout.ssh === true) delete m.noSsh;
  if (moved || !m.appDir) m.appDir = layout.appDir;
  if (moved || !m.repoPath) m.repoPath = layout.repoPath;
  if ((moved || !m.tempDir) && layout.tempDir) m.tempDir = layout.tempDir;
  const pool = layout.sandboxes;
  if (pool && (moved || !m.sandboxRoot)) {
    Object.assign(m, {
      sandboxRoot: pool.root,
      maxSandboxes: m.maxSandboxes ?? pool.maxSandboxes,
      maxAgentsPerSandbox: m.maxAgentsPerSandbox ?? pool.maxAgentsPerSandbox,
      maxUnity: m.maxUnity ?? pool.maxUnity,
      diskWarnGB: m.diskWarnGB ?? pool.diskWarnGB,
      diskCriticalGB: m.diskCriticalGB ?? pool.diskCriticalGB,
      agentLimit: m.agentLimit ?? pool.maxAgents,
      ...(pool.librarySeed && (moved || !m.librarySeed) ? { librarySeed: pool.librarySeed } : {}),
    });
    // A root that moved onto its Dev Drive (w1070) brings its seed's copy mode with it: a block clone there.
    if (moved && pool.librarySeedCopy) m.librarySeedCopy = pool.librarySeedCopy;
    pinAgentLimit(m);
  }
  // Protected paths in the old root are the same places in the new one (w1070), but for what stayed where it was: a root on its
  // Dev Drive keeps the daemon's folder in the old one (layout.appDir there).
  if (moved && oldRoot && m.protectedPaths?.length) m.protectedPaths = m.protectedPaths.map((p) => (rebaseUnder(p, layout.appDir, '') !== p ? p : rebaseUnder(p, oldRoot, layout.root)));
  // Its sandbox folder is its installer's too (add_machine refuses to change it on a root install, setRootSettings), so a daemon that now
  // reports another one has moved it: a Dev Drive (w900) puts the sandboxes on V:, and the record kept D:\\work\\ffw\\sandboxes, the
  // junction, which the portal then sent back in every welcome as the pool's root (w1038). The seed and how it is copied follow it
  // (the drive is where a block clone works); on a same-root hello with the same folder nothing changes, as before.
  if (!moved && pool && pool.root && m.sandboxRoot && !samePoolPath(pool.root, m.sandboxRoot)) {
    m.sandboxRoot = pool.root;
    if (pool.librarySeed) m.librarySeed = pool.librarySeed;
    else delete m.librarySeed;
    if (pool.librarySeedCopy) m.librarySeedCopy = pool.librarySeedCopy;
    else delete m.librarySeedCopy;
  }
  // Its sandbox count is its installer's, every time (w576): the installer also makes that many player-folder pairs
  // (players/slotK-0 and slotK-1) and their firewall rules, which the portal cannot.
  const recount = !!pool && m.maxSandboxes !== pool.maxSandboxes;
  if (pool && recount) m.maxSandboxes = pool.maxSandboxes;
  return m.sandboxRoot !== before || recount;
}

/**
 * A daemon without a root said hello to a record that has one: the migration into the root was rolled back, and the
 * old daemon runs again from its old folders. The record gets those back (kept by adoptLayout). Returns whether the
 * pool's folder changed. Exported for tests.
 */
export function leaveRoot(m: Machine): boolean {
  if (!m.root) return false;
  const before = m.sandboxRoot;
  const p = m.preRoot;
  delete m.root;
  delete m.preRoot;
  delete m.noSsh;
  if (p) Object.assign(m, { appDir: p.appDir, repoPath: p.repoPath, tempDir: p.tempDir, sandboxRoot: p.sandboxRoot, librarySeed: p.librarySeed });
  return m.sandboxRoot !== before;
}

/** The first free sandbox slot name, slot1..slot<max>, or undefined when all are taken (w513). Exported for tests. */
/** w5924: the unity tool's refusal in a light agent folder. */
export const LIGHT_NO_UNITY = (where: string) =>
  `${where} is a light agent folder (w5924): agent-only work has no game checkout and no Unity editor here. Work that needs an editor is game work (decide_work seat game) and goes in a game sandbox.`;

export function slotName(taken: string[], max: number): string | undefined {
  const used = new Set(taken.map((t) => t.toLowerCase()));
  for (let k = 1; k <= max; k++) if (!used.has(`slot${k}`)) return `slot${k}`;
  return undefined;
}

export function dirOptions(opts: MachineDirs, prev: MachineDirs | undefined): MachineDirs {
  const pick = (k: keyof MachineDirs, what: string) => (opts[k] === undefined ? prev?.[k] : machineDir(opts[k], what));
  const root = pick('root', 'root');
  return { ...(root !== undefined ? { root } : {}), appDir: pick('appDir', 'app_dir'), unityEditorRoot: pick('unityEditorRoot', 'unity_editor_root'), unityPath: pick('unityPath', 'unity_path'), tempDir: pick('tempDir', 'temp_dir'), sandboxRoot: pick('sandboxRoot', 'sandbox_root') };
}

/**
 * The machine whose clone, home or daemon folder (app_dir) holds `file` (the orchestrator's inline images), or undefined. A Windows
 * machine's paths compare case-insensitively with either slash; a Mac's exactly.
 */
export function machineForPath<M extends Pick<Machine, 'repoPath' | 'home' | 'platform' | 'appDir'> & { sandboxRoot?: string }>(file: string, machines: M[]): M | undefined {
  const win = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return machines.find((m) =>
    [m.repoPath, m.home, m.appDir, m.sandboxRoot].some((r) => {
      if (!r) return false;
      if (m.platform === 'win32') {
        if (!/^[a-z]:[\\/]/i.test(file)) return false;
        const f = win(file);
        const root = win(r);
        return f === root || f.startsWith(root + '/');
      }
      return file.startsWith('/') && (file === r || file.startsWith(r.replace(/\/+$/, '') + '/'));
    }),
  );
}

/** The commit a checkout is at, or undefined. */
function gitHead(dir: string): string | undefined {
  try {
    return gitExecFileSync(['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * How a daemon from another commit than this portal's differs, or undefined (w605: an update is available, nothing
 * else). info.daemon is the short hash machineDeploy or the installer stamped into machine/VERSION; unknown versions
 * count as current. Whether the two can work together is protocolProblem's call alone.
 */
/** Whether two commit ids (either may be abbreviated) name the same commit. */
export function sameCommit(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return !!x && !!y && (x.startsWith(y) || y.startsWith(x));
}

/**
 * What opens the first message of a process started on other FF Factory code than its last one (w1166): an update
 * carried its session over, so what it read earlier in the conversation (the branch to integrate into, a PR's base, a
 * rule) may be out of date; its system prompt and guard are the current ones now.
 */
export function updatedNote(was: string | undefined, now: string): string {
  return `[updated] FF Factory was updated since your last process started (it ran ${was ? was.slice(0, 7) : 'an older commit'}; this machine runs ${now.slice(0, 7)} now). Your process started again on the new code, in the same conversation, so your system prompt and the guard are the current ones. Where they differ from what you were told or read earlier in this conversation (the branch to integrate into, a PR's base, a rule), follow them. Then carry on.`;
}

export function daemonBehind(h: { daemon?: string }, portalHead: string | undefined): string | undefined {
  const d = h.daemon?.trim().toLowerCase();
  const p = portalHead?.trim().toLowerCase();
  if (!d || !p || !/^[0-9a-f]{7,40}$/.test(d)) return undefined;
  if (!p.startsWith(d) && !d.startsWith(p)) return `it runs ${d.slice(0, 9)}, this portal ${p.slice(0, 9)}`;
  return undefined;
}

const FENCE_STATES = new Set<WorkerFenceReport['state']>(['off', 'setting_up', 'on', 'failed']);
const INTEGRITY_LEVELS = new Set<AgentIntegrity>(['untrusted', 'low', 'medium', 'high', 'system']);
const FENCE_KINDS = new Set<NonNullable<WorkerFenceReport['kind']>>(['seatbelt', 'landlock', 'low']);

/** A daemon's worker_fence report, checked field by field (w5555); undefined when it is not one. */
export function fenceReportOf(raw: unknown): WorkerFenceReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!FENCE_STATES.has(r.state as WorkerFenceReport['state'])) return undefined;
  const out: WorkerFenceReport = { state: r.state as WorkerFenceReport['state'] };
  if (FENCE_KINDS.has(r.kind as NonNullable<WorkerFenceReport['kind']>)) out.kind = r.kind as WorkerFenceReport['kind'];
  if (typeof r.why === 'string' && r.why) out.why = r.why.slice(0, 600);
  if (typeof r.since === 'string' && !Number.isNaN(Date.parse(r.since))) out.since = r.since;
  // w6003: the level a Windows sandbox agent was measured at; an unknown word is no level.
  if (INTEGRITY_LEVELS.has(r.agentIntegrity as AgentIntegrity)) out.agentIntegrity = r.agentIntegrity as AgentIntegrity;
  if (typeof r.agentIntegrityWhy === 'string' && r.agentIntegrityWhy) out.agentIntegrityWhy = r.agentIntegrityWhy.slice(0, 300);
  if (typeof r.agentIntegrityAt === 'string' && !Number.isNaN(Date.parse(r.agentIntegrityAt))) out.agentIntegrityAt = r.agentIntegrityAt;
  return out;
}

/** w6513: one machine's mid-turn agents (MachineManager.liveCountsOf): per sandbox (undefined: standing agents), in any sandbox, and all. */
interface LiveCounts {
  total: number;
  inSandboxes: number;
  bySandbox: Map<string | undefined, number>;
  /** w11131: new workers whose first message is held in the send queue, not in the counts above. */
  held: number;
  heldBySandbox: Map<string | undefined, number>;
}
const NO_LIVE: LiveCounts = { total: 0, inSandboxes: 0, bySandbox: new Map(), held: 0, heldBySandbox: new Map() };
