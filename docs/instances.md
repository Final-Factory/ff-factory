# Every instance follows main (w14)

Final Factory's portal on its VM deploys every merge to `main` by itself (`server/autoDeploy.ts`, `deploy/vm/guest/fff-update`)
and then updates its machines' daemons (`server/machineRollout.ts`). The other portals on a computer, the *instances*
(a project's own portal on its own port, started by a logon task: docs/project.md), used to stay on whatever commit someone
last checked out: on 2026-11-14 BEAST's three were 6, 84 and 392 commits behind main (measured). This page is how they follow.

## How

One list per computer, `instances.json` (example: `scripts/instance/instances.example.json`), kept beside the updater's own
checkout, not in this repository (it names a person's folders). One scheduled task, `ff-instances-update`, runs every 5 minutes
(`powershell -NoProfile -File scripts/instance/register-updater.ps1 -List <list> -Node <node.exe>` registers it, as you and not
elevated):

```
node scripts/instance/update-all.ts --list F:/ffw/instances/instances.json
```

1. **Target:** the commit the lead portal's `/api/health` reports (`leader.url`, Final Factory's), once it has reported it for
   `leader.stableMinutes` (5) and it is on `origin/main`. The VM's portal reports a new commit only after `fff-update` has
   verified it, and a rollback there shows the old commit again, so a deploy that fails on the VM never reaches an instance.
   Asked and decided once per pass (w10872): the updater and the instances follow the same answer, and the run from the
   moved checkout gets it with `--lead`. A lead that does not answer is asked 4 times, 15 seconds apart; then the pass logs
   why (no answer within 10 s, connection refused, an HTTP status) and updates nothing.
2. **The updater first:** its own checkout moves to the target and it runs again from there. Forward only: a lead still on
   an older commit (one from before the updater existed, or a rollback) leaves the updater where it is, so a pass never takes
   away the script the next pass runs. A self-update that does not happen is never silent (w10872): the log says
   `updater: its own checkout was not moved to <commit>: <why>`.
   - **It may work next time** (a git command failed or timed out): no instance is updated in that pass. After 6 such
     passes in a row, whatever the target, the instances are updated by the old updater and `the updater: ALERT: ...` is
     raised, until its own update works again (`self` in the state counts them).
   - **It will not** (a lead older than the updater, a commit not on `origin/main`): said once, and the instances go on.
3. **Then one instance at a time,** in the list's order (put the one you lean on most last), each whose `/api/health` reports
   another commit. Forward only here too: an instance someone updated ahead of the lead by hand (its commit is not in the
   lead's history) is left on its newer commit, said once in the log, and followed again once the lead passes it. Control
   first (w4218): this user must be able to disable and enable its task(s), so the pass disables and enables each again at
   once. One it cannot control (a task registered from an elevated shell: Administrators own it) is not drained, said once
   in the log, and rolled once the task is registered again from a normal shell.
   - **Install beside it first (w9520):** while the portal still runs, the target is checked out in a staging worktree
     beside its app folder (`<app>-staging`) and gets `npm ci`, the web's `npm ci` and build there, under the time limits
     below. The folder is kept for the update step, and removed once the roll ends. An install that fails there marks the commit failed and stops the batch as a
     failed build does, but the portal is never stopped; one that times out there is a timeout (below). It also fills
     npm's cache, so an `npm ci` after the stop (`--prefer-offline`, only the fallback below) is quicker.
   - **Drain:** `data/restart.request` with drain `auto`, as fff-update writes it on the VM: busy workers are asked to wrap up
     and the portal's own coordinators are waited for, for at most `drainMinutes` (30); after that it goes ahead and the
     sessions still busy are resumed after the restart (`resume.json`). Then a plain `restart.request`: stop now.
   - **Stop:** its task (and, with `daemonInApp`, its daemon's task) is disabled for the roll, since the tasks restart a
     failed task within a minute and a portal that came back during `npm ci` would run half-installed code; the portal exits
     by itself, and a daemon that runs from the portal's app folder is ended by its `daemon.json` path.
   - **The whole start is ended before a swap (w11104, `scripts/instance/startTree.ts`),** before a rollback's too: the shell
     that runs the cell's `start-portal.sh`, its portal and what they started, whether the portal listens yet or not. A
     process is the cell's by the nearest process above it that runs `<dir>/start-portal.sh`, or that is a node running
     `server/index.ts` from the cell's app folder (by its path or its working folder). Agent hosts, daemons and the updater
     are never part of it, nor is another cell's start. Each is ended by pid and start time, and a new listing must show none
     left (2 minutes at most); only that listing decides, not an error from ending one that had already exited. A portal whose folder cannot be read may be any cell's: nothing is ended, no file is swapped,
     and the log says why. Before that, a stop looked only for the listener on the port: on 2026-12-24 on BEAST, Light Tree's
     new portal was still loading when it was rolled back, was not found, and died on modules of two commits (`SyntaxError:
     ... does not provide an export named 'sleepsInLine'`).
   - **A stop that fails leaves the cell on its old version, running (w11104):** no file was changed, so its task is started at
     once and the updater waits until it answers, and still does 30 seconds later. If not, it is started again at most 3
     times, each logged, then an ALERT. A start of which nothing runs in two looks a minute apart is started again without
     waiting `healthMinutes`. The commit is not marked failed: the cell waits `retryMinutes`, and the batch stops for this
     pass. On 2026-12-24 on BEAST two failed stops, both the updater's own fault, had marked a good commit as bad for all cells.
   - **Update:** `git checkout --detach <target>`, the staged install renamed into place (below), `data/update.result.json`.
   - **The staged install goes in by rename (w10862, `scripts/instance/staged.ts`):** `node_modules`, `web/node_modules` and
     `web/dist` are renamed from `<app>-staging` into the app folder, and the old ones out to `<app>-aside/<commit>/`, so no
     `npm ci` runs while the portal is stopped. Before the drain each of these folders, in staging and in the app, gets a
     stamp (`.ff-tree.json`: the commit it was built for), which moves with it. A rename Windows refuses (EPERM, EACCES,
     EBUSY: something has a file open) is retried each second for 30 seconds. When it still fails, on any other error, or
     when a folder with the right stamp is missing, the log says `FALLBACK` and why, and `npm ci` and the web build run
     with the portal stopped, as before w10862. An install is moved only if no link or `.bin` file in it names its own
     absolute path (none does today; `scripts/instance-staged.test.ts` reads every file of a real install, on Windows too).
     Disk: about one install more than before for the length of a roll (720 MB on Linux, measured 2026-12-24). Both
     folders are removed once the roll has ended, verified or rolled back, and any left over on a later pass; they stay
     only while the app holds folders of more than one commit, or its portal is down and its install is not its checkout's.
   - **Start and verify:** tasks enabled and started; `/api/health` must report the target within `healthMinutes` (6).
     A start still loading then is waited for further (w11104), up to `startMinutes` (20) in all, while the same portal
     process runs and its CPU time or bytes read have changed in the last 3 minutes. One that ended, hangs, or answers on
     another commit gets `healthMinutes`. The numbers rest on BEAST on 2026-12-24: Light Tree, healthy, answered between
     5 min 58 s and 6 min 29 s after its task's start, and Lens Scout after about 3; 20 is three times the longest. While it
     waits, the updater raises the start's processes that are below Normal to Normal CPU, I/O and memory priority (Windows).
     The start script is not changed.
   - **The task's priority (w11104, Windows):** once the portal is stopped, a portal task registered below Normal (7 to 10; 7
     is Windows' default) is set to the 4 new cells get, and the log says so. Nothing else in the task changes, a task at
     0 to 6 is left alone, and a refused change is logged while the update goes on. It holds from that start on.
   - **Verified:** `data/update.verified.json`, the same marker fff-update leaves on the VM: that portal's machine rollout
     updates its own machines' daemons over their links (self_update; docs/worker-install.md), one machine at a time.
   - **Not verified,** or the build failed: the previous commit goes back (checkout, the set-aside install renamed back, start, verify), the
     commit is recorded as failed on this computer and the batch stops, so the instances after it keep code that works. A
     failed commit is not tried again; the next one the lead verifies is. The tasks are enabled and started whatever the
     rollback finds. A rollback that does not answer is started again, its start ended first, at most 3 times, each logged
     (w11104; 3 is also when a portal found down raises its ALERT); then it raises an ALERT (below). When the failed
     start cannot be ended (3 tries), the old commit is not put back: the task is started, an ALERT raised, and the marker
     kept, so that the next pass tries again. A start still loading at `startMinutes` is rolled back too, but its commit is
     not marked failed: it waits `retryMinutes`, like a timeout below. The log gives the time a cell was offline.
   - **Time limits (w9520):** every npm step (in the staging install, after the stop and in a rollback) runs at most
     `installMinutes` (20) and is ended as hung once it has gone `stallMinutes` (8) with no output (npm runs with
     `--loglevel=http`, a line per download) and no change in its `node_modules`, `node_modules/.bin` or `dist`. It is
     ended with its whole process tree (taskkill /T on Windows, its process group elsewhere), and `update-all.log` says
     `TIMEOUT` with the step, the folder, which limit and the last output lines. A timeout after the stop is rolled back
     like a failed build, with the tasks enabled again. Either way the commit is **not** marked failed (a starved
     computer says nothing about the commit): the instance waits `retryMinutes` (60, `deferred` in `update-all.json`)
     before it tries the same commit again, and the batch **goes on** with the next instance. Each step's time is
     logged, to tune the limits by. git commands are ended after 10 minutes.
     On 2026-12-17 on BEAST, Lens Scout's web `npm ci` sat 34 minutes with its portal stopped (memory and disk starved,
     no timeout), and Wingman behind it waited too, until an ops worker ended npm by hand.
4. **Settings:** each instance's `config.json` is compared with its `expect` (settings a shared feature needs switched on per
   portal: `deviceApproval`, `trustProxy`, `machines.keepAgentsOnRestart`) and the differences are logged each time they
   change. The updater never edits a config.
5. **Start script (w6603, warn only):** each listed instance's `start-portal.sh` (Windows) is checked against the one
   `scripts/instance/new.ts` writes now, and `update-all.log` says once what it lacks: the portal priority raise (w6221), or
   the winpid retry ff-factory #1508 added (w6542) in place of the one-shot raise that could raise a bash.exe instead of the
   portal. It never changes the script; a later stage rewrites it.

**Priority (w10847, Windows):** each pass first raises its own process to Normal CPU, I/O priority 2 and memory priority 5, and
the git and npm it starts inherit that; `update-all.log` has one line per pass with the values before and after
(`updater priority (w10847): pid N from class 0x4000, I/O 1, memory 2 to class 0x20, I/O 2, memory 5`), or why the raise failed,
which never stops the pass. A task registered without a priority starts at BelowNormal, 1 and 2, and at those values, on BEAST
under CI load, a test wrote 0-13 small files a second against 342-1079 at Normal (2026-12-24). `register-updater.ps1` registers
with `-Priority 4` (Normal in all three); a task registered before that needs no change, since the pass raises itself.

State and log: `update-all.json` and `update-all.log` beside the list; a lock file there keeps two passes from overlapping.

## The lead's update call (w10801, w10938)

Right after a verified deploy the lead calls `POST /internal/cell-update` on every cell with its own updater (one placed by a
`url` in projects.json), and the cell starts `update-all.ts --only <itself> --immediate` instead of waiting for the next
scheduled pass (`server/cellUpdate.ts`). A cell placed by a `port` runs the hub's own release and gets no such call (w11189;
[multi-project.md](multi-project.md) 4.7, "Deploys").

