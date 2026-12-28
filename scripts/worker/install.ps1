<#
.SYNOPSIS
  Install an FF Factory worker on this Windows PC, everything under one root folder (w513, docs/worker-install.md).

.DESCRIPTION
  Asks once for what it needs (the root folder, the portal's URL, this machine's credential, the limits), checks every
  prerequisite and changes nothing if one is missing, then: creates the root, clones the game repo into it, installs
  the daemon as a scheduled task at your logon with its folders in the root, adds the Windows Firewall rules for the
  fixed player slots (one administrator prompt) and waits for the portal to see the machine. Safe to run again.

  Run it from a normal PowerShell (not "Run as administrator"). One command, from anywhere:
    irm https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/install.ps1 | iex
  or from a clone of ff-factory:
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\worker\install.ps1

  Every run writes its whole output, with no credential in it, to <root>\logs\install-<time>-<random>.log (the newest 30
  are kept; a run refused before the root holds an install writes it to the temp folder as ff-worker-install-*.log) and
  prints that path last (w8016). Run at a person's PowerShell prompt it leaves the window open and puts its exit code in
  $LASTEXITCODE; run with -File, -Command, -NonInteractive or from a pipe, it exits with that code as before.

.PARAMETER CredentialFile
  A file holding the credential, for an unattended run (tests). Without it the credential is asked for, hidden.

.PARAMETER SshHost
  The name the portal reaches this PC by over ssh (default: its tailnet name). -NoSsh sets up no portal ssh (w568).

.PARAMETER Update
  Update the install that is there (w613, docs/worker-install.md "Updating"), also from an ssh session, elevated or not:
    & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/install.ps1))) -Update -Root D:\ffw -MachineConfig warn
  It asks nothing: every setting, the credential and the task's user come from the install. -MaxSandboxes,
  -MaxAgentsPerSandbox, -MaxUnity change those; -WorkerFence on|off sets the worker write fence; -DaemonRef (default: the
  pinned -Ref, else the commit the portal runs).
  -Ref <full commit id> (w5516) pins the installer and the daemon code to that exact commit and refuses when it cannot check
  it out; the portal's rollout fetches this script at its own verified commit and passes it:
    & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.ps1))) -Update -Ref <commit> -Root D:\ffw -MachineConfig warn

.PARAMETER Tools
  Publish the latest agent tools (final-factory-agents' plugins) for Claude Code on this PC, and change nothing else
  (w1476, docs/worker-install.md "The agent tools"): -Tools -Root D:\ffw. The portal runs it after every verified deploy.

.PARAMETER Owner
  Elevated (an administrator's ssh session): the user what the install makes is given to. An update defaults to the
  user the daemon's task runs as.
.PARAMETER VoiceWhisper
  Whisper on this PC's GPU for the portal's mic (w615, docs/voice.md): a model name (large-v3-turbo) turns it on, off
  turns it off. Left out: a re-run keeps what the daemon has (a new install: off).
.PARAMETER WorkerFence
  With -Update (w5377), or on a fresh install (w7001): turn the worker write fence on or off, as ops_worker machine_update
  worker_fence does. On sets this PC's daemon.json key (workerIntegrity: low, Low integrity level), off removes it. Left
  out: the install keeps what it has (a fresh install: off).
.PARAMETER WorkerCaps
  With -Update (w5554, docs/worker-caps.md): set the per-worker memory, process and temp-disk caps' mode in daemon.json
  (workerCaps), as ops_worker machine_update worker_caps does: warn (the default when absent: measure and report only),
  enforce (limits and kills) or off (nothing). Left out: the install keeps what it has.
.PARAMETER StoreLock
  With -Update (w5614, docs/machines.md "Slot repos"): set the store lock in daemon.json (storeLock), as ops_worker
  machine_update store_lock does: on makes the main clone read-only to the Low integrity workers once every sandbox is a
  slot repo (held off until then), warn refuses nothing and logs each write the daemon did not make, off opens it again.
  Left out: the install keeps what it has.
.PARAMETER UpdateLock
  With -Update (w7121, docs/worker-install.md "The update lock"): set the update lock's mode in daemon.json (updateLock), as
  ops_worker machine_update update_lock does: enforce refuses an update while another live updater holds the daemon's
  update lock after its 15 min wait, changing nothing; warn waits the same and then goes on. Takes effect from the update
  after this one. Left out: the install keeps what it has (warn if it has none).
.PARAMETER SharedLock
  With -Update (w5615, docs/worker-root.md "Per-slot caches and the players broker"): set the shared-cache lock in
  daemon.json (sharedLock), as ops_worker machine_update shared_lock does: each sandbox gets its own copy-on-write clone of
  the tool caches and players are installed and launched by the daemon; warn logs worker writes to the shared caches,
  players, seed and tools, on makes those read-only to workers, off opens them again. Left out: the install keeps what it has.
.PARAMETER HostRestage
  With -Update (w6305, docs/worker-root.md "After a sharedLock switch"): set what the daemon does with an idle agent
  adopted across a sharedLock switch in daemon.json (hostRestage), as ops_worker machine_update host_restage does: on
  ends that agent between turns, never mid-turn, so its next message starts a host on the new mode; warn (the default)
.PARAMETER LongRuns
  With -Update (w6367, machine/longRuns.ts): set the long-run route in daemon.json (longRuns), as ops_worker machine_update
  long_runs does: the route that starts a sanctioned long run (the nightly) outside its worker's agent host; warn (the
  default) logs and refuses so the caller starts it as before, on starts it, off refuses; warn or off is the way back.
  Left out: the install keeps what it has.
  only logs it (the recovery). Left out: the install keeps what it has.
.PARAMETER RunnerEnvHeal
  With -Update (w7013, machine/runnerHeal.ts): set daemon.json runnerEnvHeal, as ops_worker machine_update runner_env_heal
  does: enforce restarts an idle runner whose live temp environment differs from what the daemon wrote, once per value,
  never mid-job; warn (the default) only logs it, the way back; off looks at nothing. Left out: the install keeps what it has.
.PARAMETER WorkerIsolation
  With -Update (w7343): set daemon.json's workerIsolation, as ops_worker machine_update worker_isolation does: off (the
  default), configs, home, path, configs+path or home+path (home carries configs): each sandbox worker's own gitconfig, gh, npm and
  temp (configs), HOME and USERPROFILE (home), the profile's PATH entries last (path). Left out: the install keeps what it has.
.PARAMETER WorkerSsh
  With -Update (w7344, server/workerSsh.ts): set daemon.json workerSsh, as ops_worker machine_update worker_ssh does:
  refuse has this machine's worker sessions refused ssh, scp, sftp and ssh git remotes, and their git's ssh program
  refuses (GitHub ssh URLs go over https); off (the default) is the way back. Left out: the install keeps what it has.
