# Restarting and updating the app

One command, from any shell, admin or not, at the desktop or over SSH:

```
scripts\restart.cmd                  # double-click works too
scripts\restart.ps1 -Update          # pull, npm ci (root and web), rebuild the web UI, then restart
scripts\restart.ps1 -NoDrain         # restart at once
scripts\restart.ps1 -DrainMinutes 3
```

`scripts\update.ps1` is `restart.ps1 -Update`. Without the user at the desktop, the orchestrator's
`request_app_update` tool takes the same path (drain, update, restart, resume). On the portal VM it restarts only to
switch to new code; a plain restart there is `fffctl restart` (soft, like this one: the machines' workers go on), which Lothsahn's and Ben's orchestrators can have the ops
worker run (`ops_worker restart`, [ops-worker.md](ops-worker.md) "Restarts (w974)").

## What happens

1. **Drain.** The script writes a JSON `data\restart.request`. The portal runs no workers of its own (w510), so every
   worker is on a machine. The server sends every busy worker a `[app restart pending]` message: commit and push your
   work (a WIP commit is fine) and end your turn. With `machines.keepAgentsOnRestart` on (since 2026-10-05, BEAST's own
   daemon's sandboxes included) workers on machines are not drained: they keep running ("Agents on machines" below).
   It waits until no worker is mid-turn, or until `-DrainMinutes` (default 10) passes. With
   nobody busy it goes straight on. The orchestrators and the dispatcher are not waited for, except by an automatic
   deploy (w1634), which nobody timed: its drain also waits for their turns, and the ops worker's, up to 30 minutes
   ([ops-worker.md](ops-worker.md) "Automatic deploys"). The
   dashboard shows a "Restart pending" banner meanwhile. The supervisor keeps running during the
   drain; if the script is interrupted, the server gives up after 5 more minutes, tells the drained
   workers to carry on, and nothing is lost.
2. **Stop.** The script stops the supervisor, then asks the server to stop. The server writes
   `data\resume.json` (below), stops the agent processes it runs itself (the orchestrators and the dispatcher; and the
   machine workers' sessions, unless `machines.keepAgentsOnRestart` is on), saves state and exits. Machine daemons,
   their agents and all Unity editors keep running.
3. **Update** (with `-Update`). The script leaves `data\update.request`. The next supervisor runs
   `update-steps.ps1` before starting node, and writes the outcome to `data\update.result.json`.
   It fast-forwards. If the upstream has a new, unrelated history (republished) or was rewritten
   (e.g. commit identities cleaned), it moves to it only when nothing would be lost: no modified
   tracked files and, for a rewrite, no local commit without an equivalent upstream and this tree in
   the upstream's history. The old HEAD stays on a `pre-republish-*` / `pre-rewrite-*` branch.
   Otherwise the update stops with the reason. Note that it runs the `update-steps.ps1` already on
   disk: a change to it takes effect from the update after the one that brings it.
4. **Start**, always through the Limited `ffsb-server` task (`schtasks /run /tn ffsb-server`),
   never from the calling shell, so the app cannot inherit admin rights. If the task is missing or
   does not start a supervisor within 60 s, the script starts the supervisor directly. From an
   elevated shell that app runs elevated: it keeps running and shows a banner, because the orchestrators' shells
   inherit its token.
5. **Resume.** The new server reads `data\resume.json` (renamed to `resume.done.json` first, so it
   is used once) and sends each listed worker:
   > The app restarted (update at …). Your process was stopped; your working tree and your history are
   > intact. Check git status for half-written edits and continue where you left off.

   (A worker is on a machine, whose daemon kept its working tree and its editor. An orchestrator gets "your history
   is intact" and "Continue where you left off", with no tree or Unity: `resumeMessage`, `server/restart.ts`.)

   plus any messages it had not answered yet. It then sends the orchestrator one `[app restarted]`
   paragraph: the version before and after ("Version 0.1.0 → 0.2.0."), who was resumed, who could
   not be (and why), the update result, and whether the code changed.

The script logs to `data\supervisor.log` and waits for the new server (3 min, or 20 with
`-Update`). It is safe to run twice: a second run while one is in progress exits at once, and a run
with nothing running just starts the app.

**Agents on machines** (a Mac, a Windows PC, BEAST's own daemon with its sandboxes; every worker, since w510) keep running through a restart or
an update: config `machines.keepAgentsOnRestart: true`, on since 2026-10-05 (w424; lothsahn: "Can't we make it restart
while the workers are going?"). Their daemons are not part of the portal's process tree. The restart sends them no
drain message and stops nothing. While the portal is down the daemons queue their agents' transcript events (up to
20 000) and replay them when they reconnect. Afterwards the `[machines] <id>'s daemon is current` line lists them as
"Still running there (not interrupted)" ([beast-machine.md](beast-machine.md#backlog-step-2-on)).

- **Measured on the first run** (restart B, 2026-10-05 22:45:33 UTC, the portal down 84 s): a test worker on
  `beast/shader-blackhole` and one on `lothdesktop/ghosts-fly` were mid-turn. Their 30-second calls went on every 30 s
  through the downtime. BEAST's daemon and all five of its agent processes kept their pids. Both transcripts hold the
  events from the downtime with no gap in their sequence numbers. The portal reported all nine machine agents as still running.
- **An update leaves a daemon running the old code**, which only means an update is available (w605,
  [machines.md](machines.md), "Versions"): it takes, starts and resumes agents as before, whatever this setting. A
  daemon the portal deployed over ssh is redeployed once nothing runs there; a worker root install is updated by
  re-running its installer. Only a daemon whose protocol the portal no longer drives (`MachineManager.outdated`) takes
  no new agent and resumes none until it is redeployed.
- **Until a daemon reconnects** after the restart, its agents show `stopped` with "was running when the portal stopped;
  not heard from its daemon since (it may still be running there)" (`SessionManager.restore`). Its first report puts
  their real state back. Off (`false`), machine agents are drained and stopped with the portal, and resumed after.

## Deploy notices in the orchestrators' chats (w5887)

lothsahn (2026-11-26): "Please update the portal so when a new deployment is starting it puts a message in all active
orchestrators. You become unresponsive for 2-3 minutes during updates and it would be good to know why."

Every restart the server takes (the automatic deploy and `fffctl update`, both through fff-update's `restart.request`;
`fffctl restart`; `request_app_update`) puts one system line in each active orchestrator's chat (each person's
orchestrator whose chat moved in the last 14 days, and the dispatcher's) when the Drainer takes it, before the server stops:

> [portal] Portal update starting: deploying 1a2b3c4d5 (#1290 Deploy notices). I'll be unresponsive for about 2 minutes
> (the median of the last 7 restarts, measured).

The next server posts the done line once it starts:

> [portal] Portal update done: now on 1a2b3c4d5, took 2.3 min since the start line, down 1.7 min.

- **A line, not a message** (`SessionManager.note`): the person sees it at once and the orchestrator opens no turn, so an
  automatic deploy's drain, which waits for coordinator turns, is not held up by it.
- **The estimate is measured**: each start records its downtime (stopServer's stop to the next server's start, or the
  resume file's `at` when the old server did not record one) in `data/deploy-notice.json`; the line gives the median of the
  last ten, of the same kind (update or plain restart) when there are three. With no sample yet it says "a few minutes".
- **The pull requests** come from the automatic deploy's batch, or else from the prepared release's merge commits
  (`update.prepared.json`'s folder, `git log` with a 3 s limit).
- A drain that gives up says "cancelled". An update that did not take says which commit it was to deploy.
- **It never holds up a restart**: every step catches and logs (`deploy notice:` in the portal's log), and the Drainer
  calls its `cancelled` hook in a try (`server/deployNotice.ts`, tests in `deployNotice.test.ts`).

## The first answer after a restart (w5931)

A restart resumes each conversation lazily: its process launches when the first message arrives (w3855,
`AgentSession.launchResumed` in `server/sessions.ts`). Each launch reads its whole transcript, sometimes twice: the seal
check (w5563) and the tool refresh (w2626). On 2026-11-26 the transcripts were 1.3 to 2.5 GB. After the 05:35Z deploy,
lothsahn's first message waited 63 s behind the dispatcher's launch (about 75 s of passes). His own seal pass took
another 62 s. Then the five harness messages that came in meanwhile joined his turn, first in, first out. That turn's
text answered a `[dispatch]`, and his four questions were answered only in its thinking (measured from the journal and
the transcript; the turn lasted 201 s). Since w5931:

- **A person's launch goes first.** The launch queue (`launchTurn`, `pumpLaunches`) has two lanes. A launch whose
  orchestrator holds a person's unanswered message runs at once, beside the harness's own launch. A launch a person
  writes to while it waits moves to the front. The harness's own launches still run one at a time, as w3855 needs.
- **A person's message to an orchestrator still launching opens the turn.** The harness messages waiting in its input
  are taken out (`InputQueue.take`) and held until that turn ends.
- **A harness message to an orchestrator in its person's turn waits for that turn to end** (`AgentSession.held`,
  `flushHeld`). It is then delivered in order, and it opens a turn of its own, so the person's turn answers only the
  person. It is delivered at the idle state, at a result with nothing queued, after an interrupt, and when the process
  ends by itself. A stop on purpose drops it. `snapshot().unanswered` counts it, so a restart resumes it. Workers are
  unchanged: their harness messages join the turn as before. The chat shows a held message when it is delivered.
- **What comes of that person joins their turn, unheld**: a relay whose `requestedBy` is the turn's person (the rest
  of the FFBox turn that carried their own words, w831, which their words refer to) and their own act sent with
  `joins` (a reaction they clicked, `Orchestrators.react`: the transcript must show it at once, or a second click
  counts as a change). A notice about them (a `[dispatch]` carrying their `requestedBy`, the 05:38Z case) and a relay
  about another person (`message_person` from Cara) still wait.
- **The re-hash after the tool refresh starts at the first rewritten byte.** It no longer reads the whole file again.
  The seal check keeps a hash checkpoint every 64 MB (`checkSeal`, `rehashFrom` in `server/transcriptSeal.ts`).
- **Each launch logs its timings** on one line in the portal's log: `launch timing: <kind> <id> (<title>): waited X s
  to launch behind N; seal X s (MB); tools X s (N changed, first rewrite at MB); re-hash X s (MB); meter X s; spawned
  X s after it was asked for (w5931)`. Further lines follow: `Claude Code started X s after its spawn`, `first reply
  text to the page X s after its spawn, Y s after it was asked for` and `first turn ended`. Read them with
  `portal_logs` after a deploy.

Tests: `server/personFirst.test.ts`, `server/transcriptSeal.test.ts` (the w5931 re-hash).

## Who is resumed

`collectResume` in `server/restart.ts` (tests in `restart.test.ts`):

- **Workers** that were mid-turn (running, starting, or waiting for a permission answer), had
  messages no finished turn had answered, were asked by the drain to pause, or had background tasks
  (a background command, a watcher meant to wake them) that the restart ends. The last are told so,
  to run again or re-arm what still matters.
- **Idle workers stay idle.** One waiting on a `wake_me` keeps it (below) and is named in the `[app restarted]`
  report, "Between turns, waiting on their wake_me", with its machine or sandbox and when it fires
  (`waitingOnWakeLine`). Before w311 the report left such a worker out entirely, so a worker between turns of a long
  measurement (f6b32781 on lothdesktop/pr-fix, 2026-10-03: turn ended 21:46:53, restart 22:04:30, wake fired on time
  22:07:36) looked stopped and forgotten.
- **Workers stopped or interrupted on purpose** (by a person or the orchestrator, since their last
  message) are never resumed, even with messages they had not answered or a drain request.

"Mid-turn" is not only the live status. Each session also keeps `turnOpenSince` and
`backgroundTasks` in `state.json`, saved at once: set when a message opens a turn (or a background
task starts), cleared when the turn ends or the session is stopped or interrupted on purpose. A
process that ends by itself keeps them for a minute (`restartMarks.graceMs`): agent processes can
end a moment before the server does (a console close or a process-tree stop reaches them first), and
their status then reads "stopped" or "error". If the server is still up after that minute, the
process ended on its own and nothing is left to resume. The restart clears the marks once it has
resumed a session or decided not to.
- **Standing agents** are left to their scheduler; an interrupted run is recorded as interrupted
  and the schedule continues.
- **The orchestrator** is not resumed as such; the summary message wakes it, and says so if it was
  mid-turn itself.

The drain's own message is left out of the "unanswered" list. A resumed worker still reports its
turns to the orchestrator if its interrupted turn came from the orchestrator.

Without a clean stop (a power cut, a crash, or a kill after the 60 s grace) there is no resume file,
so the new server makes one from what the last server left (`Agents.uncleanResumeFile`):
- **The cause.** The server writes a heartbeat (`alive.json`) every 30 s. If the machine booted after
  the last beat, it went down ("BEAST went down unexpectedly (lost power, was hard-reset or crashed)
  after <time>, and booted again at <time>"). Otherwise only the server stopped (a crash or a kill).
- **Sessions to resume:** the workers that were mid-turn (by status or by their marks) or waiting on
  background tasks, on the machines.

Then it resumes the agents. Agents on a machine resume once its daemon is connected and current; one
whose process kept running there is left alone. For this host's own daemon (BEAST) it first waits (up to 15 minutes)
for the sandbox drive, which a reboot leaves detached until its daemon's guard runs `ffsb-helper-mount`
(docs/self-recovery.md). The editors that were up are that daemon's to start again, no longer the portal's (before
w510 the resume file listed them, `ResumeFile.editors`). The orchestrator gets one paragraph, starting
"FF Factory restarted WITHOUT a clean stop: …".

An update asked for with `request_app_update` is kept in `restart.pending.json` until the server
hands it to the supervisor. If the stop came during the drain, the update is retried: the new server
writes the resume file and `update.request` and exits, the supervisor updates, and the updated
server resumes everything.

**Pending `wake_me` wakes** (workers' and the orchestrator's) are kept in `data/wakes.json` and re-armed
at startup, after a clean restart or a crash alike (`Waker.restore`). One whose time passed while the
server was down fires at once and says how late it is. A wake that cannot start its agent (the agent
limit, a machine that is offline or outdated) is retried once a minute, ten times, before the transcript says it failed.

Crash-loop guard: a second unclean stop within 30 minutes (`unclean-recovery.last`) only reports what
was cut off, as before. It does not resume, restart or retry anything.

## Never elevated

Everything the server starts inherits its token: the orchestrators' and the dispatcher's shells. (Before w510 that
included every Unity editor, and an elevated editor stops on Unity's "running as administrator" dialog,
[unity-dialogs.md](unity-dialogs.md). Editors are machine daemons' now, each daemon in its own LeastPrivilege task, so
an elevated portal no longer elevates them.) Layers that keep the app non-elevated:

- `restart.ps1` always starts through the Limited task. `start-server.ps1` run from an elevated
  shell hands over to `restart.ps1`. `supervise.ps1` started elevated runs the task and exits.
- **The server checks at startup** (`server/elevation.ts`: `whoami /groups`, high integrity or an
  enabled Administrators group). If it is elevated, supervised, and a Limited task exists, it starts
  `restart.ps1 -NoDrain` detached, waits for it to stop the supervisor, and exits. The task then
  brings up a fresh non-elevated supervisor and server. If it cannot hand off (no task, a task at
  RunLevel Highest, no supervisor, `FFSB_NO_DEELEVATE` set, or a hand-off tried within 15 minutes),
  it keeps running, with a dashboard banner, a warning in the `[app restarted]` note and a line in the logs, because
  every orchestrator shell has admin rights. (Until w510 it also refused to start Unity.)
- A non-elevated shell cannot stop an elevated app, because it cannot even read its command line.
  `restart.ps1` detects that and says what to do: run `restart.cmd` once as administrator.
- **Nobody signed in.** The task runs only in its user's desktop session (LogonType Interactive), so after an
  unattended reboot (a crash, a power cut) it starts nothing until that user signs in, and an app started by hand
  from an administrator shell (ssh) is elevated. The server sees no `explorer.exe` of its user
  (`desktopSignedIn`), does not try a hand-off that cannot work, and its banner says: sign in to the desktop, then
  right-click `restart.cmd` > Run as administrator. `restart.ps1` logs the same when the task does not start. BEAST
  signs in by itself since 2026-10-05 (Windows automatic sign-in), so a reboot brings the task back.

## Files in data\

| File | Written by | Meaning |
|---|---|---|
| `restart.request` | scripts, `request_app_update`, the VM's `fffctl migrate --cut-over` | empty: stop now. JSON: drain first (`drain`, `drainMinutes`, `reason`, `update`, `hold`, and `relocate`: a portal base URL, or a project's `<hub>/p/<id>` (w8913), every connected daemon is sent to once the drain is done, before `drain.done`; a bad URL refuses the whole request) |
| `relocate.result.json` | server | that relocate's outcome: `url`, `at`, `ok`, `error`, and per connected machine `machine`, `ok`, `note` |
| `drain.done` | server | the drain finished (and the relocate, when asked); `restart.ps1` may stop the supervisor |
| `resume.json` / `resume.done.json` | server | sessions to resume / the last one used |
| `update.request` | `restart.ps1 -Update`, server | the next supervisor updates first |
| `update.result.json` | supervisor | `ok`, `error`, `headBefore`, `headAfter`, `at` |
| `alive.json` | server, every 30 s | its last heartbeat: dates an unclean stop, and tells a power cut from a crash |
| `restart.pending.json` | server | an update asked for but not yet handed to the supervisor (retried after an unclean stop) |
| `unclean-recovery.last` | server | when an unclean stop was last recovered from (the crash-loop guard) |
| `deelevate.last` | server | when it last handed itself to the task |
| `restart.lock` | `restart.ps1` | one restart at a time |
| `orchestrator-inbox/*.txt` | local scripts (`republish-public.ps1`) | sent to the orchestrator as a system message within 5 s, then renamed `*.sent` |
| `republish.pid`, `republish/` | `republish-public.ps1` | the running republish; its bare clone of the private repo and the scanned tree |