- **Finding the updater:** the cell looks in each folder above its own for `instances/instances.json`, then `instances.json`,
  and takes the first list with an instance whose app folder is its own, however deep the cell sits. Only when there is none
  does it ask Windows for the task `ff-instances-update` (at most 10 s, with the portal running on meanwhile).
- **When it cannot:** the cell answers 503 with every reason and logs `on-demand update not started: <why>`; the lead logs
  `POST /internal/cell-update failed (503): <why>`. The scheduled pass still updates the cell.
- **`answered 404 (cell runs code older than w10801 ...)`** in the lead's log means the cell has no such call at all. Before
  w10938 a failed lookup was a 404 too, and read as old code (audiology-demo on BEAST, 2026-12-24).

## A roll that dies in the middle (w7265)

On 2026-11-30 BEAST lost power (Kernel-Power 41) at 17:43Z while the updater was in Lens Scout's web `npm ci`. Nothing on
disk said a roll was under way, so the pass after the reboot found its portal down with both tasks disabled, logged "does
not answer; not touched" and left it so. Now:

- **Roll marker:** before the task check (which disables and enables the tasks at once), `update-all.json` gets
  `rolling.<instance>` (from, to, the step: check, drain, stop, update, start or rollback, the tasks it disables, the run count and pid), written durably (fsync, then rename) at each step and
  dropped when the roll ends.