.PARAMETER LiveRunGuard
  With -Update (w6378): set daemon.json's liveRunGuard, as ops_worker machine_update live_run_guard does: warn (the
  default) logs a WARNING when a sandbox trim, release or delete would hit a sandbox where a run of its worker still
  lives; off looks at nothing (the way back). Left out: the install keeps what it has.
.PARAMETER ReadLog
  With -Update (w6599): set daemon.json's readLog, as ops_worker machine_update read_log does: warn (the default)
  records what workers open outside the work folder and not on its allowlist, refusing nothing; off runs no ETW
  session (the way back). Left out: the install keeps what it has.
.PARAMETER EditorGitPackages
  With -Update (w6412): set daemon.json's editorGitPackages, as ops_worker machine_update editor_git_packages does: how a
  sandbox editor gets a git package its Packages/manifest.json names that Library/PackageCache lacks (machine/gitPackages.ts).
  warn (the default) only names the missing packages in the start note, unity status and the Package Manager dialog notice;
  on also fetches each into a mirror under <root>/cache-medium/git-packages with the daemon's own git and credential, and
  gives a Windows Low-integrity editor the workers' Git on PATH and a url.insteadOf to that mirror, so its Package Manager
  fetches without a credential; off looks at nothing (the way back). Takes effect at the editor's next start. Left out: the
  install keeps what it has.
.PARAMETER SlotFence
  With -Update (w5616): set daemon.json's slotFence, as ops_worker machine_update slot_fence does: the per-slot write and
  signal fence on macOS and Linux (docs/worker-fence.md "Per-slot fence"); any OS writes it. warn logs each change in the root
  folders the per-slot fence would close to every sandbox worker, whoever made it, and refuses nothing; on is the enforcing fence, not built yet (the daemon runs it as
  warn); off (the default) stops the watch. Takes effect at the daemon's next start. Left out: the install keeps what it has.
.PARAMETER ProjectRules
  With -Update (w11556): one connected project's own rules on this computer, as ops_worker machine_update project_rules does:
  <project>:fence=<off|warn|on>+github=<off|warn|on>+program=<own|main>, one or more, merged into daemon.json's childRuleModes
  (docs/multi-project.md 3.2). Left out: the install keeps what it has.
.PARAMETER OwnTemp
  With -Update (w11505): set daemon.json's ownTemp, as ops_worker machine_update own_temp does, every OS: each worker writes
  temp files only in its own folder <root>/tmp/ffa-<id> (docs/worker-fence.md "Own temp folder only"). warn logs what on would
  refuse, refusing nothing; on refuses it (on Windows the temp root takes no new file or folder from a worker); off (the default) is
  the way back. It applies to workers started after it. Left out: the install keeps what it has.
.PARAMETER SlotClaudeHome
  With -Update (w5616): set daemon.json's slotClaudeHome, as ops_worker machine_update slot_claude_home does: each sandbox
  slot's own Claude Code home, every OS (docs/worker-fence.md "Per-slot Claude Code home"). warn
  makes the homes under <root>/claude/ff-slots, which the tools publish fills with the plugins, and moves no agent; on starts
  each sandbox agent in its slot's home once that is ready; off (the default) keeps every agent in the shared home. Takes
  effect at the daemon's next start. Left out: the install keeps what it has.
.PARAMETER FfuSlotLease
  With -Update (w5616: lothsahn's answer on r406: lease one ffu slot to an FFU worker when it starts, writable by that worker
  only): set daemon.json's ffuSlotLease, as ops_worker machine_update ffu_slot_lease does, every OS. on: ffu-slot take and
  release run in the daemon for the caller's session (the daemon writes the slot table, lock and shared clone), and each
  slot builds with its own cargo home; start: as on, and the daemon also takes an ffu slot for an ffu request's worker as its agent starts (lease stage 3); off or unset: the worker's ffu-slot writes them itself, as before. Takes effect at
  the daemon's next start. Left out: the install keeps what it has.
.PARAMETER FfuCacheShare
  With -Update (w8814/w9593): set daemon.json's ffuCacheShare, as ops_worker machine_update ffu_cache_share does, every OS.
  cargo: ffu slots share one cargo home (<root>/cache/ffu-shared/cargo) while keeping each slot's target warm on release and
  the existing sccache store; on: also shares one sccache store (<root>/cache/ffu-shared/sccache, capped, no SCCACHE_BASEDIRS)
  and deletes a released slot's target folder; off or unset: each slot keeps its own, as before. Takes effect at the daemon's
  next start. Left out: the install keeps what it has.
.PARAMETER RustBuildJobs
  With -Update (w5768, docs/worker-caps.md): cap the parallel rustc and linker jobs of every worker this machine's daemon starts, as
  ops_worker machine_update rust_build_jobs does, every OS: a whole number from 1 to 256 is written as daemon.json's
  rustBuildJobs (each worker then gets CARGO_BUILD_JOBS and FF_RUST_BUILD_JOBS set to it), 0 deletes the key (the default:
  unset, cargo's own default). Takes effect for each worker started after the update. Left out: the install keeps what it has.
.PARAMETER FfuTakeSweep
  With -Update (w8623): set daemon.json's ffuTakeSweepMode (w8544, ffu-slot take's stale-unit sweep), as ops_worker machine_update ffu_take_sweep does, every OS. warn (the
  daemon's default) only logs what would go, on deletes, off is the way back. Takes effect at the daemon's next start. Left
  out: the install keeps what it has.
.PARAMETER FfuFirstSweep
  With -Update (w8623): set daemon.json's ffuFirstSweepMode (w8522, the cleanup first step's sweep of the ffu slots), as ops_worker machine_update ffu_first_sweep does, every OS. warn (the
  daemon's default) only logs what would go, on deletes, off is the way back. Takes effect at the daemon's next start. Left
  out: the install keeps what it has.
.PARAMETER DeadSlotCache
  With -Update (w8623): set daemon.json's deadSlotCacheMode (w8594, a dead slot cache), as ops_worker machine_update dead_slot_cache does, every OS. warn (the
  daemon's default) only logs what would go, on deletes, off is the way back. Takes effect at the daemon's next start. Left
  out: the install keeps what it has.

.PARAMETER SandboxRootLock
  With -Update (w11589): set daemon.json's sandboxRootLock, as ops_worker machine_update sandbox_root_lock does: whether a
  worker may make files and folders right in <root>\sandboxes and its agent-work. warn (the default) changes no label and
  counts what on would refuse; on refuses it, and puts the old label back if its own check fails; off is the way back.
  Takes effect at the daemon's next start. Left out: the install keeps what it has.

.PARAMETER FfuSlotsLock
  With -Update (w11592): set daemon.json's ffuSlotsLock, as ops_worker machine_update ffu_slots_lock does: whether a
  worker may make files and folders right in <root>\ffu-sandboxes. warn (the default) changes no label and
  counts what on would refuse; on (needs ffuSlotLease; warn without it) refuses it, puts the old label back if its own check fails; off is the way back.
  Takes effect at the daemon's next start. Left out: the install keeps what it has.

.PARAMETER FfuTakeAdmission
  With -Update (w8726): set daemon.json's ffuTakeAdmissionMode (ffu-slot take's admission by projected disk need, every OS), as ops_worker
  machine_update ffu_take_admission does. off, warn or on; the default is on (w10363); warn only logs "would wait"; on makes a take wait
  (exit 4) when the disk cannot hold the slot's cold build. Takes effect at the daemon's next start. Left out: the install keeps what it has.

