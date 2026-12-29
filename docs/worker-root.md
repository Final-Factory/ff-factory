# One root folder per worker machine (w511)

> **Built:** w513 implemented this as [worker-install.md](worker-install.md) (install, uninstall, migration, fixed player
> slots). lothsahn's decisions of 2026-10-06 changed some of it: the root is any folder, there is no HOME override, and
> the game's data folder stays; that page lists them.

**TL;DR:** A worker machine's daemon and its agents today write to the 63 places listed in section 1, spread over the person's home
folder, two or three drives, `%ProgramData%` and the OS's own stores. This page lists them all (section 1), then
proposes one root per machine (`F:\ffw` on BEAST, `D:\work\ffw` on LothDesktop, `/Users/Shared/ffw` on the Macs) holding
the daemon, its own bare clone of the game repo, the sandboxes, the Library seed, the player slots, the nightly lab,
scratch, temp, Claude Code's config and the tools' config (section 2). Environment variables set once on the daemon
reach every worker, because a worker's environment is the daemon's plus overrides (`server/launch.ts:186`). What cannot
move (Unity Hub's editors and licences, the Dev Drive and its SYSTEM tasks, people's own clones, OS registrations) is
named in config and recorded in the root's manifest, so the uninstall removes exactly that list. Built players run
only from `<root>/players/slotK`. BEAST has firewall rules today for **163 different non-slot `finalfactory.exe`
paths** (measured), and section 2.5 lists every remaining launch outside a slot. Install, uninstall and upgrade are in
section 3, containment in section 4, per-machine migration with code changes sized S/M/L in section 5. The decisions
for lothsahn are at the end. w513 (one-command install, a nothing-left-behind uninstall, a copy-first migration)
implements this design.

Request: w511 (lothsahn, 2026-10-06). Related: w510 (the portal runs only the orchestrators and the dispatcher; worker
6db46872 is removing the portal's host code), w513 (the implementation), w424 (BEAST's daemon), w469 (Unity slots), w477
(no agents in main clones).

## What this rests on

- **Measured on BEAST** (this host, read-only, 2026-10-06): sizes with `du -sh`, volumes with `Get-Volume`/`Get-Disk`,
  scheduled tasks with `Get-ScheduledTask`, firewall rules with `Get-NetFirewallApplicationFilter`, a worker's
  environment (variable names only) from inside a BEAST worker, git sizes with `git count-objects -vH` and
  `git lfs ls-files -s`.
- **Not seen**: LothDesktop, the M3 and the M5. Their paths below come from the code's defaults, `docs/machines.md`,
  the game repo's scripts and what `list_machines` reported to the orchestrator. No sizes are given for them. The
  protected folders on BEAST (`C:\Users\rydin\.ff-factory`, `C:\ffsb\_base`, `C:\ff-sandboxes`) were not listed or
  sized, except `_base`'s git store, measured through a worktree's common git dir.
- **Code**: ff-factory at `67375c4` (main); the game repo at `f56d6f97d` (origin/develop); the ff-agents plugin 1.20.28.
  Every `file:line` below is from those.

## 1. Inventory

Columns: what the path is for; who creates it; whether it is per machine (M), per sandbox (S) or per agent session
(A); its size on BEAST (measured) where readable; whether it holds a secret; where the code names it. "Daemon" means
`machine/daemon.ts` and what it runs; "deploy" means the portal's `add_machine` (`server/machineDeploy.ts`,
`server/machineDeployWin.ts`).

### 1.1 The daemon's folder (`app_dir`)

Default `~/.ff-factory` (`machine/daemon.ts:123`, `server/machineDeployWin.ts:207`, `server/machineDeploy.ts:349`);
BEAST `C:\Users\rydin\.ff-factory`, LothDesktop `D:\work\.ff-factory` (its `app_dir`), the Macs `~/.ff-factory`.

