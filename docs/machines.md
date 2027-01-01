# Machines: agents on the user's Macs and Windows PCs

A machine is a whole computer the portal can run agents on. The portal itself runs only the orchestrators and the
dispatcher (w510, 2026-10-06): every worker, sandbox, Unity editor and standing agent runs under a machine's daemon,
and the portal's own computer can be one too ([beast-machine.md](beast-machine.md)). Every worker runs in one of
a machine's sandboxes, worktrees of its main game clone in its `sandbox_root` ([Machine sandboxes](#machine-sandboxes));
no agent works in the main clone, the one the user uses (w536). Machines are Macs (the daemon is a LaunchAgent), Windows PCs (the
daemon is a scheduled task at the user's logon, [below](#windows-machines)) or Linux PCs (a systemd user service, installed on
the PC with its worker installer only: [worker-install.md](worker-install.md#linux)), with ids such as `m5` or
`lothdesktop`. Ids are lower-case letters, digits and dashes; one given with capitals (`LothDesktop`) is
stored lower-case and shown as typed, and either spelling works in every tool.

The rest of this page describes the Macs; [Windows machines](#windows-machines) says what differs.

## Requirements

| | on each Mac |
|---|---|
| Reachable | `ssh <host alias>` from the portal host with an existing key, no password prompt |
| Game clone | a clone of the game repo (the one in config `repo.url`) under the home folder, found by its `origin` URL, or pass its path to `add_machine` |
| Claude Code | installed for the user. Portal-run agents run on a vault token (w1078), so a login is not needed for them; the user's own sessions keep theirs |
| node | 22.6 or newer (versions without native TypeScript support run with `--experimental-strip-types`); the newest node on the PATH the user's own zsh sets up, or in common install locations, is used |
| Portal URL | a public URL for the portal, e.g. the Tailscale Funnel URL `https://<host>.<tailnet>.ts.net` (config `publicUrl`, or given to `add_machine`) |
| Sleep | set to never, or agents stop when the Mac sleeps (the daemon holds `caffeinate -i` only while agents run) |

A Windows PC needs the same (reachable over ssh with a key, a clone, Claude Code, node 22.6+) plus git and
OpenSSH Server: its owner's checklist is in [Setting up a Windows PC](#setting-up-a-windows-pc-for-its-owner).

The portal can listen on `127.0.0.1` only. The Macs reach it through its public URL, not a tailnet IP.

Files people attach to messages reach a machine's agents through its daemon, which fetches each one from the portal
with its machine token into `Inbox/` of the agent's working folder before the message goes on (protocol 7,
[attachments.md](attachments.md#machines)).

## Design: a daemon that connects out

Each Mac runs `machine/daemon.ts` as a **LaunchAgent** (`com.fffactory.daemon`, in the user's GUI
session). It opens a WebSocket to `wss://<portal>/machine` with a per-machine token, and runs Agent
SDK sessions locally with the same `AgentSession` code the portal uses, streaming every transcript
event and session update back. The portal keeps the record (state.json, transcripts) exactly as for
sandbox workers, so the UI, the orchestrator's tools and transcripts do not care where an agent runs.

Why not drive sessions over ssh: an ssh session cannot read the login keychain, so Claude Code on
a Mac often looks logged out there, and an ssh connection dies with every sleep or network change. A
LaunchAgent runs in the logged-in session (keychain, the user's `claude` and plugins), starts at
login, restarts if it dies, and reconnects by itself: every ~2 s for the first two minutes after a drop
(a portal restart takes 20-60 s; a refused attempt, such as the proxy's 502 while the portal is down,
ends at once), then backing off to 30 s; a ping every 20 s, and a dead connection is dropped after 45 s
without a pong. Either side judges the other only on a heartbeat that ran on time: a beat that comes more than 10 s late
means its own event loop was blocked, so it pings and judges on the next beat (`linkBeat`, `server/loopWatch.ts`; the
portal since w1377, the daemon since w4926, after BEAST dropped eight times in 96 minutes on 2026-11-20). The daemon's side beat (w8416, `machine/linkBeat.ts`, `server/sideBeat.ts`) keeps the link through a main loop held inside one long native call, which no stack read or priority reaches (BEAST, 2026-12-05: 45 to 186 s inside a file call while CPU-hog legs ran): a thread of its own POSTs `/machine/beat` `{ mainAgeMs }` with the machine's token every 10 s once the main loop is 15 s late, and the portal keeps a link whose pongs stopped while that beat is under 30 s old and the hold under 170 s (`SIDE_KEEP_MS`, just under the freeze watch's kill). Its log lines are `link beat: ...` in daemon.log and `the link is kept (w8416)` in the portal's; `FF_LINK_BEAT=off` turns the thread off. The daemon's own
loop watch writes `event loop: blocked for N s ...: the daemon answered nothing meanwhile` to daemon.log for any block of
5 s or more, and a 10-minute summary line. That line comes only once the block is over, so the freeze watch
(`machine/freezeWatch.ts`, w6555) says it during one: a thread of the daemon's own, with an event loop of its own, reads a
beat the main loop writes once a second. Once `freezeWatch.afterMin` minutes (daemon.json, default 3) pass with no beat it
writes `event loop: frozen for N s so far ...: the daemon answers nothing` straight to daemon.log, then
`event loop: frozen: the daemon's main thread is in <function (file:line)> < ...`, the stack V8 gives at the main thread's
next JavaScript step (the in-process inspector, no port), and both again every `repeatMin` (default 5) while it lasts. On
2026-11-27 BEAST's daemon held its loop 891 s in a synchronous realpath (w6546) and its log said nothing for those 15 minutes.
Once a freeze reaches `exitMin` (default 3) the watch writes `... ending it so its supervisor starts a fresh one`, reads the
stack once more (5 s at most), looks again, and ends the process with SIGKILL (TerminateProcess on Windows), since a frozen
main thread runs no exit of its own: `event loop: ending the daemon now (SIGKILL)` is its last line. A loop that came free
in that moment is left running (`came free before it was ended`; the last look waits two beats), and a gap the watch's own
thread shares (the computer slept, the clock jumped) is no freeze: a freeze is counted from the later of the last beat
and that wake. Its supervisor starts a fresh daemon: `run-daemon.ps1`
restarts on every exit but 75, 10 s later after a run of over 5 minutes (`server/machineDeployWin.ts`); a Mac's LaunchAgent
has KeepAlive true and ThrottleInterval 10 (`server/machineDeploy.ts`); Linux's unit has `Restart=always`, `RestartSec=10`
and `KillMode=process` (`server/machineDeployLinux.ts`). Agent hosts run detached in their own process group, so they and
their editors run on and the fresh daemon finds them, as after a daemon update. `freezeWatch: { exitMin: false }` or
`FF_FREEZE_WATCH=log` only logs; `freezeWatch: false` or `FF_FREEZE_WATCH=off` turns the watch off. Before BEAST froze (2026-11-28) agent hosts failed to start three times in eleven minutes, so the daemon counts its agent hosts' starts across all sandboxes (`machine/startStreak.ts`, w6784): 3 failed in a row (an error from the spawn, or no heartbeat in 60 s) log one `early warning (w6784, warn-only)` line in daemon.log, again every 3 further failures, and a host that comes alive logs `early warning cleared`. It only logs. If a daemon still has not come back 2 minutes after the portal started or after it
dropped, and its Mac answers ssh, the portal redeploys it by itself (as `add_machine` does), at most
every 30 minutes and never while its agents are running. So after a restart, give daemons a minute
before redeploying by hand.

The folder checks and small file reads that a slow disk held longest (LothDesktop, 2026-12-23: 61.5 s in one realpath) run on
a thread of their own (w10397, `server/fsChecks.ts` `offLoop`): the same synchronous checks, asked one at a time. A lost thread
rejects what was asked and the next ask starts another; no check falls back to the event loop. New daemon code that asks
`isLink`, `readRegularText` or `ownFolderUnder` on a timer or per runner goes through it.
A sandbox agent's start does the same for its slots' ports, its own Git and its folders (`Daemon.prepareRun`, up to 42.4 s
before): `HostedSession` keeps the message, and any stop or interrupt, until they are done, and `runSpec` uses each answer
once, within a minute. What could not be prepared is done by `runSpec` itself.

The looks made every few seconds have a thread of their own (w10397, `server/fsChecks.ts` `quickLook`): the bench queue's
tickets, read every 2 s for every timer that asks (`machine/ticketLook.ts`), and the Unity memory claims (`machine/memClaims.ts`).

No repeating timer of the daemon reads or writes a file on its event loop, on any OS (w11816 for the Windows-only ones, w11820
for the rest). A timer that decides from what is on disk (which agent host lives, which sandbox a worker holds, what a night run
or an ffu slot keeps) reads all of it first, off the loop, and then decides in one step with nothing awaited in between. What must
hold at the moment of a delete is asked again right before it, in the same step as the delete. A look that is late keeps the last
answer; facts of another daemon keep their own age, so past `SHARED_ROOT.MAX_AGE_MS` everything it may use is kept.
`machine/timersNoSync.test.ts` runs the timers and fails on a sync file call or child process in one: a new timer awaits
`fs.promises` or a `startCheck` op, or says in that test's `KNOWN` why not (empty since w11820).

The daemon's start-up steps that ask where a path really is run on threads too (w11127, `server/startChecks.ts` `startCheck`):
the slot homes, the player lease sweep, what deleted light folders left, and the hello's tool probes. On BEAST (2026-12-24) a
few such asks took 43 to 109 s each in the minutes after a restart, and the step that made one held the daemon as long. Each
step runs whole on the thread, in one of seven lanes: `soon` for what the hello or an agent start waits for, `sweep` for the
background, `audit` for the two Windows audits' looks each minute (w11816), `lfs` for a sandbox's LFS objects, `tools` for where the pinned tools are (`Daemon.lookAtPinnedTools`), `notes` for the small files the timers
read and write (an agent host's heartbeat, the checkout pin, the bench queue's priorities, the clean-up's marker, turn and log), and `fence` for the Low labelling's link
checks and for hashing, copying and removing the Low copies (one link check there took 57.6 s, 2026-12-24 18:20Z). The daemon's log is written
by a thread of its own too (`machine/logThread.ts`; one line held the loop 6.0 s, 2026-12-25 00:01Z; `FF_LOG_THREAD=off` in daemon.json `env` turns it off). A link
check that could not be made fails the labelling, as a failed `icacls` does. The looks at `cache/slots` before a slot
cache is removed (the check right before the rename asks who uses the folder again, with nothing awaited in between), the CI runners'
folders, names, hook copies and start files, and the bench quiet's list of suspended processes ask there as well (w10397: up to 62.9 s
on LothDesktop, 2026-12-25). The sweeps of stopped and closed workers' clones
ask there too, and the poll of an agent's output asks its file's size without waiting. Starting an agent host writes its
folder and initial files (`place.json`, `creds.sha`, `lockenv.sha`, `daemon.offset`, `daemon.key`, `in.jsonl`, and on Linux
its scope and caps warning) on the spawn thread right before spawning the host (w11342; one write in `agentHost.start()` held
BEAST's loop for 5.6 s on 2026-12-25), while commands sent straight after `start()` wait in `cmdQueue` and land once, in
order. The read-log helper, a program that keeps running, is started and ended on a
thread of its own (`server/pipedChild.ts`). A hello waits 25 s at most for the tool probes; they follow it when they are done. An ask that takes 2 s or more
is a `file checks:` line in daemon.log with its number of file calls and its longest one. The plan usage request, which starts
a program, has a thread of its own too (`server/planUsage.ts`; it held the loop 12.7 s, 2026-12-25 03:34Z). New start-up or timer code that
calls `realpath` goes through one of them. Code that `ff-leftovers` runs as well (`unpushedWorkWhy` and what it calls) uses
`fs.promises` instead: that command ends when it is done, and a check thread would keep it.
So are the GitHub App tokens' files (`saveGhAppTokens`: the daemon keeps the last tokens in memory for a run that starts meanwhile) and the file reads of Windows' helper check (`readHelperBaseline`). The folder checks of the sandboxes' cache clones and the machine config's look each minute run there as well; the daemon's other small files (the ffu slot count, an agent host's `daemon.signalled`, `saved-on-github.txt`, Max's events, the Unity slot mailbox) are read and written with `fs.promises`.

**Limits of a git download (w11172).** Every fetch, clone and pull that `run()` or `ffu-slot` starts gets the limits of
`server/gitLimits.ts`: two threads and at most 1 GiB of pack files mapped per git program
on the receiving side. git's own defaults are up to half the cores
and no limit in practice: three helpers with those held 19 to 25 GB on BEAST on 2026-12-24, and a CI run there ran out of time. A
git a worker runs itself is not limited, nor are the daemon's fetches of its own small source (`machine/selfUpdate.ts`).

**A daemon stuck mid-exit (w6784).** A Windows process ended by TerminateProcess can stay in the kernel half-exited, with no
user code running and its handle never signalled: on 2026-11-28 BEAST's daemon was frozen 181 s at 07:41:20Z, the freeze
watch ended it at 07:41:25Z, and pid 16100 was still there hours later (two threads), with `run-daemon.ps1` waiting on it and
so starting nothing, about 15 WMI and perf-counter PowerShells hung beside it, and `machine_daemon start` answering
"started". What now happens (stage 1, warn only, #1570; stage 2, the recovery, w6784's second change):
- The daemon writes `logs\daemon-ending.json` (`{pid, at, why}`, `machine/freezeWatch.ts` `DAEMON_ENDING_MARKER`) just
  before the freeze watch's SIGKILL and at every exit it runs. The freeze watch's thread says
  `event loop: the daemon (pid N) is still running N s after its SIGKILL; trying it again` every 10 s (one timer) if it is
  still there to say it.
- `run-daemon.ps1` removes that file before each start and waits for the daemon in 5 s steps instead of one unbounded
  `WaitForExit()`. When the file names the running pid and is `SUPERVISOR_STUCK_AFTER_S` (120) s old, the supervisor ends
  the daemon again itself (through the process handle it holds from starting it, which a live daemon cannot refuse, then 15 s
  to go: the supervisor owns the kill and its check), and if it is still there
  writes `the daemon, pid N, is still there: it is stuck mid-exit; left behind, a fresh one starts beside it (w6784)` and
  starts a fresh daemon 10 s later. A left-behind pid is listed in `logs\supervisor.json` (`abandoned`) while it is there.
  Off switch, no reinstall: a file `supervisor-warn-only` in the daemon's folder; then it only logs `... it is stuck mid-exit;
  ... says warn only, so this supervisor goes on waiting for it` (stage 1's behaviour), and `has exited after all` if it does.
- A stuck process keeps its handles, daemon.log among them. A log the supervisor cannot move aside is left, and the next
  daemon writes `daemon.held1.log` (`daemon.err.held1.log`; `held2` and on for more), said in supervisor.log; the next
  rotation that can move them files every one as `daemon.log.<stamp>`, which log retention keeps and prunes as usual.
- **A start route without the Task Scheduler or WMI.** On BEAST both hung (`Get-ScheduledTask`, `schtasks` and the task's
  start all hung), and every other route went through them. The supervisor already runs in the user's interactive session
  (which Unity needs) and now rewrites `logs\supervisor.json` (`{pid, daemonPid, abandoned, at}`) every 5 s step, its back-off
  included. A `machine_daemon restart` over ssh (a daemon without a link) first asks a live supervisor (that file under 30 s
  old and its pid running) by writing `logs\daemon-restart-request.json`: the supervisor takes it at its next step, ends its
  daemon (left behind as above if it does not go) and starts a fresh one at once, and the restart answers `its supervisor (pid
  S) started a fresh daemon, pid N, in place of pid M, without the Task Scheduler`. A start asks it only while it has no
  daemon (it skips its back-off), else answers that the supervisor is live and has daemon pid M, and that a restart asks it for
  a fresh one. Only with no live supervisor, or none that answered in 60 s, does it go the old way (Stop-FFDaemon and the
  task). A machine whose supervisor is gone too still needs the task, or a logon: nothing else may start a program in a
  user's interactive session from an ssh session.
- `machine_daemon start` on Windows reads the task's state (in a child given 15 s, `Invoke-FFBounded`: `Get-ScheduledTask`
  is CIM) and the supervisor's last daemon first. A task already running answers `the FFFactoryDaemon task was already
  running, so this start changed nothing; its supervisor's last daemon is pid N, still running|gone` (Task Scheduler runs one
  instance), and with no daemon connected it adds that its supervisor or daemon is stuck.
- Stop-FFDaemon (stop, restart, deploy, unload) also asks every supervisor to end itself (w6862): it writes a fresh id into
  `logs\supervisor-stop.json`, and each supervisor ends, with its daemon, at its next 5 s step once the id is not the one it
  read at its own start (a supervisor started later runs on). It then waits up to 25 s for them. It asks only after the kill
  loop, once every step that can hang in WMI (w6784) has returned: a hang before that leaves the old daemon and its
  supervisor up, so a stuck stop never leaves a link-only machine with no supervisor (review w6866). On a PC or runner with UAC
  off the supervisor runs High and an update or unload job runs at Medium (w6662), which can neither read the supervisor's
  command line nor end it: the kill left it running, and it started the daemon again after its back-off (Worker update CI run
  46196699062: three supervisors outlived an unload over the link, and two started daemons 40 s later).
- Stop-FFDaemon (stop, restart, deploy) no longer refuses over a process that took its Stop-Process and is still there 15 s
  later: that process is stuck in the kernel and runs no code, so it cannot answer beside the next daemon (the w1918 refusal
  stays for one that refused Stop-Process). It is named in the answer: `pid(s) N took Stop-Process and are still there, stuck
  mid-exit (they run no code); left behind`.
  Not yet known (w6790): whether Windows answers that Stop-Process on a process already ending with access denied, which
  would file BEAST's kind of stuck pid as refused on this route; the supervisor's route (above) does not depend on it.
- A fresh daemon beside a stuck one would not yield to it: the newer-twin handshake (`machine/unitySlots.ts`, w1918) yields
  only to a twin with a later start whose `arbiter.json` is fresh (`ARBITER_FRESH_MS`), and a stuck process writes nothing;
  daemonRpc and the live port listen on port 0 (OS-picked), so nothing to bind twice.

**A machine that reboots itself when its daemon stays stuck (w6792).** lothsahn, 2026-11-28: "If the daemon is stuck, can
we reboot after 15minutes? That way it fixes any stuck issues?" When the recovery above has not brought back a working
daemon, a reboot is the one fix left that needs nobody at the machine, but only on a machine that comes back by itself.
It came in two reviewed stages (lothsahn's lockout rule): stage 1 only logged `would reboot now (warn only)`; stage 2
reboots ("Build the live stage now; it gets its own independent review before it merges", lothsahn). The switch is
`SUPERVISOR_REBOOT_LIVE` in `server/machineDeployWin.ts`; set to false, the supervisor goes back to warn only.
- **Opt-in per machine, off by default (w8513).** lothsahn's standing rule: never reboot LothDesktop or BEAST. On
  2026-12-05 at 23:49:42Z BEAST's supervisor rebooted BEAST (`self-reboot: rebooting now`, then `shutdown.exe started the
  reboot` in supervisor.log; the System log's event 6008 for the shutdown, no bugcheck) after a daemon the freeze watch
  killed stayed stuck mid-exit (`Kill`: "Access is denied") under a full-core load. A machine now reboots itself only when
  its daemon's folder holds the file `supervisor-may-reboot`, which no install or update writes. Without it the episode
  is logged (`self-reboot: stuck N min, no reboot: this machine has not opted in to rebooting itself (...)`) and the
  machine's panel shows it not eligible with that reason: the alert, while the supervisor keeps ending and restarting the
  daemon as a process. `Reboot-Now` and `Nt-Now`, the two functions that call `shutdown.exe` and `NtShutdownSystem`, read
  the file too, so no path reboots without it (`server/supervisorWinReboot.test.ts`). macOS and Linux have no reboot path:
  their launchd and systemd supervisors only restart the daemon (`server/noReboot.test.ts`).
  Each install and each rollback also writes `supervisor-no-reboot` on a machine without `supervisor-may-reboot`, since a
  supervisor from before w8513 (one a rollback puts back from `run-daemon.ps1.old`) reboots unless that file is there. To
  opt a machine in, an administrator creates `supervisor-may-reboot` and deletes `supervisor-no-reboot`.
- **A daemon that won't end is told to a person (w8521).** Each daemon the supervisor could not end (its kill refused, stuck
  mid-exit) goes into `logs/supervisor-reboot.json` as `abandoned` ({pid, since, why}) while it still runs (checked on the
  held process handle, not by pid). The portal tells the orchestrator and the host's devices once per pid (`stuckAlert`),
  even when a fresh daemon links beside it at once, and once per stuck episode whose reboot a guard held back; the
  machine's panel shows the pid. A supervisor that starts again (an update) keeps telling a leftover from the state file, but
  only the same process (one started before it was left behind, held by its handle). A machine offline 30 minutes whose last state
  had `stuckSince` is alerted with or without work waiting, saying a daemon process would not end; a leftover beside a
  working daemon was told when it was left behind, so offline after that is the ordinary alert. Ending it is a person's step
  at that machine (Task Manager or `taskkill /F /PID <pid>` as an administrator, or a restart): FF Factory never reboots for
  it unless the machine opted in. Limits: the daemon sends its state only while linked, so a machine where no daemon links
  at all is heard only through the offline alert, and only when its last state reached the portal; the offline alert is
  kept in memory, so a portal restart can send it once more.
- **A stuck episode** begins when `run-daemon.ps1` finds its daemon stuck mid-exit (its marker named it and it is still there,
  counted from the marker's time) or a restart asked of it ends nothing. It ends when the daemon running then says it works:
  every 30 s the daemon writes `logs\daemon-alive.json` (`{pid, at, linked}`, `machine/selfReboot.ts`), and one from the
  supervisor's current daemon, linked to the portal and at most 90 s old, ends it (`self-reboot: the daemon, pid N, works
  (linked to the portal) N min after the stuck state began: the episode is over, no reboot (w6792)`). A fresh daemon that
  starts but never links (BEAST's hung WMI and Task Scheduler, 2026-11-28) does not end it. "Linked" means the portal
  welcomed this link, not only that a socket opened.
- **After 15 minutes** (`SUPERVISOR_REBOOT_AFTER_S`, from when the stuck state began) of an episode still going, the
  supervisor reboots the machine, once per episode, unless a guard holds it, said once per guard: `self-reboot: stuck N
  min, no reboot: <why> (w6792)`. The guards, in order: no file `supervisor-may-reboot` in the daemon's folder (the opt-in,
  w8513); a file `supervisor-no-reboot` there (the off switch); the machine would not come back by itself, or that is not read yet (below); a daemon started under 2 minutes
  ago (it gets as long as a link takes); a daemon that works but cannot reach the portal (below); another session at the
  console; the console's idle time unreadable; keyboard or mouse input at the console in the last 30 minutes
  (`GetLastInputInfo`, the console session's own reading); a reboot of its own in the last 6 hours (`lastLiveAt`, kept
  across reboots).
- **The portal down is no reason to reboot** (w6809's review). The heartbeat carries `portalUnreachable {at, why}`: the
  last try to link that got no HTTP answer, or a 502, 503 or 504, cleared when a link is welcomed. While that try is under
  2 minutes old (`SUPERVISOR_PORTAL_HOLD_S`) the reboot waits (`no reboot: the daemon works but cannot reach the portal
  (...)`): every machine would otherwise reboot during a portal outage, and none of them would bring it back. A daemon the
  portal answers but never welcomes stops holding it 2 minutes after its last failed try.
- **The reboot.** It logs `self-reboot: rebooting now, reason: the daemon was stuck N min (...) and this supervisor's own
  recovery brought back no working daemon (w6792)` and writes the reason to `logs\supervisor-reboot.json` first, then runs
  `%SystemRoot%\System32\shutdown.exe /r /f /t 0 /d u:0:5 /c "FF Factory: ..."` (apps closed without asking, reason "Other
  Failure: System Unresponsive" in the System event log, event 1074), which needs neither the Task Scheduler nor WMI, both
  hung on BEAST. If shutdown.exe answers anything but 0, or nothing in 60 s, or the machine is still up 10 minutes after it
  said yes (`SUPERVISOR_REBOOT_FALLBACK_S`; not when the daemon works again or someone used the console since, who may
  have called it off with `shutdown /a`), the supervisor calls `NtShutdownSystem` (ntdll, after enabling the user's own
  shutdown privilege), which reboots at once without asking any service (nothing running is told first). A failure of that too is logged (`self-reboot: this
  machine did not reboot: ...`) and kept as `last.failed`; the rate guard counts the try either way.
- **Comes back by itself** is detected, never configured by machine name, at the supervisor's start and every hour after
  (never during an episode), in a runspace so a hung schtasks cannot stop the supervisor: Winlogon `AutoAdminLogon` is 1;
  `AutoLogonSID`, when set, is this daemon's user; `DefaultUserName` names this user (a Microsoft account's address is
  matched by the group SID the user's token carries); a stored password, seen without reading it: a `DefaultPassword`
  value by its name, or, for one kept as an LSA secret (Sysinternals Autologon, netplwiz) that only an administrator can
  see, the last boot logged this user on by itself (within 120 s of the boot and 5 s of the console connecting) with
  `AutoAdminLogon` still 1 (Windows sets it to 0 when it finds no password, KB 324737); and `schtasks /query` finds the
  `FFFactoryDaemon` logon task (15 s bound; a hung Task Scheduler keeps the last answer). Logged when it changes:
  `self-reboot: eligible|not eligible: <why>; mode live (w6792)`. A `DefaultPassword` value alone is not enough (it can be
  stale or wrong): the last boot must have logged this user on by itself as well. A check that does not answer in 2
  minutes is stopped, and no new one starts until that stop has gone through. BEAST, 2026-11-28 (measured): automatic
  logon to its user with the password in the LSA, logged on 11 s after boot and 2.3 s after the console connected.
- **macOS and Linux are not eligible** and say why on the machine's panel: launchd (KeepAlive) and systemd
  (Restart=always) restart their daemon and no supervisor of ours watches it, a reboot needs root, and on a Mac with
  FileVault the disk stays locked after a restart until someone types the password.
- **The portal shows it.** The supervisor writes `logs\supervisor-reboot.json` (mode, eligible and why, the episode, the guard
  holding it, the last reboot or would-be reboot, `lastLiveAt`); the daemon sends it (`self_reboot`) when it changes and
  after each hello, the portal logs `machine X: self-reboot: ...` and `machine X: rebooted itself at T: ...` (or `tried to
  reboot itself at T and could not (...)`), and the machine's panel shows a **Self-reboot** chip (on, off, stuck) with the
  last one and why. After the reboot the next daemon reports the same file, so the panel says when and why it rebooted.
- Workers gain nothing: the supervisor runs at the user's own level from its logon task and reboots from one named step
  (`Reboot-Now`, called only by its own 15-minute check after the guards); no file, request or link message asks for it
  (w6784's restart request asks only for a restart of the daemon; a test checks both), and a worker's shutdown command
  stays refused by the guard (`runsPowerOff`). Tests never reach the real reboot: their rig (`supervisorWinRig.ts`) replaces both
  calls with fakes and refuses a script that still has either.

**The offline backstop (w6784).** The offline redeploy above never touches a worker root install (BEAST: started on its
computer, never redeployed over ssh). BEAST stayed offline from 07:41Z on 2026-11-28 until a person acted. So for a root
install's daemon that has been offline 10 minutes, has not dialled the portal for 5 minutes, and whose computer answers
ssh, the portal runs one `machine_daemon restart` at most every 30 minutes (`server/machines.ts` `backstop`,
`DAEMON_BACKSTOP`). On Windows that asks its supervisor for a fresh daemon, as above. It ran warn-only from 2026-11-28
to w6806's enforce PR, posting `[machines] backstop (w6784, warn-only): ... would run machine_daemon restart` instead;
it enforces now and posts `[machines] backstop (w6784): <id> was offline N min while ssh reached it; ran machine_daemon
restart: ...` (or that the restart failed). `FF_DAEMON_BACKSTOP=off` in the portal's environment turns it off, and
`warn` puts it back to warn-only (`DAEMON_BACKSTOP.mode` is the default). It leaves alone a daemon
stopped on purpose, relocated or waiting for its installer, a computer ssh does not reach, and a `noSsh` install (w4674).
It holds while an update job over the daemon's link is under way (that job waits for, restarts or rolls back its own
daemon, w7646), and while the daemon's own log, read over ssh, shows a start after the drop that still writes (below).

What w6806 changed after three days of warn-only lines (2026-11-28 to 12-01):
- **A daemon that still dials is running.** The only two warnings (LothDesktop at 09:17Z and Biscuit at 09:32Z on
  2026-11-30) were wrong. They came while the portal itself was failing: its event loop stalled for seconds at a time,
  `/api/health` did not answer, and it was restarted about every 10 minutes after the 8cf5e26e3 rollback. Every daemon
  (m5, BEAST, LothDesktop and Biscuit) kept dialling about every 30 s and lost each link 2 to 3 s later. A restart would
  not have helped. The portal now notes each dial (an opened link, or one the tailnet gate refused) and holds the backstop
  until a daemon has been silent for `dialMs` (5 min). BEAST's daemon stuck mid-exit on 11-28 dialled nothing.
- **Root installs only.** An ordinary ssh install is the redeploy's, even between its 30-minute tries. Before, the
  backstop also reached those, so enforce would have alternated redeploys and restarts (w6801's finding). "One with agents
  running" never applied while offline: a dropped link marks every agent there not live (`liveFlag`), so the redeploy
  treats that machine like any other.
- **The 30 minutes hold across portal restarts.** When it last acted is kept on the machine record (`backstopAt`). Before,
  it was kept in memory, so a portal restart let it act again 10 minutes later.
- **A daemon that is still starting is not stuck (the second look, 2026-12-01 to 12-02).** The one warning in the first
  day after #1810 (LothDesktop, 07:42Z on 2026-12-02) was wrong too. A `machine_update` at 07:31Z restarted the daemon,
  which then spent 26 minutes filling its slot Claude homes under a full CPU before it connected (w7646). It dialled
  nothing, so the dial hold did not apply. The update job's own restarts at 07:34, 07:39 and 07:42Z each began that
  start again, and an enforced restart would have done the same. The backstop now reads the tail of the daemon's log over
  ssh (`daemonLogTail`; on Windows the newest of `daemon.log` and `daemon.held<N>.log`) with the machine's own time, and
  holds while it shows a start of its own (the probe guard's line) at or after the drop, at most `DAEMON_LOOP_STARTS` (2)
  of them, with a stamped line under `DAEMON_BUSY_MS` (5 min) old (`server/daemonStartLog.ts`, shared with the update
  job's `daemonLogWatch`). `skewMs` (2 min) allows for the two clocks. A daemon stuck mid-exit started before the drop,
  so it never counts, whatever it still writes. A crash loop does not count either, and a log it cannot read leaves the
  rule as it was. Since the enforce PR the hold lasts only while that newest start is under `DAEMON_START_HOLD_MS`
  (45 min) old (w7711's review): the slowest start seen took 26 min, and a daemon still writing at 45 min without
  connecting is stuck in its start. The update job's own `daemonLogWatch` passes no cap. The journal says once per reason why it holds: `[machines] backstop: <id> is offline; holding: ...`.
- **A computer that just woke is not stuck (the third look, 2026-12-02 to 12-04).** In two days under the holds above
  there was one warning, and it was wrong. The m3 (a Mac worker root install) had been asleep since 2026-12-02 or earlier
  (the portal could not reach it at 18:54Z on 12-03) and warned at 20:29:25Z on 2026-12-03. A person woke it: its daemon
  dialled at 20:29:29Z, 4 s later, and the screen unlocked at 20:29:31Z. Its daemon never restarted, so the start hold did
  not apply. ssh answering says only that the computer is awake. The backstop now warns or acts only once ssh has
  answered without a break for `reachMs` (5 min), its answers no more than `reachGapMs` (2 min) apart (it probes every
  30 s). No answer for more than 2 min, or the machine coming online, begins the 5 min again; one probe that fails on a
  busy computer does not (w8229's review: else a stuck daemon there could be held off for good). While it waits, the journal says
  `holding: ssh answers it again only lately`. BEAST's stuck daemon on 2026-11-28 had ssh answering for hours, so this
  delays a real restart by 5 min at most. The window is kept in memory: a portal restart begins it again, which only
  delays.
- **Agents keep running through a restart because agent hosts are detached (w605), not because of a check.** Measured on
  BEAST on 2026-10-07 ("Why detached" below): node's own job ends only its plain children, and Task Scheduler's stop ends
  only the task's process. `controlDaemon`'s live-agent refusal does not fire for an offline machine (its count is 0).
  Checked again before enforce (w6806, 2026-12-05): BEAST's update job restarted its daemon (offline 14:04:03Z, connected
  14:05:23Z) with 4 agents alive there. Worker 4ef5da11's turn ran straight through: one of its tool calls ran from
  14:04:43Z to 14:05:20Z, and the next began at 14:06:39Z in the same turn.
- **Enforced (the fourth look, 2026-12-04 to 12-05).** In the 30 hours after the woken-computer hold deployed (15:34Z on
  12-04) the backstop warned for nothing. It held 48 times while an update job was under way, on every worker machine,
  and none led to a warning. It never held for ssh answering only lately or for a start, and every daemon log read
  worked. Across all looks since 2026-11-28 every warning was wrong, and each one's cause now holds: a portal that fails
  (the dial hold), a slow start (the start hold), a computer just woken (the ssh window). BEAST's case on 11-28, the one
  it is for, passes all of them. So the default became `enforce` (w6806's enforce PR, with lothsahn's go).

**Where the portal starts its programs (w10867, `server/spawnThread.ts`).** On Linux starting a program is a `fork()`, which
copies the page tables of the whole process and stalls its main thread, from whichever of its threads it is made: with a
3.7 GB process, about 134 ms of the main thread per start from the main thread, 112 ms from a worker thread and 0 from a
helper process (measured on a CI runner, Linux 7.0, 2 rounds). So the Linux portal starts gh, git and the guard's own
programs from two small helper processes (its children, `node ... -e`), and a project cell, Windows and macOS from a worker
thread, as the daemon does. The journal's `programs start from ... (w10867)` line at start says which. A helper that dies
answers its programs code -1 and ends them, and the next program starts a new one; after 3 deaths in a minute programs start
on the main thread, with a `spawn thread:` line. `FF_SPAWN_THREAD=off` in the portal's environment does that at once
(`thread` and `process` pick the other two). A program's environment, its tokens included, goes to the helper over a private
channel, never on its command line or in its own environment; the helper's output is dropped.

**The probe guard (w6784, `server/probeGuard.ts`).** Every program run with a timeout through `execFileOffThread`
(`server/spawnThread.ts`, so `run()` too) or `runOffThread` (`server/hostProbe.ts`) is a probe of a kind: its `probe` name,
else its program, arguments and folder. One whose answer has not come 3 minutes after its timeout (execFile answers only once
it has exited, so it is still there past its kill) lingers (w6807: it was 10 s, but on BEAST under load 52 probes took
longer to exit after their kill, up to 81 s, and every one did exit), and the daemon log says `probe guard: <probe> (pid N), started ...,
has not ended ... it lingers`. While one of a kind lingers, `FF_PROBE_GUARD` (in the daemon's environment) decides what a new
one of that kind does: `enforce` (the default since w6807) answers its caller at once with code -1 and why, lets one retry
through every 15 minutes while fewer than 3 of it linger, and answers the caller of a probe that lingers as timed out; `warn`
(the default from w6784 until w6807) starts it and says once per 10 minutes per kind that it would not be under enforce;
`off` tracks nothing. The daemon's start line `probe guard: <mode>` says which is in force. Why enforce (w6807): with the
3-minute bar, two days of warn-only on BEAST and LothDesktop (11-29 16:41Z to 12-01 12:07Z) logged lingering probes only in
one machine-wide stall on BEAST (12-01 07:15Z to 07:41Z, 39 probes of every kind, each ended by itself, the longest after
601 s); every probe started in it also hung past its timeout, so enforce would have answered those callers the same timeout
at once. New starts of a kind stop once its first probe lingers (its timeout plus 3 minutes after it started); the ones
started before that can still hang, so a stall can still leave more than 3 of a kind (about 4 to 6 of a 60 s probe on a
60 s timer), but fewer than warn's 9 Win32_Process PowerShells there. To go back to warn on one computer, set `FF_PROBE_GUARD=warn` in its
daemon.json `"env"`.

**Abandoned git (w11147).** On Windows a git that runs out of time leaves its helpers (`git remote-https`, `fetch-pack`, `index-pack`)
running with nobody waiting: on 2026-12-24 six held 23.5 GB on BEAST. `FF_ABANDONED_GIT` (in the daemon's environment, daemon.json `env`) says
what a daemon does with the ones its own git left: `end` ends them and logs each; with no setting a daemon does that too, but only logs for its first day of looks (288, counted across restarts, so a computer that sleeps takes longer; looks made under `log` count too, a look the daemon could not make never does; the summary line says how many are made); `log` only writes `abandoned git: ... would be ended` to its log,
`off` does neither; a value it does not know, or one that is not text, counts as `log`, and a misspelt name is said in the log at start. They are looked for every 5 minutes, and must be seen so for 10 (`machine/abandonedGit.ts`, whose
header lists what proves one abandoned; whatever cannot be read is kept). A line 15 minutes after a daemon's first look, then every 6 hours, says how many were found, none included, and how many left-over files in how many clones. A worker's
own git is the leftover reaper's, and a person's carries no mark, so it is kept. A light folder's delete check fetches from a remote only when the folder has
commits nothing fetched before accounts for: first the remote's commits alone (no files), then the files only when that does not
answer, each into a folder of its own in the clone's objects (`tmp_ff-fetch-*`), so a fetch cut off leaves nothing among the clone's packs. After one that
ran out of time it does not try again for 6 hours, or until the daemon restarts (`machine/lightFolders.ts`). A daemon that cannot see every process (low integrity) looks for
nothing and says so. A project's own daemon looks for its own git too, with the leftover reaper off (`leftovers: false`) as well, and one that the computer's own daemon starts follows that daemon's settings. Two daemons that share an install folder have a mark each, so neither takes the other's git. Every 6 hours (not with `off`) the clones in light folders are looked through for what cut-off fetches left: `tmp_pack_*`,
a `.keep` naming a fetch that no longer runs, `tmp_ff-fetch-*`, each untouched for a day (`machine/gitLeftFiles.ts`; every clone the delete check can fetch into, as deep as that check looks, w11285; in the main clone of a linked worktree only git's own prune clears them). Of these only git's unfinished pack files directly in the pack folder (`tmp_pack_*`, `tmp_idx_*`, `tmp_rev_*`) are ever deleted; the rest is only named in the log. One goes when it was made at least 7 days ago (w11739, [docs/retention.md](retention.md#unfinished-git-downloads-w11739); `FF_ABANDONED_GIT_DAYS` in daemon.json `env` can only keep it longer; one whose creation time cannot be told stays), nothing touched it for a day, no git program at all runs on the computer (asked again right before each delete; when one runs, the next try is half an hour later), it lies inside the worker install folder, and every worker that was in the clone's agent folder is known to this computer's portal (its notes, w11563, which must have begun while the folder was new or empty: one that is older keeps its files until it is emptied or deleted; so does one another project's daemon holds). A `tmp_pack_*` whose header counts fewer than 2 objects, or whose first object is no commit or tag, stays: a cut-off `git add` of a large file or `git fast-import` writes such a one, and it may be the only copy. Two rare cases cannot be told from a download, and go after the 7 days: a `git bundle unbundle` cut off part way (or a fetch from another clone on the computer), which matters only when the bundle or that clone was deleted since; and a `git fast-import` whose first commit changes no file, stopped in the moment between git writing the real count and giving the pack its final name. A copy a person names `tmp_pack_` and six letters or digits goes too, as with git's own prune; a git in WSL or a container, or another user's on a Linux with `hidepid`, is not seen, so there only the 7 days and the day without a change protect its file. A daemon first only logs `would be deleted` for a day of looks of its own (288, counted once it has looked at the files since its start). `FF_ABANDONED_GIT_FILES=log` turns the deleting off; so does any value but `delete`, and `FF_ABANDONED_GIT` set to `log`, unless this one says `delete`, or to `off`, whatever this one says.

- **Auth.** A 256-bit token per machine; the portal keeps only its SHA-256 (state.json) and compares
  in constant time. `/machine` is on the public Funnel URL, so a bad token is logged and throttled.
- **The daemon link is tailnet-only** (w5575, finding 3 of the w5450 network audit; `server/machineLinkGate.ts`). Every
  `/machine` request and upgrade (`/machine`, `/machine/live/<id>`, `/machine/whoami`, `/machine/attachments/...`, all of
  `/machine/*`) is judged by `tailnetOnly` (`server/remoteChat.ts`): Tailscale's Funnel header refuses it, and the client
  address (`clientAddress`, `server/clientAddress.ts`: the last X-Forwarded-For entry, believed only from a proxy on this
  machine such as Tailscale Serve; any other peer by its own socket address) must be loopback, `100.64.0.0/10` or
  `fd7a:115c:a1e0::/48`. The owner's setting `machineLinkTailnet` picks what happens, read live (no restart):
  - `enforce` (the default while unset, since PR 2 of w5575): it is answered 403 and closed, before its token is read,
    and logged `machine link: refused ...`;
  - `warn`: every connection is let in as before, and one that would be refused is logged
    `machine link: WOULD REFUSE <route> from <address> ... : <why>` (once per address, route and reason an hour). An
    unknown value (a typo in a hand-edited `config.json`) counts as `warn`, so it never refuses;
  - `off`: no check and no log.

  Each daemon link that opens is logged `machine <id>: link from <address>`, so the portal's journal lists the address
  every machine connects from: `portal_logs` source `portal`, grep `link from` and grep `WOULD REFUSE`. Enforce was turned
  on only once those showed every machine on a tailnet address and no would-be refusal of a daemon (the warn-only
  deploy of 2026-11-25: LothDesktop `100.74.97.12`, BEAST `100.86.157.116`, biscuit `100.98.100.42`, m5 `100.80.111.95`,
  then m3 and LothLaptop; FFBox's connector uses `/provider`, which the check leaves out). Enforce also needs
  `trustProxy` on (its default): with it off, a daemon that comes in through Tailscale Serve is a loopback
  connection carrying a header the portal may not believe (`untrustedProxied`, `server/clientAddress.ts`), and is
  refused (the w5595 review measured this). A portal that daemons reach by a LAN or public address (a
  `fffctl migrate --cut-over` to such a host, or a test world: `scripts/fff-migrate.world.ts` sets `"off"`) refuses
  them under enforce: set `machineLinkTailnet` to `"warn"` before such a move. `fffctl migrate --cut-over` checks this
  itself (w5716, `machineLinkPreflight` in `server/vmMigration.ts`): on the config the new portal will start on, under
  enforce, it goes on only when the daemons are sent to a tailnet URL: a `publicUrl` whose host is a Tailscale address
  or a `*.ts.net` name (and, with Tailscale Serve in front, `trustProxy` on in the VM's config.json: `set_app_config trustProxy true` on the
  VM's portal; an https `*.ts.net` URL counts as Serve in front even with `--no-tailscale`, w5786). Serve being on is
  not enough by itself (w5771: a LAN `publicUrl` sends the daemons past it). Otherwise it stops with exit code 4 before
  the typed confirmation, with BEAST and the VM's portal untouched, saying to set `"warn"` first or to use a tailnet URL;
  the final copy is checked again after the drain, and a lockout there rolls back.

  **Checking from outside the tailnet** (w5575, after the enforce deploy 0c7c0fd9a, 2026-11-25): a tailnet computer
  resolves the portal's `*.ts.net` name to the VM's 100.x address, so a plain `curl` never leaves the tailnet. To go
  through the public Funnel ingress as an outside client does, resolve the name with a public resolver
  (`nslookup fff.<tailnet>.ts.net 1.1.1.1`) and pin it: `curl --resolve fff.<tailnet>.ts.net:443:<public IPv4>
  https://fff.<tailnet>.ts.net/machine`. Measured: 403 `{"error":"the daemon link is tailnet-only"}` for HTTP and for
  a websocket upgrade, each logged `machine link: refused ... came in through Tailscale Funnel`; the same URL from the
  tailnet answered 200. Those refusals carry the public address of the site the probe left from (LothDesktop and
  FFBox share one, so FFBox's connector logs the same address): say the probe's time and source address in the report,
  so its refusal lines are not taken for a stray client (w5789 traced the three of 16:36Z back to w5575's own probe).

  **A refused machine is named and alerted** (w5575 review): when the check refuses a request whose bearer token is a
  machine's, the portal logs `machine <id>: link refused by machineLinkTailnet (enforce) from <address>: <why>` and,
  once an hour per machine, alerts the orchestrator and the host's devices (`linkRefusedAlert`, `server/machines.ts`
  `linkRefused`), saying it is locked out, not offline. The token only names the machine; the request stays refused.
  Without this a refused machine would look like any offline one, whose alert says to ask nobody.

  **A second daemon with a replaced credential is named** (w8913): a machine's new credential (a re-issue, a deploy, the
  hub assigning it to a project) replaces its old one, whose hash stays in `machine-tokens.json` as `was:<id>`. It opens
  nothing. A refused dial that presents it is logged as `... it presents <id>'s replaced credential`, and when such dials go
  on for 15 minutes while the machine is connected, the orchestrator and the host's devices are told, once a day
  (`replacedDialAlert`, `server/machines.ts` `replacedDial`): an older install nobody stopped. Only the last replaced
  credential is known, and a revoke forgets it.

  **Recovery, with no person anywhere** (both owners away), first route first; each brings every refused daemon back on
  its next redial (a daemon redials forever after a refusal, at most about 37.5 s apart: 30 s with up to 25% jitter,
  `reconnectDelayMs`, `machine/daemon.ts`), and the portal VM runs the orchestrators, so none needs a daemon:
  1. **The dispatcher** calls `set_app_config` `machineLinkTailnet` `"warn"` with `work_id` set to an open request an owner
     (an identity of role `owner`) asked for in their own words: `machineLinkTailnet` is owner-only
     (`OWNER_ONLY_KEYS`, `server/appConfig.ts`), and the dispatcher runs it for such a request (`userAskedProblem`,
     `ownerOnlyProblem`, `server/agents.ts`; tested in `server/machineLinkRecovery.test.ts`). Applied live and written
     to `config.json`. It needs that request to be open: w5575 is one while it is open.
  2. **Any worker**, when no such request is open: a pull request that changes the default in `machineLinkMode`
     (`server/machineLinkGate.ts`, `'enforce'` to `'warn'` for an unset value), merged on green CI, deploys by itself
     ([automatic deploys](ops-worker.md#automatic-deploys-w1634), 15 to 60 minutes after the merge). No person's words
     are needed for this. It works only while some machine still links: workers run on daemon machines, so when every
     daemon is refused, route 1 is the only one with no person.
  3. A person's own orchestrator (Ben's or Lothsahn's) calls `set_app_config` in a turn of theirs, or has the ops
     worker set `"machineLinkTailnet": "warn"` in the portal's `config.json` and run `fffctl restart`. A typo there
     counts as `warn`.

- **Sessions.** The portal creates the session record and tells the daemon what to launch (a
  serialisable launch spec: cwd, model, brief, tools, guard settings, budget). Transcript sequence
  numbers are assigned by the daemon, starting from the portal's last one, so a session resumes
  across daemon restarts. **A daemon reports only run state** (w5515, finding 10 of the w5452 security audit): of each
  session update it sends, the portal takes only the fields its agent's process produces (`DAEMON_RUN_FIELDS` in
  `server/machines.ts`: status, turns, its own spend, the result, context size and the like) and drops the rest. Who the
  session works for (`requestedBy`, `lastRequestedBy`), its orchestrator role, permission mode, effort and the account
  its spend goes on stay the portal's own records, so a compromised machine cannot pass its sessions off as another
  person's or an orchestrator's in `mayAct` or the cost ledger. Its reported `account` is taken only when it is one the
  portal handed that session in a launch spec. A field a newer daemon adds is dropped until it is listed there.
  An agent whose machine is offline shows `stopped`; messaging it fails with
  "machine m5 is offline". **Cut off mid-turn:** when a machine's link drops, the portal notes the workers that
  were mid-turn; when the daemon is back without them (it was redeployed with `add_machine` `force`, restarted
  with `machine_daemon restart`, or crashed), each gets a resume message (check git status, re-pin Unity,
  continue), as after a portal restart, and the orchestrator hears which. After a network blip they are still
  running, so nothing is sent; `machine_daemon stop` is on purpose and resumes nobody; after more than 6 hours
  the orchestrator is told instead. A daemon going down stops its agents keeping their mid-turn mark
  (`stop(false)`), which is how the portal knows. Only workers the daemon reported live on the link that dropped
  (its hello or a session report, `seenLive`), mid-turn and active within those 6 hours count (`cutOffMidTurn`):
  the portal's own marks and activity times never suffice on their own, whatever the daemon's version. A report
  without `turnOpenSince` clears the portal's copy (JSON drops cleared fields), a drop clears every mark it has
  noted, and a refused start (`failed`) does not move `lastActivityAt`. An agent stopped or interrupted on purpose
  (`stop_agent`, the UI) is marked `stoppedOnPurpose` (saved, and taken off any cut-off list already noted) and is
  never resumed, by a dropped link or a portal restart, until it is sent a message again. An update over the link
  (the machine rollout after a deploy) names itself in the resume ("was updated over its link"). **The welcome names
  every session the machine has when it is sent (w2313)**, not the list taken when the link opened: the daemon stops
  each agent the welcome leaves out, and on a machine with more than `ATTACH_SLICE` sessions the welcome goes out
  seconds later, after the hello. On 2026-10-26 beast's went out about 40 s after its link opened; worker a3d1d9f7
  (w2302) had been created in between, its brief (queued until the hello) was delivered on the hello, and the
  welcome then stopped it as unknown, with no link drop, so no cut-off was noted and nothing resumed it.
- **Offline with work waiting (w1249).** A machine offline 30 minutes (`OFFLINE_ALERT_MS`; its `lastSeen` counts from
  before a portal restart) with work stranded on it (agents cut off mid-turn, workers it holds a sandbox for, messages
  queued for it: `strandedOn`) is told once per outage to the orchestrator and pushed to the host's devices
  (`notifier.host`), naming the stranded work; its return is told too. Worker-root installs count, which the ssh
  redeploy skips. A stopped, relocated or not-yet-installed machine, or one with nothing waiting (a person's own Mac
  asleep), is not. Why: the m3 panicked 7 times in 2026-10-07..13 (a GPU page fault in game clients workers ran there)
  and each time sat at its FileVault unlock screen for up to 14 hours, unnoticed, with workers stranded on it.
- **Tools.** Workers get the machine's tools (`wake_me`, `unity`, `read_work`, …) via a `machine` MCP server
  whose calls go back to the portal. Which ones is the tool manifest's `worker` kind ([tool-manifest.md](tool-manifest.md),
  w1163): all of them are deferred (measured: carrying any costs workers more than the lookups it saves), each with its
  group as a `ToolSearch` hint, so `select:<name>` loads one and `group_<group>` a group; the brief says so. They set no label: their title says what they are doing, and the dispatcher sets it
  ([orchestrators.md](orchestrators.md#worker-titles-and-sandbox-labels), w575).
- **The main clone is the owner's** (w536): the daemon runs no editor, hang/crash watch, Unity MCP place, Unity slot
  place or git status report for it. A `unity` or `switch` message without a sandbox (from an older portal) is answered
  "a machine's main clone takes no agents (w536): give a sandbox", and `status_now` with nothing. A person's own editor
  there still counts against `max_unity`, as started outside the gate; it does not stop a request that must change the clone:
  one that explicitly asks for work there carries the person's grant (`mainCloneAccess`, [orchestrators.md](orchestrators.md#work-in-a-machines-main-clone-w936)),
  and its worker closes the editor cleanly, backs up, fetches and checks out, and reopens Unity there, no person asked to
  (w935 and w936, Ben: "You can close Unity."). The machine record's `git` is only what a daemon
  from before w536 last sent; `list_machines` and the machine page leave it out when there is none.
- **Guard.** The workers' guard runs in the daemon (the sandbox rules, [below](#machine-sandboxes)). The
  backup-before-discard rule for the user's own clone (2026-09-25: copy local changes to `ff-local-backups/` beside
  the clone before setting any aside) went with main-clone workers (w536): no agent works there now, and the main
  clone is a protected path for sandbox workers. Existing `ff-local-backups` folders stay, and the clean-up never
  deletes them. Force pushes and direct pushes to the game repo's master/main (and to its retired develop) stay refused; master takes a PR. The daemon's own folder
  (`~/.ff-factory`, or the machine's `app_dir`; it holds the token) is protected.
- **Claude account.** Every run on a machine, a Mac's included, gets a vault token from the run person's pool (highest score
  first, the weekly headroom per hour to its reset, within the pool's caps; not one inside the dispatcher's reserve while
  another has room), and the other secrets granted to that machine, in the same launch spec ([vault.md](vault.md)). Since
  w1078 there is nothing else: no host token in config, no Mac login, and `machines.useHostClaudeEnv`, `machines.claudeFromVault` and
  `userClaudeEnv` are retired and taken out of config.json at the portal's start ([accounts.md](accounts.md)). The portal puts
  the token in the launch spec, sent over the authenticated daemon connection with each start; the daemon passes it to that
  agent's Agent SDK process only (it overrides the Mac's keychain login for that process), and drops any credential in its
  own environment for that agent (`LaunchSpec.login`, always set). It is never written to disk on the Mac, the daemon log
  redacts tokens, and transcripts are redacted (server/secrets.ts). The user's own interactive Claude Code sessions on the Mac
  are unaffected: they keep the Mac's login, but no portal-run agent uses it. `list_machines` and a sandbox worker's brief say
  "a vault token from the pool of the person the work is for", and the brief names the token ("vault token vault-ben-1
  …abcd"). A person with no usable token waits (a held pool) or the run does not start and says why. An agent already
  running keeps its token until its process restarts; after an update the daemons are redeployed anyway.
- **Limits.** **Workers run in sandboxes only** (w536, Lothsahn on 2026-10-06: "Can't we get rid of this code so the
  settings doesn't matter?"): `start_agent` with a machine alone is refused, naming its sandboxes, the Capacity block
  lists sandbox computers only, and the daemon refuses any agent whose folder is the main clone (`mainCloneRefusal` in
  `server/machines.ts`, `startRefusal` in `machine/daemon.ts`). A machine without sandboxes (the m3, the m5) takes no
  workers: it gets a sandbox root through its worker-root install ([worker-root.md](worker-root.md), w513). Each
  machine has **one agent limit** (`Machine.agentLimit`, `agentCap`, w10894): the agents mid-turn on it, whether in a game
  sandbox, a light agent folder or standing, each take one slot of it. A coordinator changes it with `machine_settings`
  ([Agent limit](#agent-limit-w10894)). Unset, it is every sandbox full (`max_sandboxes` × `max_agents_per_sandbox`), and
  2 on a machine without sandboxes (`STANDING_CAP_NO_POOL`). `max_agents_per_sandbox` (below) is only how many agents may
  share one game sandbox. `max_agents` is gone: the portal drops it from an old record at start and says so
  once, and a daemon whose `daemon.json` still has `maxSessions` logs that it is obsolete (the portal's `welcome` sends
  the cap in that field, so an older daemon keeps working). The portal has no worker limit of its own: it runs none
  (`limits.maxSessions` and `limits.maxIdleAgents` are retired). The limits count agents
  mid-turn only, and a message that finds them full waits in the portal's queue instead of being refused; the daemon's
  own start check counts the same way, and idle finished workers are stopped by the portal's reaper
  ([orchestrators.md](orchestrators.md#agent-limits-and-idle-workers), w384).
- **RAM and queue waits in the agent limit** (w9530, w10894, `shared/agentBudget.ts`).
  - With `RAM_BUSY_PCT` (85%) of the RAM used, new agent-only starts pause at half the agent limit (`ramPauseAt`, never under
    2), and at `AGENT_RAM_CRITICAL_PCT` (95%) all of them stop.
  - An agent waiting its turn in a local queue (`queueWaitingSessions`: `ffu-slot`, `bench`, a Unity slot) keeps its agent
    slot, on portal and daemon; the capacity lines only name how many wait. From w9530 to w10894 its slot was lent out, and
    a computer ran more than its limit once the wait ended (lothlaptop, 3 agents of 2, 2026-12-24 10:08Z).
  - A resume waits for a slot as a new start does, one of a worker holding a bench ticket too; that one is first in line.
  - `loadOf` (w2054) divides active `midTurn` by the agent limit.
- **Count census** (w5972). The two counts can disagree. On 2026-11-26 placement counted beast at "2 of 6"
  while its daemon counted six agent hosts it had adopted at start, some of them stale copies of moved requests. The
  daemon's agent-cap refusals now name the agents they counted (`; counted: 11a84ee9 (slot1, running), d732483b (slot3,
  running, no process)`, `describeCounted` in `server/agentCensus.ts`). Its `stats` (every 15 s) carry `agents`, the list
  its `runningIn` counts. The portal compares that list with its own count of the machine (sessions reported mid-turn,
  plus turns sent but not yet reported) by session id (`CensusWatch`, `noteCensus` in `server/machines.ts`). A
  difference that outlasts 60 s and two reports is logged as one `agent count:` warning naming each id counted on only
  one side and what the portal holds of it. The warning repeats when the set changes and every 30 minutes, and one
  line follows when the counts agree again. Nothing is stopped or dropped by it.
- **One count for the agent limit** (w11131, `MachineManager.countLive`). Placement and the send check compare the same number
  with the agent limit. An agent takes a seat when it is reported mid-turn, when a turn was sent to it and its daemon has not
  reported it yet (up to 5 minutes), standing or in a folder; when only its daemon counts it, in a census under 45 s old
  (`CENSUS_FRESH_MS`; it refuses a start past its own count); when another project runs it there; and when it is a new
  worker whose first message is held in the send queue (`heldStart`).
  - `start_agent` refuses the dispatcher's start on a computer whose seats are all taken, and the request stays Queued for any
    computer. A clean-up of a low disk (`disk_cleanup`) still starts.
  - A held worker never waits for its own seat: a message already in the send queue is checked against the running agents
    only, and the queue goes in order. A message sent now goes behind the held new workers.
  - The seat of a held worker goes with its message (sent, dropped, parked on a Claude pool) or with the worker (stopped, its
    sandbox released, moved). A seat of a turn the daemon refused or ended goes at once.
  - The count never stops an agent: a computer over its limit starts nothing until it is under it.
  - It replaced the setting `placementAgentCount` (w5985), off by default, whose "off" was the smaller count of its own that
    started seven workers on biscuit, limit 5, on 2026-12-24.
- **Awake.** While any agent process is live the daemon holds `caffeinate -i`.
- **Clean-up.** The daemon cleans its machine's disk by itself (the continuous clean-up,
  [self-recovery.md](self-recovery.md#5-continuous-clean-up)): a pass every hour, every 15 minutes while
  free space is below its soft threshold (20 GB by default, w1951; config `machines.cleanup.softFreeGB`, BEAST 40), with the rules for its platform; below it, it also removes
  FF Factory's own leftovers by itself (player slots nobody holds, pushed agent worktrees, unused Unity editors:
  [self-recovery.md](self-recovery.md#ff-factorys-own-leftovers-w626), w626). Each agent
  gets its own temp folder (`ffa-<session>` under `temp_dir` or the system's temp), removed when the
  session is removed or two hours after it stopped. The portal sends the settings at connect and when they
  change (`cleanup_config`; config `machines.cleanup.everyMinutes` / `.softFreeGB`, per machine with
  `set_app_config ... machine: "<id>"`); the daemon keeps them in `cleanup.json` in its folder, so it goes on
  while the portal is down. After each pass it reports a summary (`cleanup`), shown by `list_machines` and
  the dashboard's meters; one that cannot get back above the soft threshold also tells the orchestrator,
  with the biggest remaining consumers. Every pass is logged to `cleanup-log.jsonl` in the daemon's folder. On a machine with a
  worker install (`root`), clean-up removes only what is inside the install folder; what its rules pick outside it is measured
  and listed ([self-recovery.md](self-recovery.md#where-clean-up-may-delete-w896), w896), except on Windows, where nothing
  off the install drive (C:) is read, measured, listed or named in a notice, and a worker's scan there is refused, apart from
  reading the game's AppData `Never Games` folders, which nothing modifies
  ([self-recovery.md](self-recovery.md#windows-the-install-drive-only-w1755), w1755).
  That binds the sandbox workers: the ops worker may always read C: on every machine over ssh (listings, logs, config,
  scheduled tasks) and never writes, modifies or deletes there (lothsahn, 2026-11-29, w7015;
  [ops-worker.md](ops-worker.md#c-on-every-machine-read-always-never-write-w7015)); a C: read goes to it through a
  person's orchestrator, as a read-only diagnosis that needs nobody's approval (`ops_worker send` with `diagnose: true`,
  w7289).
  `machine_cleanup` runs a pass now; the dispatcher's call answers at once and its result comes as a `[clean-up]` message
  (w5278: a pass walks the whole disk, 153 s on m3), other callers wait for it. `ffu_slots: ["slot1"]` clears only those
  released ffu slots (w11640, [ffu-sandboxes.md](ffu-sandboxes.md#named-slots-only-w11640)).
- **Standing agents** run on a machine and need one ([standing-agents.md](standing-agents.md)): their folder is `agents/<id>` in the daemon's folder
  (`~/.ff-factory/agents/<id>` by default) on that Mac, runs wait (like a full slot) while the machine is offline, and budgets work unchanged.

## Setup and updates, from this host

**Every worker gets the same build** (w6996): a change to the daemon, the installers or the update is built for Windows,
macOS and Linux together and ends on for every worker; a fix found on one machine goes into the shared code, installer or
updater, never stays a hand fix there; machines differ only in their config files
([the rule](worker-install.md#one-build-for-every-worker-and-every-os-w6996)). A standard upgrade reaches a machine only by
its installer or update (w7777): a machine that drifted or lags is brought up by its update (drift it cannot clear is an
installer gap), and the ops worker, or a person by hand, only fixes a broken machine that needs working now, never
carries a standard upgrade or a rollout step.

`add_machine` (orchestrator tool, and a button in the UI) does everything over ssh with this host's
existing keys: finds node (≥ 22.6) and the FF clone, copies the portal's own code
(`git archive` of `server/ shared/ machine/ package*.json`) to `~/.ff-factory/app`, runs
`npm ci --omit=dev`, captures the user's own zsh PATH (login + interactive, so the LaunchAgent sees what their
terminal sees, e.g. `~/bin/gh`), writes `~/.ff-factory/daemon.json` (portal URL, name, token, repo path,
`claude` path) and the LaunchAgent plist, and (re)loads it: `launchctl bootout`, a wait of up to 30 s until the
old daemon has gone (`launchctl print` fails), then `launchctl bootstrap gui/<uid>`, retried up to 5 times
(`macReloadLines`; a bootstrap into a service still loaded fails with "5: Input/output error" and left m3 with no
daemon, 2026-09-29).
Running `add_machine` again for the same id (or Redeploy in the UI) updates the code and issues a fresh
token; it refuses while agents are running there unless forced. The user does nothing on the Macs.
The deploy counts the new daemon as connected from the start of its install step (launchd starts it before the
ssh session returns) or by its hello naming the version installed. A daemon's hello clears any install or
connection error on its machine (a connected machine never shows "error"); a redeploy that fails while a
daemon is still connected leaves the machine ready, with "the last redeploy failed, …" as its detail; a deploy
cut short by a portal restart shows as an error at boot rather than staying "deploying".

**A machine's own folders.** `add_machine` (and the Add machine form) takes four optional absolute paths (and
`sandbox_root`, [below](#machine-sandboxes)),
kept on the machine's record (shown by `list_machines` and on the machine page) and in its `daemon.json` (every path a
worker machine uses today, and the plan to put them all under one root folder: [worker-root.md](worker-root.md), w511):

| Option | What it sets | Default |
|---|---|---|
| `app_dir` | The daemon's folder: `app/` (the code), `logs/`, `agents/` (standing agents), `daemon.json`, `outside-watch.json`, the public-repo identity | `~/.ff-factory` (`%USERPROFILE%\.ff-factory`) |
| `unity_editor_root` | A folder of Unity versions, searched first: `<root>/<version>/Unity.app` on a Mac, `<root>\<version>\Editor\Unity.exe` on Windows | Unity Hub's folders |
| `unity_path` | The Unity editor executable itself, used whatever the project's version | the lookup |
| `temp_dir` | `TMP`, `TEMP` and `TMPDIR` of its agents' processes (made if missing) | the system's |

On a redeploy an option left out keeps its value and `""` clears it. A path for the other OS is refused
(`checkDirs`). On a Mac with an `app_dir` the deploy writes there and the LaunchAgent runs
`<app_dir>/app/machine/daemon.ts <app_dir>/daemon.json`, logging to `<app_dir>/logs/daemon.log` (kept as "The
daemon's logs" below says). The guard
protects the `app_dir` as it protects `~/.ff-factory`. Moving it leaves the old folder's files in place (delete
them by hand); the old LaunchAgent is replaced as on any redeploy.

**Finding Unity** (`editorBinary` in `machine/unity.ts`, both OSes): `unity_path`; else the project's version
(`ProjectSettings/ProjectVersion.txt`) in `unity_editor_root`; then the editors Unity Hub lists in its settings
folder (`editors-v2.json`, or the older `editors.json`: editors the Hub was pointed at, anywhere); then the
install location chosen in the Hub (`secondaryInstallPath.json`); then the Hub's defaults
(`/Applications/Unity/Hub/Editor`, `~/Applications/Unity/Hub/Editor`; `Program Files\Unity\Hub\Editor`). The
Hub's settings folder is `~/Library/Application Support/UnityHub` on a Mac and `%APPDATA%\UnityHub` on Windows,
so a Hub whose install location is, say, `C:\Program Files\Unity\Editor` needs no option.

**Load and usage (protocol 4).** Every 15 s the daemon reports its Mac's CPU, RAM, GPU and disk
(`stats`, measured by `server/system.ts` as the portal measures its own host: RAM from `vm_stat` and
memory pressure, the GPU from `ioreg`), and every config `usagePollMinutes` (default 15; [accounts.md](accounts.md#how-often)) the plan
usage of the Mac's own Claude login (`usage`, the same promptless usage request the portal makes, with
no token in its environment). The portal keeps the load in memory only (not in state.json) and drops
it when the machine goes offline; the sidebar footer and `system_status` show every machine. The usage
is not listed in the usage meters since w1078 (no portal-run agent runs on that login; [accounts.md](accounts.md)), though the daemon still reports it. A
daemon from before protocol 4 sends neither; the machine shows "no numbers yet" until the usual
redeploy of outdated daemons updates it.

**Worker root installs** (w513, [worker-install.md](worker-install.md)): a machine installed on the computer itself with
`scripts/worker/install.ps1` or `install.sh` keeps everything under one root, reports it in its hello (`layout`), and is
never redeployed over ssh: when it is outdated, the portal says once to re-run its installer there; one with an update available is
updated by the portal's own rollout after a verified deploy ([ops-worker.md](ops-worker.md#after-a-verified-deploy-w887)).

**Versions** (w605). A daemon is versioned by the protocol it speaks (`PROTOCOL_VERSION` in
`server/machineProtocol.ts`), not by the commit it was installed from. Its hello reports the protocol, the oldest portal
protocol it still serves (`oldestPortal`), the commit (`machine/VERSION`, stamped by a deploy or the installer) and the
tools it can serve.

- **Update available** (`MachineManager.updateAvailable`, `daemonBehind`): another commit, a protocol in range. This is
  every machine right after a portal update. The machine shows "update available: it runs <commit>, this portal
  <commit>" and works exactly like a current one: it takes new agents, starts them, and resumes paused and cut-off ones
  (a restart's resume and `resumeCutOff`). Before w605 it counted as outdated, and after the update of 2026-10-07
  (portal 280ce85 to 9ea8476, every daemon on f3f19c0) the portal would not resume five paused agents until each
  installer was re-run. A worker root install is updated by FF Factory itself after a verified portal deploy ([ops-worker.md](ops-worker.md#after-a-verified-deploy-w887)), with no drain or wait: agents run on through it. Any that stays behind is told once, and `ops_worker machine_update` updates it. A daemon the portal
  deployed over ssh is redeployed by the portal once nothing runs there: no live process, no agent mid-turn by its
  record, none waiting to be resumed (checked on its hello and every 30 s, at most every 10 minutes per machine).
- **Outdated** (`MachineManager.outdated`, `protocolProblem`): a protocol out of range. The portal drives daemons from
  `OLDEST_DAEMON_PROTOCOL` (7) up, gating each newer feature on the daemon's own protocol (`SANDBOX_PROTOCOL`,
  `ATTACHMENT_PROTOCOL`, `RELOCATE_PROTOCOL`), and a daemon says in `oldestPortal` how old a portal it serves (7), so
  either side may be one protocol ahead. Only an outdated daemon refuses new agents and resumes. The portal redeploys
  one by itself as soon as no agent runs there and tells the orchestrator. Meanwhile a plain message that would start a
  new agent there is refused with "<id>'s daemon is outdated (...); redeploying it now. Try again in a few minutes.",
  but a worker's first prompt from `start_agent` (its brief) waits in the send queue and goes as soon as the daemon can
  take it (w496, [orchestrators.md](orchestrators.md#agent-limits-and-idle-workers)). Agents already running carry on.
  After an app update, agents on a machine with an outdated daemon are resumed only once it is redeployed
  (`whenCurrent`, up to 12 minutes); the orchestrator gets a `[machines]` line saying which ones resumed.

**Changing the protocol.** `server/machineProtocol.test.ts` fingerprints what the two sides send each other (the
messages in `machineProtocol.ts` and `LaunchSpec` in `launch.ts`, comments and spacing left out) and fails on any
change until someone decides: a change both sides ignore safely (a new optional field, a message the other side drops)
records the new fingerprint; one an older side would misread bumps `PROTOCOL_VERSION` and is gated on the daemon's
protocol in the portal. Measured with it: between f3f19c0 and 9ea8476 the surface changed once, w536 dropping the
optional `guard.ownCheckout`, which an older daemon reads as absent, so no bump. The daemon also leaves out any MCP tool
its own code does not know, so a newer portal cannot crash an older daemon's launch.

### Agents outlive their daemon

(w605, lothsahn: "can we make it so that the install doesn't require shutting down running jobs, and it can just attach
back to them?") Each agent process runs in an **agent host** (`machine/agentHost.ts`): a node process of its own that
the daemon starts detached, which runs the AgentSession (the Agent SDK's query, its permission prompts, the guard hooks)
and so the `claude` process and everything it starts. A daemon restart, an update, a reinstall or a daemon crash leaves
it running, mid-turn or idle. The next daemon takes it back.

- **Why detached** (measured on BEAST, 2026-10-07, with a throwaway scheduled task): the daemon's whole tree runs
  inside Task Scheduler's job object, whose limits are none (no kill on close), and `Stop-ScheduledTask` ends only the
  task's own process. What ended the agents was node itself: a plain child of node is in node's own kill-on-close job and
  dies with it, while a `detached` child lives on. On a Mac a detached child gets a session and process group of its
  own (setsid), so launchd's stop of the daemon's process group does not reach it (`launchd.plist(5)`,
  `AbandonProcessGroup`; the same way the Unity editor outlives a daemon restart there).
- **Files, not pipes.** The two talk only through append-only files in `<appDir>/hosts/<session id>/`, one writer
  each: `in.jsonl` (the daemon's numbered commands: send, interrupt, stop, mode, decide, tool answers, the editor's
  state), `out.jsonl` (everything the session records, in order: its record, transcript events with their seq set in
  the host, images, deltas, signals, tool calls), `daemon.offset` (how far the daemon forwarded `out.jsonl` to the
  portal), `host.json` (pid, host protocol) with `beat` (its heartbeat every 3 s), `state.json` (its last record),
  `place.json` (its folder and sandbox) and `host.log`. A new daemon forwards exactly what the last one had not, so the
  portal's transcript has no gap and no event twice.
- **No secrets on disk.** The launch spec holds the run's tokens (vault), so it reaches the host on its stdin at
  start and is never written down. A host therefore lives exactly as long as its agent process: through idle time
  between turns, until the process ends (a stop, the portal's idle reap, the agent's own end). The next message then
  starts a new host that resumes the conversation. Everything a host writes passes `redactValue` first.
- **Tools** (`wake_me`, `unity`, attachments...) are asked of the daemon through the files and answered by the portal
  as before. A tool call the old daemon took but never answered is asked again of the next one (`attach`).
- **Adoption.** At its start, before its hello, the daemon reads `hosts/`: a host whose pid exists and whose heartbeat
  is fresh is taken back and listed live in the hello (so the portal's `resumeCutOff` leaves it alone). One that is
  gone has what it recorded forwarded, and its session is not live: the portal resumes it with its conversation if it was
  mid-turn (as for any agent cut off), and its next message starts a new host otherwise. A host of another host protocol
  (`HOST_PROTOCOL`) is left running and not adopted.
- **An adopted host runs the code it started with** (w1166). Its guard hooks and the system prompt of its launch spec
  are in its memory, so an update does not reach them: on 2026-10-12 the update to ba015be (#359, the game's develop
  retired) adopted every host at 21:30-21:37 UTC, and workers started before it kept the old guard and the old "develop
  is the integration branch" prompt. w1145's worker (ffe7fcc1 on BEAST, started 21:04) opened game PR #1580 with
  `gh pr create --base develop` at 22:33, which the new guard refuses; w1147's (lothdesktop, started 21:06) merged #1579
  into develop at 23:20. So the portal records the daemon commit each worker process started on (`SessionInfo.ranOn`,
  from the hello), and a worker whose machine now runs another commit restarts on it at its next turn boundary, in the
  same conversation (`SessionManager.codeMove`, `Agents.codeMove`, the account move's path: its message waits until the
  old process has stopped). Never mid-turn and never while a background task runs (a build the restart would kill): that
  message reaches the running process, and the restart comes with a later one. The first message of a process on other
  code than its last opens with an `[updated]` line (`updatedNote`): its system prompt and guard are the current ones,
  and where they differ from what it read earlier in the conversation, they win.
- **Never while a night runs under it** (w8417). The nightly e2e run is a process of its worker's tree (`nohup ... &
  disown` under its Bash tool), and on Windows of the agent's job object, which lets no process break away: stopping the
  worker's idle process for the w1166 restart ended the night. That happened on LothDesktop on 2026-11-26, 11-27, 11-28 (w6962),
  12-03 (w7915, w7932) and 12-05 (w8414: at 09:33:25Z the portal restarted worker 1dd88208 onto c4214e6 during w8398's
  night). Now each daemon's `stats` report (every 15 s) carries `longRuns`: the live agents whose checkout (their spec's
  cwd) a running night is in, read from the same state files a branch switch refuses on (`nightsIn`,
  machine/switchHolds.ts; status "running", its pid alive, no older than 36 h), on every OS (machine/longRunHold.ts).
  A night is also in the checkout of the worker its state names (`workerSession`, w11689): from 2026-12-25 `nightly.sh` pointed
  `builds`, the only tie read until then, at the shared player cache once its build began, and on 2026-12-27 at 10:04Z the
  portal restarted worker d8b37e1a on LothDesktop under its night. A night tied to no live worker is logged once.
  While its machine's last report names a worker, the portal holds the w1166 restart and the account
  move (w1076) of it (`Agents.nightHolds`, logged once per night: "is not moved onto ... while night ... runs under its
  process"). It holds them too while it cannot tell (w11689, `longRunUnsure`: no report since the portal started
  or the link dropped, none for 5 minutes, or a state file the daemon could not read), and logs that; the account move then waits 10
  minutes at most, the rest `NIGHT_MAX_MS` (36 h). The idle reap, the reclaim and the moves below ask the same. The daemon reports with its stats and right
  before each turn's end (`long_runs`). Its messages then go to the process it has, on the code it started on, and the move comes with its first
  message after the night. The daemon holds its own restage too (`restageIfOther`), and the idle reap keeps it (`keepIdle`).
  The moves of its work to another computer hold too (w8425, `MoveFacts.longRun` in server/resumeMove.ts `moveDecision`):
  the w2046 room move fires on machine load as well ("N agents mid-turn on X", by the portal's count or its daemon's
  refusal; in a test it moved a worker with a night at the first drain past MOVE_AFTER_MS after a daemon's refusal, and
  past the w5942 home wait after the portal counted the cap full). Its message now waits for a seat on its own computer
  and goes to the process it has. The deploy move (w5328) decides there too and resumes it where it is; the timed
  pre-empt (`preemptVerdict`, a worker with no request left included) and the w3507 reclaim (`reclaimHold`) leave it be. This does not keep a night through a stop someone asks for, a pause, a usage
  limit, a crash, an away move (its computer offline past the grace: its report is stale by then), a w2079 hand-over
  of all its requests to other workers, a dispatcher's `stop_agent` (with `move_to` or not) or the w1668 urgent seat clearing.
  The daemon-run route that takes the night out of the worker's tree is w6367 (`longRuns` in daemon.json, Windows,
  [worker-fence.md](worker-fence.md)).
- **A restart on new code starts a new host** (w2625). A host keeps its loaded code (`LOADED_CODE`, machine/VERSION) and
  the worker tools of the spec it started with (`toolsOf`, a hash of the tools its `CATALOG` serves), and its `host.json`
  says both. On 2026-10-30 w2618's worker bcd8d4e5 on BEAST had a host started at 19:51:45 MDT, during the daemon update
  (done 19:52:09), on the code from before PR #773 (`list_ffbox_files` reading bug threads); at 19:54:19 the w1166 restart
  stopped its agent, and the new daemon handed the next message to the old host, still in its `CLOSE_GRACE_MS`, which
  started the agent again inside itself on the old code and tools: the tool stayed missing until a person stepped in. Now
  `HostedSession.send`, for a host whose agent has ended (`otherThanHost`), compares its `host.json` with this daemon's
  code and the run's tool list, as it does the credentials (w1745): either differs, or a host from before w2625 says
  neither, and the host gets a stop, and a new host started once it has closed carries the message. A live agent is never
  touched: only between turns. A worker that still ends a turn waiting for someone to restart its agent host or tools
  (`restartWait`, shared/workState.ts) is told none is needed (`restartWaitNotice`), its `ranOn` forgotten so that very
  message starts it again on its machine's code; a tool still missing then waits on a deploy (`blocked_on` deploys).
  Tests: `server/hostCode.test.ts`, and the whole race with real daemons and a host in `server/agentHost.test.ts`
  ("w2625").
- **A resumed conversation sees each tool as it is now** (w2626, lothsahn: "File a fix so workers' tool search shows the
  current tool descriptions"). Claude Code (2.1.312, "kept deferred tools") writes a deferred tool's description and
  input schema into the transcript the first time ToolSearch loads it (an attachment `deferred_tools_record`); a process
  that resumes the conversation resolves a later ToolSearch of the same name against that record, not against the tool
  our MCP server lists now, so a new host alone does not refresh it. On 2026-10-31 w2618's worker bcd8d4e5 on BEAST, on a
  host started after 08b6e2e, was shown `list_ffbox_files` with `symbols|reports|diagnosis` while its `threads` call went
  through (its record at 01:34 UTC). Now `AgentSession.start` (server/sessions.ts), before a resumed process starts,
  drops each record entry of the session's own in-process MCP tools whose description or schema differs from the
  server's (`refreshKeptTools`, `sdkToolsNow` in server/keptTools.ts), in place at the line's own length, and the
  session's log says which. Only between turns, as every process start is. A tool no longer served keeps its record.
  Tests: `server/keptTools.test.ts` ("w2626").
- **A host's end** (w799, BEAST 2026-10-09: the daemon dropped two hosts whose heartbeats were 30 s late under a release
  build while their processes ran on; it could not remove their folders, `EPERM` on Windows, and never ended them. One,
  w790's worker 38a203f0 in slot1, ran half an hour more with its claude.exe and Unity MCP chain, its `publish_attachment`
  call never read, while the portal gave slot1 to a new worker; its next message failed on the same `EPERM` and errored
  it.) Now (`machine/hostWatch.ts`):
  - A host is its **pid and start time** (`host.json` `startedAt` against the process's own start, within 90 s), so a
    reused pid is never taken for it or killed.
  - A **late heartbeat with the process alive is not an end**: the host is kept, read and answered on; silent for 5 min
    (`HOST_WATCH.HUNG_MS`) it is stopped. Only a gone pid (or one that is another program now) ends it at once.
  - **A beating host says nothing of its agent** (w3673): the heartbeat is a timer in the host, so worker 316ded29 on
    lothdesktop (2026-11-07) was adopted "running, live" by ten daemons over 12 h without a tool call. The **hang watch**
    (`machine/agentHost.ts` `HANG_WATCH`, `HostedSession.watchProgress`): mid-turn, 30 min without an `event`, `delta`,
    `amend`, `image`, `rpc` or `signal` line from its host (a message held mid-turn does not count), the daemon reads the
    CPU of its tools (everything under claude: its shells, builds and MCP servers, not claude itself) and again 5 min later. 30 s or
    more of CPU keeps it, flagged in its status detail and looked at again every 5 min (a Unity build or a timed run uses
    minutes per 5 min; a `sleep 30` wait loop on Git Bash 1.2 s, measured on BEAST), up to `MAX_BUSY_MS` (90 min by default,
    configurable per machine via `daemon.json` `hangWatch`, w11871; `maxBusyMin: 0` disables the cap) so an infinite-loop
    child process cannot bypass the watchdog indefinitely and hold a worker and build slot for hours; less CPU (or exceeding
    `MAX_BUSY_MS` while still burning CPU) ends its host's tree ("its agent host made no progress ..."), and the portal
    resumes it once (`HOST_DIED`, w2884). Its clock is kept across daemons in
    the host folder's `daemon.progress`. A claude Bash call ends by 10 min and an FF MCP call by 20 min (`RPC_ANSWER_MS`),
    so 30 min silent mid-turn is no wait of the agent's own.
  - **A message is kept until its worker has it** (w10691): `server/unreportedSends.ts` holds each message that starts a turn
    (`data/unreported-sends.json`) from its hand-over until the worker's transcript shows it. Lost (its host died first, or
    nothing ran for it in 10 min, a portal restart included), it is sent again up to 3 times, then said on its requests; a
    check-in then goes the lost check-in's way (w6768). A late look at a host that was replaced is dropped (`launchGen`).
  - **An interrupt is answered** (w3673): the daemon logs every `interrupt` and answers `interrupt_result` (delivered; its
    turn stopped within 20 s, or not, naming the host's log); `interrupt_agent` returns that, or says the machine is offline
    or did not answer in 30 s. It used to say "Interrupted." whatever happened, and a link down dropped it silently.
  - **Wait loops die with their agent** (w3673): the leftovers reaper ends a live worker's `until`/`while ... sleep` shell
    (`waitLoop`: its children only sleep, grep, tail and the like) that started before its current agent host
    (`host.json` `startedAt`): the claude it reported to is gone. Builds and the current agent's loops are kept.
  - **A closed worker's programs on the daemon's or agents' node** (w11174, `machine/nodeOrphans.ts`): workers run
    `<daemon folder>/node-v<version>`'s node (and on Windows `<root>/tools/node/node.exe`, w11355). The leftovers reaper
    spares whatever names the daemon's folder, so a worker's orphaned `node --test` was spared for its binary. That sweep
    still spares `<daemon folder>/node-v<version>`; a pass of its own after it (`nodePass`, own clocks, so it changes
    nothing the sweep decides) judges what is spared only for that node (or the npm, npx and corepack beside it), Windows
    `<root>/tools/node` processes left after the ordinary sweep (such as `scripts/testEnv.ts` children whose `FF_SESSION_ID`
    was replaced by `FF_TEST_OWNER`), and what runs below them, by session and ancestry. A closed worker's leftover is one whose own environment names that worker's session, this install root,
    machine and daemon scope, with no daemon above it. It is kept while anything above or below it is spared by the sweep,
    a CI runner's (`GITHUB_ACTIONS`, `RUNNER_TRACKING_ID`, or a runner's program or folder), a daemon or agent host, a
    person's, a running worker's, a live timed run's, still at work (2 s of CPU a minute, held 5 minutes) or unreadable,
    or while a living process above, below or beside it in its tree is of no worker, or while any program of the same closed
    worker is still at work (so a busy program's idle helper is not ended every 20 minutes, w11355). Two narrow pre-`#2645`
    cases are also handled (w11355): (1) the daemon's own node running the exact `server/hostWatch.test.ts` stand-in
    scripts (`fakeHost` parent or orphaned `setInterval` child with no live parent, or a `setInterval` child whose only
    live parent is a matched `fakeHost` parent), idle and older than 4 hours (`LEFTOVER.UNOWNED_TEST_AGE_MS`); and (2) a test `machine/agentHost.ts` (not in the
    daemon folder) whose parent is gone, whose host folder lies under `<root>/tmp/ffa-<owner>/.../hosts/<id>` of a known
    closed worker of this daemon, and whose host session is not live. A child seen for the first time counts as work for 5 minutes, and a failed
    environment read judges nothing. Whose a process is: its `FF_SESSION_ID`; in a test run, which
    drops that one, `FF_TEST_OWNER` (`scripts/testEnv.ts`); with neither, on Linux, the agent scope it runs in, if this
    daemon knows that worker. Only this pass reads the last two. **Closed, not only stopped**:
    the worker must have been closed for 20 minutes without a break (`LEFTOVER.CLOSED_GRACE_MS`), which the daemon says
    (`sessionNotClosed`) only while the portal is connected and has told it which workers may come back: none on an open or
    waiting request, with a check-in, or in `mayReturn` (`server/machines.ts` `mayReturnOf`: a standing agent, a queued
    message, a cut-off turn, a build's pause), and no agent host that may still run. Both clocks
    start again after 5 minutes without a look (the computer slept). Before the first
    signal a fresh listing must show the same tree; before each SIGTERM and each SIGKILL it must show the same program
    (command and start time) and its worker still closed. One that fails gets no further signal and is judged anew at a later
    look (after an hour if it had its SIGTERM; 20 minutes closed again if its worker was open); `log` makes the first check too. Limits: work is seen by CPU time only, so a program that only waits
    counts as idle; a program several workers share (a tmux server) carries the marker of the one that started it. The log
    says each reason once, plus a one-line hourly summary (`leftovers: daemon's node (FF_NODE_ORPHANS=...): summary: ...`) so silence never hides whether the check ran. daemon.json `env` `FF_NODE_ORPHANS`: `end` (default on every OS, w11355), `log` (`leftovers: daemon's node (FF_NODE_ORPHANS=log): would end pid ...`, nothing ended),
    or `off`. Any other non-empty value falls back to `log`. Set `FF_NODE_ORPHANS=log` or `off` in `daemon.json` `env` to turn a machine back; the mode is logged when the daemon starts.
  - **`ff-leftovers folders` and `check` keep a folder a program runs in** (w11174, `runningIn`), with the pid and the
    program: one whose command line names the folder, or whose program or working folder is in it (Windows gives no
    working folder).
  - **Ending a host** ends its whole process tree (`taskkill /T /F`; on a Mac or Linux its process group and every
    descendant), waits until it is gone, and only then removes its folder, retrying `EPERM`/`EBUSY` with back-off (node's own
    `rmSync` retries miss Windows' access-denied before Node 24.21). A host that closed by itself gets 10 s to exit first. A
    host is started with the hosts folder as its working directory, not its own folder, which Windows would then refuse
    to delete. A message sent meanwhile starts the new host once the old one is gone.
  - **The host watch** looks every minute at every host folder the daemon does not follow: a host whose process runs
    (pid and start time) is an orphan, and on the second look in a row it is stopped the same way, its folder removed and
    the orchestrator told (a `sandbox_event`). The folder of a host long gone is removed 6 h after its last write (kept
    that long for a post-mortem; the portal has the transcript).
  - **No slot twice.** While an old host's tree is being stopped (or is still closing after the portal dropped its
    session) its sandbox is reported with `lingering`: the portal does not count it FREE (`list_sandboxes` says why) or
    place a released worker there, and the daemon refuses a new agent there. That session's own next message waits for it.
  - **Tool calls always end.** A handler that throws at once is answered with its failure; a host gives up on a call
    its daemon has not answered in 20 min (`RPC_ANSWER_MS`) and tells the agent, instead of waiting forever.
- **Stops.** `Stop-FFDaemon` (Windows) spares the agent hosts and what they run, as it spares Unity, unless `-Agents`:
  a reinstall and a restart (`installScript`, `machine_daemon restart`) keep them, and a stop and the uninstall end them.
  On a Mac `launchctl bootout` stops only the daemon; a stop and the uninstall then `pkill` this daemon's hosts. The
  portal lets a daemon that says `agentHosts` in its hello restart while agents run (`controlDaemon`).
- **A host keeps the code it started on.** It imports `CATALOG` and `buildOptions` from `server/launch.ts`
  (`machine/agentHost.ts:29`), so the worker tools, the guard and the launch options of a running agent are those of the
  commit its host started on. A daemon update does not change them, and neither does the agent's own process starting again
  in its old host; only a new host does (measured, w1969: a host started at 02:53:30Z on 4408319 let `bench_queue.py timed`
  through and offered no `timed_place` after the 1dd9113 rollout at 02:59Z, while the merged guard refuses it). Check a
  new guard or tool live with a worker started after the rollout, and expect workers already running to miss it.
- `agentHosts: false` in daemon.json runs agents inside the daemon as before (they end with it).
- Tests: `server/agentHost.test.ts` runs a real daemon process and real hosts with the scripted fake agent, kills the
  daemon mid-turn and starts another (Linux and Windows in the checks job; CI has no macOS runner yet), and kills a host to
  see its agent resumed. `machineDeployWin.test.ts` runs the real `Stop-FFDaemon` against stand-in processes.
  `server/hostWatch.test.ts` (w799) runs stand-in hosts (a node working in its host folder, with a child): the locked
  folder on Windows, a late heartbeat kept and answered, an orphan stopped on the second look, a reused pid left alone;
  `agentState.test.ts` checks the slot-reuse guard from the daemon's report to the portal's FREE.

## Windows machines

A Windows PC is a machine like a Mac: same daemon, same protocol, same guard, same tools. `add_machine`
finds out over ssh which OS it is talking to (`detectPlatform` in `server/machineDeploy.ts`: `uname -s`
answers on a Mac; on Windows, PowerShell does) and records it (`platform`, also reported in the daemon's
hello). `list_machines`, the sidebar and the machine page show it.

**How the portal talks to it.** Windows OpenSSH Server hands a command to its default shell, cmd.exe or
PowerShell, and the two quote differently. So the command line is only
`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <base64>` (the same under
either shell), a small bootstrap that reads the real script from stdin as UTF-8 up to a `#FFEND` line and runs
it (`server/machineDeployWin.ts`). It never waits for EOF on stdin: on some PCs (Windows 11, cmd.exe as the default
shell) that read never returns once a few KB came in, and stdin through sshd stalls altogether after ~200 KB. So
the code bundle goes by `scp` into the user's home, and the upload script unpacks and deletes it. Nothing
depends on which default shell is set.

**What a deploy does** (all in `%USERPROFILE%\.ff-factory`, the same folder as on a Mac, or in the machine's
`app_dir`, e.g. `D:\work\.ff-factory` on a PC with several drives; see "A machine's own folders" above):

1. Probe: the user's SID and home, the newest node (the PATH, then nodejs.org, nvm-windows, Volta, fnm and
   Scoop installs), Claude Code's native `claude.exe` (an npm `claude.cmd` shim cannot be started by the Agent
   SDK, which then uses its own bundled Claude Code), git, System32's `tar.exe`, whether the user is logged on,
   and the game clone: a clone of config `repo.url` under the home folder (3 levels deep, not AppData) or
   near the top of any fixed drive (2 levels, e.g. `D:\FinalFactory` or `D:\dev\FinalFactory`).
2. Copy the portal's code (the same `git archive` of `server/ shared/ machine/ package*.json`, as a .tar.gz)
   into `app.new`, unpacked with System32's tar; `npm ci --omit=dev` with that node's own npm.
3. Stop the old daemon, `app` → `app.old`, `app.new` → `app`, write `daemon.json` (portal URL, id, token,
   repo path, claude path, the folder options) and `run-daemon.ps1`, register the **`FFFactoryDaemon`**
   scheduled task (its action and working folder in the daemon's folder) and start it. The stop looks for a
   daemon running from the daemon's folder, the default one and the previous deploy's `app_dir`, so moving the
   folder does not leave the old daemon running.

**What runs it.** The task starts at logon of that user (trigger and principal by SID), in their interactive
session (the Claude login, the GPU and the desktop Unity needs), not elevated (`LeastPrivilege`), at normal
priority (a task's default 7 would give every agent and Unity below-normal CPU, I/O and memory priority), with
no time limit and no battery or idle conditions. Its action is `conhost.exe --headless powershell.exe -WindowStyle
Hidden -File run-daemon.ps1` (headless since w603: with Windows Terminal as the default terminal, `-WindowStyle
Hidden` alone left a Terminal window open on the desktop for as long as the daemon ran), a supervisor like the portal's own `scripts/supervise.ps1`: it starts
`node machine/daemon.ts <daemon.json>` hidden, and again whenever it exits (10 s, doubling up to 5 minutes
while it keeps dying within 5 minutes). Its output is in `logs\daemon.log` and `daemon.err.log` in its folder
(every earlier run's kept, see "The daemon's logs" below), the supervisor's own lines in `supervisor.log`. Task
Scheduler restarts the supervisor itself if it fails.

**Start, stop, restart.** `machine_daemon` (orchestrator tool, and Restart/Start on the machine page) runs
over ssh: stop disables the task, ends it, kills the supervisor and the daemon with everything they started
(agents and their shells, but never a Unity editor or Unity Hub, which outlive a daemon restart as on a Mac),
and enables the task again, so it starts at the next logon; start runs the task. Stop and restart are refused
while agents run there unless forced, as is a redeploy; a daemon stopped this way is left alone by the
offline redeploy until it is started or redeployed. On a Mac the same tool unloads, loads or kickstarts the
LaunchAgent. `remove_machine` stops the daemon and deletes the task; the files stay.

**Only while someone is logged on.** The daemon lives in the user's session: it starts when they log on
(a locked screen is fine) and stops when they log off. After a reboot (Windows Update) it is back once they
log on again. A deploy while nobody is logged on installs everything and says so: the machine shows
"installed, but nobody is logged on".

**On the machine.** The daemon is the same code as on a Mac, with these differences:

- **Awake**: while any agent runs it holds `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`
  from a hidden PowerShell that waits on the daemon's pid (so a crashed daemon cannot keep the PC awake).
  The display may still turn off; set sleep to never anyway (below).
- **Load**: `server/system.ts` as on the BEAST host: CPU, RAM, disk, and the GPU: through `nvidia-smi` when it is
  there, else (an Intel or AMD card) from Windows' own performance counters, `\GPU Engine(*)\Utilization Percentage`
  (the busiest engine, summed over the processes using it, as Task Manager shows it) and `\GPU Adapter
  Memory(*)\Dedicated Usage`, read with Get-Counter (their CIM classes on a Windows whose counter names are
  localized), with the adapter's name and memory from the registry (`WIN_GPU_SCRIPT`, `parseWinGpu`).
- **Unity**: a sandbox's `unity` tool and hang/crash watch work as on a Mac (`machine/unity.ts` with platform
  win32): the editor is `Unity.exe` with `-projectPath` of the sandbox, found as above ("Finding Unity":
  `unity_path`, `unity_editor_root`, the editors the Hub lists, its chosen install location, Program Files); its
  log is
  `%LOCALAPPDATA%\Unity\Editor\Editor.log`. The editor is launched through `Start-Process` so that it is
  nobody's child and outlives a daemon restart. The dialog watch reads and presses Unity's windows with
  `scripts/unity-windows.ps1` ([unity-dialogs.md](unity-dialogs.md#macs)). No App Nap.
- **Guard**: the same rules. Killing `node.exe` or `claude.exe`, and ending, changing or deleting the
  `FFFactoryDaemon` task (`schtasks /End|/Change|/Delete`, `Stop-/Disable-/Unregister-/Set-ScheduledTask`) are
  refused, and killing Unity by hand is refused as in every sandbox (the `unity` tool restarts an editor). The daemon's folder (`.ff-factory`, or the
  `app_dir`) is protected in every spelling (`C:\Users\x\.ff-factory`, `~/.ff-factory`, `%USERPROFILE%`,
  `$env:USERPROFILE`, Git Bash's `/c/Users/...`; `D:\work\.ff-factory`, `D:/work/...`, `/d/work/...`).

### Agents' games stay off Steam (w11878)

lothsahn: "Yes, stop agents syncing to the steam cloud entirely. It's why my steam cloud filled up". Every
process an agent starts carries `FFU_NO_STEAM=1` (FFU) and `FF_NO_STEAM=1` (FF1). `shared/noSteam.ts` holds both names.

- **Where they are set:** every agent's shell (`server/launch.ts`), the daemon's own environment after daemon.json's `env`
  (`machine/daemon.ts` `putDaemonEnv`), timed runs and their players, long and nightly runs, players-broker players and
  sandbox editors. All three systems use the same code.
- **FF1's own argument.** Builds of FF1 that do not read the variable do read `-ffNoSteam`, which wins over every other Steam
  setting in the game. `machine/steamOff.ts` puts it on every sandbox editor (`machine/unity.ts`), a Unity or FF1 binary
  under `unity-slot run` (directly or through a wrapper such as `timeout`), every players-broker player and every timed
  player. A timed leg's `launch.txt` shows the argument and the two variables its player was given (no other variable). The
  broker refuses (403) arguments that ask for Steam: `-ffAutomationSteam true`, `-ffAutomationSteamLobby`,
  `-ffAutomationSteamLobbyTag`, `+connect_lobby`, `-applaunch`, `steam://`.
- **Why `FF_GAME_DATA_DIR` is not enough.** With it set the game makes no Steam Cloud call itself, but Steam's Auto-Cloud
  syncs the signed-in user's real FF1 folder for any process logged into Steam as the game, wherever that process saves.
- **The editor's import helpers** (Unity's AssetImportWorker processes) carry the variables but not the argument, and need no
  more: the game's only Steam login is `SteamworksManager.Start`, which runs in play mode, and a helper never enters it
  (read in the game's code and seen in Steam's logs on LothLaptop, 2027-01-01).
- **Not covered:** a script that starts Unity or the game inside itself (under `unity-slot run` or not) and leaves out
  `-ffNoSteam`. The editor logs into Steam only where a person turned on the game's "Log Into Steam In The Editor".
- **No exception and no switch.** An env file, daemon.json or a caller's value is replaced by `1`. A run that needs Steam
  (the nightly Steam lobby test, a `request_pair` run marked `steam`, FFU's `steam_smoke`, `workshop_live` and live hosting
  test) does not work in a game that obeys them. It is a default, not a fence: a command in an agent's own shell can unset it.
- **Never a person's.** Nothing is written to the computer's or the user's environment, the registry or a shell profile.
  `ff-leftovers launch`, the Steam client the daemon starts and the tray (which opens the person's browser) get neither.
- A game obeys them only if its build reads them; the variables alone stop nothing in a build that does not.

### Starting the Steam client (w6727)

One narrow, named operation of the Windows daemon (`machine/steamStart.ts`, lothsahn 2026-11-27: "Great.  Do it"): start the
installed Steam client in the desktop session. Workers run at Low, where Steam stops at its "registry not writable, Repair?"
dialog, and ssh lands in session 0, off the desktop; the daemon runs at Medium as the logged-in user in that user's session,
so it is the one place a Steam can start the way a person's double-click starts it.

- **What it starts.** Only the exe named by Steam's own install record (`HKCU\Software\Valve\Steam` `SteamExe`, else
  `SteamPath\steam.exe`), which must be an absolute path to a `steam.exe` that exists. The `steam_start` message carries
  `id` and a short `why` and nothing else: a path, arguments or any other field is refused. Steam gets no arguments.
- **When it refuses.** Unless the daemon runs at Medium (never Low, never High or System) in a session other than 0, and
  Windows' own `quser` shows that session as the daemon's own user's, logged in (active, or its remote desktop
  disconnected). Windows' tools run by their System32 paths. Anything it cannot read refuses too.
- **Already running:** it does nothing and says so.
- **How it starts it.** It hands the exe to the user's Explorer in that session (`explorer.exe <steam.exe>`), so Steam starts
  outside the daemon's scheduled-task job, as the shell starts a program. If no Explorer runs there (it had crashed on BEAST,
  2026-11-27), the daemon starts the exe itself, detached, in Steam's folder, with the daemon's environment less FF Factory's
  own variables and anything named like a credential. It then waits, bounded (2 min for a person's call), for steam.exe and
  its sign-in, hands it off once more if no steam.exe showed in 20 s, and answers what it saw: signed in as whom, connected
  or not, and any Steam or crash-reporter window title that is up. It reads windows and never clicks one: never press Repair.
- **Nothing lasting.** No scheduled task, service, registry value, file, firewall or network change; it reads with `reg
  query`, `tasklist`, `whoami` and `quser`, and starts nothing but that exe.
- **Who calls it.** A person's orchestrator, through `ops_worker` action `steam_start` with `machine` and one of that
  person's own open requests in `work_ids` (docs/ops-worker.md). The daemon offers it in its hello (`steamStart`).

**No start before a player (w11878).** Until w11878 a player launch on a Windows PC started Steam first when it was not
running (`SteamStarter.beforePlayer`). Agents' games stay off Steam now, so nothing calls it; the function stays, and only a
person's `steam_start` starts Steam.

Left out, on purpose: clicking or closing any Steam dialog (never press Repair; driving another program's window is
not safe to do blind); ending a Steam that hangs (it may be updating, or be a person's own Steam); timed runs (a start
would skew the timing, and solo runs need no Steam); and a watcher that restarts Steam whenever it stops (it would restart
a Steam a person closed on purpose, on their own PC).

### Adopting a registered ffu runner (w7650)

Since w8413 no machine adopts one while it is in `machine/noCiRunners.ts` NO_CI_RUNNERS (LothLaptop; "Machines that run no CI runner" below). One narrow, named operation of the Windows daemon (`machine/runnerAdopt.ts`). It finishes the install of an ffu CI runner
that a worker registered. A worker at Low can run `config.cmd`, which needs no admin, but it cannot finish the install.
The runners' home, `<root>\ffu-runners`, is Medium (`lowIntegrity.ts` CI_CHILDREN), and a scheduled task or Startup
entry that a Low process makes starts the runner at Low. The daemon runs at Medium as the desktop user, so it can do
what `install-ffu-runner.ps1` does from a person's shell. The first users were w7643's runners `ffu-lothlaptop-1` and
`-2`: registered and offline in `V:\ffw\sandboxes\agent-work\agent1\ffu-runners\<name>`.

- **What the caller names.** Only the machine and the runner's name (`^ffu-[a-z0-9-]{1,40}$`). The `ffu_runner_adopt`
  message carries `id`, `name`, a short `why` and the person's vault GitHub token. Any other field is refused. Nothing
  from the caller reaches a shell, a command line or the `.env`.
- **What it adopts.** The one folder `<root>\sandboxes\**\ffu-runners\<name>` that holds a `.runner` registered as
  `<name>` in the ffu-machines group or Final-Factory/ffu (`runnerPlace.ts` isFfuRunner). The search:
  - follows no link or junction;
  - looks at most 4 folders down;
  - skips project, repo and build folders.

  Two such folders or a runner listening in the source refuse the operation. An existing `<root>\ffu-runners\<name>`
  refuses it first, before any search, with state `already` and a word on whether a runner listens there: nothing is
  read beyond that, written, deleted, stopped or started (lothsahn installed LothLaptop's two by hand on 2026-12-02, and
  they run jobs; an adopt must never touch a runner that is installed already). A scheduled task named `<name>` that
  exists already (a runner started from another folder) is refused the same way, before anything is written (the
  installer would stop on it too, w7772, but only after its toolchain download). So is a runner of that name listening from any other
  folder (the runner census, by folder name or by its `.runner`'s `agentName`): a copy would be a second listener on the
  same registration. A listener in a sandbox is refused as `refused` ("end it first"). Both checks fail closed: a census
  that cannot be read, or a `schtasks /query /fo csv /nh` that exits non-zero or lists no task at all, refuses with
  nothing changed, so only a listing that came back without `\<name>` counts as "no such task". A `Runner.Listener.exe`
  whose command line cannot be read or parsed (another user's process, a protected one), or whose folder is not a
  drive-rooted path (started by hand as `bin\Runner.Listener.exe`, a `\\?\` or UNC path), makes the census unknown
  too: where it runs from cannot be told, so the adopt is refused (w7705, `adoptListenerRoots`).
- **The daemon log.** The line it writes for an adoption, the caller's `why` and the answer's text both, has its control
  characters (line breaks, a lone CR, escapes) turned into spaces, so neither can forge a second log line (w7705,
  `logSafe`).
- **What it copies.** Only the registration files (`runnerMove.ts` REGISTRATION_FILES). Each one must:
  - be a plain file with no other hard link, at most 64 KB, read through one handle whose volume and file id match the
    look before it (w7725, `readPlainFile`), so a link or another file swapped in before the open is refused, not read;
  - carry only the fields a registration has;
  - name GitHub Actions' own hosts (`*.actions.githubusercontent.com`, the broker, `github.com/Final-Factory`), with
    `_work` as its work folder;
  - for `.credentials_rsaparams`, be a DPAPI blob or a JSON RSA key.

  The runner's programs come from the official zip, which the script checks by its SHA-256. No registration token is used.
- **The installer.** ffu's own `tools/ci-runners/install-ffu-runner.ps1` at a pinned commit, fetched with `gh api` (the
  daemon's vault token, w11633, then a GitHub App token, then the person's vault token) and run only when its SHA-256 matches the pin
  (`ADOPT_SCRIPT`). It runs as `powershell.exe -File <script> <labels> -Name <name>` with:
  - `FFU_RUNNER_SKIP_CONFIG=1` (ffu#1492: no token and no `config.cmd`);
  - `FFU_RUNNER_NO_START=1`;
  - `FFU_RUNNER_LOGON_TASK=1`: no Startup file. lothsahn's rules are "never touch C:" and "Anything outside ffw on a
    worker machine shouldn't be written by our tooling", so the task's one trigger is the user's own logon, 2 minutes
    after it (a Dev Drive root attaches about 30 s after boot). A user who is not an administrator may give a task a
    logon trigger for themselves only (MS-TSCH 3.2.5.1.1), which is the case here. It also clears the AC-power-only
    conditions `schtasks` leaves on (DisallowStartIfOnBatteries, StopIfGoingOnBatteries): the task is a laptop's only
    start route;
  - `FFU_RUNNER_NO_REPLACE_TASK=1` (ffu#1548, w7772): the task is created without `/f`, `N` piped into schtasks' "replace
    it (Y/N)?" prompt. Over a task of that name, schtasks says "Invalid input" and exits 1, and the installer stops with
    `schtasks /create <name> failed (1), so nothing of the task was changed` before anything of the task is set (measured
    on GitHub's Windows runner, `runnerAdoptWin.test.ts`). With a stdin nothing writes to (an open pipe), schtasks waited on that prompt until killed at 30 s;
    hence the `N`. The answer carries the installer's message without PowerShell's position record ("At ... char:" to the blank line
    after it, also when the "At" line wraps: `installerTail`; checked on GitHub's Windows runner at width 120, and on
    the same output wrapped at 80 and 60). An exit 0 is checked against the task's action, which must be this install's;
  - `FFU_RUNNER_TASK_PRIORITY` from the profile;
  - `FF_WORKER_ROOT`, plus CARGO_HOME, RUSTUP_HOME and TEMP inside the root.

  It installs rust 1.94.0 in `<root>\ffu-runners\cargo` and `rustup`, and writes `.path`, `.env` and the scheduled task
  (no time limit, the profile's priority, started at logon by its own trigger). The pin is ffu#1548's merge commit 525cda6c (w7772, the first with
  `FFU_RUNNER_NO_REPLACE_TASK`). A pin change is a PR here that updates `ADOPT_SCRIPT.commit` and `sha256` together, and
  the pin test in `runnerAdopt.test.ts` with them.

  Before anything is installed (w7725), with nothing written but an empty `ffu-runners` where there was none:
  - `<root>\ffu-runners` must be a real folder (no link or junction below the root) that `icacls` (by its System32
    path) reads and does not read labelled Low or Untrusted, and so must every folder above it up to the drive root,
    none of them a link (`lowIntegrity.ts` runnerStageCheck over `folderChainProblem`, the walk the PATH check below
    makes; w7768): a folder a Low agent could write would let it plant a file the Medium installer or runner runs, and a
    Low folder above a Medium one lets a Low process rename the Medium one away and put its own in its place. Else
    refused, with the folder and the reason. The runner move's staging folder (`<root>\tmp-daemon\runner-place`, w7229)
    goes through the same check, so a root that lies below a junction is refused there too.
  - The installer is staged in a fresh folder for each run, `<root>\tmp-daemon\runner-adopt-XXXXXX` (`mkdtemp`),
    checked the same way and holding only the script and its `tmp` (the installer's TEMP), so the
    `grant-runner-task.ps1` the installer calls from beside itself is never one a run before, or anyone, left there (it
    is absent, and the installer only notes that). It is removed after the run, except after a timeout whose end is not
    confirmed (below), when the answer names it.
  - The installer's PATH is fixed first: `System32`, the Windows folder, `Wbem`, Windows PowerShell and
    `%ProgramFiles%\Git\cmd`, then each folder of the daemon's own PATH that is drive-rooted, has no `..`, `%` or quote,
    exists, and that `icacls` reads as neither Low nor Untrusted, with every folder above it up to the drive root no
    link and neither Low nor Untrusted (a link's target and the folders above it checked the same way; `adoptPath`,
    `keepPathEntry`): a Low-labelled folder anywhere above lets a Low process rename the entry away and put its own in
    its place, whatever the entry's own label (w5717). So a Medium folder kept inside a Low one is left out too. Each
    entry left out is its own daemon log line with the reason (`runner adopt: <name>: the installer's PATH leaves out
    <dir>: <why>`, through logSafe, at most 40 and then a count; w7768, `droppedPathLines`). The
    daemon's folders stay as the tail because the installer copies this PATH into the runner's `.path`, and ffu's
    Windows jobs run python, gh, node and cmake from it.
  - The installer's environment is an allow-list (w7768, `ADOPT_ENV_KEYS`, `adoptBaseEnv`): Windows' own variables
    (`SystemRoot`, `windir`, `ComSpec`, `PATHEXT`, the profile and `ProgramFiles` folders, the processor's), then that
    PATH, TEMP and TMP. Not `steamEnv`, the deny-list the daemon starts Steam with: a deny-list passes what it does not
    name, and the daemon's environment can hold `FFU_RUNNER_OUTSIDE_ROOT` and `FFU_RUNNER_GROUP` (the installer's own
    switches), `RUSTUP_DIST_SERVER` (where rustup-init downloads the toolchain from) and `PSModulePath` (where
    PowerShell loads `Compress-Archive` and `Get-FileHash` from). `PSModulePath` is set to Windows PowerShell's own
    `System32\WindowsPowerShell\v1.0\Modules` (`adoptModulePath`): with none, powershell.exe builds it from the registry,
    with every folder a program put modules in (review of #1874). `PSModuleAnalysisCachePath` is passed on: without the
    machine's own cache the first command the run looks up re-reads every module, which took over 20 s on GitHub's Windows
    image and let the 15 s kill test time out before the script's first line (measured, #1874's first Windows run).
  - The helper (`machine/winRunnerAdopt.cs`, below) is built first, by `csHelperAsync`: csc runs as a child process the
    daemon awaits, started from the spawn thread (`server/proc.ts` run, w6077), so its up to 120 s no longer hold the
    daemon's event loop (w7768; it was `spawnSync`). A helper that
    cannot be built refuses the adoption before anything is fetched, staged or written, and the daemon log says why.
  - A refused ask's log line (`runner adopt: refused: ...`) goes through logSafe, so a message key with a line break in
    it cannot forge a second line (w7768, `adoptRefusedLine`).

  Just before the installer runs, the daemon lists the scheduled tasks again (w7705): a task named `<name>` that appeared
  while the registration was copied, or a listing that fails, ends the run before the installer, and only the new folder
  is removed. A task made by hand after that listing, during the toolchain download, that runs another folder is kept
  (one a person points at the daemon's own target folder, a hand install of the same name under the same root, is taken
  as this install's and goes with the clean-up, folder and all; the person's install and the daemon's would share that
  folder anyway): the installer creates its
  task without `/f` (`FFU_RUNNER_NO_REPLACE_TASK=1`, w7772), so it fails on that task and exits non-zero. The failed-installer
  clean-up below then deletes a task only if its action names the new folder, so the person's task stays, and the
  answer says so ("a task <name> that does not name <folder> was kept (not this install's, so not deleted ...)"), apart
  from anything the clean-up left to remove by hand. Up to w7772 the
  pinned installer ran `schtasks /create /f ... | Out-Null` and replaced such a task.

  The installer gets 25 min (`SCRIPT_TIMEOUT_MS`, w7705 `runKillingTree`). On a timeout the daemon looks up its
  `powershell.exe` in a fresh process listing (its own child whose command line names the staged script), ends the whole
  tree with `%SystemRoot%\System32\taskkill.exe /T /F /PID <pid>` (the pid as its own argument), then aborts the run
  and gives it 1 min (`ABORT_GRACE_MS`) to answer. An abort after powershell has exited does nothing, and the run waits
  for every process that still holds its output, so the daemon never waits on it unbounded; execFile's own timeout, 5
  min later, is the backstop that ends that wait. The kill goes through `machine/winRunnerAdopt.cs` (`kill`, built by
  `csHelperAsync` into `<app>\bin`): it opens the process by pid, and while it holds that handle Windows gives the pid to no
  other process; on that handle it reads the parent pid (`NtQueryInformationProcess` class 0), which must be the
  daemon's own, and the command line (class 60), which must still name the staged script, and runs taskkill only then.
  A Low process cannot start a child of the daemon, so it cannot plant a match; a pid that ended and was reused between
  the listing and the kill is answered "nothing was ended" (reviews of #1850).
  - Only when taskkill answered 0 and the run then answered does the clean-up above remove the folder (and a task that
    names it).
  - Otherwise (no pid found, taskkill failed, or no answer after the abort) something of the install may still run and
    write, so the folder and any task are kept, and the answer says so: end it and remove the folder by hand, and the
    task only if its action names the folder (it may be a person's, w7772), before asking again.
  - An installer that ends by itself while its pid is looked up is answered as it is, and nothing is killed.
- **The machine's profile.** `ADOPT_PROFILES` is a fixed list in the daemon, and a machine without one is refused (the
  hello offers `runnerAdopt` only where a profile exists). LothLaptop's profile follows ffu docs/ci-runners.md (ffu#1485):
  - labels `ffu,ffu-gpu` (w7959: the OS is GitHub's own `Windows` label, which config.cmd adds), priority 7 (BelowNormal);
  - the NVIDIA card only (`WGPU_ADAPTER_NAME=NVIDIA`, `VK_LOADER_DRIVERS_DISABLE=amd-vulkan64.json`);
  - one build slot, 4 build jobs, 2 test jobs, a 12 GB target limit;
  - FF Factory's stamped python first on the runner's PATH when `tools\python`'s stamp checks.

  The `.env`'s TEMP, TMP, TMPDIR, CARGO_HOME and RUSTUP_HOME must all lie inside the root. Each is checked by its last
  value, its name matched in any case, as the runner's listener reads the file (w7705, `lastEnvValue`).
- **Start and clean-up.** The daemon runs `schtasks /run /tn <name>` and waits up to 3 min for a listener in the new
  folder. Only once the listener is up does it delete the registration files in the worker's folder, after re-checking
  that folder and the files, so the runner's private key then lives only in the Medium copy. Each file's final path is
  checked just before its own delete, and deleted by handle (w7725; lothsahn: "for the delete race, check each file's
  final path just before deleting"): `machine/winRunnerAdopt.cs` (`delete`) opens the file once without following a
  reparse point, checks on that handle that it is a plain file with one link whose final path is in the folder it
  checked, and deletes it on that same handle with POSIX semantics (w7768: `FileDispositionInfoEx`, `DELETE |
  POSIX_SEMANTICS`): the name goes at once, even while another program holds the file open, and no other handle can
  take the delete back. Where the volume answers that it has no POSIX delete (error 1, 50 or 87), the handle is marked
  for delete the old way (`FileDispositionInfo`) and, once it is closed, the file must be gone from the folder's
  listing, else the deletes stop there ("is still there after its delete (another program holds it open)"): the old way
  leaves the name until the last handle closes. That listing is read on a handle to the folder itself (no reparse point
  followed, a folder whose final path is the one checked), so a junction swapped in for the folder cannot answer for it. Worker roots on Windows are ReFS Dev Drives (`dev-drive.yml`), so which
  of the two runs there is not measured (the Windows CI test measures the POSIX delete on its runner's temp volume); the
  answer is correct either way. A
  junction put in place of the folder, or a link in place of a file, stops the deletes there, and the answer names
  where; one swapped in after the open changes nothing, since the file deleted is the file checked. If the helper
  cannot be built, nothing is deleted and the answer says so.
  - If the installer or the `.env` fails, it deletes the task first, then removes the new folder, and the source stays,
    so it can be asked again (once a kept task of that name is gone: below). It deletes a task only if one of that name is listed now and its action
    (`schtasks /query /tn <name> /xml`) is the installer's `cd /d <new folder> && run.cmd`, quoted or not (`namesFolder`;
    a folder that only starts with the new one's name, such as `<folder> - Copy`, is not it): the installer makes the task late, so a failed one often
    made none, and a task made by hand meanwhile is not this install's: that one is named as kept ("was kept (not this
    install's ...)"), never as something to remove. A step of that clean-up that fails, or a task whose action could not
    be read, is named in the answer ("the clean-up left ..."), to be removed by hand ("a task only if its action names
    <folder>, since it may be a person's"): a second ask is refused while the folder or the task is there. A task that
    appeared before the installer ran is left as it is, and the answer says a new ask is refused while it is there.
    In the clean-up a listing answers only when it exits 0 with task rows in it; one that does not names the task as
    left. A `/delete` that fails counts as done only when a listing that answered shows the task gone. Where a task may
    be a person's (its action could not be read, the tasks could not be listed, or its `/delete` failed), the answer also
    says a new ask is refused while a task of that name is there; when the second listing before the installer fails,
    it says whether a task is there is not known (w7876). The action is matched after the installer's settings step
    (`Set-ScheduledTask`, checked on Windows CI). A worker root not on a drive letter is refused up front: a relative
    root names a different folder for the daemon, the installer and the task, `\ffw` may name another drive's folder for
    the task, and a share or a `\\?\` device path is one the task's `cd /d` may not enter, and a runner there is one the
    listener check (drive roots only) cannot place, which stops every later adopt. So is a root with a `.` or `..` part
    or a doubled separator inside it, which the installer's `Join-Path` keeps in the task's action, so the install's own
    task would read as another's. Trailing separators are fine: the installer trims them.
    One gap stays: schtasks has no delete-if-unchanged, so a task of that name replaced by hand (`/create /f`) between
    the clean-up's read of its action and its `/delete` would be deleted (a second or so, while an adopt that was asked
    fails).
  - From `schtasks /run` on nothing is removed: whatever it answers (a timeout, an error after the start), the runner
    may have started, so a failed `/run` answers `failed` and keeps the folder and the task. (Looking for its listener
    cannot settle it: a listener shows seconds after the start, and the daemon's process list is cached up to 5 s.)
  - If the task starts but no listener comes up, it keeps both. Asking again then answers `already` and changes
    nothing; once the runner listens, the worker deletes its own copy of the registration.
  - Once `schtasks /run` has succeeded nothing is removed or deleted any more: an error after it (the census, the
    clean-up of the worker's copy) answers `failed` and keeps the folder, the task and the source registration.
- **Known gaps.**
  - The runner starts 2 minutes after the user's logon, not at boot: the task runs with the user's interactive token
    (`schtasks /it`), which exists only once they log on. A root that attaches later than that misses the start, until
    the next logon or a `schtasks /run`.
  - `runnerStart.ts` finds no Startup entry for an adopted runner and says so once in the daemon log (`no logon start
    entry found`); it changes nothing.
  - The task runs at priority 7. `runnerPriority.ts` enforces Normal only on LothDesktop; on LothLaptop it is in `warn`
    mode and logs the 7 once, changing nothing.
  - Writes outside ffw (lothsahn: "Anything outside ffw on a worker machine shouldn't be written by our tooling"). The
    daemon's own writes stay in the root, but the adoption makes three outside it that it cannot move:
    - the scheduled task itself, in the Task Scheduler's store (`%SystemRoot%\System32\Tasks` and the registry);
    - rustup-init's entry under `HKCU` (`Software\Microsoft\Windows\CurrentVersion\Uninstall\Rustup`), with
      CARGO_HOME and RUSTUP_HOME inside the root;
    - Windows PowerShell's module analysis cache under `%LOCALAPPDATA%\Microsoft\Windows\PowerShell`, which every
      `powershell.exe` run updates.
  - A Low process can block adoptions: a `Runner.Listener.exe` it starts with a relative path (or one whose command
    line cannot be read) makes every adopt refuse, naming the pid, until it ends.
  - `taskkill /T` ends the installer's descendants by parent pid, so a process whose parent already exited (re-parented)
    is missed. If it still holds the run's pipes, the run does not answer in the grace, and the folder and task are kept
    with an answer that says so. If it holds none, the run answers, the answer is "ended", and the folder is removed
    while that process may still run.
  - The installer's PATH checks folders, not files: a single file labelled Low inside a kept PATH folder (a `git.cmd`
    a Low process could rewrite) is not looked for. Only a process at Medium or above can put one in a Medium folder.
  - The timeout kill holds the installer's process open while it checks that its parent is the daemon and its command
    line names the staged script; a process the installer started that is not its child any more is not looked at.
  - schtasks' output is read as UTF-8 text with NULs and a leading BOM dropped (`schtasksText`), so a listing or
    definition that comes as UTF-16 reads too; a task name or folder that is not ASCII would still read wrong, and then
    matches nothing (a folder not named is "not this install's", so its task is kept). `machine/runnerAdoptWin.test.ts`
    reads real output on Windows CI and prints whether it came as UTF-16.
- **Who calls it.** Lothsahn's or Ben's own orchestrator, through `ops_worker` action `ffu_runner_adopt` with `machine`,
  `runner` and one of that person's own open requests in `work_ids` (docs/ops-worker.md). One adoption runs at a time,
  and it may take up to 25 min on a first install (the toolchain download).

### Machines that run no CI runner (w8413)

lothsahn's standing rule: "LothLaptop takes no build or test work. It shuts off (overheats) when our work runs on it." On
2026-12-05 its four ffu runners (`ffu-lothlaptop-1..4`, adopted by w7643 and w7959) ran four ffu gate builds at once, its
CPU went to 93-94% (the portal's placement lines, 08:49-08:50Z), it stopped answering at about 08:50:44Z, and three gate
jobs died with it. So `machine/noCiRunners.ts` NO_CI_RUNNERS names the machines that run no CI runner, ffu's or the game's,
by daemon id; lothlaptop is the only one. The rule is in the daemon's code, not in daemon.json or the portal's config,
because the machine standard heal raises daemon.json's runner modes again at each update, and a portal hold lapses after
12 h without the portal and resumes a suspended listener for 10 minutes a week. Since w8509 LothLaptop takes CPU build
and test work from the portal again (its noGpuWork and noLoadTests settings, "A computer's work settings" below), but its
CI runners stay off here: four gate builds at once are the load that took it down, and a runner takes jobs the portal
cannot steer. On a machine named there:

- **No start route.** RunnerEnv never restarts or revives a runner (`held`); the load gate starts none after a hold (its
  answer is "not started: this machine runs no CI runner", so the root is not tried again); the host guard starts none after
  a Dev Drive grow (`deferRunners` answers why); RunnerPlace and RunnerStart are `off`, and RunnerPlace carries on no move
  under way either (`never`: a move's keep-up or put-back would start a runner); RunnerAdopt is not offered
  (`RunnerAdopt.offered` is false) and refuses an `ffu_runner_adopt` anyway. Its ADOPT_PROFILES entry stays as the record
  of what it was.
- **A look that stops them** (`NoCiRunners`, 5 s after the daemon starts, then every 10 minutes), for runners under the
  worker root only (one outside it is reported, never touched): first each runner's registration files under the worker
  root (`.runner`, `.credentials`, `.credentials_rsaparams`, `.runner_migrated`, `.credentials_migrated`) are renamed with
  a `.no-ci-w8413` suffix in the same folder (a time after it when that name is taken), so neither its logon task nor
  `run.cmd` can connect it; then every `Runner.Worker` and then `Runner.Listener` whose path shows a runner folder (`bin`,
  or a self-updated runner's `bin.<version>`, with `run.cmd` beside it) is ended with its whole process tree
  (`taskkill /T /F`, so a job's build tools stop too; the job then fails on GitHub). The scheduled tasks that start one are
  reported, never changed: Task Scheduler keeps them on C:, which this never touches. It looks in `<root>\ffu-runners`, in any `ffu-runners` folder up to four folders below `<root>\sandboxes`
  (never through a junction or symlink), and in the folder of any listener that runs from a runner's `bin` folder with a
  `run.cmd` beside it. An operations runner (its folder holds `ff-ops-runner`) is left alone, and so is any task whose
  action names its folder: it takes FF Factory's deploys, never a build or test. Its lines start `no ci runners:` in the
  daemon log; what it did is said each time, what it could not do or see (a listener run elevated or as a service, whose
  path it cannot read; tasks it could not list; a runner folder outside the root, whose files it leaves) once while it lasts.
- **GitHub.** The registrations themselves are removed by an organization admin (Settings, Actions, Runners, or
  `gh api -X DELETE orgs/Final-Factory/actions/runners/<id>`): the vault's GitHub tokens read runners only (docs/vault.md,
  "Self-hosted runners (organization)"; a delete answered 403 on 2026-12-05). Meanwhile they stay offline, and GitHub hands
  a job only to an online runner.
- **Lifting it** no longer needs a PR for the runners: the `ci_runners` setting (w9551, "Scaling CI runners" below) says how many of each kind run there, and its code default for LothLaptop is the w9541 allowance (all four). Its other routes (adopt, place, logon entry, revive, start after a hold or a grow) stay off until its line leaves the table.
- **Allowed runners (w9541).** `CI_RUNNERS_ALLOWED` names runners a machine in the table runs all the same. lothsahn,
  2026-12-17: "Actually turn on all 4": LothLaptop runs `ffu-lothlaptop-1..4` again. Every other route stays off there
  (no adopt, place, logon entry, revive, or start after a hold or a grow); the look itself, every 2 minutes there instead
  of 10, puts an allowed runner's set-aside registration back (only where the file itself is missing), sets its `.env`
  build lines (lothsahn, the same day: "Just turn them on", "If the laptop shuts off, it shuts off": `FFU_BUILD_SLOTS=4`,
  so all four build at once; `FFU_BUILD_JOBS` and `CARGO_BUILD_JOBS` 16; `RUST_TEST_THREADS` 32), never ends its listener, and starts it
  through its own scheduled task (`Start-ScheduledTask`, the task unchanged) when no listener of it runs. Each look logs
  `no ci runners: health:` with every thermal zone in °C, its passive limit and throttle reasons, CPU % and free memory.
  Labels on GitHub: 3 and 4 `self-hosted, Windows, X64, ffu-windows, ffu`; 1 and 2 also `ffu-gpu` (pinned to the NVIDIA
  card by their `.env`, never the Radeon iGPU); only an organization admin changes a label. To stop them again, drop the
  machine's entry from `CI_RUNNERS_ALLOWED`: the next look sets their registrations aside and ends them.

### Scaling CI runners (w9551)

lothsahn, 2026-12-17: "make the number of workers that are enabled on a machine (for each type, category, whatever)
configurable via a setting you can just adjust. That way it's not hardcoded in code and doesn't require a PR. You should be
able to upscale and downscale CI runners, as long as those runners are already created in github (or I make them in github)".
So each machine's CI runner count, by kind, is a live setting like noGpuWork: the `ci_runners` tool (dispatcher and person
agents, group machines) sets and reads it, the portal keeps it in the machine's record (`ciRunnerCounts`, kept across
restarts, each entry with who set it, when and why), and the daemon applies it on its next pass. No PR, deploy or update.

- **Kinds**, by the runner's GitHub labels (`shared/ciRunnerCounts.ts` `runnerKindOf`): `ffu-gpu` (label `ffu-gpu`), then
  `ffu-world` (label `ffu-world`), then `game` (label `ffgithubrunners`, the game repo's CI), then `ffu` (label `ffu` or any
  `ffu-*`), else `other`.
- **Setting a count:** `ci_runners machine=<id> kind=<kind> count=<n> why="..."`; `count=all` runs every installed one
  (no limit), `count=default` drops the entry so the code default holds. Without a kind or count it only reads back. The
  call logs `[machines] <id> ci_runners <kind> <n> by <who>: <why> (was ..., now ...; w9551)` and answers the read-back:
  each kind's count and where it came from (set by whom, a default, or all), then each runner on the machine with its kind,
  its state there (busy, running, suspended: scaled down, hold, timed run or CPU gate, stopped, set aside), the plan's word
  (on or off) and GitHub's status (online or offline, busy). `list_machines` shows the same line for each machine.
- **Defaults** (`CI_RUNNER_COUNT_DEFAULTS`): only LothLaptop has one, `ffu-gpu 2, ffu 2, every other kind 0`: its four ffu
  runners on (w9541: `ffu-lothlaptop-1..2` carry `ffu-gpu`, 3 and 4 `ffu`), nothing else. Every other machine has none:
  every installed runner runs, as before.
- **The plan.** Every minute, and at once after a change, the portal works out each machine's plan from its daemon's report
  (the runners installed there and their live state), GitHub's runner lists (read every 3 minutes with etags: the
  organization's and the ffu and game repositories'; a list the token may not read is skipped for an hour) and the counts:
  for each kind with a count, that many runners are on, busy ones first, then running ones, then by name; the rest are off.
  It sends `ci_runner_plan` when the plan changes and every 10 minutes; the daemon keeps it in
  `<root>/tmp-daemon/ci-runner-plan.json`, so a restarted daemon applies it before the portal speaks again. A runner GitHub
  does not list is never planned: it is not registered, so it is left as it is.
- **Scaling down** never ends a job and deletes nothing: the load gate (`machine/loadRunners.ts`) treats an off runner like
  a hold, so an idle listener is suspended at once and a busy one when its job ends (`ci runners: runner X (listener pid N)
  suspended: the ci_runners setting scaled its kind down ...`). GitHub then shows it offline after a minute or so and hands
  it no job. Its registration, folder and scheduled task stay as they are.
- **A runner that is off stays off through a daemon stop, an update and a restart** (w11667). Its listener stays suspended
  while no daemon runs. A new daemon resumes no suspended listener until it has found the runner folders and matched them to
  the kept plan (`CiRunnerScale.ready`); it used to resume them all 5 seconds after its start, and LothLaptop's
  ffu-lothlaptop-4 took a job that way on 2026-12-27. If the plan's file is lost, runners suspended as scaled down stay so
  until the portal's next plan. A plan that leaves a runner out (GitHub refused one of the lists) does not turn it on. A
  timed run that ends hands an off runner to the load gate instead of continuing it. Two gaps remain, and in both a job
  already taken runs to its end before the suspend: after a reboot a runner's own service may start it before the daemon
  does; and after 7 days off a listener is resumed for 10 minutes, or GitHub would remove its registration after 14 days.
- `ci_runners` shows how old the GitHub reading is beside each runner, and marks it `STALE or late` where it disagrees with
  the computer ("busy" with no job there, "online" while suspended).
- **Scaling up** resumes a suspended listener on the daemon's next pass (15 s), and, on Windows, starts an off runner that is
  stopped, registered and installed (its `.runner` in place) through its own scheduled task or `run.cmd`
  (`hostGuard.ts runnerRestartScript`), at most once every 10 minutes per runner, never during a portal hold or a timed run,
  and never on a machine in `NO_CI_RUNNERS` (w8413's look starts its allowed runners there). On Linux and macOS a stopped
  runner's systemd unit or launchd job restarts it by itself; the setting resumes the suspended ones.
- **On LothLaptop** (w8413's table) the look also reads the plan: a runner the plan turns on is allowed as w9541 did (its
  registration put back, its listener never ended, its task started), and one it turns off is left to the load gate (spared:
  not set aside, not ended), so a scale-down there is a clean drain too. Until the portal's first plan the code default
  (w9541's `CI_RUNNERS_ALLOWED`) holds.
- **Never:** this creates, registers, unregisters or deletes no GitHub runner, and changes no label (lothsahn, w9551: "only
  already-registered ones are scaled. lothsahn creates new ones in GitHub himself"). To add a runner, register and install
  it on the machine first (an organization admin), then raise the count.
- The daemon reports its runners (`ci_runners`, every 15 s when they change); its lines start `ci runners:` in the daemon
  log, the portal's `[machines] <id> ci_runners plan:`. Tests: `server/w9551CiRunners.test.ts`.
- **In a project's portal** (w11634) the runners are only shown: its read-back names the main daemon's plan, or says
  `OLD READING` with the age. Set counts and holds in the main portal ([multi-project.md](multi-project.md)). In the main
  portal the `daemon` time is the last change, since a linked daemon reports every change; an offline one's reading turns old.


### Setting up a Windows PC (for its owner)

Once, on the PC, as the user whose desktop the agents should run in. Commands are for an **administrator**
PowerShell unless it says otherwise.

1. **Tailscale.** Install it from tailscale.com and sign in. The portal host (BEAST) must reach the PC over
   the tailnet: either join Ben's tailnet (Ben sends an invite), or keep your own tailnet and share the
   machine with Ben (admin console → the machine → Share). Nothing is needed the other way: the daemon reaches
   the portal at its public URL.
2. **OpenSSH Server**, started now and at every boot:

   ```powershell
   Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
   Set-Service -Name sshd -StartupType Automatic
   Start-Service sshd
   # Recommended: PowerShell as the ssh shell (cmd.exe, the default, works too).
   New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -PropertyType String -Force
   ```

   The installer adds a firewall rule for port 22 (`Get-NetFirewallRule -Name OpenSSH-Server-In-TCP`).
3. **BEAST's public key.** Ben sends the one-line public key of the portal host (its `id_ed25519.pub`).
   Where it goes depends on your account, which is the quirk to watch for: **for a member of the
   Administrators group, OpenSSH ignores `~\.ssh\authorized_keys`** and reads only
   `C:\ProgramData\ssh\administrators_authorized_keys`, which must be writable by Administrators and SYSTEM
   only:

   ```powershell
   # An administrator account:
   Add-Content -Path C:\ProgramData\ssh\administrators_authorized_keys -Value '<the key Ben sent>'
   icacls.exe C:\ProgramData\ssh\administrators_authorized_keys /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F'
   # A standard account instead (in that user's own, non-admin PowerShell):
   New-Item -ItemType Directory -Force $env:USERPROFILE\.ssh | Out-Null
   Add-Content -Path $env:USERPROFILE\.ssh\authorized_keys -Value '<the key Ben sent>'
   ```

   Your ssh user name is what `whoami` prints after the backslash (with a Microsoft account, the local
   account name, usually your folder under `C:\Users`).
4. **Tools**, then log in to Claude Code and clone the game, in a normal (not administrator) terminal:

   ```powershell
   winget install OpenJS.NodeJS.LTS      # node 22.6 or newer
   winget install Git.Git                # git and Git Bash (Claude Code needs it); includes git-lfs
   irm https://claude.ai/install.ps1 | iex   # Claude Code, the native claude.exe
   # A new terminal, then:
   claude                                 # log in once, then /exit
   git lfs install
   git clone https://github.com/Final-Factory/FinalFactory.git D:\FinalFactory   # or under your home folder
   ```

   Clone from a normal terminal: a clone made from an administrator one is owned by Administrators, and git
   in the (non-elevated) daemon then refuses it as "dubious ownership". For Unity work, install Unity Hub and
   the project's Unity version (ProjectSettings\ProjectVersion.txt) in the Hub's default or chosen folder
   (the daemon reads the Hub's choice). Unity installed elsewhere, or files on another drive: give `add_machine`
   `unity_editor_root` or `unity_path`, `app_dir` and `temp_dir` (above).
5. **Never sleep** while plugged in, and stay logged on (locking the screen is fine):

   ```powershell
   powercfg /change standby-timeout-ac 0
   powercfg /change hibernate-timeout-ac 0
   ```

6. **Tell Ben** the PC's Tailscale name as it appears in his tailnet (the MagicDNS name, or its 100.x
   address), your ssh user name, and a short machine id (letters, digits and dashes; it is stored lower-case
   and shown as you wrote it, e.g. `LothDesktop`).

Then Ben, on the portal host, adds an ssh alias and checks it answers without a password:

```text
# ~/.ssh/config on BEAST
Host lothdesktop
  HostName <the Tailscale name or 100.x address>
  User <the ssh user name>
```

`ssh lothdesktop exit 0` must return at once. Then `add_machine` with `id: LothDesktop` and
`ssh_host: lothdesktop` (or the Add button in the sidebar) does the rest; `list_machines` shows the progress.


## The machine baseline (w6603)

Every machine of one OS should run the same tools and features; only sizing (agents, editors, sandboxes, disk and RAM
thresholds) and its folders may differ. Each daemon reports, in its hello (probed at most once an hour):

- `tools`: the versions of its own node, the agents' node (`tools/node` where installed), claude (its configured one, else
  the Agent SDK's own binary the sessions start), git and bash (`tools/git` on Windows where installed), gh, python
  (the one the daemon runs its trusted scripts with, below; `missing (only the Microsoft Store alias)` when that alias is
  all it found) and uv; `missing` or `failed (exit N)` when a tool does not answer.
- `flags`: its daemon.json feature keys (`FEATURE_KEYS` in shared/machineBaseline.ts: the fences, locks, guards and
  similar; sandboxCacheTrim only as `on`/`off`, its numbers being sizing), each as JSON with paths under its root written
  `<root>`; `unset` when absent. Every other DaemonConfig key is listed in `NON_FEATURE_KEYS`, and a test fails on a new key
  in neither list. The report is taken at each hello (a link that stays up keeps the one from its connect).
- with the flags, the helpers the installer put outside its root. On Windows they are read from the machine itself,
  unelevated (w6913, machine/helperBaseline.ts, docs/worker-install.md "The helper baseline"): `install.nodeRule`,
  `install.slotRules`, `install.ffuRules`, `install.unityRules`, `install.slotFile` and `install.portalSsh`, each `ok`
  (`tailnet` for the node rule) when the machine has what the installer gives every Windows worker (w8276, the enforce stage of w8248: `home network on public networks` for a slot or editor rule from before w8248 that takes the home network on a Public network too, drift the heal fixes, and that note in brackets after a `missing` or `unread` value beside one; `half a pair <n> of <m>` for a slot or editor lacking a rule of its pair, or with one on the wrong profile; an editor has a pair for TCP and one for UDP; w8386: `blocked by a Windows rule <n> of <m>` when a Block rule outside the installer's groups beats the allow (drift the heal fixes, as firewall.ps1 removes such a Block for its own paths), a program not on disk not counted as missing or blocked (an open, unread or public rule on it is still said), and the editors include the machine's own `unity_editor_root` and `unity_path`); `install.promptRules` (w8275, warn only, never drift nor compared across
  machines) lists the Windows-prompt Allow rules on finalfactory.exe and Unity.exe copies outside the installer's groups,
  said on list_machines as `Windows-prompt firewall rules (w8275, warn only: ...)` with each rule's profile, addresses,
  whether it is open on Public or to any address and whether its program is gone (docs/worker-install.md); list_machines also
  says `helpers off the baseline (w6913): ...` for a Windows machine off it, and when its heal prompt was declined. On macOS and Linux they are read
  from the machine too (`readUnixHelpers`, the same check on every OS): `install.slotFile` (`~/.config/finalfactory/player-slots.json`
  points at this root's players with its pair count; a test install, which writes none, is `ok (a test install makes none)`)
  and `install.portalSsh` (`ok` when an sshd answers on 127.0.0.1:22 and `~/.ssh/authorized_keys` holds the portal's key,
  `ok (no sshd)` when none answers: Remote Login and sshd are never turned on). There are no firewall rules there. A daemon
  older than this reports root.json's `install.firewallGroups` and a yes/no `install.portalSsh`, which the card never judges.

list_machines compares each machine with every other machine of its OS that has a report (an offline one by its last
report), adding the portal's own sandbox
settings for it (Library seed set or not, editors below normal, slot repos, commit check), and prints
`baseline (w6603, warn only): off its Windows PC baseline: <key> <its value> (<other value> on <machines>)`. A key only one
machine reports is no drift. It changes and refuses nothing: the fix for a difference is the installer/updater or the
portal setting, never a hand edit on one machine.

**The machine config (w6949, warn only).** Each worker's chosen values (daemon.json's feature keys and choices, the
portal's record and per-machine settings, its holds) are to live in one `machine.json` at the OS's config place, outside
the ffw root: docs/machine-config.md. list_machines adds `machine config (w6949, warn only): ...` where the daemon or the
portal is off that file, and names the drift above that the file does not hold. A machine whose daemon.json says
`machineConfig: enforce` shows `machine config (w7002, enforce): ...` instead. Once its daemon has checked the file (the
fence on, a trusted owner, its own id), the portal takes the file's values and sends the daemon a person's changes to
write into the file, and that line says what it took (`the portal took from the file: maxUnity 3 -> 2`), what it keeps as
its own (out of its bounds), what the file gets and why a write was not made. Until the file is checked, or when it is held, the line shows the drift and `the portal
takes nothing from the file: <why>` (docs/machine-config.md, "The portal's values").

**The daemon's node (w6603).** Each OS has one node its daemon runs on, `PINNED_DAEMON_NODE` in
shared/machineBaseline.ts: the agents' pinned node (`AGENT_NODE` in server/agentNode.ts, v24.22.1, and FF_NODE_VERSION in
scripts/worker/tools.sh on a Mac or Linux; a test keeps them equal), on every OS since w7004.

**The pinned tools (w7004, warn only).** `PINNED_TOOLS` in shared/machineBaseline.ts holds each OS's pinned version of the
daemon's and agents' node, the daemon's python (`DAEMON_PYTHON`), the agents' git on Windows (`AGENT_GIT`) and claude (the
Agent SDK's own binary, `claudeCodeVersion` of the locked SDK); tests keep each equal to its source. The daemon also reports
where each tool it probed is, as `<tool>.from` in its tools: `ffw` (under the root or the daemon's folder), `profile` (under
the user's home) or `system`. list_machines starts the line with each tool off its pin, or in `ROOT_TOOLS` and not run from
the root, even when every machine of its OS agrees: `off the pins: claude 2.1.312, not the pinned 2.1.323, from profile; uv
from profile` (lothsahn, 2026-11-29: "Dependencies that the workers use like python and UV and such should be installed
and updated by the installer"). gh and uv have no version pin yet; git and bash on a Mac or Linux come from the system.
Nothing acts on the line.

The Windows installer and every update put the daemon on it (`installDaemonWin`, scripts/worker/worker.ts):
`ensureDaemonNode` places the daemon's own copy at `<root>\daemon\node-<version>\node.exe`, in the daemon's folder that no
daemon labels Low, unpacked from the zip the agents' node keeps in `<root>\daemon\agent-node` (one download for both) and
hashed against the pin before it is used. It is not `<root>\tools\node`, which a rollout swaps (when its node fails a check or
the pin changed, w7898) while agents run from it. A copy there that hashes to the pin is kept as it is (the running daemon holds it open); anything else is replaced.
npm ci and `run-daemon.ps1` then use that node. When it cannot be placed (no download, a wrong hash), the install says
`WARNING: Daemon node: ...`, keeps the node the daemon had, and the next update tries again: a machine is never left with
no node for its daemon.

Low workers start that node too: ff-pr, ff-leftovers, ffu-slot, the Unity slot shims and the gh shim and its credential
helper all run the daemon's `process.execPath`, and Windows needs read access to start an exe. So the read fence gives
`node-<version>` back to reads (`FENCE_READ_ALLOW`, server/daemonReads.ts; machine/readFenceGaps.test.ts checks every
node the shims start), and `ensureDaemonNode` sets the folder's own plain Medium label before it moves it into place.

**The daemon's python (w6899).** The daemon runs `bench_queue.py` (every `unity-slot run`'s bench ticket) and the guard's
`pr_evidence.py` at its own level with a python it trusts (`trustedPython`, machine/evidenceGate.ts). Before w6899 that
was whatever `python` its PATH had once worker folders were dropped: Ben's profile Python 3.10 on BEAST, a 3.12 on
LothDesktop, and on LothLaptop only the Microsoft Store alias, so every `unity-slot run` there was refused (`no python on a
trusted PATH`). No machine had a python from the installer (lothsahn, 2026-11-29: "Python and every worker tool get
installed into ffw by the installer or updater, and machines are identical per OS").

The Windows installer and every update now put python.org's own 3.13.17 package (NuGet `python`, the full installer
layout; `DAEMON_PYTHON` in server/daemonPythonPin.ts) at `<root>\daemon\python-3.13.17\python.exe` (`ensureDaemonPython`,
server/daemonPython.ts), the same way as the daemon's node: the package's SHA-256 checked and kept in
`<root>\daemon\python-package`, unpacked with Windows' tar.exe into a stage, labelled plain Medium (the read fence gives the
folder back, `FENCE_READ_ALLOW`), every file hashed against the pin (Python's own `__pycache__` folders left out), run once
(`-I -V`) and renamed into place. A copy that hashes to the pin is kept; anything else is replaced; when it cannot be
placed the install says `WARNING: Daemon python: ...` and the daemon finds its python as before.

On Windows with no `FF_PYTHON`, `trustedPython` takes that copy first, then the trusted PATH. A Microsoft Store app
execution alias (any `...\Microsoft\WindowsApps` folder) never wins the lookup on any Windows machine: `resolveTrusted`
skips the folder, and the refusal names the alias it skipped and the daemon python the next update puts there.
Without that label, the new folder stays closed to Low reads like the rest of the daemon's folder until the restarted daemon's
label pass reaches it, which took minutes on LothDesktop (w5980). A label it cannot set counts as a failed placement
(review w6655).

Recovery needs nobody at the machine: the install keeps the supervisor it replaces as `run-daemon.ps1.old`, and the update
job's rollback (`rollbackScript`, server/machineDeployWin.ts; scripts/worker/linkJob.ts puts the old code back when the
new daemon does not come up) puts it back with `app.old`, so the old code starts on the node it ran on before. The one
that failed stays as `run-daemon.ps1.failed`. A node folder of another version goes once neither supervisor names it.

## The daemon's logs

A machine daemon logs to `<app_dir>/logs/` on its machine: `<root>/daemon/logs` on a worker install (`F:\ffw\daemon\logs`
on beast, `D:\work\ffw\daemon\logs` on lothdesktop), `~/.ff-factory/logs` (`%USERPROFILE%\.ff-factory\logs`) on a
portal-deployed one. Nothing is written outside that folder. A worker on the machine reads it, read-only (w3670,
`server/daemonReads.ts`; docs/portal-logs.md has the list of what stays closed). A restart never erases a log (w2038: two restarts on beast, at about 08:30Z and 11:10Z,
overwrote the one `daemon.log.prev` it then kept and erased 08:15-08:30Z):

- `daemon.log` (and on Windows `daemon.err.log`, `supervisor.log`) is the live file.
- Each closed run or roll is `<file>.<UTC stamp>`, the stamp being when it closed (`daemon.log.20261024T083049123Z`).
  Windows: the supervisor (`run-daemon.ps1`, `server/machineDeployWin.ts` `supervisorScript`) moves daemon.log and
  daemon.err.log there before every start. macOS (launchd) and Linux (systemd `append:`) append across restarts; the
  daemon copies a live file out and truncates it once it passes 20 MB. A `daemon.log.prev` an older supervisor left is
  renamed to its stamp at the daemon's start.
- Every archive but each file's newest is gzipped (`.gz`; read with `zcat`, `gzip -dc`, or PowerShell's
  `System.IO.Compression.GZipStream`).
- Kept: every archive of the last 14 days, and at least the newest 20 whatever their age, while the folder (live files
  included) stays under 200 MB; over 200 MB the oldest go first. At beast's pace that is days to weeks of lines.
- The daemon does this at start and every 10 minutes (`machine/logRetention.ts`, `LOG_RETENTION`), and logs one `logs:`
  line when it rolled, gzipped or removed anything. Tests: `server/logRetention.test.ts`.

A worker usually cannot read this folder (the daemon's folder is a protected path, docs/portal-logs.md): the ops worker
or ssh reads it.
## A machine's disk breakdown (w8091)

Each daemon keeps a du-style breakdown of its install folder: df for each volume, then the largest folders three levels deep,
each with its size, files, folders and newest change. It is taken at the lowest priority, daily, every 3 h while space is short,
and on demand. Read it with the portal's `disk_usage` tool (`focus` for one subtree, `refresh` for a new scan). Workers on the
machine can read the kept `disk-usage.json` in the daemon folder. See [disk-usage.md](disk-usage.md).

## Pausing a machine

A Windows PC's owner pauses and unpauses all FF Factory work on it from a tray app the daemon installs (w1532, lothsahn,
2026-10-19: "I would like the daemon to install a small taskbar app that you can right click to pause and unpause all work
on that machine ... a schedule that you can configure ... If someone clicks the mouse or types a key, it should pause and only
unpause after 90 minutes of inactivity. Unpausing via the taskbar should prevent any such pausing for 30 seconds after
unpausing in the taskbar. When pausing, workers should be instructed to finish up their work, commit anything unfinished, and
hand their jobs back to the dispatcher to be scheduled on other computers."). Windows only for now.

A pause stops work, never maintenance (w6873): the rollout after a deploy, ops_worker `machine_update`, its fence and tool
settings and the drift check reach a paused, online computer, which stays paused; "Offline and paused computers take no
work" below lists what it does and does not block.

While paused the daemon itself sits near idle (w9235). Each recurring timer in `machine/daemon.ts` has a policy in
`machine/pauseTimers.ts`, and a test fails for one that has none: `keep` (portal link, tray, self-update, supervisor
health, the stats with free disk space, the gate that holds the CI runners), `skip-when-paused` (background maintenance)
or `skip-when-paused-quiet` (what agents and editors need until the last of them has ended). The disk stays watched:
free space is read every minute and reported to the portal, and below the soft threshold a low-space clean-up pass runs,
repeated at most hourly while free space holds (after 15 minutes if another 1 GB went). The hourly clean-up, the disk
breakdown and the slot cache refresh wait for the unpause.

- **The tray app** (`machine/tray/FFFactoryTray.cs`, `machine/tray.ts`). The daemon builds it with the C# compiler .NET
  Framework 4 puts on every Windows 10 and 11 PC (`Framework64\v4.0.30319\csc.exe`: C# 5, no SDK, no binary in the
  repository) into `<app_dir>/tray`, outside the `app` folder an update swaps, and builds it again whenever its sources
  change, so a daemon update updates the tray. The daemon runs from its logon task in the user's interactive session
  (`taskXml`, InteractiveToken), so the app it starts shows in that user's notification area and starts at logon with the
  daemon. They talk over the app's stdin and stdout, one JSON object per line, in UTF-8; the app ends when its stdin closes,
  so a daemon that stops takes its tray with it. Its icon is the portal's browser-tab favicon (`machine/tray/fff.ico`, drawn
  from `web/index.html`'s SVG by `make-icons.py`), with a grey F and an orange pause sign while paused. On Windows 11 it shows
  itself in the taskbar once, the first time (`NotifyIconSettings\…\IsPromoted`); the person's own choice after that stands.
  Its menu: the state and why, what happens next, the agents working here, Pause all work / Unpause, Work schedule…, Pause
  when someone uses this PC, Allow closing Firefox from this menu and Close Firefox to free RAM ("Closing Firefox to free
  RAM" below), Open FF Factory. `daemon.json` `"tray": false` turns it off; a daemon a test builds has none unless asked. The schedule window is not modal (`Show()`, so the menu stays usable): a WinForms button's `DialogResult`
  closes only a window shown with `ShowDialog()`, so its Cancel calls `Close()` itself (w1574, lothsahn: "The work schedule
  dialogue box in The task tray cancel button does not work"). Cancel, Esc and the X close it unsaved; checked on beast by
  window messages (BM_CLICK on Cancel, WM_SYSCOMMAND SC_CLOSE), where main's Cancel left it open.
- **How the three combine** (`machine/pauseRules.ts`, `server/pauseRules.test.ts`). The latest event wins, and a person at
  the keyboard wins over both. The base state is the latest of a tray Pause or Unpause and the schedule's last edge (a
  window's start unpauses, its end pauses, as lothsahn asked). So a tray pause holds until the tray unpauses or the next
  window starts, and a tray unpause outside the window holds until the next edge; without a schedule the tray's last word
  holds. Where the activity pause is on, a person's key or click pauses a machine that would run until its idle minutes
  (default 90) pass without one, inside the window or under a tray unpause, and holds across a window's start (someone is at
  the machine). A tray unpause clears it and ignores input for 30 seconds. Changing the schedule never brings back a tray word
  the schedule had already replaced.
- **The activity pause is off unless a machine turns it on** (w1574, lothsahn, 2026-10-19: "We want it off on all of the
  workers currently so that they continue to work even if a user is at the station"; "I will be adding some new workers soon
  that will want that on"). It is config `machines.activityPause` on the portal, per machine: `enabled` (default false) and
  `idleMinutes` (default 90, 1 to 1440), each true/false or a number for every machine, or `{ "<machine id>": …, "*": … }`.
  While it is off, the daemon does not even keep a person's input (`machine/pause.ts` `input`: logged once a minute as
  "ignored: the activity pause is off on this machine"), so turning it on later never pauses for a key pressed before.
  **To turn it on for a machine**, any one of:
  - the settings tool: `set_app_config` key `machines.activityPause.enabled`, value `true`, `machine` `"<id>"` (and
    `machines.activityPause.idleMinutes` with a number of minutes, the same way);
  - the portal: the machine's panel (Machines, the machine), the "Input ignored" row's **Turn on** (and its minutes list);
  - the tray on that PC: **Pause when someone uses this PC** (ticked is on). The daemon tells the portal (`activity_set`),
    which writes that machine's config entry and sends it back.

  The portal sends each daemon its setting at connect and whenever it changes (`activity_config`), and the daemon keeps it in
  pause.json, so it holds while the portal is unreachable. A tray choice made while the portal is unreachable is told again
  when the portal answers with the old one. A pause.json from before w1574 (no `"v": 2`) had the activity pause on by default:
  the daemon's update turns it off once and logs "the activity pause is now off on this machine". A daemon from before
  w1574 ignores `activity_config` and still pauses on input by itself; the portal then ignores its activity pause while the
  machine's setting is off (`server/machines.ts` `takePause`: "input ignored: the activity pause is off for …"), so the
  machine keeps its work. The journal's "machine <id>: activity pause off|on (N min idle) on the machine" lines are the
  machine's own report of its setting (`portal_logs`, grep "activity pause").
- **The settings live on the machine** (`<app_dir>/pause.json`, `machine/pause.ts`). The schedule is about the person at that
  PC, so it works while the portal is unreachable and survives a daemon restart or update (the pause, the schedule and a
  person's last input are all kept there). The portal shows the schedule read-only (`pause` in the hello and in a `pause`
  message, kept on `Machine.pause`). Defaults: no schedule, the activity pause off, 90 minutes.
- **A person's input, not a program's.** Low-level keyboard and mouse hooks count a key press or a mouse button press that
  carries neither `LLKHF_INJECTED`/`LLMHF_INJECTED` nor their lower-integrity forms. Measured on beast (2026-10-19, the real
  tray app): `SendInput`, `keybd_event` and `mouse_event` (what `scripts/agent/osdrive.py` and test tools use) all arrive
  flagged injected; `PostMessage` (`scripts/agent/post_key.py`) never reaches a hook; Unity MCP drives the game inside the
  editor and sends no OS input. Moving the mouse does not count. **A held key's auto-repeat does not count either**, nor a key
  already down when the hooks start: beast had its Left Ctrl held down (607 repeats in 20 s, no release, no mouse movement),
  which would otherwise have paused it for good. Windows calls a low-level hook inside the `GetMessage` of the thread that set
  it, and skips it (since Windows 7 removes it, untold) when that thread does not answer within `LowLevelHooksTimeout` (at
  most 1 s). So both hooks run on a thread of their own that only pumps (w5743, `StartHooks`/`HookLoop` in
  `machine/tray/FFFactoryTray.cs`), the app says hello only once that thread pumps, and it installs both hooks again there
  every 30 minutes. Before w5743 they ran on the window thread: with it busy 1.2 s, the CI runner's tray counted neither an
  injected key nor click (run 45643653098; the flake in run 45638958877), and a person's input would be lost the same way.
  The real-tray test in `server/machineDeployWinInstall.test.ts` injects a key and a click while the window thread is busy (the
  tray's test-only `busy` message) and feeds a person's key and click through the hook procedures (`selftest`). It injects only on a CI runner (`onWindowsCi`): a plain `npm test` on a person's Windows PC must not press keys or buttons into their focused window (w5754); the selftest runs anywhere.
- **On the portal a paused machine is held** (`Agents.placement()`, `pauseHolds` in `server/machinePause.ts`): it joins
  `placement.hold` with "paused from its tray app: someone is using it (w1532)", so no new work is placed there, the Capacity
  block reads `ROOM n% but HELD (…)`, nothing resumes there (w1376), and it is no capacity ping's room. The machines view
  shows it amber, "Paused", with why and until when.
- **The hold says how old the pause is and only what releases it** (w4673, `pauseHold` in `server/machinePause.ts`, tested
  in `server/w4673PauseText.test.ts`): "paused from its tray app: paused by hand 7 days ago (w1532); it runs again only on its
  tray's Unpause". A pause set by hand ends on the tray's Unpause or, with a schedule, its next edge; the schedule's pause on
  its next start or the Unpause; a person's input pause after its idle minutes or the Unpause. The age comes from the
  daemon's `pause.since`. Before, every pause read "its tray's Unpause, its schedule, or 90 minutes without input", and
  LothLaptop, paused by hand since 2026-11-11 with the activity pause off, read as if its pause had ended. The Capacity
  block, `holdReason` (resumes, `stop_agent` move_to), the timed-run "waits on" line and a standing run's refusal all carry it.
- **A pause stops what runs there within two minutes** (w2443, lothsahn, 2026-10-27: "Pausing a machine should stop
  existing runs on that machine. They should terminate in a minute or two. Please make this fix so that pausing the machine
  gets workers to stop, upload, and quit quickly", and "The worker harness should be authoritative and if the worker is
  nonresponsive, should kill the worker after a few minutes. There's no way it should keep running"). Before w2443 a worker
  mid-turn got 15 minutes and its work went to other computers. The clock from the pause, for every reason (tray, schedule,
  someone at the PC):

  | after | who | what |
  |---|---|---|
  | 0 s | daemon | every timed run there is cancelled (`TimedRunner.cancel`): its player ended, its bench ticket freed, its worker told "cancelled: <machine> was paused from its tray app …". A timed run that arrives while paused is refused the same way. |
  | 0 s | portal | each worker there mid-turn is told once ("[FF Factory] PAUSE: …", `pauseNotice`): commit and push everything unfinished on its sandbox branch as a WIP commit in one call (no PR, no merge, no force push), release a lock, slot or player it holds, and end its turn with `wNNN: still open: paused on <machine>; branch <branch> pushed; <where it stopped>`. A worker between turns is not woken: its process is stopped, and unless a person, a check-in or a queued message will resume it, its sandbox is saved and its requests are Blocked on the pause like a mid-turn one's (below). |
  | 60 s | portal | a worker still mid-turn has its turn interrupted (`PAUSE_GRACE_MS`). |
  | 60 s | daemon | every sandbox's Unity editor is asked to quit (`PAUSE_EDITOR_CLOSE_MS`), so its graceful close is over by the 90 s sweep. |
  | 75 s | portal | still running: its process and every process under it are stopped (`PAUSE_STOP_AFTER_MS`). |
  | 90 s | daemon | whatever FF Factory still runs there is ended, the portal reachable or not (`machine/pauseStop.ts`, `PAUSE_DAEMON_KILL_MS`): every worker's agent host with its whole process tree (`HostedSession.endNow`: Windows `taskkill /PID <pid> /T /F`; a Mac or Linux its process group and every descendant, SIGKILL; `machine/hostWatch.ts` `killTree`), every sandbox's Unity editor still up (force-killed), and every process left that FF Factory started (game players, batch Unity, builds, servers, Xvfb, shells: `LeftoverReaper` with `pauseEnds`, no grace, no wait for a session to end), all three at once. |
  | every 15 s | daemon | the same sweep again while it stays paused (`PAUSE_RESWEEP_MS`), so nothing started meanwhile keeps running. |
  | 90 s, then every 15 s | daemon | after that sweep, every sccache server of the compile cache is stopped (w8242, `machine/pauseSccache.ts`): each ffu slot's (its port on Windows, its holder's socket elsewhere) and each ffu runner's whose runner runs no CI job (its registry port), by `sccache --stop-server` with the daemon's own program; then, only while no CI job runs on the machine, any process still running one of the two sccache copies FF Factory places (`<appDir>/tools` and `<root>/tools`). A CI job's server is never cut mid-job: the job's own `rust-cache` stop step ends it, and a sweep after the job stops one it left. No cache folder is touched. |

  The portal looks every 5 s (`PAUSE_TICK_MS`), so its steps slip by at most 5 s; everything is gone by about 95 s. On
  LothLaptop's live check (2026-10-28, lothsahn: "I paused it and it took a while to close"), before the 60 s editor step
  and with the 90 s sweep's steps one after another, the worker was gone at 69 s but the player and crash handler waited
  behind the editor's 30 s close (117 s) and the editor at 123 s. A daemon restarted while paused applies the deadline from its start. Nothing of the compile cache runs on an idle machine, so neither an unpause nor a daemon restart starts a server (w8242): the next `ffu-slot take` (or the slot's build) starts the slot's, and the next CI job its own, on the cache folder the pause left as it was. **A pause stops the CI runners from taking jobs (w9235):** a runner's job finishes (it gets its server and keeps it until its own stop step), then its listener is suspended, an idle one at once, and an unpause resumes them, but for those the `ci_runners` setting scaled down. It is the same drain as a hold's (w5916, below; operations runners are left alone, and a listener suspended 7 days reconnects for 10 minutes), decided by the daemon from its own `pause.json`, so it works with the portal unreachable and survives a daemon restart. The machine page and `list_machines` say "runners stopped by the pause". Until 2026-12-24 a pause left them running: LothLaptop, paused at 04:53:40Z, took three more jobs. Processes FF Factory did not
  start are never touched: the reaper ends only processes carrying a worker's `FF_SESSION_ID`, a player slot lease or a
  worker's temp folder, and spares a person's own game and an interactive editor (w1894); the editors closed are the
  sandboxes' own, never the main clone's. Tests: `server/machinePause.test.ts` (the notice, a nonresponsive worker
  interrupted at 60 s and stopped at 75 s), `server/pauseStop.test.ts` (timed runs at once, a worker that ignores the stop, an
  editor and leftovers at 90 s, a real three-process tree ended whole), `server/orchestrators*.test.ts` "w2443".
- **Its requests wait Blocked on the pause and resume in their own sandboxes** (`Orchestrators.pausedOff`,
  `WorkBlocker.pause`). When a worker's turn ends on a paused machine (or its process is gone, or it was between turns with nothing pending to resume it: on LothLaptop's live check, 2026-10-29, a target that had ended its turn with a background job going was stopped and saved but left Stalled, so nothing resumed it), its sandbox's uncommitted work
  is saved on its branch and pushed (w656's `save_work`; while the daemon still sees its agent running there and refuses,
  the portal tries again every 5 s for up to 2 minutes, `SAVE_RETRY_MS`, `SAVE_RETRY_FOR_MS`), and each request it was working on is set Blocked on "<machine>
  running again (its pause)", its log naming the branch and the worker's line. The gate does not clear while the machine is
  online but paused (`BlockerFacts.paused`), and a turn end does not lift it (unlike w2433's drop gate). On the unpause the
  blocker watch resumes that same worker in its own sandbox, as after an offline machine (w2433), telling it its work was
  pushed as a WIP commit to build on (never reset or force-push it), to re-pin Unity (the editor was closed) and to start
  again any timed run, build or test the pause cancelled. A message that would resume a worker while paused (its check-in, CI,
  a person's reply) waits for the unpause (`SessionManager.pauseHeld`); a stale pause notice is dropped then.
- **A pair run's leg there** starts the whole run again away from the paused machine (`requeuePair`, its other legs stopped at
  once, w2305); the pair check (`pairLegBroken`) re-queues it the same way if it finds the leg first.
- **Standing agents** start no run on a paused machine (the run waits, as for an offline one); a run in progress is ended by the daemon's 90 s sweep with its process tree, like any agent host there (w2443).
  **The ops worker's machine updates do not pause**: an update takes a minute, keeps the fleet on one daemon commit and is what
  updates the tray itself.
- **Protocol**: `pause` in the hello and a `pause` message, no bump: an older portal's switch drops it, and a daemon before it
  sends neither, so its machine is never paused (`server/machineProtocol.test.ts`).
- **Found while testing on beast**: a Windows Security firewall prompt for `finalfactory.exe` (a player started outside the
  slot pool) stood in front, and while an elevated window is in front Windows drops injected mouse input (UIPI) after the hooks
  have seen it. An agent that drives the desktop with `mouse_event` gets nothing there until a person answers the prompt.

## A person playing Final Factory on a machine (w1894)

Where a person plays the game on a machine (default: LothDesktop, lothsahn's PC; config `machines.personPlay`), its agents
yield until 10 minutes after the game closes. On LothDesktop one release build ran at 27.4 fps quiet and 12 to 15 fps beside
agents' players, editors and builds (measured by w1785). Unlike a pause (above) nothing is handed back: the workers there
keep their requests and their shells run on.

- **The daemon** tells the person's game from the agents' players (no worker session in its environment, no slot lease, no
  sandbox or worker temp folder in its command line) at each leftovers look, and holds an exclusive bench turn for it:
  every sandbox editor closes (saved first; one a modal dialog holds 30 s is backed up into its `Logs/` and
  force-stopped, w2116), the workers' players are asked to quit, batch Unity runs go to idle priority
  and finish, and no editor start, Unity run, player, clip or timed leg begins (docs/unity-lifecycle.md, "A person's game").
- **The portal** holds the machine for new work (`Agents.placement()` merges `playHolds` from `shared/personPlay.ts`, read
  from the daemon's stats, `MachineStats.personPlay`, fresh within 3 minutes): the Capacity block reads `ROOM n% but HELD
  (lothsahn is playing Final Factory there since HH:MMZ (w1894: …))`, `list_machines` adds a `playing:` line with what the
  turn did, the machine page shows an amber **Playing**, and its bench priorities carry `no_timed_runs` so timed legs go
  elsewhere. Resumes of the workers already there are not held (unlike a pause or a coming release build).
- **Settings**: `set_app_config` `machines.personPlay.enabled` (true/false), `machines.personPlay.graceMinutes` (1 to 240)
  and `machines.personPlay.who` (a name), each with an optional `machine`; sent to the daemon with the bench priorities each
  minute. Tests: `server/personPlay.test.ts`.

## A person's drain (w5878)

A person who asks to hold new work off a computer and let the workers there finish (lothsahn on w5814, "Hold new work on
LothDesktop and let the running workers finish") gets a **drain**: the dispatcher calls
`hold_machine` (dispatcher only, a user-asked tool: `belts.ts` `USER_ASKED_TOOLS`; `server/machineDrain.ts`, kept as `Machine.drain` and across a re-register) with their words quoted, who
said them, and optionally `hours` (it lifts by itself) and `except` (requests that may still go there).

- `Agents.placement()` merges it into `placement.hold` beside a coming build's and a person's game's holds, so every path
  that reads holds skips the computer: `start_agent` (`awayProblem`), the w2046 room move, the agent-cap move and the
  cross-machine re-placement (`moveDecision` through `holdReason`), priority reclaims, pair legs (`startPairLegs`, which refuses a leg on a drained computer; a config hold, a build or a person's game there is not checked for pair legs, as before), the
  Capacity block's HELD line and Queued reasons.
- `placement(false)` leaves it out, so `machineHold` never holds the resumes of the workers already there: they finish.
- Work pinned to the computer (`machinePin`, `pin_words`) still starts there (`awayProblem`) and its pair legs too; an automatic move to it (`moveDecision`) waits for the lift. Timed runs read
  `placement(false)` and are not held by it.
- **Scope: everything, or agents only** (w11510, lothsahn: "continue to not send work but raise CI processes to 3").
  `scope: everything` (the default) also stops the computer's CI runners, each once its job ends (w5916). `scope: agents`
  holds agent work exactly the same and leaves the runners to the `ci_runners` counts. Both `hold_machine` and `update_work
  hold` take it. On a computer already held, hold again with a scope to change only that: the drain is replaced in one
  write, so the agent hold never lifts, and its `except`, `resumes`, running workers and end stay as they were. Held again
  with no scope, it keeps the scope it has. The portal decides (`runnerStopHold`, `heldOver` in `server/machineDrain.ts`):
  an agents-only drain sends the daemon no `runner_hold`, so it works on every OS and daemon version, and at each connect.
  A config `placement.hold` is always everything and stops the runners even beside an agents-only drain; a pause, a timed
  run and the CPU and memory gates stop them as before. The scope shows in the hold's words, its read-back,
  `list_machines` and `ci_runners`. A pause or a coming build shows first and the read-back then adds the person's hold
  under it, which outlives it. Tests: `server/w11510HoldScope.test.ts`.
- Recovery needs nobody at the computer: `hold_machine lift`, or `hours`. Before it, such a hold lived only in the
  dispatcher's notes, and the w2046 moves put w5838, w5857, w5863 and w5834 on LothDesktop between 17:54 and 19:12
  (-07:00) on 2026-11-25, each logging "first with room in placement.prefer" with no hold named.

### Lift a hold for some workers only, and "do not resume" (w11621)

A message to a stopped worker on a held computer waits, and starts it the moment the hold lifts, even when a newer worker
elsewhere has taken over its work. On 2026-12-26 beast, m5 and m3 were held and 9 of beast's 43 stopped workers had to stay
stopped. Two tools say who starts:

- **`do_not_resume`** (the dispatcher and an owner's own orchestrator) marks a worker: `{action: "set", session_ids: ["1a2b3c4d"],
  reason: "its work moved to 5e6f7a8b", took_over: "5e6f7a8b"}`. `took_over` is a worker or request id and optional. `clear` (with
  a reason) ends the mark, and `list` (with an optional `machine`) shows the marked workers and the messages kept for them.
  - While the mark stands nothing starts the worker: no message, timer, check-in, cleared gate, ledger event, restart or lift. One
    rule in `SessionManager.send` and the queue's drain covers them all, before any rule about the computer.
  - A person's or an orchestrator's message is refused at once with the reason and who took over. FF Factory's own (a check-in, a
    cleared gate) is kept, the same text once. Messages already waiting when the mark is set are kept too. Clearing the mark
    sends them in order.
  - The session, chat, folder and unsaved work are not touched, and the clean-up judges the folder as it did before. The mark is
    on the session's record, so it survives a restart. The worker's page shows it.
  - FF Factory does not move a marked worker's work off a computer that is away. `stop_agent move_to` still does, since a
    coordinator asks for it by name.
  - A worker mid-turn is refused: stop it first. One between turns with a live process is marked, and the reply says to stop it,
    since a background job of its own could wake it.
- **A hold's `except` takes worker ids beside request ids**, up to 60, in `hold_machine`, `update_work hold` and
  `placement.hold`. A worker id lets only that worker resume. A request id lets every worker of the request resume, and a new one
  start. The mark wins over an exception.
- **The read-back names them** when a hold has an exception or a worker there is marked: `MAY START here now`, `HELD until the
  lift` and `DO NOT RESUME, a lift starts none of them`, each with its waiting messages.

To open a held computer for some workers: mark the ones that must stay stopped, then either lift the hold, or set it again with
`except` naming the workers that may run and read the three lines. With no mark and no worker id, nothing behaves differently.
Tests: `server/w11621DoNotResume.test.ts`.

### A person's hold reaches what sets it, and is read back (w5895)

lothsahn answered w5814's card at 22:08 UTC on 2026-11-25 ("Hold new work on LothDesktop and let the running workers
finish"); LothDesktop was held only at 03:47 the next day. Each cause and its fix:

| Cause | Fix |
|---|---|
| The orchestrator recorded the words as a note outside lothsahn's own turn, so `humanAsked` was false and every `set_app_config` of the dispatcher's (22:08, 23:50, 01:54) was refused by the `USER_ASKED_TOOLS` guard. | `update_work hold {machine, action, except?}` with the person's words (`Orchestrators.holdAsked`): in their own turn it drains the machine at once (`Agents.holdMachine`, the same path as `hold_machine`); otherwise it is kept as `WorkItem.holdAsk`, the result says **HOLD ASKED, NOT SET**, and the dispatcher's notice names the `hold_machine` call. `userAskedProblem` lets `hold_machine` through for an unset ask of the same machine and action on that request, even after a later note cleared `humanAsked`. A lift ask also passes the guard; a lift with no ask keeps the old rule. |
| The worker's "It needs the hold set by the orchestrator" (03:42) matched no `[orchestrator step]` route (w2870), and workers have no hold tool. | `orchestratorAskIn` (`shared/workState.ts`, `ORCHESTRATOR_HOLD`) routes such a line to the orchestrator, and `orchestratorStepText` tells it to use `update_work hold`. |
| Nothing showed the decision as unset: system_status and list_machines showed LothDesktop NOT held. | `Agents.unsetHoldAsks`: a `HOLD ASKED, NOT SET: wNNN …` line in system_status and under the machine in list_machines, naming the `hold_machine` call, until the machine is held (by any route). |
| Nothing read the state back after a change. | `hold_machine` and `update_work hold` end with `Read back live:` (`holdReadback` in `server/machineDrain.ts`, from `placement()` and the store). `set_app_config` re-reads the live config (`readBackSetting`, `server/appConfig.ts`) and fails loudly on a mismatch; `placement.hold` adds each named machine's read-back. The `hold_machine` and `update_work hold` descriptions say to check it before telling the person (the briefs are at their size caps). |
| The 03:47 config hold excepted w5475, w5586, w5656 and w5796, whose workers were stopped; a config hold's `holdExcept` lets those requests' workers resume, so w5475's resumed at its check-in (04:39). | The read-back names each excepted request with no running worker there ("w5475: worker … stopped; will resume here at its check-in 04:39Z"). A drain now defaults to `resumes: 'running'`: it snapshots the workers mid-turn (`MachineDrain.running`), and only those (over as many turns as they need) and the excepted requests' workers resume. **Enforced since w5937** (warn-only in #1307 first, lothsahn's lockout rule): `Agents.machineHold` returns `drainWouldHold`'s reason when no other hold applies, so any other worker's resume there (a check-in, CI, a reply, message_agent) waits in the send queue, Blocked on its machine, retried every 30 s; it stays there (its drain reason is none `roomMove` moves, which is right: the drain means nobody else resumes, and every release needs nobody at the machine), and leaves on a lift, a hold set again with resumes 'all', or the drain's hours running out; when its worker has no open request left, a check-in or gate resume is dropped as stale (w1128) and any other held message (a reply, message_agent, CI) is dropped too and said in its transcript (`Agents.drainOrphan`, w6058's review); a `message_agent` naming a request links it to the worker as soon as the send returns, before the queue's first pass, a message parked on its Claude pool (w2231) included (it is then Blocked on the pool with the rest), so it is not taken for an orphan's once the worker's own request closes (w6092); a send refused outright links nothing, so it sends no notice, closes no card and releases no other session (w6180); a drain set again keeps the `running` list of the one in force and adds the workers mid-turn now (w6055 F1); a worker holding a bench ticket there still goes on (w3715). `machineHold` logs `drain: worker … resume held` once per worker and drain, and the read-back marks the resume HELD. `resumes: 'all'` is w5878's behavior, and a drain set before w5895 counts as `'all'`. |

Recovery needs nobody at the computer: `hold_machine lift`, `update_work hold {action: lift}`, the hold set again with `resumes: 'all'` (it keeps the machine drained and lets its workers resume), or `hours`. Each releases a held resume on the send queue's next pass (`server/w5895HoldReadback.test.ts`, the w5937 tests).

## Offline and paused computers take no work

One rule, in `shared/availability.ts` and `server/machineAway.ts`, holds on every path that picks or plans a computer:
dispatcher placement and `start_agent`, the `decide_work` queue, timed runs, pair legs, build plans, resumes and the
Capacity block's "Next ..." lines.

- **Unavailable** is a computer offline past the 5 min blip grace (`longAway`), or **paused**: its tray pause, its
  activity pause, its schedule, or a person's `placement.hold`. A pause counts at once, whatever end it names: nobody
  knows when a paused computer comes back. `list_machines` and the dashboard show a paused computer as
  `paused; unavailable`, never online.
- **Nothing is placed, queued or planned there.** `start_agent` refuses it (`awayProblem`), `decide_work queue` refuses
  needs that name it, `startPairLegs` refuses a leg on it, `build_plan` passes over it for the next build computer, and
  the timed-run queue sends nothing to it (`TimedRuns.dispatch`).
- **What waits on it moves.** A Queued request's needs that name it are dropped (`unpinAwayNeeds`), a worker Blocked on
  it and a message held for a worker there move to a computer with room (`moveAwayWork`, `roomMove`), and a timed run
  queued for a paused computer goes at once to another that takes timed runs (`TimedRuns.retarget`; an offline one
  waits out `timing.unavailable*Minutes` first).
- **The one exception is work pinned there**: `WorkItem.machinePin`, set by `decide_work pin <computer>` with why in
  note, by a person's words (`pin_words`) or by the request's own "must run on X". It is for work that needs exactly that
  computer: its setup, repair, update or clean-up, or the only computer with what the work names. Pinned work runs
  there and nowhere else, and while every computer it is pinned to is unavailable its state is **Blocked**, "needs
  lothlaptop, which is paused: it is pinned there (...) and starts by itself when one is back" (`pinnedAway`,
  `shared/workState.ts`). That wait is never a question to a person; `decide_work pin none` lifts the pin.
- **A pause stops work dispatch, never maintenance (w6873).** Lothsahn, 2026-11-28: "Please update ff factory so it can
  run updates on paused clients. It just shouldn't dispatch work items". What a paused, online computer still gets, and
  still is paused afterwards (nothing on these paths reads `Machine.pause` or the pause's hold; `server/w6873PausedMaintenance.test.ts`
  fails if one starts to):
  - **the automatic rollout after a verified deploy** (`server/machineRollout.ts`): its daemon update over the link and the
    agent tools publish. Its only gates are a connected daemon that said hello, a timed run holding the bench, a full disk;
    measured on 2026-11-28, LothLaptop, paused since w1532, took update job c43d1cd9 to 3a9e6c92 at 16:30:35-07:00 and was
    unpaused only at 16:44:14;
  - **ops_worker `machine_update`** (`server/opsWorker.ts` `machineInstall`) with its settings (fences, caps, locks) over
    the link, or the installer over the portal's ssh where the machine has it, elevated (the firewall groups, the
    portal's key);
  - **the daemon's own side**: `self_update` and `daemon_control` take no notice of the pause (`machine/daemon.ts`), the
    pause's 90 s stop (`machine/pauseStop.ts`) ends worker sessions, sandbox editors and timed runs but spares the update
    job (its command line names the daemon's folder, `machine/leftovers.ts` protected paths), and the hello, with its
    baseline probe for the per-OS drift check, is sent paused or not.

  What it still stops: new requests and resumes there (`placement()`: the pause is a hold, and it drops a person's
  `holdExcept` for that computer), pair legs (`startPairLegs`), moves, timed runs and builds, and the workers already there
  stop and push (above, "Pausing a machine"). A request pinned there for a step a worker or a person must do at the
  computer (an installer's administrator prompt on a `-NoSsh` machine, as w6665's helpers on LothLaptop) still waits for the
  unpause: a worker there would be ended by the pause's stop. A person's machine hold (`hold_machine`, config
  `placement.hold`) is separate and unchanged; an update needs neither lifted.
- **A check-in nothing can deliver is said, then resumed (w6768).** A worker's own `wake_me` that comes due while its
  worker is gone (removed with a deleted sandbox) or its computer is away past the grace is reported by the Waker
  (`onLost`, after its last retry) and recorded on the request (`WorkItem.lostCheckIn`): it reads **Stalled**, "its
  check-in at 09:45Z is due, and worker e41a69e8 is gone", and the dispatcher is told once. Unless another worker on
  the request carries it (mid-turn, its own check-in, a CI wait or a job), `moveAwayWork` then resumes it each minute it
  can (`resumeLost`): a stopped worker on an away computer is moved as above with the check-in's note as its message, and
  a gone worker is replaced by a fresh worker where the work fits (its pin kept, placed as `start_agent` places it: its
  workflows push, Live view, player build or timed run), its prompt leading with the note and its handover saying it
  was restarted; a stopped worker whose computer is here (back before a move found room, or its wake refused at the
  agent limit) is woken again where it is with the note, once (w6774), unless its request's gate holds its resumes (the
  gate's own resume wakes it then) or a message already waits for it (w6782). A start that fails or finds no room, or a wake
  refused, is tried again after 10 min, and a `start_agent` and FF Factory's own start see each other's (`startUnderWay`). Its next turn or a new worker on the request ends it.
  `lostCheckIns` (set_app_config, owner-only, read live) is `"on"` (unset) or `"warn"`, the recovery switch that only
  shows Stalled and tells the dispatcher. Since w6768, deleting a sandbox no longer removes the workers that released it.

Tests: `server/w4870AwayMachines.test.ts`, `server/w2544AwayMachines.test.ts`, `server/w6768LostCheckIn.test.ts`.

## Work that draws a window

A computer whose daemon reports its screen locked (`Machine.desktop.locked`) runs headless work and nothing that draws
a window. On a locked Mac a window draws no frames and a capture is black, while batchmode Unity, EditMode tests and
offscreen Metal renders run; on a locked Windows session GDI capture fails or is black and injected input goes nowhere.

- **Which work draws a window** is `needsWindow` (`shared/desktop.ts`): a capture, a screenshot, a recording, play mode,
  a built player's window, the FFU client's window, read from the request's words; `WorkItem.windowMark`, set by
  `decide_work window true|false`, beats the words. A pair run's legs are placed by the pair rules, not by this.
- **Placement keeps it off a locked screen**: `unfitWhy` (`shared/capacity.ts`) answers "screen locked on <computer>"
  for windowed work there, so it waits Queued or goes elsewhere, and `start_agent` refuses it. Headless work still goes
  to the locked computer. The Capacity block names the next computer for windowed work when one is locked
  (`windowLine`, `server/placement.ts`).
- **Nobody is asked to unlock a screen**: `decide_work ask` and `waiting_on_person` refuse an ask to unlock a screen or
  log in for a window (`screenUnlockAskProblem`); the worker hands the windowed step to a computer whose screen is
  unlocked.

- **Linux reads its lock too** (w6311: w6282's windowed pair leg went on biscuit behind a locked GNOME desktop and drew
  no frames). The daemon asks GNOME first, `gdbus call --session --dest org.gnome.ScreenSaver --object-path
  /org/gnome/ScreenSaver --method org.gnome.ScreenSaver.GetActive` (`(true,)` is locked) on the user's bus
  (`/run/user/<uid>/bus` when its environment names none), else `loginctl` for the user's graphical session
  (`show-user <uid> -p Display`), whose `LockedHint` or `IdleHint` `yes` counts as locked; neither answering is
  `via: "none"`, which counts as locked for work that draws a window only (`readLinuxDesktop`, `machine/steamClient.ts`).
  The daemon log line reads `steam client: ...; screen: locked (gnome)`. `LINUX_LOCK_ENFORCED` (`shared/desktop.ts`) is
  on: a locked or unreadable Linux desktop takes no work that draws a window and no pair leg that clicks the game's
  menus (they wait Queued for an unlocked computer), while headless work still goes there. It shipped warn-only first
  (#1432), and biscuit's live daemon read `screen locked (gnome, warn-only)`. Recovery needs nobody: the reading is
  taken again every 2 minutes, so an unlocked desktop takes windowed work at the next one; setting the flag false goes
  back to warn-only, where the portal log says `would not place: <machine> screen locked`. Without GNOME, an idle
  (`IdleHint`) but unlocked session counts as locked: such work waits for another computer rather than risk drawing nothing.

Tests: `server/w4868LockedScreen.test.ts`, `server/w6311LinuxLock.test.ts`.

## Closing Firefox to free RAM

A Windows PC's tray can close Firefox gracefully so its memory goes to agents and Unity editors (w1593, lothsahn,
2026-10-19: "Can you make the daemon have an option in the tray to nicely shutdown Firefox (not force kill) to free ram?";
then "Closing Firefox should be off by default"). Code: `machine/firefox.ts` and the tray item in
`machine/tray/FFFactoryTray.cs`; tests: `server/firefox.test.ts`.

- **Off unless the machine turns it on.** `<app_dir>/firefox.json` with `{"enabled": true}` turns it on; a missing or
  unreadable file, or any other value, is off (`readFirefoxEnabled`). The tray's **Allow closing Firefox from this menu**
  (ticked is on) writes the file; an agent on the machine can write it too. While it is off the tray shows no Close item, and
  the daemon refuses a close it is asked for anyway (`FirefoxCloser.request`: the notification "Closing Firefox is off",
  Firefox not touched). Nothing closes Firefox by itself (no low-RAM trigger): only a person's click.
- **The item**: **Close Firefox to free RAM (it holds N GB)**, shown only while it is allowed and `firefox.exe` runs in the
  tray's own Windows session (someone signed in over Remote Desktop keeps theirs). N is the private memory of those processes
  when the menu opens. While a close runs it reads "Closing Firefox…" and is disabled; a second click does nothing.
- **No confirmation first.** The person has just chosen an item that says what it does, and every loss Firefox itself guards
  against still asks: the close-tabs warning, a page asking to leave, downloads in progress. The session comes back on the
  next start (below), so a close by mistake costs a restart.
- **How it closes.** WM_CLOSE, what a window's X sends, to each visible top-level window (no owner, class
  `MozillaWindowClass`) of each Firefox main process, **one window at a time**: post, wait until it is gone, a second
  (`SETTLE_MS`) for Firefox to save it, then the next (`WIN_FIREFOX_PS` close). Firefox ends by itself when its last window
  closes. Never `taskkill /F`, `TerminateProcess`, `Stop-Process` or a kill of any kind: `server/firefox.test.ts` fails if
  the close code holds one. `Process.CloseMainWindow` was not enough: it closes only one window of a process.
  - Measured on beast (2026-10-19, Firefox 157.0.1): two windows sent WM_CLOSE together came back as one, the other lost
    from the saved session; one at a time, three windows and their four tabs all came back.
- **The session comes back on the next start.** Firefox writes its session when it ends, but brings it back by itself only
  when its startup setting is "Open previous windows and tabs". So once a profile it had open is free, one line goes into
  that profile's `prefs.js`: `user_pref("browser.sessionstore.resume_session_once", true);`, Firefox's one-shot restore
  setting. Measured on beast with Firefox's default startup page: all windows and tabs came back, and the setting was false
  again after that start (Firefox clears it once used). A profile is open while its `parent.lock` is held: Firefox leaves
  the file behind when it ends, and only an open of it that fails (EBUSY) means it runs (measured, `profileInUse`). The
  profiles are those `%APPDATA%\Mozilla\Firefox\profiles.ini` lists and any `-profile <folder>` on a Firefox command line.
- **A prompt, or a Firefox that does not end**: within 45 s (`DEFAULT_WAIT_MS`) for its windows and its main process, it is
  left running and the notification says so ("Firefox is still open … It may be asking something in its window … It was left
  running; nothing was forced."). A window that stays open stops that Firefox's close there: its other windows are not asked.
  Its profile is not written to. Measured on beast with the close-tabs warning on and a window of two tabs: Firefox's own
  "Close tabs / Cancel" prompt held the window, the close stopped after the wait, and Firefox ran on.
- **Several profiles, windows and child processes.** Each main process (a `firefox.exe` without `-contentproc`) is one Firefox,
  closed in turn; its child processes (tabs, GPU, sockets: `-contentproc`, at any depth) have no windows and end after it
  (up to 15 s more). Background-task processes (`--backgroundtask`) are not Firefox open and are left alone. Private windows
  are never saved by Firefox, so they do not come back.
- **The notification** (a tray balloon) says what came of it and the RAM: the machine's available memory before and after
  (`os.freemem`), "Freed 2.9 GB (Free RAM 8.0 GB → 10.9 GB)", or, when other programs took memory meanwhile, what Firefox
  held. The daemon log has one `firefox:` line per close (`portal_logs` or the daemon log, grep "firefox:").
- **Macs**: none. The daemon has no menu-bar app on a Mac (the tray is Windows only, "Pausing a machine"), so there is no
  item there.
- **Checked on beast** (2026-10-19): a Firefox started with a throwaway profile in a temp folder, closed by pid
  (`closeFirefox` `pids`) while another person's Firefox ran beside it: three windows closed one at a time, the main process
  exited with code 0, and the same windows and tabs were running again after a restart; that person's Firefox kept its
  processes. The real tray showed no item by default and the item once allowed.

## The foreground lock guard (w6350)

Windows 11 25H2 leaks a kernel token object (pool tag `Toke`) for every process that creates a process while win32k's
*foreground lock* is armed: `win32kfull!CForegroundLaunch::_CheckAllowForeground` references the creator's primary token and
never releases it, so the dead token stays until the next reboot. The public trace, with the reference ledgers, is
[bentoner/windows-token-leak](https://github.com/bentoner/windows-token-leak). FF Factory starts processes all day (the
daemon's probes, git, gh, Unity's `bee_backend` chains, the ffu runners' cargo builds), so the leak follows its load: BEAST
and LothDesktop each held about 4 million dead tokens after 12 days of uptime (2026-11-27), BEAST gaining 1,000 to 1,400 a
minute after a reboot. Each one holds its slot in the table `NtCreateUserProcess` walks under a lock, so process starts
slow down and paged pool grows until the reboot.

The lock is armed for `ForegroundLockTimeout` ms after the last input, and Windows sets that live value to 2147483647
(24.9 days) at every logon and every Remote Desktop connect or disconnect, whatever `HKCU\Control Panel\Desktop` says. At 0
it is armed only within the clock tick that input arrives, and the leak stops while nobody is typing. So the tray app keeps
the live value at 0 (`ForegroundLockGuard` in `machine/tray/FFFactoryTray.cs`): it reads it every 10 s (every 2 s for 15
minutes after it starts and after each logon, unlock or Remote Desktop change) and sets it back when Windows changed it.
win32k refuses the set with error 87 unless the caller may take the foreground, so a repair tries the direct call, the call
with its input attached to the foreground window's thread, and, after 3 s with no input, the call from a 1x1 window of its
own that takes the foreground for about half a second and gives it back. It never writes the registry value.

- **The cost:** the old focus-stealing tweak. Any program may bring its window to the front, for example a Unity editor an
  agent starts while a person types elsewhere.
- **Turning it off:** `daemon.json` `"foregroundLockGuard": false`, then restart the daemon. Windows puts its own value
  back at the next logon. The guard runs only with the tray (`"tray": false` turns off both).
- **Checking it:** the daemon log's `tray: foreground lock guard:` lines say each change and each repair. The live value and
  the leak can be read without elevation: `SystemParametersInfo(SPI_GETFOREGROUNDLOCKTIMEOUT)`, and the `Toke` pool tag's
  paged allocations minus frees from `NtQuerySystemInformation(SystemPoolTagInformation)`.
- **What it cannot do:** release the tokens already leaked. Only a reboot (a Restart, not a Shut down with Fast Startup)
  clears them. While a person moves the mouse or types, the lock is armed within those ticks and a few tokens still leak.
- **Low integrity:** a Low process (an agent's tools) is refused the set with error 5, so agents cannot change it. The guard
  runs in the tray, a Medium process of the daemon, and changes nothing about the Low fence, the restricted tokens or the
  read fence.

## Machine sandboxes

A machine with a `sandbox_root` holds a pool of sandboxes (the portal's own computer included, through its own daemon): each a **git worktree of the
machine's main clone** (`repo_path`), or with `slot_repos` its own repo borrowing the clone's objects ([Slot repos](#slot-repos-w5614)), at `<sandbox_root>/<name>`, on its own branch, with its own `Library` and at
most one Unity editor. The folder name is also the Unity project name, so the editor's MCP instance is
`<name>@<hash>`, which the guard pins its agents to. They are addressed as `<machine>/<name>`, e.g.
`lothdesktop/sb1`. The daemon does the work (`machine/sandboxes.ts`, `SandboxPool`); the portal keeps the labels
and agents and shows what the daemon reports.

**Whose work a sandbox holds (w11563):** two portals can use one computer, each knowing only its own workers. Beside each sandbox,
`<sandbox_root>/.ff-workers/<name>/` has one file per worker that ran there, `<worker id>.json`: when it was last seen running, and
its agent host's folder. Every daemon on the computer writes its own workers' files and reads all of them. While one is of a worker this
daemon's portal does not know, or nobody has a record of who was there:

- While that worker runs (its host's process lives, or it was noted in the last 5 minutes), nobody starts there and nothing there is
  switched, saved, renamed, deleted or stopped.
- When it has stopped, the daemon looks for a process that uses the sandbox and at the files with git. A process, an
  uncommitted or untracked file, or a commit on no branch keeps the sandbox (`kept`, shown as "not free: ..."). `Temp/UnityLockfile`
  alone does not: a crashed editor leaves it behind, so it counts only while an editor runs that names no project (one that names this
  project is a process there). A delete also stops at an ignored file Unity does not make again, a stash and a commit on no remote.
  What cannot be read counts as unsaved.
- With nothing left there, the sandbox is free and the unknown worker's file goes. With only what a delete would lose left, the file is
  marked `clean`: others may work there, the ignored files stay where they are, and a delete still keeps the sandbox.

A worker that was in the sandbox last may always come back to it. A light folder is not looked at with git, so while it holds anything of
an unknown worker, no other worker starts there. Sandboxes without a note get one as soon as the daemon is linked, from its own memory of
who was there. A start whose note cannot be written (a full disk) is refused.

To free a kept one, commit and push the work or move it out of the sandbox. The clean-up deletes nothing in a kept sandbox, its Library
caches are not trimmed and its editor is not restarted. A computer pause leaves unknown workers' programs running, the compile cache
servers of their ffu slots too; the stop of a build that fills the disk and the stop of an idle bench holder leave them alone as well, and
such a worker keeps its place in the slot line. With a shared worker
root (`sharedRoot`), a request number this portal has closed is no reason to delete a folder: the other portal may use the same number.
A daemon that changes a sandbox holds `.ff-workers/<name>.claim` meanwhile, so another one starts nobody there. The
pool's own repair, reset and cache trimming hold it too. A reinstall or uninstall refuses while `children.json` in the daemon's folder
lists a project, as its workers run on this install and are not in this portal's list; and, also once that project is gone, while a sandbox
or light folder that holds anything has a file of a worker missing from `cleanup-facts.json`, or such a worker holds an ffu slot (`uninstall --force` goes on).

**Settings** (`add_machine`, kept on the record and in `daemon.json`, and sent to the daemon in every `welcome`, so a
change applies on the next reconnect; omitted on a redeploy: kept):

| Option | What | Default |
|---|---|---|
| `sandbox_root` | Absolute folder for the sandboxes, e.g. `D:\work\ffsb`; unset: no sandboxes. Moving it is refused while sandboxes exist. | none |
| `max_sandboxes` | Sandboxes that may exist at once | 3 |
| `max_agents_per_sandbox` | Agents that may share one game sandbox, mid-turn at once. Not how many run on the computer: that is its agent limit. A value that would change nothing (no game sandboxes there, or the agent limit already holds fewer) is refused with the setting that would | 2 |
| `agent_limit` | The machine's agent limit at its first set-up; afterwards `machine_settings` changes it ([Agent limit](#agent-limit-w10894)) | `max_sandboxes` × `max_agents_per_sandbox` |
| `max_unity` | Unity editors that may run at once on the machine: every top-level Unity process there counts, sandbox editors, the main clone's or its owner's own, `-batchmode` builds and test runs, peer-run editors, editors scripts start (w469, [unity-lifecycle.md](unity-lifecycle.md#unity-slots-every-editor-counts)); launches other than `unity start` wait in a queue for their slot (`unity-slot run`) | 2 |
| `disk_warn_gb` | Below this many GB free on the sandbox volume: no new sandboxes, no new sandbox editors, and on a machine whose daemon runs the host guard (a Dev Drive install: lothdesktop's V:, BEAST) no new agent processes either (w1581) | 15 |
| `disk_critical_gb` | Below this: idle sandbox editors stop, and agents mid-turn in sandboxes are asked to commit, push and end their turn | 10 |
| `slot_repos` | `new`: new sandboxes are slot repos; `all`: also each free, idle worktree sandbox becomes one in place; `off`: worktrees again for new ones ([Slot repos](#slot-repos-w5614)) | off |
| `commit_check` | Windows only (w6411): before an editor start or a unity-slot grant the daemon compares the room in the commit charge (RAM plus page file: `Win32_PerfRawData_PerfOS_Memory` CommitLimit less CommittedBytes, read every 15 s) with 10 GB per editor, a 4 GB reserve and 8 GB per CI job running on the machine's runners. `warn`: it logs `commit check (warn-only, nothing refused): would refuse ...` (or `... admitted, commit X of Y GB ...`) and refuses nothing; `off`: no check. A failed read falls back to RAM only. The commit figure also goes beside RAM in the editor's RAM refusal and the unity slots' RAM wait. Sent in the welcome, so it changes with nobody at the machine. Refusing is a later change | warn |

**10 / 15 / 20 GB since w1951** (lothsahn, 2026-10-23: "Let's set 10,15,20 as defaults in code for all new installs.
For existing machines let them adopt the default but set BEAST to 40GB cleanup"): critical 10, warn 15 and the clean-up
soft threshold 20 (`DISK_CRITICAL_GB_DEFAULT`, `DISK_WARN_GB_DEFAULT`, `CLEANUP_SOFT_GB_DEFAULT` in `shared/types.ts`), so a
machine cleans up 5 GB before its guard refuses work. Every machine's guard was moved to 15/10 with `add_machine` the same
day. The portal's own host guard keeps 20 / 10 (`HOST_GUARD_DEFAULTS`, w1101).

**Why 20 / 10 GB, the w628 defaults** (measured on BEAST 2026-10-07 in a sandbox with a warm Library): opening the editor and
force-reimporting all 4,169 scripts grew the Library by under 10 MB; a development player build wrote 2.1 GB of output
and 0.25 GB of Library, a release build 2.0 GB of output and 2.5 GB of Temp (deleted when the editor closes); the
sandbox's earlier day-long session (a develop merge, Burst recompiles, one build) wrote at most 7.6 GB. An editor
needs about 10 GB, so `disk_warn_gb` is that above the 10 GB floor where idle editors stop. A machine whose agents
build several players before the 7-day clean-up removes them, or runs `max_unity` editors that all build, wants
2.5 GB more per extra build in flight.

**One floor per sandbox volume** (w1581, lothsahn, 2026-10-19: "Let's reduce the buffer on v: drives to 25GB"). A
machine's host guard (`machine/hostGuard.ts`) judges the sandbox volume by these two settings too, as the portal's
welcome last sent them, so `add_machine` with `disk_warn_gb` (and `disk_critical_gb`) changes the floor for new
sandboxes, editors and agents there at once, with no installer run. Until w1581 the guard used daemon.json's
`hostGuard.warnFreeGB` instead: the installer copies the pool's values into it at install (`devDriveGuard`,
`scripts/worker/devdrive.ts`) and every update carries them, so lothdesktop's V: stayed at an old 50 GB that no tool
could lower. `hostGuard.warnFreeGB` / `criticalFreeGB` in daemon.json now apply only to the guard's other volumes
(`hostDiskPaths`, the VHDX's host when its maximum is not known). w1581 set Dev Drive (V:) volumes to 25 GB with `add_machine` `disk_warn_gb: 25`; w1951 moved every machine to 15.
**The sandbox pool's disk guard waits for the portal's welcome** (w3518). Until it arrives after a daemon restart, the pool
holds daemon.json's `sandboxes` block, whose `disk_warn_gb` can be an old 50 or 80: lothdesktop logged "disk space low: 24
GB free ... (below disk_warn_gb 50)" at 17:42:22 and "fine again" at 17:42:49 -07:00 on 2026-11-07, the same free space
both times. `SandboxPool` (`awaitConfigure`) now skips its disk guard until `configure` (a welcome with pool settings) or
`settle` (one without). Nothing starts on the machine before the welcome, so no check is lost. The guard reads the settings in force
when it runs, not the copy its look took at the start (`look` in `machine/sandboxes.ts`): on beast, with many sandboxes, the
welcome landed during a look's awaits and that look still checked 75 GB against 80 (2026-11-08 01:44:00Z).
**daemon.json's own disk lines are not used** (w10337, lothsahn: "everything needs to be standard across all machines. If
machines differ, it should be a setting you can change"). Until the welcome a daemon uses the standard 15 / 10 GB
(`withStandardDiskLines`), not what an installer once wrote there: m3's still said 50, so after a restart with the portal away
its clean-up aimed at 64 GB free (50 + a 14 GB build) in place of 30 and could take warm build caches for it. A computer that must
differ has its line on its record in the portal (`add_machine` `disk_warn_gb`), which every welcome brings.

LothDesktop, for example: `sandbox_root: "D:\work\ffsb"`, `max_sandboxes: 3`, `max_agents_per_sandbox: 2` (six
sandbox agents in all), `max_unity: 2`.

**Tools.** The host's sandbox tools take a machine:

- `create_sandbox {name, purpose, machine: "lothdesktop", branch?, base?, start_unity?, seed_library?}`: returns once
  the daemon has recorded it; the fetch, `git worktree add --no-checkout`, checkout and Library copy go on in the
  background (`list_sandboxes` shows the step), and `start_agent` can be called at once: the prompt waits until
  the sandbox is ready. The branch defaults to `sandbox/<name>` (`ffbox-f/<name>` when the dispatcher passes the `work_id` of a request that came from FFBox, docs/ffbox.md "How work leaves"); an existing local or remote branch is checked out
  (tracking origin); never master, main or develop (retired, w1137).
- A sandbox's label is its name (slot1..N on a worker root) and never changes (w575): there is no `set_sandbox_label`,
  and `create_sandbox` takes no label.
- `delete_sandbox {sandbox: "lothdesktop/sb1", user_asked, work_id?, lose_words?}`
  (stops its agents and editor, removes the Library, the worktree and the folder; the branch stays; unsaved work is
  saved first or nothing is deleted, see "Unsaved work and the log of deletes" below),
  `unity {sandbox: "lothdesktop/sb1", action}` (status, start, stop, restart, log), `start_agent {sandbox:
  "lothdesktop/sb1", prompt, ...}`, `switch_branch {sandbox: "lothdesktop/sb1", branch}` (refused while its editor
  runs: stop it first, or Unity stops on "The open scene(s) have been modified externally"; and while another agent
  in it is mid-turn, named by title. The portal checks, then the daemon again with what it runs (`othersMidTurn` in
  `server/sessions.ts`); neither counts the worker calling it, nor a "running" left by an agent whose process is gone,
  which the portal clears, w422).
- `list_sandboxes` starts with the **Capacity** block (below, "Placing work"), then shows each machine's sandboxes,
  grouped (this host's own daemon's among them; the portal holds none), with each group's limits and free count, one line per sandbox (a **FREE** flag when it is ready and has no live agent) and only
  its live agents, with their titles: what the sandbox is doing. Since w1159 a status or editor detail is cut at about 100 characters and git leaves out the last commit's subject and the PR's link (`detail: true` keeps them); `list_machines` leaves out each machine's folders and last clean-up unless `detail: true`. An offline machine's sandboxes show as last reported.

**Agents in a machine sandbox** get their own brief (the worktree, their editor's instance name) and the `machine`
tools `wake_me`, `cancel_wake` and `blocked_on` (w754: a request that waits only on other requests or PRs is Blocked and its worker stops polling, [orchestrators.md](orchestrators.md#waiting-queued-blocked)), `waiting_on_person` (w691: only a person can move them on; the ledger shows Waiting on input), `unity` (their sandbox's editor), `switch_branch`, `fetch_attachment`, `publish_attachment` (a file of theirs as an attachment id another worker
gets, [attachments.md](attachments.md#agents-files)), `publish_review` (review media to the
portal's computer over the daemon's link, [review.md](review.md)), `fetch_ffbox_report`, `list_ffbox_files` and `fetch_ffbox_symbols` (a release's symbols and a report's diagnosis files, w1542), `fetch_discord_thread_files` (a Discord bug thread's files, read from FFBox so no Discord token is needed on the machine; [ffbox.md](ffbox.md)), `post_as_max` (a message posted as Max by FFBox, a release's patch notes included, from any machine; w901, [ffbox.md](ffbox.md#posting-as-max-from-any-machine-w901)) and
`read_work` (the ledger, read-only: their own requests and the ones they name, the open and stalled ones with a grant;
[orchestrators.md](orchestrators.md#workers-read-the-ledger)) and `portal_logs` (the portal's journal, any computer's
clean-up passes and the update files, read-only and redacted; w920, [portal-logs.md](portal-logs.md)). Their guard
is the sandbox one: their worktree is theirs, the main clone and the daemon's
folder are protected, killing Unity by hand is refused (other sandboxes' editors share the machine), and a raw
`git switch` is refused while their editor runs.

**On a Windows PC, a Dev Drive** (w900, [worker-install.md](worker-install.md#the-dev-drive-w900)): a new worker install keeps
`sandbox_root` and the Library seed on a VHDX in its install folder, mounted at the first free letter from V: down and
mounted again at every boot. The seed is then cloned, not copied, so a new sandbox costs seconds and little disk; the daemon's
host guard remounts the drive if it goes. LothDesktop's `D:` is NTFS with other data on it, which is why it is a file and
not a reformat; BEAST keeps its own `F:`.

**Warm Library.** A new sandbox's `Library` is copied from the main clone's, or, when that is empty (a clone that never
opened Unity), from a ready sandbox's, preferring one whose editor is stopped: robocopy on Windows, an APFS clone
(`cp -c`) on a Mac. It needs `disk_warn_gb` + 30 GB free first, or `disk_warn_gb` + the Library's own size for a full
copy (robocopy on Windows without `library_seed_copy: "clone"`, w628: BEAST's seed is 99 GB, measured in 16 s).
`seed_library: false` skips it.

**The first start after a Library copy reimports the scripts.** A Library copied from another project path keeps
stale script-to-class mappings: on LothDesktop's first sandboxes URP renderer features loaded as missing, the player
build crashed in the shader step and the FMOD settings were dropped. So after the copy the pool drops a one-time
editor script into the sandbox (`Assets/__FFFactoryReimport/Editor`, `machine/scriptReimport.ts`): at the first
editor start it force-reimports every `.cs`, `.asmdef` and `.asmref` under `Assets`, then deletes its folder. The
folder is in the repo's `info/exclude`, so it never shows in `git status` or a commit. If the project does not
compile the script cannot run; it stays and runs at the next start that compiles.

**Editors.** Each sandbox editor logs to its own `Logs/sandbox-editor.log` in the worktree (`-logFile`; the previous
run's kept as `sandbox-editor-<time>.log`, the newest three), so its hang and crash watch (`MacUnityWatch`) reads its own log, not the shared `Editor.log`. The daemon looks every 30 s: the editor's state
(starting until its MCP bridge is up), the watch (a hung or crashed editor restarted, at most 3 in 30 minutes, and
its agents told), git status every 2 minutes, the disk guard, and the idle stop (an editor with no agent activity
there for 2 hours, and no agent mid-turn, is stopped; `daemon.json` `sandboxIdleStopMinutes`). A running Live view counts as activity there, so that stop leaves its editor alone; the Live view's own idle close
(15 minutes with no turn, job, check-in or viewer, config `live.idleCloseMinutes`) saves and closes it instead and
reopens it at the next turn ([live-view.md](live-view.md), "Idle editors close", w1746).

**Where things live.** `<app_dir>/sandboxes.json` keeps the pool across daemon restarts (a create or delete cut off
by one shows as an error: delete it again). The portal keeps each sandbox (daemon facts plus purpose and agents) on
the machine record (`sandboxes`). Git operations on the main clone's repository (fetch, worktree add and remove, the
main clone's own branch switch) take one lock in the daemon.

**In the web UI.** The sidebar groups everything by computer: this host (its own daemon's sandboxes, or "orchestrators only" when it has no
daemon), then each machine, each a collapsible group
whose header shows its load and `in use/max_sandboxes sandboxes · editors/max_unity` (in use: every sandbox not FREE, the
portal's own answer that list_sandboxes marks, so the two always agree; how many are made is in the hover, w2067), then one
row per sandbox (label, branch, editor, a **FREE** badge) with its agents under it (no main-clone row: no agent works there, w536). The Overview
page (`#/overview`) shows the same as one card per computer. A machine sandbox has its own page,
`#/machine/<machine>/sandbox/<id>`: its agents as tabs, its editor (start, stop, the log read through the daemon), its
git state and a branch switch (`POST /api/machines/<machine>/sandboxes/<id>/unity`, `GET …/unity-log`,
`POST …/switch-branch`). The machine's own page (`#/machine/<machine>`, from its Overview card) is titled with the
computer's name, its label beside its state when it has one (w8938: it was titled with the label, so a computer
without one read "Unused"), and lists its sandboxes as the Overview's rows, each a link to the sandbox's page, the
free ones too (`ComputerPlaces` in `web/src/components/Fleet.tsx`). Its details show its daemon, folders and sandboxes, and
its running agents against its agent limit; a machine's main clone takes no editor, branch or gallery command from the
portal (`unity` and `switch_branch` with a machine alone are refused, and the daemon lists no images there).

- **The chats that matter now, then "+N older"** (w1430, Ben: "there are so many inactive chats in every slot in fff. we
  should clean them up so the UI isnt so cluttered and so i can find things easier"). Under a sandbox the sidebar lists a
  chat when it is mid-turn, starting or asking for a permission; when its agent host failed; when it is between turns
  with its own work going or stopped but coming back to its sandbox (`holdsSandbox`); when it is the current worker of an
  open request (the latest of the request's workers that still holds it, `holdsOf`), whatever its process does; or when
  it waits on a person. A worker that waits on a person comes first. The rest (finished: idle with nothing pending and no
  open request; stopped or failed on a closed request) are not listed at all: w6993 (lothsahn: "We should just display
  the folder and agents that are doing work or are somehow paused but still have work in the folder") dropped the
  "+N older" fold, and the portal no longer sends them in the page's state. A sandbox's `sessionIds` there are only the
  agents at work in it (`Agents.agentIdsAtWork`: live, busy, asking, holding its place, or in a game sandbox
  `holdsSandbox`; in a light agent folder, stopped but not released with its work not over). A light folder's
  stopped workers keep `releaseDue` for good (the release pass skips light folders), so `holdsSandbox` alone would list
  every worker the folder id ever had. The sandbox's own panel still reads its whole history
  (`GET /api/machines/<id>/sandboxes/<sb>/sessions`), and `agent_transcript` and `search_transcripts` still read every
  session. The chat you have open is always listed. Nothing is deleted. The rule is `chatMatters` and `chatLedger` in
  `shared/fleet.ts`. On the portal VM, `node scripts/sidebar-chats.ts data --as Ben` prints each sandbox's counts before
  and after it.
- **"Live view: go" and "Needs you" under a slot** (w1430, Ben: "if there is work waiting for live view workflow, it
  should be obvious maybe as a go button next to the slot"). When a worker in the sandbox waits on you (its request is
  Waiting on input for what the worker asked: its `waiting_on_person` declaration or its report, not a permission, an
  intake approval or the dispatcher's question), the first line under the slot's row is an amber button on the row's
  text edge. It reads "Live view: go" and opens `#/live/<session>` when that worker streams a Live view
  ([live-view.md](live-view.md)). Otherwise there is no button and no badge: the slot's state reads "Asked you", in grey,
  the question is in the row's tooltip, and the chat's line says "asked you" (w1521, Ben: "needs you should just be
  approving/denying coommands, if they have questions for me they should pipe it through you and then i answer you. i want
  to stay in this chat to the extent possible"). The question is answered in the person's orchestrator chat (its
  `[needs you]` message and buttons); "Needs you", amber with its badge, is a pending permission's alone. A Live view up while its worker is
  between turns calls the person who asked for that worker too, declared or not. A wait on someone else shows on the
  chat's line ("waits on Lothsahn") and calls nobody. `slotCall` in `shared/fleet.ts`. The slot drops its FREE chip
  while it calls you. Placement still counts it free: a stopped worker that waits on a person does not hold its sandbox
  (`occupies`, `server/placeAgain.ts`), and the row's tooltip says so.
  **Who sees the button** (w1599, lothsahn: "Give everyone a button to go to the live view even if it's not theirs"): whenever a
  worker in the slot streams a Live view, everyone who may watch it sees "Live view: go" on the slot's row: the session's
  requester (`requestedBy`, `lastRequestedBy`) and the owners, the live-view access rule (`LiveHub.canWatch`). Only the person
  the view waits on gets the amber pill above, with the FREE chip dropped; for everyone else it is `kind: 'watch'`, the board's
  outlined chip (`fl-chip fl-call-quiet`), at the same size and on the same text edge, which calls nobody: the row keeps its
  state and FREE chip and shows no "Asked you". A member who did not ask for the worker sees no button. A person asked a
  question by another worker in the same slot (no view) sees "Asked you" and no button.

  **Each computer's bench lock** (w1835, lothsahn: "Please display on FF factory's webpage for the machine view whether
  each machine is in shared or exclusive lock mode"): under its counts, the group and the board card say **Bench lock
  Exclusive** (amber: a timed leg, or an old-style `quiet_gate.sh` lock, holds it; its requests and worker, how long it has
  held and how much of its 30-minute turn is left, or that it is past it while nobody waits), **Shared** (blue: only shared
  tickets run, builds, compiles, editor boots; how many) or **Free**, then how many tickets wait and the next timed leg:
  within the holders' deadlines once the queue set them (w1832), else after the running group. Since w1829 and w1832 it
  also says a warned turn first, in amber ("warned: ends in 4m", "for an urgent release" when the release set it); an
  urgent release holding the machine, or the nightly in a shared group, which no turn limit ends (`exempt` in
  `priorities.json`; the timed leg waits "after the urgent release" or "after the nightly"); a single-worker machine's
  "no turn limit"; and what an exclusive turn closed ("for it: 2 editors closed, 1 player asked to quit": `closed.json`
  and the players `BenchTurn` asked to quit). A deadline whose waiters all left counts for nothing (the queue drops it
  only at the next waiter's look), and a waiting urgent release is the next leg, ahead of every other. On the board the
  line is the card's own row, so it never moves the agent count; the sidebar keeps two short lines (the holder, its
  times and how many wait). The hover lists every holder and the next one; the machine's page has the same row in its
  details. The daemon reads the queue with each stats report, every 15 s (`readBenchState`,
  `machine/benchState.ts`, in the queue's own order: priority, then place), and the page words it (`benchGlance`,
  `shared/benchGlance.ts`); an offline machine, or a daemon from before it, shows no line.

  **A bench holder always goes on; idle work never keeps a ticket** (w3715, lothsahn, 2026-11-08: "make sure stuff holding
  locks can continue doing stuff"; "We probably should be able to pre empt a worker with a lock but it shouldn't be idle and
  hold the lock"). On LothDesktop that day w3536's worker left a probe script holding the exclusive ticket for about an hour
  while placement.hold queued its messages. Now, from the bench state each daemon reports (`server/benchHolders.ts`):
  - A worker whose own work holds a granted ticket (not a harness ticket: an editor's, or a `timed run` leg's) is let
    through every hold but a pause (`Agents.machineHold`: placement.hold, a build's or a person's play hold) and past its
    pool's usage limit (`Agents.poolWait`): its messages, bench warnings and wake reach it, so it can finish and let go. At its
    machine's agent limit they wait, first in line for the next free slot (`SessionManager.holdersFirst`, w10894). A pause still ends its processes and with them the ticket.
  - `BenchHolderWatch` (every 30 s) messages a holder whose worker has no turn and no background task running (or no
    process) for 2 minutes; still so 10 minutes after that, and idle for the last 2, its ticket is revoked: the portal
    sends `bench_revoke`, the daemon writes the ticket's `revoked` file (bench_queue.py's own revoke: the script is asked
    to stop, its samples kept) and ends the helper's process tree 90 s later if it still holds (`machine/benchRevoke.ts`).
  - That 90 s timer lives in the daemon's memory, so a daemon that starts again rescans the queue first (w3731,
    `resumeRevokes`): every worker ticket with a `revoked` file (the portal's or bench_queue.py's own turn limit) whose
    helper still runs has its helper tree ended at once when the revoke is 90 s old or more, else when the rest of the 90 s
    runs out. Harness tickets are never touched, as in a revoke.
  - The worker guard refuses a ticket-taking bench command started detached (w3731, `server/benchDetachGuard.ts`):
    `bench_queue.py timed`, `run` or `--acquire`, and anything `timedTicketCommand` reads as a ticket (`unity-bridge.py
    --timed`, `bench_lock --timing`, probe_ab_win.sh and the rest), behind `nohup`, `setsid`, `disown`, a trailing `&`,
    `start /b`, `Start-Process`, `Start-Job`, `screen -d` or `tmux -d` (inside `bash -c` too). Such a command outlives the
    Bash call, so the portal saw a worker with no task while its ticket held the lock until `BenchHolderWatch` revoked it
    12 minutes later. The refusal names the Bash tool's `run_in_background`, a task the portal tracks and ends with the
    worker. `nohup`, `setsid` and `&` around anything else pass; a script of the worker's own that detaches inside is not seen.
  - When an idle holder's last ticket goes, its pending wake_me fires then (`Waker.fireEarly`), not at its fixed time.
  - A stopped worker's processes that hold a ticket end 2 minutes after it stopped, whatever its check-in
    (`sessionVerdict` `holdsTicket`, machine/leftovers.ts).
  - A stopped worker's own job still at work (2 s of CPU a minute or more, `LEFTOVER.BUSY_CPU_MS`) is kept while a
    request waits for it (`sessionVerdict` `busy`, w4589), and so are the processes of its own that started it (a batch
    script waiting on its busy player). A hung or idle one ends after the grace as before; a busy one too once no request
    waits for it.
  A busy holder is still pre-empted by the queue's own turn limit when an equal or higher-priority waiter waits (w1832),
  and keeps the lock while only lower-priority work waits (w1860).
  **An exclusive ticket never pre-empts higher-priority work** (w6850, lothsahn): it waits for a running build, Unity slot
  run or player of a higher priority to end instead of stopping it, and an urgent job queued behind a lower-priority
  exclusive ticket goes first (priority first, then arrival); equal or lower priority keeps the rules above. Each ticket's
  priority is its worker's in `priorities.json` (`Agents.benchPriorities`): since w6850 the top of the open requests its
  current turn serves (`servedBy`, shared/workState.ts: the request it was last sent, and any linked after), not of every
  request it holds; with none of those open, the top of all it holds. On LothDesktop on 2026-11-27 worker 7755bd22 held
  w6814 (high) and w6778 (urgent, done in substance), so w6814's timed tickets ran as urgent and its exclusive turn
  stopped the urgent pair run w6535's build twice (20:23Z, 21:18Z). The daemon's turn ranks a build by the session that
  started it as well as by the workers placed in its sandbox (docs/unity-lifecycle.md, "The exclusive turn"). Only a
  worker's turn is ranked so: a person's turn (w1894) and a turn with no worker session (a person's own timed run) still
  close every worker's editor and ask their players to quit, whatever their priority (w6856's review).
  **A build keeps the priority it started at** (w6870, lothsahn): a worker sent a lower request after it started a build
  would otherwise lower that build's rank with it. The Unity slot arbiter writes the run's session priority into its
  `grant-*.json` (`priority`, `requests`; a waiting pair leg's own priority, not its raise), and the turn ranks the build
  by the higher of that and the session's mark now (`benchBuildExempt`, `startPriority`). The bench queue does the same
  for a shared ticket once it is granted (bench_queue.py `priority_of`: the higher of the mark now and `priority` recorded
  at take; a ticket still waiting ranks by the mark now, so it never ends a holder's turn the old rules kept; not for an
  exclusive ticket or an editor's or player's life ticket; a pair run's waiting leg records `pair.from` at take, frantic as
  release; RULES_VERSION 10). And a pair leg that holds its side counts one level up against the turn, as the Unity slot
  gate counts it (`heldSideKept`, w5341), unless the turn's holder is an older pair's waiting leg. Neither counts in a
  person's turn or a turn with no worker session (`ranked` false, w6884): those still get the quiet machine.
  Since w6897 w6850's own term does not count there either: in a person's turn every batch build but the nightly's drops
  to idle priority, and in a session-less timed run every one but the nightly's and a frantic one (its worker marked
  frantic or started at frantic, as urgent releases run: lothsahn, "Keep frantic builds running during my own timed run;
  stop the rest.") stops (it went behind a warn-only stage first, #1624, that logged `would lower` / `would stop` for those builds).

  **A person stops a worker's bench ticket** (w3730, lothsahn, 2026-11-08: "Make sure that this situation can never happen
  again… get it fixed"). Two ways in, one path (`server/benchStop.ts` `BenchStops.stop`):
  - The **Stop** button beside the bench line: on the board card for the exclusive holder, on the machine's page for each
    ticket a person may stop. It asks first, then posts `POST /api/machines/<id>/bench/<ticket>/stop`
    (`web/src/components/BenchStop.tsx`); the toast is the server's answer.
  - Their own orchestrator's `stop_bench_ticket` (`machine`, `ticket`; without `ticket` it lists what can be stopped), only
    in a turn of that person's (a check-in or a timer is refused).
  Both send the daemon's `bench_revoke` with `why` "stopped by <person> from the dashboard / through their orchestrator
  (w3730)", and tell the holding worker who stopped it and not to take a new ticket for that work until they or its
  requester say so (`holderRevokeText`). Refused, with the reason: a harness ticket (an editor's: stop the editor; a
  `timed run` leg's: `timed_place cancel`), the urgent release lane's and the nightly's (`shared/benchStop.ts`
  `benchStopRefusal`, one rule for the page and the server), a ticket that only waits, one the machine no longer reports,
  an offline machine. A second stop of one ticket within 135 s answers "already asked" and sends nothing.

  **Timing outside an exclusive ticket** (w1923, lothsahn: "How do we make sure workers aren't timing things without
  exclusive locks?"): every timing measurement holds an exclusive ticket, editor snippets and Performance tests included.
  The worker guard (`server/timingGuard.ts`) refuses a Unity MCP `execute_code` whose code reads a clock, a `run_tests`
  selecting a Performance test, a `manage_profiler` capture or timing read, and a shell `unity-bridge.py eval`/`eval_file`
  or Performance `-runTests` without a ticket, unless the worker's session holds a granted exclusive one
  (`machine/benchLock.ts` `ownTimedHold`); the game repo's `unity-bridge.py` and `unity_slot.py` check the same
  (`scripts/bench/timing_gate.py`, its `Documentation/Bench-Lock.md`). Each check is a line in the queue's `timing.jsonl` (the daemon's, `<root>/daemon/bench.queue`, through its `bench/timing` call; w5616).
  The refused calls and those let through by a `// ff-not-timing:` comment in the last hour are the bench row's
  "N timing calls outside an exclusive ticket in the last hour" (and one line each in the hover), and the machine's line
  in `system_status` and `list_machines` ends with the same words (`BenchState.untimed`, `readUntimed`), so an
  orchestrator's bench audit sees them.

  **What the exclusive tickets cost, per hour** (w1996, lothsahn: "We're wasting system resources like crazy locking beast
  down to a single timing job"): the queue's history lives only on its machine (`<root>/daemon/bench.queue/history.jsonl` since w5545, rotated to
  `history.1.jsonl` at 5 MB). Each daemon reads both (`machine/benchHours.ts`), works out the last 72 UTC hours and sends them
  as `bench_hours` after each welcome and every hour; the portal merges them into `data/bench-hours.json` (14 days, the newest
  report of an hour wins; `server/benchHoursStore.ts`). A worker reads them with `portal_logs {source: "bench_hours"}` to compare
  a machine before and after a change (docs/portal-logs.md, "bench_hours").

![The sidebar grouped by computer](images/fleet-sidebar-desktop-chromium.png)
![The Overview board](images/fleet-overview-desktop-chromium.png)

**Unity MCP.** Every agent in a machine sandbox gets the Unity MCP bridge of its own
editor as `UnityMCP`: the portal marks the launch spec `unityMcp`, and the daemon adds the MCP-for-Unity server
(`machine/unityMcp.ts`). Claude Code registers that server per project folder, so a fresh worktree would otherwise have
none (LothDesktop's sandbox agents fell back to Unity on the command line). The command is `daemon.json`
`unityMcpServer` when set, else the `UnityMCP` entry the machine's own Claude Code has in `~/.claude.json`: the main
clone's, then a user-wide one, then the one most of its projects use. Each agent's server gets its sandbox's own
`UNITY_MCP_STATUS_DIR` (`<app_dir>/unity-mcp/<sandbox>`; an agent outside a sandbox, a standing agent, gets no
UnityMCP, w536), which the daemon keeps every 5 s holding
only that editor's status file from `~/.unity-mcp` (and a fallback port file pointing at its port, 0 while it is
down) (`readStatusFiles` and `syncStatusDir`, `server/unityMcp.ts`). So a pinned agent never lands on another sandbox's
editor while its own restarts. A status file counts only if written since that editor started (for an editor already
running at the daemon's first look, any age). The daemon logs the command it found, or that there is none, at start.
The server's own preflight (`transport/legacy/unity_connection.py` `read_status_file`, mcpforunityserver 10.0.0) ignores
`UNITY_MCP_STATUS_DIR` and reads only `Path.home()/.unity-mcp`, falling back to the newest status file of any project: a
fenced editor writes to `<root>/home/.unity-mcp`, so a stale `reloading: true` file in the person's home refused every
call ("Unity is reloading", w5650). So on Windows the server's `USERPROFILE` and `HOME` are its status folder, and the
daemon keeps the same files in `<status folder>/.unity-mcp` too (`mcpHomeStatusDir`, `machine/unityMcp.ts`). Not on Mac
or Linux: uv finds its Pythons and config under `$HOME` there (the w5402 failure), while on Windows it reads `%APPDATA%`
(w5677's review). `daemon.json` `unityMcpScopedHome: false` restores the person's home; the daemon reads it at start, so
it needs a daemon restart and reaches agents started after it. Every sandbox agent's shell gets the same
`UNITY_MCP_STATUS_DIR` (`slotEnv`), so the game repo's `scripts/unity-bridge.py` finds its own editor, fenced or not;
an editor the daemon does not watch (a ParrelSync clone, a second editor for a peer run) is found with
`UNITY_MCP_STATUS_DIR=` (empty) on the command, the person's own `~/.unity-mcp`.

**An editor a worker starts itself** (w5746): a `-batchmode` editor through `unity-slot run` (with
`UNITY_MCP_ALLOW_BATCH=1`, a windowless editor on a locked screen) used to inherit the worker's `UNITY_MCP_STATUS_DIR`,
the synced folder in the daemon's folder, which every worker fence keeps read-only: its bridge started and listened, its
heartbeat (MCP for Unity `StdioBridgeHost.WriteHeartbeat`, which swallows the error) wrote nothing, and the worker's
server answered "No Unity instances are currently connected" (measured on m5, w5693). Now `slotEnv` also gives a sandbox
agent `FF_UNITY_MCP_EDITOR_STATUS_DIR`, and `unity-slot run` passes it to what it starts as `UNITY_MCP_STATUS_DIR`
(`editorStatusEnv`, `machine/unitySlots.ts`). It is a folder every fence already lets a worker write, which the daemon
reads from its start (`workerEditorStatusDir`, `machine/unityMcp.ts`): `~/.unity-mcp` on macOS (a Seatbelt named
exception, and where the server's preflight looks), `<root>/home/.unity-mcp` on Linux and Windows (the root child
`home` is open to the Landlock lock and to Low workers). With no daemon editor running in the sandbox, its synced folder
follows the editor whose pid the project's `Library/EditorInstance.json` holds (`mcpPlaces`), only while that pid is a
live Unity process whose `-projectPath` is this sandbox (`unityProcesses`, read every 5 s; a pid that is merely alive
may be reused by any process, w5779), and only status written strictly after the look that first saw it (no mtime
allowance), so a dead editor's file is never copied. No fence changed.

**A peer run's second editor** (w5799): a ParrelSync clone of the sandbox (`<sandbox>_clone_<n>`, beside it) is no place
of the daemon's, so nothing followed it. Now every Unity process whose `-projectPath` is exactly such a clone of a
sandbox (`cloneEditors`, `machine/unityMcp.ts`) has its newest status file copied into that sandbox's own folder,
beside the sandbox editor's, under the same strict written-since-first-seen rule, keyed by project and pid; it goes when
the process does. The legacy `unity-mcp-port.json` stays the sandbox editor's. The worker's server lists it as
`<sandbox>_clone_<n>@<hash>`, and the guard lets a worker pin its own sandbox's clones (`server/guard.ts`) and no
other. No fence changed.

**A clone editor's home on a fenced Mac** (w5961, found in w5806): a second editor a worker opens itself under
`unity-slot run` inherits the worker's Seatbelt profile but not the fenced editor's environment, so with the real home
Unity is refused its window layout in `~/Library/Preferences/Unity/Editor-5.x` and stops on a hidden "Moving file failed"
modal with no MCP bridge (measured on m5: the log ends at `[LAYOUT] About to save layout` and `Curl error 23`, 10+
minutes; HOME alone did not help, Foundation's home follows `CFFIXED_USER_HOME`). Now `slotEnv` gives a sandbox agent on
a Mac with the worker fence on `FF_UNITY_EDITOR_HOME` (`<root>/home`, the home `macEditorFenceFor` gives the daemon's own
fenced editors), and `unity-slot run` sets `HOME` and `CFFIXED_USER_HOME` to it when its command is the Unity editor
binary without `-batchmode` (`editorHomeEnv`, `machine/unitySlots.ts`). A script keeps the person's home (git, gh); a
script that opens an editor itself can pass `FF_UNITY_EDITOR_HOME` on. A batch run keeps it too: under a moved home with
no licensing client running, Unity starts its own there and quits unlicensed. No fence changed; `<root>/home` is already
writable to every worker.

**Protocol 5.** The `welcome` carries the pool settings; `sandbox` messages (create, delete, log), a `sandbox` field
on `switch` and `unity`, and the daemon's `sandboxes` snapshots, `sandbox_result` and `sandbox_event` (the disk guard,
an idle editor stopped). A protocol-4 daemon would ignore the `sandbox` field and act on the main clone, so the
portal never sends it one: it says the daemon is being redeployed.

### Unsaved work and the log of deletes (w11600)

No delete of a sandbox, a light agent folder or a worker's temp folder takes work that is saved nowhere else. When a look
fails, times out or cannot run, the folder stays. A project's own daemon runs the same code as the main portal's.

- **A game sandbox** (`SandboxPool.remove`): uncommitted and new files are committed to its branch and pushed by the save
  that every release uses (`server/saveWork.ts`), then it is looked at again. Branches and stashes stay in the main clone.
  Files git ignores and nothing makes again (screenshots, captures, attachments; three used sandboxes on m5 had 99 to 131
  entries each) go into no commit: they are moved to `<root>/backups/sandbox-files/<sandbox>-<time>/`
  (`<root>/tmp-daemon/sandbox-files/` where runs are fenced). Nothing deletes that folder by itself.
  The delete is refused, naming what is left, when the save or the move fails, the sandbox is on no branch, a git
  repository inside it is not ignored, or a look fails.
- **Delete it anyway**: `lose_words` on `delete_sandbox` takes a person's own words, quoted, from a message they wrote in
  the last 72 hours to the dispatcher or (with `work_id`) to their own orchestrator: "delete slot5 and lose these files".
  They must name the sandbox. An agent alone cannot use it, and a question or a "don't" does not pass
  (`Orchestrators.loseWordsProblem`). What a worker unknown to the portal left (w11563) is kept even then.
- **A light agent folder** (`LightFolders.remove`): refused for uncommitted, new or unpushed work, stashes, and files outside
  a repository, with `folderSaves` on or off.
- **A removed worker's temp folder**: kept while a repository in it holds unsaved work, a program runs in it or stale output
  is on dry-run. A worker that said DONE itself, with its requests closed, is still erased unchecked (w11194).

Each says so once in the computer's `logs/daemon.log`; a folder that stays says it once for each reason:

```
folder deleted: <path>; whose: <worker or sandbox>; asked by: <who>; checked: <what was found>; last commit: <sha> on <branch>, held by <remote branch> (w11600)
folder kept: <path>; whose: <worker or sandbox>; asked by: <who>; why: <reason> (w11600)
```

### Slot repos (w5614)

Stage 1 of the per-slot isolation design w5544 (report r384, lothsahn). With `slot_repos` set, a sandbox is **its own
git repository** whose `.git` is a folder, not a worktree pointer. Its `.git/objects/info/alternates` names the main
clone's `objects` folder, so it borrows every object the clone has and copies none (`git count-objects` reads 0 in a
new one). A commit, a branch, a stash, a `git config` or a hook in a sandbox writes only into that sandbox's `.git`:
nothing in the clone (`machine/slotRepo.ts`; the w5614 tests in `server/machineSandboxes*.test.ts` check that the
clone's object count and branches are unchanged after a commit). Setting it: `add_machine` with `slot_repos`; an
older daemon ignores it and keeps making worktrees.

- **How one is made** (`makeSlotRepo`): `git init --bare` into `.git.new`, one config file written from the clone's
  (`COPIED_KEYS`: line endings, long paths, the LFS filter, origin's URL, the committer; the branch's upstream),
  alternates, origin's refs and the branch fetched from the clone, `HEAD` written, then renamed to `.git`. The checkout
  and Library seed after it are the same as a worktree's. A commit took 0.7 to 1.8 s in a slot repo against 9 to
  11.5 s in a worktree of the same clone (measured on lothdesktop/slot4, w5614 step 4).
- **Git LFS reads objects through the alternates** (measured, w5614 step 1): the sandbox's own `.git/lfs` stays empty
  and the files check out from the clone's LFS store, as the LFS share (A3 in docs/sandbox-disk.md) does for worktrees.
- **`all` converts a worktree in place** (`convertToSlotRepo`, from `SandboxPool.convertIdle`, at most one every 2
  minutes): only a `ready` sandbox with no live agent, no editor or batch run, no open project and no activity. Its
  `HEAD`, `index`, `config.worktree`, the branch and its upstream and `info/exclude` come along, so no file changes
  and the next editor start imports nothing (measured on slot4, w5614 step 2). The swap is two renames in the
  sandbox's own folder (`.git` to `.git.worktree`, `.git.new` to `.git`); a restart cut between them is finished by
  `finishConversion` when the daemon loads its sandboxes. Then the clone's `worktrees/<name>` record is removed, so
  the branch is free there. The old pointer stays as `.git/worktree-pointer`.
- **A placement converts too** (`SandboxPool.switch`, w5614 fix): on a busy machine a sandbox is free only between a
  release and the next placement, so the 2-minute look may never see it free (BEAST's slot2 and slot3, 2026-11-26).
  With `all`, a worktree becomes a slot repo when a worker is placed in it (the switch to its branch), under the same
  checks except the live agent (the placed one waits on the switch). A failure leaves the worktree whole and the switch
  goes on. The look logs why it passes a worktree by ("not becoming a slot repo yet: an agent is live there"), once
  each time the reason changes. Limits at a placement (w6086's review): up to 90 s waiting for the main clone's lock
  (past it nothing is done and nothing is held against the sandbox), then up to 90 s of conversion once it holds the
  lock, plus up to 10 s for a cut git call to end. A conversion that fails or times out after taking the lock is skipped
  at that sandbox's placements for 6 h (`CONVERT_BACKOFF_MS`); the idle look still tries. A cut that lands after the
  swap leaves a whole slot repo and logs "became a slot repo".
- **One branch, one sandbox**: git no longer refuses a branch another sandbox holds, since they share no refs, so the
  pool does (`slotBranchHolder`): `switch_branch` and `create_sandbox` to a branch a slot-repo sandbox holds are
  refused with "branch X is checked out in sandbox Y". Between two worktrees git still refuses in its own words.
- **Its branches go into the clone** (`keepSlotBranches`): after a save or a switch away, and before a delete, every
  branch of the sandbox is fetched into the clone under `refs/sandbox-kept/<sandbox>/*` (forced) and its own branch as
  `refs/heads/<branch>` (not forced: a clone branch that moved on stays as it is). A delete that cannot keep them is
  refused ("delete refused: …; nothing was deleted"). A worker placed again in another sandbox finds its branch
  there: a slot repo's switch to a branch it does not have takes the clone's copy first (`takeStoreBranch`), as every
  worktree saw one repository's branches before. Its stash goes with them (`keepSlotStash`, w5692's review): each
  entry, newest first, as `refs/sandbox-kept-stash/<sandbox>/<n>` with its index and untracked files, as a
  worktree's `refs/stash` lived in the clone and outlived a delete; an entry dropped since is cleared on the next keep.
  A worktree sandbox applies one with `git stash apply refs/sandbox-kept-stash/<sandbox>/0`; a slot repo fetches it from the clone first.
- **The clone keeps what slots borrow**: before the first slot repo the daemon sets `gc.pruneExpire=never` on the
  clone unless someone set a value (`guardStorePrune`), so `git gc` never prunes an object a sandbox's commit points
  at; unreachable objects go into a cruft pack instead. This touches neither the clone's fetch nor the daemon's own
  update, the two parts lothsahn's lockout rule covers.
- **Fetches**: a sandbox's `git fetch` goes to origin itself (its own `remote.origin.url`); `switch_branch` fetches
  there as before. Objects it fetches land in its own `.git`, and the clone's next fetch makes them shared again.
- **Going back**: `slot_repos off` stops making them; a slot-repo sandbox is turned back into a worktree by deleting
  it (its branches and stash are kept in the clone, above) and creating it again (the w5614 test "the way back").
  Do that before a daemon older than w5614 runs on the machine: its delete removes a slot repo's folder without
  keeping its branches, and its dev-drive move and rehome would leave the alternates naming the old path.
- **The store lock** (`machine/storeLock.ts`): once every sandbox is a slot repo, no worker needs to write the clone,
  so the worker fences stop letting them. `ops_worker` `machine_update` `store_lock` (daemon.json `storeLock`, every OS):
  - `off` (the default): nothing changes.
  - `warn`: nothing is refused. The daemon watches the clone's git folder and logs each write it did not make itself,
    once per path an hour: "store lock (warn): … changed while the daemon ran no git". At start it also logs whether
    `on` would apply now, or what holds it off.
    It watches the git folder's own files, `refs` whole and the top of `objects`, `hooks` and `info`, not the whole tree:
    on Linux a recursive watch costs an inotify watch per folder, and the LFS store alone can hold tens of thousands.
  - `on`: the lock applies only when nothing needs the clone writable: every sandbox a slot repo, no worktree of the
    clone left, and the clone at `<root>/repo`. Otherwise it stays off, says why, and warns as `warn` does.
  - While it holds:
    - macOS Seatbelt (`fenceFor`) and Linux Landlock (`writeLockArgs`) leave `repo` out of the write set.
    - On Windows, the clone's git folder is labelled Medium instead of Low (`lowTargets` `medium`; integrity labels
      only, no ACEs, the w5599 lesson), so a Low worker reads the objects and LFS files and cannot write them.
    - New sandboxes are slot repos whatever `slot_repos` says.
    - On Windows the daemon reads the label back after labelling and logs "store lock: NOT in force on Windows" when the
      store does not read Medium.
  - The daemon writes the clone as before, unfenced: the fetch before a new sandbox, kept branches and stash, the
    prune guard.
  - Like the fences, it is decided once per daemon process.
  - Way back: `store_lock off` (or `worker_fence off`) and the daemon restart that the update makes. The next workers'
    fences open `repo` again, and on Windows `lowSetup` labels its git folder Low again.
  - It touches neither the daemon's self-update nor the bundles the portal sends. Its switch rides `machine_update`, so
    it ships `warn` first (lothsahn's lockout rule).
  - Tests: `server/storeLock.test.ts`. Its live legs run in CI: Landlock on Linux; on Windows a Low `cmd.exe` writing
    into the Medium clone. Both commit in a slot repo, and both see the clone's config, refs and objects refused.
- **Medium agents' folders** (w5862, w5869; `machine/mediumFolders.ts`): `ops_worker` `machine_update` `medium_agent_folders`
  (`warn` or `on`, every OS) writes daemon.json `mediumAgentFolders`; the daemon restarts with it. `on` moves Medium agents
  to `<root>/tmp-medium` and `<root>/cache-medium/cargo`, `warn` only logs the exposure (docs/worker-root.md, "Medium
  agents' temp folders and cargo home"). There is no `off`: unset is `on` since w5869, and `warn` is the off switch.
- **A virtual disk in a Low tools child** (w5959; docs/worker-root.md "The enforce switch"): `ops_worker` `machine_update`
  `tools_disk_lock` (`warn` or `on`, Windows only) writes daemon.json `toolsDiskLock`; the daemon restarts with it. `on`
  keeps a `<root>\tools` child that holds a `.vhd`/`.vhdx` Medium, so workers cannot write there; `warn` (unset) only logs it
  and is the way back.
- **CI jobs go first on a Windows CI-first machine** (w6110; docs/self-recovery.md "CI jobs go first on LothDesktop"):
  `ops_worker` `machine_update` `win_ci_first` (`off`, `warn` or `enforce`, Windows only) writes daemon.json `winCiFirst`;
  the daemon restarts with it. `enforce` lowers agents' FFU servers, bots and windowless runs to BelowNormal while a CI job runs, never a build or what may start one (w10397); `warn` (unset) only logs
  what they use and raises back anything lowered, the way back.
- **The ffu CI runners at Normal priority** (w6163, machine/runnerPriority.ts): `ops_worker` `machine_update` `runner_priority` (`off`, `warn` or `enforce`, Windows only) writes daemon.json `runnerPriority`;
  the daemon restarts with it. `enforce` sets the runners' scheduled tasks to priority 4 and raises their listeners to Normal; `warn` (the default everywhere but the machines in `RUNNER_PRIORITY_ENFORCE`, and the recovery) only logs what it reads; `off` stops it. Unset leaves it as it is.
- **Not yet**: a sandbox can still write another sandbox's `.git` (`sandboxes` is one open folder); stage 3 (w5616,
  per-slot fences on macOS and Linux) closes that there. Windows stops at stage 3 (lothsahn: "Stop after stage 3 on Windows"),
  so it keeps the shared folder.

### Git in a worker's checkout runs no program the worker named (w5541)

A worker writes its checkout's git config freely (`git config` in its worktree writes the clone's shared config, and a
`.git` file can point at a git folder it made), so every git call the daemon, the agent host or another Medium process
makes goes through `server/safeGit.ts`: `run()` (`server/proc.ts`), the worker's `exec()` and `machine/prFlow.ts` fence
git by themselves, and a direct child_process call uses `gitExecFileSync`/`gitSpawnSync`/`gitSpawn`/`gitExecFile`.
The fence is command-scope config (it outranks every config file): `core.fsmonitor=false`, `core.hooksPath` on
`server/gitHooks` (git-lfs's four hooks and no other, so a push still uploads LFS objects; its lock hooks (post-checkout, post-commit, post-merge) run only where `.gitattributes` marks something `lockable`, since git-lfs on every commit made them over three times slower; `git lfs install`/`update`
keep the repository's folder, since they write hooks there), the `cat` pager, `:` editors, no signing, remote transports only https, http, ssh and
file; `--no-ext-diff --no-textconv` on `diff`/`log`/`show`; and keys a repository names freely (a filter's `clean`, a
diff `textconv`, a merge driver, a credential helper, `core.sshCommand`, git-lfs transfer agents) read by one `git config`
call and set back to the user's or system's value, else a neutral one (git-lfs's own filter for `filter.lfs.*`).
That last part has a race: a key written between the scan and the call wins, so it narrows the gap without closing it.
A scan that does not end by itself (its output over 4 MiB, its 60 s timeout, a signal, an unexpected exit) refuses the call (w6632): rows read before a cut are not the whole config. A timeout's refusal says so and names a slow computer as the likely cause; the other cuts say to look for an oversized or hanging config entry (w10940).
A repository-set `url.<base>.insteadOf` cannot be overridden by value (the longest prefix wins and the repository's entry
wins a tie), so a fetch, push, clone or ls-remote in a checkout that sets one is refused (w5573). git keeps the first value
of `remote.<name>.uploadpack`, `remote.<name>.receivepack` and `core.gitProxy` (w6570), so an override does nothing for them:
fetch, pull and ls-remote of one remote get `--upload-pack=` and push `--receive-pack=` instead, and the calls no option
reaches are refused in a checkout whose own config sets uploadpack (`--all`, `--multiple`, a remote group, `fetch.all`,
push, whose git-lfs pre-push hook runs `ls-remote`, `remote show|prune|update`, submodule and git-lfs's transfers), or any call
that reaches a remote with `core.gitProxy` set; every other call there runs with `GIT_NO_LAZY_FETCH=1`. A refusal names the
`git config --local` (or `--worktree`) command that removes the key. Not covered: `lfs.url`
in a repository's config (git-lfs would send LFS objects there; the GitHub token's helper answers only github.com).

`worker.ts tools` (w5573, `server/agentTools.ts`) still brings `<root>/tools-medium/final-factory-agents` (w5597: in a root child only Medium writes; it was `<root>/tools`, which workers write) to origin/master with every hook off, but
runs `registerAgents.sh` from a fresh shallow clone in a new temp folder, made with no global config, no system config
(but on Windows) and the fence, and removed after; the script, hooks and config in the root's checkout never run.
`server/safeGit.test.ts` fails on a git spawn that skips the helper and shows with a marker file that the daemon's status,
diff, commit and log calls run no planted fsmonitor, filter, textconv, `diff.external` or hook, in a `git worktree` and
behind a `.git` file.

### Light agent folders (w5924)

lothsahn's request (w5924): work that needs only an agent slot gets a light working folder instead of a game sandbox,
counted against the machine's agent limit only, so "a machine whose game sandboxes are all full but has an agent slot free
takes such work".

- **What one is.** An empty folder of its own, `<sandbox_root>/agent-work/agentN` (`machine/lightFolders.ts`
  `LightFolders`, `LIGHT_DIR`, ids `agent1`, `agent2`, ...): no game checkout, no Library, no Unity editor. The daemon
  reports them in its `sandboxes` message with `kind: 'light'` (`MachineSandbox.kind`), and its hello says it makes them
  (`lightFolders: true`); `MachineManager.offersLight` reads that. They sit inside the sandbox root, which every OS's fence
  already opens to workers (Landlock, Seatbelt, the Windows integrity label), so **the fence, its link and its update path
  are unchanged**: no new allowed folder. Writes stay inside ffw.
- **Who gets one.** A request whose `needs` is `agent` (any repo that is not the game's, FFU, a review: `needsOf`),
  started without `extra_agent` and outside a pair run. start_agent (`server/agents.ts` `lightTarget`) takes the computer
  of the sandbox or machine named, makes a new folder there (`MachineManager.createLightFolder`, op `create` with no
  branch), and starts the worker in it. Its brief (`machineSandboxBrief`, `isLight`) says it is a light folder: clone here
  or in `$TMPDIR`, ffu builds still take an ffu slot (`ffu-slot take`), never `unity` or `switch_branch` (both refuse:
  `LIGHT_NO_UNITY`, and `MachineManager.switchBranch`), and leave nothing unpushed. No Unity MCP server is set up for it
  (`unityMcp: !isLight(sb)`). Game work, and a computer whose daemon is older (no `lightFolders` in its hello), place as
  before.
- **What it counts against.** Only the agent limit: a light folder is never a FREE game sandbox (`Agents.free`), is never
  counted in max_sandboxes (`createSandbox`, `places`, `sandboxUseText`), and where its daemon makes them the computer's
  `agentSeats` is unset, so `hasAgentRoom` is the agent limit less mid-turn agents. The Capacity block's line ends
  `; light folders: F free of N, a new one made per agent-only start` (`server/placement.ts` `capacityLines`);
  `list_sandboxes` lists them under each computer after its game sandboxes ("Light agent folders (w5924; ...)"), and
  system_status's `sandboxes:` line counts them apart (`shared/sandboxKind.ts` `lightUseText`). The page lists
  their agents under each computer after the game sandboxes (`shared/fleet.ts` `FleetComputer.lights`), and counts them in
  its one agents line, "Agents: 3 used, 2 available of 5", from the row placement decides on (`server/computerCapacity.ts`,
  w10894); the line under it says its FFU build slots, "FFU build slots: 1 of 4 held, 3 free", and why free ones take no
  new worker.
- **What a game sandbox gave that it keeps.** The worker fence and write scope (the guard's own path is the folder), the
  transcript lock, the agent limits (the send queue and the daemon's own count), the urgent keep-between-turns rule (w5260;
  `keepFor` reads the request, not the folder), holds (`placement.hold`, its except list, a pause, a drain or a coming
  build: start_agent's `awayProblem` refuses a light start on a held computer before `createLightFolder` makes the folder),
  the locked-screen and leg holds, and the FFU low-disk check (`cargoShortOf`, on the light folder's computer).
- **Resume.** A stopped worker in its own light folder is never released for other work (the release pass skips it: the
  folder holds no game sandbox) and resumes there. **An agent-only worker already in a game sandbox** (FFU workers placed
  before w5924) moves when it next resumes (`PlaceAgain.lightDue`, then `toLight`): only once it is stopped, holds no
  permission, and its computer makes light folders. Its clones live in its temp folder (`ffa-<session>`), which stays;
  the game sandbox's tree and branch are not its, and uncommitted files left there fall to the orphan save (w2358), as for
  any release, so nothing is lost. It is told so (`movedNote`, `movedFrom.light`).
- **Clean-up.** Each release pass (`PlaceAgain.lightSweep`) deletes a light folder older than `LIGHT_GRACE_MS` (15 min)
  whose workers are all stopped with their work over, or that holds none. Since w11705 the daemon first asks what it asks before a
  closed worker's temp folder goes (30 minutes from the close, `staleOutput` on, nothing uses it, before and after the rename), and the portal asks
  again every 10 minutes while only that keeps it: [self-recovery.md](self-recovery.md), *A finished worker's light folder*. Those workers are marked released first, so a
  reopen places them in a new folder. The daemon refuses the delete while a repository in the folder holds uncommitted or
  untracked files, commits its remotes lack (on a detached HEAD or any ref of its own, tags among them), an annotated tag or a ref
  to a file that no remote lists, or a stash (`unsavedWork`),
  or while a program runs in the folder or has it as its working folder (`procPlaces`; Windows reads only the first, and
  refuses the rename while a file in the folder is open), and nothing is deleted then; the portal says so once and tries again after `LIGHT_RETRY_MS` (6 h). It asks the
  network remotes what they have now (`git ls-remote`), as every delete does (*Is a commit saved* below): a tip they list, a merged
  pull request's `refs/pull/N/head` among them, is pushed (w10659), and the clone's own `refs/remotes` copy of a branch that the remote
  deleted unmerged is not (w11285). A remote that does not answer keeps the folder. A game sandbox is never deleted or recreated by any of this.
- **The limit per computer (w10659).** Until it, a folder stayed as long as its worker's request was open: lothdesktop had
  41 on 2026-12-23, most for workers waiting on CI, a build slot or a person. The limit (`server/lightCap.ts`) is the
  computer's agent limit (`agentCap`; at least 4), so every agent that can be mid-turn at once
  has a folder. It never refuses a start. Above it each release pass, after the sweep, retires folders
  (`PlaceAgain.lightRetire`), two at a time per computer, the highest number first (w10895):
  - Within the limit too, a folder numbered above it goes, so the numbers end up at 1 to the limit: a new folder takes the
    lowest number no folder has (one still being deleted has it until it is gone), and none is made only to fill a gap. A
    worker that lost its folder less than 4 h ago keeps the next one within the limit, and goes last over it.
  - A number used again starts clean on the portal: a worker still recorded under it is marked as having left, and a refusal
    counts only for the folder it was about.
  - Only when everyone in the folder last worked 30 min ago or more and is stopped (`RELEASE_AFTER_MS`; being stopped while idle does not start it again) with no check-in due within 30 min, no
    permission, queued message, background job, pair run, Live view or old agent host still closing there.
  - The daemon (hello `lightRetire`, delete with `retire`) refuses what the plain delete refuses, and all a new clone would
    lack (`onlyHere`): files outside every repository (attachment copies in `Inbox` aside: they are fetched again), ignored
    files no build makes again (a `.env`, a note, a script or a data file in `build/` or at the top of `target/`), submodules and clones inside a clone or build output, edits
    under assume-unchanged or skip-worktree, an unfinished rebase or merge, linked worktrees, an origin that is no network
    remote, and commits the remotes do not have now, on any ref, tags among them (asked with `git ls-remote`; a remote-tracking ref alone
    is not believed), and annotated tags and refs to a file or folder that no remote lists, though their commits are saved: a tag's text is in no
    branch (w11285). A ref whose file a crash spoilt keeps the folder too, as does a commit only a linked worktree's HEAD names. A git call that fails counts as work, and so does a process list that cannot be read. It also refuses within 15 min of a message sent to an agent
    there. A refused folder is tried again after 6 h. Commits only a reflog holds are not looked for.
  - **Kept only for where a repository is (w11491, w11526).** A bare repository, a clone or a linked worktree inside another
    clone or in build output, and a linked worktree keep the folder even when all in them is saved. When that is all the
    check found, the daemon goes on: each such repository gets the checks of any other clone (a bare one has no checkout, so
    its refs, stash, origin and anything git did not put in it), and every worktree and the repository it belongs to
    must be in this folder and be among those checked. What follows is `lightFolderCap.placed` (same values as `early`, read for each delete):

    | `placed` | What happens |
    |---|---|
    | `"warn"` (unset) | the folder stays. The refusal, so the journal's `kept: ...` or `not retired: ...` line, ends with `Warn-only (w11491): would delete it: ...` and what was checked, or `it would stay: <the first reason>` |
    | `"on"` | all saved: the folder goes on to every check any other folder gets (a clone elsewhere that borrows from it, a change meanwhile, programs, agents) and is deleted; the journal says `Kept only for where its repositories were, all checked and saved`. Else it stays, with `Checked further (w11526): it would stay: ...` |
    | `"off"` | the folder stays, and nothing is looked at further |

    Way back: `{ "placed": "warn" }` or `"off"` (or `{ "placed": { "<id>": "warn" } }` for one computer) counts from the next delete asked, with no restart or deploy; a delete already at
    the daemon ends as it was asked. set_app_config replaces the whole `lightFolderCap` value, so keep its other keys. While a computer's `machines.cleanup.staleOutput` is `dry-run` the daemon reads `"on"` as `"warn"`, for the folder limit
    too, and the sweep, which asks no further then, still says the `Warn-only` words (one look in 6 h for each folder). A plain delete
    (nobody said the worker is finished) never deletes for it. A refused folder is asked about again after up to 6 h, so `"on"` can take that long to show.

    In a git folder (a bare repository's, or the `.git` of a clone inside another; `machine/gitOwn.ts`) these are somebody's own, and keep the folder: a file git does not
    name, a hook other than a sample or git-lfs's own, own text in `info/exclude`, `info/attributes` or `description`, any LFS
    object, notes no remote has, and a file under `logs` or `refs` that is no reflog or ref (in a linked worktree's record too). These do not count, as in
    any clone: commits only a reflog, `FETCH_HEAD`, `ORIG_HEAD` or a remote-tracking ref names, the last commit message, and `config`.

    The look ends with the check's 5 min and asks GitHub under a limit of its own (60 calls an hour), so it takes none from the
    checks that decide. With `"on"` the look for borrowing clones gets 3 min more; later than that the folder stays and is asked again. The mark that tells whether
    a folder changed while it was checked leaves out the times of a bare repository's objects and packs, which git sets when it is asked to write one it has already; their names and sizes stay in it. A `git status` somebody runs in a bare repository's worktree writes its index, so it counts as a change, and the next check finds it settled.
    Tests: `server/w11491Placed*.test.ts`, `server/w11526Placed*.test.ts`, `server/w11705LightSweep.test.ts`.
  - The daemon renames the folder to `.trash-<id>-<time>` before it deletes anything in it, so a delete cut short never leaves
    half a folder under its name; the daemon removes the rest within 10 min or at its next start. Until the delete ends the id is listed as
    `deleting` and no new folder gets it.
  - The worker is marked before the daemon is asked (`placeReleased.retired` `"asked"`), so a message meanwhile waits for
    the answer and no turn starts in a folder that is going. Refused: the folder is its own again. Deleted: it resumes in a
    new folder and its next message (`movedNote`) names the repositories, branches and commits the old one held. Its temp
    folder stays. No answer (a portal restart, a lost link): `settleRetired` reads the computer's own list, so the folder is
    gone if it is not listed, and the worker's again if it is still there after 15 min. A folder taken for gone that is
    listed again (its drive was away) is its worker's again too. While the daemon cannot read its folders it lists them as
    they last were and refuses every delete.
  - What a deleted folder leaves elsewhere under the worker root goes too (`machine/slotLeavings.ts`, w10895). Its tool caches
    (`cache/slots/agentN`) go at once at any number, so a number used again starts with fresh ones. Numbered above the limit
    (the portal sends it with `welcome` and `resumable`, only while folders are retired there), its worker home, Claude home,
    test-history folder, game data, FFU build claims and process mailboxes go as well: every 10 min, unless the computer is paused, the daemon looks for
    numbers above the limit with no folder on disk and no agent running, starting or closing there. The disk is the state, so
    what a restart or a locked file cut short is tried again until it is gone (a tool cache at any number); a half-removed one is `.ff-left-agentN-<ms>`
    beside its place, or `.trash-agentN-<ms>` beside the folders. Kept, with the reason: transcripts of its own (the link to
    the shared ones is removed, never followed), plans, unsent test runs, game data, files a worker put in its home, and
    mailboxes written in the last 2 h or of a session with a check-in. What stays is a line in `list_machines` and in the
    computer's clean-up log (`portal_logs` cleanup, `light-leavings`). Way back: `lightFolderCap` "warn" or "off" stops it, all but
    the tool caches and what was begun.
    On lothdesktop's
    ReFS drive those copies share blocks: deleting one freed 0 to 1.78 GB, mostly 0.1 to 0.4 GB, whatever size it lists
    (measured, w10653), so the limit is worth the folders' clones and a stop to growth, not the caches' listed sizes.
  - Why a folder over the limit, or numbered above it, stays is in `list_machines` ("not deleted: ...", `PlaceAgain.lightKept`,
    `unsaved` when it holds what is nowhere else) and in the journal when it changes ("these stay for now"); an idle
    worker's says how long it is idle and what keeps it (worked in the last 30 min, a check-in, a job, a folder lost in the last 4 h; w10337). A refused one is
    asked again after 6 h, once its worker worked again, or at once after `PlaceAgain.retryLight`. One whose work waits for room to be seen to (w10896) is asked again after 1 h.
  - `lightFolderCap` (set_app_config, owner-only, read live): `{ "default": "off"|"warn"|"on", "machines": { "<id>":
    "off"|"warn"|"on"|<limit> } }`. Unset is on everywhere. `"warn"` journals what would go; `{"default":"off"}` is the way
    back, nobody at the machine. A value the portal does not know reads as `"warn"`.
  - **Workers that wait with their process running, or with a message queued (w10897).** A folder over the limit, or numbered
    above it, was kept while its worker's idle process ran (60 min, and as long as a check-in was pending) or while a message
    to it waited for an agent place, so biscuit had 27 folders for a limit of 5 (2026-12-24). `lightFolderCap.early`
    (`"off"|"warn"|"on"`; unset is `"on"` everywhere; `"warn"` only journals "would stop ...") frees them:
    a process idle for 30 min with no check-in within 45 min, job, permission, pair run or Live view is stopped, and the next
    pass retires its folder; a folder whose message has waited 30 min goes with the message still queued. The
    highest number first, two at once, only as many as are over, never a worker that lost a folder in the last 4 h, and the
    daemon's own checks for unsaved work stay as they are; what they refuse keeps its worker's process for 4 h. The way back is
    `"early": "off"`, for every computer or for one (`"early": { "<id>": "off" }`). Measured on 2026-12-24 before it went on
    everywhere: of 45 waits on CI that ended in a fix, 29 had lasted over 30 min, and 23 of those had lost their folder under
    the older rule already. A worker resumed in a new folder started as fast as one in its old folder (median 43 to 87 s
    against 73 s) and spent a median of 0 s (ffu, whose clone and build output are not in the folder) or 9 s (ff-factory,
    one clone) on what was missing.
  - **Loose files (w10897).** Files outside every repository (notes, stills, small scripts) kept a waiting worker's folder.
    `lightFolderCap.loose` takes the same values as `early`; unset is `"on"` on every computer; with `"warn"` the folder stays, and the refusal in the
    journal says `would copy N file(s)`. With `"on"`, when they are all that keeps it (at most 2,000 files and 200 MB, no
    link among them, one worker waiting in the folder), the daemon copies them to `from-agentN` in that worker's temp folder,
    checks that nothing changed meanwhile, and only then deletes the folder; the worker's `[moved]` note names the copy. A copy that fails
    or runs out of time is removed again, the half-written file too, by the exact names the daemon chose; any other file there
    stays (w11285). One whose daemon ended half-way stays until the temp folder goes: `from-agentN` may as well be an earlier delete's
    copy, the only one there is. A
    worker's own files in a `.cargo` or `.rustup` (a `config.toml`) and data files at the top of a tagged cache folder count as
    loose files too. What tools make again does not: `registry`, `toolchains`, `node_modules`, `.venv`, the rest of a tagged
    cache. A `.cargo` or `.rustup` that cannot be read keeps the folder, as does any folder listed under a name that does not open (not UTF-8). The worker's temp folder stays while its request is
    open, and goes after it like every closed worker's, the copy with it. The way back is `"loose": "off"`.
  - A worker whose folder went gets its next one only once an agent place is free there (`PlaceAgainDeps.agentsFull`,
    w10897), folders being made counted; it was made at once before, and stood while the message waited. `early` does not
    switch this. An idle process is also kept while a message just sent to it has no report from its daemon (`keepIdle`):
    a stop then lost the message.
  - **After a lifted hold, a connect or a portal restart (w11604)** every waiting message is asked at once. On 2026-12-26 biscuit's
    hold was lifted and 23 folders were made for 5 places, 2.40 GB of slot caches each: its daemon refused the starts at the limit
    of every project together, and a refused worker is not mid-turn, so its place read as free for the next one. A project's
    portal cannot count the other portal's agents at all. So (`PlaceAgain.noNewLight`): a worker that waits in a folder made for
    this resume takes a place; folders are made one at a time, the next once the daemon took the last start; after a refusal
    none is made until that worker is in (3 minutes at most, renewed by each refusal); and the free disk must hold a folder
    (`lightFolderGB`: 1 GB on Linux and macOS since w11605 (`docs/worker-root.md` §4.4), 3 GB on Windows, where a drive that is
    no Dev Drive still copies the caches in full) above the computer's `disk_warn_gb`. The others stay in the send queue with the reason and no
    folder. A worker whose own folder stands resumes in it and is asked none of this. The queue goes by the priority of the
    worker's work, the oldest message first within one; a bench ticket's holder still goes first. Tests:
    `server/w11604LiftHold.test.ts`, and "a lifted hold" in `server/twoPortals.test.ts` with real daemons on every OS.
- **Not while the daemon is updated (w11250).** A deploy restarts the portal, whose first sweep came seconds after the rollout
  had begun to update lothdesktop's daemon. The daemon restarted minutes later, the check was lost with it, and agent9 was
  "kept: did not answer in 10 minutes" after six deploys in a row on 2026-12-25. The sweep now passes over a computer whose
  rollout status is `updating` (`MachineRollout.updating`, 30 minutes at most) and asks at the first pass after it. A call whose computer lost its
  link while it ran says so when it times out (`its daemon restarted or its link dropped meanwhile`), and that folder is asked
  about again after an hour, not six. Tests: `server/lightFolders.test.ts`, `server/machineRollout.test.ts`.
- **Workers that left a folder id (w6993).** A folder id is reused (the first free one), and the store keeps every worker
  it ever had under that id: lothdesktop/agent2's sweep line on 2026-11-29 named 19. A worker released from an earlier
  folder of the id (`placeReleased`; a worker placed in a folder has it cleared) left it. Its reopened work resumes in a
  new folder (seat(), toLight), never in a folder being deleted or one made after it left (`madeAfter`). `lightSweepLeft`
  (set_app_config, owner-only, read live) decides:
  - `"on"` (unset, since w7077) deletes such a folder. The daemon's unpushed-work refusal still applies. A left worker
    that is live, not stopped, asking, or has a check-in or queued message ahead still holds the folder
    (`leftLightFolder`). The deletes are journalled as `deleting the light agent folder <machine>/<id>: ... or left it
    earlier with work open elsewhere (<ids>; lightSweepLeft "on", w6993)`.
  - `"warn"` keeps the folder and journals, once per folder, `place again: would delete the light agent folder
    <machine>/<id> (lightSweepLeft "warn", w6993): only workers that left it hold it: <ids>`. It is the way back:
    an owner sets it with set_app_config, nobody at the machine. A value the portal does not know reads as `"warn"`.
  - `"off"` keeps the folder with no line.
  - Warn mode ran from 19:05Z to the w7077 merge on 2026-11-29 and journalled no folder at all. In that hour the sweep
    deleted over 20 folders by the rule above it (every worker stopped with its work over): a folder held only by
    workers that left it is rare.

  A released worker resumes in its own folder (`seat`) only while it is the folder it left: never one the sweep is
  deleting (`dropping`), whose files would go with it, and never one made after the worker was released
  (`madeAfter`: the same id reused for another worker). Either way it gets a new folder of its own.

  Tests: `server/lightFolders.test.ts` (w6993) and `server/appConfig.test.ts`.
- **Work saved nowhere else (w10896).** lothsahn: "A folder with work that isn't saved anywhere else should be kept, a worker
  sent to save that work somewhere and get it finished and pushed (or deleted if no longer needed) and then the folder should
  be deleted once that workitem is done." When the sweep's delete of a finished worker's folder is refused for unsaved work,
  the portal files one request by itself (`server/folderSaves.ts`). Nobody files or clears these by hand.
  - *What counts.* With `over` in the delete, the daemon refuses for all that a retire refuses for (`onlyHere`), not only for
    what git sees, except what a finished worker's runs leave: `*.log` files, build output, a checkout a clean-up emptied, and
    commits whose merge into the trunk as it is now changes no file (`git merge-tree`; a squash-merged branch the remote
    deleted). A conflict, a change the trunk took back, or one the branch's own later commit took out again still counts (a
    removal inside a file the branch also changed otherwise is not seen). In doubt it counts.
  - *The mark.* The refusal ends with `[unsaved <mark>]` and a list of files with sizes and commits. The mark
    (`machine/folderState.ts`) is a hash of every file's path, size and time, and of each repository's HEAD, branches, tags,
    stashes, index and worktrees: any change gives another, but for an edit that keeps a file's size and time. It is taken before the check, so what is written meanwhile is not in it. What
    could not be read, a git call that failed, or a remote that did not answer gives no mark, so nothing is filed on a guess; a day after its workers'
    last activity such a folder is a person's to look at. The list names every finding first (stashes, worktrees, an unfinished
    rebase), then 20 files and 20 commits, and how many more.
  - *Is a commit saved (w11250).* A commit is saved when a branch or pull request that `git ls-remote` lists at that moment holds
    it. The clone often cannot tell: below the tip of a branch, in a shallow clone, the history that would show it is missing.
    So GitHub is asked (`machine/onGithub.ts`, through the daemon's `gh`): `commits/<sha>/pulls` for the pull requests a commit is in
    (422: GitHub does not have it), then `compare/<listed tip>...<sha>` for those, for branches named like the clone's own or for
    the same request, and for the default branch. Saved is only `ahead_by` 0 with the commit itself as merge base; that GitHub
    shows a commit proves nothing, since it shows those of deleted branches and forks. A commit on a branch nothing leads to counts as
    unsaved. Remembered is only that one commit is an ancestor of another, and it is used only while a remote lists that other
    one. The daemon keeps the last 2,000 of these in `saved-on-github.txt` in its own folder, which the worker fence closes to workers where it is on, so a folder with many commits gets
    20 further at each check though the daemon restarted in between. At most 20 commits and about 60 calls a check, 150 calls an hour per computer, and none for an hour after GitHub's own limit (5,000 an hour,
    shared by all that login does). When GitHub cannot be asked, the folder stays, the reason says so and there is no mark.
    The clone's own copy of the default branch (`refs/remotes/origin/main`) proves nothing by itself either: it counts once it is
    shown to be part of the branch as listed now. Right before the folder is renamed, the remotes are asked again whether they
    still list every tip that was taken as proof, and the folder's mark is taken again; a change of either refuses the delete.
    These calls take no lease of the shared throttle ([github-throttle.md](github-throttle.md)).
    A commit found saved is not compared with the default branch as well, and a check that has run 5 minutes (`CHECK_MS`) starts on no
    further commit (git is asked about all of them in one call, as one each took minutes on BEAST): the folder stays with that reason, where the portal, which waits 10 minutes, saw only a computer that did not answer.
    A clone and its linked worktrees share their refs, so they are asked about once. In a clone with more than 300 listed tips, which tip
    holds which commit is read from one list of its commits. A bare clone inside the folder is itself a repository nobody checks and keeps it, with that reason.
    ffu's row number scan (`tools/row_numbers.py --prs`) keeps the head of every open pull request at `refs/ffu-numbers/pr/<number>`, and
    those refs stay so that the next scan downloads only what is new (w11492). Such a commit is first compared with that pull request's
    head as listed now: `commits/<sha>/pulls` names none for a closed one. After a rebase no ref holds it, and it is left out as
    downloaded only when all of this is so: a ref of the scan names it; GitHub has it (the `commits/<sha>/pulls` call was no 422,
    remembered as a pair of the commit with itself); and neither it nor a commit below it that the remotes lack is reached by any
    other ref or a HEAD, or stands in the reflog of HEAD or a branch. So a commit made in the folder counts, amended since or not.
    Without a reflog, or when git or GitHub cannot say, it counts as unsaved.
    The rescue of closed workers' clones (`machine/closedCloneRescue.ts`) uses the same rule through `savedScans` (w11496): it pushes only
    HEAD, the branches and the stashes, so a scan's refs kept every clone with any work beside them. It asks once before the push and again
    before the delete. The temp clone clean-up (`server/cleanup.ts` `unpushedWorkWhy`) never held a clone for them while GitHub answered: it takes any ref's commit that GitHub has as saved (`tipVerified`).
    Tests: `server/w11250OnGithub.test.ts`, `server/w11285CleanupGaps.test.ts`, `server/w11496ScannedClones.test.ts`.
  - *What a comparison found is kept (w11527).* Comparing a commit with the default branch downloads files, so a check of hundreds
    of commits ran out of its 5 minutes, and the next one began with the same ones. `machine/comparedWithTrunk.ts` keeps each
    answer for what it was worked out from: the commit, the one commit where it left the default branch, its commits that branch
    lacks, and what the branch holds at each path the commit changed. A check reads these anew from the default branch the remote
    lists at that moment. So the branch may move on elsewhere, and a change it took back, or a forced branch, is compared again
    (but not a deletion whose file came back under another name: no content is at stake).
    "It is in there" is not kept when the branch has a changed file under another name; "it is not" is worked out again after 7 days;
    what git could not tell, and a commit with several merge bases, is never kept. The daemon keeps the last 5,000 in `compared-with-trunk.txt`, beside
    `saved-on-github.txt`. After a change to the comparison itself, change `RULE` there, which voids the older answers.
    A check that ran out of time but compared a commit for the first time says "asked again later", as when GitHub is still to be asked.
    Which of the clone's refs hold a commit GitHub is asked about is read from one list of its commits, not with `for-each-ref --contains`, which took 3 s for each of them in a clone with 3,000 branches.
    Tests: `server/w11527ComparedKept.test.ts`.
  - *What a check downloads (w11250).* Never anything into the clone. To see whether a squash merge has the work, the default branch's
    commits (`--filter=tree:0`) and the few trees and files git then compares go to `objects/tmp_ff-fetch-*`, deleted after
    the look: measured on a shallow clone of ffu, 8 MB in 3 s, where the whole fetch before was hundreds of MB and ran out of time at 60 s.
  - *The request.* `low` priority, agent-only, pinned to that computer, for the person of the request the work came from and
    on their account; it keeps the untrusted mark of an untrusted source. The mark is on the request (`folderSave`), so a
    restart forgets nothing (closed ones are kept 90 days for this): one open request per folder, never a second for the same mark, at most 3 for one folder, one open per
    computer and 3 in all (one on a held or offline computer takes no place). What waits for room, or for a held computer, is asked about again each hour. It starts like any other
    request, within the computer's agent limit, its pause and its hours.
  - *Told instead.* While the request the work came from is open and its worker is on that computer, that worker is told
    (`foldersTold`) and nothing is filed. When its worker is on another computer, a request is filed that only saves the work
    and names the branch for that request.
  - *A worker whose request is gone.* Closed requests leave the ledger after a week, so an older worker's is often not known. The
    request is filed all the same, for the person that worker's own record names (`requestedBy`, `ranFor`, `ranGithubFor`; where they differ a person decides): it lists that
    worker, says to find out first whose each piece is, and counts as untrusted, since whether the lost request was can no longer be told.
  - *Who was there.* Where all that is unsaved is commits made in the folder, the refusal says when (`made <from>-<to>`, ms,
    from the first author date to the last commit date), and only workers that could have been in the folder then count, so one that left before does not make it "several people".
    A file, a stash or a commit older than its clone does not say who made it: then every worker of the folder counts.
    The request says how many workers it left out and counts as untrusted, since one may have committed what an earlier one left.
  - *Held computers.* A hold, a pause or a drain stops work from being placed on a computer, not its daemon's updates and clean-up (lothsahn,
    2026-12-24, w10897: "You can do daemon updates and cleanup on m5. You should just not schedule work"), so the sweep deletes and retires light
    folders there as elsewhere. Unsaved work stays, and the worker that would see to it is sent once the hold is lifted. An offline one is not swept,
    and on a paused one the daemon's own hourly pass still deletes only when the disk is low.
  - *A person decides* where no worker is known, the workers in it worked for several people or one not known, the folder is one a folder request's own worker
    left, or its request closed without clearing it. The folder stays and the dispatcher hears it
    once, also over restarts (`foldersAsked`), with the first three unsaved files or commits.
  - *The worker* only reads the old folder (nothing new is allowed to it: a worker could always read there, and the write fences
    stay) and brings commits over with `git fetch <that folder>` into a clone of its own. It saves first, then decides from
    evidence to finish or to drop, and never puts a token or player data anywhere.
  - *The delete.* Its newest DONE ends with `Folder cleared: <machine>/<folder> <mark>` (only a bare DONE line and
    a Learned line may follow; quoted anywhere else, or left out of a later DONE, it clears nothing). Once the request is closed the sweep asks for
    the delete at once, with that mark as `saved`. The daemon deletes the folder only while its mark is still that one; else it
    checks it as ever. Running programs still refuse. This is the one delete path: a request that is open keeps its folder.
  - `folderSaves` (set_app_config, owner-only, read live): unset or `"on"`; `"warn"` keeps such folders, and all the old check keeps, and says what
    would be filed; `"off"` is the old check and files nothing. A daemon from before this sends no mark, so nothing is filed for it.
  - Not this path: game sandboxes (never deleted; a move saves their work, `orphanSave`) and the temp folders `tmp/ffa-*`,
    which their computer's own clean-up keeps while a clone in them holds work nothing else has.
  - Tests: `server/folderSaves.test.ts`.
- Tests: `server/lightFolders.test.ts` (the store, the refusal, a real daemon and portal, counting, the Capacity line,
  the move on resume, the sweep).

### Placing work

A sandbox whose agent is **between turns** (w475, w509, w643; [orchestrators.md](orchestrators.md), "Agent states": alive
between turns with a running job or a check-in ahead, shown Working, or a queued message, shown Queued or Blocked; the
line says which), or whose stopped agent its
check-in or a queued message will resume, is not free: it does not count among a computer's free sandboxes,
`list_sandboxes` does not mark it FREE, and the dispatcher gives it no new work unless the request is its own. The
exception is a worker that comes back much later: it releases its sandbox (below, "Released sandboxes").
`list_machines` and `list_sandboxes` show each agent's state first (mid-turn, then between turns, then Idle), and
`list_sandboxes` lists each computer's sandboxes by status too: an agent mid-turn first, then one between turns, then Idle, then
none live or unused, the most recent activity first within each.

**A computer that takes no timed runs** (w1861; `Machine.noTimedRuns`, add_machine `no_timed_runs "<why>"`, `""` clears
it; `server/machines.ts` `NO_TIMED_RUNS` makes m5 one by default, with lothsahn's words: "The m5 should not be used for
timing runs because Ben runs stuff on it personally"). Placement never sends timed or exclusive-lock work there (its
Capacity line says "no timed runs"), and a start pinned to it for such work is refused back to the caller. Its daemon writes
`no_timed_runs` {why, elsewhere} into `<root>/daemon/bench.queue/priorities.json` (w5545; `machine/benchLock.ts`
`writeBenchPriorities`), and the game repo's `scripts/bench/bench_queue.py` then refuses every exclusive ticket there,
naming the computers that take them. Builds, editors, coding and tests go there as before (shared tickets).

**A computer that runs no game players** (w4621; `Machine.noPlayers`, add_machine `no_players "<why>"`, `""` clears it;
`server/machines.ts` `NO_PLAYERS` makes m3 one by default, with Ben's hold from w3740: "m3 crashed again. you really need to
stop crashin git", carried since as "no game players and no crash tests on the m3 without Ben's yes"). No built player and
no FFU client runs there; its Unity editor, play mode included, still takes work. Placement folds it into the computer's
no-timed-runs reason (`timedPlacementRefusalOf`), so timed_place, the timing order (w2055) and a pinned timed start skip it,
and a timed leg filed for it (w4584, filed for m3 before the portal knew) moves to the next small computer that takes timed
runs, or times on the big computer it is on when none can (w2048), never back to it (`server/timedAsk.ts` `ownLegTargets`).
No pair-run leg goes there either (`shared/capacity.ts` `unfitWhy`, used by pair placement, the room counts and the WRONG
STATE flag). Its daemon's bench queue is unchanged (it follows `no_timed_runs` alone), so a worker already there may still
time its editor.

The hold also stops a player started by hand (w11617). The portal sends it to the computer's daemon with the work bars
(`MachineManager.benchPrioritiesMsg`; a change arrives with the next minute's push), the daemon writes it in
`bench.queue/priorities.json`, and every worker's guard there reads it (`server/workBarsGuard.ts`). It refuses the shell
commands that start a built player or an FFU client: the player's own binary, `player_slots.py launch` and `acquire`,
`cargo run -p ffu-client`, `ffu` (offscreen too), a script that launches one, and macOS `open` of the game (its path, `-a`, `-b`
or a `steam://` link; `noGpuWork` refuses these too since w11617). The refusal names the hold and its reason. Still allowed:
the Unity editor and its builds, `cargo build` and `cargo test`, headless FFU (`ffu-headless`, `ffu-server`), and stopping a
player that runs. A computer that the main portal and a project's portal share has one such file (`machine/sharedBench.ts`),
so a hold set in either portal stands for the workers of both. It takes both sides' code: a portal from before w11617 does
not send the hold, and a daemon from before it does not enforce it. Not caught: a target the command does not name
(`find ... -exec open {}`) and AppleScript's `activate`.

**A computer's work settings: noBuildWork, noLoadTests, noGpuWork** (w8509; lothsahn, 2026-12-05: "lothLaptop can do
build and test work. It just can't run load tests or stuff on its integrated GPU", then "We should have a no build work
setting per worker, and you should be able to control all 3 settings you just mentioned, so you can adjust load on
machines dynamically as things change. THose settings should be visible to you and changeable to you, like pausing is
visible to you"). Each computer has these three settings and `noNewHeavyWork` (below), each on or off:

- **noBuildWork**: no build or test work at all, only read-only agent work started there by name (the rule below).
- **noGpuWork**: nothing that runs on its GPU. GPU work is game-repo work (a game sandbox and its Unity editor: play
  mode, EditMode or PlayMode tests in an editor), a Unity editor start or restart, Live view, a pair run or any game player,
  a timed or bench run (built players), a player build, and anything that draws or captures a window or a screenshot
  (`shared/capacity.ts` `gpuWorkOf`). FFU work (an ffu-repo request, or agent work with no repo whose words name
  ffu, as w8527 was filed,; a request with a portal repo naming ffu is portal work; one with no repo is read as FFU work, the safe side, since FFBox escalations and follow-ups name real FFU GPU work) counts too when it times or captures the renderer
  (w8539): a frame-time, frame-rate or fps A/B, comparison, probe or drop, comparing or measuring frame times before and
  after, GPU time, a timed run or leg, `timed_place`, an offscreen A/B, a decide_work timed mark, taking or rendering stills
  or an offscreen still, or a window. A clause that rules it out does not count ("don't run a frame-time A/B", "skip the
  timed run", "... is not needed", "... is a separate request", "... was done already"), nor does a newer "not timed work"
  note or decide_work timed false (for timing only: stills and renders stay GPU work). A bare
  "A/B" (an sccache build A/B), "perf fix", "profiling" or "frame-rate independent" is CPU work, and a CPU benchmark of
  FFU code is a load test (noLoadTests). CPU work still goes there: npm, cargo and other CPU builds and tests, FFU work in an ffu
  slot, headless agent work and reading.
- **noLoadTests**: no load test: work whose title, brief, notes or start prompt name a stress, soak, saturation, burn-in
  or torture test or run, a load test (not a save or scene load's test), CPU saturation, a full-core run, a busy loop or
  a CPU hog, other than to rule one out ("avoid load tests", "no stress tests") (`loadWorkOf`). Ordinary builds and tests
  still go there, and so do timed runs: a timed run times one game player, which is GPU work (noGpuWork), not a load test,
  so BEAST keeps its timed runs.
  On the computer itself the worker's shell guard (`server/workBarsGuard.ts`, w9771, w10789) refuses a game or FFU client
  launched uncapped or for frame timing (`--vsync off`, `--frame-cap off`, `--seconds N`), `cargo bench` and load tools,
  for every provider's shell tool and through scripts, PowerShell variables and Start-Process. It reads the worker's own
  script however it is called (w11053: after `cd /tmp`, `./go.sh`, `. go.sh`, `cat go.sh | bash`, a copy, `cmd /c`,
  `pwsh -File`). A run held to a rate (`--vsync off --frame-cap 60`, or a lower cap) and a self-paced clip
  (`--connect <addr> --clip out.mp4 --seconds <n>`) are no load test. A script it cannot read is refused only when the
  command gives it a client or flags only the client has, and so is a command too long to check (split it). Tests: `server/w10789StartProcessGuard.test.ts`,
  `server/w11053ScriptCallForms.test.ts`.
  An owner's own yes can let one request past this setting on one computer: "An owner's yes for one load test" below.

Defaults hold where nothing is set (`shared/workSettings.ts` `WORK_SETTING_DEFAULTS`, so no hand step is needed after a
deploy): LothLaptop has noLoadTests and noGpuWork on (its integrated GPU; it overheated under load, w8413), BEAST has
noLoadTests on (lothsahn: "Avoid load tests on beast as it has a failing CPU"). No computer has noBuildWork by default.
On LothLaptop both defaults have been turned off with `machine_settings` since 2026-12-19 (w9857; lothsahn: "Leave it off;
dedicated-GPU load tests are fine there"): timed runs and load tests may go there on its dedicated GPU, never its integrated
one. BEAST still takes no load tests.

**noNewHeavyWork** (w11267) keeps new heavy work off a computer while light agents still start there. Heavy work is what the
settings above call build and test work, GPU work or a load test (`shared/capacity.ts` `heavyWorkOf`): an FFU checkout, a game
sandbox or editor, a pair run, timed work, a player build, a window. A request with no mark needs a game sandbox, so it is
heavy. Work that builds nothing is let in by its mark, never by its words (w11636): a disk clean-up of that computer
(`disk_cleanup`, w3328), whose words are not read since they name what it deletes, and agent work marked `decide_work
ffu_build: false`, whatever its repo. A clean-up that is also marked as a build (needs a game sandbox, `ffu_build: true`, a pair run, timed,
a window) is still refused, and neither mark gives a worker a build slot there. It replaces a note on a request: on 2026-12-24 a note asking for this (w11226) was ignored by automatic placement,
which reads no notes. While it is on:
- Automatic placement, `start_agent`, `message_agent` with a request the worker is not on, moves, pair legs, pins and timed
  runs pass the computer over or refuse, naming the setting and its reason. Urgent work waits too when it fits nowhere else.
- The dashboard's own start is refused there too, except in a light agent folder: it names no request, so it counts as heavy.
- A worker mid-turn there goes on, keeps its editor and is still told things. A stopped worker that still has its sandbox
  resumes in it, since work it has not pushed may be there; one on heavy work that gave its sandbox up resumes on another
  computer, and so does a start that had not begun when it went on. One that is pinned there, or is a timed leg, waits until
  it is off. A new session for its request (`session: "new"`) is a new start, so it is refused. A timed run still queued for
  the computer fails and says to call `timed_run` again, as with the other settings.
- It holds this portal's own project only. Every project's portal has its own machine records, and `benchPrioritiesMsg` leaves
  it (and a timed-run refusal it causes) out of what the daemon hears, whose file the daemons of other projects read too. To
  cover two projects, set it in each portal. CI runners are not touched (`ci_runners`).
- Only a person with the owner role sets or lifts it (`Agents.heavyWorkRight`): through their own orchestrator, or by the
  dispatcher with `work_id`, an open request an owner asked for; the entry records both. The machine record names no owner of its own.
- No new build slot is handed out there. What happens to the workers waiting asleep in the computer's ffu slot line depends on
  when the setting ends (w11596, `linePauseEnd` in `shared/workSettings.ts`):
  - **It has an end** (`until` or `until_request`): the line is kept. Nobody in it is woken, `blocked_on` with `ffu_slot` still
    joins it, and slots go out in the same order when the setting ends. Each waiting request says "paused: no new slot is
    handed out on m5 until ..." with the end, after its worker's own words. A waiter that another computer with a free slot
    may take is offered to the dispatcher at once (`ffuMoveOffers`), not after 20 minutes in line.
  - **It keeps the line for a day at most**, counted from when it was set, so nobody waits for days unseen. An `until` past that
    day, with no `until_request`, releases the waiters at once; a setting still on after the day, for example because its request
    is still open, releases them then. An entry with no end releases them at once too.
  - **Released** means the portal wakes the worker and tells it why and how to go on: push the branch and let CI build and test
    it, or push and ask for another computer. `blocked_on` with `ffu_slot` is then refused the same way.
  - The time a line is paused does not count toward the day after which a slot wait is shown as stuck; two days of waiting in
    all does. The setting, the waits and the daemon's line are all on disk, so a portal restart changes none of it. On a
    computer two projects share, only the project that set it waits: its sleepers keep their places and hold no slot back
    from the other project's workers.
  The daemon hears which of this portal's workers are barred (`heavyBar` in
  `bench_priorities`, kept in `<root>/no-new-heavy-work.<project>.json`, `machine/heavyBar.ts`), so `ffu-slot take` and a Unity
  batch run are refused a **new** slot with the same words, and the `unity` and `live_view` tools start no new editor. A slot a
  worker holds stays its own, an editor that is up may be restarted, a worker whose editor or run holds a Unity slot may take more, and a session no portal named is refused nothing. An older daemon ignores the field and goes on handing out slots.
  A file the portal has not refreshed for a day bars nobody. A worker that needs another computer says so in its report; the dispatcher
  moves it (`stop_agent move_to`).
- It ends by itself (`server/heavyWork.ts`): at `until`, or when `until_request` closes, whichever is first. One of them is
  needed to switch it on; the dispatcher's default is its `work_id`. A request merged into another counts until that one closes. One that
  is reopened does not put the setting back: set it again. The end is read from the record and the ledger at each use, so a
  portal restart changes nothing; each minute the ended entry is taken off and queued work is looked at again. `off` and
  `default` lift it at once. An entry set before this (w11267 part two) has no end and holds until it is lifted.
- An owner can let one request's heavy work onto the computer, urgent work that fits nowhere else for example: "An owner's yes"
  below, with `heavy_work_yes` and the question "May w123 run its heavy work on m5?". It covers that request's placement and
  its worker's build slots there until it closes. Pins, pair legs and timed runs still go elsewhere.
- The computer's row and page on the dashboard say it with the reason, who set it and its end; a held request names it in why it waits.
- It is off everywhere by default.

On: `machine_settings {machine: "m5", setting: "noNewHeavyWork", value: "on", why: "...", work_id: "w11226"}`, with
`until: "2026-12-25T15:00:00Z"` or `until_request: "w11226"` for another end. Tests: `server/w11267NoNewHeavyWork.test.ts`,
`server/w11267HeavyWorkEnds.test.ts`, `server/w11596HeavyPauseLine.test.ts`.

The dispatcher and a person's orchestrator change them at runtime with **`machine_settings`** (machine, setting, value
`on`, `off` or `default`, why): an entry is kept on the machine record (`Machine.workSettings`, saved with the store's
state like a drain, so it survives portal restarts), wins over the default (an `off` entry turns a default off),
`default` removes it, and each change is logged in the journal as `[machines] <id> <setting> <value> by <who>: <why>
(was ..., now ...; w8509)`. A change steers new work from the next placement on: no running worker is ended or moved by
it (a worker there resumes elsewhere only when its own work is barred, as below). `machine_settings` with only a machine
reads them back, and `list_machines` shows a `work settings` line for every computer: each setting on or off, and who set
it, when and why, or `(default: ...)`.

`add_machine` with `steady_ffu: true` keeps one FFU build and its agent going on a small computer (w11648; docs/ffu-sandboxes.md,
"A computer that always builds"). Off everywhere until it is set, on each portal's record. It also trims old build output of
released slots, or all of it while FFU work waits for room, when the disk is short; `machines.cleanup.steadySlotTrim` `off` stops that part alone.

The same tool sets how many ffu build slots a computer has: setting `ffuBuildSlots`, value 1 to 4 or `default` (4), kept as
`Machine.ffuSlotCount` (w10899; [ffu-sandboxes.md](ffu-sandboxes.md), "How many slots a computer has is a live setting").
And it sets the memory marks between which workers' builds wait beside a CI job (w10898; [unity-lifecycle.md](unity-lifecycle.md)):
setting `ciMemoryGB`, value `<pause below>/<go on at>` in GB available, such as `8/12`, or `off` or `default` (8/12 on biscuit,
off elsewhere). The first is at least 6 and the gap at least 2. It is kept as `Machine.ciMemory` and sent to the daemon as
`ci_memory` when it changes and at every connect. The daemon uses it from its next look, keeps it in
`<worker root>/ci-memory.json` for a restart, and reports the marks it uses in its stats, which the read-back shows.

**An owner's yes for one load test** (w11163; for noNewHeavyWork the same with `heavy_work_yes` and "heavy work", w11267). Where a computer has noLoadTests on, an owner can still let one request's
load test be placed there. They say so in their own words in their orchestrator's chat, by answering a card or by writing a
message that names the request, the computer and the load test. Their orchestrator then calls **`update_work`** with
`id`, `load_test_yes: "<computer>"` and `words` (their words, verbatim), and nothing else in that call. The portal looks
the words up in the messages that owner sent (`server/loadTestYes.ts`) and refuses them when they are not there. It also
refuses words older than 72 hours, words about another request or computer, and a yes that a later message of theirs speaks
against. The whole message must be a yes and nothing more: only a few sentence shapes pass (`BARE_YES` and
`WHOLE_YES`), so a condition, a refusal or another subject in it refuses it. A bare "yes" counts only when what they answered holds one question and that one asks
to let the load test run there ("May w123 (what it is) run its load test on beast?"). A card's question, a quoted message, a note, a brief, a report, the dispatcher and
a worker never count, nor does a message that came through a person's own agent (`[via ...]`): an agent may have written it.
A dictated message counts. The computer must be connected to the portal by that name and have noLoadTests on.
- It covers that request on that computer only, for every placement, message and resume, until the request closes. It ends
  then, or when their orchestrator takes it back with `load_test_yes: false`; a no of theirs after it is recorded does not end
  it by itself. A reopened request needs a new yes, in words written after the reopening.
- It is kept on the request (`Work.loadTestYes`: who, when, their words) and shown by `read_work` and `list_work`. Recording
  it and every use of it are logged on the request, a use as `let onto <computer> (noLoadTests on) by <owner>'s own yes of ...`.
- It lifts noLoadTests for placement only. noBuildWork and noGpuWork still hold, the setting stays on for all other work, and
  the shell guard on the computer still refuses to launch a load test, for this request's worker too.
- A refused placement says how a yes is recorded (`LOAD_TEST_YES_HOW`). When an owner answers a `noLoadTests` `[needs you]` question about one request and one computer (such as `"Allow on BEAST"` on a card), the portal looks across all of that owner's chats (project and portal) and records `loadTestYes` for that exact request and computer (w11335). Briefs that forbid load tests (`"load-test nothing"`, `"no load tests"`, `"never run a load test"`) pass placement; unclear, double-negated, or mixed ban+request briefs stay refused. Tests: `server/w11163LoadTestYes.test.ts`, `server/w11335NoLoadTestsNegation.test.ts`.

Where they apply (`barredWorkOf` checks noBuildWork, then noGpuWork, then noLoadTests; `kindBarOf` for a kind of work):
game room (`busyReasons`: noBuildWork or noGpuWork), `unfitWhy` (the capacity lines and room fit), timed placement and the
timed run queue (noBuildWork, noGpuWork), a pinned start, a pair leg, a `message_agent`, `decide_work` pin, link or queue, the
`unity` and `live_view` tools (noBuildWork or noGpuWork), a worker's move or resume there (`PlaceAgain.answer`,
`moveWorker`, the room and away moves' targets and `startMoved`, which a lost worker's restart uses too), the w7581 ffu
move offer's targets (`server/ffuMove.ts` `barOf`, w8539: lothlaptop was offered for w8527, a frame-time A/B), `machinePinOf`
and the exclusion audit. A worker that starts on a computer with noGpuWork or noLoadTests is
told so in its first words. Only noBuildWork takes a computer out of `pickComputer` and `roomNow` for agent work; the ffu kind
and ffu slots are barred by noBuildWork only, and FFU work that renders by noGpuWork as above. CI runners are their own setting, `ci_runners` (w9551, "Scaling CI runners" below). Tests: `server/w8509WorkSettings.test.ts`.

**A computer that takes no build or test work** (w8420; since w8509 its noBuildWork setting, set with `machine_settings`;
no computer has it by default. Until w8509 it was `server/machines.ts` `NO_BUILD_WORK` in code, with lothlaptop and
lothsahn's rule of that day: "LothLaptop takes no build or test work. It shuts off (overheats) when our work runs on it";
lothsahn lifted it on 2026-12-05 for noLoadTests and noGpuWork above). Only read-only agent work goes there: an agent slot that reads,
with no build, no test and no timing. Game-repo work never has room there (`busyReasons`, so no game placement, room
move, away move or `moveWorker` names it); FFU work passes it over in `pickComputer` and its room fit never shows an ffu
slot to take; no ffu move offer names it (`server/ffuMove.ts`); timed work skips it through `timedPlacementRefusalOf`
and `machines.noTimedRuns` (timed_place, timed_run's small worker, the capacity line's "Next timed work"); `unfitWhy`
keeps timed, pair, player-build, Live view and window work off it (`shared/capacity.ts` `buildWorkOf`); a start pinned
there for any of that is refused back to the caller, and so are a pair run's leg there (pinned or not) and a `message_agent`
or a `decide_work` link that gives a worker there a request of that kind; a refused start saves no pin. Placement never
picks it for any work (`pickComputer`: agent work too; its line counts the computers left out and names none), since most agent work
runs a repo's tests and a resume move, an away move or a lost worker's restart cannot tell read-only work; `moveWorker`
moves nothing there. Read-only agent work goes there only when it is started there by name (start_agent with machine
"lothlaptop"; any computer with the setting), and a worker that starts there is told in its first words to work only by reading (`machineSandboxBrief`).
The ffu move pass still reads its slot report, so a worker waiting there for a slot is offered a move off it. Room now
(`roomNow`: the ledger's room ping, a queue refusal, the "queued while room" flag) never offers it either, held or reserved alike, and
`ffu_runner_adopt` refuses it. A worker there starts no Unity editor and no Live view (the `unity` and `live_view` tools
answer "Refused"), an extra agent with no request is refused there (nothing shows its work reads only), `decide_work
queue` refuses needs that name only it for build work, and the exclusion audit (`exclusionReason`) counts it as a
capability reason, so enforcing exclusions never adds it back to a request's needs. The portal cannot tell a test run from reading in a brief (`buildWorkOf` sees game, FFU,
pair, timed, Live view, build and window needs), so for work started there by name the guard is the brief's first line. The timed run queue
never targets it, play-only or not (`server/timedRuns.ts` `targets()`). The machine id is read in any case. Its CI runners are the daemon's (`machine/noCiRunners.ts`
`NO_CI_RUNNERS`, w8413). Lifting it is `machine_settings` with `noBuildWork` `off` or `default`. A worker already there with build or test work (game work, or agent work that is FFU, a pair run, a timed leg or window work: `buildWorkOf`) is neither resumed nor placed again there: `PlaceAgain.answer` gives its message a wait for room ("no sandbox on lothlaptop for FFU work: ..."), so the room move takes it to another computer; a worker whose open requests only read resumes there. An urgent resume there frees nobody's sandbox there, and a worker in a light folder there (no branch known) is moved rather than kept for its branch. A pin of build work to it (`decide_work pin`, or a request's constraints) is refused or dropped (`machinePinOf`); read-only work may be pinned there. A timed run queued for it before the rule fails at dispatch with a note, and is never sent.

**Where a timed leg runs: the worker asks first** (w1969; lothsahn, 2026-10-24: "Why are these on the big machines and not
scheduled for m3 or even biscuit? The scheduler should favor running exclusive locks on machines with a small number of
slots", then "Maybe every time a worker needs an exclusive lock it should ask the dispatcher?"). An exclusive bench turn idles
every other slot of its computer. w1872 ranks timed work smallest first, but only where a request starts, from its words, and
the timed leg then runs in whatever sandbox the code work got: at 02:2xZ on 2026-10-24 w1908 held BEAST's exclusive ticket
and w1891 waited behind it there, and w1789 waited on LothDesktop behind shared builds (the ledger, measured).

- **The signal** (research, w1969): the request's words (`needsTimed`, w1628) catch timing work only when its brief says so
  (measured with `needsTimed` on 2026-10-24: false for w1908, "fix the slow open and per-frame cost", brief and note
  included, and for w1891's title, "Just Play perf: ...", both of which hold timed legs), and they move the whole request, whose turns are
  mostly code work, to a small computer for a leg of minutes. The moment a worker takes an exclusive ticket is the one signal
  that is always true, so it is where the decision is made. Placement from words stays as w1872 left it; the ask is the
  check that always applies.
- **At most 30 minutes** (w11514): `timed_place` takes `minutes` and refuses a leg over 30, one exclusive turn; a leg whose line names
  a longer time without `minutes` ("61 min ffu GTT memory soak", told "here" on 2026-12-24) is asked for the number.
- **The ask**: before an exclusive timing ticket on a big computer, a worker calls `timed_place` (what, brief, platform,
  same_machine, via; `server/timedAsk.ts` `decideTimedPlace`). It answers **here** for a small computer (at most
  `SMALL_TIMED_MAX_AGENTS`, 4, agent slots: a judgment, since a turn there idles at most 3 others while BEAST's idles 5 and
  LothDesktop's 9), for a reason the numbers must come from here (`same_machine`: a side of the A/B already ran here), for
  the urgent release lane and the nightly, or when no small computer on the leg's OS is online. Otherwise **elsewhere**: the
  small computers that take timed runs (never m5, w1861), those with room first, then by agent slots, editor limit and live
  agents. A small computer never asks: it would always hear "here", and every call costs a model turn.
- **The hand-off**: elsewhere files the leg as its own request, "Timed leg for wNNN: ...", Queued for those small computers
  (`Orchestrators.fileTimedLeg`, modelled on w1945's `request_pair`): a new worker there builds and times both sides of the
  comparison on that one computer (any OS) and reports "For wNNN:", and the asking request is Blocked on that report, so its
  sandbox goes to other work meanwhile. **One open leg per worker and measurement, not per request** (w2900): a request
  fanned out to parallel workers (w2895's rows) gets a leg for each worker that asks, and the same worker asking for a
  different brief, platform (`windows`/`mac`) or pinned computer (`machine`) gets another. Only a true repeat folds into
  the open leg ("you wait on it, and nothing new was filed"): the same worker, the same brief (whitespace and case
  ignored, `timedLeg.ask`), the same platform, and no other pin (a pin asked again still pins a Queued leg that has none,
  w2521). Each worker is Blocked on its own leg's report (its own gate, w2153). Before w2900 every ask on the request
  folded into its first open leg: row D's Windows edit-loop timing on BEAST went into w2897, row E's m3-only Metal leg,
  which never carried row D's brief (`Orchestrators.fileTimedLeg`, `sameTimedAsk`). With `via: "timed_run"` and a play-only computer up
  (w1946), a Windows player A/B goes there by `timed_run` instead, built where the worker is.
- **The wait bound, and the fall-back to a big computer** (w2048; lothsahn, 2026-10-24: "sometimes machines go offline. We
  should still allow timed runs on larger machines if there are no other machines available to take them"). A leg Queued
  on small computers waits there while any of them can take it, busy or not. A small computer cannot when it is held or
  avoided, has no game sandbox, or is offline for longer than the wait (`timedAsk.ts` `smallTimedStates`); a shorter drop is
  a blip and still counts. Once none of the leg's small computers can, `Orchestrators.timedLegBound` (each blocker-watch
  pass) widens its needs to every computer that takes timed runs (big ones included, never m5), stamps "BIG-COMPUTER
  FALLBACK (w2048)" with which small computers were unavailable and why in the leg's log and in the asking request's, and
  tells the dispatcher. The same test runs at the ask: with no small computer able, a worker on BEAST or LothDesktop hears
  **here**, with the same reason, and the log line says "here on a big computer (w2048 fallback: ...)". A widened leg's
  worker hears **here** wherever it is started. Before w2048 a leg widened after `TIMED_LEG_WAIT_MS` (60 minutes) even
  when its small computer was only busy.
- **A timed leg's own worker never files a leg** (w2610, asked by Ben). On 2026-10-30 w2607 (the timed leg of w2597, the
  5-arm Ship Assembler benchmark) waited for m3; w2544 dropped that wait at 17:18 (m3 away past the grace) and the
  dispatcher started its worker on BEAST, but the drop left `timedLeg.widened` unset, so `timed_place` treated the leg's
  own worker like any worker on a big computer, refused BEAST and filed w2608, a leg of the leg, and blocked w2607 on it;
  merged back, the next call filed w2609. The rule now, one for the ask, the room flag and the dispatcher: **a w2544 drop of
  a timed leg's wait is a widening** (`agents.ts` `unpinAwayNeeds` stamps `widened`; `orchestrators.ts` `ownTimedLegOf`
  also reads `awayMove` for a leg dropped before this), so its worker hears **here** on any computer that takes timed runs,
  the same computers `flagQueuedWithRoom` counts as room once the needs are gone. A leg that is not widened hears **here**
  on one of its `small` computers, else **not here**: FF Factory moves it (`misplacedTimedLeg`, w11876 below) and no leg is
  filed; `fileTimedLeg` refuses a timed leg outright. When a narrowing (`timedLegBound`) sets the needs again it deletes
  `widened`, and both sides agree on the small computers again. Two gates went with it (`shared/blockers.ts`): a block on a
  request merged into the blocked request itself is refused (`blockerProblem`) and, set before, cleared at the merge
  (`Orchestrators.dropSelfGates`, and `blockerVerdict` on the next pass); and a parent Blocked on its timed leg's report
  wakes when the leg is Blocked only if the leg waits on the parent itself (a commit or an answer), never on its own copy,
  a time, CI or a person: w2597 was resumed three times with "w2607, its timed leg, is itself Blocked" and blocked again
  each time. Tests: `w2544AwayMachines.test.ts` "w2610: ...", `blockers.test.ts` "w2377/w2610" and "w2610".
- **A timed leg starts only where its guard lets it time, and a refused one goes back in the queue** (w11876). Final
  Factory's w100528, filed for lothlaptop, was started on lothdesktop, built both sides there, was refused by that
  computer's guard, and its report "blocked on FF Factory guard (w1969/w2610) refusing ..." was read as a wait on a portal
  deploy (w2457), which no deploy clears. Three rules:
  - **The queue keeps its computer.** Under `placement.exclusions: enforce` the exclusion audit (w6754) saw no live reason
    for the big computers a leg's needs left out and added them (measured on w11646, 2026-12-27 04:44Z: biscuit and
    lothdesktop, in the second it was filed for a busy lothlaptop). A leg filed for named small computers and not widened
    now is that reason (`exclusionReason`, kind `subject`).
  - **One rule starts it and guards it.** `legStartProblem` (`server/timedAsk.ts`) asks `decideTimedPlace`, the guard's
    own rule, before a worker starts (the dispatcher's start_agent and message_agent, auto-dispatch, a move). Full or busy
    small computer: the leg waits Queued for it. The fallbacks stay, and the guard allows each: a widened leg (w2048,
    w2544) anywhere that takes timed runs, and an idle computer of any class (w2055). `timedLeg.placed` records a worker
    started on a computer the leg was not filed for, so work that lands there later does not turn its guard to "not here".
  - **A refusal requeues it.** timed_place's "not here", or a report that names the refusal (`timedRefusalIn`,
    `shared/workState.ts`), sets `timedLeg.misplaced`; once that worker's turn has ended, the next ledger pass stops it,
    frees its sandbox and sets the leg Queued for its own computers (`requeueMisplacedLeg`, `requeuedTimedLeg`). It is
    never a deploy gate. A leg that waits on a real FF Factory change still is one (w2457).
  - Tests: `server/w11876TimedLegOwnComputer.test.ts`.
- **Size classes, and the timing order with pre-emption** (w2055; lothsahn, 2026-10-24: "Small:1 slot, medium:2-3 slots.
  Large:4-6 slots. Xlarge:7+"; "If timing runs arrive and small machines (single slot) are working on non timing work, the
  dispatcher should pre-empt their existing work and move it to make space for the timing work if it's possible for the
  existing worker to push their work and swap to a new machine"; "Timing should prefer small, then medium, etc. if machines
  are all busy, queue timing runs up on small machines and make them wait vs scheduling them on shared boxes, unless high or
  urgent priority"; "If all small machines are offline, don't wait for them to come online"; "By free machine you mean
  idle... Doing no other work"). A computer's class comes from its agent slots (`placement.ts` `sizeClass`), never its
  name, and the logs and the Capacity timed line show it ("biscuit (large, 4 agent slots)"). Small and medium computers
  time where they are (`timedAsk.ts` `isSmallTimed`); biscuit (4 slots) is large now and asks `timed_place` like BEAST.
  Each blocker-watch pass, `Orchestrators.timedLegBound` asks `timedLegPlace.ts` `timedLegStep` for every Queued timed leg:
  1. **an idle computer** (`notIdle`: online, no agent live, no Unity process in use but editors left open in sandboxes no
     worker holds, no bench lock or timed wait, no released worker coming back, no leg held for it; an empty slot on a busy
     computer is not idle), small first, then medium, large, xlarge: FF Factory starts the leg there itself
     (`Agents.startTimedLeg`, "timed leg (w2055): wNNN started on M/S");
  2. else **pre-emption** on a computer of the base class (the smallest class with a computer up; a computer offline for
     less than the 5-minute blip window, `timing.unavailableIdleMinutes`, still counts): when every worker holding a sandbox
     there can move (`Agents.preemptVerdict`), each is moved by w2046's `moveForRoom` (stopped between turns, its sandbox
     released at once, a fresh session for its request on the computer `moveDecision` picks, told "[moved, w2055]"), or only
     released when it serves no open request; then the leg starts in the freed sandbox ("timed preempt (w2055): worker X on
     M/S (wNNN) moved to T so timed leg wNNN can start on M");
  3. else a **high or urgent** leg widens at once to every computer that takes timed runs (w2048's fallback, never m5); a
     **normal or low** one waits Queued on the base class's computers, never on a busy shared one. With every small computer
     offline the base class is medium (then large...), at once, and each pass re-checks, so a small one coming back is the
     base again and a widening is undone.
  **Movable** ("possible", `preemptVerdict`): a worker between turns (never mid-turn, no permission waiting, not starting),
  not being moved already, serving no timed leg or pair run and not the release lane or nightly, no Live view, no bench lock
  from its sandbox, a known git state with no uncommitted or untracked file, nothing running for it (a game player, a
  Unity batch slot held or waited for, a check-in with its editor up: a build, import or test may be in flight), and
  `moveDecision` must answer move: not pinned to that computer, its branch tracking its own remote branch with nothing
  unpushed, and another computer with a free sandbox. Out of scope: `timed_run` (daemon player A/Bs) and a whole timed
  request's placement (`timedRank`, w1872) are unchanged; `SMALL_TIMED_MAX_AGENTS` (4) still picks timed_run's computers.
- **The timing order binds at a start and while a leg waits** (w2168; lothsahn, 2026-10-25: "Please file a fix to understand
  and fix why this got placed as ordinary work, as BEAST was about to start doing exclusive runs which really lowers our
  ability to develop"). Two gaps, from the journal of 2026-10-25: w2163 started on a busy lothdesktop/slot3 at 18:43Z while
  LothLaptop sat idle, because start_agent only noted "Next timed work"; w2157 started on BEAST at 17:55Z correctly
  (LothLaptop was offline from 05:50:51Z to 18:33:40Z), but after LothLaptop came back its worker kept waiting on BEAST for
  an exclusive ticket and nothing looked again. Now:
  1. `start_agent` (not `extra_agent`) and `stop_agent` `move_to` refuse timed work (a request `needsTimed` marks, or a timed
     leg) on a computer that is not idle or is bigger while an eligible computer is idle, naming the first idle one
     (`Agents.timedOrderProblem`, `timedLegPlace.ts` `timedStartProblem`). A request a person pinned (`queuedFor.needs`
     naming that computer) goes where it was pinned. Resumes were already placed by `moveDecision` with `first: timed`.
  2. Each blocker-watch pass, `timedLegBound` also looks at every started timed leg (`Agents.timedLegRelocateFor`): one
     worker, its exclusive ticket waiting in the bench queue (`bench.waiters` or `nextExclusive`), holding no ticket, between
     turns, no bench lock from its sandbox, on a large or xlarge computer while a small or medium one is idle
     (`timedRelocateStep`). It is stopped, its sandbox released, the leg Queued for that computer and started there
     ("timed relocate (w2168): ..."; the leg's log "ledger: MOVED to M by FF Factory (w2168)"). The dropped ticket's
     process ends when the leftovers sweep ends the stopped session's processes.
  `placement.prefer` plays no part in timed placement (`timedEligible` reads hold and avoid only): LothLaptop is left out of
  prefer on purpose and is still first for timed work. Tests: `server/w2168TimedPlacement.test.ts`, and the w2168 test in
  `server/orchestrators*.test.ts`.
- **Timed requests move too, a fallback "here" expires, and an idle small computer is kept for timed work** (w2277;
  lothsahn, 2026-10-26: "Why are we doing timed runs on beast when LothLaptop is idle?"). From the journal of 2026-10-26:
  w2257 heard timed_place "here" on BEAST at 06:27Z as w2048's fallback (LothLaptop was paused from its tray), and that
  answer held 12 h. w2265 was placed on BEAST at 07:21Z, marked timed, while w2222 still held LothLaptop. LothLaptop was
  free from 07:23Z. At 07:27Z w2257 took exclusive ticket t00001948 on BEAST on its old answer, while w2265 waited there
  for shared ticket t00001949. At 07:28Z the dispatcher put w2228's pair leg on the idle LothLaptop. w2168's step 2 above
  looked only at timed legs waiting for an exclusive ticket, so it moved neither. Now:
  1. `timedLegRelocateFor` also takes a started request `needsTimed` marks (not only `timedLeg`), waiting for a ticket of
     either mode. Such a request moves the way `stop_agent` `move_to` moves a worker (`moveWorker`, w1600): stopped
     between turns, its work saved on its branch, Queued for the small computer ("timed relocate (w2277): ..."; its log
     "ledger: MOVED to M by FF Factory (w2277)"). A leg still moves as in w2168.
  2. timed_place stores a fallback "here" with `fallback: true` (`TimedVerdict`). On each blocker-watch pass,
     `Agents.withdrawStaleTimedHere` withdraws that answer once a small or medium computer that takes timed runs is idle,
     unless the worker's exclusive ticket is already running there. The machine guard (`checkTimedAsk`) then refuses its
     next exclusive ticket until it asks timed_place again, and the new answer names the idle computer ("timed ask (w2277):
     withdrew ...").
  3. `timedOrderProblem` refuses a start or move of work that is not timed onto an idle small or medium computer while
     timed work waits for that computer (`Agents.timedClaimOn`): a timed request Queued for it, a started one
     `timedLegRelocateFor` would move there, or a fallback "here" it would withdraw.
  4. An unpause from the tray kicks the blocker watch at once, so the steps above look straight away, not up to 60 s later.
  5. `TIMED_WORDS` (`shared/capacity.ts`) also matches profiling, p95/p99 frames, and FPS drops or before/after.
  Tests: the w2277 test in `server/orchestrators*.test.ts`.
- **How long "offline" is waited for** (w2048, `unavailableWait`; lothsahn: "If the fleet is idle it should wait far less
  than if the fleet is busy"). The load is the agents mid-turn plus the requests Queued, over the online computers' agent
  slots (`fleetLoad`). At 50% load or less the wait is 5 minutes, at 100% or more 60 minutes, and between the two it grows
  in a straight line. Config `timing.unavailableIdleMinutes` and `timing.unavailableBusyMinutes` set the two ends. The
  numbers come from the journal for 2026-10-17..24. A daemon's drops were blips of 1 to 30 s (deploys and link flaps:
  dozens on lothlaptop and biscuit at 12:02..13:49Z on 2026-10-24). A daemon reconnects by itself within about a minute
  (`redeployDue` waits 2 minutes before it redeploys). The real outages lasted hours: m3 was offline from 06:50Z to past
  13:43Z. So 5 minutes clears every blip seen, and an idle fleet loses nothing to a fresh baseline. 60 minutes is two
  full bench turns: a re-run on a busy fleet takes an exclusive turn that idles a big computer's other slots (5 on BEAST,
  9 on LothDesktop) while queued work waits. The load measure counts both what runs and what waits: at 12:17Z there were
  10 requests Queued on about 25 slots (busy), and at 13:25Z 1 Queued with free slots (idle).
- **Numbers never cross computers** (w2048; lothsahn: "Timings can't be compared across machines at all. Every machine has
  wildly different performance"). A fall-back worker is told to run every side on its computer, to re-measure there any
  baseline from another, and to name the computer in its report (`bigFallbackRules`). A `timed_run` with no `machine`
  goes to the computer the same request's last run used, when that one can take it. A run Queued for a computer that stays
  unavailable past the same wait moves to another (`TimedRuns.retarget`; lothsahn: "rerun the baseline if a machine is
  offline or unavailable too long"). Its order holds every build, so the baseline is played again there, and its worker is
  told that the numbers left behind do not compare. When no other computer can take it, the worker is told once to time it
  itself through `timed_place`. Every result names the one computer all its numbers come from.
- **A leg pinned to one computer runs there or waits there** (w2521; lothsahn, 2026-10-29: "the placement queues it on
  that machine only. It never falls back to an idle or big computer, and it says plainly that it is waiting on that
  machine"). Work that must run on one named computer for a hardware reason (LothLaptop's G-SYNC panel, its GPU) carries a
  pin (`server/machinePin.ts` `machinePinOf`): the request's `machinePin`, set by `timed_place`'s `machine` argument on the
  leg it files, or its constraints' own words ("must run on X", "only on X", "X only", "needs X's ...", naming exactly one
  known computer). A pin wins over every other rule: `decideTimedPlace` answers **here** only on the pinned computer and
  otherwise **elsewhere**, Queued for it alone, saying whether it is busy, free or offline (before w2055's idle rule and
  `same_machine`); `pinnedLegStep` (`server/timedLegPlace.ts`) starts or pre-empts on it alone and never widens; the w2046
  room move (`moveFacts`) and the w2168 relocation keep it there; `start_agent` and the decide_work queue action refuse any
  other computer, and a queue with no machines is Queued for the pin. `same_machine` means **this** computer: a leg for
  another named computer is `machine`. Three misses before it (2026-10-28/29): w2501's worker on BEAST heard "here" from
  the idle rule with "needs LothLaptop's G-SYNC panel" in its what; w2499 ("Must run on LothLaptop ...; no other
  machine" in its constraints) was moved to m3 by the room move, which read only `queuedFor.needs`; w2448's worker on
  biscuit put "Must run on LothLaptop" in `same_machine` and heard "here". Tests: `w2521MachinePin.test.ts` and the w2521
  case in `orchestrators*.test.ts`.
- **A pinned leg always gets its turn** (w10795, lothsahn). Three legs pinned to biscuit (26.5 GB of RAM, a CI job always
  running) waited for up to 7 h on 2026-12-23: FF Factory started a pinned leg only on an idle computer, or by the ordinary
  rule of 14 GB free plus 10 GB per CI job (w10285), and biscuit had 4.9 to 20.5 GB free all evening. Its places went to
  later, lower work meanwhile, and the leg said nothing. Now `pinnedShort` (`server/timedLegPlace.ts`) asks only what the
  leg's own seat uses. A **game** leg: a sandbox, an agent slot and `pinnedMemNeedGB` (14 GB, at most 60% of the
  computer's RAM), with nothing kept for CI. That is safe because the daemon's Unity gate is unchanged
  (`machine/unitySlots.ts`, w10901: its own room plus 10 GB per CI job, a held one included) and the leg takes its exclusive bench ticket, which pauses the
  runners, before it opens Unity. An **FFU** leg: an agent slot, disk and an ffu slot; `timed_place` files it as `needs: agent`
  (`ffuTimedLeg`) and it starts in a light folder. While it waits, `pinnedLegHold` keeps the computer's next such place
  from lower-ranked work (priority, then age). After 2 h (`PINNED_STUCK_MS`), and every 2 h after, the leg and its asker
  carry the failing condition, measured beside needed. Tests: `w10795PinnedLeg.test.ts`.
- **A result follows its request** (w2411; lothsahn: "File a fix so timed-run results follow the request to its new
  worker"). A run's messages go to the worker that filed it only while that worker still holds one of the run's requests;
  once FF Factory has moved the request off it, they go to the request's newest live worker (`server/timedDelivery.ts`
  `timedRoute`, from `Agents.timedRunDelivered`), led by a line that says so. With no worker on the request the result is
  kept on the run (`undelivered`) and every 5-minute tick tries again, so the next worker that takes the request gets it;
  after 3 days it is given up (`UNDELIVERED_KEEP_MS`). A result queued for an old worker and dropped by the w2079 rule is
  sent again to the worker on the request now (`TimedRuns.dropped`, from `Agents.roomMove`). The request's log says where
  every result went or that it is kept. A move drops no queued run; a queued run whose build or save is gone from the
  portal fails before it is sent, and its request's log says so. Pieces a waiting run still needs are not expired.
- **A queued run keeps the right to fetch its pieces** (w2414; lothsahn: "Timed run tr_e93675645e's results were lost when
  w2369 moved workers"). A daemon fetches a run's pieces only when the run's turn comes, and the portal's grants
  (`AttachmentStore.grant`, 6 h, in memory) were given only when the run was sent: a portal restart, or a wait behind
  other runs past 6 h, left them refused ("the portal has no such attachment for this machine") and the run failed
  unplayed. Every hello and every status of a run still going now grants its pieces again (`TimedRuns.grantPieces`); a
  run its daemon was refused its pieces for anyway is sent again once while the portal still has them, and a second
  refusal fails it with "call timed_run again to redo it". A message that moves with its request (`movedText` in
  `Agents.roomMove`) names its attachments by id, since they were copied into the old sandbox's Inbox only.
- **A waiting run keeps its bench-queue place across a daemon restart** (w4624; ben, 2026-11-17: timed run tr_97b11ed6a4
  on LothDesktop got a new ticket at every restart, t00007465 then t00007637 then t00007672, and played no leg in 4+
  hours). The run's exclusive ticket lives in a `bench_queue.py hold` helper that ends with the daemon, so a restart
  dropped it and the run's next ticket queued behind everything taken since. While its ticket waits, the daemon keeps
  `timing/runs/<run>/queue-place.json` (`{place, ticket, at}`: the ticket's own number, or the place it was already
  keeping); the restarted daemon reads it (`readQueuePlace`, under 24 h old) and takes the ticket again with
  `hold --place <n>` (`BenchTicket`, `placeScript` picks a queue script that knows the flag; one that does not queues it
  at the back and the run's status says so). The file is removed once the ticket is granted or the run ends, so a later
  turn queues at the back as before (w1832). Game-repo side: `Documentation/Bench-Lock.md`, "A timed run keeps its place
  across a daemon restart". Test: `server/w4624QueuePlace.test.ts` (fixture `server/fixtures/w4624-queue-before-restart.json`).
- **A slow send answers in time** (w2928; found by lothsahn's 4-hourly unjam rule). The agent host waits 20 min for its
  daemon's answer (`machine/agentHost.ts RPC_ANSWER_MS`), and `timed_run` used to hold the call until every piece was sent
  and the run handed over. On 2026-11-03 m3's four builds for LothDesktop took 40 min 47 s (tr_affa494c34: planned
  03:17:03Z, its bench ticket taken on LothDesktop 03:57:50Z, measured from the journal and the lock): the worker's call
  failed at 20 min while m3 went on sending, the worker called again (tr_2b5e6e6230, planned 03:37:08Z, 20 min 5 s later,
  all 40 pieces again beside the first, since a run's pieces count as on the portal only at its `go`), then gave up on
  both and filed w2927 for a worker-run leg, while tr_affa494c34 took LothDesktop's exclusive ticket for a run nobody
  waited for. Now the daemon answers within 10 min (`ANSWER_WITHIN_MS`) with the run id and how much is sent, and goes on
  sending in the background; `go` with `late` makes the portal message the worker when the run is handed over, and a send
  that fails says `abort` (the run fails at once, and its worker is told why, instead of sitting in "uploading" until
  `tick` gives up). A second `timed_run` from the same session while one still sends is refused, naming the first.
  Test: `server/w2928TimedSlowSend.test.ts`.
- **The guard**: the verdict rides the bench priorities to the machine (`BenchPriority.timed`, and the machine's
  `timed_ask` mark in priorities.json, `machine/benchLock.ts` `readTimedAsk`). On a big computer, `checkTimedAsk`
  refuses `bench_queue.py timed`, `bench_queue.py run --mode exclusive`, `unity-bridge.py --timed`, `bench_lock --timing`,
  `unity-slot --bench exclusive` and the bench scripts that take one (probe_ab_win.sh, cpu_budget_run.sh, machine_bench.sh,
  run_mp_frame_bench.sh, zoom_run.sh, probe_ab.sh) until the worker heard "here" (12 hours); after "elsewhere" it names
  where the leg went. A ticket for the whole machine (`--reason machine`), a shared one and letting go pass. It is a
  seatbelt: a script of the worker's own that takes a ticket is not seen. The exclusive guarantee is unchanged: the ask
  decides where a ticket is taken, never whether a timed run takes one.
- **The queue asks too** (w1995; lothsahn, 2026-10-24: "Beast is running an exclusive lock and LothLaptop isn't locked at
  all"). w1908's and w1891's legs ran from scripts in their temp folders (`legs3/1-B-dev-42-ps`, `abdev2-230633`) and held
  BEAST's exclusive tickets t00001100 and t00001107 with no verdict and no "timed ask" line (BEAST's bench queue and the
  journal, 05:3xZ): the guard above never saw them. The game repo's `bench_queue.py` `hold()`, where every ticket is made,
  now reads the same `timed_ask` mark and the session's `timed` verdict (`timed_ask_refusal`, `TimedAskFirst`, exit 77) and
  refuses an exclusive timing ticket the same way. It reaches a sandbox when its branch has that master; a run already going
  uses its own copy, so nothing running is cut off.
- **The small computer's last sandbox** (w1995, `Agents.timedHoldProblem`): while timed work (a timed request on its
  platform, or a timed leg whose needs name it) waits Queued for a small computer and fits it, that computer's LAST free
  sandbox is held from other work of no higher priority that another computer can take: `start_agent` refuses it, naming
  the timed work. A pair run's leg goes there only when no other computers hold all its legs. Bounded like the pair hold:
  `TIMED_HOLD_MS` (20 min) after that computer's room began. At 04:59Z on 2026-10-24 w1981's pair leg 2 took
  lothlaptop/slot1 while w1985, w1440's timed leg, had been Queued for lothlaptop since 04:27Z; at 05:27Z w1985 widened to
  the big computers (the journal).
- **The wait bound, measured** (w1995): BEAST's exclusive timing tickets over the day to 05:40Z on 2026-10-24 (73 takes,
  `bench.queue/history.jsonl`) held p50 2.1 min, p90 11.8 min, max 44 min, and waited p50 3.5 min, p90 25.5 min, max 102 min;
  lothlaptop/slot1's one worker that day held it 64 min (w1789, 03:52Z to 04:56Z). `TIMED_LEG_WAIT_MS` stays 60 minutes: about
  one small-computer occupant, and a p90 wait on BEAST is 25 min of five idle slots each.
- **The ranking in the journal** (w1995): the "Next timed work" line the dispatcher reads is logged as "capacity (w1995): ..."
  when it changes beyond its counts (`Agents.logTimedLine`); an audit of the day before found no record of it.
- **The log**: every answer is a line in the asking request's log ("timed leg ask (w1969) from worker ... on beast: handed to
  w2001, queued for lothlaptop > m3 > biscuit: beast has 6 agent slots ...", or "here: ...") and in the portal's journal
  ("timed ask (w1969): ..."; `portal_logs` grep "timed ask").
- **Live** (measured, the portal journal): the first ask after the deploy came at 03:02:40Z on 2026-10-24 from w1829's
  worker on BEAST, answered "here" with `same_machine` (it validates BEAST's own bench lock). Workers whose host started
  before the rollout are not asked (above: "A host keeps the code it started on").
- **Build here, time there** (w1996, [scheduling.md](scheduling.md)): a Windows player A/B no longer costs a worker on the
  small computer. With no `via`, and a computer up that takes a `timed_run` (a play-only one, or since w1996 a small worker
  computer such as LothLaptop), the answer is "elsewhere" by `timed_run`: the worker builds both players where it is, under
  shared tickets, and that computer's daemon times them. The answer says to ask again with `via: "leg"` for anything else
  timed (a snippet timed in the editor, a Performance test, a profiler capture, a Mac player), which keeps the hand-off
  above.
- **Pick the GPU** (w2456): a build's `args` may carry Unity's `-force-device-index N` (`UNITY_SWITCHES`,
  `shared/timedRun.ts`). On LothLaptop (measured, timed run tr_f076796916, 2026-10-28, Direct3D 11) index **0** is the
  NVIDIA GeForce RTX 4070 Laptop GPU (the default) and index **1** the integrated AMD Radeon(TM) 610M, the Steam Deck-class
  GPU: `args: ["-force-device-index", "1"]`. Each leg's player.log `Direct3D:` block, `Renderer:` line, names the GPU it ran on.
  Windows can reorder adapters (a per-app graphics preference), so a report checks that line rather than trusting the index.
- **A switch's value, and files the player reads** (w4740, after w4591's refused call): a switch may carry its value joined
  by `=` (`-ffFeatures=station-multiselect`) or as the next argument. A value is a word, a number, or a path to a file in
  the build folder, given from that folder (`-ffDeckTour tour.json`). The player runs from a copy of the build folder on the
  timing machine (`timedRunner.ts`, spawn's cwd), so an absolute path, a drive or a `..` step is refused and the answer says
  how to put the file there.
- **Not yet**: the game repo's bench_queue.py does not read the verdict itself (the guard sees only commands it can parse).

**A play-only timing machine** (w1946, lothsahn, 2026-10-23: "I have a desktop with 16GB ram. Windows takes 12G so there's
not enough room for an editor. However, it could play the game and potentially be useful for benchmarks... Can the portal do
builds on one machine and then use this other with an exclusive lock for benchmarks?", then "File it: play-only timing machine,
builds elsewhere, exclusive lock there"). `Machine.playOnly` (add_machine `play_only "<why>"`, `""` clears it) makes a computer
that only plays the game. It has no pool, so it gets no sandbox, no worker and no standing agent (`poolSettingsOf` is null and
`agentCap` 0, `server/machines.ts`), whatever its installer's daemon.json says. Placement never sees it: the Capacity block
lists it on a line of its own ("Play-only timing machines ...", `TimedRuns.capacityLine`). It joins by the usual join
([worker-install.md](worker-install.md)): `add_machine join_code` with `play_only` gives the installer's smallest limits (one
sandbox's player-slot pair, `slot1-0` and `slot1-1`, whose firewall rules the install makes; no Unity; no Dev Drive, no game
repo clone and no sandboxes: the join check answers `playOnly`, `join.ps1` passes `-NoDevDrive -PlayOnly`, and `root.json`
keeps `playOnly` so an update clones nothing either, w1993, w2004). The daemon and its tray app come as on any computer
(lothsahn, w2004: "The play only version should still get a tray icon so I can check for mouse activity and pause on a
schedule"). From the dashboard, Add a machine has a **Play-only** tick that does the same (`POST /api/machines/join` with
`playOnly: true`; the record names who ticked it): opened in the new PC's own browser it names the PC after its tailnet device,
and the downloaded installer, run as administrator, asks one Windows prompt.
Within lothsahn's rule ("I don't want a unilateral way into machines... just build scoped commands for the
functionality needed"), it takes one named operation and nothing else:

1. **A worker's `timed_run`** (builds `[{name, path, args?}]`, save, rounds, sample_s, settle_s, res, machine, reason).
   Both the worker's daemon and the portal refuse a plan past lothsahn's limits (w3711, `shared/timedRun.ts timedPlanProblem`;
   "It should do 10 minute samples and run no longer than 30m per lock"; "avoid more than 2 tests on each before/after unless
   there's a strong reason"): a leg planned past 10 minutes (90 s launch and load, settle, sample, dwell), always; and, unless
   `reason` says why in a sentence, more than 2 rounds (the default is 2) or more legs than fit in one 24-minute turn.
   The answer quotes the planned play time; its bound (every leg at its kill timeout) is only the check-in's fallback. Its own daemon
   (`machine/timedRunPack.ts`) reads each build folder (a Windows player in the sandbox, the session's temp folder or the
   worker install; `.pdb` files and `*_DoNotShip` folders are left out) and cuts it into pieces named by their SHA-256 (a file
   of 8 MB or more in pieces of at most 64 MB, smaller files grouped up to 16 MB; `shared/timedRun.ts planPieces`). The portal's
   plan (`server/timedRuns.ts`) answers an attachment upload for each piece it lacks. The daemon sends those over its own link,
   the same way `publish_attachment` does, and says `go`. The same bytes are one piece wherever they come from, so the second
   build of an A/B and every later run send only what changed. On 2026-10-23 the two big `.resS` files (1.19 GB of a 1.86 GB
   player) were the same in four of five BEAST builds from different branches (measured). The portal drops a piece unused for
   3 days (`PIECE_KEEP_MS`, `AttachmentStore.forget`).
2. **The timing machine's daemon** gets the run as data (`timed_run`: pieces by hash, the save, the variants' `-ff` switches,
   bounded numbers; `machine/timedRunner.ts`). It refuses an order whose switches, numbers or names fail the shared checks, and
   any file path that would leave the player folder. It fetches the pieces it lacks (checked against their SHA-256; it keeps up
   to 8 GB of them between runs) and lays each distinct build out in a player slot. It copies the save into the game's saves
   folder as `ffa-timed-<run>.zip` and removes it afterwards. Once no other live ticket is in its bench queue and nobody plays
   there (w1894), it takes the machine's exclusive ticket for one turn: it plays legs while they fit in 24 minutes
   (`TURN_PLAN_MS`), gives the ticket back whether or not anyone waits, and queues again at the back for the rest (w3711; a
   worker computer's runner always did, w1832). It writes that ticket in the queue's own format
   (`tNNNNNNNN/info.json`, `granted`, `bench.lock/owner`), held by the daemon's own process: a play-only machine has no checkout
   or python for `bench_queue.py`, so the bench row and `readBenchLock` show it like any other ticket. Each leg is the game
   repo's `scripts/bench/probe_ab_win.sh` leg with its fixed arguments (`legArgs`: solo, the save, the perf probe after the
   settle, quit after the dwell, and vsync and the frame cap held off through `-ffFeelProbe -ffFeelVsync 0 -ffFeelFps -1` as
   probe_ab_win.sh does unless CAPPED=1, w6744; a variant that passes its own `-ffFeelVsync 1` measures capped).
   A machine setting, `playerMaxFps` (w7026; add_machine and, since w7114, ops_worker machine_update `player_max_fps`, 30 to 1000, 0 clears it,
   machine.json's `portal.playerMaxFps`; unset: no cap), caps every player its daemon starts for a leg: the daemon ends the
   arguments with `-ffFeelFps <cap>`, after the variant's own (the game takes the last), or with the variant's own fps when
   that is positive and lower. It is for a computer that powers off under uncapped legs (LothLaptop, 2 to 4 minutes into
   a leg). The leg's `launch.txt`, the run's `contention.txt` and log, and the last line of `summary.tsv` then say "frame
   rate capped at N by this machine's playerMaxFps (w7026)", and the leg's `fpsCap` carries N. The cap reaches the
   daemon in the pool settings (`playerMaxFps`); an older daemon ignores it and plays uncapped.
   A second machine setting, `playerRefusedArgs` (w7026; add_machine and, since w7114, ops_worker machine_update `player_refused_args`, which writes the record only and runs no update, up to 16 flags
   of up to 64 characters each, each starting with "-"; `[]` clears it; machine.json's `portal.playerRefusedArgs`), lists
   launch flags this computer never starts a player with. LothLaptop powered off hard three times, each on a leg started
   with `-force-device-index 1` (its Radeon iGPU); its config sets `["-force-device-index"]`. The portal refuses a
   `timed_run` whose variant holds a refused flag (a token compared case-insensitively and whole, so `-force-device-index=1`
   is not one) when it is named for that computer, and never picks that computer for it by default or when it moves a run
   (`refusedVariantText`); the message names the computer, the flag and w7026 and says to place the run on another computer.
   The daemon checks again before each leg (`TimedRunner`, for an older portal) and fails the leg and its run with the same
   message. Both flags and the cap work alike on Windows, macOS and Linux.
   Before a leg it waits up to 2 minutes for the rest of the machine to drop below 25% CPU, and it samples the CPU every 2 s during the leg. A leg that runs past its bound is ended. A leg during which a person used the
   computer (the tray's last input) carries a note. The legs run in probe_ab_win.sh's order, flipped on even rounds. The daemon's
   own clean-up waits while a run plays.
3. **The logs come back** as one `timed-<run>.tar.gz` (ustar, gzipped) in probe_ab_win.sh's layout
   (`<run>/<variant>/round<R>/player.log`, `cpu.csv`, `launch.txt`; `summary.tsv`, `contention.txt`, `run.json`). The portal
   delivers it to the worker's Inbox with the table (frameAvgMs per leg, each variant's mean ± SD), cancelling the worker's
   check-in (`Agents.timedRunDelivered`). The worker ends its turn after `timed_run` answers, with a wake_me check-in of the
   run's bound as the fallback. A run far past its bound is failed and its worker told (`TimedRuns.tick`). A daemon that
   restarted mid-run gets the run again from its hello (`timedActive`).
   **No ticket outlives its run** (w2218, lothsahn: "Please fix that, figure out how to happened, and fix so it can't happen
   again"). The portal tells the daemon `timed_run_cancel` for a run it no longer waits for there: one it gave up on
   (`tick`), and one a hello's `timedActive` or a status report names that it already ended, moved elsewhere or never knew
   (`notHere`, `cancelOn`; an offline daemon is told at its next hello). The daemon (`TimedRunner.cancel`) drops a queued
   run, or ends the current one where it is: its leg's player is ended and every wait (a person playing, the ticket, a slot
   pair, the quiet machine) is cut short, so its `finally` blocks give the ticket, the slot leases and the save back. None of
   it depends on the worker that sent the run: a stopped worker only misses the result message. An older daemon drops the
   message (no protocol bump). Tests: `server/w2218TimedRunCancel.test.ts`.

**Small worker computers take a `timed_run` too** (w1996, [scheduling.md](scheduling.md); lothsahn, 2026-10-24: "figure
out how to efficiently use the machines with a small number of slots for jobs that do exclusive locks and the machines with a
large number of slots to do builds and functional runs"). The targets (`TimedRuns.targets`, `windowsTargets`) are the
play-only computers and every Windows worker computer with at most `SMALL_TIMED_MAX_AGENTS` agent slots that takes timed
runs (`smallWorker` in `server/index.ts`; never m5, nor one where a person plays). Unnamed, a run goes to the first by
`rankTargets`: online first, play-only before small ones (a play-only turn idles nobody), then the fewest runs ahead and the
fewest agent slots. On a worker computer the daemon (`machine/timedRunner.ts` `workerTurns`) does three things otherwise:

- **The ticket goes through the bench queue**: `bench_queue.py hold --mode exclusive --reason timing` with the asking
  worker's `FF_SESSION_ID` (`benchTicketFor`), so the queue's order, its priorities (the portal lists the run's session in
  that computer's bench priorities at its request's priority, `Agents.benchPriorities`), its 30-minute turn and BenchTurn's
  quiet machine apply as to any timed leg there. The ticket's owner is a small node child of the daemon (`spawnOwner`), not
  the daemon itself: BenchTurn spares what a ticket's owner started, and the daemon started every editor. Its players carry
  the worker's session, so BenchTurn spares them and nothing else.
- **Turns**: a turn plays the legs that fit in `TURN_PLAN_MS` (24 minutes, before the queue's 25-minute warning) by the
  longest leg so far, gives the ticket back and queues again for the rest. A revoked turn ends after its leg. A person who
  starts playing mid-turn ends the turn too (w2218): the run waits for them with no ticket, before its next turn. It used to
  wait holding the exclusive ticket, and once the portal no longer counted the run, a one-agent computer's queue set no turn
  limit (`singleWorker`), so nothing took the ticket back.
- **Never parked for its worker** (w3398): the run's ticket carries the asking worker's session, but the daemon waits on
  it and plays its legs. `Agents.benchPriorities` drops the session's `away` mark on the machine where one of its runs is
  live (uploading, queued, sent or running), so a worker stopped on the check-in timed_run asked for (over 30 minutes), or
  one that released its sandbox, parks nothing there. Before, tr_7673462869's ticket t00004607 sat PARKED on LothDesktop
  from 10:55Z to 13:49Z ("its worker ... was stopped on purpose"). `go()` also tells the worker how many turns its legs
  take (`runTurns`, `shared/timedRun.ts`): the longest leg the settings allow (1155 s) fits in one turn, so a turn limit
  never cuts a leg, and a run of several turns can outlast its bound while others wait.
- **Queued behind another run** (w3405, ben: "show when a timed run is queued behind another"): a daemon plays one timed
  run at a time (`current` and `queue` in `machine/timedRunner.ts`), and a run that arrives while another holds it reports
  "queued behind <id>". The portal keeps its state `sent` and records `behind: {id, since}` (`server/timedRuns.ts`
  `onReport`), with `waitingSince` on a run that waits for its exclusive bench ticket (cleared once granted). A worker reads it
  in three places: the `go()` answer names the runs already on that daemon; the Capacity block's line says
  `tr_B queued behind tr_A`; and `timed_place` with `status: "tr_..."` (`TimedRuns.statusText`) says the run ahead, whose it
  is, what it waits for (its bench line, which names the tickets ahead) and since when. Once the run ahead has waited longer
  than one exclusive turn (30 minutes), the answer also names the free computers that take timed runs, so the worker can
  cancel and run again there. Before, tr_97da01f124 (w3252) sat `sent` for 1.4 hours behind tr_d039d7bdc5 (w3335), whose
  tickets were never granted, and its worker cancelled it as stuck.
- **Strict priority on a daemon** (w4620, lothsahn: "The factory should be using strict priority queues"): the daemon's
  queue starts the highest priority first, oldest first within one (each order carries its `priority`; `TimedRunner.enqueue`
  logs "timed run tr_B (w2, urgent) goes ahead of queued tr_A (w1, normal): strict priority (w4620)"), and the portal keeps
  its line in priority order (`TimedRuns.reorder`) for the run the daemon already started. A run's
  priority is its open requests' highest, read live (none open: low; `priorityOf` in `server/index.ts`). A run ahead of a
  higher-priority one that never held an exclusive turn (still `sent`: fetching, building or waiting for the ticket) is told
  to step back (`timed_run_cancel`) and is sent again at once, so it queues behind; within one priority the order they were
  sent holds (`sentAt`, `sentSeq`). A run whose turn is playing (`running`) is never moved: its turn finishes (at most 30
  minutes, w1832) and its legs are kept. Each move is logged and noted on both runs' requests ("timed run tr_A (w1, normal)
  moved behind tr_B (w2, urgent) on lothdesktop's daemon: strict priority (w4620)"). A raise reaches the line within a
  minute (`reprioritize`, every 60 s); a daemon that does not answer a step-back in 10 minutes gets the run again.
- **Borrowed player slots**: the builds are laid out under `<root>/timing/builds/b0|b1`, and during the turn hard-linked into
  the player-slot pair of a sandbox that no live lease holds (`borrowPair`, `slotFree`: the game repo's
  `scripts/nightly/player_slots.py` lease rules), the only folders whose firewall rules exist. The run leases them for its
  turn and marks `slot.json` with a fingerprint no build has (`linkInto`), so `player_slots.py` refills the slot at that
  sandbox's next launch.
- **A power cut leaves nothing that holds a slot or the bench** (w7132, lothlaptop 2026-11-29: four leases from runs a power
  cut killed held slot1 for 12 h, two of their pids answering EPERM after the reboot). A lease, a bench ticket or a long run's
  record of this host written before its last boot is dead (`lockDeadSinceBoot` in machine/pids.ts): every holder ended
  with the boot, so a pid that answers now is another process's. The boot is the earliest `wall clock - os.uptime` seen
  in this boot (`bootedAtMs`), kept in `<root>/daemon/boot-anchor.json` across daemon restarts and sampled each minute:
  a wall clock set forward moves `os.uptime`'s boot later by the step, and would make a live lock read as older than the
  boot. At each start the daemon logs one line when the anchor file is an earlier boot's, `boot anchor: ... an earlier
  boot's (w7207, warn-only: ...)`: once per restart of the computer, never for a daemon restart within a boot (w8850;
  before it the line came only when the uptime test had missed the restart, so five real restarts left none). The line
  says whether the anchor started again (the uptime went back: what happens today) or was kept (`kept`: the boot ran
  less long than this one had at daemon start; the file then carries `suspect`, and only then). A restart whose clock was
  set back past the last save logs `an earlier boot's that the save time misses` instead. Temp files that interrupted
  saves left beside the anchor (`boot-anchor.json.<pid>.tmp`) are removed at daemon start. Warn-only: no line changes
  which boot is used (enforce is w7228). A process with no anchor (anything but the daemon) keeps the old answer. The run's leases carry no `pid_created`: the
  daemon reads its owner's start from `ps -o lstart` (local time, so wrong by an hour in the repeated hour of a
  daylight-saving change, and moved by a Linux clock step), and `player_slots.py` would then free the live lease. EPERM still means a process with that pid runs (Windows: OpenProcess refused access; macOS and Linux: another
  user's), so it counts for a lock written after the boot. Only one written within 10 minutes before the boot (a clock
  stepped forward since) is kept, and only while its pid runs as one the daemon may signal. A slot's earlier fill is kept
  only when it finished after the boot and its files are still the build folder's (the same file, or a copy written after
  it); a fill from before the boot (that power cut left slot1-0's files the right sizes and all zeros, its marker still
  `ready`) is laid out again. A player folder that fails the launch check is laid out again from the cache once, then
  checked again (`launchCheck`, `refillSlot`). Only the build folder and `<slot>/player` are removed for it.
- **Checked by content before it runs** (w5574, from w5542's audit): those folders and the piece cache are in the worker
  root, so a worker could leave a file of the same size there. A build is kept from an earlier run, and a leg's player
  starts, only while its folder holds exactly the order's files, each piece hashing to the SHA-256 the order names, and
  nothing else (`buildProblem` in machine/timedRunner.ts; a planted DLL beside the exe is refused too). A laid-out build
  that fails it is removed with the bad cached piece and the run fails; a leg that fails it fails the run. The hashing
  reads the whole player before each leg (about 2 GB), outside the leg's timed part.

While a run is queued or sent to a computer whose agent limit is 1, it is no `single_worker` for its bench queue
(`MachineManager.singleWorker`): its own worker's turn ends at 30 minutes again while the run waits. What the timing machine runs is the build's own
`finalfactory.exe` from its player slot, as the daemon's user, one leg at a time. That is the game a worker built, so treat
a play-only machine like any computer that runs workers' builds. Its numbers compare only with its own. Tests:
`server/timedRuns.test.ts` (an in-process run end to end over the real upload and fetch routes, with a fake player).

The dispatcher picks the computer for each request itself (`start_agent` with a sandbox id; there is no automatic
placement), so FF Factory shows it each computer's room where it decides, names the computer the next piece of work
should go to, and says so when it places work elsewhere. New game-repo work is **spread** across the computers with
sandboxes, BEAST and LothDesktop alike, not sent to LothDesktop only when BEAST is full (w416, Lothsahn on
2026-10-05: first "make sure jobs are getting scheduled on LothDesktop", after five requests in a row went to BEAST at
7 live agents of 6 and 55 of 64 GB while LothDesktop sat at 2 of 5 and 30 GB; then "Game work should be spread between
LothDesktop and Beast, not just when BEAST is full").

- **Capacity block** (`server/placement.ts`, `capacityLines`), first in `list_sandboxes` and in `system_status`: one
  line per computer that holds sandboxes (each machine's, BEAST's own daemon included; the portal's host has no line of
  its own) with its live agents against its limit (and how many are mid-turn), free sandboxes and how many
  more can be made, RAM used and its Unity editors against `max_unity` (every Unity process there, "editors 4 of 3: 1
  interactive, 3 batch", w469). Each is **BUSY** (offline; as many agents mid-turn
  as its agent limit; `RAM_BUSY_PCT` (85%) of its RAM or more; no free sandbox and no room to make one; or its Unity editors at or over
  `max_unity` with no editor up in a free sandbox, `editorsFull`, w4775: lothdesktop at "editors 4 of 3" still took w4773
  and w4774 on 2026-11-19 and refused their editor starts, while m3 had 0 of 1; agent-only work is not held by it) or **ROOM n%**: the
  mean of its free shares of agent slots, sandboxes (free plus those it may still make), RAM and editors, each
  against its own limits (`roomOf`). The last line names where the next piece of new game-repo work goes
  (`pickComputer`): the computer with the most room; when the best two are within `EVEN_MARGIN` (10 points), the one
  with fewer live agents, then the one that did not take the last (FF Factory remembers the computer it last placed new
  work on, in memory). Two idle computers so take turns, and one with more agents gets the next less often.
  The agent limit counts the agents **mid-turn**, as `start_agent`'s gate does (`machines.ts` `capFull`, w384), never the
  idle ones between turns (w1983, lothsahn: "we have 20 queued runs, why are we not scheduling them on stuff?": at 03:50Z
  on 2026-10-24 BEAST read BUSY at "9 live agents of 6" with beast/slot4 free and 3 of them mid-turn, so no queued work,
  pair runs included, saw room there, while `start_agent` would have taken it). RAM still guards the load idle workers
  carry; the live count only ranks computers with room (`roomOf`).
  Every line also ends with its **agent slot** for work that needs no editor ("agent slot: free (5 of 10 mid-turn)" or
  "agent slot: none (…)", below), and the block's last line names where the next piece of **non-game** work goes. A computer
  held with `placement.hold` reads `ROOM n% but HELD (<who and why>): no new work goes there` and is never the next.
- **The note**: `create_sandbox`, and `start_agent` into a FREE sandbox (new work), end with a note when they place
  work on a computer other than the next one, naming it, why, and its load. It never refuses or moves anything. A
  `start_agent` into a sandbox whose label holds its work (a worker going on where it was) gets none, and does not count
  as a placement.
- **A recorded preference** (w428, Ben on 2026-10-05: "favor using lothdesktop and the m5 and m3 because beast is
  having issues with its processor and keeps crashing"): config `placement`, set with `set_app_config` and kept across
  restarts, so the routing does not rest on the dispatcher remembering it.

  ```json
  "placement": {
    "prefer": ["lothdesktop", "m5", "m3"],
    "avoid": { "beast": "BEAST unstable, 2026-10-05" }
  }
  ```

  `placement.prefer` names computers in order (machine ids; `this host` and `host` are refused by `set_app_config`,
  since the portal's host is no place for work: name its own daemon, `beast`): the next new work goes to the first of them with room. `placement.avoid` keeps a computer off unless nothing else
  has room, with the reason shown beside it. The rest come between them, spread by room as above. A name that is no
  sandbox computer (the m5, the m3 since w536) is skipped. `null` clears either (`set_app_config placement.avoid null`
  once BEAST is fixed). The Capacity block tags each computer `[preferred #n]` or `[avoided: <why>]`, and its last line says why the next
  one was picked ("first with room in placement.prefer (lothdesktop > m5 > m3)", "only avoided computers have room").
  The dispatcher's prompt shows the setting in force.
- **The spill below 50% load** (w2054, lothsahn, 2026-10-24: "If a priority machine is over 50% full it should send work
  later down the list for any machine less than 50% full. Once the priority list is all at 50%+ do the same for the
  overflow list. Modern machines have slower efficiency cores and hyper threading and boost clocks so they lose a lot of
  speed above 50% usage."). With `placement.prefer` set, general placement (`pickComputer`, `server/placement.ts`) goes in
  three tiers: (1) the first computer in `placement.prefer` with room and under `placement.spillAtPercent` load (default
  50); (2) when every preferred one with room is at or over it, the overflow (every other computer that is not avoided)
  under it, spread by room; (3) when everything is at or over it, the order of before: `placement.prefer` up to real
  capacity, then the overflow. **Load** (`loadOf`) is the larger of the computer's CPU use, the mean of its daemon's 15 s
  `loadPct` reports over the last minute (`Machines.cpuOf`, `CPU_WINDOW_MS`), and its agents mid-turn over its agent limit.
  CPU is the speed loss lothsahn named and it sees what no agent count does (batch builds, players, a person's game: on
  2026-10-24 LothDesktop measured a mean of 95% CPU over 10 minutes, min 56%, with 7 Unity processes); the agent share is
  load a just-placed worker commits before its compile shows on the CPU, and the measure w2048's fleet load uses. A
  computer with no CPU report counts its agent share. Holds, avoids, reservations, the personPlay yield and real capacity
  are unchanged: the tiers only reorder computers that already have room. `placement.spillAtPercent 100` turns the spill
  off; it is a whole number 1-100. The special lanes keep their own order (Live view, build, timed, workflow-scope); their
  fallback to general placement, and w2046's resume moves (`resumeMove.ts`), get the tiers through `pickComputer`. Every
  start through `start_agent` logs `placement: <id> ... started on <computer>; placement named <computer> (<why>); every
  online computer's load now: ...`, and the why lists each computer's load.
- **A swamped computer takes no new work** (w10397): CPU at 95% or more over the last minute with at least half its agent
  cap mid-turn (`server/placement.ts` `swampedWhy`). Work then goes to another computer with room, or stays Queued until it
  eases. CPU alone does not close a computer: one cargo build fills every core. Workers already there go on, and resume.
- **An FFU worker counts against its computer's slots until it holds one** (w10397): from its start until 30 min later, or
  while it is in line, not only until the next 2-minute slot report. When a daemon cannot list its slots, its last report
  stands for up to 30 min (`shared/capacity.ts` `ffuPlacedSince`, `keptFfuReport`).
- **FFU work goes where an ffu build slot is free** (w7548; on the evening of 2026-12-01 about 9 FFU workers on lothdesktop
  waited 30 to 60 minutes each on its 4 held slots while m5 had slot3 free). Each daemon reports its ffu slots
  (`MachineStats.ffuSlots`, `machine/ffuSlots.ts` `slotsReport`); a computer whose slots are all held (none `free`, and as
  many as its max) is `Computer.ffuSlotsFull` (`shared/capacity.ts` `ffuSlotsFullOf`). For an FFU request (`isCargoRepo`) it
  loses to a computer it may use (room, not held, not avoided) whose report shows a slot to take or room to make one, ahead
  of `placement.prefer` and the spread: in `pickComputer` (`forFfu`: lost check-ins, resume moves, the start note), in the
  Queued room and its shares (`ffuSlotsPass` beside `unfitWhy`: "lothdesktop: all 4 of its ffu build slots are held ...; m5
  has room and an ffu slot to take"), and in a Capacity line "Next FFU work (w7548)" shown while some computer is full. It is
  soft: with no such computer, or no report, FFU work is placed as before, and `start_agent` refuses nothing for it. Pins
  and holds keep their precedence. The report comes every 2 minutes, so the FFU workers started on a computer since its
  last report that hold no slot in it (`ffuPlacedSince`) use up its slots to take: once they do, it counts as full too,
  and a burst of FFU work does not all go to the one computer with a free slot. One started seconds ago counts from the send,
  before its daemon reports its first turn (`turnComing`, w10898: seven went to biscuit's 3 slots in 36 seconds). The Queued line, its WRONG flag and
  `decide_work queue` read the ffu pass the room shares made against the room older work leaves (`RoomShare.ffuPassed`), so
  the second of two FFU requests, with m5's one seat going to the first, is told lothdesktop, as its share says. A pair run
  is left out everywhere: its room, its start note, its lost check-in, and its resume and agent-cap moves.
- **A hold** (w1089, lothsahn, 2026-10-12, after five of his requests were blocked on "a free sandbox: all in use except
  the m5's (Ben testing)"): `placement.hold`, set with `set_app_config` and kept across restarts, names computers that take
  **no** new work at all, game or not, even when every other computer is busy, each with who holds it and why:
  `"hold": { "m5": "Ben testing, 2026-10-12" }`. `null` releases it. It differs from `placement.avoid`, which only puts a
  computer last. A held computer with room is shown as such (`ROOM n% but HELD`), is never picked, is not "room" for
  `decide_work queue` or the Queued WRONG flag, and a Queued request's reason names it ("m5 has room but is held (Ben testing,
  2026-10-12)"). Before this the m5's hold lived in the dispatcher's memory only, so it could not be named in a reason.
  - **A hold also stops resumes there (w1376).** Ben held the m5 on 2026-10-15 ("dont use the m5 i need to shut it down") and
    workers 667f8865 (w1304) and 65f17649 (w1262/w1182) were still resumed and ran on it: the hold read only new placements. Every
    resume of an agent already on a held computer (a limit or restart resume, the ledger cleanup's revival, a CI or blocker
    unblock, a dispatch follow-up, `message_agent`, a `wake_me` check-in, the host guard's resume) is one `SessionManager.send`,
    which asks `Agents.machineHold` first (`holdReason` in `server/placement.ts`) and queues the message with `on: 'machine'`:
    the agent's request reads **Blocked** on that computer ("m5 is on hold (…): nothing resumes there until the hold is lifted").
    It is checked before any restart or sandbox slot, so a held computer stops and starts nothing, a live idle process
    included. The drain re-reads the hold every 30 seconds, delivers in order once `placement.hold` no longer names the computer,
    and never gives it up while the hold stands. A worker mid-turn there is not interrupted, and a message sent to a running turn
    (a stop-and-save request) still reaches it. Tests: `server/resumeRules.test.ts`.
  - **A hold can let named requests through (w1863).** lothsahn, 2026-10-23: "stop all work on LothDesktop except w1785
    until it's done". The plain hold set for it at 15:15 UTC also queued a message to w1785's own worker dec9a619
    ("lothdesktop is on hold … nothing resumes there until the hold is lifted"), until the dispatcher swapped it for
    `placement.avoid`. A hold's value may now be `{ "why": "…", "except": ["w1785"] }`:
    `set_app_config placement.hold { "lothdesktop": { "why": "lothsahn: w1785 timing runs", "except": ["w1785"] } }`.
    - A worker holding an open request the hold names resumes there (`holdReason` with the worker's open requests, from
      `Agents.machineHold`): its check-ins, dispatches and messages go.
    - Every other worker's message waits Blocked on the machine, as above. A plain-string hold lets nobody through, so
      Ben's w1376 case ("dont use the m5 i need to shut it down") is unchanged.
    - The hold's reason reads "…; except w1785" wherever it is shown (Capacity block, Queued reasons, the Blocked line).
    - Stored split, so every reader of `placement.hold` still gets reasons: the reasons in `placement.hold`, the
      exceptions in `placement.holdExcept` (`server/appConfig.ts` `splitHold`). Setting the hold again replaces both, and
      `null` clears both.
    - An exception may also be a worker's id, which lets only that worker resume (w11621, "Lift a hold for some workers only").
    - A machine paused from its tray app, or held for a coming build, lets nothing through (`Agents.placement()` drops the
      exceptions for those computers).
    - New placement on a held computer was never refused, only noted ("… is held …"), so `start_agent` for w1785 there
      needs no exception.
    - Tests: the w1863 cases in `server/resumeRules.test.ts` and `server/appConfig.test.ts`.
  - **A hold drains the computer's CI runners (w5916).** lothsahn, 2026-11-26: "Make it so a portal hold shuts down CI
    workers when they finish." A person's hold (`placement.hold`, or a drain, "A person's drain" above) goes to the
    computer's daemon (`runner_hold`, at each connect, when it changes and every 10 minutes: `MachineManager.syncRunnerHolds`).
    The daemon's CI load gate (`machine/loadRunners.ts` `LoadGate.setHold`) then suspends each self-hosted runner's listener
    once it is idle and settled, the game runners and the `ffu-<machine>-N` runners alike, by the same steps as the CPU gate
    (w3305: NtSuspendProcess on Windows, SIGSTOP elsewhere; a fresh listing after the suspend resumes one that took a job in
    that instant). A listener running a job finishes it and is suspended after. An operations runner (`ff-ops-runner`) is never
    held, so deploys still land. Nothing on GitHub changes: no runner is deregistered, and no configuration or token is touched.
    - **A runner with jobs queued is caught at its job's end (w9235).** GitHub hands such a runner its next job 1-2 s after the
      last (measured 2026-12-24 on LothLaptop, BEAST and biscuit), so the look every 5 s, which also wants 10 s of idle, never
      found it between two. While a runner that is to stop (hold, pause, or `ci_runners` scale-down) runs a job, the daemon
      follows its listener's log every 50 ms (`machine/runnerDrain.ts`, `DRAIN_LOOK_MS`) and suspends the listener when it says
      the job completed. If the log then shows the next job was taken after all, the listener is resumed at once, that job
      runs to its end, and it is caught there. No running job is ever stopped. Windows keeps one PowerShell ready for this
      while a drain waits on a job, and only then. Tests: `machine/w9235RunnerDrain.test.ts`.
    - **Shown beside the hold.** `list_machines` has a `CI runners (w5916): ...` line, `list_sandboxes` adds `; CI ...` to the
      machine's header, and the machine page has a CI chip: "runners draining (1 busy: ffu-lothdesktop-2; 2 stopped)", then
      "runners stopped by hold (actions-runner, ffu-lothdesktop-1, ffu-lothdesktop-2)". From the daemon's `runner_hold` report.
    - **A restart keeps them stopped.** The hold and the suspended pids are kept in `<root>/tmp-daemon/ci-load-gate.json` (w8348), each pid
      written before its suspend, so a daemon that dies between the two still resumes it. A restarted daemon keeps them
      suspended until the portal speaks; a restarted portal sends the hold again at the connect. The one exception is the w8348
      upgrade, the first start after the file moved from `<root>/tmp`: the old file's hold is not taken (a worker could
      write it), and its suspended listeners are resumed at the first look. Until the portal's `runner_hold` arrives, a
      held machine's runners may take a job, and an automatic rollback to a daemon older than w8348 finds no state in
      `<root>/tmp` (the marker means the moved file is never read again either).
    - **The lift always brings them back, with nobody at the machine.** The portal sends `why: null` at once (a config change,
      `hold_machine` lift), and at every connect, so a hold lifted while the link was down lifts when it comes back. Each
      suspended listener is resumed. If the portal is gone for good, the daemon lets a hold it has not heard repeated for 12 h
      lapse (`HOLD_LAPSE_MS`). A Dev Drive grow while held (it stops the runners on the drive, w3721, w11541) leaves its runners in
      `startOnLift`; the lift starts them (`runnerRestartScript`), and one that fails is tried again at each look.
    - **A hold of weeks costs no registration.** GitHub removes a non-ephemeral runner it has not seen connect for 14 days
      ([changelog 2022-08-03](https://github.blog/changelog/2022-08-03-github-actions-remove-offline-self-hosted-runners)), so a
      listener suspended 7 days (`RECONNECT_AFTER_MS`) is resumed for 10 minutes to reconnect; it may take a job then and is
      suspended again after it.
    - **A timed run's pause is left to it.** A listener the bench paused (w3112) counts as stopped and is not touched; a turn's
      end never continues one the hold suspended. Tests: `server/w5916RunnerHold.test.ts`; the real suspend, crash and lift on
      a fake `Runner.Listener.exe`: the PR's evidence.
- **A repository may have a limit on its open pull requests** (w11690): `placement.openPrLimit` (25 for
  `Final-Factory/ffu`, none for others) holds unstarted requests while the repository is at it
  ([orchestrators.md](orchestrators.md#the-open-pull-request-limit));
  `placement.openPrAdjust` lets the limit move by itself between a floor and a ceiling
  ([orchestrators.md](orchestrators.md#the-limit-that-adjusts-itself)).
- **A request goes at the highest priority waiting on it** (w11770), for placement and every queue here, unless
  `placement.raiseBlockers` is `off` ([orchestrators.md](orchestrators.md#blockers-first)).
- **Small related requests can start as one job** (w11771): `placement.grouping` is `"propose"` (the default), `"auto"` or
  `"off"` ([orchestrators.md](orchestrators.md#grouping-small-requests)).
- **A computer can be reserved for higher work** (w1643, lothsahn, 2026-10-20: "Instead of a single setting, let's make
  the setting the minimum priority work that can go to a machine. If normal (all work), if high, high and urgent, if
  urgent, urgent only"). `placement.minPriority`, set with `set_app_config` and kept across restarts, names each computer's
  lowest priority of work: `"minPriority": { "beast": "urgent", "lothdesktop": "high" }`. `normal`, the default, takes all
  work, low included, so it is not stored (a computer left out is normal); `high` takes high and urgent work; `urgent` only
  urgent. `set_app_config` refuses an id that is no machine (list_machines) and any other level; the whole map is replaced,
  and `null` clears it. The code: `minOf`, `reservedReason`, `holdOf` and `roomIds` in `server/placement.ts`, the levels in
  `shared/capacity.ts` (`admitsPriority`).
  - **Which priority.** The request's priority now (`WorkItem.priority`), read at each placement, so a request a person
    raises to the level may go there at once: `update_work` with the new priority, or "Start now" (urgent). A raise of a
    Queued request wakes the capacity ping. Work started without a request counts as normal.
  - **Below the level it waits; it never overflows.** For work below its level a reserved computer is held
    (`holdOf` adds it with the reason, "reserved for urgent work only (placement.minPriority urgent; this work is
    normal)"): never picked, not even when nothing else has room, and not "room" for `decide_work queue` or the WRONG
    flag. Such a request is Queued, and its reason names the computer ("beast has room but takes urgent work only"). This
    follows `placement.hold`, not `placement.avoid`: an avoided computer takes work when nothing else has room, which is
    right for a preference, but a reservation that overflowed would reserve nothing. `placement.prefer` does not get past
    it either.
  - **Every placement reads it.** The Capacity block tags the computer `[reserved: urgent work only]` and reads `ROOM n% but
    RESERVED for urgent work only (placement.minPriority urgent): low, normal and high work does not go there`, its agent
    slot "…, urgent work only"; its "Next" lines are for low and normal work, and a last line, "Reserved by priority", says
    where high and urgent work goes next, game and non-game. `start_agent` refuses a request below a computer's level
    there, in a free sandbox or beside another agent, saying where to go instead, and `create_sandbox`'s note names the
    reservation. `message_agent` with a request the worker is not on yet (new work on its computer, in its session or a new
    one) is refused the same way. `stop_agent move_to` is refused when a request the worker serves is below the target's
    level, and the workers a coming build moves go only to a computer that takes all their requests. `decide_work queue`,
    the WRONG flag, the page and the capacity ping (`roomIds`, `RoomNow.reserved`, `AppState.reservedRoom`) count a
    reserved computer as room only for a request at its level. `list_machines` shows `placement: reserved for …`, and the
    dispatcher's prompt shows the setting in force ("pc RESERVED for urgent work only") with a pointer to
    `read_rules machines`, which carries the rule with lothsahn's words (the brief's character budget, w1158).
  - **The workers already there go on.** A worker on the computer whose request is below the level keeps running and is
    not moved, and its resumes (a usage hold, a restart, a check-in, a follow-up on its own request) stay where its sandbox
    is: `holdReason`, which every resume reads, reads `placement.hold` only. A request that already ran on that computer
    is not new work there, so `start_agent` takes it there again. `decide_work link` is for workers already doing the work,
    so it is not checked.
  - **Live view, release builds and timed work.** Their first lists (`placement.live`, `placement.build`, the small
    computers for timed work) order the computers a request may use, so a reserved computer is skipped for work below its
    level, saying so ("beast is held (reserved for …)"), like a held one. A release build declared with `build_plan`
    (`BuildPlans`' release target) counts as urgent: what reaches players is never kept off a computer by a reservation,
    and a computer cleared for it is held anyway.
  - Tests: `server/w1643MinPriority.test.ts` (each level, no overflow, a priority change, resumes, the Capacity block),
    `server/orchestrators*.test.ts` ("w1643: …": start_agent, message_agent, decide_work queue, the WRONG flag),
    `server/appConfig.test.ts` (set and clear).
- **Work that needs no Unity editor is placed by agent slot alone** (w1098, lothsahn, 2026-10-12: "Yes, please tell the
  dispatcher that.  Please update the rules to also indicate that--FFBox and FF Factory updates don't need unity editors").
  Which repositories: Final-Factory/ff-factory, Final-Factory/ffbox, the ff-agents plugin (Final-Factory/final-factory-agents)
  and any other repo that is not Unity. What does **not** block such a request: no Unity editor, no free game sandbox, and
  the editor and RAM-for-Unity limits (the 85% `RAM_BUSY_PCT` line is the game's, an editor's 8-12 GB). What still applies: the
  computer's agent limit (the agents mid-turn, what start_agent's queue counts: `machines.ts` `capFull`), a seat in some
  sandbox (`max_agents_per_sandbox` less the agents mid-turn there, or room to make a sandbox; a second agent in a busy
  sandbox is fine when the dispatcher says so (`start_agent` `extra_agent: true`; w1089): it works in its own clone in its temp folder, not in the sandbox's game tree, and its start never switches the sandbox's branch, w1607), the person's own Claude
  pool (a held pool queues the worker's first prompt, docs/vault.md), `placement.hold` (a held computer gets nothing) and
  `placement.avoid` (last). The test is `hasAgentRoom` / `agentBusyReasons` (`server/placement.ts`), side by side with the
  game test `hasRoom`; `roomNow` returns both, and `pickComputer(…, 'agent')` picks the computer (the most agent room,
  `placement.prefer` first, as for game work).
  - **Where it is said.** Each Capacity line ends with "agent slot: free (n of m mid-turn)" or "agent slot: none (reason)", and
    the block's last line reads "Next non-game work (needs only an agent slot, no editor, no free game sandbox): <computer> (why)",
    in `list_sandboxes` and `system_status`, beside the game line. The dispatcher's prompt carries the rule, with
    lothsahn's words.
  - **How a request is told apart.** `request_work` takes `repo` ("owner/name") and `needs` (`game` or `agent`).
    `WorkItem.needs` is decided **once, when it is filed**, and logged: `needs` as given; else from `repo` (the game's own
    repository is `game`, any other `agent`); else a guess from the title and the first 400 characters of the brief
    (`resolveNeeds`, `shared/capacity.ts`): a non-game repository named (ff-factory, ffbox, ff-agents, …) and no game word
    (Unity, a scene, a shader, a spec, the game repo) is `agent`, anything else `game`, the stricter. Placement never
    guesses again. A request filed before this has no `needs` and counts as `game`. The log line says which way it went and
    why, so a wrong guess is visible when the request is started.
  - **Wrong when it waits.** A non-game request queued while an allowed computer has an agent slot is flagged WRONG exactly
    like game work (`Orchestrators.flagQueuedWithRoom`, same test via `roomNow`); `decide_work queue` is refused for it
    ("lothdesktop has an agent slot (it needs no editor and no game sandbox, w1098)"). A game request is not refused for
    want of an editor-free slot.
- **The machine's Steam client** (w2459; `machine/steamClient.ts`, `shared/steam.ts`). Each daemon reads, at start and
  every 2 minutes, whether a Steam client is installed for its user, runs, and is signed in, as which account, and sends it
  as `steam_client` when it changed (and after each hello); the portal keeps it on the machine record (`Machine.steam`)
  after `sanitizeSteamClient`, and `list_machines` says it ("Steam: Lothsahn (signed in)"). It reads only Steam's own keys
  and files, never scanning a drive: on Windows `reg query HKCU\Software\Valve\Steam /v SteamPath`, that folder's
  `steam.exe`, `reg query HKCU\Software\Valve\Steam\ActiveProcess` (`ActiveUser`, the signed-in account's 32-bit id or 0
  when signed out, and `pid`, the running client's PID) and `tasklist /FI "PID eq <pid>"` to verify that exact PID is a
  live `steam.exe` (w10717: a stale `ActiveProcess` with a missing, dead, or reused PID reads as not running); on Linux
  and macOS Steam's `registry.vdf` (the same keys, cross-checked against `ActiveProcess\pid` when present) and `pgrep`.
  The display name and offline-mode setting come from `<Steam>/config/loginusers.vdf`, the entry whose SteamID64 is
  76561197960265728 + the account id; its login name (`AccountName`) is never kept, logged or sent. *Measured on
  LothDesktop (2026-10-28):* SteamPath `c:/games/steam`, ActiveUser 7155839 (SteamID64 76561197967421567), steam.exe
  running, persona "Lothsahn". The Linux and macOS paths (`~/.steam/registry.vdf`, `~/.local/share/Steam`, the Flatpak's
  `~/.var/app/com.valvesoftware.Steam`, `~/Library/Application Support/Steam`) are Steam's usual layout (a guess), not yet
  measured here. The daemon runs as the machine's own user, so HKCU is that user's Steam. It reads every 2 minutes, and
  also the tail of `<Steam>/logs/connection_log.txt` (connected or not) and the desktop session (locked or not): "Pair
  runs" below.
- **A computer's own gh login is its owner's; FF Factory neither uses nor reports it** (w11633, lothsahn: "Why are you
  complaining about no local GitHub?  We should only use GitHub from the vault"). The daemon's own git and gh, and every
  run, use a token from the vault ([vault.md](vault.md) 13.9).
  - **Where it shows.** `list_machines`: "GitHub: vault-lothsahn-github …abcd from the vault (works)", or "GitHub: NO WORKING
    VAULT TOKEN (why)" (`vaultGithubLine`, `shared/ghLogin.ts`). A worker's brief names its own token (`ghBriefLine`).
  - **What is gone** (w1463, w5932): the daemon's reading of `gh auth status`, its `gh_login` message (an older daemon's is
    dropped), the `gh-login` banner and system_status lines, and the placement rule for work that changes
    `.github/workflows`. A vault token can push the same files from every computer, so placement has nothing to choose.
  - **A 401 over ssh is not a bad login** (w5546): a Windows ssh session with key sign-in cannot read Credential Manager, and
    a Mac's ssh cannot read the login Keychain, so gh there sends no token ("The token in default is invalid", HTTP 401).
    The ops worker no longer uses a computer's login (w11641; [ops-worker.md](ops-worker.md), "Git and GitHub jobs").
- **Work that needs a Live view goes to BEAST first** (w1600, Ben, 2026-10-19: "can you prioritize beast for stuff that
  needs live view? live view is often too slow"; the w1466 Siege Carapace view had run at about 3 fps on lothdesktop). A
  Live view streams the sandbox editor's game to a person ([live-view.md](live-view.md)), so the editor's machine sets its
  frame rate.
  - **Which work.** Game work (never work that needs only an agent slot) whose worker started a Live view, or whose title,
    brief or people's notes ask for one (`needsLive`, `shared/capacity.ts`). A worker's first `live_view start` records it
    on the request (`WorkItem.liveView`, logged "it needs one from now on"): Ben asks for a view mid-request ("i want live
    view", w1468), so a field at filing would miss most of them. `list_work` says "Needs a Live view" on such a request.
  - **Where.** `config placement.live`, machine ids in order (`set_app_config placement.live`; unset: `beast`,
    `DEFAULT_LIVE` in `server/placement.ts`): the first with room for game work that is not held or avoided; else the
    general placement (placement.prefer, then by room), and the line says why. The Capacity block reads "Next Live view
    work (game work whose worker streams a Live view, w1600): beast (…)" beside "Next new game-repo work", and `start_agent`
    or `create_sandbox` placing Live view work elsewhere add the note. All other game work keeps `placement.prefer`.
  - **Moving one already elsewhere** (`stop_agent` `move_to`, `Agents.moveWorker`). A worker between turns (never mid-turn)
    is moved to a computer with room that is not held: its process stops, its view ends, its sandbox's uncommitted work
    is saved and pushed on its branch (w656), and each open request it serves is handed back by the w1532 route
    (`Orchestrators.handBack` with `to`): taken off it, Queued for that computer (`queuedFor.needs`), with the branch and a
    note carrying the view's materials, fps and width. The dispatcher hears "[ledger] MOVED (w1600)" with the steps
    (`start_agent` with the work_id and `branch` in a free sandbox there, w5278), and the new worker's
    handover says "Moved (w1600)" and what to stage. A conversation does not cross computers (Claude Code keeps its
    transcript on the old one's disk), so the request goes on in a new session; `PlaceAgain` still places a resumed worker
    only on its own machine.
  - **BEAST's bench lock.** Timed runs there hold the bench lock (`$FF_WORKER_ROOT/daemon/bench.lock` since w5545, taken through the daemon) for their whole length (the game repo's
    `scripts/bench/quiet_gate.sh`, w1438). The daemon reads it with its stats (`machine/benchLock.ts`; one older than 40
    minutes is a killed run's and does not count) and the Capacity line shows "its bench lock is held since HH:MMZ (owner):
    a timed run". While it is held, a worker on Live view work there is refused `unity start`/`restart` and `live_view
    start` with "Not now (w1600)" and waits (wake_me) for the lock: a Live view editor in play mode takes CPU and GPU the
    run measures, and a lower process priority would still share the GPU, so it waits rather than run lower.
  - **The exclusive turn closes the rest** (w1829, lothsahn: "When the exclusive lock is held, only that worker should
    be running. Players, editors, and other work should shutdown to allow for proper timing"). While another worker's
    exclusive ticket holds the lock, the daemon closes every other sandbox's editor (saved through the editor, never
    killed) and asks every other worker's player to quit, refuses Unity MCP calls into a closed editor with why, and
    starts the editors again in the next shared turn when the ticket goes, also when its holder is killed or overdue
    (`machine/benchTurn.ts`; docs/unity-lifecycle.md, "The exclusive turn").
  - **No players or clips beside a timed run** (w1750, lothsahn: "Why is the game player running if the worker has an
    exclusive lock on beast?"). While another worker's granted exclusive ticket holds a machine's lock, the shell guard
    refuses a command that starts a built player by its slot path or grabs the screen with ffmpeg, naming the holder and
    the end of its hold (`server/guard.ts` `checkBenchBusyLaunch`, `machine/benchLock.ts` `foreignTimedHold`). The
    worker's own session passes; dead, revoked, overdue, waiting and shared tickets never block. The game repo's
    `player_slots.py` (every scripted launch) and ff-agents `record_clip` check the same lock and can wait
    (`--bench-wait`, `FF_BENCH_WAIT_S`): the game repo's `Documentation/Bench-Lock.md`, "No players or clips beside a timed
    run". Tests: `server/benchBusy.test.ts`.
  - Tests: `server/placement.test.ts`, `server/benchLock.test.ts`, the w1600 case in `server/orchestrators*.test.ts`.
- **Builds run on BEAST first, and a coming build clears it** (w1606, Ben, 2026-10-20: "when you know builds are coming
  up, we also prioritize using beast for builds because its faster. so when it's coming time, move work off beast, or
  when apropriate, pause work and finish the build, then resume. make this a rule of FFF").
  - Which work: game work that builds a player, once its worker declares a build (`build_plan coming`,
    `WorkItem.build`) or when its title, brief or notes name one (`needsBuild`, `shared/capacity.ts`: "player build",
    "release build", "build a player"...; a bare "build" is not one).
  - Release builds only (w1628), and since w1639 only the urgent lane's (a normal release is FFBox's): a worker's own
    build gets no plan (`NOT_RELEASE`) and no BEAST preference.
  - Where: the Capacity block's "Next urgent release work (a quick or urgent release, w1639; …): beast (…)", from `config
    placement.build` (unset: `beast`, then `lothdesktop`, `DEFAULT_BUILD`), the first online one with room, never passed
    over for a timed leg in its bench queue (w1639; w1628 did), else the general placement. Timed work: "Next timed work", the smallest computer
    with room on the platform it names, BEAST last, never a computer that takes no timed runs (m5; `timedRank`, `pickTimed`, w1628, w1861, w1872; docs/orchestrators.md "Timed and exclusive-lock work").
  - A build declared coming holds its computer for new work at once (`Agents.placement()` adds `BuildPlans.holds()`),
    and when due moves its workers between turns elsewhere, pauses the ones that cannot move and asks the ones mid-turn
    to pause at a safe point; `build_plan start` goes at once (w1656: the paused workers' editors are stopped; the release's bench tickets go at its request's priority, `frantic` first after the turn running now, w4620, docs/orchestrators.md); `done`
    resumes them. The paused workers' resumes are held by `machineHold` (`BuildPlans.resumeHold`), not by the computer's
    hold, so the builder and a running Live view go on. Details: [orchestrators.md](orchestrators.md), "Builds clear BEAST".
  - Tests: `server/buildPlans.test.ts`, the w1606 cases in `server/placement.test.ts` and `server/orchestrators*.test.ts`,
    `server/w1628Placement.test.ts`.
- **A leg for a named computer is its own queue entry** (w1863, lothsahn, 2026-10-23: "Why did they hang if the m5 was
  free?"). That morning the dispatcher queued three m5 timing legs (w1789, w1785, w1788) while each request's own worker
  coded on BEAST or LothDesktop. The queue was the request's status (`queued`, `queuedFor`), and the next message to its
  worker (`linkWorker`: `active`; `stamp` drops `queuedFor` off `queued`) wiped it: w1785's in the same minute (06:46),
  w1789's at 07:10 (the journal's "no capacity ping" line named w1788 and w1789 at 07:10 UTC, only w1788 at 07:12). Neither
  showed Queued or WRONG, nor counted in "Next timed work", for hours after w1788's leg finished at 09:41 (3 of 3 m5
  sandboxes free at 15:15). Only w1788, which nobody messaged, stayed Queued; the WRONG flag caught it at 07:13.
  - Now `decide_work queue` with `needs` on an **active** request that has a worker records a leg (`WorkItem.legs`:
    since when, the computers, the note) and leaves the status alone. A request with no worker queues as before.
  - A leg outlives messages to its worker, that worker's reports and its PRs merging (`afterMergeReason`: "its leg for m5
    is queued and not started", so a merge does not close the request). It goes when a worker starts or is sent for the
    request on a computer it names (`linkWorker`, by the session's machine), or with `decide_work queue` `drop_leg`, or
    when the request closes (logged).
  - Shown Queued (`shared/workState.ts` `legLive`). While a named computer has room it is `Queued [WRONG: m5 has room]`,
    shown before every other state but mid-turn. Without room it comes after a person-wait, a bench wait or a gate, and
    before Working between turns.
  - `flagQueuedWithRoom` flags it after the same 10-minute grace, at most once an hour, telling the dispatcher to start a
    worker in a FREE sandbox there. The capacity ping lists it beside Queued requests.
  - The Capacity block names it on the computer's line ("the ledger holds a leg for it: w1789 (since 06:45Z)"). "Next
    timed work" counts it as that computer's queued timed work (`pickTimed`) and lists every held leg, with "has ROOM:
    start it now" where its computer has room.
  - Tests: the two w1863 cases in `server/orchestrators*.test.ts`.
- **A held leg keeps its place in the queue** (w5860, lothsahn's rule from w4620: every queue is strict priority, then oldest
  first). On 2026-11-26 w5833 (high) had a leg Queued for biscuit from 23:50Z while freed biscuit places went to later work of
  the same priority (w5855 at 00:04Z, w5859): no placement path read `WorkItem.legs`.
  - `Agents.legHoldProblem(machine, w, takes)`: a computer's next free sandbox (when the legs ahead are game work and as
    many free sandboxes are left as they need) or its next agent slot is held for the legs of other open requests that are
    ahead of `w` (higher priority, or the same priority and filed earlier, by `createdAt`). Higher work, the leg's own
    request and older work pass. It lapses `LEG_HOLD_MS` (30 minutes, a judgment) after that computer's room began
    (`roomFacts().since`), as the pair and timed holds do, so a leg nobody starts never keeps a computer idle.
  - Read by `start_agent` (refused for the dispatcher, with the leg to start first or drop), by `heldFor` (the room/WRONG
    flag, room moves, timed starts) and by `reclaimPressure` (a priority reclaim does not take a slot a leg ahead waits for).
  - The leg is not started by itself: its request usually has a worker running elsewhere, so a second one is the
    dispatcher's call (`start_agent` with `work_id`, `another_worker` when that worker still runs).
  - Moves (w2046, the agent-cap move, resume into another sandbox): a request's legs pin it like `queuedFor.needs` and
    `decide_work pin` do (`moveFacts` `pinned`; at 00:23Z the agent-cap move took w5857, Queued for beast or biscuit to
    keep it off lothdesktop, to lothdesktop/slot1), and `moveDecision` now skips a computer in `held` for work of either
    kind, not only game work.
  - A machine hold reaches placement and every move only through config `placement.hold` (`holdReason`): lothsahn's
    "Hold new work on LothDesktop" on w5814 was never set there, so nothing read it.
  - Tests: `server/w5860LegHold.test.ts`.
- **Pair runs are placed as one unit** (w1945, lothsahn, 2026-10-23: "Can we make the dispatcher smart enough so it queues
  work properly that requires running together across multiple machines and doesn't waste slots?"). That evening w665's
  worker d558ba14 held m3's only sandbox (so m3 took no work, and 15 requests read "WRONG: m3 has room") while the
  two-machine run of its PR #2340, w1936, sat Queued for a Windows or Linux pair; w1940's client leg on biscuit waited on
  w1898's host leg on lothdesktop, w1826's host on biscuit's client, each leg placed on its own and holding a sandbox while
  the other waited. A check that needs several computers at once (a host and its clients) is now one request, and its legs
  start together.
  - **Asking for one: `request_pair`** (a worker tool, `CATALOG.request_pair` in `server/launch.ts`; `Orchestrators.filePair`).
    `what` (a line), `brief` (what the legs run: branch or commit, scenario, what passes, where the result goes; each leg is
    a new worker), `legs` (1 to `PAIR_MAX_LEGS`, 4; default 1, or 2 when it names a reason to need computers at once: w4618, below), `cross_os` (why, only for the reasons the game repo's
    Determinism-Test-Strategy.md "Which machines" lists, w1692) and `timed` (a leg takes timing measurements; the only
    thing that makes a pair run timed, w3720: its words, notes and the timed runs they quote are never read for timing,
    `needsTimed` in `shared/capacity.ts`; decide_work `timed` sets or clears it while its legs have not started). It files a
    request (`WorkItem.pair`: legs, `for` the asking request and `forSession` its worker, `crossOs`, `timed`) for the
    asking request's people at its priority, needing a game sandbox per leg, and Blocks the asking request on its report
    (`blocked_on` `reports`). The w890 release ("it waits on another request", below) then frees the worker's sandbox as
    its turn ends, and the host leg's result (a line `For wNNN:`) resumes it. One open pair run per request: asked again,
    the worker waits on the one there is, unless that run is spent (below). The worker's brief says to use it, and never to hold a sandbox for a second
    machine's worker; a daemon older than the tool does not offer it (the portal sends a worker only the tools its daemon's
    catalog names).
  - **One leg by default** (w4618, lothsahn: from w4596's findings, r287). ffnightly.py's default lab (`lab.win.json`,
    `lab.linux.json`) runs an MP scenario's host and client on the one computer it runs on, so a second leg only repeats the
    first and waits for a second free computer: w4595 (the pair run for w4571, two legs of ffnightly MP scenarios on the
    default lab) had not started 2 h 14 min after it was filed, while w4609, one leg of the same commit, was done in 51 min.
    `request_pair` without `legs` now files 1 leg, or 2 when the request names a reason to need computers at once
    (`pairComputersReason` in `shared/capacity.ts`: `cross_os`, `steam`, `timed`, `split`, or `lab.pair-...`, `pair_relay`
    or a pair lab in its words, read without FF Factory's own w3697 sentence). A leg count passed outright (`legs`,
    `decide_work pair_legs`) is kept as `WorkPair.legsSaid` and stands. Each blocker-watch pass,
    `Orchestrators.cutDefaultPairs` cuts a Queued pair run of two or more legs whose legs never started, with no reason and
    no `legsSaid` (every run filed before w4618 included), to one leg, once: its log says "cut to one leg (w4618)" with
    what it was, and a line is added to its brief.
  - **A retry starts fresh legs** (w2041, Ben: "A retry of a pair run starts fresh legs on online machines"). w1976, the
    pair run for w1904's PR #2364, put its client leg on lothlaptop, whose Tailscale was stuck, then offline; the host leg
    said DONE with the check not run. w1904's worker asked again ("retry", "retry 2"), each ask joined w1976, and each was
    resumed at once by the old host leg's next DONE. Now `request_pair` on an open run that is **spent**
    (`Orchestrators.pairSpent`: a leg already said DONE, a leg's computer is offline or its worker errored, or the worker
    passes `retry: true`) cancels it (`supersedePair`: outcome "superseded by wNNN", a line to its live legs; placeAgain then
    frees them) and files a fresh pair run with no legs, `pair.retryOf` the old one and `pair.avoid` the computers it must
    not use: each old leg's computer that is offline, whose worker errored, or that never said DONE while another leg did
    (`pairFailedOn`), plus the worker's own `avoid` (computers it saw fail). `unfitWhy` keeps every leg off them, so room,
    the WRONG flag, the hold and the ping skip them, and `startPairLegs` refuses a leg there. The asker is blocked on the
    fresh run's report, so no report of the old run's legs resumes it. A run Queued, or running with every leg healthy and
    nothing reported, is still waited on (a worker that asks twice by mistake starts no second run); the answer names
    `retry: true` for a run that cannot deliver.
  - **A run that needs Steam goes only on computers signed in to Steam, a different account on each leg** (w2459,
    lothsahn, 2026-10-28: "Pair runs that need Steam lobbies go only to machines with a logged-in Steam client"). w2458,
    the pair run for the lobby-browser PR #2757, put its client leg on biscuit, which has no Steam client, and died at its
    Steam check; w2452 died with Steam signed out. `request_pair` takes `steam` (why its legs need Steam: lobbies, a Steam
    host or join); without it the need is read from `what` and `brief` (`mentionsSteam`, `shared/steam.ts`: a lobby, a Steam
    join, host, invite, sign-in, SteamMatchmaking; a bare "Steam" is not enough, a determinism pair names "the Steam
    development branch"), and `steam: "none"` says it needs none. A pair queued by hand with `pair_legs` gets the mark
    from its words the same way. The mark (`WorkPair.steam`) is in its constraints, and placement reads each machine's
    Steam client ("The machine's Steam client", below): `unfitWhy` keeps a leg off a computer not signed in (not reported,
    not installed, not running, signed out, offline mode), `pairRoom` takes one computer per Steam account, and
    `startPairLegs` refuses a leg there or two legs on one account ("Nothing was started."). When the whole fleet (offline
    and busy computers counted: what is left is capacity) has fewer pool computers signed in to different accounts than
    legs (`steamPairShort`, `shared/capacity.ts`), the run is **Blocked** on a `steam` gate, not Queued: on filing
    (`filePair`), on `decide_work queue` (refused, and the run blocked), and by the blocker watch's sweep
    (`Orchestrators.holdSteamPairs`) for one already New or Queued. The gate names each computer and what it lacks
    ("only lothdesktop ("Lothsahn") is: biscuit has no Steam client installed; m3's daemon has not reported its Steam client
    yet"), and the blocker watch clears it once enough are signed in; the run goes back to the dispatcher as New.
  - **Signed in means connected** (w2461, 2026-10-28: BEAST's Steam ran with its account set, but had been logged off
    since 2026-10-25 14:03:15 with `RecvMsgClientLoggedOff('Logged In Elsewhere')`, and every sign-in since failed with
    `'Try another CM'`). The daemon reads the tail of `<Steam>/logs/connection_log.txt` too (`steamConnection`,
    `shared/steam.ts`): a log-off or a failed sign-in after the last `'OK'` sets `SteamClient.notConnected`, and such a
    computer counts as not signed in (`steamSignedIn`, `steamLacks`: "beast's Steam client (slims) is not connected to
    Steam: logged off at ..."). No log, or no state line in it: the registry decides.
  - **A kick by another sign-in says so, in UTC** (w4638, from r294: LothDesktop's Steam was kicked off by
    `RecvMsgClientLoggedOff('Logged In Elsewhere')` at 2026-11-16 21:36:55 EST and never came back by itself; its status
    showed local stamps as UTC and counted 21 failed sign-ins where Steam's log said attempt 89). Steam writes its log
    stamps in the computer's local time; `steamStampUtc` turns them into UTC ("2026-11-17 02:36:55Z"). A client another
    sign-in kicked off opens connections but sends no sign-in, so every retry ends in `'Try another CM'`: it waits for a
    person. The daemon reads the tail of `<Steam>/logs/steamui_login.txt` too (`steamKickedAt`): a last
    `SetLoginState: WaitingForCredentials - Logged In Elsewhere`, or that log-off in the connection log with no `'OK'`
    since, reports "kicked by another sign-in at <UTC>; needs a person to reconnect". Other failures count Steam's own
    `(attempt N)`, since the 64 KB tail holds only the latest ones.
  - **A run whose legs click the game's menus goes only where the screen is unlocked** (w2459, lothsahn, 2026-10-28:
    w2460's rerun 2 put its host leg on m5, signed in to Steam, but m5's screen was locked, and the game's menus take no
    clicks on a Mac with a locked screen, so neither check ran). Every Steam pair clicks menus (its lobby); any other pair
    does when `request_pair menus` says what it clicks, or its words name a menu, a lobby, a click, a button or a dialog
    (`mentionsMenus`, `shared/desktop.ts`; `menus: "none"` clears it). Its own `menus` field rules and its words are read
    only without one; a mention its own clause rules out ("no menus", "no Steam, no menus", "without clicking", "doesn't
    click any menu") counts as none (w2648, `shared/mentions.ts` `affirmedMention`, the Steam reader too: w2631's "Direct
    IP, no Steam, no menus" kept it off m5 and m3 for about 3 hours). "none" is kept on the run (`WorkPair.noMenus`), so
    the dispatcher's queue never reads its words back. A run whose legs never started is re-marked: its worker asks
    `request_pair` again with `legs` or `menus`, or the dispatcher passes `decide_work` `pair_legs` (2 and up) and
    `pair_menus` with any action (queue on a Queued run only re-marks it). The daemon reports its desktop session beside
    its Steam client (`steam_client`'s `desktop`): on macOS `CGSessionCopyCurrentDictionary` through osascript (the
    dialog watch's `SESSION_SCRIPT`, `machine/macDialogs.ts`: `CGSSessionScreenIsLocked`, `kCGSSessionOnConsoleKey`), on
    Windows whether `LogonUI.exe`, the lock screen, runs (`tasklist`); Linux and older daemons report none, which locks no
    computer out. `unfitWhy` and `pairRoom` skip a locked computer ("m5's screen is locked, and its pair run clicks the
    game's menus (its Steam lobby), which take no clicks there"), `startPairLegs` refuses a leg there, and `list_machines`
    shows "screen: locked". A locked screen is no Steam gate: the run waits Queued for an unlocked computer. *Measured on
    LothDesktop (2026-10-28):* Steam connected, the screen unlocked (no LogonUI.exe).
  - **A run that loses a leg mid-run is re-queued whole** (w2304, lothsahn, 2026-10-26: "when one leg is stopped
    (player-yield or a move), re-queue the pair instead of stalling"). w2276, the pair run for w2263's PR #2607, had its
    client leg on lothdesktop stopped by the w1894 player-yield at 09:24Z (lothsahn started playing; the yield closes
    editors and asks players to quit); the host's run broke after 26 heartbeats, both legs ended "needs a new client
    machine", and it sat Stalled for over 2 h. w2271's live client leg was moved alone by the w2046 move three times
    (09:14Z, 09:45Z, 11:04Z), each cutting the run. A run is **under way** (`livePair` in `server/work.ts`) while it is open,
    its legs started and none of this attempt's legs has said DONE (a DONE from an earlier attempt's leg does not count, w2305).
    - **The sweep** (`Orchestrators.requeueBrokenPairs`, run by the blocker watch each minute) finds a leg broken: a person
      plays Final Factory on its computer, or is in the grace after (`personPlaying`, `MachineManager.personPlayOf`); its
      computer is offline `PAIR_OFFLINE_MS` (10 min); its worker is gone; it was taken off the request (`movedOff`); or its
      sandbox went to other work (`placeReleased`), which ended what it ran there.
    - **The re-queue** (`Orchestrators.requeuePair`): every leg is taken off the request and stopped at once, mid-turn or not
      (w2305: retired at its turn's end, w2276's host 9a4452ce kept working in beast/slot1 after the re-queue), `pair.started` is cleared, the yielding or offline computer joins `pair.avoid`, and the request is
      Queued for capacity (never Stalled; the asker stays Blocked on the same run's report). The dispatcher gets "[ledger]
      PAIR RE-QUEUED (w2304)" and starts every leg again with new workers, together. The log line reads "re-queued as a pair
      run (w2304, 1 of 3; its 2 legs start fresh together, not on lothdesktop): <why>. Old legs stopped: <session (sandbox)>
      ...". At most `PAIR_REQUEUE_MAX` (3) times per run; past it the log says "not re-queued again (w2304)" once and a person
      looks.
    - **A leg's sandbox is held until the run is over** (w2305, lothsahn, 2026-10-26: "a sandbox that holds a live pair-run leg
      is never released to other work while that pair run is in progress"). Right after w2304 deployed, the release took
      sandboxes from healthy legs and the sweep re-queued both runs under way: w2276's client e5dcf0d3 (12:39Z, "it waits on
      w2276: its worker 9a4452ce works on it", its own host) and w2298's host 7d3bf3b8 (12:50Z, "its check-in at 13:06 UTC is
      for work that is over: its request is with another worker now (w2298: e33e6f40)", its own client). `Agents.pairHold`
      (`pairLegOf` in `server/work.ts`) makes the release pass (`releaseStep`) neither stop nor release a leg of a run under
      way, whatever its check-in, its wait on its partner or its idle time say; `workOver` and `waitOn` read the partner legs
      as the same work, never "another worker". list_sandboxes's kept line names the hold.
    - **No lone leg moves.** The w2046 move never moves
      it (`moveDecision`: it stays, "a pair run under way (w2304)"; once its sandbox went to other work anyway, `requeuePair`
      decision: the whole run is re-queued and its message is not delivered). A paused computer's hand-back (w1532) of a leg
      re-queues the whole run too. Once a leg has reported, the run is over and these rules no longer apply.
    - Tests: the four w2304 cases in `server/orchestrators*.test.ts` (the yield, the cap, the kept sandbox, the move), the
      w2304 case in `server/resumeMove.test.ts`, and the w2305 replays of w2298 and w2276 (no release, no re-queue) and the
      old legs' stop.
  - **One pair run per pull request and commit, and its result reaches whoever waits on it** (w2057, lothsahn, 2026-10-24).
    w1936, the hand-filed pair run of w665's PR #2340, passed at 12:55 on 10-24, but w665's worker d558ba14 was never told:
    it had filed nothing (its report said "waiting on a Windows or Linux pair worker to run `MP-lowore-pin-pair` for PR
    #2340"), so nothing tied the two, and at 15:58 a second run of the same PR was queued. Code: `server/pairRuns.ts` (which
    PR and commits a run checks), `Orchestrators.filePair`, `pairFinished`, `finishedTwinOf`, `resumeGatedWorker`.
    - `request_pair` takes `pr` ("#2340" or "owner/repo#N"; else the PR its `what` or `brief` names, else the request's one
      open PR) and `commit` (the head commit the legs run, 7 to 40 hex), recorded as `pair.pr` and `pair.commit`. A run filed
      by hand is matched by the PR its title, constraints or brief names and the commits its title, brief, outcome or legs'
      DONE reports name.
    - **Open run of the same PR** (another request's, or filed by hand): the worker joins it, blocked on its report; nothing
      is filed. **Finished run of the same PR and commit**: nothing is filed, the answer carries its result and the request
      is not blocked (`retry: true` files one anyway, for a run that could not have checked the change). Finished runs of
      the PR but no `commit` given: refused, asking for it. Another commit: a fresh run.
    - **The result is delivered.** A worker gated on the run is resumed by its gate, and the resume carries the host leg's
      result from its `For wNNN:` line (`pairResult`) unless the cleared reason already shows it. When the run closes as
      done, every open request it serves and was not gated on it (filed for, named in `relatedIds`, or with an open PR the
      run checks: `pairServes`) has its newest worker resumed with "[ledger] Pair run wNNN ... has finished ... Its result:
      ...", or the dispatcher is told to start one. `pair.told` keeps each request told once.
    - **A pair run named without a wait word is caught too** (w4225, lothsahn, 2026-11-14). w4207's worker e14a483b ended
      its turn with "w4207: still open: pair run, stills and CI on PR #3628 before the merge" and "w4207: ready for the pair
      run", filed nothing, and the request sat Stalled 2 h: `pairWaitLine` needs a wait word. `Agents.pairWaitNudge` now
      reads every status line (`statusLinesIn`: still-open and "ready for" lines) with `pairStepLine`; a worker told once that
      stops again with none filed goes to the dispatcher (`Orchestrators.pairStepToDispatcher`, "PAIR RUN NOT FILED").
      `Agents.readyLegQueue` queues a "ready for stills, needs a non-m3 computer" leg on the other game computers
      (`otherComputerOf`, `queueReadyLeg`). Test: `orchestrators*.test.ts` "w4225: w4207 as it happened".
    - **The dispatcher drops a repeat.** `decide_work queue` with `pair_legs` is refused on a request that repeats a finished
      run of the same PR and commit (and notes a finished run of the PR on another commit). `pair_legs 0` clears the mark of
      a pair run whose legs never started (with `queue` on a Queued one it stays Queued as single work). `done` on a pair run
      that never had a worker and repeats a finished one closes it with that run's result as its outcome and tells whoever it
      serves (no worker DONE is needed for it).
    - **A report that waits on a pair run with none filed** (`Agents.pairWaitNudge`, `pairRuns.ts` `pairWaitLine`): a
      still-open line such as d558ba14's, on a request no open or finished pair run serves, gets the worker told at once,
      once per request, to call `request_pair` (a wait "on the orchestrator to run" it is the w1841 own-work nudge's). A nudge,
      not an automatic filing: the run needs what only the worker knows (branch, commit, scenario, what passes), and a run
      filed from a report line would put two computers' workers on a guess.
  - **Starting one: `start_agent` with `pair_sandboxes`** (`Agents.startPairLegs`). `sandbox` is leg 1, the host, and
    `pair_sandboxes` the other legs, each a FREE sandbox on another computer. Every leg is checked before any starts (online,
    FREE, `placement.hold`, `placement.minPriority`, no timed legs where no timed runs go, the Mac rule below) and a refusal
    ends "Nothing was started"; then each starts with the same prompt plus a section saying its leg and where the others
    are. A leg that fails to start stops the legs started before it, so no sandbox waits for a pair that is not running.
    The request records `pair.started` (when, each leg's session and sandbox, leg 1 first). A pair request is refused
    without `pair_sandboxes` (one leg alone), and two legs on one computer are refused. A request not filed as a pair can be
    started as one by giving `pair_sandboxes` (a cross-OS pair is asked for with `request_pair`).
  - **Marking one filed by hand: `decide_work queue` with `pair_legs`** (2 to `PAIR_MAX_LEGS`). w1936, Ben's two-machine
    sync run for PR #2340, was filed with `file_work` and so carried no `pair`: after the w1945 deploy it was still
    flagged WRONG for each single free computer. Queued with `pair_legs`, a request gets `WorkItem.pair` and from then on
    its room, WRONG flag, capacity ping and hold read all its legs; a refused queue marks nothing.
  - **FF Factory's own pair run** (`pair.portalRun`, w11661): the nightly Steam lobby test is started, told "go", judged
    and closed by FF Factory alone; `message_pair`, `start_agent` and the retries below refuse it
    ([intake.md](intake.md#the-nightly-steam-lobby-test)).
  - **Talking: `message_pair`** (a worker tool, `Agents.messagePair`): a leg's message reaches every other leg's worker of
    its started pair run, as a message that resumes a leg that ended its turn (where the host listens and on which commit,
    that a client joined, that a leg failed).
  - **Which computers.** Legs go on any free computers, any OS (w2282, lothsahn: "Not windows by default, any OS. Being
    particular about a machine or OS limits the fleet we can use."). A Mac may be the host (leg 1), never a client (a Mac
    refuses a multiplayer client, w665: the game's `player_slots.py` refuses it), and a Mac with room hosts first, which
    leaves the other computers for work a Mac cannot take. A cross-OS pair also needs its legs on two operating systems.
    A pair is not timed unless request_pair says `timed`; only then do its legs stay off where no timed runs go (the m5). No leg of any pair goes to a computer that runs no game
    players (the m3, w4621).
    Pair runs filed before w2282 say "on computers that are not Macs": the store rewrites that text when it loads the
    ledger, and drops the computers the dispatcher queued a request_pair one for (`server/store.ts`, `repairText`). `placement.prefer`, holds, reservations and exclusive bench tickets are as for any work: each leg
    is a game worker in its own sandbox, and a timed leg takes its ticket as every timing run does. Code: `shared/capacity.ts`
    `pairRoom` and `unfitWhy`.
  - **Room for a pair is room for all its legs at once.** `roomForWork` (`server/placement.ts`), the Queued line
    (`shared/workState.ts` `queuedLive`), the WRONG flag (`roomEnough` on the room that has stood), the capacity ping and
    `decide_work queue` count a pair as room only where as many computers that fit have room at the same moment; fewer read
    "queued for capacity (a pair run of 2 legs, on any computers, any OS (a Mac only as the host, leg 1)): a pair run of 2
    legs needs 2 computers with room at once, at most one of them a Mac (the host), and only biscuit has room it fits". With room for all legs the ping and the queue refusal say to start its
    legs together, naming a pick.
  - **Not starved by single work** (`Agents.pairHoldProblem`). While a pair run is Queued, a computer's LAST free sandbox
    that the pair fits is held for it from newer game work of no higher priority: `start_agent` refuses it there, naming the
    pair. A computer with two free sandboxes still takes single work, and work of higher priority goes first (a person's
    "Start now" makes a request urgent). Without this each sandbox that frees goes to the next single request, and a pair,
    which needs two at the same moment, waits for a coincidence.
  - **One plan, one waiting pair** (w3530, lothsahn: "waiting two-player tests get the next free sandbox"; `Agents.pairPlan`).
    The holds are planned across the fleet at once: first each Queued pair that can start now on computers no earlier pair
    took (by priority, then the oldest) takes one per leg, by `pairRoom`'s pick (a Mac only hosts, a cross-OS pair spans two
    systems, a timed pair never takes m5); then the first pair that still cannot start holds up to its legs less one of the
    computers left, and no other pair holds anything. A pair the computers that are up could never complete is skipped
    there (`pairCanFinish`, server/placement.ts: every online computer not held or paused that unfitWhy lets a leg on, busy or
    not): live after #878, biscuit was held for urgent w3347, whose only other computers were m3 (offline) and lothlaptop
    (paused by hand), while w3467 and w3469 held nothing. So the head pair's holds add up until its last leg frees, and a pair
    that could complete on room the head pair holds takes it. Before w3530 each computer was held for the oldest pair that
    fit it alone: on 2026-11-08 beast waited for w3460 (timed, which m5 does not take) and m5 for w3469, both holds lapsed,
    and of about ten Queued pairs one ran (w3347 Queued 17 h, w3392 13 h). A younger pair's `start_agent` is refused on a
    computer held for an older one, and FF Factory's own timed-leg start (w2055) does not take a held sandbox either.
    Urgent single work still beats a normal pair (a person's "Start now"); single work of the pair's priority waits behind
    it only if it is younger. A released worker resuming its own work (PlaceAgain, w640) is not held off a computer the
    waiting pair holds: its work began first. But a sandbox that would start the pair it yields (w3588, `Agents.pairWants`,
    read once a placeAgain pass as `pressure` is, and `yieldsTo`): a released worker of no higher priority than the pair
    neither claims it for a queued message nor holds it again for a near check-in, and its Queued line says the pair takes it
    first. `reclaimPressure` leaves pairs out, so before w3588 the check-in re-hold always won: beast/slot1, released at
    05:34:53Z on 2026-11-08 with w3562 (high) holding biscuit for its other leg, went back to d3f81fb1 at 05:35:15Z, and the
    pair waited until 06:07Z, when beast/slot1 and biscuit/slot2 freed in the same pass. The plan holds nothing in memory: it
    is read from the ledger and each computer's room every time, so a portal restart keeps it (biscuit was held for w3562 at
    05:21Z and again at 06:03Z around the 05:22Z restart; the lapse time moves later, as the room's start is read again).
    A room move (w2046, a worker whose resume waits for room moved to another computer; w2544, off a long-away one) does not
    take a held sandbox either (w3601): `Agents.moveFacts` reads each other computer's hold as `start_agent` does
    (`heldFor`: the pair hold, then the timed one) into `MoveFacts.held`, and `moveDecision` counts a held computer unfit for
    game work, so the move waits and its Queued line names the hold. Before w3601 biscuit/slot2, freed at 07:30:39Z on
    2026-11-08 while beast was held for w3573's other leg, went to w3335 by a room move at 07:31:05Z, and the pair waited
    until 07:54Z.
  - **Bounded** (w1983, w3530). A hold lapses `PAIR_HOLD_MS` (45 min since w3530, 20 min before) after that computer's room
    began or the pair was Queued, whichever is later, while the pair still cannot start (its refusal says when: "the hold
    lapses at 04:12 UTC"). 20 min was shorter than the gaps between frees on 2026-11-08 (23 and 37 min), so no hold met its
    partner. Work whose needs name that computer alone is never
    held off it. Unbounded, it starved everything: lothlaptop/slot1 sat free from 02:50Z to 03:52Z on 2026-10-24, held for
    w1970 and then w1981, while lothsahn's w1789 ("Move one timed run to LothLaptop") waited for it. A pair that can start
    now is held whatever the time: start its legs first.
  - Tests: `server/w1945PairRuns.test.ts` (the room rules, the Queued line), the w1983 hold case and the w1945 cases in
    `server/orchestrators*.test.ts` (request_pair blocks the asking worker and its sandbox is released, both legs start
    together and never one alone, a Mac is no client, message_pair, the hold, the WRONG flag and the queue; w2041: a retry of
    a spent run, `retry: true` and `avoid`; w2057: joining an open run of the PR, the finished-run answer, the result reaching a
    worker that filed nothing and one gated on its run, `pair_legs 0` and a repeat closed as done, the pair-wait nudge),
    `server/pairRuns.test.ts` (w2057: the PR, commit and wait-line matchers), `server/ledgerSweep.test.ts` (w2041: a DONE leg is told once), and in
    `server/machineSandboxes*.test.ts` the asking worker stopped and its sandbox released FREE by the release pass.
- **The rule** (the dispatcher's prompt): new game-repo work (code, tests, Unity, built players) goes where the
  Capacity block's last line says, even when a sandbox on the other computer is free. Discord posting as Max pins no
  computer: any worker posts with `post_as_max` and FFBox posts (w901, [ffbox.md](ffbox.md#posting-as-max-w901)). A computer that is avoided or not next keeps only what needs it: `F:\ffsb\_review`, a brief that pins it
  (FF Factory's own repo and its deploys are no longer such a pin: that work goes by agent slot, above). A worker going on in its own sandbox stays
  there, and running workers are never moved; one between turns on Live view work moves with `stop_agent` `move_to` (above), and a build declared coming moves or pauses the workers on its computer (above).
- **Released sandboxes** (w640, Lothsahn on 2026-10-07: "Can we not reserve slots for workers that resume a long time
  from now?"; `server/placeAgain.ts`). That afternoon LothDesktop's slot1 counted as taken with no live agent, only two
  stopped workers whose check-ins were the next day, and five more sandboxes on BEAST and LothDesktop were held the same
  way while w635 and w637 waited for one.
  - **The rule.** A worker in a machine sandbox that is stopped with its check-in more than **30 minutes** away
    (`RELEASE_AFTER_MS`), or with a check-in still ahead for work that is over (its requests closed or handed to
    another worker, as the idle reaper reads them: w598's and w520's stale check-ins), releases its sandbox, checked
    every minute. w656 (Lothsahn, 2026-10-07: "Yes. Do both", after every sandbox was held while BEAST had 3 of 6
    agents and LothDesktop 3 of 10) adds four more (`releaseWhy` in `server/placeAgain.ts`):
    - **its requests are closed** or handed on: released at once, whatever its check-in or w613 hold (w615's worker
      held BEAST's slot4 after w615 was done);
    - **its daemon went away under it** (`heldSince`, w613): released **30 minutes** later (`HOLD_PLACE_MS`, a day
      before), unless a check-in within 30 minutes or a message resumes it first;
    - **Idle with nothing pending** (alive, no check-in, no job, nothing queued or unanswered; w650 waiting for a
      deploy, until w890: a worker that waits on a deploy or a person the ledger knows of now releases at once, below):
      stopped after 30 minutes without activity, with a line in its transcript, and marked `releaseDue`;
      the idle reaper's stops (an hour idle, or its request over) are marked the same way. A message resumes it;
    - **it waits on CI** (w846, lothsahn on 2026-10-10: "When they're waiting for GithubCI with their unity editors
      off, they should free the slot"; at about 04:20 UTC BEAST had 0 of 5 sandboxes free, three of them held by w836,
      w834 and w833 polling CI with their editors stopped, while six requests queued for BEAST): released **at once**,
      whatever its check-in, when every open request it is the latest worker on is Blocked with a **CI gate**
      (`Agents.ciWait`), its editor is **stopped**, no batch run of that sandbox is in flight and its branch has **no
      commit its remote lacks** (`ciReleaseWhy`); the usual rules below still hold (clean worktree, or its uncommitted
      work saved and pushed first). Alive between turns, Idle or with only a check-in, it is stopped first (`releaseDue`).
      The gate is the signal, never a check-in's words: a worker gets onto it with `blocked_on` and `prs:
      ["ci:owner/repo#123"]` (its checks finishing, green or red; its brief's "Waiting on CI" says to, instead of polling
      with `wake_me`), or the dispatcher's `decide_work block` on CI. While its CI runs it does not take the sandbox
      back. The blocker watch reads the checks every 2 minutes; when they finish, green or red, the gate clears and the
      worker is resumed within a minute, its own check-in handed back (w829) or, with none, a new one (w846,
      `Orchestrators.resumeGatedWorker`). **Urgent and frantic work keeps its sandbox** (w5260, below): none of these
      waits releases it. **A PR that cannot get CI** (w907, lothsahn: "Yes, file that and fix the CI merge clash"):
      w890's PR #283 waited an hour behind a `ci:` gate because its push after merging main had silently failed, so the PR
      head stayed on a commit that conflicted with main in CHANGELOG.md, and GitHub runs no CI on a conflicted PR. Three
      guards, reading only what the portal's token can (Pull requests: read; no Checks, no Actions): (1) `blocked_on` with a
      `ci:` PR reads the PR first (`Agents.ciWaitProblem`) and **refuses** it, recording nothing, when it conflicts with its
      base or when its head is not the commit the worker passes as `head` (`git rev-parse HEAD`: the push did not land);
      with no `head` it records the wait and **warns**, and so it does when the PR cannot be read; (2) the blocker watch
      reads each waited-on PR's head and mergeability every 2 minutes (`ghPrHealth`, `gh pr view --json
      state,mergeable,baseRefName,headRefOid`; `UNKNOWN`, GitHub still working it out, counts as no conflict) and clears
      a `ci:` gate at once, resuming the worker, when the PR conflicts and no check has started: "PR #283 conflicts with
      main (CI can't run): merge main in, resolve, push, and wait again" (also in the request's log; checks already
      running keep it waiting); a `pr:` gate its worker set itself clears the same way on a conflict, only when its request
      owns the PR (w3572, `ownsPr`: the ledger links it, its description has a `Request:` line naming the request, or a
      `Part of:` one when no `Request:` line names anyone, or its head branch is the request's); a dispatcher's does not,
      nor one on another request's PR, which stays Blocked until that PR merges or closes, while **one** request is told,
      once per head commit (`BlockerWatch.tellPrConflicts`, `Orchestrators.tellPrConflict`; ffu#397, w3445's, woke w3423
      and five other waiters three times an hour to resolve it): an open owner with a live worker (its `Request:` line
      first, then the one updated last), else the parent a `Part of:` line names (`partOfPr`) if it has a worker, else
      the owner's log; never the parent while the owner has a worker, and nobody when an owner already waits on the PR
      itself. The log line names who was told and who not, and why. When two or more requests' gates on one PR would
      clear at once (red CI, a conflict), only one is woken (`BlockerWatch.oneWakePerPr`: the owner, else the newest
      `blocked_on`) and the others' gates become a `pr:` wait for that PR to merge (`Orchestrators.handPrGate`), with a
      log line saying who works on it. That wait stays its worker's own (`setBy`) and never holds back its other results
      (w11607, docs/orchestrators.md). Learned (w5845, 2026-11-25): ffu#1140 (w5476's, M6.13 blueprints, `Request: w5476`
      and `Part of: w2895`) and ffu#1097 (w5472's, M6.6 turrets) conflicted, and the notice went to the planner w2895's
      worker 00d724a6 as "w2895's" while w5476's own worker was on #1140 and w2895's other worker was already merging main
      into #1097: a `Part of:` line names the parent planner, not the PR's owner, so it never routes a notice while a
      `Request:` line names someone (tests "w5845: replay of ffu#1140" and "of ffu#1097", `server/orchestratorsGates.test.ts`). Never a merge wait that deadlocks (w6446): a request that reviews the PR (`reviewsPr`: its title or brief says review, re-review or independent check of that PR number, or its title says review and it is related to the owner; not one that "addresses" or "fixes" a review, and never an owner) is woken with the owner instead, and so is a request the owner waits on (`BlockerWatch.waitsOn`: its gates, a merged request followed to the one it merged into, or its idle worker's words), each logged "… is woken with wN, not set to wait for it to merge (why) (w6446)". The merge wait keeps the request it was handed to as its `holder`, and `waitCycles` counts it (or, for one set before, the "(wN works on it, w5845)" in its words) as a wait on that request, so a cycle formed later (the owner blocked on the waiter's report after the hand-off) is a CYCLE the next look breaks by dropping the merge wait first. Learned (w6446, 2026-11-27): w6102, the independent review of ff-factory #1368, and w6090, the re-review of #1366 (with w6105 merged into it), each waited a day for the PR they review to merge while its author waited on the review (tests "w6446: …" in `server/blockers.test.ts` and `server/orchestratorsGates.test.ts`); (3) it also clears when no CI run exists for the PR's head (`none` from the
      checks or Actions read) `CI_NO_RUN_MS` = **10 minutes** after the portal first saw that head: the run for #283 was
      created 18:30:39Z for a push made seconds before (measured), so ten minutes is far past any start-up and short
      against the hour lost. It needs the checks to be readable to tell "no run" from "unread" (the w829 15-minute
      clock still covers unreadable ones). While githubstatus.com reports an open Actions or Webhooks incident, this
      clear holds (w7760): the request's log names the incident and its link once, the head's CI reads back off to every
      10 minutes; a run that appears is waited on as ever, and with still none the worker is woken 10 minutes after the
      incident ends (6 hours from the push at most); a status page that cannot be read changes nothing. A run at the head
      that the pull request's checks do not list, such as one started by hand (`workflow_dispatch`), is that head's CI,
      running or finished (never green for merge on green: the worker merges) ([orchestrators.md](orchestrators.md), the `ci:` wait, item 6). It is then placed again like any released worker: its own sandbox if it is
      still free, else another free one **on the same machine**, switched to its branch, so red CI gets it a sandbox to
      fix in. Never another machine: its conversation lives there (the Claude Code session file), and placement rules
      are not touched;
    - **it waits on a deploy, a person or another request** (w890, lothsahn on 2026-10-10, after w889 held m3's only
      sandbox, so m3 showed BUSY, for hours after its PR #281 merged while it waited on Ben's go for the portal deploy and a
      GitHub token permission: "Why is w889 holding a slot?  It's done with its work and it should free the slot.", and
      "We should not wait for a worker waiting for a deploy.  Update FF Factory to free the slot immediately once work is
      done--once the deploy has happened, the worker can get rescheduled by the dispatcher"): released **at once**, the way
      the CI wait is, not after 30 minutes idle (that rule, "Idle with nothing pending", stays for a worker that waits on
      nothing the ledger knows). The signal is the ledger's own live state (`Agents.waitOn`, from `workLive`), and it holds
      only when **every** open request the worker is the latest worker on waits on one of: a **Blocked** request whose gates
      are all a `deploy` (the portal or a machine's daemon), a `request` or a `pr` merging (set by the worker's `blocked_on`,
      `deploys: ["portal"]` for a deploy, by the dispatcher's `decide_work block`, or by the ledger cleanup on a merged
      request whose only step left is a deploy); or **Waiting on input**, a person (its `waiting_on_person`, "still open:
      waiting on Ben to …" in its report, or a question); or, since w1944, its own still-open line waits on another request
      ("waiting for w1761 to report"), the orchestrator, or a worker only the dispatcher starts ("waiting on a Windows or
      Linux pair worker"), with no block declared (`otherWorkWait`, shared/workState.ts). lothsahn, 2026-10-23: "Why is m3
      not taking work when there's stuff to do?": d558ba14 (w665) held m3's only sandbox idle from 22:15 to 22:45 UTC with
      "still open: waiting on a Windows or Linux pair worker to run `MP-lowore-pin-pair` for PR #2340" and no `blocked_on`,
      while 18 requests waited Queued, until the 30-minute idle release; a worker started there 95 s after it. Since w1983,
      also **another worker of the same request at work on it in another sandbox** (`Agents.otherWorkerOn`: lothsahn moved
      w1853's timing A/B to m3 at 03:58Z on 2026-10-24, and its LothDesktop worker 33bc6316 sat idle in lothdesktop/slot3
      waiting for it). And a worker a request was **moved off** (`stop_agent move_to`, a hand-back, a new session:
      `WorkItem.movedOff`) has its work over (`Agents.workOver`), so the check-in it set before the move no longer pins its
      sandbox (w1789 moved from 2e29f29e to LothLaptop at 03:49Z, and lothdesktop/slot5 stayed held by its 04:14 check-in).
      Each is placed again when it resumes, like any released worker. The worker's own `waiting_on_person` counts for **every** request it
      is the latest worker on, at once (found live on w890, 2026-10-10 19:50Z: started for w1 and then sent w2, the ledger
      read it as working on w2 only, w1 never read Waiting, "every request waits" failed, and biscuit/slot3 stayed held
      with the worker Idle after it had declared it waited on lothsahn). Not a time, a machine, a usage limit or a lock (they clear by
      themselves or are about this machine), and not CI (its own, stricter rule above). Unlike CI, a running editor does not
      keep it (nothing is about to be read or fixed in it, and the placement that takes the sandbox stops the editor first,
      as for every release). **Except a Live view** (w1582, Ben on 2026-10-19: "The live views aren't working"): a worker
      whose Live view is up while it waits on a **person** keeps its process, its sandbox and its editor for
      `LIVE_HOLD_MS` (12 h) after its last activity (`Agents.liveHold`; the idle reaper's `keepIdle` too), so the person's
      words reach it at once; past that, or when its sandbox is released any other way, the view ends with the release and
      its next message asks it to stage the view again ([live-view.md](live-view.md), "While it waits on you"). **Nor a leg of
      a pair run under way** (w2305, `Agents.pairHold`): it keeps its sandbox until the run is over or re-queued ("Pair runs
      are placed as one unit"). Never
      released (`waitReleaseWhy`, `keptWhy`): uncommitted or untracked work its daemon cannot
      save and push first, a branch with a commit its remote lacks, a Unity batch run of that sandbox in flight, another
      agent working there, a message queued for it, a worker mid-turn, with a permission open, or with a background job or
      unanswered message it needs (`keepLive`). Alive between turns it is stopped first (`releaseDue`), and the release pass
      runs again 5 seconds later (`PlaceAgainDeps.soon`), so the sandbox frees within about a minute of the turn's end (the
      first pass is at most a minute away, the second 5 seconds after it; was up to 30 minutes plus a minute). Measured live on the portal's log (2026-10-10), before `releaseDue.workedAt`: stop to release took 2 minutes on every worker (stopped 19:29:40Z, released 19:31:40Z for w890's worker; w913's, w914's and w873's alike), because the stop's own transcript line made the git state "older than the last activity" until the daemon's next 2-minute read; the stop now records the last work and judges the git state against it. While it
      waits it does not take its sandbox back for a near check-in. **Resuming**: a person's message, its check-in, or the
      block clearing places it again like any released worker (its own sandbox if free, else another free one on the same
      machine, switched to its branch). A `deploy` gate clearing (a different commit runs there: `blockerVerdict`) resumes
      its latest worker within a minute with a note to do the check that comes after the deploy
      (`Orchestrators.resumeGatedWorker`), with no dispatcher round trip. The ledger cleanup's deploy block (a merged
      request whose only step left is a deploy) used to close the request on the deploy; when the worker's report puts a
      check of its own after the deploy ("then I verify a live PR read and the health check", w889's), the cleanup now
      resumes the worker for it instead (`postDeployStep`, `Orchestrators.resumeAfterDeploy`) and the request closes on its
      report;
    - **several stopped workers in one sandbox**, each with its own release due, no longer keep it for each other
      ("agent … works there too"): they release it together, and when they resume each is placed back on the shared
      branch, the second joining the first.
    - **an agent on a seat beside it** (w4608, lothsahn's: a stopped w4591 timed leg was announced as moving to a free
      sandbox, yet resumed in lothdesktop/slot2 because w4397's FFU agent sat there on a seat). A seated agent works in its
      own clone, so it keeps nothing (`keptWhy` skips `agentOnly`), and `switch_branch` never waits on its turn, on the
      portal (`Agents.switchBranch`) nor the daemon (`seatSessionIds` on the `switch` message). `stop_agent` now says
      whether the sandbox is released or what keeps it, and `message_agent` to a worker between turns says where it
      resumes (`resumeWhere.ts`): "NOT another" while its sandbox was never released, "Not moved yet" while a move is
      under way, and "now runs in" only once it is recorded in the new sandbox.

    A worker with its release due keeps its sandbox until the pass releases it (`holdsSandbox`), also past its hold,
    so new work never starts on its branch or over its files; a released one is placed again when it resumes. Every
    release tells the dispatcher that capacity may have freed (`capacityMayHaveFreed`), so queued work starts there. The sandbox shows FREE, counts among the computer's free sandboxes in the Capacity block, and takes
    new work. The worker's line says so ("Stopped (resumes at check-in tomorrow 08:37 UTC; its sandbox is released
    (…): it is placed again when it resumes)"). The ledger still counts it as coming back (`holdsItsPlace`), so its
    request reads Working, not Stalled (w643); only the sandbox is let go (`holdsSandbox`). A worker **between turns** whose only
    pending thing is such a check-in (no job running, nothing queued or unanswered) is stopped first, with a line in its
    transcript; its process would otherwise keep its memory and its folder.
  - **Why 30 minutes.** It has to be well above what moving a worker costs when it comes back to a sandbox that went to
    other work: an editor stop, at most 30 s (the `unity` tool's stop, sourced); a fetch, 2.0 s, and a switch of the
    85 files (28 scripts) a typical worker branch differs from its base by, under a second (measured on the M3 in
    slot1 on 2026-10-07, `git fetch --dry-run` timed and `git diff --name-only`); a warm editor start to a live MCP
    bridge, 78-83 s on the real 22 GiB workspace (sourced: project memory `unitymcp-works-headless-in-a-container`,
    2026-09-11/12); and a recompile of what differs, at most the 37.08 s a full compile of all 2,145 items took on the
    M3 (measured: slot1's `Logs/sandbox-editor.log`, "Tundra build success (37.08 seconds)"). About 3 minutes in all;
    30 minutes is ten times that, so at worst a move costs a tenth of the time the sandbox was free for, and a
    check-in under it (a CI run, a short build) keeps its sandbox as before. When nobody takes the sandbox the worker
    pays nothing: it is back in place, and 30 minutes before its check-in it takes the sandbox back while it is still
    free and on its branch.
  - **Nothing is lost** (decision 1). Only a clean worktree is released: no uncommitted change and no untracked file,
    read by git since the worker last worked, no Unity batch run of that sandbox in flight (`unity-slot run`, holder
    `sandbox:<id>`), and no other agent working there on the same branch. Anything else keeps the sandbox held, and its
    line in `list_sandboxes` says why ("its sandbox stays held although its check-in is 9.0 h away, at tomorrow 01:00
    UTC: 2 uncommitted change(s) there"). Another stopped agent there whose own release is due does not count (w656).
    **Why no hold for a running editor** (w656): the daemon cannot tell whether a scene has unsaved edits (Unity's
    title bar shows no scene dirty mark, docs/unity-dialogs.md), and a hold on every running editor would keep most
    sandboxes, since an editor stops only after 2 hours idle. Work lives in files and commits; a worker whose open
    editor state matters keeps its check-in within 30 minutes, as the `wake_me` reply says. Committed work needs no
    push to survive: a machine's sandboxes are worktrees of one repository, so the worker's branch and its commits are
    in every sandbox there; a slot repo keeps its branches in the main clone on a save or a switch away, and another
    slot repo takes them from there ([Slot repos](#slot-repos-w5614)).
  - **Uncommitted work is saved first** (w656, `server/saveWork.ts`, run by the daemon on `save_work`). A dirty
    worktree whose release is due is committed on the worker's own branch (`git add -A`: changed, deleted and new
    files; ignored ones such as `Library/` stay as they are) with a commit "FF Factory: saved <id>'s uncommitted work
    before releasing <machine>/<slot> (w656)", and pushed. Then the sandbox is released for every stopped worker there
    whose release is due. Each worker's next message starts with a `[saved]` line naming the commit; `git reset
    HEAD~1` gives the work back uncommitted. Nothing is stashed: the stash list is shared by every worktree of a
    repository, and a commit on its branch goes wherever the worker is placed again. A push that fails still leaves the
    commit in the machine's repository, and the next switch away pushes it. The save is refused, and the sandbox stays
    held with the reason in `list_sandboxes` ("its uncommitted work could not be saved: …", tried again after 10
    minutes), when the worktree is not on the worker's branch, the branch is master, main or develop, an agent there
    has a process, or the untracked files pass `SAVE_LIMITS`: more than 500 files, one over 10 MB, or 50 MB in all.
    The save's git is pinned to the sandbox's own work tree and git folder (w7089, `server/checkoutPin.ts`); a layout the
    pin does not know, or a link where git writes in its git folder, is said in the save's notes (`w7089 warn: ...`) on a
    machine in warn, and refused before any git call on one in enforce (w7100: "refused (w7100 checkoutPin enforce): ...",
    the work left uncommitted where it is). The owner's or an admin's `checkoutPin` setting (set_app_config,
    `{ default?, machines?: { <id>: "warn"|"enforce" } }`; unset: lothdesktop "enforce", the rest "warn") reaches each
    daemon with its clean-up config, at connect and on every change, so "warn" puts a machine back with no one at it.
    Untracked files in the sandbox's build folders (`SAVE_SKIPS`: `.nightly-builds/` and `Builds/`, top level, any case)
    are neither saved nor counted: they stay, uncommitted, for the release sweep (w1983: an 80 MB
    `.nightly-builds/…/UnityPlayer.dll` held lothdesktop/slot6 from 03:27Z on 2026-10-24, since the game repo does not
    ignore that folder and only some machines' clones exclude it).
    Materials the Unity editor only re-serialized are restored to HEAD, not saved (w2782, `server/editorNoise.ts`): the
    game's `StartController.PreventRenderAssetUnloading` sets `m_ObjectHideFlags: 32` on render materials in play mode,
    and the editor writes them out with URP's validation changes; auto-saves e0eefbfd47 and aa3232bb34 committed seven
    each on 2026-11-01 and turned the game repo's "Shared shader and material users" check red (PRs #2967, #2968). A
    modified `.mat` counts as noise only when every changed line is a known editor kind (HideFlags 0 to 32, the
    `MOTIONVECTORS` pass re-enabled, `_EMISSION` in `m_ValidKeywords`, `m_LightmapFlags` EmissiveIsBlack, a custom render
    queue back to 2000, URP Lit defaults added, a float re-rounded within 1e-6, the animated `_BeamTime`, or an appended
    URP `AssetVersion` MonoBehaviour block, w10063); one other line and the whole file is saved, noise included.
    `ProjectSettings/URPProjectSettings.asset` rewrites (`m_ProjectSettingFolderPath: URPDefaultResources`, w10063) and
    dynamic TMP font atlas growth (`fontAtlasNoise`, w5067) are restored the same way. Auto-save commit messages list the
    saved files so a resuming worker sees what the commit holds (w10063). All 346 `.mat` diffs in the 187 earlier auto-saves were noise by that
    rule; of 799 in other master commits it flagged 28, each itself editor noise or a revert of it (measured).
    Tracked files a build changes for its own use are taken out too (w11620, `server/buildTemp.ts`): the game's
    `scripts/nightly/build_player.sh` declares them in `ff-build-temp` in the worktree's own git dir (its pid, the folders
    it rewrites, and each file's blob before and after its change) and removes that once they are back. A file that holds
    just what the build wrote is left out: put back to HEAD when the build's process is gone, untouched while it runs. A
    process that started after the declaration only got the build's pid, so the build is gone (w11645). A
    file a worker edited too is saved with only the build's change taken out; where the two overlap, or the build was
    killed before it declared a file in its folders, the file goes to the side branch `ff-saved/<branch>-build-<id>`,
    which the commit message and the notes name. A save that finds only a running build's settings is refused, so the
    sandbox stays held and is tried again. A branch whose build script predates the declaration is saved as before.
    GitHub refuses a file over 100 MiB and warns from 50 MiB ("About large files on GitHub"), and a worker's new
    scripts and `.meta` files are a few kB each; on the M3 on 2026-10-07 slot1 held 41,491 untracked files, about
    10 GB of builds, clips and audit runs (measured), which belong in the temp folder, not on a branch. A daemon from
    before w656 does not offer `saveWork` in its hello: its dirty sandboxes stay held as before, and the line says
    the daemon needs an update. With a daemon that saves, uncommitted changes no longer keep an Idle worker's process
    alive for the release pass (`keepIdle`'s `ignoreDirty`); the hourly idle reaper still leaves those alone.
  - **`stop_agent`** (and a stop from the dashboard) marks a worker `releaseDue` ("it was stopped on purpose"): its
    sandbox shows FREE once it is saved and released, within a few minutes (the daemon reads git every 2 minutes and
    the pass runs every minute), not at once, so new work never starts over its files or on its branch.
  - **New work in a released sandbox** starts on its own branch. When the sandbox is still on the released worker's
    branch, `start_agent` (and a start from the dashboard) first stops its editor if it runs and switches it to a
    fresh branch, `sandbox/<slot>-<request id>` (`ffbox-f/…` for FFBox work) from origin/master, so the new worker
    never commits on the other's branch. That switch pushes any commits of the old branch no remote has first
    (`switch_branch`'s rule), and it frees the branch for checkout elsewhere (git allows a branch in one worktree only).
    The tool's answer says it was handed over. For the dispatcher (w5278) the hand-over runs in the background: its
    refusals come at once, the editor stop and the switch (20 to 43 s on BEAST, measured 2026-11-23) run while it goes on,
    the request (`agentStarting`) and the sandbox (`handing`) stay held meanwhile, and the worker starts with its brief once
    the switch is done; a start that fails then sends it a `[start failed]` message (`Agents.planForNewWork`). Its
    `branch` does the same with a branch it names (a MOVED or HANDED BACK request's pushed branch) instead of a fresh one,
    with `switch_branch`'s refusals (mid-turn agent there, branch name, its editor running) checked before it answers.
    **Never under another worker** (w1607, `Agents.prepareForNewWork`;
    2026-10-20 04:35 UTC, beast/slot1: w1602's start switched the worktree under w1440's Unity batch build, because an
    earlier w1440 session had released that same branch): no switch while a worker that has not released the sandbox
    is there (the branch is its now), while the sandbox is busy (a worker there mid-turn, between turns with a
    background job such as a build, a test or a bench, or a timed run from its folder holding the machine's bench lock:
    `Agents.busyIn`), or for work that needs only an agent seat (`extra_agent`, or a request on another repo: it works
    in its own clone). The answer then says "Not handed over" and why. Game work never starts beside a busy worker,
    `extra_agent` or not: `start_agent` refuses it ("sandbox … is busy"), so it goes to a FREE sandbox or is queued.
    **While it is handed over it is taken** (w1944): the editor stop and the switch run before the new worker exists, and
    meanwhile the sandbox had no agent in it, so it counted FREE (room, the Queued WRONG flag, `decide_work queue`, a second
    `start_agent`). `Agents.handing` marks it for that time: not free, and another start there is refused ("sandbox … is
    being handed to new work w1911 now").
  - **When it resumes** (its check-in, or anyone's message), it is placed again like new work: its own sandbox if that
    is still free (switched back to its branch if someone switched it), else a free sandbox on the same machine whose
    editor is not running first, stopped and switched to its branch (`switch_branch`, so a sandbox with uncommitted
    changes is never taken), else its message waits in the send queue and the next sandbox to free there is its, ahead
    of new work: `list_sandboxes` marks that sandbox "spoken for", `start_agent` refuses new work there, and the
    Capacity block counts it out of the free ones ("1 released worker(s) wait to resume there"). The same machine only:
    its conversation is in that machine's Claude Code folder and its branch in that machine's repository. A placement
    that fails (a switch refused) is reported in the worker's transcript and the next free sandbox is tried; that one
    is tried again after 10 minutes.
  - **Work that is not the game's resumes on an agent seat** (w1135, lothsahn: "Shouldn't be queued now"). A worker whose
    open requests all need only an agent slot (w1098: FF Factory, FFBox, another repo's work, in its own clone) takes a
    seat at once: its own sandbox while it has fewer than `max_agents_per_sandbox` agents, else the sandbox with the most
    seats free, beside whoever works there (`placeAgain.ts` `seatFor`). Nothing is switched or stopped there, it claims no
    game sandbox and is not counted among the released workers waiting for one, and its first message tells it the game
    tree is the other agent's. It waits only when every sandbox on its machine is full. On 2026-10-12 b3327616 (w1097,
    ff-factory work) waited behind "no sandbox on lothdesktop is free" while 7 of its 10 seats were free.
  - **A message waiting for its machine goes when the daemon is back** (w1135): the send queue is delivered right after
    the daemon's hello (with the resume of agents cut off, `RESUME_DELAY_MS`), not only at its half-minute pass, and a
    queued message's reason is what holds it now, so a line that said "lothdesktop is offline" says what it waits for
    once the machine is back.
  - **Its editor, its players** (decision 2). Releasing leaves the sandbox's editor as it is: it belongs to the sandbox,
    and the idle stop (2 hours without agent activity) still applies. New work there, or a worker placed in a sandbox,
    stops that sandbox's editor before the switch: a switch under a running editor makes Unity stop on "The open
    scene(s) have been modified externally" on a Mac and fails on files the editor holds open on Windows, and the
    daemon refuses it on both. A Unity batch run keeps the sandbox held (above), and the daemon refuses a switch while a
    nightly run or a unity-slot batch run holds that sandbox, naming the night and request or the run, its slot and owner
    (w3626, `machine/switchHolds.ts`: on 2026-11-08 a switch moved w3598's nightly build onto another commit's tree). Built players run from the slot pool,
    not from the sandbox, and are not touched. A worker whose editor or run must stay untouched keeps its check-in
    within 30 minutes; the brief says so.
  - **How it learns it moved** (decision 3). Its next message starts with a line from FF Factory: "[moved] While you
    were stopped your sandbox lothdesktop/slot1 went to other work (…). You work in sandbox lothdesktop/slot3 now:
    `D:\work\ffsb\slot3`, on your branch …; read mcpforunity://instances and set_active_instance again …", and its new
    process gets that sandbox's brief (worktree, editor instance, guard). Claude Code finds a conversation by its id in
    any project folder, so the move keeps its whole history (measured 2026-10-07 on the M3: a session started in one
    folder resumed from another with the CLI 2.1.292 and with the Agent SDK's bundled 2.1.284, and remembered its
    word). The portal keeps where a worker works: a daemon's report of a session never moves it back
    (`machines.ts`, the `session` message).
  - **Mac and Windows** (decision 4). The same on both: the path in the note is the sandbox's own (`D:\…` on Windows),
    the editor is stopped through the daemon (on Windows with its process tree), and the resume lookup is Claude Code's
    own, the same code on both (measured on macOS only).
  - **Restarts and the w613 hold** (decision 5). A worker whose daemon went away under it (`heldSince`, w613) keeps its
    sandbox for 30 minutes whatever its check-in (a day until w656), time for its orchestrator to resume it. After that
    it is released like the others, and only with a clean worktree, so a cut-off turn's half-written edits keep it held. A
    released worker needs no hold: it is not running. A placement cut off by a portal restart is done again when the
    queued message is retried (the send queue is on disk); one whose switch had finished finds its branch already
    there. w631 (finished requests close themselves) only makes more check-ins stale, which releases their sandboxes
    sooner; it changes nothing else here.
- **A resume on a full computer moves to one with room** (w2046, lothsahn, 2026-10-24: "We should not have idle slots if
  there is queued work"; `server/resumeMove.ts`, `Agents.roomMove`). Until then a released worker was placed again only on
  its own computer: at 14:05Z w1891's worker 0cd35068 (merge PR #2347) and w2013's leg 2 worker 99862afa waited for a BEAST
  sandbox while LothLaptop, LothDesktop (3 free), the m5 (2 free) and biscuit (1 free) sat idle.
  - **When.** A message that waits in the send queue only for room on its worker's computer (`ROOM_WAIT`: no sandbox free
    there, its agent limit, its sandbox's seats; not an offline or outdated machine, not a placement under way) for
    `MOVE_AFTER_MS` (20 s, so a turn ending there that moment frees it; the drain runs every 30 s, so a move comes 20 to
    50 s after the message).
  - **Where.** `moveDecision` picks as new work is placed (`pickComputer`: placement.prefer, avoid, hold and minPriority,
    the Live view and build lists, timed work on computers that take it, never the m5), among computers other than its
    own with a free sandbox already made (game work) or an agent seat (other work). A pair leg never goes to another leg's
    computer, nor to a retry's avoided ones, and a Mac takes only a cross-OS pair's host leg. A request pinned to computers
    (`queuedFor.needs`) goes only there.
  - **How.** Its process stops, its sandbox's uncommitted work is saved and pushed (w656), its sandbox is released at once
    (`placeReleased`, `movedAway`: lothsahn, "When it moves workers to another box, it should request they clean up and
    force those slots to be released"; FF Factory ends what it left running and its temp folder goes as for any stopped
    worker). `movedAway` parks the worker's waiting bench tickets on the old computer (w1984); a move that never happened
    (cut by a portal restart, the worker running on through its computer's drop) loses it as soon as the worker is seen
    running there with its requests still on it, or asks `timed_place` there (w3425, `Agents.awayMoveUndone`; journal
    `away mark: ... mark cleared`). A conversation does not cross computers, so FF Factory itself starts a fresh session for its request in a free
    sandbox there, switched to its branch (game work) or on an agent seat, whose first message carries its last report,
    the brief its worker started from, the request as filed and the handover (`handedBack`: "Moved (w2046)", its branch,
    the message that was waiting). A pair leg's record points at the new session. Its other open requests, and the request
    itself when the start fails, go to the dispatcher Queued for that computer ([ledger] MOVED). The journal says
    `room move: ...` for each, and `room move: worker <id> ... stays: <why>` or `... waits: <why>` once per reason for one
    that did not move, so a wait can be checked from the journal afterwards.
  - **Its waits move with it** (w2438, `Orchestrators.linkWorker` with `moved`). Its new session is linked even when the
    request is gated: the gates the worker it left set (blocked_on) become the new worker's, so their clear resumes the new
    one, and the request stays Blocked on every open gate. It is never refused as "gated", which no move can satisfy: on
    2026-10-28 01:03Z w2434 moved off lothlaptop for timed leg w2436 while Blocked on w2437, its session 172ab5ee started
    on m3 and was then refused the link, so it ran unlinked ("Yours: none", blocked_on refused) while w2434 showed Queued.
    A start whose link still fails stops the session it started before the request is handed back (`Agents.startMoved`).
  - **When it stays** (its Queued line says why, marked "it stays on its computer (w2046)"): commits only that computer
    has (its sandbox on its branch with commits not pushed, or a branch that does not track its own remote branch),
    uncommitted work its daemon cannot save, a timed run from its sandbox holding the bench lock, a timed leg (w1969:
    both sides are timed on one computer), a request pinned there, a leg of a pair run under way (w2304: a leg never moves
    alone; once its sandbox went to other work the whole run is re-queued, "Pair runs are placed as one unit"), or an
    unknown branch. With no other computer that
    could take it it waits as before ("no other computer can take it now (w2046)").
  - **WRONG.** Any other resume waiting for room on its computer while another computer it fits has had room for
    `ROOM_STAND_MS` reads Queued "… it should move there (w2046)" with `roomOn`, the ledger's WRONG flag
    (`shared/workState.ts`). The home wait and the one-Unity-slot rule below are not WRONG either.
  - **A worker released while it waited waits for its own computer first** (w4738, r290 fix 4; lothsahn: "File all six
    fixes from r290"). On 2026-11-17 w4488's next step moved twice, lothdesktop to the m5 at 14:11:46Z (released on a pair
    run's wait) and the m5 to biscuit at 15:34:27Z (released on CI), each 31 to 43 s after its message, and each a fresh
    session that re-read its work (about 14 min, r290). A sandbox freed on the computer a move left 1 to 12.1 min after each
    of that day's five moves (measured, the portal journal). So a worker released on a wait (CI, w846; a deploy, a person, a
    pair run's partner or another request, w890; `placeReleased.wait`, set by `releaseStep` and `saveThenRelease`) waits up
    to `HOME_WAIT_MS` (15 min, from its message) for a sandbox on its own computer, its Queued line marked "it waits for a
    sandbox on its own computer (w4738)" with the time it moves (`resumeMove.ts homeWait`; journal `room move: worker <id>
    ... waits for its own computer` once). Its sandbox is still released at once (w846, w890 stand), and released workers
    still take the next free sandbox there ahead of new work of their priority or lower, while higher-priority queued work
    takes it first (w3507, w4620: strict priority holds; the wait is capped, so it never holds work back past 15 min). A
    worker released idle or with a far check-in, a hold on its computer (w4238) and an away computer (w2544) move as before.
    An urgent or frantic resume does not wait (w5260, above): it frees a sandbox from idle lower work there, else moves.
  - **A request that moves has one worker** (w11745, lothsahn, 2026-12-27). An urgent request moved between three computers in
    two minutes; a worker taken off it while its start was on its way started all the same and did the job, the one the ledger
    named never began, and the first was refused its CI wait. A start on its way (`MachineManager.starting`) reads "stopped"
    on the portal until its daemon reports it, up to seconds later (admission, the fence, an ffu slot, attachments). Now:
    - `Agents.roomMove` moves nothing off a worker whose start is on its way (`isStarting`): it begins, or is refused and moves.
    - A stop on purpose reaches such a start: the `stop` message says `pending`, the daemon drops every message to that session
      it has not handed over yet and answers `failed` with `STOPPED_BEFORE_START`, which the portal neither queues again nor
      shows as an error. A move (`stopStarting`) waits up to 10 s for that answer and takes the undelivered messages with it.
      A stop that is not on purpose (an account move) drops nothing. `stop_agent when_free` stops a start on its way too.
    - A message sent to a worker while its requests move goes with the move, and one queued for a worker that never ran and has
      no request left goes to the workers that have them (`Agents.takenOff`), so a slot coming free starts no second worker.
    - One that begins all the same (an older daemon, a race) is settled 10 s later (`Agents.settleStray`): while the new worker
      has not begun, the request goes back to the one that runs and the new one is stopped with its queued messages forwarded
      (`takeBack`); once it has begun, the old one is stopped and its work saved to a side branch (`retireMovedAway`). While the
      new one's own start is on its way it is looked at again.
    - `blocked_on`, `request_pair` and `hand_up_requests` from a worker its request moved off do the same: it has the request back
      if the new worker has not begun, else the refusal names that worker and says to push to a branch and end. A worker
      taken off by a person's or an orchestrator's choice (no `movedAway` mark) is refused as before.
    - Journal lines: `stray start (w11745): …`, `machine <id>: <sid> was stopped before it started (w11745)`.
    - **`stop_agent move_to` withdraws a start too** (w11797, lothsahn, 2026-12-27). It stopped its worker only when that one was
      live, and a start handed to the daemon is not yet: w100252 moved from lothdesktop to m3, and its old worker began there
      two minutes later beside the new one. In one step the move now stops the worker (`Agents.endBeforeMove`, `pending`),
      takes back what it had not been given, and marks it "do not resume" (`noResume.move`) and `movedAway`. A worker that began
      is moved as before: its turn ends, then its work is saved or rescued (w6998), and only then does the request move.
      - Its messages (`Agents.movedRoute`): while the move runs, all wait. Then its first prompt goes with the hand-off, its
        own check-ins and waits are dropped with a line, and every other message (a person's, an orchestrator's) stays in the
        saved queue until the new worker began, and goes there. A move that fails gives the worker its messages back.
      - A computer that is offline, or a portal that restarted: `startWithdrawn` is saved, and the stop is said again at that
        computer's hello for 24 h. A start that arrives all the same (an older daemon) is refused: stopped at once
        (`refuseMovedStart`). A turn that began before the move, or over 2 min ago, may have work: `settleStray` decides.
      - The mark ends by itself when a request is the worker's again. `do_not_resume list` only counts these marks, unless one
        keeps a message.
      - The duplicate-worker check (`movedAwayWorkers`, w5942) is unchanged: "warn" only reports.
      - Journal lines: `move: <sid>'s start on <id> was withdrawn before it began (w11797)`, `machine <id>: <sid>'s start was
        withdrawn at …: its daemon is told again (w11797)`, `stray start (w11797): … refused, stopped at once`.
  - **A request moves at most once per wait, and a warm worker waits for its seat** (w5942, lothsahn, 2026-11-25). That
    morning beast's daemon was stuck mid-update (job 977d56f7 answered 13 min late and failed; it went offline at 06:04:45Z,
    06:20:37Z, 06:23:31Z and 06:37:50Z). Biscuit sat at its agent limit of 4, and the portal counted beast at 2 of 6 mid-turn
    while beast's daemon counted 6 live and refused every start ("N agents mid-turn on beast by its daemon's count", which
    `ROOM_WAIT` reads as room to move for). w5869 went biscuit → beast (81122653, refused) → biscuit (aa98e369 placed again)
    → lothdesktop (19889673) within 20 min, w5892 went c89b46d1 → c1e9dd0c → c89b46d1, and w5932's fresh workers 60a433cb
    and d4f2c3ca never ran a turn (measured, the portal journal). The fixes (`server/resumeMove.ts`, `Agents.roomMove`):
    - A request moved within `HOME_WAIT_MS` (15 min) waits where it went (`MoveGuard.movedLately`, noted in `moveForRoom` once
      the fresh session started, for room and away moves; a failed start goes back unheld), Queued "… moves at most once per wait (w5942)". Urgent and
      frantic work waits `URGENT_MOVE_AGAIN_MS` (5 min) instead (w11745, above); away moves (w2544) are not held.
    - A worker that ran a turn (`SessionInfo.turns > 0`) and waits only for an agent seat on its own computer (`SEAT_WAIT`:
      "no agent seat is free on", "N agents mid-turn", by the portal's count) waits there up to `HOME_WAIT_MS` from when it
      first waited at its turn count (`warmWait`, `MoveGuard.waitingSince`: a message queued again does not start it afresh), as the
      w4738 wait does for a released one. Placing it again in its own sandbox clears `placeReleased`, and so the w4738 wait.
      One that never ran a turn moves after `MOVE_AFTER_MS` as before. Both checks run after the w2079 hand-over, so an old
      worker whose requests went elsewhere never holds a message for them. A refusal by its daemon's count is no seat wait:
      `requeueRefused` queues it again with a fresh time on every refusal (the w5949 review, B1).
    - A computer whose daemon refused a start at its agent limit (`machines.ts` `capRefused`, `AGENT_CAP_REFUSAL`) is no move
      target, whatever the portal's count says (`MoveFacts.held`), until a start there goes through (`capStarted`, its first
      mid-turn report) or `REFUSED_FOR_MS` (30 min, a judgment past beast's measured 10 to 18 min miscount; a reconnect is no
      news, since beast reconnected between refusals with its count still wrong).
    - A message for a worker whose requests all went to other workers is forwarded to the worker each request is with now
      (`Agents.forwardToHeirs`: "[forwarded, w5942] This message was queued for worker …", keeping its sender), not dropped.
      A gate resume (`resumeOf`) or a check-in (`[wake_me] …`) stays dropped: the new worker sets its own wait.
    - **A message for a worker a request moved off never takes the request back** (w8545, lothsahn, 2026-12-06).
      `message_agent` with a `work_id` for a worker the request was moved off (`offSince`), while another worker is on
      the open request (`Agents.currentWorkerOf`: newest first, one at work with work left first), is refused: no new
      session starts, the answer names the worker holding it, says a stand-down needs no message (`stop_agent` ends the old worker; a message without `work_id` that waits for room is forwarded to the holder, w5942), or how to give
      the request back to it (`decide_work` link first), and a `… was not delivered (w8545)` line goes in the request's
      log. With nobody else with work left on it the message starts it again as before. Nor does it while the request's
      new worker is still starting (`Agents.startUnderWay`: a start_agent's sandbox prep, a timed leg, a lost check-in's
      fresh worker) and nobody holds it yet: a stand-down sent in the same dispatcher turn as that start_agent is refused
      the same way, with a `… was not delivered (w8662)` line (w8662, the race w8545's review 7 named).
      When another worker is still on the request (one that said DONE for its part; at w8500's 00:00 stand-down e85161c5
      still had work left, so this refusal is what stops that case), the session the message lands in is marked as the
      request's rescue session (`WorkItem.rescueSessions`, `Orchestrators.markRescue`; read with `ledgerRules.ts`
      `isRescueSession`), on both routes (w8661): a new session (`Agents.startFreshSession`) and the old session put back
      in place (message_agent `session` "same", `Agents.rescueBeside`). Each mark writes a `worker … is marked as …'s
      rescue session (w8545): <route>` line in the request's log. With nobody on it the session is its only worker and is
      not marked, and a rescue session on it is nobody to be beside (two would leave it with no holder). Only a
      deliberate give-back clears the mark: `decide_work` link, or a start or link of a session not on
      the request already (`linkWorker`, `unmarkRescue`); a second message with its `work_id` to a marked session (a second
      "Stand down") keeps it. A merge of the request into another (`decide_work` merge) carries the mark with the session,
      unless the target placed that session itself; a rescue session moved for room is marked again in its new sandbox
      (`Agents.startMoved`), and one a message replaces with a new session (`session` "new", an account clash) passes the
      mark to it. The w2079 move (`otherWorkerOn` with `workLeft`) does not take the request off its worker
      for a rescue session, this refusal does not name one as the holder, and a message queued for a worker the request
      was moved off goes to its real worker, never to a rescue session (`heirOf`, w5942). A rescue session lets the
      request go when its turn ends:
      - with nothing of its own pending (no check-in, no gate it set such as CI on a PR it pushed, one a CI hold set
        aside included, no question to a person: its `waiting_on_person` or a still-open line waiting on a person, read in
        the turn that ends, before the question goes to the person's orchestrator) and no DONE for it, while another worker that is not a rescue session is on it, whatever its report says
        (a `taken off worker …: its rescue session ended its turn with nothing pending beside worker X (w8661)` line).
        lothsahn asked (w8661 item 5) whether a line that names no hand-over should let go: it does, because the session
        was never the request's worker, and work it did push waits on CI through `blocked_on`, a gate, so it keeps the
        request then;
      - else when its report hands the request to a worker on it or one it was moved off (its own still-open line starts
        with it: "w8487: still open: handed to worker X", "moved to worker X", "passed to worker X"; `plainHandOverTo`:
        markdown, a bracket, "on m3", "now" and first person ("I'm standing down") are fine, but words right after the id
        that give it a purpose ("to rerun the Mac tests", "for testing") or a line that keeps work with the reporter ("I
        merge after", "I keep it", "back to me", "this session merges") are no hand-over).

      Either way it is taken off the request when the report is kept (`Orchestrators.workerTurnEnded`, a `taken off
      worker …: its report handed it to worker X (w8545)` line for the second; never a pair run's leg), and the request is
      checked for a close at once (`recheckDone`), so a holder's DONE that came first closes it then. A worker the
      request was moved off and later linked again (`decide_work` link, the fix for the w8487 shape) is on it, so a
      rescue session handing to it lets go and nothing is flagged. A worker placed any other way (start_agent, a link, a move, a later
      message to it) keeps its request whatever its report says: its title, its wording and its link time
      (`links[].at`, rewritten on every message) say nothing about how it was placed. Text after the id that makes it a
      guess or a plan ("X's branch", a "?", "once", "when", "if", "until", "unless", "for review") is no hand-over. At
      00:00Z on 2026-12-06 a "Stand down" for w8487's moved worker c25439db started 454c2019 in beast/agent8, the w2079 move
      then took w8487 off its current worker 1d9bd364 on m3 ("its worker 454c2019 works on it"), and 454c2019 ended
      "handed to 1d9bd364": nobody held it for 3 h. w8500's stand-down session 1972c6ad ended 00:01Z "still open: moved to
      worker e85161c5 on m3", pushed nothing, and held w8500 open past e85161c5's DONE at 05:11.
    - Warn only (lothsahn's lockout rule): a worker whose work moved off it (`movedAway`) and that its daemon's hello still
      reports live, or that a resume after a drop would wake, is journalled and reported "[machines] … (w5942, warn only)"
      (`Machines.warnMovedAway`). On 2026-11-25 beast came back at 06:20:26Z still running d732483b and 847ebd50 while w5869
      and w5891 ran on biscuit too: two live workers on one request.
    - **Enforcing it** (w5950, a separate, independently reviewed change per lothsahn's lockout rule): the owner's setting
      `movedAwayWorkers` (set_app_config, read live, no restart; `server/movedAwayEnforce.ts`) is `"warn"` (unset, the
      default: the warn lines above, nothing stopped), `"on"` or `"off"` (no check at all). With `"on"`,
      `Machines.movedAwayCheck` hands such workers to `Agents.enforceMovedAway`: one still live at its daemon's hello is
      stopped, one a resume would wake (`resumeCutOff`) is not resumed. In both cases its check-in is cancelled, its
      sandbox's uncommitted work is saved as a WIP commit pushed only to a side branch (`saveWork` with `holdPush`, so the
      branch its new worker carries is never pushed from there), and each new worker gets "[forwarded, w5942] … [w5950] Your
      request's old worker … " naming where that work went. Only when `movedAwayVerdict` holds the w5949 review's conditions:
      (a) its open requests no longer list it (else `awayMoveUndone`, w3425, clears the mark); (b) every request moved off it
      has another worker (a failed start hands the request back with none: kept; with "on" it is given back instead, w5976 below); (c) that worker is in another sandbox and
      started (live, mid-turn, or ran a turn), not errored or stopped on purpose, a live one preferred; (d) the save is
      skipped when another agent works in its sandbox, its process did not end within 10 s or its branch is unknown, and
      said so in the message; (e) the "too long ago to resume" report names a moved-away worker's new worker to message,
      not the old one. A worker that fails a condition keeps its work and is reported "[machines] … kept, since enforcing
      could stop the only copy of the work: … (w5950)". The side branch is local-first: the sandbox's branch is one WIP
      commit ahead until that sandbox is switched or cleaned. Recovery needs nobody at any machine: an owner's request to
      the dispatcher, set_app_config `movedAwayWorkers` `"off"` (or `null` for `"warn"`).
    - **A move that does not start gives the work back** (w5976, under the same `"on"`): `Agents.moveForRoom` sets
      `movedAway` before `startMoved` succeeds, and a failed start used to hand the request back Queued with no worker
      (`Orchestrators.handBack`). With `"on"` the other requests are handed back only once the fresh session started, and a
      failed start (no seat there, an error status, a link refused, before or after `movedForRoom` took it off) gives every
      request back to the old worker (`Agents.giveBack`, `Orchestrators.moveUndone`): linked again with its link, gate
      resumes, hand-off and Queued state as they were before the move (`moveBeforeOf`), its `movedAway` mark cleared, and the
      message the move took queued for it again with its first time (`SessionManager.putBack`). Its sandbox stays released
      (its work was saved), so it resumes when a sandbox frees on its own computer, and it is not retired. The computer
      whose start failed is no move target for `REFUSED_FOR_MS` ("a moved session did not start there … (w5976)",
      `MoveGuard.noteRefusal`), so the next drain moves it elsewhere or keeps it waiting, never the same start again. `"warn"`
      and `"off"` keep the hand-back. Tests: `server/w5976MoveGiveBack.test.ts`.
    - **Retired once, whole** (w6047, the w5995 review of #1330 and #1336, and the w6056 review of #1356): a retire marks
      the worker `movedAway.retired` when it ends, but only when its process ended and its sandbox's work was saved or
      there was none (no sandbox, or nothing uncommitted). A retire that could not save (the daemon could not save then,
      another agent in the sandbox, its process did not end in 10 s) leaves it unmarked, so the next check retires it
      again, whole: stopped, saved, its new worker told. A later hello or resume check of a retired worker that is not
      running never saves or tells again. One that runs again is retired again, whole, since it may have written more; a
      hello that finds it running while its retire is under way has it retired again once that ends (`retireAgain`). All
      of it only while `movedAwayVerdict` still says every request has a started new worker; otherwise it keeps running,
      reported as kept. Under the w5976 give-back: `MoveGuard.startedOn` clears only a cap refusal, never "a moved session
      did not start there", and a later cap refusal there does not replace it (both last `REFUSED_FOR_MS`); `moveUndone`
      leaves a hand-back made while the start ran (a pause, a stop_agent move_to: another `how` or `to`) as it is, and when
      every request was handed back so, the message the move held goes to the request's next worker when the dispatcher
      placed it on one already while the start ran (one whose link is at or after the hand-back that stands, a re-send to a worker already on it included, never an older worker still listed;
      `forwardToHeirs`: that worker read its hand-off at its start, the w6088, w6104 and w6118 reviews; the hand-back compared is the one from when the move began, before its stop and save waits; a request handed back during those waits keeps that hand-back and is never started, so neither a late failure nor a start writes over it, the w6124 review; the message goes with the hand-back of the request it resumes, else the move's own, and a resume of a request the old worker no longer holds is never put back to it, the w6136 review; each message is routed by its own send, so only such a resume goes with the hand-back and any other message goes back to the old worker, the w6149 review; every other exit from a move, a start that goes through, a failed start in warn mode and a move whose own request was handed back meanwhile, routes a message resuming another of its requests to that request the same way, never with the move's own request, and a resume of a request whose next worker already read its hand-off goes nowhere, as `forwardToHeirs` does, the w6159 review, except a person's answer or note sent as a resume (`personsResume`, the w2495 rule), which both always forward to that next worker, the w6172 review; a give-back whose requests were all handed back meanwhile, and the forward of messages that came during the fresh start, route each message by its own send and forward each on its own, with its own sender and images, so an old worker's own `[wake_me]` at the front drops only itself, the w6177 review; a give-back puts each kept message back on its own with its own send, so the drain's stale-resume check drops only a stale resume, never a person's words joined with it, and a request closed while the start ran takes no message into a hand-off nobody reads: with no open request left, the messages go back to the old worker as before, the w6182 review; a message for another of its requests that closed meanwhile goes the move's own request's way, into its hand-off or forwarded to its new worker, but for the old worker's own waits, and a message no open request takes goes back to the old worker, which then keeps its session and is not retired; only the start can fail a move, so a fault in a step after it never gives the request back, the w6190 review; a person's answer or note put back to the old worker loses its resume mark when its request closed or moved off it, and `staleResume` lets a person's answer or note to a closed request go, so the drain never drops one, and after a start that went through a message for a sibling another worker handed back meanwhile goes to the new worker, never back to the moved one, the w6193 review; a message for a sibling another worker took meanwhile, before the start as well as after it, goes into that worker's hand-off or to its next worker, never back to the moving one, and a person's answer to a question the old worker asked goes to the request's worker now, the w6214 review; such a hand-off takes the message although another worker made it, and a person's answer to a request handed back since its worker asked goes with that hand-off, the w6223 review; and when such an answer goes elsewhere, the asking worker still on another request with the same question is resumed with it there, the w6226 review; every request that shares the answer goes to the worker on it now, each worker hearing it once and named only the requests it holds, the w6239 review; a request's newest worker is on it now unless the request was handed back after that worker's link, so a handed-back request with an earlier worker carries the answer in its hand-off, the w6248 review, while a worker that shares the request with the asker still gets it, and a hand-off takes an answer only while nobody was placed on the request since, the w6253 review; one table, `server/answerRouting.test.ts`, holds every routing shape), else into that hand-off's `message` (`Orchestrators.carryInHandBack`), never back to the old worker; and a timed-leg pre-empt shares its move entry with
      `roomMove`, so a message that comes during any move goes with it (to the new worker on a start, `forwardLate`; back
      to the old one on a give-back; in the hand-off on a hand-back), and its log says which happened. Tests: the w6047
      ones in `server/w5950MovedAwayEnforce.test.ts` and `server/w5976MoveGiveBack.test.ts`.
  - **UI-heavy work does not move to a computer with one Unity slot while another fits** (w4738: w4488's stills leg went to
    biscuit, `pool.maxUnity` 1). UI-heavy is game work that needs a Live view (`needsLive`) or whose title, brief or notes
    name stills, screenshots, clips, play mode, a playtest, the HUD, the UI gate's tools (ui_look, ui_layout, ui-critic,
    unity-ui) or "UI" in capitals (`shared/capacity.ts needsUi`, `UI_HEAVY_WORDS`; a guess from words, as Live view and
    build work are known). `moveDecision` then leaves out computers whose `maxEditors` is 1; when only such a computer has
    room it waits ("no other computer can take it now (w2046)", naming "one Unity slot ... (w4738)"), except off an away
    computer, where it may go there when nothing else fits. It governs moves; new work's first placement is unchanged.
    - **The move rescue** (w6998, lothsahn's lockout rule; `server/moveRescue.ts`, `machine/moveRescue.ts`): after
      w6985's and w6986's requests moved off BEAST on 2026-11-29, their new workers had to stop for a hand rescue, since
      the sandbox save above covers only the sandbox's uncommitted files, not its ffu slots, its unpushed commits or its temp
      folder. Now `Agents.rescueForMove` (from `moveForRoom` and stop_agent `move_to`) asks the old computer's daemon
      (`move_rescue`, hello `moveRescue`) to read every checkout of that worker: the ffu slots it holds or last held
      (`ffuSlots.ts` holder/freedFrom), its sandbox or light folder, and each clone in its temp folder, plus the temp
      folder's own files (no clones, caches, `node_modules`, `target`, Library; at most 2000 files, 200 MB each, 1 GB in
      all). The owner's setting `moveRescue` (set_app_config, read live; `{ default?, machines?: { <id>: mode } }`, the
      mode of the computer the work leaves) is:
      - `"warn"`: the daemon only reads, and the new worker's handover ("saved") and the journal say what was left where
        ("… has 2 uncommitted file(s), not saved … moveRescue \"warn\""); a computer it cannot ask is journalled only.
      - `"on"`: each checkout with uncommitted files or commits on no remote branch is committed BESIDE it (a separate
        `GIT_INDEX_FILE`, `commit-tree` on HEAD: its worktree, index and HEAD unchanged), kept as a local branch
        `rescue/ffu-slot/<slot>-<session>-<sha>` (a slot, as w5885 names them) or `rescue/move/<request>-<session>-<sha>`,
        and pushed to origin with the worker's GitHub token; a push that fails publishes a git bundle of what origin
        lacks. The temp folder's files go as one `.tar.gz` attachment. The handover names each branch and `att_` id. A
        computer that cannot be asked at the move (offline) gets `SessionInfo.rescuePending`: the handover says the rescue
        is pending, and `Agents.runPendingRescues` runs it 20 s after that computer's next hello and sends the result to
        each moved request's newest worker ("[move rescue, w6998] … is back"), tried at 5 hellos at most.
      - `"off"`: nothing (the recovery switch, needing nobody at any machine).
      Unset: `"on"` on lothdesktop, `"off"` elsewhere (lothsahn, 2026-11-29: "Prototype worker changes in LothDesktop for
      now"). `"warn"` came first (PR #1661); `"on"` was allowed (`moveRescueGate.onAllowed`) by its own PR, merged after an
      independent review and lothsahn's go. Every other computer goes `"on"` with the owner's set_app_config
      `moveRescue {"default":"on"}`, and `"off"` there or per machine undoes it with nobody at the machine. No sweep or reset changed: the old worker's temp folder is already kept while a request it was on is open
      (w4671, `resumable.ts workersOf`), and a slot taken again saves its holder's work first (w5885 `rescueWork`), which
      the rescue reports (`slotRescues`). After w7016's review (on PR #1661): a released sandbox, or one another worker is
      placed in now, is never read (`Agents.rescueSandbox`; the daemon also skips one a live worker runs in or on another
      branch, and the handover says so); its read-only git calls run with `GIT_OPTIONAL_LOCKS=0` (no `.git/index` rewrite) and
      a minute each, and at "warn" it writes nothing, not even its scratch folder; the temp folder walk is async and stops at
      50,000 entries or 20 s (`WALK_BUDGET`); a move waits a minute at most for a "warn" rescue, and the old worker's check-in
      is cancelled before it waits; a push never waits on a credential prompt; a second call for the same session gets the
      first one's answer. Fixed in the enforce PR, before `"on"`: the archive is packed under the portal's attachment cap
      (files picked to 90% of it, the oldest dropped until it fits, and counted as skipped) and a bundle over it stays a local
      branch, named in the handover (H2); the snapshot's index is a copy of the real one, so what was staged is kept (M4);
      no hook of the clone's own runs, since every daemon git call has the fence's `core.hooksPath` (`server/gitHooks`,
      git-lfs's pre-push only), so a push also uploads the LFS files it needs (M5); a
      rescue's publish_attachment carries its `move_rescue` call id (`rpc.rescue`), and the portal answers it for that call's
      own session even when it has stopped or moved (M6); a file the archive cannot hold is counted as skipped, and the exec
      bit is kept (L1); a bundle leaves out only what `git ls-remote origin` still has (L3); and a pending rescue whose
      requests all closed is dropped, while one older than 7 days or failed 5 times is given up and its new workers are told (L5). The second fresh review (w7037, on PR #1673)
      failed a first version that pointed `core.hooksPath` at an empty folder in the scratch space, which sits in the moved
      worker's own temp folder: a hook planted there ran with the GitHub token (H1). The override is gone. Also fixed: the
      bundle base is `--not --exclude=<stale>... --remotes=origin` (two git calls, a command line that grows with stale refs
      only, at most `BUNDLE_MAX_EXCLUDES`), since 1639 shas passed one by one came to about 67,000 characters, past Windows'
      32,767 (M1); "on" saves only with a daemon whose hello offers `moveRescueSave`, which this stage added, and is read
      as "warn" otherwise, while a pending rescue waits for that daemon's update (M2); a rescue saves and publishes for at most
      `RESCUE_BUDGET_MS` (3.5 min), inside the portal's five-minute wait (L3); and a checkout another worker took during the
      rescue is not saved (`stillOurs`, L4). The third fresh review (w7043, on PR #1673) failed that version too. A worker
      that pointed `origin` or its pushurl at a bare repository of its own got its pre-receive hook run inside the daemon's
      push, with the token, since git's local transport strips the fence's config (H1). Now the rescue pushes and lists only
      `origin`'s push URL when it is https on github.com, by the URL itself (so no `remote.origin.*` setting applies), with
      git's file, ssh, http, git and ext transports shut (`REMOTE_GUARD`); any other origin gets a bundle. Its scratch
      folder (index copies, bundles, the archive) is the daemon's own (`<appDir>/.ff-move-rescue/<session>`, removed after
      each rescue), not the worker's temp folder, where a symlink at the archive's name made the daemon overwrite the file it
      named; it is refused if it or its parent is a link or a junction, and the archive is opened with `wx` (H2). A file is
      packed only if it is still the one the walk saw: opened without following a link, its real path still under the temp
      folder, and the same device and inode, so a folder swapped for a link cannot pull outside files in (M1). The stale-ref
      excludes are also capped at 8,000 characters (L2), and `stillOurs` is asked again after the snapshot, just before the
      push (L4). Each fix's test fails with that fix taken out (a script that removes each in turn: 19 of 19). The fourth
      fresh review (w7051, on PR #1673) failed that version too. A checkout's own `http.proxy` with `http.sslVerify=false`
      sent the token to a listener of the worker's on the push and the ls-remote (H-A); the git fence
      (`server/safeGit.ts isNetRedirect`, so saveWork and switch too) now refuses any call that reaches a remote while the
      repository's own config sets a proxy, TLS-check, CA, TLS-backend or curl-resolve key under `http.*` or
      `remote.<name>.proxy`, and turns lazy fetch and LFS downloads off for its other calls. A remote named by the URL itself
      (`remote.https://github.com/....pushurl`) took the push by URL elsewhere (M-A): a checkout whose own config names a
      remote by a URL is not pushed to. On Windows a junction passed every link check (Node's lstat does not call it a link,
      and the JS realpath does not resolve it): each path is now also compared by `realpathSync.native` against its
      parent's (`leadsElsewhere`, M-B), and the link tests run on Windows with junctions (the file is in
      `.github/windows-tests.txt`). File ids are compared as bigints (an NTFS id is past 2^53), and a file with a second
      hard link is not packed (L-A). Mutation check: 30 of 30 on Linux. The fifth fresh review (w7068, on PR #1673) failed
      that version as well. A checkout's own `http.cookieFile` with `http.saveCookies` made the daemon's ls-remote write its
      cookie jar over a file the worker named (N-1, measured on BEAST): the fence now refuses every scanned call while the
      repository's own config sets either key (`isCookieJar`). `git maintenance` and `git request-pull` count as calls that
      reach a remote (N-2). A rescue commit holds untracked files no secret scan has read, and ff-factory's origin is public
      (L-D): the rescue now pushes only to a repository GitHub's API says is private (`privateOnly`, with the run's token),
      and for any other, or when GitHub does not answer, the work goes only in the bundle, a portal attachment. That is safer
      than leaving only the untracked files out, since a token pasted into a tracked file would leak the same way; the
      bundle has no LFS objects, but the game and ffu repositories are private and still get the push. Mutation check for
      these: 9 of 9. The sixth fresh review (w7074, on PR #1673) failed it again. git takes a repository's own
      `core.worktree` (and a `.git` file's gitdir) even when it found `.git` by itself, so a worker that pointed its clone's
      worktree at another folder had the daemon commit that folder's files and push or publish them (S-1, measured on BEAST).
      Every rescue git call is now pinned with GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR to the checkout's git folder as its
      layout has it (`pinCheckout`, w7089's shared `server/checkoutPin.ts`). A checkout is not read when its `.git` is a link, when its `.git` file is not an ffu
      slot's own worktree of the shared clone naming it back, when an object folder or pack is a link, or when it borrows
      objects from anywhere but the main clone. The rescue also wrote its branch, and so a reflog, in the checkout's git
      folder, where a planted junction sent the reflog elsewhere (S-2). It now writes nothing there: the snapshot's objects,
      the rescue ref and the bundle are in a bare repository in the daemon's scratch folder that borrows the checkout's
      objects, the push sends the commit by its id, and a bundle that cannot be published is kept in the daemon's
      `.ff-move-rescue-kept` folder, named in the handover. The private lookup ends with the rescue's time (S-3). Mutation
      check for these: 9 of 10; the one missed, a `.git` that is a link, is refused on Linux by the next check too. The
      seventh (w7101) failed it on git-lfs (M-1, measured on BEAST): `git add -A` runs git-lfs's clean filter, which stores
      each file in the checkout's `.git/lfs` (through a planted junction there) or in a repo-set `lfs.storage` anywhere, and
      `git status` runs it too on any file whose stat changed, at "warn" as well (measured). Every rescue call now carries
      `pinnedConfig`: the reads run no LFS filter (a stat-only change then counts as dirty, and a snapshot whose tree equals
      HEAD's makes no commit), and the snapshot and the push set `lfs.storage` to the scratch repository's own folder. Since
      git-lfs's pre-push then finds only what the snapshot made there and refuses the push for the rest ("missing",
      measured), the LFS objects of the commits origin lacks are first copied there from the checkout's and the main clone's
      LFS folders, each kept only if its content hashes to its name. `core.splitIndex=false` keeps `add` from writing a
      sharedindex file in the checkout (L-1; reading one still freshens its mtime, as git does for loose objects), a
      status or rev-list the fence refuses is the checkout's error rather than "nothing to rescue" (L-3), and the tests
      push by origin's URL as production does, so no remote-tracking ref is written. Not changed: L-2 (a link earlier in a
      checkout's path; no such path reaches the rescue, and a whole-path realpath check would refuse macOS's `/var`).
      Mutation check for these: 5 of 5. Also fixed then: the snapshot's copy of the index had a new mtime, which turned off
      git's racily-clean check, so a file rewritten at the same size in the same tick as the last index write was left out
      of the WIP commit (measured, intermittently); the copy now gets an mtime a second before the original's. And CI's git
      2.56.1 (this machine's 2.53 does not) writes a remote-tracking ref in the pushing repository for a push to a URL that
      is one of its remotes' (measured with both gits): `refs/remotes/origin/rescue/...` in the checkout, naming a commit
      only the scratch repository holds. So the rescue commit is pushed from the scratch repository, which has no remotes
      and reads the checkout's objects through its alternates; `-c remote.origin.fetch=` does not stop the write. It gets a
      copy of the checkout's `refs/remotes/origin/*` and is pushed by its own remote `origin`, set on the command line to the
      checked URL: git-lfs's pre-push leaves out only what `--remotes=<the remote it was given>` names, and from a repository
      with no remote refs it took every LFS object in the branch's history and refused the push for one origin already had
      (measured on Windows CI, "(missing) a.bin"). The eighth (w7134) failed it on three Mediums. M-1: a bundle carries
      only an LFS file's pointer, and its content was only in the scratch folder (the snapshot's) or the checkout's
      `.git/lfs` (an unpushed commit's), so with no push it was lost; now the LFS objects of every saved tip go in a second
      attachment beside the bundle, a `.tar.gz` of `<xx>/<yy>/<oid>` to unpack into `.git/lfs/objects`, which the handover
      names (kept in `.ff-move-rescue-kept` like a bundle when it cannot be published). M-2: the survey read only HEAD, so a
      commit on a branch the worker had switched away from, or a stash, was left behind under "nothing unpushed"; now each
      local branch whose tip is on no branch of origin's, and each stash (`refs/stash` and its reflog), up to 40, gets a ref
      of its own beside HEAD's (`<rescue ref stem>-branch-<name>-<sha8>`, `…-stash<N>-<sha8>`), pushed with it in one
      `--atomic` push or put in the same bundle, and the handover names each. M-3: a scratch folder the daemon could not
      remove (on Windows, one a process past a git call's timeout still runs in) threw away the whole report after branches
      were pushed; the remove is now retried and logged, never thrown, and each rescue first sweeps the session folders under
      `.ff-move-rescue` that are an hour old and not a running rescue's (L-5). Also: unpushed now means on no branch of
      origin's, not of any remote (L-2), and the bundle base's `ls-remote` runs in the scratch repository like the push
      (L-3). Not changed, and why: L-1, git freshens (sets the mtime of) an existing `sharedindex.*` and the loose objects or
      packs `add` finds in the checkout's alternate objects, which is metadata only, as git itself does on every read
      (contents and names unchanged, measured by the reviewer); a loose object planted as a symlink then makes the push fail,
      not lose work. L-4, the push goes to whichever private GitHub https URL the checkout's own origin names, not compared
      with the repository it should belong to; the token is the same person's the worker already holds, so it gains nothing
      new. `.ff-move-rescue-kept` is never swept: what is in it is the only copy. Mutation check for these: 6 of 6.
      The ninth (w7147) failed it on a High. H-1: an ffu slot is a worktree of the shared bare clone, whose `refs/heads`
      and `refs/stash` are every slot's (and the clone's own copy of origin's branches), so M-2's other tips pushed other
      workers' branches as this one's. Whose branches count, decided here: in an ffu slot (a target with `commonDir`) none,
      only its HEAD and files; in a checkout of its own (a sandbox, a light folder, a temp clone) every local branch and
      stash, since that repository is the folder's alone, though a reused game sandbox's may be an earlier worker's (saving
      it too loses nothing). A `rescue/*` branch is never other work: it is a rescue already. M-1: a checkout the rescue
      could not read (a pin refusal, a refused `status`) was left out of the handover, which then said "found nothing
      unpushed"; now it is named as not read and may hold work. M-2: with HEAD at an origin tip and only a stash or another
      branch to save, HEAD's ref made the bundle carry origin's whole history; it is now left out of the bundle
      (`headOnOrigin`), and the bundle's base is taken against all its tips. L-1: two branch names that come out the same at
      one tip (`side.x`, `side-x`) share one ref, as the `--atomic` push refused a ref given twice. L-2: the bundle's size is
      checked before its LFS archive is made, and the archive of a bundle kept on this computer is kept beside it, not
      published. Mutation check: 6 of 6.
      The tenth (w7155) passed it, merged as d226efff on lothsahn's go; its Lows were fixed after the merge (w7160). Low 1,
      whose branches count in a game sandbox, decided again: a game sandbox's own repository is reused worker after worker
      (switch_branch never deletes a branch, keepInStore copies it), so there a branch or stash counts only when its newest
      reflog entry is no older than when the moved worker was placed. The anchor is the daemon's placement record
      (`move-rescue-placements.json` in its app folder: each session's first turn in each sandbox it runs in, so a resume in
      another sandbox and back keeps the first; dropped after 30 days; a rename over a file a virus scanner holds open is
      retried, the temp file removed when it still fails, and the first time kept in memory for the next turn's write).
      The record alone is the anchor. The fresh review w7163 found the first rule, the switch onto the branch alone, lost a
      worker's own stash from before its second switch_branch (P2); w7165 found a resume in sandbox B replaced sandbox A's
      record (P2); w7172 found that taking the earlier of the record and a reflog switch reached back to an earlier worker's
      switch onto the branch HEAD still stood on, weeks old, and claimed that worker's stashes (P2), so no reflog switch is
      used. Left as is: a session back in a sandbox another worker used meanwhile counts that worker's work there as its own
      (saves too much); and a session live across the deploy that brings the record is first recorded at its next turn, so a
      stash or branch it made in that sandbox before then is named as an earlier worker's, still in the sandbox, not saved
      (once per machine, at that deploy). Reflog entry times, not commit times: an old commit branched today
      counts, and a branch or stash with no reflog time counts too. The rest are counted (`othersEarlier`) and named in the
      handover as left for their own workers. With no placement record (an older daemon, or a write that failed), nothing
      tells them apart and
      every branch counts, as before. An ffu slot still counts none; a light folder, a temp clone and a clone inside a sandbox
      count every one (`sandboxTarget`). Low 2: the bundle is published first, and its LFS archive only once the bundle is an
      attachment; a bundle kept here keeps its archive beside it. Low 3: a failed read of the other branches (`for-each-ref`,
      `rev-list --branches`) no longer stops HEAD's own work being saved; it is `othersError`, named in the handover and
      counted as found work. Info: a partial LFS pack's note is kept beside the keep note. The tests are in five files
      (`moveRescue`, `moveRescueGuards`, `moveRescueTips`, and since w9941 `moveRescueLfs` and `moveRescueOthers`, with
      `moveRescueTestKit.ts`), each well under the Windows job's 180 s per-file cap (w7156): `moveRescueTips` alone reached
      186 s on a Windows shard (run 50482404120), so w9941 split it again and the kit builds each git fixture once per file
      and copies it (a fresh one was about 2.4 s of git a test there). Mutation check: 11 of 11, and 9 of 9 for the
      placement anchor.
- **Urgent and frantic work keeps its sandbox between turns, and its resume never sits Queued** (w5260, lothsahn: "A
  worker blocked on CI keeps its sandbox, or at least gets it back first. While a frantic or urgent worker is between turns,
  its sandbox is not given to lower-priority work"). On 2026-11-23 w5186 (frantic, the Build 63 release waited on it) ended
  its turn blocked on CI at 10:18Z and beast/slot5 was released (w846); normal w5252 and w5253 took both free beast sandboxes
  at about 11:3x; CI cleared at 11:46Z and its resume sat Queued (the w4738 home wait) until a person asked at 11:57Z and the
  dispatcher moved it with `stop_agent move_to`, which handed it over on the next worker's branch (the w5186 ledger log).
  - **Kept** (`placeAgain.ts keepWhy`): a worker whose highest open request is urgent or frantic is never released for a
    wait between turns: CI (w846), a deploy, a person, another request (w890), a far check-in, idle time or a daemon
    restart (a wait on its own pair run still releases it, `waitsOnPair`: the pair run needs room, w1945). Its process may still stop (`releaseDue`), and a stopped worker due a release holds its sandbox
    (`holdsSandbox`): not FREE, not claimed for a released worker, so start_agent's FREE test and the queue pass it by, and
    its resume lands in its own sandbox on the next drain. Only strictly higher queued work takes it (the reclaim below;
    equal never takes from equal), and its work being over releases it as for anyone. The trade-off: a sandbox stays
    held through a long person wait of urgent work; urgent and frantic work is rare and short, and a release costs its
    resume up to the whole wait we saw. `stayWhy` and `keptLine` name it ("an urgent or frantic worker keeps its sandbox
    between turns (w5260)").
  - **A released one's resume frees a sandbox or moves** (`PlaceAgain.resumePressure`, `resumeFreeing`; `Agents.roomMove`):
    one released before this rule, or before its request became urgent, whose message finds no sandbox on its computer
    (`placeFor` waits) presses like Queued work (`Pressure.resume`, keyed by its first open request): (1) a sandbox there
    held by **idle** strictly lower work is freed for it (the reclaim below: stopped, released with its work on its branch,
    the release pass run soon); its resume claims the freed sandbox ahead of anyone and the next drain places it, within a
    minute of its message (the test). Placed on its own computer it keeps its conversation; a move starts a fresh session
    that re-reads its work (about 14 min, r290). (2) Else, 20 s after its message (`MOVE_AFTER_MS`, no w4738 home wait for
    it), it **moves** to a computer with room (`moveDecision`: holds, pins, locked screens, Mac and pair limits, game
    against agent work, unpushed commits, as for any move). (3) With nowhere to move (`moveDecision` none or stay;
    `resumePreempt`), it may **pre-empt** a mid-turn low or normal worker on its computer at a safe point (`preemptNotice`:
    finish the step, commit and push, end the turn; never interrupted). Its Queued line says which: "… is freed for it next
    (w5260)", "… is being freed for it from lower-priority work (w5260)", or the move's or pre-emption's.
  - **stop_agent move_to hands it over on its own branch** (`placeAgain.ts workerBranch`, `moveBranchOf`): a released
    worker's branch is the one it was released on, never what its old sandbox holds now, and nothing in that sandbox is
    saved as its work; the handover names its open pull request too, whose head is the branch when its worker's is unknown.
  - Tests: `server/w5260FranticKeepsSandbox.test.ts`.
- **Higher-priority work frees a sandbox** (w3507, lothsahn, 2026-11-07: "Can you please make sure sandbox availability is
  considered based on priority by the dispatcher?"). Before it, priority only ordered the queue: w3496 (a strut fix, high
  then urgent) sat Queued over an hour while m5 had 3 sandboxes held, 1 of 3 agents mid-turn and no editor open
  (workers waiting on CI with their editors up, a near check-in, or idle under 30 minutes, none of which the release above
  frees). `server/priorityReclaim.ts` decides, the release pass (`PlaceAgain.reclaimPass`, every minute) acts:
  - **Pressure** (`Agents.reclaimPressure`): every Queued game request (no pair run, no timed leg: those have their own
    ways to room, w1945, w2055) with no computer that has room for it, by the dispatcher's own room test (`roomNow` under
    `placement()`'s holds, pauses, person-play holds and priority reservations, `roomForWork` with its needs), then again
    with one sandbox free on each computer. The computers that then take it are where a sandbox may be freed: one offline,
    held, paused, short of RAM or of agent slots, or that the work does not fit, never is. Urgent work also lists those
    where one more agent slot would do (for a pre-emption). Nor is one whose freed sandbox would be held for other work
    (w3522): an older pair run of at least its priority that fits there (`pairHoldProblem`, w1945) or timed work on a small
    computer (`timedHoldProblem`, w1995), read as if only that computer had one sandbox free and the hold had just begun.
    The Queued line names the hold ("FF Factory frees no sandbox for it: a sandbox freed for it would be held for other
    work: biscuit: last free sandbox is held for w3347 ..."). On 2026-11-08 at 00:37Z biscuit/slot3 was freed for w3476
    and kept for w3347's pair; at 01:28Z lothdesktop/slot2, freed for w3259, went to w3460's pair leg.
  - **Reclaim an idle holder.** Of the sandboxes there, it takes one whose workers' open work is strictly lower in priority
    (`WorkItem.priority`; equal never), none of them mid-turn: the lowest priority first, then the longest idle, then one
    whose editor is stopped. Its workers are stopped (a live one) and released as any release is: uncommitted work saved and
    pushed on its branch (w656), unpushed commits pushed by the switch that hands the sandbox over (`switch_branch`), the
    branch kept. It resumes when its own wait ends (check-in, gate, message), placed again on its branch like any released
    worker (above), so nothing is lost.
  - **Pre-empt a turn: urgent only, over low or normal, at a safe point.** With nothing reclaimable, urgent work asks one
    mid-turn low or normal worker (once, `priorityReclaim.ts` `preemptNotice`, a system message it reads between tool
    calls) to finish the step it is on (never mid git command, merge, push or release step), commit and push, stop its
    editor and end its turn with "wNNN: paused for urgent wX". It is never interrupted. Its turn's end makes it
    reclaimable; once released, a message ("Carry on") waits in its send queue and resumes it, on its branch, when it is
    placed again. If it has not ended its turn within 30 minutes (`PREEMPT_STANDS_MS`) another may be asked, and if the
    urgent work no longer waits it is told to carry on where it is.
  - **Never taken** (`Agents.reclaimHold`, `PlaceAgain.holders`, as w2055's `preemptVerdict`): a pair run's leg (`pairHold`)
    or a timed leg, the urgent release lane's builder or the nightly, a person-approved bench turn, a bench lock from the
    sandbox, a game player or Unity batch run of its, a Live view, a check-in with its editor up (a build, import or test
    may be in flight), a background job, a worker starting, being moved or being resumed by a message, another kind of
    agent there, or a sandbox not ready. A merge or a release happens in a turn: a mid-turn worker is never stopped, and only
    urgent work asks one to yield. The main clone is never a sandbox; a paused, held or offline computer is never in the
    pressure.
  - **No thrash.** A worker moved for higher work is not taken again for 30 minutes after it is placed back
    (`RECLAIM_PROTECT_MS`: a move costs about 2.5 minutes, so at most two an hour), and its bounce count is kept
    (`SessionInfo.reclaimed.count`, in the ledger lines). One reclaim stands per request for 15 minutes (`RECLAIM_STANDS_MS`,
    the release and a dispatcher turn); one that did not free its sandbox in time is not tried on that sandbox again
    within that span.
  - **The freed sandbox goes to the higher work.** Released workers claim sandboxes ahead of new work (above), so while
    higher queued work lists their computer they claim none there and their resume waits ("higher-priority queued work wX
    (high) takes the next free sandbox on m5 first"); work of their own or lower priority they still go ahead of. The
    release pings the dispatcher (`capacityMayHaveFreed`), which starts the queued request there.
  - **Visible.** The Queued line ends with what FF Factory did for it ("FF Factory freed m5/slot2 for it from worker
    1a2b3c4d (w3400, normal)") or why no sandbox may be taken ("FF Factory frees no sandbox for it: m5/slot1: its work is
    high, not lower than high; ..."; `WorkItem.reclaim`). Both requests' logs get a line, the yielding worker's people's
    orchestrators get one, and the machines log one (`[machines] reclaiming ...`).
  - **No extra sandbox for urgent work** (the proposal's point 6, left out): w3496's limit was sandboxes held with no editor
    open, which a reclaim frees without more RAM or disk; an extra sandbox costs a worktree, a Library and an editor on
    computers sized by RAM and by their editor limit (biscuit's is 1). Should "frees no sandbox" lines show urgent work
    waiting with nothing reclaimable, that is the measurement to decide it on.
  - Tests: `server/w3507PriorityReclaim.test.ts`.
- **A machine exclusion cites a live reason** (w6687, lothsahn: "machine exclusions must cite a live hold and expire with
  it"). For over a day every built-player job was kept off BEAST by "No game player on BEAST (crash hold)", copied from
  brief to brief and into request_pair (`avoid: ["beast"]`), after the one real crash hold (2026-11-26 18:39Z) had cleared
  16 minutes after it was set (w6685). Each minute the blocker watch (`Orchestrators.auditExclusions`,
  `server/exclusionAudit.ts`) judges a pair run's `avoid` before its legs start, a machine pin, and a Queued request's
  `needs` (every computer it leaves out, offline ones included). A machine stays out only for: a live crash hold of the
  request itself or of the request its pair run is for (w6754; another request's hold is not a reason), a hold, pause,
  drain or offline state (a machine hold; a build's or a person's game's hold is a machine hold, and only a key config
  holds is `config`), a config `placement.avoid` or `placement.hold` key, a capability (a Mac for a run with a client,
  w3697; no players; no timed runs for a timed run; Medium integrity for a pre-w5297 player), a computer where a leg of
  the run a retry replaces failed (`WorkPair.failedOn`, set by the server only, w2041), a pin on the machine the work is
  about (its title or brief names it, not as one to avoid) or a pin its worker set with timed_place, or a person's words
  (a `pin_words` pin, the request's or its parent's constraints, a person's note), or a big computer for a timed leg filed for
  small ones and not widened (w11876). Needs that only repeat the request's
  pin are not judged again.
  - **Stage 1, warn-only** (lothsahn's lockout rule): an exclusion with none of these gets one line on its request,
    `w6687 warn-only, nothing dropped: enforcing would drop <machine> from <its pair avoid | its pin | its queue needs>:
    ...`, once per change (a cleared crash hold it was kept for says so), and the same line in the portal journal as
    `[w6687 exclusions]`. Nothing is dropped or re-queued. A line is not written again after a restart (the request's
    log already holds it, or its `exclusionsLogged` marks do, however long the log has grown: w6758) or when a computer
    drops off and comes back (w6754).
  - **Stage 2, config `placement.exclusions`** (w6754): `warn` (the default, stage 1's lines), `enforce` or `off` (no
    audit). Under `enforce` the audit drops an avoid with no live reason (`w6754 enforced: dropped <machine> from its
    pair avoid: ...`) or widens a Queued request's needs with the computer, and the room flag in the same minute starts
    it; request_pair applies no avoid without a reason and its answer says which and why; decide_work queue refuses
    needs that leave out a computer no reason names (never a pair run's: its Steam and cross-OS needs are not facts the
    audit has, w6758). A pin is only ever logged, even under enforce (`w6754 enforce, pins are only logged, ...`); widened
    needs say `added <machine> to its queue needs`. A pair-run retry filed before w6754 has no `failedOn`: the server's own
    cite `an earlier leg of <the run it retries> failed there (w2041)` stands for it (w6758). Every fence, the Mac
    multiplayer-client guard and Ben's m5 hold on game players stay as they are: none of them is an exclusion here.
    Turning `enforce` on is lothsahn's switch.
  - request_pair's `avoid_why` is kept beside each avoided machine (`WorkPair.avoidWhy`) and shown in the line; it is
    never itself a reason. The capacity block carries `Crash holds now (w3740, the live list ...)`, so the dispatcher
    reads holds from the live list and nowhere else.
  - Tests: `server/w6687ExclusionAudit.test.ts`, `server/w6754ExclusionEnforce.test.ts`.
- **What a request's words rule out** (w11722, `server/machineWords.ts`, read by the timed legs' placement and by the
  audit above). A computer is out when a negation stands at most 40 characters before its name in one sentence, unless the
  sentence has one of a few forms known to be about something else: a measurement ("no save has a median of 30 ms on
  biscuit"), a state and then where the work goes ("Not stalled: it waits for a quiet turn on LothDesktop"), "not only
  on", "not excluded from". The sentence must end at the name and ask for nothing ("make sure it was not run on BEAST").
  Any other words keep the computer out: a lost exclusion is worse than a wait.
  - Texts are read oldest first. A later note lifts an exclusion only when it says that and nothing more ("It may run on BEAST.", "BEAST is allowed again."). A note on the request a leg is for lifts only that request's
    own words, and what a person said is lifted only by a person's very words (the note's `verbatim`). A request keeps its last
    20 notes: once a lifting note drops off, the exclusion stands again, and a pinned leg's orchestrator is told.
  - A computer's settings (`noTimedRuns`, `noLoadTests`, `noBuildWork`, `noGpuWork`), holds and pauses are checked apart
    from the words, and no words lift them.
  - A leg pinned to a computer its words rule out does not start: the words stand, and its person's orchestrator gets
    `PIN CONTRADICTED (w11722)` in the first pass that sees it, once per contradiction, and once more when a newer note
    seems to allow the computer and lifts nothing.
  - Tests: `server/w11722MachineWords.test.ts`, `server/w9287TimedLegExclusions.test.ts`.
- **The numbers are judgments**: 85% RAM (BEAST at 86% was overloaded, LothDesktop at 47% had room; one more editor
  takes 8-12 GB, about 15% of 64 GB) and the 10-point margin (one agent of ten slots, or about 6 GB of 64). Live agents
  count, not only mid-turn ones, because an idle agent's process holds its memory too (docs/orchestrators.md, "Agent
  limits and idle workers").

### Agent limit (w10894)

lothsahn: "Let's just set the agent limit on machines and each agent, light or otherwise, takes one agent slot", and "If
machines differ, it should be a setting you can change". Every computer has one agent limit, by the same code and default.
`machine_settings` with `machine`, `setting: agentLimit`, `value` (a whole number from 1 to 64, whatever its sandbox count,
or `default`) and `why` sets it:

- It is kept on the machine record (`Machine.agentLimit`, with who, when and why in `Machine.limitSettings`), so it survives
  portal restarts, updates and a redeploy. The daemon gets it at once in a new `welcome`; nothing restarts.
- It holds for new starts and resumes (`capFull` on the portal, `agentLimitRefusal` on the daemon). Lowering it ends no
  running agent: nothing new starts until fewer run than the limit.
- `machine_settings` with only `machine`, and `list_machines`, read back the number set, the number placement uses and how
  many run, and say so when they differ.
- A change answers first with what it did, read back from placement: "biscuit: 8 -> 5 agents, 4 running", "agent limit 5
  already, nothing changed", or "NO EFFECT" with the number placement uses (a play-only computer runs no agents).
- Editors (`max_unity`), sandboxes, CI runners and the CPU, RAM and disk rules keep their own limits.

Three numbers of a computer are easy to mix up. `machine_settings` with only `machine` reads all three back:

| Number | What it limits | Changed with |
|---|---|---|
| Agent limit | Agents running (mid-turn) at once, in a game sandbox, a light agent folder or standing | `machine_settings` `agentLimit` |
| Folder limit | Light agent folders kept on disk, most of them of agents that wait. It stops no start: above it the longest stopped workers' folders are deleted | Nothing: it follows the agent limit, never under 4 (`lightFolderCap` in `set_app_config` can pin a number, owner only) |
| FFU build slots | FFU checkouts that may build at once | `machine_settings` `ffuBuildSlots` |

Status lines read "4 of 5 agents": the agents running, of the agent limit.

Until w10894 a computer had a cap for game sandbox work (`max_sandbox_agents`, now refused by `add_machine`) and twice that
in total with light agents. The first start on the new version writes each computer the cap its
game sandbox work had (`migrateAgentLimit`), so neither game work nor the total rises before someone sets a limit. For a mixed rollout: an older daemon is sent the limit in the fields it
knows, and a newer daemon under an older portal takes the old total (`limitOfWelcome`). Tests:
`server/w10894AgentLimit.test.ts`.

## The portal's own host as a machine

`add_machine {id: "BEAST", local: true}` runs a daemon on the portal's own computer, deployed and controlled without
ssh, which runs this host's sandboxes (BEAST's five moved in place on 2026-10-05; the portal's own pool and the tool
that moved them are gone, w510). Its base clone, sandbox root, protected paths, disk thresholds and Unity MCP server
default to the portal's config; its limits and Library seed are `add_machine`'s own (`max_sandboxes`, `max_unity`,
`library_seed`, …). Protocol 6 added the `adopt`/`release` sandbox ops (the daemon still answers them; the portal no
longer sends them) and the pool's total agent limit, Library seed, below-normal editors and protected paths. Everything
about it: [beast-machine.md](beast-machine.md).

## Moving the portal

A daemon dials the URL written into its `daemon.json` at deploy (`portalUrl`). When the portal moves (to the VM on
the FFBox host, [portal-on-ffbox-host.md](portal-on-ffbox-host.md), and back for a rollback), `relocate_machines {url,
machines?}` (protocol 8, w466) sends every connected daemon the new base URL. No redeploy, and no ssh.

- **What the daemon does:** it checks the URL (http or https, a host, no path) and keeps it in `daemon.json` before
  answering. That file is fsynced and renamed into place, with the versions before kept beside it. The URL it had is
  kept as `previousPortalUrl`. It answers `relocate_result`, then drops the link and dials the new URL.
- **Agents run on:** nothing about them depends on the link. Their events wait in the daemon's outbox and are sent on
  reconnect. Its token is unchanged.
- **The fallback:** until a portal answers, the daemon dials only the new URL for 10 minutes
  (`RELOCATE_FALLBACK_MINUTES`). After that it dials the new one and the old one in turn, so a move that never comes up,
  or is rolled back, does not strand it. The first portal that answers settles it: that URL stays in `daemon.json` and
  the fallback goes. A daemon restarted meanwhile (a reboot) reads the same fields and carries on the same way.
- **The portal that sent it:** it marks the machine `relocatedTo` and treats the drop as intended, so nothing is resumed
  there. Its offline watch does not redeploy the machine while it is away, which would pull it back. The mark goes when
  the daemon says hello there again. The record's `portal_url` stays that portal's own address, the one its redeploys
  write; use `add_machine portal_url` to change it.
- **Old daemons:** one from before protocol 8 is refused with "let it be redeployed first". It cannot be relocated, only
  redeployed with a new `portal_url`.
- **At the cut-over** (w499): a `restart.request` with `relocate: "<url>"` and `hold: true` makes the old portal drain,
  relocate every connected daemon, write the outcome to `data/relocate.result.json`, then `drain.done`, and hold for the
  stop ([restart.md](restart.md), "Files in data"). The VM's `fffctl migrate --cut-over` writes it over ssh, so the
  daemons move while the old portal still answers their acks, and before it stops.

**Pinned hosts** (w5576, [portal-pin.md](portal-pin.md)): a daemon follows a relocate only to a host in
`PINNED_PORTAL_HOSTS` (machine/portalPin.ts). Stage 1 warns only. Add the new host, and let the rollout reach every
machine, before you relocate.

**The portal's own host as a machine** (BEAST, `local`) is reached without ssh and dials the portal at loopback. When
the portal leaves it, `convert_machine {machine, to: "ssh", ssh_host, portal_url}` (w466, docs/portal-on-ffbox-host.md
change 3) makes it a machine reached over ssh. `to: "local"` turns it back, on the portal's own Windows computer, which
must hold its main clone.

- **What changes:** the record only (`convertMachineRecord`): `local`, its host and its `portal_url`. Its id, token,
  sandboxes, agents, limits, pool settings and protected paths stay.
- **Nothing else moves:** its daemon stays connected as it is, and its agents run on. `relocate_machines` is what points
  a connected daemon at another portal.
- **Kept for later redeploys:** to ssh, it keeps the Unity MCP server and the idle-editor stop it had from the portal's
  config (`daemonExtras`), so its ssh redeploys write them. It drops "no Max file" and "no clean-up of its own", which
  only made sense with the portal on the same computer.
- **`redeploy: true`:** writes the new way into its `daemon.json` at once, with a new token. It is refused, before
  anything changes, while agents run there.
- **One local machine at most.** A machine whose clone is not on this computer cannot become it.
- **The migration script** rewrites a copy of `state.json` with the same function (portal-on-ffbox-host.md 7.3, step 5).

**Full-profile child daemon (w8946, H4).** Most project child daemons run in `profile: 'light'` (plain agent folders, no game checkout or Unity). A project that owns the machine's game checkout, Unity editors, sandboxes, and FFU runners (Final Factory once it runs as `/p/final-factory/`) is assigned with `profile: 'full'`:

- **At most one per machine:** `Projects.setMachine` refuses a second active `profile: 'full'` project on the same machine.
- **In-place game root, isolated child secrets:** The child sets `sharedRoot` to the parent's worker root so it uses `<root>/repo`, `<root>/sandboxes`, and Unity in place without cloning or moving 50+ GB of sandboxes, while keeping its own `daemon.json`, `secrets/`, `temp/`, and `rpc/` under `<root>/children/<project>/`.
- **Ownership handover (`gameOwner`):** On `project-assign` with `profile: 'full'`, the parent hands over `sandboxes.json` and yields game/Unity ownership (`gameOwner`) to the child once no worker of the parent holds a sandbox and nothing of the pool runs; on `project-unassign`, the parent reclaims it once the child's workers have finished (docs/multi-project.md, w11545).
- **One clean-up per computer (w11545):** Only the parent sweeps, frees low disk and stops slot growth on the shared root. The child does none of it. Each writes what its portal says holds work to `shared-root-facts.json` in its own app folder every 15 s (`machine/sharedRoot.ts`), and judges by both. While the other's facts are missing or older than 90 s, nothing on the root is taken for finished.
- **Each portal keeps to its own light folders (w11587):** Each daemon also writes which light agent folders it made (`made`), used or not. The main daemon's are those on disk that no project's daemon made. A daemon starts no worker in, makes, releases or deletes none of the other's, empty or not, and its portal lists them as another portal's (`otherPortal`): not counted, not free, not swept. A worker refused a start there gets a new light folder on the same computer, and the old one stays. While the other's facts are missing, or are from code that does not say what it made, a folder this daemon does not know as its own may be the other's: nobody starts there, and the worker waits instead of moving.
- **What a disconnected project leaves (w11573):** Its last facts stay in `shared-root-retired/<project>.json`. Its light folders are listed with `leftBy` and are still not counted, free or swept. A person frees one (`DELETE /api/machines/:id/left-folders/:folder`, admin, or `delete_sandbox`) through the daemon's usual checks; `force` does not override them there. Facts dated more than 5 s ahead of the clock count as old.
- **Offline machines (`pendingAssign`):** Assigning a full-profile project while a machine is offline is refused, as its daemon cannot say `fullProfileShared` (w11545). A share queued before that rule has `pendingAssign: true` in `projects.json`; when the machine reconnects (`onFullProfileHello`), the hub issues the cell credential and pushes the assignment automatically.

## Not in v1

Machines other than Macs and Windows PCs.
