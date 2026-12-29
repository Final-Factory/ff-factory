# Self-recovery: disk space, the sandbox drive, memory, crash-safe data

The point of FF Factory is that nobody has to be at the host. So the failures that stop everything
must heal by themselves. On 2026-09-24 one did not. C: filled up: leaked headless browsers held
24 GB of RAM, the pagefile tried to grow by 37-39 GB, and a big editor allocation failed. The
dynamically expanding Dev Drive VHDX then could not grow ("Write operation failure with status
0xC000007F", STATUS_DISK_FULL). Windows surprise-removed F:, every Unity editor on it died, and
reattaching it needed an administrator.

Three parts now handle that class of failure.

## 1. Privileged helpers (installed once, as administrator)

`scripts/install-privileged-helpers.ps1` registers one on-demand scheduled task per action. Each
runs `%ProgramData%\ffsb-helpers\ffsb-helper.ps1` as SYSTEM with arguments fixed at install time.
That folder is writable only by SYSTEM and Administrators. The app's user gets read + run rights on
those tasks (task DACL `GRGX`), so it can start an action but cannot change what it runs or pass
arguments. There is no arbitrary command path.

| Task | Does |
|---|---|
| `ffsb-helper-mount` | attach the VHDX if it is not attached, bring its disk online, give its data partition the drive letter, wait for it. Also runs **at every boot** (30 s after startup). Each step is retried three times; when the storage cmdlets are refused ("Access denied" from the storage CIM provider, seen at boot on 2026-09-24), it falls back to `diskpart` to attach the VHDX and assign the letter. Every attempt goes to `results\mount.log` |
| `ffsb-helper-trim` | `Optimize-Volume -ReTrim` on the Dev Drive: free space inside the volume is handed back to the VHDX |
| `ffsb-helper-compact` | refuses while any `Unity.exe` has a project on the drive; retrim, detach, `Optimize-VHD` (Full with the disk attached read-only, else Pretrimmed), reattach; reports ok only if it reclaimed at least 1 GB. Without the Hyper-V module and with a ReFS volume it refuses up front, without detaching (see the VHDX policy) |
| `ffsb-helper-detach` | detach the VHDX, for the recovery self-test; refuses while any `Unity.exe` uses the drive |
| `ffsb-helper-reboot` | a reboot in 2 minutes (`shutdown /a` cancels it). Since w8513 not installed by default (an install with the defaults removes it), and refused unless an administrator opted the machine in with `%ProgramData%\ffsb-helpers\may-reboot`; also refused unless automatic logon is set up, and at most once per 6 hours |
| `ffsb-helper-pagefile` | only with `-PagefileGB N`: a fixed pagefile of N GB, from the next boot |

**A worker install's Dev Drive (w900)** uses the same three tasks (`mount`, `trim`, `compact`; the others are not
registered), made by `scripts/install-privileged-helpers.ps1 -Flex …` from the installer. `-Flex` makes the letter a
preference: if another claim has taken it, the next free letter from V: down is used and what stored the old one is
repointed ([worker-install.md](worker-install.md#the-dev-drive-w900)). The helper's attach code now lives in
`scripts/privileged/devdrive-lib.ps1` (copied beside it), unchanged for BEAST, which has no `-Flex`.

Each writes `%ProgramData%\ffsb-helpers\results\<action>.json` (`ok`, `at`, `detail`). The app
starts one with `schtasks /run /tn ffsb-helper-<action>` and waits for that file
(`server/privileged.ts`). Since w510 the only caller is BEAST's daemon's guard, and it starts `ffsb-helper-mount`
only (`machine/hostGuard.ts`): the portal's `host_recovery` actions that started the others are gone. `trim`,
`compact`, `detach` and `pagefile` stay installed, for a person to start by hand at BEAST
(`schtasks /run /tn ffsb-helper-compact`).

`-User` defaults to the account of the app's `ffsb-server` logon task (else the account running the
installer). It must resolve to a SID before anything is registered; over OpenSSH `USERDOMAIN` is
`WORKGROUP`, so the installer never builds the name from it. Re-run the installer after pulling a new
version: it copies the current helper script and registers new actions (it is idempotent).

```powershell
# once, as administrator (e.g. over SSH with an elevated account):
.\scripts\install-privileged-helpers.ps1 -Vhdx C:\ffsb-devdrive.vhdx -Letter F
.\scripts\install-privileged-helpers.ps1 -PagefileGB 48      # also offer a fixed pagefile
.\scripts\install-privileged-helpers.ps1 -Uninstall
```

**After a reboot or a power cut.** A VHDX attachment does not survive either. `ffsb-helper-mount` attaches it at boot, and BEAST's daemon's guard starts it again when the drive is missing and retries (below). The supervisor (`scripts/supervise.ps1`) no longer waits for the drive before it starts the portal (w510: the portal holds no sandboxes); after an unclean stop the portal waits up to 15 minutes for it before it resumes BEAST's agents ([restart.md](restart.md)). The boot trigger is registered by `install-privileged-helpers.ps1`, so re-run it once (as administrator) after updating to get it.

**Reboot and automatic logon.** Unity editors need the interactive desktop (GPU), and the app
starts at logon (the `ffsb-server` task). After a reboot without automatic logon nothing comes back
until someone logs in, so the helper refuses. To allow reboots as a last resort, set up automatic
logon with Sysinternals Autologon, which stores the password as an LSA secret, not in plain text.
Prefer to leave it off and fix what makes reboots necessary. The daemon's supervisor reads the same setup (w6792) to tell a
machine that comes back by itself after a reboot: on such a machine a daemon still stuck 15 minutes after the stuck state
began, with no working daemon brought back, reboots the machine, and the portal shows when and why ([machines.md](machines.md),
"A machine that reboots itself"). Since w8513 both are opt-in per machine and off everywhere by default (lothsahn: "never
reboot LothDesktop or BEAST").

## 2. The host guard (`server/hostHealth.ts`)

Two guards run these decisions (`HostHealthMonitor`). **The portal's** has no sandbox drive (w510: it runs only the
orchestrators and the dispatcher; `HostDeps.watchDrive` is false, `server/index.ts`): it measures the volume of its
data folder (`dataDir`: state, transcripts, attachments) and each of `hostDiskPaths`, reports, and runs the clean-up of
this computer. It gates nothing (`SessionManager.startGate` is gone) and never blocks on or reattaches a drive.
`host_recovery` takes only `cleanup`. **A machine's daemon's** (`machine/hostGuard.ts`, below) owns that machine's
sandbox drive. Before w510 the portal's guard watched the sandbox drive too, and `host_recovery` also had `remount`,
`trim`, `compact`, `selftest` and `reboot`.

Every `hostGuard.pollSeconds` (30) it measures the volumes above (the sandbox root's, on a daemon;
`hostDiskPaths`, where you put `"C:/"` when the Dev Drive's VHDX lives on C:), free RAM, and, on a daemon, whether the
sandbox root exists.

**Disk levels**, with `hysteresisGB` (10) before a level clears. The portal's own host, its dedicated VM, is low below
`hostGuard.warnFreeGB` (20) and critical below `hostGuard.criticalFreeGB` (10) (w1101, lothsahn: "Let's just set the
warning to 20GB both in code and in config." and "Critical level for the portal should be 10GB"; settable with
set_app_config, critical below warn). A machine's daemon has its own levels (`disk_warn_gb`, `disk_critical_gb` in its
daemon.json):

| Level | When (any watched volume) | What happens |
|---|---|---|
| warn | below the warn level | a `[host]` message to the orchestrator and a push (kind "Host health"); on a machine's daemon, new sandbox agents and editors there are also refused with the reason |
| critical | below the critical level | also: a clean-up pass with every rule runs (at most every 10 minutes); the daemon's guard also stops sandbox editors nobody is working in |

Above the warn level, an editor start on a sandbox whose Library is cold (no `Library/ArtifactDB`) warns, and starts,
when free space is under `disk_warn_gb` + 18 GB (`LIBRARY_REIMPORT_GB`, `SandboxPool.coldLibraryWarning`, w3502): the
whole re-import writes about that much (slot1 on LothDesktop, 2026-11-07: V: from 37.8 to 14.2 GB free, w3482). The
warning is in the start's answer, the daemon log and an event to the portal.

**A clean-up request starts on a low disk** (w3328). The warn and critical levels refuse every new sandbox agent, and that
used to include the worker sent to free the space: on LothDesktop, 2026-11-07, w3247's clean-up worker was refused at
16 GB free and w3327's at 17 GB ("disk space is critically low ... new agent processes wait until space is freed"), so
nothing but the daemon's own pass could free space. Now a request whose work is freeing disk on a machine carries the
flag `diskCleanup` (WorkItem.diskCleanup, `{ machine, by, at }`), and its workers on that machine start past both levels:

- **Who sets it**: the person's orchestrator, `request_work` (or `update_work`) with `disk_cleanup: "<machine id>"`
  (`false` takes it back), or the dispatcher, `start_agent` with `work_id` and `disk_cleanup: true`, which marks the
  request for the sandbox's machine. Never the title or the brief: a request titled "clean-up" without the flag waits at
  the gate like any other (server/orchestrators*.test.ts, the w3328 test). The orchestrator's and dispatcher's low-disk
  rules (server/agents.ts, the `disk` rule) tell them to set it on every clean-up they file or start.
- **How it reaches the gate**: `machineSandboxSpec` (server/agents.ts) puts `diskCleanup: true` in the worker's
  LaunchSpec when a request it serves, open or stalled, is a clean-up of that machine; the daemon's `startRefusal`
  (machine/daemon.ts) passes it to the guard's `blockReason('agent', { diskCleanup })` (server/hostHealth.ts). An older
  daemon ignores the field, and the worker waits as before.
- **Past `noNewHeavyWork` too** (w11636): the flag also lets the request start on that machine while it takes no new heavy
  work, unless the request is marked as building something (docs/machines.md, "noNewHeavyWork").
- **The floor**: `DISK_CLEANUP_FLOOR_GB`, 3 GB (shared/types.ts). Below it on any low volume (for a Dev Drive's host
  volume, the room its file can still grow), even a clean-up worker waits, with "disk space is below the clean-up
  floor". Why 3: a fresh worker with one clone wrote 68 MB to its temp folder (measured on BEAST, 2026-11-06), so 3 GB
  is about forty times its own writes, and leaves room for the agents the critical level asked to commit and end their
  turn to finish their last writes. Below it a full volume is near enough that a start could fail mid-way, and the
  daemon's own pass (every 10 minutes while critical) is the safer first step.
- **What it does not change**: an offline or growing Dev Drive still refuses every agent; the flag never starts an editor
  (`blockReason('editor')` ignores it); what the worker may delete is still its guard's (the worker install folder only,
  w896). Other work stays gated as before.

**The sandbox drive** (a machine daemon's guard; the portal's has none). When the sandbox root disappears:
1. The guard remembers the editors that were up and the agents mid-turn in sandboxes (from its
   last look), stops those turns, and reports.
2. It starts `ffsb-helper-mount`. If the volume holding the VHDX has less than `remountMinFreeGB`
   (30) free, it runs the clean-up and waits for space first.