- **Heal:** a pass first heals every marker it finds, whatever the lead says. It removes a stale `.git/index.lock`; a portal
  that answers gets its tasks enabled (and `update.verified.json` when it is on the target); one that does not is rolled on
  from the stop (no drain, checkout `--force`). The second heal of the same roll puts the previous commit back instead; the
  third only enables and starts the tasks and raises an ALERT. A heal puts the previous commit back at once when the
  roll died in its rollback (the target had failed; only the old commit answering closes it, and the target is recorded as
  failed), when the target has failed on this computer since, or when the lead is back on the previous commit (that one
  does not mark the target failed). A task check that disabled a task and could not enable it keeps its marker and
  raises an ALERT; the next pass enables it. A heal that cannot enable the tasks keeps the marker and its ALERT, even when
  the portal answers, and the pass does not roll that instance until a later heal enables them. The rollback step is
  saved before the stop that comes before it, so an updater that dies in that stop heals backwards. Each heal saves its
  run count before it does anything, so a heal that dies too still counts toward the revert and the give-up. A rollback
  whose portal comes back while a task stays Disabled (the daemon's Enable refused) keeps the marker and raises an ALERT,
  and a later heal enables and starts it (a heal that finds a task Disabled starts the tasks, since the roll's stop ended
  the daemon and its task starts it only at logon). A portal that answers while one of its tasks is Disabled keeps an
  ALERT on every pass (warn only), so a daemon task whose Enable was refused is never left silent. A pass that died in the task check
  changed nothing: its heal only starts the tasks. A heal that fails stops the batch, like a failed roll. `--only` leaves
  the markers of the instances it leaves out for a pass that includes them.
- **Which install is where (w10862):** a heal reads the stamps and finishes the same renames from where they stopped, forward
  or back, so it ends with all three folders of one commit; a folder npm was still writing has no stamp and is not used.
  From the update step on, a portal that answers while its folders are of another commit or of two is healed too. After a
  restart of the computer, an install finished less than 2 minutes before the marker was last saved is not used (its files
  may not all have reached the disk) and `npm ci` runs instead.
- **Lock:** `update-all.lock` holds the pid of the pass that runs. A lock written before the last boot, older than 7 h
  (the task's limit is 6 h), or whose pid is gone is stale: the pass takes it over and says so; the lock is always created exclusively, so two passes cannot both create it (one can still delete a lock the other
  has just taken over, between its stale check and its delete: a narrow race, left since one task starts the passes). Windows reuses pids, so
  after a power loss a live pid alone proves nothing. A pass that finds a live lock logs `updater: not run: ...`.
- **A step that throws** in the middle of a roll is healed in the same pass.
- **ALERT** lines (`<instance>: ALERT: ...`, said once per change, kept in `alerts` in the state and named in `lastPass`):
  a rollback that does not answer, a heal that gave up, a marker for an instance no longer listed, tasks it could not
  enable, and a portal that does not answer while its tasks are Disabled with no roll of the updater's (warn only: the
  updater does not start it; a person does). `<instance>: alert over` when it answers again.