| Path (under `app_dir`) | For | Created by | Scope | Secret | Code |
|---|---|---|---|---|---|
| `app/`, `app.new/`, `app.old/` | the daemon's code (a `git archive` of the portal) and the swap on redeploy | deploy | M | no | `server/machineDeploy.ts:334`, `machineDeployWin.ts` (deploy step 3, docs/machines.md) |
| `app.old-<stamp>/`, `app.failed/`, `app.broken*/` | retired code: Windows' swap sets `app.old` aside as `app.old-<stamp>` when a file in it is still open; `app.failed` is a rolled-back update's code. The installer's ownership step never walks them, and each update prunes `app.old-*` and `app.broken*` past the newest 2 (w8045) | deploy | M | no | `scripts/worker/worker.ts` (`RETIRED_APP`, `pruneRetiredApps`) |
| `daemon.json` | portal URL, machine id, **machine token**, repo path, folder options, pool settings | deploy; the daemon patches it on relocate | M | **yes** (token) | `machine/daemon.ts:113` (written 0600), `:1229`; `server/machineDeploy.ts:416` |
| `run-daemon.ps1`, `daemon-task.xml` | Windows supervisor; task XML when registration needs an admin | deploy | M | no | `server/machineDeployWin.ts:436,470,476` |
| `logs/` (`daemon.log`, `daemon.err.log`, `supervisor.log`, their `.<UTC stamp>[.gz]` archives) | daemon output: 14 days, at least 20 archives, at most 200 MB (docs/machines.md "The daemon's logs") | daemon, supervisor | M | redacted | `machine/logRetention.ts`, `server/machineDeployWin.ts` `supervisorScript` |
| `sandboxes.json` | the sandbox pool across restarts | daemon | M | no | `machine/daemon.ts:241` |
| `cleanup.json`, `cleanup-log.jsonl`, `cleanup-state.json` | clean-up settings and log | daemon | M | no | `machine/daemon.ts:136,270`; `server/cleanup.ts:537-569` |
| `outside-watch.json` | the outside watchdog's ntfy topic | daemon | M | **yes** (the topic is the credential) | `machine/daemon.ts:960-969` |
| `public-identity.gitconfig` | no longer written or read (w3093: the identity rides `GIT_CONFIG_*` itself); an old one is harmless | daemon (`FF_APP_DIR`) | M | no | — |
| `unity-slots/` (+ its `unity-slot` shims, put first on workers' PATH) | the Unity slot mailbox (w469) | daemon | M | no | `machine/unitySlots.ts:23-24`, `machine/daemon.ts:440,713-720` |
| `unity-mcp/<place>/` | each place's own `UNITY_MCP_STATUS_DIR` | daemon | S | no | `machine/unityMcp.ts:16-17,62` |
| `tmp/bench-status/ff-bench-<pid>-<hex>` (+ `.release`, `.tmp`, `.warn`, `.warn.tmp`) | a bench ticket's status files, written by its `bench_queue.py hold` helper (w5834, w5905: in the OS temp folder before, `/tmp` for a Linux or macOS daemon; still there when no root is given or the folder cannot be made, warned in the log); a worker's ticket (`unity-slot run` in an agent's shell) keeps them in its own session temp folder instead, `tmp/ffa-<id>/bench-status` (w5616, the per-slot fence); all five removed when the helper exits on its release (or 20 s after it), and swept for gone holders by the first ticket each process takes | daemon, and a worker's own ticket | M | no | `machine/benchQueue.ts` (`benchStatusDir`, `sweepBenchStatus`, `BenchTicket.release`) |
| `agents/<id>/` | standing agents assigned to the machine (`NOTES.md`) | portal via daemon | M | no | `server/machineDeploy.ts:353`; docs/machines.md "Standing agents" |

### 1.2 Per-agent and per-place things outside `app_dir`

| Path | For | Created by | Scope | BEAST size | Secret | Code |
|---|---|---|---|---|---|---|
| `<temp_dir or os.tmpdir()>/ffa-<session>/` | each agent's `TMP`/`TEMP`/`TMPDIR`; removed 2 h after its session ends | daemon | A | `%TEMP%` 14 GB in all, 15 `ffa-*` folders | no | `server/cleanup.ts:781-792`, `machine/daemon.ts:126,880` |
| `$TMP/claude*/` | Claude Code's task output (subagent transcripts, background shells) | Claude Code | A | inside the above | no | cleaned by `server/cleanup.ts:184-185` |
| `~/.unity-mcp/` | where the MCP-for-Unity editor plugin writes its status files; the daemon copies each editor's into its place's folder | Unity (the plugin) | M | 23 KB | no | `machine/unityMcp.ts:75`; ff-agents `editor-ops/SKILL.md:110` |
| `~/.config/ff-factory/max-events.jsonl` | what agents did as Max (`FF_MAX_EVENTS`) | `ffdiscord` CLI | M | (in `~/.config`, 131 KB in all) | no | `server/maxEvents.ts:13`, `machine/daemon.ts:341,882` |
| `<sandbox>/Logs/sandbox-editor*.log` | each sandbox editor's own log (`-logFile`) | daemon | S | small | no | docs/machines.md "Editors" |
| `<sandbox>/Assets/__FFFactoryReimport/` | one-time reimport after a Library copy | daemon | S | tiny | no | `machine/scriptReimport.ts` |
| `<sandbox>/Inbox/` | attachments fetched for the agent | daemon | S | varies | user files | docs/attachments.md |

### 1.3 Sandboxes, seed and scratch

| Path today | For | Created by | Scope | BEAST size | Secret | Code |
|---|---|---|---|---|---|---|
| `sandbox_root`: `F:\ffsb` (BEAST), `D:\work\ffsb` (LothDesktop); none on the Macs | the pool: `<root>/<name>` worktrees of the main clone, each with its own `Library` | daemon (`SandboxPool`) | S | six sandboxes, 532 GB in all: 15, 61, 108, 110, 114 and 124 GB; Libraries 43 GB (`slot-5`), 81 GB (`agent-mcp`), 99 GB (`mp-r2`) | no | `machine/sandboxes.ts:162-172`; config `sandboxRoot` `server/config.ts:247`; `server/machines.ts:72-76,103` |
| `F:\ffsb\_seed\Library` | Library seed, block-cloned on the Dev Drive | portal config `librarySeed` | M | 65 GB | no | `machine/sandboxes.ts:107-117,383`; `server/machines.ts:83-85,112-113` |
| `F:\ffsb\_scratch`, `F:\ffsb-scratch`, `F:\tmp`, `F:\ffsb\_research`, `F:\ffsb\_w94` | long-lived scratch agents chose (builds, clones, captures) | workers | M | 141 GB, 13 GB, 553 MB, 83 MB, 670 MB | no | none in code: the brief's "scratch" convention |
| `F:\ffsb\_agents` | standing agents' folders on BEAST (portal-run today) | portal | M | 96 KB | no | `standingRoot`, `server/config.ts:249-252`; docs/standing-agents.md:22 |
| `F:\ffsb\_review` | `publish_review` media | portal | M | 6.0 GB | no | `server/review.ts:9,16`. **Not a worker path**: it stays with the portal (D9 in portal-on-ffbox-host.md, accepted 2026-10-05) |

### 1.4 Main clones and their backups

| Path | For | Created by | Scope | Size | Secret | Code |
|---|---|---|---|---|---|---|
| `C:\ffsb\_base` (BEAST), `~/nevergames/FinalFactory` (Macs) | `repoPath`: the base the sandboxes are worktrees of, and main-clone agents' folder | the person | M | git objects 1.3 GB and LFS store 8.4 GB measured on `_base` (14 worktree entries registered in it) | no | `machine/daemon.ts:48`; probe `server/machineDeploy.ts:110,319`, `machineDeployWin.ts:281-284` |
| `ff-local-backups/<time>/` beside the clone | the backup-before-discard rule for a person's uncommitted work | workers (guard-enforced) | M | not seen | no | `server/guard.ts:54-56,151,167-191`; `server/agents.ts:1523`; ff-agents `project-memory/memories/feedback-back-up-then-clear-bens-clone.md:21` |

### 1.5 Players, nightly lab and legacy labs

| Path | For | Created by | Scope | BEAST size | Secret | Code |
|---|---|---|---|---|---|---|
| player slot pool: `<root>/players` of the worker install folder (`FF_PLAYER_SLOT_ROOT`; the pools the machines kept outside the install folder are gone, 2026-10-10): `<root>/slotK/player/`, `slot.json`, `leases/`, `pool.lock` | fixed exe paths for the firewall (w350) | `player_slots.py`, the firewall script | M | 13 GB | no | `scripts/nightly/player_slots.py` `default_root()` (`<FF_WORKER_ROOT>/players`, else refuses); `setup_player_slot_firewall.ps1:29-46` |
| `%ProgramData%\FinalFactory\player-slots.json`, `~/.config/finalfactory/player-slots.json` | the recorded slot root and count | firewall script | M | tiny | no | `player_slots.py:54-58` |
| nightly lab `FF_NIGHTLY_ROOT`: `<root>/nightly` of the worker install folder (the labs outside it are gone, 2026-10-10): own clone, `builds/<sha>-*`, `runs/`, `logs/`, `reports/`, `tmp/` | the nightly e2e | nightly scripts | M | not on BEAST | no | `scripts/nightly/nightly.sh:17-18,23-34`; `install_schedule.sh:31,46-54`; `make_overlay.py:78`; ff-factory `server/staleOutput.ts` (roots from `FF_NIGHTLY_ROOT` and `nightlyRoots` only) |
| `F:\ffsb\_nightly-e2e` (`reports/`, `beast_watchdog.sh`) | BEAST's report drop and watchdog | `install_schedule.sh` over ssh | M | 109 KB | no | `install_schedule.sh:25-27`; `nightly.sh:25` |
| `F:/ffsb/nightly-e2e/Builds/nightly` | the M3 lab's remote Windows peer root | `lab.py` | M | absent now | no | `scripts/nightly/lab.m3.json:10` |
| `C:\Users\rydin\ff-worker\` | the legacy Windows lab of the honest co-op runs (`ahttp.py`, builds by commit, logs) | agents by hand | M | 11 GB | no | ff-agents `honest-coop-play/SKILL.md:107,111`, `editor-ops/references/codex-fleet.md:81`; game repo `.claude/settings.json:77` |
| `~/nevergames/ff-audit-artifacts/<NNN>-<date>/` (Macs) | paired-audit labs | agents | M | not seen | no | ff-agents `honest-coop-play/SKILL.md:65` |
| `C:\Users\rydin\actions-runner-finalfactory-mode2\` | the self-hosted GitHub runner (`finalfactory-mode2-windows`) on BEAST | a person | M | not sized | runner credentials | game repo `.github/workflows/determinism-mode2.yml:32` |

### 1.6 Claude Code, git, gh, ssh and other credentials

| Path | For | Created by | Scope | BEAST size | Secret | Code |
|---|---|---|---|---|---|---|
| `~/.claude/` (`projects/` = transcripts and memory, `plugins/`, `settings.json`) | Claude Code's config and history; `CLAUDE_CONFIG_DIR` is **unset** for BEAST workers today (measured) | Claude Code, `registerAgents.sh` | M | 3.8 GB (`projects` 3.7 GB, `plugins` 124 MB, 63 cached ff-agents versions) | **yes** (`.credentials.json` on Windows) | `server/usage.ts:195`; `server/secretGuard.ts:167-177` |
| `~/.claude.json` (+ `.backup`, `.tmp.*`) | per-project MCP servers (the daemon reads the UnityMCP entry from it) | Claude Code | M | small | no (but guarded) | `machine/unityMcp.ts:29-32` |
| `~/.claude-worker-token` (BEAST) | a token file (config `claudeTokenFile` until w1078, which retired the key and the "tokenfile" account; nothing reads the file now) | a person | M | tiny | **yes** | `server/config.ts:195`, `server/appConfig.ts:312-315` (as measured before w1078) |
| `~/final-factory-agents/` | a person's checkout of final-factory-agents (publish-skills edits it; `registerAgents.sh` ran from it). Claude Code installs from its own marketplace clone, `~/.claude/plugins/marketplaces/final-factory-agents`, not from here. FF Factory never touches it: its agent tools publish runs from a fresh clone beside `<root>/tools-medium/final-factory-agents` (w1476, w5597, [worker-install.md](worker-install.md#the-agent-tools-w1476)) | a person | M | 3.8 MB | no | CLAUDE.md of the game repo; `server/agentTools.ts` |
| `~/.local/bin/` (`claude.exe`, the `unity` CLI shim) | Claude Code's native binary; the editor-ops fallback | installers | M | 236 MB | no | `server/machineDeployWin.ts:269,354`; ff-agents `editor-ops/references/recovery.md:193` |
| `~/.gitconfig` | user git config; on BEAST its GitHub credential helper is `gh auth git-credential` (measured) | a person | M | tiny | no | — |
| gh's token: Windows Credential Manager (BEAST: "keyring", measured), `~/.config/gh` on a Mac, `%APPDATA%\GitHub CLI` | GitHub API and git pushes | `gh auth login`, by its owner for their own use (FF Factory needs none, w11633) | M | — | **yes** | `server/secretGuard.ts:173-176` |
| `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n` | the commit identity (`user.name`, `user.email`) in every clone, per worker (w3093) | daemon | A | — | no | `server/publicGit.ts` `gitIdentityEnv` |
| `~/.ssh/` | keys for ssh peers (`beast`, `m3`) used by lab and audit scripts; the portal's deploy key on BEAST | a person | M | not read | **yes** | `scripts/nightly/lab.py:97-111`; `server/secretGuard.ts:170` |
| `C:\ProgramData\ssh\administrators_authorized_keys` | the portal's public key for deploys over ssh | the owner (admin) | M | — | no (public key) | docs/machines.md "Setting up a Windows PC" step 3 |
| `~/.config/ffdiscord/config.json` (or `FFDISCORD_HOME`) | the Discord bot token for posting as Max | a person | M | present on BEAST | **yes** | `scripts/nightly/nightly.sh:42-43` |
| `~/.config/ffbox/` (`config.json`, `secrets.env`, `githubrunners/secrets.env`) | FFBox config; Max is posted through FFBox for every machine (`post_as_max`, w901); this config is only for the ffdiscord CLI's reads | a person | M | present on BEAST | **yes** (`secrets.env`) | ff-agents `project-memory/memories/feedback-never-print-a-secret-file.md:8-22`, `ci-release/SKILL.md:240` |
| `~/.config/ffnightly/ffactory.json` | the nightly's FF Factory URL and API key | a person | M | not seen | **yes** | `scripts/nightly/ffactory_intake.py:8-9,22` |
| `~/.steamcmd-home/` (M5) | steamcmd's own login cache (last-resort uploads) | a person | M | not seen | **yes** | ff-agents `mp-beta-deploy/SKILL.md:157-175` |
| `~/.codex/` (BEAST) | Codex's config | a person | M | not sized | yes | — |

### 1.7 Unity

| Path | For | Created by | Scope | BEAST size | Secret | Code |
|---|---|---|---|---|---|---|
| `C:\Program Files\Unity\Hub\Editor\6000.3.19f1\` (Hub default), `/Applications/Unity/Hub/Editor` | the editors | Unity Hub | M | not sized | no | `machine/unity.ts:214` (`editorBinary`: `unity_path`, `unity_editor_root`, the Hub's lists, its defaults) |
| `%APPDATA%\UnityHub` (`editors-v2.json`, `secondaryInstallPath.json`), `~/Library/Application Support/UnityHub` | where the Hub put editors | Unity Hub | M | 47 MB | no | `machine/unity.ts:214`; docs/machines.md "Finding Unity" |
| `%LOCALAPPDATA%\Unity\` (`Editor\Editor.log`, `cache\`, `licenses\`, `config\`) | the shared editor log, the package cache, the **licence** | Unity | M | 449 MB (`cache` 52 MB) | licence file | `machine/unity.ts:502-503`; `server/cleanup.ts:203-206` |
| `%USERPROFILE%\AppData\LocalLow\Unity\Caches\GiCache`, `~/Library/Caches/com.unity3d.UnityEditor/GiCache` | GI cache | Unity | M | 5 MB | no | `server/cleanup.ts:204,225` |
| `<sandbox>/Library/BurstCache`, `Library/ShaderCache`, `Library/Bee`, `Library/PackageCache` | the Burst, shader and build caches: **already per sandbox** (measured in `agent-mcp`) | Unity | S | inside each Library | no | — |
| `%USERPROFILE%\AppData\LocalLow\Never Games\finalfactory\` (Mac: `~/Library/Application Support/Never Games/finalfactory/`): `saves/`, `DeterminismAudit/`, `AgentControl/`, `desyncReports/`, `TestResults.xml` | the game's `persistentDataPath`, shared by every editor and player of that OS user | the game | M | 8.9 GB | `AgentControl/session-*.json` holds a bearer token | game `SaveGameManager.cs:217`; `scripts/nightly/lab.py:28-38`; ff-factory `server/agents.ts:167` (the brief) |
| `~/Library/Logs/Unity/` (Mac) | Editor.log and crashes | Unity | M | n/a | no | `machine/unity.ts:489`; `server/cleanup.ts:221-222` |

### 1.8 OS registrations

| What | For | Created by | Runs as | Code |
|---|---|---|---|---|
| `FFFactoryDaemon` scheduled task (Windows) | the daemon at logon, non-elevated, in the interactive session | deploy | the person | `server/machineDeployWin.ts:23,389-441` |
| `com.fffactory.daemon` LaunchAgent, `~/Library/LaunchAgents/com.fffactory.daemon.plist` | the daemon in the GUI session | deploy | the person | `server/machineDeploy.ts:17,187-190,358` |
| `ffsb-helper-mount`, `-trim`, `-compact`, `-detach`, `-reboot` tasks; `%ProgramData%\ffsb-helpers\` (`ffsb-helper.ps1`, `results\`) | the Dev Drive remount and maintenance (BEAST) | `scripts/install-privileged-helpers.ps1` (admin) | SYSTEM | `install-privileged-helpers.ps1:41-78`; `machine/hostGuard.ts` (w466) |
| `<root>\devdrive.vhdx` → volume `<letter>:` (any Windows install, w900; ReFS Dev Drive, first free letter from V: down) and `<root>\devdrive.json`; the same `ffsb-helper-mount`, `-trim` and `-compact` tasks, registered with `-Flex` | the sandboxes and the seed | `scripts/worker/devdrive.ps1` (admin), `scripts/install-privileged-helpers.ps1 -Flex` | SYSTEM | `docs/worker-install.md` "The Dev Drive" |
| `C:\ffsb-devdrive.vhdx` → volume `F:` (ReFS Dev Drive, 900 GB, 213 GB free; on the same NVMe as `C:`, measured) | BEAST's sandbox volume | `scripts/devdrive.ps1:8` (admin) | — | `scripts/devdrive.ps1` |
| `ffsb-server`, `ffsb-server-nologon`, `ffsb-update` (BEAST) | the **portal**, not a worker: they leave with w510 and the VM | `scripts/install-autostart.ps1` | the person | `scripts/common.ps1:7` |
| `ff-nightly-e2e-watchdog` (BEAST) | the nightly watchdog | `install_schedule.sh` over ssh | the person | `scripts/nightly/install_schedule.sh:27` |
| ad-hoc tasks `FF-Build-b2f087c8c-Editor`, `FF-LiveMP-e3d68fd01-PoweredMining-Host`, `ff-worker-leg`, `ff-detach-test` (BEAST) | left from honest co-op legs; one runs a player from `ff-worker\build-normal-e3d68fd01\main\` and one runs Unity elevated (`Highest`) | agents by hand | the person | none (measured with `Get-ScheduledTask`) |
| Windows Firewall rules | inbound allow for players and Unity | the firewall prompt, `setup_player_slot_firewall.ps1` (group "Final Factory player slots") | — | `setup_player_slot_firewall.ps1:29,77-107` |

## 2. The proposal: one root per machine

### 2.1 Layout

```text
<root>/                          F:\ffw (BEAST), D:\work\ffw (LothDesktop), /Users/Shared/ffw (Macs)
  root.json                      install id, layout version, every path outside the root it created (2.3)
  daemon/                        app/, app.new/, app.old/, daemon.json (no secrets), run-daemon.ps1,
                                 sandboxes.json, cleanup*, unity-slots/, unity-mcp/<place>/, max-events.jsonl
  secrets/                       owner-only files: the machine token, the ntfy topic, the gh token, the ssh key, the bot configs
  logs/                          daemon, supervisor, install, uninstall, migration, clean-up logs
  repo/                          the install's own bare clone of the game repo (git objects + LFS store)
  sandboxes/<name>/              worktrees of repo/, each with its Library
  seed/Library/                  the Library seed (same volume as sandboxes/, for block or APFS clones)
  players/slot0..slotN-1/        the player slot pool: slotK/player/finalfactory.exe, slot.json, leases/
  nightly/                       the nightly lab (FF_NIGHTLY_ROOT): its clone, builds, runs, logs, reports
  agents/<id>/                   standing agents assigned to this machine
  scratch/                       long-lived scratch (today's _scratch, ffsb-scratch, F:\tmp)
  tmp/ffa-<session>/             agents' TMP/TEMP/TMPDIR (temp_dir)
  tmp/bench-status/              bench tickets' status files (w5834, w5905)
  tools/runner-console/          the library that keeps a cancelled CI job's hidden console, Windows (w11484)
  tmp-daemon/runner-env.json     CI runners restarted for their temp folder, until seen back (w5999; in tmp/ until w8340)
  tmp-daemon/runner-env/         each macOS plist's and Windows .env's original, kept once (w5999; in tmp/ until w8340)
  runner-tmp/<runner folder>/    temp folder of a CI runner outside the root (w5834, w5999)
  tmp-medium/ffa-<session>/      Medium agents' TMP/TEMP/TMPDIR unless daemon.json "mediumAgentFolders" is "warn" (w5862, w5869): read-only to workers
  claude/                        CLAUDE_CONFIG_DIR: settings, plugins, projects (transcripts, memory), .claude.json
    ff-slots/<slot>/             a sandbox slot's own home (w5616, slotClaudeHome warn/on): its projects links to ../../projects
  claude-medium/                 the Medium agents' CLAUDE_CONFIG_DIR (standing agents, w5543): read-only to workers
  cache-medium/uv/               the daemon's and Medium agents' UV_CACHE_DIR (the Unity MCP server's uvx, w5565): read-only to workers
  cache-medium/uv-tools/         the daemon's and Medium agents' UV_TOOL_DIR (w5693): read-only to workers
  cache-medium/cargo/            Medium agents' CARGO_HOME unless "mediumAgentFolders" is "warn" (w5862, w5869): read-only to workers
  cache-medium/<tool>/           Medium agents' pip, npm, upm, asset-store, nuget, dotnet, ms-playwright (and xdg) caches with "mediumAgentCaches": "on" (w5870)
  cache/uv-tools/                sandbox agents' and editors' UV_TOOL_DIR (uvx's temp files, w5693, w5745)
  cache/uv-bin/                  sandbox agents' and editors' UV_TOOL_BIN_DIR (`uv tool install`'s commands, w5745)
  cache/sccache/                 the ffu builds' compile cache, disk level (w7864): written by every ffu build since w8290, the CI runners' jobs and the slots' sccache, under sharedLock on too (locked there until w8290); same-user code can write it (w8107, ffu-sandboxes.md)
  cache/sccache-ports/           the compile cache's server-port registry (ports.json and its lock, w7864): the daemons' alone; locked only with sharedLock on (off by default); only in the outermost root of the machine's nested instances
  steam/                         steamcmd, its config and cached login, FFBox's release scripts: the daemon's alone (w5551, steam-upload.md)
  tools-medium/final-factory-agents/  FF Factory's own checkout of final-factory-agents, taken forward by the agent tools
                                 publish (w1476), which runs registerAgents.sh from a fresh clone beside it (w5573): read-only
                                 to workers (MEDIUM_ONLY_CHILDREN, w5597)
  tools/final-factory-agents/    where that checkout was before w5597, which workers write: no longer run or taken forward,
                                 left as it is and read only as a fallback until the new one exists
  home/                          GIT_CONFIG_GLOBAL (.gitconfig), GH_CONFIG_DIR (.config/gh), .ssh/config
    workers/<sandbox>/           a sandbox worker's own HOME, .gitconfig, .npmrc and .config/gh (w7343, daemon.json workerIsolation),
                                 and links to the person's Unity license files (macOS Library/Unity/licenses, Linux
                                 .config/unity3d/Unity/licenses), so a batch Unity under that HOME licenses (w7441)
  cache/                         UPM_CACHE_ROOT, npm and pip caches
```

`review/` is left out: review media stays on the portal (D9). No folder is named after a session, a branch or a
commit above `sandboxes/<name>` and `tmp/ffa-<session>`, and no executable runs from either (2.5).

**Path length.** Unity and its build tools still trip over Windows' 260-character paths. `F:\ffw\sandboxes\<name>` is
10 characters longer than `F:\ffsb\<name>`. *(Guess: that is within margin.)* w513 measures the longest path under a
current sandbox before it picks the folder names. A shorter `sb` instead of `sandboxes` is the fallback.

### 2.2 Volumes: subfolders may be mounts or junctions

- **BEAST.** `F:` is the Dev Drive, a VHDX on the same NVMe as `C:` (measured). It exists for ReFS block clones (the
  65 GB seed copies in seconds) and Dev Drive performance, and it is the volume Windows dropped on 2026-09-24. So the
  root goes on `F:` (`F:\ffw`), where `sandboxes/`, `seed/` and `players/` must share one volume: hard links into
  the slots (`player_slots.py:260`) and block clones need it. The daemon is what remounts `F:` (w466,
  `machine/hostGuard.ts`), so it cannot live there. `F:\ffw\daemon`, `secrets` and `logs` are **directory junctions to
  `C:\ffw-anchor\…`** in this plan. *Measured 2026-11-29 (w7178):* BEAST was installed without the anchor. There is no
  `C:\ffw-anchor`, `F:\ffw\daemon` is a real folder and `root.json` has no `devDrive` record, so the host folder is the
  root itself and the runners' standard start file is `F:\ffw\runner-start\start-runner.cmd`. Each runner's own Startup
  file on `C:` waits up to 10 minutes for that file (lothsahn, w7181), since `F:` is a VHDX a SYSTEM task mounts about
  30 s after boot (docs/self-recovery.md, "One start file for every ffu runner at logon").
- **A Dev Drive in the root (w900).** Any Windows install can have `<root>\devdrive.vhdx`, a VHDX mounted at the first free
  letter from V: down (`docs/worker-install.md`, "The Dev Drive"). `<root>\sandboxes` and `<root>\seed` are then directory
  junctions to `<letter>:\sandboxes` and `<letter>:\seed`, and `daemon.json` names the drive's paths. `daemon\`, `secrets\`,
  `players\` and the rest stay on the root's own volume: the daemon must run while the drive is gone, and the firewall
  rules name `players\`. `root.json` lists the drive (`devDrive`, and an `outside` entry for the three SYSTEM tasks).
- **A root on its Dev Drive (w1070).** A Windows install with a Dev Drive has its root on the drive, `<letter>:\ffw`, with
  no junctions; the folder given at install keeps the VHDX, `devdrive.json`, `moved.json` and, as BEAST's anchor does,
  `daemon\` and `secrets\`, which `daemon.json` names directly (`docs/worker-install.md`, "The whole root on the Dev Drive").
- **LothDesktop.** Root `V:\ffw` on its Dev Drive (`D:\work\ffw\devdrive.vhdx`, 275 GB at most), daemon and credential in
  `D:\work\ffw` (w1070, after its reinstall).
- **Macs.** One APFS container, so no junctions. `cp -c` clones the seed (`machine/sandboxes.ts`, the "Warm Library"
  rule).
- **Rules for junctions.** The installer creates them and `root.json` records each one with its target. Code never
  writes a path through a junction to git or Unity: a worktree's recorded path and a Unity project path are the
  canonical ones. The uninstall unlinks a junction before it deletes anything and never recurses through one. *(Guess:
  Windows PowerShell 5.1's `Remove-Item -Recurse` follows junctions into their targets; w513's uninstall test proves
  the safe path either way.)* `players/` is never a junction: the firewall rule must name the path the exe really
  runs from *(guess: a rule on a junction path may not match, because Windows resolves the image path; only a test
  would show it, and avoiding the junction makes the test unnecessary)*.

### 2.3 The install's own clone (lothsahn, 2026-10-06)

No agent runs in a person's clone. The install has `<root>/repo`, and every sandbox is a worktree of it. People's
clones (the old LothDesktop main clone (gone, 2026-10-10), the Macs' `~/nevergames/FinalFactory`, Ben's `C:\ffsb\_base`) are outside the install
entirely, so `ff-local-backups` is no longer needed.

- **Bare, not mirror.** `git clone --bare`, then set `remote.origin.fetch = +refs/heads/*:refs/remotes/origin/*`. A
  bare clone sets no fetch refspec, and `--mirror` maps `+refs/*:refs/*`, so a fetch would overwrite the sandboxes'
  local branches *(sourced: git-clone docs, `--bare` and `--mirror`)*. `git worktree add` works from a bare
  repository.
- **Nothing dangles.** A worktree's admin folder is `<root>/repo/worktrees/<name>`, and its `.git` file points back
  there. Both are inside the root, so deleting the root leaves no stale references anywhere. Today BEAST's sandboxes
  are registered in `C:\ffsb\_base\.git\worktrees`: 14 entries for 6 live sandboxes (measured), so the stale-entry
  problem exists already.
- **Relative worktree paths** would let a root be renamed or moved. Git 2.48 added them (`worktree.useRelativePaths`)
  *(sourced: Git 2.48 release notes; confirm before relying on it)*. BEAST has git 2.45.1 (measured), so this needs a
  git upgrade, or absolute paths and `git worktree repair` after a move.
- **Cost.**
  - Disk: about 10.3 GB per machine for the clone plus LFS at today's HEAD (git packs 1.22 GiB and 9.05 GB of LFS
    content at HEAD, measured on BEAST). The LFS store then grows with each new LFS version fetched: `_base`'s is
    8.4 GB (measured).
  - Fetch time: about 3 to 15 minutes from GitHub at 100 to 500 Mbit/s *(guess from the size; w513's install log
    measures it)*. Where a person's clone exists, the installer can take its objects with
    `git clone --bare --reference-if-able <clone> --dissociate`, which copies them locally and keeps no lasting link
    *(sourced: git-clone docs)*, and copy that clone's `.git/lfs/objects` read-only. That makes the fetch a local
    copy plus the delta from origin.
  - Each sandbox's checkout costs what it costs today.
- **The Library seed is still shared.** It is per machine and does not depend on the clone. Today `librarySource` takes
  the main clone's Library first (`machine/sandboxes.ts:117`). A bare clone has none, so the seed becomes the source
  (then a ready sandbox's, as today). BEAST's seed exists (65 GB, measured). LothDesktop's sandboxes were seeded from
  the old main clone's Library (docs/machines.md "Warm Library"; that clone is gone, 2026-10-10). Its installer copies that Library once, read-only, into
  `seed/Library`, or the first sandbox imports cold (many minutes, as the brief warns) and becomes the seed. The
  one-time script reimport after a copy stays (`machine/scriptReimport.ts`).
- **Daemon code a person's clone no longer needs** (removed in w536, 2026-10-06; the line numbers below are from before; see 5.2):
  - `machine/daemon.ts`: main-clone limits (`:917-925`), its editor and watch (`MacUnity(cfg.repoPath)`, `:216`,
    `:228`), its Unity slot holder `main` (`:714-716`, `:1115-1118`), its MCP place `_main-clone` (`:371`;
    `machine/unityMcp.ts:13-14`), its git status (`:768`), its branch switch (`:1071-1072`), its stale-output place
    (`:316`), its image listing (`:1156-1163`).
  - `machine/sandboxes.ts`: the main-clone overlap and name checks (`:95-99`, `:325-329`) point at `repo/` instead;
    `librarySource` drops the repo's Library (`:117`).
  - `server/guard.ts`: `ownCheckout`, `backupRootFor` and `backupRecipe` (`:54-56`, `:97-98`, `:151`, `:167-191`), and
    `server/agents.ts:1523`.
  - `server/machines.ts`: `mainCloneRefusal` and the main clone's `max_agents` (`:612-656`, `:738`), the clone probe
    (`server/machineDeploy.ts:110,319-320,485-498`; `server/machineDeployWin.ts:281-284`).
  - `server/standing.ts`: a standing agent on a machine runs "next to its main clone" (`:817-852`, the `repoNote`).
    It moves to `agents/<id>` with read access to `repo/` or a worktree of it.
  - `server/placement.ts`: main-clone computers in the Capacity block (docs/machines.md "Main-clone machines"); the
    M3 and the M5 become sandbox machines.

### 2.4 What moves by environment variables

A worker's environment is the daemon's process environment plus overrides (`server/launch.ts:186`:
`env: { MCP_TIMEOUT, ...baseEnv, GIT_TERMINAL_PROMPT, GCM_INTERACTIVE, ...publicGitEnv, ...spec.env }`, with `baseEnv`
the daemon's `process.env`). The editors the daemon starts inherit it too. So the installer sets these once in
`run-daemon.ps1` (Windows) or the plist's `EnvironmentVariables` (`server/machineDeploy.ts:187-190`).

| Variable | Points to | Moves | Basis |
|---|---|---|---|
| `CLAUDE_CONFIG_DIR` | `claude/` | settings, plugins (`registerAgents.sh` run with it set), `projects/` (transcripts, memory, resume); not the machine's own login, which stays in `~/.claude` | set by the daemon on itself at start since w5305 ([2.8](#28-claude-codes-folder-w5305)) |
| `TEMP`, `TMP`, `TMPDIR` | `tmp/` (the existing `temp_dir`) | agents' temp, Claude's task output | measured: today's mechanism, `machine/daemon.ts:58,126` |
| `GIT_CONFIG_GLOBAL` | `home/.gitconfig` | identity, credential helper | sourced: git-config docs (git 2.32+) |
| `GH_CONFIG_DIR` + `GH_TOKEN` | `home/.config/gh`, `secrets/gh-token` | gh's config; the token in place of the OS keyring, where BEAST's lives today (measured) | sourced: `gh help environment` |
| `GIT_SSH_COMMAND` | `ssh -F <root>/home/.ssh/config -i <root>/secrets/ssh/id_ed25519` | git over ssh | sourced: git docs |
| `UPM_CACHE_ROOT`, `ASSETSTORE_CACHE_PATH` | `cache/upm`, `cache/asset-store` | Unity's global package cache and Asset Store downloads | **in use** (w5297): `rootEnv`, `machine/sharedCaches.ts` `workerToolCacheEnv`; sourced: Unity manual, "Customize the global cache location" (the variable beats Preferences and the user config file) |
| `npm_config_cache`, `PIP_CACHE_DIR`, `NUGET_PACKAGES`, `DOTNET_CLI_HOME`, `PLAYWRIGHT_BROWSERS_PATH` | `cache/npm`, `cache/pip`, `cache/nuget/packages`, `cache/dotnet`, `cache/ms-playwright` | tool caches | **in use** (w5297): `workerToolCacheEnv`; sourced: each tool's docs |
| `XDG_CACHE_HOME` (macOS, Linux) | `cache/xdg` | every XDG-following tool's cache (gh, Mesa's shader cache, Unity's Linux editor cache). Not `XDG_CONFIG_HOME` or `XDG_DATA_HOME`: Unity's Linux licence and gh's login live there | **in use** (w5297); `server/outsideWrites.test.ts` fails if either is set |
| `GH_NO_UPDATE_NOTIFIER=1` | — | gh's update check (`state.yml` in its config folder) | **in use** (w5297); sourced: `gh help environment` |
| `TMP`, `TEMP` of a daemon-started editor (Windows) | `tmp/unity` | the sandbox editor's temp files (crash folders, Bee and shader-compiler scratch), not `%LOCALAPPDATA%\Temp` | **in use** (w5297): `machine/unity.ts` Windows `launch`, `editorTempEnv` |
| `TMPDIR`, `TEMP` and `TMP` of the daemon (every OS) | `tmp-daemon` | every `os.tmpdir()` and `mkdtemp` of the daemon and the portal code it runs, and the temp files of every git, gh, ssh, python, PowerShell, player or script it starts that inherits its environment, in place of `/tmp`, `/var/folders/...` or `%LOCALAPPDATA%\Temp` | **on by default** (w6000): daemon.json `daemonTmpdir` (`machine/daemonTemp.ts` `applyDaemonTmpdir`, at the daemon's start). Warn-safe: `off`, no root, a folder that cannot be made, or a root whose `tmp-daemon` is longer than 50 characters on macOS or Linux (`DAEMON_TMPDIR_MAX`, the socket path limit) keeps the system temp and says so in the log; nothing is refused. `ops_worker machine_update daemon_tmpdir off` is the recovery (read at the next start). The old folder is kept in `FF_SYSTEM_TMPDIR` for what reads or cleans it (the clean-up's temp rules, the browser reaper, Git Bash's `/tmp`, `systemTempDir()`); a sandbox editor on macOS or Linux gets it back as its `TMPDIR` while `editorTmpdir` is off, so that switch alone decides an editor's temp. Agents keep their `tmp/ffa-<session>`. `tmp-daemon` is a daemon-only root child (`DAEMON_ONLY_CHILDREN`: no worker reads or writes it on any OS), so a fenced process the daemon starts (a Low timed-run player, a fenced agent without its `ffa-` folder) gets the system temp named back (`systemTempEnv`) and a Windows editor gets `TMPDIR` in `tmp/unity` too. The clean-up ages `tmp-daemon`'s entries like a temp folder whenever there is a root, and `ff-leftovers remove` never removes it whole |
| `TMPDIR` of a sandbox editor (macOS, Linux) | `tmp/editor-<sandbox>` | `Path.GetTempPath()` of the editor and the game's tests, .NET's diagnostic and IPC sockets, Roslyn's `VBCSCompiler` scratch folder (its pipe stays in `/tmp`, 2.6), `UnityCBMCrashes`, in place of `/tmp` (Linux) or `/var/folders/...` (macOS) | **behind a switch** (w5833): daemon.json `editorTmpdir: "on"`, `machine/sharedCaches.ts` `editorTmpdirEnv` via `sandboxEditorEnv`. Read at the daemon's start; `editor_tmpdir off` is the recovery. The folder is made at each editor start; one that cannot be made or written is logged and the editor starts with the system temp (`machine/sandboxes.ts` `editorLaunchEnv`, review F1). Kept under 50 characters (`EDITOR_TMPDIR_MAX`) for the 104-byte socket path limit. Unity's own sockets stay in `/tmp` (2.6). Measured on biscuit with Unity 6000.3.19f1: a batch editor of the game with TMPDIR moved licensed ("Successfully resolved entitlement details" through `/tmp/Unity-LicenseClient-<user>.sock`), resolved its 87 packages over `/tmp/Unity-Upm-<pid>.sock`, exited 0, and left nothing new in `/tmp` (`ls -A /tmp` before and after). Live, through the daemon with the switch on (biscuit, 2026-11-26, w5833): the slot1 editor's `Path.GetTempPath()` was `<root>/tmp/editor-slot1/`, it licensed, registered 87 packages, ran 54 EditMode tests (`DesyncReportArtifactTest`, `ContinuousAuditJournalTest`, `LocalMultiplayerAutomationStatusWriteTest`) green, and after a clean quit `/tmp` gained only Roslyn's pipe and the daemon's own `ff-bench-<pid>-*` files. macOS not measured; w5333's Seatbelt profile lists the same `/tmp` sockets there |
| `-logFile` of a batch run | `<TMPDIR>/unity-<label>-<time>.log` | `unity-slot run -- <Unity> -batchmode ...` without its own `-logFile` wrote the person's Editor.log | **in use** (w5297): `machine/unitySlots.ts` run, `batchUnityLogFile` |
| `UV_CACHE_DIR` | `cache/uv` | uv's cache: every `uv run --with` environment the worker prompt prescribes (36.9 GB in `~/.cache/uv` on m5, 2026-11-23); the daemon runs `uv cache prune` on it daily (w5281) | **in use**: `machine/daemon.ts` `rootEnv`, `machine/sharedCaches.ts` |
| `CARGO_HOME` | `cache/cargo` | the cargo registry, index and git dependencies every ffu slot and worker cargo shares, which a fenced worker could not write in `~/.cargo` on C: (BEAST, "Access is denied (os error 5)"); one already inside the root stays, one outside it moves here, seeded once from the old one, which is only read (w5501) | **in use**: `machine/sharedCaches.ts` `workerCargoHome`, `machine/daemon.ts`, `docs/ffu-sandboxes.md`. Since w5616, with `sharedLock` warn or on, it is a seed: a sandbox worker's CARGO_HOME is its slot's own clone, `cache/slots/<sandbox>/cargo` (`machine/slotCaches.ts` `SLOT_CACHE_TOOLS`) |
| `FF_DETERMINISM_AUDIT_DIR` | `cache/determinism-audit` | the game's determinism audits, in place of `<game data>/DeterminismAudit` (5.2 GB on m5); the game's retention bounds it (w5281) | **in use**: `rootEnv`; the game's `NetworkDeterminismAuditRetention.AuditRoot` |
| `FF_PLAYER_SLOT_ROOT`, `FF_PLAYER_SLOT_COUNT` | `players/`, 8 | the slot pool; ends the drive-letter probing in `default_root()` (`player_slots.py:69-79`), which had left BEAST with firewall rules for two pools (gone since; `default_root()` now returns `<FF_WORKER_ROOT>/players` or refuses) | measured: `player_slots.py:83-87` |
| `FF_NIGHTLY_ROOT` | `nightly/` | the nightly lab | measured: `nightly.sh:17-18` |
| `FFDISCORD_HOME` | `secrets/ffdiscord` | the Max bot config, where scripts honour it | measured: `nightly.sh:43`; whether the `ffdiscord` CLI itself does is unverified |
| `FF_MAX_EVENTS`, `FF_UNITY_SLOTS` | `daemon/…` | already set by the daemon from `app_dir`. The Unity slots mailbox stays at its standard place in the home folder (not under the root), where scripts outside the daemon (the nightly harness, a build by hand) find it with no config (w469) | measured: `machine/daemon.ts:713,882`; `machine/unitySlots.ts` `slotsDir` |
| `CFFIXED_USER_HOME` (Mac only, for players) | `home/` | a Mac player's `persistentDataPath` | measured: in use by `lab.py:28-34` |
| `FF_PLAYER_HOME` | `gamedata-home/` | a worker player's own home for Unity's PlayerPrefs: the game's `player_slots.player_home_env` and the timed runs (`machine/gameData.ts` `playerHomeEnv`) turn it into the player's `XDG_CONFIG_HOME=<it>/config` (Linux) or `CFFIXED_USER_HOME=<it>` (macOS), never the worker's own; on Windows the daemon's own players (players broker, timed runs) get `TEMP` and `TMP` = `<it>/temp` (w7894: a Low player cannot write the user's `AppData\Local\Temp`; `gameData.ts` `playerTempEnv`) | **in use** (w5344): `rootEnv` |

**Not `HOME` or `USERPROFILE`.** Overriding the profile variables for every worker is tempting and wrong. On Windows,
Unity, the game and the licence find AppData through the profile's known folders. Win32-OpenSSH resolves `~` from
the account's profile. The Windows APIs Claude Code and node call would split between two homes. On a Mac,
the keychain and launchd are tied to the real home. *(Guess for each tool: the targeted variables above make the
question moot, which is why they are recommended.)*

### 2.5 Built players run only from `<root>/players/slotK`

The pool exists (w350, `scripts/nightly/player_slots.py`): a run leases a slot, mirrors the build in (hard links on the
same volume, a copy otherwise) and launches from `slotK/player/`. Rules are per exe path, so N slots need N rule sets
once per machine. The problem is the launches that bypass it. On BEAST, `Get-NetFirewallApplicationFilter` lists 382
rules for game, Unity, node and Claude executables over **183 distinct paths**: 16 slot paths, 163 non-slot
`finalfactory.exe` paths, one Unity, one node (measured). The non-slot ones, grouped:

| Rules | Path pattern | What made it |
|---|---|---|
| 58 | `C:\users\rydin\actions-runner-finalfactory-mode2\_work\_temp\finalfactory-mode2-build-…\` | the mode2 CI job on BEAST's runner: `GITHUB_ACTIONS=true` turns the pool off (`player_slots.py:94-98`), and `.github/scripts/mode2-ci-run.sh:35-41` runs from `$RUNNER_TEMP` |
| 18 + many 2s | `F:\ffsb\<sandbox>\builds\…\finalfactory.exe` | agents launching from their sandbox's build folder (most predate the pool, *guess from the names*) |
| 14, 6, 4, 2 | `%TEMP%\ffa-<session>\lab\builds\<sha>-win\player\`, `%TEMP%\ffa-…\builds\…`, `%TEMP%\finalfactory-mode2-build-…`, `%TEMP%\w25build\` | lab runs in agents' temp folders; the `{root}/player` shape matches `lab.py`'s remote fallback (*guess*) |
| 2 | `F:\ffsb-scratch\w159\builds\<sha>-win\player\` | a scratch build |
| (task) | `C:\Users\rydin\ff-worker\build-normal-e3d68fd01\main\finalfactory.exe` | the ad-hoc `FF-LiveMP-…` scheduled task (measured) |

Launches outside a slot that the code still allows (origin/develop, plugin 1.20.28):

1. **The mode2 CI jobs** (`.github/workflows/determinism-mode2.yml:32`, `determinism-nightly.yml:38` →
   `.github/scripts/mode2-ci-run.sh:35-41`): the pool is off on runners by design. Fix: the runner's service sets `FF_PLAYER_SLOTS=on`
   and `FF_PLAYER_SLOT_ROOT` (the runner is on BEAST, measured: its folder and its 58 rules), or it gets its own
   fixed slots. S, and decision 8.
2. **`lab.py`'s remote Windows peer** launches from `{root}/player` when its lease fails (`scripts/nightly/lab.py:97-111`,
   "launching from {spec['root']}/player"). Fix: refuse, as the local path does (`SlotRequired`). S, game repo.
3. **`run_build_multiplayer_audit.sh`** with `FF_PLAYER_SLOTS=off` (`player_slots.py:94-98`), and `slot_path` running a
   path as-is when it finds no player in it (`player_slots.py:180-191,600-605`). Fix: refuse in both cases on a worker
   machine. S.
4. **The determinism-audit skill** says to launch the Windows player "from `F:/ffsb/<name>/Builds/<leg>/`"
   (ff-agents `determinism-audit/SKILL.md:70`), as does the project-memory recipe
   `feedback-beast-work-goes-through-a-sandbox.md:90-91`. Fix: the slot pool wording, through
   `/ff-agents:publish-skills`. S.
5. **Ad-hoc scheduled tasks** that run players by path (`FF-LiveMP-…`, measured). Fix: retire them (decision 10), and
   the guard below.
6. `GameRelauncher` (`Assets/Scripts/Behaviours/GameRelauncher.cs:47-55`) relaunches the running exe at its own path:
   **not a violation** when that first launch came from a slot.

Every build output path (`BuildCommand2.cs:135,962`, `ShaderBenchBuild.cs`, `LightingBenchBuild.cs`, `ReleaseBuild.cs:82`,
`LocalMultiplayerVerificationBuild.cs:129`, `build_player.sh:16,51-52`) may stay where it is. A build folder is
harmless until something runs an exe from it. Nothing in the game repo builds or runs a dedicated server or a server
subtarget (searched `dedicated.?server|subtarget|EnableHeadlessMode`; headless players are the same exe with
`-batchmode -nographics`, and they go through the pool, `run_join_policy_smoke.sh:50`).

**Enforcement** (both S): the workers' guard refuses a shell command or a `Start-Process` naming `finalfactory.exe`,
`finalfactory.app` or `.app/Contents/MacOS/finalfactory` outside `<root>/players/` (the `server/guard.ts` path rules
already parse commands). The installer creates the slot rules in a group of its own, so the uninstall removes exactly
those. Optionally, `Set-NetFirewallProfile -NotifyOnListen False` turns an unknown listener into a silent block
instead of a prompt that stalls a run *(sourced: NetSecurity docs)*. It is machine-wide, so it is the owner's call
(decision 7).

**The Unity editor and sandboxes need no fixed paths.** A firewall application rule matches the program's path,
never its working folder or project (sourced: Windows Firewall application rules). BEAST has one Unity rule set, on
`C:\Program Files\Unity\Hub\Editor\6000.3.19f1\Editor\Unity.exe`, and none per sandbox, after months of editors in
many sandbox folders (measured). The editor's path changes only with a Unity upgrade: one prompt per version per
machine, which the installer pre-empts by adding a rule for each installed version. node (the daemon) only dials out:
its one rule is on the nvm path (measured).

### 2.6 What cannot move, and how it is referenced

Nothing below is a hard-coded path in the new code. Each is a key in `daemon.json` or `root.json` that the installer
fills from what it finds, and the uninstall reads.

| Item | Why it stays outside | Referenced by |
|---|---|---|
| Unity Hub and its editors; Unity's licence (`%LOCALAPPDATA%\Unity\licenses`) | shared with the person's own Unity; the licence is per OS user and machine, activated online (ff-agents `unity-personal-licence-is-activated-online.md`) | `unity_editor_root` / `unity_path` (exist today) |
| BEAST's Dev Drive (`C:\ffsb-devdrive.vhdx`), its `ffsb-helper-*` SYSTEM tasks, `%ProgramData%\ffsb-helpers` | admin and SYSTEM objects; the volume holds the root | `hostGuard.devDriveVhdx` and the helper task names (w466); `root.json.outside` |
| People's own clones and their `ff-local-backups` | not the install's | nothing: the install no longer uses them (2.3) |
| `FFFactoryDaemon` task / `com.fffactory.daemon` LaunchAgent, firewall rules, the ssh authorized key | OS stores | `root.json.outside` (name, kind) |
| The game's `persistentDataPath` on Windows (`LocalLow\Never Games\finalfactory`, 8.9 GB on BEAST) | Unity derives it from the profile's known folder, and the game has no override (searched `persistentDataPath\s*=` and data-root flags in `Assets/Scripts` and `scripts`; 48 uses in 34 files read `Application.persistentDataPath`) | `root.json.outside` for clean-up of saves the install made; decision 5 |
| `~/.unity-mcp` | the MCP-for-Unity editor plugin writes there (`machine/unityMcp.ts:75`) | the daemon's `unityMcpServer` / status-dir setting |
| `%ProgramData%\FinalFactory\player-slots.json` | **can go**: with `FF_PLAYER_SLOT_ROOT` set by the daemon it is no longer read | — |

### 2.7 What still writes outside the root, per OS (w5297, 2026-11-23)

lothsahn (w5297): "under no circumstances should workers write outside of ffw." This is the inventory from the code
(this repo, the game repo's scripts and the ff-agents skills), not from a disk scan. `server/outsideWrites.test.ts` fails
when a new place in the daemon names the home folder, AppData or the system temp, or a folder in `rootEnv` leaves the root.
**Fixed** means moved into the root; **next** means a step handed up under w5297; **exception** stays outside, with why.

| What | Windows | macOS | Linux | Status |
|---|---|---|---|---|
| uv cache, determinism audits | `~/.cache/uv`, `<game data>/DeterminismAudit` | same | same | **fixed** (w5281): `cache/uv`, `cache/determinism-audit` |
| pip, npm, NuGet, dotnet, Playwright caches | `%LOCALAPPDATA%\pip`, `%LOCALAPPDATA%\npm-cache`, `~/.nuget`, `~/.dotnet`, `%LOCALAPPDATA%\ms-playwright` | `~/Library/Caches/...`, `~/.npm`, `~/.nuget` | `~/.cache/...`, `~/.npm`, `~/.nuget` | **fixed** (w5297): `cache/<tool>` |
| Unity Package Manager and Asset Store caches | `%LOCALAPPDATA%\Unity\cache`, `%APPDATA%\Unity\Asset Store-5.x` | `~/Library/Unity/cache` | `~/.config/unity3d/cache` | **fixed** (w5297): `cache/upm`, `cache/asset-store` |
| XDG caches (gh, Mesa, Unity's Linux cache) | — | `~/.cache` | `~/.cache` | **fixed** (w5297): `cache/xdg` |
| gh's update check | `%APPDATA%\GitHub CLI\state.yml` | `~/.config/gh/state.yml` | same | **fixed** (w5297): `GH_NO_UPDATE_NOTIFIER` |
| A batch Unity run's log with no `-logFile` | `%LOCALAPPDATA%\Unity\Editor\Editor.log` | `~/Library/Logs/Unity/Editor.log` | `~/.config/unity3d/Editor.log` | **fixed** (w5297): the worker's `TMPDIR` |
| The daemon's own temp files (its `os.tmpdir()`, and children that inherit its environment) | `%LOCALAPPDATA%\Temp` | `/var/folders/...` | `/tmp` | **fixed** (w6000): `tmp-daemon`, daemon.json `daemonTmpdir` (default on; `ops_worker machine_update daemon_tmpdir off` the recovery). `server/w6000SystemTemp.test.ts` holds the census of every place left in `machine/`, `server/` and `shared/` that names the system temp, each with why it stays (readers, comments, portal-VM-only code, test kits, the Linux write lock's `/tmp` rule for Unity's sockets). A program `ff-leftovers launch` starts for a person gets that person's own temp folder (`personEnv`): it is theirs, not the worker's |
| A sandbox editor's temp files | `%LOCALAPPDATA%\Temp` | `/var/folders/...` | `/tmp` | **fixed** on Windows (`tmp/unity`); on macOS and Linux `tmp/editor-<sandbox>` behind daemon.json `editorTmpdir: "on"` (w5833, off by default; `ops_worker machine_update editor_tmpdir`) |
| Unity's own IPC sockets: `Unity-LicenseClient-<user>.sock` (and `-notifications`), `Unity-Upm-<pid>.sock`, `Unity-ShaderCompilerIPC-<pid>-<n>.sock`, `ilpp.sock-<hash>`, `Unity-hubIPCService.sock`; Roslyn's compiler server pipe `<43-character hash>` (the `-pipename:` of `VBCSCompiler.dll`) | named pipes | `/tmp` | `/tmp` | **exception** (w5833, measured on biscuit): the editor builds these paths on `/tmp` whatever TMPDIR says, and the licensing client and Hub that own two of them are the person's. A cleanly closed editor removes its UPM and shader-compiler sockets; one killed leaves `Unity-Upm-<pid>.sock` behind (27 on biscuit, 2026-11-25). Roslyn (`DotNetSdkRoslyn/VBCSCompiler.dll` and `csc.dll` hold a literal `/tmp`) puts its compiler server's pipe at `/tmp/<hash of user and compiler folder>` whatever TMPDIR says; the server outlives the editor by a few minutes and leaves that socket behind when it exits (measured on biscuit, 2026-11-26), one entry per user and Unity version, reused by the next editor |
| CI runners' temp files: .NET's `clr-debug-pipe-<pid>-*` and `dotnet-diagnostic-<pid>-*-socket`, a job's tools' scratch | `%LOCALAPPDATA%\Temp` | `/var/folders/.../T` | `/tmp` | **fixed**: `<runner folder>/_tmp` inside the root, `runner-tmp/<runner folder name>` for one outside it, with `DOTNET_EnableDiagnostics=0`. Linux: a systemd drop-in (w5834, `machine/runnerUnits.ts`); macOS: the runner's LaunchAgent plist `EnvironmentVariables` (outside the root: the service's own configuration); Windows: the runner's `.env` (TEMP, TMP, TMPDIR) (w5999, `machine/runnerEnv.ts`). Each idle listener started without it is restarted once; originals kept in `tmp/runner-env/`, restarts in `tmp/runner-env.json` |
| Agents' temp | — | — | — | already inside: `tmp/ffa-<session>`, and only there with daemon.json `ownTemp` "on" (w11505, docs/worker-fence.md "Own temp folder only") |
| Claude Code's folder (transcripts, plugins, settings) | `%USERPROFILE%\.claude` | `~/.claude` | `~/.claude` | **fixed** (w5305): `claude/`, once the tools publish has installed the plugins there ([2.8](#28-claude-codes-folder-w5305)); the machine's own login and registerAgents.sh's marker stay (**exception**) |
| The game's data folder (saves, settings, AgentControl, desync reports, playtest sessions, timed runs' save copy) | `AppData\LocalLow\Never Games\finalfactory` | `~/Library/Application Support/Never Games/finalfactory` | `~/.config/unity3d/Never Games/finalfactory` | **fixed** (w5306): the daemon sets `FF_GAME_DATA_DIR=<root>/gamedata` (`rootEnv`, `machine/gameData.ts`), which `GameDataPaths.Root` takes since game PR #4237; since w5557 a sandbox's editor and agent get their own `<root>/gamedata/sandboxes/<sandbox>` (`sandboxGameDataEnv`: the editor's launch env in `machine/sandboxes.ts`, the agent's in `slotEnv`, so the players and batch runs it starts inherit it), while timed and nightly runs keep `<root>/gamedata`; the daemon's readers and clean-up list each sandbox's folder (`gameDataRoots`), and so do the game's `scripts/game_data.py where` and `player_slots.py` (`FF_GAME_DATA_ROOT` first, then `FF_GAME_DATA_DIR`, w5307). A branch or player build from before #4237 ignores it and still writes the old folder, so the daemon's readers look in both: the live view's session files (`machine/live.ts` `agentControlDirs`, the override first) and the timed run's save copy (`machine/timedRunner.ts`: `savesDirsFor` reads each build's `FFCore.dll` for the variable's literal and copies the save where that build loads it, both folders when it cannot tell) |
| A slot player's `Player.log` | `LocalLow\...\Player.log` | `~/Library/Logs/Never Games/...` | `~/.config/unity3d/.../Player.log` | **fixed** (game PR #4237): `player_slots.py launch` passes `-logFile` under the worker's temp folder when `FF_WORKER_ROOT` is set and the caller gave none |
| watch_video's cache and spend file | `~/.cache/watch_video`, `~/.config/ff-watch-video/spend.json` | same | same | **fixed** (w5307, final-factory-agents#1026): `cache/watch_video`, `cache/ff-watch-video/spend.json` when `FF_WORKER_ROOT` is set; the key file `gemini.env` stays in `~/.config/ff-watch-video`, a person's own secret |
| honest-coop `agent_http` screenshots | beside the script in the plugin cache | same | same | **fixed** (w5307): the temp folder |
| The game repo's scripts naming the game's data folder (69 audit, agent, feel and bench scripts, record_clip, honest-coop `agent_http`) | `AppData\LocalLow\Never Games\finalfactory` spelled out | `~/Library/Application Support/...` | `~/.config/unity3d/...` | **fixed** (w5307, FinalFactory#4239): they read `game_data.py root` / `scripts/game_data_root.sh`, `FF_GAME_DATA_ROOT` first, so they follow the game's data folder when it moves; `test_no_stale_game_data_paths.py` fails on a new one |
| Game scripts' scratch files (cross-machine audits, editor-preflight, sp-dumpcamps diff, agent smoke tests) | — | `/tmp`, `/private/tmp` | `/tmp` | **fixed** (w5307): `$TMPDIR`, and over ssh the client's own `TMPDIR` |
| `launch-editor.sh`'s editor log, `ffresume`'s settings | Unity's default `Editor.log`, `~/.ffresume.json` | same | same | **fixed** (w5307): `logs/unity/editor-<checkout>.log` when `FF_WORKER_ROOT` is set and `FF_EDITOR_LOGFILE` is not; `<root>/ffresume.json` first |
| `run_cross_machine_build_audit.sh`'s player build | — | `/private/tmp/finalfactory-mp-audit` | — | **exception** (w5307): the build is copied to the same path on both Macs, so it cannot follow one machine's `TMPDIR`; `FF_BUILD_DIR` moves it |
| Remote fallbacks in the cross-machine audits | — | the client's `~/Library/Application Support/...`, `/tmp` | — | **exception** (w5307): used only when the client cannot answer `game_data.py root` or its `TMPDIR` over ssh |
| The nightly lab's helpers, `steam_cloud_check.py`, `seed_load_list_saves.py` | the per-OS data folder spelled out | same | same | **exception** (w5307): `nightly/player_slots.py` and `pair_relay.py` are copied alone to other machines, so each keeps its own copy of the per-OS rule, `FF_GAME_DATA_ROOT` first; `lab.py` and `ffnightly_linux.py` name the lab's other machines' and lab users' folders; `steam_cloud_check.py` names Steam Cloud's relative path; `seed_load_list_saves.py` builds a throwaway XDG root on purpose. Each is listed with its reason in the game repo's `test_no_stale_game_data_paths.py` |
| Unity slots mailbox and shims | `<root>/unity-slots` | same | same | **fixed** (w5377): a worker root's own; the daemon sets `FF_UNITY_SLOTS` for all it starts, and `slotsDir()` finds it from `FF_WORKER_ROOT`. Outside a worker root it stays `~/.ff-factory/unity-slots` (w469) |
| `~/.unity-mcp` (status files, port registry) | yes | yes | yes | **exception**: the MCP-for-Unity package's port registry has no setting (`PortManager.cs:316`, v10.3.0), and the daemon reads the editors' files there (`server/unityHang.ts`, `server/unityMcp.ts`) to mirror them per place into `UNITY_MCP_STATUS_DIR` (`machine/unityMcp.ts`) (w5307) |
| Unity's own logs and licence, Unity Hub | `%LOCALAPPDATA%\Unity`, `%APPDATA%\UnityHub` | `~/Library/Logs/Unity`, `~/Library/Unity` | `~/.config/unity3d`, `~/.local/share/unity3d` | **exception**: shared with the person's Unity; the licence is per OS user |
| EditorPrefs (Burst) and an editor's PlayerPrefs (the perf test framework's `PT_Run`, Addressables' `AddressablesRuntimeDataPath`) | registry `HKCU\Software\Unity Technologies`, `HKCU\Software\Unity\UnityEditor\Never Games\finalfactory` | `~/Library/Preferences/com.unity3d.*.plist`, `unity.Never Games.finalfactory.plist` | `~/.local/share/unity3d/prefs`; the editor's PlayerPrefs file not located | **exception** (w5344): Unity's own stores; moving an editor's home would move its licence and EditorPrefs with it, not tried |
| A player's Unity PlayerPrefs (the native `Screenmanager *` keys at every quit, Unity Services' installation id and auth tokens on a Relay start, Backtrace's `backtrace-machine-id`; game repo `Documentation/User-Data-Folder.md`, "What still writes PlayerPrefs (w5343)") | registry `HKCU\Software\Never Games\finalfactory` | `~/Library/Preferences/com.Never-Games.finalfactory.plist` | `~/.config/unity3d/Never Games/finalfactory/prefs` | **fixed** on Linux and macOS (w5344): the daemon sets `FF_PLAYER_HOME=<root>/gamedata-home` (`rootEnv`), and a player of a build that reads `FF_GAME_DATA_DIR` gets `XDG_CONFIG_HOME=<it>/config` (Linux) or `CFFIXED_USER_HOME=<it>` (macOS, the real Steam folder linked in) from the game's `player_slots.player_home_env` (slot launches, `lab.py`, pair legs) and from `playerHomeEnv` (`machine/gameData.ts`, timed runs). **exception** on Windows: no variable moves HKCU; a separate local account per worker would, not built |
| App Nap off for Unity | — | `defaults write <Unity> NSAppSleepDisabled` | — | **exception**: a user default |
| The daemon's OS job, firewall rules, ssh key, BEAST's Dev Drive and helper tasks | scheduled task, firewall | LaunchAgent plist | transient systemd unit; CI runner drop-ins | **exception**: OS stores |
| git and gh logins | `~/.gitconfig`, `%APPDATA%\GitHub CLI` | `~/.gitconfig`, `~/.config/gh` | same | **exception**: the person's own logins; agents use `GH_TOKEN` and `GIT_CONFIG_*` and write neither |
| The performance package's `TestResults.xml` and `PerformanceTestResults.json` | `<persistentDataPath>/TestResults.xml` | same | same | **exception** (w5306): `com.unity.test-framework.performance` `Editor/PerformanceTestRunSaver.cs` writes both to `Application.persistentDataPath` after every editor test run, whatever `-testResults` says, and `persistentDataPath` has no setting. The daemon starts no test run itself (no `-runTests` in `machine/` or `server/`), and the game's own runs read their results from `-testResults` or the MCP job, never this file (CLAUDE.md). A few kB, overwritten each run |
| Backtrace's crash database | `<persistentDataPath>/backtrace` | same | same | **fixed** (w5348, game PR #4260): when `FF_GAME_DATA_DIR` is set, `BacktraceVersionedDatabase.Redirect` points the client's database at `<root>/gamedata/backtrace` before any `Awake`, where `NativeCrashCollector` already read its sessions; players keep `${Application.persistentDataPath}/backtrace` (`Assets/Main Backtrace Configuration.asset:44`). A branch or build from before that PR still writes the old folder |
| The Unity editor's Analytics file (`Unity/<project cloud id>/Editor/Analytics/values`, about 140 bytes of engine and app version) | `AppData\LocalLow\Never Games\finalfactory\Unity\...` | `~/Library/Application Support/Never Games/finalfactory/Unity/...` (expected; not seen) | `~/.config/unity3d/Never Games/finalfactory/Unity/...` | **exception** (w5348): the editor's own analytics writes it under `persistentDataPath` on every launch even with the project's Unity Analytics off (`ProjectSettings/UnityConnectSettings.asset` `UnityAnalyticsSettings.m_Enabled: 0`; BEAST's copy last written 2026-11-23 14:11 by a 6000.3.19f1 editor). Unity documents no command-line option or environment variable that moves or stops it: the manual's only switch is Preferences > General > Disable Editor Analytics (an EditorPrefs value, a person's setting) or the Unity ID privacy page ([EditorAnalytics](https://docs.unity3d.com/Manual/EditorAnalytics.html)). `persistentDataPath` itself has no setting on Windows (the LocalLow known folder) or macOS (the home folder); on Linux it follows `XDG_CONFIG_HOME` ([persistentDataPath](https://docs.unity.com/en-us/engine/6000.3/script-reference/unityengine/application/persistentdatapath)), but setting that for the editor also moves every child process's config (git, gh) and Unity still writes some files to `~/.config/unity3d` ([UUM issue, Won't Fix](https://issuetracker.unity3d.com/issues/linux-editor-saves-some-data-to-slash-dot-config-slash-unity3d-even-if-xdg-config-home-is-redefined)), so it is not used. Slot players write no such file (none on BEAST) |
| Steam | the Steam client's own folders | same | same | **exception**: the person's Steam |
| Hugging Face's folder (the voice tools' Whisper and Kokoro; any child that loads a model by name) | `%USERPROFILE%\.cache\huggingface` | `~/.cache/huggingface` | same | **fixed** (w9769): the portal's and each daemon's voice tools set `HF_HOME=<toolsDir>/hf-home` for the setup and the running workers (`server/voiceSetup.ts` hfHome, voiceSetupEnv; `server/voice.ts` PyCommand). Their models were always downloaded into `<toolsDir>/models` (`download_model(..., output_dir)`). On macOS and Linux every other daemon child has `XDG_CACHE_HOME=<root>/cache/xdg`, which huggingface_hub follows. A run outside FF Factory (a person's own `scripts/narration/narration_import.py`, which loads faster-whisper by model name) still writes `~/.cache/huggingface`. The 7.1 GB there on m5 (w9767) comes from no writer in this code today; its owner decides whether to keep it |
| Codex: `~/.codex`, `~/.cache/codex-runtimes`; `~/.cache/firefly2` | — | yes | — | **not FF Factory** (w9769): no code here starts Codex or names `CODEX_HOME` (`server/outsideWrites.test.ts` fails if one does). `server/strayWrite.ts` only leaves a worker's own `$HOME/.codex` open to its Write tool, and that `$HOME` is the worker's home under `<root>/home/workers` where worker isolation is on. Nothing in this repo, the game repo's scripts or the ff-agents skills names `firefly`. All three are the person's own tools |
| `~/.config/finalfactory/unity-slots.json`, `~/.config/finalfactory/player-slots.json` | `%ProgramData%\FinalFactory\player-slots.json` | yes | yes | **exception** (w469, w576, w5377): pointers of a few hundred bytes. `scripts/worker/worker.ts` (writeSlotsPointer, writeMacSlotConfig) writes them once at install, so that `unity_slot.py` and `player_slots.py` started outside the daemon find the root, and its uninstall removes them. The scripts only read them. Inside FF Factory, `FF_UNITY_SLOTS` and `FF_PLAYER_SLOT_ROOT` come first |
| `~/.config/ffdiscord`, `~/.config/ffbox`, `~/ff-pipeline` | same under the profile | yes | yes | **exception** (w9769): the Discord bot's config (its token) and read cursors, which a person sets up on the watch host (`FFDISCORD_HOME` moves them). A sandbox worker's `~` is its own home under `<root>/home/workers` where worker isolation is on, and its Max posts go through the daemon (`FF_MAX_EVENTS`). `~/ff-pipeline` belongs to the game repo's standalone `scripts/pipeline`, which no FF Factory code starts (`FF_PIPELINE_HOME` moves it) |
| The person's Claude Code folder: `~/.claude/projects` transcripts from before w5305, `~/.claude.json` | `%USERPROFILE%\.claude` | `~/.claude` | same | **exception** (w9769, measured on m3 2026-12-18): no FF Factory session has made a transcript under `~/.claude/projects` since 2026-11-23 11:33 (file birth times; only the person's own sessions since). Later modified times there (2026-12-13 on m3; on m5 w9767 saw 2026-12-12, by the same pattern but not measured there) come from the daemon's transcript scrubber, which masks secrets in the old files in place (`machine/daemon.ts` CliScrubber `legacyProjectsDirs`). The usage probe runs on the machine's own login there with `persistSession: false` (no transcript), and Claude Code keeps `~/.claude.json` up to date. `agentClaudeEnv` still falls back to `~/.claude` for a launch without its own credential (none since the vault: every agent carries a vault token) or before the tools publish has installed the plugins (2.8). The old FF Factory transcripts (2.9 GB on m5) stay until their owner decides (w9769) |
| `~/.cache/uv`, `~/.cache/gh`, `~/.cache/watch_video` written by runs outside FF Factory | — | yes | yes | **not FF Factory** (w9769, measured on m3): the daemon gives every child `UV_CACHE_DIR`, `XDG_CACHE_HOME` and `FF_WORKER_ROOT` (`rootEnv`, applied to its own `process.env` at start). On m3 the newest `~/.cache/gh` file is from 2026-11-23 02:14 (the w5297 move) and `~/.cache/watch_video` from 2026-09-30. `~/.cache/uv` was still written on 2026-12-17 by `uvx` installing a FastMCP server (cyclopts, fastapi): the person's own Claude Code MCP entries (`~/.claude.json`, `~/.local/bin/uvx`), not a daemon child |
| `ff-leftovers launch` (a program for a person) | its temp and home | same | same | **exception** (w4047): the person goes on using it |

### 2.8 Claude Code's folder (w5305)

lothsahn (w5297): "under no circumstances should workers write outside of ffw". Before w5305 a main install left
`CLAUDE_CONFIG_DIR` unset, so every agent's transcripts, plugins and settings went to the person's `~/.claude` (8.6 GB on
m5); only `worker.ts install --instance` set it, in `daemon.json` `env`. Now `server/claudeHome.ts` moves a worker root's
agents to `<root>/claude`, in four parts that landed together:

1. **The daemon's own environment.** At start (`machine/daemon.ts`, after `rootEnv`) `moveClaudeHome` sets
   `CLAUDE_CONFIG_DIR=<root>/claude` on `process.env`, makes the folder and remembers the one it left in
   `FF_CLAUDE_LEGACY_DIR` (and `FF_CLAUDE_WORKER_DIR`). Every reader that follows the variable looks there: the transcript
   scrubber (which scans the legacy `projects/` too), `cliTranscriptPath`, plugin paths (`FF_SKILLS`), the evidence gate.
   It does nothing when `daemon.json` `env` names a `CLAUDE_CONFIG_DIR` (an instance's own) or sets `FF_CLAUDE_HOME` to
   `legacy` (the off switch).
   The variable stays on the daemon's side: `buildOptions` drops it from every agent's environment (w5559,
   `withoutLoginPaths`), since that folder holds the machine's own claude.ai login and a worker runs on its vault token.
2. **Plugins before agents.** `worker.ts tools` (the rollout's tools publish after each verified portal deploy) runs
   `registerAgents.sh` with `CLAUDE_CONFIG_DIR=<root>/claude`, so the plugins (the machine's remembered set, ff-discord
   included where a person asked for it) install there. The person's own `~/.claude` plugins are no longer updated by the
   publish: they are theirs. Until `<root>/claude/plugins/installed_plugins.json` lists ff-agents, a sandbox's agent still
   starts there (`agentClaudeEnv`), without the plugins' slash commands, and `FF_SKILLS` names the legacy folder's. Before
   w11567 it started on the legacy folder, which no worker fence lets it write: Claude Code ran on, saved no transcript,
   and the conversation was lost at its next stop.
   **A light project's root** (its own root, served by a child daemon) never gets the publish, which runs for the
   computer's main root alone. Its daemon fills `claude` and `claude-medium` from the main root's `claude-medium`
   (`fillProjectHomes`, w11567), which no worker can write, at its start and every 5 minutes while the versions differ.
3. **Resume.** A session whose home has no transcript for it, but whose legacy folder does, gets a copy there before it
   resumes (`bringTranscript`, w11567; run by the agent host, refused through a link a worker planted). Two turns in a row
   that add nothing to a session's transcript are said in the session and the log while it runs (`checkWritten` in
   `server/sessions.ts`). `cliTranscriptPath` looks for a transcript in both folders. From w5305 to w5559 (2026-11-23 to 11-25)
   `carryTranscript` also copied a resumed conversation's `<id>.jsonl` and `<id>/` folder from the legacy `projects/` into the
   new one. It ran only when the agent's environment carried `FF_CLAUDE_LEGACY_DIR`, which `withoutLoginPaths` has dropped
   since w5559, so w8360 removed it rather than fence it against links a worker could plant in its own `projects/`. An
   agent's own environment no longer names the legacy folder, so `cliTranscriptPath` looks there only for the daemon's
   readers.
4. **Settings and config.** `settings.json` is carried once (marker `<root>/claude/.ff-settings-carried`) by the daemon's
   start or the tools publish, whichever runs first: keys the new file lacks, never `enabledPlugins`,
   `extraKnownMarketplaces`, credential helpers (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`,
   `otelHeadersHelper`) or an `env` entry whose name looks like a secret. The Unity MCP entry is read from
   `<root>/claude/.claude.json` first, then the person's `~/.claude.json`, where MCP for Unity registers it
   (`machine/unityMcp.ts`).

Each sandbox slot can have its own home inside it, `claude/ff-slots/<slot>`, with its transcripts still in the shared
`projects` (w5616, `daemon.json` `slotClaudeHome`): [worker-fence.md](worker-fence.md#per-slot-claude-code-home-w5616-macos-and-linux).

What stays in `~/.claude`, on purpose:

- **The machine's own claude.ai login.** macOS keeps it in the Keychain under a name that depends on `CLAUDE_CONFIG_DIR`,
  Windows and Linux in `~/.claude/.credentials.json`; it is never moved or copied. The usage probe (`loginClaudeEnv`) and an
  agent with no Claude credential of its own run with the variable unset. Every portal agent has a vault token
  (`server/secrets.ts`), so in practice only the probe reads it.
- **registerAgents.sh's checkout marker and plugin set** (`$HOME/.claude/final-factory-agents-checkout`, `-plugins`):
  registerAgents.sh writes them and publish-skills reads the marker at that fixed path (final-factory-agents
  `registerAgents.sh:40-41`, `publish-skills/SKILL.md:22`), so `server/agentTools.ts` and `server/strayWrite.ts` keep
  reading them there. Moving them is a change in final-factory-agents first.

**The Medium agents' folder** (w5543, item 6 of the w5451 audit; lothsahn: "File it: separate Claude settings folder for
Medium agents"). On a machine only a sandbox launch is fenced (`machine/daemon.ts` runSpec); a standing agent runs at
Medium. Loading settings, hooks and plugins from `<root>/claude`, which every worker can write, let a worker plant a
hook a Medium agent would run. So an agent with no sandbox gets `CLAUDE_CONFIG_DIR=<root>/claude-medium`
(`FF_CLAUDE_MEDIUM_DIR`; `server/launch.ts` `buildOptions`, `server/claudeHome.ts` `agentClaudeEnv(..., medium)`), and
the evidence gate's pr_evidence.py lookup reads its plugins there (`mediumPluginClaudeEnv`). The folder is kept Medium on
Windows (`machine/lowIntegrity.ts` `MEDIUM_CHILDREN`) and read-only under the Landlock and Seatbelt fences
(`machine/writeLock.ts` `LOCKED_CHILDREN`, `server/workerFence.ts` `READ_ONLY_IN_ROOT`).
- **Plugins**: the tools publish (`server/agentTools.ts`) runs registerAgents.sh from its one checkout into both folders,
  workers' first, in the same run; either failing fails the publish, so the two cannot drift. The Medium run logs
  `Agent tools before/after (Medium agents, <dir>):`, which the rollout's parser does not read. Until its
  `installed_plugins.json` lists the plugins, a Medium agent uses `~/.claude` as before w5305, never `<root>/claude`.
- **Settings** are carried once from `~/.claude` (never from the workers' folder) by the daemon and the tools publish.
- **Transcripts**: `claudeDirs` reads in the order own, workers', Medium, legacy; the transcript scrubber reads
  `claude-medium/projects` too. Nothing is copied between them (the w5305 copy, `carryTranscript`, was dead before this
  landed and went in w8360).
- Proven by `server/claudeHome.test.ts` (a live claude run: a SessionStart hook planted in `<root>/claude` writes no
  marker for a standing spec, the Medium folder's own hook does, and a sandbox spec runs the planted one; RED with the
  launch.ts change reverted) and the live fence tests in `server/writeLock.test.ts` and `server/workerFence.test.ts`.

**The Medium uv cache** (w5565, item 5 of the w5451 audit; lothsahn: "File it: separate uv cache for the daemon and Medium
agents"). The daemon and every Medium agent ran uvx (the Unity MCP server) and `uv run --with ...` from `<root>/cache/uv`,
which fenced workers write. Now the daemon's `UV_CACHE_DIR` is `<root>/cache-medium/uv` (`machine/daemon.ts` `rootEnv`,
`machine/sharedCaches.ts` `mediumUvCacheDir`; one an older daemon carried over moves, one daemon.json names stays:
`mediumUvCacheFor`), and a sandbox agent gets the workers' `<root>/cache/uv` back (`runSpec`, `sandboxUvEnv`). The daemon
fills both with the Unity MCP package at start, Medium first, and prunes each with its own `UvCachePruner`. `cache-medium`
is in `MEDIUM_ONLY_CHILDREN` (`server/claudeHome.ts`) with `claude-medium`, so all three fences keep it from workers.
Measured on biscuit under `ff-landlock.py` (w5565): a fenced `uvx` with the Medium cache fails "Failed to initialize
cache ... Permission denied (os error 13)" and a planted file is refused; the same run on `<root>/cache/uv` installs and runs.

**Medium agents' temp folders and cargo home** (w5862, from w5838's planting audit). An agent outside a sandbox runs outside
the fences (Windows: at Medium), but its TMP, TEMP and TMPDIR were `<temp root>/ffa-<session>` (`server/cleanup.ts`
`sessionTempEnv`) and its CARGO_HOME the workers' `<root>/cache/cargo`, both folders workers write (Low on Windows; the
config's temp folder is always a fence extra). A fenced worker could plant a script or DLL there, or a cargo `config.toml`
(`runner`, `linker`) or a crate's build script, that the Medium agent then runs. `machine/mediumFolders.ts`
`planMediumFolders` decides once at start, under daemon.json `mediumAgentFolders`:
- `"warn"` (the off switch; the default until w5869 under lothsahn's warn-only-first rule): nothing moves; `logs/daemon.log` carries one line
  `WARNING medium agent folders: Medium agents' TMP/TEMP root ... and CARGO_HOME ... are in folders workers write; ...`.
- absent or `"on"` (the default since w5869, once BEAST, LothDesktop and biscuit ran with it on): Medium agents get
  `<root>/tmp-medium/ffa-<session>` and `<root>/cache-medium/cargo` (`Daemon.agentTempEnv` in
  `runSpec`); sandbox agents keep theirs. The cargo home is seeded in the background from the person's `~/.cargo`
  (`CARGO_SEED_PIECES` in `machine/sharedCaches.ts`: its config, `registry/index`, `registry/cache` and `git/db`), always
  from `~/.cargo` and never from `cache/cargo`; an agent that starts during the seed sees part of it, which costs only
  downloads. `tmp-medium` is in `MEDIUM_ONLY_CHILDREN`, so all three fences keep it from workers. Clean-up, the session
  sweep, `ff-leftovers` and the agents' read grants find a session's folder in either root (`Daemon.sessionTemps`); the
  age-based clean-up rules (`agent-temp`, `temp-old`, `temp-clones`: `cleanupRules`' `mediumTemp`) and the clean-up facts
  (`CleanupFacts.mediumTempRoot`, judged by `judgePath` and listed by `planFolders`) cover `tmp-medium` too (w5869).
  `Daemon.sessionTemp`, the one folder `timed_run`, `publish_attachment` and the sweeper's `dirOf` use, picks a session's
  `tmp-medium` folder only when it exists and the session is not a sandbox one (w5869, w5871's F1): a Medium agent that
  started before the switch went on, or whose own folder could not be made, keeps its shared-root folder for its life.
  After the switch, a resumed Medium worker gets a new, empty `tmp-medium/ffa-<session>`; its old shared-root folder stays
  until the request-aware clean-up removes it.
- Exposure is judged by `workerWritable`: a folder inside a root child workers write, a fence extra outside the root, or a
  folder a fence opens whole wherever it is (`workerIntegrityAllow`, `writeLockExtra`, and `<root>/transcripts` while
  `transcriptLock` is not on; w5869, w5871's F3).
- A folder that cannot be made, or one a worker could still write, keeps today's with a `WARNING medium agent folders:
  could not make ...` line, so the switch never stops an agent and needs nobody at the machine. No fence, no change.
Still Low-writable then: the other tool caches, an ffu slot's `CARGO_TARGET_DIR` and checkout, and the children of `tools`
(the next paragraph).
Tests: `server/mediumFolders.test.ts` (every path the Medium env names lies outside `lowTargets` and `openChildren`).

**Medium agents' other tool caches, the user PATH, ffu slots and the tools checkouts** (w5870, w5862's follow-up; the same
warn-only-first rule, lothsahn). What a Medium agent or the daemon still ran from a folder workers write:
- The tool caches `workerToolCacheEnv` (`machine/sharedCaches.ts`) gives every agent in `<root>/cache`: a .NET global tool
  under `DOTNET_CLI_HOME`, a Playwright browser, an npm or pip package, a NuGet package's build targets. `planMediumCaches`
  (`machine/mediumFolders.ts`) decides once at start under daemon.json `mediumAgentCaches`: absent or `"warn"` logs one
  `WARNING medium agent caches: ...` line; `"on"` gives Medium agents `<root>/cache-medium/<same name>` (`mediumCacheFor`),
  sandbox agents keep `cache`. A folder that cannot be made keeps the workers' one with a WARNING. The daemon's own env keeps
  `cache`: sandbox agents inherit it, and the daemon runs none of those tools.
- The user PATH: .NET's first run adds `$DOTNET_CLI_HOME/.dotnet/tools` to HKCU's PATH (BEAST's held
  `F:\ffw\cache\dotnet\.dotnet\tools`, measured), which every Medium process of the account searches. `fixUserPath` (Windows,
  at start) warns; with `"on"` it writes the PATH back without the entries in worker-writable folders, its registry kind kept.
  The value goes both ways as base64 of its UTF-8 bytes (a non-ASCII entry survives, and no quote reaches the script); the
  write happens only if the PATH is still what was read, is read back, and puts the old value back on a mismatch (w5946).
  "Folders workers write" here and for the caches includes what the fences open whole: workerIntegrityAllow,
  writeLockExtra and the transcripts folder while transcriptLock is off (the same list as `planMediumFolders`).
- The ffu slots (`<root>/ffu-sandboxes/slotN`, checkout and target): the daemon tells a Medium agent the switch in
  `FF_MEDIUM_AGENT_CACHES`; `ffu-slot take` and `where` then warn, or refuse (exit 5, `EXIT_MEDIUM_REFUSED`; 4 is "no slot
  free") and say to build in a clone in its own `$TMPDIR`. The daemon says `"on"` only when `mediumAgentCaches` is `"on"`
  and w5862's `mediumAgentFolders` made the agent's own temp folder, so that `$TMPDIR` is one no worker writes (w5946 F5).
  A Medium agent's `take` and `where` print no CARGO_HOME: it keeps its own, never the workers' `<root>/cache/cargo` (w5947).
- Always, no switch: a Medium agent's `FF_SKILLS` fallback is only `tools-medium` (`server/pluginPaths.ts` `medium`), never
  the old `<root>/tools` checkout; and the plugin refresh `worker.ts tools` runs (`registerAgents.sh`, then claude's own git
  in `<CLAUDE_CONFIG_DIR>/plugins/marketplaces/final-factory-agents`) gets safeGit's fence as command-scope config
  (`fencedRegisterEnv`, `server/agentTools.ts`): the fixed keys, a planted program key overridden and named in a WARNING, a
  planted URL rewrite removed from that checkout's config with a WARNING (`git config --local --unset-all`, fenced; only one
  that cannot be removed stops that folder's refresh). The Medium agents' folder is refreshed even when the workers' one
  failed (w5946 F6).
Tests: `server/mediumCaches.test.ts`, `server/mediumFolders.test.ts`.

**uv's tool folder, split the same way** (w5693). `uvx` takes a temp file in uv's tool folder (`UV_TOOL_DIR`, default
`~/.local/share/uv/tools`; `%APPDATA%\uv\tools` on Windows) on every run. No fence lets a worker write the person's home, so
on m5 every Seatbelt-fenced sandbox agent's Unity MCP server exited at start (UnityMCP CONNECTION_CLOSED; by hand: "Could
not create temporary file ... Operation not permitted (os error 1) at path ~/.local/share/uv/tools/.tmpTV6qWR", uv 0.11.27,
measured in w5691). Opening the home folder is no fix: the daemon and Medium agents ran uvx from it too. Now sandbox agents
get `<root>/cache/uv-tools` (`machine/sharedCaches.ts` `workerUvToolDir`, set by `sandboxUvEnv` in `runSpec` for every
sandbox agent), and the daemon and Medium agents
`<root>/cache-medium/uv-tools` (`applyMediumUvToolDir` at start; one daemon.json names stays). Fallback: when the daemon
cannot make the Medium folder it keeps uv's default and logs `uv tool folder: could not make ...`; a sandbox agent's folder
is inside `cache`, which every fence opens, and uv makes it itself. Same gap elsewhere: Landlock (`machine/writeLock.ts`)
opens no `~/.local/share/uv`, so Linux workers had it too; Windows Low agents' APPDATA is inside the root (`lowEnv`), so
theirs worked and now uses `cache/uv-tools` like the rest. Measured on m5 under the fence: with
`UV_TOOL_DIR=<root>/cache/uv-tools` the server answered MCP `initialize` in 2.6 s.

**One rule for a sandbox's uv folders, its editor too** (w5745, from w5693's review w5709). `sandboxUvEnv` is the one place:
the Seatbelt `fenceEnv` no longer sets `UV_TOOL_DIR` of its own. The tool and tool bin folders stay only when they are inside
`<root>/cache`; uv's default in the person's home, the Medium folder and any other folder daemon.json names become the
workers' ones (workers write only inside the root). The cache keeps its w5565 rule. Sandbox editors get the same
(`machine/sandboxes.ts` `sandboxEditorEnv`), where they inherited the daemon's Medium cache and tool folder, which a Low or
fenced editor cannot write; an editor already runs its sandbox's code, which workers write, so this adds no reach.
`UV_TOOL_BIN_DIR`: `uvx` never writes it; a fenced `uv tool install` did, into `~/.local/bin`, and was refused ("failed to
symlink file from ~/.local/bin/mcp-for-unity ... Operation not permitted", measured on m5); with `<root>/cache/uv-bin` it
installs. The daemon and Medium agents keep `~/.local/bin`, which is on their PATH. uv's managed Pythons
(`UV_PYTHON_INSTALL_DIR`, `~/.local/share/uv/python`) are not moved, on a measurement (m5, a fenced worker, uv 0.11.27):
`uvx --from mcpforunityserver==10.3.0 mcp-for-unity` (Requires-Python >=3.10) installs no Python; it reads the person's
uv-managed 3.12 there, which the fence allows (only writes are refused: a fenced `touch` there is "Operation not
permitted"), and with an empty install folder it took Homebrew's 3.14 from PATH and answered `initialize` in 2.9 s. Moving
the folder would hide the Pythons a machine already has from workers and from an `--offline` server, and a Python the daemon
ran from a folder workers can write would run their code at its level (w5542). A worker's uvx needs a download only on a
machine with no Python 3.10+ at all, which the person's own first uvx fills.

**Checking the switch on a machine** (w5305's rollout). An agent that was already running when its daemon updated is
adopted with its old environment, so it still writes to and reads skills from `~/.claude`. That proves nothing either
way. Look at a session that resumed or started after the update instead: until w5559 a resume logged a copy line,
`"to resume there (w5305)"` (`carryTranscript`, removed in w8360: old lines may still turn up, new ones never); now look for a new session whose tool-result paths sit under `<root>/claude/projects`, and a
`Skill` call or `$FF_SKILLS` read in that session. On 2026-11-23 the evidence was: m5 for all three; on beast, the
resume of session 18a727ef and new session 3a461250's `ff-agents:ffu-build-test`; on lothdesktop, the resumes of
1f034014 and f4e700b8 and new session 175a86ee's `$FF_SKILLS` reads; on biscuit, the resume of 7b2e9b25.

## 3. Install, uninstall, upgrade

**One installer per OS** (w513): `install-worker.ps1` (Windows; the parts that need an administrator say so and run
once: the firewall rules, the helper tasks on BEAST, the authorized key) and `install-worker.sh` (macOS). In order,
each step idempotent:

1. Check: OS, node ≥ 22.6, git and git-lfs, Claude Code's native binary, free space on the root's volume (the clone
   about 10.3 GB, the seed about 65 GB, `disk_warn_gb` + 30 GB for the first sandbox, docs/machines.md), and that
   nobody else's install is there.
2. Create the root and `root.json` (`installId`, `layout: 1`, the machine id, `outside: []`); on BEAST, the anchor and
   its junctions. ACLs: `secrets/` owner-only (`icacls /inheritance:r /grant:r <user>:F`, or `chmod 700`).
3. Clone `repo/` (2.3), with `--reference-if-able` when a person's clone is given.
4. Seed: copy a Library read-only into `seed/Library` if one is given, else leave it for the first sandbox.
5. Players: create `players/slot0..7`, add the firewall rules for those paths and each installed Unity version, and
   record the rule group in `outside`.
6. Claude: with `CLAUDE_CONFIG_DIR=<root>/claude`, run `registerAgents.sh` (the plugins), and write `unityMcpServer`
   into `daemon.json`, so the daemon no longer reads a person's `~/.claude.json` (`machine/unityMcp.ts:32`). No login is
   needed: the machine's workers run on a vault token the portal sends in each launch spec (w1078; before, on the host token
   with `machines.useHostClaudeEnv`, or on the machine's own login, docs/machines.md "Claude account").
7. Secrets in (below). Then `daemon.json` without the token, the env block, and the service (the existing deploy code,
   pointed at the root). Record the task or plist in `outside`.

**How secrets get in.** The machine token comes from the portal (`add_machine` issues it today and writes it into
`daemon.json`). The installer takes it as a one-time argument, or the portal's deploy writes it, into
`secrets/machine-token`. The installer generates the ssh key (`secrets/ssh/`) and prints the public half for the peers'
`authorized_keys`. The gh token, the ffdiscord, ffbox and ffnightly configs and the ntfy topic are copied in from
the person's existing files, by path, once, never printed, and only where that machine needs them (LothDesktop: the
Max bot). The Claude OAuth token is never written on a machine: it arrives in each launch spec over the
authenticated link (docs/machines.md "Claude account"). The text guards (a seatbelt for mistakes: a script file gets past them, so they do not stop a determined or hijacked worker) refuse tools on `secrets/` and `claude/` as they do for
`~/.ssh` and `~/.claude` today (`server/secretGuard.ts:167-177`, `server/guard.ts`).

**Uninstall** leaves nothing outside `root.json.outside`, and removes that list:

1. Refuse if a sandbox has commits not on origin or uncommitted files, listing them (the person decides). `--dry-run`
   lists everything it would remove.
2. Stop the daemon and every editor and player started from the root (by command line under the root, through the
   daemon's own stop: never Unity Hub, never another project's editor).
3. Unregister the task or LaunchAgent, remove the firewall rule group and, on BEAST, the helper tasks only if this
   install created them.
4. Unlink the junctions, then delete the anchor and the root.
5. Check: no task, rule or plist names the root; no `.git` file anywhere points into it (it cannot: 2.3); write the
   result to a log beside the root (the root is gone).

It leaves Unity Hub and its editors, the licence, people's clones, their own `~/.claude`, `~/.ssh` and gh login, and
the OS user.

**Upgrade.** The portal's redeploy already swaps `app.new` → `app` → `app.old` (`server/machineDeployWin.ts`, step 3),
which now happens inside `daemon/`. A layout change bumps `root.json.layout`, and its upgrade step is idempotent (it
runs again harmlessly), like the game's save upgrade steps.

**Re-provisioning a machine.** Either uninstall and install (sandboxes are lost unless pushed: the uninstall's step 1
says which), or `install --repair`, which keeps `repo/`, `sandboxes/`, `seed/` and `players/` and rewrites the service,
the env block and the secrets.

## 4. Containment: what the daemon runs as

| | A. The person's account, everything in the root (recommended now) | B. A dedicated local user per machine | C. A VM or container |
|---|---|---|---|
| Files | agents can still read the person's home; the text guard refuses named paths to a careless worker and a script file gets past it (today's model; the write fences are the protection, docs/worker-fence.md) | real separation: the OS stops agents reading the person's files | strongest |
| Unity and GPU | works today: the daemon runs in the interactive session for the Claude login, the GPU and the desktop (`server/machineDeployWin.ts:389-441`, "What runs it" in docs/machines.md) | the worker user must be logged on in its own session. Windows 11 Pro keeps several sessions with fast user switching, but only one owns the console; whether Unity renders and play mode runs in a background session is untested *(guess: risky)*. After a reboot only one account can sign in automatically (BEAST signs Ben in, beast-machine.md) | no GPU on Windows client without passthrough; Metal does not reach a macOS VM's guests usefully *(guess)* |
| Licences and logins | the person's | its own Unity licence activation, Claude login or the portal's token, gh token, Steam if ever needed | the same as B |
| Install cost | the installer above | plus creating the user, its auto-logon or session, and ACLs | far more |

**Recommendation:** A now: the root gives "easily contained, installed and deleted" without an OS user. Then B as a
measured experiment on one machine (LothDesktop, or the M3, whose owner is Ben): a second user in a background session,
with an editor's play-mode screenshot and a built player's 60 fps clip, checked while another person uses the
console. Adopt B if both pass. The layout already allows it: the root sits outside any person's home on every
machine (the reason the Macs' root is `/Users/Shared/ffw`, not `~/ffw`), and switching is a change of the service's
principal and the root's ACLs.

**A write fence without a second user (macOS, w5333):** docs/worker-fence.md, off by default.


### 4.1 Windows trial: writes only to the root (w5333, LothDesktop, 2026-11-23)

lothsahn (w5333): "Regardless of user the workers should only write to the v: on windows. Ideally they'd only be allowed
to do that." The target: whatever account runs them, workers and the editors, players and tools they start can write
only under the root (`V:\ffw` on LothDesktop); every write elsewhere, C: included, is refused by the OS.

**B (a dedicated user) does not meet it, and cannot be made without C:.** Measured on LothDesktop: the daemon's shell is
not elevated (UAC on, Administrators deny-only), so creating a user needs an admin's elevation; and any local account
lives in the SAM hive and the ProfileList key on C:, and its first logon makes `C:\Users\<user>` and its `NTUSER.DAT`
there (a profile folder can be moved later, the registry entries cannot). A dedicated user also still writes its own
profile, `C:\ProgramData`, `C:\Users\Public` and every other folder Users or Everyone may write, unless each is denied
by hand.

**What meets it without a new user: Windows integrity levels.** A process at Low integrity cannot write to an object
labelled Medium, and every unlabelled file, folder and registry key counts as Medium (no-write-up). Label the root Low
(`icacls V:\ffw /setintegritylevel (OI)(CI)low`, which its owner may do with no admin and nothing on C:) and start
workers at Low: they write inside the root and nowhere else. Measured at Low integrity in a Low-labelled folder under
`V:\ffw\tmp` (the trial's zone), same account, no admin:

| Check | Result (measured) |
|---|---|
| Writes: root zone / an unlabelled `V:\ffw` folder / `D:\` / `E:\` / `C:\` / the C: profile / `HKCU\Software` | allowed / refused / refused / refused / refused / refused / refused (a Medium control wrote the unlabelled folder) |
| The daemon's folder (`D:\work\ffw\daemon`) | unlabelled on D:, so Medium: refused by the same rule as `D:\` (not written to by name) |
| How a worker starts at Low | a Low-labelled copy of an exe starts at Low from a Medium parent and its children inherit it: a copy of `node.exe` and of `cmd.exe` in the zone both ran at Low. No native helper and no `CreateProcessAsUser` needed |
| git (init, commit, https clone), git-lfs, gh by token, node, PowerShell, Claude Code (`claude --version`) | all work |
| git push/fetch auth | the current `GIT_CONFIG_*` helper (`!gh auth git-credential`) fails, since it runs msys `sh`; a config-only `http.https://github.com/.extraheader` with the token works |
| Git Bash (msys) | crashes (0xC0000022) on the `msys-2.0` shared memory that the person's Medium Git Bash processes hold; a copy of `usr\bin` at another path gets its own section and works (`/cygdrive/<drive>` paths without an fstab) |
| Unity 6000.3.19f1 licence | works (the licensing client starts and serves the editor) |
| GUI editor (DX12) | works once `APPDATA`, `LOCALAPPDATA` and `USERPROFILE` point into the root; without that it stops on a modal "Moving file failed" (its Roaming preferences are refused) |
| Batch player build | works: `Build Finished, Result: Success`, 89 MB player |
| A built player, windowed | works: 800x600, 601 frames in 10 s, quits by itself |
| The game (slot3-0 build b8b30f4a08), windowed, `-ffSoloQuitAfterSeconds 60` | runs and quits by itself; Steam login works ("Connected to Steam"); Steam Input's controller shared memory fails (`Failed creating file mapping SteamController_Master_mem`), so Steam controller input is likely lost at Low (a guess, no controller tried) |
| `ff-leftovers end` | missed a Low-integrity editor (it was then closed by hand through its window); the sweep must see Low processes |

**The holes.** Windows labels a few places Low for its own sandboxed apps, so a Low worker can still write there:
`%USERPROFILE%\AppData\LocalLow` and `HKCU\Software\AppDataLow` (and any other object something already labelled Low). Measured: Unity's
`persistentDataPath` and GI cache go to LocalLow whatever `USERPROFILE` says, and the game build above (older than
`FF_GAME_DATA_DIR`) wrote its Workshop blueprint copy into the person's `LocalLow\Never Games`. Closing them: the game's
`FF_GAME_DATA_DIR` (in the game since d28c91db85) and Unity's GI cache folder preference move our own writes; a one-time
`icacls %USERPROFILE%\AppData\LocalLow /setintegritylevel (OI)(CI)medium` by the person closes the folder for every Low
process (it touches C:, and breaks any other app that sandboxes itself at Low there; none was found on LothDesktop, a
guess).

**The shared compiler server (w5347): a Low Unity broke every editor's compile, and the fix that held.** Unity's Bee
compiles with `<Editor>\Data\NetCoreRuntime\dotnet.exe exec <Editor>/Data/DotNetSdkRoslyn/csc.dll /shared`, and the
first compile starts a Roslyn server (`VBCSCompiler.dll`) that every later compile reaches by a named pipe. Roslyn names
the pipe from the user, elevation and the compiler's folder only, not the integrity level, and `csc.dll` has no
environment switch to turn the server off or rename the pipe (its strings name only `DOTNET_HOST_PATH` and
`RoslynCommandLineLogFile`; Bee passes `/shared` itself, so `UseSharedCompilation=false`, an MSBuild property, does not
reach it). So the trial's Low batch build started a Low server on the default pipe of `C:\Program Files\Unity\Editor\
6000.3.19f1`, and every Medium editor and batch build on the machine then handed it their compiles, which it wrote with
its Low token: `error CS2012: Cannot open 'V:\ffw\sandboxes\slot1\Library\Bee\artifacts\...dll' for writing -- 'Access to
the path ... is denied.'` (w5342: slot1's player builds and slot6's editor, until the server, dotnet pid 46552, ended).

- *Reproduced (measured, LothDesktop, 2026-11-23):* two junctions on V: to the install's `Data` folder give two pipes. A
  Low client through junction A started server pid 10324 at **Low (RID 0x1000)**; a Medium client through A then failed
  with the same CS2012 on its Medium output folder; a Medium client through junction B compiled and started its own
  Medium server. The default-path server of the real install (Medium, another worker's) was untouched throughout.
- *Fix (measured):* launch a Low Unity through a junction in the root to its `Editor` folder (`mklink /J
  <root>\...\unity-low\6000.3.19f1 "C:\Program Files\Unity\Editor\6000.3.19f1\Editor"`, made by the Medium launcher;
  the junction lives on V:, nothing is written on C:). The compiler's path string then differs, so the Low run gets its
  own pipe and server. A Low batch Unity started this way compiled a new project (Tundra build success) with a Low server
  (pid 42996, `...\w5347\ueE\Data\DotNetSdkRoslyn\VBCSCompiler.dll`, pipe `mg88s83E...`, not the default `SmFTvM7t...`),
  and no Medium compile could reach it.
- *Also:* the run's own server must end with the run (Roslyn keeps an idle server for its keep-alive, 10 minutes by
  default per Roslyn's source; a guess, not measured here), so the launcher ends the Low servers whose `VBCSCompiler.dll`
  lies under its junction once Unity exits, and the leftovers sweep sees them (item 4 below).
- *Tooling:* a failed `unity-slot run` on Windows now reads its log and the running servers' integrity levels
  (`machine/compilerServer.ts`), and on CS2012 under `Library/Bee` or a Low server running says that a Low-integrity
  compiler server is the likely cause, which pid it is, and that only its own session may end it.

**Options against the target**

| Option | Meets "only the root"? | Admin / C: | Cost and what breaks |
|---|---|---|---|
| B. Dedicated local user (the w5297 design) | no: its profile, ProgramData, Public stay writable | admin; SAM, ProfileList and profile on C: | its own Unity licence, Claude and gh logins, a desktop session for the GPU; blocked by "nothing on C:" |
| **D. Low integrity (trialled)** | yes, except LocalLow and AppDataLow until closed | none for the root; the LocalLow close is one person's icacls on C: | a worker-owned Git copy for msys (`CLAUDE_CODE_GIT_BASH_PATH`), token auth by `extraheader`, profile env vars into the root, leftovers that see Low processes, Steam Input; reading the person's files is still allowed (no-write-up only) |
| E. Write-restricted token from the broker (`CreateRestrictedToken` with `WRITE_RESTRICTED` and a restricting SID granted write on the root) | yes, and no holes: only objects that grant the SID can be written | none (a restricted copy of the caller's own token needs no privilege) | not trialled; needs a small native launcher; named pipes, shared memory and HKCU writes are refused too, so the Unity licence pipe, msys and Unity's EditorPrefs may fail (a guess) |
| F. AppContainer | yes | needs admin `CheckNetIsolation` for loopback; its profile goes under `AppData\Local\Packages` on C: | loopback (the MCP bridge, the portal), the licence pipe and every read path need grants; most work, not trialled |

**Recommendation:** D, behind a setting that is off by default (`worker_integrity: "low"` in `daemon.json`):

1. The install labels the root Low, except `secrets/` and the daemon's own app folder where it sits inside the root, which stay Medium (a worker cannot
   rewrite the daemon's code or its tokens).
2. `launchHost` (`machine/agentHost.ts`) spawns the agent host through a Low-labelled copy of `node.exe` in the root;
   everything the agent starts inherits Low. Editors from `machine/unity.ts` go through the same launcher, and every Low
   Unity (editor or `unity-slot run` batch) starts from a junction in the root to its install's `Editor` folder, never
   the install path itself, so its Roslyn compiler server has its own pipe (w5347, above). Without the junction, one
   Low compile breaks every Medium editor's compiles on the machine.
3. `rootEnv` adds `APPDATA`, `LOCALAPPDATA`, `USERPROFILE` and `TEMP` under the root, `CLAUDE_CODE_GIT_BASH_PATH` to the
   root's own Git copy, and git auth by `extraheader` instead of the shell helper.
4. `machine/leftovers.ts` and the process sweeps learn to see and end Low processes, the Low compiler servers under a
   worker's junction included.
5. Ask each machine's person once to close LocalLow.

Then trial E on one machine as the stricter variant, if the holes or Low's quirks are not acceptable.

**As built (w5377, 2026-11-24).** `daemon.json` `"workerIntegrity": "low"` (set remotely by `machine_update worker_fence`,
4.3), Windows only, off when absent. Where it differs from the plan above:

- `Daemon.lowSetup` (`machine/daemon.ts`) runs once at the daemon's start, in the background; sandbox agents wait until
  it finishes, and are held, with the reason in `logs/daemon.log` (`worker integrity: ...`) and a portal alert, if any
  step fails (w5555, 4.3 "When the fence fails").
  - It labels Low only the root's folders workers write (`machine/lowIntegrity.ts` `WORKER_CHILDREN`, `lowTargets`,
    `labelLow`; w5539), plus the root child that holds a configured temp or sandboxes folder. Every other child stays
    Medium, labelled `(OI)(CI)medium` where an earlier rollout made it Low: `daemon`, `secrets`, the daemon's own
    folder and the Medium-only `claude-medium` (w5543), `cache-medium` (w5565), `tools-medium` (w5597) and `tmp-medium` (w5862) are never labelled, and the CI runners' `ffu-runners` (w5440), BEAST's `instances`, `demos` and instance
    portals, and any folder added later are kept Medium. `repo`, the bare store every sandbox is a worktree of (worker.ts cloneRepo),
    is labelled whole; a `repo` with a working tree gets only its `.git` (lothsahn's "option 1", w5377: the existing
    shared store, labelled and otherwise unchanged). The root itself stays Medium. Outside the root it labels the extra
    roots, the temp and sandbox folders where they are elsewhere, and only what `daemon.json` `workerIntegrityAllow`
    lists, which is the person's decision.
  - The owner's own game folder (w5557, lothsahn: workers must not touch the owner's saves or Steam Cloud). Windows
    labels `AppData\LocalLow` Low, so `LocalLow\Never Games\finalfactory`, the owner's saves and settings, inherits Low
    and a Low worker could write it although every other folder of the profile refuses it. With `daemon.json`
    `workerIntegrityLockGameData: true` the daemon gives that folder an explicit `(OI)(CI)medium` label when it is still
    Low (labelLow's `medium` list) and reads it back (`ownerGameDataLock`, logged as "the owner's game folder ... is
    Medium; a Low worker's write there is refused"). The owner's game runs at Medium and is unaffected. Opt-in per
    machine because it changes a label on C:: set on BEAST; on LothDesktop the C: rule (lothsahn, w1755) keeps the
    daemon and workers off C:, and the per-sandbox redirect below is the protection there.
  - Other conversations' transcripts (w5703): with `daemon.json` `workerTranscriptLabels: true` the daemon labels
    `<root>\claude\projects` Medium, and each agent's own conversation is labelled Low only while its claude runs. With the
    switch off again, the next daemon start labels everything there Low. How it works, the self-test and the limits:
    docs/transcript-seal.md, "Windows: transcript labels".
  - Setting a label needs WRITE_OWNER, which an owner lacks by right (it has READ_CONTROL and WRITE_DAC). Where the
    account writes the root only through a group ACE, `icacls /setintegritylevel` answers "Access is denied" (BEAST,
    w5402: `F:\ffw` inherits `Authenticated Users:(M)` from the drive, and the daemon's token is not elevated, so
    `Administrators:(F)` does not count); every folder failed and the agents ran unfenced (Medium). `labelLow` then grants
    the account `(OI)(CI)F` on that folder and labels it again (measured on BEAST: denied, grant, label, files inside
    inherit Low).
  - What workers write for the daemon is inside the root, so it needs no exception (w5377, lothsahn's rule from w5297:
    "under no circumstances should workers write outside of ffw"): a worker root's Unity slots mailbox is
    `<root>\unity-slots` (`withRootDefaults`; `daemon.json`'s own path still wins). The daemon makes it before it
    labels the root's children; an agent started before the move finds no arbiter in the old mailbox and its
    `unity-slot run` runs ungated (`machine/unitySlots.ts` `acquire`). The Max events file is no longer a worker's to
    write (w5552): it is `<daemon>\max\max-events.jsonl`, Medium like the daemon's folder, and sandbox agents get no
    `FF_MAX_EVENTS` (docs/max.md, "How activity gets here").
    `slotsDir()` finds `$FF_WORKER_ROOT/unity-slots` before the pointer, and the daemon sets `FF_UNITY_SLOTS` for all it
    starts. A mailbox still outside the root and not allowed is logged at start.
  - It makes a Low-labelled copy of the SDK's `claude.exe` in `<root>\tools\low` (named by size and mtime) and runs it
    once with `--version` (`probeFence`, 60 s). That copy, not a Low node, is what a sandbox agent runs: the SDK takes
    it as `pathToClaudeCodeExecutable`, and the agent host stays Medium.
  - It junctions each installed Unity's `Editor` folder into `<root>\tools\unity-low\<version>`.
  - **The programs the daemon runs from the root stay out of workers' reach** (w5838). Before, `tools\low` and
    `tools\unity-low` were labelled Low, so a Low worker could replace a copy or turn a junction, and the next sandbox agent
    ran its program with that agent's vault tokens, a probe with the daemon's whole environment, an editor through it.
    - `tools\low` and `tools\unity-low` are Medium (`MEDIUM_TOOLS` in `machine/lowIntegrity.ts`), and so are `tools-medium\shims` and, while it is there, the old `tools\shims` (w6101, `OLD_TOOLS_SHIMS`): a worker
      cannot add, rename or delete a file in them, so neither a copy nor a DLL beside it can be planted.
    - Each copy is locked in one call before it takes its name (w5904, `lockCopyScript`): SetNamedSecurityInfoW sets its
      read-only access list (read and run for the account and OWNER RIGHTS, Full for SYSTEM and Administrators, nothing
      inherited) and its Low label together on the `.part`, which is still Medium, so no Low worker ever sees it labelled
      Low and writable (icacls sets them in two calls, and a write handle or an `Everyone` entry a worker added between
      them survived the second, measured by w5904). Measured on BEAST: the locked copy runs; a write, an append and a new
      grant are refused; the daemon still removes it; the first lock of a daemon run takes about 7 s (PowerShell compiles
      its helper). Where the lock fails, icacls sets them in two calls (`readOnlyGrants`) with a `WARNING`; where that
      fails too, the log says so and the copy is hashed in full before every run instead. `isReadOnlyCopy` reads rights
      in any case (`Rc`) and takes a line it cannot read as not read-only.
    - `LowCopies.check` runs before every sandbox agent (`runSpec`) and every fenced editor start (`editorFence`): the copy
      still has its source's bytes (a full SHA-256 every time, about 250 ms for claude.exe; its stat is no proof, since
      whoever can write a file can put its times back, w5877), else it is made again from the source and the
      log says `WARNING`. A copy that cannot be checked or made again holds the agent (as the fence does) or that
      editor (w11732; it started Medium before), and the error and the log say why.
    - The probes of a copy (`claude --version`, the editor launcher, the transcript lock, `gh auth status`) run with
      `bareEnv` (`machine/maxEventsFence.ts`), none of the daemon's tokens; gh gets only its login folder. A probe that
      fails bare is tried once with Windows' own variables (`PROBE_ENV_KEYS`: `PATH`, the profile and temp folders, never a
      token or daemon.json `env`) and logged as a `WARNING`, so no machine loses its fence to this change.
    - A copy is never taken over from an earlier daemon run (w5877): each run makes and locks its own, since a copy left
      while the folder was Low may carry a worker's access list (one that passed as read-only beside an `Everyone:(F)`
      entry, measured by w5877) or an open write handle. One that still runs, and so cannot be removed, leaves the new
      copy the next name (`<base>-<size>-<mtime>-<n>`). `isReadOnlyCopy` wants every entry but SYSTEM's and
      Administrators' to be read and run only.
    - If labelLow cannot keep `tools\low`, `tools\unity-low` or a shims folder Medium, the log says `WARNING` and the fence
      stays on; `tools\low` is then swept before every run of a copy (`LowCopies.folderCheck`).
    - Whatever was planted while the folders were still Low goes at the daemon's start, each with a `WARNING`: in
      `tools\low` everything not named as a copy (`LOW_COPY_NAME`, `claude|node|gh|uv|uvx-<size>-<mtime>[-<n>].exe`, and never a copy the same daemon run made, w8447), so no DLL beside a copy
      is loaded by it; a copy's name that cannot be read (a folder, a locked file) is removed and the copy made; in
      `tools\unity-low` everything but the junctions just checked, since the daemon starts `<that folder>\<version>\Unity.exe`
      (`fencedEditorBin`). A junction is removed itself, never what it leads to (`removeEntry`). A `tools\unity-low` the
      sweep cannot read (anything but "not there") says `WARNING ... could not read ... to sweep it` instead of passing
      in silence (w6085).
    - A copy has 20 names (`COPY_SLOTS`). When all 20 are held by copies still running from earlier daemon runs, `make`
      says `WARNING: no free name for the Low copy ... all 20 names are taken` with the names, and nothing of it runs: at
      the daemon's start the fence fails (`lowFail`, sandbox workers held until a later start finds a free name); in
      `check` only that run is held. A name frees as its program exits; the copy is not renamed aside, since a running
      claude, node or gh may start its own `process.execPath` again (w6085).
    - A copy that could not be made read-only is still run, with its `WARNING`, and hashed before every run like every
      copy (w6085, item 7 of w5838's reviews, dropped): refusing it would hold every sandbox worker on that machine
      (`lowFail`) until the lock worked, which only a person at the machine could mend, against a window of milliseconds
      between the hash and the spawn in a folder no Low worker can add to. No daemon log on LothDesktop showed that
      `WARNING` (measured 2026-11-26).
    - A junction is made again unless it leads to its Unity (`junctionLeadsTo`) and carries no Low label of its own (w5877:
      a worker could have labelled it while the folder was Low, and turn it later).
    - On Windows the `unity-slot`, `ff-leftovers`, `ff-pr` and `ffu-slot` commands are written to
      `<root>\tools-medium\shims` (w6101; `<root>\tools\shims` from w5838), not the mailbox's `bin` (Low), because every
      agent's `PATH` starts there, Medium agents included; the old `bin` is removed.
    - **The one name for the shims folder is `<root>/tools-medium/shims`** on every OS (w6101; `enforcedShimDir` in
      `machine/pathFence.ts`, `windowsShimsDir` and `windowsShims` in `machine/lowIntegrity.ts`). `tools-medium` is never
      labelled Low, but a rollout before w5539 labelled it Low and nothing undid that, so `lowTargets` keeps it and its
      `shims` Medium (labelLow relabels one that reads Low): a Low worker can neither rename the folder away nor plant a
      command in it. At each start, and again once the fence has labelled, every file there the daemon does not write
      (`strayShimFiles`, `WINDOWS_SHIM_FILES`) is moved to `<root>\tools-medium\quarantine\shims-<time>-<pid>` with a
      `WARNING` (`quarantineStrayShims`; nothing is deleted, so a person can look at it). A failed write there falls back
      to `tools\shims`, which is Medium too, with a `WARNING`, so recovery needs nobody at the machine. Warn first came in
      ff-factory #1391, enforce in its own change (lothsahn's lockout rule).
    - `<root>\tools\shims` is written only while an agent host started before the move keeps it first on its `PATH`
      (`hostsWithPathDir`; the start line names them), and kept Medium while it is there (`OLD_TOOLS_SHIMS`, no longer in
      `MEDIUM_TOOLS`). Once none has it, `dropOldToolsShims` removes it, looked at each minute; `tools` is Medium, so no Low
      worker makes it again.
- A sandbox agent's environment (`runSpec`) gets `APPDATA` and `LOCALAPPDATA` under `<root>\home`, the root's Git first on
  `PATH` with `CLAUDE_CODE_GIT_BASH_PATH`, and `FF_UNITY_EDITOR_ROOT` set to the junction folder. The game repo's batch
  scripts start Windows Unity from `$FF_UNITY_EDITOR_ROOT/<version>/Unity.exe` when it is set (FinalFactory #4285).
  `TEMP` and `TMP` were already the session's folder in the root. `USERPROFILE` is left alone.
- **gh at Low** (w5430). gh keeps its login in `%APPDATA%\GitHub CLI` unless `GH_CONFIG_DIR` names a folder. Moving
  `APPDATA` hid that login from every Low worker: "You are not logged into any GitHub hosts", and `ff-pr push` and
  `gh pr create` failed on LothDesktop and BEAST.
  - The daemon sets `GH_CONFIG_DIR` to its own user's gh login (`ghConfigDirFor`, `lowEnv`).
  - For https://github.com, git's helpers become `gh auth git-credential` (`ghLoginCredentialEnv` in `server/launch.ts`).
    Git Credential Manager's `helper-selector` cannot answer at Low: "could not read Username" (measured, w5427).
  - gh reads that folder and the Windows keyring at Low (measured: "Logged in to github.com account Lothsahn (keyring)").
    No token is copied into the environment.
  - At start, once the portal has sent its vault token (w11633), the daemon runs a Low copy of gh with `auth status` on that
    token, never on the computer's own login. It logs `worker integrity: gh authenticates for Low
    workers`, or a loud `WARNING gh cannot authenticate`.
  - `ff-pr` checks `gh auth status` before it pushes or merges, and refuses with where gh looked.
- **A Low batch Unity's licence** (w5427). The machine's licensing client, started by a Medium editor, owns
  `\\.\pipe\Unity-LicenseClient-<user>` and the mutex of the same name. No-write-up refuses a Low Unity both:
  "Connection to channel ... refused", "Failed to acquire global mutex", "Licensing initialization failed after 74.82s".
  The game repo's `scripts/unity_licensing.sh` (FinalFactory #4310) adds `-licensingIpc LicenseClient-<user>-low` for a
  Unity under `FF_UNITY_EDITOR_ROOT`, so Unity starts its own Low licensing client. Measured: "Licensing is initialized
  (took 0.13s)".
- The root's Git is PortableGit 2.56.1 at `<root>\tools\git`, pinned by SHA-256 (`server/agentGit.ts`). `worker.ts tools`
  installs it on every Windows rollout and runs its first bash login at Medium: run first at Low, it could not make its
  links (measured).
  Since w5717 nothing at Medium or elevated runs the installed Git: whether it is current comes from its stamp,
  `<root>\tools\git.json` (the version and the SHA-256 of `cmd\git.exe` and `bin\bash.exe` when `tools` put it
  there). A stamp that does not match is a Git put there again, from the pinned download unpacked into the run's own
  folder and labelled Low before the swap. The daemon's Low fence probe runs the agent bash with only `SystemRoot`,
  `windir` and `SystemDrive` (`bareEnv`, `machine/maxEventsFence.ts`), so a planted bash sees no token; its version check
  runs the agents' git and bash the same way (w11612).
  Windows starts a program at the lower of the caller's level and the file's own label, so the installed Git runs at Low
  even from the daemon. A worker can change which file that is (w11612, measured on a Windows CI runner by
  `machine/agentGitProbeWin.test.ts`): a junction in place of `cmd` or `bin` to a Low folder that holds a Medium-labelled
  program made a Medium caller start that program at Medium, and a Low worker could rename such a program into `cmd`. Windows
  refused it a junction to a Medium folder, and to that runner's FAT volume. So the daemon runs neither unless
  both are at their own path with no link on the way and match the stamp (`agentGitProblem`); its log and the machine's tool
  list say when it refused. A worker could still swap one between
  that look and the start, so the daemon starts them through its Low node (`<root>\tools\low`, `server/lowStart.ts`,
  w11616): the same swapped-in Medium program then starts at Low (the same test). Without a Low node it runs neither and says
  so. The check of a session's own Git (`sessionGitBash: "warn"`) starts that Git's `cygpath` the same way, with a bare environment.
- **`<root>\tools` is Medium; each folder in it but `node` is Low on its own** (w5717). Before, `tools` was Low, and a
  Low folder's FILE_DELETE_CHILD let a Low worker rename the Medium `tools\node` aside and put its own `node.exe` there,
  which Medium agents (their PATH), BEAST's instance portals, the updater task and the elevated `worker.ts tools` run.
  The daemon lists `tools` at start (`toolsChildren` in `lowTargets`), labels each child `(OI)(CI)low` first, then
  raises `tools` to Medium and reads the children again; a child it could not label keeps `tools` Low and says so.
  `tools\node` keeps its path, so the firewall rule "Final Factory agent node" still names it. A Low worker can no
  longer make a new folder in `tools`; a tool that needs one makes it from the daemon or `worker.ts tools`. A daemon
  from before w5717 passes no children and labels `tools` Low again (the rollback). Proof:
  `server/toolsLabelsWin.test.ts` on the Windows runner.
  - **A node.exe planted before w5717 deployed is found and replaced** (w5839). `worker.ts tools` keeps a record of
    the agents' node in `<root>\daemon\agent-node\record.json`: the version, the SHA-256 of every file in `tools\node`
    and that folder's identity (`folderId`: its volume and NTFS file id, which a rename keeps and a new folder never has,
    measured on BEAST's F:), written from the pinned download it unpacked. The record and the unpacking stage both live
    in `daemon\agent-node`: `daemon` and `secrets` are the only root children every daemon version keeps Medium, from
    the first Windows fence on (w5377, 02cd43ca); before w5539 every other root child, `tools-medium` too, was labelled
    Low, and nothing labels it Medium again (w5876's review). A Low worker can make a folder of the pinned bytes while a
    rolled-back daemon has `tools` Low, keep write handles open on its files, and those handles outlive the Medium relabel
    (w5868's review), so only a folder this run made is trusted, and its files are Medium from birth. The record's folder
    is read with icacls too before the record is: one with a Low label or an access entry of its own is put aside
    (`daemon\agent-node.old-<ms>`, deleted) for a new one and nothing in it is trusted; one that cannot be put aside
    leaves the node there with a WARNING. The records of before, `tools\node.json` and `tools-medium\agent-node.json`,
    are never read and are deleted. Every tools run hashes the folder again (1994 files in about 360 ms on BEAST,
    measured) and never runs the installed node.exe. The record itself must be the pinned one: its node.exe hash is
    `AGENT_NODE.exeSha256` and the digest of its whole file list is `AGENT_NODE.treeSha256` (`treeDigest`), so a record a
    Low worker left in the old Low `tools` cannot vouch for another node or for a DLL it added (w5854's review). A
    junction or link at `tools\node` is refused (Node's `lstat` calls a junction a folder on Windows, measured on
    v24.22.1, so `notAFolder` compares its real path). Matching bytes are not enough either (w5866's review): a Low
    process can give a file it wrote a Low label of its own (`Mandatory Label\Low Mandatory Level:(NW)`, no `(I)`;
    measured from a Low sandbox on BEAST, 2026-11-25), and a file's own label beats the Medium one it would inherit, so a
    pinned copy a Low worker put there while `tools` was Low stays writable from Low, npm's scripts included. So each
    run first reads `icacls tools\node /T /C` (`labelProblem`): any label below Medium, any access entry a file or
    folder holds of its own (all but the folder's own Medium label are inherited on BEAST's live copy, 2459 entries),
    a failure or output it cannot read, all mean a fresh copy. The read takes about 5 s on BEAST (measured; the
    parse 12 ms). Labels are read in English, as in `machine/lowIntegrity.ts`. A file that differs, is missing or was added, or no record at
    all, means a fresh pinned download swapped in at the same path, even when the files there match: a folder this run
    unpacked is labelled Medium on its own (before it is hashed) and is nobody else's. A handle outlives a relabel, so
    labels, hashes and identity can all be right while a Low process that survived two rollbacks still holds a write
    handle on the real folder (w5882's review). So after the labels (once they refuse Low a new write open, w5951's
    review), each run reads which processes below Medium hold
    anything under `tools\node` or `daemon\agent-node` (`server/agentNodeHolders.ts`: each Low process's own handle
    list, `NtQueryInformationProcess` class 51, its file and section handles and its mapped views; the system-wide handle
    table is refused to a Low session, 0xC0000022, measured), each folder resolved first to the final form Windows names an
    open file by, so a short 8.3 name, a junction or a subst drive in the root still matches (w5926's review). A File
    handle is matched by its file's identity, not its path (w5951's review): the volume serial and 128-bit file id
    (`FILE_ID_INFO`) of every file and folder under the two folders are read first, and each handle's are compared, so a
    handle opened through a second hard link deleted since (Windows then gives it no path) is still found. A write handle
    the read cannot copy, or one on the node's volume whose file id cannot be read, is a holder, never skipped; so is a
    writable file view whose name on that volume no longer opens. The C# goes gzipped into `-EncodedCommand`, which
    passed Windows' 32,767-character command line as plain text. Only access that can change the files counts there: a
    File handle with write, append, attribute, EA, delete, DACL or owner rights, a Section with map-write, a view mapped
    writable (w5886's review). A Low worker that runs this node or works in its folder holds read handles only, since the
    Medium label refuses it any other open, and is left alone (measured: a Low node with its working folder in
    `tools\node` and npm's `index.js` open, and the node verified). It says a WARNING naming the writers and does not
    trust the node, so it is swapped; nothing is ended in this stage (lothsahn's lockout rule: warn first, w5926's review).
    A process whose handles it cannot read (Windows' own sandboxed services, as DefenderAiPlatformHost on the CI runner)
    is not named, and a failed read means a fresh copy. A file with a second hard link is
    never trusted either: a handle opened through that name has a path outside the folder (w5886's review; the pinned
    download has one name per file, and BEAST's live copy has none with two, measured). The read covers 110 to 122 Low
    processes and about 30k handles in 3 to 6 s on BEAST (measured). A rename refused because a file in the folder is
    held open is tried three times, the Low processes holding anything in it (reads too) named once in a WARNING and not
    ended; a folder still held keeps its node, with a WARNING, until a later rollout finds it free, and until then
    agents keep running that untrusted node, since `agentNodePathDir` puts `tools\node` on their PATH once node.exe is
    there (w5951's review, N2: the warn-only stage never leaves a machine without node) (measured on BEAST: a Low
    writer on npm's `index.js` gave `busy` and kept running, and the run after it exited swapped the node). A node.exe that runs does not block the rename (measured). Each run stages in
    `daemon\agent-node\node-<version>-<ms>.part` and sweeps the ones an earlier run left once they are an hour old (a younger one
    may be another rollout's, still unpacking). **A node that passes every check is kept, not swapped** (w7898,
    lothsahn: "Skip the node swap when the installed node already verifies"): the swap on every rollout that w5964's
    review (B1) asked for met npm and npx bash processes of the agents (Low) holding the folder on nearly every
    rollout (w5952: 15 on LothDesktop and 8 on BEAST, none a writer), so a node is swapped only when a check below
    fails or the pin changed (its record no longer names the pinned version and hashes). The cost lothsahn accepted:
    a Low process can hide a write handle from the holder read by moving it to a new handle value
    in a loop while the read copies them one at a time (measured from a Low sandbox: about 10 million moves in 150 s, the
    writer named in 0 of 12 reads, then `PLANTED` written into the file), and can pass it between two Low processes. Such a
    hidden write handle stays on a node that verifies until a check fails or the pin changes; when a swap does run, the
    fresh copy is Medium from birth and a handle to the old one stays on the old files (`tools\node.old-<ms>`). The swap unpacks the zip
    kept in `daemon\agent-node\<zip>` when its SHA-256 is the pinned one (hashed in memory and those same bytes unpacked),
    else downloads it and keeps it (`pinnedZip`), so a rollout needs no network once a machine has it. A Low process that
    puts an empty access list on itself is never listed as Low by the read (w5964's review, N1), so with the skip the
    read before trust is a best effort, not a guarantee. What the swap costs (w5986, measured on LothDesktop in test folders): `tools\node` is missing between its
    two renames for 151 µs at the median and 607 µs at most (127 swaps), and 249 node starts while 4 processes started
    node in a loop all ran; a start that lands in that gap gets ENOENT by full path, or by `PATH` the next node on it (here
    `C:\Program Files\nodejs`, which Low cannot write). A node still starting holds node.exe open and refuses the
    first rename (EPERM, 23 of 150 swaps), which is the retry and the busy line below, never a missing node. A Low
    process holding a write handle to `tools` from before its label was raised cannot create `node` through it in the
    gap: Windows checks the folder's label as it is now (measured one level down: a thread impersonating Untrusted
    opened `tools` while it was labelled Untrusted; after the label was raised to Low, creating `node` relative to that
    handle was refused with 0xC0000022). The label read (`icacls /T`, 5.6 s on LothDesktop's 2459 entries) stays: it
    is the only check that sees a label any Low process could use, and the holder read now runs after it even when it
    fails, so the writers of such a node are named for w5952's stage. The rollout log says
    `Agent node: node verified, not swapped: <version> at ...; Low agents run it.` for a node that passed every check
    (nothing renamed, unpacked or read for holders after the check, so no holder WARNING),
    `Agent node: node reinstalled (<why>): ...` for one that did not, or
    `WARNING: Agent node: node not reinstalled (<why>): ...; the node there stays` when the download, unpack, label or
    swap failed: the machine is never left without node (if even moving the old folder back fails, the line says
    `tools\node is MISSING` and where it is, and the next rollout puts one there). Windows lets `tools\node` be renamed
    aside while a node.exe in it runs but not deleted (EPERM, measured on BEAST), so the old folder stays as
    `tools\node.old-<ms>` until a later run deletes it. A Low session cannot label a folder Medium ("may not be
    assigned as the label", measured), so the end-to-end run from a sandbox fakes only `icacls`.
  - **A test of what a Low worker can do on Windows must drop privileges, not only lower the label.** A GitHub runner's
    token is elevated, and a Low copy of it keeps SeBackupPrivilege and SeRestorePrivilege, which pass any integrity
    label and access list. In run 45641049172 the runner's Low node renamed `tools\node` under a Medium `tools`, and the
    fix looked broken when it was not. No worker holds those privileges (LothDesktop, measured: Administrators
    deny-only, SeChangeNotify the only privilege). Start the probe with the worker's token: `LOWRUN` in
    `server/toolsLabelsWin.test.ts` removes every privilege but SeChangeNotify, makes Administrators deny-only and sets
    the Low label. Reuse it (w5717).
  - **A virtual disk in a Low tools child is said, or with `toolsDiskLock` on kept Medium** (w5948 warn, w5959 enforce). BEAST's `tools\wsl-ffu-sniper\ext4.vhdx` is the
    disk of the `ffu-sniper` WSL distro, imported 2026-11-06 for FFU's SteamOS build (ffu `docs/steamos.md`, "Setting up a
    container host on Windows"). A Low worker cannot start WSL (Wsl/E_ACCESSDENIED, measured, w5870) but can rewrite the
    disk while the distro is stopped, and a Medium `wsl -d` then runs it with the user's drives and WSL interop at Medium.
    At start the daemon logs `WARNING worker integrity: the virtual disk ...` for each `*.vhdx`/`*.vhd` in a tools child
    but `node` (`lowDiskImages`, `machine/lowIntegrity.ts`). The fix is a move into a root child no fence opens, e.g.
    `wsl --manage ffu-sniper --move <root>\wsl\ffu-sniper` with the distro stopped, then a relabel: a move within one volume
    is a rename, so `ext4.vhdx` keeps the Low label it inherited, and `<root>\wsl` is not in WORKER_CHILDREN, so nothing
    relabels it later. Run `icacls <root>\wsl\ffu-sniper\ext4.vhdx /setintegritylevel M` (or `/reset`) and check that
    `icacls` no longer shows `Mandatory Label\Low` (w5958's review). BEAST's disk was moved so on 2026-11-26 (w6010): it is
    now `F:\ffw\wsl\ffu-sniper\ext4.vhdx`, labelled Medium.
  - **The enforce switch, daemon.json `toolsDiskLock`** (w5959, Windows only; `toolsDiskPlan` in `machine/lowIntegrity.ts`):
    - Absent or `"warn"` (the default): the WARNING above, nothing else. It now also names the switch.
    - `"on"`: at start, each tools child that holds a `.vhd` or `.vhdx` leaves the Low list and is kept Medium like
      `MEDIUM_TOOLS` (lowTargets `toolsKeepMedium`). labelLow raises the child with `(OI)(CI)medium` after `tools`, then each
      disk in it that still reads Low (one Low on its own) with a file label. The daemon logs `WARNING worker integrity: kept
      <child> Medium (daemon.json "toolsDiskLock": "on", w5959)`. **Workers can then write nothing in that child**, not just
      the disk: move the disk out to give the child back.
    - Why this and not refusing to start the distro: the daemon starts no WSL distro or VM (a person or a Medium agent runs
      `wsl -d`), so it has no start to refuse; the label it already sets at every start is what keeps a Low worker out.
    - Set and set back with `ops_worker` `machine_update` `tools_disk_lock` (`warn` or `on`), which writes daemon.json and
      restarts the daemon (installer flags `--tools-disk-lock`, `-ToolsDiskLock`). **Recovery needs nobody at the machine**:
      `tools_disk_lock warn` and the restart it makes label the child Low again (labelLow gives a child of the Medium `tools`
      its own Low label). A disk that got its own Medium file label keeps it; workers had no business writing it.
    - Ships off: no machine has it on. Turning it on per machine is lothsahn's step.
    - Tests: `server/lowIntegrity.test.ts` "w5959" (BEAST's tools layout with `wsl-ffu-sniper\ext4.vhdx` as the fixture),
      `scripts/worker-install.test.ts`, `scripts/worker/linkJob.test.ts`, `server/opsWorker.test.ts`.
  - **The daemon relabels at start, which takes a minute or two.** A probe right after a deploy reads the old labels. On
    LothDesktop on 2026-11-25, `worker integrity: kept V:\ffw\tools Medium` came about a minute after the new daemon
    started, at 17:36:17Z. A probe just before it still saw `tools` Low and `tools\node` deletable. Probe after that
    line in `daemon.log`. `tools\git.json`, the agent Git's stamp, appears only after the rollout's agent tools publish
    (`worker.ts tools`), not at daemon start.
- **The sandbox editors the daemon starts are Low too** (w5540, lothsahn: "run sandbox editors fenced, staged per
  OS"). Before, they stayed Medium, and an editor compiles and runs whatever C# a worker writes (and `execute_code`), so
  it was a one-step way out of the fence. `MacUnity.start` (`machine/unity.ts`) now starts a Windows sandbox editor
  through a Low copy of node in `<root>\tools\low` (`lowEditorFence` in `machine/daemon.ts`, `FENCED_LAUNCH_SCRIPT`),
  from the version's junction in `<root>\tools\unity-low` (its own Low Roslyn server, w5347), with
  `-licensingIpc LicenseClient-<user>-low` (w5427) and this environment: APPDATA and LOCALAPPDATA as `lowEnv`,
  `USERPROFILE=<root>\home`, and `UNITY_MCP_STATUS_DIR=<root>\home\.unity-mcp`. The bridge's status file follows that
  variable; the daemon reads it and `~/.unity-mcp` (`mcpStatusDirs`, `server/unityHang.ts`), and the newest file for a
  project answers. Every start says "at Low integrity (the worker fence)" when fenced.
  **An editor that cannot start Low is held** (w11732), as a sandbox agent is, and its start's error says why: the launcher
  could not be checked, made or run, the fence failed or is still being set up, or the editor's version has no junction (the
  daemon makes them when it starts, so a Unity installed since needs a daemon restart; the version comes from the project,
  which a worker writes). The way out is `daemon.json` `editorFence: false` (`machine_update editor_fence false`): editors
  start Medium while agents stay Low.
- **The fenced editor, measured** (LothDesktop slot1, 2026-11-25, a GUI editor at Low started from a Low agent the same
  way):
  - licensing: the Low licensing client started, the editor resolved its entitlement;
  - compile: the first load through the junction recompiled every script once (Tundra 193 s, 1791 items; the
    InitialRefresh 273 s in all), because the compiler's path changed. The asset import cache stayed warm: no cold
    Library rebuild. Later loads are normal; batch runs already used the junction;
  - the bridge: its status file in `UNITY_MCP_STATUS_DIR`, `wait-ready` in 3 s; `reload-and-wait` compiled in 56 s;
    play mode entered and stopped; `SimulationRateConstantsTest` 31 of 31 passed; no "Access is denied" in the log;
  - a write probe run in the editor: refused (`UnauthorizedAccessException`) for `%USERPROFILE%`, `V:\`,
    `C:\ProgramData`, `<root>\secrets` and an HKCU key; written in the sandbox's `Temp`.
  - **Writes outside the root it still makes:** `AppData\LocalLow\Unity` (the GI cache, CrashReports,
    CoreBusinessMetrics.db) and the game's `persistentDataPath` in LocalLow. That is the LocalLow hole below, shared
    with every Low worker; Medium editors wrote there before. The port registry (`unity-mcp-port-<hash>.json`) goes to
    the profile's `.unity-mcp` (`GetFolderPath(UserProfile)` ignores the variable), which a Low editor cannot write: it
    reuses the port of the file left there and the daemon finds it by the status file, so nothing breaks.
- **The fenced editor's environment is the minimal one** (w5864, from w5838; enforced by w5901 after the warn-only stage
  of #1290, lothsahn's lockout rule). A Low worker can read a Low editor's environment, so `launchFenced` no longer hands
  it the daemon's whole `process.env` (daemon.json `env` included): it starts the launcher and the editor with
  `fencedEditorEnv` (`machine/editorEnv.ts`, through `fencedLaunchEnv` in `machine/unity.ts`): Windows' own variables, the
  root's folders (`rootEnv`: Unity reads `UPM_CACHE_ROOT` and `ASSETSTORE_CACHE_PATH`), the bridge's own switches one by
  one (w6991: `UNITY_MCP_STATUS_DIR`, `UNITY_MCP_ALLOW_BATCH`, `UNITY_MCP_DISABLE_TELEMETRY`,
  `UNITY_MCP_STDIO_COMMAND_TIMEOUT_MS`, every one com.coplaydev.unity-mcp v10.3.0 reads; no `UNITY_MCP_` prefix), the switches the
  game's editor scripts read (`FF_TEST_HISTORY`, `UNITY_JOBS_NATIVE_LEAK_DETECTION_MODE`), then the launch's own
  variables (a name the launch sets itself, such as `TMPDIR`, is replaced, not reported left out); any name or value
  shaped like a credential (`secretEnvNames`) is dropped even where allowed. Licensing needs no variable
  (`-licensingIpc`). Each fenced start logs `editor env (w5864): <project> started at Low with the minimal environment;
  it left out N variable(s): <names>` with the credential-like ones named apart (names only, never a value).
  - **The recovery needs nobody** (`MacUnity.bootCheck`): after a minimal-env start the daemon looks every 5 s for the
    bridge's status file written since the launch (`bridgeUpSince`, `server/unityHang.ts`). A launch that fails, or an
    editor that exits before it, never shows, keeps its log silent for 10 min, or has no bridge 90 min after its start,
    is stopped and started again once with the daemon's whole environment, after an `editor env (w5864): WARNING: ... did not come up with the
    minimal environment (<why>)` line naming what the minimal one left out. That sandbox keeps the whole environment
    (`fullEnvFallback`, in memory) until the daemon restarts, and its starts log `... with the daemon's whole environment
    (the full-env fallback, until the daemon restarts)`. Any stop or start while the check runs ends it, so a person's
    stop is no failed start; so is the pool's release of the sandbox (`MacUnity.release`, w6991). An editor that quit
    with Unity's own shutdown while it loaded (its log has `Cleanup mono`, `closedCleanly`: a person closed its window,
    or it quit by itself) is logged `editor env (w6991): ... quit cleanly` and not started again (w6991). A kill from
    outside (Task Manager) or a crash leaves no such sign and still falls back; the WARNING says it cannot tell them apart.
    Tests: `server/w5901FencedEditorEnv.test.ts`, `server/editorEnv.test.ts`.
  - **Warn period** (BEAST's daemon.log, 60 starts 2026-11-26T17:29Z to 11-29T05:28Z): every start left out the same 25
    names (Chocolatey, NVM, DOTNET_ROOT, OneDrive, PowerShell's, the Claude folders, `FF_DAEMON_RPC`, `FF_UNITY_SLOTS`,
    `STEAM_USER`, `TMPDIR`; credential-like `FF_DAEMON_TOKEN`). None is read by the editor or the bridge: `STEAM_USER`
    only by the game's build upload (`BuildCommand2.cs`), `TMPDIR` falls back to `TEMP` and the launch sets it anyway.
  - **Measured** (BEAST slot4, 2026-11-26 00:46Z): the editor started through the Low node launcher with only the minimal
    env (53 names, 79 left out, from a worker's environment): `whoami /groups` inside it said Low Mandatory Level;
    licensing as the daemon's own full-env start of slot4 at 2026-11-25 23:40Z (the -low channel absent, the
    `-6000.3.19` client launched, "Successfully resolved entitlement details" 11 times, "Unity Personal"); the scripts
    compiled; the bridge's status file in `UNITY_MCP_STATUS_DIR` said ready and `execute_code` ran; no name in its
    environment matched TOKEN, SECRET, PASSWORD, API_KEY, CREDENTIAL or AUTH.
- Every 15 s the daemon ends any Low Roslyn compiler server that runs from an install's own path (`strayLowServers`), so
  a worker that starts Unity by its install path cannot break the machine's Medium compiles (w5347).
  - **One test for the sweep and the advice** (w6857): `isStrayLowServer` (`machine/compilerServer.ts`) decides both what
    the sweep ends and what a failed `unity-slot run` warns about. A Low server through a junction under
    `<root>\tools\unity-low` is harmless (its own pipe: on BEAST the junction's servers ran with `-pipename:Bluj8kns...`,
    the `C:\Program Files` install's with `-pipename:OY_z+0hm...`) and gets neither; before, the advice named every Low
    server, junction ones included (LothDesktop pids 58616, 118664, 105248, 70220 on 2026-11-27/28), a false lead.
    No Medium Unity starts through a junction: `FF_UNITY_EDITOR_ROOT` is set only in a Low sandbox agent's env
    (`machine/daemon.ts` `lowVars`), and the daemon's own editors use the junction only for a fenced (Low) launch
    (`machine/unity.ts`, `fencedBin`).
  - **With Low off, the sweep is warn-only** (w6857, lothsahn's lockout rule): every 60 s it logs each stray Low server
    once, `worker integrity (Low off, warn-only, w6857): would end ...` or `would spare ...` (spared while a Low or unread
    Unity of its own install runs, which may be its live build, or when the Unity list could not be read), and ends
    nothing. Ending them is a separate later pull request after the warn lines have been read on each Windows machine.
- **macOS: sandbox editors start under the workers' Seatbelt profile** (w5630, stage 2 of w5540). When the workers'
  fence is on (`"workerFence": "seatbelt"`), `MacUnity.start` (`machine/unity.ts`) starts a Mac sandbox editor through
  `launchFenced` as `sandbox-exec -p <profile> <Unity> -projectPath <sandbox>`. The profile is the workers' own
  (`seatbeltProfile`, `server/workerFence.ts`) with `<root>/home` writable too (`macEditorFenceFor`). The environment
  adds `HOME=<root>/home`, `CFFIXED_USER_HOME=<root>/home` and `UNITY_MCP_STATUS_DIR=<root>/home/.unity-mcp`:
  - **Why the home moves.** Unity writes its window layouts to `~/Library/Preferences/Unity/Editor-5.x/Layouts` at
    every start. Refused there, the editor sat on a modal "Moving file failed" alert (a `sample` showed
    `MoveReplaceFile` in `NSAlert runModal`), and the bridge never came up (measured, m5 pretest 1, 2026-11-25).
    With the two variables set, the layouts, `Application Support/Unity` (CoreBusinessMetrics.db),
    `Logs/Unity/upm.log`, `Caches/com.unity3d.UnityEditor` (bee, GiCache) and the game's `persistentDataPath` go under
    `<root>/home/Library` instead. The licence still resolves through the user's running LicenseClient. The project's
    Library is untouched, so the caches stay warm.
  - **The bridge's files.** The bridge writes its port file (`unity-mcp-port-<hash>.json`) under the moved home, so its
    status file goes there too. The daemon reads that folder from its own start on macOS, so an editor that runs through a
    daemon restart or self-update keeps its bridge (`fenceSetup`, `macEditorStatusDir`; `addMcpStatusDir`,
    `server/unityHang.ts`; w5712's review found it read only from the first fenced start), and copies the
    status file into each sandbox's own folder for its agents (`syncStatusDir`, `server/unityMcp.ts`), as on Windows. With
    the status left in the real `~/.unity-mcp`, a port file an unfenced start had left there (6403, a day old) beat the
    fresh status file (6402) in `bridgeInfo`, so the daemon would have pinged the wrong port (measured on m5, found by
    the PR's review).
  - **EditorPrefs** go through cfprefsd, which writes outside the sandbox, so they still land in the real
    `~/Library/Preferences/com.unity3d.UnityEditor5.x.plist`, unless daemon.json also says `workerPrefFence: true`
    (w5659, PR #1220) and `editorFence: true`: then a fenced editor's EditorPrefs writes are refused, silently to Unity. The daemon's own EditorPrefs (App Nap off, Burst on)
    therefore still apply. That is the cfprefsd hole in docs/worker-fence.md "Known limits": measured on m5, a
    `defaults write` of a new domain from inside the fence created its plist in the real `~/Library/Preferences`.
    **Measured with both on (m5, 2026-11-27, w6339):** `CFFIXED_USER_HOME=<root>/home` does NOT move EditorPrefs. In
    a fenced editor, `EditorPrefs.SetInt("w6339probe", 7)` read back 7 in the process (cfprefsd's cache) but
    reached no plist: not the real `com.unity3d.UnityEditor5.x.plist` and nothing under `<root>/home/Library/Preferences`.
    The real plist was rewritten only at the editor's start, by the daemon's unfenced `defaults` (`BurstCompilation = 1`,
    `NSAppSleepDisabled = 1`), and the editor read Burst on. The editor still licensed, compiled, entered play mode and
    passed `SimulationRateConstantsTest` 31/31. To probe this, use `execute_code` and `defaults read` from outside
    Unity: `log show` cannot run inside the fence ("log: Cannot run while sandboxed").
  - **Warn-only first** (lothsahn's lockout rule). With `editorFence` unset, the profile's every `(deny ...)` becomes
    `(allow ... (with report))` (`warnOnlyProfile`). Nothing is refused. **On macOS that report is logged nowhere**
    (measured on m5, macOS 26.4, w5659): no `Sandbox:` unified-log line for an allow with report, none for a deny
    either (not one kernel `deny(1) file-write` line in 3 h of fenced workers being refused), `(trace "<file>")` writes
    no file, and `(with report)` on a deny is a syntax error. So warn mode proves the launch path (licensing, the bridge,
    the home move) and nothing about which writes enforcement would refuse; that rests on the enforced pretest below.
    `"editorFence": true` enforces it.
    `"editorFence": false` starts Mac editors unfenced, as before. Each applies at an editor's next start (the
    daemon reads daemon.json when it starts).
  - **Probe and fallback.** The daemon runs `sandbox-exec -p <profile> /usr/bin/true` once before the first fenced start.
    If that fails, or the workers' fence is off, editors start unfenced, and the daemon log says `editor fence: ...`.
    A launcher-less start says "unfenced (no fenced launcher here)" in the start message. A fenced start says "inside the
    workers' Seatbelt profile (the worker fence)", or "... warn-only (it refuses nothing)".
  - **Licensing.** A fenced editor whose home is moved and that has to start Unity's licensing client itself starts it
    under `<root>/home`, where no entitlement is (the user's is `~/Library/Unity/licenses`), and quits "No valid Unity
    Editor license found" (measured on m5: a batch Unity under the profile with the moved home, no client running).
    With a client already up, it joins the `LicenseClient-<user>` channel and licenses (measured: the same run passed
    31 of 31). So before each fenced start the daemon starts `Unity.app/Contents/Helpers/UnityLicensingClient.app/...
    /Unity.Licensing.Client` itself, unfenced with its own home, when none runs (`licensingClient` in
    `machine/unity.ts`). A client a fenced editor started under the moved home (if the daemon's ever failed) would be
    reused as it is; `mcp__machine__unity restart` after it exits fixes that.
  - **Recovery, nobody at the machine:** `ops_worker machine_update worker_fence off` (4.3) turns off the agents' fence
    and the editors' with it. Alternatively, the ops worker sets `"editorFence": false` in daemon.json over ssh and
    restarts the daemon. Then `mcp__machine__unity restart` starts the editor unfenced.
  - **Batch runs and builds** are not started by the daemon. A worker starts them with `unity-slot run` from its own
    shell, which is already inside the fence, so this change does not touch them.
  - **Measured before the change** (m5 slot2, 2026-11-25): a GUI editor was started from inside the fence with the
    workers' profile, HOME and CFFIXED_USER_HOME moved as the daemon now does (its status folder was still the real `~/.unity-mcp`).
    - Licensing connected to the user's LicenseClient.
    - The bridge was ready.
    - `reload-and-wait` compiled in 9 s (warm), with 0 `error CS`.
    - Play mode entered in 2 s and stopped in 1 s.
    - `Tests.Core.SimulationRateConstantsTest` passed 31 of 31.
    - `[Burst] self-check: jobs=burst option=on`.
    - A write probe from `execute_code` was refused (`UnauthorizedAccessException`) for `~/`, `/`, `<root>/secrets`,
      `<root>/daemon`, `~/Library/Preferences`, `~/Library/Application Support` and `/private/tmp`. It was written in
      the sandbox's `Temp`.
  - Not tested: an editor that must start its own licensing client (none running) with the home moved. That client
    would run inside the fence and serve later editors, a person's too, on the shared socket (the "Known limits" of
    docs/worker-fence.md); Windows gives fenced editors their own `-licensingIpc`.
  - A `sandbox-exec` that fails at launch is not retried unfenced: the start reports the pid and the editor never comes
    up (the hang watch then restarts it). The probe at the daemon's start runs the same profile, so it would fail there
    first and the editors would start unfenced.
- **Linux: sandbox editors start unfenced; `editorFence: true` starts them under the workers' Landlock write rules**
  (w5631, stage 3 of w5540). Off by default since the live check (biscuit, 2026-11-27): any Landlock domain, warn-only
  (`--rw /`) too, forbids changing the mount topology ([kernel docs, Current limitations](https://docs.kernel.org/userspace-api/landlock.html#filesystem-topology-modification)),
  and a windowed editor's GTK loads its icons through glycin 2.1.1, which runs every image loader in
  `bwrap --unshare-all`; bwrap fails ("Failed to make / slave: Operation not permitted"), GTK aborts ("Gtk:ERROR ...
  Loader process exited early with status '1'") and the editor exits before the project loads. The batchmode
  `-nographics` legs below load no GTK and passed, which is why they missed it. Ubuntu's gdk-pixbuf 2.44 here has no
  PNG loader but glycin's, and glycin 2.1.1 has no switch to run unsandboxed when not in Flatpak, so a fence needs a
  GTK without glycin, a glycin that falls back, or a fence that is not Landlock. With `editorFence: true` the write
  lock must be on (`"writeLock": true`), `MacUnity.start` (`machine/unity.ts`) starts a Linux sandbox editor through
  `launchFenced` as `python3 ff-landlock.py <rules> -- <Unity> -projectPath <sandbox>`, inside its systemd scope as
  before (`scoped`, `machine/linuxScope.ts`). ff-landlock execs Unity, so the pid is the editor's and its children
  (compiler server, Burst, shader compiler, UPM, import workers) inherit the rules. The rules are the workers' own
  (`writeLockArgs`, `machine/writeLock.ts`, through the daemon's `lockRules`) with `<root>/home` as the home
  (`linuxEditorFenceFor`); the environment adds `HOME=<root>/home` and `UNITY_MCP_STATUS_DIR=<root>/home/.unity-mcp`.
  - **Why the home moves.** Workers write only inside the root (lothsahn). Unity's Linux editor writes its EditorPrefs to
    `~/.local/share/unity3d/prefs`, its global prefs, layouts and `upm.log` to `~/.config/unity3d`, and the bridge's port
    file to `~/.unity-mcp`; all follow HOME. Unity makes a prefs folder without its parents, so the daemon makes
    `<root>/home/.local/share/unity3d` and `.config/unity3d` before each fenced start, and seeds each `prefs` file it lacks
    from the person's home once (`seedLinuxEditorHome`): EditorPrefs hold the bridge's tool switches
    (`MCPForUnity.ToolEnabled.*`) and `BurstCompilation`. Without the folders Unity logged "Editor preferences folder ...
    does not exist and could not be created. Preferences won't be saved" (measured, biscuit, w5631). The Burst check
    (`ensureBurstPrefOn`) runs on the moved home's prefs too. Changes a person makes later in their own prefs do not
    reach the editors' copy; deleting `<root>/home/.local/share/unity3d/prefs` seeds it again at the next start.
  - **Licensing** goes through the user's running client (the Hub's `Unity.Licensing.Client --namedPipe
    Unity-LicenseClient-<user>`, socket in `/tmp`). With none running, a fenced editor would start one under the moved
    home, which holds no licence, so the editor starts unfenced and the start message says "unfenced (no Unity licensing
    client runs for this user ...)" (`licensingClient`, `linuxLicensingClientRunning`). Unity logs "LicensingClient has
    failed validation; ignoring" under the rules: Landlock refuses the editor `readlink /proc/<client pid>/exe` of a
    process outside its domain, and Unity then uses the client anyway ("Successfully resolved entitlement details").
  - **No warn step any more** (w6371's review of #1448). The lockout rule asked for warn first; on Linux warn is still a
    Landlock domain (`--rw /`, no `--deny-unix`), which aborts a windowed editor in GTK just as enforce does, so the
    daemon offers only off (unset or `false`) and enforce (`true`). `linuxEditorFenceFor`'s warn mode and the warn
    fallback in `MacUnity.start` (a fenced launch that throws starts unfenced, with "unfenced (the fenced launch
    failed: ...)") stay for a future fence that GTK survives. Enforced, a fenced launch that throws fails the start
    with the reason, so a planted file cannot buy an unfenced editor. Under `true`, Landlock also scopes signals to the
    editor's domain (ABI 6+), sets `no_new_privs` and blocks `/proc/<pid>` reads outside it (the licensing readlink
    below). The choice is read once per daemon run (`linuxEditorMemo`): a change takes a daemon restart.
  - **The moved home is a folder workers write**, so the daemon never writes there as itself: it makes only `<root>/home`
    (the root's child) and runs the seeding and the Burst check in a child under `ff-landlock.py --rw <root>/home`
    (`seedEditorHomeFenced`, `machine/editorHomeSeed.ts`). w6356's review showed why: with path checks alone, a folder
    swapped for a link (`renameat2` `RENAME_EXCHANGE`) between the lstat and the write sent 8,117 of 40,000 starts'
    writes outside the home (measured on m5); Landlock resolves each write in the kernel, so a swap reaches nothing past
    the home. Inside the child, `seedLinuxEditorHome` still follows no link it sees (w6354's review): each folder lstat'ed
    and made one level at a time, a link or non-folder logged and left (`editor fence: WARNING: left the editor's home
    as it is ...`), the copy `COPYFILE_EXCL`, the Burst write `O_NOFOLLOW`. `"editorFence":
    true` enforces; `false` starts editors unfenced. Read once per daemon run; the log says `editor fence: ...`.
  - **The kernel hold** (w5748/w5562: Linux fences stay warn-only until kernel 7.1) covers the read fence and the
    owner-socket denies, not the write lock, which agents already run enforced on ABI 8 (biscuit's daemon log,
    2026-11-27T06:55Z: "write lock: landlock is on for sandbox agents"). The editor's rules are
    write rules, so enforcing them is not held by it. As for agents, `--deny-unix` is a no-op below ABI 9, so an editor
    (and `execute_code` in it) could still reach `systemd-run --user` and start a job outside the rules until 7.1. The
    read rules (`readLockArgs`) are not given to editors yet: agents get them only once the read fence enforces.
  - **What enforce would refuse, measured with strace** (biscuit, 2026-11-27, Unity 6000.3.19f1, the enforced rules, HOME
    and TMPDIR moved as the daemon does, `-batchmode -nographics -runTests`, warm Library): EditMode
    `Tests.Core.SimulationRateConstantsTest` 31 of 31 and PlayMode `SaveLoadFailureReturnsToMenuTest` 5 of 5 passed,
    licensed, compiled and imported only changed assets. The only refused calls were `access("/etc/localtime", W_OK)`
    (a check, nothing written) and the licensing readlink above. `/tmp` gained only Unity's own `Unity-Upm-<pid>.sock`
    and `ilpp.sock-<hash>` (create-only there).
  - **Recovery, nobody at the machine:** `ops_worker machine_update worker_fence off` (4.3) turns off the agents' write
    lock and the editors' rules with it; or the ops worker sets `"editorFence": false` in daemon.json over ssh and
    restarts the daemon. Then `mcp__machine__unity restart` starts the editor unfenced.
  - **Batch runs and builds** are not started by the daemon: `unity-slot run` from a worker's shell already runs inside
    the agents' write lock, with the person's home.

**What a Low worker meets** (LothDesktop's trial, w5377, 2026-11-24; all measured from a Low agent):
- **Works at Low:**
  - git commit and fetch, and writes into the bare store (#1125);
  - gh with the vault token;
  - `unity-slot run` of a batchmode compile: licence resolved, exit 0;
  - a slot player, windowed, quitting by itself;
  - `ff-leftovers list` and `end`.
- **Refused, as intended:** writes to `%USERPROFILE%`, `C:\ProgramData`, a drive's root, `<root>\secrets` and
  `<root>\tools\node` (since w5717 also renaming `tools\node` or making a new folder in `tools`).
- **The label of an exe sets the integrity of whoever starts it.** Windows starts a Low-labelled exe at Low from any
  parent. Labelling `<root>\tools` made the agents' `node` Low even in Medium agents, and Git's MSYS `sh.exe` started
  from it crashed (`NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-…): 0xC0000022`). `labelLow` gives
  `tools\node` an explicit `(OI)(CI)medium`, which beats the inherited Low (#1130). Check any new exe placed under a
  Low folder the same way: `icacls <exe>` shows `Low Mandatory Level:(I)`.
- **CI runners are not workers: their folders stay Medium** (w5440). The first rollout labelled `<root>\ffu-runners`
  Low with the rest. The Listener started before it stayed Medium, but each job's `Runner.Worker.exe` is started from
  the Low-labelled `bin` folder, so every ffu Windows job on BEAST ran at Low from 2026-11-24 12:34Z and its Git Bash died
  before the first step (`NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-…): 0xC0000022`). `lowTargets` keeps
  `CI_CHILDREN` out of the Low list and labels them `(OI)(CI)medium` where they were Low; after labelling the daemon
  checks every `<runner>\bin\Runner.Worker.exe` (`lowRunners`) and logs `CI runner job exe ... is still labelled Low`
  if one is. A new runner folder inside the root goes in `CI_CHILDREN`. The game repo's Windows runners are not inside
  any worker root.
- **A folder renamed into the root keeps the label it had** (w7229). The runner move (w7019, `runnerMove.ts`) staged its
  copy in `<root>\tmp\runner-place`, which is Low, and renamed it into `ffu-runners`: a rename within one volume keeps the
  security descriptor, so BEAST's `ffu-runners\ffu-beast` arrived on 2026-11-30 07:19Z labelled `Low (I)` under a Medium
  `ffu-runners`, its listener started at Low from the Low `bin`, and every job died in 'Set up runner' with the same
  0xC0000022 (run 46378687847). A Low worker could also have planted a file in the staged `bin` before the rename (review
  w7230). The copy is now staged in `<root>\tmp-daemon\runner-place` (`stageDirOf`), the daemon's own temp folder, which no
  worker fence opens; on Windows the move refuses a staging folder that reads Low, or that has a Low folder or a link
  anywhere above it up to the drive root (`runnerStageCheck`, w7768), and once the copy
  is renamed in, before anything starts it, `keepRunnerMedium` labels it `(OI)(CI)medium` if its job exes still read Low
  (Full granted first if denied, as `labelLow`), or removes it and leaves the runner where it was. Anything else moved
  into a Medium folder from a Low one needs the same relabel (`lowDiskImages` says it for WSL disks). A listener already
  running at Low is healed only by labelling its folder Medium while it is stopped (a Low listener cannot write a Medium
  folder) and starting it again, an idle-only step.
- **Only the folders workers write are Low; a new root folder is Medium until listed** (w5539, from the w5451 audit).
  Until then every root child but `daemon` and `secrets` was labelled Low, and on BEAST that reached
  `F:\ffw\instances` (its `update-all.ts` runs every 5 minutes at Medium from the scheduled task
  `ff-instances-update`), `demos` and the instance portals `ben-factory` and `lens-factory`, whose config holds vault,
  ledger and Claude keys: one edit from a Low worker ran at Medium there. lothsahn: "File it: make the BEAST instances
  folder unwritable by workers". `lowTargets` now labels only `WORKER_CHILDREN` and keeps the rest Medium; a folder a
  worker tool needs to write is added to that list in the same change that makes the tool write there, never by
  labelling it by hand. The Linux Landlock lock and the Mac Seatbelt fence open the same list since w5569 (4.2).
- **A Low process sees only Low processes.** tasklist, Get-Process and CIM list about 24 rows: no daemon, and no Medium
  editor or node. Never judge from inside a worker whether a Medium process is running.
- **The firewall cmdlets are denied** (`Get-NetFirewallApplicationFilter`: "Access is denied", PermissionDenied). The
  rules' registry values under `HKLM:\SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules`
  are readable. The game repo's `player_slots.py` reads those instead, because it refused every launch before
  (FinalFactory #4294).
- **A cache that only `--offline` reads stays empty.** The Unity MCP server runs as `uvx --offline` against
  `<root>\cache\uv` (w5281), so no sandbox agent had a bridge until the daemon filled that cache at start (#1131).
  A Low agent's APPDATA is `<root>\home\AppData\Roaming` (`lowEnv`), where uv finds no managed Python, so it takes
  the first one on PATH and resolves the server again. On BEAST that was Python 3.10, which needs packages (tomli)
  the daemon's own warm never fetched, and Low agents still had no bridge (`CONNECTION_CLOSED`). The daemon now fills
  the cache once more under the Low APPDATA when the fence comes on ("its package is in ... for Low agents"; w5402).
- **A server without `--offline` is warmed too, and a skip is logged** (w8006). m3 reads its Unity MCP server from
  `~/.claude.json` as `uvx --from mcpforunityserver==10.0.0 mcp-for-unity`, with no `--offline`; the daemon warmed only
  `--offline` servers and said nothing, so m3's `cache-medium/uv` never existed. Any `uvx --from <pkg>` server is warmed now,
  and a server that cannot be warmed logs `unity mcp: not warming the uv cache ...` once per cache at start.
- **The warm's guard** (w8023, from w8009's review of #1911 and w8033's of #1917). The warm runs at the daemon's level,
  and its `--from` may come from `<root>/claude/.claude.json`, which workers can write: a source package's build code would
  run as the daemon, and with no usable Python uv would download one outside the named cache (for Low agents, under the
  root's APPDATA). Enforced since the second step (daemon.json `uvWarmGuard`, unset or `"enforce"`): the package must be
  `mcpforunityserver` pinned to one version with no `+local` label (`uvWarmRequirement`), or the warm logs
  `unity mcp: did not warm the uv cache ...: <why> (w8023)` and runs nothing. The cache is filled with the uv beside the
  uvx, `uv pip install --no-build --no-python-downloads --default-index https://pypi.org/simple --python <py> --target
  <daemon>/uv-warm/t-*` (`enforcedUvFill`), offline first: uvx would run the env's `python` from inside the cache it fills
  (`archive-v0/<id>`), which Medium agents can write (w8033 finding 4, measured), and `uv pip install --target` does not
  run it; the agents' `uvx --offline` installs from the same wheels (measured on LothDesktop, uv 0.13.10). uv also probes
  its Python with a script it writes under `<UV_CACHE_DIR>/.tmp*/python/`, which a worker who can write the cache
  (`cache-medium/uv` for Medium agents) could swap while the daemon warms (w8085 finding 1, raced and won in a scratch
  cache). So since w8101 every uv run of the warm uses the daemon's own cache, `<daemon>/uv-warm/cache` (kept between
  warms, shared by the Medium and Low warms). `<daemon>/uv-warm` is only ever a folder the daemon made closed
  (`lockUvWarmDir`, r422 finding 2, r425): on Windows protected, with rules for the daemon's account and SYSTEM only,
  made with those rights in one step (`Directory.CreateDirectory(path, DirectorySecurity)` in PowerShell 5.1), then
  labelled Medium (on LothDesktop D:\ hands Authenticated Users Modify down to the daemon's folder); on macOS and Linux
  owned by the daemon's account with mode 700, made by mkdtemp and renamed into place. A folder that is already so is
  kept; any other (an older one, one with another account's rule on it, a link or a file) is moved aside untouched as
  `uv-warm.old-<time>-<id>`, named in the warm's line, and left there: the daemon never resets the rights of a tree
  another account may still change (an explicit rule on the folder itself survived `/inheritance:r /grant:r`, r425 M1,
  and `icacls /T` goes through a junction, measured). Same-account Medium processes can still write it, as they can the
  daemon's folder and the daemon itself: that is the boundary. The warm
  then copies its `archive-v*`, `wheels-v*` and `simple-v*` entries into the agents' cache (`copyUvCacheEntries`; uvx
  `--offline` needs exactly those three, measured), running nothing from it. It never writes through a link or junction
  in the agents' cache, and refuses one where it writes a file or folder. uv on macOS and Linux makes each
  `wheels-v*/<index>/<name>/<wheel>` entry a relative symbolic link to `../../../archive-v0/<id>`. The copy makes such a
  link again with the same target, as a link (never followed), only when the target has that shape: exactly as many `..`
  as the link's folder is deep below the agents' cache, then a bucket, then plain names (no `.`, `..`, empty part, `\` or
  `:`). Climbed from the link's place in the agents' cache, through folders the copy made or found as real folders, such
  a target reaches the cache itself and goes down by plain names, so it resolves inside it however the kernel walks it
  (review w8267). It keeps one already there with that target and leaves any other link out, counting those in the fill
  line. Refusing them stopped every fill on
  m3 and m5 from about 13:39Z on 2026-12-04, so their Medium and sandbox agents got no Unity MCP bridge (w8262, w8264).
  After `cache/uv`, the same copy fills each sandbox's own uv clone (`cache/slots/<sandbox>/uv`, `eachUvClone` in
  slotCaches.ts, `fillUvClone`), one at a time in the clones' lane and never one being pruned, with the workers' rights
  whatever the shared lock: a clone is made from `cache/uv` only when its sandbox gets one and again at its idle refresh,
  so the clones made before the warm filled `cache/uv` lacked the package, and m3's agent1 `uvx --offline` failed (w8271).
  Only after the enforced warm filled the daemon's own cache; the log says each clone it filled or could not, then one
  line of how many already had the package.
  Each clone's turn takes the warm's fill chain (`oneFillAtATime`) before the lanes, as a warm fill that waits on the
  lanes does; between clones the lane is let go for a moment when an `ensure` waits, so a light folder made during the
  sweep gets its clones at once; a clone or `cache/slots` that is a link, or a clone being pruned, gets a line of its own
  (review w8278).
  The copy is a process of its own
  (`node -e UV_COPY_SCRIPT`) run with the rights of the workers who write that cache (`uvRunAs` in daemon.ts): for the
  workers' cache while the shared lock leaves it to them, a Low copy of node on Windows (refused when none can be made),
  the workers' Seatbelt fence on macOS, their Landlock write lock on Linux. A check-then-write copy as the daemon could
  be sent outside the cache by a folder a worker swaps for a junction mid-copy, writes and deletes both (r422 finding 1,
  reproduced); with the workers' rights such a race wins nothing they could not write themselves (and a Low process
  cannot even make a junction into a folder it cannot write: EPERM, measured on LothDesktop). `cache-medium/uv` is
  copied as the daemon: its writers are this account at Medium, whose rights are the daemon's. The workers' cache with
  the shared lock on (r425's sweep, `uvSharedOnArgv`): on macOS and Linux workers started before the switch keep the
  fence or lock they started with, which writes all of `<root>/cache`, so the copy and the prune run as such a worker
  would, never as the daemon (macOS: the fence without the shared lock's rules; Linux: ff-landlock.py with `/dev` and
  `<root>/cache` writable). On Windows they run as the daemon only with the worker fence on (a failed
  setup still ends its wait), no link or junction on the way from the root down to `cache`, `cache` reading a Medium
  label of its own (a check of the moment only: see below), and `cache/uv` a folder this daemon process made itself
  (`uvFreshCache`, reviews w8203 and w8212). Labelling an old tree Medium is not enough: Windows checks a label only
  when a handle is opened, so a Low worker that opened a folder in it while it was Low-writable (the lock off, or a
  failed Low setup) keeps a write handle across any relabel and can make an emptied folder a junction later (measured on
  BEAST by w8203). Nor is a record on disk: `cache` is Low-writable while the lock is off, so a worker could forge one
  or hold it open so it cannot be deleted (w8212 must-fix 1). So once per daemon process, at its first such run, the
  daemon moves the old `cache/uv` aside as `cache/uv-old-<ms>` and makes a new one with its Medium label in the same
  call (NtCreateFile FILE_CREATE with the label in its security descriptor, `machine/uvDirWin.ts` `makeLabelledDir`), so
  it never inherits whatever `cache` reads at that moment, and a name already taken (a worker's folder or junction) is
  refused, never opened. It reads the folder's file id from the handle that made it, opened without delete sharing, and
  keeps that id in memory only: a folder made and then opened again to read its id could be swapped in between (review
  w8213, reproduced on BEAST). A worker that has
  held a WRITE_OWNER handle on `cache` since the lock was off can put a Low label back on `cache` (w8212 must-fix 2), so
  every run (the copy, the prune) holds `cache/uv` open without delete sharing for its whole length (`holdDir`: nothing
  can move it aside meanwhile, EBUSY measured on LothDesktop; a junction there is refused) and runs only when the held
  folder's id is the one made (else it is forgotten and made anew at the next run). Under the shared lock sandbox agents
  run uv from their own clones (`cache/slots/<sandbox>/uv`), so only the daemon opens `cache/uv`; a move Windows refuses
  (a file still open inside: EPERM, measured on LothDesktop) refuses the run, tried again at the next warm. The daemon's
  own handles were such files at first (w8101, after #1940 every start refused on LothDesktop): the shared-lock watch
  (`watchShared`) holds each top folder of `cache/uv` open, and a slot cache clone each file it copies. So the move runs
  with that watch closed (it only logs; the Medium label refuses) and started again on the new folder, inside the slot
  caches' lanes (`SlotCaches.exclusive`, which waits up to 35 minutes for a clone in progress). The daemon's enforced
  fills run one at a time (`oneFillAtATime`): the sandbox and Low warms fill the same `cache/uv`, and at once one copy
  failed on a file the other had just made (LothDesktop, 2026-12-04T16:01:14). The old trees
  are deleted in the background by `noFollowDelete` (machine/noFollowDelete.ts), which opens each entry by name relative
  to its folder's own handle without following reparse points, so a junction made mid-way is deleted as itself.
  `cache/uv` must then read a Medium label of its own
  (`uvSharedWindowsRefusal`, reviews w8183, w8192, w8203, w8212 and w8213). With workers at Medium they are
  refused when a link or junction is inside it (`uvLinkInside`; the agents' cache on LothDesktop held none, 18,437
  entries walked in 14 s, measured). Other accounts with Modify on the root (Authenticated Users on LothDesktop) could
  still race a daemon run there, as they could replace the pinned uv under `<root>/tools` it runs. The copy reads each folder's names from its Dirents (lstat misses a Windows junction) and stops at a
  link, keeps an archive folder already there and replaces an index or wheel entry that differs, comparing an existing
  file only once it is opened non-blocking and is a regular file of the same size (r422 finding 5), and is ended after
  20 minutes: `unity mcp: filled <cache> with its package for <who> (<n> files, copied from the
  daemon's uv cache)`, or `... its package is in <cache>` when nothing was missing. Its
  Python is the agents' UV_PYTHON pin, else `uv python find --system --no-project` (uvx's own pick, measured), never one
  inside the cache or in a folder workers can write; the Low warm with no pin also takes no uv-managed Python (`UV_NO_MANAGED_PYTHON`), since those sit
  under the root's APPDATA. It drops the daemon's `UV_*` variables but TLS and timeouts (`enforcedUvEnv`: indexes,
  find-links, a Python request), and every warm sets `UV_NO_CONFIG=1`. The way back is daemon.json `"uvWarmGuard": "warn"`
  and a daemon restart (ops_worker `machine_update` has no setting for it: edit daemon.json by hand, and `machine.json`
  too where the machine config is enforced, since `uvWarmGuard` is a feature key it resets; w8085 finding 2): the old uvx warm, each run first with `--no-build --no-python-downloads`, its Python with `-I -S`
  (which stops a package's `.pth` and site code, not a planted interpreter), logging
  `unity mcp: uv warm guard (warn only, w8023) would refuse the warm ...` and warming as before. The warn route keeps
  w8085 finding 1's race (its uvx runs in the agents' cache, as before w8023): it is the way back if the enforced warm
  breaks, so it does not depend on the private cache or the copy (w8101). The guard governs only
  the Unity MCP cache warm: a refused warm leaves agents without a bridge until they fill the cache themselves, and
  touches no daemon update, login or other agent work.
- **uv's Python and the missing Low folders** (w5403 on LothLaptop, fixed by w6947). With no managed Python under the Low APPDATA, uv fell back to the Microsoft Store `python.exe` alias, which fails under the moved home of the scoped Unity MCP server (`Broken Python trampoline`, exit 2): no bridge. The server now gets `UV_PYTHON` set to the daemon's pinned Python. And `lowTargets` labelled only the `WORKER_CHILDREN` that already existed, so on LothLaptop `gamedata` and `player-cache` were missing and a Low worker could not create them under the Medium root (the player's data folder and `build_player.sh`'s cache were refused); the daemon now creates them and labels them Low.
- **`AppData\LocalLow` is writable at Low by Windows' design**, so the fence does not stop a player writing there. The
  game's own data goes to `FF_GAME_DATA_DIR` (w5297), but Unity's native writes are not checked.

**Rollout per Windows machine** (effort is a guess)

| Machine | Root | Effort | Risk and what breaks |
|---|---|---|---|
| LothDesktop | `V:\ffw` | half a day after the code lands: label, Git copy, setting on, one editor plus one player plus one agent turn | Steam Input in players; any tool that writes `%USERPROFILE%` directly (not through the env var) is refused and must be moved into the root |
| BEAST | `F:\ffw` | the same, through an ffsb sandbox (the BEAST rule) | the ffsb helpers run outside the root on C: and must stay Medium; check they never run inside a Low worker |
| LothLaptop | `V:\ffw` | the same. **Fence on** (w5403, 2026-11-29 and 2026-12-02, measured from a Low worker in slot1): `whoami /groups` Low (S-1-16-4096); git commit and `gh api user` work; a `unity-slot run` batchmode build exits 0 with the licence resolved; writes to `%USERPROFILE%`, `C:\`, `V:\` and `V:\ffw` are refused, `$TMPDIR` allowed; `ff-leftovers list` and `end` work; after w6947 a new Low session has the `mcp__UnityMCP__*` tools, and its server runs on the daemon's `python-3.13.17` and answers (no editor started, under lothsahn's hold); `gamedata` and `player-cache` exist, labelled `Low:(OI)(CI)(NW)`, and a Low file write into each works. **Check 5's player run: not run, LothLaptop hold** (lothsahn: "don't run any further tests that can cause poweroffs"); a 2026-11-29 run before w6947 started and quit by itself but could not write `gamedata` | laptop power and GPU switching unchanged; the same Steam Input caveat; LothLaptop powers off under load |

Not changed by any of these: the person's own Medium processes, the daemon itself (it stays Medium and launches
workers), firewall rules and the network.

### 4.2 Write lock (Linux, trial; w5333, 2026-11-23)

lothsahn (w5333): "Run all three: Windows on LothDesktop, Linux on biscuit, Mac on m3 or m5". This is the Linux leg,
tried on biscuit (Ubuntu, kernel 7.0.0-38). Off unless a Linux machine's daemon.json says `"writeLock": true`.

**What it does.** `server/launch.ts` starts each agent's claude through `machine/ff-landlock.py`
(`machine/writeLock.ts`, `writeLockSpawner`). The launcher sets up a Landlock ruleset and then runs claude. Landlock is
a kernel LSM that needs no root, no namespace and no unit. Its rules hold for claude and for everything claude starts:
Bash tools, git, gh, `unity-slot run`, batch Unity and slot players. The process cannot lift them. Reads and exec are
not restricted. Writes are allowed only in (`writeLockArgs`):

| Path | Why |
|---|---|
| the root's folders workers write: `WORKER_CHILDREN` (`machine/lowIntegrity.ts` `openChildren`, w5569), plus the root folder that holds a configured `tempDir` or sandboxes folder, never `daemon`, `secrets`, `claude-medium`, `cache-medium`, `tools-medium` (the Medium agents' Claude folder, w5543, 2.8, their uv cache, w5565, and FF Factory's final-factory-agents checkout, w5597) or the daemon's own folder | the work. `repo` must stay writable: sandbox worktrees keep their git data there. A listed folder missing when the agent starts is skipped, so read-only for that agent |
| `extraRoots` | folders of the install that live outside the root |
| the Unity slots mailbox, only where `daemon.json` puts it outside the root | the unity-slot mailbox (`FF_UNITY_SLOTS`). A worker root keeps it inside (`<root>/unity-slots`, w5377), so it needs no rule. The Max events file gets no rule on purpose: it is the daemon's (`<daemon>/max/max-events.jsonl`, w5552) and refused like its folder |
| `$XDG_RUNTIME_DIR/cc-socks` (sockets only) | Claude Code binds its socket there |
| `~/.config/unity3d`, `~/.local/share/unity3d` | Unity's editor and player prefs, `upm.log` and CoreBusinessMetrics. Moving them with XDG_CONFIG_HOME would also hide the licence from Unity |
| `/tmp`, create-only (w5561) | Unity ignores TMPDIR for its Package Manager socket (`/tmp/Unity-Upm-<pid>.sock`: without it the editor exits 1), its shader compiler's socket and lock (`/tmp/Unity-ShaderCompilerIPC-*`), the IL post-processor's socket (`/tmp/ilpp.sock-<hash>`) and the .NET runtime's socket. `--create` grants only new regular files and sockets and removing files: no write, truncate, folder or link, so a file already there cannot be changed. The shader compiler's lock is opened `O_RDONLY\|O_CREAT` and flock'd, so needs no write |
| `/tmp/.dotnet` | the .NET runtime's IPC files (`.dotnet/shm/session<N>/`, written). The spawner makes `.dotnet/shm` first, mode 1777 as the runtime does |
| `/dev`, `/proc` | null, tty, shm and the GPU; Unity writes its own `oom_score_adj`. Ordinary file modes still apply |
| `writeLockExtra` | anything else a machine needs, each with its reason |

**Only the listed root folders** (w5569, following w5539 on Windows; lothsahn: "File it: make the BEAST instances
folder unwritable by workers"). Until then the lock (`--rw-children root --except daemon --except secrets`) and the Mac
Seatbelt profile (`(allow file-write* (subpath root))`) opened every root folder, so a portal, an instances folder, CI
runners or any new folder in the root was writable by every worker. Both now grant each `openChildren` folder by name,
and the daemon says once, when the lock or fence comes on, which root folders it keeps read-only ("root folders kept
read-only: ..."): a folder a worker tool writes that is missing there goes into `WORKER_CHILDREN` in the change that
makes the tool write it.

**Why not systemd.** w5297 picked `systemd-run --user` with ProtectSystem=strict, ProtectHome=read-only and
ReadWritePaths. On biscuit that unit starts but **does nothing**: every write still succeeded (home, /tmp, a stand-in
daemon folder). Ubuntu sets `kernel.apparmor_restrict_unprivileged_userns=1`. systemd-executor creates the user
namespace, then the kernel logs AppArmor `DENIED capable sys_admin` (profile `unprivileged_userns`) for its mount
namespace. The user manager runs the command anyway, without the protection. Two more problems: the daemon starts agents
with `--scope`, and a scope takes no sandboxing properties at all. Making systemd work needs root: an AppArmor profile
for systemd-executor, or turning the sysctl off for the whole machine.

**Trial results** (measured on biscuit, w5333; output in that request's report):

| Check | Result |
|---|---|
| A write outside the root (home, `~/.config`, `/tmp`, `/var/tmp`) | refused |
| The daemon's folder and `secrets` (write, new file, rename of the folder) | refused, tested on stand-in folders |
| git (fetch, status, clone, commit in the root) and gh by token (`gh api user`) | pass |
| Claude Code's startup under the lock | passes once `cc-socks` is granted. A full turn was not run: a worker's shell has no Claude login |
| Headless slot player (`player_slots.py launch ... -batchmode -nographics -ffSoloQuitAfterSeconds 60`) | pass, clean quit |
| Unity licence seat | pass: the editor reached the running LicenseClient and resolved the entitlement |
| Headless editor (`-batchmode -nographics -quit` on a sandbox project) and its batch player build (`build_player.sh ... linux`) | pass, once `/tmp` is writable: exit 0, licence resolved, no refused write left |

**Limits.**
- A new top-level folder in the root is refused, because rules name the folders that exist when claude starts. A
  folder the daemon adds later is picked up at the next start.
- The agent host and the sandbox editor the daemon starts stay outside the lock.
- `/tmp` is create-only (w5561): a worker cannot write, truncate or link the person's files there, but can still delete
  or rename them within `/tmp` (the sticky bit keeps other users' safe), and `/tmp/.dotnet` stays writable.
- `/dev/shm` stays writable (w5561, measured on biscuit with it closed): Python's `multiprocessing` and
  `shared_memory` fail with PermissionError (POSIX semaphores and shm live only there), and headless Chromium crashes
  ("Creating shared memory in /dev/shm/.org.chromium.Chromium.* failed"). git, npm, uv, cargo (ffu build and tests),
  the slot player and a batch editor passed without it.
- A private `/tmp` or `/dev/shm` per worker needs a mount namespace, refused here like systemd's (`unshare -Urm`:
  "write failed /proc/self/uid_map: Operation not permitted"; bwrap: "Failed to make / slave").
- Refused writes leave no log on a machine without auditd. Find them with `strace -f -Z`.
- Needs Landlock (on in Ubuntu since 22.04). Without it the launcher exits 125 and the agent does not start: leave the
  setting off there.

**Signals and `systemd-run --user` (w5562).** Measured on biscuit before it (w5463): `systemd-run --user` started a
job outside the lock that wrote to the daemon's folder, and the daemon, Unity, the desktop shell and claude were all
signalable from a locked worker. Now:
- `ff-landlock.py` sets `LANDLOCK_SCOPE_SIGNAL` (Landlock ABI 6, Linux 6.12; biscuit has ABI 8): a locked worker signals
  only processes of its own lock, itself and what it started; each worker's launch is a lock of its own, so not another
  worker either. Signal 0 to an outside process answers EPERM, which our liveness checks read as alive.
- `--deny-unix $XDG_RUNTIME_DIR/bus` and `.../systemd` (`writeLockArgs`) refuse `connect()` to the user bus and the
  systemd user manager's sockets with `LANDLOCK_ACCESS_FS_RESOLVE_UNIX`, so `systemd-run --user` and `systemctl --user`
  cannot reach it. That right is **ABI 9 (Linux 7.1)**: on biscuit's 7.0 kernel (ABI 8) the option is a no-op that says
  so on stderr, and the escape stays open until the kernel is 7.1 or newer. (A project's light child daemon with
  `childFenceMode` `on` therefore starts nothing there: docs/multi-project.md §3.2.) seccomp cannot tell one socket path from
  another, and a mount namespace to hide the socket is refused here (Ubuntu's `apparmor_restrict_unprivileged_userns`,
  above). Other pathname sockets stay reachable: the rule grants each sibling of the denied paths and of their parents
  (`/`, `/run`, `/run/user`, `/run/user/<uid>`), like `--except`, so a socket an outside server makes later directly in
  one of those four folders is refused too; sockets the worker's own processes make stay reachable.

### 4.3 Turning a fence off, and why recovery never runs inside one (w5377, 2026-11-24)

lothsahn (w5377): "If we turn on the fences, is there some emergency way we could reinstall the system if things go
wrong?" Yes. A fence wraps only a sandbox agent's claude and what it starts. Everything that repairs a machine runs
outside it: the daemon, the agent host, the in-process FF Factory tools, the machine agent's link and its update job
(`scripts/worker/linkJob.ts`), the installer (`scripts/worker/install.ps1`, `install.sh`, `worker.ts update`) and an
ssh session. A fenced worker breaking cannot stop any of them.

**The one setting per OS** (daemon.json in the daemon's folder; the daemon reads it when it starts):

The fences, not the text guard (`server/guard.ts`, which matches only command text and which a script file gets past), are the
protection; they are write-only today, and what each covers and what is still open is in docs/worker-fence.md, "What protects a
machine, and what does not".

| OS | Fence | On | Off |
|---|---|---|---|
| macOS | Seatbelt (`server/workerFence.ts`, docs/worker-fence.md) | `"workerFence": "seatbelt"` | key absent |
| Linux | Landlock (`machine/writeLock.ts`, 4.2) | `"writeLock": true` (`writeLockExtra` is kept either way) | key absent |
| Windows | Low integrity (4.1) | `"workerIntegrity": "low"` | key absent |

Each fence also closes the daemon's folder, `secrets` and `root.json` to reads, with what workers read there given back
(w5546; docs/worker-fence.md, "Reads"). The same setting turns both halves on and off.

**Off from the portal, nobody at the machine (the normal route).** The orchestrator or ops worker runs
`ops_worker machine_update` with `machine: <id>` and `worker_fence: "off"` (or `"on"`). It goes the machine update's
usual way: over the machine agent's link as `self_update` with the flag (`server/machines.ts` `linkUpdate`), or, when
the link is down, by ssh as `install.ps1 -Update -WorkerFence off` on Windows and `install.sh --update --worker-fence
off` on Mac and Linux (`server/opsWorker.ts` `machineInstall`). Either way `worker.ts update` (`planUpdate`) removes or
sets this OS's key in daemon.json, carries every other key, and restarts the daemon, which starts its next agents
without the fence. An update stops only the daemon: running agents stay in their agent hosts and keep the fence state they started
with (docs/worker-install.md, "An update does not stop running work"); the change holds for every agent started
after it.

**By hand, if the portal cannot reach the machine at all.** From any shell on it (ssh, or a person at the desk):

- Re-run the installer's update with the same flag the portal's ssh route sends: `install.ps1 -Update -WorkerFence off`
  on Windows, `install.sh --update --worker-fence off` on Mac and Linux (worker-install.md says where the install's
  scripts are and how to run them).
- Or delete this OS's key from the daemon's `daemon.json` and restart the daemon's service (the scheduled task on
  Windows, the systemd user unit on Linux, the LaunchAgent on a Mac; the installer made it). On Windows the Low labels
  left on the root's folders need no undoing: they only stop Low processes writing up, and Medium ones are unaffected.

**When the fence fails: it fails closed** (`machine/fenceGate.ts`, w5555; lothsahn: "File it: the fence fails closed,
with a portal alert"). Before the daemon puts its first sandbox agent inside a fence, it runs a no-op inside the same
fence once (`machine/fenceProbe.ts`; Mac: `sandbox-exec -p <profile> /usr/bin/true`; Linux: `python3 ff-landlock.py
<rules> -- /bin/true`; Windows: the Low copy of claude with `--version`, after its folders are labelled, 4.1 "As
built"), in the background at the daemon's start (`Daemon.fenceSetup`). Until w5555 a failed probe ran the agents
unfenced; now, when daemon.json turns this OS's fence on:

- **While the setup runs**, a sandbox agent's start waits for it (the `send` is chained on `FenceGate.decided`) rather
  than starting unfenced or failing.
- **When the probe fails** (a kernel without Landlock, a profile the kernel refuses, python3 missing, a folder that could
  not be labelled, a Low claude that does not run), the daemon logs `worker fence: ...`, `write lock: ...` or `worker
  integrity: ...; sandbox workers are held (w5555)` and `worker fence FAILED (...)`, and refuses every sandbox agent's
  start on that machine with the probe's error (`startRefusal`; `runSpec` throws too, so an agent host restarting a
  session cannot start it unfenced either). Agents already running keep the fence they started in.
- **The portal** gets a `worker_fence` report (sent on the change and on every reconnect's welcome) and keeps it on the
  machine record (`Machine.fence`). On the change to failed it alerts once, naming the machine and the probe's error, to
  the orchestrator and the host's devices (`machines.fenceAlert`, wired in `server/index.ts`), and once more when the
  fence is on or off again. The machine's panel shows a red banner, and placement counts it busy (`worker fence failed:
  <why>` in `busyReasons` and `agentBusyReasons`), so requests go to other machines.
- **To clear it**: fix the cause and restart the daemon (it probes again at every start), or switch the fence off on
  purpose (`ops_worker machine_update worker_fence off`, above). With the key absent the daemon starts workers unfenced,
  as before the fence.

Nothing in the fence code throws out of the daemon's start: a failed fence holds sandbox workers, never the daemon, its
link, its updates or its standing agents. The daemon itself never runs inside a fence, so a fence change cannot stop it
starting.

**Who runs outside the fence on purpose** (w5555 census, 2026-11-25). Only agents with a sandbox (`LaunchSpec.sandbox`)
are fenced, and every worker has one (`server/agents.ts` `machineSandboxSpec`; a worker spec without one throws). The
agents without one stay at the daemon's level (Medium on Windows) and never wait for or are held by the fence. A project's
light child daemon is the exception (w11548): nothing runs outside the fence there, standing agents included, and
`worker_fence off` does not turn it off ([multi-project.md](multi-project.md) §3.2).

| Agent | Where | Why it stays outside |
|---|---|---|
| Standing agents | worker machines, `<app_dir>/agents/<id>` (`server/standing.ts`) | they keep watch over the machine and its tools; a held fence must not stop them |
| The ops worker | the portal's VM, `/srv/fff-ops/scratch` (`server/opsWorker.ts`) | it repairs machines (the emergency route above), so it must run when a fence is broken |
| Orchestrators (the dispatcher, each person's) | the portal's VM | they run no worker code and write no worker root |
| The bug-thread ack judge | the portal's VM (`server/bugThreads.ts`) | no tools |

**What a code rollback does not undo.** The link update rolls back the code when a new daemon does not come up
(`linkJob.ts` `putBack`), but it does not revert daemon.json. That is intended: a bad fence does not stop the daemon
(it fails closed above, holding only sandbox workers), so a daemon that fails after an update failed for another reason, and the fence setting stays
as the update set it.

### 4.4 Per-slot caches and the players broker (w5615, stage 2 of w5544)

lothsahn approved stages 1-3 of the per-slot isolation design (r384, w5544): "per-slot repos, read-only shared caches and
tools, Mac/Linux per-slot fences". This is stage 2. One daemon.json setting, `sharedLock` (`ops_worker` `machine_update`
`shared_lock`: `off`, `warn`, `on`; off when unset; decided once per daemon process, machine/slotCaches.ts):

- **Each sandbox gets its own clones of the tool caches** at `<root>/cache/slots/<sandbox>/<tool>` for uv, pip, npm, nuget,
  upm, dotnet and ms-playwright (`SLOT_CACHE_TOOLS`). The daemon makes them from the shared seed `<root>/cache/<tool>` with
  `server/proc.ts` `copyTree`: an APFS clone (`cp -c`) on a Mac, `cp --reflink=auto` on Linux (a full copy where the disk has
  no reflink), the Windows copy engine on a Dev Drive (block clone on ReFS). A clone is made only while its sandbox is idle
  (no live agent, no editor), one sandbox per 10-minute tick, under `.ff-new-<tool>` and renamed into place; the marker
  `.ff-slot-cache.json` is written last. A clone older than a day is merged back into the seed and made again.
- **A clone counts cache by cache** (w6284): the marker lists the caches whose clone was made, and a sandbox whose marker
  lacks one, or whose folder for one is gone, is completed at a later tick (`missingSlotCaches`): the caches it lacks are
  cloned, the ones there kept, and the line says which (`completed ... made uv, npm; already there: ...`). A clone with a
  failed cache, or whose clone threw before any cache (a junction at its folder), is tried again after an hour, or at once
  when the Windows daemon makes its Low node copies (`retryNow`, kept for one more pass when a tick is running): on
  LothDesktop the start's first tick ran before them and slot1's uv, npm, upm and dotnet copies failed with "no Low node
  copy". The `With "on" it would stay off` list names each sandbox's missing caches too (`sandbox slot1 lacks 4 of its 7
  cache clones (...)`), so "on" holds off until every cache of every sandbox is cloned.
- **Upkeep: the caches stay bounded** (w8088, lothsahn: "keep usage reasonable on all OSes"). Before w8088 nothing removed
  a clone: on 2026-12-04 LothDesktop's `cache/slots` held 55 folders, 298 GB by file sizes in 5.9M files, 29 of them (135
  GB) for light agent folders long gone. The 10-minute tick now also does the following, on every OS (`SlotCaches.tick`):
  - *Gone sandboxes* (`pruneGone`): a folder under `cache/slots` goes when all of these hold:
    - the pool no longer lists its name, in a list read just before (names compared without case);
    - no sandbox of that id is on disk (its light folder, its pool record's path, or `<sandbox root>/<id>`; review w8126:
      `light.list()` answers `[]` when it cannot read, and a damaged `sandboxes.json` lists nothing);
    - nothing in it two levels down changed for 24 h (`GONE_MS`).

    Right after those checks it is renamed to `.ff-gone-<id>-<t>`, so a sandbox of that id made later never gets it. Its
    new entries are then merged back into the seeds from there, and it is removed. Nothing goes when the pool's answer is
    empty or failed, when a folder is a link or junction, or when `cache/slots` is one. A tick spends at most 5 minutes on
    this. A failed remove is tried again in an hour. This also runs with `sharedLock` off, where it is all the tick does,
    so a machine that used warn or on is still cleaned up.
    - It runs in a lane of its own, beside the clones' lane (clones, refreshes, a light folder's clone, the uv prunes and
      the seeds' bound), so neither waits for the other. On LothDesktop on 2026-12-04 the tick after a restart held the
      one lane for over 70 minutes, writing and logging nothing, and no gone folder went meanwhile.
    - A clones' lane still running an hour after it started is logged hourly with the step it is at ("the clones' lane
      has run 65 min ..., at agent12: copying the uv seed"). The daemon's removes in slot folders stop after 30 minutes
      per `rd` or `rm` call, as its copies do (on Windows a remove may run `rd` twice, by the plain path and then the
      `\\?\` one). A leftover `.ff-gone-` folder whose remove fails or runs out of time waits an hour and is named in the
      log line, and leftovers go after the gone sandboxes, so one never stops the rest.
  - *Dead slot caches* (`pruneDead`, w8594, lothsahn: "why did they not get cleaned up by the daemon automatically?"). The
    gone rule never takes a light folder's cache: a light folder stays listed (idle) until it is deleted, and its id is
    reused. On 2026-12-06 w8581 freed about 19 GB of V: on LothDesktop by hand from 18 such caches (2.6 to 13.8 GB each).
    In the same gone lane, a folder under `cache/slots` is dead when all of these hold:
    - its sandbox is a light folder (`agentN`) the pool lists as idle, or a light folder the pool no longer lists, not on
      disk, whose folder is younger than `GONE_MS` (older ones are the gone rule's);
    - the daemon has its welcome and the ledger's owners, and no session of the ledger with a request not closed works in
      that sandbox (this covers a stopped worker after a daemon restart). No entry of that sandbox runs (its process or agent
      host) or is waited for (`resumable`). An agent host whose sandbox the daemon does not know counts every sandbox in use,
      and so does a check that throws;
    - it is a plain folder, not a link, its uv clone is not being pruned, and the clones' lane is not making or refreshing it;
    - nothing in it two levels down changed for 2 h (`DEAD_MS`).

    Game sandboxes (`slotN`) are never judged, so their warm caches stay. daemon.json `deadSlotCacheMode` sets what
    happens, and takes effect at the daemon's next start (its start line says the mode; from the portal: `ops_worker
    machine_update` with `dead_slot_cache: "off"|"warn"|"on"`, w8623):
    - `"warn"` logs each dead cache once per daemon start (and again when it changes), with its size measured
      off the daemon's loop and outside the gone lane (warn removes nothing), and lists it in the
      cleanup facts (`deadSlotCaches`). `ff-leftovers` shows it as a KEEP row of kind `slot-cache` saying it is dead and
      that the daemon would remove it under `"on"`. It is never a DELETE row: a worker's plain delete has no merge-back and
      no last check, and under warn it would enforce the rule.
    - `"on"` (the default since w9594) also removes it, as the gone rule does: the in-use check runs again just before the rename, then the folder is
      renamed, merged back and removed (a light folder made again under that id meanwhile keeps it). Under `"on"` the clones' pass neither refreshes an idle light folder's cache nor
      clones one for an idle light folder with no cache folder (otherwise it would be made only to be removed again 2 h
      later). A worker that starts there makes the folder busy, so it gets a clone at the clones' next pass, and its tools
      fill a cold cache until then. A newly made light folder is cloned at once (`ensure()`).
      Under `sharedLock` `"on"` (w8623, review of the enforce) it removes only the caches of light folders that are gone;
      an idle light folder the pool still lists keeps its cache, said once as `slot caches: on, kept warn-only: ...`. A
      worker resumed in its old light folder is started with no create op, so no `ensure()`, and `slotCacheEnv` points it
      at the missing clones: it would run on cold caches until the clones' next pass reached that folder.
    - `"off"` is the way back: nothing is judged or listed, as before w8594.

  - *Idle light folders' caches under the FFU floor* (w10379, `idleSlotCacheFloorMode`): the caches `sharedLock` `"on"` keeps
    above are, on a disk with no block clones, full copies: 34 of them held 96.6 GB on biscuit (ext4, 2026-12-23), all of it
    freed by deleting them. While the drive is under the FFU floor (30 GB) a clean-up pass takes them one at a time, the
    longest untouched first, until the floor is met. Only a light folder's, idle, untouched for 2 h, whose worker neither
    runs, starts nor has an open request, and looked at again right before it goes.
    - The way back: a worker started in such a folder gets its clones before it starts (`ensureStart`), on a short disk too;
      only a critical disk, or one with no room for a full copy, starts it on a cold cache.
    - `"warn"` (the default) logs what would go, in order, once per change (`warn-only, would remove idle light folders'
      caches`); `"on"` removes; `"off"` does neither. It never does more than `ffuFloorMode`.
    - Disks with block clones are left alone, since a clone shares its blocks with the seed: Windows and macOS always (Node
      cannot probe a clone there), Linux where a probe copy shows one (btrfs, xfs). Two removals in a row that free under
      256 MB end the trimming for 24 h, which also covers a cache folder on another drive. Measured 2026-12-23: 42 caches,
      153.6 GB by size, freed 0.6 GB on m5 (APFS); 27 caches and the seeds, 174 GB by size, hold 17 GB on beast (ReFS).
  - *What goes back to the uv seed* (w10379): uv unpacks a wheel under a random id, so every slot has its own copy of the
    same wheel, and only the pointer in `wheels-v<N>` says which one counts. A merge takes an archive only with a pointer the
    seed lacks. Before, each slot's copy went back as well, unnamed, and into every clone made from that seed until the next
    prune: 158 of the 315 archives in beast's agent11 (6.6 of 7.8 GB) had no pointer, and biscuit's agent6 held the same
    wheels 3 to 5 times. On macOS and Linux the pointer is a symlink, which is never merged, so no archive goes back there.
    uv's download record beside a pointer (`.http`, `.rev`) goes back only when the seed has the archive.
  - *The seed's prune and the clones' lane* (w10379): on Windows under `"on"` the daemon makes `cache/uv` anew once per
    process, inside the clones' lane. That is now asked for before the lane is taken (`seedReady`). Asked for from inside it,
    by the prune before a clone, the two waited on each other for 35 minutes and the seed was cloned unpruned (`could not be
    made anew ... the slot caches' clones lane was still taken`, about 14 times in a day on beast).
  - *Clones on a disk with no block clones* (w9062): on Linux ext4 (biscuit) `cp -a --reflink=auto` makes a full copy, so
    15 light folders' clones took 86 GB, about 8 GB each, most of it the seed's uv. Four things bound that:
    - **Hard links for content-addressed entries.** On Linux, when a probe copy with `COPYFILE_FICLONE_FORCE` in the slot
      folder fails (ext4: EOPNOTSUPP), the clone hard-links (`cp -al`) only the entries a tool replaces by rename and never
      writes in place: uv's `archive-v<N>`, npm's `_cacache/content-v<N>` and Playwright's browser revisions. The rest
      (uv's wheel pointers and indexes, cacache's `index-v5`, which it appends to in place, Playwright's `.links`, all of
      cargo and the Unity package cache) is copied as before. The marker lists the linked tools (`linked`) and the clone
      line ends `hard-linked the seed's content-addressed entries of ...`. A link `cp` refuses is copied instead and named.
      Residual: uv itself hard-links archive files into a project's `.venv` on Linux (its default `link-mode`), so a
      program that edits an installed file in place, instead of reinstalling, would change the seed's copy and every
      linked slot's. uv's own cache has this property on any machine with one shared cache; a reinstall replaces the file.
    - **Never under `sharedLock` `"on"`**, nor in a run where a new sandbox holds an asked "on" to "warn" (w11579). Its fence (lockIn.ts) requires the seed's files to have one link each, since a
      link is a way in. Under `"on"` a linked tool counts as missing: `sharedLockBlockers` names the folder, and the
      clones' pass remakes it as a copy once the sandbox is idle. daemon.json `slotCacheLinks: "off"` turns linking off
      everywhere (default on; Linux only).
    - **Under `"on"`, symlinks into the seed instead** (w11605): every light folder's full copy cost 2.40 GB on biscuit. The
      seed is read-only to workers there, and a write through a symlink is a write to the seed's own path, so the lock
      refuses it (a hard link would be a second, writable name). `SlotCacheTool.symlink` names the folders whose files the
      clone links (GNU `cp -Rs`, with a worker's rights); the folders themselves are the slot's own, so a tool adds, replaces
      and deletes files there as in a copy, and what it adds goes back to the seed at the daily refresh (a link never does).

      | Cache | In the clone |
      | --- | --- |
      | npm | `_cacache/content-v<N>` symlinked; `index-v5` (appended to in place) copied |
      | Playwright | the folders inside each browser revision symlinked; its marker files, which Playwright writes again, and `.links` copied |
      | cargo | `registry/cache` (the `.crate` files) symlinked; `registry/src` and `git/checkouts` left out, since cargo unpacks them again, offline; the index and `git/db` copied |
      | uv, pip, NuGet, UPM, .NET | copied: next to nothing in a Linux seed (uv's archives never go back there) |

      The marker lists these tools as `symlinked`; such a clone is a whole one. A link whose seed file is gone reads as a
      missing file: npm fetches it again; for cargo and Playwright nothing removes a seed's entries, so whoever empties one
      by hand has the clones made again. While the lock is lowered to `"warn"` or `"off"` later, the links lead to seeds
      workers may write, as the hard links above do. A full copy made before this becomes links at its next refresh or when
      its folder is made again. Disks with block clones (macOS, a Windows Dev Drive, Btrfs, XFS) keep them; on Windows a file
      symlink needs a privilege Low workers lack. `slotCacheLinks: "off"` turns this off too.
    - **The uv seed is pruned before it is cloned** (`UvCachePruner.fresh`, unless a prune ran in the last 6 h), so its
      garbage (6.1 GB freed on biscuit at one prune) is never copied into a new clone.
    - **No clone while the disk is short of space.** While the pool's disk state is not `ok`, or the last clean-up pass
      ended below its soft threshold, the clones' pass and `ensure()` make and refresh nothing (said once when it starts
      and once when it ends); tools run on cold caches meanwhile.
    - **Lazy clones under `sharedLock` `"warn"`** too: an idle light folder with no cache folder waits for `ensure()` or its
      first worker, as it already did under `deadSlotCacheMode` `"on"`.
  - *An idle listed slot's uv clone* (`pruneUvClones`): each environment a slot builds unpacks wheels into `archive-v0`
    (slot4's held 8.5 GB in 214k files a day after its clone, against the 2.4 GB seed).
    - Once a day per slot, counted from its clone or its last prune, while the sandbox is idle (no agent, editor or
      build), the daemon runs `uv --no-config cache prune` on it, one slot at a time and in the background, with the
      rights of the workers who write it (a Low copy of uv on Windows, refused when none can be made; their fence on macOS,
      their write lock on Linux; w8101, r422 finding 6).
    - uv waits while another uv process uses that cache. It removes entries that no wheel pointer names, and its cached
      environments (uvx, `uv run --with`, scripts).
    - The next run rebuilds those environments from the kept wheels, with no download. A project's own `.venv` is not in
      the cache and stays.
    - Measured on agent18's clone: 98,766 files (3.1 GiB) of 4.0 GB went in 24 s.
    - The time of a slot's last prune is kept in `.ff-uv-pruned` in its slot folder, so a daemon restart does not prune
      again (w8144). Neither a refresh nor a light folder's clone runs on a slot while its prune does.
    - A failed prune is tried again in an hour.
  - *The seeds* (`boundSeeds`, daily): pip, npm, nuget and upm (`bound: "entries"`) stay under 5 GB each
    (`SEED_CAP_BYTES`). Above that, a seed's oldest entries go, oldest first by when they were last written in a slot
    (the copy keeps file times), down to 80% of the cap. An entry younger than 30 days never goes, and a missing entry is only downloaded again. Playwright's browsers
    (`"warn"`) are only reported over the cap, because a missing browser needs `playwright install` rather than a download.
    uv's seed has its own daily `uv cache prune` (`UvCachePruner`). cargo's seed never grows (w5616). Measured on
    2026-12-04: uv 2.4 GB, ms-playwright 0.9, npm 0.8, cargo 0.8, upm 0.05.
  - A live slot's other clones are bounded by the daily refresh above, which replaces them with the seed's when the
    sandbox is idle.
- **Every copy runs with a worker's rights, never the daemon's** (machine/workerCopy.ts, review w6212 B1): a worker can
  plant a link or junction in its build or its cache clone, and `cp -R`, `cp -a` and Copy-Item would follow or keep it with
  the daemon's reads (Copy-Item follows a junction: measured on BEAST by the reviewer). So the copy runs inside the workers'
  Seatbelt profile with its read rules on (macOS), under ff-landlock.py with the write lock and its read half (Linux), or in
  the Low node with a walk that never enters a link (Windows; with no Low node it refuses rather than copy at Medium). A
  cache copy keeps a link as a link (uv's cache holds 98 symlinks, measured on m5); a player copy refuses one before and
  after (a built player holds none: measured on m5's `players/slot1-0`).
- **No write through a link** (w6212 B2): before it writes or deletes in `players/<slot>`, `cache/slots/<sandbox>` or a
  seed folder, the daemon checks the folder is a plain folder at its own path (`plainDirAt`), makes missing folders one level
  at a time below checked ones, and writes files by a fresh name and a rename (`writeFileSafe`), never through a link at the
  name. A link is what lstat or the entry's Dirent in its parent says is one, and a real path is
  `realpathSync.native`'s: a `mklink /J` junction made in a worker session stores `\??\Global\F:\...`, which lstat and the JS
  realpath miss (review w6247, measured on BEAST at Low); `machine/workerCopyJunction.test.ts` makes one on Windows.
- **Merge-back** copies what the slot downloaded and the seed lacks (uv `archive-v*` entries and wheels, pip wheels, npm
  `_cacache`, nuget package folders with `.nupkg.metadata`, upm files, finished Playwright browsers) into the seed through a
  `.ff-merge` stage beside the clone and a rename (a folder) or a hard link then unlink (a file, which fails rather than
  replace one, w6212 L3). It never replaces a seed entry, leaves an entry touched in the last minute, and drops a file that
  is no longer a single plain file after the copy. Under `on` merge-back stays a path from one slot's downloads into every
  slot's seed (w6212 M3), on purpose: lothsahn, asked whether `on` should share only what it can check, answered "Keep
  sharing everything daily, as warn mode does now." What `on` adds there is that the moved entry is the daemon's from then
  on (`lockIn`, below), so a worker can no longer change a seed entry after it was shared.
- **The env**: every sandbox agent (machine/daemon.ts `runSpec`) and editor (machine/sandboxes.ts `sandboxEditorEnv`) gets
  `UV_CACHE_DIR`, `PIP_CACHE_DIR`, `npm_config_cache`, `NUGET_PACKAGES`, `UPM_CACHE_ROOT`, `DOTNET_CLI_HOME` and
  `PLAYWRIGHT_BROWSERS_PATH` pointing at its clones (under `warn` only once a tool's clone is made; under `on` always), its
  own `FF_DETERMINISM_AUDIT_DIR` (`cache/slots/<sandbox>/determinism-audit`), and `FF_PLAYER_BROKER=1`.
- uv can't use the read-only seed as `UV_CACHE_DIR`; use the slot clone. (uv opens its 0-byte cache marker files, such as
  `sdists-v9/.git`, for writing on every start, so it exits 2 with "Operation not permitted", `--offline` too. Measured on
  macOS Seatbelt with the lock on, uv 0.11.27, w6424 on m5, 2026-11-27: the slot clone ran warm at 0.070 s min; Windows not
  checked.)
- **After a sharedLock switch** (w6287): the switch restarts the daemon, and the new daemon adopts the running agent hosts
  (w605). A host keeps the environment it started with, so an agent adopted across the switch keeps the old mode's cache
  paths and `FF_PLAYER_BROKER` until its next host start (a stop, the idle reap after an hour, a code update's restart);
  agents started after the switch get the new mode at once. Seen on LothDesktop (w6213, 2026-11-27): after off -> warn at
  03:49:16Z, 12 hosts were adopted, and worker 95c5d71d (slot2) still had `FF_PLAYER_BROKER` unset and `UV_CACHE_DIR` /
  `npm_config_cache` on the shared `V:\ffw\cache` at 03:53Z. `machine_update shared_lock` says so in its reply.
  Each host records a hash of the variables the switch decides (`lockenv.sha` in its host folder, machine/agentHost.ts
  `lockEnvOf`; Daemon `lockEnvFor`: the slot clones, the audit folder and `FF_PLAYER_BROKER`, none when off). When an
  adopted agent is idle and its hash differs from what the daemon gives now, daemon.json `hostRestage` decides:
  - `warn` (the default; lothsahn's lockout rule): one daemon log line per host, `agent host <id>: its agent host started on
    another shared-lock environment ... hostRestage warn: it keeps the old cache paths and FF_PLAYER_BROKER until its next
    host start`. Nothing is stopped.
  - `on`: the daemon sends its host a `restage` command. The host ends its agent only if it is idle when it reads the command:
    a message read before it has started a turn, and then the restage is skipped and asked again at that turn's end. A turn is
    never cut. The next message starts a new host on the new environment, in the same conversation (the path the idle reap
    takes). A host from before w6287 has no `lockenv.sha` and is left alone (a code update restarts it anyway).
  - Not covered: a Unity editor running across the switch keeps its old environment until it is started again, and so does
    a CI runner's job (neither is ever restarted mid-run).
  - Setting it (w6305): `ops_worker machine_update host_restage warn|on` writes daemon.json `hostRestage` with nobody at
    the machine, over the daemon link or the installer (`--host-restage`, `-HostRestage`), and the update restarts the
    daemon with it. `host_restage warn` is the way back. A sharedLock switch and `host_restage on` can be sent in the
    same update. The hash also changes, with no switch, when a slot's cache clone is made after its host started (under
    `warn`, `slotCacheEnv` names a clone only once it exists); `on` then restages that agent once, which picks up the clone.
    Turning it on, by default or per machine, is a separate change with its own independent review and a person's go,
    after the warn lines of a real switch were read and named exactly the adopted hosts.
- **Long runs** (w6367, daemon.json `longRuns` off|warn|on, default warn): the daemon starts a sanctioned long run (the
  nightly) for a sandbox worker outside that worker's agent host, so a host swap or a stopped claude no longer ends it.
  [worker-fence.md](worker-fence.md) "Long runs the daemon starts for a worker" covers the design and the fence it keeps.
  To set it, send `ops_worker machine_update long_runs off|warn|on` over the daemon link, or use the installer
  (`--long-runs`, `-LongRuns`); the update restarts the daemon with it. `warn` and `off` are the way back, since the game's
  client then starts the run itself as before. Turning it on is a separate change with its own independent review.
- **Mailboxes per slot**: the procs broker (machine/procsBroker.ts) reads `unity-slots/procs/<sandbox>/` and the shared
  mailbox, answering each ask in the folder it came from; `ff-leftovers` writes into its own sandbox's folder. The unity-slots
  queue itself needs no per-slot folder: it already goes through the daemon's RPC into the daemon's own folder (w5545).
  w5616: the two other shared folders have their own routes. Each worker's zsh writes `unity-slots/shell-groups/<sandbox>/<session>.tsv`
  when the daemon made that folder (`shellGroupsSlotDir`; else the top folder as before), and `readShellGroups` reads the top
  folder and every sandbox folder. `unity-slot run --detach` keeps its job files in the session's own temp folder
  (`<TMPDIR>/unity-slot-jobs` when `TMPDIR` is `ffa-<session>`), else in `unity-slots/jobs`; `unity-slot wait` looks in both.
- **The players broker** (machine/playersBroker.ts, machine/playersLaunch.ts): RPC calls `players/install` {player, sha,
  peer}, `players/launch` {peer, args, config, share}, `players/release` {lease} and `players/status`. The daemon copies the build
  into the caller's own `players/<sandbox>-<peer>/player` (a clone, never a hard link, so the slot's files are not the
  worker's), writes `slot.json` as `player_slots.py` does, and starts the player itself: in the player write fence on Linux and
  macOS (machine/playerFence.ts), through the Low node copy on Windows (never at the daemon's Medium), with no credential in
  its environment. The slot comes from the caller's token, never the body. The source must be in the caller's sandbox, its
  own temp folder (`<tempDir>/ffa-<session>`, not all of `<root>/tmp`: w6212 M1), `<root>/nightly` or the `player/`
  folder of a ready player-cache entry (`<player cache>/<sha>-<os>[-burstN]/player`, build-manifest.json status ok; w6286),
  and a `-logFile` folder the player may write must be in that own temp folder. The player cache is worker-written (build_player.sh
  runs in workers), as nightly is, so it is no more trusted than them: the copy runs with the worker's rights and refuses
  links (machine/workerCopy.ts), into the caller's own slot only, so a file planted there reaches only a worker that chose
  that entry, as running it from the cache would. A launch onto a slot whose player still runs is refused (w6212 L1), unless it asks to share the slot (`share: true`, w7116): then a second player starts beside it when every player running there is the caller's own session's, neither it nor the running one has an automation config, and the slot runs fewer than `MAX_SHARED_PLAYERS` (2). lab.py asks for it for a three-peer scenario's second client, so host, a and b run from slotK-0, slotK-1 and slotK-1 as they did before the broker (w577), under the existing per-exe firewall rules; a caller that sends no `share` gets L1 as before.
- **No player slot for a light folder on Windows** (w6348): a light agent folder (`agentN`, machine/lightFolders.ts) asks
  for `players/agentN-<peer>`, but Windows Firewall rules name one exact program path and the worker install's firewall step
  (scripts/worker/firewall.ps1) makes them only for `slotK-0`/`slotK-1`, so `player_slots.py` refuses to start a player
  there (no inbound rule; seen on LothDesktop in w6294). Light folder ids run to agent999 as agents start, so no fixed rule
  list covers them, and a new rule per folder would need an elevated step per agent start. So on Windows `players/install`
  and `players/launch` refuse a light folder up front (409, "... is a light agent folder ... Run the player from a game
  sandbox"); `players/status` and `players/release` still answer. Linux and macOS have no per-path rule and go on (biscuit's
  `agent1-0` ran five broker launches in w6294).
- **What `warn` watches**: the seeds, `players`, `seed` and `tools` (`sharedLockedFolders`), each folder and its first level
  (not recursive), one daemon log line per entry an hour: `shared lock (warn): <path> changed and the daemon did not write it`.
- **What `on` adds** (the enforce PR, w5615): the seeds `cache/uv`, `pip`, `npm`, `nuget/packages`, `upm`, `dotnet`,
  `ms-playwright`, then `players`, `seed` and `tools/node`, `low` and `unity-low` (and, w7864, `cache/sccache-ports`, the port registry the daemons write, and `tools/sccache-0.20.1`) become read-only to sandbox workers
  (machine/sharedLockPaths.ts `sharedLockRel`, one list for the three fences). `on` with a sandbox that lacks a clone holds
  to `warn` for that daemon run and logs why (`sharedLockBlockers`); every check below reads the effective mode.
  - **Windows** (machine/lowIntegrity.ts `lowTargets`, `sharedLockLabels`): each locked folder gets a Medium No-Write-Up
    label, all of it (a file a Low worker made carries an explicit Low label of its own, which a folder's label never
    reaches). The walk is server/transcriptLabels.ts `labelTree`, folder by folder, never `icacls /T`: `/T` follows
    junctions, with or without `/L` (review w6355 H1, measured), so a junction a worker planted in a seed before `on`
    would get its target relabelled. `labelTree` skips every link, labels a folder Medium before it reads its entries (no
    worker can add one meanwhile), and the daemon log counts the links it skipped (`worker integrity: WARNING: <path>
    holds N links ... skipped`). Never an ACE (w5599). A folder on the way (`cache`,
    `cache/nuget`) is kept Medium too, with each of its other children Low on its own: in a Low `cache` a worker holds
    FILE_DELETE_CHILD and could rename `cache/uv` aside and write it there. A Medium `cache` also means a worker can no
    longer make a new child of it, so the daemon makes the ones workers use (`WORKER_CACHE_CHILDREN`: slots, uv-tools,
    uv-bin, asset-store, determinism-audit, xdg) at each start before it labels (`makeSharedLockDirs`). `tools`
    already ran this way (w5717). `off` and `warn` label the locked folders Low again, whole, with the same walk, and
    `cache` and `cache/nuget` alone: workers write the rest of `cache` (`cache/slots`), and a walk of it could meet a
    junction they planted (review w6355 H1). Nothing is labelled through a link (review w6362): a folder on the way or a
    locked one that is a junction or symlink, or sits under one (a worker could plant `cache\nuget` as a junction to the
    daemon's folder under off or warn), is left out of every list, Low and Medium, and so is a link among `cache`'s
    children. The walk reads each folder again after labelling it and never walks one that turned into a link (the root
    too: its parent may be Low). Under `on`, a link the walk finds inside a locked folder is removed (fsLink.ts
    `removeLink`, the link only, never its target; the log says `worker integrity: removed link <path> from the locked
    <seed>`): its folder is Medium by then, so it stays gone. `makeSharedLockDirs` makes one folder at a time and stops at a
    link, read again after each folder it makes. Under off the locked folders go back to Low before the folders on the way,
    deepest first (review w6374): a Low `cache` over a still-Medium `cache\uv` would let a worker rename the seed aside and
    plant a junction before the walk reaches it. The walk reads its root again after its first icacls call, in both
    directions, and `cache\nuget` is read again after it is listed. A locked folder or one on the way that is already a
    link holds "on" off (`sharedLockBlockers` names it: remove the link and restart the daemon), and no slot clone copies
    from a seed that is, or lies below, a link. Under "on" `cache` and `cache\nuget` turn Medium before any child of
    theirs goes Low, from the top (review w6377): while `cache` is Low a worker can move `cache\slots` aside and plant a
    junction to the daemon's folder in its place. Each path inside them is read for a link just before icacls labels it,
    and one that is a link is left alone with a WARNING (not a failure, which would turn the fence off). One that cannot
    turn Medium first leaves its children as they are that pass. Under off a folder on the way stays Medium while a locked
    folder inside it could not be labelled Low, so the next pass walks that one under a Medium parent. A name ending in a
    dot or a space (review w6380, w6437: fsLink.ts `isTrickName`) is never handed to icacls: Windows opens `cache\evil.` as
    `cache\evil`, perhaps a junction beside it, while Node lists `evil.` as a plain folder and every link check passes.
    labelLow skips any path holding such a name with `worker integrity: WARNING: "<path>" has a name ending in a dot or a
    space, skipped` (not a failure, as for a link); the walk (transcriptLabels.ts `labelTree`) skips such an entry, never
    labels its folder with `<dir>\*` (which would open it too), and refuses such a root; the transcript lock skips such
    project folders and entries with one WARNING. The skipped folder keeps what it inherits; only a `\\?\` path reaches it.
    A Windows device name counts as one too (review w6452 M1: NUL, CON, PRN, AUX, COM0-9, LPT0-9, COM and LPT with a
    superscript 1-3, CONIN$, CONOUT$, any case, with or without an extension): icacls on `<dir>\NUL`, or `<dir>\*` with a
    NUL in it, fails with exit 87, which failed the whole pass under on and off alike, so a worker could hold every worker
    with one file; skipped, the way back to off still recovers (tested with a fake icacls that fails as the real one).
    Every walk that skips one says it: the spawner's, a pin taken back to Medium, the lock and the unlock (review w6452 L3).
    lockIn (machine/lockIn.ts `firstUnplain`) counts such a name in a moved-in entry as bad: labelTree would skip it, so it
    would keep the worker's own Low label; the entry is removed and said (review w6452 M2). `rd /s /q` answers 0 and leaves
    `x.`, `y ` and NUL in place with all that is in them (measured on LothDesktop), so proc.ts `removeTree`, which lockIn
    and every other folder delete use, looks again after rd and goes again by the folder's `\\?\` path, which removes them
    too, and a junction in them without its target (measured); a folder whose own name is such a name goes by its `\\?\`
    path at once, since its plain path names another folder (`pkg.` is `pkg`). A folder still there after that is a failed
    remove, with a line saying so (w6462).
  - **Linux** (machine/writeLock.ts `writeLockArgs`): `players` and `seed` leave the write set, and `cache`, `cache/nuget`
    and `tools` are opened child by child (`--rw-children DIR --except NAME`: ff-landlock.py lists DIR at start, so a child
    made later is not writable until the agent's next start; hence `makeSharedLockDirs` there too, before the args are
    built, review w6355 M2). A `--rw-children` folder that is, or sits under, a symlink opens none of its children, a
    symlink child is not granted, and each child is opened `O_NOFOLLOW` (review w6362: the write rule would otherwise land
    on the link's target). The folder is listed through an `O_DIRECTORY|O_NOFOLLOW` descriptor, and that descriptor and
    each child's must have landed at the path asked for (`/proc/self/fd`), so a folder above swapped for a symlink in
    between opens nothing (review w6374). The path asked for is the worker root's real path plus the rest, so a root that
    sits under a symlinked folder (a symlinked home) still opens its children (review w6377). `/tmp/.dotnet` is granted
    with `--rw-nofollow` (w6437): /tmp is everyone's, so a process outside the fence may make it a symlink first, and a
    plain `--rw` follows one. Trailing dots and spaces are plain names on Linux and macOS (no equivalent trick).
  - **macOS** (server/workerFence.ts `fenceFor` `sharedLocked`): a `(deny file-write* (subpath ...))` per locked path in
    the read-only block, after the root's allow (later Seatbelt rules win), and a `(deny file-write* (literal ...))` on
    each folder on the way (`cache`, `cache/nuget`, `tools`; `sharedLockParents`), so a rename or removal of one is
    refused while its other children stay writable. That Seatbelt would refuse a parent's rename as a write to the paths
    under it was never measured (review w6362), so it is not relied on. Measured by the live macOS leg in
    server/sharedLock.test.ts, which runs only on a Mac (no macOS CI runner runs it).
  - **What the daemon moves in** (machine/lockIn.ts): a merge-back entry and a broker install are copied with a worker's
    rights into a folder workers write, so the moved entry is the worker's until `lockIn` has run on it. First, on every
    OS, every entry must be a plain folder or a file with one name (a symlink, a junction or a hard link the worker
    planted would leave it a way in); then on Windows it is labelled Medium with `labelTree` (never `/T`, review w6355
    M1) and checked again; otherwise the whole entry is removed again and
    the daemon log says `shared lock: removed <path> again: ... (w5615)`. Under `on` the broker copies into
    `cache/slots/<sandbox>/.ff-player-<pid>-<t>`, moves it to `players/<slot>/player` and locks it; a refused lock answers
    500 and leaves no build. A launch checks the slot again (`players/launch` refuses a file with a second name, 409).
  - **Residuals**, each known and left:
    - a write handle a worker opened on a stage file before the move and keeps open still writes it (the label and the
      denies are checked at open). A seed entry is used by the next agents only, and every merge-back entry has sat
      untouched for a minute first.
    - macOS: whether Seatbelt's deny holds for a hard link a worker makes from a folder it writes to a seed file is not
      settled by reasoning; it is a proof leg on a Mac (a link made before `lockIn` is caught there on every OS).
    - The game writes `.ff-local-automation-status.json` into its exe folder (LocalMultiplayerAutomationSessionConfig.cs,
      a temp file and File.Replace). In a Medium player folder the Low player cannot, so it warns and runs on. No broker
      caller reads it (run_cross_platform_peer.py only leaves it out of its hash); a caller that needs it would read it
      from a folder the player writes, a game change.
    - `ff-leftovers remove-slot` on `players/` is refused under `on`; the daemon's broker owns those slots.
    - timed runs (machine/timedRunner.ts) are unaffected: the daemon fills `players/` itself, and a worker's leg builds
      into `timing/builds`.
- **Idle for a refresh** (w6212 L4): a sandbox counts as idle with no live agent, no editor and nothing else holding its
  tree, as `switch_branch` judges it (`switchHold`: a `unity-slot run` holding slots for it, a batchmode Unity with its
  project open, a night running in it). The holds are read once per tick (`idleForRefresh`, machine/slotCaches.ts); a read
  that fails or takes over 90 s counts every sandbox busy (review w6281), and a tick whose sandbox list takes over 120 s
  gives up until the next one, so a hung read never stops later refreshes. Idle is asked again right before each cache is
  swapped (w11580): the copy takes minutes on a disk without block clones, and a worker of this daemon or of a project's
  that started, or is starting, meanwhile keeps the cache it has; the copy is dropped. A first clone is made idle or not (its folder is
  renamed in and named only in the next run's environment).
- **Light agent folders get their clones too** (w6393): `agent1`, `agent2`, ... are in the tick's list beside the game
  sandboxes, and a light folder's create makes its clones before it answers (`SlotCaches.ensure`, `lightClones` in
  machine/daemon.ts), waiting up to 45 s, below the portal's 60 s for the create. Its worker starts as soon as the create
  answers, and under "on" its env names the slot folder from that first run, so a clone left to a later tick found the
  worker's own cold cache there and kept it: on LothDesktop `agent5` ran with a 19 MB uv cache built from scratch beside the
  1005 MB seed (w6393, measured). A cache folder already there when the create comes (a deleted folder's id made again) is
  merged back and replaced, as an idle refresh does. A clone that takes longer than the wait goes on in the background.
- **Left shared and writable**: `cache/uv-tools`, `cache/uv-bin` and `cache/xdg`. `cache/cargo` is a seed since w5616: each
  slot's CARGO_HOME is its own clone, never merged back (below, and `docs/worker-fence.md`, "Cargo home").
- **Way back**: `shared_lock off` and the daemon restart the update makes (the link job and installer run outside every fence,
  4.3). The clones stay on disk, unused; the env goes back to the shared caches at each agent's next host start (see "After a
  sharedLock switch" above).
- **Measured (m5, 2026-11-26)**: `uv run --with pillow` warm on the shared cache 0.042-0.044 s (first run 0.145 s); an APFS
  clone of `cache/uv` (331 MB) 1.62 s; from the clone 0.067 s first, then 0.042-0.044 s.

### 4.5 Per-slot write fence (w5616, stage 3 of w5544)

daemon.json `slotFence` (`machine_update slot_fence off|warn|on`; off when unset; macOS and Linux). Each sandbox worker
writes only its own slot's folders: its sandbox, `tmp/editor-<slot>`, `cache/slots/<slot>`, `gamedata/sandboxes/<slot>`,
its sessions' `tmp/ffa-<id>` and its transcripts. `warn` (now) logs changes in the folders that would close and refuses
nothing; `on` comes in a later change. The setting, what the watch can see and the measurements:
docs/worker-fence.md, "Per-slot fence".

## 5. Migration

### 5.1 Per machine

Common to all, in order (w513's tool: `migrate --dry-run`, then `migrate`, then a separate `migrate --cleanup`):

1. **Dry run.** List every source in section 1 that exists, its size, its target, and the free space each step needs.
   Refuse if a sandbox has an agent mid-turn or a running editor; those are re-checked per sandbox at its turn.
2. **Install the root beside today's layout** (section 3, steps 1-6). Nothing old is touched.
3. **Copy what is small or on another volume** (the daemon's state, standing agents' folders, `~/.claude` into
   `claude/`, configs into `secrets/` and `home/`). Verify each by file count and hashes. Keeping
   `~/.claude/projects` is what lets a worker resume its conversation (beast-machine.md "Migration": "same
   `CLAUDE_CONFIG_DIR`").
4. **Move what is large and on the same volume, by rename.** A copy cannot work on BEAST: `F:` has 213 GB free, and
   the six sandboxes hold 532 GB (15 to 124 GB each), with Libraries of 43 to 99 GB (measured). A rename on the same volume is instant and is
   undone by renaming back. Per sandbox, while idle:
   1. Fetch its branch from the old base into `repo/`.
   2. `git -C <root>/repo worktree add --no-checkout <tmp> <branch>`, to get the admin folder.
   3. Rename the sandbox folder into `sandboxes/<name>`, keep its old `.git` file as `.git.pre-ffw`, and write the new
      one.
   4. Reset the index to HEAD.
   5. Re-apply the staged part from a patch saved before the move. Staged blobs that were never committed exist only
      in the old repository, so the patch carries them.

   Verify `git status --porcelain=v2`, `git diff` and `git diff --cached` are the same as before. The daemon `adopt`s
   it (protocol 6, `machine/sandboxes.ts:468-489`; its "worktree of the main clone" check points at `repo/`). The
   folder name, and so the Unity instance name, is unchanged; the project path changes, so the one-time script reimport
   runs at the next editor start.
5. **Switch the daemon**: redeploy with the root (its `daemon.json` path, the env block), then `list_sandboxes`,
   `unity status` and one worker started in a moved sandbox.
6. **Watch a day.** Then `--cleanup` removes the old copies, the old player slots and their firewall rules, the old
   task, `%ProgramData%\FinalFactory\player-slots.json`, and `.git.pre-ffw` files, each listed first.

**Rollback** at any step before cleanup: redeploy the daemon with its old `daemon.json` (kept as
`daemon.json.pre-ffw`), and for each moved sandbox rename it back and restore `.git.pre-ffw`. The old base still holds
its admin entry, which step 4 never removed. Everything copied was a copy.

**BEAST** (root `F:\ffw`, anchor `C:\ffw-anchor` as planned; the install made none, measured in w7178, see 2.2):

- Order: after the portal has left BEAST for the VM (w499 done; `convert_machine beast to: "ssh"`) and after w510's
  removal of the portal's host code, so only the daemon owns `F:\ffsb`.
- Moves by rename on `F:`: the six sandboxes (`F:\ffsb\<name>` → `F:\ffw\sandboxes\<name>`), `_seed` → `seed`,
  `_agents` → `agents` (standing agents move to a machine under D16), `_nightly-e2e` → `nightly`, the old pool beside `F:\ffsb` →
  `players` (new firewall rules for the new paths, the old group removed at cleanup).
- Scratch: `_scratch` (141 GB), `F:\ffsb-scratch` (13 GB), `F:\tmp`, `_research`, `_w94` → `scratch/` by rename; the
  sizes say a clean-up pass is worth doing first (decision 10).
- Copies to `C:\ffw-anchor`: the daemon folder (`C:\Users\rydin\.ff-factory`, protected: the migration runs as the
  installer, not an agent).
- Stays: `C:\ffsb\_base` (Ben's clone). Its 14 worktree entries become stale. `git worktree prune --dry-run` there
  lists them, and pruning is Ben's call, since the clone is his. `~/ff-worker` (11 GB) and the four ad-hoc tasks are
  not migrated (decision 10). The `ffsb-*` portal tasks leave with w510. The mode2 runner is decision 8.
- Game-repo references to update in the same change: `scripts/nightly/install_schedule.sh:25-27`,
  `nightly.sh:25`, `lab.m3.json:10`, `player_slots.py:69-79`, `setup_player_slot_firewall.ps1:34-46` (S).

**LothDesktop** (root `D:\work\ffw`; not seen by me: from `list_machines` and docs/machines.md):

- Install with `--reference-if-able` the person's clone and its Library as the seed (both read-only). *(That clone is gone since 2026-10-10.)*
- Rename `D:\work\ffsb\<name>` → `D:\work\ffw\sandboxes\<name>` (same volume, as listed), with the git re-home of step
  4: those were worktrees of the person's clone, so the re-home is what removed it from the
  install.
- Move the old slot pool → `players`, `D:\work\.ff-factory` → `daemon` (state) and `agents`, and the old nightly lab
  → `nightly` (by rename; the lab's own clone moves with it).
- Copy into `secrets/`: the ffbox and ffdiscord configs.
- After: the person's clone was lothsahn's alone; it and the old slot pool and nightly lab are gone (2026-10-10). Its `worktrees/` entries for the moved sandboxes were pruned with his
  OK.

**The M3 and the M5** (root `/Users/Shared/ffw`; not seen: from `list_machines` and the skills):

- Today they run agents in the person's clone (`~/nevergames/FinalFactory`), with no sandboxes.
- The install gives them a pool for the first time: `repo/` with `--reference-if-able ~/nevergames/FinalFactory`, the
  seed by APFS clone (`cp -c`) of that clone's Library, `max_sandboxes` from their RAM.
- Copy `~/.ff-factory` state and `~/.claude` (the machine login stays in the keychain; portal-run agents use a vault token and do not read it), and on
  the M3 the nightly lab (outside the install folder, gone since 2026-10-10) → `nightly/` by rename (same volume).
- The old slot pool → `players/` (gone since 2026-10-10).
- `~/nevergames/ff-audit-artifacts` stays the person's.
- The M5's `~/.steamcmd-home` stays: last-resort releases are a person's job, not a worker's.
- Disk space is unknown to me; the dry run reports it.

### 5.2 Code changes

| # | Change | Where | Size |
|---|---|---|---|
| 1 | The root as the daemon's one setting: `root.json`, derived defaults for `app_dir`, `sandbox_root`, `temp_dir`, the seed, slots, nightly, agents; the machine record and `list_machines` show the root | `machine/daemon.ts:43-90,123-126`, `shared/types.ts`, `server/machines.ts:69-113,733-793`, `server/machineDeploy*.ts` | M |
| 2 | The env block in `run-daemon.ps1` and the plist | `server/machineDeployWin.ts:354-470`, `server/machineDeploy.ts:187-190` | S |
| 3 | `repo/` as a bare clone; the pool's git against it; the seed as the Library source | `machine/sandboxes.ts:107-117,162-172,325-329,468-489` | M |
| 4 | Remove the main-clone code (2.3 list). Done (w536): the portal and the guard, the daemon's start check (no worker outside a sandbox, `max_agents` gone, one agent limit), and the daemon's main-clone editor, watch, MCP place, slot place, git status, branch switch, stale-output place and image gallery | `machine/daemon.ts`, `machine/unityMcp.ts`, `server/guard.ts`, `server/machines.ts`, `server/standing.ts`, `server/placement.ts`, `server/agents.ts` | M |
| 5 | `unityMcpServer` written at install; `.claude.json` read from `CLAUDE_CONFIG_DIR` | `machine/unityMcp.ts:29-41` | S |
| 6 | The token out of `daemon.json` into `secrets/`; `patchDaemonConfig` unchanged otherwise | `machine/daemon.ts:113,1229`, `server/machineDeploy.ts:416` | S |
| 7 | Guards: protected paths and secrets from the root (`daemon/`, `secrets/`, `claude/`) instead of the `.ff-factory` spellings; the player-path rule (2.5) | `server/guard.ts`, `server/secretGuard.ts:167-177` | S-M |
| 8 | Clean-up roots from the root, not `HOME` (`machine/daemon.ts:277,292,298`); nightly roots from `FF_NIGHTLY_ROOT`, not a hard-coded default (`server/staleOutput.ts`; the hard-coded places are gone, 2026-10-10) | as listed | S |
| 9 | Installers and uninstallers, per OS | `scripts/install-worker.ps1`, `scripts/install-worker.sh` (new) | L |
| 10 | The migration tool (dry run, copy or rename, git re-home, verify, rollback, cleanup) | `scripts/worker-migrate.ts` (new) | L |
| 11 | Game repo: slot root and nightly root from env only; `lab.py` and `slot_path` refuse instead of falling back; BEAST paths in the nightly scripts | `scripts/nightly/*` (2.5, 5.1) | S. Done 2026-10-10 (w897) |
| 12 | Skills: determinism-audit and the BEAST-sandbox recipe use the slot pool; paths that name `F:\ffsb` or `~/.ff-factory` take the root | ff-agents, through `/ff-agents:publish-skills` | S |
| 13 | Optional: a game-side override of the data folder on Windows | game repo, decision 5 | M |

**Overlap with w510** (worker 6db46872): w510 removes the portal's host code, `server/sandboxes.ts` (`SandboxManager`)
and the host-only branches in `server/agents.ts` and `server/index.ts` (beast-machine.md, "Deleting it … is the
follow-up"). It also turns the portal-config settings BEAST's daemon inherits (`localMachineDefaults`,
`server/machines.ts:97-113`: `repo.basePath`, `sandboxRoot`, `librarySeed`) into an ordinary machine's settings. Changes
1, 4 and 7 touch the same files. The order that avoids two people rewriting them: w510's removal merges first. w513
starts meanwhile with what does not overlap (9, 10, 2, 5, 6, 11, 12), then does 1, 3, 4, 7 and 8 on top of w510. The
`local` machine concept (`Machine.local`) is w510's to keep or drop, since it disappears with the portal leaving BEAST.

## Open decisions for lothsahn

Each with a recommendation and what it rests on.

1. **The root's location.** BEAST `F:\ffw` with `C:\ffw-anchor` for `daemon/`, `secrets/` and `logs/` (planned; never made, w7178); LothDesktop
   `D:\work\ffw`; the Macs `/Users/Shared/ffw`.
   - *Measured:* BEAST's `F:` is the Dev Drive the sandboxes, seed and slots share.
   - *Sourced:* the daemon remounts it (w466).
   - *Guess:* LothDesktop's volumes, from `list_machines`.
2. **Containment.** The person's account with the root now; a dedicated user as an experiment later (section 4).
   - *Measured:* the daemon needs the interactive session for the GPU and the login (`server/machineDeployWin.ts:389-441`).
   - *Guess:* whether Unity renders in a background session, which the experiment settles.
3. **No `HOME`/`USERPROFILE` override; targeted variables instead** (2.4).
   - *Measured:* gh's token is in the OS keyring and git uses gh as its helper on BEAST.
   - *Sourced:* each variable's docs.
   - *Guess:* how each tool behaves under an overridden profile.
4. **gh credentials for workers.** A fine-grained token per machine in `secrets/gh-token`, scoped to the Final-Factory
   repos, in place of the person's keyring login (BEAST's workers act as `bryding` today, measured with
   `gh auth status`). Whose account owns it is the open part: Ben's or a bot account.
   - *Sourced:* gh honours `GH_TOKEN`.
5. **The game's data folder on Windows.** Leave it outside the root for w513 (listed and cleaned), and file a separate
   request for a data-root override in the game.
   - *Measured:* it is 8.9 GB on BEAST, shared with the person's own play, and 48 uses read
     `Application.persistentDataPath` directly. That is an M change with save paths in it.
6. **Slot names.** Keep `slot0..slotN-1/player/finalfactory.exe` (today's code and rules) rather than `slot1..N`.
   - *Measured:* `player_slots.py:102-105`, and the 16 existing slot rules.
   - Either works; renaming costs a test change and new rules.
7. **Firewall prompts off** (`NotifyOnListen False`) on worker machines. Yes on LothDesktop if you agree. On BEAST
   only with Ben's OK: it is his PC and the setting is machine-wide.
   - *Sourced:* NetSecurity docs.
8. **BEAST's mode2 CI runner.** Put it under the slots (`FF_PLAYER_SLOTS=on`, `FF_PLAYER_SLOT_ROOT` in the runner's
   service environment).
   - *Measured:* it made 58 of the 382 rules, and `player_slots.py:94-98` turns the pool off on runners.
   - It is outside the worker install, so it needs your call or Ben's.
9. **How sandboxes migrate.** Re-home in place by rename on the same volume (5.1 step 4), not by copy.
   - *Measured:* 213 GB free on `F:` against 532 GB of sandboxes (15 to 124 GB each).
10. **Legacy and scratch on BEAST.** Archive then delete `~/ff-worker` (11 GB) and the four ad-hoc scheduled tasks
    (one runs Unity elevated). Review `F:\ffsb\_scratch` (141 GB) before moving it. Ben's call: it is his machine and
    his runs.
    - *Measured:* sizes and tasks.
11. **Seeding the clone from a person's clone** (`--reference-if-able … --dissociate`, plus a read-only copy of the LFS
    objects) instead of a fresh 10 GB fetch.
    - *Sourced:* git-clone docs.
    - *Measured:* sizes on BEAST.
    - *Guess:* the fetch time it saves.
12. **Git 2.48+ on every machine**, for relative worktree paths, so a root can be renamed.
    - *Measured:* BEAST has 2.45.1.
    - *Sourced:* Git 2.48 release notes.
    - Without it, absolute paths and `git worktree repair` after any move.
