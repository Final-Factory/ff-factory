# Worker install: one root folder, one command to install, remove or migrate (w513)

**TL;DR:** A worker machine's daemon and everything its agents use live under one root folder, in any folder you pick.
`scripts/worker/install.ps1` (Windows) or `install.sh` (macOS and Linux) installs it, `uninstall` removes it and proves nothing is
left, and `migrate` moves a machine from today's scattered layout into a root (copy-first and verified, with rollback).
Built players run only from fixed player folders: each sandbox slotK owns `<root>/players/slotK-0/player/` (peer 0,
the host) and `slotK-1/player/` (peer 1, the client), and Windows Firewall gets one inbound rule per folder (w576).
The nightly run plays from its sandbox's pair since w1099; the nightly lab's own `slotnightly-0`/`-1` are gone.
`--max-sandboxes N` makes the sandboxes' count and these N pairs together. The design and the inventory it rests on: [worker-root.md](worker-root.md). lothsahn's
decisions of 2026-10-06 override it where they differ (listed at the end).

## One build for every worker and every OS (w6996)

lothsahn, 2026-11-29: "Stop building architecture specific fixes unless you're blocked on capability somehow. Make sure
every worker change applies to all architectures and except for a slow rollout for safety, should eventually be on for all
workers. We need to have our workers look as similar as possible." And: "Make sure this is in your rules for how the workers
and portal is updated. If we run into a problem on one worker and solve it, it should be solved for all workers."

This binds every change to workers, machines, the daemon, the installers (`install.ps1`, `install.sh`, `join.sh`), the
updater (the update over the daemon's link, `ops_worker machine_update`), CI scripts and runner tooling:

- **Built for Windows, macOS and Linux together**, in one pull request or one planned series. An OS is left out only when it
  truly lacks the capability, and the PR says which capability and shows the evidence (the OS's docs, a probe's output, the
  exact error). Where the mechanism differs by OS (Seatbelt, Landlock, a Windows job object or ACL), each OS gets its own
  mechanism; the behaviour is the same.
- **A staged rollout for safety is fine** (warn first, one machine first), and its plan ends with the change on for every
  worker on every OS. No OS is left off, and no machine-specific switch is left on at the end: a per-machine setting used for
  the rollout is removed, or set the same everywhere, by the plan's last step.
- **Machines differ only in their config files**: sizing, in `machine.json` ([machine-config.md](machine-config.md)) and the
  values the installer writes from it. Paths, gates, fences, tools and behaviour are the same code on every worker.
- **Standard upgrades go through the installer and updater only** (w7777). lothsahn, 2026-12-02: "When you bring
  LothLaptop up to the other machine protections make sure it's done via the installer.  We need the installer to
  handle all of this so that we can just install and every machine updates.  No manual or ops worker changes for
  standard upgrade paths.  The ops worker should only be used to resolve problems". Any switch, protection, tool or
  layout change meant for every worker machine is built into each OS's installer and updater, with its per-machine
  values read from the machine's config, so a plain install or update brings the machine to the standard. The ops
  worker, or a person by hand, only fixes a machine that broke: neither carries a standard upgrade or a feature's
  rollout step by hand (an `ops_worker send` job that edits daemon.json, adds a rule or places a tool on machines one
  by one). Running the installer or update is the standard path, whoever runs it (w855). A machine that drifted or lags
  the others (LothLaptop missing the other machines' protections) is brought up by its update or installer run. Drift the
  update cannot clear is an installer gap, not a broken machine: fix the installer, not the machine. A hand step is
  only for a broken machine that needs working now, and then the installer gap it shows is reported and built (the
  w6996 rule above). Check every rollout plan with: "Does this rollout need an ops-worker or hand step on any machine? If yes,
  move it into the installer or updater."
- **A fix found on one machine is built into the shared code, the installer or the updater**, so every worker gets it on its
  next update and a new machine gets it at install. It is never left as a hand fix on that machine (a command over ssh, a
  file edited in place, a registry key or service setting set by hand) or a setting only that machine has. When a hand fix
  was needed to get a machine working now, the same PR or a handed-up follow-up builds it in.
- **A machine's operating-system settings change only on its owner's explicit OK** (lothsahn, 2026-12-17, w9529: "Please
  don't change system settings without asking."), even when a brief calls the change safe or allowed: registry values,
  scheduled tasks and services, system config, dump/WER and power settings, and an installer or update step that would set
  one (#2292 did, under w9489). The worker asks with what it is, why, its recommendation and how to undo it. FF Factory's own
  files in its install folder are not system settings.

A PR for any of these carries a `## Platforms` section: one line per OS (built and tested; built, tested by CI only; or left
out, with the missing capability and its evidence), the rollout's stages ending "on for every worker", and, for a fix found
on one machine, the shared change that gives it to every worker. The same question is on the evidence gate's merge
checklist (ff-agents `evidence-gate`, `checklists/merge.md`). Misses it would have caught: ffu #1207 and #1224 (memory
gates for CI runners, Linux only) and w5616's per-slot Claude Code home (ff-factory #1653, macOS and Linux only).

## The layout

```text
<root>/                 any folder (lothsahn, decision 1): D:\work\ffw, F:\ffw, ~/ffw ... On Windows with a Dev Drive the root
                        is <letter>:\ffw on the drive, and the folder given keeps only the drive (see "The whole root on
                        the Dev Drive")
  root.json             the install's id, layout version, machine, service name, and every thing outside the root it made
  daemon/               app/ (the daemon's code), src/ (the ff-factory checkout it was installed from), daemon.json (no
                        token), run-daemon.ps1, logs/, agents/ (standing agents), unity-mcp/, state files
  logs/                 install-<time>-<random>.log: each install, update, reinstall and tools run's whole output, no
                        credential in it, the newest 30 kept (w8016, "The installer's log" below)
  secrets/              machine-token: the machine's credential, owner-only (Windows ACL: the user and SYSTEM; macOS 0700)
  repo/                 the install's own bare clone of the game repo; every sandbox is a worktree of it
  sandboxes/<name>/     the sandboxes
  seed/Library/         the Library seed new sandboxes are warmed from
  players/slotK-0, -1/  each sandbox slotK's two player folders, K = 1..N
                        (scripts/nightly/player_slots.py, layout sandbox-pairs, w576): FF_PLAYER_SLOT_ROOT for agents
  nightly-history/      the nightly run's history (w1099): state, logs, runs, reports, lab fixtures and the lab lock; no
                        clone, Library or builds (the night is a job in a sandbox and builds there). The old nightly/
                        lab root is gone.
  scratch/              long-lived scratch; scratch/legacy/ holds what a migration archived
  tmp/                  agents' TMP, TEMP and TMPDIR (one ffa-<session> folder each)
  voice/                only with --voice-whisper (w615): the GPU Whisper for the portal's mic, uv's Python, its venv,
                        the model, setup.log (docs/voice.md "Whisper on a worker's GPU"); the daemon installs and updates it
  migration.json        only after a migration: its journal, read by rollback and cleanup
```

The daemon reads `root` from its `daemon.json` and derives the rest (`machine/daemon.ts` `withRootDefaults`, `rootEnv`).
Its agents get `FF_WORKER_ROOT` and `FF_PLAYER_SLOT_ROOT` (`FF_NIGHTLY_ROOT` went with the nightly lab root, w1099). The credential is read from
`secrets/machine-token` at start (`readToken`); a portal redeploy over ssh that writes a fresh token into `daemon.json`
still works, since that one wins.

**In the home folder, on purpose** (lothsahn, decision 3: tool dependencies may use it; nothing overrides HOME):
Claude Code's `~/.claude` (settings, plugins, and the agents' conversations under `~/.claude/projects/<folder name>`),
`~/.claude.json`, the Unity slots mailbox `~/.ff-factory/unity-slots` (w469: the one place the daemon, its agents and a
scheduled nightly harness all find with no config; the uninstall removes it), git's `~/.gitconfig` and its credential helper, gh's login, `~/.ssh`, `~/.unity-mcp` (written by the
MCP-for-Unity editor plugin), Unity's caches, logs and licence (`%LOCALAPPDATA%\Unity`, `%USERPROFILE%\AppData\LocalLow\Unity`,
`~/Library/Logs/Unity`), and the game's save and data folder (`...\LocalLow\Never Games\finalfactory`,
`~/Library/Application Support/Never Games/finalfactory`; decision 5). The uninstall leaves these.

**Outside the root, made by the install and removed by the uninstall** (listed in `root.json` `outside`):

