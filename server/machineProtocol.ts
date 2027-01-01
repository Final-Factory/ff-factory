// The WebSocket protocol between the portal (server/machines.ts) and a machine daemon
// (machine/daemon.ts). JSON messages, one per frame. Types only, plus the version constant.
import type { RunnerHoldReport } from '../shared/runnerHold.ts';
import type { CiRunnerPlan, CiRunnersReport } from '../shared/ciRunnerCounts.ts';
import type { DiskUsageAnswer as DiskUsageAnswerWire } from '../shared/diskUsage.ts';
import type { ComputerFileOrder, ComputerFilesAnswer } from '../shared/computerFiles.ts';
import type { MachineConfigReport } from '../shared/machineConfig.ts';
import type { AgentCensus } from './agentCensus.ts';
import type { LongRunHold } from '../machine/longRunHold.ts';
import type { MoveRescueReport } from './moveRescue.ts';
import type { OutsideWatchConfig } from '../machine/outsideWatch.ts';
import type { PortalPinStatus } from '../machine/portalPin.ts';
import type { CatalogTool, LaunchSpec } from './launch.ts';
import type { AccountIdentity } from './usage.ts';
import type { StaleContext } from './staleOutput.ts';
import type { SessionOwner } from './resumable.ts';
import type { RemoteVoiceStatus } from '../shared/voice.ts';
import type { SteamClient } from '../shared/steam.ts';
import type { SelfRebootInfo } from '../shared/selfReboot.ts';
import type { DesktopSession } from '../shared/desktop.ts';
import type { GhAppToken } from '../shared/githubAppRoute.ts';
import type { TimedRunOrder, TimedRunReport } from '../shared/timedRun.ts';
import type { BenchHourRow } from '../shared/benchHours.ts';
import type { ProcessThrottleEvent } from '../shared/processThrottle.ts';
import type { UsageSample } from '../shared/usageHistory.ts';
import type { HeavyBar, ShellBars } from '../shared/workSettings.ts';
import type { FfuSlotClearResult } from '../shared/ffuSlotClear.ts';
import type { AttachmentRef, BenchLock, FfuSlotsReport, BenchPriority, BenchQueueReport, NoTimedRuns, TimedAskMark, BenchState, BenchWarning, CompactionTrigger, CleanupSummary, HostHealth, HostStats, ImageFile, ImageInput, Machine, MachinePause, LiveStageStep, MachineSandbox, PermissionMode, PersonPlayReport, PlayerCacheReport, PlanUsage, Requester, SandboxPoolSettings, SessionInfo, TranscriptEvent, UnitySlotsReport, WorkerFenceReport } from '../shared/types.ts';

/**
 * w8913 S4: one other project's share of a machine, as its parent daemon counts it (machine/childDaemons.ts): its agents
 * mid-turn there, its cap and reserve, and whether its child daemon runs. The hub counts these against the machine's total
 * and shows them in list_machines and the Machines view (docs/multi-project.md §6).
 */
export interface ProjectOccupancy {
  project: string;
  workers: number;
  cap: number;
  reserve: number;
  running: boolean;
  /** w11648: the places its parent keeps free for it now (steadyFfu), over `workers`; absent: none. They count as taken for everyone else. */
  kept?: number;
}

/**
 * Bumped when what the portal and a daemon send each other changes (machineProtocol.test.ts fails until someone
 * decides: a bump, or a new fingerprint for a change both sides ignore safely). Only a protocol outside the range
 * both sides serve makes a daemon outdated (OLDEST_DAEMON_PROTOCOL, OLDEST_PORTAL_PROTOCOL; w605), never its commit.
 * 4: the daemon reports its Mac's load (`stats`), its own Claude login's plan usage (`usage`) and its agents' rate
 * limits (a `rateLimit` signal).
 * 5: machine sandboxes (docs/machines.md, "Machine sandboxes"): `sandbox` ops, `sandbox` on `switch` and `unity`, the
 * pool settings in `welcome`, and the daemon's `sandboxes` snapshots. A protocol-4 daemon would ignore the sandbox
 * field of a switch or unity message and act on the main clone, so the portal never sends one to it.
 * 6: the portal's own host as a machine (docs/beast-machine.md): the `adopt` and `release` sandbox ops (a worktree
 * that already exists is taken into the pool, or dropped from it, without touching the folder), and the pool
 * settings' `maxAgents`, `librarySeed`, `librarySeedCopy`, `librarySeedGB`, `belowNormal` and `protectedPaths` (and, w5614, `slotRepos`, which an older daemon ignores: it makes worktrees; w6411, `commitCheck`, which an older daemon ignores: it has no commit check; w7026, `playerMaxFps`, which an older daemon ignores: its timed legs run uncapped; w7026, `playerRefusedArgs`, which an older daemon ignores: it does not check a leg's flags, the portal does).
 * 7: attachments (docs/attachments.md): `attachments` on `send`, which the daemon fetches into the place's Inbox
 * (GET /machine/attachments/<id> with its token) before the message goes to the agent, and the `fetch_attachment` tool.
 * A protocol-6 daemon would drop them, so the portal never sends it any.
 * 8: `relocate` (w466, docs/machines.md "Moving the portal"): a connected daemon is told the portal's new URL, keeps it
 * in its daemon.json and dials it, its agents running on; it falls back to the URL before if the new one never answers. * Also (w466, unreleased with it): `guard` in the hello, a daemon running the host guard (machine/hostGuard.ts: BEAST's
 * sandbox drive, its disks, the browser reaper), and its `host_report` and `host_health` messages.
 * 9: `clear_batch` as a `unity` action (w791): the daemon looks for the sandboxes' orphaned or hung `-batchmode` builds that
 * hold Unity slots and ends them. A protocol-8 daemon would take any unknown action for a start of the sandbox's editor,
 * so the portal never sends it one.
 * Also (w615, no bump): a daemon's GPU Whisper, `voice` in the hello and `voice` status messages, which an older portal
 * ignores, and `transcribe`/`voice_warm`, which the portal sends only to a daemon that offered it.
 * Also (w656, no bump): `saveWork` in the hello and `save_work`, sent only to a daemon that offered it, answered by
 * `save_result`, which an older portal never asks for and drops.
 * Also (w11633, no bump): `ownGithub` in the hello and `own_github`, the daemon's own vault GitHub token, sent only to a daemon
 * that offered it. The `gh_login` an older daemon still sends (w1463) is dropped.
 * Also (w2459, no bump): `steam_client`, the machine's Steam client and signed-in account, which an older portal drops.
 * Also (w6792, no bump): `self_reboot`, whether the machine may reboot itself when its daemon stays stuck and when it last
 * did (or would have), which an older portal drops.
 * Also (w1519, no bump): `ghApp` in the hello and `gh_app_tokens`, GitHub App installation tokens, sent only to a daemon that
 * offered it.
 * Also (w1596, no bump): `selfUpdate` in the hello, and `self_update` and `daemon_control`, sent only to a daemon that offered
 * it, answered by `self_update_ack`, `self_update_report` and `daemon_control_result`, which an older portal never asks for.
 * Also (w1996, no bump): `bench_hours`, the machine's exclusive-bench cost per UTC hour, which an older portal drops.
 * Also (w4672, no bump): `self_update_offer`, the hello's `selfUpdate` sent later, when the install record could not be read
 * at the hello (its Dev Drive not yet attached); an older portal drops it.
 * Also (w4922, no bump): `test_history`, a sandbox's local test run for the portal's per-test history, which an older portal
 * drops (the daemon sends it again later), answered by `test_history_ack`, which an older daemon drops.
 * Also (w5576, no bump): `portalPin` in the hello (machine/portalPin.ts), which an older portal ignores.
 * Also (w5640, no bump): `steamInstall` in the hello, and action `install` and `account` (the build account to set up) in
 * `steam_upload`, sent only to a daemon that offered it.
 * Also (w5551, no bump): `steamUpload` in the hello and `steam_upload`, sent only to a daemon that offered it, answered by
 * `steam_upload_state`, which an older portal drops.
 * Also (w6727, no bump): `steamStart` in the hello and `steam_start`, sent only to a daemon that offered it, answered by
 * `steam_start_result`, which an older portal never asks for.
 * Also (w7650, no bump): `runnerAdopt` in the hello and `ffu_runner_adopt`, sent only to a daemon that offered it,
 * answered by `ffu_runner_adopt_result`, which an older portal never asks for.
 * Also (w10137, no bump): `claudeSmoke` in the hello and `claude_smoke`, sent only to a daemon that offered it,
 * answered by `claude_smoke_result`, which an older portal never asks for and drops.
 * Also (w10073, no bump): `ffuQueued?: number[]` on `welcome` and `resumable` (portal to daemon, optional): priority
 * ranks of portal-queued FFU requests that can run on the machine, for contended ffu-slot freeing. An older daemon
 * ignores it; an older portal omits it.
 */
export const PROTOCOL_VERSION = 9;

/**
 * The oldest daemon protocol this portal still drives (w605). A daemon is versioned by this protocol, not by the commit
 * it was installed from: one from another commit whose protocol is in range takes, starts and resumes agents like a
 * current one, and the portal only says an update is available. The portal gates each newer feature on the daemon's
 * own protocol (SANDBOX_PROTOCOL and the rest below), so at least the previous protocol keeps working: raise this only
 * when the portal can no longer drive a daemon that old.
 */
export const OLDEST_DAEMON_PROTOCOL = 7;

/**
 * The oldest portal protocol a daemon still serves (w605), sent in its hello as `oldestPortal`: a daemon updated before
 * its portal keeps working with it. Raise it only when the daemon needs something an older portal never sends.
 */
export const OLDEST_PORTAL_PROTOCOL = 7;

/**
 * Why a daemon and a portal speaking `portal` cannot work together, or undefined (w605): the daemon's protocol is older
 * than the oldest the portal drives, or the daemon no longer serves a portal that old. Another commit is no reason.
 */
export function protocolProblem(daemon: { protocol: number; oldestPortal?: number }, portal = PROTOCOL_VERSION, oldestDaemon = OLDEST_DAEMON_PROTOCOL): string | undefined {
  if (!(daemon.protocol >= oldestDaemon)) return `it speaks protocol ${daemon.protocol}, and this portal needs ${oldestDaemon} or later`;
  if (daemon.oldestPortal !== undefined && daemon.oldestPortal > portal) return `it speaks protocol ${daemon.protocol} and serves portals from protocol ${daemon.oldestPortal}, and this portal speaks ${portal}`;
  return undefined;
}

