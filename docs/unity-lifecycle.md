# Unity editor lifecycle: start, stop, restart, hang and crash recovery

Unity editors crash and freeze often. The harness manages them fully, without asking anyone: agents
restart their own editor with a tool, and a watch restarts a hung or crashed editor by itself.
Since w510 (2026-10-06) every editor is a machine daemon's, BEAST's included; the portal runs none and has no editor
watch of its own. The dialog watchdog (modal dialogs, recovery prompts) is separate: [unity-dialogs.md](unity-dialogs.md).

## Tools

| Who | Tool | Actions |
|---|---|---|
| worker in a machine sandbox (a Mac, a Windows PC, BEAST) | `mcp__machine__unity` | `status`, `start`, `stop`, `restart` of its sandbox's editor; `force: true` kills a frozen editor at once; `clear_batch` ends the machine's orphaned or hung batch builds, and the asking worker's own stalled ones within 10-20 min ([below](#orphaned-and-hung-batch-builds-are-ended-w791)) |
| orchestrator | `unity` with `sandbox` (`<machine>/<name>`, or `machine` plus a bare name) | the same, and `log`; a machine alone (its main clone) is refused (w536) |

A normal stop asks the editor to quit, then kills it after 30 s. A forced one
kills at once. Both kill what the editor started and any crash reporter left open for the project
(`UnityBugReporter`, `UnityCrashHandler64`), then remove a stale `Temp/UnityLockfile`. Start picks a
fresh log name when the old log is still locked. Restarting is fine with unsaved scene changes.