| What | Windows | macOS |
|---|---|---|
| The service | scheduled task `FFFactoryDaemon` (at logon, the user's interactive session, not elevated) | LaunchAgent `com.fffactory.daemon` (`~/Library/LaunchAgents`); on Linux the systemd user unit `~/.config/systemd/user/com.fffactory.daemon.service` |
| Firewall rules | group "Final Factory player slots" (inbound rules per slot exe path, any protocol, from Tailscale and the home network (LocalSubnet) since w6948; since w8248 two rules each: Tailscale on every profile, and LocalSubnet on the Private and Domain profiles only, so on a Public network such as airport wifi a slot takes Tailscale only), group "Final Factory Unity editors" (each Unity editor the Hub has: inbound and outbound, TCP and UDP; inbound from Tailscale and the home network since w6948, split as the slots' since w8248 (LocalSubnet on Private and Domain only), outbound any address) and group "Final Factory agent node" (one inbound rule for `<root>\tools\node\node.exe`, the agents' node at its one fixed path, w1742, any protocol and port, from Tailscale only since w5581: [The agent node's firewall rule](#the-agent-nodes-firewall-rule-w5581)) and group "Final Factory ffu-server" (inbound TCP from Tailscale only for `ffu-server.exe` in each ffu slot's `target\debug`, `target\release` and `bin`, w5442; [ffu-sandboxes.md](ffu-sandboxes.md)); the step also deletes rules earlier prompts left for programs under `<root>\tmp` | none |
| The slot config for scripts outside the daemon | `%ProgramData%\FinalFactory\player-slots.json` | `~/.config/finalfactory/player-slots.json` |
| The Unity slots mailbox (`~/.ff-factory/unity-slots`, its standard place: no pointer is written, so the daemon, its agents and the nightly harness all use the same one, w469) | `%USERPROFILE%\.ff-factory\unity-slots` | `~/.ff-factory/unity-slots` |
| The Dev Drive (w900, w1070) | the SYSTEM tasks `ffsb-helper-mount` (also at every boot), `-trim` and `-compact`, and their script in `%ProgramData%\ffsb-helpers`; the folder given at install, which keeps the drive's file and what starts before it (`devdrive.vhdx`, `devdrive.json`, `start-daemon.ps1`, `moved.json`) | none |
| The game ports' rules (w8274, per machine until the rollout) | none: firewall rules above | the pf anchor `com.apple/ffw.gameports`, LaunchDaemon `com.finalfactory.gameports` and `/Library/Application Support/FFFactoryGamePorts`; on Linux the nftables table `inet ffw_gameports`, `ffw-gameports.service` and `.timer` and `/usr/local/libexec/ffw-gameports` ([The game ports on Linux and macOS](#the-game-ports-on-linux-and-macos-w8274)) |
| The portal's record | removed through `POST /machine/unenroll` | the same |
| The portal's ssh key (w568) | its line in `C:\ProgramData\ssh\administrators_authorized_keys` (a member of Administrators) or `%USERPROFILE%\.ssh\authorized_keys`; removed unless it was there before | its line in `~/.ssh/authorized_keys`; the same |

## Install

From a normal PowerShell (not "Run as administrator"; the one step that needs admin rights asks for it with one UAC
prompt):

```powershell
irm https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/install.ps1 | iex
```

On a Mac, as yourself (not sudo):

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/install.sh)"
```

On a Linux PC, the same command, as yourself; see [Linux](#linux) for what it needs first.

It asks, all at the start: the root folder, the portal URL, the limits (sandboxes at once, agents per sandbox, Unity
editors at once; defaults 3, 2, 2), and the machine's credential (hidden). Then it checks, and **changes nothing if any
check fails**, listing every problem with its fix:

- not elevated (Windows); node 22.6+; git 2.48+ (decision 12: it offers `winget install --id Git.Git -e` and installs only on an explicit "y"; on a Mac it names `brew upgrade git`); git-lfs; Claude Code;
- the root: an absolute path whose parent exists, empty or new, or this machine's earlier install (a re-run);
- at least 20 GB free there (the clone is about 11 GB; each sandbox 15 to 125 GB on BEAST, measured in w511). An update of a root that has its clone only warns below 20 GB (w6936): it keeps the clone, fetches nothing into it and replaces only the daemon's code, and puts the old daemon back by itself if the new one does not come up. It also warns below 2 GB where the daemon's code goes. Warn-only for now; any refusal comes in a separate change;
- the portal answers and accepts the credential for this machine id (`GET /machine/whoami`);
- no daemon already installed under the same service name from elsewhere (that is a migration);
- someone is logged on (Windows: the daemon runs in the interactive session for the Claude login, the GPU and Unity).

Then: the root and `root.json`; the credential into `secrets/`; a bare clone of the game repo (its own refspec, LFS on,
relative worktree paths, `core.symlinks false` on Windows; `--seed-from <clone>` seeds it from a local clone's origin branches instead of downloading, for a run with no GitHub credential such as an ssh session, LothDesktop 2026-10-07; a join where `machines.githubFromVault`
is on for the machine brings the code's person's vault GitHub token with the credential, which `join.ps1` hands the
installer's process only as `FF_INSTALL_GH_TOKEN` for the clone and the fetch after it, w2004: desktop-coosego had no GitHub login
and its clone failed with "could not read Username"; for a private repo (w58: Lens Scout's `bryding/lens-scout`, where
cassidy-pc's install stopped at that fetch), the token is kept owner-only in `secrets/github-token` and the clone's own config
names a helper that answers it for github.com, so the daemon's sandbox fetches and git in the sandboxes read it too (a
session's own token still wins); a public repo such as Final Factory's keeps none and uses the computer's own login, as
before; without either, the clone's error says so; a play-only install
(`--play-only`) clones nothing); the daemon's code from the installer's checkout, `npm ci`; `daemon.json`; the task or
LaunchAgent, started; the firewall rules for `players\slot1-0..slotN-1\player\finalfactory.exe` and the Unity editors, plus the
slot config (one UAC prompt; light agent folders, `players\agentN-*`, get no rule, and on Windows the players broker refuses
them up front instead: docs/worker-root.md 4.4, w6348); and it waits until the portal sees the machine online with its root. Re-running it
updates the code and keeps everything else (that is also how a root install is **updated**, see "Updating" below: the portal never
redeploys one over ssh, it says "re-run its installer" when the daemon is outdated).

**The administrator step's steps file** (w7032): the non-elevated installer writes the steps (firewall.ps1's arguments,
the portal's key line and file, devdrive.ps1's arguments) to `%TEMP%\ff-worker-elevated-<tag>.json`, which any process of
the account can write, and starts `worker.ts elevated --steps <file> --sha256 <hash> --log <log> --root <root>`
elevated. The SHA-256 of the exact bytes it wrote rides on the elevated command line, which nothing of the account can
change once the prompt has started it; the elevated half reads the file once, refuses it when its hash differs (or is
malformed, or the file is over 64 KB: it reads at most 64 KB and a byte), and parses those same bytes, so a file swapped or edited after the write runs
nothing (scripts/worker/elevatedCheck.ts). A command line with no `--sha256` at all comes from an installer from
before w7032 still in memory, and only warns: it ran unchecked before too, and nothing can strip the hash from a newer
caller's command line. It then checks every step's fields: this code's own firewall.ps1 or
devdrive.ps1 with only their parameters, the firewall paths under the root, the key file the shared
`administrators_authorized_keys`, a SID that is one. Since w7035 the installer passes `--check enforce`: a step out of
range refuses them all before any runs (a `FAILED: refused the administrator steps` line). A command line with no
`--check` (an installer from before w7035 still in memory) only warns (`WARNING: administrator step check`). Recovery
with nobody at the PC, in the environment of the installer or update (over the portal's ssh): `FFW_ELEVATED_CHECK=warn`
makes the field check warn and run the steps, as before w7035, and `FFW_ELEVATED_HASH=warn` makes the hash check warn. One refused field refuses the whole batch, the ssh key step with it. On a fresh install there is no ssh yet, so the way back
is `FFW_ELEVATED_CHECK=warn` in the environment of an install run by hand or over ssh. The installer refuses a bad
`--firewall-suffix` when it reads the option, and writes `--dev-drive-skip` as `U,T` whatever form it was given, so neither
reaches the check as a refusal. A process of the same account can also set `FFW_ELEVATED_CHECK=warn` in the caller's
environment. That is no new hole: such a process already controls the non-elevated caller and its checkout. The check
guards the steps file and the fields between the caller and the elevated half, not a compromised caller. macOS and Linux have no administrator step: the installer runs
as the account and never elevates there, and `elevatedSteps` refuses rather than start one.

**The administrator step's code** (w7036): the elevated half no longer runs code or writes a log the account can change.
Before, it ran `node.exe` and `worker.ts` from the checkout and appended to `%TEMP%\ff-worker-elevated-<tag>.log`. Now
the elevated process is Windows PowerShell from System32, with its whole program on its own command line
(`-EncodedCommand`, built by `scripts/worker/elevatedRoute.ts`). The program is `scripts/worker/elevate-bootstrap.ps1`
with the launch's values written in. It is carried deflate-compressed in a short stub, so the line stays under the
30000-character limit with a runner's long paths. It uses .NET only, because a cmdlet would load its module from a
path the account's environment names.
- **The folder:** it makes `<Program Files>\ffw-elevated` and then `<Program Files>\ffw-elevated\<tag>` inside it. Only
  an administrator can create under Program Files. Both folders are owned by Administrators, with Administrators and
  SYSTEM full control, no inherited rights, and nothing for the account.
- **The checks:** it refuses a folder that was already there or is a link. It also refuses any rule, generic rights
  included, that lets another account write.
- **The copies:** it copies `node.exe` and the code (`elevatedRun.ts`, `elevatedCheck.ts`, `portalSsh.ts` and the
  scripts the steps run: `ELEVATED_CODE`) into the folder. It refuses a source that is a link, checks each copy against
  the SHA-256 the caller read and put on the command line, and runs node there.
- **The environment:** node gets an allowlisted environment. It is built from the machine's variables (HKLM), minus any
  that load code (`NODE_*`, `OPENSSL_*`, `SSL_*`, `COR_*`, `COMPLUS_*`, `DOTNET_*` and others) or name a folder. The
  folders come from Windows APIs: SystemRoot, ProgramData, Program Files and the profile. TEMP and TMP point into the
  protected folder. Only type-stripping and warning flags from the caller's `execArgv` are kept.
- **The log:** `elevated.log` is the one file the account may read, and the caller reads it back with the old route's
  log. Everything else is deleted after the run, refused or not, and the folder after a day.

**Enforce by default** (since w7049): if the folder cannot be made or checked, or a copy's hash differs, the launch is
refused (exit 86, a `FAILED: protected elevated launch` line in the protected log) and no step runs. Before w7049 it
was warn only: `FFW_ELEVATED_ROUTE=warn` still is, running the route before w7036 with a
`WARNING: protected elevated launch` line instead.

**Recovery:** an update over the portal's ssh is already elevated: it runs the steps in-process, never takes the
protected route, and so is never refused by it. That route stays open with nobody at the PC. Only a launch that is not
elevated (one administrator prompt someone accepts) takes the protected route; for it, set `FFW_ELEVATED_ROUTE=old` in
the environment of the installer or update (exact lowercase). It runs the same node, script and arguments as before
w7036, through the same `ELEVATE_PS`.
`FFW_ELEVATED_ROUTE=warn` is the milder one: it still tries the protected route and falls back only when it fails.

**What it does not close:**
- The elevated `powershell.exe` itself starts with an environment UAC builds from the account's `HKCU\Environment`, so a
  `COR_PROFILER` set there loads into it. CLR settings the account can write under `HKCU\Software\Microsoft\.NETFramework`
  may reach both elevated PowerShells the same way (a guess, not checked).
- Under `FFW_ELEVATED_ROUTE=warn`, any failure in the copy step falls back to the checkout's code, not only a folder that was already there.
  An account can force that: delete or lock a source file after the installer reads it, so the copy fails. The bootstrap
  writes the reason to the protected `elevated.log` before the checkout's code starts (w7058), and it does the same for a
  changed copy's hash. The installer joins that log into what it shows, so the account can make the downgrade happen but
  cannot hide it short of the code that then runs elevated: that code (the checkout's, or a copy whose hash changed)
  could rewrite the log after the bootstrap's line. Enforce, the default since w7049, closes that: it refuses instead.
- The checkout is writable by the account at rest. The route closes the gap between the installer reading the code and
  the elevated half running it, not a change made before the installer starts.
- A process that is already elevated (an administrator's ssh update) still runs the steps itself, from its own code.

macOS and Linux are unchanged: they never elevate.

**Symlinks on Windows** (w596): the root's clone gets `core.symlinks false`. The daemon runs non-elevated, where
Windows refuses to make a symlink without Developer Mode, and the game repo has one (`AGENTS.md`). Git for Windows'
installer can set `core.symlinks true` system-wide, and a clone made elevated (`--owner` over ssh) does not get the
local `false` a non-elevated one does, so every sandbox checkout failed on BEAST ("unable to create symlink AGENTS.md:
Permission denied") and the pool marked them `error`. Symlinks now check out as plain files, as in a person's clone.

**The supervisor is part of every install** (w576, lothsahn: "every worker should have a restart daemon--it should be
the standard part of the install"). It is what starts the daemon again after a crash or an update. On Windows the task
runs the root's `daemon\run-daemon.ps1`, which starts the daemon whenever it exits (backing off up to 5 minutes in a
crash loop), and Task Scheduler restarts that script if it fails. On a Mac launchd does it, by the LaunchAgent's
`KeepAlive`. The installer checks it after starting the daemon (`requireSupervisor`): the task or plist runs this root,
restarts on failure, and, when someone is logged on, is running. It fails until all of that holds. A task registered for
another folder that a non-administrator run could not replace counts as missing. Re-running the installer repairs it,
the uninstall removes it, and `check` lists it. On Windows "running" is a `powershell.exe` whose command line names this
root's `run-daemon.ps1`, or one the task's own running instance started (Task Scheduler's EnginePID, w6662): a session
below the supervisor's integrity level reads its command line as empty. That is every update job on a machine with UAC
off, where the task runs High and the daemon's node (`daemon
ode-<version>`, explicitly labelled Medium for the read
fence) starts the daemon and its jobs at Medium; on such a machine the check counted 0 and rolled every update back. When
it counts none by command line it says what it saw: this session's level, how many command lines it could not read, a
failed query's error, the task's instance and the command lines it did see.

**A daemon stuck mid-exit is recovered** (w6784): `run-daemon.ps1` waits for the daemon in 5 s steps. When the daemon said it
ends (`logs\daemon-ending.json`, written before the freeze watch's SIGKILL and at every exit) but is still there 2 minutes
later, the supervisor ends it again, and if it is still there leaves it behind and starts a fresh daemon (a file
`supervisor-warn-only` in the daemon's folder makes it only log that). A `machine_daemon restart` over ssh asks a live
supervisor first, by `logs\daemon-restart-request.json`, with no Task Scheduler or WMI. `machine_daemon start` says when the
task was already running, so the start changed nothing. Details: [machines.md](machines.md), "A daemon stuck mid-exit". A root install the portal sees offline 10 minutes while ssh reaches it gets a `machine_daemon restart` from the portal (warn-only for now: [machines.md](machines.md), "The offline backstop").

**A machine that opted in and comes back by itself reboots itself when its daemon stays stuck** (w6792; opt-in since
w8513, off everywhere by default: only a machine whose daemon folder holds a file `supervisor-may-reboot` does this, and
no install writes it): when the recovery above
brings back no working daemon (one linked to the portal, `logs\daemon-alive.json`) within 15 minutes, the supervisor logs
`self-reboot: rebooting now, reason: ...` in supervisor.log and runs `shutdown /r /f /t 0` (with `NtShutdownSystem` as
the fallback); after the reboot the machine's panel shows when and why. Only a machine with automatic logon to the
daemon's user, a stored password (seen without reading it), a last boot that logged on by itself and the
`FFFactoryDaemon` logon task is eligible, detected at the supervisor's start and hourly; it waits while the console had
input in the last 30 minutes or the portal itself cannot be reached, and reboots at most once in 6 hours. A file
`supervisor-no-reboot` in the daemon's folder turns it off. macOS and Linux only say why they are not eligible. Details: [machines.md](machines.md), "A machine that reboots
itself".

**The short way for a new machine: a join code** (w1592): an owner asks for one, and one line at the PC does the rest,
record and credential included ([Adding a machine with a join code](#adding-a-machine-with-a-join-code-w1592)).

**A new machine needs its record first** (w676). The installer's check `GET /machine/whoami` answers 401 for a
credential whose machine has no record ("no machine record has it"), and the daemon's link is refused the same way. A
person adds it through the dispatcher: `add_machine <id> worker_install` (with `ssh_host user@host` when the portal
will reach it over ssh) makes the record alone, with no ssh deploy and no credential, and it waits ("Setting up",
"waiting for its worker installer") until the installer's daemon says hello. It is never redeployed over ssh while it
waits. The orchestration worker can then do the rest from the portal's VM ([ops-worker.md](ops-worker.md), "A new
machine").

**The credential** is the machine's `/machine` token, `ffm_<machine id>_<secret>`: the only token on the box
([vault.md](vault.md), "Enrollment is the machine token", w512). In the portal's VM, `sudo fffctl machine-credential
issue <id> --out /tmp/<id>.cred` writes one to a 0600 file and never prints it. Move that file to the machine and give
it to the installer with `-CredentialFile` / `--credential-file` (deleted by hand afterwards), or paste it at the hidden
prompt. Everything else a worker needs (the Claude token, the GitHub token) comes from the vault with each run, so the
installer asks for no other secret. A migration needs none: it keeps the token the old daemon already has.

### Adding a machine with a join code (w1592)

**TL;DR:** an owner clicks **Add a machine** in the dashboard (or asks their orchestrator) and gets a join code and a
Windows installer that carries it; at the new PC, connected to Tailscale, a person double-clicks the installer (or runs one
line and types the code). The PC checks its tools and installs the missing ones, enrolls itself with the portal, runs
this installer with the right answers and shows what the portal sees. No credential passes through chat or the screen, and
no ssh, firewall rule or tailnet policy change is needed: the portal updates, restarts and unloads the PC over its daemon's
own link ([Updates over the daemon's link](#updates-over-the-daemons-link-w1596), w1596).

lothsahn asked for it on 2026-10-20 (w1592): "Can you make an installer I can run so this is easier in the future? I can
connect to tailscale and then it should contact the portal to set itself up with an installer." The manual route below
and in [ops-worker.md](ops-worker.md#a-new-machine) still works; this one replaces its steps 1, 3 and 4 and the ops
worker's whole job. Then, the same day: "Can it be an installer I download from the website instead of opening a ssh
tunnel?" (relayed by his orchestrator), so the dashboard hands out a download too. Then (w1596): "Yes, move updates and
restarts onto the daemon link; drop the SSH need", so the bootstrap no longer sets up ssh at all.

1. **An owner makes the code**, one of two ways:
   - **In the dashboard**: Computers > **Add a machine** (owners only). Id, the PC's tailnet device name (filled in when
     the dashboard is opened on that PC itself: `GET /api/machines/join/device` runs `tailscale whois` on the browser's
     address), and limits if any (blank: the PC's own). **Make the installer** (`POST /api/machines/join`) makes the
     record and shows the code once, with **Download the Windows installer**: `ff-factory-join.cmd` with the code
     written in, made in the browser from the answer, so the code never sits in a URL or a server log. Opened on the new
     PC, that is the whole job there: download, double-click. Opened elsewhere, take the file (or the code) to the PC.
   - **From an orchestrator** or the dispatcher's chat, in the owner's own words: "add desktop-coosego with a join code".
     The dispatcher runs `add_machine` with `join_code` (and `tailnet_name` when the PC's tailnet name differs from the id;
     limits if the owner gives any) and answers the code, valid for an hour, and where to run it.

   Both go through `MachineManager.createJoin` (server/machines.ts): the record ("Setting up", waiting for its join
   bootstrap) and the code.
2. **At the PC**, connected to Tailscale: double-click the downloaded installer (Windows warns about a downloaded file
   first: [The download and Windows' warnings](#the-download-and-windows-warnings-w1592)). Without one, open
   `https://<the portal>.<tailnet>.ts.net/join` in its browser (a tailnet-only page with the installer that asks for the
   code, `GET /join/windows.cmd`, and the commands), or paste this into a PowerShell window (as administrator or not, w1603):

   ```powershell
   irm https://<the portal>.<tailnet>.ts.net/join/windows.ps1 | iex
   ```

   A Mac or a Linux PC, in a terminal: `bash -c "$(curl -fsSL https://<the portal>.<tailnet>.ts.net/join/unix.sh)"`.
   It asks for the code (the dashboard's download has it already), shows the machine id and the limits it will use, and
   asks once before it changes anything; after that yes it installs the tools without another question (Windows itself
   asks for administrator rights for the Dev Drive).

   **The portal's own project (w57, w58).** The portal serves `join/windows.ps1` and `join/unix.sh` with its project
   written in (`withProject`, server/machineJoinHttp.ts): `config.json` `repo.url`, `project.name` and `project.unity`.
   The installer clones that repo (`install.ps1 -RepoUrl`, `install.sh --repo-url`); before w58 the join passed none, so
   every PC cloned the installer's default, Final Factory's repo, even one joining Lens Scout's portal. A portal whose
   `project.unity` is `false` gets a join that says nothing about Unity Hub or Unity editors, asks no editor count, and
   installs with `-NoUnity` / `--no-unity` (the code's `maxUnity` may be 0; root.json keeps `noUnity` for every update).
   Left unset, `project` is Final Factory's (`PROJECT_DEFAULTS`, server/config.ts: Unity on), and a `repo.url` that is
   not an https URL is not written in, so the installer's own default repo is cloned. A script run from a checkout
   rather than served keeps those defaults too. Nothing in the scripts names a particular project: a new project's
   portal needs only its own `config.json`. Every join installs the portal's own commit of ff-factory (w5516), so the
   change reaches a portal's joins when that portal runs it.
   Options: `-Root D:\ffw`, `-MaxSandboxes N`, `-MaxAgentsPerSandbox N`, `-MaxUnity N`, `-DryRun` (checks everything, changes
   nothing, leaves the code unused), `-Yes` (asks nothing but the code). To pass them:
   `& ([scriptblock]::Create((irm https://<the portal>/join/windows.ps1))) -DryRun`.

Nothing else: no tailnet policy block, tag or grant, no OpenSSH Server, no firewall rule for it (w1596). The PC's daemon
dials the portal, as every daemon does, and the portal updates it over that link.

What the Windows bootstrap (`scripts/worker/join.ps1`) does, in order:

1. Finds the portal: the portal serves the script with its own tailnet URL written in (`GET /join/windows.ps1`), and the
   script checks `/api/health`. It reads this PC's tailnet name and tags from `tailscale status --json`.
2. Checks the code with the portal (`POST /machine/join` with `check`: nothing changes, the code stays unused) and shows
   the machine id and the limits.
3. **The tools**: node 22.6+, git 2.48+, git-lfs and Claude Code. After the one yes it installs the missing ones with winget
   (`OpenJS.NodeJS.LTS`, `Git.Git`, `GitHub.GitLFS`) and Claude Code with its own installer (`irm https://claude.ai/install.ps1 | iex`,
   which updates itself, as [Claude Code's setup page](https://code.claude.com/docs/en/setup) recommends). No winget: it
   says to install App Installer from the Microsoft Store, and lists the commands. **Unity Hub and its editors are
   reported, never installed**: an editor is several GB, its licence needs the person's own Unity sign-in, and the version
   is the game repo's (`ProjectSettings/ProjectVersion.txt`), so the person installs it in Unity Hub.
4. **Enrolls**: `POST /machine/join` with the code. The portal makes the record (or updates the waiting one), issues the
   machine's credential and answers it once. The script writes it straight into `machine-credential` in a new folder
   under `%TEMP%` whose ACL is this account only, and shows its last four characters.
5. **Installs**: this installer (`install.ps1` from ff-factory's main) with `-Root -PortalUrl -MaxSandboxes
   -MaxAgentsPerSandbox -MaxUnity -CredentialFile`: the same steps as any install (w6913): the Dev Drive, the clone, the
   daemon's task, the firewall rules, and the portal's ssh key where an OpenSSH Server already runs. It never turns one
   on (w1596). Then it deletes the credential file, and the folder it
   made for it, whether the installer succeeded or not. It deletes nothing else.
6. **Shows what the portal sees**: `GET /machine/whoami` (online, the daemon's commit, the root).

Until w1596 it also turned on OpenSSH Server with a tailnet-only firewall rule, put the portal's ssh key in and pinned the
PC's host keys, and offered the tailnet tag `tag:fff-worker`, all so the portal could update the PC over ssh.

The Mac and Linux bootstrap (`scripts/worker/join.sh`) does the same with Homebrew for the tools (Linux: it names what to
install), runs `install.sh --no-ssh`, and writes the credential into a 0600 file in a 0700 `mktemp -d` folder. Remote Login
(sshd) is no longer checked (w1596).

**Run again on an installed PC** (its daemon's task points at a root with `root.json`, or `-Root` names one), it needs no
code: it updates the install (`install.ps1 -Update -Root <root>`, with any limit given) and checks the tools again. A PC
that joined with ssh keeps it: the update carries the portal's ssh as the install had it (`planUpdate`, from `root.json`),
and the bootstrap neither turns OpenSSH Server off nor on. A PC whose first run stopped before the installer finished asks for a new code; the owner's new code
replaces the old one, and the portal updates the same record, never a second one.

**The decisions, and what each rests on:**

| Decision | Chosen | Why |
|---|---|---|
| How the PC proves it may join | A one-use code, 100 bits (20 characters of Crockford base32, `XXXXX-XXXXX-XXXXX-XXXXX`), valid 60 minutes, bound to one machine id, the limits the owner gave and **one tailnet device**: the portal runs `tailscale whois` on the request's address and refuses any other device. Only its SHA-256 is kept (`data/machine-joins.json`, 0600); one code per machine, a new one replaces it; `remove_machine` drops it | Creating it is `add_machine`, a user-asked tool that runs only for a person's own words, and `join_code` also requires an owner (`ownerOnlyProblem`, as owner-only settings do): the same guarantee as today. The code is shown in chat once, so the device binding is what makes a copy useless: an agent that read it on another machine is refused (its whois names another device), the code dies at its first use, and it lapses in an hour. The credential itself goes from the portal to a file on the PC over the tailnet's HTTPS, never through chat |
| Where the join is answered | Tailnet only: `/machine/join` and `/join/*` refuse a Funnel request (`Tailscale-Funnel-Request`) and any address outside the tailnet (`tailnetOnly`, as the orchestrator chat does); 10 wrong codes from one address in 15 minutes and it answers 429 | The portal is also on the public internet through Funnel, and the new PC is on the tailnet by definition |
| The tailnet (w1592, retired by w1596: no tailnet change is needed now) | The tag `tag:fff-worker`, granted port 22 from `tag:fff-portal` once in the policy; the bootstrap offered `tailscale login --advertise-tags=tag:fff-worker` (a tag owner's browser sign-in) only when the portal's ssh does not get in, and never with `-Yes`; otherwise it prints the admin console step | Only a tag owner or admin may apply a tag, and the CLI needs a sign-in to do it ([Tailscale: tags](https://tailscale.com/kb/1068/tags): "To assign tags to a device using the CLI, run `tailscale login` command with the `--advertise-tags=tag:<tag-name>` flag"; `tailscale set` has no such flag, [CLI](https://tailscale.com/kb/1080/cli)). A tagged device's key expiry is off by default, which removes the "Disable key expiry" step. But a tagged device leaves its user's identity ("Applying a tag to a device previously authenticated with a user account removes the user account"), so the `autogroup:member` grants stop covering it: the policy block gives `tag:fff-worker` the same reach a member device has. Naming each PC in the grant, as today, still works and needs an admin each time |
| Default limits | Unity editors: one per 16 GB of RAM above 8 GB and per 4 logical CPUs, 1 to 4. Sandboxes: editors + 1, at most one per 60 GB free on the root's drive, 1 to 8. Agents per sandbox: 2. No RAM figure: the installer's 3, 2, 2. A limit the owner gave with the code wins; one given at the PC wins over both; `add_machine` and `machine_update` change them later | A guess built on measurements: four Unity processes building took about 45 GB on LothDesktop's 64 GB (w469, [unity-lifecycle.md](unity-lifecycle.md#unity-slots-every-editor-counts)), about 12 GB for an editor with its build; a sandbox takes 15 to 125 GB (w511, above); a Claude process about 0.6 GB (portal-on-ffbox-host.md). 64 GB and 24 CPUs give 3 editors and 4 sandboxes, what LothDesktop runs |
| Rerun | An installed PC updates with no code (installed: its `daemon\daemon.json` is there, in the root or the Dev Drive's host folder; one whose install stopped before that joins afresh with a code and installs over it, and a host folder holding only the Dev Drive's files takes the new install, reusing its VHDX, w58); a waiting record is reused; an installed id refuses a code ("run the bootstrap on it again"); an ssh-deployed id refuses one too (migrate it) | One record and one credential per machine; a code for an installed machine would only cut its daemon off |

**What it never does**: print or log a credential (the portal logs the code's and the credential's last four only), put the
code on a command line (it is typed at a prompt, which PowerShell keeps out of its history, or set as `FF_JOIN_CODE` inside
the downloaded `.cmd`, which only that window sees), install a Unity editor, change the tailnet policy, make an ssh key, or
delete anything but the folder it made. The downloaded `.cmd` stays in the Downloads folder (deleting it would be a delete
outside the worker install folder); the code in it is spent at the join and lapses within the hour anyway. Since w1596 it
turns on no OpenSSH Server and adds no firewall rule for it; a PC that joined before keeps the ones it has (OpenSSH Server
and the `FFFactory-sshd-tailnet` rule stay after an uninstall too: a Windows feature the person may use; remove them by hand
if not wanted).

**Tests**: `server/machineJoin.test.ts` (codes, hashes, expiry, defaults, whois), `server/machineJoinHttp.test.ts` (tailnet
only, device binding, check versus redeem, one use, throttle, dry-run portal), and `scripts/join.test.ts`, the dry run
against a test enrollment: both bootstraps against a local portal running the real join routes, with a fake tailscale and a
fake installer. A `-DryRun` leaves the code unused; a join hands the installer a private credential file that is gone
afterwards, the credential and the code never reach the output, and the code then fails; a second run on an installed PC
updates it with no code. On the Windows job (.github/windows-tests.txt) the same file also runs join.ps1 under Windows
PowerShell 5.1 and the downloaded installer under cmd.exe, as a double-click runs it: CRLF, the quoting, `irm | iex` with
its code, and the message when the portal cannot be reached. `server/machines.test.ts` covers `createJoin`. The
Windows-only steps (winget, the Dev Drive) and the Mark-of-the-Web warnings run for the first time on a real PC.

#### The download and Windows' warnings (w1592)

The installer is `ff-factory-join.cmd` (`scripts/worker/join.cmd`): a batch file that downloads the bootstrap above with
`curl.exe` to `%LOCALAPPDATA%\FFFactory\join\join.ps1` and runs that file in Windows PowerShell (`-File`, with
`FF_JOIN_CODE` set when the dashboard wrote it in). Double-clicked, or run from a Command Prompt or PowerShell, elevated or
not: an administrator window of the person signed in installs for that person (`install.ps1 -Owner`, so the files and the
daemon's task are theirs and the daemon runs unelevated); another account's administrator window is refused, since the
install would belong to that account.

**Never `powershell -Command "irm <url> | iex"` on a command line** (w1603). The first installer did that, and on
desktop-coosego (Windows 11, run from an administrator Command Prompt in Downloads) it printed only `Access is denied.`,
the very first line, before any line of join.ps1. That is cmd's message when Windows refuses to start a process, and the
`powershell.exe` line was the only command in the file that starts one. Microsoft Defender blocks a child PowerShell whose
command line downloads and runs a script, as `Trojan:Win32/Commando.A!ml`, and the caller sees `Access is denied`
([a Windows 11 report of exactly this](https://github.com/Thurbeen/fleet/pull/139); sourced, not reproduced here: CI's
Windows runners do not run Defender's real-time protection). The same line typed into a person's own PowerShell is not a
child's command line, so the dashboard's PowerShell line stays. `scripts/join.test.ts` fails on a download-and-run
command line in `join.cmd`, `join.ps1` or `install.ps1`; join.ps1's Claude Code step downloads `install.ps1` to a file too.

**What a failure says** (w1603): every line join.ps1 and the installer print goes to `%LOCALAPPDATA%\FFFactory\join\join.log`
too, named on screen at the start and the end; the code and the credential are never printed, so never logged. The .cmd
names its own two steps (the download, PowerShell), and join.ps1 names the step it stopped at with the error. The
"is this PC connected to Tailscale" hint shows only when the portal cannot be reached: the download failed to connect, or
join.ps1 exited 3 (Tailscale not connected, or `/api/health` unanswered). When PowerShell never started join.ps1 (the .cmd
writes "waiting" to `started.txt` beside the log and join.ps1 overwrites it first thing; a run id would not do, since two
cmd.exe started in the same second get the same `%RANDOM%`), the .cmd says Windows blocked it and to look in Windows
Security's Protection history.

A `.cmd` rather than an `.exe`: it needs no build or compiler on the portal, a person can read it before running it,
the dashboard writes the code into it in the browser (`windowsInstaller`, server/machineJoinHttp.ts), and an unsigned
`.exe` meets the same warnings below. A file a browser downloads carries the Mark of the Web, and Windows then does this:

| On the PC | Unsigned `.exe` | This `.cmd` | The PowerShell line |
|---|---|---|---|
| SmartScreen (the usual setting) | "Windows protected your PC": More info, Run anyway | a warning to click through, Run [guess: to be seen on desktop-coosego] | no file, no warning |
| Smart App Control on | blocked, no override | blocked, no override | runs [guess] |

Sources: Microsoft's [Smart App Control has blocked an app with a dangerous file extension](https://support.microsoft.com/en-us/topic/smart-app-control-has-blocked-an-app-with-a-dangerous-file-extension-60343058-66f2-4548-b978-e484e13abe89)
lists `.bat`, `.cmd` and `.ps1` among the downloaded files it blocks; its [What is Smart App Control](https://support.microsoft.com/en-us/topic/what-is-smart-app-control-285ea03d-fa88-4d56-882e-6698afdb7003)
says an app the cloud cannot vouch for runs only with a valid signature and has no per-app override; Eric Lawrence's
[Smart App Control](https://textslashplain.com/2026/04/28/smart-app-control/) says it starts in evaluation mode on a new
install, its block "does not offer an override", it turns SmartScreen's app reputation off while on, and a signature must
chain to Microsoft's Trusted Root program. So on a PC with Smart App Control on (Windows Security > App & browser control >
Smart App Control) the download cannot run: use the PowerShell line, which the dashboard shows beside the download.

**Code signing** (a person's decision: it costs money; nothing is bought here). A valid signature lets the installer past
Smart App Control; SmartScreen still warns about a newly signed file until it has a download history, and since 2024 an EV
certificate no longer skips that ([Microsoft: code signing options](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options):
Artifact Signing "works like OV certificates"). A `.cmd` cannot carry a signature (Authenticode covers `.exe`, `.msi` and
`.ps1`, not batch files), so signing means an `.exe` installer, signed once in CI, that reads its code from its own file
name (`ff-factory-join-<code>.exe`), since writing the code into the file would break the signature. The cheapest route is
Microsoft's Artifact Signing (formerly Trusted Signing), about $9.99 a month per that page: organisations, and individuals
in the USA and Canada only, after an identity check of a few business days (a third-party post says individual onboarding
was paused in March 2026; Microsoft's page does not say so). Without it, the `.cmd` and the line cover every PC: one warning
click with Smart App Control off, the line with it on.

### Updates over the daemon's link (w1596)

lothsahn, 2026-10-20 (w1596): "Yes, move updates and restarts onto the daemon link; drop the SSH need". The daemon's link is
outbound (its WebSocket to the portal, `machine/daemon.ts`), so a PC on a tailnet login whose policy does not let the portal
reach its port 22 (desktop-coosego) can now be updated, restarted and unloaded all the same:

1. **The portal sends `self_update`** (`server/machines.ts` `linkUpdate`) only to a daemon whose hello offers `selfUpdate`: a
   worker root install whose `root.json` names its service (`machine/selfUpdate.ts`). A daemon whose hello could not offer
   it (`root.json` unreadable then, its Dev Drive not yet attached) looks again every 30 s and sends `self_update_offer`
   once the record is back, put back from its spare copy if need be, with no reconnect (w4672). The message carries the commit, the
   form (`update`, or `tools` for the agent tools), the settings named, and the SHA-256 and size of a **git bundle of the
   portal's own checkout** at its HEAD (`server/machineLink.ts` `UpdateBundles`: a release is a worktree of a full clone,
   deploy/vm/guest/fff-update; a shallow checkout is refused, since its bundle cannot be fetched). The bundle is made once per
   commit in `data/update-bundles`: this commit's bundles are kept, and the newest one before them. So a machine updates to
   exactly the code its portal runs. **Only what the machine lacks goes** (w5593, `UpdateBundles.thin`): when its daemon's
   hello names a commit the portal's clone holds and that is behind HEAD, the bundle leaves out everything that commit
   reaches (`git bundle create ... HEAD ^<its commit>`; from HEAD's parents when it runs HEAD already, as at the agent tools
   run after its update). The update its checkout `<daemon>/src` already took put that commit there. BEAST took 35-50 KB/s
   from the portal on 2026-11-25 and never finished the 29 MB full bundle in 480 s; from its 0a239f1c to a1701f9 the
   incremental bundle is 790 KB (measured). A daemon whose checkout lacks the base refuses it ("the bundle is not one git
   can read", or "git fetch failed": `THIN_REFUSED`), and `linkUpdate` sends the full bundle in the same call, so no
   machine is left with less than the full bundle gave it. Any other refusal is not sent again that way.
   Nor is one whose git config scan timed out on the daemon (w10940: `self_update_ack` with `reason: 'scan-timeout'`,
   `UpdateScanTimedOut`; an older daemon's text is read for the same): the full bundle only gives a slow computer more to do
   at once, so the rollout sends the incremental one again later (docs/ops-worker.md).
2. **The daemon checks it before anything runs.** It downloads `GET /machine/update/<sha256>` with its own credential (the
   portal serves only the bundle it offered that machine, for an hour), checks the size and SHA-256 against the message (which
   came on its own authenticated link), runs `git bundle verify`, fetches it into the install's checkout `<daemon>/src` (git
   checks every object), checks that the bundle's HEAD is the commit named, checks that commit is on ff-factory's main on
   GitHub (w5516, `checkPublished`: an anonymous fetch of main into `refs/remotes/ff-published/main`, then `merge-base
   --is-ancestor`; the portal deploys nothing else, so a portal sending another commit is refused), and checks it out. A
   mismatch is refused with the reason (`self_update_ack`) and changes nothing. Only the link end-to-end test names another
   published branch, its own repository (daemon.json `updateOrigin`). A download that stalls (30 s without a byte) or breaks resumes from
   the bytes it has with a Range request, up to 6 tries within 8 minutes, each logged in the daemon's log with its cause
   (`machine/selfUpdate.ts` `DOWNLOAD`; w1641: beast's stalled at 7 of 18.5 MB and Node's fetch sat 300 s before it said
   "terminated"). A call that runs out keeps its bytes in `<appDir>/update/<sha256 prefix>.bundle.part`, and the next update
   of the same bundle hashes them again and asks only for the rest (w5898: beast fetched one 29.3 MB bundle four times from
   0 on 2026-11-25, reaching 16.6, 19.5, 22.0 and 8.9 MB). Each call keeps its 8 minutes. The SHA-256 of the whole file is
   still checked before anything installs: a resumed bundle that does not match deletes the part and downloads again from 0
   in the time left; a part that is empty, not a file, or not shorter than the bundle, or a resume the portal answers 416, is
   dropped the same way; a refusal keeps nothing; and only the newest part of another bundle stays beside it. Recovery needs
   nobody at the machine.
   A stall check that comes over 10 s late (the daemon's own event loop was blocked) is not a stall and gives
   the stream another 30 s (w5938), but 5 late checks in a row with nothing read between are one, and a late check past the
   8 minutes says it came late, past the limit (w5987). The portal waits 12 minutes for that answer (`LINK_ACK_MS`), and logs one that comes later with its reason.
   A link that drops in that wait ends it sooner, and a rollout's update is then sent again by itself (w11776, [ops-worker.md](ops-worker.md#after-a-verified-deploy-w887)).
   An answer the link could not carry (it was down, or it was sent less than a minute before a drop, since a dead link
   looks open for up to 45 s) is kept 30 minutes and sent again after the next hello (`ANSWERS`; w1641: at the 450f7d53c
   rollout the portal VM's Tailscale restarted 4.5 minutes into beast's update). The portal ignores a repeat, takes a
   job's report as the answer too, and logs every bundle it serves: `machine <id>: the update bundle went out in <t> s`,
   or `was cut after <n> of <size> bytes`.
3. **The job runs outside the daemon**: `<daemon>/update/job.json`, and `scripts/worker/linkJob.ts` from that commit,
   started as the OS's own (`machine/osJob.ts`), since a daemon restart ends everything the daemon started but its agent
   hosts (`Stop-FFDaemon`): the scheduled task `<service>Job` on Windows (this user, interactive, not elevated, headless, four
   hours at most, also at logon), the LaunchAgent `<label>.job` on a Mac (run at load, not kept alive), a transient
   `systemd-run --user` unit on Linux. Its output goes to `<daemon>/logs/update-job.log`.
4. **The update is the installer's own**: `worker.ts update --source <daemon>/src` with only the settings named, as the ssh
   path runs it (prerequisites first; every setting, the credential and the PATH carried; `app.new` swapped in with the old
   code kept as `app.old`; the daemon restarted; agents run on in their hosts and the new daemon adopts them, w605). It
   waits for the portal to see the new commit online, restarting once.
5. **It puts the old code back by itself**: when the portal does not see the new daemon online, not outdated, on the new
   commit, the job moves the new code to `app.failed` and `app.old` back to `app`, restarts the daemon (its agents run on)
   and waits up to 3 minutes, restarting once after one, for the portal to see the old commit online. A job a reboot cut off
   starts again at logon and only checks and puts back. The job is the watcher outside the daemon's process that the
   request asked for. A portal that refuses the daemon as a project's cell (403 "not from the hub": its daemon.json
   `portalUrl` names the cell, not `<hub>/p/<project>`) ends the wait at once and nothing is put back: the old code would
   be refused the same way, and the report says which `portalUrl` to set (w8913, docs/multi-project.md §4.6).
5a. **A sleeping laptop is deferred, not rolled back** (w9199, `scripts/worker/sleepAware.ts`). On 2026-12-14 m5, a
   MacBook on battery in Maintenance Sleep (awake a few seconds about every 15 min; caffeinate's PreventSystemSleep does
   not hold on battery), rolled back two updates whose new daemon had started and connected: the waits counted 680 to
   1037 s of sleep at a time as a silent daemon. Now, on every OS (the waits are the same TypeScript on macOS, Windows and
   Linux):
   - **Before it starts**, a Mac on battery (`pmset -g batt`) that slept in the last 30 min (`sysctl kern.sleeptime`) changes nothing and reports **"machine
     asleep on battery, update deferred"**.
   - **The waits count awake time only**: the installer's wait for the new daemon (5 min of log silence, 40 min at most)
     and the job's put-back wait read a clock that leaves out every gap where a 5 s timer fired over 30 s late (the
     machine slept or the process was frozen).
   - **A wait that saw sleep** ends after 45 min of wall time (under the portal's 90 min wait for the report): when the
     new daemon wrote a start of its own since the install (and is not crash-looping), the job reports **deferred**, the
     new code stays and nothing is put back. When it never started, the code before is put back as for any failure.
   - The report carries `deferred: 'asleep'`; the portal's rollout marks the machine **pending** ("asleep: its update job
     deferred ..."), not failed, sends the update again 15 min later (`ROLLOUT_LIMITS.asleepRetryMs`), and counts it
     current once its daemon says hello on the new commit.
   A daemon that crashes, never starts, or stays unseen for the whole wait while awake is still put back.
6. **The report**: `<daemon>/update/result.json`, sent by the daemon that runs afterwards (`self_update_report`, the new one
   or the old one put back); then the job's task or LaunchAgent is removed. The report carries the installer's lines
   (`Before:`, `After:`, any `~ key: before -> after`), never a credential (any `ffm_` token is cut to its machine id).
7. **A job that never ends is ended by the daemon** (w5938, `machine/selfUpdate.ts` `JOB_LIMIT`, `jobToEnd`, `endOverdue`):
   while a job is in flight every update and tools run is refused, so on beast, 2026-11-26, job 977d56f7 (15.5 min, the
   longest of its last 179) refused the agent tools update. At each 10 s tick, and before a new update or an unload is
   weighed, a job **staged over 10 min** (its process never took it) or **running over 45 min** whose process is gone, whose
   pid is now another program's (its command line does not name `linkJob.ts`), or which is hung (alive, its
   `update-job.log` unwritten for 15 min; the hung process is stopped, TERM then KILL) gets a failed result with the reason,
   in `update-job.log` and the daemon log (`update over the link: FAILED the daemon ended the job: ...`). The tick reports it
   and removes the job's task like any other; the daemon runs on its current code and takes the next update. A live job
   process still writing its log is never ended, however old: it is warned of once and the refusal says why. A pid whose
   command line cannot be read is never stopped, and the command line is read again just before a stop. Both clocks count
   only time the daemon was awake to look (w5983's review): a look over 3 min after the last (the computer slept, the loop
   was blocked, the daemon restarted) starts them again, so a job frozen by sleep is not taken for hung when the computer
   wakes. A staged job, or one whose process is gone, is ended only after the daemon has watched it so for 5 min, so after a
   reboot the job's own logon task resumes it (or puts the old code back) first. On Windows the stop ends the job's whole
   process tree (`taskkill /T /F`); a process that does not end is left in flight, said so, and tried again in 5 min.

**Who uses it.** The rollout after a verified deploy, for the daemon step and the agent tools ([ops-worker.md](ops-worker.md#after-a-verified-deploy-w887));
`ops_worker machine_update`, which the portal then runs itself (no ssh, no worker job) and reports to the caller's
orchestrator as a `[machine update]` message; `machine_daemon restart` (`daemon_control restart`: the daemon answers, exits,
and its supervisor starts it again, its agents running on); and `remove_machine` (`daemon_control uninstall`: a job unloads
the daemon as the ssh path did, its supervisor stopped and unregistered, its agents ended, its files kept).

**ssh stays** for a daemon from before w1596 (its hello offers no `selfUpdate`: the next update, over ssh, brings one that
does), one that is not connected (`machine_daemon start` of a stopped daemon; the rollout's put-back over ssh when a job
never reports and the machine stays offline, where ssh reaches), the portal's own host, ssh-deployed machines (not worker
roots), and the ops worker's diagnosis. A daemon that does not come back even after its job put the old code back needs
someone at the PC; the report says so ("it needs a person"), as the ssh path's did.

**Security.** Only the portal sends these, on the machine's own link, which the portal accepts only with that machine's
credential; the bundle goes only to the machine it was offered to; the code is checked against the SHA-256 and size the link
gave and the commit git computes, before anything runs; the job runs as the daemon's own user, never elevated; nothing is
printed or logged with a credential in it.

**The install record has a spare copy, and a connected daemon is never sent to ssh** (w1918). LothLaptop's V: was reset to
an empty drive on 2026-10-23. `V:\ffw\root.json` went with it, the daemon on D: offered no update in its hello, and
machine_update and the rollout handed out ssh to a PC that joined without it: port 22 timed out, and nothing said why
(lothsahn: "Make sure you can do updates over the machine protocol"; "Let's do the root.json backup and have the daemon be
smart enough to automatically reinstall it in v: if the V: ever gets reset"). Now:

- **The spare copy.** Every manifest write also writes `root-backup.json` in the daemon's folder (`worker.ts` `writeManifest`),
  which for a root on its Dev Drive is the host folder (`D:\work\ffw\daemon`). The daemon also keeps that copy in step with
  `root.json` every 10 s (`machine/selfUpdate.ts` `keepRootJson`), so an install from before this gets one at its first start.
- **The put-back.** For a root on its Dev Drive (`devDrive.rootOnDrive`), the daemon puts `root.json` back from the spare
  copy when it is missing or unreadable. It does so before its hello, before each update or unload over the link, and every
  10 s once the drive is there again, making the root's folder again if needed. A drive that is not attached cannot be
  written to, so the next look tries again. The repo and the sandboxes are made again afterwards: the next update clones the
  repo, and the pool remakes each free sandbox whose folder is gone ("The whole root on the Dev Drive" below).
- **No silent ssh.** A daemon that is connected but offers no update over its link (no `root.json` and no spare copy) is
  neither updated nor handed to ssh. machine_update refuses, and the rollout marks it failed. Both name the file that is
  missing and what to do (`server/machines.ts` `linkProblem`). ssh stays the way back only for a daemon that is not connected.
- **`readManifest` ignores a UTF-8 byte order mark**, so a hand-written `root.json` saved by PowerShell 5.1's `Set-Content`
  reads as JSON.

**Tests**: `server/machineLink.test.ts` (a real daemon and portal over WebSockets: the update and its report, a second one
refused while a job runs, a failed one put back, the incremental bundle and its fall back to the full one (w5593), a timed-out config scan (w10940), who may fetch the bundle, a wrong size, SHA-256 or commit refused, a
restart, an unload, a daemon outside a worker root left to ssh), `scripts/worker/linkJob.test.ts` (the job: an update, a put
back, a put back that cannot move the folders or does not come online, a reboot, the tools and unload forms, the OS job's
task XML, LaunchAgent and systemd-run line), `server/machineRollout.test.ts` and `server/opsWorker.test.ts` (the link path,
with no ssh at all), and `scripts/worker/test/link-e2e.ts` on CI's real Windows and macOS runners (worker-update.yml): the
real installer, supervisor, daemon and job, an update, one whose daemon exits at start and is put back by its job, a
restart and an unload.

### The check after an update, its rollback and the second look (w11146)

After a verified deploy's update the rollout (`server/machineRollout.ts`) has the machine's daemon run the pinned Claude Code
CLI once (`server/claudeSmoke.ts`: `claude --version`, then a one-turn session). On 2026-12-24 BEAST was recorded as failed
and not put back while it was healthy, on the new code. Since w11146:

- **A slow first run is no failure.** `claude --version` gets 30 s, then one more try of 60 s (`CLAUDE_VERSION_TRIES_MS`; it
  was one try of 15 s). Only a time-out is tried again: a program that is missing, corrupt or exits non-zero fails at once. The
  error says which it was: "timed out after 30 s, then after 60 s" with what the program said, or its own error and exit code.
  The session after it is the same: 70 s, then one more try of 140 s (`CLAUDE_SESSION_TRIES`), only after a time-out. Its error
  says whether the session had started. On 2026-12-24 one try of 70 s put BEAST back while its disks were 100% busy.
- **A rollback names one commit only**, over the link and over ssh. The portal keeps, per machine, the last verified commit on
  which that machine passed its Claude check (`verified` in the rollout's own state file, `verifiedOf`), written when the next
  rollout starts and never from what a daemon says it ran. A machine that failed, was offline or skipped, was found already on
  the commit, or whose check was skipped keeps its older record, or has none and then no rollback. Over the link
  `UpdateBundles.prepareRollback` refuses any commit that is not exactly that record, in full, and an earlier commit of the
  portal's own code; every other request still gets HEAD or nothing. The daemon's own check that the commit is on GitHub's
  `main` is unchanged. The bundle is made in a scratch repository that borrows the portal's objects, so the portal's checkout
  never moves. It puts back code only: a rollback with agent tools or settings is refused.
- **A check the portal's restart cut short is made again** (`checkDue`): the machine counts as updated once it passes.
- **The report says what runs now.** After a rollback the entry no longer keeps the update's own "After:" and "The portal sees"
  lines; it has the rollback's, as "rollback: After: …" (`putBackSummary`). BEAST's entry of 2026-12-24 22:03Z had named both
  commits. An agent the portal itself stopped during the update (idle too long, its request closed) is counted as "stopped by
  FF Factory itself meanwhile", not under "AGENTS THAT ENDED": that day all 9 agents named there were such stops.
- **A rollback that did not run says why**: "Rollback: failed (<reason>)" in the report and the portal's log.
- **The second look.** A machine whose check and rollback both failed is checked again 5 minutes later, then after 10 and 20
  more (`ROLLOUT_LIMITS.recheckMs`, `rechecks`), while it is online and no timed run holds it. Nothing is installed or
  restarted. A pass records it as updated, naming the first failure; the canary's pass also lifts the halt it caused, so the
  machines that halt skipped are updated. After the third failing look it stays failed. No look is made once the portal runs
  newer code, and a machine whose rollback goes through after a look that passed is recorded as failed and put back.

### The tailnet (w1592)

Since w1596 a PC that joins with a code needs nothing here: the portal updates it over its daemon's link. The block below is
only for a machine the portal should also reach over ssh (the ops worker's diagnosis, or a daemon from before w1596). The
portal reaches machines over ssh only through the tailnet policy's `tcp:22` grant from `tag:fff-portal`; a tailnet admin
adds this once (Access controls; [RUNBOOK](../deploy/vm/RUNBOOK.md) section 1 has the
rest of the policy). `<owner logins>` are the people who may tag a PC at its join (an admin always may):

```jsonc
"tagOwners": { "tag:fff-portal": ["autogroup:admin"], "tag:fff-worker": ["autogroup:admin", "<owner logins>"] },
"grants": [
  // ...the grants already there, then:
  // a tagged worker keeps what a member device had: people's devices reach it, it reaches them and the other workers
  { "src": ["autogroup:member", "tag:fff-worker"], "dst": ["tag:fff-worker"], "ip": ["*"] },
  { "src": ["tag:fff-worker"], "dst": ["autogroup:member"], "ip": ["*"] },
  // it reaches the portal's HTTPS
  { "src": ["tag:fff-worker"], "dst": ["tag:fff-portal"], "ip": ["tcp:443"] },
  // and the portal reaches it over ssh, and nothing else
  { "src": ["tag:fff-portal"], "dst": ["tag:fff-worker"], "ip": ["tcp:22"] }
],
"tests": [ { "src": "tag:fff-portal", "accept": ["tag:fff-worker:22"], "deny": ["tag:fff-worker:443"] } ]
```

Then an admin tags the PC in the admin console (Machines, the PC, Edit ACL tags); the bootstrap no longer offers it. Without the block, an admin names the PC in the existing grant instead and
turns off its key expiry, as for the machines added before.

### Updating

**What an update carries is the same for every worker** (w6996, [the rule](#one-build-for-every-worker-and-every-os-w6996)):
a problem solved on one machine is solved in the shared code, the installer or this update, so every worker gets it here; a
setting only one machine has is sizing in its config file, or it is a rollout stage the plan ends.

**A portal update does not need a worker update** (w605). The portal and the daemon are versioned by their protocol
(`server/machineProtocol.ts`), not by commit: a daemon from another commit whose protocol the portal drives (7 and up
today) shows "update available" and keeps taking, starting and resuming agents ([machines.md](machines.md),
"Versions"). The portal says once, in a `[machines]` line, that an update is available. Only a protocol out of range
(outdated) stops new agents there until the install is updated.

**Over the daemon's link first** (w1596): a worker root machine whose daemon offers it is updated by the portal itself,
[Updates over the daemon's link](#updates-over-the-daemons-link-w1596); everything below is the ssh path, which stays for a
daemon from before w1596 and one that is not connected. **The ops worker runs the update, and any installer rerun; a person never does** (lothsahn, 2026-10-10, w855: "don't ask ben to run installers.  Update your instructions.  Stop doing that.  When we say update the machines, do the update, including installers if necessary"). The commands below are what [the ops worker](ops-worker.md#updating-and-re-running-a-machines-installer-w855) types over ssh. A request that needs one (a daemon update, a sandbox count, an agent or editor limit, a reinstall) is sent to it by the requester's orchestrator, with `ops_worker machine_update` (`machine`, `max_sandboxes`, `max_agents_per_sandbox`, `max_unity`, and the `work_id` of the person's own open request that asks for it). The dispatcher and the orchestrators never ask a person to run these. **After a verified portal deploy the portal runs this update itself on every worker-root machine** (w887, [ops-worker.md](ops-worker.md#after-a-verified-deploy-w887)): no request, no `machine_update` call, no setting named, and the machines that were offline follow when they come back. The same rollout then publishes the latest agent tools on each of them ([The agent tools](#the-agent-tools-w1476), w1476).

**One update at a time, and a broken app put right by the next one** (w7121). On 2026-11-29 LothDesktop's link update job
and a hand-run `install.ps1 -Update` 15 s later both built `<daemon>/app.new` and swapped it into `app`: `app` was left
without its `machine/` code, the supervisor died on "Cannot find module ...\app\machine\daemon.ts", and a person renamed
`app.old` back. Now every updater on every OS (the installer's update, reinstall and an install over an existing daemon,
which `install.ps1` and `install.sh` run, and the link update job around its update and put-back) takes the daemon folder's
update lock, `<daemon>/update.lock` (`scripts/worker/updateLock.ts`): an exclusive create holding the holder's pid, its
start time and what it is. A second updater waits for the first, saying who holds it once a minute, up to 15 min. A lock
whose process is gone, or whose pid is now another process (its start time differs), is broken. **Warn unless the machine
is set to enforce** ([below](#the-update-locks-mode-is-per-machine-w7121)): past the 15 min an update says "would be
refused under enforce" and goes on without the lock, as every update did before. And an `app` with no good code (no
`machine/daemon.ts` or `VERSION`) while `app.old` has it is put back by itself (`scripts/worker/codeHeal.ts`): the
installer's update does it first and again after a swap that failed, the link job's put-back does it whatever commit
`app.old` is, and a job that finds another update's good code online reports that instead of "needs a person".

<a id="the-update-locks-mode-is-per-machine-w7121"></a>**The update lock's mode is per machine** (w7121). It is daemon.json's
`updateLock`, `warn` or `enforce`; unset is warn, so no machine changes until it is set. Set it with `ops_worker
machine_update update_lock warn|enforce` (the installer's `--update-lock`, `-UpdateLock` on Windows). Under enforce, an
update that finds a live updater holding the lock after the 15 min wait is refused and changes nothing. A stale lock (dead
pid, or a pid with another start time) is still broken, so a crashed updater never locks a machine out and nobody needs to
be at it. A lock that no live updater is known to hold (a stale one this user cannot remove, or a lock file that cannot be
read) is waited for the same 15 min and then gone past with a warning naming the file, in both modes (w7192); so is a
stale one whose crashed breaker left a `.break` guard this user cannot remove, the warning naming the guard (w7198). A
lock file that cannot be read only now is judged by the last holder read from it: while that process still runs, enforce
refuses as for any live holder (w7198). To leave
enforce while a live updater is stuck holding the lock: a switch back to warn is an update itself and is refused too, so
end the stuck process (a hand-run installer has no deadline of its own); its lock is then stale, and the next update
breaks it. The link job's put-back after a failed update stays ungated. The mode is read from daemon.json before the update
writes its own, so a switch takes effect from the update after the one that sets it. The portal's ssh deploy reads the
same setting on the machine (`updateLockHold.ts`): under enforce its holder answers `FFLOCK refused` and the deploy stops
before it copies anything (`stopIfRefused`); a holder that cannot run at all is still gone past with a warning. Switching any
machine to enforce needs lothsahn's go, LothDesktop first.

**An updater that ends leaves no lock** (w7331). On 2026-11-30 an elevated ssh update of LothDesktop, run by the ops
worker as a background job of its turn (`ssh <machine> 'powershell ... install.ps1 -Update ...'`), was ended mid-run
when the ops worker's next job began: its ssh client closed the session at 20:55:12 UTC (LothDesktop's OpenSSH/Operational
log, "disconnected by user", the same second the portal journal shows the new job), 13 minutes after the update's last
line (the second `giveRoot` pass prints nothing). Its `finally` never ran, so `update.lock` named its dead pid until the next
update broke it as stale at 01:15 UTC: no update was held or refused, under enforce. Now, while a process holds the lock,
its own ends release it too: `exit` (a normal end, `process.exit`, or a crash on an unhandled error such as EPIPE on a
closed session), and SIGINT (Ctrl-C) or SIGHUP (its console or terminal closed) unless the process's own code handles
that signal (the reinstall's, review r401, which then decides; otherwise the signal is raised again and the process ends
as before), on every OS. `nohup` does not keep a node updater alive on macOS or Linux: node resets a SIGHUP its parent
ignored to the default at startup (measured on CI, node 24, review w7333), so detach it with `setsid` or a service
instead. A kill that no process sees (TerminateProcess on Windows, SIGKILL) still leaves the file, and the next take
breaks it as stale, as here. Whether LothDesktop's updater crashed on its next write
(which the `exit` release now covers) or was ended by Windows with its ssh session (which it cannot) is not known: it
printed nothing in its last 13 minutes, and either way the stale-lock break is what cleared it. A person or the ops worker runs a
hand or ops update over ssh (a worker never does: its ssh is refused, w7344, and it hands the update up) in the foreground of one call, or detached from the session (a scheduled task, `setsid`), never
as a background job of a turn that can end: ending the client ends the update partway.

**The portal's ssh deploy takes the same lock** (w7143). `server/machineDeploy.ts deploy` (add a machine, or redeploy one,
on a Mac or a Windows PC) builds `app.new` and swaps it in too, so it holds `<daemon>/update.lock` from before it copies the
code until the swap is done. The lock is taken on the machine itself, by `scripts/worker/updateLockHold.ts`, which the
deploy ships with the lock's code into `<daemon>/update-lock-code` and runs in a session of its own for the deploy's length
(`server/updateLockRemote.ts`). Warn, as above: it waits up to 15 min for another updater, then goes on and says so in the
deploy's steps; a holder that cannot run (no node, a session that fails) is also gone past with a warning. It lets go when
the deploy writes its own release file, `<daemon>/update-lock.<deploy>.release` (one per deploy, so two overlapping deploys
cannot remove each other's), and with nobody at the machine when the portal dies mid-deploy (the session ends: a Mac's
holder gets SIGHUP and its stdin closes) or, where a session's end does not reach it (a Windows PC: measured, the holder
outlives its PowerShell session), when the deploy stops renewing (w7189): the deploy touches its own
`<daemon>/update-lock.<deploy>.renew` every 2 min while it runs, on the Mac and Windows alike, and the holder lets go once
that file is 7 min old, so a portal that dies mid-deploy holds a machine's lock at most 7 min after the take. A failed
renewal is said in the deploy's steps and tried again at the next one. The last stop is 40 min after the take (with the
15 min wait first, a holder lives up to about 55 min). A lock code that cannot be read is gone past with a warning like a holder that
cannot run. Linux PCs are never deployed over ssh (`deploy` sends them to `install.sh`), so the installer's own take covers them.
The link job's put-back (`linkJob.ts putBack`, its rollback when the portal does not see the update through) still swaps `app.old` back
after a warn, without the lock: it is the recovery for a machine nobody is at, and skipping it there would leave the failed
daemon in place.

**To update a worker, run its update** (w613). It is one command. It asks nothing, so it runs the same at the machine and
over ssh (the orchestration worker's path, [ops-worker.md](ops-worker.md)). It is as safe to re-run as the install:

```bash
# a Mac, as the account the daemon runs as (locally, or over ssh with no keychain):
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.sh)" -- --update --ref <commit> --root /Users/Shared/ffw --machine-config warn
# from a checkout of ff-factory instead:
bash scripts/worker/install.sh --update --root /Users/Shared/ffw --machine-config warn
```

```powershell
# Windows, as the account the daemon's task runs as: a normal PowerShell, or an ssh session (elevated or not):
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.ps1))) -Update -Ref <commit> -Root D:\ffw -MachineConfig warn
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\worker\install.ps1 -Update -Root D:\ffw -MachineConfig warn
```

**The installer's log and its window** (w8016). Every run of `install.ps1` and `install.sh` (an install, `-Update`,
`-Reinstall`, `-Tools`) writes its whole output, the daemon code's lines included, to
`<root>\logs\install-<yyyyMMdd-HHmmss>-<random>.log` (`<root>/logs/...` on a Mac or Linux PC), keeps the newest 30 there,
and prints that path as its last line: "This run's full output (no secrets in it): <path>". A run refused before the root
holds an install (no `root.json` yet) writes it to the temp folder as `ff-worker-install-*.log`, and moves it into
`<root>\logs` if the install got that far. The credential is never written: the installer hands it to the daemon code on
its stdin, and any `ffm_...` token a line carries is written `ffm_(hidden)`. Run the documented way at a person's
PowerShell prompt (the `& ([scriptblock]::Create((irm ...)))` line above), the installer no longer closes the window when
it ends: it returns to the prompt with its exit code in `$LASTEXITCODE`. Run with `-File`, `-Command`, `-EncodedCommand`,
`-NonInteractive` or from a pipe (the portal's rollout, the ops worker, CI, join.ps1), it still exits with that code, so
the caller sees it as before. Before w8016 the window closed at the end, and with it the only copy of the output.

Every update typed by hand carries `--machine-config warn` / `-MachineConfig warn` (w7030): only an update over the
daemon's link puts daemon.json back if it fails, so any other update only reports the machine config
([machine-config.md](machine-config.md), "The recovery"). Enforce is set over the link, with ops_worker machine_update.

**`<commit>` is the portal's own full commit** (w5516, the w5452 security audit's finding 11): the `commit` field of
`curl -fsS <portal>/api/health` (`server/version.ts` `portalCommit`), which only the tailnet, the portal's own computer and
a signed-in browser are told (w10947). The installer is fetched at that commit and told to
install exactly it, never main's head, which may hold code nobody verified yet. With a 40-character commit as `--ref` /
`-Ref` the installer fetches that commit alone and checks it is what it got (`HEAD` equals it), the update checks out that
commit and refuses one that is not on ff-factory's main as GitHub has it (`scripts/worker/worker.ts` `updateSource`), and a
7-to-39-character id is refused (it could name another commit). Without `--ref` an update goes to the portal's commit as
before. The rollout (`server/machineRollout.ts`) writes these commands itself from the verified deploy's sha, and counts an
update done only when the daemon says hello on that commit (`checkEnded`). A join (`scripts/worker/join.sh`, `join.ps1`) is
served with the portal's commit written in (`server/machineJoinHttp.ts` `PORTAL_COMMIT_MARK`) and pins the same way.

**From today's daemon** (the first rollout of this change): the ssh form is written by the new portal, so it fetches the new
installer at the verified commit whatever the machine ran before. Over the link, an older daemon checks the bundle and its
commit as it always did and installs the portal's commit; from then on the daemon also checks every commit it is sent is on
GitHub's main before it checks it out (below), so the next update is held to it.

Both run `node scripts/worker/worker.ts update --root <root>`. What it does (each from what the ops worker hit
reinstalling beast and m5 on 2026-10-07, f3f19c0 → 9ea8476):

- **It asks nothing and reads the install.** `root.json` gives the machine, the portal, the service name and the
  repo, and `daemon.json` gives the settings. **The credential** is the machine's own `secrets/machine-token`: nothing is
  asked for, issued or printed, and no `--credential-stdin` is needed. Before, a plain re-run needed the credential
  piped in.
- **It carries every setting.** The update uses the migration's `carry` (`planUpdate`, `daemonJson`): BEAST's 6-agent
  total, protected paths, the Library seed and block clone, below-normal editors, the disk guard, cleanup, the Unity
  paths and the test-install options. `--max-sandboxes`, `--max-agents-per-sandbox` and `--max-unity`
  (`-MaxSandboxes`, …) change only what they name. It prints the settings that changed, `~ key: before -> after`.
  Before, a plain re-run rewrote `daemon.json` and dropped the tuned settings.
- **The editor and agent limits a daemon runs by are the portal record's** (w2474). The portal's welcome carries them
  (`server/machines.ts` `setRootSettings`; `machine/daemon.ts` `currentPool` prefers it to `daemon.json`), and a hello
  takes back only the sandbox count (`adoptLayout`). So `--max-unity` or `--max-agents-per-sandbox` alone change
  `daemon.json` and nothing the daemon uses: biscuit kept 2 editors after `machine_update max_unity 1` on 2026-10-28.
  `ops_worker machine_update` now also sets them on the record, which reaches the daemon at once; `add_machine
  max_unity` does the same without an update.
- **It fetches nothing of the game repo.** The root's clone is kept as it is, and the daemon fetches with the user's
  own credentials when it next makes a sandbox. Over ssh a Mac's login keychain is out of reach, and the install's
  `git fetch origin` failed on m5 for that reason.
- **The daemon code** is ff-factory, which is public. It is fetched anonymously into the root's `daemon/src`, with no
  credential helper and no prompt, at **the commit the portal runs** (`/api/health`), so the daemon matches its portal.
  `--daemon-ref main` (`-DaemonRef`, or `--ref` for `worker.ts`) takes another ref. `--source <checkout>` (`-Source`)
  installs from a local ff-factory checkout with no download at all. If the fetch fails, the update stops before it
  changes anything and says so.
- **On Windows, an elevated session is fine.** An administrator's ssh session is always elevated (BEAST's was). The
  update gives what it makes to the user the daemon's task runs as (`icacls /setowner`, the install's `--owner`, as the
  portal's ssh deploy does). It refuses when the task runs as another user than the session's. The install's guard
  against elevated runs stays: its purpose is that files an elevated shell makes belong to Administrators and the
  daemon's non-elevated git then refuses the clone. Giving them back to the task's user is what removes that risk.
  What it walks (w8015, w8045, w8082): a loose file is given without `/T`, a link never, the daemon's retired app copies
  never; `cache` and `cache-medium`, which only the daemon's LeastPrivilege task and its workers write (as that user),
  are not walked: the update reads the owner of their folders (each child, and each `cache/slots/<sandbox>` and its tool
  folders) by SID in one PowerShell, and gives a folder whole only where it is not the user's. On LothDesktop the walk
  of `V:\ffw\cache` had covered 7.2 million entries, all owned right.
  **One process for the trees with links (w8156).** givePlan splits every folder holding a link into one icacls per entry,
  and each slot home (`claude/ff-slots/<slot>`) holds a `projects` junction. On LothDesktop that was about 1,700 icacls
  processes at 2 to 3 a second: 686 s of a rerun that had nothing to change. `giveRootSteps` now walks the worker Claude
  folder as one tree, and since w11194 every other tree of the root, in one Windows PowerShell (scripts/worker/ownerWalk.ts).
  That walk skips every reparse point (it neither gives nor enters a junction or symlink, the same rule as givePlan),
  reads only each entry's owner, and writes the owner only where it is another account's, with SeRestorePrivilege. It
  writes no access list. It says progress every 5 s and its time at the end. What it could not read or give, it names (an
  entry it could not read or give is given alone, a folder it could not list whole, always through givePlan); if it does
  not finish, every step it had goes through icacls (givePlan) as before.
  **Private temp folders stay open to their owner (w11194).** Python's temp folders give their owner rights only through an entry for
  `OWNER RIGHTS`, and Windows makes that entry count no longer whenever an owner is written, even the same one. The root's folders without
  links went through `icacls /setowner /T`, which writes every entry's owner: each elevated run locked such folders under `tmp` to
  the very account that made them. The walk writes no owner that is right already, and where it does write one beside such
  an entry it writes the list with it. Measured on BEAST: 12,635 files in 4.3 s by the walk, 1.8 s by icacls.
  Measured on BEAST, on a copy of 54 slot homes (27,810 files): old route 39.8 s then 24.2 s, the walk 2.6 s then 0.7 s.
  **Every update makes the helpers an install makes (w6913).** There is one install path per OS and an update is that
  installer run again: the firewall rules (the agent node's tailnet only), the player-slot file and the portal's key
  (written only where an sshd already answers, never turning one on) are made by every update, whatever root.json
  remembers, so a machine that joined without them gets them on its next normal update. `--no-firewall` and `--no-ssh`
  (`install.ps1 -Update -NoFirewall`/`-NoSsh` too) still leave one out for that run, and a test install (daemon.json `leftovers` false, unless root.json's `testInstall` is false, w7042) keeps only what it made; dropping `leftovers` makes a test root an ordinary one. An update that is
  elevated, or run at the PC, takes the step with no prompt or with the person's own. One the portal sends over the
  daemon's link (no console, not elevated) reads the helpers first: when something is positively off (never on an
  `unread` read alone) and `helperHeal` is on (the default), it asks for **one** administrator prompt on the PC's desktop,
  waited for 5 minutes. Declined, failed or unanswered, it writes `<root>/helper-heal.json` (when and what was off) and
  asks again only when something new is missing (lothsahn: "One admin prompt that fixes everything; if declined, don't
  ask again until something new is missing"); the machine's card keeps saying so. `install_helpers` is gone.
  The read log's elevated helper (the SYSTEM task `FFFactoryReadLog`, w6599, [worker-fence.md](worker-fence.md)) is one
  of these steps on every Windows PC but a second instance (a firewall suffix): every install and update re-makes it, and
  an unattended update counts `readLogTask missing` as drift to heal: read unelevated through the Task Scheduler, the task
  counts as there only when it runs as SYSTEM from `<ProgramData>\FFFactoryReadLog\bin` (w7091), not by its name alone.
  On a Mac the same administrator step (sudo) builds the read log's root helper, the LaunchDaemon
  `com.finalfactory.readlog` (w7024, [worker-fence.md](worker-fence.md#the-read-log-on-macos-w7024)); an update with no
  terminal says its command, `worker.ts read-log-helper --root <root>`, instead. The person also gives `/usr/bin/eslogger`
  Full Disk Access once.
- **On a Mac, the PATH keeps its order.** The new LaunchAgent plist keeps the old plist's PATH entries first, in their
  order, and adds only folders that are new, with one exception: the pinned git-lfs folder (`<root>/daemon/git-lfs-<version>`,
  w6924) always goes first once it is placed, so it wins over the computer's own (Homebrew's in `/opt/homebrew/bin`). An
  install whose git-lfs download failed wrote a PATH without it; the next update that places it puts it in front of the
  old entries, which keep their order behind it (w7325). A Linux unit's PATH follows the same rule. m5's `~/.unity/bin` had moved to the end. On Windows the task carries no
  environment of its own (its XML has a user and an action only), so there is nothing there to keep. The task's user
  stays.
- **It checks every prerequisite before it touches anything** (w629). git, git-lfs, node, Claude Code, the portal,
  the limits: all are checked before the code is fetched and before the daemon is stopped. On a failure the daemon
  keeps running what it ran, untouched, and the update exits 2 with each problem and "the daemon was not touched".
  On m5, on 2026-10-07, a run that found no git-lfs still restarted the daemon and then reported success.
- **It finds the tools where they live, off an ssh session's PATH** (w629). A non-interactive ssh session's PATH is
  short (m5's `ssh benryding@m5` had `/usr/bin:/bin:/usr/sbin:/sbin`, and git-lfs 3.7.1 was in `/opt/homebrew/bin`).
  The installer adds the standard folders that exist and are missing, for its own run only:
  - on a Mac, `/opt/homebrew/bin`, `/opt/homebrew/sbin` and `/usr/local/bin`, first, as a shell has them;
  - on Windows, Git for Windows (`Git\cmd`, `Git\mingw64\bin`) and `nodejs` under Program Files, last;
  - Claude Code's own folders, last: `~/.local/bin`, and on Windows npm's `%APPDATA%\npm` too.

  This is `install.sh`, `install.ps1` and `worker.ts withStandardPaths`. The daemon's own PATH is not this: it is the
  LaunchAgent plist's, from the user's login shell (kept in its order, above), and on Windows the user's logon
  environment.
- **It restarts the daemon, and succeeds only on the commit it installed.** The install stops the old daemon (its
  agents keep running in their hosts, below), installs the new code and starts it. If the install stopped before the
  new code was in place, nothing is restarted and the update fails, saying which code the daemon has. Otherwise it
  waits until the portal sees the machine online running the commit installed (`/machine/whoami` reports the daemon's
  commit and whether it is outdated, a portal from w613 on). If the portal does not, it restarts the task or
  LaunchAgent once (the ops worker had to run that by hand on beast) and waits again. It ends with:
  - what ran before and after;
  - the settings changed;
  - the credential reused;
  - what the portal sees.

  **Exit 0 only when the portal sees the daemon online, running that commit, and not outdated**
  (`updateVerdict`). Anything else exits 1 and says what the daemon runs: "m5's daemon still runs 9ea8476, not
  22b5f8b…". A portal that does not report the daemon's commit confirms nothing, so that also exits 1.

**An update does not stop running work** (w605). Each agent process runs in an agent host of its own
(`machine/agentHost.ts`), started detached from the daemon, so it outlives the daemon ([machines.md](machines.md),
"Agents outlive their daemon"). The update (and a re-run of the install) stops only the daemon and its supervisor (`Stop-FFDaemon` without `-Agents`
on Windows, `launchctl` on a Mac). Agents mid-turn carry on: their shells, builds and players keep running with their bench
tickets (w10523, [unity-lifecycle.md](unity-lifecycle.md)), and so do
idle agents' processes. Unity editors keep running as before. The new daemon finds the hosts in
`<root>\daemon\hosts\`, takes them back, forwards to the portal whatever they recorded meanwhile, and their turns
report to the portal as if nothing happened. An agent whose host is gone (the computer restarted, it crashed) is resumed
by the portal with its conversation (`claude --resume`) if it was mid-turn, and otherwise on its next message.

- **The first update onto this version still stops running agents**: a daemon from before w605 runs its agents
  inside its own process, so they end when it stops. The portal resumes the mid-turn ones as before; idle ones show
  stopped and come back on their next message. Every update after that keeps them.
- A stop (`machine_daemon stop`, or `Stop-FFDaemon -Agents`) and the uninstall still end the agents.

Measured on BEAST (2026-10-07), with a throwaway install (`-Service FFW605Test`, a scratch root, a tiny game repo)
against the throwaway portal (`scripts/worker/test/portal.ts`, which can now start a worker: `POST /agent`) and real
Claude Code agents on BEAST's own login:

1. Installed from ff-factory main at 7162d69 while the portal ran ca4a133 (same protocol 8): the machine showed
   "update available: it runs 7162d69, this portal ca4a13329", and a new agent there started and answered.
2. Re-ran the installer from ca4a133 (the first update onto agent hosts): it took 11 s, and the old daemon's idle agent
   ended with it, as expected.
3. A new agent started a 100 s command (Claude Code put it in the background). Re-running the installer took 12 s. The
   new daemon logged "agent host 9658a61e (pid 58208) adopted: idle, live", and the command's end woke the agent in the
   same process, which went on and reported "DONE-W605" to the portal with no resume message.
4. The same agent ran a 100 s command in the foreground, and the installer ran again (9 s) during it. The new daemon
   logged "adopted: running, live". The command printed its line, and the agent answered "DONE-FOREGROUND" from the
   same host process. The transcript's 22 events are in order, none twice.
5. The uninstall ended the host and left nothing of the install ("Nothing of the wtest install remains").

**An agent whose process did end keeps its sandbox** (w613). This covers the first update onto agent hosts, a computer
restart, and a crash. The portal marks the agent `heldSince` when its daemon goes away under it, and `list_sandboxes`
shows it "Stopped (its daemon restarted at …; its sandbox is kept for it until …)", not FREE. New work does not take
that sandbox until the agent is messaged, `stop_agent` releases it, the new daemon takes the agent back alive, or 30
minutes pass (`HOLD_PLACE_MS`; a day until w656). After that the release pass releases the sandbox when the worktree is
clean and places the agent again when it resumes (docs/machines.md, "Released sandboxes"). A dirty worktree keeps the
sandbox held, and `list_sandboxes` says why. On LothDesktop at 08:29 UTC on 2026-10-07, the update stopped Ben's 77956901, which had no
check-in, and slot2 showed FREE.

### Mac and Linux: one installer, the same steps (w6919)

Part of w6913 ("one installer per OS; updating = re-running it"). On a Mac or Linux PC `join.sh` and `install.sh` take the
same steps, so a re-run of either updates what is there.

**The tools** (`scripts/worker/tools.sh`, sourced by both; `ff_tools <root>`). One pinned set, the same on every machine of an OS:

| Tool | Where it comes from |
|---|---|
| node | nodejs.org's build of `AGENT_NODE.version` (`server/agentNodePin.ts`, v24.22.1 today), checked against the SHA-256 pinned in tools.sh for darwin-arm64, darwin-x64, linux-x64 and linux-arm64, unpacked at `<root>/daemon/node-<version>` (the folder Windows uses), stamped `.ff-pinned` with that SHA. Its tarball is kept in `<root>/daemon/node-package` so a repair needs no download. **Its `bin` is first on agents' PATH after `unity-slot`** (w7004: `agentNode.ts` `pinnedPosixNode`, once `bin/node` is a file that answers the pinned version, looked at again each minute until then, 30 minutes after one that did not answer `--version` in 10 s; the drift check's `agentNode` line reads the same file). Only where the daemon's configured folder (`appDirOfConfig`) is `<root>/daemon` (w7193): the worker fences give back reads under the configured folder only, so with any other folder the node is not put on agents' PATH and the daemon logs why. Without it, agents keep the computer's node, as before. |
| Python (w6923) | python-build-standalone's `install_only` build of `DAEMON_PYTHON.version` (`server/daemonPythonPin.ts`, 3.13.17 today, the version Windows pins; release 20261021), checked against the SHA-256 pinned in tools.sh for each of the four, unpacked at `<root>/daemon/python-<version>` (the folder Windows uses, already in the read fence), stamped the same way, its tarball kept in `<root>/daemon/python-package`. The daemon runs its own scripts with `<that folder>/bin/python3` when it is there (`machine/evidenceGate.ts` `trustedPython`; `FF_PYTHON` still wins), else with the `python3` on its trusted PATH, as before. It must import `ssl` and `sqlite3` and say the pinned version to be used. |
| git 2.48+ | the computer's own (there is no portable build); offered through Homebrew on a Mac, else named with its install line. |
| git-lfs (w6924) | git-lfs's static release build of `GIT_LFS.version` (`server/gitLfsPin.ts`, 3.8.1 today), checked against the SHA-256 pinned in tools.sh for each of the four (a zip on a Mac, a tar.gz on Linux), unpacked at `<root>/daemon/git-lfs-<version>` (given back by the read fence, `daemonReads.ts` `FENCE_READ_ALLOW`), stamped the same way, its archive kept in `<root>/daemon/git-lfs-package`. That folder goes first on the installer's PATH and on the daemon's (the LaunchAgent's or unit's PATH, on a fresh install and on every update, `unixTools.ts` `pathWithFirst`), so the daemon and its agents run it when git asks for `git-lfs`. Without it, the computer's own, offered through Homebrew on a Mac, else named as missing. |
| uv, with uvx (w7004) | astral-sh's release build of `PINNED_UV.version` (`server/uvGhPin.ts`, 0.13.10 today), checked against the SHA-256 pinned in tools.sh for each of the four (a tar.gz each), unpacked at `<root>/daemon/uv-<version>` (`uv` and `uvx`), given back to reads by the read fence (`daemonReads.ts` `FENCE_READ_ALLOW`, w7004 step 3a) so the agents can run it, stamped the same way, its archive kept in `<root>/daemon/uv-package`. **The daemon runs it, and its folder is first on agents' PATH after the node** (w7004 step 3b: the Unity MCP's uvx, the cache warm-up, the prune and the agents' own `uv`, once both programs are files; see step 8a). |
| gh (w7004) | GitHub's release build of `PINNED_GH.version` (`server/uvGhPin.ts`, 2.106.0 today), checked the same way for each of the four (a zip on a Mac, a tar.gz on Linux), unpacked at `<root>/daemon/gh-<version>` (`bin/gh`), given back to reads the same way, kept in `<root>/daemon/gh-package`. **The daemon runs it, and its folder is on agents' PATH after the uv's** (w7004 step 4: the gh-app shim, `ff-pr`, agents' shells and the daemon's own gh, once `bin/gh` is a file; see step 8a). |
| Antigravity CLI, `agy` (w8014, w9251) | Google's release build of `PINNED_AGY.version` (`server/uvGhPin.ts`, 1.5.30 today; github.com/google-antigravity/antigravity-cli), checked against the SHA-256 pinned in tools.sh for each of the four (a tar.gz each, digests from GitHub's own asset digests), unpacked at `<root>/daemon/agy-<version>` with the archive's one program, `antigravity`, moved to `bin/agy` (the name Google's own install.sh gives it), given back to reads by the read fence, kept in `<root>/daemon/agy-package`. **Its folder is on agents' PATH after the gh's** (`pinnedAgy`, logged `agy: the pinned Antigravity CLI 1.5.30 at <path> (w8014)` once per daemon start); the daemon never runs it and no agent is routed to it. Windows: `<root>\tools\agy\bin\agy.exe`, placed and stamped as the gh (step 8a). The CLI updates itself in the background where it can write its own file; each install and update puts the pinned one back. Its sign-in and settings live in the user's `~/.gemini` (`antigravity-cli/`), not in the root. |
| ShellCheck and gitleaks (w8987) | The two checks `npm run prepush` runs (`scripts/prepush.ts` printed SKIPPED for each on a machine without it). ShellCheck's release build of `PINNED_SHELLCHECK.version` (0.11.0 today, the version CI's vm-scripts lint job runs, so it moves with CI's; github.com/koalaman/shellcheck) and gitleaks' of `PINNED_GITLEAKS.version` (8.30.1 today; github.com/gitleaks/gitleaks), both in `server/uvGhPin.ts`, checked against the SHA-256 pinned in tools.sh for each of the four (a tar.gz each on a Mac and Linux, a zip on Windows; ShellCheck's from GitHub's own asset digests, gitleaks' from its `checksums.txt`; ShellCheck's `.tar.xz` is not used so the installer needs no xz), unpacked at `<root>/daemon/shellcheck-<version>` and `<root>/daemon/gitleaks-<version>` with just the program moved to `bin/shellcheck` and `bin/gitleaks` (the rest of the archive stays beside `bin`, so PATH gets nothing else), given back to reads by the read fence, kept in `<root>/daemon/shellcheck-package` and `gitleaks-package`. **Their folders are on agents' PATH after the agy's** (`pinnedShellcheck`, `pinnedGitleaks`, each logged once per daemon start); the daemon never runs them. Windows: `<root>\tools\shellcheck\bin\shellcheck.exe` and `<root>\tools\gitleaks\bin\gitleaks.exe`, placed and stamped as the gh (step 8a). Windows on Arm has no pinned build of either (none is placed, as for gh). |
| rustup and Rust (w7004) | rustup 1.29.3 (`server/rustPin.ts`) and the one toolchain 1.94.0 (minimal profile, clippy and rustfmt), on every machine whether it has a rust slot or not. rustup-init is checked against the SHA-256 pinned in tools.sh for each of the four, put at `<root>/daemon/rust-1.94.0/bin/rustup` (never run in its installer mode, which would write the user's `~/.profile`, `~/.cargo` and `~/.rustup`), and run from there with `RUSTUP_HOME` and `CARGO_HOME` inside the stage and `RUSTUP_TOOLCHAIN` unset: `toolchain install 1.94.0 --profile minimal -c clippy -c rustfmt --no-self-update`, then `default 1.94.0`; the stage's `cargo`, `rustup/downloads` and `rustup/tmp` are removed, and its `rustc` and `cargo` must say 1.94.0 before the swap. Stamped `.ff-pinned` with the rustup's SHA. Since w7183 its toolchain `bin` is first on every agent's PATH (see 8c); the baseline's `rustc` and `cargo` lines probe its toolchain `bin` once it is placed, so the drift check covers them. A failure prints `WARNING: Pinned Rust:` and changes nothing else. `FF_TOOLS_RUSTUP_BASE` overrides the download folder in tests. |
| The agents' python (w7004 step 6) | A copy of its own of `DAEMON_PYTHON.version` (3.13.17 today), installed by the pinned uv (`uv python install <version> --no-bin`), which checks the build against the SHA-256 uv 0.13.10 carries for it (`HashMismatch` otherwise), in a stage of this run's own with uv's install, cache and temp folders inside it, `UV_NO_CONFIG=1`, `UV_PYTHON_DOWNLOADS=manual` and no other `UV_` or `PYTHON` setting of the computer; then `bin/python3 -I` must import ssl and sqlite3 and say that version, and the copy is marked `.ff-pinned` (after a re-pin the older copy is marked `.ff-retired` and removed by an update `FF_AGENT_PYTHON_GRACE`, 7 days, later, since agents run it from their own PATH, which `ps` does not show; a grace that is not a number counts as 7 days, a mark in the future as now, and the current copy's own mark is cleared, w7119 review) and moved to `<root>/daemon/agent-python-<version>` (`AGENT_PYTHON_FOLDER`, given back to reads by the read fence). Apart from the daemon's own python above, so nothing an agent does to it reaches the daemon. **Its `bin` goes on agents' PATH after the gh's, and the python shim looks there first** (once `bin/python3` is a file). Warn-only: `WARNING: Agents' python:` and nothing changes. |
| Claude Code | **Agents run the Agent SDK's own claude** (w7004 step 5, every OS): `@anthropic-ai/claude-agent-sdk-<os>-<arch>`, which package-lock.json fixes by version and hash and the install's and every update's `npm ci` place in the daemon's code folder (`PINNED_TOOLS` claude, 2.1.323 today, kept equal to the SDK's `claudeCodeVersion` by a test). The daemon decides once per start and logs `claude: agents run the pinned claude <version> at <path> (w7004)`; the Low copy, the usage probe and the baseline's `claude` are the same one, and every agent gets `DISABLE_AUTOUPDATER=1`. The computer's own (`daemon.json` `claude`, probed at install; offered from `claude.ai/install.sh`, else named as missing) is used only when that binary is missing or `pinnedClaude` is `off`, and for the logins and the plugin install. w7462: that binary's folder also goes on the agents' PATH front, ahead of the profile's npm and `~/.local/bin` folders (which stay), so a plain `claude` in an agent's shell is the pinned one; only when the folder holds claude and its package's README.md, LICENSE.md and package.json, else PATH stays as it was. Logged `claude: a plain \`claude\` in agents' shells is the pinned one, <folder> ...` or `claude: agents' PATH left as it was for claude: <why> (w7462)`. |

uv and gh are placed warn-only: a download that fails, a SHA that is not the pinned one or a program that says another version prints
a `WARNING: Pinned uv:` or `Pinned gh:` line, leaves any copy that was there and never changes `ff_tools`' return code (a machine
is never left worse off). Windows places them too, at `<root>\tools\uv` and `<root>\tools\gh` ([the agent tools](#the-agent-tools-w1476), step 8a).

#### The ops worker's emergency route for the pinned tools (w7004)

The installer and every update place and keep the pinned tools; nobody else installs them. When a pinned copy is the
trouble on one machine, the ops worker takes it out of use over ssh without a reinstall, and the next update puts it back:

| Tool | Take it out of use (then restart the daemon) | Back |
|---|---|---|
| uv, uvx | Windows: rename `<root>\tools\uv.json` (the stamp); Mac, Linux: rename `<root>/daemon/uv-<version>`. The daemon logs `uv: the pinned uv is not placed here yet` and runs the computer's uv. | The next update places and stamps it again. |
| gh | Windows: rename `<root>\tools\gh.json`; Mac, Linux: rename `<root>/daemon/gh-<version>`. Logged `gh: the pinned gh is not placed here yet`; the gh on PATH. | The same. |
| python (the agents') | Windows: rename `<root>\tools\python.json`; Mac, Linux: rename `<root>/daemon/agent-python-<version>`. Logged `python: the agents' pinned python is not placed here yet`; agents run the python on PATH, as before step 6. | The same. |
| claude | Set `"pinnedClaude": "off"` in daemon.json. Logged `claude: daemon.json pinnedClaude is off`; agents run daemon.json `claude` (else the SDK's own), and the pinned claude's folder is no longer put on their PATH (w7462). An update keeps the setting. | Remove the key. |

A hand-installed newer version is never the fix: the next update does not see it, and the drift check's tool lines name the
machine as off its pins until the pin in this repo moves (a PR) and every machine updates.

`join.sh` runs it for a new machine once the root is known; `install.sh` runs it at the start of every install, `--update`
and `--reinstall` (`--tools` and a fresh install into a folder of other files use the pinned node only when it is already
right and place none). A right copy is kept; a wrong one is replaced through a stage, the old copy put aside first and put
back if the new one cannot be put in place. A failed download, a SHA that is not the pinned one or a node that says another
version changes nothing: the computer's own node is used (with a WARNING) and the next install or update tries again.
`worker.ts` runs the daemon (the LaunchAgent's ProgramArguments, the unit's ExecStart) on the pinned node when it is there,
stamped and says the pinned version (`scripts/worker/unixTools.ts` `pinnedNode`), else on the computer's own. An update keeps
its PATH's order (`mergePath`), so only the daemon's own command line moves to the pinned node on a machine installed earlier.

**Every install and update places them, the one over the daemon's link too (w6923).** That update (`scripts/worker/linkJob.ts`)
runs `worker.ts update` from the new checkout, not install.sh, so `worker.ts` itself runs the checkout's tools.sh
(`ff_place_pinned <root>`, `unixTools.ts` `placePinnedTools`) at the start of the LaunchAgent or unit step. It never fails
the install: a tool it cannot place is said with a WARNING, the computer's own is used, and the next update tries again.
Linux's Landlock helper (`FF_LANDLOCK`) still runs the computer's own `python3`.

**The step's lines reach the update's log as they come, and a killed placement tidies itself (w6937, reviews r402 and r403).**
- `placePinnedTools` runs tools.sh async and says each line as tools.sh prints it, so a slow download shows in
  `update-job.log` instead of up to 20 minutes of silence. bash leads its own process group: at the 20-minute limit the
  whole group (bash and its curl) is ended, with a WARNING, and the install goes on with the computer's own tools.
  Because bash leads its own group, Ctrl-C at an interactive install does not reach it, and a killed `worker.ts` leaves it
  to finish; each download still stops after 600 s.
- At the start of each placement, tools.sh (`ff_pinned_tidy`) clears what a placement killed partway left beside the tool
  folder, more than an hour old (a live download stops after 600 s): stage folders (`<dir>-<stamp>.part`), copies set aside
  (`<dir>.old-<stamp>`), of any version, and a half download (`*.part`) in the package folder. A copy of this version set
  aside with nothing put in its place comes back first, and is then checked as usual.
- Once the pinned copy is there and checked (placed or kept), tools.sh (`ff_pinned_prune`) removes copies of other
  versions beside it (`node-v*`, `python-*`, `git-lfs-*`): only folders it placed (`.ff-pinned`), never the package folder,
  and never one a running process names in its command line (`ps`) or one on the installer's own PATH (a link update runs
  with the daemon's PATH, which its agents get; git runs git-lfs by name from it, which `ps` does not show). So the running
  daemon's own node and PATH folders stay until the first update after its reload. Where `ps` cannot be read, nothing is
  removed. A process started outside the daemon with an old folder only on its PATH is not seen: its next lookup falls
  back to the computer's own tool.
- `worker.ts` then drops a pinned folder that is gone from the LaunchAgent's or unit's PATH (`unixTools.ts`
  `withoutGonePinned`, after `mergePath`); folders still there keep their place.

git itself stays the computer's own on Mac and Linux: there is no portable build to pin.

**A re-run finds every install.** `join.sh` with no `--root` reads every `~/Library/LaunchAgents/com.fffactory.daemon*.plist`
and `~/.config/systemd/user/com.fffactory.daemon*.service`, so an instance's `com.fffactory.daemon.<name>` counts too, and
takes each one's root from the `<root>/daemon/app` (or `daemon/code/app`) it names. One install: it is updated. Several: they
are listed and a person picks a number; with `--yes` or no terminal the main one (`com.fffactory.daemon`) is updated, or with
none of them main it stops and asks for `--root`.

**A failed portal-key fetch is retried.** When `GET /machine/ssh` fails during an install without `--no-ssh`, root.json records
`portalKeyPending` (`at`, `error`), and the next install or update asks for the key again (`planUpdate` sets `ssh` while it is
there). It is deleted once the key is placed; `--no-ssh` drops it.

**`--reinstall` on Mac and Linux** (`worker.ts reinstall`, `scripts/worker/reinstallPosix.ts`; `join.sh --reinstall`,
`install.sh --reinstall`). Windows' reinstall moves the root onto a Dev Drive (below); a Mac or Linux PC has none, so its
reinstall makes the install again in place with the settings `daemon.json` holds (`planUpdate`, as an update reads them), its
credential, `REINSTALL_KEEPS` (repo, nightly lab, temp and scratch folders), `secrets` and the pinned node:

1. It refuses, changing nothing, while an agent runs here (the portal is asked), a process other than the daemon names the
   root (Unity in a sandbox, a player, a shell), a sandbox holds unpushed or uncommitted work, it runs under the install's own
   daemon (an agent's shell; run it over ssh or from a terminal), or an earlier reinstall's `<root>/.reinstall/old-*` is still
   there. `--anchor` is Windows only.
2. It holds the portal's redeploys, keeps the LaunchAgent's or unit's text and stops the daemon. If the stop fails, nothing
   has moved: the daemon is started again and it stops there.
3. Every other entry of the root goes aside into `<root>/.reinstall/old-<stamp>` (renames on one volume; if one will not move,
   or the pinned tools will not go into the new daemon folder, the rest go back and it stops; an entry that will not come back
   is named and stays in `old-<stamp>`), and a fresh install runs.
   From the stop to the end, a dropped ssh session (SIGHUP, then EPIPE on the output), Ctrl-C or SIGTERM does not end it
   halfway: it says so and goes on, to finish or to put the old install back (review r401, w6922).
4. Done: the old install is deleted. Failed: what the new one made goes, the old entries, root.json and the service file come
   back, the old daemon is started again, and it exits 2, so a machine nobody is at keeps working.

### The agent tools (w1476)

Lothsahn, 2026-10-18: "Please create a new work item that deploying the latest tools is part of every deploy operation".

**TL;DR:** the installer's `-Tools` (`--tools`) form brings Claude Code's ff-agents, ff-speckit and ff-discord plugins on
this machine to final-factory-agents master, from a fresh clone beside FF Factory's own checkout in `<root>/tools-medium` (a folder no worker can write, w5597), and changes nothing else.
The portal runs it on every worker-root machine after every verified deploy ([ops-worker.md](ops-worker.md#after-a-verified-deploy-w887)).

Before it, nothing in FF Factory ran `registerAgents.sh`: ff-agents 1.29.20 (final-factory-agents #243, w1469) merged at
19:14 UTC on 2026-10-18 and BEAST still loaded 1.29.19 from a marketplace clone at 9039e82 (measured) until the ops worker
ran it by hand.

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.ps1))) -Tools -Ref <commit> -Root D:\ffw
```
```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.sh)" -- --tools --ref <commit> --root ~/ffw
```

What `worker.ts tools` does (`server/agentTools.ts` `publishAgentTools`):

1. Prints `Agent tools before:` with the versions in `<CLAUDE_CONFIG_DIR or ~/.claude>/plugins/installed_plugins.json`,
   the folder the machine's workers read (BEAST's leave `CLAUDE_CONFIG_DIR` unset, [worker-root.md](worker-root.md)).
2. Clones `https://github.com/Final-Factory/final-factory-agents.git` into FF Factory's own checkout,
   `<root>/tools-medium/final-factory-agents`, the first time (anonymously: the repo is public and an ssh session reaches
   no keychain), and after that fast-forwards it to origin/master. **It never uses a person's checkout** (BEAST's
   `~/final-factory-agents`, on a branch of its own today): Claude Code installs plugins from its managed marketplace clone
   (`~/.claude/plugins/marketplaces/final-factory-agents`), which `registerAgents.sh` refreshes from GitHub, so any
   up-to-date copy of the script will do. If its own checkout has uncommitted changes, is on another branch, has another
   origin, cannot fast-forward, cannot be fetched or cannot be made, it prints `WARNING: <why>; nothing in it was
   overwritten; this run publishes from a fresh clone` and goes on (no reset, stash or branch switch): the plugins come
   from step 4's clone, so the checkout never stops a publish (w5597; before it, this was `NOT PUBLISHED`, exit 3).
   **Why `tools-medium` (w5597).** Until w5597 the checkout was `<root>/tools/final-factory-agents`, and `tools` is a
   folder fenced workers write (`machine/lowIntegrity.ts` `WORKER_CHILDREN`, open under Landlock and Seatbelt too), while
   this run is the daemon's, at Medium (elevated, in an administrator's ssh on Windows). A worker could plant a git hook,
   a `core.fsmonitor` or a `registerAgents.sh` there for the next deploy to run. `tools-medium` is in
   `MEDIUM_ONLY_CHILDREN` (`server/claudeHome.ts`) beside `claude-medium` and `cache-medium`, so all three fences keep it
   read-only to workers, who still read it (`FF_SKILLS`' fallback in `server/pluginPaths.ts`, `machine/evidenceGate.ts`).
   The daemon's own folder was the other choice and was not taken: `worker.ts tools` (the installer's form) knows only the
   root, the daemon folder can sit elsewhere (`~/.ff-factory`, `daemon.json`), and the Mac and Linux fences shut it to
   workers, who read the checkout. Every git call of the run also sets `core.hooksPath` to an empty folder of its own,
   with no global config, no system config but on Windows, no replace refs and no templates, on top of
   `server/safeGit.ts`'s fence; `scripts/updatePath.test.ts` proves with real git that a planted hook does not run.
   **Moving off the old layout.** The old `<root>/tools/final-factory-agents` is never run, read by git or written again,
   and never deleted: it stays readable, and readers fall back to it until a run has made the new one
   (`readableToolsCheckout`). publish-skills' marker moves to the new checkout when it named the old one. Rollback: revert
   the change; a run before w5597 clones the old path again when it is gone, or takes it forward when it is there.
3. Prints `Agent tools latest:` with the commit and master's versions (its `.claude-plugin/marketplace.json`), then
   `Agent tools checkout: <path> at <commit>` (or `none (...)`), which the rollout report shows (`server/machineRollout.ts`
   `toolsLine`).
4. Runs `sh registerAgents.sh --claude` from a fresh `--depth 1` clone made in a new folder beside the checkout and removed
   after (w5573; Git Bash's `sh.exe` on Windows, found from `git --exec-path`), with the
   daemon's Claude Code (`daemon.json` `claude`) first on PATH: the marketplace pulled, every plugin the machine remembers
   updated. The run passes `--plugin ff-discord` (`REGISTER_EXTRA`), so every machine has ff-agents, ff-speckit and
   ff-discord (w6603; lothsahn, 2026-11-27: "Install the Discord plugin on every machine through the installer");
   registerAgents.sh also remembers it in `~/.claude/final-factory-agents-plugins`. Codex is not touched.
   Claude Code fetches the marketplace over HTTPS only (`CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1`) with a five-minute git
   timeout (`CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS=300000`), and a run that fails (but did not time out) is run once more
   (w1895, `REGISTER_ENV` in `server/agentTools.ts`). Without that, Claude Code picks SSH wherever `ssh -T git@github.com`
   authenticates (m3: bryding's key) and HTTPS elsewhere, falling back to the other one: on m5, whose key is on no GitHub
   account, a failed HTTPS fetch fell back to SSH and the step said only "Please make sure you have the correct access
   rights" (2 of 14 rollouts on 2026-10-23).
5. Puts back publish-skills' marker `~/.claude/final-factory-agents-checkout` if `registerAgents.sh` pointed it at the
   run's clone, so a person's skill edits keep going to their own checkout. With no marker before, it names FF Factory's
   checkout and the output says so; one that named the old `<root>/tools/final-factory-agents` now names the new one.
   So does one that names no checkout (empty, or a folder without `.claude-plugin/marketplace.json`, such as an
   earlier run's removed `ff-agents-run-*` clone: BEAST's marker named one through every publish of 2026-11-25, w5784).
6. In an elevated Windows session (an administrator's ssh, BEAST), gives the checkout and Claude Code's
   final-factory-agents marketplace and cache folders to the daemon task's user (`icacls /setowner`), as the update does,
   so the non-elevated git there does not refuse them.
7. Prints `Agent tools after:` and exits 0 only when every installed plugin is on master's version and ff-agents,
   ff-speckit and ff-discord are installed; else `FAILED: ...` and exit 1. Before that it fills the slots' own Claude Code
   homes and prints `Agent tools slots: N of M filled` (with the first failure's reason). A slot that could not be filled
   never fails the run, since the slot's next agent and the daemon's next start try again, but the rollout reports
   `SLOTS NOT FILLED` when half of them or more failed (w11818). This step and the update job run from `<root>/daemon/src`,
   which has no `node_modules`: nothing they load, check threads included, may import a package
   (`server/w11818NoPackages.test.ts` checks both).
8. Windows: puts the agents' node, the pinned `AGENT_NODE` build (`server/agentNode.ts`, v24.22.1, its SHA-256 checked),
   at `<root>\tools\node\node.exe` unless that one is there (`Agent node: ... (current)`), and the daemon puts that folder
   first on its agents' PATH after `unity-slot` (w1742). FF Factory's own tests need node 23.6+; before this, workers on a
   machine with an older node unpacked one into their session temp folder, a new program path each session, and Windows
   Firewall asked about each one (lothdesktop kept rules for three `V:\ffw\tmp\ffa-*\` node.exe paths, 2026-10-12..20). A
   new version replaces the folder's contents, never its path, so the install's rule for it keeps fitting; a node still
   running from the old folder leaves it for the next rollout (`... is in use`). A failure prints `WARNING: Agent node:`
   and does not change the exit code. After each swap (and when a busy swap keeps the old one) the node there is checked
   for the Low agents, since every gh and ff-pr shim runs it (w6865, `agentsCannotRun`): `icacls /T` must show no
   No-Read-Up or No-Execute-Up label (one is replaced by plain Medium, `(OI)(CI)(NW)`), then `node.exe --version` is
   started by a cmd.exe running with a worker's token (`LOWRUN`; the image is opened with the caller's token, so a
   Medium launcher starting node directly would get past the label) and must print the pinned version. The line ends `Low agents run it`,
   `Low agents could not read it (...), and now run it`, or `WARNING: Low agents (and the gh and ff-pr shims) cannot run
   it: ...`. Why: on BEAST on 2026-11-28 the daemon (3a9e6c9) started at 22:39:25Z and its tools job at 22:39:41Z; the
   start-up `relabelInside` walk of the daemon's folder (No-Read-Up added to 2 explicitly labelled paths at 22:40:31Z) met
   the freshly labelled node still staged in `daemon\agent-node\*.part`, and the rename to `tools\node` kept that label,
   so Low agents got "Access is denied" (PowerShell) and "node.exe: Is a directory" (Git Bash) until the next rollout.
   Test: `server/toolsLabelsWin.test.ts` plants that label and checks the repair with a real Low token. The daemon checks
   the same thing from the agents' side after each start (so after every deploy), once its fence labelling is done: it
   runs `unity-slot status` from `<root>\tools-medium\shims` in the agent Git bash, at Low as an agent does (w6883,
   `lowSlotStatus` in `machine/agentIntegrity.ts`), and logs `worker integrity: unity-slot status at Low answers (...)` or
   `WARNING: worker integrity: unity-slot status at Low fails (exit N: ...)`. Its environment is the daemon's bare one,
   so on a machine whose agents reach the slots through the daemon's calls the answer can be "no slot arbiter ... missing
   or stale": that still exits 0 and proves node runs.
8a. Windows: puts the pinned uv 0.13.10 (`uv.exe`, `uvx.exe`) at `<root>\tools\uv`, gh 2.106.0 at `<root>\tools\gh` and Google's Antigravity CLI 1.5.30 at `<root>\tools\agy` (`bin\agy.exe`, the zip's `antigravity.exe` renamed, stamp `tools\agy.json`; w8014, w9251)
   (`bin\gh.exe`, as its zip lays it out) (w7004 step 2, `server/agentUvGh.ts`, pins in `server/uvGhPin.ts`), each from the
   publisher's release zip checked against its pinned SHA-256, unpacked with Windows' `tar.exe` into a stage of this run's
   own (`<name>-<version>.part-<time>`; stages and put-aside `.old-<time>` copies an hour old are removed), run once (`--version` must say the pinned version) and swapped in, with a stamp
   (`tools\uv.json`, `tools\gh.json`: version, archive digest, the SHA-256 of every file in the copy, w7064 review). **Medium, unlike `tools\git`** (w7004
   step 3a): `uv` and `gh` are in `MEDIUM_TOOLS` (`machine/lowIntegrity.ts`), so only the daemon and `worker.ts tools` write them,
   and Low agents read and run them. A new copy is unpacked under `tools`, which is Medium, and inherits that: it gets no label
   of its own. A copy whose stamp matches is kept (`(current)`, nothing downloaded or run) once `icacls <dir> /T /C` shows
   (`labelProblem`, `readProblem` in `agentNode.ts`, as for the node) that no label lets a Low worker write it and none keeps a
   Low agent from reading or running it; one with a file added, changed or missing, a file with another hard link, a stamp that names only the programs (every
   copy placed before step 3a, which was Low: the daemon's Medium pass relabels it before `worker.ts tools` runs, so its labels
   no longer show a file a worker added), or a Low label still on it, is replaced at the next update, saying why. **The daemon and the agents run the uv** (w7004 step 3b): the
   Unity MCP server's `uvx` (the entry's command when its name is `uvx` or `uvx.exe`, same arguments and environment), the
   warm-up of the uv caches (`warmUvCache`; its w5542 root check lets exactly `<root>\tools\uv\uvx.exe` through, never another
   uvx in the root or a `--from` a worker can write) and the daily `uv cache prune` of both caches all run the pinned copy, and its folder goes on every agent's PATH after the node (`slotEnv`), since the agents' own `uv run` shares those caches and the prune would empty their buckets of another uv version daily; the baseline's `uv` line probes the same copy, so the drift check shows it:
   on Windows `<root>\tools\uv\uv.exe` and `uvx.exe`, only when the stamp above matches every file there (never because the
   folder exists), on Mac and Linux `<daemon folder>/uv-0.13.10/uv` and `uvx` when both are files (`pinnedUv` in
   `machine/sharedCaches.ts`). They move together because `uv cache prune` of uv 0.13.10 deletes every cache bucket of uv 0.11
   and 0.12, and theirs those of 0.13.10 (the bucket names differ): a prune by one uv version with the server run by another
   would empty the cache the agents' `uvx --offline` needs. So the daemon decides once per start, at its first use, and logs
   `uv: the pinned uv 0.13.10 at <path> (w7004)` or `uv: the pinned uv is not placed here yet (<why>); keeping <the computer's
   uv or none>`; a copy placed later (an update) is used from the next start, and until then everything runs the computer's
   uv as before (nothing fails). **The daemon and the agents run the gh** (w7004 step 4): its folder goes on every agent's PATH after the uv's (`slotEnv`), so the gh-app shim's `findRealGh`, `ff-pr` and agents' shells find it first, and the daemon's own gh (its login watch, `trustedGh`, the Low self-test, the baseline's `gh` probe) is the same one: `<root>\tools\gh\bin\gh.exe` only when its stamp matches every file, on Mac and Linux `<daemon folder>/gh-2.106.0/bin/gh` when it is a file (`pinnedGh`). Decided once per start and logged (`gh: the pinned gh 2.106.0 at <path> (w7004)` or `gh: the pinned gh is not placed here yet (<why>); keeping the gh on PATH`); until it is placed, the computer's gh as before. The guard and the portal keep the gh on their PATH. A failure to place either
   prints `WARNING: Agent uv:` / `Agent gh:` and changes nothing, not the exit code either.
   w8987: the same step also puts ShellCheck 0.11.0 at `<root>\tools\shellcheck` and gitleaks 8.30.1 at `<root>\tools\gitleaks`
   (`bin\shellcheck.exe`, `bin\gitleaks.exe`: each zip holds its program at the top and it is moved into `bin`, so PATH gets
   nothing else; stamps `tools\shellcheck.json`, `tools\gitleaks.json`), checked, stamped and Medium exactly as the gh is, and
   their `bin` folders go on agents' PATH after the agy's. A failure prints `WARNING: Agent shellcheck:` / `Agent gitleaks:`.
8b. Windows: puts the agents' python 3.13.17 at `<root>\tools\python` (w7004 step 6, `server/agentPython.ts`), after 8a and
   only once the pinned uv's stamp checks: `uv python install 3.13.17 --no-bin --no-registry` into a stage of this run's own
   (`python-<version>.part-<time>`, with uv's install, cache and temp folders inside it and no `UV_` or `PYTHON` setting of the
   computer; uv checks the download against its own SHA-256 for it), the one `cpython-3.13.17-*` folder moved flat, its key
   files there, `python.exe -I` run once (it must import ssl and sqlite3 and say 3.13.17), its `Lib` compiled once
   (`python.exe -I -m compileall -q -j 0 Lib`, so agents' imports write no `__pycache__` there), then swapped in as uv and gh
   are, with a stamp (`tools\python.json`: the version and the SHA-256 of every file, as uv's and gh's; a file with another
   hard link fails it). A key-files stamp from before the w7107 review is replaced. Medium like uv and gh (`python` is in
   `MEDIUM_TOOLS`), kept when its stamp and labels check. A `python.old-<time>` an hour old or more with no copy in its place
   (a run stopped halfway) is put back first. Measured on BEAST: 2.1 s for a fresh placement. The daemon decides once
   per start and logs `python: agents run the pinned python 3.13.17 in <dir> (w7004)` or `python: the agents' pinned python
   is not placed here yet (<why>); keeping the python on PATH`; when placed, its folder goes on every agent's PATH after the
   gh's (`slotEnv`) and the baseline's `agentPython` line reads it. A failure prints `WARNING: Agents' python:`, leaves what was
   there and changes nothing else. It holds a
   `python3.exe` too, `python.exe`'s own bytes (w10265): without one `python3` was the Microsoft Store's, whose
   `sys.executable` is a path under the agent's own home that does not exist. A copy placed before that gets it in place at
   the next update (`added python3.exe`), agents running it included, and its stamp check accepts those bytes only.
8c. Windows: puts the pinned rustup 1.29.3 and Rust 1.94.0 (minimal profile, clippy and rustfmt) at `<root>\tools\rust` (w7004,
   `server/agentRust.ts`, pins in `server/rustPin.ts`), on every machine whether it has a rust slot or not. The publisher's
   `rustup-init.exe` is checked against its pinned SHA-256 and put at `bin\rustup.exe` in a stage of this run's own
   (`rust-<version>.part-<time>`); **it never runs rustup-init's installer mode** (that writes an Uninstall entry in HKCU,
   outside the root). From the stage's `rustup.exe`, with `RUSTUP_HOME` and `CARGO_HOME` inside the stage and no `RUSTUP_TOOLCHAIN`
   of the computer's: `toolchain install 1.94.0 --profile minimal -c clippy -c rustfmt --no-self-update`, then `default 1.94.0`.
   The stage's `cargo`, `rustup\downloads` and `rustup\tmp` are removed, its `rustc.exe --version` and `cargo.exe --version` must
   say 1.94.0, and it is swapped in with a stamp (`tools\rust.json`) as uv and gh are: Medium (`rust` is in `MEDIUM_TOOLS`),
   kept when its whole-tree stamp and labels check, replaced otherwise. An access entry without icacls' `(I)` mark is no fault
   when `tools` hands the same entry to everything in it, or when it only allows reading (w11165: `tools` on BEAST had lost
   Windows' auto-inherit flag, so every update replaced healthy copies). A program that does not answer `--version` in 30 s is
   asked again with 180 s, and the `WARNING` names the time limit or the exit code. A held stage is waited out before the
   installed copy is touched, a failed swap puts that copy back, and a toolchain with a running program is left for the next
   update. **On the agents' PATH (w7183)**: once its stamp checks (on Mac
   and Linux, once its `rustc` and `cargo` are files), the daemon puts its toolchain `bin` first on every agent's PATH, after the
   pinned python, and names it in `FF_PINNED_RUST_BIN`, so `cargo`, `rustc`, `cargo clippy` and `cargo fmt` are 1.94.0 itself,
   with no rustup proxy. `RUSTUP_HOME` is not set (nothing writes the Medium copy), except under worker isolation's home
   part, which names the pinned copy's `rustup` folder so a worker reads nothing in `~/.rustup` (w7393, docs/worker-fence.md),
   and `CARGO_HOME` stays the agent's own (the slots' `<root>/cache/cargo`). ffu's `rust-toolchain.toml` asks for 1.94.0, so a slot needs no second toolchain. `ffu-slot
   take` says which Rust a checkout gets; when the checkout's `rust-toolchain.toml` asks for another channel it takes the folder
   off PATH again for that shell (the computer's rustup then picks that channel, as before) with a `WARNING` (and a note when the folder was not found on PATH, so PATH is as it was). A zsh whose `~/.zshenv` sources
   rustup's `~/.cargo/env` puts `~/.cargo/bin` ahead of the pinned bin only when the agent's PATH had no `~/.cargo/bin` before
   (agents' PATH on m5 has it, so the pinned bin stays first there; w7190). Not placed:
   `FF_PINNED_RUST_WHY` says why, `take` says so, and the computer's Rust stays. `findRustc` (the native slot hook) tries
   `FF_PINNED_RUST_BIN` first. Warn-only: nothing refuses the computer's Rust; that needs lothsahn's go. The baseline's `rustc` and `cargo` lines probe its
   `rustup\toolchains\1.94.0-x86_64-pc-windows-msvc\bin` once its stamp checks (the daemon decides at most once a minute, as
   hashing the copy is about 600 MB), else the ones on PATH, so the drift check covers them. A failure prints
   `WARNING: Agent Rust:`, leaves what was there and changes nothing else. Mac and Linux: tools.sh `ff_place_rust` (the table
   above).
8c. Every OS: puts the pinned sccache 0.20.1 at `<root>/tools/sccache-0.20.1` (`sccache.exe` on Windows) and makes the local compile
   cache folder `<root>/cache/sccache` (w7864, `server/agentSccache.ts`, pins in `server/sccachePin.ts`). Placed as step 8a places the
   uv and gh (a stage of this run's own, the pinned SHA-256, run once from the stage, a whole-folder stamp, a Windows label check,
   Medium on Windows: `sccache-0.20.1` is in `MEDIUM_TOOLS`; on Mac and Linux only `SHARED_LOCK_TOOLS` keeps a worker from replacing
   it, while `sharedLock` is in effect `on`, w8107), but on Mac and Linux too (musl builds on Linux). A failure prints
   `WARNING: sccache:` and nothing waits on it: the machine builds without the compile cache. Once the stamp checks the daemon writes
   `<work folder>/.ff-compile-cache.env` for each CI runner (`FF_SCCACHE`, the daemon's own copy `<appDir>/tools/sccache-0.20.1` once it is placed, never `<root>/tools`' (w8117), `FF_COMPILE_CACHE_DIR`, `FF_COMPILE_CACHE_GB`,
   `FF_COMPILE_CACHE_URL` and `FF_SCCACHE_PORT`, as `KEY=value` lines; the work folder is the runner's `.runner` `workFolder`,
   default `_work`; only for ffu runners inside the worker root, whose work folder is inside it too), which ci-actions' `rust-cache.sh` reads at the start of each job: no runner's `.env`, service or plist is
   touched and no runner is restarted for it. `ffu-slot take` starts a slot's sccache
   server and adds its lines, read-write on the machine's folder since w8290 (every ffu build writes it), read-only on the LAN cache server. `cache/sccache` is written by the slots under `sharedLock` on too (w8290: no longer locked like the seeds), and
   same-user code on the machine can write it (its trust limits: [ffu-sandboxes.md](ffu-sandboxes.md#the-compile-cache-w7864), w8107). daemon.json
   `compileCache` is the setting ([ffu-sandboxes.md](ffu-sandboxes.md#the-compile-cache-w7864)).
9. Windows, when the install made firewall rules: reads, without admin rights, whether each player slot, the agents'
   node and ffu-server in each ffu slot (w5442) has an enabled inbound allow rule for its exact path, whether an enabled
   inbound allow rule lets the node in from any address rather than the tailnet only (`wide`, w5581), and whether rules
   earlier prompts left under `<root>\tmp` remain (`firewallCheckScript`, three bulk reads; two took 4 s on lothdesktop's
   696 rules). A wide node or ffu-server rule counts as off and is made again tailnet only (w6913), unless the machine is on `helper_heal warn` or `off`: then it is only reported, as `WARNING: tailnet-only rule (w6913, ...)`, which the rollout's elevated rerun does not act on. All there: one `Windows Firewall: ...
   are there.` line. Something missing and the run elevated: runs `firewall.ps1` as the install does and records the node's
   group in root.json. Not elevated: `WARNING: Windows Firewall: ...`, and the exit code stays. A daemon update and a tools
   run over the daemon's link are never elevated, so the node's rule from #517 reached no machine (w1742); the rollout
   therefore reruns the tools form over the portal's ssh (elevated for an administrator's account,
   administrators_authorized_keys) when a run over the link warns of a firewall rule, and the report carries any
   warning that remains (`Agent tools: ... WARNING: ...`).

Running agents keep the plugin version they started with (its cached copy stays on disk); new sessions load the new one.
No agent is stopped or waited for.

Tested: `server/agentTools.test.ts` (fake git and sh), and by hand on BEAST on 2026-10-18 with `HOME` and
`CLAUDE_CONFIG_DIR` in a temp folder: a first run installed ff-agents 1.29.20 and ff-speckit 1.0.2 (exit 0), a second
kept a person's marker, a record set back to 1.29.19 was updated to 1.29.20, a stray file in the checkout gave
`NOT PUBLISHED ... (1 path)` and exit 3, and `install.ps1 -Tools -Root <fake root>` ran the same (exit 0).


### The helper baseline (w6913)

lothsahn: "THere should be one installer that does all the things and it just works." What the installer's elevated step
puts on a Windows worker outside its root (the firewall rules above, the slot config `%ProgramData%\FinalFactory\player-slots.json`,
whether an OpenSSH Server runs) is now read **from the machine itself**, unelevated, not from root.json (the portal's key
itself is root.json's record: the administrators' key file is unreadable unelevated, so its flag says `recorded in root.json`):
a join whose prompt was declined (it still exits 0, and root.json then lists groups that were never made), an update
nobody could answer, a root move or a hand-made rule all leave root.json and the machine apart. machine/helperBaseline.ts
reads it, and these say where a machine is off it (the heal, which makes them again, is the installer's: "Every update
makes the helpers" above):

- the daemon's hello: the machine baseline's `install.*` flags (`install.nodeRule` `tailnet`, `any address`, `missing`
  or `unread`; `install.slotRules`, `install.ffuRules`, `install.unityRules` `ok`, `missing <n> of <m>` or
  `unread <n> of <m>`, ffu also `any address <n> of <m>`, and the slots and editors `any address <n> of <m>` for a rule
  that takes more than the tailnet and LocalSubnet (w6948; drift, which the heal's remake narrows); `home network on public networks` for a rule that takes LocalSubnet on the Public profile too (an install from before w8248; drift since w8276, the enforce stage lothsahn gave his go for, so helper_heal on asks its one administrator prompt at the next update; helper_heal warn or off holds the rebuild while one reads so, and the value rides in brackets after a `missing` or `unread` value beside it); `half a pair <n> of <m>` for a slot or editor lacking a rule of its pair (an editor has one for TCP and one for UDP), or with one on the wrong profile: the tailnet on every profile and LocalSubnet on Private and Domain (w8276; drift no hold keeps, since the rebuild only adds the missing half); `blocked by a Windows rule <n> of <m>` (and `blocked by a Windows rule` for the node) when an enabled Block rule outside the installer's groups (what Windows' allow-access prompt leaves) beats the allow rules: said apart from missing, and drift the heal fixes like a missing rule, as firewall.ps1 removes a Block outside its groups for its own exact program paths (w8386; a Block on the Public profile alone counts only when the Tailscale adapter is Public or unread, as the pair's home-network half is Private and Domain only). A program not on disk (an ffu slot's cargo profile never built, an editor removed) is not counted as missing or blocked (an open, unread or public rule on it is still said), and its rules stay so its first run raises no prompt (w8386). The editors are the Hub's and the machine's own `unity_editor_root` and `unity_path` (daemon.json), the editors sandboxes run, when set (w8386). `install.slotFile` `ok`, `missing` or `stale`;
  `install.portalSsh` `ok (recorded in root.json)`, `ok (no sshd)` or `missing (sshd runs, no key)`; `install.promptRules`
  (w8275, warn only) `none`, `unread: <why>`, or the count of inbound Allow rules outside the installer's groups on a
  finalfactory.exe or Unity.exe at any path (what Windows' allow-access prompt makes for a player, a Steam install's
  included, or an editor), how many are open on the Public profile or to any address and how many are on programs gone,
  then the first 12 that fit in 1600 characters (open ones first, editors before players; the portal keeps that much of
  this value, 160 of others, and 96 keys a side), each with its profile, addresses and state (`program gone`, or
  `program not readable` when the account may not look; an address list Windows refused to read is `unread`). Never drift
  and never compared across machines while `PROMPT_RULES_STAGE` is `warn`; nothing removes them until lothsahn's go, and
  that enforce stage (firewall.ps1 removing them, helperDrift counting them) is not built. `install`/`update` on Windows
  says every one under a `WARNING: Windows-prompt firewall rules` line, and `node scripts/worker/worker.ts prompt-rules`
  lists them alone, read only, as the account running it, each with its rule id (`prompt-rules --root <root>
  --remove-gone`, w8483, deletes through the administrator step only the listed rules whose program is gone, never one
  naming port 22 or sshd, by `firewall.ps1 -RemoveGone`, which skips the groups' rebuild; run by hand per machine, and
  the list said before and after; w8518: an account that cannot read root.json, BEAST's agent account, gets `cannot read
  root.json (access denied)` and has the daemon run it instead with the worker tool `firewall_remove_gone`, whose whole
  output comes back as a `[remove-gone]` message; machine/removeGone.ts); the install's firewall step still
  removes, as before, such rules on its own slot and editor programs and under its tmp folder). Only a positive read
  is ok: a program the read has no `ok` line for is `unread`, and the node and ffu-server are `tailnet` only when their
  rule's addresses were read and are all the tailnet (w5581). The hello waits at most 15 s for the read (as long as it
  already waits for `claude --version`) and otherwise sends the last finished one, or `install.helpers pending`
  (list_machines: `helpers not read yet`, never silence that reads as ok) until the daemon next says hello (its link opens
  again or it restarts); it keeps no probe cache meanwhile, so that hello reads again;
  and list_machines' line `helpers off the baseline (w6913): ...` (with the date of a declined heal prompt); baselineDrift compares them across the
  Windows machines like every other flag (docs/machines.md, "Machine baseline");
- every update, tools run, fresh install and join: `WARNING: helper baseline (w6913): ...`, or a line saying
  it is as the installer gives it. It is a report, never a verdict: a read that fails or throws is said and the update
  goes on as it would without it (a link update is never put back for it).

### Dev Drive Microsoft Defender performance mode and exclusions (w9743)

On Windows, every worker install with a Dev Drive configures Microsoft Defender in the installer's same single
administrator step (`scripts/worker/defender.ps1`, run alongside `firewall.ps1`; opt out with `--no-defender` or a
test install's `--firewall-suffix`):

1. **Dev Drive trust + Microsoft Defender Performance Mode:** ensures the Dev Drive volume is marked trusted
   (`fsutil devdrv trust <Letter>:`) and Defender Performance Mode is enabled
   (`Set-MpPreference -PerformanceModeStatus Enabled`; `Get-MpPreference` reports `PerformanceModeStatus = 1` when
   enabled and `0` when disabled, per Microsoft Learn *"Protect Dev Drive using performance mode"*). This enables
   asynchronous scanning on the Dev Drive while leaving standard synchronous real-time protection intact on `C:` and
   all other volumes.
2. **Scoped Dev Drive path exclusion:** Microsoft's Performance Mode documentation notes that Performance Mode alone
   does not eliminate high `MsMpEng.exe` CPU / I/O contention during heavy builds (such as Rust linking on ReFS). The
   installer therefore also adds a Microsoft Defender path exclusion (`Add-MpPreference -ExclusionPath`) strictly scoped
   to the worker's dedicated Dev Drive (`<Letter>:\`) and, when the worker root lives outside the Dev Drive (legacy
   layout), the worker install folder itself. Both `defender.ps1` and `elevatedCheck.ts` refuse `C:`, the system drive,
   non-Dev-Drive volume roots, and `\Users\` paths. Uninstall (`defender.ps1 -Action remove`) removes only the path
   exclusion(s) the installer added and leaves global Performance Mode enabled.
3. **A root on its own ReFS drive (w9801):** an install whose root sits on a ReFS volume the installer did not make
   (BEAST's `F:\ffw`; `root.json` has no `devDrive`) is configured too, since that volume is a Dev Drive in all but
   name. The drive gets trust and Performance Mode as above, but the exclusion is the worker root alone
   (`defender.ps1 -WorkerRoot <root> -RootOnly`), never the whole drive, which may hold other things. Before w9801 such
   a machine was skipped and its baseline said `ok (no Dev Drive)`. The exclusion check reads the paths
   `defender.ps1` recorded in `root.json`, so a root-only exclusion is judged against the root, not the drive.

The installer only ever adds and removes its own entries: exclusions a person made (a machine's own `C:\` or `D:\`
folders) are never touched, and the baseline does not count them against the machine.

**Applying it with nobody at the PC.** Under `helper_heal on`, an update over the daemon's link asks one administrator
prompt on the desktop; with nobody there it is cancelled (Windows code 1223), and the baseline then says
`devDriveDefender missing`. An `ops_worker machine_update <machine>` over the portal's administrator ssh runs elevated
in-process and applies it with no prompt (see "Recovery" above). A machine with no sshd (LothLaptop) needs its prompt
accepted at the desktop.

`machine/helperBaseline.ts` reads Defender unelevated (`Get-MpPreference`, combined with the elevated verification
record in `root.json` since Windows 11 hides `ExclusionPath` from non-administrators) and reports a canonical,
drive-letter-independent `install.devDriveDefender` flag (`ok (excluded, performance mode on, trusted)`,
`ok (no Dev Drive)`, `missing`, `performance mode off`, `exclusion missing`, `untrusted`) in the machine baseline and
as `Dev Drive Defender (w9743): ...` in `list_machines`. Any non-`ok` value is helper baseline drift healed by the next
install or update under `helper_heal on`. macOS and Linux have no Windows Defender or Dev Drive and skip this step.

The baseline is what the one installer gives every Windows worker (w6913). daemon.json `helperHeal` (`ops_worker
machine_update helper_heal off|warn|on`, `install.ps1 -Update -HelperHeal`, install.sh `--helper-heal`, which a Mac or
Linux machine accepts and keeps without effect) sets what an update over the daemon's link does when the machine is off it:
`on` (unset, the default) asks the one administrator prompt; `warn` only reports; `off` says nothing and asks nothing.
Both are the way back with no person at the machine: with either, every update (elevated, at the PC or over the link)
keeps to the helpers root.json remembers, as before w6913, and makes nothing new; and while the agent node's or
ffu-server's rule reads open to any address or cannot be read, no update and no tools run rebuilds the rules at all
(`Skipped the firewall rules (w6913): helper_heal is warn and ...`), since firewall.ps1 would narrow it. An install and a
join make the helpers whatever the setting. The daemon's flags are reported whatever the setting. **Mac and Linux run the
same check** (w6913): the slot config (`~/.config/finalfactory/player-slots.json`) and the portal's key in
`~/.ssh/authorized_keys` where an sshd answers (Remote Login on a Mac), read from the machine by the daemon's hello and
after every update. Both are written again by every update with no administrator rights, so drift there needs no prompt:
the next update puts it back, whatever the setting. Off the baseline shows on the card as on Windows; `helper_heal off`
silences the line.

After the helper baseline, every update, tools run and fresh install also prints the machine config's line
(`Machine config (w6949...)`, warn only): where daemon.json is off the machine's `machine.json`, kept at the OS's config
place outside the root. Nothing writes that file yet: docs/machine-config.md.

Measured before the heal (registry read-backs, unelevated): BEAST (w6915), LothDesktop (w6916) and LothLaptop (w6912)
all had the agent node's rule open to any address; lothsahn closed it to the tailnet on every worker on 2026-11-28
("Close it to tailscale on all workers now.  Do not wait").

### The baseline runner (w7248)

lothsahn: "Build a small root/SYSTEM baseline runner on every OS, installed once, that fetches ff-factory main itself and
takes no input from workers." An update over the daemon's link runs unelevated (Windows: an InteractiveToken task; macOS:
a gui LaunchAgent; Linux: `systemd-run --user`), so whatever it must do as an administrator asks a person: the UAC prompt
of elevate.ts, or sudo at a terminal. The baseline runner is the way to stop asking: a program of the machine's own,
SYSTEM's or root's, that makes those steps itself from ff-factory main. w7248 shipped it **warn only**: it fetches main and
records what it would run and that an update would skip the prompt; it runs nothing elevated. w7327 builds **enforce for
Windows only** (below); no machine has it on until a PR to `deploy/baseline-runner.conf` says so, on lothsahn's go.

Where it is:

| OS | Runner | Started by | Folder (only administrators or root write) |
| --- | --- | --- | --- |
| Windows | `runner-<sha12>.ps1` (scripts/worker/baselineRunner.ps1) | the SYSTEM task `FFFactoryBaseline`: 5 min after boot and every hour | `%ProgramData%\FFFactoryBaseline` (the machine's ProgramData from HKLM), with the read log's protected ACL: SYSTEM and Administrators full, Authenticated Users read |
| Linux | `runner-<sha12>.sh` (scripts/worker/baselineRunner.sh) | `ffw-baseline.timer` → `ffw-baseline.service` (root, ProtectSystem=strict, writes only its folder) | `/usr/local/libexec/ffw-baseline` |
| macOS | `runner-<sha12>.sh` | the LaunchDaemon `com.finalfactory.baseline` (RunAtLoad, every hour) | `/Library/Application Support/FFFactoryBaseline` |

What it takes from a worker: nothing. No arguments (the task and units name a fixed file), no file a worker can write:

- its folder is checked on every run: owned by root, SYSTEM or Administrators, not a link or junction, and (Windows) a
  protected ACL granting nobody else more than read; the runner checks that its own file's SHA-256 starts with the 12
  hex digits in its name, so a changed runner refuses to run;
- `runner.conf` beside it holds the machine's name and the mode set at the machine (`mode=off|warn|enforce`; a new one is
  `warn`, and the installer keeps what an administrator set);
- the rest comes from GitHub over https only: main's commit (api.github.com, a 40-hex sha), `deploy/baseline-runner.conf`
  at that commit (raw.githubusercontent.com; no file is off), and that commit's archive (codeload.github.com), taken only
  when the pax header git archive writes names that same commit (lothsahn: "On main is enough"; no signature), extracted
  into `<folder>/code/<sha>` as the runner's own files, nothing writable by others. Only the current and previous commit's
  code are kept.

It writes `status` (`at`, `os`, `machine`, `sha`, `local`, `repo`, `effective`, `result`, `would`; under enforce on Windows
also `enforce`, `made`, `skipped`, `failed`, `node`) and `runner.log` (the last 400 to 800 lines) in its folder; both are
readable by every account, so an unelevated update reads them. Because any account may hold `runner.log` open, the
log is best-effort (w7374): a line that cannot be written in three tries is dropped, and the run goes on to its status
and to enforce; trimming the log is skipped the same way.

**How an update places it (Windows, w7327).** The runner goes in only through the update's one administrator step,
alongside the other helpers. Until w7327 a runner that was not the install's (`stale`) or not there was never counted as
drift. So an update over the daemon's link (unattended, unelevated) raised no prompt for it, and nothing replaced it.
LothDesktop, 2026-12-01: the 4dcec136 → fba3cbbc update left the runner from before w7327 in place. Now the helper heal
counts it as drift:

- `baselineRunner missing runner-<sha12>.ps1` or `baselineRunner stale runner-<sha12>.ps1` (naming the runner this
  install would place);
- so an unattended update with `helper_heal on`, at a desktop, asks its one prompt for it as it does for the read log task;
- a declined prompt is asked again only for the next runner: the report at the update's end reads the runner (and the
  read log's task) as the heal does (`helperReadFlags`), so it does not clear the declined record while the runner is
  still off (review w7348);
- an elevated update, or one run at the PC, places it without that prompt.

It is not drift while the runner replaces itself with main's (which an update's own older code would undo): `runner.conf`
says `mode=enforce` and its last `status` says `effective=enforce` (or has no status yet). Local enforce capped lower by
`deploy/baseline-runner.conf` does not replace itself, so it is drift (review w7348). It is not drift under `mode=off`
either: a person stopped it. Main's kill switch (`all off`, `machine <id> off`) is not that: a runner that is not the
install's still gets its prompt, so it is current when main turns it back on.

What the read believes (review w7353):

- **Only an admin-only folder.** Any user may make `FFFactoryBaseline` in ProgramData and own it, so a worker could write
  `mode=off` there and silence the prompt. Before it reads `runner.conf` or `status`, the update checks unelevated
  (`baselineFolderPs`, as the runner's own `Locked` does) that the folder is no link, does not inherit its rights, is owned
  by Administrators or SYSTEM and lets nobody else write, and that `runner.conf`, `status` and `runner.log` are no links,
  owned by those two and writable by nobody else. A folder or file whose rights cannot be read counts as not admin-only
  (the installer's folder is readable unelevated; review w7356). Otherwise the entry is `baselineRunner foreign-folder
  runner-<sha12>.ps1`, sure, so one prompt is raised; the elevated step refuses that folder where the person sees it, and
  the declined record stops a repeat. No folder reads `missing`, with nothing read from that path after the check. Only a
  check that prints no verdict at all (no System32, a timeout) is `baselineRunner unread`, which raises no prompt by itself.
- **`runner.conf` as the runner reads it:** the first line that starts `mode=`, trimmed and taken in any case; any other
  value, or no such line, is off.
- **A status no older than 26 hours.** An unelevated read cannot see the task itself (schtasks from an administrator's
  unelevated session finds neither FFFactoryBaseline nor FFFactoryReadLog on LothDesktop, 2026-12-01, measured), so the
  status's age stands for it. The task runs the runner at boot and every hour, and runs a missed hour on waking. This
  install's runner with a status older than that reads `baselineRunner not-running runner-<sha12>.ps1` (its task is gone,
  disabled or failing; the step registers it again). An older status never counts as "replaces itself" under enforce.
  w8941: an update that finds the status old first waits for the runner's next hour, since a PC back from days off
  runs its missed hour only on waking (LothLaptop, 2026-12-09: back after 36 h offline, updated 28 s later, and a UAC
  prompt for a runner that was fine). Until the same old status has been seen for 2 hours (`BASELINE_OLD_STATUS_WAIT_MS`,
  kept in `<root>\baseline-status-seen.json`; a gap of more than 26 hours between two reads starts the wait over), it
  reads `baselineRunner unread old-status runner-<sha12>.ps1`, which raises no prompt on its own; so does an enforce
  runner of another install, which may replace itself on that hour. A fresh status ends the wait; a task that is
  really gone is `not-running` at the first update 2 hours on, one prompt, and a declined one is not asked again.
  An hour whose fetch from GitHub failed (its status `result=failed: could not read main's commit ...` and the like,
  `BASELINE_FETCH_FAILED`, written with `effective=off`) says nothing of main's cap, so under local enforce it still counts
  as replacing itself rather than raising a prompt. Any other failure stays from hour to hour and never replaces the
  runner, so it is drift (review w7356). A step that has just set the runner up started its task, so the read straight
  after it notes `not-running` as started, not as declined. It is still noted: a runner that never writes its status (one
  stopped on purpose; before w7374, a worker holding `runner.log` open stopped it too) is then not asked for at every update, and the update's report clears the
  note once a sure read finds it running (review w7364).
- **A file that is there is read, or it is an entry.** Users may read `runner.conf` and `status`, so any user may hold one
  open with no sharing. A read that fails on a file that is there (not "no such file") is `baselineRunner locked
  runner-<sha12>.ps1`, sure (its name holds no " unread", which would read as unread: review w7373), never "no status" or "no conf" (review w7364; a status held open measured on LothDesktop).

With nobody at the PC, only an update over an administrator's ssh (elevated, so it always
runs the step, from the update's own code rather than the protected copy) places it; otherwise the first runner able to
enforce needs one administrator yes per machine.

The mode it acts on is the lower of `runner.conf`'s and the repo's (`deploy/baseline-runner.conf`: `default <mode>` and
`machine <machine id> <mode>` lines, and an `all <mode>` line that caps every machine whatever its name, w7327). On Linux
and macOS `enforce` is not on (review w7275 N1, below): a runner given it acts as warn and says so.

**Enforce on Windows (w7327).** Under effective `enforce` the runner, once it has checked and extracted the commit's code,
runs that commit's own `scripts/worker/baselineEnforce.ts` as SYSTEM, with the node that commit's `server/agentNodePin.ts`
pins. The runner reads the pin with anchored regexes (one `version`, `zip`, `sha256` and `exeSha256` line each; a test
holds them equal to `NODE_PIN_RE` and to the real file), downloads the zip from nodejs.org over https (at most 64 MB,
SHA-256 checked), reads only the entry `node-<version>-win-x64/node.exe` out of it (no path the zip gives, at most 256 MB),
checks that file's SHA-256 against `exeSha256`, and caches it at `<folder>\node\<version>\node.exe` (re-checked every run;
the newest other version is kept, older ones deleted). Node runs with an environment the runner makes from System32 alone
(`SystemRoot`, `windir`, `PATH`, and `TEMP` and `TMP` in `<folder>\tmp`), and only these arguments: `--dir`, `--sha`,
`--log`.

`baselineEnforce.ts` makes at most two of the installer's existing administrator steps, in this order, each only when the
machine is off the fetched code, from inputs a worker cannot write (the folder, or the SYSTEM task's registration after
`readLogTaskVerdict` has passed it):

- `read-log-task add <SID>`: the registered read log task, when it runs as SYSTEM from its admin-only folder and either its
  helper differs from the one the fetched `machine/winReadLog.cs` builds or its folder is no longer admin-only. The SID is
  the one in the task's own `--serve ffw-readlog <SID>` argument, checked as a SID. A missing task, or one a user runs, is
  the update's prompt's, never this step's. Nothing needed runs nothing: the step restarts the read log's server, so it is
  never run when current.
- `baseline-runner add <machine>`: the runner itself, when the fetched `baselineRunner.ps1`'s hash differs from the
  installed one and the file parses as PowerShell (checked by Windows PowerShell's own parser, on the file, before the
  step). `<machine>` is `runner.conf`'s. It goes last, so the run's words are written before the task is re-registered.

It makes no firewall, key, dev-drive or removal step: those keep their prompt. It prints one line, `FFW-ENFORCE
nothing-needed` or `FFW-ENFORCE made=<kind:name; ...> skipped=<kind:why; ...> failed=<kind:why; ...>`, which the runner
copies into `status`. A failure (no node, a pin it does not read, a step that failed, no line) is `enforce=failed: <why>`
and exit 1; nothing else on the machine changes. Because `baselineEnforce.ts` and the node both come from the commit the
runner has just checked, the trust is the same as warn's: main on GitHub over https (lothsahn: "On main is enough").

*Status timing.* The runner writes `status` after node returns. A run whose refresh re-registers this very task (the
runner's own) may be ended before that; the next hour's runner, now the new one, writes it, and `runner.log` has a line
before node runs. Not verified: whether `schtasks /create /f` ends a running instance of the task it replaces.

**The old runner's code cache** (w7327, LothDesktop 2026-12-01): a runner from before review w7275 N5 kept the archive's
links in `code\<sha>` (AGENTS.md, a link to CLAUDE.md), and the install step's folder check refuses any link, so no update
could replace that runner. The install step now removes the links in `code` first (`baselineClearCodePs`), and nothing
else, only when the folder and `code` pass the runner's own rule (no link, owned by Administrators or SYSTEM, nobody else
granted more than read and run; unlike the runner's own rule, never the account running the step, which elevated
is the person's and may be the one workers share: review w7388 P1). It never follows a link: each entry is looked at first, a link is removed as itself, and
only a folder that is no link and passes the same rule is walked into, so nobody but an administrator can swap it for a
link mid-walk (review w7387 P2); one that fails stops the walk with `FFW-KEPT`. Every file stays, since the keep check of
w7354 reads main's runner from `code\<sha>`. Otherwise it leaves everything, and the folder check refuses as before.
Linux and macOS need none of this: their step (`baselineStep.sh`) refuses links only at the folder's top (`-maxdepth 1`),
so a deeper root-owned link from an old runner passes it, and git archives carry no hard links for its `-links +1` check.
(Their runner removes the archive's links only since e473283b; the first one, 3437aeef, kept them, and that is still fine.)

*Not done here:* the update does not know that the runner owns a step (no "ownership"): an update's own administrator steps
still ask as before, and its line says which ones enforce does not make. Turning enforce on for a machine is a PR of its own
(a `machine <name> enforce` line plus `mode=enforce` in that machine's `runner.conf`, set by an administrator).
Main's `deploy/baseline-runner.conf` turns it on for LothDesktop alone (w7327, on lothsahn's go); the other machines
follow after a clean day there, each in its own PR (m5 and biscuit once w7287 installs their runners).

**The way back with nobody at the machine**: a commit to main setting the machine (or the default) to `off` or `warn`, or
`all off`, which stops every runner whatever name it has. Runners installed before w7327 ignore `all`: for them, `default
off` with every `machine` line removed. Every runner reads the mode before it fetches any code, within the hour.
One exception (review w7339): under enforce a runner replaces itself with main's once main's parses. A runner on main
that parses but fails when it runs reaches every enforcing Windows machine within the hour and cannot read main again to
mend itself. It fails closed (nothing runs elevated, so off holds in effect), and the way back is the update's prompted
`baseline-runner add`, as before enforce.

**Review w7275's notes (w7327)**: N2 to N7 settled, N1 open:

- **N1, the POSIX step's code: open.** `baselineStep.sh` and the runner it installs are read from the checkout of the
  account that runs sudo, as every sudo step of a terminal install is (w7036). The person sees only sudo's password
  prompt, not the code, and the SHA-256 beside the runner is taken from the same checkout, so it checks transport only. A
  worker that can write the checkout can change the runner, and the next terminal install or update (which reinstalls a
  runner that differs from the checkout's, worker.ts `stale`) puts that code in as root, run every hour. Windows has no
  such gap: its step runs from the protected copy (ELEVATED_CODE). The command the person runs (`node
  scripts/worker/worker.ts ...`) is in the checkout too, so no check inside it can settle N1: that needs a sudo command
  that takes the step and the runner from main itself, not from the checkout. Until then **Linux and macOS stay warn**,
  and enforce there is not turned on: the sh runner given `enforce` acts as warn and says why, and the Linux unit is not
  widened (w7327).
- **N2, the machine's name.** The name comes from root.json, which a worker can write. The install now names only a new
  runner: an elevated step keeps the `machine=` already in `runner.conf` (`runnerConf`, baselineStep.sh), so a worker
  cannot rename a machine to dodge a `machine <id> off` line. `all off` stops a runner whatever its name.
- **N5, links in the archive.** The code has one (`AGENTS.md`); none is kept. Windows lists the archive's links and leaves
  each out by name (tar.exe would follow or fail on them), then removes any reparse point left, never following it;
  Linux and macOS remove every link after extracting and refuse a tree holding anything but files and folders. A
  link that leaves the tree is tested (baselineRunner.test.ts). On Windows the `--exclude` of links is best effort (bsdtar
  escapes some names), so the reparse-point walk is the guard, and node's stderr never reaches PowerShell 5.1 as an error
  record (the tar calls run with `$ErrorActionPreference = 'Continue'`, the node run is a `Process`).
- **N6, the archive's check.** The pax `comment=<sha>` names the commit; it is not a hash of the content. A content check
  against the API's tree sha would come from the same GitHub over the same TLS, so it adds no trust (lothsahn: "On main
  is enough"); left as is.
- **N7, hardening.** The Linux unit adds `CapabilityBoundingSet=` (none), `RestrictAddressFamilies=AF_UNIX AF_INET
  AF_INET6`, `PrivateDevices`, `ProtectKernelLogs`, `ProtectClock`, `ProtectHostname`, `RestrictNamespaces` and
  `SystemCallArchitectures=native`; warn needs none of what they take away. macOS's `runner.err` (launchd's stderr file)
  is checked like the runner's other files and cut to its last 64 KB once it passes 256 KB. The empty
  `CapabilityBoundingSet=` and the read-only system are right for warn and would make every administrator step fail:
  Linux enforce must give the unit the capabilities and write paths its steps need (review w7330).

Also: N3 is fixed in #1767; N4's mode check is done, its macOS ACL check is left (only root can set an ACL).

Removing it: the uninstall's elevated step (Windows) or sudo step (Linux, macOS), or `worker.ts baseline-runner --remove
--root <root>` at a terminal.

How it goes in:

- **Windows**: the installer's one administrator step (elevatedRun.ts, step `baseline-runner add <machine>`) on every
  install and elevated update of the main instance, never on a second instance (`-FirewallSuffix`). It needs no prompt of
  its own: it rides the prompt the update already has, and a link update with nothing else to do as an administrator does
  not ask for it. A failure is a warning (`baseline-runner=failed`) and changes nothing else. root.json lists it
  (`outside`, kind `baseline-runner`).
- **Linux and macOS**: one sudo step (scripts/worker/baselineStep.sh, the runner on its stdin taken only with its
  SHA-256) when the install or update runs at a terminal; an update over the daemon's link has no terminal, so it says the
  command instead and changes nothing: once per machine, at a terminal,
  `node scripts/worker/worker.ts baseline-runner --root <root>` (sudo asks for the password once). On Linux it goes in
  with the main service (the read log's unit, w7025, is in the same run); on macOS with the main instance.

Every update then says one line, `Baseline runner (w7248, warn only): ...`: installed or not (or an older runner), its
last run's time, commit and result, and, when this update had administrator steps to do, that with enforce on the runner
would make them itself as SYSTEM or root and this update would need no administrator prompt for them.
Where the Windows runner has enforced, the line is `Baseline runner (w7327, enforce): ...` and says what it made and
skipped, and that every other administrator step of the update still asks.

What it does not change: macOS privacy (TCC) is not root's to grant. The read log's eslogger (w7024) still needs Full
Disk Access granted once by a person at the Mac, runner or not.

### The agent node's firewall rule (w5581)

The rule "Final Factory agent node" lets `<root>\tools\node\node.exe` accept inbound connections, any protocol and any
port, every profile, **from the tailnet only** (`100.64.0.0/10` and `fd7a:115c:a1e0::/48`, Tailscale's addresses);
loopback is never filtered, so local callers are unaffected. Before w5581 (lothsahn: "narrow BEAST's agent-node firewall
rule to the tailnet") it allowed every address, so on BEAST anything on its LAN could reach whatever that node served.

- **Who listens on it.** FF Factory's own listeners bind 127.0.0.1 (`server/listenLoopback.test.ts`). On BEAST the
  instance portals ([instances.md](instances.md)) run on this node: Light Tree on 8891 (Ben's URL,
  `http://100.86.157.116:8891`, BEAST's tailnet address) and Lens on 8892. Their daemons and people reach them over the
  tailnet, which the rule still lets in.
- **Why no port.** A new instance takes a new port (`scripts/instance/new.ts --port`); a port list would break the next
  instance. The rule goes by program, like ffu-server's (w5442).
- **Who makes it.** `firewall.ps1 -AgentNode` (the install, and every elevated tools run). It also removes inbound allow
  rules for that exact path outside the install's groups (an "allow access" prompt's, from any address), which would
  undo the narrowing. Rules for other programs, Zoom's among them, are never touched.
- **How it reaches a machine.** The agent tools run (step 9 above) reads the rule without admin rights. A rule counts as
  tailnet only when its RemoteAddress is read and holds only the tailnet (`TAILNET_FORMS`); a rule missing from the bulk
  read is read again on its own. BEAST's rule allowed Any while the earlier check, which looked for `Any` in the bulk read,
  said "tailnet only" on every run (w5581). **Always tailnet only (w6913, lothsahn: "Close it to tailscale on all
  workers now. Do not wait"):** every install, update and repair makes it from the tailnet only; nothing keeps or makes
  it wider (`-AgentNodeAnyAddress`, `Test-NodeRuleWide` and `agentNodeRuleWide` are gone). The tools run counts a wide
  rule as off the baseline, like a missing one, and makes it again tailnet only, naming each connection to the node's
  listening ports from outside loopback and the tailnet that this cuts off (`peer`; "could not see" when the node was
  not seen running or the read failed). A rule whose addresses could not be read is not counted as wide. The rule is
  inbound only: the daemon's link to the portal is outbound and never filtered by it.
- **Revert** (back to any address): a rule widened by hand is made tailnet only again by the next install, update or
  repair (on a machine with `helper_heal warn` or `off`, no update or repair rebuilds the rules while the node's,
  ffu-server's, a player slot's or an editor's rule reads open or unread, so a widened rule stays until the setting is
  on), so a wider rule needs a code change in `firewall.ps1` (its `Add-Allow ... -Tailnet` for the node), merged and
  rolled out. A test install's group carries its suffix (`'Final Factory agent node <suffix>'`).

### The game ports on Linux and macOS (w8274)

lothsahn: "we should still lock down external access of the worker stuff like ssh and game port... make sure that any
changes that we fix apply to all daemons across all operating systems as agreed." Windows takes its game ports from the
tailnet and, on a Private or Domain network, the home network ([firewall.ps1](../scripts/worker/firewall.ps1), w8248).
Linux and macOS have no network profile to tell home from airport wifi, so there the game ports take **the tailnet only,
on every network**.

- **What is filtered.** Inbound **UDP 7777-9999** (UnityTransport: the editors' play mode and the player slots, audit
  w8243) is dropped unless it comes from `100.64.0.0/10`, `fd7a:115c:a1e0::/48` or loopback. Nothing else: TCP, ssh,
  port 22, sshd, Tailscale's own port (41641) and every other port are never named. The rules only drop; they open
  nothing, and established traffic and loopback pass first.
- **macOS: a pf anchor of its own.** `/etc/pf.conf` holds `anchor "com.apple/*"`, so a child anchor
  `com.apple/ffw.gameports` is evaluated with no change to pf.conf (a macOS update rewrites that file, and a mistake in it
  breaks Apple's own anchors). Root's LaunchDaemon `com.finalfactory.gameports` loads
  `/Library/Application Support/FFFactoryGamePorts/rules.pf` into that anchor at boot, again 90 s later while the Mac is
  just up (Apple's boot `pfctl -f /etc/pf.conf` reloads the main ruleset; the install's own load does not wait), and
  every hour. pf is enabled only when it is
  off, with a reference (`pfctl -E`) the uninstall releases (`pfctl -X`). The Application Firewall (socketfilterfw) is a
  separate, per-app socket filter: the step neither reads nor changes it, and pf drops before it is asked.
- **Linux: an nftables table of its own.** `inet ffw_gameports`, an input chain at priority 0 with policy accept:
  `iif lo accept`, `ct state established,related accept`, the tailnet's two ranges accept, then `udp dport 7777-9999
  counter drop`. It is replaced whole, atomically, on every load (no duplicates). Accept in this table does not override
  another table's drop, so ufw, firewalld or Docker's tables keep working as they were and are never touched.
  `ffw-gameports.service` loads it (after `nftables.service`) and `ffw-gameports.timer` again at boot and every hour.
- **Who makes it.** Root, through the installer only (lothsahn: "Installer code only. Nobody edits a firewall by hand."):
  `gamePortsStep.sh`, run by sudo with its text on the command line as the baseline runner's is. It parses the rules
  first (`pfctl -n`, `nft -c`), loads them, reads them back and (macOS) checks pf's main ruleset still holds Apple's
  `anchor "com.apple/*"`. Any failure once it has begun (a refused parse, a read-back that differs, a LaunchDaemon or
  unit that will not start) takes everything of ours out again, so a machine has all of it or none of it (review w8279).
  Taking out flushes only our anchor's rules and tables (`pfctl -a com.apple/ffw.gameports -F rules`, `-F Tables`; never
  `-F all`) or deletes our table.
- **When.** `install --game-ports`, `update --game-ports` or `worker.ts game-ports --root <root>` at a terminal (sudo asks
  for the password), or as root. Once a machine has them, every install or update with a terminal or as root keeps them
  current; one with no terminal (the daemon's link) says the command and changes nothing. A test install
  (`--no-cleanup`) and a second instance leave them to the main one. **Rollout:** per machine until lothsahn's go; then
  a PR of its own makes it the default.
- **How it reads.** `list_machines` shows `install.gamePorts` (helperBaseline.ts, not drift): `ok (tailnet only)` from the
  loader's world-readable `status`; `not loaded (...)` when the last load failed, pf is off, pf's main ruleset lacks
  `anchor "com.apple/*"` (a changed pf.conf: ours would never be evaluated), the drop rule is missing or the last load
  is over three hours old; `none (...)` on a machine that has no rules yet.
- **Tested.** `scripts/worker/gamePorts.test.ts`: the rules and the read-back match, the step names nothing outside its
  anchor or table and never ssh, pf parses the anchor on a Mac. CI's "Game ports as root" job runs the step for real on
  a hosted Ubuntu and macOS runner (sudo with no password, a machine thrown away after): load, read back, rerun with no
  duplicates, and on Linux a network namespace checks a LAN peer's UDP 7777 and 9999 are dropped while the tailnet's UDP
  7777, the LAN's UDP 7776 and TCP 7777 pass; then remove, leaving nothing.
- **Remove.** `worker.ts game-ports --remove --root <root>` or the uninstall. The step also writes root's own
  `remove.sh` beside the rules; an uninstall with no terminal for sudo says `sudo /bin/sh <dir>/remove.sh`, which still
  works once the root is gone.
- **What it does not do.** It goes by source address, not by interface, as the Windows rules do: a packet on the LAN
  that claims a tailnet source passes. Its reply goes to that tailnet address over Tailscale, not back to the sender, so
  no UnityTransport connection can be made that way. The interface is not named because it differs: `utunN` (its number
  changes) on macOS, `tailscale0` (renamable, or none in userspace mode) on Linux.

### The Dev Drive (w900)

Each storage step of `devdrive.ps1` (attach, initialise, partition, format, letter) says what it starts, runs in a job of its own with a time limit (2 minutes, 10 for the format) and says it is still on it every 30 s; the installer prints those lines as they come, and a line a minute while none does (w1993: on desktop-coosego the install sat silent after the size line, one core busy and the disk idle, its output held until the script ended). The partition gets its letter only after it is formatted, so Explorer never asks "You need to format the disk". A run cut off while formatting leaves a partition with no file system and no `devdrive.json`: the next run formats it, on the letter it has. A play-only machine makes no Dev Drive.

**The drive root's grant runs only when it is missing (w8156).** Each elevated run gives the daemon's user full control of
the drive's root (`icacls <X>:\ /grant *<SID>:(OI)(CI)F`). Windows then re-applies the inherited ACL to every entry on the
drive, on one thread and with no progress: on LothDesktop that was 332 GB and about 7.2 million entries, on every elevated
rerun (ops worker's measure, 2026-12-04). `Test-FullControlAce` (scripts/privileged/devdrive-lib.ps1) now reads the root's
ACL first. It skips the grant only when that exact explicit ACE is there: an Allow for that SID with FullControl,
`ContainerInherit, ObjectInherit` and no propagation flags. In every other case (inherited only, Modify, folders only,
inherit-only, another account, an unreadable ACL) it grants as before, with a timer. The check never removes anything.
**Recovery:** if the ACE goes missing, the next elevated installer rerun grants it again. By hand, as an administrator:
`icacls V:\ /grant *<SID>:(OI)(CI)F` (the user's SID from `whoami /user`). The daemon's user owns every entry the update
gives it, and an owner can always rewrite its own ACL, so a missing ACE cannot lock it out of its files.

**TL;DR:** A new Windows install makes a **Dev Drive** in its root: a dynamically expanding VHDX, `<root>\devdrive.vhdx`,
formatted ReFS as a Dev Drive and mounted at **the first free drive letter from V: down to A:**. The sandboxes and the
Library seed live on it, so every new sandbox's Library is a block clone of the seed (a few seconds and almost no disk)
instead of a 40 to 99 GB copy. It is mounted again at every boot, before the daemon starts, by a SYSTEM task. Re-running
the installer reuses it and never formats or recreates it. (lothsahn, 2026-10-10, w900: "Please modify the installer so
that it does this in the specified location when you request an install. The dev drive file would live there, and the dev
drive would grab a new file letter starting with V: and moving back towards A until it finds an available drive letter.")

**Why** (w900; sizes from w892 and w628, measured): LothDesktop's `D:` is NTFS and holds other data, so it cannot be
reformatted (lothsahn: "Is there a way to do this on NTFS because the drive has other data and I can't just reformat
it"), and each of its six sandboxes carries a whole Unity Library (BurstCache alone is about 32 GB). BEAST has had the
same thing since w466 as a hand-made VHDX (`scripts/devdrive.ps1`, `C:\ffsb-devdrive.vhdx` mounted as `F:`); this
generalises it, and BEAST keeps its own.

| | |
|---|---|
| **When** | A **new** install on Windows makes one unless `-NoDevDrive` (`--no-dev-drive`). An **update** makes none unless `-DevDrive`: the portal runs updates by itself after every verified deploy ([ops-worker.md](ops-worker.md#after-a-verified-deploy-w887)), and a drive made in the middle of work is not what an update is for. An install that has one keeps it on every update. A root already on a ReFS volume (BEAST's `F:`) needs none and gets none. |
| **Flags** | `-NoDevDrive`; `-DevDrive` (update: make it if missing); `-MoveToDevDrive` (update: also move the existing sandboxes, below); `-DevDriveMaxGB N`; `-DevDriveSkip U,T` (letters it never takes). `worker.ts`: `--no-dev-drive`, `--dev-drive`, `--move-to-dev-drive`, `--dev-drive-max-gb N`, `--dev-drive-skip U,T`. `ops_worker machine_update` takes `dev_drive`, `move_to_dev_drive` and `dev_drive_max_gb` for a Windows PC. |
| **The file** | `<root>\devdrive.vhdx`, made with `diskpart` (`create vdisk … type=expandable`: no Hyper-V tools needed), GPT, one partition, `Format-Volume -DevDrive -FileSystem ReFS`. The file starts at about 360 MB (measured on GitHub's Windows runner, 64 GB maximum) and grows as the drive fills. `devdrive.json` beside it records letter, maximum, file system, whether it is a Dev Drive format and whether the volume reports block cloning. |
| **The letter** | `V:`, `U:`, `T:` … `C:`, then `B:`, then `A:`; `W:` to `Z:` are never tried (`Z:` is where a share is mapped first). Skipped: a letter **in use** (a volume, a `subst`, a CD drive), a **mapped network drive** (this session's, and every user's persistent mapping in the registry, read from their profiles' hives because the boot task runs as SYSTEM with nobody logged on), a letter **reserved** by Windows (`HKLM\SYSTEM\MountedDevices` remembers the letter of every volume it has seen, plugged in or not), and `-DevDriveSkip`. The install prints which letter it took and why each earlier one was passed over (`V: in use, U: mapped network drive, …`). The rule is one function, `Select-DriveLetter` in `scripts/privileged/devdrive-lib.ps1`, used by the installer and the boot task. |
| **On it** | `<letter>:\sandboxes` and `<letter>:\seed`. `daemon.json` names these (`sandboxes.root`, `sandboxes.librarySeed`, `librarySeedCopy: "clone"`), never the root's junctions: git and Unity record the canonical path ([worker-root.md](worker-root.md) 2.2). `<root>\sandboxes` and `<root>\seed` become directory junctions to them, so tools that look under the root (the uninstall's risk check, `player_slots.py`'s `realpath` of `<root>/sandboxes`) still find the sandboxes. Built players stay in `<root>\players`: the firewall rules name those paths, and a build is hard-linked into a slot only on one volume, so on a Dev Drive root `player_slots.py` copies it (`_link_or_copy`, about 2 GB for a development player, measured in w628) instead. |
| **The seed** | A new install has none: the first sandbox imports its Library cold, and the next ones copy it, as block clones because they share the drive (`librarySource` takes a ready sandbox's Library when there is no seed). A machine that has a seed puts it in `<letter>:\seed\Library`; the move below does that for an existing install. |
| **The guard** | The installer adds a `hostGuard` to `daemon.json` (unless it has one): the daemon watches `<letter>:\sandboxes`, and when it is gone it starts `ffsb-helper-mount` and retries (at once, then 2, 5, 10 and 30 minutes; [self-recovery.md](self-recovery.md), "The sandbox drive"). Its thresholds are the pool's own (`disk_warn_gb` 15, `disk_critical_gb` 10 since w1951, not BEAST's 80 and 40), it watches the **root's volume** too (`hostDiskPaths: ["D:/"]`: the drive's own "free space" is its maximum size, and a VHDX that cannot grow takes the drive away, BEAST 2026-09-24), and the browser reaper is off. |

**Clean-up and the install folder (w896).** The daemon's clean-up deletes only inside the install folder. The drive's
folders are not under the root, so the installer writes `extraRoots: ["<letter>:\\sandboxes", "<letter>:\\seed"]` into `daemon.json`
and the pass counts them as inside it (`fenceToRoot`, `machine/daemon.ts`); the rest of the drive is outside. A letter change
repoints them with everything else. What is **not** extended: a clean-up worker's shell guard (`server/rootFence.ts`) allows its
own sandbox and the root, so it still cannot delete in another sandbox on the drive; the daemon's pass does that (the
caps of w898 are the daemon's), and a worker reports what it would remove.

**Elevation.** Making and mounting a VHDX needs administrator rights (sourced: Microsoft Learn, "Set up a Dev Drive on
Windows 11": "Local administrator permissions"; BEAST's `devdrive.ps1` is "(admin)"). An **elevated session** (the ops
worker's ssh to LothDesktop and BEAST is, [above](#updating)) does it in place; a normal PowerShell asks once with a
UAC prompt (the same elevated step as the firewall rules). A non-elevated, non-interactive update (an ssh session that is
not an administrator's) cannot make or attach it: with a drive that exists it starts `ffsb-helper-mount` (the daemon's
user may start that task, nothing more) and uses it; with none, it says so and goes on without.
Whether it is attached comes from `devdrive.ps1 -Action status` (`Get-OwnLetter`, `scripts/privileged/devdrive-lib.ps1`),
which needs no administrator: a session that is not elevated gets `Get-DiskImage`'s `Attached` and `DevicePath` but no
`Number`, so the disk number comes from the `PhysicalDriveN` of its `DevicePath` (or from the disk whose `Location` is the
VHDX) and `Get-Partition -DiskNumber` gives the letter. Until w1633 it piped the image into `Get-Disk`, which fails there, and
every automatic update on lothdesktop read its mounted `V:` as "not attached" (2026-10-20; `scripts/devdrive.test.ts`, w1633).

**A helper task an older drive lacks** (`ffsb-helper-grow`, `-dedup`, `-deduprepair`) comes from one administrator step in an
update (`ensureHelperTask`, worker.ts): a UAC prompt for "Node.js JavaScript Runtime" on the PC's desktop, waited for 5 minutes,
even in an update the portal asks for over the daemon's link. It asks with the strict launch (w6665) and checks the task after
it; a declined or failed ask is written into `devdrive-asks.json` beside `devdrive.json`, and later updates over the link skip
that task and say so in update-job.log (w6906: LothLaptop was asked in eight updates in a row for `ffsb-helper-dedup`). An
update run at the PC, an elevated one or the installer asks once more; a task found installed
clears its note.

**Live kernel dumps are kept (w9489).** On 2026-12-16 LothDesktop's V: froze for 80 minutes until a power-button reset; Windows'
ResourceTimeout asked for a full live kernel dump three times and was refused each time (STATUS_ALLOTED_SPACE_EXCEEDED, WerKernel
event 1001), because Windows keeps one full live dump by default and GPU watchdog dumps had already met that limit, so nothing was
left to say what held the lock. `devdrive.ps1 ensure` therefore sets, through `Set-LiveDumpRetention` (devdrive-lib.ps1), the WER
settings Microsoft documents (learn.microsoft.com/en-us/windows/win32/wer/wer-settings): `FullLiveReportsMax` 3,
`SystemThrottleThreshold` 0 and `ComponentThrottleThreshold` 24 under `CrashControl\FullLiveKernelReports`. The dumps stay in
Windows' own folder, `C:\Windows\LiveKernelReports` (w9528, lothsahn: "Please put it back to the default folder", "Remove the
daily cleanup task"): w9489 had pointed `LiveKernelReportsPath` (`CrashControl\LiveKernelReports`) at `\??\<host folder>\livedumps`
and pruned it with the `ffsb-helper-livedumps` task. `ensure` now removes that one value where it is ours (any other value stays),
unregisters the task (`Remove-LiveDumpLeftovers`) and deletes `<host folder>\livedumps` only if it is empty and not on the system
drive. Only an update a person asks for does that (`retireLiveDumpFolder` and `liveDumpRetireDecision`, worker.ts and
devdrive.ts): an elevated one (an administrator's ssh session) in its own `ensure`, with no prompt, or one run at the PC's
console, with one administrator prompt. The update each computer runs by itself over the daemon's link after a deploy (not
elevated, no console) only says the task or the value is still there: no prompt, no Windows setting changed. Nothing else on C:
is touched.
Open a dump with WinDbg: `!analyze -v`, `!locks`, `!stacks 2`.

**The boot mount.** `scripts/install-privileged-helpers.ps1` (run by the installer, elevated) copies
`ffsb-helper.ps1` and `devdrive-lib.ps1` to `%ProgramData%\ffsb-helpers` (writable by SYSTEM and Administrators only) and
registers `ffsb-helper-mount` (SYSTEM, **at startup, 30 s after boot**, and on demand), `-trim` and `-compact`. The
daemon's user gets read-and-run on those tasks, nothing more, and the arguments are fixed at registration. The 30 s is
BEAST's: the storage provider refused the attach earlier in the boot on 2026-09-24, so every step retries three times
and falls back to `diskpart`. The daemon starts at the user's **logon**, which comes after; if the drive is still
missing then, the guard waits for it (below). The mount **keeps the letter** (`devdrive.json` says which). If another
claim took it meanwhile, the helper uses the next free letter and **repoints** what holds the old one: `devdrive.json`,
`daemon.json` (`sandboxes.root`, `sandboxes.librarySeed`), the pool's record `daemon\sandboxes.json`, the root's two
junctions and each worktree's recorded path (`git worktree repair`), and writes what it did in `mount.json` and
`mount.log`. Windows keeps the letter of a volume it has seen, so it does not give it to a different volume while
this one is detached (measured on GitHub's Windows runner: `diskpart assign letter=V` for another disk was refused with
"The specified drive letter is not free to be assigned"): what can really take it is a persistent network mapping, a
`subst`, or a first mount on a different PC. An agent that was resumed after a letter change starts in a path with no
conversation under it (Claude Code files them by path; the move below renames them, a letter change does not): that is
the price of a rare event, *a guess* at how rare.

**An update keeps the drive** (w1038). `root.json` carries `devDrive` (letter, size, `inUse`); every install or update builds a
new manifest from the last (`manifestFor`), and the first version left that field out, so the first re-run after a move wiped it and
the next update (the automatic one after a deploy) saw no drive, took none, and wrote `sandboxes.root` and `librarySeed` back to
`<root>\\sandboxes` and `<root>\\seed` (LothDesktop, 2026-10-11, after the 3bc7a07 deploy; its report said "SETTINGS CHANGED although
none was asked for"). Now the record is carried, and a `root.json` that lost it is rebuilt from `devdrive.json` and the VHDX beside
it (`carryDevDrive`; `inUse` when `<root>\\sandboxes` is a junction), so the next update of such a machine puts the drive's paths
back. A settings diff on an update that names no setting is the signal to look for.

**The portal follows the daemon's pool folder** (w1038). A root install's sandbox folder is its installer's, and the daemon's hello
carries its own `daemon.json` pool. `adoptLayout` (`server/machines.ts`) kept the record's folder for a root the portal already knew,
so after the move the portal still said `D:\\work\\ffw\\sandboxes` (the junction) in `list_machines`, `list_sandboxes` and, worse, in every
welcome, which the daemon applies over `daemon.json`: its pool root was the junction path and its seed copy mode was lost (`clone`
is not on the record). Now a hello whose pool folder differs from the record's (same root) replaces the record's folder, seed and
copy mode, and the portal sends the daemon its pool again.

**Idempotent.** `devdrive.ps1 -Action ensure` finds the file in the root: if it exists it is attached and kept, never
recreated; it formats a disk only when the disk has **no partition** (an earlier run was cut off between creating and
formatting, with nothing on it to lose); a partition that holds anything is never touched. The helper tasks are
registered again (same names, `-Force`), the junctions are kept if they point at the right place and retargeted if they
do not, and `daemon.json` is rewritten with the same paths. Tested on a real Windows (GitHub's runner,
`.github/workflows/dev-drive.yml`, `scripts/worker/test/devdrive-e2e.ts`): three runs in a row give the same file
(creation time), the same letter, and the data written to the drive in between is still there.

**When the drive is missing at the daemon's start** (a reboot, a power cut, the attach failing): the host guard knows
the state from its start. New agents and editors in sandboxes are refused with the reason; its first look reports "Sandbox
drive not attached at startup" and starts `ffsb-helper-mount`; if that fails it tries again after 2, 5, 10 and 30
minutes and reports and stops after six (`machine_daemon restart` makes it try again). When the drive is back it starts
the editors that were up and tells the agents that were mid-turn to resume. That is BEAST's recovery path since w466,
unchanged; this install gets the same `hostGuard` settings (above). The root's `daemon\` folder is on the root's own
volume, so the daemon itself runs while the drive is gone.

**Compaction and trim.** The VHDX grows to the most the drive has held and **does not shrink by itself**; deleting a
sandbox frees space inside the drive, not on `D:`. Handing the free space back needs `Optimize-VHD`, which is in the
Hyper-V PowerShell module; `diskpart`'s `compact vdisk` finds free space through NTFS and reclaimed nothing on BEAST's ReFS
drive (245.6 GB before and after, measured 2026-09-24). The installer installs neither (adding a Windows feature is the
owner's decision) and registers `ffsb-helper-trim` (`Optimize-Volume -ReTrim`) and `ffsb-helper-compact` for a person to
start by hand: `compact` refuses while any `Unity.exe` has a project on the drive, retrims, detaches, runs `Optimize-VHD`
(Full with the disk attached read-only, else Pretrimmed), attaches again, and reports ok only if it reclaimed 1 GB. Without
the module it refuses before detaching anything and says how to get it. With block clones the drive holds one seed plus
what each sandbox changed, so the high-water mark is the thing to watch (`devdrive.json` and the file's size).

**Defender.** A Dev Drive is *trusted* when it is formatted, and Microsoft Defender then scans it in **performance mode**
(asynchronous) instead of real-time protection: Microsoft's default for a trusted Dev Drive, and the reason for the
format (sourced: Microsoft Learn, "Set up a Dev Drive on Windows 11", "What is Microsoft Defender performance mode?").
The installer changes nothing in Defender (a security setting is the owner's) and writes `fsutil devdrv query <letter>:`
into `mount.log`. The trust flag is stored in the registry of the PC that formatted the drive and survives a reboot; a VHDX
copied to another PC is not trusted there.

**Block cloning** needs Windows 11 24H2 or Windows Server 2025 (sourced: the same page, "Block Cloning Support"). The
installer reads whether the volume reports it (`fsutil fsinfo volumeinfo`: measured true on GitHub's Windows Server
runner, and the install says so for each PC). Without it, `daemon.json` keeps `robocopy` so the pool counts a full copy
honestly, and the install says why.

**The maximum size** defaults to **what the pool needs, capped by the root's volume's free space** (w1910, lothsahn: "The
maximum should be based on the number of slots and agents and workers selected and anything else that goes into that";
`scripts/worker/devdrive.ts` `DEV_DRIVE_SIZES`, `defaultMaxGB`); `-DevDriveMaxGB N` sets it. It is a ceiling, the file
takes what is written, but a dynamic VHDX never shrinks and the guard holds new agents back while the root's volume has less
free space than the file can still grow (below), so a ceiling the volume cannot hold stops the machine. The old default,
90 % of the volume's *size* up to 1 TB, gave LothLaptop (1 sandbox, 1 agent) a 1 TB drive on a D: with about 870 GB free:
the guard refused every agent ("D:/ 841 GB free (the Dev Drive's file can still grow 996 GB there)").

The need, in GB (GiB): what each part takes on disk on its own, counted once (w1947). A sandbox's LFS files are block
clones of the clone's LFS objects and its Library starts as a block clone of the seed, so those blocks count with the clone
and the seed. Measured on LothDesktop's V: on 2026-10-23 (6 sandboxes, 2 agents each) with cluster maps
(FSCTL_GET_RETRIEVAL_POINTERS: [sandbox-disk.md](sandbox-disk.md)'s `Phys.cs`): a sandbox's own part is its logical size
less what it shares with the clone and the seed. Dedup's sharing between sandboxes is not taken off: a new machine runs none.

| Part | GB | Rests on |
|---|---|---|
| Each sandbox | 30 | the largest of six, slot3 (the median one takes 18): its worktree less the LFS blocks it shares with the clone, 8.4 (Builds, Temp; 1 to 3 in the others); its Library less what it shares with the seed, 17.0 (build caches, BurstCache, reimports; 9 to 16 in the others); its two player folders, 4 (3.7 logical). All measured. The 11 GB over the median sandbox is the room for a sandbox's growth: what days of player builds and imports added. |
| Each agent (sandboxes x agents per sandbox) | 10 | `tmp\` held 109.2 (101.3 on disk) for 12 agent seats, unswept leftovers included: measured |
| Once per install | 38 | the clone 20: bare, no checkout (`git worktree list`, measured); pack 1.4 (`git count-objects`; 1.3 on LothLaptop's new clone) and master's LFS objects 8.9 (`git lfs ls-files -s`), measured, plus 10 for the LFS objects other branches bring (*a guess*, under LothDesktop's ~25 after 11 days, measured by difference: V: used less every other folder). The seed 9 (8.5 on disk), nightly-history 5 (4.6), tools and steam 2, ReFS's own 2 (an empty 80 GB V: on LothLaptop used 1.8): measured |
| Clean-up room | 20 | the clean-up soft threshold, `CLEANUP_SOFT_GB_DEFAULT`, 5 GB above the guard's 15 GB `disk_warn_gb` (lothsahn, w1910: "cleanup space should be 20G"; w1951 kept it at 20) |

w1910's first version summed logical sizes (`du -s`). That counted the seed's blocks again in every Library, the clone's
LFS blocks again in every worktree, and a 10 GB checkout the bare clone does not have: 44 GB a sandbox, 112 for one sandbox
with one agent.

One sandbox with one agent needs **98 GB**, the smallest safe drive; 6 sandboxes with 2 agents each, 358. The cap: the
root's volume keeps 30 GB free (the 20 GB clean-up line plus the guard's 10 GB hysteresis) or a tenth of its free space,
whichever is more (*a guess*). Under the need, the drive gets the cap and the install says so; under Windows' 50 GB
minimum (sourced: Microsoft Learn, "Set up a Dev Drive on Windows 11"), no drive is made and the install carries on
without one. A pool raised later needs a bigger drive: `-MoveToDevDrive` with `-DevDriveMaxGB` makes it again.

**Moving an existing install's sandboxes onto the drive** (`-Update -MoveToDevDrive`; LothDesktop's `D:\work\ffw`). It is
the only thing that touches sandboxes, so it runs only on request, and only when nothing works in them:

1. *Before anything changes* it refuses, naming them, if an agent is in a sandbox (the portal's view of the machine) or
   a Unity editor runs from one, if a sandbox is on a detached HEAD, if a sandbox on `master`, `main` or `develop` has
   uncommitted work (committing there is a person's decision), or if the untracked files are more than a save may carry
   (`SAVE_LIMITS`). It changes nothing in that case.
2. It stops the daemon (`Stop-FFDaemon` without `-Agents`: agents' hosts carry on, [above](#updating)) and **saves every sandbox's work**: the
   uncommitted changes and untracked files are committed on the sandbox's own branch and pushed, as FF Factory's release
   step does (`server/saveWork.ts`, w656). In an ssh session with no GitHub credential the push fails and says so; the
   commit is in the root's clone, which the new worktree uses, so nothing is lost, and the daemon pushes it on the next
   switch.
3. The seed is **moved**, not copied: `<root>\seed\Library` if there is one, else the Library of the sandbox changed last,
   with `robocopy /MOVE` (file by file, so `D:` frees as the drive fills and never holds both).
4. One sandbox at a time: its old Library, worktree and folder are removed; a worktree of the same branch is made on the
   drive and its Library **block-cloned from the seed**; the pool's record (`daemon\sandboxes.json`) and the sandbox's
   Claude conversation folder (`~/.claude/projects/<path slug>`) follow it. Six full Libraries are never copied.
5. The root's two folders become junctions; anything left in them that is not a pool sandbox is set aside whole as
   `sandboxes.before-dev-drive` (never deleted); `daemon.json` is written with the drive's paths; the daemon starts.

It is safe to run again after a stop: a sandbox already on the drive is skipped, one cut off between removal and creation
is created.
A folder that is cut off mid-removal (git dropped the worktree but something held the folder, so it stayed) is no
worktree git lists: an empty one is removed, one with leftovers is renamed `<name>.before-dev-drive` (never deleted), and the move
carries on. Before this fix (found on LothDesktop, w900) such a folder was read as "on a detached HEAD" and refused every resume. It runs in the background for an hour or more; `D:`'s free space before and after is what to report
(`Get-PSDrive D`). Tested on a real git repository with two worktrees, unsaved work, an unpushed commit, a cut-off run, and
a refused one (`scripts/devdrive.test.ts`); *not yet run on LothDesktop*.

**Restarting a Windows daemon by hand.** Use `machine_daemon restart`, never `schtasks /end` and `/run`. The task's action is a
headless console host that starts the supervisor (`run-daemon.ps1`), which starts node; ending the task ends the console host and
can leave the supervisor and the daemon running, and the next `/run` then starts a second pair (two daemons answering the portal
and the Unity slots mailbox, seen on LothDesktop after the w900 move). `Stop-FFDaemon` ends the whole tree by command line.
The installer starts the daemon only with `Start-ScheduledTask` after it has stopped the old one that way.

**One daemon per machine (w1918).** Three daemons answered LothLaptop's Unity slots mailbox after its updates. Two guards now
keep it to one:
- `Stop-FFDaemon` (`server/machineDeployWin.ts`) kills again after 5 s and fails, naming the pids, when any is still running
  after 15 s, so an update never starts a new daemon beside a survivor.
- A daemon that sees a newer live daemon of the same machine id on its mailbox (`arbiter.json`'s `startedAt`,
  `machine/unitySlots.ts`) ends with exit code 75 (`DAEMON_YIELD_EXIT`, `machine/daemon.ts` `yieldToNewer`), and its
  supervisor takes 75 as "do not start it again" (Windows only: launchd or systemd would start it again). Its agents run on (w605); the newer daemon takes them back.

A daemon of another machine id on the same home folder, or one too old to write `startedAt`, is only reported ("another
process (pid N, machine ..., started ...) is answering this machine's Unity slots mailbox"). Only a daemon running this code
yields, so strays from before it are stopped by the next update's `Stop-FFDaemon` when they run from this install's folder.

**Uninstall.** It attaches the drive first if it is not (the sandboxes' unpushed work is checked through the junction),
stops what runs from the root or the drive, takes the junctions away, removes the three SYSTEM tasks (only those whose
arguments name this root's VHDX), detaches the drive and deletes the file, then deletes the root. `check` lists the
tasks and the file. Nothing is deleted outside the root's folder; the drive's contents go with its file.

### The whole root on the Dev Drive (w1070)

**TL;DR:** On Windows with a Dev Drive the **whole worker root lives on the drive**, at `<letter>:\ffw` (`V:\ffw` on
LothDesktop), with no junctions. The folder the person gave (`D:\work\ffw`) is only the drive's **host folder**. FF Factory
reports and guards the drive's space as the machine's disk. lothsahn, 2026-10-12: "If using a dev drive, the entire folder
structure should be under V: Then we won't need the folder symlinks or anything"; "report space of the V: drive to ff factory
instead of the D: space for disk. And then cap the vdisk file at 275GB".

**What stays in the host folder, and why** (`scripts/worker/driveRoot.ts` `HOST_FILES`):

| File | Why it cannot be on the drive |
|---|---|
| `devdrive.vhdx` | the drive itself: a file cannot hold the volume it is the file of |
| `devdrive.json` | its letter, read by the boot mount (`ffsb-helper-mount`, SYSTEM, 30 s after boot) before the drive is attached |
| `daemon\` and `secrets\` | the daemon (its code, `daemon.json`, logs, `run-daemon.ps1`, the agent hosts' and the pool's records) and the machine credential. The daemon is what remounts the drive (its host guard runs `ffsb-helper-mount`), so it must not run from it: a dropped `V:` would take the daemon, its agent hosts and its logs with it, and nothing would remount it until the next logon. The `FFFactoryDaemon` task names `D:\work\ffw\daemon\run-daemon.ps1` directly, so it also starts at a logon that comes before the boot mount. BEAST was planned to keep the same three in `C:\ffw-anchor` ([worker-root.md](worker-root.md) 2.2), but its install made no anchor: its daemon is in `F:\ffw` (measured, w7178). Here `daemon.json` names them, with no junctions (`worker.ts` `layoutOf(root, anchor)`) |
| `moved.json` | where the root is: `worker.ts update --root D:\work\ffw` and `install.ps1 -Update -Root D:\work\ffw` follow it |

The helper scripts the boot mount runs stay in `%ProgramData%\ffsb-helpers`. A changed letter is followed: the boot mount
repoints `daemon.json`, the pool's record and the worktrees on the drive (`devdrive-lib.ps1` `Update-LetterDependents`).
**If V: drops while the machine runs**, the daemon on D: sees it (its host guard), stops the turns in sandboxes, remounts it
through `ffsb-helper-mount` (at once, then 2, 5, 10 and 30 minutes) and restarts the editors and resumes the agents, as on
BEAST ([self-recovery.md](self-recovery.md)).

**A new install** (`install.ps1`, `worker.ts install`) makes the drive first, in the folder given, and installs the root on it
(`install` step 0). **An existing w900 install** (sandboxes and seed on the drive behind junctions, the rest on D:) is made
again with **`install.ps1 -Reinstall -Root D:\work\ffw [-DevDriveMaxGB 275]`** (`worker.ts reinstall`; lothsahn: "Instead of
doing a move, can we just do a fresh reinstall on LothDesktop instead?"):

The old root's folder stays as the anchor: it keeps the new drive's VHDX, `devdrive.json`, the daemon and the credential, and
everything else goes to the drive (lothsahn: "The daemon and support files from the installer should go in d:\ffw. But all
the players, slots, everything else should go to V:"; "I meant keep the existing folder. Keep it at d:\work\ffw").
`-Anchor <folder>` puts those in another, new or empty folder instead, and the old root's folder is then removed.

1. It refuses, changing nothing, while the portal names an agent on the machine, a process uses the root or the drive (an
   editor, a build, a player, the nightly lab), or a sandbox holds a commit no remote has or an uncommitted file
   (`sandboxRisks`; commit each on its branch and push first). It needs an elevated session (an administrator's ssh). The new
   drive asks for the old one's letter by name: Windows keeps it reserved for the old volume.
2. It stops the daemon and first puts the clone, `nightly`, `tmp` and `scratch` aside in `<host>\.reinstall` (renames: a
   folder that will not move, because a process holds a file in it, stops it with all of them put back and nothing deleted;
   LothDesktop's first run on 2026-10-12 failed there after the old drive was gone, on find.exe and head.exe left by an
   agent's pipeline in `tmp`). Then it copies the Library seed (without BurstCache and BuildCache) off the old drive when it
   fits with 5 GB to spare (else the first new sandbox imports its Library, an hour or more), deletes the old drive and its
   tasks, and deletes everything else of the old install.
3. It installs as new with every setting and the credential of the old install (paths in the carried `daemon.json` settings
   rebased onto the new root): a new drive (`-DevDriveMaxGB`), the root on it with the daemon and the credential in the host
   folder, the clone seeded from the old one (its Git LFS
   objects too), `nightly`, `tmp`, `scratch` and the seed moved in file by file, a nightly lab task repointed if the machine
   still has one (the nightly run is portal-fired since w864, with `FF_NIGHTLY_ROOT` from the daemon's root), the sandboxes'
   Claude conversations renamed to the same sandbox names in the new root.

Lost by a reinstall: the sandboxes' worktrees (made again from their pushed branches when work is placed there), their
Libraries (block-cloned from the seed again), the players' copied builds, and the daemon's own state (its pool record, ended
agents' records).

**The disk FF Factory reports for the machine is the drive's.** The meters (`stats`) measure the volume of the clone, the
clean-up the volumes of the home folder, the clone and the sandboxes, the pool's guard the sandboxes' volume: all `V:` once
the root is there. The host guard still watches the host volume, because a dynamic VHDX that cannot grow takes the drive away
(BEAST, 2026-09-24), but it judges it by **whether the file can still grow to its maximum** (`hostGuard.devDriveVhdx`,
`devDriveMaxGB`; `server/hostHealth.ts` `roomLevel`), not by a number of GB: with a 275 GB cap and a file at 250 GB, D: at
39 GB free is fine; with the file at 200 GB it warns (no new editors or agents), and below `criticalFreeGB` it is critical.

Three fixes from LothLaptop's reset V: (w1918, 2026-10-23):

- **The maximum is the VHDX's own.** `devdrive.ps1 -Action status` reads it with `Get-DiskImage`, which needs no
  administrator rights (measured on LothDesktop: 300 GB). An update over the link records that number in `devdrive.json`,
  `root.json` and `daemon.json`'s `hostGuard.devDriveMaxGB` whenever it differs from the record. Before this, LothLaptop's
  guard judged an 80 GB drive by a stale 1024 GB record.
- **The disk line measures the clone's volume, else the sandboxes', else the root's.** When all three folders are gone, it
  measures the root's drive (`V:\`), never the home folder's (`machine/daemon.ts` `diskPath`). Before this, LothLaptop's line
  read "190 GB of 928 GB" (C:) while `V:\ffw\repo` was missing.
- **A machine's clean-up soft threshold fits its drive.** It is at most a quarter of the fullest volume's size, and never
  below the 20 GB clean-up line (`CLEANUP_SOFT_GB_DEFAULT`; `server/cleanup.ts` `softFreeBytes`; the daemon's runner sets
  `fitSoftToVolume`). The floor stays 20 GB, not the guard's 15 GB warn (w1951), so clean-up starts before the guard refuses
  work. The soft threshold itself defaults to 20 GB since w1951 (config sets BEAST's to 40). The old 80 GB default was meant
  for big disks: an empty 80 GB V: with 76.9 GB free read as
  low, and every 15 minutes the clean-up said it could not free enough. A drive the installer sizes (w1910's `defaultMaxGB`)
  keeps 20 GB free at its fullest, so a quarter of it is crossed only once the drive is mostly full. The portal host keeps
  the number set for it.

**If the drive comes back empty** (it was reset or made again by hand: LothLaptop, 2026-10-23, w1918), what is on D: is
intact, and the rest is made again by the update over the link and by the daemon: `machine_update` clones the repo again (the
installer clones whenever `<root>\repo` has no `HEAD`, `worker.ts` `cloneRepo`) and recreates the root's folders, and the
pool remakes each free sandbox whose folder is gone, once the sandbox root and the clone are there, on its branch (the clone's,
else origin's, else its base; `machine/sandboxes.ts` `remakeGone`, once per sandbox per daemon run). A folder with no `.git`
counts as gone: an agent placed there meanwhile makes its folder at its start, empty but for its own files (LothLaptop's slot1
had the w1915 worker in it). The worktree is then added beside it and its `.git` moved in (`git worktree repair`), so the
agent's files stay and it runs on in the checkout; a folder that holds a checkout's own files but no `.git` is left, as an
error. A remake a daemon restart cuts off (an update landing mid-checkout) is made again by the next daemon from the worktree it
had added (`Rec.remaking`); a plain create cut off still reads as an error. Work never pushed went with the drive. While the drive is not attached there is no sandbox root, so nothing is remade
then.

The maximum of an existing drive cannot be lowered in place (ReFS cannot shrink a volume, and `Optimize-VHD` needs the Hyper-V
tools; both measured on LothDesktop on 2026-10-12): an update keeps it and says so; a reinstall makes the drive again.

#### Growing the drive (w1918)

A larger maximum is the ops worker's `machine_update` with `dev_drive_max_gb` (the only control; lothsahn: "just build scoped
commands for the functionality needed ... But no way into machines"). The update writes it as `wantGB` in the host folder's
`devdrive.json` (`scripts/worker/worker.ts` `wantDevDriveGrow`), and the daemon's host guard grows the drive once nothing in a
sandbox would lose work (`machine/hostGuard.ts` `growIfIdle`). What holds it: an editor up, and an agent mid-turn (starting,
running), waiting on a permission, between turns with a tool still running (`activeTool`), or between turns with a timed run
of its own (the daemon's `idleHold` port). An agent between turns with none of those does
not (w5906, lothsahn: "An agent host pid was blocking the grow.  Please file a fix so that doesn't happen again"; on
2026-11-26 lothdesktop's grow waited for 74e5a46e, w5814's own worker, and then for 2c75765f, w5475's, until the ops worker
stopped its host by hand). Once nothing else holds the grow (no editor, no busy runner on the drive, the drive there), the
guard stops each such host through the daemon's own stop op, the one a pause uses (`stopIdle`: up to 20 s for it to end), and
grows in the same look, about 30 s after the last turn ended. A stopped worker resumes at its next message as any stopped
one does; one whose host has not ended holds the grow to the next look. Until it grows the portal hears "Dev Drive: grow
pending" with who holds it and why, and again when that changes (the daemon log at most every 2 minutes, the portal's report
every 15), so the line never names agents that left long ago.

A pending check-in does not hold the grow either (w7656, lothsahn: "Nothing should be using the V: on LothLaptop. Why didn't
it upsize?"; on 2026-12-02 LothLaptop's 98 to 137 GB grow waited about 8 minutes on "agent1: a check-in at
2026-12-02T08:02:18.992Z", a worker waiting for CI, until the machine was paused from its tray). A check-in (`wake_me`, and a
`blocked_on` or CI wait's resume, which is one too) is the portal's (`server/wake.ts`), not the agent host's: the guard stops
that host like any other idle one, and the stop leaves the check-in pending. One that fires while the drive grows is refused
by the daemon ("the Dev Drive is being grown to N GB"); the portal queues that message again instead of ending the worker in
error (`server/machines.ts` `DEV_DRIVE_GROW_REFUSAL`, `requeueRefused` on `machine`: the ledger shows it Blocked on its
machine, and it does not move to another computer), tries it again every minute (`CAP_REFUSED_HOLD_MS`), and the worker
resumes on it once the drive is back. `server/w7656GrowCheckIn.test.ts` and `server/machineGuard.test.ts` show both halves. While it grows, new agents and editors wait (`blockReason`), and
the guard does not look at the drive, which is detached on purpose.

The detach ends no process by itself: a GitHub Actions runner run from the drive either dies with it (w3721: LothDesktop's
ffu-lothdesktop-1 and -2 live in `V:\ffw\ffu-runners`, and the 2026-11-08 20:33 UTC grow left both offline) or lives on over
a mapping that is gone and crashes later (w11541: after the 2026-12-25 23:12 UTC grow both did, `Runner.Listener.exe`
c0000006, underlying status 0xC000026E `STATUS_VOLUME_DISMOUNTED`, 10 and 34 minutes on; the guard had taken them for up and
started neither again). So the grow waits while a runner whose folder is on the drive runs a job, then stops every idle one
(`winStopScript`, which refuses while the runner has a job) and sees each gone before the drive is taken away. One that took a
job at the last moment, or cannot be stopped, puts the grow off (2 or 30 minutes) and those already stopped start again. After
the grow, done or failed, each is started afresh (`runnerRestartScript`); a held machine's wait for the lift, and LothLaptop's
for its own look (w8413). Until then nothing else in the daemon starts one (`runnerTaken`). The portal hears "Dev Drive: CI
runners started again", or "... still down" with the reason.

The grow is the SYSTEM task `ffsb-helper-grow` (`scripts/privileged/ffsb-helper.ps1` `grow`), with fixed arguments like the
other helpers. It reads only `wantGB` from the state file and refuses a size that is smaller (ReFS cannot shrink), larger than
the volume that holds the VHDX, or wanted while a Unity editor uses the drive. It detaches the VHDX (`diskpart expand vdisk`
needs a detached disk: [expand vdisk](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/expand-vdisk)),
expands it, attaches it again at its letter (in a `finally`, so a failed expand still reattaches it), extends the ReFS volume
online (`Resize-Partition` to `Get-PartitionSupportedSize`'s maximum), and writes the new `maxGB` with the want cleared. The
next update records that maximum for the host guard's estimate.

A grow not yet done is taken back by the same control (w2748, lothsahn: "Change FF Factory so a 300 GB update clears the
pending grow"): `machine_update` with `dev_drive_max_gb` at or below the drive's maximum drops `wantGB` from `devdrive.json`
(`scripts/worker/worker.ts` `cancelDevDriveGrow`, `scripts/worker/devdrive.ts` `cancelledGrow`), and the guard has no grow
pending. Never edit the state file by hand.

A drive made before the task existed gets it the first time a larger size is asked: the update runs `devdrive.ps1 -Action
ensure` again, elevated, which registers the helpers with `grow` among them. That is one administrator prompt on the PC's
desktop, waited for 5 minutes (the daemon runs in the user's session, so its update can show one; an ssh session, in session 0,
cannot, and says so). Declined or unanswered, the want is still written, and the grow waits for the task.

**What the update's report says about the drive (w9543,** lothsahn: "Please update the grow job so you can get positive
confirmation in the future"). LothLaptop's update of 2026-12-17 (200 to 280 GB) ended with baseline items and "Settings: none
changed": the installer's `Dev Drive:` lines fell out of the report's last lines, and the daemon's "grown" went only to the
dispatcher. Now every update that names `dev_drive_max_gb`, `dev_drive` or `move_to_dev_drive` on Windows prints one block,
read on the machine (`scripts/worker/worker.ts` `setupDevDrive`, `server/devDriveReport.ts`):

```
Dev Drive report: VHDX C:\ffw\devdrive.vhdx (V:), 280 GB asked
Dev Drive report: before: maximum 200 GB; V: 200.0 GB total, 31.2 GB free
Dev Drive report: after: maximum 200 GB; V: 200.0 GB total, 31.2 GB free
Dev Drive report: outcome: asked of the daemon: devdrive.json asks for 280 GB; ...
```

The total and free GB come from `devdrive.ps1 -Action status` (`[IO.DriveInfo]`, no administrator rights), with the host
volume's, so a size larger than that volume is refused before anything is written. The outcome is one of: **made** (a new
drive), **already that size** (the maximum is what was asked; a pending grow is taken back), **asked of the daemon** (the larger maximum is in `devdrive.json`), **refused** (smaller than the maximum, or more than
the host volume), **waiting on the administrator prompt for the grow task** (`ffsb-helper-grow` is not installed), or
**failed** with the error. A larger maximum shows in the report's Settings as `~ devDriveMaxGB: 200 -> 280`.

The portal keeps the block whole in the `[machine update for wNNN]` message (`server/machineRollout.ts` `linkReportSummary`,
`server/opsWorker.ts` `linkUpdateMessage`). For a grow left to the daemon, it adds the daemon's own word if it came first
(`Dev Drive: grown` with the size measured after it, `grow pending` with what holds it, `grow failed` with the error) or says
it has not grown yet; then it watches that machine's host guard reports (`OpsWorker.devDriveHostReport`, saved in
`ops-worker.json` across a portal restart, for 7 days) and sends the requester's orchestrator one follow-up once it grows or
fails: "[machine update for wNNN] <machine>'s Dev Drive: grown, after its update (read on the machine): grew V: from 200 to
280 GB ...; measured now: V: 280.0 GB total, 111.2 GB free; VHDX ...". The host guard's grown report carries that measured
size and the VHDX (`machine/hostGuard.ts` `growIfIdle`).

**A paused machine takes the update and grows (w9543, read in the code).** A tray pause ends the machine's runs, editors and
agent hosts (`machine/pauseStop.ts`) and refuses new ones; nothing in the link update (`server/machines.ts` `linkUpdate`,
`scripts/worker/linkJob.ts`), the daemon's rollout or the host guard's grow (`machine/hostGuard.ts` `growIfIdle`) checks the
pause. So `machine_update` runs on a paused machine, and its grow runs sooner there: what holds a grow (an editor, an agent
mid-turn, a CI job on the drive) is what the pause stops. A person's hold on a request is not a gate on either. Only an
offline daemon (no link) stops the update.

Tested: `server/devDriveReport.test.ts` (the report's block for each outcome, the daemon's outcome in it, the Settings line
behind many baseline items), `server/opsWorker.test.ts` (w9543: the follow-up, across a portal restart), `scripts/devdrive.test.ts` (the helper against faked disks: grown, never smaller, never past the host volume, never under
an editor, reattached after a failed expand), `server/machineGuard.test.ts` (waits while anything is in a sandbox, holds new work
while it grows, retries a failure after 30 minutes), and the real VHDX in `scripts/worker/test/devdrive-e2e.ts` (64 to 72 GB,
data kept, CI's `dev-drive.yml`).

### The portal's ssh (w568)

The portal updates an installed machine by having its installer run again there. A daemon from w1596 on takes the update,
a restart and the unload over its own link ([Updates over the daemon's link](#updates-over-the-daemons-link-w1596)), so a PC
that joins with a code needs no ssh; it still gets the portal's key where an sshd already runs (w6913). ssh stays for an older daemon, for `machine_daemon start` and `stop`
(`start` is the only way back for a daemon that is not running), and for the ops worker's diagnosis (`server/machines.ts`
`controlDaemon`, `removeMachine`). An install without `--no-ssh` sets that ssh up itself, and nothing is done by hand on the
portal's host or in its VM:

1. **The portal's key onto this machine.** `GET /machine/ssh`, with this machine's own credential (never from an
   unauthenticated source), gives the line
   `from="<the portal's tailnet address>",no-agent-forwarding,no-port-forwarding,no-X11-forwarding ssh-ed25519 ...`.
   It goes where this account's sshd reads keys:
   - on Windows, for a member of Administrators, `C:\ProgramData\ssh\administrators_authorized_keys`, which is
     Windows' default `Match Group administrators`. It is written in the install's one administrator step, with the
     firewall rules, and its ACL is Administrators and SYSTEM only;
   - otherwise `~/.ssh/authorized_keys`: the account and SYSTEM only on Windows, 0600 in a 0700 folder on a Mac.

   A line for the same key, pasted by hand earlier, is replaced in place. A re-run changes nothing. `root.json`
   records the line, and the uninstall removes exactly the lines for that key, unless it was there before the
   install.
2. **This machine's host keys into the portal.** The installer reads them from this machine's own sshd over loopback
   (`ssh-keyscan 127.0.0.1`: no network in between). It sends them to `POST /machine/ssh`, with this account's user
   name and the name the portal reaches it by: its tailnet MagicDNS name, or `--ssh-host` / `-SshHost`.
   - The portal keeps them on the machine's record, in its data, so a migration moves them and the backups keep
     them.
   - It writes them, pinned, into its own account's `~/.ssh/known_hosts2`, which ssh reads by default beside
     `known_hosts` (`server/machineSsh.ts`), and makes the record's ssh host `user@name`.
   - It tries its ssh at once. The installer prints `it reaches this machine as ...`, or why not.
   - A key is never accepted on first use.
   - A computer registers only its own host (w10946, `server/machineSshOwn.ts`): the name or an address of the tailnet
     device the request came from, as `tailscale whois` and the portal's own name lookup say. A host another record
     holds is refused; if a computer replaces another, an owner removes the old record first. The same host and keys
     again (every update does this) need nobody.
   - A host key other than the pinned ones waits for an owner. The computer's page shows **ssh key changed** with
     **Review**: both fingerprints, **Confirm new key** and **Reject**. Only an owner's own click decides; an
     orchestrator's `portal_action` is refused. The owners are told when it happens. Until then the old pin stays in
     force and rollouts go on over the daemon's link; only the ssh fallback does not get in if the old key is gone.
     The installer prints why and finishes.

No sshd running here (the Windows OpenSSH Server service, a Mac's Remote Login) is said, not fatal: the daemon works,
only those four actions cannot reach it. `--no-ssh` / `-NoSsh` skips both steps. Such an install's daemon tells the portal
(w4674: the hello's `ssh`, read from root.json's `authorized-key` entry), and the portal, the rollout and the ops worker plan
no ssh to it: they name the link update, or a local worker in one of its sandboxes, instead.

**Where each key lives, and why:**

| Key or pin | Where | Why |
|---|---|---|
| The portal's private key | the portal's VM only: `/srv/fff/home/.ssh/id_ed25519` (and the encrypted backups) | the portal opens the ssh connections |
| The portal's public key line | each machine, in the file above | that machine's sshd lets the portal in, from the portal's address only |
| The machines' host keys | the portal's data in the VM: each machine's record (`state.json`), written into `/srv/fff/home/.ssh/known_hosts2` at start and on each change | the portal checks it reaches the real machine; data, so a rebuilt VM keeps them |
| Machines from before the installer did this | `deploy/vm/guest/machines.ssh` in git, written into the VM's `~/.ssh/config` and `known_hosts` by `fff-machine-ssh` (guest install, `fffctl update`) or the host's `deploy/vm/host/machine-ssh.sh` | kept as the repair and check tool until every machine runs an installer from w568 on |
| The FFBox host (Loth2400) | nothing about the machines: only its own key to the VM's admin account (`/etc/fff-vm/ssh/`) | `machine-ssh.sh` ran there, but wrote into the VM over `fff-vm ssh` |

### Linux

A Linux PC (Ubuntu; biscuit, 2026-10-07) installs as a Mac does, with `install.sh`, into a root such as `~/ffw`. The
daemon runs as a **systemd user service** (`server/machineDeployLinux.ts`), as the user who installs it:

| | |
|---|---|
| The unit | `~/.config/systemd/user/com.fffactory.daemon.service`, enabled; `systemctl --user status com.fffactory.daemon`, log in `<root>/daemon/logs/daemon.log` |
| Supervisor | `Restart=always` (10 s), the Mac's KeepAlive; `requireSupervisor` checks it and `KillMode=process` |
| Agents through a restart | `KillMode=process`: a restart or an update stops the daemon only, so its agent hosts and Unity editors keep running (w605); systemd's default would kill everything in the unit's cgroup. A stop or an uninstall ends the agent hosts itself |
| Out of the daemon's cgroup | each Unity editor and agent host starts in a transient scope of its own, `systemd-run --user --scope --unit=ffw-unity-…`/`ffw-agent-…` (`machine/linuxScope.ts`, w2474), so an out-of-memory kill takes that editor and not the daemon with it. On biscuit on 2026-10-28 at 10:23 and 10:52 UTC the kernel's OOM killer ended a Unity of 9.6 GB and then one of 13.4 GB in the daemon's cgroup, and systemd's default `OOMPolicy=stop` failed the whole unit with `oom-kill` (systemd-oomd logged nothing). The unit also says `OOMPolicy=continue`, for what still runs in it (agents adopted from before, or a PC where scopes do not start). `systemd-cgls --user` shows them. The daemon first checks that a scope's command really runs (with no user bus `systemd-run` runs nothing and still exits 0) and starts them as before where it does not |
| Display | `WantedBy=graphical-session.target`: the daemon starts with the desktop session and gets its `DISPLAY`/`WAYLAND_DISPLAY`, which Unity needs. Turn on automatic login for a PC nobody sits at. The installer says so when the user's manager has no display yet |
| After a logout, over ssh | the installer runs `loginctl enable-linger`, so the user's manager (and the daemon) keeps running and `systemctl --user` works over ssh, which the portal's `machine_daemon` uses. If polkit refuses it, it says to run `sudo loginctl enable-linger <user>` |
| Sleep | the daemon holds a logind inhibitor (`systemd-inhibit --what=idle:sleep`) while agents run; for a PC that must never sleep, also `sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target` |

**What it needs first** (the installer checks each and changes nothing until all pass):

- **Node 22.6+ that runs TypeScript.** Ubuntu's own `nodejs` package is built without it (`ERR_NO_TYPESCRIPT`), whatever
  its version, so the installer skips it. Unpack the Linux x64 build from nodejs.org into `~/.local/node` (the installer
  and the probe look there) and put `~/.local/node/bin` on your PATH in `~/.bashrc`.
- **git 2.48+ and git-lfs**: `sudo apt install git git-lfs` (Ubuntu 26.04 has git 2.53; 24.04 has 2.43, so add
  `ppa:git-core/ppa` there first).
- **Claude Code**, logged in: `curl -fsSL https://claude.ai/install.sh | bash`, then `claude` once.
- **Unity**: Unity Hub for Linux, with the project's editor version; editors are found in `~/Unity/Hub/Editor/<version>/Editor/Unity`
  and in any folder the Hub chose (its settings: `~/.config/unityhub`, lower case). The editor's log is `~/.config/unity3d/Editor.log`.
- **The portal's ssh**: `sudo apt install openssh-server`; the installer adds the portal's key to `~/.ssh/authorized_keys`
  and registers this PC's host keys with its tailnet name, as on a Mac. The tailnet policy must let `tag:fff-portal`
  reach it on 22 ([RUNBOOK](../deploy/vm/RUNBOOK.md) section 1, "Adding a machine").

**Differences from a Mac:** built players are `FinalFactory.x86_64` (Unity's Linux build; the guard and the slots know
them, and the slot config is `~/.config/finalfactory/player-slots.json`, as on a Mac); the game's save folder is
`~/.config/unity3d/Never Games/finalfactory`. There is no Unity dialog watch on Linux yet, and the daemon's removal of
old Unity editors leaves Linux editors alone. `add_machine` without `worker_install` refuses a Linux PC (the portal
never deploys one over ssh), and `migrate` refuses on Linux: there is no older layout to move.

## A second instance's daemon (w14)

A computer that works for two portals (Final Factory's and a project's own, docs/project.md) runs one daemon per portal.
The second is a real install into its own root, so that it takes updates over its link from its own portal like any
other (`self_update`, "Updates over the daemon's link" above) and its workers run in agent hosts that outlive a daemon
update. Before w14 such daemons were started by hand from the portal's own checkout and stayed on that commit.

```
# Windows (as the user, not elevated)
powershell -File scripts/worker/install.ps1 -Root F:/ffw/lens-factory/root -PortalUrl http://127.0.0.1:8892 -Instance lens `
  -RepoUrl https://github.com/<owner>/<repo>.git -MaxUnity 0 -NoFirewall -CredentialFile <file with the machine credential>
# macOS
bash scripts/worker/install.sh --root ~/lens-factory/root --portal-url http://<portal>:8892 --instance lens \
  --repo-url https://github.com/<owner>/<repo>.git --max-unity 0 --credential-file <file>
```

`--instance <name>` (`-Instance`) fills in what the command line leaves unset (`instanceOptions`, scripts/worker/worker.ts):

- **Its own service:** `FFFactoryDaemon-<name>` or `com.fffactory.daemon.<name>`, so the main install's check
  (`serviceElsewhere`) does not refuse it and an update restarts this daemon, not the main one. `--service` names another.
- **Its own firewall groups** (`--firewall-suffix`, default the name) and **Unity slots mailbox** (`<root>/unity-slots`).
- **Cleans nothing outside itself:** no clean-up passes, no leftover reaper and no tray (as `--no-cleanup`). The
  computer's main install does those, and its reaper spares this root's workers (`sameRoot`, machine/leftovers.ts).
- **No ssh set-up** (`--no-ssh`): the main install already set ssh up, and the portal reaches this daemon over its link.
- **Its own Claude Code folder** for its agents: daemon.json `env` sets `CLAUDE_CONFIG_DIR` (default `<root>/claude`,
  `--claude-config-dir` names another, e.g. the folder a hand-made daemon used, to keep its transcripts). The daemon sets
  `env` on itself at start; `tools` publishes the plugins there.

root.json records `instance`; an update keeps it, the service, the suffix and daemon.json's `env`. The machine needs a
record on that portal first (`POST /api/machines/join`, docs/project.md); its credential is that record's.

### Moving a hand-made one onto it

A hand-made instance whose daemon.json names a worker root as its own (`root`, with `appDir` and the sandboxes in it)
becomes this install in place, with the same machine record and credential (its `tokenFile`). Run worker.ts directly
from a checkout (not migrate.ps1/migrate.sh, which take today's layout), from a shell that is not one of its agents':

```
node scripts/worker/worker.ts migrate --config <inst>/daemon.json --root <inst>/worker --instance lens \
  --from-service <its task or LaunchAgent label> --claude-config-dir <inst>/claude-worker \
  [--repo-url <the project's repo>] --dry-run
```

First run it with `--dry-run`: it prints the plan and changes nothing. Then run it without that flag. **Before:** no
agent there is mid-turn (it refuses otherwise) and no Unity editor runs in its sandboxes. **What it does:** it installs
`root.json`, `<root>/repo` (seeded from the old clone; `--repo-url` defaults to that clone's origin), `<root>/daemon` and
the `FFFactoryDaemon-<name>` service. It copies the daemon's state (sandboxes.json, published.jsonl, cleanup files,
`gh-app/`, `unity-mcp/`) into `<root>/daemon`. Then it stops the old daemon, which it finds by its daemon.json on the
command line; it refuses while a daemon runs that it cannot tell apart. It points each sandbox's git at the root's clone,
keeping the old link as `.git.pre-ffw`, starts the new daemon, and **disables** (does not delete) the old task, or boots
out and disables the old LaunchAgent. The pool limits (`maxUnity 0` included: an instance may run no editor) and the
other settings come from the old daemon.json. `CLAUDE_CONFIG_DIR` comes from `--claude-config-dir`, or else from the old
`env`. **What stays:** the sandboxes in their folders, with sandboxes.json's paths, so the conversations resume. The old
clone, the old daemon folder, its temp folder and the old daemon.json also stay. Nothing is ever deleted, and `--cleanup`
refuses in place. Settings the old start script set (e.g. `FF_CLI_SCRUB`) carry only if they are in daemon.json `env`.
It adds no firewall rules and so asks no administrator prompt: it runs unattended, and a prompt nobody answers held the
first run on BEAST with the old daemon stopped (2026-11-14). The hand-made daemon had none; an instance whose players need
them adds them with an update from an interactive PowerShell.
**Undo:** `migrate --root <inst>/worker --rollback` stops and removes the new service, restores each `.git`, sets
`root.json` aside as `root.json.rolled-back` (else the old daemon offers updates for the removed install), and
re-registers and starts the old service. Never `uninstall` that root: it holds the old daemon's clone and sandboxes.

## Uninstall

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File <root>\daemon\src\scripts\worker\uninstall.ps1 -Root <root>
```

```bash
bash <root>/daemon/src/scripts/worker/uninstall.sh --root <root>
```

1. **Refuses, naming them**, while an agent there is mid-turn (the portal says) or a sandbox holds unpushed commits or
   uncommitted files (git says: `log HEAD --not --remotes`, `status`). `-Force` / `--force` discards them.
2. Asks to confirm (`-Yes` / `--yes` skips it).
3. The portal forgets the machine (`POST /machine/unenroll`: its agents stopped on purpose, its record and token gone).
   `-KeepRegistration` leaves the record (no portal, or a rolled-back migration whose record is the old daemon's).
4. Removes the task or LaunchAgent (waiting until launchd has let the daemon go), then stops whatever still runs from the
   root (sandbox editors, slot players, agents' shells; never Unity Hub, never itself).
5. Removes the firewall groups, the portal's ssh key line (unless it was there before; the admin file in the same
   administrator step) and the slot config (if it points into the root).
6. Deletes the root (`rmdir /s` and `rm -rf` never follow a junction or symlink), then runs the check below and lists
   what it left on purpose.

### Leaves-nothing-behind checklist

`worker.ts check --root <root> [--service <name>]` prints each line `gone` or `LEFT`; the uninstall runs it last and
exits 5 if anything is left. Windows: the root folder; the scheduled task; the two firewall groups (only those this
install made); any firewall rule whose program is under the root; the slot config pointing into the root; processes
whose command line names the root; HKCU Run entries naming the root. macOS: the root, the plist, the loaded
LaunchAgent, processes naming the root, the slot config.

The task's registry key (`HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\TaskCache\Tree\<task>`) cannot be read
without admin rights (measured: `reg query` fails non-elevated even for a task that exists), so it is not in the
automatic check; from an administrator PowerShell, `reg query "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\TaskCache\Tree\FFFactoryDaemon"`
must fail after an uninstall.

## Migrating a machine from today's layout

```powershell
# a checkout of ff-factory to run it from (the install keeps its own copy in <root>\daemon\src)
git clone --depth 1 https://github.com/Final-Factory/ff-factory.git $env:TEMP\ff-factory
powershell -NoProfile -ExecutionPolicy Bypass -File $env:TEMP\ff-factory\scripts\worker\migrate.ps1 -Root <root> [-From <old daemon folder>] [-OldSlots <old slot root>] [-Nightly <old nightly root>] -DryRun
```

- **`-DryRun`** lists what moves where, by rename (same volume: instant, undone by renaming back) or by copy (another
  volume: the space it needs), and what stays. It changes nothing.
- **Without it:**
  1. The root is installed beside the old layout (the same checks as an install), clone included, while the old daemon still runs.
  2. The daemon's state and each sandbox's Claude conversations are copied: `~/.claude/projects/<old folder name>` to the new one, so the agents resume there.
  3. Once no agent there is mid-turn (the portal says; it refuses and names them otherwise), the portal is told the daemon stops on purpose (`POST /machine/stopping`: its offline redeploy over ssh leaves the machine alone until a daemon says hello again; a portal without that route needs `machine_daemon stop` first), the old daemon stops (the migration checks nothing of it still runs), and each sandbox moves into the root (its editor must be stopped first). Its git is pointed at the root's clone: the branch and its commits fetched over, unpushed ones included; a new worktree entry made, with the old `.git` file kept as `.git.pre-ffw`; the index rebuilt and the staged part put back. Status and both diffs are compared before and after, and any difference rolls the whole migration back.
  4. The seed and the nightly lab follow (rename or copy), and the daemon state gets a second, verified pass (counts, sizes, SHA-256 of files under 1 MB).
  5. The daemon starts from the root with the machine's own credential and its old settings (host guard, protected paths, MCP server, limits), and the portal takes the root's folders from its hello.
- Progress for long copies is one line rewritten in place on a terminal (`\r` + ESC[K, no indent: w508's lesson), a
  plain line every 10 s otherwise. Copies are file by file, never tar, so a file written meanwhile cannot break them
  (w508); the second pass catches what changed.
- **`-Rollback`** (until cleanup): the root's task goes, each sandbox goes back with its old `.git` (and without the
  reimport folder the move armed), the seed and the nightly back, the old task or LaunchAgent restored from the copy
  saved before, and the portal's record gets the old folders back when the old daemon says hello.
- **`-Cleanup`** (after the new install has run well; it checks that the portal sees it online with its root): deletes
  the `.git.pre-ffw` files, the old daemon folder and the old slot root, and prunes the old clone's worktree entries
  for the moved sandboxes (the clone itself is untouched). **`-Legacy`** also archives `~/ff-worker` into
  `<root>/scratch/legacy/ff-worker` and removes the old ad-hoc lab tasks (`FF-Build-*`, `FF-LiveMP-*`, `ff-worker-leg`,
  `ff-detach-test`), each exported to `scratch/legacy/tasks/` first (decision 10).

The old slot root and the nightly lab are named on the command line, never guessed, so a run can never take a folder
that belongs to something else. The firewall step of the migration replaces the "Final Factory player slots" group
with the root's slots; after a rollback, `scripts/nightly/setup_player_slot_firewall.ps1 -Root <old slot root>`
(in the game repo) puts the old ones back.

## Per-machine commands (done; the old folders are gone, 2026-10-10)

Every machine's migration into its worker install folder has run, and the places the machines used before (the old
main clone, slot pool and nightly lab outside the install folder, on LothDesktop, the Macs and BEAST) are gone
(lothsahn, 2026-10-10: "those folders are all gone"). What replaced each lives inside the install folder: `repo/` (the install's own bare clone), `players/` (the slot pool) and `nightly/`
(the nightly lab), so on LothDesktop `D:\work\ffw\repo`, `D:\work\ffw\players` and `D:\work\ffw\nightly`. The game
repo's scripts take the slot root and the nightly root from `FF_PLAYER_SLOT_ROOT`, `FF_NIGHTLY_ROOT` or
`FF_WORKER_ROOT` (the daemon gives its agents all three) and refuse without them; they no longer guess a place.

A machine that still has its old folders (a new one, or one restored from a backup) migrates with the same tool; the
common steps are:

Common to all: tell the people with workers there; stop each sandbox editor (`unity stop`); wait until no agent there is
mid-turn; run the dry run, read it, then the same command without `-DryRun`. The firewall's UAC prompt appears on the
PC's desktop: someone at the PC answers it. Watch a day (`list_machines`, a worker started in a moved sandbox, an
editor start), then `-Cleanup`.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File $env:TEMP\ff-factory\scripts\worker\migrate.ps1 -Root <install folder> -From <old daemon folder> -OldSlots <old slot root> -DryRun
```

```bash
git clone --depth 1 https://github.com/Final-Factory/ff-factory.git /tmp/ff-factory
bash /tmp/ff-factory/scripts/worker/migrate.sh --root ~/ffw --old-slots <old slot root> --max-sandboxes <n> --dry-run
```

- The git on a Mac must be 2.48 or newer (`brew upgrade git`; the M3 had 2.46). BEAST's git was 2.45 when measured:
  `winget upgrade --id Git.Git -e`, which is Ben's call since it is his PC.
- `~/.steamcmd-home` stays: last-resort uploads are a person's job.
- BEAST goes last: the portal gone from it first (w499, w510), and it turned into an ordinary machine
  (`convert_machine beast to: "ssh"`). Its slot config must not point at a removable stick: `D:` there is a 32 GB
  FAT32 stick labelled "BIOS" (`player_slots.py fixed-root` says so).
- The nightly lab does not follow the root by itself on a machine that still has a scheduled task naming a root; since
  w864 the portal fires the night, so there is no task to re-point (docs/intake.md, "Nightly e2e regressions").

An open choice for BEAST: with the root on `F:` (the Dev Drive, so sandboxes, seed and slots keep block clones and hard
links), the daemon's own code is on `F:` too. Since w466 the daemon is what remounts `F:` when Windows drops it, and
its supervisor could not restart it while `F:` is gone (worker-root.md 2.2). The alternative is the root on `C:`
(259 GB free, NVMe), giving up the Dev Drive's block clones for new sandboxes. The recommendation is `F:`, keeping the
`ffsb-helper-mount` SYSTEM task at boot as the fallback that brings `F:` back after a reboot. *(Guess: a drop without a
reboot then needs a person; it happened once, 2026-09-24.)*

Then `-Cleanup -Legacy` (`~/ff-worker` and the four old tasks; decision 10). `F:\ffsb\_scratch` (141 GB) is reviewed
by hand first. `F:\ffsb\_review` is the portal's. `C:\ffsb\_base` is Ben's: cleanup only prunes its worktree entries
for the moved sandboxes.

## Built players run only from the slots

- `scripts/nightly/player_slots.py` (the pool, w350) is the one way a player starts: `launch`, `FF_LAUNCH` in bash,
  `slot_path`/`acquire_or_fallback` in Python. The daemon gives agents `FF_PLAYER_SLOT_ROOT=<root>/players`; scripts
  outside it read the slot config the install writes (`layout: sandbox-pairs`, `count`: the sandbox count).
- **Each sandbox has its own pair** (lothsahn, w576): `player_slots.py` finds its sandbox (`FF_UNITY_HOLDER`, else the
  working folder under `<root>/sandboxes/slotK`) and uses only `slotK-0` and `slotK-1`. A build already in one is
  reused; a second, different build takes the other; `--peer 0|1` (or `FF_PLAYER_PEER`) picks one. So a 2-peer run of
  one build shares `slotK-0` unless its client passes `--peer 1`, and a cross-build desync check (host on one build,
  client on another) gets one folder each. A process outside every sandbox has no player slot (the nightly lab's
  `slotnightly-0` and `-1` are gone since w1099; the installer removes them); the sandbox is `FF_SANDBOX_ID`, else
  `FF_UNITY_HOLDER`, else the working folder.
- The workers' guard refuses a shell command that starts `finalfactory.exe` or a `finalfactory.app` outside a slot
  (`server/guard.ts` `checkPlayerLaunch`), naming the slot launcher to use; in sandbox slotK it also refuses another
  sandbox's pair.
- **Changing the sandbox count:** the ops worker runs the installer again with `--max-sandboxes N` (`ops_worker machine_update`, never a person; it refuses N below the sandboxes
  there). It adds or removes pairs (a folder a player still runs from stays, said), replaces the firewall group, writes
  the slot config, and the portal takes N from the daemon's next hello. `add_machine` on a root install changes its
  other limits in place and refuses `max_sandboxes`.
- Game repo (PR #1116): `lab.py`'s remote Windows peer refuses instead of starting from its build folder, and the mode2
  CI runner on BEAST turns the pool on (decision 8); ff-agents: the determinism-audit skill and its recipe launch through
  the slots.
- The Unity editor needs no slot: a firewall rule names the program path, and the editor's path is fixed per Unity
  version (BEAST has one rule set for `C:\Program Files\Unity\Hub\Editor\6000.3.19f1\Editor\Unity.exe` after months of
  editors in many sandbox folders, measured in w511). The install adds rules for every editor the Hub lists, in their
  own group.
- `NotifyOnListen` is never changed (decision 7).

## Testing

Everything here runs against a throwaway portal, never the live one: `node scripts/worker/test/portal.ts <scratch>
<port>` starts the real server in portal-only mode with a scratch data folder, one machine record and its credential
in `<scratch>/credential.txt`, and a driver on port+1 (`POST /sandbox {name}`, `GET /machine`).
`scripts/worker/test/oldLayout.ts` builds today's layout in scratch for a migration test: a daemon running from
its own folder under its own task name, a clone, and a sandbox holding an unpushed commit plus staged, unstaged and
untracked work.

Test installs use their own service name (`-Service FFWorkerTest-…` / `--service com.fffactory.…`), their own Unity slots
mailbox (`-UnitySlotsDir`), `-NoCleanup` (the test daemon must not clean a computer that holds other work: since w1596 it also
runs no leftover reaper, which reads every process on the computer and the shared player slots, starts no tray, and on a Mac
leaves the computer's player-slots pointer alone; daemon.json `leftovers: false`, carried by its updates; root.json's `testInstall` records it, w7042) and, where the computer's own git is older than 2.48,
`-AbsoluteWorktrees`. Once git makes a worktree with relative paths it marks the clone
`extensions.relativeWorktrees`, and every older git refuses to open it (measured: git 2.45.1 says "unknown repository
extension"). So on a real install every git the daemon and its tools use must be 2.48+, which is why the installer
requires it.

What was run (2026-10-06):
- **BEAST** (Windows 11), against the throwaway portal on port 8799:
  - install, refused with git 2.45 and changing nothing; re-run, a safe re-run;
  - a sandbox created through the portal as a worktree of the root's clone;
  - uninstall refused with an unpushed commit and an uncommitted file named; after pushing, a clean uninstall with every check line `gone` and the portal's record removed;
  - migration of the old-layout fixture: dry run, migrate, rollback (old daemon and folders back, the portal's record restored), migrate again, cleanup (old daemon folder deleted, the old clone's worktree entry pruned), then uninstall with `-Force`. Nothing was left.
- **M5** (macOS 26.4), through an ssh tunnel to the same portal: install (relative worktree paths with git 2.50), a sandbox, uninstall refused for an uncommitted file, then a clean uninstall with every check line `gone`.
- Not run: the elevated firewall step. This agent cannot answer a UAC prompt; the script parses, and its rules match the game repo's `setup_player_slot_firewall.ps1`. The first real install shows it.
- Not run: a migration of a real machine, and a fresh install of a new machine against the live portal. That needs w512's enrollment for its credential.
- Unit tests: `scripts/worker-install.test.ts` and `server/playerLaunch.test.ts`, in CI.

## Decisions it follows (lothsahn, 2026-10-06)

1. The root is any folder; nothing assumes a drive.
2. The daemon runs as the user who installs it.
3. No HOME override: tools keep their files in the home folder, listed above.
4. GitHub access through a vault token the portal hands out (w512, w11633): the join brings one for the clone on every OS, and
   the daemon gets its own after it connects. Nobody runs `gh auth login` for a worker computer.
5. The game's save and data folder stays where the game puts it.
6. Slot names: `slotK-0` and `slotK-1` for sandbox slotK, K = 1..N, N the sandbox count (w576, replacing
   `slot0..slotN-1`).
7. Never `NotifyOnListen False`; the installer makes the slot rules once.
8. BEAST's CI runner uses the slots.
9. Sandboxes are renamed in place.
10. `~/ff-worker` and the old tasks archived then removed, at migration time with his go; `_scratch` reviewed first.
11. A fresh clone (no `--reference`).
12. git 2.48+ required; the installer offers to install it.