/** The oldest protocol that understands machine sandboxes. */
export const SANDBOX_PROTOCOL = 5;

/** The oldest protocol that fetches attachments (docs/attachments.md). */
export const ATTACHMENT_PROTOCOL = 7;

/** The oldest protocol that ends orphaned and hung batch builds on request (`unity clear_batch`, w791). */
export const BATCH_CLEAR_PROTOCOL = 9;

/** The oldest protocol that follows the portal to a new URL without a redeploy (`relocate`, w466). */
export const RELOCATE_PROTOCOL = 8;

/**
 * w8913: a cell's refusal of a socket says why in this header (server/index.ts). A cell answers only the hub; an
 * instance's own daemon still dialling it directly after the switch (scripts/instance/to-cell.ts) reads NOT_FROM_HUB.
 */
export const REFUSED_HEADER = 'x-ff-refused';
/** The cell's reason for a caller that is not the hub (server/cellIdentity.ts), in REFUSED_HEADER and its HTTP error. */
export const NOT_FROM_HUB = 'not from the hub';
/** What a daemon refused with NOT_FROM_HUB must do, for its log and its update job's report. */
export const cellRefusalNote = (portalUrl: string) =>
  `the portal at ${portalUrl} is a project's cell now and answers only the hub (${NOT_FROM_HUB}): this daemon must dial it through the hub, <hub>/p/<project>, its daemon.json portalUrl (docs/multi-project.md §4.6); its code is not the cause`;

/** How long a relocated daemon dials only its new URL before it tries the one before too, every other time. */
export const RELOCATE_FALLBACK_MINUTES = 10;

/**
 * Why `url` cannot be a portal URL a daemon dials, or undefined: a base URL (http(s), a host, no path), or a project's
 * cell behind the hub, `<hub>/p/<project id>` (w8913, docs/multi-project.md §4.6: an instance switched to a cell sends its
 * daemons there, since the cell answers only the hub).
 */
