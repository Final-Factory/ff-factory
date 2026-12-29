# The orchestration worker (w597)

**TL;DR:** one agent session (Claude Code or the Antigravity CLI, w11734) with a real shell, living in the portal VM (`fff` on Loth2400) as its own Linux
account, `fff-ops`. Only Lothsahn's and Ben's own orchestrators can give it work, through their `ops_worker` tool. It
reaches the machines over ssh with the portal's existing key, copies files to and from them with scp and sftp over that
same ssh (w612), reads the portal's state, prints the portal's ssh key line and pins a new machine's host key
(`fff-machine-ssh`, w676), and issues a machine credential straight into a file on the machine. So it takes a new
machine from nothing to online by itself, once a person has added its record and let the portal in ([A new
machine](#a-new-machine)). It has no git, no downloads, no package installs, no builds, no Unity and no game
workspace: heavy work runs on the target machine over ssh. The VM enforces this, not only its prompt: a 2 GiB `noexec`
scratch file system is all it can write, it can reach only Anthropic's API and the tailnet, and its only sudo rights
are two wrappers. It can also deploy the portal (`fffctl update`) and restart it with no new code (`fffctl restart`,
w974), but only after Lothsahn or Ben asks for that in a turn of their own: the portal then leaves a one-use, 15-minute
grant, one file for each of the two, that the root wrapper checks.

Lothsahn asked for it on 2026-10-07: "Let's give you a real worker--not with unity, and not with a FinalFactory
workspace, but with a claude so you can execute commands locally for orchestration." He settled three points: "You
will get exactly one, it's hardcoded, and it's only to orchestrate stuff from you and ben", it runs in the portal VM,
and "that worker has no access to unity, our workspace, git, etc? It has very limited disk space and should not
download things." Then he added the deploy: "Yes, please modify the ops worker to update yourself."

## Using it

A person's own orchestrator (Lothsahn's or Ben's) has the `ops_worker` tool:

| action | what it does |
|---|---|
| `send` (`text`, `follow_up`, `fresh`, `diagnose`) | gives it a job. `diagnose: true` is a [read-only diagnosis job](#read-only-diagnosis-jobs), which opens in any turn of the orchestrator with no person's words or card (w7289, [below](#c-on-every-machine-read-always-never-write-w7015)). **Every send in a turn the person started is a new job: a fresh conversation and a fresh process, without asking** (w738, w1133): no context and no token carries over from the last job, whoever it was for, so the text stands alone. `follow_up: true` is the explicit way to carry on the same job (an answer to its question, the next step, a correction): it keeps the conversation, and works only within the caller's own open job (12 hours), else it is refused. The orchestrator's harness turns (a check-in, a timer, its `[ops worker]` report) cannot open a job, so within the first hour of the open job each is a follow-up with no flag and no count (w627); after that hour one is refused, and the job needs the person's own turn (a new job, or `follow_up: true`) (w5508). A new job is refused while the worker is still in a turn of the open job (it would cut that turn off): wait for the report, follow up, `interrupt`, or pass `fresh: true` to cut the turn off and start over. See [A new job, a follow-up](#a-new-job-a-follow-up-w1133) |
| `deploy` (`text`: the person's words) | a portal deploy by hand (`fffctl update`); merged code also deploys by itself, [Automatic deploys](#automatic-deploys-w1634). Only in a turn the person started with their own message: never a check-in, a timer, a relayed report or a job's follow-up. See [Deploys](#deploys) |
| `status` | its state, the job and whose it is, its limits, and its last 20 steps |
| `interrupt` | ends its turn |
| `stop` | ends its process (the conversation stays, and the next `send` resumes it) |

When one of its turns ends, the orchestrator of the person whose job it is gets an `[ops worker] finished a turn: ...`
message, the same way a worker's report arrives. `agent_transcript ops-worker` reads it at any time.

**A job that is a request's last step** (w631: w605 waited on a portal deploy and w600 on a machine re-run, both done
through this worker, and the ledger never heard). `send` and `deploy` take `work_ids`: the open or stalled requests
("w605") whose step left after their merge this job is. The server checks they exist and are open, keeps them on the job
(`data/ops-worker.json`, so they survive a deploy's restart; a follow-up adds to them), and adds to the worker's message
how to close them: a line `DONE: <id>` for each request the job finishes, once done and verified (for a deploy, only in
the report after the restart), or `<id>: still open: <what>`. At its turn's end those lines go to the ledger as a
worker's would (`Orchestrators.opsTurnEnded`, with every check of a DONE: [orchestrators.md](orchestrators.md),
"Ledger cleanup"), both the request's people and the job's person hear a close, and the `[ops worker]` message ends with
what the ledger did (`[ledger] w605 closed as done on its DONE line`, or why a DONE was not accepted). A DONE for a
request the job was not sent for is refused, and a job sent without `work_ids` (nor given them by a follow-up) counts no
DONE line at all. **Its DONE closes a request only when no other worker of that request still has work on it** (w8991):
a check-in, a wait on a person, a gate, a question, or a last report on that request that says it is still open,
waiting or blocked, whether or not that worker has since moved on to other work. Otherwise it counts for the job's part
only ("said DONE for its part; still on it: <session>"), and the later "its PRs have merged or closed since" recheck
does not close it on that DONE either (`opsHeldBy`); the request's own worker closes it. w8913 closed twice on the
ops worker's DONE for a probe its worker had asked for. A portal deploy or a machine update closes the requests that waited only on
it even without this, once the portal or every connected daemon runs their merge (the PR pass's deploy re-check).

In its shell, the worker types ordinary commands:

```bash
ssh m5 whoami                                   # an alias from deploy/vm/guest/machines.ssh (m3, m5, beast, Loth2800)
ssh rydin@beast 'powershell -NoProfile -Command Get-ScheduledTask ffsb*'   # user@host, as list_machines shows it
ssh m5 'bash -s' < /srv/fff-ops/scratch/check.sh                           # a script it wrote, run on the machine
scp ./install.ps1 rydin@beast:                  # a file from its scratch to a machine (its home folder there; w612)
scp m5:/tmp/install.log ./                      # a log back into its scratch
sftp -b cmds m5                                 # sftp with a batch of put/get lines (no terminal)
fffctl status                                   # the portal: release, health, Tailscale, backups
fffctl logs 300                                 # the portal's journal, redacted as read (server/redactLogsCli.ts, w5525)
fffctl cell logs ID --since 2026-12-25T22:40Z --until 2026-12-25T23:10Z -n 500  # a project cell's journal, redacted, then the kernel's OOM kills in it; --oom: those alone (w11542)
fffctl cell files ID [--deleted | --find review/TOPIC/FILE]  # what a project cell keeps: files, bytes, its deleting settings, the chats its guard deleted; --find: one file's size, date, SHA-256 (w11564)
fffctl config --check                           # config.json and its saved versions hold no secret; FFBox's hash file (w1078)
fffctl fence-check                              # as fff: the vault key and the portal's environ, mem, fd refused (w5506)
fffctl base-clone check      # may the main portal's clone of the game repo go; prints a plan ID (w11649)
fffctl disk-usage            # where the VM's disk went: sizes, counts, dates and paths only (w2267)
fffctl approvals --since 2026-10-05 --split 2026-10-13  # the permission prompts people answered, counts only (w1097)
fff-machine-ssh --check                         # the portal's ssh to each machine, then its key line (w676)
fff-machine-ssh --key                           # only the portal's authorized_keys line, for a new machine
fff-machine-ssh --pin ben-ryding@biscuit SHA256:NrEQ...   # pin a new machine's host key (its own fingerprint)
fffctl credential issue m5 --to m5              # a new credential for m5, written into ~/.ff-factory/ on m5
fffctl apikey issue w1021-m3 --user w1021-test --create-member --machine m3 --path .ff-factory/w1021-m3.key
                                                # a member login's /mcp key, written into ~/.ff-factory/ on m3 (w1415)
fffctl apikey revoke w1021-m3                   # and gone again when the check is done
```

To update a machine's worker install, it runs the update there (w613, [worker-install.md](worker-install.md),
"Updating"). The update asks nothing; keeps every setting, the machine's own credential and the PATH; restarts the
daemon; and says what changed and what the portal sees:

```bash
ssh m5 'bash -c "$(curl -fsSL https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.sh)" -- --update --ref <commit> --root /Users/Shared/ffw --machine-config warn'
ssh beast 'powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.ps1))) -Update -Ref <commit> -Root C:\ffw -MachineConfig warn"'
```

`<commit>` is the portal's full commit, the `commit` field of `/api/health` (w5516): never `main`, whose head may be code
nobody verified. `machine_update` writes it in itself ([worker-install.md](worker-install.md), "Updating").

An update needs no new credential: never `fffctl credential issue` for one (issuing cuts the running daemon off).

**A Windows heal after a declined prompt needs the ssh update, not `machine_update`** (w6948, 2026-11-29). `machine_update`
goes over the daemon's own link whenever it has one (`server/machineRollout.ts` `viaLink`), and that run is not elevated. Once
the heal's desktop prompt was declined or got no answer (error 1223), such an update skips the heal until something new is off
(`scripts/worker/helperAsks.ts`, `<root>/helper-heal.json`): w7062's two link updates left BEAST's and LothDesktop's slot and
editor rules open to any address. Run the installer update over ssh as above: an administrator's ssh session is elevated, so
it makes the rules with no prompt and clears the record (8d8b80ba, exit 0 on both).

### Updating and re-running a machine's installer (w855)

**This is the worker's job, never a person's** (lothsahn, 2026-10-10: "don't ask ben to run installers.  Update your
instructions.  Stop doing that.  When we say update the machines, do the update, including installers if necessary").
It covers a daemon update, a sandbox count on a worker-root install (add_machine refuses `max_sandboxes` there and now
says so), an agent or editor limit that the installer owns, and a reinstall. w847 (raising biscuit to 3 sandboxes) asked
Ben to run it; it should have been this.

**A hand fix is a stopgap, not the fix** (lothsahn, 2026-11-29, w6996: "If we run into a problem on one worker and solve
it, it should be solved for all workers"): what the ops worker does by hand on one machine to get it working is reported, and
the requester hands up the change that builds it into the shared code, installer or updater for every worker
([worker-install.md](worker-install.md#one-build-for-every-worker-and-every-os-w6996)).

**Standard upgrades come only from the installer or updater, never a hand step** (w7777, lothsahn: "No manual or ops
worker changes for standard upgrade paths.  The ops worker should only be used to resolve problems"; [the
rule](worker-install.md#one-build-for-every-worker-and-every-os-w6996)). A switch, protection, tool or layout change meant
for every worker reaches each machine through its installer and updater (the portal's own rollout after a deploy, or
`machine_update` and the installer run again, which stay this worker's job), with per-machine values from its config, never through a `send`
job that makes the change by hand on one machine after another. A machine that drifted or lags the others is brought up
by its update or installer run; drift the update cannot clear is an installer gap, not a broken machine, and is reported,
not fixed by hand. A hand step is only for a broken machine that needs working now, and the installer or updater change
it shows is missing is reported for the requester to hand up. A job that asks this worker to carry a
standard upgrade or a feature's rollout step by hand is answered with that missing change instead.

The route has two halves. The dispatcher makes the settings it can (`machine_settings` `agentLimit`, how many agents run on the
computer; `add_machine` `max_unity`) and sends the requester's orchestrator the step in a `decide_work` note, naming the exact action.
The orchestrator then calls `ops_worker` with action **`machine_update`**: `machine`, exactly one `work_ids` entry (the
person's own open request that asks for it), and `max_sandboxes`, `max_agents_per_sandbox` (agents that may share
one game sandbox, never the agent limit; refused for a project cell's computer, where it decides nothing) or `max_unity` for what changes. On a Windows PC also `dev_drive` (make its Dev Drive if it has none), `move_to_dev_drive` (also re-create its
sandboxes on it, which the installer refuses while an agent or an editor is in one) and `dev_drive_max_gb`
([worker-install.md](worker-install.md#the-dev-drive-w900), w900); an update that names none of them makes no drive. After a verified portal deploy none of this is needed for the daemon update itself: FF Factory does it, to every
machine, by itself ([After a verified deploy](#after-a-verified-deploy-w887)). "Update the machines" at any other time is one
such call per machine, with no setting named. An update never needs a drain or a wait (w605): it stops only the daemon, and
the agents in their agent hosts, mid-turn ones included, run on and are adopted by the new daemon
([worker-install.md](worker-install.md), "An update does not stop running work").

Every daemon.json switch the installer's update takes (`worker_fence`, `long_runs`, `slot_fence`, `machine_config`, …) is
a `machine_update` parameter of the same name in snake case, and the portal passes it on by the daemon link and by ssh on
Windows, macOS and Linux; `server/w7007MachineUpdateSwitches.test.ts` fails when the installer gains a switch the tool
lacks, or stops passing one on to worker.ts. `machine_config enforce` goes only over the daemon link: only the link's
update job puts daemon.json back if the new daemon does not come back (machine-config.md, "The recovery"), so with the
daemon not connected the portal refuses it and runs nothing; `warn` goes by either route. `machine_config_writers`
(w7076) goes the same way: `enforce` only over the link, `warn` (the way back) by either. `machine_standard` (w7745, `warn` or `heal`) goes by either route: `warn` stops the machine standard's heal on this machine, `heal` turns it on again. `runner_place` (`warn`, `move` or `off`; daemon.json runnerPlace) and `integrity_lock_game_data` (`on` or `off`; daemon.json workerIntegrityLockGameData, Windows only: accepted for any machine and written to its daemon.json, in effect on Windows) are the two machine-standard switches that had no flag of their own: each goes by either route (installer `--runner-place`, `-RunnerPlace`; `--integrity-lock-game-data on|off`, `-IntegrityLockGameData`), so a value below the standard is remembered against the heal (`machineStandardKeep`) and `integrity_lock_game_data off` reaches the daemon over the link as `false`. `transcript_labels` (`on` or `off`; daemon.json workerTranscriptLabels; w5703, w7745) goes beside it the same way (installer `--transcript-labels on|off`, `-TranscriptLabels`): Windows only, accepted and written on every OS, read on Windows; on labels projects Medium so a Low worker cannot plant a file there, lothsahn's heal (2026-12-03) turns it on, off is the way back and reaches the daemon over the link as `false`. `editor_fence` and `worker_pref_fence` (`true` or `false`; daemon.json editorFence and workerPrefFence; w6340) are the two fence switches that had no flag: each goes by either route (installer `--editor-fence true|false`, `-EditorFence`; `--worker-pref-fence true|false`, macOS only, no install.ps1 parameter). `editor_fence` is the sandbox editors' fence on every OS (`true` enforces: macOS Seatbelt, Linux Landlock, Windows Low; `false` turns it off; unset carries daemon.json's, else the OS's own: on for Windows, warn for macOS, off for Linux). `worker_pref_fence` refuses macOS fenced workers' and sandbox editors' preference writes (cfprefsd, w5659; `false` is the recovery) and is refused for a Windows or Linux machine. Both are strings, not booleans, so `false` reaches the daemon over the link named and is never dropped as unset; any other value is refused, never guessed. Turning either on needs lothsahn's go (his lockout rule). `ops_worker` refuses a parameter it does not know, naming it ("Unrecognized key"), and runs nothing (w7007:
`machine_config` sent to a portal that did not have it yet was dropped, and the update said "with no setting changed").

**Over the daemon's link first** (w1596, lothsahn: "Yes, move updates and restarts onto the daemon link; drop the SSH
need"): when the machine's daemon offers it (a worker root install from w1596 on, connected), `machine_update` does not give
this worker a job at all. The portal sends the update over the daemon's own link (`OpsDeps.linkUpdate`, server/machines.ts
`linkUpdate`), with only the settings named; the daemon checks the portal's code bundle and runs the installer's update in a
job outside itself, which puts the old code back if the new daemon does not come back
([worker-install.md](worker-install.md#updates-over-the-daemons-link-w1596)). The orchestrator gets the job's report as a
`[machine update for wNNN]` message (`linkUpdateMessage`) and closes the request with `update_work` once the person has what
they asked for. The ssh command below is for a daemon from before w1596 or one that is not connected.
A machine whose install joined with `-NoSsh` (w4674: its daemon's hello says `ssh: false` from root.json, the record
carries `noSsh`, and `list_machines` shows "no ssh") never gets that ssh job: while its daemon is offline `machine_update`
throws, naming the link update and a local worker in that machine's sandboxes, and runs nothing. This worker's guard
(`opsGuard`, `noSshTargetProblem`) refuses an ssh, scp or sftp to it, in a command or a scratch script it runs, with the
same reason, and the rollout's elevated firewall rerun (w1742) skips it.

**A Dev Drive grow is confirmed from the machine (w9543).** An update that names `dev_drive_max_gb`, `dev_drive` or
`move_to_dev_drive` carries a `Dev Drive report:` block in that message: the VHDX, the maximum and the volume's total and free
GB before and after, and the outcome (made, already that size, asked of the daemon, refused, waiting on the administrator
prompt for the grow task, failed), with `~ devDriveMaxGB: <before> -> <after>` under Settings. A grow left to the daemon shows
the daemon's word (grown with the measured size, deferred with what holds it, failed), and once it grows the orchestrator gets
a follow-up `[machine update for wNNN] <machine>'s Dev Drive: grown, after its update (read on the machine): ...`. A tray-paused
machine takes the update and grows; the pause gates neither ([worker-install.md](worker-install.md#growing-the-drive-w1918)).

**The gate** (`OpsWorker.machineInstall`, `server/opsWorker.ts`; tested in `server/opsWorker.test.ts`):

- Only Lothsahn's or Ben's own orchestrator (as for every action here).
- **Any turn of theirs**, a `[dispatch]`, a timer or a check-in included: the gate is the request, not the turn. The
  request must exist, be open or stalled, and list that person among its requesters, so it is their own recorded
  words (the same footing the dispatcher's `add_machine` runs on: "only for a request its person asked for in their own
  words"). A plain `send` of a new job still needs a turn the person started,
  or their answer to a card that asked for it ([orchestrators.md](orchestrators.md), "An answer to a card is the person's
  own answer", w11794), which a busy worker does not use up.
- The server writes the command itself from the machine's record (the `--update` form above, its ssh target and root,
  plus only the settings named, whole numbers 1 to 16). The orchestrator's free text never reaches the worker's
  shell on this path. A machine with no worker root (the portal's own host, or an older install) is refused.
- The worker's own rules stay: it runs that command once and nothing else, issues no credential, and reports what the
  update printed; the job is sent for the request, so its `DONE:` line closes it.

Its `ssh`, `scp`, `sftp`, `fffctl` and `fff-machine-ssh` are wrappers on its PATH (`/usr/local/lib/fff/ops-bin`).
`fffctl machine-ssh-check` still works: it is `fff-machine-ssh --check`. It also has `list_machines`,
`list_sandboxes`, `system_status` and `portal_logs` (read only; [a project cell's log and accounts](#a-project-cells-log-and-accounts-w11695)), `ops_github` ([GitHub jobs](#git-and-github-jobs-w1869)), its own `wake_me`, and its own timers (`set_timer`, `list_timers`,
`update_timer`, `cancel_timer`; [Polls and waits](#polls-and-waits-timers-w1106)). `ops_worker status` lists its timers.

### A project cell's log and accounts (w11695)

Two sources of the read-only tool `portal_logs` read one named project cell, with no shell and no `fffctl`:

```
portal_logs {source: "cell", project: "final-factory", since: "2026-12-26T18:00:00Z"}   # its journal, fff-cell@<id>.service
portal_logs {source: "cell_agents", project: "final-factory"}                          # its live agents and their accounts
```

`cell_agents` lists each live agent's id, role, person, and the account it runs on (name, last four characters, owner)
with whether that account is refused or used up, after a first line with the project's card review mode (w11569). Only this worker and a hub owner's own orchestrator may read the two;
every other session is refused. Secrets are masked as in every `portal_logs` source, and no token is ever sent. The rest
(the states, the caller check, an older cell) is in
[portal-logs.md](portal-logs.md#cell-and-cell_agents-one-project-cells-log-and-accounts-w11695). `fffctl cell logs ID` still works, and
adds the kernel's out-of-memory kills.

### Starting Steam on a Windows PC (w6727)

Action **`steam_start`**, with `machine` and exactly one `work_ids` entry (one of the caller's person's own open requests,
as for `machine_update`), asks that PC's daemon to start the installed Steam client in the desktop session. It opens no
job and runs no command of the caller's: the daemon does one named thing and answers in the same call (already running,
started and signed in as whom, refused and why, or failed and what was up). Windows PCs only. What it does and refuses:
[machines.md](machines.md), "Starting the Steam client".

### Adopting a registered ffu runner on a Windows PC (w7650)

Action **`ffu_runner_adopt`**, with `machine`, `runner` (an ffu runner's name, `ffu-[a-z0-9-]+`) and exactly one
`work_ids` entry (one of the caller's person's own open requests, as for `steam_start`). It asks that PC's daemon to
finish the install of a runner a worker registered in its sandbox. The daemon copies the registration into
`<root>\ffu-runners\<name>`, runs ffu's installer from a pinned commit (checked by SHA-256), writes the machine's fixed
`.env` extras and starts the scheduled task. Like `steam_start`, it opens no job and runs no command of the caller's,
and it answers in the same call (adopted, already, refused or failed, and why). A runner whose `<root>\ffu-runners\<name>`
exists already (adopted before, or installed by hand) answers `already`, refused, and nothing is touched. It can take up to 25 min on a first
install. Windows PCs with a profile in `machine/runnerAdopt.ts` only. What it does and refuses:
[machines.md](machines.md), "Adopting a registered ffu runner".

### How many CI runners run on a machine (w9551)

Not an operation: the `ci_runners` tool (dispatcher and person agents) sets how many of a machine's installed, registered
runners of each kind (`game`, `ffu`, `ffu-gpu`, `ffu-world`, `other`) run, live, with no PR or deploy; a scale-down drains
(a job ends first), a scale-up resumes or starts, and nothing is registered or deleted on GitHub. [machines.md](machines.md),
"Scaling CI runners".

## Git and GitHub jobs (w1869)

lothsahn, w11633: "We should only use GitHub from the vault". Since w11641 the worker's GitHub calls go through its portal tool
`ops_github` (`server/opsGithub.ts`). The portal makes the call in its own process, on the vault token of the person the
open job is for (`GithubTokens.runner`, [vault.md](vault.md) section 13), so no token enters the worker's shell and no
computer's own `gh` login is used. The person comes from the job, never from the tool's arguments, and with no open job the
call is refused. With no usable vault token it follows `machines.githubVaultOnly` ([vault.md](vault.md) 13.9).

Until then these jobs ran over ssh on m3's or biscuit's own gh login (w1869, after the job that deleted w1788's three branches
failed on "no git here"). The VM still has no git: its network reaches only Anthropic's API and the tailnet.

It does what the worker's jobs were measured to need (the portal's journal of 2026-12-25 and 26, and transcripts back to
November), which was almost only reads:

- **`read`**: one REST GET. `repos/Final-Factory/<repo>/…` (contents, git refs and trees, branches, commits, compare, pulls,
  issues, releases, activity, Actions runs, jobs, a job's log, runners), `orgs/Final-Factory/repos` and `actions/runners`,
  `search/issues`, `search/code` and `search/commits` scoped to the organisation, and `rate_limit`. `as: "raw"` gives a file's text and
  `"diff"` a pull request's diff. `jq` cuts the answer, `match` keeps the lines that hold a text, and an answer over 20,000
  characters comes in pages; the next page (`offset`) comes from the portal's memory for 10 minutes and costs no call.
  A jq filter with `env` in it is refused, since gh's jq can read the environment that holds the token. Answers pass
  through `redactSecrets`.
- **`delete_branch`**: one feature branch the job names. It reads the branch's commit first, stops if `expect_sha` says another,
  deletes, and answers the commit, so the report says how to restore it. Refused: the protected and release branches of
  `server/protectedBranches.ts` (the same list as the sandbox workers'), a tag or another ref, any branch in a read-only
  diagnosis job, and a branch of FF Factory's own repository when someone the job is for has no portal grant
  ([github-authority.md](github-authority.md)). Each delete is a line in the portal's journal: `ops-worker: deleted the branch …`.
- **Whose token**: every answer and every error from GitHub ends with `[asked GitHub on <name> …<last four> (<owner>'s)]`, or
  the GitHub App or the portal's own login where that made the call; the journal's delete line names it too. Never the token.
- **Not here**: a merge, a pull request change, a push and a clone are a sandbox worker's; the worker says in its report what
  is needed. A sandbox worker also deletes its own feature branches (w6815). A CI runner's registration token is a secret, so
  runners are set up by `ops_worker runner_adopt`. Deleting a protected branch is a person's own act on GitHub.

The guard refuses `gh`, `git` and `git-lfs` in the VM, and `gh` in the command it sends a machine over ssh, with the tool's name
in the refusal (`OPS_GITHUB_ROUTE`). `gh auth status` and `gh --version` still pass over ssh, to see how a machine is set up.
It reads the plain forms, not the text of a script file it runs there. The worker signs no computer out of gh.

Where it is said: the brief (`opsBrief`), the refusal, and the `ops_worker` and `ops_github` descriptions. Tests:
`server/opsGithub.test.ts`, `server/opsWorker.test.ts` (w1869, w11641).

## A new machine

**The short way since w1592: a join code, and no job for this worker.** lothsahn: "I can connect to tailscale and then it
should contact the portal to set itself up with an installer." An owner clicks **Add a machine** in the dashboard, which
gives the code and a Windows installer that carries it (`ff-factory-join.cmd`, to double-click at the PC), or asks their
orchestrator or the dispatcher for a code ("add desktop-coosego with a join code": `add_machine` `join_code`, owners only,
in their own words); a person at the PC, connected to Tailscale, double-clicks the installer, or opens
`https://<the portal>/join`, or runs `irm https://<the portal>/join/windows.ps1 | iex` (a Mac or Linux PC:
`bash -c "$(curl -fsSL https://<the portal>/join/unix.sh)"`) and types the code. The bootstrap installs the missing tools,
enrolls the PC (the portal answers its credential once, into a private file on the PC), runs the installer below with the
right answers and `-NoSsh` / `--no-ssh`, and deletes the file. The code works once, for an hour, and only from the tailnet
device it was made for. Nothing is left for the tailnet: no tag, no grant, no OpenSSH Server (w1596), since the portal
updates, restarts and unloads the PC over its daemon's own link ([worker-install.md](worker-install.md#updates-over-the-daemons-link-w1596)).
Everything, with the decisions and what each rests on: [worker-install.md](worker-install.md#adding-a-machine-with-a-join-code-w1592).
After the join, `machine_update` goes over that link; this worker has no ssh to such a PC. The route below stays for a machine that cannot run the
bootstrap, and for a person who would rather.

Lothsahn, 2026-10-07 (w676): "Make the op machine worker able to run fff-machine-ssh", then "And any other commands
necessary to install a new worker". The motive: Ben's biscuit setup asked the worker for `fff-machine-ssh --check` and it
answered `command not found`, so it read the key line out of m3's `authorized_keys` instead.

The worker takes a new Mac, Windows PC or Linux PC from nothing to "online; ready". Four steps stay a person's, because
each is a setting, a trust decision or a change on the machine before the portal can reach it:

| Step | Who | How |
|---|---|---|
| 1. The machine's record | a person (Lothsahn or Ben) | asks the dispatcher in their own words, in its chat or a request they file: "add_machine biscuit, worker_install, ssh_host ben-ryding@biscuit". `add_machine` is a user-asked tool (`USER_ASKED_TOOLS`, `server/belts.ts`): it runs only for a person's own words. With `worker_install` it makes the record alone (`MachineManager.addInstallRecord`, `server/machines.ts`): no ssh deploy and no credential. The installer's credential check (`GET /machine/whoami`) and the daemon's link need it, and `fffctl credential issue` refuses a machine without one. The worker never adds it: it has no tool for it, and its `credential issue` says to ask |
| 2. The tailnet | a person | the machine in the tailnet policy's `tcp:22` grant for `tag:fff-portal`, and its key expiry off ([RUNBOOK](../deploy/vm/RUNBOOK.md) section 1, "Adding a machine") |
| 3. sshd and the portal's key on the machine | a person, on the machine | sshd on (Linux: `sudo apt install openssh-server`; Mac: Remote Login; Windows: OpenSSH Server). The line `fff-machine-ssh --key` prints goes into the ssh user's `~/.ssh/authorized_keys` (a Windows administrator: `C:\ProgramData\ssh\administrators_authorized_keys`). The worker can print the line and pass it on; it cannot put it there, because it cannot reach the machine yet |
| 4. The host key's fingerprint | a person, on the machine | `ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub` (Windows: `C:\ProgramData\ssh\ssh_host_ed25519_key.pub`), sent to the worker with the job. It is what makes the pin trustworthy: the worker pins only a key that the machine itself shows to the person and the tailnet shows to the VM |

The person's go reaches the worker the usual way: their own orchestrator sends the job (`ops_worker send`, in a turn the
person started), with the machine id, its ssh target, its fingerprint and the install's answers (root, sandboxes, agents,
editors). Then the worker, in its shell:

1. `list_machines`: the record is there (status "Setting up", "waiting for its worker installer"). If not, it stops and
   asks for step 1.
2. `fff-machine-ssh --pin ben-ryding@biscuit SHA256:...`: pins the host key and writes the alias `biscuit`. Refused,
   with nothing written, when the key the machine shows over the tailnet is not that fingerprint, when it does not answer
   on port 22, or when anything already pins that host (`machines.ssh`, an earlier pin, or a worker installer's
   registration in `known_hosts2`). A refusal goes back to the person: it never pins what it read from the network
   itself. A machine already in `machines.ssh` (biscuit since PR #225) needs no pin: `fff-machine-ssh --check` shows it.
3. `ssh ben-ryding@biscuit whoami`: the portal gets in. "Permission denied" means step 3 is missing:
   `fff-machine-ssh --check` prints the line again.
4. The machine's prerequisites, over ssh ([worker-install.md](worker-install.md), "Install" and "Linux"): node 22.6+, git
   2.48+, git-lfs, Claude Code logged in, Unity. Installing a missing one there is the machine's business (`sudo` there
   may need a person).
5. `fffctl credential issue biscuit --to ben-ryding@biscuit`: the credential goes from the VM straight into
   `~/.ff-factory/machine-credential-biscuit` on the machine; the worker sees only that path and its last four
   characters.
6. The installer, over ssh, with every answer as an option (ssh has no terminal for its questions): on a Mac or Linux PC
   `ssh ben-ryding@biscuit 'bash -c "$(curl -fsSL https://raw.githubusercontent.com/Final-Factory/ff-factory/main/scripts/worker/install.sh)" -- --root ~/ffw --portal-url <the portal URL> --max-sandboxes 3 --max-agents-per-sandbox 2 --max-unity 2 --credential-file ~/.ff-factory/machine-credential-biscuit'`,
   on Windows `install.ps1` with `-Root -PortalUrl -MaxSandboxes -MaxAgentsPerSandbox -MaxUnity -CredentialFile`. It
   registers the machine's host keys with the portal itself (`known_hosts2`) and waits until the portal sees the daemon
   online. A long one: `wake_me` and check back.
7. Delete the credential file on the machine (the job's own file): `ssh ben-ryding@biscuit 'rm ~/.ff-factory/machine-credential-biscuit'`.
8. `list_machines`: online and ready, its root and platform filled in; `fff-machine-ssh --check` shows the machine's
   line with `ssh: ok`. Its report ends with what each step answered.

What the worker may not do with these tools: pin a key it did not get from a person who read it on the machine, change
or remove a pin (a reinstalled machine's new key is a person's: `machines.ssh` and a deploy), run `--fix` or `--data`,
add or remove a machine record, issue a credential for a machine that is not being (re)installed, or change any setting.

## API keys for a member login (w1415)

Ben, 2026-10-16, approving w1415 ("yes ... do this") after the worker could not do w1021's last step: w1021's live `/mcp`
check needed a throwaway member login and an API key bound to it, in a 0600 file on the m3. The VM has no node for the
worker, `/srv/fff` is the portal's alone, and `fffctl credential issue` only makes machine credentials.

```bash
fffctl apikey issue <key name> --user <login id> [--create-member [--display-name <text>]] --machine <ssh target> --path <file>
fffctl apikey list                     # the member logins' keys: name, login, when made (never a value)
fffctl apikey revoke <key name>        # a member login's key; the login stays
```

- `issue` runs like `credential issue`: as root, `fff-ops-priv` checks the words, checks that the machine answers ssh, then
  `fffctl apikey issue ... --out FILE` runs the current release's `server/memberKeyCli.ts` **as the portal's account**
  (`users.json` and `api-keys.json` stay `fff`'s) into a 0700 folder of its own; the key goes over the portal's ssh into
  `<file>.tmp` on the machine under `umask 077`, `chmod 600`, then `mv` to `<file>` (Windows: written into the file under
  the profile folder, whose ACL is the user's). The folder in the VM is removed when the command ends. A key that could not
  be written there is revoked again.
- `--path`: relative to the home folder there (`.ff-factory/w1021-m3.key`), or absolute (`/...`, Windows `C:/...`); plain
  characters, no `..`. A quoted `'~/...'` means the same as a relative path. Unquoted, the worker's own shell turns `~` into
  `/srv/fff-ops/home`: that is refused with the fix.
- `--create-member` makes the login when it is missing: role member, a random 32-byte password that is never shown or
  kept in clear (only its scrypt hash in `users.json`). The key is what the login is for. `--display-name` names a new
  login (default its id).
- The key is printed nowhere: not by `memberKeyCli.ts` (its last four characters only), not by `fff-ops-priv`, not in ssh's
  command line (it goes on stdin). `redactSecrets` and `fff-ops-priv`'s `redact` also hide the `ffsb_...` shape, so a key
  that reaches a transcript or a log anyway shows only `ffsb_[redacted …abcd]`. Never `cat` the file: pass its path.
- Refused (`server/memberKeys.ts`, and the login part first in `fff-ops-priv`): an owner login (a login with no role reads
  as owner), `ben` and `lothsahn` in any case whatever their role, a login id that differs from an existing one only in case,
  a missing login without `--create-member`, a key name that the owner's key, a scoped key (`nightly`, `ffbox`) or another
  login's key holds, an existing `--out` file, any option not listed (there is no `--role`). `revoke` refuses the same keys.
  Those stay a person's: `node server/apikey.ts` in the release.
- Re-issuing a name for the same login replaces its key (a rerun after a failed write). Removing the login itself, with
  its keys: `fffctl user delete` below.

## Deleting a member login (w1864)

lothsahn, 2026-10-23, w1864: "the portal has no way to remove a login. Add one, then use it to delete the throwaway member
login `w1021-test`".

```bash
fffctl user list                               # the logins: id, role, display name (never a hash)
fffctl user delete w1021-test --by lothsahn    # --by: the person whose job this is (ben or lothsahn)
```

- `fff-ops-priv` passes `user delete ID --by ben|lothsahn` and adds `--members-only`; it refuses `ben` and `lothsahn` as the
  ID and any other word. `fffctl user delete` (`server/userCli.ts`, as the portal's account) drops a request into
  `data/login-delete/` and waits up to 30 s for the running portal's answer; a portal that does not answer leaves nothing
  deleted (the request is taken back). The portal does the delete itself (`server/loginDelete.ts`), because it holds the
  login's sessions, settings and orchestrator in memory.
- In one step: the login (`users.json`), its API keys, its sessions, its known browsers (`signed-in-browsers.json`), a link that waits, its device-approval records (`devices.json`, w10:
  pending, approved and denied, so no deleted member's request stays in the owners' bar), its pool entry (w1717) and its own `heartbeat` and
  `dismissedEvents` settings, its push subscriptions, its own orchestrator (the session, its process stopped) and that
  orchestrator's memory folder (moved to the memory trash, kept 30 days). Everything is checked first.
- Refused, nothing touched: a missing login (or one that differs only in case), the login it is run as or for (`--by`), the
  last owner, an owner login in this form (`--members-only`), and a login another person's pool setting names (set that
  to Portal pool first: the delete changes no other login).
- It prints what went: key names and counts, never a key or a password (only their hashes were ever kept). A person runs
  `sudo fffctl user delete ID --by LOGIN` for any login but the last owner and their own.
- The portal's admin (w8913, [multi-project.md](multi-project.md) §3.2): `fffctl user admin ben --by ben` makes Ben's login
  the admin, who sees Settings > People and grants every project ("this is my portal, Ben"). `fff-ops-priv` passes only
  that form; any other login and `--off` are a person's (`sudo fffctl user admin ID --by LOGIN [--off]`). It writes
  `users.json` as the portal's account, and the running portal reads it on the next request: no restart. The last admin
  is never taken off.

## The page's actions: the person's orchestrator first (w8928)

What the portal's page does (adding a login, a set-password link, a project's grants, a machine assigned to a project,
vault lending, device decisions) a person's own orchestrator does itself with `portal_action`, as its person, through
the page's own route (docs/orchestrators.md "Doing what the page does"). It needs no ops job. The ops worker's `fffctl`
commands stay for what the page cannot do: the VM, root, the portal's own files, and the times the portal does not
answer (`fffctl user delete`, `user admin`, `user link`, `project add-remote`, each with `--by` and the person's words).
An ops brief that is only a click on the page goes back to the person's orchestrator as a `portal_action`.

## Windows machines: PowerShell over ssh and a wedged WSL (w6010)

Learned on BEAST, 2026-11-26:

- `ssh beast 'powershell -NoProfile -Command -' < script.ps1` silently drops a block that spans lines (an `if (...) {`
  over several lines never runs, and nothing says so). For a script with blocks, scp it into a scratch folder under the
  worker root (`F:\ffw\...`), run it with `powershell -NoProfile -ExecutionPolicy Bypass -File <path>`, and delete it
  after.
- When `wslservice.exe` leaks handles (BEAST had 162k after 12 days, fed by a Codex app that runs `wsl.exe` every
  30-50 s), `wsl -l -v` and `wsl --shutdown` both hang. Run every `wsl.exe` call through `Start-Process -PassThru` and
  `WaitForExit(<ms>)`, and kill only that call when it times out. `Restart-Service WSLService -Force` hangs in
  StopPending as well; `Stop-Process -Id <the wslservice pid> -Force` works, and the service starts again by itself
  within seconds (handles back to a few hundred).
- A script started with `&` over ssh is blocked on a Windows machine with a restrictive execution policy
  (LothDesktop; w6797). Run it as `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <script>`, the way the
  ffsb-helper tasks themselves run.
- Restarting the service does not give back the kernel's paged pool (it stayed at about 19 GB): only a reboot does, and
  that is a person's call.
- The WSL distros and their disk folders, without `wsl.exe`: `HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss`
  (each key's `DistributionName` and `BasePath`).

## A multi-step job on a machine: check each step (w6797)

Check that each install or change step worked before the next one, for example by reading a scheduled task's arguments
back after registering it. On LothDesktop's forced test of the nightly dedup self-repair (w6597) an install failed
unnoticed and the next step ran the repair in the wrong mode. It did no harm, but it could have. Report each check's
result with the step.

## C: on every machine: read always, never write (w7015)

lothsahn, 2026-11-29: "Please change my never touch C to allow ops workers to always read. The C drive. Ops workers are special and should be able to see what's going on and not be blocked that way. This is just for reads." The never-touch-C: rule
(w896, w1755, [self-recovery.md](self-recovery.md#windows-the-install-drive-only-w1755)) binds the sandbox workers. The ops
worker may always read C: on every machine over ssh, LothDesktop included: listings, logs, config files, scheduled tasks.
It never writes, modifies or deletes there (no delete, move, rename, copy into it, registry or task change); what the
worker installer itself does there is unchanged. The dispatcher sends a C: read to the requesting person's orchestrator,
who hands it to the ops worker (`ops_worker`); it does not decline one as "never touch C:" (it did, for w7011). Its brief
says the same (`server/opsWorker.ts`).

**Reading to diagnose needs no approval (w7289).** lothsahn, 2026-11-30: "The ops workers should be able to read the c: to
diagnose problems without approval. Please make that change to the rules and harness. The workers should not." A new ops job
otherwise opens only in a turn its person started (w1133); a read-only diagnosis opens in any turn. `ops_worker send` with
`diagnose: true` opens one in any turn of Lothsahn's or Ben's own orchestrator, a check-in, a `[dispatch]`, a relayed worker
report or a timer included, with no card, no "may the ops worker read" question and no person's words. The harness heads
that job's text, and every message to it until the person's own follow-up, with `opsDiagnoseHeader`: read
anything on any machine (C: on Windows included: listings, logs, event logs, minidumps, crash and reliability records,
config, scheduled tasks, services, the registry), change nothing (no write, copy into, move, rename or delete; no registry,
task, service, power or setting change; no install, update, restart, kill, reboot or deploy), and run scripts inline
(`powershell -NoProfile -Command -` on stdin over ssh), never as a script file put on C:. A change the diagnosis finds is
reported and waits for a job the person asks for; a follow-up in the person's own turn lifts the read-only limit. Since w11622 the limit is enforced, not only said:
[Read-only diagnosis jobs](#read-only-diagnosis-jobs). Deploys,
restarts and machine updates keep their own gates. The sandbox workers' C: rules, the worker fences and the read log are
unchanged.

## Read-only diagnosis jobs

Until w11622 a `diagnose: true` job was read-only by its header's words alone: `checkOpsShell` checked what ran on the
portal VM and skipped everything after `ssh`. On 2026-12-26 a diagnosis sent beast a script on stdin with
`function rd($p) { ... }`, a helper meant to read a log. In PowerShell an alias wins over a function, `rd` is an alias of
`Remove-Item`, and 32 files of the daemon's folder were deleted. Now two layers stand between such a job and a machine,
and each stops that script on its own.

**1. The text is checked before the machine is asked** (`server/opsReadOnly.ts`). The command and the script on its stdin
are read as what they are (PowerShell, cmd, `sh`/`bash`/`zsh`, Python, Node; `-Command`, `-EncodedCommand`, `-c`, `-e` and
nested shells are opened). A delete, write, move, setting change, service or process change, install or restart is refused,
and so is a PowerShell function named like an alias. The refusal names the line, says what it does and gives the read-only
way. Nothing of the script has run.

**2. The machine's own system refuses the write** (`server/opsReadOnlyRun.ts`), for what a text check cannot see: a script
file already on the machine, a path built at run time, a program's side effect. It changes no setting of the machine and
leaves nothing on it.

| | the limit | what it does not cover |
|---|---|---|
| Windows | the PowerShell that runs the command lowers its own token to low integrity, which every child inherits; its changing cmdlets are replaced by functions that refuse | folders labelled low integrity; stopping a service when the ssh login is an administrator (the text check refuses it) |
| macOS | `sandbox-exec` with every file write denied | `ps`, `top`, `log` and `launchctl` run outside it, or they do not run at all; the text check refuses `launchctl`'s changing forms |
| Linux | `bwrap --ro-bind / /`, when bubblewrap is installed and may make a namespace | without it only the text check applies, and stderr says so; killing a process or asking a daemon over its socket |
| `scp`, `sftp` | the machine's `sftp-server -R` (read-only); a legacy `scp -t` is refused | |

At low integrity Windows hides other accounts' processes without an error (2 of 152 seen, CI run 52023815064), so a
command that lists processes or firewall rules, or compiles C# with `Add-Type`, runs without the lowered token: the text
check and the refusing functions still apply, and stderr says which part was left out. A script file on the machine that
lists processes comes back short; send its text on stdin instead. `sudo` does not work inside the macOS and Linux limits.

**What is not refused, but written down.** A pattern the check cannot judge (a script file it cannot see, a command
held in a variable) runs inside the limit and leaves a journal line: `journalctl -t fff-ops-ssh | grep 'read-only'` shows
every `REFUSED` and every `not judged`.

**How the job reaches the wrapper.** Before every command of the worker the portal writes `data/ops-readonly.json` (is this
job read-only, and each machine's system); `fff-ops-ssh`, which every `ssh`, `scp` and `sftp` of the worker goes
through, reads it. A file it cannot read, or a check that cannot start, runs nothing. When the disk takes no change, so that the
file can be neither written nor removed, a job still runs if the file that is there allows no more than its own would (w11656):
an ordinary job when that file says `readOnly` false and names no plan, a read-only one when it says `readOnly` true
for the same machines and names no plan. Any other job then runs nothing. In a read-only job the VM's own changing commands
(`fffctl restart`, `fffctl conf set`, `fff-machine-ssh --pin`) are refused too. The changing forms of `fffctl migrate-h4`
(`apply`, `rollback`, `restore-reports`, `copy-files`, `undo-copy-files`, `restore-chats`, `undo-restore-chats`) are refused by
`fff-ops-priv` itself, as root, however the command is wrapped (w11656), and so when the file cannot be read as one record that
says `readOnly` false. The person's own follow-up lifts the read-only limit for that job.
A timer or a `wake_me` set in the job keeps the limit when it fires, whatever job is open then
([Polls and waits](#polls-and-waits-timers-w1106), w11657).

`fffctl migrate-h4 free-originals --apply` deletes files, so `fff-ops-priv` refuses it in every job but one whose message from
lothsahn's orchestrator, in a turn of lothsahn's own, names that plan (`freePlans` in the same file, empty in a
read-only turn). The whole command, `free-originals --apply --plan <id>`, stands on one line of the message. The message is
judged whole: one that says anywhere not, no, never, don't (or dont), stop, wait, hold, until, later or the like gives no
plan, so the go is sent in a message of its own. A later message to the same job that says such a word takes every plan back,
whoever's turn it is, and whatever it was about: the go is then sent again (w11656). An option such as `--no-wait` is no such word.

**The switch.** `opsReadOnlyGuard` in the portal's `config.json`: `on` (the default) or `off`, for an owner, applied without
a restart. `off` leaves the header's words, as before.

**Two habits the brief asks for as well**: name a PowerShell helper Verb-Noun (`Read-Log`), never like an alias (`rd`, `rm`,
`del`, `ri`, `sc`, `mv`, `cp`, `ps`, `h`, `r`...); and run a new script on one file before a folder.

## How it runs

```mermaid
flowchart LR
  O["Lothsahn's or Ben's orchestrator<br/>ops_worker"] --> S["portal (fff)<br/>OpsWorker, opsSpawner"]
  S -- "header + stream-json<br/>/run/fff-ops/claude.sock (0600 fff)" --> U["fff-ops@.service<br/>one connection at most"]
  U --> L["fff-ops-launch<br/>as fff-ops"] --> C["Claude Code or agy<br/>cwd /srv/fff-ops/scratch"]
  C -- "ssh (sudo -u fff)" --> W1["fff-ops-ssh<br/>fixed options, pinned keys"] --> M["beast, lothdesktop, m3, m5"]
  C -- "scp, sftp (as fff-ops)" --> W3["fff-ops-scp-ssh<br/>scp's own options only"] -- "sudo -u fff, --sftp" --> W1
  C -- "fffctl (sudo)" --> W2["fff-ops-priv<br/>status, units, logs, credential issue"]
```

The portal service runs with `NoNewPrivileges` and holds every secret, so the worker cannot be an ordinary child
process of the portal: it would get the portal's account and everything that account reads. Instead:

1. `ops_worker send` goes through `OpsWorker.send` (`server/opsWorker.ts`), which checks who is calling. It then
   starts the session `ops-worker` (kind `ops`). Its options set `spawnClaudeCodeProcess` to `opsSpawner`.
2. `opsSpawner` connects to `/run/fff-ops/claude.sock`. The socket belongs to `fff-ops.socket`: it is mode 0600 and
   owned by `fff`, so only the portal can connect. `Accept=yes` with `MaxConnections=1` means one process at a time.
   The socket unit orders and requires no service (w698): a socket after a service is an ordering cycle at boot, and systemd
   then drops the socket's start job, which left the door dead after the 2026-10-08 nightly restart. The scratch file
   system is `fff-ops@.service`'s `Requires=`, and `fff-health` restarts the socket if it is ever found stopped.
   The spawner sends one header line: the CLI's arguments, Claude Code's own environment variables and the credential.
3. systemd starts `fff-ops@.service` for the connection, as `fff-ops`, inside the unit's sandbox. `fff-ops-launch`
   reads the header and builds the environment from nothing. It passes the Claude credential on file descriptor 3
   (`CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`), so the credential is in no environment a command could print. Then it
   answers `OK` and execs Claude Code. Claude Code's stdin and stdout are the socket. If something is wrong (another
   SDK version, no credential), the launcher answers `ERR <why>` instead, and the transcript shows that reason.
4. The binary is `/usr/local/lib/fff/ops/claude`, the same Claude Code as the Agent SDK the portal runs.
   `fff-ops-sync` copies it there (as root) at every portal start, because `fff-ops` cannot enter `/srv/fff`. The
   launcher refuses to run it when the header's SDK version differs.
5. **One process at a time, in turn (w638).** While a connection is open, systemd drops any other the moment it
   arrives, without a word ("Too many incoming connections (1), dropping connection." in the VM's journal). A stop
   (`fresh: true`, `ops_worker stop`, the idle stop, the portal's) sends Claude Code the SDK's own interrupt and ends
   its input, so it ends its turn and exits; the spawner keeps the socket until then. The next process waits for that
   close, then connects, and tries again every 250 ms while systemd still drops it (it frees the connection a moment
   after the process exits), for up to 60 s (`OPS_SLOT`). Before this, a fresh job connected while the old process was
   still exiting, systemd dropped it, and the job failed with "Claude Code process exited with code 1" (twice on
   2026-10-07). `deploy/vm/test/fff-ops-socket.test.sh` checks it under real systemd in CI.

### On Claude Code or on the Antigravity CLI (w11734)

lothsahn, 2026-12-27: "Please file something so that the ops worker can run on either without bypassing the ops sandbox",
and "The portal should be able to use either ai harness interchangeably". Both run through the same socket, unit, account,
scratch disk, network allowlist, sudo rights and `ops-bin` wrappers, and the same `opsGuard` judges every tool call
(denied commands, `FFFCTL_FORMS`, the read-only gate of `diagnose`), with the same MCP tools. The unit did not change.

**Which one a job gets** (`Agents.opsRun`, `server/agents.ts`), at each process start, from the person whose orchestrator
gave the job:

1. Their Workers model list's pick, then its other entries, each only if their Account pool can run it. On Auto, a Claude
   pick means `OPS_LIMITS.model`, and config `agentProvider` (`ops`, or one value for all) puts its runtime first.
2. Then the other runtime: a pool with only Claude tokens runs Claude, one with only Google sign-ins runs Gemini.
   `orchestrator.gemini: "off"` leaves out this step for Gemini.
3. An open job stays on its runtime while that can run. When it cannot, the job goes on in the other one, which is told
   that the earlier conversation is gone and what the last result was.
4. After agy fails, jobs go to Claude for a while (`AGY_FALLBACK_MS`), unless Claude cannot run either.
5. Nothing can run: the start fails and says why for both.

**How agy runs in the sandbox:**

- **Never outside it.** `opsSpawner` is marked (`markOpsSpawner`) and carries the only way to start agy for this worker.
  `agyQuery` refuses a marked spawner without one, and never starts agy as the portal's account for it.
- **The binary** is `/usr/local/lib/fff/ops/agy`, root's, at the version and SHA-256 of `PINNED_AGY`
  (`server/uvGhPin.ts`). `fff-ops-agy` installs it in the guest's `install.sh`, so each `fffctl update` brings it. If the
  download fails the update goes on, and while `agy.version` is not the pinned one the portal uses Claude only.
- **The Google sign-in never enters the sandbox.** agy gets a sign-in file of placeholders and a proxy on 127.0.0.1
  (`server/opsAgyProxy.ts`), which lives in the portal for one process, has a key of its own and puts the real token in
  on the way out. It serves only the hosts and requests agy needs (the model API, the token refresh, the account's name)
  and keeps refreshed tokens in the portal. The unit's network allowlist needs no Google address.
- **Every tool asks.** The launcher writes agy's settings afresh with an ask rule for each kind of tool, and removes any
  hooks, MCP servers and rules an earlier job left. The proxy takes every tool out of the model's requests except
  `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task` and the MCP tools. A call to another tool, or one
  that ran without asking, ends the process.
- **MCP tools** reach the portal through `fff-ops-mcp-relay`, a small stdio relay with a one-time key.

## What it may do, and what enforces it

| It may | Enforced by |
|---|---|
| ssh to the enrolled machines with the portal's key | `sudoers.d/fff-ops` lets it run `fff-ops-ssh` as `fff`, and nothing else as `fff`. That wrapper takes a machine (`m5`, `user@host`) and never an ssh option: `-o ProxyCommand` or `-F` would run a command as `fff`. Its options are fixed: `StrictHostKeyChecking=yes` (only host keys pinned in `known_hosts` or `known_hosts2`), no agent, X11 or port forwarding, no `LocalCommand`, no proxy, no shared connection, `BatchMode`. The tailnet policy lets the portal's tag reach only the machines (beast, lothdesktop, m3, m5, biscuit) on port 22 (RUNBOOK section 1) |
| run the worker installer on a machine (an update, a sandbox count, a reinstall: [Updating and re-running a machine's installer](#updating-and-re-running-a-machines-installer-w855)) | ssh, above. The installer runs on the machine, with the machine's disk and network. A setting change opens a job only from a turn its person started, or with `ops_worker machine_update` for one of that person's own open requests (the server writes the command) |
| copy files to and from the machines with scp and sftp (w612) | `/usr/bin/scp` and `/usr/bin/sftp` run as `fff-ops` (its PATH's `scp` and `sftp` add `-S fff-ops-scp-ssh`), so the local side of a copy is only what `fff-ops` may read and write: its scratch, never `/srv/fff` or the vault key. `fff-ops-scp-ssh` takes the arguments scp and sftp give their ssh, lets through only their own fixed safe settings (no `-o ProxyCommand`, `-F`, `-i`, `-J`, `-S`, port 22 only) and hands the machine alone to `fff-ops-ssh --sftp TARGET`, the machine's sftp subsystem (or, for `scp -O`, scp's own `scp -t`/`scp -f` command). The machine side is the same ssh as above: the portal's key, pinned host keys, the same network. The guard refuses scp's ssh options and the portal's files as a source or destination, with a reason |
| read the portal's state | `fff-ops-priv` (`status`, `state`, `config [--check]`, `units [--check]`, `logs N` redacted, `machine-ssh --check`, `credential list`) and the read-only tools `list_machines`, `list_sandboxes`, `system_status` and `portal_logs` |
| read a project cell's journal and which account each of its live agents runs on (w11695) | `portal_logs` sources `cell` and `cell_agents`, which refuse every session but this one and a hub owner's own orchestrator (`mayReadCells`, `server/cellAgents.ts`); redacted, read-only |
| read the vault, machine credentials and the migration's usage (w745) | `fffctl vault list` (the entries: name, kind, env, last four characters, a 12-character fingerprint of the value's hash, grants and the Claude pools' meters), `fffctl vault list --names`, `fffctl vault help`, `fffctl machine-credential list` (the same as `credential list`) and `fffctl migrate --help`. `fff-ops-priv` passes exactly these forms. Never a value: `vault list` shows what `show` in `server/vaultCli.ts` shows anyone who runs it, and there is no `vault get`. Every other vault form (`init`, `export-key`, `add`, `add-claude`, `put`, `rotate`, `grant`, `remove`, `rename`, `new-key`, and `export`, the one that prints a value, root to root for the FFBox host's nightly copy: docs/vault.md section 12), `machine-credential issue` and `revoke`, and every `migrate` mode stay a person's |
| see what BEAST's move left in `/srv/fff/migrate/stage`, and remove it when a person says so (w11650) | `fffctl migrate --leftovers [--all]` compares every file of that folder with both portals (`server/migrateLeftovers.ts`, as root, at idle priority): paths, sizes, dates, counts and record ids, never a file's text; it writes nothing and ends with an ID. `fffctl migrate --remove-leftovers --by ben\|lothsahn --seen ID [--lose N \| --archive N]` compares again and removes that one folder only when the ID is still the same and N is how many files are nowhere else; `--archive N` first keeps those in `/srv/fff/data/archive`, compared file by file. See RUNBOOK.md, "What the cut-over leaves" |
| read the portal's config and check it holds no secret (w1078) | `fffctl config` and `fffctl config --check` (`fff-ops-priv config`, `FFFCTL_FORMS` in `server/opsWorker.ts`; exactly these two forms, anything else is refused with exit 2). `fffctl config` prints config.json as `jq` (`cmd_config`, `deploy/vm/guest/fffctl`): every setting, a value that looks like a secret as "[not shown]", the retired keys left out, so even a config the new release has not started on shows none. `fffctl config --check` (`config_check`) says, by key names and last four characters only, whether config.json and each saved version beside it hold a secret, FFBox's connector hash file (its path, mode and owner, last four characters; missing or not `0600` counts as a failure), and whether the retired Claude token file is gone; it exits 1 while a file holds a secret or the hash file is wrong. Changing a setting is not the worker's: it reports it. The checklist for the w1078 deploy is [accounts.md](accounts.md), "After the w1078 deploy: the check" |
| check that no process of the portal's account reads the vault key or the portal's memory (w5506) | `fffctl fence-check` (`fff-ops-priv fence-check`, `FFFCTL_FORMS` in `server/opsWorker.ts`; no argument, anything else is refused with exit 2). As `fff` and outside the portal's process tree (`cmd_fence_check`, `deploy/vm/guest/fffctl`), it opens the vault key, systemd's credentials folder and the portal's `/proc/<pid>/environ`, `mem` and `fd` and prints `refused` with the kernel's reason or `OPENED`, reading nothing; for each other `fff` process it names the credential variables its environment holds, never their values. Ends `fence: holds`, or `fence: OPEN` and exit 1 when the key, the portal's memory or a Claude token is open. [vault.md](vault.md), "In the VM" |
| read and change the VM's own settings, `/etc/fff/fff.conf`, when a person asks (w1537) | `fffctl conf`, `fffctl conf get KEY` and `fffctl conf set KEY VALUE` (`fff-ops-priv conf`; `FFFCTL_FORMS.conf` in `server/opsWorker.ts`). [fff.conf settings](#fffconf-settings-w1537) below: what it refuses and why, what it prints, and when each setting takes effect |
| check whether the main portal's clone of the game repo may go, and, once Ben or Lothsahn said so on a request, save what is only there, remove it or bring it back (w11649) | `fffctl base-clone check`, `save --plan ID --by ben\|lothsahn`, `remove --plan ID --by ben\|lothsahn`, `restore --by ben\|lothsahn` (`server/baseCloneRemoval.ts`; no path is ever taken). From its unit `fffctl` starts itself again as a transient unit (`systemd-run --wait`): the worker's unit has no way to GitHub and does not see `/home`, where another clone might borrow this one's objects. `check` writes no file. [The main portal without a clone](portal-on-ffbox-host.md#the-main-portal-without-a-clone) |
| see where the VM's disk went (w2267) | `fffctl disk-usage` (`fff-ops-priv disk-usage`, `FFFCTL_FORMS` in `server/opsWorker.ts`; no option, anything else is refused with exit 2). `cmd_disk_usage` (`deploy/vm/guest/fffctl`) runs as root at low CPU and I/O priority and writes nothing: `df -h`; `du -xh --max-depth=3 /srv/fff`, the 30 biggest; each child of `/srv/fff` and of `data/` with its size, files' count and oldest and newest modification dates (does it grow); each release under `app/releases` with its `node_modules` and whether it is current, previous or prepared; `repo.git`; the portal account's `.claude` and its 15 biggest projects; files of 200 MB or more; `/var/log` and `journalctl --disk-usage`; and `auth.log`'s and `syslog`'s lines (with their rotations) counted per day by the program that wrote them, auth.log's PAM sessions by service and its sudo lines by who ran them and the command's path, never a line's text or a command's arguments. Tests: `deploy/vm/test/fff-disk-usage.test.sh` (a fixture tree and logs holding a secret that must not show), `deploy/vm/test/fff-ops.test.sh` |
| count the permission prompts people answered (w1097) | `fffctl approvals [--since YYYY-MM-DD] [--split YYYY-MM-DD]` (`fff-ops-priv approvals`, `FFFCTL_FORMS` in `server/opsWorker.ts`; only those two options, each once, each with a date, anything else is refused with exit 2). `cmd_approvals` (`deploy/vm/guest/fffctl`) runs the current release's `scripts/cleanup-approvals.ts` over the portal's transcripts as the portal's account, so the worker reads no transcript and runs no `node` itself (its guard refuses both). It prints counts only: per day the prompts a person answered and the clean-up ones by kind, then every prompt by kind before and after the split day (UTC): Claude Code's reason when the transcript kept one (from w1097 on), the command's shape before; a reason is shown only as its leading plain words (`reasonWords`), never a command, a path or a value. The before-and-after number for a change meant to drop prompts (w913, w1097). Tests: `scripts/cleanup-approvals.test.ts` (nothing from a transcript is printed), `server/configAccess.test.ts`, `deploy/vm/test/fff-ops.test.sh` |
| read the portal's critical units (w743) | `fffctl units` and `fffctl units --check` (its PATH's `fffctl` is `sudo -n fff-ops-priv`; the worker types no `sudo`, which its guard refuses). Both are `fffctl units` as root and read only: every critical unit's active and enabled state, the watchdog's verdict and its last restarts; `--check` prints `down: unit=state ...` and exits 1 when one is not active and enabled, else prints that every unit is and exits 0. `fff-ops-priv` passes exactly those two forms: `units --fix`, `units --check extra`, any other word and every `fffctl watchdog` form (run, pause, resume, reset) are refused with exit 2, and the unit restarts stay a person's. CI runs the allowed and refused forms against a fake `fffctl` (`deploy/vm/test/fff-ops.test.sh`) |
| see the portal's ssh to the machines and its public key line (w676) | `fff-machine-ssh --check` and `--key` (its PATH's `fff-machine-ssh` is `sudo -n fff-ops-priv machine-ssh`): `fff-ops-priv` runs `/usr/local/lib/fff/fff-machine-ssh` as `fff` with the installed `machines.ssh`. It prints `id_ed25519.pub` and never reads the private key; CI looks for the private key in its output |
| pin a new machine's host key (w676) | `fff-machine-ssh --pin USER@HOST FINGERPRINT`, the same way. As `fff`, it writes the key into the portal account's `~/.ssh/known_hosts` and `~/.ssh/fff-pins.ssh` (0600 `fff`, which `fff-ops` cannot read or write) and the alias into the managed block of `~/.ssh/config`, only when the key HOST shows over the tailnet now is FINGERPRINT and nothing pins HOST yet (`machines.ssh`, an earlier pin, `known_hosts` or `known_hosts2`). `fff-ops-priv` passes only `--check`, `--key` and `--pin` with exactly two words: never `--fix` or `--data` (a file of the worker's would be pinned) |
| issue a machine credential | `fffctl credential issue ID --to TARGET`: as root, it checks that TARGET answers ssh first (an issued credential replaces the machine's old one) and that the portal has a record for ID (w676: `state.json`, read as root), issues to a root-only temp file, pipes it over ssh into `~/.ff-factory/machine-credential-ID` on the machine (Windows: `%USERPROFILE%\.ff-factory\`), and prints only that path and the last four characters. The token never passes through the worker, the transcript or chat |
| mint, list and revoke an API key for a member login (w1415) | `fffctl apikey issue NAME --user ID [--create-member [--display-name TEXT]] --machine TARGET --path FILE`, `fffctl apikey list` and `fffctl apikey revoke NAME` (`fff-ops-priv apikey`; `FFFCTL_FORMS.apikey` in `server/opsWorker.ts`, whose `ops` forms the guard lets through). `fff-ops-priv` refuses `ben` and `lothsahn`, bad names and paths and any other option before anything runs, checks the machine answers ssh, and writes the key only into a 0600 file there; `server/memberKeys.ts` refuses owner logins and keys that act for the owner, have a scope or belong to another login. [API keys for a member login](#api-keys-for-a-member-login-w1415) |
| list the hub's projects and add a portal on an enrolled machine as a project's remote cell (w8913) | `fffctl project list` and `fffctl project add-remote ID --name NAME --url http://HOST:PORT --machine MACHINE --by ben` (`fff-ops-priv project`; `FFFCTL_FORMS.project` in `server/opsWorker.ts`). The running hub adds it as Settings > Projects & People does, sends the machine its cell secret and checks it reaches the cell (exit 1 when not); `fff-ops-priv` takes only `--by ben`, an id, a plain name and an http(s)://HOST[:PORT]. [multi-project.md](multi-project.md) §9.1 |
| list the logins, delete a member login (w1864), make Ben the admin and check what a role reaches (w8913) | `fffctl user list`, `fffctl user delete ID --by ben\|lothsahn`, `fffctl user admin ben --by ben`, `fffctl user probe --projects IDS\|none --by ben\|lothsahn` or `--like LOGIN`, with `--open REFS` after one project's id to open files in it as its page does (w11564; it makes a throwaway login too, so the person's OK each time) (a throwaway member login, holding those projects or the ones LOGIN holds, signs in, is checked and is deleted: [multi-project.md](multi-project.md) §12), each with `--browser NAME` before `--by` to drive the portal as that login in a real browser (w8927: the release's `e2e/probe/NAME.spec.ts`, headless Chromium at a desktop and a phone size; its stills come back as attachment ids for `fetch_attachment`) and `fffctl user add ID --projects IDS [--name NAME] --by ben` (a new member login of those projects, never final-factory, with a random password nobody keeps: its person signs in first from a one-time link) and `fffctl user link ID [--hours N] --by ben` (that one-time set-password link for a member login, open once, 24 hours unless `--hours` says up to 168, replacing any earlier one: it never prints the link (w10947): the link waits for the admin on Settings > Projects & People, "Show the waiting link", who sends it on to its person. The log line names the login, never the token; Settings > Projects & People, "Link", makes the same link) (`fff-ops-priv user`; `FFFCTL_FORMS.user` in `server/opsWorker.ts`, whose `ops` form the guard lets through). `fff-ops-priv` refuses `ben` and `lothsahn`, any other `--by` and any other word, and adds `--members-only`; `server/loginDelete.ts` refuses an owner, the last owner, the `--by` login itself and a login another person's pool names. [Deleting a member login](#deleting-a-member-login-w1864) |
| write notes and scripts | its scratch folder `/srv/fff-ops/scratch` (the guard), on its own file system (the OS) |

| It may not | Enforced by |
|---|---|
| read the portal's data, secrets or keys, or its config except through `fffctl config` (w1078) | Unix permissions: `/srv/fff` is 0700 `fff`, and `/etc/fff/vault.key` is root's. The guard also refuses these paths with a reason, and refuses `/proc/*/environ` |
| roll back the portal; change config.json settings, or the fff.conf settings `fffctl conf` refuses; change the vault, tokens or migrations; backups or shutdown; pause, run or reset the watchdog | `fff-ops-priv` has none of those subcommands (it has `vault`, `machine-credential` and `migrate` only for their read-only forms, above), and sudoers allows nothing else as root. The guard refuses `fffctl rollback` and the like with a reason |
| deploy the portal on its own initiative, or on anyone's word but Lothsahn's or Ben's own | `fff-ops-priv update` runs only with the grant the portal writes into its data folder on `ops_worker deploy`, which the server allows only in the person's own turn. `fff-ops` cannot write that folder (0700 `fff`), so it cannot make a grant. The grant is good for 15 minutes and is removed before the update runs, so it works once |
| restart the portal on its own initiative, or on anyone's word but Lothsahn's or Ben's own (w974) | `fff-ops-priv restart` runs only with the grant the portal writes into its data folder (`ops-restart.grant`, its own file: a deploy grant does not open it, nor it a deploy) on `ops_worker restart`, which the server allows only in the person's own turn. Same rules as the deploy's grant: 15 minutes, once, removed before the restart is asked for, owned by `fff`. It takes no option (`--no-drain` and a drain time are refused) and is refused unless `machines.keepAgentsOnRestart` is on, so it is always the soft restart that leaves the machines' workers running |
| copy the portal's secrets or keys off the VM | scp and sftp run as `fff-ops`, which cannot read `/srv/fff` (0700 `fff`) or `/etc/fff/vault.key` (root's): CI copies each of them and gets "Permission denied". `fff-ops-ssh` runs as `fff` but never sees a local path: it only carries the stream. The guard refuses those paths in an scp or sftp command (relative ones too) |
| git, downloads, package installs, builds, interpreters | The network: the unit allows only loopback, the VM's resolvers, Anthropic's API (`160.79.104.0/23`, `2607:6bc0::/48`, [Anthropic's published inbound ranges](https://platform.claude.com/docs/en/api/ip-addresses)) and the tailnet (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). The disk: everything it can write is on a 2 GiB `noexec` file system. sudo: no `apt`. The guard refuses `git`, `curl`, `wget`, `rsync`, `apt`, `npm`, `pip`, `python`, `node` and the like, so the worker learns why at once. scp and sftp reach only what ssh reaches: the machines whose host keys are pinned, over the tailnet. They add no address to the allowlist and no nft rule: the copy is the same ssh process, as `fff`, inside the same unit |
| print a credential | The launcher keeps the Claude credential out of its environment (fd 3); on agy the real Google sign-in is not in the sandbox at all (w11734). The guard refuses `env`, `printenv`, `export -p` and `/proc/*/environ`. Transcripts and the audit log redact Claude, GitHub, FFBox, machine, Tailscale, API, the portal's own `ffsb_` API keys (w1415) and private keys (`redactSecrets`) |
| be reached by anyone else | `SessionManager.send` refuses a session of kind `ops` unless the message comes through `OpsWorker` (Lothsahn's or Ben's own orchestrator) or is its own `wake_me`. That covers the dispatcher, people's chats (HTTP 403), workers, standing agents, the intake, FFBox, `/mcp` and every harness notice. `ops_worker` is in neither the dispatcher's belt nor `/mcp`'s |
| Steam, spending money, publishing | It has no Steam login, GitHub token or Discord token in the VM, and the network fence blocks those services. On a machine, the prompt and the audit trail are the fence: see the threat notes |

The unit's sandbox (`fff-ops@.service`, written by `deploy/vm/guest/install.sh`):

- `ProtectSystem=strict`, with `ReadWritePaths` limited to its scratch and to `/srv/fff`. `fff-ops` itself cannot
  enter `/srv/fff`. It stays writable only for what sudo runs as root there: issuing a credential writes the portal's
  machine-token file, `fffctl apikey` its `users.json` and `api-keys.json` (w1415), and `fffctl user delete` its
  `data/login-delete/` request (w1864).
- `ProtectHome=tmpfs`.
- A private 64 MB `/tmp`, 16 MB `/var/tmp` and 16 MB `/dev/shm`.
- `IPAddressDeny=any` with the allowlist above.
- `MemoryMax=1536M`, `TasksMax=256`, `CPUWeight=50` (the portal has priority).
- `RuntimeMaxSec=8h`.
- No `NoNewPrivileges` and no setting that implies it, because sudo needs setuid. Its sudo rights are what bounds it.

## The disk cap

Everything `fff-ops` can write is one ext4 file system in `/var/lib/fff-ops/scratch.img`, `OPS_DISK_MB=2048` by
default. It is mounted at `/srv/fff-ops` with `nosuid,nodev,noexec` by `fff-ops-scratch.service`. Its home, Claude
Code's and agy's own files (`/srv/fff-ops/home/.claude` and `.gemini`, the conversations) and its `TMPDIR` are all on it. When it is full,
the worker's writes fail and the VM's own disk is untouched. CI writes 3 GB into it and checks for "No space left on
device".

- Why 2 GiB (a guess with a basis): the copy of all of BEAST's conversations, every agent's, was about 700 MB
  (measured in the migration, RUNBOOK section 4). One worker's conversations and a few scripts fit easily. The VM's
  disk is about 118 GB.
- To resize it, stop the socket and the scratch, then grow the image and the file system:
  `sudo systemctl stop fff-ops.socket fff-ops-scratch.service`,
  `sudo truncate -s 4G /var/lib/fff-ops/scratch.img && sudo e2fsck -f /var/lib/fff-ops/scratch.img && sudo resize2fs /var/lib/fff-ops/scratch.img`,
  set `OPS_DISK_MB=4096` in `/etc/fff/fff.conf`, then `sudo systemctl start fff-ops-scratch.service fff-ops.socket`.

## Model, budget and lifetime

Fixed in `OPS_LIMITS` (`server/opsWorker.ts`), like the worker itself:

| Setting | Value | Basis |
|---|---|---|
| model, effort | `opus`, `medium`; the person's Workers list picks another, Gemini too (w11734, "On Claude Code or on the Antigravity CLI") | sourced: the game repo's CLAUDE.md drops the driver to medium "for purely operational sessions" |
| account | on agy, a Google sign-in of that person's pool; on Claude, **the Claude token pool of the person whose orchestrator gave it the job** (a vault token and nothing else since w1078; before, the VM's subscription token file, or with `claudeAccounts.orchestrator "vault"` (w738) that pool), picked at the start of every job by the pool rules in docs/vault.md section 4. **The pool's caps never hold it** (w1112, lothsahn 2026-10-12: "The ops worker should not hold based on tokens, just like the dispatcher"): not the 5-hour hold (`vault.pool.sessionHoldPercent`), not one at a time, not retired. With a token that passes them it takes the best one, like a worker; with none it runs on the person's token with the most room, the dispatcher's own token (its reserve) last. Only a pool whose every token is used up (at 100%, which Claude refuses) stops it, with "<person>'s Claude token pool is used up, so the orchestration worker cannot start until a token resets ..." and the reset. Before w1112 the caps held it like a worker: on 2026-10-12 at 07:30Z an `ops_worker deploy` was refused with "lothsahn's Claude token pool is held: every token is at a limit (vault-lothsahn-1: 5-hour 92% (>= 80) ...)". A caller with no vault token does not get a worker: it does not start and says why ("<person> has no Claude token in the vault … add one with sudo fffctl vault add-claude <person>"). A new job from the other person's orchestrator starts a fresh process on that person's token. | sourced: the worker works only for the two people's orchestrators. The account must be a token: the VM's claude.ai login belongs to `fff`, which `fff-ops` cannot read, so the launcher refuses with "no Claude credential" |
| spend cap | $25 per process (the SDK's `maxBudgetUsd`, which the CLI enforces) | a guess: a runaway guard. On a vault (subscription) token, the cost is plan usage, and the dollar figure is the SDK's estimate. **No real cap on agy:** a Google plan's turns show US$0, so the turn, idle and process limits are what stops a runaway there |
| idle stop | 1 hour, then the process stops and the conversation stays | sourced: the same hour idle workers get (`IDLE_REAP_MS`), the prompt cache's lifetime |
| turn limit | 2 hours, then FF Factory interrupts the turn | a guess: an install with its waits fits, and longer waits use `wake_me` or a timer |
| process limit | 8 hours (`RuntimeMaxSec`), enforced by systemd | a guess: a backstop if the portal's checks fail |
| a job | 1 hour of follow-ups from the orchestrator's harness turns after a person's own turn opened it (`harnessFollowUpMs`, w5508: lothsahn, "Shorten ops workers follow up to 1 hour only"; audit w5452 finding 8: injected text in a report could steer the worker, which has ssh everywhere, for the whole window), as many as the job needs within it. The person's own `follow_up: true` and timers still work for 12 hours (`jobMs`) | a guess: one evening's reinstall. Follow-ups were never counted, and w627 (lothsahn, 2026-10-07: "an infinite number of messages to each other and the portal worker") keeps it so |
| memory | 1536 MB (`MemoryMax`) | measured basis: an idle claude process used 100-300 MB resident and 450-650 MB committed (BEAST, 2026-10-04, orchestrators.md); agy 1.5.30 peaked at 240-270 MB (2026-12-27). The VM has 4 GiB |

The session record stays for good, with its conversation. Every new job starts a new conversation: the transcript
goes on, with a line marking the new job and whose it is (w738). A follow-up within the job keeps the conversation and the process, and with them the token it started on.

## A new job, a follow-up (w1133)

lothsahn, 2026-10-12: "Every time you call the ops worker with a new request, you should clear its context or use a new session. Same thing with Ben's operator." Until then a `send` in a turn the person started continued the last conversation for 12 hours unless the caller remembered `fresh: true`, so a reinstall of one machine carried the context of the last three jobs. The default is now the other way round, for every orchestrator (`OpsWorker.send`, `server/opsWorker.ts`):

| the message | when | what happens |
|---|---|---|
| `send`, `deploy`, `restart`, `machine_update` | in a turn its person started (or, for `machine_update`, any turn: its request is the gate) | **a new job**: the process stops, the conversation is dropped, a new one starts on the person's own token. The result says so |
| `send` with `follow_up: true` | within the caller's own open job (12 hours) | **a follow-up**: same conversation, same process, same token; its `work_ids` are added to the job |
| `send` with `follow_up: true` | no job, the job ended, or the open job is the other person's | refused: there is nothing of theirs to continue. Send it again in full as a new job |
| `send` from a check-in, a timer or a relayed `[ops worker]` report | within the caller's open job | **a follow-up**, with no flag (these turns cannot open a job) |
| a timer firing (w1106) | within its person's open job, else not | a follow-up, else a new job on a fresh conversation, as before; one set in a read-only job only reads in both (w11657) |
| a new job (any of the first four) | the worker is mid-turn on the open job | refused as busy: wait for its `[ops worker]` report, `follow_up`, `interrupt`, or (`send` only) `fresh: true` |
| `fresh: true` | any `send` in the person's turn | a new job that also cuts off a turn the worker is still in. Rarely needed now |

Why this rule and not a smarter one (lothsahn's orchestrator proposed deciding by `work_ids` or text; checked against the code):

- **The harness cannot tell a follow-up from a new job by reading the text or `work_ids`.** A second send for the same request is often a new job ("now reinstall m3"), and an unrelated one can mention the same request. The orchestrator knows which it means; the harness makes the cheap, safe case the default. A forgotten flag then costs a worker that has to be told again in full; the old default cost a worker acting on another job's context, or on another job's facts about a machine.
- **A follow-up is already something the harness knows about**: its own turns (check-ins, timers, reports) can never open a job (w627), so they stay follow-ups by position, with no flag. Only a send in the person's own turn is ambiguous, and `follow_up` settles it.
- **Two orchestrators never share context.** The job belongs to one person (`OpsJob.by`); another person's send is always a new job on their token, `follow_up` from the other person is refused, and while the worker is mid-turn on a job it refuses the other person's job as before.
- **A new job never cuts a running turn off by accident.** Before this change `fresh: true` stopped the process even mid-turn, and `machine_update` always passed it, so a second `machine_update` ended the first machine's install half way. A plain new job (including `deploy`, `restart` and `machine_update`) now refuses while the worker is mid-turn on the open job; `fresh: true` on `send` remains the explicit cut-off. Several machines are therefore updated one after another, each when the last one's report has come.
- **A job that only expired mid-turn** (12 hours, the turn still running: a 2-hour turn limit makes this a corner) is not cut off, as before: the new job joins that process, which is the same person's token.

The orchestrator prompt (`Agents.personalBrief`, "Every job for the ops worker is a new conversation") and the `ops_worker` tool description say the same, so the text of a `send` is written to stand alone.

## Polls and waits: timers (w1106)

lothsahn, 2026-10-12: "Please make sure polls are done via the timer framework and don't get interrupted by portal
updates." For w1070 (grow LothDesktop's V: once LothDesktop is idle) the worker ran its idle poll as a background Bash
loop (`w1070-wait.sh`, every 18 min). The loop lived in the worker's Claude process, and that process ends at every portal
deploy and restart (it is the portal's socket connection) and after its 1-hour idle stop. The first deploy (05:33Z)
killed it after one check, and nothing noticed until lothsahn asked.

So **a poll or a wait is a timer, never a background shell loop or a sleep loop that outlives the turn**:

- **Tools.** The worker has the orchestrators' timer tools ([orchestrators.md, "Timers"](orchestrators.md#timers)):
  `set_timer {title, note, schedule, until?, max_fires?, …, work_ids?}`, `list_timers`, `update_timer`, `cancel_timer`.
  The same `server/timers.ts`, the same `data/timers.json`, owner `ops-worker`; the same caps (20 active, every 5 minutes
  at least, 96 messages a day).
- **They survive.** The timers are the portal's, not the worker's process's. A deploy, a restart or the idle stop
  ends the process and leaves the timer. A fire that came due while the portal was down is delivered once at its next
  start, with the missed count, and the next one is set from then: none lost, none doubled. A fire while the worker is
  mid-turn waits for that turn to end; several are coalesced.
- **Authority: the job it was set in.** A timer can be set only within a job, and keeps that job's person and requests
  (`work_ids`: all of the job's by default, or some of them). Each fire comes back as `[timer <id> "<title>"] <note>`, as
  that person's job: within their open job it is a follow-up (its requests are added to the job); otherwise it opens
  their job again with a fresh conversation and process on their token, as every new job does (w738). The ledger rule for
  its requests is added, so the worker can run the check and, when the condition is met, the action that person already
  approved for that request, and its `DONE:` lines close it. It carries nothing more: deploys and restarts still need a
  person's own turn (the grants), and a request that has closed since is named in the message, not carried. The turn's
  end goes to that person's orchestrator, as a job's always does. Fires of two people's timers never share a message.
- **A read-only job's timer stays read-only (w11657).** A timer set in a [read-only diagnosis job](#read-only-diagnosis-jobs)
  keeps that limit in its record (`readOnly`), and its fires never share a message with a full-rights timer's. A fire that
  opens the job again opens it read-only, with the header. A fire within that person's open full-rights job limits its own
  turn only (`turnReadOnly` in `data/ops-worker.json`): the header says so, and the job has its rights again with its next
  message. The limit stays until that message, not only to the turn's end, because a background command the turn left can
  wake the worker with no message; a harness follow-up that joins the running turn does not lift it, the person's own does.
  A timer such a turn sets is read-only too, and it may not reword a timer that is not. A full-rights timer that fires in
  an open read-only job reads only, as before. Records from before w11657 have no `readOnly` and fire as they did.
  The worker's own `wake_me` had the same gap, since a check-in belongs to no job: one set in a read-only job keeps the
  limit in `data/wakes.json`, limits its turn in whatever job is open then, and waits for a running turn to end instead
  of joining it.
- **The note stands alone**, since a fire may open a fresh conversation: the exact command, the condition, the action on
  it and what to report. When the condition is met and the action done, or the request closes, the worker cancels it.
- **The guard** (`pollProblem` in `server/opsWorker.ts`) refuses a Bash command sent to the background (the tool's
  `run_in_background`, a trailing `&`, `nohup`, `setsid`, `disown`) that loops or sleeps (`while`, `until`, `for`,
  `sleep`, `Start-Sleep`, `timeout /t`, `watch`), itself or in a `.sh`, `.bash` or `.ps1` script of its scratch folder that
  it runs, with the reason and the way (set_timer). A backgrounded installer passes, and so does a loop in the foreground
  within one turn.

### Workers (checked for w1106)

- **`wake_me` survives** a portal restart and a daemon update: pending wakes are kept in `data/wakes.json` and re-armed
  at the portal's start (`Waker.restore`, `server/wake.ts`; called in `Agents.boot`), and one that came due while the
  portal was down fires at once, saying how late. A daemon update does not touch them (they are the portal's).
- **`blocked_on` survives** too: the gate is the request's own (`WorkItem.blocked`, status `blocked`, written to the
  ledger by `Orchestrators.workerBlocked`), and `BlockerWatch.start()` checks again at every portal start.
- **A background shell loop does not.** A worker's Claude process keeps running across a portal restart and a daemon
  update (w605, `keepAgentsOnRestart`), but the reaper stops an idle worker after an hour (`IDLE_REAP_MS`,
  `server/agents.ts`), and a sandbox released for other work ends it too. A loop that finishes or finds its condition
  after the turn has ended does not wake anyone. Workers are told so in their brief ("Plain `sleep` in the shell and the
  Monitor tool do NOT bring you back once your turn ends"), and the ff-agents evidence-gate lesson
  `lessons/a-person-wait-is-declared-not-polled.md`, section "A wait on a machine is a harness timer, never a background
  loop (w1106)", says the same.

### An example

A poll like w1070's (grow LothDesktop's V: once it is idle; done on 2026-10-12 before this change shipped) is set once,
within the job of the person who asked for it, for its request: `set_timer {title: "LothDesktop idle check", schedule:
{every_minutes: 120}, until: <3 days from now>, work_ids: ["w1070"], note: "Run w1070-idlecheck.ps1 on lothdesktop. On
IDLE: run w1070-grow.ps1 under the same rules, verify, report, end with DONE: w1070 and cancel_timer this. Otherwise
report the one line it printed."}`.

## Audit

- **Its transcript**, on the dashboard: a "Orchestration worker" row under the Dispatcher in the sidebar opens it
  read-only. Each Bash call shows with its command and output, as for any agent. The store redacts secrets before
  anything is written or shown (`redactValue`, `server/store.ts`). This change adds machine credentials, Anthropic
  API keys, Tailscale keys, age identities and private-key blocks to the patterns.
- **The portal's journal**: every tool call it makes, `ops-worker: Bash: <command>`, and every refusal,
  `ops-worker: REFUSED ...`, redacted (`fffctl logs`, or `journalctl -u fff-portal`). So are the messages it gets.
- **The VM's journal**: `fff-ops-ssh` logs each ssh (`journalctl -t fff-ops-ssh`), `fff-ops-priv` each fffctl
  (`-t fff-ops-priv`), sudo each elevation, and the launcher each start (`-t fff-ops`).

## Automatic deploys (w1634)

lothsahn, 2026-10-20: "Can we automatically deploy the portal on updates instead of waiting for confirmation?"

**TL;DR:** the portal deploys itself. A new commit on ff-factory's `main` with green CI goes live once `main` has had no
new merge for 15 minutes, or 60 minutes after the first commit the portal does not run, whichever comes first. It uses
the same path as `fffctl update` (build beside the running release, drain, restart, verify, roll back by itself), then the
machines follow as after every verified deploy. Each person whose pull request went out hears of it in one line. Off with
config `autoDeploy.enabled false` (`set_app_config`, anyone; applies within a minute). A deploy by hand (`ops_worker
deploy`, `sudo fffctl update`) still works as before, on Lothsahn's or Ben's own word.

`AutoDeploy` (`server/autoDeploy.ts`, wired in `server/index.ts`) looks once a minute, only on the portal VM
(`systemdSupervised`) and never in a dry run:

1. **What main has.** `gh api repos/<repo>/commits/main` with the portal's GitHub token. The repo is the checkout's
   origin (config `autoDeploy.repo` overrides), the branch `main` (`autoDeploy.branch`). The portal's own commit is
   `appVersion().sha`. The same commit: nothing to do.
2. **The batch.** It waits until `main` has had no new commit for `quietMinutes` (15), or the first commit the portal does
   not run has waited `maxWaitMinutes` (60). *Measured* on ff-factory's own history, the 311 first-parent commits on `main`
   from 2026-10-06 to 10-20 (22 a day): the gap between merges has a median of 21 minutes, a quarter are under 7.5
   minutes (a worker landing a series), and a tenth over 2.7 hours. Replaying those merges:

   | quiet wait, cap | deploys a day | merges per deploy | wait after a merge: median, 90th percentile, longest |
   |---|---|---|---|
   | 5 min, none | 18.5 | 1.20 | 5, 6, 13 min |
   | 10 min, 60 | 15.6 | 1.42 | 10, 18, 32 min |
   | **15 min, 60** | **13.2** | **1.68** | **15, 30, 60 min** |
   | 20 min, 60 | 11.4 | 1.94 | 20, 47, 60 min |
   | 30 min, 90 | 8.8 | 2.53 | 33, 77, 90 min |

   15 minutes joins the merges a worker lands in a row while a fix is usually live a quarter of an hour after its merge;
   at 10 minutes or less most bursts split into separate deploys, and past 20 the wait grows faster than the deploys drop.
   The 60-minute cap keeps a busy afternoon of merges from holding the batch back. A deploy itself takes about a minute
   before the drain (the build: 20 to 60 s on 2026-10-19/20, `fff-update` journal) and seconds to switch. Both numbers are
   config (`autoDeploy.quietMinutes`, `autoDeploy.maxWaitMinutes`) but not `set_app_config` keys: a change is a pull
   request with its reason.
3. **Green CI.** Every GitHub Actions run on the head commit has finished with none failed (a push to `main` runs the
   secret scan and the identity check, [ci.md](ci.md)), and the pull request it merged (`commits/<sha>/pulls`) finished
   green on its head, where the whole suite ran. Still running: it waits. Red: it holds that commit and says so; the next
   merge is looked at afresh. A commit that is no pull request's merge is never deployed by itself.

   **A hold on failed CI reaches the requests it keeps waiting** (w2140: w2116 showed "Blocked on beast's update" for
   over 2.5 hours on 2026-10-25 while the deploy waited on "1 of 4 workflow runs failed (Windows tests: failure)" of
   `5a1909756`, and nobody was told). When the head's own runs failed, `AutoDeploy` records the hold (`held` in
   `auto-deploy.json`: the commit, the failed runs, the pull requests it merged) and on every pass while it holds calls
   `Orchestrators.deployHeld`. Every request Blocked on a deploy (a portal deploy, a machine's update, the machines') then
   leads its live state with "deploy held: master CI failed on <sha> (<workflow>)" (the gate's `held`). Once per held
   commit, the worker of the request whose pull request the commit merged is resumed to fix the failure (with none left,
   the blocked request's own worker, `gateOwner`), and each blocked request's people hear it once. The request stays
   Blocked: only the deploy clears it. A red that is no failed run (a direct push) is not such a hold.
4. **Nothing it would cut off** (`busy` in `server/index.ts`). It waits while any of these hold, and says which:
   - **A coordinator turn is open**: a person's orchestrator, the dispatcher, the ops worker or a standing agent without a
     machine. These are the portal's own processes: a restart stops them and does **not** resume the cut turn. Only
     workers are in `resume.json` (`collectResume`, `server/restart.ts`); a cut-off orchestrator only gets "[app
     restarted] ... that turn was cut off. Pick it up again", and only while `orchestrator.notifyOnWorkerEvents` is on, and
     the ops worker's person is told to message it again. So the existing resume does not cover them, and the automatic
     deploy waits for them twice: before it asks, and in the drain. Its restart request carries `auto: true` (`fff-update`
     passes it on from `update.wanted`), and `Drainer` then also waits for `midTurnCoordinators`, with no drain message to
     them, up to 30 minutes (`autoDeploy.drainMinutes`). A deploy by hand drains as before: workers only.
   - **Workers**: with `machines.keepAgentsOnRestart` on (the VM's setting since 2026-10-05) the machines' workers are not
     stopped by the portal's restart; the new portal takes them back (`survivesRestart`), and the machine rollout after it
     updates each daemon without stopping agents (w605). With the setting off they are drained and resumed as for any
     update ([restart.md](restart.md)).
   - **A release build**: any `build_plan` declared, coming or running (`BuildPlans.all()`). The portal holds that build's
     computer and resumes its paused workers when it ends, and the rollout after a deploy would restart that computer's
     daemon in the middle, so no deploy starts until the plan is done (a plan ends by itself 3 hours after it was due). The
     game's own release lane runs on FFBox's CI and needs the portal for nothing.
   - **A restart or update already under way**: a drain pending, `update.wanted`, `update.prepared.json` or
     `update.verifying.json` present, `fff-update.service` running (a oneshot unit is `activating` while it runs, which
     `systemctl is-active` does not count), or the last deploy's machine rollout not yet reported.
5. **The deploy.** It writes `data/update.wanted` with `ref` (the commit whose CI it read), `auto: true` and a 30-minute
   drain: from there it is `fffctl update`'s path. `fff-update request` builds exactly that commit, refusing one that is
   not on `origin/main` (`prepare --on-branch`), runs its system setup, then asks the server for the drain and restart;
   `fff-health` verifies the new code and `fff-update` rolls back by itself when it does not answer.
   **A restart in the middle of a deploy** (w11015): a portal that starts with a deploy pending compares its own commit with
   it. The same commit: the verification settles it. Another commit: it asks what of the update is still going
   (`update.wanted`, `fff-update.service`, `restart.request`, a drain, `update.request`, `update.verifying.json`). Anything
   going, or a `systemctl` that does not answer: it waits and looks again each minute, and the 90-minute limit stays as the
   backstop. Nothing going: the deploy is recorded as `interrupted` with one log line, the left-over `update.prepared.json`
   is removed, and `main`'s newest commit goes out after the short quiet wait (`urgentQuietMinutes`, 2), with green CI and
   idle coordinators as ever. After 3 in a row the commit counts as failed and the owner gets a warning; the count starts
   again when a deploy lands. A commit that switched and did not answer is rolled back and never retried, as before. On
   2026-12-24 a restart at 11:01:12 UTC, 49 s into a drain, blocked every deploy instead: the pending deploy was waited for
   90 minutes, and `update.prepared.json` held deploys with no limit at all.
6. **The record.** `data/auto-deploy.json` (`portal_logs` source `auto_deploy`): what it waits for now, the deploy asked
   for and the last 50, each with its commit, the commit before, the pull requests, why it went then, the outcome and who
   was told. The deploy itself is recorded where every deploy is: `update.result.json` (`update_result`),
   `update.verified.json` (`update_verified`), the journal (`auto-deploy: deploying ...`, `fff: update requested
   (auto-deploy: #485, #486)`, `fff: update to ... verified`) and the restart summary to the dispatcher.
7. **The outcome.** Once `fff-update verify` has written `update.verified.json` for it, each person of a ledger request
   whose pull request was in the batch gets ONE line in their own orchestrator: `[portal deploy] Your FF Factory pull
   requests #485 (...), #486 (...) are live: the portal deployed 1a2b3c4d5 by itself (automatic deploy, w1634).` The
   machine rollout's `[machine updates]` report goes to the dispatcher, as for a deploy by hand at the VM. A request
   blocked on the deploy is closed by the ledger cleanup as before. A failed build or system setup (`fff-update` now
   records it in `update.result.json` too) or a rollback is recorded as failed, and that commit is not tried again;
   `fff-update` tells the dispatcher itself, as always. The next commit on `main` is deployed normally.

**Authority.** A merge into `main` goes through a pull request, its CI and its author's or reviewer's merge; lothsahn's
request is the standing approval that merged code goes out ("instead of waiting for confirmation"). What the automatic
deploy may do is narrower than a person's `fffctl update`: only a commit already on `origin/main` with green CI, never
another branch, no rollback or restart of its own. The ops worker gets no new power: its `fffctl update` still needs a
person's grant. To hold the portal on its commit, turn it off (`autoDeploy.enabled false`); deploys then wait for a person
as before.

**The first one.** The server that runs this code is the one that deploys by itself, so the merge of w1634 itself goes
out by hand (`ops_worker deploy` on Lothsahn's or Ben's word, which also installs the new `fff-update`); every merge after
it deploys by itself.

Tests: `server/autoDeploy.test.ts` (the batch: two merges ten minutes apart are one deploy of the newer commit; a merge
every ten minutes goes out at the 60-minute cap; the off switch and back on; CI running or red and a busy portal hold it;
the outcome after the restart and the one line per person; a failed deploy is not retried, the next commit is; the CI
reading of push runs and the merged pull request), `server/restart.test.ts` (an automatic deploy's drain waits for
coordinator turns, the deadline still wins, a deploy by hand does not wait for them; `auto` and `ref` in the hand-off
files), `server/appConfig.test.ts` (`autoDeploy.enabled`).

## Deploys

Lothsahn, 2026-10-07: "Yes, please modify the ops worker to update yourself." After the first deploy of this feature
(his, by hand), later portal updates can go through the worker. Since w1634 merged code deploys by itself
([Automatic deploys](#automatic-deploys-w1634)); this is the deploy by hand, for code a person wants out now or while
`autoDeploy.enabled` is false.

1. Lothsahn or Ben tells their orchestrator to deploy. In that same turn, the orchestrator calls `ops_worker deploy`.
   The server checks the turn is the person's own (`personTurn`, as for approvals: the person's message opened it, and
   a harness message delivered while it runs does not change that, w607). It refuses turns that check-ins, timers,
   relayed reports, FFBox and Discord text, or workers' and standing agents' reports opened, and a job's follow-ups.
2. The server writes `data/ops-deploy.grant`, `{by, at, expires}`, 15 minutes, owned by `fff` with mode 0600. It saves
   the deploy in `data/ops-worker.json` and sends the worker a `[deploy]` message with the steps.
3. The worker runs `fffctl status`, then `fffctl update`. `fff-ops-priv` (root):
   - checks the grant is the portal's and still in time;
   - removes it;
   - prints the commit the portal runs;
   - runs `fffctl update --no-wait`.

   It takes no options, so there is no other ref and no drain setting. The update itself is `fff-update`'s, as for a
   person: build `origin/main` beside the running release, drain, restart, verify, and roll back by itself when the
   new release does not answer (RUNBOOK section 6).
4. The worker ends its turn with the commit it started from, and sets `wake_me 20` as a fallback.
5. **The restart.** The portal stops its sessions, so the worker's socket closes and its Claude Code exits:
   `KillMode=control-group` ends anything it left in `fff-ops@.service`. The update itself runs on regardless,
   because it is `fff-update.service`, started by `fff-update.path`, not a child of the worker. What carries the job
   across the restart:
   - its conversation, on its own scratch file system, which outlives the process;
   - its session record;
   - the deploy record in `data/ops-worker.json`.

   When the new portal starts (within the hour), `OpsWorker.start` sends the worker `[deploy] The portal has started
   again...`, once. A new `fff-ops@` instance resumes the conversation, and the worker reports to the person: the
   commit before, the commit now, verified or rolled back, and `fffctl status`. If the update needed no restart
   (already up to date) or the build failed, its `wake_me` brings it back to report from `fffctl status` and
   `fffctl logs`. The wake is kept in `data/wakes.json` across restarts.

6. **The machines follow by themselves** once the deploy has verified (never after a rollback): [After a verified
   deploy](#after-a-verified-deploy-w887). The worker does not update them, and its messages say so.

CI checks the parts that need no Claude token, in a real guest, after the update step's own restart:
- `fff-ops.socket` still listens, and the launcher still starts Claude Code;
- `fffctl update` through the worker's wrapper is refused with no grant and with a grant that ran out;
- a fresh grant works once and is gone;
- the same for `fffctl restart` (w974): refused with no grant, with one that ran out and with a deploy grant; a fresh
  restart grant really restarts the portal on the same commit, once;
- the portal still runs the same commit afterwards.

`server/opsWorker.test.ts` checks that the server gives a grant only in the person's own turn, and that the report
message is sent once after a restart. A real deploy by the worker, with its report, is the first such use after this
merges.

## Restarts (w974)

lothsahn, 2026-10-11, in his own words: "Please schedule a worker to update ff-factory so that the ops worker has a fffctl
restart command to restart the portal and can use it". Under w973 ("move every running job off the nearly used-up
pleasework32 tokens onto host token …9AAA") he had said "Restart now" so that the dispatcher and the orchestrators would start
on the changed token. Nothing could: `request_app_update` restarts only when there is new code, and the worker's only
command that changed the portal was `fffctl update`, behind a `[deploy]` message.

A plain restart is `fffctl restart`. It is **soft, exactly like the deploy's restart** (lothsahn, 2026-10-11: "Please make
sure the restart is a soft restart just like the deploy so it doesn't restart the workers"): only the portal process
restarts. It builds nothing and has no rollback. Both ask the same way, with a `restart.request` (`drain: auto`), and the same
code decides who is touched (`survivesRestart` in `server/restart.ts`, used by `server/index.ts` for the drain and for the
stop): with `machines.keepAgentsOnRestart` on (the VM's default, `config.vm.example.json`), every agent a machine's daemon
runs is neither asked to wrap up nor stopped. The daemon keeps its process, queues its events while the portal is down and
the new portal takes it back ([restart.md](restart.md), "Agents on machines"). So a worker mid-turn on `beast`, `m3`, `m5` or
`lothdesktop` goes on through the restart, with the same process and turn. What does restart is the portal's own: the
orchestrators, the dispatcher, standing agents with no machine, and the ops worker; they resume afterwards.

It cannot be a hard restart by accident: `fff-ops-priv restart` refuses (before it uses the grant) unless `config.json` has
`machines.keepAgentsOnRestart: true`, because with it off the same request would drain and stop the machines' workers.
Changing that setting is a person's; the worker reports the refusal.

It is gated exactly like a deploy, with a grant of its own:

1. Lothsahn or Ben asks their orchestrator, in a turn of their own, to restart the portal. The orchestrator calls
   `ops_worker restart` (`text`: their words; optional `work_ids`). `OpsWorker.restart` (`server/opsWorker.ts`) goes
   through the same gate as `deploy` (`grantFor`): their own orchestrator, `personTurn`, and the busy check. A
   check-in, a timer, a relayed report or a `[dispatch]` is refused: "a portal restart needs Lothsahn's own words in this
   turn".
2. The server writes `data/ops-restart.grant`, `{by, name, at, expires}`, 15 minutes (`OPS_LIMITS.restartGrantMs`), 0600
   `fff`, saves the restart in `data/ops-worker.json` and sends the worker a `[restart]` message with the steps.
3. The worker runs `fffctl status` and records the live worker sessions (below), then `fffctl restart`, once, with no
   option, and ends its turn at once. `fff-ops-priv restart` (root) checks `keepAgentsOnRestart`, takes the grant (`take_grant`:
   it must be the portal's and in time; it is removed first, whatever follows), prints who asked and the commit the
   portal runs, and runs `fffctl restart --no-wait`. `--no-wait` is fffctl's: it only asks (writes `restart.request`)
   instead of watching the restart through.
4. The portal restarts, and the worker's process ends with it. When the new portal starts (within the
   hour), `OpsWorker.start` sends it `[restart] The portal has started again...`, once. It reports to the person:
   - the `fffctl status` lines;
   - the sha `/api/health` answers, and whether it is the one that ran before (a restart builds nothing, so it should
     be);
   - the soft-restart evidence: before the restart it wrote down every live worker session (id, sandbox, status, the
     turns count from `agent_transcript`, and on each machine the agent processes' PIDs and start times, over ssh); after it,
     it repeats that and says for each whether it is still live, has the same PID and start time, has a turns count that
     did not fall, is still on the same turn if it was mid-turn, and shows no `[app restarted]` message. Any that ended,
     restarted or lost its turn is named; the portal's own agents are not on the list;
   - which Claude account each kind of agent runs on, from `system_status` (the dispatcher, each orchestrator, the
     workers): the account and at most the last 4 characters of its token, never a token. After w973's token change,
     this is how the person sees that the dispatcher and the orchestrators moved.
   If no message comes within 20 minutes, its `wake_me 20` brings it back to report from `fffctl status` and `fffctl logs`.
5. No machine rollout follows: a restart brings no new code (the rollout's trigger is a verified update,
   [After a verified deploy](#after-a-verified-deploy-w887)), and a restart is not recorded as a deploy
   (`deployRequester`).

**The dispatcher's `request_app_update` is unchanged** (the optional part of w974): it stays the way to update to new code,
and it changes nothing when the portal is already on the latest. A restart asked for in words is the owner's orchestrator's
`ops_worker restart`, because that is the path that carries the person's own turn; the dispatcher's tools run in `[dispatch]`
turns, which are the harness's, and giving it a second route to a restart would need the same gate again for no new reach.
The tool descriptions of `request_app_update` and `set_app_config` (whose old text told an agent to restart with
`request_app_update`) now point to `ops_worker restart`.

Checked by:
- `server/opsWorker.test.ts`, "w974": refused for the dispatcher and for another person's orchestrator, refused in the
  harness's turn (no grant is written, and a second harness attempt leaves the first grant alone), allowed in the
  person's own turn with a 15-minute 0600 grant of its own and no deploy grant, the worker's message, the report after
  the portal restarts (once, not as a deploy, not after hours), and the guard lets `fffctl restart` through while
  `rollback`, `start`, `prepare-shutdown`, `configure` and the rest stay refused.
- `server/restart.test.ts`, "w974": with `keepAgentsOnRestart` on, `survivesRestart` is true for exactly the machines' agents,
  `fffctl restart` asks for the same `drain: auto` request as the update minus the update, and a drainer fed what index.ts
  feeds it (three busy machine workers, the orchestrator, the ops worker) messages nobody, records nothing as drained and
  stops; with it off nothing survives.
- `deploy/vm/test/fff-ops.test.sh` (CI, as root): `fff-ops-priv restart` refuses a config without
  `machines.keepAgentsOnRestart: true` (false, missing, no `machines`, not JSON) without reaching `fffctl` or using the grant;
  it refuses with no grant, with one that ran out, with a
  grant naming nobody, and with a deploy grant (which the attempt leaves alone); a restart grant starts no deploy; a refused
  form (`--no-drain`, `--drain-minutes N`, `--no-wait`, any word) leaves the grant; a fresh grant reaches `fffctl restart
  --no-wait` once and is gone.
- `deploy/vm/test/ci-vm-e2e.sh`, in a real guest: the same refusals through the worker's `ops-bin/fffctl`, then a restart
  with a fresh grant that really restarts the portal (new main PID, same commit) and cannot be used twice.
- Not tested in CI: a real Claude turn of the worker, live workers surviving a real restart, and the report it writes. The
  first real check is after the next portal deploy: lothsahn's orchestrator asks him for the restart in his turn, and the
  worker's before-and-after list is the evidence that no worker was touched (the 2026-10-05 measurement in
  [restart.md](restart.md) is the precedent: the PIDs of all five agent processes unchanged, no gap in the transcripts).

## Starting a project's stopped portal (w11544)

`ops_worker` `cell_start` (`cell`: the project's id; `memory_max` optional; `text`: the person's words) starts a project's own
portal that is down, for example one the watchdog has stopped trying to start. It is gated like the restart above, but narrower:

1. The portal checks that the caller is Lothsahn's or Ben's own orchestrator in a turn they started. A quote of an
   earlier message does not pass, unlike for a deploy or a restart; a 👍 passes only on a sentence that offers to start that
   project's portal now. It also checks that this server runs the project, and that a cap is at least 256M. Then it leaves
   `data/ops-cell-start.grant`: who, until when (15 minutes), which cell, and the cap if one was named.
2. The worker runs `fffctl cell start <id>`, with no option. `fff-ops-priv` removes the grant before anything runs, refuses one
   for another cell, and asks `fff-cell start <id> --check` whether the cell can start. The worker's unit cannot write `/etc`,
   so it leaves a `start` request in `data/cell-requests`, and root's `fff-cell-apply.service` checks again and starts it.
3. The worker reads `fffctl cell status <id>` every 2 minutes for 12 minutes (cap, memory now and peak, since when it runs,
   restarts, how the last start went) and reports.

The cap is the one asked for (refused when the server cannot spare it, warned about when the data needs more), else the
recorded one raised to what the data needs and cut to what the server can spare. A start that fails puts the cap and the
unit's enabling back, unless the cell's process still runs (up but not answering): then both stay as started. `ops_worker` `interrupt` or `stop` removes a grant that was not used yet.

It never makes, repairs, wipes, moves or rolls back a cell, and never restarts a running one. There is no new sudoers entry or
unit. The request folder is the portal account's own, as it is for `create` and `archive`: the grant binds the ops worker, not
the portal itself, which could already ask root for more than a start there.

Tests: `server/opsWorker.test.ts` ("w11544"), `deploy/vm/test/fff-ops.test.sh` (the grant), `deploy/vm/test/fff-cell-start.test.sh`
(what a start changes and refuses), `deploy/vm/test/ci-vm-e2e.sh` (a real start in a guest, from the worker's sandbox).

## After a verified deploy (w887)

Lothsahn, 2026-10-10: "Update FFFactory so that after updating the portal and validating, it automatically updated all the
machines." Then, asked "Isn't it possible to update a machine without disrupting running agents?": it is (w605), so there is
no drain and no wait.

**TL;DR:** once `fff-update` has verified a new portal release, the portal itself runs the worker installer's update on every
online worker-root machine, one at a time, and sends ONE report to the orchestrator of whoever asked for the deploy. A machine
whose daemon offers it is updated over its daemon's own link (w1596: the daemon checks the portal's code bundle and its job
puts the old code back if the new daemon does not come back, [worker-install.md](worker-install.md#updates-over-the-daemons-link-w1596));
an older daemon over the portal's ssh, as before. A machine that is offline is updated when it comes back. No request, no ops
job, no worker.

- **The trigger is the verification, never the restart.** `fff-update verify` (`deploy/vm/guest/fff-update`, run by
  `fff-health`) writes `data/update.verified.json` (`{sha, previous, at}`) only when the new release answers `/api/health`
  with its commit. A rollback (`cmd_rollback`) removes `update.verifying.json` and writes nothing, so a rolled-back deploy
  updates no machine. The portal (`MachineRollout`, `server/machineRollout.ts`) looks for the marker every 30 s, takes it once
  (renaming it `update.verified.done.json`; a marker older than a day is only retired) and keeps the rollout in
  `data/machine-rollout.json`, which survives a portal restart. Checked in `deploy/vm/test/ci-vm-e2e.sh` (the marker after the
  update, none after the rollback) and in `server/machineRollout.test.ts`.
- **Authority.** The person's deploy approval covers it (`ops_worker deploy`, Lothsahn's own `sudo fffctl update`, or the
  standing approval of automatic deploys, w1634): the
  rollout opens no request and no ops job, and the only command it can run is the installer's update form, written by the
  server from the machine's record (`workerUpdateRemote`, the function `machine_update` uses) with **no setting named, so
  every limit stays as it is**. Anything the installer says it changed (`~ key: before -> after`) is flagged in the report.
  Off with config `machines.autoUpdateAfterDeploy: false`, and in a dry run.
- **Running agents are not drained or waited for.** The update stops only the daemon; agents run on in their agent hosts and
  the new daemon adopts them (w605). Before each machine the rollout counts its live agents; after it, the daemon's hello
  says which it took back (`MachineManager.liveAtHello`). The report gives "N of M adopted" and names any that ended (the
  portal resumes a mid-turn one; an idle one comes back on its next message).
- **Not beside a timed run** (w1861). On 2026-10-23 m5's update and tools job (13:19:51 to 13:22:54 UTC) ran inside a timed A/B
  leg of w1780 (round 6 of 8, the one whose `on` run read +4.9%), adding the bundle's transfer, the daemon restart and a
  registerAgents.sh run to the machine it was timing. So while a machine's daemon says (its stats' `bench`, mode `exclusive`,
  stats under 3 minutes old) that a timed run holds its bench queue, its update and its tools publish wait
  (`MachineRollout.heldBack`), until its bench has been free for 90 s (`benchQuietMs`: `probe_ab.sh` lets go for seconds
  between its legs) and for 45 minutes at the most (`benchWaitMs`), then go ahead. The machine counts as not settled
  meanwhile; the report names the run it waits for and a follow-up says when it was updated. Shared work (builds, compiles)
  holds nothing back.
- **Which machines.** Worker-root machines (a record with a root folder), one at a time. The portal's own host is skipped (the
  portal runs its daemon itself) and so is a machine deployed over ssh (the portal redeploys it once idle, as before). A daemon
  already on the deployed commit is left alone.
- **An unknown commit is outdated, never current** (w970). After a portal restart a daemon's link is up some seconds before
  its hello, which carries `machine/VERSION`; beast's came about 20 s late (22:28:44 connected, hello 22:29:05), the rollout read the
  commit as unknown and marked it "already on the deployed commit (unknown); nothing to do", and its daemon stayed on the old
  commit. Now a machine connected without a hello (`MachineManager.hasHello`) stays pending ("connected, but its daemon has not
  said hello yet") and is looked at again on the next 30 s pass; a hello with no commit counts as outdated and is updated.
  (`daemonBehind` in `machines.ts` still leaves an unknown commit alone: that is only the "update available" nag.) The
  daemon also reuses its OS and `claude --version` probes for an hour (`Daemon.hello`), so a reconnect says hello at once.
- **Offline or asleep** machines stay pending and are updated on the first pass (30 s) after their hello. The main report
  waits up to 10 minutes after the verification for machines that are only reconnecting to the new portal; one still offline
  then is listed as waiting, and a short follow-up message names it once it has been updated.
- **A failure on one machine** is recorded and the rest carry on. The installer checks every prerequisite before it touches
  anything and exits 2 with the old daemon running ("Not updating: ... the daemon was not touched"); a machine seen online
  after a failed run is kept as it was. If a failed run leaves the machine offline or outdated, the rollout runs the
  installer again with `--daemon-ref <the commit the daemon ran before>` (`-DaemonRef` on Windows) to put the old code back;
  if that fails too, the report says the daemon is OFFLINE and needs a person, the one case that does. Over the link
  (w1596) the machine's own update job does that put-back itself, and the report says "Rollback: ok" or that it needs a
  person; a job that never reports and leaves the machine offline is handled as a failed ssh run (put back over ssh where
  the portal reaches the machine). A link update the daemon refuses (a bundle that does not match, a job still running)
  changed nothing and is reported FAILED with the daemon's reason. One refused for a full disk (ENOSPC, "no space left on
  device": w4421, biscuit refused 3acff0c at 04:08:20Z on 2026-11-16 when it could not write the bundle) is sent again by
  itself once that machine is online with its disk back over the line the disk gate uses (its warning line + 5 GB,
  `diskAboveLine` in `shared/blockers.ts`), at most 3 times per rollout (`ROLLOUT_LIMITS.diskFullRetries`), instead of
  waiting for the next deploy; each try is reported, and the report says when no further one is coming. An update or tools
  run whose bundle download the daemon gave up on ("the bundle's download did not finish in 480 s", "stalled" or "broke",
  `machine/selfUpdate.ts` `DOWNLOAD`; w5593, BEAST 2026-11-25 08:20:52Z, 13754368 of 29217059 bytes at 35 KB/s over a relayed
  link) changed nothing either, and is sent again by itself 5 minutes after it failed while the machine is online, at most 3
  times per rollout (`ROLLOUT_LIMITS.cutRetries`, `cutRetryMs`); a failed update's tools run follows it again. Once the 3 resends were cut too, its line says "its 3 resends were cut too: its link to the portal is slow, stalls or drops, so it waits for the next deploy (needs a look)" (w5628): look at that machine's link (its speed in the journal's "update bundle went out / was cut" lines).
  An update or tools run the daemon refused because the git fence's scan of its checkout's config **timed out** (60 s; w10940,
  BEAST 2026-12-24 09:04Z, both disks 100% busy) changed nothing, and is sent again by itself while the machine is online, at
  most 3 times per rollout, 10, 20 and 40 minutes after each failure (`ROLLOUT_LIMITS.scanRetries`, `scanRetryMs`), so a slow
  computer has time to recover. After that its line says "its 3 resends are used up and the scan still timed out": look at
  what keeps that computer busy. A scan cut by its **output** limit (4 MiB) is a real refusal and is never sent again. A link update that gets no answer from a machine that
  went offline **without fetching its bundle** (w2005: m3 went dark 17 s before its update was sent, on 2026-10-24) never
  reached it, since the daemon fetches the bundle before it changes anything: it stays pending ("offline before the update
  reached it"), nothing is put back over ssh, and it is updated after its next hello like any machine offline at the deploy.
- **An update its daemon never answered is sent again by itself** (w11776; m5, 2026-12-28 02:29Z: its link stalled under the
  update, the rollout failed it after 12 silent minutes, and nothing was sent in the seven short wakes that followed). What
  counts is what the link did, and the count is in `linkLost` of `data/machine-rollout.json`, so it outlives a portal restart:
  - **Its link dropped** (a laptop that sleeps): the wait ends 3 s after the daemon is back, or after 60 s without it
    (`LINK_LOST_MS`), unless the daemon had asked for its bundle: then the full 12 minutes, since a job may be starting. The
    update is sent again **on the daemon's hello itself** (`Machines.onHello`), not at the next 30 s pass, as such a wake can
    last seconds. There is no limit on these, because none of them shows a fault; from the 4th on they are at least 10 minutes
    apart (`linkQuickResends`, `linkResendMs`), so a daemon the send itself brings down is not sent it in a loop.
  - **It stayed connected and silent** for the 12 minutes: 3 more tries, 5, 10 and 20 minutes later or at once when its link
    comes back (`linkSilentResends`, `linkSilentMs`), then FAILED until the next deploy: look at that daemon's log.
  - **A job of the first try still running** is never doubled: the daemon refuses the second one, and the rollout looks again
    each minute as for any running job (w9562). A machine that turns out to be on the commit after all gets its Claude check.
  - **A newer deploy**: once the portal itself runs newer code the old commit is not sent any more; the newer rollout, after
    its verification, sends its own.
  - A canary in this state holds the other machines while it is online or may have been cut off by its own update, and halts
    them once it is failed.
  - `list_machines` shows it as `rollout: update to <commit> still due: <why>. <when it is sent>`, and the report's line says
    the same. `ops_worker machine_update` sends once and never again by itself; when it is lost or put off, its answer says
    whether the rollout still updates that machine or it must be asked again (`machineUpdateNext`).
- **The report** is one `[machine updates]` message to the orchestrator of the person whose `ops_worker deploy` it was
  (`OpsWorker.deployRequester`: the last deploy asked for within 3 hours before the verification), else to the dispatcher (a
  deploy by hand at the VM, or an automatic one, w1634, whose people hear of their pull requests in their own line). Per machine: updated, already current, skipped (with why), failed (with the installer's own lines and the
  rollback outcome) or waiting; the commit before and after; "Limits unchanged"; the agents adopted and any that ended. The ops
  worker is told in its `[deploy]` messages that it does not update the machines.
- **Not replaced:** a change of setting (a sandbox count, an editor limit) is still `ops_worker machine_update` (over the
  daemon's link when it takes one, w1596).
- **What the first deploy with w1596 needs**: nothing more. Each machine's daemon is updated as before (over ssh, since its
  daemon is older), and the new daemon then offers the link, so every later update, restart and unload of it goes there. A
  PC that joins after the deploy runs the new daemon from its first start.

### The agent tools, in the same rollout (w1476)

Lothsahn, 2026-10-18: "Please create a new work item that deploying the latest tools is part of every deploy operation".
Before this, nothing in FF Factory ran final-factory-agents' `registerAgents.sh`: ff-agents 1.29.20 (w1469) merged and
BEAST kept loading 1.29.19 until the ops worker ran it by hand.

**TL;DR:** after each machine's daemon step, the rollout runs the installer's tools form there, which brings Claude Code's
ff-agents, ff-speckit and ff-discord plugins to final-factory-agents master; the `[machine updates]` report gives each
plugin's version before and after, per machine.

- **Where it hooks in, and why there.** In `MachineRollout` (`server/machineRollout.ts` `publishTools`), after the daemon
  step, not in the daemon's update (`worker.ts update`) nor the installer's first install. The rollout is the one path that
  runs after every verified deploy, on every online worker-root machine, with a per-machine report and the offline ones
  followed up; a daemon already on the deployed commit is not updated at all, so a hook in the update would skip it, and
  the plugins move on their own repo's merges, not ff-factory's. The command is fixed by the server
  (`workerToolsRemote`: `install.ps1 ... -Tools -Root <root>`, `install.sh ... -- --tools --root <root>`), names nothing
  else, and stops nothing ([worker-install.md](worker-install.md#the-agent-tools-w1476) for what it does on the machine).
- **Which machines.** Every worker-root machine whose daemon step ended `updated`, `already current`, or `failed` with the
  old daemon still online; a machine that comes online later gets it after its own daemon step, in the follow-up. One left
  offline by a failed update is listed "Agent tools skipped". The portal's own host and machines deployed over ssh are not
  worker roots and get none.
- **A person's checkout is never touched.** The run uses FF Factory's own `<root>/tools-medium/final-factory-agents` (w5597; `<root>/tools` before, which workers write); a person's
  (`~/final-factory-agents` on BEAST, [worker-root.md](worker-root.md)) stays as it is, and so does publish-skills' marker
  that names it. If FF Factory's own checkout has changes of its own, or cannot be fetched or made, the run's lines carry
  `WARNING: <why>; nothing in it was overwritten; this run publishes from a fresh clone (1 of 3 publishes in a row ...)`
  and the publish goes on (w5597). The same fault on 3 publishes in a row (files but no `.git`: at once) moves the
  checkout to `<root>/tools-medium/final-factory-agents.broken`, the one backup kept, and clones it again (w5776,
  `server/agentTools.ts` REPAIR_AFTER); the count is in `final-factory-agents.repair.json` beside it. The new clone is
  made first in `final-factory-agents.new` and swapped in only once it worked, so a repair with no network leaves the old
  checkout in place, keeps the count and tries again next publish (w5787's review). Nobody repairs it by hand.
- **A failure on one machine** (`Agent tools FAILED: <why>`, with the run's own lines under it as `tools: ...`) changes
  nothing about its daemon, rolls nothing back, and the next machine carries on. The report's last line asks for a line to
  the user when any machine says FAILED, NOT PUBLISHED, NOT FILLED or OFFLINE.
- **`Agent tools: SLOTS NOT FILLED: ...`** (w11818): the plugins themselves are on master, but half or more of the machine's
  slots could not have their own Claude Code homes filled. An agent's launch tries its slot again, and uses the shared home
  if that fails too. Fewer failures than that are named at the end of the ok line.
- **Running agents keep running**: a plugin update leaves their cached copy on disk and they keep the version they
  started with; new sessions load the new one. No drain, no wait.
- **The report line**, for example: `- beast: updated. 494f867 → 30482ef. Limits unchanged. Agents: 2 of 2 adopted by the
  new daemon, none ended by the update. Agent tools: ff-agents 1.29.19 → 1.29.20, ff-speckit 1.0.2, ff-discord 1.17.7
  (final-factory-agents a8449abd8); every installed plugin on master.` Every machine has all three plugins (w6603;
  lothsahn, 2026-11-27: "Install the Discord plugin on every machine through the installer"), so a "not installed" is a
  failure.
- Off with config `machines.publishAgentToolsAfterDeploy: false` (the daemon updates go on); a rollout state written
  before this change never publishes. Tests: `server/machineRollout.test.ts` (the `w1476:` cases) and
  `server/agentTools.test.ts`.
- **By hand**, between deploys (a plugin release the machines should load now): the same command over ssh is ops-worker
  work, as for an update ([Updating and re-running a machine's installer](#updating-and-re-running-a-machines-installer-w855)):
  `ssh <target> 'powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm
  https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.ps1))) -Tools -Ref <commit> -Root <root>"'`
  on Windows, `ssh <target> 'bash -c "$(curl -fsSL
  https://raw.githubusercontent.com/Final-Factory/ff-factory/<commit>/scripts/worker/install.sh)" -- --tools --ref <commit> --root <root>'`
  (`<commit>`: the portal's full commit from `/api/health`, w5516)
  elsewhere. FFBox needs none of this (below).
- **FFBox's `/opt/final-factory-agents`** (read-only look, ffbox `scripts/update_ffbox.sh` and `systemd/ffbox-update.timer`):
  FFBox is not a worker machine and updates itself. Its `ffbox-update.timer` runs every 3 minutes (`OnCalendar=*:0/3`);
  each pass fetches that checkout and fast-forwards it when it is clean and not diverged (dirty, diverged or unreachable:
  logged and left), and on new commits re-runs ffbox's `setup.sh`, whose stage 5 runs `registerAgents.sh` from it. FFBox's
  updater report to the portal carries that checkout's state (`server/providers.ts`, the `updater` message's `checkouts`;
  a diverged one shows as a warning, `server/providers.test.ts`). Nothing in FF Factory touches it.

## In the portal

- `list_sandboxes` and `list_machines` end with a group of their own: "Orchestration worker (the portal VM; not game
  capacity, not counted in any limit)", with its state, job and limits.
- It is in no machine's session list, so the fleet's capacity, placement and agent meters never count it.
- The idle reaper leaves it alone. Its own lifetime rules above apply.
- On the page it has its own sidebar row, and its panel is read-only. Nobody writes to it there, and the server
  answers 403 if someone tries. Lothsahn and Ben may interrupt it. Its permission mode, name and record are fixed.

## Threat notes

What living in the VM gives it, by design:

- **The portal's ssh key, by proxy.** It can run any command, as the portal's account on each machine, that the
  portal's key is authorized for. That means `rydin` on BEAST (an administrator), `benryding` on m3 and m5, and the
  installer-registered accounts. This is the job: running the worker installer, stopping a daemon. **No new key goes
  on any machine**, Ben's included: it uses the key that is already authorized there (`from=` the VM's tailnet
  address). It never reads the key itself, because `fff-ops-ssh` runs as `fff`.
- **Root, narrowly**: the subcommands of `fff-ops-priv`. A bug there is root in the VM, so the script takes no
  free-form argument except a machine id and an ssh target, both pattern-checked, and runs no shell on its input.
- **The portal deploy, on a person's word.** A worker that deploys the portal changes what every agent runs: the
  orchestrators, the dispatcher, the guards, and this worker's own fences, which come with the release's guest
  `install.sh`. What limits that:
  - **What it deploys** is only `origin/main` as GitHub has it. `fff-ops-priv update` takes no ref or option, and the
    worker has no git and cannot push. So it can deploy only what was already merged to main through a pull request
    and its CI, by someone else's hands.
  - **When**, for the worker, is only after Lothsahn or Ben asks in a turn of their own. (The portal's automatic deploy,
    w1634, is not the worker's: the server writes `update.wanted` itself, only for a commit on `origin/main` with green CI.) The grant is the server's, written where
    `fff-ops` cannot write, good for 15 minutes and used once. A prompt injection that reaches the worker, or a
    harness turn of the orchestrator, cannot deploy.
  - **How** is the person's own path: `fff-update` builds beside the running release, drains, verifies, and rolls
    back by itself when the new release does not answer. The worker cannot roll back, restart or change settings.
  - **Audit**: `ops-worker: <person> asked for a portal deploy` in the portal's journal, `fff-ops-priv` naming who and
    the commit it started from (`journalctl -t fff-ops-priv`), fff-update's own log and `update.result.json`, and the
    worker's report of the commits before and after.

  The first deploy of this feature stays Lothsahn's by hand (`sudo fff-vm ssh 'sudo fffctl update'`). What is merged
  to main still needs review: a merged change that loosened these fences would reach the VM through the next deploy,
  whoever starts it.
- **The Claude credential** of its process: Claude Code holds it in memory. It is not in any environment, and the
  Bash tool's children cannot read their parent's memory (Ubuntu's Yama `ptrace_scope` 1 lets a process trace only
  its descendants).
- **On agy, its run's proxy address** (w11734). Every bash agy starts drops it (`fff-ops-shell-env`), and the guard refuses
  `env` and `/proc/*/environ`, but another process of `fff-ops` could read it from agy's environment. It holds no
  sign-in. It lets a caller on this VM send the listed requests on the person's Google plan until the process ends.
- **The tailnet.** It sits on the portal's node, so it reaches what the tailnet policy lets the portal reach: the four
  machines on port 22.
- **Files both ways (w612).** scp and sftp can put any file the worker can read onto a machine, and write any file the
  portal's account there may write: the same reach as `ssh m5 'cat > file' < file`, which it already had, now without
  the workaround. What it can read in the VM is its own scratch and the world-readable system files; the portal's
  config, data, secrets, keys and the vault key are not among them.

What it does not get: the portal's `config.json`, `data/` (the ledger, transcripts, the vault, other machines'
tokens), the `secrets` folder, the vault key, `gh`'s token, Max's Discord token, the backup key, the host
(`fff-vm`), the Funnel, or the portal's HTTP API with any login.

Residual risks, and what bounds each:

- **An orchestrator and the worker answering each other.** Each `[ops worker]` report opens a harness turn of the
  orchestrator, which may `send` a follow-up, which ends in another report. Follow-ups have no count (w627). What ends
  such a run: the job's 12 hours (after them a `send` opens a new job, which needs the person's own turn), the $25 spend
  cap of a process, the 2-hour turn limit, and every step in the dashboard's transcript.
- **Prompt injection through an orchestrator.** A relayed report could ask Lothsahn's orchestrator to have the worker
  do something on a machine. Bounds: a new job needs the person's own turn, and harness turns can only follow up a job
  that turn opened. Every command is in the transcript and journal. The person's orchestrator relays the worker's
  reports, as with any worker.
- **Remote commands are not fenced.** On a machine, the worker can do whatever the portal's account can do there,
  deleting included. That is inherent to "run the installer remotely". Bounds: its prompt (ask before deleting
  anything that is not the job's own), the audit trail, and the people who start it.
- **A host key the worker pins (w676).** A pin decides which machine the portal's ssh trusts under that name. Bounds:
  the fingerprint comes from a person who read it on the machine, and the key the machine shows over the tailnet (a
  WireGuard link to that node, not the open network) must equal it; it pins only a host nothing pins yet, so it cannot
  replace a known machine's key; the pin writes as `fff` into files `fff-ops` cannot touch; and each pin is in the
  journal (`journalctl -t fff-ops-priv`) and the transcript. A worker that invented a fingerprint could pin only a key a
  tailnet node really shows for that name, the same trust `machines.ssh`'s own keys were checked against (w537).
  Removing a pin (`~/.ssh/fff-pins.ssh` and its `known_hosts` line) is a person's.
- **Credential issue cuts a machine off.** Issuing replaces the old credential, and the machine's daemon drops within
  20 s. That is right for a reinstall and wrong otherwise. Bounds: it checks that the machine answers ssh before it
  issues, and the brief says to issue only for a machine being (re)installed. Revoking stays a person's.
- **The guard is a seatbelt.** Its shell parser can be fooled, as `standingGuard`'s can (`docs/standing-agents.md`).
  The boundary is the account: sudoers, permissions, the network allowlist and the disk cap. CI checks those in a real
  guest.
- **The network allowlist is by address.** If Anthropic's API moved off its published ranges, the worker would fail
  to start (visible, not silent), and `OPS_ALLOW_NETS` in `/etc/fff/fff.conf` would need widening, then `fffctl
  update` to rewrite the unit.

## fff.conf settings (w1537)

lothsahn, 2026-10-19: "It should be able to touch any settings that aren't credentials or keys or secrets", and "Make sure
when it prints, it doesn't print any secrets. Just prints the settings that changed." The worker changes one only when
Lothsahn or Ben asks for that change, and reports the line `set` printed.

- `fffctl conf` (or `conf get`): every key `fff.conf.example` defines, one line each, `KEY=VALUE (set in /etc/fff/fff.conf)`
  or `(default)`. A refused key prints `KEY=<redacted> (a person's: why)`, never its value; a value that looks like a token
  or key (the `redactSecrets` patterns, or 32 or more token characters in a row) prints `<redacted>` under any key. Lines
  in fff.conf for keys the example does not define are not printed.
- `fffctl conf set KEY VALUE`: checks the key and the value, keeps the file before as `/etc/fff/fff.conf.prev`, replaces
  the key's line (or appends one) and prints exactly one line, `KEY: old -> new (takes effect ...; the file before is
  ...)`, or `KEY: no change (...)` and writes nothing. It restarts nothing. The change goes to the journal (tag `fffctl`)
  with the same redaction; `fff-ops-priv` logs `conf set KEY (value not logged)`.
- Fail closed (`cmd_conf` in `deploy/vm/guest/fffctl`): a key is settable only when it is in `CONF_CHECK`. Any key whose
  name has `TOKEN`, `KEY`, `SECRET`, `PASS`, `CREDENTIAL`, `AUTH`, `PEM`, `CERT`, `PRIVATE`, `RECIPIENT`, `COOKIE` or
  `SALT` in it is refused, and so is any key that is in neither list. The server's guard refuses the same names, and any
  value that looks like a token, before sudo runs, so they reach no log (`FFFCTL_CONF_SECRET_NAME`, `server/opsWorker.ts`).
- Values: a whole number in a range, `yes`/`no`, `HH:MM`, a branch name or a relative folder, as each setting needs; never
  a quote, `$`, a space or a backslash (fff.conf is sourced by root's scripts, `lib.sh` `load_conf`).

| Setting | Value | Takes effect |
|---|---|---|
| `HEALTH_START_GRACE_SEC` | 10-3600 | at the next health check, within 30 s: `fff-health` runs `load_conf` on every run (`deploy/vm/guest/fff-health`, `load_conf` at the top; `fff-health.timer` every 30 s). No restart |
| `HEALTH_FAILS_BEFORE_RESTART`, `HEALTH_FAILS_MAX`, `HEALTH_BACKOFF_WINDOW_SEC` | 1-100, 1-1000, 0-86400 | the same |
| `WATCHDOG_BACKOFF_SEC`, `WATCHDOG_BACKOFF_MAX_SEC`, `WATCHDOG_MAX_ATTEMPTS`, `WATCHDOG_HEALTHY_SEC` | 1-3600, 1-86400, 1-100, 1-86400 | the same (`fff-watchdog` runs from `fff-health`) |
| `UPDATE_VERIFY_MIN`, `UPDATE_VERIFY_SEC` | 1-120; 10-7200 or empty | the next update's verify |
| `RELEASES_KEEP_EXTRA` | 0-20 | the next update |
| `NODE_MAJOR` | 20-99 | **only at the next `fffctl update`**: its `install.sh` installs that Node and the portal restarts on it then |
| `BACKUP_TIME` | `HH:MM` (UTC) | **only at the next `fffctl update`**: its `install.sh` writes `fff-backup.timer` from it |
| `BACKUP_KEEP`, `BACKUP_INCLUDE_REVIEW`, `BACKUP_REMOTE_DIR` | 1-365, yes/no, a relative folder | the next backup |
| `BASE_BRANCH` | a branch name | the next base clone refresh |

Refused, and why (`CONF_REFUSED`):

| Settings | Why |
|---|---|
| `BACKUP_SSH_KEY`, `BACKUP_RECIPIENTS_FILE`, `BACKUP_SSH_TARGET` | a key, the keys the backups are encrypted to, and the account the backup key logs in to |
| `FFF_REPO_URL`, `FFF_BRANCH`, `BASE_REPO_URL` | the code the deploy builds and runs as root (a deploy of another branch is a person's), and the repo orchestrators read as the game's |
| `FFF_ROOT`, `FFF_USER`, `FFF_PORT`, `BASE_PATH` | the VM's layout: folders root writes and hands over, the portal's account, and values that must match config.json |
| `OPS_USER`, `OPS_ROOT`, `OPS_IMAGE`, `OPS_DISK_MB`, `OPS_ALLOW_NETS`, `OPS_MEMORY_MAX`, `OPS_RUNTIME_MAX` | the worker's own fences: it does not widen its own sandbox |

A new key in `fff.conf.example` goes into `CONF_CHECK` or `CONF_REFUSED` in the same pull request:
`deploy/vm/test/fff-conf.test.sh` fails until it does.

### The portal's own settings (w1538)

lothsahn, 2026-10-19: "Those two new settings should be something the new setting tool can change". `fffctl conf get KEY`
and `fffctl conf set KEY VALUE` also take two of the portal's config.json keys, the orchestrators' quiet compaction
(docs/orchestrators.md, "Automatic compaction"):

| Setting | Value | Default | Takes effect |
|---|---|---|---|
| `orchestrator.compactIdleSeconds` | 0-3600 | 120 | at the portal's next start (a deploy, or `fffctl restart`); nothing restarts |
| `orchestrator.compactHardAtTokens` | 0 or 50000-900000 | 100000 | the same |

- They are config.json keys, which only the portal reads, so they stay there and are not copied into fff.conf; there is
  one source. `cmd_conf` hands them to the current release's `server/appConfigCli.ts`, run as the portal's account. That
  script checks and writes them with set_app_config's own `setAppConfig`, keeps `config.json.prev`, and prints one line:
  `KEY: old -> new (takes effect ...; the file before is ...config.json.prev)`, or `KEY: no change (...)`. `''` or
  `default` puts the default back.
- Fail closed: only the keys in its `CONF_PORTAL_KEYS` (fffctl's `CONF_PORTAL_KEYS` and fff-ops-priv's `CONF_PORTAL` name
  the same two; `server/appConfigCli.test.ts` compares them). Any other key is refused, and no refused value is echoed.
  Both are whole numbers, so neither holds a secret.
- The running portal does not re-read config.json. To change one at once, a person asks the orchestrator, whose
  `set_app_config` applies it live.
- `conf get` without a KEY lists fff.conf's settings only.

## A new fffctl command

**The rule** (Lothsahn, 2026-10-09, w745): "anytime a new fffctl command is provided, all read only parts of it should be allowed by the orchestrator worker". When a pull request adds an `fffctl` command or a form of one, it also allows that command's read-only parts to the worker, in the same pull request. A form is read-only when it:

- writes no file (a log, a known_hosts entry, a copy of a key, a temp file the command keeps),
- starts, stops, pauses, resets or runs no unit (`watchdog run` can restart one, so it is not read-only),
- changes nothing in the vault or in config,
- and prints no secret: never a token or a key, only what `fffctl vault list` shows (names, last four characters, a fingerprint).

If a form could print a secret, or you are unsure, it is not read-only: leave it a person's and say why in the pull request. Pinning the arguments of a form that changes state does not make it read-only.

What to change, all in the one pull request:

1. `FFFCTL_FORMS` in `server/opsWorker.ts`: the command with its `allowed` (read-only) and `changes` forms. `OPS_FFFCTL` follows from it. The server's shell guard checks the command word, and for `vault`, `machine-credential`, `migrate` and `apikey` the form word too. A form that changes state but is the worker's on a condition goes in `ops` as well, with the condition in `grant` (w1415: `apikey issue` and `revoke`).
2. `deploy/vm/guest/fff-ops-priv`: a case with the exact arguments pinned (`exec "$FFFCTL" ...`), the header comment and the refusal text. Anything not pinned there is refused with exit 2 before `fffctl` runs.
3. Tests: allowed and refused forms in `deploy/vm/test/fff-ops.test.sh` (against a fake `fffctl`) and in `server/opsWorker.test.ts`.
4. This file: the "It may" table.
5. The two places that assert what the worker may not do, in case they list your form as refused: the `for sub in ...` loop near the top of the `fff-ops-priv` block in `deploy/vm/test/fff-ops.test.sh` (no subcommand of that name) and the `for bad in ...` list in `deploy/vm/test/ci-vm-e2e.sh` (run in the nested VM, about 15 minutes: the one check that runs the real `sudo` rules, and the only one not run on a laptop). w745 found both only after CI failed on them.

Tests that read these scripts read LF: Windows runners check out CRLF, so strip `\r` when you read them (as `server/opsFffctlForms.test.ts` does).

`server/opsFffctlForms.test.ts` enforces the first two: it reads `fffctl`, `server/vaultCli.ts` and `scripts/fff-migrate.ts`, and fails when a command or form exists that the table does not classify, when the table lists one that is gone, and when `fff-ops-priv` and the guard disagree. A new command that has forms of its own (a new `case` inside it) is added to the `discovered` list in that test.

**How such a change ships**: it changes `fff-ops-priv` and the server's guard, not the sudoers file (one root file, `fff-ops-priv`), so a portal deploy (`fffctl update`) carries it. The host's `install.sh --guest-only` adds nothing.

## Deploying it

Lothsahn deploys it (deploys are his). On Loth2400:

w676 (`fff-machine-ssh` for the worker, `--pin`, the record check, `add_machine worker_install`) needs only a portal
deploy (`fffctl update`, or `ops_worker deploy` on Lothsahn's or Ben's own word): the update installs the new
release's scripts and its `ops-bin/fff-machine-ssh`, re-runs `fff-machine-ssh --fix` because the script changed, and
restarts the portal on the new server code. The sudoers file and the units do not change, so no guest re-install.

w974 (`fffctl restart` for the worker, `ops_worker restart`) needs only a portal deploy as well: it changes `fffctl`, `fff-ops-priv` and the server (the tool, the guard's table), not the sudoers file or the units. Until that deploy the worker's `fffctl restart` is refused ("is a person's") and `ops_worker` has no `restart` action.

w743 (`fffctl units [--check]` for the worker) is the same kind: it changes `fff-ops-priv` and the server's shell guard (`OPS_FFFCTL` in `server/opsWorker.ts`), not the sudoers file (`fff-ops-priv` is still its one root file) or the units. A portal deploy carries it; the host's `install.sh --guest-only` adds nothing.

```bash
sudo fff-vm ssh 'sudo fffctl update'
```

The update runs the new release's guest `install.sh`, which creates `fff-ops`, the scratch image and its mount, the
sudoers file, the wrappers and the units, starts `fff-ops.socket`, copies the worker's Claude Code and installs its
Antigravity CLI (`fff-ops-agy`). The portal then restarts with a drain. Check it:

1. `sudo fff-vm ssh 'systemctl is-active fff-ops.socket fff-ops-scratch.service; findmnt /srv/fff-ops'`:
   `active active` and an ext4 mount with `noexec`.
2. From his orchestrator, in a turn of his own: "ops_worker send: run `fffctl status` and `ssh m5 whoami`". The
   `[ops worker]` report should show the portal active and `benryding`.
3. After the w612 deploy (scp), the same way: "ops_worker send: write `hello` into `t.txt` in your scratch, `scp t.txt
   m5:/tmp/w612.txt`, `scp m5:/tmp/w612.txt back.txt`, show `back.txt`, then `ssh m5 'rm /tmp/w612.txt'`". The report
   should show `hello`.
4. After the w11734 deploy (agy): `sudo fff-vm ssh 'cat /usr/local/lib/fff/ops/agy.version'` shows the pinned version, and
   a `diagnose` of `fffctl status` and `whoami` succeeds (`fff-ops`) from a person on a Gemini model and from one on
   Claude, while `git status` is refused on both.

If it does not start, the transcript says why, in the launcher's words: a version mismatch (restart the portal once:
`fff-ops-sync` runs at its start), no credential (the orchestrators' account is a login, not a token), or the socket
missing (the update did not run the new `install.sh`). "still had its one process after 60 s" means the last process
did not exit after its stop (see `ops_worker status`). `journalctl -t fff-ops -t fff-ops-ssh -t fff-ops-priv` in the
VM shows its side, and `journalctl -u fff-ops.socket` any dropped connection.

## Code and tests

- `server/opsWorker.ts`: the session, who may send, the guard, the spawner, the brief and the limits.
  `server/agents.ts`: `opsOptions`, the `ops_worker` tool, and the group in the lists. `server/belts.ts`: the
  `ops_worker` and `ops` belts. `server/sessions.ts`: the send gate. `server/index.ts`: the page's routes.
- `deploy/vm/guest`: `fff-ops-launch`, `fff-ops-ssh`, `fff-ops-scp-ssh`, `fff-ops-priv`, `fff-ops-sync`, `fff-machine-ssh` (w676: `--key`, `--pin`), `ops-bin/`,
  `units/fff-ops.socket`, and the install step (9/10) that writes `fff-ops@.service`, `fff-ops-scratch.service` and
  the sudoers file.
- `server/opsWorker.test.ts`: who reaches it, the belts, the shell seatbelt, writes and reads, redaction, the header,
  the spawner against a fake socket, a fresh job from every state the last process can be in (just after a turn,
  mid-turn, after the idle stop, after a failed start, a resume after a stop) through the real Agent SDK and a
  stand-in for systemd's one-connection socket (w638), the one session with its job rule and lifetime, a new job against a follow-up (w1133: a send in the person's turn is a fresh conversation, `follow_up` keeps it, the two persons never share one, a new job is refused mid-turn), a deploy
  (only in the person's own turn, the grant, the report after the restart) and a plain restart (w974, [Restarts](#restarts-w974)),
  and its timers (w1106): a timer set in a job carries that job's person and requests, a fire reopens the job (a fresh
  conversation when it had ended), the guard refuses background polls.
- `server/orchestrators*.test.ts`, "w1106": a repeating ops-worker timer set through its own belt, the portal restarted on
  the same data folder (a new Store, SessionManager and Agents) with a fire due meanwhile: the next fire is delivered once,
  as lothsahn's job for its request, and the one after it on schedule.
- `server/timers.test.ts`: fires of two people's timers go in two messages, each with its own authority.
- `deploy/vm/test/fff-ops-socket.test.sh` (CI's unit-test job on Linux, w638): `fff-ops.socket`'s own settings under
  real systemd, the real launcher with a fake claude and the portal's `opsSpawner`: systemd drops a second connection
  while one is open, and a new process started right after a stop runs, the last one idle or mid-turn.
- `deploy/vm/test/fff-ops-agy.test.sh` (`ops-socket.yml`, w11734): the shipped `fff-ops@.service`, scratch and socket under
  real systemd, with the pinned Antigravity CLI that `fff-ops-agy` installs and the portal's own `agyQuery`, `opsSpawner`,
  sign-in proxy and guard. It runs as `fff-ops` in the unit; the guard's refusals hold; agy lists the
  portal's tools through the relay; the unit itself stops a write to the system, a program in the scratch and the network; no part of the sign-in is in
  its files. Google is a stand-in there: a real sign-in, a real model, a
  portal tool's call (agy offers the stand-in's model no MCP tool, in the unit or out) and the portal's choice of CLI are not covered.
- `deploy/vm/test/fff-units.test.sh` and `fff-watchdog.test.sh` (run by `lint.sh`, w698): every critical unit is enabled by
  `install.sh` with the right `WantedBy`, a socket is never ordered after a service (and `systemd-analyze verify default.target`
  catches the old one), and the unit watchdog restarts a stopped `fff-ops.socket` with a back-off, a log line and a record.
- `deploy/vm/test/fff-ops.test.sh` (run by `lint.sh`): the launcher against a fake claude (arguments, environment,
  fd 3, refusals), the ssh wrapper against a fake ssh, real scp and sftp copies both ways through the wrappers to a fake
  machine running a real `sftp-server` (and the options, port, host and command they refuse), and the root wrapper's
  subcommands; as root (CI's lint), `fff-ops-priv machine-ssh` against a fake `fff-machine-ssh`: `--check`, `--key`
  and `--pin` pass, `--fix`, `--data` and anything else do not, and `credential issue` needs the record (w676);
  `apikey` (w1415) against a fake `fffctl` and a fake machine: every refusal reaches neither, the key lands only in a
  0600 file on the machine and in no output, a key it could not write is revoked, and `list` and `revoke` pass their words.
- `server/memberKeys.test.ts` (w1415): the member-key rules (owner logins, `ben` and `lothsahn` in any case, case twins,
  other logins' and scoped key names, existing files) refuse before anything is written; a made login is a member with a
  scrypt hash only; and `server/memberKeyCli.ts` run as a process prints the key on no path, success or refusal.
  `deploy/vm/test/ci-vm-e2e.sh` runs the real `sudo fffctl apikey` chain in the VM and the worker's refusals.
- `deploy/vm/test/fff-machine-ssh.test.sh` (run by `lint.sh`): `--key` prints the key line alone, and `--pin` pins a
  new machine only when the fingerprint and the tailnet agree, once, keeps it through `--check` and `--fix`, and refuses
  a wrong fingerprint, a host that does not answer, one already pinned in `machines.ssh` or `known_hosts2`, and bad
  arguments, with nothing written (w676).
- `server/machineRollout.test.ts` (w887): a verified deploy updates every online worker-root machine with the installer's update form and no setting named; no marker (a rollback) updates nothing; an offline machine is deferred, reported as waiting and followed up when it comes back; one machine failing is isolated and an offline daemon is put back on its old commit; agents adopted across an update are counted and any that ended are named; one report to the deploy's requester (the dispatcher for a deploy by hand).
- `server/machines.test.ts`: `add_machine worker_install` makes the record alone (no credential, no ssh deploy), refuses
  folders and an existing ssh machine, is left alone by the offline watch and a portal restart, and its first hello
  makes it ready (w676).
- `deploy/vm/test/ci-vm-e2e.sh`, "the orchestration worker" step, in a real guest:
  - the account, the scratch and its cap, and the socket's owner;
  - `fff-ops` cannot read the portal's secrets, and its two sudo rights are all it has;
  - a credential is not issued for an unreachable machine, nor for one with no record (w676);
  - Claude Code starts through the socket, and another SDK version is refused; the pinned agy is installed (w11734);
  - the unit's own fences on a probe: sudo works inside them, Anthropic's API is reachable, example.com is not, and
    only the scratch is writable;
  - scp and sftp inside those fences (w612), to an sshd of CI's own on the guest's loopback with the portal's key and a
    pinned host key: copies both ways (sftp and `scp -O`) arrive, and a host whose key is not pinned, example.com, an
    `-o ProxyCommand` and the portal's config, ssh key and vault key are each refused, with nothing arriving;
  - the worker's `fff-machine-ssh` inside its fences (w676): `--check` and `--key` give the portal's public key line
    and not the private key, `--pin` refuses a wrong fingerprint and pins the guest's own sshd (standing in for a new
    machine) with its real one, once, logged in the journal, and `--fix` and `--data` are refused;
  - and, in the update step: the worker's socket and launcher survive the portal's restart, and its `fffctl update` is
    refused with no grant or a grant that ran out, while a fresh grant works once.
- `server/opsAgy.test.ts` (w11734): the sandbox's agy with a fake agy behind the socket: fail closed, the same guard, the
  sign-in's placeholders, the proxy, the tool list, the relay. `server/opsRun.test.ts`: which runtime each pool gets.
- Not tested in CI: a real Claude or Gemini turn (CI has no token) and ssh to a real machine. Lothsahn's check above covers both.
