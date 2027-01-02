// First (w5525): everything the portal prints reaches the journal redacted (server/journalRedact.ts).
import './journalRedactStart.ts';
// Then (w10982): the Node report the Claude SDK asks for with each query is built once, here.
import './reportStart.ts';
import type { LeavingRun } from '../machine/childAdmission.ts';
import { effectivePriority } from '../shared/effectivePriority.ts';
import { TerminalRise } from './terminalRise.ts';
import { readUsageHistory } from './usageHistoryStore.ts';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keepIdleConnections } from './httpKeepAlive.ts';
import { WebSocketServer, type WebSocket } from 'ws';
import { PROVIDER_ROLES, agentProviderFor, PRODUCT_NAME, brandName, configPath, isFinalFactoryInstall, isPortalOnlyHub, loadConfig, ownsGameCi, projectFeaturesOn, projectOf, projectView, machineActivityPause, machinePersonPlay, machineCleanupSettings, pruneRetiredConfig, retiredKeysLine, ROOT, warmAppOriginUrl } from './config.ts';
import { migrateConfig, readableConfigFiles, repairCellConfig, retireOldTokenFile, secretsDirOf } from './configMigration.ts';
import { PeerSplit, splitTime, splitWord, splitWorkers, type SplitWord } from './splitWorkers.ts';
import { Store, bus, emit } from './store.ts';
import { SessionManager, compactCommand, isMidTurn, resumesAnswered, resumesUnanswered, seedSdkCost, snapshotOf } from './sessions.ts';
import { BenchHolderWatch } from './benchHolders.ts';
import { BenchStopError } from './benchStop.ts';
import { TIMER_LIMITS } from './timers.ts';
import { Agents } from './agents.ts';
import { MachineSends } from './machineSends.ts';
import { MachineManager, agentCap, enrolledMachines, machineForPath, revokeMachineToken } from './machines.ts';
import { timedRunSize } from './timedAsk.ts';
import { LiveError, LiveHub } from './live.ts';
import { LIVE_IDLE_DEFAULT_MINUTES, LiveIdleCloser, liveIdleStatusLine } from './liveIdle.ts';
import { BenchWarner } from './benchWarnings.ts';
import { KEEP_CONVERSATIONS, ProviderManager, conversationQueryId, conversationView } from './providers.ts';
import { DevRequests } from './devRequests.ts';
import { MaxManager } from './max.ts';
import { IntakeManager } from './intake.ts';
import { BugThreadWatch } from './bugThreads.ts';
import { FfboxBugThreads } from './ffboxBugThreads.ts';
import { setAppConfig, setMachineAppConfigFields, toggleNightly } from './appConfig.ts';
import { KEEP_POLL_MS, takeKeepRequest } from './h4KeepSettings.ts';
import { LedgerSweep, slugOf } from './ledgerSweep.ts';
import { AutoDeploy, ghAutoDeploy, heldLine, sameCommit, type BatchPr } from './autoDeploy.ts';
import { ClaudeSdkUpdater } from './claudeSdkUpdater.ts';
import { vaultContext } from './vault.ts';
import { DEPLOY_NOTICE_LIMITS, DeployNotice, prsInRelease } from './deployNotice.ts';
import { run as runProc } from './proc.ts';
import { CiRunnersGithub, READ_EVERY_MS as CI_RUNNERS_READ_EVERY_MS } from './ciRunners.ts';
import { portalPrEvidence } from '../machine/evidenceGate.ts';
import { GithubStatus } from './githubStatus.ts';
import { readGamePr } from './gameReviewMerge.ts';
import { BlockerWatch, ghCompileVerdict, ghEvidenceRefusal, ghPrHealth } from './blockerWatch.ts';
import { MasterBatchWatch } from './masterBatch.ts';
import { withOtherLedgers } from './otherLedger.ts';
import { ScheduledRunsWatch } from './scheduledRuns.ts';
import { BatchReverts } from './batchRevert.ts';
import { RouteRequests } from './routeRequests.ts';
import { intakeSettings } from './intakeRules.ts';
import { FfuPostMergeWatch } from './ffuPostMerge.ts';
import { CELL_AGENTS_CALL, cellAgentLines, cellAgentRows, cellCardReview } from './cellAgents.ts';
import { TEST_HISTORY_CALL, cellTestHistoryAnswer, hubTestHistoryQuery, type TestHistoryQuery } from './testHistoryCell.ts';
import { LOCAL_RUN_BODY_MAX, LOCAL_RUN_CALL, cellLocalRunAnswer, dropOldMoveBackup, moveLocalRuns, noteLocalRunStart, recordLocalRun, sendLocalRun, type LocalRunAsk, type LocalRunsDeps } from './testHistoryLocal.ts';
import { TestHistory, FFU_REPO, repoNamed, queryTestHistory, recentPrGateTestFailures, recentTestPasses, trunkRunTestFailures, type QueryArgs } from './testHistory.ts';
import { buildScoreboard, deriveMainBreaks } from './ciMetrics.ts';
import { linuxGpuSince, readMainRun } from './linuxGpuRun.ts';
import { TestHistoryCi, testHistorySettings } from './testHistoryCi.ts';
import { CiMetricsCollector } from './ciMetricsCollect.ts';
import { CiMetricsDailyJob } from './ciMetricsDaily.ts';
import { ciFreshRecheckMaxOf } from './freshBeforeMerge.ts';
import { clashCheckOn } from './clashCheck.ts';
import { staleFilesOn } from './staleFiles.ts';
import { GateTuningJob } from './gateTuning.ts';
import { runWaitsMigration } from './waitsMigration.ts';
import { moveOne, runPortalLedgerMigration } from './w8945PortalLedger.ts';
import { nightlyDevChatText, parseNightlyReport } from './nightlyRules.ts';
import { postAsMax } from './ffboxPost.ts';
import { parseEscalation } from './escalationRules.ts';
import { benchText, holdReason } from './placement.ts';
import { groupIntake } from '../shared/intake.ts';
import { Notifier } from './notify.ts';
import { machineLoadLine, systemStats } from './system.ts';
import { Auth, HUB_PROJECT, type Grants } from './auth.ts';
import { standingControlRefusal } from './standing.ts';
import { ownPath } from './ownPath.ts';
import { HubNumbers, takeCellNumbers } from './portalNumbers.ts';
import { PROJECT_CAP, PROJECT_RESERVE, Projects, cellSecret, type CellTarget, type ProjectRecord } from './projects.ts';
import { assignRefusal, fullAssignmentsLine } from './projectAssign.ts';
import { CellRequests, cellStartView } from './cellRequests.ts';
import type { CellStartView } from '../shared/types.ts';
import { setPasswordPage } from './setPasswordPage.ts';
import { AGY_PAGE_PATH, agySignInPage } from './agySignInPage.ts';
import { Identity, asRequester } from './identity.ts';
import { routeMcp } from './mcp.ts';
import { IMAGE_TYPES, SOCKET_PING_MS, WORK_PRIORITIES, asWorkPriority, priorityIndex, type WorkPriority, type ImageInput, type NotifyPrefs, type AnswerRequest, type ReactRequest, type SendMessageRequest } from '../shared/types.ts';
import { isOpen } from './work.ts';
import { CHAT_TAIL } from '../shared/forMe.ts';
import { ChatRead, WaitingRead, decidedDelegations, forMe } from './forMePoll.ts';
import { listImages, MEDIA_TYPE, openVideo, parseRange, readImage, VIDEO_FILE } from './images.ts';
import { VideoPreviews } from './videoPreview.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { keepMessageImages } from './inlineImages.ts';
import { AttachmentError, AttachmentStore, downloadDisposition, machineAttachment, machineUploadHttp, pairPlayerIds, publicRef } from './attachments.ts';
import { TimedRuns } from './timedRuns.ts';
import { LabFixtures } from './labFixtures.ts';
import { ComputerFiles, startComputerFiles } from './computerFiles.ts';
import { BenchHoursStore } from './benchHoursStore.ts';
import { rememberLinkedProjects } from './secretGuard.ts';
import { REVIEW_DEFAULTS, ReviewStore, reviewHttp } from './review.ts';
import { ReportError, ReportStore, backfillAudienceOf, isReportKind } from './reports.ts';
import { HostHealthMonitor } from './hostHealth.ts';
import { PATH_HEALTH_FILE, PathHealthMonitor, filePathHealth } from './pathHealth.ts';
import { withDismissed } from '../shared/dismissals.ts';
import { quietChatOn } from '../shared/quietTurns.ts';
import { voiceText } from '../shared/replies.ts';
import { diskCriticalNotice, gatesOf } from '../shared/blockers.ts';
import { withOutsideText } from '../shared/outsideText.ts';
import { CELL_DOWN_FILE, CellDownAlert, type WatchedCell } from './cellDownAlert.ts';
import { NO_COMPUTERS_FILE, NoComputersAlert } from './noComputersAlert.ts';
import { CLOSED_PACKS_FILE, ClosedPacksAlert } from './closedPacks.ts';
import { UNIT_WATCHDOG_FILE, UnitWatchdogMonitor, fileUnitWatchdog } from './unitWatchdog.ts';
import { backupStatusLines } from './backupStatus.ts';
import { ActScope, NOT_YOURS, type ActPolicy } from '../shared/actAccess.ts';
import { checkObject, dataRecoveries, describeRecovery, readJsonDurable, SnapshotFile, writeFileDurable, writeJsonDurable } from './durable.ts';
import { DispatcherChatRefused, PermissionAnswerRefused } from './orchestrators.ts';
import { markedLegsLine } from './smallMark.ts';
import { OPS_LIMITS, OPS_PEOPLE, OPS_REFUSED } from './opsWorker.ts';
import { backupMemory, healMemory, MEMORY_TRASH_DAYS, memoryDirFor, memoryRootOf, pruneMemoryTrash } from './orchestratorMemory.ts';
import { deleteLogin, LOGIN_DELETE_DIR, serveLoginDeletes } from './loginDelete.ts';
import { goneProbeChats } from './probeChat.ts';
import { PROBE_STILLS_DIR, serveProbeStills } from './probeStills.ts';
import { addRemoteProject, serveProjectAdds } from './projectAdd.ts';
import { describeMemoryGit, memoryBranchOf, versionMemory } from './memoryGit.ts';
import { portalGitAccess } from './portalGit.ts';
import { DispatcherStop, stopMeters } from './dispatcherStop.ts';
import { ModelSwitches } from './modelSwitch.ts';
import { agentsOnLine, autoWorkerModel } from './workerModel.ts';
import { TokenSwitch, endedTurn, dispatcherMove, dispatcherRoom, dispatcherRoomFrom, dispatcherWait, orchestratorOut, type DispatcherAccount, type RateLimitInfo } from './tokenSwitch.ts';
import { accountSetupLines, addSecretEnv, addSecretValues, dispatcherPoolPerson, reserveLines, reserveWarnings, hostRoleOf, liveCounter, liveOnAccount, pinnedDispatcherEntry, reservedCredentials, shownRoles } from './secrets.ts';
import { dataSizes } from './dataSizes.ts';
import { logMemory } from './memoryLog.ts';
import { scrubAtStart } from './scrubSecrets.ts';
import { CliScrubber } from './cliScrub.ts';
import { cliProjectsDir } from './cliTranscript.ts';
import { capOf, capSource, clock, firstFree, NO_NUMBERS_YET, VAULT_NO_NUMBERS_YET, mainCapLines, outOfPool, poolBanner, poolLabel, poolKind, poolLimits, warningsForUser, type PoolLimits, type PoolView, withMainCaps } from './tokenPool.ts';
import { gatePool, gateServes, usagePoolOf, type GateFacts, type GatePoolToken, type GateWho } from './usageGate.ts';
import { githubAuthority, ownerOnlyRepoOf, portalRoleOf, ownerOnlyWhy, requestPeople } from './githubAuthority.ts';
import { LENT_KINDS, SUBSCRIPTION_KINDS, VAULT_FILE, VAULT_KINDS, VAULT_ROLES, Vault, githubPersonForWork, keySource, normalizeShare, poolPeopleFrom, servesPerson, setVaultContext, sharingChanges, takeOpenedKey, tokenPersonForWork, vaultStatusLine, type UpdateInput, type VaultKind, type VaultRole, type VaultShare } from './vault.ts';
import { vaultScopeOf } from '../shared/vaultScope.ts';
import { GeminiAccounts } from './geminiAccounts.ts';
import { AgyAccounts, AgySignIn, agySignInLine } from './agyAccounts.ts';
import { bothHolds, laterMark, limitHolds, MAIN_WORK, oldCellMark, ProjectLimits, USE_REPORT_MS, accountRef, useByHour, type ProjectUseReport } from './projectLimits.ts';
import { AgyCapWatch, type AgyCapReading } from './agyCap.ts';
import { CLAUDE_MODEL_CHOICES, GEMINI_MODEL_CHOICES, coordinatorGeminiModel } from './modelPrefs.ts';
import { MODEL_CATALOG, agyGeminiQuota, firstOfEngine, migrateModelSettings, modelListProblem, storedModelTiers, type AnyModelList } from '../shared/modelPriority.ts';
import { TrunkWatch } from './trunkWatch.ts';
import { CiQueueWatch } from './ciQueueWatch.ts';
import { GithubTokens, ghRunner, githubFromVault, githubPersonOf, githubTokens, githubVaultOnly, portalFromVault, setGithubTokens } from './githubTokens.ts';
import { setOwnGhEnv } from './ownGh.ts';
import { NEUTRAL_GIT_IDENTITY } from './publicGit.ts';
import { GithubApps } from './githubApps.ts';
import { startGhCallLog } from './ghBudget.ts';
import { startThrottleLog } from './ghThrottleHub.ts';
import { CiReadWatch, ciReadBanner, ciReadLine, repoSlug } from './ciReadHealth.ts';
import { GITHUB_REQUIRED_REPOS } from '../shared/githubRequirements.ts';
import { collectNetwork, loadOutsideWatchState, outsideWatchConfig, saveOutsideWatchState, watchedPortalUrl, watcherOf } from './outsideWatch.ts';
import { endMaybeGzip } from './compress.ts';
import { servePage, serveStatic, webBuild, type WebBrand } from './webStatic.ts';
import { whileCleaning } from './whileCleaning.ts';
import { MEDIA_FILE, placeholderSvg, removedMedia, removedText } from './mediaRetention.ts';
import { readRuns } from './h4Files.ts';
import { askCopy, EXCHANGE_MAX_BYTES, LARGE_FILES_CALL, LargeFiles, startLargeFiles, swapWords } from './largeFiles.ts';
import { retentionSettings } from './retention.ts';
import { appendCleanupLogOffLoop, staleAtFile, biggestConsumers, cleanupRules, hostCleanupEnv, neverDelete, planCleanup, sessionTempDir, staleUnityLibraries, tempFolderSession, volumeStat, type CleanupGuard } from './cleanup.ts';
import { fileKey, fileStamps, forgetKey } from './fileStamps.ts';
import { fileWrites } from './writeLane.ts';
import { checkoutPinMode } from './checkoutPin.ts';
import { HostWorkerTemps } from './hostWorkerTemps.ts';
import { procPlaces } from './procPlaces.ts';
import { realDeps as realUnityDeps } from '../machine/unity.ts';
import { cleanupPass, defaultNightlyRoots, planStaleOutput, staleContextOf, staleOutputSettings, hostSceneArchives, type StalePlace } from './staleOutput.ts';
import { TASK_NAME, checkElevation } from './elevation.ts';
import { Drainer, clearPendingRestart, describeUncleanStop, isBusy, mayRecoverUnclean, parseRestartRequest, readAlive, keepsDaemonAgents, survivesRestart, systemdSupervised, takePendingRestart, takeResumeFile, writeAlive, writePendingRestart, writeResumeFile, writeUpdateWanted, type RestartRequest } from './restart.ts';
import { UsageTracker, accountLines, agyPlanLines, buildAccounts, sessionSource } from './usage.ts';
import { appVersion, formatVersion, portalCommit, warmVersion } from './version.ts';
import { VoiceService } from './voice.ts';
import { startBaseRefresh } from './baseRefresh.ts';
import { DRY_RUN_BANNER, DRY_RUN_WHY, dryRun } from './dryRun.ts';
import { portalAddresses, portalPublicKey, portalSshMessage, portalSshMode, portalSshUnused, tailnetAddress, tailnetAddresses } from './machineSsh.ts';
import { machineSshHttp } from './machineSshHttp.ts';
import { tailscaleWhois } from './machineJoin.ts';
import { JOIN_PATHS, WINDOWS_INSTALLER_NAME, machineJoinHttp, windowsInstaller } from './machineJoinHttp.ts';
import { bundleServedLine, updateBundleFor } from './machineLink.ts';
import { issueMachineToken, MACHINE_ID } from './machineTokens.ts';
import { machineCredential, type CellMachineDeps } from './cellMachines.ts';
import { CellMachineUpdates, HubCellMachineUpdates } from './cellMachineUpdate.ts';
import { CellUpdater } from './cellUpdate.ts';
import { ROLLOUT_LIMITS } from './machineRollout.ts';
import { originOf, tailnetDeviceAddress, tailnetOnly, tailnetAddress as tailnetIp, useSignedReach } from './remoteChat.ts';
import { DEVICE_DECISION_PATH, OWNER_DEVICE_APPROVAL_DEFAULT } from './devices.ts';
import { syntheticRequest } from './portalAct.ts';
import { byTool, onPage } from './prefSource.ts';
import { clientAddress, configureClientAddress, directAddress, useSignedPeer } from './clientAddress.ts';
import { MID_TRANSFER_CHECK_MS, TailscalePathProbe, slowBundleReason, slowRunningReason } from './tailscalePath.ts';
import { checkMachineLink, isMachineLinkPath, machineLinkMode } from './machineLinkGate.ts';
import { CellProxy, FILE_CSP } from './cellProxy.ts';
import { checkCellProvider } from './cellProvider.ts';
import { H4Forward, hubMedia } from './h4Forward.ts';
import { voiceOpenWithoutProject } from './hubVoice.ts';
import { ClaudeLending, checkCellMachines, checkLentBody, lentFor } from './claudeLending.ts';
import {
  ACCOUNT_LEASE_TTL_MS,
  CellAccountBroker,
  CellAccountEvents,
  HubOccupancyTracker,
  checkHubAccountState,
  lentWeeklyCaps,
  mainCapsByName,
  checkUserPrefsBody,
  type HubAccountStatePayload,
  type HubUserPrefsPayload,
} from './accountBroker.ts';
import { PoolAsks } from './poolAsks.ts';
import { MAIN_PORTAL } from '../shared/poolChoices.ts';
import type { ProjectPoolPolicy } from './projects.ts';
import { cellProblem, changeOwnerMachines, inScope, profileNeeded, profileProblem, roomFor, takingProblem } from './ownerMachines.ts';
import { MasterRouter, sdkRouteModel } from './masterRouter.ts';
import { CardCritic, sdkCardCritic } from './cardCritic.ts';
import { PORTAL_ENTRY, PORTAL_ENTRY_NAME, quickRoute, type RouteProject } from '../shared/masterRoute.ts';
import { NoticeLog } from './cellNotices.ts';
import { PeerLedger } from './peerLedger.ts';
import { waitMark, type OnYou } from '../shared/waiting.ts';
import { remoteSnapshot, workerCardsOf } from '../shared/crossChatAsk.ts';
import { withCounts } from './tabCounts.ts';
import { CELL_SETTINGS_FILE, CellIdentity, cellInternal, checkCellSettings, type CellSettings } from './cellIdentity.ts';
import { askLine, checkAskBody, replyTo } from '../shared/projectAsk.ts';
import { checkRouteBody, routeFollowUpTo, routeReplyRead } from '../shared/projectRoute.ts';
import { movedChatNotice } from '../shared/movedChat.ts';
import { checkMasterReplyBody, masterFollowUpTo, masterReplySeq, masterReplyTo } from '../shared/masterMessage.ts';
import { accessView } from '../shared/portalAccess.ts';
import { ProjectAsks } from './projectAsk.ts';
import { ProjectRoutes, routeWordsVerified, routeWordsWrote, signWrote } from './projectRoute.ts';
import { MasterInbox, MasterOutbox, signPersonWordsProof, verifyPersonWordsProof } from './masterMessage.ts';
import { REFUSED_HEADER, type ToDaemon } from './machineProtocol.ts';
import { checkCellLogins, importCellLogins, loginImportLine, type LoginImport } from './cellLogins.ts';
import { MAX_DICTATION_SECONDS, MAX_TTS_CHARS, buildVoicePrompt, wavSeconds, type LiveStats, type SpeakRequest, type TranscribeRequest, type VocabularySource } from '../shared/voice.ts';
import type { UserRole, VaultClaudeState } from '../shared/types.ts';
import type { AccountUsage, AppState, CreateSandboxRequest, HostStatus, Machine, TokenWarning, PermissionDecisionRequest, Requester, ServerEvent, SessionInfo, StandingAgentInput, StartSessionRequest, SystemStats, LiveKnobRequest, PoolPerson, TranscriptEvent, WorkItem } from '../shared/types.ts';
import { slugify } from './sandboxes.ts';
import { SpendStore, buildReport } from './spend.ts';
import { QuotaCalibrationStore } from './quotaCalibration.ts';
import { backfillSpend, repairSpend } from './spendJobs.ts';
import type { SpendSummaryReply } from '../shared/spend.ts';
import { warmSearchIndex } from './search.ts';
import { configureAgentAccount } from './agentAccount.ts';
import { dataGuardSettings, footprint, guardLine, guardPause, gzipRatioCached, runDataGuard } from './dataGuard.ts';
import { MoveHolds } from './moveHold.ts';
import { markReturnedChats } from './returnedChats.ts';
import { cleanMediaTrouble, mediaTroubleLine } from '../shared/mediaTrouble.ts';
import { LoopWatch, PageBeat } from './loopWatch.ts';
import { PAGE_BACKLOG_BYTES, guardSocket } from './socketGuard.ts';
import { CpuSampler, PAGE_DEFLATE, probePool, timeNextDeflate } from './connectTiming.ts';
import { PageSockets, PAGE_MAX_PAYLOAD, fromThisMachine } from './pageSockets.ts';
import { PageOpenQueue } from './pageOpenQueue.ts';
import { costMark, costSince } from './placeCost.ts';
import { CellCensusStore, censusFor, checkCensus, labelOthers, mainDaemonFacts, type HubMachineFacts } from './machineCensus.ts';
import { noLoadTestsOf as censusNoLoadTests } from '../shared/workSettings.ts';
import { Turns } from '../shared/turns.ts';
import type { MachineStats, OtherProjectCount } from '../shared/types.ts';
import { pageNamedSessions, pageSession, pageSessions, PageSessionsCache, pageWork, SESSION_REVS_FILE, SessionRevs, sessionsPart, stateSizes } from './pageState.ts';
import { dropKeptParts, hashOf } from '../shared/pageParts.ts';
import { holdsOwnCopy } from '../shared/pageCache.ts';
import { portalSpawnMode, useSpawnThread } from './spawnThread.ts';
import { StallProfiler } from './stallProfile.ts';
import { drainOf, runnerStopHold } from './machineDrain.ts';

// The VM's vault key (w5506): the descriptor systemd opened for this service (OpenFile=), read and closed first, before this
// process starts anything that could inherit it.
const openedKey = takeOpenedKey();
const WEB = path.join(ROOT, 'web', 'dist');

/** This app's git HEAD as this process started, to tell the orchestrator what an update or restart changed. Read here, before the
 * first use of appVersion, portalCommit, and appOriginUrl, off the main thread (w11167, w11874). */
const [bootHead] = await Promise.all([warmVersion(), warmAppOriginUrl(), rememberLinkedProjects(process.env.CLAUDE_CONFIG_DIR)]);
readableConfigFiles(configPath()); // each orchestrator's start answers from this look

/** The server's version plus the web UI build it serves now (server/webStatic.ts): an open page reloads when that changes. */
const appNow = () => ({ ...appVersion(), web: webBuild(WEB) });

// w1078: config.json holds no secret, so the owners' orchestrators, the dispatcher and the ops worker may read it. Before it
// is read: the retired Claude account keys out (every Claude process runs on a vault token), FFBox's connector hash into the
// secrets folder, config.json as it was kept there, and its saved versions scrubbed. Once: a changed config is left as it is.
// Not a dry run's: its config is another portal's.
if (!dryRun()) {
  try {
    const m = migrateConfig(configPath(), secretsDirOf(configPath()));
    if (m.changes.length) console.warn(`config: changed config.json (w1078: every Claude process runs on a vault token; FFBox's connector hash is in the secrets folder): ${m.changes.join(', ')}; the file as it was is ${m.backup}`);
    if (m.scrubbed.length) console.warn(`config: took the secrets out of config.json's saved versions (w1078): ${m.scrubbed.join(', ')}`);
    for (const w of m.warnings) console.warn(`config: WARNING config.json ${w} looks like a credential (not shown): agents cannot read config.json until it is moved out (w1078)`);
  } catch (e) {
    console.error(`config: could not take the secrets out of config.json (w1078): ${(e as Error).message}. It stays closed to every agent until this works.`);
  }
}
// w11558: a cell split off the main portal inherited paths it cannot see, FFBox's connector hash among them.
if (!dryRun()) {
  try {
    const m = repairCellConfig(configPath(), secretsDirOf(configPath()));
    if (m.changes.length) console.warn(`config: took the main portal's paths out of this cell's config.json (w11558): ${m.changes.join(', ')}; the file as it was is ${m.backup}`);
    for (const w of m.warnings) console.warn(`config: WARNING ${w} (w11558)`);
  } catch (e) {
    console.error(`config: could not check this cell's config.json for the main portal's paths (w11558): ${(e as Error).message}`);
  }
}
const cfg = loadConfig();
/** The page's and the PWA's name on an install that is not Final Factory's (w15); Final Factory's serves the build's ("Ryding Factory", w9003). */
const webBrand: WebBrand | undefined = isFinalFactoryInstall(cfg) ? undefined : { title: brandName(cfg), short: projectOf(cfg).name };
// Keys the portal's own sandbox pool, editors and standing agents had (w510), which nothing reads: taken out of config.json
// at start (w852, Lothsahn: "Yes, remove unused config keys"; config.json.prev keeps the file as it was). A dry run's
// config is not its own to change, and one that cannot be written keeps them: named once, here and in system_status.
// A defaultBase naming the retired develop becomes origin/master in the file the same way, in the same write (w1518,
// lothsahn: "Yes, set defaultBase to origin/master now"); loadConfig already read it as the trunk (w1517).
if ((cfg.retiredKeys?.length || cfg.retiredBase || cfg.retiredModel) && !dryRun()) {
  try {
    const { keys: removed, base, model } = pruneRetiredConfig(configPath());
    if (removed.length) console.warn(`config: took ${removed.join(', ')} out of config.json, which nothing reads any more (w852; the file as it was is config.json.prev)`);
    if (base) console.warn(`config: changed config.json's "defaultBase" from "${base.from}", a retired branch, to "${base.to}" (w1518; the file as it was is config.json.prev)`);
    cfg.retiredKeys = (cfg.retiredKeys ?? []).filter((k) => !removed.includes(k));
    if (base) cfg.retiredBase = undefined;
    // w8744: the portal-wide default model is Auto; each person's own default (Settings, "Claude pool") overrides it.
    if (model) console.warn(`config: changed config.json's "defaultModel" from "${model.from}" to "auto" (w8744: the portal-wide default is Auto, which starts workers on Opus; each person's default model in Settings overrides it; the file as it was is config.json.prev)`);
    cfg.retiredModel = undefined;
  } catch (e) {
    console.warn(`config: could not take the retired keys or base out of config.json: ${(e as Error).message}`);
  }
}
const retiredKeys = retiredKeysLine(cfg.retiredKeys);
if (retiredKeys) console.warn(`config: ${retiredKeys}`);
if (cfg.retiredBase) console.warn(`config: ${cfg.retiredBase}`);
fs.mkdirSync(cfg.dataDir, { recursive: true });
// The dry run (server/dryRun.ts, change 17): this portal runs on a copy of another's data and acts on nothing outside.
const isDryRun = dryRun();
if (isDryRun) console.warn(`\n!!!!!!!! DRY RUN (FFSB_DRY_RUN=1). ${DRY_RUN_BANNER}\n`);
/**
 * w8913 (docs/multi-project.md §4.2, §4.8): this portal is a project's cell behind the hub (config cellMode). Every request
 * must come from the hub, signed (server/cellIdentity.ts); the host's services are off. Unset (the hub and every portal
 * today): undefined, and nothing below changes.
 */
const cellIdentity = cfg.cellMode ? new CellIdentity(cfg.cellMode, (u) => !!auth.userInfo(u)) : undefined;
/** The §4.8 services a cell did not start, named where each is skipped, for the start log (and the test that reads it). */
const offInCell: string[] = [];
/** True in every cell (hub-only services: outside watch, path health, unit watchdog, host health, voice auto-install, ops, rollout, AutoDeploy). */
const hubOnlySkips = (what: string): boolean => {
  if (!cfg.cellMode) return false;
  offInCell.push(what);
  return true;
};
/**
 * w8946 (H4): true when Final-Factory-style project features (Max, FFBox provider, intake, bug threads, lab fixtures,
 * batch reverts, master batch, ffu post-merge, CI test history, gate tuning) are off in this process: off in non-FF
 * cells and off on a portal-only hub, ON in the legacy hub and in the final-factory cell.
 */
const projectFeatureSkips = (what: string): boolean => {
  if (projectFeaturesOn(cfg)) return false;
  if (cfg.cellMode) offInCell.push(what);
  return true;
};
if (cfg.cellMode) console.log(`cell mode: this portal is the cell of the project "${cfg.cellMode.project}"; the hub is at ${cfg.cellMode.hubPeer} (docs/multi-project.md §4.2)`);

// First of all, before anything is started: never run elevated (server/elevation.ts). Everything this
// server starts inherits its token: the orchestrators' shells would have admin rights.
const elevation = await checkElevation(cfg.dataDir);
if (elevation === 'exit') {
  console.log(`Running elevated: handed off to the Limited ${TASK_NAME} task (scripts/restart.ps1 relaunches the app non-elevated). Exiting.`);
  process.exit(0);
}
const host: HostStatus = { elevated: elevation.elevated, elevatedWhy: elevation.why, ...(isDryRun ? { dryRun: DRY_RUN_BANNER } : {}) };
if (host.elevated) {
  console.error(
    `\n!!!!!!!! FF Factory is running WITH ADMINISTRATOR RIGHTS: every orchestrator shell inherits admin rights. ${host.elevatedWhy ?? ''}` +
      // From a shell without admin rights restart.ps1 cannot stop an elevated app (docs/restart.md, "Never elevated").
      `${host.elevatedWhy?.includes('Fix:') ? '' : ' Fix: right-click scripts\\restart.cmd > Run as administrator (or run scripts\\restart.ps1 from an administrator shell).'}\n`,
  );
}

// When the last server was last alive (its heartbeat), read before this one beats: after an unclean stop it
// dates the outage and tells a power cut (the machine booted since) from a server crash.
const lastAlive = readAlive(cfg.dataDir);
// w11167: from here on what the portal saves, and what it asks of its small files with every request, goes through threads of their
// own: a disk that hangs no longer holds its event loop. FF_WRITE_THREAD=off in its environment does both here again, as before.
if (process.env.FF_WRITE_THREAD !== 'off') {
  fileWrites.offLoop();
  fileStamps.watch();
}
writeAlive(cfg.dataDir);
setInterval(() => writeAlive(cfg.dataDir), 30_000);
// w10867: gh, git and the rest start from a helper process (a thread off Linux), not from this one: a fork of a process this big
// held the loop about 6 s of a busy minute. FF_SPAWN_THREAD=off in the portal's environment starts them here again, as before.
const spawnFrom = portalSpawnMode(process.env, process.platform, !!cfg.cellMode);
useSpawnThread(spawnFrom, (line) => console.warn(line));
console.log(`programs start from ${spawnFrom === 'process' ? 'a helper process' : spawnFrom ? 'a thread' : 'the main thread'} (w10867)`);
// A blocked event loop says so in the log, and /api/health carries the last minute's worst lag (w1377).
const loopWatch = new LoopWatch().start();
// A stall names the functions that held the loop, from V8's sampling profiler in this process (w2026, server/stallProfile.ts).
const stallProfiler = isDryRun ? undefined : new StallProfiler({ dataDir: cfg.dataDir, worstLagSince: (t) => loopWatch.worstLagSince(t), blocksSince: (t) => loopWatch.blocksSince(t) }).start();

const store = new Store(cfg.dataDir, { portalOnly: isPortalOnlyHub(cfg) });
// w11534: since H4 the portal's requests are here on the hub and Final Factory's in its cell; each looks up the other's by id.
if (isPortalOnlyHub(cfg)) store.peer = new PeerLedger('the Final Factory ledger');
else if (cfg.cellMode?.project === 'final-factory') store.peer = new PeerLedger("the portal's ledger");
// w11545: a worker of both sides is never judged finished here: its Final Factory requests are not in this portal's books.
if (isPortalOnlyHub(cfg)) store.split = splitWorkers(cfg.dataDir, (id) => store.work.has(id));
const peerSplit = cfg.cellMode?.project === 'final-factory' ? new PeerSplit(cfg.dataDir) : undefined;
if (peerSplit) store.split = peerSplit.part;
const splitAtNow = () => (peerSplit ? peerSplit.at() : splitTime(cfg.dataDir));
// w11603: while a project's move is not finished the data guard deletes nothing.
const moveHolds = new MoveHolds(cfg.dataDir, peerSplit?.at);
// w9226: quota history and calibration across Claude and Gemini plans (read-only on quotas, persisted to quota-history.json).
const quotaCalibration = new QuotaCalibrationStore(cfg.dataDir);
let defaultAgySignIn: ((role: import('../shared/spend.ts').SpendRole, person?: string) => string | undefined) | undefined;
// What each request costs (w859, docs/spend.md): fed by every transcript event, whether the session runs here or on a machine.
const spend = new SpendStore(cfg.dataDir, {
  work: () => store.work.values(),
  session: (id) => store.sessions.get(id),
  priorResults: (id) => store.countResults(id, 2),
  accountLabel: (i) => (i.account ? `account ${i.account}` : undefined),
  effortDefault: (role) => (role === 'worker' || role === 'standing' ? cfg.worker.effort : role === 'ops' ? OPS_LIMITS.effort : cfg.orchestrator.effort),
  defaultProject: projectOf(cfg).name,
  defaultAgySignIn: (role, person) => defaultAgySignIn?.(role, person),
});
// w11826: price existing recorded zero-USD Gemini token records in spend.json at official Gemini API list rates (once, fast in-memory).
const pricedGem = spend.repriceGemini();
if (pricedGem.sessions || pricedGem.requests) console.log(`spend: priced ${pricedGem.sessions} Gemini session(s) and ${pricedGem.requests} request(s) ($${pricedGem.usd.toFixed(2)} at API list rates, w11826)`);
// And each person's open ask_person questions, the cards of their Waiting on input tab (w1868), once the orchestrators exist.
let observeAsk: ((sid: string, e: TranscriptEvent) => void) | undefined;
store.onEvent = (sid, e) => {
  spend.observe(sid, e);
  observeAsk?.(sid, e);
};
// Sessions from before w1161 learn the CLI's own total at their last result, so their next resume is not counted twice.
if (seedSdkCost(store.sessions.values(), (id) => spend.session(id)?.lastCost)) store.save();
// The orchestrators' memory (Claude Code writes it, so it cannot be written crash-safe): a file a crash damaged gets its
// newest good backup back, and a backup is taken every 10 minutes when something changed (server/orchestratorMemory.ts).
const memoryRoot = memoryRootOf(cfg);
// When the memory root is a git repository of its own, each backup pass also commits what changed and pushes it, to a
// private remote only (server/memoryGit.ts; docs/orchestrators.md, "Memory in a private repository").
let lastMemoryGit = '';
const versionMemoryNow = () => {
  // A dry run pushes nothing: the memory's remote is the real portal's.
  if (isDryRun) return;
  // w10192: orchestrator memory backups belong to no single person; use the neutral noreply identity rather than a person's.
  // w11565: a cell's account has no GitHub login: it asks and pushes with its vault's token, on a branch of its own. The
  // first pass can come before the vault is open: the next one, ten minutes on, does it.
  if (cfg.cellMode && !githubTokens()) return;
  // w11633: the main portal does too where its calls use the vault. While machines.githubVaultOnly is off, a push the vault's
  // token could not make (the memory's repository may not be one it was given) is made again on the portal's own login.
  const vaulted = portalFromVault(cfg) && !!githubTokens();
  const identity = { ...NEUTRAL_GIT_IDENTITY };
  const access = { ...(vaulted ? { gh: ghRunner(undefined, 'the orchestrator memory'), access: (url: string) => portalGitAccess(url) } : {}), ...(cfg.cellMode ? { branch: memoryBranchOf(cfg) } : {}) };
  void versionMemory(memoryRoot, { identity, ...access })
    .then((r) => (r.state === 'committed' && vaulted && !cfg.cellMode && githubTokens()!.ownLogin('the orchestrator memory push') ? versionMemory(memoryRoot, { identity }) : r))
    .then((r) => {
      const line = describeMemoryGit(r);
      // A push that keeps failing says so once, not every ten minutes.
      if (line && (r.state === 'pushed' || line !== lastMemoryGit)) console[r.state === 'pushed' ? 'log' : 'warn'](line);
      lastMemoryGit = line ?? '';
    })
    .catch((e) => console.warn(`orchestrator memory versioning failed: ${(e as Error).message}`));
};
const guardMemory = (what: 'heal' | 'backup') => {
  if (what === 'heal') {
    try {
      healMemory(memoryRoot);
    } catch (e) {
      console.warn(`orchestrator memory heal failed: ${(e as Error).message}`);
    }
    return;
  }
  // Off the event loop (w2044): the copy, its fsyncs and the trash pass are asynchronous; versioning follows the copy.
  void (async () => {
    await backupMemory(memoryRoot);
    // Deleted memory files (delete_memory, w1748) are kept 30 days in <root>.backup/trash.
    const pruned = await pruneMemoryTrash(memoryRoot);
    if (pruned) console.log(`orchestrator memory: removed ${pruned} deleted file(s) older than ${MEMORY_TRASH_DAYS} days from the trash`);
    versionMemoryNow();
  })().catch((e) => console.warn(`orchestrator memory backup failed: ${(e as Error).message}`));
};
guardMemory('heal');
guardMemory('backup');
setInterval(() => guardMemory('backup'), 10 * 60_000).unref();
// The token vault (docs/vault.md, w512): data/vault.json, sealed with a key outside data/. Loaded first, so redaction knows
// its values (registerSecretValues) before any transcript is written or scrubbed.
// systemd's credentials folder (LoadCredential, before w5506) is kept here and taken out of the environment every agent inherits.
const credentialsDir = process.env.CREDENTIALS_DIRECTORY;
delete process.env.CREDENTIALS_DIRECTORY;
// The portal's own secrets in its environment (w1688: a password, a bot token, a key), masked by value like the vault's.
addSecretEnv(process.env);
const vault = new Vault({ file: path.join(cfg.dataDir, VAULT_FILE), key: () => openedKey ?? keySource(cfg, { CREDENTIALS_DIRECTORY: credentialsDir }), onValues: addSecretValues });
// Where the key came from, never the key (deploy/vm/test/ci-vm-e2e.sh reads this line).
if (openedKey) console.log(`vault key: ${openedKey.key ? `from ${openedKey.file}` : `not loaded: ${openedKey.why}`}`);
// The vault's GitHub tokens (w868, docs/vault.md section 13): the portal's gh reads per person, and each token's health.
// The vault's GitHub Apps (w1519, docs/github-apps.md): installation tokens for the repositories an allowed account installed
// them on (a modder's private repositories); started once the machines are there, which get the tokens.
const githubApps = new GithubApps({ vault: () => vault, log: (line) => console.warn(line), report: (title, body) => hostNotice(title, body), secret: (v) => addSecretValues([v]), onTokens: () => machines.pushGhAppTokens() });
const github = new GithubTokens({ vault: () => vault, cfg, repos: () => cfg.vault?.githubRepos ?? GITHUB_REQUIRED_REPOS, payer: () => identity.systemPayer().userId, apps: githubApps, log: (line) => console.warn(line), report: (title, body) => hostNotice(title, body) });
setGithubTokens(github);
github.start();
// w8013: the vault's Gemini credentials, checked once a day with one tiny call; no run is given one yet.
const gemini = new GeminiAccounts({ vault: () => vault, log: (line) => console.warn(line) }).start();
// w10805: hub-authoritative account broker state (on cells: last-known hub lease + event outbox; on hub: cross-cell live occupancy).
/**
 * w11810: what one project may use of one account (server/projectLimits.ts). The main portal counts and decides; a project
 * portal obeys what it was last sent (CellAccountBroker.limitHeld). Set below, once the vault and the projects are there.
 */
let projectLimits: ProjectLimits | undefined;
const cellAccountBroker = cfg.cellMode ? new CellAccountBroker(cfg.dataDir) : undefined;
const cellAccountEvents = cfg.cellMode ? new CellAccountEvents() : undefined;
/** w11736: Account pool changes made in this project, until the main portal answers them. */
const poolAsks = cfg.cellMode ? new PoolAsks() : undefined;
const hubOccupancy = !cfg.cellMode ? new HubOccupancyTracker() : undefined;
// w8013: Antigravity CLI sign-ins (a person's Google account on agy, made on the vault page), read as often as the Claude accounts (w9097).
// w9100: the Gemini model of a person's agy run that names none: the first Gemini model of their Workers list.
const agyDeps = {
  dataDir: cfg.dataDir,
  vault: () => vault,
  log: (line: string) => console.warn(line),
  geminiModelFor: (owner: string | undefined) => firstOfEngine(storedModelTiers(store.settings.modelLists ?? migrateModelSettings(store.settings), owner, 'worker'), 'agy'),
  changed: () => {
    pushAntigravity();
    void cellProxy?.pushAll();
  },
  checkEveryMs: () => usage.intervalMs,
  // w10805: on a cell with an active hub lease, never run `agy usage` / Google OAuth refresh on hub-managed sign-ins.
  skipCheck: (entry: { fromHub?: unknown }) => !!cellAccountBroker?.isLeaseActive() && !!entry.fromHub,
  onQuota: (s: { at: string; name: string; fingerprint: string; weeklyPct?: number; weeklyResetsAt?: string; fiveHourPct?: number; fiveHourResetsAt?: string }) => {
    quotaCalibration.recordSample({
      at: s.at,
      account: s.name,
      aliases: [`agy:${s.fingerprint}`, `account agy:${s.fingerprint}`],
      provider: 'gemini',
      weeklyPct: s.weeklyPct,
      weeklyResetsAt: s.weeklyResetsAt,
      fiveHourPct: s.fiveHourPct,
      fiveHourResetsAt: s.fiveHourResetsAt,
    });
  },
};
const agyAccounts = new AgyAccounts(agyDeps);
defaultAgySignIn = (role, person) => {
  const pin = role === 'dispatcher' || role === 'personal' ? cfg.orchestrator.agySignIn : undefined;
  if (pin) {
    const got = vault.agyForPin?.(pin);
    if (got) return `Antigravity sign-in ${got.entry.name}`;
  }
  if (person) {
    const got = vault.agyFor?.(person);
    if (got) return `Antigravity sign-in ${got.entry.name}`;
  }
  const list = agyAccounts.list();
  return list.length === 1 ? `Antigravity sign-in ${list[0].name}` : undefined;
};
if (!isDryRun) agyAccounts.start();
/**
 * w9491: the portal's cap on each Antigravity sign-in's weekly Gemini quota (server/agyCap.ts, config agyCap): its reading is
 * the last good `agy usage` check of this process, else the last quota sample kept on disk (quota-history.json), so a restart
 * starts from what was read before it.
 */
const agyCapReading = (name: string): AgyCapReading | undefined => {
  const h = agyAccounts.list().find((x) => x.name === name);
  const w = h?.quota?.find((g) => /gemini/i.test(g.group) && g.weekly)?.weekly;
  if (h?.checkedAt && w) return { weeklyPct: w.percent, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}), atMs: h.checkedAt };
  const s = quotaCalibration.latestFor(name);
  const at = s ? Date.parse(s.at) : NaN;
  return s && s.weeklyPct !== undefined && Number.isFinite(at) ? { weeklyPct: s.weeklyPct, ...(s.weeklyResetsAt ? { resetsAt: s.weeklyResetsAt } : {}), atMs: at } : undefined;
};
const agyCap = new AgyCapWatch({
  cfg: () => cfg.agyCap,
  signIns: () => agyAccounts.list().map((h) => h.name),
  reading: agyCapReading,
  recheck: () => void agyAccounts.tick(true),
  log: (line) => console.log(line),
  // One line in the All projects chat of the sign-in's owner (else the system payer), shown without waking its orchestrator.
  notify: (name, text) => {
    // w10805: on a cell with an active hub lease, the hub owns agyCap alerts (avoid duplicate notifications).
    if (cellAccountBroker?.isLeaseActive()) return;
    const owner = agyAccounts.list().find((x) => x.name === name)?.owner ?? identity.systemPayer().userId;
    const u = identity.get(owner);
    const to = agents.orchestrators.personalFor(u ? asRequester(u) : identity.systemPayer(), true);
    if (!sessions.deliverDisplayOnly(to.info.id, text, text.slice(0, 200))) sessions.send(to.info.id, text, 'system');
  },
});
if (!isDryRun) agyCap.start();
const agySignIn = new AgySignIn(agyAccounts, agyDeps);
// w8912: a portal whose config runs a role on agy (agentProvider) puts its pinned agy in place at the start, for the portal-side
// sessions (orchestrators, the dispatcher, the orchestration worker); machines run their own (machine/sharedCaches.ts pinnedAgy).
// w8996: and so does one whose coordinators run on Gemini (config orchestrator.gemini), also when that is set later: the 30-second
// account check asks again (portalAgyWanted), and a failed download is tried again there.
let portalAgy: string | undefined = process.env.FF_AGY_PATH || undefined;
let portalAgyGetting = false;
// w9100: and one with any Antigravity sign-in, since chat lists (Auto's included) and the dispatcher's may pick Gemini.
const portalAgyWanted = () => !isDryRun && (PROVIDER_ROLES.some((r) => agentProviderFor(cfg, r) === 'agy') || !!coordinatorGeminiModel(cfg.orchestrator.gemini) || agyAccounts.list().length > 0);
const ensurePortalAgy = () => {
  if (portalAgy || portalAgyGetting || !portalAgyWanted()) return;
  portalAgyGetting = true;
  void agyAccounts.runner.agy().then(
    (p) => ((portalAgy = p), (portalAgyGetting = false)),
    (e) => {
      portalAgyGetting = false;
      console.warn(`agy: this portal's Antigravity CLI is not in place, so its agy sessions cannot start: ${(e as Error)?.message ?? e}`);
    },
  );
};
ensurePortalAgy();
// w3758: the portal's gh calls by caller, with the token's budget beside them, every 15 minutes (server/ghBudget.ts).
startGhCallLog(ghRunner(undefined, 'the rate limit read'));
// w9813: what the GitHub throttle held back, by account and lane, every 15 minutes (docs/github-throttle.md).
startThrottleLog();
// w5888: what a start can put off waits until the coordinators resumed after a restart have answered (their first turns waited
// 2-5 min while these chores held the VM's two vCPUs, measured 2026-11-26), from 30 s after the start (the resumes are asked
// for at 2 s) and never more than 5 min.
const startedAt = Date.now();
const afterResumes: Promise<void> = new Promise<void>((r) => setTimeout(r, 30_000).unref())
  .then(() => resumesAnswered(5 * 60_000))
  .then((all) => console.log(`start: ${all ? 'the resumed agents answered' : `${resumesUnanswered()} resumed agent(s) not answered yet`} ${((Date.now() - startedAt) / 1000).toFixed(0)} s after the start; the put-off chores run now (w5888)`));
// Records and files written before their store redacted, or before a token shape was known (w1584): masked at start, once
// per scrub version for the whole data folder (server/scrubSecrets.ts). Paths and counts only in the log.
setTimeout(async () => {
  void dataSizes(cfg.dataDir).then((line) => console.log(`data: ${line}`), () => {}); // w11540: before the jobs that read them
  // w5613: both halves yield to the event loop (the records in slices, the files on their own thread).
  const held = await store.scrubSecrets().catch((e: NodeJS.ErrnoException) => (console.warn(`secrets: the held records' scrub failed (${e?.code ?? e?.name ?? 'error'})`), 0));
  if (held) console.log(`secrets: redacted ${held} secret(s) in the sessions and work items held`);
  void scrubAtStart(cfg.dataDir, (line) => console.log(`secrets: ${line}`));
  // The orchestrators' own Claude Code transcripts on this host (w1688), masked in place as they are written; the first pass
  // looks through every one of them for the values known now, once the resumes have answered (w5888).
  if (process.env.FF_CLI_SCRUB !== 'off') new CliScrubber({ root: cliProjectsDir(), log: (line) => console.log(line), thread: true }).start({ backScanAfter: afterResumes });
}, 5000);
const sessions = new SessionManager(cfg, store);
sessions.keepTranscript = (id) => {
  // w11647: transcript text is kept with no time limit, whoever's chat it was, unless a person switched deleting on.
  const guard = dataGuardSettings(cfg);
  if (!guard.deleteChats) return true;
  // A removed chat (an orchestrator's or the ops worker's) goes with its session; a worker's stays while its request's numbers are looked at.
  const role = spend.session(id)?.role;
  if (role === 'dispatcher' || role === 'personal' || role === 'ops') return false;
  // The guard deletes it at its first pass past the retention (w11603: only it knows a move's pause, records what went and keeps
  // the pictures still named). One the spend record does not know goes now, unless nothing may be deleted.
  return spend.protectedUntil(id, guard.retainDays) !== undefined || !!guardPause(guard, moveHolds.now(guard.movePauseDays));
};
const machines = new MachineManager(cfg, store, sessions);
// GitHub App tokens go to the machines whose runs use vault GitHub tokens (machines.githubFromVault), granted by the app's entry.
machines.ghAppTokensFor = (id) => (githubFromVault(cfg, id) ? githubApps.forMachine(id) : []);
// Each daemon's own git and gh run on a vault token (w11633): at its hello, when the vault changes, and within a minute of a
// setting or a token's health changing. Nothing is sent where nothing changed.
machines.ownGithubFor = (id) => ({ ...github.daemonToken(id), vaultOnly: githubVaultOnly(cfg, id) });
setInterval(() => machines.pushOwnGithub(), 60_000).unref();
setOwnGhEnv((what) => github.ownGhEnv(what));
githubApps.start();
// The machines' host keys, pinned from their records (w568): a rebuilt or moved portal writes them again.
if (!dryRun()) machines.pinHostKeys();
// Files people attach to messages (docs/attachments.md): stored by SHA-256, never opened; old ones go by retention.
const attachments = new AttachmentStore(cfg.dataDir, () => cfg.attachments);
machines.attachments = attachments;
const pruneAttachments = async () => {
  // w11651: never beside another that deletes these files; the next hour's pass does it.
  try {
    const turn = await whileCleaning(cfg.dataDir, "attachments' retention", () => attachments.pruneSoon());
    if ('held' in turn) return console.log(`attachments: retention skipped, ${turn.held} is deleting files`);
    const r = turn.done;
    if (r.records || r.blobs || r.partials) console.log(`attachments: retention removed ${r.records} record(s), ${r.blobs} stored file(s), ${r.partials} unfinished upload(s)`);
  } catch (e) {
    console.warn(`attachments: retention failed: ${(e as Error).message}`);
  }
};
setTimeout(pruneAttachments, 60_000).unref();
setInterval(pruneAttachments, 60 * 60_000).unref();
// w11564, w11874: files `fffctl migrate-h4 copy-files` left for this store while it runs (re-entrancy guarded so slow-disk ticks cannot stack).
let takingImports = false;
setInterval(() => {
  if (takingImports) return;
  takingImports = true;
  void attachments.takeImports().finally(() => (takingImports = false));
}, 60_000).unref();
// Its two settings, changed here so that they hold at once (server/h4KeepSettings.ts, async with re-entrancy guard, w11874).
if (!isDryRun) {
  let keepingSettings = false;
  setInterval(() => {
    if (keepingSettings) return;
    keepingSettings = true;
    void takeKeepRequest(cfg.dataDir, (key, v) => void setAppConfig(configPath(), cfg, key, v)).finally(() => (keepingSettings = false));
  }, KEEP_POLL_MS).unref();
}
// FFBox, through the connector it runs (docs/ffbox-integration.md): read-only reports, off by default.
const providers = new ProviderManager(cfg);
// Max, the Discord bot agents post as (docs/max.md): their ffdiscord calls, the token's health, a read-only inbound.
const max = new MaxManager(cfg, {
  session: (id) => store.sessions.get(id),
  standingName: (id) => store.standing.get(id)?.name,
});
// w8913/w8946: Max and FFBox provider run only where project features are on (legacy hub or final-factory cell).
if (!projectFeatureSkips('Max')) max.start();
if (!projectFeaturesOn(cfg) && cfg.cellMode) offInCell.push('FFBox provider');
machines.maxEvent = (machineId, line) => max.ingestLine(line, machineId);
// A daemon that has not come back 2 minutes after a restart (or a drop) while ssh reaches its Mac is redeployed.
// The machines' own Unity watch: tell the orchestrator and the user, and the machine's agents after a restart.
// w9223: route harness notices through orchestrators.toDispatcher once `agents` exists so auto-dispatch shadow/live filtering applies uniformly.
let sendDispatcherNotice = (line: string) => {
  const orch = store.orchestratorId;
  if (orch) {
    try {
      sessions.send(orch, line, 'system');
    } catch {
      // no orchestrator right now
    }
  }
};
machines.unityEvent = (machineId, text, restarted, sandbox) => {
  console.log(`[unity] machine ${machineId}: ${text}`);
  notifier.host(`Unity on ${machineId}${sandbox ? `/${sandbox}` : ''}${restarted ? ' restarted' : ''}`, text);
  sendDispatcherNotice(withOutsideText(`[unity] machine ${machineId}:`, { kind: 'computer', id: machineId }, text));
  if (!restarted) return;
  const recent = Date.now() - 30 * 60_000;
  for (const s of store.sessions.values()) {
    // Only the agents of that editor's sandbox (workers run in sandboxes only, w536).
    if (s.machineId !== machineId || s.kind === 'standing' || s.machineSandbox !== sandbox || s.stoppedOnPurpose) continue;
    if (!['running', 'starting', 'waiting_permission'].includes(s.status) && Date.parse(s.lastActivityAt) < recent) continue;
    try {
      sessions.send(
        s.id,
        withOutsideText(
          `Unity ${sandbox ? `of your sandbox (${sandbox})` : 'on this machine'} was restarted automatically at ${new Date().toLocaleTimeString()}. Re-pin it (mcpforunity://instances, then set_active_instance) once its bridge is up, and continue where you left off.`,
          { kind: 'computer', id: machineId },
          text.split(';')[0] ?? text,
          500,
        ),
        'system',
      );
    } catch {
      // offline or at its limit: it sees the editor state on its next Unity call
    }
  }
};
machines.sandboxEvent = (machineId, text, e) => {
  console.log(`[sandboxes] ${machineId}: ${text}`);
  if (e.checkpoint) notifier.host(`Disk critical on ${machineId}`, text);
  sendDispatcherNotice(withOutsideText(`[sandboxes] ${machineId}:`, { kind: 'computer', id: machineId }, text));
  if (!e.checkpoint) return;
  // The machine's disk guard: its sandbox agents mid-turn commit, push and stop (as the host's guard asks its own).
  const reading = /^disk space critical: ([^;]*)/.exec(text)?.[1]?.trim();
  const notice = reading
    ? withOutsideText(diskCriticalNotice(new Date()), { kind: 'computer', id: machineId }, reading, 500)
    : diskCriticalNotice(new Date());
  for (const s of store.sessions.values()) {
    if (s.machineId !== machineId || !s.machineSandbox || !['running', 'starting', 'waiting_permission'].includes(s.status)) continue;
    try {
      sessions.send(s.id, notice, 'system');
    } catch {
      // it sees the refusal on its next start
    }
  }
};
// A new PC joining with an owner's join code (w1592, server/machineJoinHttp.ts): tailnet-only; the code, and the device
// `tailscale whois` names, decide. The credential goes back to the bootstrap once, which writes it into a file.
const JOIN_FILES = { windows: 'join.ps1', unix: 'join.sh', cmd: 'join.cmd' } as const;
function joinHttpScript(kind: keyof typeof JOIN_FILES): string | undefined {
  try {
    return fs.readFileSync(path.join(ROOT, 'scripts', 'worker', JOIN_FILES[kind]), 'utf8');
  } catch {
    return undefined;
  }
}
/** w5897: the Tailscale path of a slow or cut update bundle, one journal line per probe. */
const tailscalePath = new TailscalePathProbe(runProc);
const joinWhois = async (addr: string) => tailscaleWhois((await import('./proc.ts')).run, addr);
const joinHttp = machineJoinHttp({
  codes: machines.joins,
  records: { get: (id) => store.machines.get(id) },
  whois: joinWhois,
  enrol: ({ machineId, tailnetName, limits, portalUrl, platform }) => {
    machines.deployMachine({ id: machineId, workerInstall: true, host: tailnetName, portalUrl, ...limits });
    if (platform) machines.update(machineId, { platform });
    return issueMachineToken(cfg.dataDir, machineId);
  },
  portalUrl: (req) => (cellIdentity ? (cfg.publicUrl ?? '').replace(/\/+$/, '') : '') || originOf(req) || (cfg.publicUrl ?? '').replace(/\/+$/, ''),
  // w2004: the clone of a new computer with no GitHub login of its own, where machines.githubFromVault is on for it.
  githubToken: (machineId, person) => githubTokens()?.forMachine(machineId, person, `${machineId}'s worker install (the game repo's clone)`),
  script: (kind) => joinHttpScript(kind),
  commit: () => portalCommit(),
  project: () => ({ name: projectOf(cfg).name, unity: projectOf(cfg).unity, repoUrl: cfg.repo.url }),
  refused: () => (dryRun() ? DRY_RUN_WHY : undefined),
  report: (text) => machines.report?.(text),
});
machines.report = (text) => {
  console.log(text);
  sendDispatcherNotice(text);
};
// Each machine's own clean-up (docs/self-recovery.md): its settings, and a notice when it cannot free enough.
// The portal's own host as a machine (docs/beast-machine.md) cleans nothing itself: this host's guard already cleans
// this computer, with its own rules, and counts that daemon's running agents' temp folders as in use.
// w1249: a machine offline 30 min with work waiting on it, to the orchestrator and the host's devices.
machines.offlineAlert = (machineId, title, text) => {
  notifier.host(title, text);
  machines.report?.(text);
};
// w8521: a daemon its supervisor could not end, or a stuck episode it gave up on without rebooting, to the orchestrator and the host's devices.
machines.stuckAlert = (_machineId, title, text) => {
  notifier.host(title, text);
  machines.report?.(text);
};
// w5555: a machine's worker fence failed (its sandbox workers are held) or is back, to the orchestrator and the host's devices.
machines.fenceAlert = (_machineId, title, text) => {
  notifier.host(title, text);
  machines.report?.(text);
};
// w5575: a known machine's daemon link refused by machineLinkTailnet (enforce), to the orchestrator and the host's devices.
machines.linkRefusedAlert = (_machineId, title, text) => {
  notifier.host(title, text);
  machines.report?.(text);
};
// w10946: a computer registered an ssh host key other than the pinned one: an owner confirms it on its page.
machines.sshPendingAlert = (_machineId, title, text) => {
  notifier.host(title, text);
  machines.report?.(text);
};
// w8913: a second daemon on a connected machine dials with its replaced credential, to the orchestrator and the host's devices.
machines.replacedDialAlert = (_machineId, title, text) => {
  notifier.host(title, text);
  machines.report?.(text);
};
// w5916: a person's hold on a machine (a drain, or config placement.hold) drains its CI runners (machine/loadRunners.ts)
// w9551: the ci_runners setting: GitHub's runner lists, read every few minutes, give each runner its kind and its online
// state; each daemon is sent its plan when it changes (server/ciRunners.ts, machine/ciRunnerScale.ts)
machines.ciGithub = new CiRunnersGithub({ run: () => ghRunner(undefined, 'ci_runners: GitHub runner lists'), now: () => Date.now(), log: (line) => console.log(line) });
{
  const readRunners = () =>
    void machines.ciGithub
      ?.read()
      .then(() => machines.syncCiRunnerPlans())
      .catch((e: Error) => console.warn(`[machines] ci_runners: reading GitHub's runner lists failed: ${e.message} (w9551)`));
  setTimeout(readRunners, 20_000).unref();
  setInterval(readRunners, CI_RUNNERS_READ_EVERY_MS).unref();
}
machines.runnerHoldFor = (id) => {
  return runnerStopHold(drainOf(store.machines.get(id)), cfg.placement?.hold?.[id]);
};
// w7100: each daemon's checkout pin mode (server/checkoutPin.ts) rides with its clean-up config.
machines.cleanupFor = (id) => ({ ...(store.machines.get(id)?.local ? { everyMinutes: 0, softFreeGB: 0 } : machineCleanupSettings(cfg, id)), checkoutPin: checkoutPinMode(cfg.checkoutPin, id) });
// w7722: what each daemon audits the portal's ssh key against (its key, its tailnet addresses, unused or not); w7957 its
// mode, and the last good addresses when `tailscale ip` cannot say now.
const portalSshAddrsFile = path.join(cfg.dataDir, 'portal-ssh-addrs.json');
const portalSshAddrs = () => portalAddresses(() => tailnetAddresses(runProc), portalSshAddrsFile);
machines.portalSshFor = async (id) => portalSshMessage(portalPublicKey(), await portalSshAddrs(), portalSshUnused(cfg.portalSsh, id, store.machines.get(id)?.noSsh), portalSshMode(cfg.portalSsh, id));
// The activity pause (w1574, docs/machines.md "Pausing a machine"): config machines.activityPause, per machine, off by default.
machines.activityFor = (id) => machineActivityPause(cfg, id);
// A person playing Final Factory on a machine (w1894): config machines.personPlay, on at LothDesktop by default.
machines.personPlayFor = (id) => machinePersonPlay(cfg, id);
// w7002: an enforcing machine's config file's personPlay, activityPause or cleanup, field by field (every machine's
// cleanup.staleOutput stays the portal's).
machines.setMachineAppConfig = (id, key, value) => setMachineAppConfigFields(configPath(), cfg, id, key, value);
/** Set machine `id`'s activity pause in config (its own entry) and log who did; the caller pushes it to the daemon. */
function setActivityPause(id: string, a: { enabled?: boolean; idleMinutes?: number }, by: string) {
  const was = machineActivityPause(cfg, id);
  if (a.enabled !== undefined && a.enabled !== was.enabled) setAppConfig(configPath(), cfg, 'machines.activityPause.enabled', a.enabled, { machine: id });
  if (a.idleMinutes !== undefined && a.idleMinutes !== was.idleMinutes) setAppConfig(configPath(), cfg, 'machines.activityPause.idleMinutes', a.idleMinutes, { machine: id });
  machines.machineConfigChanged(id);
  const now = machineActivityPause(cfg, id);
  const text = (x: typeof now) => (x.enabled ? `on (${x.idleMinutes} min idle)` : 'off');
  console.log(`app config: machines.activityPause (${id}) ${text(was)} -> ${text(now)}, set by ${by}`);
  return now;
}
machines.onActivitySet = (id, a) => {
  try {
    setActivityPause(id, a, `the tray on ${id}`);
    return true;
  } catch (e) {
    console.warn(`machine ${id}: the tray's activity pause was not kept: ${(e as Error).message}`);
    return false;
  }
};
// The stale-output rules (w459) attribute build and run output to the ledger's requests: each daemon gets its facts
// at connect and every 10 minutes, and its every pass is kept here too (data/cleanup/<machine>/cleanup-log.jsonl).
machines.cleanupContext = () => staleContextOf(store.work.values());
machines.cleanupLog = (machineId, entry) => appendCleanupLogOffLoop(path.join(cfg.dataDir, 'cleanup', machineId.replace(/[^\w.-]/g, '_')), { machine: machineId, ...entry }, (m) => console.warn(m), true);
machines.processThrottle = (machineId, event) => {
  const dir = path.join(cfg.dataDir, 'throttle', machineId.replace(/[^\w.-]/g, '_'));
  void fileWrites.run(dir, 'throttleEvent', dir, event).catch(() => {});
};
const usageDir = (machineId: string) => path.join(cfg.dataDir, 'usage-history', machineId.replace(/[^\w.-]/g, '_'));
// Leftover terminal windows piling up on a Windows machine file their own bug (w11484).
const terminalRise = new TerminalRise((machineId, sinceMs) => readUsageHistory(usageDir(machineId), { sinceMs, order: 'oldest' }));
machines.usageSample = (machineId, sample) => {
  const dir = usageDir(machineId);
  void fileWrites.run(dir, 'usageSample', dir, sample).catch(() => {});
  for (const hit of terminalRise.seen(machineId, sample)) agents.orchestrators.terminalRise(hit);
};
setInterval(() => machines.pushCleanupContext(), 10 * 60_000).unref();
machines.cleanupNotice = (machineId, text) => {
  notifier.host(`Disk space on ${machineId}`, text);
  machines.report?.(withOutsideText(`[machine ${machineId}] Clean-up cannot free enough disk space.`, { kind: 'computer', id: machineId }, text));
};
const closedPacksFile = path.join(cfg.dataDir, CLOSED_PACKS_FILE);
const closedPacks = new ClosedPacksAlert({
  load: () => {
    try {
      return JSON.parse(fs.readFileSync(closedPacksFile, 'utf8'));
    } catch {
      return undefined;
    }
  },
  save: (v) => {
    try {
      writeJsonDurable(closedPacksFile, v);
    } catch (e) {
      console.warn(`closed packs alert: could not write ${CLOSED_PACKS_FILE}: ${e instanceof Error ? e.message : String(e)}`);
    }
  },
  notice: (machineId, text) => {
    notifier.host(`Kept worker folders on ${machineId}`, text);
    machines.report?.(withOutsideText(`[machine ${machineId}] Closed workers' temp folders need a look.`, { kind: 'computer', id: machineId }, text));
  },
});
machines.closedPacks = (machineId, packs) => closedPacks.note(machineId, packs);
// The outside watchdog (docs/self-recovery.md): a Mac watches this host and alerts the user's phone through ntfy.
const outside = loadOutsideWatchState(cfg.dataDir);
const outsideConfiguredMachine = isPortalOnlyHub(cfg) && cfg.outsideWatch?.machine === providers.id ? undefined : cfg.outsideWatch?.machine;
if (isPortalOnlyHub(cfg) && cfg.outsideWatch?.machine === providers.id) {
  console.warn(`outside watch: config outsideWatch.machine is "${providers.id}", which has no local provider on a portal-only hub; falling back to an enrolled machine (e.g. m5)`);
}
const watcher = () =>
  cfg.outsideWatch?.enabled === false || isDryRun || cfg.cellMode
    ? undefined
    : watcherOf(
        outsideConfiguredMachine,
        machines.list().map((m) => m.id),
        machines.list().filter((m) => m.local).map((m) => m.id),
        projectFeaturesOn(cfg) && providers.enabled ? [providers.id] : [],
      );
// Without publicUrl, the address the other machines were deployed with (add_machine's portal_url) is the same portal; the
// local machine's loopback address is not (w424).
const portalUrl = () => watchedPortalUrl(cfg.publicUrl, machines.list());
const watchConfig = () => outsideWatchConfig({ ...cfg.outsideWatch, publicUrl: portalUrl(), name: os.hostname() }, outside);
machines.outsideWatchFor = (id) => (id === watcher() ? (watchConfig() ?? null) : null);
// FFBox watches through its connector (w5892): it gets the topic while it is the watcher, null otherwise. Every minute,
// so a config change reaches it without a hook; the manager sends a value once per link.
const pushProviderWatch = () => providers.setOutsideWatch(watcher() === providers.id ? (watchConfig()?.ntfyTopic ?? null) : null);
// w8913 (§4.8): the outside watch watches the host; a cell names no watcher and learns no LAN adapter.
const outsideWatchOn = !hubOnlySkips('outside watch');
if (outsideWatchOn) {
  pushProviderWatch();
  setInterval(pushProviderWatch, 60_000).unref();
}
const learnNetwork = () =>
  void collectNetwork()
    .then((n) => {
      if (!n || (n.mac === outside.mac && n.broadcast === outside.broadcast && n.ip === outside.ip)) return;
      Object.assign(outside, n, { collectedAt: new Date().toISOString() });
      saveOutsideWatchState(cfg.dataDir, outside);
      machines.pushOutsideWatch();
    })
    .catch((e) => console.warn('outside watch: could not read the LAN adapter:', (e as Error).message));
if (outsideWatchOn) {
  learnNetwork();
  setInterval(learnNetwork, 6 * 3_600_000);
}
setInterval(() => {
  void machines.watchOffline().catch((e) => console.warn('machine watchdog:', (e as Error).message));
  machines.checkOutdated();
}, 30_000);
// trustProxy and deviceApproval are read live: set_app_config changes them without a restart.
const auth = new Auth(cfg.dataDir, {
  trustProxy: () => cfg.trustProxy,
  deviceApproval: () => cfg.deviceApproval ?? 'off',
  // w5524: advisory unless config says otherwise; a login over the tailnet (not through Funnel) is never held.
  ownerDeviceApproval: () => cfg.ownerDeviceApproval ?? OWNER_DEVICE_APPROVAL_DEFAULT,
  onTailnet: (req) => tailnetOnly(req) === undefined,
  // w8913: a cell serves its own project, and its people are who the hub signed for (§4.2); the hub: unchanged.
  ...(cellIdentity ? { project: cellIdentity.project, signedUser: (req: http.IncomingMessage) => cellIdentity.signed(req) } : { portalOnly: isPortalOnlyHub(cfg) }),
});
// A cell's tailnet-only routes read the reach the hub signed (§4.2 item 5), not the hub's own address.
if (cellIdentity) useSignedReach((req) => cellIdentity.reach(req));
// ...and its client address is the one the hub signed (S2a review L3): a machine join throttles and asks whois about
// the machine, not the hub, whose address every proxied request comes from.
if (cellIdentity) useSignedPeer((req) => cellIdentity.peer(req));
// w7474: a portal that starts with ownerDeviceApproval "enforce" ends the owner sessions enforce would not have let in.
auth.endUnapprovedOwnerSessions('portal start');
// w8913 (docs/multi-project.md §3.2, review F5): every login's grants written out once, so a missing one is never read as access.
if (!cfg.cellMode && auth.writeExplicitGrants()) console.log('w8913: wrote every login\'s project grants out in users.json');
// w8944 (§8.1 H2): every login's portal grant written out once, as it read before: Final Factory's owners own the portal.
if (!cfg.cellMode && auth.writeExplicitPortal()) console.log('w8944: wrote every login\'s portal grant out in users.json');
/** w8913: the project registry (docs/multi-project.md §3.1); the hub's own project is named by config.project. */
const projects = new Projects(cfg.dataDir, () => projectOf(cfg).name, { finalFactoryCell: isPortalOnlyHub(cfg), hubSeq: () => store.workSeq });
// w11590: each project's portal hands out request numbers of its own block, and this one leaves those alone.
const requestNumbers = cfg.cellMode ? undefined : new HubNumbers(store, projects);
/** w8926 (docs/vault.md §17): each owner's choice of the project cells their Claude entries are lent to. The hub's. */
const claudeLending = new ClaudeLending(cfg.dataDir);
/** w10805: count live sessions per Claude token key and Antigravity sign-in name on this portal. */
function localLiveAccounts(): { liveClaude: Record<string, number>; liveAgy: Record<string, number> } {
  const liveClaude: Record<string, number> = {};
  const liveAgy: Record<string, number> = {};
  // w11384: liveCounter skips stopped/error sessions, so iterate nonStoppedSessions (~50–150) instead of activeSessions (~10k+).
  const active = [...store.nonStoppedSessions.values()];
  const now = vault.keyNow();
  const counter = liveCounter(active, now);
  const seen = new Set<string>();
  for (const s of active) {
    const key = s.account && now(s.account);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (key.startsWith('token:')) {
      const n = counter(key);
      if (n > 0) liveClaude[key] = n;
    } else if (key.startsWith('agy:') || key.startsWith('account agy:')) {
      const h = agyAccounts.signInOf(key);
      if (h) {
        const n = counter(key);
        if (n > 0) liveAgy[h.name] = (liveAgy[h.name] ?? 0) + n;
      }
    }
  }
  return { liveClaude, liveAgy };
}

if (!cfg.cellMode) {
  projectLimits = new ProjectLimits({
    dataDir: cfg.dataDir,
    entries: () => vault.list().flatMap((e) => (e.kind === 'claude' || e.kind === 'antigravity' ? [{ id: e.id, name: e.name, kind: e.kind, ...(e.owner ? { owner: e.owner } : {}) }] : [])),
    projects: () => projects.cells().map((c) => ({ id: c.id, name: projects.list().find((p) => p.id === c.id)?.name ?? c.id })),
    mainName: () => (isPortalOnlyHub(cfg) ? 'The main portal' : projectOf(cfg).name),
    samples: (e) => {
      const key = e.kind === 'claude' ? `token:${vault.list().find((x) => x.id === e.id)?.fingerprint}` : e.name;
      const kept = quotaCalibration.samplesFor(key);
      // An unchanged reading is not kept again, so the account's own last one says how fresh it is.
      const provider = e.kind === 'claude' ? ('claude' as const) : ('gemini' as const);
      if (provider === 'gemini') {
        const r = agyCapReading(e.name);
        return r?.atMs !== undefined ? [...kept, { at: new Date(r.atMs).toISOString(), account: key, provider, weeklyPct: r.weeklyPct, ...(r.resetsAt ? { weeklyResetsAt: r.resetsAt } : {}) }] : kept;
      }
      const u = usage.usageOf(key);
      return u?.available && !u.reading && u.weekly ? [...kept, { at: u.asOf, account: key, provider, weeklyPct: u.weekly.percent, ...(u.weekly.resetsAt ? { weeklyResetsAt: u.weekly.resetsAt } : {}) }] : kept;
    },
    turns: (since) => spend.readCalibrationTurns(since),
    resolve: (ref, kind) => entryOfRef(ref, kind)?.id,
    lent: (id) => {
      const p = projects.list().find((x) => x.id === id);
      const cell = projects.cells().find((c) => c.id === id);
      if (!p || !cell || p.pool?.mode === 'off') return [];
      return (lentFor({ id, remote: cell.remote, machine: p.cell?.machine, machines: checkCellMachines(p, []).allowed, pool: p.pool }, auth, claudeLending, (o) => vault.lendable(o)) ?? []).map((e) => e.id);
    },
    log: (line) => console.log(line),
  });
}
/** The vault entry an account text of the turn log names here (w11810). */
function entryOfRef(ref: { key?: string; name?: string }, kind?: string) {
  const e = ref.key ? vault.accountEntry(ref.key) : vault.list().find((x) => x.name === ref.name && (kind ? x.kind === kind : x.kind === 'claude' || x.kind === 'antigravity'));
  return e && (!kind || e.kind === kind) ? e : undefined;
}
/** w11810: what this project used of each lent account, for the main portal; its own accounts are left out. */
function useReport(): ProjectUseReport {
  const now = Date.now();
  const since = now - USE_REPORT_MS;
  const use = useByHour(spend.readCalibrationTurns(since), (t) => {
    const ref = accountRef(t.account);
    if (!ref) return undefined;
    const e = entryOfRef(ref, t.provider === 'gemini' ? 'antigravity' : 'claude');
    return e ? (e.fromHub ? `id:${e.fromHub.id}` : undefined) : (ref.key ?? `name:${ref.name}`);
  });
  return { at: now, since, use };
}

/** w8913: the hub's proxy to its project cells (§4.2); answers nothing while projects.json lists no cell. A cell has none. */
const cellProxy: CellProxy | undefined = cfg.cellMode
  ? undefined
  : new CellProxy({
      auth,
      projects,
      secretsDir: secretsDirOf(configPath()),
      machineLinkMode: () => machineLinkMode(cfg.machineLinkTailnet),
      publicUrl: () => cfg.publicUrl,
      tookNumbers: (id, from, usedBefore) => requestNumbers?.took(id, from, usedBefore),
      send: (res, status, body) => send(res, status, body),
      // S2c (§4.9): a cell's notice goes to the phones of the people who hold a grant to it, checked as it is sent. The
      // polls that call this start below, once the notifier exists.
      relay: (id, n, users) => notifier.relay(n, users, (u) => !!auth.roleIn(u, id)),
      // w8926, w10803, w10805, w10946: default-ON portal pool accounts (respecting project pool restrictions, hub-verified machine lists & personal privacy).
      claude: (cell) => {
        const proj = projects.list().find((p) => p.id === cell.id);
        const cellMachines = checkCellMachines(proj, []).allowed;
        return lentFor({ id: cell.id, remote: cell.remote, machine: proj?.cell?.machine, machines: cellMachines, pool: proj?.pool }, auth, claudeLending, (owner) => vault.lendable(owner));
      },
      // w10805, w10946: hub-authoritative account state filtered to only the entries allowed for this cell (zero secrets, zero leaked personal/restricted metadata).
      accountState: (cell): HubAccountStatePayload | undefined => {
        const now = Date.now();
        const proj = projects.list().find((p) => p.id === cell.id);
        if (proj?.pool?.mode === 'off') {
          return { version: 1, asOf: now, leaseExpiresAt: now + ACCOUNT_LEASE_TTL_MS, claude: [], agy: [], weeklyCaps: {} };
        }
        const cellMachines = checkCellMachines(proj, []).allowed;
        const allowedEntries = lentFor(
          { id: cell.id, remote: cell.remote, machine: proj?.cell?.machine, machines: cellMachines, pool: proj?.pool },
          auth,
          claudeLending,
          (owner) => vault.lendable(owner),
        );
        // w10948: the vault cannot be read now, so which entries this cell may know of is unknown: it is told of none.
        if (!allowedEntries) return undefined;
        const allowedClaudeKeys = allowedEntries
          ? new Set(
              allowedEntries
                .filter((e) => (e.kind ?? 'claude') === 'claude')
                .map((e) => vault.list().find((v) => v.id === e.id)?.fingerprint)
                .filter((fp): fp is string => !!fp)
                .map((fp) => `token:${fp}`),
            )
          : undefined;
        const allowedAgyNames = allowedEntries
          ? new Set(allowedEntries.filter((e) => e.kind === 'antigravity').map((e) => e.name))
          : undefined;
        const { liveClaude, liveAgy } = localLiveAccounts();
        // w11810: this project's own limit on each account. A release that cannot count obeys no limit it is sent, so there the
        // account is marked out (Claude) or held by the weekly cap (Google) until the limit clears.
        const byKey = new Map(vault.list().map((e) => [e.kind === 'antigravity' ? e.name : `token:${e.fingerprint}`, e.id]));
        const counts = projectLimits!.reports(cell.id);
        const limitOf = (key: string) => {
          const id = byKey.get(key);
          const limit = id ? projectLimits!.state(cell.id, id) : undefined;
          return { limit, hold: counts ? undefined : limitHolds(limit, now) };
        };
        const claude = usage
          .hubSnapshot(now)
          .filter((s) => !allowedClaudeKeys || allowedClaudeKeys.has(s.key))
          .map((s) => {
            const { limit, hold } = limitOf(s.key);
            return {
              ...s,
              ...(limit ? { limit } : {}),
              ...(hold ? { out: laterMark(s.out, oldCellMark(hold, now)) } : {}),
              otherLive: hubOccupancy!.otherClaudeLive(cell.id, s.key, liveClaude[s.key] ?? 0, now),
            };
          });
        const agy = agyAccounts
          .list()
          .filter((h): h is typeof h & { fingerprint: string } => typeof h.fingerprint === 'string' && h.fingerprint.length > 0 && (!allowedAgyNames || allowedAgyNames.has(h.name)))
          .map((h) => {
          const st = agyCap.state(h.name);
          const { limit, hold } = limitOf(h.name);
          const held = bothHolds(agyCap.held(h.name), hold);
          return {
            name: h.name,
            fingerprint: h.fingerprint,
            ...(h.owner ? { owner: h.owner } : {}),
            ...(h.email ? { email: h.email } : {}),
            checkedAt: h.checkedAt,
            ok: h.ok,
            ...(h.error ? { error: h.error } : {}),
            ...(h.model ? { model: h.model } : {}),
            ...(h.quota ? { quota: h.quota } : {}),
            ...(h.usage ? { usage: h.usage } : {}),
            cap: {
              held: !!held,
              capped: st.capped,
              capPercent: st.capPercent,
              line: st.line,
              ...(held?.why ? { why: held.why } : {}),
              ...(held?.until ? { until: held.until } : {}),
            },
            ...(limit ? { limit } : {}),
            otherLive: hubOccupancy!.otherAgyLive(cell.id, h.name, liveAgy[h.name] ?? 0, now),
          };
        });
        return { version: 1, asOf: now, leaseExpiresAt: now + ACCOUNT_LEASE_TTL_MS, claude, agy, weeklyCaps: lentWeeklyCaps(allowedEntries, poolLimits(cfg).weeklyCaps) };
      },
      // w10805: per-user model lists & pool preferences for this cell's people.
      userPrefs: (_cell, people): HubUserPrefsPayload => {
        const wanted = new Set(people.map((u) => u.toLowerCase()));
        const pool: Record<string, string> = {};
        for (const [u, pref] of Object.entries(store.settings.pool ?? {})) {
          if (wanted.has(u.toLowerCase()) && typeof pref === 'string') pool[u] = pref;
        }
        const allLists = store.settings.modelLists ?? migrateModelSettings(store.settings) ?? {};
        const modelLists: HubUserPrefsPayload['modelLists'] = {};
        for (const [u, lists] of Object.entries(allLists)) {
          if (wanted.has(u.toLowerCase()) && lists && typeof lists === 'object') modelLists[u] = lists;
        }
        return {
          version: 1,
          pool,
          modelLists,
          dispatcherModels: store.settings.dispatcherModels ?? null,
          poolSet: agents.poolSetFor(people),
        };
      },
      // w10805: ingest cell-observed markOut/markRefused/rateLimit events and live occupancy, then fan out updated state.
      onAccountEvents: (cellId, answer) => {
        let changed = hubOccupancy!.update(cellId, answer.liveClaude, answer.liveAgy);
        for (const ev of answer.events) {
          if (ev.kind === 'markOut') {
            usage.markOut(ev.key, ev.mark, ev.label);
            changed = true;
          } else if (ev.kind === 'markRefused') {
            if (usage.markRefused(ev.key, ev.refusal, ev.label)) changed = true;
          } else if (ev.kind === 'rateLimit') {
            usage.noteRateLimit(ev.key, { rateLimitType: ev.rateLimitType, utilization: ev.utilization, resetsAt: ev.resetsAt });
            changed = true;
          }
        }
        if (changed) void cellProxy?.pushAll();
      },
      // w11810: what the project used of each account, for its limits; the next half-minute check decides on it.
      onUseReport: (cellId, report) => projectLimits!.noteReport(cellId, report),
      // w11736: the Account pool setting is this portal's one record for every project; a change made in one is decided here.
      settlePool: (cellId, ask) => agents.takePoolAsk(ask, projects.list().find((p) => p.id === cellId)?.name ?? cellId, (u) => !!auth.roleIn(u, cellId)),
    });
// w8913 S3: at each welcome, a parent daemon is told the projects its machine is assigned to (one unassigned meanwhile stops),
// and what it says of a child (a failed rollout, an assignment it could not take) goes to the host's devices. The hub only.
if (!cfg.cellMode) {
  machines.projectsFor = (id) => projects.assignedTo(id);
  machines.projectsGone = (id) => projects.notOn(id);
  console.log(fullAssignmentsLine(projects.list()));
  // w8946: when a machine reconnects advertising fullProfileChild, automatically issue credentials & send project_assign
  // for any pending full-profile (or offline-queued) assignments on it.
  machines.onFullProfileHello = (mid) => {
    if (!cellProxy) return;
    // w11546: each in its project's turn on this computer, and read again there: it may be unassigned by then.
    for (const { project } of projects.pendingFor(mid)) void shareTurns.run(`${project} ${mid}`, () => attachQueued(mid, project)).catch((e) => console.warn(`w8946: pendingAssign for ${mid} -> "${project}" failed: ${(e as Error).message}`));
  };
  const attachQueued = async (mid: string, project: string) => {
    const queued = () => projects.pendingFor(mid).find((x) => x.project === project);
    const entry = queued();
    const cell = projects.cellOf(project);
    if (!entry || !cell) return;
    const unsafe = () => assignRefusal({ project, machine: mid, profile: entry.profile, sharedSafe: machines.fullProfileShared(mid) });
    const why = unsafe();
    if (why) return console.warn(`w11545: the queued assignment of ${mid} to "${project}" waits: ${why}`);
    const { token, status } = await issueCredential(cell, mid, entry.cap);
    if (!token) return console.warn(`w8946: pendingAssign for ${mid} -> "${project}": cell did not issue credential (${status || 'unreachable'})`);
    const late = queued() ? unsafe() : 'it is no longer queued';
    if (late) return console.warn(`w11546: the queued assignment of ${mid} to "${project}" was not made: ${late}; ${await revokeCredential(cell, mid)}`);
    const share = { cap: entry.cap, reserve: entry.reserve, ...(entry.profile === 'full' ? { profile: entry.profile } : {}) };
    machines.post(mid, { type: 'project_assign', project, token, ...share });
    projects.setMachine(project, mid, share);
    console.log(`w8946: attached pending ${entry.profile}-profile assignment of ${mid} to "${project}"`);
  };
  // w11546: a share whose credential ended with no new one delivered (a change that failed half way) gets one now.
  machines.onChildDaemonsHello = (mid) => {
    // w11545: its answer (project_unassigned) is sent once, and lost with the link: asked again, it says so again.
    for (const project of projects.leavingOn(mid)) machines.post(mid, { type: 'project_unassign', project }, false);
    if (!cellProxy) return;
    for (const project of projects.renewalsFor(mid)) void shareTurns.run(`${project} ${mid}`, () => renewCredential(mid, project)).catch((e) => console.warn(`w11546: ${mid} got no new credential for "${project}": ${(e as Error).message}`));
  };
  const renewCredential = async (mid: string, project: string) => {
    const share = () => (projects.renewalsFor(mid).includes(project) ? projects.assignedTo(mid).find((x) => x.project === project) : undefined);
    const cell = projects.cellOf(project);
    const was = share();
    if (!was || !cell) return;
    const unsafe = assignRefusal({ project, machine: mid, profile: was.profile ?? 'light', sharedSafe: machines.fullProfileShared(mid) });
    if (unsafe) return console.warn(`w11546: ${mid} waits for its new credential for "${project}": ${unsafe}`);
    const { token, status } = await issueCredential(cell, mid, was.cap);
    if (!token) return console.warn(`w11546: ${mid} got no new credential for "${project}" (${status || 'unreachable'}): it asks again at its next hello`);
    if (!share()) return console.warn(`w11546: ${mid} no longer needs a credential for "${project}"; ${await revokeCredential(cell, mid)}`);
    const { project: _p, ...keep } = was;
    machines.post(mid, { type: 'project_assign', project, token, ...keep });
    projects.setMachine(project, mid, keep);
    console.log(`w11546: ${mid} has a new credential for "${project}", with the share it had (cap ${was.cap}, reserve ${was.reserve})`);
  };
  // w11545: a full-profile share being ended goes once the computer says nothing of the project runs there. One assigned
  // again meanwhile has no `leaving` mark, and stays.
  machines.onUnassigned = (mid, project) => {
    if (!cellProxy || !projects.isLeaving(project, mid)) return;
    void shareTurns
      .run(`${project} ${mid}`, async () => {
        if (!projects.isLeaving(project, mid)) return;
        const cell = projects.cellOf(project);
        const said = cell ? await revokeCredential(cell, mid) : 'it has no cell to revoke a credential';
        projects.setMachine(project, mid, null);
        console.log(`w11545: ${mid} has let "${project}" go once nothing of it ran there: it is no longer assigned; ${said}`);
      })
      .catch((e) => console.warn(`w11545: ${mid} let "${project}" go but the hub could not record it: ${(e as Error).message}; it is asked again at its next hello`));
  };
  // w11546: a computer removed from the portal is nobody's, whatever enrols under its name later.
  machines.onRemoved = (mid) => {
    try {
      if (projects.forget({ machine: mid }).length) console.log(`w11546: ${mid} was removed: it is no longer recorded as anyone's`);
    } catch (e) {
      console.warn(`w11546: ${mid} was removed, but whose it was could not be cleared: ${(e as Error).message}`);
    }
  };
  // w8913 S5a (§4.6): the hub's secret of each remote cell a machine runs, sent at each welcome of its daemon.
  machines.cellSecretsFor = (id) => projects.remoteOn(id).map((p) => ({ project: p.id, secret: cellSecret(secretsDirOf(configPath()), p.id) }));
  machines.childAlert = (machineId, project, ok, why) => {
    const title = ok ? `${machineId}: project ${project}'s child daemon is back` : `${machineId}: project ${project}'s child daemon failed`;
    const text = ok ? `Machine ${machineId}'s child daemon for the project "${project}" is linked to its cell again.` : `Machine ${machineId}'s child daemon for the project "${project}": ${why ?? 'no reason given'}. The machine's own work goes on.`;
    console.log(`w8913: ${text}`);
    notifier.host(title, text);
    machines.report?.(text);
  };
}
// w8913 S4 (docs/multi-project.md §6): the machine census. The hub counts the other projects' agents on each machine (their
// parent daemons' beats) and sends every cell the census every 15 s; a cell keeps it, shows it, and counts none of it
// against its own project's cap there (the parent daemon enforces the machine's total).
const cellCensus = cfg.cellMode ? new CellCensusStore(cfg.cellMode.project, machines.occupancy) : undefined;
// w10760: cell-side runner for daemon-link updates (+ optional tools + post-tools restart) triggered by the hub's ops_worker.
const cellMachineUpdates = cfg.cellMode
  ? new CellMachineUpdates({
      project: cfg.cellMode.project,
      dataDir: cfg.dataDir,
      machine: (id) => store.machines.get(id),
      canLink: (id) => machines.canLink(id),
      linkProblem: (id) => machines.sshProblem(id),
      isOnline: (id) => machines.isOnline(id),
      linkUpdate: (id, flags) => machines.linkUpdate(id, { flags }),
      linkTools: (id) => machines.linkUpdate(id, { form: 'tools', timeoutMs: ROLLOUT_LIMITS.toolsLinkMs }),
      linkRestart: (id) => machines.linkControl(id, 'restart'),
      log: (line) => console.log(line),
    })
  : undefined;
// w10801: cell-side handler for POST /internal/cell-update (on-demand immediate --only <cell> roll).
const cellUpdater = cfg.cellMode
  ? new CellUpdater({
      project: cfg.cellMode.project,
      appDir: path.resolve(import.meta.dirname, '..'),
      port: cfg.port,
      log: (line) => console.log(line),
    })
  : undefined;
if (cellCensus) {
  machines.occupancyFromBeats = false;
  machines.countOthers = false;
  machines.mainDaemon = (id) => cellCensus.mainOf(id, Date.now());
  machines.elsewhere = () => cellCensus.elsewhereLines((id) => store.machines.has(id), Date.now());
}
/** The other projects on machine `id` as `user` may see them (MachineStats.others): a name only with a grant to it. */
function othersFor(id: string, user: string): OtherProjectCount[] {
  const now = Date.now();
  if (cellCensus) return cellCensus.othersFor(id, user, now);
  const list = machines.occupancy.listOn(id, now);
  if (!list.length) return [];
  const names = new Map(projects.list().map((p) => [p.id, p.name]));
  return labelOthers(list, (p) => !!auth.roleIn(user, p), (p) => names.get(p));
}
/** `stats` with the others on it as `user` may see them; as it is when none runs there. */
function statsForUser(id: string, stats: MachineStats, user: string): MachineStats {
  const others = othersFor(id, user);
  return others.length ? { ...stats, others } : stats;
}
/** The hub's facts of every machine for the census: shared machine state and agent counts, no titles or ids of work. */
function censusFacts(): HubMachineFacts[] {
  const all = machines.allStats();
  const now = Date.now();
  return machines.list().map((m) => {
    const s = all[m.id];
    const noLoad = censusNoLoadTests(m);
    return {
      id: m.id,
      name: m.name || m.id,
      online: machines.isOnline(m.id),
      ...(m.platform ? { platform: m.platform } : {}),
      ...(s ? { loadPct: s.loadPct } : {}),
      ...(s?.memTotalBytes ? { memUsedPct: ((s.memTotalBytes - (s.memFreeBytes ?? 0)) / s.memTotalBytes) * 100 } : {}),
      ...(s?.diskFreeBytes !== undefined ? { diskFreeGb: s.diskFreeBytes / 1024 ** 3 } : {}),
      ...(m.pause?.paused ? { paused: m.pause.reason ?? 'paused' } : {}),
      ...(s?.personPlay?.who ? { person: s.personPlay.who } : {}),
      ...(noLoad ? { noLoadTests: typeof noLoad === 'string' ? noLoad : 'yes' } : {}),
      main: mainDaemonFacts(m),
      hubWorkers: machines.midTurnTotal(m.id),
      projects: machines.occupancy.listOn(m.id, now),
    };
  });
}
if (cellProxy) {
  const hub = isPortalOnlyHub(cfg) ? { id: PORTAL_ENTRY, name: PORTAL_ENTRY_NAME } : { id: HUB_PROJECT, name: projectOf(cfg).name };
  const grantsOf = (u: string) => {
    const list = projects.list().filter((p) => !p.archived && auth.roleIn(u, p.id)).map((p) => p.id);
    if (isPortalOnlyHub(cfg) && auth.ownsPortal(u)) list.push(PORTAL_ENTRY);
    return list;
  };
  setInterval(() => {
    if (!projects.cells().length) return;
    const facts = censusFacts();
    const names = new Map(projects.list().map((p) => [p.id, p.name]));
    void cellProxy.pushCensus((cell, people) => censusFor(cell, hub, facts, people, grantsOf, (p) => names.get(p)));
  }, 15_000).unref();
}
/** w8946 (H4 PR 4): grace-period forwarding of legacy Final Factory root routes to /p/final-factory/ when enabled. */
const h4Forward = cellProxy
  ? new H4Forward({
      cfg: () => cfg,
      auth,
      projects,
      cellProxy,
      send,
      hasHubLiveView: (sid) => store.sessions.has(sid),
      hasHubReport: (id) => !!reports.get(id),
      hubMedia: (url) => hubMedia(url, { store, attachments, review }),
      ownerUserId: () => identity.owner()?.userId,
    })
  : undefined;
/** w8913 S2c: the hub's requests to root for a cell, and root's answers (§4.7); a cell makes none. */
const cellRequests = cfg.cellMode ? undefined : new CellRequests(cfg.dataDir);
if (cellRequests) {
  setInterval(() => {
    for (const r of cellRequests.collect()) {
      console.log(`w8913: the cell "${r.id}": ${r.action} ${r.ok ? 'done' : `failed: ${r.error ?? 'no reason given'}`}`);
      // A cell that just started is told its people and settings now, not at the next ten-minute push.
      if (r.ok && r.action !== 'archive') cellProxy?.peopleChanged();
    }
  }, 5_000).unref();
}
/** w8913: the /api routes a login reaches without a grant to this project: its own login and its projects (§4.1), and
 * (w8925) the All projects router, which names only the projects the caller holds. */
const OPEN_WITHOUT_PROJECT = /^\/api\/(me|projects|admin\/.*|master\/route)$/;
/** w8944 (docs/multi-project.md §8.1 H2): the hub's routes a portal owner reaches without a Final Factory grant: Portal
 * settings' vault and devices, their own notifications, and a stopped project's Start button (w11544). Each route checks the portal grant itself. */
const PORTAL_ROUTES = /^\/api\/(vault(\/.*)?|vault-agy(\/.*)?|devices(\/.*)?|push(\/.*)?|github\/recheck|machines\/[^/]+\/revoke-credential|for-me(\/.*)?|access|projects\/[^/]+\/start)$/;
/** w8913/w8944: whether `username`, holding no grant to this project, may still reach `path`. */
const openWithoutProject = (username: string, path: string) =>
  OPEN_WITHOUT_PROJECT.test(path) || voiceOpenWithoutProject(path, !!cfg.cellMode) || (!cfg.cellMode && PORTAL_ROUTES.test(path) && auth.ownsPortal(username));
/** w8913: a cell's own routes under `/p/<id>`, which the hub proxies to it (§4.2); anything else there is its page. */
const CELL_ROUTE = /^\/(api|ws|live|mcp|machine)(\/|$)/;

/**
 * w8913 (S2b, docs/multi-project.md §8): `/p/<id>/...`. A page path is the hub's own index.html, named for the project
 * when this login may enter it (a stranger learns no project's name). A cell route (`/p/<id>/api/...`) is the proxy's;
 * without it, the answer the proxy gives a project that does not answer: 401 signed out, 404 for a project this login
 * cannot see (F15: the same as none), else 503.
 */
function cellPath(req: http.IncomingMessage, res: http.ServerResponse, url: URL, id: string, rest: string | undefined) {
  if (id === HUB_PROJECT && !isPortalOnlyHub(cfg)) {
    res.writeHead(308, { location: ownPath(rest, url.search), 'cache-control': 'no-store' });
    return res.end();
  }
  if (!rest) {
    res.writeHead(308, { location: `/p/${encodeURIComponent(id)}/${url.search}`, 'cache-control': 'no-store' });
    return res.end();
  }
  const username = auth.user(req);
  const project = username && auth.roleIn(username, id) ? projects.list().find((p) => p.id === id && !p.archived) : undefined;
  if (CELL_ROUTE.test(rest)) {
    if (!username) return send(res, 401, { error: 'login required' });
    if (!project) return send(res, 404, { error: 'no such project' });
    return send(res, 503, { error: 'project not running' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 404, { error: 'no such endpoint' });
  const brand: WebBrand = project
    ? { title: project.id === HUB_PROJECT ? PRODUCT_NAME : `${PRODUCT_NAME} for ${project.name}`, short: project.name }
    : { title: PRODUCT_NAME, short: PRODUCT_NAME };
  servePage(WEB, req, res, brand, brand.title);
}
{
  // w5533: counts only, never a key, a name or a session: what the refusal of logins that no longer exist cuts off.
  const gone = auth.goneLogins();
  console.log(`auth: ${gone.keys} API key(s) and ${gone.sessions} live session(s) name a login that no longer exists and are refused (w5533); ${gone.unboundKeys} unbound MCP key(s) act for the owner`);
}
// Every client address the portal takes comes from server/clientAddress.ts, with trustProxy read live (w5535).
configureClientAddress({ trustProxy: () => cfg.trustProxy });
// w5721: a hand-edited config.json can still hold this pair (set_app_config refuses it); say so at boot.
// In cell mode (docs/multi-project.md §4.6), trustProxy is intentionally false and daemons connect through the hub
// (signed x-ff-reach / x-ff-peer), never through Tailscale Serve directly on the cell.
if (!cellIdentity && cfg.trustProxy === false && machineLinkMode(cfg.machineLinkTailnet) === 'enforce') {
  console.warn('[machines] trustProxy is false and machineLinkTailnet is enforce: every daemon behind Tailscale Serve will be refused. Set machineLinkTailnet to "warn" (docs/machines.md, "The daemon link is tailnet-only").');
}
// Who is who (docs/identity.md): the logins in data/users.json, and who automatic work is billed to.
const identity = new Identity(cfg, () => auth.userInfos());
const agents = new Agents(cfg, store, sessions, machines, identity);
observeAsk = (sid, e) => agents.orchestrators.observeAsk(sid, e);
// Each machine's bench queue orders tickets by their worker's request priority first (w1628): at connect and each minute.
machines.benchPrioritiesFor = (id) => agents.benchPriorities(id);
machines.benchPass = (fn) => agents.placementRead(fn);
machines.timedAskFor = (id) => agents.timedAskFor(id);
setInterval(() => void machines.pushBenchPrioritiesSliced(), 60_000).unref();
setInterval(() => agents.liftEndedSettings(), 60_000).unref(); // w11267: a "no new heavy work" whose end has come
// w11384: every 10 min, compare kept session/work/live indexes against a sliced full scan; warn and rebuild on any drift.
let auditingIndexes = false;
setInterval(() => {
  if (auditingIndexes) return;
  auditingIndexes = true;
  void (async () => {
    try {
      await store.auditIndexesSliced();
      await machines.auditLiveRemoteIdsSliced();
    } catch (e) {
      console.warn(`w11384: index audit failed: ${(e as Error).message}`);
    } finally {
      auditingIndexes = false;
    }
  })();
}, 10 * 60_000).unref();
// A holder warned that its bench turn ends (w1832, server/benchWarnings.ts): its worker is messaged once per deadline.
const benchWarner = new BenchWarner({ session: (id) => store.sessions.get(id), send: (id, text) => void sessions.send(id, text, 'system'), log: (line) => console.log(`[bench] ${line}`) });
machines.onBenchWarnings = (id, warnings) => benchWarner.handle(id, warnings);
// w3715: a bench ticket held while its worker has no turn and no background task running is nudged, then revoked; a holder's
// wake_me fires when its last ticket goes (server/benchHolders.ts).
const benchHolderWatch = new BenchHolderWatch({
  machineIds: () => store.machines.keys(),
  bench: (id) => machines.statsOf(id)?.bench,
  session: (sid) => store.sessions.get(sid) ?? [...store.sessions.values()].find((i) => i.id.startsWith(sid)),
  live: (sid) => sessions.sessions.get(sid)?.live === true,
  midTurn: (info) => isMidTurn(info),
  send: (sid, text) => void sessions.send(sid, text, 'system'),
  revoke: (machineId, ticket, session, why) => {
    if (!machines.isOnline(machineId)) return false;
    machines.post(machineId, { type: 'bench_revoke', ticket, session, why });
    return true;
  },
  wakeEarly: (sid, why) => agents.waker.fireEarly(sid, why),
  log: (line) => console.log(`[bench] ${line}`),
});
setInterval(() => benchHolderWatch.tick(), 30_000).unref();
// The live view (w1398, docs/live-view.md): a sandbox's game streamed beside its agent's chat, behind config live.enabled.
const liveHub = new LiveHub({
  enabled: () => cfg.live?.enabled === true,
  machines: {
    canLive: (machineId) => machines.canLive(machineId),
    canRestage: (machineId) => machines.canLiveRestage(machineId),
    canKeep: (machineId) => machines.canLiveKeep(machineId),
    live: (machineId, op, timeoutMs) => machines.live(machineId, op, timeoutMs),
  },
  session: (id) => store.sessions.get(id),
  roleOf: (userId) => identity.get(userId)?.role,
  changed: () => pushLive(),
  // The switch is in AppState.config (w1417): a page shows the Live view button and route only while it is on.
  switched: () => {
    for (const [c, user] of openPages()) c.send(JSON.stringify({ type: 'state', state: appState(user) } satisfies ServerEvent));
  },
  viewerOpened: (info, who) => liveIdle.viewerOpened(info, who),
  restageFailed: (info, detail) => liveIdle.restageFailed(info, detail),
  hold: (machineId) => liveHold(machineId),
  log: (line) => console.log(`[live] ${line}`),
});
agents.liveHub = liveHub;
/**
 * Why a computer takes no work now, for a Live view there (w1838): a build plan or a pause (placement holds), else a timed
 * run's bench lock, which refuses a Live view worker's editor start (docs/live-view.md "On BEAST first").
 */
function liveHold(machineId: string): string | undefined {
  const held = agents.placement().hold?.[machineId];
  if (held) return held;
  const lock = machines.statsOf(machineId)?.benchLock;
  return lock ? benchText(lock) : undefined;
}
// The stall watch and the holds the pages show (w1838).
setInterval(() => liveHub.tick(), 5_000).unref();
// A Live view's idle editor closed, and opened again at the next turn (w1746, server/liveIdle.ts, docs/live-view.md).
const liveIdle = new LiveIdleCloser({
  minutes: () => cfg.live?.idleCloseMinutes ?? LIVE_IDLE_DEFAULT_MINUTES,
  views: () => liveHub.idleFacts(),
  sandbox: (machineId, sandbox) => store.machines.get(machineId)?.sandboxes?.find((x) => x.id === sandbox),
  session: (id) => store.sessions.get(id),
  wakePending: (id) => !!store.sessions.get(id)?.wakeAt,
  canClose: (machineId) => machines.canLiveIdleClose(machineId),
  close: (v, minutes) => machines.live(v.machineId, { op: 'idleClose', liveId: v.liveId, sessionId: v.sessionId, sandbox: v.sandbox, minutes }, 8 * 60_000),
  send: (sessionId, text) => sessions.send(sessionId, text, 'system'),
  hold: (machineId) => liveHold(machineId),
  woke: (liveId, who) => liveHub.woken(liveId, who),
  restage: (liveId, who) => liveHub.restage(liveId, who),
  log: (line) => console.log(`[live] ${line}`),
  now: () => Date.now(),
});
setInterval(() => void liveIdle.sweep(), 60_000).unref();
machines.onLiveFrames = (machineId, liveId, ws) => liveHub.attachFrames(machineId, liveId, ws);
machines.onLiveState = (machineId, msg) => liveHub.onState(machineId, msg);
machines.onLiveStaged = (machineId, msg) => liveHub.staged(machineId, msg);
machines.onLiveHello = (machineId, running) => void liveHub.daemonHello(machineId, running);
agents.attachments = attachments;
// Timed runs on play-only machines (w1946, docs/machines.md "A play-only timing machine"): builds made anywhere, timed
// there under its exclusive bench ticket, the logs back to the worker.
const timedRuns = new TimedRuns({
  dataDir: cfg.dataDir,
  store: attachments,
  machines: () => machines.list(),
  isOnline: (id) => machines.isOnline(id),
  offers: (id) => machines.offersTimedRuns(id),
  post: (id, msg) => machines.postTo(id, msg as ToDaemon),
  deliver: (session, text, files, run) => agents.timedRunDelivered(session, text, files, run),
  // w2411: a run that can never report, or a result no worker took, is said on its requests' logs
  note: (requests, line) => {
    for (const id of requests) agents.orchestrators.noteMove(id, line);
  },
  log: (line) => console.log(line),
  // w2446: the run's "here" reaches the bench queue before the run does
  beforeSend: () => machines.pushBenchPriorities(),
  // w1996: a small worker computer that takes timed runs times builds made on the big ones, like a play-only one;
  // w2442: so does a big one BIG_TIMED_RUNS names (LothDesktop)
  smallWorker: (m) => {
    const agents = m.sandboxRoot ? agentCap(m) : 0;
    return timedRunSize(m.id, agents) && !machines.noTimedRuns(m.id) ? { agents } : undefined;
  },
  held: (id) => holdReason(id, agents.placement(false)),
  // w2048: a run whose computer stays unavailable past this wait (scaled by the fleet's load) plays every side elsewhere
  unavailableWait: () => agents.timedWait(),
  // w4620: strict priority on a computer's daemon: a run's open requests' highest priority, read live; none open: low
  priorityOf: (r) =>
    r.requests
      .map((id) => store.work.get(id))
      .filter((w): w is WorkItem => !!w && isOpen(w))
      .reduce((a, w) => (priorityIndex(effectivePriority(w)) > priorityIndex(a) ? effectivePriority(w) : a), 'low' as WorkPriority),
});
agents.timedRuns = timedRuns;
// w4620: a request raised while its run waits on a daemon moves that run up within a minute
setInterval(() => {
  try {
    timedRuns.reprioritize();
  } catch (e) {
    console.warn(`timed runs: ${(e as Error).message}`);
  }
}, 60_000).unref();
// w1996: a computer timing another worker's run hosts more than its own worker, so its bench queue keeps the turn limits
machines.timedRunsOn = (id) => timedRuns.runsOn(id).length;
machines.timedSent = (id) => attachments.timedResults(id);
// w11680: the same rule for attachment copies and lab fixtures on the computers. Lists only, until retention.deleteOnComputers.
if (!isDryRun) {
  const computers = () => machines.list().filter((m) => !m.local).map((m) => ({ id: m.id, online: machines.isOnline(m.id) }));
  const computerFiles = new ComputerFiles({
    dataDir: cfg.dataDir,
    attachments,
    judge: (items, deleting) => largeFiles.judgeOther(items, deleting),
    machines: computers,
    ask: (id, req) => machines.computerFiles(id, req),
    fixtures: !projectFeatureSkips('lab fixtures'),
    settings: () => retentionSettings(cfg),
    log: (line) => console.log(line),
  });
  startComputerFiles(computerFiles, { settings: () => retentionSettings(cfg), machines: computers, log: (line) => console.warn(line) });
}

machines.timedHello = (id, active, bootedAt) => timedRuns.onHello(id, active, bootedAt);
machines.timedReport = (id, msg) => timedRuns.onReport(id, msg);
// The nightly lab's fixtures for workers on any computer (w3939): the portal's attachment store caches them, copied from the
// computer that holds them (lothdesktop) when asked, and when its daemon says hello.
const labFixtures = new LabFixtures({
  store: attachments,
  post: (id, msg) => machines.postTo(id, msg as ToDaemon),
  holders: () => machines.list().filter((m) => machines.offersLabFixtures(m.id)).map((m) => m.id),
  log: (line) => console.log(line),
});
// w8913 (§4.8): the nightly lab's fixtures are the host's; a cell wires none (fetch_lab_fixture says so).
if (!projectFeatureSkips('lab fixtures')) {
  agents.labFixtures = labFixtures;
  machines.onLabHolder = (id) => labFixtures.onHolder(id);
  machines.labFixtureReport = (id, msg) => labFixtures.onReport(id, msg);
}
agents.wireSteamUploads();
// What each machine's exclusive bench tickets cost it, per UTC hour (w1996): portal_logs source bench_hours.
const benchHours = new BenchHoursStore({ dataDir: cfg.dataDir });
machines.benchHours = (id, rows) => {
  try {
    benchHours.merge(id, rows);
  } catch (e) {
    console.warn(`bench hours of ${id}: ${(e as Error).message}`);
  }
};
// The per-test history (w4922, docs/test-history.md): every worker's local test run, sent by its daemon, and CI's runs
// (server/testHistoryCi.ts); the test_history tool reads it.
const testHistory = new TestHistory({ dataDir: cfg.dataDir });
const ownTestHistory: TestHistoryQuery = (a, by) => queryTestHistory(testHistory, a as unknown as QueryArgs, Date.now(), by, spend, (repo, pr) => ciMetricsCollector.fetchPr(repo, pr), (...ask) => testHistoryCi.prDiff(...ask));
// w11630: a portal-only hub collects no CI, so the Final Factory cell's history answers there, never the hub's old copy.
agents.testHistoryQuery = isPortalOnlyHub(cfg)
  ? hubTestHistoryQuery({
      call: (body) => {
        const cell = projects.cellOf(HUB_PROJECT);
        return cell && cellProxy?.call(cell, 'POST', '/internal/test-history', body, true, TEST_HISTORY_CALL);
      },
    })
  : ownTestHistory;
// w11695: a cell's journal and its agents' accounts, for the ops worker and a hub owner's orchestrator (Agents.portalLogsFor checks).
if (cellProxy) {
  const proxy = cellProxy;
  agents.projectCells = {
    list: () => projects.cells().map((c) => ({ id: c.id, remote: c.remote })),
    agents: async (id) => {
      const cell = projects.cellOf(id);
      if (!cell) throw new Error('project: no project cell has that id.');
      return cellAgentLines(id, await proxy.call(cell, 'POST', '/internal/agent-accounts', {}, true, CELL_AGENTS_CALL));
    },
  };
}
// w11632: a portal-only hub keeps no local run: Final Factory's workers and history are the cell's (server/testHistoryLocal.ts).
const localRuns: LocalRunsDeps = { history: testHistory, tags: agents, repo: () => testHistorySettings(cfg).repo };
if (isPortalOnlyHub(cfg)) {
  const ask: LocalRunAsk = (body) => {
    const cell = projects.cellOf(HUB_PROJECT);
    return cell && cellProxy?.call(cell, 'POST', '/internal/test-history-run', body, true, LOCAL_RUN_CALL);
  };
  machines.testHistory = (machine, sandbox, file, record) => sendLocalRun(ask, { kind: 'record', machine, sandbox, file, record });
  machines.testHistoryStarted = (machine, sandbox, file) => {
    void sendLocalRun(ask, { kind: 'started', machine, sandbox, file }).then((a) => a.ok || console.warn(`test history start of ${machine}: ${a.error}`));
  };
  // The runs this hub kept between the split and now, once; tried again until the cell has them all.
  const move = () => {
    const at = splitAtNow();
    // Not split, or not known when: the next try reads it again.
    const moved = at !== undefined && Number.isFinite(at) ? moveLocalRuns(testHistory, at, ask) : Promise.reject(new Error('when this portal was split is not known'));
    void moved.then(
      (r) => r && console.log(`test history: this hub's local runs since the split are in the Final Factory cell: ${r.added} added, ${r.had} it had already (w11632)`),
      (e: Error) => {
        console.warn(`test history: this hub's local runs are not all in the Final Factory cell yet, tried again in 10 minutes: ${e.message} (w11632)`);
        setTimeout(move, 10 * 60_000).unref();
      },
    );
  };
  setTimeout(move, 60_000).unref();
} else {
  machines.testHistory = (id, sandbox, file, record) => recordLocalRun(localRuns, id, sandbox, file, record);
  machines.testHistoryStarted = (id, sandbox, file) => {
    void noteLocalRunStart(localRuns, id, sandbox, file).catch((e: Error) => console.warn(`test history start of ${id}: ${e.message}`));
  };
  try {
    if (dropOldMoveBackup(testHistory)) console.log('test history: the two-week-old copy from before the hub\'s local runs came was removed (w11632)');
  } catch (e) {
    console.warn(`test history: ${(e as Error).message}`);
  }
}
setInterval(() => {
  try {
    timedRuns.tick();
  } catch (e) {
    console.warn(`timed runs: ${(e as Error).message}`);
  }
}, 5 * 60_000).unref();
agents.spend = spend;
// Review media workers publish (docs/review.md): <sandboxRoot>/_review unless config review.root says otherwise.
const review = new ReviewStore(() => ({ ...REVIEW_DEFAULTS, ...cfg.review, root: cfg.review?.root ?? path.join(cfg.sandboxRoot, '_review') }));
// A small streamable copy of each review video for the chat's player (w1248), made when it is published, or on first view.
const previews = new VideoPreviews({ ffmpeg: process.env.FF_FFMPEG || undefined });
review.onPublished = (file) => {
  if (VIDEO_FILE.test(file)) void previews.ensure(file);
};
agents.review = review;
// Reports (w2541, docs/reports.md): a design, an analysis or a profile a worker filed, kept beside the ledger with copies
// of the review media it shows, so it outlives the review folder's retention.
const reports = new ReportStore(cfg.dataDir, () => [review.root]);
// w6382: the excerpts every page connect lists, worked out before the first one asks.
void reports.warmExcerpts();
agents.reports = reports;
// w5223: every report filed before w5223 gets its audience once: people when asked or a cost, else a worker note.
{
  const n = reports.backfillAudience((r) => backfillAudienceOf(r, store.work.get(r.workId)));
  if (n.people || n.workers) console.log(`reports: audience backfilled (w5223): ${n.people} for people, ${n.workers} worker notes`);
}
// w11877: timed legs still queued from before the small mark start on the Small tasks list too.
{
  const line = markedLegsLine(agents.orchestrators.markQueuedLegs());
  if (line) console.log(line);
}
agents.onReport = (report) => broadcast({ type: 'report', report });
// w4613: and the packed players open pair runs name, kept while the run waits for room (w4622).
const playersInUse = () => pairPlayerIds(store.work.values(), isOpen);
attachments.keep = () => [...reports.attachmentIds(), ...playersInUse()];

// The one retention rule for pictures, videos, attachments and recordings (w11647, docs/retention.md). It only lists until
// `retention.delete` is on.
const largeFiles = new LargeFiles({
  dataDir: cfg.dataDir,
  uploadsDir: store.uploadsDir,
  reviewRoot: review.root,
  reportsRoot: reports.root,
  attachments,
  uses: {
    sessions: () => store.sessions.values(),
    work: () => store.work.values(),
    standing: () => store.standing.values(),
    reports: () => reports.list(),
    keptAttachments: playersInUse,
    jsonFiles: ['timers.json', 'wakes.json', 'send-queue.json'].map((f) => path.join(cfg.dataDir, f)),
    memoryRoots: [memoryRootOf(cfg), path.join(cfg.dataDir, 'orchestrator-inbox')],
    transcript: (id) => path.join(store.transcriptsDir, `${id}.jsonl`),
  },
  settings: () => retentionSettings(cfg),
  ...(store.peer || splitAtNow() !== undefined ? { other: cfg.cellMode ? 'the main portal' : 'the Final Factory portal' } : {}),
  ...(peerSplit ? { moved: { splitAt: peerSplit.at, runs: () => readRuns(cfg.dataDir) } } : {}),
  splitAt: splitAtNow,
  free: async () => (await volumeStat(cfg.dataDir))?.free,
  losesChats: () => dataGuardSettings(cfg).deleteChats,
  log: (line) => console.log(line),
});
if (!isDryRun) {
  const theirs = () => {
    const cell = isPortalOnlyHub(cfg) ? projects.cellOf(HUB_PROJECT) : undefined;
    return cell && cellProxy ? (body: unknown) => cellProxy.call(cell, 'POST', '/internal/large-files', body, true, LARGE_FILES_CALL) : undefined;
  };
  const swap = async () => {
    const call = theirs();
    if (call) await swapWords(largeFiles, call);
  };
  const copies = async () => {
    const call = theirs();
    if (call) await largeFiles.batchCopies((q) => askCopy(q, call), () => !!h4Forward?.active());
  };
  startLargeFiles(largeFiles, { swap, copies, settings: () => retentionSettings(cfg), log: (line) => console.warn(line) });
}

/**
 * The signed-in person making this request, as work records them (a route only runs for a signed-in user). A session
 * whose login is gone is refused, never read as the owner's (w5533; auth.user already ends such a session).
 */
function requesterOf(req: http.IncomingMessage) {
  const u = auth.userInfo(auth.user(req));
  if (!u) throw new HttpError(401, 'login required');
  return asRequester(u);
}

/**
 * w17 (shared/actAccess.ts): everyone signed in reads every session; a member acts only on their own orchestrator and the
 * workers of the requests they are on, an owner on all. Each person's scope is kept a second.
 */
const actPolicy: ActPolicy = { roleOf: (u) => identity.get(u)?.role, work: () => store.work.values() };
const actScopes = new Map<string, { at: number; scope: ActScope }>();
function actScopeOf(user: string | undefined): ActScope {
  if (!user) return new ActScope(actPolicy, undefined);
  const now = Date.now();
  const hit = actScopes.get(user);
  if (hit && now - hit.at < 1_000) return hit.scope;
  const scope = new ActScope(actPolicy, user);
  actScopes.set(user, { at: now, scope });
  return scope;
}
/** Refuse a change to a session someone else's request owns: a message, a rename, a delete, a stop, an answer. */
function mayAct(req: http.IncomingMessage, s: SessionInfo) {
  if (!actScopeOf(auth.user(req)).session(s)) throw new HttpError(403, NOT_YOURS);
}

/**
 * Who may drive an orchestrator (docs/orchestrators.md): a person's own only by that person, the dispatcher's controls
 * (permissions, mode, interrupt) only by an owner. Nobody writes the dispatcher a message (the message route refuses it).
 * So one person's chat never gets the other's messages, and nobody spends someone else's Claude account.
 */
function mayDrive(req: http.IncomingMessage, s: SessionInfo) {
  // The orchestration worker (w597): only Lothsahn and Ben interrupt it from the page; nobody writes to it there.
  if (s.kind === 'ops') {
    if (!OPS_PEOPLE.includes(requesterOf(req).userId.toLowerCase())) throw new HttpError(403, OPS_REFUSED);
    return;
  }
  if (s.kind !== 'orchestrator') return mayAct(req, s);
  const me = requesterOf(req);
  const owner = agents.orchestrators.ownerOf(s);
  if (owner) {
    if (owner.userId.toLowerCase() !== me.userId.toLowerCase()) throw new HttpError(403, `this is ${owner.displayName}'s own orchestrator; write to yours`);
    return;
  }
  if (identity.get(me.userId)?.role !== 'owner') throw new HttpError(403, "only the owner answers the dispatcher's permission requests or changes its mode; ask your own orchestrator, which files work with it");
}
const notifier = new Notifier(cfg.dataDir, store, sessions);
// w8913: a login without a grant to this project hears nothing from it.
notifier.mayHear = (u) => !!auth.userInfo(u);
/**
 * w8913 S2c (docs/multi-project.md §4.9): a cell pushes to no phone itself (people subscribe at the hub): it keeps what
 * it fires in a log the hub collects (POST /internal/notices) and sends on under the project's name.
 */
const noticeLog = cfg.cellMode ? new NoticeLog() : undefined;
if (noticeLog) notifier.fired = (n, users) => noticeLog.add(n, users);
/** w10807: read this cell's 64-hex-digit shared secret for signing/verifying personWords proofs. */
function readCellModeSecret(secretFile: string | undefined): string | undefined {
  if (!secretFile) return undefined;
  try {
    const k = fs.readFileSync(secretFile, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(k) ? k : undefined;
  } catch {
    return undefined;
  }
}

/**
 * w10694, w10807 (shared/masterMessage.ts): cell-side outbox for project-orchestrator -> master-orchestrator direct messaging.
 * Persists pending messages to disk across cell restarts, signs verified human-turn personWords, is polled by the hub
 * every 5 s via POST /internal/master-outbox, and receives initial + async follow-up replies via POST /internal/master-reply.
 */
const masterOutbox = cfg.cellMode
  ? new MasterOutbox({
      dataDir: cfg.dataDir,
      signPersonWords: (a) => {
        const secret = readCellModeSecret(cfg.cellMode?.secretFile);
        return secret && cfg.cellMode ? signPersonWordsProof(secret, { project: cfg.cellMode.project, ...a }) : undefined;
      },
      send: (session, text) => {
        try {
          sessions.send(session, text, 'system');
        } catch (e) {
          console.warn(`w10694: could not hand a master reply to ${session}: ${(e as Error).message}`);
        }
      },
      log: (line) => console.log(line),
    })
  : undefined;

/** onYou's inputs for everyone here, kept a few seconds (server/forMePoll.ts): workLive reads every request. */
const waitingInputs = (live: ReturnType<typeof agents.workLiveForWaits>) => {
  const all = agents.orchestrators.forPage();
  return {
    sessions: [...store.sessions.values()],
    delegations: [...store.delegations.values()],
    work: all.filter(isOpen),
    allWork: all,
    live,
    reviewers: agents.orchestrators.reviewers().map((r) => r.userId.toLowerCase()),
  };
};
const waiting = new WaitingRead(() => waitingInputs(agents.workLiveForWaits()), Date.now, async () => waitingInputs(await agents.workLiveForWaitsSliced()));
/** w8938: the All projects view's chat lines, without a transcript read while a transcript holds nothing newer. */
const forMeChat = new ChatRead(store);
/**
 * w8913 S2c: how many things wait on each login in this project, the count its own page shows (onYou, "Waiting on you"):
 * the tab bar's badge (§4.9). A login without a grant here counts nothing.
 */
function waitingCounts(users: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const u of users) {
    const me = auth.userInfo(u);
    if (me) out[me.userId] = onYouOf(me).items.length;
  }
  return out;
}

/** What waits on `me` in this project: the list their own Waiting tab shows (onYou), from inputs kept a few seconds. */
function onYouOf(me: NonNullable<ReturnType<typeof auth.userInfo>>): OnYou {
  // homeOf, not homeFor: counting makes no orchestrator for anyone.
  return waiting.onYou(me, agents.orchestrators.homeOf(me.userId)?.info.id);
}

const shortHash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
let lastWaitMark: string | undefined;
/**
 * w11643: a short mark of what waits on anyone here (shared/waiting.ts waitMark). When it moved, the kept inputs go, so the
 * next count is of now and not up to WAITING_KEEP_MS old.
 */
function waitsNow(): string {
  const mark = shortHash(waitMark({ sessions: [...store.sessions.values()], delegations: [...store.delegations.values()], work: store.work.values() }));
  if (mark !== lastWaitMark) waiting.drop();
  return (lastWaitMark = mark);
}
/** The mark of everything on `user`'s tab bar: the page asks for the counts again when it moves. */
function tabsMark(user: string): string {
  const cells = projects.tabsFor(auth, user).map((t) => `${t.id}:${cellProxy?.badgeOf(t.id, user) ?? '-'}:${cellProxy?.downOf(t.id) ? 1 : 0}`);
  return shortHash([waitsNow(), ...cells].join('\n'));
}

/** The tab bar for `user` with each project's count of what waits on them (undefined: its cell has not said lately). */
function tabsWithCounts(user: string) {
  return withCounts(projects.tabsFor(auth, user), user, {
    cellMode: !!cfg.cellMode,
    portalOnly: isPortalOnlyHub(cfg),
    own: (u) => waitingCounts([u])[u] ?? 0,
    badgeOf: (id, u) => cellProxy?.badgeOf(id, u),
    hasCell: (id) => !!projects.cellOf(id),
    downOf: (id) => !!cellProxy?.downOf(id),
  });
}
// The portal VM's agents as their own OS account (w5598, server/agentAccount.ts): the owner's setting ("warn" while unset;
// the VM's fffctl agents switch wins), read at each start, and the owners told when one started as the portal's account
// instead or warn's check failed. A project cell's agents start through its own fff-<id>-agent.socket or not at all, its
// owners and the admin told (w8913 S2c, docs/multi-project.md 4.7).
configureAgentAccount({ setting: () => cfg.agentAccount, alert: (title, body) => notifier.host(title, body), cell: cfg.cellMode?.project });
notifier.orchestratorId = () => store.orchestratorId;
// Device approval (docs/identity.md): a member's login from a new browser waits; the owners are told.
// w8913 (review F4): a browser of one of this project's people goes to its owners; of a login of other projects only, to the admins.
auth.onDevicePending = (d) =>
  notifier.device(
    auth.account(d.username)?.displayName ?? d.username,
    d.label,
    auth.userInfo(d.username) ? identity.list().filter((u) => u.role === 'owner').map((u) => u.userId) : auth.admins(),
  );
// The data folder's disk guard (w859, server/dataGuard.ts, docs/spend.md "Data guard"): idle transcripts are compressed from
// half a disk used, those past their retention (7 days after their request closed) deleted from three quarters, and a disk the
// guard cannot get below 90% says so, once a day at most. The cost record in spend.json is never touched.
let lastGuardAlert = 0;
const guardData = async () => {
  if (isDryRun) return;
  try {
    spend.syncWork();
    markReturnedChats(store.transcriptsDir, spend);
    const guard = dataGuardSettings(cfg);
    const move = moveHolds.now(guard.movePauseDays);
    const run = await runDataGuard({ dir: store.transcriptsDir, uploads: store.uploadsDir, spend, store, config: guard, move });
    // Every pass says what it did, so that a pause or a switched-off guard is never silent (w11603).
    console.log(guardLine(run));
    if (move && guard.deleteChats && moveHolds.tell(move))
      notifier.host('Old chats are kept while a project moves', `The data guard deletes no chats until ${new Date(move.until).toISOString().slice(0, 10)}, then goes on by itself. dataGuard.movePauseDays 0 ends the pause now.`);
    if (run.error) console.warn(`data guard: ${run.error}`);
    if (run.alert && Date.now() - lastGuardAlert > 24 * 3_600_000) {
      lastGuardAlert = Date.now();
      console.warn(`data guard: ${run.alert}`);
      notifier.host('Portal data disk is filling', run.alert);
    }
  } catch (e) {
    console.warn(`data guard failed: ${(e as Error).message}`);
  }
};
setTimeout(() => void guardData(), 3 * 60_000).unref();
setInterval(() => void guardData(), dataGuardSettings(cfg).everyMinutes * 60_000).unref();
// The transcript search index (w5111, server/searchIndex.ts) is built in its own thread a little after the start, so the first
// search_transcripts does not wait for it; after the resumes (w5888: its thread took one of the two vCPUs for 65 s).
void afterResumes.then(() => warmSearchIndex(store.transcriptsDir)).catch((e) => console.warn(`transcript search: index build failed: ${(e as Error).message}`));
// Sessions that ran before the spend record existed are read from their transcripts once, then the record's repairs run once per
// session (w859, w1209, w1160, w2007; docs/spend.md "Backfill", "Corrections to history"). server/spendJobs.ts: read off the main
// thread and parsed in slices with a pause after each session, so a start never holds the loop (w2026).
setTimeout(() => {
  if (!isDryRun) void backfillSpend(store, spend);
}, 90_000).unref();
setTimeout(async () => {
  // The rest after it: its backup is of the record before anything rewrites history (w11167).
  if (!isDryRun) await repairSpend(store, spend).catch((e) => console.warn(`spend: the repairs failed: ${(e as Error).message}`));
  // w2653: past sessions' model and effort, once (docs/spend.md "The per-session record").
  if (!isDryRun) {
    const n = spend.backfillRuns();
    if (n) console.log(`spend: model and effort filled in for ${n} past sessions (w2653)`);
    // w11792: the days before spend was kept by model and account per day, once, from the turn log; after the repairs, which move turns.
    const d = await spend.rebuildPerDay().catch((e) => (console.warn(`spend: the per-day models were not read back: ${(e as Error).message}`), 0));
    if (d) {
      console.log(`spend: models per day read back from the turn log for ${d} request-days (w11792)`);
      // w11826: re-run Gemini repricing if rebuildPerDay filled zero-USD Gemini modelDays from older turn-log lines.
      const r2 = spend.repriceGemini(true);
      if (r2.requests) console.log(`spend: priced ${r2.requests} request(s) after per-day rebuild ($${r2.usd.toFixed(2)} at API list rates, w11826)`);
    }
  }
}, 150_000).unref();

// The ledger moves on (requests close, titles change, closed ones drop out after a week): the spend record follows (w859).
// w2653: and sessions the transcript backfill added since get their model and effort.
setInterval(() => {
  spend.syncWork();
  spend.backfillRuns();
}, 5 * 60_000).unref();
// Who hears about a session (docs/orchestrators.md): a person's own orchestrator only them, the dispatcher's turns
// nobody (its questions and errors the owners), a worker's finished turns the people it works for.
notifier.audience = (s, kind) => {
  const owner = agents.orchestrators.ownerOf(s);
  if (owner) return [owner.userId];
  if (agents.orchestrators.isDispatcher(s)) return kind === 'turnEnd' ? [] : identity.list().filter((u) => u.role === 'owner').map((u) => u.userId);
  // A worker's finished turn: the people it works for, and whoever wrote to it last (they may be following it).
  // Intake work nobody asked for in person (docs/intake.md) reaches people through the ledger and the heartbeat instead.
  if (s.kind === 'worker' && kind === 'turnEnd' && agents.orchestrators.intakeOnly(s.id)) return [];
  if (s.kind === 'worker' && kind === 'turnEnd') return [...new Set([...agents.orchestrators.audienceOf(s), ...(s.lastRequestedBy ? [s.lastRequestedBy] : [])].map((r) => r.userId.toLowerCase()))];
  return undefined;
};
agents.orchestrators.onPersonMessage = (from, to, text) => notifier.personMessage(from, to, text);
agents.orchestrators.onTurnBudget = (s, users, what) => notifier.turnBudget(s, users, what);
agents.standing.events.on('run', (a, run) => notifier.standingRun(a, run));
agents.standing.events.on('delegation', (d) => notifier.delegation(d));
agents.standing.events.on('delegationUpdate', (d, what) => notifier.delegationUpdate(d, what));
// The portal's host guard (docs/self-recovery.md): its data volume, RAM and the clean-up of this computer. No sandbox
// drive: the portal holds no sandboxes (w510); a machine's drive is its daemon's guard's (machine/hostGuard.ts, w466).
const cleanupEnv = { ...hostCleanupEnv(), sandboxRoots: [cfg.sandboxRoot], cacheRoots: [cfg.sandboxRoot] };
/**
 * What clean-up never touches here: the sandbox root (this host's own daemon's), the old standing agents' folders, the
 * base clone, this app and its data, and the temp folders of agents running now.
 */
const hostCleanupGuard = (): CleanupGuard => ({
  keep: [...cfg.protectedPaths, cfg.sandboxRoot, cfg.standingRoot, cfg.repo.basePath, ROOT, cfg.dataDir, cfg.hostGuard.devDriveVhdx].filter(Boolean),
  // The orchestrators, and the agents this host's own daemon runs (they get their temp folder under the same %TEMP%).
  // And those of stopped ones that are not closed, or not for 30 minutes yet (w11652).
  inUse: [...[...sessions.sessions.values()].filter((s) => s.live && (!s.info.machineId || store.machines.get(s.info.machineId)?.local)).map((s) => sessionTempDir(os.tmpdir(), s.info.id)), ...hostTemps.waitingDirs()],
  home: cleanupEnv.home,
});
/** w11652: the temp folders of workers in this host's system temp folder, by the daemon's rule for a closed worker's. */
const hostTemps = new HostWorkerTemps({
  roots: [os.tmpdir(), cleanupEnv.tmp],
  file: path.join(cfg.dataDir, 'removed-worker-temps.json'),
  notClosed: (ids, removed) => machines.notClosed(ids, removed),
  saidDone: (id, removed) => machines.saidDone(id, removed),
  procs: () => realUnityDeps(process.platform === 'win32' || process.platform === 'linux' ? process.platform : 'darwin').procs(),
  places: () => procPlaces(),
  log: (line) => console.log(line),
});
bus.on('event', hostTemps.heard);
setInterval(() => void hostTemps.look().catch((e) => console.log(`worker temp folders here: ${(e as Error).message}`)), 30_000).unref();
/**
 * Where agents work on this host, for the stale-output rules (w459): its own daemon's sandboxes (that daemon cleans
 * nothing itself, machines.cleanupFor), each with whether its editor is known to be stopped, and the base clone.
 */
const hostStalePlaces = (): StalePlace[] => {
  const stopped = (state: string) => state === 'stopped' || state === 'crashed';
  const local = machines.local();
  return [
    ...(local?.sandboxes ?? []).filter((s) => s.status === 'ready').map((s) => ({ id: `${local!.id}/${s.id}`, path: s.path, kind: 'sandbox' as const, editorRunning: !stopped(s.unity.state) })),
    { id: 'base clone', path: cfg.repo.basePath, kind: 'clone' as const },
  ];
};
const hostHealth = new HostHealthMonitor({
  cfg,
  // With the filesystem type and the device: a RAM-backed temp folder is never the disk (w566).
  statfs: volumeStat,
  exists: (p) => fs.existsSync(p),
  mem: () => ({ free: os.freemem(), total: os.totalmem() }),
  // No sandboxes, editors or drive of its own (w510): those are each machine's daemon's, this host's own daemon's too.
  sandboxes: () => [],
  sessions: () => [...store.sessions.values()],
  watchDrive: () => false,
  startEditor: async () => undefined,
  stopEditor: async () => undefined,
  interrupt: (id) => sessions.get(id).interrupt(),
  tell: (id, text) => void sessions.send(id, text, 'system', undefined, { bypassGate: true }),
  report: (title, body) => {
    console.log(`host guard: ${title}: ${body}`);
    notifier.host(title, body);
    const orch = store.orchestratorId;
    if (orch) {
      try {
        sessions.send(orch, `[host] ${title}. ${body}`, 'system');
      } catch {
        // the orchestrator is not there; the notification still went out
      }
    }
  },
  runHelper: async (action) => ({ action, ok: false, at: new Date().toISOString(), detail: 'the portal has no sandbox drive (w510)' }),
  cleanup: {
    pass: async (low, opts) => {
      await hostTemps.look();
      const guard = hostCleanupGuard();
      const libraries = cfg.hostGuard.cleanup.libraryDeleteDays > 0 ? { roots: [cleanupEnv.home], deleteDays: cfg.hostGuard.cleanup.libraryDeleteDays } : undefined;
      const settings = staleOutputSettings(cfg.hostGuard.cleanup.staleOutput);
      // A sandbox's Builds/ is the stale-output rules' (attributed, or listed): the old 7-day age rule only when they are off.
      // Scene archives (w10378) are only listed here, never removed: the sandboxes are their own daemon's.
      const env = { ...cleanupEnv, ...(settings.mode === 'off' ? {} : { sandboxRoots: [] }), sceneArchives: hostSceneArchives(settings) };
      return cleanupPass({
        opts,
        guard,
        mode: settings.mode,
        regular: () => planCleanup({ rules: cleanupRules(env, cfg.hostGuard.cleanup), guard, low, critical: opts.critical, libraries }),
        stale: () => planStaleOutput({ places: hostStalePlaces(), nightlyRoots: settings.nightlyRoots ?? defaultNightlyRoots(), ctx: staleContextOf(store.work.values()), settings, guard }),
        busyNow: hostTemps.busyNow,
      });
    },
    consumers: () => biggestConsumers(cleanupEnv, [cfg.hostGuard.devDriveVhdx].filter(Boolean)),
    stale: async () => (await staleUnityLibraries([cleanupEnv.home], cfg.hostGuard.cleanup.libraryReportDays)).filter((l) => !neverDelete(l.path, hostCleanupGuard())),
    log: (e) => appendCleanupLogOffLoop(cfg.dataDir, e, (m) => console.warn(m)),
    staleAt: staleAtFile(cfg.dataDir),
    // The disk is the volume(s) of the home folder and the data; the temp folder is shown apart (in the VM a tmpfs of half
    // the RAM, which as "the disk" read 1.9 GB free while the disk had 101 GB, w566).
    diskPaths: () => [cleanupEnv.home, cfg.dataDir],
    tempPaths: () => [cleanupEnv.tmp],
  },
  changed: (h) => {
    host.health = h;
    broadcast({ type: 'host', host: { ...host, drain: drainer.status } });
  },
  log: (line) => console.warn(line),
});
// A machine's own host guard (w466: BEAST's daemon, its drive, disks and reaper) reports like this host's.
machines.hostReport = (id, title, body) => {
  console.log(`host guard on ${id}: ${title}: ${body}`);
  notifier.host(`${id}: ${title}`, body);
  // w9543: a Dev Drive grow a machine update asked for: into its report, or a follow-up to the person's orchestrator.
  agents.ops.devDriveHostReport(id, title, body);
  const orch = store.orchestratorId;
  if (orch) {
    try {
      sessions.send(
        orch,
        withOutsideText(`[host ${id}] Host guard report.`, { kind: 'computer', id }, [title, body].filter(Boolean).join('\n')),
        'system',
      );
    } catch {
      // the orchestrator is not there; the notification still went out
    }
  }
};
agents.hostHealth = hostHealth;
// The path from the internet through Funnel to this portal, as the FFBox host's watchdog reports it (w681, server/pathHealth.ts).
const pathHealth = new PathHealthMonitor({
  read: filePathHealth(process.env.FFF_PATH_HEALTH_FILE || PATH_HEALTH_FILE),
  now: () => Date.now(),
  changed: (h) => {
    host.pathHealth = h;
    broadcast({ type: 'host', host: { ...host, drain: drainer.status } });
  },
  report: (title, body) => {
    console.log(`path health: ${title}: ${body}`);
    if (isDryRun) return;
    notifier.host(title, body);
    const orch = store.orchestratorId;
    if (orch) {
      try {
        sessions.send(orch, `[host] ${title}. ${body}`, 'system');
      } catch {
        // the orchestrator is not there; the notification still went out
      }
    }
  },
  log: (line) => console.warn(line),
});
// w8913 (§4.8): path health, the unit watchdog and host health watch the host; a cell reads none of them.
if (!hubOnlySkips('path health')) {
  setInterval(() => pathHealth.tick(), 15_000);
  setTimeout(() => pathHealth.tick(), 5000); // after the drainer (the banner broadcast reads it)
}
// What the VM's unit watchdog (fff-health, every 30 s) restarted and why (server/unitWatchdog.ts).
const unitWatchdog = new UnitWatchdogMonitor({
  read: fileUnitWatchdog(process.env.FFF_UNIT_WATCHDOG_FILE || path.join(cfg.dataDir, UNIT_WATCHDOG_FILE)),
  now: () => Date.now(),
  changed: (u) => {
    host.unitWatchdog = u;
    broadcast({ type: 'host', host: { ...host, drain: drainer.status } });
  },
  report: (title, body) => {
    console.log(`unit watchdog: ${title}: ${body}`);
    if (isDryRun) return;
    notifier.host(title, body);
    const orch = store.orchestratorId;
    if (orch) {
      try {
        sessions.send(orch, `[host] ${title}. ${body}`, 'system');
      } catch {
        // the orchestrator is not there; the notification still went out
      }
    }
  },
  log: (line) => console.warn(line),
});
if (!hubOnlySkips('unit watchdog')) {
  setInterval(() => unitWatchdog.tick(), 15_000);
  setTimeout(() => unitWatchdog.tick(), 5500);
}
// A project's own portal that stopped answering, and its return, told to the owners (server/cellDownAlert.ts, w11540).
const cellDownFile = path.join(cfg.dataDir, CELL_DOWN_FILE);
const cellDown = cellProxy
  ? new CellDownAlert({
      now: () => Date.now(),
      answering: (id) => cellProxy.answering(id),
      unit: (id) => (unitWatchdog.status?.silentMinutes === undefined ? unitWatchdog.status?.units.find((u) => u.unit === `fff-cell@${id}.service`) : undefined),
      load: () => {
        try {
          return JSON.parse(fs.readFileSync(cellDownFile, 'utf8'));
        } catch {
          return undefined;
        }
      },
      save: (v) => {
        try {
          writeJsonDurable(cellDownFile, v);
        } catch (e) {
          console.warn(`cell down alert: could not write ${CELL_DOWN_FILE}: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
      report: (title, body) => {
        console.log(`cell down alert: ${title}: ${body}`);
        if (isDryRun) return;
        notifier.host(title, body, auth.admins());
        const orch = store.orchestratorId;
        if (orch) {
          try {
            sessions.send(orch, `[host] ${title}. ${body}`, 'system');
          } catch {
            // the orchestrator is not there; the notification still went out
          }
        }
      },
    })
  : undefined;
// A project's own portal with no computer connected, told to its owners and the admins (server/noComputersAlert.ts, w11545).
const noComputersFile = path.join(cfg.dataDir, NO_COMPUTERS_FILE);
const noComputers = cellProxy
  ? new NoComputersAlert({
      now: () => Date.now(),
      load: () => {
        try {
          return JSON.parse(fs.readFileSync(noComputersFile, 'utf8'));
        } catch {
          return undefined;
        }
      },
      save: (v) => {
        try {
          writeJsonDurable(noComputersFile, v);
        } catch (e) {
          console.warn(`no computers alert: could not write ${NO_COMPUTERS_FILE}: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
      report: (project, title, body) => {
        console.log(`no computers alert: ${title}: ${body}`);
        if (isDryRun) return;
        const owners = cellProxy.peopleOf(project).filter((u) => u.role === 'owner').map((u) => u.userId);
        notifier.host(title, body, [...new Set([...auth.admins(), ...owners])]);
      },
    })
  : undefined;
const watchedCells = (): WatchedCell[] =>
  projects.cells().map((c) => {
    const p = projects.list().find((x) => x.id === c.id);
    return { id: c.id, name: p?.name ?? c.id, ...(c.hubRelease ? {} : { machine: p?.cell?.machine ?? c.host }) };
  });
agents.providers = providers;
// w11544: the cells the ops worker may be asked to start: this server's own, not archived, on the hub's release.
agents.startableCells = () => watchedCells().filter((c) => !c.machine).map((c) => ({ id: c.id, name: c.name }));
agents.max = max;
// waiting_on_person's decided check reads the pull request's diff (w2085), under the request's person's GitHub token.
agents.prDiff = async (ref, w) => {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
  if (!m) throw new Error(`"${ref}" is not owner/repo#123`);
  const r = await ghRunner(githubPersonOf(githubPersonForWork(cfg, w), w, identity.systemPayer().userId), `the diff of ${ref}`)('gh', ['pr', 'diff', m[2], '-R', m[1]], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`gh pr diff ${ref}: exit ${r.code}`);
  return r.stdout;
};
// The intake (docs/intake.md): Discord and FFBox into the work ledger. Everything in it is off unless config intake
// switches it on; the hooks below only record what already arrives while it is off.
const intake = new IntakeManager({
  cfg,
  store,
  identity,
  orchestrators: agents.orchestrators,
  discord: max,
  pushBoard: (ref, answer) => providers.pushBoard(ref, answer),
  pushReportFixed: (fix) => providers.pushReportFixed(fix),
  pushReportObsolete: (o) => providers.pushReportObsolete(o),
  // A nightly request's whole night (w2613): filed as a report on it, so a worker off the lab reads every scenario.
  fileReport: (w, title, body) => {
    const r = reports.file({ title, kind: 'other', body, note: 'filed by the nightly intake' }, { id: w.id, title: w.title, requesters: w.requesters }, undefined);
    agents.orchestrators.reportFiled(w.id, r.report, r.created);
    agents.onReport?.(r.report);
    return r.report.id;
  },
  // An FFBox request's card summary (w3602): its conversation's newest turn, read through the connector.
  conversation: async (id) => conversationView(id, await providers.query('conversation', { id: conversationQueryId(id), offset: 0, limit: 5 })),
  // FFBox runs ffbox master, which takes maybe: no offer list gates it (docs/ffbox-connector-contract.md, "No negotiation").
  takesMaybe: () => true,
  // The nightly run's key (w864): minted at each fire under one name, so the night before's dies; redacted from now on.
  // w6761: an extra key for the same night after a portal restart goes under a name of its own (nightly-run.<time>), so
  // the night holding the first keeps it; each fire's plain mint revokes those too.
  mintNightlyKey: (extra) => {
    if (!extra) for (const k of auth.apiKeyInfos()) if (k.name.startsWith('nightly-run.')) auth.revokeApiKey(k.name);
    const key = auth.createApiKey(extra ? `nightly-run.${Date.now().toString(36)}` : 'nightly-run', undefined, 'nightly');
    addSecretValues([key]);
    return key;
  },
  // The nightly Steam lobby test (w11661): its two workers, and its password masked wherever FF Factory writes.
  steamPairHost: agents.steamPairHost(),
  addSecret: (value) => addSecretValues([value]),
});
// w8913 (§4.8): the intake (nightly, FFBox, Discord) and the bug threads are the host's; a cell starts neither.
if (!projectFeatureSkips('intake')) intake.start();
// Every bug thread has an owner (w1783, docs/intake.md): an owner's acknowledgement files their request, and the coverage
// check files each crash, hang or desync thread nothing owns (w11574). Read from FFBox's stored copy (the portal holds no Discord token;
// FFBox's bug_threads and thread_messages queries); nothing reaches Discord. On unless config intake.bugThreads says off.
const bugThreads = new BugThreadWatch({
  cfg,
  store,
  identity,
  orchestrators: agents.orchestrators,
  discord: new FfboxBugThreads(providers),
  helper: agents.helperDeps,
  onSpend: (usd, models, login, account) => {
    spend.recordSystem('_standing:bug-threads', new Date().toISOString(), models, account, login, 'bug-threads judge');
    usage.recordExtra(usd);
  },
  conversations: () => providers.conversations(500),
});
if (!projectFeatureSkips('bug threads')) bugThreads.start();
agents.nightlyKeyFor = (ids, portalUrl) => intake.nightlyRunEnv(ids, portalUrl);
agents.steamPairs = intake.steamPairs;
// The nightly merge review's jobs (w905): filed from its worker's final message, as the Sentry's delegations were.
agents.nightlyWorkerTurn = (ids, text) => intake.onNightlyWorkerTurn(ids, text);
// The ledger cleanup (docs/orchestrators.md, "Ledger cleanup"): requests whose PRs merged close, quiet ones stall.
const ledgerSweep = new LedgerSweep({
  cfg,
  store,
  orchestrators: agents.orchestrators,
  resume: (id, text) => void sessions.send(id, text, 'system'),
  startWaits: (id) => sessions.startWaits(id),
  limitsClear: (s) => limitsClearFor(s),
  intakeMerged: () => intake.checkMerged(false),
  // A request whose last step is machine updates closes once each connected machine runs its merge (w631).
  daemons: () => machines.daemonVersions(),
}).start();
// Blocked requests (w643, docs/orchestrators.md "Waiting, Queued, Blocked"): each starts by itself when its blocker clears.
let nightlyAt: number | undefined;
const githubStatus = new GithubStatus();
// w9702 / w10750 / w10758: the CI priority queue (server/ciQueue.ts), read and acted on with the portal's token; ci_hold lists it.
// w11565: only the portal that looks after the game's repositories polls them, or could act on what it reads.
const gameCi: { repos?: readonly [] } = ownsGameCi(cfg) ? {} : { repos: [] };
if (gameCi.repos) agents.orchestrators.ciElsewhere = "Final Factory's own portal looks after the CI of ffu and FinalFactory (its queue, its trunks' state, mass merges); this one does not poll them";
const ciQueue = new CiQueueWatch({
  ...gameCi,
  ledger: agents.orchestrators,
  gh: (repo) => ghRunner(undefined, `w9702 CI queue on ${repo}`),
  conflictsMode: () => cfg.ciQueueConflicts,
  onceGreenFirst: () => cfg.ciOnceGreenFirst,
  scaleMode: () => cfg.ciQueueScale,
  earlyConflictFront: () => cfg.ciEarlyConflictFront,
});
agents.orchestrators.ciQueueListing = () => agents.orchestrators.ciElsewhere ?? ciQueue.listing();
// w10234: persist the deploy timestamp of the broken-test trunk hold rule once so pre-deploy test failures are never counted.
if (!store.settings.trunkTestWatchSince) store.putSettings({ trunkTestWatchSince: new Date().toISOString() });
// w11793: what the game review's merge check reads.
agents.orchestrators.readGamePr = (repo, pr, userId) => readGamePr(ghRunner(userId, `the files of ${repo}#${pr}`), repo, pr);
const blockerWatch = new BlockerWatch({
  store,
  otherLedgers: (ref, h) => withOtherLedgers({ cfg, store }, ref, h),
  orchestrators: agents.orchestrators,
  // w9701 / w10234: PR CI held while a repo's trunk does not build or has a broken test, and an operator's mass merge.
  trunkWatch: new TrunkWatch({
    ...gameCi,
    ledger: agents.orchestrators,
    gh: (repo) => ghRunner(undefined, `w9701 trunk hold on ${repo}`),
    testFailures: (repo, since) => recentPrGateTestFailures(testHistory, repo, since),
    testPasses: (repo, test, since) => recentTestPasses(testHistory, repo, test, since),
    trunkTestFailures: (repo, runId) => trunkRunTestFailures(testHistory, repo, runId),
    testBreakSince: store.settings.trunkTestWatchSince,
    linuxGpuSince: () => linuxGpuSince((sql, ...args) => testHistory.allApart(sql, ...args)),
  }),
  // w9702 / w10758: the CI priority queue: PR gate runs past the free runners held back, admitted by priority on today's trunk.
  ciQueue,
  scaleMode: () => cfg.ciQueueScale,
  freshRecheckMax: () => ciFreshRecheckMaxOf(cfg.ciFreshRecheckMax),
  clashCheckOn: () => clashCheckOn(cfg.ciClashCheck),
  staleFilesOn: () => staleFilesOn(cfg.ciStaleFilesCheck),
  portalSha: () => appVersion().sha,
  daemonSha: (id) => agents.daemonSha?.(id),
  // w2474: online once its daemon has said hello on this link, not when the socket opens: the hello lifts the waits of
  // workers that ran on through the drop (Machines.workersLived), so the watch never resumes one still mid-turn.
  online: (id) => (store.machines.has(id.toLowerCase()) ? machines.hasHello(id.toLowerCase()) : undefined),
  paused: (id) => !!store.machines.get(id.toLowerCase())?.pause?.paused,
  workerAway: (id) => agents.workerAway(id),
  // A usage gate naming a vault token (w1109: the dispatcher token's stop) clears when an account the waiting request's person
  // may use can serve a worker (w11701; with no known person, one of the token's owner's); any other account when its meters are clear.
  usageClear: (account, gate, waiter) => gateServes(account, agents.orchestrators.gateWho(waiter, gate), gateFacts) ?? accountClear(account),
  disk: (id) => machines.diskRoom(id),
  ffuSlot: (id, session) => agents.ffuSlotTurn(id, session),
  nightlyAt: () => nightlyAt,
  room: () => agents.roomNow(),
  roomFacts: () => agents.roomFacts(),
  // w6769: the look's last synchronous steps read places() and the claims once between them.
  placementOnce: (fn) => agents.placementRead(fn),
  placementChanged: () => agents.placementReadChanged(),
  legacyPairs: () => agents.recheckLegacyPairs(),
  // w2079: a worker whose work a resume's move is carrying away is not lost: the sweep leaves it be.
  queued: (id) => sessions.hasQueued(id) || agents.isMoving(id),
  // w2422: a worker whose own check-in is pending comes back by itself; its reported wait is not recorded for it.
  checkInPending: (id) => agents.waker.pending(id) !== undefined,
  workLive: (of) => agents.workLive(of),
  benchResume: () => agents.resumeBenchWaits(),
  awayMove: () => agents.moveAwaySteps(),
  githubPerson: (w) => githubPersonOf(githubPersonForWork(cfg, w), w, identity.systemPayer().userId),
  // w8934: a merge on green of FF Factory's own repository, only for a request every person of which is an owner of Final Factory.
  ownerOnlyMerge: (w, ref) => {
    const key = ownerOnlyRepoOf(ref);
    // Every session on the request counts too (its own requester, whoever messaged it), not only the request's people.
    const ok =
      !key ||
      (githubAuthority({ cellMode: !!cfg.cellMode, people: requestPeople(w, tokenPersonForWork(cfg, w)), payer: identity.systemPayer().userId, roleOf: (u) => portalRoleOf(identity.get(u)) }) &&
        (w.sessionIds ?? []).every((id) => agents.sessionGithubAuthority(id) !== false));
    return ok ? undefined : ownerOnlyWhy(key!, 'Merging a pull request of');
  },
  // w3110: the merge-on-green pilot's Evidence check runs here, on the portal: its own checkout of the plugin repo.
  evidenceScript: () => portalPrEvidence({ dataDir: cfg.dataDir, run: runProc }),
  // w4925: a pair run of a commit whose CI failed to compile ends with the errors before its legs run players.
  compile: (repo, sha, person) => ghCompileVerdict(repo, sha, ghRunner(person, `the compile of ${sha.slice(0, 10)}`)),
  // w7760: an open GitHub Actions or Webhooks incident holds the "no CI run after 10 min" wake (cached a minute, fail open).
  githubStatus: () => githubStatus.read(),
});
// w6381: the board check's concepts made in slices soon after a start, before FFBox's first board_check needs them all at once.
setTimeout(() => void agents.orchestrators.boardWarmed(intake.settings.lookbackDays), 5_000).unref();
agents.blockerWatch = blockerWatch;
// A usage gate keeps the pool's own name for its ref and the hold's end (w1126: "vault-lothsahn-1" never matched and never cleared).
agents.usageRef = (ref, who) => usageRefOf(ref, who);
// w8685: a usage gate naming a pool its person no longer runs on is released or moved when their pool setting changes.
agents.usagePool = (ref, who) => usagePoolOf(ref, who, gateFacts);
// w8737: an owner's orchestrator lists and clears token-out marks (clear_token_mark); a clear polls at once, as the button does.
agents.tokenMarks = {
  list: () => usage.outsList(),
  clear: (which, by) => {
    const cleared = usage.clearOuts(which, by);
    if (cleared.length) usage.refreshNow();
    return cleared;
  },
};
// A ci: wait is checked against its pull request when set (w907): a conflict or a push that did not land is refused.
agents.prHealth = async (ref) => withOtherLedgers({ cfg, store }, ref, await ghPrHealth(ref, ghRunner(undefined, `the head of ${ref}`)));
// w4498: merge on green runs the merge's Evidence check when it is armed, so a PR that would be refused is refused then.
agents.prEvidence = (ref) => ghEvidenceRefusal(ref, ghRunner(undefined, `the Evidence check of ${ref}`), () => portalPrEvidence({ dataDir: cfg.dataDir, run: runProc }));
// Whether the blocker watch can read CI at all (w889): measured at start and every half hour, said loudly when it cannot.
const ciRead = new CiReadWatch({
  repo: () => repoSlug(cfg.repo.url),
  runner: () => ghRunner(undefined, 'the CI-read health check'),
  report: (title, body) => hostNotice(title, body),
}).start();
/** A loud notice (w889, w904): the server log, the host notification and a [host] message to the dispatcher. */
function hostNotice(title: string, body: string) {
  console.warn(`${title}: ${body}`);
  notifier.host(title, body);
  sendDispatcherNotice(`[host] ${title}. ${body}`);
}
sendDispatcherNotice = (line) => agents.orchestrators.toDispatcher(line);
agents.daemonSha = (id) => machines.daemonVersions().find((d) => d.id === id.toLowerCase())?.sha;
agents.lastDaemonSha = (id) => machines.lastDaemonCommit(id.toLowerCase());
// The orchestrators' base clone, kept on origin's newest code (w467, server/baseRefresh.ts; config repo.refreshMinutes).
startBaseRefresh(cfg, console.log, hostNotice);
max.onEvent = (ev) => intake.onMaxEvent(ev);
providers.onConversation = (c) => intake.onConversation(c);
providers.onRequest = (m) => intake.onRequest(m);
providers.onBoardCheck = (m) => intake.onBoardCheck(m);
// w6381: a board_check waits for the warm-up above (started now if it has not yet) rather than making it all in one go.
providers.boardReady = () => agents.orchestrators.boardWarmed(intake.settings.lookbackDays);
providers.onWorkReply = (m) => intake.onWorkReply(m);
providers.onResult = (m) => intake.onResult(m);
// FFBox operators' ffdev turns handed over (docs/ffbox.md, "Dev requests"): filed as the operator's mapped person's own.
providers.dev = new DevRequests(
  {
    cfg,
    identity,
    orchestrators: agents.orchestrators,
    attachments,
    // w5896: what FFBox hands over besides an operator's own words is a third party's text relayed: it demotes a person's turn.
    sendFiles: (id, text, files, requestedBy) => agents.sendWithAttachments(id, text, 'system', { attachments: files, requestedBy, relay: true }),
    sendText: (id, text, requestedBy) => void sessions.send(id, text, 'system', undefined, { requestedBy, relay: true }),
    // An operator's own authenticated words: a turn of theirs, as if typed in FF Factory (w831).
    sendAsPerson: (person, text) => void agents.operatorTurn(person, text),
  },
  providers.devLink(),
);
// A linked request's branch, PR, merge, release or end goes to FFBox as a dev_update (queued until FFBox confirms it),
// on every work event and once a minute for what changes without one (a worker's PR opening).
bus.on('event', (e) => {
  if (e.type === 'work') providers.dev?.workChanged(e.item);
});
setInterval(() => providers.dev?.recheck(), 60_000).unref();
agents.orchestrators.onIntakeAttention = (w, what) => notifier.intake(w, what, (what === 'design' && w.flag ? w.flag.for : agents.orchestrators.reviewers()).map((r) => r.userId));
if (!hubOnlySkips('host health') && cfg.hostGuard.pollSeconds > 0) {
  setInterval(() => void hostHealth.tick(), cfg.hostGuard.pollSeconds * 1000);
  setTimeout(() => void hostHealth.tick(), 5000);
}
if (!auth.hasUsers()) console.warn(cfg.cellMode ? 'No people yet: the hub sends them (PUT /internal/people).' : 'No users yet. Create one on this machine: node server/user.ts <username>');
const cutOff = agents.boot();
// agents.boot() starts no ops worker in a cell; MachineRollout runs link-only for standalone cell machines (w10802).
if (cfg.cellMode) offInCell.push('ops worker', 'AutoDeploy');
// Once, on the first start with w643: requests queued with a note naming what they wait on become Blocked on it, and the
// dispatcher gets the before and after of every open and stalled request (data/w643-migration.md).
runWaitsMigration({
  dataDir: cfg.dataDir,
  items: () => [...store.work.values()],
  block: (id, b, line) =>
    void agents.orchestrators.ledgerEdit(id, line, (x) => {
      x.status = 'blocked';
      x.blocked = b;
    }),
  live: () => agents.workLive(),
  portalSha: appVersion().sha,
  machines: [...store.machines.keys()],
  tell: (text) => agents.orchestrators.toDispatcher(text),
});
// Once, on the first start with w8945, at the hub: FF Factory's own requests move to the portal's ledger with their ids,
// notes, chats, timers and wakes, after a backup; the plan and the counts before and after are in data/w8945-portal-ledger.md.
if (!cfg.cellMode)
  runPortalLedgerMigration({
    dataDir: cfg.dataDir,
    gameRepo: cfg.repo?.url,
    items: () => [...store.work.values()],
    move: (id, line) => {
      const w = store.work.get(id);
      if (!w) return;
      moveOne(w, line, new Date());
      store.putWork(w);
    },
    flush: () => store.flush(),
  });
blockerWatch.start();
// w7754: a batch culprit's revert, in the game repo and ffu alike, is a pull request FF Factory opens and merges on green
// (server/batchRevert.ts, docs/intake.md "Reverting a batch culprit"); what it cannot merge goes to the ops people.
const batchReverts = new BatchReverts({
  dataDir: cfg.dataDir,
  person: () => identity.systemPayer().userId,
  toOps: (text) => {
    const people = OPS_PEOPLE.map((id) => identity.requester(id)).filter((r): r is Requester => !!r);
    console.warn(text);
    agents.orchestrators.toPeople(people.length ? people : [identity.systemPayer()], text);
  },
  // The culprit's request hears a revert FF Factory cannot merge and reverts by hand (w7779's review).
  toRequest: (id, a) => agents.orchestrators.revertFailed(id, a),
  // w10234: if a revert conflicts or fails to merge and no open culprit request takes it, file a frantic fix.
  fileFranticFix: (p, what) => agents.orchestrators.fileRevertConflictFix(p, what),
});
// w10234: let the CI queue and freshness check recognize open automatic batch-revert PRs as trunk fixes.
agents.orchestrators.pendingReverts = (repo) => batchReverts.pending().filter((p) => p.repo.toLowerCase() === repo.toLowerCase()).map((p) => p.revert);
// w8913: the game repo's and ffu's CI watches are the hub's (Final Factory's): a cell would act on those repos with the
// machine's gh login (a BEAST trial cell tried to open three ffu reverts), so none of them starts there.
if (!projectFeatureSkips('batch reverts')) batchReverts.start();
// A red master batch of the game repo goes back to the culprit PR's request as an urgent request to land the fix again,
// after FF Factory opened the revert (w1180, w7754, docs/intake.md).
const masterBatch = new MasterBatchWatch({ cfg, store, identity, orchestrators: agents.orchestrators, reverts: batchReverts });
if (!projectFeatureSkips('master batch watch')) masterBatch.start();
// w11716: a scheduled workflow red twice in a row on a trunk files one request, FF Factory's own repo included.
const scheduledRuns = new ScheduledRunsWatch({
  cfg,
  orchestrators: agents.orchestrators,
  gh: (repo) => ghRunner(identity.systemPayer().userId, `w11716 scheduled runs of ${repo}`),
  who: () => identity.systemPayer().userId,
}).start();
// w5914: a worker's "no other route" for a shell command files a request to build that route, and the waiting cards are
// denied with the route once it deploys (server/routeRequests.ts, docs/bash-nudge.md).
const routeRequests = new RouteRequests({ store, sessions, orchestrators: agents.orchestrators, systemPayer: () => identity.systemPayer(), lookbackDays: () => intakeSettings(cfg).lookbackDays, portalSha: () => appVersion().sha }).start();
// ffu's post-merge revert verdicts to the reverted PR's request (w4930).
const ffuPostMerge = new FfuPostMergeWatch({
  cfg, store, identity, orchestrators: agents.orchestrators, reverts: batchReverts,
  linuxGpuSince: () => linuxGpuSince((sql, ...args) => testHistory.allApart(sql, ...args)),
  // w7904: the culprit job's verdict labels the red main run's failures in the per-test history.
  onVerdict: (repo, v) => void testHistory.idle().then(() => testHistory.noteMainVerdict(repo, v)).catch((e: Error) => console.warn(`test history: ffu verdict: ${e.message}`)),
});
if (!projectFeatureSkips('ffu post-merge watch')) ffuPostMerge.start();
const testHistoryCi = new TestHistoryCi({ cfg, history: testHistory, identity, log: (line) => console.log(line) });
if (!projectFeatureSkips('CI test history')) testHistoryCi.start();
const ciMetricsCollector = new CiMetricsCollector({ cfg, history: testHistory, store, identity, log: (line) => console.log(line) });
if (!projectFeatureSkips('CI metrics collector')) {
  ciMetricsCollector.start();
  // w11690: a portal that counts no pull requests has no limit on them.
  agents.orchestrators.openPrCount = (repo) => ciMetricsCollector.openPrs(repo);
  agents.orchestrators.openPrAdjust = { readings: (repo) => ciMetricsCollector.openPrReadings(repo), load: (repo) => ciMetricsCollector.openPrAdjustState(repo), save: (repo, state) => void ciMetricsCollector.saveOpenPrAdjustState(repo, state) };
}
const ciMetricsDaily = new CiMetricsDailyJob({
  cfg,
  history: testHistory,
  store,
  identity,
  orchestrators: agents.orchestrators,
  spend,
  // w10758: alert lothsahn's FF Factory chat when gates/merged PR rises while the FFU PR backlog grows.
  alertChat: (text) => agents.ciMetricsAlert(text),
  log: (line) => console.log(line),
});
if (!projectFeatureSkips('CI metrics daily check')) ciMetricsDaily.start();
const gateTuning = new GateTuningJob({ cfg, history: testHistory, store, identity, orchestrators: agents.orchestrators, log: (line) => console.log(line) });
if (!projectFeatureSkips('gate tuning')) gateTuning.start();

let lastSystem: SystemStats | undefined;

/** The people the Settings pool menu lists (w1717, w10803), from the vault's metadata: no token is opened for it. */
function poolPeople(): PoolPerson[] {
  return poolPeopleFrom(vault.list(), identity.list());
}

/** When each session last changed, for a reconnecting page's state (w5907, server/pageState.ts). */
const sessionRevs = new SessionRevs(undefined, { ready: false });
// w6382: kept across restarts with a content key per session, so a page that reconnects after one keeps the sessions
// it holds unchanged. Saved in the background once loaded, and at every stop (stopServer) so the last revs a page saw
// are in it.
const sessionRevsFile = new SnapshotFile(
  path.join(cfg.dataDir, SESSION_REVS_FILE),
  () => JSON.stringify(sessionRevs.saved(store.sessions)),
  { delayMs: 5_000, intervalMs: 30_000, generations: 0, label: 'session revs' },
  () => sessionRevs.savedAsync(store.sessions),
);
/** What each page connect's pageSessions worked out, kept while a session is unchanged (w6382). */
const pageSessionsCache = new PageSessionsCache();
// w6456: a page copy that gains or loses its report is a new rev, so a reconnect after any gap gets it again.
pageSessionsCache.onCopy = (id, withResult) => {
  if (sessionRevs.pageCopy(id, withResult) && sessionRevs.isReady) sessionRevsFile.changed();
};
bus.on('event', (e: ServerEvent) => {
  sessionRevs.note(e);
  pageSessionsCache.note(e);
  if (e.type === 'session' && e.session) {
    sessionSourcesMap?.set(e.session.id, { id: e.session.id, source: sourceOf(e.session), live: e.session.status !== 'stopped' && e.session.status !== 'error' });
    sessionSourcesArr = undefined;
  } else if (e.type === 'session_removed' && e.id) {
    sessionSourcesMap?.delete(e.id);
    sessionSourcesArr = undefined;
  }
  if (sessionRevs.isReady && (e.type === 'session' || e.type === 'session_removed')) sessionRevsFile.changed();
});
{
  const t0 = performance.now();
  void sessionRevs.load(readJsonDurable(path.join(cfg.dataDir, SESSION_REVS_FILE), { check: checkObject, generations: 0 }), store.sessions).then(({ kept, changed }) => {
    console.log(`session revs: ${kept} kept, ${changed} changed since the last run (${Math.round(performance.now() - t0)} ms)`);
    sessionRevsFile.changed();
  });
}
/** Flush the session revs at a stop; not before they are loaded, which would save over the last run's. */
const flushSessionRevs = () => {
  if (sessionRevs.isReady) sessionRevsFile.flushSync();
};

/**
 * The app as `user` (a login name) sees it: their own orchestrator is the home chat (made on first sight). `have`: the
 * sessionsRev of the state a reconnecting page holds (w5907): its sessions part then holds only what changed since.
 */
function appState(user: string | undefined, have?: string | null, phases?: [string, number][], placed?: PagePlaced): AppState {
  // w5533: only a signed-in login gets a state; a page whose login is gone is closed before it gets here (openPages).
  const me = auth.userInfo(user);
  if (!me) throw new HttpError(401, 'login required');
  const lap = phaseLap(phases);
  const mine = agents.orchestrators.personalFor(me, isPortalOnlyHub(cfg));
  lap('personal');
  // w6336: one placement pass for the whole build (it changes no placement). Outside one, each machine's free() rebuilt
  // every sandbox's claims over all sessions, and roomNow/roomExtras computed places() three times: 0.6-1.2 s of the
  // page's connect (stall profiles 2026-11-27, appState > free > claimedBy > claims).
  // w6428: and each sandbox's FREE once (Agents.pageRead): placesNow asked it twice more after the machine views.
  return agents.pageRead(() => appStateIn(me, mine, have, lap, placed));
}

/** w10983: the parts of a page's first state that placement works out, built one turn of the loop before the rest. */
interface PagePlaced {
  seq: number;
  machines: Map<Machine, Machine>;
  room: ReturnType<typeof agents.roomNow>;
  roomExtras: ReturnType<typeof agents.roomExtras>;
}
function pagePlaced(phases: [string, number][]): PagePlaced {
  const lap = phaseLap(phases);
  return agents.pageRead(() => {
    const seq = machineSends.seq;
    const views = new Map(machines.list().map((m) => [m, machineView(m)]));
    lap('machines');
    const room = agents.roomNow();
    const roomExtras = agents.roomExtras();
    lap('room');
    return { seq, machines: views, room, roomExtras };
  });
}

/**
 * w6382: times the phases of a state's build for the 'page socket open' line (pageSockets.ts phasesOf): each call ends
 * the phase begun at the call before. A no-op without `phases` (/api/state).
 */
function phaseLap(phases: [string, number][] | undefined): (name: string) => void {
  if (!phases) return () => undefined;
  let t = performance.now();
  return (name) => {
    const now = performance.now();
    phases.push([name, now - t]);
    t = now;
  };
}

/** The requests a page gets on opening. w10772: without the fields the page never reads, as its live events are (toPages). */
function pageWorkList(): WorkItem[] {
  const list = agents.orchestrators.forPage();
  return (isPortalOnlyHub(cfg) ? list.filter((w) => w.ledger === 'portal') : list).map(pageWork);
}

/**
 * w10983: the first page after a start finds every kept copy missing: 16,993 sessions to look at and 637 requests to hash,
 * 200-250 ms and 144-164 ms of one turn on 2026-12-24 (17:43Z, 17:57Z). Each is worked out on a turn of its own before that
 * build, which then reads the caches; a later page finds them warm and does neither.
 */
let pageCachesWarm = false;
const warmPageCaches = (user: string): (() => void)[] => [
  () => {
    const me = auth.userInfo(user);
    if (pageCachesWarm || !me) return;
    // The same named sessions as the build's: a copy made without its report and then with it counts as a change (SessionRevs.pageCopy).
    const mine = agents.orchestrators.personalFor(me, isPortalOnlyHub(cfg));
    pageSessions(store.sessions.values(), pageNamed(me, mine, portalMineOf(me, mine), pageWorkList(), agents.standing.list()), Date.now(), pageSessionsCache);
  },
  () => {
    if (pageCachesWarm) return;
    for (const w of pageWorkList()) cachedWorkHash(w);
    pageCachesWarm = true;
  },
];

type PageLogin = NonNullable<ReturnType<typeof auth.userInfo>>;
type PersonalAgent = ReturnType<typeof agents.orchestrators.personalFor>;
/** The portal's own orchestrator of a login that may change the portal. */
const portalMineOf = (me: PageLogin, mine: PersonalAgent): PersonalAgent | undefined => (!cfg.cellMode && auth.ownsPortal(me.userId) ? (isPortalOnlyHub(cfg) ? mine : agents.orchestrators.personalFor(me, true)) : undefined);
/** The sessions `me`'s page names: they come with their last report however old they are. */
function pageNamed(me: PageLogin, mine: PersonalAgent, portalMine: PersonalAgent | undefined, work: WorkItem[], standing: ReturnType<typeof agents.standing.list>): Set<string> {
  return pageNamedSessions({ work, ids: [mine.info.id, portalMine?.info.id, agents.dispatcherId], standing, machines: machines.list(), live: liveHub.viewsFor(me.userId) });
}

function appStateIn(me: NonNullable<ReturnType<typeof auth.userInfo>>, mine: ReturnType<typeof agents.orchestrators.personalFor>, have: string | null | undefined, lap: (name: string) => void, placed?: PagePlaced): AppState {
  const work = pageWorkList();
  lap('work');
  const standingAgents = agents.standing.list();
  lap('standing');
  // w10983: a machine that changed since its view was built, or whose newer view the open pages got meanwhile, is viewed again.
  const machineList = machines.list().map((m) => (placed && !machineSends.movedSince(m.id, placed.seq) ? placed.machines.get(m) : undefined) ?? machineView(m));
  lap('machines');
  const live = liveHub.viewsFor(me.userId);
  // w5861: without the fields the page never reads; w5907: only the sessions the page shows on open (server/pageState.ts).
  // w6993: a sandbox's newest agents from its whole history, not only the ones at work machineView lists: its tabs, details
  // sheet, Max's activity rows and the Waiting cards read those sessions from the state (the overview lists only machineView's).
  const portalMine = portalMineOf(me, mine);
  const named = pageNamed(me, mine, portalMine, work, standingAgents);
  const kept = pageSessions(store.sessions.values(), named, Date.now(), pageSessionsCache);
  const sessions = sessionsPart(kept.sessions, sessionRevs, sessionRevs.since(have));
  lap('sessions');
  const delegations = [...store.delegations.values()];
  const app = appNow();
  const provider = providers.visibleTo(me.userId) ? providers.summary() : undefined;
  const maxSummary = max.summary();
  const hostNow = hostForUser({ ...host, drain: drainer.status }, me.userId);
  lap('summaries');
  const accounts = accountsNow();
  lap('accounts');
  const machineStats = Object.fromEntries(Object.entries(machines.allPageStats()).map(([id, s]) => [id, statsForUser(id, s, me.userId)]));
  lap('machineStats');
  const reportList = reports.all();
  lap('reports');
  const room = placed?.room ?? agents.roomNow();
  lap('room');
  const roomExtras = placed?.roomExtras ?? agents.roomExtras();
  lap('roomExtras');
  const intakeSummary = intake.summary();
  const ledger = ledgerSweep.state();
  const people = poolPeople();
  lap('rest');
  return {
    app,
    ...sessions,
    olderSessions: kept.older,
    standingAgents,
    delegations,
    machines: machineList,
    providers: provider && (provider.enabled || provider.tokenSet) ? [provider] : [],
    ffbox: provider,
    max: maxSummary,
    system: lastSystem,
    host: hostNow,
    usage: usage.usage,
    accounts,
    antigravity: agyAccounts.plans(sessionSources()),
    machineStats,
    orchestratorId: mine.info.id,
    ...(portalMine ? { portalOrchestratorId: portalMine.info.id } : {}),
    dispatcherId: agents.dispatcherId,
    me,
    work,
    reports: reportList,
    room,
    ...roomExtras,
    intake: intakeSummary,
    ledger,
    config: {
      defaultModel: autoWorkerModel(cfg),
      models: cfg.models,
      defaultBase: cfg.defaultBase,
      attachments: attachments.settings,
      live: { enabled: cfg.live?.enabled === true },
      project: projectView(cfg),
      ...(quietChatOn(cfg.orchestrator?.quietChat, me.userId) ? { quietChat: true } : {}),
      ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
      ...(cfg.lanUrl ? { lanUrl: cfg.lanUrl } : {}),
    },
    settings: store.settings,
    poolPeople: people,
    // w10804: subscription accounts eligible for `me` to pin in Settings (own, shared or lent here; metadata only).
    poolAccounts: vault
      .list()
      .filter((e) => (e.kind === 'claude' || e.kind === 'antigravity') && !e.disabled && servesPerson(e, me.userId))
      .map((e) => ({ name: e.name, kind: e.kind as 'claude' | 'antigravity', ...(e.owner ? { owner: e.owner } : {}), share: e.share })),
    live,
    // w4238: an owner's page offers the buttons of another owner's waiting question; a member's page never needs the list.
    ...(me.role === 'owner' ? { owners: identity.list().filter((x) => x.role === 'owner').map((x) => ({ userId: x.userId, displayName: x.displayName })) } : {}),
  };
}

// ------------------------------------------------------------------ http helpers

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) {
  const json = JSON.stringify(body ?? {});
  // Gzipped when big (server/compress.ts): /api/state at thousands of sessions is megabytes.
  void endMaybeGzip(res.req, res, status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, json);
}

async function readJson<T>(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw new HttpError(413, 'body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {} as T;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

const need = (v: unknown, name: string) => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `"${name}" is required`);
  return v;
};

// ------------------------------------------------------------------ routes

type Handler = (req: http.IncomingMessage, params: string[], url: URL) => Promise<unknown>;
const routes: [string, RegExp, Handler][] = [];
const route = (method: string, pattern: string, h: Handler) => routes.push([method, new RegExp(`^${pattern}$`), h]);

route('GET', '/api/state', async (req) => appState(auth.user(req)));
// w5907: sessions the page's state left out (finished, older than its window), as the page gets them, for a view that
// shows one (a session's page, a sandbox's older agent). At most 200 ids; an unknown id is left out of the answer.
route('GET', '/api/sessions', async (req, _p, url) => {
  if (!auth.userInfo(auth.user(req))) throw new HttpError(401, 'login required');
  const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
  if (!ids.length || ids.length > 200) throw new HttpError(400, '"ids" takes 1 to 200 session ids');
  const named = new Set(ids);
  return ids.flatMap((id) => {
    const s = store.sessions.get(id);
    return s ? [pageSession(s, named, Date.now())] : [];
  });
});

// ---- the live view (w1398, docs/live-view.md): a session's knobs, for its requester and the owners
const liveFor = (req: http.IncomingMessage, sessionId: string) => {
  if (!liveHub.canWatch(sessionId, requesterOf(req).userId)) throw new HttpError(403, "only this session's person and the owners use its live view");
  return liveHub;
};
const liveCall = async <T>(f: () => Promise<T>): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(e instanceof LiveError ? e.status : 502, (e as Error).message);
  }
};
route('GET', '/api/live/([\\w-]{1,80})/knobs', async (req, [id]) => liveCall(() => liveFor(req, id).knobs(id)));
route('POST', '/api/live/([\\w-]{1,80})/knob', async (req, [id]) => {
  const body = await readJson<LiveKnobRequest>(req, 16 * 1024);
  const knob = await liveCall(() => liveFor(req, id).setKnob(id, body, requesterOf(req)));
  return { ok: true, knob };
});
route('POST', '/api/live/([\\w-]{1,80})/reset', async (req, [id]) => {
  const body = await readJson<{ material?: string }>(req, 16 * 1024);
  const text = await liveCall(() => liveFor(req, id).reset(id, typeof body.material === 'string' ? body.material : undefined, requesterOf(req)));
  return { ok: true, result: text };
});
// Keep (w1839): the person's moved knobs of one material go into its .mat file on the worker's branch.
route('POST', '/api/live/([\\w-]{1,80})/keep', async (req, [id]) => {
  const body = await readJson<{ material?: string }>(req, 16 * 1024);
  const kept = await liveCall(() => liveFor(req, id).keep(id, String(body.material ?? ''), requesterOf(req)));
  return { ok: true, ...kept };
});
route('GET', '/api/me', async (req) => {
  const username = auth.user(req);
  const u = auth.userInfo(username);
  // w8913: whether this login is the admin, and the projects it may enter (its tab bar); without a role it has no access
  // to this project and the page shows its projects only.
  const a = auth.account(username);
  if (username && !cfg.cellMode) await waiting.ready(); // w11141: read in steps, others served in between
  return { username, ...(a ? { displayName: a.displayName } : {}), ...(u ?? {}), admin: auth.isAdmin(username), projects: username ? tabsWithCounts(username) : [] };
});

// ---- w8913 (docs/multi-project.md): projects and people. Open to every login: its own tabs. The rest is the admin's.
// w8925 (docs/master-view.md §4): what this project holds for the signed-in person, for the "All projects" view, which
// reads it from every project the person holds (a cell's through the hub's proxy, under their own grant). Only their own
// orchestrator's chat with them and their own onYou list; a read makes no orchestrator.
route('GET', '/api/for-me', async (req, _p, url) => {
  const me = auth.userInfo(auth.user(req));
  if (!me) throw new HttpError(401, 'login required');
  // w8938 (server/forMePoll.ts): no transcript read and no ledger sort while nothing is new.
  // personalOf, not personalFor: a read makes no orchestrator for anyone.
  // w8945: `?ledger=portal`, the portal's own entry (its ledger and the person's portal orchestrator), at the hub for who
  // holds the portal grant.
  const portal = forPortal(url, me.userId);
  const sources = { project: portal ? PORTAL_ENTRY : (cfg.cellMode?.project ?? HUB_PROJECT), chat: forMeChat, waiting, orchestratorOf: (userId: string) => agents.orchestrators.personalOf(userId, portal)?.info, portal, answered: (userId: string) => agents.orchestrators.permissionAnswers.of(userId), decided: (userId: string) => decidedDelegations(store.delegations.values(), userId) };
  return forMe(sources, me, Number(url.searchParams.get('after') ?? 0));
});
/** w8945: whether a for-me call asks for the portal's own entry; refused to anyone without the portal grant, and in a cell. */
function forPortal(url: URL, userId: string): boolean {
  if (url.searchParams.get('ledger') !== 'portal') return false;
  if (cfg.cellMode || !agents.orchestrators.holdsPortal(userId)) throw new HttpError(403, 'the portal’s entry is for its owners, at the hub');
  return true;
}
// w8983: the whole text of a line of the person's own chat that /api/for-me sent cut at LINE_MAX (8,000 characters).
route('GET', '/api/for-me/line', async (req, _p, url) => {
  const me = auth.userInfo(auth.user(req));
  if (!me) throw new HttpError(401, 'login required');
  const mine = agents.orchestrators.homeOf(me.userId)?.info;
  const text = mine ? forMeChat.whole(mine.id, Number(url.searchParams.get('seq'))) : undefined;
  if (text === undefined) throw new HttpError(404, 'no such line in your chat here');
  return { text };
});
// w8925: the person's own orchestrator here, made on first use as their chat page makes it, for the view's first message.
route('POST', '/api/for-me/orchestrator', async (req, _p, url) => {
  const me = auth.userInfo(auth.user(req));
  if (!me) throw new HttpError(401, 'login required');
  const mine = agents.orchestrators.personalFor(me, forPortal(url, me.userId));
  return { id: mine.info.id, status: mine.info.status };
});
// w8925 (docs/master-view.md §3): which of the caller's projects a message in the "All projects" chat is for. At the hub only;
// the projects are the caller's own grants, so it names no project they do not hold.
const masterRouter = new MasterRouter(
  sdkRouteModel(cfg, agents.helperDeps, (usd, models, login, account) => {
    spend.recordSystem('_standing:master-router', new Date().toISOString(), models, account, login, 'master-router');
    usage.recordExtra(usd);
  }),
);
// w9238: cheap reader-critic pass before a decision card is shown to a person.
const cardCritic = new CardCritic(
  sdkCardCritic(cfg, agents.helperDeps, (usd, models, login, account) => {
    spend.recordSystem('_standing:card-critic', new Date().toISOString(), models, account, login, 'card-critic');
    usage.recordExtra(usd);
  }),
);
agents.orchestrators.cardCritic = cardCritic;
route('POST', '/api/master/route', async (req) => {
  if (cfg.cellMode) throw new HttpError(404, 'not found');
  const username = auth.user(req);
  if (!username) throw new HttpError(401, 'login required');
  const body = await readJson<{ text?: unknown; recent?: unknown }>(req, 64 * 1024);
  const text = typeof body?.text === 'string' ? body.text.slice(0, 8000) : '';
  if (!text.trim()) throw new HttpError(400, 'text required');
  return masterRouter.route(username, text, routeHeld(username), body?.recent);
});
// w8931, w8945: portal-wide work goes to the portal's own entry (its ledger and orchestrator at the hub), for who holds
// the portal grant (an admin always does); the hub's project is a project like the others.
function routeHeld(username: string): RouteProject[] {
  const held = projects.tabsFor(auth, username).map((t): RouteProject => ({ id: t.id, name: t.name, recent: [] }));
  return auth.ownsPortal(username) ? [...held, { id: PORTAL_ENTRY, name: PORTAL_ENTRY_NAME, recent: [], portal: true }] : held;
}
// w8936: where the All projects chat would send `text` for the caller by its rules alone (no model, nothing sent): a read,
// so an orchestrator checks the live routing as its person with portal_action GET. `quick: null` means the model decides.
route('GET', '/api/master/route', async (req, _p, url) => {
  if (cfg.cellMode) throw new HttpError(404, 'not found');
  const username = auth.user(req);
  if (!username) throw new HttpError(401, 'login required');
  const text = (url.searchParams.get('text') ?? '').slice(0, 8000);
  if (!text.trim()) throw new HttpError(400, 'text required');
  return { quick: quickRoute(text, routeHeld(username)) ?? null };
});
route('GET', '/api/projects', async (req) => {
  const username = auth.user(req)!;
  // w8937: `portal` opens the portal's own settings (the All projects view's Settings, docs/multi-project.md §8.1): the
  // admin, and (w8944) who holds the portal grant, apart from any project role (auth.ts portalRole).
  // w8938: `user` is whose bar this is. The page keeps a copy in its browser to draw with its first paint, under this
  // name, and draws it only for the same login (shared/tabsCopy.ts).
  // w11643: before the counts, so a change while they are read shows as a new mark.
  const mark = tabsMark(username);
  if (!cfg.cellMode) await waiting.ready(); // w11141
  const portal = portalOwner(username);
  // w11643: on a portal-only hub the portal's own cards are no project's: a count of their own, for who has that page.
  const portalWaiting = isPortalOnlyHub(cfg) && portal ? { portalWaiting: waitingCounts([username])[username] ?? 0 } : {};
  return { projects: tabsWithCounts(username), current: isPortalOnlyHub(cfg) ? PORTAL_ENTRY : HUB_PROJECT, admin: auth.isAdmin(username), portal, ...portalWaiting, mark, user: username };
});
// w11643: asked every few seconds by each page in view: no live state is worked out for it.
route('GET', '/api/projects/waiting', async (req) => ({ mark: tabsMark(auth.user(req)!) }));
/** w8937/w8944: whether `username` manages the portal itself (the master settings): the admin, or a portal owner (§8.1 H2). */
function portalOwner(username: string | undefined): boolean {
  return !cfg.cellMode && auth.ownsPortal(username);
}
function adminOf(req: http.IncomingMessage): string {
  const username = auth.user(req);
  if (!auth.isAdmin(username)) throw new HttpError(403, notAdminText(username));
  return username!;
}
/** w11591: a portal owner is also told who the admin is and what is left to them; anyone else reads as before. */
function notAdminText(username: string | undefined): string {
  const short = 'only the admin manages projects and people';
  if (!portalOwner(username)) return short;
  const names = auth.admins().map((a) => auth.userInfo(a)?.displayName ?? a).join(' or ');
  if (!names) return short;
  return `only the admin (${names}) manages projects and people: ask ${names} to make this change. As a portal owner you still manage the Portal settings, devices and the vault yourself`;
}
const passwordLinkAnswer = (req: http.IncomingMessage, username: string) => auth.passwordLinkAnswer(req, username, cfg.publicUrl ?? `http://localhost:${cfg.port}`);
/** The grants a request body sets, checked against the registry: a grant names a project that exists. */
function grantsFrom(body: Record<string, unknown>): Grants {
  const g: Grants = {};
  if (body.admin !== undefined) g.admin = body.admin as boolean;
  if (body.portal !== undefined) g.portal = body.portal as boolean;
  if (body.projects !== undefined) {
    if (!body.projects || typeof body.projects !== 'object') throw new HttpError(400, 'projects: an object of project id to role');
    for (const id of Object.keys(body.projects)) if (!projects.has(id)) throw new HttpError(400, `no project "${id.slice(0, 40)}"`);
    g.projects = body.projects as Record<string, UserRole>;
  }
  return g;
}
route('GET', '/api/admin/people', async (req) => {
  adminOf(req);
  // w8986: the enrolled computers, each with why it cannot take a project now, so the admin picks one instead of typing an id.
  const enrolled = machines.list().map((m) => ({ id: m.id, ...(machines.childDaemonsRefusal(m.id) ? { refusal: machines.childDaemonsRefusal(m.id) } : {}) }));
  return { people: auth.accounts(), links: auth.keptPasswordLinks(), projects: projects.list(), leaving: leavingNow(), cells: cellRequests?.states() ?? {}, machines: enrolled, ...(cfg.cellMode ? {} : { ownerMachines: projects.ownerMachines() }) };
});
// w8936: who may open which project, for "can lothsahn log in to Wingman?" answered from the records (portal_action GET).
// The admin sees every login and project; anyone else only their own projects and the logins that hold one (w8913).
route('GET', '/api/access', async (req, _p, url) => {
  const username = auth.user(req);
  if (!username) throw new HttpError(401, 'login required');
  if (cfg.cellMode) throw new HttpError(404, 'logins and their projects are on the hub (Final Factory): ask there');
  return accessView(username, auth.accounts(), projects.list(), url.searchParams.get('login') ?? undefined);
});
route('POST', '/api/admin/people', async (req) => {
  const by = adminOf(req);
  const body = (await readJson(req)) as Record<string, unknown>;
  const username = String(body.username ?? '');
  if (auth.accountsNow().some((a) => a.userId === username)) throw new HttpError(409, `the login "${username}" exists already`);
  const grants = grantsFrom(body);
  // A new login gets a password nobody knows; its person sets their own through the one-time link (docs/identity.md). Its
  // grants go in the same write (review F5): it never holds Final Factory, even for a moment, unless it was given it.
  try {
    await auth.setUser(username, randomBytes(32).toString('base64url'), { displayName: typeof body.displayName === 'string' ? body.displayName : undefined }, { projects: {}, ...grants });
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  console.log(`w8913: ${by} added the login "${username}" with ${JSON.stringify(auth.account(username)?.projects ?? {})}`);
  cellProxy?.peopleChanged();
  return { person: auth.account(username), ...passwordLinkAnswer(req, username) };
});
route('PUT', '/api/admin/people/([a-zA-Z0-9._-]{2,32})', async (req, [username]) => {
  const by = adminOf(req);
  const body = (await readJson(req)) as Record<string, unknown>;
  if (!auth.account(username)) throw new HttpError(404, `no login "${username}"`);
  const grants = grantsFrom(body);
  if (username === by && grants.admin === false) throw new HttpError(400, 'an admin does not take their own admin away');
  try {
    if (typeof body.displayName === 'string') auth.setProfile(username, { displayName: body.displayName });
    auth.setGrants(username, grants);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  console.log(`w8913: ${by} set ${username}'s grants to ${JSON.stringify(auth.account(username)?.projects ?? {})}${grants.admin !== undefined ? ` (admin ${grants.admin})` : ''}`);
  // A grant taken away ends that login's pages of this project now, not at its next reconnect.
  if (!auth.userInfo(username)) for (const [c, u] of clients) if (u === username) c.close(4403, 'no access to this project');
  // ...and its sockets to each cell it lost (§4.2 item 6); each cell is told its people now.
  cellProxy?.peopleChanged();
  return { person: auth.account(username) };
});
route('POST', '/api/admin/people/([a-zA-Z0-9._-]{2,32})/link', async (req, [username]) => {
  const by = adminOf(req);
  if (!auth.account(username)) throw new HttpError(404, `no login "${username}"`);
  console.log(`w8913: ${by} made a set-password link for ${username}`);
  return passwordLinkAnswer(req, username);
});
// w10947: a link a CLI or an orchestrator made, for the admin's own eyes.
route('GET', '/api/admin/people/([a-zA-Z0-9._-]{2,32})/link', async (req, [username]) => {
  adminOf(req);
  if (auth.isActing(req)) throw new HttpError(403, 'the link is for the admin to open on their own page, never for an agent');
  const kept = auth.keptPasswordLink(username);
  if (!kept) throw new HttpError(404, `no link waits for "${username}"`);
  return kept;
});

// w8913 S2c (§4.7, §8): the admin adds a project, renames it, archives it or brings it back. Each asks root (on the VM) to
// create or stop its cell; the project's tab says it is not running until its cell answers.
const cellPublicUrl = (id: string) => `${(cfg.publicUrl ?? `http://localhost:${cfg.port}`).replace(/\/+$/, '')}/p/${id}`;
const askCell = (action: 'create' | 'archive', p: ProjectRecord, by: string) => {
  if (!cellRequests || !p.cell?.port) return;
  // The hub's copy of the cell secret first: root copies it into the cell's folder (§3.3).
  if (action === 'create') cellSecret(secretsDirOf(configPath()), p.id);
  cellRequests.request({ action, id: p.id, name: p.name, port: p.cell.port, publicUrl: cellPublicUrl(p.id), by });
};
route('POST', '/api/admin/projects', async (req) => {
  const by = adminOf(req);
  if (!cellRequests) throw new HttpError(404, 'not found');
  const body = (await readJson(req)) as Record<string, unknown>;
  // w8913 S5a (§4.6, §9.1): a portal already running on an enrolled machine becomes the project's remote cell.
  const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined;
  const machine = typeof body.machine === 'string' && body.machine.trim() ? body.machine.trim().toLowerCase() : undefined;
  if ((url || machine) && !(url && machine)) throw new HttpError(400, 'a portal on another computer needs both its address and the machine it runs on');
  if (machine && !machines.hasMachine(machine)) throw new HttpError(400, `no machine "${machine.slice(0, 40)}" is enrolled`);
  let p: ProjectRecord;
  try {
    p = projects.add({ id: String(body.id ?? ''), name: String(body.name ?? ''), by, ...(url && machine ? { url, machine } : {}) });
    askCell('create', p, by);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  if (p.cell?.url && p.cell.machine) {
    // Its secret goes to the machine's daemon now, and at each of its welcomes after (machines.cellSecretsFor).
    const why = machines.sendCellSecret(p.cell.machine, p.id, cellSecret(secretsDirOf(configPath()), p.id));
    console.log(`w8913: ${by} added the project "${p.id}" (${p.name}): the portal at ${p.cell.url} on ${p.cell.machine} is its cell; its secret ${why ? `waits: ${why}` : 'was sent to that machine'}`);
    setTimeout(() => void importDue(), 5_000).unref?.();
    return { project: p, ...(why ? { warning: `Its secret is not on ${p.cell.machine} yet: ${why}.` } : {}) };
  }
  console.log(`w8913: ${by} added the project "${p.id}" (${p.name}), its cell on port ${p.cell?.port}`);
  return { project: p };
});

// w8913 S5a (§9.1 step 3): the logins an instance had before it became a remote cell come in, with their password hashes,
// once its cell answers (every minute while the project is marked importLogins), or at once on the admin's ask.
const loginImports = new Set<string>();
const loginImportSaid = new Map<string, string>();
/** w11599: routed messages no longer in the part of a chat that is searched for them (routeReplyRead). */
const routesGone = new Set<string>();
async function importCellLoginsOf(id: string): Promise<LoginImport | string> {
  const cell = projects.cellOf(id);
  if (!cell || !cellProxy) return 'its cell is not reachable from here';
  if (loginImports.has(id)) return 'its logins are being brought in now';
  loginImports.add(id);
  try {
    const r = await cellProxy.call(cell, 'POST', '/internal/logins', {}, true);
    if (r.status !== 200) return `its cell answered ${r.status || `nothing (${r.body.slice(0, 200)})`}`;
    let body: unknown;
    try {
      body = JSON.parse(r.body);
    } catch {
      return 'its cell answered no JSON';
    }
    const list = checkCellLogins(body);
    if (typeof list === 'string') return `its cell's answer was refused: ${list}`;
    const done = importCellLogins(list, id, (l, project) => auth.importLogin(l, project));
    projects.update(id, { importLogins: false });
    console.log(loginImportLine(id, done));
    if (done.added.length) cellProxy.peopleChanged();
    return done;
  } finally {
    loginImports.delete(id);
  }
}
async function importDue() {
  for (const p of projects.list()) {
    if (!p.importLogins || p.archived || !projects.cellOf(p.id)) continue;
    const r = await importCellLoginsOf(p.id);
    if (typeof r !== 'string') {
      loginImportSaid.delete(p.id);
      continue;
    }
    // Said once per reason, not every minute.
    if (loginImportSaid.get(p.id) !== r) console.log(`w8913: the logins of ${p.id} are not in yet: ${r}`);
    loginImportSaid.set(p.id, r);
  }
}
if (!cfg.cellMode) setInterval(() => void importDue().catch((e) => console.warn(`w8913: login import: ${(e as Error).message}`)), 60_000).unref();
route('POST', '/api/admin/projects/([a-z0-9][a-z0-9-]{1,31})/import-logins', async (req, [id]) => {
  const by = adminOf(req);
  if (!cellRequests) throw new HttpError(404, 'not found');
  const p = projects.list().find((x) => x.id === id);
  if (!p || p.builtIn) throw new HttpError(404, `no project "${id}"`);
  if (!p.cell?.url) throw new HttpError(400, `${p.name} is no portal from another computer: it had no logins of its own`);
  projects.update(id, { importLogins: true });
  console.log(`w8913: ${by} asked for the logins of ${id} from before it became a cell`);
  const r = await importCellLoginsOf(id);
  if (typeof r === 'string') throw new HttpError(502, `Not yet: ${r}. The hub tries again every minute.`);
  return { import: r };
});
route('POST', '/api/admin/projects/([a-z0-9][a-z0-9-]{1,31})/update-cell', async (req, [id]) => {
  const by = adminOf(req);
  if (!cellProxy) throw new HttpError(404, 'not found');
  const p = projects.list().find((x) => x.id === id);
  if (!p || p.builtIn) throw new HttpError(404, `no project "${id}"`);
  const target = projects.cellOf(id);
  if (!target) throw new HttpError(409, `the project "${id}" has no reachable cell`);
  if (target.hubRelease) throw new HttpError(409, `${p.name} runs the hub's own release: each verified deploy restarts it onto the new one, so there is nothing to update by itself`);
  const body = (await readJson(req)) as { sha?: unknown; immediate?: unknown };
  const sha = typeof body?.sha === 'string' && body.sha.trim() ? body.sha.trim() : undefined;
  const immediate = typeof body?.immediate === 'boolean' ? body.immediate : true;
  console.log(`w10801: ${by} triggered on-demand cell update for "${id}" (immediate=${immediate}${sha ? `, sha=${sha.slice(0, 9)}` : ''})`);
  const r = await cellProxy.triggerCellUpdate(id, { sha, immediate });
  if (!r.ok) throw new HttpError(r.oldCell ? 501 : 502, `cell update trigger failed (${r.status || 'unreachable'}): ${r.body}`);
  let detail: unknown;
  try {
    detail = JSON.parse(r.body);
  } catch {
    detail = r.body;
  }
  return { ok: true, project: id, result: detail };
});
// w11544: the Start button on the page of a project that is not running. Only an owner's own click (as w10946's): an
// orchestrator asks the ops worker instead, in its person's own turn. Root checks the rest and starts it as it is recorded.
function stoppedCell(req: http.IncomingMessage, id: string): { requests: CellRequests; view: () => CellStartView } {
  const refusal = auth.ownClickRefusal(req);
  if (refusal) throw new HttpError(403, refusal);
  if (!cellRequests || !cellProxy) throw new HttpError(404, 'not found');
  const here = watchedCells().some((c) => c.id === id && !c.machine);
  const requests = cellRequests;
  return { requests, view: () => cellStartView(here, cellProxy.answering(id), requests.states()[id]) };
}
route('GET', '/api/projects/([a-z0-9][a-z0-9-]{1,31})/start', async (req, [id]) => stoppedCell(req, id).view());
route('POST', '/api/projects/([a-z0-9][a-z0-9-]{1,31})/start', async (req, [id]) => {
  const { requests, view } = stoppedCell(req, id);
  const v = view();
  if (!v.canStart) throw new HttpError(409, v.why ?? 'it cannot be started from here');
  const by = auth.user(req)!;
  if (!requests.start(id, by)) throw new HttpError(409, 'the server is still acting on another request for this project: try again in a minute');
  console.log(`w11544: ${by} asked for a start of cell ${id} with the Start button`);
  return view();
});
route('PUT', '/api/admin/projects/([a-z0-9][a-z0-9-]{1,31})', async (req, [id]) => {
  const by = adminOf(req);
  if (!cellRequests) throw new HttpError(404, 'not found');
  const body = (await readJson(req)) as Record<string, unknown>;
  const before = projects.list().find((p) => p.id === id);
  if (!before) throw new HttpError(404, `no project "${id}"`);
  let p: ProjectRecord;
  // w8926: a project being archived gets no more pushes, so the Claude entries lent to it are taken back first.
  if (body.archived === true && !before.archived && cellProxy) {
    const back = await cellProxy.takeBackClaude(id);
    if (back) console.log(`w8926: ${id}'s cell did not hand back its lent Claude entries before it was archived (${back}): rotate them on the main portal's Vault page`);
  }
  try {
    const pool = body.pool === null ? null : body.pool !== undefined ? (body.pool as ProjectPoolPolicy) : undefined;
    const approvedMachines = Array.isArray(body.approvedMachines) ? (body.approvedMachines as string[]) : undefined;
    p = projects.update(id, { name: typeof body.name === 'string' ? body.name : undefined, archived: typeof body.archived === 'boolean' ? body.archived : undefined, ...(pool !== undefined ? { pool } : {}), ...(approvedMachines !== undefined ? { approvedMachines } : {}) });
    if (!!p.archived !== !!before.archived) askCell(p.archived ? 'archive' : 'create', p, by);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  console.log(`w8913: ${by} changed the project "${id}": ${JSON.stringify({ name: p.name, archived: !!p.archived })}`);
  // An archived project's sockets end now; its people keep their grants for when it comes back.
  cellProxy?.peopleChanged();
  // S3: an archived project's child daemons stop (their folders stay); brought back, the admin assigns its machines again.
  if (p.archived && !before.archived) for (const mid of Object.keys(p.machines ?? {})) machines.post(mid, { type: 'project_unassign', project: id }, false);
  return { project: p };
});

// w8913 S3 (docs/multi-project.md §5, §7): the admin assigns a machine to a project, with its cap and reserve, or unassigns it.
// Assign: the project's cell issues the machine a credential (POST /internal/machine-credential, over the hub's signed
// channel), the machine's daemon gets it in project_assign and starts the project's child daemon, and the assignment is
// recorded. Unassign: the child stops (its folder stays) and the cell revokes the credential. Never Final Factory's.
const PROJECT_PATH = '/api/admin/projects/([a-z0-9][a-z0-9-]{1,31})/machines/([a-z0-9][a-z0-9-]{0,23})';
function assignableProject(id: string): { p: ProjectRecord; cell: NonNullable<ReturnType<typeof projects.cellOf>> } {
  if (!cellRequests || !cellProxy) throw new HttpError(404, 'not found');
  const p = projects.list().find((x) => x.id === id);
  if (!p) throw new HttpError(404, `no project "${id}"`);
  if (p.builtIn) throw new HttpError(400, `${p.name}'s machines are every enrolled machine; none is assigned to it`);
  if (p.archived) throw new HttpError(400, `the project "${id}" is archived`);
  const cell = projects.cellOf(id);
  if (!cell) throw new HttpError(409, `the project "${id}" has no cell to issue the machine's credential`);
  return { p, cell };
}
// w11546 (§3.2, server/ownerMachines.ts): who may change a project's computers. The admin always; an owner of that project
// only while the admin's setting is on, and only for the computers it lets them use. While it is off, everyone but the
// admin gets the refusal they always got. Checked before anything is looked up, so a refusal tells a stranger nothing.
interface MachineActor {
  by: string;
  admin: boolean;
}
function machineActor(req: http.IncomingMessage, id: string, mid?: string): MachineActor {
  const by = auth.user(req);
  if (auth.isAdmin(by)) return { by: by!, admin: true };
  const s = projects.ownerMachines();
  if (!by || cfg.cellMode || s.mode === 'off') return { by: adminOf(req), admin: true }; // throws: not the admin
  if (auth.roleIn(by, id) !== 'owner') throw new HttpError(403, "only the project's owners and the admin choose its computers");
  if (mid !== undefined && !inScope(s, by, mid)) throw new HttpError(403, 'you may connect only the computers recorded as yours: ask the admin');
  return { by, admin: false };
}
const DEFAULT_SHARE = { cap: PROJECT_CAP, reserve: PROJECT_RESERVE };
const roomOn = (id: string, mid: string) => {
  const m = store.machines.get(mid);
  return roomFor(projects.list(), id, mid, m ? agentCap(m) : 0, DEFAULT_SHARE);
};
/** One change at a time of a project's share of a computer (w11546): assign, unassign, and what a hello sets off. */
const shareTurns = new Turns();
/** An owner's change never lines up behind another: a row of them would hold off the admin's disconnect. */
function noOverlap(req: http.IncomingMessage, id: string, mid: string) {
  if (!machineActor(req, id, mid).admin && shareTurns.busy(`${id} ${mid}`)) throw new HttpError(409, `another change of ${mid} for this project is still running: try again in a moment`);
}
/** A credential for `mid` from the project's cell, which ends the one before it. */
async function issueCredential(cell: CellTarget, mid: string, cap: number): Promise<{ token?: string; status: number }> {
  const r = await cellProxy!.call(cell, 'POST', '/internal/machine-credential', { machine: mid, action: 'issue', cap });
  let token: unknown;
  try {
    token = r.status === 200 ? (JSON.parse(r.body) as { token?: unknown }).token : undefined;
  } catch {
    token = undefined;
  }
  return { status: r.status, ...(typeof token === 'string' && token ? { token } : {}) };
}
/** A credential the machine will not use is taken back; a revoke that fails is said, never thrown over the answer. */
async function revokeCredential(cell: CellTarget, mid: string): Promise<string> {
  try {
    const v = await cellProxy!.call(cell, 'POST', '/internal/machine-credential', { machine: mid, action: 'revoke' });
    return v.status >= 200 && v.status < 300 ? 'the credential is revoked again' : `revoking the credential failed (${v.status || 'unreachable'})`;
  } catch (e) {
    return `revoking the credential failed: ${(e as Error).message}`;
  }
}
/**
 * w11546: why an owner's share is refused, beyond the checks the admin's passes too. `was` is the project's share there now.
 * A lapsed one is no claim: others may have taken its room while the project was archived.
 */
function ownerProblem(id: string, mid: string, want: { cap: number; reserve: number; profile: 'light' | 'full' }, was: ReturnType<typeof shareNow>): string | undefined {
  const claim = was?.lapsed ? undefined : was;
  const cell = projects.cellOf(id);
  return (claim || !cell ? undefined : cellProblem(cell)) ?? profileProblem(id, want.profile, claim) ?? takingProblem(roomOn(id, mid), mid, want, claim);
}
function shareNow(id: string, mid: string) {
  const all = projects.list().find((p) => p.id === id)?.machines;
  const m = all && Object.hasOwn(all, mid) ? all[mid] : undefined;
  return m && { cap: m.cap ?? PROJECT_CAP, reserve: m.reserve ?? PROJECT_RESERVE, ...(m.profile ? { profile: m.profile } : {}), ...(m.pendingAssign ? { pendingAssign: true as const } : {}), ...(m.lapsed ? { lapsed: true as const } : {}), ...(m.leaving ? { leaving: true as const } : {}) };
}
/** w11573: what each full-profile share being ended waits for, by project and computer; `force`: its daemon can end it now. */
function leavingNow() {
  const out: Record<string, Record<string, { since?: string; running?: LeavingRun[]; force?: true }>> = {};
  for (const p of projects.list())
    for (const [mid, m] of Object.entries(p.machines ?? {})) if (m.leaving) (out[p.id] ??= {})[mid] = { ...machines.projectLeaving(mid, p.id), ...(machines.projectForce(mid) ? { force: true } : {}) };
  return out;
}
/** What an owner is told of their project after a change: its computers, never the record's other fields. */
const projectFor = (a: MachineActor, p: ProjectRecord) => (a.admin ? p : { id: p.id, name: p.name, machines: p.machines ?? {} });
const asWho = (a: MachineActor) => (a.admin ? a.by : `${a.by} (an owner of the project, not the admin; w11546)`);

/**
 * w11546: what an owner needs to choose a computer for their project, and nothing else: each computer they may use (id,
 * name, online, why it cannot take the project now, its agent slots and the room other projects leave, never whose) and
 * their own project's assignments. `on: false` while the setting is off.
 */
route('GET', '/api/admin/projects/([a-z0-9][a-z0-9-]{1,31})/machines', async (req, [id]) => {
  if (!cellRequests || !cellProxy) throw new HttpError(404, 'not found');
  const me = auth.user(req);
  if (!auth.isAdmin(me) && projects.ownerMachines().mode === 'off' && auth.roleIn(me, id) === 'owner') return { on: false, machines: [] };
  const a = machineActor(req, id);
  const p = projects.list().find((x) => x.id === id);
  if (!p) throw new HttpError(404, `no project "${id}"`);
  if (p.builtIn || p.archived) return { on: false, machines: [] };
  const s = projects.ownerMachines();
  const profile = profileNeeded(id);
  // The admin is not held to an owner's limits, but sees here what one is told of the room.
  const ownerRefusal = (mid: string) => (a.admin ? takingProblem(roomOn(id, mid), mid, { cap: 1, reserve: 0, profile }) : ownerProblem(id, mid, { cap: 1, reserve: 0, profile }, undefined));
  const out = [];
  for (const m of machines.list()) {
    const share = shareNow(id, m.id);
    const usable = a.admin || inScope(s, a.by, m.id);
    if (!usable && !share) continue;
    const going = share?.leaving ? machines.projectLeaving(m.id, id) : undefined;
    const base = { id: m.id, ...(m.name ? { name: m.name } : {}), online: machines.isOnline(m.id), usable, ...(share ? { share } : {}), ...(going ? { running: going.running } : {}) };
    if (!usable) {
      out.push(base);
      continue;
    }
    const room = roomOn(id, m.id);
    const refusal = share ? undefined : (ownerRefusal(m.id) ?? assignRefusal({ project: id, machine: m.id, profile, sharedSafe: machines.fullProfileShared(m.id) }) ?? machines.childDaemonsRefusal(m.id, profile));
    out.push({ ...base, room: { slots: room.slots, maxCap: room.maxCap, maxReserve: room.maxReserve }, ...(refusal ? { refusal } : {}) });
  }
  return { on: s.mode !== 'off', profile, machines: out };
});
// w11546: the admin's switch, and whose each computer is. The one writer of that setting: no set_app_config key reaches it.
route('PUT', '/api/admin/owner-machines', async (req) => {
  adminOf(req);
  if (cfg.cellMode || !cellRequests) throw new HttpError(404, 'not found');
  const body = await readJson(req);
  const by = adminOf(req);
  const before = projects.ownerMachines();
  const next = changeOwnerMachines(before, body, { machine: (m) => machines.hasMachine(m), login: (u) => !!auth.account(u) });
  if (typeof next === 'string') throw new HttpError(400, next);
  const after = projects.setOwnerMachines(next);
  console.log(`w11546: ${by} changed owners connecting computers: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  return { ownerMachines: after };
});
const shareOf = (v: unknown, dflt: number, min: number, name: string): number => {
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > 64) throw new HttpError(400, `${name} is a whole number from ${min} to 64`);
  return v;
};
route('PUT', PROJECT_PATH, async (req, [id, mid]) => {
  machineActor(req, id, mid);
  const { cell } = assignableProject(id);
  if (!MACHINE_ID.test(mid)) throw new HttpError(400, 'not a machine id');
  const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
  const cap = shareOf(body.cap, PROJECT_CAP, 1, 'cap');
  const reserve = shareOf(body.reserve, Math.min(PROJECT_RESERVE, cap), 0, 'reserve');
  if (reserve > cap) throw new HttpError(400, `the reserve (${reserve}) is at most the cap (${cap})`);
  if (body.profile !== undefined && body.profile !== 'light' && body.profile !== 'full') {
    throw new HttpError(400, 'profile must be "light" or "full"');
  }
  const profile: 'light' | 'full' = body.profile === 'full' ? 'full' : 'light';
  // w11546: one change of this project on this computer at a time, in the order asked.
  noOverlap(req, id, mid);
  return shareTurns.run(`${id} ${mid}`, async () => {
    // Whether the project, the login's rights and the room are as this needs, as they stand now: asked after each wait,
    // right before a change.
    const ready = () => {
      const { cell } = assignableProject(id);
      const actor = machineActor(req, id, mid);
      if (!actor.admin) {
        const was = shareNow(id, mid);
        const no = ownerProblem(id, mid, { cap, reserve, profile }, was) ?? assignRefusal({ project: id, machine: mid, profile, sharedSafe: machines.fullProfileShared(mid) });
        if (no) {
          console.log(`w11546: refused ${asWho(actor)} assigning machine ${mid} to "${id}" (cap ${cap}, reserve ${reserve}, ${profile}): ${no}`);
          throw new HttpError(409, no);
        }
      }
      // w11545: before the queue below too, and before the cell issues a credential
      const unsafe = assignRefusal({ project: id, machine: mid, profile, sharedSafe: machines.fullProfileShared(mid) });
      if (unsafe) throw new HttpError(409, unsafe);
      // w11880: multiple full-profile projects on one machine, or switching a non-hub project's profile in place, require a daemon updated to multiFullProfile.
      if (profile === 'full') {
        const was = shareNow(id, mid);
        const hasOtherFull = projects.fullProfileProjects(mid).some((p) => p !== id);
        const switchesProfile = !!was && !was.pendingAssign && !was.lapsed && (was.profile === 'full') !== (profile === 'full');
        if ((hasOtherFull || id !== HUB_PROJECT || switchesProfile) && machines.isOnline(mid) && !machines.multiFullProfile(mid)) {
          throw new HttpError(409, `machine ${mid}'s daemon does not support multiple full-profile projects yet (update it first)`);
        }
      }
      return { cell, actor };
    };
    const { cell, actor } = ready();
    const by = asWho(actor);
    const why = machines.childDaemonsRefusal(mid, profile);
    if (why) {
      // w8946: if the machine is enrolled but currently offline and profile === 'full', store pendingAssign so it
      // seamlessly attaches on its next welcome (once it advertises fullProfileChild).
      if (profile === 'full' && machines.hasMachine(mid) && !machines.isOnline(mid)) {
        const p = projects.setMachine(id, mid, { cap, reserve, profile, pendingAssign: true });
        console.log(`w8946: ${by} queued offline full-profile assignment of ${mid} to "${id}" (cap ${cap}, reserve ${reserve})`);
        return { project: projectFor(actor, p), pendingAssign: true };
      }
      throw new HttpError(409, why);
    }
    // A new credential ends the one before it. When this change then stops, a share the computer runs on now must not be left
    // without one: it is given the new one with the share it had, or gets one at its next hello. Marked before the cell is
    // asked, since its answer can be lost after it made one; the record written at the end has no mark.
    const running = () => {
      const was = shareNow(id, mid);
      return was && !was.pendingAssign && !was.lapsed && projects.cellOf(id) ? was : undefined;
    };
    const had = running();
    const marked = () => projects.renewalsFor(mid).includes(id);
    const before = marked();
    if (had) projects.markRenew(id, mid);
    const { token, status } = await issueCredential(cell, mid, cap);
    if (!token) {
      // A plain refusal made no credential: the one it has still works, and a new one would restart its child for nothing.
      if (had && !before && status >= 400 && status < 500) projects.markRenew(id, mid, false);
      console.log(`w11546: ${by} did not get machine ${mid} for "${id}": its cell did not issue a credential (${status || 'unreachable'})${marked() ? '; the share it had gets a new one when the machine next connects' : ''}`);
      throw new HttpError(502, `the project's cell did not issue the machine a credential (${status || 'unreachable'})`);
    }
    const letGo = async (e: unknown): Promise<string> => {
      const kept = running();
      const said = await revokeCredential(cell, mid);
      console.log(`w11546: ${by} did not get machine ${mid} for "${id}": ${(e as Error).message}; ${said}${kept ? '; the share it had gets a new credential when the machine next connects' : ''}`);
      return said;
    };
    try {
      ready();
    } catch (e) {
      const was = running();
      if (was && machines.isOnline(mid)) {
        machines.post(mid, { type: 'project_assign', project: id, cap: was.cap, reserve: was.reserve, token, ...(was.profile === 'full' ? { profile: 'full' as const } : {}) }, false);
        projects.setMachine(id, mid, { cap: was.cap, reserve: was.reserve, ...(was.profile ? { profile: was.profile } : {}) });
        console.log(`w11546: ${by} did not change machine ${mid} in "${id}": ${(e as Error).message}; it keeps the share it had (cap ${was.cap}, reserve ${was.reserve}), with the new credential`);
        throw e;
      }
      throw new HttpError((e as HttpError).status ?? 409, `${(e as Error).message}; ${await letGo(e)}`);
    }
    const share = { cap, reserve, ...(profile === 'full' ? { profile } : {}) };
    try {
      machines.post(mid, { type: 'project_assign', project: id, token, ...share });
    } catch (e) {
      throw new HttpError(409, `${(e as Error).message}; ${await letGo(e)}`);
    }
    let p: ProjectRecord;
    try {
      p = projects.setMachine(id, mid, share);
    } catch (e) {
      // The machine took it but the hub could not keep it (review of S3, item 3): the machine lets it go again.
      try {
        machines.post(mid, { type: 'project_unassign', project: id });
      } catch {
        // the machine left: its next welcome's project_sync drops it
      }
      const said = await revokeCredential(cell, mid);
      console.warn(`w11546: ${by} assigned machine ${mid} to "${id}" but the hub could not record it: ${(e as Error).message}; the machine lets it go again; ${said}`);
      throw new HttpError(400, `${(e as Error).message}; ${said}`);
    }
    console.log(`w8913: ${by} assigned machine ${mid} to the project "${id}" (cap ${cap}, reserve ${reserve}${profile === 'full' ? ', profile full' : ''})`);
    return { project: projectFor(actor, p) };
  });
});
route('DELETE', PROJECT_PATH, async (req, [id, mid], url) => {
  machineActor(req, id, mid);
  // w11573: without waiting for its workers there: they are ended, what they had not saved stays in their folders. The admin's alone.
  const force = url.searchParams.get('force') === '1';
  if (force) adminOf(req);
  if (!cellRequests || !cellProxy) throw new HttpError(404, 'not found');
  const proxy = cellProxy;
  noOverlap(req, id, mid);
  // w11546: after a change of this project on this computer that is still running, or that one would record it again.
  return shareTurns.run(`${id} ${mid}`, async () => {
    const actor = machineActor(req, id, mid);
    const by = asWho(actor);
    const before = projects.list().find((x) => x.id === id);
    if (!before) throw new HttpError(404, `no project "${id}"`);
    if (before.builtIn) throw new HttpError(400, `${before.name}'s machines are every enrolled machine; none is assigned to it`);
    if (!MACHINE_ID.test(mid)) throw new HttpError(400, 'not a machine id');
    if (!actor.admin) {
      const was = shareNow(id, mid);
      if (!was) throw new HttpError(404, `${mid} is not assigned to this project`);
      // Letting go of a full-profile share cleans the folders it has with the main portal's workers: only a computer whose
      // daemon tells them apart (w11545) does that for an owner. A queued one never started, so it is only forgotten.
      if (was.profile === 'full' && !was.pendingAssign && !machines.fullProfileShared(mid)) {
        const no = `${mid} cannot be disconnected safely now: this project's workers and the main portal's use the same folders there, and the computer is offline or its FF Factory program does not yet tell them apart (w11545). Nothing was changed`;
        console.log(`w11546: refused ${by} unassigning machine ${mid} from "${id}": ${no}`);
        throw new HttpError(409, no);
      }
    }
    // w11545: a full-profile share holds game sandboxes, editors and files not saved yet: its workers finish first, still
    // linked to their cell, and the share goes at the computer's project_unassigned. Offline, it is asked at its next hello.
    // Asked a second time of a computer that cannot answer that (offline, or on an older program), it goes at once, below.
    const share = shareNow(id, mid);
    if (force) {
      if (share?.profile !== 'full' || share.pendingAssign || share.lapsed) throw new HttpError(400, `${mid} has no workers of "${id}" to wait for: disconnect it without force`);
      if (!machines.projectForce(mid)) throw new HttpError(409, machines.isOnline(mid) ? `${mid}'s FF Factory program cannot do this yet: update it first. Nothing was changed` : `${mid} is offline: its workers can be ended only while it is connected. Nothing was changed`);
    }
    if (share?.profile === 'full' && !share.pendingAssign && !share.lapsed && (!share.leaving || machines.fullProfileShared(mid))) {
      let p: ProjectRecord;
      try {
        p = projects.markLeaving(id, mid);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      machines.post(mid, { type: 'project_unassign', project: id, ...(force ? { force } : {}) }, false);
      console.log(`w11545: ${by} is unassigning machine ${mid} from "${id}": ${force ? 'by force, its workers there are ended (w11573)' : machines.isOnline(mid) ? 'its workers there finish first' : 'it is offline, and is told when it connects'}`);
      return { project: projectFor(actor, p), leaving: true };
    }
    // The child stops now if the machine is online; offline, at its next welcome (project_sync no longer lists the project).
    machines.post(mid, { type: 'project_unassign', project: id }, false);
    const cell = projects.cellOf(id);
    const r = cell ? await proxy.call(cell, 'POST', '/internal/machine-credential', { machine: mid, action: 'revoke' }) : undefined;
    let p: ProjectRecord;
    try {
      p = projects.setMachine(id, mid, null);
    } catch (e) {
      console.warn(`w11546: ${by} unassigned machine ${mid} from "${id}" but the hub could not record it: ${(e as Error).message}`);
      throw new HttpError(400, (e as Error).message);
    }
    // Again, now that no record lists it: a computer that came back meanwhile was told by project_sync to keep it.
    machines.post(mid, { type: 'project_unassign', project: id }, false);
    console.log(`w8913: ${by} unassigned machine ${mid} from the project "${id}"${r?.status === 200 ? '' : `; its cell did not revoke the credential (${r?.status || 'unreachable'})`}`);
    return { project: projectFor(actor, p), ...(r?.status === 200 ? {} : { warning: "the project's cell did not answer: revoke the machine's credential there when it is back" }) };
  });
});

// ---- providers (docs/ffbox-integration.md): what FFBox's connector reported, newest first
route('GET', '/api/providers/ffbox/conversations', async (_r, _m, url) => providers.conversations(Number(url.searchParams.get('limit')) || 100));
route('GET', '/api/providers/ffbox/intake', async (_r, _m, url) => providers.intake(Number(url.searchParams.get('limit')) || 200));
// One conversation, read through the connector (w426): FFBox's own page is on Lothsahn's network only.
route('GET', '/api/providers/ffbox/conversation/([A-Za-z0-9._:-]{1,80})', async (_r, [id], url) => {
  const offset = Math.max(0, Math.min(Number(url.searchParams.get('offset')) || 0, 100000));
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 10, 20));
  const summary = providers.conversations(KEEP_CONVERSATIONS).find((c) => c.id === id);
  return conversationView(id, await providers.query('conversation', { id: conversationQueryId(id), offset, limit }), summary);
});
// Grouped by coarse signature, with the numbers automatic investigations will be capped by (shared/intake.ts).
route('GET', '/api/providers/ffbox/signatures', async () => groupIntake(providers.intake(2000)));

// ---- Max (docs/max.md): what agents did as Max, the token's health, and a read-only look at a few channels
route('GET', '/api/max/activity', async (_r, _m, url) => max.activity(Number(url.searchParams.get('limit')) || 100));
route('GET', '/api/max/inbound', async () => max.inbound());
route('POST', '/api/max/inbound/([\\w-]+)/seen', async (_r, [alias]) => {
  try {
    max.markSeen(alias);
  } catch (e) {
    throw new HttpError(404, (e as Error).message);
  }
  return { ok: true };
});
route('POST', '/api/max/refresh', async () => max.refresh());

// ---- the intake (docs/intake.md): Discord and FFBox requests in the ledger; a person approves or declines them
route('GET', '/api/intake', async () => intake.summary());
route('POST', '/api/intake/poll', async () => intake.checkNow());
// The Intake tab's nightly chips (w903): anyone signed in flips intake.nightly.enabled or .run's enabled flag, as set_app_config
// lets anyone (appConfig.ts SETTABLE_KEYS); the same checks, the same write, live at once.
route('POST', '/api/intake/nightly/toggle', async (req) => {
  const b = await readJson<{ which?: unknown; on?: unknown }>(req);
  if (b.which !== 'enabled' && b.which !== 'run' && b.which !== 'review') throw new HttpError(400, '"which" is "enabled", "run" or "review"');
  if (typeof b.on !== 'boolean') throw new HttpError(400, '"on" is true or false');
  const me = requesterOf(req);
  let r;
  try {
    r = toggleNightly(configPath(), cfg, b.which, b.on, identity.list().map((u) => u.userId));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  console.log(`app config: ${r.key} ${r.before} -> ${r.after}, set by ${me.displayName} (${me.userId}) from the Intake tab`);
  providers.configChanged();
  const summary = intake.summary();
  broadcast({ type: 'intake', intake: summary });
  return { key: r.key, before: r.before, after: r.after, intake: summary };
});
// The ledger cleanup now (an owner's): what it closed, resumed and stalled, in a line.
route('POST', '/api/ledger/cleanup', async (req) => {
  if (identity.get(requesterOf(req).userId)?.role !== 'owner') throw new HttpError(403, 'only the owner runs the ledger cleanup');
  return { summary: await ledgerSweep.run() };
});
route('POST', '/api/work/(w[0-9]+)/approve', async (req, [id]) => {
  const w = agents.orchestrators.approveIntake(id, requesterOf(req));
  return { id: w.id, status: w.status, approval: w.approval };
});
// A request's priority from the dashboard (w2049): one of its people, an intake reviewer or an owner.
route('POST', '/api/work/(w[0-9]+)/priority', async (req, [id]) => {
  const b = await readJson<{ priority?: string }>(req);
  // w4710: `release` (frantic's name before w4710) is accepted as frantic
  const priority = asWorkPriority(b.priority);
  if (!priority) throw new HttpError(400, `priority is one of ${WORK_PRIORITIES.join(', ')}`);
  try {
    const me = requesterOf(req);
    const w = agents.orchestrators.setPriority(id, me, priority, identity.get(me.userId)?.role === 'owner');
    return { id: w.id, priority: w.priority };
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
// w5577: the hand-up card (12 h unfiled): its person files the follow-ups (through their own orchestrator's file_follow_ups,
// every request_work limit included) or drops them. Nothing files a hand-up by itself.
route('POST', '/api/work/(w[0-9]+)/handups/file', async (req, [id]) => {
  try {
    return { id, ...(await agents.orchestrators.fileHandUps(id, requesterOf(req))) };
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
// w11569: a person takes back what the project's orchestrator answered or closed for them ("Answered for you").
route('POST', '/api/work/(w[0-9]+)/card-review/undo', async (req, [id]) => {
  const b = await readJson<{ at?: string }>(req);
  if (typeof b.at !== 'string' || !b.at) throw new HttpError(400, 'at: which one (its doneAt)');
  try {
    return { id, text: agents.orchestrators.undoCardReview(id, requesterOf(req), b.at) };
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
route('POST', '/api/work/(w[0-9]+)/handups/drop', async (req, [id]) => {
  const b = await readJson<{ note?: string }>(req);
  try {
    const w = agents.orchestrators.dropHandUps(id, requesterOf(req), typeof b.note === 'string' ? b.note : undefined);
    return { id: w.id, status: w.status };
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
route('POST', '/api/work/(w[0-9]+)/decline', async (req, [id]) => {
  const b = await readJson<{ note?: string }>(req);
  const w = agents.orchestrators.declineIntake(id, requesterOf(req), typeof b.note === 'string' ? b.note.slice(0, 300) : undefined);
  return { id: w.id, status: w.status, approval: w.approval };
});
// ---- the token vault (docs/vault.md, w512): the owner's only. A value goes in and is never sent back: every answer is
// the entries' metadata (fingerprint, last four characters). No orchestrator tool reaches these routes.
const requireOwner = (req: http.IncomingMessage) => {
  // w8944: on the hub a portal owner (§8.1 H2); on a cell, that project's owner.
  if (!auth.managesHere(auth.user(req))) throw new HttpError(403, 'only an owner manages the token vault');
};
const vaultView = () => ({
  status: vault.status(),
  entries: vault.list().map((e) => {
    const s = vaultScopeOf(e);
    return { ...e, scope: s.scope, hostPath: s.hostPath };
  }),
  kinds: VAULT_KINDS,
  roles: VAULT_ROLES,
  people: identity.list().map((u) => ({ userId: u.userId, displayName: u.displayName })),
  machines: machines.list().map((m) => ({ id: m.id, online: machines.isOnline(m.id), claudeFromVault: true, githubFromVault: githubFromVault(cfg, m.id) })),
  enrolled: enrolledMachines(cfg.dataDir),
  github: github.list(),
  githubPortal: portalFromVault(cfg),
  githubApps: githubApps.list(),
  gemini: gemini.list(),
  antigravity: agyAccounts.list(),
  agySignIn: agySignIn.view(),
  claude: vaultClaudeStates(),
});
/** w8924: every pooled Claude token's state for the vault page (poolLabel and its line; a refusal's when and why). */
function vaultClaudeStates(): VaultClaudeState[] {
  const out: VaultClaudeState[] = [];
  for (const list of gatePoolsRaw().values())
    for (const t of list) {
      const r = usage.refusedOf(`token:${t.entry.fingerprint}`);
      out.push({ fingerprint: t.entry.fingerprint, label: poolLabel(t.view, t.priority), text: t.view.shown.replace(NO_NUMBERS_YET, VAULT_NO_NUMBERS_YET), ...(r ? { refused: { at: new Date(r.at).toISOString(), why: r.why } } : {}) });
    }
  return out;
}
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : undefined);
const vaultChanged = () => {
  usage.poke();
  // w8926: a lent Claude entry rotated, regranted or removed here reaches the cells now, not at the next 15-second push.
  void cellProxy?.pushAll();
  // The banners follow at once, not at the next 20-second refresh: a removed entry's banner goes now (its health is read
  // from what the vault holds), and what the checks below find shows when they are done.
  refreshTokenWarnings();
  // A grant may have changed which machines get an app: they get the new set either way.
  void Promise.allSettled([github.tick().then(() => machines.pushOwnGithub()), githubApps.tick().then(() => machines.pushGhAppTokens())]).then(() => refreshTokenWarnings());
  void gemini.tick();
  void agyAccounts.tick();
};
// Probe every GitHub token and the portal's login now (w904, the banner's and the vault page's "Re-check now"): anyone
// signed in, as the banner is shown to a token's own person; GitHub reads only, at most every 30 seconds, never a value.
route('POST', '/api/github/recheck', async () => {
  const ran = await github.recheck();
  refreshTokenWarnings();
  return { ran };
});
// ---- device approval (docs/identity.md, "Device approval"): the owners see every browser that asked to sign in as a
// member and approve, deny or revoke it, from their own logged-in session only (no API key reaches /api/*).
const requireDeviceOwner = (req: http.IncomingMessage) => {
  // w8944: on the hub a portal owner (§8.1 H2); on a cell, that project's owner.
  const by = auth.user(req);
  if (!by || !auth.managesHere(by)) throw new HttpError(403, 'only an owner approves devices');
  return { userId: by };
};
// w8913 (review F4): an owner sees the browsers of this project's people; the admin sees every login's.
const deviceViews = (by: string) =>
  auth
    .deviceList()
    .filter((d) => auth.decidesDevicesOf(by, d.username))
    .map((d) => ({ ...d, displayName: auth.account(d.username)?.displayName ?? d.username }));
// w5524: what owner device approval held or would have held, newest first, for the owners' Devices list.
const deviceLogViews = (by: string) =>
  auth
    .deviceLogList()
    .filter((e) => auth.decidesDevicesOf(by, e.username))
    .map((e) => ({ ...e, displayName: auth.account(e.username)?.displayName ?? e.username }));
route('GET', '/api/devices', async (req) => {
  const me = requireDeviceOwner(req);
  return { deviceApproval: cfg.deviceApproval ?? 'off', ownerDeviceApproval: cfg.ownerDeviceApproval ?? OWNER_DEVICE_APPROVAL_DEFAULT, devices: deviceViews(me.userId), current: auth.currentDevice(req), log: deviceLogViews(me.userId) };
});
route('POST', DEVICE_DECISION_PATH, async (req, [id, action]) => {
  // w7465: under enforce, only a browser already approved (or the tailnet) decides, so a held browser never approves itself.
  // w7474: the route's checks live in auth.deviceDecisionRoute, so ownerDevices.test.ts runs them.
  const r = auth.deviceDecisionRoute(req, id, action as 'approve' | 'deny' | 'revoke');
  if (r.status !== 200) throw new HttpError(r.status, r.error);
  return { device: r.device, devices: deviceViews(auth.user(req)!) };
});
route('GET', '/api/vault', async (req) => {
  requireOwner(req);
  return vaultView();
});
route('POST', '/api/vault', async (req) => {
  requireOwner(req);
  const b = await readJson<Record<string, unknown>>(req, 64 * 1024);
  const kind = String(b.kind ?? '') as VaultKind;
  // w10804: portal-owner-added subscription accounts (claude, antigravity) default to shared portal pool access
  // ('anyone') unless explicitly marked personal/owner-only.
  const rawShare = typeof b.share === 'string' && b.share.trim() ? normalizeShare(b.share) : undefined;
  const defaultShare: VaultShare | undefined = (SUBSCRIPTION_KINDS as readonly string[]).includes(kind) ? 'anyone' : undefined;
  vault.add({
    name: String(b.name ?? '').trim(),
    kind,
    value: typeof b.value === 'string' ? b.value.trim() : '',
    env: typeof b.env === 'string' && b.env.trim() ? b.env.trim() : undefined,
    owner: typeof b.owner === 'string' && b.owner.trim() ? b.owner.trim() : undefined,
    email: typeof b.email === 'string' && b.email.trim() ? b.email.trim() : undefined,
    share: rawShare ?? defaultShare,
    roles: strings(b.roles) as VaultRole[] | undefined,
    machines: strings(b.machines),
    // A GitHub App (w1519): its App ID and the accounts whose installations it uses.
    ...(typeof b.appId === 'string' && b.appId.trim() ? { appId: b.appId.trim() } : {}),
    ...(strings(b.appOwners) ? { appOwners: strings(b.appOwners) } : {}),
    ...(b.uninstallOthers === true ? { uninstallOthers: true } : {}),
  });
  vaultChanged();
  return vaultView();
});
// w8013: sign a Google account in to the Antigravity CLI on the portal. The person opens the link this returns, signs in with
// Google, and pastes the code Google shows into the next route; agy's files go straight into the vault (server/agyAccounts.ts).
route('POST', '/api/vault-agy/start', async (req) => {
  requireOwner(req);
  const b = await readJson<{ name?: unknown; owner?: unknown; share?: unknown }>(req, 4 * 1024);
  const owner = typeof b.owner === 'string' && b.owner.trim() ? b.owner.trim() : undefined;
  const share = typeof b.share === 'string' && b.share.trim() ? (normalizeShare(b.share) ?? 'anyone') : 'anyone';
  const signIn = await agySignIn.start(String(b.name ?? '').trim(), owner, share);
  // The page the person opens (server/agySignInPage.ts): a link an orchestrator can hand them, holding no secret.
  const base = (cfg.publicUrl ?? `http://localhost:${cfg.port}`).replace(/\/+$/, '');
  return { signIn, page: `${base}/agy-sign-in/${signIn.id}` };
});
// The sign-in the page shows (owner-only; the link is no secret, the code it gives back needs agy's own verifier).
route('GET', '/api/vault-agy/([0-9a-f]{12})', async (req, [id]) => {
  requireOwner(req);
  const v = agySignIn.view();
  if (!v || v.id !== id) throw new HttpError(404, 'no sign-in under this link; ask for a new one');
  return { signIn: v, ...(v.state === 'done' ? { health: agyAccounts.list().find((h) => h.name === v.name) } : {}) };
});
route('POST', '/api/vault-agy/([0-9a-f]{12})/code', async (req, [id]) => {
  requireOwner(req);
  const b = await readJson<{ code?: unknown }>(req, 4 * 1024);
  const got = await agySignIn.code(id, typeof b.code === 'string' ? b.code : '');
  if (got.view.state === 'done') vaultChanged();
  return { signIn: got.view, health: got.health, vault: vaultView() };
});
route('POST', '/api/vault-agy/cancel', async (req) => {
  requireOwner(req);
  agySignIn.cancel();
  return vaultView();
});
route('POST', '/api/vault-agy/check', async (req) => {
  requireOwner(req);
  await agyAccounts.tick(true, true);
  return vaultView();
});
/**
 * w8926 (docs/vault.md §17): on a cell, an entry the main portal lends is changed there only; the next push would undo a
 * change made here anyway. fffctl on the cell's machine still can (a repair), and the hub's next push sets it back.
 */
const refuseLent = (name: string) => {
  if (vault.list().find((e) => e.name === name)?.fromHub) throw new HttpError(409, `${name} is lent by the main portal: rotate, change or remove it on the main portal's Vault page, or stop lending it to this project there`);
};
/**
 * w8926, w10948: every project with a cell, whoever owns it (a shared entry goes to all of them, w10805), each with whether
 * the signed-in person lets their entries go to it, whether that is their choice or the default, and which go (names only).
 */
const lendingView = (me: string) =>
  projects
    .list()
    .flatMap((p) => {
      const cell = projects.cells().find((c) => c.id === p.id);
      if (!cell) return [];
      const cellMachines = checkCellMachines(p, []).allowed;
      const lent = lentFor({ id: p.id, remote: cell.remote, machine: p.cell?.machine, machines: cellMachines, pool: p.pool }, { accounts: () => [{ userId: me }], roleIn: (u, id) => auth.roleIn(u, id) }, claudeLending, (o) => vault.lendable(o)) ?? [];
      const choice = claudeLending.choice(me, p.id);
      const changed = claudeLending.changed(me, p.id);
      return { project: p.id, name: p.name, on: claudeLending.lends(me, p.id), chosen: choice !== undefined, entries: lent.map((e) => e.name), ...(changed ? { changed: namedChange(changed) } : {}) };
    });
/** w11813: a change's record with the name of who made it. */
const namedChange = (c: { by: string; at: string }) => ({ ...c, name: identity.get(c.by)?.displayName ?? c.by });
/**
 * w11813: whose lending or limits a call is about: the signed-in person's own, or, for the admin only, another login's by
 * `person`. Anyone else naming another person gets a 403 before anything says whether that person exists.
 */
function vaultPerson(req: http.IncomingMessage, person: unknown): { me: string; who: string; other: boolean } {
  const me = auth.user(req)!;
  if (person === undefined || person === null) return { me, who: me, other: false };
  if (typeof person !== 'string' || !person.trim()) throw new HttpError(400, 'person is a login name; leave it out for your own');
  const want = person.trim().toLowerCase();
  if (want === me.toLowerCase()) return { me, who: me, other: false };
  if (!auth.isAdmin(me)) throw new HttpError(403, "only the admin sees or changes what another person's accounts are lent to");
  const who = auth.accountsNow().find((a) => a.userId.toLowerCase() === want)?.userId;
  if (!who) throw new HttpError(404, `no login "${person.trim()}" on this portal`);
  return { me, who, other: true };
}
/**
 * w11813: one plain line in the owner's own FF Factory chat, waking nobody, when the admin changed something of theirs. False
 * when it reached nobody: a login without the portal has no chat here (nor a Settings page to change it back), so the admin's
 * answer says `told: false`.
 */
function tellAccountOwner(who: string, text: string): boolean {
  try {
    const u = identity.requester(who);
    if (!u) {
      console.warn(`w11813: ${who} was not told of the admin's change: no access to this portal, so no chat here`);
      return false;
    }
    const to = agents.orchestrators.personalFor(u, true);
    if (!sessions.deliverDisplayOnly(to.info.id, text, text.slice(0, 200))) sessions.send(to.info.id, text, 'system');
    return true;
  } catch (e) {
    console.warn(`w11813: ${who} could not be told of the admin's change: ${(e as Error).message}`);
    return false;
  }
}
const projectName = (id: string) => (id === MAIN_WORK ? "the main portal's own work" : (projects.list().find((p) => p.id === id)?.name ?? id));
/** w10948: who chooses where entries go: a portal owner, and anyone else who owns a Claude or Google sign-in here. */
const requireLender = (req: http.IncomingMessage) => {
  const me = auth.user(req);
  if (me && vault.list().some((e) => (LENT_KINDS as readonly string[]).includes(e.kind) && e.owner?.toLowerCase() === me.toLowerCase())) return;
  requireOwner(req);
};
route('GET', '/api/vault/lending', async (req, _p, url) => {
  requireLender(req);
  const { who, other } = vaultPerson(req, url.searchParams.get('person'));
  if (cfg.cellMode) return { projects: [] };
  return { ...(other ? { person: who } : {}), projects: lendingView(who) };
});
route('PUT', '/api/vault/lending', async (req) => {
  requireLender(req);
  if (cfg.cellMode) throw new HttpError(400, 'a project lends nothing on; its owners choose on the main portal');
  const b = await readJson<{ project?: unknown; on?: unknown; person?: unknown }>(req, 4 * 1024);
  const { me, who, other } = vaultPerson(req, b.person);
  if (other && typeof b.on !== 'boolean' && b.on !== null) throw new HttpError(400, 'on is true or false, or null for the default');
  const project = typeof b.project === 'string' ? b.project : '';
  // w10948: any project, one they hold no role in included: their shared entries go there too (w10805).
  if (!projects.cells().some((c) => c.id === project)) throw new HttpError(404, 'no project with a cell by that id');
  let told: boolean | undefined;
  const changed = claudeLending.set(who, project, typeof b.on === 'boolean' ? b.on : undefined, me);
  if (other) {
    console.log(`w11813: the admin ${me} ${typeof b.on === 'boolean' ? `switched ${b.on ? 'on' : 'off'}` : 'set back to the default'} the lending of ${who}'s Claude and Google entries to ${project}${changed ? '' : ' (it was so already)'}`);
    if (changed) {
      const did = typeof b.on === 'boolean' ? `switched ${b.on ? 'on' : 'off'}` : 'set back to the default (on)';
      told = tellAccountOwner(who, `${namedChange({ by: me, at: '' }).name}, the portal's admin, ${did} the lending of your Claude and Google sign-ins to ${projectName(project)}. You can change it again at any time: Settings, Vault, on the main portal.`);
    }
  } else console.log(`w8926: ${me} ${typeof b.on === 'boolean' ? (b.on ? 'lends' : 'stopped lending') : 'reset to the default lending of'} their Claude entries ${typeof b.on === 'boolean' ? 'to' : 'for'} ${project}`);
  void cellProxy?.pushAll();
  return { ...(other ? { person: who, ...(told === undefined ? {} : { told }) } : {}), projects: lendingView(who) };
});
/** w11810: what each project may use of the signed-in person's own accounts, what it used, and whether it is held (server/projectLimits.ts). */
const limitsView = (me: string) => {
  projectLimits!.refresh();
  return { accounts: projectLimits!.view(me).map((a) => ({ ...a, projects: a.projects.map((r) => (r.changed ? { ...r, changed: namedChange(r.changed) } : r)) })) };
};
route('GET', '/api/vault/project-limits', async (req, _p, url) => {
  requireLender(req);
  const { who, other } = vaultPerson(req, url.searchParams.get('person'));
  if (cfg.cellMode) return { accounts: [] };
  return { ...(other ? { person: who } : {}), ...limitsView(who) };
});
route('PUT', '/api/vault/project-limits', async (req) => {
  requireLender(req);
  if (cfg.cellMode) throw new HttpError(400, "an account's owner sets what each project may use of it on the main portal");
  const b = await readJson<{ account?: unknown; project?: unknown; percent?: unknown; person?: unknown }>(req, 4 * 1024);
  const { me, who, other } = vaultPerson(req, b.person);
  if (b.percent !== null && typeof b.percent !== 'number') throw new HttpError(400, 'percent is a whole number from 1 to 100, or null for no limit');
  const [account, project] = [typeof b.account === 'string' ? b.account : '', typeof b.project === 'string' ? b.project : ''];
  const entry = vault.list().find((e) => e.name.toLowerCase() === account.toLowerCase());
  const before = entry && projectLimits!.limit(entry.id, project);
  const refused = projectLimits!.setBy(who, account, project, b.percent, me);
  if (refused) throw new HttpError(refused.status, refused.error);
  let told: boolean | undefined;
  if (other && (before ?? null) !== b.percent) {
    const did = b.percent === null ? `cleared the limit on what ${projectName(project)} may use of your account ${entry!.name}` : `set a limit on your account ${entry!.name}: ${projectName(project)} may use ${b.percent}% of its week`;
    told = tellAccountOwner(who, `${namedChange({ by: me, at: '' }).name}, the portal's admin, ${did}. You can change it again at any time: Settings, Vault, on the main portal.`);
  }
  console.log(`w11810: ${me} ${b.percent === null ? 'cleared the limit of' : `set a limit of ${b.percent}% of the week for`} project ${project} on ${account}${other ? ` (the admin, for its owner ${who}; w11813)` : ''}`);
  void cellProxy?.pushAll();
  agents.applyAccountConfig('a project limit changed');
  return { ...(other ? { person: who, ...(told === undefined ? {} : { told }) } : {}), ...limitsView(who) };
});
route('POST', '/api/vault/([a-z0-9._-]{1,40})/rotate', async (req, [name]) => {
  requireOwner(req);
  refuseLent(name);
  const b = await readJson<{ value?: unknown }>(req, 64 * 1024);
  vault.rotate(name, typeof b.value === 'string' ? b.value.trim() : '');
  vaultChanged();
  return vaultView();
});
route('PATCH', '/api/vault/([a-z0-9._-]{1,40})', async (req, [name]) => {
  requireOwner(req);
  refuseLent(name);
  const b = await readJson<Record<string, unknown>>(req, 16 * 1024);
  const patch: UpdateInput = {
    ...(typeof b.owner === 'string' ? { owner: b.owner.trim() } : {}),
    ...(typeof b.email === 'string' ? { email: b.email.trim() } : {}),
    ...(b.share !== undefined ? { share: b.share as VaultShare } : {}),
    ...(b.roles !== undefined ? { roles: (strings(b.roles) ?? []) as VaultRole[] } : {}),
    ...(b.machines !== undefined ? { machines: strings(b.machines) ?? [] } : {}),
    ...(typeof b.disabled === 'boolean' ? { disabled: b.disabled } : {}),
    // A GitHub App's settings (w1519), changed on the vault page without its key; the vault refuses them on other kinds.
    ...(typeof b.appId === 'string' ? { appId: b.appId.trim() } : {}),
    ...(b.appOwners !== undefined ? { appOwners: strings(b.appOwners) ?? [] } : {}),
    ...(typeof b.uninstallOthers === 'boolean' ? { uninstallOthers: b.uninstallOthers } : {}),
  };
  // w8926, w10948: an entry's owner decides whom it serves and where, so only they or the admin change its sharing. An
  // entry with no owner is the portal's own: any portal owner manages it.
  const was = vault.list().find((e) => e.name === name);
  const me = auth.user(req);
  if (was?.owner && !(me && (me.toLowerCase() === was.owner.toLowerCase() || auth.isAdmin(me)))) {
    const changes = sharingChanges(was, patch);
    if (changes.length) throw new HttpError(403, `${name} is ${was.owner}'s: only ${was.owner} or the admin changes its sharing (${changes.join(', ')})`);
  }
  vault.update(name, patch);
  vaultChanged();
  return vaultView();
});
route('DELETE', '/api/vault/([a-z0-9._-]{1,40})', async (req, [name]) => {
  requireOwner(req);
  refuseLent(name);
  vault.remove(name);
  vaultChanged();
  return vaultView();
});
// Revoke a machine's credential (docs/vault.md, section 3): its link drops now, its record stays. A new one comes from
// `fffctl machine-credential issue` or a redeploy (add_machine).
route('POST', '/api/machines/([a-z0-9-]{1,40})/revoke-credential', async (req, [id]) => {
  requireOwner(req);
  if (!revokeMachineToken(cfg.dataDir, id)) throw new HttpError(404, `machine ${id} holds no credential`);
  machines.dropRevoked();
  return vaultView();
});
// The usage meters' Refresh: poll every account now, here and on each connected machine (docs/accounts.md).
// What work costs (w859, docs/spend.md): the cost of each request in the ledger, one request in full, and the analysis.
route('GET', '/api/spend/summary', async () => {
  spend.syncWork();
  const requests: SpendSummaryReply['requests'] = {};
  for (const w of store.work.values()) {
    const r = spend.request(w.id);
    if (r) {
      // the workers' own cost; the coordinators' turns on the request are beside it (w1160)
      const { workers, coordination } = spend.splitOf(r);
      requests[w.id] = { usd: workers.usd, in: workers.in, out: workers.out, cr: workers.cr, cw: workers.cw, sessions: Object.values(r.sessions).filter((s) => s.role !== 'dispatcher' && s.role !== 'personal' && s.role !== 'ops').length, estimatedUsd: r.estimated.usd, coordinationUsd: coordination.usd };
    }
  }
  return { requests };
});
route('GET', '/api/spend/request/(w[0-9]+|_[a-z0-9:_-]+)', async (_r, [id]) => {
  spend.syncWork();
  const r = spend.request(id);
  if (!r) return { request: null, sessions: [] };
  const retain = dataGuardSettings(cfg).retainDays;
  return {
    request: r,
    retainDays: retain,
    sessions: spend.sessionsOf(id).map(({ session: s, share }) => ({ id: s.id, role: s.role, title: s.title, machine: s.machine, share, transcript: s.transcript ?? { state: 'full' }, keptUntil: (() => { const u = spend.protectedUntil(s.id, retain); return u === undefined || !Number.isFinite(u) ? null : new Date(u).toISOString(); })(), keptWhileOpen: spend.protectedUntil(s.id, retain) === Infinity, hasTranscript: store.hasTranscript(s.id) })),
  };
});
route('GET', '/api/spend/report', async (_r, _m, url) => {
  spend.syncWork();
  const days = Number(url.searchParams.get('days')) || 7;
  const top = Number(url.searchParams.get('top')) || 10;
  const dir = store.transcriptsDir;
  return { report: buildReport(spend, Date.now(), { days, top, agySignIn: agents.agySignIn, planQuota: agents.planQuota }), footprint: footprint(dir, Date.now(), gzipRatioCached(dir)), guard: dataGuardSettings(cfg), backfill: spend.backfill ?? null };
});
// w10240: CI metrics scoreboard, main breaks, and trend markers for the compact CI portal tab.
route('GET', '/api/ci-metrics/scoreboard', async (_r, _m, url) => {
  const repo = repoNamed(url.searchParams.get('repo') ?? undefined) ?? FFU_REPO;
  const days = Number(url.searchParams.get('days')) || 14;
  const compareDate = url.searchParams.get('compareDate') || undefined;
  const comparePrRaw = Number(url.searchParams.get('comparePr'));
  const comparePr = Number.isInteger(comparePrRaw) && comparePrRaw > 0 ? comparePrRaw : undefined;
  const compareDays = Number(url.searchParams.get('compareDays')) || 3;
  const includeRetired = url.searchParams.get('includeRetired') === '1';
  return buildScoreboard(testHistory, {
    repo,
    trendDays: days,
    compareDate,
    comparePr,
    compareDays,
    includeRetired,
    spend,
    refreshPr: (r, pr) => ciMetricsCollector.fetchPr(r, pr),
  });
});
route('GET', '/api/ci-metrics/breaks', async (_r, _m, url) => {
  const repo = repoNamed(url.searchParams.get('repo') ?? undefined) ?? FFU_REPO;
  const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 7));
  const untilIso = new Date().toISOString();
  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const read = (sql: string, ...args: (string | number | null)[]) => testHistory.allApart(sql, ...args);
  const [{ breaks }, mainRun] = await Promise.all([deriveMainBreaks(testHistory, repo, sinceIso, untilIso), readMainRun(read, repo, Date.now())]);
  return { repo, days, breaks, ...(mainRun ? { mainRun } : {}) };
});
route('POST', '/api/ci-metrics/markers', async (req) => {
  const body = await readJson<{ repo?: string; at?: string; pr?: number; request?: string; label?: string }>(req, 16 * 1024);
  const repo = repoNamed(body?.repo) ?? FFU_REPO;
  const label = typeof body?.label === 'string' ? body.label.trim() : '';
  if (!label) throw new HttpError(400, 'label is required');
  await testHistory.idle();
  let at = typeof body?.at === 'string' && body.at.trim()
    ? new Date(body.at.trim().length === 10 ? `${body.at.trim()}T00:00:00Z` : body.at.trim()).toISOString()
    : new Date().toISOString();
  const pr = typeof body?.pr === 'number' && Number.isInteger(body.pr) && body.pr > 0 ? body.pr : null;
  let request = typeof body?.request === 'string' && /^w\d+$/.test(body.request) ? body.request : null;
  if (pr) {
    const prRow = testHistory.all('SELECT merged_at, request FROM ci_prs WHERE repo = ? AND pr = ?', repo, pr)[0];
    let mergedAt = prRow?.merged_at ? String(prRow.merged_at) : null;
    let prReq = prRow?.request ? String(prRow.request) : null;
    if (!mergedAt) {
      const live = await ciMetricsCollector.fetchPr(repo, pr);
      if (live) {
        mergedAt = live.mergedAt;
        prReq = prReq ?? live.request;
      }
    }
    if (mergedAt) at = mergedAt;
    else if (!body?.at?.trim()) throw new HttpError(400, `PR #${pr} is not merged yet (pass an explicit date to mark a non-merged PR)`);
    if (!request && prReq) request = prReq;
  }
  const id = testHistory.addCiMarker({ repo, at, pr, request, label, by: 'portal' });
  return { id, repo, at, pr, request, label };
});
// The Refresh usage button (w8737): it also clears every token-out mark (w1745) first, so the meters and the pools show the
// readings; a token Claude still refuses is marked again at its next refusal (docs/vault.md "When a token runs out").
route('POST', '/api/usage/refresh', async () => {
  const cleared = usage.clearOuts('all', 'Refresh usage').map((x) => x.label);
  // w9018: and each Antigravity sign-in's quota (`agy usage` only, no prompt): its daily check, now
  if (!isDryRun) void agyAccounts.tick(true).catch((e) => console.warn(`antigravity: usage refresh failed: ${String(e)}`));
  return { started: usage.refreshNow(), machines: machines.requestUsage(), cleared };
});

route('GET', '/api/sessions/([\\w-]+)/events', async (_r, [id], url) => {
  sessions.get(id);
  // from=<seq>: everything from there on (a search hit older than the usual last 500).
  const from = Number(url.searchParams.get('from'));
  if (from > 0) return store.readTranscriptFrom(id, from);
  return store.readTranscript(id, Number(url.searchParams.get('limit')) || 500);
});

// ---- transcript search (server/search.ts)

route('GET', '/api/search', async (_r, _p, url) => {
  const q = url.searchParams;
  return agents.search({
    query: need(q.get('q'), 'q'),
    sandbox: q.get('sandbox') || undefined,
    machine: q.get('machine') || undefined,
    agent: q.get('agent') || undefined,
    since: q.get('since') || undefined,
    until: q.get('until') || undefined,
    limit: Number(q.get('limit')) || undefined,
  });
});

/**
 * The sends the page named (`clientId`, w893) and the server took, so a send repeated after an answer that never came
 * (the connection dropped after the message got through) is taken once. Kept ten minutes, per chat.
 */
const SENDS_KEPT_MS = 10 * 60_000;
const takenSends = new Map<string, number>();
/** A taken message is on disk when the page hears so, as before its writes left the event loop (w11167); a disk that hangs holds no answer. */
const savedSoon = () => fileWrites.allWithin(2000);

route('POST', '/api/sessions/([\\w-]+)/message', async (req, [id]) => {
  // The page has no input here; a direct POST gets this error.
  agents.orchestrators.refuseHumanChat(sessions.get(id).info);
  if (sessions.get(id).info.kind !== 'orchestrator' && sessions.get(id).info.kind !== 'ops') mayAct(req, sessions.get(id).info);
  // Images come base64 in the JSON (the UI shrinks them first), so this body may be large.
  const { text, images, attachments: attachmentIds, replyTo, clientId, voice } = await readJson<SendMessageRequest>(req, 40 * 1024 * 1024);
  const sendKey = typeof clientId === 'string' && clientId && clientId.length <= 80 ? `${id}:${clientId}` : undefined;
  if (sendKey) {
    const now = Date.now();
    for (const [k, at] of takenSends) if (now - at > SENDS_KEPT_MS) takenSends.delete(k);
    if (takenSends.has(sendKey)) return { duplicate: true };
  }
  /** The send went through: a repeat of it is the same message. */
  const taken = <T>(answer: T): T => {
    if (sendKey) takenSends.set(sendKey, Date.now());
    return answer;
  };
  const imgs = checkImages(images);
  // Other files were uploaded first (POST /api/attachments): the message names them by id (docs/attachments.md).
  const files = attachments.resolve(attachmentIds);
  const s = sessions.get(id);
  // A standing agent only works inside a run (budget, no overlap, agent limit): a message starts one.
  if (s.info.kind === 'standing' && s.info.standingId) {
    if (imgs.length) throw new HttpError(400, 'standing agents take text only; describe the image or put it in their folder');
    if (files.length) throw new HttpError(400, 'standing agents take text only; attach the file in an orchestrator or worker chat');
    return taken({ note: agents.standing.runNow(s.info.standingId, 'message', need(text, 'text'), requesterOf(req)) });
  }
  if (!imgs.length && !files.length) need(text, 'text');
  if (s.info.kind === 'ops') throw new HttpError(403, OPS_REFUSED);
  mayDrive(req, s.info);
  // `/compact [focus]` (w518) is no message: it compacts the conversation. Its wake_me check-in and budgets stay.
  const focus = s.info.kind === 'orchestrator' && !imgs.length && !files.length && replyTo === undefined ? compactCommand(String(text ?? '')) : undefined;
  if (focus !== undefined) return taken({ note: compactNow(id, focus, requesterOf(req)) });
  // A reply carries the message it answers, quoted by the server from the transcript (w866); refused before anything else changes.
  const words = agents.orchestrators.replyWords(id, String(text ?? '').trim(), replyTo);
  if (s.info.kind === 'orchestrator') {
    // A person wrote to their orchestrator: its own wake_me check-in is moot, and its budgets start again.
    agents.waker.cancel(id);
    agents.orchestrators.personWrote(id);
  }
  // The calls a gate refused in earlier turns ride along with the person's message (w830), marked as FF Factory's.
  // A dictated message (w8923) starts with the voice line, so the agent reads misheard words as the transcript's, not the person's.
  const spoken = voice === true ? voiceText(words) : words;
  const said = spoken + (s.info.kind === 'orchestrator' ? agents.orchestrators.heldOffer(id, words) : '');
  await agents.sendWithAttachments(id, said, 'human', { images: imgs, attachments: files, requestedBy: requesterOf(req) });
  const done = taken({});
  await savedSoon();
  return done;
});

// An emoji reaction on a message of the person's own orchestrator chat (w866): a short answer the orchestrator reads with the
// message quoted. Not the person's own words (agents.orchestrators.react), and taken back with on: false.
route('POST', '/api/sessions/([\\w-]+)/react', async (req, [id]) => {
  const s = sessions.get(id);
  if (s.info.kind !== 'orchestrator') throw new HttpError(400, "reactions are for the orchestrators' chats");
  mayDrive(req, s.info);
  const { seq, emoji, on } = await readJson<ReactRequest>(req);
  return { changed: agents.orchestrators.react(id, Number(seq), String(emoji ?? ''), on !== false, requesterOf(req)) };
});

// A click on a button of a question with buttons (ask_person, w1397): it is sent as the person's own reply to the question, as
// a typed reply is (the same turn, the same budgets). The label and the quote come from the transcript, never from the page;
// a question that is answered already refuses (409), so the buttons lock whoever clicks twice.
route('POST', '/api/sessions/([\\w-]+)/answer', async (req, [id]) => {
  const s = sessions.get(id);
  if (s.info.kind !== 'orchestrator') throw new HttpError(400, "questions with buttons are for the orchestrators' chats");
  mayDrive(req, s.info);
  const { seq, choice, clientId, attachments: attachmentIds } = await readJson<AnswerRequest>(req);
  // Files attached to the answer (w1912) were uploaded first, as for a message; refused before anything changes.
  const files = attachments.resolve(attachmentIds);
  const sendKey = typeof clientId === 'string' && clientId && clientId.length <= 80 ? `${id}:${clientId}` : undefined;
  if (sendKey && takenSends.has(sendKey)) return { duplicate: true };
  let words: string;
  try {
    words = agents.orchestrators.answerWords(id, Number(seq), Number(choice));
  } catch (e) {
    const m = (e as Error).message;
    throw new HttpError(m.startsWith('already answered') ? 409 : 400, m);
  }
  agents.waker.cancel(id);
  agents.orchestrators.personWrote(id);
  await agents.sendWithAttachments(id, words + agents.orchestrators.heldOffer(id), 'human', { images: [], attachments: files, requestedBy: requesterOf(req) });
  if (sendKey) takenSends.set(sendKey, Date.now());
  await savedSoon();
  return {};
});

/** Compact an orchestrator's conversation (w518); a refusal is a 409 the page shows. */
function compactNow(id: string, focus: string, by: Requester): string {
  try {
    return sessions.compact(id, focus, by);
  } catch (e) {
    throw new HttpError(409, `Not compacted: ${(e as Error).message}.`);
  }
}

// `/compact` as a button (w518): a person's own orchestrator for them, the dispatcher (nobody chats with it) for an owner.
route('POST', '/api/sessions/([\\w-]+)/compact', async (req, [id]) => {
  const s = sessions.get(id);
  if (s.info.kind !== 'orchestrator') throw new HttpError(400, '/compact is for the orchestrators\' chats');
  mayDrive(req, s.info);
  const { instructions } = await readJson<{ instructions?: string }>(req);
  return { note: compactNow(id, String(instructions ?? ''), requesterOf(req)) };
});

// A person cleared messages other people sent them, in the bubble over their own chat's message box (w1546,
// docs/orchestrators.md "People to people"): `ids`, or all of them. Only their own chat (mayDrive).
route('POST', '/api/sessions/([\\w-]+)/person-messages/read', async (req, [id]) => {
  const s = sessions.get(id);
  mayDrive(req, s.info);
  const { ids } = await readJson<{ ids?: unknown }>(req);
  if (ids !== undefined && !(Array.isArray(ids) && ids.every((x) => typeof x === 'string'))) throw new HttpError(400, 'ids: a list of message ids, or none for all');
  return { cleared: agents.orchestrators.readPersonMessages(id, ids as string[] | undefined) };
});
// A person answers one of those messages straight from the bubble (w1831, docs/orchestrators.md "People to people"): the
// words go to its sender as message_person sends them, with no turn of the orchestrator in between, and land in this chat
// as the person's own message (Orchestrators.replyToPerson). Only their own chat (mayDrive); a send repeated after a lost
// answer (`clientId`) is taken once.
route('POST', '/api/sessions/([\\w-]+)/person-messages/reply', async (req, [id]) => {
  const s = sessions.get(id);
  if (!agents.orchestrators.ownerOf(s.info)) throw new HttpError(400, "replies to people are for a person's own orchestrator chat");
  mayDrive(req, s.info);
  const { id: markId, text, clientId } = await readJson<{ id?: unknown; text?: unknown; clientId?: unknown }>(req);
  if (typeof markId !== 'string' || !markId) throw new HttpError(400, 'id: the message you answer');
  const sendKey = typeof clientId === 'string' && clientId && clientId.length <= 80 ? `${id}:reply:${clientId}` : undefined;
  if (sendKey && takenSends.has(sendKey)) return { duplicate: true };
  let sent: { to: Requester };
  try {
    sent = agents.orchestrators.replyToPerson(id, markId, String(text ?? ''));
  } catch (e) {
    const m = (e as Error).message;
    throw new HttpError(m.startsWith('that message is not unread') ? 409 : 400, m);
  }
  // A person wrote to their orchestrator: its own wake_me check-in is moot.
  agents.waker.cancel(id);
  if (sendKey) takenSends.set(sendKey, Date.now());
  return { to: sent.to.displayName };
});
// Pages from before w1546 still say they were seen on opening the chat: that reads nothing now.
route('POST', '/api/sessions/([\\w-]+)/seen', async (req, [id]) => {
  mayDrive(req, sessions.get(id).info);
  return {};
});

// ---- orchestrator timers (server/timers.ts, docs/orchestrators.md "Timers"): its person sees and pauses or cancels
// their own orchestrator's; the dispatcher's only an owner (mayDrive). Nobody else sees them.
route('GET', '/api/timers/([\\w-]+)', async (req, [id]) => {
  const s = sessions.get(id);
  if (s.info.kind !== 'orchestrator') throw new HttpError(400, 'timers belong to orchestrators');
  mayDrive(req, s.info);
  return { timers: agents.timers.list(id), deliveredToday: agents.timers.deliveredToday(id), limits: TIMER_LIMITS };
});
route('POST', '/api/timers/([\\w-]+)/([\\w-]+)', async (req, [id, timerId]) => {
  const s = sessions.get(id);
  if (s.info.kind !== 'orchestrator') throw new HttpError(400, 'timers belong to orchestrators');
  mayDrive(req, s.info);
  const { action } = await readJson<{ action?: string }>(req);
  try {
    if (action === 'pause') agents.timers.update(id, timerId, { enabled: false });
    else if (action === 'resume') agents.timers.update(id, timerId, { enabled: true });
    else if (action === 'cancel') agents.timers.cancel(id, timerId);
    else throw new HttpError(400, 'action: pause, resume or cancel');
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, (e as Error).message);
  }
  return { timers: agents.timers.list(id), deliveredToday: agents.timers.deliveredToday(id), limits: TIMER_LIMITS };
});

/** Validate images sent with a message. */
function checkImages(images: unknown): ImageInput[] {
  if (images === undefined) return [];
  if (!Array.isArray(images) || images.length > 8) throw new HttpError(400, 'images: at most 8 per message');
  return images.map((i) => {
    const mediaType = String((i as ImageInput)?.mediaType ?? '');
    const data = String((i as ImageInput)?.data ?? '');
    if (!IMAGE_TYPES.includes(mediaType)) throw new HttpError(400, `images: ${mediaType || 'unknown type'} is not PNG, JPEG, GIF or WebP`);
    if (!data || data.length > 14_000_000 || !/^[A-Za-z0-9+/=\s]+$/.test(data.slice(0, 200))) throw new HttpError(400, 'images: each must be base64 and under ~10 MB');
    return { mediaType, data: data.replace(/\s/g, '') };
  });
}

// ---- images: kept uploads, files agents mention, the Screenshots galleries

/** A route may return a file instead of JSON. */
/** A file streamed to the client, honouring an HTTP Range request (videos: seeking, and iPad Safari). */
class StreamReply {
  readonly type: string;
  readonly path: string;
  readonly size: number;
  /** A download (an attachment): saved under this Content-Disposition, never shown. */
  readonly disposition?: string;
  constructor(type: string, file: string, size: number, disposition?: string) {
    this.type = type;
    this.path = file;
    this.size = size;
    this.disposition = disposition;
  }
}

// Served files are never pages: an SVG opened on its own runs nothing and loads nothing, in an origin of its own
// (FILE_CSP, server/cellProxy.ts, which forces it on a cell's answers too).

class FileReply {
  readonly type: string;
  readonly data: Buffer;
  constructor(type: string, data: Buffer) {
    this.type = type;
    this.data = data;
  }
}

// ---- attachments (docs/attachments.md): files people attach to messages, uploaded in chunks that resume

route('POST', '/api/attachments', async (req) => {
  const b = await readJson<{ name?: unknown; size?: unknown }>(req);
  return attachments.begin({ name: b.name, size: b.size, uploadedBy: auth.user(req) });
});
route('GET', '/api/attachments/uploads/([a-f0-9]{32})', async (_r, [uploadId]) => attachments.status(uploadId));
// A chunk is raw bytes (application/octet-stream with the x-ff-upload header, which the CSRF check lets through).
route('PUT', '/api/attachments/uploads/([a-f0-9]{32})', async (req, [uploadId], url) => {
  const length = req.headers['content-length'];
  const r = await attachments.append(uploadId, Number(url.searchParams.get('offset')), req, undefined, length === undefined ? undefined : Number(length));
  return { received: r.received, size: r.size, ...(r.attachment ? { attachment: publicRef(r.attachment) } : {}) };
});
route('DELETE', '/api/attachments/uploads/([a-f0-9]{32})', async (_r, [uploadId]) => {
  attachments.cancel(uploadId);
  return {};
});
route('GET', '/api/attachments/(att_[a-z0-9]{12})', async (_r, [id]) => {
  const [a] = attachments.resolve([id]);
  return { ...publicRef(a), createdAt: a.createdAt, lastUsedAt: a.lastUsedAt, ...(a.uploadedBy ? { uploadedBy: a.uploadedBy } : {}) };
});
// Always a download, as bytes: never shown in the page (an HTML or SVG file must not run here).
route('GET', '/api/attachments/(att_[a-z0-9]{12})/download', async (_r, [id]) => {
  const [a] = attachments.resolve([id]);
  return new StreamReply('application/octet-stream', attachments.pathOf(a), a.size, downloadDisposition(a.name));
});

route('GET', '/api/uploads/([\\w-]+)/([\\w-]+)', async (_r, [sessionId, imageId]) => {
  const f = store.imagePath(sessionId, imageId);
  if (!f) {
    // Removed by the media retention (w2268): its words where the picture was, never a broken image.
    const gone = store.removedImage(sessionId, imageId);
    if (gone) return new FileReply('image/svg+xml', placeholderSvg(gone.name, gone));
    throw new HttpError(404, 'no such image');
  }
  await fileWrites.landed(f);
  return new FileReply(MEDIA_TYPE[f.split('.').pop()!] ?? 'application/octet-stream', await fs.promises.readFile(f));
});

/**
 * Where a session, sandbox or machine may show images from. `machine` means: ask that machine's daemon
 * (`session`: for that session, whose own temp folder it adds).
 */
type ImageRoots = { machine?: string; session?: string; roots: string[] };
function imageRoots(url: URL, file?: string): ImageRoots {
  // Review media (docs/review.md) is on this computer whoever published it, a worker on a machine included.
  if (file && review.contains(file)) return { roots: [review.root] };
  const sessionId = url.searchParams.get('session');
  const machineId = url.searchParams.get('machine');
  if (machineId) return { machine: machines.require(machineId).id, roots: [] };
  if (!sessionId) throw new HttpError(400, 'give session or machine');
  return sessionImageRoots(sessionId, file);
}

/**
 * A session's folders: its sandbox or standing agent folder and its own temp folder. The orchestrator oversees
 * everything: the base clone, every sandbox and standing agent folder, and (for a path under a machine's clone or
 * home) that machine's own folders, which its daemon checks.
 */
function sessionImageRoots(sessionId: string, file?: string): ImageRoots {
  const s = sessions.get(sessionId).info;
  if (s.machineId) return { machine: s.machineId, session: s.id, roots: [] };
  const temp = sessionTempDir(os.tmpdir(), s.id);
  if (s.standingId) return { roots: [agents.standing.require(s.standingId).folder, temp] };
  if (s.kind === 'orchestrator') {
    // A worker's still in its own temp folder on a machine (w2576): read as that worker, whose folder its daemon allows.
    const owner = file ? sessions.sessions.get(tempFolderSession(file) ?? '')?.info : undefined;
    if (owner?.machineId) return { machine: owner.machineId, session: owner.id, roots: [] };
    const onMachine = file ? machineForPath(file, machines.list()) : undefined;
    if (onMachine) return { machine: onMachine.id, roots: [] };
    return { roots: [cfg.repo.basePath, cfg.sandboxRoot, cfg.standingRoot] };
  }
  throw new HttpError(404, 'no folder for this session');
}

/** How long a request for a video's preview waits for it to be made before it gets the original (an encode takes 5-11 s). */
const PREVIEW_WAIT_MS = 30_000;

const readImageIn = (where: ImageRoots, file: string) => (where.machine ? machines.readImage(where.machine, file, where.session) : Promise.resolve(readImage(file, where.roots)));

route('GET', '/api/image', async (_r, _p, url) => {
  // w11564: an old review link names the main portal's folder; the file is in this portal's own.
  const file = review.here(need(url.searchParams.get('path'), 'path'));
  let where: ImageRoots;
  try {
    where = imageRoots(url, file);
  } catch (e) {
    console.log(`[image] refused ${file} (session ${url.searchParams.get('session') ?? 'none'}): ${(e as Error).message}`);
    throw e;
  }
  try {
    if (VIDEO_FILE.test(file)) {
      if (where.machine) throw new Error('videos on a machine cannot be shown yet');
      const v = openVideo(file, where.roots);
      // ?preview=1: a review video's web preview (server/videoPreview.ts), waited for a while when it is still being
      // made; the original when it cannot be (no ffmpeg, a failed encode, not a review file).
      if (url.searchParams.get('preview') === '1' && review.contains(v.path)) {
        const waited = new AbortController();
        const p = await Promise.race([previews.ensure(v.path), sleep(PREVIEW_WAIT_MS, undefined, { signal: waited.signal }).catch(() => undefined)]).finally(() => waited.abort());
        const st = p ? fs.statSync(p, { throwIfNoEntry: false }) : undefined;
        if (p && st) return new StreamReply('video/mp4', p, st.size);
      }
      return new StreamReply(v.mediaType, v.path, v.size);
    }
    const img = await readImageIn(where, file);
    return new FileReply(img.mediaType, img.data);
  } catch (e) {
    // A review file the media retention removed (w2268): a still gets its placeholder, a clip 410 with the words to show.
    const gone = review.contains(file) ? removedMedia(path.resolve(file)) : undefined;
    if (gone && VIDEO_FILE.test(file)) throw new HttpError(410, removedText(file, gone));
    if (gone) return new FileReply('image/svg+xml', placeholderSvg(file, gone));
    // w2576: what the page cannot show, in the journal (portal_logs grep "[image]").
    console.log(`[image] 404 ${file}${where.machine ? ` via ${where.machine}` : ''}: ${(e as Error).message}`);
    throw new HttpError(404, (e as Error).message);
  }
});

/**
 * A still a page could not show (w2576, shared/mediaTrouble.ts): one journal line each, so a person's view of a card can be
 * read with portal_logs (grep "[media]") without their login. At most one line per person and still in 10 minutes, and 40.
 */
const mediaTroubleSeen = new Map<string, number>();
route('POST', '/api/client/media-trouble', async (req) => {
  const t = cleanMediaTrouble(await readJson<unknown>(req, 16 * 1024));
  if (!t) throw new HttpError(400, 'not a media report');
  const who = auth.user(req) ?? '?';
  const now = Date.now();
  for (const [k, at] of mediaTroubleSeen) if (now - at > 10 * 60_000) mediaTroubleSeen.delete(k);
  const key = `${who} ${t.kind} ${t.src}`;
  if (mediaTroubleSeen.has(key) || mediaTroubleSeen.size >= 40) return {};
  mediaTroubleSeen.set(key, now);
  console.log(mediaTroubleLine(who, t, String(req.headers['user-agent'] ?? '')));
  return {};
});

// Reports (w2541, docs/reports.md): search them, read one (any revision), and the media it keeps.
const reportCall = <T>(f: () => T): T => {
  try {
    return f();
  } catch (e) {
    if (e instanceof ReportError) throw new HttpError(e.status, e.message);
    throw e;
  }
};
route('GET', '/api/reports/search', async (_r, _p, url) => {
  const q = (k: string) => url.searchParams.get(k)?.trim() || undefined;
  const kind = q('kind');
  if (kind && !isReportKind(kind)) throw new HttpError(400, `kind: unknown report kind ${kind}`);
  // w5223: the reports for people unless all=1 (the Reports tab's "worker notes" toggle).
  const all = url.searchParams.get('all') === '1';
  return reportCall(() => reports.search({ query: q('q'), kind, request: q('request'), person: q('person'), since: q('since'), until: q('until'), ...(all ? {} : { audience: 'people' as const }) }));
});
route('GET', '/api/reports/(r[0-9]+)', async (_r, [id], url) => {
  const rev = url.searchParams.get('rev');
  return reportCall(() => reports.get(id, rev ? Number(rev) : undefined));
});
route('GET', '/api/reports/(r[0-9]+)/media/([^/]+)', async (_r, [id, name]) => {
  const file = reports.mediaFile(id, decodeURIComponent(name));
  const lost = file ? undefined : reports.removedMedia(id, decodeURIComponent(name));
  if (lost && (VIDEO_FILE.test(name) || !MEDIA_FILE.test(name))) throw new HttpError(410, removedText(name, lost));
  if (lost) return new FileReply('image/svg+xml', placeholderSvg(decodeURIComponent(name), lost));
  if (!file) throw new HttpError(404, `${id} keeps no file ${name}`);
  try {
    if (VIDEO_FILE.test(file)) {
      const v = openVideo(file, [reports.root]);
      return new StreamReply(v.mediaType, v.path, v.size);
    }
    const img = readImage(file, [reports.root]);
    return new FileReply(img.mediaType, img.data);
  } catch (e) {
    throw new HttpError(404, (e as Error).message);
  }
});

route('GET', '/api/screenshots', async (_r, _p, url) => {
  const where = imageRoots(url);
  if (where.machine) return machines.listImages(where.machine, cfg.screenshotDirs);
  return listImages(where.roots[0], cfg.screenshotDirs, 120, { videos: true });
});

route('POST', '/api/sessions/([\\w-]+)/title', async (req, [id]) => {
  const { title } = await readJson<{ title?: string }>(req);
  const s = sessions.get(id);
  if (s.info.kind === 'standing') throw new HttpError(400, "a standing agent's conversation carries the agent's name; rename the agent instead");
  if (s.info.kind === 'orchestrator') throw new HttpError(400, "an orchestrator's name is its person's (or Dispatcher)");
  if (s.info.kind === 'ops') throw new HttpError(400, 'the orchestration worker keeps its name');
  mayAct(req, s.info);
  return { title: sessions.setTitle(id, need(title, 'title')) };
});

route('POST', '/api/sessions/([\\w-]+)/interrupt', async (req, [id]) => {
  const s = sessions.get(id);
  mayDrive(req, s.info);
  await s.interrupt();
  return {};
});

route('POST', '/api/sessions/([\\w-]+)/permission', async (req, [id]) => {
  const b = await readJson<PermissionDecisionRequest>(req);
  const s = sessions.get(id);
  const requestId = need(b.requestId, 'requestId');
  // A worker's permission request (w891): its own people answer it, and so does any owner, whoever's worker it is (w677).
  if (s.info.kind === 'worker') {
    try {
      agents.orchestrators.answerWorkerPermission(requesterOf(req), s, requestId, !!b.allow, b.message);
    } catch (e) {
      if (e instanceof PermissionAnswerRefused) throw new HttpError(e.status, e.message);
      throw e;
    }
    return {};
  }
  mayDrive(req, s.info);
  if (!s.decide(requestId, !!b.allow, b.message)) throw new HttpError(404, 'no such pending request');
  return {};
});

route('POST', '/api/sessions/([\\w-]+)/mode', async (req, [id]) => {
  const { mode } = await readJson<{ mode: string }>(req);
  if (!['default', 'acceptEdits', 'bypassPermissions', 'plan', 'auto'].includes(mode)) throw new HttpError(400, 'bad mode');
  const s = sessions.get(id);
  if (s.info.kind === 'ops') throw new HttpError(400, "the orchestration worker's permission mode is fixed (its guard and the VM's fences hold it)");
  mayDrive(req, s.info);
  await s.setMode(mode as never);
  return {};
});

// w10945 (docs/privacy.md "What a member does on the portal"): any login with a grant to this project (owner or member)
// may run these project-scoped actions; a login without a grant here is refused 403.
const requireProjectMember = (req: http.IncomingMessage) => {
  if (!auth.userInfo(auth.user(req))) throw new HttpError(403, 'no access to this project');
};

route('POST', '/api/sessions', async (req) => {
  requireProjectMember(req);
  const b = await readJson<StartSessionRequest>(req);
  if (b.permissionMode !== undefined && !['default', 'acceptEdits', 'bypassPermissions', 'plan', 'auto'].includes(b.permissionMode)) {
    throw new HttpError(400, 'bad permissionMode');
  }
  const heavy = agents.heavyStartRefusal(b.sandboxId || undefined, b.machineId || undefined);
  if (heavy) throw new HttpError(409, heavy);
  // A sandbox a waiting worker released on its own branch is switched to a fresh one first (w640).
  await agents.prepareForNewWork(b.sandboxId || undefined, b.machineId || undefined);
  const s = agents.startWorker({
    sandbox: b.sandboxId || undefined,
    machine: b.machineId || undefined,
    prompt: need(b.prompt, 'prompt'),
    title: b.title,
    model: b.model,
    permissionMode: b.permissionMode,
    effort: b.effort,
    from: 'human',
    requestedBy: requesterOf(req),
  });
  // Started from the dashboard: in the ledger too, so it shows all work in flight (docs/intake.md, "One place").
  if (s.info.status !== 'error') {
    const by = requesterOf(req);
    const where = s.info.machineSandbox ? `in ${s.info.machineId}/${s.info.machineSandbox}` : s.info.machineId ? `on ${s.info.machineId}` : `in ${s.info.sandboxId}`;
    agents.orchestrators.recordStart(s.info, b.prompt, by, `started by ${by.displayName} from the dashboard: worker ${s.info.id} ${where}`, true, true);
  }
  return s.info;
});

route('DELETE', '/api/sessions/([\\w-]+)', async (req, [id]) => {
  const s = sessions.get(id);
  if (s.info.kind === 'orchestrator') throw new HttpError(400, 'reset the orchestrator instead');
  if (s.info.kind === 'standing') throw new HttpError(400, "this is a standing agent's conversation; delete the agent instead");
  if (s.info.kind === 'ops') throw new HttpError(400, 'the orchestration worker is fixed: stop it instead (its conversation stays)');
  mayAct(req, s.info);
  sessions.remove(id, `${requesterOf(req).displayName}, from the dashboard`);
  return {};
});

/** A fresh conversation: your own orchestrator's (the default), or the dispatcher's (an owner only). */
route('POST', '/api/orchestrator/reset', async (req) => {
  // w8945: 'portal', the person's portal orchestrator (who holds the portal grant).
  const { which } = await readJson<{ which?: 'mine' | 'dispatcher' | 'portal' }>(req);
  const me = requesterOf(req);
  let id: string;
  let was: string | undefined;
  if (which === 'dispatcher') {
    if (identity.get(me.userId)?.role !== 'owner') throw new HttpError(403, 'only the owner resets the dispatcher');
    was = agents.dispatcherId;
    id = agents.newDispatcher().info.id;
  } else {
    const portal = which === 'portal';
    if (portal && !agents.orchestrators.holdsPortal(me.userId)) throw new HttpError(403, 'only a portal owner has a portal orchestrator');
    was = agents.orchestrators.personalOf(me.userId, portal)?.info.id;
    id = agents.orchestrators.resetPersonal(me, portal).info.id;
  }
  // A fresh conversation keeps its standing timers (server/timers.ts): they are the person's jobs, not the transcript's.
  if (was) agents.timers.rehome(was, id);
  // Each page has its own home chat, so each gets its own state.
  for (const [c, user] of openPages()) c.send(JSON.stringify({ type: 'state', state: appState(user) } satisfies ServerEvent));
  return { id };
});

// The New sandbox form: made on the computer it names, else this host's own daemon (docs/beast-machine.md); the portal holds none itself (w510).
route('POST', '/api/sandboxes', async (req) => {
  requireProjectMember(req);
  const b = await readJson<CreateSandboxRequest>(req);
  need(b.name, 'name');
  // w8985: a computer's page names its computer; the sidebar's form makes it on this host's own daemon.
  const on = b.machine?.trim() || agents.defaultSandboxMachine();
  if (!on) throw new HttpError(400, "this portal holds no sandboxes of its own and this host has no machine daemon with a sandbox root: ask the orchestrator for one on a machine (create_sandbox with machine)");
  const note = await machines.createSandbox(on, b);
  return { machine: on, id: slugify(b.name), note };
});

// ---- standing agents (docs/standing-agents.md)

/**
 * w8931: a standing agent's delegations are filed as its owner's requests (w527), so naming another person as its owner
 * is an owner's act: a member naming an owner would file work (portal-wide work included) as that owner.
 */
function standingOwnerCheck(req: http.IncomingMessage, owner: unknown) {
  if (owner === undefined) return;
  const me = requesterOf(req);
  const named = owner && typeof owner === 'object' ? (owner as { userId?: unknown }).userId : undefined;
  if (typeof named === 'string' && named.toLowerCase() === me.userId.toLowerCase()) return;
  if (auth.userInfo(auth.user(req))?.role !== 'owner') throw new HttpError(403, "only an owner makes another person a standing agent's owner");
}

route('POST', '/api/standing', async (req) => {
  const body = await readJson<StandingAgentInput>(req);
  // Its delegations are filed as its owner's requests (w527): the person who made it, unless an owner names another.
  standingOwnerCheck(req, body.owner);
  return agents.standing.create({ ...body, owner: body.owner ?? requesterOf(req) });
});

route('POST', '/api/standing/([\\w-]+)', async (req, [id]) => {
  const patch = await readJson<Partial<StandingAgentInput>>(req);
  standingOwnerCheck(req, patch.owner);
  // w8931: its task and rules decide what is filed as its owner's: only that owner, or an owner, changes them. One with no
  // owner files for the system payer, so it is an owner's to change.
  const a = agents.standing.require(id);
  if (a.owner?.userId.toLowerCase() !== requesterOf(req).userId.toLowerCase() && auth.userInfo(auth.user(req))?.role !== 'owner')
    throw new HttpError(403, `only ${a.owner?.displayName ?? 'an owner'} or an owner changes this standing agent`);
  return agents.standing.update(id, patch);
});

// w8916: removing, stopping, pausing and resuming a standing agent are its owner's or an owner's, as changing it is (w8931).
const standingOwnerOnly = (req: http.IncomingMessage, id: string) => {
  const why = standingControlRefusal(agents.standing.list().find((x) => x.id === id), requesterOf(req).userId, auth.userInfo(auth.user(req))?.role);
  if (why) throw new HttpError(403, why);
};
route('DELETE', '/api/standing/([\\w-]+)', async (req, [id]) => {
  standingOwnerOnly(req, id);
  agents.standing.remove(id);
  return {};
});

route('POST', '/api/standing/([\\w-]+)/(run|stop|pause|resume)', async (req, [id, action]) => {
  if (action !== 'run') standingOwnerOnly(req, id);
  const st = agents.standing;
  if (action === 'run') return { note: st.runNow(id, 'manual', undefined, requesterOf(req)) };
  if (action === 'stop') return { note: st.stop(id) };
  return action === 'pause' ? st.pause(id) : st.resume(id);
});

route('POST', '/api/delegations/([\\w-]+)/(approve|reject|bump)', async (req, [id, action]) => {
  requireProjectMember(req);
  // w527: approving files it in the ledger for the agent's owner (no free slot needed); bump also asks to start it now.
  if (action === 'approve') return agents.standing.approveDelegation(id, { approvedBy: requesterOf(req) });
  if (action === 'bump') return agents.standing.bumpDelegation(id, requesterOf(req));
  const { note } = await readJson<{ note?: string }>(req);
  return agents.standing.rejectDelegation(id, note);
});

// ---- notifications (server/notify.ts)

route('GET', '/api/push', async (req) => ({ publicKey: notifier.publicKey, subscriptions: notifier.list(auth.user(req)!) }));

/** An endpoint that is not the caller's own, or does not exist, answers 404 and changes nothing (w5534). */
const notFoundSubscription = (e: unknown) => (e instanceof Error && e.message === 'no such subscription' ? new HttpError(404, e.message) : e);

route('POST', '/api/push/subscribe', async (req) => {
  const b = await readJson<{ subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } }; prefs?: Partial<NotifyPrefs> }>(req);
  try {
    return { prefs: notifier.subscribe(auth.user(req)!, b.subscription ?? {}, b.prefs, deviceName(String(req.headers['user-agent'] ?? ''))) };
  } catch (e) {
    throw notFoundSubscription(e);
  }
});

route('POST', '/api/push/prefs', async (req) => {
  const b = await readJson<{ endpoint?: string; prefs?: Partial<NotifyPrefs> }>(req);
  try {
    return { prefs: notifier.setPrefs(auth.user(req)!, need(b.endpoint, 'endpoint'), b.prefs ?? {}) };
  } catch (e) {
    throw notFoundSubscription(e);
  }
});

route('POST', '/api/push/unsubscribe', async (req) => {
  const b = await readJson<{ endpoint?: string }>(req);
  try {
    notifier.unsubscribe(auth.user(req)!, need(b.endpoint, 'endpoint'));
  } catch (e) {
    throw notFoundSubscription(e);
  }
  return {};
});

route('POST', '/api/push/test', async (req) => {
  const b = await readJson<{ endpoint?: string }>(req);
  return { delivered: await notifier.test(auth.user(req)!, b.endpoint) };
});

/** "iPhone", "Android", "Mac", "Windows" + browser: enough to tell devices apart in the list. */
function deviceName(ua: string) {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Linux';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return `${br} on ${os}`;
}

// ---- settings (heartbeat) and wake-ups (server/wake.ts)

/**
 * heartbeatMinutes: the signed-in person's own heartbeat (docs/orchestrators.md). pool (w1717): whose Claude pool the
 * signed-in person's work runs on, a user id or "self"/null (docs/vault.md section 4, "Picking another person's pool").
 */
/** w9100: the model catalog and the signed-in person's lists with what each picks now (the dispatcher's too, for an owner). */
route('GET', '/api/models', async (req) => {
  const me = requesterOf(req);
  const owner = identity.get(me.userId)?.role === 'owner';
  return { catalog: MODEL_CATALOG, lists: agents.modelListViews(me.userId, owner) };
});

/** w11685: on the main portal, each project where the signed-in person's Account pool setting is another than here, asked now. */
route('GET', '/api/pool-projects', async (req) => ({ projects: (await cellProxy?.poolsKept(requesterOf(req).userId)) ?? [] }));

/**
 * w11685: the signed-in person's one click that makes a project follow the main portal's setting. `project`: which, on the main
 * portal's page; absent on the project's own page. `here` and `main` are what the page showed: changed since, nothing is set.
 */
route('POST', '/api/pool-follow', async (req) => {
  const b = await readJson<{ project?: unknown; here?: unknown; main?: unknown }>(req);
  if (typeof b.here !== 'string' || typeof b.main !== 'string' || (b.project !== undefined && typeof b.project !== 'string')) throw new HttpError(400, 'here and main: the two settings the page showed; project: its id, on the main portal');
  const me = requesterOf(req);
  const ask = { person: me.userId, here: b.here, main: b.main };
  try {
    if (b.project !== undefined) {
      if (!cellProxy) throw new Error('only the main portal can name a project');
      await cellProxy.followPool(b.project, { ...ask, name: me.displayName.slice(0, 100) });
    } else agents.followMainPool(ask, onPage(me));
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  return store.settings;
});

route('POST', '/api/settings', async (req) => {
  const b = await readJson<{ heartbeatMinutes?: number | null; pool?: unknown; model?: unknown; geminiModel?: unknown; modelList?: { kind?: unknown; tiers?: unknown } }>(req);
  const m = b.heartbeatMinutes;
  if (m !== undefined && m !== null && (!Number.isInteger(m) || m < 5 || m > 240)) throw new HttpError(400, 'heartbeatMinutes: 5 to 240, or null for off');
  const p = b.pool;
  if (p !== undefined && p !== null && typeof p !== 'string') throw new HttpError(400, 'pool: "pool", "own-first", "vault:<account>" or a user id');
  // w8628: the signed-in person's default models (Settings, "Claude pool"); "auto" or null clears theirs.
  for (const [k, v, choices] of [['model', b.model, CLAUDE_MODEL_CHOICES], ['geminiModel', b.geminiModel, GEMINI_MODEL_CHOICES]] as const) {
    if (v !== undefined && v !== null && (typeof v !== 'string' || !(choices as readonly string[]).includes(v.toLowerCase()))) throw new HttpError(400, `${k}: one of ${choices.join(', ')}`);
  }
  // w9100: one model list (Settings, "Models"): {kind: chat|worker|small|dispatcher, tiers: {primary, fallback} or null for Auto}.
  const ml = b.modelList;
  if (ml !== undefined) {
    if (!ml || typeof ml !== 'object' || !['chat', 'worker', 'small', 'dispatcher'].includes(ml.kind as string)) throw new HttpError(400, 'modelList: {kind: "chat", "worker", "small" or "dispatcher", tiers: {primary, fallback} or null}');
    if (ml.kind === 'dispatcher' && identity.get(requesterOf(req).userId)?.role !== 'owner') throw new HttpError(403, "only an owner sets the dispatcher's model list");
    const bad = modelListProblem(ml.tiers);
    if (bad) throw new HttpError(400, `modelList: ${bad}`);
  }
  // w11462: their own page, or their orchestrator's portal_action running this route for them.
  const src = auth.isActing(req) ? byTool(requesterOf(req), 'portal_action') : onPage(requesterOf(req));
  if (m !== undefined) agents.setHeartbeat(requesterOf(req).userId, m, src);
  try {
    if (ml !== undefined) agents.setModelList(requesterOf(req).userId, ml.kind as AnyModelList, ml.tiers ?? null, src);
    if (b.model !== undefined) agents.setModelPref(requesterOf(req).userId, 'claude', b.model as string | null, src);
    if (b.geminiModel !== undefined) agents.setModelPref(requesterOf(req).userId, 'gemini', b.geminiModel as string | null, src);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  if (p !== undefined) {
    const me = requesterOf(req);
    try {
      await agents.changePool(me.userId, p, src);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }
  return store.settings;
});

/**
 * The signed-in person closed a banner about these events (w751): remembered for them alone, until the events are gone;
 * a new event shows the banner again. Body: { keys: string[] } (shared/dismissals.ts unitEventKey).
 */
route('POST', '/api/dismiss', async (req) => {
  const b = await readJson<{ keys?: unknown }>(req);
  if (!Array.isArray(b.keys) || b.keys.length > 100 || b.keys.some((k) => typeof k !== 'string' || !k || k.length > 400)) throw new HttpError(400, 'keys: a list of up to 100 event keys (strings)');
  store.putSettings({ dismissedEvents: withDismissed(store.settings.dismissedEvents, requesterOf(req).userId, b.keys as string[]) });
  return store.settings;
});

setInterval(() => agents.beatHearts(), 60_000);

// ---- switch_branch (server/switchBranch.ts)

route('POST', '/api/machines/([\\w-]+)/switch-branch', async (req, [id]) => {
  requireProjectMember(req);
  const b = await readJson<{ branch?: string; createFrom?: string }>(req);
  return { note: await agents.switchBranch({ machine: id, branch: need(b.branch, 'branch').trim(), createFrom: b.createFrom?.trim() || undefined }) };
});

// ---- a machine sandbox's page (docs/machines.md, "Machine sandboxes"): its editor, its log, its branch

route('POST', '/api/machines/([\\w-]+)/sandboxes/([\\w-]+)/unity', async (req, [id, sb]) => {
  requireProjectMember(req);
  const { action } = await readJson<{ action?: string }>(req);
  if (action !== 'start' && action !== 'stop') throw new HttpError(400, 'action must be start or stop');
  return { note: await machines.unity(id, action, false, sb) };
});

// w6993: a sandbox's every agent, the oldest first, for its own page's tabs (the page's state names only those at work).
route('GET', '/api/machines/([\\w-]+)/sandboxes/([\\w-]+)/sessions', async (_r, [id, sb]) => {
  const x = store.machines.get(id)?.sandboxes?.find((s) => s.id === sb);
  if (!x) throw new HttpError(404, `no sandbox ${id}/${sb}`);
  return { sessionIds: x.sessionIds };
});

route('GET', '/api/machines/([\\w-]+)/sandboxes/([\\w-]+)/unity-log',async (_r, [id, sb], url) => ({
  lines: (await machines.sandboxLog(id, sb, Math.min(5000, Number(url.searchParams.get('lines')) || 200))).split('\n'),
}));

// w11573: free a light folder that a project disconnected from this computer left. Its daemon refuses while anything runs in it
// or it holds work saved nowhere else: nothing here overrides that (connecting the project again is the way to that work).
route('DELETE', '/api/machines/([\\w-]+)/left-folders/([\\w-]+)', async (req, [id, sb]) => {
  const by = adminOf(req);
  const x = store.machines.get(id)?.sandboxes?.find((s) => s.id === sb);
  if (!x) throw new HttpError(404, `no folder ${id}/${sb}`);
  if (x.kind !== 'light' || !x.leftBy) throw new HttpError(400, `${id}/${sb} was not left by a disconnected project`);
  try {
    const note = await machines.deleteLightFolder(id, sb);
    console.log(`w11573: ${by} freed ${id}/${sb}, left by the project "${x.leftBy}": ${note}`);
    return { note };
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
});

route('POST', '/api/machines/([\\w-]+)/sandboxes/([\\w-]+)/switch-branch', async (req, [id, sb]) => {
  requireProjectMember(req);
  const b = await readJson<{ branch?: string; createFrom?: string }>(req);
  return { note: await agents.switchBranch({ machine: id, sandbox: sb, branch: need(b.branch, 'branch').trim(), createFrom: b.createFrom?.trim() || undefined }) };
});

// ---- machines (docs/machines.md)

// w8916: a computer is added over ssh, redeployed and removed, and its daemon started, stopped or its read fence changed,
// by an owner only, as adding one with a join code is (requireJoinOwner below); docs/privacy.md "What a member does".
const requireMachineOwner = (req: http.IncomingMessage) => {
  if (auth.userInfo(auth.user(req))?.role !== 'owner') throw new HttpError(403, 'only an owner adds, redeploys or removes a computer, or controls its daemon');
};
route('POST', '/api/machines', async (req) => {
  requireMachineOwner(req);
  const b = await readJson<{ id?: string; host?: string; portalUrl?: string; repoPath?: string; appDir?: string; unityEditorRoot?: string; unityPath?: string; tempDir?: string } & Pick<Machine, 'sandboxRoot' | 'maxSandboxes' | 'maxAgentsPerSandbox' | 'maxUnity' | 'diskWarnGB' | 'diskCriticalGB'>>(req);
  return machines.deployMachine({
    id: need(b.id, 'id'),
    host: b.host,
    portalUrl: b.portalUrl,
    repoPath: b.repoPath || undefined,
    appDir: b.appDir,
    unityEditorRoot: b.unityEditorRoot,
    unityPath: b.unityPath,
    tempDir: b.tempDir,
    sandboxRoot: b.sandboxRoot,
    maxSandboxes: b.maxSandboxes,
    maxAgentsPerSandbox: b.maxAgentsPerSandbox,
    maxUnity: b.maxUnity,
    diskWarnGB: b.diskWarnGB,
    diskCriticalGB: b.diskCriticalGB,
  });
});

// w10946: an owner confirms or rejects a computer's changed ssh host key. Only their own signed-in page: portal_action (an
// orchestrator acting for its person) is refused here as well as in server/portalAct.ts, and no API key reaches /api/.
route('POST', '/api/machines/([\\w-]+)/ssh-key/(confirm|reject)', async (req, [id, verdict]) => {
  const refusal = auth.ownClickRefusal(req);
  if (refusal) throw new HttpError(403, refusal);
  machines.require(id);
  const b = await readJson<{ change?: string }>(req);
  const by = requesterOf(req).displayName;
  try {
    return machineView(await machines.decideSsh(id, need(b.change, 'change'), verdict === 'confirm', by));
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
});

// The dashboard's Add a machine with a join code (w1592, server/machineJoinHttp.ts): owners only. The answer carries the code
// once, and the Windows installer with it written in, for the person to take to the PC; the credential never comes here.
const requireJoinOwner = (req: http.IncomingMessage) => {
  if (auth.userInfo(auth.user(req))?.role !== 'owner') throw new HttpError(403, 'only an owner adds a machine');
};
// The tailnet device this browser is on, to name the PC when the owner adds it from its own browser (undefined off the tailnet).
route('GET', '/api/machines/join/device', async (req) => {
  requireJoinOwner(req);
  const addr = tailnetDeviceAddress(req);
  const device = addr ? await joinWhois(addr) : undefined;
  const name = device?.name;
  const machine = name ? machines.list().find((m) => m.host.toLowerCase() === name || m.id === name)?.id : undefined;
  return { name, machine };
});
route('POST', '/api/machines/join', async (req) => {
  requireJoinOwner(req);
  const b = await readJson<{ id?: string; tailnetName?: string; maxSandboxes?: number; maxAgentsPerSandbox?: number; maxUnity?: number; playOnly?: boolean }>(req);
  const portalUrl = (cellIdentity ? (cfg.publicUrl ?? '').replace(/\/+$/, '') : '') || originOf(req) || (cfg.publicUrl ?? '').replace(/\/+$/, '');
  let made: ReturnType<typeof machines.createJoin>;
  try {
    made = machines.createJoin({
      id: need(b.id, 'id'),
      tailnetName: b.tailnetName,
      portalUrl: portalUrl || undefined,
      limits: { maxSandboxes: b.maxSandboxes, maxAgentsPerSandbox: b.maxAgentsPerSandbox, maxUnity: b.maxUnity },
      by: requesterOf(req).displayName,
      byUser: requesterOf(req).userId,
      // w1946: ticked in the form; the record says who made it play-only.
      ...(b.playOnly === true ? { playOnly: `added play-only in the dashboard by ${requesterOf(req).displayName}` } : {}),
    });
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  const { machine, join, limits, tailnetName } = made;
  const template = joinHttpScript('cmd');
  console.log(`machine ${machine.id}: join code ...${join.last4} made in the dashboard by ${requesterOf(req).displayName}, for tailnet device ${tailnetName}`);
  return {
    machine,
    code: join.code,
    last4: join.last4,
    expiresAt: join.expiresAt,
    tailnetName,
    limits,
    portalUrl,
    page: `${portalUrl}/join`,
    windowsCommand: `irm ${portalUrl}/join/windows.ps1 | iex`,
    unixCommand: `bash -c "$(curl -fsSL ${portalUrl}/join/unix.sh)"`,
    installer: template ? { name: WINDOWS_INSTALLER_NAME, text: windowsInstaller(template, portalUrl, join.code) } : undefined,
  };
});
route('POST', '/api/machines/([\\w-]+)/redeploy', async (req, [id]) => {
  requireMachineOwner(req);
  const b = await readJson<{ force?: boolean }>(req);
  const prev = store.machines.get(id.trim().toLowerCase());
  if (prev?.root) {
    throw new HttpError(
      400,
      `${prev.id} is a worker root install (${prev.root}): it cannot be redeployed over ssh via /redeploy. Update it over its daemon's link (ops_worker machine_update or automatic rollout after a portal deploy), or run the worker installer's update on the machine itself.`,
    );
  }
  return machines.redeployMachine(id, !!b.force);
});

route('POST', '/api/machines/([\\w-]+)/daemon', async (req, [id]) => {
  requireMachineOwner(req);
  const b = await readJson<{ action?: string; force?: boolean }>(req);
  if (b.action !== 'start' && b.action !== 'stop' && b.action !== 'restart' && b.action !== 'read-fence-off' && b.action !== 'read-fence-warn' && b.action !== 'read-fence-on') throw new HttpError(400, 'action must be start, stop, restart, read-fence-off, read-fence-warn or read-fence-on');
  return { note: await machines.controlDaemon(id, b.action, !!b.force) };
});

// The machine panel's activity pause switch (w1574): this machine's config machines.activityPause, told to its daemon.
route('POST', '/api/machines/([\\w-]+)/activity-pause', async (req, [id]) => {
  requireProjectMember(req);
  const b = await readJson<{ enabled?: unknown; idleMinutes?: unknown }>(req);
  if (!store.machines.has(id)) throw new HttpError(404, `no machine "${id}"`);
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw new HttpError(400, 'enabled is true or false');
  const idle = b.idleMinutes;
  if (idle !== undefined && (typeof idle !== 'number' || !Number.isInteger(idle) || idle < 1 || idle > 1440)) throw new HttpError(400, 'idleMinutes is a whole number from 1 to 1440');
  const r = requesterOf(req);
  const now = setActivityPause(id, { enabled: b.enabled as boolean | undefined, idleMinutes: idle as number | undefined }, r ? `${r.displayName} (${r.userId}), machine panel` : 'the machine panel');
  machines.pushActivityConfig(id);
  return now;
});

// w3730: the Stop button on a bench ticket in the machine's bench line (server/benchStop.ts): bench_revoke in the person's name.
route('POST', '/api/machines/([\\w-]+)/bench/(t\\d{8})/stop', async (req, [id, ticket]) => {
  requireProjectMember(req);
  const me = requesterOf(req);
  try {
    return { note: agents.benchStops.stop(id, ticket, me.displayName, 'from the dashboard') };
  } catch (e) {
    if (e instanceof BenchStopError) throw new HttpError(e.status, e.message);
    throw e;
  }
});

route('POST', '/api/machines/([\\w-]+)/label', async (req, [id]) => {
  requireProjectMember(req);
  const { purpose } = await readJson<{ purpose?: string }>(req);
  return machines.setPurpose(id, need(purpose, 'purpose'));
});

route('DELETE', '/api/machines/([\\w-]+)', async (req, [id]) => {
  requireMachineOwner(req);
  return { note: await machines.removeMachine(id) };
});

// ---- voice input (server/voice.ts, docs/voice.md)

// A worker machine's GPU Whisper first when one offers it, this portal's own as the fallback (w615).
const voice = new VoiceService(cfg, () => buildVoicePrompt(vocabulary()), {
  machines: (order) => machines.voiceMachines(order),
  transcribe: (machine, req, timeoutMs) => machines.transcribeOn(machine, req, timeoutMs),
  warm: (machine) => machines.warmVoice(machine),
});
// w8913: not in a cell, which would download and install its own Whisper (GBs of CUDA wheels on BEAST) at its first start.
if (!hubOnlySkips('voice auto-install')) voice.autoInstall();

let specCache: { at: number; names: string[] } | undefined;
/** Names Whisper should know, from the current state: sandboxes, machines, agents, recent specs. */
function vocabulary(): VocabularySource {
  if (!specCache || Date.now() - specCache.at > 10 * 60_000) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(cfg.repo.basePath, 'specs'));
    } catch {
      /* no base clone yet */
    }
    specCache = { at: Date.now(), names };
  }
  const recent = [...store.sessions.values()]
    .filter((s) => s.kind !== 'orchestrator' && s.kind !== 'standing')
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
    .slice(0, 12);
  return {
    sandboxes: machines.list().flatMap((m) => m.sandboxes ?? []),
    machines: machines.list().map((m) => m.id),
    agentNames: [...agents.standing.list().map((a) => a.name), ...recent.map((s) => s.title)],
    specs: specCache.names,
    extra: cfg.voice.vocabulary,
  };
}

/** The page's live-pass numbers (w3712), only as plain non-negative numbers: they go into a log line. */
function liveStatsOf(v: unknown): LiveStats | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x < 1e7 ? Math.round(x) : undefined);
  const passes = n(o.passes);
  const medianMs = n(o.medianMs);
  const maxMs = n(o.maxMs);
  if (passes === undefined || medianMs === undefined || maxMs === undefined) return undefined;
  const firstTextMs = n(o.firstTextMs);
  return { passes, medianMs, maxMs, ...(firstTextMs !== undefined ? { firstTextMs } : {}) };
}

route('GET', '/api/voice', async () => voice.status());
// Recording started: load the model now, so it is ready when the clip arrives. Voice mode also
// warms text-to-speech ({ tts: true }): a reply will be read.
route('POST', '/api/voice/warm', async (req) => {
  const { tts } = await readJson<{ tts?: boolean }>(req);
  return voice.warm({ tts: !!tts });
});
route('POST', '/api/voice/install', async () => {
  void voice.install();
  return voice.status();
});
route('POST', '/api/voice/transcribe', async (req) => {
  // 16 kHz 16-bit mono is 32 KB/s; base64 adds a third.
  const { audio, partial, live } = await readJson<TranscribeRequest>(req, Math.ceil(((MAX_DICTATION_SECONDS + 10) * 32_000 * 4) / 3) + 1024);
  const wav = Buffer.from(need(audio, 'audio'), 'base64');
  const seconds = wavSeconds(wav);
  if (seconds === undefined) throw new HttpError(400, 'audio: expected a 16-bit PCM WAV');
  if (seconds > MAX_DICTATION_SECONDS + 5) throw new HttpError(413, `audio: at most ${MAX_DICTATION_SECONDS} s`);
  try {
    return await voice.transcribe(wav, { partial: partial === true, live: liveStatsOf(live) });
  } catch (e) {
    throw new HttpError(503, (e as Error).message);
  }
});
// Voice mode reads replies aloud: text -> WAV, a sentence or a few at a time.
route('POST', '/api/voice/tts', async (req) => {
  const { text, voice: v, speed } = await readJson<SpeakRequest>(req);
  const t = need(text, 'text').trim();
  if (t.length > MAX_TTS_CHARS) throw new HttpError(413, `text: at most ${MAX_TTS_CHARS} characters`);
  if (v !== undefined && !/^[a-z]{2}_[a-z]+$/.test(v)) throw new HttpError(400, 'voice: a Kokoro voice name like af_heart');
  const sp = speed === undefined ? 1 : Number(speed);
  if (!(sp >= 0.5 && sp <= 2)) throw new HttpError(400, 'speed: 0.5 to 2');
  try {
    const r = await voice.speak(t, v, sp);
    return new FileReply('audio/wav', r.wav);
  } catch (e) {
    throw new HttpError(503, (e as Error).message);
  }
});

// ------------------------------------------------------------------ server

/** Parse a request path without ever throwing (a raw "//" or "//x:99999" request line makes WHATWG URL throw). */
function parseUrl(raw: string | undefined): URL | undefined {
  try {
    return new URL(raw ?? '/', 'http://x');
  } catch {
    return undefined;
  }
}

/**
 * w10947: whether /api/health tells `req` which commit runs: a signed-in person, the tailnet, this computer itself (fffctl,
 * the updaters) and, in a cell, the hub, whose signature is checked here since the gate lets health through without one.
 */
function healthNamesCommit(req: http.IncomingMessage): boolean {
  if (fromThisMachine(req)) return true;
  if (cellIdentity) return cellIdentity.fromHub(req);
  return tailnetOnly(req) === undefined || auth.user(req) !== undefined;
}
function healthVersion(req: http.IncomingMessage) {
  const { sha, ...open } = appNow();
  if (!healthNamesCommit(req)) return open;
  const commit = portalCommit();
  return { ...open, ...(sha ? { sha } : {}), ...(commit ? { commit } : {}) };
}
/**
 * w8913 (docs/multi-project.md §4.2, §4.5, §4.8): a cell's gate, before any of its routes. Every request but the local
 * health check must come from the hub, signed; /internal is the hub's channel; the routes of a login (sign-in, passwords,
 * devices, people) and the intake are the hub's alone. True when it answered.
 */
const CELL_HUB_ONLY = /^\/(?:api\/login|set-password|api\/set-password|api\/logout|api\/devices(?:\/.*)?|api\/admin\/.*)$/;
async function cellRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (!cellIdentity) return false;
  if (url.pathname === '/api/health' && req.method === 'GET') return false;
  const v = cellIdentity.verify(req, url.pathname);
  if (!v.ok) {
    send(res, v.status, { error: `refused: ${v.why}` });
    return true;
  }
  if (url.pathname === '/internal' || url.pathname.startsWith('/internal/')) {
    await cellInternal(
      {
        project: cellIdentity.project,
        writePeople: (people) => {
          const r = auth.writeHubPeople(people);
          const gone = goneProbeChats(
            [...sessions.sessions.values()].map((h) => h.info),
            new Set(people.map((p) => p.userId)),
          );
          for (const id of gone) sessions.remove(id);
          if (gone.length) console.log(`cell mode: removed ${gone.length} chat(s) of probe logins the hub no longer lists`);
          return r;
        },
        closeUser: closeCellUser,
        applySettings: applyCellSettings,
        readJson: (r, maxBytes = 256 * 1024) => readJson(r, maxBytes),
        send,
        // w8913 S3: the credentials of the machines the hub assigns to this project (server/cellMachines.ts).
        machineCredential: (body) => machineCredential(cellMachineDeps(), cellIdentity!.project, body),
        // w10760: daemon-link update (+ optional tools + post-tools daemon restart) triggered by the hub's ops_worker.
        machineUpdate: (body) => cellMachineUpdates!.start(body),
        machineUpdateStatus: (body) => cellMachineUpdates!.status(body),
        // w10801: on-demand immediate --only <cell> update triggered by the hub right after deploy verifies (or admin).
        cellUpdate: (body) => cellUpdater!.trigger(body),
        notices: (body) => ({ ...(noticeLog?.answer(body) ?? { boot: 'none', seq: 0, notices: [] }), waits: waitsNow() }),
        badge: () => waitingCounts(auth.accounts().map((a) => a.userId)),
        provider: () => checkCellProvider(providers.summary()),
        // w8913 S5a: the logins this portal had before it became a cell, for the hub to bring in (§9.1 step 3).
        logins: () => auth.preCellLogins(),
        // w8926, w10805: hub-authoritative pool entries; shared (`share: 'anyone'`) entries serve all projects,
        // while personal (`share: 'owner'`) entries still require their owner to be a member/owner of this project.
        claude: (body) => {
          const items = checkLentBody(body);
          // The hub asks first whether this cell takes lent entries; it sends a token only after a yes.
          if (items === 'probe') return vault.status().key === 'loaded' ? { status: 200, body: { probe: 'ok', machines: [...new Set([...enrolledMachines(cfg.dataDir), ...store.machines.keys()])] } } : { status: 503, body: { error: 'this project has no vault key loaded' } };
          if (typeof items === 'string') return { status: 400, body: { error: items } };
          try {
            const r = vault.syncFromHub(items, (p) => !!auth.roleIn(p, cellIdentity!.project));
            const moved = [...r.added, ...r.adopted, ...r.rotated, ...r.updated, ...r.removed];
            if (moved.length) vaultChanged();
            if (moved.length || r.problems.length)
              console.log(`w8926: the hub's Claude entries: added ${r.added.join(', ') || 'none'}; taken over ${r.adopted.join(', ') || 'none'}; rotated ${r.rotated.join(', ') || 'none'}; regranted ${r.updated.join(', ') || 'none'}; taken back ${r.removed.join(', ') || 'none'}${r.problems.length ? `; refused: ${r.problems.join('; ')}` : ''}`);
            return { status: 200, body: r };
          } catch (e) {
            return { status: 503, body: { error: `the vault here could not take them: ${(e as Error).message}` } };
          }
        },
        // w10805: hub-authoritative usage, marks, refusals, agy health/cap, and cross-cell occupancy (zero secrets).
        accountState: (body) => {
          const payload = checkHubAccountState(body);
          if (typeof payload === 'string') return { status: 400, body: { error: payload } };
          if (!payload.weeklyCaps && (body as { weeklyCaps?: unknown }).weeklyCaps !== undefined) console.log("w11814: the main portal's weekly caps could not be read: this project keeps the ones it last had");
          cellAccountBroker!.apply(payload);
          const entries = vault.list();
          const hubClaudeKeys = new Set(entries.filter((e) => e.kind === 'claude' && !!e.fromHub).map((e) => `token:${e.fingerprint}`));
          const hubAgyNames = new Set(entries.filter((e) => e.kind === 'antigravity' && !!e.fromHub).map((e) => e.name));
          usage.applyHubState(payload.claude, hubClaudeKeys, {
            asOf: payload.asOf,
            pendingMarkAt: (k, kind) => cellAccountEvents?.pendingMarkAt(k, kind),
          });
          agyAccounts.applyHubState(payload.agy, hubAgyNames);
          return { status: 200, body: { ok: true, claude: payload.claude.length, agy: payload.agy.length } };
        },
        // w10805: cell-observed rate-limits, markOut, markRefused, and live occupancy polled by the hub.
        accountEvents: (body) => {
          const { liveClaude, liveAgy } = localLiveAccounts();
          const asks = poolAsks!.take();
          const askedUse = (body as { usage?: unknown } | undefined)?.usage === true;
          return {
            ...(askedUse ? { usage: useReport() } : {}),
            ...cellAccountEvents!.answer(body, liveClaude, liveAgy),
            ...(asks.length ? { poolAsks: asks } : {}),
          };
        },
        // w10805: hub-authoritative per-user model lists and pool preferences.
        userPrefs: (body) => {
          const prefs = checkUserPrefsBody(body);
          if (typeof prefs === 'string') return { status: 400, body: { error: prefs } };
          // w11685: applied as a save on this portal's own Settings page is; `kept` goes back for the hub's log.
          const { changed, ...rest } = agents.takeHubPrefs(prefs);
          if (changed) broadcast({ type: 'settings', settings: store.settings });
          poolAsks!.settle(prefs.poolAnswers ?? []); // w11736: after the values they led to are stored
          return { status: 200, body: { ok: true, changed, ...rest } };
        },
        // w8913 S4: the hub's machine census (server/machineCensus.ts).
        // w8936 (shared/projectAsk.ts): a question from a person's orchestrator at the hub, for the same person's own
        // orchestrator here, delivered as a harness line (never their words); and its reply so far.
        ask: (body) => {
          const b = checkAskBody(body);
          if (typeof b === 'string') return { status: 400, body: { error: b } };
          const me = auth.userInfo(b.person);
          if (!me) return { status: 403, body: { error: 'that person holds no grant to this project' } };
          const mine = agents.orchestrators.personalFor(me, isPortalOnlyHub(cfg));
          sessions.send(mine.info.id, askLine({ id: b.id, displayName: me.displayName, question: b.question }), 'system');
          console.log(`w8936: question ${b.id} from ${me.userId}'s orchestrator at the hub, to their orchestrator ${mine.info.id}`);
          return { status: 200, body: { ok: true } };
        },
        askAnswer: (body) => {
          const b = checkAskBody(body, false);
          if (typeof b === 'string') return { status: 400, body: { error: b } };
          const me = auth.userInfo(b.person);
          const mine = me && agents.orchestrators.personalOf(me.userId);
          if (!mine) return { status: 200, body: { done: false, text: '', missing: true } };
          return { status: 200, body: replyTo(store.readTranscript(mine.info.id, CHAT_TAIL), b.id) };
        },
        // w9008 (shared/projectRoute.ts): a routed part of a person's message from their master ("All projects")
        // orchestrator at the hub, delivered to the same person's own orchestrator here to act on.
        route: (body) => {
          const b = checkRouteBody(body);
          if (typeof b === 'string') return { status: 400, body: { error: b } };
          const me = auth.userInfo(b.person);
          if (!me) return { status: 403, body: { error: 'that person holds no grant to this project' } };
          const verified = routeWordsVerified(readCellModeSecret(cfg.cellMode?.secretFile), cfg.cellMode?.project, b);
          const wrote = routeWordsWrote(readCellModeSecret(cfg.cellMode?.secretFile), cfg.cellMode?.project, b);
          const mine = agents.orchestrators.deliverRouted(me, b, verified, wrote);
          console.log(`w9008: routed ${b.id} from ${me.userId}'s master orchestrator at the hub, to their orchestrator ${mine.info.id}`);
          return { status: 200, body: { ok: true } };
        },
        routeReply: (body) => {
          const b = checkRouteBody(body, false);
          if (typeof b === 'string') return { status: 400, body: { error: b } };
          const me = auth.userInfo(b.person);
          const mine = me && agents.orchestrators.personalOf(me.userId, false);
          if (!mine) return { status: 200, body: { done: false, text: '', missing: true } };
          return { status: 200, body: routeReplyRead((n) => store.readTranscript(mine.info.id, n), CHAT_TAIL, b, routesGone) };
        },
        // w11695 (server/cellAgents.ts): the hub's portal_logs source cell_agents. Names, last four characters and marks; no token.
        agentAccounts: () => ({
          status: 200,
          body: {
            cardReview: cellCardReview(cfg.cardReview),
            agents: cellAgentRows({
              sessions: () => store.nonStoppedSessions.values(),
              keyNow: () => vault.keyNow(),
              entry: (key) => vault.accountEntry(key),
              refused: (key) => usage.refusedOf(key),
              out: (key) => usage.outOf(key),
              unusable: (key) => agents.tokenUnusable?.(key),
              agyOut: (name) => agents.agyQuota?.(name),
            }),
          },
        }),
        // w9232: read-only open/recent ask_person cards and timers for a person in this cell, for cross-chat duplicate checks.
        ...(ownsGameCi(cfg) ? { testHistory: (body: unknown) => cellTestHistoryAnswer(ownTestHistory, body), testHistoryRun: { maxBytes: LOCAL_RUN_BODY_MAX, answer: (body: unknown) => cellLocalRunAnswer(localRuns, body) } } : {}),
        personAsks: (body) => {
          const person = typeof (body as { person?: unknown })?.person === 'string' ? (body as { person: string }).person.trim() : '';
          if (!person) return { status: 400, body: { error: 'person required' } };
          const me = auth.userInfo(person);
          if (!me) return { status: 403, body: { error: 'that person holds no grant to this project' } };
          const snap = agents.orchestrators.personAsksFor(me.userId);
          // w11643: its requests' cards too (a worker's question), which no orchestrator chat holds: the list the count is made from.
          return { status: 200, body: { snapshot: snap ?? null, cards: workerCardsOf(onYouOf(me).items) } };
        },
        // w10694 (shared/masterMessage.ts): project-orchestrator -> master-orchestrator outbox & reply delivery.
        // w11534 (server/peerLedger.ts): the hub's questions about this ledger, and its answers to this one's.
        ledger: (body) => {
          if (!store.peer) return { status: 404, body: { error: 'this ledger has no other half' } };
          const bad = store.peer.take(body);
          if (!bad && peerSplit) {
            peerSplit.take((body as { split?: unknown }).split);
          }
          return bad ? { status: 400, body: { error: bad } } : { status: 200, body: store.peer.message(blockerWatch.ownLedger()) };
        },
        // w11647 (server/largeFiles.ts): what the main portal uses of the large files both halves of the split hold, and what this one does.
        ...(peerSplit
          ? {
              largeFiles: {
                maxBytes: EXCHANGE_MAX_BYTES,
                answer: async (body: unknown) => {
                  const asked = (body as { copy?: unknown } | undefined)?.copy;
                  if (asked) return { status: 200, body: { copy: await largeFiles.confirmCopy(asked) } };
                  const bad = await largeFiles.take(body);
                  return bad ? { status: 400, body: { error: bad } } : { status: 200, body: (await largeFiles.word()) ?? {} };
                },
              },
            }
          : {}),
        masterOutbox: (body) => masterOutbox?.answer(body) ?? { boot: 'none', seq: 0, messages: [] },
        masterReply: async (body) => {
          const b = checkMasterReplyBody(body);
          if (typeof b === 'string') return { status: 400, body: { error: b } };
          if (!masterOutbox) return { status: 404, body: { error: 'master outbox not active' } };
          const r = masterOutbox.receiveReply(b);
          await savedSoon(); // the hub does not send it again once it hears 200
          return r;
        },
        census: (body) => {
          const c = checkCensus(body);
          if (typeof c === 'string') return { status: 400, body: { error: c } };
          if (cellCensus) {
            // w11762: a page shows the main daemon's last pass (machineView), so a new one sends the machine again.
            const was = new Map(machines.list().map((m) => [m.id, machines.mainDaemon?.(m.id)?.cleanup?.at]));
            cellCensus.put(c, Date.now());
            for (const m of machines.list()) if (machines.mainDaemon?.(m.id)?.cleanup?.at !== was.get(m.id)) machineSends.add(m);
          }
          return { status: 200, body: { ok: true, machines: c.machines.length } };
        },
      },
      req,
      res,
      url.pathname,
    );
    return true;
  }
  if (CELL_HUB_ONLY.test(url.pathname) || (!projectFeaturesOn(cfg) && /^\/api\/intake(?:\/.*)?$/.test(url.pathname))) {
    send(res, 404, { error: 'this is a project cell: sign-in, passwords, devices, people and the intake are on the hub (Final Factory)' });
    return true;
  }
  return false;
}

/** A cell: close the page and live-view sockets of a person the hub took off this project (§4.2 item 6, §4.5). */
/**
 * w8913 S3: a cell's machine credentials (server/cellMachines.ts): a machine the hub assigns gets a record here (its child
 * daemon's hello fills in its folders and pool) and a credential; unassign revokes it, and the link drops at the next beat.
 */
function cellMachineDeps(): CellMachineDeps {
  return {
    has: (id) => store.machines.has(id),
    register: (id, cap) => machines.register({ id, host: id, purpose: `assigned to ${cellIdentity?.project ?? 'this project'} by the hub`, status: 'ready', repoPath: '', home: '', portalUrl: cfg.publicUrl ?? '', noSsh: true, agentLimit: cap }).token,
    issue: (id) => issueMachineToken(cfg.dataDir, id),
    revoke: (id) => revokeMachineToken(cfg.dataDir, id),
    log: (line) => console.log(`w8913: ${line}`),
  };
}

function closeCellUser(user: string) {
  for (const [c, u] of clients) if (u === user) c.close(4403, 'no access to this project');
  for (const [ws, u] of liveUsers) if (u === user) {
    liveUsers.delete(ws);
    ws.close(4403, 'no access to this project');
  }
}

/** A cell: the hub's settings for it (§4.5 PUT /internal/project), kept in <dataDir>/cell-project.json and applied. */
/** The settings on file, as this process read or last wrote them. */
let cellSettingsKept: string | undefined;
function applyCellSettings(s: CellSettings): number | undefined {
  const file = path.join(cfg.dataDir, CELL_SETTINGS_FILE);
  const text = `${JSON.stringify(s, null, 2)}\n`;
  if (cellSettingsKept !== text) {
    cellSettingsKept = text;
    // Off the event loop (w11167); one that failed is saved when the hub sends them next.
    fileWrites.write(file, text).catch((e: Error) => {
      cellSettingsKept = undefined;
      console.warn(`cell mode: could not save this project's settings: ${e.message}`);
    });
    console.log(`cell mode: the hub set this project's settings (${s.publicUrl ?? 'no publicUrl'})`);
  }
  if (s.publicUrl) cfg.publicUrl = s.publicUrl;
  noteProjectLinks(s);
  return applyCellNumbers(s);
}
/** w11590: this portal's requests get the numbers the hub gave the project. */
function applyCellNumbers(s: CellSettings): number | undefined {
  return s.requestNumbers && takeCellNumbers(store, s.requestNumbers, cfg.cellMode?.project === HUB_PROJECT);
}
/** w11545: each computer's record says where it stands with this project, so an unconnected one is not just "offline". */
function noteProjectLinks(s: CellSettings) {
  if (!s.machines) return;
  for (const m of store.machines.values()) {
    const link = Object.hasOwn(s.machines, m.id) ? s.machines[m.id] : 'none';
    if (m.projectLink !== link) store.putMachine({ ...m, projectLink: link });
  }
}
if (cellIdentity) {
  // The settings the hub sent last, until it sends them again.
  const kept = readJsonDurable<unknown>(path.join(cfg.dataDir, CELL_SETTINGS_FILE), { check: checkObject });
  if (kept !== undefined) cellSettingsKept = `${JSON.stringify(kept, null, 2)}\n`;
  const s = kept === undefined ? undefined : checkCellSettings(cellIdentity.project, kept);
  if (s && typeof s !== 'string' && s.publicUrl) cfg.publicUrl = s.publicUrl;
  if (s && typeof s !== 'string') noteProjectLinks(s);
  if (s && typeof s !== 'string') applyCellNumbers(s);
}

const server = http.createServer(async (req, res) => {
  // Every answer (w5518): no content sniffing, and over HTTPS (Funnel) HSTS, so a browser never comes back over plain HTTP.
  // writeHead's own headers win over these; a browser ignores HSTS sent over plain HTTP anyway.
  res.setHeader('x-content-type-options', 'nosniff');
  if (auth.isHttps(req)) res.setHeader('strict-transport-security', 'max-age=31536000');
  try {
    const url = parseUrl(req.url);
    if (!url) return send(res, 400, { error: 'bad request' });
    // w8913 (docs/multi-project.md §4.2): the hub's /p/<id>/{api,ws,live,mcp,machine} go to that project's cell. The hub's
    // own paths never start with /p/, so nothing else here changes; with no cell in projects.json it answers 401 or 404.
    if (cellProxy && (await cellProxy.handle(req, res, url))) return;
    // w8946 (H4 PR 4): grace-period forwarding of legacy Final Factory root routes when hub.finalFactoryCell is on.
    if (h4Forward && (await h4Forward.handle(req, res, url))) return;
    if (cellIdentity && (await cellRequest(req, res, url))) return;
    // The daemon link's HTTP routes from the tailnet only (w5575; machineLinkTailnet: warn logs, enforce refuses, off skips).
    if (isMachineLinkPath(url.pathname)) {
      const v = checkMachineLink(req, machineLinkMode(cfg.machineLinkTailnet), `HTTP ${url.pathname.split('/').slice(0, 3).join('/')}`);
      if (v.refuse) {
        if (!v.gone) machines.linkRefused(req, v.address, v.why ?? '');
        return send(res, 403, { error: 'the daemon link is tailnet-only' });
      }
    }
    if (url.pathname === '/mcp' || url.pathname === '/mcp/upload') {
      return await routeMcp({ agents, auth, identity, attachments, send, readJson, ...(cellIdentity ? { cellUser: (r: http.IncomingMessage) => cellIdentity.signed(r) } : {}) }, req, res, url);
    }
    if (url.pathname.startsWith('/api/') && req.method !== 'GET') {
      // CSRF: a cross-site form cannot send application/json, and SameSite=Strict keeps the cookie home. An attachment
      // chunk is raw bytes instead, with a custom header that no cross-site form or simple request can carry.
      const chunk = req.method === 'PUT' && url.pathname.startsWith('/api/attachments/uploads/');
      if (chunk) {
        if (req.headers['x-ff-upload'] !== '1' || !String(req.headers['content-type'] ?? '').startsWith('application/octet-stream')) {
          return send(res, 415, { error: 'an attachment chunk is application/octet-stream with x-ff-upload: 1' });
        }
      } else if (req.method !== 'DELETE' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        return send(res, 415, { error: 'JSON only' });
      }
    }
    // A machine's daemon fetching an attachment it was handed (docs/attachments.md): its own token, no browser session.
    const machineFile = req.method === 'GET' ? /^\/machine\/attachments\/(att_[a-z0-9]{12})$/.exec(url.pathname) : null;
    if (machineFile) {
      const machineId = machines.authenticate(req.headers.authorization);
      const r = machineAttachment(attachments, machineId && store.machines.has(machineId) ? machineId : undefined, machineFile[1]);
      if ('error' in r) return send(res, r.status, { error: r.error });
      return sendStream(req, res, new StreamReply('application/octet-stream', r.file, r.record.size, downloadDisposition(r.record.name)));
    }
    // A daemon fetching the code of an update it was told about on its link (w1596, server/machineLink.ts): its own token,
    // and only the bundle offered to it; it checks the SHA-256 and size the link gave it, and git checks the commit.
    const updateBundle =
      req.method === 'GET'
        ? await updateBundleFor(
            url.pathname,
            () => {
              const id = machines.authenticate(req.headers.authorization);
              return id && store.machines.has(id) ? id : undefined;
            },
            machines.bundles,
          )
        : undefined;
    if (updateBundle) {
      if (updateBundle.status !== 200) return send(res, updateBundle.status, { error: updateBundle.error });
      const t0 = Date.now();
      const start = parseRange(req.headers.range, updateBundle.size);
      const sent = sendStream(req, res, new StreamReply('application/octet-stream', updateBundle.file, updateBundle.size, 'attachment; filename="ff-factory.bundle"'));
      // w5897: a cut or slow bundle also logs the Tailscale path to that machine (server/tailscalePath.ts), read-only.
      const peerAddr = directAddress(req);
      const tailnetPeer = tailnetIp(peerAddr) ? peerAddr : undefined;
      const midCheck = setTimeout(() => {
        const why = slowRunningReason(sent(), Date.now() - t0, updateBundle.size);
        if (why) void tailscalePath.probe(updateBundle.machineId, why, tailnetPeer);
      }, MID_TRANSFER_CHECK_MS);
      midCheck.unref();
      res.on('close', () => {
        clearTimeout(midCheck);
        const served = { start: start && start !== 'unsatisfiable' ? start.start : 0, sent: sent(), size: updateBundle.size, ms: Date.now() - t0, finished: res.writableFinished };
        console.log(bundleServedLine(updateBundle.machineId, served));
        const why = slowBundleReason(served);
        if (why) void tailscalePath.probe(updateBundle.machineId, why, tailnetPeer);
      });
      return;
    }
    // A machine's daemon sending a file its agent published as an attachment (docs/attachments.md, "Agents' files"): its
    // own token, only an upload the portal opened for that machine, chunks that resume, the SHA-256 checked at the end.
    const attachmentUpload = /^\/machine\/attachments\/uploads\/([a-f0-9]{32})$/.exec(url.pathname);
    if (attachmentUpload) {
      const machineId = machines.authenticate(req.headers.authorization);
      return await machineUploadHttp(attachments, machineId && store.machines.has(machineId) ? machineId : undefined, req, res, attachmentUpload[1], Number(url.searchParams.get('offset') ?? 0));
    }
    // A machine's daemon sending review media its agent published (docs/review.md): its own token, chunks that resume.
    const reviewUpload = /^\/machine\/review\/(rv_[a-f0-9]{24})$/.exec(url.pathname);
    if (reviewUpload) {
      const machineId = machines.authenticate(req.headers.authorization);
      return await reviewHttp(review, machineId && store.machines.has(machineId) ? machineId : undefined, req, res, reviewUpload[1], Number(url.searchParams.get('offset') ?? 0));
    }
    if (JOIN_PATHS.has(url.pathname)) {
      return await joinHttp(req, res, url.pathname);
    }
    // A worker install setting up the portal's ssh (w568, server/machineSshHttp.ts): its own token, nothing else.
    if (url.pathname === '/machine/ssh') {
      const { run } = await import('./proc.ts');
      return await machineSshHttp(
        {
          machineOf: (h) => {
            const id = machines.authenticate(h);
            return id && store.machines.has(id) ? id : undefined;
          },
          publicKey: () => portalPublicKey(),
          tailnetAddress: () => tailnetAddress(run),
          strict: async (id) => ({ mode: portalSshMode(cfg.portalSsh, id), unused: portalSshUnused(cfg.portalSsh, id, store.machines.get(id)?.noSsh), addrs: await portalSshAddrs() }),
          register: (id, ssh, from) => machines.registerSsh(id, ssh, from),
          check: (id) => machines.checkSsh(id),
          refused: () => (dryRun() ? DRY_RUN_WHY : undefined),
        },
        req,
        res,
      );
    }
    // w8416: a daemon's side beat while its main loop is held (server/sideBeat.ts): its own token, nothing else.
    if (url.pathname === '/machine/beat') {
      const machineId = machines.authenticate(req.headers.authorization);
      if (!machineId || !store.machines.has(machineId)) return send(res, 401, { error: 'a valid machine token is required' });
      if (req.method !== 'POST') return send(res, 405, { error: 'POST /machine/beat' });
      const r = machines.sideBeat(machineId, await readJson(req, 4096));
      return send(res, r.error ? 400 : 200, r);
    }
    // A worker install asking about itself, or leaving (w513, docs/worker-install.md): its own token, nothing else.
    if (url.pathname === '/machine/whoami' || url.pathname === '/machine/unenroll' || url.pathname === '/machine/stopping') {
      const machineId = machines.authenticate(req.headers.authorization);
      if (!machineId || !store.machines.has(machineId)) return send(res, 401, { error: 'a valid machine token is required' });
      if (url.pathname === '/machine/whoami' && req.method === 'GET') return send(res, 200, machines.selfStatus(machineId));
      if (url.pathname === '/machine/stopping' && req.method === 'POST') return send(res, 200, machines.stoppingOnPurpose(machineId));
      if (url.pathname === '/machine/unenroll' && req.method === 'POST') {
        const r = machines.unenroll(machineId, url.searchParams.get('force') === '1');
        return send(res, r.ok ? 200 : 409, r);
      }
      return send(res, 405, { error: 'GET /machine/whoami, POST /machine/stopping or POST /machine/unenroll' });
    }
    // The nightly e2e lab's report (docs/intake.md, "Nightly e2e regressions"): a key minted --scope nightly, nothing else.
    if (url.pathname === '/api/intake/nightly' && req.method === 'POST') {
      if (!projectFeaturesOn(cfg)) return send(res, 404, { error: 'intake is not enabled on this portal' });
      const who = auth.bearer(req, { scopedOnly: !!cfg.cellMode });
      if (!who.ok) return send(res, who.status, { error: who.status === 429 ? 'too many failures' : 'API key required' });
      if (who.scope !== 'nightly') return send(res, 403, { error: 'a nightly-scoped key is required (node server/apikey.ts <name> --scope nightly)' });
      // 2 MB: the night's report.md rides along (w2613; the portal keeps 300,000 characters of it).
      const parsed = parseNightlyReport(await readJson(req, 2 * 1024 * 1024));
      if ('error' in parsed) return send(res, 400, { error: parsed.error });
      // The nightly lab ran (and let go of its lab.lock): a lock blocker on it clears (w643), and no other (w11654).
      nightlyAt = Date.now();
      blockerWatch.kick();
      // Every night is recorded, its regressions filed while the intake is on (w864); `recorded` says which night.
      const shouldPost = intake.shouldPostNightlyDevChat(parsed.report);
      const results = intake.onNightly(parsed.report);
      const recorded = intake.nightLabel(parsed.report.date);
      // w11425: post current night's TL;DR to #dev-chat as Max through FFBox so labs need no Discord bot token.
      let devChat: { posted: boolean; link?: string; error?: string; skipped?: string } | undefined;
      if (shouldPost && providers) {
        try {
          const posted = await postAsMax(
            providers,
            {
              channel: 'dev_chat',
              text: nightlyDevChatText(parsed.report),
              key: `nightly:${parsed.report.date}`,
              by: `nightly:${parsed.report.lab}`,
            },
            undefined,
            () => new Date(),
            { askMs: 10_000, budgetMs: 15_000, pauseMs: 1_500, sleep },
          );
          intake.markNightlyDevChatPosted(parsed.report.date);
          const link = /https:\/\/discord\.com\/channels\/\S+/.exec(posted.text)?.[0];
          devChat = { posted: true, ...(link ? { link } : {}) };
        } catch (e) {
          const msg = (e as Error).message;
          console.warn(`nightly dev_chat post failed for ${parsed.report.date}: ${msg}`);
          devChat = { posted: false, error: msg.slice(0, 300) };
        }
      } else if (!shouldPost) {
        devChat = { posted: false, skipped: 'already posted or old/recordOnly night' };
      }
      if (!results) return send(res, 200, { enabled: false, recorded, ...(devChat ? { devChat } : {}), note: 'the nightly intake is off (config intake.nightly.enabled)' });
      return send(res, 200, { enabled: true, recorded, ...(devChat ? { devChat } : {}), results });
    }
    // Max's escalations from FFBox (docs/intake.md, "Escalations from Max"): a key minted --scope ffbox, nothing else.
    if (url.pathname === '/api/intake/ffbox' && req.method === 'POST') {
      if (!projectFeaturesOn(cfg)) return send(res, 404, { error: 'intake is not enabled on this portal' });
      const who = auth.bearer(req, { scopedOnly: !!cfg.cellMode });
      if (!who.ok) return send(res, who.status, { error: who.status === 429 ? 'too many failures' : 'API key required' });
      if (who.scope !== 'ffbox') return send(res, 403, { error: 'an ffbox-scoped key is required (node server/apikey.ts <name> --scope ffbox)' });
      const parsed = parseEscalation(await readJson(req, 32 * 1024));
      if ('error' in parsed) return send(res, 400, { error: parsed.error });
      // w10217: player reports handed over undiagnosed (source "report"); w361: a finished intake diagnosis (source
      // "intake"); else Max's escalation (w94).
      if ('handoff' in parsed) return send(res, 200, intake.onHandoff(parsed.handoff));
      return send(res, 200, 'diagnosis' in parsed ? intake.onDiagnosis(parsed.diagnosis) : intake.onEscalation(parsed.escalation));
    }
    // Liveness and version, for scripts, monitors and the E2E harness. No login needed, but only healthNamesCommit's callers
    // are told the exact commit (w10947). loopLagMs: the event loop's worst lag of the last minute (w1377).
    if (url.pathname === '/api/health' && req.method === 'GET') return send(res, 200, { ok: true, ...healthVersion(req), loopLagMs: loopWatch.lagMs(), pageSockets: pageSockets.health(fromThisMachine(req) && !cellIdentity), ...(isDryRun ? { dryRun: true } : {}) });
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const { username, password } = await readJson<{ username?: string; password?: string }>(req);
      if (typeof username !== 'string' || typeof password !== 'string') return send(res, 400, { error: 'username and password required' });
      const r = await auth.login(req, username.trim(), password);
      // Device approval: 202 with no session while an owner has not approved this browser (it gets its device cookie).
      const dev = r.deviceCookie ? [r.deviceCookie] : [];
      if (!r.ok) return send(res, r.status, { error: r.error, ...(r.pending ? { pending: true } : {}) }, dev.length ? { 'set-cookie': dev } : {});
      return send(res, 200, { username: username.trim() }, { 'set-cookie': [r.cookie, ...dev] });
    }
    // A one-time set-password link (w3714, `node server/user.ts <name> --link`): the page, then the token and the new password.
    if (url.pathname === '/set-password' && req.method === 'GET') {
      const { nonce, html } = setPasswordPage();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'` });
      return res.end(html);
    }
    // An Antigravity CLI sign-in's page (w8013): no secret in it; its fetches carry the person's own portal cookie.
    if (AGY_PAGE_PATH.test(url.pathname) && req.method === 'GET') {
      const { nonce, html } = agySignInPage();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'` });
      return res.end(html);
    }
    if (url.pathname === '/api/set-password' && req.method === 'POST') {
      const { token, password } = await readJson<{ token?: string; password?: string }>(req);
      if (typeof token !== 'string' || typeof password !== 'string') return send(res, 400, { error: 'token and password required' });
      const r = await auth.usePasswordLink(req, token.trim(), password);
      return r.ok ? send(res, 200, { username: r.username }, { 'set-cookie': [r.cookie, ...(r.deviceCookie ? [r.deviceCookie] : [])] }) : send(res, r.status, { error: r.error });
    }
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      return send(res, 200, {}, { 'set-cookie': auth.logout(req) });
    }
    if (url.pathname.startsWith('/api/')) {
      const signedIn = auth.user(req);
      if (!signedIn) return send(res, 401, { error: 'login required' });
      // w8913 (docs/multi-project.md §4.1): a login without a grant to this project reaches only the routes about its own
      // login and its projects. The admin routes check the admin flag themselves.
      if (!auth.userInfo(signedIn) && !openWithoutProject(signedIn, url.pathname)) return send(res, 403, { error: 'no access to this project' });
      for (const [method, re, h] of routes) {
        const m = req.method === method ? re.exec(url.pathname) : null;
        if (!m) continue;
        const out = await h(req, m.slice(1), url);
        if (out instanceof StreamReply) return sendStream(req, res, out);
        if (out instanceof FileReply) {
          res.writeHead(200, { 'content-type': out.type, 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff', 'content-security-policy': FILE_CSP });
          return res.end(out.data);
        }
        return send(res, 200, out);
      }
      return send(res, 404, { error: 'no such endpoint' });
    }
    // w8913 (S2b): a project's page, or one of its routes while the hub holds no way to it.
    const cell = /^\/p\/([a-z0-9][a-z0-9-]{1,31})(\/.*)?$/.exec(url.pathname);
    if (cell) return cellPath(req, res, url, cell[1], cell[2]);
    await serveStatic(WEB, req, url, res, webBrand);
  } catch (e) {
    const status = e instanceof HttpError || e instanceof AttachmentError || e instanceof DispatcherChatRefused ? e.status : /^no (sandbox|session|standing agent|delegation|machine)/.test((e as Error).message) ? 404 : 400;
    // An upload that must resume elsewhere says where (docs/attachments.md).
    send(res, status, { error: (e as Error).message, ...(e instanceof AttachmentError && e.received !== undefined ? { received: e.received } : {}) });
  }
});

// Big messages (the full state a page gets when it connects, megabytes at thousands of sessions) go compressed;
// the stream of small events does not pay for zlib. No context takeover: no zlib memory kept per page between messages.
/** Page messages under this go out uncompressed (ws's perMessageDeflate threshold; zlib's buffer: PAGE_DEFLATE, w6762). */
const PAGE_DEFLATE_THRESHOLD = PAGE_DEFLATE.threshold;
/** w6762: samples the VM's CPU at each page connect's open and hand-off (connectTiming.ts). */
const cpuSampler = new CpuSampler();
const wss = new WebSocketServer({ noServer: true, maxPayload: PAGE_MAX_PAYLOAD, perMessageDeflate: { ...PAGE_DEFLATE, zlibDeflateOptions: { ...PAGE_DEFLATE.zlibDeflateOptions } } });
/** Every page's socket, with the login it signed in as (notices meant for one person go to their pages only). */
const clients = new Map<WebSocket, string>();
/**
 * w5861: a page whose first state (megabytes) is still on its way over a slow path cannot answer a ping queued behind it,
 * and was dropped by the ping timeout before it ever got the state, again on each reconnect (lothsahn, 2026-11-25
 * 16:16-16:20, eight drops at 15-27 s open). For this long after it opens, a missed pong does not end a page's socket
 * (by time: the send's callback comes once the last bytes are in the kernel's buffer, still megabytes from the page).
 */
const FIRST_STATE_GRACE_MS = 60_000;
const firstStateUntil = new WeakMap<WebSocket, number>();
/** When the log last broke a page state down by field (stateSizes): at most once an hour. */
let lastSizesAt = 0;
/** The open pages, each with its login; a page whose login no longer exists is closed instead (w5533). */
function* openPages(): Generator<[WebSocket, string]> {
  for (const [c, user] of clients) {
    if (c.readyState !== c.OPEN) continue;
    if (auth.userInfo(user)) yield [c, user];
    else c.close(4401, 'login gone');
  }
}
/**
 * w7497: the session each page and live-view socket opened with (Auth.sessionKey, the stored SHA-256, never logged). When
 * Auth ends that session (logout, enforce, a password change, a revoked browser), its sockets close with 4401: a page
 * keyed only by login would go on getting state pushes, owner-scope ones after a promotion, until it next asked over HTTP.
 * The page reconnects, the upgrade is refused, and /api/me's 401 shows the sign-in.
 */
const socketSession = new Map<WebSocket, string>();
auth.onSessionEnded = (key) => {
  for (const [ws, k] of socketSession) if (k === key) {
    socketSession.delete(ws);
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(4401, 'session ended');
  }
  // w8913: the sockets this session opened to a cell through the hub close too (§4.2 item 6).
  cellProxy?.sessionEnded(key);
};
/** A cell's live-view sockets with their person, so the hub taking a person away closes them (closeCellUser). Empty on the hub. */
const liveUsers = new Map<WebSocket, string>();
if (cellProxy) {
  // w11558: FFBox links to Final Factory's own portal after the split; the main one shows what that says of it.
  if (isPortalOnlyHub(cfg))
    providers.home = {
      project: HUB_PROJECT,
      name: () => projects.list().find((p) => p.id === HUB_PROJECT)?.name ?? 'Final Factory',
      report: () => cellProxy.providerOf(HUB_PROJECT),
      sees: (user) => !!auth.roleIn(user, HUB_PROJECT),
    };
  const pollBadges = () =>
    cellProxy.pollBadges().then(() => {
      cellDown?.tick(watchedCells());
      noComputers?.tick(projects.cells().flatMap((c) => projects.list().filter((x) => x.id === c.id && !x.archived)));
      providers.homePolled();
    });
  // Sockets whose grant went another way (a login deleted from the command line) close within 15 s; each cell hears its
  // people and settings when they change, and every ten minutes regardless (§4.5).
  setInterval(() => {
    cellProxy.sweep();
    void cellProxy.pushAll();
    void pollBadges();
  }, 15_000).unref();
  setTimeout(() => void cellProxy.pushAll(true), 2000).unref();
  // S2c (§4.9): each cell's notices reach the phones within a few seconds.
  setInterval(() => void cellProxy.pollNotices(), 5_000).unref();
  // w10694: each cell's outbound project-to-master orchestrator messages reach the hub within a few seconds.
  setInterval(() => void cellProxy.pollMasterOutbox(), 5_000).unref();
  // w10805: poll cell account events (markOut, markRefused, rateLimit) and live occupancy every 5 s.
  setInterval(() => void cellProxy.pollAccountEvents(), 5_000).unref();
  // w11534: the waits between the portal's ledger and Final Factory's: what each asks of the other, and the answers.
  const peer = store.peer;
  // w11545: the workers in both portals are those of the split: read once
  let word: SplitWord | undefined;
  const splitSaid = () => (word ??= splitWord(splitTime(cfg.dataDir), store.split, store.sessions.values()));
  if (peer) setInterval(() => void cellProxy.exchangeLedger(peer, () => blockerWatch.ownLedger(), splitSaid), 5_000).unref();
}
/** One log line per page socket opening and closing, and each person's drops for /api/health (w4723, server/pageSockets.ts). */
const pageSockets = new PageSockets<WebSocket>();
/** w7668: page sockets waiting for their first state, built one per turn of the loop. */
const pageOpens = new PageOpenQueue();
/** Pages watching a live view (w1398): binary JPEG frames, never compressed (they do not compress). */
const liveWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });

/** The live views changed: each page gets the ones its person may watch (w1398). */
function pushLive() {
  for (const [c, user] of clients) {
    if (c.readyState !== c.OPEN) continue;
    const u = auth.userInfo(user);
    if (!u) continue;
    c.send(JSON.stringify({ type: 'live', views: liveHub.viewsFor(u.userId) } satisfies ServerEvent));
  }
}

server.on('upgrade', (req, socket, head) => {
  // w10825: no write to a page, a machine or a live view may wait in the kernel for its reader.
  guardSocket(socket, `the ${(parseUrl(req.url)?.pathname ?? '?').slice(0, 60)} socket of ${clientAddress(req)}`);
  // w8913 (§4.2): the hub's /p/<id>/{ws,live,machine,provider} sockets go to that project's cell.
  if (cellProxy && cellProxy.upgrade(req, socket, head, parseUrl(req.url))) return;
  // w8946 (H4 PR 4): grace-period forwarding of /provider and FF /live/<sid> when hub.finalFactoryCell is on.
  if (h4Forward && h4Forward.upgrade(req, socket, head, parseUrl(req.url))) return;
  if (cellIdentity) {
    // A cell: every socket comes from the hub, signed; /internal is never a cell's socket, and /provider only when
    // project features + FFBox provider are enabled (final-factory cell).
    const p = parseUrl(req.url)?.pathname ?? '';
    const allowProvider = p === '/provider' && projectFeaturesOn(cfg) && !!cfg.providers?.ffbox?.enabled;
    const v = (p === '/provider' && !allowProvider) || p === '/internal' || p.startsWith('/internal/') ? ({ ok: false, status: 404, why: 'not a cell socket' } as const) : cellIdentity.verify(req, p);
    if (!v.ok) {
      // w8913: why, for the daemon's log (machine/daemon.ts): an instance's own daemon that still dials it directly once
      // it is a cell reads "not from the hub", the cue that its portalUrl must be <hub>/p/<project>.
      socket.write(`HTTP/1.1 ${v.status} ${http.STATUS_CODES[v.status] ?? 'Refused'}\r\n${REFUSED_HEADER}: ${v.why}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
  }
  // Cross-site WebSocket hijacking: the page's own origin only. Compared as strings; parsing an
  // attacker-supplied Origin ("null", garbage) must never be able to throw.
  if (parseUrl(req.url)?.pathname === '/provider') {
    if (!projectFeaturesOn(cfg)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // FFBox's connector (docs/ffbox-connector-contract.md): its own token, no browser session.
    providers.upgrade(req, socket, head, clientAddress(req));
    return;
  }
  const upgradePath = parseUrl(req.url)?.pathname ?? '';
  const linkVerdict = isMachineLinkPath(upgradePath) ? checkMachineLink(req, machineLinkMode(cfg.machineLinkTailnet), upgradePath === '/machine' ? 'link /machine' : 'link /machine/live') : undefined;
  if (linkVerdict?.refuse) {
    // The daemon link from the tailnet only (w5575), refused before its token opens anything; the token only names the
    // machine, so a refused real machine is logged and alerted, not taken for an offline one.
    if (!linkVerdict.gone) machines.linkRefused(req, linkVerdict.address, linkVerdict.why ?? '');
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const livePath = /^\/machine\/live\/([\w-]{1,80})$/.exec(parseUrl(req.url)?.pathname ?? '');
  if (livePath) {
    // A daemon's live frame socket (w1398, docs/live-view.md): the machine token, as /machine.
    machines.upgradeLive(req, socket, head, clientAddress(req), livePath[1]);
    return;
  }
  if (parseUrl(req.url)?.pathname === '/machine') {
    // A machine daemon (docs/machines.md): its own token, no browser session.
    machines.upgrade(req, socket, head, clientAddress(req));
    return;
  }
  const origin = req.headers.origin;
  const host = req.headers.host ?? '';
  const sameOrigin = !origin || origin === `https://${host}` || origin === `http://${host}`;
  const watch = /^\/live\/([\w-]{1,80})$/.exec(parseUrl(req.url)?.pathname ?? '');
  if (watch) {
    // A page watching a live view (w1398): signed in, same origin, the session's person or an owner.
    // w8913: a login without a grant to this project has no userInfo here, and watches nothing.
    const me = auth.userInfo(auth.user(req))?.userId;
    if (!sameOrigin || !me || !liveHub.canWatch(watch[1], me)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return socket.destroy();
    }
    const liveKey = auth.sessionKey(req);
    liveWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => undefined);
      if (liveKey) {
        socketSession.set(ws, liveKey);
        ws.on('close', () => socketSession.delete(ws));
      }
      if (cellIdentity) {
        liveUsers.set(ws, me);
        ws.on('close', () => liveUsers.delete(ws));
      }
      if (!liveHub.addViewer(watch[1], ws, requesterOf(req).displayName)) ws.close(4404, 'no live view for this session');
    });
    return;
  }
  // w8913: the page socket only for a login that may enter this project (docs/multi-project.md §4.1).
  if (parseUrl(req.url)?.pathname !== '/ws' || !auth.userInfo(auth.user(req)) || !sameOrigin) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  const user = auth.user(req)!;
  const pageKey = auth.sessionKey(req);
  // w6762: the server's clock when the page's upgrade arrived, set beside the page's own on its ready line.
  const arrivedAt = Date.now();
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (pageKey) socketSession.set(ws, pageKey);
    pageBeat.heard(ws);
    ws.on('pong', () => pageBeat.heard(ws));
    ws.on('close', (code, reason) => {
      clients.delete(ws);
      socketSession.delete(ws);
      pageSockets.closed(ws, code, reason.toString());
    });
    // A malformed frame (e.g. unmasked) emits 'error'; unhandled, that would kill the process.
    ws.on('error', (e) => {
      console.warn('websocket error:', e.message);
      clients.delete(ws);
      socketSession.delete(ws);
    });
    // w6336: the page says when its first state is on screen (pageSockets.ready logs each phase); it sends nothing else.
    ws.on('message', (data, isBinary) => {
      if (!isBinary) pageSockets.ready(ws, data.toString());
    });
    // w7668: the first state is built on a turn of the loop of its own (server/pageOpenQueue.ts), after the machine links'
    // and other sockets' I/O that came in meanwhile, and not at all for a socket the page already closed. The page joins
    // the broadcasts (clients) only with it, so no event reaches it before its state.
    // w10983: what placement works out (each computer's view, the room) is built on the turn before the rest; the first page
    // after a start has the kept copies worked out on turns of their own too (warmPageCaches).
    let placed: PagePlaced | undefined;
    let placedMs = 0;
    let placedCost = '';
    const phases: [string, number][] = [];
    const placeMarks = () => [costMark(agents.placeCost.free), costMark(agents.placeCost.places), costMark(agents.placeAgain.claimsCost)] as const;
    const placeSince = (marks: ReturnType<typeof placeMarks>) => `${costSince('places', agents.placeCost.places, marks[1])}${costSince('free', agents.placeCost.free, marks[0])}${costSince('claims', agents.placeAgain.claimsCost, marks[2])}`.trim();
    pageOpens.add(
      () => ws.readyState === ws.OPEN,
      (queuedMs) => {
        try {
          clients.set(ws, user);
          const t0 = performance.now();
          // w6762: the CPU and the thread pool over this connect's handoff (connectTiming.ts), for the sent and ready lines.
          const cpuAtOpen = cpuSampler.sample();
          probePool((lag) => pageSockets.pool(ws, lag));
          const q = new URL(req.url ?? '/', 'http://x').searchParams;
          // w6336: a reconnecting page's parts it holds unchanged are left out (shared/pageParts.ts).
          // w6428: what placement cost within this build (free, places, claims), for the line's 'place' part.
          const marks = placeMarks();
          // w6763: a fresh load's rev and hashes come from the page's saved copy, taken only when it is this person's.
          const own = holdsOwnCopy(q.get('u'), user);
          const whole = appState(user, own ? q.get('have') : null, phases, placed);
          const place = `${placedCost} ${placeSince(marks)}`.trim();
          const tKeep = performance.now();
          const state = dropKeptParts(whole, own ? q.get('parts') : null, cachedWorkHash);
          const t1 = performance.now();
          phases.push(['kept', t1 - tKeep]);
          // w6382: a slow build is named function by function in the journal at the profile window's end (stallProfile.ts noteSpan).
          stallProfiler?.noteSpan('state build', t1 - t0);
          const first = JSON.stringify({ type: 'state', state } satisfies ServerEvent);
          const built = performance.now() - t0;
          firstStateUntil.set(ws, Date.now() + FIRST_STATE_GRACE_MS);
          // w5861: the log says how long the first state took to build and to hand to the network (on a slow path the last
          // of it waits for the page to take what came before), so a slow open shows where its seconds went.
          const deflate = first.length >= PAGE_DEFLATE_THRESHOLD ? timeNextDeflate(ws) : {};
          ws.send(first, () => {
            const sentPerf = performance.now();
            pageSockets.cpu(ws, cpuSampler.between(cpuAtOpen, cpuSampler.sample()));
            pageSockets.sent(ws, sentPerf - t0, sentPerf);
          });
          pageSockets.opened(ws, user, req, { ms: placedMs + built, bytes: first.length, sessions: state.sessions.length, delta: !!state.sessionsDelta, buildMs: placedMs + t1 - t0, jsonMs: built - (t1 - t0), kept: state.partsKept, checked: pageSessionsCache.checked, work: state.workDelta ? { sent: state.work?.length ?? 0, of: state.workDelta.ids?.length ?? whole.work?.length ?? 0 } : undefined, phases, place, queuedMs }, { arrivedAt, deflate });
          if (Date.now() - lastSizesAt >= 3_600_000) {
            lastSizesAt = Date.now();
            setImmediate(() => console.log(`page state sizes: ${stateSizes(state)}`));
          }
        } catch (e) {
          ws.close(1011, 'state build failed');
          throw e;
        }
      },
      (queuedMs) => console.log(`page socket closed before its first state: ${user}, after ${Math.round(queuedMs)}ms queued (${pageOpens.size} queued)`),
      [
        ...(pageCachesWarm ? [] : warmPageCaches(user)),
        () => {
          const t0 = performance.now();
          const marks = placeMarks();
          placed = pagePlaced(phases);
          placedCost = placeSince(marks);
          placedMs = performance.now() - t0;
          stallProfiler?.noteSpan('state build', placedMs);
        },
      ],
    );
  });
});

/** Returns how many bytes of the file it has handed to the socket so far. */
function sendStream(req: http.IncomingMessage, res: http.ServerResponse, f: StreamReply): () => number {
  let sent = 0;
  const headers = { 'content-type': f.type, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff', 'content-security-policy': FILE_CSP, ...(f.disposition ? { 'content-disposition': f.disposition } : {}) };
  const range = parseRange(req.headers.range, f.size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${f.size}` });
    res.end();
    return () => sent;
  }
  const { start, end } = range ?? { start: 0, end: f.size - 1 };
  res.writeHead(range ? 206 : 200, { ...headers, 'content-length': String(end - start + 1), ...(range ? { 'content-range': `bytes ${start}-${end}/${f.size}` } : {}) });
  if (f.size === 0) {
    res.end();
    return () => sent;
  }
  const stream = fs.createReadStream(f.path, { start, end });
  stream.on('error', () => res.destroy());
  stream.on('data', (c) => (sent += c.length));
  res.on('close', () => stream.destroy());
  stream.pipe(res);
  return () => sent;
}

// Sockets die silently (a laptop asleep, a phone suspending the tab, a NAT or proxy dropping an idle
// connection): no close ever arrives, so neither side would notice. Every SOCKET_PING_MS the server
// drops the sockets that answered neither of the last two protocol pings, and sends each page a 'ping' event it
// can see (browsers hide protocol pings), so a page that hears nothing knows to reconnect and refetch.
// w10772: a beat the event loop held up drops nobody (PageBeat): their answers are still unread.
const pageBeat = new PageBeat<WebSocket>(SOCKET_PING_MS);
setInterval(() => {
  const late = pageBeat.beat(clients.keys(), {
    ping: (c, sent) => c.ping(undefined, undefined, sent),
    spared: (c) => (firstStateUntil.get(c) ?? 0) > Date.now(),
    drop: (c) => {
      clients.delete(c);
      pageSockets.serverClosing(c, 'ping-timeout');
      c.terminate();
    },
  });
  if (late && clients.size) console.warn('pages: the ping round came late (the event loop was blocked); no page is dropped on it (w10772)');
  const waiting = pageBeat.waiting(clients.keys());
  if (waiting) console.warn(`pages: the last ping to ${waiting} of ${clients.size} page(s) has not left the portal yet (queued behind their messages); not judged on it (w10772)`);
  broadcast({ type: 'ping' });
}, SOCKET_PING_MS);

/**
 * The host status as one person's page gets it (w747): a Claude token pool banner (`person` set) only to the pool's own
 * person, so Ben never sees lothsahn's and lothsahn never sees Ben's; banners about the whole system (the dispatcher's
 * reserve, no `person`) go to everyone who is logged in, as before.
 */
function hostForUser(h: HostStatus, user: string): HostStatus {
  if (!h.tokenWarnings) return h;
  return { ...h, tokenWarnings: warningsForUser(h.tokenWarnings, user, auth.userInfo(user)?.role === 'owner') };
}
/**
 * A machine as a page gets it (w2067): each sandbox carries list_sandboxes' FREE (Agents.sandboxFree), so the dashboard's
 * "1/3 sandboxes" counts in use as the agents' tools do and never works it out a second way.
 */
function machineView(m: Machine): Machine {
  const { removedSessions: _, ...own } = m;
  // w11762: on a project's page the disk is cleaned by the computer's main daemon, so its pass shows, never the project daemon's old one.
  const main = machines.mainDaemon?.(m.id);
  const { lastCleanup: _own, ...rest } = own;
  const shown: typeof own = main || machines.isChildManaged(m.id) ? { ...rest, ...(main?.cleanup ? { lastCleanup: main.cleanup } : {}) } : own;
  if (!m.sandboxes?.length) return { ...shown, sessionIds: agentsAtWork(m).machine };
  // w6381: one claims pass for the machine's sandboxes (Agents.sandboxesFree), not one per sandbox.
  const free = agents.sandboxesFree(m.id, m.sandboxes);
  const at = agentsAtWork(m);
  return { ...shown, sandboxes: m.sandboxes.map((sb, i) => ({ ...sb, free: free[i], sessionIds: at.sandboxes[i] })), sessionIds: at.machine };
}
/**
 * w6993 (lothsahn: "Isn't this a bunch of data the portal tracks and sends that can slow things down?"): a machine and each
 * of its sandboxes name only their agents at work (Agents.agentIdsAtWork), not every agent they ever ran; a sandbox's page
 * fetches its whole history (GET /api/machines/<id>/sandboxes/<sb>/sessions), and transcripts keep every session.
 */
function agentsAtWork(m: Machine): { sandboxes: string[][]; machine: string[] } {
  const atWork = (id: string) => {
    const s = store.sessions.get(id);
    return !!s && (s.kind === 'standing' || agents.agentAtWork(s, false));
  };
  // w7668: one placement pass for every sandbox of the machine (each agentIdsAtWork alone is a pass of its own).
  // w7787: and for the machine's own list too (atWork > agentAtWork read places once per session outside it).
  return agents.withPlacesOnce(() => {
    const sandboxes = (m.sandboxes ?? []).map((sb) => agents.agentIdsAtWork(sb));
    const placed = new Set(sandboxes.flat());
    const inSandbox = new Set((m.sandboxes ?? []).flatMap((sb) => sb.sessionIds));
    return { sandboxes, machine: m.sessionIds.filter((id) => placed.has(id) || (!inSandbox.has(id) && atWork(id))) };
  });
}
const atWorkKey = (a: { sandboxes: string[][]; machine: string[] }) => `${a.sandboxes.map((x) => x.join('+')).join(',')};${a.machine.join('+')}`;
/** w6993: the agents at work each machine was last sent with (broadcast), so a session's change re-sends only a moved one. */
const atWorkSent = new Map<string, string>();
/**
 * What makes a sandbox free changes without a machine event (a worker's turn ends, a claim lapses, a bench lock goes):
 * every few seconds a machine whose FREE set or agents at work moved is sent again (w2067, w6993).
 */
const freeSent = new Map<string, string>();
// w6993: and whose agents at work moved (machineView names only those): an agent that starts working again, or one that
// finishes, changes no machine record, so without this the page kept the list it got last.
const freeKey = (v: Machine) => `${(v.sandboxes ?? []).map((sb) => `${sb.id}:${sb.free ? 1 : 0}:${sb.sessionIds.join('+')}`).join(',')};${v.sessionIds.join('+')}`;
setInterval(() => {
  // w6381: every machine's FREE read in one claims memo, then the moved ones sent (each send builds its own view).
  // w7668: and in one placement pass, not one per sandbox of every machine.
  const moved = agents.withPlacesOnce(() => agents.placeAgain.withClaimsMemo(() => machines.list().filter((m) => freeSent.get(m.id) !== freeKey(machineView(m)))));
  for (const m of moved) emit({ type: 'machine', machine: m });
}, 5_000).unref();
/** Sends a page one message, or drops the page when too much is already queued for it (w10825): it reconnects and refetches. */
function sendToPage(c: WebSocket, data: string) {
  if (c.bufferedAmount > PAGE_BACKLOG_BYTES) {
    console.warn(`pages: dropped a page ${Math.round(c.bufferedAmount / 1024 / 1024)} MB behind (w10825)`);
    clients.delete(c);
    pageSockets.serverClosing(c, 'backlog');
    c.terminate();
    return;
  }
  c.send(data);
}
// w10983: each machine's newest view, once, one machine per turn of the event loop, not inside the change that moved it.
const machineSends = new MachineSends((m) => {
  const machine = machineView(m);
  freeSent.set(machine.id, freeKey(machine));
  atWorkSent.set(machine.id, atWorkKey({ sandboxes: (machine.sandboxes ?? []).map((sb) => sb.sessionIds), machine: machine.sessionIds }));
  toPages({ type: 'machine', machine });
});
function broadcast(e: ServerEvent) {
  if (e.type === 'machine') return machineSends.add(e.machine);
  if (e.type === 'machine_removed') machineSends.drop(e.id);
  toPages(e);
}
function toPages(e: ServerEvent) {
  // w8913 S4: a machine with other projects' agents on it shows them to each person as they may see them (othersFor).
  if (e.type === 'machine_stats' && e.stats && machines.occupancy.listOn(e.id, Date.now()).length) {
    for (const [c, user] of clients) if (c.readyState === c.OPEN) sendToPage(c, JSON.stringify({ ...e, stats: statsForUser(e.id, e.stats, user) } satisfies ServerEvent));
    return;
  }
  if (e.type === 'host') {
    for (const [c, user] of clients) if (c.readyState === c.OPEN) sendToPage(c, JSON.stringify({ ...e, host: hostForUser(e.host, user) } satisfies ServerEvent));
    return;
  }
  if (e.type === 'provider') {
    const provider = JSON.stringify(e);
    for (const [c, user] of clients) if (c.readyState === c.OPEN && providers.visibleTo(user)) sendToPage(c, provider);
    return;
  }
  const data = JSON.stringify(e.type === 'work' ? ({ ...e, item: pageWork(e.item) } satisfies ServerEvent) : e);
  // A notice for some people only reaches their pages (docs/orchestrators.md: no interruptions).
  const only = e.type === 'notify' && e.users ? new Set(e.users.map((u) => u.toLowerCase())) : undefined;
  for (const [c, user] of clients) if (c.readyState === c.OPEN && (!only || only.has(user.toLowerCase()))) sendToPage(c, data);
}
bus.on('event', broadcast);
// w6993: a session's change can move its machine's agents at work (a new worker's first turn starts, a turn ends with its
// work over): its machine goes again at once when it moved, not on the next 5 s pass.
// w7787: once per machine for the session changes of the last AT_WORK_COALESCE_MS, in one placement pass: a daemon's
// reconnect saves every session it runs, and each save worked out the machine's agents at work again (atWork, live,
// holdsItsPlace for each of its agents), a 4.5 s block at 20:35:34Z on 2026-12-02 (onMessage > emit > this listener).
const AT_WORK_COALESCE_MS = 100;
const atWorkDue = new Set<string>();
const sendAtWorkMoved = () => {
  const due = [...atWorkDue];
  atWorkDue.clear();
  const moved = agents.withPlacesOnce(() =>
    agents.placeAgain.withClaimsMemo(() => due.flatMap((id) => store.machines.get(id) ?? []).filter((m) => atWorkSent.get(m.id) !== atWorkKey(agentsAtWork(m)))),
  );
  for (const m of moved) emit({ type: 'machine', machine: m });
};
bus.on('event', (e: ServerEvent) => {
  if (e.type !== 'session' || !e.session.machineId) return;
  if (!atWorkDue.size) setTimeout(sendAtWorkMoved, AT_WORK_COALESCE_MS).unref();
  atWorkDue.add(e.session.machineId);
});
bus.on('event', (e: ServerEvent) => {
  if (e.type === 'session_removed') void liveHub.sessionGone(e.id);
});
// The images an agent's message shows are copied into the transcript's store as it arrives (server/inlineImages.ts).
bus.on('event', (e: ServerEvent) => {
  if (e.type !== 'transcript' || e.event.kind !== 'assistant' || e.event.images) return;
  const { sessionId, event } = e;
  void keepMessageImages(store, sessionId, event, (file) => readImageIn(sessionImageRoots(sessionId, file), file)).catch(() => undefined);
});

setInterval(() => {
  try {
    agents.standing.tick();
  } catch (e) {
    console.error('standing agents tick:', e);
  }
}, 10_000);
async function refreshSystem() {
  try {
    lastSystem = await systemStats(cfg);
    broadcast({ type: 'system', system: lastSystem });
  } catch (e) {
    console.error('system stats:', e);
  }
}
void refreshSystem();
setInterval(refreshSystem, 5000);

wss.on('error', (e) => console.warn('websocket server error:', e.message));
server.on('clientError', (_e, socket) => socket.destroy());
// Idle connections outlast Tailscale serve's (90 s), so the portal never closes one under a request it sent: a POST
// written as the portal closed one was reset, and the proxy answered 502 (w7098, server/httpKeepAlive.ts).
keepIdleConnections(server);
// Failing to listen (port taken) is fatal, not something to "keep running" through: exit, and let
// the supervisor retry, instead of idling as a server that serves nothing.
server.on('error', (e) => {
  console.error('server error, exiting:', e);
  process.exit(1);
});

// Last line of defence: one bad request or a transient file lock must not take down every running
// agent. Log it loudly and keep serving.
process.on('uncaughtException', (e) => console.error('UNCAUGHT (kept running):', e));
process.on('unhandledRejection', (e) => console.error('UNHANDLED REJECTION (kept running):', e));

if (cfg.hostWarning) console.warn(cfg.hostWarning);
server.listen(cfg.port, cfg.host, () => {
  logMemory((line) => console.log(line));
  // Port 0 (a test's, w1095): the one the OS gave, for this line, which the test reads, and every later use of cfg.port.
  cfg.port = (server.address() as { port: number }).port;
  console.log(`FF Factory ${formatVersion(appVersion())} on http://${cfg.host}:${cfg.port} — base clone ${cfg.repo.basePath}; sandboxes are the machines' (w510)`);
  // w8913 (§4.8): what a cell left to the hub, in one line (server/cellProxy.test.ts reads it).
  if (cfg.cellMode) console.log(`cell mode (${cfg.cellMode.project}): off: ${[...offInCell, 'logins, passwords, API keys and device approval'].join('; ')}`);
});

let stopping = false;
/**
 * Stop the server cleanly: record which sessions to resume (data/resume.json), stop the agent
 * processes, save state, exit. For request_app_update also leave data/update.request, so the
 * supervisor updates before starting the next server.
 */
function stopServer(req: RestartRequest, drained: ReadonlySet<string> = new Set()) {
  if (stopping) return;
  stopping = true;
  if (!isDryRun) deployNotice.stopping();
  console.log(`stopping (${req.reason}): stopping the portal's agent processes (the machines' agents and editors are their daemons')`);
  try {
    const f = agents.resumeFile(req, drained, bootHead);
    writeResumeFile(cfg.dataDir, f);
    console.log(`recorded ${f.sessions.length} session(s) to resume: ${f.sessions.map((e) => `${e.id} (${e.why})`).join(', ') || 'none'}`);
  } catch (e) {
    console.error('could not write data/resume.json:', e);
  }
  if (req.update && !req.hold) fs.writeFileSync(path.join(cfg.dataDir, 'update.request'), new Date().toISOString());
  // The supervisor has it now (or it was not an update): nothing left to retry after a crash.
  clearPendingRestart(cfg.dataDir);
  // Backlog step 2 (config machines.keepAgentsOnRestart, docs/beast-machine.md): the daemons' agents carry on.
  sessions.stopAll((s) => !survivesRestart(s, keepDaemonAgents()));
  voice.unload('server stopping');
  providers.close();
  max.close();
  intake.close();
  bugThreads.close();
  ledgerSweep.close();
  blockerWatch.close();
  masterBatch.close();
  scheduledRuns.close();
  ffuPostMerge.close();
  batchReverts.close();
  testHistoryCi.close();
  ciMetricsCollector.close();
  ciMetricsDaily.close();
  gateTuning.close();
  agents.rollout.close();
  // w9264: close open page sockets with 1012 (Service Restart) so browsers reset backoff and reconnect fast after deploy.
  closePageSocketsForRestart();
  store.flush();
  flushSessionRevs();
  spend.flush();
  usage.flush();
  fileWrites.settleSync();
  process.exit(0);
}

function closePageSocketsForRestart() {
  for (const ws of wss.clients) {
    try {
      pageSockets.serverClosing(ws, 'restart');
      ws.close(1012, 'portal restarting');
    } catch {
      // Already closing.
    }
  }
}

// The user's Claude plan usage (server/usage.ts): polled at startup, then every config usagePollMinutes (default 15).
// Every account in use: this host's login and token here, each Mac's own login reported by its daemon.
let poolPassDone = false;
const usage = new UsageTracker(cfg, () => {
  if (usage.usage) broadcast({ type: 'usage', usage: usage.usage });
  broadcast({ type: 'accounts', accounts: accountsNow() });
  // w8685: usage gates a pool switch left behind before this start (set_pool "self" on 2026-12-06 left about 40) go quietly,
  // once, at the first usage reading (the pools cannot be read before it: gatePoolsRaw needs this tracker): nothing is started,
  // and the dispatcher is told the list.
  if (!poolPassDone) {
    poolPassDone = true;
    try {
      agents.orchestrators.poolChanged(undefined, { quiet: true });
    } catch (e) {
      console.error(`pool change (w8685): the pass at start failed: ${(e as Error).message}`);
    }
  }
  // w1126, w1129: each reading may free a held pool: its usage gates are looked at, and its waiting messages tried, at once (w11141: once for readings that come together).
  blockerWatch.kick();
  sessions.drainSoon();
  // w10805: hub pushes updated usage/marks/refusals to all cells immediately so changes propagate in < 15 s.
  if (cellProxy) void cellProxy.pushAll();
});
// The vault's Claude tokens (docs/vault.md) are the ones polled: every Claude process runs on one (w1078).
usage.personTokens = () => vault.claudeTokens();
// w10805: on a cell with an active hub lease, skip independent Anthropic polling for hub-managed (`fromHub`) tokens.
if (cellAccountBroker) {
  usage.skipPollKey = (key) => !!cellAccountBroker.isLeaseActive() && vault.list().some((e) => e.kind === 'claude' && !!e.fromHub && `token:${e.fingerprint}` === key);
}
if (cellProxy) {
  agents.onPrefsChanged = () => void cellProxy.pushAll();
  agents.poolWhere = MAIN_PORTAL;
}
if (poolAsks) agents.askMainPool = (a) => poolAsks.ask(a);
/** Recent reasons a run did not get what the vault should give it (a fallback, an entry that would not open), newest last. */
const vaultProblems: { at: string; line: string }[] = [];
/** Live sessions whose process started on this credential key, not counting `except` (the asking session's own). */
const liveOnKey = (key: string, except?: string) => liveOnAccount(store.nonStoppedSessions.values(), key, except, vault.keyNow());
/** w6381, w10805: liveOn by fingerprint including cross-cell occupancy from hub broker. */
const liveOnNow = () => {
  let count: ((key: string, except?: string) => number) | undefined;
  return (fp: string, except?: string) =>
    (count ??= liveCounter(store.nonStoppedSessions.values(), vault.keyNow()))(`token:${fp}`, except) +
    (cellAccountBroker?.otherClaudeLive(fp) ?? hubOccupancy?.cellsClaudeLive(`token:${fp}`) ?? 0);
};
/** Whether a vault Claude token is the dispatcher's pinned one (w971, w996), and for whom its reserve is kept. */
function reservedFor(fingerprint: string): string | undefined {
  const c = reservedCredentials(cfg).find((x) => x.key === `token:${fingerprint}`);
  return c ? (c.role === 'dispatcher' ? 'the dispatcher' : 'its own roles') : undefined;
}
/** One loud notice per person, machine and day for a run that found no usable vault GitHub token (w1031). */
const noGithubToken = new Set<string>();
// The retired token file (w1078), deleted once this release has verified and the dispatcher runs on a vault token: checked
// every minute until then, and told once. Not in a dry run (its files are another portal's).
if (!isDryRun) {
  let said = '';
  const retire = setInterval(() => {
    const vaultKeys = new Set(vault.claudeTokens().map((v) => `token:${v.fingerprint}`));
    const pinned = pinnedDispatcherEntry(cfg);
    const dispatcherOnVault = (pinned === undefined || !!vault.claudeByName(pinned)) && [...store.sessions.values()].some((s) => s.kind === 'orchestrator' && s.orchestratorRole === 'dispatcher' && !!s.account && vaultKeys.has(vault.currentKey(s.account)));
    try {
      const r = retireOldTokenFile({ configFile: configPath(), secretsDir: secretsDirOf(configPath()), dataDir: cfg.dataDir, sha: appVersion().sha, dispatcherOnVault });
      if (r.deleted) console.warn(`config: deleted the retired Claude token file ${r.deleted} (w1078): the deploy verified and the dispatcher runs on a vault token`);
      if (!r.waiting) clearInterval(retire);
      else if (r.waiting !== said) console.log(`config: the retired Claude token file waits to be deleted: ${(said = r.waiting)} (w1078)`);
    } catch (e) {
      console.warn(`config: could not delete the retired Claude token file (w1078): ${(e as Error).message}`);
    }
  }, 60_000);
  retire.unref?.();
}
/** w11810: the hold of this project's own limit on an account by its entry name here, or undefined. */
function projectHold(kind: 'claude' | 'antigravity', name: string): { why: string; until?: string } | undefined {
  if (projectLimits ? !projectLimits.any() : !cellAccountBroker?.hasLimits()) return undefined;
  const e = vault.list().find((x) => x.kind === kind && x.name.toLowerCase() === name.toLowerCase());
  return e && entryHold(e);
}
function entryHold(e: ReturnType<typeof vault.list>[number]): { why: string; until?: string } | undefined {
  if (projectLimits) return limitHolds(projectLimits.state(MAIN_WORK, e.id), Date.now());
  return e.fromHub ? cellAccountBroker?.limitHeld(e.kind === 'claude' ? `token:${e.fingerprint}` : e.name) : undefined;
}
/** The pool limits with this project's own holds (w11810): what every pick and every move is judged by. */
function limitsNow(): PoolLimits {
  const base = cappedLimits();
  if (projectLimits ? !projectLimits.any() : !cellAccountBroker?.hasLimits()) return base;
  const holds: Record<string, { why: string; until?: string }> = {};
  for (const e of vault.list()) {
    const h = e.kind === 'claude' ? entryHold(e) : undefined;
    if (h) holds[e.name] = h;
  }
  return Object.keys(holds).length ? { ...base, holds } : base;
}
/** The pool's limits with each token's weekly cap in effect: in a project, the lower of its own and the main portal's (w11814). */
function cappedLimits(): PoolLimits {
  const own = poolLimits(cfg);
  return cellAccountBroker ? withMainCaps(own, mainCapsByName(cellAccountBroker.state(), vault.list())) : own;
}
/** w10805: authoritative agyCap hold check — uses hub-pushed cap state on a cell while lease is active, else local agyCap. */
const effectiveAgyHeld = (name: string): { why: string; until?: string } | undefined => {
  const c = cellAccountBroker?.agyCapOf(name);
  const cap = c ? (c.held ? { why: c.why ?? c.line, ...(c.until ? { until: c.until } : {}) } : undefined) : agyCap.held(name);
  return bothHolds(cap, projectHold('antigravity', name));
};
const effectiveAgyCapPercent = (name: string): number => {
  const c = cellAccountBroker?.agyCapOf(name);
  if (c) return c.capped ? c.capPercent : 100;
  const st = agyCap.state(name);
  return st.capped ? st.capPercent : 100;
};
projectLimits?.refresh();
// w11810: decided again every half minute; a project held or let go reaches its portal and its waiting work at once.
if (projectLimits)
  setInterval(() => {
    try {
      if (!projectLimits.refresh()) return;
      void cellProxy?.pushAll();
      if (!isDryRun) agents.applyAccountConfig('a project limit was reached or cleared');
    } catch (e) {
      console.warn(`w11810: the project limits could not be checked: ${(e as Error).message}`);
    }
  }, 30_000).unref();
setVaultContext({
  vault,
  usageOf: (fp) => usage.usageOf(`token:${fp}`),
  liveOn: (fp, except) => liveOnKey(`token:${fp}`, except) + (cellAccountBroker?.otherClaudeLive(fp) ?? hubOccupancy?.cellsClaudeLive(`token:${fp}`) ?? 0),
  liveOnNow,
  limits: limitsNow,
  reservedFor,
  payer: () => identity.systemPayer().userId,
  poolOf: (person) => agents.poolOf(person),
  providerOf: (role) => agentProviderFor(cfg, role),
  agyPath: () => portalAgy,
  // w9100: an agy run that names no model takes the first Gemini model of its person's Workers list (else agy's default).
  agyModelFor: (person) => firstOfEngine(storedModelTiers(agents.modelLists(), person, 'worker'), 'agy'),
  // w9491, w10805: the weekly Gemini cap, hub-authoritative on cells while lease is active.
  agyHeld: effectiveAgyHeld,
  limitHeld: (name) => projectHold('claude', name),
  // w10804, w10805: quota, health-check failure, and effective cap percent for multi-account Google ranking (pickAgyPool).
  agyInfo: (name) => {
    const h = agyAccounts.list().find((x) => x.name === name);
    return {
      ...(h?.quota ? { quota: h.quota } : {}),
      ...(h?.checkedAt && !h.ok ? { unhealthy: { why: h.error ?? 'Antigravity CLI check failed' } } : {}),
      capPercent: effectiveAgyCapPercent(name),
    };
  },
  agyLiveOn: (fp, except) => {
    const local = liveOnKey(`agy:${fp}`, except) + liveOnKey(`account agy:${fp}`, except);
    const name = agyAccounts.signInOf(`agy:${fp}`)?.name ?? vault.list().find((e) => e.kind === 'antigravity' && e.fingerprint === fp)?.name;
    const remote = name ? (cellAccountBroker?.otherAgyLive(name) ?? hubOccupancy?.cellsAgyLive(name) ?? 0) : 0;
    return local + remote;
  },
  dispatcherOn: () => dispatcherAccount(),
  githubUsable: github.usable,
  githubCanReach: (person, repo) => github.canReachRepo(person, repo),
  githubIdentity: (person) => github.identityFor(person),
  onGithubUse: (e, what) => github.noteUse(e, what),
  onGithubMissing: (person, machineId, what) => {
    const key = `${person ?? '-'}@${machineId}@${new Date().toISOString().slice(0, 10)}`;
    if (noGithubToken.has(key)) return;
    noGithubToken.add(key);
    hostNotice(`No GitHub token for ${person ?? 'a run with no person'}`, `${what} on ${machineId} found no usable vault GitHub token for ${person ?? 'its person'}, so ${githubVaultOnly(cfg, machineId) ? 'its git push and gh calls to GitHub are refused' : "until machines.githubVaultOnly is on, the computer's own gh login answers where it has one"} (w1031, w11633). Add or rotate vault-${person ?? '<person>'}-github (docs/vault.md section 13).`);
  },
  onProblem: (line) => {
    if (vaultProblems.at(-1)?.line !== line) console.warn(`vault: ${line}`);
    vaultProblems.push({ at: new Date().toISOString(), line });
    if (vaultProblems.length > 20) vaultProblems.shift();
  },
});
/**
 * The account a session ran on, for the meters: the vault token its process started on (w1078: every one is on a vault
 * token). A stopped one of this host's: the dispatcher's pinned token (w996), else the pool token it was handed last (w738).
 */
function sourceOf(s: SessionInfo): string {
  const stopped = !s.status || s.status === 'stopped' || s.status === 'error';
  const pinned = hostRoleOf(cfg, s) === 'dispatcher' ? pinnedDispatcherEntry(cfg) : undefined;
  if (pinned && stopped) {
    const got = vault.claudeByName(pinned);
    if (got) return `token:${got.entry.fingerprint}`;
  }
  if (stopped && s.kind !== 'worker' && !s.machineId) {
    const fp = vault.lastPickOf(s.id);
    if (fp) return `token:${fp}`;
  }
  return sessionSource(s);
}
/** Whose accounts a session's next process runs on: the person of the requests it has in hand, else its own requester. */
const personOfSession = (s: SessionInfo): string | undefined => agents.orchestrators.sessionPersonOf(s.id) ?? s.requestedBy?.userId;
/** Whether the Claude account a session ran on has room again (no meter at 90% or more), or undefined when unknown (the ledger cleanup, before it resumes a worker a limit cut off). */
function limitsClearFor(s: SessionInfo): boolean | undefined {
  // w1375: a resume starts on the pool's pick, never on the account that hit its limit, so what matters is whether its person's pool
  // can serve a worker now (the rule a new job gets, retired and used-up accounts skipped), not that one account's meters.
  const person = personOfSession(s);
  // w1717: the pool the person's setting picks, their own unless they chose another's.
  // w10805: with the accounts shared with every member, so someone with no account of their own is judged by those.
  const pool = person ? personPool(person) : [];
  // w11701: of those, only the ones granted to its role and machine, or it would be resumed only to be held again.
  if (person && pool.length) return personPool(person, { role: s.kind === 'standing' ? 'standing' : 'workers', machineId: s.machineId }).some((t) => t.priority);
  const source = sourceOf(s);
  const u = accountsNow().find((a) => a.sources.includes(source))?.usage;
  if (!u?.available) return undefined;
  return [u.weekly, u.session, ...u.models].filter((m): m is NonNullable<typeof m> => !!m).every((m) => m.percent < 90);
}
/** Every person's pool as a usage gate reads it (server/usageGate.ts). */
function gatePoolsRaw() {
  return vault.pools({ usageOf: (fp) => usage.usageOf(`token:${fp}`), liveOn: liveOnNow(), limits: limitsNow, reservedFor });
}
/** w10805: the Claude accounts `person`'s work may run on now: their pool setting's, with those shared with every member; with `on`, those granted to that role and machine. */
function personPool(person: string, on?: { role: 'workers' | 'standing'; machineId?: string }) {
  return vault.claudePoolFor(person, { on, poolPref: agents.poolOf(person), usageOf: (fp) => usage.usageOf(`token:${fp}`), liveOn: liveOnNow(), limits: limitsNow, reservedFor });
}
const gateToken = (t: { entry: { name: string; last4: string }; priority: boolean; view: PoolView }): GatePoolToken => ({ name: t.entry.name, last4: t.entry.last4, priority: t.priority, view: t.view });
/** What a usage gate asks (server/usageGate.ts): the pools by owner, the waiting person's own choice of accounts (w11701), the other providers. */
const gateFacts: GateFacts = {
  pools: () => [...gatePoolsRaw()].map(([person, list]): [string, GatePoolToken[]] => [person, list.map(gateToken)]),
  personPool: (person, machineId) => personPool(person, { role: 'workers', machineId }).map(gateToken),
  offered: (person) => personPool(person).map(gateToken),
  otherProvider: (person, o) => agents.otherProviderHasRoom('claude', person, o),
};
/**
 * What a usage gate's ref names (w1126): a vault pool (its token's label and when its hold lifts, server/usageGate.ts), else an
 * account by its email, label or id; undefined for nothing, so decide_work refuses a gate that could never clear. The hold's
 * end is that of the accounts `who`'s work may use (w11701), the owner's pool's with no person.
 */
function usageRefOf(ref: string, who?: GateWho): { ref: string; until?: string } | undefined {
  const p = gatePool(ref, who, gateFacts);
  if (p) return { ref: p.ref, ...(p.until ? { until: p.until } : {}) };
  const n = ref.trim().toLowerCase();
  return accountsNow().some((a) => [a.id, a.label, a.email ?? ''].some((x) => x.toLowerCase() === n)) ? { ref: ref.trim() } : undefined;
}
/** Whether the Claude account named by its email, label or id has room again (w643: a usage blocker), or undefined when unknown. */
function accountClear(name: string): boolean | undefined {
  const n = name.trim().toLowerCase();
  const u = accountsNow().find((a) => [a.id, a.label, a.email ?? ''].some((x) => x.toLowerCase() === n))?.usage;
  if (!u?.available) return undefined;
  return [u.weekly, u.session, ...u.models].filter((m): m is NonNullable<typeof m> => !!m).every((m) => m.percent < 90);
}
/**
 * w9097: open pages get the Antigravity sign-ins again whenever what they show moved (a check finished, a sign-in came or
 * went, an agent started or stopped on one), as the Claude accounts' `accounts` event; the same list as AppState.antigravity.
 */
let antigravitySent = '';
function pushAntigravity() {
  const antigravity = agyAccounts.plans(sessionSources());
  const key = JSON.stringify(antigravity);
  if (key === antigravitySent) return;
  antigravitySent = key;
  broadcast({ type: 'antigravity', antigravity });
}
/** w10825: per-work-item hash cache for page reconnects (dropKeptParts), invalidated whenever Store.workItemRevs or updatedAt moves. */
const workHashCache = new Map<string, { rev: number; updatedAt: string | undefined; hash: string }>();
function cachedWorkHash(w: WorkItem): string {
  const rev = store.workItemRevs.get(w.id) ?? 0;
  const had = workHashCache.get(w.id);
  if (had && had.rev === rev && had.updatedAt === w.updatedAt) return had.hash;
  const hash = hashOf(w);
  if (workHashCache.size > 20_000) workHashCache.clear();
  workHashCache.set(w.id, { rev, updatedAt: w.updatedAt, hash });
  return hash;
}

/** w10825: incrementally maintained sessionSources list (updated on session / session_removed events) so page connects and pushes skip scanning ~15k sessions. */
let sessionSourcesMap: Map<string, { id: string; source: string; live: boolean }> | undefined;
let sessionSourcesArr: { id: string; source: string; live: boolean }[] | undefined;
function sessionSources() {
  if (!sessionSourcesMap) {
    sessionSourcesMap = new Map();
    for (const s of store.sessions.values()) sessionSourcesMap.set(s.id, { id: s.id, source: sourceOf(s), live: s.status !== 'stopped' && s.status !== 'error' });
  }
  if (!sessionSourcesArr) sessionSourcesArr = [...sessionSourcesMap.values()];
  return sessionSourcesArr;
}
function accountsNow() {
  // Every machine's runs are on vault tokens (w1078): no Mac login, no host token.
  const machineList = machines.list().map((m) => ({ id: m.id, usesToken: false, onVault: true }));
  // A vault token's pool state and score, for the accounts page (w971).
  const poolOf = new Map<string, NonNullable<AccountUsage['pool']>>();
  for (const [person, list] of vault.pools({ usageOf: (fp) => usage.usageOf(`token:${fp}`), liveOn: liveOnNow(), limits: limitsNow, reservedFor })) {
    for (const t of list) poolOf.set(`token:${t.entry.fingerprint}`, { person, state: t.view.state, text: poolLabel(t.view, t.priority) });
  }
  const built = buildAccounts(usage.effectiveEntries(), {
    hostName: os.hostname(),
    roles: shownRoles(cfg),
    vault: vault.claudeTokens().map((v) => ({ key: `token:${v.fingerprint}`, label: v.label, ...(v.email ? { email: v.email } : {}) })),
    machines: machineList,
    inUse: { hostLogin: false, hostToken: false, vault: true },
    sessions: sessionSources(),
  });
  return built.map((a) => {
    const pool = a.sources.map((k) => poolOf.get(k)).find((x) => !!x);
    return pool ? { ...a, pool } : a;
  });
}
// Which agents are on which account, and how many run now (the order), change with sessions and machines.
let accountShape = '';
let accountTimer: NodeJS.Timeout | undefined;
bus.on('event', (e: ServerEvent) => {
  if (!['session', 'session_removed', 'machine', 'machine_removed'].includes(e.type)) return;
  if (e.type === 'machine_removed') usage.forget(e.id);
  accountTimer ??= setTimeout(() => {
    accountTimer = undefined;
    pushAntigravity();
    const live = (s: { status: string }) => (s.status === 'stopped' || s.status === 'error' ? '' : '+');
    const shape = `${[...store.sessions.values()].map((s) => s.id + live(s) + (s.account ?? '')).join()}|${machines.list().map((m) => m.id).join()}|${JSON.stringify(cfg.claudeAccounts)}`;
    if (shape === accountShape) return;
    accountShape = shape;
    broadcast({ type: 'accounts', accounts: accountsNow() });
  }, 1000);
});
machines.onUsage = (id, account, u) => usage.report(id, account, u);
for (const s of sessions.sessions.values()) usage.recordCost(s.info.id, s.info.costUsd); // baselines
sessions.events.on('result', (s: { info: { id: string; costUsd: number } }) => usage.recordCost(s.info.id, s.info.costUsd));
// w8920: an ff-eval run's spend (machine/evalRuns.ts), a model eval a machine's daemon ran on a worker's own Claude login:
// charged to the worker's request like its own turns, and to the day's total.
machines.evalCost = (sessionId, msg) => {
  const usd = Number.isFinite(msg.usd) && msg.usd > 0 ? Math.min(msg.usd, 1000) : 0;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const models: Record<string, { in: number; out: number; cr: number; cw: number; usd: number }> = {};
  for (const [m, t] of Object.entries(msg.models ?? {}).slice(0, 8)) models[String(m).slice(0, 60)] = { in: n(t?.in), out: n(t?.out), cr: n(t?.cr), cw: n(t?.cw), usd: n(t?.usd) };
  const summed = Object.values(models).reduce((a, t) => a + t.usd, 0);
  // the per-model figures when they add up to the run's dollars, else the run's totals on one line
  const charged = Object.keys(models).length && Math.abs(summed - usd) < 0.01 ? models : { [String(Object.keys(msg.models ?? {})[0] ?? 'eval').slice(0, 60)]: { in: n(msg.tokens?.in), out: n(msg.tokens?.out), cr: n(msg.tokens?.cr), cw: n(msg.tokens?.cw), usd } };
  const at = new Date(Number.isFinite(msg.at) ? msg.at : Date.now()).toISOString();
  spend.recordExtra(sessionId, at, charged, `ff-eval ${String(msg.script).slice(0, 40)} ${String(msg.runId).slice(0, 40)}`);
  usage.recordExtra(usd);
  console.log(`ff-eval: ${sessionId} ran ${String(msg.script).slice(0, 40)} (run ${String(msg.runId).slice(0, 40)}): ${msg.calls} model call(s), $${usd.toFixed(2)}, charged to its request`);
};
// The SDK's rate_limit_event (the API's rate-limit headers on the session's own requests) raises its token's meter between polls (w739).
sessions.events.on('rateLimit', (s: { info: { account?: string } }, info: { rateLimitType?: string; utilization?: number; resetsAt?: number }) => {
  usage.noteRateLimit(s.info.account, info);
  if (cellAccountEvents && s.info.account?.startsWith('token:')) {
    cellAccountEvents.record({ kind: 'rateLimit', key: s.info.account, at: Date.now(), ...info });
  }
});
agents.usageLines = () => {
  // Numbers under one interval old are used as they are; older, a poll starts (docs/accounts.md, "How often").
  usage.ensureFresh();
  return [
    ...accountSetupLines(cfg, identity.systemPayer().userId, undefined, agents.dispatcherAccountWords()),
    ...(projectLimits?.lines() ?? cellAccountBroker?.limitLines() ?? []),
    ...mainCapLines(cappedLimits()),
    ...accountLines(accountsNow(), store.sessions, new Date()),
    ...agyPlanLines(agyAccounts.plans(sessionSources()), store.sessions, new Date()),
    ...(cellAccountBroker?.isLeaseActive()
      ? cellAccountBroker
          .allAgyStates()
          .filter((a) => a.cap?.line)
          .map((a) => `Gemini weekly cap (hub-authoritative): ${a.cap!.line}`)
      : agyCap.statusLines()),
  ];
};
// w8928: portal_action, a person's own orchestrator running one of the page's routes as that person (server/portalAct.ts):
// the same route table, the same checks as their click, in this process.
agents.portalAct = async (username, method, path, body) => {
  const url = new URL(path, 'http://portal-action.invalid');
  const req = syntheticRequest(method, url.pathname + url.search, body);
  auth.actAs(req, username);
  try {
    if (!auth.userInfo(username) && !openWithoutProject(username, url.pathname)) return { status: 403, body: { error: 'no access to this project' } };
    for (const [m, re, h] of routes) {
      const hit = req.method === m ? re.exec(url.pathname) : null;
      if (!hit) continue;
      const out = await h(req, hit.slice(1), url);
      if (out instanceof StreamReply || out instanceof FileReply) return { status: 200, body: { note: 'a file or a stream: open it in the portal' } };
      return { status: 200, body: out };
    }
    return { status: 404, body: { error: 'no such endpoint' } };
  } catch (e) {
    const status = e instanceof HttpError || e instanceof AttachmentError || e instanceof DispatcherChatRefused ? e.status : /^no (sandbox|session|standing agent|delegation|machine)/.test((e as Error).message) ? 404 : 400;
    return { status, body: { error: (e as Error).message } };
  }
};
agents.portalActConsts = { PROJECT_PATH, DEVICE_DECISION_PATH };
// w8936: ask_project, at the hub only: a person's orchestrator here asks their own orchestrator in one of their cells.
if (cellProxy) {
  const proxy = cellProxy;
  const asks = new ProjectAsks({
    dataDir: cfg.dataDir,
    tabs: (u) => projects.tabsFor(auth, u),
    call: async (project, p, body) => {
      const cell = projects.cellOf(project);
      return cell ? proxy.call(cell, 'POST', p, body, true) : { status: 0, body: 'no cell' };
    },
    send: (session, text) => {
      try {
        sessions.send(session, text, 'system');
      } catch (e) {
        console.warn(`w8936: could not hand a project answer to ${session}: ${(e as Error).message}`);
      }
    },
    log: (line) => console.log(line),
  });
  agents.askProject = (a) => asks.ask(a);
  // w9008: route_to_project, at the hub only: route one or more parts of a person's message from their master
  // ("All projects") orchestrator to the same person's own orchestrator in target project(s).
  const routes = new ProjectRoutes({
    dataDir: cfg.dataDir,
    tabs: (u) => projects.tabsFor(auth, u),
    call: async (project, p, body) => {
      const cell = projects.cellOf(project);
      return cell ? proxy.call(cell, 'POST', p, body, true) : { status: 0, body: 'no cell' };
    },
    signPersonWords: (project, a) => {
      try {
        return signPersonWordsProof(cellSecret(secretsDirOf(configPath()), project), { project, ...a });
      } catch {
        return undefined;
      }
    },
    signWrote: (project, a) => {
      try {
        return signWrote(cellSecret(secretsDirOf(configPath()), project), { project, ...a });
      } catch {
        return undefined;
      }
    },
    localRoute: (a) => {
      const me = auth.userInfo(a.person);
      if (!me) return { status: 403, body: { error: 'that person holds no grant to this project' } };
      agents.orchestrators.deliverRouted(me, a, !!a.personWordsVerified, a.wrote);
      return { status: 200, body: { ok: true } };
    },
    localReply: (a) => {
      const me = auth.userInfo(a.person);
      const mine = me && agents.orchestrators.personalOf(me.userId, false);
      if (!mine) return { done: false, text: '', missing: true };
      return routeReplyRead((n) => store.readTranscript(mine.info.id, n), CHAT_TAIL, { id: a.id }, routesGone);
    },
    localReplySeq: (a) => {
      const me = auth.userInfo(a.person);
      const mine = me && agents.orchestrators.personalOf(me.userId, false);
      if (!mine) return undefined;
      return routeReplyRead((n) => store.readTranscript(mine.info.id, n), CHAT_TAIL, { id: a.id }, routesGone).seq;
    },
    localFollowUp: (a) => {
      const me = auth.userInfo(a.person);
      const mine = me && agents.orchestrators.personalOf(me.userId, false);
      if (!mine) return { done: false, text: '' };
      return routeFollowUpTo(store.readTranscript(mine.info.id, CHAT_TAIL), a.id, a.afterSeq);
    },
    send: (session, text) => {
      try {
        sessions.send(session, text, 'system');
      } catch (e) {
        console.warn(`w9008: could not hand a routed reply to ${session}: ${(e as Error).message}`);
      }
    },
    log: (line) => console.log(line),
  });
  agents.routeToProject = (a) => routes.route(a);
  // w10760: hub-side forwarder for ops_worker machine_update targeting a project cell's worker-root machine.
  const hubCellMachineUpdates = new HubCellMachineUpdates({
    hasCell: (project) => !!projects.cellOf(project),
    call: async (project, p, body) => {
      const cell = projects.cellOf(project);
      return cell ? proxy.call(cell, 'POST', p, body, true) : { status: 0, body: 'no cell' };
    },
    tell: (person, text, callerSessionId) => {
      const fallbackPortal = auth.ownsPortal(person.userId) || isPortalOnlyHub(cfg);
      const target = agents.orchestrators.callbackTargetFor(person, callerSessionId, fallbackPortal);
      try {
        sessions.send(target.info.id, text, 'system', undefined, { requestedBy: person });
      } catch (e) {
        console.warn(`w10760: could not deliver cell machine update report to ${target.info.id}: ${(e as Error).message}`);
      }
    },
    log: (line) => console.log(line),
  });
  agents.cellMachineUpdate = (o) => hubCellMachineUpdates.start(o);
  // w10801: trigger immediate on-demand cell updates as soon as a hub deploy verifies (eliminates stableMinutes + poll stalls).
  agents.onPortalVerified = (sha) => {
    void proxy.triggerAllCellUpdates({ sha, immediate: true });
    // w11189: the cells on the hub's own release have no updater: fff-update restarts them; read that they came along.
    void proxy.confirmHubReleaseCells(sha);
  };
  // w10694: project-orchestrator -> master-orchestrator direct messaging (hub side: cell poll + local built-in hub).
  const masterInbox = new MasterInbox({
    dataDir: cfg.dataDir,
    tabs: (u) => projects.tabsFor(auth, u),
    holdsPortal: (u) => agents.orchestrators.holdsPortal(u),
    displayName: (u) => auth.userInfo(u)?.displayName,
    sendToMaster: (username, text) => {
      const me = auth.userInfo(username);
      if (!me) throw new Error('unknown user');
      const master = agents.orchestrators.personalFor(me, true);
      sessions.send(master.info.id, text, 'system');
      return master.info.id;
    },
    readMasterReply: (masterSession, id) => masterReplyTo(store.readTranscript(masterSession, CHAT_TAIL), id),
    readMasterReplySeq: (masterSession, id) => masterReplySeq(store.readTranscript(masterSession, CHAT_TAIL), id),
    readMasterFollowUp: (masterSession, id, afterSeq) => masterFollowUpTo(store.readTranscript(masterSession, CHAT_TAIL), id, afterSeq),
    verifyPersonWords: (projectId, a) => {
      try {
        return verifyPersonWordsProof(cellSecret(secretsDirOf(configPath()), projectId), { project: projectId, ...a });
      } catch {
        return false;
      }
    },
    callCell: async (project, p, body) => {
      const cell = projects.cellOf(project);
      return cell ? proxy.call(cell, 'POST', p, body, true) : { status: 0, body: 'no cell' };
    },
    sendLocal: (session, text) => {
      try {
        sessions.send(session, text, 'system');
      } catch (e) {
        console.warn(`w10694: could not hand a local master reply to ${session}: ${(e as Error).message}`);
      }
    },
    log: (line) => console.log(line),
  });
  proxy.onMasterMessage = (cellId, projectName, msg) => masterInbox.receiveFromCell(cellId, projectName, msg);
  agents.messageMaster = (a) => {
    // w11553: on a hub with no project of its own, a project chat left here speaks for no project.
    if (isPortalOnlyHub(cfg)) return `refused: ${movedChatNotice(projectOf(cfg).name)}`;
    return masterInbox.sendLocalToMaster({
      projectId: HUB_PROJECT,
      projectName: projectOf(cfg).name,
      username: a.username,
      displayName: a.displayName,
      senderSession: a.senderSession,
      message: a.message,
      personWords: a.personWords,
      verifiedPersonWords: a.verifiedPersonWords,
      humanTurn: a.humanTurn,
    });
  };
  agents.orchestrators.onPersonWrote = (sid) => masterInbox.personWroteLocal(sid);
  // w9232: fetch open/recent ask_person cards and timers for a person from their remote project cells (best-effort).
  agents.orchestrators.remotePersonAsks = async (userId) => {
    // w11643: on a portal-only hub Final Factory is a cell like the others, and was left out here.
    const tabs = projects.tabsFor(auth, userId).filter((t) => isPortalOnlyHub(cfg) || t.id !== HUB_PROJECT);
    if (!tabs.length) return [];
    const results = await Promise.all(
      tabs.map(async (t) => {
        const cell = projects.cellOf(t.id);
        return remoteSnapshot(t.name || t.id, cell && (await proxy.call(cell, 'POST', '/internal/person-asks', { person: userId }, true).catch(() => undefined)));
      }),
    );
    return results;
  };
}
if (masterOutbox) {
  agents.messageMaster = (a) => masterOutbox.enqueue(a);
  agents.orchestrators.hubHeardAt = () => masterOutbox.hubHeardAt;
  agents.orchestrators.onPersonWrote = (sid) => masterOutbox.personWrote(sid);
}
// w7474: ownerDeviceApproval set to "enforce" (set_app_config) ends the owner sessions enforce would not have let in.
agents.ownerDeviceEnforced = () => auth.endUnapprovedOwnerSessions('set_app_config');
// usagePollMinutes changed (set_app_config): this host's next poll moves, and the daemons hear the new interval.
agents.usagePollChanged = () => {
  usage.reschedule();
  machines.pushUsageConfig();
};
agents.machineStatusLines = () => machines.list().map((m) => machineLoadLine(m, machines.statsOf(m.id), machines.isOnline(m.id), machines.protocolOf(m.id)));
agents.extraStatusLines = (user) => {
  const ffbox = providers.visibleTo(user) ? providers.statusLine() : undefined;
  const idle = liveIdleStatusLine(cfg.live?.enabled === true, cfg.live?.idleCloseMinutes ?? LIVE_IDLE_DEFAULT_MINUTES, machines.list(), liveIdle.keptOpen());
  return [...(ffbox ? [ffbox] : []), ...(idle ? [idle] : []), max.statusLine(), ...outsideWatchLines(), ...pathHealth.statusLines(), ...unitWatchdog.statusLines(), ...backupStatusLines(), ...vaultLines(), ciReadLine(ciRead.health), ...tokenReport().lines, ...(tokenStop.statusLine() ? [tokenStop.statusLine()!] : []), ...tokenSwitchLines(), ...agents.modelSwitches.statusLines(agents.modelMovesDue()), ...(retiredKeys ? [retiredKeys] : [])];
};
/** The vault's summary for system_status, and its fallbacks in the last 24 hours (docs/vault.md). Never a value. */
const vaultLines = () => {
  const line = vaultStatusLine(vault, machines.list().map((m) => m.id));
  const recent = vaultProblems.filter((p) => Date.now() - Date.parse(p.at) < 24 * 3_600_000);
  return [...(line ? [line] : []), ...github.statusLines(), ...gemini.statusLines(), ...agyAccounts.statusLines(), ...(recent.length ? [`WARNING: the vault fell short ${recent.length} time(s) in 24 h; latest (${recent.at(-1)!.at}): ${recent.at(-1)!.line}`] : [])];
};
/**
 * Each person's Claude token pool as the rules read it now, and the dispatcher's reserve on its pinned token (w739,
 * docs/vault.md section 4): system_status lines and the dashboard's warnings. Only names, last four characters and numbers.
 */
function tokenReport(now = Date.now(), opts?: { warningsOnly?: boolean }): { lines: string[]; warnings: TokenWarning[] } {
  const usageOfKey = (key: string) => usage.usageOf(key);
  const warningsOnly = !!opts?.warningsOnly;
  // w8703: each agent with the model it runs on, and the model its next turn starts on when its person's default moves it.
  const due = warningsOnly ? undefined : new Map(agents.modelMovesDue().map((d) => [d.sessionId, d.to]));
  const keyNow = vault.keyNow();
  const agentsOn = (key: string) => [...store.sessions.values()].filter((s) => !!s.account && s.status !== 'stopped' && s.status !== 'error' && (s.account === key || keyNow(s.account) === key)).map((s) => ({ title: s.title, model: s.activeModel ?? s.model, next: due?.get(s.id) }));
  const pools = vault.pools({ usageOf: (fp) => usageOfKey(`token:${fp}`), liveOn: liveOnNow(), limits: limitsNow, now: () => now, reservedFor });
  const lines: string[] = [];
  const warnings: TokenWarning[] = [];
  for (const [person, list] of [...pools].sort((a, b) => a[0].localeCompare(b[0]))) {
    const views = list.map((t) => t.view);
    // Every person's orchestrator runs on their pool (w1078).
    const vaultOrch = true;
    if (!warningsOnly) {
      const each = list.map((t) => {
        const on = agentsOnLine(agentsOn(`token:${t.entry.fingerprint}`));
        return `${t.entry.name} …${t.entry.last4} ${poolLabel(t.view, t.priority)} (${t.view.shown}${t.view.weeklyResetsAt ? `; weekly resets ${clock(t.view.weeklyResetsAt)}` : ''}${on ? `; ${on}` : ''})`;
      });
      const kind = poolKind(views);
      const next = firstFree(views);
      // The same words as the queue's reason and the banner (w747): "over its caps" only when every token is held, retired or used up.
      const verdict =
        kind === 'used-up'
          ? `every token is used up: ${person}'s new work waits until ${clock(next)}${vaultOrch ? ' and their orchestrator is stopped' : ''}`
          : kind === 'over'
            ? `every token is at a limit: ${person}'s new work waits until ${clock(next)}${vaultOrch ? '; their orchestrator uses the pool up (the token with the most room)' : ''}`
            : kind === 'slot-taken'
              ? `no token is free for a new job right now (the ones that still work are busy with their one job): a new job starts when the running one finishes${next ? `, or when a limit lifts ${clock(next)}` : ''}`
              : 'workers and agents served';
      lines.push(`Claude token pool, ${person} (${list.length} token${list.length === 1 ? '' : 's'}, the one a new job gets is marked priority; caps ${poolLimits(cfg).sessionHold}% 5-hour / ${poolLimits(cfg).onePerWeekly}% one at a time / ${poolLimits(cfg).retireWeekly}% retired${ownCaps(list.map((t) => t.entry.name))}): ${each.join('; ')}. ${verdict}`);
    }
    const banner = poolBanner(list.map((t) => ({ name: t.entry.name, last4: t.entry.last4, view: t.view })), 'your', vaultOrch);
    // For this person's own pages only (broadcast and appState filter on `person`): nobody else's top banner shows it.
    if (banner) warnings.push({ id: `pool:${person}`, kind: banner.kind, person, text: banner.text });
  }
  // w9028: a person's Antigravity CLI sign-ins belong to their pool as their Claude tokens do (one vault, one owner field); the
  // check's own line (agyAccounts.statusLines) carries the quota. Names only, never a value.
  const agyPin = cfg.orchestrator.agySignIn ?? undefined;
  const coordinatorsOn = agyPin ? vault.agyForPin(agyPin)?.entry.id : undefined;
  for (const [person, list] of [...vault.subscriptions()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const agy = list.filter((e) => e.kind === 'antigravity');
    if (agy.length) lines.push(`Antigravity CLI sign-ins in ${person}'s pool: ${agy.map((e) => `${e.name} …${e.last4}${e.id === coordinatorsOn ? ` (every coordinator on Gemini, config orchestrator.agySignIn "${agyPin}")` : ''}`).join(', ')}`);
  }
  // A per-token cap (w2785) whose name is no Claude token of any pool does nothing: say so, so a typo shows.
  const named = new Set([...pools.values()].flat().map((t) => t.entry.name));
  const stray = Object.keys(poolLimits(cfg).weeklyCaps ?? {}).filter((n) => !named.has(n));
  if (stray.length) lines.push(`WARNING: vault.pool.weeklyCapPercent names ${stray.join(', ')}, which ${stray.length === 1 ? 'is' : 'are'} no Claude token in the vault: that cap does nothing`);
  const others = (key: string, role: 'dispatcher') =>
    role === 'dispatcher' ? [...store.sessions.values()].filter((s) => !!s.account && s.status !== 'stopped' && s.status !== 'error' && (s.account === key || keyNow(s.account) === key) && !(s.kind === 'orchestrator' && s.orchestratorRole === 'dispatcher')).length : 0;
  const reserves = reserveLines(cfg, usageOfKey, others, now);
  for (const r of reserves) lines.push(r.line);
  // Only for the person whose pool holds the dispatcher's token, else the owners (w1108).
  warnings.push(...reserveWarnings(reserves, identity.list().filter((u) => u.role === 'owner').map((u) => u.userId)));
  // CI the portal cannot read (w889): for everyone, as a CI wait is anybody's.
  const ci = ciReadBanner(ciRead.health);
  if (ci) warnings.push({ id: 'ci-read', kind: 'ci-read', text: ci });
  // A GitHub token that lacks a required repository or permission (w904), or GitHub rate limiting its account (w1186): for its person and the owners.
  for (const b of github.banners()) warnings.push({ id: b.id, kind: b.kind, ...(b.person ? { person: b.person } : {}), owners: true, text: b.text });
  return { lines, warnings };
}
/** "; own weekly cap vault-ben-3 90%" for the tokens of one pool that have a cap (w2785), else empty. */
function ownCaps(names: readonly string[]): string {
  const limits = cappedLimits();
  const mine = names.filter((n) => capOf(n, limits) !== undefined).map((n) => {
    const source = capSource(n, limits);
    return `${n} ${capOf(n, limits)}%${source ? ` (${source})` : ''}`;
  });
  return mine.length ? `; own weekly cap${mine.length === 1 ? '' : 's'} ${mine.join(', ')}` : '';
}
let tokenWarningsShown = '';
/** The dashboard's token banners follow the meters and the sessions: refreshed on a timer, broadcast when they change. */
function refreshTokenWarnings() {
  const w = tokenReport(Date.now(), { warningsOnly: true }).warnings;
  const sig = JSON.stringify(w);
  if (sig === tokenWarningsShown) return;
  tokenWarningsShown = sig;
  host.tokenWarnings = w.length ? w : undefined;
  broadcast({ type: 'host', host: { ...host, drain: drainer.status } });
}
setInterval(refreshTokenWarnings, 20_000).unref();
setTimeout(refreshTokenWarnings, 8_000).unref();
/** The credential key the dispatcher's process runs on (or last ran on), for its reserve on a pool (w5891). */
function dispatcherAccount(): string | undefined {
  const id = agents.orchestrators.dispatcherId;
  const account = id ? store.sessions.get(id)?.account : undefined;
  return account && vault.currentKey(account);
}
/** The enabled tokens of `person`'s own Claude pool as the gate reads them now (case-insensitive). */
function poolTokensOf(person: string) {
  return [...gatePoolsRaw()].find(([who]) => who.toLowerCase() === person.toLowerCase())?.[1] ?? [];
}
/**
 * The dispatcher's vault token for its stop line (w1109): its meters' key, its name and whose pool it is in. Pinned: that
 * token. On a pool (w5891): the token it runs on, only once no other token of that pool has room below the stop line,
 * because before then it moves to one (w5921) and its workers need not stop: the stop fires only when the whole pool is out.
 */
function dispatcherToken(): { key: string; name: string; owner?: string } | undefined {
  const pool = dispatcherPoolPerson(cfg);
  if (pool !== undefined) {
    const on = dispatcherAccount();
    const mine = poolTokensOf(pool).find((t) => `token:${t.entry.fingerprint}` === on);
    if (!on || !mine) return undefined;
    return dispatcherRoomIn({ pool, named: true }, on) ? undefined : { key: on, name: `${mine.entry.name} …${mine.entry.last4}`, owner: pool };
  }
  const pinned = pinnedDispatcherEntry(cfg);
  const got = pinned !== undefined ? vault.claudeByName(pinned) : undefined;
  return got ? { key: `token:${got.entry.fingerprint}`, name: `${got.entry.name} …${got.entry.last4}`, ...(got.entry.owner ? { owner: got.entry.owner } : {}) } : undefined;
}
// At the stop line (vault.pool.dispatcherStopPercent, 95) of the dispatcher's token, its workers are asked to save their work
// and stop, once per crossing (w1109, server/dispatcherStop.ts). Every 30 seconds: the meters move with each poll (2 minutes
// near a limit) and each running session's rate-limit event. Not in a dry run (its sessions are another portal's).
const tokenStop = new DispatcherStop({
  token: dispatcherToken,
  usageOf: (key) => usage.usageOf(key),
  limits: () => poolLimits(cfg),
  sessions: () => store.sessions.values(),
  requestsOf: (sid) => agents.orchestrators.itemsOf(sid).map((w) => w.id),
  tell: (sid, text) => void sessions.send(sid, text, 'system'),
  interrupt: (sid) => sessions.get(sid).interrupt(),
  block: (sid, gate) => agents.orchestrators.tokenStopBlocked(sid, gate),
  log: (line) => console.log(line),
  file: path.join(cfg.dataDir, 'dispatcher-stop.json'),
});
agents.tokenStopped = (account) => {
  const t = dispatcherToken();
  return t && t.key === vault.currentKey(account) && stopMeters(usage.usageOf(t.key), poolLimits(cfg)).length ? t.name : undefined;
};
// w1375: a retired or used-up token is one the pool skips for every new job; a live worker process on it restarts on its person's usable account at its next message.
// w1717: who owns the vault token a live process runs on, so a pool setting change moves an idle worker at its next message.
// w11675: a process keeps the key of the value it started with; every lookup here goes through the vault, which knows a rotated entry's earlier values.
agents.tokenOwner = (account) => (account.startsWith('token:') ? vault.accountEntry(account)?.owner : undefined);
agents.vaultEntry = (name) => vault.list().find((e) => e.name === name);
agents.isAdmin = (userId) => auth.isAdmin(userId);
agents.tokenServes = (account, person) => vault.claudeServes(account, person, agents.poolOf(person));
agents.tokenGone = (account) => vault.gone(account);
agents.tokenReplaced = (account) => vault.currentKey(account) !== account;
agents.hasPool = (userId) => vault.hasClaudeFor(userId) || vault.hasAgyFor(userId);
agents.tokenUnusable = (account) => {
  const key = vault.currentKey(account);
  for (const list of gatePoolsRaw().values()) {
    for (const t of list) {
      if (`token:${t.entry.fingerprint}` !== key || !outOfPool(t.view)) continue;
      return `vault token ${t.entry.name} …${t.entry.last4} (${t.view.why})`;
    }
  }
  // w10138: a vault token removed or disabled since this worker started is no longer usable; move off it before the next turn.
  if (account.startsWith('token:') && vault.gone(account)) {
    return 'a vault token that was removed or disabled';
  }
  return undefined;
};
// w1745: a token Claude refuses is out until that window's reset; its agents move to a token with room in their person's pool at
// their next turn (accountMove above), one the limit stopped is resumed there at once, or held when the pool has no room, and
// each switch is logged on the request and in system_status (server/tokenSwitch.ts, docs/vault.md "When a token runs out").
const tokenLabel = (account: string) => {
  const e = account.startsWith('token:') ? vault.accountEntry(account) : undefined;
  return e ? `${e.name} …${e.last4}` : undefined;
};
const tokenView = (t: { entry: { name: string; last4: string; fingerprint: string }; view: PoolView }) => ({ key: `token:${t.entry.fingerprint}`, label: `${t.entry.name} …${t.entry.last4}`, state: t.view.state, why: t.view.why, ...(t.view.capped ? { capped: true } : {}) });
const poolViews = () => [...gatePoolsRaw()].map(([person, list]) => [person, list.map(tokenView)] as const);
// w10805: a person's orchestrator moves within every account it may run on (personPool), not only those one person owns.
const personTokenOut = (on: string, person: string) => {
  const account = vault.currentKey(on);
  const pool = agents.poolOf(person);
  const others = poolViews().filter(([who]) => who.toLowerCase() !== pool.toLowerCase());
  return orchestratorOut([[pool, personPool(person).map(tokenView)] as const, ...others], account, pool);
};
agents.orchestratorTokenOut = (account, pool, person) => (person ? personTokenOut(account, person) : orchestratorOut(poolViews(), vault.currentKey(account), pool));
const dispatcherMeters = { out: (key: string) => !!usage.outOf(key), atStop: (key: string) => stopMeters(usage.usageOf(key), poolLimits(cfg)).length > 0 };
/** A token the dispatcher may move to (dispatcherRoom, the one rule) of those `c` lets it use. */
const dispatcherRoomIn = (c: DispatcherAccount, except?: string, held = false) => dispatcherRoom(dispatcherTokens(c).map(tokenView), dispatcherMeters, except, held);
/** The tokens of the pool the dispatcher may use: that person's own, or what is shared with a payer who owns none (w11700). */
function dispatcherTokens(c: DispatcherAccount) {
  return c.shared ? personPool(c.pool) : poolTokensOf(c.pool);
}
/** w5921: whether the dispatcher would start on a token now, as its config names it (a pin that is not out, or room in its pool). */
function dispatcherHasRoom(): boolean {
  const c = dispatcherAccountCfg();
  if (c.pinned) return !!c.pinned.key && !usage.outOf(c.pinned.key) && !agents.tokenUnusable?.(c.pinned.key);
  return !!dispatcherRoomIn(c, undefined, true);
}
/** w11700: whether the dispatcher's next message starts it now: a token to move to, or a model of its list that can run (Gemini included). */
const dispatcherCanStart = () => dispatcherHasRoom() || !agents.resolveModels('dispatcher', undefined, agents.orchestrators.dispatcherId).none || 'model' in agents.dispatcherFallback();
/** w5921: why the dispatcher's process on `account` restarts on another token, else undefined (dispatcherMove). */
function dispatcherMoveWhy(on: string): { why: string; out: boolean } | undefined {
  const account = vault.currentKey(on);
  const c = dispatcherAccountCfg();
  const from = c.pinned ? { room: false, atStop: false } : dispatcherRoomFrom(dispatcherTokens(c).map(tokenView), dispatcherMeters, account);
  const pools = c.shared ? [[c.pool, dispatcherTokens(c).map(tokenView)] as const] : poolViews();
  return dispatcherMove(c, pools, account, { label: tokenLabel(account), owner: agents.tokenOwner?.(account), serves: c.shared ? agents.tokenServes?.(account, c.pool) : undefined, ...from });
}
agents.dispatcherAccountMove = dispatcherMoveWhy;
agents.tokenLabel = tokenLabel;
agents.dispatcherHeldWhy = () => (dispatcherCanStart() ? undefined : dispatcherWaitWhy());
agents.operatorAlert = (line) => agents.orchestrators.toPeople(identity.list().filter((u) => u.role === 'owner' || vault.hasClaudeFor(u.userId)), line, true);
/** The Claude accounts the dispatcher may use now: the one rule its model list and its start read too (w11700). */
function dispatcherAccountCfg(): DispatcherAccount {
  return agents.dispatcherAccount();
}
/** w5921: why the dispatcher waits when no token it may run on has room, with the first reset. */
function dispatcherWaitWhy(): string {
  const c = dispatcherAccountCfg();
  const tokens = c.pinned ? [] : dispatcherTokens(c).map((t) => ({ label: `${t.entry.name} …${t.entry.last4}`, until: usage.outOf(`token:${t.entry.fingerprint}`)?.until ?? (t.view.until ? Date.parse(t.view.until) : undefined) }));
  return dispatcherWait(c, tokens, Date.now(), agents.dispatcherFallback());
}
// w8703: the log of workers moved to their person's default model, kept like the token switches.
agents.modelSwitches = new ModelSwitches({ file: path.join(cfg.dataDir, 'model-switches.json') });
const tokenSwitch = new TokenSwitch({
  file: path.join(cfg.dataDir, 'token-switches.json'),
  label: tokenLabel,
  meters: (account) => usage.usageOf(vault.currentKey(account)),
  replaced: (account) => agents.tokenReplaced?.(account) ?? false,
  markOut: (on, mark, label) => {
    const account = vault.currentKey(on);
    usage.markOut(account, mark, label);
    cellAccountEvents?.record({ kind: 'markOut', key: account, ...(label ? { label } : {}), mark });
  },
  out: (account) => !!agents.tokenUnusable?.(account),
  serves: (s) => {
    // A standing agent's new run picks its token at its start, and waits for its pool when no token has room (w1126).
    if (s.kind === 'standing') return true;
    if (s.kind !== 'orchestrator') return limitsClearFor(s);
    // w11700: no Claude token it may use has room and its list goes on to Gemini: it restarts there (Agents.orchestratorPoolMove).
    if (agents.toGemini(s)) return true;
    // w5921: the dispatcher's pool (its config's) has a token it would be better on.
    // A config move into a pool with no room is no resume (it waits; the config change alerted, review of #1312).
    if (agents.orchestrators.isDispatcher(s)) return !!s.account && !!dispatcherMoveWhy(s.account) && dispatcherHasRoom();
    const person = agents.orchestrators.ownerOf(s)?.userId;
    return !!person && !!s.account && !!personTokenOut(s.account, person);
  },
  resume: (s, text) => {
    try {
      if (s.kind === 'standing' && s.standingId) agents.standing.rerun(s.standingId, text, s.requestedBy);
      else void sessions.send(s.id, text, 'system');
    } catch (e) {
      console.warn(`token switch (w1745): could not resume ${s.kind} ${s.id}: ${(e as Error).message}`);
    }
  },
  hold: (s, ref, what) => agents.orchestrators.tokenStopBlocked(s.id, { ref, what }, { stamp: "stopped on its Claude token's usage limit (w1745)", told: "stopped on its Claude token's usage limit" }),
  note: (s, line) => agents.orchestrators.noteOnHeld(s.id, line),
  log: (line) => console.log(line),
  // w5921: an orchestrator (the dispatcher) stuck on a used-up token tells the operators: the owners and everyone with a Claude
  // pool (lothsahn's and Ben's orchestrators), never the stuck orchestrator itself.
  alert: (s, line) => {
    const own = agents.orchestrators.ownerOf(s)?.userId;
    const to = identity.list().filter((u) => (u.role === 'owner' || vault.hasClaudeFor(u.userId)) && !(own && u.userId.toLowerCase() === own.toLowerCase()));
    // Only orchestrators that exist: an alert starts none (a new one would spend a turn, maybe on the same used-up pool).
    agents.orchestrators.toPeople(to, line, true);
  },
  dispatcherId: () => agents.orchestrators.dispatcherId,
  outUntil: (account) => usage.outOf(vault.currentKey(account))?.until,
  dispatcherWait: dispatcherWaitWhy,
  // w8924: a token Claude refuses itself (organization disabled, subscription or token revoked) is unusable until a person
  // clears it; its owner's orchestrator is told once (only one that exists: telling starts none).
  markRefused: (account, r, label) => {
    const newly = usage.markRefused(account, r, label);
    if (newly) cellAccountEvents?.record({ kind: 'markRefused', key: account, ...(label ? { label } : {}), refusal: r });
    return newly;
  },
  ownerOf: (account) => agents.tokenOwner?.(account),
  personOf: personOfSession,
  say: (s, line) => store.append(s.id, { kind: 'system', text: line }),
  tellOwner: (account, line) => {
    const owner = agents.tokenOwner?.(account);
    const to = owner ? identity.list().filter((u) => u.userId.toLowerCase() === owner.toLowerCase()) : [];
    if (!to.length) return console.warn(`token refused (w8924): ${tokenLabel(account) ?? 'a vault token'} has no owner to tell`);
    agents.orchestrators.toPeople(to, line, true);
  },
});
agents.accountMoving = (info, why) => tokenSwitch.moving(info, why);
// w5921: the ledger says why a request sits undecided when the dispatcher is rate-limited, and does not offer it again then.
agents.orchestrators.dispatcherLimited = () => tokenSwitch.dispatcherLimited();
agents.orchestrators.orchestratorLimited = (id) => tokenSwitch.limited(id);
// w5921: a config change, a vault change or a token that ran out moves an idle dispatcher (and a person's orchestrator whose
// pool setting changed) at once; one mid-turn moves at the first check after its turn ends. Not in a dry run.
if (!isDryRun)
  setInterval(() => {
    ensurePortalAgy();
    agents.applyAccountConfig('the 30-second check');
  }, 30_000).unref();
// w8996: a coordinator moves onto Gemini only once this portal's agy is in place.
agents.agyReady = () => !!portalAgy;
// w9100 / w9194: each sign-in's Gemini quota from its last check, for the model lists' availability and weighted quota score pick.
// w9202: spend_report's Gemini lines name the sign-in an agy turn ran on, with its last quota reading.
agents.agySignIn = (account) => {
  const direct = agyAccounts.signInOf(account);
  if (direct) return agySignInLine(direct);
  const canonical = quotaCalibration.canonicalAccount(account);
  const h = canonical ? agyAccounts.signInOf(canonical) : undefined;
  return h ? agySignInLine(h) : undefined;
};
// w9226: feed Claude UsageTracker polls into QuotaCalibrationStore and expose live quota + calibration to spend_report.
usage.onQuota = (key, label, u) => {
  quotaCalibration.recordSample({
    at: u.asOf,
    account: key,
    ...(label ? { aliases: [label] } : {}),
    provider: 'claude',
    ...(u.weekly ? { weeklyPct: u.weekly.percent, ...(u.weekly.resetsAt ? { weeklyResetsAt: u.weekly.resetsAt } : {}) } : {}),
    ...(u.session ? { fiveHourPct: u.session.percent, ...(u.session.resetsAt ? { fiveHourResetsAt: u.session.resetsAt } : {}) } : {}),
  });
};
// w10983: a report asks for every plan in one go: the turns are gathered once for it, not again for each plan.
let calibrationTurns: ReturnType<typeof spend.readCalibrationTurns> | undefined;
agents.planQuota = (account, provider) => {
  if (!calibrationTurns) {
    calibrationTurns = spend.readCalibrationTurns(Date.now() - 14 * 86_400_000);
    queueMicrotask(() => (calibrationTurns = undefined));
  }
  const turns = calibrationTurns;
  if (provider === 'gemini') {
    const direct = agyAccounts.signInOf(account);
    const canonical = direct?.name ?? quotaCalibration.canonicalAccount(account);
    const h = direct ?? (canonical ? agyAccounts.signInOf(canonical) : undefined);
    const key = h?.name ?? canonical ?? account;
    const gem = h?.quota?.find((g) => /gemini/i.test(g.group)) ?? h?.quota?.[0];
    const latest = quotaCalibration.latestFor(key);
    const cal = quotaCalibration.calibrate(key, 'gemini', turns, (ta) => {
      if (!ta) return false;
      if (ta === account || ta === key) return true;
      const th = agyAccounts.signInOf(ta);
      if (th && th.name === key) return true;
      return quotaCalibration.canonicalAccount(ta) === key;
    });
    return {
      label: h ? h.name : canonical ?? account,
      weeklyPct: gem?.weekly?.percent ?? latest?.weeklyPct,
      fiveHourPct: gem?.fiveHour?.percent ?? latest?.fiveHourPct,
      weeklyResetsAt: gem?.weekly?.resetsAt ?? latest?.weeklyResetsAt,
      fiveHourResetsAt: gem?.fiveHour?.resetsAt ?? latest?.fiveHourResetsAt,
      calibration: cal,
    };
  }
  // Match vault token labels ("vault token <name> …xxxx") or "account token:<hash>" against recorded Claude turns
  const bare = account.replace(/^account /, '');
  let matchedKey: string | undefined;
  let matchedEntry: { label?: string; usage?: import('../shared/types.ts').PlanUsage } | undefined;
  for (const [k, e] of usage.effectiveEntries()) {
    if (k === bare || e.label === account || (e.label && account.includes(e.label))) {
      matchedKey = k;
      matchedEntry = e;
      break;
    }
  }
  const calKey = matchedKey ?? quotaCalibration.canonicalAccount(account) ?? bare;
  const latest = quotaCalibration.latestFor(calKey);
  const labelPrefix = matchedEntry?.label?.split(/\s+/)[0];
  const cal = quotaCalibration.calibrate(calKey, 'claude', turns, (ta) => {
    if (!ta) return false;
    if (ta === account || ta === calKey || ta === `account ${calKey}`) return true;
    if (matchedEntry?.label && ta.includes(matchedEntry.label)) return true;
    if (labelPrefix && labelPrefix.startsWith('vault-') && ta.includes(`vault token ${labelPrefix} `)) return true;
    return quotaCalibration.canonicalAccount(ta) === calKey;
  });
  const u = matchedEntry?.usage;
  const isStale = !!u && (!u.available || u.reading?.kind === 'stale');
  const fallbackLabel = latest?.aliases?.[0];
  return {
    label: matchedEntry?.label ?? tokenLabel(bare) ?? fallbackLabel ?? account,
    ...(isStale
      ? { quotaStale: true, quotaAsOf: u.reading?.asOf ?? u.asOf }
      : {
          weeklyPct: u?.weekly?.percent ?? latest?.weeklyPct,
          fiveHourPct: u?.session?.percent ?? latest?.fiveHourPct,
          weeklyResetsAt: u?.weekly?.resetsAt ?? latest?.weeklyResetsAt,
          fiveHourResetsAt: u?.session?.resetsAt ?? latest?.fiveHourResetsAt,
        }),
    calibration: cal,
  };
};
agents.agyQuota = (name, offsetHours) => {
  // w9491, w10805: a sign-in the weekly cap holds is out to every model list, as a used-up one is: Auto falls back to Claude.
  const held = effectiveAgyHeld(name);
  if (held) return { out: held.why, ...(held.until ? { resetsAt: held.until } : {}) };
  // w9203: score Gemini's weekly room up to the cap, not to 100% (the owner's share is not the portal's to plan with).
  return agyGeminiQuota(agyAccounts.list().find((h) => h.name === name)?.quota, Date.now(), offsetHours, effectiveAgyCapPercent(name));
};
agents.agyCapHeldFor = (person) => {
  // w10804: only report a cap hold when ALL eligible Google sign-ins are held by agyCap (if another Google account
  // has headroom, pickAgy rotates to it instead of falling back to Claude).
  const poolPref = person ? agents.poolOf(person) : undefined;
  const picked = vault.pickAgy?.(person, {
    poolPref,
    agyHeld: effectiveAgyHeld,
    agyInfo: (name) => {
      const h = agyAccounts.list().find((x) => x.name === name);
      return {
        ...(h?.quota ? { quota: h.quota } : {}),
        ...(h?.checkedAt && !h.ok ? { unhealthy: { why: h.error ?? 'Antigravity CLI check failed' } } : {}),
        capPercent: effectiveAgyCapPercent(name),
      };
    },
    offsetHours: poolLimits(cfg).resetOffsetHours,
  });
  if (!picked || picked.entry) return undefined;
  const allCapped = [...picked.views.values()].length > 0 && [...picked.views.values()].every((v) => v.state === 'capped');
  return allCapped ? picked.held?.why : undefined;
};
if (!isDryRun) {
  sessions.events.on('rateLimit', (s: { info: SessionInfo }, info: RateLimitInfo) => tokenSwitch.rateLimit(s.info, info));
  // A machine's session reports its last result beside the turn's end: read it a moment later, from the store.
  sessions.events.on('turnEnd', (s: { info: SessionInfo }) => {
    const { id, account, requestedBy, lastResult, lastResultOk } = s.info;
    setTimeout(() => {
      const info = store.sessions.get(id);
      if (info) tokenSwitch.turnEnded(endedTurn({ account, requestedBy, lastResult, lastResultOk }, info));
    }, 3_000).unref();
  });
  bus.on('event', (e: ServerEvent) => {
    if (e.type === 'session') tokenSwitch.seen(e.session);
  });
  // A worker whose move did not take (its process stayed on the out token) is resumed again, a few times (TokenSwitch.tick).
  setInterval(() => tokenSwitch.tick(store.sessions.values()), 60_000).unref();
}
const tokenSwitchLines = () =>
  tokenSwitch.statusLines(
    usage.outsNow(),
    (key) => [...store.sessions.values()].filter((s) => !!s.account && s.status !== 'stopped' && s.status !== 'error' && (s.account === key || vault.currentKey(s.account) === key)).map((s) => `${s.kind} ${s.id}`),
    // w8924: only tokens still in the vault: a removed one's mark is kept for a rotation's sake but names nothing live.
    usage.refusedNow().filter(([k]) => !!tokenLabel(k)),
  );
if (!isDryRun) setInterval(() => tokenStop.tick(), 30_000).unref();
const outsideWatchLines = () => {
  const w = watcher();
  const c = watchConfig();
  if (!w || !c) return [`Outside watchdog: off (${isDryRun ? 'a dry run' : cfg.outsideWatch?.enabled === false ? 'outsideWatch.enabled is false' : !c ? 'no publicUrl to watch' : 'no machine to watch from'})`];
  if (w === providers.id) return [providerWatchLine(c.ntfyTopic)];
  return [
    `Outside watchdog: ${w} checks ${c.healthUrl} and pings ${c.host} every 60 s${machines.isOnline(w) ? '' : ` (${w} is offline now)`}; alerts go to ntfy topic "${c.ntfyTopic}" (subscribe in the ntfy app); Wake-on-LAN ${c.mac ? `to ${c.mac}${c.broadcast ? ` via ${c.broadcast}` : ''}` : 'not possible yet (MAC unknown)'}`,
  ];
};
/** The outside watchdog's line while FFBox watches (w5892): what FFBox last reported, never more than the topic shown. */
const providerWatchLine = (topic: string) => {
  const o = providers.outsideWatch;
  const at = (iso?: string) => (iso ? `${iso.slice(11, 16)}Z` : '?');
  const link = !providers.online ? ' (its connector is offline now)' : !providers.takesOutsideWatch ? " (its connector does not take outside_watch yet: update FFBox)" : '';
  const seen = !o
    ? 'no report from it yet'
    : o.state === 'idle'
      ? `idle (no topic or no URL), reported ${at(o.at)}`
      : `last check ${o.state} at ${at(o.checkedAt)}${o.state === 'down' && o.failingSince ? ` (failing since ${at(o.failingSince)})` : ''}, ${o.checks} checks and ${o.alerts} alerts since FFBox's ffwatch started${o.announcedAt ? `, test alert sent ${o.announcedAt.slice(0, 16).replace('T', ' ')}Z` : ''}${o.lastAlert && !o.lastAlert.ok ? `; its last alert ("${o.lastAlert.title}") failed to reach ntfy` : ''}`;
  return `Outside watchdog: FFBox checks ${o?.healthUrl ?? 'the portal'} every ${o?.intervalSecs ?? 60} s, alerting after ${o?.failures ?? 3} misses${link}; ${seen}; alerts go to ntfy topic "${topic}" (subscribe in the ntfy app); no ping or Wake-on-LAN (FFBox is not on the tailnet); the machines' copies are off (m5's retired, w5892)`;
};
// w10805: hydrate persisted last-known hub account state on cell startup (after setVaultContext & liveOnNow are ready, silent so startup doesn't re-enter poolChanged prematurely).
if (cellAccountBroker) {
  const kept = cellAccountBroker.state();
  if (kept) {
    const entries = vault.list();
    const hubClaudeKeys = new Set(entries.filter((e) => e.kind === 'claude' && !!e.fromHub).map((e) => `token:${e.fingerprint}`));
    const hubAgyNames = new Set(entries.filter((e) => e.kind === 'antigravity' && !!e.fromHub).map((e) => e.name));
    usage.applyHubState(kept.claude, hubClaudeKeys, { asOf: kept.asOf, silent: true });
    agyAccounts.applyHubState(kept.agy, hubAgyNames);
  }
}
usage.start();

/** Backlog step 2: a restart leaves the agents machine daemons run alone (config machines.keepAgentsOnRestart). */
const keepDaemonAgents = () => keepsDaemonAgents(cfg);
// w5887 (server/deployNotice.ts): a restart or deploy says so in every active orchestrator's chat before the portal goes
// down, and the next server says it is back. A system line, not a message: no turn opens, so no drain waits for it.
const deployNotice = new DeployNotice({
  dataDir: cfg.dataDir,
  orchestrators: () => {
    const since = Date.now() - DEPLOY_NOTICE_LIMITS.activeMs;
    return [...sessions.sessions.values()]
      .map((h) => h.info)
      .filter((i) => agents.orchestrators.isDispatcher(i) || (agents.orchestrators.isPersonal(i) && Date.parse(i.lastActivityAt) >= since))
      .map((i) => i.id);
  },
  note: (id, text) => sessions.note(id, text),
});
/** What a restart request deploys: the prepared release fff-update built, and the pull requests it brings. */
function deployWhat(req: RestartRequest): { from?: string; to?: string; prs?: BatchPr[] } {
  if (!req.update) return {};
  const from = appVersion().sha;
  let prepared: { sha?: string; dir?: string } = {};
  try {
    prepared = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'update.prepared.json'), 'utf8').replace(/^\uFEFF/, '')) as typeof prepared;
  } catch {
    // not a VM deploy, or not prepared yet
  }
  const to = prepared.sha ?? autoDeploy.state.requested?.sha;
  // The automatic deploy's batch, or a recent one of the same commit (it may be done already: fffctl update put it out).
  const asked = [autoDeploy.state.requested, ...autoDeploy.state.history].find((r) => r && to && sameCommit(r.sha, to) && r.prs.length);
  if (asked) return { from, to, prs: asked.prs };
  let prs: BatchPr[] | undefined;
  if (prepared.dir && from && to) {
    try {
      prs = prsInRelease(prepared.dir, from, to);
    } catch (e) {
      console.log(`deploy notice: the pull requests in ${prepared.dir} could not be read: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  return { from, to, prs };
}
const drainer = new Drainer({
  dataDir: cfg.dataDir,
  // With keepAgentsOnRestart the daemons' agents are not asked to wrap up: the restart does not stop them.
  snapshot: () => [...sessions.sessions.values()].filter((s) => !survivesRestart(s, keepDaemonAgents())).map(snapshotOf),
  tell: (id, text) => void sessions.send(id, text, 'system'),
  stop: (req, drained) => stopServer(req, drained),
  changed: () => broadcast({ type: 'host', host: { ...host, drain: drainer.status } }),
  log: (line) => console.log(line),
  // The cut-over (w499, docs/portal-on-ffbox-host.md 7.3): restart.request's relocate sends the daemons to the new portal.
  relocate: (url) => machines.relocateAll(url),
  cancelled: (why) => deployNotice.cancelled(why),
});
agents.requestRestart = (req) => {
  // An update survives a power cut or a crash during the drain: the next server retries it (below).
  if (!drainer.status) writePendingRestart(cfg.dataDir, req);
  const before = drainer.requested;
  const note = drainer.request(req);
  if (!before && drainer.requested && !isDryRun) {
    let what: ReturnType<typeof deployWhat> = {};
    try {
      what = deployWhat(req);
    } catch (e) {
      console.log(`deploy notice: ${(e as Error).message}`);
    }
    deployNotice.started(req, what);
  }
  broadcast({ type: 'host', host: { ...host, drain: drainer.status } });
  return note;
};

// The automatic portal deploy (w1634, server/autoDeploy.ts, docs/ops-worker.md "Automatic deploys"): a new commit on main
// with green CI goes out by itself once main is quiet, through the deploy path fffctl update uses (data/update.wanted).
let appRepo: Promise<string | undefined> | undefined;
let appSlug: string | undefined;
/** Whether the VM's updater is at work. A oneshot unit is "activating" while it runs, which `is-active` does not count (w11015). */
async function updaterRuns(): Promise<boolean> {
  const r = await runProc('systemctl', ['show', '-p', 'ActiveState', '--value', 'fff-update.service'], { timeoutMs: 10_000 });
  const state = r.stdout.trim();
  if (r.code !== 0 || !state) throw new Error(`systemctl show fff-update.service: ${(r.stderr || `exit ${r.code}`).trim()}`);
  return state !== 'inactive' && state !== 'failed';
}
const autoDeploy = new AutoDeploy({
  dataDir: cfg.dataDir,
  // w8913 (§4.8): a cell's portal is deployed by the hub (S2c), never by itself.
  enabled: () => cfg.autoDeploy?.enabled !== false && systemdSupervised() && !isDryRun && !cfg.cellMode,
  settings: () => cfg.autoDeploy ?? {},
  running: () => appVersion().sha,
  github: ghAutoDeploy(
    () => (appRepo ??= (cfg.autoDeploy?.repo ? Promise.resolve(cfg.autoDeploy.repo) : slugOf(path.resolve(import.meta.dirname, '..')).catch(() => undefined)).then((s) => (appSlug = s))),
    cfg.autoDeploy?.branch ?? 'main',
    ghRunner(undefined, 'the automatic portal deploy'),
  ),
  busy: async () => {
    const out: string[] = [];
    if (drainer.status) out.push(`a restart is pending (${drainer.status.reason})`);
    const has = (f: string) => fs.existsSync(path.join(cfg.dataDir, f));
    if (has('update.wanted')) out.push('an update was asked for and has not started');
    if (has('update.prepared.json')) out.push('an update is built and waits for its restart');
    if (has('update.verifying.json')) out.push('the last update is still being verified');
    if (await updaterRuns().catch(() => false)) out.push('fff-update is building a release');
    const r = agents.rollout.state;
    if (r.sha && !r.reported) out.push(`the machines are still being updated to ${r.sha.slice(0, 9)}`);
    // The turns the restart stops and does not resume (restart.ts collectResume takes workers only).
    for (const s of sessions.sessions.values()) {
      const i = s.info;
      if (i.kind !== 'worker' && !i.machineId && (isBusy(i.status) || i.turnOpenSince)) out.push(`${i.title} (${i.kind}) is mid-turn`);
    }
    for (const p of agents.builds.all()) out.push(`a release build is declared on ${p.machine} (${p.what})`);
    return out;
  },
  // w11015: in the order an update moves (asked for, built, handed over, drained), so one moving on between two looks is
  // still seen; the updater writes each file before it ends.
  underway: async () => {
    const has = (f: string) => fs.existsSync(path.join(cfg.dataDir, f));
    const out: string[] = [];
    if (has('update.wanted')) out.push('an update was asked for and has not started');
    if (await updaterRuns()) out.push('fff-update is building a release');
    if (has('restart.request')) out.push('its restart was just asked for');
    if (drainer.status) out.push(`a restart is pending (${drainer.status.reason})`);
    if (stopping || has('update.request')) out.push('the restart into it is under way');
    if (has('update.verifying.json')) out.push('it is still being verified');
    return out;
  },
  warn: (text) => {
    notifier.host('Portal deploys keep being cut off', text);
    agents.orchestrators.toPeople([identity.owner()], `[portal deploy] ${text}`);
  },
  request: (o) => writeUpdateWanted(cfg.dataDir, { ...o, auto: true }),
  peopleOf: (n) => {
    const out: Requester[] = [];
    const repo = (appSlug ?? '').toLowerCase();
    for (const w of store.work.values()) {
      if (!(w.prs ?? []).some((p) => p.number === n && (repo ? p.repo.toLowerCase() === repo : /\/ff-factory$/i.test(p.repo)))) continue;
      for (const r of w.requesters) if (!out.some((x) => x.userId.toLowerCase() === r.userId.toLowerCase())) out.push(r);
    }
    return out;
  },
  // w10807: fast-lane quiet window (default 2 min instead of 15 min) when a merged PR belongs to a high/urgent/frantic request.
  urgentOf: (n) => {
    const repo = (appSlug ?? '').toLowerCase();
    for (const w of store.work.values()) {
      if (!(w.prs ?? []).some((p) => p.number === n && (repo ? p.repo.toLowerCase() === repo : /\/ff-factory$/i.test(p.repo)))) continue;
      if (w.priority === 'urgent' || w.priority === 'high' || w.priority === 'frantic') return true;
    }
    return false;
  },
  tell: (person, text) => void sessions.send(agents.orchestrators.personalFor(person, auth.ownsPortal(person.userId)).info.id, text, 'system', undefined, { requestedBy: person }),
  // w2140: a hold on failed CI reaches the requests blocked on a deploy, and the worker of the merge that broke it.
  held: (h) => void agents.orchestrators.deployHeld({ sha: h.sha, text: heldLine(h), prs: h.prs, repo: appSlug }),
}).start();

// w10137: automatic @anthropic-ai/claude-agent-sdk updater — periodically checks npm, runs an isolated staging smoke
// session (CLI version + resolved model id) before touching main, skips known-bad versions, and files an update
// request when a newer release passes smoke.
const claudeSdkUpdater = new ClaudeSdkUpdater({
  dataDir: cfg.dataDir,
  enabled: () => cfg.claudeSdkAutoUpdate?.enabled !== false && systemdSupervised() && !isDryRun && !cfg.cellMode,
  checkMs: () => Math.max(1, cfg.claudeSdkAutoUpdate?.checkHours ?? 6) * 3_600_000,
  claudeToken: () => {
    const ctx = vaultContext();
    const payer = identity.systemPayer().userId;
    return ctx?.vault.forRun(
      { role: 'ops', userId: payer, claudeOwner: ctx.poolOf?.(payer) ?? payer, machineId: 'portal' },
      { claude: true, usageOf: ctx.usageOf, limits: ctx.limits, now: ctx.now },
    ).claude?.token;
  },
  fileUpdate: (info) => {
    const owner = identity.systemPayer();
    const { item } = agents.orchestrators.fileDelegation({
      delegationId: `claude-sdk-${info.version}`,
      agentId: 'claude-sdk-updater',
      agentName: 'Claude SDK Auto-Updater',
      title: `Auto-update @anthropic-ai/claude-agent-sdk to ${info.version}${info.cliVersion ? ` (CLI ${info.cliVersion})` : ''}`,
      task: [
        `Update \`@anthropic-ai/claude-agent-sdk\` in \`Final-Factory/ff-factory\` from \`${info.current}\` to \`${info.version}\`.`,
        `Isolated staging smoke session passed: CLI \`${info.cliVersion ?? '?'}\`, resolved \`sonnet\` model \`${info.modelId ?? '?'}\`.`,
        `Run \`npm install @anthropic-ai/claude-agent-sdk@${info.version}\`, verify \`npm run prepush\` and tests pass, open a PR in \`Final-Factory/ff-factory\`, and merge on green CI.`,
        `AutoDeploy and MachineRollout will then roll it out with \`lothdesktop\` canary smoke verification and automatic rollback on failure.`,
      ].join('\n'),
      owner,
      model: 'sonnet',
    });
    return item.id;
  },
  tell: (text) => {
    if (store.orchestratorId) void sessions.send(store.orchestratorId, text, 'system');
  },
}).start();
void claudeSdkUpdater;

const plainStop = (reason: string): RestartRequest => ({ drain: false, drainMinutes: 0, reason, update: false, hold: false });
process.on('SIGINT', () => stopServer(plainStop('interrupted (SIGINT)')));
process.on('SIGTERM', () => stopServer(plainStop('terminated (SIGTERM)')));
// Windows has no SIGTERM for a detached process; the scripts ask for a stop with this file. Empty: stop
// now. JSON: drain first (scripts/restart.ps1; see server/restart.ts parseRestartRequest).
const restartFlag = path.join(cfg.dataDir, 'restart.request');
fs.rmSync(restartFlag, { force: true });
// The first look at each file asked about all the time is made here, not by a request or a timer while the disk hangs (w11167).
fileKey(restartFlag);
auth.users();
projects.list();
fs.rmSync(path.join(cfg.dataDir, 'drain.done'), { force: true });
setInterval(() => {
  if (fileKey(restartFlag) === 'missing') return;
  let text = '';
  try {
    text = fs.readFileSync(restartFlag, 'utf8');
  } catch {
    // being written; next tick
    return;
  }
  fs.rmSync(restartFlag, { force: true });
  forgetKey(restartFlag);
  const req = parseRestartRequest(text);
  if (req === 'now') drainer.stopNow(plainStop('restart'));
  else agents.requestRestart!(req);
}, 1000);

/** Whether a CLI left a request file in this folder of the data folder; looked for off the event loop (w11167). */
const requestWaits = async (dir: string) => (await fileStamps.names(path.join(cfg.dataDir, dir))).some((n) => n.endsWith('.json') && !n.endsWith('.result.json'));

// `fffctl user delete` (w1864, server/userCli.ts) hands a login's delete to the running portal, which holds its sessions, its
// settings and its orchestrator in memory: data/login-delete/<id>.json in, <id>.result.json out (server/loginDelete.ts).
let loginDeletesBusy = false;
setInterval(async () => {
  if (isDryRun || loginDeletesBusy) return;
  loginDeletesBusy = true;
  try {
    if (!(await requestWaits(LOGIN_DELETE_DIR))) return;
    serveLoginDeletes(cfg.dataDir, (r) =>
      deleteLogin(
        {
          auth,
          settings: () => store.settings,
          putSettings: (p) => store.putSettings(p),
          personalOf: (u) => {
            const h = agents.orchestrators.personalOf(u);
            return h ? { id: h.info.id, status: h.info.status } : undefined;
          },
          portalOf: (u) => {
            const h = agents.orchestrators.personalOf(u, true);
            return h ? { id: h.info.id, status: h.info.status } : undefined;
          },
          removeSession: (id) => sessions.remove(id),
          forgetComputers: (u) => {
            const freed = projects.forget({ login: u });
            if (freed.length) console.log(`w11546: the login ${u} was deleted: ${freed.join(', ')} is no longer recorded as theirs`);
            return freed;
          },
          pushEndpoints: (u) => notifier.list(u).map((x) => x.endpoint),
          unsubscribe: (e) => notifier.drop(e),
          memoryRoot,
          memoryDir: (u) => memoryDirFor(cfg, { orchestratorRole: 'personal', requestedBy: { userId: u, displayName: u } }, false),
          portalMemoryDir: (u) => memoryDirFor(cfg, { orchestratorRole: 'personal', requestedBy: { userId: u, displayName: u }, portal: true }, false),
        },
        r,
      ),
    );
  } catch (e) {
    console.warn('login delete:', (e as Error).message);
  } finally {
    loginDeletesBusy = false;
  }
}, 1000);

// w8927: a live browser check's stills (`fffctl user probe --browser`, server/probeStills.ts) become attachments the
// asking agent reads: data/probe-stills/<id>.json in, <id>.result.json out.
let probeStillsBusy = false;
setInterval(() => {
  if (isDryRun || probeStillsBusy) return;
  probeStillsBusy = true;
  requestWaits(PROBE_STILLS_DIR)
    .then((some) => (some ? serveProbeStills(cfg.dataDir, (file, by) => attachments.addFile(file, { uploadedBy: by, source: 'probe' })) : 0))
    .catch((e) => console.warn('probe stills:', (e as Error).message))
    .finally(() => (probeStillsBusy = false));
}, 1000);

// w8913 S5a: `fffctl project add-remote` (server/projectCli.ts) hands the running hub a remote project to add, as the
// admin's Settings form does, and the hub proves it reaches the cell: data/project-add/<id>.json in, <id>.result.json out.
let projectAddsBusy = false;
if (!cfg.cellMode)
  setInterval(() => {
    if (isDryRun || projectAddsBusy || !cellRequests || !cellProxy) return;
    projectAddsBusy = true;
    const proxy = cellProxy;
    void serveProjectAdds(cfg.dataDir, (r) =>
      addRemoteProject(
        {
          list: () => projects.list(),
          add: (p) => projects.add(p),
          isAdmin: (login) => auth.accounts().some((u) => u.userId === login && u.admin === true),
          hasMachine: (id) => machines.hasMachine(id),
          sendSecret: (machine, id) => machines.sendCellSecret(machine, id, cellSecret(secretsDirOf(configPath()), id)),
          health: async (id) => {
            const cell = projects.cellOf(id);
            return cell ? proxy.call(cell, 'GET', '/api/health', {}) : { status: 0, body: 'it has no routable cell (archived?)' };
          },
          importSoon: () => void setTimeout(() => void importDue(), 5_000).unref?.(),
          log: (line) => console.log(line),
        },
        r,
      ),
    )
      .catch((e) => console.warn('project add:', (e as Error).message))
      .finally(() => {
        projectAddsBusy = false;
      });
  }, 1000);

// Local scripts that outlive a restart (scripts/republish-public.ps1) report to the orchestrator by dropping a
// text file in data/orchestrator-inbox; each is sent once as a system message, then renamed *.sent.
const inbox = path.join(cfg.dataDir, 'orchestrator-inbox');
// While one is being delivered it is *.sending: one left so by a crash is sent again.
let inboxBusy = false;
const inboxSent = new Set<string>();
setInterval(async () => {
  // A dry run leaves the copied inbox alone: those notes are the real portal's.
  if (!store.orchestratorId || isDryRun || inboxBusy) return;
  inboxBusy = true;
  try {
    const names = await fileStamps.names(inbox).catch(() => []);
    for (const name of names.filter((n) => /\.(txt|sending)$/.test(n) && !inboxSent.has(n)).sort()) {
      const file = path.join(inbox, name);
      const sending = file.replace(/\.txt$/, '.sending');
      let text = '';
      try {
        text = (await fs.promises.readFile(file, 'utf8')).replace(/^\uFEFF/, '').trim();
        if (file !== sending) await fs.promises.rename(file, sending);
      } catch {
        continue; // being written; next tick
      }
      const id = store.orchestratorId;
      if (!id) return;
      if (text) {
        try {
          sessions.send(id, text.slice(0, 8000), 'system');
        } catch (e) {
          console.warn(`orchestrator inbox: could not deliver ${name}: ${(e as Error).message}`);
        }
        await fileWrites.allWithin(10 * 60_000);
      }
      const left = path.basename(sending);
      inboxSent.add(left);
      await fs.promises.rename(sending, sending.replace(/\.sending$/, '.sent')).then(() => inboxSent.delete(left), (e: Error) => console.warn(`orchestrator inbox: ${left} stays: ${e.message}`));
    }
  } finally {
    inboxBusy = false;
  }
}, 5000);

/** The managers, for the E2E harness (e2e/server.ts) to set up states no browser can reach (a blocked editor). */
export const internals = { cfg, store, sessions, machines, agents, providers, max, server };

// Data files a crash damaged and that were restored from an earlier version (server/durable.ts). The owner hears at
// once (a push and their own orchestrator); the restart summary carries the same lines to the dispatcher.
let recoveriesTold = 0;
function takeRecoveryLines(): string[] {
  const fresh = dataRecoveries.slice(recoveriesTold);
  recoveriesTold = dataRecoveries.length;
  return fresh.map(describeRecovery);
}
function tellOwnerRecovered(text: string) {
  // A dry run tells nobody (no push, no orchestrator): the log has it, where the migration's check reads it.
  if (isDryRun) return void console.warn(`dry run: ${text}`);
  notifier.host('Data restored after a crash', text);
  if (!cfg.orchestrator.notifyOnWorkerEvents) return;
  try {
    agents.orchestrators.toPeople([identity.owner()], `[data restored] ${text}`);
  } catch (e) {
    console.warn(`could not tell the owner about the data recovery: ${(e as Error).message}`);
  }
}
// A file read on demand (users.json, api-keys.json, machine-tokens.json) can be healed later: the dispatcher hears too.
setInterval(() => {
  const lines = takeRecoveryLines();
  if (!lines.length) return;
  const text = `DATA RESTORED: ${lines.join(' ')}`;
  tellOwnerRecovered(text);
  if (isDryRun) return;
  const orch = store.orchestratorId;
  if (orch) {
    try {
      sessions.send(orch, `[data restored] ${text}`, 'system');
    } catch {
      // no orchestrator right now; the push went out
    }
  }
}, 60_000).unref();

// Resume what the last server recorded (or report what a crash cut off), once the managers are up.
// After a stop that was not clean (no resume file: a power cut, a crash, a kill), make one from what the last
// server left (the sessions it had mid-turn, the editors that were up) and resume those too; an update that
// was pending then is retried first (docs/restart.md).
setTimeout(() => {
  try {
    if (isDryRun) {
      // A dry run resumes nothing, retries no update and leaves the copied resume files as they are.
      const recovered = takeRecoveryLines();
      if (recovered.length) tellOwnerRecovered(`DATA RESTORED AFTER A CRASH: ${recovered.join(' ')}`);
      console.log('dry run: nothing resumed after the start (no restart note to anyone, no resumes, no pending update)');
      return;
    }
    const notes = host.elevated ? [`WARNING: the server is running elevated, so every orchestrator shell inherits admin rights: ${host.elevatedWhy ?? ''}`] : [];
    const recovered = takeRecoveryLines();
    if (recovered.length) {
      const text = `DATA RESTORED AFTER A CRASH (the last server was last alive ${lastAlive ? new Date(lastAlive.at).toISOString() : 'at an unknown time'}): ${recovered.join(' ')}`;
      notes.push(text);
      tellOwnerRecovered(text);
    }
    const clean = takeResumeFile(cfg.dataDir);
    const pending = takePendingRestart(cfg.dataDir);
    // w5887: the restart's done line, and its downtime as a sample for the next estimate.
    deployNotice.booted({ running: appVersion().sha, resumeAt: clean?.at, update: clean?.update });
    if (clean) {
      agents.resumeAfterRestart(clean, cutOff, { head: bootHead, version: appVersion().version }, notes);
      return;
    }
    const cause = describeUncleanStop({ lastAliveAt: lastAlive?.at, bootAt: Date.now() - os.uptime() * 1000, host: os.hostname() });
    if (!mayRecoverUnclean(cfg.dataDir)) {
      // A second unclean stop within 30 minutes: maybe a crash loop. Report only, as before.
      notes.push(`Cause: ${cause}. This is the second unclean stop within 30 minutes, so nothing was resumed or restarted automatically (crash-loop guard)${pending ? `, and the pending update (${pending.reason}) was not retried` : ''}.`);
      agents.resumeAfterRestart(undefined, cutOff, { head: bootHead, version: appVersion().version }, notes);
      return;
    }
    const f = agents.uncleanResumeFile(cutOff, cause, lastAlive?.at, bootHead);
    console.warn(`unclean stop: ${cause}; ${f.sessions.length} session(s) to bring back${pending ? `; retrying the pending update (${pending.reason})` : ''}`);
    if (pending && !host.elevated) {
      // Hand it to the supervisor as a clean update would, with everything to bring back in the resume file.
      writeResumeFile(cfg.dataDir, { ...f, reason: pending.reason, update: true });
      fs.writeFileSync(path.join(cfg.dataDir, 'update.request'), new Date().toISOString());
      closePageSocketsForRestart();
      max.close();
      intake.close();
      store.flush();
      flushSessionRevs();
      spend.flush();
      usage.flush();
      fileWrites.settleSync();
      process.exit(0);
    }
    agents.resumeAfterRestart(f, cutOff, { head: bootHead, version: appVersion().version }, notes);
  } catch (e) {
    console.error('resume after restart:', e);
  }
}, 2000);
// The last line of the start (w3855): what ran since the loop watch began was the start itself, before the server listened.
loopWatch.started();