export function relocateProblem(url: string): string | undefined {
  if (!/^https?:\/\/[^/\s?#]+(?:\/p\/[a-z0-9][a-z0-9-]{1,31})?$/.test(url))
    return `"${url}" is not a portal base URL (http:// or https://, a host and port, no path but a project's /p/<id>), e.g. https://<host>.<tailnet>.ts.net`;
  try {
    new URL(url);
  } catch {
    return `"${url}" is not a URL`;
  }
  return undefined;
}

/** The version of the update over the daemon's link (w1596) a daemon offers in its hello as `selfUpdate`. */
export const SELF_UPDATE_VERSION = 1;

/** The settings an update over the link may change (w1596), as ops_worker machine_update names them; unset: carried. */
export interface LinkUpdateFlags {
  maxSandboxes?: number;
  maxAgentsPerSandbox?: number;
  maxUnity?: number;
  devDrive?: boolean;
  moveToDevDrive?: boolean;
  devDriveMaxGB?: number;
  /** The worker write fence on or off (w5377); unset: carried. A daemon that predates it passes it on to linkJob unchanged, and a linkJob that predates it does not write it. */
  workerFence?: 'on' | 'off';
  /** The worker caps' mode (w5554, docs/worker-caps.md): daemon.json `workerCaps`; unset: carried. A daemon that predates it ignores it. */
  workerCaps?: 'off' | 'warn' | 'enforce';
  /** The transcript lock on or off (w5702, docs/transcript-seal.md), Linux only: daemon.json `transcriptLock`; unset: carried. A daemon that predates it ignores it. */
  transcriptLock?: 'on' | 'off';
  /** The store lock's mode (w5614, docs/machines.md "Slot repos"), any OS: daemon.json `storeLock`; unset: carried. A daemon that predates it ignores it. */
  storeLock?: 'off' | 'warn' | 'on';
  /** The update lock's mode (w7121, docs/worker-install.md "The update lock"), any OS: daemon.json `updateLock`; unset: carried. A daemon that predates it ignores it. */
  updateLock?: 'warn' | 'enforce';
  /** The editor temp folder on or off (w5833), macOS and Linux only: daemon.json `editorTmpdir`; unset: carried. A daemon that predates it ignores it. */
  editorTmpdir?: 'on' | 'off';
  /** The sandbox editors' fence (w6340): daemon.json `editorFence` as 'true' (enforce) or 'false' (off), any OS; unset: carried. A string so that false is named on the wire, never dropped as unset. A daemon that predates it ignores it. */
  editorFence?: 'true' | 'false';
  /** macOS fenced workers' and sandbox editors' preference writes refused (w6340, w5659): daemon.json `workerPrefFence` as 'true' or 'false', macOS only; unset: carried. A daemon that predates it ignores it. */
  workerPrefFence?: 'true' | 'false';
  /** The path fence on, warn or off (w5863, w5899), macOS and Linux only: daemon.json `pathFence`; unset: carried. A daemon that predates it ignores it. */
  pathFence?: 'off' | 'warn' | 'on';
  /** Medium agents' own temp root and cargo home, warn or on (w5862, w5869; docs/worker-root.md), any OS: daemon.json `mediumAgentFolders`; unset: carried. A daemon that predates it ignores it. */
  mediumAgentFolders?: 'warn' | 'on';
  /** The daemon's own temp folder on or off (w6000), any OS: daemon.json `daemonTmpdir`; unset: carried. A daemon that predates it ignores it. */
  daemonTmpdir?: 'on' | 'off';
  /** A virtual disk in a Low tools child, warn or on (w5959, machine/lowIntegrity.ts toolsDiskPlan), Windows only: daemon.json `toolsDiskLock`; unset: carried. A daemon that predates it ignores it. */
  toolsDiskLock?: 'warn' | 'on';
  /** CI jobs first on a Windows CI-first machine, off, warn or enforce (w6110, machine/ciFirstWin.ts), Windows only: daemon.json `winCiFirst`; unset: carried. A daemon that predates it ignores it. */
  winCiFirst?: 'off' | 'warn' | 'enforce';
  /** The shared-cache lock's mode (w5615, docs/worker-root.md "Per-slot caches and the players broker"), any OS: daemon.json `sharedLock`; unset: carried. A daemon that predates it ignores it. */
  sharedLock?: 'off' | 'warn' | 'on';
  /** The ffu CI runners' scheduled tasks and listeners at Normal priority, off, warn or enforce (w6163, machine/runnerPriority.ts), Windows only: daemon.json `runnerPriority`; unset: carried. A daemon that predates it ignores it. */
  runnerPriority?: 'off' | 'warn' | 'enforce';
  /** What an idle agent adopted across a sharedLock switch gets, warn or on (w6305, w6287), any OS: daemon.json `hostRestage`; unset: carried. A daemon that predates it ignores it. */
  hostRestage?: 'warn' | 'on';
  /** The long-run route (w6367, machine/longRuns.ts), off, warn or on, any OS: daemon.json `longRuns`; unset: carried. A daemon that predates it ignores it. */
  longRuns?: 'off' | 'warn' | 'on';
  /** w7013: daemon.json `runnerEnvHeal` (machine/runnerHeal.ts), off, warn or enforce, any OS; unset: carried. A daemon that predates it ignores it. */
  runnerEnvHeal?: 'off' | 'warn' | 'enforce';
  /** w9597: daemon.json `runnerListenerHeal` (machine/runnerListenerHeal.ts), off, warn or enforce, any OS; unset: carried. A daemon that predates it ignores it. */
  runnerListenerHeal?: 'off' | 'warn' | 'enforce';
  /** w7344: daemon.json `workerSsh` (server/workerSsh.ts), off or refuse, any OS; unset: carried. A daemon that predates it ignores it. */
  workerSsh?: 'off' | 'refuse';
  /** w7019, w7745: daemon.json `runnerPlace` (machine/runnerPlace.ts), warn, move or off, any OS; unset: carried. A daemon that predates it ignores it. */
  runnerPlace?: 'warn' | 'move' | 'off';
  /** w5557, w7745: daemon.json `workerIntegrityLockGameData` (on is true, off is false); Windows only (taken on any OS, read on Windows); unset: carried. A daemon that predates it ignores it. */
  integrityLockGameData?: 'on' | 'off';
  /** w5703, w7745: Windows only (accepted and written on every OS, read on Windows): daemon.json workerTranscriptLabels: on labels projects Medium so a Low worker cannot plant a file there; lothsahn's heal (2026-12-03) turns it on, off is the way back (on is true, off is false); unset: carried. A daemon that predates it ignores it. */
  transcriptLabels?: 'on' | 'off';
  /** w6378: daemon.json `liveRunGuard`, off or warn (the default): whether a sandbox trim, release or delete logs a WARNING when a run of its worker still lives; any OS; unset: carried. A daemon that predates it ignores it. */
  liveRunGuard?: 'off' | 'warn';
  /** w7343: daemon.json `workerIsolation`: off, configs, home, path, configs+path or home+path (server/workerIsolation.ts); any OS; unset: carried. A daemon that predates it ignores it. */
  workerIsolation?: string;
  /** w6599: daemon.json `readLog`, off or warn (the default): the worker read log, which records what workers open outside the work folder and refuses nothing; Windows only; unset: carried. A daemon that predates it ignores it. */
  readLog?: 'off' | 'warn';
  /** w6412: daemon.json editorGitPackages: how a sandbox editor gets a git package its Packages/manifest.json names that Library/PackageCache lacks (machine/gitPackages.ts). warn (the default) only names the missing packages in the start note, unity status and the Package Manager dialog notice; on also fetches each into a mirror under <root>/cache-medium/git-packages with the daemon's own git and credential, and gives a Windows Low-integrity editor the workers' Git on PATH and a url.insteadOf to that mirror, so its Package Manager fetches without a credential; off looks at nothing (the way back). Takes effect at the editor's next start. Any OS; unset: carried. A daemon that predates it ignores it. */
  editorGitPackages?: 'off' | 'warn' | 'on';
  /** w5616: daemon.json `slotFence`, off (the default), warn or on: the per-slot write and signal fence, macOS and Linux only in effect, any OS writes it; on is not built yet, the daemon runs it as warn; unset: carried. A daemon that predates it ignores it. */
  slotFence?: 'off' | 'warn' | 'on';
  /** w11556: one project's rules on this computer, merged into daemon.json `childRuleModes` (shared/projectRules.ts has the form), any OS; unset: carried. A daemon that predates it ignores it. */
  projectRules?: string;
  /** w11505: daemon.json `ownTemp`, off (the default), warn or on, every OS; unset: carried. A daemon that predates it ignores it. each worker writes temp files only in its own folder <root>/tmp/ffa-<id> (docs/worker-fence.md "Own temp folder only"). warn logs what on would refuse and the hourly temp audit counts it, refusing nothing; on refuses it: on Windows the temp root takes no new file or folder from a worker, on macOS its per-user /var/folders temp folder is closed, on every OS a shell write to another folder in the temp root is refused with the right folder named; off (the default) is the way back. It applies to workers started after it. */
  ownTemp?: 'off' | 'warn' | 'on';
  /** w11589, Windows: daemon.json `sandboxRootLock`: whether a worker may make files and folders right in <root>/sandboxes and its agent-work, beside the other workers' folders (machine/sandboxRootLock.ts). warn (the default) changes no label and the sandbox root audit counts what on would refuse; on labels those two folders so that only the daemon makes things in them, and puts the old label back if its own check fails; off is the way back and stops the audit. Unset: carried. A daemon that predates it ignores it. */
  sandboxRootLock?: 'off' | 'warn' | 'on';
  /** w11592, Windows: daemon.json `ffuSlotsLock`: whether a worker may make files and folders right in <root>/ffu-sandboxes, beside the ffu slots (machine/ffuSlotsLock.ts). warn (the default) changes no label and the ffu slots audit counts what on would refuse; on (needs ffuSlotLease; warn without it) labels that folder so that only the daemon makes things in it, and puts the old label back if its own check fails; off is the way back and stops the audit. Unset: carried. A daemon that predates it ignores it. */
  ffuSlotsLock?: 'off' | 'warn' | 'on';
  /** w6913: daemon.json `helperHeal`, off, warn or on (the default): on, every update takes the installer's helper steps and an unattended one that finds the Windows computer off the baseline (firewall rules, slot config, the portal's key) asks one administrator prompt on its desktop; warn reports only and updates keep to what root.json remembers; off also says nothing; any OS writes it; unset: carried. */
  helperHeal?: 'off' | 'warn' | 'on';
  /** w6949: daemon.json `machineConfig`, warn (the default) or enforce: whether every update takes this machine's config file's chosen keys over daemon.json (docs/machine-config.md); enforce only with a person's go; unset: carried. */
  machineConfig?: 'warn' | 'enforce';
  /** w7076: daemon.json `machineConfigWriters`, warn (the default) or enforce: whether others who can write the machine config file hold it under machineConfig enforce (docs/machine-config.md); enforce only with lothsahn's go; unset: carried. */
  machineConfigWriters?: 'warn' | 'enforce';
  /** w7745: daemon.json and the machine config file `machineStandard`, warn or heal: warn stops the machine standard's heal on this machine (the way back), heal turns it on again; unset: carried. */
  machineStandard?: 'warn' | 'heal';
  /** w5616: daemon.json `slotClaudeHome`, off (the default), warn or on: each sandbox slot's own Claude Code home, every OS; warn makes the homes and fills them, moving no agent; on starts each sandbox agent in its slot's home once it is ready; unset: carried. A daemon that predates it ignores it. */
  slotClaudeHome?: 'off' | 'warn' | 'on';
  /** w5616 (lothsahn's answer on r406: lease one ffu slot to an FFU worker when it starts, writable by that worker only): daemon.json `ffuSlotLease`, every OS. on: ffu-slot take and release run in the daemon for the caller's session (the daemon writes the slot table, lock and shared clone), and each slot builds with its own cargo home; start: as on, and the daemon also takes an ffu slot for an ffu request's worker as its agent starts (lease stage 3); off or unset: the worker's ffu-slot writes them itself, as before. Takes effect at the daemon's next start; unset: carried. */
  ffuSlotLease?: 'off' | 'on' | 'start';
  /** w8814/w9593: daemon.json `ffuCacheShare`, every OS. cargo (w9593): ffu slots share one cargo home (`<root>/cache/ffu-shared/cargo`) while keeping each slot's target warm on release and the existing sccache store. on (w8814): shared cargo home plus one sccache store (`<root>/cache/ffu-shared/sccache`, capped, no SCCACHE_BASEDIRS), and a released slot's target folder is deleted. Off or unset: as before. Takes effect at the daemon's next start; unset: carried. */
  ffuCacheShare?: 'off' | 'cargo' | 'on';
  /** w5768: daemon.json `rustBuildJobs`, every OS: a whole number from 1 to 256 caps the parallel rustc and linker jobs of every worker the daemon starts (CARGO_BUILD_JOBS, FF_RUST_BUILD_JOBS); 0 clears it; unset: carried. A daemon that predates it ignores it. */
  rustBuildJobs?: number;
  /** w8623: daemon.json `ffuTakeSweepMode` (w8544, ffu-slot take's stale-unit sweep), every OS: off, warn (the daemon's default) or on, which deletes. Takes effect at the daemon's next start; unset: carried. */
  ffuTakeSweep?: 'off' | 'warn' | 'on';
  /** w8623: daemon.json `ffuFirstSweepMode` (w8522, the cleanup first step's stale-unit sweep of the ffu slots), every OS: off, warn (the daemon's default) or on, which deletes. Takes effect at the daemon's next start; unset: carried. */
  ffuFirstSweep?: 'off' | 'warn' | 'on';
  /** w8623: daemon.json `deadSlotCacheMode` (w8594, the slot caches' removal of a dead slot cache), every OS: off, warn (the daemon's default) or on, which deletes. Takes effect at the daemon's next start; unset: carried. */
  deadSlotCache?: 'off' | 'warn' | 'on';
  /** w8726: daemon.json `ffuTakeAdmissionMode` (ffu-slot take's admission by projected disk need, every OS): off, warn or on; the default is on (w10363); warn only logs "would wait"; on makes a take wait (exit 4) when the disk cannot hold the slot's cold build. Takes effect at the daemon's next start; unset: carried. */
  ffuTakeAdmission?: 'off' | 'warn' | 'on';
  /** w8741: daemon.json `runnerTargetMode` (w6291, rule ffu-runner-target: an idle FFU CI runner's cargo target, its stale units then the 24 GB cap), every OS: off (the daemon's default), warn (lists what on would take, ffu-runner-sweep-warn.json counts misses) or on, which deletes. w8825: a low pass's prune (w8507) of a runner target that has no CACHEDIR.TAG goes by it too: warn lists, on prunes its stale units. Takes effect at the daemon's next start; unset: carried. */
  runnerTargetCap?: 'off' | 'warn' | 'on';
  /** w11366: daemon.json `smallLeavingsMode` (w11175, server/smallLeavings.ts: lock files, replaced tool copies, old timed-run entries, homes of removed sandboxes, light-folder player slots), every OS: off, warn (the default on m5) or on (the daemon's default everywhere else), which deletes. Takes effect at the daemon's next start; unset: carried. */
  smallLeavings?: 'off' | 'warn' | 'on';
  /** w11366: daemon.json `playerCacheMode` (w11176, server/playerCacheRule.ts: shared player cache entries by the rule ff-leftovers shares), every OS: off, warn (the default on m5) or on (the daemon's default everywhere else), which deletes. Takes effect at the daemon's next start; unset: carried. */
  playerCache?: 'off' | 'warn' | 'on';
}

/**
 * What a worker install's update job (scripts/worker/linkJob.ts) left for its daemon to report (w1596): the installer's
 * run, and its rollback when the new daemon did not come back. `log`: the end of the job's output, never a credential.
 */
export interface LinkUpdateReport {
  id: string;
  form: 'update' | 'tools';
  commit: string;
  /** The daemon's commit before and after (its machine/VERSION). */
  before?: string;
  after?: string;
  ok: boolean;
  exit: number;
  /** The new daemon was not seen healthy, so the job put the code that ran before back: did it come back? */
  rollback?: 'ok' | 'failed';
  /**
   * w9199: the machine slept (a laptop on battery), so the job neither failed nor put anything back: before it began (nothing
   * changed), or during the wait for a new daemon that had started (the new code stays). The portal sends the update again later.
   * Absent from an older daemon's report.
   */
  deferred?: 'asleep';
  note?: string;
  /** The end of the job's log: since w5394 only this job's own section; an older daemon's holds earlier jobs' too. */
  log: string;
  /**
   * w5394: the settings this job's installer changed in daemon.json, one `+ key: value`, `- key: value` or
   * `~ key: before -> after` line each, values whole; [] when it said none changed. Absent from an older daemon's report, or
   * when the installer never got that far: read this job's section of `log` then (server/updateLog.ts).
   */
  settings?: string[];
  at: string;
}

/** What the daemon reports of a sandbox; the portal adds purpose and sessionIds (MachineSandbox). */
/** w11735: a daemon's answer to a message that may only go to a running process (LaunchSpec.liveOnly), when none runs. */
export const NOT_RUNNING = 'does not run here now, and this message may not start it (w11735)';
/** w11745: the daemon's answer (`failed`) for a message its session's stop caught before the process took it: nothing ran. */
export const STOPPED_BEFORE_START = 'stopped before it started (w11745)';

export type DaemonSandbox = Omit<MachineSandbox, 'purpose' | 'sessionIds'>;

/**
 * rateLimit (protocol 4): an agent there hit a rate limit, so the portal fetches the token's usage sooner.
 * tempSize (w3686, no bump): a worker's temp folder is over its threshold, arg { total, biggest, step } (server/tempSizeHook.ts); an older
 * portal re-emits it with no listener, and an older daemon or host never sends it.
 * workerCap (w5554, no bump): a worker's agent host hit one of its caps and ended its tools, arg { kind, limit, seen?, ended,
 * warn?, kernel? } (machine/workerCaps.ts); `warn`: warn mode, the cap would have been hit and nothing was ended; `kernel`:
 * Linux, the kernel acted and the host ended nothing. An older portal ignores it, and one that predates the two flags words a
 * warn hit as an enforced one (its ledger line says "ended 0").
 * junctionRm (w6266, no bump): a Windows worker's guard warned of an `rm -r` over a folder holding a junction, arg { line }
 * (server/junctionRmWarn.ts). The daemon writes the line to daemon.log and the portal to its own log, both of which outlast
 * the host (whose host.log goes with its folder). An older daemon or portal drops it.
 */
export type SignalName = 'turnEnd' | 'permission' | 'result' | 'ended' | 'rateLimit' | 'tempSize' | 'workerCap' | 'junctionRm';

/** Where a forwarded signal came from (w7104): the host start's key and its line's end in out.jsonl, in bytes. */
export type SignalPos = { host: string; at: number };

/** The refusal of unity and switch on a machine's main clone, by the portal and by the daemon (w536). */
export const MAIN_CLONE_NO_AGENTS = "a machine's main clone takes no agents (w536): give a sandbox";

/** w11377: a loose file outside any repository in a light agent folder, hashed off the daemon's main loop. */
export interface LooseFileHash {
  /** POSIX-style relative path inside the light folder. */
  path: string;
  size: number;
  sha256: string;
}

/**
 * w11705: whose light folder the sweep asks to delete. `workers`: every worker recorded there, as the portal knows them. `left`: those of
 * them that left it (server/placeAgain.ts leftLightFolder): they resume in a folder of their own, whatever still waits for them.
 */
export interface LightSweepAsk {
  workers: string[];
  left: string[];
}

/** w11377: a loose file whose bytes the portal verified in its AttachmentStore (record + blob of that size, non-player). */
export interface SavedLooseFile extends LooseFileHash {
  /** Attachment id in the portal's store, for the answer and log. */
  id: string;
}

export type ToDaemon =
  /**
   * w7002, enforce: the portal's values for the machine config file's portal section (a person changed them on the portal,
   * or the file leaves them out); null takes a key out. The daemon writes them only into a file its last trust check
   * trusted (machine/machineConfig.ts writeMachineConfigPortal) and sends its report again. An older daemon ignores it.
   */
  | { type: 'machine_config_portal'; values: Record<string, unknown>; seq?: number }
  /**
   * First message after connecting: the portal's sessions on this machine and where their transcripts end.
   * `maxSessions` (its name kept so an older daemon still reads it, w536): the machine's agent cap, which the daemon
   * applies to agents outside sandboxes (standing agents) with its sandboxes' mid-turn agents counted in.
   * `agentLimit` (w10894): the same number, meant as it stands: every agent mid-turn takes one slot. A daemon before it
   * doubles maxSessions for itself, so it is only laxer than the portal, which asks its own limit before every start.
   */
  /** `removed` (w11545): sessions the portal removed here, some maybe while this computer was offline: any that still runs is stopped. */
  /** `timedSent` (w11175): the timed runs whose results from this machine the portal holds. */
  /** w11647: the daemon's `mark` answered: its first `n` transcript lines are on the portal's disk. */
  /** `not`: sessions some of whose text it could not store. */
  | { type: 'marked'; n: number; not?: string[] }
  /** `marks` (w11647): this portal answers `mark`. */
  | { type: 'welcome'; marks?: true; machineId: string; removed?: string[]; timedSent?: string[]; maxSessions: number; agentLimit?: number; sessions: { id: string; lastSeq: number }[]; sandboxes?: SandboxPoolSettings | null; resumable?: string[]; wakes?: Record<string, string>; owners?: Record<string, SessionOwner>; mayReturn?: string[]; saidDone?: string[]; partKnown?: string[]; ffuQueued?: number[]; lightLimit?: number }
  /**
   * The sessions here whose temp folder must survive while they are stopped: a request they are on still waits for them
   * (server/resumable.ts, w1097). Sent in the welcome and again whenever the set changes; the daemon's sweep and clean-up
   * passes leave those folders (machine/daemon.ts cleanupGuard). An older daemon ignores it and sweeps as before.
   * `wakes` (w1196): the pending wake_me check-ins of the machine's sessions (ISO), sent with it and on each change: what
   * a stopped worker left running stays until its check-in is due (machine/leftovers.ts). An older daemon ignores it.
   * `owners` (w1379): each session of the machine with a request not yet closed, with every request it is on and its
   * status (server/resumable.ts ownersOf). The daemon writes it, with its own facts, to the file `ff-leftovers folders`
   * reads, so a clean-up worker's deletes are checked against the ledger. An older daemon ignores it.
   * `mayReturn` (w11174): sessions that may start again though no request or check-in names them (server/machines.ts
   * mayReturnOf). A daemon told none by its portal ends no program of a closed worker by nodePass.
   * `saidDone` (w11194): closed workers whose temp folder the daemon erases with no check for unsaved work: they were told so,
   * said DONE themselves, and every request they were on closed on that (server/saidDone.ts). Absent: none, every check stays.
   * `lightLimit` (w10895): the machine's limit on light agent folders while they are retired there; what a deleted folder
   * numbered above it left elsewhere is removed (machine/slotLeavings.ts). Absent: nothing more is judged left over.
   */
  | { type: 'resumable'; sessionIds: string[]; wakes?: Record<string, string>; owners?: Record<string, SessionOwner>; mayReturn?: string[]; saidDone?: string[]; ffuQueued?: number[]; lightLimit?: number }
  /**
   * Start the session's process if needed (from `spec`) and send it a message. `attachments` (protocol 7): files the
   * daemon fetches into `<spec.cwd>/Inbox/` first; the message then names where each is, or why it is not.
   */
  | { type: 'send'; info: SessionInfo; lastSeq: number; spec: LaunchSpec; text: string; from: 'human' | 'orchestrator' | 'system'; uuid: string; images?: ImageInput[]; requestedBy?: Requester; attachments?: AttachmentRef[]; /** w9491: start a NEW conversation (the daemon drops the resume id it kept): a move to the other engine. */ fresh?: true }
  /** Read an image file (under the daemon's roots) or list the recent ones: the Screenshots gallery and inline images. */
  /** sessionId: whose image, so its own temp folder counts too (older daemons ignore it). */
  | { type: 'fs'; id: string; op: 'read'; path: string; sessionId?: string }
  | { type: 'fs'; id: string; op: 'list'; dirs?: string[] }
  /** `pending` (w11745, no bump): stopped on purpose, so a message still on its way to starting it (its admission, its files) starts nothing either. */
  | { type: 'stop'; sessionId: string; pending?: boolean }
  /** `split` (w11563, no bump): some of its requests are in another portal, so what it left there is not ended. */
  | { type: 'remove'; sessionId: string; split?: boolean; /** Who asked, in words, for the daemon's log (w11600, no bump). */ by?: string }
  /** Interrupt an agent's turn; with an id, answered by interrupt_result (w3673: a daemon before it answers nothing). */
  | { type: 'interrupt'; sessionId: string; id?: string }
  /**
   * Compact a live, idle agent's conversation (w1469, the workers' automatic compaction, server/autoCompact.ts): Claude
   * Code's /compact with this focus. Sent only to a daemon whose hello offered `compact`; a session that is not live or is
   * mid-turn is left alone (the portal tries again after a later turn).
   */
  | { type: 'compact'; sessionId: string; focus: string; auto: { trigger: Exclude<CompactionTrigger, 'person' | 'claude'>; reason: string } }
  /**
   * Switch the clone's branch (server/switchBranch.ts); answered by switch_result. callerSessionId: the agent that called
   * switch_branch, mid-turn by definition, so not counted as busy (w422; older daemons ignore it and refuse their caller).
   * githubToken (w868, no bump): the GitHub token of the person the work is for, from the vault, for the switch's push and
   * fetch (as on save_work); absent, the machine's own login. An older daemon ignores it and uses its own login.
   * seatSessionIds (w4608, no bump): agents there on an agent seat (their open work is all not the game's, w1098: they work
   * in their own clone), which hold no switch up either; an older daemon ignores it and counts them.
   */
  | { type: 'switch'; id: string; branch: string; createFrom?: string; sandbox?: string; callerSessionId?: string; githubToken?: string; seatSessionIds?: string[]; /** w5068: the sandbox's branch is pushed to a side branch, not itself (switchBranch holdPush); an older daemon ignores it. */ holdPush?: string }
  /**
   * A sandbox (protocol 5, machine/sandboxes.ts), answered by sandbox_result: create (returns once recorded; progress
   * comes in `sandboxes` snapshots), delete (returns when it is gone), log (the tail of its editor log).
   */
  | { type: 'sandbox'; id: string; op: 'create'; sandbox: string; branch: string; base: string; seedLibrary: boolean; startUnity: boolean }
  | { type: 'sandbox'; id: string; op: 'delete'; sandbox: string; deleteBranch?: boolean; /** Who asked, in words, for the daemon's log (w11600, no bump). */ by?: string; /** w11600, a game sandbox: a person said to delete it and lose what is unsaved in it. An older daemon ignores it, and looks at nothing. */ lose?: boolean; /** w11600: for the push of what is saved before the delete, as on save_work. */ githubToken?: string; holdPush?: string; force?: boolean; /** w10659: a light folder whose worker still has open work (hello.lightRetire). */ retire?: boolean; /** w10896: its workers are finished: refuse everything unsaved in it, with its state mark (shared/folderState.ts). */ over?: true | 'warn'; /** w10896: the mark of the state a worker cleared. */ saved?: string; /** w10897: with `retire`, files outside every repository are copied to the temp folder of this one waiting worker ("warn": the refusal says so). An older daemon ignores both and refuses. */ looseFor?: string; loose?: 'warn' | 'on'; /** w11377: with `over`, loose files whose bytes are already in the portal's AttachmentStore; the daemon re-hashes before deleting and skips only exact matches. An older daemon ignores it and keeps the folder. */ savedLoose?: SavedLooseFile[]; /** w11705: the portal's sweep of finished workers' folders asks (LightSweepAsk). An older daemon ignores it, and asks only what it asked before. */ sweep?: LightSweepAsk; /** w11526: lightFolderCap.placed as the portal has it now; unset (an older portal, a person's delete) is "warn". An older daemon ignores it and only warns. */ placed?: 'off' | 'warn' | 'on' }
  | { type: 'sandbox'; id: string; op: 'log'; sandbox: string; lines: number }
  /**
   * Protocol 6: take a worktree that already exists into the pool as it is (the host migration): nothing on disk is
   * created, copied or deleted, and an editor already running on it is found by the next look.
   */
  | { type: 'sandbox'; id: string; op: 'adopt'; sandbox: string; path: string; branch: string; base: string; createdAt: string; logPath?: string }
  /** Protocol 6: forget a sandbox without touching its folder, branch or editor (the migration back). */
  | { type: 'sandbox'; id: string; op: 'release'; sandbox: string }
  /** w9596: rename a game sandbox in place (same-volume move, updates worktree/sandboxes.json/sidecars); sent only to daemons offering `renameSandbox`. */
  | { type: 'sandbox'; id: string; op: 'rename'; sandbox: string; to: string }
  /** Report git status now (after an agent turn), not at the next minute. */
  | { type: 'status_now' }
  | { type: 'mode'; sessionId: string; mode: PermissionMode }
  | { type: 'decide'; sessionId: string; requestId: string; allow: boolean; message?: string }
  | { type: 'rpc_result'; id: string; ok: boolean; text: string }
  /** The Unity editor of the machine's clone (machine/unity.ts); answered by unity_result. */
  | { type: 'unity'; id: string; action: 'status' | 'start' | 'stop' | 'restart' | 'clear_batch'; force?: boolean; sandbox?: string; session?: string }
  /** Watch this portal's host from outside (machine/outsideWatch.ts); null: this machine does not watch. Kept on the Mac. */
  | { type: 'outside_watch'; config: OutsideWatchConfig | null }
  /** The daemon's clean-up settings (server/cleanup.ts), at connect and when they change. Kept on the machine. */
  | { type: 'cleanup_config'; config: { everyMinutes: number; softFreeGB: number; staleOutput?: unknown; /** w11648 (machine/steadySlotTrim.ts): unset is "on". */ steadySlotTrim?: 'on' | 'off'; /** w11762 (server/rebuildableCaches.ts): unset is "on". */ rebuildableCaches?: 'on' | 'warn' | 'off'; /** w7100: unset (an older portal) is "warn". */ checkoutPin?: 'warn' | 'enforce' } }
  /** w10899: how many ffu build slots this machine may have (shared/ffuSlotCount.ts), at connect and when it changes. Kept on the machine. */
  | { type: 'ffu_slot_count'; count: number }
  /** w10898: its memory marks for builds beside a CI job, "8/12" or "off" (shared/ciMemorySetting.ts), at connect and when they change. Kept on the machine. */
  | { type: 'ci_memory'; marks: string }
  /**
   * w5916: a person's hold on this machine (config placement.hold, or a drain): its words, or null when there is none. At
   * connect, when it changes and every few minutes (the daemon lets a hold the portal stopped repeating lapse after 12 h).
   */
  | { type: 'runner_hold'; why: string | null }
  /**
   * w11545: a person's hold on new agents here (a drain of any scope, or config placement.hold), or null. The portal holds
   * its own agents by itself; the daemon holds the starts of the other portals' daemons on this computer (childAdmission.ts).
   */
  | { type: 'agents_hold'; why: string | null; until?: string }
  /** w9551: the ci_runners setting's plan for this machine's CI runners (shared/ciRunnerCounts.ts planRunners). */
  | { type: 'ci_runner_plan'; plan: CiRunnerPlan }
  /**
   * w7722, warn only: the portal's ssh key as this machine should authorize it, for the daemon's hourly audit
   * (machine/portalSshAudit.ts): the key's base64 (public), the portal's tailnet addresses, the mode (only warn: nothing
   * is refused or changed), and whether the portal uses this machine's ssh at all. At connect; an older daemon ignores it.
   */
  | { type: 'portal_ssh'; blob?: string; addrs: string[]; mode: 'warn' | 'enforce'; unused?: boolean }
  /** This machine's activity pause (w1574, config machines.activityPause): at connect and when it changes. */
  | { type: 'activity_config'; config: { enabled: boolean; idleMinutes: number } }
  /** The ledger's facts for the stale-output rules (w459): which requests are open and closed. At connect and every few minutes. */
  | { type: 'cleanup_context'; context: StaleContext }
  /**
   * Each worker's request priority on this machine (w1628), for its bench queue: the daemon writes it to
   * <root>/daemon/bench.queue/priorities.json (w5545), which the game repo's scripts/bench/bench_queue.py reads at every decision.
   */
  | { type: 'bench_priorities'; sessions: Record<string, BenchPriority>; singleWorker?: boolean; noTimedRuns?: NoTimedRuns; timedAsk?: TimedAskMark; personPlay?: { enabled: boolean; graceMinutes: number; who?: string }; workBars?: ShellBars; heavyBar?: HeavyBar }
  /**
   * A clean-up pass now (the orchestrator asked); answered by a `cleanup` report. With `id`, also by a `cleanup_result`
   * carrying the pass's summary; `dryRun`: plan only, nothing removed (older daemons ignore both and run a real pass).
   */
  | { type: 'cleanup_now'; id?: string; dryRun?: boolean }
  /**
   * w11640: remove the build output (`target/`) of these released ffu slots and nothing else, answered by an `ffu_slots_cleared`.
   * A message of its own, not a field on `cleanup_now`: an older daemon would ignore the field and run a whole real pass.
   */
  | { type: 'ffu_slots_clear'; id: string; slots: string[]; dryRun?: boolean; by: string }
  /** w10337: FFU work was just refused there for disk space: a low-space pass now, unless one runs or ran minutes ago, or a timed run holds it. An older daemon ignores it. */
  | { type: 'cleanup_room'; why: string }
  /** w8518: run `worker.ts prompt-rules --remove-gone` now (a worker's firewall_remove_gone), answered by a `remove_gone_result`. */
  | { type: 'remove_gone_now'; id: string }
  /**
   * w8091: the daemon's last du-style disk breakdown (machine/diskUsage.ts), answered by a `disk_usage_result`; `refresh`
   * starts a new scan too (at low priority, minutes on a big tree) unless one runs or ended in the last 10 min. An older
   * daemon ignores it (the portal times out).
   */
  | { type: 'disk_usage_now'; id: string; refresh?: boolean }
  /**
   * w11680: the attachment copies and (with `fixtures`) lab fixtures this computer holds, answered by `computer_files_result`; with
   * `remove`, that one file is removed if it is still the one listed (machine/computerFiles.ts). An older daemon never answers.
   */
  | { type: 'computer_files_now'; id: string; fixtures?: boolean; remove?: ComputerFileOrder }
  /**
   * w10137: run a minimal 1-turn Claude Code smoke session on this daemon's active `claude` binary (`server/claudeSmoke.ts`)
   * to verify the CLI starts and reports its resolved model id; sent only to a daemon whose hello offered `claudeSmoke`,
   * answered by `claude_smoke_result`.
   */
  | { type: 'claude_smoke'; id: string; model?: string; token?: string; timeoutMs?: number }
  /** w4922: the portal kept (ok) or refused for good a `test_history` file; either way the daemon deletes it. */
  | { type: 'test_history_ack'; sandbox: string; file: string; ok: boolean; error?: string }
  /**
   * A timed run for a play-only machine (w1946, server/timedRuns.ts, machine/timedRunner.ts): data only (pieces by hash, a
   * save, -ff switches, bounded settings); the daemon plays the fixed legs under its exclusive ticket. Sent only to a daemon
   * whose hello offered `timedRuns`. `timed_run_upload`: the upload its logs go back by.
   */
  | { type: 'timed_run'; order: TimedRunOrder }
  | { type: 'timed_run_upload'; id: string; uploadId: string; chunkBytes?: number }
  /**
   * w3939 (server/labFixtures.ts, machine/labFixtures.ts): ask a machine that offered `labFixtures` about the nightly lab's
   * fixtures, the players' saves in `<root>/nightly-history/fixtures`. `list`: every file there with its SHA-256; `find`:
   * the one with this SHA-256. Answered by a `lab_fixture_result`. Read-only on its folder.
   */
  | { type: 'lab_fixture'; id: string; op: 'list' | 'find'; sha256?: string }
  /** w3939: send the fixture with this SHA-256 over this upload (PUT /machine/attachments/uploads/<uploadId>); answered by a `lab_fixture_sent`. */
  | { type: 'lab_fixture_upload'; id: string; sha256: string; uploadId: string; chunkBytes?: number }
  /**
   * w2218: stop a timed run the portal no longer waits for (it gave up on it, moved it, finished it, or never knew it): a
   * queued one is dropped, the current one ends its leg and gives its ticket back, answered by a timed_run_done not ok. An
   * older daemon ignores it.
   */
  | { type: 'timed_run_cancel'; id: string; why: string }
  /**
   * w3715: take back the granted bench ticket a stopped worker's background work holds: the daemon writes the ticket's
   * `revoked` file (bench_queue.py gives it back) and, if it is still there 90 s later, ends its helper's process tree. Only
   * that worker's own ticket (`session` must match it), never a harness ticket. An older daemon ignores it.
   */
  | { type: 'bench_revoke'; ticket: string; session: string; why: string }
  /** Dial the portal at this base URL from now on (protocol 8, w466); answered by relocate_result, then the link closes. */
  | { type: 'relocate'; id: string; url: string }
  /** How often the daemon polls its Mac's own Claude login's plan usage (config usagePollMinutes), at connect and when it changes. */
  | { type: 'usage_config'; config: { everyMinutes: number } }
  /** Poll that usage now (the usage meters' Refresh); answered by a `usage` report. A daemon before these ignores both. */
  | { type: 'usage_now' }
  /**
   * A dictation clip for this machine's GPU Whisper (w615, machine/voice.ts), answered by transcribe_result. Sent only to a
   * daemon whose hello or `voice` status offered it, so an older daemon never gets one. `audio`: a 16-bit PCM WAV, 16 kHz
   * mono, in base64 (300 s at most); `prompt`: Whisper's vocabulary. Neither is logged. `fast`: a live pass (w3712), decoded greedily.
   */
  | { type: 'transcribe'; id: string; audio: string; prompt?: string; language?: string | null; fast?: boolean }
  /** A recording started on the portal: load the model now if it is not loaded (w615). */
  | { type: 'voice_warm' }
  /**
   * Commit and push a sandbox's uncommitted work on `branch` before the portal releases it (w656, server/saveWork.ts),
   * answered by save_result. Refused while an agent there has a process. Sent only to a daemon whose hello offered
   * `saveWork`, so an older daemon never gets one. `holdPush` (w5067, no bump: an older daemon ignores it and pushes the
   * branch as before): why the branch must not move on origin now (its PR's CI runs), so the save goes to a side branch.
   */
  | { type: 'save_work'; id: string; sandbox: string; branch: string; message: string; githubToken?: string; holdPush?: string }
  /**
   * w6998 (no bump): the move rescue of a worker whose request moves off this computer (machine/moveRescue.ts): read its
   * checkouts and temp folder, and with `save` push what is not on origin to rescue branches and publish its temp folder's
   * files. Answered by move_rescue_result. Sent only to a daemon whose hello offered `moveRescue`.
   */
  | { type: 'move_rescue'; id: string; session: string; request: string; sandbox?: string; branch?: string; save: boolean; githubToken?: string; maxBytes?: number }
  /**
   * The urgent release lane's Steam login check or upload (w5551, server/steamUpload.ts, docs/steam-upload.md), checked by
   * the portal first: the daemon copies `runs` (each inside the calling session's sandbox or temp folder) into `<root>/steam`,
   * checks them with ffbox ffrelease-check.py and runs ffbox ffsteam.py there, with `secrets` (FFSTEAM_PASSWORD and
   * FFSTEAM_GUARD_SECRET from the vault, which no agent's environment holds) and `guardCode` in that process only. Answered
   * by steam_upload_state. Sent only to a daemon whose hello offered `steamUpload`.
   */
  | { type: 'steam_upload'; id: string; action: 'check' | 'upload' | 'install'; session: string; sandbox?: string; version?: string; app?: 'main' | 'demo'; runs?: Partial<Record<'windows' | 'mac' | 'linux', string>>; live?: string; preview?: boolean; secrets: Record<string, string>; guardCode?: string; githubToken?: string; account?: string }
  /**
   * Start the machine's installed Steam client in the logged-in desktop session at Medium (w6727, machine/steamStart.ts,
   * docs/machines.md "Starting the Steam client"): a person's named operation (ops_worker steam_start). It names no path and
   * no arguments; `why` is only logged. Answered by steam_start_result. Sent only to a daemon whose hello offered `steamStart`.
   */
  | { type: 'steam_start'; id: string; why?: string }
  /**
   * w7650 (machine/runnerAdopt.ts, docs/machines.md "Adopting a registered ffu runner"): a person's named operation
   * (ops_worker ffu_runner_adopt): finish the install of an ffu runner a worker registered, at the daemon's integrity. It
   * names only the runner (ffu-[a-z0-9-]+); `why` is only logged; `githubToken`, the person's vault token, only reads the
   * pinned installer when the machine's gh cannot. Answered by ffu_runner_adopt_result. Sent only to a daemon whose hello
   * offered `runnerAdopt`.
   */
  | { type: 'ffu_runner_adopt'; id: string; name: string; why?: string; githubToken?: string }
  /** GitHub App installation tokens for this machine's runs (w1519, docs/github-apps.md): the whole set, each time it changes. */
  | { type: 'gh_app_tokens'; tokens: GhAppToken[] }
  /**
   * The vault GitHub token the daemon's own git and gh use (w11633, machine/vaultGithub.ts), after each hello that offered
   * `ownGithub` and whenever it changes. `label` is its vault name and last four; `missing` says why there is none;
   * `vaultOnly` is config machines.githubVaultOnly there: with no token, refuse rather than use the computer's own login.
   */
  | { type: 'own_github'; token?: string; label?: string; missing?: string; vaultOnly?: boolean }
  /**
   * A live view (w1398, docs/live-view.md), answered by `live_result`. start: stream the sandbox's running game to the
   * portal at /machine/live/<liveId>; stop; command: one of the game's live commands (look.material.list|set|reset), with
   * `note` (who moved which knob) written into the session's conversation, held for its next message and counted as
   * activity. Sent only to a daemon whose hello offered `liveView`, so an older daemon never gets one. idleClose (w1746, only
   * to a daemon whose hello offered `liveIdleClose`): the view sat idle `minutes`; save and quit the sandbox's editor, or
   * answer "skipped: <why>". The view stays; the editor starts again at the next message to a worker in that sandbox.
   * stage and restage (w1839, only to a daemon whose hello offered `liveRestage`; an older daemon would take an unknown op
   * for a start): stage replaces the view's stage recipe (`stage`, also given on start); restage sets the view up again from
   * it with no worker turn, answers at once, and says how it went in `live_staged`.
   * keep (w1839, only to a daemon whose hello offered `liveKeep`): write the moved value of `material`'s property `name` into
   * the material's .mat file in the sandbox (the game's look.material.keep says which file), answering `{ path, change }`;
   * `note` goes to the agent as a system line.
   */
  | { type: 'live'; id: string; op: 'start' | 'stop' | 'command' | 'idleClose' | 'stage' | 'restage' | 'keep'; liveId: string; sessionId: string; sandbox: string; fps?: number; width?: number; materials?: string[]; command?: string; note?: string; minutes?: number; stage?: LiveStageStep[]; material?: string; name?: string }
  /**
   * Update this worker install (w1596, docs/worker-install.md "Updates over the daemon's link"): fetch the portal's code as
   * a git bundle (GET /machine/update/<sha256> with this machine's credential), check its SHA-256 and size and that it holds
   * `commit`, then run the installer's form in a job outside the daemon (a scheduled task, a LaunchAgent) that puts the old
   * code back when the new daemon does not come back. Answered by self_update_ack at once and self_update_report when the
   * job ends (from the daemon that runs then). `tools`: the agent tools only, nothing restarted. Sent only to a daemon whose
   * hello offered `selfUpdate`.
   */
  | { type: 'self_update'; id: string; form: 'update' | 'tools'; commit: string; bundle: { sha256: string; size: number }; flags?: LinkUpdateFlags }
  /**
   * Restart this daemon (its agents run on and the next daemon takes them back), or unload it as removing the machine does
   * over ssh: its supervisor stopped and unregistered, its agents ended, its files kept. Answered by daemon_control_result
   * before it goes (w1596). Sent only to a daemon whose hello offered `selfUpdate`.
   */
  | { type: 'daemon_control'; id: string; action: 'restart' | 'uninstall' | 'read-fence-off' | 'read-fence-warn' | 'read-fence-on' }
  /**
   * w8913 S3 (docs/multi-project.md §5): this machine is assigned to `project`. The parent daemon writes its child daemon's
   * config in a sibling of its root and starts it (machine/childDaemons.ts), `cap` agent slots and `reserve` of the machine's,
   * dialling `<portal>/p/<project>` with `token`, the project cell's credential for this machine, kept only in the child's
   * secrets folder. Sent only to a daemon whose hello offered `childDaemons`; never for Final Factory.
   */
  | { type: 'project_assign'; project: string; cap: number; reserve: number; token: string; profile?: 'light' | 'full' }
  /** w8913 S3: the assignment is over: the child daemon stops; its folder stays. Sent only to a daemon that offered `childDaemons`. */
  | { type: 'project_unassign'; project: string; /** w11573: do not wait for its workers: end those that still run. Sent only to a daemon that offered `projectForce`. */ force?: boolean }
  /**
   * w8913 S3: every project this machine is assigned to, at each welcome: a listed one takes its cap and reserve. A child of a
   * project in `gone` stops (unassigned while the link was down). One in neither list goes on (w11567); a daemon from before that
   * stops every child not in `projects`. Sent only to a daemon that offered `childDaemons`.
   */
  | { type: 'project_sync'; projects: { project: string; cap: number; reserve: number; profile?: 'light' | 'full' }[]; gone?: string[] }
  /**
   * w8913 S5a (docs/multi-project.md §4.6): the hub's secret for a remote cell this machine runs (an instance put under the
   * hub in place). The daemon keeps it in `<root>/secrets/cells/<project>/hub-secret` (machine/cellSecrets.ts), the file the
   * instance's config cellMode.secretFile names. Sent at each welcome while the project lists this machine as its cell's,
   * only to a daemon whose hello offered `cellSecrets`.
   */
  | { type: 'cell_secret'; project: string; secret: string };

/** A live view a daemon runs (w1509), as its hello reports it. */
export interface DaemonLiveView {
  liveId: string;
  sessionId: string;
  sandbox: string;
  fps: number;
  width: number;
  materials: string[];
  state: 'starting' | 'live' | 'holding' | 'stopped';
  detail: string;
  frames: number;
  /** Its stage recipe (w1839), absent while it has none. */
  stage?: LiveStageStep[];
}

export type FromDaemon =
  /**
   * `catalog`: the MCP tools this daemon can serve (protocol 3+). info.daemon is the commit it was deployed from, which
   * only tells the portal an update is available (w605). `oldestPortal` (w605): the oldest portal protocol it serves;
   * an older daemon sends none.
   */
  | {
      type: 'hello';
      protocol: number;
      oldestPortal?: number;
      /** Its agents run in agent hosts that outlive it (w605, machine/agentHost.ts): a restart of it stops none. */
      agentHosts?: boolean;
      info: NonNullable<Machine['info']>;
      home: string;
      live: string[];
      catalog?: string[];
      guard?: boolean;
      /** Its GPU Whisper for the portal's mic (w615, daemon.json `voice`): absent when it is off. An older portal ignores it. */
      voice?: RemoteVoiceStatus;
      /** It saves a sandbox's uncommitted work on request (w656, `save_work`). An older portal ignores it. */
      saveWork?: boolean;
      /** It runs the move rescue (w6998, `move_rescue`). An older portal ignores it. */
      moveRescue?: boolean;
      /** Its move rescue's "on" stage carries the w7016 review's fixes (w6998): without it the portal only reads. */
      moveRescueSave?: boolean;
      /** It streams a sandbox's running game for a live view (w1398, `live`). An older portal ignores it. */
      liveView?: boolean;
      /** It closes a Live view's idle editor on request (w1746, `live` op idleClose) and reopens it at the next turn. An older portal ignores it. */
      liveIdleClose?: boolean;
      /** It sets a Live view up again from its stage recipe on request (w1839, `live` ops stage and restage). An older portal ignores it. */
      liveRestage?: boolean;
      /** It writes a kept Live view knob into the sandbox's .mat on request (w1839, `live` op keep). An older portal ignores it. */
      liveKeep?: boolean;
      /** w6727: it starts the installed Steam client in its desktop session on a person's ask (steam_start). */
      steamStart?: boolean;
      /** w7650: it adopts a registered ffu runner on a person's ask (ffu_runner_adopt); a Windows machine with a profile. */
      runnerAdopt?: boolean;
      /** w10137: it runs a Claude Code smoke session on request (`claude_smoke`), answered by `claude_smoke_result`. An older portal ignores it. */
      claudeSmoke?: boolean;
      /**
       * The live views it runs now (w1509): a portal that restarted takes them back, and one whose views are missing here
       * (this daemon restarted) starts them again. An older daemon sends none; an older portal ignores it.
       */
      liveViews?: DaemonLiveView[];
      /** It keeps GitHub App installation tokens for its runs (w1519, `gh_app_tokens`). An older portal ignores it. */
      ghApp?: boolean;
      /** It starts no process from a spec marked `liveOnly` (w11735, launch.ts): the message then goes back. An older portal ignores it. */
      liveOnly?: boolean;
      /** It holds a standing agent on the Antigravity CLI to its rules (w11751). Without it the portal starts standing agents there on Claude only. */
      standingAgy?: boolean;
      /** Its own git and gh run on a vault token the portal sends (w11633, `own_github`). An older portal ignores it. */
      ownGithub?: boolean;
      /** It compacts an idle agent's conversation on request (w1469, `compact`) and says a compaction's turn end in `signal` `meta`. An older portal ignores it. */
      compact?: boolean;
      /** It runs timed runs on a play-only machine (w1946, `timed_run`), and the ones it holds now, running first. An older portal ignores both. */
      timedRuns?: boolean;
      timedActive?: string[];
      /** w7026: when the computer booted (os.uptime): a timed run it was playing before then went down with the machine. An older portal ignores it. */
      bootedAt?: string;
      /** It runs the urgent lane's Steam check and upload itself (w5551, `steam_upload`). An older portal ignores it. */
      steamUpload?: boolean;
      /** It runs steam_upload's `install` (w5640). */
      steamInstall?: boolean;
      /** It holds the nightly lab's fixtures (w3939, `<root>/nightly-history/fixtures`, never on C:) and serves `lab_fixture` and `lab_fixture_upload`. An older portal ignores it. */
      labFixtures?: boolean;
      /** It makes, reports and deletes light agent folders (w5924, machine/lightFolders.ts; ids agent1, agent2, ...). An older portal ignores it, and the portal places agent-only work in a light folder only where it is set. */
      lightFolders?: boolean;
      /** w9596: it supports renaming a game sandbox in place (`sandbox` op `rename`). An older portal ignores it. */
      renameSandbox?: boolean;
      /** w10659: its light folder delete takes `retire`. An older daemon would ignore the word and check less, so the portal retires folders only where it is set. */
      lightRetire?: boolean;
      /** w8913 S3: it starts and supervises child daemons for the projects this machine is assigned to (`project_assign`). An older portal ignores it. */
      childDaemons?: boolean;
      /** w10802: this daemon is a child daemon started and rolled by its parent daemon on the hub (skipped by cell MachineRollout). */
      childManaged?: boolean;
      /** w8946: it supports a full-profile child daemon taking over game sandboxes & Unity in place (`profile: 'full'`). */
      fullProfileChild?: boolean;
      /** w11545: this daemon and a full-profile child know each other's workers on the root they share. The hub assigns a full profile only to a daemon that says so. */
      fullProfileShared?: boolean;
      /** w11880: it supports multiple full-profile child daemons on one machine (Final Factory on the shared root; other full-profile projects on their own sibling roots `ff-<project>`). */
      multiFullProfile?: boolean;
      /** w11573: it can carry out a disconnect by force (`project_unassign` with `force`). */
      projectForce?: boolean;
      /** w8913 S5a: it keeps the hub's secret of a remote cell on this machine (`cell_secret`). An older portal ignores it. */
      cellSecrets?: boolean;
      /** Its owner's pause (w1532, machine/pause.ts): from its tray, its schedule or a person's input. An older portal ignores it. */
      pause?: MachinePause;
      /** It updates, restarts and unloads itself on the portal's word over this link (w1596, `self_update`, `daemon_control`): the version. An older portal ignores it. */
      selfUpdate?: number;
      /**
       * w5546: it takes daemon_control `read-fence-off` / `read-fence-warn` / `read-fence-on`, the worker read fence's live mode. Sent
       * only to a daemon that says so: an older one reads any action but restart as uninstall.
       */
      readFenceSwitch?: boolean;
      /** The portal hosts it follows and what pinning would have refused (w5576, machine/portalPin.ts). An older portal ignores it. */
      portalPin?: PortalPinStatus;
      /** A worker root install (w513): its folders, so a record made without a deploy learns them. */
      /** `ssh` (w4674): whether its installer set up the portal's ssh (root.json); absent from an older daemon or an unreadable root.json. */
      layout?: { root: string; appDir: string; repoPath: string; tempDir?: string; sandboxes?: SandboxPoolSettings | null; ssh?: boolean };
    }
  /** Its host guard has news for people (protocol 8, w466): the drive gone or back, disk space, a reaped browser. Relayed like the portal's own guard's. */
  | { type: 'host_report'; title: string; body: string }
  /** Its pause changed (w1532): paused or running, why, until when. A paused machine is held and its workers hand back. */
  | { type: 'pause'; pause: MachinePause }
  /** The tray turned the activity pause on or off (w1574): the portal keeps it as this machine's machines.activityPause. */
  | { type: 'activity_set'; activity: { enabled: boolean; idleMinutes: number } }
  /** Its host guard's state, when it changes (protocol 8, w466). */
  | { type: 'host_health'; health: Pick<HostHealth, 'checkedAt' | 'sandboxRoot' | 'level' | 'detail' | 'blocked'> }
  /** w5916: what a person's hold does to its CI runners (draining, stopped), at welcome and when it changes; null: no hold. */
  | { type: 'runner_hold'; report: RunnerHoldReport | null }
  /** w9551: each CI runner installed on the machine and its live state (machine/ciRunnerScale.ts). */
  | { type: 'ci_runners'; report: CiRunnersReport }
  /** Its worker write fence's state, at welcome and when it changes (w5555): a failed one holds its sandbox workers. */
  | { type: 'worker_fence'; fence: WorkerFenceReport }
  /**
   * w8913 S3: a child daemon's state, as its parent saw it: not linked to its cell within 10 minutes of a start (a failed
   * rollout of that project on this machine, which fails nothing of the parent's), or an assignment it could not carry out.
   */
  | { type: 'project_rollout'; project: string; ok: boolean; why?: string }
  /** w11573: a project_unassign waits: what of the project still runs on this machine (session ids and sandboxes, never what they work on). An older portal ignores it. */
  | { type: 'project_leaving'; project: string; since?: string; running: { id: string; sandbox?: string; what: string }[] }
  /** w11545: a project_unassign is carried out: nothing of the project runs here, and its credential can go. */
  | { type: 'project_unassigned'; project: string }
  /** w8913 S5a: whether it kept a remote cell's secret (`cell_secret`): the file it wrote, or why not. */
  | { type: 'cell_secret_saved'; project: string; ok: boolean; file?: string; why?: string }
  /** w7002: its machine config report again (as the hello's info.machineConfig), once its trust check is done; w7038: and when it changed since the last one sent. */
  | { type: 'machine_config'; machineConfig: MachineConfigReport }
  /** w7093: its baseline again (as the hello's info.baseline), when a late helper read finished and every hour. */
  | { type: 'baseline'; baseline: unknown }
  /** w7722: the portal ssh key audit's one line (machine/portalSshAudit.ts auditLine): read, judged, nothing refused. */
  | { type: 'portal_ssh_audit'; line: string; warnings: number; at: string; mode?: 'warn' | 'enforce' }
  /** The session's current record (the daemon's AgentSession changed it). */
  | { type: 'session'; info: SessionInfo; live: boolean }
  | { type: 'event'; sessionId: string; event: TranscriptEvent }
  /** w11647: it has sent `n` transcript lines (`event`, `amend`); answered by `marked` once they are on the portal's disk (machine/delivery.ts). */
  | { type: 'mark'; n: number }
  | { type: 'amend'; sessionId: string; seq: number; patch: Partial<TranscriptEvent> }
  | { type: 'delta'; sessionId: string; text: string }
  /**
   * `pos` (w7104): which host start sent it (`host`, the daemon's key for that start, kept in its folder's daemon.key) and
   * where its line ends in that host's out.jsonl (`at`). A daemon killed between forwarding a signal and saving
   * daemon.signalled leaves the next daemon to read it again; the portal drops a signal at or before the last one it took
   * from the same host start. An older daemon, or a host folder from before it, sends none, and nothing is dropped.
   */
  | { type: 'signal'; name: SignalName; sessionId: string; arg?: unknown; meta?: { compaction?: CompactionTrigger }; pos?: SignalPos }
  /** A send the daemon could not carry out (limit, bad spec). `host_start` (w691): no agent host could be started for it. */
  | { type: 'failed'; sessionId: string; error: string; reason?: 'host_start'; uuid?: string }
  /** An MCP tool call to be answered by the portal. */
  // w9813: or one of the GitHub throttle's calls (server/ghThrottleHub.ts GH_RPC_METHODS), or ff-pr merge's clash check
  // (server/staleFiles.ts mergeCheckRpc, w11479 and w11697), or ff-eval moveTrial's sign-in (server/evalAgy.ts, w11759), which no
  // MCP tool has.
  | { type: 'rpc'; id: string; sessionId: string; method: CatalogTool | 'gh_permit' | 'gh_done' | 'gh_runs' | 'gh_jobs' | 'pr_clash' | 'eval_agy'; args: Record<string, unknown>; rescue?: string }
  | { type: 'status'; git?: Machine['git'] }
  /** An image a session produced (a tool result), stored by the portal under this id before the event naming it. */
  | { type: 'image'; sessionId: string; id: string; mediaType: string; data: string }
  | { type: 'switch_result'; id: string; ok: boolean; error?: string; from?: string; to?: string; notes?: string[] }
  /** The answer to save_work (w656): the commit made (none when there was nothing to save), or why not. */
  | { type: 'save_result'; id: string; ok: boolean; error?: string; sha?: string; files?: number; pushed?: boolean; notes?: string[] }
  /** The answer to move_rescue (w6998): what it found and saved, or why it could not run. */
  | { type: 'move_rescue_result'; id: string; ok: boolean; error?: string; report?: MoveRescueReport }
  /** The daemon took the new portal URL (kept in its daemon.json) and is about to dial it, or why not (protocol 8). */
  | { type: 'relocate_result'; id: string; ok: boolean; error?: string }
  | { type: 'fs_result'; id: string; ok: boolean; error?: string; mediaType?: string; data?: string; files?: ImageFile[] }
  | { type: 'unity_result'; id: string; ok: boolean; text: string }
  /**
   * What became of an interrupt (w3673): `delivered`, its agent's host was given it (or the agent in this daemon); `stopped`,
   * its turn ended within the daemon's wait; `text` says so in words for the one who asked.
   */
  | { type: 'interrupt_result'; id: string; delivered: boolean; stopped: boolean; text: string }
  /** The daemon's own Unity watch: a hang or crash noticed, an automatic restart, the budget spent. */
  | { type: 'unity_event'; text: string; restarted: boolean; sandbox?: string }
  /** Every sandbox of the machine, whenever one changes (protocol 5): a full snapshot, at most maxSandboxes entries. */
  | { type: 'sandboxes'; list: DaemonSandbox[]; /** w11545: the project whose daemon on this machine has its game sandboxes now, so none is listed. */ handedOver?: string; disk?: { level: 'ok' | 'warn' | 'critical'; freeBytes?: number }; /** w10895: what deleted light folders left that is still on disk, and why. */ leavings?: { path: string; why: string }[] }
  | { type: 'sandbox_result'; id: string; ok: boolean; text: string; /** w11377: loose files outside any repository in a refused finished-worker light-folder delete. An older portal ignores it. */ looseFiles?: LooseFileHash[]; /** w11377: true when those hashed loose files are the only reason the folder was kept. */ onlyLoose?: boolean }
  /** The sandbox pool did something the orchestrator should hear of (the disk guard, an idle editor stopped). */
  | { type: 'sandbox_event'; text: string; sandbox?: string; checkpoint?: boolean }
  /**
   * The Mac's CPU, RAM, GPU and disk (server/system.ts), every 15 s (protocol 4+). `unity` (w469): every Unity editor
   * there against max_unity, and the launches waiting for a slot (machine/unitySlots.ts); an older daemon sends none.
   * `benchLock` (w1600): its bench lock while a timed run holds it (machine/benchLock.ts). `bench` (w1835): its bench
   * queue's mode, holders and waiters (machine/benchState.ts), for the machine view. `projects` (w8913 S4): the other
   * projects' child daemons there and their agents mid-turn (machine/childDaemons.ts occupancy); only while it runs any.
   */
  | { type: 'stats'; stats: HostStats; ciMemory?: string; unity?: UnitySlotsReport; benchLock?: BenchLock; benchQueue?: BenchQueueReport; benchWarnings?: BenchWarning[]; bench?: BenchState; personPlay?: PersonPlayReport; playerCache?: PlayerCacheReport; ffuSlots?: FfuSlotsReport; agents?: AgentCensus; longRuns?: LongRunHold[]; longRunsUnknown?: string; projects?: ProjectOccupancy[] }
  /** w11689: the live agents a night runs under, on its own (also before a turn's end), and why the list may miss one. */
  | { type: 'long_runs'; longRuns: LongRunHold[]; longRunsUnknown?: string }
  /** The plan usage of the Mac's own Claude login (not the host token), every config usagePollMinutes and on usage_now (protocol 4+). */
  | { type: 'usage'; account: AccountIdentity; usage: PlanUsage }
  /** A clean-up pass finished; `notice` only when it could not get above the soft threshold (then the orchestrator is told). */
  | { type: 'cleanup'; summary: CleanupSummary; notice?: string }
  /** A clean-up pass in full, as the daemon logged it (w459): kept on the portal too, where people can see it. */
  | { type: 'cleanup_log'; entry: Record<string, unknown> }
  /** w9269: ci first lowered/raised or bench quiet suspended/resumed an agent session's processes (portal_logs process_throttle). */
  | { type: 'process_throttle'; event: ProcessThrottleEvent }
  /** w9691: 10-minute machine usage sample (also written locally to <appDir>/logs/usage-history.jsonl). */
  | { type: 'usage_sample'; sample: UsageSample }
  /** w9691: recent local usage samples sent on welcome so portal restarts leave no gaps (portal deduplicates by `at`). */
  | { type: 'usage_history_sync'; samples: UsageSample[] }
  /** The answer to a `cleanup_now` with an id (w459). */
  | { type: 'cleanup_result'; id: string; ok: boolean; summary?: CleanupSummary; error?: string }
  /** w11640: the answer to an `ffu_slots_clear`: what went (or would go) and why each other slot stayed. */
  | { type: 'ffu_slots_cleared'; id: string; ok: boolean; result?: FfuSlotClearResult; error?: string }
  /** w8518: the answer to a `remove_gone_now`: the run's whole output (both lists, every removed: and kept line). */
  | { type: 'remove_gone_result'; id: string; ok: boolean; output: string; error?: string }
  /** The answer to a `disk_usage_now` (w8091): the last breakdown kept, and the scan running now. */
  | { type: 'disk_usage_result'; id: string; ok: boolean; answer?: DiskUsageAnswerWire; error?: string }
  /** The answer to a `computer_files_now` (w11680). */
  | { type: 'computer_files_result'; id: string; ok: boolean; answer?: ComputerFilesAnswer; error?: string }
  /** w10137: the answer to a `claude_smoke` health check. An older portal drops it. */
  | { type: 'claude_smoke_result'; id: string; ok: boolean; cliVersion?: string; sdkVersion?: string; modelId?: string; error?: string; durationMs?: number }
  /** A timed run's progress, its end (the table, the legs, the logs' size and hash) and the logs' attachment (w1946). */
  | TimedRunReport
  /** The answer to a `lab_fixture` (w3939): the fixtures it holds that match, or why not. An older portal drops it. */
  | { type: 'lab_fixture_result'; id: string; ok: boolean; files?: { name: string; size: number; sha256: string }[]; error?: string }
  /** A steam_upload job's progress and end (w5551): its phase, its last lines (redacted), steam-upload.json's facts. */
  | { type: 'steam_upload_state'; id: string; state: 'running' | 'done' | 'failed'; phase?: string; said?: string; result?: Record<string, unknown>; error?: string }
  /** The end of a `lab_fixture_upload` (w3939): the attachment the portal made of it, or why it did not arrive. */
  | { type: 'lab_fixture_sent'; id: string; attachmentId?: string; error?: string }
  /**
   * What the machine's exclusive bench tickets cost it, per UTC hour for the last 72 h (w1996, machine/benchHours.ts): at
   * connect and every hour. The portal merges the hours (server/benchHoursStore.ts). An older portal drops it.
   */
  | { type: 'bench_hours'; rows: BenchHourRow[] }
  /**
   * w8920: what one `ff-eval` run spent (machine/evalRuns.ts), a model eval the daemon ran on the session's own Claude
   * credential: charged to the session's request in the spend ledger (server/spend.ts recordExtra) like its own turns.
   * An older portal drops it.
   */
  | { type: 'eval_cost'; sessionId: string; runId: string; script: string; usd: number; tokens: { in: number; out: number; cr: number; cw: number }; models?: Record<string, { usd: number; in: number; out: number; cr: number; cw: number }>; calls: number; at: number }
  /**
   * One local test run a sandbox's editor recorded (w4922, machine/testHistorySpool.ts, the game repo's
   * Assets/Editor/TestHistoryRecorder.cs): the file's name and its JSON as written. The portal keeps it in the per-test
   * history (server/testHistory.ts) and answers `test_history_ack`; the daemon then deletes the file.
   */
  | { type: 'test_history'; sandbox: string; file: string; record: string }
  /** w4922: a test run's running file, at first sight, so the portal tags it with the workers in its sandbox then. No answer. */
  | { type: 'test_history_started'; sandbox: string; file: string }
  /** A line the ffdiscord CLI appended to the Mac's Max events file (docs/max.md), forwarded as is; the portal validates it. */
  | { type: 'max_event'; line: string }
  /** Its GPU Whisper's state, when it changes (w615): loaded, unloaded for the editors' VRAM, installing. An older portal drops it. */
  | { type: 'voice'; status: RemoteVoiceStatus }
  /** The answer to a `transcribe` (w615): the text and timings, or why not (the portal then uses its own CPU). */
  | { type: 'transcribe_result'; id: string; ok: boolean; error?: string; text?: string; audioSeconds?: number; seconds?: number; model?: string; device?: string; loadSeconds?: number }
  /** The answer to a `live` (w1398): the command's result text (JSON for look.material.list), or why not. */
  | { type: 'live_result'; id: string; ok: boolean; text: string }
  /** The answer to a `steam_start` (w6727): already running, started, refused or failed, and what the daemon saw. */
  | { type: 'steam_start_result'; id: string; ok: boolean; state: 'already' | 'started' | 'refused' | 'failed'; text: string }
  /** The answer to an `ffu_runner_adopt` (w7650): adopted, already, refused or failed, and what the daemon did. */
  | { type: 'ffu_runner_adopt_result'; id: string; ok: boolean; state: 'adopted' | 'already' | 'refused' | 'failed'; text: string }
  /**
   * The machine's Steam client (w2459, machine/steamClient.ts): installed, running, the signed-in account id and display
   * name, never its login name, and its desktop session (locked or not: shared/desktop.ts). After each reading that changed
   * them (every 2 minutes) and after each hello. An older portal drops it; an older daemon sends no desktop.
   */
  | { type: 'steam_client'; steam: SteamClient; desktop?: DesktopSession }
  /**
   * Whether this machine reboots itself when its daemon stays stuck (w6792, shared/selfReboot.ts): eligible and why, the mode,
   * a stuck episode going on, the guard holding it, and the last reboot (or, warn only, the one it would have done). What the
   * supervisor wrote (Windows), or why not (macOS, Linux); when it changes (read every 30 s) and after each hello.
   */
  | { type: 'self_reboot'; selfReboot: SelfRebootInfo }
  /** A live view's state when it changes (w1398): live, holding (detail says why), stopped. An older portal drops it. */
  | { type: 'live_state'; liveId: string; state: 'starting' | 'live' | 'holding' | 'stopped'; detail: string; frames: number }
  /** A live view set up again from its recipe (w1839): whether it worked, why not, how long, and how long each leg took (ms). An older portal drops it. */
  | { type: 'live_staged'; liveId: string; ok: boolean; detail: string; ms: number; legs: Record<string, number> }
  /** The hello's `selfUpdate`, sent later (w4672): its install record is readable again. An older portal drops it. */
  | { type: 'self_update_offer'; selfUpdate: number }
  /** The update's bundle checked and its job started, or why not (w1596): nothing was changed then. */
  /** `reason` (w10940, no bump) says which refusal it is when the portal treats it differently: 'scan-timeout', the git fence's
   * scan of the checkout's config ran into its time limit. An older portal ignores it, an older daemon sends only `error`. */
  | { type: 'self_update_ack'; id: string; ok: boolean; error?: string; reason?: 'scan-timeout' }
  /** An update job ended (w1596): sent by the daemon that runs afterwards, on its link, until the portal has it. */
  | { type: 'self_update_report'; report: LinkUpdateReport }
  /** The answer to daemon_control (w1596), before the daemon goes. */
  | { type: 'daemon_control_result'; id: string; ok: boolean; error?: string };