- **A portal down with its task(s) enabled** and no roll of the updater's open (w8913) is started again: every pass checks
  each listed portal, whatever the lead does; one silent for 10 minutes gets its task started, again every 10 minutes,
  and an ALERT after the third start that did not bring it back (`down` in the state, cleared once it answers). A task
  restarts its portal only after a failing exit, so a portal that exits cleanly (the plain `restart.request` of a roll
  whose stop gave up first: left-to-solve, 2026-12-06, down 2.5 days) stayed down before this.
- **Every exit says so** in `update-all.log`: an exception or a promise rejection nobody caught, SIGINT, SIGTERM and SIGHUP
  (and SIGBREAK on Windows), and an exit with a code other than 0 or in the middle of a roll. A power loss or a kill (Task
  Scheduler's "End", `taskkill /F`, SIGKILL) runs no handler: the roll marker is what the next pass sees. `lastPass` in
  the state records when each pass ended and what it did.

Operating systems: the heal, the marker and the exit lines are the same code everywhere. Disabling, enabling, starting and
reading tasks is Windows only (portals are Windows only, above): on Linux and macOS the updater refuses to roll, so those
paths are covered by the unit tests with fakes and not by a run there.
`--dry-run` says what it would roll and changes nothing; `--only a,b` rolls just those instances (a roll by hand).

## What it does not change

Final Factory's own deploy. Nothing on the VM reads the list or knows the instances: the updater only reads the VM portal's
public `/api/health`. The VM's machines' daemons are updated by the VM's portal as before.

## Workers in the middle of a turn

- **The portal's restart:** the drain above. With `machines.keepAgentsOnRestart` set in the instance's config (FFF's VM sets
  it), workers on machines carry on through the restart untouched instead of being asked to wrap up.
- **The daemon's update:** a daemon installed by the worker installer runs its workers in agent hosts that outlive it
  (w605), so self_update does not cut a turn. A hand-made daemon that runs from the portal's app folder (`daemonInApp`) is
  stopped for the roll and its workers stop with it; install it properly (docs/worker-install.md) to end that.

## Adding an instance

Add it to the list. Its folder holds `config.json`; `app` (its checkout, a full clone: the machine rollout bundles from it)
is `<dir>/app` unless `app` says otherwise; `portalTask` is its logon task. Portals are on Windows only so far. The updater
must run as the same user as the instances' tasks, not elevated.

## Tasks the updater can change

The stop disables the instance's tasks for the roll, so the updater's account must be able to change them. A task
registered from an administrator shell belongs to the Administrators group and that account may only read it ("Access is
denied"). Before it drains an instance the updater checks it can disable and enable its task (w4218), and when it cannot it
leaves the instance running and says so once in its log; it rolls it once the task is fixed. (Draining first had stopped
the Lens portal on BEAST from 22:34 to about 22:46 UTC on 2026-11-14.)

The fix is one administrator step: give the task to its user, as `register-tasks.ps1` and `scripts/instance/new.ts` make
them (owner the user, the user full control). From an administrator PowerShell:

```
$s = New-Object -ComObject Schedule.Service; $s.Connect()
$t = $s.GetFolder('\').GetTask('<task>'); $u = (New-Object Security.Principal.NTAccount $env:USERNAME).Translate([Security.Principal.SecurityIdentifier]).Value
$t.SetSecurityDescriptor("O:$($u)G:$($u)D:(A;;0x1f019f;;;BA)(A;;0x1f019f;;;SY)(A;;FA;;;$u)", 0)
```

The running task is not touched.

## A new instance

`node scripts/instance/new.ts` makes one, adds it to the list and prints what is left for the owner (docs/project.md,
"A new instance is one command"). Try it with `--dry-run` first.

It has no vault yet, so its clones use this computer's own GitHub login, and the log says so. `--vault-from <config.json>`
takes the vault token of a portal already on this computer instead ([vault.md](vault.md) 13.10).