In a machine sandbox (BEAST's included), workers must use the tool, never kill Unity by hand: other sandboxes' editors
and the live game run on the same machine (`server/guard.ts`). No agent works in a machine's main clone (w536), and
the daemon runs no editor or watch for it, and its owner's own editor there is the owner's to use, not a wall for
work: a request that explicitly asks for work in the clone carries a grant (orchestrators.md, "Work in a machine's main
clone"), and its worker saves the scenes, quits the editor through the bridge, backs up, fetches and checks out, and
reopens Unity, never asking the person (w935 and w936, Ben: "You can close Unity."; ff-agents `editor-ops`, "An editor
open on a project you must change is yours to close").

## Hang and crash detection

`server/unityHang.ts` holds the verdict (`editorVerdict`), used by the daemon's watch (`MacUnityWatch`,
`machine/unity.ts`; the portal's own copy of the watch is gone, w510). Signals:

- **Process**: the editor is gone without a stop we asked for, or Unity's bug reporter is open for
  the project. (`UnityCrashHandler64` alone is not evidence: it runs beside every Windows editor.)
- **Window** (not used now): Windows' "not responding" for the main window (`IsHungAppWindow`, from
  `scripts/unity-windows.ps1`). Only the portal's own watch passed it to `editorVerdict` (`notRespondingSince`); no
  daemon does, so on a Windows machine the "window not responding" rule below never fires.
- **MCP bridge**: a JSON `{"type":"ping"}` over the MCP-for-Unity socket (port from
  `~/.unity-mcp/unity-mcp-status-*.json`, matched by project path). The editor answers it from its
  main thread (`EditorApplication.update`), so a frozen editor cannot; the bridge's bare framed
  `ping` is answered by the socket thread and proves nothing. A silent bridge only counts once it
  has answered for that editor: an editor whose bridge was never reachable is not judged by it.
- **Log growth**: imports, compiles, test runs and builds all write to the editor log as they go.

An editor is **hung** only when it is silent on every channel for long:

| Rule | Value (`DEFAULT_HANG`, `server/unityHang.ts`; no config since w510) |
|---|---|
| window not responding AND log silent | 180 s (`notRespondingSeconds`; unused, see above) |
| bridge not answering AND log silent, not reloading | 10 min (`bridgeSilentMinutes`) |
| bridge says reloading (domain reload, compile) AND log silent 10 min | 45 min (`reloadingMinutes`) |
| starting, log silent | 15 min (`startupStallMinutes`), for an editor the watch started |

A long import, compile or test run keeps the log growing, so it is never killed. An idle editor's log can be silent for hours, so the log never proves a hang by itself: the bridge does, and only after a quick ping (8 s) and a long one (60 s) both fail, since a throttled editor answers late but a frozen one never. On a Mac a silent bridge counts for nothing while the display is asleep (`pmset displaysleepnow`, App Nap throttles everything), and App Nap is turned off for Unity (`defaults write <Unity's bundle id> NSAppSleepDisabled -bool YES`, when the daemon starts and before every launch; it applies from the editor's next launch). A modal dialog is
never a hang: it is the dialog watchdog's business (seen in the last 3 minutes).
The daemon looks at each editor every 30 s.

## Automatic restart

On a hang or crash, `MacUnityWatch` (the machine daemon, every 30 s; before w510 the portal's `SandboxManager.autoRestart` did the same for its own editors):

1. force-kills the editor and what it started, and its crash reporters. On a Mac, a game player (any `.app` other than Unity's, e.g. the host player launched from the editor), another project's editor, Unity Hub and node/claude are never part of that, nor what they started; the result names what was left running;
2. clears the stale lock;
3. starts the editor again; the dialog watchdog answers the recovery prompts as usual;
4. records it: a `[unity] machine <id>: …` message to the orchestrator and a host notification (the daemon's
   `unity_event`, `machines.unityEvent` in `server/index.ts`);
5. messages the sandbox's (or machine's) agents that were busy or active in the last 30 minutes: "Unity of your sandbox
   was restarted automatically at <time> …; re-pin it … and continue where you left off."

At most **3 automatic restarts per 30 minutes** per editor (fixed in `MacUnityWatch`, `machine/unity.ts`;
restarts asked for with the tool do not count). Past that the watch stops restarting it and the orchestrator is told
once per window ("leaving it for a person (the unity tool still restarts it)"). The portal's `unity.autoRestart`
config (`max`, `windowMinutes`, `enabled`) is retired.

On a Mac, the watch restarts an editor it did not launch only on a hang it can prove through the
bridge; an editor that disappears is restarted only with crash evidence (the bug reporter, or a
crash at the end of `~/Library/Logs/Unity/Editor.log`), never when someone quit Unity. It never
touches git.

## Config

None for the watch since w510. `unity.hang`, `unity.autoRestart`, `unity.watchdog`, `unity.editorPath` and
`unity.extraArgs` are retired keys (`RETIRED_CONFIG_KEYS`, `server/config.ts`): a config that sets them loads and
ignores them, and the portal names them once at startup and in `system_status`. What stays under `unity` is
`idleStopMinutes` (an editor whose sandbox has no agent activity for that long, and no agent mid-turn, is stopped; 120)
and `mcpServer`, which the portal hands to its own computer's daemon (`localDaemonExtras`, `server/machines.ts`); on
another machine they are `daemon.json`'s `sandboxIdleStopMinutes` and `unityMcpServer`.

The machines (Macs and Windows PCs, [machines.md](machines.md#windows-machines)) get the watch and the `unity` tool with the daemon: redeploy it (`add_machine`) after an
update. An older daemon ignores the `unity` message, and the tool times out with that advice.

Tests: `server/unityHang.test.ts` (verdicts, budget, a fake bridge), `server/macUnity.test.ts`
(the Mac stop/start/restart and the watch).

## Unity slots: every editor counts

**Why** (w469, Lothsahn on 2026-10-05: "Can we just account for every unity editor process that's running?" and "Can
we make batch builds count towards unity editors?"). LothDesktop reached 63 of 64 GB of RAM and 100% CPU with one
interactive editor and three `-batchmode` player builds (about 24.5 GB of Unity.exe and 21 GB of Burst's bcl.exe), while
its limit of 3 counted only the interactive editor.

**What counts** (`machine/unitySlots.ts`, `unityProcesses`). A machine's `max_unity` counts every top-level Unity editor
process running there, whoever started it: sandbox editors, a person's own editor (in their clone), `-batchmode`
builds and test runs, a second editor for a peer run, editors started by scripts (the nightly harness, ffmode, clone
tools). A Unity process is the Unity binary itself (Windows: image name `Unity.exe`; a Mac: a command line that starts
with `.../Unity.app/Contents/MacOS/Unity`), so a script whose arguments name Unity does not count. Not counted:
AssetImportWorkers (`-name AssetImportWorkerN`, `-parentPid`, or any Unity started by a Unity), bcl.exe,
Unity.ILPP.Runner, the shader compiler, Unity Hub, and built game players (FinalFactory.exe or .app), which are shown
beside the count ("2 game players (not counted)") because the RAM gate below already covers them: a player takes 2-3 GB,
a fifth of an editor with its build.

**How it is counted.** Each Unity process belongs to the slot holder whose process started it (its nearest ancestor that
holds or waits for a slot, or a project the request named), else to the sandbox whose project it has
open, else to nobody (started outside the gate: a person's own editor among them, w536). A holder counts its granted slots or its Unity processes, whichever is
more; a sandbox counts its editor from the moment it is starting; each process outside the gate counts one. So
"editors 4 of 3: 1 interactive, 3 batch" is the real load, and nothing more is granted while it is over.

**Reading a kernel OOM report** (w6994). The kernel's process list names every Unity binary `Unity`, AssetImportWorkers
included, and shows no command line, so three `Unity` rows are not three editors. An editor brings its own
Unity.ILPP.Runner and UnityAutoQuitter; an AssetImportWorker is a smaller `Unity` (about 0.8 to 1.2 GB) with only its own
UnityAutoQuitter, started after the editor. Count editors by the `ffw-unity-<sandbox>-*.scope` units the journal shows
started and not yet ended, and the editor log's `Starting new worker id: N` lines. biscuit's OOM kill at 2026-11-26
22:12Z listed three `Unity` rows (12.6 GB with swap): slot1's one editor and its two import workers, while its cap of 1
was refusing slot2's editor ("editors 1 of 1: 1 interactive, 0 batch").

**The gate.** An interactive editor goes through `unity start` as before; a start is refused while the machine is full
or launches wait ahead of it, with the counts and who holds the slots (a restart keeps the slot its editor had, so a
hung editor always comes back). Every other launch takes a slot through a mailbox the daemon arbitrates, the
**`unity-slot`** command (first on the PATH of every agent the daemon runs) or the game repo's
`scripts/unity_slot.py`, which its build and audit scripts call themselves:

```sh
unity-slot run [--count N] [--label "<what>"] [--project <path>]... [--timeout <min>] -- <command> [args...]
unity-slot run --count 0 --bench exclusive [--label "<what>"] -- <command> [args...]  # bench ticket only (e.g. FFU timing, w11443)
unity-slot run --detach [--log <file>] ... -- <command> [args...]   # prints a job id, returns at once
unity-slot wait <id>                                                # follows a detached run, exits with its code
unity-slot acquire [--count N] [--label ...] [--ttl <min>]   # hold in the background, prints the id
unity-slot release <id>
unity-slot status
```

`run` waits its turn, runs the command and frees the slot when it ends (its exit code is passed on). Launches inside a
`run` pass straight through (`FF_UNITY_SLOT_HELD`), so a script that wraps itself does not ask twice. Without a slot
arbiter on the machine (no FF Factory daemon, or one from before w469) it runs at once and says so.

**A `run` dies with whatever started it** (w1874). On biscuit, 2026-10-23, a worker ended the background shell that ran a
build script; its `unity-slot run` (pid 2460427) got no signal, lived on under the user's systemd, and kept its hung batch
Unity (pid 2460462) holding a slot and the sandbox's Library. Now `run` looks every 2 s (`CALLER_WATCH_MS`) whether its
caller is still there (Linux: its parent pid read live from `/proc/self/stat`, since node's `process.ppid` is the value
at start; a Mac or Windows: whether the caller's pid is alive), and SIGTERM or SIGHUP ends the run too. Either way it
stops the command's whole tree: SIGTERM, then a hard stop 20 s later (`stopTree`; a hung Unity ignores the polite signal).
So `nohup unity-slot run … &` from a shell that then exits is not a way to keep a build going: the run ends with its
caller. A run also records its agent's session (`FF_SESSION_ID`) in its request file, which tells the reaper whose build
it is (below). Tests: `server/unitySlots.test.ts` (`callerGone`, a real wrapper whose caller is SIGKILLed ends its command,
`runsIn`).

**A long queue: `run --detach`** (w4740). A worker's background task runs at most 2 h (Claude Code's ceiling for
`run_in_background`), and a run's time in the slot queue counts toward it: on LothDesktop, 2026-11-17, w4488's player
build queued 1 h 50 min and its task was killed 10 min into the build (r290). `run --detach` starts the same `run` as a
process of its own (`detached`: its own session and process group, so a kill of the task's group misses it, and no caller
watch: a keeper process, w11619, is its parent until it ends), its output appended to `--log` (default `$TMPDIR/unity-slot-<id>.log`), and returns at once with the job id.
The job writes `job-<id>.json` (pid, label, log, session) and, when it ends, `job-<id>.exit.json` (the command's exit
code) in `<TMPDIR>/unity-slot-jobs` when `TMPDIR` is the agent's own `ffa-<session>` temp folder (w5616: a folder its slot
owns), else in `jobs/` of the slot mailbox. `unity-slot wait <id>` looks in the session's folder first, then in `jobs/`
(a job started before the update). It shows the end of the log, follows it, and exits with
that code (1 when the job is gone without one); it is run again, in a new background task, if its own was cut off.
The job keeps the worker's environment (`FF_SESSION_ID`), so `ff-leftovers end` and the session sweep end it like any
process of the worker's; a bench ticket it holds still wants the worker busy (a background `wait`, or a turn: w3715).
Test: `server/unitySlots.test.ts` ("w4740: run --detach survives its task being killed while it queues": a real queue,
the task's process group SIGKILLed, then `wait` returns the command's output and exit code twice).

**The keeper** (w11619): `run --detach` and `acquire` start `unity-slot __keep ...`, detached, which starts the real job and
waits for it. On Windows node ends every child it did not start `detached` when it exits (libuv's kill-on-close job object;
`unref()` does not change that), and a `detached` child has no console, so what it starts leaks `OpenConsole.exe` (w11317).
From w11317's fix (#2722, 2026-12-25) to w11619 each detached run on Windows died with the call that started it. The keeper
is also the live owner the build reaper looks for. Test: `machine/w11619UnitySlotCli.test.ts`, on all three OSes.
`--help` or `-h` anywhere before the `--`, on any subcommand, prints the usage and takes no slot.

**The queue** (`assess`):

- **All or nothing.** A request takes all its slots at once or none. A peer run that needs two editors asks for 2.
- **Priority first, then holders** (w5324). Waiting requests go by their session's request priority, frantic > urgent >
  high > normal > low (`priorities.json`, read live at each look). Within one priority, requests from holders (a sandbox
  whose editor runs, a run that already holds slots; agents in a sandbox carry `FF_UNITY_HOLDER=sandbox:<id>`) go first,
  then new requesters, oldest first in each. A sandbox whose editor was stopped with the tool in the last 5 minutes keeps
  a holder's turn, so a worker that stops its editor to build its own project in batch mode is not sent to the back of
  its priority. The first that does not fit stops the queue, so singles never starve a peer run waiting for two. Until
  w5324 holders went ahead of priority (w4620), so a normal sandbox whose editor was up went ahead of a frantic
  newcomer: w5291, a frantic Build 64 release item, waited about 2 h on LothDesktop on 2026-11-23 (lothsahn: "If w5291 is
  frantic priority, how is it waiting for a slot?").
- **A higher priority takes an idle lower editor's slot, cleanly** (w5324; lothsahn: "High priority work should also
  preempt lower priority work as well, cleanly, of course"). When the head of the queue does not fit, `assess` names in
  `preempt` the running sandbox editors of strictly lower priority (their `editor:<sandbox>` session's) that hold their
  slot alone, lowest first, enough for its count, or none. The daemon (`slotPreemptClose` in `machine/daemon.ts`)
  closes each through the editor, as an idle Live view is closed (`idleCloseEditor`: save the scenes and assets, then
  quit), never by a kill, and skips it while the worker's Unity MCP calls hold the editor's ticket (a compile or a test
  run, or one in the last 5 min) or, in the same main-thread call as the quit, while it plays, compiles, imports, runs
  tests (Test Framework's `TestRunnerApi.IsRunActive`, MCP for Unity's `TestRunStatus.IsRunning`) or builds a player
  (`BUSY_LINES` in `machine/liveIdle.ts`). A skipped close is asked again after 60 s (`PREEMPT_RETRY_MS`). Never a
  victim: an equal or higher priority, the waiter's own sandbox, a place with a granted run beside its editor (a build
  or a test run under `unity-slot`), an editor still starting. The closed sandbox is marked `slot:<request>` (a bench
  close, `benchClosed`), kept closed while that request waits or runs (`keptClosed`), then the bench turn starts it
  again and its worker is told at its next message. The waiting reason says it: "held by sandbox:slot2 (w5293,
  normal), ...; takes the slot of sandbox:slot2's editor (normal) once idle (w5324)".
- **A half-held pair goes one level up for its other side** (w5341; lothsahn: "When work needs a two machine run for any
  reason and it's already got a slot on one machine, raise it a priority level for getting the other machine slot so that
  the pair can get running"). A pair run's legs start together (`request_pair`), so what one leg can hold while another
  waits is a Unity slot. While a leg's sandbox holds one on its machine (its editor is not stopped, or a granted
  `unity-slot run` of it) and a leg on another machine holds none, the portal sends the waiting leg's session one level up
  in that machine's priorities.json (low→normal, normal→high, high→urgent, urgent→frantic; frantic stays), with a `pair`
  mark `{half: 'waiting', from, work, since, others}`, and marks the holding leg `half: 'held'` (`server/pairRaise.ts`,
  `Agents.markPairRaises`). Its editor start (`editor:<sandbox>`, `editorSessions`) carries the same. The raised level is
  the one every comparison uses, the queue and w5324's preemption alike. It ends at the next push (each minute) after the
  held side lets go, or once the waiting side gets its slot. The waiting reason starts with it (the ledger clips a reason at 120 characters): "raised one level (normal →
  high): pair half-held, w9000's other side holds a slot on lothdesktop (w5341)", and a held side is named "a pair's held
  side" among the holders. **No loop and no deadlock:** as a preemption victim a held side counts one level up too
  (`heldSideKept` in `machine/unitySlots.ts`), so a raised leg of the same level never takes it (two pairs that each hold
  the side the other needs would otherwise take each other's sides, lose their raises and swap, over and over); only an
  older pair's raised leg (its start, then its request id) may take a younger pair's idle held side, so of two crossed
  pairs the older one runs first and the younger one waits at its own priority. A real higher priority (frantic over a
  normal pair) still takes a held side.
- **No deadlock.** A waiter that holds slots (its own process's, or its sandbox's open editor) and asks for more than the
  limit leaves it is refused at once ("ask for all N at once"). When every slot in use is held by waiters, nothing would
  ever free one: a later waiter that fits goes first (it can finish), and if none fits the newest waiting holder is
  refused, so two runs never each hold part of what they need and wait forever (tested: two 2-editor peer runs on a
  limit of 3, all at once and one editor at a time).
- **Stuck or crashed holders.** A waiter or holder whose process is gone, or whose request file was not touched for 90
  s (the client touches it every 15 s), is freed at once and the orchestrator told. A waiter that has held slots while
  waiting for 30 minutes is refused. `acquire` holds for at most its `--ttl` (120 min). A waiter still alive whose
  request was dropped that way (suspended, then resumed) files it again under its first time and keeps its place; before
  this it waited silently for a grant that could not come (LothDesktop, 2026-10-07: a `run` waited 4 h).
- **RAM.** On a machine with `max_unity`, no slot is granted while RAM use is at 85% or more (`UNITY_RAM_PCT`, the
  placement's busy line), `unity start` included: one more editor takes 8-12 GB and a Burst build 4-10 GB more, about a
  quarter of 64 GB, and LothDesktop paged at 63 of 64. The queue waits; after 10 minutes on RAM the orchestrator is told.
  This host's own daemon's guard has a free-RAM gate on its editors too (`limits.minFreeRamGB`, 10 GB, handed to it by
the portal; `server/hostHealth.ts` `blockReason`); where `max_unity` is set, the memory rule below stands in its place.
- **Memory: a Unity starts only where it fits (w10901, w11443).** One rule, `shared/unityMemory.ts`, for the placement and the start
  itself, on every computer alike. The free memory must hold what the Unity grows to (editor 18 GB, batch build 15 GB,
  plus 4 GB left free; together at most 60% of the computer's RAM), what each CI job there may still take, and what running builds
  and Unity started lately have yet to take. **A CI job held at its first step by a timed run counts**: it runs as soon as
  that ends. Only the holder of that timed run starts without counting it.
  - *The count.* `<root>/ffu-sandboxes/build-gate`, the claims folder of ffu's `build_gate.py`: every CI step and worker
    step it admits writes there what it may still take. The daemon writes one claim for all its Unity, only for what they have
    yet to grow into (peak less held, until 30 minutes old), since CI's gate waits up to 20 minutes on claims. Workers'
    builds in ffu slots write none, so `machine/memClaims.ts` counts those from the process list (4 GB each, less held;
    a cargo that compiles nothing, such as `cargo fmt` or `cargo metadata`, counts nothing) only while they are
    compiling/linking or starting up (within 10 minutes of start; small test runs with no compiler/linker count no growth,
    and trees under a live `claim-<pid>` ancestor are never double-counted). Non-Unity timing runs (e.g. FFU) pass
    `unity-slot run --count 0 --bench exclusive` to take only an exclusive bench ticket with no Unity slot or memory hold.
  - *A CI job* counts what its kind has been measured to peak at, less what it holds now (w11487, `machine/ciJobMemory.ts`):
    the memory it holds is already missing from the free figure. The kind is the job's name, the peak the largest of its last
    20 runs on that computer (`ci-job-memory.json` beside the daemon's config); a kind with under 3 measured runs counts at
    least 10 GB. A build that a pause holds still counts nothing.
  - *The start.* It writes its claim, looks again, and only then starts, one start at a time: two starts at once, or a start
    and a CI step, never count on the same memory.
  - *It does not fit.* `unity start` answers "Queued (w10901)" with the free and the needed memory, holds no slot, and
    starts by itself when memory frees: by priority, then the oldest. `unity stop` takes it out. After 30 minutes only CI
    jobs and claims hold it (programs that stay give nothing back), with 14 GB still asked beside a CI job.
  - *Its turn* (w11487, `machine/editorTurn.ts`, the same on every computer). After 10 minutes at the head of the queue, new
    worker builds there wait behind it (paused as for a CI job, 15 minutes at most each); one already compiling goes on.
    No running CI job or build is ever stopped. Once it has started the waiting builds go on one by one as
    memory allows, all of them after 10 minutes.
  - *CI runners are never held for memory* (lothsahn, w7010: "They should only be paused when the exclusive lock is held"). When
    CI alone keeps an editor waiting over 20 minutes the portal's log says so at its start and its end, with how long and for
    which editor, and does nothing else: `grep "would hold CI runners"` (`server/editorWait.ts` `ciHoldsPass`).
  - *Over 30 minutes* the request's row says what holds it and which computers have a slot and memory now, and the dispatcher
    is told the same (`server/editorWait.ts`), again every 2 hours. The daemon's log has each step: `grep "editor turn"`.
  - *Placement* (`server/placement.ts` `pickComputer`) gives game work to a computer whose memory holds an editor now, or
    where a free sandbox already has one up, before any other.
  - *Not covered*: a restart of a running editor keeps its slot and is not checked; a computer without `max_unity` has no
    slot queue, so there only the placement counts; one that reports no memory keeps the RAM % rule alone.
  - *Why*: on 2026-12-23 at 23:22:59Z an editor started on biscuit with 15.4 of 26.5 GB free, 2 s after a timed run ended.
    CI's `check (Linux)` was still held and counted as no job. The editor grew to 13.6 GB beside the job's compile and the
    kernel killed it at 23:50:46Z.
- **The backstop.** Unity started outside the gate counts all the same. When the machine stays over its limit for 15 s
  (`OVER_NOTICE_MS`; an editor that quits is counted outside for a few seconds) the orchestrator is told once ("over its
  limit... Started outside the slot gate: batch FinalFactory (started by python.exe)", each with its parent's name), and
  again when it is back. A Unity process whose command line shows no `-projectPath` (a Windows listing can give an empty
  one) is matched to its sandbox by the pid in the project's `Library/EditorInstance.json` (w5324: LothDesktop,
  2026-11-23 19:30Z, "4 of 3 ... Started outside the slot gate: interactive pid 47084, interactive pid 41472"). The backstop itself stops nothing; the reaper below ends a sandbox's orphaned or hung batch build.
- **One process, one slot; one start at a time** (w4775, LothDesktop on 2026-11-19). A batch Unity in a sandbox's
  project whose parent chain no longer reaches its granted run (a build's second Unity under `env`) is counted on that
  run's grant, not on the sandbox's place as well (`assess` in `machine/unitySlots.ts`): at 11:29:55Z one build read as
  two, "editors 4 of 3: 1 interactive, 2 batch, 1 granted not started yet", and refused editor starts for 15 minutes.
  `unity start` takes its slot under one lock per daemon and counts as an editor up from then until its launch is done
  or fails (`takeSlot` in `machine/sandboxes.ts`): at 11:50Z three starts in one minute with two slots free each passed
  the check before any was counted, and the machine ran 4 interactive editors against 3.

**The mailbox** (`FF_UNITY_SLOTS`, which the daemon sets for its agents; else the folder a pointer
`~/.config/finalfactory/unity-slots.json` names, if a person wrote one (a worker-root install writes none: w513 keeps the
mailbox here too); else `~/.ff-factory/unity-slots`,
the same on every machine whatever its `app_dir`, so scripts find it with no config. Only the daemon's entry point
answers it: a `Daemon` built anywhere else, a test's, keeps its own under its `app_dir`): a client writes `req-<id>.json` (`pid`, `holder`, `count`, `label`, `projects`,
`createdAt`) and touches it while it waits or holds; the daemon answers `grant-<id>.json` or `deny-<id>.json` (`why`)
and keeps `arbiter.json` fresh (the counts line, who waits, who holds) every 15 s, every 5 s while anything waits or
holds. The daemon looks with the process listing its sandbox watch already makes (cached 5 s).

**Asking the daemon, not writing its files** (w5545, item 9 of lothsahn's w5451 rogue-worker audit: "Unity slot and
bench requests only through the daemon's own tool calls, not worker-writable files"). Before it, any process that could
write `<root>/unity-slots` or `<root>/tmp/bench.queue` filed a slot request or a bench ticket under whatever holder,
session and priority it wrote. Now:

- The daemon serves calls on `127.0.0.1` (a port the OS picks, named in `<app_dir>/rpc/rpc.json`, a folder workers may read under the read fence, w5546; `machine/daemonRpc.ts`).
  Each agent gets `FF_DAEMON_RPC` (that file) and `FF_DAEMON_TOKEN`, a token naming its session and sandbox, signed with
  `<root>/secrets/daemon-rpc.key` (owner-only, kept across restarts). The daemon's own children run under
  `daemon-<machine id>`. The session, the sandbox (so the holder) and the priority (`priorities.json`, by session) come
  from the token, never from the body; a call naming another session's request or ticket is refused (403).
- A test run without `scripts/testEnv.ts` never reaches the daemon (w11783): under node's test runner
  (`NODE_TEST_CONTEXT`) without the guard's mark, the client throws an error naming `npm test`, and the command that asked for a slot does not run.
- **Slots**: `slots/status`, `slots/request`, `slots/touch`, `slots/look`, `slots/release` (`slotRpcHandlers` in
  `machine/unitySlots.ts`). The arbiter reads requests only from `<app_dir>/slot-queue`, where no worker writes (the
  fences' `LOCKED_CHILDREN`). `<root>/unity-slots` stays the workers' mailbox for the process broker, shell groups, the shims and the job files of a `unity-slot run --detach`
  with no session temp folder, and is never read as requests: a `req-*.json` dropped there is nothing. An
  old `unity-slot` (a branch from before) sees no fresh `arbiter.json` there and runs ungated; the process count still
  holds it to the limit.
- **Bench**: the queue is `<root>/daemon/bench.lock` and `<root>/daemon/bench.queue` (`benchLockDir`), with
  `priorities.json`, `person.json`, `runners.json` and `closed.json` beside it. A ticket for a worker is taken by the
  daemon (`machine/benchProxy.ts`: `bench/take`, `bench/state`, `bench/release`, `bench/register`), which starts
  `bench_queue.py hold` itself with the token's `FF_SESSION_ID` and `FF_SANDBOX_ID`. A revoked turn stops the owner process
  (`--owner-kind script`) only when that process runs under the caller's own session; else the ticket is a service one.
  A `bench/take` that times out on the client leaves no ticket (w100208): none is taken once the caller has hung up, and one
  whose caller has not asked `bench/state` within 60 s is let go at the next minute's look (`dropUnasked`), about 2 minutes
  after the take at most. A daemon restart, a sleep or a stall starts the 60 s anew, and a client starts its work only once
  `bench/state` says granted (w11787): a new client of `bench/take` must do so too. `unity-slot` asks a release the daemon
  did not hear again until it answers.
  `timing.jsonl` is in the daemon's `<root>/daemon/bench.queue` too (w5616): the timing gate's lines go to `bench/timing`; an
  older daemon's workers still append to `<root>/tmp/bench.queue`, and the bench state reads both. A ticket or `priorities.json` left or
  written in `<root>/tmp/bench.queue` counts for nothing; a timing from an old branch's `bench_queue.py` there is refused
  by the timing guard, which says to merge origin/master.
- Limits, said plainly: a process of the same OS user that reads the key or another agent's environment can still make a
  token; the fences stop writes, not reads. What this closes is the open mailbox. Tests: `server/daemonRpc.test.ts`
  (forged tokens, forged request files and tickets in the old folders, session keying) and the w5545 test in
  `server/beastMachine.test.ts`.

**Where it shows.** `list_sandboxes` (the machine's header and its Capacity line), `system_status` (each machine's
line), the dashboard's group header (`4/3 editors`) and `unity status` all say "editors 4 of 3: 1 interactive, 3 batch",
with what waits, the RAM line and the game players. A machine with no `max_unity` (no sandbox root) is counted and never
held up. Tests: `server/unitySlots.test.ts`, the w469 tests in `server/machineSandboxes*.test.ts` and
`server/beastMachine.test.ts`.

## The bench queue: no build or boot beside a timed run (w1615)

**Why** (lothsahn, 2026-10-20: "a queued bench lock that also covers builds"; "Make sure the locking scheme you build
can't deadlock"). On BEAST a player build ran beside a held bench lock and its holder's quiet gate never passed, a worker
took over a live 40-minute-old lock, and waiters polled with no order.

**Turn limits** (w1832, enforced by the queue itself, `bench_queue.py` `Queue._enforce_limits`, "TURN LIMITS"; lothsahn,
2026-10-23: "The harness should let workers run with the exclusive lock for at most 30 minutes. They should get a warning
at 25 minutes"; "Both preemptions should be controlled in the worker harness, not in memory, and should not occur if
there's no other workers waiting in line"; "When exclusive lock work shows up, it should get scheduled 1 hour after the
last shared lock work started... And if that was a long time ago, all workers should always get a 5 minute warning"):

- An exclusive turn lasts 30 minutes while another worker's ticket waits behind it; with nobody waiting it goes on. A
  waiter arriving past the 30 minutes gives it 5 more. Once a timed leg waits, the running shared group ends an hour after
  its newest ticket started (5 minutes from then at the soonest). A worker's own waiting ticket never ends its own turn.
- Every holder is warned 5 minutes before: its helper prints it in the holder's command output, and the daemon reports it
  with its stats (`machine/benchWarnings.ts`, `benchWarnings`) so the portal messages the worker once per deadline
  (`server/benchWarnings.ts`), with its checkout's uncommitted files and unpushed commits and the ask to commit and push
  its work-in-progress branch now (lothsahn: "Workers should be encouraged to push their uncommitted work at the warning
  threshold so they can be scheduled on other machines"). At the deadline the ticket is revoked and the script, command
  and players under it are stopped; a re-request goes to the back of the queue. A waiter that leaves drops the deadline.
- **A longer turn a person approved** (w3186; ben on w3159, 2026-11-06: "Give each overload run a one-off 60-minute
  exclusive turn on biscuit, with the ffu test runners paused"). The 30 minutes stay the rule. A person's own orchestrator
  records an exception with `grant_bench_turn` (request, machine, N turns of M minutes, 31 to 240, and the person's
  verbatim words; docs/orchestrators.md, "A longer bench turn a person approved"). While it holds, the portal marks that
  request's worker sessions on that machine `"exempt": "approved"` with `"approved": {grant, by, request, turns,
  turn_min, used}` in the `bench_priorities` it sends; the daemon writes it into priorities.json, so a worker cannot mark
  itself. `bench_queue.py` then gives the session's exclusive tickets (while turns are left) M minutes, waits for the
  machine's running CI jobs up to 60 minutes instead of 20 (`BENCH_APPROVED_RUNNER_WAIT_S`), and starts the turn's clock
  only once they drained (the ticket's `turn.json`, history `approved-turn`): the deadline, the warning and the revoke run
  from there. The daemon's runner pause (below) holds through the drain and the turn, and continues the runners when the
  ticket lets go, its worker dies or it is revoked. The portal counts a turn when the machine's bench state shows such a
  ticket granted (`server/benchGrants.ts` `countGrant`; the glance's `approved`), and ends the grant once its N turns were
  used and the last let go, when the request closes, when it is cancelled, or when it expires (7 days by default). It is
  still a turn: limited, warned and revoked like any other, only longer.
- **The priority hold** (w1860; lothsahn, 2026-10-23: "If a higher priority job holds the lock and all jobs below it are
  lower priority, it should retain the lock until done. If this is a shared lock, existing shared lock jobs should join it
  directly instead of queuing behind the exclusive lock"). Only a waiter of the same or higher request priority than the
  holder counts above. A shared group's priority is its highest running ticket's (`bench_queue.py` `group_rank`). With
  only lower-priority work waiting, the holder keeps the lock until it lets go: no deadline, no warning, no revoke, and
  its ticket folder's `keep.json` says so. A same-or-higher waiter seen later sets the deadline from then by the rules
  above, warning first. While a shared group runs, a new shared ticket joins it past waiting exclusive tickets ranked
  below the group and not above itself (`_join_running_group`); one of the group's priority or higher keeps the order.
  The machine view shows a kept holder as "keeps the lock: only lower-priority work waits" with no countdown, the next
  timed leg as starting "when the higher-priority work lets go" (`machine/benchState.ts` `keeps`,
  `shared/benchGlance.ts`), and the turn's messages say "when it lets go" for it, not "by HH:MM at the latest"
  (`machine/benchLock.ts` `holdEnds`, timedHolder `kept`).
- Exempt, by marks only the portal writes in `priorities.json` (`BenchPriority.exempt`, `Agents.benchPriorities`): the
  urgent release lane's builder (`release`; since w4620 `Agents.benchPriorities` no longer marks it, its tickets go at its request's priority) and the scheduled nightly's worker (`nightly`, a
  request of source kind `nightly-run`). A machine whose agent limit is 1 (`Machines.singleWorker`, `agentCap`; lothsahn:
  "If a machine has only one worker it always runs in exclusive mode and never gets preempted", "I mean a machine that
  only hosts a single worker") gets `single_worker` and no limits at all. The file carries `v: 2`; a queue reading an
  older daemon's file honours a pre-empt ticket as before.
- (History, w1656; replaced by w4620's strict priority, frantic (named release until w4710) above urgent, no pre-empt: a running turn is never cut
  short.) An urgent release warned every holder, the nightly included (lothsahn: "Yes, an urgent release kicks the nightly off
  too; it reruns later"), took them off 5 minutes later, went ahead of the whole queue and had no cap.
- Exclusive only for exact timings or the whole machine (lothsahn: "request an exclusive lock if and only if they need
  the machine or exact timings. Otherwise they should use a shared lock"): an exclusive ticket names its reason
  (`bench_lock --timing|--machine`, `--reason`, `unity-slot run --bench exclusive --bench-reason`); shared is the default.

The queue is the game repo's `scripts/bench/bench_queue.py` (its `Documentation/Bench-Lock.md` has the design, the
deadlock rules and a test per case). A timed bench leg takes an `exclusive` ticket; a build, a batch compile or an
editor boot a `shared` one, which runs beside other shared ones but never beside an exclusive one. The order (w1628):
by the worker's request priority first (the daemon writes `bench.queue/priorities.json` from the portal's
`bench_priorities`, each minute), then one exclusive ticket, then the waiting shared group, and so on; a new shared ticket
joins the waiting group or goes right after the next exclusive one. The daemon reports the timed legs in the queue, running
or waiting (`readBenchQueue`, `MachineStats.benchQueue`): a release build goes to another computer meanwhile. Editor-gate
tickets carry the worker's `FF_SESSION_ID`, so they queue at its priority.

**A build joins the running nightly** (w4736, r290's fix 2; game repo `RULES_VERSION` 8). A shared ticket is not held
back by a waiting exclusive ticket of its own or lower priority that the nightly's shared ticket (the daemon's
`"exempt": "nightly"` mark) holds back: that exclusive cannot start before the nightly ends anyway. On LothDesktop on
2026-11-17 (measured, `history.jsonl`) w4536's `build_player` waited 5954 s and w4535's build 5976 s behind w4530's timed
leg, which itself waited for the nightly; under the rule both start at once. Strict priority stays (a higher-priority
exclusive still holds a build back), an ordinary shared group still holds new work back behind a same-priority exclusive,
and once the nightly ends the joined builds are an ordinary group bounded by its hour. A build still waits behind a
*running* timed turn (at most 30 minutes). Chosen over a build lane per machine (it would still run beside a timed run,
and costs RAM and Unity slots) and over CI-built players per PR head (FFBox "is typically CPU bound if all the runners are
busy", lothsahn). The same change makes a player-slot lease record its holder's process start, so a pid Windows has
handed to another process no longer holds the slot. Game repo: `Documentation/Bench-Lock.md`, "A build joins the running
nightly (w4736)".

**A shared ticket waits for one exclusive turn at most** (w1962, lothsahn: "a shared bench-queue ticket (an editor start,
a build) must not wait for hours behind one exclusive timed ticket after another"). The game repo's `bench_queue.py`
does it since its `RULES_VERSION` 1, but each ticket's helper decides under its own branch's copy, and a branch from before
it keeps the old order: a higher priority goes first, and an urgent holder keeps the lock while only lower-priority work
waits (w1860). So the daemon also does it through what every copy reads at every decision, `priorities.json`
(`machine/benchRaise.ts`, every 5 s): a waiting shared ticket that an exclusive turn has passed (one held the lock while it
waited), or that an exclusive ticket taken after it outranks (on LothDesktop on 2026-10-24 a normal build waited behind
w1789's later high leg, which itself waited behind a shared group kept urgent by game players, with no exclusive holder),
has its session raised to `urgent` while it waits (`raisedFrom`, `raisedFor`; the marks are kept in the file's
`passed`). It then sorts before the exclusive tickets taken after it, and counts against the holder, whose 30-minute
turn (w1832) ends instead of the hold. A session with a live exclusive ticket of its own is not raised (its timed leg
would move up too). An editor start's ticket has a session of its own, `editor:<sandbox>` (`FF_BENCH_SESSION`), at the
highest priority of the workers in that sandbox. The exclusive guarantee does not change: a raised ticket still waits
for the holder to go. FF Factory takes tickets in three places (`machine/benchQueue.ts` runs the game repo's helper as a child, since
node cannot take the OS file locks the queue lives on):

- **`unity-slot run`** takes a shared ticket after its Unity slots (`--bench exclusive`, or `FF_UNITY_SLOT_BENCH`, for a
  timed run). A run made inside a bench hold (`FF_BENCH_TICKET`) reuses it, and waits for a slot at most 2 minutes.
- **`unity start`** of a sandbox editor checks the slot first, then takes a shared ticket. Not granted within 5 s, it
  answers `Queued (w1615)` and the pool starts the editor itself at its turn, checking the gates again but not the slot
  it already holds (w1962: a queued start counts in the slot count, so a second check counted it twice); `unity status` shows its place. A stop cancels a queued start.
  Since w1860 (lothsahn, 2026-10-23: "builds or any compute intensive job needs a lock"; yes to "running editors and game
  players hold a shared ticket while they run") the ticket, `running editor <sandbox>`, is held for as long as the editor
  runs, not only while it boots, and goes once the editor is gone. A running editor that lost its ticket (revoked at
  the shared group's limit, its helper gone) or never had one (adopted, the queue unreachable at its start) takes a new
  one within a minute (`EDITOR_TICKET_RETRY_MS`) and runs on meanwhile. The game repo's `bench_queue.py` lets the
  editor's ticket of a timed leg's own sandbox ride along with it (`rides_along`); every other sandbox's editor holds a
  timed leg back to the shared group's hour, warning first, and the exclusive turn below then closes it. So the machine
  view's Free means nothing runs. Game players hold one too, for their whole life (the game repo's
  `player_slots.py launch`, `hold_player_ticket`).
  The sandbox shows `starting`, not `running`, until this editor's own bridge wrote its
  `~/.unity-mcp/unity-mcp-status-*.json` after it was launched (`server/unityHang.ts` `bridgeUpSince`, w1829): the port
  file outlives every editor, so before this a booting editor showed `running` ("MCP bridge up") at the pool's first
  look, 12 s into a 199 s first import on BEAST's slot5, and its boot ticket went then too.
- **`readBenchLock`** (`machine/benchLock.ts`): a holder whose owner line names a ticket (`[t00000042]`) counts while
  its helper process lives, however old; an old-style line keeps the 40-minute rule.

- **The sandbox editor's own compiles, imports and test runs** (w1628, `machine/editorBenchGate.ts`; lothsahn: "Won't
  builds use a ton of cpu and invalidate runs?"). A Unity MCP call that compiles, imports or runs tests (`refresh_unity`,
  `run_tests`, `execute_menu_item`, the script and asset edits) first takes a shared ticket for the sandbox's editor and
  waits for it up to 150 s inside the call (its hook matcher allows 180 s). Not granted by then, the call is refused with
  `Queued (w1628)` and its place in line, which is kept 30 minutes for the call made again. The ticket stays while the
  session keeps using its editor and goes 5 minutes after its last Unity MCP call (2 minutes when its turn came and no
  call used it). One gate per sandbox per process: a sandbox's agents share one editor.
- **A batch Unity started straight from the shell** (`Unity -batchmode ...`, `"$UNITY" -batchmode ...`) is refused by
  the guard (`checkRawUnityBatch`, w1628) with the `unity-slot run` command to use instead, which takes a slot and a
  ticket. So is an editor opened on a project straight from the shell (`Unity -projectPath ...`, w1860): `mcp__machine__unity`
  start, or `unity-slot run` for a peer run's second editor.
- **The census** (`server/benchLaunchCensus.test.ts`, w1860; lothsahn: "Please make sure every build or CPU intensive
  job scheduled by the portal takes a lock. Shared unless it's a performance sensitive job like a timing run") lists
  every place FF Factory's own code starts a Unity or a game player, with the ticket it holds (today one: the sandbox
  editor, `machine/unity.ts`). A new launch path fails it until it is listed with its ticket. Workers start everything
  else through the game repo's launchers, each with its ticket: `unity-slot run` / `ff_unity_slot` / `unity_slot.py run`
  / `build_player.sh` (shared; exclusive for a timed run), `player_slots.py launch` (shared, the player's life),
  `quiet_gate.sh bench_lock` (exclusive), the nightly (`ffnightly.py --lock-night`, one shared ticket for the night) and
  `urgent_release.py` (exclusive, at its request's priority: frantic since w4620 (named release until w4710), no pre-empt).

**The daemon and the agent host run only a trusted copy** (w5572, from w5542's audit): the tickets they take themselves
(a timed run's exclusive ticket, an editor's boot ticket, the editor bench gate's shared ones) run the game repo's master
`bench_queue.py`, kept in the daemon's folder at `<appDir>/trusted/bench/bench_queue.py`, which no worker can write
(`machine/benchQueue.ts` trustedBenchTicket, refreshTrustedBench). It is fetched with `gh api` (the daemon's vault token, w11633,
else a GitHub App token the portal gave the daemon) when missing or older than 10 minutes, a failed fetch keeping the copy
it had, and runs under `python -s`, no `PYTHON*` setting, a PATH with no worker-root folder, its own folder as working
directory and `core.fsmonitor=false` for the git it runs in a sandbox. Before it, they took the sandbox copy of the
highest `RULES_VERSION` below, so a worker's planted copy ran at the host's level. With no trusted copy (gh cannot read
the repository and none from before), they take no ticket and log why, as with no script at all. `unity-slot run` runs in
the worker's own shell, inside its fence, and keeps the choice below.

A checkout without `bench_queue.py` (a branch from before w1615) takes its ticket with another sandbox's copy of the
script (`newestBenchQueueScript` over `<worker root>/sandboxes/*`, w1628: the queue is its files, not its code;
`benchTicketFor` takes the root from `FF_WORKER_ROOT` when its caller names none, w5026: `unity-slot run` named none, so
a pre-1.0 checkout exited 69 although other sandboxes had the script); with none on the machine, or without
python, a sandbox editor goes ahead without a ticket and logs why (it takes one within a minute once it can), while
`unity-slot run` does not start: a run whose helper fails or whose ticket the queue refuses exits 69, or 77 for an
exclusive ticket on a machine that takes no timed runs (w1861), with the reason, and never runs without a ticket
(w1860: it used to).

**Not covered by the tickets alone** (w1628): an editor's own refresh when its window gets focus (Unity's Auto Refresh),
play mode started from the editor, and an editor or player that was already running. The exclusive turn below closes them.

## The exclusive turn: nothing else runs beside a timed run (w1829)

**Why** (lothsahn, 2026-10-23: "When the exclusive lock is held, only that worker should be running. Players, editors, and
other work should shutdown to allow for proper timing"; "The locking should be a positive control that manages the worker
and it's slots"). The tickets kept new builds, boots, compiles and tests out of a timed leg, but editors already open in
other sandboxes kept going: on LothDesktop, w1785's legs (worker dec9a619) saw two of them use 5.9 and 2.7 cores, so the
game repo's `quiet` gate never opened, workers timed with `NOGATE=1`, and one Just Play exe measured 27.4 fps quiet and 12
to 15 fps busy.

**What** (`machine/benchTurn.ts` `BenchTurn`, the daemon looks every 5 s). While a granted, unrevoked exclusive ticket whose
helper lives holds the machine (`machine/benchLock.ts` `timedHolder`; past its 30-minute turn too while nobody waits,
w1832), the daemon:

- **closes every other sandbox's editor** that is up, the way an idle Live view's closes (`machine/liveIdle.ts`
  `idleCloseEditor`, w1746): it leaves play mode, saves the open scenes and the assets through the editor, then quits it.
  One that compiles or imports, or has an untitled scene with unsaved changes, is left and tried again every 30 s; one
  that took the quit and still runs 15 s later (an unfocused, idle editor does not update, so its delayed quit waits:
  w1829, BEAST 2026-10-24, marked closed at 03:06Z, quit at 03:15Z) is asked again to quit inside the bridge's own call
  (`EXIT_NOW_SNIPPET`, docs/live-view.md "Idle editors close"); one whose answer was lost because it quit first (w1829,
  BEAST 2026-10-24 05:54Z) counts as closed once its process is gone, so its mark stays and the turn's end starts it
  again; one that does not quit is left running. A modal dialog that holds the close up for 30 s (`DIALOG_RESCUE_MS`,
  looked for every 2 s while a bridge call or the quit is pending; w2116: BEAST's slot3 editor sat on Unity's "Save
  Scene [Save / Cancel]" dialog from 08:30:31Z on 2026-10-25 until the orchestrator force-stopped it a minute later) ends
  it: Cancel is never pressed; the daemon copies Unity's own scene backups (`Temp/__Backupscenes/*`) and each dirty
  scene's file as last saved into `Logs/bench-close-backup-<stamp>/` with a README naming the scenes and the dialog
  (`machine/liveIdle.ts` `backupScenes`; edits made after Unity's last backup lived only in the blocked editor and are
  lost), then force-stops the editor (`SandboxPool.benchForceStop`, which keeps the mark, so the turn's end reopens it).
  The idle Live view close has no rescue and still waits a dialog out. Nothing else is killed, and the editor watch never takes an editor it told to quit for
  hung while it goes quiet (`machine/unity.ts` `expectExit`, kept per editor pid). One that comes up during the turn (a
  start that did not queue) is closed too. The sandbox is marked (`benchClosed` in `sandboxes.json`, with the ticket and
  the editor's pids) before the quit is sent, and its line in `list_sandboxes`, `unity status` and the sandbox panel says
  `closed for a timed run on <machine>/<sandbox> (<request>); reopens when it ends (by HH:MMZ at the latest)`.
- **asks every other worker's game player to quit**, the way a person closes it: `taskkill /PID` without `/F` on
  Windows (its window's close; a window-less player cannot be asked and is left), SIGTERM elsewhere. A single-player
  game normally saves as it quits (the game repo's `SaveGameManager.WaitForSaveBeforeQuit`); a multiplayer game and an
  automation run (`-ffAutomationRole`) do not (`QuitAutosave.Decide`), so the worker is told the test it was part of is
  void. One still running is asked again after 2 minutes, never forced. A player is a worker's when it has a player
  slot or a worker session (`machine/leftovers.ts`); a person's own game has neither and is left. Each pid is checked
  in a fresh process listing right before it is asked (the leftovers' list can be a minute old). A holder with no
  worker session (a person's own timed run) asks no player to quit: the bench scripts start the measured player with
  `--detach`, so it has no parent to tell it from the others by.
- **refuses Unity MCP calls into a closed editor** (the guard, `benchClosed`, from `<root>/daemon/bench.queue/closed.json`)
  with why and when it comes back, so a worker mid-turn knows instead of waiting on a bridge that is gone. Its shell and
  other tools keep running. A worker whose player was asked to quit, or whose editor came back, hears it at the start of
  its next message (`[bench turn] ...`).
- **stops every other sandbox's batch Unity** (w1860; lothsahn, 2026-10-23: "Make the shutdown of builds for the
  exclusive lock urgent"): a player build, a test run or a batch compile whose `-projectPath` is one of the daemon's
  sandboxes. None of them can hold a ticket beside the turn (a shared ticket waits for an exclusive one), so one that
  runs has none: it started without a ticket, or its ticket was revoked (the shared group's limit, an urgent release)
  and it went on. A batch Unity has no window and nothing unsaved, so it is not asked: its tree is ended the way a stuck
  build is (`UnityReaper.endBatch`, children first, then the stale `Temp/UnityLockfile`), the orchestrator hears it, and
  the sandbox's workers hear at their next message to run it again under `unity-slot run`. The worktree's files are not
  touched. Looked for at the grant, then every 30 s (`BUILD_LOOK_MS`: the process listing costs CPU the run measures).
  Left: the holder's sandbox and its owner's tree, an exempt worker's sandbox (the urgent release builder, the nightly:
  `BenchPriority.exempt`), and a Unity whose project is no sandbox (the main clone, a person's own).
  **Never a higher-priority build** (w4620; w6850, lothsahn: an exclusive ticket never stops running work of a higher
  priority than its own, it waits for it): a build is left when a worker placed in its sandbox, or the session whose
  `unity-slot run` started it (its `req-*.json` in the slots mailbox, `UnityReaper.runSession`: a detached job, a worker
  that moved on), outranks the holder (`benchBuildExempt` in `machine/benchTurn.ts`; no mark counts low). One of equal or
  lower priority is stopped as above. The bench queue already keeps such a build's ticket: a lower-priority waiter sets no
  turn limit on it (game repo `bench_queue.py` `_enforce_limits`), and an urgent ticket is granted ahead of a high
  exclusive one that waited first.
- **pauses this machine's idle CI runners and ends CI leftovers** (w3112; on m3 on 2026-11-04 GitHub Actions jobs ran
  from 15:35 to 16:09 beside exclusive ticket t00001116, the 1-minute load average up to 24.1, about 2 idle, and debug
  `ffu-server` processes the jobs left ran on afterwards): `machine/benchRunners.ts` `BenchRunners`, every 5 s. A
  `Runner.Listener` is the idle baseline; a running `Runner.Worker` is a job. Each idle listener gets SIGSTOP, so it takes
  no job, and SIGCONT when the turn ends; a listener running a job is never paused (it renews the job's lock with GitHub)
  and is paused once its job ends, while the game repo's `bench_queue.py` (`wait_for_ci_quiet`) makes the timing wait for
  that job (20 minutes at most) and records the turn's runners in its history. No worker is not yet idle (w3195): with a
  CI queue a listener is handed its next job in the second the last one ends and starts the worker only after acquiring
  it, so a listener is paused only when its own log (`<runner>/_diag/Runner_*.log`) says it listens and has for 10 s
  (`SETTLE_MS`), and is continued at once when that log took a job as the pause landed (biscuit, 2026-11-06 15:06:11Z:
  ffu-biscuit-3 was paused between "Acknowledging runner request" and acquirejob, and job 127943935420 lost
  communication 10 minutes later). The log read is the newest `Runner_*.log` by modification time, not by name: every
  `Runner.Listener` run writes its own, a `--version` too (biscuit, 2026-11-06: a 16:30:34Z `--version` log, newer by
  name, said idle, and at 17:08:50Z ffu-runner was paused a second after acknowledging job bd216421). A listener whose
  log cannot be read, or whose whole log has no job or "Listening for Jobs" line, is not paused. A process run from a runner's `_work` folder that no worker started is a leftover:
  SIGTERM, never forced. What was paused and ended is in `<root>/daemon/bench.queue/runners.json`, so a daemon restarted
  mid-turn continues them. On Windows the listener is suspended and resumed instead (NtSuspendProcess, w3454: BEAST's ffu runners took new jobs under ticket t00006095 before), and a leftover is not ended (process.kill there is a forced end).
  An operations runner is never paused (w3424): a runner whose root holds an `ff-ops-runner` file (biscuit's
  `ffu-biscuit-world`, label `ffu-world`, takes only the shared FFU world's deploy) takes its jobs during the turn, and
  the game repo's `ci-park` hook skips it too, so a deploy merged during a timed run starts within seconds. Its job still
  counts as a job before a grant, and its leftovers are still ended. The mark is per runner, so only a runner registered
  for jobs that time nothing gets one.
  A job whose job-started hook waits in the game repo's `bench_queue.py ci-park` (w3336) is parked (w7719,
  `runnerCensus` `parked`, `runningJobs`): it runs nothing until no granted exclusive ticket is left, while its listener
  holds it (busy, never paused). The daemon logs "bench runners: <ticket>: CI jobs here: N running, M parked by the
  ci-park hook" each time that changes during a turn. The CI-first priority code and the commit check's "CI jobs running"
  count only running jobs. Before w7719 a parked job counted as running: during w7664's turn on LothDesktop
  (t00001293, 2026-12-02 14:35:53-14:38:09Z) the daemon said "2 CI jobs running" while both jobs sat in their hook.
  A CI job that starts inside a turn (one the hook let go, or a new one no hook parked) marks the ticket (w9960):
  the daemon logs "bench runners: warn: <ticket>: a CI job started inside the turn" and appends a JSON line to
  `<root>/daemon/bench.queue/<ticket>/ci-started` (`writeCiStarted`); the game repo's `bench_queue.py timed` prints
  "bench queue: warn: <ticket>: a CI job started inside this turn at <time> ... count every number taken after <time>
  disturbed" into its holder's output, so a timed leg drops those samples. A job running at the ticket's first look is
  not marked (the grant waits it out). On biscuit on 2026-12-19 the hook's 45-minute bound, then counted from the job's
  first park across w9902's back-to-back tickets, let a job go 10 minutes into t00000641 and 3 minutes into t00000647;
  the game repo's hook now counts the bound per ticket and marks the ticket when it still lets a job go.
- **pauses other agents' build tools (w7737)**: while a timed exclusive ticket is granted, `machine/benchQuiet.ts`
  pauses the cargo, cargo-nextest, rustc, clippy-driver, rustdoc, rustfmt, linker, build-script, `ffu*` and cargo test
  binary (`target/.../deps/<name>-<hash>`) processes another agent session started (FF_SESSION_ID set and not the
  holder's, read with `readEnvs` on every OS): SIGSTOP, or NtSuspendProcess on Windows, as the runner listeners are. It
  resumes them when the turn ends, or at a cap even while the turn goes on (lothsahn's go,
  2026-12-04: "Yes, pause them, but resume any process that has been paused for 15 minutes even if the…"); what
  the cap resumed is not paused again in that turn. Since w11514 a timed turn's cap is 35 minutes, counted per session (a
  turn is 30 and its warning 5; at 15, every longer turn was timed beside builds in its second half), and a session is held
  back at most 90 minutes over turns less than 10 minutes apart; the nightly, a CI job's memory and an editor's start keep
  15 per process. While the grant still waits for running CI jobs to end (`ci_wait`), builds run. It logs "bench quiet:
  <ticket>: paused N build tool process(es)" and "resumed N process(es) (the turn ended | paused 35 min, the cap)". Other agents' FFU servers and bots stop too: a
  soak beside several tickets loses the sum of their turns (w10167's lost 15 minutes to four), and each resume notice
  tells its worker how long, to leave out of its numbers (w10355). What it paused is in
  `<root>/daemon/bench.queue/quiet.json`, so a daemon restarted mid-turn resumes it. Nothing stays paused for good
  (w8095's review): each process is checked to be the one listed right before it is signalled (`machine/quietSignal.ts`:
  its image and start time, through the same handle on Windows), all in one call; an entry is written before its
  suspend, kept when the suspend gave no answer, and dropped only once resumed or once no process with its identity
  runs; quiet.json is read and resumed in "warn" and "off" too; and a daemon that stops resumes everything. It never picks the holder's session
  or anything below its process, a person's own work (no FF session, or FF_FOR_PERSON), CI jobs (they have the ci-park
  hook), the timed run, Unity MCP, `ffu-mcp` or `ffu-slot`, nor claude, node, the daemon, Unity, shells, python or git.
  daemon.json `benchQuiet` "warn" only logs what it would pause (stage 1, #1862), "off" turns it off. Why: during
  w7664's turn on LothDesktop other sessions' cargo, clippy, a build.sh and a release ffu-server ran beside the timing
  (w7719); BEAST's log-only day (2026-12-03) would have paused up to 67 processes of 10 sessions in one turn.
- **The nightly play tests' players go first** (w11662, `machine/nightlyPlayers.ts`, Windows only). While a "nightly battery"
  ticket is held, the daemon raises the battery's own `finalfactory.exe` processes from Normal to AboveNormal, looking
  every 5 s, and puts any that outlive the night back to Normal. Its own are those in its sandbox's player slots
  (`<root>/players/<sandbox>-0/` and `-1/`) or below the ticket's owner: the players broker starts them through a launcher
  that exits, so they have no living parent (looking only below the owner raised none in the night of 2026-12-28). It touches no other process: builds stay at
  Normal (lothsahn, w10397), the 15-minute cap is unchanged, CI goes on. Why priority and not longer pauses, measured on
  LothDesktop, 2026-12-27 04:34 to 07:14Z (17 ten-minute samples, 15 with a process list): CPU 86% busy on average;
  the players 10.8% of the machine, Defender 8.0%, Unity and bcl 7.4%, dwm 4.1%, Rust build tools 4.5%, PowerShell 3.2%,
  git 1.5%, all other named ones about 4%. The lists name the top 8 only, so about 42 points are unnamed (short-lived
  processes, CI's among them). At least one build tool was paused for the whole 167 minutes, and four
  sessions had one paused for 110 to 166 of them, so longer pauses would cost builds more and leave most of the load.
  Priority does not help a player that waits for the disk. When the ticket ends, daemon.log says "nightly players:
  <ticket>: over after N min", how many of the players it saw it raised, and how long each session had a build tool paused.
- **writes down what ran beside a timed turn (w11514)**: `machine/benchOverlap.ts` keeps
  `<root>/daemon/bench.queue/<ticket>/overlap.json`: the builds that ran (past the cap, or a person's, which is never
  paused), the CI jobs that ran, each with its times and why, and the times nobody looked (over 60 s, a daemon restart).
  An installed FFU server of no session (biscuit's `ffu-world` services, `<worker root>/ffu-world[-ff1]/bin/ffu-server`) runs beside every turn alike:
  the result names it as a standing server and does not call the turn disturbed for it (`standingServer`). The
  game repo's `bench_queue.py` prints it in the turn's result ("quiet to its end", "NOT QUIET: ...", "NOT RECORDED ..."), and
  a `timed_run` has it in its summary, `contention.txt` and `run.json` (`beside`). In a turn's last 5 minutes the daemon also
  tells the queue what the turn holds back (`bench_queue.py limits --held`, `machine/benchHeldBack.ts`), so paused builds and
  parked CI jobs end a turn at its limit as a waiting ticket does. Why: on 2026-12-24 ticket t00000787 on biscuit held builds
  15 minutes and a CI job 45 minutes, went on for 62, and its result said nothing of what ran from then on.
- **lets a build start beside a CI job only when there is memory for it (w10817, w10898)**: not a turn, but the same pause.
  On a computer with memory marks (`machine_settings` `ciMemoryGB`, [machines.md](machines.md); biscuit has 8/12 by default,
  the numbers used here, the others none), while a CI job runs and no timed ticket is granted, sessions' builds (cargo, rustc, clippy-driver, rustdoc, linkers) queue in the order they came. The next one goes
  on when the available memory, less what the running builds may still grow by, leaves 8 GB after its own room (12 - 8 =
  4 GB, less what it already holds, at least 2 GB). A later build never passes an earlier one. Below 8 GB every build
  waits, and they go on again one by one. Once 8 GB is available, a build that waited 15 minutes goes whatever its room,
  one such build at a time; its paused processes are resumed at 15 minutes in any case. Builds already running when a CI
  job starts go on. A cargo that has started no compiler yet is not held (it may hold the package lock CI's cargo needs),
  and live servers and tests keep running. The worker's note says "waits for memory beside a CI job (10.5 GB free, it
  starts when 14.0 GB is there, 1 build ahead of it)", counting what running builds and those ahead still take; the log names the ticket `ci-memory-<time>`. Why: on 2026-12-23 the
  kernel killed `check (Linux)`'s compile there beside three workers' builds. Pausing and resuming all builds together
  (w10817) stopped that, but on 2026-12-24 the paused compiles themselves held 6.4 to 10 GB, so memory stayed under 12 GB,
  builds stood still about two thirds of the time, and CI's own tests waited 300 s each for memory. ffu's build gate slows
  the CI build itself under 6 GB.
- **holds the rest as before**: `unity start` queues (a shared ticket), builds, batch compiles and the editor's compiles,
  imports and tests wait for their shared turn, and the guard refuses new players and screen grabs (w1750).
  `unity-slot run` with no ticket of its own (`FF_BENCH_TICKETS=off`; one that cannot be taken stops the run) waits for another worker's
  timed run to end before it starts (`foreignTimedHold`, w1860), and a run whose ticket is revoked under it ends its
  command (SIGTERM to the tree, a hard stop 20 s later; `taskkill /T /F` on Windows) and exits 75: its helper is a
  service owner that stops nothing itself, and until w1860 the build went on beside the timed run granted next.
- **A run keeps its bench ticket when the helper that holds it dies** (w10523). On LothDesktop on 2026-12-23 a daemon update
  ended six helpers at 12:33Z; their jobs ran on without tickets, and at 12:48:57Z an exclusive ticket was granted beside
  slot4's batch Unity. The daemon now takes a worker's ticket with `bench_queue.py hold --keep` (the game repo's
  Bench-Lock.md): the queue itself keeps a granted ticket while the process it follows runs (its pid and start time), so
  no other ticket is granted in the gap, daemon or no daemon. `machine/benchProxy.ts` `restore` then starts a new helper on
  the same ticket (`hold --resume`): when a helper of its own exits, at the daemon's start, once a minute, and when the run
  asks for its state; one that keeps dying is retried after 5 s, doubling to 10 min. The grant time stays, so the time held
  counts towards the shared group's 60 min. A revoked ticket is never held again (the run is told and stops), nor is one
  let go or one whose job ended. `unity-slot run` says each loss and recovery in its own log. On Windows the update's stop
  also leaves these helpers running (`HOLD_HELPER_RX`, `server/machineDeployWin.ts`), which covers jobs whose ticket was
  taken before `--keep`, and waiting tickets. The daemon's own tickets still end with it: a running editor takes a new one
  within a minute or so and is closed by a timed run's turn whether it has one or not (w1829), and a timed run's player ends with the daemon
  that plays it (`TimedRunner.daemonStops`). Test: `server/w10523TicketAcrossRestart.test.ts` (`FF_TEST_BENCH_QUEUE=<a
  bench_queue.py>` runs it on the real queue script).

Never touched: the holder's own sandbox (its ticket's `FF_SANDBOX_ID`), any process under the ticket's owner (its
script's peer editor or player), its session's players, an editor the pool does not own (a person's own project, the
main clone) and a player with no slot or session.

**After the turn.** When the ticket goes (released, its holder killed, which ends its helper within a second or two,
revoked at its turn's deadline once a worker waits (w1832), or the next exclusive ticket granted before a look saw the lock free), every editor it closed starts
again with `unity start`: it takes a shared ticket, so it comes back in the next shared turn, never beside the next
timed leg, and the panel shows its place. The holder's own sandbox is never kept closed for its own run. The mark stays
until the editor runs again, so a start that fails or is not made at its turn (no Unity slot, low disk) is asked for
again every 30 s; after 3 starts that never ran (an editor that crashes at boot) it is left stopped and its worker told.
A `unity stop` asked for is the last word: the turn does not start that editor again. An editor still quitting under
the turn keeps its mark and is not closed a second time. The marks survive a daemon restart, which reopens them at its
first look.

**Keep the turn short.** Every other sandbox's editor closes and reopens around each exclusive ticket, so a timed leg
takes it only around the timing itself: build, stage and warm up under a shared ticket (or none), take the exclusive
one right before the measured part, and give it back as soon as the numbers are written. The queue alternates on a busy
machine (one exclusive ticket, then the waiting shared group, within a priority; the game repo's
`scripts/tests/test_bench_queue_order.py`), and the editors closed for one ticket come back in the shared turn after it, so a long A/B of many short tickets interleaves with the others' work.

Tests: `server/benchTurn.test.ts`, `server/benchBuilds.test.ts` (w1860), the w1829 cases in
`server/machineSandboxes*.test.ts` and `server/macUnity.test.ts`.

## CI runners and memory (w10285, w11788)

Biscuit (26.5 GB of RAM, 8 GB of swap) had CI jobs ended by the kernel for want of memory, so its daemon suspends the
idle `ffu-*` runners while memory is short (`machine/memGate.ts`; a runner with a job is never touched). The rule:

| The gate | when |
| --- | --- |
| closes | under 13 GB available; or under 1 GB of swap free with under 16 GB available; or swap filled by 1 GB in about 60 s |
| opens | once every look for 60 s saw 15 GB available with 1.5 GB of swap free, or 16 GB whatever swap is free, and swap not filling |

- **Free swap alone decides nothing.** Linux leaves old pages in swap long after memory is free. Until w11788 the gate
  needed 1.5 GB of free swap to open. On 2026-12-28 a CI job for biscuit stayed parked from 09:13Z to 10:33Z with 17 to 22 GB available and
  about 0.4 GB of swap free (that the swap held it is read from the code; biscuit's own log was out of reach).
- **Where the numbers come from.** 13, 15, 1 and 1.5 GB are w10285's. 16 GB lies between two measured points: 16.1 GB (2026-12-25
  15:22Z, nothing wrong) and 15.7 GB (2026-12-24 12:36Z, two kills within two minutes). 1 GB in 60 s is under the 3 GB
  that went in 2 minutes before the kill of 2026-12-23. The 60 s is a guess.
- **Swap traffic and memory pressure are logged, not used.** `pswpin` is also high while memory recovers, `pswpout`
  also counts a capped job turning over its own pages, and no history of either (or of `/proc/pressure/memory`) exists to set a
  limit from. Each `ci mem gate:` line in daemon.log carries both for about the last minute (not the first look after a start), and the opening line says how long it was shut.
- **Unity starts** had the same fault (`SWAP_MIN_FREE_GB`, `machine/unitySlots.ts`): under 1 GB of free swap no editor started,
  whatever memory was available. Now low swap is ignored when plenty is available (16 GB, or what one editor and the reserve need when that is more: 22 GB on 64 GB) and
  the daemon has seen for a minute that swap is not filling. The room for the editor and the CI jobs is asked for as before.
- **The numbers are a setting**, daemon.json `memGate`, any of `pauseBelowAvailGB`, `resumeAtAvailGB`, `pauseBelowSwapGB`,
  `resumeAtSwapGB`, `plentyAvailGB`, `swapFillGB` and `windowSeconds`; a key left out keeps its default. Set on a computer
  other than biscuit it gates that one too. It is read at the daemon's start. One wrong value and all the defaults are used
  (no gate at all on another computer with too little RAM for them); daemon.log says so.
  Where the machine config is enforced, set it in the config file's `daemon` section (docs/machine-config.md).

## CI runners on a loaded machine (w3305, off since w7010)

**Off on every machine since w7010** (lothsahn, 2026-11-29: "Get rid of that rule. They should only be paused when the
exclusive lock is held."). `LOAD_GATES` is empty, so no runner is paused for CPU load: a runner is paused only by the
exclusive bench turn above or a person's hold (w5916, docs/machines.md). Why (measured, 2026-11-29): the gate held
LothDesktop's `ffu-lothdesktop-1` suspended about 9.2 h and `-2` about 6.7 h of the day's first 16.6 h (the daemon log's
`ci load gate:` lines), GitHub listed both offline, and agents' builds kept the CPU at 100% so it stayed closed; meanwhile
CI-first (`machine/ciFirstWin.ts`, w6110) gives a running job the CPU over agents' tools, which it could not while the
gate kept every job off. The daemon's first look after the deploy resumes what the gate left suspended
(`<root>/tmp-daemon/ci-load-gate.json` (w8348)). The code below stays, for a machine a person gates again by name. What it did:

LothDesktop's ffu runners (`V:/ffw/ffu-runners/ffu-lothdesktop-1` and `-2`, labelled `ffu-windows` then; `ffu-gpu` alone since w7959, for GPU jobs only) take jobs only while
the machine has room (Ben, 2026-11-06: "Keep LothDesktop's runners, but have them take ffu jobs only while the machine is
under about 70% load"). On 2026-11-06 an ffu `test (ffu-windows)` job took a median of 9.2 min and up to 20.3 min there
against 4.5 min on BEAST (measured, gh api over 60 runs), with its CPU at 60-100% through most of the day.
`machine/loadRunners.ts` `LoadGate`, every 5 s: when the mean CPU over a minute is 70% or more the gate closes, and every
idle, settled listener of a gated runner is suspended (`NtSuspendProcess` through PowerShell, no admin, no window;
SIGSTOP elsewhere), with the same checks as the exclusive turn's pause above (never a listener with a worker, never one
whose log is taking a job or has not listened for 10 s, resumed at once when its log took a job as the suspend landed).
A suspended listener does not poll GitHub, so the job goes to another `ffu-windows` runner (BEAST's). The gate opens
when the mean over two minutes is under 55%, and every suspended listener is resumed. Nothing is ended, and nothing on
GitHub changes. The machines and thresholds are `LOAD_GATES` (none since w7010); state is in
`<root>/tmp-daemon/ci-load-gate.json` (w8348), so a restarted daemon resumes what it suspended. The daemon's log says each close, open,
suspend and resume (`ci load gate:`).

**A resume that fails is tried again (w7060).** When a resume fails (on Windows the suspend script: PowerShell did not
start, its 60 s ran out, or OpenProcess failed), the listener's entry stays in `ci-load-gate.json` and the resume is tried
again after 30 s, then 1, 2, 4 and 8 minutes, then every 10 minutes (`RESUME_RETRY_MS`, `RESUME_RETRY_MAX_MS`), until it
lands. The looks in between make no call. An entry whose pid is gone, or is no longer that runner's listener (a reused
pid), is dropped without a call, so a retry only ever resumes the recorded listener and never suspends anything. A
listener that took a job as it was suspended and could not be resumed is marked `mustResume` and retried whatever the gate
says. The log line reads `could not be resumed: <why>; it stays on the list and is tried again in <n> s`.

## A person's game: the agents yield while a person plays (w1894)

**Why** (item 1 of w1785's ranked list, filed for lothsahn: "Please file all of w1785s ranked list"). On LothDesktop one
release build of the game ran at 27.4 fps on a quiet machine and at 12 to 15 fps while agents' players, editors and builds
held 7.5 to 11.3 of its 16 threads (measured by w1785). Goal: while lothsahn plays there, the agents stop taking the game's
CPU, and resume when the game stops.

**How a person's game is told from an agent's** (`machine/leftovers.ts` `personGames`, fed to `machine/personPlay.ts`
`PersonPlay` by each leftovers look, once a minute). Every game player the look sees (`gamePlayers`: FinalFactory.exe and
its Mac and Linux twins) is a worker's when it carries `FF_SESSION_ID` in its environment (every worker shell and what it
starts does), has a player slot lease for its pid (`player_slots.py launch`), or its command line names a worker's temp
folder or a sandbox (a build an agent runs from there; a sandbox editor's Build And Run). The rest is a person's: Steam's
launch of the game, or a build someone starts by hand, a slot player started by hand without a lease included (the
reaper no longer counts that one an orphan to end where this is on). The game window in front was weighed and not used:
a person alt-tabs to a guide or Discord while the game runs and still wants its frames, and an agent's player in front
would count as the person's.

**What the agents do meanwhile.** The game holds an exclusive turn (`machine/benchTurn.ts`, `Holder.person`, the
daemon's `personHolder`) with no queue ticket, and the turn does what a timed run's does, with one difference:

- every sandbox's editor closes (saved first; force-stopped only after its scenes are backed up when a dialog holds the
  close 30 s, w2116; "The exclusive turn" above), every worker's game player is
  asked to quit (its window's close), and Unity MCP calls into a closed editor are refused with who plays and when it
  comes back;
- a batch Unity (a build, a test run, a batch compile) is **dropped to idle priority and left to finish**, never ended:
  it holds its shared ticket rightfully, since no exclusive ticket is in the queue. The daemon sets the idle class on its
  tree at the turn's first look and every 30 s after (Windows: `PRIORITY_LOW` is `IDLE_PRIORITY_CLASS`, which the
  processes it starts later inherit) and its workers hear it once;
- nothing new starts: `unity start` is refused (the pool's `startGate`), `unity-slot run` waits before it takes a slot or
  a ticket (`personHoldReason`), the guard refuses a game player (by its binary or `player_slots.py launch`) and a screen
  grab (`checkPersonPlayLaunch`), and the portal sends `no_timed_runs` so the bench queue grants no timed leg there; a
  timed leg already running finishes its turn, which closes nothing new;
- the portal places no new work there (`Agents.placement()`, `playHolds` in `shared/personPlay.ts`): the Capacity block
  reads `ROOM n% but HELD (lothsahn is playing Final Factory there since 19:00Z (w1894: agents yield there until 10 min
  after the game closes))`. The workers already there resume as before: their shells, git and reasoning go on, and only
  their Unity work waits.

Why close and not only idle priority for editors and players: a lower priority leaves them the GPU (LothDesktop's Arc
B580 renders an editor in play mode and every player beside the game) and the CPU's shared cache, which the game's
simulation lives in on its 5800X3D. That is a guess, not a measurement (w1894's A/B on BEAST was stopped before its first
leg, so as not to hold an exclusive ticket there for harness work); w1829 chose closing for timed runs on the same grounds.
The live check on LothDesktop measures the result.

**The grace** (`GRACE_MIN`, config `machines.personPlay.graceMinutes`, default 10, a guess): the turn lasts until 10 minutes
after the game is first seen gone, so a restart of the game (a crash, a settings change, quitting to load another save)
keeps it one turn. Then the editors reopen in the next shared turn, the idle-priority builds go back to normal
(`restoreBuilds`: every sandbox batch Unity process at `PRIORITY_LOW`), and the hold lifts.

**Nothing left stuck.** No process is suspended. The state is `<root>/daemon/bench.queue/person.json`, written at every look:
the guard and `unity-slot run` hold only while it is fresh (`STALE_MS`, 5 minutes), so a daemon that is gone holds
nothing. A daemon restart keeps a game seen just before it until its first look, reopens the editors marked closed
(`benchClosed` in `sandboxes.json`, as after a timed run) and puts back to normal any build left at idle priority, at its
first look. The portal's hold reads the daemon's stats (`MachineStats.personPlay`) and drops them when they are 3 minutes old
(`PERSON_PLAY_STALE_MS`) or the machine is offline.

**Where it is on** (config `machines.personPlay`, set with `set_app_config`, optional `machine`): `enabled` (default on at
LothDesktop only, `PERSON_PLAY_DEFAULTS`: BEAST runs most of the agents, and a game started there for a test would close
every editor on it), `graceMinutes`, and `who`, the name the messages use (default lothsahn at LothDesktop, else
"someone"). The portal sends it with the bench priorities each minute; the daemon keeps it in `<app_dir>/person-play.json`.
It needs the leftovers look (`daemon.json` `leftovers` not false).

**Where it shows**: `list_machines` (`playing: …`, with the editors closed, players asked to quit and builds at idle
priority), the Capacity block's `HELD (…)` (above), the machine page (an amber **Playing** state and row), the sandbox
panel and `unity status` of each closed editor ("closed while lothsahn playing Final Factory on this PC; reopens when that
ends, 10 min after the game closes"), and the portal journal (`portal_logs` grep "is playing Final Factory").

**What is never a person's (w2994).** A game under a player slot root (`players/slot*`, by the exe path in its command
line, on Windows, macOS and Linux) is the pool's, whatever its lease says: lab.py's local launches leave the slot lease
on ffnightly's own pid, not the game's, and on LothDesktop, 2026-11-03 19:37Z, an ffnightly lab client
(`V:/ffw/players/slot1-1/player/finalfactory.exe`, pid 37072) counted as lothsahn playing and made every lab player
quit. Nor is a game with a worker in its ancestry: a parent, grandparent ... with `FF_SESSION_ID` in its environment, or
the holder pid of a lease on this host. The walk stops at init/systemd/launchd and the daemon's own parents, and trusts a
link only when the parent started before the child (a dead parent's pid reused on Windows). A slot player with no lease
of its own is then judged as an orphan, as with the look off (w1196).

**A game exiting, and the first look after a start (w6737).** On LothDesktop, 2026-11-28, two agents' slot players counted
as lothsahn playing and held the machine 10+ min each: w6684's (`V:\ffw\players\slot1-0\player\finalfactory.exe`, pid
53744) at 05:57:51Z, while `ff-leftovers end` was ending it and just after a daemon restart, and the players broker's
(`V:\ffw\players\slot3-0\player\finalfactory.exe`, pid 100716) at 06:10:00Z, which was gone by 06:10:52Z. Windows'
Win32_Process lists an exiting process by its name with no command line, so the slot path, and the lease (matched by slot),
were both lost. So three more rules: a game listed with no command line that a lease on this host names by its own pid
(the broker's and `player_slots.py launch`'s leases do) is never a person's; nor is one with no command line that an earlier
look knew as a worker's (`agentGames`). A game whose path reads is judged by its path on every look and is never hidden by
those two: a lease left behind by a dead player (BEAST kept such leases 6-9 h) or a remembered pid Windows gave to a
person's game would otherwise hide that game for as long as it ran (w6745's review). And a game counts as a person's only once two looks in a row (`LEFTOVER.PERSON_LOOKS`, a minute apart) found it so, three for
one listed with no command line (`PERSON_PATHLESS_LOOKS`). The first look after a daemon start holds nothing new; a person's
game is found a minute later, and a hold kept from before the restart stays (it goes into its grace on that look and back
to playing on the next).

**Checking it without a person.** Start a game from outside the player pool with no worker in it or above it: no
`FF_SESSION_ID`, `FF_SANDBOX_ID` or `FF_MACHINE_ID` in its environment or its parents', and no temp folder or sandbox in
its command line. On Windows, `explorer.exe <exe>` makes Explorer its parent and its environment the desktop's; a new exe
path raises the Windows Firewall prompt, so use a path whose rule exists (the Steam install's).

Tests: `server/personPlay.test.ts`, the w1894, w2994 and w6737 cases in `server/leftovers.test.ts`.

## Orphaned and hung batch builds are ended (w791)

**Why** (Ben, 2026-10-09: the harness learns from a repeated problem). Twice that day a sandbox's `-batchmode` build held a
Unity slot for hours until a person approved killing it by hand through the ops worker, and workers may not kill Unity
(`server/guard.ts`): LothDesktop pid 3856, a nightly prepare build of slot4 that hung for 3 h 29 min on "More than one copy
of bee_backend running in slot4" with its script still alive (the log stopped; `.nightly-builds/<sha>-win/build-manifest.json`
says `prepare-failed`, 209 min), and m5 pid 81390, a worker's `BuildMacMultiplayerDev`, 15 h old, parent pid 1.

**What** (`machine/unityReaper.ts`, `UnityReaper`; the daemon looks once a minute and on request). Only a top-level
`-batchmode` Unity whose `-projectPath` is one of the daemon's sandboxes is ever judged: never an interactive editor (the
`unity` tool and the watch own those), never the main clone or a person's own checkout. Per build the reaper reads its start
time and its tree's CPU time (CIM on Windows, `ps -o etime,time` on a Mac and Linux) and the write time of its `-logFile`
(none when the log is stdout), and counts **progress** as the log growing or the tree using CPU at 10% of one core or more
between looks (`CPU_BUSY_SHARE`; a long Burst compile is silent in the log but busy). The owner is the build's parent process:
gone when its pid is missing from the listing (Windows keeps a dead parent's pid), when it is launchd/init/a user's systemd
(pid 1), or when a process with that pid started after the build did (a reused pid). When the parent is a `unity-slot run`
wrapper (the daemon's `unitySlots.ts run` or the game repo's `unity_slot.py run`), the owner is the wrapper's own parent
(w1874): a wrapper left under init with nobody makes its build an orphan.

**Only time with free CPU counts** (w10397). On 2026-12-26 a healthy build on LothDesktop (pid 487108, a computer at 100%
CPU) was ended after "no log or CPU progress for 30 min": it was starved, not hung. So every "no progress" and "log silent"
time below adds up only the spans between two looks in which the computer had CPU to spare: at least one whole core and 10%
of all cores idle (`FREE_CPU_SHARE`, a guess; `os.cpus()`, the same on Windows, macOS and Linux), when any process that wants
a core gets one whatever its priority. A span whose reading is missing (the computer's, or that of any process of the build)
counts nothing. Spans add up over busy times between them, and progress starts the count again, so a hung build still ends
once the computer has been free for that long in all. On a computer that is never free a build whose owner is alive is not
ended; every 10 min the log says `unity reaper: … used N core(s) with all it started over … while the computer had N of N
cores free`, which is also the measure of what a build gets under load. The 90 min for an orphan is by the clock.

| The build | Ended when |
|---|---|
| owner gone (seen by two looks in a row) | no progress for 10 min, or running 90 min whatever it does |
| owner alive | running 60 min and no progress for 30 min |
| owner alive, only the log is silent | running 6 h and the log silent for 30 min (a hang that burns CPU) |
| the asker's own (`clear_batch`, w1874), whatever its age or owner | log silent for 20 min, or no progress (log and CPU) for 10 min |

Anything else is kept, and the report says why. Ending a build kills its tree (children first, with what an editor restart
spares: game players, another project's editor, Unity Hub, node/claude), removes the sandbox's `Temp/UnityLockfile` when no Unity
still has the project open, ends a `unity-slot run` wrapper still there whose caller is gone (one whose caller is alive
ends by itself and tells its caller the exit), looks at the slots again at once (the dead owner's request is freed by the arbiter already, so
the next waiting launch is granted), logs `unity reaper: ended batch Unity pid …` and tells the orchestrator
(`Unity batch build: …`).

**Where the numbers come from.** Measured: 15 healthy nightly Windows builds on LothDesktop (2026-10-07..09, started..finished
in their `build-manifest.json`) took 4.5 to 36.9 min, median 8.4; the hung one ran 209 min. 60 min is 1.6x the longest healthy
one. The stall windows (30 min, 10 min for an orphan), the 90 min and 6 h ceilings and the 2 s of CPU are guesses on top of
that measurement, chosen wide; the owner test (parent gone) is sourced from how Windows and POSIX report a dead parent (a
dead parent's pid stays in `ParentProcessId`; a POSIX child is re-parented to pid 1 or a user's systemd). All of them are in
`REAP` and the table above. A daemon restart forgets what it saw, which only delays a kill (progress counts from first sight). Builds are told apart by pid and command line (w1196): a Mac's and Linux's start time is now minus `ps`'s elapsed seconds and moved by up to a second between looks (715 ms measured on biscuit), so until w1196 no build there was ever seen by two looks and none was ended.

**Why 2 s of CPU became 10% of a core** (w1874, measured). biscuit pid 2460462, hung in a futex wait after "Unloading 192
Unused Serialized files" (its log silent from 09:51:30), used 50-80 ms of CPU a minute across its tree (sampled 10:20-10:23),
yet `clear_batch` said "last progress 3 min ago" at 10:10 and "12 min ago" at 10:20 with the daemon up since 09:49: one burst
of 2 s or more around 10:07 restarted its stall clock. (`ps` showed it at "~3% CPU": that is its lifetime average, mostly
its start, not what it used while hung.) That a working build's silent phases keep a core busy is a guess.

**A worker that waits** on a slot a stuck build holds calls `mcp__machine__unity` with `action: "clear_batch"`: the same look
at once, for the whole machine, answered with what was ended or, for every build kept, why (no limit is lowered on request).
**Its own builds go by the owner rules** (w1874; lothsahn: jobs that hang or jam should be unjammed). The portal sends the
asking worker's session with the action, and a build is the asker's when the `unity-slot run` above it recorded that session,
or recorded none (a wrapper from before w1874, the game repo's `unity_slot.py`, no wrapper) and the build is of the asker's
sandbox. A build another session started stays under the rules above, as does every build when the orchestrator asks. The
asker's own build is ended once its log has been silent for 20 min (`OWNED_LOG_STALL_MS`), or log and CPU for 10 min
(`OWNED_STALL_MS`). Measured: of 690 healthy batch build logs on biscuit (2026-10-14..23, every `-logFile` under the sandboxes
and temp folders that ended in success), the longest silence was 592 s, Bee's `GenerateNativePluginsForAssemblies` (Burst AOT
of the player) printing nothing between `[497/500 10s]` and `[498/500 602s]`; next 469 s (the same step) and 266 s
(`BuildPlayerDataGenerator`). Unity's log has no clock, so Bee's own clock in its progress lines bounds each silence. 10 min
of silent log with an idle tree is past that, and a Burst step keeps its CPU busy; 20 min (2x) covers a slower machine's Burst
and a hang that spins. Both rules count from the daemon's
first sight (w10397: what CPU the build could get before is not known). Windows and Mac build logs were not measured (none on biscuit).
Daemons of protocol 9 and later (`BATCH_CLEAR_PROTOCOL`); the portal refuses it for an older one, which would take an unknown
action for a start of the editor. Tests: `server/unityReaper.test.ts` (the two cases of 2026-10-09 end; an interactive editor,
a non-sandbox project, an alive and progressing owner, a busy-but-silent build, a young build and a progressing orphan stay;
the w1874 biscuit case: an orphaned wrapper's build, idle with a 2.5 s burst, ends at 10 min with its wrapper; its owner ends
it at once, another session cannot; an owned busy build stays to 20 min, an owned idle one goes at 10), and
`machineSandboxes*.test.ts` (the tool reaches the daemon).

## Each sandbox's Unity MCP reaches only its editor

MCP-for-Unity (stdio) finds editors through the status files every editor writes to `~/.unity-mcp`.
Pinned (`set_active_instance`) to an editor it can no longer find, because it is restarting, reloading
or has crashed, it reconnects to whatever discovery finds next: the newest status file, the newest
port file, or port 6400. That is another sandbox's editor, or the live game's. The pin itself is per
server process (its `session_key: global` is only the in-process key), so the leak was the fallback.

So each sandbox's workers run their `UnityMCP` server with `UNITY_MCP_STATUS_DIR` set to a folder of
their own, `<app_dir>/unity-mcp/<sandbox>` on the machine (`machine/unityMcp.ts`, `scopedUnityMcp`). The daemon
(every 5 s, `McpScopes`, `syncStatusDir` in `server/unityMcp.ts`) keeps in it only that sandbox's editor's
status file, while its process is alive and only if the file was written since that editor was
launched: a crashed editor's leftover file may name a port another editor has taken since. It also
writes the legacy `unity-mcp-port.json` there with the editor's own port, or 0 while it is down, so the
fallback's last step never reaches port 6400. `mcpforunity://instances` lists only the sandbox's own
editor, and a call made while it is down fails instead of landing elsewhere. Editors keep writing to
`~/.unity-mcp`, so this needs no editor restart, and the hang detection is unchanged. The guard still
refuses Unity MCP calls until the worker pins its own `<sandbox>@<hash>`.

An agent outside a sandbox (a standing agent) gets no UnityMCP (w536, [machines.md](machines.md)). Not
covered: Claude Code sessions outside FF Factory.