3. Failed attempts retry after 2, 5, 10 and 30 minutes; after 6 it reports and stops trying
   (`machine_daemon restart` makes the daemon's guard try again; `host_recovery remount` is gone).
4. When the drive is back, it restarts those editors one at a time and sends each interrupted
   agent a resume message (check git status, re-pin Unity, continue).

The guard knows the drive's state from the moment it starts: before its first look (5 s in) it used to say
"ok", so after a reboot an agent could start on a missing F:. Now a drive missing at start blocks new agents and editors
at once, the first look reports "Sandbox drive not attached at startup" and remounts it, and between two looks a drive
that went away blocks new work immediately.

**Memory and editors.** A new editor on a machine with a guard needs `limits.minFreeRamGB` (10) free (the portal hands
that value to its own daemon). An editor whose sandbox has had no agent activity for `unity.idleStopMinutes` (120;
`sandboxIdleStopMinutes` in the daemon's `daemon.json`), and no agent mid-turn, is stopped, by the pool.

**Clean-up** runs all the time, not only in an emergency: see [Continuous clean-up](#5-continuous-clean-up)
below. The critical level also starts a pass (at most every 10 minutes). On the portal's guard that is the pass over
this computer; a daemon's guard runs none of its own ([beast-machine.md](beast-machine.md)).

**The orphan headless-browser reaper** (`server/reaper.ts`). Scripts that drive a headless browser
(screenshots, Playwright checks) sometimes die or hang and leave it running. Agents may not end
browser or node processes by hand (the guard), so a guard does it: once at startup, then every
`hostGuard.reapEveryMinutes` (15). Since w510 that is BEAST's daemon's guard; the portal's does not reap
(`server/index.ts` wires no `reap`). It only matches automation browsers:
- anything under Playwright's own folder (`%LOCALAPPDATA%\ms-playwright\...`; its WebKit carries no
  profile on the command line), or
- Edge, Chrome or Firefox started `--headless` with a profile under the temp folder.

The user's own browser, this server and Claude processes are never matched. A matched browser is
reaped when it has run longer than `hostGuard.reapBrowsersAfterHours` (3; 0 turns the reaper off),
or when whatever started it has been gone for 10 minutes. A node script driving it goes too, once
it is older than the limit. The whole process tree ends and its temp profile is deleted. Each
action is logged, reported as a `[host]` message and push, and shown as `lastReap` in
`system_status`. Profiles left without a process (`edge-*`, `playwright_*dev_profile-*`) are removed
by the clean-up once untouched for an hour.

**The recovery self-test** (`host_recovery` "selftest", which detached the drive through `ffsb-helper-detach` and
timed the reattach) was removed with the portal's drive watch in w510. `ffsb-helper-detach` stays installed.

The orchestrator can set `hostGuard.devDriveVhdx` (kept as a clean-up keep entry; the portal does not mount it) and the
clean-up settings (below) with `set_app_config`, and act by hand with `host_recovery cleanup`. `system_status`
and the sidebar's meters show the portal's guard: one disk meter per watched volume in its guard colour, and a banner
while disk space is low. A machine's guard reports reach the same places as `[host <machine>] …`.

### On BEAST's daemon (w466)

BEAST's sandboxes run on its own machine daemon ([beast-machine.md](beast-machine.md)), and the portal is moving to a
VM on the FFBox host ([portal-on-ffbox-host.md](portal-on-ffbox-host.md)). So the parts of this guard that are about
BEAST's sandbox drive run in that daemon (`machine/hostGuard.ts`, decided as D11). They use the same decisions
(`HostHealthMonitor`), against the daemon's own pool, agents and link:

- **The drive:** the watch on the sandbox root (F:), and the remount through `ffsb-helper-mount` (at once, then 2, 5,
  10 and 30 minutes, six attempts, with `remountMinFreeGB` on the VHDX's volume). Then the editors that were up are
  started again, and the agents that were mid-turn in sandboxes are told to resume.
- **Gating:** while the drive is gone or disk space is low, the daemon refuses new sandbox agents and editors with the
  reason.
- **The disk levels** over the sandbox root and `hostDiskPaths`, and **the headless-browser reaper**. The sandbox root's
  volume is judged by the pool's `disk_warn_gb` / `disk_critical_gb` (the portal's welcome; w1581, docs/machines.md
  "One floor per sandbox volume"), the other volumes by `hostGuard.warnFreeGB` / `criticalFreeGB`.
- **Its reports** reach the portal (`host_report`, queued while the link is down) and go to the dispatcher and the
  push notifications as `[host beast] …`. Its state is on the machine's record (`host_health`).

The daemon gets these settings in its `daemon.json` at deploy (`hostGuard`, from this config's `hostGuard`,
`hostDiskPaths` and `limits.minFreeRamGB`), only as the portal's own host. It keeps them when `convert_machine` makes
it an ssh machine. The helpers are Windows-only, so elsewhere the guard does not start.

**One guard per drive** (w510): the portal's guard never owns a drive (`watchDrive: () => false`, `server/index.ts`).
It measures its own disks and does not watch or remount BEAST's drive, bring that daemon's sandboxes back, or reap. (From
w466 until w510 it took the drive over when the daemon had no guard: an older daemon, or none. A daemon from before
w466 now has no guard, so nothing watches its drive; redeploy it.) What the daemon does not run is the clean-up: that
is the portal's for BEAST, since BEAST's daemon cleans nothing itself (`machines.cleanupFor`), and `machines.cleanup` on
the other machines. Nor the idle-editor stop, which is its pool's. The portal's `host_recovery` reaches none of this: a
daemon's guard that gave up (six failed mounts) starts again when the daemon restarts (`machine_daemon restart`).

### CI runner units recover by themselves (w5263, w5264)

On biscuit on 2026-11-23 the disk filled at about 08:36Z, and two of its Final-Factory/ffu runners took no job for four
hours, until a worker restarted them by hand at 12:28Z (w5262). The journal and `_diag` logs gave the cause:

- **ffu-biscuit** (user unit `ffu-runner.service`): its Runner.Listener aborted with "No space left on device" while
  writing its `_diag` log. `run.sh` copies `run-helper.sh.template` over `run-helper.sh` on every start, and on the full
  disk that copy came out empty, so each restart exited at once. With `Restart=always` and no `RestartSec`, systemd hit
  `start-limit-hit` on restart 16 (08:37:08Z) and stopped trying, though the disk was free again an hour later.
- **ffu-biscuit-2**: its Runner.Worker died with exit code 134 on the full disk (08:37:16Z). The listener's dispatch of
  that job also faulted on ENOSPC, logged only when the unit stopped ("Worker Dispatch failed ... No space left on
  device"). The listener never finished the job, so it kept polling GitHub with `status=Busy` and took nothing.
- **ffu-biscuit-4**, the same day at 11:41:27Z: a global OOM kill hit one test binary of its `check` job. systemd's
  default `OOMPolicy=stop` then ended the whole unit, and the job (ffu PR #998's `check`) ended as Canceled.

So the daemon (`machine/runnerUnits.ts`, ticked once a minute from `machine/daemon.ts`, Linux only) finds each systemd
user unit in `~/.config/systemd/user` that runs a registered runner: its `ExecStart` is `<dir>/run.sh` and `<dir>/.runner`
exists. For each one:

- **(c) The drop-in.** It writes `<unit>.d/ff-runner-recovery.conf` with `StartLimitIntervalSec=0`, `RestartSec=30s` and
  `OOMPolicy=continue`, then runs one `systemctl --user daemon-reload`. Doing this on every tick is the installer and
  update path: a unit that ffu's `tools/ci-runners/install-ffu-runner.sh` adds later gets the drop-in within a minute, and
  so does a unit whose drop-in someone removed. The unit file and the runner's name, labels and count stay as they were.
  With `OOMPolicy=continue`, an OOM kill ends only the process the kernel chose: the test fails that job, and the listener
  lives on to take the next one.
- **(a) A failed unit** (`ActiveState=failed`, whatever its `Result`) gets `reset-failed` and then `start`, but only while
  its volume has more free space than the pool's disk floor (`diskCriticalGB`, default 10 GB). Below the floor it would
  only fail again.
- **(b) A stuck listener.** A listener counts as stuck when its `_diag` log has been busy since its last idle line, and
  stays that way for 10 minutes (`STUCK_MS`), with no Runner.Worker under it in any look during that time. Busy lines are
  a job handed to it, `Running job`, `Worker finished` and a poll with `status=Busy`. Idle lines are a job `completed`,
  `Listening for Jobs` and `finish job request`. Such a listener gets `systemctl --user restart`. One look is never
  enough: a job that ends well has no worker for the instant between "Worker finished" and its "completed" line.
  The rule never fires while a worker runs, and never while a bench turn (`machine/benchRunners.ts`) or the load gate
  (`machine/loadRunners.ts`) holds that listener paused. A look while it is paused also clears the count.

A unit this recovery started or restarted is left alone for 15 minutes (`COOLDOWN_MS`). Every action goes into the
daemon log as a `runner units:` line. The tests, built from ffu-biscuit-2's own log lines, are in
`server/w5263RunnerUnits.test.ts`.

**The bench pause and a stuck listener.** The bench pause stopped ffu-biscuit-2 at 08:37:25Z, 9 s after its dispatch
fault, so the pause did not cause the stuck state. It cannot cause one either: it pauses only a listener with no worker
whose log has no fresh job hand-off (`holdsJob`), and it continues any listener that is handed a job during the look. A
paused listener is in SIGSTOP, so it does not poll at all. After SIGCONT it opens a new broker session, and it polls
`status=Busy` only if it was already stuck before the pause. What the pause can do is hide a stuck listener for as long
as a bench turn lasts. Rule (b) picks it up 10 minutes after the turn ends.

### Windows CI runners at Normal priority (w6163)

A Windows runner started through its scheduled task (`Start-ScheduledTask`, which the daemon uses to start one again) runs
at the task's priority. The default is 7: BelowNormal class, I/O Low and memory priority 2, and its jobs inherit all
three. At logon it starts from the Startup folder's `.cmd` at Normal. Of the task priorities, only 4 starts a process at
Normal in all three; 5 and 6 lower the memory priority.

`machine/runnerPriority.ts` runs once a minute from `machine/daemon.ts` and looks only at ffu- runners.
- **The task.** It reads each running listener's scheduled task at the first tick, for a runner folder not seen before,
  and every hour.
- **The processes.** It reads the class, I/O and memory priority of the listener and of the cmd.exe and conhost.exe it
  runs under, when the listener is new. Under enforce it looks again 30 minutes after a raise that failed or stayed low,
  or whose class reads below Normal again. run.cmd starts a relaunched listener (a new pid) under the same cmd. Each pid
  is checked to be the runner's own image (Runner.Listener.exe, then cmd.exe or conhost.exe) and no younger than its
  child before anything is read or set.

Under `enforce` (the machines `RUNNER_PRIORITY_ENFORCE` lists):
- It sets a task above 4 to 4 with `Set-ScheduledTask`. That is the user's own task, so no elevation is needed; the
  Schedule service rewrites its own copy of the task.
- It raises each of those processes below Normal to Normal in all three priorities (SetPriorityClass, ProcessIoPriority,
  ProcessMemoryPriority) and reads them back, so the jobs started after that run at Normal.
- Nothing is restarted, a job already running keeps its priority, and a process above Normal is left alone.
- A runner running a job has its task set at the first tick it is between jobs.
- A "parent" that started after its child is a stranger with a reused pid: the chain ends there and it is left alone.
- A raise that fails or does not hold is tried again after 30 minutes, not every minute.

The first step listed no machine and only logged (lothsahn's lockout rule). Its lines on LothDesktop (2026-11-26 20:22Z)
showed both tasks at 7 and both listeners at BelowNormal, I/O 1, memory 2, read at the daemon's Medium integrity. The
second step lists LothDesktop. BEAST stays log-only in code: `enforce` in its daemon.json is read as `warn`, and
`ops_worker runner_priority enforce` is refused for it, under Ben's standing hold on its
system settings. daemon.json `runnerPriority` (`off`, `warn` or `enforce`) overrides the default at the daemon's start;
`ops_worker machine_update runner_priority warn` sets it with nobody at the machine, and is the recovery. A failure is
logged once and changes nothing else. ffu's
`install-ffu-runner.ps1` registers new tasks at 4 with no 72-hour limit (ffu #1204).

### Runner temp folders on macOS and Windows (w5999)

On Linux each runner unit's `ff-runner-tmpdir.conf` drop-in (w5834) puts its temp files inside the worker root. The
daemon does the same on macOS and Windows (`machine/runnerEnv.ts`, ticked once a minute, a real daemon only), so no
runner writes `clr-debug-pipe-*`, `dotnet-diagnostic-*` or a job's scratch into the system temp folder:

- **macOS.** Each `~/Library/LaunchAgents/actions.runner.*.plist` that runs `<dir>/runsvc.sh` of a configured runner
  gets `EnvironmentVariables.TMPDIR` (`<dir>/_tmp` inside the root, `<root>/runner-tmp/<dir name>` outside it, short
  enough for macOS's 104-byte socket paths) and `DOTNET_EnableDiagnostics=0`, written with `plutil -replace`. The plist
  is the only place that reaches .NET's pipes: they open when the runtime starts, before the listener reads `.env`. This
  writes outside the root, in the runner service's own configuration. The original is kept once in
  `<root>/tmp-daemon/runner-env/` (in `<root>/tmp` before w8340).
- **Windows.** Each runner (the census' listeners and `<root>\ffu-runners\*` holding `.runner`) gets `TEMP`, `TMP`,
  `TMPDIR` and `DOTNET_EnableDiagnostics=0` in its `.env`, which Runner.Listener loads into its own environment at start
  (`LoadAndSetEnv`) and its workers inherit. A runner on C: would be written there too, said in the log.
  It also gets `DOTNET_STARTUP_HOOKS`, a small library in `<root>\tools\runner-console` (w11484,
  `machine/runnerConsoleHook.ts`). To cancel a step the runner gives up its hidden console and never takes it back, so
  each program its clean-up steps then start opened a visible terminal window: 11 a cancelled FFU gate job, 204 on
  LothLaptop on 2026-12-25 (measured). The library takes the hidden console back as the cancelled step ends. On a busy computer Windows
  refuses that for a moment (error 1; 17 of 222 single tries, measured 2026-12-27), so it tries for a few seconds (w11709). .NET starts
  no program whose hook file is missing, so the daemon sets the variable only after it built the library and a program of
  that runner started with it, looks at both on every pass, and empties the variable when either fails. A hook somebody
  else put in that `.env` stays.

A listener that started without it (macOS: `launchctl print`'s `environment` block lacks it; Windows: it started before
`.env` last changed) is restarted **once**, and only while idle: no worker under it, its log not busy, not paused by a
bench turn or the load gate, not an operations runner, not a Windows service (`.service`), its 15-minute cooldown over,
and still idle in a fresh census just before. macOS restarts it with `launchctl bootout` and `bootstrap` (a plain
SIGTERM to `runsvc.sh` would stop it for good). Windows ends the listener with exit code 2, which `run-helper.cmd`
answers by launching a new one in the same scheduled task.

Recovery needs nobody: the restart is written to `<root>/tmp-daemon/runner-env.json` first. A restarted runner with no
listener on two looks a minute or more after its restart (a launchd job that did not load; a Windows listener that gave
up on "A session for this runner already exists" after its 4 minutes of retries and exited 5) is started again:
`launchctl kickstart` or `bootstrap`, or its scheduled task or `run.cmd` (`runnerRestartScript`). That is tried at most
every 10 minutes, never while a hold has the machine's runners or the load gate keeps that runner for its lift, and for
up to 24 hours, then said and dropped. One seen back 6 minutes after its restart is done, and is never restarted again
for that temp folder, across daemon restarts too. Every action is a `runner env:` line in the daemon log; nothing here
ever stops an agent from starting. Tests: `server/w5999RunnerEnv.test.ts`.

The state file and the kept originals were in `<root>/tmp` until w8340, a folder a worker can write: a forged restart
entry there was started by recovery (on macOS a `launchctl bootstrap` of the plist it named). They are in `tmp-daemon` now,
which no worker writes. The old `<root>/tmp/runner-env.json` is looked at once per machine, when the new file is
missing: read as a regular file only (no link, no FIFO, at most 1 MB), moved and removed, and a marker
(`tmp-daemon/runner-env.migrated`) closes the old place for good, whatever that look found (w7241's pattern). What it
held is read as a worker may have written it: restart entries need a name, a folder and a finite time, their times are
clamped to the move's, the heal and revive marks are not carried. Its restart entries are started only for a runner
`runners()` reports with the same name, folder and plist; one it does not know is dropped at the first look. The clean-up
never ages out `runner-env.json`, the marker or `runner-env/`. An old file that cannot be read at that look (EACCES,
EBUSY) gets no marker and is looked at again. What the move cannot cover: a restart under way during the update whose
runner `runners()` leaves out at that look (a plist plutil fails on, a folder it cannot read; on Windows a runner of
another instance outside `<root>/ffu-runners`, since the census lists live listeners only) is dropped, not started; and
a forged entry naming a runner `runners()` does report, one a person booted out on purpose included, starts that runner
once (from its own plist and folder, not the entry's). "No worker writes `tmp-daemon`" holds for fenced workers; an
unfenced writer (a CI job, or a worker with the macOS fence off) could already start a plist itself.
The daemon's other state files there (`runner-units.json`, `ci-load-gate.json`, `ci-first-lowered.json`) moved to
`tmp-daemon` too (w8348, `machine/daemonState.ts`): the old file in `<root>/tmp` is read once when the new one is missing
(a regular file only), removed, and a `<name>.migrated` marker closes the old place for good. What came from there is
taken as a worker may have written it: none of runner-units' heal marks (a forged mark would keep a unit from its heal;
losing them resets each unit's 3-in-24-hours heal cap once); of the load gate's, only the suspended listeners with a valid
pid, root and a time not in the future (the gate starts open), each resumed at the first look (only while the pid is still that runner's listener
and no timed run paused it) and suspended again by the same look if the gate or a hold wants it, never its hold (the
portal repeats it) or its runners to start on the lift (start runs a folder's run.cmd; they are named in the log
instead); ci-first's entries are put back to Normal (never the recorded priority) only while the process runs with the
recorded start time and is an agent's tool of this root (its environment says so, or it is in a live agent host's tree,
never a Unity or what one started), and dropped otherwise. Unlike runner-env's, an old file the daemon cannot read is
left in place for a person and marked, never read (the state is soon written anew, which closes the old place anyway). The clean-up's temp-old rule never ages
these files, runnerEnv's or the markers out of `tmp-daemon`. Tests: `machine/w8348DaemonStateMove.test.ts`,
`machine/w8340RunnerEnvCheckoutPin.test.ts`.

### A runner whose live environment drifted is healed (w7013)

The one restart above, and Linux's (w5834), used to be the last word: a listener still without the values after it was
left running for good. On m5 on 2026-11-29 (w7012) that kept the lens-scout runner on another install's temp folder: its
plist held ffw's `TMPDIR`, but `launchctl print` showed the job loaded with ben-factory's, from a relaunch while the two
installs were still rewriting the plist in turn. Now a later mismatch is a heal (`machine/runnerHeal.ts`), on every OS:
the daemon reads what the running listener has (macOS: `launchctl print`'s loaded values of the keys that differ; Linux:
`/proc/<pid>/environ`, `TMPDIR` and `DOTNET_EnableDiagnostics`; Windows: the `.env` changed after the listener started) and,
while the listener is idle, restarts it once for that value. A value it was already restarted for is said once and left
running; a different one earns one more restart; at most 3 restarts for its environment per runner in 24 hours, the
first one included, on every OS. On Linux the first restart is still for `TMPDIR` alone (w5834): a listener with the right
`TMPDIR` but `DOTNET_EnableDiagnostics` on is a heal, so it obeys the setting below. The restarts are kept in
`<root>/tmp-daemon/runner-env.json` (macOS, Windows) or `<root>/tmp-daemon/runner-units.json` (Linux, w7046; w8348), so a daemon restart never
repeats one and the 3 a day hold across it; Linux's w5834 first restart may come once per daemon run, but never for a value
a kept restart was already for. Only the owning install heals (w6853), never under a load-gate hold (a just-started or
reconnecting listener is neither paused nor busy, w7046), and never a busy, paused or operations runner (`ff-ops-runner`,
w3424; Linux's first TMPDIR restart is as w5834 made it).

`daemon.json` `runnerEnvHeal` sets it, read at every look: `"warn"` (unset, unknown or an unreadable `daemon.json`: stage 1)
only logs `would restart it once`, `"enforce"` restarts, `"off"` does neither. Every heal line starts `runner units:` in
the daemon log. Tests: `server/w5999RunnerEnv.test.ts`, `server/w5263RunnerUnits.test.ts`.

Set it with `ops_worker machine_update runner_env_heal off|warn|enforce` (installer `--runner-env-heal`, install.ps1
`-RunnerEnvHeal`), every OS; unset carries what daemon.json has. `enforce` only with lothsahn's go; `warn` is the way back.
The daemon says the mode at start, on every OS: `runner env heal: enforce (w7013)` (or `off`, `warn`; an unset or unknown
value is named and counts as `warn`), beside `runner ownership:`. The heal still reads daemon.json at every look.

**A dead runner is started again on Windows (w8040).** The same setting also covers a runner registered in
`<root>/ffu-runners/<dir>` (its `.runner` there) that has no listener for two looks in a row (a minute apart): the daemon
starts it with its scheduled task when that task opens no window (its program is `conhost --headless`, w11484), else its
`run.cmd`, hidden (hostGuard.ts `runnerRestartScript`, which refuses if a listener or
job already runs from it), at most every 10 minutes and 4 times in 24 hours (kept as `revived` in
`<root>/tmp-daemon/runner-env.json`, so a daemon restart does not reset it), then it says `left for a person`. Never under a
load-gate hold, while a runner move names the folder, while a job still runs from it, for a Windows service, for one whose
restart for its temp folder is under way (that one is the recovery's above), or when its `.runner` name has a listener in
another folder. `"warn"` logs `would start it again` once; `"off"` does nothing. Lines end `(w8040)`. Before it, recovery
started only runners the daemon had restarted itself, so ffu-beast-2, whose listener and job were ended together at 19:36Z
on 2026-12-03 after GitHub cancelled a job parked by its ci-park hook, stayed offline 5.6 hours through two daemon
restarts. macOS has launchd's `KeepAlive` and Linux `runnerUnits.ts` for this. Tests: `server/w8040RunnerRevive.test.ts`.

### Dead or stalled runner listeners are self-healed (w9597)

On 2026-12-17 BEAST's `ffu-beast` `Runner.Listener.exe` stayed alive while its `_diag/Runner_*.log` stopped after a routine
~51-minute token renewal (`15:08:56Z`) and its only GitHub `:443` socket stayed half-closed, leaving GitHub seeing the
runner offline while the portal saw it running. `machine/runnerListenerHeal.ts` checks every owned registered CI runner
once a minute on Windows, macOS and Linux:

- **Dead listener:** no `Runner.Listener` process for 2 consecutive looks (while idle, unheld, not scaled off, not moving,
  and registration not running elsewhere).
- **Stalled listener:** alive and idle (no `Runner.Worker`, not `busy`, not paused, past 5-min resume grace), latest
  `_diag/Runner_*.log` timestamp >= 75 minutes old (1.47x the 51-min renewal cadence), and no `ESTABLISHED` TCP `:443`
  socket (`netstat -ano` on Windows, `ss -Htnp` on Linux, `lsof` on macOS) while at least one unpaused sibling listener
  has one (when siblings exist), for 2 consecutive looks.
- **Safety & rate limit:** never touches a runner with an active `Runner.Worker` or busy log (rechecked fresh right before
  restart), never touches an operations runner, rate-limited to 3 restarts per runner in 24 h (10-min cooldown, persisted
  in `tmp-daemon/runner-listener-heal.json`).
- **Mode switch & status:** `daemon.json` `runnerListenerHeal` (`off` | `warn` | `enforce`, default `warn`, read at every
  look; `--runner-listener-heal` / `-RunnerListenerHeal` / `ops_worker machine_update runner_listener_heal`). Per-runner
  health (`healthy` / `stalled` / `dead`, mode, 24 h restart count) is reported on machine status (`shared/ciRunnerCounts.ts`).
- **Restart-on-exit task/service settings:** Windows `runnerAdopt.ts` and the daemon task check set `RestartCount=999`,
  `RestartInterval=PT1M`, `MultipleInstances=IgnoreNew`; Linux `ff-runner-recovery.conf` sets `Restart=always`; macOS
  `runnerEnv.ts` ensures `KeepAlive=true` on LaunchAgent plists. Tests: `server/w9597RunnerListenerHeal.test.ts`.

### The runners' ci-park hook copies stay fresh (w6847)

The game repo's job-started hook (`scripts/bench/install_ci_runner_hook.sh`) runs copies of `bench_queue.py` and
`ci_runner_hook.sh` in `<runner>/bench-hook/`, and nothing refreshed them: copies from before w5545 (game repo
f64dd40a91, 2026-11-25) read `<root>/tmp/bench.lock`, not the daemon's `<root>/daemon/bench.queue`, and parked no job
during an exclusive timing (biscuit's ffu-biscuit-2, w6839; BEAST's two runners, w6841/w6849). Every 10 minutes
`machine/hookRefresh.ts` reads both files at origin/master in the main clone (`git cat-file` with `GIT_OPTIONAL_LOCKS=0`,
the clone is not changed), with every earlier blob each had there (`git log --raw`), and rewrites each installed copy
that differs (beside it, then renamed over it, its mode kept), in every running runner this instance owns that is not an
operations runner. Two fences no setting opens (review of #1611, w6891): only a runner folder inside this install's worker
root is written (`insideRoot`: realpath, case and drive folded on Windows, so `C:\Users\rydin\ffu-runner` on BEAST, m3's
`~/ffu-runner` and a link out of the root stay the installer's or an ops job's, and a second instance on BEAST never writes
Final Factory's runners), and only a copy that is one of the file's earlier blobs on origin/master is replaced (a copy
from a newer master than a clone nobody fetched, or edited by hand, is said once and left alone). A hook is read as each
job starts, so no runner restarts. A runner with no hook gets its first install from the same pass (w7315: LothDesktop's
two ffu runners and biscuit's ffu-biscuit never had one, and exclusive tickets waited up to 90 min behind their jobs):
for a configured runner (`.runner`) inside the worker root that this instance owns and that is no operations runner, it
writes `bench_queue.py`, `ci_runner_hook.sh`, `worker-root`, on Windows `python-path` (`<root>\tools\python\python.exe`),
and last `ACTIONS_RUNNER_HOOK_JOB_STARTED` in `.env`, other lines kept. It never rewrites a Windows `.env`'s PATH (the game
repo's `install_ci_runner_hook.sh` replaces it with the machine's, dropping `cargo\bin`), and installs nothing on Windows
unless Git Bash is the first `bash.exe` on that PATH (System32's is WSL's, which fails every job, w3484). The listener
reads `.env` at its next start: on Windows the install tells `runnerEnv.ts` to look at the listeners again, and it
restarts an idle one that started before `.env` changed, under `runnerEnvHeal: "enforce"`. On macOS (`runnerEnv.ts`, launchd bootout and
bootstrap) and Linux (`runnerUnits.ts`, `systemctl --user restart`) an idle listener that started before `.env` last changed
while `.env` names a job-started hook is restarted once for it (w7320; its start time from `ps -o etime=` or `/proc`): never
busy, with a worker, paused by a bench turn or the load gate, under a load-gate hold, an operations runner or cooling
down, a fresh look just before it, never twice for one `.env` change and under the shared HEALS_PER_DAY. `daemon.json`
`ciHookRestart`, read at each look: unset or `enforce` restarts, `warn` logs `would restart it once so it reads its ci-park hook`,
`off` neither. Until it restarts, its jobs are not parked. The hook files go first, `bench_queue.py` last
of them, and `.env` last of all; "installed" means the copy is there and `.env` names a job-started hook, so an install
cut short is done again, and a `.env` that names another hook is left alone. `daemon.json` `ciHookInstall`, read at
each look: unset or `enforce` installs (the default since its second change; the first shipped warn-only), `warn` (or
any other value) logs `ci hook install: would install ...`, `off` neither; both need runner
ownership enforced and the refresh not `off` (`ciHookRefresh: "off"` stops the install too). A runner it will not give a
hook is said once with why (`... is not given one: <why>`). The bench pause still warns once a ticket about a runner
whose copy is missing or whose `.env` names no hook (it reads the files, not the running listener). `daemon.json` `ciHookRefresh`: unset or `enforce`
refreshes (the default since w6898; #1611 shipped it warn-only first by lothsahn's lockout rule), `warn` only logs
`would refresh`, `off` stops it, and any other value is read as `warn`. Enforce writes only while runner ownership is
enforced (w6853, w6861): under `daemon.json` `runnerOwnership: "warn"` every runner answers as this instance's, and BEAST's
worker root `F:\ffw` holds the other instances' roots, so the root fence alone would let one daemon write another's
runners (re-review w6894); then it logs `would refresh ... runner ownership is warn-only here` instead. Recovery with
nobody at the machine: `ciHookRefresh: "warn"` (or `"off"`) and a daemon restart. Its lines start `ci hook refresh:`; a
failure is said once per runner, file and reason, and a refresh says `refreshed from the game repo's origin/master`.

### Each daemon changes only its own instance's runners (w6853, enforced since w6861)

A machine can run several FF Factory instances, each with its own daemon and worker root (BEAST: Final Factory at
`F:\ffw`, light-tree at `F:\ffw\ben-factory\worker`, left-to-solve at `F:\ffw\math-factory\worker`, lens-scout at
`F:\ffw\lens-factory\worker`; a demos instance at `F:\ffw\demos\audiology-demo\worker` too, w6880). Every daemon
takes every `Runner.Listener` in the process census as its own, so on 2026-11-28 the light-tree and left-to-solve
daemons rewrote TEMP/TMP/TMPDIR in Final Factory's runners' `.env` every minute. The runner temp folders above, the
bench pause and its CI-leftover ends, and the Linux runner units each ask `machine/runnerOwner.ts` first. A daemon owns a
runner that:
- is under its own `<root>/ffu-runners`;
- has a bench hook naming its worker root (`<runner>/bench-hook/worker-root`, written by the game repo's
  `scripts/bench/install_ci_runner_hook.sh`);
- is listed in its `daemon.json` `ownRunners`; or
- has no bench hook, lies in no instance's `ffu-runners` folder (a folder of that name counts only when its parent holds
  a `root.json` or a `daemon` folder, so a second instance mid-install keeps its own), and the daemon is the computer's main install (`<root>/root.json` reads and names no `instance`). A
  runner set up by hand outside ffw then stays the main install's with nobody at the machine, and a second instance
  (`worker.ts install --instance`) never takes it. This guess is said once per caller as
  `<caller>: runner <folder> taken as this instance's (<why>) (w6853)`.

**The main-install rule fails closed (w6861, w6860's review):** a missing, unreadable or malformed `root.json` is no main
install, so such a daemon takes no runner by that rule (its own `ffu-runners`, a hook and `ownRunners` still hold).
`root.json` is read again at each look, so a Dev Drive attached after the daemon started (LothLaptop, w4672) ends it with
nobody at the machine. Each reading is said once at start and again when it changes: `runner owner: <root>/root.json names
no instance: the computer's main install ...`, `... names instance <name>: a second instance ...`, or `runner owner:
<root>/root.json: <why>: taking no runner by the main-install rule until it reads (w6861, fails closed)`.

**Enforced (w6861), after a warn-only stage (lothsahn's lockout rule; the reviews in w6855, w6860, w6879):** a runner
that is not the daemon's is left alone, said once per caller as `<caller>: runner <folder> is not this instance's (<why>):
left alone (w6853)`. Stage 1 (#1591) and the fail-closed rule (#1604) ran warn-only first; on 2026-11-29 BEAST's Final
Factory daemon read `F:\ffw\root.json names no instance: the computer's main install` and named none of its runners on its
would-leave list (w6880). Recovery with nobody at the machine: daemon.json `runnerOwnership: "warn"` (read at the daemon's
start) manages every runner as before and only says `... would leave it alone, still managed (w6853, warn-only)`; a
runner folder a daemon must own whatever the rule says goes in its `ownRunners`. A runner a daemon paused for a bench
turn is continued at the turn's end even if its answer turned to no meanwhile (`machine/benchRunners.ts` walks its own
paused list, never the owner rule). The
answer is looked at again every 10 minutes, so a hook installed later is seen. A future hook refresh (w6847) uses the same
check (`RunnerOwnership.mine`). Not covered: a person's hold and the load gate (`machine/loadRunners.ts`) still drain
every runner on the machine, the runner priority (`machine/runnerPriority.ts`) only raises ffu runners to Normal, and the
Dev Drive grow restart (`machine/hostGuard.ts`) starts the runners a grow of its own drive ended. Tests:
`server/w6853RunnerOwner.test.ts`.

### Every ffu runner lives in `<root>/ffu-runners` (w7019)

lothsahn (2026-11-29, on BEAST's ffu runner in `C:\Users\rydin\ffu-runner`, run by the scheduled task `\ffu-runner`
beside `F:\ffw\ffu-runners\ffu-beast-2`): "Yes move it and cleanup the c:". Every ffu CI runner on every machine and OS
is installed and run from `<root>/ffu-runners/<name>`. Stage 1 (`machine/runnerPlace.ts`) only looks: two minutes after the
daemon starts and every 10 minutes after, each daemon lists the runners it owns (the rule above) the way the modules
above find them (Linux: its systemd user units; macOS: its `actions.runner.*` LaunchAgents; Windows: the running
listeners and `<root>\ffu-runners`), keeps the ffu ones (`.runner` names the org runner group `ffu-machines` or the
`Final-Factory/ffu` repository; the game repo's runners are not looked at), and says once a daemon run each one whose
folder is not `<root>/ffu-runners/<one folder>`:

`runner units: ffu-runner (C:\Users\rydin\ffu-runner, registered as ffu-beast) is installed outside F:\ffw\ffu-runners:
left where it is and running (warn only); a re-place would re-make it in F:\ffw\ffu-runners\ffu-beast while it is idle (w7019)`

A target that already exists is said (`... already exists: a re-place would need another name`). Ownership is the rule
alone (`RunnerOwnership.owns`), so under daemon.json `runnerOwnership: "warn"` no instance judges another's runner. Nothing is written, stopped or started, so there is nothing to
recover: a person can ignore the line. The re-place is stage 2, below. Not covered here: a Windows runner outside `<root>\ffu-runners` whose listener is not running is not seen
(Windows finds runners by their listeners). Tests: `server/w7019RunnerPlace.test.ts`.

#### Stage 2: the re-place, under `runnerPlace: "move"`

lothsahn (2026-11-29, answering how BEAST's runner moves with no registration token available to FF Factory): "1. Yes
move it. 2. Yes can delete one file 3. Go on BEAST". `daemon.json` `runnerPlace`, read at every look: `"warn"` (unset,
unknown, or an unreadable `daemon.json`) is stage 1, `"move"` re-makes the runner, `"off"` neither looks nor says. Under
`"move"`, one runner per look, none while another move is under way (`machine/runnerPlace.ts`, operations in
`machine/runnerMove.ts`):

1. Only while idle: a listener for the folder is running, is not busy, has no worker under it, is not suspended by a bench
   turn or the load gate, and its log reads and is not mid-job; no load-gate hold and no runner-env restart of it under way; never
   an operations runner, a Windows service, a folder with characters outside a plain path, or a `.runner` with an
   absolute work folder. A busy runner is said once (`busy: moved once it is idle, never mid-job`) and looked at again
   10 minutes later. Its start must be one the put-back can point back: Windows the task list read, exactly one task
   starting the folder and none the target, and a task this daemon's user may change (an allow with write for it or an
   enabled group of it in the task's security descriptor, read through the Task Scheduler's COM API, and no deny; one
   it cannot read counts as one it may not change; w7203: BEAST's `\ffu-runner`, registered from an elevated session, is
   owned by Administrators and only readable by rydin, so `Set-ScheduledTask` was denied after the copy was made); Linux
   and macOS the unit file or plist naming the folder (XML on macOS). Otherwise it is said once and not moved; a task it
   may not change says `FFW-TASK-READONLY` and the elevated step that fixes it (ffu's
   `tools/ci-runners/grant-runner-task.ps1 -Task <name>`, run as an administrator, gives the task's user full access).
2. The folder is copied to `<root>/ffu-runners/<registered name>` (in `<root>/tmp-daemon/runner-place/` first, a folder
   no worker writes, then renamed in; w7229: until then it was `<root>/tmp/runner-place/`, which is Low on Windows, and the
   rename kept that label, so the runner and its every job ran at Low. On Windows the move refuses a staging folder that
   reads Low, and `keepRunnerMedium` labels the copy Medium if it still came in Low, before anything starts it); a copy that fails is removed and tried again 30 minutes later), without `_work`, `_diag` and `_tmp`. The registration goes with it (`.runner`,
   `.credentials`, and on Windows `.credentials_rsaparams`, which DPAPI protects for the user, not the folder), so no
   registration token is needed and GitHub keeps one runner of that name. `.env` paths naming the old folder name the
   new one; on Windows its temp settings become the new folder's `_tmp`, made after the rename.
3. What starts it is pointed at the copy: Windows its scheduled task's action (`Set-ScheduledTask`; exactly one task may
   start the folder; the task as it was exported to `<root>/tmp-daemon/runner-place/<task>.task.xml` first; its time limit set
   to none, where schtasks' default of 72 hours would end the listener, and its priority to 4, Normal, as ffu's installer
   registers it now, where schtasks' 7 runs it BelowNormal, w6163), Linux its
   systemd user unit file (original kept in `<root>/tmp-daemon/runner-place/`) and `daemon-reload`, macOS its LaunchAgent plist
   (XML only; original kept). Each is a no-op when it already points there.
4. A fresh look (a hold or a restart of its own that came meanwhile counts as a job); then the stop checks once more,
   itself, just before it ends it: no `Runner.Worker` under the listener (Linux and macOS: in `ps`), and on Windows its
   newest log's latest job word not busy, the helper compiled first so the checks run milliseconds before the end. A
   check that cannot read counts as a job. A job found points the start back and removes the copy, unless the copy is
   listening already (then it is checked as in 6); it is tried again 30 minutes later, moved once idle.
5. The old listener is ended: Windows `TerminateProcess` with exit code 0 (run-helper.cmd then stops, where 2 relaunches),
   Linux `systemctl --user stop`, macOS `launchctl bootout`. Then the copy is started (the task, the unit, `bootout` of
   what is loaded and `bootstrap`).
   A task still running is waited for 30 s and never stopped.
6. It counts as moved once it has listened for 6 minutes without a break (past a session conflict's 4 minutes) with the
   old folder not running, looked at once more just before it finishes (a reboot meanwhile). Then, on Windows, the
   Startup file that still starts the old folder (`Startup\<task>.cmd`, else the one `.cmd` there naming it) is pointed at
   the new one, written beside and moved over it, the original kept in `<root>/tmp-daemon/runner-place/`: the installers' task
   is a one-shot dated 2030 with no logon trigger, so that file is what starts the runner at logon. None found is said in
   the line. Line: `runner units: <name> (<old>): is re-made in
   <new> and has listened there for 6 min (...)`.

The move writes nothing in the old folder and deletes nothing there: its delete is a person's (BEAST's went to the ops
worker with lothsahn's words). Recovery needs nobody: each step is kept in `<root>/tmp-daemon/runner-place.json` before it is
taken (w7241: it and the kept originals were in `<root>/tmp`, which workers write, until then; a state file left there
is read once and moved; that first look leaves `<root>/tmp-daemon/runner-place.migrated`, after which the old place is
never read, and the clean-up's temp-old rule ages neither file out), and a move under way is carried on at every look, whatever `runnerPlace` says (`"off"` strands none). A copy that
is not listening 12 minutes after its start, a step that fails, the old folder running again beside the copy, or a daemon
that died mid-move whose copy is not listening, puts it back, a step per look until it is: the copy's listener ended only
while idle (`being put back: its copy ... runs a job: ended once it is idle, never mid-job`), the start pointed back,
the old folder started and seen listening, the copy moved to `<root>/tmp/runner-place/<name>.failed-<time>` with its
registration files removed. That runner is then not moved again by this (`failed before ...: not tried again by this`),
with one exception (w7203): a Windows move that failed pointing its start at the copy with `Access is denied` is tried
once more when the check in 1 passes (its task can be changed now: `failed before (...); its start can be changed now,
so it is tried once more`), its old entry replaced by one marked `retried` and its folder kept in the state file's `retried`
list, so a later failure of that runner, however its move ended, is never tried again.
A daemon that died after the repoint, before the stop, with the old listener running, undoes the move instead. A moved
runner that no listener runs for, in either folder, at two looks in a row (a logon start that ran before its drive was
attached) is started from its copy (`no listener ran for it at two looks in a row: started there`). Switched
on only with lothsahn's go: BEAST first ("Go on BEAST"). Tests: `server/w7019RunnerMove.test.ts`.

### One start file for every ffu runner at logon (w7115)

Every ffu CI runner should start at logon through one standard start file, not through a Startup file of its own that
names the runner's folder. The file lives in the machine's host folder, where the daemon's own folder really is, off any
drive that attaches after boot (`hostFolderOf`, read at every look): `devDrive.host` in `<root>/root.json` for a root on its
own Dev Drive (the installer's `anchorOf`); else the parent of `<root>/daemon`'s real path when that is a junction out of the
root; else the root. That gives `D:\work\ffw\runner-start\start-runner.cmd` on LothDesktop,
`F:\ffw\runner-start\start-runner.cmd` on BEAST (no anchor, `F:\ffw\daemon` is a real folder and `root.json` has no
`devDrive` record, measured in w7178), and `<root>/runner-start/start-runner.sh` on macOS and Linux. No
drive is written in the code, and `runner-start` is one of
the host folder's own entries (`scripts/worker/driveRoot.ts` `HOST_FILES`), so an uninstall removes it and a reinstall
into the host folder accepts it. When `root.json` cannot be read the look does nothing. It is not inside the worker root because
LothDesktop's root `V:\ffw` is a Dev Drive a startup task attaches about 30 s after boot: at logon `V:` can still be missing,
and the host folder is on a drive that is there. The file waits up to 10 minutes for the runner's `run.cmd` (macOS and
Linux: `runsvc.sh` and `run.sh`) to exist, then starts it, so a runner whose drive is late still starts.

**Enforced (w7181)**, after the warn-only stage of w7115 (`machine/runnerStart.ts`, `daemon.json` `runnerStart`: unset is
`"enforce"`, `"warn"` only logs, and so does a value it does not know (a typo never turns rewriting on), and so does an unreadable `daemon.json`; `"off"` does nothing; read at every
look). 150 s after the daemon starts and every 10 minutes after, it writes the standard file
when it is missing or differs (written beside and renamed over, so an edit is put back; the same bytes on every machine
of an OS), and says once per change:

`runner start: wrote the standard start file D:\work\ffw\runner-start\start-runner.cmd (w7115)`

and, for each ffu runner this install owns (its registration's labels, as `runnerPlace.ts` `isFfuRunner`, and
`runnerOwner.ts`; a machine with none gets no file), whether the logon start entry (Windows: the one `*.cmd` in the user's Startup folder that names
the runner's folder, said as "N Startup files start it" when more than one does; Linux and macOS: its unit file or plist) runs it through the standard file, runs it directly (with the
entry it should have), or was not found.

An entry that runs the runner directly is rewritten to the pointer, on lothsahn's approval on w7115 ("Yes: rewrite each
runner's own Startup file on C: on every Windows machine, LothDesktop...") and the answer lothsahn gave on w7019 (the pointer waits for the
start file itself, up to 10 minutes). Only while the runner is quiet (`runnerPlace.ts` `quietRunner`: its listener runs idle, with no job and
not paused by the bench or load gate, or, on Windows only, neither its listener nor a job of it runs at all: a failed `ps`
on Linux or macOS gives an empty list that must not read as a runner with no job); a busy runner is said `... pointed at the standard file once its listener runs idle,
never mid-job (w7181)` and tried at the next look. Nothing is restarted: the new entry takes effect at the next logon. The
entry is read again right before the write and left for the next look if it changed meanwhile (a runner move or
RunnerEnv may have written it). The original is kept once in `<root>/tmp/runner-start/<entry name>.orig` (read and
kept as UTF-8 text), and both are written beside and renamed over (each write, the start file's too, through a new
`<file>.<24 hex>.tmp` opened exclusively, never a fixed name a CI job could plant a link at, w8349; the start file and
the original are written pinned under the host folder and the worker root (read after a check of the folder), so a link or a junction planted at
`<host>/runner-start` or `<root>/tmp/runner-start` is refused and the look tried again later, never written through,
w8373):

`runner start: ffu-1 pointed its logon entry C:\Users\...\Startup\ffu-1.cmd at D:\work\ffw\runner-start\start-runner.cmd, the original kept in ...; it takes effect at the next logon, nothing was restarted (w7181)`

and the same look then says `starts through the standard file (w7115)` for it. Only the first original is kept: a later
direct entry, put back by hand and pointed again, is not kept over it. The pointer per OS:

- **Windows**, the runner's own Startup `.cmd` (the folder from `[Environment]::GetFolderPath('Startup')`), replaced whole,
  so only one that does nothing but start this runner (`winStartsOnly`): one command line, the installers' direct start
  (`start "" [/min] [/d "<root>"] [conhost.exe --headless] cmd.exe /c "<root>\run.cmd"`, or `cd /d "<root>" && run.cmd`),
  or a pointer of ours for this root. A file that starts several runners or runs anything else is left for a person and
  said once, and so is one whose own path is not a plain drive path of letters, digits, space, `_`, `.` and `-` (the
  pointer calls itself by it: a UNC path, `^`, `%`, `&`, brackets, a quote or a non-ASCII user name all leave it alone). The pointer starts a
  headless copy of itself (`start "" /min conhost.exe --headless cmd.exe /c call "%~f0" ffw-wait`) and returns, and that copy
  waits up to 10 minutes (120 tries 5 s apart) for the start file, then `call "<start file>" "<runner folder>"`. The wait is
  for BEAST, whose `F:` a SYSTEM task mounts about 30 s after boot; it also covers a reinstall that removed `runner-start`
  until the daemon writes it again 150 s after it starts. Tried on LothDesktop with paths with spaces: the start file
  present, and put in place 13 s late (the runner started 4 s after it appeared).
- **Linux**, the systemd user unit: `ExecStart=` keeps its prefix and becomes `"<start file>" "<runner folder>" run.sh`,
  then `systemctl --user daemon-reload` (a failed reload is tried again at each look).
- **macOS**, the launchd plist: only `ProgramArguments` changes, to `<start file>`, `<runner folder>`, `runsvc.sh`.

A runner folder the pointer cannot quote safely (anything beyond letters, digits, space, `_`, `.`, `-` and the separators,
an `&` for one) is never pointed, and says why. Discovery (`runnerUnits.ts` `runnerRootOf`, `runnerEnv.ts` `plistRunner`)
reads a pointed entry's runner folder, so the census, the env files and the runner move (`runnerMove.ts` `swapRoot`) keep
working on it. Tests: `server/w7115RunnerStart.test.ts`, `server/w7181RunnerStartEnforce.test.ts`.

**A runner that runs is never started again (w7269).** The start file first looks for a `Runner.Listener` or
`Runner.Worker` whose path is inside the runner folder (Windows: `Get-Process` in Windows PowerShell; macOS and Linux:
`pgrep -f "<folder>/bin/Runner.(Listener|Worker)"`). If one runs, it exits without starting anything; else it starts the
runner. Either way it appends one line to `start-runner.log` beside the start file:
`<time> skip <folder>: its runner already runs (pid 15980), not started again (w7269)` or
`<time> start <folder>: no listener of it runs (w7269)`. On Windows only a clear yes (exit 7, a code powershell.exe never gives by itself) skips: a check that fails (exit 2,
PowerShell missing) logs `the listener check answered <n>, so it starts anyway` and starts, so the check can never lock a
runner out. The daemon's own restart script (`hostGuard.ts` `runnerRestartScript`, used by the host guard, the temp-folder
fix of w5999 and the CI hold of `loadRunners.ts`) makes the same check first and answers `not started: its runner already
runs (pid ...)`, which its callers log as is, never as a start. The daemon's stop (`machineDeployWin.ts` `Get-FFKillSet`)
never walks into a runner: `Runner.Listener.exe`, `Runner.Worker.exe` and a `run.cmd`/`run-helper.cmd` shell are left out
of the tree it ends, with what they started. Measured cause (2026-11-30): BEAST's two listeners died mid-job at 17:43Z in
an unclean reboot (Kernel-Power 41, no bugcheck), not by a restart; the logon starts at 17:50 were correct.
Tests: `server/w7269RunnerBusy.test.ts`, and the real cmd and PowerShell legs in `server/machineDeployWin.test.ts`.

### Unity's licensing client after a /tmp clean-up (w6902)

Unity Hub, or an editor that finds none running, starts `Unity.Licensing.Client --namedPipe Unity-LicenseClient-<user>`.
On Linux and macOS it listens on the Unix sockets `/tmp/Unity-LicenseClient-<user>.sock` and `-notifications.sock` (it
ignores TMPDIR); every editor and batch build reaches its licence through them. systemd-tmpfiles' daily clean-up (`q /tmp
1777 root root 10d`, systemd's stock `tmpfiles.d/tmp.conf`) removes files in `/tmp` unused for 10 days, sockets included.
On biscuit it removed both, 15 days after Hub started the client; the client went on listening on the unlinked sockets,
no editor could reach it, and every Unity build failed until the ops worker ended the client by hand (w6892,
2026-11-29 01:07Z). Hub, its parent, started a fresh client at once with both sockets back, and a batch editor licensed.

`machine/licenseHeal.ts` looks for that orphan a minute after the daemon starts, every 10 minutes, and before the daemon
starts a sandbox editor or grants unity slots to a batch build. A licensing client of the daemon's user is an orphan when
all of these hold, on Linux:
- its `--namedPipe` socket (`/tmp/<name>.sock`) is gone (`lstat`: nothing there);
- `ss -xapn` shows that very process listening on that path (an unlinked socket still shows there, as on biscuit);
- it has run for 5 minutes or more;
- no process but itself and Unity Hub has a connection to it (an editor that connected before the clean-up still talks to
  it, and is never cut off mid-work: the client is left until that editor ends). Only Hub is exempt: an editor that
  started its own client is counted though it is the client's parent, and a connection whose peer `ss` cannot tie to a
  process (another user's) holds the client too.

Then, in enforce mode, it is ended with SIGTERM (never SIGKILL; a client that outlives it is said and left), after one more
look that its socket is still gone and that the pid's command line still names that socket, and the log says whether a fresh client bound the socket within 30 s. Anything it cannot
settle (no `--namedPipe`, `ss` missing or failing, not seen listening there, something other than a socket at the path) is
said and left alone. Unity Hub and the editors are never signalled. A daemon.json that cannot be read or parsed counts as
`warn`, whatever the daemon started with.

- **macOS:** the same socket names in `/private/tmp`, but the stock daily clean-up (periodic's `110.clean-tmps`, from
  FreeBSD's) deletes regular files only (`find -x -d . -type f ...`), so the socket stays. A missing socket is still said,
  but the client is never ended there: there is no `ss` or `/proc` to confirm it still listens on that path.
- **Windows:** the client's channel is a named pipe (`\.\pipe\Unity-LicenseClient-<user>`) in the kernel's pipe file
  system, which lasts as long as the client holds it; no clean-up can remove it. A no-op, said once at the start.

**Enforce by default (since w6902's second change):** `daemon.json` `licenseClientHeal`: unset or `enforce` ends the
orphan, `warn` only logs `license heal: would restart Unity licensing client pid <pid> (<when>): it listens on
/tmp/...sock, which is gone ...`, `off` stops the check, and a value it does not know counts as `warn`. The first change
shipped warn-only by lothsahn's lockout rule; biscuit's first look after that deploy read `license heal: looked
(periodic): pid 3152450 healthy (/tmp/Unity-LicenseClient-ben-ryding.sock) (w6902, warn)` (2026-11-29T04:04:58Z, w6933),
the client and both sockets as `ps` and `ss` showed them. The setting is read again at every look, so the ops worker's
edit over ssh takes effect with no daemon restart or person at the machine (`warn` or `off` is the recovery). Each look's
result is logged when it changes and every 6 hours (`license heal: looked (periodic): pid <pid> healthy
(/tmp/Unity-LicenseClient-<user>.sock) (w6902, enforce)`); the same finding about the same client at most
once an hour. Tests: `server/w6902LicenseHeal.test.ts`.

### CI jobs go first on biscuit (w5322)

**Since w10397 nothing is lowered here** (lothsahn, 2026-12-26: "Shouldn't all builds be normal priority?" and "run unity at
normal priority"). `BISCUIT_CI_FIRST` is nice 0 and weights of 100: the tick gives the weights back to scopes an earlier
version lowered, and logs CI jobs as before. A thread already at nice 19 stays there until it ends (an unprivileged process
cannot lower a nice). The runner units still had `Nice=10` and `CPUWeight=50`, half of a build's share, until w11602.

**CI runners get the same CPU share as builds (w11602)**, on every Linux computer: the daemon's runner units pass
(`machine/runnerCpu.ts`, once a minute) writes the drop-in `ff-runner-cpu.conf` (`Nice=0`, `CPUWeight=100`) beside each
runner unit and sets a running unit's weight with `systemctl --user set-property --runtime`, with no administrator right.
No runner is restarted for it: the weight decides between a runner and a build, and applies at once, also to a job that
runs; nice only orders threads inside one unit, so a running listener keeps its old nice until its next start (the
`ci first:` line may say `nice 10, cpu.weight 100`). To turn it back: `"runnerCpuEqual": "off"` in that computer's
daemon.json; within a minute the unit's own weight is set again and the drop-in removed. `"warn"` only logs. macOS has no such rule. What follows is the rule as it was, whose code remains.

lothsahn, 2026-11-23: "Also make check runs urgent priority on biscuit by the framework so they go first." biscuit's ffu
runner units were written in w2896 with `Nice=10` and `CPUWeight=50` so agents and editors got the CPU first, the opposite
of what is wanted now. The runner units stay untouched (changing them is lothsahn's call). The daemon lowers its own work
below them instead (`machine/ciFirst.ts`, `CI_FIRST`: biscuit only, ticked once a minute from `machine/daemon.ts`):

- every `ffw-agent-*` and `ffw-unity-*` scope (machine/linuxScope.ts; a worker's cargo, unity-slot batches and players run
  inside its agent's scope) gets `systemctl --user set-property --runtime CPUWeight=5 IOWeight=10`, user level, gone at
  the next boot;
- every thread in those scopes goes to nice 19, one thread at a time (Linux sets nice per thread).

Nothing is raised back: an unprivileged process cannot lower a nice it raised, and a weight only matters while something
else wants the CPU, so with no CI job running the agents still get the whole machine. The daemon itself keeps its own
priority. When a CI job starts or ends the daemon logs a `ci first:` line with both sides: the job's worker nice and cgroup
`cpu.weight`, and FF Factory's scopes' `cpu.weight` and highest thread priority (`-` means the cpu controller is off
there, so nice decides). GPU and memory are not shared out by either. Tests: `server/w5322CiFirst.test.ts`.

### CI jobs go first on LothDesktop (w6110)

**Worker builds run at Normal beside CI too** (w10397, same words of lothsahn's). Windows' classes are strict and inherited:
a build below Normal gets almost nothing beside CI's compilers (a Unity at BelowNormal used about 0.3 s of CPU in just under
2 min, 1.5 s in 98 s at Normal, measured on LothDesktop at 100% CPU, Unity's own process only). So `enforce` lowers only what
starts no build (`startsNoBuild`): `ffu-server`, `ffu-bots`, and `ffu`/`ffu-headless` without a window, plus live clients over
`liveCores`. Everything else keeps its priority, whatever it is called: shells, scripts, cargo, compilers, Unity and all a
build starts. The I/O priority is not touched. What an earlier version lowered is raised at the first tick, a CI job running
or not. Sandbox editors run at Normal as well (`unity_below_normal` is off on every machine). The one thing that still lowers
a build is a person's turn on that computer (`lowerBuild`, to Idle until the turn ends).

On 2026-11-26 from 12:54 to 14:53 UTC a worker's planted CPU hogs (64 to 96 busy loops for w6066's failover test) ran at
Normal priority on LothDesktop's 16 threads beside its two ffu runners, and their steps ran 10 to 25 times slower: a
crosscheck of 1 to 4 min took 56 min and was cancelled at its timeout, clippy's build of 6.5 min took 50 min. Neither
guard covered it: the CI load gate (w3305) only stops an idle runner from taking a job, and the biscuit section above is
Linux only. Windows has no scopes or nice; it has priority classes, which a child process inherits.

`machine/ciFirstWin.ts` (every Windows machine via `winCiFirstSettings`, ticked once a minute from `machine/daemon.ts`,
controlled by daemon.json `winCiFirst`: `off`, `warn` or `enforce`, w11403) finds, while a
CI job runs, each agent host's processes by walking down from the host's own process. The walk never enters the host
(its heartbeat), another host, the daemon, a runner's tree, `Unity.Licensing.Client.exe`, `Unity Hub.exe`, or an owner's
own Unity editor or game process outside agent trees/sandboxes, and keeps a child only when its parent started before it
(Windows reuses pids and does not reparent orphans). With daemon.json `winCiFirst` unset or `warn` it sets nothing. It logs a `ci first:` line when a job
starts or ends, and at most every 5 min while the agents' processes use 4 cores or more: the cores the machine, the jobs,
each agent and the rest (editors, orphans, processes that ended) used over the last tick, and how many of the agents'
tools' processes run above the target priority.

With `winCiFirst` `enforce` (set by `ops_worker machine_update win_ci_first enforce`, Windows only; read at the daemon's
start; unset stays `warn`) the same tick lowers the agents' tools that start no build (above) to `BelowNormal` CPU, not
`Idle` (at `Idle`, w9252 measured 0.1 s CPU in 150 s), and restores them when the CI job ends or a timed bench or a person's
turn starts (w9269, w11403). Lower/raise events (and `bench quiet`
suspend/resume events) are delivered inline to the affected session's next tool result (`machine/agentHost.ts` `note`)
and recorded in `portal_logs` under `source: "process_throttle"`. A notice counts every process, names at most 12 with
game servers first, and a raise or resume says how long the longest was lowered or stopped (w10355):
- **What is lowered**: FFU servers, bot fleets and windowless FFU runs among an agent's tools (what its claude starts).
  The host and its direct children (claude) keep their priority, so the agent's own loop and its heartbeat are not starved.
  Owners' own Unity editors and game processes, `Unity.Licensing.Client.exe`, `Unity Hub.exe`, the daemon, other hosts
  and runners' trees are never lowered. Windows reuses pids, so each tick reads every candidate's start time: a process started after
  the listing could have been taken is left alone, and a host whose pid started after the host wrote its own record is no
  host (a job's process that got it stays the job's).
- **Live game processes keep their priority** (w6596, w10355, w11403): a Final Factory player (`FinalFactory.exe`) and an
  interactive FFU client window (`ffu` as a window or a connected client, not `--server`). Worker test servers
  (`ffu-server*`, `ffu --server`) and bot fleets (`ffu-bots*`) are NOT raised back to Normal beside CI jobs (w11403:
  raising them starved `check (Windows)` to a 2,700 s timeout); owners' own game processes are outside agent trees and
  never lowered, and timed runs holding a bench lock keep Normal priority. Still tools: offline renders (`--still`,
  `--clip`, `--offscreen`), `ffu --headless`, `ffu --audio`, `ffu-headless`, and any FFU process below a cargo test
  binary (`target/.../deps/<name>-<hash>`).
  One that inherited a lowered shell's class is raised to `Normal`, and its worker is told; while a job runs, a 5 s
  check of the process listing (`sawNewLive`) finds new ones, so that takes about 15 s and not the next minute's tick.
- **CI's share** (w10355): the live FFU processes together may use `liveCores` (6 of LothDesktop's 16 threads), judged
  over 30 s or more (`LIVE_WINDOW_MS`). Over it, the heaviest are lowered until the rest fit, bots and windows before
  any server, and stay lowered until no job runs. Their worker's notice says the cores were the reason.
- **The hang watch** (w3673) reads exactly those tools' CPU; a silent agent with a tool at Idle beside a job at the
  last tick is kept and looked at again (`toolsLowered`), since starved tools say little about a hang.
- **Only with a record**: what a tick is about to lower is written to `<root>/tmp-daemon/ci-first-lowered.json` (w8348) first; if that
  write fails nothing is lowered (said once per streak), so nothing is ever lowered that a restart could not undo. No
  worker root, no record: enforce lowers nothing.
- **Turns are acted on within 5 s**: a bench or a person's turn that begins or ends ticks at once (a 5 s check), not at
  the next minute's tick; a tick asked for while one runs runs once more after it.
- **The record**: each lowered process, by pid and start time, with the priority it had, in
  `<root>/tmp-daemon/ci-first-lowered.json` (w8348); each lowering is a `ci first: lowered N ...` line naming the pids and images.
- **Raised back**: once no CI job runs; while a bench or a person's play turn holds the machine (nothing is lowered then,
  so a timed run measures what it always did); and by a daemon started with `warn` or `off` while the record holds
  anything. Each recorded process still running with the same start time goes back to the priority it had, and so does
  what it started since it was lowered that still runs at Idle, even once it ended (Windows gives an orphan no new
  parent, so its parent pid still names the recorded one); a pid Windows gave to another process, and what that one
  started, are left alone. A raised entry stays in the record (`raisedAt`, the time the raise was done) for one more
  raise, which catches what it started before that the first raise's listing could not show yet (and only that: what it
  started after its raise, or a priority it set itself since, is its own). A raise that fails is tried again for 3 ticks,
  then given up with a line in the log. An entry whose process was gone from the listing too, with nothing listed under
  its pid, is dropped.
- **Orphaned tools** (w6217): a tool whose starter exited (Windows does not reparent it) is outside every walk from a
  host; on 2026-11-26 from 21:54 UTC a `cargo test` under a `bash /tmp/bugchecks.sh` whose parent was gone stayed at
  Normal beside both jobs for at least 9 minutes. Each tick also takes every listed process outside the known trees
  whose parent is gone or started after it, walks its tree, and reads each member's environment once (`readEnvs` with
  `ci`, as the leftovers sweep reads them; cached by pid and start): a member with FF_SESSION_ID of a live host here,
  under this daemon's FF_WORKER_ROOT, is that host's tool, and so is what is below it (a Git Bash shell shows no
  environment, the cargo it starts does). They are lowered, recorded (with their host) and raised back with the rest,
  under the same cutoff and holds. Never one of them:
  - a Unity process or what it started;
  - a CI process (GITHUB_ACTIONS or RUNNER_TRACKING_ID in its environment: a job step's orphan carries the runner's
    environment, and with it any FF_SESSION_ID a runner started from a worker's shell inherited), what it started, or
    what is above it;
  - a process with a listener, a job or a host below it, and what is above that: an orphaned `cmd.exe /c run.cmd`
    starts the listener again after a runner update, and would hand it Idle (the w6222 review of step 1).
  - a runner's shell (a cmd.exe or conhost.exe whose command line names run.cmd, run-helper.cmd or a runner's folder),
    even between two listeners when nothing below it is fenced (the w6225 review of step 2);
  - Unity's helpers: its licensing client (a batch Unity leaves it running and every editor asks it), Unity Hub, and
    anything run from a Unity Editor install.
  A tree with a member whose environment could not be read is left alone; a failed read is tried again after 5 ticks.
  Each newly found one is named once in a `ci first: N more of the agents' tools' process(es) run above Idle ... with
  the process that started them gone, found by their session's environment` line (with how many orphan trees and
  processes were looked at), and the job lines count them (`N of them with the process that started them gone`).
- **Recovery**: `ops_worker machine_update win_ci_first warn` (or `off`, which also stops the logging); the daemon restarts
  with it and raises everything back, needing nobody at the machine.

Tests: `server/w6110CiFirstWin.test.ts`, `machine/processThrottle.test.ts`.

## 3. The VHDX policy

A dynamically expanding VHDX grows as its volume is written and never shrinks by itself. On
2026-09-24 the file was 245 GB while the volume inside used 126 GB. Growing into the last free
space on C: is what made Windows drop it.

- **Watch the host volume**, not only the Dev Drive: `hostDiskPaths: ["C:/"]`.
- **Compaction needs `Optimize-VHD`**, which comes with the Hyper-V PowerShell module. Without it the
  only built-in tool is `diskpart compact vdisk`, and that finds unused space through the NTFS file
  system inside the disk. The Dev Drive is ReFS, so it reclaims nothing: on 2026-09-24 a retrim plus
  diskpart compaction left the file at 245.6 GB although the volume used 129 GB. The helper now refuses
  instead of detaching the drive for nothing. To make compaction work, install the module once as
  administrator (for example `Enable-WindowsOptionalFeature -Online -FeatureName
  Microsoft-Hyper-V-Management-PowerShell -All`, which also enables the Hyper-V components it depends
  on; reboot), check `Get-Command Optimize-VHD`, then compact at idle. After a retrim, Optimize-VHD's
  Full and Pretrimmed modes reclaim the blocks ReFS released. Whether ReFS block cloning keeps shared
  extents allocated does not matter here: the volume's own "used" figure already counts them once.
- **Without the module**, the realistic choices are: keep the growth harmless (the host guard's C:
  thresholds, which now stop new work long before the VHDX can hit a full C:), or rebuild the drive at
  a planned moment. A rebuild means a new, smaller VHDX (a fixed-size one never grows at all) and moving
  the sandboxes into it. That costs the block-clone sharing of the Library copies, so recreate
  sandboxes from the seed there rather than copying them.
- **Hand freed space back**: `ffsb-helper-trim` (online), then **compact**, both by hand at BEAST
  (`schtasks /run /tn ffsb-helper-trim`, then `ffsb-helper-compact`). Nothing detaches the drive automatically (since
  2026-09-24; the old `hostGuard.compactWhenReclaimGB` idle policy is gone and the key is retired: a config that sets it loads and ignores it, w755). Until w510 these
  were `host_recovery` actions, which refused while any editor was up or any agent on the host was busy
  (`HostHealthMonitor.detachRefusal`) and told the guard that the drive was offline on purpose. Now only the helper
  checks: it refuses while a `Unity.exe` has a project on the drive. Nothing tells BEAST's daemon's guard, which by
  `HostHealthMonitor.sandboxDrive` reports the drive lost when it goes: stop the daemon (`machine_daemon stop`) and its
  agents first.
- **Cap the maximum size** to what C: can hold, keeping `warnFreeGB` in reserve. Today the VHDX may
  grow to 900 GB on a 1.8 TB disk shared with everything else. Lowering the maximum means shrinking
  the partition inside and then the virtual disk (`Resize-Partition`, then `Resize-VHD`; Hyper-V
  tools, administrator, drive offline). It is a planned maintenance step, not something the guard
  does.
- **Memory is disk too**: an automatically managed pagefile grows on C: under memory pressure,
  exactly when things are already tight. A fixed pagefile (`-PagefileGB`), fewer concurrent editors
  (`max_unity` on BEAST's machine record, `limits.minFreeRamGB`) and stopping idle editors keep that growth away.

## 4. Watched from outside (the outside watchdog)

Everything above runs on BEAST, so none of it can report a power cut or a machine that booted with nobody
logged in. Another computer watches it instead, every 60 s and independent of it.

**FFBox watches, since w5892** (lothsahn: "run 3 on ffbox"): while FFBox's link is set up (`providers.ffbox.enabled`)
it is the default watcher (`watcherOf`, `server/outsideWatch.ts`), ahead of m5, which was offline from 2026-11-25. The
portal sends it the topic over the connector (`outside_watch`, docs/ffbox-connector-contract.md, "The outside watch");
a thread in FFBox's ffwatch (`scripts/outside_watch.py` in Final-Factory/ffbox, switch `fff.outside_watch.enabled`)
checks `<fff.url>/api/health`, sends one low-priority "Outside watchdog on FFBox" test alert per new topic, and after 3
misses in a row "FF Factory portal down", then "FF Factory portal back". It reports back (`outside_watch_status`), and
`system_status` shows its last check and the test alert. **No ping, no "up, portal down" and no Wake-on-LAN** from
FFBox: it is not on the tailnet and not on BEAST's LAN, so only the HTTPS check is made. Every machine's daemon is told
it does not watch, which deletes its copy (m5's goes when it next connects). `"outsideWatch": { "machine": "m5" }` puts
the watch back on m5, with what follows.

The machine watch (m5's daemon until w5892, `machine/outsideWatch.ts`):

- **Checks:** `GET <publicUrl>/api/health` (no login; up when it answers `{ ok: true }`) and a ping of the
  health URL's host (`tailscale ping`, else plain `ping`).
- **Alerts** go to the user's phone through [ntfy](https://ntfy.sh) (no account): after 3 misses in a row
  "BEAST down since HH:MM", or "BEAST up, portal down" when the machine answers ping but the portal does not
  (booted with nobody logged in, since automatic logon is off, or the app did not start). A change between
  those two sends a new alert; recovery sends "BEAST back (down since HH:MM, N min)". Subscribe to the topic
  in the ntfy app (iOS/Android, "Subscribe to topic", server ntfy.sh). `system_status` names the topic.
- **Wake-on-LAN:** once BEAST has not answered a ping for 5 minutes, the Mac sends a magic packet to its
  MAC (UDP ports 9 and 7, to the LAN's broadcast address and 255.255.255.255), again every 15 minutes while
  it stays down. It only works with Wake-on-LAN enabled in BEAST's BIOS (and the Mac on the same LAN);
  otherwise it is harmless. Not sent while BEAST answers ping (it is on, just not logged in).

The portal keeps the state in `<dataDir>/outside-watch.json`: the ntfy topic (random, made once; anyone who
knows it can read the alerts, so keep it private) and BEAST's LAN adapter (the one with the default IPv4
route: MAC, address, broadcast), read at start and every 6 hours while BEAST is up. It sends the config to
the watching machine's daemon when it connects and whenever it changes (protocol message
`outside_watch`); the daemon keeps it in `~/.ff-factory/outside-watch.json`, so the watch goes on while
the portal is down. Other machines are told they do not watch (their copy is removed).

Config (`config.json`, all optional): `"outsideWatch": { "machine": "m5", "healthUrl": "...", "host":
"...", "ntfyServer": "https://ntfy.sh", "enabled": true }`. Without `publicUrl` the watch takes the address the
other machines reach the portal at (their `portal_url`, `watchedPortalUrl`), never the portal's own host as a machine
(`beast`, local), whose daemon uses `http://127.0.0.1:<port>`; that machine is never the default watcher either, since
it goes down with the portal (w424: after `add_machine beast local` the m5 checked `http://127.0.0.1:8790/api/health`
and pinged itself). Without any of them (and no `healthUrl`) there is nothing to watch. The Macs get the watch with
the daemon: they redeploy themselves when idle after an update.

### Why a Mac went offline (w1249)

Read-only, on the Mac itself once it is back. Panic and GPU reports move to `/Library/Logs/DiagnosticReports/Retired/`
within a day, so look there as well as in the folder above it.

- `panic-full-*.panic`: the file's name and `date` are when the report was written, at the next login. The panic's own
  time is `Calendar` in the panic string (an epoch in hex: `date -r $((16#<hex>))`). "userspace watchdog timeout: no
  successful checkins from WindowServer" means the GPU or WindowServer wedged and the kernel restarted the Mac.
- `gpuEvent-<process>-*.ips`: a GPU restart charged to that process (`restart_reason_desc`, e.g. "BIF0 page fault").
  `finalfactory` means a built game player.
- `ResetCounter-*.diag`: `Boot faults: wdog` is a watchdog restart, and `btn_rst` is someone holding the power button
  after a hang.
- `pmset -g log | grep "powerd process is started"` gives the login after each restart. With FileVault on and no
  auto-login (`fdesetup status`), the daemon, a LaunchAgent, runs only once its person has logged in. So the gap from
  the panic to that line is the time the Mac was dark.
- `sysctl kern.boottime` gives the boot itself, and the portal journal (`portal_logs`, grep `machine <id>`) gives when
  the portal lost and regained it.

**Asleep, not crashed** (w1547). A MacBook that sleeps with its lid closed looks like a run of outages: the portal logs
"machine <id> connected", then "no answer for ~55 s, dropping the connection" a minute later, then "offline for 30
min", and `placeAgain` words the held sandbox as "its daemon restarted at <time>" (`server/placeAgain.ts` `releaseWhy`)
though nothing restarted. Each "connected" is a DarkWake (a few seconds to 45 s awake for maintenance), and workers
placed then never get a turn. Tell it apart, read-only:

- `uptime` / `sysctl kern.boottime` (no reboot), `sysctl kern.sleeptime kern.waketime`, and the daemon's own `ps -o
  etime` (one process since the last deploy means it never died).
- `pmset -g log`: `Entering Sleep state due to 'Clamshell Sleep'` is the lid; `Maintenance Sleep` and `DarkWake from
  Deep Idle ... rtc/Maintenance 45 secs` are the hourly wakes; each portal "connected" line falls within ~5 s of one
  (the log is in the Mac's local time, the portal journal in the portal's). The `Using AC|Batt (Charge:N%)` field on
  every line gives the power history: print each change of it.
- `pmset -g ps` and `ioreg -r -k AppleClamshellState -d 1` (lid closed, battery, charge) while it is briefly up; your
  own ssh attempts wake it for a moment (`E_TKO_UNEXPECT_TCP_FLAG`), so pull everything in one parallel burst.

`caffeinate -i` (the daemon's keep-awake) and `sleep 0` stop only idle sleep. Closing the lid sleeps a Mac unless it is
on AC power with an external display (closed-display mode), so a charger that drops out ends it. On the m5 on
2026-10-19 the battery fell from 99% to 19% on battery (20:44 to 21:45 EDT) and on to 2% on AC (21:45 to 23:38: the
charger did not keep up with the load, and the source flapped AC/battery), and at 02:20 EDT the source went to battery with the lid closed:
`Clamshell Sleep ... Using AC (Charge:17%)` then `Using Batt`. It slept for the next six hours at 14 to 17% with seven
apparent drops. The fix was a charger, not code.

On the m3 from 2026-10-07 to 10-13 there were 7 outages, and each was a game client that workers had started there and
that hit w665's GPU page fault. The game repo's `player_slots.py` now refuses a multiplayer client on a Mac
(`FF_MAC_GPU_HANG_OK`), and `watchOffline` reports a machine that has been offline 30 min with work stranded on it
([machines.md](machines.md)).

## 5. Continuous clean-up

On 2026-09-28 BEAST's guard refused new agents at 75 GB free on C:, and `host_recovery cleanup` freed
0 GB: it only knew browser profiles, test scratch and agent clones, and it ran only below the critical
level, long after the warn level (80 GB) had stopped the work. What filled the disk was elsewhere: Unity
Libraries of projects nobody had opened for over a year (63 GB), an Actions runner's checkout idle since
August (46 GB), Claude Code's `bash-edit-diff` snapshots in `%TEMP%\claude` (14.5 GB in three days), a
sandbox's `Builds` (78 GB on F:), and build archives in `ff-worker` (27 GB). Nothing cleaned the Macs at all.

Now the host guard and every machine daemon clean up by themselves (`server/cleanup.ts`; the daemon side in
`machine/daemon.ts`), with the same code on Windows and macOS:

- **A pass every hour** (`everyMinutes`, 60).
- **A timed run defers a due pass on a machine, but only while the disk keeps `disk_warn_gb` + 5 GB free**
  (`CleanupRunnerDeps.hold`, `cleanupHoldFloorGB`, w3700); below that the pass runs anyway, and the timed runner's own
  folders stay (`timedBusy`). The daemon logs `clean-up: a <trigger> pass waits: <why>` once per held stretch. Before w3700 a timed run
  skipped every tick: on LothDesktop on 2026-11-08 one sat queued and fetching from 16:42 to 18:18 UTC, no pass ran from
  16:23 to 18:18 while V: fell from 58.6 to 14 GB free, and the host guard stopped every new editor and agent.
- **A pass every 15 minutes while free space is below the soft threshold** (`softFreeGB`), which also runs
  the rules that empty whole caches. On the portal's dedicated VM the soft threshold defaults to its warn level,
  **20 GB** (`hostSoftFreeGB`, w1101; it was warn + 40 = 120 GB for BEAST's sandbox drive, when the portal ran there and
  kept sandboxes); on the machines it is **80 GB**. A computer with ffu slots
  starts these passes under 45 GB of its sandbox drive already, above the 30 GB FFU work needs (w10337, docs/ffu-sandboxes.md, "Room for FFU work"). The volumes
  measured are the disk's: the home folder's, (host) the data folder's and `hostDiskPaths`, (machine) the clone's
  and the sandboxes'; the fullest one counts. A RAM-backed filesystem (tmpfs, ramfs) never counts, and the temp
  folder is shown apart (`temp` in the summary: RAM, or a disk volume of its own) unless it is on that disk (w566:
  the portal VM's `/tmp` is a tmpfs of half its RAM, and as "the disk" it read 1.9 GB free while the disk had 101 GB).
- The critical level, a sandbox drive waiting for space, `host_recovery cleanup` and `machine_cleanup` run
  a pass at once, with every rule.
- **Each step of a pass removes its plan as soon as it is planned** (w5795): `own` is planned first, then `regular` is
  planned and removed (`remove`), then `stale` or `cap` is planned, its strays ended and its items removed
  (`removeStale`), then `ownRemove` runs and `listed` is sized last (w8623; before it, `listed` ran between `removeStale` and `ownRemove`). Each step's removals keep clear of what `own` keeps or
  removes (`withoutOverlap`), as the single removal did. Until then a pass removed nothing until every plan was made: on
  LothDesktop four low passes in a row (2026-11-25, started 21:28Z to 23:04Z) were cut off by daemon restarts after 26 to
  58 min and removed nothing. The last one named its steps: `quick 21 min, regular 3 min, stale 28 min, own 0 min,
  listed 0 min`, then cut off 3 min into `remove`. The marker also carries what the pass had removed so far (`soFar`),
  and a cut-off pass says it: `... before it finished: it had removed 12 items (40.0 GB) by then; ...`.
- **A resumed pass does the daemon's own first steps again when they last began more than 30 min ago** (`OWN_STEPS_MS`,
  `ownAt` in the marker, w11194): the temp folder, the stopped and closed workers' clones and the test repositories. On BEAST
  updates cut pass after pass off in one long later step (2026-12-25), and each resumed pass skipped the clones.
- **Before that, a pass removed nothing until its whole plan was made, so a pass that a restart cut off was lost** (w5795). On
  LothDesktop on 2026-11-25 the daemon started 14 times in 13 hours, and its low passes finished 67 and 78 minutes after
  a start (cleanup-log.jsonl against the supervisor log). No pass finished from 10:35 to 14:49 UTC or after 14:49, while V:
  went from 107 to 14 GB free, almost all of it FFU cargo output. Each pass is now visible, report-only:
  - The daemon logs `clean-up (<trigger>): pass started` when a pass begins.
  - It writes `cleanup-pass.json` beside `cleanup-state.json` while a pass runs (`passMarkerFile`). A start that finds
    the file logs `clean-up: the previous <trigger> pass, started <time>, was cut off N min later ...`, and the
    clean-up log gets a `cutOff: true` entry. Since w8603 the portal gets that entry too (`portal_logs` source `cleanup`),
    with `passMs`, the step it was in (`cutOffStep`, `cutOffStepMs`), the steps done (`phasesMs`), what it had removed by
    then (`removed`, `freedBytes`, before w8603 always 0) and the log line (`text`): on 2026-12-06 m3's and m5's passes cut
    off by deploy restarts showed in no portal log, and finding why took a worker on each machine (`cutOffEntry`,
    `server/cleanup.ts`).
  - Since w11635 that entry also names what the pass had deleted (`removedAll`: path, size, rule, why, when; at most 1,000,
    300 in the portal's copy, `removedMore` for the rest). On 2026-12-25 BEAST's cut-off pass had removed 62 items (28.8 GB) and
    nobody could say which. Each delete is a line in `cleanup-pass-removed.jsonl` beside the marker before it starts
    (`server/cleanupJournal.ts`; no fsync, so it survives the daemon's end, not a power cut), and a second line when it
    ends; one with no second line reads "its delete had not ended". A resumed pass goes on with the same list and names the
    first part's in its own entry (`earlierAll`). A sweep of many entries in one folder is one line, with their number.
  - The summary and the log carry `passMs` and `phasesMs`, which time each step: `regular`, `stale` or `cap`, `own`,
    `listed` (sizing what is kept for a person), `remove` and `ownRemove`.
  - **The `listed` step is bounded** (w8623). It only measures what the pass keeps for a person. On m3 on 2026-12-06 it
    held the 06:29Z low pass for 133 min and the 08:44Z pass for 25 min, each until a daemon restart cut it off, and every
    later pass waited behind it. Its size walk (`sizeOf`) had no deadline and opened whatever it met, the privacy-guarded
    media libraries included (w8616, `server/homeWalk.ts`). Now (`boundedSizes`):
    - each path's walk gets `LISTED_SIZE_MS` (60 s) and the step `LISTED_STEP_MS` (5 min);
    - the guarded libraries are never opened;
    - at most two late walks are left running, counted together with the home walk's stuck folders (each holds a libuv
      thread until its read answers);
    - a path not measured in time is listed first, with 0 bytes and `(size not measured: ...)` added to its reason, and the
      daemon logs `clean-up: the listed step left N path(s) unmeasured (w8623): ...`;
    - it runs after `ownRemove`, so own's removals no longer wait for it.
  - The marker carries the step in flight and the steps done, so a cut-off pass names the step that held it: `clean-up:
    the previous hourly pass, started ..., was cut off 61 min later, in its stale step (57 min in it), ...; steps done
    before: stray temp 0 min, regular 4 min`. The steps: `stray temp`, `regular`, `stale` (stale output),
    `stale (install leftovers)`, `cap`, `own`, `listed`, `remove`, `ownRemove`. The first pass on this code (LothDesktop,
    2026-11-25 19:54Z) was cut off by an update after 61 min and could not say where its hour went.
  - A low pass used to plan a report-only quick scope first (the cargo-target cap with the low-space rules). It is gone
    (w5795): on LothDesktop it took 21 min of each low pass before anything was removed, and no pass that ran it
    finished to report it. Since each step now removes its own plan at once, the regular rules' items go a few minutes
    into a pass and the cap's as soon as it is planned (2026-11-26 01:38Z hourly pass: `regular 2.4, remove 0.4, cap
    18.8, removeStale 0.1` min).

**The rules**: each is an allowlisted folder and an age; an entry goes only when nothing anywhere inside it
changed for that long (a bounded walk, so a folder something still writes to stays).

| Rule | Where | Goes when untouched for |
|---|---|---|
| test and browser scratch | temp: this app's own test folders (`ffsb-voice-*`, `scenes-??????`, …), headless-browser profiles | 1 h |
| agent temp | temp: `ffa-<session>`, each agent's own TMP (below) | 2 h, and never while its session runs |
| agent clones | temp: `fff-*`, `ffsb-*` with nothing uncommitted or unpushed | 3 days |
| anything else in temp | temp (not Claude Code's folder); a clone only when fully pushed | 7 days |
| Claude Code edit snapshots | `<temp>/claude*/bash-edit-diff/*` | 12 h |
| Claude Code task output | `<temp>/claude*/<project>/*`, and `/tmp/claude-<uid>/*/*` on a Mac | 3 days |
| Actions runner jobs | `actions-runner*/_work/*` in the home folder (and `C:\`), except `_tool`, `_actions` | 14 days |
| sandbox builds (this host's own daemon's) | `<sandboxRoot>/*/Builds/*` | 7 days |
| build archives | `~/ff-worker/*.tar`, `*.tgz`, `*.tar.gz`, `*.zip`, `*.bundle` | 7 days |
| playtest output | the game's `Never Games/finalfactory*/PlaytestSessions/*` (screenshots, recordings) | 14 days |
| crash dumps | Windows: `%LOCALAPPDATA%\CrashDumps`, `%TEMP%\Unity\Editor\Crashes`; Mac: `~/Library/Logs/Unity` crashes | 2 days |
| macOS crash reports | `~/Library/Logs/DiagnosticReports` | 14 days |
| old logs | Unity editor logs; the sandboxes' rotated editor logs beyond the newest three | 7 days |
| Unity GI cache | `LocalLow\Unity\Caches\GiCache`; Mac `~/Library/Caches/com.unity3d.UnityEditor/GiCache` | 7 days |
| Unity package cache | `Unity/cache/packages/*` | 30 days (a whole cache: below the soft threshold, 1 day) |
| Xcode DerivedData | `~/Library/Developer/Xcode/DerivedData/*` | 3 days (6 h below the soft threshold) |
| Playwright browsers | `ms-playwright/<browser>-<build>` that a newer build of the same browser replaced | 7 days |
| npx, Homebrew downloads | `npm-cache/_npx`, `~/.npm/_npx`; `~/Library/Caches/Homebrew` | 7 / 14 days |
| whole caches, below the soft threshold only | npm `_cacache`, NuGet HTTP caches, pip, uv, Go build cache | 1 day |
| stale Unity Libraries | `<project>/Library` up to three folders below the home folder, for a project not opened (its Library entries, Temp, Logs, UserSettings) for `libraryDeleteDays` (180); never while `Temp/UnityLockfile` exists, never a linked Library (a ParrelSync clone) | 180 days; **reported** from 30 (`libraryReportDays`) |
| age rules | `hostGuard.cleanup.ageRules` | as configured |

**On a machine with a worker install, a rule only removes what is inside the install folder** (w896, lothsahn: "in general we should
only be clearing data in the install folder for the worker"): the rows whose folder is outside it (system temp, crash dumps,
Unity's and the tools' caches, the game's data folder, `~/ff-worker`, runner jobs) are measured and listed, not removed; see
[Where clean-up may delete](#where-clean-up-may-delete-w896).

**Never deleted**, whatever a rule says (`neverDelete`, checked again right before each removal):
a drive root, the home folder and its top-level folders; system folders (`C:\Windows`, `Program Files`,
`ProgramData`, `/Applications`, `/System`, `/Library`, …); the sandbox root and every sandbox (a Builds
folder's entries excepted), the standing agents' folder, the base clone, this app and its data, protected
paths, a machine's clone, daemon folder and Unity; anything that is or holds a git repo, unless the rule
says otherwise (pushed agent clones, runner checkouts, this app's test scratch); `.claude` (settings,
transcripts), `.ssh`, `.gnupg`, `.aws`, `.config`, keychains and names that look like secrets;
`ff-local-backups`; `~/torque`; anything named like lab or audit artifacts (`DeterminismAudit`,
`ff-audit-artifacts`, `lab`); Steam and Unity installs (a Unity version nothing uses goes by the own-leftovers rule below); `.vhdx`/`.vhd` files (the F: VHDX); and the temp
folders of agents running now. **In use**: besides the age walk, each entry is renamed before it is
deleted. On Windows a folder with a file open inside cannot be renamed, so an entry in use is skipped
whole instead of half removed; a removal that fails after the rename leaves `<name>.ffclean-<n>`, which
the next pass removes.

**Per-agent hygiene.** Every agent on a machine gets its own temp folder,
`<temp>/ffa-<session>` (under the machine's `temp_dir` when it has one), as TMP, TEMP and TMPDIR. (`sessionTempEnv`, set by
the daemon, `machine/daemon.ts`; the portal's orchestrators never had one, and its own workers, which did, are gone
since w510.) It goes
when the session is removed, a few minutes after its process ends (w913, below), and in the daily pass otherwise. One exception on Windows (w603):
the folder Git Bash maps `/tmp` to. Git for Windows mounts `/tmp` at the Windows temp folder of the user's first MSYS
process and keeps that mount while any MSYS process of the user runs, so it is often some agent's `ffa-<session>`;
removing it makes every bash print `could not find /tmp, please create!`. The daemon asks `cygpath -w /tmp` every
5 minutes and before each clean-up pass, keeps that folder, and makes it again if anything removed it
(`server/gitBashTmp.ts`). Every sandbox worker's brief (`DISK_HYGIENE` in `server/agents.ts`) tells it to put
everything it makes there and to leave it: since w913 workers do not clean up, the harness does (below).

w8269: that shared mount is why two workers' `/tmp` were one folder (LothDesktop, 2026-12-04: a worker's `cd /tmp/ff && git
switch -c ...` ran in another worker's clone). msys shares its mount table per install, an install being the path its
msys-2.0.dll loads from (a junction is resolved; a hard link is not, measured). So the daemon makes each Low session its own
Git, `<root>\tools\git-session\<session>` (`server/sessionGit.ts`: hard links of `bin`, `cmd` and `usr\bin`, junctions for
the rest, about 0.25 s and no disk), and with daemon.json `sessionGitBash: "on"` gives it to the session as Claude Code's Git
Bash and first on PATH: its `/tmp` is then its own `ffa-<session>`. That is the default (absent or `"on"`); the daemon logs
`session git (w8269, on): <session> runs its own Git at ...` once per session, and a WARNING with the shared Git when the
copy cannot be made. A refused rename of the finished `<session>.part` into place is tried 5 times over 2.5 s (w11594); after
the last, the daemon also logs which workers' processes hold the folder (it cannot see a virus scanner), and the `.part` stays
until that session's next start or, once the session is closed, the clean-up pass. `"warn"` only makes and checks it; `"off"` does nothing.
The clean-up pass removes a closed session's Git without entering its junctions. macOS and Linux have one `/tmp` per machine
and no way to give a process another without a mount namespace: TMPDIR is each session's own, and the fence below refuses
writes in `/tmp`.

**Visibility.** Every pass appends one line to `cleanup-log.jsonl` (the app's `dataDir` on the host, the
daemon's folder on a machine): when, why, free space before and after, each entry removed with its size
and rule, and what was skipped. `system_status` shows the host's last pass, `list_machines` each
machine's, and the dashboard's meters list every computer's (hover for the biggest entries). A pass that
leaves free space below the soft threshold reports the biggest remaining consumers (the home folder's,
LocalAppData's and the temp folders' children, files at the drive root such as the VHDX) and the stale
Unity Libraries, as a `[host]` message or `[machine <id>]` message to the orchestrator plus a push, once
per episode and at most once a day while it lasts. Passes that are fine say nothing.

**Settings** (`set_app_config`, applied at once): `hostGuard.cleanup.everyMinutes` (0 = only below the
soft threshold, else 15-1440), `hostGuard.cleanup.softFreeGB` (above `criticalFreeGB`; default `warnFreeGB`),
`hostGuard.warnFreeGB` and `hostGuard.criticalFreeGB` (the portal's own levels, critical below warn; w1101), and for the machines
`machines.cleanup.everyMinutes` / `machines.cleanup.softFreeGB`, optionally with `machine` for one
machine (`{ "*": 80, "m3": 40 }` in config.json), and `machines.cleanup.steadySlotTrim` (`on` by default, or `off`; only for a
computer with `steady_ffu`, [ffu-sandboxes.md](ffu-sandboxes.md#a-computer-that-always-builds)). The ages are in `hostGuard.cleanup` in config.json
(`tempAnyOlderThanDays`, `sessionTempHours`, `claudeTempDays`, `runnerWorkDays`, `buildsOlderThanDays`,
`playtestDays`, `libraryReportDays`, `libraryDeleteDays`, `cloneOlderThanDays`). The machines use the
defaults.

**Pictures, videos and attachments** are not this pass's any more (w11647): one rule covers every large file nothing has used for 30 days,
and it only lists until `retention.delete` is on. See [retention.md](retention.md). `cleanup-log.jsonl` keeps the older passes' `media` lines.

### Stale build and run output (w459)

Until 2026-10-05 a person asked for every clean-up of build output: w451 freed 42 GB of stale player builds on
LothDesktop after its D: fell to the 50 GB guard and blocked new editors, and BEAST's sandboxes held about 39 GB in
their `Builds/` folders. The same pass now removes that output by itself (`server/staleOutput.ts`), on this host's
guard (its own daemon's sandboxes, and the base clone) and on every other machine's daemon (its sandboxes and its
main clone, where no agent works since w536 but old output may lie): once a day (`everyHours`, the first turn a full day after the clean-up started, never right at a
deploy), on every pass while free space is below the soft threshold, and on every pass asked for.

**What goes**, and only these (an allowlist of folders in each place, then an attribution):

| Where | Goes when |
|---|---|
| `Builds/<entry>` (any case) and `.nightly-builds/<entry>` named after requests (`w95`, `w393-facing`) | every request it names is merged, done, rejected or cancelled in the ledger, and nothing in it changed for `untouchedHours` (24) |
| `Builds/<sha>[-win\|-mac]`, `.nightly-builds/<sha>-<platform>` | a player build of one commit (rebuildable), untouched for `shaBuildDays` (2) |
| `.nightly-builds/runs/<run>` | named after closed requests as above, else untouched for `runRetentionDays` (14) |
| the nightly lab (`FF_NIGHTLY_ROOT`, the install folder's `nightly/`, or `nightlyRoots`; the old default places outside the install folder are gone, 2026-10-10) | `builds/` beyond the newest `nightlyKeep` (2), `runs/` and `logs/` past `runRetentionDays` |
| a sandbox's `Temp/` | its editor is known to be stopped, no `Temp/UnityLockfile`, untouched for `tempHours` (6) |
| a sandbox's `Logs/<file>` | its editor is known to be stopped, untouched for `logRetentionDays` (14) |

**Never**: anything changed within `untouchedHours`, anything in use by a running agent, anything holding a git repo
(listed instead, with whether it has uncommitted or unpushed work), and every folder of a place not in the table:
`Library`, `Assets`, `Inbox`, `.git`, saves, backups (`ff-local-backups`, `~/ff-backups`), people's own files. The
clean-up's guard (`neverDelete`) applies to every entry, again right before it is removed. A request still open, or
stalled (its person decides), keeps its output. Output it cannot attribute (a `Builds/perf` from nobody knows which
request, a request the ledger does not know, a scratch clone) is **listed, never removed**: `system_status`, a computer's row hover on the dashboard and
`cleanup_log` count it, and `cleanup_log` names each with its size (the meters sheet has no clean-up lines since w1389: a disk under its soft threshold shows amber on its own bar). These rules replace the older
`buildsOlderThanDays` rule for a sandbox's `Builds/` (any entry untouched for 7 days went, attributed or not); it
applies again only with `mode` off. The daily turn is kept on disk (`cleanup-state.json` in the app's data folder or
the daemon's folder), so a computer restarted or redeployed more often than daily still gets it.

**The ledger's facts** reach each daemon over its link (`cleanup_context`: the open and closed request ids) at
connect and every 10 minutes; facts older than 48 hours are not acted on, and request-named output is then listed.

**Dry runs and the log.** `host_recovery` "cleanup" and `machine_cleanup` take `dry_run: true`: the full list of what
the pass would remove (stale output included) with sizes and why, and what it would keep for a person, removing
nothing. Every pass is logged in full (path, size, why) on the computer (`cleanup-log.jsonl`) and, for a machine, on
the portal too (`data/cleanup/<machine>/cleanup-log.jsonl`); `cleanup_log` shows a computer's newest passes.

**Named ffu slots only (w11640).** `machine_cleanup` with `ffu_slots: ["slot1", "slot2"]` runs no pass: it removes the whole
`target/` of those released ffu slots, warm or not, and looks at nothing else ([ffu-sandboxes.md](ffu-sandboxes.md#named-slots-only-w11640)).
It works while the computer's clean-up is list-only (`staleOutput` `dry-run`) and leaves that setting alone.

**A low disk under the hold** (w11762): `staleOutput` in `dry-run` (or `off`) is there so that nobody loses unsaved work, but it
also kept what holds nobody's work. `machines.cleanup.rebuildableCaches` (`on` by default, `warn`, `off`; one value or one per
machine) now decides for that part alone. With `on`, a clean-up pass on a low disk removes the class a items below though
`staleOutput` is held, with the same plan, guard and last checks (a running job or process, a pin, an open request, the untouched
time, git work inside); it ends no stray process and runs no other step of the stale rules. `warn` lists them, `off` leaves them to
`staleOutput`. `playerCacheMode` and `staleOutput.sceneArchives` still decide for their own rules. A slot's class a item goes only from
inside the target of a slot `slots.json` says is released; a slot whose state cannot be read is kept. A class a folder with a class b
item inside stays whole. The clean-up line says which setting kept how many GB ("Kept by a setting: staleOutput dry-run, 12.0 GB
in 4 item(s)"). The classes are `HELD_RULES` in `server/rebuildableCaches.ts`; a rule that is not there is class b, and a test keeps
this table whole (`server/rebuildableCaches.test.ts`, `machine/rebuildableCaches.test.ts`).

| Rule | Class | Why |
|---|---|---|
| `sandbox-lib-scene-archives` | a | a packed scene archive a newer player build replaced; Unity packs it again |
| `ffu-runner-target` | a | an idle CI runner's build output; its next job builds it again |
| `ffu-slot-target` | a | old build output inside a released slot's target; anything in a held slot, and the whole target, is class b (with steady_ffu machine/steadySlotTrim.ts clears one while FFU work waits for room) |
| `ffu-slot-nested-target` | a | a build target nested inside a released slot's target; one anywhere else is class b |
| `ffu-slot-gone-target` | a | a slot target already renamed for its delete |
| `cargo-home-cap` | a | downloaded crates over the cap; cargo downloads them again (a held slot's own are class b) |
| `old-tool-copy` | a | a tool copy already replaced by a newer one, nothing runs from it |
| `timing-cache` | a | a build piece a timed run fetched; the next one fetches it again |
| `player-cache-old` | a | a cached player no pin, run or open request needs, only with playerCacheMode on; else that setting keeps it |
| `ffu-slot-stray-target` | b | lies in a worker's checkout, and the slot may be held |
| `ffu-runner-work` | b | a runner's whole job folder: checkout, logs and results |
| `ffu-runner-temp` | b | a job's temp files: may hold its results |
| `stale-build` | b | a request's player build: may be the one a person tests |
| `commit-build` | b | a player build by commit: may be the one a person tests |
| `old-unattributed-build` | b | whose build it is is not known |
| `stale-run` | b | the results of a run |
| `old-run` | b | the results of a run |
| `unity-temp` | b | an editor's temp folder: may hold a scene's unsaved backup |
| `old-log` | b | a log |
| `stale-log-dir` | b | logs |
| `old-log-dir` | b | logs |
| `nightly-build` | b | a nightly player a failed night is looked into with |
| `nightly-run` | b | the results of a night |
| `nightly-rehearsal` | b | the results of a rehearsal |
| `nightly-log` | b | a log |
| `steam-lobby-gate-build` | b | the player a gate judged |
| `steam-lobby-gate-run` | b | the results of a gate |
| `build-cache` | b | lies in a sandbox a worker may hold |
| `bench-build` | b | the player a measurement ran on |
| `timing-build` | b | the player a measurement ran on |
| `capture-output` | b | recordings and screenshots |
| `sandbox-cicd-builds` | b | a player build in a sandbox a worker may hold |
| `parrelsync-clone` | b | a project folder: may hold unsaved edits |
| `stale-scratch` | b | scratch files whose owner is not certain |
| `small-leaving` | b | leavings of several kinds, some whose owner is not certain |
| `leftover` | b | what a cut-short removal left: the name no longer says what it was |
| `oversize-output` | b | a worker's output, its writer perhaps still running |
| `session-old-build` | b | in a worker's temp folder |
| `session-idle-cache` | b | in a worker's temp folder |
| `cargo-target-cap` | b | in a worker's temp folder |
| `library-copy-cap` | b | in a worker's temp folder |
| `live-session-cargo-target` | b | in a live worker's temp folder |
| `finished-session-bulk` | b | a finished worker's clones and output: may hold unsaved work |
| `closed-session-temp` | b | a closed worker's whole folder: may hold unsaved work |
| `stopped-session-temp` | b | a stopped worker's temp folder: may hold unsaved work |

Also held, as steps rather than rules: stray processes, the FFU first sweep, the worktree build cap, the busy-slot retry, the free-space
floor and idle slot caches. Not held by `staleOutput`: a worker's own leftovers, dead slot caches (`deadSlotCacheMode`), the steady slot trim.

**Settings**: `hostGuard.cleanup.staleOutput` (this host) and `machines.cleanup.staleOutput` (every machine), with
`set_app_config`, applied at once: `mode` (`on` default, `dry-run`: measured and reported, nothing removed, or
`off`), `everyHours` (24), `untouchedHours` (24), `shaBuildDays` (2), `runRetentionDays` (14), `logRetentionDays`
(14), `tempHours` (6), `nightlyKeep` (2), `nightlyRoots`. Tests: `server/staleOutput.test.ts` (each keep and delete
rule), `server/machineSandboxes*.test.ts` (a dry run through a daemon).

### FF Factory's own leftovers (w626)

On 2026-10-07 the m3 drifted under its 50 GB guard holding about 78 GB of what FF Factory itself had left there: old
player slots outside the install folder, an old agent worktree, and Unity editor versions no project used. A worker
found them (w596) and asked people for a go instead of removing them, and the question reached Ben and Lothsahn. Ben:
"no YOU free up disk space, like you are instructed to in this harness. stop making us tell you to do it." Now a
machine's daemon removes these by itself (`server/ownLeftovers.ts`, wired in `machine/daemon.ts` `ownLeftovers`) in
every pass while free space is below the soft threshold, in every pass asked for (`machine_cleanup`) and in dry runs.
It reports what it removed in the pass's log like every other rule; it asks nobody.

| What | Where it looks | Goes when |
|---|---|---|
| player slots (`scripts/nightly/player_slots.py` in the game repo) | every slot root the machine may have: `<root>/players` of a worker root, the root in the slot config (`%ProgramData%\FinalFactory\player-slots.json`, `~/.config/finalfactory/player-slots.json`) (the script's old default places outside the install folder are gone, 2026-10-10) | a `slot*` folder holding a player copy (or an earlier fill's `trash-*`) with no live lease (a lease lives as the script judges it: younger than 12 h and, on this host, its pid alive) and nothing inside changed for 24 h. The whole slot folder goes; the next launch makes it again at the same path, so the firewall rule that names it still fits |
| agent worktrees | the linked worktrees of the machine's clone and a worker root's `repo/` (`git worktree list`) | not a sandbox nor holding one, not locked, not inside a sandbox an agent works in now, no process naming it, unused for 2 days (its git HEAD, index and reflog, its top-level entries, a Unity project's Library entries, Temp, Logs, UserSettings), and nothing uncommitted, untracked or on no remote. One with work of its own is **listed** for its owner, never removed. Inside the clone or the sandbox root only a Claude Code worktree (`<x>/.claude/worktrees/<name>`) is taken, so a sandbox the pool does not list is never picked; paths are compared in their real form (Windows 8.3 short names and links resolved). After the removal `git worktree prune` drops git's record; the branch stays |
| Unity editors | Unity Hub's editor folders (its chosen install path and the defaults), the machine's `unity_editor_root`, and the folders of the editors the Hub lists | a `<version>` folder holding `Editor/Unity.exe` or `Unity.app` whose version no sandbox's or the main clone's `ProjectSettings/ProjectVersion.txt` names, nor the clone's `HEAD` or `origin/master`, nor a Unity project up to three folders under the home folder opened within 30 days (a person's own), and that no process runs from. When no version could be read at all, none goes |
| finished agents' temp folders | the temp folders (the regular `agent-temp` rule above) | two hours after the session stopped, never while it runs |

**Checked again right before each removal**: a slot is planned again (a lease taken meanwhile keeps it), a worktree's
last use and the processes are read again, and an editor that a process started from meanwhile stays. The process list
failing means no worktree or editor is judged in that pass. Each entry is renamed before it is deleted, as above.
Never: a sandbox, the clone itself, anything the guard keeps (`neverDelete`: protected paths, the daemon's folder,
secrets, backups), a person's own files (only the exact shapes in the table are looked at). On Windows an editor under
`Program Files` needs administrator rights the daemon does not have: its removal fails and the log says so (the
editors on our machines are in a Hub folder the user owns, or `unity_editor_root`). The portal's own host as a machine
cleans nothing itself (`machines.cleanupFor`); a `machine_cleanup` there still runs these rules. Tests:
`server/ownLeftovers.test.ts` (each pick and each keep, removal and pruning with real git).

**People are never asked to free disk.** A pass that cannot get back above the soft threshold says, in its notice to
the dispatcher, to file clean-up work for that computer, and that such work deletes only inside the worker install folder (w896); the dispatcher's and the orchestrators' briefs say low disk is
fixed by `machine_cleanup` and a clean-up worker on that machine, never by asking its owner (`server/agents.ts`), and
every sandbox worker's brief carries the clean-up of its own leftovers before it reports a request done
(`DISK_HYGIENE`). The worker's checklist is the ff-agents evidence-gate lesson `clean-up-after-yourself.md`.

What clean-up cannot fix is reported, not removed: user data (OneDrive, Videos, Downloads), the audit
artifacts, and on BEAST the Dev Drive VHDX, which grows but never shrinks by itself (634 GB for 334 GB used
on 2026-09-28): compact it by hand (section 3).

### When a worker is done: the reopen window (w1575)

lothsahn (2026-10-19): "clean up at end if the worker is done. In the past we've had cleanups delete workspaces a worker
came back to and had to do more work in." A worker's folder is swept (the session sweep, `server/sessionSweep.ts`, 10 min
and 6 h after; the nightly pass below for what it missed) only once no request can bring its worker back:

- a request it is with that is open or stalled keeps it, as since w1097: a turn end, a wait for CI, a person or a pause
  never empties the folder;
- a request it is with that closed (done, rejected, cancelled) keeps it **7 days** after it closed (`updatedAt`): the
  reopen window of `server/work.ts` `updateProblem` (`KEEP_CLOSED_MS`), in which a person may reopen it and the dispatcher
  usually resumes the same session (`message_agent`), into the same folder. w1575 itself closed and was reopened at
  21:48 the same minute and went back to its worker. Before, the sweep emptied such a folder 10 minutes after the close.

`server/resumable.ts` `resumableSessions` holds the rule; the portal sends it to each daemon on every heartbeat
(`pushResumable`), so a window that runs out is noticed without a ledger change, and `ff-leftovers folders` keeps the same
folders ("closed within the last 7 days and may be reopened"). Old player builds inside such a folder still go beyond its
newest 2 (below): a resumed worker needs at most its newest builds. And once such a folder has had no activity for 24 h, its rebuildable caches go,
the newest builds included (w1719, below), and while the disk is below its soft threshold after 15 minutes, a whole Library apart (w1813):
the folder and the work in it stay, a resumed worker rebuilds the rest.

**When a stopped worker's folder may go, and the last question before it does (w11194).** Every rule of the daemon's clean-up that takes
a closed worker's temp folder counts its wait (30 minutes) from the later of two moments: the last write in the folder, and when the
daemon first saw the worker closed (`machine/closedSince.ts`). That second clock is in memory, reads who has a folder here every half
minute, and starts again when the daemon restarts, the computer slept, or nobody looked for 10 minutes: a wait may be too long, never
too short. A worker with a queued message, a cut-off turn or a check-in is not closed, nor is one the portal says nothing of. A pass can
take an hour, so each delete asks again whether the worker is still closed: before the folder is measured, before it is renamed, and
once more under its new name, where a yes puts it back. Not asked are the rules that take rebuildable caches from running workers by
design. While the portal is not connected, no closed worker's folder goes. A standing agent may always start again, so its folder stays.
This holds for the main daemon and a project's own, on every OS. A worker the portal removes loses its folder without the wait, but
keeps it while a request that is not closed, a check-in or the other daemon on the root holds it, or while it
holds unsaved files (next paragraph); then only the pass that packs folders takes it, later (w11687, below). The first pass after a daemon starts finds every wait at its start, so the second comes as
soon as the wait can be over. The portal host's own clean-up of the system temp folder follows the same rule (w11652,
`server/hostWorkerTemps.ts`), from the portal's own records (`server/machines.ts` `notClosed`): it matters for a daemon there with no
`temp_dir`. A session removed from the portal no longer loses its folder there at once: the same pass takes it,
by the same rule (an open request, a check-in, a queued message or requests in the other portal still hold it), and keeps one with
unpushed work. `data/removed-worker-temps.json` remembers such sessions over a restart, since a folder of a worker the portal does
not know stays. Since w11686 that pass also asks what the daemon asks of the files (`machine/workerFilesLook.ts`, one class for both):
before the rename whether a program uses the folder, whether anything was written within the 30 minutes, whether a repository in it has
work, and whether it holds loose files or files git ignores (next paragraph); right before the rename and after it only programs and what
changed since. A removed session's folder gets the same. A worker that said DONE itself (`mayErase`, below) is not asked for unsaved work,
removed or not; `removed-worker-temps.json` keeps its DONE. **Nothing archives what is kept there**: `machine/closedTempPack.ts` runs in a daemon, over that daemon's own
temp folders. A daemon there with an install `root` and no `temp_dir` has the same system temp folder, and packs the folder of a worker its portal still knows,
or removed from that daemon (w11687, below); that of any other removed session stays, with the reason in the clean-up log, until a person looks and deletes it. A daemon there still removes a removed worker's folder itself, as above.
A project's own portal runs no such pass, and the hub's keeps the folders of that project's workers, which it does not know: a daemon of
a project on the portal's host needs a `temp_dir`.

**What keeps the folder of a closed worker that never said DONE (w11679).** An independent review (w11677) showed that a clean clone was
enough for its folder to go, with the notes beside it. Now it stays, with the reason in the log, while it holds a **loose file** (one in no
repository) or a **file git ignores** (`machine/closedTempUnsaved.ts`), at any depth. What a tool makes again does not count: build
folders, package caches, Claude Code's own files. A file somebody saved in a build folder does (next paragraph), and so does an edited file git
was told to see no change in (`--assume-unchanged`, `--skip-worktree`), and a rebase, merge, cherry-pick, revert or bisect that stopped
half-way (w11706: `git rebase --autostash` keeps the edits it set aside in `.git/rebase-merge/autostash` alone). A folder that cannot be read
stays. The rule that packs what is left (w11194, below) saves such a folder whole after 48 hours, 24 while the disk is low, and only then
deletes it, a removed worker's and a Git Bash leftover too (w11687); one over its limit of 1 GB stays until a person looks. The same check guards the bulk of a finished worker that
said no DONE, the sweep of stopped workers' folders, a removed worker's folder, and the Git Bash leftovers on Windows.

**Files somebody saved in a build folder (w11706).** One check, `server/savedInBuild.ts`, answers this for every rule that takes such a folder: a
closed worker's clone or loose cache, and the idle caches, the running worker's idle target, the two size caps and the finished workers' bulk below. A cargo
target with such a file loses only its `debug/` and `release/`; any other build folder stays whole, with the file named in the log. It counts
notes, tables, results, logs, pictures, clips, scripts, archives, saves and secrets by their type (`target/results/bench.csv`, `target/plot.png`,
`build/report.html`, `builds/run1/result.txt`):

**Player builds outside a worker's folder (w11741).** The rules that take a sandbox's `Builds/`, `.nightly-builds/` and `cicd/builds/` entries, the nightly
lab's builds and the shared player cache (`stale-build`, `commit-build`, `old-unattributed-build`, `nightly-build`, `build-cache`, `bench-build`,
`sandbox-cicd-builds`, `sandbox-builds`, `player-cache-old`) ask the same check, in the plan (the entry is then listed with the file's name) and again
right before the delete and after its rename. In an entry that holds a player build, at any depth, a file saved in the player or beside it keeps the whole entry.
Not counted beside a player: what `build_player.sh` leaves there (`build-manifest.json`, `restored.patch`, logs) and the folders of a run's output
(`runs`, `logs`, `temp`). An entry with no player build in it is run output, and goes by its request or its age as before.

**Leftover temp folders (w11741).** Of the small leavings below, `tmp/<gone sandbox>` and `tmp/wNNN-*` are also kept and listed for a note, a table or an
archive (`findings.md`, `bench.csv`, `results.zip`) at any depth. A package's own readme, `node_modules`, a player's own folders, logs and scripts do not count,
and a git repository in it is judged by itself.

| Folder | Where it looks |
|---|---|
| a cargo `target` (by name, or by what cargo writes in it) | the top, and every folder in it that cargo, its plugins or ffu's scripts do not make |
| a game player build, whatever its name (a folder holding `UnityPlayer.dll` or `.so`, or an `.app`), also inside a `build` folder (w11712) | all of it but the program's own parts: `*_Data`, `MonoBleedingEdge`, `D3D12`, `*_DoNotShip`, `*_BackUpThisFolder*`, a Mac bundle's `Contents`, and what the game's build steps add (`AgentKit/`, the `.csv` files at the top of `Localization/`, which on a Mac lies beside the `.app`) |
| `build`, `builds`, `dist` | all of it but copied packages and a program's own parts; beside a web page's `index.html` only notes, tables, archives, patches and secrets count |
| another folder with a `CACHEDIR.TAG`, in no repository | the top, and every folder in it not named like a cache's version (`wheels-v5`) |
| `Library`, `obj`, `node_modules`, `.venv`, `venv` | the top |
| `.vs`, `.gradle`, `.turbo`, `.vite`, `.next`, `__pycache__` and the caches of pytest, mypy and ruff | the top, notes, tables, archives, patches and secrets only |

**What is still not kept.** A result belongs beside the code or in the worker's own folder, not in these places, which go unlooked at:

- anything inside a target's `debug/`, `release/`, `doc/`, `package/`, `tmp/`, `criterion/`, `coverage/`, `dxc/`, `play/`, `steamos/` or a folder cargo builds a profile in;
- anything below the top of `Library`, `obj`, `node_modules`, a virtual environment or a tool's cache, and `lib/`, `_deps/`, `CMakeFiles/`, `*_Data/`,
  and folders whose name begins with a dot in a build folder;
- in a game player build: anything inside the parts the table names, so a file saved in `finalfactory_Data/`, in `AgentKit/` or in a Mac
  bundle's `Contents/`, and a `.csv` edited or added in `Localization/`. The build writes the same types there, and counting them would keep every build;
- a file whose type is not in the list (`target/notes`, with no ending, or `target/a.bin`), or whose name a tool uses too: `README*`, `LICENSE*`,
  `CHANGELOG*`, `package.json`, `manifest.json`, `CMakeCache.txt`, `ffu-test-mem.json`, `ffu-test-times.json`;
- a picture, page or JSON file beside a web build's `index.html`, and a JSON or log file at the top of a Unity `Library`;
- in a sandbox's `Builds/` or `.nightly-builds/`: an entry with no player build in it, and `runs/`, `logs/` or `temp/` beside one (w11741);
- a Unity project's `Temp` and `Logs`, once its worker's folder is idle or its requests closed;
- the files of a worker that said DONE itself: it was told that its folder is erased;
- commits only the reflog names (below).

- **The last question looks at the files too.** Before the rename the daemon asks whether a program works in the folder or names it, whether
  anything was written within the 30 minutes, whether a repository in it has work, and whether it holds unsaved files. Right before the
  rename, and again under the new name, it asks for programs and for anything that changed since that look began, by its change time too, so
  a file with an old date counts. Git is not asked under the new name: a worktree, or a clone that borrows another's objects, names the old
  path and would read as damaged. Any yes, or a look that fails, puts the folder back. Were the daemon stopped between the rename and that last look, a later pass
  asks only whether the worker is still closed and a program uses the leftover: the full look before the rename stands.
- **A removed worker's folder** (`removeSessionTemp`) does not wait the 30 minutes, but gets the same looks before and after a rename. What
  is kept is said in the log, and archived later (next point).
- **What a removed worker left is archived whole (w11687).** The portal no longer knows such a worker, and a folder of a worker the portal
  does not know is never touched (w11545), so what was kept used to stay for good. Now the daemon writes down whom its own portal removed
  (`removed-workers.json` in its folder, `machine/removedWorkers.ts`), from the remove message and from the list in each welcome. The pack takes
  the folder of a worker on that record by its usual rules: 48 hours after the last write (24 on a low disk), at most 1 GB, at most 5 GB of
  archives, checked before anything is deleted, put back on any doubt. It keeps the folder while either portal knows the worker, a request or
  a check-in names it, or it runs. A worker leaves the record when it is known again, or when nothing of it is left here. An unknown worker that is not on the
  record is still never packed, and every other rule still keeps both. A record that cannot be read counts as empty: the folders stay.
- **`machine_cleanup`'s folder list says the same (w11687).** `judgeWithGit` (`server/cleanupFolders.ts`), which `ff-leftovers check`, `folders` and `remove`
  use too, asks the same question (`unsavedFiles`) of the worker's whole folder, so a closed worker's clone with ignored files, or with loose files beside it, reads KEEP
  with the file named, also when only the clone is asked about. A finished worker's bulk is listed the same way. The list does not know who said DONE,
  so it says KEEP of those folders as well; the daemon erases them itself.
- **Two daemons on one root** (`machine/sharedRoot.ts`, `shared-root-facts.json`): each writes at once, before the process starts, that a
  worker gets a message or a start. Each last question reads the other's file again, and a delete takes only facts under 30 seconds
  old; older ones, or none, keep the folder. What is left is the few milliseconds between that read and the delete.
- **Git Bash leftovers on Windows** (w3707, `server/gitBashPath.ts` `sweepGitBashStray`): a folder an agent made under a wrongly read
  path gets the same questions, before and after a rename. Those that stay are listed, and archived whole by the same
  rules as a removed worker's folder (w11687): into the install's own archive folder, never through a link.
- **Folders that can never be archived are listed, and the operators told once (w11707).** Past 1 GB, past 200,000 files and folders, or when the
  5 GB of archives have no room left, a folder stays for good, and only a log line said so. Now every pass that packs says which they are, with the
  measured size and the reason, and how full the archive store is: in a dry run of `machine_cleanup`, in the clean-up log, and as one sentence in the computer's last clean-up
  (`server/closedPacks.ts`). The operators get one notice per computer when the archives pass 80% of their limit, and one when such folders together
  pass 5 GB; another comes only after the figure fell a tenth below its line and rose again. What was told is in the portal's `data/closed-packs-told.json`, so
  a restart does not repeat it. Nothing is deleted for it: a person or a worker looks at the folder, or moves old archives away.
- **Not counted as work: commits only the reflog names**, such as those a `git reset --hard` or a deleted branch left behind. They go with
  the clone, 30 minutes after the worker closed. Git keeps them only for a time itself, and nearly every rebase and amend leaves some, so
  counting them would keep nearly every clone. A commit worth keeping needs a branch, a tag or a stash.
- **Price:** more disk. Loose test output of a worker that said no DONE stays up to 48 hours, and a folder over the packing limit
  (1 GB) stays until a person or a worker looks at it.

**A finished worker's light folder goes by the same checks (w11705).** The portal's sweep of light agent folders
(`server/placeAgain.ts` `lightSweep`) counted 15 minutes from the folder's creation, looked at no switch, and looked for programs once,
before the rename. It now sends the workers of the folder with its delete, and the daemon asks what it asks for a closed worker's temp folder,
with the same functions (`machine/daemon.ts` `lightSweepChecks`):

- **30 minutes from the close** of its last worker (`closedSessionMinutes`), as the daemon saw it, and nothing written in it for as long. The clock is
  in memory: a daemon restart starts it again. Requests that other workers took over do not hold it.
- **`machines.cleanup.staleOutput` `dry-run`** deletes none; the portal's log says which stay for it. `off` stops only the
  passes over old output, for light folders as for temp folders, so the sweep goes on.
- **Loose files, files git ignores and unpushed work** keep it. This is stricter than for a temp folder: they do so after a DONE too, since the
  DONE promise is about the temp folder only. Output that a build or a test makes again does not. A worker that never said DONE also keeps what the closed-worker check
  keeps and the light folder's own check lets go: a loose log file, for one, is then asked about in a save-or-drop request.
- **A second look** right before the rename and again under the new name: a program in it, anything written since the look began, a worker that runs, starts,
  has a check-in or a message on its way, here or at the other daemon on the root, or a lost link to the portal. Any yes puts it back.
  Its name meanwhile ends in `.look`, which the trash pass never takes: a daemon that stops right then puts it back at its next start or pass.

What frees a light folder that was kept, so that none pile up:

| Kept because | Goes |
|---|---|
| its worker closed, or something was written, under 30 minutes ago; something uses it | the sweep asks again every 10 minutes (`LIGHT_WAITS_MS`), so within about 10 minutes of the wait's end. Nobody is told, and its worker keeps its place in it |
| the same for 6 hours (`LIGHT_WAITS_SAY_MS`): its worker's request is stalled, or a program nobody ends works in it | said once in the portal's report. It is still asked about every 10 minutes and goes once the request closes or the program ends; from then on `lightFolderCap` may retire it too, by its own checks. The 6 hours start again when its worker works in it again, or when the portal restarts |
| list-only (`dry-run`) | within about 10 minutes of the switch going back to `on`. Until then finished workers' folders do add up. A folder with a bare, nested or linked repository also says whether where they are would keep it (`lightFolderCap.placed`, docs/machines.md, w11526) |
| it holds unsaved work or files | one request is filed to save or drop them (`folderSaves`, w10896), and its DONE clears that state for the next sweep. With `folderSaves` off, a worker or a person clears it; it is asked about every 6 hours |
| part of it could not be read, or a remote did not answer | asked again after 1 or 6 hours |
| its look was cut short, or it could not be put back | put back at the daemon's next start or pass, then as above. Its number is not given out meanwhile |

`lightSweepLeft` decides, before any of this, whether workers that left the folder earlier hold it. Under `on` the daemon is told who they are: their open requests, check-ins and
queued messages do not hold it, a run of theirs does, and their 30 minutes count. `lightFolderCap` retires the folders of workers that still **wait**; one whose
workers are all finished it leaves to the sweep, so it cannot go round the 30 minutes or the switch, until the sweep has waited 6 hours for it. It has its own switch, and
`staleOutput` does not stop it. Light folders on disk never stop work: a computer over its limit still makes a folder for a new worker (docs/machines.md, w10659).
A person's delete goes by the older checks, and so does the sweep while the portal or the daemon is older than this rule.

**A worker that said DONE itself: its temp folder is erased, unpushed work in it too (w11194).** lothsahn (2026-12-25): "can we just
give the workers clear instructions that when they are done that the temp folder is going to be erased and everything they need saved
must be pushed to the branch?" Every worker's instructions say so (`server/agents.ts` DISK_HYGIENE), and `ff-leftovers list` and
`end`, which it runs before DONE, say it again. The portal then names the workers it holds for (`server/saidDone.ts` `mayErase`,
sent as `saidDone` with the resumable list), and the nightly and hourly passes take `ffa-<session>` whole about 30 minutes after its last change,
with no look at what git holds. All of this must be true, else the checks below decide as before:

- its process was started with that instruction (an older folder counts once its worker is started again with it);
- its last turn is the one that said DONE, over 30 minutes and less than 7 days ago; a report filed by merge on green is no such turn;
- every request it was on closed as done with its own DONE on it, one that was not refused, only quoted, or followed by a "still open" on it (`doubtDones`). One that was cancelled, rejected, moved to another worker, or closed by a person
  or the ledger clean-up without its DONE keeps the check, and so does a worker that crashed.

A folder still stays while another clone outside it borrows its objects, a worktree of it is elsewhere, a process uses it, or a
request or check-in waits for its session. Each is asked again once the folder is renamed, right before the delete, and a yes puts it
back; if its worker's start made the folder again, each entry goes back to its old place in it, or into `before-clean-up-<n>` there
when that place is taken. A copy that could not be put back (`ffa-<session>.ffclean-<n>`) is put back by the next pass while its worker or a clone that borrows from it needs it. The folder goes whole or
not at all: while anything in it was written in the last 30 minutes, all of it stays. Agent work folders (`agent-work`) keep
their check. A request reopened after the erase starts with an empty temp folder and what was pushed.

**The files of a stopped worker's clone go too (w10337).** On m3, 2026-12-24, seven stopped workers whose requests were open each held
a full FFU checkout (about 6.7 GB in all, w10893). Each clean-up pass now looks at the git clones in such folders
(`machine/pausedClones.ts`, every OS) and takes out the checked-out files, about 60% of an FFU clone; the git folder stays whole, with
every commit, branch, stash and setting. Git does it (`git sparse-checkout set`), and takes only tracked files that equal its
index: an edited, untracked or ignored file stays. A clone is left alone unless nothing of it was used for 6 hours (1 hour while the
disk is low), no process names the worker's folder or runs in it, no check-in is due within 30 minutes, 50 MB or more would go, and
it has no uncommitted change, operation under way, worktree or submodule. One the daemon would not put back as it was stays too: LFS
files left as pointers or not in the git folder, `lfs.fetchinclude` or `lfs.fetchexclude` set, any git filter but LFS (one that strips on commit leaves git with less than the file holds), a binary file whose attributes call it text and so lose its CR LF in git, a sparse checkout list of its own, or line endings the daemon's own git treats another way (one file of each kind is compared). The daemon puts the files back, with no network, before that
worker starts again (`restoreClones`); `FF-CLONE-FILES-REMOVED.md` in the clone names the way by hand: `git sparse-checkout disable`. When that fails, or takes over two minutes, the worker is told in its next tool result, since git status looks clean
without the files; a pass tries again for a running worker. daemon.json `pausedClonesMode`: `warn` logs
`clean-up: would remove the checked-out files of a stopped worker's clone …` with their size, `on` (the default) removes them, `off` does neither.

**A closed worker's unpushed clone is saved, then goes (w10337).** A clone in the temp folder of a worker whose requests all closed
stayed with no age limit when a commit or stash in it was on no remote; on m3 one held 3.95 GB for twelve edited files. Each pass now
takes those unused for 24 hours (6 while the disk is low) (`machine/closedCloneRescue.ts`, every OS): the edits,
untracked files, and the local branches and stashes the remote lacks are pushed to `rescue/move/closed-<session>-…` branches of the clone's own repository
with the daemon's vault GitHub token (w11633), by the rescue a moved worker gets, and only a push that landed whole lets the clone go. It stays when its
repository is not known to be private, when the push fails, when anything in it changed during the push, when only a tag, a note or a ref of its own holds a
commit, when it holds ignored files other than build folders (`target/`, `node_modules/` and the like, unless somebody saved a file in one, w11706; they are never pushed: one may be a secret), when a git filter other than LFS handles any of its files or git turns line endings in a binary one, when it holds LFS files and git-lfs does not run on the machine, when it is a shallow clone whose remote moved on (the push
fails), or when it has submodules, worktrees that stay, or another clone in the install folder that needs it.
A push GitHub refuses for good (a file over 100 MB, a `GH0xx` rule) keeps the clone, is said once and is not sent again until what the clone holds changes (`.git/ff-rescue-refused`; w11177, `machines.cleanup.staleOutput.rescueRefusals` `off` puts the retries back).
A linked worktree of a clone in the same worker's folder goes the same way, before the clone (w11194): its HEAD and its files are saved, then
its record leaves the clone, then it is deleted. The clone counts as used at that moment, so it goes about a day later. A worktree stays
when it is locked, has refs of its own or a git operation under way, or when it and its clone do not name each other. One inside its clone's own folder still keeps that clone.
The record of a worktree whose folder is gone (deleted with no `git worktree prune`) keeps no clone, unless it was outside that worker's folder or
holds something itself: staged changes, refs, a lock, an operation under way, or a commit on no remote.
Before the first push, every other checkout of that worker with work gets the mark below in its own git folder (inside the install folder only): the
push may put on the remote the very commits that kept its uncommitted edits. A staged version of a file that differs from the file keeps a checkout too.
Commits only the reflog names are not saved. Nothing goes while another checkout of that worker with work cannot have that mark first: its git folder goes with the clone (a worktree renamed by hand), is behind a link, or is another folder's. A clone whose push landed but that stayed is marked (`.git/ff-rescue-begun`), so the older rule keeps it and a later pass saves the rest. To get work back: `git fetch origin <rescue branch>`. A throwaway clone one of our tests left (w10985) is no work and goes with its folder: it has a remote, every remote is a path inside the same `ffa-…` folder with links followed, and every commit in it, stashes and reflogs included, is by a test's identity such as `t@t` (`server/cleanup.ts` `isTestsOwnClone`). A repository known by its config (`user.email = test@example.com`) or its folder name needs no remote, but the same commits (w10991): any commit by someone else keeps it. Clones and bare repositories in any of a clone's folders, ignored ones too, are judged as well, at any depth. One that git cannot read, a git stopped at its time limit, and a search that reaches 1,000,000 files and folders keep the clone. Unpushed work includes a commit only a linked worktree's detached HEAD names, whether or not that worktree's folder still exists, and submodules more than 4 levels down, which nobody looks at, keep the clone (w11008). Claude Code's own bare snapshots (`claude*/bash-edit-diff/<id>`, every commit by its `bash-edit-diff` identity) are no work. daemon.json `closedCloneRescueMode`: `warn`
logs `clean-up: would save to a rescue branch and remove …`, `on` (the default) does it, `off` does neither.

**Every such clone gets its turn (w11194).** The daemon keeps what it said of each clone, and when each had its turn, in
`closed-clone-judged.json` in its own folder (`machine/cloneLedger.ts`), so a restart goes on where the last pass was. The clone whose
last turn is longest ago goes first; a pass begins none after five minutes but always judges one, so with N clones due each is judged
within N passes. Its age is checked again when its turn comes. An unchanged clone is passed over for six hours, but not when a running process
named its folder: that is asked again each pass. Where GitHub did not say whether its repository is private it is three hours. This step's own marks in a clone are no change. "Unchanged" is the size and times of its refs, stashes, index, config,
excludes and top-level files, the same for the refs of a remote that is a folder on this computer, the clone that lives off it if there is one,
and the rules' own text. It misses an edit below the top level that touches no git file, what a network remote holds, a remote named by
`insteadOf` or an included config, a guard that let go of it, and what a local remote's own remotes hold: all are seen after the six hours. The log line of each pass counts why the clones judged so far stay (`why they stay: 54: another clone lives off it; …`), the ones unchanged since included. A kept verdict only passes a clone over; right before a delete everything is checked again, first the look for clones that borrow from it, which may take minutes, then the clone itself. Renamed for its delete, the clone is asked about once more: one that borrows from it by then, or an edit made meanwhile, gets it back under its own name. After a restart in between, it gets its name back, unless a clone was made from it under the new one, and is judged anew: nothing is deleted on a mark. One whose delete had begun keeps the new name, since half a clone is of no use to its worker; its work is on the rescue branch, and the log names what is left of it. A damaged file, or one
of another version, counts as empty. Each pass logs `clean-up: closed workers' unpushed clones: 69 found, 12 judged, …`.

**A folder that cannot be listed (w11194).** A clone in it might borrow another's git objects, so while there is one no folder with a
repository goes (w11049), and the log names it. The Python tests of a worker leave such folders in Windows temp folders, open to SYSTEM and the
administrators only. Right after any look for clones, a light folder's delete included, the daemon asks the file system to remove those it could not list, unchanged for an hour, of no running or resumable worker, inside the workers' temp folders
(`machine/shutFolders.ts`): they hold back light agent folders too. A dry run's look changes nothing. It removes only an empty folder and says so, and then no clone was in it. That a folder is no longer there proves
nothing: it may have been moved. The same goes for an empty locked folder in the `_work/_temp` of one of this install's FFU CI runners (`machine/ciTempFolders.ts`; LothLaptop, 2026-12-28: eight left by a CI
test held back every clone): only by the daemon that cleans this install, while `runnerTempMode` and `staleOutput` are on, unchanged for an hour and since before the job running now, never in the runner's own `_github_…` or `_runner_…` folders. One that holds something stays and goes on holding the others back: each is still judged, so the log says what else keeps it, but none
is removed, and those only it kept are judged again once every folder can be looked at.
So the daemon also gives its own account the right to read a locked folder that is not empty (lothsahn, 2026-12-25: "Yes, let it add read access to those
folders, only inside the worker install folder"), and the next look for clones goes into it. It adds the right to list and pass through a folder, or to read a file, for that account alone, for about a minute at a time, the next time a minute later or with the next look, until each folder a look met was asked about (`ShutRounds`), on the folder, the locked
folders in it and those of git's files that say whose objects a clone borrows. Only on temp folders whose real path is inside the install folder: in the workers'
temp folders, or under a folder named `tmp`, `temp`, `_temp`, `.pytest_cache` or `pytest-of-…`. Never where another account is the owner, where an entry denies
somebody something (a lock set on purpose; a folder merely open to nobody cannot be told from a test's), on a file with a second name, through a link, or on what the clean-up may not touch; the log names each folder it
was asked about, with how many were opened in it, and each that stays with the reason. This right is to read, not to delete. When a removal the clean-up already decided on is refused (EPERM or EACCES), it gives its own account full rights on what is
locked in that one folder and tries once more (`unlockDoomed`; lothsahn, 2026-12-25: "The harness should have full access"). The checks for unsaved work come first and do not change, the limits are the ones
above, and a locked file counts as well as a folder. One right is left out, to delete what is in a folder whatever its own list says: so an entry locked on purpose inside survives, and the folder with it. The log says how many were opened, and which stayed locked and why.
A locked file with a second name (`git clone` of a folder on the same disk makes git's objects so) shares its rights and its content with that name, which may be anywhere. So in a folder that is being deleted only the name in it goes:
the right to delete is there while the file is opened, and the old rights are put back before the name is removed. A file locked on purpose stays here too.
The temp folder of a closed worker that cannot be judged since a folder in it cannot be read is opened whole, git's commits and branch names too, and judged again in the same pass (`openWhole`): right to read alone, with the same limits, and once each until the daemon restarts, and never in a dry run. A repository with a pack, or a file that names commits, that still cannot be read stays: git calls such a commit missing, which is not "nothing unsaved". Off Windows the owner may always do this, and the removal does.
What a delete cut off halfway leaves of a repository (a `.git` with nothing but an `objects` folder, whose parts are locked) has no commit anything can name, so it does not keep the folder. Nothing on another disk, or mounted in the install folder, is changed. Windows needs a small helper for it (`machine/winShutFolder.cs`), since the ordinary delete asks for more
rights than the parent folder gives.
Two folders that are locked on purpose or by accident, and that only a program of ours fills, hold nothing back: `<root>/steam/home` (steamcmd's login, made by
FFBox's `ffsteam.py`) and `<root>/ffu-runners/<runner>/_work/_tool/ffu-ci/.postgres-<version>.unreadable.<id>/share` (files of a PostgreSQL archive that ffu's CI set aside).
They are known by that exact place (`NO_CLONE_IN`, `server/borrowers.ts`), never opened, given no rights and not removed; the look's log line names those it passed over. A
worktree a repository itself says is in one still keeps that repository, and none goes with a folder around it.
Provably non-git tool cache subtrees inside `<root>/cache` (`cache/slots/<slot>`, `cache/<tool>`, `cache-medium/<tool>`: npm `_cacache`/`_npx`, uv `archive-v*`/`wheels-v*`/`simple-v*`/`sdists-v*`/`builds-v*`/`environments-v*`/`interpreter-v*`, upm `db`/`npm`, `ms-playwright`, pip `http*`/`wheels`, nuget `packages`/`v3-cache`, cargo `registry/cache` and `registry/src`, `asset-store`, `sccache`, `ffu-shared/sccache`) are skipped by whole-root borrower walks (`isKnownCachePath`, `server/borrowers.ts`, w11840) so large slot caches do not cause the 1-minute fresh walk to time out; git-bearing cache paths (`uv/git-v*`, `upm/git*`, `cargo/git`, `cargo/registry/index`) and arbitrary folders in `cache/slots/<slot>` are still walked.

**A closed worker's throwaway test repositories are set aside, then go (w11265).** A repository a test made with `git init` has no
remote, so its commits are unpushed work by the rules above and it stayed for good. Each pass now looks at those in a closed worker's
temp folder that nothing wrote to for 24 hours (`machine/testReposAside.ts`, every OS). Test identities alone prove nothing (w10991:
a prototype under one was a worker's only copy), so its contents must be trivial as well: no remote; every commit and tag git stores
in it, on a branch, in a stash or lost, submodules' too, by an identity whose address reaches nobody (`t@x`, `t@example.com`,
`x@y.test`, and the three our own tests use at GitHub's, `TEST_ONLY`); every file in its history at most 256 bytes, 4 KB together; at most 50 commits; nothing in its git folder that git did
not write or does not list (a pack without its index), one line of `info/attributes` apart; every checked-out file, ignored ones included, already
one of those objects. A new file or an edit, a link, a lock, a git operation under way, a hook, another clone that needs it, a protected name (`Assets`, `.env`)
beside it or beside a folder it is in, a process that names the folder, and anything unreadable or late keep it. It is then moved whole, not deleted, to
`<root>/backups/closed-test-repos/<session>/r-…/repo`; `moved.json` beside it says where it was, and moving `repo` back there
restores every byte (one put back, moved or copied, is not taken again). A repository with git worktrees goes only together with them, as the folder that holds them all, when
everything in that folder passes the same checks and no protected name is in it at any depth; a worktree elsewhere keeps it, and a worker's temp folder itself is never moved so. After 30 days it is deleted if nothing in it changed, nothing was put beside it, and no clone or process needs it. A folder the daemon may not list could hold such a clone: repositories are moved all the same, for that can be undone, and none is deleted while there is one. The folder takes 200 MB at most: when full, repositories stay where they are. A pass starts at most 100 git calls, one per
git folder, does not ask again about a repository that has not changed, and tries one git failed on again a day later. daemon.json `testReposAsideMode`: `on` (the default)
moves them, `warn` (or a value it does not know) only logs `clean-up: would set aside …`, `off` does neither.

**What is left of a closed worker's temp folder is packed, then goes (w11194).** The rules above push a clone's work to rescue branches
and delete what is safe. What they cannot push stayed for good: a repository with no GitHub remote, submodules, a sparse checkout, a
clone whose lender is gone (28 folders on LothDesktop on 2026-12-26). When nothing wrote to such an `ffa-*` folder for 48 hours (24 while
the disk is low), a pass saves all of it as one archive, `<root>/backups/closed-temp/<folder>-<time>.tar.gz` (on a project's daemon with
`childFenceMode` `on`: `<root>/tmp-daemon/closed-temp/`, which no run can read; docs/multi-project.md 3.2), reads that back and compares
every file, looks at the folder again before and after its rename, and only then deletes it (`machine/closedTempPack.ts`, every OS).
**To get it back:** `tar -xzf <archive> -C <folder>`, where `<folder>` is the one it was in (`<root>/tmp` for most; the log line of its removal names it).
On Windows do it in Git Bash and write the archive as `/f/ffw/backups/...`, since tar takes `F:` for another computer. Not kept: file owners, access lists and extended attributes, hard links as such, Windows' extra streams, and where a junction to a folder that is gone led. A folder stays, with its reason in the log, when a process names it, its
worker was resumed, a clone outside borrows from it, it holds a worktree of a clone outside it, a clone in it borrows objects from one outside that is still there (the archive would not hold them), a live mount is
in it, something in it cannot be read, or it is over 1 GB. A pass cut off between the rename and the last look leaves `ff-pack-not-checked-yet` in the folder: the next pass gives it its name back
instead of deleting it. A worker that said DONE after being told that its folder is erased gets no archive, and an agent's work folder is never packed.
Archives have no age limit, for they may hold the only copy of something; at 5 GB together no more are made, folders stay and the log says so. daemon.json
`closedTempPackMode`: `on` (the default) does this, `warn` (or a value it does not know) only logs `would pack and remove …`, `off` does neither.
The folder of a worker this portal does not know is never packed, nor any while stale output is on dry-run (w11545).

**A finished worker's bulk goes too (w2223).** On 2026-10-26 LothDesktop's V: clean-up (w2219) freed 0 GB of a 60 GB
target: the four biggest folders, about 55 GB, belonged to finished work (w1909's before/after test folders, a w2135 pair
leg's copied Unity caches, a w2093 pair leg's checkout, w1851's revert clone), and the hold kept them whole while the
caches rule above saw none of it. A **finished** worker is one the hold alone keeps: stopped, no process names its folder,
in `resumable` but with no entry in `owners` (every request it was on closed; `machine/daemon.ts` `finishedSessionDirs`).
Its folder stays, but `installLeftovers.ts` `finishedBulkIn` takes its rebuildable bulk on the caches' clock (no write in
the folder for 24 h, or for 15 minutes while free space is below the soft threshold, and then the whole Library too):

- every cache above;
- a git clone, checkout or worktree with nothing on no remote (`localWorkWhy`), whose git-ignored evidence is all published,
  taken whole (a reopened worker clones again). A folder a build downloads into the checkout is not evidence while its
  marker is there (`FETCHED_FOLDERS`: `Tools/AgentKit` with `VERSION`, the pinned kit the game's `AgentKitFetch.cs` unpacks
  before a player build; w3434: its 28 `.md` files kept about nine finished workers' 18 GB clones on BEAST for a person);
- a copy of a Unity Library outside its project (two or more of ArtifactDB, SourceAssetDB, Artifacts, Bee,
  ScriptAssemblies, PackageCache, BurstCache, BuildCache, ShaderCache, PlayerDataCache, il2cpp_cache in it);
- test output: a folder holding no repo, no Unity project and no unpublished evidence, taken whole; a loose file of 1 MiB
  or more that is not evidence.

It keeps: **evidence published nowhere else** (images, clips, `.md`, `.pdf`, `.html`, `.zip`; the daemon records each file
`publish_review` and `publish_attachment` sent, by path, size and mtime, in `<appDir>/published.jsonl`,
`server/published.ts`, and a file still those bytes counts as published), **a repo with work on no remote** (listed for a
person), a Unity project's own files, the `claude*` task folders and the `Inbox`. Open requests' and live workers' folders
are not looked at. Why a day, and minutes when low: a reopen mostly comes within minutes or hours (w1575 was reopened the
same minute), so a day keeps that case whole; after it a reopened worker re-clones or rebuilds in minutes, while a full
disk stalls every worker on the machine. What cannot be rebuilt (unpushed commits, unpublished evidence) waits for the
hold to end, as before. `ff-leftovers folders` lists the same bulk as DELETE rows inside the kept folder (kind
`session-bulk`, on the facts' `low`), and `ff-leftovers check` agrees.

**A held worker's capture frames go too, and player slots are judged by their leases (w2796).** On 2026-11-01
LothDesktop's clean-up (w2795) reached about 24 GB free of a 30 GB goal. The reopen hold still kept finished workers'
per-run folders whole: ffa-f6caa21c's `tour*` (about 29 GB), ffa-8802c424's `audit-*` and `w2485-*` (audit-after-171748
alone 5.6 GB) and ffa-631ef092's `before-`/`after-client` and `-sp` (about 8.6 GB). Measured there, almost all of it was
frame dumps: folders of 416 to 5,450 JPGs each (`clip-medium`, `resize-1920/clip-reopen`, `frames-host`), every frame
counted as unpublished evidence. `installLeftovers.ts` `frameFolder` now calls a folder of `FRAME_MIN_IMAGES` (100) or more
images, holding nothing else that is evidence (sidecars such as an ffmpeg list, a CSV or a log may sit beside them), a
capture's frames: `finishedBulkIn` takes it, and a per-run folder holding only frames and test output goes whole. The
stills, clips and notes beside them stay until published or the hold ends. The clock is w2223's, for the reason given
there: no write in the folder for 24 h (a reopen mostly comes within minutes or hours), 15 minutes while the disk is low.
100 because the smallest frame folder measured held 416 images and a set of stills 7 to 12.

`ff-leftovers check` called every `<root>/players/slotN-M` "not a place with an owner in the ledger", so w2795's worker read
the lease files by hand to find nine free slots (about 17 GB). `cleanupFolders.ts` `judgePlayerSlot` now judges a slot by
its own leases as `player_slots.py` `Pool._live` does (`ownLeftovers.ts` `leaseLive`: a local lease while its pid lives, a
remote one by its age, none older than 12 h): leased is KEEP, and so are a slot whose `slot.json` says `filling` (the pool
copies the build before it writes the lease) and a slot a running process plays from (a game nobody leased, a person's,
w1894). Otherwise it is DELETE: the next launch fills it again. `ff-leftovers folders` lists every slot under
`<root>/players`. The daemon's own sweep (`planPlayerSlots`) still waits 24 h untouched, so a slot is reused while its build
is current; a clean-up worker may take it sooner. A slot's files are hard links to its build while that build exists, so
deleting a slot frees only what it alone holds.

### Install-folder leftovers (w899)

On 2026-10-10 LothDesktop's D: fell from 104 GB to 60 GB free while the clean-up kept most of the cause as "not
attributable": w876 (the disk clean-up that day) removed it by hand. The biggest item was one Claude task `.output`
file of 99.6 GB, written for a day by a leftover `python -` whose heredoc was lost in an `eval`, so Python opened its
interactive console and looped on `WinError 123`; deleting the file freed nothing until the process ended. Lothsahn
(2026-10-10): "in general we should only be clearing data in the install folder for the worker". The rules in
`server/installLeftovers.ts` (wired as the daemon's stale-output plan, merged with `planStaleOutput`'s in
`machine/daemon.ts`) take these, only inside the worker root (`cfg.root`; a machine without one takes nothing), on the
stale-output schedule (daily, and in every pass while free space is low, asked for, or a dry run). Since w1575 the daily
pass is a nightly one: due a day after the last as before, or already between 01:00 and 05:59 of the daemon machine's
local time once 12 h have passed, so it moves to the night and stays there (`staleDue`, `NIGHT_HOURS`; lothsahn: "have
the daemon do a nightly cleanup for anything the worker missed"):

| What | Where | Goes when |
|---|---|---|
| per-commit builds | each sandbox's `.nightly-builds/cache/*` and `Builds/cache/*` | beyond the newest 2 (by last activity), once idle 6 h; `ff-leftovers` judges each build by the same rule (w11372) |
| benchmark builds, captures | `Builds/bench*`; `.nightly-builds/clips`, `shots` | untouched 2 / 3 days |
| the nightly lab | `<root>/nightly`: `builds/*` beyond the newest 2, `runs/*` but the newest, `rehearsals/*`, `logs/*` | idle 6 h / 3 days / 2 days / 3 days |
| the timed runner's folders (w3502) | `<root>/timing/builds/*` (the builds a timed run lays out) and, **only while free space is below the soft threshold**, `<root>/timing/cache/*` (its build pieces; machine/timedRunner.ts trims them to 8 GB after a run). `timing/runs` stays (the runner keeps 10). `timing/projects/<project>` is a project's daemon's own such folder on a shared worker root (w11576): it trims it itself, and this clean-up only reports it as kept. Only while no bench ticket with reason `timing` (or `timed_run`) is held or waiting in `<root>/tmp/bench.queue` with its helper alive, and the daemon's TimedRunner is not busy (`timingHeld`); otherwise a low pass logs them as `kept` with the ticket. On LothDesktop on 2026-11-07 they held 8.9 + 3.6 GB of a V: at 14.2 GB free, freed by hand (w3482). The next run fetches or lays them out again | builds untouched 24 h (`timingBuildHours`), or 15 min (`lowCacheSettleMinutes`) in a low pass; cache pieces untouched 15 min in a low pass. Rules `timing-build`, `timing-cache` |
| FFU runners' job folders (w3502) | `<root>/ffu-runners/<runner>/_work/*` but `_tool` and `_actions` (the `actions-work` rule of server/cleanup.ts matches only `actions-runner*` under home or a drive root, and has no job check). Only while that runner runs no job (`runnerJobWhy`): no Runner.Worker of it, no process run from its `_work`, and its listener's `_diag` log does not say it was just handed a job (machine/benchRunners.ts `holdsJob`, the check that pauses the runners for timed runs); an unreadable process list keeps every runner. A CI checkout's repo does not keep it (the job recreates it). The next job rebuilds its cargo target cold. `ff-leftovers check` and `folders` judge a job folder the same way at the 15 min settle, so a low-disk clean-up can take an idle runner's between two passes (w5235, `judgeRunnerWorkPath`) | untouched 14 days (`runnerWorkDays`), or 15 min in a low pass; `machine_cleanup`'s asked pass is a low one, so it takes the folder at once on a disk that is not low (w5929: a fenced Windows worker cannot delete it, and on a disk clean-up request of its machine runs `machine_cleanup` itself). Rule `ffu-runner-work` |
| FFU runners' cargo targets (w6291, **off** by default; switched per machine, w8741) | `<root>/ffu-runners/<runner>/_work/<entry>/target` and `_work/<entry>/<child>/target` (CI's checkout is `_work/ffu/ffu/target`). A busy runner is never idle 14 days, so before w6291 its target had no cap until a low pass took the whole job folder (ffu-lothdesktop-1's target: 19.2 GB on disk, 2026-11-27, measured; 8.4 GB of it debug `.pdb` files). Same job check as the row above, re-checked just before removal (`runnerBusyNow`), and in a low pass only as w8507's prune (below the critical line that pass keeps the whole-folder rule above). Never through a link or junction (review w6301 of #1427, which made the removal delete outside the install folder): `linkOnPath` refuses a target whose real path is not the install folder's real path plus the same relative path, or that has a link or junction anywhere under it (each folder's real path is compared, since lstat calls a Low-made junction a plain folder, w5915). `runnerTargetLinksNow` runs the same check again right before the removal, over the whole target or each member. The stale-unit mark and sweep of the ffu slots (`server/cargoGraphSweep.ts`): units no workspace build of the last `runnerTargetKeepHours` uses, the window narrowing (24, 6, 1, 0.25 h) only while over `runnerTargetCapGB`, then the whole target once still over the cap and nothing in it was written for 15 min. Measured on that target: 48 h frees 0 GB (2049 of 2049 units live), 6 h 0.5 GB, 1 h 4.5 GB; so today's warm CI target is all live, and the cap is a backstop against variant growth | 48 h (`runnerTargetKeepHours`), cap 24 GB (`runnerTargetCapGB`; above the 19 GB a warm target holds, so a warm target stays warm). Mode `runnerTargetMode`, default `off` since 2026-11-28 (lothsahn: "Drop FF Factory's sweep; the CI's own cap is enough."): ffu's `tools/ci-runners/keep_target.sh` already trims the runner's target at every job's end (units unused 3 days, a 20 GB cap, `cargo clean` under 30 GB free), and in warn this rule listed nothing on LothDesktop, since CI makes `target/` before cargo does, so it has no `CACHEDIR.TAG` and `isCargoTarget` skips it. `warn` lists `warn-only (runnerTargetMode warn, w6291): would take …` and removes nothing, and the stale step counts misses (units it would have swept that a later build used again) in `<daemon dir>/ffu-runner-sweep-warn.json`. `on` (rule `ffu-runner-target`) comes per machine after the warn period measures zero misses, with a daemon.json switch back to `warn` as its recovery. w8741: daemon.json `runnerTargetMode` reaches the plan (`runnerFirstSettings`; before w8741 no daemon read it, so `off` ran whatever daemon.json said), the daemon's start line says it (`idle FFU runners' cargo targets between jobs …: warn (daemon.json runnerTargetMode)`), and `ops_worker machine_update runner_target_cap off|warn|on` sets it on one machine (`worker.ts update --runner-target-cap`, install.sh `--runner-target-cap`, install.ps1 `-RunnerTargetCap`), at the daemon's next start. A runner's target counts as cargo's by `CACHEDIR.TAG` or, for this rule only, by cargo's `.rustc_info.json` at its top (`isRunnerCargoTarget`), since keep_target.sh's `mkdir -p target` after a `cargo clean` leaves a target cargo never tags again; before w8825 the low pass's prune (w8507) still needed the tag. w8825: no real runner's target has the tag (read on biscuit and LothDesktop, 2026-12-07), so the low prune of w8507 reached none of them and a low pass above the critical line freed nothing from an idle runner. In a low pass a target known only by `.rustc_info.json` now goes by the same `runnerTargetMode`: `off` skips it (as before), `warn` lists `warn-only (runnerTargetMode warn, w8825): the low prune would take …`, `on` prunes its stale units; a tagged target is pruned as before, whatever the mode. The between-jobs rule stays in the daily stale step: CI's own keep_target.sh leaves a target under 20 GB at each job's end, under this rule's 24 GB cap, so an hourly run would find the same nothing (LothDesktop 2.8 and 11 GB, no unit older than 48 h). w9569 (2026-12-17): `runnerTargetMode` stays `off` by default and `warn` on LothDesktop for two reasons — lothsahn's 2026-11-28 decision that CI's `keep_target.sh` is the cap, and LothDesktop's 2026-12-17 06:30Z low pass measuring only 0.0 GB (34 entries) stale out of 12.3 GB in `ffu-lothdesktop-2`'s target (645 of 658 units live even at the 1 h low-prune window). Flipping one machine to `on` remains a per-machine `ops_worker machine_update runner_target_cap on` decision after zero misses in `ffu-runner-sweep-warn.json`. |
| The shared player cache (w5235) | `<root>/player-cache/<40 hex>-<os>[-burstN]`, the game repo's `scripts/nightly/player_cache.py` entries (it evicts to 8 entries or 24 GB after each build). The daemon's pass and `ff-leftovers folders`, `check` and `remove` ask one rule (`server/playerCacheRule.ts`, w11176); the tool says DELETE only where the pass takes it (daemon.json `playerCacheMode` "on", the default everywhere except `m5` since w11366; "warn", the default on `m5` under Ben's hold and the way back, only lists; "off"). Kept: a running process naming the entry or its commit (a build holding its lock), a live pin (`<entry>.pins/<pid>`), a `last-used` under 60 min old, no ready manifest within 6 h, a program or working folder in it (a player started by a relative path), a player slot filled from it that a lease, fill or process holds, a worker that built or used it (`cache.log` `built-ok`/`hit` lines) and still runs or has a request not closed, the 3 ready players used last until unused for 72 h, and any other until unused for 24 h (60 min when the disk is low). Measured on LothDesktop, 2026-11-17 to 12-24: all 98 cache hits came within 0.9 h of that player's last use, 97 on one of the 2 used last and 1 on the third. Filling a player slot from an entry counts as a use. The cache folder itself is never removed whole | the daemon's stale step under `playerCacheMode` "on" (daily, on a low disk or when asked; switched per machine with `ops_worker machine_update player_cache off|warn|on`, `worker.ts update --player-cache`, `install.sh --player-cache`, `install.ps1 -PlayerCache`, w11366), or a clean-up worker's `ff-leftovers remove` |
| The small leavings (w11175) | What no other rule judged, `server/smallLeavings.ts`, in the daemon's pass on every computer; daemon.json `smallLeavingsMode`: "on" (the default everywhere except `m5` since w11366) takes them, "warn" (the default on `m5` under Ben's hold and the way back) lists each, "off" does not look (switched per machine with `ops_worker machine_update small_leavings off|warn|on`, `worker.ts update --small-leavings`, `install.sh --small-leavings`, `install.ps1 -SmallLeavings`, w11366). The homes of a sandbox that no longer exists (`claude/ff-slots`, `home/workers`, `home/editors`: `slotN`, `sbN`; a light folder's are `machine/slotLeavings.ts`'s), 24 h untouched; a link goes as a link and is never followed; a home that holds a file of somebody's (sessions, plans, skills, `CLAUDE.md`, a `.config` file, a saved game, a patch) is kept and listed. `tmp/<sandbox>` and `tmp/editor-<sandbox>` of a gone one, 7 days; `tmp/wNNN-*` once the ledger says every request it names is closed, 7 days; one with a patch, a diff or a saved game in it is kept and listed. `tools-medium/slot-plugins/<gone slot>.replaced`, 24 h. `tools/<tool>.old-*.ffclean-*`, 1 h. `player-cache/<entry>.lock` with no entry, 24 h. Empty `sccache-sock/<tag>` of an ended session, 24 h. `timing/runs/tr_*`, 7 days, never during a timed run and only once the portal says it holds that run's results (`timedSent` in its welcome); one it does not name is kept and listed. Beside a project's daemon on the same root the main one judges them, and only while the other says in its shared-root facts that it plays no timed run (`timedRun`, machine/sharedRoot.ts); while they are not judged, `timing/runs` is listed with the reason. What an interrupted removal left in these places (`<name>.ffclean-<n>`), 1 h. After its rename each is judged once more by its name, so a sandbox made again meanwhile gets its folder back. A light folder's player slot (`players/agentN-P`) goes by the player slots' own rule, and `ff-leftovers` says so once the mode is on. `tools/low` copies that were in use when the last copy was made are tried again every 10 minutes (`LowCopies.retryOld`). A sandbox counts as existing while its record, its folder in the sandbox root, a running, starting or resumable worker, or a rename under way names it. Kept: all of it when an entry's parent folder leads out of the root, a child daemon owns the sandboxes (but for `timing/runs`, above), or the sandboxes, sessions, requests or processes it is judged by cannot be read; anything a program runs from; a git repository with work saved nowhere else. |
| ffu slots' cargo targets (w3764) | `<root>/ffu-sandboxes/slot<N>/target`, the warm targets `ffu-slot` leases ([ffu-sandboxes.md](ffu-sandboxes.md)); never a slot's checkout or the shared `repo`. Kept while cargo builds in it (`cargoTargetBusy`: a cargo, rustc or linker process naming the target or in the checkout's tree, a write within the settle time); anything running from the slot keeps it whole (`runsFromDir`, w6240: a command line naming the target or slot, an executable in the target, a working folder in the slot, read by `server/procPlaces.ts`; unreadable processes keep it), and the sweep roots the newest test binary and bin of each name in `deps/` however old (w6240). The whole target of a slot no running or resumable worker holds and nothing runs from, untouched `ffuSlotIdleDays` (7); on every pass the stale units no workspace build within `ffuSlotKeepHours` (48) uses and superseded `.rcgu.o` files (`server/cargoGraphSweep.ts`, w4258, one item with `members`), the window narrowing to 24/6/1 h over `ffuSlotTargetCapGB` (16 GB) or on a low pass; still over the cap, `debug/incremental`, and the whole target only when unheld and nothing runs from it; a low pass takes unheld slots' targets whole and held ones' `debug/incremental`. A worker holding a slot gets cap 0 on its temp-folder cargo targets (`capCargo`, w4258). `ff-leftovers check` and `folders` judge a slot's target, and a stray `slot<N>/ffu/target` with cargo's `CACHEDIR.TAG`, the same way (w4422, `judgeFfuSlotPath`) | rule `ffu-slot-target` (`cargo-target-cap` for the temp targets) |
| ParrelSync clones, extra slot targets, a release lane's builds (w9542) | `<sandbox>_clone_<n>` beside a sandbox (ParrelSync's `.clone` marker; `judgeParrelClonePath`): DELETE whole once its Library was not written for 7 days (`PARREL_CLONE_IDLE_DAYS`), no Unity process names it, no process works in it, and no `Temp/UnityLockfile` with a Temp written within those days (a killed editor leaves the lock); while a worker is in the sandbox only its `Library` is DELETE. `<root>/ffu-sandboxes/slot<N>/<name>` with cargo's `CACHEDIR.TAG`, other than `target/` and `ffu/` (a worker's own `CARGO_TARGET_DIR`, such as m5's `target-mine`): DELETE once nothing in it was written for `idleCacheHours` (24 h) and no running process names the slot, whoever holds it. `<sandbox>/cicd/builds/*` and `<sandbox>/cicd/build-*.log` (a local release lane's players): DELETE once nothing in them was written for 7 days (`CICD_BUILD_DAYS`) and no process names them; the lane's `.vdf` files, `release-lane.json` and `release-notes` stay. The per-agent slot caches (`<root>/cache/slots`) are one KEEP row: APFS clones of the seeds, so du overstates them (m5 2026-12-17: 53 caches, du 134 GB, 1.08 GB private by APFS's count); `ff-leftovers folders --cache-cost` measures both (minutes) | a clean-up worker's `ff-leftovers remove` only |
| stale scratch | `<root>/scratch/*` | untouched 3 days and no open request (ledger context) named in it |
| stopped sessions' temp | `<temp root>/ffa-<session>` | the session is not live (the guard's inUse) nor resumable (which since w1575 includes a request closed less than 7 days ago: see below), untouched 2 h. One that cannot go whole is taken entry by entry, three levels down, never inside a repo (w1575): a clone with unpushed work stays and is listed (w11008: at any depth, in `node_modules` and `Library` too, bare repositories included; a folder whose search could not finish stays; w11050: a remote that is a folder on this computer is asked now what its refs hold, its old tracking refs prove nothing, and neither do those of a remote no longer in the config; a commit under a ref of any name keeps its clone unless a remote has it), what changed in the last 2 h stays, the rest goes; a folder of more than 200,000 entries is judged by its entries (beast's 139 GB folder of 12 game clones answered "changed recently" and was kept, unlisted, for days). Test fixture repos do not hold anything back: `ffbox-test-*`, `ffsb-e2e-*` (`e2e/server.ts`), the game repo's `build-player-restore-*`, `w<N>-lostlines-*`, `w<N>-lines-*` (Windows leaves those half deleted: `rmtree(ignore_errors=True)` skips git's read-only objects) |
| old player builds | any folder under `<temp root>/ffa-<session>`, six levels down (w1813: an urgent release's Mac player sits at `urgent-<v>/workers/osx-<edition>/release/player/finalfactory.app`), holding `UnityPlayer.dll`/`.so` (or an `.app` with `UnityPlayer.dylib`), **live and resumed sessions too** | beyond that session's newest 2, untouched 6 h, and no process names it (w1575: 24 builds of about 2 GB in LothDesktop's open requests' folders). The item carries `inSession`, so the last check before removal lifts that one folder's inUse/resumable guard for it alone |
| idle sessions' caches (w1719, w1813) | inside `<temp root>/ffa-<session>` of a session that is **not live** (the guard's inUse), named by **no process**, and with **nothing written in the folder for 24 h** (`idleCacheHours`), resumed sessions' folders too. The last write (`newestWrite`) walks the folder up to 1,000,000 entries; inside a cache, a `Library` or `node_modules` it sees only the top and direct entries, and it skips a repo's `.git/objects` (w1813: w1719 walked every entry up to 200,000 and counted a bigger folder as active, so a folder of game clones kept its caches for good). **While free space is below the soft threshold** (a low-space pass, or one a person asked for: machine_cleanup) the wait is **15 min** (`lowCacheSettleMinutes`, a detached writer's grace), and a project's whole `Library` waits for the 24 h: before that only its build caches go (`Library/Bee`, `BuildCache`, `BurstCache`, `ShaderCache`, `PlayerDataCache`, `il2cpp_cache`; `Artifacts`, the costly import, stays). Found by what they hold, six levels down: a player build (as above), a release stage's tar of one (`*.tar` whose headers name `UnityPlayer.dll`/`.so`/`.dylib`: urgent_release.py's `stage/<target>/release.<edition>.tar`, six of about 2 GB per release), a Unity project's `Library`, `Temp`, `obj` and `Logs` (beside `ProjectSettings/ProjectVersion.txt`, not while `Temp/UnityLockfile` exists and a process names the project, or the process list is unknown: a lockfile no process names was left by a crashed editor), `node_modules` beside a `package.json`, a Unity Profiler capture (`*.raw` starting `PD3U`) with a `.csv` or `.txt` beside it written after it (its digest; the game repo's `scripts/bench/capture_raw.sh` deletes its own capture once digested), and a `frames` folder of only images beside a clip (`.mp4`, `.mkv`, `.webm`, `.mov`), and a Rust build folder cargo tagged (`CACHEDIR.TAG` with cargo's signature: the ffu-build-test skill's `$TMPDIR/ffu-target`, 15.4 GB in one worker on LothDesktop on 2026-11-07, rebuilt in about 1 min 40 s; w3330) | at once. Nothing git holds: an item inside a repo's work tree only when git ignores it (`git check-ignore`), never one holding a repo. Clips, stills, logs, reports, saves, clones and the folder itself stay; the never-delete guard still applies (a folder named `*audit*` keeps its builds). The item carries `inSession`, like an old build. Lothsahn: "delete caches after 24 hours of inactivity for that test folder"; on biscuit on 2026-10-22 a dry run of it took 64.2 GB from 6 of 44 folders (128 digested captures, 6 player builds, 3 `node_modules`, 2 Libraries). Ben (w1813): "This applies on low disk at once, and otherwise after a shorter age than the 7-day folder keep". The age stays 24 h, measured on beast on 2026-10-23 (89 worker folders, a plan only): 24 h takes 2.7 GB more than w1719 already took, 12 h 41.4 GB, 6 h 52.6 GB, and the low-disk rule 70.5 GB (32.4 GB player builds, 14.4 GB digested captures, 12.2 GB release tars, 7.4 GB Library build caches, 4.1 GB `node_modules`). A shorter age frees disk only on a machine above its soft threshold, which needs none, so lothsahn's 24 h holds. A low pass (and a dry run) logs each folder whose rebuildable caches it kept, 256 MiB or more, as a `kept` line with their size and the check that kept them: its worker runs, a process names it (pid and command), more entries than the activity check reads, a folder it cannot read, the newest write (how long ago, and the file), or the guard or git holding one cache (`hold`, w1813: on LothDesktop on 2026-10-23 the first low pass left ffa-5ab25636 and ffa-409f9363 whole and the log said nothing about why) |
| a running or blocked worker's idle cargo target (w3396) | **only while free space is below the soft threshold**: a Rust build folder cargo tagged (`CACHEDIR.TAG`, as above) inside the temp folder of a session that is live or that a process names, when `cargoTargetBusy` finds no reason to keep it: no process names the target (a test binary run from it, a `rustc --out-dir` into it), no cargo, rustc, linker or build script runs in the worker's process tree (any process naming the session and its descendants), and nothing in the target's top three levels (`debug/deps`, `debug/build`, `debug/incremental` and the files above them) was written within `lowCacheSettleMinutes` (15 min). An unreadable process list keeps it. Ben (w3396): "While the disk is low, treat a blocked or idle worker's ffu-target as rebuildable once nothing has written to it for 15 minutes. Never touch a target that a running cargo or rustc process is using." The removal renames first, and on Windows a rename fails while a file inside is open, a second guard. The worker's next build rebuilds it (about 3 to 5 min clean on BEAST, measured) | at once, rule `live-session-cargo-target`; the item carries `inSession`. Its other caches still wait for the worker to stop. A low pass logs a kept target with the reason (`its worker runs a build (pid ...)`, `written 2 min ago (...)`) |
| a worker's cargo target over the size cap (w3426) | **on every pass, whatever the free space**: a Rust build folder cargo tagged inside any worker's temp folder (running, blocked or stopped) that holds more than `cargoTargetCapGB` (8 GB), when `cargoTargetBusy` finds no reason to keep it (the same checks as the row above, with `lowCacheSettleMinutes` or 15 min when that is 0). No process list: kept. Cargo never deletes what an older build left: on BEAST on 2026-11-07 one FFU worker's `ffu/target` held 23.6 GB (13.8 GB in `debug/deps`, up to 34 copies of `ffu_server`; 5.9 GB in `debug/incremental`) while fresh ones held 3.3 to 3.6 GB, and F: with 73 GB free never reached the low pass. What goes was chosen by measuring a rebuild after an edit to ffu-sim on BEAST: 30 s with the target whole, 52 s without `debug/incremental`, 173 s without `debug/deps` and incremental, 215 s without `debug` (clean: 213 s, 5.8 GB). So only `debug/incremental` goes when that brings the target under the cap, otherwise the whole target. 8 GB is about 1.4 times a fresh target, so three FFU workers stay near the 20 GB w3396 set for them | at once, rule `cargo-target-cap`; the item carries `inSession` |
| a worker's Unity Library copies over the size cap (w3674) | **on every pass, whatever the free space** (the low pass and the `cargo-cap` scope too): the `Library` folders of the Unity projects (`ProjectSettings/ProjectVersion.txt`, as the idle caches find them) inside any worker's temp folder (running, blocked or stopped), when together they hold more than `libraryCopyCapGB` (40 GB; 0: never). Whole `Library` folders go oldest first (the newest write in a Library's top three levels) until the sum is under the cap. One stays, and is reported kept, when any process names the project folder (an open editor, `-projectPath`, `build_player.sh`; no process list: all stay), when anything in its Library's top levels was written within `lowCacheSettleMinutes` (15 min when that is 0), or when the guard or git holds it (a clone's git-ignored Library is allowed). Never a sandbox's own Library. On BEAST on 2026-11-08 one running worker ran `scratch_clone.sh --library` four times in 50 minutes, each copy a whole 33.9 GB Library (slot3's), used only the newest, and F: went from about 99 GB free to 0; the low pass never takes a running worker's Library. 40 GB lets one warm copy stay and not a second | at once, rule `library-copy-cap`; the item carries `inSession` |
| finished workers' bulk (w2223) | inside `<temp root>/ffa-<session>` of a **finished** worker (not live, named by no process, resumable but owned by no request that has not closed) | clones with nothing on no remote and no unpublished ignored evidence, Library copies, test output folders and loose files of 1 MiB or more that are not evidence, with the caches above; once nothing in the folder was written for 24 h, or 15 min while disk is low. Evidence published nowhere else and repos with work stay (the latter listed); of a worker that did not say DONE itself, so does every loose or git-ignored file no tool makes again (w11679). Rule `finished-session-bulk` |
| runaway task output | `<ffa>/claude…/<project>/<session>/tasks/*.output` past 2 GB | a stopped session's: the file goes **and the processes naming that session's folder (and their children) are ended first**, `taskkill /T /F` or SIGKILL (`machine/hostWatch.ts` `killTree`), logged. A live session's is only **listed** |

`StalePlan.strays` carries the processes; `cleanupPass` ends them just before the items go, never in a dry run, and the
rest of the pass is unchanged (the guard, the rename, the log). The defaults are `INSTALL_LEFTOVER_DEFAULTS`
(`keepBuilds`, `buildUntouchedHours`, `benchDays`, `captureDays`, `nightlyRunDays`, `rehearsalDays`,
`sessionTempHours`, `scratchDays`, `outputCapGB`, `idleCacheHours`, `lowCacheSettleMinutes`, `cargoTargetCapGB`, `libraryCopyCapGB`, `timingBuildHours`, `runnerWorkDays`); the portal does not send them yet. Never looked into: `Library`,
`Assets`, `ProjectSettings`, `Packages`, `Inbox`, `.git`, the sandbox folders themselves, the nightly lab's scripts and
`state`, anything outside the root. A worktree with uncommitted work is never a candidate (only the named children above
are). Tests: `server/installLeftovers.test.ts`, laid out from the recorded listing
`server/fixtures/lothdesktop-2026-10-10.json` (what each rule takes and keeps, the strays named from the real
command lines, a dry run and a real pass). The `python -` itself is guarded at the harness (the ff-agents lesson
`python-dash-heredoc.md`: a Bash command must not feed `python -` through `eval`/a heredoc that can be lost), the daemon
is the backstop that frees the space.

### Workers do not clean up: the harness does (w913)

Lothsahn (2026-10-10): "Random clean up commands take a lot of approvals. Is there some way we can build what those cleanup
commands are doing into the harness (like we have for trimming the Burst Cache) so that they run every time a worker is
done, and stop asking the workers to do cleanup and need approvals?"

**Measured (beast, 2026-10-03 to 2026-10-10, the 711 local transcripts; a regex over the Bash and PowerShell commands, so a
count of clean-up statements run, not of prompts: the portal's permission events, which `scripts/cleanup-approvals.ts` counts,
are not on beast).** 1351 delete statements in 8 days (127 to 200 a day). By kind: the session's `$TMPDIR` or `/tmp` 388 (100
sessions); other recursive `rm` 263; single files in the repo 325; sandbox scratch folders 86; captures, screenshots and clips
79; save copies in the game's saves folder 61 (38 sessions); `player_slots.py prune` 57 (43 sessions); temp builds 42;
`git worktree remove` 32. Claude Code asks about `rm -rf`, a wildcard or a path outside the working folder even in the
portal's bypass mode (the session's `canUseTool` is called), so the `$TMPDIR` and scratch deletes are the ones that reached a
person: `rm -rf $TMPDIR/ff-factory $TMPDIR/ffbox $TMPDIR/*.log $TMPDIR/*.out /tmp/ffb-w901` (w901), `rm -rf $TMPDIR/ff
$TMPDIR/*.txt $TMPDIR/t.ts $TMPDIR/body.md` (w907, approved twice by Ben). On disk now (beast `F:\ffw\tmp`, `du`): 16 `ffa-*`
folders, 21 GB, the biggest 8.8, 5.3 and 3.5 GB (builds, logs, clones of closed sessions).

**What runs, and when**

| What | Where | When | Why then |
|---|---|---|---|
| everything in the worker's temp folder but git clones | `<install>/tmp/ffa-<session>` | `graceMin` (10 min) after the session's process ended AND no request waits for it (closed, or with another worker; since w1097, below: a wait for CI or a person, a stop or a pause keeps it) (`SessionSweeper`, `server/sessionSweep.ts`, a look every 30 s) | then the worker is done; the grace lets a worker that is resumed at once keep its files |
| the git clones there | same | `cloneKeepHours` (6 h) after it was done, unless a clone holds work no remote has (uncommitted, or commits on no remote: listed, kept) | a wait for CI is minutes to hours and a red check needs the clone again |
| the sandbox's own build and capture output | `<sandbox>/.nightly-builds/cache/*` and `Builds/cache/*` beyond the newest 1, `Builds/bench*`, `.nightly-builds/clips`, `shots` | when the sandbox is released, in the same `cleanup` state as the Library trim (w898; `releaseSweep` in `machine/sandboxes.ts`, limits `RELEASE_SETTINGS` in `server/installLeftovers.ts`: nothing changed in it for 15 min) | the last worker is gone and its editor down; a detached build still writing keeps its folder |
| old per-commit builds, nightly runs and rehearsals, stale scratch, runaway task output | as w899 above | the daily pass and below the soft threshold | the backstop for sessions the daemon never saw end |
| player slots nobody holds, pushed agent worktrees | as w626 above | below the soft threshold | unchanged |

**Never**: outside the install folder (the plan is inside `root`, and every item still goes through `neverDelete` and the
guard); a live session's folder; a folder a running process names (a build the worker left running: the whole sweep waits,
`mentions`); an entry changed in the last 2 minutes; Git Bash's `/tmp` (the guard's `inUse`); a clone with work nothing else
has; Library, Assets, `.git`, Inbox, the nightly lab's scripts. A session that comes back resets its clock. `daemon.json`
`sessionSweep` ({ graceMin, cloneKeepHours, quietMin }) sets the numbers; they are a guess on top of the measurements above.

**In-session, when a worker needs space now (a huge build mid-task)**: a permission rule, not a machine tool. The session
(`Session.askPermission`, `server/sessions.ts`) answers a Bash or PowerShell command itself, with no prompt, when
`tempOnlyDelete` (`server/tempDelete.ts`) says it is a list of `rm` / `rmdir` / `Remove-Item` (plus `du`, `ls`, `df`, `echo`)
whose every path is written out under the session's own `$TMPDIR` (or the `/f/...`, `$env:TEMP`, `%TEMP%` spellings of it) and
strictly inside it. Anything else goes to a person as before: the folder itself, `/tmp`, `..`, `~`, an unknown variable, a
pipe, a redirect into a file, a command substitution, a flag it does not know, a link inside the folder that leads out of it
(`realpath` of the literal prefix), a single-quoted variable. It applies only to a session whose `TMPDIR` is an `ffa-` folder.
Why a rule and not a tool: the commands stay what workers type, nothing is added to three tool lists, and the rule is a few
lines of text checks with the failing commands as tests; a tool needs a catalog entry, a schema, a portal handler and a
daemon handler. The save copies a worker puts in the game's saves folder are outside the install folder, so no sweep takes
them; the rule lets a worker remove exactly the files named `<its temp folder's name>-<name>.zip` there
(`ffa-ee5b82dc-w913-test.zip`), and a save with any other name is a person's.

**Where the computer's owner blocks forced deletes (w11186).** An owner's own Claude settings may hold a deny rule such as
`Bash(rm -rf *)`; `carrySettings` copies those settings into the workers' Claude folders, and Claude Code applies a deny rule
before the session's answer, before bypass mode and over a hook's `allow`, with no reason ("Permission to use Bash with
command ... has been denied."). Ben, whose rule it is on m3, on 2026-12-25: "Yes, let workers delete inside their own temp
folder only, and keep my block everywhere else." So the rule stays in every settings file, and the guard
(`server/ownTempDelete.ts`, from `server/guard.ts`) reads a sandbox worker's Bash delete that such a rule blocks. Proven to be
strictly inside the session's own `ffa-` folder with links followed, it is handed on as a delete by name from the real parent
folder, `(cd -P '<parent>' && [ "$(/bin/pwd -P)" = '<parent>' ] ... && rm -r -f -- './<name>')`, which the rule's text does not match and
which follows no link put on the path after the check. Anything else is refused with the reason and what to do. Proven means:
each path written from `$TMPDIR`, `$TMP` or `$TEMP` or in full; no wildcard, other variable, `..`, link leading out or trailing
slash; and nothing else in the command but deletes and a few plain commands that look (`ls`, `du`, `echo`, `git status`,
`ff-leftovers` ...), with no substitution, group, escape or redirect to a file. On Windows the
refusal names the `rd` form the folder rules ask for there (Git Bash's `rm` deletes through a junction). On a computer without
such a rule nothing changes.
The daemon log line is `w11186 own temp delete let past the owner's rule`. Tests: `server/ownTempDelete.test.ts`.

**Tests**: `server/tempDelete.test.ts` (the w901, w907 and w883 commands allowed, every escape refused, a real junction),
`server/agentSession.test.ts` (the session answers an in-folder delete, asks for an outside one), `server/sessionSweep.test.ts`
(the two steps, the grace, a returning session, a process that names the folder, a live session, a clone with local work),
`server/releaseSweep.test.ts` and `server/machineSandboxes*.test.ts` (the release sweep inside `cleanup`, a failing one),
`server/evidenceRules.test.ts` (the brief says leave it). **Measuring**: `node scripts/cleanup-approvals.ts <dataDir>
--since 2026-10-03 --split <deploy date>` prints, per day, the prompts a person answered and the clean-up ones by kind
(the session's own answer leaves no event, so a drop is real).

### Processes a stopped worker left running are ended (w1196, w1197)

**Why.** On 2026-10-13 biscuit ran its fans at 100% around the clock: two headless game players that workers had started
were still up 27 h and 34 h after those workers stopped and their requests closed (pid 2459040, slot1-1 under Xvfb :101,
worker a33e1437, w1072; pid 2311211, slot2-0 under Xvfb :62, worker 1290a5e0, w1025), about 6 cores between them, with 17
Xvfb displays of earlier workers beside them and a whole dbus/gvfs session of a third worker 38 h old. Nothing reaped them:
`list_sandboxes` showed "game players (not counted)", the batch reaper (w791) looks only at Unity, and an agent host's end
(w799) takes only its own process tree, which a detached player, an Xvfb started with setsid or anything reparented to init
has left. Ben (w1197): "please update the fff harness to ensure everything is properly cleaned up so we arent wasting system
resources on our machines after work is done".

**Whose a process is** (`machine/leftovers.ts`). Every process a worker starts inherits its environment, `FF_SESSION_ID` and
`FF_MACHINE_ID` included (`server/agents.ts`), wherever it went since: a new session or process group, a detached launch, a
parent that exited. The daemon reads it from the process itself: `/proc/<pid>/environ` on Linux, `ps -E` on a Mac, the
process's environment block (its PEB, through Windows PowerShell 5.1) on Windows. Not its parent or process group (a
detached player has left both) and not a job object (it would need a native helper holding a handle across daemon
restarts). Two fallbacks: a player started through the player slots names its session in its lease (`player_slots.py`,
`session`), and a program run from a worker's temp folder (`<install>/tmp/ffa-<session>/...`) names it in its path.
A third on Windows (w1575): a Git Bash program a worker's shell started (`tail`, `sleep`, a script's `bash`) shows no
environment there (measured on beast 2026-10-19: the shell's block holds `FF_SESSION_ID`, its msys children's do not),
so one that names exactly one worker's temp folder among its arguments, in Windows or Git Bash form
(`tail -f /f/ffw/tmp/ffa-<session>/run.log`), is that worker's, and ends only once its own starter is gone too (another
worker's live shell may be reading that folder). Sixteen such tails, started 10-15 to 10-18 by shells long gone, held
stopped workers' folders on LothDesktop.
A fourth on a Mac (w5401, `machine/shellGroups.ts`; hardened in w9136): macOS shows no environment for Apple's own programs (`/bin/zsh`,
`/bin/sleep`, `tail`, `caffeinate`), to `ps -E` or KERN_PROCARGS2, unfenced and as the same user, so a worker's
`nohup sleep 600 &` left behind (m5, 2026-11-24, pid 40085) was never listed or ended. Claude Code starts each Bash tool
shell as `zsh -c` with pid = pgid = sid, and a `nohup x &` keeps that pgid after it is reparented to pid 1 (measured:
shell 51099, orphan 51100 with pgid 51099). The daemon gives its macOS sandbox agents `ZDOTDIR=<slots>/zsh`
(`installShellGroups`, `shellGroupEnv` in `runSpec`); its `.zshenv` appends `s <pid> <time> <FF_SESSION_ID> ...` to
`<slots>/shell-groups/<sandbox>/<session>.tsv` (falling back to `<slots>/shell-groups/<session>.tsv` only when no
sandbox subfolder exists), an `e <pid> <time>` line on exit (`zshexit_functions`), then hands ZDOTDIR back
(`FF_ZDOTDIR_WAS`, or unset) and sources the person's own files. A process with no session in its environment whose pgid is
a recorded shell is that session's when the shell still runs and started when its line says, or is gone and the process
started between its start and end lines (capped at 3 h, `MAX_LIFE_MS`, including when it left no end line: SIGTERM skips
`zshexit`), or its parent is such a process of its group. A pid is reused only once its group is empty, and a reused group
starts after the old shell ended, so another session's or a person's process does not match. To prevent a slot from forging
records targeting a person's apps/Terminal or a peer's tree (w9136), the daemon (`LeftoverReaper` and `procsBroker`, via
`ShellGroupTracker`) accepts a record only after verifying that its leader strictly descends by parent pid from that
session's known live agent host (with consistent start times across the chain), remembering verified leaders so later looks
still claim the group after orphanhood; records in `shell-groups/<sandbox>` must come from a regular file, name that exact
sandbox, and belong to a session known to run (or already verified) there; under `slot_fence` `on`, the shared top folder
is no longer read. Not covered: a shell other than zsh, `set -m` or `setsid` (a new group), a program that clears ZDOTDIR,
or a quick shell that exits before any daemon look sees it alive under its host. Rejected: `CLAUDE_CODE_SHELL_PREFIX` (it
turns off Claude Code features), editing Claude's shell snapshot (rewritten every session), polling the shells (a quick
shell exits between polls). Tests: `server/shellGroups.test.ts`, `server/leftovers.test.ts`.

**When it ends** (looked at once a minute; a process must have been seen by two looks):

| Its worker | Ended |
|---|---|
| its process runs (mid-turn or between turns) | never |
| stopped, no request waits for it | 2 min after it stopped |
| stopped, a request still waits for it (CI, a person, a pause) | 10 min after it stopped |
| stopped with a pending wake_me check-in | not before the check-in is due plus 10 min |
| none named: a game player under a player slot whose starter is gone, whose slot no other lease holds and whose sandbox has no live worker | 10 min after it was first seen so |
| none named: a Unity an editor started (an AssetImportWorker) whose editor is gone (w1575: two of slot2's ran a day after its editor stopped) | 10 min after it was first seen so; under a running editor it is spared with that editor's tree |

SIGTERM first, SIGKILL for what still runs 5 s later, children before parents; a stopped batch Unity's stale
`Temp/UnityLockfile` goes when no Unity has the project open. Each end is logged (`leftovers: ended N process(es) left by
worker <id> (sandbox <id>): game player slot1-1 pid ..., Xvfb pid ... Why: ...`, with the command lines) and told to the
orchestrators as a `sandbox_event` ("Leftover processes: ..."). A process still running after SIGKILL (w1983: LothDesktop's
watch said "ended ... gh pid 24280 ... 1 needed SIGKILL" every minute for a stopped worker while `taskkill /F` failed
without a word) is looked at once more after another 5 s, said once as "could not end ... still running after SIGKILL:
gh pid 24280 (taskkill: <its own words>); tried again in 60 min", and left alone for `LEFTOVER.STUCK_RETRY_MS` (60 min).
`list_sandboxes` and the dashboard's meters (hover; a
"leftover players" flag) show each game player with its owner, its age and when it ends.

**Never ended:** anything while its worker's process runs; an interactive Unity editor and what it started (the sandbox
pool stops idle editors; a person's editor is never ours); a process that names the main clone or the daemon's own folder
(agent hosts are `hostWatch.ts`'s); a process carrying another machine's id, or with no machine id and a session this
machine never ran (the portal's orchestrators, where a daemon shares the portal's host); a shared build server
(VBCSCompiler, MSBuild nodes, bee) while it still uses CPU; anything before the portal's welcome since the daemon started.

**Where the numbers come from.** 10 min for a stopped worker a request waits for: sourced, the session sweep's own grace for
its temp folder (`SWEEP_DEFAULTS.graceMin`), so a resume within it finds both and after it neither. 2 min for a worker whose
work is over, 10 min past a check-in and 10 min for an orphan: guesses, wide against what they guard (a check-in resumes its
worker within a minute or two; the portal stops a worker whose requests are closed at its next 5-minute pass). They are
`LEFTOVER` in `machine/leftovers.ts`. The pending check-ins come from the portal with the resumable sessions
(`resumable`/`welcome` `wakes`, no protocol bump: an older daemon ignores them).

**A worker's own teardown.** `ff-leftovers list` and `ff-leftovers end` (or `end <pid>...` for some of them, w11653: a pid that is
not the session's own refuses the whole call; written beside `unity-slot`, first on agents' PATH)
list and end what the caller's own session started that still runs, never its own chain, the agent process, claude's MCP
servers or an interactive editor. Every worker's brief (`PROCESS_HYGIENE`) asks for it before DONE, with a quit timer on every
player. The agent process is found two ways (w1222): up the parent chain from the command, and from the environment, as the
session's root (a process carrying the session whose live parent, its agent host, does not). The chain alone failed on
Windows: Git Bash's fork+exec leaves each MSYS program a Windows parent that has already exited, so on 2026-10-13 the walk
stopped at the shim's `sh.exe` and four workers' `ff-leftovers end` killed their own claude.exe (exit code 1). The `sh`
shim also hands node the Windows pids of its MSYS parents (`/proc/<pid>/winpid`, in `FF_LEFTOVERS_CALLERS`), so the shell
that runs it is spared too; a Mac and Linux keep an intact chain (`exec` replaces the process) and set nothing. What the
command's own shells run beside it (`ff-leftovers end | tail`, a `while read` subshell) is the command's, never a leftover
(w1758, `ownLeftovers` in `machine/leftovers.ts`): a pipeline's `tail` that bash has forked and not yet exec'd reads as a
shell carrying the session, and on a loaded CI runner `end` ended it, losing its own list ("status=0 Terminated"). The
process tree cannot tell a pipeline's reader from a job started with `&` in that same command line, so such a job is spared
too: run `ff-leftovers end` as a command of its own, after the one that started the job.

**Mounts in a worker's temp folder** (w5285). On biscuit, 2026-10-11, worker bd1baf7b (w994) ran a private GNOME Shell
with `XDG_RUNTIME_DIR` at `<its temp>/w994/gs`. The session's gvfsd-fuse and document portal mounted FUSE file systems at
`gs/gvfs` and `gs/doc`; the reaper ended their daemons (23 desktop helpers, 2026-10-13) and the dead mounts stayed, so
clean-up failed on EBUSY for six weeks (w5276, fixed for the leftover by `server/deadMounts.ts`). Three things now keep a
new one from happening: the shell guard refuses a command that sets `XDG_RUNTIME_DIR` to a temp folder (`runtimeDirInTemp`
in `server/guard.ts`); `ff-leftovers list` names the mounts in the session's own temp folder and `ff-leftovers end`
lazily unmounts the FUSE ones after it ends the processes (`unmountOwnFuse`; exit 1 while one stays; it deletes nothing);
and the ff-agents launcher `editor-ops/scripts/private_desktop.sh` starts a private headless desktop with the real
runtime folder, `GVFS_DISABLE_FUSE=1` and no document portal. Tests: `runtimeDirFuse.test.ts`.

**A program started for a person** (w4047). `ff-leftovers launch <program> [args]...` starts a program a person goes on
using (a launcher, an installer's window, a desktop app; on a Mac `ff-leftovers launch open -a "<app>"`) detached, from the
home folder, with an environment that has none of the worker's ownership variables (`FF_SESSION_ID`, `FF_SANDBOX_ID`,
`FF_MACHINE_ID`, `FF_WORKER_ROOT`) or credentials (`GH_TOKEN`, `CLAUDE_*`, `ANTHROPIC_*`), the machine's temp folder rather
than the worker's, and `FF_FOR_PERSON=<session>` (`personEnv`). The sweep spares a process with that marker and no
`FF_SESSION_ID`, with its whole tree, whatever its path or arguments name (an installer run from the worker's temp folder),
and logs it once ("spared pid N, started for a person by worker S"); `ff-leftovers list`/`end` skip the same tree. A marker
beside a session (one exported in a worker's shell) spares nothing. The cause it fixes: on Ben's m5 (w4046) the Epic Games
Launcher a worker opened with plain `open -a` carried the worker's `FF_SESSION_ID`, so the sweep ended it 2 min after the
worker's turn while Ben used it ("Engine exit requested (reason: Mac GracefulTerminationHandler)"). Every worker's brief
(`PROCESS_HYGIENE`) names the route.

Tests: `server/leftovers.test.ts` (biscuit's two players and their Xvfb end; a waited-for worker's, a gnome session's and a
batch build's leftovers end; the orphan ends; a live worker's player, a check-in's run, an interactive editor, the main
clone, another machine's process and anything before the welcome stay; a busy compiler server stays; real processes on
Linux; `readEnvs` on the machine it runs on, Windows included; BEAST's measured process tree of a worker's own
`ff-leftovers end`, and the real shim run from a bash pipeline under a stand-in agent, which must survive it), `machines.test.ts` (the daemon hears the check-ins).

### A clean-up worker's deletes are judged by the ledger (w1379)

2026-10-15: w1374, LothDesktop's low-disk clean-up (worker d314b54b, `V:\ffw`), deleted the temp folder of stopped worker
a735f37c. That worker is on w1332 (the comet catch-tail VFX), which the ledger had stalled at 13:15 on a usage limit and which
then waited for Ben's OK of the look; it lost its player builds and preview clips and had to rebuild (the look itself was
committed). **Probably not the daemon, not proven**: the machine's daemon (commit 38f8812, which has w1097) leaves a session a
request still waits for (`server/resumable.ts`, stalled counts as open), and the portal's clean-up log for that day (`portal_logs`
source `cleanup`, machine `lothdesktop`) has no entry naming a735f37c; the session sweep logs only to the daemon's own log
(`~/.ff-factory/logs/daemon.log` on the machine), which the portal does not keep, and the worker's transcript was not read. What
the ledger shows is the brief the clean-up worker got: it named five live workers and "39b00201 and d4c4ff2c are stopped but will
resume", written out by hand, and told it to remove "stopped agents' temp and clone folders"; a735f37c was on neither list, and a
worker cannot read other requests from the ledger (`read_work` shows its own). One daemon gap did exist and is closed below.

**Now the machine tells the worker.** The portal sends each daemon, with `resumable`, an `owners` map (`ownersOf`,
`server/resumable.ts`): every session of the machine with at least one request that is not closed (open, queued, blocked,
stalled; a pause is a blocked request), each with all its requests, their status and whether the session is the one the request
is with now. The daemon (`machine/daemon.ts` `cleanupFacts`, every 30 s and on every portal message) writes it, with its live
sessions, the sandboxes and the ledger's open and closed request ids, to `<daemon folder>/cleanup-facts.json`. Two commands on
every worker's PATH read it (`machine/leftovers.ts`, beside `ff-leftovers list/end`; the shim sets `FF_CLEANUP_FACTS`):

- `ff-leftovers folders`: every folder a clean-up could take under the install folder (`tmp/ffa-<session>`, `scratch/*`, each
  sandbox's `Builds/*`, `.nightly-builds/*` and `cicd/builds/*`, its ParrelSync clones, extra cargo targets in ffu slots, the player slots), each `KEEP` or `DELETE` with its owner and why, deletable ones
  measured. A size is what deleting the row frees (w5168, `freeableBytes` in `server/cleanup.ts`): a file with more than one
  hard link counts only when every link is inside what is deleted, so a player slot whose files are links to a build still kept
  reads `0 MB, +1.3 GB hard-linked to files kept elsewhere, not freed`; the total is what deleting every DELETE row together
  frees. An empty player slot (only `leases/`, as `remove` leaves it) is no row: the header counts it as "empty player slot(s)
  not listed", and `check` calls it KEEP. In w5165 (LothDesktop, 2026-11-23) the 12 slots read 1.3 GB each (15.7 GB) as
  DELETE, `remove` refused them, emptying them with `remove-slot` freed almost nothing, and the emptied slots stayed DELETE
  rows at 0 MB.
  Each row is printed once judged (folders needing no git check first, four at a time), and the command stops 90 s after its
  start (`--seconds <n>`, 0 for none; w10362). A step with no progress for 60 s, or still waiting at the end, is printed as
  `STALLED` with the repo or read it waited on; its folder is KEEP, the ones never reached are listed under `NOT JUDGED`, and
  the exit code is 3. Why: on LothDesktop, 2026-12-23, it looked hung for 19 minutes. With the CPUs at 100% and about 160
  threads queued every process start took 2-9 s (`whoami` too), and it started about nine gits per repo for 102 repos, one
  after another, and printed nothing before the last.
- `ff-leftovers check <path>...`: the same verdict for paths about to be deleted; exit 1 if any is to be kept. The check's own
  process and the shells that ran it never count as "a running process plays from" a slot (w3204).
- `ff-leftovers remove-slot <slot>...`: empties idle player slots (`<install>/players/slot<K>-<P>`) as `player_slots.py prune`
  does: refused while a lease lives, a fill runs or a process plays from the slot; the folder and `leases/` stay (w3204). It takes
  the slot's name as `check` prints it (`slot3-0`), `players/slot3-0`, or a full path with either slash (w3217). `remove`
  hands a slot to it (w5168), so a worker needs only `remove`.
- `ff-leftovers remove <path>...` (w4394): deletes what `check` judges DELETE, the supported delete for every row. A player
  slot itself it empties through `remove-slot`'s code and keeps (its path and firewall rule stay), and logs like any other
  removal; a path inside a slot it refuses, naming the slot (w5168: one command for every DELETE row, rather than a row that
  names a second command, since the slot path is what `folders` prints and remove-slot's guards apply either way). It
  refuses, whatever the verdict, a path off the install drive (C: on Windows) or in the game's AppData folders, outside the
  install folder, the folder itself or a top folder of it, the main clone (`repo`), `seed` (but for an entry inside `seed/Library/BurstCache` or `seed/Library/BuildCache`, w5280), `secrets`, the daemon's folder, a
  symbolic link or junction or a path through one (the real place must be the name judged), and
  the folder it runs in. It judges again just before the delete, never follows a link inside the folder it deletes, prints
  `REMOVED <path>` with the bytes it freed (hard links to files kept elsewhere apart, w5168) and appends a line to `<install>/logs/ff-leftovers-removed.jsonl`; exit 1 if any path was
  kept. Before it a clean-up had no allowed route: on the m3, 2026-11-16, w4391's worker found `tmp/ffa-0fed07fc` (18 GB)
  and `tmp/ffa-5a411a7b` both DELETE, and the harness denied its `rm -rf` of each, as it still does (a raw rm judges no
  ledger). The worker guard reads it as a delete (`server/rootFence.ts`): a path outside the install folder, or on C:, is
  refused before it runs. Tests: `server/cleanupFolders.test.ts`, `server/rootFence.test.ts`, `server/installDrive.test.ts`.
- A session's `tmp/ffa-<session>` is KEEP whatever the facts say while it is the asking worker's own (`FF_SESSION_ID`), its agent
  host process runs (`agentHost.ts .../hosts/<session>` on a command line), or it was made or written after the facts: w3213's
  clean-up deleted its own folder on facts written before its session started (w3217). The daemon's facts count every session
  whose agent host runs, adopted or not, and name the timed runs that play or wait here, which the `timing/` row reports.

**Verdicts** (`server/cleanupFolders.ts`): a session's folder is kept while its worker runs, and while any request that is not
closed names the session (also one the request has moved on from: the daemon's sweep takes those after the grace of w1097, a hand
delete does not); it is deletable when no open, stalled or paused request names it: its requests are closed (done, merged,
rejected, cancelled), or it belongs to no request at all (an orphan). A `scratch/` folder or any folder named for requests
(`w1332-comet-catch-tail`, a review folder) is kept while one of them is open, deletable when every one is closed, and kept when
one is in neither list or none is named ("cannot be attributed": listed for a person). A sandbox's build and capture output is
kept while a worker in it runs or is on a request not closed. **Whatever is not provable is kept**: facts older than 5 min
(the daemon is not writing), a daemon not connected to the portal, a portal that sends no `owners` (before w1379), a machine
with no worker install folder, a path outside it (w896). The answer says why, so the worker reports what it skipped.

**And git keeps a folder whatever the ledger says** (w1387). The same evening w1385, LothDesktop's next low-disk clean-up, deleted
`tmp/ffa-31ffe8cc` (538 MB, the nightly merge review w1367's clone `ff`) and `tmp/ffa-28ebd585` (45 MB, w1258's worktree
`wt-w1258-claims-gather-parallel`) on DELETE rows: their requests were closed. The portal's own clean-up had kept both for hours,
"kept for a person: holds a git repo with uncommitted or unpushed work" (its log, source `cleanup`, 21:11Z to 22:11Z; 28ebd585
since 2026-10-14 05:40Z), and the uncommitted files could not be recovered. Now a row the ledger frees is checked as the sweeps
check a clone (`server/cleanup.ts` `localWorkWhy`, which `hasLocalWork` and every sweep use): a git repo in the folder, up to
three levels below it, or around it (a `check` of a path inside a clone, unless git ignores that path: a sandbox's `Builds/`)
with uncommitted changes (real ones: a file git status flags whose `git diff HEAD --ignore-cr-at-eol` shows no change, a line-ending-only rewrite or an LFS file whose index still holds the pointer's size, is not work since w3330), commits on no remote or a stash makes it `KEEP`, naming the repo and what it holds, with the ledger's
own verdict beside it. A stash counts in the sweeps too since w1387; a linked worktree's stashes are its main clone's, so they
keep the main clone only. Commits of another branch than HEAD's, or of a tag, count too since w10337 (only HEAD was counted, so
a clone whose HEAD was pushed went with them), unless that branch's pull request merged or a remote has its tip. Tests:
`server/cleanupFolders.test.ts` (w1387), `server/w10337OtherBranches.test.ts`.

**The rule for people writing briefs**: a clean-up brief never carries a list of live or "will resume" workers; it says to run
`ff-leftovers folders` and delete only the DELETE rows, each with `ff-leftovers remove <path>` (w4394), player slots
included (w5168) (`server/agents.ts`: `DISK_HYGIENE`, the dispatcher's and the orchestrators' low-disk rules). The ff-agents lesson `clean-up-after-yourself` and the delete checklist say the same.

**The daemon's own sweeps wait for the welcome too.** `resumable` is empty until the portal's welcome has come since the daemon
started, so a stopped worker a request waits for looked finished: a daemon restarted while the portal was down could sweep its
folder. Now the session sweep does nothing until then (`SweeperDeps.ready`, `server/sessionSweep.ts`) and the clean-up guard
keeps the whole agent temp root (`cleanupGuard` in `machine/daemon.ts`); a daemon that never hears a portal sweeps no worker folder.
Tests: `server/sessionSweep.test.ts` (w1379), `server/machines.test.ts`.

Not covered: the portal host's own review folder (`/srv/fff/review/<topic>`) is outside any worker root and no daemon sweep
takes it; a hand delete there still goes by the request id in the topic name (`ff-leftovers check` judges any path whose name
carries one, but only inside an install folder). Needs a portal deploy (the `owners` field) and the daemon update that follows
it; until a machine's daemon is updated the commands answer "no ledger facts" and nothing is deletable.
Tests: `server/cleanupFolders.test.ts` (a stopped worker on a stalled request kept, a worker on a closed request and an orphan
deleted, scratch and sandbox output, every untrusted-facts case, the command's exit codes, the shim), `server/machines.test.ts`
(the daemon's facts follow a request from stalled to done), `server/evidenceRules.test.ts` (the briefs).

### Routine test steps without a prompt (w1097)

Lothsahn (2026-10-12): "I just got prompted to accept a bash prompt in w1079. Why did it do that, and how do we allow it to
do what it just needed to do without a complex bash prompt?" Worker 35e02c31 (w1079, the resizable blueprint menu) sent one
multi-line Bash command: `D="/c/Users/rydin/AppData/LocalLow/Never Games/finalfactory"; rm -rf $TMPDIR/f1920
$TMPDIR/f1280`, a shell function `run()` that restored a backed-up `settings.json` into the game's data folder in a `cp`
retry loop and ran its test-leg script, then a grep of PanelPosition and PanelSize (the ledger keeps its first 120
characters; the rest is from the request's brief).

**Where prompts come from.** Workers run in `bypassPermissions` (`config.ts` `worker.permissionMode`). The guard
(`server/guard.ts`) is a PreToolUse hook that only ever answers `deny` (`guard.ts:89`, the one `permissionDecision` it
returns), never `ask`, so it cannot raise a prompt. The prompt is Claude Code's: in bypass mode the CLI still calls
`canUseTool` for the checks its own table marks `bypassImmune` (Claude Code 2.1.284, the binary in
`@anthropic-ai/claude-agent-sdk-win32-x64` 0.3.284: `dangerousRemoval`, `isolatePeerMachines`, `restrictedMode`,
`outsideReadsBlocked`); for a worker's Bash command that is the dangerous-rm check. `canUseTool` lands in
`Session.askPermission` (`server/sessions.ts`), which answers the w913 temp delete itself and asks a person for the rest.
The SDK's warning "canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves every tool call" (seen
in the portal journal, 2026-10-12) is not the whole story.

**Measured** (2026-10-12, lothdesktop: a Messages API stand-in on 127.0.0.1 that returns one Bash `tool_use` with the
exact command, a real SDK `query()` in bypass mode with a `canUseTool` that records `decisionReason` and refuses; no
model, no spend; the targets did not exist):

| Command | Asks? | Claude Code's reason |
|---|---|---|
| the w1079 command rebuilt as described, `rm -rf $TMPDIR/f1920 $TMPDIR/f1280` in it | no | — |
| a shell function, a `for`/`until` retry loop, several lines, `&&`, a pipe, a heredoc, `$(...)` | no | — |
| `cp` into `.../LocalLow/Never Games/finalfactory/...` | no | — |
| `bash "$TMPDIR/leg.sh" 1920`, `python scripts/game_data.py run ... -- ...` | no | — |
| `rm -rf $TMPDIR/{f1920,f1280}`, `rm -f $TMPDIR/*.log`, w901's `rm -rf ... $TMPDIR/*.log ... /tmp/ffb-w901` | **yes** | `Dangerous rm operation on possibly-empty variable path: $TMPDIR/{f1920,f1280} in ...` |
| `rm -rf /ffa-x`, `rm -rf "C:/ffa-x"` | **yes** | `Dangerous rm operation on critical path: ...` |

So of the parts w1097 named (the `rm -rf`, the function, the write into LocalLow, the compound form) only an `rm` can raise
it, and only in a form the check flags. The command as described does not ask on its own; the part the ledger cut off
must hold a flagged `rm` (a glob or a brace list after `$TMPDIR`, or a critical path). The session did not answer it
because the w913 rule (`tempOnlyDelete`) took only a command made of deletes alone, and this one also copied, looped and
ran a script. The transcript event did not keep Claude Code's reason, so the exact `rm` cannot be read back; from w1097
on it is kept (below).

**Why the worker deleted at all** (lothsahn, 2026-10-12: "For w1097 why are workers deleting stuff in temp? Can't we have
the cleanup process when a worker is done do this for them so the worker doesn't have to worry about it?"). To rerun a test
leg into the same folder. w1079's tour script (`specs/w1079-blueprint-resize/run_tour.sh` in its PR, FinalFactory #1536)
takes an output folder per screen size and writes the leg's stills there, and the PR says "the evidence was re-run until
both legs agreed"; the deleted folders, `$TMPDIR/f1920` and `$TMPDIR/f1280`, are those two (sourced from the PR and the
ledger's copy of the command; the transcript is on beast). The brief said "do not clean up after yourself", and a rerun's
reset did not read as clean-up. The brief, the evidence-gate delete checklist (item 0) and its two lessons now say: never
delete in your temp folder, mid-task included; every leg writes to a new `$TMPDIR/<leg>-<timestamp>`, and the daemon
removes the whole folder when the session ends.

**The end-of-session sweep runs (measured, lothdesktop, 2026-10-12).** Session b3327616 (this request's worker) was
stopped at about 06:52 UTC; at 08:05 its folder `V:\ffw\tmp\ffa-b3327616` held only its four git clones (kept six hours) and
what the resumed process made: the scratch from before (a 45 MB `cli.txt`, `probe/`, the probe scripts and their outputs)
was gone. The portal's clean-up log for lothdesktop (`portal_logs` source `cleanup`) lists whole finished sessions'
folders removed, e.g. `ffa-dd8193f8` 5.3 GB at 08:06:45 UTC and `ffa-476c7481` 3.8 GB at 04:59 UTC; neither is in
`V:\ffw\tmp` now.

**But it also ran on a pause, which it must not (fixed).** b3327616 was not done at 06:52: it was stopped for LothDesktop's
V: grow with w1097 still open, and lost its scratch anyway. So did dcf976fc (w1086, belt corners, lothdesktop/slot4): its
"before" clips and a player build in progress, which it had to record and build again (its report, relayed by lothsahn's
orchestrator). Nothing for either is in the portal's clean-up log (`portal_logs` source `cleanup`, lothdesktop, from
2026-10-12T00:00Z): the remover was the session sweep, which logs only to the daemon's own log. The code says why:
`SessionSweeper.tick` (`server/sessionSweep.ts`) started its 10-minute clock at the end of the process, so a wait for CI or a
person, a stop or a pause emptied the folder of a worker that came back to it; the daily pass's `stopped-session-temp` rule
(`server/installLeftovers.ts`, untouched for 2 h) and the `agent-temp` rule (`server/cleanup.ts`, 2 h) did the same to a
longer wait, a Unity CI run included. "Keep everything in temp and let the harness remove it" only holds if temp survives a
pause, so:

- The portal works out which of a machine's sessions a request still waits for (`resumableSessions`, `server/resumable.ts`:
  a worker on an open or stalled request that is still with it, AgentManager.workOver's rule turned round) and tells the
  daemon in the `welcome` and in a `resumable` message whenever the set changes (each 20 s heartbeat compares,
  `MachineManager.pushResumable`). No protocol bump: an older daemon ignores both and sweeps as before; an older portal
  sends neither.
- The daemon keeps those folders in its clean-up guard (`CleanupGuard.resumable`, `neverDelete`: "a stopped session's
  folder that its open request will resume"), which the daily pass's two rules go through, and the sweeper treats such a
  session like a live one: its 10 minutes start when its request closes or moves to another worker.
- Tests: `server/resumable.test.ts` (the rule; the guard; a session stopped for three hours on a waiting request keeps its
  folder, which goes 10 minutes after the request closes; the daily pass leaves it), `server/machines.test.ts` (a real
  daemon is told in its welcome, and told again when the request closes), `server/machineProtocol.test.ts` (the decision).

**What changed**

| What | Where |
|---|---|
| A delete inside a longer command is answered by the session when Claude Code's reason is its dangerous-rm check, the session runs in bypass mode, and every delete in the text is one `tempOnlyDelete` allows (every `rm`/`Remove-Item` word must be a statement it judged; no `TMPDIR`/`PATH` reassignment, link, `eval`, `xargs`, nested shell, `find -delete`, or function named `rm` in the command) | `tempDeletesWithin`, `server/tempDelete.ts`; `ownTempDelete`, `server/sessions.ts` |
| `$TMPDIR/$S` (a variable after the folder) is no longer accepted: empty, it is the folder itself | `insideTmp`, `server/tempDelete.ts` |
| The save-copy rule knows the game's `UserData/saves` (`GameDataPaths.Saves`, since 2026-10-11) | `SAVES_DIR`, `server/tempDelete.ts`; the saves line of the brief and `docs/attachments.md` |
| Claude Code's reason is kept on the permission event and shown on the card | `reason` on `permission` events (`shared/types.ts`), `server/sessions.ts`, `web/src/components/Transcript.tsx` |
| The prompt count groups every prompt by kind: Claude Code's reason when kept, the command's shape before | `promptKind`, `byKind`, `scripts/cleanup-approvals.ts` |
| Every worker's brief: a new folder per run; multi-step logic in a script file in `$TMPDIR`; the game's settings and saves through `scripts/game_data.py` | `DISK_HYGIENE`, `SHELL_STEPS`, `server/agents.ts` |
| `scripts/game_data.py` (game repo): `snapshot`, `restore`, `run -- <command>` (restores whatever the command did, keeps `after/`), `get <key> --after`, `put`; writes only `UserData/settings/settings.json`, `LocalSettings/settings.json` and the saves named; retries a file the game holds | game repo, `scripts/tests/test_game_data.py` |

**Unchanged on purpose**: a delete outside the install folder is still refused by the guard (`rootFence.ts`); anything the
session cannot judge still asks a person; writes into the game's data folder were never asked about in bypass mode, and
nothing here widens them (the new tool writes only the settings files and the named saves).

**Tests**: `server/tempDelete.test.ts` (w1079-shaped legs answered, 30 escapes refused, the `UserData/saves` copy),
`server/agentSession.test.ts` (answered in bypass mode with the dangerous-rm reason; another reason, a delete outside, or
default mode asks, and the card and transcript carry the reason), `scripts/cleanup-approvals.test.ts` (kinds),
`server/evidenceRules.test.ts` (the brief). **Measuring**: `node scripts/cleanup-approvals.ts <dataDir> --since <7 days
back> --split <deploy date>` ends with every prompt by kind, before and after.

### A folder named at the start of the command (w4338)

Lothsahn (2026-11-16, w4338): "Please analyze the last few bash requests and find a way for agents to do what was needed
without bash. Enhance the harness to give agents the ability to do what they need."

**Measured** (lothdesktop, every worker transcript in `~/.claude/projects/V--ffw-sandboxes-slot*/` from the last 8 days,
read by each tool result's `permissionDecision`): 11,341 Bash calls passed in bypass mode; 3 went to `canUseTool`; no
person refused one; 63 were guard hook refusals (22 `gh pr checks` on a fine-grained token, 16 commands aimed at the
daemon's folder, the rest one to four each). Of the 3 asks, one was a probe of this request (answered by the session
itself), one a `for` loop of `git merge-base`/`git diff` with no delete (slot6, 2026-11-15T00:44Z; Claude Code's reason was
not kept in the transcript), and one cost a person: w4222's worker b61cef96 (lothdesktop/slot4) waited about 17 hours on

```sh
T=$(cygpath -m "$(ls -d "$TMPDIR"/tours-*)"); K=$(cygpath -m "$TMPDIR/keep"); for B in ...; do ... cp "$T/..." "$K/..."; done; ...; rm -f "$K"/*strip.png ...; du -sh "$K"
```

Claude Code's dangerous-rm check flagged `rm -f "$K"/*strip.png` (a variable path with a glob), and `tempDeletesWithin`
refused it because `$K` "is a variable that is not the temp folder".

**The rule** (`server/tempDelete.ts` `tempFolderNames`): in a longer command a name counts as the folder it holds when it is
assigned in the command's leading run of plain assignments, each ended by `;` or a newline at the top level (not inside
`$(...)`, a group, a branch, a loop, after `&&` or with a heredoc or a line continuation), to `"$TMPDIR/x"`, `$TMPDIR/x` or
`$(cygpath -m|-w|-u "$TMPDIR/x")` with no space, glob, quote or other variable in it, strictly inside the temp folder and
not through a link out of it, and the name appears nowhere else except as `$NAME`/`${NAME}`. Each delete is then judged
as the path it holds, with every w913/w1097 check. Also new: a command that sets `IFS` is refused (`IFS=/` splits an
unquoted `$TMPDIR/x` into relative names; that gap predates w4338).

**Not covered here**: the m3 denials named in the brief (w4308, w4322, w4269, w4282, w4306, w4279, w4205). A worker cannot
read another machine's transcripts or the portal's permission events (`search_transcripts` was orchestrator-only then; since
w4528 every worker reads them, no grant needed), and the
journal keeps no permission lines; `node scripts/cleanup-approvals.ts <dataDir> --since ...` on the portal reads them.

**Tests**: `server/tempDelete.test.ts` (the w4222 command verbatim, Windows and POSIX; 23 refusals: outside, the folder
itself, `..`, a glob, a space, another variable, a reassignment, `for`/`read`/`unset`/`+=`, a subshell, `&&`, a branch, a
group, a continuation, a heredoc, single quotes, a longer name, `${K:-/}`, IFS; and a real junction out of the folder).

### Where clean-up may delete (w896)

**The rule** (lothsahn, 2026-10-10: "Why are you clearing C: on LothDesktop?  How much space are the unity caches using?  In
general we should only be clearing D:", then "Sorry, in general we should only be clearing data in the install folder for
the worker"): clean-up deletes only inside the machine's worker install folder, the `root` of its `root.json`
(`D:\work\ffw` on LothDesktop, `F:\ffw` on BEAST, `~/ffw` or `/Users/Shared/ffw` on a Mac; `FF_WORKER_ROOT` in every
agent's environment). Outside it a worker on macOS or Linux only **measures and reports** sizes, and lists every setting,
script or tool that makes FF Factory write outside the folder, so the write can be moved inside (a request of its own). On
Windows it does not even measure there: [Windows: the install drive only](#windows-the-install-drive-only-w1755). A brief that
tells a worker to delete outside the folder is wrong, whoever wrote it.

**What happened.** On 2026-10-10 w876 (LothDesktop's low-disk clean-up) deleted on C:, outside `D:\work\ffw`: dotnet
workload temp, the Unity Hub installer, Temp entries past three days, `LocalLow\Never Games\finalfactory` test output and
`~/.claude` transcripts past seven days (sourced from worker 37a50761's transcript). The dispatcher's own brief told it to;
w892 was then filed to clear outside the folder too, and became measure-only. The w626 rule above ("remove FF Factory's own
leftovers, never ask a person") had no boundary, and the notice built on it listed `C:\Users\...\AppData` as "biggest
remaining", which reads as an invitation.

**Where it is written down, and what enforces it** (every layer says the same, quoting lothsahn):

| Layer | Where | What it does |
|---|---|---|
| every worker's brief | `DISK_HYGIENE`, `server/agents.ts` | delete only inside the root; on Windows read and measure only on the install drive, never C: (w1755); on macOS and Linux measure and report outside; a brief that says otherwise is wrong; only a save copy in the game's saves folder is removed outside |
| the dispatcher's and the orchestrators' instructions | `server/agents.ts` (the low-disk lines of both) | a clean-up worker's brief says the same and never contains a delete outside the folder; `list_machines` shows each machine's install folder (`describeDirs`) |
| the notice "Clean-up cannot free enough disk space" | `describeShortfall`, `server/cleanup.ts` | states the rule with the machine's root, and tags every "biggest remaining" consumer `[inside the install folder]` or `[outside it: measure only]`; a released FFU slot's target kept only for its settle time is no warm cache in it, and no notice goes out while that target covers what is short (w10337) |
| the daemon's own pass | `cleanupPass` `root`, `fenceToRoot`; `machine/daemon.ts` | on a machine with a root, only entries strictly inside it are removed, whatever rule picked them; the rest is measured and listed in the pass's log, `machine_cleanup` and the dashboard ("Kept, for a person") |
| a worker's shell | `server/rootFence.ts` via `sandboxGuard` (`workerRoot`, set from the machine's `root`) | refuses `rm`, `rmdir`, `del`, `rd`, `Remove-Item`, `find -delete`, `xargs rm` and a listing piped into a removal that name a path outside the root |
| the harness lesson | ff-agents evidence-gate `lessons/delete-only-inside-the-worker-root.md` and its delete checklist | the check a worker meets before any delete |

### Windows: the install drive only (w1755)

**The rule** (lothsahn, 2026-10-22: "Your worker on LothDesktop is still scanning c:  it should not.  You need to only look
at v:.  Stop messing with my c:", then "Fix the instructions for Windows boxes to only look at v:"): on a Windows machine,
every agent's disk work (a clean-up, a low-disk check, a leftover scan, a disk measurement) reads, measures and deletes only
on the drive of the worker install folder, and never on C:. The drive is the install folder's (`root.json`'s `root`,
`FF_WORKER_ROOT`), never a fixed letter: `V:` on LothDesktop (`V:\ffw`, a Dev Drive), `F:` on BEAST (`F:\ffw`). A machine
whose install folder is on C: may be looked at only inside that folder. macOS and Linux keep the w896 rule above (measure and
report outside the folder).

**The ops worker reads C: always** (lothsahn, 2026-11-29, w7015: "Please change my never touch C to allow ops workers to always read. The C drive. Ops workers are special and should be able to see what's going on and not be blocked that way. This is just for reads."): the rule above binds the sandbox workers. The
portal's ops worker may read C: on every machine over ssh (listings, logs, config, scheduled tasks), and never writes,
modifies or deletes there. A C: read reaches it through a person's orchestrator, at once and with no approval: `ops_worker send` with `diagnose: true` opens a read-only diagnosis job in any turn (w7289; [ops-worker.md](ops-worker.md#c-on-every-machine-read-always-never-write-w7015)).

**The one exception: the game's data folders under AppData, read-only** (lothsahn, 2026-10-22: "Let's let it scan the never
games folder, but not the rest of C.  And it shouldn't modify it.", then "By never games I mean in appdata"). A worker may
read and measure `AppData\LocalLow\Never Games` (the game's saves, settings and logs), and a `Never Games` folder in
`AppData\Local` or `AppData\Roaming`, of any profile in the folder that holds the user's profile (the parent of
`os.homedir()`, which Windows takes from `USERPROFILE`; `inNeverGames`, `server/rootFence.ts`). Nothing modifies them: no
delete, move, rename, copy into them or write there, by a worker's clean-up, any other disk work or the daemon's clean-up.
Every other folder on C:, the rest of AppData and a `Never Games` folder outside AppData included, stays off limits for
reading too. The one file a worker puts there and removes again is its own save copy for a test (`ffa-<session>-<name>.zip`
in the saves folder, `read_rules saves`); a test's settings go through the game repo's `scripts/game_data.py`, which the
guard does not see.

**What happened.** w1754, LothDesktop's clean-up of 2026-10-22, ran `du` over `C:\Users\…\AppData` and `~\.claude` after
the orchestrator asked where AppData's space went: the w896 rule said to "measure and report" outside the install folder,
and the daemon's notice named the home folder and AppData as the biggest consumers. It deleted nothing on C:.

| Layer | Where | What it does |
|---|---|---|
| every worker's brief | `DISK_HYGIENE`, `server/agents.ts` | on Windows, disk work stays on the install drive, never C:; the harness refuses a scan there |
| `read_rules cleanup` | `CLEANUP`, `server/workerRules.ts` | the same, with what C: holds (home, AppData, `~/.claude`, the system temp, LocalLow) and what to report instead |
| the dispatcher's and the orchestrators' instructions | `server/agents.ts` (the low-disk lines of both) | a clean-up brief for a Windows machine never asks for a look at C: |
| the notice "Clean-up cannot free enough disk space" | `describeShortfall`, `server/cleanup.ts` | on Windows states the drive rule instead of "measure and report", and names only consumers on the install drive |
| the daemon's measurement | `biggestConsumers` (`root`), `server/cleanup.ts`; `runStaleOutput`'s list, `server/staleOutput.ts`; the stale Unity Libraries, `machine/daemon.ts` | on Windows measures only the install drive (the install folder's children, the agents' temp, that drive's root files); lists nothing off it; does not search a home folder on another drive for Unity projects |
| a worker's shell | `checkOffDriveScan`, `server/rootFence.ts`, via `sandboxGuard` (`workerRoot`) | on a Windows root refuses `du`, `dust`, `ncdu`, `gdu`, `tree`, `find`, `ff-leftovers check <path>`, `robocopy <source> ... /L`, and `Get-ChildItem`/`gci`/`ls`/`dir` with `-Recurse`, `-r`, `-R` or `/s`, of a path off the install drive, except in the AppData `Never Games` folders (`inNeverGames`); the delete fence's message there says the drive rule; tests in `server/installDrive.test.ts` |
| a worker's shell, Never Games | `checkOutsideRootDelete`, `server/rootFence.ts` | on a Windows root refuses a delete, `mv`/`Move-Item`/`Rename-Item`, a `cp`/`Copy-Item`/`xcopy`/`robocopy` into, a `>` redirection or `Set-Content`/`Out-File`/`New-Item` and the like in an AppData `Never Games` folder, apart from the worker's own save copy; tests both ways in `server/installDrive.test.ts` |
| the daemon's clean-up plan | `rulesOnInstallDrive`, `server/cleanup.ts`; the pass in `machine/daemon.ts`; `homeOffLimits`, `server/ownLeftovers.ts` | on Windows with a root, drops every rule whose folder is off the install drive (and the Dev Drive's folders) or in Never Games before anything is read; does not search the home folder for Unity projects; reads neither Unity Hub's lists nor editors off the drive, so no Unity editor is removed by the own-leftovers step there (what a person's project on C: uses cannot be known) |
| `ff-leftovers` | `machine/leftovers.ts` | `check` judges a Windows path off the install drive KEEP without looking at it, and a path in an AppData `Never Games` folder KEEP as read-only; its help says so |
| the harness lesson | ff-agents evidence-gate `lessons/clean-up-after-yourself.md`, "Windows: disk work stays on the install drive, never C: (w1755)", and its delete checklist item 1a | the check a worker meets before any disk measurement on Windows |

The guard is a seatbelt like the delete fence: it reads the command's text and cannot see a script, python's `os.walk` or a
variable it cannot resolve; those are the instructions' job. A worker's own save copy in the game's saves folder (on C:
under LocalLow) is a test step, not disk work, and stays allowed (`read_rules saves`).

What still touches C: on a Windows root machine, and why: the daemon reads the free space of the volumes under its home
folder, the main clone and the sandboxes (`diskPaths`, one `statfs` per volume; no folder is listed or measured), and Unity,
the game and the tools write their own data there as they run. The portal's own clean-up (`server/index.ts`) runs on the
portal's Linux VM, with no worker root.

**The daemon's own rules, by place** (the audit asked for in w896; `server/installFolderFence.test.ts` pins this table for
a root-install shape). Before w896 every row below the first removed things on C: that FF Factory does not keep inside the
root. Now only the first group removes anything on a machine with a root.

| Group | Rules (`id`) | Where | Now |
|---|---|---|---|
| **inside the root** | agent temp, temp scratch, agent clones, old temp (`agent-temp`, `temp-scratch`, `temp-clones`, `temp-old`), Claude Code task files (`claude-edit-diff`, `claude-temp`) in the agents' temp, the sandboxes' `Builds`, `Temp` and `Logs` (`sandbox-builds`, stale output), the nightly lab, player slots and agent worktrees under the root | `<root>/tmp` (the agents' `TMP`), `<root>/sandboxes`, `<root>/players`, `<root>/nightly` | removed, as before |
| system temp, crash dumps | the same `temp-*` and `claude-*` rules on `%TEMP%` / `/tmp`, `unity-crashes`, `crash-dumps`, `diagnostic-reports` | `%LOCALAPPDATA%\Temp`, `%LOCALAPPDATA%\CrashDumps`, `~/Library/Logs` | **listed, not removed** |
| Unity's own stores | `unity-logs`, `unity-gi-cache`, `unity-cache`, `unity-cache-low` | `%LOCALAPPDATA%\Unity`, `LocalLow\Unity\Caches\GiCache`, `~/Library/Unity` | **listed** |
| tool caches | `npx`, `npm-cache`, `nuget-http`, `pip-cache`, `uv-cache`, `go-build-cache`, `homebrew-cache`, `xcode-derived`, `playwright`, `edge-webview` | the user's profile and `~/Library` | **listed** |
| the game's data folder | `playtest-sessions` | `LocalLow\Never Games\finalfactory*\PlaytestSessions` | **listed** |
| other | `worker-archives` (`~/ff-worker`), `actions-work` (runner job folders), `stale-library` (Unity Libraries of projects under the home folder) | the home folder, `C:\` | **listed** |
| own leftovers outside the root | player slots outside the root (the old default places are gone, 2026-10-10), Unity editors in Unity Hub's folders, worktrees of a clone outside the root | | **listed** |

Since w1755, on a **Windows** machine with a root every row below the first is **not read at all** (`rulesOnInstallDrive`):
those folders are on C:, and the `playtest-sessions` row is in Never Games, which nothing modifies. On macOS and Linux they
are still listed.

A machine **without** a root (the portal's own host, an install from before w513) is not fenced: nothing tells the daemon
which folder is the worker's. Nothing is configurable: a person who wants a rule outside the root back says so, and it
comes back as a named exception in this table. Flagged for lothsahn: on a root machine nothing now empties the Unity,
npm, NuGet, Playwright and crash-dump stores on C: by itself (they were the hourly rules above); they grow until someone
moves them inside the root or approves an exception.

**What the guard does not see**: a script, `python shutil.rmtree`, a variable it cannot expand (`rm $X`), a `$(...)`
value, a path on a mount it cannot map. It is a seatbelt like the rest of `server/guard.ts`; the instructions carry the rule,
the guard catches the plain commands. It judges sandbox workers only (`workerRoot` is in their launch spec). It applies to
every request, not only a clean-up one: a session's guard is fixed when it starts and a request can be handed to it later,
and no ledger field says which requests are clean-ups, so "during a clean-up request" cannot be told apart. A worker has
no other reason to delete outside its folder; the one it does have, the save copy it put in the game's saves folder, is
allowed: one entry named after its own temp folder (`ffa-<session>-<name>`, the tag read from its shell's TMPDIR), never
`saves/*`, another session's copy, a person's save or a path written with `..`, in the saves folder of Windows
(`AppData/LocalLow`), Linux (`~/.config/unity3d`) or macOS (`Library/Application Support`). Its words are read as the shell
reads them: `~/.config/unity3d/"Never Games"/...` and `Never\ Games` are one path (w1505: worker c1687d63 was refused its own
copy twice because the fence cut the path at the space); an unquoted space is two paths, so that form stays refused.

**What a clean-up worker reports for what is outside the root**, each with a size (`du`, `Get-ChildItem | Measure-Object`):
Unity Hub's editors and installers; `%LOCALAPPDATA%\Unity` (logs, package cache, licences); `LocalLow\Unity\Caches\GiCache`;
`LocalLow\Never Games\finalfactory` (saves, `DeterminismAudit`, `AgentControl`, `TestResults.xml`, `PlaytestSessions`);
`~/.claude` (transcripts, plugins); dotnet workload temp; the system temp; the npm, NuGet, pip, uv and Playwright caches;
Windows crash dumps. For each: which setting or script makes FF Factory write there, and whether a variable could move it
inside the root (candidates, not verified here: `NUGET_PACKAGES`, `npm_config_cache`, `PLAYWRIGHT_BROWSERS_PATH`,
`DOTNET_CLI_HOME`, `PIP_CACHE_DIR`, `CLAUDE_CONFIG_DIR`; Unity's own folders have none, [worker-root.md](worker-root.md)
section 2). Moving one is a request for lothsahn to decide, not clean-up work. Moved since (w5281, lothsahn): uv's cache
(`UV_CACHE_DIR=<root>/cache/uv`, pruned daily by the daemon with `uv cache prune`, hourly below the soft threshold;
`machine/sharedCaches.ts`) and the game's determinism audits (`FF_DETERMINISM_AUDIT_DIR=<root>/cache/determinism-audit`,
kept to 40 runs and 10 GB by the game's own `NetworkDeterminismAuditRetention`; no clean-up pass deletes a path with `audit`
in it). Both are set in the daemon's `rootEnv`, so every agent, editor, player and batch run it starts gets them; what
already sits at the old places (`~/.cache/uv`, the game data folder's `DeterminismAudit`) stays until a person says it goes.

### Sandbox Library caches: trim on release (w898)

Lothsahn (2026-10-10): "almost all the space is in the work folder, specifically in the BuildCache and BurstCache folders of
the various sandboxes", then: "I would like the harness to trim the burst cache and build cache when a worker releases a
slot. The worker should not have to do this--it should be built into the code", and "Slots should have a new state called
'cleanup' and the dispatcher should not allocate workers to cleanup. Once the trim finishes, the slot should go idle".

**Measured (lothdesktop, 2026-10-10).** `Library/BuildCache` 6.2-12.7 GB and `Library/BurstCache` 4.8-6.7 GB in each of the six
sandboxes (87 GB; a fresh seed holds 0.7 and 2.5). Unity never removes entries, so every code change adds some. NTFS keeps
last-access times (`disablelastaccess` 2) but a build reads the whole BuildCache, so only write times tell old from current:
about half of each cache was written more than 2 days before. One commit's working set is small: after a build from
nothing, BuildCache is 0.4 GB and BurstCache 3.2 GB. Player build of one commit in slot6 (`scripts/nightly/build_player.sh`,
Burst SSE2+SSE4, no other build running): fully warm 112 s; with every file older than a day pruned (6.3 GB) 106 s; both caches
removed (the rest of `Library` warm) 530 s, 5 times longer. A wipe costs that on the next worker's first build; a trim does not.

**Measured again (w2752, lothdesktop/slot5, 2026-11-01, commit c5fb73c0 of the game; the build legs under an exclusive bench
ticket, the editor legs beside two other editors, machine 28 to 69 % busy).** Lothsahn: "Doesn't deleting the burst caches make
the next startup really slow and use a lot of CPU?", then "A cold unity station is quite slow so we should make sure to not do it
often. LothDszktop is almost always at full CPU and doesn't have any to spare." Player build (`build_player.sh`, win):
`BuildCache` and `BurstCache` both absent 534 s and 3,844 CPU-seconds (7.2 cores); warm right after 131 s and 208 CPU-seconds,
18 times less CPU. Editor open + play (`unity start`, bridge up, play): `BurstCache` absent, ready in 25 s but Burst then
recompiles `JIT` (84 files, 2.1 GB) in the background for about 3.5 min, 2,389 CPU-seconds over the 311 s watched (7.7 cores);
warm, 252 CPU-seconds over 176 s. A cold `BurstCache/Windows-Intel` after one build: one 95 MB `.dll`+`.pdb` pair and 3.3 GB
of `Hashes`. A warm build wrote nothing in `BuildCache` and no Burst library: a reused entry keeps its old write time, and V:
(ReFS) updates no access times, so write time cannot tell a reused entry from a dead one.

**The trim** (`server/cacheTrim.ts`, `staleCacheEntries`, `TRIM_DEFAULTS`; w2752 replaced the w898 file-age trim): only what
nothing current uses, and never a live cache whole. `BurstCache/<target>` (every folder but `JIT`): the `<hash>.dll`/`.pdb`
pairs of all but the newest `playerBuildsKept` 2 player builds (Burst checks an entry before it reuses one and compiles again on
a miss); the manifest, `Hashes` and `AotSettings_*.hash` stay. `BuildCache`: whole entry folders `<2 hex>/<hash>/<version>`,
the Scriptable Build Pipeline's own prune unit (a single file removed failed a build, w1211): every folder the newest build wrote
(within an hour of the newest write) stays, then the newest up to `buildCacheGB` 2 (one commit's build writes 0.4 GB), the rest
goes. Never: `BurstCache/JIT` by the trim (no write-time sign of which entries the editor still uses; `ff-leftovers` alone judges it by access time, below), `PlayerDataCache`, `EntitySceneBundles`
(w1576 dropped those whole after 24 h: no longer; its superseded archives have a rule of their own since w10378, under Backstop), `Artifacts`,
`Bee`, `ScriptAssemblies`, `PackageCache`. A dry run on lothdesktop the same day: slot2 3.2 GB stale (0.9 GB of Burst player
builds, 10 of 12, and 2.3 GB of BuildCache), slot4 0.09 GB, the other four nothing. Gives up after 10 min. **When**:
`SandboxPool.trimReleased`
(`machine/sandboxes.ts`) watches each sandbox's live agents (the daemon's own sessions, `liveIn`) at every 30 s look and trims the
moment the last one is gone, whichever way the worker left (request closed, a wait for CI or a person, a stop, the idle
reaper): the portal needs no new message. **State**: the sandbox is `cleanup` (`SandboxStatus`) from that moment: not free
(`Agents.free`, the capacity count and placement all need `ready`), refused by `startWorker`, by the daemon's start check and by
editor starts and branch switches, shown as `cleanup` in `list_sandboxes` and "Cleanup" on the dashboard; it is `ready` again
when the trim ends. **Safety**: never with an agent live there, a pool editor up, or `Temp/UnityLockfile` present (an editor or a
batchmode build); a release with the editor up waits (`pendingTrim`) and trims after the editor stops; a trim stops between
two files when a lock file appears. **Failure**: a hung, failing or slow trim is cut off after `timeoutMs`, the sandbox goes
back to `ready` and the pool logs why (and tells the orchestrator when it stopped early); a daemon restart reads `cleanup` back
as `ready`. `daemon.json` `sandboxCacheTrim` sets the limits or `false` for never.

**A run of its worker still there** (w6378, `machine/liveRunGuard.ts`): "no live agent" is the trim's only test of the
worker, and a run the worker started in the background (a nightly e2e, `nohup ... & disown`; a unity-slot batch build; a
loose batchmode Unity) is no agent. On 2026-11-27 the nightly of w6357 waited for its bench turn in lothdesktop/slot2 when its
worker's check-in came at 10:00:56Z: the portal restarted the idle worker on the machine's new code (w1166 codeMove), the old
host closed, and the next look trimmed slot2 (`cleanup`, the new host refused at 10:00:59Z) and its release sweep removed
`Builds/cache/b19302c0...-win`, the night's own player build, at 10:01:57Z. Now every trim, pool release and delete first looks
for such runs (`Daemon.liveRunIn`: `nightsIn`, `slotRunsFor`, `batchUnityIn`, the same looks as a branch switch's refusal,
`machine/switchHolds.ts`) and logs `WARNING sandbox <id>: <what> while a run of its worker still lives there: <runs>.
liveRunGuard warn: it goes ahead as before`. Warn only (lothsahn's lockout rule): nothing waits for the look (it is cut off
after 30 s; a failed look is logged) and the trim, sweep and release go ahead unchanged. `daemon.json` `liveRunGuard`: `warn`
(unset: the default) or `off` (no look; the way back, set remotely with `ops_worker machine_update live_run_guard off` or the
installer's `--live-run-guard` / `-LiveRunGuard`). The later, separately reviewed step keeps the sandbox (no trim, sweep or
release, the trim kept pending) while a run lives there.

**Backstop** (`cleanupRules`, for sandboxes nobody releases): `sandbox-lib-cache-stale` takes the same stale entries in every
pass, once nothing in the two caches was written for an hour, no `Temp/UnityLockfile` is there and no agent uses the sandbox.
Beside it, `sandbox-lib-jit-idle` (w9081) takes the editor's Burst JIT libraries (`Library/BurstCache/JIT`, `<hash>.so`,
`.bundle` or `.dll` with their debug files) nobody loaded for 14 days (cacheTrim.ts `idleJitEntries`), under the same conditions,
as one item per sandbox whose log line names the JIT folder and the bytes freed. On a volume that keeps no access times (V: on
Windows, a noatime mount) it takes nothing. Before it only `ff-leftovers` reached them: biscuit's slot1 kept 20.7 GB of idle
Linux `.so` files through every pass (2026-12-12). `ff-leftovers` keeps a sandbox's cache entries only while the project is held
open (cleanupFolders.ts `projectHolder`): a Unity editor, batchmode build or editor helper naming the sandbox, or a process
working inside it. A command line that only names the path, such as a script run from the checkout or a `du`, does not keep them.
**Scene archives of earlier builds**, `sandbox-lib-scene-archives` (w10378, cacheTrim.ts `supersededArchives`): only in a low
pass, under the same conditions, the hash-named files in `Library/EntitySceneBundles/ContentArchives` that the sandbox's last
player build does not name in its own `archive_dependencies.txt`. They go last in the pass, oldest first over all sandboxes, and
each is checked again right before it goes: free space still short, no editor or build, still not named, no link on the way. No
record, one cut short, or one that names an archive that is not there: nothing goes. Each is unlinked where it is, so an
interrupted pass leaves it whole or gone. The portal's `machines.cleanup.staleOutput.sceneArchives` decides:
`on` (the default since w10337) removes them, `warn` (the way back) measures them and logs them as planned (`portal_logs` cleanup),
`off` does not look. With the stale-output `mode` not `on`, or a value that is none of the three, they are only logged. The setting is
read again before each removal, so `warn` or `off` also stops a pass that is already removing. It holds for all connected computers at
once. Setting `machines.cleanup.staleOutput` replaces the whole block: name `sceneArchives` again when you change another key in
it, or the default (`on`) is back.
Why this is safe, with the builds that measured it: `docs/sandbox-disk.md`, "Scene archives".
**Last resort**, `sandbox-lib-cache-last-resort`: only while free space is below the critical line (the pool's
`disk_critical_gb`, `CleanupSettings.criticalFreeGB`, or a `critical` trigger; an asked or low-space pass is not enough), the two
caches whole of the one idle sandbox whose project was opened longest ago, costing its next build the cold numbers above. Before
w2752 a pass wiped whole caches after 48 h unused, over 6 GB, and in every idle sandbox while space was low. Every entry is
renamed first, so one with an open file is skipped.

**A lock a dead editor left** (w10337, `server/staleLock.ts`): `Temp/UnityLockfile` alone no longer keeps a project's stale
cache entries. It counts as stale when the running processes could be read, no Unity process names the project, no editor runs
without naming one, and `Temp` was not written for 24 h; any doubt keeps it held. The scene-archive rule goes by the same
verdict, in the plan and with a fresh process list right before each removal, under its own `sceneArchives` setting (w10378:
biscuit's slot1 kept 18.95 GiB of old archives behind a dead editor's lock, 2026-12-23). For the other stale entries, for now
the pass only logs `Unity lock looks stale` and keeps the entries, until those lines were read; `ffuFloorMode` `"off"` reads the
file alone, as before. The last-resort rule that takes a project's caches whole still goes by the file.

**Seeds.** A new sandbox's Library comes from the configured `librarySeed`, which keeps its caches (a warm start; lothdesktop's is
0.7 + 2.5 GB). When the seed is missing the copy falls back to the main clone's or a sandbox's Library, and now leaves their
`BuildCache` and `BurstCache` behind (`copyTree` `exclude`; robocopy `/XD`, elsewhere removed after the copy). D: on lothdesktop is NTFS,
so copies are full; a block-cloning volume (w900's Dev Drive) would make the six copies share blocks but not stop each from growing.

**`ff-leftovers` on the seed and on idle JIT (w5280).** Lothsahn asked (m5, 2026-11-23, w5198 then w5280) for the stale Library
entries of free sandboxes and the seed to show as DELETE in `ff-leftovers folders` while the caches stay warm. Two rules:
- **The seed** (`librarySeed`, which the daemon now writes into the clean-up facts, else the install's own `seed/Library` when it exists: m5's pool named no seed on 2026-11-23 while that folder held 90 GB): the same `staleCacheEntries` as a released
  sandbox (superseded Burst player builds, BuildCache folders past the newest build and 2 GB), kind `seed-library`. Never its JIT,
  a cache whole or anything else in it; nothing at all while a process names the seed (copyTree's `cp`/robocopy of a sandbox clone
  does) or the process list is unknown. A seed inside a sandbox or beside `.git`/`Assets`/`ProjectSettings` is no seed. `remove`'s
  fence lets through only entries inside the two caches. Measured on m5, 2026-11-23: 28.5 GB stale of 60.6 GB in the two caches
  (BuildCache 18.0, macOS-Intel 6.3, macOS-Arm 3.2, Windows-Intel 1.0). Sandboxes cloned from it with `cp -c` share blocks, so a
  removal frees only blocks no sandbox still shares: measure `df` before and after, not the row's size.
- **Idle JIT** (`idleJitEntries`, sandboxes only): a `BurstCache/JIT/<hash>.bundle` with its `.bundle.dSYM` that nobody loaded for
  `JIT_IDLE_DAYS` 14 days, by the newest of access and write time. The manifest and `Hashes` stay; a missing bundle is compiled
  again on its next use. Only where the volume records reads (some entry read an hour or more after it was written): APFS on m5 does
  (a bundle written on Oct 5 read on Nov 13), NTFS on lothdesktop's V: does not, and there nothing is judged idle. Write time
  misjudged it: w5198 counted 5 GB of JIT "older than 14 days" by write time, while by access time slot3 had none idle and slot1
  93 of 177 (327 MB). The seed's 1,589 bundles were all read in some sandbox within 14 days, so the seed's JIT stays whole.

**The daemon trims the seed itself (w8391).** On m3, 2026-12-05, `ff-leftovers remove` failed with EPERM on all 422 stale
`seed/Library/BuildCache` rows `folders` listed (8.3 GB), and ENOTEMPTY on one more. The cause was not the files (owned by the user,
writable, no flags) but the fence: the shared lock (w5615, machine/sharedLockPaths.ts) keeps `seed` read-only to fenced workers on
every OS (Seatbelt on macOS, Landlock on Linux, the Medium label on Windows); measured from a worker, even `touch seed/x` is
"Operation not permitted". So the seed's stale entries are now the daemon's: every clean-up pass (and a `machine_cleanup` pass)
runs `trimSeedLibrary` (machine/daemon.ts), the released-sandbox rule (`trimLibraryCaches`: the newest build's entries, the newest
2 GB of BuildCache and the newest two Burst player builds stay; JIT never goes) as a marked daemon write in the locked folder,
skipped while a sandbox's Library is copied from the seed (`SandboxPool.copyingFromSeed`) or any process names it. The daemon
writes `seedTrim: true` into the clean-up facts; with it `folders` lists the stale entries as one KEEP row on the seed and `check`
judges each KEEP, so no worker is shown a DELETE row it cannot delete. A daemon without it keeps the w5280 rows.

**A seed nobody seeds from goes (w10337).** `<root>/seed/Library` is read only when the pool's `librarySeed` names it; without
that setting a new game sandbox copies the main clone's Library, else a ready sandbox's. On m3, 2026-12-24, the unnamed seed
held 14.0 GB (private bytes, w10893) while FFU builds waited for disk. Each clean-up pass now judges it (`machine/unusedSeed.ts`,
every OS): it goes once the portal's settings have named no seed there for 24 hours on end (one hour while the disk is low), another warm Library is there to seed
from (one an editor imported), it is a real folder in the install folder with nothing but its build caches written in that time, no process names it, and
no copy or trim of it runs. daemon.json `unusedSeedMode`: `warn` logs `clean-up: would remove the Library seed …`
with its size, `on` (the default) renames it and deletes it after the pass, `off` does neither.
A seed put there anew starts its own day, and a `librarySeed` that names a folder that is not there keeps it. daemon.json's own
`librarySeed` does not: the portal's settings are the ones in force, and the log line names the difference. The way back: set `off`, copy a ready sandbox's Library to
`<root>/seed/Library` with its editor stopped, and name it in the pool's `librarySeed` (a named seed is never judged unused).

## 6. Crash-safe data files

On 2026-09-30 BEAST hard-crashed (a WHEA hardware error) while the server was saving `data/state.json`. The save wrote a
temp file and renamed it over the old one, but never flushed it to disk: after the crash the rename was there and the
data was not, so `state.json` was 4.4 MB of zero bytes. Every start failed to parse it, the supervisor backed off, and
the portal stayed down until someone restored the file from a shadow copy of 13:04:57, losing the 16 minutes after it.

**Writes** (`server/durable.ts` `writeFileDurable`). A temp file, fsynced, renamed over the old file, then the folder
fsynced (not on Windows, where NTFS journals the rename itself). A crash at any moment leaves the old version or the new
one, never a torn or zeroed file. The earlier versions stay beside it:

| Version | What it is | Age after a crash |
|---|---|---|
| `state.json.1` | the save before the current one (a hard link, not a copy) | seconds |
| `state.json.2` | takes the old `.1` at most once a minute | up to a minute |
| `state.json.3` | takes the old `.2` at most every 10 minutes | 1 to 11 minutes |

So a failure that damaged every recent write still leaves an older good one.

**Off the event loop** (w11167, `server/writeLane.ts`, `server/fileStamps.ts`). On 2026-12-24 one `close()` of a cell's
account snapshot took 90.3 s on BEAST, and the cell answered nothing for as long. So a running portal (the hub or a cell)
hands its regular writes to one write thread: the JSON files it saves, transcript lines, the meter, spend and usage records.
Writes of one file run in the order they were made (there is no promise between files); a whole-file write that still waits takes the newer content, and transcript lines
that wait go as one append. A read in the portal sees what is still waiting. Transcript lines and chat images the disk refuses are tried
again until they land; lines whose folder is gone are given up and logged. A stop waits up to 5 minutes for all of it (whoever
stops the portal may end it sooner: the restart script after 60 s, systemd after 75 s), says which files it waits for, and writes them itself when the thread is dead or never started; files the disk still refuses after
10 s are named in the log and lost. A process killed during a stall loses what was waiting, as a crash always lost the newest
second, never a line from the middle. The questions
"did this file change?" (`users.json`, the vault, a cell's hub secret, `restart.request`, the machine rollout's marker) are answered from a look a second
thread takes each second, so a change by `fffctl` or a script (a login or a key taken away included) shows within
about a second, or once the disk answers. No answer is older than 5 minutes: past that, whoever asks looks itself.
A sign-in and a set-password link first wait for a new look, so a login or password made a moment ago counts at once, and an
edit of logins, keys, devices or account sharing starts from the file as it is now, so it never writes over what `fffctl` just wrote.
Command-line tools and tests write in place; `FF_WRITE_THREAD=off` in the portal's environment makes the portal do so too.
The page's files, the start's check for an earlier secret scrub and a cell's search for its updater (`server/cellUpdate.ts`) are read
without holding it too. Some rare calls stay on the event loop: writing a person's settings and logins, the vault's own file, the list of attachments,
reports and timed runs; reading a changed file once, and a chat's transcript when it is first opened; starting an agent. `server/diskStall.test.ts` holds a real cell's file calls and checks that it still answers.

**Loads** (`readJsonDurable`). A file is good when it is not empty, not zero bytes, parses, and passes its schema check
(`state.json`: its lists, and an id on every entry). A damaged file is moved aside as `<name>.damaged-<time>` (never
deleted), the newest good version is written back in its place, and the server starts from it. When nothing good is
left, that file starts empty and the log says so in capitals. Every recovery goes into the restart summary the
dispatcher gets, a push ("Data restored after a crash") and a message to the owner's own orchestrator: which file, what
was wrong with it, which version was restored, when that version was saved and how much was lost. A restored `work.json`
moves its numbering on by 100, so a work item number the lost version handed out is not reused.

**How much a crash loses.** `state.json` is written at most 200 ms after a change and at most once a second, however
busy the agents are. (The old save restarted a 200 ms timer on every change, so a steady stream of session updates
could postpone it indefinitely.) The main thread serializes the state; the write and the fsync run off it.
`node scripts/bench-state-save.ts` measures it:

| Where | Sessions (size) | Main thread per save | Write + fsync (off the main thread) |
|---|---|---|---|
| BEAST (i9-14900KF, Windows) | 7,265 (5.7 MB) | 12 ms serialize, 17 ms worst stall | 23 ms |
| BEAST | 12,000 (9.5 MB) | 23 ms serialize, 24 ms worst stall | 35 ms |
| M3 Pro (BEAST's real state.json) | 7,265 (4.4 MB) | 5 ms serialize, 9 ms worst stall | 17 ms |

At most one save a second, that is under 2 % of the main thread at BEAST's size. A crash loses about a second of
`state.json`; if the disk lost the last write anyway, it goes back to `.1`, seconds earlier.

**Files covered.** `state.json` (sandboxes, sessions, standing agents, delegations, machines, settings), `work.json`
(the ledger), `intake.json`, `max.json`, `providers/*.json`, `users.json`, `api-keys.json`, `auth-sessions.json`,
`machine-tokens.json`, `wakes.json`, `usage.json`, `spend.json`, `spend-days.json`, `push-subscriptions.json`, `vapid.json`,
`outside-watch.json`, `resume.json`, `alive.json`, `restart.pending.json`, and `config.json`
(whose `config.json.prev` counts as one more version). Transcripts stay append-only: a rewrite (a permission decision,
the secret scrub) is crash-safe without versions, the first append after a start completes a line a crash tore, and
zero bytes a crash left in one are skipped.

**Orchestrator memory.** Claude Code writes those files itself, so the app keeps copies instead:
`<memory root>.backup/1` to `3`, taken at start and every 10 minutes when something changed. They are copies, not hard
links: the memory guard refuses to write a hard-linked file. At startup a memory file left empty or zeroed gets its
newest good copy back and the damaged one moves to `<memory root>.backup/damaged/`. A damaged file is never backed up
over its good copy.

**The supervisor** (`scripts/supervise.ps1`) backs off at most a minute in a crash loop (it was 5), and its log line
names the error that ended each run. A damaged data file no longer causes a loop.

**Tests:** `server/durable.test.ts` (zeroed, cut off, partly written and empty files, every recent version damaged, a
writer killed at random six times mid-write, background saves under a steady stream of changes) and
`server/crashRecovery.test.ts` (the store, transcripts, memory, and the real server started on a zeroed `state.json` and
`users.json`, which comes up, answers and reports the recovery).