.PARAMETER RunnerTargetCap
  With -Update (w8741): set daemon.json's runnerTargetMode (w6291, an idle FFU CI runner's cargo target: stale units, then
  the 24 GB cap), as ops_worker machine_update runner_target_cap does, every OS. off (the daemon's default) leaves it, warn
  only logs what would go, on deletes. Takes effect at the daemon's next start. Left out: the install keeps what it has.
.PARAMETER SmallLeavings
  With -Update (w11366): set daemon.json's smallLeavingsMode (w11175, small leavings of gone sandboxes, tools and runs), as
  ops_worker machine_update small_leavings does, every OS. warn (the daemon's default) only logs what would go, on deletes,
  off is the way back. Takes effect at the daemon's next start. Left out: the install keeps what it has.
.PARAMETER PlayerCache
  With -Update (w11366): set daemon.json's playerCacheMode (w11176, shared player cache entries by the rule ff-leftovers
  shares), as ops_worker machine_update player_cache does, every OS. warn (the daemon's default) only logs what would go, on
  deletes, off is the way back. Takes effect at the daemon's next start. Left out: the install keeps what it has.
.PARAMETER HelperHeal
  With -Update (w6913): set daemon.json's helperHeal, as ops_worker machine_update helper_heal does. on (the default):
  an update over the daemon's link that finds this PC off what the installer gives every Windows worker (firewall
  rules with the agent node tailnet only, the player-slot config, the portal's key where an sshd runs) makes them again
  in one administrator prompt on this PC's desktop, and asks again after a decline only when something new is missing;
  warn reports and changes nothing; off says nothing. Left out: the install keeps what it has.
.PARAMETER MachineConfig
  With -Update (w6949, docs/machine-config.md), or on a fresh install (w7001): set daemon.json's machineConfig, as
  ops_worker machine_update machine_config does. A fresh install with enforce and -WorkerFence on writes this machine's
  config file's chosen keys into the new daemon.json; if the daemon then does not connect, it puts daemon.json back
  without them, with warn. warn (the default) reports where daemon.json is off this machine's config file and changes nothing;
  enforce has every update take the file's chosen keys and write the file back, only with the worker fence on and the file
  owned by an administrator, SYSTEM or the task's user. Left out: the install keeps what it has.
.PARAMETER MachineConfigWriters
  With -Update, or on a fresh install (w7076, docs/machine-config.md): set daemon.json's machineConfigWriters, as
  ops_worker machine_update machine_config_writers does. warn (the default) says who else can write this machine's config
  file and takes its values as before; enforce, under -MachineConfig enforce, repairs the file's permissions first and holds
  the file (daemon.json kept as it was) if others can still write it. warn is the way back. Left out: the install keeps what it has.
.PARAMETER MachineStandard
  With -Update, or on a fresh install (w7745): set machineStandard in daemon.json and the machine config file, as
  ops_worker machine_update machine_standard does. warn stops the machine standard's heal on this machine (the way back),
  heal turns it on again. Left out: the install keeps what it has.
.PARAMETER RunnerPlace
  With -Update (w7019, w7745): set daemon.json's runnerPlace, as ops_worker machine_update runner_place does: move re-makes
  an ffu runner this daemon owns, found outside <root>\ffu-runners, there while it is idle; warn (the default) only says it;
  off neither. A value below move is remembered against the machine standard's heal. Left out: the install keeps what it has.
.PARAMETER IntegrityLockGameData
  With -Update (w5557, w7745), Windows only: set daemon.json's workerIntegrityLockGameData, as ops_worker machine_update
  integrity_lock_game_data does: on keeps the owner's own Final Factory game-data folder Medium under the worker fence, so a Low
  worker cannot write there; off (the default) is the way back, remembered against the machine standard's heal. Left out: the
  install keeps what it has.
.PARAMETER TranscriptLabels
  With -Update (w5703, w7745, Windows only: set daemon.json's workerTranscriptLabels), as ops_worker machine_update
  transcript_labels does: on labels projects Medium so a Low worker cannot plant a file there; lothsahn's heal (2026-12-03) turns it
  on; off is the way back, remembered against the machine standard's heal. Left out: the install keeps what it has.
.PARAMETER EditorFence
  With -Update (w6340, docs/worker-root.md): set daemon.json's editorFence, as ops_worker machine_update editor_fence does:
  true enforces the sandbox editors' fence (Low integrity on Windows), false turns it off. Turning it on needs lothsahn's go.
  Left out: the install keeps what it has (unset: on for Windows).
.PARAMETER DaemonTmpdir
  With -Update (w6000, docs/worker-root.md): set the daemon's own temp folder in daemon.json (daemonTmpdir), as ops_worker
  machine_update daemon_tmpdir does: on (the default) points the daemon's TEMP and TMP at <root>\tmp-daemon, off keeps the
  system temp folder (the recovery). Left out: the install keeps what it has.
.PARAMETER ToolsDiskLock
  With -Update (w5959, docs/worker-root.md): set what the daemon does about a virtual disk (.vhd, .vhdx) in a Low
  <root>\tools child in daemon.json (toolsDiskLock), as ops_worker machine_update tools_disk_lock does: on keeps that
  child Medium, so workers cannot write there; warn only logs it (the recovery). Left out: the install keeps what it has.
.PARAMETER WinCiFirst
  With -Update (w6110, machine/ciFirstWin.ts): set what the daemon does about the agents' processes beside a CI job on a
  Windows CI-first machine in daemon.json (winCiFirst), as ops_worker machine_update win_ci_first does: enforce lowers
  agents' FFU servers, bots and windowless runs, never a build, to BelowNormal while a job runs, warn (the default) only logs what they take (the
  recovery), off stops it. Left out: the install keeps what it has.
.PARAMETER RunnerPriority
  With -Update (w6163, machine/runnerPriority.ts): set what the daemon does about the ffu CI runners' scheduled tasks and
  listeners (Windows) in daemon.json (runnerPriority), as ops_worker machine_update runner_priority does: enforce sets
  the tasks to priority 4 and raises the listeners to Normal, warn only logs what it reads (the recovery), off stops it.
  Left out: the install keeps what it has.
.PARAMETER MediumAgentFolders
  With -Update (w5862, w5869, docs/worker-root.md "Medium agents' temp folders and cargo home"): set Medium agents' own
  temp root and cargo home in daemon.json (mediumAgentFolders), as ops_worker machine_update medium_agent_folders does:
  on moves Medium agents (outside a sandbox) to <root>\tmp-medium and <root>\cache-medium\cargo, warn only logs the
  exposure. Left out: the install keeps what it has.
.PARAMETER PlayOnly
  A play-only computer (w1946, w2004): no game repo clone, no sandboxes and no Dev Drive; the daemon, its tray app and one
  player-slot pair as on any computer. join.ps1 passes it when the join code is a play-only one.
.PARAMETER NoUnity
  The portal's project is no Unity game (w57, Lens Scout): nothing is asked about Unity editors, -MaxUnity may be 0, and
  root.json keeps it for every update. join.ps1 passes it when its portal says so (config.json project.unity false).
.PARAMETER NoDevDrive
  A new install makes a Dev Drive (w900, docs/worker-install.md "The Dev Drive"): a dynamically expanding VHDX in the root,
  formatted as a ReFS Dev Drive and mounted at the first free letter from V: down to A:, holding the sandboxes and the
  Library seed so that every new sandbox's Library is a block clone of the seed. It needs administrator rights (one prompt;
  an administrator's ssh session needs none). -NoDevDrive makes none. A root already on ReFS needs none and makes none.
.PARAMETER DevDrive
  With -Update: make the Dev Drive if the install has none (an update never does on its own; one that has a drive keeps it).
  The drive is made and kept ready; the sandboxes stay where they are until -MoveToDevDrive.
.PARAMETER MoveToDevDrive
  With -Update: also re-create the install's sandboxes on the Dev Drive from the Library seed, keeping their work (it is
  committed on each branch and pushed first), and move the seed. Needs every sandbox free of workers and Unity editors.
.PARAMETER DevDriveMaxGB
  The VHDX's maximum size in GB (default: 90 % of the root's volume, 100 to 1024). It takes only what is written.
.PARAMETER DevDriveSkip
  Drive letters the Dev Drive never takes, e.g. U,T.
.PARAMETER Reinstall
  With -Root (w1070): make this machine's install again with its whole root on a new Dev Drive (<letter>:\ffw), as
  `worker.ts reinstall`. Asks nothing; elevated (an administrator's ssh session). -DevDriveMaxGB sizes the new drive.
  Refuses while an agent or a process uses the install or a sandbox holds work that is not on origin.
.PARAMETER Anchor
  With -Reinstall: the folder for the new drive's VHDX, the daemon and the credential, e.g. D:\ffw (lothsahn: "The daemon and
  support files from the installer should go in d:\ffw. But all the players, slots, everything else should go to V:").
  Default: -Root. The old root's folder is emptied and removed.
#>
param(
    [string]$Root = '',
    [string]$PortalUrl = '',
    [int]$MaxSandboxes = 0,
    [int]$MaxAgentsPerSandbox = 0,
    [int]$MaxUnity = 0,
    [int]$Slots = 8,
    [string]$Service = '',
    [string]$Instance = '',
    [string]$ClaudeConfigDir = '',
    [string]$FirewallSuffix = '',
    [string]$Source = '',
    [string]$Ref = 'main',
    [string]$RepoUrl = 'https://github.com/Final-Factory/FinalFactory.git',
    [string]$CredentialFile = '',
    [switch]$NoFirewall,
    [switch]$NoCleanup,
    [switch]$AbsoluteWorktrees,
    [string]$UnitySlotsDir = '',
    [string]$SshHost = '',
    [switch]$NoSsh,
    [switch]$Update,
    [switch]$Tools,
    [string]$DaemonRef = '',
    [string]$Owner = '',
    [string]$VoiceWhisper = '',
    [ValidateSet('on', 'off')][string]$WorkerFence,
    [ValidateSet('off', 'warn', 'enforce')][string]$WorkerCaps,
    [ValidateSet('off', 'warn', 'on')][string]$StoreLock,
    [ValidateSet('warn', 'enforce')][string]$UpdateLock,
    [ValidateSet('off', 'warn', 'on')][string]$SharedLock,
    [ValidateSet('warn', 'on')][string]$HostRestage,
    [ValidateSet('off', 'warn', 'on')][string]$LongRuns,
    [ValidateSet('off', 'warn', 'enforce')][string]$RunnerEnvHeal,
    [ValidateSet('off', 'warn', 'enforce')][string]$RunnerListenerHeal,
    [ValidateSet('off', 'refuse')][string]$WorkerSsh,
    [ValidateSet('off', 'warn')][string]$LiveRunGuard,
    [ValidateSet('off', 'configs', 'home', 'path', 'configs+path', 'home+path')][string]$WorkerIsolation,
    [ValidateSet('off', 'warn')][string]$ReadLog,
    [ValidateSet('off', 'warn', 'on')][string]$EditorGitPackages,
    [ValidateSet('off', 'warn', 'on')][string]$SlotFence,
    [string]$ProjectRules,
    [ValidateSet('off', 'warn', 'on')][string]$OwnTemp,
    [ValidateSet('off', 'warn', 'on')][string]$SandboxRootLock,
    [ValidateSet('off', 'warn', 'on')][string]$FfuSlotsLock,
    [ValidateSet('off', 'warn', 'on')][string]$SlotClaudeHome,
    [ValidateSet('off', 'on', 'start')][string]$FfuSlotLease,
    [ValidateSet('off', 'cargo', 'on')][string]$FfuCacheShare,
    [string]$RustBuildJobs,
    [ValidateSet('off', 'warn', 'on')][string]$FfuTakeSweep,
    [ValidateSet('off', 'warn', 'on')][string]$FfuFirstSweep,
    [ValidateSet('off', 'warn', 'on')][string]$DeadSlotCache,
    [ValidateSet('off', 'warn', 'on')][string]$FfuTakeAdmission,
    [ValidateSet('off', 'warn', 'on')][string]$RunnerTargetCap,
    [ValidateSet('off', 'warn', 'on')][string]$SmallLeavings,
    [ValidateSet('off', 'warn', 'on')][string]$PlayerCache,
    [ValidateSet('off', 'warn', 'on')][string]$HelperHeal,
    [ValidateSet('warn', 'enforce')][string]$MachineConfig,
    [ValidateSet('warn', 'enforce')][string]$MachineConfigWriters,
    [ValidateSet('warn', 'heal')][string]$MachineStandard,
    [ValidateSet('warn', 'move', 'off')][string]$RunnerPlace,
    [ValidateSet('on', 'off')][string]$IntegrityLockGameData,
    [ValidateSet('on', 'off')][string]$TranscriptLabels,
    [ValidateSet('true', 'false')][string]$EditorFence,
    [ValidateSet('warn', 'on')][string]$MediumAgentFolders,
    [ValidateSet('on', 'off')][string]$DaemonTmpdir,
    [ValidateSet('warn', 'on')][string]$ToolsDiskLock,
    [ValidateSet('off', 'warn', 'enforce')][string]$WinCiFirst,
    [ValidateSet('off', 'warn', 'enforce')][string]$RunnerPriority,
    [switch]$NoDevDrive,
    [switch]$PlayOnly,
    [switch]$NoUnity,
    [switch]$DevDrive,
    [switch]$MoveToDevDrive,
    [int]$DevDriveMaxGB = 0,
    [string]$DevDriveSkip = '',
    [switch]$Reinstall,
    [string]$Anchor = ''
)
$ErrorActionPreference = 'Stop'

# --- how the run ends, and its log (w8016, docs/worker-install.md "The installer's log")
# Run the documented way, `& ([scriptblock]::Create((irm .../install.ps1))) -Update ...` (or `irm ... | iex`) at a
# person's PowerShell prompt, an `exit` ends that whole PowerShell and closes its window with the report in it (LothLaptop,
# w8016; measured on BEAST: a -NoExit window's scriptblock `exit 3` closed the window). So every way out goes through
# Stop-Install, which unwinds to the end of this script; there it exits with the code where the host ends anyway (a
# script file: -File, `& .\install.ps1`; a `powershell -Command`/-EncodedCommand/-NonInteractive run: the portal's
# ssh rollout, the ops worker, CI read that exit code) and at a prompt that lives on sets $global:LASTEXITCODE and returns.
# Everything it prints, node's worker.ts output included, also goes to a log under <root>\logs (until a root holds an
# install: the temp folder), whose path it prints at the end. The machine credential is never printed or logged.
$ffRun = @{ Code = $null; Log = $null; Pending = (New-Object System.Collections.Generic.List[string]); Header = '' }
function Stop-Install([int]$code) { $ffRun.Code = $code; throw 'ff-install-stop' }
function Write-Log([string]$text) {
    # A credential-looking token never reaches the file, whatever printed it.
    $text = $text -replace 'ffm_[A-Za-z0-9_\-]+', 'ffm_(hidden)'
    if (-not $ffRun.Log) { $ffRun.Pending.Add($text); return }
    try { [IO.File]::AppendAllText($ffRun.Log, "$text`r`n", (New-Object Text.UTF8Encoding $true)) } catch { $null = $_ }
}
function Say([string]$text) { Write-Host $text; Write-Log $text }
function Get-TempBase { if ($env:TEMP) { $env:TEMP } elseif ($env:TMPDIR) { $env:TMPDIR } else { [IO.Path]::GetTempPath() } }
# A new file of its own each run (a random part and CreateNew: never one that is already there), the oldest trimmed.
function New-RunLog([string]$dir, [string]$prefix) {
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $file = Join-Path $dir ("$prefix-$(Get-Date -Format 'yyyyMMdd-HHmmss')-$([guid]::NewGuid().ToString('N').Substring(0, 6)).log")
    $s = New-Object IO.FileStream($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write); $s.Dispose()
    Get-ChildItem -LiteralPath $dir -Filter "$prefix-*.log" -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending |
        Select-Object -Skip 30 | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    $file
}
# Where this run's log goes: <root>\logs once the root holds an install (not for -Reinstall, which empties and moves the
# root while it runs), else the temp folder; Close-RunLog moves a temp log into the root's logs once there is an install.
function Open-RunLog {
    if ($ffRun.Log) { return }
    try {
        if ($Root -and -not $Reinstall -and (Test-Path -LiteralPath (Join-Path $Root 'root.json'))) { $ffRun.Log = New-RunLog (Join-Path $Root 'logs') 'install' }
        else { $ffRun.Log = New-RunLog (Get-TempBase) 'ff-worker-install' }
    } catch {
        Write-Host "(This run's output is not logged: $($_.Exception.Message))"
        $ffRun.Log = $null; return
    }
    $pending = @($ffRun.Pending); $ffRun.Pending.Clear()
    Write-Log $ffRun.Header
    foreach ($line in $pending) { Write-Log $line }
}
function Close-RunLog {
    Open-RunLog
    if (-not $ffRun.Log) { return }
    $logs = $(if ($Root) { Join-Path $Root 'logs' } else { '' })
    if ($logs -and (Split-Path -Parent $ffRun.Log) -ne $logs -and (Test-Path -LiteralPath (Join-Path $Root 'root.json'))) {
        try {
            $to = New-RunLog $logs 'install'
            Copy-Item -LiteralPath $ffRun.Log -Destination $to -Force
            Remove-Item -LiteralPath $ffRun.Log -Force -ErrorAction SilentlyContinue
            $ffRun.Log = $to
        } catch { $null = $_ }
    }
    Write-Host "This run's full output (no secrets in it): $($ffRun.Log)"
}
# node worker.ts, its stdout and stderr shown as they come and logged; its exit code returned.
function Invoke-WorkerTs($stdin, [string[]]$a) {
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $enc = $null
    try { $enc = [Console]::OutputEncoding; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { $enc = $null }
    try {
        $global:LASTEXITCODE = $null
        $stdin | & $node.Path @a 2>&1 | ForEach-Object {
            if ($_ -is [Management.Automation.ErrorRecord]) {
                $m = $_.Exception.Message
                Say $(if ($m -eq 'System.Management.Automation.RemoteException') { '' } else { $m })
            } else { Say ([string]$_) }
        }
        # node that did not start sets no exit code: a failure, never a 0.
        $(if ($null -eq $global:LASTEXITCODE) { 1 } else { $global:LASTEXITCODE })
    } finally {
        if ($enc) { try { [Console]::OutputEncoding = $enc } catch { $null = $_ } }
        $ErrorActionPreference = $eap
    }
}
# 'exit' where the host ends with this script anyway, so its exit code is the run's; 'return' at a prompt that lives on.
# $hostArgs: the host's command line ([Environment]::GetCommandLineArgs()); $fromFile: run as a script file.
function Get-EndMode([string[]]$hostArgs, [bool]$fromFile, [bool]$inputRedirected) {
    if ($fromFile) { return 'exit' }
    $valued = @('executionpolicy', 'windowstyle', 'version', 'psconsolefile', 'inputformat', 'outputformat', 'configurationname', 'workingdirectory', 'settingsfile', 'custompipename')
    $noExit = $false
    for ($i = 1; $i -lt $hostArgs.Count; $i++) {
        $a = [string]$hostArgs[$i]
        if ($a -eq '-') { return $(if ($noExit) { 'return' } else { 'exit' }) }
        if ($a -match '^[-/](.+)$') {
            $n = $Matches[1].ToLower()
            if ($n.Length -ge 3 -and 'noexit'.StartsWith($n)) { $noExit = $true; continue }
            if ($n.Length -ge 4 -and 'noninteractive'.StartsWith($n)) { return 'exit' }
            if ($n -eq 'ec' -or 'command'.StartsWith($n) -or 'encodedcommand'.StartsWith($n) -or 'file'.StartsWith($n)) { return $(if ($noExit) { 'return' } else { 'exit' }) }
            if (@($valued | Where-Object { $_.StartsWith($n) }).Count) { $i++ }
            continue
        }
        # A bare word: Windows PowerShell runs it as the command (pwsh as the file); the host ends after it.
        return $(if ($noExit) { 'return' } else { 'exit' })
    }
    if ($inputRedirected) { return 'exit' }
    'return'
}

try {
$ffRun.Header = "$(Get-Date -Format o) install.ps1 $(if ($Reinstall) { '-Reinstall' } elseif ($Tools) { '-Tools' } elseif ($Update) { '-Update' } else { 'install' }) (PowerShell $($PSVersionTable.PSVersion), as $([Environment]::UserName) on $([Environment]::MachineName)): $(($PSBoundParameters.GetEnumerator() | Sort-Object Key | ForEach-Object { if ($_.Value -is [switch]) { "-$($_.Key)" } else { "-$($_.Key) $($_.Value)" } }) -join ' ')"
if ($Root) { Open-RunLog }

# An ssh session's PATH may lack Git for Windows and Node.js (w629): add the standard folders that exist, after what is
# there. This run's PATH only; the daemon's task runs in the user's own logon environment.
foreach ($d in @((Join-Path $env:ProgramFiles 'Git\cmd'), (Join-Path $env:ProgramFiles 'Git\mingw64\bin'), (Join-Path $env:ProgramFiles 'nodejs'))) {
    if ((Test-Path -LiteralPath $d) -and -not (($env:Path -split ';') -contains $d)) { $env:Path = "$env:Path;$d" }
}

function Ask([string]$question, [string]$default) {
    $a = Read-Host ($(if ($default) { "$question [$default]" } else { $question }))
    if ($a) { $a.Trim() } else { $default }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
# An elevated install would leave the root's files owned by Administrators, and the daemon's non-elevated git refuses
# such a clone. An update (or -Owner) gives what it makes back to the task's user (icacls /setowner, as the portal's ssh
# deploy does), so it may run elevated: an administrator's ssh session always is (BEAST, w613).
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and -not $Update -and -not $Tools -and -not $Reinstall -and -not $Owner) {
    Say 'Run this from a normal PowerShell, not as administrator: the one step that needs admin rights (the firewall rules) asks for them itself.'
    Stop-Install 2
}

if ($Reinstall) {
    if (-not $Root) { Say '-Reinstall needs -Root (the root of the install to make again).'; Stop-Install 2 }
    if (-not (Test-Path -LiteralPath (Join-Path $Root 'root.json'))) { Say "$Root holds no worker install to make again (no root.json)."; Stop-Install 2 }
} elseif ($Update -or $Tools) {
    # Asks nothing (an ssh session has no console to answer in): the install that is there says everything else.
    if (-not $Root) { Say '-Update and -Tools need -Root (the root of the install to update).'; Stop-Install 2 }
    # A root that moved onto its Dev Drive (w1070) left moved.json in the folder it was installed into, and a move stopped
    # part way its journal: worker.ts follows both.
    if (-not (Test-Path -LiteralPath (Join-Path $Root 'root.json')) -and -not (Test-Path -LiteralPath (Join-Path $Root 'moved.json')) -and -not (Test-Path -LiteralPath (Join-Path $Root 'root-move.json'))) { Say "$Root holds no worker install (no root.json): install it first, without -Update."; Stop-Install 2 }
} else {
# --- the questions, all at the start
Say 'FF Factory worker install. Everything this machine''s worker uses goes in one folder (the root).'
if (-not $Root) { $Root = Ask 'Root folder (any empty or new folder on a fast drive with 200+ GB free, e.g. D:\ffw)' '' }
if (-not $PortalUrl) { $PortalUrl = Ask 'Portal URL' 'https://' }
if (-not $MaxSandboxes) { $MaxSandboxes = [int](Ask 'Sandboxes at once' '3') }
if (-not $MaxAgentsPerSandbox) { $MaxAgentsPerSandbox = [int](Ask 'Agents per sandbox' '2') }
# -NoUnity (w57, from join.ps1): the portal's project is no Unity game, so nothing is asked about Unity editors.
if (-not $MaxUnity -and -not $NoUnity) { $MaxUnity = [int](Ask 'Unity editors at once' '2') }
if ($CredentialFile) {
    $credential = (Get-Content -Raw -LiteralPath $CredentialFile).Trim()
} else {
    $secure = Read-Host 'Machine credential from the portal (ffm_..., hidden)' -AsSecureString
    $credential = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
}
if (-not $Root -or -not $PortalUrl -or -not $credential) { Say 'The root, the portal URL and the credential are all needed.'; Stop-Install 2 }
Open-RunLog
}

# --- the tools this script itself needs: node 22.6+ and git 2.48+ (the rest is checked by worker.ts)
function Find-Node {
    $best = $null; $bestv = [version]'0.0'
    $cands = @(Get-Command node.exe -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
    $cands += @(Join-Path $env:ProgramFiles 'nodejs\node.exe')
    foreach ($n in $cands | Select-Object -Unique) {
        if (-not (Test-Path -LiteralPath $n)) { continue }
        $v = $null
        if ([version]::TryParse("$(& $n -p 'process.versions.node' 2>$null)".Trim(), [ref]$v) -and $v -gt $bestv) { $best = $n; $bestv = $v }
    }
    if ($best) { [pscustomobject]@{ Path = $best; Version = $bestv } }
}
function Offer-Winget([string]$what, [string]$id) {
    Say "$what is needed."
    # Only a person's explicit "y" installs anything: an unattended run (no console, -CredentialFile) never does.
    $interactive = [Environment]::UserInteractive -and -not $CredentialFile -and -not [Console]::IsInputRedirected
    if ($interactive -and (Ask "Install it now with winget ($id)? [y/N]" 'N') -match '^[Yy]') {
        winget install --id $id -e --accept-source-agreements --accept-package-agreements
        if ($LASTEXITCODE -eq 0) { Say 'Installed. Open a new PowerShell (so the PATH has it) and run this installer again.' }
        else { Say "winget could not install it (exit $LASTEXITCODE). Install it with: winget install --id $id -e" }
    } else {
        Say "Install it with: winget install --id $id -e   then run this installer again."
    }
    Stop-Install 2
}
$node = Find-Node
if (-not $node -or $node.Version -lt [version]'22.6') { Offer-Winget 'Node.js 22.6 or newer' 'OpenJS.NodeJS.LTS' }
$gitv = $null
$gitOut = "$(git --version 2>$null)"
if ($gitOut -match 'git version (\d+)\.(\d+)') { $gitv = [version]"$($Matches[1]).$($Matches[2])" }
if (-not $gitv -or $gitv -lt [version]'2.48') { Offer-Winget "git 2.48 or newer (found: $(if ($gitOut) { $gitOut } else { 'none' }))" 'Git.Git' }

# --- the installer's own code: -Source, this script's checkout, or a fresh clone in the temp folder
# -Ref is a branch, or a full commit id (w5516: what the portal's rollout and its join scripts pass, the commit it verified
# and runs); a commit is checked out exactly or the installer refuses. A short id names nothing for certain: refused.
$Ref = $Ref.Trim()
$pinned = $Ref -match '^[0-9a-fA-F]{40}$'
if ($pinned) { $Ref = $Ref.ToLower() }
elseif ($Ref -match '^[0-9a-fA-F]{7,39}$') { Say "-Ref $Ref looks like a short commit id: pass the full 40-character id (or a branch name). Nothing was changed."; Stop-Install 2 }
$temp = $null
if (-not $Source -and $PSScriptRoot) {
    $here = Resolve-Path (Join-Path $PSScriptRoot '..\..') -ErrorAction SilentlyContinue
    if ($here -and (Test-Path (Join-Path $here 'machine\daemon.ts'))) { $Source = $here.Path }
}
if (-not $Source) {
    $temp = Join-Path $env:TEMP ("ff-worker-src-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
    # ff-factory is public: no credential helper and no prompt (an ssh session cannot reach the credential manager, w613).
    $env:GIT_TERMINAL_PROMPT = '0'; $env:GCM_INTERACTIVE = 'never'
    if ($pinned) {
        # A commit (w5516): exactly that commit, fetched by its id, or nothing.
        git init --quiet $temp
        if ($LASTEXITCODE -eq 0) { git -C $temp -c credential.helper= -c credential.interactive=never fetch --quiet --depth 1 --no-tags https://github.com/Final-Factory/ff-factory.git $Ref }
        if ($LASTEXITCODE -eq 0) { git -C $temp -c advice.detachedHead=false checkout --quiet --detach FETCH_HEAD }
        if ($LASTEXITCODE -ne 0) { Say "Could not download ff-factory at commit $Ref (an anonymous git fetch of that commit failed): nothing was changed."; Stop-Install 2 }
    } else {
        git -c credential.helper= -c credential.interactive=never clone --quiet --depth 1 --branch $Ref https://github.com/Final-Factory/ff-factory.git $temp
        if ($LASTEXITCODE -ne 0) { Say 'Could not download the installer (git clone ff-factory failed).'; Stop-Install 2 }
    }
    $Source = $temp
}
if ($pinned) {
    # The code that runs must be the commit asked for, to the id, wherever it came from; else nothing is changed.
    $head = (git -C $Source rev-parse HEAD | Out-String).Trim().ToLower()
    if ($head -ne $Ref) { Say "-Ref $Ref, but the installer's checkout ($Source) is at $(if ($head) { $head } else { 'no commit git can read' }): refusing, nothing was changed."; Stop-Install 2 }
    Say "The installer and the daemon code: ff-factory $Ref (pinned, -Ref)."
}

$flags = @('--disable-warning=ExperimentalWarning')
if ($node.Version -lt [version]'23.6') { $flags = @('--experimental-strip-types') + $flags }
if ($Reinstall) {
    $argv = $flags + @((Join-Path $Source 'scripts\worker\worker.ts'), 'reinstall', '--root', $Root)
    if ($Anchor) { $argv += @('--anchor', $Anchor) }
    if ($MaxSandboxes) { $argv += @('--max-sandboxes', $MaxSandboxes) }
    if ($MaxAgentsPerSandbox) { $argv += @('--max-agents-per-sandbox', $MaxAgentsPerSandbox) }
    if ($MaxUnity) { $argv += @('--max-unity', $MaxUnity) }
    if ($Owner) { $argv += @('--owner', $Owner) }
    if ($DevDriveMaxGB) { $argv += @('--dev-drive-max-gb', $DevDriveMaxGB) }
    if ($DevDriveSkip) { $argv += @('--dev-drive-skip', $DevDriveSkip) }
    try {
        $code = Invoke-WorkerTs $null $argv
    } finally {
        if ($temp) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
    }
    Stop-Install $code
}
if ($Tools) {
    # The latest agent tools (final-factory-agents' plugins) for Claude Code on this PC (w1476): stops nothing.
    $argv = $flags + @((Join-Path $Source 'scripts\worker\worker.ts'), 'tools', '--root', $Root)
    if ($Owner) { $argv += @('--owner', $Owner) }
    try {
        $code = Invoke-WorkerTs $null $argv
    } finally {
        if ($temp) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
    }
    Stop-Install $code
}
if ($Update) {
    $argv = $flags + @((Join-Path $Source 'scripts\worker\worker.ts'), 'update', '--root', $Root)
    if ($MaxSandboxes) { $argv += @('--max-sandboxes', $MaxSandboxes) }
    if ($MaxAgentsPerSandbox) { $argv += @('--max-agents-per-sandbox', $MaxAgentsPerSandbox) }
    if ($MaxUnity) { $argv += @('--max-unity', $MaxUnity) }
    # The daemon code: -DaemonRef (a rollback), else the pinned -Ref itself (w5516), else the commit the portal runs.
    if ($DaemonRef) { $argv += @('--ref', $DaemonRef) } elseif ($pinned) { $argv += @('--ref', $Ref) }
    if ($Owner) { $argv += @('--owner', $Owner) }
    if ($VoiceWhisper) { $argv += @('--voice-whisper', $VoiceWhisper) }
    if ($WorkerFence) { $argv += @('--worker-fence', $WorkerFence) }
    if ($WorkerCaps) { $argv += @('--worker-caps', $WorkerCaps) }
    if ($StoreLock) { $argv += @('--store-lock', $StoreLock) }
    if ($UpdateLock) { $argv += @('--update-lock', $UpdateLock) }
    if ($SharedLock) { $argv += @('--shared-lock', $SharedLock) }
    if ($HostRestage) { $argv += @('--host-restage', $HostRestage) }
    if ($LongRuns) { $argv += @('--long-runs', $LongRuns) }
    if ($RunnerEnvHeal) { $argv += @('--runner-env-heal', $RunnerEnvHeal) }
    if ($RunnerListenerHeal) { $argv += @('--runner-listener-heal', $RunnerListenerHeal) }
    if ($WorkerSsh) { $argv += @('--worker-ssh', $WorkerSsh) }
    if ($LiveRunGuard) { $argv += @('--live-run-guard', $LiveRunGuard) }
    if ($WorkerIsolation) { $argv += @('--worker-isolation', $WorkerIsolation) }
    if ($ReadLog) { $argv += @('--read-log', $ReadLog) }
    if ($EditorGitPackages) { $argv += @('--editor-git-packages', $EditorGitPackages) }
    if ($SlotFence) { $argv += @('--slot-fence', $SlotFence) }
    if ($ProjectRules) { $argv += @('--project-rules', $ProjectRules) }
    if ($OwnTemp) { $argv += @('--own-temp', $OwnTemp) }
    if ($SandboxRootLock) { $argv += @('--sandbox-root-lock', $SandboxRootLock) }
    if ($FfuSlotsLock) { $argv += @('--ffu-slots-lock', $FfuSlotsLock) }
    if ($SlotClaudeHome) { $argv += @('--slot-claude-home', $SlotClaudeHome) }
    if ($FfuSlotLease) { $argv += @('--ffu-slot-lease', $FfuSlotLease) }
    if ($FfuCacheShare) { $argv += @('--ffu-cache-share', $FfuCacheShare) }
    # A string, so that 0 (clear) is named: PowerShell's "0" is true, only an unbound parameter is not.
    if ($RustBuildJobs) { $argv += @('--rust-build-jobs', $RustBuildJobs) }
    if ($FfuTakeSweep) { $argv += @('--ffu-take-sweep', $FfuTakeSweep) }
    if ($FfuFirstSweep) { $argv += @('--ffu-first-sweep', $FfuFirstSweep) }
    if ($DeadSlotCache) { $argv += @('--dead-slot-cache', $DeadSlotCache) }
    if ($FfuTakeAdmission) { $argv += @('--ffu-take-admission', $FfuTakeAdmission) }
    if ($RunnerTargetCap) { $argv += @('--runner-target-cap', $RunnerTargetCap) }
    if ($SmallLeavings) { $argv += @('--small-leavings', $SmallLeavings) }
    if ($PlayerCache) { $argv += @('--player-cache', $PlayerCache) }
    if ($HelperHeal) { $argv += @('--helper-heal', $HelperHeal) }
    if ($MachineConfig) { $argv += @('--machine-config', $MachineConfig) }
    if ($MachineConfigWriters) { $argv += @('--machine-config-writers', $MachineConfigWriters) }
    if ($MachineStandard) { $argv += @('--machine-standard', $MachineStandard) }
    if ($RunnerPlace) { $argv += @('--runner-place', $RunnerPlace) }
    if ($IntegrityLockGameData) { $argv += @('--integrity-lock-game-data', $IntegrityLockGameData) }
    if ($TranscriptLabels) { $argv += @('--transcript-labels', $TranscriptLabels) }
    if ($EditorFence) { $argv += @('--editor-fence', $EditorFence) }
    if ($MediumAgentFolders) { $argv += @('--medium-agent-folders', $MediumAgentFolders) }
    if ($DaemonTmpdir) { $argv += @('--daemon-tmpdir', $DaemonTmpdir) }
    if ($ToolsDiskLock) { $argv += @('--tools-disk-lock', $ToolsDiskLock) }
    if ($WinCiFirst) { $argv += @('--win-ci-first', $WinCiFirst) }
    if ($RunnerPriority) { $argv += @('--runner-priority', $RunnerPriority) }
    if ($NoDevDrive) { $argv += '--no-dev-drive' }
    if ($DevDrive) { $argv += '--dev-drive' }
    if ($MoveToDevDrive) { $argv += '--move-to-dev-drive' }
    if ($DevDriveMaxGB) { $argv += @('--dev-drive-max-gb', $DevDriveMaxGB) }
    if ($DevDriveSkip) { $argv += @('--dev-drive-skip', $DevDriveSkip) }
    # w6913: an update is the install run again, so its opt-outs reach it too.
    if ($NoFirewall) { $argv += '--no-firewall' }
    if ($NoSsh) { $argv += '--no-ssh' }
    # A local checkout given with -Source is the daemon code too: no download at all.
    if ($Source -and -not $temp) { $argv += @('--source', $Source) }
    try {
        $code = Invoke-WorkerTs $null $argv
    } finally {
        if ($temp) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
    }
    Stop-Install $code
}
$argv = $flags + @((Join-Path $Source 'scripts\worker\worker.ts'), 'install', '--root', $Root, '--portal-url', $PortalUrl,
    '--max-sandboxes', $MaxSandboxes, '--max-agents-per-sandbox', $MaxAgentsPerSandbox, '--max-unity', $MaxUnity,
    '--slots', $Slots, '--repo-url', $RepoUrl, '--credential-stdin')
# -Instance (w14, docs/instances.md): a second instance's daemon names its own task unless -Service does.
if ($Service) { $argv += @('--service', $Service) } elseif (-not $Instance) { $argv += @('--service', 'FFFactoryDaemon') }
if ($Instance) { $argv += @('--instance', $Instance) }
if ($ClaudeConfigDir) { $argv += @('--claude-config-dir', $ClaudeConfigDir) }
if ($FirewallSuffix) { $argv += @('--firewall-suffix', $FirewallSuffix) }
if ($NoFirewall) { $argv += '--no-firewall' }
if ($NoCleanup) { $argv += '--no-cleanup' }
# w7001 (docs/machine-config.md): a fresh install's own fence and machine config switch.
if ($WorkerFence) { $argv += @('--worker-fence', $WorkerFence) }
if ($MachineConfig) { $argv += @('--machine-config', $MachineConfig) }
if ($MachineConfigWriters) { $argv += @('--machine-config-writers', $MachineConfigWriters) }
if ($MachineStandard) { $argv += @('--machine-standard', $MachineStandard) }
if ($AbsoluteWorktrees) { $argv += '--absolute-worktrees' }
if ($UnitySlotsDir) { $argv += @('--unity-slots-dir', $UnitySlotsDir) }
if ($SshHost) { $argv += @('--ssh-host', $SshHost) }
if ($NoSsh) { $argv += '--no-ssh' }
if ($Owner) { $argv += @('--owner', $Owner) }
if ($VoiceWhisper) { $argv += @('--voice-whisper', $VoiceWhisper) }
if ($NoDevDrive) { $argv += '--no-dev-drive' }
if ($PlayOnly) { $argv += '--play-only' }
if ($NoUnity) { $argv += '--no-unity' }
if ($DevDrive) { $argv += '--dev-drive' }
if ($MoveToDevDrive) { $argv += '--move-to-dev-drive' }
if ($DevDriveMaxGB) { $argv += @('--dev-drive-max-gb', $DevDriveMaxGB) }
if ($DevDriveSkip) { $argv += @('--dev-drive-skip', $DevDriveSkip) }
try {
    $code = Invoke-WorkerTs $credential $argv
} finally {
    $credential = $null
    if ($temp) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
}
Stop-Install $code
} catch {
    if ($null -eq $ffRun.Code) {
        # An error no step caught: shown and logged, and the run fails (as an uncaught error did before w8016).
        Say "FAILED: $($_.Exception.Message)"
        Write-Log "$($_.InvocationInfo.PositionMessage)"
        $ffRun.Code = 1
    }
} finally {
    # Also after Ctrl+C (the w8031 review): the log is closed and its path printed.
    Close-RunLog
}
if ((Get-EndMode ([Environment]::GetCommandLineArgs()) ([bool]$MyInvocation.MyCommand.Path) ([Console]::IsInputRedirected)) -eq 'exit') { exit $ffRun.Code }
# A person's PowerShell prompt (w8016): the window and the report stay; $LASTEXITCODE holds the code.
$global:LASTEXITCODE = $ffRun.Code
